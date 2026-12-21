import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgBareExitOnEmptySession, cfgBareSlashCommands } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { initTheme } from "../src/ui/theme/service";
import { actionKeys, formatKeyHint } from "../src/ui/keys/hints";
import { createInputHarness } from "./helpers/input-harness";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { BackgroundCompactionModel } from "../src/ui/dock/status";
import { type ChainProgress, ProgressHud, ProgressHudModel } from "../src/ui/dock/progress";
import {
	isQueuedMessageList,
	queueShorthandMarks,
	splitQueuedMessages,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";
import * as chainRunner from "../src/chains/runner";
import * as chainConfig from "../src/chains/config";
import { cfgChainingActive, cfgChainingAuto } from "../src/chains/settings";
import { Composer } from "../src/ui/composer/composer";

// Drives the real editor submit handler through the builtin slash dispatch
// path. Before #3148 only a handful of commands recorded their text (each
// added it inside its own handler); everything else returned `true` from
// executeBuiltinSlashCommand and the controller returned before any
// addToHistory call. The fix centralizes recording after dispatch, with a
// secret filter (shouldSkipHistory) for credential-bearing commands.
function makeCtx(isStreaming = false, messages: AgentMessage[] = []) {
	const handleMCPCommand = vi.fn(async () => {});
	const followUp = vi.fn(async (_text: string, _images?: ImageContent[]) => {});
	const steer = vi.fn(async (_text: string, _images?: ImageContent[]) => {});
	const prompt = vi.fn(async () => false);
	const onInputCallback = vi.fn();
	const shutdown = vi.fn(async () => {});
	const editor = new Composer();
	const addToHistory = vi.spyOn(editor, "addToHistory");
	// Mirrors the real contract: a pending submission is recorded as a local
	// submission until its canonical user `message_start` lands.
	const locallySubmittedUserSignatures = new Set<string>();
	const sessionManager = {
		sessionId: "session-a",
		getSessionId: () => sessionManager.sessionId,
		getLeafId: () => null,
	};
	const ctx = {
		composer: editor,
		keybindings: KeybindingsManager.inMemory(),
		slashCommandNames: new Set(["rename", "hotkeys", "mcp", "queue", "exit", "quit", "q"]),
		isKnownSlashCommand: (command: string) =>
			Boolean(ctx.session.extensionRunner?.getCommand(command.slice(1).split(/\s+/, 1)[0]!)),
		sessionManager,
		session: {
			getSessionDefinitionsDir: () => undefined,
			messages,
			isStreaming,
			isCompacting: false,
			queuedMessageCount: 0,
			captureSubmissionGuard: () => () => true,
			extensionRunner: undefined,
			customCommands: [],
			promptTemplates: [],
			followUp,
			steer,
			prompt,
		},
		focusedAgentId: undefined,
		collabGuest: undefined,
		shutdown,
		locallySubmittedUserSignatures,
		flushPendingExecRuns: vi.fn(),
		handleHotkeysCommand: vi.fn(),
		handleMCPCommand,
		showStatus: vi.fn(),
		onInputCallback,
		startPendingSubmission: (input: {
			text: string;
			images?: ImageContent[];
			imageLinks?: (string | undefined)[];
			customType?: string;
			display?: boolean;
			streamingBehavior?: "steer" | "followUp";
		}) => {
			locallySubmittedUserSignatures.add(`${input.text}\u0000${input.images?.length ?? 0}`);
			return { ...input, cancelled: false, started: false };
		},
		compactionQueuedMessages: [],
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		withLocalSubmission: async (_text: string, fn: () => Promise<unknown>) => fn(),
		updatePendingMessagesDisplay: vi.fn(),
		routeLiveSubmit: vi.fn(() => "primary"),
		discardLiveSpeech: vi.fn(),
		shareLiveSubmit: vi.fn(),
		noteLiveComposerActivity: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	return {
		ctx,
		editor,
		addToHistory,
		followUp,
		steer,
		onInputCallback,
		handleMCPCommand,
		showStatus: ctx.showStatus,
		prompt,
		shutdown,
		sessionManager,
	};
}

function controllerFor(ctx: InteractiveModeContext) {
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
	ctx.handleQueueCommand = message => controller.handleQueueCommand(message);
	return controller;
}

function setupChainSubmit(ctx: InteractiveModeContext) {
	const editor = ctx.composer;
	const input = createInputHarness();
	const bindings = KeybindingsManager.inMemory({
		"app.message.chain": "alt+c",
		"app.chain.skipStep": "alt+j",
		"app.interrupt": "ctrl+x",
	});
	const hud = new ProgressHudModel(new BackgroundCompactionModel(), () => false);
	Object.assign(ctx, input.context, {
		keybindings: bindings,
		settings: ctx.settings ?? Settings.isolated(),
		shell: { focused: () => editor.field, overlays: { open: () => false } },
		replMode: { active: false },
		sidePanel: { docked: false, fullscreenActive: false },
		setChainProgress: (progress: ChainProgress | undefined) => hud.chain.set(progress && {
			progress, skip: bindings.keysFor("app.chain.skipStep")[0], cancel: bindings.keysFor("app.interrupt")[0],
		}),
		cancelAsk: () => false,
		dictationSpaceHold: () => undefined,
		syncIdleMaintenanceView: vi.fn(),
		updateEditorBorderColor: vi.fn(),
	});
	Object.assign(ctx.sessionManager, { getCwd: () => process.cwd() });
	Object.assign(ctx.session, { prewarmModelConnection: vi.fn() });
	const controller = controllerFor(ctx);
	controller.setupKeyHandlers();
	return {
		hud,
		press: (key: string) => input.press(ctx, key),
		submit(text: string) {
			editor.setText(text);
			expect(input.press(ctx, "alt+c")).toBe("composer");
			return controller.waitForSubmissionDispatches();
		},
	};
}

function chainView(hud: ProgressHudModel) {
	const term = createTestTerminal(() => ({ main: ProgressHud({ model: hud }) }), {
		columns: 120, rows: 6, theme: currentTheme(), now: performance.timeOrigin + performance.now(),
	});
	return {
		ansi(width = 120) {
			term.resize(width, 6);
			return term.screen().join(" ").replace(/\s+/g, " ").trim();
		},
		native() {
			const row = term.surface.main()[0]?.children().find(node => node.key() === "chain");
			if (!row) return undefined;
			const wire = describeTree(row, staticEnvironment(currentTheme())) as {
				c: { k: string; p: { spans?: { t: string }[]; age?: number; format?: string } }[];
			};
			expect(wire.c[1]).toMatchObject({ k: "elapsed", p: { format: "short", age: expect.any(Number) } });
			return wire.c[0]?.p.spans?.map(span => span.t).join("");
		},
		tick: (ms: number) => term.tick(ms),
		[Symbol.dispose]() { term.dispose(); },
	};
}

describe("input controller — slash command history (#3148)", () => {
	it("trims the submitted draft without changing a literal colliding model selector", async () => {
		const { ctx, editor, onInputCallback } = makeCtx();
		controllerFor(ctx);
		await editor.onSubmit?.("^a/x then ^b/y ");
		expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({text: "^a/x then ^b/y"}));
	});

	it("trims outer whitespace at dispatch while preserving internal line breaks", async () => {
		const { ctx, editor, addToHistory, handleMCPCommand, onInputCallback } = makeCtx();
		controllerFor(ctx);
		await editor.onSubmit?.("  /mcp list ");
		expect(handleMCPCommand).toHaveBeenCalledWith("/mcp list");
		expect(addToHistory).toHaveBeenCalledWith("/mcp list");
		await editor.onSubmit?.("first line\nsecond line\n");
		expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "first line\nsecond line" }));
	});

	it("records a plain handled command (/hotkeys) that has no per-handler history call", async () => {
		const { ctx, editor, addToHistory } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("/hotkeys");

		expect(addToHistory).toHaveBeenCalledWith("/hotkeys");
	});

	it("records a non-secret /mcp subcommand", async () => {
		const { ctx, editor, addToHistory, handleMCPCommand } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("/mcp list");

		expect(handleMCPCommand).toHaveBeenCalledWith("/mcp list");
		expect(addToHistory).toHaveBeenCalledWith("/mcp list");
	});

	it("does NOT record /mcp add with a --token (would leak the bearer token)", async () => {
		const { ctx, editor, addToHistory, handleMCPCommand } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("/mcp add srv --url http://x --token sk-secret123");

		// Command still executes...
		expect(handleMCPCommand).toHaveBeenCalledWith("/mcp add srv --url http://x --token sk-secret123");
		// ...but the secret-bearing text is kept out of recallable history.
		expect(addToHistory).not.toHaveBeenCalled();
	});

	it("executes extension commands without rendering them as user prompts or retaining image drafts", async () => {
		const { ctx, editor, addToHistory, onInputCallback, prompt } = makeCtx();
		Object.defineProperty(ctx.session, "extensionRunner", {
			value: {
				getCommand: (name: string) => (name === "id" ? { name } : undefined),
				hasHandlers: () => false,
				getEvalBackendAliases: () => [],
			},
		});
		const image: ImageContent = { type: "image", data: "image-data", mimeType: "image/png" };
		editor.pendingImages.push(image);
		editor.pendingImageLinks.push("file:///draft.png");
		controllerFor(ctx);

		await editor.onSubmit?.("/id [Image #1]");

		expect(prompt).toHaveBeenCalledWith("/id [Image #1]", { images: [image] });
		expect(addToHistory).toHaveBeenCalledWith("/id [Image #1]");
		expect(onInputCallback).not.toHaveBeenCalled();
		expect(editor.pendingImages).toEqual([]);
		expect(editor.pendingImageLinks).toEqual([]);
	});

	// #13925: queue shorthand must not write to a guest's local session/history.
	it.each([
		{ input: "-> /new", readOnly: false, compacting: false },
		{ input: "=>\n1. /new\n2. inspect the result", readOnly: true, compacting: false },
		{ input: "-> inspect the result", readOnly: false, compacting: true },
	])("refuses guest queue shorthand ($input, readOnly=$readOnly)", async ({ input, readOnly, compacting }) => {
		const { ctx, editor, addToHistory, followUp, prompt, onInputCallback, showStatus } = makeCtx(true);
		const sendPrompt = vi.fn();
		Object.assign(ctx, { collabGuest: { readOnly, sendPrompt } });
		Object.assign(ctx.session, { isCompacting: compacting });
		controllerFor(ctx);
		// The real editor clears its text before invoking the submit callback.
		editor.setText("");

		await editor.onSubmit?.(input);

		expect(showStatus).toHaveBeenCalledWith("/queue is host-only during a collab session");
		expect(editor.text()).toBe(input);
		expect(addToHistory).not.toHaveBeenCalled();
		expect(followUp).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(onInputCallback).not.toHaveBeenCalled();
		expect(sendPrompt).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("routes /queue through the yield-only follow-up queue while streaming", async () => {
		const { ctx, editor, addToHistory, followUp, showStatus } = makeCtx(true);
		controllerFor(ctx);
		editor.setText("/queue inspect the final result");

		await editor.onSubmit?.("/queue inspect the final result");

		expect(followUp).toHaveBeenCalledWith("inspect the final result", undefined);
		expect(addToHistory).toHaveBeenCalledWith("/queue inspect the final result");
		expect(showStatus).toHaveBeenCalledWith("Queued message for when the agent yields");
	});

	it("queues an enumerated shorthand prompt as separate ordered follow-ups", async () => {
		const { ctx, editor, addToHistory, followUp, showStatus } = makeCtx(true);
		controllerFor(ctx);
		const input = "=>\n1. inspect types\n2. run focused tests\n3. summarize failures";
		editor.setText(input);

		await editor.onSubmit?.(input);

		expect(followUp.mock.calls.map(call => call[0])).toEqual([
			"inspect types",
			"run focused tests",
			"summarize failures",
		]);
		expect(addToHistory).toHaveBeenCalledWith(input);
		expect(showStatus).toHaveBeenCalledWith("Queued 3 messages for when the agent yields");
	});
	it("warns on an unknown slash command before allowing an intentional second submit", async () => {
		const { ctx, editor, prompt } = makeCtx(true);
		controllerFor(ctx);
		editor.setText("/reename session");

		await editor.onSubmit?.("/reename session");

		expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("Did you mean /rename?"));
		expect(editor.text()).toBe("/reename session");
		expect(prompt).not.toHaveBeenCalled();

		await editor.onSubmit?.("/reename session");

		expect(prompt).toHaveBeenCalledWith("/reename session", {
			streamingBehavior: "steer",
			images: undefined,
		});
	});
	it.each(["enter", "follow-up"] as const)(
		"suggests the active spelling with arguments on %s while streaming",
		async key => {
			const previous = getLocale();
			setLocale("en");
			try {
				const { ctx, editor, prompt } = makeCtx(true);
				const controller = controllerFor(ctx);
				if (key === "enter") {
					await editor.onSubmit?.("/idioma es");
				} else {
					editor.setText("/idioma es");
					await controller.handleFollowUp();
				}
				const confirmKey = key === "enter" ? "Enter" : actionKeys("app.message.followUp", ctx.keybindings);
				expect(ctx.showWarning).toHaveBeenCalledWith(
					`Unknown command /idioma. Did you mean /language es? Press ${confirmKey} again to send it as a message.`,
				);
				expect(editor.text()).toBe("/idioma es");
				expect(prompt).not.toHaveBeenCalled();
			} finally {
				setLocale(previous);
			}
		},
	);
	it("expires unknown-command confirmation after a handled built-in", async () => {
		const { ctx, editor, prompt } = makeCtx(true);
		controllerFor(ctx);

		await editor.onSubmit?.("/typo");
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
		await editor.onSubmit?.("/hotkeys");
		await editor.onSubmit?.("/typo");

		expect(ctx.showWarning).toHaveBeenCalledTimes(2);
		expect(prompt).not.toHaveBeenCalled();
		expect(editor.text()).toBe("/typo");
	});
	it("keeps a newer composer draft when an asynchronous input hook triggers the warning", async () => {
		const { ctx, editor, addToHistory, prompt } = makeCtx();
		const gate = Promise.withResolvers<{ handled: false }>();
		Object.assign(ctx.session, {
			extensionRunner: {
				hasHandlers: () => true,
				emitInput: () => gate.promise,
				getCommand: () => undefined,
			},
		});
		controllerFor(ctx);

		const pending = editor.onSubmit?.("/typo");
		editor.setText("new draft");
		gate.resolve({ handled: false });
		await pending;

		expect(editor.text()).toBe("new draft");
		expect(addToHistory).toHaveBeenCalledWith("/typo");
		expect(prompt).not.toHaveBeenCalled();
	});
	it("keeps the Alt+C chain request when an unknown command needs confirmation", async () => {
		const discovery = vi.spyOn(chainConfig, "discoverChains").mockResolvedValue({ chains: [], warnings: [] });
		try {
			const { ctx, editor, prompt } = makeCtx();
			const chain = setupChainSubmit(ctx);

			await chain.submit("/typo");
			expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("Unknown command /typo"));
			expect(editor.text()).toBe("/typo");

			editor.setText("");
			await editor.onSubmit?.("/typo");
			expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("No post-processing chains defined"));
			expect(prompt).not.toHaveBeenCalled();
		} finally {
			discovery.mockRestore();
		}
	});
});

