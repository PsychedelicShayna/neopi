import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { getMenuSearchVimMode, MenuKeyReader, setMenuSearchVimMode } from "../../src/ui/keys/menu-navigation";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../src/config/keybindings/keybindings";

function press(reader: MenuKeyReader, raw: string) {
	const key = decodeKey(raw, { kitty: false, backspaceIsCtrl: false });
	if (!key) throw new Error(`Undecodable menu key: ${JSON.stringify(raw)}`);
	return reader.read(key);
}

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});

describe("menu keybinding ownership", () => {
	it("leaves Vim aliases unhandled when disabled while preserving conventional navigation", () => {
		setMenuSearchVimMode(false);
		const reader = new MenuKeyReader();
		for (const key of ["h", "j", "k", "l", "H", "J", "K", "L", "g", "G", "\x15", "\x04", "\x05", "\x19"]) {
			expect(press(reader, key)).toBeUndefined();
			expect(reader.pending).toBe(false);
		}
		for (const [key, action] of [
			["\x1b[A", { kind: "move", delta: -1 }],
			["\x1b[B", { kind: "move", delta: 1 }],
			["\x1b[D", { kind: "horizontal", delta: -1 }],
			["\x1b[C", { kind: "horizontal", delta: 1 }],
			["\x1b[H", { kind: "boundary", edge: "first" }],
			["\x1b[F", { kind: "boundary", edge: "last" }],
			["\x1b[5~", { kind: "page", delta: -1 }],
			["\x1b[6~", { kind: "page", delta: 1 }],
			["\t", { kind: "context", delta: 1 }],
			["\x1b[Z", { kind: "context", delta: -1 }],
			["/", { kind: "search" }],
			[" ", { kind: "toggle" }],
			["\r", { kind: "confirm" }],
			["\x1b", { kind: "cancel" }],
		] as const) {
			expect(press(reader, key)).toEqual(action);
		}
	});

	it("enables all Vim motions live and drops pending prefixes when disabled", () => {
		const reader = new MenuKeyReader();
		for (const [key, action] of [
			["j", { kind: "move", delta: 1 }],
			["k", { kind: "move", delta: -1 }],
			["h", { kind: "horizontal", delta: -1 }],
			["l", { kind: "horizontal", delta: 1 }],
			["G", { kind: "boundary", edge: "last" }],
			["\x15", { kind: "halfPage", delta: -1 }],
			["\x04", { kind: "halfPage", delta: 1 }],
			["\x19", { kind: "scroll", delta: -1 }],
			["\x05", { kind: "scroll", delta: 1 }],
		] as const) {
			expect(press(reader, key)).toEqual(action);
		}
		expect(press(reader, "g")).toBe("pending");
		expect(press(reader, "g")).toEqual({ kind: "boundary", edge: "first" });
		expect(press(reader, "g")).toBe("pending");
		setMenuSearchVimMode(false);
		expect(press(reader, "g")).toBeUndefined();
		setMenuSearchVimMode(true);
		expect(press(reader, "g")).toBe("pending");
	});

	it("keeps explicit non-Vim half-page and scroll bindings usable when Vim is disabled", () => {
		setMenuSearchVimMode(false);
		const reader = new MenuKeyReader(
			new KeybindingsManager({
				"tui.select.halfPageDown": "alt+d",
				"tui.select.scrollUp": "alt+y",
			}),
		);
		expect(press(reader, "\x1bd")).toEqual({ kind: "halfPage", delta: 1 });
		expect(press(reader, "\x1by")).toEqual({ kind: "scroll", delta: -1 });
	});

	it("honors an injected registry while default readers follow global changes", () => {
		const previous = getKeybindings();
		try {
			setKeybindings(new KeybindingsManager({ "tui.select.down": "alt+b" }));
			const local = new MenuKeyReader(new KeybindingsManager({ "tui.select.down": "alt+a" }));
			const shared = new MenuKeyReader();
			expect(press(local, "\x1ba")).toEqual({ kind: "move", delta: 1 });
			expect(press(local, "\x1bb")).toBeUndefined();
			expect(press(shared, "\x1bb")).toEqual({ kind: "move", delta: 1 });
			expect(press(shared, "\x1ba")).toBeUndefined();

			setKeybindings(new KeybindingsManager({ "tui.select.down": "alt+c" }));
			expect(press(shared, "\x1bc")).toEqual({ kind: "move", delta: 1 });
			expect(press(local, "\x1ba")).toEqual({ kind: "move", delta: 1 });
			expect(press(local, "\x1bc")).toBeUndefined();
		} finally {
			setKeybindings(previous);
		}
	});
});
