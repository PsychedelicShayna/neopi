import { singleNode } from "../../../src/ui/extensions/render-output";
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { DialogRegistry, dialogRegistry, setDialogRegistry } from "../../../src/control/dialogs";
import { AskTool } from "../../../src/tools/ask";
import type { ToolSession } from "../../../src/tools";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";
import type { ExtensionAskDialogQuestion, ExtensionUIContext } from "../../../src/extensibility/extensions";
import type { ExtensionRows } from "../../../src/extensibility/extensions/render-types";
import { isSettingsInitialized, Settings } from "../../../src/config/settings";
import { ExtensionUiController } from "../../../src/modes/controllers/extension-ui-controller";
import { InputController } from "../../../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { initTheme } from "../../../src/ui/theme/service";
import {
	disposeProgramStatus,
	initProgramStatus,
	setProgramStatusEnabled,
	setRunStatus,
} from "../../../src/utils/run-status";
import * as titleGenerator from "../../../src/utils/title-generator";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

beforeAll(async () => {
	if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
	initTheme();
});

function makeHarness() {
	let uiContext: ExtensionUIContext | undefined;
	// A real agent-core queue: approvals track and reorder its steering messages.
	const agent = new Agent();
	const steeringChips = () =>
		agent.peekSteeringQueue().map(message => (message.role === "user" ? String(message.content) : ""));
	const ctx: InteractiveModeContext = createInteractiveModeContext({
		session: {
			agent,
			setUsageFallbackConfirmer: vi.fn(),
			getQueuedMessages: () => ({ steering: steeringChips(), followUp: [], liveSteered: 0 }),
			subscribe: ((listener: (event: { type: string; steering?: string[] }) => void) =>
				agent.onQueueChange(() =>
					listener({ type: "queue_update", steering: steeringChips() }),
				)) as unknown as InteractiveModeContext["session"]["subscribe"],
		},
		setToolUIContext: (context: ExtensionUIContext, hasUI: boolean) => {
			expect(hasUI).toBe(true);
			uiContext = context;
		},
		addAutocompleteProvider: vi.fn(),
	});
	const term: TestTerminal = attachTerminal(ctx);
	const controller = new ExtensionUiController(ctx);
	const composer = ctx.composer;
	return {
		ctx,
		term,
		composer,
		controller,
		agent,
		askSlot: () => ctx.shell.dock.slot("ask").occupied(),
		approvalSlot: () => ctx.shell.dock.slot("approval").occupied(),
		/** The screen as it paints now, plain. */
		screen(): string {
			term.render();
			return term.screen().join("\n");
		},
		composerFocused: () => ctx.shell.focused() === composer.field,
		/** Queue a user steer the way the session does: the agent queue grows and notifies. */
		queueSteer(text: string): void {
			agent.steer({ role: "user", content: text, timestamp: Date.now() });
		},
		/** Deliver the queued steering at the batch boundary: the queue empties. */
		deliverSteering(): void {
			agent.clearSteeringQueue();
		},
		/** Steer with what the composer submits, as the input controller does while a call waits. */
		steerOnSubmit(): void {
			composer.onSubmit = text => agent.steer({ role: "user", content: text, timestamp: Date.now() });
		},
		async init(): Promise<ExtensionUIContext> {
			await controller.initHooksAndCustomTools();
			expect(uiContext).toBeDefined();
			return uiContext!;
		},
	};
}

/** Settle the microtasks `showHookCustom`'s factory chain and nested prompts run on. */
async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 4; i++) await Promise.resolve();
}

type Harness = ReturnType<typeof makeHarness>;

function installInput(harness: Harness, readText: () => Promise<string> = async () => "") {
	const { controller, ctx } = harness;
	Object.assign(ctx.session, { prewarmModelConnection: () => {} });
	Object.assign(ctx, {
		cancelAsk: () => controller.cancelAsk(),
		focusAsk: () => controller.focusAsk(),
		toggleAskHidden: () => controller.toggleAskHidden(),
	});
	const input = new InputController(ctx, { readImage: async () => null, readText, readMacFileUrls: async () => [], isTerminalLocal: () => true });
	input.setupKeyHandlers();
	return input;
}

function focusedPrompt(harness: Harness) {
	const node = harness.ctx.shell.focused();
	if (!node || node.kind !== "editor" || node === harness.composer.field) throw new Error("Expected the custom answer editor");
	return node;
}

function askAction(harness: Harness, act: string): void {
	const node = harness.ctx.shell.dock.slot("ask").view();
	if (!node || typeof node !== "object" || !("kind" in node)) throw new Error("Missing question card");
	bubbleEvent([node], { type: "action", key: "actions/" + act, act, mods: [] });
}

describe("ExtensionUiController control ask answers", () => {
	const questions: ExtensionAskDialogQuestion[] = [
		{
			id: "choice",
			question: "Choose an answer?",
			options: [{ label: "Alpha" }, { label: "Beta" }],
			recommended: 0,
		},
	];

	it("settles a control answer once while local custom input is waiting for a paste", async () => {
		const previous = dialogRegistry();
		const registry = new DialogRegistry();
		setDialogRegistry(registry);
		try {
			const h = makeHarness();
			const clipboard = Promise.withResolvers<string>();
			const input = installInput(h, () => clipboard.promise);
			const pending = h.controller.showAskDialog(questions);
			const id = registry.list()[0]!.dialogId;
			h.term.press("down");
			h.term.press("down");
			h.term.press("enter");
			focusedPrompt(h);
			const paste = input.handleImagePaste();
			h.term.press("enter");
			expect(registry.answer(id, { index: 1 })).toEqual({ settled: true });
			expect(await pending).toMatchObject({ results: [{ selectedOptions: ["Beta"] }] });
			const next = h.controller.showAskDialog(questions);
			clipboard.resolve("old input");
			expect(await paste).toBe(false);
			expect(h.controller.askHoldsKeys()).toBe(true);
			expect(h.composer.text()).toBe("");
			h.controller.cancelAsk();
			expect(await next).toBeUndefined();
		} finally {
			setDialogRegistry(previous);
		}
	});

	it.each([
		[{ index: 0 }, ["Alpha"], undefined],
		[JSON.parse('"A custom answer"'), [], "A custom answer"],
	])("returns an ask tool result for control answer %j", async (answer, selectedOptions, customInput) => {
		const previous = dialogRegistry();
		const registry = new DialogRegistry();
		setDialogRegistry(registry);
		try {
			const harness = makeHarness();
			const tool = new AskTool({
				cwd: "/tmp",
				hasUI: true,
				canPromptUser: true,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: Settings.isolated(),
			} as ToolSession);
			const context = {
				hasUI: true,
				ui: { askDialog: harness.controller.showAskDialog.bind(harness.controller) },
				abort: vi.fn(),
			} as unknown as AgentToolContext;
			const pending = tool.execute("control-ask", { questions }, undefined, undefined, context);
			const dialog = registry.list()[0];
			expect(dialog?.family).toBe("ask");
			expect(registry.answer(dialog!.dialogId, { index: 99 })).toEqual({
				settled: false,
				error: "dialog rejected that answer",
			});
			expect(registry.answer(dialog!.dialogId, answer)).toEqual({ settled: true });
			const result = await pending;
			expect(result.details).toMatchObject({
				question: questions[0].question,
				options: ["Alpha", "Beta"],
				multi: false,
				selectedOptions,
			});
			expect(result.details?.customInput).toBe(customInput);
			expect(context.abort).not.toHaveBeenCalled();
		} finally {
			setDialogRegistry(previous);
		}
	});

	it("retains each queued ask's question mapping and registry entry", async () => {
		const previous = dialogRegistry();
		const registry = new DialogRegistry();
		setDialogRegistry(registry);
		try {
			const harness = makeHarness();
			const first = harness.controller.showAskDialog(questions);
			const nextQuestions = [
				{ id: "one", question: "First?", options: [{ label: "One" }] },
				{ id: "two", question: "Second?", options: [{ label: "Two" }] },
			];
			const next = harness.controller.showAskDialog(nextQuestions);
			expect(registry.answer(registry.list()[0].dialogId, { index: 0 })).toEqual({ settled: true });
			expect(await first).toMatchObject({
				kind: "submit",
				results: [{ id: "choice", selectedOptions: ["Alpha"] }],
			});
			expect(registry.answer(registry.list()[0].dialogId, { one: 0, two: "custom" })).toEqual({ settled: true });
			expect(await next).toEqual({
				kind: "submit",
				results: [
					{ id: "one", question: "First?", options: ["One"], multi: false, selectedOptions: ["One"] },
					{
						id: "two",
						question: "Second?",
						options: ["Two"],
						multi: false,
						selectedOptions: [],
						customInput: "custom",
					},
				],
			});
		} finally {
			setDialogRegistry(previous);
		}
	});

	it.each(["cancel", null])("cancels without fabricating an ask result for %j", async answer => {
		const previous = dialogRegistry();
		const registry = new DialogRegistry();
		setDialogRegistry(registry);
		try {
			const harness = makeHarness();
			const pending = harness.controller.showAskDialog(questions);
			expect(registry.answer(registry.list()[0].dialogId, answer)).toEqual({ settled: true });
			expect(await pending).toBeUndefined();
			expect(harness.askSlot()).toBe(false);
			expect(harness.composerFocused()).toBe(true);
		} finally {
			setDialogRegistry(previous);
		}
	});
});

