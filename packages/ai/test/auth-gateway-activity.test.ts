import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthGatewayActivity,
	type AuthGatewayClient,
	type AuthGatewayOutcome,
	type AuthGatewayServerHandle,
	AuthGatewaySpendFileStore,
	AuthGatewaySpendLedger,
	type AuthGatewaySpendStatus,
	hashAuthGatewayToken,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const owner = "fixture-proxy-owner-bearer";
const alice = "fixture-proxy-alice-bearer";
const bob = "fixture-proxy-bob-bearer";
const rotated = "fixture-proxy-alice-rotated";
const upstreamSecret = "fixture-secret-in-upstream-error";
const promptSecret = "fixture-secret-in-prompt";
const rates = { input: 1_000, output: 1_000, cacheRead: 0, cacheWrite: 0 };
const noRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function fixtureModel(id: string, cost: typeof rates, pricingStatus?: "free") {
	return buildModel({
		id,
		name: id,
		provider: "openrouter",
		api: "openai-completions",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		maxTokens: 4_096,
		contextWindow: 32_768,
		cost,
		pricingStatus,
	});
}

const priced = fixtureModel("fixture-priced", rates);
const unknown = fixtureModel("fixture-unknown", noRates);
const free = fixtureModel("fixture-free", noRates, "free");
const models = [priced, unknown, free];
const modelId = (model: Model): string => `${model.provider}/${model.id}`;
const aliceKey = {
	name: "alice",
	tokenSha256: hashAuthGatewayToken(alice),
	models: models.map(modelId),
	spend: { period: "day", limitUsd: 1, inputLimitUsd: 1, outputLimitUsd: 1 },
} satisfies AuthGatewayClient;
const bobKey = { name: "bob", tokenSha256: hashAuthGatewayToken(bob), models: [modelId(unknown)] };

function frames({
	text = "fixture answer",
	input = 30,
	output = 10,
	billedUsd,
	terminal = true,
}: { text?: string; input?: number; output?: number; billedUsd?: number; terminal?: boolean } = {}): string {
	const chunk = {
		id: "chatcmpl-proxy-activity",
		object: "chat.completion.chunk",
		created: 1,
		model: priced.id,
		choices: [{ index: 0, delta: { content: text }, finish_reason: terminal ? "stop" : null }],
		usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, cost: billedUsd },
	};
	return `data: ${JSON.stringify(chunk)}\n\n${terminal ? "data: [DONE]\n\n" : ""}`;
}

function chatStream(text: string | ReadableStream<Uint8Array>): Response {
	return new Response(text, { headers: { "Content-Type": "text/event-stream" } });
}

interface ChatOptions {
	stream?: boolean;
	signal?: AbortSignal;
	installId?: string;
}

interface Gateway {
	get(route: string, token?: string, extras?: Record<string, string>): Promise<Response>;
	chat(token: string, model: string, opts?: ChatOptions): Promise<Response>;
	gateway: AuthGatewayServerHandle;
	close(): Promise<void>;
}

async function boot(
	fetch: FetchImpl,
	config: {
		clients?: readonly AuthGatewayClient[];
		activity?: AuthGatewayActivity;
		spendLedger?: AuthGatewaySpendLedger;
	} = {},
): Promise<Gateway> {
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
	});
	await storage.credentials.set("openrouter", [{ type: "api_key", key: "fixture-upstream-key" }]);
	const gateway = startAuthGateway({
		storage,
		bind: "127.0.0.1:0",
		bearerTokens: [owner],
		clients: config.clients ?? [aliceKey, bobKey],
		version: "test",
		fetch,
		listModels: () => models,
		resolveModel: (id, options) =>
			models.find(model => [model.id, modelId(model)].includes(id) && (options?.accepts?.(model) ?? true)),
		activity: config.activity,
		spendLedger: config.spendLedger,
	});
	const get = (route: string, token?: string, extras?: Record<string, string>) =>
		globalThis.fetch(`${gateway.url}${route}`, {
			headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extras },
		});
	return {
		get,
		gateway,
		async close() {
			await gateway.close();
			storage.close();
		},
		chat(token: string, model: string, opts: ChatOptions = {}) {
			return globalThis.fetch(`${gateway.url}/v1/chat/completions`, {
				method: "POST",
				signal: opts.signal,
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					...(opts.installId ? { "x-omp-install-id": opts.installId } : {}),
				},
				body: JSON.stringify({
					model,
					stream: opts.stream ?? false,
					messages: [{ role: "user", content: promptSecret }],
				}),
			});
		},
	};
}

