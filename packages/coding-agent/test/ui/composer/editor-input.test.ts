import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { CombinedAutocompleteProvider } from "../../../src/autocomplete/autocomplete";
import { createRoot } from "@oh-my-pi/pi-tui";
import { InputDecoder } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { Composer } from "../../../src/ui/composer";
import { fixtureProvider, sendKey, sendPaste, settle } from "./harness";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
const originalBindings = getKeybindings();
function position(editor: Composer) {
	const before = editor.text().slice(0, editor.cursor()).split("\n");
	return { line: before.length - 1, col: before.at(-1)!.length };
}
function painted(editor: Composer, width: number) {
	return plainRows([...paintNode(corpusEnvironment("dark"), editor.node, width).rows]);
}
const cleanups: (() => void)[] = [];
afterEach(() => {
	setKeybindings(originalBindings);
	for (const close of cleanups.splice(0)) close();
});
function make() {
	return createRoot(close => {
		const editor = new Composer();
		const decoder = new InputDecoder({
			input(event) {
				if (event.type === "key") sendKey(editor.node, editor.field, event.key);
				else if (event.type === "paste") sendPaste(editor.node, editor.field, event.paste.text);
				else throw Error(event.type);
			},
			reply: () => {},
		});
		decoder.kitty = true;
		cleanups.push(() => {
			decoder.clear();
			close();
		});
		let columns = 120;
		function render(width = columns) {
			columns = width;
			return painted(editor, width).join("\n");
		}
		render();
		return {
			editor,
			render,
			read(...chunks: string[]) {
				render();
				for (const chunk of chunks) decoder.process(chunk);
				decoder.flush();
			},
		};
	});
}
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;
const provider = fixtureProvider({ commands: [], files: [{ value: "src/" }] });
describe("Bulk input fast path and paste iteration", () => {
	it("produces identical state for a chunked paste and a single-sequence paste", () => {
		const content = "alpha beta\ngamma delta\nepsilon";
		const single = make(),
			chunked = make();
		single.read(paste(content));
		chunked.read("\x1b[200~", ...content, "\x1b[201~");
		expect(single.editor.text()).toBe(content);
		expect(chunked.editor.text()).toBe(single.editor.text());
		expect(chunked.editor.cursor()).toBe(single.editor.cursor());
	});
	it("normalizes CRLF identically for single and chunked paste delivery", () => {
		const single = make(),
			chunked = make();
		single.read(paste("one\r\ntwo\rthree"));
		chunked.read("\x1b[200~one\r", "\ntwo", "\rthree\x1b[201~");
		expect(single.editor.text()).toBe("one\ntwo\nthree");
		expect(chunked.editor.text()).toBe(single.editor.text());
		expect(chunked.editor.cursor()).toBe(single.editor.cursor());
	});
	it("processes paste remainders iteratively, applying every trailing paste and keystroke", () => {
		const { read, editor } = make();
		read(paste("ab") + paste("cd") + "ef");
		expect(editor.text()).toBe("abcdef");
		expect(editor.cursor()).toBe(6);
	});
	it("handles a long train of pastes in one read without recursing per remainder", () => {
		const { read, editor } = make();
		read(paste("x").repeat(2000));
		expect(editor.text()).toBe("x".repeat(2000));
	});
	it("inserts a plain printable run identically to per-scalar delivery", () => {
		const run = "The quick brown fox 123 -_. naïve 😀 path";
		const bulk = make(),
			perChar = make();
		bulk.read(run);
		perChar.read(...run);
		expect(bulk.editor.text()).toBe(run);
		expect(bulk.editor.text()).toBe(perChar.editor.text());
		expect(bulk.editor.cursor()).toBe(perChar.editor.cursor());
	});
	it("keeps escape sequences interleaved with printable runs on the dispatch path", () => {
		const { editor, read } = make();
		read("abc\x1b[DXY");
		expect(editor.text()).toBe("abXYc");
		expect(editor.cursor()).toBe(4);
	});
	it("opens @ autocomplete when the trigger arrives inside a bulk printable run", async () => {
		const { editor, read } = make();
		editor.setAutocomplete(provider);
		read("see @sr");
		await settle();
		expect(editor.completing()).toBeTrue();
	});
	it("leaves pasted @ tokens literal until explicit Tab", async () => {
		const { editor, read, render } = make();
		editor.setAutocomplete(provider);
		read(paste("see @sr"));
		await settle();
		expect(editor.completing()).toBeFalse();
		read("\t");
		await settle();
		expect(editor.completing()).toBeTrue();
		expect(render()).toContain("src/");
	});
	it("does not turn a startup paste into a file pick when providers arrive", async () => {
		const { editor, read } = make();
		const sent: string[] = [];
		editor.onSubmit = text => {
			sent.push(text);
		};
		read(paste("see @sr"));
		editor.setAutocomplete(provider);
		await settle();
		read("\r");
		expect(sent).toEqual(["see @sr"]);
	});
});
describe("Korean NFC paste normalization", () => {
	it("normalizes NFD Korean bracketed-paste to NFC", () => {
		const { editor, read } = make();
		const path = "/Users/leo/Documents/260411_아빠-창고-미팅-1회차";
		const nfd = path.normalize("NFD");
		expect(nfd).not.toBe(path);
		expect(nfd.length).toBeGreaterThan(path.length);
		read(paste(nfd));
		expect(editor.text()).toBe(path);
		expect(editor.cursor()).toBe(path.length);
	});
	it("renders pasted Korean path as precomposed syllables, not NFD jamo", () => {
		const { render, read } = make();
		read(paste("/Users/leo/화면 기록.mov".normalize("NFD")));
		const frame = render();
		expect(frame).toContain("화면");
		expect(frame).toContain("기록");
		expect(frame).not.toMatch(/[\u1100-\u1112]/);
	});
});

describe("Word delete keybindings", () => {
	it("honors a keybindings.yml remap of deleteWordBackward in the multi-line editor", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.editor.deleteWordBackward": "alt+g" }));
		const { editor, read } = make();
		editor.setText("alfa beta gamma");
		read("\x1bg"); // Alt+G
		expect(editor.text()).toBe("alfa beta ");
	});

	it("stops firing a hardcoded chord once the config replaces the action's keys", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.editor.deleteWordBackward": "alt+g" }));
		const { editor, read } = make();
		editor.setText("alfa beta gamma");
		read("\x17"); // Ctrl+W, no longer bound to deleteWordBackward
		expect(editor.text()).toBe("alfa beta gamma");
	});

	it("deletes a word on ctrl+backspace via its registry default key", () => {
		const { editor, read } = make();
		editor.setText("alfa beta gamma");
		read("\x1b[127;5u"); // kitty CSI-u ctrl+backspace
		expect(editor.text()).toBe("alfa beta ");
	});

	it("deletes the next word on ctrl+delete as xterm sends it", () => {
		const { editor, read } = make();
		editor.setText("foo bar baz");
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 3; i++) read("\x1b[C"); // After "foo"
		read("\x1b[3;5~"); // xterm/Tern Ctrl+Delete
		expect(editor.text()).toBe("foo baz");
	});

	it("deletes the next word for Ghostty's physical Option+Forward-Delete wire", () => {
		const { editor, read } = make();
		editor.setText("foo bar baz");
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 3; i++) read("\x1b[C"); // After "foo"
		read("\x1b[3;11~"); // Ghostty Option+Forward-Delete
		expect(editor.text()).toBe("foo baz");
	});
});

describe("Submit/newline keybindings", () => {
	it("submits on Ctrl+Enter when tui.input.submit is remapped to it (#8906)", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.input.submit": "ctrl+enter",
				"tui.input.newLine": "enter",
			}),
		);
		const { editor, read } = make();
		editor.setText("hello");
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};
		read("\x1b[13;5u"); // kitty CSI-u Ctrl+Enter
		expect(submitted).toBe("hello");
		expect(editor.text()).toBe("");
	});

	it("still inserts a newline on Ctrl+Enter under the default bindings", () => {
		const { editor, read } = make();
		editor.setText("hello");
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};
		read("\x1b[13;5u"); // kitty CSI-u Ctrl+Enter
		expect(submitted).toBeUndefined();
		expect(editor.text()).toBe("hello\n");
	});
});