describe("ExtensionUiController Ask dialog input", () => {
	const questions: ExtensionAskDialogQuestion[] = [
		{ id: "answer", question: "Choose an answer?", options: [{ label: "Default" }] },
	];

	it("waits for clipboard text before advancing the custom answer exactly once", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const clipboard = Promise.withResolvers<string>();
		const input = installInput(harness, () => clipboard.promise);
		const pending = harness.controller.showAskDialog([
			{ id: "first", question: "Choose several?", options: [{ label: "Alpha" }], multi: true },
			{ id: "second", question: "Next answer?", options: [{ label: "Beta" }, { label: "Gamma" }] },
		]);
		harness.term.press("space");
		harness.term.press("down");
		harness.term.press("enter");
		const prompt = focusedPrompt(harness);

		const paste = input.handleImagePaste();
		harness.term.press("enter");
		harness.term.press("enter");
		await Promise.resolve();
		expect(harness.ctx.shell.focused()).toBe(prompt);

		clipboard.resolve("clipboard answer");
		expect(await paste).toBe(true);
		await Promise.resolve();
		expect(harness.ctx.shell.focused()).toBe(singleNode(harness.ctx.shell.dock.slot("ask").view()));
		harness.term.press("down");
		harness.term.press("enter");
		harness.term.press("enter");

		expect(await pending).toMatchObject({
			kind: "submit",
			results: [
				{ id: "first", selectedOptions: ["Alpha"], customInput: "clipboard answer" },
				{ id: "second", selectedOptions: ["Gamma"], customInput: undefined },
			],
		});
		expect(harness.composer.text()).toBe("");
		expect(harness.composerFocused()).toBe(true);
	});

	it("does not expose the Ask dialog before a custom answer is applied", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const pending = harness.controller.showAskDialog([
			{ id: "answer", question: "Choose several?", options: [{ label: "Alpha" }], multi: true },
		]);
		harness.term.press("down");
		harness.term.press("enter");
		harness.term.type("custom answer");

		harness.term.press("enter");

		expect(harness.ctx.shell.focused()?.kind).toBe("editor");
		await Promise.resolve();
		expect(harness.ctx.shell.focused()).toBe(singleNode(harness.ctx.shell.dock.slot("ask").view()));
		harness.term.press("enter");
		expect(await pending).toMatchObject({
			kind: "submit",
			results: [{ id: "answer", selectedOptions: [], customInput: "custom answer" }],
		});
	});

	it("leaves Vim Insert before saving the item note on Escape; Ctrl+C discards an edit", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const pending = harness.controller.showAskDialog(questions);
		harness.term.type("n");
		const note = focusedPrompt(harness);
		for (const char of "keep") harness.term.type(char);
		harness.term.press("escape");
		expect(harness.ctx.shell.focused()).toBe(note);
		harness.term.press("escape");
		await Promise.resolve();
		expect(harness.ctx.shell.focused()).toBe(singleNode(harness.ctx.shell.dock.slot("ask").view()));

		harness.term.type("n");
		expect(harness.screen()).toContain("keep");
		harness.term.type("x");
		harness.term.press("ctrl+c");
		await Promise.resolve();
		harness.term.press("enter");
		expect(await pending).toMatchObject({
			kind: "submit",
			results: [{ selectedOptions: ["Default"], notes: [{ option: "Default", note: "keep" }] }],
		});
	});

	it("discards a cancelled prompt's late paste after a new custom editor opens", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const clipboard = Promise.withResolvers<string>();
		const input = installInput(harness, () => clipboard.promise);
		const pending = harness.controller.showAskDialog(questions);
		harness.term.press("down");
		harness.term.press("enter");
		const cancelledPrompt = focusedPrompt(harness);
		const paste = input.handleImagePaste();
		harness.term.press("enter");
		harness.term.press("escape");
		harness.term.press("escape"); // Leave Vim Insert mode, then back out of the editor.
		await Promise.resolve();
		await Promise.resolve();

		harness.term.press("enter");
		const replacement = focusedPrompt(harness);
		expect(replacement).not.toBe(cancelledPrompt);
		harness.term.type("replacement answer");
		clipboard.resolve("stale clipboard text");
		expect(await paste).toBe(false);
		expect(harness.ctx.shell.focused()).toBe(replacement);
		harness.term.press("enter");

		expect(await pending).toMatchObject({
			kind: "submit",
			results: [{ id: "answer", selectedOptions: [], customInput: "replacement answer" }],
		});
		expect(harness.composer.text()).toBe("");
	});

	it("discards an aborted Ask's late paste without touching the next Ask or hidden draft", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const clipboard = Promise.withResolvers<string>();
		const input = installInput(harness, () => clipboard.promise);
		const abort = new AbortController();
		const pending = harness.controller.showAskDialog(questions, { signal: abort.signal });
		harness.term.press("down");
		harness.term.press("enter");
		const paste = input.handleImagePaste();
		harness.term.press("enter");
		abort.abort();
		expect(await pending).toBeUndefined();
		expect(harness.composerFocused()).toBe(true);

		const next = harness.controller.showAskDialog(questions);
		harness.term.press("down");
		harness.term.press("enter");
		const replacement = focusedPrompt(harness);
		harness.term.type("next answer");
		clipboard.resolve("stale clipboard text");
		expect(await paste).toBe(false);
		expect(harness.ctx.shell.focused()).toBe(replacement);
		harness.term.press("enter");

		expect(await next).toMatchObject({
			kind: "submit",
			results: [{ id: "answer", selectedOptions: [], customInput: "next answer" }],
		});
		expect(harness.composer.text()).toBe("");
	});

	it("keeps a failed clipboard read editable and discards its queued empty submit", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const clipboard = Promise.withResolvers<string>();
		const input = installInput(harness, () => clipboard.promise);
		const pending = harness.controller.showAskDialog(questions);
		harness.term.press("down");
		harness.term.press("enter");
		const prompt = focusedPrompt(harness);
		const paste = input.handleImagePaste();
		harness.term.press("enter");
		await Promise.resolve();
		clipboard.reject(new Error("Clipboard unavailable"));

		expect(await paste).toBe(false);
		expect(harness.ctx.shell.focused()).toBe(prompt);
		harness.term.type("typed after failure");
		await Promise.resolve();
		expect(harness.ctx.shell.focused()).toBe(prompt);
		harness.term.press("enter");
		expect(await pending).toMatchObject({
			kind: "submit",
			results: [{ id: "answer", selectedOptions: [], customInput: "typed after failure" }],
		});
		expect(harness.composer.text()).toBe("");
	});
});

