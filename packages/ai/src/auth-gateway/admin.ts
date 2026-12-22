/**
 * The gateway owner's admin page: `GET /admin` and JSON under `/admin/api/*`.
 *
 * Only the gateway bearer reaches the API; a scoped client's token is refused
 * 403 and a missing or unknown one 401. Auth is the `Authorization: Bearer`
 * header alone (the page keeps the token in `sessionStorage`): no cookie is
 * ever set, so a cross-site request carries no ambient credential, and the
 * token never appears in a URL, a log line or the page itself. The page is
 * static and served without auth; it holds nothing secret.
 *
 * Keys live wherever the host keeps them: the {@link AuthGatewayAdminHook}
 * edits its clients file (validated through `parseAuthGatewayClients` before
 * anything is written) and returns the table it wrote, which the gateway
 * admits at once. "Would this be allowed?" answers with the router's own
 * checks against the live client table: the spend ledger's admission, then
 * model resolution narrowed by `client.allows`.
 */
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { AuthStorage } from "../auth-storage";
import type { Api, Model } from "../types";
import type { AuthGatewayActivity } from "./activity";
import adminPage from "./admin.html" with { type: "text" };
import {
	type AuthGatewayClient,
	type AuthGatewayClientScope,
	type AuthGatewaySpendCap,
	isAuthGatewaySpendPeriod,
} from "./clients";
import { type AuthGatewayRouteOptions, previewGatewaySelection } from "./dispatch";
import { isAuthorized, json, readBearerToken } from "./http";
import {
	type AuthGatewayProbe,
	type AuthGatewayProbePresets,
	AuthGatewayProbeTrace,
	ProbeInputError,
	assertPresetSafe,
	readProbe,
	readProbeBody,
	readProbeModel,
	readProbeName,
} from "./probe";
import type { AuthGatewayRefusalLog } from "./refusals";
import type { AuthGatewaySelectionHistory } from "./selection";
import type { AuthGatewaySpendLedger } from "./spend";

/** What an admin edit sets on a key; an absent field is left as it is. */
export interface AuthGatewayAdminKeyChange {
	/** New model grants; `null` allows every served model again. */
	models?: readonly string[] | null;
	/** New budget; `null` removes it. */
	spend?: AuthGatewaySpendCap | null;
	/** Issue the key a new token. */
	rotate?: boolean;
}

/** The clients table an admin edit wrote, and the key's new token when one was issued. */
export interface AuthGatewayAdminKeyResult {
	clients: readonly AuthGatewayClient[];
	/** Returned once, by create and rotate; never stored or listed. */
	token?: string;
}

/**
 * The host's side of the admin page: where keys are kept and what else it
 * can report. `serve` backs it with the clients file and the key CLI's edits.
 * Every edit validates the whole table before writing and throws, changing
 * nothing, when the result would not be a clients file the gateway admits.
 */
export interface AuthGatewayAdminHook {
	/** The keys as the host stores them. */
	listKeys(): Promise<readonly AuthGatewayClient[]>;
	/** Add key `name` with a fresh token. */
	createKey(name: string, change: AuthGatewayAdminKeyChange): Promise<AuthGatewayAdminKeyResult>;
	/** Change key `name`'s grants or budget, or rotate its token. */
	updateKey(name: string, change: AuthGatewayAdminKeyChange): Promise<AuthGatewayAdminKeyResult>;
	/** Remove key `name`. */
	revokeKey(name: string): Promise<AuthGatewayAdminKeyResult>;
	/** Measure-only account drain attribution; absent when the host does not measure it. */
	drainReport?(): unknown;
}

/** What `startAuthGateway` hands the admin routes. */
export interface AuthGatewayAdminContext {
	hook: AuthGatewayAdminHook;
	/** The gateway's own bearer tokens; the only ones admitted. */
	ownerTokens: ReadonlySet<string>;
	/** The scoped client `token` authenticates, so it can be told 403 rather than 401. */
	authenticateClient(token: string): AuthGatewayClientScope | undefined;
	/** The admitted scope of key `name`, as the router enforces it. */
	clientScope(name: string): AuthGatewayClientScope | undefined;
	/** Admit `clients` now, without waiting for the file reload. */
	applyClients(clients: readonly AuthGatewayClient[]): void;
	spendLedger: AuthGatewaySpendLedger;
	activity: AuthGatewayActivity;
	refusals: AuthGatewayRefusalLog;
	/** Resolve `modelId` for `client` exactly as the router's scoped resolver does. */
	resolveForClient(client: AuthGatewayClientScope, modelId: string): Model<Api> | undefined;
	rejectModelKind(model: Model<Api>): string | undefined;
	listModels?: () => Iterable<Model<Api>>;
}

