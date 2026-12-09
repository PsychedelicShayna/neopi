/**
 * A scripted provider for tests of the model wire. No network, no profile,
 * no stored credential: each model id answers from this file.
 */
import { registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions, ToolCall } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";

export const FIXTURE_API = "neocore-fixture";
export const FIXTURE_PROVIDER = "fixture";

/** What the scripted provider saw, reported through `/healthz`. */
export const seen = { requests: 0, aborted: 0, floodChars: 0, lastContext: undefined as Context | undefined };

const FAILURES: Record<string, { errorMessage: string; errorStatus?: number }> = {
	"fail-retry": { errorMessage: "503 upstream overloaded, try again in 2s", errorStatus: 503 },
	"fail-limit": {
		errorMessage: "You have hit your usage limit. Your limit will reset later.",
		errorStatus: 429,
	},
	"fail-overflow": { errorMessage: "prompt is too long: 250000 tokens > 200000 maximum", errorStatus: 400 },
	"fail-fatal": { errorMessage: "invalid request: unknown field", errorStatus: 400 },
};

function model(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: FIXTURE_API,
		provider: FIXTURE_PROVIDER,
		baseUrl: "fixture://",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_768,
		compat: undefined,
		identity: classifyModel(FIXTURE_PROVIDER, id, { lenient: true }),
	};
}

export const FIXTURE_MODELS = new Map(
	["talk", "flood", "huge", "slow", "silent", ...Object.keys(FAILURES)].map(id => [
		`${FIXTURE_PROVIDER}/${id}`,
		model(id),
	]),
);

function blank(id: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: FIXTURE_API,
		provider: FIXTURE_PROVIDER,
		model: id,
		usage: {
			input: 11,
			output: 7,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 18,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1_700_000_000_000,
	};
}

/**
 * Text that never repeats. The stream pipeline in front of every provider ends
 * a reply that repeats itself as a thinking loop, so filler must vary.
 */
function varied(chars: number, seed: number): string {
	const words: string[] = [];
	let state = seed >>> 0;
	for (let length = 0; length < chars;) {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		const word = state % 7 === 0 ? `${state.toString(36)}🙂` : state.toString(36);
		words.push(word);
		length += word.length + 1;
	}
	return words.join(" ").slice(0, chars);
}

/** Text with every character class the wire must carry unchanged. */
const TALK_TEXT = `Hello <there> & "you"\n\ttab, \\ backslash, 路径, 🙂 emoji, \u2028 line separator.`;
const TALK_ARGS = { path: "specimen.txt", lines: [1, 2], note: 'quote " and é' };

async function run(
	stream: AssistantMessageEventStream,
	id: string,
	context: Context,
	options: SimpleStreamOptions | undefined,
): Promise<void> {
	const partial = blank(id);
	const signal = options?.signal;
	const aborted = (): boolean => {
		if (!signal?.aborted) return false;
		seen.aborted++;
		stream.push({
			type: "error",
			reason: "aborted",
			error: { ...partial, stopReason: "aborted", errorMessage: "Request was aborted" },
		});
		return true;
	};
	const text = async (index: number, parts: string[]): Promise<void> => {
		partial.content.push({ type: "text", text: "" });
		stream.push({ type: "text_start", contentIndex: index, partial });
		const block = partial.content[index];
		for (const part of parts) {
			if (block?.type === "text") block.text += part;
			stream.push({ type: "text_delta", contentIndex: index, delta: part, partial });
			await Bun.sleep(0);
		}
		stream.push({
			type: "text_end",
			contentIndex: index,
			content: block?.type === "text" ? block.text : "",
			partial,
		});
	};

	stream.push({ type: "start", partial });
	const failed = FAILURES[id];
	if (failed) {
		stream.push({ type: "error", reason: "error", error: { ...partial, stopReason: "error", ...failed } });
		return;
	}
	switch (id) {
		case "talk": {
			partial.content.push({ type: "thinking", thinking: "" });
			stream.push({ type: "thinking_start", contentIndex: 0, partial });
			const thinking = partial.content[0];
			for (const part of ["weigh ", "the ", "options"]) {
				if (thinking?.type === "thinking") thinking.thinking += part;
				stream.push({ type: "thinking_delta", contentIndex: 0, delta: part, partial });
			}
			stream.push({ type: "thinking_end", contentIndex: 0, content: "weigh the options", partial });
			// One delta longer than a frame, so the encoder has to cut it.
			await text(1, [TALK_TEXT.slice(0, 9), TALK_TEXT.slice(9), varied(150_000, 1)]);
			const call: ToolCall = { type: "toolCall", id: "call_fixture_1", name: "read", arguments: {} };
			partial.content.push(call);
			stream.push({ type: "toolcall_start", contentIndex: 2, partial });
			const raw = JSON.stringify(TALK_ARGS);
			for (const part of [raw.slice(0, 7), raw.slice(7, 20), raw.slice(20)]) {
				stream.push({ type: "toolcall_delta", contentIndex: 2, delta: part, partial });
			}
			call.arguments = TALK_ARGS;
			stream.push({ type: "toolcall_end", contentIndex: 2, toolCall: call, partial });
			partial.stopReason = "toolUse";
			stream.push({ type: "done", reason: "toolUse", message: partial });
			return;
		}
		case "flood": {
			// Produces until it is stopped; a reader that falls behind has to be cut off.
			partial.content.push({ type: "text", text: "" });
			stream.push({ type: "text_start", contentIndex: 0, partial });
			for (let round = 1; ; round++) {
				if (aborted()) return;
				const part = varied(16 * 1024, round);
				seen.floodChars += part.length;
				stream.push({ type: "text_delta", contentIndex: 0, delta: part, partial });
				await Bun.sleep(1);
			}
		}
		case "huge": {
			// A complete reply larger than any limit a test sets.
			partial.content.push({ type: "text", text: varied(3 << 20, 7) });
			stream.push({ type: "done", reason: "stop", message: partial });
			return;
		}
		case "slow":
		case "silent": {
			// Says one thing (or nothing), then waits to be stopped.
			if (id === "slow") await text(0, ["waiting"]);
			while (!signal?.aborted) await Bun.sleep(5);
			aborted();
			return;
		}
		default:
			seen.lastContext = context;
			await text(0, ["unscripted model"]);
			stream.push({ type: "done", reason: "stop", message: partial });
	}
}

/** Registers the scripted provider with pi-ai's stream dispatch. */
export function registerFixtureApi(): void {
	registerCustomApi(FIXTURE_API, (requested, context, options) => {
		const stream = new AssistantMessageEventStream();
		seen.requests++;
		seen.lastContext = context;
		void run(stream, requested.id, context, options).catch(error => stream.fail(error));
		return stream;
	});
}