describe("ExtensionUiController form dialog", () => {
	const html = `<form>
		<fieldset><legend>Database</legend>
			<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
			<label><input type="radio" name="db" value="postgres"> Postgres</label>
		</fieldset>
	</form>`;

	it("shows the form above the composer with the keys and resolves the submitted data", async () => {
		const harness = makeHarness();
		const pending = harness.controller.showFormDialog(html);
		expect(harness.askSlot()).toBe(true);
		expect(harness.composerFocused()).toBe(false);
		expect(harness.screen()).toContain("Postgres");

		harness.term.press("down");
		harness.term.press("space");
		harness.term.press("tab");
		harness.term.press("enter");

		expect(await pending).toEqual({ data: { db: "postgres" } });
		expect(harness.askSlot()).toBe(false);
		expect(harness.composerFocused()).toBe(true);
	});

	it("gives the form's text boxes the app's Vim mode: Esc leaves Insert before handing the keys back", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx, { dialogVim: () => ({}) });
		const pending = harness.controller.showFormDialog(`<form><label>Name <input name="name"></label></form>`);
		harness.term.type("hello world");
		harness.term.press("escape");
		expect(harness.controller.askHoldsKeys()).toBe(true);
		harness.term.type("bD");
		harness.term.press("enter");

		expect(await pending).toEqual({ data: { name: "hello " } });
	});

	it("hands the keys to the composer on Esc; Cancel resolves undefined", async () => {
		const harness = makeHarness();
		const pending = harness.controller.showFormDialog(html);
		harness.term.press("escape");
		expect(harness.composerFocused()).toBe(true);
		expect(harness.askSlot()).toBe(true);
		expect(harness.controller.askHoldsKeys()).toBe(false);

		expect(harness.controller.focusAsk()).toBe(true);
		expect(harness.controller.askHoldsKeys()).toBe(true);
		// The Cancel button.
		bubbleEvent([harness.ctx.shell.focused()!], { type: "action", key: "actions/cancel", act: "cancel", mods: [] });
		expect(await pending).toBeUndefined();
		expect(harness.askSlot()).toBe(false);
		expect(harness.composerFocused()).toBe(true);
	});

	it("submits current values and an active note draft when the timeout lapses", async () => {
		const harness = makeHarness();
		const onTimeout = vi.fn();
		const pending = harness.controller.showFormDialog(html, { timeout: 20, onTimeout });
		harness.term.press("n");
		harness.term.type("local store");

		const result = await pending;
		expect(result?.timedOut).toBe(true);
		expect(result?.data).toEqual({ db: "sqlite" });
		expect(result?.notes).toEqual([{ name: "db", question: "Database", option: "SQLite", value: "sqlite", text: "local store" }]);
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(harness.askSlot()).toBe(false);
	});

	it("tears the form down when the signal aborts and reports what was answered", async () => {
		const harness = makeHarness();
		const abort = new AbortController();
		const onAbandon = vi.fn();
		const pending = harness.controller.showFormDialog(html, { signal: abort.signal, onAbandon });
		harness.term.press("down");
		harness.term.press("space");
		abort.abort();

		expect(await pending).toBeUndefined();
		expect(onAbandon).toHaveBeenCalledWith({ data: { db: "postgres" } });
		expect(harness.askSlot()).toBe(false);
		expect(harness.composerFocused()).toBe(true);
	});

	it("leaves the keys with a draft the user is typing when the form lands; a draft would skip it", async () => {
		const harness = makeHarness();
		harness.composer.setText("half typed");
		const pending = harness.controller.showFormDialog(html, { signal: AbortSignal.timeout(2_000) });
		expect(harness.composerFocused()).toBe(true);
		expect(harness.controller.composerAsk()).toBe("skip");
		expect(harness.controller.askHoldsKeys()).toBe(false);
		harness.composer.setText("/model");
		expect(harness.controller.composerAsk()).toBe("pending");
		expect(harness.controller.focusAsk()).toBe(true);
		expect(harness.controller.askHoldsKeys()).toBe(true);
		harness.term.press("tab");
		harness.term.press("enter");
		expect(await pending).toEqual({ data: { db: "sqlite" } });
		expect(harness.composer.text()).toBe("/model");
		expect(harness.controller.composerAsk()).toBeUndefined();
	});

	it("returns notes for the selected option without changing form values", async () => {
		const harness = makeHarness();
		const pending = harness.controller.showFormDialog(html);
		expect(harness.askSlot()).toBe(true);

		harness.term.type("n");
		harness.term.type("unselected draft");
		harness.term.press("enter");
		harness.term.press("down");
		harness.term.type("n");
		harness.term.type("shared cache");
		harness.term.press("enter");
		harness.term.press("space");
		harness.term.press("tab");
		harness.term.press("enter");

		expect(await pending).toEqual({
			data: { db: "postgres" },
			notes: [{ name: "db", question: "Database", option: "Postgres", value: "postgres", text: "shared cache" }],
		});
		expect(harness.askSlot()).toBe(false);
		expect(harness.composerFocused()).toBe(true);
	});


	it("takes the keys; a draft in the composer would skip it, a click on the form takes them back", async () => {
		const harness = makeHarness();
		const pending = harness.controller.showFormDialog(html);
		const card = harness.ctx.shell.focused();
		expect(harness.controller.composerAsk()).toBe("pending");
		harness.ctx.shell.focus(harness.composer.field);
		harness.composer.setText("use the managed one");
		expect(harness.controller.composerAsk()).toBe("skip");
		harness.composer.setText("/model");
		expect(harness.controller.composerAsk()).toBe("pending");
		askAction(harness, "pick:0:1");
		expect(harness.ctx.shell.focused()).toBe(card);
		askAction(harness, "submit");
		expect(await pending).toEqual({ data: { db: "postgres" } });
		expect(harness.composerFocused()).toBe(true);
		expect(harness.controller.composerAsk()).toBeUndefined();
	});

	it("keeps form shortcuts literal in a pre-existing composer draft until explicit handoff", async () => {
		const h = makeHarness();
		h.composer.setText("half typed");
		const pending = h.controller.showFormDialog(html);
		expect(h.controller.composerAsk()).toBe("skip");
		expect(h.controller.askHoldsKeys()).toBe(false);
		h.term.type("! n");
		expect(h.composer.text()).toBe("half typed! n");
		expect(h.controller.focusAsk()).toBe(true);
		expect(h.controller.askHoldsKeys()).toBe(true);
		for (const id of ["down", "space", "tab", "enter"]) h.term.press(id);
		expect(await pending).toEqual({ data: { db: "postgres" } });
		expect(h.composer.text()).toBe("half typed! n");
	});

	it("passes printable text an option row has no use for to the composer, which takes the keys", async () => {
		const h = makeHarness();
		const pending = h.controller.showFormDialog(html);
		h.term.type("hello now");
		expect(h.composer.text()).toBe("hello now");
		expect(h.composerFocused()).toBe(true);
		expect(h.controller.composerAsk()).toBe("skip");
		h.composer.setText("");
		h.controller.focusAsk();
		h.term.press("enter");
		h.term.press("enter");
		expect(await pending).toEqual({ data: { db: "sqlite" } });
	});

	it("hiding the form hands the keys to the composer; the hide key shows it again from there", async () => {
		const h = makeHarness();
		const pending = h.controller.showFormDialog(html);
		const card = h.ctx.shell.focused();
		h.term.press("alt+h");
		expect(h.composerFocused()).toBe(true);
		expect(h.screen()).not.toContain("SQLite");
		h.term.type("hi");
		expect(h.composer.text()).toBe("hi");
		expect(h.controller.toggleAskHidden()).toBe(true);
		expect(h.ctx.shell.focused()).toBe(card);
		expect(h.screen()).toContain("SQLite");
		askAction(h, "cancel");
		expect(await pending).toBeUndefined();
	});

	it("protects a draft that lands after the form opened (dictation)", async () => {
		const h = makeHarness();
		const pending = h.controller.showFormDialog(html);
		h.composer.setText("dictated words");
		h.term.type("!");
		expect(h.composer.text()).toBe("dictated words!");
		askAction(h, "cancel");
		expect(await pending).toBeUndefined();
	});

	it("reports what was answered when a message closes the form", async () => {
		const h = makeHarness();
		const abort = new AbortController();
		const onAbandon = vi.fn();
		const pending = h.controller.showFormDialog(html, { signal: abort.signal, onAbandon });
		askAction(h, "pick:0:1");
		abort.abort();
		expect(await pending).toBeUndefined();
		expect(onAbandon).toHaveBeenCalledWith({ data: { db: "postgres" } });
		expect(h.askSlot()).toBe(false);
	});
});