// The text attribute overrides Bun's default .html bundle loader.
const ADMIN_PAGE = adminPage as unknown as string;

const PAGE_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Content-Security-Policy":
		"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
} as const;

const API_HEADERS: Record<string, string> = { "Cache-Control": "no-store" };

const KEYS_PATH = "/admin/api/keys";

/** A request the admin API refuses, with the status to answer. */
class AdminRequestError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

function apiJson(status: number, body: unknown): Response {
	return json(status, body, API_HEADERS);
}

/** Whether `pathname` belongs to the admin page or its API. */
export function isAuthGatewayAdminPath(pathname: string): boolean {
	return pathname === "/admin" || pathname.startsWith("/admin/");
}

/** A budget as the page sends it: a period and at least one limit, in US dollars. */
function readSpendCap(value: unknown): AuthGatewaySpendCap {
	if (!isRecord(value)) throw new AdminRequestError(400, "spend: expected an object or null");
	const { period } = value;
	if (!isAuthGatewaySpendPeriod(period)) {
		throw new AdminRequestError(400, "spend.period: expected day, week, month or total");
	}
	const cap: AuthGatewaySpendCap = { period };
	for (const field of ["limitUsd", "inputLimitUsd", "outputLimitUsd"] as const) {
		const limit = value[field];
		if (limit === undefined || limit === null) continue;
		if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
			throw new AdminRequestError(400, `spend.${field}: expected a positive number of US dollars`);
		}
		cap[field] = limit;
	}
	if (cap.limitUsd === undefined && cap.inputLimitUsd === undefined && cap.outputLimitUsd === undefined) {
		throw new AdminRequestError(400, "spend: set limitUsd, inputLimitUsd or outputLimitUsd");
	}
	return cap;
}

const CHANGE_FIELDS: Record<string, true> = { models: true, spend: true, rotate: true };

function readKeyChange(body: Record<string, unknown>, allowed: Record<string, true>): AuthGatewayAdminKeyChange {
	for (const field of Object.keys(body)) {
		if (!Object.hasOwn(allowed, field)) throw new AdminRequestError(400, `unknown field "${field}"`);
	}
	const change: AuthGatewayAdminKeyChange = {};
	const { models, spend, rotate } = body;
	if (models === null) change.models = null;
	else if (models !== undefined) {
		if (!Array.isArray(models) || !models.every((grant): grant is string => typeof grant === "string")) {
			throw new AdminRequestError(400, 'models: expected a list of "provider/id" or "provider/*" grants, or null');
		}
		change.models = models.map(grant => grant.trim()).filter(grant => grant.length > 0);
	}
	if (spend === null) change.spend = null;
	else if (spend !== undefined) change.spend = readSpendCap(spend);
	if (rotate !== undefined) {
		if (typeof rotate !== "boolean") throw new AdminRequestError(400, "rotate: expected a boolean");
		if (rotate) change.rotate = true;
	}
	return change;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		throw new AdminRequestError(400, "expected a JSON body");
	}
	if (!isRecord(body)) throw new AdminRequestError(400, "expected a JSON object");
	return body;
}

/** A key as the API lists it: never its token or digest. */
function keyView(client: AuthGatewayClient, ledger: AuthGatewaySpendLedger) {
	return {
		name: client.name,
		models: client.models ?? null,
		accounts: client.accounts ?? null,
		spend: client.spend ?? null,
		usage: ledger.status(client.name),
	};
}

function findKey(clients: readonly AuthGatewayClient[], name: string): AuthGatewayClient {
	const client = clients.find(entry => entry.name === name);
	if (!client) throw new AdminRequestError(404, `no key named ${name}`);
	return client;
}

/** Run a hook edit; its validation failures are the caller's to fix. */
async function edit(action: () => Promise<AuthGatewayAdminKeyResult>): Promise<AuthGatewayAdminKeyResult> {
	try {
		return await action();
	} catch (error) {
		if (error instanceof AdminRequestError) throw error;
		throw new AdminRequestError(400, error instanceof Error ? error.message : String(error));
	}
}

