/**
 * Per-request plumbing shared by every auth-gateway route.
 *
 * A route module (`server.ts` chat/pi-native handlers, `routes/*.ts` for
 * judgments, images, speech, transcription, …) owns only its wire format:
 * parse the body, pick a model, call the pi-ai client, encode the reply.
 * Everything credential-shaped lives here so each route drives the same
 * broker-backed rotation policy and the same usage ledger.
 */
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type ApiKeyResolver,
	createOAuthProvenance,
	NO_AUTH_SENTINEL,
	type ResolvedApiKey,
	resolveAfterRotation,
} from "../auth-retry";
import type { AuthApiKeyOptions, AuthStorage } from "../auth-storage";
import { fingerprintCredential } from "../auth/credential-binding";
import { oauthAccountKey, type StoredAuthCredential } from "../auth/types";
import * as AIError from "../error";
import { classifyGatewayError, type GatewayErrorClassification } from "../error/gateway";
import { getProviderDefinition } from "../registry";
import type { Api, AssistantMessageEventStream, FetchImpl, Model, SimpleStreamOptions, Usage } from "../types";
import type { ClientUsageIdentity } from "../usage";
import { deterministicUuid } from "../utils/deterministic-id";
import { extractProviderRetryHint } from "../utils/retry-after";
import type { AuthGatewayClientScope } from "./clients";
import type { AuthGatewayRefusalLog } from "./refusals";
import type { AuthGatewayDrainRecorder } from "./drain";
import type { AuthGatewaySpendCharge, AuthGatewaySpendLedger, AuthGatewaySpendReservation } from "./spend";
import type { AuthGatewayServerOptions, AuthGatewayStreamControl } from "./types";

/** What a route knows about a request beyond the model id it names. */
export interface ModelResolveOptions {
	/**
	 * The api the route's wire format speaks natively (`anthropic-messages` for
	 * `/v1/messages`). A bare id served by several equally ranked providers
	 * prefers a model on this api.
	 */
	api?: Api;
	/**
	 * Models the caller may use. A bare id resolves to its best candidate this
	 * admits; a refused `provider/id` resolves to nothing, never to another
	 * provider's bare id spelled the same way.
	 */
	accepts?: (model: Model<Api>) => boolean;
}

/** Resolves a client-requested model id, `provider/id` or bare `id`, to the model a route dispatches to. */
export type ModelResolver = (modelId: string, options?: ModelResolveOptions) => Model<Api> | undefined;

/** What a forced `/v1/models` refresh rediscovered. */
export type AuthGatewayModelRefresh =
	/** One provider's live discovery ran; `models` counts its served models. */
	| { scope: "provider"; provider: string; models: number }
	/** A full pass over every served provider ran; `models` counts all served models. */
	| { scope: "all"; models: number };