describe("ExtensionUiController ask dialog", () => {
	const questions: ExtensionAskDialogQuestion[] = [
		{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] },
	];

	it("shows an ask above a populated prompt, which keeps the keys until they move to the ask", async () => {
		const harness = makeHarness();
		harness.composer.setText("finish this word");
		const pending = harness.controller.showAskDialog(questions);
		expect(harness.askSlot()).toBe(true);
		expect(harness.composerFocused()).toBe(true);

		harness.controller.focusAsk();
		harness.term.press("enter");
		const result = await pending;
		expect(result?.kind).toBe("submit");
		expect(result?.kind === "submit" && result.results[0]?.selectedOptions).toEqual(["Yes"]);
		expect(harness.askSlot()).toBe(false);
		expect(harness.composer.text()).toBe("finish this word");
		expect(harness.composerFocused()).toBe(true);
	});

	it("gives the composer its place back and the ask the keys when a nested prompt closes", async () => {
		const harness = makeHarness();
		void harness.controller.showAskDialog(questions);
		const ask = harness.ctx.shell.focused();
		expect(ask).not.toBe(harness.composer.field);

		// The note prompt takes the composer's place, the ask staying above it.
		harness.term.press("n");
		await flushMicrotasks();
		expect(harness.ctx.showEditorAreaDialog).toHaveBeenCalledTimes(1);
		const prompt = (harness.ctx.showEditorAreaDialog as Mock<InteractiveModeContext["showEditorAreaDialog"]>).mock
			.results[0]!.value as { closed: boolean };
		expect(harness.ctx.shell.focused()).not.toBe(ask);
		expect(harness.askSlot()).toBe(true);

		harness.term.press("escape");
		await flushMicrotasks();
		expect(prompt.closed).toBe(true);
		expect(harness.ctx.shell.focused()).toBe(ask);
	});

	it("keeps draft typing and Escape in the composer without cancelling the pending question (#818)", async () => {
		const h = makeHarness();
		h.composer.setText("half typed");
		const pending = h.controller.showAskDialog(questions);
		h.term.type("!");
		expect(h.composer.text()).toBe("half typed!");
		expect(h.composerFocused()).toBe(true);
		h.term.press("escape");
		expect(h.askSlot()).toBe(true);
		expect(h.controller.composerAsk()).toBe("skip");
		expect(h.controller.cancelAsk()).toBe(true);
		expect(await pending).toBeUndefined();
		expect(h.composerFocused()).toBe(true);
		expect(h.composer.text()).toBe("half typed!");
	});

	it("keeps a populated prompt visible and routes input to it until the draft is cleared", async () => {
		const h = makeHarness();
		h.composer.setText("finish this wor");
		const pending = h.controller.showAskDialog(questions);
		h.term.type("d");
		expect(h.composer.text()).toBe("finish this word");
		expect(h.screen()).toContain("finish this word");
		h.composer.setText("");
		expect(h.controller.askHoldsKeys()).toBe(true);
		h.term.press("enter");
		expect(await pending).toEqual({ kind: "submit", results: [{ id: "confirm", question: "Continue?", options: ["Yes", "No"], multi: false, selectedOptions: ["Yes"], customInput: undefined, customInputImages: undefined, notes: undefined, timedOut: undefined }] });
		expect(h.askSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
	});

	it("lets up/down take the ask from a populated prompt and restores the untouched draft", async () => {
		const h = makeHarness();
		h.composer.onUpFromTop = () => h.controller.focusAsk();
		h.composer.setText("half typed prompt");
		const pending = h.controller.showAskDialog(questions);
		expect(h.composerFocused()).toBe(true);
		h.term.press("up");
		expect(h.controller.askHoldsKeys()).toBe(true);
		h.term.press("down");
		h.term.press("enter");
		expect(await pending).toMatchObject({ kind: "submit", results: [{ selectedOptions: ["No"] }] });
		expect(h.composer.text()).toBe("half typed prompt");
		expect(h.composerFocused()).toBe(true);
	});

	it("does not fire editor-slot shortcuts that would orphan the ask dialog (#6738)", async () => {
		const h = makeHarness();
		const showAgentHub = vi.fn();
		Object.assign(h.ctx, { showAgentHub });
		installInput(h);
		h.composer.setText("draft in progress");
		const pending = h.controller.showAskDialog(questions);
		h.term.press("alt+a");
		expect(showAgentHub).not.toHaveBeenCalled();
		expect(h.composer.text()).toBe("draft in progress");
		expect(h.askSlot()).toBe(true);
		expect(h.composerFocused()).toBe(true);
		h.controller.cancelAsk();
		await pending;
	});

	it("exposes the draft editor cursor while it proxies input, and drops it once cleared (#6738)", async () => {
		const h = makeHarness();
		h.composer.setText("finish this wor");
		const pending = h.controller.showAskDialog(questions);
		expect(h.composerFocused()).toBe(true);
		expect(h.controller.askHoldsKeys()).toBe(false);
		h.composer.setText("");
		expect(h.composerFocused()).toBe(false);
		expect(h.controller.askHoldsKeys()).toBe(true);
		h.controller.cancelAsk();
		await pending;
	});

	it("Ctrl+C cancels the pending ask and releases its guard without clearing the draft (#6738)", async () => {
		const h = makeHarness();
		installInput(h);
		h.composer.setText("half typed prompt");
		const pending = h.controller.showAskDialog(questions);
		h.term.press("ctrl+c");
		expect(await pending).toBeUndefined();
		expect(h.composer.text()).toBe("half typed prompt");
		expect(h.askSlot()).toBe(false);
		expect(h.composerFocused()).toBe(true);
	});

	it("remounts the draft editor when the ask surface is restored after a nested prompt (#6738)", async () => {
		const h = makeHarness();
		h.composer.setText("half typed prompt");
		const pending = h.controller.showAskDialog(questions);
		h.composer.setText("");
		h.term.type("n");
		focusedPrompt(h);
		expect(h.askSlot()).toBe(true);
		h.composer.setText("half typed prompt");
		h.term.press("escape");
		await flushMicrotasks();
		expect(h.askSlot()).toBe(true);
		expect(h.composerFocused()).toBe(true);
		h.term.type("!");
		expect(h.composer.text()).toBe("half typed prompt!");
		h.controller.cancelAsk();
		await pending;
	});

	it("routes speech keys past the question and lets a dictated draft be sent while it stays open", async () => {
		const h = makeHarness();
		const toggle = vi.fn(async () => {});
		Object.assign(h.ctx, { handleSTTToggle: toggle });
		installInput(h);
		const sent: string[] = [];
		h.composer.onSubmit = text => { sent.push(text); h.composer.setText(""); };
		const pending = h.controller.showAskDialog(questions);
		h.term.press("ctrl+space");
		expect(toggle).toHaveBeenCalledTimes(1);
		h.composer.setText("dictated words");
		h.term.type("!");
		h.term.press("enter");
		expect(sent).toEqual(["dictated words!"]);
		expect(h.askSlot()).toBe(true);
		h.term.press("enter");
		expect((await pending)?.kind).toBe("submit");
	});

	it("hiding hands the keys to the composer, typing stays there, and the hide key shows it again (#818)", async () => {
		const h = makeHarness();
		installInput(h);
		const pending = h.controller.showAskDialog(questions);
		h.term.press("alt+h");
		expect(h.composerFocused()).toBe(true);
		expect(h.screen()).toContain("Ask hidden: Continue?");
		expect(h.screen()).not.toContain("Yes");
		h.term.type("hi");
		expect(h.composer.text()).toBe("hi");
		h.term.press("alt+h");
		expect(h.controller.askHoldsKeys()).toBe(true);
		expect(h.screen()).toContain("Continue?");
		expect(h.screen()).toContain("Yes");
		h.composer.setText("");
		h.term.press("enter");
		expect((await pending)?.kind).toBe("submit");
	});

	it("lets a hidden question reclaim Enter only after the composer's draft is sent", async () => {
		const h = makeHarness();
		installInput(h);
		const sent: string[] = [];
		h.composer.onSubmit = text => { sent.push(text); h.composer.setText(""); };
		const pending = h.controller.showAskDialog(questions);
		h.term.press("alt+h");
		expect(h.screen()).toContain("Ctrl+C cancel");
		h.term.type("draft");
		h.term.press("enter");
		expect(sent).toEqual(["draft"]);
		expect(h.screen()).toContain("Ask hidden: Continue?");
		h.term.press("enter");
		expect(h.controller.askHoldsKeys()).toBe(true);
		expect(h.screen()).toContain("Yes");
		h.term.press("enter");
		expect((await pending)?.kind).toBe("submit");
	});

	it("an empty composer gets typing the question has no use for (#818)", async () => {
		const h = makeHarness();
		const pending = h.controller.showAskDialog(questions);
		h.term.type("why");
		expect(h.composer.text()).toBe("why");
		expect(h.composerFocused()).toBe(true);
		expect(h.askSlot()).toBe(true);
		h.controller.cancelAsk();
		expect(await pending).toBeUndefined();
	});

	it("↓ past the last answer lands in the composer and the question stays pending (#818)", async () => {
		const h = makeHarness();
		installInput(h);
		const pending = h.controller.showAskDialog(questions);
		for (let i = 0; i < 3; i++) h.term.press("down");
		expect(h.composerFocused()).toBe(true);
		expect(h.askSlot()).toBe(true);
		expect(h.controller.focusAsk()).toBe(true);
		h.term.press("escape");
		expect(h.composerFocused()).toBe(true);
		expect(h.askSlot()).toBe(true);
		expect(h.controller.focusAsk()).toBe(true);
		h.term.press("ctrl+c");
		expect(await pending).toBeUndefined();
	});

	it("a detached ask stays open past the caller, never skips on send, and releases the run (#818)", async () => {
		const h = makeHarness();
		const detach = new AbortController();
		const pending = h.controller.showAskDialog(questions, { detach: detach.signal });
		h.composer.setText("what do you mean?");
		expect(h.controller.composerAsk()).toBe("pending");
		expect(h.controller.askBlocksRun()).toBe(true);
		detach.abort();
		expect(h.controller.askBlocksRun()).toBe(false);
		expect(h.askSlot()).toBe(true);
		h.composer.setText("");
		h.controller.focusAsk();
		h.term.press("enter");
		expect((await pending)?.kind).toBe("submit");
	});
});

