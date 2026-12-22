import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import * as runtimeDirs from "@oh-my-pi/pi-utils/dirs";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings, settings } from "../src/config/settings";
import { ControlHost } from "../src/control/host";
import { ControlClient } from "../src/control/client";
import { EventBus } from "../src/utils/event-bus";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/session-observer-registry";
import { eventAudioCommand } from "../src/event-audio/observer";
import { cfgEventAudioMappingPath } from "../src/event-audio/settings";
import { cfgSttEnabled, cfgWakeEnabled } from "../src/stt/settings";
import * as xai from "../src/stt/xai-stt";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import * as asr from "../src/stt/asr-client";
import * as downloader from "../src/stt/downloader";
import * as capture from "../src/stt/shared-audio-capture";
import { STTController } from "../src/stt/stt-controller";
import { decodePcm16Wav } from "../src/stt/wav";
import { StreamingAudioPlayer } from "../src/tts/streaming-player";
import { ttsClient } from "../src/tts/tts-client";
import { vocalizer } from "../src/tts/vocalizer";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const silence = (ms: number) => new Float32Array(ms * 16);
const fixture = async (name: string) =>
	decodePcm16Wav(new Uint8Array(await Bun.file(`${import.meta.dir}/fixtures/wake-word/${name}.wav`).arrayBuffer()))
		.samples;
async function until(predicate: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !predicate(); i++) await Bun.sleep(5);
	expect(predicate()).toBe(true);
}

