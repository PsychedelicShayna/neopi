import { beforeEach, describe, expect, it } from "bun:test";
import {
	EMBEDDING_PROBE_TEXT,
	embed,
	embedQuery,
	resetEmbeddingProviderForTests,
} from "@oh-my-pi/pi-mnemopi/core/embeddings";
import {
	type EmbeddingRequestFailure,
	type ResolvedMnemopiEmbeddingRuntimeOptions,
	withMnemopiRuntimeOptions,
} from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { embeddingServer } from "./helpers/Umnemopi1";

const MODEL = "nv-embedqa-e5-v5";
const QUERY = "which package manager";
const INPUT_TYPE_ERROR = "'input_type' parameter is required for asymmetric models";

function run<T>(
	apiUrl: string,
	options: Partial<ResolvedMnemopiEmbeddingRuntimeOptions>,
	fn: () => Promise<T>,
): Promise<T> {
	return withMnemopiRuntimeOptions({ embeddings: { model: MODEL, apiUrl, apiKey: "test-key", ...options } }, fn);
}

beforeEach(resetEmbeddingProviderForTests);

describe("query conditioning for asymmetric embedding endpoints", () => {
	it("omits the role when disabled and sends query and passage roles when enabled", async () => {
		using server = embeddingServer(request =>
			request.input_type === undefined ? Response.json({ message: INPUT_TYPE_ERROR }, { status: 400 }) : undefined,
		);
		expect(await run(server.url, {}, () => embedQuery(QUERY))).toBeNull();
		const options = { inputType: true, queryPrefix: "query: " };
		expect(await run(server.url, options, () => embedQuery(QUERY))).toEqual(new Float32Array([0, 1, 0]));
		expect(await run(server.url, options, () => embed(["the project uses bun"]))).toEqual([
			new Float32Array([0, 1, 0]),
		]);
		expect(server.requests).toEqual([
			{ model: MODEL, input: [QUERY] },
			// The 400 is checked against a probe input; refused too, so the endpoint is what failed.
			{ model: MODEL, input: [EMBEDDING_PROBE_TEXT] },
			{ model: MODEL, input: [`query: ${QUERY}`], input_type: "query" },
			{ model: MODEL, input: ["the project uses bun"], input_type: "passage" },
		]);
	});

	it("re-embeds the same query when input_type is enabled", async () => {
		using server = embeddingServer();
		await run(server.url, {}, () => embedQuery(QUERY));
		await run(server.url, { inputType: true }, () => embedQuery(QUERY));
		expect(server.requests.map(request => request.input_type)).toEqual([undefined, "query"]);
	});

	it.each([
		[400, INPUT_TYPE_ERROR],
		[401, "The credential is invalid or expired."],
	] as const)("reports failed HTTP %i requests to the host hook", async (status, message) => {
		using server = embeddingServer(() => new Response(message, { status }));
		const failures: EmbeddingRequestFailure[] = [];
		const options = { onRequestFailed: (failure: EmbeddingRequestFailure) => failures.push(failure) };
		expect(await run(server.url, options, () => embedQuery(QUERY))).toBeNull();
		expect(failures).toEqual([{ baseUrl: server.url, model: MODEL, status, message }]);
	});

	it("continues returning null when the host hook throws", async () => {
		using server = embeddingServer(() => new Response("forbidden", { status: 403 }));
		let calls = 0;
		const onRequestFailed = () => {
			calls++;
			throw new Error("host hook failed");
		};
		expect(await run(server.url, { onRequestFailed }, () => embed(["stored memory"]))).toBeNull();
		expect(calls).toBe(1);
	});
});

