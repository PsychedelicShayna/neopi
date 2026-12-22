/**
 * Asymmetric embedders embed recall queries differently from stored memories: instruction-tuned
 * models (Qwen3-Embedding, E5) need a text prefix on the query, and NVIDIA NIM retrievers reject
 * requests without `input_type`. A failed request must also reach the host's `onRequestFailed`
 * hook, since the embedding call itself only returns null.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { embed, embedQuery, resetEmbeddingProviderForTests } from "@oh-my-pi/pi-mnemopi/core/embeddings";
import {
	type EmbeddingRequestFailure,
	type ResolvedMnemopiEmbeddingRuntimeOptions,
	withMnemopiRuntimeOptions,
} from "@oh-my-pi/pi-mnemopi/core/runtime-options";

interface RecordedRequest {
	model: string;
	input: string[];
	input_type?: string;
}

interface FakeServer {
	url: string;
	requests: RecordedRequest[];
	stop(): void;
}

/** Answers like a NIM asymmetric retriever (400 without `input_type`) unless `respond` overrides every answer. */
function startServer(respond?: () => Response | Promise<Response>): FakeServer {
	const requests: RecordedRequest[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(req) {
			const body = (await req.json()) as RecordedRequest;
			requests.push(body);
			if (respond !== undefined) return respond();
			if (body.input_type === undefined) {
				return new Response(
					JSON.stringify({ message: "'input_type' parameter is required for asymmetric models" }),
					{
						status: 400,
					},
				);
			}
			const data = body.input.map((_, index) => ({ index, embedding: [1, 0, 0] }));
			return new Response(JSON.stringify({ data }));
		},
	});
	return { url: `http://127.0.0.1:${server.port}/v1`, requests, stop: () => server.stop(true) };
}

function run<T>(
	server: FakeServer,
	options: Partial<ResolvedMnemopiEmbeddingRuntimeOptions>,
	fn: () => Promise<T>,
): Promise<T> {
	return withMnemopiRuntimeOptions(
		{ embeddings: { model: "nv-embedqa-e5-v5", apiUrl: server.url, apiKey: "test-key", ...options } },
		fn,
	);
}

describe("query-side conditioning for asymmetric embedders", () => {
	let server: FakeServer;
	beforeEach(() => {
		resetEmbeddingProviderForTests();
	});
	afterEach(() => {
		server.stop();
	});

	it("sends recall queries as input_type query and stored memories as passage", async () => {
		server = startServer();
		const options = { inputType: true, queryPrefix: "query: " };
		const query = await run(server, options, () => embedQuery("which package manager"));
		const stored = await run(server, options, () => embed(["the project uses bun"]));
		expect(query).not.toBeNull();
		expect(stored).not.toBeNull();
		expect(server.requests).toEqual([
			{ model: "nv-embedqa-e5-v5", input: ["query: which package manager"], input_type: "query" },
			{ model: "nv-embedqa-e5-v5", input: ["the project uses bun"], input_type: "passage" },
		]);
	});

	it("omits input_type unless enabled, so OpenAI-style endpoints see the plain request", async () => {
		server = startServer();
		const vector = await run(server, {}, () => embedQuery("which package manager"));
		expect(vector).toBeNull();
		expect(server.requests).toEqual([{ model: "nv-embedqa-e5-v5", input: ["which package manager"] }]);
	});

	it("does not serve a query vector cached before input_type was enabled", async () => {
		server = startServer(() => new Response(JSON.stringify({ data: [{ index: 0, embedding: [0, 1, 0] }] })));
		await run(server, {}, () => embedQuery("which package manager"));
		await run(server, { inputType: true }, () => embedQuery("which package manager"));
		expect(server.requests.map(request => request.input_type)).toEqual([undefined, "query"]);
	});
});

describe("onRequestFailed", () => {
	let server: FakeServer;
	beforeEach(() => {
		resetEmbeddingProviderForTests();
	});
	afterEach(() => {
		server.stop();
	});

	it("reports a rejected request with its status and provider text", async () => {
		server = startServer();
		const failures: EmbeddingRequestFailure[] = [];
		const vectors = await run(server, { onRequestFailed: failure => failures.push(failure) }, () =>
			embed(["a stored memory"]),
		);
		expect(vectors).toBeNull();
		expect(failures).toEqual([
			{
				baseUrl: server.url,
				model: "nv-embedqa-e5-v5",
				status: 400,
				message: expect.stringContaining("'input_type' parameter is required"),
			},
		]);
	});

	it("reports a 401 with the provider's denial text", async () => {
		server = startServer(() => new Response("The credential is invalid or expired.", { status: 401 }));
		const failures: EmbeddingRequestFailure[] = [];
		const vector = await run(server, { onRequestFailed: failure => failures.push(failure) }, () =>
			embedQuery("anything"),
		);
		expect(vector).toBeNull();
		expect(failures.map(failure => [failure.status, failure.message])).toEqual([
			[401, "The credential is invalid or expired."],
		]);
	});

	it("keeps returning null when the hook throws", async () => {
		server = startServer(() => new Response("forbidden", { status: 403 }));
		let calls = 0;
		const vectors = await run(
			server,
			{
				onRequestFailed: () => {
					calls += 1;
					throw new Error("host hook failed");
				},
			},
			() => embed(["a stored memory"]),
		);
		expect(calls).toBe(1);
		expect(vectors).toBeNull();
	});
});

