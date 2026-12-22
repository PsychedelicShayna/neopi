import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	type AuthBrokerServerHandle,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { METER_HEADERS_CAPTURE_TIME_HEADER, METER_REPORT_SERVER_TIME_HEADER } from "../src/auth-broker/wire-schemas";
import { AuthGatewayDrainMeter } from "../src/auth-gateway/drain";
import { bindMeterCredential, type MeterObservation } from "../src/auth/meter-observation";
import type { OAuthCredential, UsageApi } from "../src/auth/types";
import type { UsageReport } from "../src/usage";
import { parseClaudeRateLimitHeaders, parseClaudeUsagePayload } from "../src/usage/claude";
import { openaiCodexUsageProvider } from "../src/usage/openai-codex";

const provider = "anthropic";
const token = "broker-test-token";
let db: Database;
let store: SqliteAuthCredentialStore;
let storage: AuthStorage;
let broker: AuthBrokerServerHandle;
let client: AuthBrokerClient;
let remote: RemoteAuthCredentialStore | undefined;
let gateway: AuthStorage | undefined;
const refresh = vi.fn(
	async (_provider: string, _id: number, _credential: OAuthCredential): Promise<OAuthCredential> => {
		throw new Error("Unexpected OAuth refresh");
	},
);

function oauth(id: string): OAuthCredential {
	return {
		type: "oauth",
		access: `private-bearer-${id}`,
		refresh: `private-refresh-${id}`,
		expires: Date.now() + 3_600_000,
		accountId: `private-account-${id}`,
		email: `${id}@example.test`,
	};
}

function meterReport(fraction: number, fetchedAt = Date.now(), resetsAt = fetchedAt + 60_000): UsageReport {
	return {
		provider,
		fetchedAt,
		limits: [
			{
				id: "anthropic:5h",
				label: "private-label",
				scope: { provider, accountId: "private-account", orgId: "private-org", windowId: "5h", shared: true },
				window: { id: "5h", label: "private-window-label", durationMs: 18_000_000, resetsAt },
				amount: { unit: "percent", usedFraction: fraction },
				notes: ["private-note"],
			},
		],
		metadata: { email: "private@example.test", inactiveSharedGates: ["7d", "private-gate"] },
		raw: { token: "private-bearer" },
	};
}

async function pollMeter(usage: UsageApi, provider?: string): Promise<MeterObservation[]> {
	let observations: MeterObservation[] = [];
	await usage.reports({
		provider,
		onMeterObservations: samples => {
			observations = samples;
		},
	});
	return observations;
}

async function connect(accountPool?: ReadonlyMap<string, ReadonlySet<string>>) {
	await storage.credentials.reload();
	const initial = await client.fetchSnapshot();
	if (initial.status !== 200) throw new Error("Missing initial broker snapshot");
	remote = new RemoteAuthCredentialStore({
		client,
		initialSnapshot: initial.snapshot,
		streamSnapshots: false,
		accountPool,
	});
	gateway = new AuthStorage(remote);
	await gateway.credentials.reload();
	return { usage: gateway.usage, snapshot: initial.snapshot };
}

beforeEach(() => {
	refresh.mockReset();
	refresh.mockImplementation(async () => {
		throw new Error("Unexpected OAuth refresh");
	});
	db = new Database(":memory:");
	store = new SqliteAuthCredentialStore(db);
	storage = new AuthStorage(store, { refreshOAuthCredential: refresh, usageProviderResolver: () => undefined });
	broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [token], disableRefresher: true });
	client = new AuthBrokerClient({ url: broker.url, token });
});

afterEach(async () => {
	if (gateway) gateway.close();
	else remote?.close();
	gateway = undefined;
	remote = undefined;
	await broker.close();
	storage.close();
});

