import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SpaceHoldGesture } from "@oh-my-pi/pi-tui/space-hold";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const CTRL_BACKSLASH = "\x1c";
const CTRL_N = "\x0e";

type Listener = (data: string) => { consume?: boolean; data?: string } | undefined;

/** The input-listener chain the controller installs, with a composer whose Vim mode the test sets. */
function makeHarness(bindings: KeybindingsManager = KeybindingsManager.inMemory()) {
	const listeners: Listener[] = [];
	const state = { vimMode: "normal", vimEnabled: true, overlay: false, focusGeneration: 0, opened: 0 };
	const editor = {
		getText: () => "draft that must survive",
		setActionKeys: () => {},
		setCustomKeyHandler: () => {},
		clearCustomKeyHandlers: () => {},
		handleSpeechShortcut: () => false,
		spaceHold: new SpaceHoldGesture(() => {}),
		get vimMode() {
			return state.vimMode;
		},
		get vimEnabled() {
			return state.vimEnabled;
		},
	};
	const ctx = {
		ui: {
			addInputListener: (fn: Listener) => {
				listeners.push(fn);
			},
			hasOverlay: () => state.overlay,
			requestRender: () => {},
			addStartListener: () => {},
			getFocused: () => editor,
			get focusGeneration() {
				return state.focusGeneration;
			},
		},
		handlesBtwBranchKey: () => false,
		canCopyBtw: () => false,
		canFollowUpBtw: () => false,
		linkHintsActive: false,
		editor,
		keybindings: bindings,
		settings,
		dictationSpaceHold: () => undefined,
		session: { extensionRunner: undefined },
		focusedAgentId: undefined,
		showStatus: () => {},
		sidePanel: { routeInlineMouse: () => false, fullscreenActive: false, docked: false },
		openTranscriptCopyMode: () => {
			state.opened++;
			return true;
		},
	} as unknown as InteractiveModeContext;
	new InputController(ctx).setupKeyHandlers();
	/** Whether some listener consumed `data` before it could reach the editor. */
	const send = (data: string) => listeners.some(listener => listener(data)?.consume === true);
	return { send, state };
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
		h.state.vimMode = "insert";
		expect(h.send(CTRL_BACKSLASH)).toBe(false);
		expect(h.send(CTRL_N)).toBe(false);
		h.state.vimEnabled = false;
		h.state.vimMode = "normal";
		expect(h.send(CTRL_BACKSLASH)).toBe(false);
		expect(h.send(CTRL_N)).toBe(false);
		expect(h.state.opened).toBe(0);
	});

	it("drops a pending Ctrl+\\ when focus or the Vim mode changes before Ctrl+N", () => {
		const h = makeHarness();
		h.send(CTRL_BACKSLASH);
		h.state.focusGeneration++;
		expect(h.send(CTRL_N)).toBe(false);
		h.send(CTRL_BACKSLASH);
		h.state.vimMode = "insert";
		h.send(CTRL_N);
		h.state.vimMode = "normal";
		expect(h.send(CTRL_N)).toBe(false);
		h.send(CTRL_BACKSLASH);
		h.state.overlay = true;
		h.send(CTRL_N);
		h.state.overlay = false;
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