/** What the gateway's routes need, whatever transport carries the requests. */
export interface AuthGatewayRouteOptions {
	/** Source of credentials: broker-backed for `serve`, the CLI's own for `stdio`. */
	storage: AuthStorage;
	/**
	 * Resolve a client-requested model id to a pi-ai Model. Caller supplies
	 * this from a ModelRegistry (lives in `coding-agent` to avoid an inverse
	 * dependency in `pi-ai`).
	 */
	resolveModel: ModelResolver;
	/** Optional supplier for `/v1/models` listing. Returns the full model array. */
	listModels?: () => Iterable<Model<Api>>;
	/**
	 * Force live model discovery for `provider` (every served provider when
	 * omitted) and answer the served model count afterward, or `undefined` when
	 * the host does not serve `provider`. Backs `POST /v1/models/refresh`; a
	 * host without it answers that route 404.
	 */
	refreshModels?: (provider?: string) => Promise<AuthGatewayModelRefresh | undefined>;
	/** Providers the host does not serve; `/v1/usage` and `/v1/credentials/check` leave their accounts out. */
	excludeProviders?: ReadonlySet<string>;
	/** Upstream transport for every provider call; defaults to global `fetch`. Test seam. */
	fetch?: FetchImpl;
	/** Private per-request selector, populated by the admitted router, never sent upstream. */
	credentialId?: string;
	/**
	 * The scoped client that sent this request, set per request by the HTTP
	 * server: it narrows `resolveModel` / `listModels`, and every credential
	 * lookup below resolves under its {@link AuthGatewayClientScope.credentialSessionId}.
	 */
	client?: AuthGatewayClientScope;
	/**
	 * Spend ledger enforcing scoped clients' money caps. Without one the router
	 * keeps its own in-memory ledger, so a configured cap is always enforced;
	 * `serve` passes a durable one so spend survives restarts.
	 */
	spendLedger?: AuthGatewaySpendLedger;
	/**
	 * The reservation the router admitted this request under, set per request
	 * for a capped client and released by the router once the route returns.
	 * {@link recordGatewayUsage} settles against it; work that outlives the
	 * route (a streamed turn) retains it until that work settles.
	 */
	spendReservation?: AuthGatewaySpendReservation;
	/** Where the router records the refusals it answers scoped clients, for the admin page. */
	refusals?: AuthGatewayRefusalLog;
	/** Measure-only account drain meter; every settled request is reported to it, nothing reads it back. */
	drain?: AuthGatewayDrainRecorder;
	/** Encoder for a streamed `/v1/pi/stream` reply, for a host that needs another wire; absent, the verbatim pi-native encoder. */
	encodePiNative?: (
		events: AssistantMessageEventStream,
		requestedModelId: string,
		options: SimpleStreamOptions,
		control: AuthGatewayStreamControl,
	) => ReadableStream<Uint8Array>;
}

/** The route options settling a request's usage reads. */
export type AuthGatewayUsageOptions = Pick<
	AuthGatewayRouteOptions,
	"storage" | "client" | "spendLedger" | "spendReservation" | "drain"
>;

/** The route options a request's credential lookups read. */
export type AuthGatewayCredentialOptions = Pick<
	AuthGatewayRouteOptions,
	"storage" | "client" | "credentialId" | "spendReservation" | "refusals"
>;

/** The HTTP server's options: the routes' plus its listener and inbound auth. */
export interface AuthGatewayBootOptions extends AuthGatewayServerOptions, AuthGatewayRouteOptions {}

/** Server-owned binding retained across provider retries; never accepted from a request body. */
export interface GatewayResolvedApiKey extends ResolvedApiKey {
	credentialPin?: { id: number; fingerprint: string };
}

/** An account-scoped catalogue is authoritative when discovery supplied one. */
export function gatewayCredentialAllowsModel(row: StoredAuthCredential, model: Model<Api>): boolean {
	if (row.provider !== model.provider || row.disabledCause !== null) return false;
	if (model.accountAccess === undefined) return true;
	if (row.credential.type !== "oauth") return false;
	const account = oauthAccountKey(row.credential);
	return account !== undefined && Object.hasOwn(model.accountAccess, account);
}

async function resolvePinnedGatewayApiKey(
	storage: AuthStorage,
	model: Model<Api>,
	sessionId: string,
	signal: AbortSignal,
	pin: { id: number; fingerprint: string },
	forceRefresh = false,
	rejectedAccessToken?: string,
): Promise<GatewayResolvedApiKey | undefined> {
	const row = storage.credentials.list(model.provider).find(candidate => candidate.id === pin.id);
	if (!row || !gatewayCredentialAllowsModel(row, model)) return undefined;
	const apiKey = await storage.keys.getPinned(pin.id, deterministicUuid(`neoproxy\u0000${pin.id}\u0000${sessionId}`), {
		expectedProvider: model.provider,
		expectedFingerprint: pin.fingerprint,
		modelId: model.id,
		signal,
		forceRefresh,
		refreshReason: forceRefresh ? "auth-recovery" : undefined,
		rejectedAccessToken,
	});
	if (apiKey === undefined) return undefined;
	const latest = storage.credentials.list(model.provider).find(candidate => candidate.id === pin.id);
	if (
		!latest ||
		!gatewayCredentialAllowsModel(latest, model) ||
		fingerprintCredential(latest, apiKey) !== pin.fingerprint
	)
		return undefined;
	const credential = latest.credential;
	return {
		apiKey,
		credentialId: pin.id,
		credentialPin: pin,
		...(credential.type === "oauth"
			? {
					oauthAccess: credential.access,
					oauthIdentity: {
						orgId: credential.orgId,
						region: credential.region,
						inferenceRegion: credential.inferenceRegion,
					},
				}
			: { requestOrigin: credential.requestOrigin, tlsTrust: credential.tlsTrust }),
	};
}