describe("Unicode text editing behavior", () => {
	it("inserts mixed ASCII, umlauts, and emojis as literal text", () => {
		const { editor, read } = make();

		read("H");
		read("e");
		read("l");
		read("l");
		read("o");
		read(" ");
		read("ä");
		read("ö");
		read("ü");
		read(" ");
		read("😀");

		const text = editor.text();
		expect(text).toBe("Hello äöü 😀");
	});

	it("inserts keypad digits instead of treating them as navigation", () => {
		const { editor, read } = make();

		read("a");
		read("\x1b[57400u");
		read("\x1b[57400;129u");

		expect(editor.text()).toBe("a11");
	});

	it("inserts a newline for Ctrl+Enter variants with NumLock or keypad Enter metadata", () => {
		const variants = ["\x1b[13;133u", "\x1b[57414;5u", "\x1b[57414;133u"];

		for (const variant of variants) {
			const { editor, read } = make();

			read("a");
			read(variant);
			read("b");

			expect(editor.text()).toBe("a\nb");
		}
	});

	it("deletes single-code-unit unicode characters (umlauts) with Backspace", () => {
		const { editor, read } = make();

		read("ä");
		read("ö");
		read("ü");

		// Delete the last character (ü)
		read("\x7f"); // Backspace

		const text = editor.text();
		expect(text).toBe("äö");
	});

	it("deletes multi-code-unit emojis with single Backspace", () => {
		const { editor, read } = make();

		read("😀");
		read("👍");

		// Delete the last emoji (👍) - single backspace deletes whole grapheme cluster
		read("\x7f"); // Backspace

		const text = editor.text();
		expect(text).toBe("😀");
	});

	it("inserts characters at the correct position after cursor movement over umlauts", () => {
		const { editor, read } = make();

		read("ä");
		read("ö");
		read("ü");

		// Move cursor left twice
		read("\x1b[D"); // Left arrow
		read("\x1b[D"); // Left arrow

		// Insert 'x' in the middle
		read("x");

		const text = editor.text();
		expect(text).toBe("äxöü");
	});

	it("moves cursor across multi-code-unit emojis with single arrow key", () => {
		const { editor, read } = make();

		read("😀");
		read("👍");
		read("🎉");

		// Move cursor left over last emoji (🎉) - single arrow moves over whole grapheme
		read("\x1b[D"); // Left arrow

		// Move cursor left over second emoji (👍)
		read("\x1b[D");

		// Insert 'x' between first and second emoji
		read("x");

		const text = editor.text();
		expect(text).toBe("😀x👍🎉");
	});

	it("preserves umlauts across line breaks", () => {
		const { editor, read } = make();

		read("ä");
		read("ö");
		read("ü");
		read("\n"); // new line
		read("Ä");
		read("Ö");
		read("Ü");

		const text = editor.text();
		expect(text).toBe("äöü\nÄÖÜ");
	});

	it("splits public insertText newlines into logical editor rows", () => {
		const { editor } = make();

		editor.insertText("a\nb");

		expect(editor.text()).toBe("a\nb");
		expect(position(editor)).toEqual({ line: 1, col: 1 });
		for (const renderedLine of painted(editor, 80)) {
			expect(renderedLine).not.toContain("\n");
		}
	});

	it("expands tabs to the fixed display width when loading text programmatically", () => {
		const { editor } = make();
		editor.setText("foo\tbar");
		expect(editor.text()).toBe("foo   bar");
	});

	it("strips control characters from programmatically loaded text before render", () => {
		const { editor, render } = make();
		editor.setText("start\x1b[31mred\x1b[0m\u0007end");

		expect(editor.text()).toBe("start[31mred[0mend");
		expect(editor.text()).not.toContain("\x1b");
		expect(editor.text()).not.toContain("\u0007");
		expect(render(80)).not.toContain("\x1b[31m");
	});

	it("moves cursor to document start on Ctrl+A and inserts at the beginning", () => {
		const { editor, read } = make();

		read("a");
		read("b");
		read("\x01"); // Ctrl+A (move to start)
		read("x"); // Insert at start

		const text = editor.text();
		expect(text).toBe("xab");
	});

	it("deletes words correctly with Ctrl+W and Alt+Backspace", () => {
		const { editor, read } = make();

		// Basic word deletion
		editor.setText("foo bar baz");
		read("\x17"); // Ctrl+W
		expect(editor.text()).toBe("foo bar ");

		// Trailing whitespace
		editor.setText("foo bar   ");
		read("\x17");
		expect(editor.text()).toBe("foo ");

		// Punctuation run
		editor.setText("foo bar...");
		read("\x17");
		expect(editor.text()).toBe("foo bar");

		// snake_case identifier deletes as a single word (issue #4776)
		editor.setText("allowed_openai_params");
		read("\x17");
		expect(editor.text()).toBe("");

		// Delete across multiple lines
		editor.setText("line one\nline two");
		read("\x17");
		expect(editor.text()).toBe("line one\nline ");

		// Delete empty line (merge)
		editor.setText("line one\n");
		read("\x17");
		expect(editor.text()).toBe("line one");

		// Grapheme safety (emoji as a word)
		editor.setText("foo 😀😀 bar");
		read("\x17");
		expect(editor.text()).toBe("foo 😀😀 ");
		read("\x17");
		expect(editor.text()).toBe("foo ");

		// Alt+Backspace
		editor.setText("foo bar");
		read("\x1b\x7f"); // Alt+Backspace (legacy)
		expect(editor.text()).toBe("foo ");

		// Issue #2064: Ghostty on macOS reports Option+Backspace as `ESC [127;11u`
		// (kitty modifier 11 wire = super(8)|alt(2)). Without super support the
		// editor used to ignore this entirely and the previous word survived.

		editor.setText("foo bar");
		read("\x1b[F"); // End — park cursor at EOL
		read("\x1b[127;11u"); // Ghostty Option+Backspace
		expect(editor.text()).toBe("foo ");
	});

	it("navigates words correctly with Ctrl+Left/Right", () => {
		const { editor, read } = make();

		editor.setText("foo bar... baz");
		// Cursor at end

		// Move left over baz
		read("\x1b[1;5D"); // Ctrl+Left
		expect(position(editor)).toEqual({ line: 0, col: 11 }); // after '...'

		// Move left over punctuation
		read("\x1b[1;5D"); // Ctrl+Left
		expect(position(editor)).toEqual({ line: 0, col: 7 }); // after 'bar'

		// Move left over bar
		read("\x1b[1;5D"); // Ctrl+Left
		expect(position(editor)).toEqual({ line: 0, col: 4 }); // after 'foo '

		// Move right over bar
		read("\x1b[1;5C"); // Ctrl+Right
		expect(position(editor)).toEqual({ line: 0, col: 7 }); // at end of 'bar'

		// Move right over punctuation run
		read("\x1b[1;5C"); // Ctrl+Right
		expect(position(editor)).toEqual({ line: 0, col: 10 }); // after '...'

		// Move right skips space and lands after baz
		read("\x1b[1;5C"); // Ctrl+Right
		expect(position(editor)).toEqual({ line: 0, col: 14 }); // end of line

		// Test forward from start with leading whitespace
		editor.setText("   foo bar");
		read("\x01"); // Ctrl+A to go to start
		read("\x1b[1;5C"); // Ctrl+Right
		expect(position(editor)).toEqual({ line: 0, col: 6 }); // after 'foo'
	});
});

describe("Word navigation (Option/Alt + Left/Right)", () => {
	const wordLeft = "\x1bb"; // ESC-b (matches alt+left on most terminals / our matcher)
	const wordRight = "\x1bf"; // ESC-f (matches alt+right on most terminals / our matcher)

	it("moves by CJK and punctuation blocks in Chinese", () => {
		const { editor, read } = make();
		const text = "天气不错，去散步吧！";
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		// ! is punctuation delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.length - "！".length });
		// Jump over the CJK run "去散步吧"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("，") + 1 });
		// Jump over the punctuation delimiter "，"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("，") });
		// Jump over the CJK run "天气不错"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: 0 });
		// And forward again
		read(wordRight);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("，") });
		read(wordRight);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("，") + 1 });
		read(wordRight);
		expect(position(editor)).toEqual({ line: 0, col: text.length - "！".length });
		read(wordRight);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
	});

	it("moves by mixed kana/kanji blocks in Japanese", () => {
		const { editor, read } = make();
		const text = "天気がいいから、散歩しましょう！";
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		// Skip the final delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.length - "！".length });
		// Jump over the CJK run after the comma
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("、") + 1 });
		// Skip the comma delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("、") });
		// Jump over the first CJK run
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});

	it("moves by words and Unicode punctuation in Spanish", () => {
		const { editor, read } = make();
		const text = "¿Cómo estás? ¡Muy bien!";
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		// Skip the final delimiter (!), then jump over "bien"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("!") });
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.lastIndexOf("bien") });
		// Jump over "Muy"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("Muy") });
		// The inverted exclamation is a delimiter block
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("¡") });
		// Skip space + '?' delimiter (block semantics)
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("?") });
		// Then jump over "estás"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("estás") });
	});

	it("treats NBSP as whitespace for word navigation", () => {
		const { editor, read } = make();
		const nbsp = "\u00A0";
		const text = `Hola${nbsp}mundo`;
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("mundo") });
	});

	it("keeps common joiners inside words", () => {
		const { editor, read } = make();
		const text = "co-operate l’été";
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		// Jump over the last word as a single unit (keeps ’ inside)
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("l’été") });
		// Then jump over the hyphenated word as a single unit
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});

	it("recognizes Unicode quotes and dashes as delimiter blocks", () => {
		const { editor, read } = make();
		const text = "„überraschend“ — wirklich?";
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		// '?' delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("?") });
		// jump over "wirklich"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("wirklich") });
		// em dash delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("—") });
	});

	it("recognizes Russian quotes and dashes as delimiter blocks", () => {
		const { editor, read } = make();
		const text = "«Привет — мир»";
		editor.setText(text);
		expect(position(editor)).toEqual({ line: 0, col: text.length });
		// closing quote delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("»") });
		// jump over "мир"
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("мир") });
		// em dash delimiter
		read(wordLeft);
		expect(position(editor)).toEqual({ line: 0, col: text.indexOf("—") });
	});
});