describe("input controller — post-processing chain controls (#629)", () => {
	it.each(["linked Project TOML", "retired Project YAML", "linked Project CHAINS.yml", "linked Project CHAINS.yaml"])(
		"runs the correct Polish owner after migration with %s",
		async scenario => {
			await using temp = await TempDir.create("@chain-owner-");
			const before = beginSettingsTest();
			try {
				const agentDir = temp.join("agent");
				setAgentDir(agentDir);
				const cwd = temp.join("project");
				await Bun.write(temp.join("project", ".git", "HEAD"), "ref: refs/heads/main\n");
				const roster = (name: string, prompt: string) =>
					`[[chains]]\nname="${name}"\nsteps=[{name="s",prompt="${prompt}"}]\n`;
				await Bun.write(temp.join("agent", "CHAINS.toml"), roster("Polish", "User"));
				const project = temp.join("project", "CHAINS.toml");
				if (scenario === "linked Project TOML") {
					await Bun.write(temp.join("dotfile"), roster("Polish", "Project"));
					await fs.symlink(temp.join("dotfile"), project);
				} else if (scenario.startsWith("linked Project CHAINS")) {
					await Bun.write(temp.join("dotfile"), "chains: [{name: Polish, steps: [{name: s, prompt: Project}]}]\n");
					await fs.symlink(temp.join("dotfile"), temp.join("project", scenario.split(" ")[2]!));
				} else {
					await Bun.write(project, roster("Other", "Project"));
					await Bun.write(
						temp.join("project", "CHAINS.yml"),
						"chains: [{name: Polish, steps: [{name: s, prompt: retired}]}]\n",
					);
				}
				await chainConfig.migrateChains(cwd, agentDir);
				await initTheme();
				await Settings.init({ inMemory: true, cwd });
				const { ctx, onInputCallback } = makeCtx();
				const submit = setupChainSubmit(ctx);
				Object.assign(ctx, { settings: Settings.instance });
				Object.assign(ctx.sessionManager, { getCwd: () => cwd });
				Object.assign(ctx.session, {
					getSessionDefinitionsDir: () => undefined,
					agent: { state: { messages: [], tools: [] } },
					modelRegistry: { getAvailable: () => [] },
				});
				vi.spyOn(chainRunner, "runChain").mockImplementation(async chain => chain.steps[0]!.prompt);
				cfgChainingActive.set(Settings.instance, "Polish");
				await submit.submit("draft");
				expect(onInputCallback).toHaveBeenCalledWith(
					expect.objectContaining({ text: scenario === "retired Project YAML" ? "User" : "Project" }),
				);
			} finally {
				restoreSettingsTestState(before);
			}
		},
	);

	it("uses the current Session roster for one-shot and automatic sends without selecting a lone copy", async () => {
		await using temp = await TempDir.create("@chain-send-");
		const before = beginSettingsTest();
		try {
			setAgentDir(temp.join("agent"));
			const cwd = temp.join("project");
			await Bun.write(temp.join("project", ".git", "HEAD"), "ref: refs/heads/main\n");
			await initTheme();
			await Settings.init({ inMemory: true, cwd });
			const { ctx, editor, onInputCallback } = makeCtx();
			const submit = setupChainSubmit(ctx);
			let owner = temp.join("one");
			const picker = vi.fn(async () => undefined);
			Object.assign(ctx, { settings: Settings.instance, showHookSelector: picker });
			Object.assign(ctx.sessionManager, { getCwd: () => cwd });
			Object.assign(ctx.session, {
				getSessionDefinitionsDir: () => owner,
				agent: { state: { messages: [], tools: [] } },
				modelRegistry: { getAvailable: () => [] },
			});
			for (const name of ["one", "two"]) {
				await Bun.write(temp.join(`${name}.jsonl`), `${JSON.stringify({ type: "session", id: name })}\n`);
				await chainConfig.saveChainsConfigFile(temp.join(name, "CHAINS.toml"), {
					chains: [{ name: "Rewrite (copy)", steps: [{ name, prompt: name }] }],
				});
			}
			const run = vi.spyOn(chainRunner, "runChain").mockImplementation(async chain => chain.steps[0]!.prompt);
			await submit.submit("choose");
			expect(picker).toHaveBeenCalledTimes(1);
			expect(run).not.toHaveBeenCalled();
			expect(cfgChainingActive.get(Settings.instance)).toBe("");
			cfgChainingActive.set(Settings.instance, "Rewrite (copy)");
			await submit.submit("forced");
			expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "one" }));
			cfgChainingAuto.set(Settings.instance, true);
			owner = temp.join("two");
			await editor.onSubmit?.("automatic");
			expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "two" }));
		} finally {
			restoreSettingsTestState(before);
		}
	});

	it.each(["skip first", "skip both", "cancel second"] as const)("%s in a three-step chain", async action => {
		const source = "input-controller-chain-controls";
		const makeStage = (name: string) => {
			const started = Promise.withResolvers<{ context: Context; signal?: AbortSignal }>();
			const response = Promise.withResolvers<MockResponse>();
			const output = `${name} rewrite`;
			const model = createMockModel({
				id: `chain-${name}`,
				handler: (context, options) => {
					started.resolve({ context, signal: options?.signal });
					return response.promise;
				},
			});
			return {
				model,
				started: started.promise,
				release: () => response.resolve({ content: [output] }),
				step: { name, prompt: name, model: `${model.provider}/${model.id}` },
			};
		};
		const stages = [makeStage("first"), makeStage("second"), makeStage("third")] as const;
		const discovery = vi.spyOn(chainConfig, "discoverChains").mockResolvedValue({
			chains: [{ name: "rewrite", steps: stages.map(stage => stage.step) }],
			warnings: [],
		});
		let submission: Promise<void> | undefined;
		try {
			resetSettingsForTest();
			await initTheme();
			await Settings.init({ inMemory: true });
			cfgChainingActive.set(Settings.instance, "rewrite");
			registerMockApi(source);
			const { ctx, editor, onInputCallback, prompt } = makeCtx();
			Object.assign(ctx, { settings: Settings.instance });
			Object.assign(ctx.session, {
				modelRegistry: { getAvailable: () => stages.map(stage => stage.model), resolver: () => "test-key" },
				agent: { state: { messages: [], tools: [] } },
			});
			let now = 0;
			const clock = action === "skip first" ? vi.spyOn(performance, "now").mockImplementation(() => now) : undefined;
			if (clock) vi.useFakeTimers();
			const chain = setupChainSubmit(ctx);
			const draft = "Original draft";
			const pending = chain.submit(draft);
			submission = pending;
			const [first, second, third] = stages;
			const waitForStage = async (stage: typeof first, input: string) => {
				const { context, signal } = await Promise.race([
					stage.started,
					pending.then(() => {
						throw new Error(`Submission ended before stage "${stage.step.name}" started`);
					}),
				]);
				expect(context.messages.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: input }] });
				expect(chain.press("z")).toBe("intercepted");
				return signal;
			};
			using view = chainView(chain.hud);
			const { ansi, native } = view;
			const checkNative = () => {
				const label = native();
				expect(label).toBeDefined();
				expect(ansi()).toContain(label!);
			};

			const firstSignal = await waitForStage(first, draft);
			expect(chain.press("escape")).toBe("intercepted");
			expect(firstSignal?.aborted).toBe(false);
			expect(ansi()).toContain('Chain rewrite · step 1/3 "first"');
			checkNative();
			expect(ansi(48)).toContain(formatKeyHint("alt+j") + " skip");
			expect(ansi(48)).toContain(formatKeyHint("ctrl+x") + " cancel");
			if (clock) {
				now = 3000;
				vi.advanceTimersByTime(3000);
				view.tick(3000);
				expect(ansi()).toMatch(/\b3(?:\.0+)?s\b/);
				checkNative();
			}
			if (action !== "cancel second") {
				expect(chain.press("alt+j")).toBe("intercepted");
				expect(firstSignal?.aborted).toBe(true);
				expect(ansi()).toContain('step 1/3 "first" · skipping…');
			}
			first.release();

			const secondSignal = await waitForStage(second, action === "cancel second" ? "first rewrite" : draft);
			expect(ansi()).toContain(
				action === "cancel second" ? 'step 2/3 "second"' : 'skipped "first" → step 2/3 "second"',
			);
			checkNative();
			if (action === "skip both") {
				expect(chain.press("alt+j")).toBe("intercepted");
				expect(secondSignal?.aborted).toBe(true);
			} else if (action === "cancel second") {
				expect(chain.press("ctrl+x")).toBe("intercepted");
				expect(secondSignal?.aborted).toBe(true);
				expect(ansi()).toBe("");
				expect(native()).toBeUndefined();
			}
			second.release();

			if (action === "cancel second") {
				await pending;
				expect(editor.text()).toBe(draft);
				expect(third.model.calls).toHaveLength(0);
				expect(onInputCallback).not.toHaveBeenCalled();
				expect(prompt).not.toHaveBeenCalled();
			} else {
				await waitForStage(third, action === "skip both" ? draft : "second rewrite");
				expect(ansi()).toContain(
					action === "skip both" ? 'skipped "second" → step 3/3 "third"' : 'step 3/3 "third"',
				);
				third.release();
				await pending;
				expect(onInputCallback).toHaveBeenCalledTimes(1);
				expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "third rewrite" }));
				expect(editor.text()).toBe("");
			}
			expect(chain.press("z")).not.toBe("intercepted");
			expect(ansi()).toBe("");
			expect(native()).toBeUndefined();
		} finally {
			for (const stage of stages) stage.release();
			try {
				await submission;
			} finally {
				if (action === "skip first") vi.useRealTimers();
				discovery.mockRestore();
				vi.restoreAllMocks();
				unregisterCustomApis(source);
				resetSettingsForTest();
			}
		}
	});
});

