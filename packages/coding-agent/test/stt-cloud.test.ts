import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import type { TranscriptionResult } from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

import { cfgSttLanguage, cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";

import { dictationEditor, dictationOptions } from "./helpers/Ucodingagen26";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function registryFor(model: Model) {
	return {
		authStorage: createInMemoryAuthStorage(),
		getError: () => undefined,
		getAvailable: () => [model],
		getAll: () => [model],
		resolver: vi.fn(() => vi.fn().mockResolvedValue("cloud-key")),
		getProviderBaseUrl: () => undefined,
		find: (provider: string, modelId: string) =>
			provider === model.provider && modelId === model.id ? model : undefined,
		resolveModelHeaders: async () => undefined,
		getProviderHeaders: async () => undefined,
	};
}

async function readAudioBytes(audio: Uint8Array | Blob): Promise<Uint8Array> {
	return audio instanceof Uint8Array ? audio : new Uint8Array(await audio.arrayBuffer());
}

describe("STTController cloud transcription", () => {
	let state: SettingsTestState | undefined;
	const tmp = "";
	let controller: STTController | undefined;

	const cloud = getBundledModel("openai", "whisper-1");

	function capture(model = cloud, extra: Partial<ConstructorParameters<typeof STTController>[1]> = {}) {
		const registry = registryFor(model);
		const stop = vi.fn();
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		const microphone = vi.fn(async (callback: typeof onAudio) => {
			onAudio = callback;
			return { stop };
		});
		controller = new STTController(microphone, { settings, registry, ...extra });
		return {
			stt: controller,
			registry,
			microphone,
			stop,
			editor: dictationEditor(),
			options: dictationOptions(),
			samples: (data: Float32Array) => onAudio?.(null, data),
		};
	}

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
		settings.setModelRole("dictation", "openai/whisper-1");
	});

	afterEach(async () => {
		controller?.dispose();
		controller = undefined;
		restoreSettingsTestState(state);
		await fs.rm(tmp, { recursive: true, force: true });
	});

	it("offline prevents recording and transcription through a foreign provider", async () => {
		cfgOffline.override(settings, true);
		const transcribe = vi.spyOn(transcription, "transcribeAudio");
		const { stt, microphone, editor, options } = capture(cloud, { getSessionProvider: () => "local" });
		await stt.toggle(editor, options);
		expect(microphone).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
		expect(options.showWarning).toHaveBeenCalled();
	});

	it("buffers microphone PCM into a valid mono 16-bit WAV and commits the cloud transcript", async () => {
		cfgSttLanguage.set(settings, "en");
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "cloud transcript",
			usage: ZERO_USAGE,
		});
		const { stt, registry, stop, editor, options, samples } = capture(cloud, { getSessionId: () => "session-1" });
		await stt.toggle(editor, options);
		samples(new Float32Array([-1, -0.5, 0, 0.5, 1]));
		await stt.toggle(editor, options);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(transcribe).toHaveBeenCalledTimes(1);
		const [calledModel, request, callOptions] = transcribe.mock.calls[0]!;
		expect(calledModel).toBe(cloud);
		expect(request).toMatchObject({
			mimeType: "audio/wav",
			fileName: "dictation.wav",
			responseFormat: "json",
			language: "en",
		});
		expect(registry.resolver).toHaveBeenCalledWith(cloud, "session-1");
		expect(callOptions.signal).toBeInstanceOf(AbortSignal);

		const bytes = await readAudioBytes(request.audio);
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("RIFF");
		expect(view.getUint32(4, true)).toBe(bytes.byteLength - 8);
		expect(new TextDecoder().decode(bytes.subarray(8, 12))).toBe("WAVE");
		expect(new TextDecoder().decode(bytes.subarray(12, 16))).toBe("fmt ");
		expect(view.getUint32(16, true)).toBe(16);
		expect(view.getUint16(20, true)).toBe(1);
		expect(view.getUint16(22, true)).toBe(1);
		expect(view.getUint32(24, true)).toBe(16_000);
		expect(view.getUint32(28, true)).toBe(32_000);
		expect(view.getUint16(32, true)).toBe(2);
		expect(view.getUint16(34, true)).toBe(16);
		expect(new TextDecoder().decode(bytes.subarray(36, 40))).toBe("data");
		expect(view.getUint32(40, true)).toBe(10);
		expect(Array.from({ length: 5 }, (_, index) => view.getInt16(44 + index * 2, true))).toEqual([
			-32_768, -16_384, 0, 16_384, 32_767,
		]);
		expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
		expect(options.onStateChange.mock.calls.map(([next]) => next)).toEqual(["recording", "transcribing", "idle"]);
		// The landed text withdraws any stale status; an empty status drew an empty toast.
		expect(options.clearStatus).toHaveBeenCalledTimes(1);
		expect(options.showStatus).not.toHaveBeenCalledWith("");
	});

	it.each([
		{ manualSubmit: true, submissions: 0, deletions: 0 },
		{ manualSubmit: undefined, submissions: 1, deletions: 1 },
	])(
		"honors the capture submit policy for cloud dictation (manualSubmit=$manualSubmit)",
		async ({ manualSubmit, submissions, deletions }) => {
			cfgSttSubmitTrigger.set(settings, "say-submit");
			vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
				text: "please review this submit.",
				usage: ZERO_USAGE,
			});
			const { stt, editor, options, samples } = capture();
			await stt.start(editor, { ...options, manualSubmit });
			samples(new Float32Array([0.25]));
			await stt.stop();

			expect(editor.commitVolatileText).toHaveBeenCalledWith("please review this submit.");
			expect(editor.submit).toHaveBeenCalledTimes(submissions);
			expect(editor.deleteBeforeCursor).toHaveBeenCalledTimes(deletions);
			if (deletions) expect(editor.deleteBeforeCursor).toHaveBeenCalledWith(8);
		},
	);

	it("aborts an in-flight cloud request when the controller is disposed", async () => {
		let requestSignal: AbortSignal | undefined;
		const pending = Promise.withResolvers<TranscriptionResult>();
		vi.spyOn(transcription, "transcribeAudio").mockImplementation((_model, _request, options) => {
			requestSignal = options.signal;
			options.signal?.addEventListener(
				"abort",
				() => pending.reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")),
				{ once: true },
			);
			return pending.promise;
		});
		const { stt, editor, options, samples } = capture(cloud, { getSessionId: () => "session-2" });
		await stt.toggle(editor, options);
		samples(new Float32Array([0.25]));
		const stopping = stt.toggle(editor, options);
		expect(requestSignal?.aborted).toBe(false);
		stt.dispose();
		expect(requestSignal?.aborted).toBe(true);
		await stopping;
	});

	it("keeps the mic off after a hold that begins and ends while the previous clip is transcribing", async () => {
		const transcribed = Promise.withResolvers<TranscriptionResult>();
		vi.spyOn(transcription, "transcribeAudio").mockReturnValue(transcribed.promise);
		const { stt, microphone, editor, options, samples } = capture();
		await stt.start(editor, options);
		// An empty recording is never transcribed, so the first clip carries audio.
		samples(new Float32Array([0.25]));
		const transcribing = stt.stop();
		await stt.start(editor, options);
		transcribed.resolve({ text: "first clip", usage: ZERO_USAGE });
		await transcribing;
		await stt.stop();
		expect(stt.state).toBe("idle");
		expect(microphone).toHaveBeenCalledTimes(1);
		expect(editor.commitVolatileText).toHaveBeenCalledWith("first clip");
	});

	it("keeps local-inference models on the streaming worker path", async () => {
		const model = getBundledModel("local", "whisper-base");
		settings.setModelRole("dictation", "local/whisper-base");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
		const pushAudio = vi.fn();
		const stop = vi.fn().mockResolvedValue("local transcript");
		const startStream = vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
			pushAudio,
			stop,
			cancel: vi.fn(),
		});
		const cloudTranscribe = vi.spyOn(transcription, "transcribeAudio");
		const { stt, editor, options, samples } = capture(model);
		const pcm = new Float32Array([0.1, -0.1]);
		await stt.toggle(editor, options);
		samples(pcm);
		await stt.toggle(editor, options);
		expect(startStream).toHaveBeenCalledWith("whisper-base", expect.anything());
		expect(pushAudio).toHaveBeenCalledWith(pcm);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(cloudTranscribe).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("local transcript");
	});
	it("transcribes a whole wake recording once without opening a second microphone or streaming", async () => {
		const model = getBundledModel("local", "whisper-base");
		settings.setModelRole("dictation", "local/whisper-base");
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
		const transcribe = vi.spyOn(asrClient.sttClient, "transcribe").mockResolvedValue("whole request");
		const stream = vi.spyOn(asrClient.sttClient, "startStream");
		const capture = vi.fn(async () => ({ stop() {} }));
		controller = new STTController(capture, { settings, registry: registryFor(model) });
		const audio = new Float32Array([0.1, -0.1, 0.2]);
		expect(await controller.transcribeRecording(audio, new AbortController().signal)).toBe("whole request");
		expect(transcribe).toHaveBeenCalledTimes(1);
		expect(transcribe.mock.calls[0]?.[1]).toBe(audio);
		expect(stream).not.toHaveBeenCalled();
		expect(capture).not.toHaveBeenCalled();
	});

	it("submits the complete wake WAV to the configured cloud dictation model once", async () => {
		const model = getBundledModel("openai", "whisper-1");
		settings.setModelRole("dictation", "openai/whisper-1");
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockImplementation(async (_model, request) => {
			const bytes = await readAudioBytes(request.audio);
			expect(bytes.length).toBe(50);
			return { text: "whole cloud request", usage: ZERO_USAGE };
		});
		const capture = vi.fn(async () => ({ stop() {} }));
		controller = new STTController(capture, { settings, registry: registryFor(model) });
		expect(
			await controller.transcribeRecording(new Float32Array([0.1, -0.1, 0.2]), new AbortController().signal),
		).toBe("whole cloud request");
		expect(transcribe).toHaveBeenCalledTimes(1);
		expect(capture).not.toHaveBeenCalled();
	});
});