describe("Character jump", () => {
	// Regression: `lastIndexOf` clamped the start before column 0 to 0 and found the cursor's own character.
	it("jumps backward past the cursor's own character at column 0", () => {
		const { editor, read } = make();
		editor.setText("a\nab");
		read("\x1b[H");
		read("\x1b[93;7u"); // Ctrl+Alt+] — jump backward
		read("a");
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});
});

describe("Sticky column", () => {
	it("preserves target column when moving up through a shorter line", () => {
		const { editor, read } = make();

		// Line 0: "2222222222x222" (x at col 10)
		// Line 1: "" (empty)
		// Line 2: "1111111111_111111111111" (_ at col 10)
		editor.setText("2222222222x222\n\n1111111111_111111111111");

		// Position cursor on _ (line 2, col 10)
		expect(position(editor)).toEqual({ line: 2, col: 23 }); // At end
		read("\x01"); // Ctrl+A - go to start of line
		for (let i = 0; i < 10; i++) read("\x1b[C"); // Move right to col 10
		expect(position(editor)).toEqual({ line: 2, col: 10 });

		// Press Up - should move to empty line (col clamped to 0)
		read("\x1b[A"); // Up arrow
		expect(position(editor)).toEqual({ line: 1, col: 0 });

		// Press Up again - should move to line 0 at col 10 (on 'x')
		read("\x1b[A"); // Up arrow
		expect(position(editor)).toEqual({ line: 0, col: 10 });
	});

	it("preserves target column when moving down through a shorter line", () => {
		const { editor, read } = make();

		editor.setText("1111111111_111\n\n2222222222x222222222222");

		// Position cursor on _ (line 0, col 10)
		read("\x1b[A"); // Up to line 1
		read("\x1b[A"); // Up to line 0
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 10; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 0, col: 10 });

		// Press Down - should move to empty line (col clamped to 0)
		read("\x1b[B"); // Down arrow
		expect(position(editor)).toEqual({ line: 1, col: 0 });

		// Press Down again - should move to line 2 at col 10 (on 'x')
		read("\x1b[B"); // Down arrow
		expect(position(editor)).toEqual({ line: 2, col: 10 });
	});

	it("resets sticky column on horizontal movement (left arrow)", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 5
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 5; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 2, col: 5 });

		// Move up through empty line
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 5 (sticky)
		expect(position(editor)).toEqual({ line: 0, col: 5 });

		// Move left - resets sticky column
		read("\x1b[D"); // Left
		expect(position(editor)).toEqual({ line: 0, col: 4 });

		// Move down twice
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 4 (new sticky from col 4)
		expect(position(editor)).toEqual({ line: 2, col: 4 });
	});

	it("resets sticky column on horizontal movement (right arrow)", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 0, col 5
		read("\x1b[A"); // Up to line 1
		read("\x1b[A"); // Up to line 0
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 5; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 0, col: 5 });

		// Move down through empty line
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 5 (sticky)
		expect(position(editor)).toEqual({ line: 2, col: 5 });

		// Move right - resets sticky column
		read("\x1b[C"); // Right
		expect(position(editor)).toEqual({ line: 2, col: 6 });

		// Move up twice
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 6 (new sticky from col 6)
		expect(position(editor)).toEqual({ line: 0, col: 6 });
	});

	it("resets sticky column on typing", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 8
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) read("\x1b[C");

		// Move up through empty line
		read("\x1b[A"); // Up
		read("\x1b[A"); // Up - line 0, col 8
		expect(position(editor)).toEqual({ line: 0, col: 8 });

		// Type a character - resets sticky column
		read("X");
		expect(position(editor)).toEqual({ line: 0, col: 9 });

		// Move down twice
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 9 (new sticky from col 9)
		expect(position(editor)).toEqual({ line: 2, col: 9 });
	});

	it("resets sticky column on backspace", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 8
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) read("\x1b[C");

		// Move up through empty line
		read("\x1b[A"); // Up
		read("\x1b[A"); // Up - line 0, col 8
		expect(position(editor)).toEqual({ line: 0, col: 8 });

		// Backspace - resets sticky column
		read("\x7f"); // Backspace
		expect(position(editor)).toEqual({ line: 0, col: 7 });

		// Move down twice
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 7 (new sticky from col 7)
		expect(position(editor)).toEqual({ line: 2, col: 7 });
	});

	it("resets sticky column on Ctrl+A (move to line start)", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Start at line 2, col 8
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) read("\x1b[C");

		// Move up - establishes sticky col 8
		read("\x1b[A"); // Up - line 1, col 0

		// Ctrl+A - resets sticky column to 0
		read("\x01"); // Ctrl+A
		expect(position(editor)).toEqual({ line: 1, col: 0 });

		// Move up
		read("\x1b[A"); // Up - line 0, col 0 (new sticky from col 0)
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});

	it("resets sticky column on Ctrl+E (move to line end)", () => {
		const { editor, read } = make();

		editor.setText("12345\n\n1234567890");

		// Start at line 2, col 3
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 3; i++) read("\x1b[C");

		// Move up through empty line - establishes sticky col 3
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 3
		expect(position(editor)).toEqual({ line: 0, col: 3 });

		// Ctrl+E - resets sticky column to end
		read("\x05"); // Ctrl+E
		expect(position(editor)).toEqual({ line: 0, col: 5 });

		// Move down twice
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 5 (new sticky from col 5)
		expect(position(editor)).toEqual({ line: 2, col: 5 });
	});

	it("resets sticky column on word movement (Ctrl+Left)", () => {
		const { editor, read } = make();

		editor.setText("hello world\n\nhello world");

		// Start at end of line 2 (col 11)
		expect(position(editor)).toEqual({ line: 2, col: 11 });

		// Move up through empty line - establishes sticky col 11
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 11
		expect(position(editor)).toEqual({ line: 0, col: 11 });

		// Ctrl+Left - word movement resets sticky column
		read("\x1b[1;5D"); // Ctrl+Left
		expect(position(editor)).toEqual({ line: 0, col: 6 }); // Before "world"

		// Move down twice
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 6 (new sticky from col 6)
		expect(position(editor)).toEqual({ line: 2, col: 6 });
	});

	it("resets sticky column on word movement (Ctrl+Right)", () => {
		const { editor, read } = make();

		editor.setText("hello world\n\nhello world");

		// Start at line 0, col 0
		read("\x1b[A"); // Up
		read("\x1b[A"); // Up
		read("\x01"); // Ctrl+A
		expect(position(editor)).toEqual({ line: 0, col: 0 });

		// Move down through empty line - establishes sticky col 0
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 0
		expect(position(editor)).toEqual({ line: 2, col: 0 });

		// Ctrl+Right - word movement resets sticky column
		read("\x1b[1;5C"); // Ctrl+Right
		expect(position(editor)).toEqual({ line: 2, col: 5 }); // After "hello"

		// Move up twice
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 5 (new sticky from col 5)
		expect(position(editor)).toEqual({ line: 0, col: 5 });
	});

	it("resets sticky column on undo", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Go to line 0, col 8
		read("\x1b[A"); // Up to line 1
		read("\x1b[A"); // Up to line 0
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 0, col: 8 });

		// Move down through empty line - establishes sticky col 8
		read("\x1b[B"); // Down - line 1, col 0
		read("\x1b[B"); // Down - line 2, col 8 (sticky)
		expect(position(editor)).toEqual({ line: 2, col: 8 });

		// Type something to create undo state - this clears sticky and sets col to 9
		read("X");
		expect(editor.text()).toBe("1234567890\n\n12345678X90");
		expect(position(editor)).toEqual({ line: 2, col: 9 });

		// Move up - establishes new sticky col 9
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 9
		expect(position(editor)).toEqual({ line: 0, col: 9 });

		// Undo - resets sticky column and restores cursor to line 2, col 8
		read("\x1b[45;5u"); // Ctrl+- (undo)
		expect(editor.text()).toBe("1234567890\n\n1234567890");
		expect(position(editor)).toEqual({ line: 2, col: 8 });

		// Move up - should capture new sticky from restored col 8, not old col 9
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 8 (new sticky from restored position)
		expect(position(editor)).toEqual({ line: 0, col: 8 });
	});

	it("uses the configured undo binding", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.editor.undo": "f8",
			}),
		);

		const { editor, read } = make();

		read("a");
		expect(editor.text()).toBe("a");

		read("\x1b[19~"); // F8
		expect(editor.text()).toBe("");
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});

	it("does not swallow keys rebound to copy", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.input.copy": "left",
			}),
		);

		const { editor, read } = make();
		editor.setText("ab");

		read("\x1b[D"); // Left arrow
		read("X");

		expect(editor.text()).toBe("aXb");
		expect(position(editor)).toEqual({ line: 0, col: 2 });
	});

	it("strips control characters from pasted text but keeps newlines", () => {
		const { editor, read } = make();
		// BEL (\x07) and NUL (\x00) must be removed; the newline must survive.
		read("\x1b[200~a\x07b\x00c\ndef\x1b[201~");
		expect(editor.text()).toBe("abc\ndef");
	});

	it("decodes tmux xterm-format re-encoded control bytes in bracketed paste (kitty+tmux)", () => {
		const { editor, read } = make();
		// tmux extended-keys-format=xterm (the default under kitty) re-encodes the
		// newline (Ctrl+J) inside the paste as ESC[27;5;106~. It must land as a real
		// newline, not leak the literal escape tail "[27;5;106~" into the buffer.
		read("\x1b[200~line1\x1b[27;5;106~line2\x1b[201~");
		expect(editor.text()).toBe("line1\nline2");
	});

	it("decodes tmux csi-u-format re-encoded control bytes in bracketed paste", () => {
		const { editor, read } = make();
		// tmux extended-keys-format=csi-u re-encodes the newline (Ctrl+J) as ESC[106;5u.
		read("\x1b[200~line1\x1b[106;5uline2\x1b[201~");
		expect(editor.text()).toBe("line1\nline2");
	});

	it("undoes the last paste when a transient #undo trigger is executed", () => {
		const { editor, read } = make();

		read("\x1b[200~pasted text\x1b[201~");
		expect(editor.text()).toBe("pasted text");

		read("#");
		read("u");
		read("n");
		read("d");
		read("o");
		expect(editor.text()).toBe("pasted text#undo");

		editor.undo("#undo");

		expect(editor.text()).toBe("");
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});

	it("removes a transient undo trigger even when there is no earlier edit to restore", () => {
		const { editor, read } = make();

		read("#");
		read("u");
		read("n");
		read("d");
		read("o");
		expect(editor.text()).toBe("#undo");

		editor.undo("#undo");

		expect(editor.text()).toBe("");
		expect(position(editor)).toEqual({ line: 0, col: 0 });
	});

	it("handles multiple consecutive up/down movements", () => {
		const { editor, read } = make();

		editor.setText("1234567890\nab\ncd\nef\n1234567890");

		// Start at line 4, col 7
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 7; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 4, col: 7 });

		// Move up multiple times through short lines
		read("\x1b[A"); // Up - line 3, col 2 (clamped)
		read("\x1b[A"); // Up - line 2, col 2 (clamped)
		read("\x1b[A"); // Up - line 1, col 2 (clamped)
		read("\x1b[A"); // Up - line 0, col 7 (restored)
		expect(position(editor)).toEqual({ line: 0, col: 7 });

		// Move down multiple times - sticky should still be 7
		read("\x1b[B"); // Down - line 1, col 2
		read("\x1b[B"); // Down - line 2, col 2
		read("\x1b[B"); // Down - line 3, col 2
		read("\x1b[B"); // Down - line 4, col 7 (restored)
		expect(position(editor)).toEqual({ line: 4, col: 7 });
	});

	it("supports PageUp/PageDown for faster visual navigation", () => {
		const { editor, read } = make();

		editor.setMaxLines(4);
		editor.setText("l0\nl1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9");

		read("\x1b[5~"); // PageUp
		expect(position(editor)).toEqual({ line: 6, col: 2 });

		read("\x1b[5~"); // PageUp
		expect(position(editor)).toEqual({ line: 3, col: 2 });

		read("\x1b[6~"); // PageDown
		expect(position(editor)).toEqual({ line: 6, col: 2 });
	});

	it("PageUp/PageDown on an idle editor never step prompt history (#4754)", () => {
		const { editor, read, render } = make();

		editor.addToHistory("first prompt");
		editor.addToHistory("second prompt");
		render(80);
		expect(editor.text()).toBe("");

		read("\x1b[5~"); // PageUp on empty editor
		expect(editor.text()).toBe("");

		read("\x1b[6~"); // PageDown on empty editor
		expect(editor.text()).toBe("");

		// While browsing history (entered via Up), PageUp must not advance it.
		read("\x1b[A"); // Up - shows "second prompt"
		expect(editor.text()).toBe("second prompt");
		read("\x1b[5~"); // PageUp - stays put
		expect(editor.text()).toBe("second prompt");
	});

	it("moves correctly through wrapped visual lines without getting stuck", () => {
		const { editor, read, render } = make();

		// Line 0: short
		// Line 1: 30 chars = wraps to multiple visual lines at narrow width
		editor.setText("short\n123456789012345678901234567890");
		render(16); // Narrow width to force wrapping

		// Position at end of line 1 (col 30)
		expect(position(editor)).toEqual({ line: 1, col: 30 });

		// Move up repeatedly - should traverse all visual lines of the wrapped text
		// and eventually reach line 0
		read("\x1b[A"); // Up - to previous visual line within line 1
		expect(position(editor).line).toBe(1);

		read("\x1b[A"); // Up - another visual line
		expect(position(editor).line).toBe(1);

		read("\x1b[A"); // Up - should reach line 0
		expect(position(editor).line).toBe(0);
	});

	it("handles setText resetting sticky column", () => {
		const { editor, read } = make();

		editor.setText("1234567890\n\n1234567890");

		// Establish sticky column
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 8; i++) read("\x1b[C");
		read("\x1b[A"); // Up

		// setText should reset sticky column
		editor.setText("abcdefghij\n\nabcdefghij");
		expect(position(editor)).toEqual({ line: 2, col: 10 }); // At end

		// Move up - should capture new sticky from current position (10)
		read("\x1b[A"); // Up - line 1, col 0
		read("\x1b[A"); // Up - line 0, col 10
		expect(position(editor)).toEqual({ line: 0, col: 10 });
	});

	it("sets preferredVisualCol when pressing right at end of prompt (last line)", () => {
		const { editor, read } = make();

		// Line 0: 20 chars with 'x' at col 10
		// Line 1: empty
		// Line 2: 10 chars ending with '_'
		editor.setText("111111111x1111111111\n\n333333333_");

		// Go to line 0, press Ctrl+E (end of line) - col 20
		read("\x1b[A"); // Up to line 1
		read("\x1b[A"); // Up to line 0
		read("\x05"); // Ctrl+E - move to end of line
		expect(position(editor)).toEqual({ line: 0, col: 20 });

		// Move down to line 2 - cursor clamped to col 10 (end of line)
		read("\x1b[B"); // Down to line 1, col 0
		read("\x1b[B"); // Down to line 2, col 10 (clamped)
		expect(position(editor)).toEqual({ line: 2, col: 10 });

		// Press Right at end of prompt - nothing visible happens, but sets preferredVisualCol to 10
		read("\x1b[C"); // Right - can't move, but sets preferredVisualCol
		expect(position(editor)).toEqual({ line: 2, col: 10 }); // Still at same position

		// Move up twice to line 0 - should use preferredVisualCol (10) to land on 'x'
		read("\x1b[A"); // Up to line 1, col 0
		read("\x1b[A"); // Up to line 0, col 10 (on 'x')
		expect(position(editor)).toEqual({ line: 0, col: 10 });
	});

	it("handles editor resizes when preferredVisualCol is on the same line", () => {
		const { editor, read, render } = make();

		editor.setText("12345678901234567890\n\n12345678901234567890");

		// Start at line 2, col 15
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 15; i++) read("\x1b[C");

		// Move up through empty line - establishes sticky col 15
		read("\x1b[A"); // Up
		read("\x1b[A"); // Up - line 0, col 15
		expect(position(editor)).toEqual({ line: 0, col: 15 });

		// Render with narrower width to simulate resize
		render(17); // Width 17 -> layoutWidth 11

		// Move down - sticky should be clamped to new width
		read("\x1b[B"); // Down - line 1
		read("\x1b[B"); // Down - line 2, col should be clamped
		expect(position(editor).col).toBe(4);
	});

	it("handles editor resizes when preferredVisualCol is on a different line", () => {
		const { editor, read, render } = make();

		// Create a line that wraps into multiple visual lines at width 10
		// "12345678901234567890" = 20 chars, wraps to 2 visual lines at width 10
		editor.setText("short\n12345678901234567890");

		// Go to line 1, col 15
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 15; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 1, col: 15 });

		// Move up to establish sticky col 15
		read("\x1b[A"); // Up to line 0
		// Line 0 has only 5 chars, so cursor at col 5
		expect(position(editor)).toEqual({ line: 0, col: 5 });

		// Narrow the editor
		render(15);

		// Move down - preferredVisualCol was 15, but width is 10
		// Should land on line 1, clamped to width (visual col 9, which is logical col 9)
		read("\x1b[B"); // Down to line 1
		expect(position(editor)).toEqual({ line: 1, col: 8 });

		// Move up
		read("\x1b[A"); // Up - should go to line 0
		expect(position(editor)).toEqual({ line: 0, col: 5 }); // Line 0 only has 5 chars

		// Restore the original width
		render(80);

		// Move down - preferredVisualCol was kept at 15
		read("\x1b[B"); // Down to line 1
		expect(position(editor)).toEqual({ line: 1, col: 15 });
	});
});
describe("Grapheme-aware vertical movement", () => {
	it("snaps vertical movement to grapheme boundaries instead of splitting surrogate pairs", () => {
		const { editor, read } = make();
		editor.setText("ab\n😀😀");

		read("\x1b[A"); // Up to line 0
		read("\x01"); // Ctrl+A
		read("\x1b[C"); // Right → col 1
		expect(position(editor)).toEqual({ line: 0, col: 1 });

		// Down: visual col 1 is inside the first 😀 (2 cells, surrogate pair).
		// The cursor must snap to a grapheme boundary, never land mid-pair.
		read("\x1b[B");
		expect(position(editor)).toEqual({ line: 1, col: 0 });

		// Typing here must not corrupt the emoji buffer
		read("X");
		expect(editor.text()).toBe("ab\nX😀😀");
	});

	it("preserves the visual column across lines of different glyph widths", () => {
		const { editor, read } = make();
		editor.setText("ああああ\nabcdefgh");

		read("\x01"); // Ctrl+A on line 1
		for (let i = 0; i < 4; i++) read("\x1b[C"); // Right ×4 → col 4
		expect(position(editor)).toEqual({ line: 1, col: 4 });

		// Up: visual col 4 on the CJK line is two double-width glyphs → logical col 2,
		// not col 4 (which would be visual col 8 / end of line).
		read("\x1b[A");
		expect(position(editor)).toEqual({ line: 0, col: 2 });
	});
});

