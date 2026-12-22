import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	type AuthGatewayClient,
	type AuthGatewayClientScope,
	AuthGatewayClientTable,
	type AuthGatewayRouter,
	type AuthGatewaySpendCap,
	AuthGatewaySpendFileStore,
	AuthGatewaySpendLedger,
	createAuthGatewayRouter,
	hashAuthGatewayToken,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec, Usage } from "@oh-my-pi/pi-catalog/types";

const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 11, 5, 12);

/** Per-million prices of the priced test models: every cost the tests assert is reported or scripted, never derived from these. */
const PRICED = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 };
const UNPRICED = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function judgmentModel(): Model<Api> {
	return buildModel({
		id: "jev-priced",
		name: "jev priced",
		api: "typesafe",
		provider: "typesafe",
		baseUrl: "https://typesafe.test/api",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 0,
	});
}

function embeddingModel(): Model<Api> {
	return buildModel({
		id: "qwen/qwen3-embedding-8b",
		name: "qwen3 embedding",
		api: "openai-embeddings",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: null,
		kind: "embedding",
		supportsTools: false,
	} satisfies ModelSpec<Api>);
}

interface Harness {
	router: AuthGatewayRouter;
	ledger: AuthGatewaySpendLedger;
	chat: MockModel;
	/** A chat model the catalog has no prices for. */
	freeChat: MockModel;
	table: AuthGatewayClientTable;
	/** Upstream embeddings and judgment fetches, in order. */
	fetches: string[];
	/** Next upstream reply; defaults to a 200 billing `embeddingCost` for embeddings, `judgmentCost` for judgments. */
	upstream: { status: number; embeddingCost: number; judgmentCost: number };
	clock: { now: number };
	storage: AuthStorage;
	dir: string;
	client(name: string): AuthGatewayClientScope;
	setClients(clients: readonly AuthGatewayClient[]): void;
}

function capped(limitUsd: number, period: "day" | "week" | "month" | "total" = "day"): AuthGatewayClient {
	return cappedWith({ limitUsd, period });
}

function cappedWith(spend: AuthGatewaySpendCap): AuthGatewayClient {
	return { name: "capped", tokenSha256: hashAuthGatewayToken("capped-token"), spend };
}

const OPEN_CLIENT: AuthGatewayClient = { name: "open", tokenSha256: hashAuthGatewayToken("open-token") };

async function boot(
	clients: readonly AuthGatewayClient[],
	ledgerFor: (clock: { now: number }) => AuthGatewaySpendLedger = clock =>
		new AuthGatewaySpendLedger({ now: () => clock.now, reservationFloorUsd: 0.01 }),
): Promise<Harness> {
	registerMockApi();
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-spend-"));
	const storage = await AuthStorage.create(path.join(dir, "auth.db"));
	storage.keys.setRuntime("openrouter", "test-key");
	storage.keys.setRuntime("typesafe", "test-key");
	const chat = createMockModel({ provider: "openrouter", id: "mock/spend-chat", cost: PRICED });
	const freeChat = createMockModel({ provider: "openrouter", id: "mock/free-chat", cost: UNPRICED });
	const embedding = embeddingModel();
	const judgment = judgmentModel();
	const clock = { now: T0 };
	const ledger = ledgerFor(clock);
	const fetches: string[] = [];
	const upstream = { status: 200, embeddingCost: 0.4, judgmentCost: 0.3 };
	const fetchImpl: FetchImpl = async input => {
		fetches.push(String(input));
		if (upstream.status !== 200) {
			return Response.json({ error: { message: "bad input", type: "invalid_request_error" } }, { status: 400 });
		}
		if (!String(input).includes("/embeddings")) {
			return Response.json({
				model: judgment.id,
				answers: { urgent: { type: "noul", noul: 0.92 } },
				usage: { input_tokens: 300, output_tokens: 20, cost: upstream.judgmentCost },
			});
		}
		return Response.json({
			object: "list",
			data: [{ object: "embedding", index: 0, embedding: [0.5, 0.25] }],
			model: embedding.id,
			usage: { prompt_tokens: 4, total_tokens: 4, cost: upstream.embeddingCost },
		});
	};
	const router = createAuthGatewayRouter({
		storage,
		fetch: fetchImpl,
		spendLedger: ledger,
		resolveModel: id => {
			if (id === "openrouter/mock/spend-chat") return chat;
			if (id === "openrouter/mock/free-chat") return freeChat;
			if (id === `openrouter/${embedding.id}`) return embedding;
			if (id === `typesafe/${judgment.id}`) return judgment;
			return undefined;
		},
	});
	const table = new AuthGatewayClientTable(storage.sessions, []);
	table.set(clients);
	const tokens: Record<string, string> = { capped: "capped-token", open: "open-token" };
	return {
		router,
		ledger,
		chat,
		freeChat,
		table,
		fetches,
		upstream,
		clock,
		storage,
		dir,
		client: name => {
			const scope = table.authenticate(tokens[name]);
			if (!scope) throw new Error(`no client ${name}`);
			return scope;
		},
		setClients: next => table.set(next),
	};
}

