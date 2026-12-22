import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { SpeechApiError, speechUsage } from "./transport";
import { SPEECH_FORMAT_MIME_TYPES, type SpeechOptions, type SpeechRequest, type SpeechResult } from "./types";
import { encodePcm16Wav } from "./wav";

// George, the premade voice used in ElevenLabs' API examples.
export const DEFAULT_ELEVENLABS_VOICE = "JBFqnCBsd6RMkjVDRZzb";

const ELEVENLABS_TTS_TIMEOUT_MS = 60_000;
const DEFAULT_PCM_SAMPLE_RATE = 24_000;

function resolveOutputFormat({ format, sampleRate, bitRate }: SpeechRequest): string {
	switch (format) {
		case "wav":
		case "pcm": {
			const rate = sampleRate ?? DEFAULT_PCM_SAMPLE_RATE;
			if (bitRate === undefined && [8_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000].includes(rate)) {
				return `pcm_${rate}`;
			}
			break;
		}
		case "mp3": {
			const rate = sampleRate ?? 44_100;
			if (rate === 22_050 && (bitRate === undefined || bitRate === 32_000)) return "mp3_22050_32";
			if (rate === 24_000 && (bitRate === undefined || bitRate === 48_000)) return "mp3_24000_48";
			const bits = bitRate ?? 128_000;
			if (rate === 44_100 && [32_000, 64_000, 96_000, 128_000, 192_000].includes(bits)) {
				return `mp3_44100_${bits / 1_000}`;
			}
			break;
		}
		case "opus": {
			const bits = bitRate ?? 128_000;
			if (
				(sampleRate === undefined || sampleRate === 48_000) &&
				[32_000, 64_000, 96_000, 128_000, 192_000].includes(bits)
			) {
				return `opus_48000_${bits / 1_000}`;
			}
			break;
		}
		default:
			throw new AIError.ValidationError(
				`elevenlabs-tts does not support ${format} output; use mp3, wav, pcm or opus`,
			);
	}
	throw new AIError.ValidationError(
		`elevenlabs-tts does not support the requested sample rate or bitrate for ${format}`,
	);
}

export async function synthesizeElevenLabsSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	if (request.instructions !== undefined)
		throw new AIError.ValidationError("elevenlabs-tts does not support instructions");
	const outputFormat = resolveOutputFormat(request);
	const voice = encodeURIComponent(request.voice?.trim() || DEFAULT_ELEVENLABS_VOICE);
	const language = request.language?.trim().toLowerCase().split(/[-_]/, 1)[0];
	// Model-specific text limits and language support are enforced by ElevenLabs.
	const payload = {
		model_id: model.requestModelId ?? model.id,
		text: request.text,
		language_code: language && language !== "auto" ? language : undefined,
		// 1 is a no-op, including on models that do not support speed changes.
		voice_settings:
			request.speed !== undefined && request.speed !== 1
				? { speed: Math.max(0.7, Math.min(1.2, request.speed)) }
				: undefined,
	};
	const timeout = AbortSignal.timeout(ELEVENLABS_TTS_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const fetchImpl = options.fetch ?? fetch;
	const { audio, inputCharacters } = await withAuth(
		options.apiKey,
		async key => {
			const configuredHeaders = model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
			const baseUrl = model.baseUrl.replace(/\/+$/, "");
			const response = await fetchImpl(`${baseUrl}/v1/text-to-speech/${voice}?output_format=${outputFormat}`, {
				method: "POST",
				headers: {
					...configuredHeaders,
					"xi-api-key": key,
					"Content-Type": "application/json",
					"User-Agent": USER_AGENT,
				},
				body: JSON.stringify(payload),
				signal,
			});
			if (!response.ok) {
				const detail = await response.text();
				throw new SpeechApiError(
					`${model.provider}/${model.id} speech API failed (${response.status}): ${detail.slice(0, 300)}`,
					response.status,
					{ headers: response.headers },
				);
			}
			// character-cost can report plan-adjusted credits, not input characters.
			const count = response.headers.get("x-character-count")?.trim();
			const reported = count ? Number(count) : NaN;
			return {
				audio: new Uint8Array(await response.arrayBuffer()),
				inputCharacters: Number.isSafeInteger(reported) && reported >= 0 ? reported : [...request.text].length,
			};
		},
		{ signal },
	);
	return {
		audio: request.format === "wav" ? encodePcm16Wav(audio, request.sampleRate ?? DEFAULT_PCM_SAMPLE_RATE) : audio,
		mimeType: SPEECH_FORMAT_MIME_TYPES[request.format],
		usage: speechUsage(model, { inputCharacters }),
	};
}