describe("Whitespace trimmed at wrap points", () => {
	it("maps cursor positions inside wrap-trimmed whitespace to a layout line", () => {
		const { editor, read, render } = make();
		editor.setText("aaaa bbbb\nzzzz");
		render(10); // layoutWidth 4 → "aaaa bbbb" wraps at the space

		// Up from "zzzz" lands on the second visual segment of line 0
		read("\x1b[A");
		expect(position(editor)).toEqual({ line: 0, col: 9 });

		// Place the cursor on the trimmed space (line 0, col 4)
		read("\x01"); // Ctrl+A
		for (let i = 0; i < 4; i++) read("\x1b[C");
		expect(position(editor)).toEqual({ line: 0, col: 4 });

		// Down must move within line 0's wrapped segments. Before the fix the
		// position was unmapped: the cursor fell through to the buffer's last
		// visual line and Down became a no-op.
		read("\x1b[B");
		expect(position(editor)).toEqual({ line: 0, col: 9 });
	});
});

describe("Undo coalescing", () => {
	it("coalesces consecutive word typing into a single undo unit", () => {
		const { editor, read } = make();
		read("h");
		read("i");
		read(" ");
		read("y");
		read("o");
		expect(editor.text()).toBe("hi yo");

		read("\x1b[45;5u"); // undo → removes "yo"
		expect(editor.text()).toBe("hi ");
		read("\x1b[45;5u"); // undo → removes the space
		expect(editor.text()).toBe("hi");
		read("\x1b[45;5u"); // undo → removes "hi"
		expect(editor.text()).toBe("");
	});

	it("keeps accented and CJK letters in the word they extend", () => {
		const { editor, read } = make();
		for (const char of ["c", "a", "f", "é", " ", "日", "本"]) read(char);
		expect(editor.text()).toBe("café 日本");

		read("\x1b[45;5u"); // undo → removes "日本" as one word
		expect(editor.text()).toBe("café ");
		read("\x1b[45;5u"); // undo → removes the space
		expect(editor.text()).toBe("café");
		read("\x1b[45;5u"); // undo → removes "café" whole
		expect(editor.text()).toBe("");
	});
});

