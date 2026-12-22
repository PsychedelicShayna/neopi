import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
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
	queueShorthandMarks,
	splitQueuedMessages,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/prompt/queue-input";
import {
	buildTuiBuiltinSlashCommands,
	executeInlineBuiltinSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createInputContext, gate, pngImage, submitDraft } from "./helpers/tcodingagen16";
import { getLocale } from "@oh-my-pi/pi-utils/i18n";
import { setLocale } from "@oh-my-pi/pi-utils/i18n";
import * as chainConfig from "../src/chains/config";
import { TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest } from "./helpers/settings-test-state";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs/promises";
import * as chainRunner from "../src/chains/runner";
import { cfgChainingActive } from "../src/chains/settings";
import { restoreSettingsTestState } from "./helpers/settings-test-state";
import { cfgChainingAuto } from "../src/chains/settings";
import type { Context } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";

const HISTORY: AgentMessage[] = [{ role: "user", content: "hi", timestamp: 0 }];
const ID_RUNNER = { getCommand: (name: string) => (name === "id" ? { name } : undefined), hasHandlers: () => false };

// Drives the real editor submit handler through the builtin slash dispatch path.
function makeCtx(isStreaming = false, messages: AgentMessage[] = [], session: object = {}) {
	const onInput = vi.fn();
	const sessionManager = { sessionId: "session-a", getSessionId: () => sessionManager.sessionId };
	const t = createInputContext({
		ctx: { sessionManager, onInputCallback: onInput, handleMCPCommand: vi.fn(async () => {}) },
		session: { isStreaming, messages, prompt: vi.fn(async () => false), ...session },
	});
	// A pending submission is recorded as local until its canonical user `message_start` lands.
	t.fn.startPendingSubmission.mockImplementation(input => {
		t.ctx.locallySubmittedUserSignatures.add(`${input.text}\u0000${input.images?.length ?? 0}`);
		return { ...input, cancelled: false, started: false };
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	t.ctx.handleQueueCommand = message => controller.handleQueueCommand(message);
	const submit = (text: string) => submitDraft(t.editor, text);
	const texts = () => onInput.mock.calls.map(call => call[0].text);
	return { ...t, controller, onInput, sessionManager, submit, texts };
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
		setChainProgress: (progress: ChainProgress | undefined) =>
			hud.chain.set(
				progress && {
					progress,
					skip: bindings.keysFor("app.chain.skipStep")[0],
					cancel: bindings.keysFor("app.interrupt")[0],
				},
			),
		cancelAsk: () => false,
		dictationSpaceHold: () => undefined,
		syncIdleMaintenanceView: vi.fn(),
		updateEditorBorderColor: vi.fn(),
	});
	Object.assign(ctx.sessionManager, { getCwd: () => process.cwd() });
	Object.assign(ctx.session, { prewarmModelConnection: vi.fn() });
	const controller = new InputController(ctx);
	controller.setupEditorSubmitHandler();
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
		columns: 120,
		rows: 6,
		theme: currentTheme(),
		now: performance.timeOrigin + performance.now(),
	});
	return {
		ansi(width = 120) {
			term.resize(width, 6);
			return term.screen().join(" ").replace(/\s+/g, " ").trim();
		},
		native() {
			const row = term.surface
				.main()[0]
				?.children()
				.find(node => node.key() === "chain");
			if (!row) return undefined;
			const wire = describeTree(row, staticEnvironment(currentTheme())) as {
				c: { k: string; p: { spans?: { t: string }[]; age?: number; format?: string } }[];
			};
			expect(wire.c[1]).toMatchObject({ k: "elapsed", p: { format: "short", age: expect.any(Number) } });
			return wire.c[0]?.p.spans?.map(span => span.t).join("");
		},
		tick: (ms: number) => term.tick(ms),
		[Symbol.dispose]() {
			term.dispose();
		},
	};
}