async function close(harness: Harness | undefined): Promise<void> {
	if (!harness) return;
	harness.router.close();
	harness.table.close();
	await harness.ledger.close();
	harness.storage.close();
	await fs.rm(harness.dir, { recursive: true, force: true });
}

function embeddingsRequest(signal?: AbortSignal, body: unknown = undefined): Request {
	return new Request("http://gateway/v1/embeddings", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body ?? { model: "openrouter/qwen/qwen3-embedding-8b", input: "hello" }),
		signal,
	});
}

function chatRequest(stream: boolean, model = "openrouter/mock/spend-chat"): Request {
	return new Request("http://gateway/v1/chat/completions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
	});
}

/** A streamed turn's reservation is released when its result settles, a few microtasks after the body ends. */
async function settled(ledger: AuthGatewaySpendLedger, client: string): Promise<void> {
	for (let i = 0; i < 1000 && ledger.status(client).reservations > 0; i++) await Promise.resolve();
}

/** A turn with an explicit upstream USD charge. */
function chatTurn(costUsd: number) {
	return { content: ["ok"], usage: { input: 10, output: 5, billedUsd: costUsd, cost: { total: costUsd } } };
}

/** A turn priced from the catalog: the estimate per component, no billed total. */
function estimatedTurn(cost: Partial<Usage["cost"]>) {
	return { content: ["ok"], usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 50, cost } };
}

function judgmentRequest(): Request {
	return new Request("http://gateway/v1/systemone", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: "typesafe/jev-priced",
			state: "Help! My payouts have been failing for 3 days.",
			questions: { urgent: { type: "noul", instructions: { question: "Does this convey urgency?" } } },
		}),
	});
}

