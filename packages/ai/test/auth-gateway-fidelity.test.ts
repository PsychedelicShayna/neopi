import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	Context,
	FetchImpl,
	Model,
	SimpleStreamOptions,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";

withOfficialAnthropicEndpoint();

const MAX = 4096;
const SESSION = "00000000-0000-4000-8000-000000000735";
const BEARER = "gateway-fidelity-test";
const MEMBER = "gateway-fidelity-member";
const ANTHROPIC_KEY = "sk-ant-oat01-fidelity-test";
const CODEX_KEY = `test.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } })).toString("base64url")}.test`;
const CREDENTIAL_SECRET = "fct_must_stay_on_server";
const DELIMITER = "</finished>";
const USER = "Read the tool output.";
const SYSTEM = "Answer concisely.";
const tool: Tool = {
	name: "lookup",
	description: "Look up a number",
	parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
};
const context: Context = {
	systemPrompt: [SYSTEM],
	messages: [{ role: "user", content: USER, timestamp: 0 }],
	tools: [tool],
};
const directOptions: SimpleStreamOptions = {
	maxTokens: MAX,
	sessionId: SESSION,
	promptCacheKey: SESSION,
	stopSequences: [DELIMITER],
	toolChoice: "auto",
	parallelToolCalls: false,
};
const anthropic = buildModel({
	id: "claude-opus-4-7",
	name: "Claude Opus 4.7",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	maxTokens: 32_768,
	contextWindow: 200_000,
	cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
});
const codex = buildModel({
	id: "gpt-5.3-codex-spark",
	name: "Codex Spark",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	preferWebsockets: false,
	input: ["text"],
	maxTokens: 32_768,
	contextWindow: 128_000,
	cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
});

const routes = ["chat/completions", "responses", "messages", "pi/stream"] as const;
type Route = (typeof routes)[number];
type Wire = Record<string, unknown>;

function requestBody(route: Route, model: Model<Api>, stream: boolean): Wire {
	const selector = `${model.provider}/${model.id}`;
	const messages = [{ role: "user", content: USER }];
	const fn = { name: tool.name, description: tool.description, parameters: tool.parameters };
	switch (route) {
		case "chat/completions":
			return {
				model: selector,
				messages: [{ role: "system", content: SYSTEM }, ...messages],
				max_completion_tokens: MAX,
				stop: DELIMITER,
				tools: [{ type: "function", function: fn }],
				tool_choice: "auto",
				parallel_tool_calls: false,
				stream,
			};
		case "responses":
			return {
				model: selector,
				input: messages,
				instructions: SYSTEM,
				max_output_tokens: MAX,
				stop: DELIMITER,
				tools: [{ type: "function", ...fn }],
				tool_choice: "auto",
				parallel_tool_calls: false,
				stream,
			};
		case "messages":
			return {
				model: selector,
				system: SYSTEM,
				messages,
				max_tokens: MAX,
				stop_sequences: [DELIMITER],
				tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }],
				tool_choice: { type: "auto", disable_parallel_tool_use: true },
				stream,
			};
		case "pi/stream":
			return { modelId: selector, context, options: directOptions, stream };
	}
}

function anthropicEvents(
	delta: Wire,
	blocks: Wire[] = [
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Result." } },
		{ type: "content_block_stop", index: 0 },
	],
	servedModel = anthropic.id,
): Wire[] {
	return [
		{
			type: "message_start",
			message: {
				id: "msg_fidelity",
				type: "message",
				role: "assistant",
				model: servedModel,
				content: [],
				stop_reason: null,
				usage: { input_tokens: 12, output_tokens: 0 },
			},
		},
		...blocks,
		{ type: "message_delta", delta, usage: { output_tokens: 4 } },
		{ type: "message_stop" },
	];
}

