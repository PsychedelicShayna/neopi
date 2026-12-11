import { describe, expect, it } from "bun:test";
import { ProviderResponseError } from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { DEFAULT_SONIOX_VOICE, synthesizeSonioxSpeech } from "../src/speech/soniox-tts";
import { SpeechApiError } from "../src/speech/transport";
import { encodePcm16Wav, wavDurationSeconds } from "../src/speech/wav";
import { BilledTranscriptionError, TranscriptionApiError } from "../src/transcription/errors";
import { transcribeSoniox } from "../src/transcription/soniox-stt";

const baseModel = {
	provider: "soniox",
	reasoning: false,
	input: ["text" as const],
	contextWindow: null,
	maxTokens: null,
	headers: { "X-Test": "model-header" },
};
const stt = buildModel({
	...baseModel,
	id: "alias-async",
	requestModelId: "stt-async-v6",
	name: "Soniox STT v6 Async",
	api: "soniox-stt",
	kind: "stt",
	baseUrl: "https://api.soniox.com/v1/",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, speech: { audioInputPerHour: 0.1 } },
});
const tts = buildModel({
	...baseModel,
	id: "alias-tts",
	requestModelId: "tts-rt-v2",
	name: "Soniox TTS v2",
	api: "soniox-tts",
	kind: "tts",
	baseUrl: "https://tts-rt.soniox.com/",
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, speech: { audioOutputPerHour: 0.7 } },
});
const key = "soniox-test-key";
const recording = {
	audio: encodePcm16Wav(new Uint8Array(32_000), 16_000),
	fileName: "spoken.wav",
	mimeType: "audio/wav",
	language: " EN-us ",
	responseFormat: "json" as const,
};

function checkHeaders(init: RequestInit | undefined) {
	const headers = new Headers(init?.headers);
	expect(headers.get("Authorization")).toBe(`Bearer ${key}`);
	expect(headers.get("User-Agent")).toBe(USER_AGENT);
	expect(headers.get("X-Test")).toBe("model-header");
	return headers;
}

