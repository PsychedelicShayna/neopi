import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	type AuthGatewayAdminHook,
	type AuthGatewayAdminKeyChange,
	type AuthGatewayAdminKeyResult,
	type AuthGatewayClient,
	AuthGatewayRefusalLog,
	type AuthGatewayServerHandle,
	AuthGatewaySpendLedger,
	hashAuthGatewayToken,
	parseAuthGatewayClients,
	serializeAuthGatewayClients,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";

const OWNER = "owner-token-for-tests";

/** A clients table kept as clients-file text, edited the way `serve`'s hook edits the file. */
class MemoryAdminHook implements AuthGatewayAdminHook {
	text = serializeAuthGatewayClients([]);
	drain: (() => unknown) | undefined;
	#issued = 0;

	async listKeys(): Promise<readonly AuthGatewayClient[]> {
		return parseAuthGatewayClients(this.text);
	}

	async createKey(name: string, change: AuthGatewayAdminKeyChange): Promise<AuthGatewayAdminKeyResult> {
		const token = this.#token(name);
		const clients = [...parseAuthGatewayClients(this.text)];
		if (clients.some(client => client.name === name)) throw new Error(`duplicate ${name}`);
		clients.push(this.#apply({ name, tokenSha256: hashAuthGatewayToken(token) }, change));
		return { clients: this.#write(clients), token };
	}

	async updateKey(name: string, change: AuthGatewayAdminKeyChange): Promise<AuthGatewayAdminKeyResult> {
		const token = change.rotate ? this.#token(name) : undefined;
		const clients = parseAuthGatewayClients(this.text).map(client => {
			if (client.name !== name) return client;
			const next = this.#apply(client, change);
			return token === undefined ? next : { ...next, tokenSha256: hashAuthGatewayToken(token) };
		});
		const written = this.#write(clients);
		return token === undefined ? { clients: written } : { clients: written, token };
	}

	async revokeKey(name: string): Promise<AuthGatewayAdminKeyResult> {
		return { clients: this.#write(parseAuthGatewayClients(this.text).filter(client => client.name !== name)) };
	}

	get drainReport(): (() => unknown) | undefined {
		return this.drain;
	}

	#token(name: string): string {
		return `key-${name}-${++this.#issued}`;
	}

	#apply(client: AuthGatewayClient, change: AuthGatewayAdminKeyChange): AuthGatewayClient {
		const next: AuthGatewayClient = { name: client.name, tokenSha256: client.tokenSha256 };
		const models = change.models === undefined ? client.models : (change.models ?? undefined);
		if (models !== undefined) next.models = models;
		const spend = change.spend === undefined ? client.spend : (change.spend ?? undefined);
		if (spend !== undefined) next.spend = spend;
		return next;
	}

	/** Validate, then store: an invalid table throws and leaves `text` as it was. */
	#write(clients: readonly AuthGatewayClient[]): AuthGatewayClient[] {
		const text = serializeAuthGatewayClients(clients);
		const parsed = parseAuthGatewayClients(text);
		this.text = text;
		return parsed;
	}
}

interface KeyView {
	name: string;
	models: string[] | null;
	spend: { limitUsd: number; period: string } | null;
	usage: { windows: Record<string, { enforcedTotalUsd: number; billedUsd: number }> };
}

