import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { ProviderResponseError, ValidationError } from "../src/error";
import { DEFAULT_ELEVENLABS_VOICE, synthesizeElevenLabsSpeech } from "../src/speech/elevenlabs-tts";
import { SpeechApiError } from "../src/speech/transport";
import { encodePcm16Wav, wavDurationSeconds } from "../src/speech/wav";
import { transcribeElevenLabs } from "../src/transcription/elevenlabs-stt";
import { TranscriptionApiError } from "../src/transcription/errors";

const base = {
	provider: "elevenlabs",
	baseUrl: "https://speech.example/",
	reasoning: false,
	input: ["text" as const],
	contextWindow: null,
	maxTokens: null,
};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const stt = buildModel({
	...base,
	id: "local-scribe",
	name: "Scribe v3",
	requestModelId: "scribe_v3",
	api: "elevenlabs-stt",
	kind: "stt",
	headers: { "cOnTeNt-TyPe": "application/json" },
	cost: { ...cost, speech: { audioInputPerHour: 0.2 } },
});
const tts = buildModel({
	...base,
	id: "eleven_flash_v2_5",
	name: "Eleven Flash v2.5",
	api: "elevenlabs-tts",
	kind: "tts",
	cost: { ...cost, speech: { inputCharactersPerMillion: 40 } },
});
const transcription = {
	audio: encodePcm16Wav(new Uint8Array(32_000), 16_000),
	mimeType: "audio/wav",
	fileName: "sample.wav",
	responseFormat: "json" as const,
};
const apiKey = "credential";

function requestAt(input: URL | Request | string, init?: RequestInit): Request {
	return input instanceof Request ? new Request(input, init) : new Request(String(input), init);
}

describe("ElevenLabs transcription", () => {
	it("sends Scribe options, prices provider-reported duration and deletes the transcript without waiting", async () => {
		const requests: Request[] = [];
		const deletion = Promise.withResolvers<Response>();
		const fetch: FetchImpl = async (input, init) => {
			const request = requestAt(input, init);
			requests.push(request);
			if (request.method === "DELETE") return deletion.promise;
			return Response.json({
				text: "  Hello.  ",
				language_code: "eng",
				audio_duration_secs: 2.5,
				transcription_id: "id/a",
			});
		};
		const result = await transcribeElevenLabs(
			stt,
			{
				...transcription,
				audio: new Blob([transcription.audio], { type: "application/octet-stream" }),
				language: " en-US ",
				temperature: 0,
			},
			{ apiKey, fetch },
		);
		deletion.resolve(new Response(null, { status: 503 }));
		expect(requests.map(request => [request.method, request.url, request.headers.get("xi-api-key")])).toEqual([
			["POST", "https://speech.example/v1/speech-to-text", apiKey],
			["DELETE", "https://speech.example/v1/speech-to-text/transcripts/id%2Fa", apiKey],
		]);
		expect(await requests[0].clone().text()).toMatch(/Content-Type: audio\/wav/i);
		const form = await requests[0].formData();
		expect(form.get("model_id")).toBe("scribe_v3");
		expect(form.get("language_code")).toBe("en");
		expect(form.get("temperature")).toBe("0");
		const file = form.get("file");
		expect(file).toBeInstanceOf(File);
		if (!(file instanceof File)) throw new Error("Missing multipart audio file");
		expect(file.name).toBe("sample.wav");
		expect(await wavDurationSeconds(file)).toBe(1);
		expect(result).toMatchObject({ text: "Hello.", language: "eng", duration: 2.5, seconds: 2.5 });
		expect(result.usage.speech).toEqual({ audioInputSeconds: 2.5 });
		expect(result.usage.cost.total).toBeCloseTo((0.2 * 2.5) / 3_600, 12);
	});

	it("omits automatic language and derives billed seconds from a WAV with no reported duration", async () => {
		const fetch: FetchImpl = async (input, init) => {
			const form = await requestAt(input, init).formData();
			expect(form.has("language_code")).toBe(false);
			return Response.json({ text: "Hello", audio_duration_secs: null });
		};
		const result = await transcribeElevenLabs(stt, { ...transcription, language: " auto " }, { apiKey, fetch });
		expect(result.seconds).toBe(1);
		expect(result.usage.cost.total).toBeCloseTo(0.2 / 3_600, 12);
	});

	it("distinguishes an HTTP error from a malformed successful response", async () => {
		await expect(
			transcribeElevenLabs(stt, transcription, {
				apiKey,
				fetch: async () => new Response("Invalid key", { status: 401 }),
			}),
		).rejects.toBeInstanceOf(TranscriptionApiError);
		await expect(
			transcribeElevenLabs(stt, transcription, { apiKey, fetch: async () => Response.json({ text: 42 }) }),
		).rejects.toBeInstanceOf(ProviderResponseError);
	});

	it("preserves cancellation while reading the JSON response body", async () => {
		const controller = new AbortController();
		const reason = new DOMException("Canceled", "AbortError");
		const fetch: FetchImpl = async () =>
			new Response(
				new ReadableStream(
					{
						pull(stream) {
							controller.abort(reason);
							stream.error(new Error("Body read interrupted"));
						},
					},
					{ highWaterMark: 0 },
				),
			);
		await expect(transcribeElevenLabs(stt, transcription, { apiKey, fetch, signal: controller.signal })).rejects.toBe(
			reason,
		);
	});
});

