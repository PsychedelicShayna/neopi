/**
 * `npi auth-gateway` command handlers.
 *
 * Boots a forward-proxy server that lets less-trusted clients (the macOS
 * usage widget, robomp containers, …) make provider API calls without ever
 * seeing the access token. The gateway is itself a broker client and
 * resolves credentials through the configured broker (via the same
 * `OMP_AUTH_BROKER_URL` / `auth.broker.url` precedence used elsewhere).
 *
 * Sub-verbs:
 *   - `serve [--bind=…] [--trust-proxy-headers] [--clients=<file>]` — boots the gateway against the configured broker.
 *     Without `--clients` (and without `--no-auth`) it serves the keys in `<config-dir>/auth-gateway.clients.json`
 *     when that file exists.
 *   - `stdio` — serves the same routes as JSON lines on stdin/stdout with this omp's own credentials
 *     and model roles (`auth-gateway-stdio.ts`).
 *   - `token` / `token --regenerate` — manages the gateway bearer token file.
 *   - `status` — checks the configured broker and owner token, even when HTTP is not running.
 *   - `link [--host=…] [--name=…] [--bind=…]` — prints one connection link for the running gateway.
 *   - `key <create|list|set|revoke> [name] [--clients=<file>]` — manages scoped client keys in the clients file
 *     (`auth-gateway-keys.ts`).
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type Api,
	AuthStorage,
	type CompletionProbe,
	type CompletionProbeInput,
	type CredentialCompletionResult,
	completeSimple,
	type Model,
	type OAuthRequestIdentity,
} from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	loadAuthBrokerAccountPool,
	RemoteAuthCredentialStore,
	type SnapshotResponse,
} from "@oh-my-pi/pi-ai/auth-broker";
import { bindMeterCredential, type MeterObservation } from "@oh-my-pi/pi-ai/auth/meter-observation";
import {
	AUTH_GATEWAY_HEALTH_SERVICE,
	AuthGatewayActivity,
	AuthGatewayDrainMeter,
	AuthGatewayProbePresets,
	AuthGatewaySpendFileStore,
	AuthGatewaySpendLedger,
	type AuthGatewayModelRefresh,
	type AuthGatewayServerHandle,
	authGatewayLinkBaseUrl,
	DEFAULT_AUTH_GATEWAY_BIND,
	defaultAuthGatewayLinkHost,
	formatAuthGatewayLink,
	isLoopbackHost,
	type ModelResolveOptions,
	parseAuthGatewayClients,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { parseBind } from "@oh-my-pi/pi-ai/utils/parse-bind";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import { type GeneratedProvider, getBundledModels, getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { apiServesKind, type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { APP_NAME, getConfigRootDir, logger, VERSION, withTimeout, wrapFetchForExtraCa } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { buildUnlistedModel, ModelRegistry } from "../config/model-registry";
import { cfgDisabledProviders, cfgModelProviderOrder } from "../config/model-settings";
import { resolveProviderModelReference } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import {
	type AuthBrokerClientConfig,
	applyUnpausedProviders,
	gatewaySelectionPolicy,
	loadEffectiveAuthAccountPolicyConfig,
	resolveAuthBrokerConfig,
	resolveEffectiveSettings,
} from "../session/auth-broker-config";
import { createAuthGatewayAdminHook } from "./auth-gateway-admin";
import { GATEWAY_MODEL_KINDS, runAuthGatewayStdio } from "./auth-gateway-stdio";
import {
	type AuthGatewayKeyFlags,
	getAuthGatewayClientsPath,
	loadAuthGatewayServeClients,
	runAuthGatewayKeyCommand,
} from "./auth-gateway-keys";
import { gatewayLocalUrl, type GatewayLifetime, readGatewayRuntime, withGatewayLifetime } from "./auth-gateway-runtime";
import { generateToken, readTokenFile, writeTokenFile } from "./token-file";

export type AuthGatewayAction = "serve" | "stdio" | "token" | "status" | "check" | "link" | "key";

export interface AuthGatewayCommandArgs {
	action: AuthGatewayAction;
	/** `key`: the verb (`create`, `list`, `set`, `revoke`) and the key's name. */
	keyArgs?: { verb: string | undefined; name: string | undefined };
	flags: AuthGatewayKeyFlags & {
		json?: boolean;
		bind?: string;
		regenerate?: boolean;
		trustProxyHeaders?: boolean;
		/**
		 * Disable bearer-token auth on inbound requests. Useful when the gateway
		 * is bound to loopback (the default `127.0.0.1:4000`) and you don't want
		 * to wire token-paste plumbing into every local client.
		 */
		noAuth?: boolean;
		/**
		 * Strict mode for `check` — additionally exercise every credential
		 * against its provider's chat-completion endpoint. The usage probe (run
		 * unconditionally) can pass while the chat endpoint still 401s the same
		 * bearer, so strict mode is the definitive "is this credential
		 * actually usable" signal. Slower and consumes a tiny amount of quota.
		 */
		strict?: boolean;
		/**
		 * `serve`: JSON file of scoped client tokens, each limited to its own
		 * models and broker OAuth accounts. Re-read while serving. `key`: the
		 * file to edit. Default `<config-dir>/auth-gateway.clients.json`.
		 */
		clients?: string;
		/** `link`: host other machines use to reach the gateway (default: bind host, or the LAN address for 0.0.0.0). */
		host?: string;
		/** `link`: gateway label carried in the link (default: this machine's hostname). */
		name?: string;
	};
}

const ACTIONS: readonly AuthGatewayAction[] = ["serve", "stdio", "token", "status", "check", "link", "key"];

function getTokenFilePath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.token");
}

/**
 * Atomically create the token file, refusing to clobber an existing one.
 * Returns `true` on success, `false` when the file already existed (so the
 * caller re-reads it instead of racing another concurrent `ensureToken`).
 */