describe("input controller — bare exit on empty session (#3850)", () => {
	afterEach(() => {
		resetSettingsForTest();
	});

	it.each(["exit", "quit", "q", "Exit", "QUIT", "Q"])("quits on exactly %p before the first message", async word => {
		const { ctx, editor, shutdown, onInputCallback } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.(word);

		expect(shutdown).toHaveBeenCalledTimes(1);
		expect(onInputCallback).not.toHaveBeenCalled();
	});

	it.each([" exit", "q ", "exit.", "exit the loop"])(
		"sends %p to the model because the whole input is not exactly the word",
		async input => {
			const { ctx, editor, shutdown, onInputCallback } = makeCtx();
			controllerFor(ctx);

			await editor.onSubmit?.(input);

			expect(shutdown).not.toHaveBeenCalled();
			expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: input.trim() }));
		},
	);

	it("sends bare exit to the model once the session has messages", async () => {
		const history: AgentMessage[] = [{ role: "user", content: "hi", timestamp: 0 }];
		const { ctx, editor, shutdown, onInputCallback } = makeCtx(false, history);
		controllerFor(ctx);

		await editor.onSubmit?.("exit");

		expect(shutdown).not.toHaveBeenCalled();
		expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "exit" }));
	});

	it("does not quit while the first prompt is still in flight before reaching history", async () => {
		const { ctx, editor, shutdown, onInputCallback } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("fix the build");
		await editor.onSubmit?.("exit");

		expect(shutdown).not.toHaveBeenCalled();
		expect(onInputCallback.mock.calls.map(call => call[0].text)).toEqual(["fix the build", "exit"]);
	});

	it("steers bare exit into a streaming first turn instead of quitting", async () => {
		const { ctx, editor, shutdown, prompt } = makeCtx(true);
		controllerFor(ctx);

		await editor.onSubmit?.("exit");

		expect(shutdown).not.toHaveBeenCalled();
		expect(prompt).toHaveBeenCalledWith("exit", expect.objectContaining({ streamingBehavior: "steer" }));
	});

	it("delivers an image attached to exit instead of quitting", async () => {
		const image: ImageContent = { type: "image", data: "aGk=", mimeType: "image/png" };
		const { ctx, editor, shutdown, onInputCallback } = makeCtx();
		controllerFor(ctx);
		editor.pendingImages.push(image);
		editor.pendingImageLinks.push(undefined);

		await editor.onSubmit?.("exit [Image #1]");

		expect(shutdown).not.toHaveBeenCalled();
		expect(onInputCallback).toHaveBeenCalledWith(
			expect.objectContaining({ text: "exit [Image #1]", images: [image] }),
		);
	});

	it("sends bare exit to the model when input.bareExitOnEmptySession is off", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		cfgBareExitOnEmptySession.set(Settings.instance, false);
		const { ctx, editor, shutdown, onInputCallback } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("exit");

		expect(shutdown).not.toHaveBeenCalled();
		expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "exit" }));
	});
});

