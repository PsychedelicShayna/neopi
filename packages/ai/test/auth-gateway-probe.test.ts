import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthGatewayProbePresets, hashAuthGatewayToken, startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { AuthGatewayServerHandle } from "@oh-my-pi/pi-ai/auth-gateway";
import type { AuthGatewayDrainUsage } from "@oh-my-pi/pi-ai/auth-gateway";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import type { ClientUsageIdentity, ObservedUsageEntry } from "@oh-my-pi/pi-ai/usage";
import * as authPolicy from "@oh-my-pi/pi-catalog/compat/auth";
import { getOAuthApiKey } from "@oh-my-pi/pi-ai/registry/oauth";
import { CredentialScopeError, logger } from "@oh-my-pi/pi-utils";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { providerWirePinScope } from "../src/utils/request-receipt";
import { transportFetch } from "../src/utils/transport-fetch";
import { withEnv } from "./helpers";
import { completionsChunks } from "./helpers/factory-droid";

const owner = "fixture-owner-bearer-secret";
const fixtureBrokerBearer = "fixture-diagnostic-broker";
const member = "fixture-member-bearer-secret";
const pinnedKey = "fixture-pinned-provider-api-key";
const siblingKey = "fixture-sibling-provider-api-key";
const refreshSecret = "fixture-oauth-refresh-secret";
const expiredAccess = "sk-ant-oat01-fixture-expired-access";
const freshAccess = "sk-ant-oat01-fixture-fresh-access";
const siblingAccess = "sk-ant-oat01-other-test-account";
const pinnedKeyReference = "FIXTURE_PINNED_API_KEY";
const responseSecret = "fixture-upstream-echoed-secret";
const sessionSecret = "fixture-session-secret";
const endpoint = "/v1/chat/completions";
const probePath = "/admin/api/probe";
const healthPath = "/admin/api/health";
const presetsPath = "/admin/api/probe-presets";
const replayPath = `${presetsPath}/replay`;
const normal = "openai/diagnostic-chat";
const unlisted = "openai/diagnostic-unlisted";
const meter = "anthropic/diagnostic-meter";
const entitled = "anthropic/diagnostic-entitled";
const ambient = "anthropic/diagnostic-ambient";
const noModel = "openai/not-served";

function chatModel(slug: string, api: Api = "openai-completions"): Model<Api> {
	const [provider, id] = slug.split("/");
	return buildModel({
		provider,
		id,
		name: id,
		api,
		baseUrl: "https://proxy-diagnostics.test/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: 8192,
		maxTokens: 1024,
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	});
}

interface FixtureOptions {
	expiresInMs?: number;
	referenceKey?: boolean;
	refreshFailure?: Error;
}

function probe(credentialId: number, model = normal, stream = false) {
	return {
		endpoint,
		credentialId,
		model,
		payload: { stream, messages: [{ role: "user", content: "diagnostic request" }] },
	};
}