/** The router's decision for a chat request from key `name` naming `modelId`, in its order. */
function wouldAllow(ctx: AuthGatewayAdminContext, name: string, modelId: string) {
	const client = ctx.clientScope(name);
	const preflight = { credential: "not_checked", upstream: "not_checked", endpoint: "/v1/chat/completions" } as const;
	if (!client) throw new AdminRequestError(404, `key ${name} is not admitted by the running gateway`);
	if (client.spend) {
		const refusal = ctx.spendLedger.check(client.name, client.spend, ctx.activity.videoJobs.blocksCap(client.name));
		if (refusal) return { ...preflight, allowed: false, ...refusal };
	}
	const model = ctx.resolveForClient(client, modelId);
	if (!model) {
		return {
			...preflight,
			allowed: false,
			status: 404,
			type: "invalid_request_error",
			message: "Unknown or ungranted model",
		};
	}
	const routeRejection = ctx.rejectModelKind(model);
	if (routeRejection) {
		return { ...preflight, allowed: false, status: 400, type: "invalid_request_error", message: routeRejection };
	}
	const unpriced = client.unpricedRefusal(model);
	if (unpriced) return { ...preflight, allowed: false, ...unpriced };
	return {
		...preflight,
		allowed: true,
		model: `${model.provider}/${model.id}`,
		message: "Gateway policy allows this model; upstream credentials and availability were not checked.",
	};
}

async function routeApi(req: Request, pathname: string, ctx: AuthGatewayAdminContext): Promise<Response> {
	const { hook } = ctx;
	if (pathname === KEYS_PATH) {
		if (req.method === "GET") {
			const clients = await hook.listKeys();
			return apiJson(200, { keys: clients.map(client => keyView(client, ctx.spendLedger)) });
		}
		if (req.method === "POST") {
			const body = await readBody(req);
			const { name, ...rest } = body;
			if (typeof name !== "string" || name.length === 0) throw new AdminRequestError(400, "name: expected text");
			const change = readKeyChange(rest, { models: true, spend: true });
			if ((await hook.listKeys()).some(client => client.name === name)) {
				throw new AdminRequestError(409, `a key named ${name} already exists`);
			}
			const result = await edit(() => hook.createKey(name, change));
			ctx.applyClients(result.clients);
			logger.info("auth-gateway admin key created", { key: name });
			return apiJson(201, { key: keyView(findKey(result.clients, name), ctx.spendLedger), token: result.token });
		}
	}
	if (pathname.startsWith(`${KEYS_PATH}/`)) {
		let name: string;
		try {
			name = decodeURIComponent(pathname.slice(KEYS_PATH.length + 1));
		} catch {
			throw new AdminRequestError(400, "malformed key name");
		}
		findKey(await hook.listKeys(), name);
		if (req.method === "PATCH") {
			const change = readKeyChange(await readBody(req), CHANGE_FIELDS);
			if (Object.keys(change).length === 0) throw new AdminRequestError(400, "nothing to change");
			const result = await edit(() => hook.updateKey(name, change));
			ctx.applyClients(result.clients);
			logger.info("auth-gateway admin key updated", { key: name, rotated: change.rotate === true });
			const key = keyView(findKey(result.clients, name), ctx.spendLedger);
			return apiJson(200, result.token === undefined ? { key } : { key, token: result.token });
		}
		if (req.method === "DELETE") {
			const result = await edit(() => hook.revokeKey(name));
			ctx.applyClients(result.clients);
			logger.info("auth-gateway admin key revoked", { key: name });
			return apiJson(200, { revoked: name });
		}
	}
	if (req.method === "GET" && pathname === "/admin/api/refusals") {
		return apiJson(200, { refusals: ctx.refusals.recent() });
	}
	if (req.method === "GET" && pathname === "/admin/api/drain") {
		if (!hook.drainReport) return apiJson(200, { available: false, measureOnly: true });
		return apiJson(200, { available: true, measureOnly: true, report: hook.drainReport() });
	}
	if (req.method === "GET" && pathname === "/admin/api/models") {
		const models = ctx.listModels ? Array.from(ctx.listModels(), model => `${model.provider}/${model.id}`) : [];
		return apiJson(200, { models });
	}
	if (req.method === "POST" && pathname === "/admin/api/would-allow") {
		const { key, model } = await readBody(req);
		if (typeof key !== "string" || typeof model !== "string" || model.length === 0) {
			throw new AdminRequestError(400, "expected { key, model }");
		}
		return apiJson(200, { key, requested: model, ...wouldAllow(ctx, key, model) });
	}
	return apiJson(404, { error: `No admin route: ${req.method} ${pathname}` });
}

export const AUTH_GATEWAY_ACTIVITY_PATH = "/admin/api/activity";

type OwnerAuth = Pick<AuthGatewayAdminContext, "ownerTokens" | "authenticateClient">;