test("broker meters authorize exact OAuth and literal API-key rows, forwarding only meter headers", async () => {
	const credential = { ...oauth("a"), expires: Date.now() + 3_600_000 };
	await store.saveOAuth(provider, credential);
	await store.upsertAuthCredential(provider, { type: "api_key", key: "private-key" });
	const parseRateLimitHeaders = vi.fn(parseClaudeRateLimitHeaders);
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async () => meterReport(0.1),
		parseRateLimitHeaders,
	});
	const { usage } = await connect();
	const rankingReport = await storage.usage.report(provider, credential);
	expect(rankingReport?.limits[0].amount.usedFraction).toBe(0.1);
	const rankingHistory = storage.usage.history();
	const rows = remote!.listAuthCredentials(provider);
	const first = rows.find(row => row.credential.type === "oauth")!;
	const second = rows.find(row => row.credential.type === "api_key")!;
	const oauthBinding = bindMeterCredential(first)!;
	const staticBinding = bindMeterCredential(second)!;
	const reset = String(Math.floor(Date.now() / 1000) + 3600);
	const headers = (fraction: string) => ({
		"anthropic-ratelimit-unified-5h-utilization": fraction,
		"anthropic-ratelimit-unified-5h-reset": reset,
		"anthropic-ratelimit-unified-5h-secret": "private-header",
		"set-cookie": "private-cookie",
		authorization: "private-authorization",
	});
	const oauthMeter = await usage.observeMeterHeaders!(oauthBinding, headers("0.2"), 200);
	const staticMeter = await usage.observeMeterHeaders!(staticBinding, headers("0.8"), 200);
	expect(oauthMeter?.binding).toEqual(oauthBinding);
	expect(oauthMeter?.report?.limits[0].amount.usedFraction).toBeCloseTo(0.2);
	expect(staticMeter?.binding).toEqual(staticBinding);
	expect(staticMeter?.report?.limits[0].amount.usedFraction).toBeCloseTo(0.8);
	expect((await storage.usage.report(provider, credential))?.limits).toEqual(rankingReport?.limits);
	expect(parseRateLimitHeaders.mock.calls.map(([received]) => received)).toEqual([
		{ "anthropic-ratelimit-unified-5h-utilization": "0.2", "anthropic-ratelimit-unified-5h-reset": reset },
		{ "anthropic-ratelimit-unified-5h-utilization": "0.8", "anthropic-ratelimit-unified-5h-reset": reset },
	]);

	const sibling = { ...oauthBinding, credentialId: staticBinding.credentialId };
	expect(await client.observeMeterHeaders(sibling, headers("0.9"), 200)).toEqual({
		binding: sibling,
		source: "headers",
		at: expect.any(Number),
	});
	store.updateAuthCredential(first.id, { ...oauth("a"), access: "rotated-bearer" });
	expect(await client.observeMeterHeaders(oauthBinding, headers("0.9"), 200)).toEqual({
		binding: oauthBinding,
		source: "headers",
		at: expect.any(Number),
	});
	const overLimit = await fetch(`${broker.url}/v1/usage/meter-headers`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ binding: staticBinding, headers: { cookie: "x".repeat(9_000) }, responseStatus: 200 }),
	});
	expect(overLimit.status).toBe(400);
	expect(await overLimit.json()).toEqual({ error: "invalid meter headers request" });
	expect(parseRateLimitHeaders).toHaveBeenCalledTimes(2);
	expect(storage.usage.history()).toEqual(rankingHistory);
});

