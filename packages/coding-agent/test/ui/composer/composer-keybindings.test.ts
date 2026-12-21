import { describe, it, expect } from "bun:test";
import { Composer } from "../../../src/ui/composer/composer";
import { key, sendKey } from "./harness";
describe("Composer keyboard editing", () => {
	it("leaves the cursor on a grapheme after Delete in Vim normal mode", () => {
		const editor = new Composer();
		const press = (raw: string) => sendKey(editor.node, editor.field, key(raw));
		editor.setVim(true);
		editor.setText("ab");
		press("\x1b"); // Escape -> Normal, cursor rests on "b"
		press("\x1b[3~");
		expect(editor.text()).toBe("a");
		expect(editor.cursor()).toBe(0);
		press("i");
		press("X");
		expect(editor.text()).toBe("Xa");
	});

	it("deletes the whole selection and leaves visual mode on Delete", () => {
		// Vim maps Delete to `x`; in Visual mode that takes the selection and returns to Normal.
		// A direct grapheme delete would instead leave the editor in Visual with a stale anchor.
		const editor = new Composer();
		const press = (raw: string) => sendKey(editor.node, editor.field, key(raw));
		editor.setVim(true);
		editor.setText("abc");
		press("\x1b"); // Escape -> Normal
		editor.setCursor(0);
		press("v"); // Visual
		press("l"); // extend over "ab"
		press("\x1b[3~");
		expect(editor.text()).toBe("c");
		expect(editor.vimMode()).toBe("normal");
		expect(editor.cursor()).toBe(0);
	});

	it("cancels a pending character jump on Delete so the next key still types", () => {
		const editor = new Composer();
		const press = (raw: string) => sendKey(editor.node, editor.field, key(raw));
		editor.setText("abc");
		editor.setCursor(0);
		press("\x1d"); // Ctrl+] -> jump forward, awaiting a target character
		press("\x1b[3~");
		press("z");
		expect(editor.text()).toBe("zbc");
	});


	it.each([
		["Ctrl+R", "\x12"],
		["Alt+U", "\x1bu"],
	])("redoes a Vim change with %s, but not after a different edit", (_name, redo) => {
		const editor = new Composer();
		const press = (raw: string) => sendKey(editor.node, editor.field, key(raw));
		editor.setVim(true);
		editor.setText("abc");
		press("\x1b");
		press("x");
		expect(editor.text()).toBe("ab");
		press("u");
		expect(editor.text()).toBe("abc");
		press(redo);
		expect(editor.text()).toBe("ab");
		press("u");
		press("i");
		press("X");
		press("\x1b");
		press(redo);
		expect(editor.text()).toBe("abXc");
	});

	it.each([false, true])("leaves redo chords unbound in Insert mode (Vim enabled: %s)", vimEnabled => {
		const editor = new Composer();
		const press = (raw: string) => sendKey(editor.node, editor.field, key(raw));
		editor.setVim(vimEnabled);
		editor.setText("ab");
		press("c");
		press("\x1b[45;5u"); // Ctrl+- (undo)
		expect(editor.text()).toBe("ab");
		press("\x12"); // Ctrl+R
		expect(editor.text()).toBe("ab");
		press("\x1bu"); // Alt+U
		expect(editor.text()).toBe("ab");
	});

	it("still deletes in the composer with legacy Backspace", () => {
		const editor = new Composer();
		const press = (raw: string) => sendKey(editor.node, editor.field, key(raw));
		editor.setText("a");
		press("\x08");
		expect(editor.text()).toBe("");
		editor.setText("ab");
		press("\x7f");
		expect(editor.text()).toBe("a");
	});
});