async function fixture(
	model: Model<Api>,
	key: string,
	initialEvents: Wire[],
	setup?: { otherDeployment?: Model<Api>; secondKey?: string },
) {
	let events = initialEvents;
	const sent: { body: Wire; auth: string | null; googleKey: string | null; url: string }[] = [];
	const transport: FetchImpl = async (input, init) => {
		const req = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
		const bytes = new Uint8Array(await req.arrayBuffer());
		const encoding = req.headers.get("content-encoding");
		const raw =
			encoding === "zstd" ? Bun.zstdDecompressSync(bytes) : encoding === "gzip" ? Bun.gunzipSync(bytes) : bytes;
		sent.push({
			body: JSON.parse(new TextDecoder().decode(raw)),
			auth: req.headers.get("authorization"),
			googleKey: req.headers.get("x-goog-api-key"),
			url: req.url,
		});
		return new Response(
			events
				.map(event => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
				.join("") + (model.api === "openai-completions" ? "data: [DONE]\n\n" : ""),
			{
				headers: { "content-type": "text/event-stream" },
			},
		);
	};
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
	});
	await storage.credentials.set(
		model.provider,
		(setup?.secondKey ? [key, setup.secondKey] : [key]).map((access, index) => ({
			type: "oauth" as const,
			access,
			refresh: `unused-fake-refresh-${index}`,
			expires: Date.now() + 3_600_000,
			accountId: setup?.secondKey ? `fixture-account-${index}` : undefined,
			projectId: model.api === "google-gemini-cli" ? `fixture-project-${index}` : undefined,
		})),
	);
	const rowId = storage.credentials.list(model.provider)[0].id;
	const gateway = startAuthGateway({
		storage,
		bind: "127.0.0.1:0",
		bearerTokens: [BEARER],
		clients: [{ name: "fixture-member", tokenSha256: new Bun.CryptoHasher("sha256").update(MEMBER).digest("hex") }],
		version: "test",
		fetch: transport,
		resolveModel: id =>
			id === "alternate-deployment"
				? setup?.otherDeployment
				: id === `${model.provider}/${model.id}`
					? model
					: undefined,
	});
	return {
		sent,
		credentials: storage.credentials.list(model.provider),
		respond(next: Wire[]): void {
			events = next;
		},
		direct(ctx = context, options = directOptions): Promise<AssistantMessage> {
			return completeSimple(model, ctx, {
				...options,
				apiKey: key,
				credentialId: rowId,
				fetch: transport,
				providerSessionState: new Map(),
			});
		},
		request(
			route: Route,
			stream: boolean,
			fields: Wire = {},
			session = SESSION,
			scoped = false,
			credentialId = rowId,
		): Promise<Response> {
			return fetch(`${gateway.url}/v1/${route}`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${scoped ? MEMBER : BEARER}`,
					"content-type": "application/json",
					"x-session-id": session,
					...(scoped ? {} : { "x-neopi-credential-id": String(credentialId) }),
				},
				body: JSON.stringify({ ...requestBody(route, model, stream), ...fields }),
			});
		},
		url: gateway.url,
		async [Symbol.asyncDispose]() {
			await gateway.close();
			storage.close();
		},
	};
}

function frames(text: string): Wire[] {
	return text
		.split("\n")
		.filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
		.map(line => JSON.parse(line.slice(6)));
}

for (const route of routes) {
	for (const stream of [false, true]) {
		test(`${route} ${stream ? "SSE" : "JSON"}: same Claude OAuth shaping, tools and matched stop as direct`, async () => {
			await using f = await fixture(
				anthropic,
				ANTHROPIC_KEY,
				anthropicEvents({ stop_reason: "stop_sequence", stop_sequence: DELIMITER }),
			);
			const direct = await f.direct();
			expect(direct.stopSequence).toBe(DELIMITER);
			const response = await f.request(route, stream);
			const text = await response.text();
			expect(response.status).toBe(200);
			expect(f.sent).toHaveLength(2);
			const [reference, bridged] = f.sent;
			expect(bridged.auth).toBe(`Bearer ${ANTHROPIC_KEY}`);
			expect(bridged.url).toBe(reference.url);
			expect(bridged.body).toEqual(reference.body);
			expect(bridged.body).toMatchObject({
				stop_sequences: [DELIMITER],
				tool_choice: { type: "auto", disable_parallel_tool_use: true },
				stream: true,
			});
			expect(bridged.body.system).toEqual(
				expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Claude Code") })]),
			);
			const parts = stream ? frames(text) : [JSON.parse(text)];
			switch (route) {
				case "messages":
					expect(parts).toContainEqual(
						expect.objectContaining(
							stream
								? {
										type: "message_delta",
										delta: expect.objectContaining({
											stop_reason: "stop_sequence",
											stop_sequence: DELIMITER,
										}),
									}
								: { stop_reason: "stop_sequence", stop_sequence: DELIMITER },
						),
					);
					break;
				case "chat/completions":
					expect(parts).toContainEqual(
						expect.objectContaining({
							choices: [expect.objectContaining({ finish_reason: "stop", stop_sequence: DELIMITER })],
						}),
					);
					break;
				case "responses":
					expect(parts).toContainEqual(
						expect.objectContaining(
							stream
								? {
										type: "response.completed",
										response: expect.objectContaining({ stop_sequence: DELIMITER }),
									}
								: { status: "completed", stop_sequence: DELIMITER },
						),
					);
					break;
				case "pi/stream":
					expect(parts).toContainEqual(
						expect.objectContaining({ message: expect.objectContaining({ stopSequence: DELIMITER }) }),
					);
					break;
			}
		});

		test(`${route} ${stream ? "SSE" : "JSON"}: Claude refusal carries diagnostics but never credit or frozen payload`, async () => {
			const details = {
				type: "refusal",
				category: "reasoning_extraction",
				explanation: "The provider declined this turn.",
			};
			await using f = await fixture(
				anthropic,
				ANTHROPIC_KEY,
				anthropicEvents({
					stop_reason: "refusal",
					stop_details: { ...details, fallback_credit_token: CREDENTIAL_SECRET, fallback_has_prefill_claim: true },
				}),
			);
			const response = await f.request(route, stream, {}, SESSION, true);
			const text = await response.text();
			expect(response.status).toBe(200);
			const parts = stream ? frames(text) : [JSON.parse(text)];
			expect(text).not.toContain(CREDENTIAL_SECRET);
			expect(text).not.toContain(ANTHROPIC_KEY);
			expect(text).not.toContain("fallbackCreditHandle");
			expect(text).not.toContain("credentialId");
			switch (route) {
				case "messages":
					expect(parts).toContainEqual(
						expect.objectContaining(
							stream
								? {
										type: "message_delta",
										delta: expect.objectContaining({ stop_reason: "refusal", stop_details: details }),
									}
								: { stop_reason: "refusal", stop_details: details },
						),
					);
					break;
				case "chat/completions":
					expect(parts).toContainEqual(
						expect.objectContaining({
							choices: [
								expect.objectContaining({
									finish_reason: "content_filter",
									stop_details: details,
									...(stream ? {} : { message: expect.objectContaining({ refusal: details.explanation }) }),
								}),
							],
						}),
					);
					if (stream)
						expect(parts).toContainEqual(
							expect.objectContaining({
								choices: [
									expect.objectContaining({ delta: { refusal: details.explanation, refusal_terminal: true } }),
								],
							}),
						);
					break;
				case "responses": {
					const output = expect.arrayContaining([
						expect.objectContaining({ content: [{ type: "refusal", refusal: details.explanation }] }),
					]);
					const terminal = expect.objectContaining({ status: "completed", stop_details: details, output });
					expect(parts).toContainEqual(
						stream ? expect.objectContaining({ type: "response.completed", response: terminal }) : terminal,
					);
					if (stream)
						expect(parts).toContainEqual(
							expect.objectContaining({ type: "response.refusal.delta", delta: details.explanation }),
						);
					break;
				}
				case "pi/stream": {
					const message = expect.objectContaining({ stopReason: "error", stopDetails: details });
					expect(parts).toContainEqual(
						stream
							? expect.objectContaining({ type: "error", error: message })
							: expect.objectContaining({ message }),
					);
					break;
				}
			}
		});
	}
}

test("Messages keeps a distinct sensitive stop even when the upstream details say refusal", async () => {
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "sensitive", stop_details: { type: "refusal", category: "policy" } }),
	);
	const response = await f.request("messages", false);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({
		stop_reason: "sensitive",
		stop_details: { type: "sensitive", category: "policy" },
	});
});

for (const disabled of [true, false]) {
	test(`Messages forwards explicit disable_parallel_tool_use=${disabled} to Claude`, async () => {
		await using f = await fixture(anthropic, ANTHROPIC_KEY, anthropicEvents({ stop_reason: "end_turn" }));
		const response = await f.request("messages", false, {
			tool_choice: { type: "auto", disable_parallel_tool_use: disabled },
		});
		expect(response.status).toBe(200);
		await response.text();
		expect(f.sent[0]?.body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: disabled });
	});
}

test("Claude signed and redacted blocks survive the Messages tool round trip", async () => {
	const thinking = { type: "thinking", thinking: "Use the lookup tool.", signature: "fixture_signature" };
	const redacted = { type: "redacted_thinking", data: "opaque_signed_bytes" };
	const call = { type: "tool_use", id: "toolu_fidelity", name: "lookup", input: { n: 42 } };
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "tool_use" }, [
			{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: thinking.thinking } },
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: thinking.signature } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: redacted },
			{ type: "content_block_stop", index: 1 },
			{ type: "content_block_start", index: 2, content_block: { ...call, input: {} } },
			{
				type: "content_block_delta",
				index: 2,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(call.input) },
			},
			{ type: "content_block_stop", index: 2 },
		]),
	);
	const reasoning = { ...directOptions, reasoning: Effort.High };
	const opts = { thinking: { type: "adaptive" }, output_config: { effort: "high" } };
	const assistant = await f.direct(context, reasoning);
	expect(assistant.stopReason).toBe("toolUse");
	const complete = await f.request("messages", false, opts);
	expect(complete.status).toBe(200);
	const wire = (await complete.json()) as { content: Wire[] };
	expect(wire.content).toEqual([thinking, redacted, call]);
	const chat = await f.request("chat/completions", false);
	expect(chat.status).toBe(200);
	const chatText = await chat.text();
	expect(chatText).toContain(thinking.thinking);
	expect(chatText).not.toContain(redacted.data);
	const streamed = await f.request("messages", true, opts);
	const events = frames(await streamed.text());
	expect(events).toContainEqual({
		type: "content_block_delta",
		index: 0,
		delta: { type: "signature_delta", signature: thinking.signature },
	});
	expect(events).toContainEqual({ type: "content_block_start", index: 1, content_block: redacted });
	expect(events).toContainEqual(
		expect.objectContaining({
			type: "content_block_start",
			index: 2,
			content_block: expect.objectContaining({ id: call.id }),
		}),
	);
	f.respond(anthropicEvents({ stop_reason: "end_turn" }));
	// A cold session proves full replay, rather than Anthropic thread append
	// which would send only the new tool result and hide changes to history.
	const replaySession = "00000000-0000-4000-8000-000000000736";
	await f.direct(
		{
			...context,
			messages: [
				...context.messages,
				assistant,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: tool.name,
					content: [{ type: "text", text: "42" }],
					isError: false,
					timestamp: 0,
				},
			],
		},
		{ ...reasoning, sessionId: replaySession, promptCacheKey: replaySession },
	);
	const replay = await f.request(
		"messages",
		false,
		{
			...opts,
			messages: [
				{ role: "user", content: USER },
				{ role: "assistant", content: wire.content },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "42" }] },
			],
		},
		replaySession,
	);
	expect(replay.status).toBe(200);
	await replay.text();
	const [directReplay, wireReplay] = f.sent.slice(-2);
	expect(wireReplay.body.messages).toEqual(directReplay.body.messages);
	expect(wireReplay.body.messages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				role: "assistant",
				content: [thinking, redacted, expect.objectContaining({ ...call, name: "_lookup" })],
			}),
		]),
	);
});

for (const option of [{ previous_response_id: "resp_saved" }, { store: true }]) {
	test(`Responses rejects ${Object.keys(option)[0]} before calling upstream`, async () => {
		await using f = await fixture(anthropic, ANTHROPIC_KEY, anthropicEvents({ stop_reason: "end_turn" }));
		const response = await f.request("responses", false, option);
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("send full context");
		expect(f.sent).toHaveLength(0);
	});
}

const usage = { input_tokens: 12, output_tokens: 4, total_tokens: 16 };
const refusalPart = { type: "refusal", refusal: "I cannot do that." };
const ordinaryPart = { type: "output_text", text: "A note: ", annotations: [] };
const reasoningItem = { type: "reasoning", id: "rs_fidelity", summary: [], encrypted_content: "opaque-codex-blob" };
const messageItem = {
	type: "message",
	id: "msg_fidelity",
	status: "completed",
	role: "assistant",
	content: [ordinaryPart, refusalPart],
};
const codexOutput: Wire[] = [
	{ type: "response.output_item.added", output_index: 0, item: { ...reasoningItem, encrypted_content: undefined } },
	{ type: "response.output_item.done", output_index: 0, item: reasoningItem },
	{
		type: "response.output_item.added",
		output_index: 1,
		item: { ...messageItem, status: "in_progress", content: [] },
	},
	{ type: "response.content_part.added", output_index: 1, content_index: 0, part: { ...ordinaryPart, text: "" } },
	{ type: "response.output_text.delta", output_index: 1, content_index: 0, delta: ordinaryPart.text },
	{ type: "response.content_part.added", output_index: 1, content_index: 1, part: { ...refusalPart, refusal: "" } },
	{ type: "response.refusal.delta", output_index: 1, content_index: 1, delta: refusalPart.refusal },
	{ type: "response.output_item.done", output_index: 1, item: messageItem },
	{ type: "response.completed", response: { id: "resp_fidelity", status: "completed", usage } },
];

for (const stream of [false, true]) {
	test(`Responses ${stream ? "SSE" : "JSON"} keeps Codex encrypted reasoning and native refusal parts, including replay`, async () => {
		await using f = await fixture(codex, CODEX_KEY, codexOutput);
		const assistant = await f.direct();
		const response = await f.request("responses", stream);
		const data = await response.text();
		expect(response.status).toBe(200);
		const output = expect.arrayContaining([
			expect.objectContaining(reasoningItem),
			expect.objectContaining(messageItem),
		]);
		if (stream) {
			const events = frames(data);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "response.output_text.delta", content_index: 0, delta: ordinaryPart.text }),
			);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "response.refusal.delta", content_index: 1, delta: refusalPart.refusal }),
			);
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "response.output_item.done",
					item: expect.objectContaining(reasoningItem),
				}),
			);
			expect(events).toContainEqual(
				expect.objectContaining({ type: "response.completed", response: expect.objectContaining({ output }) }),
			);
		} else {
			expect(JSON.parse(data)).toMatchObject({ status: "completed", output });
		}
		const followup = { role: "user", content: "Continue" } as const;
		await f.direct({ ...context, messages: [...context.messages, assistant, { ...followup, timestamp: 1 }] });
		const replay = await f.request("responses", false, {
			input: [
				{ role: "user", content: [{ type: "input_text", text: USER }] },
				reasoningItem,
				messageItem,
				{ role: "user", content: [{ type: "input_text", text: followup.content }] },
			],
		});
		expect(replay.status).toBe(200);
		await replay.text();
		const [directReplay, wireReplay] = f.sent.slice(-2);
		expect(wireReplay.auth).toBe(directReplay.auth);
		expect(wireReplay.body.input).toEqual(directReplay.body.input);
		expect(wireReplay.body.input).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "reasoning", encrypted_content: reasoningItem.encrypted_content }),
				expect.objectContaining({ type: "message", content: [ordinaryPart, refusalPart] }),
			]),
		);
	});

	for (const reason of ["max_output_tokens", "content_filter"]) {
		test(`Responses ${stream ? "SSE" : "JSON"} distinguishes Codex ${reason} from other incomplete stops`, async () => {
			await using f = await fixture(codex, CODEX_KEY, [
				...codexOutput.slice(2, 5),
				{ type: "response.output_item.done", output_index: 1, item: { ...messageItem, content: [ordinaryPart] } },
				{
					type: "response.incomplete",
					response: { id: "resp_incomplete", status: "incomplete", incomplete_details: { reason }, usage },
				},
			]);
			const response = await f.request("responses", stream);
			const data = await response.text();
			expect(response.status).toBe(200);
			const terminal = { status: "incomplete", incomplete_details: { reason } };
			if (stream)
				expect(frames(data)).toContainEqual(
					expect.objectContaining({ type: "response.incomplete", response: expect.objectContaining(terminal) }),
				);
			else expect(JSON.parse(data)).toMatchObject(terminal);
		});
	}
}

test("NeoPi using the Chat gateway recovers the refusal kind rather than generic content_filter", async () => {
	const details = { type: "refusal", category: "reasoning_extraction", explanation: "An upstream diagnostic." };
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "refusal", stop_details: details }, []),
	);
	const chat = buildModel({
		id: `anthropic/${anthropic.id}`,
		name: "Gateway Chat",
		api: "openai-completions",
		provider: "openai",
		baseUrl: `${f.url}/v1`,
		reasoning: false,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const result = await completeSimple(chat, { messages: context.messages }, { maxTokens: MAX, apiKey: BEARER });
	expect(result).toMatchObject({
		content: [],
		stopReason: "error",
		stopDetails: details,
		errorMessage: details.explanation,
	});
});

test("a bare Chat content_filter keeps the ordinary provider error contract", async () => {
	const chat = buildModel({
		id: "gpt-4o",
		name: "Mock Chat",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://chat-upstream.test/v1",
		reasoning: false,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const chunk = {
		id: "chat-filter",
		object: "chat.completion.chunk",
		model: chat.id,
		created: 1,
		choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }],
	};
	const result = await completeSimple(
		chat,
		{ messages: context.messages },
		{
			apiKey: "fake-provider-key",
			fetch: async () =>
				new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				}),
		},
	);
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe("Provider finish_reason: content_filter");
	expect(result.stopDetails).toBeUndefined();
});

function chatModel(id = "gpt-4o"): Model<"openai-completions"> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
}

function chatEvents(...deltas: Wire[]): Wire[] {
	return [...deltas, {}].map((delta, index) => ({
		id: "chatcmpl-fidelity",
		object: "chat.completion.chunk",
		created: 0,
		choices: [{ index: 0, delta, finish_reason: index === deltas.length ? "stop" : null }],
	}));
}

test("Responses SSE item completion agrees with terminal output after a separate Chat refusal block", async () => {
	await using f = await fixture(
		chatModel(),
		"fixture-chat-key",
		chatEvents({ content: ordinaryPart.text }, { refusal: refusalPart.refusal }),
	);
	const response = await f.request("responses", true);
	const data = await response.text();
	expect(response.status).toBe(200);
	const events = frames(data);
	expect(
		events.filter(event => event.type === "response.output_text.delta" || event.type === "response.refusal.delta"),
	).toEqual([
		expect.objectContaining({ type: "response.output_text.delta", content_index: 0, delta: ordinaryPart.text }),
		expect.objectContaining({ type: "response.refusal.delta", content_index: 1, delta: refusalPart.refusal }),
	]);
	const content = [ordinaryPart, refusalPart];
	expect(events).toContainEqual(
		expect.objectContaining({ type: "response.output_item.done", item: expect.objectContaining({ content }) }),
	);
	expect(events).toContainEqual(
		expect.objectContaining({
			type: "response.completed",
			response: expect.objectContaining({ output: [expect.objectContaining({ content })] }),
		}),
	);
});

test("Chat SSE sends refusal found only in a Responses output-item snapshot", async () => {
	await using f = await fixture(codex, CODEX_KEY, [
		codexOutput[2],
		{ type: "response.output_item.done", output_index: 1, item: { ...messageItem, content: [refusalPart] } },
		codexOutput.at(-1)!,
	]);
	const response = await f.request("chat/completions", true);
	const data = await response.text();
	expect(response.status).toBe(200);
	expect(frames(data).slice(-2)).toEqual([
		expect.objectContaining({
			choices: [expect.objectContaining({ delta: { refusal: refusalPart.refusal }, finish_reason: null })],
		}),
		expect.objectContaining({ choices: [expect.objectContaining({ finish_reason: "content_filter" })] }),
	]);
});

for (const id of ["o3", "o4-mini"]) {
	test(`Chat and pi-native ingress do not forward unsupported stop for ${id}`, async () => {
		await using f = await fixture(chatModel(id), "fixture-chat-key", chatEvents({ content: "Result." }));
		for (const route of ["chat/completions", "pi/stream"] as const) {
			const response = await f.request(route, false);
			expect(response.status).toBe(200);
			await response.text();
		}
		expect(f.sent).toHaveLength(2);
		for (const request of f.sent) expect(request.body).not.toHaveProperty("stop");
	});
}

function claudeSignature(issuer: string): string {
	const model = Buffer.from(issuer);
	const header = [0x32, model.length, ...model];
	const envelope = [0x0a, header.length, ...header];
	return Buffer.from([0x08, 0x03, 0x12, envelope.length, ...envelope]).toString("base64");
}

test("Claude replay keeps signed thinking on its issuing account and strips it on a sibling", async () => {
	const otherKey = "sk-ant-oat01-fidelity-sibling";
	const signed = { type: "thinking", thinking: "Plan using the tool.", signature: "cred_a_signature" };
	const redacted = { type: "redacted_thinking", data: "only_credential_a" };
	const call = { type: "tool_use", id: "toolu_provenance", name: "lookup", input: { n: 42 } };
	await using f = await fixture(
		anthropic,
		ANTHROPIC_KEY,
		anthropicEvents({ stop_reason: "tool_use" }, [
			{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: signed.thinking } },
			{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: signed.signature } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: redacted },
			{ type: "content_block_stop", index: 1 },
			{ type: "content_block_start", index: 2, content_block: call },
			{ type: "content_block_stop", index: 2 },
		]),
		{ secondKey: otherKey },
	);
	const [accountA, accountB] = f.credentials;
	const options = { ...directOptions, reasoning: Effort.High };
	const first = await f.request("pi/stream", false, { options });
	expect(first.status).toBe(200);
	const native = (await first.json()) as { message: AssistantMessage };
	expect(native.message).not.toHaveProperty("credentialId");
	expect(native.message.content).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ type: "thinking", thinkingSignature: signed.signature }),
			{ type: "redactedThinking", data: redacted.data },
		]),
	);
	f.respond(anthropicEvents({ stop_reason: "end_turn" }));
	const followup: Context = {
		...context,
		messages: [
			...context.messages,
			native.message,
			{
				role: "toolResult",
				toolCallId: call.id,
				toolName: tool.name,
				content: [{ type: "text", text: "42" }],
				isError: false,
				timestamp: 1,
			},
		],
	};
	const messages = [
		{ role: "user", content: USER },
		{ role: "assistant", content: [signed, redacted, call] },
		{ role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "42" }] },
	];
	for (const route of ["pi/stream", "messages"] as const) {
		for (const [index, account] of [accountA, accountB].entries()) {
			const session = `cold-${route}-${index}`;
			const body =
				route === "pi/stream"
					? { context: followup, options: { ...options, sessionId: session } }
					: { messages, thinking: { type: "adaptive" }, output_config: { effort: "high" } };
			const response = await f.request(route, false, body, session, false, account.id);
			expect(response.status).toBe(200);
			await response.text();
			const request = f.sent.at(-1)!;
			const json = JSON.stringify(request.body.messages);
			expect(json).toContain(call.id);
			if (index === 0) {
				expect(request.auth).toBe(`Bearer ${ANTHROPIC_KEY}`);
				expect(json).toContain(signed.signature);
				expect(json).toContain(redacted.data);
			} else {
				expect(request.auth).toBe(`Bearer ${otherKey}`);
				expect(json).not.toContain(signed.signature);
				expect(json).not.toContain(redacted.data);
			}
		}
	}
});

test("Responses cannot replay unissued reasoning or borrow a sibling deployment's provenance", async () => {
	const other = { ...codex, baseUrl: "https://other-codex.test/backend-api" };
	await using f = await fixture(codex, CODEX_KEY, codexOutput, { otherDeployment: other });
	const first = await f.request("responses", false);
	expect(first.status).toBe(200);
	await first.text();
	const resultText = "Safe earlier output.";
	const functionCall = {
		type: "function_call",
		name: "lookup",
		call_id: "call_provenance",
		arguments: JSON.stringify({ n: 42 }),
	};
	const input = [
		{ role: "user", content: USER },
		reasoningItem,
		{ ...messageItem, content: [{ type: "output_text", text: resultText }] },
		functionCall,
		{ type: "function_call_output", call_id: functionCall.call_id, output: "42" },
		{ role: "user", content: "Continue" },
	];
	for (const [fields, forbidden] of [
		[{ model: "alternate-deployment", input }, reasoningItem.encrypted_content],
		[
			{
				input: [
					{
						...reasoningItem,
						encrypted_content: "unissued_blob",
						summary: [{ type: "summary_text", text: "Safe summary" }],
					},
					...input.slice(2),
				],
			},
			"unissued_blob",
		],
	] as const) {
		const response = await f.request("responses", false, fields);
		expect(response.status).toBe(200);
		await response.text();
		const request = f.sent.at(-1)!;
		if ("model" in fields) expect(request.url.startsWith(other.baseUrl)).toBe(true);
		const json = JSON.stringify(request.body.input);
		expect(json).toContain(resultText);
		expect(json).toContain(functionCall.call_id);
		expect(json).not.toContain(forbidden);
	}
});

async function nativeTurn(response: Response): Promise<AssistantMessage> {
	expect(response.status).toBe(200);
	const result = (await response.json()) as { message: AssistantMessage };
	return result.message;
}

function continueNative(prior: AssistantMessage): Context {
	return {
		...context,
		messages: [...context.messages, prior, { role: "user", content: "Continue", timestamp: 1 }],
	};
}

test("pi-native replay preserves a signature-only Gemini thought on the same Google route", async () => {
	const model = buildModel({
		id: "gemini-3-pro-preview",
		name: "Gemini 3 Pro Preview",
		api: "google-generative-ai",
		provider: "google",
		baseUrl: "https://generativelanguage.googleapis.com",
		reasoning: true,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});
	const key = "fake-google-fidelity-key";
	const thought = { thought: true, text: "", thoughtSignature: "QUJDRA==" };
	const parts = [{ text: "Answer" }, thought, { text: " with context." }];
	await using f = await fixture(model, key, [
		{ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] },
	]);
	const prior = await nativeTurn(await f.request("pi/stream", false));
	expect(prior.stopReason).toBe("stop");
	expect(prior.content).toContainEqual(
		expect.objectContaining({ type: "thinking", thinking: "", thinkingSignature: thought.thoughtSignature }),
	);
	const next = await f.request("pi/stream", false, { context: continueNative(prior) }, "google-cold-replay");
	expect((await nativeTurn(next)).stopReason).toBe("stop");
	expect(f.sent).toHaveLength(2);
	expect(f.sent[0].url).toContain(`/models/${model.id}:streamGenerateContent`);
	expect(f.sent[1].url).toBe(f.sent[0].url);
	expect(f.sent.map(request => request.googleKey)).toEqual([key, key]);
	expect(f.sent[1].body.contents).toContainEqual({ role: "model", parts });
});

for (const [id, requestModelId, wireModelId, replayAllowed] of [
	["claude-sonnet-4-6", undefined, "claude-sonnet-4-6", false],
	["gemini-2.5-pro", "gemini-2.5-pro-unreviewed", "gemini-2.5-pro-unreviewed", false],
	["gemini-3-pro", "gemini-3-pro-high", "gemini-3-pro-high", true],
] as const) {
	test(`pi-native Antigravity ${wireModelId} ${replayAllowed ? "preserves" : "strips"} signed thought replay`, async () => {
		setUnpausedProviders(["google-antigravity"]);
		try {
			await withEnv({ PI_AI_ANTIGRAVITY_VERSION: "2.26.0" }, async () => {
				const model = buildModel({
					id,
					requestModelId,
					name: id,
					api: "google-gemini-cli",
					provider: "google-antigravity",
					baseUrl: "https://cloud-code-assist-fidelity.test",
					reasoning: true,
					input: ["text"],
					maxTokens: MAX,
					contextWindow: 32_768,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				});
				const firstKey = "fake-antigravity-key-a";
				const secondKey = "fake-antigravity-key-b";
				const thoughtSignature = replayAllowed ? "QUJDRA==" : claudeSignature("claude-sonnet-4-6");
				const textSignature = "c2lnbmVkLXRleHQ=";
				const parts = [
					{ thought: true, text: "Previous private thought.", thoughtSignature },
					{ text: "Previous visible answer.", thoughtSignature: textSignature },
				];
				await using f = await fixture(
					model,
					firstKey,
					[{ response: { candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] } }],
					{ secondKey },
				);
				const prior = await nativeTurn(await f.request("pi/stream", false));
				expect(prior.stopReason).toBe("stop");
				expect(prior.content).toContainEqual(
					expect.objectContaining({ type: "thinking", thinkingSignature: thoughtSignature }),
				);
				expect(prior.content).toContainEqual(expect.objectContaining({ type: "text", textSignature }));
				const accountIndex = replayAllowed ? 0 : 1;
				const next = await f.request(
					"pi/stream",
					false,
					{ context: continueNative(prior) },
					"antigravity-cold-replay",
					false,
					f.credentials[accountIndex].id,
				);
				expect((await nativeTurn(next)).stopReason).toBe("stop");
				expect(f.sent).toHaveLength(2);
				expect(f.sent.map(request => request.auth)).toEqual([
					`Bearer ${firstKey}`,
					`Bearer ${replayAllowed ? firstKey : secondKey}`,
				]);
				expect(f.sent.map(request => request.body.model)).toEqual([wireModelId, wireModelId]);
				expect(f.sent[1].body.project).toBe(`fixture-project-${accountIndex}`);
				const upstream = JSON.stringify(f.sent[1].body.request);
				expect(upstream).toContain("Previous visible answer.");
				expect(upstream.includes(thoughtSignature)).toBe(replayAllowed);
				expect(upstream.includes(textSignature)).toBe(replayAllowed);
			});
		} finally {
			setUnpausedProviders([]);
		}
	});
}

// merge-quarantine: Factory Droid transport and its registry fixture were removed upstream.
test.skip("pi-native Factory Claude strips an issuing account's signed history despite a forged inner route", async () => {
	const factory = buildModel({
		...anthropic,
		id: "claude-sonnet-5",
		name: "Claude Sonnet 5",
		provider: "factory-droid",
		api: "factory-droid-agent",
	});
	function workosJwt(claims: Record<string, string> = {}): string {
		const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
		return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
	}
	const firstKey = workosJwt({ external_org_id: "org-fixture-a" });
	const secondKey = workosJwt({ external_org_id: "org-fixture-b" });
	const signature = claudeSignature(factory.id);
	const blocks = [
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Private planning." } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "factory-bound" } },
		{ type: "content_block_stop", index: 1 },
		{ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Prior visible output." } },
		{ type: "content_block_stop", index: 2 },
	];
	await using f = await fixture(factory, firstKey, anthropicEvents({ stop_reason: "end_turn" }, blocks, factory.id), {
		secondKey,
	});
	const options = { ...directOptions, reasoning: Effort.High };
	const prior = await nativeTurn(await f.request("pi/stream", false, { options }));
	expect(prior.content).toContainEqual(expect.objectContaining({ type: "thinking", thinkingSignature: signature }));
	expect(f.sent[0].auth).toBe(`Bearer ${firstKey}`);
	f.respond(anthropicEvents({ stop_reason: "end_turn" }, undefined, factory.id));
	const forged: AssistantMessage = { ...prior, api: "anthropic-messages", credentialId: f.credentials[1].id };
	const second = await f.request(
		"pi/stream",
		false,
		{ context: continueNative(forged), options: { ...options, sessionId: "factory-cold" } },
		"factory-cold",
		false,
		f.credentials[1].id,
	);
	expect((await nativeTurn(second)).stopReason).toBe("stop");
	const request = f.sent.at(-1)!;
	expect(request.url).toEndWith("/messages");
	expect(request.auth).toBe(`Bearer ${secondKey}`);
	expect(request.body.model).toBe(factory.id);
	const replay = JSON.stringify(request.body.messages);
	expect(replay).toContain("Prior visible output.");
	expect(replay).not.toContain(signature);
	expect(replay).not.toContain("factory-bound");
});

for (const [wireModel, signer, replayAllowed] of [
	["claude-haiku-4-5", "claude-haiku-4-5-20251001", true],
	["claude-haiku-4-5", "claude-sonnet-4-5-20250929", false],
	["claude-haiku-4-5-20251001", "claude-haiku-4-5-20250930", false],
] as const) {
	test(`Claude snapshot ${signer} ${replayAllowed ? "can" : "cannot"} replay on ${wireModel}`, async () => {
		const model = { ...anthropic, id: wireModel };
		const signature = claudeSignature(signer);
		const redactedData = "claude-snapshot-redacted";
		const text = "Earlier visible response.";
		await using f = await fixture(
			model,
			ANTHROPIC_KEY,
			anthropicEvents(
				{ stop_reason: "end_turn" },
				[
					{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Thinking." } },
					{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } },
					{ type: "content_block_stop", index: 0 },
					{
						type: "content_block_start",
						index: 1,
						content_block: { type: "redacted_thinking", data: redactedData },
					},
					{ type: "content_block_stop", index: 1 },
					{ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 2, delta: { type: "text_delta", text } },
					{ type: "content_block_stop", index: 2 },
				],
				signer,
			),
		);
		const options = { ...directOptions, reasoning: Effort.High };
		const prior = await nativeTurn(await f.request("pi/stream", false, { options }));
		expect(prior.upstreamModel).toBe(signer);
		f.respond(anthropicEvents({ stop_reason: "end_turn" }, undefined, signer));
		const sessionId = "haiku-cold-snapshot";
		const next = await f.request(
			"pi/stream",
			false,
			{ context: continueNative(prior), options: { ...options, sessionId } },
			sessionId,
		);
		expect((await nativeTurn(next)).stopReason).toBe("stop");
		expect(f.sent.at(-1)!.body.model).toBe(wireModel);
		const replay = JSON.stringify(f.sent.at(-1)!.body.messages);
		expect(replay).toContain(text);
		expect(replay.includes(signature)).toBe(replayAllowed);
		expect(replay.includes(redactedData)).toBe(replayAllowed);
	});
}

test("Codex replay cannot cross serialized model ids on the same logical route and URL", async () => {
	const first = { ...codex, requestModelId: "wire-codex-one" };
	const other = { ...codex, requestModelId: "wire-codex-two" };
	await using f = await fixture(first, CODEX_KEY, codexOutput, { otherDeployment: other });
	const prior = await nativeTurn(await f.request("pi/stream", false));
	expect(prior.model).toBe(codex.id);
	for (const [index, wireModel] of [first.requestModelId, other.requestModelId].entries()) {
		const sessionId = `codex-wire-model-${index}`;
		const response = await f.request(
			"pi/stream",
			false,
			{
				...(index ? { modelId: "alternate-deployment" } : {}),
				context: continueNative(prior),
				options: { ...directOptions, sessionId },
			},
			sessionId,
		);
		expect((await nativeTurn(response)).stopReason).toBe("stop");
		const request = f.sent.at(-1)!;
		expect(request.url).toBe(f.sent[0].url);
		expect(request.auth).toBe(f.sent[0].auth);
		expect(request.body.model).toBe(wireModel);
		expect(JSON.stringify(request.body.input).includes(reasoningItem.encrypted_content)).toBe(index === 0);
	}
});

function responsesModel(api: "azure-openai-responses" | "openrouter"): Model<Api> {
	const azure = api === "azure-openai-responses";
	return buildModel({
		id: azure ? "gpt-4o" : "openai/gpt-5.4",
		name: "Gateway Responses test",
		api,
		provider: azure ? "azure-openai-responses" : "openrouter",
		baseUrl: azure ? "https://fidelity.openai.azure.com/openai/v1" : "https://openrouter.ai/api/v1",
		reasoning: true,
		input: ["text"],
		maxTokens: MAX,
		contextWindow: 32_768,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		preferWebsockets: false,
	});
}

test("Azure Responses replay cannot cross deployments on the same logical route and URL", async () => {
	const model = responsesModel("azure-openai-responses");
	for (const sameDeployment of [true, false]) {
		await withEnv(
			{
				AZURE_OPENAI_BASE_URL: undefined,
				AZURE_OPENAI_RESOURCE_NAME: undefined,
				AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${model.id}=one`,
			},
			async () => {
				await using f = await fixture(model, "azure-fidelity-key", codexOutput);
				const prior = await nativeTurn(await f.request("pi/stream", false));
				expect(prior.stopReason).toBe("stop");
				expect(f.sent[0].body.model).toBe("one");
				const deployment = sameDeployment ? "one" : "two";
				await withEnv({ AZURE_OPENAI_DEPLOYMENT_NAME_MAP: `${model.id}=${deployment}` }, async () => {
					const sessionId = `azure-${deployment}`;
					const response = await f.request(
						"pi/stream",
						false,
						{ context: continueNative(prior), options: { ...directOptions, sessionId } },
						sessionId,
					);
					expect((await nativeTurn(response)).stopReason).toBe("stop");
					const next = f.sent.at(-1)!;
					expect(next.url).toBe(f.sent[0].url);
					expect(next.body.model).toBe(deployment);
					expect(JSON.stringify(next.body.input).includes(reasoningItem.encrypted_content)).toBe(sameDeployment);
				});
			},
		);
	}
});