test("ordinary usage warms exact sanitized pre-dedupe samples, with remote account-pool filtering", async () => {
	await store.saveOAuth(provider, oauth("a"));
	await store.saveOAuth(provider, oauth("b"));
	const tokens: string[] = [];
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async ({ credential }) => {
			tokens.push(credential.accessToken!);
			const account = credential.email === "a@example.test" ? "a" : "b";
			return meterReport(account === "a" ? 0.2 : 0.8);
		},
	});
	await storage.credentials.reload();
	expect(await storage.usage.reports()).toHaveLength(1);
	expect(await pollMeter(storage.usage)).toHaveLength(2);
	const legacy = await fetch(`${broker.url}/v1/usage`, { headers: { Authorization: `Bearer ${token}` } });
	expect(legacy.headers.get(METER_REPORT_SERVER_TIME_HEADER)).toBeNull();
	const ordinary = (await legacy.json()) as { generatedAt: number; reports: UsageReport[] };
	expect(ordinary).toEqual({ generatedAt: expect.any(Number), reports: expect.any(Array) });
	expect(ordinary.reports[0]).not.toHaveProperty("raw");
	expect((await fetch(`${broker.url}/v1/usage?meter=1`)).status).toBe(401);
	const { usage, snapshot } = await connect(new Map([[provider, new Set(["email:a@example.test"])]]));
	const visible = snapshot.credentials.find(entry => entry.identityKey === "email:a@example.test")!;
	const [first] = await pollMeter(usage);
	expect(first.binding.credentialId).toBe(visible.id);
	expect(first.report?.limits[0].amount.usedFraction).toBe(0.2);
	expect(first.report?.limits[0].scope).toEqual({ provider, windowId: "5h", shared: true });
	expect(first.report?.metadata).toEqual({ inactiveSharedGates: ["7d"] });
	expect(JSON.stringify(first.report)).not.toContain("private-");
	const [cached] = await pollMeter(usage);
	expect(cached.binding).toEqual(first.binding);
	expect(cached.report?.limits).toEqual(first.report?.limits);
	expect(tokens.sort()).toEqual([oauth("a").access, oauth("b").access]);
	expect(refresh).not.toHaveBeenCalled();
	expect(storage.usage.history()).toHaveLength(2);
});

test("a report read racing bearer rotation cannot meter the old result or replay it for the new bearer", async () => {
	const credential = oauth("racing");
	await store.saveOAuth(provider, credential);
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async ({ credential: pinned }) => {
			if (pinned.accessToken !== credential.access) return meterReport(0.6);
			started.resolve();
			await release.promise;
			return meterReport(0.4);
		},
	});
	const { usage } = await connect();
	const [row] = remote!.listAuthCredentials(provider);
	const oldBinding = bindMeterCredential(row)!;
	const pending = pollMeter(usage);
	await started.promise;
	try {
		await storage.credentials.upsert(provider, { ...credential, access: "new-bearer" });
		await remote!.refreshSnapshot();
	} finally {
		release.resolve();
	}
	expect(await pending).toEqual([]);
	expect(await pollMeter(usage)).toEqual([]);
	await usage.invalidate(provider);
	const [replacement] = await pollMeter(storage.usage);
	expect(replacement.binding).not.toEqual(oldBinding);
	expect(replacement.binding.credentialId).toBe(row.id);
	expect(replacement.report?.limits[0].amount.usedFraction).toBe(0.6);
	expect(refresh).not.toHaveBeenCalled();
});

test("a cached account report does not meter a same-identity replacement row", async () => {
	const credential = oauth("replaced");
	await store.saveOAuth(provider, credential);
	const fetchUsage = vi.fn(async () => meterReport(0.4));
	storage.usage.setProvider(provider, { id: provider, fetchUsage });
	await storage.credentials.reload();
	const [sample] = await pollMeter(storage.usage);
	await store.deleteAuthCredential(sample.binding.credentialId, "test replacement");
	await store.saveOAuth(provider, credential);
	await storage.credentials.reload();
	expect(store.listAuthCredentials(provider)[0].id).not.toBe(sample.binding.credentialId);
	expect(await storage.usage.reports()).toHaveLength(1);
	expect(await pollMeter(storage.usage)).toEqual([]);
	expect(fetchUsage).toHaveBeenCalledTimes(1);
});