describe("auth-gateway spend caps", () => {
	let harness: Harness | undefined;
	beforeEach(() => {
		harness = undefined;
	});
	afterEach(async () => {
		await close(harness);
		clearCustomApis();
	});

	it("serves a capped client under its cap and refuses it with 429 insufficient_quota once spent, without calling upstream", async () => {
		harness = await boot([capped(1)]);
		const client = harness.client("capped");

		const first = await harness.router.route(embeddingsRequest(), "test", client);
		expect(first.status).toBe(200);
		const second = await harness.router.route(embeddingsRequest(), "test", client);
		expect(second.status).toBe(200);
		harness.upstream.embeddingCost = 0.3;
		const third = await harness.router.route(embeddingsRequest(), "test", client);
		expect(third.status).toBe(200);
		expect(harness.ledger.status("capped").windows.day.enforcedTotalUsd).toBeCloseTo(1.1, 10);
		expect(harness.fetches).toHaveLength(3);

		const refused = await harness.router.route(embeddingsRequest(), "test", client);
		expect(refused.status).toBe(429);
		expect(await refused.json()).toEqual({
			error: { code: 429, type: "insufficient_quota", message: expect.stringContaining("Spend cap") },
		});
		expect(harness.fetches).toHaveLength(3);

		// Chat routes answer in their own envelope, before the model is called.
		const chatRefused = await harness.router.route(chatRequest(false), "test", client);
		expect(chatRefused.status).toBe(429);
		expect(await chatRefused.json()).toEqual({
			error: { type: "insufficient_quota", message: expect.stringContaining("Spend cap") },
		});
		expect(harness.chat.calls).toHaveLength(0);
		expect(harness.ledger.status("capped")).toMatchObject({ reservations: 0, reservedUsd: 0 });
	});

	it("bounds overshoot under concurrent admission to one reservation when no request exceeds its estimate", async () => {
		harness = await boot([capped(0.035)]);
		const client = harness.client("capped");
		for (let i = 0; i < 20; i++) harness.chat.push(chatTurn(0.01));

		const responses = await Promise.all(
			Array.from({ length: 20 }, () => harness!.router.route(chatRequest(false), "test", client)),
		);
		const served = responses.filter(response => response.status === 200).length;
		const refused = responses.filter(response => response.status === 429).length;
		// Headroom 0.035 at a 0.01 floor admits ⌈0.035 / 0.01⌉ = 4 before any settles.
		expect(served).toBe(4);
		expect(refused).toBe(16);
		expect(harness.chat.calls).toHaveLength(4);
		const spent = harness.ledger.status("capped").windows.day.enforcedTotalUsd;
		// final < L + max(r): 0.035 + 0.01.
		expect(spent).toBeCloseTo(0.04, 10);
		expect(spent).toBeLessThan(0.035 + 0.01);
		expect(harness.ledger.status("capped")).toMatchObject({ reservations: 0, reservedUsd: 0 });
	});

	it("reserves from the client's observed per-request cost, so concurrent expensive requests stop at the cap", async () => {
		harness = await boot([capped(1)]);
		const client = harness.client("capped");
		// One settled request teaches the ledger this client's requests cost 0.2.
		harness.chat.push(chatTurn(0.2));
		expect((await harness.router.route(chatRequest(false), "test", client)).status).toBe(200);
		for (let i = 0; i < 20; i++) harness.chat.push(chatTurn(0.2));

		const responses = await Promise.all(
			Array.from({ length: 20 }, () => harness!.router.route(chatRequest(false), "test", client)),
		);
		// Headroom 0.8 at reservations of 0.2: exactly four more fit; at the floor alone 80 would have.
		expect(responses.filter(response => response.status === 200)).toHaveLength(4);
		const spent = harness.ledger.status("capped").windows.day.enforcedTotalUsd;
		expect(spent).toBeCloseTo(1, 10);
		expect(spent).toBeLessThan(1 + 0.2);
	});

	it("releases the reservation on every early exit and upstream failure", async () => {
		harness = await boot([capped(1)]);
		const client = harness.client("capped");
		const outstanding = () => harness!.ledger.status("capped");

		const unknown = await harness.router.route(chatRequest(false, "openrouter/nope"), "test", client);
		expect(unknown.status).toBe(404);
		expect(outstanding()).toMatchObject({ reservations: 0, reservedUsd: 0 });

		const badBody = await harness.router.route(
			new Request("http://gateway/v1/embeddings", { method: "POST", body: "{nope" }),
			"test",
			client,
		);
		expect(badBody.status).toBe(400);
		expect(outstanding()).toMatchObject({ reservations: 0, reservedUsd: 0 });

		harness.upstream.status = 400;
		const failed = await harness.router.route(embeddingsRequest(), "test", client);
		expect(failed.status).toBeGreaterThanOrEqual(400);
		expect(harness.fetches).toHaveLength(1);
		expect(outstanding()).toMatchObject({ reservations: 0, reservedUsd: 0 });

		const gone = new AbortController();
		gone.abort();
		const aborted = await harness.router.route(embeddingsRequest(gone.signal), "test", client);
		expect(aborted.status).toBe(499);
		expect(outstanding()).toMatchObject({ reservations: 0, reservedUsd: 0 });

		// A streamed turn aborted upstream releases once its result settles.
		harness.chat.push({ content: ["x"], throw: "upstream exploded" });
		const streamed = await harness.router.route(chatRequest(true), "test", client);
		expect(streamed.status).toBe(200);
		await streamed.text();
		await settled(harness.ledger, "capped");
		expect(outstanding()).toMatchObject({ reservations: 0, reservedUsd: 0 });

		// Nothing was billed, so the full cap remains.
		expect(outstanding().windows.day.enforcedTotalUsd).toBe(0);
	});

	it("charges streamed chat when its result settles and holds the reservation until then", async () => {
		harness = await boot([capped(1)]);
		const client = harness.client("capped");
		const gate = Promise.withResolvers<void>();
		harness.chat.push(async () => {
			await gate.promise;
			return chatTurn(0.25);
		});

		const response = await harness.router.route(chatRequest(true), "test", client);
		expect(response.status).toBe(200);
		// The route has returned; the turn is still running on its reservation.
		expect(harness.ledger.status("capped").reservations).toBe(1);
		gate.resolve();
		expect(await response.text()).toContain("ok");
		await settled(harness.ledger, "capped");
		expect(harness.ledger.status("capped")).toMatchObject({ reservations: 0, reservedUsd: 0 });
		expect(harness.ledger.status("capped").windows.day.enforcedTotalUsd).toBeCloseTo(0.25, 10);
	});

	it("resets a day cap at the UTC day boundary and keeps spend across a cap change on reload", async () => {
		harness = await boot([capped(0.4)]);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(200);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(429);

		// Reload raises the cap: the new scope keeps the 0.4 already spent.
		harness.setClients([capped(0.6)]);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(200);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(429);

		harness.clock.now = Date.UTC(2026, 11, 6);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(200);
		expect(harness.ledger.status("capped").windows.day.enforcedTotalUsd).toBeCloseTo(0.4, 10);
		expect(harness.ledger.status("capped").windows.total.enforcedTotalUsd).toBeCloseTo(1.2, 10);
	});

	it("never resets a total cap", async () => {
		harness = await boot([capped(0.4, "total")]);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(200);
		harness.clock.now = T0 + 400 * DAY_MS;
		const refused = await harness.router.route(embeddingsRequest(), "test", harness.client("capped"));
		expect(refused.status).toBe(429);
		expect(harness.fetches).toHaveLength(1);
	});

	it("never charges or refuses an uncapped client or the gateway bearer", async () => {
		harness = await boot([capped(0.4), OPEN_CLIENT]);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(200);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(429);

		for (let i = 0; i < 3; i++) {
			expect((await harness.router.route(embeddingsRequest(), "test", harness.client("open"))).status).toBe(200);
			expect((await harness.router.route(embeddingsRequest(), "test")).status).toBe(200);
		}
		expect(harness.ledger.statuses().map(status => status.client)).toEqual(["capped"]);
	});

	it("enforces caps with the router's own ledger when the host passes none", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-spend-default-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
		const chat = createMockModel({ provider: "openrouter", id: "mock/spend-chat", cost: PRICED });
		const router = createAuthGatewayRouter({ storage, resolveModel: () => chat });
		const table = new AuthGatewayClientTable(storage.sessions, []);
		table.set([capped(0.1)]);
		try {
			const client = table.authenticate("capped-token")!;
			chat.push(chatTurn(0.1));
			expect((await router.route(chatRequest(false), "test", client)).status).toBe(200);
			expect((await router.route(chatRequest(false), "test", client)).status).toBe(429);
			expect(chat.calls).toHaveLength(1);
		} finally {
			router.close();
			table.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses capped clients while the durable store is corrupt and keeps serving everyone else", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-spend-corrupt-"));
		const storePath = path.join(dir, "spend.json");
		await Bun.write(storePath, "{not json");
		const store = await AuthGatewaySpendFileStore.open(storePath);
		try {
			harness = await boot([capped(5), OPEN_CLIENT], () => new AuthGatewaySpendLedger({ store }));
			const refused = await harness.router.route(embeddingsRequest(), "test", harness.client("capped"));
			expect(refused.status).toBe(503);
			expect(harness.fetches).toHaveLength(0);
			expect((await harness.router.route(embeddingsRequest(), "test", harness.client("open"))).status).toBe(200);
			expect((await harness.router.route(embeddingsRequest(), "test")).status).toBe(200);
			await harness.ledger.flush();
			expect(await Bun.file(storePath).text()).toBe("{not json");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("auth-gateway input, output and billed spend", () => {
	let harness: Harness | undefined;
	beforeEach(() => {
		harness = undefined;
	});
	afterEach(async () => {
		await close(harness);
		clearCustomApis();
	});

	const day = (): ReturnType<AuthGatewaySpendLedger["status"]>["windows"]["day"] =>
		harness!.ledger.status("capped").windows.day;

	async function serveChat(): Promise<number> {
		const response = await harness!.router.route(chatRequest(false), "test", harness!.client("capped"));
		await response.arrayBuffer();
		return response.status;
	}

	it("refuses on each limited side, naming the side, period and limit without revealing the cap's ledger", async () => {
		harness = await boot([cappedWith({ period: "day", inputLimitUsd: 0.5, outputLimitUsd: 0.5 })]);
		// Output-heavy turns: the output side fills while input stays far below its limit.
		for (let i = 0; i < 4; i++) harness.chat.push(estimatedTurn({ input: 0.01, output: 0.2 }));
		expect([await serveChat(), await serveChat(), await serveChat()]).toEqual([200, 200, 200]);
		expect(day()).toMatchObject({
			enforcedInputUsd: expect.closeTo(0.03, 10),
			enforcedOutputUsd: expect.closeTo(0.6, 10),
		});

		const refused = await harness.router.route(chatRequest(false), "test", harness.client("capped"));
		expect(refused.status).toBe(429);
		expect(await refused.json()).toEqual({
			error: {
				type: "insufficient_quota",
				message: "Spend cap reached: $0.5 output limit per day",
			},
		});
		expect(harness.chat.calls).toHaveLength(3);

		// Without an output limit the same spend leaves the input side open.
		harness.setClients([cappedWith({ period: "day", inputLimitUsd: 0.5 })]);
		expect(await serveChat()).toBe(200);
		expect(harness.chat.calls).toHaveLength(4);

		// Input-heavy turns now fill the input side: 0.04 so far, then 0.64.
		for (let i = 0; i < 3; i++) harness.chat.push(estimatedTurn({ input: 0.2, output: 0.01 }));
		expect([await serveChat(), await serveChat(), await serveChat()]).toEqual([200, 200, 200]);
		const inputRefused = await harness.router.route(embeddingsRequest(), "test", harness.client("capped"));
		expect(inputRefused.status).toBe(429);
		expect(await inputRefused.json()).toEqual({
			error: {
				code: 429,
				type: "insufficient_quota",
				message: "Spend cap reached: $0.5 input limit per day",
			},
		});
		expect(harness.fetches).toHaveLength(0);
	});

	it("refuses on the combined limit when neither side alone is spent", async () => {
		harness = await boot([cappedWith({ period: "week", limitUsd: 0.5, inputLimitUsd: 1, outputLimitUsd: 1 })]);
		for (let i = 0; i < 3; i++) harness.chat.push(estimatedTurn({ input: 0.15, output: 0.15 }));
		expect([await serveChat(), await serveChat()]).toEqual([200, 200]);
		const refused = await harness.router.route(chatRequest(false), "test", harness.client("capped"));
		expect(refused.status).toBe(429);
		expect(await refused.json()).toEqual({
			error: {
				type: "insufficient_quota",
				message: "Spend cap reached: $0.5 total limit per week",
			},
		});
		expect(harness.chat.calls).toHaveLength(2);
	});

	it("counts cache reads and writes as input spend", async () => {
		harness = await boot([cappedWith({ period: "day", inputLimitUsd: 0.45 })]);
		harness.chat.push(estimatedTurn({ input: 0.1, cacheRead: 0.2, cacheWrite: 0.15, output: 0.05 }));
		expect(await serveChat()).toBe(200);
		expect(day()).toMatchObject({
			estimatedInputUsd: expect.closeTo(0.45, 10),
			estimatedOutputUsd: expect.closeTo(0.05, 10),
			billedUsd: 0,
			enforcedInputUsd: expect.closeTo(0.45, 10),
			enforcedOutputUsd: expect.closeTo(0.05, 10),
			enforcedTotalUsd: expect.closeTo(0.5, 10),
		});
		expect(await serveChat()).toBe(429);
		expect(harness.chat.calls).toHaveLength(1);
	});

	it("prices tokens reported without a cost from the catalog, so a capped key is still charged", async () => {
		harness = await boot([cappedWith({ period: "day", outputLimitUsd: 1 })]);
		// PRICED is $1/M input and $2/M output: 1M input and 0.5M output estimate $1 each.
		harness.chat.push({ content: ["ok"], usage: { input: 1_000_000, output: 500_000 } });
		expect(await serveChat()).toBe(200);
		expect(day()).toMatchObject({
			estimatedInputUsd: expect.closeTo(1, 10),
			estimatedOutputUsd: expect.closeTo(1, 10),
			billedUsd: 0,
			enforcedTotalUsd: expect.closeTo(2, 10),
		});
		expect(await serveChat()).toBe(429);
		expect(harness.chat.calls).toHaveLength(1);
	});

	it("enforces an upstream-billed total over the catalog estimate, keeping both, and returns it to the client", async () => {
		harness = await boot([cappedWith({ period: "day", inputLimitUsd: 0.5, outputLimitUsd: 0.01 })]);
		const response = await harness.router.route(embeddingsRequest(), "test", harness.client("capped"));
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ usage: { cost: 0.4 } });
		// 4 prompt tokens at $0.02/M is the estimate; the upstream billed $0.40, all of it input by the estimate's ratio.
		expect(day()).toMatchObject({
			estimatedInputUsd: expect.closeTo(4 * 0.02e-6, 15),
			estimatedOutputUsd: 0,
			billedUsd: 0.4,
			unsplitUsd: 0,
			enforcedTotalUsd: 0.4,
			enforcedInputUsd: expect.closeTo(0.4, 10),
			enforcedOutputUsd: 0,
		});
		// The output limit, far below $0.40, never sees embedding spend; the input limit does.
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(200);
		expect((await harness.router.route(embeddingsRequest(), "test", harness.client("capped"))).status).toBe(429);
		expect(harness.fetches).toHaveLength(2);
	});

	it("splits a billed judgment total by the estimate's input/output ratio", async () => {
		harness = await boot([cappedWith({ period: "day", limitUsd: 10 })]);
		const response = await harness.router.route(judgmentRequest(), "test", harness.client("capped"));
		expect(response.status).toBe(200);
		await response.arrayBuffer();
		// 300 input and 20 output tokens at $1/M each.
		expect(day()).toMatchObject({
			estimatedInputUsd: expect.closeTo(300e-6, 15),
			estimatedOutputUsd: expect.closeTo(20e-6, 15),
			billedUsd: 0.3,
			unsplitUsd: 0,
			enforcedTotalUsd: 0.3,
			enforcedInputUsd: expect.closeTo((0.3 * 300) / 320, 10),
			enforcedOutputUsd: expect.closeTo((0.3 * 20) / 320, 10),
		});
	});

	it("counts a billed total with no estimate in full against each side", async () => {
		harness = await boot([cappedWith({ period: "day", outputLimitUsd: 0.3 })]);
		// No tokens, so nothing to estimate from: only the billed total is known.
		harness.chat.push({ content: ["ok"], usage: { billedUsd: 0.3, cost: { total: 0.3 } } });
		expect(await serveChat()).toBe(200);
		expect(day()).toMatchObject({
			estimatedInputUsd: 0,
			estimatedOutputUsd: 0,
			billedUsd: 0.3,
			unsplitUsd: 0.3,
			enforcedTotalUsd: 0.3,
			enforcedInputUsd: 0.3,
			enforcedOutputUsd: 0.3,
		});
		expect(await serveChat()).toBe(429);
		harness.setClients([cappedWith({ period: "day", inputLimitUsd: 0.3 })]);
		expect(await serveChat()).toBe(429);
		expect(harness.chat.calls).toHaveLength(1);
	});

	it("refuses a capped client a model without prices with 403 and no upstream call, but not the bearer or an uncapped client", async () => {
		harness = await boot([capped(5), OPEN_CLIENT]);
		const refused = await harness.router.route(
			chatRequest(false, "openrouter/mock/free-chat"),
			"test",
			harness.client("capped"),
		);
		expect(refused.status).toBe(403);
		expect(await refused.json()).toEqual({
			error: {
				type: "permission_error",
				message: "Model openrouter/mock/free-chat has no price data, so a key with a spend cap cannot use it",
			},
		});
		expect(harness.freeChat.calls).toHaveLength(0);
		expect(harness.ledger.status("capped")).toMatchObject({ reservations: 0, reservedUsd: 0 });
		expect(harness.ledger.status("capped").windows.day.enforcedTotalUsd).toBe(0);

		harness.freeChat.push({ content: ["ok"] });
		harness.freeChat.push({ content: ["ok"] });
		const open = await harness.router.route(
			chatRequest(false, "openrouter/mock/free-chat"),
			"test",
			harness.client("open"),
		);
		expect(open.status).toBe(200);
		const bearer = await harness.router.route(chatRequest(false, "openrouter/mock/free-chat"), "test");
		expect(bearer.status).toBe(200);
		expect(harness.freeChat.calls).toHaveLength(2);
	});
});
