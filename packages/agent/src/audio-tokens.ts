import type { AudioContent } from "@oh-my-pi/pi-ai";

/** Codex's own context estimate for `input_audio` (codex-rs/utils/audio). */
const AUDIO_TOKENS_PER_SECOND = 10;

/** Codex answers `audio_too_short` for the whole request below about 50 ms. */
export const MIN_AUDIO_SECONDS = 0.1;

/** Longest recording the provider takes; what a recording of unknown length is charged. */
export const MAX_AUDIO_SECONDS = 20 * 60;

// 3 KiB of decoded header: past the LIST/bext chunks that may precede `data`. Multiple of 4 so it decodes cleanly.
const HEADER_BASE64_CHARS = 4096;

/** Length read from the RIFF header of base64 WAV data, or `undefined` for any other payload. */
export function wavSeconds(base64: string): number | undefined {
	const header = Buffer.from(base64.slice(0, HEADER_BASE64_CHARS), "base64");
	if (
		header.length < 12 ||
		header.toString("latin1", 0, 4) !== "RIFF" ||
		header.toString("latin1", 8, 12) !== "WAVE"
	) {
		return undefined;
	}
	const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
	const totalBytes = Math.floor((base64.length * 3) / 4) - padding;
	let byteRate = 0;
	for (let offset = 12; offset + 8 <= header.length;) {
		const chunk = header.toString("latin1", offset, offset + 4);
		const size = header.readUInt32LE(offset + 4);
		const body = offset + 8;
		if (chunk === "fmt " && body + 12 <= header.length) byteRate = header.readUInt32LE(body + 8);
		if (chunk === "data") {
			if (byteRate === 0) return undefined;
			// A streamed WAV leaves the size at 0 or 0xFFFFFFFF.
			const available = Math.max(0, totalBytes - body);
			return (size > 0 ? Math.min(size, available) : available) / byteRate;
		}
		offset = body + size + (size % 2);
	}
	return undefined;
}

/** Length of a recording: as declared, else from its WAV header, else `undefined`. */
export function audioSeconds(audio: Pick<AudioContent, "data" | "durationSeconds">): number | undefined {
	const declared = audio.durationSeconds;
	if (declared !== undefined && Number.isFinite(declared) && declared > 0) return declared;
	return wavSeconds(audio.data);
}

/** Estimated input tokens for one recording. */
export function estimateAudioTokens(audio: Pick<AudioContent, "data" | "durationSeconds">): number {
	return Math.ceil((audioSeconds(audio) ?? MAX_AUDIO_SECONDS) * AUDIO_TOKENS_PER_SECOND);
}

/** {@link estimateAudioTokens} for a Responses `input_audio` part. */
export function estimateInputAudioTokens(part: Record<string, unknown>): number {
	const url = part.audio_url;
	return estimateAudioTokens({ data: typeof url === "string" ? url.slice(url.indexOf(",") + 1) : "" });
}