test("a near-expiry OAuth usage read meters only the refreshed bearer generation", async () => {
	const credential = { ...oauth("refresh"), expires: Date.now() + 30_000 };
	await store.saveOAuth(provider, credential);
	refresh.mockResolvedValueOnce({ ...oauth("refresh"), access: "new-bearer" });
	const fetchUsage = vi.fn(async ({ credential }: { credential: { accessToken?: string } }) =>
		meterReport(credential.accessToken === "new-bearer" ? 0.7 : 0.1),
	);
	storage.usage.setProvider(provider, { id: provider, fetchUsage });
	await storage.credentials.reload();
	const before = bindMeterCredential(store.listAuthCredentials(provider)[0])!;
	const [sample] = await pollMeter(storage.usage);
	const after = bindMeterCredential(store.listAuthCredentials(provider)[0])!;
	expect(after.credentialId).toBe(before.credentialId);
	expect(after.fingerprint).not.toBe(before.fingerprint);
	expect(sample.binding).toEqual(after);
	expect(sample.report?.limits[0].amount.usedFraction).toBe(0.7);
	expect(refresh).toHaveBeenCalledTimes(1);
	expect(fetchUsage).toHaveBeenCalledTimes(1);
});

test.each(["ordinary", "metered", "malformed sidecar", "legacy broker"] as const)(
	"%s usage heals a real pre-reset block under the same shared IP budget",
	async mode => {
		const accounts = [oauth("a"), oauth("b")];
		for (const credential of accounts) await store.saveOAuth(provider, credential);
		const blocked = store
			.listAuthCredentials(provider)
			.find(row => row.credential.type === "oauth" && row.credential.email === accounts[0].email)!;
		const providerKey = `${provider}:oauth`;
		const resetsAt = Date.now() + 60 * 60_000;
		store.upsertCredentialBlock({
			credentialId: blocked.id,
			providerKey,
			blockScope: "",
			blockedUntilMs: resetsAt,
		});
		// The quota wall expired upstream early, but its stored deadline hasn't.
		db.prepare("UPDATE auth_credential_blocks SET updated_at = ?").run(Math.floor(Date.now() / 1000) - 601);
		store.cleanExpiredCredentialBlocks(Date.now() + 601_000);
		const requestsByIp = new Map<string, number>();
		const upstream = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, server) {
				const ip = server.requestIP(req)?.address;
				if (!ip || new URL(req.url).pathname !== "/usage") return new Response(null, { status: 400 });
				const count = (requestsByIp.get(ip) ?? 0) + 1;
				requestsByIp.set(ip, count);
				if (count > accounts.length) return new Response(null, { status: 429 });
				return Response.json({
					five_hour: { utilization: 20, resets_at: new Date(resetsAt).toISOString() },
					seven_day: { utilization: 40, resets_at: new Date(resetsAt + 60 * 60_000).toISOString() },
				});
			},
		});
		try {
			storage.usage.setProvider(provider, {
				id: provider,
				async fetchUsage({ credential }) {
					const response = await fetch(new URL("/usage", upstream.url), {
						headers: { Authorization: `Bearer ${credential.accessToken}` },
					});
					return response.ok ? parseClaudeUsagePayload(await response.json(), credential) : null;
				},
			});
			const wireUsage: string[] = [];
			client = new AuthBrokerClient({
				url: broker.url,
				token,
				fetchImpl: (async (input, init) => {
					const url = new URL(String(input));
					if (url.pathname !== "/v1/usage") return fetch(input, init);
					wireUsage.push(url.search);
					if (mode === "legacy broker") url.searchParams.delete("meter");
					const response = await fetch(url, init);
					if (mode !== "malformed sidecar" || !response.ok) return response;
					const body = await response.json();
					if (!body || typeof body !== "object" || Array.isArray(body))
						throw new Error("expected broker usage object");
					return Response.json({ ...body, meterObservations: [{ report: { raw: "not a meter" } }] });
				}) as typeof fetch,
			});
			const { usage } = await connect();
			expect(remote!.getCredentialBlock(blocked.id, providerKey, "")).toBe(resetsAt);
			expect(store.getCredentialBlock(blocked.id, providerKey, "")).toBe(resetsAt);
			let observations: MeterObservation[] = [];
			const reports = await usage.reports({
				onMeterObservations:
					mode === "ordinary"
						? undefined
						: samples => {
								observations = samples;
							},
			});
			expect(reports).toHaveLength(accounts.length);
			expect(observations).toHaveLength(mode === "metered" ? accounts.length : 0);
			// Healing can publish a new snapshot while the first reply is in flight.
			// The normal epoch retry may fetch the broker cache again, but not the provider.
			expect(new Set(wireUsage)).toEqual(new Set([mode === "ordinary" ? "" : "?meter=1"]));
			expect([...requestsByIp.values()]).toEqual([accounts.length]);
			expect(store.getCredentialBlock(blocked.id, providerKey, "")).toBeUndefined();
			await remote!.refreshSnapshot();
			expect(remote!.getCredentialBlock(blocked.id, providerKey, "")).toBeUndefined();
		} finally {
			await upstream.stop(true);
		}
	},
);