/**
 * The client's own session key, or `undefined` when it sent none. A blank key
 * counts as none: honouring it would collapse every caller that sends an empty
 * key into one shared credential-sticky, prefix-cache and provider-session
 * bucket.
 */
export function normalizeClientSessionKey(clientKey: string | undefined): string | undefined {
	return clientKey !== undefined && clientKey.trim().length > 0 ? clientKey : undefined;
}

/**
 * Stable identity of the account a request's credential belongs to.
 *
 * `markUsageLimitReached` and the auth-retry resolver switch a session to a
 * sibling credential, so the provider state retained for that session can
 * outlive the account that taught it. A stored credential keeps its durable
 * row id across token refreshes — fingerprinting the bearer instead would look
 * like a rotation every time a token refreshes and discard the retained
 * lessons for nothing. The id comes from the selection itself, not the
 * session's current pin, which a concurrent request on the same session may
 * have moved. Unstored keys fall back to a hash of the key, never the key
 * itself: this value is held for the lifetime of the entry.
 */
export function resolveGatewayAccount(resolved: ResolvedApiKey): string {
	if (resolved.credentialId !== undefined) return `credential:${resolved.credentialId}`;
	return `key:${Bun.hash(resolved.apiKey).toString(36)}`;
}

/** Who sent a request and which stored credential it started on, for the `auth-gateway request` log line. */
export function gatewayRequestLogFields(
	opts: AuthGatewayCredentialOptions,
	resolved: ResolvedApiKey,
): { client?: string; credentialId?: number } {
	const fields: { client?: string; credentialId?: number } = {};
	if (opts.client) fields.client = opts.client.name;
	if (resolved.credentialId !== undefined) fields.credentialId = resolved.credentialId;
	return fields;
}

/**
 * Resolve the credential for one request from broker-backed storage.
 *
 * pi-ai clients never consult `AuthStorage`; the gateway resolves the bearer
 * and its OAuth identity together (refreshing through the broker when needed).
 * Keep this selection snapshot intact even if another request replaces the
 * stored token before dispatch. Storage failures map through
 * {@link classifyGatewayError}; a provider without any credential is a 401
 * unless its catalog policy allows keyless requests. A request admitted under
 * a spend cap is refused a model without catalog prices first, before any
 * lookup (see {@link AuthGatewayClientScope.unpricedRefusal}).
 */