function denyUnlessOwner(req: Request, auth: OwnerAuth): Response | undefined {
	if (auth.ownerTokens.size > 0 && isAuthorized(req, auth.ownerTokens)) return undefined;
	const bearer = readBearerToken(req);
	if (bearer !== undefined && auth.authenticateClient(bearer)) {
		return apiJson(403, { error: "the admin API requires the gateway bearer, not a client key" });
	}
	return apiJson(401, { error: "unauthorized" });
}

const HEALTH_PATH = "/admin/api/health";
const PROBE_PATH = "/admin/api/probe";
const PRESETS_PATH = "/admin/api/probe-presets";
const REPLAY_PATH = `${PRESETS_PATH}/replay`;

export function isAuthGatewayDiagnosticsPath(path: string): boolean {
	return path === HEALTH_PATH || path === PROBE_PATH || path === PRESETS_PATH || path === REPLAY_PATH;
}

export interface AuthGatewayDiagnosticsContext extends OwnerAuth {
	storage: AuthStorage;
	isKnownMemberToken(token: string): boolean;
	brokerBearer?: string;
	presets?: AuthGatewayProbePresets;
	health(signal: AbortSignal): Promise<unknown>;
	run(probe: AuthGatewayProbe, signal: AbortSignal, fingerprint?: string): Promise<AuthGatewayProbeTrace | undefined>;
}

/** The diagnostics API does not depend on the host offering writable key administration. */
export async function handleAuthGatewayDiagnostics(
	req: Request,
	path: string,
	ctx: AuthGatewayDiagnosticsContext,
): Promise<Response> {
	const isRun = req.method === "POST" && (path === PROBE_PATH || path === REPLAY_PATH);
	const denied = denyUnlessOwner(req, ctx);
	if (denied) {
		if (!isRun) return denied;
		const trace = new AuthGatewayProbeTrace();
		trace.fail("auth", denied.status === 403 ? "owner_required" : "unauthorized", denied.status);
		return apiJson(denied.status, trace.result());
	}
	try {
		if (path === HEALTH_PATH && req.method === "GET") {
			return apiJson(200, await ctx.health(req.signal));
		}
		const run = async (probe: AuthGatewayProbe, fingerprint?: string) => {
			const trace = await ctx.run(probe, req.signal, fingerprint);
			return trace ? apiJson(200, trace.result()) : apiJson(429, { error: "too many running probes" });
		};
		if (path === PROBE_PATH && isRun) return await run(readProbe(await readProbeBody(req)));
		if (path === PRESETS_PATH || path === REPLAY_PATH) {
			const { presets } = ctx;
			if (!presets) return apiJson(503, { error: "probe presets unavailable" });
			if (isRun) {
				const { name, model, ...extra } = await readProbeBody(req);
				if (Object.keys(extra).length !== 0) throw new ProbeInputError(400, "invalid_request");
				const recipe = presets.get(readProbeModel(model), readProbeName(name));
				return recipe ? await run(recipe, recipe.fingerprint) : apiJson(404, { error: "probe preset not found" });
			}
			if (path === PRESETS_PATH && req.method === "PUT") {
				const { name: rawName, ...recipe } = await readProbeBody(req);
				const name = readProbeName(rawName);
				const probe = readProbe(recipe);
				await ctx.storage.credentials.revalidate();
				const forbidden = new Set(ctx.ownerTokens);
				if (ctx.brokerBearer) forbidden.add(ctx.brokerBearer);
				for (const { credential } of ctx.storage.credentials.list()) {
					if (credential.type === "api_key") {
						const key = await ctx.storage.keys.resolveStoredSecret?.(credential);
						if (!key && credential.key) return apiJson(503, { error: "cannot verify preset credential safety" });
						if (key) forbidden.add(key);
					} else {
						forbidden.add(credential.access);
						forbidden.add(credential.refresh);
					}
				}
				assertPresetSafe(name, probe, forbidden, ctx.isKnownMemberToken);
				const provider = probe.model.slice(0, probe.model.indexOf("/"));
				const fingerprint = await ctx.storage.keys.fingerprintPinned(probe.credentialId, provider);
				if (!fingerprint) return apiJson(403, { error: "selected credential unavailable" });
				return presets.save(name, probe, fingerprint)
					? apiJson(200, { saved: true })
					: apiJson(409, { error: "probe preset limit reached" });
			}
			if (path === PRESETS_PATH && (req.method === "GET" || req.method === "DELETE")) {
				const query = new URL(req.url).searchParams;
				const model = readProbeModel(query.get("model"));
				if (query.getAll("model").length !== 1) throw new ProbeInputError(400, "invalid_request");
				if (req.method === "GET") return apiJson(200, { presets: presets.list(model) });
				const name = readProbeName(query.get("name"));
				if (query.getAll("name").length !== 1) throw new ProbeInputError(400, "invalid_request");
				return presets.delete(model, name)
					? apiJson(200, { deleted: true })
					: apiJson(404, { error: "probe preset not found" });
			}
		}
		return apiJson(405, { error: "method not allowed" });
	} catch (error) {
		if (error instanceof ProbeInputError) {
			if (!isRun) return apiJson(error.status, { error: error.code });
			const trace = new AuthGatewayProbeTrace();
			trace.ok("auth");
			trace.fail("ingress", error.code, error.status);
			return apiJson(error.status, trace.result());
		}
		return apiJson(503, { error: "diagnostics unavailable" });
	}
}