test("aborting a metered poll does not cancel its shared ordinary routing read", async () => {
	await store.saveOAuth(provider, oauth("a"));
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const fetchUsage = vi.fn(async () => {
		started.resolve();
		await release.promise;
		return meterReport(0.3);
	});
	storage.usage.setProvider(provider, { id: provider, fetchUsage });
	const { usage } = await connect();
	const controller = new AbortController();
	const onMeterObservations = vi.fn();
	const metered = usage.reports({ signal: controller.signal, onMeterObservations });
	try {
		await started.promise;
		const ordinary = usage.reports();
		controller.abort();
		await expect(metered).rejects.toThrow();
		release.resolve();
		expect(await ordinary).toHaveLength(1);
		expect(onMeterObservations).not.toHaveBeenCalled();
		expect(fetchUsage).toHaveBeenCalledTimes(1);
	} finally {
		release.resolve();
	}
});

test("a broker six minutes ahead reports gateway-time readings without refreshing cached ages or shifting absolute resets", async () => {
	await store.saveOAuth(provider, oauth("a"));
	const skew = 6 * 60_000;
	const fetchedAt = Date.now() - 4 * 60_000;
	const resetsAt = fetchedAt + 5 * 60 * 60_000;
	const fetchUsage = vi.fn(async () => meterReport(0.5, fetchedAt, resetsAt));
	storage.usage.setProvider(provider, { id: provider, fetchUsage });
	const now = () => Date.now() - skew;
	client = new AuthBrokerClient({ url: broker.url, token, now });
	const { usage } = await connect();
	const startedAt = now();
	const [observation] = await pollMeter(usage);
	const uncertainty = observation.timeUncertaintyMs!;
	expect(uncertainty).toBeGreaterThan(0);
	expect(uncertainty).toBeLessThanOrEqual(Math.ceil((now() - startedAt) / 2) + 1);
	expect(observation.at).toBeLessThanOrEqual(now());
	expect(Math.abs(observation.report!.fetchedAt - (fetchedAt - skew))).toBeLessThanOrEqual(uncertainty);
	expect(observation.report?.limits[0].window?.resetsAt).toBe(resetsAt);
	expect(await pollMeter(usage)).toEqual([observation]);
	expect(fetchUsage).toHaveBeenCalledTimes(1);
});