function inlinePicker(t: { ctx: InteractiveModeContext; controller: InputController }) {
	let dispatch: Promise<void> | undefined;
	const commands = buildTuiBuiltinSlashCommands({ ctx: t.ctx }, (name, argument) => {
		dispatch = t.controller.runInlineBuiltin(name, argument);
	});
	return {
		command: (name: string) => commands.find(cmd => cmd.name === name),
		dispatched: () => dispatch,
	};
}

describe("inline builtin actions", () => {
	it("opens bare debug without taking images, trailing arguments or edits made while the menu opens", async () => {
		const t = makeCtx();
		const menu = gate();
		t.ctx.showDebugSelector = vi.fn(() => menu.hold());
		const image = pngImage();
		t.editor.setRichText(["inspect ", { type: "image", n: 1 }, " trace"], [image], ["local://draft.png"]);
		const picker = inlinePicker(t);
		expect(picker.command("tan")!.runInline).toBeUndefined();
		expect(picker.command("new")!.runInline).toBeUndefined();
		picker.command("debug")!.runInline!();
		await menu.entered;
		t.editor.insertText(" later");
		menu.release();
		await picker.dispatched();

		expect(t.editor.expandedText()).toBe('inspect <IMG id="1" path="local://draft.png"/> trace later');
		expect(t.editor.pendingImages).toEqual([image]);
		expect(t.editor.pendingImageLinks).toEqual(["local://draft.png"]);
		expect(t.session.prompt).not.toHaveBeenCalled();
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("runs the selected advisor report without interpreting or clearing other draft text", async () => {
		const t = makeCtx();
		const report = gate();
		t.ctx.handleAdvisorStatusCommand = () => report.hold();
		t.editor.setText("unrelated /session delete");
		const picker = inlinePicker(t);
		const complete = picker.command("advisor")!.getInlineArgumentCompletions!;
		expect(complete("")?.map(row => row.value)).toEqual(["on", "off", "status", "dump", "configure"]);
		const [status] = complete("sta")!;
		expect(picker.dispatched()).toBeUndefined();
		expect(status!.inlineAction!.accept).toBe("pick");
		status!.inlineAction!.run();
		await report.entered;
		t.editor.insertText(" later");
		report.release();
		await picker.dispatched();

		expect(t.editor.text()).toBe("unrelated /session delete later");
		expect(t.onInput).not.toHaveBeenCalled();
		expect(t.session.prompt).not.toHaveBeenCalled();
	});

	it.each([
		["session", "delete"],
		["jobs", "kill all"],
		["usage", "reset"],
		["todo", "rm"],
		["debug", "clear-cache"],
		["sampling", "temperature 0"],
		["advisor", "dump raw"],
		["advisor", "sta"],
		["advisor status", ""],
	])("neither offers nor dispatches unreviewed /%s %s", async (name, argument) => {
		const t = makeCtx();
		const choices = inlinePicker(t).command(name)?.getInlineArgumentCompletions?.("");
		expect(choices?.some(row => row.value === argument) ?? false).toBe(false);
		expect(await executeInlineBuiltinSlashCommand(name, argument, t.ctx, "main")).toBe(false);
		expect(t.ctx.showError).not.toHaveBeenCalled();
	});

	it("rechecks a picked effort level against the live session, then accepts a supported one", async () => {
		let levels = ["low", "high"];
		const setThinkingLevel = vi.fn();
		const t = makeCtx(false, [], {
			model: { reasoning: true },
			getAvailableEffortSelectors: () => levels,
			configuredThinkingLevel: () => undefined,
			setThinkingLevel,
		});
		const picker = inlinePicker(t);
		const complete = picker.command("effort")!.getInlineArgumentCompletions!;
		const [high] = complete("hi")!;
		levels = ["low"];
		high!.inlineAction!.run();
		await picker.dispatched();
		expect(setThinkingLevel).not.toHaveBeenCalled();
		expect(t.ctx.showError).not.toHaveBeenCalled();
		expect(complete("hi")).toBeNull();

		complete("")![0]!.inlineAction!.run();
		await picker.dispatched();
		expect(setThinkingLevel).toHaveBeenCalledWith("low");
	});

	it("reports a failed inline command without restoring its text over the draft", async () => {
		const t = makeCtx();
		t.ctx.handleSessionCommand = async () => {
			throw new Error("session unavailable");
		};
		t.editor.setText("unfinished");
		await t.controller.runInlineBuiltin("session");
		expect(t.ctx.showError).toHaveBeenCalledWith("session unavailable");
		expect(t.editor.text()).toBe("unfinished");
	});
});

describe("input controller — slash command history (#3148)", () => {
	it("records handled commands without a per-handler history call, but never a secret-bearing /mcp add", async () => {
		const t = makeCtx();
		await t.submit("/hotkeys");
		await t.submit("/mcp list");
		await t.submit("/mcp add srv --url http://x --token sk-secret123");
		// The secret-bearing command still executes.
		expect(t.ctx.handleMCPCommand).toHaveBeenCalledWith("/mcp add srv --url http://x --token sk-secret123");
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toEqual(["/hotkeys", "/mcp list"]);
	});

	it("executes extension commands without rendering them as user prompts or retaining image drafts", async () => {
		const t = makeCtx(false, [], { extensionRunner: ID_RUNNER });
		const image = pngImage("image-data");
		t.editor.pendingImages.push(image);
		t.editor.pendingImageLinks.push("file:///draft.png");
		await t.submit("/id [Image #1]");

		expect(t.session.prompt).toHaveBeenCalledWith("/id [Image #1]", {
			images: [image],
			richText: ["/id ", { type: "image", n: 1, link: "file:///draft.png" }],
		});
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/id [Image #1]");
		expect(t.onInput).not.toHaveBeenCalled();
		expect(t.editor.pendingImages).toEqual([]);
		expect(t.editor.pendingImageLinks).toEqual([]);
	});

	// #13925: queue shorthand must not write to a guest's local session/history.
	it.each([
		{ input: "-> /new", readOnly: false, compacting: false },
		{ input: "=>\n1. /new\n2. inspect the result", readOnly: true, compacting: false },
		{ input: "-> inspect the result", readOnly: false, compacting: true },
	])("refuses guest queue shorthand ($input, readOnly=$readOnly)", async ({ input, readOnly, compacting }) => {
		const t = makeCtx(true, [], { isCompacting: compacting });
		const sendPrompt = vi.fn();
		Object.assign(t.ctx, { collabGuest: { readOnly, sendPrompt } });
		// The real editor clears its text before invoking the submit callback.
		t.editor.setText("");
		await t.submit(input);

		expect(t.ctx.showStatus).toHaveBeenCalledWith("/queue is host-only during a collab session");
		expect(t.editor.text()).toBe(input);
		for (const fn of [t.editor.addToHistory, t.session.followUp, t.session.prompt, t.onInput, sendPrompt])
			expect(fn).not.toHaveBeenCalled();
		expect(t.ctx.compactionQueuedMessages).toEqual([]);
	});

	it.each([
		["/queue inspect the final result", ["inspect the final result"]],
		[
			"=>\n1. inspect types\n2. run focused tests\n3. summarize failures",
			["inspect types", "run focused tests", "summarize failures"],
		],
	])("routes %p through the yield-only follow-up queue while streaming", async (input, queued) => {
		const t = makeCtx(true);
		t.editor.setText(input);
		await t.submit(input);
		expect(t.session.followUp.mock.calls.map(call => call[0])).toEqual(queued);
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain(input);
	});
	it("warns on an unknown slash command before allowing an intentional second submit", async () => {
		const {
			ctx,
			editor,
			session: { prompt },
		} = makeCtx(true);
		editor.setText("/reename session");

		await submitDraft(editor, "/reename session");

		expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("Did you mean /rename?"));
		expect(editor.text()).toBe("/reename session");
		expect(prompt).not.toHaveBeenCalled();

		await submitDraft(editor, "/reename session");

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
				const {
					ctx,
					controller,
					editor,
					session: { prompt },
				} = makeCtx(true);
				if (key === "enter") {
					await submitDraft(editor, "/idioma es");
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
		const {
			ctx,
			editor,
			session: { prompt },
		} = makeCtx(true);

		await submitDraft(editor, "/typo");
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
		await submitDraft(editor, "/hotkeys");
		await submitDraft(editor, "/typo");

		expect(ctx.showWarning).toHaveBeenCalledTimes(2);
		expect(prompt).not.toHaveBeenCalled();
		expect(editor.text()).toBe("/typo");
	});
	it("keeps a newer composer draft when an asynchronous input hook triggers the warning", async () => {
		const {
			ctx,
			editor,
			addToHistory,
			session: { prompt },
		} = makeCtx();
		const gate = Promise.withResolvers<{ handled: false }>();
		Object.assign(ctx.session, {
			extensionRunner: {
				hasHandlers: () => true,
				emitInput: () => gate.promise,
				getCommand: () => undefined,
			},
		});

		const pending = submitDraft(editor, "/typo");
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
			const {
				ctx,
				editor,
				session: { prompt },
			} = makeCtx();
			const chain = setupChainSubmit(ctx);

			await chain.submit("/typo");
			expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("Unknown command /typo"));
			expect(editor.text()).toBe("/typo");

			editor.setText("");
			await submitDraft(editor, "/typo");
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
				const { ctx, onInput: onInputCallback } = makeCtx();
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
			const { ctx, editor, onInput: onInputCallback } = makeCtx();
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
			await submitDraft(editor, "automatic");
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
			const {
				ctx,
				editor,
				onInput: onInputCallback,
				session: { prompt },
			} = makeCtx();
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
		const t = makeCtx();
		await t.submit(word);
		expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it.each([
		[" exit", []],
		["q ", []],
		["exit.", []],
		["exit the loop", []],
		["exit", HISTORY],
	])("sends %p to the model when it is not exactly the word or the session has messages", async (input, messages) => {
		const t = makeCtx(false, messages);
		await t.submit(input);
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: input.trim() }));
	});

	it("does not quit while the first prompt is still in flight before reaching history", async () => {
		const t = makeCtx();
		await t.submit("fix the build");
		await t.submit("exit");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.texts()).toEqual(["fix the build", "exit"]);
	});

	it("steers bare exit into a streaming first turn instead of quitting", async () => {
		const t = makeCtx(true);
		await t.submit("exit");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.session.prompt).toHaveBeenCalledWith("exit", expect.objectContaining({ streamingBehavior: "steer" }));
	});

	it("delivers an image attached to exit instead of quitting", async () => {
		const t = makeCtx();
		t.editor.pendingImages.push(pngImage());
		t.editor.pendingImageLinks.push(undefined);
		await t.submit("exit [Image #1]");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(
			expect.objectContaining({ text: "exit [Image #1]", images: [pngImage()] }),
		);
	});

	it("sends bare exit to the model when input.bareExitOnEmptySession is off", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		cfgBareExitOnEmptySession.set(Settings.instance, false);
		const t = makeCtx();
		await t.submit("exit");
		expect(t.ctx.shutdown).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: "exit" }));
	});
});