describe("input controller — bare slash commands opt-in", () => {
	async function enable() {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		cfgBareSlashCommands.set(Settings.instance, true);
	}

	afterEach(() => {
		resetSettingsForTest();
	});

	it.each(["hotkeys", "HotKeys"])("runs builtin %p as its slash command before the first message", async word => {
		await enable();
		const { ctx, editor, addToHistory, onInputCallback } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.(word);

		expect(ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
		expect(addToHistory).toHaveBeenCalledWith("/hotkeys");
		expect(onInputCallback).not.toHaveBeenCalled();
	});

	it("runs a bare extension command locally", async () => {
		await enable();
		const { ctx, editor, onInputCallback, prompt } = makeCtx();
		Object.defineProperty(ctx.session, "extensionRunner", {
			value: {
				getCommand: (name: string) => (name === "id" ? { name } : undefined),
				hasHandlers: () => false,
				getEvalBackendAliases: () => [],
			},
		});
		controllerFor(ctx);

		await editor.onSubmit?.("id");

		expect(prompt).toHaveBeenCalledWith("/id", { images: undefined });
		expect(onInputCallback).not.toHaveBeenCalled();
	});

	describe("once the session has messages", () => {
		const history: AgentMessage[] = [{ role: "user", content: "hi", timestamp: 0 }];

		it("holds the first Enter for confirmation and runs on the second", async () => {
			await enable();
			const { ctx, editor, addToHistory, onInputCallback, showStatus } = makeCtx(false, history);
			controllerFor(ctx);

			await editor.onSubmit?.("hotkeys");

			expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(onInputCallback).not.toHaveBeenCalled();
			expect(editor.text()).toBe("hotkeys");
			expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("Enter again to run /hotkeys"));

			await editor.onSubmit?.(editor.text());

			expect(ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
			expect(addToHistory).toHaveBeenCalledWith("/hotkeys");
			expect(onInputCallback).not.toHaveBeenCalled();
		});

		it("confirms bare exit instead of sending it to the model", async () => {
			await enable();
			const { ctx, editor, shutdown, onInputCallback } = makeCtx(false, history);
			controllerFor(ctx);

			await editor.onSubmit?.("exit");
			expect(shutdown).not.toHaveBeenCalled();
			await editor.onSubmit?.("exit");

			expect(shutdown).toHaveBeenCalledTimes(1);
			expect(onInputCallback).not.toHaveBeenCalled();
		});

		it("disarms the confirmation when a different submission comes in between", async () => {
			await enable();
			const { ctx, editor, onInputCallback } = makeCtx(false, history);
			controllerFor(ctx);

			await editor.onSubmit?.("hotkeys");
			await editor.onSubmit?.(" hotkeys");
			await editor.onSubmit?.("hotkeys");

			expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(onInputCallback.mock.calls.map(call => call[0].text)).toEqual(["hotkeys"]);
		});

		it("does not let a different command word confirm the armed one", async () => {
			await enable();
			const { ctx, editor, shutdown, showStatus } = makeCtx(false, history);
			controllerFor(ctx);

			await editor.onSubmit?.("hotkeys");
			await editor.onSubmit?.("exit");

			expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(shutdown).not.toHaveBeenCalled();
			expect(showStatus).toHaveBeenLastCalledWith(expect.stringContaining("Enter again to run /exit"));
		});

		it("requires a fresh confirmation after switching sessions", async () => {
			await enable();
			const { ctx, editor, shutdown, onInputCallback, showStatus, sessionManager } = makeCtx(false, history);
			controllerFor(ctx);

			await editor.onSubmit?.("exit");
			// Resume/new/fork swap the session without an editor submission.
			sessionManager.sessionId = "session-b";
			await editor.onSubmit?.("exit");

			expect(shutdown).not.toHaveBeenCalled();
			expect(onInputCallback).not.toHaveBeenCalled();
			expect(showStatus).toHaveBeenCalledTimes(2);

			await editor.onSubmit?.("exit");
			expect(shutdown).toHaveBeenCalledTimes(1);
		});
	});

	it("asks for confirmation while the first prompt is still in flight", async () => {
		await enable();
		const { ctx, editor, onInputCallback } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("fix the build");
		await editor.onSubmit?.("hotkeys");

		expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(onInputCallback.mock.calls.map(call => call[0].text)).toEqual(["fix the build"]);
		expect(editor.text()).toBe("hotkeys");
	});

	it.each(["hotkeys please", " hotkeys", "hotkeys.", "notacommand"])(
		"sends %p to the model because it is not exactly a command name",
		async input => {
			await enable();
			const { ctx, editor, onInputCallback } = makeCtx();
			controllerFor(ctx);

			await editor.onSubmit?.(input);

			expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: input.trim() }));
		},
	);

	it("delivers an image attached to a command name instead of running it", async () => {
		await enable();
		const image: ImageContent = { type: "image", data: "aGk=", mimeType: "image/png" };
		const { ctx, editor, onInputCallback } = makeCtx();
		controllerFor(ctx);
		editor.pendingImages.push(image);
		editor.pendingImageLinks.push(undefined);

		await editor.onSubmit?.("hotkeys [Image #1]");

		expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(onInputCallback).toHaveBeenCalledWith(
			expect.objectContaining({ text: "hotkeys [Image #1]", images: [image] }),
		);
	});

	it("sends a bare command name to the model when the setting is off (default)", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const { ctx, editor, onInputCallback } = makeCtx();
		controllerFor(ctx);

		await editor.onSubmit?.("hotkeys");

		expect(ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(onInputCallback).toHaveBeenCalledWith(expect.objectContaining({ text: "hotkeys" }));
	});
});

