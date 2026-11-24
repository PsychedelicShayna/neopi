import { isRecord } from "@oh-my-pi/pi-utils";
import type { Reply, Scenario } from "./scenarios";

export interface Attempt {
	path: string;
	body: Record<string, unknown>;
	status: number;
}
type Success = Exclude<Reply, { status: number }>;
export const model = "fixture-model";

function openai(reply: Success, editPreview: Promise<void>): Response {
	const events: Array<string | Promise<void>> = [];
	const chunk = (delta: object, finish: string | null = null) =>
		events.push(
			`data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
		);
	chunk({ role: "assistant" });
	if ("text" in reply) chunk({ content: reply.text });
	else
		for (const [index, call] of reply.calls.entries()) {
			chunk({
				tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "{" } }],
			});
			chunk({ tool_calls: [{ index, function: { arguments: JSON.stringify(call.args).slice(1) } }] });
			if (call.name === "edit") events.push(editPreview);
		}
	chunk({}, "text" in reply ? "stop" : "tool_calls");
	events.push(
		`data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 0, model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
		"data: [DONE]\n\n",
	);
	const encoder = new TextEncoder();
	return new Response(
		new ReadableStream({
			async start(controller) {
				try {
					for (const event of events) {
						if (typeof event === "string") controller.enqueue(encoder.encode(event));
						else await event;
					}
					controller.close();
				} catch (error) {
					controller.error(error);
				}
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function anthropic(reply: Success): Response {
	const events: string[] = [];
	const event = (type: string, fields: object) =>
		events.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
	event("message_start", {
		message: {
			id: "msg_fixture",
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 0 },
		},
	});
	if ("text" in reply) {
		event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
		event("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply.text } });
		event("content_block_stop", { index: 0 });
	} else
		for (const [index, call] of reply.calls.entries()) {
			event("content_block_start", {
				index,
				content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
			});
			event("content_block_delta", {
				index,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) },
			});
			event("content_block_stop", { index });
		}
	event("message_delta", {
		delta: { stop_reason: "text" in reply ? "end_turn" : "tool_use", stop_sequence: null },
		usage: { output_tokens: 5 },
	});
	event("message_stop", {});
	return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
}

/** The scenario advances on HTTP arrival, not on logical model calls. No request headers are retained. */
export function serve(scenario: Scenario) {
	const attempts: Attempt[] = [];
	const issues: string[] = [];
	const preview = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			if (pathname === "/v1/models")
				return Response.json({ object: "list", data: [{ id: model, object: "model", owned_by: "fixture" }] });
			const expected = scenario.wire === "openai" ? "/v1/chat/completions" : "/v1/messages";
			if (request.method !== "POST" || pathname !== expected) {
				issues.push(`unexpected ${request.method} ${pathname}`);
				return new Response("wrong fixture route", { status: 404 });
			}
			const body: unknown = await request.json();
			if (!isRecord(body)) {
				issues.push("expected object in fixture request");
				return new Response("invalid fixture request", { status: 400 });
			}
			const reply = scenario.steps[attempts.length];
			if (!reply || body.model !== model || body.stream !== true) {
				attempts.push({ path: pathname, body, status: 400 });
				issues.push(`unexpected fixture request ${attempts.length}`);
				return new Response("invalid fixture request", { status: 400 });
			}
			const status = "status" in reply ? reply.status : 200;
			attempts.push({ path: pathname, body, status });
			if ("status" in reply)
				return Response.json(
					{ type: "error", error: { type: "overloaded_error", message: "fixture retry" } },
					{ status, headers: { "retry-after-ms": "1" } },
				);
			return scenario.wire === "openai" ? openai(reply, preview.promise) : anthropic(reply);
		},
	});
	const base = `http://127.0.0.1:${server.port}`;
	const modelsYaml = `providers:\n  fixture:\n    baseUrl: ${base}${scenario.wire === "openai" ? "/v1" : ""}\n    api: ${scenario.wire === "openai" ? "openai-completions" : "anthropic-messages"}\n    auth: none\n    models:\n      - id: ${model}\n        name: Fixture model\n        reasoning: false\n`;
	return { server, attempts, issues, modelsYaml, releaseEditPreview: preview.resolve };
}