test("pi-native OpenRouter Responses replays the native item only on the same wire route", async () => {
	await withEnv({ PI_OPENROUTER_RESPONSES: "1" }, async () => {
		const model = responsesModel("openrouter");
		await using f = await fixture(model, "openrouter-fidelity-key", codexOutput);
		const prior = await nativeTurn(await f.request("pi/stream", false));
		expect(prior.api).toBe("openrouter");
		expect(prior.stopReason).toBe("stop");
		expect(JSON.stringify(prior.providerPayload)).toContain(reasoningItem.encrypted_content);
		for (const variant of [undefined, "nitro"]) {
			const sessionId = `openrouter-${variant ?? "default"}`;
			const response = await f.request(
				"pi/stream",
				false,
				{
					context: continueNative(prior),
					options: { ...directOptions, openrouterVariant: variant, sessionId },
				},
				sessionId,
			);
			expect((await nativeTurn(response)).stopReason).toBe("stop");
			const next = f.sent.at(-1)!;
			expect(next.url).toBe("https://openrouter.ai/api/v1/responses");
			expect(next.auth).toBe(f.sent[0].auth);
			expect(next.body.model).toBe(variant ? `${model.id}:${variant}` : model.id);
			expect(JSON.stringify(next.body.input).includes(reasoningItem.encrypted_content)).toBe(!variant);
		}
	});
});