interface MeView {
	modelGrants: string[];
	models: { id: string; priceDisposition: string }[];
	spend: {
		caps: { side: string; limitUsd: number; spentUsd: number }[];
		windows: AuthGatewaySpendStatus["windows"];
	};
	activity: AuthGatewayOutcome[];
}

async function me(get: Gateway["get"], token: string): Promise<MeView> {
	const response = await get("/v1/me", token);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	return (await response.json()) as MeView;
}

async function ownerActivity(get: Gateway["get"], query?: Record<string, string>) {
	const response = await get(`/admin/api/activity?${new URLSearchParams(query)}`, owner);
	expect(response.status).toBe(200);
	const body = (await response.json()) as { activity: (AuthGatewayOutcome & { key: string | null })[] };
	return body.activity;
}

test("member usage is bearer-bound; owner filters use verified keys and the resolved upstream model", async () => {
	let calls = 0;
	const h = await boot(async () => {
		calls++;
		return chatStream(frames({ billedUsd: calls === 1 ? 0.08 : undefined }));
	});
	try {
		const paid = await h.chat(alice, priced.id, { installId: "alice-install" });
		expect(paid.status).toBe(200);
		expect(paid.headers.get("x-neopi-price-disposition")).toBe("priced");
		const paidId = paid.headers.get("x-request-id")!;
		await paid.text();
		const unlisted = await h.chat(bob, modelId(unknown), { installId: "alice-install" });
		expect(unlisted.status).toBe(200);
		expect(unlisted.headers.get("x-neopi-price-disposition")).toBe("unknown");
		expect(unlisted.headers.has("x-litellm-response-cost")).toBe(false);
		await unlisted.text();
		const denied = await h.chat(alice, modelId(unknown));
		expect(denied.status).toBe(403);
		await denied.text();
		const freeResponse = await h.chat(alice, modelId(free));
		expect(freeResponse.status).toBe(200);
		expect(freeResponse.headers.get("x-neopi-price-disposition")).toBe("free");
		await freeResponse.text();
		expect(calls).toBe(3);

		const [a, b] = await Promise.all([me(h.get, alice), me(h.get, bob)]);
		expect(a.modelGrants).toEqual(models.map(modelId));
		expect(a.models).toEqual([
			{ id: modelId(priced), priceDisposition: "priced" },
			{ id: modelId(unknown), priceDisposition: "unknown" },
			{ id: modelId(free), priceDisposition: "free" },
		]);
		expect(a.spend.windows.day).toMatchObject({ estimatedInputUsd: 0.03, estimatedOutputUsd: 0.01, billedUsd: 0.08 });
		expect(a.spend.caps.map(c => c.side)).toEqual(["total", "input", "output"]);
		expect(a.spend.caps[0].spentUsd).toBe(0.08);
		expect(a.spend.caps[1].spentUsd).toBeCloseTo(0.06);
		expect(a.spend.caps[2].spentUsd).toBeCloseTo(0.02);
		expect(a.activity).toHaveLength(3);
		expect(a.activity[1]).toMatchObject({
			status: "refused",
			attempts: 0,
			reason: { code: "price_unknown" },
			estimatedUsd: null,
		});
		expect(a.activity[2]).toMatchObject({
			requestId: paidId,
			model: modelId(priced),
			provider: "openrouter",
			status: "succeeded",
			attempts: 1,
			tokens: { input: 30, output: 10 },
			estimatedUsd: 0.04,
			billedUsd: 0.08,
		});
		expect(b.modelGrants).toEqual([modelId(unknown)]);
		expect(b.spend.caps).toEqual([]);
		expect(b.activity).toHaveLength(1);
		expect(b.activity[0]).toMatchObject({
			model: modelId(unknown),
			status: "succeeded",
			priceDisposition: "unknown",
			priceReason: expect.any(String),
			estimatedUsd: null,
			billedUsd: null,
			attempts: 1,
		});
		expect(JSON.stringify(b)).not.toContain(paidId);
		expect(JSON.stringify(b)).not.toContain("alice");

		expect(
			(await h.get(`/v1/me?key=alice&requestId=${paidId}`, bob, { "x-omp-install-id": "alice-install" })).status,
		).toBe(200);
		expect((await h.get("/v1/me", owner)).status).toBe(403);
		expect((await h.get("/v1/me")).status).toBe(401);
		expect((await h.get(`/admin/api/activity?requestId=${paidId}`, bob)).status).toBe(403);
		expect((await h.get("/admin/api/activity")).status).toBe(401);
		expect(await ownerActivity(h.get, { requestId: paidId })).toMatchObject([{ requestId: paidId, key: "alice" }]);
		expect(await ownerActivity(h.get, { model: modelId(unknown) })).toHaveLength(2);
		expect(await ownerActivity(h.get, { key: "bob" })).toMatchObject([
			{ key: "bob", requestId: b.activity[0].requestId },
		]);
		expect(await ownerActivity(h.get, { key: "bob", requestId: paidId })).toEqual([]);
	} finally {
		await h.close();
	}
});

