/**
 * The slim, pull-based encoding of a pi-native reply, for neocored.
 *
 * The verbatim encoder (`pi-native-server.ts`) repeats the whole partial
 * message on every delta and enqueues without regard to the reader. This one
 * sends each delta once and the whole assistant message once, at the end, and
 * it hands the reader bytes only when the reader asks for them. A reader that
 * stops asking is cut off: the provider request is aborted, the backlog is
 * dropped, and the stream ends in one `consumer_stalled` error.
 *
 * Wire: SSE frames (`data: <json>\n\n`, `: keepalive` comments, a final
 * `data: [DONE]`). Every frame is small: a long delta is sent as several
 * deltas, and the final message is sent as its JSON text cut into
 * `done_chunk` frames followed by `done`. The queue is therefore always cut
 * at a frame boundary and its size is known to the byte.
 *
 * Event shapes follow `ProxyAssistantMessageEvent` in
 * `packages/agent/src/proxy.ts`, with `done_chunk` added and `class` on
 * `error`. The Go reader is `core/internal/modelport`.
 */
import type { AuthGatewayStreamControl } from "@oh-my-pi/pi-ai/auth-gateway";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";

/** Why a reply did not complete, as the service judged it. Mirrors the constants in `modelport.go`. */
export type SlimErrorClass =
	| "retryable"
	| "usage_limit"
	| "context_overflow"
	| "aborted"
	| "consumer_stalled"
	| "reply_too_large"
	| "fatal";

