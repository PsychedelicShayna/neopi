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
	refreshReasonFor,
	resolveAfterRotation,
} from "../auth-retry";
import type { AuthApiKeyOptions, AuthStorage } from "../auth-storage";
import { classifyGatewayError, type GatewayErrorClassification } from "../error/gateway";
import { getProviderDefinition } from "../registry";
import {
	type Api,
	type FetchImpl,
	type Model,
	type ServiceTier,
	serviceTierOffersByAccount,
	type Usage,
} from "../types";
import type { ClientUsageIdentity } from "../usage";
import { deterministicUuid } from "../utils/deterministic-id";
import type { AuthGatewayActivity, AuthGatewayActivityRequest } from "./activity";
import { authGatewayPriceDisposition, type AuthGatewayClientScope } from "./clients";
import { type AuthGatewayDrainRecorder, authGatewayDrainMatchKey, UNLISTED_PROBE_MODEL_LABEL } from "./drain";
import type { AuthGatewayProbePresets, AuthGatewayProbeTrace } from "./probe";
import type { AuthGatewayRefusalLog } from "./refusals";
import type { AuthGatewaySelection, AuthGatewaySelectionHistory, AuthGatewaySelectionPolicy } from "./selection";
import type { AuthGatewaySpendCharge, AuthGatewaySpendLedger, AuthGatewaySpendReservation } from "./spend";
import type { AuthGatewayServerOptions } from "./types";
import type { AuthGatewayVideoTracker } from "./video-tracker";
import type { StoredAuthCredential } from "../auth/types";
import { oauthAccountKey } from "../auth/types";
import { fingerprintCredential } from "../auth/credential-binding";
import type { GatewayPoolReason } from "../auth/rank";
import type { GatewayPoolCandidate } from "../auth/rank";
import type { GatewayPoolRanking } from "../auth/rank";
import * as AIError from "../error";
import { explainGatewayPool } from "../auth/rank";
import { bindMeterCredential } from "../auth/meter-observation";
import type { CredentialBinding } from "../auth/types";
import type { SimpleStreamOptions } from "../types";
import { pickMeterHeaders } from "../auth/meter-observation";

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
	/** Optional supplier for the `/v1/models` and `/v1/pi/models` listings. Returns the full model array. */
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
	/** Optional upstream transport override; otherwise providers select their default. */
	fetch?: FetchImpl;
	/** Private per-request selector, populated by the admitted router, never sent upstream. */
	credentialId?: string;
	/** Owner diagnostic only; populated by the admitted in-process probe runner. */
	probe?: AuthGatewayProbeTrace;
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
	/** The journal shared by the admitted router and owner API. */
	activity?: AuthGatewayActivity;
	/** Set by the router only for a request whose outcome is journaled. */
	activityRequest?: AuthGatewayActivityRequest;
	/** Verify model identity against the live host catalog, not caller-derived inference. */
	isListedModel?: (model: Model<Api>) => boolean;
	/** Per-router video worker and its durable job references; never supplied on the wire. */
	videoTracker?: AuthGatewayVideoTracker;
	/** Opaque generation of the verified owner bearer, assigned only by the HTTP admission boundary. */
	ownerVideoPrincipal?: string;
	/** Worker cadence override for tests. */
	videoPollIntervalMs?: number;
	/** Maximum shutdown wait for dispatched video acknowledgments. Test seam. */
	videoShutdownGraceMs?: number;
	/** Measure-only account drain meter; every settled request is reported to it, nothing reads it back. */
	drain?: AuthGatewayDrainRecorder;
	/** When present, stored credentials use the layered, fail-closed gateway pool. */
	selection?: AuthGatewaySelectionPolicy;
	/** Private per-router decision receipts, never derived from caller input. */
	selectionHistory?: AuthGatewaySelectionHistory;
}

/** The route options settling a request's usage reads. */
export type AuthGatewayUsageOptions = Pick<
	AuthGatewayRouteOptions,
	"storage" | "client" | "spendLedger" | "spendReservation" | "drain" | "activityRequest" | "probe"
>;

/** The route options a request's credential lookups read. */
export type AuthGatewayCredentialOptions = Pick<
	AuthGatewayRouteOptions,
	| "storage"
	| "client"
	| "credentialId"
	| "spendReservation"
	| "refusals"
	| "activityRequest"
	| "probe"
	| "selection"
	| "drain"
>;

