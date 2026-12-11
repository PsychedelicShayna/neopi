import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { transcribeAssemblyAi } from "./assemblyai-stt";
import { transcribeElevenLabs } from "./elevenlabs-stt";
import { transcribeOpenAI, type TranscriptionOptions } from "./openai-transcriptions";
import { transcribeSoniox } from "./soniox-stt";
import { transcribeXai } from "./xai-stt";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

export { BilledTranscriptionError, TranscriptionApiError } from "./errors";
export * from "./assemblyai-stt";
export * from "./elevenlabs-stt";
export * from "./openai-transcriptions";
export * from "./soniox-stt";
export * from "./types";
export * from "./xai-stt";

/** Catalog APIs {@link transcribeAudio} serves; dictation records a file and sends it through one of these. */
export const TRANSCRIPTION_APIS = [
	"openai-transcriptions",
	"xai-stt",
	"assemblyai-stt",
	"elevenlabs-stt",
	"soniox-stt",
] as const satisfies readonly Api[];
export type TranscriptionApi = (typeof TRANSCRIPTION_APIS)[number];

/** Whether a catalog API transcribes recorded audio through a cloud transport. */
export function isTranscriptionApi(api: Api): api is TranscriptionApi {
	return (TRANSCRIPTION_APIS as readonly Api[]).includes(api);
}

/** Dispatch an audio transcription through the transport selected by the catalog model. */
export function transcribeAudio(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	switch (model.api) {
		case "openai-transcriptions":
			return transcribeOpenAI(model, request, options);
		case "xai-stt":
			return transcribeXai(model, request, options);
		case "assemblyai-stt":
			return transcribeAssemblyAi(model, request, options);
		case "elevenlabs-stt":
			return transcribeElevenLabs(model, request, options);
		case "soniox-stt":
			return transcribeSoniox(model, request, options);
		default:
			throw new AIError.ConfigurationError(`Unsupported transcription API: ${model.api}`);
	}
}