test("concurrent admission reserves headroom without reporting spend or a fictional second attempt", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const h = await boot(
		async () => {
			entered.resolve();
			await release.promise;
			return chatStream(frames());
		},
		{ clients: [{ ...aliceKey, spend: { period: "day", outputLimitUsd: 0.01 } }] },
	);
	const first = h.chat(alice, modelId(priced));
	try {
		await entered.promise;
		const denied = await h.chat(alice, modelId(priced));
		expect(denied.status).toBe(429);
		const before = await me(h.get, alice);
		expect(before.spend.caps[0].spentUsd).toBe(0);
		expect(before.activity).toMatchObject([
			{ status: "refused", httpStatus: 429, attempts: 0, tokens: null, reason: { code: "spend_cap" } },
		]);
		release.resolve();
		expect((await first).status).toBe(200);
		const after = await me(h.get, alice);
		expect(after.activity).toHaveLength(2);
		expect(after.spend.caps[0].spentUsd).toBe(0.01);
		expect(after.activity[0]).toMatchObject({ attempts: 1, billedUsd: null, estimatedUsd: 0.04 });
	} finally {
		release.resolve();
		await first;
		await h.close();
	}
});

test("replayed empty completion settles both attempts once and keeps explicit zero billing", async () => {
	let attempts = 0;
	const h = await boot(async () =>
		chatStream(++attempts === 1 ? frames({ text: "", input: 20, output: 0, billedUsd: 0 }) : frames()),
	);
	try {
		const response = await h.chat(alice, modelId(priced));
		expect(response.status).toBe(200);
		await response.text();
		expect(attempts).toBe(2);
		const report = await me(h.get, alice);
		expect(report.activity).toMatchObject([
			{ attempts: 2, tokens: { input: 50, output: 10, totalTokens: 60 }, billedUsd: 0, status: "succeeded" },
		]);
		expect(report.activity[0].estimatedUsd).toBeCloseTo(0.06);
		expect(report.spend.windows.day.enforcedTotalUsd).toBeCloseTo(0.04);
	} finally {
		await h.close();
	}
});

test("the cost header keeps a reported bill when the final unknown-price attempt has none", async () => {
	let attempts = 0;
	const h = await boot(async () =>
		chatStream(++attempts === 1 ? frames({ text: "", input: 20, output: 0, billedUsd: 0.025 }) : frames()),
	);
	try {
		const response = await h.chat(bob, modelId(unknown));
		expect(response.status).toBe(200);
		expect(response.headers.get("x-litellm-response-cost")).toBe("0.025");
		expect((await me(h.get, bob)).activity).toMatchObject([
			{ attempts: 2, priceDisposition: "unknown", billedUsd: 0.025, estimatedUsd: null },
		]);
	} finally {
		await h.close();
	}
});

