/**
 * Minimal RIFF/WAVE helpers for speech transports: duration for billing when a
 * provider does not report it, and wrapping raw PCM16 so `format: "wav"`
 * requests always return a playable file.
 */

function ascii(view: DataView, offset: number): string {
	return String.fromCharCode(
		view.getUint8(offset),
		view.getUint8(offset + 1),
		view.getUint8(offset + 2),
		view.getUint8(offset + 3),
	);
}

/**
 * Seconds of audio in a WAV file, from its `fmt ` byte rate and `data` size.
 * `header` holds at least the leading chunks; `totalBytes` bounds a streaming
 * or truncated `data` size. `undefined` when the bytes are not a WAV file.
 */
function wavDuration(header: Uint8Array, totalBytes: number): number | undefined {
	if (header.byteLength < 12) return undefined;
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	if (ascii(view, 0) !== "RIFF" || ascii(view, 8) !== "WAVE") return undefined;
	let byteRate: number | undefined;
	let offset = 12;
	while (offset + 8 <= header.byteLength) {
		const id = ascii(view, offset);
		const size = view.getUint32(offset + 4, true);
		const body = offset + 8;
		if (id === "fmt " && body + 12 <= header.byteLength) {
			byteRate = view.getUint32(body + 8, true);
		} else if (id === "data") {
			if (!byteRate) return undefined;
			const available = Math.max(0, totalBytes - body);
			return Math.min(size, available) / byteRate;
		}
		offset = body + size + (size % 2);
	}
	return undefined;
}

/** Duration of WAV audio in seconds, or `undefined` when it is not WAV. */
export async function wavDurationSeconds(audio: Uint8Array | Blob): Promise<number | undefined> {
	const bytes = audio instanceof Uint8Array ? audio : new Uint8Array(await audio.arrayBuffer());
	return wavDuration(bytes, bytes.byteLength);
}

/** Wrap little-endian PCM16 samples in a WAV header. */
export function encodePcm16Wav(pcm: Uint8Array, sampleRate: number, channels = 1): Uint8Array {
	const out = new Uint8Array(44 + pcm.byteLength);
	const view = new DataView(out.buffer);
	const byteRate = sampleRate * channels * 2;
	out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
	view.setUint32(4, 36 + pcm.byteLength, true);
	out.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
	out.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true); // PCM
	view.setUint16(22, channels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, byteRate, true);
	view.setUint16(32, channels * 2, true);
	view.setUint16(34, 16, true);
	out.set([0x64, 0x61, 0x74, 0x61], 36); // data
	view.setUint32(40, pcm.byteLength, true);
	out.set(pcm, 44);
	return out;
}