describe("Prompt history navigation", () => {
	it("recalls each large paste after another draft and a submission without overwriting payloads", () => {
		const { editor, read } = make();
		const first = "first payload ".repeat(120).trim();
		const second = "second payload ".repeat(120).trim();
		const addition = "added payload ".repeat(120).trim();
		const submitted: string[] = [];
		editor.onSubmit = text => {
			submitted.push(text);
		};
		read("\x1b[200~" + first + "\x1b[201~");
		editor.clearDraft();
		read("\x1b[200~" + second + "\x1b[201~");
		read("\r");
		editor.addToHistory(second);
		expect(submitted).toEqual([second]);

		read("\x1b[A");
		expect(editor.expandedText()).toBe(second);
		read("\x1b[A");
		expect(editor.expandedText()).toBe(first);
		read("\x05");
		read("\x1b[200~" + addition + "\x1b[201~");
		read("\r");
		expect(submitted).toEqual([second, first + addition]);
		read("\x1b[A");
		expect(editor.expandedText()).toBe(second);
		read("\x1b[A");
		expect(editor.expandedText()).toBe(first);
	});

	it("retains only the newest 100 drafts locally and never reloads them from storage", () => {
		const persisted = [{ prompt: "submitted earlier" }];
		const storage = {
			add: async (prompt: string) => {
				persisted.unshift({ prompt });
			},
			getRecent: () => persisted,
		};
		const { editor, read } = make();
		editor.setHistory(
			storage.getRecent().map(row => row.prompt),
			storage.add,
		);
		for (let i = 0; i < 101; i++) {
			editor.setText("draft " + i);
			editor.clearDraft();
		}
		for (let i = 100; i >= 1; i--) {
			read("\x1b[A");
			expect(editor.text()).toBe("draft " + i);
		}
		read("\x1b[A");
		expect(editor.text()).toBe("draft 1");
		expect(persisted).toEqual([{ prompt: "submitted earlier" }]);

		const { editor: reopened, read: readAgain } = make();
		reopened.setHistory(
			storage.getRecent().map(row => row.prompt),
			storage.add,
		);
		readAgain("\x1b[A");
		expect(reopened.text()).toBe("submitted earlier");
		readAgain("\x1b[A");
		expect(reopened.text()).toBe("submitted earlier");
	});

	it("does nothing on Up arrow when history is empty", () => {
		const { editor, read } = make();

		read("\x1b[A"); // Up arrow

		expect(editor.text()).toBe("");
	});

	it("hands Up on the first line to the host when it takes it (an ask above), else recalls history", () => {
		const { editor, read } = make();
		editor.addToHistory("earlier prompt");
		let askWaits = true;
		const taken: string[] = [];
		editor.onUpFromTop = () => {
			if (askWaits) taken.push(editor.text());
			return askWaits;
		};

		read("\x1b[A");
		expect(editor.text()).toBe("");
		editor.setText("draft\nsecond line");
		read("\x1b[A"); // second line → first line: the cursor moves
		read("\x1b[A"); // on the first line: out to the ask
		expect(taken).toEqual(["", "draft\nsecond line"]);

		askWaits = false;
		editor.setText("");
		read("\x1b[A");
		expect(editor.text()).toBe("earlier prompt");
	});

	it("cycles through history entries on repeated Up arrow", () => {
		const { editor, read } = make();

		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("third");

		read("\x1b[A"); // Up - shows "third"
		expect(editor.text()).toBe("third");

		read("\x1b[A"); // Up - shows "second"
		expect(editor.text()).toBe("second");

		read("\x1b[A"); // Up - shows "first"
		expect(editor.text()).toBe("first");

		read("\x1b[A"); // Up - stays at "first" (oldest)
		expect(editor.text()).toBe("first");
	});

	it("navigates forward through history with Down arrow", () => {
		const { editor, read } = make();

		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("third");

		// Go to oldest
		read("\x1b[A"); // third
		read("\x1b[A"); // second
		read("\x1b[A"); // first

		// Navigate back
		read("\x1b[B"); // second
		expect(editor.text()).toBe("second");

		read("\x1b[B"); // third
		expect(editor.text()).toBe("third");

		read("\x1b[B"); // empty
		expect(editor.text()).toBe("");
	});

	it("exits history mode when typing a character", () => {
		const { editor, read } = make();

		editor.addToHistory("old prompt");

		read("\x1b[A"); // Up - shows "old prompt"
		read("x"); // Type a character - exits history mode

		expect(editor.text()).toBe("old promptx");
	});

	it("exits history mode on setText", () => {
		const { editor, read } = make();

		editor.addToHistory("first");
		editor.addToHistory("second");

		read("\x1b[A"); // Up - shows "second"
		editor.setText(""); // External clear

		// Up should start fresh from most recent
		read("\x1b[A");
		expect(editor.text()).toBe("second");
	});

	it("exits history mode at the history edit anchor before public insertText", () => {
		const { editor, read } = make();

		editor.addToHistory("line1\nline2");
		read("\x1b[A"); // Up - recalls at the top edit anchor
		expect(position(editor)).toEqual({ line: 0, col: 0 });

		editor.insertText("[Image #1] ");

		expect(editor.text()).toBe("line1\nline2[Image #1] ");
		expect(position(editor)).toEqual({ line: 1, col: "line2[Image #1] ".length });
	});

	it("does not add empty strings to history", () => {
		const { editor, read } = make();

		editor.addToHistory("");
		editor.addToHistory("   ");
		editor.addToHistory("valid");

		read("\x1b[A");
		expect(editor.text()).toBe("valid");

		// Should not have more entries
		read("\x1b[A");
		expect(editor.text()).toBe("valid");
	});

	it("does not add consecutive duplicates to history", () => {
		const { editor, read } = make();

		editor.addToHistory("same");
		editor.addToHistory("same");
		editor.addToHistory("same");

		read("\x1b[A"); // "same"
		expect(editor.text()).toBe("same");

		read("\x1b[A"); // stays at "same" (only one entry)
		expect(editor.text()).toBe("same");
	});
	it("persists a consecutive duplicate so storage can refresh its project metadata", () => {
		const persisted: string[] = [];
		const { editor } = make();
		editor.setHistory(["same"], prompt => persisted.push(prompt));

		editor.addToHistory("same");

		expect(persisted).toEqual(["same"]);
	});

	it("allows non-consecutive duplicates in history", () => {
		const { editor, read } = make();

		editor.addToHistory("first");
		editor.addToHistory("second");
		editor.addToHistory("first"); // Not consecutive, should be added

		read("\x1b[A"); // "first"
		expect(editor.text()).toBe("first");

		read("\x1b[A"); // "second"
		expect(editor.text()).toBe("second");

		read("\x1b[A"); // "first" (older one)
		expect(editor.text()).toBe("first");
	});

	it("uses cursor movement instead of history when editor has content", () => {
		const { editor, read } = make();

		editor.addToHistory("history item");
		editor.setText("line1\nline2");

		// Cursor is at end of line2, Up should move to line1
		read("\x1b[A"); // Up - cursor movement

		// Insert character to verify cursor position
		read("X");

		// X should be inserted in line1, not replace with history
		expect(editor.text()).toBe("line1X\nline2");
	});

	it("limits history to 100 entries", () => {
		const { editor, read } = make();

		// Add 105 entries
		for (let i = 0; i < 105; i++) {
			editor.addToHistory(`prompt ${i}`);
		}

		// Navigate to oldest
		for (let i = 0; i < 100; i++) {
			read("\x1b[A");
		}

		// Should be at entry 5 (oldest kept), not entry 0
		expect(editor.text()).toBe("prompt 5");

		// One more Up should not change anything
		read("\x1b[A");
		expect(editor.text()).toBe("prompt 5");
	});

	it("anchors a single-row history entry at the end for both arrows", () => {
		const { editor, read } = make();

		editor.addToHistory("older prompt");
		editor.addToHistory("recent prompt");

		read("\x1b[A"); // Up - recall
		expect(position(editor)).toEqual({ line: 0, col: "recent prompt".length });

		read("\x1b[A"); // Up - older entry, same anchor
		expect(position(editor)).toEqual({ line: 0, col: "older prompt".length });

		read("\x1b[B"); // Down - back to the newer entry, same anchor
		expect(editor.text()).toBe("recent prompt");
		expect(position(editor)).toEqual({ line: 0, col: "recent prompt".length });

		read("\x1b[B"); // Down - still steps one entry per press from there
		expect(editor.text()).toBe("");
	});

	it("keeps a wrapped single-row history entry anchored at its top", () => {
		const { editor, read } = make();
		const wrapped = "word ".repeat(40).trim(); // 199 cells: wraps past the 80-column default layout width

		editor.addToHistory("older");
		editor.addToHistory(wrapped);

		read("\x1b[A");
		expect(position(editor)).toEqual({ line: 0, col: 0 });

		read("\x1b[A"); // one press still steps to the older entry
		expect(editor.text()).toBe("older");
	});

	it("anchors history entry at bottom when navigating with Down", () => {
		const { editor, read } = make();

		editor.addToHistory("old1\nold2");
		editor.addToHistory("line1\nline2\nline3");

		read("\x1b[A"); // latest, anchored at top
		read("\x1b[A"); // older, anchored at top
		expect(position(editor)).toEqual({ line: 0, col: 0 });

		read("\x1b[B"); // walk down the older entry to its last row
		read("\x1b[B"); // step to the newer entry, anchored at bottom
		expect(editor.text()).toBe("line1\nline2\nline3");
		expect(position(editor)).toEqual({ line: 2, col: 5 });
	});

	it("still allows in-entry cursor movement while browsing history", () => {
		const { editor, read } = make();

		editor.addToHistory("line1\nline2\nline3");
		read("\x1b[A"); // top anchor

		read("\x1b[B"); // move within entry
		expect(position(editor)).toEqual({ line: 1, col: 0 });

		read("\x1b[B");
		read("\x1b[B"); // at bottom, exit history
		expect(editor.text()).toBe("");
	});
});