describe("ExtensionUiController image paste into prompts", () => {
	const PNG = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);


	/** A harness whose image pastes run through a real input controller reading `PNG` from the clipboard. */
	function imageHarness() {
		const harness = makeHarness();
		const input = new InputController(harness.ctx, {
			readImage: async () => ({ data: new Uint8Array(PNG), mimeType: "image/png" }),
			readText: async () => "",
			readMacFileUrls: async () => [],
			isTerminalLocal: () => true,
		});
		Object.assign(harness.ctx, {
			handleImagePaste: () => input.handleImagePaste(),
			handleImagePathPaste: (path: string) => input.handleImagePathPaste(path),
		});
		return harness;
	}

	async function until(check: () => boolean): Promise<void> {
		for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
		expect(check()).toBe(true);
	}

	it("attaches a pasted image to an ask note", async () => {
		const harness = imageHarness();
		const pending = harness.controller.showAskDialog(
			[{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
			{ acceptImages: true },
		);
		harness.term.press("n");
		await flushMicrotasks();
		expect(harness.ctx.promptPasteTarget).toBeDefined();
		harness.term.paste("");
		await until(() => harness.screen().includes("[Image #1"));
		harness.term.type(" see");
		harness.term.press("enter");
		await flushMicrotasks();
		expect(harness.ctx.promptPasteTarget).toBeUndefined();
		harness.term.press("enter");
		const result = await pending;
		const answer = result?.kind === "submit" ? result.results[0] : undefined;
		expect(answer?.notes?.[0]?.option).toBe("Yes");
		expect(answer?.notes?.[0]?.note).toMatch(/^\[Image #1[^\]]*\] see$/);
		expect(answer?.notes?.[0]?.images).toHaveLength(1);
	});

	it("attaches a pasted image to a form option's note", async () => {
		const harness = imageHarness();
		const pending = harness.controller.showFormDialog(
			`<form><fieldset><legend>Database</legend>
				<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
				<label><input type="radio" name="db" value="postgres"> Postgres</label>
			</fieldset></form>`,
			{ acceptImages: true },
		);
		harness.term.press("n");
		expect(harness.ctx.promptPasteTarget).toBeDefined();
		harness.term.paste("");
		await until(() => harness.screen().includes("[Image #1"));
		harness.term.press("enter");
		expect(harness.ctx.promptPasteTarget).toBeUndefined();
		harness.term.press("tab");
		harness.term.press("enter");
		const result = await pending;
		expect(result?.notes?.[0]?.text).toMatch(/^\[Image #1[^\]]*\]$/);
		expect(result?.notes?.[0]?.images).toHaveLength(1);
	});

	function imageSteer() {
		const h = makeHarness();
		Object.assign(h.ctx.session, { prewarmModelConnection: () => {} });
		const image = Promise.withResolvers<{ data: Uint8Array; mimeType: string }>();
		const input = new InputController(h.ctx, {
			readMacFileUrls: async () => [], readText: async () => "", readImage: () => image.promise, isTerminalLocal: () => true,
		});
		input.setupKeyHandlers();
		const resolve = () => image.resolve({ data: new Uint8Array(PNG), mimeType: "image/png" });
		return { h, input, resolve };
	}

	it("attaches pasted images to the steer: clipboard and image-path pastes reach the composer, later keys wait", async () => {
		const { h, input, resolve } = imageSteer();
		const pathPaste = spyOn(input, "handleImagePathPaste").mockResolvedValue(undefined);
		const pending = h.controller.showCollabAwareApproval({ full: "Allow bash?", compact: "Allow bash?" });
		h.term.paste("");
		h.term.type("x");
		expect(h.composer.text()).toBe("");
		resolve();
		await until(() => h.composer.text().endsWith("x"));
		expect(h.composer.expandedText()).toMatch(/^\[Image #1[^\]]*\] x$/);
		h.term.paste("/tmp/shot.png");
		expect(pathPaste).toHaveBeenCalledWith("/tmp/shot.png");
		await flushMicrotasks();
		h.term.press("escape");
		expect(h.approvalSlot()).toBe(true);
		h.term.press("ctrl+c");
		expect(await pending).toBe("deny");
	});

	it("sends a steer whose Enter arrived in a separate read while its image was still landing", async () => {
		const { h, resolve } = imageSteer();
		h.steerOnSubmit();
		const pending = h.controller.showCollabAwareApproval({ full: "Allow bash?", compact: "Allow bash?" });
		h.term.paste("");
		h.term.press("enter");
		expect(h.approvalSlot()).toBe(true);
		resolve();
		expect(await pending).toBe("deny");
		expect(h.agent.peekSteeringQueue()).toMatchObject([{ content: expect.stringContaining("[Image #1") }]);
	});
});

describe("ExtensionUiController editor UI", () => {
	it("pastes and sets the composer's text for extensions", async () => {
		const harness = makeHarness();
		const ui = await harness.init();

		ui.pasteToEditor("hello");
		expect(harness.screen()).toContain("hello");
		ui.pasteToEditor(" world");
		expect(harness.composer.text()).toBe("hello world");
		expect(ui.getEditorText()).toBe("hello world");
		expect(harness.screen()).toContain("hello world");

		ui.setEditorText("replaced");
		expect(harness.composer.text()).toBe("replaced");
		expect(harness.screen()).toContain("replaced");
		expect(harness.screen()).not.toContain("hello world");
	});

	it("bridges addAutocompleteProvider factories to the interactive mode context (#4919)", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const factory = (current: unknown) => current as never;
		ui.addAutocompleteProvider(factory);
		expect(harness.ctx.addAutocompleteProvider).toHaveBeenCalledWith(factory);
	});

	it("exposes the composer hooks: key handlers run before the composer's bindings", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const seen: string[] = [];
		const remove = ui.composer!.addKeyHandler(key => {
			seen.push(key.id);
			return key.id === "x";
		});
		harness.term.type("xy");
		expect(seen).toEqual(["x", "y"]);
		expect(harness.composer.text()).toBe("y");
		remove();
		harness.term.type("x");
		expect(seen).toEqual(["x", "y"]);
	});

	it("shows line and view widgets above and below the composer", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		ui.setWidget("lines", ["first widget line"]);
		ui.setWidget("rows", () => ({ render: () => ["rows widget"] }), { placement: "belowEditor" });
		const screen = harness.screen();
		expect(screen).toContain("first widget line");
		expect(screen).toContain("rows widget");
		expect(harness.ctx.hud.widgets.above().map(entry => entry.key)).toEqual(["lines"]);
		expect(harness.ctx.hud.widgets.below().map(entry => entry.key)).toEqual(["rows"]);

		ui.setWidget("lines", undefined);
		expect(harness.ctx.hud.widgets.above()).toEqual([]);
		expect(harness.screen()).not.toContain("first widget line");
	});

	it("hands raw terminal input to extension listeners, which can consume it", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const seen: string[] = [];
		const stop = ui.onTerminalInput(data => {
			seen.push(data);
			return data === "a" ? { consume: true } : undefined;
		});
		harness.term.type("ab");
		harness.term.paste("pasted");
		expect(seen).toEqual(["a", "b", "\x1b[200~pasted\x1b[201~"]);
		expect(harness.composer.text()).toStartWith("b");
		stop();
		harness.term.type("c");
		expect(seen).toHaveLength(3);
	});
	it("feeds a listener's rewritten input to older listeners and the focused composer", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const older: string[] = [];
		ui.onTerminalInput(data => {
			older.push(data);
			return undefined;
		});
		ui.onTerminalInput(data => {
			if (data === "x") return { data: "yz" };
			if (data === "q") return { data: "" };
			return undefined;
		});
		harness.term.type("axq");
		expect(older).toEqual(["a", "y", "z"]);
		expect(harness.composer.text()).toStartWith("ayz");
		expect(harness.composer.text()).not.toContain("q");
	});
});

describe("ExtensionUiController custom view", () => {
	it("mounts a rows view in the composer's place with the keys; done resolves and restores the composer", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const typed: string[] = [];
		let finish: ((value: string) => void) | undefined;
		const pending = ui.custom<string>((_ui, _theme, _kb, done) => {
			finish = done;
			return {
				render: width => [`custom view ${width}`],
				handleInput: data => typed.push(data),
			} satisfies ExtensionRows;
		});
		await flushMicrotasks();
		expect(harness.ctx.showEditorAreaDialog).toHaveBeenCalledTimes(1);
		expect(harness.screen()).toContain("custom view");
		harness.term.type("q");
		expect(typed).toEqual(["q"]);

		finish!("answer");
		expect(await pending).toBe("answer");
		expect(harness.composerFocused()).toBe(true);
		expect(harness.screen()).not.toContain("custom view");
	});

	it("shows an overlay and hands its handle to onHandle", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const onHandle = vi.fn();
		void ui.custom<void>(() => ({ render: () => ["overlay view"] }), { overlay: true, onHandle });
		await flushMicrotasks();
		expect(harness.ctx.shell.overlays.open()).toBe(true);
		expect(onHandle).toHaveBeenCalledTimes(1);
		const handle = onHandle.mock.calls[0]![0] as { closed: boolean; close(): void };
		expect(handle.closed).toBe(false);
		handle.close();
		expect(handle.closed).toBe(true);
		expect(harness.ctx.shell.overlays.open()).toBe(false);
	});

	it("rejects when a custom factory fails, leaving the composer in place", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const failure = new Error("custom factory failed");
		await expect(ui.custom(() => Promise.reject(failure))).rejects.toBe(failure);
		expect(harness.ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(harness.composerFocused()).toBe(true);
	});

	it("aborts a pending custom factory and disposes its late rows", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		harness.composer.setText("draft before factory");
		const abort = new AbortController();
		const factory = Promise.withResolvers<ExtensionRows>();
		const rows = { render: () => ["late"], dispose: vi.fn() };

		const pending = ui.custom(() => factory.promise, { signal: abort.signal });
		harness.composer.setText("draft typed while factory is pending");
		abort.abort();

		await expect(pending).rejects.toBe(abort.signal.reason);
		factory.resolve(rows);
		await flushMicrotasks();

		expect(rows.dispose).toHaveBeenCalledTimes(1);
		expect(harness.ctx.showEditorAreaDialog).not.toHaveBeenCalled();
		expect(harness.composer.text()).toBe("draft typed while factory is pending");
	});

	it("tracks a custom view only while its result is outstanding", async () => {
		const h = makeHarness();
		const ui = await h.init();
		const dispose = vi.fn();
		let finish!: () => void;
		const pending = ui.custom<void>((_ui, _theme, _keys, done) => {
			finish = done;
			return { render: () => ["custom lifetime"], dispose };
		}, { overlay: true });
		await flushMicrotasks();
		expect(h.ctx.shell.overlays.open()).toBe(true);
		expect(h.screen()).toContain("custom lifetime");
		expect(dispose).not.toHaveBeenCalled();
		finish();
		await pending;
		expect(h.ctx.shell.overlays.open()).toBe(false);
		expect(h.screen()).not.toContain("custom lifetime");
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});

describe("ExtensionUiController tool approval", () => {
	const prompt = {
		full: "Allow tool: bash\nCommand: rm -rf build",
		compact: "Allow tool: bash\nCommand: rm -rf build",
	};
	let now = 1_000;
	beforeEach(() => {
		now = 1_000;
		spyOn(Date, "now").mockImplementation(() => now);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lists the choices over the live composer: the arrows and Enter take the session approval", async () => {
		const harness = makeHarness();
		const pending = harness.controller.showCollabAwareApproval({
			...prompt,
			session: "Approve bash for this session",
		});
		expect(harness.approvalSlot()).toBe(true);
		expect(harness.composerFocused()).toBe(false);
		now = 2_000;
		harness.term.press("down");
		harness.term.press("enter");
		expect(await pending).toBe("session");
		expect(harness.approvalSlot()).toBe(false);
		expect(harness.composerFocused()).toBe(true);
	});

	it("steers with bracketed paste on Enter instead of approving the armed default", async () => {
		const harness = makeHarness();
		harness.steerOnSubmit();
		const pending = harness.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		harness.term.paste("don't run that");
		expect(harness.composer.text()).toBe("don't run that");
		harness.term.press("enter", { kind: "release" });
		expect(harness.agent.peekSteeringQueue()).toHaveLength(0);
		expect(harness.approvalSlot()).toBe(true);
		harness.term.press("enter");
		expect(await pending).toBe("deny");
		expect(harness.agent.peekSteeringQueue()).toMatchObject([{ content: "don't run that" }]);
	});

	it.each(["Ctrl+C", "Deny button", "Deny choice"])("%s denies without sending or clearing the draft", async how => {
		const harness = makeHarness();
		harness.steerOnSubmit();
		const pending = harness.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		harness.term.type("unfinished");
		const dialog = harness.ctx.shell.focused()!;
		if (how === "Ctrl+C") harness.term.press("ctrl+c");
		else if (how === "Deny button") {
			const actions = dialog.children().find(node => node.key() === "actions")!;
			const deny = actions.children().find(node => node.key() === "deny")!;
			bubbleEvent([dialog, actions, deny], { type: "action", key: "ask/actions/deny", act: "deny", mods: [] });
		} else {
			const choices = dialog.children().find(node => node.key() === "choices")!;
			bubbleEvent([dialog, choices], { type: "select", key: "ask/choices", item: "deny" });
		}
		expect(await pending).toBe("deny");
		expect(harness.agent.peekSteeringQueue()).toHaveLength(0);
		expect(harness.composer.text()).toBe("unfinished");
		expect(harness.composerFocused()).toBe(true);
	});

	it("edits chips atomically, preserves the draft on interrupt and re-arms a fresh empty approval", async () => {
		const harness = makeHarness();
		harness.steerOnSubmit();
		harness.composer.setText("keep ");
		harness.composer.insertTextAttachment("discard this attachment");
		// Composer-slot shortcuts must not intercept edits while a dialog owns that slot.
		harness.composer.addKeyHandler(key => key.id === "backspace");
		const pending = harness.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		harness.term.press("left"); // Before the space after the chip.
		harness.term.press("backspace");
		expect(harness.composer.chips()).toHaveLength(0);
		expect(harness.composer.text()).toBe("keep  ");
		harness.term.press("ctrl+c", { kind: "release" });
		expect(harness.composer.text()).toBe("keep  ");
		expect(harness.approvalSlot()).toBe(true);
		harness.term.press("ctrl+c");
		expect(await pending).toBe("deny");
		expect(harness.composer.text()).toBe("keep  ");
		expect(harness.approvalSlot()).toBe(false);
		harness.composer.clearDraft();
		const next = harness.controller.showCollabAwareApproval(prompt);
		now = 3_000;
		harness.term.press("enter");
		expect(await next).toBe("once");
		expect(harness.agent.peekSteeringQueue()).toHaveLength(0);
	});

	it("holds an armed Enter behind a pending clipboard paste while the approval owns the composer", async () => {
		const harness = makeHarness();
		Object.assign(harness.ctx.session, { prewarmModelConnection: () => {} });
		const clipboard = Promise.withResolvers<string>();
		new InputController(harness.ctx, {
			readMacFileUrls: async () => [],
			readImage: async () => null,
			readText: () => clipboard.promise,
			isTerminalLocal: () => true,
		}).setupKeyHandlers();
		harness.steerOnSubmit();
		const pending = harness.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		harness.term.paste("");
		harness.term.press("enter");
		expect(harness.approvalSlot()).toBe(true);
		clipboard.resolve("stop this call");
		expect(await pending).toBe("deny");
		expect(harness.agent.peekSteeringQueue()).toMatchObject([{ content: "stop this call" }]);
	});

	it("owns the composer while mounted and releases it when it settles", async () => {
		const harness = makeHarness();
		harness.steerOnSubmit();
		const pending = harness.controller.showCollabAwareApproval(prompt);
		expect(harness.ctx.composerOwner?.node).toBe(harness.ctx.shell.focused()!);
		expect(harness.ctx.composerOwner?.owns()).toBe(true);
		expect(harness.ctx.approvalOwnsComposer).toBe(true);

		harness.term.type("stop");
		harness.term.press("enter");
		expect(await pending).toBe("deny");
		expect(harness.ctx.composerOwner).toBeUndefined();
		expect(harness.ctx.approvalOwnsComposer).toBe(false);
	});

	it("lets the composer steer while a call waits: the queued message denies the call", async () => {
		const harness = makeHarness();
		// A steer queued before the prompt appeared does not answer it.
		harness.queueSteer("earlier message");
		harness.steerOnSubmit();
		const pending = harness.controller.showCollabAwareApproval(prompt);
		// An Enter as the prompt appears is ignored: the dialog stays up.
		harness.term.press("enter");
		expect(harness.approvalSlot()).toBe(true);
		harness.term.type("keep the build dir");
		expect(harness.composer.text()).toBe("keep the build dir");
		harness.term.press("enter");
		expect(await pending).toBe("deny");
		expect(harness.approvalSlot()).toBe(false);
		expect(harness.composerFocused()).toBe(true);
		// One-at-a-time delivery takes the head at the batch boundary: the denying steer goes first.
		expect(harness.agent.peekSteeringQueue().map(message => message.role === "user" && message.content)).toEqual([
			"keep the build dir",
			"earlier message",
		]);
	});

	it("one steer denies every approval of the batch, including those queued behind the shown one", async () => {
		const harness = makeHarness();
		harness.steerOnSubmit();
		const first = harness.controller.showCollabAwareApproval(prompt);
		const second = harness.controller.showCollabAwareApproval({ ...prompt, full: "Allow tool: write" });
		harness.term.type("stop");
		harness.term.press("enter");
		expect(await first).toBe("deny");
		expect(await second).toBe("deny");
		expect(harness.approvalSlot()).toBe(false);
	});

	it("a steer also denies approvals its batch requests later, until it is delivered", async () => {
		const harness = makeHarness();
		harness.steerOnSubmit();
		const first = harness.controller.showCollabAwareApproval(prompt);
		harness.term.type("stop");
		harness.term.press("enter");
		expect(await first).toBe("deny");
		expect(await harness.controller.showCollabAwareApproval(prompt)).toBe("deny");
		harness.deliverSteering();
		void harness.controller.showCollabAwareApproval(prompt);
		expect(harness.approvalSlot()).toBe(true);
	});

	it("denies when the countdown runs out", async () => {
		const harness = makeHarness();
		const onTimeout = vi.fn();
		const answer = await harness.controller.showCollabAwareApproval(prompt, { timeout: 10, onTimeout });
		expect(answer).toBe("deny");
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(harness.approvalSlot()).toBe(false);
	});

	it("an equal-looking steer queued after the denying one was delivered does not answer a new prompt", async () => {
		const h = makeHarness();
		h.steerOnSubmit();
		const first = h.controller.showCollabAwareApproval(prompt);
		h.term.type("[Image]");
		h.term.press("enter");
		expect(await first).toBe("deny");
		h.deliverSteering();
		h.queueSteer("[Image]");
		const next = h.controller.showCollabAwareApproval(prompt);
		expect(h.approvalSlot()).toBe(true);
		h.term.press("escape");
		expect(h.approvalSlot()).toBe(true);
		h.term.press("ctrl+c");
		expect(await next).toBe("deny");
	});

	it("a failed clipboard read cannot turn a buffered Enter into an approval", async () => {
		const h = makeHarness();
		const clipboard = Promise.withResolvers<string>();
		const input = installInput(h, () => clipboard.promise);
		const pending = h.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		const pasted = input.handleImagePaste();
		h.term.press("enter");
		clipboard.reject(new Error("clipboard unavailable"));
		expect(await pasted).toBe(false);
		expect(h.approvalSlot()).toBe(true);
		h.term.press("escape");
		expect(h.approvalSlot()).toBe(true);
		h.term.press("ctrl+c");
		expect(await pending).toBe("deny");
	});

	it("lets Alt+E reveal a single-line detail the row clips, even when compact and full match", async () => {
		const h = makeHarness();
		const command = "Allow tool: bash\nCommand: echo ok && " + "x".repeat(120) + " && echo trailing-marker";
		const pending = h.controller.showCollabAwareApproval({ full: command, compact: command });
		h.term.resize(60, 32);
		const detail = () => h.screen().replace(/[│\s]+/g, "");
		expect(detail()).not.toContain("trailing-marker");
		h.term.press("alt+e");
		expect(detail()).toContain("trailing-marker");
		h.term.press("escape");
		expect(h.approvalSlot()).toBe(true);
		h.term.press("ctrl+c");
		expect(await pending).toBe("deny");
	});

	it("never replays type-ahead into an approval that replaced the clipboard target", async () => {
		const h = makeHarness();
		const clipboard = Promise.withResolvers<string>();
		const input = installInput(h, () => clipboard.promise);
		const paste = input.handleImagePaste();
		h.term.press("enter");
		const pending = h.controller.showCollabAwareApproval(prompt);
		now = 2_000;
		clipboard.resolve("draft\nsecond line");
		expect(await paste).toBe(true);
		expect(h.approvalSlot()).toBe(true);
		expect(h.composer.text()).toBe("draft\nsecond line");
		expect(h.agent.peekSteeringQueue()).toHaveLength(0);
		h.term.press("escape");
		expect(h.approvalSlot()).toBe(true);
		h.term.press("ctrl+c");
		expect(await pending).toBe("deny");
	});
});

describe("ExtensionUiController hook dialogs", () => {
	it("mounts the selector in the composer's place and restores the composer when it settles", async () => {
		const harness = makeHarness();
		const answer = harness.controller.showHookSelector("Pick one", ["Alpha", "Beta"]);
		expect(harness.ctx.hookSelector).toBeDefined();
		expect(harness.composerFocused()).toBe(false);
		harness.term.press("down");
		harness.term.press("enter");
		expect(await answer).toBe("Beta");
		expect(harness.ctx.hookSelector).toBeUndefined();
		expect(harness.composerFocused()).toBe(true);
	});

	it("serializes dialogs: a second one waits for the first", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const first = ui.confirm("First?", "one");
		const second = ui.input("Second?");
		expect(harness.ctx.hookInput).toBeUndefined();
		harness.term.press("enter");
		expect(await first).toBe(true);
		expect(harness.ctx.hookInput).toBeDefined();
		harness.term.type("typed");
		harness.term.press("enter");
		expect(await second).toBe("typed");
		expect(harness.composerFocused()).toBe(true);
	});
});

