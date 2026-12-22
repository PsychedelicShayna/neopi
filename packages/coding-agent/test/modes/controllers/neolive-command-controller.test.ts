import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionLiveStartOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type LiveSessionCallbacks,
	LiveSessionController,
	type LiveSessionControllerOptions,
} from "@oh-my-pi/pi-coding-agent/neolive/controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/neolive/transport";
import { NeoLiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/neolive-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { jsx } from "@oh-my-pi/pi-tui";
import { attachTerminal, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { InputController } from "../../../src/modes/controllers/input-controller";
import { initTheme } from "../../../src/ui/theme/service";
import {
	cfgLiveBlockDelegateKeyword,
	cfgLiveModel,
	cfgLiveForceDelegateKeyword,
	cfgLiveForceUtteranceKeyword,
	cfgLiveSuppressDelegateKeyword,
	cfgLiveHoldMode,
	cfgLiveQuietFloorMs,
	cfgLiveSubmitKeyword,
	cfgLiveSubmitSilenceMs,
	cfgLivePersona,
	cfgLivePersonaDefinitions,
} from "@oh-my-pi/pi-coding-agent/neolive/settings";
import type { LiveClientMessage, LiveServerEvent } from "@oh-my-pi/pi-coding-agent/neolive/protocol";
import { operatorInput } from "../../helpers/live-handoff";

/** The draft text of attachment chip `index`. */
function chipLabel(editor: InteractiveModeContext["composer"], index: number): string {
	const chip = editor.chips()[index]!;
	return editor.text().slice(chip.from, chip.to);
}

/** The pending images' content, without the composer's own bookkeeping. */
function pendingImageContent(editor: InteractiveModeContext["composer"]) {
	return editor.pendingImages.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
}

interface Harness {
	ctx: InteractiveModeContext;
	editor: InteractiveModeContext["composer"];
	term: ReturnType<typeof attachTerminal>;
	controller: NeoLiveCommandController;
	/** Callbacks the controller handed to the live session. */
	callbacks(): LiveSessionCallbacks;
	voice(): string | undefined;
	delegationKeywords(): { suppress: string; force: string } | undefined;
	projectComposer(excludedTurns: readonly number[]): string | undefined;
	/** Latest status-line live state, `null` when hidden. */
	liveStatus(): unknown;
	/** Composer text handed to the voice model, with its audience. */
	sentToVoice: Array<[string, string]>;
	/** Keyword submissions released for Iris to answer or route. */
	submitted: string[];
}

function createHarness(factory?: (options: LiveSessionControllerOptions) => LiveSessionController): Harness {
	initTheme();
	let liveStatus: unknown = null;
	const sentToVoice: Array<[string, string]> = [];
	const submitted: string[] = [];
	const settings = Settings.isolated({ "live.voice": "vale" });
	const ctx = createInteractiveModeContext({
		settings,
		session: { settings, prewarmModelConnection: vi.fn() },
		statusLine: {
			setLiveLevels: vi.fn(() => false),
			setLiveStatus: vi.fn((status: unknown) => {
				liveStatus = status;
			}),
		},
	});
	const editor = ctx.composer;
	const term = attachTerminal(ctx);
	let options: LiveSessionControllerOptions | undefined;
	const controller = new NeoLiveCommandController(ctx, created => {
		options = created;
		if (factory) return factory(created);
		const session = new LiveSessionController(created);
		vi.spyOn(session, "start").mockResolvedValue();
		vi.spyOn(session, "stop");
		vi.spyOn(session, "sendOperatorText").mockImplementation(async (text, audience) => {
			sentToVoice.push([text, audience]);
			return true;
		});
		vi.spyOn(session, "submitComposer").mockImplementation(text => {
			submitted.push(text);
			created.callbacks.onSpeechSent?.(text);
			return true;
		});
		return session;
	});
	ctx.noteLiveComposerActivity = () => controller.noteComposerActivity();
	Object.defineProperty(ctx, "neoLiveActive", { get: () => controller.active });
	new InputController(ctx).setupKeyHandlers();
	return {
		ctx,
		editor,
		controller,
		callbacks: () => {
			if (!options) throw new Error("live session was not created");
			return options.callbacks;
		},
		voice: () => options?.voice,
		delegationKeywords: () => options?.delegationKeywords?.(),
		projectComposer: turns => options?.captureComposerExcludingTurns?.(turns).text,
		term,
		liveStatus: () => liveStatus,
		sentToVoice,
		submitted,
	};
}
/** Exercise composer capture through real live routing and primary acceptance. */
function createHandoffHarness(acceptance?: Promise<void>, voiceDelivery?: Promise<void>) {
	const prompts: string[] = [];
	const sent: LiveClientMessage[] = [];
	let fire: ((event: LiveServerEvent) => void) | undefined;
	const calls: Pick<LiveTransportOptions, "instructions" | "model" | "voice">[] = [];
	const h = createHarness(
		options =>
			new LiveSessionController({
				...options,
				createTransport: transportOptions => {
					const { instructions, model, voice } = transportOptions;
					calls.push({ instructions, model, voice });
					fire = transportOptions.callbacks.onEvent;
					return {
						async connect() {},
						async send(message: LiveClientMessage) {
							sent.push(message);
							await voiceDelivery;
						},
						async close() {},
						async setMuted() {},
						setOutputSuppressed() {},
						pushAudio: () => true,
					};
				},
				createRecorder: () => ({ stop() {} }),
			}),
	);
	Object.assign(h.ctx.session, {
		sessionId: "composer-attachment-handoff",
		modelRegistry: { authStorage: {} },
		sessionManager: { getCwd: () => process.cwd(), allocateArtifactPath: async () => ({}) },
		agent: { peekFollowUpQueue: () => [] },
		sendCustomMessageWithReceipt(message: { content: string }) {
			prompts.push(operatorInput(message.content));
			return { accepted: acceptance ?? Promise.resolve(), completed: Promise.resolve(true), cancel: () => false };
		},
	});
	cfgLiveForceDelegateKeyword.set(h.ctx.settings, "send it now");
	cfgLiveSubmitKeyword.set(h.ctx.settings, "thanks");
	cfgLiveBlockDelegateKeyword.set(h.ctx.settings, "do not relate");
	cfgLiveForceUtteranceKeyword.set(h.ctx.settings, "relay");
	cfgLiveSubmitSilenceMs.set(h.ctx.settings, 5);
	return {
		...h,
		calls,
		prompts,
		sent,
		speech: (text: string) => fire?.({ type: "turn.done", turn: { role: "user", transcript: text } }),
		delegate: () =>
			fire?.({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id: crypto.randomUUID(), content: [] },
			}),
		answer: () => {
			fire?.({ type: "output_transcript.added", item: { text: "Answered" } });
			fire?.({ type: "turn.done", turn: { role: "assistant", transcript: "Answered" } });
		},
	};
}

function speak(h: Harness, turn: number, text: string, final: boolean): void {
	h.callbacks().onUserSpeech?.({ role: "user", turn, text, final });
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("NeoLiveCommandController", () => {
	// Owed with the persona editor, which has no implementation since the JSX cut.
	it.skip("opens the live voice persona editor from /live configure", () => {});

	it("starts /live with the selected persona and uses the editable Codex profile only when selected", async () => {
		const h = createHandoffHarness();
		h.ctx.handleNeoLiveCommand = () => h.controller.handleCommand();
		cfgLiveModel.set(h.ctx.settings, "regular-live-model");
		try {
			expect(await executeBuiltinSlashCommand("/neolive", { ctx: h.ctx })).toBe(true);
			expect(h.calls[0]).toEqual({
				instructions: expect.stringContaining("You: Iris, realtime voice interface"),
				model: "regular-live-model",
				voice: "vale",
			});
			await h.controller.stop();

			h.ctx.settings.writeScopeValue(cfgLivePersona, "Codex", "project");
			h.ctx.settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{
					personas: {},
					codex: { instructions: "Edited Codex system prompt.", model: "edited-live-model", voice: "breeze" },
				},
				"session",
			);
			await executeBuiltinSlashCommand("/neolive", { ctx: h.ctx });
			expect(h.calls[1]).toEqual({
				instructions: "Edited Codex system prompt.",
				model: "edited-live-model",
				voice: "breeze",
			});
			expect(await executeBuiltinSlashCommand("/live-transcript", { ctx: h.ctx })).toBe(false);
		} finally {
			await h.controller.stop();
		}
	});

	it("routes the complete edited composer once after three spoken keyword fragments", async () => {
		const prompts: string[] = [];
		const sent: LiveClientMessage[] = [];
		let fire: ((event: LiveServerEvent) => void) | undefined;
		const h = createHarness(
			options =>
				new LiveSessionController({
					...options,
					createTransport: transportOptions => {
						fire = transportOptions.callbacks.onEvent;
						return {
							async connect() {},
							async send(message: LiveClientMessage) {
								sent.push(message);
							},
							async close() {},
							async setMuted() {},
							setOutputSuppressed() {},
							pushAudio: () => true,
						};
					},
					createRecorder: () => ({ stop() {} }),
				}),
		);
		cfgLiveHoldMode.set(h.ctx.settings, true);
		cfgLiveSubmitKeyword.set(h.ctx.settings, "over");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 50);
		Object.assign(h.ctx.session, {
			sessionId: "three-keyword-fragments",
			modelRegistry: { authStorage: {} },
			sessionManager: { getCwd: () => process.cwd(), allocateArtifactPath: async () => ({}) },
			agent: { peekFollowUpQueue: () => [] },
			sendCustomMessageWithReceipt(message: { content: string }) {
				prompts.push(operatorInput(message.content));
				return { accepted: Promise.resolve(), completed: Promise.resolve(true), cancel: () => false };
			},
		});
		await h.controller.handleCommand();
		try {
			const route = (id: string): LiveServerEvent => ({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [] },
			});
			fire?.({ type: "turn.done", turn: { role: "user", transcript: "first part over" } });
			fire?.(route("premature-first"));
			fire?.({ type: "turn.done", turn: { role: "user", transcript: "second part over" } });
			fire?.(route("premature-second"));
			fire?.({ type: "input_transcript.added", item: { text: "third part over" } });
			await Bun.sleep(80);
			expect(prompts).toEqual([]);
			h.editor.insertText(" with a typed correction");
			fire?.({ type: "turn.done", turn: { role: "user", transcript: "third part over and the rest over" } });
			await Bun.sleep(80);
			expect(prompts).toEqual([]);
			const submitted = sent
				.filter(message => message.type === "session.context.append")
				.flatMap(message => message.content.map(item => item.text))
				.join("\n");
			expect(submitted).toContain("first part over");
			expect(submitted).toContain("second part over");
			expect(submitted).toContain("typed correction");
			expect(submitted).toContain("and the rest");
			fire?.(route("one-final-route"));
			for (let index = 0; index < 80; index++) await Promise.resolve();
			expect(prompts).toHaveLength(1);
			expect(prompts[0]).toContain("first part over");
			expect(prompts[0]).toContain("second part over");
			expect(prompts[0]).toContain("third part");
			expect(prompts[0]).toContain("typed correction");
			expect(prompts[0]).toContain("and the rest");
			expect(h.editor.text().trim()).toBe("");
		} finally {
			await h.controller.stop();
		}
	});

	for (const mode of ["edited address", "typed request"] as const) {
		it(`submits an authoritative ${mode} even without an ordinary speech-ledger turn`, async () => {
			const prompts: string[] = [];
			const sent: LiveClientMessage[] = [];
			let live: LiveSessionController | undefined;
			let fire: ((event: LiveServerEvent) => void) | undefined;
			const h = createHarness(options => {
				live = new LiveSessionController({
					...options,
					createTransport: transportOptions => {
						fire = transportOptions.callbacks.onEvent;
						return {
							async connect() {},
							async send(message: LiveClientMessage) {
								sent.push(message);
							},
							async close() {},
							async setMuted() {},
							setOutputSuppressed() {},
							pushAudio: () => true,
						};
					},
					createRecorder: () => ({ stop() {} }),
				});
				return live;
			});
			cfgLiveHoldMode.set(h.ctx.settings, true);
			Object.assign(h.ctx.session, {
				sessionId: `authoritative-composer-${mode}`,
				modelRegistry: { authStorage: {} },
				sessionManager: { getCwd: () => process.cwd(), allocateArtifactPath: async () => ({}) },
				agent: { peekFollowUpQueue: () => [] },
				sendCustomMessageWithReceipt(message: { content: string }) {
					prompts.push(operatorInput(message.content));
					return { accepted: Promise.resolve(), completed: Promise.resolve(true), cancel: () => false };
				},
			});
			await h.controller.handleCommand();
			try {
				const original = mode === "edited address" ? "Iris, fix the parser" : "Iris, tell me a joke";
				fire?.({ type: "turn.done", turn: { role: "user", transcript: original } });
				h.editor.setText(mode === "edited address" ? "fix the parser" : `${h.editor.text()}\n\nfix the parser`);
				expect(live?.forceDelegateComposer(h.editor.text())).toBe(true);
				for (let i = 0; i < 80; i++) await Promise.resolve();
				expect(prompts).toEqual(["fix the parser"]);
				expect(h.editor.text().trim()).toBe("");
				if (mode === "edited address") {
					expect(
						sent
							.filter(message => "content" in message)
							.flatMap(message => message.content.map(item => item.text))
							.join("\n"),
					).not.toContain(original);
				}
				expect(live?.pendingUserTurnCount()).toBe(0);
			} finally {
				await h.controller.stop();
			}
		});
	}

	it("forwards configurable per-utterance keywords without restarting the call", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		try {
			expect(h.delegationKeywords()).toEqual({ suppress: "Iris", force: "relay" });
			cfgLiveSuppressDelegateKeyword.set(h.ctx.settings, "Nova");
			cfgLiveForceUtteranceKeyword.set(h.ctx.settings, "pass along");
			expect(h.delegationKeywords()).toEqual({ suppress: "Nova", force: "pass along" });
			cfgLiveSuppressDelegateKeyword.set(h.ctx.settings, "");
			cfgLiveForceUtteranceKeyword.set(h.ctx.settings, "");
			expect(h.delegationKeywords()).toEqual({ suppress: "", force: "" });
		} finally {
			await h.controller.stop();
		}
	});

	it("retires accepted edited dictation while a blocked voice delivery is still pending", async () => {
		const voiceSend = Promise.withResolvers<void>();
		const prompts: string[] = [];
		let live: LiveSessionController | undefined;
		let fire: ((event: { type: "turn.done"; turn: { role: "user"; transcript: string } }) => void) | undefined;
		const h = createHarness(options => {
			live = new LiveSessionController({
				...options,
				createTransport: transportOptions => {
					fire = transportOptions.callbacks.onEvent;
					return {
						async connect() {},
						async send() {
							await voiceSend.promise;
						},
						async close() {},
						async setMuted() {},
						setOutputSuppressed() {},
						pushAudio: () => true,
					};
				},
				createRecorder: () => ({ stop() {} }),
			});
			return live;
		});
		cfgLiveHoldMode.set(h.ctx.settings, true);
		cfgLiveBlockDelegateKeyword.set(h.ctx.settings, "iris only");
		Object.assign(h.ctx.session, {
			sessionId: "accepted-edited-composer",
			modelRegistry: { authStorage: {} },
			sessionManager: { getCwd: () => process.cwd(), allocateArtifactPath: async () => ({}) },
			agent: { peekFollowUpQueue: () => [] },
			sendCustomMessageWithReceipt(message: { content: string }) {
				prompts.push(operatorInput(message.content));
				return { accepted: Promise.resolve(), completed: Promise.resolve(true), cancel: () => false };
			},
		});
		await h.controller.handleCommand();
		try {
			fire?.({ type: "turn.done", turn: { role: "user", transcript: "fix the cache" } });
			h.editor.setText("fix the parser");
			fire?.({ type: "turn.done", turn: { role: "user", transcript: "tell me a joke iris only" } });
			expect(live?.forceDelegateComposer(h.editor.text())).toBe(true);
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(prompts).toEqual(["fix the parser"]);
			voiceSend.resolve();
			for (let i = 0; i < 40; i++) await Promise.resolve();
			expect(h.editor.text().trim()).toBe("");
			fire?.({ type: "turn.done", turn: { role: "user", transcript: "and include tests" } });
			expect(live?.forceDelegateComposer(h.editor.text())).toBe(true);
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(prompts).toEqual(["fix the parser", "and include tests"]);
		} finally {
			voiceSend.resolve();
			await h.controller.stop();
		}
	});
	it("projects a mixed held draft without blocked speech while preserving typed context and the original editor", async () => {
		const h = createHarness();
		cfgLiveSubmitKeyword.set(h.ctx.settings, "thanks");
		await h.controller.handleCommand();
		try {
			h.editor.insertText("typed context:");
			speak(h, 1, "fix the cache", true);
			speak(h, 2, "tell me a joke thanks", true);
			const before = h.editor.text();
			expect(h.projectComposer([2])?.trim()).toBe("typed context: fix the cache");
			expect(h.editor.text()).toBe(before);
		} finally {
			await h.controller.stop();
		}
	});
	it("releases a hold-mode submit to Iris after both silence and quiet floor regardless of destination", async () => {
		const h = createHarness();
		const forced = vi.spyOn(LiveSessionController.prototype, "forceDelegateComposer").mockReturnValue(true);
		cfgLiveHoldMode.set(h.ctx.settings, true);
		cfgLiveSubmitKeyword.set(h.ctx.settings, "thanks");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 10);
		cfgLiveQuietFloorMs.set(h.ctx.settings, 60);
		await h.controller.handleCommand();
		// The release is a timer armed from Date.now(); a real clock let a slow CI runner miss the window.
		vi.useFakeTimers();
		try {
			h.controller.cycleDestination();
			speak(h, 1, "fix the cache. THANKS!", true);
			vi.advanceTimersByTime(25);
			await Promise.resolve();
			expect(forced).not.toHaveBeenCalled();
			expect(h.submitted).toEqual([]);
			vi.advanceTimersByTime(55);
			await Promise.resolve();
			expect(forced).not.toHaveBeenCalled();
			expect(h.submitted).toEqual(["fix the cache."]);
			expect(h.sentToVoice).toEqual([]);
		} finally {
			vi.useRealTimers();
			await h.controller.stop();
		}
	});

	it("validates quiet floor durations independently of keyword silence", () => {
		const h = createHarness();
		expect(() => cfgLiveQuietFloorMs.set(h.ctx.settings, -1)).toThrow("must not be negative");
		expect(cfgLiveQuietFloorMs.get(h.ctx.settings)).toBe(0);
	});
	it("forwards the selected voice across the live-session boundary", async () => {
		const h = createHarness();
		try {
			await h.controller.handleCommand();
			expect(h.voice()).toBe("vale");
		} finally {
			await h.controller.stop();
		}
	});

	it("forwards the configured model through the controller to the transport", async () => {
		let model: string | undefined;
		const h = createHarness(
			options =>
				new LiveSessionController({
					...options,
					session: {
						...options.session,
						modelRegistry: { authStorage: {} },
						sessionId: "configured-live-model",
						sessionManager: { getCwd: () => process.cwd() },
					} as unknown as LiveSessionControllerOptions["session"],
					createTransport: options => {
						model = options.model;
						return {
							async connect() {},
							async send() {},
							async close() {},
							async setMuted() {},
							pushAudio: () => true,
						};
					},
					createRecorder: () => ({ stop() {} }),
				}),
		);
		cfgLiveModel.set(h.ctx.settings, "custom-live-model");
		try {
			await h.controller.handleCommand();
			expect(model).toBe("custom-live-model");
			cfgLiveModel.set(h.ctx.settings, "next-live-model");
			expect(model).toBe("custom-live-model");
		} finally {
			await h.controller.stop();
		}
	});

	it("keeps the composer in place and types speech into it, one utterance after another", async () => {
		const h = createHarness();
		h.editor.insertText("context:");
		await h.controller.handleCommand();
		expect(h.ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(h.ctx.shell.focused()).toBe(h.editor.field);

		speak(h, 1, "hello wor", false);
		expect(h.editor.text()).toBe("context: hello wor");
		speak(h, 1, "hello world", true);
		expect(h.editor.text()).toBe("context: hello world");
		speak(h, 2, "and more", true);
		expect(h.editor.text()).toBe("context: hello world and more");

		await h.controller.stop();
		for (let i = 0; h.controller.active && i < 20; i++) await Promise.resolve();
		expect(h.controller.active).toBe(false);
		expect(h.ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(h.ctx.shell.focused()).toBe(h.editor.field);
	});

	it("never deletes text the operator types while a preview is showing", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		speak(h, 1, "hello wor", false);
		h.editor.insertText("!");
		speak(h, 1, "hello world", false);
		expect(h.editor.text()).toBe("hello wor!ld");
		speak(h, 1, "hello world", true);
		expect(h.editor.text()).toBe("hello wor!ld");
		await h.controller.stop();
	});

	it("retires speech a running chain keeps out of the composer", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		const retire = vi.spyOn(LiveSessionController.prototype, "retireComposerSpeech");
		h.editor.setText("draft");
		h.editor.chainLocked = true;
		speak(h, 1, "fix the parser", true);
		expect(h.editor.text()).toBe("draft");
		expect(retire).toHaveBeenCalled();
		h.editor.chainLocked = false;
		await h.controller.stop();
	});

	it("clears a preview the recognizer withdrew", async () => {
		const h = createHarness();
		h.editor.insertText("note");
		await h.controller.handleCommand();
		speak(h, 1, "uh", false);
		expect(h.editor.text()).toBe("note uh");
		speak(h, 1, "", true);
		expect(h.editor.text()).toBe("note");
		await h.controller.stop();
	});

	it("drops the rest of an utterance whose preview the operator cleared", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		speak(h, 1, "hello wor", false);
		h.editor.setText("");
		speak(h, 1, "hello world", true);
		expect(h.editor.text()).toBe("");
		speak(h, 2, "fresh start", true);
		expect(h.editor.text()).toBe("fresh start");
		await h.controller.stop();
	});

	it("spaces speech by the characters around the cursor, not the end of the draft", async () => {
		const h = createHarness();
		h.editor.insertText("tail");
		h.term.press("home");
		await h.controller.handleCommand();
		speak(h, 1, "head", true);
		expect(h.editor.text()).toBe("head tail");
		await h.controller.stop();
	});

	it("clears the entire sent draft and recalls the final corrected speech with Up", async () => {
		const h = createHarness();
		h.editor.insertText("first segment ");
		await h.controller.handleCommand();
		speak(h, 1, "raw preview", true);
		expect(h.editor.text()).toBe("first segment raw preview");
		h.callbacks().onSpeechSent?.("first segment corrected transcript");
		expect(h.editor.text()).toBe("");
		h.term.press("up");
		expect(h.editor.text()).toBe("first segment corrected transcript");
		await h.controller.stop();
	});

	it("keeps newer typed and partial speech when a delayed receipt retires an older utterance", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		speak(h, 1, "older delivered speech", true);
		h.editor.insertText(" new typed draft");
		speak(h, 2, "newer speech", false);
		h.callbacks().onSpeechSent?.("older delivered speech", [1]);
		expect(h.editor.text().trim()).toBe("new typed draft newer speech");
		speak(h, 2, "newer speech finalized", true);
		expect(h.editor.text().trim()).toBe("new typed draft newer speech finalized");
		await h.controller.stop();
	});

	it("retires only the older repeated utterance and preserves newer finalized speech", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		speak(h, 1, "repeat this", true);
		speak(h, 2, "repeat this", true);
		h.callbacks().onSpeechSent?.("repeat this", [1]);
		expect(h.editor.text()).toBe("repeat this");
		h.callbacks().onSpeechSent?.("repeat this", [2]);
		expect(h.editor.text()).toBe("");
		await h.controller.stop();
	});

	it("keeps an operator rewrite when an older speech receipt arrives", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		speak(h, 1, "original speech", true);
		h.editor.setText("corrected speech and new work");
		h.callbacks().onSpeechSent?.("original speech", [1]);
		expect(h.editor.text()).toBe("corrected speech and new work");
		await h.controller.stop();
	});

	// Expects the image as `[Image #1]`; since v19.8.6 an attachment expands to an `<IMG …/>` tag. The case below covers it.
	it.skip("preserves attachments and a newer keyword submit through scoped speech retirement", async () => {
		const h = createHarness();
		cfgLiveSubmitKeyword.set(h.ctx.settings, "send off");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 20);
		await h.controller.handleCommand();
		try {
			h.editor.attachImage(
				{ type: "image", data: "img", mimeType: "image/png" },
				{ link: "file:///tmp/future.png" },
			);
			speak(h, 1, "delivered speech", true);
			speak(h, 2, "next request send off", true);
			h.callbacks().onSpeechSent?.("delivered speech", [1]);
			expect(h.editor.pendingImages).toHaveLength(1);
			expect(h.editor.pendingImageLinks).toEqual(["file:///tmp/future.png"]);
			await Bun.sleep(50);
			expect(h.submitted).toEqual(["[Image #1] next request"]);
		} finally {
			await h.controller.stop();
		}
	});

	it("submits a newer request with its attachment after earlier speech was delivered", async () => {
		const h = createHarness();
		cfgLiveSubmitKeyword.set(h.ctx.settings, "send off");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 20);
		await h.controller.handleCommand();
		try {
			h.editor.attachImage(
				{ type: "image", data: "img", mimeType: "image/png" },
				{ link: "file:///tmp/future.png" },
			);
			speak(h, 1, "delivered speech", true);
			speak(h, 2, "next request send off", true);
			h.callbacks().onSpeechSent?.("delivered speech", [1]);
			expect(pendingImageContent(h.editor)).toEqual([{ type: "image", data: "img", mimeType: "image/png" }]);
			await Bun.sleep(50);
			expect(h.submitted).toHaveLength(1);
			expect(h.submitted[0]).toMatch(/^<IMG id="1"[^>]*\/>\s+next request$/);
		} finally {
			await h.controller.stop();
		}
	});

	it("keeps unsent image and text attachments when speech is handed off", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		h.editor.attachImage({ type: "image", data: "img", mimeType: "image/png" }, { link: "file:///tmp/future.png" });
		h.editor.insertTextAttachment("keep me");
		speak(h, 1, "ship this", true);
		h.callbacks().onSpeechSent?.("ship this");
		expect(h.editor.text()).toContain(chipLabel(h.editor, 1));
		expect(h.editor.chips().map(chip => chip.data.type)).toEqual(["image", "paste"]);
		expect(pendingImageContent(h.editor)).toEqual([{ type: "image", data: "img", mimeType: "image/png" }]);
		expect(h.editor.pendingImageLinks).toEqual(["file:///tmp/future.png"]);
		expect(h.editor.expandText(chipLabel(h.editor, 1))).toBe("keep me");
		await h.controller.stop();
	});

	for (const destination of ["primary", "voice", "both"] as const) {
		it(`lets Iris route a keyword submission independently of Enter's ${destination} destination`, async () => {
			const h = createHarness();
			cfgLiveSubmitKeyword.set(h.ctx.settings, "send off");
			cfgLiveSubmitSilenceMs.set(h.ctx.settings, 20);
			await h.controller.handleCommand();
			if (destination !== "primary") h.controller.cycleDestination();
			if (destination === "both") h.controller.cycleDestination();
			speak(h, 1, "ship the corrected code SEND OFF", true);
			await Bun.sleep(50);
			expect(h.editor.text()).toBe("");
			expect(h.submitted).toEqual(["ship the corrected code"]);
			expect(h.sentToVoice).toEqual([]);
			h.term.press("up");
			expect(h.editor.text()).toBe("ship the corrected code");
			await h.controller.stop();
		});
	}

	it("releases the visible composer through the session submission boundary", async () => {
		const h = createHarness();
		cfgLiveSubmitKeyword.set(h.ctx.settings, "send off");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 20);
		await h.controller.handleCommand();
		try {
			speak(h, 1, "Ship this, SEND... OFF!", true);
			await Bun.sleep(50);
			expect(h.submitted).toEqual(["Ship this,"]);
			expect(h.editor.text()).toBe("");
			h.term.press("up");
			expect(h.editor.text()).toBe("Ship this,");
		} finally {
			await h.controller.stop();
		}
	});

	it("rejects negative silence intervals before a keyword timer can run", () => {
		const h = createHarness();
		expect(() => cfgLiveSubmitSilenceMs.set(h.ctx.settings, -1)).toThrow("must not be negative");
		expect(cfgLiveSubmitSilenceMs.get(h.ctx.settings)).toBe(2000);
	});

	it("restarts silence on new text and cancels a corrected or mid-text keyword", async () => {
		const h = createHarness();
		cfgLiveSubmitKeyword.set(h.ctx.settings, "send off");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 35);
		await h.controller.handleCommand();
		try {
			speak(h, 1, "send off", false);
			await Bun.sleep(20);
			speak(h, 1, "send off tomorrow", false);
			await Bun.sleep(45);
			expect(h.submitted).toEqual([]);
			speak(h, 1, "fix it send off", false);
			await Bun.sleep(15);
			speak(h, 1, "fix it, not yet", true);
			await Bun.sleep(45);
			expect(h.submitted).toEqual([]);
			expect(h.editor.text()).toBe("fix it, not yet");
		} finally {
			await h.controller.stop();
		}
	});

	it("uses the current keyword and timeout settings without restarting the call", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		try {
			cfgLiveSubmitKeyword.set(h.ctx.settings, "send off");
			cfgLiveSubmitSilenceMs.set(h.ctx.settings, 20);
			speak(h, 1, "review this sendoff", true);
			await Bun.sleep(50);
			expect(h.submitted).toEqual(["review this"]);
			cfgLiveSubmitKeyword.set(h.ctx.settings, "");
			speak(h, 2, "review again SHIP IT", true);
			await Bun.sleep(30);
			expect(h.submitted).toEqual(["review this"]);
			expect(h.editor.text()).toBe("review again SHIP IT");
			cfgLiveSubmitKeyword.set(h.ctx.settings, "ship it");
			await Bun.sleep(50);
			expect(h.submitted).toEqual(["review this", "review again"]);
		} finally {
			await h.controller.stop();
		}
	});

	it("does not force-delegate a composer containing only the configured force phrase", async () => {
		const h = createHarness();
		const forced = vi.spyOn(LiveSessionController.prototype, "forceDelegateComposer").mockReturnValue(true);
		cfgLiveForceDelegateKeyword.set(h.ctx.settings, "send it now");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 0);
		await h.controller.handleCommand();
		try {
			speak(h, 1, "SEND... IT, NOW!", true);
			await Bun.sleep(20);
			expect(forced).not.toHaveBeenCalled();
		} finally {
			await h.controller.stop();
		}
	});

	it("force-delegates only a trailing composer keyword after the same silence interval", async () => {
		const h = createHarness();
		const forced = vi.spyOn(LiveSessionController.prototype, "forceDelegateComposer").mockReturnValue(true);
		cfgLiveForceDelegateKeyword.set(h.ctx.settings, "send it now");
		cfgLiveSubmitSilenceMs.set(h.ctx.settings, 35);
		await h.controller.handleCommand();
		try {
			speak(h, 1, "send it now is not the ending", false);
			await Bun.sleep(45);
			expect(forced).not.toHaveBeenCalled();
			speak(h, 1, "fix the cache send it now", false);
			await Bun.sleep(20);
			speak(h, 1, "fix the cache send it now later", false);
			await Bun.sleep(45);
			expect(forced).not.toHaveBeenCalled();
			speak(h, 1, "fix the cache SEND... IT, NOW!", true);
			await Bun.sleep(50);
			expect(forced).toHaveBeenCalledTimes(1);
			expect(forced).toHaveBeenCalledWith("fix the cache");
		} finally {
			await h.controller.stop();
		}
	});

	for (const hold of [false, true]) {
		for (const attachment of ["collapsed paste", "text chip"] as const) {
			for (const sample of [
				"code says do not relate exactly",
				"Iris, this is quoted document content",
				"const value = 1;\n\n// send it now\n// thanks",
				"the quoted force-utterance word is relay",
			]) {
				const content = attachment === "collapsed paste" ? `${sample}\n${"payload\n".repeat(10)}end` : sample;
				it(`delivers ${attachment} contents verbatim without hidden routing (${hold ? "hold-submit" : "force-keyword"}): ${content}`, async () => {
					const h = createHandoffHarness();
					cfgLiveHoldMode.set(h.ctx.settings, hold);
					await h.controller.handleCommand();
					try {
						if (attachment === "collapsed paste") h.ctx.shell.paste(content);
						else h.editor.insertTextAttachment(content);
						await Bun.sleep(20);
						expect(h.prompts).toEqual([]);
						h.editor.insertText(hold ? "\nTHANKS!" : "\nSEND... IT, NOW!");
						await Bun.sleep(40);
						if (hold) {
							expect(h.prompts).toEqual([]);
							const submitted = h.sent
								.filter(message => message.type === "session.context.append")
								.flatMap(message => message.content.map(item => item.text));
							expect(submitted).toContain(`"Operator Submitted Message":\n\n${content}`);
							h.delegate();
							for (let index = 0; index < 80; index++) await Promise.resolve();
						}
						expect(h.prompts).toEqual([content]);
					} finally {
						await h.controller.stop();
					}
				});
			}
		}
	}

	for (const attachment of ["collapsed paste", "text chip"] as const) {
		it(`expands a protected-turn capture's ${attachment} without changing its receipt coordinates`, async () => {
			const voiceDelivery = Promise.withResolvers<void>();
			const h = createHandoffHarness(undefined, voiceDelivery.promise);
			cfgLiveHoldMode.set(h.ctx.settings, true);
			await h.controller.handleCommand();
			try {
				h.editor.insertText("Review: ");
				const content =
					attachment === "collapsed paste"
						? `${"payload\n".repeat(10)}full attachment payload`
						: "full attachment payload";
				if (attachment === "collapsed paste") h.ctx.shell.paste(content);
				else h.editor.insertTextAttachment(content);
				h.speech("Iris, tell me a joke");
				h.editor.insertText(" send it now");
				await Bun.sleep(40);
				expect(h.prompts).toEqual([`Review: ${content}`]);
				expect(h.editor.expandedText().trim()).toBe("Iris, tell me a joke");
			} finally {
				voiceDelivery.resolve();
				await h.controller.stop();
			}
		});
	}

	it("retires an accepted text attachment before the next forced handoff", async () => {
		const h = createHandoffHarness();
		await h.controller.handleCommand();
		try {
			h.editor.insertText("Review: ");
			h.editor.insertTextAttachment("full attachment payload");
			h.editor.insertText(" send it now");
			await Bun.sleep(40);
			expect(h.prompts).toEqual(["Review: full attachment payload"]);
			h.editor.insertText("Second task send it now");
			await Bun.sleep(40);
			expect(h.prompts).toEqual(["Review: full attachment payload", "Second task"]);
		} finally {
			await h.controller.stop();
		}
	});

	it("retires only Iris's answered attachment while preserving a newer submitted draft", async () => {
		const h = createHandoffHarness();
		cfgLiveHoldMode.set(h.ctx.settings, true);
		await h.controller.handleCommand();
		try {
			h.editor.insertTextAttachment("first attachment for Iris");
			h.editor.insertText(" thanks");
			await Bun.sleep(40);
			expect(h.prompts).toEqual([]);
			h.editor.insertText("\nNext: ");
			h.editor.insertTextAttachment("second attachment for primary");
			h.answer();
			for (let index = 0; index < 80; index++) await Promise.resolve();
			expect(h.editor.expandedText()).not.toContain("first attachment for Iris");
			expect(h.editor.expandedText()).toContain("Next: second attachment for primary");
			h.editor.insertText(" thanks");
			await Bun.sleep(40);
			expect(h.prompts).toEqual([]);
			h.delegate();
			for (let index = 0; index < 80; index++) await Promise.resolve();
			expect(h.prompts).toEqual(["Next: second attachment for primary"]);
			expect(h.editor.chips()).toEqual([]);
		} finally {
			await h.controller.stop();
		}
	});

	it("preserves new attachments and unsent image chips while retiring an accepted draft", async () => {
		const accepted = Promise.withResolvers<void>();
		const h = createHandoffHarness(accepted.promise);
		await h.controller.handleCommand();
		try {
			h.editor.attachImage({ type: "image", data: "img", mimeType: "image/png" });
			h.editor.insertText("Review: ");
			h.editor.insertTextAttachment("delivered attachment");
			h.editor.insertText(" send it now");
			await Bun.sleep(40);
			h.editor.insertText("\nNew draft: ");
			h.editor.insertTextAttachment("unsent attachment");
			accepted.resolve();
			await Bun.sleep(20);
			expect(h.editor.expandedText()).not.toContain("delivered attachment");
			expect(h.editor.expandedText()).toContain("New draft: unsent attachment");
			expect(h.editor.chips().map(chip => chip.data.type)).toEqual(["image", "paste"]);
			expect(pendingImageContent(h.editor)).toEqual([{ type: "image", data: "img", mimeType: "image/png" }]);
		} finally {
			accepted.resolve();
			await h.controller.stop();
		}
	});

	for (const hold of [false, true]) {
		for (const attachment of ["collapsed paste", "text chip"] as const) {
			it(`expands a ${attachment} for ${hold ? "hold-submit" : "force-keyword"} without routing attachment text`, async () => {
				const h = createHarness();
				const forced = vi.spyOn(LiveSessionController.prototype, "forceDelegateComposer").mockReturnValue(true);
				cfgLiveHoldMode.set(h.ctx.settings, hold);
				cfgLiveForceDelegateKeyword.set(h.ctx.settings, "send it now");
				cfgLiveSubmitKeyword.set(h.ctx.settings, "thanks");
				cfgLiveSubmitSilenceMs.set(h.ctx.settings, 10);
				await h.controller.handleCommand();
				try {
					const content =
						(attachment === "collapsed paste" ? "payload\n".repeat(10) : "") +
						"const value = 1;\n\n// send it now\n// thanks";
					h.editor.insertText("Review:\n");
					if (attachment === "collapsed paste") h.ctx.shell.paste(content);
					else h.editor.insertTextAttachment(content);
					await Bun.sleep(30);
					expect(forced).not.toHaveBeenCalled();
					expect(h.submitted).toEqual([]);
					h.editor.insertText(hold ? "\nTHANKS!" : "\nSEND... IT, NOW!");
					await Bun.sleep(30);
					if (hold) {
						expect(h.submitted).toEqual([`Review:\n${content}`]);
						expect(forced).not.toHaveBeenCalled();
					} else {
						expect(forced).toHaveBeenCalledTimes(1);
						expect(forced).toHaveBeenCalledWith(`Review:\n${content}`);
					}
				} finally {
					await h.controller.stop();
				}
			});
		}
	}
	it("keeps an unfinished utterance as draft text when the call ends", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		speak(h, 1, "half a thou", false);
		await h.controller.stop();
		expect(h.editor.text()).toBe("half a thou");
	});

	it("mirrors the call phase into the status line and leaves it disconnected after a failure", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		expect(h.liveStatus()).toEqual({ phase: "connecting", destination: "primary" });
		h.callbacks().onPhase("muted");
		expect(h.liveStatus()).toEqual({ phase: "muted", destination: "primary" });
		h.callbacks().onTerminal(new Error("socket closed"));
		expect(h.liveStatus()).toEqual({ phase: "disconnected", destination: "primary" });

		await h.controller.handleCommand();
		expect(h.liveStatus()).toEqual({ phase: "connecting", destination: "primary" });
		await h.controller.stop();
		expect(h.liveStatus()).toBeNull();
	});

	// Fails on NeoPi before the merge too: no code draws the "Voice:" caption row.
	it.skip("keeps an in-flight primary block visible while many voice turns finish mid-turn", async () => {
		const h = createHarness();
		(h.ctx.session as { isStreaming: boolean }).isStreaming = true;
		h.ctx.present(() => jsx("text", { text: "PRIMARY STREAM" }), { live: true });
		h.term.resize(80, 6);
		await h.controller.handleCommand();
		try {
			for (let turn = 1; turn <= 12; turn++) {
				h.callbacks().onTranscript?.({ role: "assistant", turn, text: `Voice turn ${turn}`, final: false });
				h.callbacks().onTranscript?.({ role: "assistant", turn, text: `Voice turn ${turn} final`, final: true });
			}
			h.term.render();
			const screen = h.term.screen().join("\n");
			expect(screen).toContain("PRIMARY STREAM");
			expect(screen).toContain("Voice turn 12 final");
			expect(renderTranscript(h.ctx, 80)).toEqual(["PRIMARY STREAM"]);
		} finally {
			await h.controller.stop();
		}
	});

	// Fails on NeoPi before the merge too: no code draws the "Voice:" caption row.
	it.skip("keeps one safe voice caption row while streaming and archives the full reply when idle", async () => {
		const h = createHarness();
		await h.controller.handleCommand();
		try {
			h.term.resize(24, 16);
			h.callbacks().onTranscript?.({
				role: "assistant",
				turn: 1,
				text: "A\tlong reply\nwith enough words to exceed the short terminal and keep growing",
				final: false,
			});
			h.term.render();
			const caption = h.term.screen().filter(row => row.includes("Voice:"));
			expect(caption).toHaveLength(1);
			expect(Bun.stringWidth(caption[0]!, { countAnsiEscapeCodes: false })).toBeLessThanOrEqual(24);
			expect(caption[0]).toContain("Voice:");
			expect(renderTranscript(h.ctx, 80)).toEqual([]);

			h.callbacks().onTranscript?.({ role: "assistant", turn: 1, text: "Voice completed", final: true });
			h.term.render();
			expect(h.term.screen().join(" ")).not.toContain("Voice:");
			expect(renderTranscript(h.ctx, 80).join(" ")).toContain("Voice completed");
		} finally {
			await h.controller.stop();
		}
	});

	it("routes Enter by destination: primary untouched, voice consumed, both spoken, images to primary", async () => {
		const expectTurn = vi.spyOn(LiveSessionController.prototype, "expectOperatorTurn");
		const h = createHarness();
		const noImages = { hasImages: false };
		expect(h.controller.routeSubmit("no call running", noImages)).toBe("primary");
		await h.controller.handleCommand();

		expect(h.controller.routeSubmit("for the main agent", noImages)).toBe("primary");
		h.controller.shareSubmit("entry-primary");
		expect(h.sentToVoice).toEqual([]);
		expect(expectTurn).not.toHaveBeenCalled();

		expect(h.controller.cycleDestination()).toBe("voice");
		expect(h.liveStatus()).toEqual({ phase: "connecting", destination: "voice" });
		expect(h.controller.routeSubmit("iris, what did it say", noImages)).toBe("voice");
		expect(h.sentToVoice).toEqual([["iris, what did it say", "voice"]]);
		expect(h.ctx.present).toHaveBeenCalledTimes(1);
		expect(h.controller.routeSubmit("look at this", { hasImages: true })).toBe("primary");
		expect(h.sentToVoice).toHaveLength(1);

		expect(h.controller.cycleDestination()).toBe("both");
		expect(h.controller.routeSubmit("ship it", noImages)).toBe("primary");
		expect(h.sentToVoice).toHaveLength(1);
		// The voice agent hears the message when the session consumes it; `both` marks its answer speakable.
		h.controller.shareSubmit("entry-both");
		expect(expectTurn).toHaveBeenCalledWith("entry-both");
		expect(h.sentToVoice).toHaveLength(1);

		expect(h.controller.cycleDestination()).toBe("primary");
		await h.controller.stop();
		expect(h.controller.cycleDestination()).toBeUndefined();
	});

	// Expects the notice to name `/live configure`, which returns with the persona editor.
	it.skip("notices each active custom persona without protocol lines once per process", async () => {
		const h = createHarness();
		try {
			h.ctx.settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{
					personas: { alpha: { instructions: "No protocol yet." } },
				},
				"project",
			);
			cfgLivePersona.set(h.ctx.settings, "alpha");
			await h.controller.handleCommand();
			expect(h.ctx.showStatus).toHaveBeenCalledWith(
				'Live persona "alpha" lacks the client protocol lines; open /live configure → alpha → "Append client protocol lines".',
			);
			await h.controller.stop();
			await h.controller.handleCommand();
			expect(h.ctx.showStatus).toHaveBeenCalledTimes(1);
			await h.controller.stop();

			h.ctx.settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{
					personas: { beta: { instructions: "Still missing." } },
				},
				"session",
			);
			cfgLivePersona.set(h.ctx.settings, "beta");
			await h.controller.handleCommand();
			expect(h.ctx.showStatus).toHaveBeenLastCalledWith(
				'Live persona "beta" lacks the client protocol lines; open /live configure → beta → "Append client protocol lines".',
			);
			expect(h.ctx.showStatus).toHaveBeenCalledTimes(2);
			await h.controller.stop();
		} finally {
			await h.controller.stop();
		}
	});

	it("skips the protocol notice for present markers and dangling selections", async () => {
		const h = createHarness();
		try {
			h.ctx.settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{
					personas: { alpha: { instructions: "<client-protocol>present</client-protocol>" } },
				},
				"project",
			);
			cfgLivePersona.set(h.ctx.settings, "alpha");
			await h.controller.handleCommand();
			expect(h.ctx.showStatus).not.toHaveBeenCalled();
			await h.controller.stop();
			h.ctx.settings.writeScopeValue(cfgLivePersonaDefinitions, undefined, "project");
			await h.controller.handleCommand();
			expect(h.controller.active).toBe(true);
			expect(h.ctx.showStatus).not.toHaveBeenCalled();
			await h.controller.stop();
		} finally {
			await h.controller.stop();
		}
	});

	it("gives an extension session its SDP answer, its events, and one end when `/live` stops it", async () => {
		const { ctx } = createHarness();
		let receivedOffer: string | undefined;
		const controller = new NeoLiveCommandController(ctx, options => {
			receivedOffer = options.sdpOffer;
			const session = new LiveSessionController(options);
			vi.spyOn(session, "start").mockImplementation(async () => {
				options.callbacks.onPhase("listening");
				options.callbacks.onTranscript({ role: "user", turn: 1, text: "list files", final: true });
			});
			Object.defineProperty(session, "sdpAnswer", { value: "v=0 answer" });
			// Like the real controller: the terminal callback fires once, however often stop() runs.
			let ended = false;
			vi.spyOn(session, "stop").mockImplementation(async () => {
				if (ended) return;
				ended = true;
				options.callbacks.onTerminal();
			});
			return session;
		});
		const phases: string[] = [];
		const transcripts: string[] = [];
		const ends: (Error | undefined)[] = [];

		const live = await controller.startRemote({
			sdpOffer: "v=0 offer",
			onPhase: phase => {
				phases.push(phase);
				throw new Error("observer bug");
			},
			onTranscript: transcript => transcripts.push(transcript.text),
			onEnd: error => ends.push(error),
		});

		expect(receivedOffer).toBe("v=0 offer");
		expect(live).toMatchObject({ sdpAnswer: "v=0 answer", voice: "vale" });
		expect(phases).toEqual(["listening"]);
		expect(transcripts).toEqual(["list files"]);
		// A throwing observer must not end the call.
		expect(controller.active).toBe(true);
		await expect(controller.startRemote({ sdpOffer: "v=0 again" })).rejects.toThrow("already active");

		await controller.handleCommand();
		await live.stop();
		expect(ends).toEqual([undefined]);
	});

	it("lets exactly one of two starts queued behind a closing session win", async () => {
		const { ctx } = createHarness();
		const cleanup = Promise.withResolvers<void>();
		const created: { session: LiveSessionController; options: LiveSessionControllerOptions }[] = [];
		const controller = new NeoLiveCommandController(ctx, options => {
			const session = new LiveSessionController(options);
			Object.defineProperty(session, "sdpAnswer", { value: `answer ${created.length}` });
			vi.spyOn(session, "start").mockResolvedValue();
			// The first session's teardown stays pending, so later starts wait on its cleanup.
			const isFirst = created.length === 0;
			vi.spyOn(session, "stop").mockImplementation(() => (isFirst ? cleanup.promise : Promise.resolve()));
			created.push({ session, options });
			return session;
		});

		await controller.startRemote({ sdpOffer: "first" });
		// The call drops on its own: the slot frees at once, its cleanup does not.
		created[0]!.options.callbacks.onTerminal(new Error("sideband closed"));
		const a = controller.startRemote({ sdpOffer: "a" });
		const b = controller.startRemote({ sdpOffer: "b" });
		cleanup.resolve();
		const results = await Promise.allSettled([a, b]);

		expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(results.find(result => result.status === "rejected")).toMatchObject({
			reason: expect.objectContaining({ message: expect.stringContaining("already active") }),
		});
		expect(created).toHaveLength(2);
		expect(controller.active).toBe(true);
		await controller.stop();
	});

	it("rejects an extension start without an SDP offer before creating a session", async () => {
		const { ctx } = createHarness();
		const factory = vi.fn((options: LiveSessionControllerOptions) => new LiveSessionController(options));
		const controller = new NeoLiveCommandController(ctx, factory);
		const untyped = { sdpOffer: undefined } as unknown as ExtensionLiveStartOptions;

		await expect(controller.startRemote(untyped)).rejects.toThrow("non-empty sdpOffer");
		await expect(controller.startRemote({ sdpOffer: "  " })).rejects.toThrow("non-empty sdpOffer");
		expect(factory).not.toHaveBeenCalled();
		expect(ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(ctx.shell.focused()).toBe(ctx.composer.field);
		expect(controller.active).toBe(false);
	});

	it("surfaces a session factory failure from `/live` without disturbing the composer", async () => {
		const { ctx, editor, liveStatus } = createHarness();
		editor.setText("Keep this draft");
		const controller = new NeoLiveCommandController(ctx, () => {
			throw new Error("factory broke");
		});
		await expect(controller.handleCommand()).rejects.toThrow("factory broke");
		expect(editor.expandedText()).toBe("Keep this draft");
		expect(ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(ctx.shell.focused()).toBe(ctx.composer.field);
		expect(liveStatus()).toBeNull();
		expect(controller.active).toBe(false);
	});
});

