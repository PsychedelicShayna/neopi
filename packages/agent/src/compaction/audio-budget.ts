/**
 * Keeps the recordings of one request within what its model accepts. Request-time only: session history keeps
 * every recording, and each one left out becomes a note in its place.
 */

import type { Context, Message, Model, ProviderPayload, UserContentBlock } from "@oh-my-pi/pi-ai";
import { decodeDataUri } from "@oh-my-pi/pi-ai/providers/openai-data-uri";
import { NON_AUDIO_PLACEHOLDER, sendsToolAudioOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { getOpenAIResponsesHistoryItems } from "@oh-my-pi/pi-ai/utils";
import { type DecodedAudioBudget, resolveDecodedAudioBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { isRecord } from "@oh-my-pi/pi-utils";
import { audioSeconds, MAX_AUDIO_SECONDS, MIN_AUDIO_SECONDS } from "../audio-tokens";

/** Evicting well below the budget keeps the request prefix, and its prompt cache, stable over the next recordings. */
const EVICTION_TARGET = 0.75;

const AUDIO_DISABLED = "[audio omitted: audio is turned off in settings]";

/** The provider's limit on one recording's data URL. */
const MAX_AUDIO_DATA_URL_BYTES = 50 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

interface Recording {
	/** Base64 payload, or `undefined` when the block carries nothing inline. */
	data: string | undefined;
	durationSeconds?: number;
	source?: string;
	/** Index of the message that holds it. */
	message?: number;
}

/** Returns the note that replaces a recording, or `undefined` to keep it. */
type NoteFor = (recording: Recording) => string | undefined;

/** Payload verdicts per block: a recording replayed every turn is scanned once. */
const checkedPayloads = new WeakMap<object, { data: string; valid: boolean }>();

function isBase64(holder: object, data: string): boolean {
	const checked = checkedPayloads.get(holder);
	if (checked?.data === data) return checked.valid;
	const valid = data.length % 4 === 0 && BASE64.test(data);
	checkedPayloads.set(holder, { data, valid });
	return valid;
}

/** Same array when `replace` changes nothing. */
function mapChanged<T>(items: readonly T[], replace: (item: T) => T): T[] | undefined {
	let copy: T[] | undefined;
	for (let index = 0; index < items.length; index++) {
		const item = items[index]!;
		const next = replace(item);
		if (next === item) continue;
		copy ??= items.slice();
		copy[index] = next;
	}
	return copy;
}

function inlineRecording(holder: object, data: string): string | undefined {
	return isBase64(holder, data) ? data : undefined;
}

function audioUrlPayload(part: Record<string, unknown>): string | undefined {
	if (typeof part.audio_url !== "string") return undefined;
	try {
		const data = decodeDataUri(part.audio_url)?.data;
		return data === undefined ? undefined : inlineRecording(part, data);
	} catch {
		return undefined;
	}
}

function mapContent(content: readonly UserContentBlock[], noteFor: NoteFor): UserContentBlock[] | undefined {
	return mapChanged(content, (block): UserContentBlock => {
		if (block.type !== "audio") return block;
		const { durationSeconds, source } = block;
		const text = noteFor({ data: inlineRecording(block, block.data), durationSeconds, source });
		return text === undefined ? block : { type: "text", text };
	});
}

function mapNativeParts(parts: readonly unknown[], noteFor: NoteFor): unknown[] | undefined {
	return mapChanged(parts, part => {
		if (!isRecord(part) || part.type !== "input_audio") return part;
		const text = noteFor({ data: audioUrlPayload(part) });
		return text === undefined ? part : { type: "input_text", text };
	});
}

function mapPayload(payload: ProviderPayload | undefined, noteFor: NoteFor): ProviderPayload | undefined {
	if (payload?.type !== "openaiResponsesHistory" || !Array.isArray(payload.items)) return undefined;
	const items = mapChanged(payload.items, item => {
		const content = Array.isArray(item.content) ? mapNativeParts(item.content, noteFor) : undefined;
		const output = Array.isArray(item.output) ? mapNativeParts(item.output, noteFor) : undefined;
		return content || output ? { ...item, ...(content && { content }), ...(output && { output }) } : item;
	});
	return items ? { ...payload, items } : undefined;
}

/**
 * Visits the recordings `model` would be sent, oldest first, or every one in history when none is `audible`. The
 * same array when none is replaced.
 */
function mapRecordings(
	messages: Message[],
	model: Model,
	noteFor: NoteFor,
	audible = sendsToolAudioOnWire(model),
): Message[] {
	return (
		mapChanged(messages, (message): Message => {
			if (message.role === "toolResult") {
				const content = mapContent(message.content, noteFor);
				return content ? { ...message, content } : message;
			}
			if (message.role === "assistant") {
				const providerPayload = mapPayload(message.providerPayload, noteFor);
				return providerPayload ? { ...message, providerPayload } : message;
			}
			// A replayed native payload goes out instead of the content, so only one of the two is charged.
			const replayed = getOpenAIResponsesHistoryItems(message.providerPayload, model.provider) !== undefined;
			const providerPayload = replayed || !audible ? mapPayload(message.providerPayload, noteFor) : undefined;
			const content =
				(replayed && audible) || !Array.isArray(message.content) ? undefined : mapContent(message.content, noteFor);
			if (!providerPayload && !content) return message;
			return { ...message, ...(content && { content }), ...(providerPayload && { providerPayload }) };
		}) ?? messages
	);
}

function note(reason: string, seconds: number | undefined, source: string | undefined): string {
	const length = seconds === undefined ? "" : `; ${seconds >= 1 ? Math.round(seconds) : "<1"}s`;
	return `[${reason}${length}${source ? `; source: ${source}` : ""}]`;
}

/**
 * Walks the recordings in order and, whenever the running total passes the budget, drops the oldest until it is
 * back at {@link EVICTION_TARGET}. Each verdict depends only on the recordings up to the one that overflowed, so
 * later requests repeat it until the next overflow. The overflowing message, usually the read the model just asked
 * for, loses recordings only when it alone passes the budget; its newest recording always stays.
 */
function budgetNotes(recordings: readonly Recording[], budget: DecodedAudioBudget | undefined): (string | undefined)[] {
	const notes: (string | undefined)[] = [];
	const sizes: number[] = [];
	let kept = 0;
	let oldest = 0;
	for (let index = 0; index < recordings.length; index++) {
		const { data, durationSeconds, source } = recordings[index]!;
		notes.push(undefined);
		sizes.push(0);
		if (data === undefined) {
			notes[index] = note("audio unavailable: the stored recording is missing or damaged", durationSeconds, source);
			continue;
		}
		const seconds = audioSeconds({ data, durationSeconds });
		if (seconds !== undefined && seconds < MIN_AUDIO_SECONDS) {
			notes[index] = note("audio omitted: recording is too short to hear", seconds, source);
			continue;
		}
		const size = budget ? Math.ceil((seconds ?? MAX_AUDIO_SECONDS) * budget.bytesPerSecond) : 0;
		if (data.length > MAX_AUDIO_DATA_URL_BYTES || (budget && size > budget.byteBudget)) {
			notes[index] = note("audio omitted: recording is larger than the provider accepts", seconds, source);
			continue;
		}
		if (!budget) continue;
		sizes[index] = size;
		kept += size;
		if (kept <= budget.byteBudget) continue;
		for (; oldest < index && kept > budget.byteBudget * EVICTION_TARGET; oldest++) {
			if (notes[oldest] !== undefined) continue;
			const dropped = recordings[oldest]!;
			if (kept <= budget.byteBudget && dropped.message === recordings[index]!.message) break;
			const droppedSeconds = audioSeconds({ data: dropped.data ?? "", durationSeconds: dropped.durationSeconds });
			notes[oldest] = note("audio omitted: provider audio limit", droppedSeconds, dropped.source);
			kept -= sizes[oldest]!;
		}
	}
	return notes;
}

/**
 * `messages` with only recordings `model` can take, none when audio is not `enabled`; the same array when nothing
 * has to change.
 */
export function clampMessagesAudio(messages: Message[], model: Model, enabled = true): Message[] {
	if (!enabled) return mapRecordings(messages, model, () => AUDIO_DISABLED, false);
	if (!sendsToolAudioOnWire(model)) return mapRecordings(messages, model, () => NON_AUDIO_PLACEHOLDER);
	const recordings: Recording[] = [];
	for (const [index, message] of messages.entries()) {
		mapRecordings([message], model, recording => {
			recordings.push({ ...recording, message: index });
			return undefined;
		});
	}
	if (recordings.length === 0) return messages;
	const notes = budgetNotes(recordings, resolveDecodedAudioBudget(model));
	if (notes.every(text => text === undefined)) return messages;
	let next = 0;
	return mapRecordings(messages, model, () => notes[next++]);
}

/** {@link clampMessagesAudio} for a whole request context. */
export function clampContextAudio(context: Context, model: Model, enabled = true): Context {
	const messages = clampMessagesAudio(context.messages, model, enabled);
	return messages === context.messages ? context : { ...context, messages };
}

/** {@link clampMessagesAudio} for a compaction request, whose earlier native history shares the budget. */
export function clampCompactionAudio(
	history: Array<Record<string, unknown>> | undefined,
	messages: Message[],
	model: Model,
	enabled = true,
): { history: Array<Record<string, unknown>> | undefined; messages: Message[] } {
	if (!history || history.length === 0) return { history, messages: clampMessagesAudio(messages, model, enabled) };
	const carrier: Message = {
		role: "user",
		content: [],
		providerPayload: { type: "openaiResponsesHistory", provider: model.provider, items: history },
		timestamp: 0,
	};
	const [clamped, ...rest] = clampMessagesAudio([carrier, ...messages], model, enabled);
	const payload = clamped?.role === "user" ? clamped.providerPayload : undefined;
	return { history: payload?.type === "openaiResponsesHistory" ? payload.items : history, messages: rest };
}

/** `content` for a plain-text transcript, where a recording can only be named. */
export function describeAudio(content: readonly UserContentBlock[]): UserContentBlock[] {
	return content.map(block =>
		block.type === "audio"
			? { type: "text", text: note("audio recording", audioSeconds(block), block.source) }
			: block,
	);
}