describe("ExtensionUiController dialog serialization", () => {
	it("queues a second selector instead of clobbering the open one", async () => {
		const harness = makeHarness();
		const abortA = new AbortController();
		const abortB = new AbortController();

		const promiseA = harness.controller.showHookSelector("A", ["a1", "a2"], { signal: abortA.signal });
		// The first dialog is presented synchronously in the composer's place.
		const dialogA = harness.ctx.hookSelector;
		expect(dialogA).toBeDefined();

		const promiseB = harness.controller.showHookSelector("B", ["b1", "b2"], { signal: abortB.signal });
		// The second request must not take the place while A is open — orphaning A is the hang this prevents.
		expect(harness.ctx.hookSelector).toBe(dialogA);

		// Settling A hands the place to the queued B.
		abortA.abort();
		expect(await promiseA).toBeUndefined();
		expect(dialogA!.closed).toBe(true);
		const dialogB = harness.ctx.hookSelector;
		expect(dialogB).toBeDefined();
		expect(dialogB).not.toBe(dialogA);

		// Settling B gives the composer its place back.
		abortB.abort();
		expect(await promiseB).toBeUndefined();
		expect(harness.ctx.hookSelector).toBeUndefined();
		expect(harness.composerFocused()).toBe(true);
	});

	it("never presents a queued selector whose signal aborts before its turn", async () => {
		const harness = makeHarness();
		const abortA = new AbortController();
		const abortB = new AbortController();

		const promiseA = harness.controller.showHookSelector("A", ["a1"], { signal: abortA.signal });
		const dialogA = harness.ctx.hookSelector;
		const promiseB = harness.controller.showHookSelector("B", ["b1"], { signal: abortB.signal });

		abortB.abort();
		expect(await promiseB).toBeUndefined();
		expect(harness.ctx.hookSelector).toBe(dialogA);

		abortA.abort();
		expect(await promiseA).toBeUndefined();
		expect(harness.ctx.hookSelector).toBeUndefined();
		expect(harness.ctx.showEditorAreaDialog).toHaveBeenCalledTimes(1);
		expect(harness.composerFocused()).toBe(true);
	});

	it("dismisses a confirmation and restores the composer when its signal aborts", async () => {
		const harness = makeHarness();
		const abort = new AbortController();
		const result = harness.controller.showHookConfirm("High-risk command", "Allow this command?", {
			signal: abort.signal,
		});
		expect(harness.ctx.hookSelector).toBeDefined();
		abort.abort();
		expect(await result).toBe(false);
		expect(harness.ctx.hookSelector).toBeUndefined();
		expect(harness.composerFocused()).toBe(true);
	});

	it("hides the hook editor and resolves undefined when the caller aborts", async () => {
		const harness = makeHarness();
		const abort = new AbortController();
		const result = harness.controller.showHookEditor("Edit", "prefill", { signal: abort.signal });
		const dialog = harness.ctx.hookEditor;
		expect(dialog).toBeDefined();
		abort.abort();
		expect(await result).toBeUndefined();
		expect(dialog!.closed).toBe(true);
		expect(harness.ctx.hookEditor).toBeUndefined();
		expect(harness.composerFocused()).toBe(true);
	});

	it("submits a prompt-style hook editor on Enter", async () => {
		const harness = makeHarness();
		const result = harness.controller.showHookEditor("Ask prompt", undefined, undefined, { promptStyle: true });
		harness.term.type("answer");
		harness.term.press("enter");
		expect(await result).toBe("answer");
	});
});

