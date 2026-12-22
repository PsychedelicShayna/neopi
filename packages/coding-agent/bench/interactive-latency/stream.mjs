// Synthetic OpenAI-compatible loopback fixture for probe.py.
// Usage: bun stream.mjs LOG_PATH PORT
// Runs inside the probe's private network namespace. It never records request
// content: marks carry only a fixed event name, a timestamp and whether the
// requested model was the synthetic "echo" model.
//
// A foreground turn is a streamed request whose final message is the user's
// typed prompt, optionally preceded by NeoPi's separate system reminders.
// The prompt must be exactly `hillturnN`. Auxiliary calls that quote the
// prompt (a title request wraps it in `<user>` tags) or end on another role
// are answered but neither counted nor labelled, so their output cannot
// satisfy the probe's reply milestones.
import { appendFileSync } from "node:fs";

const [logPath, port] = process.argv.slice(2);
const mark = (event, model) =>
	appendFileSync(
		logPath,
		`${JSON.stringify({
			event,
			unixMs: performance.timeOrigin + performance.now(),
			...(model === undefined ? {} : { model: model === "echo" ? "echo" : "other" }),
		})}\n`,
	);

const encoder = new TextEncoder();
const PROMPT = /^hillturn(\d{1,3})$/;

function messageText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	for (const part of content.slice(0, -1)) {
		if (part?.type !== "text" || !/^<system-reminder>[\s\S]*<\/system-reminder>$/.test(part.text?.trim())) return "";
	}
	const last = content.at(-1);
	return last?.type === "text" && typeof last.text === "string" ? last.text : "";
}

function foregroundTurn(body) {
	if (body?.stream !== true || !Array.isArray(body.messages)) return undefined;
	const last = body.messages.at(-1);
	if (last?.role !== "user") return undefined;
	const match = PROMPT.exec(messageText(last.content).trim());
	return match ? Number(match[1]) : undefined;
}

Bun.serve({
	hostname: "127.0.0.1",
	port: Number(port),
	async fetch(req) {
		let body;
		try {
			body = await req.json();
		} catch {
			return new Response("invalid request", { status: 400 });
		}
		const prompt = foregroundTurn(body);
		const foreground = prompt !== undefined;
		if (foreground) mark(`request.${prompt}`, body.model);
		if (!body.stream)
			return Response.json({
				id: "fixture",
				object: "chat.completion",
				choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "short title" } }],
			});
		const model = body.model === "echo" ? "echo" : "other";
		const label = prompt ?? "-";
		return new Response(
			new ReadableStream({
				async start(controller) {
					const send = (delta, finish_reason = null) =>
						controller.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({
									id: "chatcmpl-fixture",
									model,
									object: "chat.completion.chunk",
									choices: [{ index: 0, delta, finish_reason }],
								})}\n\n`,
							),
						);
					send({ role: "assistant", content: `Start${label} ` });
					for (let i = 0; i < 64; i++) {
						send({ content: `word${i} ` });
						if (i % 8 === 0) await Bun.sleep(12);
					}
					send({ content: `Finish${label}` });
					send({}, "stop");
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
					if (foreground) mark(`sent.${prompt}`, body.model);
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	},
});
mark("fixture.listen");