export type SlimEvent =
	| { type: "start" }
	| {
			type: "text_start" | "text_end" | "thinking_start" | "thinking_end" | "toolcall_end" | "image_end";
			contentIndex: number;
	  }
	| { type: "text_delta" | "thinking_delta" | "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
	/** One piece of the final message's JSON text; the pieces before `done`, joined, are the message. */
	| { type: "done_chunk"; data: string }
	| { type: "done"; reason: string }
	| {
			type: "error";
			reason: "aborted" | "error";
			class: SlimErrorClass;
			errorMessage: string;
			retryAfterMs?: number;
			usage?: AssistantMessage["usage"];
	  };

export interface SlimLimits {
	/** Cut the reader off when bytes are queued and it has taken none for this long. */
	stallMs: number;
	/** Above this many queued bytes the shorter `softStallMs` applies. */
	softBytes: number;
	softStallMs: number;
	/** A reader this far behind is cut off whatever it is still taking. The final message is not counted. */
	hardBytes: number;
	/** Largest reply, in characters of text, thinking, arguments and image data. */
	replyChars: number;
	/** Silence after which a waiting reader is sent an SSE comment. */
	keepaliveMs: number;
}

export const DEFAULT_SLIM_LIMITS: SlimLimits = {
	stallMs: 60_000,
	softBytes: 8 << 20,
	softStallMs: 2_000,
	hardBytes: 64 << 20,
	replyChars: 32 << 20,
	keepaliveMs: 15_000,
};

/** Counters for `/healthz`; they are how a test sees that memory stayed bounded. */
export interface SlimStats {
	streams: number;
	open: number;
	stalled: number;
	tooLarge: number;
	/** Bytes held for readers right now, over all streams. */
	queuedBytes: number;
	/** The most bytes any one stream ever held for its reader. */
	maxQueuedBytes: number;
}

export function newSlimStats(): SlimStats {
	return { streams: 0, open: 0, stalled: 0, tooLarge: 0, queuedBytes: 0, maxQueuedBytes: 0 };
}

const ENCODER = new TextEncoder();
const KEEPALIVE = ENCODER.encode(": keepalive\n\n");
const DONE = ENCODER.encode("data: [DONE]\n\n");
/**
 * Most characters of payload in one frame. With JSON escaping at its worst (six bytes a character) a frame stays
 * under the 128 KiB line the Go reader accepts.
 */
const FRAME_CHARS = 16 * 1024;
/** Most bytes one pull hands over, so a slow reader's backlog stays in the queue, where it is counted. */
const HANDOVER_BYTES = 256 * 1024;
const ERROR_TEXT_CHARS = 8 * 1024;

function frame(event: SlimEvent): Uint8Array {
	return ENCODER.encode(`data: ${JSON.stringify(event)}\n\n`);
}

/**
 * Cuts text into pieces of at most `FRAME_CHARS`, never inside a surrogate
 * pair: a lone surrogate does not survive JSON on the reading side.
 */
export function* pieces(text: string): Generator<string> {
	let from = 0;
	while (text.length - from > FRAME_CHARS) {
		let to = from + FRAME_CHARS;
		const last = text.charCodeAt(to - 1);
		if (last >= 0xd800 && last <= 0xdbff) to--;
		yield text.slice(from, to);
		from = to;
	}
	if (from < text.length || from === 0) yield text.slice(from);
}

/** Total string length in a value, without serializing it. */
export function stringChars(value: unknown): number {
	if (typeof value === "string") return value.length;
	if (typeof value !== "object" || value === null) return 0;
	let total = 0;
	if (Array.isArray(value)) {
		for (const item of value) total += stringChars(item);
		return total;
	}
	for (const key in value) total += stringChars((value as Record<string, unknown>)[key]);
	return total;
}

/** The service's judgement of a failed reply. Engines act on the class and never read the text. */
export function classifyFailure(error: AssistantMessage): SlimErrorClass {
	if (error.stopReason === "aborted") return "aborted";
	const id = error.errorId;
	if (AIError.is(id, AIError.Flag.ContextOverflow)) return "context_overflow";
	if (AIError.is(id, AIError.Flag.UsageLimit)) return "usage_limit";
	return AIError.retriable(id) ? "retryable" : "fatal";
}

function failure(error: AssistantMessage): SlimEvent {
	const text =
		error.errorMessage ?? (error.stopReason === "aborted" ? "Request was aborted" : "Upstream request failed");
	const retryAfterMs = extractProviderRetryHint(error.provider, error.errorClassificationMessage ?? text);
	return {
		type: "error",
		reason: error.stopReason === "aborted" ? "aborted" : "error",
		class: classifyFailure(error),
		errorMessage: text.slice(0, ERROR_TEXT_CHARS),
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
		usage: error.usage,
	};
}

/** The signature `AuthGatewayRouteOptions.encodePiNative` expects. */
export type SlimEncoder = (
	events: AssistantMessageEventStream,
	requestedModelId: string,
	options: SimpleStreamOptions,
	control: AuthGatewayStreamControl,
) => ReadableStream<Uint8Array>;

/** Builds the encoder a router is given as `encodePiNative`. One call of the returned function serves one reply. */
export function createSlimEncoder(limits: SlimLimits, stats: SlimStats): SlimEncoder {
	return (events, _requestedModelId, _options, control) => {
		const queue: Uint8Array[] = [];
		let queuedBytes = 0;
		/** The pump must produce nothing more: the reader was cut off or is gone. */
		let stopped = false;
		/** The terminal frames are in the queue. */
		let complete = false;
		let cutOff = false;
		let released = false;
		let replyChars = 0;
		let lastHandover = performance.now();
		let wake: (() => void) | undefined;

		const push = (bytes: Uint8Array): void => {
			queue.push(bytes);
			queuedBytes += bytes.length;
			stats.queuedBytes += bytes.length;
			if (queuedBytes > stats.maxQueuedBytes) stats.maxQueuedBytes = queuedBytes;
		};
		const drop = (): void => {
			queue.length = 0;
			stats.queuedBytes -= queuedBytes;
			queuedBytes = 0;
		};
		const terminal = (last: SlimEvent): void => {
			push(frame(last));
			push(DONE);
			complete = true;
			wake?.();
		};
		/** Stop the provider, drop what the reader has not taken, and end with one error. */
		const cut = (cls: SlimErrorClass, errorMessage: string, usage?: AssistantMessage["usage"]): void => {
			if (cutOff || released) return;
			cutOff = true;
			stopped = true;
			if (!complete) control.onCancel?.(new Error(errorMessage));
			drop();
			terminal({ type: "error", reason: "error", class: cls, errorMessage, usage });
		};
		const watchdog = setInterval(
			() => {
				if (queuedBytes === 0) return;
				const idle = performance.now() - lastHandover;
				if (idle > limits.stallMs || (queuedBytes > limits.softBytes && idle > limits.softStallMs)) {
					stats.stalled++;
					cut(
						"consumer_stalled",
						`reader took nothing for ${Math.round(idle)} ms with ${queuedBytes} bytes waiting`,
					);
				}
			},
			Math.max(10, Math.min(limits.softStallMs, 1_000) / 4),
		);
		// A reply nobody reads never keeps the process alive.
		watchdog.unref?.();
		const release = (): void => {
			if (released) return;
			released = true;
			stopped = true;
			clearInterval(watchdog);
			control.signal?.removeEventListener("abort", onAbort);
			drop();
			stats.open--;
			wake?.();
		};
		/** The request was aborted: by the reader going away, or by `cut` stopping the provider. */
		function onAbort(): void {
			if (!cutOff) release();
		}

		const tooLarge = (usage: AssistantMessage["usage"]): void => {
			stats.tooLarge++;
			cut("reply_too_large", `reply exceeded ${limits.replyChars} characters`, usage);
		};
		/** Queues the frames for one provider event; false once the reply has ended. */
		const accept = (event: AssistantMessageEvent): boolean => {
			switch (event.type) {
				case "start":
					push(frame({ type: "start" }));
					return true;
				case "text_delta":
				case "thinking_delta":
				case "toolcall_delta":
					replyChars += event.delta.length;
					if (replyChars > limits.replyChars) {
						tooLarge(event.partial.usage);
						return false;
					}
					for (const delta of pieces(event.delta)) {
						push(frame({ type: event.type, contentIndex: event.contentIndex, delta }));
					}
					if (queuedBytes > limits.hardBytes) {
						stats.stalled++;
						cut("consumer_stalled", `reader fell ${queuedBytes} bytes behind`);
						return false;
					}
					return true;
				case "toolcall_start": {
					const block = event.partial.content[event.contentIndex];
					const call = block?.type === "toolCall" ? block : undefined;
					push(
						frame({
							type: "toolcall_start",
							contentIndex: event.contentIndex,
							id: call?.id ?? "",
							toolName: call?.name ?? "",
						}),
					);
					return true;
				}
				case "done": {
					if (stringChars(event.message.content) > limits.replyChars) {
						tooLarge(event.message.usage);
						return false;
					}
					for (const data of pieces(JSON.stringify(event.message))) push(frame({ type: "done_chunk", data }));
					terminal({ type: "done", reason: event.reason });
					return false;
				}
				case "error":
					terminal(failure(event.error));
					return false;
				default:
					push(frame({ type: event.type, contentIndex: event.contentIndex }));
					return true;
			}
		};
		const pump = async (): Promise<void> => {
			try {
				for await (const event of events) {
					if (stopped) return;
					if (!accept(event)) return;
					wake?.();
				}
				if (!stopped) {
					terminal({
						type: "error",
						reason: "error",
						class: "retryable",
						errorMessage: "provider stream ended without a terminal event",
					});
				}
			} catch (error) {
				if (!stopped) {
					terminal({
						type: "error",
						reason: "error",
						class: "fatal",
						errorMessage: (error instanceof Error ? error.message : String(error)).slice(0, ERROR_TEXT_CHARS),
					});
				}
			}
		};

		stats.streams++;
		stats.open++;
		control.signal?.addEventListener("abort", onAbort, { once: true });
		let first = true;

		return new ReadableStream<Uint8Array>(
			{
				start() {
					if (control.signal?.aborted) stopped = true;
					else void pump();
				},
				async pull(controller) {
					lastHandover = performance.now();
					if (first) {
						// Headers leave before the first event, as with the verbatim encoder.
						first = false;
						controller.enqueue(KEEPALIVE);
						return;
					}
					if (queue.length === 0 && !complete && !stopped) {
						const { promise, resolve } = Promise.withResolvers<void>();
						wake = resolve;
						const timer = setTimeout(resolve, limits.keepaliveMs);
						await promise;
						clearTimeout(timer);
						wake = undefined;
						lastHandover = performance.now();
					}
					if (released) {
						// The request was aborted while this pull waited. Nothing more will come.
						try {
							controller.close();
						} catch {
							// Already closed by a cancel.
						}
						return;
					}
					if (queue.length === 0) {
						if (complete || stopped) {
							release();
							controller.close();
							return;
						}
						controller.enqueue(KEEPALIVE);
						return;
					}
					let size = 0;
					let count = 0;
					while (count < queue.length && (count === 0 || size + queue[count]!.length <= HANDOVER_BYTES)) {
						size += queue[count]!.length;
						count++;
					}
					const chunks = queue.splice(0, count);
					queuedBytes -= size;
					stats.queuedBytes -= size;
					controller.enqueue(chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size));
				},
				cancel(reason) {
					const unfinished = !complete && !cutOff;
					release();
					if (unfinished) control.onCancel?.(reason);
				},
			},
			{ highWaterMark: 0 },
		);
	};
}
