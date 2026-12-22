import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { keyEvent } from "./helpers/input-harness";
import { createInputContext } from "./helpers/tcodingagen16";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const CTRL_BACKSLASH = "ctrl+\\";
const CTRL_N = "ctrl+n";

function makeHarness(bindings: KeybindingsManager = KeybindingsManager.inMemory()) {
	const state = { opened: 0 };
	const { ctx, input, editor, setOverlayVisible } = createInputContext({
		ctx: {
			keybindings: bindings,
			openTranscriptCopyMode: () => {
				state.opened++;
				return true;
			},
		},
	});
	editor.setVimStartMode("normal");
	editor.setVim(true);
	const focus = signal<UiNode | null>(editor.field);
	Object.assign(ctx.shell, { focused: () => focus() });
	new InputController(ctx).setupKeyHandlers();
	// Observe only the interceptors, before the editor consumes ordinary Vim keys.
	const send = (id: string) => input.interceptors.toReversed().some(fn => fn({ type: "key", key: keyEvent(id) }));
	return { send, state, editor, focus, setOverlayVisible };
}

describe("copy mode opener sequence", () => {
	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		resetSettingsForTest();
	});

	it("opens on Ctrl+\\ then Ctrl+N in Vim Normal mode, swallowing both keys", () => {
		const h = makeHarness();
		expect(h.send(CTRL_BACKSLASH)).toBe(true);
		expect(h.state.opened).toBe(0);
		expect(h.send(CTRL_N)).toBe(true);
		expect(h.state.opened).toBe(1);
	});

	it("ignores a standalone Ctrl+N and the keys in the wrong order", () => {
		const h = makeHarness();
		expect(h.send(CTRL_N)).toBe(false);
		h.send(CTRL_N);
		h.send(CTRL_BACKSLASH);
		h.send("j");
		expect(h.send(CTRL_N)).toBe(false);
		expect(h.state.opened).toBe(0);
	});

	it("does nothing outside Vim Normal mode", () => {
		const h = makeHarness();
		h.editor.setVimStartMode("insert");
		expect(h.send(CTRL_BACKSLASH)).toBe(false);
		expect(h.send(CTRL_N)).toBe(false);
		h.editor.setVim(false);
		expect(h.send(CTRL_BACKSLASH)).toBe(false);
		expect(h.send(CTRL_N)).toBe(false);
		expect(h.state.opened).toBe(0);
	});

	it("drops a pending Ctrl+\\ when focus or the Vim mode changes before Ctrl+N", () => {
		const h = makeHarness();
		h.send(CTRL_BACKSLASH);
		h.focus.set(null);
		h.focus.set(h.editor.field);
		expect(h.send(CTRL_N)).toBe(false);
		h.send(CTRL_BACKSLASH);
		h.editor.setVimStartMode("insert");
		h.send(CTRL_N);
		h.editor.setVimStartMode("normal");
		expect(h.send(CTRL_N)).toBe(false);
		h.send(CTRL_BACKSLASH);
		h.setOverlayVisible(true);
		h.focus.set(null);
		h.send(CTRL_N);
		h.setOverlayVisible(false);
		h.focus.set(h.editor.field);
		expect(h.send(CTRL_N)).toBe(false);
		expect(h.state.opened).toBe(0);
	});

	it("follows a rebinding to another two-key sequence", () => {
		const h = makeHarness(KeybindingsManager.inMemory({ "app.transcript.copyMode": "g y" }));
		expect(h.send(CTRL_BACKSLASH)).toBe(false);
		h.send("g");
		expect(h.send("y")).toBe(true);
		expect(h.state.opened).toBe(1);
	});
});