function completed(): Response {
	const frames = completionsChunks(responseSecret, "diagnostic-chat")
		.map(chunk => `data: ${chunk}\n\n`)
		.join("");
	return new Response(`${frames}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream", "x-private": responseSecret },
	});
}

function oauth(id: string, access: string, expires: number): OAuthCredential {
	return {
		type: "oauth",
		access,
		refresh: refreshSecret,
		expires,
		accountId: id,
		email: `${id}@hidden-account.example.test`,
	};
}

interface CapturedRequest {
	authorization: string | null;
	accountId: string | null;
	relayToken: string | null;
	body: Record<string, unknown>;
	path: string;
}

async function fixture(presetFile?: string, options: FixtureOptions = {}) {
	const refreshedRows: number[] = [];
	const expiry = Date.now() + (options.expiresInMs ?? -60_000);
	const newExpiry = Date.now() + 3_600_000;
	const observed: { entries: ObservedUsageEntry[]; client?: ClientUsageIdentity }[] = [];
	const drain: AuthGatewayDrainUsage[] = [];
	const store = Object.assign(new SqliteAuthCredentialStore(new Database(":memory:")), {
		recordObservedUsage(entries: ObservedUsageEntry[], client?: ClientUsageIdentity) {
			observed.push({ entries, client });
		},
	});
	const storage = new AuthStorage(store, {
		configValueResolver: async value => (value === pinnedKeyReference ? pinnedKey : value),
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
		refreshOAuthCredential: async (_provider, id, credential) => {
			refreshedRows.push(id);
			if (options.refreshFailure) throw options.refreshFailure;
			return { ...credential, access: freshAccess, expires: newExpiry };
		},
	});
	await storage.credentials.set("openai", [
		{ type: "api_key", key: options.referenceKey ? pinnedKeyReference : pinnedKey, source: "login" },
		{ type: "api_key", key: siblingKey, source: "login" },
	]);
	await storage.credentials.set("anthropic", [
		oauth("account-expired", expiredAccess, expiry),
		oauth("account-sibling", siblingAccess, newExpiry),
	]);
	const [primary, sibling] = storage.credentials.list("openai").map(row => row.id);
	const [expired, other] = storage.credentials.list("anthropic").map(row => row.id);
	const models = new Map<string, Model<Api>>([
		[normal, chatModel(normal)],
		[unlisted, chatModel(unlisted)],
		[meter, chatModel(meter)],
		[entitled, { ...chatModel(entitled), accountAccess: { "account-sibling": {} } }],
		[ambient, { ...chatModel(ambient), api: "bedrock-converse-stream" }],
	]);
	const sent: CapturedRequest[] = [];
	let responder: (request: CapturedRequest) => Response = completed;
	const transport: FetchImpl = async (input, init) => {
		const headers = new Headers(init?.headers);
		const raw = init?.body;
		const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : String(raw);
		const request = {
			authorization: headers.get("authorization"),
			accountId: headers.get("chatgpt-account-id"),
			relayToken: headers.get("x-auth-token"),
			body: JSON.parse(text),
			path: new URL(input instanceof Request ? input.url : input).pathname,
		};
		sent.push(request);
		return responder(request);
	};
	let presets: AuthGatewayProbePresets | undefined;
	let gateway: AuthGatewayServerHandle;
	async function boot() {
		presets = presetFile ? await AuthGatewayProbePresets.open(presetFile) : undefined;
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			storage,
			bearerTokens: [owner],
			probeBrokerBearer: fixtureBrokerBearer,
			clients: [{ name: "ci", tokenSha256: hashAuthGatewayToken(member), models: [normal] }],
			resolveModel: id => models.get(id),
			listModels: () => [models.get(normal)!, models.get(meter)!, models.get(entitled)!, models.get(ambient)!],
			probePresets: presets,
			excludeProviders: new Set(["excluded-provider"]),
			drain: { record: usage => drain.push(usage), observe() {} },
			fetch: transport,
		});
	}
	async function stop() {
		await gateway.close();
		presets?.close();
	}
	await boot();
	return {
		primary,
		sibling,
		expired,
		other,
		expiry,
		newExpiry,
		refreshedRows,
		storage,
		sent,
		observed,
		drain,
		models,
		respond(fn: (request: CapturedRequest) => Response) {
			responder = fn;
		},
		async restart() {
			await stop();
			await boot();
		},
		async close() {
			await stop();
			storage.close();
		},
		request(method: string, route: string, body?: unknown, token: string | null = owner, raw = false) {
			return fetch(`${gateway.url}${route}`, {
				method,
				headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
				body: body === undefined ? undefined : raw ? String(body) : JSON.stringify(body),
			});
		},
	};
}

async function readJson<T>(response: Response | Promise<Response>): Promise<T> {
	return (await (await response).json()) as T;
}

interface HealthReply {
	accounts: unknown[];
	keys: unknown[];
}

function stage(stage: string, code: string, status: number) {
	return { stage, state: "failed", code, status };
}

function assertRedacted(value: unknown): void {
	const text = JSON.stringify(value);
	for (const secret of [
		owner,
		member,
		pinnedKey,
		siblingKey,
		refreshSecret,
		expiredAccess,
		freshAccess,
		responseSecret,
		sessionSecret,
		"@hidden-account.example.test",
	]) {
		expect(text).not.toContain(secret);
	}
}

test.each([
	{ status: 401, code: "upstream_auth", health: "rejected", stream: false },
	{ status: 429, code: "upstream_rate_limit", health: "rate_limited", stream: true },
	{ status: 503, code: "upstream_error", health: "unknown", stream: false },
])(
	"pinned HTTP $status is reported as $code, without selecting a sibling",
	async ({ status, code, health, stream }) => {
		const h = await fixture();
		try {
			h.respond(() =>
				Response.json({ error: { message: responseSecret } }, { status, headers: { "retry-after-ms": "0" } }),
			);
			const response = await h.request("POST", probePath, probe(h.primary, normal, stream));
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			const trace = await readJson<{ requestId: string }>(response);
			const requestId: string = trace.requestId;
			expect(requestId).toMatch(/^[\da-f-]{36}$/);
			expect(trace).toMatchObject({
				credentialId: h.primary,
				ok: false,
				failedStage: "upstream_response",
				model: { provider: "openai", id: "diagnostic-chat", listed: true },
				upstreamStatus: status,
				attempts: h.sent.length,
				stages: expect.arrayContaining([
					stage("upstream_response", code, status),
					{ stage: "upstream_request", state: "ok" },
				]),
			});
			expect(h.sent.length).toBeGreaterThan(0);
			const activity = await readJson<{ activity: unknown[] }>(
				h.request("GET", `/admin/api/activity?requestId=${requestId}`),
			);
			expect(activity.activity).toEqual([expect.objectContaining({ requestId, attempts: h.sent.length })]);
			const snapshot = await readJson<HealthReply>(h.request("GET", healthPath));
			expect(snapshot.accounts).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ id: h.primary, status: health }),
					expect.objectContaining({ id: h.sibling, status: "unknown", observation: null }),
				]),
			);
			assertRedacted({ trace, snapshot, activity });
		} finally {
			await h.close();
		}
	},
);

test("invalid auth, endpoint, model and entitlement stop at distinct stages before dispatch", async () => {
	const h = await fixture();
	try {
		for (const [token, status, code] of [
			[null, 401, "unauthorized"],
			[member, 403, "owner_required"],
		] as const) {
			const response = await h.request("POST", probePath, probe(h.primary), token);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({
				credentialId: null,
				failedStage: "auth",
				stages: expect.arrayContaining([stage("auth", code, status)]),
			});
			for (const [verb, route] of [
				["GET", healthPath],
				["GET", presetsPath],
				["PUT", presetsPath],
				["POST", replayPath],
			]) {
				expect((await h.request(verb, route, undefined, token)).status).toBe(status);
			}
		}
		const requests = [
			{
				recipe: { ...probe(h.primary), endpoint: "/v1/videos" },
				status: 400,
				stage: stage("ingress", "unsupported_endpoint", 400),
			},
			{ recipe: probe(h.primary, noModel), status: 200, stage: stage("model_resolution", "model_not_found", 404) },
			{
				recipe: probe(h.expired, ambient),
				status: 200,
				stage: stage("model_resolution", "unsupported_adapter", 400),
			},
			{ recipe: probe(h.expired, entitled), status: 200, stage: stage("credential_selection", "not_entitled", 403) },
		];
		for (const entry of requests) {
			const response = await h.request("POST", probePath, entry.recipe);
			expect(response.status).toBe(entry.status);
			expect(await response.json()).toMatchObject({
				ok: false,
				failedStage: entry.stage.stage,
				attempts: 0,
				stages: expect.arrayContaining([entry.stage, { stage: "upstream_request", state: "skipped" }]),
			});
		}
		expect(h.sent).toEqual([]);
		expect(h.refreshedRows).toEqual([]);
	} finally {
		await h.close();
	}
});

test("health is passive; the expired row refreshes only when probed and receives working evidence", async () => {
	const h = await fixture();
	try {
		const until = Date.now() + 60_000;
		h.storage.blocks.upsert({
			credentialId: h.other,
			providerKey: "anthropic:oauth",
			blockScope: "",
			blockedUntilMs: until,
		});
		await h.storage.credentials.disable(h.sibling, `rejected ${responseSecret}`);
		const before = await readJson<HealthReply>(h.request("GET", healthPath));
		expect(before.accounts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: h.expired,
					expiresAt: h.expiry,
					expired: true,
					status: "expired",
					observation: null,
				}),
				expect.objectContaining({
					id: h.other,
					status: "rate_limited",
					blocks: [expect.objectContaining({ scope: "account", until })],
				}),
				expect.objectContaining({ id: h.sibling, status: "blocked", disabled: true }),
			]),
		);
		expect(before.keys).toEqual([{ name: "ci", status: "active", lastOutcome: null }]);
		expect(h.refreshedRows).toEqual([]);
		expect(h.sent).toEqual([]);
		const response = await h.request("POST", probePath, {
			...probe(h.expired, meter),
			endpoint: "/v1/messages",
			payload: { max_tokens: 12, messages: [{ role: "user", content: "check OAuth" }] },
		});
		const trace = await readJson<{ requestId: string }>(response);
		expect(trace).toMatchObject({ ok: true, credentialId: h.expired, refreshed: true, failedStage: null });
		expect(h.refreshedRows).toEqual([h.expired]);
		expect(h.sent.map(call => call.authorization)).toEqual([`Bearer ${freshAccess}`]);
		const after = await readJson<HealthReply>(h.request("GET", healthPath));
		expect(after.accounts).toContainEqual(
			expect.objectContaining({
				id: h.expired,
				status: "working",
				expiresAt: h.newExpiry,
				expired: false,
				observation: expect.objectContaining({ requestId: trace.requestId }),
			}),
		);
		h.storage.blocks.upsert({
			credentialId: h.expired,
			providerKey: "anthropic:oauth",
			blockScope: "model-policy:private-fixture-slug",
			blockedUntilMs: until,
		});
		const modelBlocked = await readJson<HealthReply>(h.request("GET", healthPath));
		expect(modelBlocked.accounts).toContainEqual(
			expect.objectContaining({
				id: h.expired,
				status: "working",
				blocks: [expect.objectContaining({ scope: "model", reason: "model_policy", until })],
			}),
		);
		expect(JSON.stringify(modelBlocked)).not.toContain("private-fixture-slug");
		h.storage.blocks.upsert({
			credentialId: h.expired,
			providerKey: "anthropic:oauth",
			blockScope: "account-policy",
			blockedUntilMs: until,
		});
		h.storage.blocks.upsert({
			credentialId: h.primary,
			providerKey: "openai:api_key",
			blockScope: "auth",
			blockedUntilMs: until,
		});
		const blocked = await readJson<HealthReply>(h.request("GET", healthPath));
		expect(blocked.accounts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: h.expired,
					status: "blocked",
					blocks: expect.arrayContaining([
						expect.objectContaining({ scope: "account", reason: "account_policy", until }),
					]),
				}),
				expect.objectContaining({
					id: h.primary,
					status: "blocked",
					blocks: [expect.objectContaining({ scope: "account", reason: "auth", until })],
				}),
			]),
		);
		assertRedacted({ trace, before, after });
	} finally {
		await h.close();
	}
});

test("a token inside the refresh skew is renewed and a pinned OAuth 401 never needs a working sibling", async () => {
	const h = await fixture(undefined, { expiresInMs: 45_000 });
	try {
		h.respond(({ authorization }) =>
			authorization === `Bearer ${siblingAccess}`
				? completed()
				: Response.json({ error: { message: "invalidated OAuth token" } }, { status: 401 }),
		);
		expect(h.expiry).toBeGreaterThan(Date.now());
		const failed = await readJson<{ requestId: string }>(h.request("POST", probePath, probe(h.expired, meter)));
		expect(failed).toMatchObject({
			ok: false,
			refreshed: true,
			credentialId: h.expired,
			upstreamStatus: 401,
			failedStage: "upstream_response",
		});
		expect(h.refreshedRows).toEqual([h.expired]);
		expect(h.sent.length).toBeGreaterThan(0);
		expect(h.sent.every(send => send.authorization === `Bearer ${freshAccess}`)).toBe(true);
		const control = await h.request("POST", probePath, probe(h.other, meter));
		expect(await control.json()).toMatchObject({ ok: true, credentialId: h.other });
		expect(h.sent.at(-1)?.authorization).toBe(`Bearer ${siblingAccess}`);
	} finally {
		await h.close();
	}
});

test("a probe refuses a dynamic header provider without invoking it", async () => {
	const h = await fixture();
	try {
		const model = h.models.get(normal)!;
		let headerCalls = 0;
		h.models.set(normal, {
			...model,
			async resolveHeaders() {
				headerCalls++;
				return { Authorization: `Bearer ${siblingKey}` };
			},
		});
		const refused = await h.request("POST", probePath, probe(h.primary));
		expect(await refused.json()).toMatchObject({
			ok: false,
			credentialId: h.primary,
			attempts: 0,
			failedStage: "model_resolution",
			stages: expect.arrayContaining([stage("model_resolution", "unsupported_adapter", 400)]),
		});
		expect(h.sent).toEqual([]);
		expect(headerCalls).toBe(0);
		h.models.set(normal, model);
		const allowed = await h.request("POST", probePath, probe(h.primary));
		expect(await allowed.json()).toMatchObject({ ok: true, credentialId: h.primary });
		expect(h.sent.map(send => send.authorization)).toEqual([`Bearer ${pinnedKey}`]);
	} finally {
		await h.close();
	}
});

test("a probe rejects configured account selectors and arbitrary header overrides", async () => {
	const h = await fixture();
	try {
		const model = h.models.get(normal)!;
		for (const configured of [
			{ ...model, headers: { "OpenAI-Organization": "other-org" } },
			{ ...model, headers: { "OpenAI-Project": "other-project" } },
			{ ...model, headers: { "X-Auth-Token": "other-relay-account" } },
			{ ...model, compat: { ...model.compat, sessionHeader: "OpenAI-Project" } },
		] as Model<Api>[]) {
			h.models.set(normal, configured);
			const refused = await h.request("POST", probePath, probe(h.primary));
			expect(await refused.json()).toMatchObject({
				ok: false,
				credentialId: h.primary,
				attempts: 0,
				failedStage: "model_resolution",
				stages: expect.arrayContaining([stage("model_resolution", "unsupported_adapter", 400)]),
			});
		}
		expect(h.sent).toEqual([]);
	} finally {
		await h.close();
	}
});

test("the final fetch refuses an account selector even with the correct bearer", async () => {
	let sent = 0;
	const model = chatModel(normal);
	const fetch = transportFetch(model, async () => {
		sent++;
		return new Response();
	});
	await providerWirePinScope.run(
		{
			bearer: pinnedKey,
			refuse() {
				throw new Error("account mismatch");
			},
		},
		async () => {
			await expect(
				fetch(`${model.baseUrl}/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${pinnedKey}`, "OpenAI-Project": "other-project" },
				}),
			).rejects.toThrow("account mismatch");
			expect(sent).toBe(0);
			await fetch(`${model.baseUrl}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${pinnedKey}` },
			});
			expect(sent).toBe(1);
		},
	);
});

test("ambient Anthropic relay authentication cannot go out on a pinned probe", async () => {
	const h = await fixture();
	try {
		const relay = "anthropic/diagnostic-relay";
		const relayToken = "fixture-ambient-relay-bearer";
		const model = chatModel(relay, "anthropic-messages");
		h.models.set(relay, model);
		h.respond(() =>
			Response.json(
				{ type: "error", error: { type: "invalid_request_error", message: "fixture" } },
				{ status: 400 },
			),
		);
		const payload = { max_tokens: 10, messages: [{ role: "user", content: "check relay auth" }] };
		await withEnv(
			{
				ANTHROPIC_BASE_URL: model.baseUrl,
				ANTHROPIC_CUSTOM_HEADERS: `X-Auth-Token: ${relayToken}`,
				CLAUDE_CODE_USE_FOUNDRY: undefined,
			},
			async () => {
				await (await h.request("POST", "/v1/messages", { ...payload, model: relay })).text();
				expect(h.sent).toEqual([expect.objectContaining({ relayToken })]);
				h.sent.length = 0;
				const result = await readJson(
					h.request("POST", probePath, { model: relay, endpoint: "/v1/messages", credentialId: h.other, payload }),
				);
				expect(result).toMatchObject({
					attempts: 0,
					credentialId: h.other,
					failedStage: "model_resolution",
					stages: expect.arrayContaining([stage("model_resolution", "unsupported_adapter", 400)]),
				});
				expect(h.sent).toEqual([]);
				expect(JSON.stringify(result)).not.toContain(relayToken);
			},
		);
	} finally {
		await h.close();
	}
});

test("a probe accepts the Codex account selector derived from the pinned OAuth token", async () => {
	const h = await fixture();
	try {
		const selector = "openai-codex/diagnostic-codex";
		const accountId = "codex-fixture-workspace";
		const access = `test.${Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
		).toString("base64url")}.test`;
		await h.storage.credentials.set("openai-codex", oauth(accountId, access, h.newExpiry));
		const [{ id }] = h.storage.credentials.list("openai-codex");
		h.models.set(selector, { ...chatModel(selector), api: "openai-codex-responses" });
		h.respond(() => Response.json({ error: { message: "fixture rejection" } }, { status: 400 }));
		const result = await readJson(h.request("POST", probePath, probe(id, selector)));
		expect(result).toMatchObject({ credentialId: id, failedStage: "upstream_response", upstreamStatus: 400 });
		expect(h.sent).toEqual([expect.objectContaining({ authorization: `Bearer ${access}`, accountId })]);
		expect(JSON.stringify(result)).not.toContain(accountId);
	} finally {
		await h.close();
	}
});

test("a real Copilot OAuth envelope is explicitly unsupported rather than reported as a bearer override", async () => {
	const h = await fixture();
	try {
		const model = "github-copilot/diagnostic-copilot";
		const credential = {
			...oauth("copilot-account", "ghu_fixture_copilot_access", h.newExpiry),
			apiEndpoint: "https://api.business.githubcopilot.com",
		};
		await h.storage.credentials.set("github-copilot", credential);
		const [{ id }] = h.storage.credentials.list("github-copilot");
		h.models.set(model, chatModel(model));
		const wireKey = await getOAuthApiKey("github-copilot", { "github-copilot": credential });
		expect(JSON.parse(wireKey!.apiKey)).toMatchObject({
			token: credential.access,
			apiEndpoint: credential.apiEndpoint,
		});
		const result = await readJson(h.request("POST", probePath, probe(id, model)));
		expect(result).toMatchObject({
			ok: false,
			credentialId: id,
			attempts: 0,
			failedStage: "model_resolution",
			stages: expect.arrayContaining([stage("model_resolution", "unsupported_adapter", 400)]),
		});
		expect(h.sent).toEqual([]);
		expect(JSON.stringify(result)).not.toContain(credential.access);
		// Even a supported adapter cannot be dispatched with a structured credential.
		await h.storage.credentials.set("openai", { type: "api_key", key: wireKey!.apiKey });
		const [{ id: unsupportedKey }] = h.storage.credentials.list("openai");
		const unsupportedShape = await readJson(h.request("POST", probePath, probe(unsupportedKey)));
		expect(unsupportedShape).toMatchObject({
			credentialId: unsupportedKey,
			attempts: 0,
			failedStage: "upstream_request",
			stages: expect.arrayContaining([stage("upstream_request", "unsupported_adapter", 400)]),
		});
		expect(h.sent).toEqual([]);
	} finally {
		await h.close();
	}
});

test("a cold GitLab Duo credential never starts a direct-access token exchange", async () => {
	const h = await fixture();
	try {
		const model = "gitlab-duo/duo-chat-sonnet-4-6";
		// Uniqueness guarantees this credential cannot hit the direct-access cache.
		const gitlabToken = `fixture-duo-${crypto.randomUUID()}`;
		await h.storage.credentials.set("gitlab-duo", { type: "api_key", key: gitlabToken });
		const [{ id }] = h.storage.credentials.list("gitlab-duo");
		h.models.set(model, chatModel(model, "anthropic-messages"));
		h.respond(() => Response.json({ token: "fixture-minted-token", headers: {} }));
		const trace = await readJson(h.request("POST", probePath, probe(id, model)));
		expect(trace).toMatchObject({
			credentialId: id,
			attempts: 0,
			failedStage: "model_resolution",
			stages: expect.arrayContaining([stage("model_resolution", "unsupported_adapter", 400)]),
		});
		expect(h.sent).toEqual([]);
	} finally {
		await h.close();
	}
});

test("native probes replace both caller cache identities and redact an unlisted selector in every usage sink", async () => {
	const h = await fixture();
	try {
		const selector = `openai/${owner}`;
		h.models.set(selector, {
			...chatModel(selector),
			compat: { ...h.models.get(normal)!.compat!, supportsPromptCacheKey: true },
		});
		const run = () =>
			readJson<{ requestId: string }>(
				h.request("POST", probePath, {
					endpoint: "/v1/pi/stream",
					credentialId: h.primary,
					model: selector,
					payload: {
						context: { messages: [{ role: "user", content: "diagnose", timestamp: 1 }] },
						options: { sessionId: sessionSecret, promptCacheKey: "fixture-secret-cache-key" },
					},
				}),
			);
		const first = await run();
		const second = await run();
		expect(first).toMatchObject({ ok: true, credentialId: h.primary });
		expect(second).toMatchObject({ ok: true, credentialId: h.primary });
		expect(h.sent.map(send => send.body.prompt_cache_key)).toEqual([first.requestId, second.requestId]);
		expect(first.requestId).not.toBe(second.requestId);
		expect(h.observed).toHaveLength(2);
		expect(h.drain).toHaveLength(2);
		for (const record of h.observed)
			expect(record).toMatchObject({
				entries: [{ model: "<unlisted-probe>", requests: 1, inputTokens: expect.any(Number) }],
				client: { app: "proxy-owner-probe" },
			});
		for (const record of h.drain)
			expect(record).toMatchObject({
				source: "owner_probe",
				client: undefined,
				binding: { credentialId: h.primary, provider: "openai", fingerprint: expect.any(String) },
				modelScopeKey: expect.stringMatching(/^[a-f0-9]{64}$/),
				model: "<unlisted-probe>",
			});
		const activity = await readJson<{ activity: unknown[] }>(
			h.request("GET", `/admin/api/activity?requestId=${first.requestId}`),
		);
		expect(activity.activity).toEqual([
			expect.objectContaining({ source: "owner_probe", model: null, tokens: expect.any(Object) }),
		]);
		assertRedacted({ first, second, observed: h.observed, drain: h.drain, activity });
	} finally {
		await h.close();
	}
});

test("a retry with no response leaves the previously observed HTTP status visible", async () => {
	const h = await fixture();
	try {
		h.respond(() => {
			if (h.sent.length === 1)
				return Response.json(
					{ error: { message: responseSecret } },
					{
						status: 503,
						headers: { "retry-after-ms": "0" },
					},
				);
			throw new CredentialScopeError("fixture transport refused the retry");
		});
		const response = await h.request("POST", probePath, probe(h.primary));
		expect(await response.json()).toMatchObject({
			ok: false,
			upstreamStatus: 503,
			failedStage: "upstream_request",
			stages: expect.arrayContaining([expect.objectContaining({ stage: "upstream_request", code: "no_response" })]),
		});
		expect(h.sent.length).toBeGreaterThan(1);
		expect(h.sent.every(send => send.authorization === `Bearer ${pinnedKey}`)).toBe(true);
	} finally {
		await h.close();
	}
}, 30_000);

test("paused broker rows stay out of selection but appear in the owner's health", async () => {
	const h = await fixture();
	const policy = spyOn(authPolicy, "providerDisabledReason").mockImplementation(provider =>
		provider === "fixture-provider-paused" ? "not allowed by provider rules" : undefined,
	);
	const brokerToken = "fixture-diagnostic-broker";
	const broker = startAuthBroker({
		storage: h.storage,
		bind: "127.0.0.1:0",
		bearerTokens: [brokerToken],
		disableRefresher: true,
	});
	const storage = new AuthStorage(
		new RemoteAuthCredentialStore({
			client: new AuthBrokerClient({ url: broker.url, token: brokerToken }),
			streamSnapshots: false,
			accountPool: new Map([
				["fixture-provider-paused", new Set(["account:visible"])],
				["fixture-project-provider", new Set(["project:visible-project"])],
			]),
		}),
	);
	let gateway: AuthGatewayServerHandle | undefined;
	try {
		await h.storage.credentials.set("fixture-provider-paused", [
			oauth("visible", expiredAccess, h.newExpiry),
			oauth("hidden", siblingAccess, h.newExpiry),
		]);
		const project = (projectId: string): OAuthCredential => ({
			type: "oauth",
			access: "fixture-project-access",
			refresh: refreshSecret,
			expires: h.newExpiry,
			projectId,
		});
		await h.storage.credentials.set("fixture-project-provider", [
			project("visible-project"),
			project("hidden-project"),
		]);
		const [visibleProject, hiddenProject] = h.storage.credentials.list("fixture-project-provider");
		await h.storage.credentials.disable(visibleProject.id, "owner disabled fixture");
		await h.storage.credentials.disable(hiddenProject.id, "owner disabled fixture");
		await h.storage.credentials.set("excluded-provider", { type: "api_key", key: pinnedKey });
		await storage.credentials.revalidate();
		expect(storage.credentials.list("fixture-provider-paused")).toEqual([]);
		gateway = startAuthGateway({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [owner],
			excludeProviders: new Set(["excluded-provider"]),
			resolveModel: () => undefined,
		});
		const report = await readJson<HealthReply>(
			fetch(`${gateway.url}${healthPath}`, {
				headers: { authorization: `Bearer ${owner}` },
			}),
		);
		expect(
			report.accounts.filter(
				row =>
					row !== null &&
					typeof row === "object" &&
					"provider" in row &&
					row.provider === "fixture-provider-paused",
			),
		).toEqual([
			expect.objectContaining({
				type: "oauth",
				paused: true,
				disabled: false,
				status: "paused",
				expiresAt: h.newExpiry,
			}),
		]);
		expect(report.accounts).toContainEqual(
			expect.objectContaining({ provider: "excluded-provider", paused: true, status: "paused" }),
		);
		expect(report.accounts).toContainEqual(
			expect.objectContaining({ id: visibleProject.id, provider: "fixture-project-provider", disabled: true }),
		);
		expect(report.accounts).not.toContainEqual(expect.objectContaining({ id: hiddenProject.id }));
		expect(JSON.stringify(report)).not.toContain("visible-project");
		assertRedacted(report);
	} finally {
		policy.mockRestore();
		await gateway?.close();
		storage.close();
		await broker.close();
		await h.close();
	}
});

test.each(["selector", "broker"] as const)(
	"a definitive OAuth %s failure never logs or stores echoed bearer bytes",
	async boundary => {
		const echo = `${refreshSecret} ${Buffer.from(refreshSecret).toString("base64")}`;
		const error = new OAuthError(`invalid_grant: ${echo}`, { kind: "token-refresh", status: 401, definitive: true });
		const h = await fixture(undefined, { refreshFailure: error });
		const events: unknown[] = [];
		const unsubscribe = logger.registerLogSink(event => {
			if (event.message === "OAuth token refresh failed" || event.message === "auth-broker refresh failed")
				events.push(event);
		});
		try {
			if (boundary === "selector") {
				const fingerprint = await h.storage.keys.fingerprintPinned(h.expired, "anthropic");
				expect(fingerprint).toBeDefined();
				expect(
					await h.storage.keys.getPinned(h.expired, "selector-fixture", {
						expectedProvider: "anthropic",
						expectedFingerprint: fingerprint!,
					}),
				).toBeUndefined();
			} else {
				const brokerToken = "fixture-diagnostic-broker";
				const broker = startAuthBroker({
					storage: h.storage,
					bind: "127.0.0.1:0",
					bearerTokens: [brokerToken],
					disableRefresher: true,
				});
				try {
					const result = await fetch(`${broker.url}/v1/credential/${h.expired}/refresh?reason=expiry`, {
						method: "POST",
						headers: { authorization: `Bearer ${brokerToken}` },
					});
					expect(result.status).toBe(500);
					expect(await result.json()).toEqual({ error: "invalid_grant" });
				} finally {
					await broker.close();
				}
			}
			expect(events).toHaveLength(1);
			expect(JSON.stringify(events)).toContain("invalid_grant");
			const disabled = await h.storage.credentials.listDisabled("anthropic");
			expect(disabled).toContainEqual(
				expect.objectContaining({ id: h.expired, cause: "oauth refresh failed: invalid_grant" }),
			);
			const serialized = JSON.stringify({ events, disabled });
			expect(serialized).not.toContain(refreshSecret);
			expect(serialized).not.toContain(Buffer.from(refreshSecret).toString("base64"));
		} finally {
			unsubscribe();
			await h.close();
		}
	},
);

test("an unlisted native probe replays after restart; recipes cannot store auth or session material and cannot retarget", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "proxy-probe-presets-"));
	const file = path.join(dir, "presets.sqlite");
	const h = await fixture(file, { referenceKey: true });
	try {
		const recipe = {
			name: "hello",
			endpoint: "/v1/pi/stream",
			model: unlisted,
			credentialId: h.primary,
			payload: {
				context: { messages: [{ role: "user", content: "repeat my prompt", timestamp: 1 }] },
				options: { maxTokens: 7 },
			},
		};
		for (const payload of [
			{ ...recipe.payload, options: { sessionId: sessionSecret } },
			{ ...recipe.payload, options: { headers: { authorization: `Bearer ${owner}` } } },
			{ ...recipe.payload, ignored: { previousResponseId: sessionSecret } },
		]) {
			expect((await h.request("PUT", presetsPath, { ...recipe, payload })).status).toBe(400);
		}
		for (const secret of [owner, member, pinnedKey, refreshSecret, fixtureBrokerBearer]) {
			const bytes = Buffer.from(secret);
			for (const encoded of [
				secret,
				bytes.toString("base64"),
				bytes.toString("base64url"),
				bytes.toString("hex"),
				[...bytes].map(byte => `%${byte.toString(16).padStart(2, "0")}`).join(""),
			]) {
				const payload = { context: { messages: [{ role: "user", content: `This is ${encoded}`, timestamp: 1 }] } };
				const response = await h.request("PUT", presetsPath, { ...recipe, payload });
				expect(response.status).toBe(400);
				expect(await response.json()).toEqual({ error: "secret_field" });
			}
		}
		const large = JSON.stringify({
			...recipe,
			name: "oversize",
			payload: {
				context: {
					messages: Array.from({ length: 1_200 }, () => ({ role: "user", content: "hi", timestamp: 1e20 })),
				},
			},
		});
		const compact = large.replaceAll("100000000000000000000", "1e20");
		expect(Buffer.byteLength(compact)).toBeLessThan(64 * 1024);
		expect(Buffer.byteLength(large)).toBeGreaterThan(64 * 1024);
		expect((await h.request("PUT", presetsPath, compact, owner, true)).status).toBe(413);
		expect((await h.request("PUT", presetsPath, recipe)).status).toBe(200);
		expect(h.sent).toEqual([]);
		const lookup = `?model=${encodeURIComponent(unlisted)}`;
		const list = await readJson<{ presets: unknown[] }>(h.request("GET", `${presetsPath}${lookup}`));
		expect(list.presets).toEqual([
			{ name: recipe.name, model: unlisted, credentialId: h.primary, endpoint: recipe.endpoint },
		]);
		const run = () =>
			readJson<{ requestId: string }>(h.request("POST", replayPath, { name: recipe.name, model: unlisted }));
		const before = await run();
		await h.restart();
		const after = await run();
		expect(h.sent).toHaveLength(2);
		for (const sent of h.sent) {
			expect(sent).toMatchObject({
				authorization: `Bearer ${pinnedKey}`,
				path: "/v1/chat/completions",
				body: {
					model: "diagnostic-unlisted",
					messages: [{ role: "user", content: "repeat my prompt" }],
				},
			});
		}
		expect(after).toMatchObject({
			ok: true,
			model: { provider: "openai", listed: false, id: null },
			endpoint: recipe.endpoint,
			credentialId: h.primary,
			failedStage: null,
			attempts: 1,
		});
		expect(before).toEqual({ ...after, requestId: before.requestId });
		expect(after.requestId).not.toBe(before.requestId);
		assertRedacted({ before, after, list });
		assertRedacted(await Bun.file(file).text());
		const db = new Database(file, { readonly: true });
		try {
			const rows = db.query("SELECT * FROM gateway_probe_presets").all();
			expect(rows).toHaveLength(1);
			assertRedacted(rows);
		} finally {
			db.close();
		}
		await h.storage.credentials.disable(h.primary, "test removed selected row");
		const refused = await run();
		expect(refused).toMatchObject({
			credentialId: h.primary,
			failedStage: "credential_selection",
			attempts: 0,
			stages: expect.arrayContaining([stage("credential_selection", "binding_changed", 403)]),
		});
		expect(h.sent).toHaveLength(2);
		expect((await h.request("DELETE", `${presetsPath}${lookup}&name=hello`)).status).toBe(200);
		expect((await h.request("POST", replayPath, { name: recipe.name, model: unlisted })).status).toBe(404);
	} finally {
		await h.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("a saved local function request preserves tool definition and choice after restart", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "proxy-tool-presets-"));
	const file = path.join(dir, "presets.sqlite");
	const h = await fixture(file);
	try {
		const original = probe(h.primary);
		const tool = {
			type: "function",
			function: {
				name: "convert_temperature",
				description: "Convert Celsius to Fahrenheit",
				parameters: {
					type: "object",
					properties: { celsius: { type: "number" } },
					required: ["celsius"],
					additionalProperties: false,
				},
				strict: true,
			},
		};
		const toolChoice = { type: "function", function: { name: tool.function.name } };
		const model = h.models.get(normal)!;
		h.models.set(normal, {
			...model,
			compat: { ...model.compat, supportsForcedToolChoice: true, supportsPenaltyAndStopParams: true },
		} as Model<Api>);
		const recipe = {
			...original,
			name: "local-tool",
			payload: { ...original.payload, tools: [tool], tool_choice: toolChoice, stop: "Done" },
		};
		for (const privateFields of [
			{ authorization: "opaque-unknown-value" },
			{ previous_response_id: "opaque-provider-state" },
			{ [Buffer.from(pinnedKey).toString("base64")]: "disguised property" },
		]) {
			const response = await h.request("PUT", presetsPath, {
				...recipe,
				payload: {
					...recipe.payload,
					tools: [
						{
							...tool,
							function: { ...tool.function, parameters: { ...tool.function.parameters, ...privateFields } },
						},
					],
				},
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "secret_field" });
		}
		expect((await h.request("PUT", presetsPath, recipe)).status).toBe(200);
		const run = () => readJson(h.request("POST", replayPath, { name: recipe.name, model: normal }));
		expect(await run()).toMatchObject({ ok: true, credentialId: h.primary });
		await h.restart();
		expect(await run()).toMatchObject({ ok: true, credentialId: h.primary });
		expect(h.sent).toHaveLength(2);
		for (const request of h.sent) {
			expect(request.body).toMatchObject({ tools: [tool], tool_choice: toolChoice, stop: "Done" });
		}
		assertRedacted(await Bun.file(file).text());
	} finally {
		await h.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("probe echoes never reach rejected dumps, raw trace files, or provider logs", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "proxy-probe-sinks-"));
	try {
		const child = Bun.spawn(
			[process.execPath, new URL("./fixtures/auth-gateway-probe-sinks.ts", import.meta.url).pathname],
			{
				cwd: dir,
				env: {
					HOME: dir,
					PI_CONFIG_DIR: ".fixture",
					PI_CODING_AGENT_DIR: path.join(dir, "agent"),
					XDG_STATE_HOME: path.join(dir, "state"),
					XDG_DATA_HOME: path.join(dir, "data"),
					XDG_CONFIG_HOME: path.join(dir, "config"),
					XDG_CACHE_HOME: path.join(dir, "cache"),
					PI_REQ_DEBUG: "1",
					OMP_LOG_LEVEL: "debug",
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, output, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
		const result: { probe: unknown; logs: string; pinned: string; control: string } = JSON.parse(output);
		expect(result.probe).toMatchObject({ ok: false, upstreamStatus: 400 });
		const contents = async (folder: string, accepts: (name: string) => boolean) =>
			(
				await Promise.all(
					(await fs.readdir(folder)).filter(accepts).map(file => Bun.file(path.join(folder, file)).text()),
				)
			).join("\n");
		for (const text of [
			await contents(result.logs, name => name.endsWith(".log")),
			await contents(path.join(result.logs, "http-400-requests"), name => name.endsWith(".json")),
			await contents(dir, name => name.endsWith(".res.log")),
		]) {
			expect(text).toContain(result.control);
			expect(text).toContain(Buffer.from(result.control).toString("base64"));
			expect(text).not.toContain(result.pinned);
			expect(text).not.toContain(Buffer.from(result.pinned).toString("base64"));
		}
		expect(JSON.stringify(result.probe)).not.toContain(result.pinned);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}, 15_000);