describe("submitted draft restore", () => {
	it("keeps spoken spans removable after a submitted draft is restored", () => {
		const { editor } = make();
		const sent: string[] = [];
		editor.onSubmit = text => {
			sent.push(text);
		};
		editor.insertText("note:");
		const spoken = editor.commitVolatileText(" fix the parser");
		editor.submit();
		expect(sent).toEqual(["note: fix the parser"]);
		expect(editor.restoreSubmittedDraft()).toBe(true);
		editor.removeUtterances([spoken!]);
		expect(editor.text()).toBe("note:");
	});

	it("puts a submitted large paste back collapsed, with its content intact", () => {
		const { editor, read } = make();
		const payload = "line\n".repeat(400);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};
		editor.insertText("see ");
		read(paste(payload));
		const collapsed = editor.text();
		editor.submit();
		expect(submitted).toContain(payload.trim());
		expect(editor.text()).toBe("");

		expect(editor.restoreSubmittedDraft()).toBe(true);
		expect(editor.text()).toBe(collapsed);
		expect(editor.expandedText()).toContain(payload.trim());
	});
});

describe("volatile speech-to-text preview", () => {
	it("replaces the volatile preview in place rather than appending", () => {
		const { editor } = make();
		editor.setVolatileText("hel");
		expect(editor.text()).toBe("hel");
		editor.setVolatileText("hello wor");
		expect(editor.text()).toBe("hello wor");
		editor.setVolatileText("hello world");
		expect(editor.text()).toBe("hello world");
	});

	it("commits the preview as permanent text and previews the next phrase after it", () => {
		const { editor } = make();
		editor.setVolatileText("hello wor");
		editor.commitVolatileText("hello world");
		expect(editor.text()).toBe("hello world");
		editor.setVolatileText(" goodby");
		expect(editor.text()).toBe("hello world goodby");
		editor.commitVolatileText(" goodbye");
		expect(editor.text()).toBe("hello world goodbye");
	});

	it("clears the preview without committing it", () => {
		const { editor } = make();
		editor.insertText("note: ");
		editor.setVolatileText("scratch that");
		expect(editor.text()).toBe("note: scratch that");
		editor.clearVolatileText();
		expect(editor.text()).toBe("note: ");
	});

	it("keeps preview churn out of the undo history (one undo drops a committed phrase)", () => {
		const { editor, read } = make();
		editor.insertText("pre ");
		editor.setVolatileText("u");
		editor.setVolatileText("um");
		editor.setVolatileText("um hel");
		editor.commitVolatileText("hello");
		expect(editor.text()).toBe("pre hello");
		read("\x1b[45;5u"); // undo → removes the committed phrase, not preview fragments
		expect(editor.text()).toBe("pre ");
	});

	it("replaces a multi-line preview across line boundaries", () => {
		const { editor } = make();
		editor.setVolatileText("line one\nline two");
		expect(editor.text()).toBe("line one\nline two");
		editor.setVolatileText("single line");
		expect(editor.text()).toBe("single line");
	});

	it("keeps a preview the operator edited around and continues with only the rest of the utterance", () => {
		const { editor } = make();
		editor.insertText("ab");
		editor.setVolatileText(" hello wor");
		editor.insertText("!");
		editor.setVolatileText(" hello world");
		expect(editor.text()).toBe("ab hello wor!ld");
		editor.commitVolatileText(" hello world");
		expect(editor.text()).toBe("ab hello wor!ld");
	});

	it("replaces an unchanged preview adopted by cursor movement when the final transcript corrects it", () => {
		const { editor, read } = make();
		editor.insertText("note: ");
		editor.setVolatileText("recognize speach");
		read("\x1b[D"); // move into the preview without editing it
		const spoken = editor.commitVolatileText("recognize speech");
		expect(editor.text()).toBe("note: recognize speech");
		expect(spoken).toBeDefined();
		expect(editor.removeUtterances([spoken!])).toBe(1);
		expect(editor.text()).toBe("note: ");
	});

	it("keeps edits inside an adopted preview when the final transcript differs", () => {
		const { editor, read } = make();
		editor.setVolatileText("speach");
		read("\x1b[D");
		editor.insertText("!");
		editor.commitVolatileText("speech");
		expect(editor.text()).toBe("speac!h");
	});

	it("removes one spoken utterance without breaking tracking of the next", () => {
		const { editor } = make();
		const first = editor.commitVolatileText("hello");
		const second = editor.commitVolatileText(" world");
		editor.removeUtterances([first!]);
		expect(editor.text()).toBe("world");
		editor.removeUtterances([second!]);
		expect(editor.text()).toBe("");
	});

	it("strips terminal control characters from speech", () => {
		const { editor } = make();
		editor.setVolatileText("a\tb\x1bc");
		expect(editor.text()).not.toMatch(/[\t\x1b]/);
		editor.commitVolatileText("a\tb\x07c");
		expect(editor.text()).not.toMatch(/[\t\x07]/);
	});

	it("drops the rest of an utterance once the operator deletes its preview", () => {
		const { editor } = make();
		editor.setVolatileText("hello wor");
		editor.setText("");
		editor.setVolatileText("hello world");
		editor.commitVolatileText("hello world");
		expect(editor.text()).toBe("");
		editor.setVolatileText("next");
		expect(editor.text()).toBe("next");
	});
});