test("a skewed broker withholds reset deadlines that may have been derived from its clock", async () => {
	const codex = "openai-codex";
	await store.saveOAuth(codex, oauth("codex"));
	const fetchImpl = Object.assign(
		async () =>
			Response.json({
				rate_limit: {
					primary_window: { used_percent: 21, limit_window_seconds: 18_000, reset_after_seconds: 1_800 },
				},
			}),
		{
			preconnect: () => {
				throw new Error("unexpected preconnect in meter fixture");
			},
		},
	);
	storage.usage.setProvider(codex, {
		...openaiCodexUsageProvider,
		fetchUsage: params => openaiCodexUsageProvider.fetchUsage(params, { fetch: fetchImpl }),
	});
	await storage.credentials.reload();
	const [local] = await pollMeter(storage.usage);
	expect(local.report?.limits[0].window?.resetsAt).toBeGreaterThan(Date.now());
	client = new AuthBrokerClient({ url: broker.url, token, now: () => Date.now() - 6 * 60_000 });
	const { usage } = await connect();
	const [remoteObservation] = await pollMeter(usage);
	expect(remoteObservation.report?.limits[0].amount.usedFraction).toBeCloseTo(0.21);
	expect(remoteObservation.report?.limits[0].window?.resetsAt).toBeUndefined();
});

test("inverted broker header posts keep the later upstream reading, even with a faster gateway clock", async () => {
	await store.saveOAuth(provider, oauth("a"));
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async () => null,
		parseRateLimitHeaders: parseClaudeRateLimitHeaders,
	});
	const now = () => Date.now() + 6 * 60_000;
	const olderAt = now() - 200;
	const newerAt = olderAt + 100;
	const releaseOlder = Promise.withResolvers<void>();
	client = new AuthBrokerClient({
		url: broker.url,
		token,
		now,
		fetchImpl: (async (input, init) => {
			if (new Headers(init?.headers).get(METER_HEADERS_CAPTURE_TIME_HEADER) === String(olderAt)) {
				await releaseOlder.promise;
			}
			return fetch(input, init);
		}) as typeof fetch,
	});
	const { usage } = await connect();
	const binding = bindMeterCredential(remote!.listAuthCredentials(provider)[0])!;
	const headers = (fraction: string) => ({ "anthropic-ratelimit-unified-5h-utilization": fraction });
	const meter = new AuthGatewayDrainMeter({ now, sample: async () => [] });
	const olderPending = usage.observeMeterHeaders!(binding, headers("0.21"), 200, olderAt);
	const newer = await usage.observeMeterHeaders!(binding, headers("0.73"), 200, newerAt).finally(releaseOlder.resolve);
	const older = await olderPending;
	expect(newer?.at).toBe(newerAt);
	expect(newer?.report?.fetchedAt).toBe(newerAt);
	expect(older?.at).toBe(olderAt);
	expect(older?.report?.fetchedAt).toBe(olderAt);
	meter.observe(newer!);
	meter.observe(older!);
	const tied = await usage.observeMeterHeaders!(binding, headers("0.12"), 200, newerAt);
	meter.observe(tied!);
	const [window] = meter.report().accounts[0].windows;
	expect(window.readingAt).toBe(newerAt);
	expect(window.usedPct).toBeCloseTo(73);
});

test("legacy brokers cannot supply exact header timing or bounded report timing by accident", async () => {
	await store.saveOAuth(provider, oauth("a"));
	storage.usage.setProvider(provider, {
		id: provider,
		fetchUsage: async () => meterReport(0.2),
		parseRateLimitHeaders: parseClaudeRateLimitHeaders,
	});
	client = new AuthBrokerClient({
		url: broker.url,
		token,
		fetchImpl: (async (input, init) => {
			const headers = new Headers(init?.headers);
			headers.delete(METER_HEADERS_CAPTURE_TIME_HEADER);
			const response = await fetch(input, { ...init, headers });
			const responseHeaders = new Headers(response.headers);
			responseHeaders.delete(METER_REPORT_SERVER_TIME_HEADER);
			return new Response(response.body, { status: response.status, headers: responseHeaders });
		}) as typeof fetch,
	});
	const { usage } = await connect();
	const binding = bindMeterCredential(remote!.listAuthCredentials(provider)[0])!;
	const [observation] = await pollMeter(usage);
	expect(observation.timeUncertaintyMs).toBe(Infinity);
	expect(
		await usage.observeMeterHeaders!(binding, { "anthropic-ratelimit-unified-5h-utilization": "0.3" }, 200),
	).toBeUndefined();
});
