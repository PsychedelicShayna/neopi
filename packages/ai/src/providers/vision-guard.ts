import { $env } from "@oh-my-pi/pi-utils";
import type { Api, ImageContent, Message, Model, TextContent, UserContentBlock } from "../types";

export const NON_VISION_IMAGE_PLACEHOLDER = "[image omitted: model does not support vision]";
export const NON_AUDIO_PLACEHOLDER = "[audio omitted: this model cannot hear audio]";

/** Tool-result content for a wire that cannot carry sound: each recording becomes a note, in place. */
export function withoutAudio(content: readonly UserContentBlock[]): (TextContent | ImageContent)[] {
	return content.map(block => (block.type === "audio" ? { type: "text", text: NON_AUDIO_PLACEHOLDER } : block));
}

/**
 * Whether `model`'s serializer sends recordings in tool results. The Codex backend accepts `input_audio`
 * inside `function_call_output`; the public Responses API documents it for messages only.
 */
export function sendsToolAudioOnWire(model: Model<Api>): boolean {
	return model.api === "openai-codex-responses" && model.input.includes("audio");
}

/** `messages` as `model`'s wire can carry them: recordings stay only where {@link sendsToolAudioOnWire} holds. */
export function withoutUnsupportedAudio(messages: Message[], model: Model<Api>): Message[] {
	if (sendsToolAudioOnWire(model)) return messages;
	let output: Message[] | undefined;
	for (const [index, message] of messages.entries()) {
		if (message.role === "assistant" || typeof message.content === "string") continue;
		if (!message.content.some(block => block.type === "audio")) continue;
		output ??= messages.slice();
		output[index] = { ...message, content: withoutAudio(message.content) };
	}
	return output ?? messages;
}

export function partitionVisionContent(
	content: ReadonlyArray<TextContent | ImageContent>,
	supportsImages: boolean,
): {
	textBlocks: TextContent[];
	imageBlocks: ImageContent[];
	omittedImages: boolean;
} {
	const textBlocks = content.filter((block): block is TextContent => block.type === "text");
	const imageBlocks = content.filter((block): block is ImageContent => block.type === "image");
	return {
		textBlocks,
		imageBlocks: supportsImages ? imageBlocks : [],
		omittedImages: !supportsImages && imageBlocks.length > 0,
	};
}

export function joinTextWithImagePlaceholder(text: string, omittedImages: boolean): string {
	const parts: string[] = [];
	if (text.length > 0) {
		parts.push(text);
	}
	if (omittedImages) {
		parts.push(NON_VISION_IMAGE_PLACEHOLDER);
	}
	return parts.join("\n");
}

/**
 * Evaluates whether an OpenAI-compatible Chat Completions model genuinely
 * supports multimodal image inputs on the wire. Defensive guards override
 * misconfigured provider descriptors or user model entries (e.g. text-only
 * DashScope Qwen SKUs, DeepSeek models) whose endpoints reject `image_url`.
 */
export function isOpenAICompletionsVisionSupported(model: Model<"openai-completions" | "openrouter">): boolean {
	if (!model.input.includes("image")) return false;
	if (model.compat.stripImageInput) return false;
	return true;
}

/**
 * Whether the transport that will carry `model` sends image content on the wire.
 *
 * The `pi-native` transport forwards the original context (images included) to
 * the gateway, which resolves its own model server-side, so the Chat
 * Completions guard below never runs client-side and the declared input
 * applies. Otherwise the OpenAI Chat Completions path applies the text-only
 * guard, as does the OpenRouter chat fallback (`PI_OPENROUTER_RESPONSES=0`,
 * which dispatches `openrouter` models through `streamOpenAICompletions`);
 * every other API ships the modalities the model declares. Callers that report
 * or gate on the wire (for example the `npi models` table) read this
 * predicate; declared capability reads `model.input`.
 */
export function sendsImageInputOnWire(model: Model<Api>): boolean {
	if (model.transport === "pi-native") return model.input.includes("image");
	if (isGuardedCompletionsTransport(model)) return isOpenAICompletionsVisionSupported(model);
	return model.input.includes("image");
}

/** True for the transports that encode through the Chat Completions guard. */
function isGuardedCompletionsTransport(model: Model<Api>): model is Model<"openai-completions" | "openrouter"> {
	if (model.api === "openai-completions") return true;
	return model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES === "0";
}