describe("interactive wake interruption keeps the next reply audible", () => {
	let saved: SettingsTestState;
	let directory: string;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ReturnType<typeof createModeTerminal>;
	let host: ControlHost;
	let workers: EventBus;
	let sink: capture.AudioSink | undefined;
	let modelCalls: number;
	let firstStream: AssistantMessageEventStream | undefined;
	let holdFirstGeneration: boolean;
	let heldPlayback: PromiseWithResolvers<void>;
	let heard: number[];
	let stopped: number[];
	const audioIds = new WeakMap<StreamingAudioPlayer, number>();

	beforeAll(async () => {
		await initTheme();
	});
	beforeEach(async () => {
		saved = beginSettingsTest();
		const root = path.join(saved.agentDir, "wake-barge-in");
		await fs.mkdir(root, { recursive: true });
		directory = await fs.mkdtemp(path.join(root, "audible-"));
		setAgentDir(directory);
		vi.spyOn(runtimeDirs, "getGlobalDaemonRuntimeDir").mockReturnValue(directory);
		await Settings.init({
			inMemory: true,
			cwd: directory,
			overrides: {
				"stt.wake.suppressWhileSpeaking": false,
				"voice.postprocess": "",
				"speech.enabled": true,
				"speech.enhanced": false,
				"speech.mode": "assistant",
				"tts.pacing": false,
				"compaction.enabled": false,
				"startup.quiet": true,
				modelRoles: { speech: "local/kokoro-paced" },
			},
		});
		auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth, undefined, { settings });
		vi.spyOn(registry, "getApiKey").mockResolvedValue("test-key");
		const model = registry.find("openai", "gpt-4o-mini")!;
		modelCalls = 0;
		holdFirstGeneration = false;
		firstStream = undefined;
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: () => {
				const stream = new AssistantMessageEventStream();
				const call = ++modelCalls;
				const message = createAssistantMessage(call === 1 ? "First reply." : "Steered reply.");
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "text_start", contentIndex: 0, partial: message });
					stream.push({
						type: "text_delta",
						contentIndex: 0,
						delta: message.content[0]!.type === "text" ? message.content[0]!.text : "",
						partial: message,
					});
					if (call === 1 && holdFirstGeneration) firstStream = stream;
					else stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(directory, directory),
			settings,
			modelRegistry: registry,
		});
		heard = [];
		stopped = [];
		heldPlayback = Promise.withResolvers<void>();
		vi.spyOn(StreamingAudioPlayer.prototype, "start").mockImplementation(() => {});
		vi.spyOn(StreamingAudioPlayer.prototype, "write").mockImplementation(function (this: StreamingAudioPlayer, pcm) {
			if (pcm.length !== 1) return; // Readiness chirps are not reply playback.
			const id = pcm[0]!;
			audioIds.set(this, id);
			heard.push(id);
		});
		vi.spyOn(StreamingAudioPlayer.prototype, "end").mockImplementation(function (this: StreamingAudioPlayer) {
			return audioIds.get(this) === 1 ? heldPlayback.promise : Promise.resolve();
		});
		vi.spyOn(StreamingAudioPlayer.prototype, "stop").mockImplementation(function (this: StreamingAudioPlayer) {
			const id = audioIds.get(this);
			if (id !== undefined) stopped.push(id);
			if (id === 1) heldPlayback.resolve();
		});
		vi.spyOn(ttsClient, "synthesize").mockImplementation(async (_model, text) => ({
			pcm: new Float32Array([text.includes("First") ? 1 : 2]),
			sampleRate: 24000,
		}));
		vi.spyOn(ttsClient, "synthesizeStream").mockImplementation(() => {
			const input = Promise.withResolvers<string>();
			return {
				push: text => input.resolve(text),
				end() {},
				chunks: (async function* () {
					const text = await input.promise;
					yield { pcm: new Float32Array([text.includes("First") ? 1 : 2]), sampleRate: 24000, index: 0, text };
				})(),
			};
		});
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
		vi.spyOn(asr.sttClient, "transcribe").mockResolvedValue("computer");
		vi.spyOn(STTController.prototype, "transcribeRecording")
			.mockResolvedValueOnce("Computer, first request")
			.mockResolvedValueOnce("Computer, redirect request");
		vi.spyOn(capture, "sharedAudioCapture").mockImplementation(
			capture.createSharedAudioCapture((_rate, callback) => {
				sink = callback;
				return {
					stop() {
						sink = undefined;
					},
				};
			}),
		);
		workers = new EventBus();
		host = new ControlHost({ session, role: "tui", dir: path.join(directory, "ctl"), tmuxPane: null });
		term = createModeTerminal();
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame, workers);
		vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		vi.spyOn(mode, "refreshSlashCommandState").mockResolvedValue(undefined);
		await mode.init({ suppressWelcomeIntro: true });
	});
	afterEach(async () => {
		heldPlayback?.resolve();
		firstStream?.push({ type: "done", reason: "stop", message: createAssistantMessage("First reply.") });
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await host?.close();
		await session?.dispose();
		vocalizer.clear();
		vocalizer.setModelSource(null);
		auth?.close();
		vi.restoreAllMocks();
		restoreSettingsTestState(saved);
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("keeps wake and local voice exclusive, releasing capture when both are off", async () => {
		expect(sink).toBeUndefined();
		cfgWakeEnabled.set(settings, true);
		await until(() => !!sink);
		const wakeSink = sink;
		await mode.handleLocalVoiceCommand("on");
		expect(mode.localVoiceActive).toBe(true);
		expect(sink).toBeDefined();
		expect(sink).not.toBe(wakeSink);
		await mode.handleLiveCommand();
		expect(mode.showWarning).toHaveBeenCalledWith(expect.stringContaining("/voice off"));
		await mode.handleLocalVoiceCommand("off");
		await until(() => !!sink);
		expect(mode.localVoiceActive).toBe(false);
		cfgWakeEnabled.set(settings, false);
		await until(() => !sink);
	});

	it("keeps one worker cue subscription across /new and releases it on off and stop", async () => {
		const cue = () => workers.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { status: "started", runToken: "worker-1" });
		const mapping = path.join(directory, "mapping.json");
		await Bun.write(mapping, JSON.stringify({ version: 1, clips: {} }));
		cfgEventAudioMappingPath.set(settings, mapping);
		const { EventSoundPlayer } = await import("../src/event-audio/player");
		const play = vi.spyOn(EventSoundPlayer.prototype, "play");
		const starts = () => play.mock.calls.filter(([ids]) => ids.includes("subagent.start")).length;
		cue();
		await eventAudioCommand(session, "on");
		await eventAudioCommand(session, "on");
		expect(starts()).toBe(0);
		cue();
		expect(starts()).toBe(1);
		expect(await session.newSession()).toBe(true);
		expect(await eventAudioCommand(session, "status")).toContain("sounds on");
		cue();
		expect(starts()).toBe(2);
		await eventAudioCommand(session, "off");
		cue();
		expect(starts()).toBe(2);
		await eventAudioCommand(session, "on");
		cue();
		expect(starts()).toBe(3);
		mode.stop();
		cue();
		expect(starts()).toBe(3);
		await expect(eventAudioCommand(session, "status")).rejects.toThrow("interactive harness");
	});

	it("blocks another client's live start and retires control capture before reserved xAI recording", async () => {
		cfgSttEnabled.set(settings, true);
		settings.setModelRole("dictation", "openai/whisper-1");
		await host.start();
		const frames: Record<string, unknown>[] = [];
		const connect = (label: string) =>
			new ControlClient({
				metadata: host.publication!.metadata(),
				label,
				kind: "cli",
				onFrame: frame => {
					if (label === "owner") frames.push(frame);
				},
			});
		const owner = connect("owner");
		const other = connect("other");
		try {
			await owner.connect();
			await other.connect();
			expect(await owner.request({ type: "dictation_start", captureId: "first" })).toMatchObject({ success: true });
			expect(await other.request({ type: "live_start" })).toMatchObject({
				success: false,
				error: expect.stringContaining("control client"),
			});
			const original = sink;
			expect(original).toBeDefined();
			const batch = vi.spyOn(xai, "transcribeXaiAudio").mockResolvedValue("Private request");
			await mode.handleSTTToggle();
			sink!(null, new Float32Array([0.5]));
			expect(sink).not.toBe(original);
			expect(host.dictationActive).toBe(false);
			expect(await other.request({ type: "dictation_start", captureId: "second" })).toMatchObject({
				success: false,
				error: expect.stringContaining("terminal"),
			});
			expect(batch).not.toHaveBeenCalled();
			await mode.handleSTTToggle();
			expect(mode.composer.text()).toBe("Private request");
			expect(sink).toBeUndefined();
			await owner.request({ type: "dictation_stop" });
			expect(frames.filter(f => f.type === "dictation_end")).toEqual([
				{ type: "dictation_end", captureId: "first", text: "", error: expect.stringContaining("Ctrl+Space") },
			]);
			expect(mode.showStatus).toHaveBeenCalledWith(expect.stringContaining("Ctrl+Space"));
			expect(frames.some(f => f.type === "dictation_transcript")).toBe(false);
		} finally {
			owner.close();
			other.close();
		}
	});

	it("reserves the terminal microphone while model preflight is pending", async () => {
		cfgSttEnabled.set(settings, true);
		settings.setModelRole("dictation", "local/whisper-base");
		const cached = Promise.withResolvers<boolean>();
		const probe = vi.spyOn(downloader, "isSttModelCached").mockReturnValue(cached.promise);
		const pending = mode.handleDictationToggle();
		try {
			expect(probe).toHaveBeenCalled();
			expect(host.presenter!.dictationBusy()).toBe(true);
			await expect(host.liveBridge!.start()).rejects.toThrow(/dictation|speech-to-text/i);
		} finally {
			await mode.handleSTTToggle();
			cached.resolve(true);
			await pending;
		}
		expect(mode.composerDictationRecording).toBe(true);
	});

	async function wake(): Promise<void> {
		sink?.(null, await fixture("computer"));
		sink?.(null, silence(1000));
		for (let i = 0; i < 32; i++) await Promise.resolve();
	}
	async function request(): Promise<void> {
		sink?.(null, await fixture("request"));
		sink?.(null, silence(3000));
	}

	it("sends the second /voice reply through real speakReply after interrupting first playback", async () => {
		const prompt = vi.spyOn(session, "prompt");
		const idle = vi.spyOn(session, "waitForIdle");
		const speak = vi.spyOn(vocalizer, "speakReply");
		await mode.handleLocalVoiceCommand("on");
		await wake();
		await request();
		await until(() => heard.includes(1));
		await wake();
		expect(stopped).toContain(1);
		await request();
		await until(() => heard.includes(2));
		expect(prompt.mock.calls.map(call => [call[0], call[1]?.streamingBehavior])).toEqual([
			["first request", "steer"],
			["redirect request", "steer"],
		]);
		expect(idle.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(speak.mock.calls.map(call => call[0])).toEqual(["First reply.", "Steered reply."]);
		expect(heard).toEqual([1, 2]);
		expect(mode.showWarning).not.toHaveBeenCalled();
	});

	it("speaks the steered turn after real session turn_start releases streaming interruption", async () => {
		holdFirstGeneration = true;
		const initial = session.prompt("first request");
		await until(() => firstStream !== undefined);
		// The partial sentence is flushed by the real vocalizer idle timer.
		await until(() => heard.includes(1));
		vocalizer.interruptTurn();
		expect(stopped).toContain(1);
		firstStream!.push({
			type: "text_delta",
			contentIndex: 0,
			delta: "Late text stays silent. ",
			partial: createAssistantMessage("First reply. Late text stays silent. "),
		});
		await Bun.sleep(1100);
		expect(heard).toEqual([1]);
		await session.prompt("redirect request", { streamingBehavior: "steer" });
		firstStream!.push({ type: "done", reason: "stop", message: createAssistantMessage("First reply.") });
		await initial;
		await session.waitForIdle();
		await until(() => heard.includes(2));
		expect(modelCalls).toBe(2);
		expect(heard).toEqual([1, 2]);
		expect(mode.showWarning).not.toHaveBeenCalled();
	});
});