describe("concurrent query embeds", () => {
	let server: FakeServer;
	beforeEach(() => {
		resetEmbeddingProviderForTests();
	});
	afterEach(() => {
		server.stop();
	});

	it("shares one request between concurrent recalls of the same query", async () => {
		server = startServer(() => new Response(JSON.stringify({ data: [{ index: 0, embedding: [0, 1, 0] }] })));
		const [first, second] = await Promise.all([
			run(server, {}, () => embedQuery("which package manager")),
			run(server, {}, () => embedQuery("which package manager")),
		]);
		expect(server.requests).toHaveLength(1);
		expect(first).not.toBeNull();
		expect(second).toEqual(first);
	});

	it("checks only the active endpoint's authorization before joining", async () => {
		server = startServer(() => Response.json({ data: [{ embedding: [0, 1, 0] }] }));
		const options = {
			allowRemote: (url: string) => new URL(url).origin === new URL(server.url).origin,
			allowLocal: () => {
				throw new Error("API queries must not probe local model policy");
			},
		};
		const [first, second] = await Promise.all([
			run(server, options, () => embedQuery("which package manager")),
			run(server, options, () => embedQuery("which package manager")),
		]);
		expect(first).not.toBeNull();
		expect(second).toEqual(first);
		expect(server.requests).toHaveLength(1);
	});

	it("does not share concurrent requests with different credentials", async () => {
		server = startServer(() => Response.json({ data: [{ embedding: [0, 1, 0] }] }));
		await Promise.all([
			run(server, { apiKey: "first-key" }, () => embedQuery("which package manager")),
			run(server, { apiKey: "second-key" }, () => embedQuery("which package manager")),
		]);
		expect(server.requests).toHaveLength(2);
	});

	it("keeps endpoint and query boundaries distinct even when both contain separators", async () => {
		server = startServer(() => Response.json({ data: [{ embedding: [0, 1, 0] }] }));
		const options = { maxInputChars: 16, inputType: false, queryPrefix: "" };
		await Promise.all([
			run(server, options, () => embedQuery("p::16::::q")),
			run(server, { ...options, apiUrl: `${server.url}::16::::p` }, () => embedQuery("q")),
		]);
		expect(server.requests.map(request => request.input[0]).sort()).toEqual(["p::16::::q", "q"]);
	});

	it("separates in-flight and cached queries with different input caps", async () => {
		server = startServer(() => Response.json({ data: [{ embedding: [0, 1, 0] }] }));
		const text = "z".repeat(100);
		await Promise.all([
			run(server, { maxInputChars: 16 }, () => embedQuery(text)),
			run(server, { maxInputChars: 32 }, () => embedQuery(text)),
		]);
		await run(server, { maxInputChars: 64 }, () => embedQuery(text));
		expect(server.requests.map(request => request.input[0]?.length).sort()).toEqual([16, 32, 64]);
	});

	it("lets a waiting recall embed on its own when the shared request fails", async () => {
		let calls = 0;
		server = startServer(() =>
			++calls === 1
				? new Response("forbidden", { status: 403 })
				: new Response(JSON.stringify({ data: [{ index: 0, embedding: [0, 1, 0] }] })),
		);
		const [first, second] = await Promise.all([
			run(server, {}, () => embedQuery("which package manager")),
			run(server, {}, () => embedQuery("which package manager")),
		]);
		expect(first).toBeNull();
		expect(Array.from(second ?? [])).toEqual([0, 1, 0]);
		expect(server.requests).toHaveLength(2);
	});

	/** A server that holds every answer until released; `received` settles once a request arrived. */
	function heldServer(): { received: Promise<void>; release: () => void } {
		const received = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		server = startServer(async () => {
			received.resolve();
			await held.promise;
			return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0, 1, 0] }] }));
		});
		return { received: received.promise, release: () => held.resolve() };
	}

	it("does not make another session's offline scope wait on an online request", async () => {
		const { received, release } = heldServer();
		const online = run(server, { allowRemote: () => true }, () => embedQuery("which package manager"));
		await received;
		const offline = await run(server, { allowRemote: () => false }, () => embedQuery("which package manager"));
		expect(offline).toBeNull();
		release();
		expect(Array.from((await online) ?? [])).toEqual([0, 1, 0]);
		expect(server.requests).toHaveLength(1);
	});

	it("falls back at once when the same scope went offline after its request started", async () => {
		const { received, release } = heldServer();
		let offline = false;
		const allowRemote = () => !offline;
		const first = run(server, { allowRemote }, () => embedQuery("which package manager"));
		await received;
		offline = true;
		const second = await run(server, { allowRemote }, () => embedQuery("which package manager"));
		expect(second).toBeNull();
		release();
		expect(Array.from((await first) ?? [])).toEqual([0, 1, 0]);
		expect(server.requests).toHaveLength(1);
	});
});