describe("Soniox speech to text", () => {
	it("uploads, polls, prices reported audio duration and deletes both stored objects", async () => {
		const calls: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			const url = new URL(String(input));
			expect(url.origin).toBe("https://api.soniox.com");
			const headers = checkHeaders(init);
			const call = `${init?.method ?? "GET"} ${url.pathname}`;
			calls.push(call);
			switch (call) {
				case "POST /v1/files": {
					expect(headers.get("Content-Type")).toBeNull();
					const file = (init?.body as FormData).get("file") as File;
					expect(file.name).toBe("spoken.wav");
					expect(file.type).toBe("audio/wav");
					expect(file.size).toBe(recording.audio.length);
					return Response.json({ id: "file-1" });
				}
				case "POST /v1/transcriptions":
					expect(headers.get("Content-Type")).toBe("application/json");
					expect(JSON.parse(String(init?.body))).toEqual({
						model: "stt-async-v6",
						file_id: "file-1",
						language_hints: ["en"],
						enable_language_identification: true,
					});
					return Response.json({ id: "job-1", status: "queued" });
				case "GET /v1/transcriptions/job-1":
					return calls.length === 3
						? Response.json({ status: "processing" })
						: Response.json({ status: "completed", audio_duration_ms: 1_750 });
				case "GET /v1/transcriptions/job-1/transcript":
					return Response.json({ text: "  A good test.  ", tokens: [{ language: "en" }] });
				case "DELETE /v1/transcriptions/job-1":
				case "DELETE /v1/files/file-1":
					return new Response(null, { status: 204 });
				default:
					throw new Error(`Unexpected request: ${call}`);
			}
		};
		const result = await transcribeSoniox(stt, recording, { apiKey: key, fetch });
		expect(result.text).toBe("A good test.");
		expect(result.language).toBe("en");
		expect(result.duration).toBe(1.75);
		expect(result.seconds).toBe(1.75);
		expect(result.usage.speech).toEqual({ audioInputSeconds: 1.75 });
		expect(result.usage.cost.total).toBeCloseTo((1.75 * 0.1) / 3600, 12);
		expect(calls).toEqual([
			"POST /v1/files",
			"POST /v1/transcriptions",
			"GET /v1/transcriptions/job-1",
			"GET /v1/transcriptions/job-1",
			"GET /v1/transcriptions/job-1/transcript",
			"DELETE /v1/transcriptions/job-1",
			"DELETE /v1/files/file-1",
		]);
	});

	it("uses WAV duration when omitted and does not send an auto language hint", async () => {
		const fetch: FetchImpl = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (init?.method === "DELETE") throw new Error("Cleanup failed");
			if (path.endsWith("/files")) return Response.json({ id: "file-2" });
			if (path.endsWith("/transcriptions")) {
				expect(JSON.parse(String(init?.body))).not.toHaveProperty("language_hints");
				return Response.json({ id: "job-2", status: "completed" });
			}
			return Response.json({ text: "Hola everyone", tokens: [{ language: "es" }, { language: "en" }] });
		};
		const result = await transcribeSoniox(stt, { ...recording, language: "auto" }, { apiKey: key, fetch });
		expect(result.language).toBeUndefined();
		expect(result.duration).toBeUndefined();
		expect(result.seconds).toBe(1);
		expect(result.usage.cost.input).toBeCloseTo(0.1 / 3600, 12);
	});

	it("keeps HTTP failures distinct from malformed successful job responses and cleans up the upload", async () => {
		for (const [response, error] of [
			[new Response("forbidden", { status: 403 }), TranscriptionApiError],
			[new Response("{}"), ProviderResponseError],
		] as const) {
			const deleted: string[] = [];
			const fetch: FetchImpl = async (input, init) => {
				const path = new URL(String(input)).pathname;
				if (init?.method === "DELETE") {
					deleted.push(path);
					return new Response(null, { status: 204 });
				}
				return path.endsWith("/files") ? Response.json({ id: "upload" }) : response;
			};
			await expect(transcribeSoniox(stt, recording, { apiKey: key, fetch })).rejects.toBeInstanceOf(error);
			expect(deleted).toEqual(["/v1/files/upload"]);
		}
	});

	it.each([500, 429])("reports known usage and cleans up without replay after a transcript GET %i", async status => {
		const calls: string[] = [];
		const fetch: FetchImpl = async (input, init) => {
			checkHeaders(init);
			const path = new URL(String(input)).pathname;
			const call = `${init?.method ?? "GET"} ${path}`;
			calls.push(call);
			switch (call) {
				case "POST /v1/files":
					return Response.json({ id: "upload" });
				case "POST /v1/transcriptions":
					return Response.json({ id: "job", status: "queued" });
				case "GET /v1/transcriptions/job":
					return Response.json({ status: "completed", audio_duration_ms: 2_500 });
				case "GET /v1/transcriptions/job/transcript":
					return new Response("Unavailable", { status });
				case "DELETE /v1/transcriptions/job":
				case "DELETE /v1/files/upload":
					return new Response(null, { status: 204 });
				default:
					throw new Error(`Unexpected request: ${call}`);
			}
		};
		let rotated = false;
		const error = await transcribeSoniox(stt, recording, {
			apiKey: ({ error }) => {
				if (error) {
					rotated = true;
					return "next-key";
				}
				return key;
			},
			fetch,
		}).catch((cause: unknown) => cause);
		expect(rotated).toBe(false);
		expect(error).toBeInstanceOf(BilledTranscriptionError);
		if (!(error instanceof BilledTranscriptionError)) throw error;
		expect(error.cause).toBeInstanceOf(TranscriptionApiError);
		expect(error.usage.speech).toEqual({ audioInputSeconds: 2.5 });
		expect(error.usage.cost.total).toBeCloseTo((2.5 * 0.1) / 3_600, 12);
		expect(calls).toEqual([
			"POST /v1/files",
			"POST /v1/transcriptions",
			"GET /v1/transcriptions/job",
			"GET /v1/transcriptions/job/transcript",
			"DELETE /v1/transcriptions/job",
			"DELETE /v1/files/upload",
		]);
	});

	it("rejects a canceled poll before deleting the terminal job and then the upload", async () => {
		const controller = new AbortController();
		const reason = new DOMException("Canceled", "AbortError");
		const complete = Promise.withResolvers<void>();
		const deleted = Promise.withResolvers<void>();
		const calls: string[] = [];
		let polls = 0;
		const fetch: FetchImpl = async (input, init) => {
			const path = new URL(String(input)).pathname;
			const call = `${init?.method ?? "GET"} ${path}`;
			calls.push(call);
			expect(init?.signal?.aborted).toBe(false);
			switch (call) {
				case "POST /v1/files":
					return Response.json({ id: "file-3" });
				case "POST /v1/transcriptions":
					return Response.json({ id: "job-3", status: "queued" });
				case "GET /v1/transcriptions/job-3":
					if (++polls === 1) controller.abort(reason);
					if (polls < 3) return Response.json({ status: "processing" });
					await complete.promise;
					return Response.json({ status: "error" });
				case "DELETE /v1/transcriptions/job-3":
					return new Response(null, { status: 204 });
				case "DELETE /v1/files/file-3":
					deleted.resolve();
					return new Response(null, { status: 204 });
				default:
					throw new Error(`Unexpected request: ${call}`);
			}
		};
		await expect(transcribeSoniox(stt, recording, { apiKey: key, fetch, signal: controller.signal })).rejects.toBe(
			reason,
		);
		expect(calls).not.toContain("DELETE /v1/transcriptions/job-3");
		expect(calls).not.toContain("DELETE /v1/files/file-3");
		complete.resolve();
		await deleted.promise;
		expect(calls).toEqual([
			"POST /v1/files",
			"POST /v1/transcriptions",
			"GET /v1/transcriptions/job-3",
			"GET /v1/transcriptions/job-3",
			"GET /v1/transcriptions/job-3",
			"DELETE /v1/transcriptions/job-3",
			"DELETE /v1/files/file-3",
		]);
	});
});