describe("auth-gateway admin", () => {
	let dir = "";
	let storage: AuthStorage;
	let gateway: AuthGatewayServerHandle | undefined;
	let hook: MemoryAdminHook;
	let ledger: AuthGatewaySpendLedger;
	let refusals: AuthGatewayRefusalLog;
	let alpha: MockModel;
	let beta: MockModel;
	let free: MockModel;

	beforeEach(async () => {
		registerMockApi();
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-admin-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("mock", "test-key");
		hook = new MemoryAdminHook();
		ledger = new AuthGatewaySpendLedger();
		refusals = new AuthGatewayRefusalLog();
		const turn = { content: ["ok"], usage: { input: 10, output: 5, billedUsd: 0.6, cost: { total: 0.6 } } };
		const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
		alpha = createMockModel({ provider: "mock", id: "alpha", handler: turn, cost });
		beta = createMockModel({ provider: "mock", id: "beta", handler: turn, cost });
		free = createMockModel({ provider: "mock", id: "free", handler: turn });
	});

	afterEach(async () => {
		await gateway?.close();
		gateway = undefined;
		await ledger.close();
		clearCustomApis();
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	function boot(bearerTokens: string[] = [OWNER]): AuthGatewayServerHandle {
		const models: Model<Api>[] = [alpha, beta, free];
		const byKey = new Map(models.map(model => [`${model.provider}/${model.id}`, model]));
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens,
			storage,
			resolveModel: (id, options) => {
				const accepts = options?.accepts ?? (() => true);
				const model = byKey.get(id) ?? models.find(candidate => candidate.id === id);
				return model && accepts(model) ? model : undefined;
			},
			listModels: () => byKey.values(),
			// As `serve`: `--no-auth` loads no clients file.
			clients: bearerTokens.length > 0 ? parseAuthGatewayClients(hook.text) : undefined,
			spendLedger: ledger,
			refusals,
			admin: hook,
		});
		return gateway;
	}

	function admin(method: string, route: string, body?: unknown, token: string | null = OWNER): Promise<Response> {
		if (!gateway) throw new Error("gateway not started");
		const headers: Record<string, string> = {};
		if (token !== null) headers.Authorization = `Bearer ${token}`;
		if (body !== undefined) headers["Content-Type"] = "application/json";
		return fetch(`${gateway.url}${route}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	async function createKey(name: string, extra: Record<string, unknown> = {}): Promise<string> {
		const response = await admin("POST", "/admin/api/keys", { name, ...extra });
		expect(response.status).toBe(201);
		const { token } = (await response.json()) as { token: string };
		return token;
	}

	async function chat(token: string, model: string): Promise<Response> {
		if (!gateway) throw new Error("gateway not started");
		const response = await fetch(`${gateway.url}/v1/chat/completions`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
			body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
		});
		await response.arrayBuffer();
		for (let i = 0; i < 1000 && ledger.statuses().some(status => status.reservations > 0); i++) {
			await Promise.resolve();
		}
		return response;
	}

	async function wouldAllow(key: string, model: string) {
		const response = await admin("POST", "/admin/api/would-allow", { key, model });
		expect(response.status).toBe(200);
		return (await response.json()) as { allowed: boolean; status?: number; type?: string; message?: string };
	}

	async function listKeys(): Promise<KeyView[]> {
		const response = await admin("GET", "/admin/api/keys");
		expect(response.status).toBe(200);
		return ((await response.json()) as { keys: KeyView[] }).keys;
	}

	it("admits only the gateway bearer: owner 200, client key 403, missing or wrong 401", async () => {
		boot();
		const clientToken = await createKey("ci");

		expect((await admin("GET", "/admin/api/keys")).status).toBe(200);
		const scoped = await admin("GET", "/admin/api/keys", undefined, clientToken);
		expect(scoped.status).toBe(403);
		expect((await admin("GET", "/admin/api/keys", undefined, null)).status).toBe(401);
		expect((await admin("GET", "/admin/api/keys", undefined, "not-a-token")).status).toBe(401);
		// A client key cannot mutate either.
		expect((await admin("DELETE", "/admin/api/keys/ci", undefined, clientToken)).status).toBe(403);
		expect(hook.text).toContain('"ci"');
	});

	it("serves a static page holding no token and refuses a token placed in the URL", async () => {
		const handle = boot();
		const page = await fetch(`${handle.url}/admin`);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
		expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
		expect(page.headers.get("set-cookie")).toBeNull();
		const html = await page.text();
		expect(html).not.toContain(OWNER);
		expect(html).toContain("sessionStorage");

		const leaked = await fetch(`${handle.url}/admin/api/keys?token=${OWNER}`, {
			headers: { Authorization: `Bearer ${OWNER}` },
		});
		expect(leaked.status).toBe(400);
	});

	it("is disabled without a gateway token (--no-auth): every admin path is 404", async () => {
		const handle = boot([]);
		expect((await fetch(`${handle.url}/admin`)).status).toBe(404);
		expect((await fetch(`${handle.url}/admin/api/keys`)).status).toBe(404);
		expect((await fetch(`${handle.url}/admin/api/keys`, { method: "POST", body: "{}" })).status).toBe(404);
		expect(hook.text).toBe(serializeAuthGatewayClients([]));
	});

	it("returns a created key's token once, never lists it, and the token works at once", async () => {
		boot();
		const response = await admin("POST", "/admin/api/keys", { name: "ci", models: ["mock/alpha"] });
		expect(response.status).toBe(201);
		const created = (await response.json()) as { token: string; key: KeyView };
		expect(created.token).toMatch(/^key-ci-/);
		expect(created.key).toMatchObject({ name: "ci", models: ["mock/alpha"], spend: null });
		expect(JSON.stringify(created.key)).not.toContain(created.token);

		const listing = await admin("GET", "/admin/api/keys");
		const text = await listing.text();
		expect(text).not.toContain(created.token);
		expect(text).not.toContain(hashAuthGatewayToken(created.token));
		expect(text).not.toContain("tokenSha256");

		expect((await chat(created.token, "mock/alpha")).status).toBe(200);
		expect(alpha.calls).toHaveLength(1);
	});

	it("revoking a key stops it authenticating on the next request", async () => {
		boot();
		const token = await createKey("ci");
		expect((await chat(token, "mock/alpha")).status).toBe(200);

		const revoked = await admin("DELETE", "/admin/api/keys/ci");
		expect(revoked.status).toBe(200);
		expect(await revoked.json()).toEqual({ revoked: "ci" });
		expect((await chat(token, "mock/alpha")).status).toBe(401);
		expect(await listKeys()).toEqual([]);
		expect((await admin("DELETE", "/admin/api/keys/ci")).status).toBe(404);
	});

	it("rotating a key returns a new token once and retires the old one", async () => {
		boot();
		const old = await createKey("ci");
		const response = await admin("PATCH", "/admin/api/keys/ci", { rotate: true });
		expect(response.status).toBe(200);
		const { token } = (await response.json()) as { token: string };
		expect(token).not.toBe(old);
		expect((await chat(old, "mock/alpha")).status).toBe(401);
		expect((await chat(token, "mock/alpha")).status).toBe(200);
	});

	it("applies grant and budget edits on the next request", async () => {
		boot();
		const token = await createKey("ci", { models: ["mock/alpha"] });
		expect((await chat(token, "mock/beta")).status).toBe(404);

		const granted = await admin("PATCH", "/admin/api/keys/ci", { models: ["mock/alpha", "mock/beta"] });
		expect(granted.status).toBe(200);
		expect((await chat(token, "mock/beta")).status).toBe(200);

		const budget = await admin("PATCH", "/admin/api/keys/ci", { spend: { limitUsd: 0.5, period: "day" } });
		expect(budget.status).toBe(200);
		expect(((await budget.json()) as { key: KeyView }).key.spend).toEqual({ limitUsd: 0.5, period: "day" });
		// Under the cap: served and charged $0.60, which spends it.
		expect((await chat(token, "mock/alpha")).status).toBe(200);
		expect((await chat(token, "mock/alpha")).status).toBe(429);
		const [listed] = await listKeys();
		// The upstream reported only a total, so it counts as billed and is what the cap enforces.
		expect(listed.usage.windows.day.enforcedTotalUsd).toBeCloseTo(0.6, 10);
		expect(listed.usage.windows.day.billedUsd).toBeCloseTo(0.6, 10);

		// Removing the budget serves the key again.
		expect((await admin("PATCH", "/admin/api/keys/ci", { spend: null })).status).toBe(200);
		expect((await chat(token, "mock/alpha")).status).toBe(200);
	});

	it("rejects an invalid edit without changing the stored table or the live key", async () => {
		boot();
		const token = await createKey("ci", { models: ["mock/alpha"] });
		const before = hook.text;

		const badGrant = await admin("PATCH", "/admin/api/keys/ci", { models: ["no-slash"] });
		expect(badGrant.status).toBe(400);
		expect(((await badGrant.json()) as { error: string }).error).toContain("ci.models");
		const badCap = await admin("PATCH", "/admin/api/keys/ci", { spend: { limitUsd: -1, period: "day" } });
		expect(badCap.status).toBe(400);
		const badPeriod = await admin("PATCH", "/admin/api/keys/ci", { spend: { limitUsd: 1, period: "hour" } });
		expect(badPeriod.status).toBe(400);
		const unknownField = await admin("PATCH", "/admin/api/keys/ci", { modles: ["mock/beta"] });
		expect(unknownField.status).toBe(400);
		expect((await admin("POST", "/admin/api/keys", { name: "ci" })).status).toBe(409);
		expect((await admin("PATCH", "/admin/api/keys/nobody", { models: [] })).status).toBe(404);

		expect(hook.text).toBe(before);
		expect((await chat(token, "mock/alpha")).status).toBe(200);
		expect((await chat(token, "mock/beta")).status).toBe(404);
	});

	it("logs refused models, a spent budget and a gateway-wide route with their reasons, newest first", async () => {
		const handle = boot();
		const token = await createKey("ci", { models: ["mock/alpha"], spend: { limitUsd: 0.5, period: "day" } });
		expect((await chat(token, "mock/beta")).status).toBe(404);
		expect((await chat(token, "mock/missing")).status).toBe(404);
		expect((await chat(token, "mock/alpha")).status).toBe(200);
		expect((await chat(token, "mock/alpha")).status).toBe(429);
		const usage = await fetch(`${handle.url}/v1/usage`, { headers: { Authorization: `Bearer ${token}` } });
		expect(usage.status).toBe(403);
		// The gateway bearer's own unknown model is not a scoped-client refusal.
		expect((await chat(OWNER, "mock/missing")).status).toBe(404);

		const response = await admin("GET", "/admin/api/refusals");
		const { refusals: all } = (await response.json()) as {
			refusals: Array<{
				client: string;
				model?: string;
				route: string;
				status: number;
				type: string;
				message: string;
			}>;
		};
		expect(all).toHaveLength(4);
		expect(all[0]).toMatchObject({ client: "ci", route: "/v1/usage", status: 403, type: "permission_error" });
		const logged = all.slice(1);
		expect(logged[0]).toMatchObject({
			client: "ci",
			route: "/v1/chat/completions",
			status: 429,
			type: "insufficient_quota",
			message: expect.stringContaining("$0.6 spent of the $0.5 total limit per day"),
		});
		expect(logged[1]).toMatchObject({
			client: "ci",
			status: 404,
			message: "Unknown model",
		});
		expect(logged[2]).toMatchObject({
			client: "ci",
			model: "mock/beta",
			status: 404,
			type: "invalid_request_error",
			message: expect.stringContaining("mock/beta is served but not granted to this key"),
		});
		// The client's token never reaches the log.
		expect(JSON.stringify(logged)).not.toContain(token);
	});

	it("would-allow agrees with the router for an allowed, a refused-model and an over-budget request", async () => {
		boot();
		const token = await createKey("ci", { models: ["mock/alpha"], spend: { limitUsd: 0.5, period: "day" } });

		const allowed = await wouldAllow("ci", "mock/alpha");
		expect(allowed).toMatchObject({
			allowed: true,
			model: "mock/alpha",
			endpoint: "/v1/chat/completions",
			credential: "not_checked",
			upstream: "not_checked",
		});
		// The preview neither starts a request nor reserves a budget.
		expect(alpha.calls).toHaveLength(0);
		expect(ledger.status("ci")).toMatchObject({ reservations: 0, reservedUsd: 0 });
		expect((await chat(token, "mock/alpha")).status).toBe(200);

		// Now spent: the budget is checked before the model, as the router does.
		const refusedModel = await wouldAllow("ci", "mock/beta");
		expect(refusedModel).toMatchObject({ allowed: false, status: 429, type: "insufficient_quota" });
		const overBudget = await wouldAllow("ci", "mock/alpha");
		expect(overBudget).toMatchObject({ allowed: false, status: 429, type: "insufficient_quota" });
		const actual = await chat(token, "mock/alpha");
		expect(actual.status).toBe(overBudget.status ?? 0);

		// A fresh key under budget refused only on its grants.
		const other = await createKey("other", { models: ["mock/alpha"] });
		const notGranted = await wouldAllow("other", "mock/beta");
		expect(notGranted).toMatchObject({ allowed: false, status: 404, type: "invalid_request_error" });
		expect((await chat(other, "mock/beta")).status).toBe(notGranted.status ?? 0);
		expect(await wouldAllow("other", "beta")).toMatchObject({ allowed: false, status: 404 });

		// A capped key granted a model with no price data: refused by both, and logged with the reason.
		const capped = await createKey("capped", { models: ["mock/free"], spend: { limitUsd: 5, period: "day" } });
		const unpriced = await wouldAllow("capped", "mock/free");
		expect(unpriced).toMatchObject({ allowed: false, status: 403, type: "permission_error" });
		expect((await chat(capped, "mock/free")).status).toBe(403);
		const logged = (await (await admin("GET", "/admin/api/refusals")).json()) as {
			refusals: Array<{ client: string; model?: string; message: string }>;
		};
		expect(logged.refusals[0]).toMatchObject({ client: "capped", model: "mock/free" });
		expect(logged.refusals[0].message).toContain("no price data");

		expect((await admin("POST", "/admin/api/would-allow", { key: "nobody", model: "mock/alpha" })).status).toBe(404);
	});

	it("reports drain as not available without a hook, and passes a report through labelled measure-only", async () => {
		boot();
		expect(await (await admin("GET", "/admin/api/drain")).json()).toEqual({ available: false, measureOnly: true });
		hook.drain = () => ({ accounts: [{ account: "a", externalPct: 3 }] });
		expect(await (await admin("GET", "/admin/api/drain")).json()).toEqual({
			available: true,
			measureOnly: true,
			report: { accounts: [{ account: "a", externalPct: 3 }] },
		});
	});
});

describe("AuthGatewayRefusalLog", () => {
	it("keeps the most recent refusals up to its capacity, newest first", () => {
		let now = 0;
		const log = new AuthGatewayRefusalLog({ capacity: 3, now: () => ++now });
		for (const client of ["a", "b", "c", "d", "e"]) {
			log.record({
				client,
				route: "/v1/chat/completions",
				status: 404,
				type: "invalid_request_error",
				message: "x",
			});
		}
		expect(log.recent().map(entry => [entry.client, entry.at])).toEqual([
			["e", 5],
			["d", 4],
			["c", 3],
		]);
	});

	it("truncates an oversized model id", () => {
		const log = new AuthGatewayRefusalLog();
		log.record({ client: "a", model: "m".repeat(500), route: "/v1/messages", status: 404, type: "t", message: "x" });
		expect(log.recent()[0].model?.length).toBe(201);
	});
});