test("actual Responses request redacts native refusal parts, including a token split between parts", async () => {
	await using f = await fixture(codex, CODEX_KEY, codexOutput);
	const prior = await f.direct();
	const token = "ghp_AbCd1234EfGh5678IjKl9012MnOp3456QrSt";
	await withCredentialRedaction(true, () =>
		f.direct({
			...context,
			messages: [
				...context.messages,
				{
					...prior,
					providerPayload: undefined,
					content: [
						{
							type: "text",
							text: `Refusal: ${token}`,
							refusalParts: [{ type: "refusal", refusal: `Refusal: ${token}` }],
						},
						{
							type: "text",
							text: `Boundary: ${token}`,
							refusalParts: [
								{ type: "output_text", text: `Boundary: ${token.slice(0, 12)}`, annotations: [] },
								{ type: "refusal", refusal: token.slice(12) },
							],
						},
					],
				},
				{ role: "user", content: "Continue", timestamp: 1 },
			],
		}),
	);
	const input = JSON.stringify(f.sent.at(-1)!.body.input);
	expect(input).not.toContain(token);
	expect(input).not.toContain(token.slice(12));
	expect(input).toContain(JSON.stringify({ type: "refusal", refusal: "Refusal: [github_token_redacted]" }));
	expect(input).toContain("Boundary: [github_token_redacted]");
});