describe("Soniox text to speech", () => {
	it("passes synthesis controls, wraps signed PCM into PCM16 WAV and prices its samples", async () => {
		const pcm = new Uint8Array(32_000);
		const fetch: FetchImpl = async (input, init) => {
			expect(String(input)).toBe("https://tts-rt.soniox.com/tts");
			expect(init?.method).toBe("POST");
			expect(checkHeaders(init).get("Content-Type")).toBe("application/json");
			expect(JSON.parse(String(init?.body))).toEqual({
				model: "tts-rt-v2",
				text: "Hola",
				voice: "MyVoice",
				language: "es",
				audio_format: "pcm_s16le",
				sample_rate: 16_000,
				speed: 1.3,
			});
			return new Response(pcm);
		};
		const result = await synthesizeSonioxSpeech(
			tts,
			{ text: "Hola", format: "wav", voice: "MyVoice", language: "es-UY", sampleRate: 16_000, speed: 1.5 },
			{ apiKey: key, fetch },
		);
		const wave = new DataView(result.audio.buffer, result.audio.byteOffset, result.audio.byteLength);
		expect(wave.getUint16(20, true)).toBe(1);
		expect(wave.getUint16(34, true)).toBe(16);
		expect(await wavDurationSeconds(result.audio)).toBe(1);
		expect(result.mimeType).toBe("audio/wav");
		expect(result.usage.speech).toEqual({ audioOutputSeconds: 1 });
		expect(result.usage.cost.output).toBeCloseTo(0.7 / 3600, 12);
	});

	it("prices VBR MP3 frames with tags and trailing zero padding", async () => {
		const audio = new Uint8Array(10 + 384 + 192 + 8);
		audio.set([0x49, 0x44, 0x33, 4], 0); // ID3v2 header with empty tag
		audio.set([0xff, 0xf3, 0xc4, 0], 10); // MPEG-2 Layer III, 24 kHz, 128 kbps
		audio.set([0xff, 0xf3, 0x84, 0], 394); // MPEG-2 Layer III, 24 kHz, 64 kbps
		const fetch: FetchImpl = async (_input, init) => {
			expect(JSON.parse(String(init?.body))).toMatchObject({
				voice: DEFAULT_SONIOX_VOICE,
				language: "en",
				audio_format: "mp3",
				bitrate: 64_000,
			});
			return new Response(audio);
		};
		const result = await synthesizeSonioxSpeech(
			tts,
			{ text: "Hi", format: "mp3", bitRate: 64_000 },
			{ apiKey: key, fetch },
		);
		expect(result.mimeType).toBe("audio/mpeg");
		expect(result.audio).toEqual(audio);
		expect(result.usage.speech?.audioOutputSeconds).toBeCloseTo((2 * 576) / 24_000, 12);
		expect(result.usage.cost.total).toBeCloseTo(((2 * 576) / 24_000 / 3600) * 0.7, 12);
	});

	it("returns non-empty MP3 audio even when duration is unknown", async () => {
		const audio = Uint8Array.of(1, 2, 3, 4, 5);
		const fetch: FetchImpl = async () => new Response(audio);
		const result = await synthesizeSonioxSpeech(tts, { text: "Hi", format: "mp3" }, { apiKey: key, fetch });
		expect(result.audio).toEqual(audio);
		expect(result.usage.speech).toEqual({});
	});

	it.each([
		["mp3", 0],
		["wav", 5],
		["pcm", 5],
	] as const)("rejects invalid %s audio of %i bytes", async (format, size) => {
		const fetch: FetchImpl = async () => new Response(new Uint8Array(size));
		await expect(synthesizeSonioxSpeech(tts, { text: "Hi", format }, { apiKey: key, fetch })).rejects.toBeInstanceOf(
			ProviderResponseError,
		);
	});

	it("surfaces HTTP errors as SpeechApiError", async () => {
		const fetch: FetchImpl = async () => new Response("rate limited", { status: 429 });
		const options = { apiKey: key, fetch };
		await expect(synthesizeSonioxSpeech(tts, { text: "Hello", format: "mp3" }, options)).rejects.toBeInstanceOf(
			SpeechApiError,
		);
	});
});
