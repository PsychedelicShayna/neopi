import { expect, spyOn, test } from "bun:test";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage, type AuthAccountPolicies } from "@oh-my-pi/pi-ai/auth-storage";
import {
	AUTH_GATEWAY_SELECTION_PATH,
	type AuthGatewaySelection,
	type AuthGatewaySelectionReceipt,
	type AuthGatewaySelectionPolicy,
	hashAuthGatewayToken,
	previewGatewaySelection,
	resolveGatewayApiKey,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import type { Provider } from "@oh-my-pi/pi-ai/types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const owner = "fixture-owner";
const member = "fixture-member";
const other = "fixture-other";
const HOUR = 3_600_000;
const accounts = ["one", "two", "three"];
const codex = buildModel({
	id: "gpt-5.4",
	name: "fixture Codex",
	provider: "openai-codex",
	api: "openai-codex-responses",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	maxTokens: 64,
	contextWindow: 128_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const fable = buildModel({
	id: "claude-fable-5",
	name: "fixture Fable",
	provider: "anthropic",
	api: "anthropic-messages",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	maxTokens: 64,
	contextWindow: 128_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function window(provider: Provider, id: string, usedFraction: number, resetsAt?: number, tier?: string): UsageLimit {
	return {
		id,
		label: id,
		amount: { unit: "percent", usedFraction },
		scope: { provider, windowId: "7d", tier, shared: tier === undefined },
		window: { id: "7d", label: "weekly", durationMs: 7 * 24 * HOUR, resetsAt },
		status: usedFraction === 1 ? "exhausted" : "ok",
	};
}

function codexReport(at: number, used: number, resetAt?: number): UsageReport {
	return {
		provider: codex.provider,
		fetchedAt: at,
		metadata: { planType: "pro" },
		limits: [window(codex.provider, "openai-codex:secondary", used, resetAt)],
	};
}

async function pool(
	provider: Provider,
	reports: Map<string, UsageReport>,
	policies: AuthAccountPolicies = [],
	gatewayCapacityPolicies?: AuthAccountPolicies,
) {
	const storage = await AuthStorage.create(":memory:", {
		accountPolicies: policies,
		gatewayCapacityPolicies,
		usageProviderResolver: () => ({
			id: provider,
			fetchUsage: async ({ credential }) => reports.get(credential.accountId ?? "") ?? null,
		}),
	});
	await storage.credentials.set(
		provider,
		accounts.map(accountId => ({
			type: "oauth",
			accountId,
			email: `${accountId}@fixture.invalid`,
			access: `sk-ant-oat01-fixture-${accountId}`,
			refresh: `fixture-refresh-${accountId}`,
			expires: Date.now() + HOUR,
		})),
	);
	const ids = new Map(
		storage.credentials
			.list(provider)
			.flatMap(row => (row.credential.type === "oauth" ? [[row.credential.accountId, row.id]] : [])),
	);
	return { storage, ids };
}

function capacities(provider: string, classes: number[]): AuthAccountPolicies {
	return classes.map((capacityClass, index) => ({ provider, account: { accountId: accounts[index] }, capacityClass }));
}

function messagesStream(): Response {
	const frames = [
		{
			type: "message_start",
			message: {
				id: "msg_fixture",
				type: "message",
				role: "assistant",
				model: fable.id,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 5, output_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

async function postFable(url: string, token: string, pin?: number): Promise<string> {
	const response = await fetch(`${url}/v1/messages`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			...(pin === undefined ? {} : { "X-Neopi-Credential-Id": String(pin) }),
		},
		body: JSON.stringify({ model: fable.id, max_tokens: 32, messages: [{ role: "user", content: "fixture" }] }),
	});
	expect(response.status).toBe(200);
	await response.text();
	return response.headers.get("x-request-id")!;
}

test("capacity wins only among eligible accounts; member receipts hide other accounts and their meters", async () => {
	const at = Date.now();
	const reports = new Map(
		accounts.map(account => [
			account,
			{
				provider: fable.provider,
				fetchedAt: at,
				limits: [
					window(fable.provider, "anthropic:7d", 0.22, at + (account === "one" ? 1 : 40) * HOUR),
					window(fable.provider, "anthropic:7d:fable", account === "three" ? 1 : 0.2, at + 40 * HOUR, "fable"),
				],
			},
		]),
	);
	const { storage, ids } = await pool(
		fable.provider,
		reports,
		[{ provider: fable.provider, account: { accountId: "two" }, priority: 10 }],
		capacities(fable.provider, [1, 5, 20]),
	);
	const sent: (string | null)[] = [];
	const server = startAuthGateway({
		bind: "127.0.0.1:0",
		storage,
		selection: {},
		bearerTokens: [owner],
		version: "test",
		clients: [
			{ name: "member", tokenSha256: hashAuthGatewayToken(member) },
			{ name: "other", tokenSha256: hashAuthGatewayToken(other) },
		],
		resolveModel: id => (id === fable.id ? fable : undefined),
		listModels: () => [fable],
		fetch: async (input, init) => {
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			sent.push(headers.get("authorization"));
			return messagesStream();
		},
	});
	const selection = (query: string, key: string) =>
		fetch(`${server.url}${AUTH_GATEWAY_SELECTION_PATH}?${query}`, {
			headers: { Authorization: `Bearer ${key}` },
		});
	try {
		const previewResponse = await selection(`model=${fable.id}`, owner);
		expect(previewResponse.status).toBe(200);
		const decision = (await previewResponse.json()) as AuthGatewaySelection;
		expect(decision.selected).toMatchObject({ credentialId: ids.get("two"), capacityClass: 5 });
		expect(decision.reason).toBe("capacity_class");
		expect(decision.blocked).toEqual([
			expect.objectContaining({
				credentialId: ids.get("three"),
				block: "quota_exhausted",
				windows: expect.arrayContaining([
					expect.objectContaining({
						id: "anthropic:7d:fable",
						coupledTo: "anthropic:7d",
						headroom: 0,
					}),
				]),
			}),
		]);
		expect(sent).toEqual([]);
		const id = await postFable(server.url, member);
		expect(sent).toEqual(["Bearer sk-ant-oat01-fixture-two"]);
		const query = `requestId=${id}`;
		const ownerReceipt = await selection(query, owner);
		expect(ownerReceipt.headers.get("Cache-Control")).toBe("no-store");
		expect(await ownerReceipt.json()).toMatchObject({
			requestId: id,
			attempts: [{ selection: { selected: decision.selected, reason: decision.reason } }],
			outcome: "succeeded",
		});
		const memberReceipt = await selection(query, member);
		expect(memberReceipt.status).toBe(200);
		const memberBytes = await memberReceipt.text();
		expect(JSON.parse(memberBytes)).toEqual({
			model: `${fable.provider}/${fable.id}`,
			capacityClass: 5,
			outcome: "succeeded",
			reason: "Request routed to an account",
		});
		expect((await selection(query, other)).status).toBe(404);
		expect((await selection(`model=${fable.id}`, member)).status).toBe(403);
		const userPeer = storage.credentials.list(fable.provider).find(row => row.id === ids.get("one"));
		expect(await storage.credentials.removeById(fable.provider, ids.get("one")!)).toBe(true);
		expect(await storage.credentials.removeById(fable.provider, ids.get("three")!)).toBe(true);
		const soloId = await postFable(server.url, member);
		expect(await (await selection(`requestId=${soloId}`, member)).text()).toBe(memberBytes);
		const solo = (await (await selection(`requestId=${soloId}`, owner)).json()) as AuthGatewaySelectionReceipt;
		expect(solo.attempts[0]?.selection?.reason).toBe("only_eligible");
		if (userPeer?.credential.type !== "oauth") throw new Error("missing OAuth fixture");
		await storage.credentials.upsert(fable.provider, userPeer.credential);
		reports.set("one", {
			provider: fable.provider,
			fetchedAt: at,
			limits: [window(fable.provider, "anthropic:7d", 0.8, at + HOUR)],
		});
		await storage.usage.invalidate(fable.provider);
		const withNewPeer = await postFable(server.url, member);
		expect(await (await selection(`requestId=${withNewPeer}`, member)).text()).toBe(memberBytes);
		const pinnedId = await postFable(server.url, owner, ids.get("two"));
		expect(await (await selection(`requestId=${pinnedId}`, owner)).json()).toMatchObject({
			requestId: pinnedId,
			attempts: [
				{
					selection: {
						reason: "pinned",
						selected: { credentialId: ids.get("two"), capacityClass: 5, capacitySource: "operator" },
					},
				},
			],
		});

		// Unknown, lower-ranked peers push only the owner's decision over its size limit.
		await storage.credentials.set(fable.provider, [
			...storage.credentials.list(fable.provider).map(row => row.credential),
			...Array.from({ length: 384 }, (_, index) => ({
				type: "oauth" as const,
				accountId: `peer-${index}`,
				access: `sk-ant-oat01-fixture-peer-${index}`,
				refresh: `fixture-refresh-peer-${index}`,
				expires: Date.now() + HOUR,
			})),
		]);
		const preview = await selection(`model=${fable.id}`, owner);
		expect(preview.status).toBe(200);
		expect(Buffer.byteLength(await preview.text())).toBeGreaterThan(32 * 1024);
		const crowdedId = await postFable(server.url, member);
		expect(sent.at(-1)).toBe("Bearer sk-ant-oat01-fixture-two");
		const crowdedOwner = await selection(`requestId=${crowdedId}`, owner);
		expect(crowdedOwner.status).toBe(200);
		expect(await crowdedOwner.json()).toMatchObject({
			attempts: [{ number: 1, selection: null, detailOmitted: true }],
		});
		const crowdedMember = await selection(`requestId=${crowdedId}`, member);
		expect(crowdedMember.status).toBe(memberReceipt.status);
		expect(await crowdedMember.text()).toBe(memberBytes);
	} finally {
		await server.close();
		storage.close();
	}
});

test("equal plans use observed reset urgency; stale, clockless and missing quota cannot impersonate a deadline", async () => {
	const at = Date.now();
	const reports = new Map([
		["one", codexReport(at, 0.1, at + 72 * HOUR)],
		["two", codexReport(at, 0.78, at + HOUR)],
		["three", codexReport(at - HOUR, 0.01, at + 90_000)],
	]);
	const { storage, ids } = await pool(codex.provider, reports, capacities(codex.provider, [2, 2, 2]));
	const opts = {
		storage,
		selection: {},
		drain: {
			record() {},
			observe() {},
			forecastFor: ({ credentialId }: { credentialId: number }) => ({
				observedAt: at,
				forecast: {
					state: "estimated" as const,
					ratePctPerHour: credentialId === ids.get("one") ? 99 : 1,
					resetAt: at + HOUR,
					usedPctBeforeReset: credentialId === ids.get("one") ? { low: 99, high: 100 } : { low: 5, high: 10 },
					models: [],
				},
			}),
		},
	};
	const signal = new AbortController().signal;
	try {
		let preview = await previewGatewaySelection(opts, codex, signal);
		expect(preview.selected?.credentialId).toBe(ids.get("two"));
		expect(preview.reason).toBe("reset_urgency");
		expect(preview.forecasts).toContainEqual(
			expect.objectContaining({
				credentialId: ids.get("one"),
				forecast: expect.objectContaining({ state: "estimated", ratePctPerHour: 99 }),
			}),
		);
		expect(preview.forecasts).toContainEqual(
			expect.objectContaining({
				credentialId: ids.get("two"),
				forecast: expect.objectContaining({ state: "estimated", ratePctPerHour: 1 }),
			}),
		);
		expect(preview.eligible[2]).toMatchObject({
			credentialId: ids.get("three"),
			quota: "stale",
			windows: [{ clock: "stale" }],
		});
		reports.set("three", { ...codexReport(at, 0.01, at + 90_000), metadata: { accountId: "two" } });
		reports.set("two", codexReport(at, 0.01));
		await storage.usage.invalidate(codex.provider);
		preview = await previewGatewaySelection(opts, codex, signal);
		expect(preview.selected?.credentialId).toBe(ids.get("one"));
		expect(preview.eligible[1]).toMatchObject({ credentialId: ids.get("two"), windows: [{ clock: "missing" }] });
		expect(preview.eligible[2]).toMatchObject({ credentialId: ids.get("three"), quota: "missing", observedAt: null });
	} finally {
		storage.close();
	}
});

test("cache-sensitive Codex retains thread affinity on a ranking tie, not another thread's preference", async () => {
	const at = Date.now();
	const equal = codexReport(at, 0.4, at + HOUR);
	const reports = new Map([
		["one", codexReport(at, 0.4, at + 72 * HOUR)],
		["two", equal],
		["three", equal],
	]);
	const { storage, ids } = await pool(codex.provider, reports, capacities(codex.provider, [2, 2, 2]));
	const opts = { storage, selection: {} };
	const signal = new AbortController().signal;
	try {
		expect(await resolveGatewayApiKey(opts, codex, "thread-a", signal, "fixture")).toMatchObject({
			credentialId: ids.get("two"),
		});
		reports.set("one", equal);
		await storage.usage.invalidate(codex.provider);
		expect(await resolveGatewayApiKey(opts, codex, "thread-b", signal, "fixture")).toMatchObject({
			credentialId: ids.get("one"),
		});
		expect(await resolveGatewayApiKey(opts, codex, "thread-a", signal, "fixture")).toMatchObject({
			credentialId: ids.get("two"),
		});
	} finally {
		storage.close();
	}
});

test("unconfigured native pools keep their urgency ordering even when a sibling has a larger gateway tier", async () => {
	const at = Date.now();
	const reports = new Map(
		accounts.map((account, index) => [
			account,
			{
				provider: fable.provider,
				fetchedAt: at,
				metadata: { profileCapacityClass: index === 0 ? 5 : 20 },
				limits: [window(fable.provider, "anthropic:7d", 0.3, at + (index === 0 ? 1 : 60) * HOUR)],
			},
		]),
	);
	const { storage, ids } = await pool(fable.provider, reports);
	try {
		expect(
			await storage.keys.getWithCredential(fable.provider, "native-thread", { modelId: fable.id }),
		).toMatchObject({ credentialId: ids.get("one") });
		expect(
			await previewGatewaySelection({ storage, selection: {} }, fable, new AbortController().signal),
		).toMatchObject({ selected: null, reason: "native_policy" });
	} finally {
		storage.close();
	}
});

test.each(["layered", "nightly", "unconfigured"])(
	"records actual retry sends or preserves nightly transport order (%s)",
	async mode => {
		const at = Date.now();
		const reports = new Map(
			accounts.map(account => [
				account,
				{
					provider: fable.provider,
					fetchedAt: at,
					limits: [window(fable.provider, "anthropic:7d", 0.4, at + HOUR)],
				},
			]),
		);
		const { storage, ids } = await pool(
			fable.provider,
			reports,
			accounts.map((accountId, index) => ({
				provider: fable.provider,
				account: { accountId },
				priority: [10, 100, 1][index],
			})),
			mode === "layered" ? capacities(fable.provider, [2, 5, 1]) : [],
		);
		const plan: AuthGatewaySelectionPolicy | undefined =
			mode === "nightly"
				? undefined
				: mode === "unconfigured"
					? {}
					: {
							planReset: (_model, row) =>
								row.id === ids.get("two")
									? {
											offerFingerprint: "mock-offer",
											expiresAt: at + 60_000,
											naturalResetAt: at + HOUR,
											window: "weekly",
										}
									: undefined,
							redeemReset: async () => "redeemed",
						};
		const sent: (string | null)[] = [];
		const server = startAuthGateway({
			bind: "127.0.0.1:0",
			storage,
			selection: plan,
			bearerTokens: [owner],
			version: "test",
			resolveModel: () => fable,
			listModels: () => [fable],
			fetch: async (input, init) => {
				const bearer = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get(
					"authorization",
				);
				sent.push(bearer);
				if (bearer === "Bearer sk-ant-oat01-fixture-two") {
					return Response.json(
						{
							type: "error",
							error: {
								type: "rate_limit_error",
								message:
									"This request would exceed your account's monthly spend limit. Please try again later.",
							},
						},
						{ status: 429, headers: { "retry-after-ms": "100" } },
					);
				}
				return messagesStream();
			},
		});
		try {
			const requestId = await postFable(server.url, owner);
			expect(sent).toEqual(["Bearer sk-ant-oat01-fixture-two", "Bearer sk-ant-oat01-fixture-one"]);
			if (mode === "nightly") return;
			const response = await fetch(`${server.url}${AUTH_GATEWAY_SELECTION_PATH}?requestId=${requestId}`, {
				headers: { Authorization: `Bearer ${owner}` },
			});
			expect(response.status).toBe(200);
			const receipt = (await response.json()) as AuthGatewaySelectionReceipt;
			expect(receipt.attempts.map(attempt => attempt.selection?.selected?.credentialId)).toEqual(
				sent.map(value => ids.get(value?.split("-").at(-1) ?? "")),
			);
			expect(receipt.outcome).toBe("succeeded");
			if (mode === "layered") {
				expect(receipt.resetAttempt).toEqual({ credentialId: ids.get("two")!, outcome: "redeemed" });
				expect(receipt.attempts[0]?.selection?.reason).toBe("reset_redeemed");
				expect(JSON.stringify(receipt)).not.toContain("mock-offer");
			} else {
				expect(receipt.attempts.map(attempt => attempt.selection?.reason)).toEqual([
					"native_policy",
					"native_policy",
				]);
			}
		} finally {
			await server.close();
			storage.close();
		}
	},
);

test("failed broker refresh within the age limit cannot carry a last-good clock or Claude plan into ordering", async () => {
	const at = Date.now();
	let now = at;
	const report = (account: string, tier: number, reset: number, fetchedAt = now): UsageReport => ({
		provider: fable.provider,
		fetchedAt,
		metadata: { accountId: account, profileCapacityClass: tier },
		limits: [window(fable.provider, "anthropic:7d", 0.1, reset)],
	});
	const reports = new Map([
		["one", report("one", 20, at + 8 * 60_000)],
		["two", report("two", 5, at + 24 * HOUR)],
		["three", report("three", 5, at + 24 * HOUR)],
	]);
	const { storage: authority, ids } = await pool(fable.provider, reports);
	const broker = startAuthBroker({
		storage: authority,
		bind: "127.0.0.1:0",
		bearerTokens: ["fixture-broker"],
		disableRefresher: true,
	});
	let gateway: AuthStorage | undefined;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	try {
		const client = new AuthBrokerClient({ url: broker.url, token: "fixture-broker" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("broker snapshot unavailable");
		gateway = new AuthStorage(
			new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot, streamSnapshots: false }),
			{
				gatewayCapacityPolicies: [{ provider: fable.provider, account: { accountId: "three" }, capacityClass: 1 }],
			},
		);
		await gateway.credentials.reload();
		const opts = { storage: gateway, selection: {} };
		const signal = new AbortController().signal;
		expect((await previewGatewaySelection(opts, fable, signal)).selected?.credentialId).toBe(ids.get("one"));
		now += 7 * 60_000; // past even a fully jittered five-minute TTL but still under ten minutes
		reports.delete("one");
		reports.set("two", report("two", 5, at + 24 * HOUR));
		reports.set("three", report("three", 5, at + 24 * HOUR));
		const decision = await previewGatewaySelection(opts, fable, signal);
		expect(decision.selected?.credentialId).toBe(ids.get("two"));
		expect(decision.eligible.find(candidate => candidate.credentialId === ids.get("one"))).toMatchObject({
			quota: "stale",
			observedAt: at,
			capacityClass: null,
			windows: [{ clock: "stale", resetAt: at + 8 * 60_000 }],
		});
	} finally {
		clock.mockRestore();
		gateway?.close();
		await broker.close();
		authority.close();
	}
});

test.each([false, true])("after spending, keep the redeemed seat if permitted (blocked=%s)", async blocked => {
	const at = Date.now();
	const reports = new Map([
		["one", codexReport(at, 0.3, at + HOUR)],
		["two", codexReport(at, 0.3, at + HOUR)],
		["three", codexReport(at, 0.3, at + HOUR)],
	]);
	const { storage, ids } = await pool(codex.provider, reports, capacities(codex.provider, [3, 3, 3]));
	const spent: number[] = [];
	const selection: AuthGatewaySelectionPolicy = {
		planReset: (_model, row) => {
			if (spent.includes(row.id) || row.id === ids.get("three")) return undefined;
			return {
				offerFingerprint: `offer-for-${row.id}`,
				expiresAt: at + (row.id === ids.get("one") ? 60_000 : 120_000),
				naturalResetAt: at + HOUR,
				window: "weekly",
			};
		},
		redeemReset: async (_model, row) => {
			spent.push(row.id);
			reports.set("one", codexReport(at, blocked ? 1 : 0.1, at + 50 * HOUR));
			reports.set("three", codexReport(at, 0.3, at + 90_000));
			await storage.usage.invalidate(codex.provider);
			return "redeemed";
		},
	};
	try {
		expect(
			await resolveGatewayApiKey({ storage, selection }, codex, "thread", new AbortController().signal, "fixture"),
		).toMatchObject({ credentialId: ids.get(blocked ? "three" : "one") });
		expect(spent).toEqual([ids.get("one")!]);
	} finally {
		storage.close();
	}
});

test("unconfigured proxy pools run the same priority, warm-pinning, reserve, reclaim and quota policy as nightly", async () => {
	const at = Date.now();
	const quota = (weeklyUsed: number, weeklyHours: number, primaryUsed: number, overage = false): UsageReport => {
		const report = codexReport(at, weeklyUsed, at + weeklyHours * HOUR);
		if (overage) report.limits[0]!.status = "ok"; // renewable allowance spent; paid overage remains usable
		const primary = window(codex.provider, "openai-codex:primary", primaryUsed, at + HOUR);
		primary.scope.windowId = "5h";
		primary.window = { id: "5h", label: "5h", durationMs: 5 * HOUR, resetsAt: at + HOUR };
		report.limits.push(primary);
		return report;
	};
	const reports = new Map([
		["one", quota(0.35, 60, 0.2)],
		["two", quota(0.2, 1, 0.2)],
		["three", quota(0.3, 70, 0.2)],
	]);
	const policies: AuthAccountPolicies = [
		{ provider: codex.provider, account: { accountId: "one" }, priority: 100, reservePct: 20, reclaimAbovePct: 55 },
		{ provider: codex.provider, account: { accountId: "two" }, priority: 10, reservePct: 10 },
	];
	const native = await pool(codex.provider, reports, policies);
	const proxy = await pool(codex.provider, reports, policies, []);
	const signal = new AbortController().signal;
	const expectPair = async (thread: string, expected: string) => {
		const nightly = await resolveGatewayApiKey({ storage: native.storage }, codex, thread, signal, "test");
		const shipped = await resolveGatewayApiKey(
			{ storage: proxy.storage, selection: {} },
			codex,
			thread,
			signal,
			"test",
		);
		expect(shipped).toEqual(nightly);
		expect(shipped).toMatchObject({ apiKey: `sk-ant-oat01-fixture-${expected}` });
	};
	const update = async (account: string, report: UsageReport) => {
		reports.set(account, report);
		await Promise.all([
			native.storage.usage.invalidate(codex.provider),
			proxy.storage.usage.invalidate(codex.provider),
		]);
	};
	try {
		await expectPair("same-thread", "one"); // declared priority ahead of urgency
		await update("one", quota(0.88, 60, 0.2));
		await expectPair("same-thread", "two"); // reserve evicts the warm pin
		await update("one", quota(0.5, 60, 0.2));
		await expectPair("same-thread", "two"); // outside reserve, but too soon to reclaim
		await update("one", quota(0.35, 60, 0.2));
		await expectPair("same-thread", "one");
		for (const { storage } of [native, proxy]) {
			storage.setAccountPolicies({
				accountPolicies: policies.map(({ provider, account, priority }) => ({ provider, account, priority })),
				defaultReservePct: 0,
			});
		}
		await update("one", quota(0.3, 60, 0.87));
		await expectPair("hot-window", "two");
		await update("one", quota(0.3, 60, 0.2));
		await update("two", quota(0.2, 1, 0));
		await expectPair("empty-primary-boost", "two");
		await update("one", quota(1, 60, 0.2, true));
		await update("two", quota(0.2, 1, 0.2));
		await expectPair("overage", "two");
	} finally {
		native.storage.close();
		proxy.storage.close();
	}
});