/** Read the safe activity projection, even on hosts without a writable key administration hook. */
export function handleAuthGatewayActivity(req: Request, auth: OwnerAuth, activity: AuthGatewayActivity): Response {
	const denied = denyUnlessOwner(req, auth);
	if (denied) return denied;
	if (req.method !== "GET") return apiJson(405, { error: "method not allowed" });
	const query = new URL(req.url).searchParams;
	for (const field of ["requestId", "model", "key"]) {
		const values = query.getAll(field);
		if (values.length > 1 || (values.length === 1 && !values[0])) {
			return apiJson(400, { error: "activity filters must each have a single non-empty value" });
		}
	}
	try {
		const filters = {
			requestId: query.get("requestId") ?? undefined,
			model: query.get("model") ?? undefined,
			key: query.get("key") ?? undefined,
		};
		return apiJson(200, {
			activity: activity.query(filters),
			unreconciledVideo: activity.videoJobs.unreconciled(filters),
		});
	} catch {
		return apiJson(503, { error: "activity unavailable" });
	}
}

export const AUTH_GATEWAY_SELECTION_PATH = "/v1/selection";

/** Owner-only preview and full receipts; scoped keys can retrieve only their own redacted receipt. */
export async function handleAuthGatewaySelection(
	req: Request,
	opts: AuthGatewayRouteOptions,
	history: AuthGatewaySelectionHistory,
	owner: boolean,
	client: AuthGatewayClientScope | undefined,
): Promise<Response> {
	if (!owner && !client) return apiJson(401, { error: "unauthorized" });
	if (req.method !== "GET") return apiJson(405, { error: "method not allowed" });
	const query = new URL(req.url).searchParams;
	const id = query.get("requestId");
	const modelId = query.get("model");
	if (query.size !== 1 || (!id && !modelId)) return apiJson(400, { error: "supply one requestId or model" });
	if (id) {
		if (owner) {
			const body = history.forOwner(id);
			return body === undefined
				? apiJson(404, { error: "selection not found" })
				: new Response(body, { headers: { ...API_HEADERS, "Content-Type": "application/json; charset=utf-8" } });
		}
		const summary = client && history.forMember(id, client.memberId);
		return summary ? apiJson(200, summary) : apiJson(404, { error: "selection not found" });
	}
	if (!owner) return apiJson(403, { error: "selection preview requires the gateway bearer" });
	const model = modelId && opts.resolveModel(modelId);
	if (!model || opts.excludeProviders?.has(model.provider)) return apiJson(404, { error: "model not found" });
	const listed =
		opts.isListedModel?.(model) ??
		Array.from(opts.listModels?.() ?? []).some(entry => entry.provider === model.provider && entry.id === model.id);
	if (!listed) return apiJson(404, { error: "model not found" });
	try {
		return apiJson(200, { preview: true, ...(await previewGatewaySelection(opts, model, req.signal)) });
	} catch {
		return apiJson(503, { error: "selection preview unavailable" });
	}
}

/** Answer one admin request; `pathname` satisfies {@link isAuthGatewayAdminPath}. */
export async function handleAuthGatewayAdmin(
	req: Request,
	pathname: string,
	ctx: AuthGatewayAdminContext,
): Promise<Response> {
	if (pathname === "/admin" || pathname === "/admin/") {
		if (req.method !== "GET") return apiJson(405, { error: "method not allowed" });
		return new Response(ADMIN_PAGE, { headers: PAGE_HEADERS });
	}
	if (!pathname.startsWith("/admin/api/")) return apiJson(404, { error: "not found" });
	const denied = denyUnlessOwner(req, ctx);
	if (denied) return denied;
	try {
		return await routeApi(req, pathname, ctx);
	} catch (error) {
		if (error instanceof AdminRequestError) return apiJson(error.status, { error: error.message });
		logger.error("auth-gateway admin handler crashed", { path: pathname, error: String(error) });
		return apiJson(500, { error: "internal error" });
	}
}