describe("yield queue list parsing", () => {
	it("locates the prefix and list markers in the draft across a padded body and CRLF breaks", () => {
		const text = "->  a) first\r\nb) second";
		const marks = queueShorthandMarks(text);
		expect(marks?.prefix).toEqual({ from: 0, to: 2 });
		expect(marks?.markers.map(({ from, to }) => text.slice(from, to))).toEqual(["a)", "b)"]);
		expect(queueShorthandMarks("a) first\nb) second")).toBeUndefined();
	});

	it("recognizes numeric, Roman, and alphabetic sequences", () => {
		const expected = ["first", "second", "third"];
		for (const input of [
			"1. first\n2. second\n3. third",
			"I. first\nII. second\nIII. third",
			"i. first\nii. second\niii. third",
			"A. first\nB. second\nC. third",
			"a) first\nb) second\nc) third",
		]) {
			expect(splitQueuedMessages(input)).toEqual(expected);
		}
	});

	it("keeps continuation lines together and rejects non-sequential markers", () => {
		expect(splitQueuedMessages("1. first line\n   more detail\n2. second")).toEqual([
			"first line\n   more detail",
			"second",
		]);
		expect(splitQueuedMessages("1. first\n3. third")).toEqual(["1. first\n3. third"]);
		expect(isQueuedMessageList("1. first\n2. second\n3. third\n4.")).toBe(true);
		expect(splitQueuedMessages("1. first\n2. second\n3. third\n4.")).toEqual(["first", "second", "third"]);
	});
});