async function createTokenExclusive(token: string): Promise<boolean> {
	const file = getTokenFilePath();
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	try {
		// `wx` = O_CREAT | O_EXCL — fails with EEXIST if the file is already there.
		await fs.writeFile(file, token, { flag: "wx", mode: 0o600 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw err;
	}
	try {
		await fs.chmod(file, 0o600);
	} catch {
		// Best-effort (e.g. Windows).
	}
	return true;
}

async function ensureToken(): Promise<string> {
	const existing = await readTokenFile(getTokenFilePath());
	if (existing) return existing;
	const token = generateToken();
	if (await createTokenExclusive(token)) return token;
	// Another concurrent invocation won the create race; read what they wrote.
	const fromRace = await readTokenFile(getTokenFilePath());
	if (fromRace) return fromRace;
	// File existed-then-disappeared between EEXIST and read; last resort, write
	// our generated token unconditionally so callers don't see an empty string.
	await writeTokenFile(getTokenFilePath(), token);
	return token;
}

function createBrokerClient(brokerConfig: AuthBrokerClientConfig): AuthBrokerClient {
	return new AuthBrokerClient({ url: brokerConfig.url, token: brokerConfig.token });
}

async function fetchBrokerSnapshot(client: AuthBrokerClient, outputLocale = getLocale()): Promise<SnapshotResponse> {
	const result = await client.fetchSnapshot();
	if (result.status !== 200) throw new Error(t(outputLocale, "cli.commands.auth-gateway.noInitialSnapshot"));
	return result.snapshot;
}

/**
 * How often a long-lived `serve` rebuilds its catalog from the registry so
 * models discovered after boot become routable without a restart. `refresh()`
 * reuses the `models.db` cache and only hits the network when a provider's
 * cached row is stale, so a short interval stays cheap.
 */
const CATALOG_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How often a long-lived `serve` polls the broker-backed store for credential
 * changes made by another process (a `login`/`logout` on the host). Kept below
 * {@link RemoteAuthCredentialStore}'s background idle window so the poll's
 * activity ping keeps the snapshot stream warm and new generations arrive
 * promptly. When the poll reports a change, the served catalog is rebuilt so a
 * newly-credentialed provider becomes routable and a removed one stops being
 * advertised.
 */
const CREDENTIAL_SYNC_INTERVAL_MS = 10 * 1000;

/**
 * How often `serve --clients` re-reads its clients file. Its own timer rather
 * than the credential sync's: a slow or failing broker poll must never delay
 * revoking a client.
 */
const CLIENTS_RELOAD_INTERVAL_MS = 10 * 1000;

/**
 * Re-read a `--clients` file and apply it when its text changed. A read, parse,
 * or gateway validation failure disables scoped admission without retiring
 * the last valid roster. A valid empty roster sends `[]` and retires the keys.
 * Polls never overlap, so a slow read cannot apply an older file over a newer
 * one. `appliedText` is the file text the gateway started with, or `undefined`
 * when it started without the file: a missing file is then left alone until
 * it appears.
 */
export function createAuthGatewayClientsReloader(
	filePath: string,
	appliedText: string | undefined,
	setClients: AuthGatewayServerHandle["setClients"],
): () => Promise<void> {
	let applied: string | undefined = appliedText;
	let inFlight: Promise<void> | undefined;
	const reload = async (): Promise<void> => {
		try {
			const text = await Bun.file(filePath).text();
			if (text === applied) return;
			setClients(parseAuthGatewayClients(text));
			applied = text;
			logger.info("auth-gateway clients reloaded", { path: filePath });
		} catch (error) {
			if (applied === undefined) return;
			applied = undefined;
			setClients(undefined);
			logger.error("auth-gateway clients file rejected; refusing every client token until it is fixed", {
				path: filePath,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	return () => {
		inFlight ??= reload().finally(() => {
			inFlight = undefined;
		});
		return inFlight;
	};
}

/** Every registry model of a kind the gateway can route, bundled catalog order within each kind. */
export function gatewayRoutableModels(registry: ModelRegistry): Model<Api>[] {
	const models: Model<Api>[] = [];
	for (const kind of GATEWAY_MODEL_KINDS) models.push(...registry.getAll(kind));
	return models;
}

/**
 * Providers the broker holds a credential for, minus `disabledProviders`. Recomputed on
 * every rebuild so a later login or logout reaches the served catalog.
 */
export function gatewayRoutableProviders(storage: AuthStorage, settings: Settings): Set<string> {
	const disabled = new Set(cfgDisabledProviders.get(settings));
	const providers = new Set<string>();
	for (const entry of storage.credentials.snapshot().credentials) {
		if (!disabled.has(entry.provider)) providers.add(entry.provider);
	}
	return providers;
}

/**
 * One catalog rebuild's served models, indexed by the ids clients send. Built by
 * {@link indexModelsByRequestId}, read by {@link resolveGatewayModel} and `/v1/models`.
 */
export interface GatewayModelIndex {
	/**
	 * Every served model, catalog order. One array per rebuild:
	 * `resolveProviderModelReference` caches its lookups on the array identity.
	 */
	readonly models: readonly Model<Api>[];
	/** `provider/id` → model. */
	readonly qualified: ReadonlyMap<string, Model<Api>>;
	/**
	 * Bare `id` → its models grouped into provider-priority tiers, best first.
	 * A tier holds the providers sharing one rank (every provider the priority
	 * order leaves unranked shares the last), sorted by provider id.
	 */
	readonly bare: ReadonlyMap<string, readonly (readonly Model<Api>[])[]>;
	/**
	 * Served provider → kind → the first listed model of that kind on an api
	 * that serves it. An unlisted `provider/id` borrows its transport from here.
	 */
	readonly templates: ReadonlyMap<string, ReadonlyMap<ModelKind, Model<Api>>>;
}

/**
 * Index the models of credentialed providers by the request ids clients may
 * send: `provider/id` names one model, a bare `id` every served model of that
 * id. Bare ids rank by provider priority (`providerOrder`, the
 * `modelProviderOrder` setting, ahead of the built-in native-before-mirror
 * order), then provider id — never catalog position, which every discovery
 * refresh reshuffles.
 */
export function indexModelsByRequestId(
	models: readonly Model<Api>[],
	providersWithCreds: ReadonlySet<string>,
	providerOrder?: readonly string[],
): GatewayModelIndex {
	const served = models.filter(model => providersWithCreds.has(model.provider));
	const priority = buildModelProviderPriorityRank(providerOrder);
	const rankOf = (model: Model<Api>): number => priority.get(model.provider.toLowerCase()) ?? Number.POSITIVE_INFINITY;
	const qualified = new Map<string, Model<Api>>();
	const byId = new Map<string, Model<Api>[]>();
	const templates = new Map<string, Map<ModelKind, Model<Api>>>();
	for (const model of served) {
		qualified.set(`${model.provider}/${model.id}`, model);
		const sameId = byId.get(model.id);
		if (sameId) sameId.push(model);
		else byId.set(model.id, [model]);
		const kind = modelKind(model);
		if (model.variant || !apiServesKind(model.api, kind)) continue;
		let byKind = templates.get(model.provider);
		if (!byKind) {
			byKind = new Map();
			templates.set(model.provider, byKind);
		}
		if (!byKind.has(kind)) byKind.set(kind, model);
	}
	const bare = new Map<string, Model<Api>[][]>();
	for (const [id, candidates] of byId) {
		candidates.sort((a, b) => rankOf(a) - rankOf(b) || a.provider.localeCompare(b.provider));
		const tiers: Model<Api>[][] = [];
		let tierRank: number | undefined;
		for (const model of candidates) {
			const rank = rankOf(model);
			if (rank === tierRank) tiers[tiers.length - 1].push(model);
			else tiers.push([model]);
			tierRank = rank;
		}
		bare.set(id, tiers);
	}
	return { models: served, qualified, bare, templates };
}

/**
 * An unlisted `id` of a served provider, built by the catalog's unknown-model
 * inference on that provider's chat transport, then rebuilt on the transport
 * of the kind the rules infer for it (a judge id on OpenRouter rides Decisions,
 * not chat) when the provider lists a model of that kind.
 */
function passThroughModel(id: string, templates: ReadonlyMap<ModelKind, Model<Api>>): Model<Api> | undefined {
	const first = templates.get("chat") ?? templates.values().next().value;
	if (!first) return undefined;
	const model = buildUnlistedModel(id, first);
	const kindTemplate = templates.get(modelKind(model));
	return kindTemplate && kindTemplate.api !== model.api ? buildUnlistedModel(id, kindTemplate) : model;
}

/**
 * Resolve a client-requested model id: the exact `provider/id`, else the bare
 * `id`'s best candidate — the first priority tier `options.accepts` admits any
 * model from, preferring one on the route's `options.api` within it. A
 * `provider/id` of a served provider then resolves the way `--model` does
 * (case, revision spelling, aliases, OpenRouter routing variants such as
 * `openrouter/<id>:floor` cloned from their base), and failing that passes
 * through as an unlisted model (see {@link passThroughModel}) priced and sized
 * only by the catalog's inference for that id. Bare ids never pass through, and
 * a refused `provider/id` resolves to nothing.
 */
export function resolveGatewayModel(
	id: string,
	index: GatewayModelIndex,
	options?: ModelResolveOptions,
): Model<Api> | undefined {
	const accepts = options?.accepts ?? (() => true);
	const exact = index.qualified.get(id);
	if (exact) return accepts(exact) ? exact : undefined;
	for (const tier of index.bare.get(id) ?? []) {
		const admitted = tier.filter(accepts);
		if (admitted.length > 0) return admitted.find(model => model.api === options?.api) ?? admitted[0];
	}
	const slash = id.indexOf("/");
	if (slash <= 0 || slash === id.length - 1) return undefined;
	const provider = id.slice(0, slash);
	const templates = index.templates.get(provider);
	if (!templates) return undefined;
	const modelId = id.slice(slash + 1);
	const model = resolveProviderModelReference(provider, modelId, index.models) ?? passThroughModel(modelId, templates);
	return model && accepts(model) ? model : undefined;
}

/**
 * Serialize catalog rebuilds so `registry.refresh()` passes never overlap,
 * while guaranteeing a forced rebuild requested mid-flight runs a forced pass
 * afterward. Without the follow-up pass a credential change arriving during a
 * weaker cached rebuild would piggyback on it and miss an account-scoped
 * catalog change. Non-forced requests during an in-flight rebuild simply
 * coalesce onto it. `rebuild(force, provider)` asks for a forced pass over that
 * provider alone (`run(true, providers)`); providers requested mid-flight run
 * together in one follow-up pass, which a forced full pass replaces. Returns
 * `rebuild(force?, provider?)`; its promise resolves once the catalog reflects
 * that call's requirement.
 */
export function createSerializedRebuilder(
	run: (force: boolean, providers?: ReadonlySet<string>) => Promise<void>,
): (force?: boolean, provider?: string) => Promise<void> {
	let inFlight: Promise<void> | null = null;
	let forcedQueued = false;
	const queuedProviders = new Set<string>();
	const rebuild = (force = false, provider?: string): Promise<void> => {
		if (inFlight) {
			if (provider !== undefined) queuedProviders.add(provider);
			else if (force) forcedQueued = true;
			return inFlight;
		}
		inFlight = (async () => {
			try {
				await (provider === undefined ? run(force) : run(true, new Set([provider])));
				while (forcedQueued || queuedProviders.size > 0) {
					if (forcedQueued) {
						forcedQueued = false;
						queuedProviders.clear();
						await run(true);
					} else {
						const providers = new Set(queuedProviders);
						queuedProviders.clear();
						await run(true, providers);
					}
				}
			} finally {
				inFlight = null;
				forcedQueued = false;
				queuedProviders.clear();
			}
		})();
		return inFlight;
	};
	return rebuild;
}

/**
 * The `refreshModels` hook `serve` gives the gateway: a forced live discovery
 * of one served provider (or all of them) through `rebuild`, answering how many
 * models that scope serves afterward. An unserved provider answers `undefined`
 * without touching discovery. Concurrent calls for the same scope share one
 * pass instead of queueing another behind it.
 */
export function createGatewayModelRefresher(
	rebuild: (force?: boolean, provider?: string) => Promise<void>,
	catalog: () => { readonly models: readonly Model<Api>[]; readonly providers: { has(provider: string): boolean } },
): (provider?: string) => Promise<AuthGatewayModelRefresh | undefined> {
	const pending = new Map<string, Promise<AuthGatewayModelRefresh>>();
	return provider => {
		if (provider !== undefined && !catalog().providers.has(provider)) return Promise.resolve(undefined);
		const key = provider ?? "";
		const existing = pending.get(key);
		if (existing) return existing;
		const refresh = (async (): Promise<AuthGatewayModelRefresh> => {
			try {
				await rebuild(true, provider);
				const models = catalog().models;
				if (provider === undefined) return { scope: "all", models: models.length };
				return { scope: "provider", provider, models: models.filter(model => model.provider === provider).length };
			} finally {
				pending.delete(key);
			}
		})();
		pending.set(key, refresh);
		return refresh;
	};
}

async function serveGateway(
	flags: AuthGatewayCommandArgs["flags"],
	{ signal, publish }: GatewayLifetime,
): Promise<void> {
	await using resources = new AsyncDisposableStack();
	const brokerConfig = await resolveAuthBrokerConfig();
	if (!brokerConfig) {
		throw new Error(t("cli.commands.auth-gateway.serveRequiresBroker", { app: APP_NAME }));
	}
	if (flags.clients !== undefined && flags.noAuth) {
		throw new Error(t("cli.commands.auth-gateway.clientRequiresAuth"));
	}
	const bind = flags.bind ?? DEFAULT_AUTH_GATEWAY_BIND;
	const gatewayToken = flags.noAuth ? null : await ensureToken();
	// Read before touching the broker, so a bad file fails the command at once. Without
	// `--clients`, keys made by `auth-gateway key` are served from the default file when it exists.
	const served = await loadAuthGatewayServeClients(flags.clients, flags.noAuth === true);
	const clientsPath = served?.path;
	const clientsText = served?.text;
	const clients = served?.clients;

	// Build a broker-backed AuthStorage — same pattern as discoverAuthStorage()
	// in sdk.ts. The gateway never touches local SQLite.
	const accountPool = await loadAuthBrokerAccountPool();
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	const { accountPolicies, defaultReservePct } = await loadEffectiveAuthAccountPolicyConfig({ settings });
	const { accountPolicies: declared } = await loadEffectiveAuthAccountPolicyConfig({ settings, operatorOnly: true });
	const client = createBrokerClient(brokerConfig);
	const initial = await client.fetchSnapshot({ signal });
	if (initial.status !== 200) throw new Error(t("cli.commands.auth-gateway.noInitialSnapshot"));
	const initialSnapshot = initial.snapshot;
	const store = new RemoteAuthCredentialStore({
		client,
		initialSnapshot,
		accountPool,
		includeResetOffers: true,
	});
	// Refresh + usage both flow through the store's broker hooks automatically —
	// `RemoteAuthCredentialStore.refreshOAuthCredential` and `.fetchUsageReports`.
	// AuthStorage discovers them when no explicit option overrides them, so the
	// gateway only needs to construct the store and pass it in.
	const storage = new AuthStorage(store, {
		sourceLabel: `broker ${brokerConfig.url}`,
		accountPolicies: accountPolicies.flatMap(({ capacityClass, ...policy }) =>
			capacityClass === undefined ||
			policy.priority !== undefined ||
			policy.reservePct !== undefined ||
			policy.reclaimAbovePct !== undefined
				? [policy]
				: [],
		),
		gatewayCapacityPolicies: declared.flatMap(({ provider, account, capacityClass }) =>
			capacityClass === undefined ? [] : [{ provider, account, capacityClass }],
		),
		defaultReservePct,
	});
	resources.defer(() => storage.close());
	await storage.credentials.reload();

	// Build the model resolver + catalog from the ModelRegistry — the same
	// component the TUI/CLI use — scoped to providers we hold credentials for.
	// `getAll()` is a superset of the bundled catalog (bundled first, then
	// cached + broker-discovered), so the discovery-only models NeoPi itself
	// reaches become routable through the gateway instead of freezing on the
	// compiled snapshot. `ignoreLocalModelConfig` keeps the host's `models.yml`
	// out of the picture: client-side provider overrides (baseUrl/apiKey/headers/
	// transport) and custom models must never route a broker-backed gateway or
	// shadow broker credentials. Format handlers ask `resolveModel` to translate
	// a client-requested `model` field into a pi-ai `Model<Api>` before dispatch;
	// `listModels` powers `/v1/models`. `settings` carries `disabledProviders`, so
	// discovery skips disabled providers too.
	const discovery = new AbortController();
	const discoverySignal = AbortSignal.any([signal, discovery.signal]);
	const discoveryFetch = wrapFetchForExtraCa(fetch);
	const registry = new ModelRegistry(storage, undefined, {
		ignoreLocalModelConfig: true,
		settings,
		fetch: async (input, init) => {
			const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
			return await discoveryFetch(input, {
				...init,
				signal: requestSignal ? AbortSignal.any([discoverySignal, requestSignal]) : discoverySignal,
			});
		},
	});
	const jobs = new Set<Promise<void>>();
	const track = (job: Promise<void>): Promise<void> => {
		jobs.add(job);
		const remove = () => jobs.delete(job);
		void job.then(remove, remove);
		return job;
	};
	resources.defer(async () => {
		discovery.abort();
		if (jobs.size === 0) return;
		try {
			await withTimeout(Promise.allSettled(jobs), 2_000, "Proxy catalog and maintenance cleanup timed out");
		} catch (error) {
			logger.warn("auth-gateway stopped waiting for maintenance", { error: String(error) });
		}
	});
	let index = indexModelsByRequestId([], new Set());
	// Rebuild the served catalog (a `registry.refresh()` pass, then re-index
	// against the current credential set). Credential-triggered rebuilds force
	// `online` discovery: an account added to or removed from an
	// already-authenticated provider (e.g. Codex, whose discovery unions
	// per-account catalogs) leaves that provider's model cache fresh, so the
	// default `online-if-uncached` pass would skip the fetch and miss the change
	// for up to a cache TTL. Periodic rebuilds stay cached. `POST
	// /v1/models/refresh` forces `online` discovery of one provider
	// (`refreshProvider`; the others restore from cache) or of all of them.
	const rebuild = async (force: boolean, providers?: ReadonlySet<string>): Promise<void> => {
		discoverySignal.throwIfAborted();
		if (providers) {
			for (const provider of providers) {
				discoverySignal.throwIfAborted();
				await registry.refreshProvider(provider, "online");
			}
		} else {
			await registry.refresh(force ? "online" : "online-if-uncached");
		}
		discoverySignal.throwIfAborted();
		index = indexModelsByRequestId(
			gatewayRoutableModels(registry),
			gatewayRoutableProviders(storage, settings),
			cfgModelProviderOrder.get(settings),
		);
	};
	const rebuildCatalog = createSerializedRebuilder((force, providers) => track(rebuild(force, providers)));
	await raceWithSignal(rebuildCatalog(), discoverySignal);
	const refreshModels = createGatewayModelRefresher(rebuildCatalog, () => ({
		models: index.models,
		providers: index.templates,
	}));

	// Scoped clients' money caps: settled spend survives restarts in a file
	// beside the gateway token; an unreadable file refuses capped clients.
	const spendLedger = new AuthGatewaySpendLedger({
		store: await AuthGatewaySpendFileStore.open(path.join(getConfigRootDir(), "auth-gateway.spend.json")),
	});
	resources.defer(() => spendLedger.close());
	const activity = await AuthGatewayActivity.open(path.join(getConfigRootDir(), "auth-gateway.activity.sqlite"));
	resources.defer(() => activity.close());
	const probePresets = gatewayToken
		? await AuthGatewayProbePresets.open(path.join(getConfigRootDir(), "auth-gateway.probes.sqlite")).catch(() => {
				logger.warn("auth-gateway probe presets unavailable");
				return undefined;
			})
		: undefined;
	if (probePresets) resources.defer(() => probePresets.close());
	// Measure-only account drain attribution; a bad state file restarts measurement, never blocks requests.
	const drain = await AuthGatewayDrainMeter.open({
		path: path.join(getConfigRootDir(), "auth-gateway.drain.json"),
		sample: async () => {
			if (discoverySignal.aborted) return null;
			let observations: MeterObservation[] | null = null;
			try {
				// One canonical refresh still warms routing and heals blocks when the
				// broker has no usable meter sidecar.
				await storage.usage.reports({
					signal: discoverySignal,
					onMeterObservations: samples => {
						observations = samples;
					},
				});
			} catch {
				if (!discoverySignal.aborted) logger.warn("auth-gateway routing usage refresh failed");
			}
			return observations;
		},
	});
	resources.defer(() => drain.close());
	const schedule = (work: () => Promise<void>): void => {
		if (!signal.aborted) track(work());
	};
	signal.throwIfAborted();
	const excludedProviders = new Set(cfgDisabledProviders.get(settings));
	const handle = startAuthGateway({
		storage,
		bind,
		bearerTokens: gatewayToken ? [gatewayToken] : [],
		trustProxyHeaders: flags.trustProxyHeaders,
		version: VERSION,
		resolveModel: (id, options) => resolveGatewayModel(id, index, options),
		listModels: () => index.qualified.values(),
		isListedModel: model => index.qualified.has(`${model.provider}/${model.id}`),
		refreshModels,
		excludeProviders: excludedProviders,
		clients,
		spendLedger,
		selection: gatewaySelectionPolicy(storage, settings),
		activity,
		probePresets,
		probeBrokerBearer: brokerConfig.token,
		// The owner's `/admin` page edits the served clients file (or the default one it would create).
		admin: gatewayToken
			? createAuthGatewayAdminHook(clientsPath ?? getAuthGatewayClientsPath(), {
					drainReport: () =>
						drain.report(
							store.listAuthCredentials().flatMap(row => {
								const binding = !excludedProviders.has(row.provider) && bindMeterCredential(row);
								return binding ? [binding] : [];
							}),
						),
				})
			: undefined,
		drain,
	});
	resources.defer(() => handle.close());
	drain.start();

	// `serve` is long-lived: rebuild the catalog periodically so models
	// discovered after boot (for providers we already hold credentials for)
	// become routable without a restart. A failed rebuild keeps serving the
	// previous catalog. `unref()` so the timer never keeps the process alive on
	// its own.
	const catalogRefresh = setInterval(() => {
		if (!signal.aborted)
			void rebuildCatalog().catch(error => {
				if (!signal.aborted) logger.warn("auth-gateway catalog refresh failed", { error: String(error) });
			});
	}, CATALOG_REFRESH_INTERVAL_MS);
	catalogRefresh.unref();

	// Poll the broker-backed store for credential changes made by another
	// process (host `login`/`logout`). `pollExternalChanges()` reloads the
	// storage's credential view so selection stops 401ing (or stops using a
	// removed credential); the forced rebuild then refetches account-scoped
	// catalogs and updates `/v1/models` and `resolveModel`. `unref()` for the
	// same reason as above.
	const credentialSync = setInterval(
		() =>
			schedule(async () => {
				try {
					if ((await storage.credentials.poll()) && !signal.aborted) await rebuildCatalog(true);
				} catch (error) {
					logger.warn("auth-gateway credential sync failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
		CREDENTIAL_SYNC_INTERVAL_MS,
	);
	resources.defer(() => {
		clearInterval(catalogRefresh);
		clearInterval(credentialSync);
	});
	credentialSync.unref();

	// Re-read the clients file so adding, changing or revoking a client needs
	// no restart. Without a served file, the owner's default file is watched
	// once it appears, so keys made later by `auth-gateway key` or `/admin` are
	// served too. `unref()` for the same reason as above.
	const watchedClientsPath = clientsPath ?? (gatewayToken ? getAuthGatewayClientsPath() : undefined);
	if (watchedClientsPath !== undefined) {
		const reloadClients = createAuthGatewayClientsReloader(watchedClientsPath, clientsText, list => {
			if (!signal.aborted) handle.setClients(list);
		});
		const clientsReload = setInterval(() => schedule(reloadClients), CLIENTS_RELOAD_INTERVAL_MS);
		clientsReload.unref();
		resources.defer(() => clearInterval(clientsReload));
	}

	await publish({
		hostname: handle.hostname,
		port: handle.port,
		ownerToken: gatewayToken,
		catalogSize: () => index.qualified.size,
		brokerHealth: async signal => {
			try {
				const result = await client.fetchSnapshot({ signal });
				if (result.status === 200) return { ready: true, credentialCount: result.snapshot.credentials.length };
			} catch {
				// Reachability alone is not readiness; the configured bearer must still work.
			}
			return { ready: false };
		},
	});
	process.stdout.write(`${t("cli.commands.auth-gateway.listening", { url: handle.url })}\n`);
	if (gatewayToken) {
		process.stdout.write(`${t("cli.commands.auth-gateway.bearerPath", { path: getTokenFilePath() })}\n`);
		process.stdout.write(`${t("cli.commands.auth-gateway.connectionLink", { app: APP_NAME })}\n`);
	} else {
		process.stdout.write(`${t("cli.commands.auth-gateway.authDisabled")}\n`);
	}
	if (clientsPath !== undefined && clients !== undefined) {
		process.stdout.write(
			`${t("cli.commands.auth-gateway.clientTokens", { count: clients.length, path: clientsPath, seconds: CLIENTS_RELOAD_INTERVAL_MS / 1000 })}\n`,
		);
	}
	process.stdout.write(`${t("cli.commands.auth-gateway.upstreamBroker", { url: brokerConfig.url })}\n`);

	if (!signal.aborted) {
		const stopped = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => stopped.resolve(), { once: true });
		await stopped.promise;
	}
}

async function runToken(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	if (flags.regenerate) {
		const next = generateToken();
		await writeTokenFile(getTokenFilePath(), next);
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ token: next, path: getTokenFilePath() })}\n`);
		} else {
			process.stdout.write(`${next}\n`);
		}
		return;
	}
	const token = await ensureToken();
	if (flags.json) {
		process.stdout.write(`${JSON.stringify({ token, path: getTokenFilePath() })}\n`);
	} else {
		process.stdout.write(`${token}\n`);
	}
}

function formatTokenStatus(present: boolean, path: string): string {
	const state = present
		? chalk.green(t("cli.commands.auth-gateway.tokenPresent"))
		: chalk.red(t("cli.commands.auth-gateway.tokenMissing"));
	return t("cli.commands.auth-gateway.tokenStatus", { state, path });
}

async function runStatus(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const token = await readTokenFile(getTokenFilePath());
	const brokerConfig = await resolveAuthBrokerConfig();
	const tokenFile = getTokenFilePath();
	if (!brokerConfig) {
		const status = {
			ready: false,
			reason: "not_configured",
			tokenFile,
			tokenPresent: token !== null,
			broker: null,
			brokerConfigured: false,
			brokerAuthenticated: false,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			process.stdout.write(
				`${t("cli.commands.auth-gateway.noBroker", { warning: chalk.yellow(t("cli.commands.auth-gateway.noBrokerWarning")) })}\n`,
			);
			process.stdout.write(`${formatTokenStatus(status.tokenPresent, status.tokenFile)}\n`);
		}
		process.exitCode = 1;
		return;
	}

	try {
		const snapshot = await fetchBrokerSnapshot(createBrokerClient(brokerConfig), flags.json ? "en" : getLocale());
		const tokenPresent = token !== null;
		const status = {
			ready: tokenPresent,
			reason: tokenPresent ? null : "token_missing",
			tokenFile,
			tokenPresent,
			broker: brokerConfig.url,
			brokerConfigured: true,
			brokerAuthenticated: true,
			credentialCount: snapshot.credentials.length,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			const count = snapshot.credentials.length;
			const brokerLine = t(
				count === 1 ? "cli.commands.auth-gateway.brokerStatus.one" : "cli.commands.auth-gateway.brokerStatus.many",
				{ url: brokerConfig.url, count },
			);
			const readiness = tokenPresent
				? chalk.green(t("cli.commands.auth-gateway.ready"))
				: chalk.yellow(t("cli.commands.auth-gateway.notReady"));
			process.stdout.write(`${readiness} ${brokerLine}\n`);
			process.stdout.write(`${formatTokenStatus(tokenPresent, status.tokenFile)}\n`);
			if (!tokenPresent) {
				process.stdout.write(`${t("cli.commands.auth-gateway.createToken", { app: APP_NAME })}\n`);
			}
		}
		if (!tokenPresent) process.exitCode = 1;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const status = {
			ready: false,
			reason: "broker_unavailable",
			tokenFile,
			tokenPresent: token !== null,
			broker: brokerConfig.url,
			brokerConfigured: true,
			brokerAuthenticated: false,
			error: message,
		};
		if (flags.json) {
			process.stdout.write(`${JSON.stringify(status)}\n`);
		} else {
			process.stdout.write(
				`${t("cli.commands.auth-gateway.brokerFailed", { status: chalk.red(t("cli.commands.auth-gateway.failed")), url: brokerConfig.url, error: message })}\n`,
			);
			process.stdout.write(`${formatTokenStatus(status.tokenPresent, status.tokenFile)}\n`);
		}
		process.exitCode = 1;
	}
}

/** Probe the live listener without ever sending the stored owner token. */
async function probeGatewayPairing(baseUrl: string): Promise<"unavailable" | "auth-required" | "no-auth"> {
	try {
		const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(2000), redirect: "manual" });
		if (!res.ok) {
			await res.body?.cancel();
			return "unavailable";
		}
		const body = (await res.json()) as { ok?: unknown; service?: unknown; auth?: unknown };
		if (body.ok !== true || body.service !== AUTH_GATEWAY_HEALTH_SERVICE) return "unavailable";
		if (body.auth === "owner-bearer") return "auth-required";
		if (body.auth === "none") return "no-auth";
	} catch {
		// A failed probe must never produce a link with the stored token.
	}
	return "unavailable";
}

/**
 * `npi auth-gateway link` — print one connection link for the running
 * gateway: `neopi-gateway://<host>:<port>?token=…&name=…`. NeoProxy (and any
 * other client) pairs from that single paste.
 */
async function runLink(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const runtime = flags.bind === undefined ? await readGatewayRuntime() : null;
	const bind =
		flags.bind !== undefined
			? parseBind(flags.bind)
			: runtime
				? { hostname: runtime.hostname, port: runtime.port }
				: parseBind(DEFAULT_AUTH_GATEWAY_BIND);
	const localUrl = gatewayLocalUrl(bind);

	const pairing = await probeGatewayPairing(localUrl);
	if (pairing === "unavailable") {
		const serveCommand = flags.bind
			? `${APP_NAME} auth-gateway serve --bind=${flags.bind}`
			: `${APP_NAME} auth-gateway serve`;
		const sharedCommand = `${APP_NAME} auth-gateway serve --bind=0.0.0.0:${bind.port}`;
		const brokerConfigured = (await resolveAuthBrokerConfig().catch(() => null)) !== null;
		if (flags.json) {
			process.stdout.write(
				`${JSON.stringify({ running: false, url: localUrl, serveCommand, sharedServeCommand: flags.bind ? undefined : sharedCommand, brokerConfigured })}\n`,
			);
		} else {
			process.stderr.write(
				`${t("cli.commands.auth-gateway.notRunning", { warning: chalk.yellow(t("cli.commands.auth-gateway.notRunningWarning")), url: localUrl })}\n`,
			);
			process.stderr.write(
				`${t("cli.commands.auth-gateway.restartFirst", { app: APP_NAME, command: serveCommand })}\n`,
			);
			if (!flags.bind) {
				process.stderr.write(`${t("cli.commands.auth-gateway.serveShared", { command: sharedCommand })}\n`);
			}
			if (!brokerConfigured) {
				process.stderr.write(`${t("cli.commands.auth-gateway.linkBrokerRequired")}\n`);
			}
		}
		process.exitCode = 1;
		return;
	}

	const token = pairing === "auth-required" ? await readTokenFile(getTokenFilePath()) : null;
	const outputLocale = flags.json ? "en" : getLocale();
	const failure =
		pairing === "no-auth"
			? t(outputLocale, "cli.commands.auth-gateway.linkNoAuth", { url: localUrl })
			: token === null
				? t(outputLocale, "cli.commands.auth-gateway.linkNoToken", { path: getTokenFilePath(), app: APP_NAME })
				: undefined;
	if (failure !== undefined || token === null) {
		if (flags.json) {
			process.stdout.write(`${JSON.stringify({ running: true, url: localUrl, error: failure })}\n`);
		} else {
			process.stderr.write(`${chalk.red(t("cli.commands.auth-gateway.linkFailed"))} ${failure}\n`);
		}
		process.exitCode = 1;
		return;
	}

	const host = flags.host?.trim() || defaultAuthGatewayLinkHost(bind.hostname, os.networkInterfaces(), os.hostname());
	const name = flags.name?.trim() || os.hostname();
	const parsedLink = { host, port: bind.port, token, name };
	const link = formatAuthGatewayLink(parsedLink);
	const warning = isLoopbackHost(bind.hostname)
		? t(outputLocale, "cli.commands.auth-gateway.loopbackWarning", {
				host: bind.hostname,
				port: bind.port,
				app: APP_NAME,
			})
		: undefined;
	if (flags.json) {
		process.stdout.write(
			`${JSON.stringify({ running: true, link, url: authGatewayLinkBaseUrl(parsedLink), host, port: bind.port, name, warning })}\n`,
		);
		return;
	}
	process.stdout.write(`${link}\n`);
	process.stderr.write(`${chalk.dim(t("cli.commands.auth-gateway.linkSensitive"))}\n`);
	if (warning) process.stderr.write(`${chalk.yellow(warning)}\n`);
}

export async function serveAuthGateway(
	flags: AuthGatewayCommandArgs["flags"],
	publication: "required" | "best-effort",
): Promise<void> {
	await withGatewayLifetime(lifetime => serveGateway(flags, lifetime), publication);
}

export async function runAuthGatewayCommand(cmd: AuthGatewayCommandArgs): Promise<void> {
	switch (cmd.action) {
		case "serve":
			await serveAuthGateway(cmd.flags, "best-effort");
			return;
		case "stdio":
			await runAuthGatewayStdio();
			return;
		case "token":
			await runToken(cmd.flags);
			return;
		case "status":
			await runStatus(cmd.flags);
			return;
		case "check":
			await runCheck(cmd.flags);
			return;
		case "link":
			await runLink(cmd.flags);
			return;
		case "key":
			await runAuthGatewayKeyCommand({
				verb: cmd.keyArgs?.verb,
				name: cmd.keyArgs?.name,
				flags: cmd.flags,
			});
			return;
		default: {
			const _exhaustive: never = cmd.action;
			throw new Error(t("cli.commands.auth-gateway.unknownAction", { action: String(_exhaustive) }));
		}
	}
}

/**
 * Provider API types that strict-mode chat probes intentionally skip:
 * - `bedrock-converse-stream` resolves credentials from the AWS env/profile, not the broker bearer.
 * - `google-vertex` uses Application Default Credentials; the broker bearer is not the right key.
 * - `cursor-agent` and `pi-native` (gateway forwarding) have transport quirks
 *   that make a bearer-only "ping" a poor signal.
 */
const STRICT_PROBE_SKIPPED_APIS: ReadonlySet<Api> = new Set<Api>([
	"bedrock-converse-stream",
	"google-vertex",
	"cursor-agent",
]);

/** Max chat models to try per credential before reporting failure. */
const STRICT_PROBE_MAX_CANDIDATES = 4;

/** Per-attempt deadline. Each candidate gets its own slice instead of sharing one budget. */
const STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS = 15_000;

/**
 * Overall per-credential budget passed to {@link AuthStorage.health.check}.
 * Big enough to walk every candidate at the per-attempt cap with a small
 * margin for refresh/network overhead.
 */
const STRICT_PROBE_OVERALL_TIMEOUT_MS = STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS * (STRICT_PROBE_MAX_CANDIDATES + 1);

/** Match upstream errors that mean "this model is gone, try a different one" so we walk the catalog instead of declaring the credential bad. */
const RETRYABLE_MODEL_ERROR_RE =
	/not[_ -]found|invalid[_ -]model|model[_ -]is[_ -]not[_ -]valid|no longer supported|deprecated|404|decommissioned/i;

/**
 * Rank bundled chat models for a provider in probe order: cheapest first, then
 * by id for determinism. Filters out non-bearer-auth APIs (Vertex/Bedrock),
 * pi-native transport (would loop through the gateway), and placeholder /
 * router entries with negative/missing cost.
 */
function pickProbeCandidates(provider: string): Model<Api>[] {
	const bundled = getBundledModels(provider as GeneratedProvider);
	if (bundled.length === 0) return [];
	const candidates = bundled.filter(model => {
		// Only chat models answer a chat-completion ping; judge/image/tts/stt
		// rows would fail the probe regardless of credential health.
		if (modelKind(model) !== "chat") return false;
		if (model.transport === "pi-native") return false;
		if (STRICT_PROBE_SKIPPED_APIS.has(model.api)) return false;
		if (!model.input.includes("text")) return false;
		const totalCost = (model.cost?.input ?? 0) + (model.cost?.output ?? 0);
		if (!Number.isFinite(totalCost) || totalCost < 0) return false;
		if (model.maxTokens !== null && model.maxTokens <= 0) return false;
		return true;
	});
	const price = (model: Model<Api>): number => {
		const { input, output } = getEffectiveTokenCost(model.cost);
		return input + output;
	};
	candidates.sort((a, b) => price(a) - price(b) || a.id.localeCompare(b.id));
	return candidates;
}

/**
 * Compose the apiKey bytes a provider's chat endpoint expects, given a
 * post-refresh probe credential. A key the provider's `getApiKey` hook built
 * is sent as-is; otherwise mirrors `getOAuthApiKey` for the providers that
 * require a structured blob, or returns the raw access token / API key.
 */
function composeProbeApiKey(provider: string, credential: CompletionProbeInput["credential"]): string {
	if (credential.type === "api_key") return credential.apiKey;
	if (credential.apiKey !== undefined) return credential.apiKey;
	// Structured providers expect a JSON credential blob (`{ token, projectId, … }`) rather than the raw token.
	if (authPolicyFor(provider)?.apiKeyFormat !== "structured") return credential.accessToken;
	return JSON.stringify({
		token: credential.accessToken,
		enterpriseUrl: credential.enterpriseUrl,
		projectId: credential.projectId,
		refreshToken: credential.refreshToken,
		expiresAt: credential.expiresAt,
		email: credential.email,
		accountId: credential.accountId,
	});
}

async function probeOneModel(
	model: Model<Api>,
	apiKey: string,
	outerSignal: AbortSignal,
	oauthIdentity?: OAuthRequestIdentity,
): Promise<CredentialCompletionResult> {
	const start = Date.now();
	const attemptTimeoutSignal = AbortSignal.timeout(STRICT_PROBE_PER_ATTEMPT_TIMEOUT_MS);
	const attemptSignal = AbortSignal.any([outerSignal, attemptTimeoutSignal]);
	// `systemPrompt` is mandatory for some providers (Codex 400s "Instructions
	// are required" without it). `disableReasoning` is intentionally NOT set:
	// providers like Fireworks reject the "none" effort it maps to, and we'd
	// rather burn 16 reasoning tokens than misdiagnose a healthy credential.
	const response = await completeSimple(
		model,
		{
			systemPrompt: ["Connectivity check. Reply with the single word 'pong'."],
			messages: [{ role: "user", content: "ping", timestamp: start }],
		},
		{
			apiKey,
			oauthIdentity,
			maxTokens: 32,
			signal: attemptSignal,
		},
	);
	const latencyMs = Date.now() - start;
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return {
			ok: false,
			reason: response.errorMessage ?? `chat probe ended with stopReason=${response.stopReason}`,
			modelId: model.id,
			latencyMs,
		};
	}
	return { ok: true, modelId: model.id, latencyMs };
}

/**
 * Build the {@link CompletionProbe} consumed by
 * {@link AuthStorage.health.check} in `--strict` mode. Walks the cheapest
 * candidates per provider, retrying on "model not found / invalid model"
 * errors so a stale catalog entry doesn't masquerade as a bad credential.
 * Stops as soon as one model returns a successful response (the credential
 * authenticated against at least one model in the catalog).
 */
export function createStrictCompletionProbe(): CompletionProbe {
	return async (input: CompletionProbeInput): Promise<CredentialCompletionResult> => {
		const candidates = pickProbeCandidates(input.provider).slice(0, STRICT_PROBE_MAX_CANDIDATES);
		if (candidates.length === 0) {
			return { ok: null, reason: `no bearer-compatible probe model bundled for provider ${input.provider}` };
		}
		const apiKey = composeProbeApiKey(input.provider, input.credential);
		const oauthIdentity =
			input.credential.type === "oauth"
				? {
						accountId: input.credential.accountId,
						orgId: input.credential.orgId,
						region: input.credential.region,
						inferenceRegion: input.credential.inferenceRegion,
					}
				: undefined;
		let lastFailure: CredentialCompletionResult | undefined;
		for (const model of candidates) {
			if (input.signal.aborted) {
				return {
					ok: false,
					reason: "aborted",
					modelId: model.id,
				};
			}
			const result = await probeOneModel(model, apiKey, input.signal, oauthIdentity);
			if (result.ok === true) return result;
			lastFailure = result;
			if (!RETRYABLE_MODEL_ERROR_RE.test(result.reason ?? "")) {
				// Non-model error (401, 403, 5xx, network) — the credential is the
				// issue, not the catalog. Stop walking.
				return result;
			}
		}
		return (
			lastFailure ?? {
				ok: false,
				reason: `all ${candidates.length} probe models failed for provider ${input.provider}`,
			}
		);
	};
}

function formatCompletionStatus(completion: CredentialCompletionResult | undefined): string {
	if (!completion) return "";
	if (completion.ok === true) return chalk.green(t("cli.commands.auth-gateway.chatOk"));
	if (completion.ok === false) return chalk.red(t("cli.commands.auth-gateway.chatFailed"));
	return chalk.yellow(t("cli.commands.auth-gateway.chatSkipped"));
}

/**
 * `npi auth-gateway check` — probe each broker-supplied credential and print
 * per-credential auth health. Use this when the gateway is returning 401s and
 * you need to find which row in a multi-account pool is the bad one. The
 * aggregate `/v1/usage` endpoint silently drops failed credentials, so a
 * dedicated diagnostic is the only way to see which credentials failed.
 *
 * Strict mode (`--strict`) additionally exercises each credential against a
 * cheap chat model from its provider's bundled catalog. This catches the case
 * where the usage endpoint reports 200 but the chat endpoint 401s the same
 * bearer (revoked OAuth scope, mislabeled provider row, etc).
 */
async function runCheck(flags: AuthGatewayCommandArgs["flags"]): Promise<void> {
	const brokerConfig = await resolveAuthBrokerConfig();
	if (!brokerConfig) {
		throw new Error(t("cli.commands.auth-gateway.checkBrokerRequired", { app: APP_NAME }));
	}

	const accountPool = await loadAuthBrokerAccountPool();
	const settings = await resolveEffectiveSettings();
	applyUnpausedProviders(settings);
	const { accountPolicies, defaultReservePct } = await loadEffectiveAuthAccountPolicyConfig({ settings });
	const client = createBrokerClient(brokerConfig);
	const initialSnapshot = await fetchBrokerSnapshot(client);
	const store = new RemoteAuthCredentialStore({
		client,
		initialSnapshot,
		accountPool,
	});
	const storage = new AuthStorage(store, {
		sourceLabel: `broker ${brokerConfig.url}`,
		accountPolicies,
		defaultReservePct,
	});
	try {
		await storage.credentials.reload();
		const results = await storage.health.check({
			excludeProviders: new Set(cfgDisabledProviders.get(settings)),
			...(flags.strict
				? { completionProbe: createStrictCompletionProbe(), completionTimeoutMs: STRICT_PROBE_OVERALL_TIMEOUT_MS }
				: {}),
		});

		if (flags.json) {
			process.stdout.write(
				`${JSON.stringify({ broker: brokerConfig.url, strict: flags.strict === true, credentials: results }, null, 2)}\n`,
			);
		} else {
			const grouped = new Map<string, typeof results>();
			for (const row of results) {
				const list = grouped.get(row.provider) ?? [];
				list.push(row);
				grouped.set(row.provider, list);
			}
			const providers = [...grouped.keys()].sort();
			process.stdout.write(
				`${t("cli.commands.auth-gateway.checkBroker", { url: brokerConfig.url, strict: flags.strict ? chalk.dim(t("cli.commands.auth-gateway.strict")) : "" })}\n`,
			);
			for (const provider of providers) {
				const rows = grouped.get(provider) ?? [];
				process.stdout.write(`\n${chalk.bold(provider)} (${rows.length})\n`);
				for (const row of rows) {
					const status =
						row.ok === true
							? chalk.green(t("cli.commands.auth-gateway.checkOk").padEnd(8))
							: row.ok === false
								? chalk.red(t("cli.commands.auth-gateway.checkFailed").padEnd(8))
								: chalk.yellow(t("cli.commands.auth-gateway.checkUnknown").padEnd(8));
					const base =
						row.email ??
						row.accountId ??
						(row.type === "api_key"
							? t("cli.commands.auth-gateway.apiKey")
							: t("cli.commands.auth-gateway.noIdentity"));
					// Two subscriptions (orgs) can share one email — without the org a
					// failed row can't say which subscription needs re-login.
					const org = row.orgName ?? row.orgId;
					const identity = org && org !== base ? `${base} (${org})` : base;
					const remote = row.remoteRefresh ? chalk.dim(t("cli.commands.auth-gateway.remoteRefresh")) : "";
					const reasonParts: string[] = [];
					if (row.reason) reasonParts.push(row.reason);
					if (row.completion?.reason)
						reasonParts.push(t("cli.commands.auth-gateway.chatReason", { reason: row.completion.reason }));
					const reason = reasonParts.length > 0 ? chalk.dim(` — ${reasonParts.join("; ")}`) : "";
					const chat = formatCompletionStatus(row.completion);
					process.stdout.write(
						`  ${status}${chat} id=${row.id.toString().padStart(3)} ${row.type.padEnd(7)} ${identity}${remote}${reason}\n`,
					);
				}
			}
			const failed = results.filter(row => row.ok === false).length;
			const unverifiable = results.filter(row => row.ok === null).length;
			const passing = results.filter(row => row.ok === true).length;
			const chatFailed = flags.strict ? results.filter(row => row.completion?.ok === false).length : 0;
			const summaryParts = [
				chalk.green(t("cli.commands.auth-gateway.passingCount", { count: passing })),
				chalk.red(t("cli.commands.auth-gateway.failedCount", { count: failed })),
				chalk.yellow(t("cli.commands.auth-gateway.unverifiableCount", { count: unverifiable })),
			];
			if (flags.strict)
				summaryParts.push(chalk.red(t("cli.commands.auth-gateway.chatFailedCount", { count: chatFailed })));
			summaryParts.push(t("cli.commands.auth-gateway.totalCount", { count: results.length }));
			process.stdout.write(`\n${summaryParts.join(", ")}\n`);
			if (failed > 0 || chatFailed > 0) process.exitCode = 1;
		}
	} finally {
		storage.close();
	}
}

export { ACTIONS as AUTH_GATEWAY_ACTIONS };