describe("ElevenLabs speech synthesis", () => {
	it("clamps speed, encodes an explicit voice ID, wraps PCM16 as WAV and prices the reported count", async () => {
		const pcm = Uint8Array.of(1, 2, 3, 4);
		const fetch: FetchImpl = async (input, init) => {
			const request = requestAt(input, init);
			expect(request.url).toBe("https://speech.example/v1/text-to-speech/voice%2Fid?output_format=pcm_22050");
			expect(request.method).toBe("POST");
			expect(request.headers.get("xi-api-key")).toBe(apiKey);
			expect(await request.json()).toEqual({
				model_id: "eleven_flash_v2_5",
				text: "Hello!",
				language_code: "en",
				voice_settings: { speed: 1.2 },
			});
			return new Response(pcm, { headers: { "x-character-count": "10", "character-cost": "5" } });
		};
		const result = await synthesizeElevenLabsSpeech(
			tts,
			{ text: "Hello!", voice: "voice/id", language: " en-US ", format: "wav", sampleRate: 22_050, speed: 9 },
			{ apiKey, fetch },
		);
		const header = new DataView(result.audio.buffer, result.audio.byteOffset, result.audio.byteLength);
		expect(result.mimeType).toBe("audio/wav");
		expect(header.getUint16(20, true)).toBe(1);
		expect(header.getUint16(34, true)).toBe(16);
		expect(await wavDurationSeconds(result.audio)).toBe(2 / 22_050);
		expect(result.audio.subarray(44)).toEqual(pcm);
		expect(result.usage.speech).toEqual({ inputCharacters: 10 });
		expect(result.usage.cost.total).toBeCloseTo(0.0004, 10);
	});

	it("defaults a blank voice and estimates billing by Unicode code point rather than plan credits", async () => {
		const audio = Uint8Array.of(0xff, 0xfb, 0x90, 0x64);
		const fetch: FetchImpl = async (input, init) => {
			const request = requestAt(input, init);
			expect(request.url).toBe(
				`https://speech.example/v1/text-to-speech/${DEFAULT_ELEVENLABS_VOICE}?output_format=mp3_44100_128`,
			);
			expect(await request.json()).toEqual({ model_id: "eleven_flash_v2_5", text: "Hi 🌍" });
			return new Response(audio, { headers: { "character-cost": "3" } });
		};
		const result = await synthesizeElevenLabsSpeech(
			tts,
			{ text: "Hi 🌍", voice: " ", format: "mp3", speed: 1, language: "auto" },
			{ apiKey, fetch },
		);
		expect(result.audio).toEqual(audio);
		expect(result.mimeType).toBe("audio/mpeg");
		expect(result.usage.speech).toEqual({ inputCharacters: 4 });
		expect(result.usage.cost.total).toBeCloseTo(0.00016, 10);
	});

	it("rejects unavailable output formats and maps rejected speech requests to SpeechApiError", async () => {
		const fetch: FetchImpl = async () => new Response("Input is too long for the model", { status: 400 });
		await expect(
			synthesizeElevenLabsSpeech(tts, { text: "Hello!", format: "flac" }, { apiKey, fetch }),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(
			synthesizeElevenLabsSpeech(tts, { text: "Hello!", format: "mp3" }, { apiKey, fetch }),
		).rejects.toBeInstanceOf(SpeechApiError);
	});
});