export async function resolveGatewayApiKey(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	sessionId: string,
	signal: AbortSignal,
	peer: string,
	credentialId?: string,
): Promise<GatewayResolvedApiKey | GatewayErrorClassification> {
	// Only spending routes hold a reservation; a poll for a job already paid for is never refused here.
	const unpriced = opts.spendReservation && opts.client?.unpricedRefusal(model);
	if (unpriced) {
		opts.refusals?.record({
			client: opts.client?.name ?? "",
			model: `${model.provider}/${model.id}`,
			route: "spending route",
			...unpriced,
		});
		return unpriced;
	}
	let apiKey: GatewayResolvedApiKey | undefined;
	try {
		const { storage } = opts;
		credentialId ??= opts.credentialId;
		if (credentialId !== undefined) {
			if (opts.client) {
				return {
					status: 403,
					type: "permission_error",
					message: "Credential selection requires the gateway bearer",
				};
			}
			if (!/^[1-9]\d*$/.test(credentialId) || !Number.isSafeInteger(Number(credentialId))) {
				return { status: 400, type: "invalid_request_error", message: "Invalid X-Neopi-Credential-Id" };
			}
			await storage.credentials.revalidate();
			const id = Number(credentialId);
			const fingerprint = await storage.keys.fingerprintPinned(id, model.provider);
			if (fingerprint !== undefined) {
				apiKey = await resolvePinnedGatewayApiKey(storage, model, sessionId, signal, { id, fingerprint });
			}
			if (!apiKey) {
				return {
					status: 403,
					type: "permission_error",
					message: `Selected credential is unavailable or not entitled to ${model.provider}/${model.id}`,
				};
			}
		} else {
			apiKey = await storage.keys.getWithCredential(
				model.provider,
				gatewayCredentialSessionId(opts, model, sessionId),
				modelKeyOptions(model, signal),
			);
		}
	} catch (error) {
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway getApiKey threw", { provider: model.provider, peer, error: classified.message });
		return classified;
	}
	if (apiKey) return apiKey;
	if (getProviderDefinition(model.provider)?.allowsMissingApiKey) return { apiKey: NO_AUTH_SENTINEL };
	return {
		status: 401,
		type: "authentication_error",
		message: `No credential available for provider ${model.provider}`,
	};
}

/**
 * Step (c) for a gateway request: hand the failure to
 * {@link AuthStorage.limits.rotate}, the same policy local resolvers use. It
 * blocks a usage-limited credential until its reset, blocks only the requested
 * model after a model-entitlement denial, blocks an account-policy denial
 * without suspecting the credential, and invalidates hard auth failures.
 * The next `getWithCredential` result (sticky on the same `sessionId`) lets the
 * client retry the pre-emit failure; `undefined` surfaces the original error.
 */
async function refreshGatewayApiKeyAfterAuthError(
	storage: AuthStorage,
	model: Model<Api>,
	sessionId: string,
	provider: string,
	oldKey: string,
	error: unknown,
	signal: AbortSignal,
	format: string,
	peer: string,
): Promise<ResolvedApiKey | undefined> {
	const rotation = await storage.limits.rotate(provider, sessionId, {
		error,
		modelId: model.id,
		baseUrl: model.baseUrl,
		apiKey: oldKey,
		signal,
	});
	logger.debug("auth-gateway rotated credential after provider error", {
		format,
		provider,
		peer,
		modelId: model.id,
		switched: rotation.switched,
		afterSiblingWait: rotation.afterSiblingWait,
		error: error instanceof Error ? error.message : String(error),
	});
	return resolveAfterRotation(rotation, error, () =>
		storage.keys.getWithCredential(provider, sessionId, modelKeyOptions(model, signal)),
	);
}

/** Model-scoped key options: usage ranking by model id, routing to accounts discovery saw serve it. */
function modelKeyOptions(model: Model<Api>, signal: AbortSignal): AuthApiKeyOptions {
	return { modelId: model.id, accountIds: model.accountAccess && Object.keys(model.accountAccess), signal };
}

/**
 * Build the {@link ApiKeyResolver} handed to a pi-ai client for a gateway
 * request. Drives the central a/b/c auth-retry policy server-side:
 *
 * - initial resolve → the credential already resolved for this request.
 * - step (b) `!lastChance` → force-refresh the SAME session-sticky credential
 *   (a peer/broker may have rotated its token out from under our cached copy).
 * - step (c) `lastChance` → {@link refreshGatewayApiKeyAfterAuthError} rotates
 *   to a sibling through `limits.rotate`.
 *
 * `lastKey` tracks the most recent bearer so the switch step invalidates the
 * credential that actually failed; a retry context's `previousKey` wins, since
 * concurrent operations sharing one resolver (split judgment chunks) each know
 * the bearer they sent. Every step resolves under the scoped client's
 * credential session when `opts.client` binds the provider, so refresh,
 * blocking and sibling rotation stay inside its accounts. `onResolvedKey`
 * observes every rotation; routes that retain provider session state use it
 * to re-key the account lease, one-shot routes pass `undefined`.
 */