describe("input controller — bare slash commands opt-in", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		cfgBareSlashCommands.set(Settings.instance, true);
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it.each(["hotkeys", "HotKeys"])("runs builtin %p as its slash command before the first message", async word => {
		const t = makeCtx();
		await t.submit(word);
		expect(t.ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
		expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/hotkeys");
		expect(t.onInput).not.toHaveBeenCalled();
	});

	it("runs a bare extension command locally", async () => {
		const t = makeCtx(false, [], { extensionRunner: ID_RUNNER });
		await t.submit("id");
		expect(t.session.prompt).toHaveBeenCalledWith("/id", expect.objectContaining({ images: undefined }));
		expect(t.onInput).not.toHaveBeenCalled();
	});

	describe("once the session has messages", () => {
		it("holds the first Enter for confirmation and runs on the second", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("hotkeys");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe("hotkeys");
			expect(t.ctx.showStatus).toHaveBeenCalledWith(
				expect.stringContaining("Enter again to run /hotkeys"),
				expect.anything(),
			);

			await t.submit(t.editor.text());
			expect(t.ctx.handleHotkeysCommand).toHaveBeenCalledTimes(1);
			expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/hotkeys");
			expect(t.onInput).not.toHaveBeenCalled();
		});

		it("confirms bare exit instead of sending it to the model", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("exit");
			expect(t.ctx.shutdown).not.toHaveBeenCalled();
			await t.submit("exit");
			expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
			expect(t.onInput).not.toHaveBeenCalled();
		});

		it("disarms the confirmation when a different submission comes in between", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("hotkeys");
			await t.submit(" hotkeys");
			await t.submit("hotkeys");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.texts()).toEqual(["hotkeys"]);

			// A different command word does not confirm the armed one either.
			await t.submit("exit");
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.ctx.shutdown).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe("exit");
			await t.submit(t.editor.text());
			expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		});

		it("requires a fresh confirmation after switching sessions", async () => {
			const t = makeCtx(false, HISTORY);
			await t.submit("exit");
			// Resume/new/fork swap the session without an editor submission.
			t.sessionManager.sessionId = "session-b";
			await t.submit("exit");
			expect(t.ctx.shutdown).not.toHaveBeenCalled();
			expect(t.ctx.showStatus).toHaveBeenCalledTimes(2);

			await t.submit("exit");
			expect(t.ctx.shutdown).toHaveBeenCalledTimes(1);
		});
	});

	it("asks for confirmation while the first prompt is still in flight", async () => {
		const t = makeCtx();
		await t.submit("fix the build");
		await t.submit("hotkeys");
		expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(t.texts()).toEqual(["fix the build"]);
		expect(t.editor.text()).toBe("hotkeys");
	});

	it.each(["hotkeys please", " hotkeys", "hotkeys.", "notacommand"])(
		"sends %p to the model because it is not exactly a command name",
		async input => {
			const t = makeCtx();
			await t.submit(input);
			expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
			expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: input.trim() }));
		},
	);

	it("delivers an image attached to a command name instead of running it", async () => {
		const t = makeCtx();
		t.editor.pendingImages.push(pngImage());
		t.editor.pendingImageLinks.push(undefined);
		await t.submit("hotkeys [Image #1]");
		expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(
			expect.objectContaining({ text: "hotkeys [Image #1]", images: [pngImage()] }),
		);
	});

	it("sends a bare command name to the model when the setting is off (default)", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		const t = makeCtx();
		await t.submit("hotkeys");
		expect(t.ctx.handleHotkeysCommand).not.toHaveBeenCalled();
		expect(t.onInput).toHaveBeenCalledWith(expect.objectContaining({ text: "hotkeys" }));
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
		for (const input of [
			"1. first\n2. second\n3. third",
			"I. first\nII. second\nIII. third",
			"i. first\nii. second\niii. third",
			"A. first\nB. second\nC. third",
			"a) first\nb) second\nc) third",
		]) {
			expect(splitQueuedMessages(input)).toEqual(["first", "second", "third"]);
		}
	});

	it("keeps continuation lines together and rejects non-sequential markers", () => {
		expect(splitQueuedMessages("1. first line\n   more detail\n2. second")).toEqual([
			"first line\n   more detail",
			"second",
		]);
		expect(splitQueuedMessages("1. first\n3. third")).toEqual(["1. first\n3. third"]);
		expect(splitQueuedMessages("1. first\n2. second\n3. third\n4.")).toEqual(["first", "second", "third"]);
	});

	it("locates the prefix and list markers in the draft across a padded body and CRLF breaks", () => {
		const text = "->  a) first\r\nb) second";
		const marks = queueShorthandMarks(text);
		expect(marks?.prefix).toEqual({ from: 0, to: 2 });
		expect(marks?.markers.map(({ from, to }) => text.slice(from, to))).toEqual(["a)", "b)"]);
		expect(queueShorthandMarks("a) first\nb) second")).toBeUndefined();
	});
});