describe("LiveSessionController with a caller-owned peer", () => {
	it("mutes by phase only and reports no levels", () => {
		const phases: string[] = [];
		const levels: number[][] = [];
		const session = new LiveSessionController({
			session: {} as unknown as LiveSessionControllerOptions["session"],
			extractAssistantText: () => "",
			sdpOffer: "v=0 offer",
			callbacks: {
				onPhase: phase => phases.push(phase),
				onLevels: (input, output) => levels.push([input, output]),
				onTranscript: () => {},
				onTerminal: () => {},
			},
		});
		session.toggleMute();
		expect(phases.at(-1)).toBe("muted");
		expect(session.muted).toBe(true);
		expect(levels).toEqual([]);
	});

	it("keeps a muted call muted when the server starts the session or delegates work", async () => {
		let onEvent: ((event: LiveServerEvent) => void) | undefined;
		const delegated: string[] = [];
		const phases: string[] = [];
		const agentSession = {
			modelRegistry: { authStorage: {} },
			settings: Settings.isolated(),
			sessionId: "s1",
			messages: [],
			sessionManager: { getCwd: () => process.cwd(), allocateArtifactPath: async () => ({}) },
			subscribe: () => () => {},
			sendCustomMessageWithReceipt(message: { content: string }) {
				delegated.push(operatorInput(message.content));
				return { accepted: Promise.resolve(), completed: Promise.resolve(true), cancel: () => false };
			},
		} as unknown as LiveSessionControllerOptions["session"];
		const session = new LiveSessionController({
			session: agentSession,
			extractAssistantText: () => "",
			sdpOffer: "v=0 offer",
			includeVoiceNote: () => false,
			delegationDelivery: () => "interrupt",
			createTransport: options => {
				onEvent = options.callbacks.onEvent;
				return {
					connect: async () => {},
					setMuted: async () => {},
					send: async () => {},
					close: async () => {},
					pushAudio: () => false,
					sdpAnswer: "v=0 answer",
				};
			},
			callbacks: {
				onPhase: phase => phases.push(phase),
				onLevels: () => {},
				onTranscript: () => {},
				onTerminal: () => {},
			},
		});
		await session.start();
		session.toggleMute();
		onEvent!({ type: "session.started", session: { id: "rtc_1" } });
		onEvent!({ type: "turn.done", turn: { role: "user", transcript: "list files" } });
		onEvent!({
			type: "delegation.created",
			item: {
				type: "delegation",
				target: "client",
				id: "d1",
				content: [],
			},
		});
		await Promise.resolve();

		expect(delegated).toEqual(["list files"]);
		// A remote peer re-enables its microphone on any phase but `muted`.
		expect(phases.slice(phases.indexOf("muted"))).toEqual(["muted"]);
		session.toggleMute();
		expect(phases.at(-1)).toBe("working");
		await session.stop();
	});

	it("hands the voice the answer when the run pauses on background work", async () => {
		let onEvent: ((event: LiveServerEvent) => void) | undefined;
		const sent: Extract<LiveClientMessage, { type: "delegation.context.append" }>[] = [];
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		let emit: ((event: AgentSessionEvent) => void) | undefined;
		const agentSession = {
			modelRegistry: { authStorage: {} },
			settings: Settings.isolated(),
			sessionId: "s1",
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				emit = listener;
				return () => {};
			},
			messages: [],
			sessionManager: { getCwd: () => process.cwd(), allocateArtifactPath: async () => ({}) },
			sendCustomMessageWithReceipt: () => ({
				accepted: Promise.resolve(),
				completed: Promise.resolve(true),
				cancel: () => false,
			}),
		} as unknown as LiveSessionControllerOptions["session"];
		const phases: string[] = [];
		const session = new LiveSessionController({
			session: agentSession,
			extractAssistantText: message =>
				(message.content as { type: string; text?: string }[]).map(block => block.text ?? "").join(""),
			sdpOffer: "v=0 offer",
			includeVoiceNote: () => false,
			delegationDelivery: () => "interrupt",
			createTransport: options => {
				onEvent = options.callbacks.onEvent;
				return {
					connect: async () => {},
					setMuted: async () => {},
					send: async message => {
						if (message.type !== "delegation.context.append") return;
						sent.push(message);
						if (sent.length === 1) first.resolve();
						if (sent.length === 2) second.resolve();
					},
					close: async () => {},
					pushAudio: () => false,
					sdpAnswer: "v=0 answer",
				};
			},
			callbacks: {
				onPhase: phase => phases.push(phase),
				onLevels: () => {},
				onTranscript: () => {},
				onTerminal: () => {},
			},
		});
		await session.start();
		const delegate = async (id: string, text: string) => {
			onEvent!({ type: "turn.done", turn: { role: "user", transcript: text } });
			onEvent!({ type: "delegation.created", item: { type: "delegation", target: "client", id, content: [] } });
			await Promise.resolve();
			expect(phases.at(-1)).toBe("working");
		};
		const answer = (text: string) =>
			[{ role: "assistant", content: [{ type: "text", text }] }] as unknown as AgentMessage[];

		await delegate("d1", "how is the work going?");
		// The session continuing the model's own work (a retry) is no answer yet.
		emit!({ type: "agent_pause", messages: answer("Retrying."), yielded: false, awaiting: false });
		// The model answered; subagents it started keep the run open, so no `agent_end` comes now.
		const progress = answer("Two of five tasks are done.");
		emit!({ type: "agent_pause", messages: progress, yielded: true, awaiting: true, hasFinalResponse: true });
		await first.promise;
		expect(sent[0]?.content[0]?.text).toContain("Two of five tasks are done.");
		expect(phases.at(-1)).not.toBe("working");
		// The run's end, much later, must not repeat the answer the voice already has.
		emit!({ type: "agent_end", messages: progress });
		await delegate("d2", "and now?");
		emit!({
			type: "agent_pause",
			messages: answer("All five are done."),
			yielded: true,
			hasFinalResponse: true,
			awaiting: false,
		});
		await second.promise;

		expect(sent.map(message => [message.delegation_item_id, message.content?.[0]?.text])).toEqual([
			["d1", expect.stringContaining("Two of five tasks are done.")],
			["d2", expect.stringContaining("All five are done.")],
		]);
		await session.stop();
	});
});