test("a disconnected stream settles partial usage once; restart preserves it and rotation does not expose it", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-gateway-activity-"));
	const activityFile = path.join(dir, "activity.sqlite");
	const spendFile = path.join(dir, "spend.json");
	const cappedAlice = { ...aliceKey, spend: { ...aliceKey.spend, limitUsd: 0.07 } };
	const open = async () => ({
		activity: await AuthGatewayActivity.open(activityFile),
		spendLedger: new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(spendFile) }),
	});
	const first = await open();
	const h = await boot(
		async () =>
			chatStream(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(frames({ terminal: false, billedUsd: 0.08 })));
					},
				}),
			),
		{ ...first, clients: [cappedAlice, bobKey] },
	);
	let id: string | null = null;
	try {
		const controller = new AbortController();
		const response = await h.chat(alice, modelId(priced), { stream: true, signal: controller.signal });
		id = response.headers.get("x-request-id");
		const reader = response.body!.getReader();
		let text = "";
		while (!text.includes("fixture answer")) {
			const chunk = await reader.read();
			if (chunk.done) throw new Error("provider stream ended without its partial usage");
			text += new TextDecoder().decode(chunk.value);
		}
		controller.abort();
		await reader.cancel().catch(() => {});
	} finally {
		await h.close();
		await first.spendLedger.close();
		first.activity.close();
	}
	const second = await open();
	const newer = await boot(async () => chatStream(frames()), { ...second, clients: [cappedAlice, bobKey] });
	try {
		const report = await me(newer.get, alice);
		expect(report.activity).toMatchObject([
			{
				requestId: id,
				status: "aborted",
				httpStatus: 499,
				attempts: 1,
				reason: { code: "aborted" },
				tokens: { input: 30, output: 10 },
				estimatedUsd: 0.04,
				billedUsd: 0.08,
			},
		]);
		expect(report.spend.caps[0].spentUsd).toBe(0.08);
		newer.gateway.setClients([{ ...cappedAlice, tokenSha256: hashAuthGatewayToken(rotated) }, bobKey]);
		expect((await newer.get("/v1/me", alice)).status).toBe(401);
		const after = await me(newer.get, rotated);
		expect(after.activity).toEqual([]);
		expect(after.spend.caps[0].spentUsd).toBe(0);
		const stillCapped = await newer.chat(rotated, modelId(priced));
		expect(stillCapped.status).toBe(429);
		expect(await stillCapped.text()).not.toContain("$0.08");
		expect(await ownerActivity(newer.get, { key: aliceKey.name, requestId: id! })).toMatchObject([
			{ requestId: id, key: aliceKey.name },
		]);
	} finally {
		await newer.close();
		await second.spendLedger.close();
		second.activity.close();
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("owner activity never returns provider errors or caller-supplied model ids verbatim", async () => {
	const h = await boot(
		async () =>
			new Response(JSON.stringify({ error: { message: upstreamSecret } }), {
				status: 422,
				headers: { "Content-Type": "application/json" },
			}),
	);
	try {
		const invalidModel = await h.chat(alice, `openrouter/${alice}`);
		expect(invalidModel.status).toBe(404);
		const failed = await h.chat(alice, modelId(priced));
		expect(failed.status).toBe(502);
		const activities = await ownerActivity(h.get);
		expect(activities).toMatchObject([
			{ status: "error", httpStatus: 502, provider: "openrouter", attempts: 1, reason: { code: "upstream_error" } },
			{ status: "refused", model: null, tokens: null, attempts: 0 },
		]);
		const data = JSON.stringify(activities);
		for (const forbidden of [upstreamSecret, alice, promptSecret, "fixture-upstream-key"])
			expect(data).not.toContain(forbidden);
	} finally {
		await h.close();
	}
});