export function buildGatewayApiKeyResolver(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	sessionId: string,
	initialKey: GatewayResolvedApiKey,
	requestSignal: AbortSignal,
	format: string,
	peer: string,
	onResolvedKey?: (resolved: ResolvedApiKey) => void,
): ApiKeyResolver {
	const { storage } = opts;
	let lastKey = initialKey.apiKey;
	// One resolver serves many requests, and they fail out of order, so the
	// token a 401 rejected is looked up from the bearer that request sent.
	const provenance = createOAuthProvenance();
	provenance.record(initialKey);
	return async ({ lastChance, error, signal, previousKey }) => {
		if (initialKey.apiKey === NO_AUTH_SENTINEL && initialKey.credentialId === undefined) {
			return error === undefined ? initialKey : undefined;
		}
		const sig = signal ?? requestSignal;
		const rejectedAccessToken = provenance.accessFor(previousKey);
		if (initialKey.credentialPin) {
			// A pinned request may refresh this row, but never rotate to a sibling.
			if (lastChance && error !== undefined) return undefined;
			await storage.credentials.revalidate();
			const pinned = await resolvePinnedGatewayApiKey(
				storage,
				model,
				sessionId,
				sig,
				initialKey.credentialPin,
				error !== undefined,
				rejectedAccessToken,
			);
			if (!pinned && error === undefined) {
				throw new AIError.MissingApiKeyError(model.provider, "Selected credential became unavailable");
			}
			provenance.record(pinned);
			if (pinned) onResolvedKey?.(pinned);
			return pinned;
		}
		if (error === undefined) {
			lastKey = initialKey.apiKey;
			return initialKey;
		}
		if (!lastChance) {
			const refreshed = await storage.keys.getWithCredential(
				model.provider,
				gatewayCredentialSessionId(opts, model, sessionId),
				{
					...modelKeyOptions(model, sig),
					forceRefresh: true,
					refreshReason: AIError.status(error) === 401 ? "auth-recovery" : undefined,
					rejectedAccessToken,
				},
			);
			provenance.record(refreshed);
			lastKey = refreshed?.apiKey ?? lastKey;
			if (refreshed) onResolvedKey?.(refreshed);
			return refreshed;
		}
		const next = await refreshGatewayApiKeyAfterAuthError(
			storage,
			model,
			gatewayCredentialSessionId(opts, model, sessionId),
			model.provider,
			previousKey ?? lastKey,
			error,
			sig,
			format,
			peer,
		);
		provenance.record(next);
		lastKey = next?.apiKey ?? lastKey;
		if (next) onResolvedKey?.(next);
		return next;
	};
}

/**
 * The session a request's credential lookup resolves under: a scoped client's
 * own restricted session for a provider it binds. Asked on every lookup, not
 * once per request, so a retry after the client's restriction is lifted fails
 * instead of resolving unrestricted.
 */
function gatewayCredentialSessionId(opts: AuthGatewayCredentialOptions, model: Model<Api>, sessionId: string): string {
	return opts.client?.credentialSessionId(model.provider, sessionId) ?? sessionId;
}

/** How {@link recordGatewayUsage} settles one usage report. */
export interface GatewayUsageSettlement {
	/** When the usage happened, epoch ms; defaults to now. Prices time-based models. */
	at?: number;
	/** Charges the spend ledger at most once per key (a video job polled again). */
	onceKey?: string;
	/**
	 * What the upstream reported billing, for a route whose decoder stores it
	 * in priced components (judgments put it on `cost.input`). Without it, a
	 * cost whose `total` has no priced components is taken as billed.
	 */
	billedUsd?: number;
	/** The stored credential the request ran on, for the measure-only drain meter. */
	credentialId?: number;
}

/**
 * The spend ledger's view of one usage report: the catalog estimate per side
 * and the billed total when the upstream reported one.
 *
 * Without a billed total the usage's own priced components are the estimate
 * (they include provider adjustments such as service-tier rates). A billed
 * total comes from `settle.billedUsd`, or is the usage's `cost.total` when no
 * component is priced: decoders store an upstream-reported cost (OpenRouter's
 * `usage.cost`) that way, while catalog pricing always fills the components.
 * The usage's cost then carries the billed amount, so the estimate is priced
 * afresh from the catalog.
 */
