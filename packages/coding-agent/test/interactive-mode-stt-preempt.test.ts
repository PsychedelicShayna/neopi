import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { BtwHistoryModel } from "../src/ui/overlays/panels/btw-history-panel-model";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings, settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import * as capture from "../src/stt/shared-audio-capture";
import * as asr from "../src/stt/asr-client";
import * as downloader from "../src/stt/downloader";
import { STTController } from "../src/stt/stt-controller";
import { createModeTerminal, pressKey } from "./helpers/mode-terminal";
import { cfgSttEnabled } from "../src/stt/settings";
import * as xai from "../src/stt/xai-stt";
import { initTheme } from "../src/ui/theme/service";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("fork-owned Ctrl+Space: xAI preempts configured dictation", () => {
	let saved: SettingsTestState;
	let directory: string;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let audio: capture.AudioSink[];
	let closed: number[];
	let toggles: Promise<void>[];
	let term: ReturnType<typeof createModeTerminal>;
	let throwOnStop: boolean;

	it.each(["\x00", "\x1b[32;5u", "\x1b[32;5:1u", "\x1b[27;5;32~"])(
		"keeps bare release repeats out of the draft after %j",
		async chord => {
			const configured = vi.spyOn(STTController.prototype, "holdStart");
			vi.useFakeTimers();
			try {
				send(chord);
				await toggles[0];
				for (let i = 0; i < 8; i++) {
					vi.advanceTimersByTime(40);
					send(" ");
				}
				expect(audio).toHaveLength(1);
				expect(configured).not.toHaveBeenCalled();
				expect(mode.composer.text()).toBe("Existing draft: ");
				send(chord);
				expect(toggles).toHaveLength(2);
				await toggles[1];
				vi.advanceTimersByTime(1000);
				for (let i = 0; i < 4; i++) {
					vi.advanceTimersByTime(40);
					send(" ");
				}
				await Promise.resolve();
				expect(audio).toHaveLength(2);
				expect(configured).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	function send(raw: string): void {
		mode.shell.input({ type: "key", key: decodeKey(raw, { kitty: true, backspaceIsCtrl: false })! });
	}

	it("swallows Kitty repeats and modifier transitions, but accepts explicit fresh presses", async () => {
		const configured = vi.spyOn(mode, "handleDictationToggle");
		const hold = vi.spyOn(STTController.prototype, "holdStart");
		vi.useFakeTimers();
		try {
			send("\x1b[32;5:1u");
			await toggles[0];
			for (let i = 0; i < 8; i++) {
				vi.advanceTimersByTime(40);
				send(i < 4 ? "\x1b[32;5:2u" : "\x1b[32;1:2u");
			}
			expect(toggles).toHaveLength(1);
			expect(configured).not.toHaveBeenCalled();
			expect(hold).not.toHaveBeenCalled();
			expect(mode.composer.text()).toBe("Existing draft: ");
			send("\x1b[32;1:3u");
			send("\x1b[32;5:1u");
			expect(toggles).toHaveLength(2);
			await toggles[1];
			send("\x1b[32;1:3u");
			send("\x1b[32;7:1u");
			expect(configured).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["\x00", "\x1b[32;5u", "\x1b[27;5;32~"])(
		"preserves deliberate overlay word separators after %j starts a new typing gesture",
		async chord => {
			const answer = mode.showHookInput("Filter");
			await term.waitFor(rows => rows.some(row => row.includes("Filter")));
			vi.useFakeTimers();
			try {
				send(chord);
				for (const key of ["a", " ", "b"]) {
					vi.advanceTimersByTime(20);
					send(key);
				}
				expect(toggles).toHaveLength(1);
				expect(mode.composer.text()).toBe("Existing draft: ");
				pressKey(mode.shell, "enter");
			} finally {
				vi.useRealTimers();
			}
			expect(await answer).toBe("a b");
		},
	);

	async function pressXai(): Promise<void> {
		const count = toggles.length;
		pressKey(mode.shell, "ctrl+space");
		expect(toggles).toHaveLength(count + 1);
		await toggles[count];
	}

	beforeAll(async () => {
		await initTheme();
	});
	beforeEach(async () => {
		saved = beginSettingsTest();
		const root = os.tmpdir();
		await fs.mkdir(root, { recursive: true });
		directory = await fs.mkdtemp(path.join(root, "regression-"));
		setAgentDir(directory);
		await Settings.init({ inMemory: true, cwd: directory });
		cfgSttEnabled.set(settings, true);
		settings.setModelRole("dictation", "openai/whisper-1");
		auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth);
		const model = registry.find("anthropic", "claude-sonnet-4-5")!;
		const dictation = registry.find("openai", "whisper-1")!;
		vi.spyOn(registry, "getAvailable").mockReturnValue([model, dictation, registry.find("local", "whisper-base")!]);
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(directory, directory),
			settings,
			modelRegistry: registry,
		});
		term = createModeTerminal();
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		vi.spyOn(mode, "showStatus").mockImplementation(() => {});
		toggles = [];
		throwOnStop = false;
		vi.spyOn(mode, "refreshSlashCommandState").mockResolvedValue(undefined);
		const toggle = mode.handleSTTToggle.bind(mode);
		vi.spyOn(mode, "handleSTTToggle").mockImplementation(() => {
			const pending = toggle();
			toggles.push(pending);
			return pending;
		});
		await mode.init({ suppressWelcomeIntro: true });
		audio = [];
		closed = [];
		vi.spyOn(capture, "sharedAudioCapture").mockImplementation((_rate, callback) => {
			const id = audio.length;
			audio.push(callback);
			return {
				stop: () => {
					closed.push(id);
					if (throwOnStop) throw new Error("stuck native recorder");
				},
			};
		});
		vi.spyOn(xai, "transcribeXaiAudio").mockResolvedValue("xAI words");
		mode.composer.setText("Existing draft: ");
	});
	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		vi.restoreAllMocks();
		await session?.dispose();
		auth?.close();
		restoreSettingsTestState(saved);
		await fs.rm(directory, { recursive: true, force: true });
	});

	it.each(["recording", "transcribing"] as const)(
		"preempts %s, preserves draft, and ignores late native results",
		async phase => {
			const result = Promise.withResolvers<transcription.TranscriptionResult>();
			const native = vi.spyOn(transcription, "transcribeAudio").mockReturnValue(result.promise);
			await mode.handleDictationToggle();
			expect(audio).toHaveLength(1);
			audio[0]!(null, new Float32Array([0.25]));
			const pending = phase === "transcribing" ? mode.handleDictationToggle() : Promise.resolve();
			if (phase === "transcribing") expect(native).toHaveBeenCalledTimes(1);

			await pressXai();
			expect(mode.showWarning).not.toHaveBeenCalled();
			expect(closed).toContain(0);
			expect(audio).toHaveLength(2);
			expect(mode.composer.text()).toBe("Existing draft: ");
			if (phase === "transcribing") expect(native.mock.calls[0]![2].signal?.aborted).toBe(true);
			// A retired provider and microphone are deliberately uncooperative after abort.
			result.resolve({ text: "WRONG native words", usage });
			await pending;
			audio[0]!(new Error("late retired mic error"), new Float32Array());
			expect(mode.composer.text()).toBe("Existing draft: ");
			expect(mode.sttIdle).toBe(false);
			audio[1]!(null, new Float32Array([0.5]));
			await pressXai();
			expect(mode.composer.text()).toBe("Existing draft: xAI words");
			expect(mode.sttIdle).toBe(true);
			expect(mode.showWarning).not.toHaveBeenCalled();
			// Taking over does not disable the selected configured provider.
			await mode.handleDictationToggle();
			expect(audio).toHaveLength(3);
			expect(mode.sttIdle).toBe(false);
		},
	);
	it.each(["resolve", "reject"] as const)(
		"retires configured startup before dependency setup can %s",
		async outcome => {
			settings.setModelRole("dictation", "local/whisper-base");
			const cached = Promise.withResolvers<boolean>();
			vi.spyOn(downloader, "isSttModelCached").mockReturnValue(cached.promise);
			vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
			const startStream = vi.spyOn(asr.sttClient, "startStream").mockReturnValue({
				pushAudio() {},
				stop: async () => "",
				cancel() {},
			});
			const pending = mode.handleDictationToggle();
			expect(audio).toHaveLength(0);
			await pressXai();
			expect(audio).toHaveLength(1);
			if (outcome === "resolve") cached.resolve(true);
			else cached.reject(new Error("retired dependency failure"));
			await pending;
			expect(startStream).not.toHaveBeenCalled();
			expect(audio).toHaveLength(1);
			expect(mode.showWarning).not.toHaveBeenCalled();
			expect(mode.composer.text()).toBe("Existing draft: ");
			expect(mode.sttIdle).toBe(false);
		},
	);

	it.each(["recording", "transcribing"] as const)(
		"retires streaming %s even if provider cancellation throws",
		async phase => {
			settings.setModelRole("dictation", "local/whisper-base");
			vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
			vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
			const stopped = Promise.withResolvers<string>();
			let partial: ((text: string) => void) | undefined;
			let segment: ((text: string, ...indices: number[]) => void) | undefined;
			vi.spyOn(asr.sttClient, "startStream").mockImplementation((_key, options) => {
				partial = options?.onPartial;
				segment = options?.onSegment;
				return {
					pushAudio() {},
					stop: () => stopped.promise,
					cancel() {
						throw new Error("provider stuck");
					},
				};
			});
			await mode.handleDictationToggle();
			segment?.("committed");
			const draft = mode.composer.text();
			partial?.("volatile");
			const pending = phase === "transcribing" ? mode.handleDictationToggle() : Promise.resolve();
			throwOnStop = true;
			await pressXai();
			throwOnStop = false;
			expect(audio).toHaveLength(2);
			expect(closed).toContain(0);
			expect(mode.composer.text()).toBe(draft);
			partial?.("late partial");
			segment?.("late segment");
			stopped.resolve("late final");
			await pending;
			expect(mode.composer.text()).toBe(draft);
			expect(mode.sttIdle).toBe(false);
			expect(mode.showWarning).not.toHaveBeenCalled();
		},
	);

	it.each(["failed", "disposed"] as const)("reaches xAI with a %s configured controller", async state => {
		let configured: STTController | undefined;
		const original = STTController.prototype.start;
		vi.spyOn(STTController.prototype, "start").mockImplementation(function (this: STTController, editor, callbacks) {
			configured = this;
			return original.call(this, editor, callbacks);
		});
		await mode.handleDictationToggle();
		if (state === "disposed") configured!.dispose();
		else audio[0]!(new Error("microphone failed"), new Float32Array());
		vi.spyOn(mode, "showWarning").mockClear();
		await pressXai();
		expect(audio).toHaveLength(2);
		expect(mode.sttIdle).toBe(false);
		expect(mode.showWarning).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"takes over an actual Space hold (latched=%s) and ignores its retired release",
		async latched => {
			const end = vi.spyOn(STTController.prototype, "holdEnd");
			vi.useFakeTimers();
			try {
				for (let i = 0; i < 4; i++) {
					vi.advanceTimersByTime(40);
					pressKey(mode.shell, "space");
				}
				await Promise.resolve();
				expect(audio).toHaveLength(1);
				if (latched) pressKey(mode.shell, "backspace");
				await pressXai();
				expect(audio).toHaveLength(2);
				vi.advanceTimersByTime(1000);
				expect(mode.sttIdle).toBe(false);
				expect(closed).toEqual([0]);
				expect(mode.composer.text()).toBe("Existing draft: ");
				expect(end).not.toHaveBeenCalled();
				send(" ");
				expect(mode.composer.text()).toBe("Existing draft:  ");
				expect(end).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("keeps xAI on the main composer while a modal owns keyboard focus", async () => {
		const answer = mode.showHookEditor("Filter", "overlay filter", undefined, { promptStyle: true });
		await term.waitFor(rows => rows.some(row => row.includes("overlay filter")));
		await pressXai();
		expect(audio).toHaveLength(1);
		audio[0]!(null, new Float32Array([0.5]));
		await pressXai();
		expect(mode.composer.text()).toBe("Existing draft: xAI words");
		pressKey(mode.shell, "enter");
		expect(await answer).toBe("overlay filter");
	});

	it("reaches the xAI toggle with a locked composer chain", async () => {
		mode.composer.chainLocked = true;
		await pressXai();
		expect(audio).toHaveLength(1);
		mode.composer.chainLocked = false;
	});

	it("does not let failed configured cleanup block the reserved xAI toggle", async () => {
		await mode.handleDictationToggle();
		vi.spyOn(mode.composer, "clearVolatileText").mockImplementationOnce(() => {
			throw new Error("retired target already disposed");
		});
		await pressXai();
		expect(audio).toHaveLength(2);
		expect(closed).toContain(0);
		expect(mode.showWarning).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"releases a configured latch in another prompt without stopping the new xAI capture (preflight=%s)",
		async cold => {
			const cached = Promise.withResolvers<boolean>();
			if (cold) {
				settings.setModelRole("dictation", "local/whisper-base");
				vi.spyOn(downloader, "isSttModelCached").mockReturnValue(cached.promise);
				vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
			}
			const input = new BtwHistoryModel({
				records: [
					{
						id: "a",
						leafId: null,
						question: "Initial",
						answer: "Answer",
						status: "complete",
						createdAt: 0,
						updatedAt: 0,
					},
				],
				onClose() {},
				onCopy() {},
				onCancel() {},
				onFollowUp: async () => true,
				canFollowUp: () => true,
				terminalRows: () => 30,
				spaceHold: target => mode.dictationSpaceHold(target),
			});
			expect(input.openFollowUp("a")).toBe(true);
			input.setDraft({ text: "Follow-up", cursor: 9 });
			const send = (raw: string) => input.key(decodeKey(raw, { kitty: false, backspaceIsCtrl: false })!);
			vi.useFakeTimers();
			try {
				for (let i = 0; i < 4; i++) {
					vi.advanceTimersByTime(40);
					send(" ");
				}
				await Promise.resolve();
				send("\x7f");
				expect(audio).toHaveLength(cold ? 0 : 1);
				await pressXai();
				vi.advanceTimersByTime(1000);
				send(" ");
				expect(input.composer?.draft.text).toBe("Follow-up ");
				expect(mode.sttIdle).toBe(false);
				expect(closed).toEqual(cold ? [] : [0]);
			} finally {
				cached.resolve(true);
				input.dispose();
				vi.useRealTimers();
			}
		},
	);
});