describe("ExtensionUiController OSC 7501 run status", () => {
	const report = (body: string) => `\x1b]7501;${body}\x1b\\`;
	const blocked = (kind: "permission" | "question", msg: string) =>
		report(`state=blocked:kind=${kind}:app=npi:msg=${Buffer.from(msg).toString("base64")}`);
	let writes: string[] = [];
	let prevHeadless = false;
	let ttyDescriptor: PropertyDescriptor | undefined;

	beforeEach(() => {
		vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
		prevHeadless = setTerminalHeadless(false);
		ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
		writes = [];
		spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
			writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
			return true;
		});
		initProgramStatus();
		setProgramStatusEnabled(true);
		setRunStatus({ state: "working" });
		writes.length = 0;
	});

	afterEach(() => {
		disposeProgramStatus();
		vi.restoreAllMocks();
		if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
		else Reflect.deleteProperty(process.stdout, "isTTY");
		setTerminalHeadless(prevHeadless);
	});

	it("reports a hook confirm as blocked on permission until answered, also across a settled run", async () => {
		const harness = makeHarness();
		const ui = await harness.init();

		const answer = ui.confirm("Run terraform apply?", "This changes production.");
		expect(writes).toEqual([blocked("permission", "Run terraform apply? This changes production.")]);

		// The run settles while the dialog still waits: the dialog keeps the record.
		setRunStatus({ state: "done" });
		expect(writes).toHaveLength(1);

		harness.term.press("enter");
		expect(await answer).toBe(true);
		expect(writes.slice(1)).toEqual([report("state=done:app=npi")]);
	});

	it("hands the record to the next queued dialog without reporting completion between prompts", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const first = ui.confirm("Approve deployment?", "terraform apply");
		const second = ui.input("Deployment reason?");
		setRunStatus({ state: "done" });

		harness.term.press("enter");
		expect(await first).toBe(true);
		expect(writes).toEqual([
			blocked("permission", "Approve deployment? terraform apply"),
			blocked("question", "Deployment reason?"),
		]);

		harness.term.press("escape");
		expect(await second).toBeUndefined();
		expect(writes.at(-1)).toBe(report("state=done:app=npi"));
	});

	it("reports a tool approval as blocked on permission and releases it when the call aborts", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		const abort = new AbortController();

		const answer = ui.approve!(
			{ full: "Allow tool: bash\nCommand: gh pr merge", compact: "Allow tool: bash\nCommand: gh pr merge" },
			{ signal: abort.signal },
		);
		expect(writes).toEqual([blocked("permission", "Allow tool: bash Command: gh pr merge")]);

		abort.abort();
		expect(await answer).toBe("deny");
		expect(writes.slice(1)).toEqual([report("state=working:app=npi")]);
	});

	it("reports a selector that asks for a permission (a cfg:// change) as blocked on permission", async () => {
		const harness = makeHarness();
		await harness.init();

		const answer = harness.controller.showCollabAwareSelector(
			"Your agent wants to change tui.theme",
			["Approve", "Deny"],
			undefined,
			{ kind: "permission" },
		);
		expect(writes).toEqual([blocked("permission", "Your agent wants to change tui.theme")]);

		harness.term.press("escape");
		expect(await answer).toBeUndefined();
	});
});