function gatewaySpendCharge(model: Model<Api>, usage: Usage, settle: GatewayUsageSettlement): AuthGatewaySpendCharge {
	const { cost } = usage;
	const billedUsd =
		settle.billedUsd ??
		(cost.input + cost.output + cost.cacheRead + cost.cacheWrite === 0 && cost.total > 0 ? cost.total : undefined);
	const priced = cost.input + cost.output + cost.cacheRead + cost.cacheWrite > 0;
	if (billedUsd === undefined && priced) {
		return { estimatedInputUsd: cost.input + cost.cacheRead + cost.cacheWrite, estimatedOutputUsd: cost.output };
	}
	// Billed, or tokens reported with no price on them: estimate from the catalog, so a
	// capped key is never charged nothing for tokens it used.
	const estimate = calculateCost(
		model,
		{ ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		settle.at,
	);
	if (billedUsd === undefined) {
		return {
			estimatedInputUsd: estimate.input + estimate.cacheRead + estimate.cacheWrite,
			estimatedOutputUsd: estimate.output,
		};
	}
	return {
		estimatedInputUsd: estimate.input + estimate.cacheRead + estimate.cacheWrite,
		estimatedOutputUsd: estimate.output,
		billedUsd,
	};
}

/**
 * Settle one upstream request: the one place every route's usage goes.
 *
 * Attributes the usage to the originating client via the broker's
 * observed-usage channel (`AuthStorage.usage.observe`, batched by the remote
 * store), and charges a capped scoped client's spend ledger — against the
 * request's reservation when the router admitted one, otherwise directly
 * (a video job's cost, reported on a later poll; `onceKey` keeps repeated
 * polls from charging twice) — with the estimate per side and any billed
 * total recorded apart (see {@link gatewaySpendCharge}). Uncapped clients and
 * the gateway bearer are never charged. Error/aborted turns still record — the
 * provider billed whatever the partial turn consumed; results with neither
 * tokens nor cost (pre-flight failures) are skipped. A split judgment
 * reporting partial usage calls this once per report. Every settled request
 * also reaches the measure-only drain meter, on `credentialId`, the stored
 * credential the request ran on.
 */
export function recordGatewayUsage(
	opts: AuthGatewayUsageOptions,
	model: Model<Api>,
	client: ClientUsageIdentity,
	usage: Usage,
	settle: GatewayUsageSettlement = {},
): void {
	const costUsd = usage.cost.total;
	if (usage.input + usage.output + usage.cacheRead + usage.cacheWrite === 0 && !(costUsd > 0)) return;
	if (opts.spendReservation) {
		opts.spendReservation.charge(gatewaySpendCharge(model, usage, settle));
	} else if (opts.client?.spend && opts.spendLedger) {
		opts.spendLedger.charge(opts.client.name, gatewaySpendCharge(model, usage, settle), settle.onceKey);
	}
	const tokens = {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
	};
	opts.storage.usage.observe({
		provider: model.provider,
		model: model.id,
		at: settle.at,
		usage: tokens,
		costUsd,
		client,
	});
	opts.drain?.record({
		client: opts.client?.name,
		provider: model.provider,
		model: model.id,
		credentialId: settle.credentialId,
		at: settle.at,
		tokens,
		costUsd,
	});
}

/**
 * An `AbortController` that follows the inbound request's abort signal. Routes
 * abort it themselves when the response body is cancelled mid-stream, which
 * `req.signal` alone does not observe.
 */
export function mirrorRequestAbort(req: Request): AbortController {
	const controller = new AbortController();
	if (req.signal.aborted) {
		controller.abort(req.signal.reason);
	} else {
		req.signal.addEventListener("abort", () => controller.abort(req.signal.reason), { once: true });
	}
	return controller;
}
