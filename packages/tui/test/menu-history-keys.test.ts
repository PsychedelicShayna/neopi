import { describe, expect, it } from "bun:test";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { KeybindingsManager } from "../../coding-agent/src/config/keybindings/keybindings";

function press(raw: string, kitty = false) {
	const key = decodeKey(raw, { kitty, backspaceIsCtrl: false });
	if (!key) throw new Error(`Undecodable menu key: ${JSON.stringify(raw)}`);
	return key;
}

describe("menu history default keys", () => {
	it("keeps legacy Tab out of history forward and offers Alt+O there", () => {
		const keybindings = new KeybindingsManager();
		// Legacy encoding: Tab and Ctrl+I are both 0x09, which stays Tab.
		expect(keybindings.matches(press("\t"), "app.navigation.forward")).toBe(false);
		expect(keybindings.matches(press("\t"), "tui.select.nextContext")).toBe(true);
		expect(keybindings.matches(press("\x1bo"), "app.navigation.forward")).toBe(true);
		expect(keybindings.matches(press("\x0f"), "app.navigation.back")).toBe(true);
		expect(keybindings.matches(press("\x0f"), "app.tools.expand")).toBe(false);
		expect(keybindings.matches(press("\x1be"), "app.tools.expand")).toBe(true);
	});

	it("reads a disambiguated Ctrl+I as history forward and Tab as context switch", () => {
		const keybindings = new KeybindingsManager();
		expect(keybindings.matches(press("\x1b[105;5u", true), "app.navigation.forward")).toBe(true);
		expect(keybindings.matches(press("\x1b[105;5u", true), "tui.select.nextContext")).toBe(false);
		expect(keybindings.matches(press("\x1b[9u", true), "app.navigation.forward")).toBe(false);
		expect(keybindings.matches(press("\x1b[9u", true), "tui.select.nextContext")).toBe(true);
	});

	it("keeps Ctrl-N/Ctrl-P context aliases independent of history", () => {
		const keybindings = new KeybindingsManager();
		expect(keybindings.matches(press("\x0e"), "tui.select.nextContext")).toBe(true);
		expect(keybindings.matches(press("\x10"), "tui.select.prevContext")).toBe(true);
		expect(keybindings.matches(press("\x0e"), "app.navigation.forward")).toBe(false);
		expect(keybindings.matches(press("\x10"), "app.navigation.back")).toBe(false);
	});

	it("lets a user binding keep Ctrl+O on tools expand", () => {
		const keybindings = new KeybindingsManager({ "app.tools.expand": "ctrl+o" });
		expect(keybindings.matches(press("\x0f"), "app.tools.expand")).toBe(true);
	});
});