describe("concurrent query embeds", () => {
	it("shares one request between concurrent recalls of the same query", async () => {
		using server = embeddingServer();
		const [first, second] = await Promise.all([
			run(server.url, {}, () => embedQuery("which package manager")),
			run(server.url, {}, () => embedQuery("which package manager")),
		]);
		expect(server.requests).toHaveLength(1);
		expect(first).not.toBeNull();
		expect(second).toEqual(first);
	});

	it("checks only the active endpoint's authorization before joining", async () => {
		using server = embeddingServer();
		const options = {
			allowRemote: (url: string) => new URL(url).origin === new URL(server.url).origin,
			allowLocal: () => {
				throw new Error("API queries must not probe local model policy");
			},
		};
		const [first, second] = await Promise.all([
			run(server.url, options, () => embedQuery("which package manager")),
			run(server.url, options, () => embedQuery("which package manager")),
		]);
		expect(first).not.toBeNull();
		expect(second).toEqual(first);
		expect(server.requests).toHaveLength(1);
	});

	it("does not share concurrent requests with different credentials", async () => {
		using server = embeddingServer();
		await Promise.all([
			run(server.url, { apiKey: "first-key" }, () => embedQuery("which package manager")),
			run(server.url, { apiKey: "second-key" }, () => embedQuery("which package manager")),
		]);
		expect(server.requests).toHaveLength(2);
	});

	it("keeps endpoint and query boundaries distinct even when both contain separators", async () => {
		using server = embeddingServer();
		const options = { maxInputChars: 16, inputType: false, queryPrefix: "" };
		await Promise.all([
			run(server.url, options, () => embedQuery("p::16::::q")),
			run(server.url, { ...options, apiUrl: `${server.url}::16::::p` }, () => embedQuery("q")),
		]);
		expect(server.requests.map(request => request.input[0]).sort()).toEqual(["p::16::::q", "q"]);
	});

	it("separates in-flight and cached queries with different input caps", async () => {
		using server = embeddingServer();
		const text = "z".repeat(100);
		await Promise.all([
			run(server.url, { maxInputChars: 16 }, () => embedQuery(text)),
			run(server.url, { maxInputChars: 32 }, () => embedQuery(text)),
		]);
		await run(server.url, { maxInputChars: 64 }, () => embedQuery(text));
		expect(server.requests.map(request => request.input[0]?.length).sort()).toEqual([16, 32, 64]);
	});

	it("lets a waiting recall embed on its own when the shared request fails", async () => {
		let calls = 0;
		using server = embeddingServer(() => (++calls === 1 ? new Response("forbidden", { status: 403 }) : undefined));
		const [first, second] = await Promise.all([
			run(server.url, {}, () => embedQuery("which package manager")),
			run(server.url, {}, () => embedQuery("which package manager")),
		]);
		expect(first).toBeNull();
		expect(Array.from(second ?? [])).toEqual([0, 1, 0]);
		expect(server.requests).toHaveLength(2);
	});

	/** A server that holds every answer until released; `received` settles once a request arrived. */
	function heldServer() {
		const received = Promise.withResolvers<void>();
		const held = Promise.withResolvers<void>();
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			async fetch() {
				requests++;
				received.resolve();
				await held.promise;
				return Response.json({ data: [{ index: 0, embedding: [0, 1, 0] }] });
			},
		});
		return {
			url: server.url.href,
			received: received.promise,
			release: () => held.resolve(),
			get requests() {
				return requests;
			},
			[Symbol.dispose]() {
				held.resolve();
				server.stop(true);
			},
		};
	}

	it("does not make another session's offline scope wait on an online request", async () => {
		using server = heldServer();
		const online = run(server.url, { allowRemote: () => true }, () => embedQuery("which package manager"));
		await server.received;
		const offline = await run(server.url, { allowRemote: () => false }, () => embedQuery("which package manager"));
		expect(offline).toBeNull();
		server.release();
		expect(Array.from((await online) ?? [])).toEqual([0, 1, 0]);
		expect(server.requests).toBe(1);
	});

	it("falls back at once when the same scope went offline after its request started", async () => {
		using server = heldServer();
		let offline = false;
		const allowRemote = () => !offline;
		const first = run(server.url, { allowRemote }, () => embedQuery("which package manager"));
		await server.received;
		offline = true;
		const second = await run(server.url, { allowRemote }, () => embedQuery("which package manager"));
		expect(second).toBeNull();
		server.release();
		expect(Array.from((await first) ?? [])).toEqual([0, 1, 0]);
		expect(server.requests).toBe(1);
	});
});
