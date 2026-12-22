import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { postSpeechRequest, speechUsage } from "./transport";
import type { SpeechOptions, SpeechRequest, SpeechResult } from "./types";
import { encodePcm16Wav } from "./wav";

export const DEFAULT_SONIOX_VOICE = "Adrian";
const DEFAULT_SAMPLE_RATE = 24_000;
const PCM_SAMPLE_RATES = [8_000, 16_000, 24_000, 44_100, 48_000];
const MP3_SAMPLE_RATES = [16_000, 24_000, 32_000, 44_100, 48_000];
const MP3_BIT_RATES = [32_000, 64_000, 96_000, 128_000, 192_000, 256_000, 320_000];
const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG1_SAMPLE_RATES = [44_100, 48_000, 32_000];

/** Sum the samples of complete Layer III frames, including possible encoder padding. */
function mp3DurationSeconds(audio: Uint8Array): number | undefined {
	const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
	let end = audio.byteLength;
	let offset = 0;
	if (end >= 10 && audio[0] === 0x49 && audio[1] === 0x44 && audio[2] === 0x33) {
		const tagSize = (audio[6] << 21) | (audio[7] << 14) | (audio[8] << 7) | audio[9];
		offset = 10 + tagSize + (audio[3] === 4 && audio[5] & 0x10 ? 10 : 0);
	}
	if (end - offset >= 128 && audio[end - 128] === 0x54 && audio[end - 127] === 0x41 && audio[end - 126] === 0x47) {
		end -= 128;
	}
	let seconds = 0;
	while (offset + 4 <= end) {
		const header = view.getUint32(offset);
		const version = (header >>> 19) & 3;
		const layer = (header >>> 17) & 3;
		if (header >>> 21 !== 0x7ff || version === 1 || layer !== 1) break;
		const samples = version === 3 ? 1_152 : 576;
		const rateIndex = (header >>> 10) & 3;
		const sampleRate = MPEG1_SAMPLE_RATES[rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
		const bitRateIndex = (header >>> 12) & 15;
		const kbps = (version === 3 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[bitRateIndex];
		if (!sampleRate || !kbps) break;
		const frameLength = Math.floor((samples * kbps * 125) / sampleRate) + ((header >>> 9) & 1);
		if (offset + frameLength > end) break;
		seconds += samples / sampleRate;
		offset += frameLength;
	}
	return seconds || undefined;
}

export async function synthesizeSonioxSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	// The 5,000-character limit is enforced upstream: its 400 becomes a SpeechApiError, so speech chains fall through.
	const { format, speed, bitRate } = request;
	if (format !== "mp3" && format !== "wav" && format !== "pcm") {
		throw new AIError.ValidationError(`soniox-tts does not support ${format} output; use mp3, wav or pcm`);
	}
	if (request.instructions !== undefined)
		throw new AIError.ValidationError("soniox-tts does not support instructions");
	if (speed !== undefined && !Number.isFinite(speed))
		throw new AIError.ValidationError("soniox-tts speed must be finite");
	const sampleRate = request.sampleRate ?? DEFAULT_SAMPLE_RATE;
	if (!(format === "mp3" ? MP3_SAMPLE_RATES : PCM_SAMPLE_RATES).includes(sampleRate)) {
		throw new AIError.ValidationError(`soniox-tts does not support ${sampleRate} Hz for ${format} output`);
	}
	if (bitRate !== undefined && (format !== "mp3" || !MP3_BIT_RATES.includes(bitRate))) {
		throw new AIError.ValidationError(`soniox-tts does not support ${bitRate} bps for ${format} output`);
	}
	const language = request.language?.trim().toLowerCase().split(/[-_]/, 1)[0];
	const result = await postSpeechRequest(
		model,
		"/tts",
		{
			model: model.requestModelId ?? model.id,
			text: request.text,
			voice: request.voice?.trim() || DEFAULT_SONIOX_VOICE,
			// REST requires language: https://docs.soniox.com/api-reference/tts/generate_tts#request
			language: language && language !== "auto" ? language : "en",
			audio_format: format === "mp3" ? "mp3" : "pcm_s16le",
			sample_rate: sampleRate,
			bitrate: bitRate,
			speed: speed === undefined ? undefined : Math.min(1.3, Math.max(0.7, speed)),
		},
		format,
		options,
	);
	const byteLength = result.audio.byteLength;
	if (byteLength === 0 || (format !== "mp3" && byteLength % 2 !== 0)) {
		throw new AIError.ProviderResponseError(`${model.provider}/${model.id} returned invalid ${format} audio`, {
			provider: model.provider,
			kind: "envelope",
		});
	}
	// The REST response has no usage metadata: use delivered PCM samples or MP3 frame duration.
	const seconds = format === "mp3" ? mp3DurationSeconds(result.audio) : byteLength / (sampleRate * 2);
	return {
		...result,
		audio: format === "wav" ? encodePcm16Wav(result.audio, sampleRate) : result.audio,
		usage: speechUsage(model, seconds === undefined ? {} : { audioOutputSeconds: seconds }),
	};
}
