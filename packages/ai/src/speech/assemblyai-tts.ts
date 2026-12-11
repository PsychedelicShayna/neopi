import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { SpeechApiError, speechUsage } from "./transport";
import { SPEECH_FORMAT_MIME_TYPES, type SpeechOptions, type SpeechRequest, type SpeechResult } from "./types";

export const DEFAULT_ASSEMBLYAI_VOICE = "aai-kyla";

const TTS_TIMEOUT_MS = 60_000;
const SAMPLE_RATES = [8_000, 16_000, 22_050, 24_000, 44_100, 48_000];
const MP3_BIT_RATES = [32_000, 48_000, 64_000, 96_000, 128_000];

// The native HTTP API expects names, not the language codes used by STT.
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
	af: "afrikaans",
	ar: "arabic",
	ca: "catalan",
	da: "danish",
	de: "german",
	en: "english",
	es: "spanish",
	fi: "finnish",
	fr: "french",
	he: "hebrew",
	hi: "hindi",
	it: "italian",
	ja: "japanese",
	ko: "korean",
	nl: "dutch",
	no: "norwegian",
	nb: "norwegian",
	pt: "portuguese",
	ro: "romanian",
	ru: "russian",
	sv: "swedish",
	tr: "turkish",
	ur: "urdu",
	vi: "vietnamese",
	yue: "cantonese",
	zh: "chinese",
};

export async function synthesizeAssemblyAiSpeech(
	model: Model<Api>,
	request: SpeechRequest,
	options: SpeechOptions,
): Promise<SpeechResult> {
	const { text, format, sampleRate, bitRate } = request;
	// The 5,000-character limit is enforced upstream: its 400 becomes a SpeechApiError, so speech chains fall through.
	if (!text.trim()) throw new AIError.ValidationError("assemblyai-tts requires non-blank text");
	if (format !== "mp3" && format !== "wav" && format !== "pcm") {
		throw new AIError.ValidationError(`assemblyai-tts does not support ${format} output; use mp3, wav, or pcm`);
	}
	if (request.speed !== undefined && request.speed !== 1) {
		throw new AIError.ValidationError("assemblyai-tts does not support speed");
	}
	if (request.instructions !== undefined) {
		throw new AIError.ValidationError("assemblyai-tts does not support instructions");
	}
	if (sampleRate !== undefined && !SAMPLE_RATES.includes(sampleRate)) {
		throw new AIError.ValidationError(`assemblyai-tts sample rate must be one of ${SAMPLE_RATES.join(", ")} Hz`);
	}
	if (
		bitRate !== undefined &&
		(format !== "mp3" || !MP3_BIT_RATES.includes(bitRate) || (sampleRate === 8_000 && bitRate > 64_000))
	) {
		throw new AIError.ValidationError(
			"assemblyai-tts bit rate requires MP3 and a supported rate for the sample rate",
		);
	}

	const language = request.language?.trim().toLowerCase();
	const languageCode = language?.split(/[-_]/, 1)[0];
	const body = JSON.stringify({
		text,
		voice_id: request.voice?.trim() || DEFAULT_ASSEMBLYAI_VOICE,
		model_id: model.requestModelId ?? model.id,
		language:
			language && language !== "auto"
				? languageCode && Object.hasOwn(LANGUAGE_NAMES, languageCode)
					? LANGUAGE_NAMES[languageCode]
					: language
				: undefined,
		encoding: format === "mp3" ? "mp3" : "pcm_s16le",
		container: format === "wav" ? "wav" : format === "pcm" ? "raw" : undefined,
		sample_rate: sampleRate,
		bit_rate: bitRate,
		// Buffered WAV has real RIFF sizes, unlike the streamed response.
		stream: false,
	});
	const timeout = AbortSignal.timeout(TTS_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const fetchImpl = options.fetch ?? fetch;

	return withAuth(
		options.apiKey,
		async key => {
			const configuredHeaders = model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
			const headers = new Headers(configuredHeaders);
			headers.set("Authorization", key);
			headers.set("Content-Type", "application/json");
			headers.set("User-Agent", USER_AGENT);
			const response = await fetchImpl(`${model.baseUrl.replace(/\/+$/, "")}/speech`, {
				method: "POST",
				headers,
				body,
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
			const audio = new Uint8Array(await response.arrayBuffer());
			const billedHeader = response.headers.get("X-TTS-Billed-Characters");
			const billed = billedHeader?.trim() ? Number(billedHeader) : NaN;
			// When a proxy drops the billing header, submitted length is an estimate.
			const inputCharacters = Number.isSafeInteger(billed) && billed >= 0 ? billed : [...text].length;
			return { audio, mimeType: SPEECH_FORMAT_MIME_TYPES[format], usage: speechUsage(model, { inputCharacters }) };
		},
		{ signal },
	);
}