it("keeps the dictation draft when Down follows a preview over recalled text", () => {
	const { editor, read } = make();
	editor.addToHistory("previous");
	read("\x1b[A");
	editor.setVolatileText(" x");
	read("\x1b[B");
	editor.commitVolatileText(" xy");
	expect(editor.text()).toBe("previous xy");
});
it("appends typing at the top anchor of recalled multiline text", () => {
	const { editor, read } = make();
	editor.addToHistory("first\nlast");
	read("\x1b[A");
	read("!");
	expect(editor.text()).toBe("first\nlast!");
});

describe("Paste payloads", () => {
	it("expands large pasted content literally in getExpandedText", () => {
		const { editor, read } = make();
		const pastedText = [
			"line 1",
			"line 2",
			"line 3",
			"line 4",
			"line 5",
			"line 6",
			"line 7",
			"line 8",
			"line 9",
			"line 10",
			"tokens $1 $2 $& $$ $` $' end",
		].join("\n");

		read(`\x1b[200~${pastedText}\x1b[201~`);

		expect(editor.text()).toMatch(/\[Paste #\d+, \+\d+ lines\]/);
		expect(editor.expandedText()).toBe(pastedText);
	});

	it("submits large pasted content literally", () => {
		const { editor, read } = make();
		const pastedText = [
			"line 1",
			"line 2",
			"line 3",
			"line 4",
			"line 5",
			"line 6",
			"line 7",
			"line 8",
			"line 9",
			"line 10",
			"tokens $1 $2 $& $$ $` $' end",
		].join("\n");
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		read(`\x1b[200~${pastedText}\x1b[201~`);
		read("\r");

		expect(submitted).toBe(pastedText);
	});

	it("formats a large single-line paste as a char-count marker", () => {
		const { editor, read } = make();
		const pastedText = "a".repeat(1500);

		read(`\x1b[200~${pastedText}\x1b[201~`);

		expect(editor.text()).toMatch(/^\[Paste #\d+, 1500 chars\]$/);
		expect(editor.expandedText()).toBe(pastedText);
	});

	it("deletes an entire paste marker on a single backspace when atomicTokenPattern is set", () => {
		const { editor, read } = make();
		const pastedText = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");

		read(`\x1b[200~${pastedText}\x1b[201~`);
		expect(editor.text()).toMatch(/^\[Paste #\d+, \+\d+ lines\]$/);

		// Cursor sits just after the marker; one backspace removes the whole token
		// rather than corrupting it into stray `[Paste #1, +12 lines` text.
		read("\x7f");
		expect(editor.text()).toBe("");
	});

	it("deletes an entire marker on forward-delete from its start", () => {
		const { editor, read } = make();
		editor.insertAtom("[Image #1, 800x600]", "image payload", { kind: "image" });
		read("\x7f");

		read("\x01"); // Ctrl+A → start of line
		read("\x1b[3~"); // Delete (forward)
		expect(editor.text()).toBe("");
	});

	it("removes only the marker and keeps surrounding text on atomic backspace", () => {
		const { editor, read } = make();
		editor.setText("a ");
		read(paste("line\n".repeat(11)));
		editor.insertText(" b");

		read("\x05"); // Ctrl+E → end of line
		read("\x1b[D"); // left over 'b'
		read("\x1b[D"); // left over ' ' — cursor now just after ']'
		read("\x7f"); // Backspace deletes the whole marker
		expect(editor.text()).toBe("a  b");
	});

	it("deletes a marker character-by-character when no atomicTokenPattern is set", () => {
		const { editor, read } = make();
		editor.setText("[Paste #1, +12 lines]");

		read("\x05"); // Ctrl+E → end of line
		read("\x7f"); // Backspace removes only the closing bracket
		expect(editor.text()).toBe("[Paste #1, +12 lines");
	});

	it("insertPaste collapses content to a marker that expands on submit", () => {
		const { editor, read } = make();
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};
		const wrapped = `\`\`\`\n${Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n")}\n\`\`\``;

		sendPaste(editor.node, editor.field, wrapped);

		expect(editor.text()).toMatch(/^\[Paste #\d+, \+\d+ lines\]$/);
		expect(editor.expandedText()).toBe(wrapped);

		read("\r");
		expect(submitted).toBe(wrapped);
	});
});

describe("Atomic tokens in kill operations", () => {
	it("extends word-delete backwards over an intersected atomic token", () => {
		const { editor, read } = make();
		editor.setText("a ");
		read(paste("line\n".repeat(11)));

		// Ctrl+W from the end must consume the whole marker, not leave "[Paste #1, +12 " behind
		read("\x17");
		expect(editor.text()).toBe("a ");
	});

	it("extends kill-to-end-of-line over an atomic token the cursor sits inside", () => {
		const { editor, read } = make();
		editor.setText("a ");
		read(paste("line\n".repeat(11)));
		editor.insertText(" b");

		read("\x01"); // Ctrl+A
		for (let i = 0; i < 4; i++) read("\x1b[C"); // into the marker
		read("\x0b"); // Ctrl+K
		expect(editor.text()).toBe("a ");
		expect(position(editor)).toEqual({ line: 0, col: 2 });
	});
});

describe("autocomplete triggers", () => {
	it("hands Tab to the host only when the pending ask beats an empty or unmatched token", async () => {
		const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "tab-ask-"));
		try {
			await Bun.write(path.join(baseDir, "visible-file.ts"), "export {};\n");
			const { editor, read } = make();

			const source = new CombinedAutocompleteProvider([], baseDir);
			const files = vi.spyOn(source, "getForceFileSuggestions");
			editor.setAutocomplete(source);
			let askWaits = true;
			let handoffs = 0;
			editor.onUnclaimedTab = () => {
				if (!askWaits) return false;
				handoffs++;
				return true;
			};

			read("\t");
			expect(handoffs).toBe(1);
			expect(editor.completing()).toBe(false);

			editor.setText("unmatched-token");
			read("\t");
			await settle();
			expect(files).toHaveBeenCalledTimes(1);
			await files.mock.results.at(-1)?.value;
			await settle();
			expect(handoffs).toBe(2);
			expect(editor.text()).toBe("unmatched-token");

			editor.setText("visible");
			read("\t");
			await settle();
			expect(files).toHaveBeenCalledTimes(2);
			await files.mock.results.at(-1)?.value;
			await settle();
			expect(editor.completing()).toBe(true);
			read("\t");
			expect(editor.text()).toBe("visible-file.ts");
			expect(handoffs).toBe(2);

			askWaits = false;

			editor.setText("");
			read("\t");
			await settle();
			expect(files).toHaveBeenCalledTimes(3);
			await files.mock.results.at(-1)?.value;
			await settle();
			expect(editor.completing()).toBe(true);
		} finally {
			await fs.rm(baseDir, { recursive: true, force: true });
		}
	});

	it("keeps Tab for accepting and cycling predictions while an ask waits", () => {
		const { editor, read } = make();
		const handoff = vi.fn(() => true);
		editor.onUnclaimedTab = handoff;
		editor.setPredictions({ choices: () => ["run tests", "show the diff"], accepted: vi.fn(), shown: vi.fn() });

		read("\t");
		expect(editor.text()).toBe("run tests");
		read("\t");
		expect(editor.completing()).toBe(true);
		read("\x1b[B");
		read("\t");
		expect(editor.text()).toBe("show the diff");
		expect(handoff).not.toHaveBeenCalled();
	});

	it("does not hand Tab to the host when Vim is enabled", () => {
		const { editor, read } = make();
		editor.setVim(true);
		const handoff = vi.fn(() => true);
		editor.onUnclaimedTab = handoff;
		read("\t");
		read("\x1b");
		read("\t");
		expect(handoff).not.toHaveBeenCalled();
	});

	it("triggers slash-command autocomplete without losing the hardware cursor anchor", async () => {
		const { editor, read } = make();

		editor.setCaret("terminal");
		const { promise, resolve } = Promise.withResolvers<string>();

		editor.setAutocomplete({
			async getSuggestions(lines, cursorLine, cursorCol) {
				const currentLine = lines[cursorLine] ?? "";
				resolve(currentLine.slice(0, cursorCol));
				return { items: [{ label: "/help", value: "/help" }], prefix: "/" };
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});

		read("/");

		await expect(promise).resolves.toBe("/");
		await settle();
		expect(editor.completing()).toBe(true);
		const block = paintNode({ ...corpusEnvironment("dark"), focus: () => editor.field }, editor.node, 80);
		expect(block.cursor).toBeDefined();
		expect(plainRows([...block.rows])[block.cursor!.row]!.slice(0, block.cursor!.col)).toEndWith("/");
	});

	it("caps wrapped slash-command descriptions at two rows with an ellipsis", async () => {
		const { editor, read } = make();
		const longDescription =
			"Plan and execute non-trivial architectural improvements to the codebase. Use this skill when you need to refactor existing systems and it keeps rambling on far past what two popup rows can hold.";
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[{ name: "improve-codebase-architecture", description: longDescription }],
				"/tmp",
			),
		);

		read("/");
		await settle();

		const rendered = painted(editor, 80);
		const commandRowIndex = rendered.findIndex(line => line.includes("improve-codebase-architecture"));
		expect(commandRowIndex).not.toBe(-1);
		// Wrapped continuation is capped at one extra row ending in an ellipsis.
		const popupRows = rendered.slice(commandRowIndex);
		expect(popupRows.length).toBe(2);
		expect(popupRows[1]).toContain("…");
		expect(rendered.join("\n")).not.toContain("rambling");
	});

	it("triggers file-reference autocomplete when typing at-sign", async () => {
		const { editor, read } = make();
		const { promise, resolve } = Promise.withResolvers<string>();

		editor.setAutocomplete({
			async getSuggestions(lines, cursorLine, cursorCol) {
				const currentLine = lines[cursorLine] ?? "";
				resolve(currentLine.slice(0, cursorCol));
				return { items: [{ label: "src/", value: "src/" }], prefix: "@" };
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});

		read("@");

		await expect(promise).resolves.toBe("@");
	});

	it("chains into argument completions after tab-completing slash command names", async () => {
		const { editor, read } = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{
						name: "model",
						description: "Select a model",
						getArgumentCompletions() {
							return [{ label: "claude-opus", value: "claude-opus" }];
						},
					},
					{ name: "help", description: "Show help" },
				],
				"/tmp",
			),
		);

		read("/");
		await settle();
		read("m");
		read("o");
		read("d");
		await settle();

		read("	");
		await settle();

		expect(editor.text()).toBe("/model ");
		expect(editor.completing()).toBe(true);

		read("	");

		expect(editor.text()).toBe("/model claude-opus");
		expect(editor.completing()).toBe(false);
	});

	it("does not show argument completions when command has no argument completer", async () => {
		const { editor, read } = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{
						name: "model",
						description: "Select a model",
						getArgumentCompletions() {
							return [{ label: "claude-opus", value: "claude-opus" }];
						},
					},
					{ name: "help", description: "Show help" },
				],
				"/tmp",
			),
		);

		read("/");
		await settle();
		read("h");
		read("e");
		await settle();

		read("	");
		await settle();

		expect(editor.text()).toBe("/help ");
		expect(editor.completing()).toBe(false);
	});

	it("does not open file autocomplete after tab-completing no-arg slash commands", async () => {
		const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "slash-tab-no-arg-"));
		try {
			await Bun.write(path.join(baseDir, "visible-file.ts"), "export {};\n");
			const { editor, read } = make();
			const provider = new CombinedAutocompleteProvider(
				[{ name: "quit", description: "Quit", allowArgs: false }],
				baseDir,
			);
			const calls = vi.spyOn(provider, "getSuggestions");
			editor.setAutocomplete(provider);
			read("/q");
			await settle();
			expect(editor.completing()).toBeTrue();
			read("\t");
			await settle();
			await Promise.all(calls.mock.results.map(call => call.value));
			await settle();
			expect(editor.text()).toBe("/quit ");
			expect(editor.completing()).toBeFalse();
		} finally {
			await fs.rm(baseDir, { recursive: true, force: true });
		}
	});
});
it("returns lines as a defensive copy", async () => {
	const { editor, read } = make();
	const seen: string[][] = [];
	editor.setAutocomplete({
		...provider,
		getSuggestions(lines) {
			seen.push([...lines]);
			lines[0] = "mutated";
			return null;
		},
	});
	editor.setText("a\nb ");
	read("@");
	await settle();
	expect(seen.at(-1)).toEqual(["a", "b @"]);
	expect(editor.text()).toBe("a\nb @");
	read("x");
	await settle();
	expect(seen.at(-1)).toEqual(["a", "b @x"]);
});
it("keeps custom atom expansions isolated from edits after restoring a collapsed draft", () => {
	const { editor, read } = make();
	const first = "p".repeat(1500),
		next = "q".repeat(1500);
	const sent: string[] = [];
	editor.onSubmit = text => {
		sent.push(text);
	};
	read(paste(first));
	editor.insertAtom("[attachment]", "attachment://existing-reference");
	const saved = editor.text();
	expect(saved).toContain("[Paste #1");
	editor.clearDraft();
	read("\x1b[A");
	expect(editor.text()).toBe(saved);
	expect(editor.expandedText()).toBe(first + "attachment://existing-reference ");
	expect(sent).toEqual([]);
	read("\x05", paste(next));
	expect(editor.text()).toContain("[Paste #2");
	expect(editor.expandedText()).toBe(first + "attachment://existing-reference " + next);
	editor.insertAtom("[attachment]", "changed-reference");
	editor.clearDraft({ recall: false });
	read("\x1b[A");
	expect(editor.expandedText()).toBe(first + "attachment://existing-reference ");
	editor.clearDraft({ recall: false });
	editor.setText("[attachment]");
	expect(editor.expandedText()).toBe("[attachment]");
	expect(sent).toEqual([]);
});
