import { afterEach, expect, test } from "bun:test";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { LoginDialog, LoginDialogState } from "../../../src/ui/overlays/panels/login-dialog";
import { mountLayer, type LayerTerminal } from "../../helpers/layer-terminal";

const previous = getKeybindings();
let layer: LayerTerminal | undefined;
afterEach(() => {
	layer?.dispose();
	setKeybindings(previous);
});
function mount() {
	const state = new LoginDialogState(
		"test",
		() => {},
		() => {},
	);
	layer = mountLayer(() => LoginDialog({ state }));
	return { state, dialog: layer };
}

test("manual callback retry replaces the field and an old abort cannot settle the new prompt", async () => {
	const { state, dialog } = mount();
	const old = new AbortController();
	const first = state.showManualInput("Paste code:", old.signal);
	dialog.term.paste("invalid");
	dialog.press("enter");
	expect(await first).toBe("invalid");
	const retry = state.showManualInput("Paste code:");
	old.abort();
	expect(dialog.text().split("Paste code:").length - 1).toBe(1);
	expect(dialog.text()).not.toContain("invalid");
	expect(dialog.text()).toContain("Couldn't read a code");
	const redirect = "http://localhost:1455/auth/callback?code=OK&state=abc";
	dialog.term.paste(redirect);
	dialog.press("enter");
	expect(await retry).toBe(redirect);
	expect(state.submit("late")).toBe(false);
});

test("printable remaps, Kitty text and Escape do not answer or cancel a masked prompt", async () => {
	setKeybindings(
		KeybindingsManager.inMemory({
			"app.interrupt": ["j", "ctrl+c"],
			"tui.input.submit": "s",
			"tui.editor.undo": "ctrl+z",
		}),
	);
	const { state, dialog } = mount();
	const first = state.showPrompt({ message: "Secret:", secret: true });
	dialog.term.type("j-secret-s");
	dialog.handleInput("\x1b[106u");
	dialog.press("escape");
	expect(state.signal.aborted).toBe(false);
	expect(dialog.text()).not.toContain("secret-s");
	bubbleEvent(dialog.term.surface.layer(), { type: "action", key: "actions/submit", act: "submit", mods: [] });
	expect(await first).toBe("j-secret-sj");
	const next = state.showPrompt({ message: "Next:" });
	dialog.press("ctrl+z");
	expect(dialog.text()).not.toContain("secret-s");
	dialog.term.type("draft");
	dialog.press("ctrl+z", "enter");
	expect(await next).toBe("");
});

test("a winning browser callback rejects pending input without aborting the flow", async () => {
	const { state, dialog } = mount();
	const browser = new AbortController();
	const reason = new Error("callback received");
	const result = state.showManualInput("Code:", browser.signal).catch(error => error);
	dialog.term.type("j");
	browser.abort(reason);
	expect(await result).toBe(reason);
	expect(state.submit("late")).toBe(false);
	expect(state.signal.aborted).toBe(false);
});

test("nonprintable submit and interrupt bindings settle only the waiting prompt", async () => {
	setKeybindings(KeybindingsManager.inMemory({ "app.interrupt": "alt+q", "tui.input.submit": "alt+s" }));
	const { state, dialog } = mount();
	const first = state.showManualInput("Code:");
	dialog.term.type("code");
	dialog.press("alt+s");
	expect(await first).toBe("code");
	const retry = state.showManualInput("Code:").catch(error => error);
	dialog.press("alt+q");
	expect(await retry).toBeInstanceOf(Error);
	expect(state.signal.aborted).toBe(true);
});