/** The HTTP server's options: the routes' plus its listener and inbound auth. */
export interface AuthGatewayBootOptions extends AuthGatewayServerOptions, AuthGatewayRouteOptions {
	probePresets?: AuthGatewayProbePresets;
	/** A private service bearer to exclude from saved free text, never included in a diagnostic view. */
	probeBrokerBearer?: string;
}

/** Server-owned binding retained across provider retries; never accepted from a request body. */
export interface GatewayResolvedApiKey extends ResolvedApiKey {
	credentialPin?: { id: number; fingerprint: string };
	poolBinding?: { id: number; fingerprint: string };
	oauthExpiresAt?: number;
	oauthRenewed?: boolean;
}

/** An account-scoped catalogue is authoritative when discovery supplied one. */
export function gatewayCredentialAllowsModel(row: StoredAuthCredential, model: Model<Api>): boolean {
	if (row.provider !== model.provider || row.disabledCause !== null) return false;
	if (model.accountAccess === undefined) return true;
	if (row.credential.type !== "oauth") return false;
	const account = oauthAccountKey(row.credential);
	return account !== undefined && Object.hasOwn(model.accountAccess, account);
}

export async function resolvePinnedGatewayApiKey(
	storage: AuthStorage,
	model: Model<Api>,
	sessionId: string,
	signal: AbortSignal,
	pin: { id: number; fingerprint: string },
	forceRefresh = false,
	rejectedAccessToken?: string,
	gatewayPool?: true,
): Promise<GatewayResolvedApiKey | undefined> {
	if (signal.aborted) return undefined;
	const row = storage.credentials.list(model.provider).find(candidate => candidate.id === pin.id);
	if (!row || !gatewayCredentialAllowsModel(row, model)) return undefined;
	const before = row.credential.type === "oauth" ? row.credential : undefined;
	const apiKey = await storage.keys.getPinned(
		pin.id,
		gatewayPool ? sessionId : deterministicUuid(`neoproxy\u0000${pin.id}\u0000${sessionId}`),
		{
			expectedProvider: model.provider,
			expectedFingerprint: pin.fingerprint,
			modelId: model.id,
			signal,
			forceRefresh,
			refreshReason: forceRefresh ? "auth-recovery" : undefined,
			rejectedAccessToken,
			gatewayPool,
		},
	);
	if (apiKey === undefined || signal.aborted) return undefined;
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
					oauthExpiresAt: credential.expires,
					oauthRenewed:
						before !== undefined &&
						(credential.access !== before.access || credential.expires !== before.expires),
					oauthIdentity: {
						...(gatewayPool ? { accountId: credential.accountId } : {}),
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

async function hasLayeredGatewayPool(opts: AuthGatewayCredentialOptions, model: Model<Api>): Promise<boolean> {
	return (
		opts.selection !== undefined &&
		(await opts.storage.keys.hasGatewayCapacity?.(
			model.provider,
			row =>
				gatewayCredentialAllowsModel(row, model) &&
				(!opts.client || opts.client.allowsCredential(model.provider, row)),
		)) === true
	);
}

function singleGatewayDecision(
	model: Model<Api>,
	reason: GatewayPoolReason,
	credentialId?: number,
	capacityClass?: number,
): AuthGatewaySelection {
	const selected: GatewayPoolCandidate | null =
		credentialId === undefined
			? null
			: {
					credentialId,
					capacityClass: capacityClass ?? null,
					capacitySource: capacityClass === undefined ? "unknown" : "operator",
					quota: "missing",
					observedAt: null,
					windows: [],
				};
	return {
		model: `${model.provider}/${model.id}`,
		at: Date.now(),
		selected,
		reason,
		eligible: selected ? [selected] : [],
		blocked: [],
		forecasts: [],
	};
}

function stageDirectGatewaySelection<T extends ResolvedApiKey>(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	resolved: T,
	reason: "pinned" | "native_policy" | "keyless",
): T {
	const journal = opts.activityRequest?.selection;
	if (!journal) return resolved;
	const row =
		resolved.credentialId === undefined
			? undefined
			: opts.storage.credentials.list(model.provider).find(candidate => candidate.id === resolved.credentialId);
	const identity = row?.credential.type === "oauth" ? row.credential : undefined;
	const capacity =
		reason === "pinned" && row ? opts.storage.keys.gatewayCapacityClass?.(model.provider, row.credential) : undefined;
	const accountId =
		resolved.oauthIdentity?.accountId ??
		(identity && identity.access === resolved.oauthAccess ? identity.accountId : undefined);
	return journal.stage(resolved, singleGatewayDecision(model, reason, resolved.credentialId, capacity), accountId);
}

async function rankGatewayAccounts(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	signal: AbortSignal,
	affinitySessionId?: string,
	excludeCredentialId?: number,
	prioritizeReset = opts.selection?.redeemReset !== undefined && excludeCredentialId === undefined,
): Promise<GatewayPoolRanking> {
	const keys = opts.storage.keys;
	if (!keys.rankGatewayPool)
		throw new AIError.ConfigurationError("Gateway pool selection requires local auth storage");
	const planReset = opts.selection?.planReset;
	return keys.rankGatewayPool({
		provider: model.provider,
		modelId: model.id,
		signal,
		affinitySessionId,
		excludeCredentialId,
		accepts: row => {
			if (opts.client && !opts.client.allowsCredential(model.provider, row)) return "outside_grant";
			if (!gatewayCredentialAllowsModel(row, model)) return "not_entitled";
			return undefined;
		},
		planReset: planReset && ((row, report, now) => planReset(model, row, report, now)),
		prioritizeReset,
	});
}

function projectGatewaySelection(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	ranking: GatewayPoolRanking,
	redeemed?: true,
): AuthGatewaySelection {
	const result = explainGatewayPool(`${model.provider}/${model.id}`, ranking, redeemed);
	const forecasts: AuthGatewaySelection["forecasts"] = [];
	if (opts.drain?.forecastFor) {
		for (const { row, view } of ranking.eligible) {
			const binding = bindMeterCredential(row);
			if (!binding) continue;
			for (const window of view.windows) {
				forecasts.push({
					credentialId: view.credentialId,
					limitId: window.id,
					...opts.drain.forecastFor(binding, window.id),
				});
			}
		}
	}
	return { ...result, forecasts };
}

export async function previewGatewaySelection(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	signal: AbortSignal,
): Promise<AuthGatewaySelection> {
	// Do not advance native round-robin, read/record an affinity pin or refresh keys for an unconfigured preview.
	if (!(await hasLayeredGatewayPool(opts, model))) return singleGatewayDecision(model, "native_policy");
	return projectGatewaySelection(opts, model, await rankGatewayAccounts(opts, model, signal));
}

function gatewayPoolSessionId(opts: AuthGatewayCredentialOptions, sessionId: string): string {
	return deterministicUuid(JSON.stringify(["gateway-pool", opts.client?.memberId ?? null, sessionId]));
}

async function resolveLayeredGatewayApiKey(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	sessionId: string,
	signal: AbortSignal,
	excludeCredentialId?: number,
): Promise<GatewayResolvedApiKey | undefined> {
	const { storage } = opts;
	const affinitySessionId = gatewayPoolSessionId(opts, sessionId);
	let ranking = await rankGatewayAccounts(opts, model, signal, affinitySessionId, excludeCredentialId);
	let redeemedId: number | undefined;
	let resetAttempt: AuthGatewaySelection["resetAttempt"];
	let resetPlan: GatewayPoolRanking["eligible"][number]["view"]["reset"];
	let resolved: GatewayResolvedApiKey | undefined;
	while (ranking.eligible.length) {
		const { row, view, reset } = ranking.eligible[0]!;
		const key =
			row.credential.type === "api_key" ? await storage.keys.resolveStoredSecret?.(row.credential) : undefined;
		const fingerprint = fingerprintCredential(row, key);
		const picked =
			fingerprint &&
			(await resolvePinnedGatewayApiKey(
				storage,
				model,
				affinitySessionId,
				signal,
				{ id: row.id, fingerprint },
				false,
				undefined,
				true,
			));
		const latest = picked && storage.credentials.list(model.provider).find(candidate => candidate.id === row.id);
		if (!picked || !latest || (opts.client && !opts.client.allowsCredential(model.provider, latest))) {
			ranking.blocked.push({ ...view, block: "credential_unavailable" });
			ranking.eligible.shift();
			signal.throwIfAborted();
			continue;
		}
		if (!resetAttempt && excludeCredentialId === undefined && reset && opts.selection?.redeemReset) {
			resetPlan = view.reset;
			const outcome = await opts.selection.redeemReset(model, latest, reset, signal);
			resetAttempt = { credentialId: row.id, outcome };
			const trace = opts.activityRequest;
			trace?.selection?.reset(resetAttempt, trace.listedModel);
			signal.throwIfAborted();
			// Do not spend on A and route to B just because B still has a credit.
			ranking = await rankGatewayAccounts(opts, model, signal, affinitySessionId, excludeCredentialId, false);
			if (outcome === "redeemed") {
				const index = ranking.eligible.findIndex(
					candidate => candidate.row.id === row.id && fingerprintCredential(candidate.row) === fingerprint,
				);
				if (index !== -1) {
					redeemedId = row.id;
					const [redeemed] = ranking.eligible.splice(index, 1);
					if (redeemed) ranking.eligible.unshift(redeemed);
				}
			}
			continue;
		}
		const { credentialPin, ...result } = picked;
		resolved = { ...result, poolBinding: credentialPin };
		break;
	}
	const decision = projectGatewaySelection(
		opts,
		model,
		ranking,
		redeemedId !== undefined && resolved?.credentialId === redeemedId ? true : undefined,
	);
	if (resetAttempt) {
		decision.resetAttempt = resetAttempt;
		const resetCandidate = [...decision.eligible, ...decision.blocked].find(
			row => row.credentialId === resetAttempt.credentialId,
		);
		if (resetCandidate && resetPlan) resetCandidate.reset = resetPlan;
	}
	if (
		!resolved &&
		!decision.blocked.length &&
		!model.accountAccess &&
		(!opts.client || opts.client.allowsCredential(model.provider, undefined))
	) {
		if (getProviderDefinition(model.provider)?.allowsMissingApiKey) {
			resolved = { apiKey: NO_AUTH_SENTINEL };
			decision.reason = "keyless";
		}
	}
	return resolved ? (opts.activityRequest?.selection?.stage(resolved, decision) ?? resolved) : undefined;
}

/**
 * Resolve the credential for one request from broker-backed storage.
 *
 * pi-ai clients never consult `AuthStorage`; the gateway resolves the bearer
 * and its OAuth identity together (refreshing through the broker when needed).
 * Keep this selection snapshot intact even if another request replaces the
 * stored token before dispatch. Storage failures map through
 * {@link classifyGatewayError}; a provider without any credential is a 401
 * unless its catalog policy allows keyless requests. `serviceTier` is the tier
 * the request asks for, so the credential is one that offers it when any does.
 */
export async function resolveGatewayApiKey(
	opts: AuthGatewayCredentialOptions,
	model: Model<Api>,
	sessionId: string,
	signal: AbortSignal,
	peer: string,
	serviceTier?: ServiceTier,
): Promise<GatewayResolvedApiKey | GatewayErrorClassification> {
	// Only spending routes hold a reservation; a poll for a job already paid for is never refused here.
	const unpriced = opts.spendReservation && opts.client?.unpricedRefusal(model);
	if (unpriced) {
		opts.activityRequest?.refuse("price_unknown");
		opts.refusals?.record({
			client: opts.client?.name ?? "",
			model: opts.activityRequest?.listedModel,
			route: "spending route",
			...unpriced,
			message: opts.activityRequest?.listedModel
				? unpriced.message
				: "Model has no price data, so a key with a spend cap cannot use it",
		});
		return unpriced;
	}
	let apiKey: GatewayResolvedApiKey | undefined;
	let layered = false;
	try {
		const { storage } = opts;
		const credentialId = opts.credentialId;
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
			const row = opts.probe && storage.credentials.list(model.provider).find(candidate => candidate.id === id);
			if (row && row.disabledCause === null && !gatewayCredentialAllowsModel(row, model)) {
				opts.probe?.fail("credential_selection", "not_entitled", 403);
			}
			const fingerprint = await storage.keys.fingerprintPinned(id, model.provider);
			const expected = opts.probe?.expectedFingerprint;
			if (expected !== undefined && fingerprint !== expected) {
				opts.probe?.fail("credential_selection", "binding_changed", 403);
			} else if (fingerprint !== undefined && (!row || gatewayCredentialAllowsModel(row, model))) {
				apiKey = await resolvePinnedGatewayApiKey(storage, model, sessionId, signal, { id, fingerprint });
				if (apiKey && opts.probe) {
					opts.probe.binding = { fingerprint, expiresAt: apiKey.oauthExpiresAt ?? null };
					opts.probe.refreshed = apiKey.oauthRenewed === true;
					opts.probe.ok("credential_selection");
				}
			}
			if (!apiKey) {
				opts.probe?.fail("credential_selection", "credential_unavailable", 403);
				return {
					status: 403,
					type: "permission_error",
					message: `Selected credential is unavailable or not entitled to ${model.provider}/${model.id}`,
				};
			}
			apiKey = stageDirectGatewaySelection(opts, model, apiKey, "pinned");
		} else if ((layered = await hasLayeredGatewayPool(opts, model))) {
			apiKey = await resolveLayeredGatewayApiKey(opts, model, sessionId, signal);
		} else {
			apiKey = await storage.keys.getWithCredential(
				model.provider,
				gatewayCredentialSessionId(opts, model.provider, sessionId),
				modelKeyOptions(model, signal, serviceTier),
			);
			if (apiKey) apiKey = stageDirectGatewaySelection(opts, model, apiKey, "native_policy");
		}
	} catch (error) {
		const classified = classifyGatewayError(error);
		if (opts.probe) opts.probe.fail("credential_selection", "credential_unavailable", classified.status);
		else logger.warn("auth-gateway getApiKey threw", { provider: model.provider, peer, error: classified.message });
		return classified;
	}
	if (apiKey) return apiKey;
	if (!layered && getProviderDefinition(model.provider)?.allowsMissingApiKey) {
		return stageDirectGatewaySelection(opts, model, { apiKey: NO_AUTH_SENTINEL }, "keyless");
	}
	opts.activityRequest?.refuse("credential_unavailable");
	return {
		status: 401,
		type: "authentication_error",
		message: `No credential available for provider ${model.provider}`,
	};
}

/**
 * {@link resolveGatewayApiKey} for a route that names a provider rather than a
 * model (a service the provider's login authorizes). `keyOptions` carries the
 * request's abort signal.
 */
export async function resolveGatewayProviderKey(
	opts: AuthGatewayCredentialOptions,
	provider: string,
	sessionId: string,
	peer: string,
	keyOptions: AuthApiKeyOptions,
): Promise<ResolvedApiKey | GatewayErrorClassification> {
	let apiKey: ResolvedApiKey | undefined;
	try {
		apiKey = await opts.storage.keys.getWithCredential(
			provider,
			gatewayCredentialSessionId(opts, provider, sessionId),
			keyOptions,
		);
	} catch (error) {
		const classified = classifyGatewayError(error);
		logger.warn("auth-gateway getApiKey threw", { provider, peer, error: classified.message });
		return classified;
	}
	if (apiKey) return apiKey;
	if (getProviderDefinition(provider)?.allowsMissingApiKey) return { apiKey: NO_AUTH_SENTINEL };
	return {
		status: 401,
		type: "authentication_error",
		message: `No credential available for provider ${provider}`,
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
	serviceTier: ServiceTier | undefined,
	resolveSibling?: () => Promise<ResolvedApiKey | undefined>,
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
	return resolveAfterRotation(
		rotation,
		error,
		resolveSibling ??
			(() => storage.keys.getWithCredential(provider, sessionId, modelKeyOptions(model, signal, serviceTier))),
	);
}

/**
 * Model-scoped key options: usage ranking by model id, routing to accounts
 * discovery saw serve it, and a preference for those offering `serviceTier`.
 */
function modelKeyOptions(model: Model<Api>, signal: AbortSignal, serviceTier?: ServiceTier): AuthApiKeyOptions {
	return {
		modelId: model.id,
		accountIds: model.accountAccess && Object.keys(model.accountAccess),
		serviceTier,
		serviceTierAccounts: serviceTierOffersByAccount(model, serviceTier),
		signal,
	};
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
	const poolBindings = initialKey.poolBinding ? new Map([[initialKey.apiKey, initialKey.poolBinding]]) : undefined;
	// One resolver serves many requests, and they fail out of order, so the
	// token a 401 rejected is looked up from the bearer that request sent.
	const provenance = createOAuthProvenance();
	provenance.record(initialKey);
	return async ({ lastChance, error, signal, previousKey, serviceTier }) => {
		if (initialKey.apiKey === NO_AUTH_SENTINEL && initialKey.credentialId === undefined) {
			return error === undefined ? initialKey : undefined;
		}
		const sig = signal ?? requestSignal;
		const rejectedAccessToken = provenance.accessFor(previousKey);
		if (initialKey.credentialPin) {
			// A pinned request may refresh this row, but never rotate to a sibling.
			if (lastChance && error !== undefined) return undefined;
			await storage.credentials.revalidate();
			let pinned = await resolvePinnedGatewayApiKey(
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
			if (pinned && opts.probe && opts.probe.binding) {
				opts.probe.refreshed ||= pinned.oauthRenewed === true;
				opts.probe.binding.expiresAt = pinned.oauthExpiresAt ?? null;
			}
			provenance.record(pinned);
			if (pinned) {
				// Revalidating a pin keeps the admission decision, including video job pins
				// created after normal selection. It is not a new owner choice.
				pinned = opts.activityRequest?.selection?.inherit(pinned, initialKey) ?? pinned;
				onResolvedKey?.(pinned);
			}
			return pinned;
		}
		if (error === undefined) {
			lastKey = initialKey.apiKey;
			return initialKey;
		}
		if (poolBindings) {
			const failedBearer = previousKey ?? lastKey;
			const binding = poolBindings.get(failedBearer);
			if (!binding) return undefined;
			let next: GatewayResolvedApiKey | undefined;
			if (lastChance) {
				next = await refreshGatewayApiKeyAfterAuthError(
					storage,
					model,
					gatewayCredentialSessionId(opts, model.provider, sessionId),
					model.provider,
					failedBearer,
					error,
					sig,
					format,
					peer,
					serviceTier,
					() => resolveLayeredGatewayApiKey(opts, model, sessionId, sig, binding.id),
				);
			} else {
				const current = storage.credentials.list(model.provider).find(row => row.id === binding.id);
				if (!opts.client || opts.client.allowsCredential(model.provider, current)) {
					next = await resolvePinnedGatewayApiKey(
						storage,
						model,
						gatewayPoolSessionId(opts, sessionId),
						sig,
						binding,
						true,
						rejectedAccessToken,
						true,
					);
				}
			}
			if (next) {
				if (!lastChance) next = opts.activityRequest?.selection?.inherit(next) ?? next;
				provenance.record(next);
				poolBindings.set(next.apiKey, next.poolBinding ?? binding);
				lastKey = next.apiKey;
				onResolvedKey?.(next);
			}
			return next;
		}
		if (!lastChance) {
			let refreshed = await storage.keys.getWithCredential(
				model.provider,
				gatewayCredentialSessionId(opts, model.provider, sessionId),
				{
					...modelKeyOptions(model, sig, serviceTier),
					forceRefresh: true,
					refreshReason: refreshReasonFor(error),
					rejectedAccessToken,
				},
			);
			provenance.record(refreshed);
			lastKey = refreshed?.apiKey ?? lastKey;
			if (refreshed) {
				refreshed = stageDirectGatewaySelection(opts, model, refreshed, "native_policy");
				onResolvedKey?.(refreshed);
			}
			return refreshed;
		}
		let next = await refreshGatewayApiKeyAfterAuthError(
			storage,
			model,
			gatewayCredentialSessionId(opts, model.provider, sessionId),
			model.provider,
			previousKey ?? lastKey,
			error,
			sig,
			format,
			peer,
			serviceTier,
		);
		provenance.record(next);
		lastKey = next?.apiKey ?? lastKey;
		if (next) {
			next = stageDirectGatewaySelection(opts, model, next, "native_policy");
			onResolvedKey?.(next);
		}
		return next;
	};
}

/**
 * The session a request's credential lookup resolves under: a scoped client's
 * own restricted session for a provider it binds. Asked on every lookup, not
 * once per request, so a retry after the client's restriction is lifted fails
 * instead of resolving unrestricted.
 */
function gatewayCredentialSessionId(opts: AuthGatewayCredentialOptions, provider: string, sessionId: string): string {
	return opts.client?.credentialSessionId(provider, sessionId) ?? sessionId;
}

const ACCOUNT_OVERRIDE_HEADER =
	/^(?:authorization|proxy-authorization|api-key|x-api-key|x-goog-api-key|cookie|chatgpt-account-id|openai-organization|openai-project|anthropic-organization-id|anthropic-user-profile-id)$/i;
const MAX_PENDING_METER_HEADERS = 32;
const pendingMeterHeaders = new WeakMap<AuthGatewayDrainRecorder, number>();

interface MeteredBearer {
	binding: CredentialBinding;
	accountId?: string;
}

/**
 * One request's immutable credential generations. Match each HTTP exchange to
 * the bearer it actually sends before awaiting the response, not to the key
 * most recently picked by a retry. The broker checks the binding again.
 */
export function gatewayMeterAttempts(
	{ storage, drain, probe }: AuthGatewayRouteOptions,
	model: Model<Api>,
	options: SimpleStreamOptions,
	track?: (task: Promise<void>) => void,
) {
	if (
		!drain ||
		model.resolveHeaders ||
		options.userProfileId ||
		[model.headers, options.headers].some(
			headers => headers && Object.keys(headers).some(name => ACCOUNT_OVERRIDE_HEADER.test(name)),
		)
	)
		return undefined;
	if (probe?.model?.listed === false) {
		try {
			drain.protectModelScope?.(authGatewayDrainMatchKey(model.id));
		} catch {
			// Passive measurement must not affect inference.
		}
	}
	const byBearer = new Map<string, MeteredBearer | undefined>();
	const byId = new Map<number, CredentialBinding | undefined>();
	const remember = (resolved: ResolvedApiKey): void => {
		const id = resolved.credentialId;
		if (id === undefined) return;
		const row = storage.credentials.list(model.provider).find(candidate => candidate.id === id);
		const material = resolved.oauthAccess ?? resolved.apiKey;
		const binding = row && bindMeterCredential(row, material);
		if (!row || !binding) {
			byId.set(id, undefined);
			byBearer.set(material, undefined);
			return;
		}
		// Terminal usage carries a row id, not a bearer. If that row changed within
		// the turn, usage that cannot distinguish the two generations stays unbound.
		if (!byId.has(id)) byId.set(id, binding);
		else if (byId.get(id)?.fingerprint !== binding.fingerprint) byId.set(id, undefined);
		if (!byBearer.has(material)) {
			byBearer.set(material, {
				binding,
				accountId: row.credential.type === "oauth" ? row.credential.accountId : undefined,
			});
		} else if (byBearer.get(material)?.binding.fingerprint !== binding.fingerprint) {
			byBearer.set(material, undefined);
		}
	};
	let unverifiedTransport = false;
	const onRequest = (input: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const authorization = headers.get("authorization");
		const bearer = /^Bearer ([^\s,]+)$/i.exec(authorization ?? "")?.[1];
		const key = headers.get("x-api-key") ?? headers.get("api-key");
		const sent =
			authorization === null
				? key
					? byBearer.get(key)
					: undefined
				: bearer && !key
					? byBearer.get(bearer)
					: undefined;
		const accountId = headers.get("chatgpt-account-id");
		const verified =
			sent && (!accountId || accountId === sent.accountId) && !headers.has("anthropic-user-profile-id");
		return (response: Pick<Response, "headers" | "status" | "redirected">, capturedAt: number): void => {
			if (!verified || response.redirected) {
				unverifiedTransport = true;
				return;
			}
			const observationHeaders = pickMeterHeaders(response.headers);
			const pending = pendingMeterHeaders.get(drain) ?? 0;
			if (observationHeaders && storage.usage.observeMeterHeaders && pending < MAX_PENDING_METER_HEADERS) {
				pendingMeterHeaders.set(drain, pending + 1);
				const task = storage.usage
					.observeMeterHeaders(sent.binding, observationHeaders, response.status, capturedAt)
					.then(observation => {
						if (observation) drain.observe(observation);
					})
					.catch(() => {
						// Observation failure neither delays nor changes inference.
					})
					.finally(() => pendingMeterHeaders.set(drain, (pendingMeterHeaders.get(drain) ?? 1) - 1));
				track?.(task);
			}
		};
	};
	return {
		remember,
		bindingFor: (id: number | undefined) => (unverifiedTransport || id === undefined ? undefined : byId.get(id)),
		onRequest: storage.usage.observeMeterHeaders ? onRequest : undefined,
	};
}

/** How {@link recordGatewayUsage} settles one usage report. */
export interface GatewayUsageSettlement {
	/** When the usage happened, epoch ms; defaults to now. Prices time-based models. */
	at?: number;
	/** Gateway dispatch lower bound for chat metering; billing still uses {@link at}. */
	meterStartedAt?: number;
	/** Explicit USD charge decoded by a route, when it is not on {@link Usage.billedUsd}. */
	billedUsd?: number;
	/** Exact credential generation for metered chat usage; unbound traffic is not attributable. */
	binding?: CredentialBinding;
}

/**
 * The spend ledger's view of one usage report: the catalog estimate per side
 * and the billed total when the upstream reported one.
 *
 * Without a billed total the usage's priced components are the estimate
 * (including provider adjustments such as service-tier rates). When an
 * upstream bill has replaced those components, reprice the tokens at the
 * catalog rate. An aggregate cost alone is not evidence of a bill.
 */
function gatewaySpendCharge(model: Model<Api>, usage: Usage, settle: GatewayUsageSettlement): AuthGatewaySpendCharge {
	const { cost } = usage;
	const reported = settle.billedUsd ?? usage.billedUsd;
	const billedUsd = reported !== undefined && Number.isFinite(reported) && reported >= 0 ? reported : undefined;
	const estimatedInputUsd = cost.input + cost.cacheRead + cost.cacheWrite;
	if (billedUsd === undefined && estimatedInputUsd + cost.output > 0) {
		return { estimatedInputUsd, estimatedOutputUsd: cost.output };
	}
	// Billed, or tokens reported with no price on them: estimate from the catalog, so a
	// capped key is never charged nothing for tokens it used.
	const estimate = calculateCost(
		model,
		{ ...usage, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		settle.at,
	);
	// No bill is different from a reported bill of zero.
	return {
		estimatedInputUsd: estimate.input + estimate.cacheRead + estimate.cacheWrite,
		estimatedOutputUsd: estimate.output,
		...(billedUsd !== undefined && { billedUsd }),
	};
}

/**
 * Settle one upstream request: the one place every route's usage goes.
 *
 * Attributes the usage to the originating client via the broker's
 * observed-usage channel (`AuthStorage.usage.observe`, batched by the remote
 * store), and settles synchronous inference against the spend ledger. The
 * video worker commits its delayed debit separately before reporting it here.
 * Member accounting
 * records both capped and uncapped usage separately from the named cap. Error/aborted turns still record — the
 * provider billed whatever the partial turn consumed; results with neither
 * tokens nor cost (pre-flight failures) are skipped. A split judgment
 * reporting partial usage calls this once per report. Chat usage also reaches
 * the measure-only drain meter, using the available binding.
 * Returns whether the drain meter has coverage from the report. Billing may
 * accept a report (e.g. a zero bill) with no usable bound meter sample.
 */
export function recordGatewayUsage(
	opts: AuthGatewayUsageOptions,
	model: Model<Api>,
	client: ClientUsageIdentity,
	usage: Usage,
	settle: GatewayUsageSettlement = {},
): boolean {
	const costUsd = usage.cost.total;
	const tokenCount = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	const emptyUsage =
		tokenCount === 0 &&
		!(usage.totalTokens > 0) &&
		!(costUsd > 0) &&
		usage.billedUsd === undefined &&
		settle.billedUsd === undefined;
	if (emptyUsage) return false;
	let charge: AuthGatewaySpendCharge | undefined;
	if (opts.activityRequest || opts.spendReservation || (opts.client && opts.spendLedger)) {
		charge = gatewaySpendCharge(model, usage, settle);
		opts.activityRequest?.usage(usage, charge);
		if (opts.spendReservation) opts.spendReservation.charge(charge);
		else if (opts.client) {
			opts.spendLedger?.charge(opts.client.spend ? opts.client.name : undefined, charge, opts.client.memberId);
		}
	}
	const tokens = {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
	};
	// The raw unlisted selector is an owner-supplied string, not a trusted telemetry label.
	const probe = opts.probe !== undefined;
	const unlistedProbe = probe && !opts.activityRequest?.listedModel;
	const usageModel = unlistedProbe ? UNLISTED_PROBE_MODEL_LABEL : model.id;
	opts.storage.usage.observe({
		provider: model.provider,
		model: usageModel,
		at: settle.at,
		usage: tokens,
		costUsd,
		client: probe ? { ...client, app: "proxy-owner-probe" } : client,
	});
	if (opts.drain && settle.meterStartedAt !== undefined) {
		const disposition = authGatewayPriceDisposition(model);
		const estimate =
			settle.binding && disposition === "priced" ? (charge ?? gatewaySpendCharge(model, usage, settle)) : undefined;
		const meterCostUsd = estimate
			? estimate.estimatedInputUsd + estimate.estimatedOutputUsd
			: disposition === "free"
				? 0
				: costUsd;
		if (
			settle.binding?.provider === model.provider &&
			(!Number.isFinite(tokenCount) ||
				tokens.input < 0 ||
				tokens.output < 0 ||
				tokens.cacheRead < 0 ||
				tokens.cacheWrite < 0 ||
				(tokenCount === 0 && (disposition === "unknown" || !Number.isFinite(meterCostUsd) || meterCostUsd <= 0)))
		) {
			return false;
		}
		opts.drain.record({
			client: opts.client?.name,
			...(probe && { source: "owner_probe" as const }),
			provider: model.provider,
			model: usageModel,
			...(unlistedProbe && { modelScopeKey: authGatewayDrainMatchKey(model.id) }),
			binding: settle.binding,
			at: Date.now(),
			startedAt: settle.meterStartedAt,
			tokens,
			costUsd: meterCostUsd,
			costDisposition: disposition === "unknown" ? "unknown" : "catalog-estimated",
		});
		return true;
	}
	return false;
}
