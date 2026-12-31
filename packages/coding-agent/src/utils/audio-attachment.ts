import * as path from "node:path";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import { MIN_AUDIO_SECONDS } from "@oh-my-pi/pi-agent-core/audio-tokens";
import { formatBytes, formatDuration } from "@oh-my-pi/pi-utils";
import { MediaReadError, probeMedia } from "./media-read";

/** Containers the Responses API accepts as `input_audio` without conversion. */
const DIRECT_AUDIO_MIME: Readonly<Record<string, string>> = {
	".wav": "audio/wav",
	".mp3": "audio/mpeg",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".oga": "audio/ogg",
	".opus": "audio/ogg",
};
const OTHER_AUDIO_EXTENSIONS = new Set([".flac", ".aac", ".aiff", ".aif", ".wma", ".mka", ".amr", ".caf"]);

/** OpenAI's limits for one recording: 20 minutes and a 50 MiB data URL. */
const MAX_DIRECT_AUDIO_SECONDS = 20 * 60;
const MAX_DIRECT_AUDIO_BYTES = Math.floor((50 * 1024 * 1024 * 3) / 4) - 1024;

/** Whether the extension names a sound-only recording. */
export function isAudioPath(filePath: string): boolean {
	const extension = path.extname(filePath).toLowerCase();
	return extension in DIRECT_AUDIO_MIME || OTHER_AUDIO_EXTENSIONS.has(extension);
}

/** An attached recording, or the reason it has to be opened with `video_read` instead. */
export type AudioAttachment = { audio: AudioContent; note: string } | { audio?: undefined; note: string };

/** Load an audio file unchanged for a model that hears it. */
export async function loadAudioAttachment(
	absolutePath: string,
	displayPath: string,
	byteSize: number,
	signal?: AbortSignal,
): Promise<AudioAttachment> {
	const mimeType = DIRECT_AUDIO_MIME[path.extname(absolutePath).toLowerCase()];
	let durationSeconds: number;
	try {
		const info = await probeMedia(absolutePath, signal);
		if (!info.audio) return { note: "(not attached: this file has no audio track)" };
		durationSeconds = info.durationSeconds;
	} catch (error) {
		if (error instanceof MediaReadError) return { note: `(not attached: ${error.message})` };
		throw error;
	}
	if (durationSeconds < MIN_AUDIO_SECONDS) return { note: "(not attached: this recording is too short to hear)" };
	const facts = `${formatDuration(durationSeconds * 1000)}, ${formatBytes(byteSize)}`;
	if (!mimeType || durationSeconds > MAX_DIRECT_AUDIO_SECONDS || byteSize > MAX_DIRECT_AUDIO_BYTES) {
		const reason = mimeType ? "too long to attach whole" : "this format cannot be attached directly";
		return { note: `(recording, ${facts}; ${reason}. Listen with video_read.)` };
	}
	const data = (await Bun.file(absolutePath).bytes()).toBase64();
	return {
		audio: { type: "audio", data, mimeType, durationSeconds, source: displayPath },
		note: `(recording attached as audio, ${facts}. Time 0 of the clip is the start of the file. Use video_read to hear a short part again.)`,
	};
}
