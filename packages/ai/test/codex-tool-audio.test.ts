import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { convertMessages as convertGoogleMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import {
	buildTransformedCodexRequestBody,
	type OpenAICodexResponsesOptions,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { convertMessages as convertCompletionsMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { NON_AUDIO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type {
	AssistantMessage,
	AudioContent,
	Context,
	ImageContent,
	Message,
	Model,
	TextContent,
	UserContentBlock,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const AUDIO_BYTES = "UklGRkZBS0VBVURJTw==";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const audio: AudioContent = { type: "audio", data: AUDIO_BYTES, mimeType: "audio/wav", durationSeconds: 2 };
const image: ImageContent = { type: "image", data: PNG, mimeType: "image/png" };
const text = (value: string): TextContent => ({ type: "text", text: value });

const wireAudio = { type: "input_audio", audio_url: `data:audio/wav;base64,${AUDIO_BYTES}` };
const wireImage = expect.objectContaining({ type: "input_image", image_url: `data:image/png;base64,${PNG}` });
const wireText = (value: string) => ({ type: "input_text", text: value });

const astra = getBundledModel("openai-codex", "gpt-6.3-astra") as Model<"openai-codex-responses">;

function toolContext(model: Model, content: UserContentBlock[]): Context {
	const call: AssistantMessage = {
		role: "assistant",
		content: [{ type: "toolCall", id: "call_1", name: "video_read", arguments: { path: "clip.mp4" } }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	};
	return {
		messages: [
			{ role: "user", content: "Watch the clip.", timestamp: 1 },
			call,
			{ role: "toolResult", toolCallId: "call_1", toolName: "video_read", content, isError: false, timestamp: 3 },
		],
	};
}

function codexBody(model: Model<"openai-codex-responses">, context: Context, options?: OpenAICodexResponsesOptions) {
	return buildTransformedCodexRequestBody(model, context, options, "cache-key");
}

async function toolOutput(model: Model<"openai-codex-responses">, content: UserContentBlock[]): Promise<unknown> {
	const { input } = await codexBody(model, toolContext(model, content));
	const outputs = (input ?? []).filter(item => item.type === "function_call_output");
	expect(outputs).toHaveLength(1);
	return outputs[0]?.output;
}

const clip: UserContentBlock[] = [text("soundtrack"), audio, text("0.000 s"), image, text("1.000 s"), image];

describe("recordings on the Codex route", () => {
	it("keeps labels, sound and frames in order inside one tool output", async () => {
		expect(await toolOutput(astra, clip)).toEqual([
			wireText("soundtrack"),
			wireAudio,
			wireText("0.000 s"),
			wireImage,
			wireText("1.000 s"),
			wireImage,
		]);
	});

	it("sends a result that is only a recording", async () => {
		expect(await toolOutput(astra, [audio])).toEqual([wireAudio]);
	});

	it("folds a replayed output whose call is gone into text without the recording's bytes", async () => {
		const replayed: Message = {
			role: "user",
			content: "summary",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai-codex",
				items: [{ type: "function_call_output", call_id: "call_9", output: [wireText("soundtrack"), wireAudio] }],
			},
			timestamp: 1,
		};
		const json = JSON.stringify((await codexBody(astra, { messages: [replayed] })).input);
		expect(json).toContain("[Previous tool result; call_id=call_9]");
		expect(json).toContain("soundtrack");
		expect(json).toContain("[audio omitted]");
		expect(json).not.toContain(AUDIO_BYTES);
	});

	it("changes nothing but the service tier for Fast", async () => {
		const context = toolContext(astra, clip);
		const standard = await codexBody(astra, context);
		const { service_tier, ...fast } = await codexBody(astra, context, { serviceTier: "priority" });
		expect(service_tier).toBe("priority");
		expect(standard.service_tier).toBeUndefined();
		expect(fast).toEqual(standard);
	});

	it.each(["user", "developer"] as const)("sends a %s message's recording in content order", async role => {
		const { input } = await codexBody(astra, {
			messages: [{ role, content: [text("before"), image, audio, text("after")], timestamp: 1 }],
		});
		expect(input?.find(item => item.role === role)?.content).toEqual([
			wireText("before"),
			wireImage,
			wireAudio,
			wireText("after"),
		]);
	});

	it("sends a user message that is only a recording", async () => {
		const { input } = await codexBody(astra, { messages: [{ role: "user", content: [audio], timestamp: 1 }] });
		expect(input?.find(item => item.role === "user")?.content).toEqual([wireAudio]);
	});
});

describe("recordings on every other route", () => {
	const deaf = getBundledModel("openai-codex", "gpt-6.2-astra") as Model<"openai-codex-responses">;
	const spoken: Message = { role: "user", content: [text("listen"), audio], timestamp: 4 };

	function withSpoken(context: Context): Context {
		return { ...context, messages: [...context.messages, spoken] };
	}

	/** One note per recording: the tool result's and the user's. */
	function expectNotes(wire: unknown): void {
		const json = JSON.stringify(wire);
		expect(json).not.toContain(AUDIO_BYTES);
		expect(json).not.toContain("input_audio");
		expect(json.split(NON_AUDIO_PLACEHOLDER)).toHaveLength(3);
	}

	it("gives a Codex model without audio input a note where each recording was", async () => {
		expectNotes((await codexBody(deaf, withSpoken(toolContext(deaf, clip)))).input);
		expect(await toolOutput(deaf, clip)).toEqual([
			wireText("soundtrack"),
			wireText(NON_AUDIO_PLACEHOLDER),
			wireText("0.000 s"),
			wireImage,
			wireText("1.000 s"),
			wireImage,
		]);
	});

	it("strips recordings from replayed Codex history after a switch to a model without audio input", async () => {
		const replayed: Message = {
			role: "user",
			content: "summary",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: "openai-codex",
				items: [
					{ type: "message", role: "user", content: [wireText("listen"), wireAudio] },
					{ type: "function_call", call_id: "call_9", name: "video_read", arguments: "{}" },
					{ type: "function_call_output", call_id: "call_9", output: [wireAudio] },
				],
			},
			timestamp: 1,
		};
		expectNotes((await codexBody(deaf, { messages: [replayed] })).input);
		expect(JSON.stringify((await codexBody(astra, { messages: [replayed] })).input).split(AUDIO_BYTES)).toHaveLength(
			3,
		);
	});

	it("gives Anthropic models the note", () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5") as Model<"anthropic-messages">;
		expectNotes(convertAnthropicMessages(withSpoken(toolContext(model, clip)).messages, model, false));
	});

	it("gives Gemini models the note", () => {
		const model = getBundledModel("google", "gemini-2.5-flash") as Model<"google-generative-ai">;
		expectNotes(convertGoogleMessages(model, withSpoken(toolContext(model, clip))));
	});

	it("gives Chat Completions models the note even when they declare audio input", () => {
		const model = buildModel({
			id: "hears-everything",
			name: "Hears everything",
			api: "openai-completions",
			provider: "custom",
			baseUrl: "https://example.invalid/v1",
			reasoning: false,
			input: ["text", "image", "audio"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4_096,
		});
		expectNotes(convertCompletionsMessages(model, withSpoken(toolContext(model, clip)), model.compat));
	});
});
