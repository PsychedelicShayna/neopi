import { magicKeywordDecorator } from "../../../src/ui/composer/magic-keywords";
import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, createSurface, signal } from "@oh-my-pi/pi-tui";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { VtDriver } from "../../../../tui/test/driver-output/vt-driver";
import { Composer, type ComposerOptions, registerComposerShape, composerShape } from "../../../src/ui/composer";
import { key, sendKey } from "./harness";
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanup.splice(0).reverse()) dispose();
});
function make(options: ComposerOptions = {}) {
	return createRoot(dispose => {
		cleanup.push(dispose);
		const editor = new Composer(options);
		const env = { ...corpusEnvironment("dark"), focus: () => editor.field };
		function paint(width = 20) {
			const block = paintNode(env, editor.node, width);
			const lines = block.rows.map(row => Bun.stripANSI(row));
			return { ...block, lines };
		}
		return { editor, paint, press: (raw: string) => sendKey(editor.node, editor.field, key(raw)) };
	});
}
function bounded(rows: readonly string[], width: number) {
	for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
}
function plainShape() {
	cleanup.push(registerComposerShape({ ...composerShape("borderless"), id: "plain-test", gutter: "" }));
	return "plain-test";
}
describe("composer border styles", () => {
	const rule = "─".repeat(20);
	for (const [shape, expected] of [
		["claude", [rule, "❯ hello", rule]],
		["pi", [rule, " hello", rule]],
		["borderless", ["❯ hello"]],
		["box", ["╭" + "─".repeat(18) + "╮", "╰─ hello          ─╯"]],
		["rule", [rule, "❯ hello"]],
		["field", ["▐ hello            ▌"]],
		["rail", ["▎ hello"]],
	] as const)
		it(`renders ${shape} style with its prompt and chrome`, () => {
			const frame = make({ shape, text: "hello", caret: "terminal" }).paint();
			expect(frame.lines.map(line => line.trimEnd())).toEqual([...expected]);
			bounded(frame.rows, 20);
			if (shape === "field" || shape === "rail") {
				expect(visibleWidth(frame.rows[0]!)).toBe(20);
				expect(cellRow(frame.rows[0]!)[2]!.bg).not.toBe("");
			}
		});
	it("preserves filled extension foregrounds when legacy styles omit filledSurface", () => {
		cleanup.push(
			registerComposerShape({
				id: "custom-filled",
				sideBorders: false,
				paddingX: 0,
				sideWidth: () => 0,
				row: cx => ["\x1b[44m\x1b[37m" + cx.text + cx.pad + "\x1b[0m"],
			}),
		);
		const { rows, lines } = make({ shape: "custom-filled", text: "hello", caret: "terminal" }).paint();
		expect(lines[0]).toStartWith("hello");
		const cells = cellRow(rows[0]!);
		expect(cells[0]!.bg).toBe("p4");
		expect(cells[0]!.fg).toBe("p7");
		expect(cells.slice(0, 5).every(cell => cell.fg === cells[0]!.fg && cell.bg === cells[0]!.bg)).toBeTrue();
	});
});
describe("Grapheme-aware text wrapping", () => {
	it("wraps long text with emojis at correct positions", () => {
		const b = make({ text: "✅".repeat(6) }).paint(10);
		bounded(b.rows, 10);
		expect(b.lines.slice(1).map(x => x.match(/✅/g)?.length)).toEqual([2, 2, 2]);
	});
	it("wraps CJK characters correctly (each is 2 columns wide)", () => {
		const b = make({ text: "日本語テスト" }).paint(16);
		bounded(b.rows, 16);
		expect(b.lines).toHaveLength(3);
		expect(b.lines[1]).toContain("日本語テス");
		expect(b.lines[2]).toContain("ト▏");
	});
	it("handles mixed ASCII and wide characters in wrapping", () => {
		const b = make({ text: "Test ✅ OK 日本" }).paint(15);
		expect(b.lines.slice(1, -1)).toHaveLength(1);
		bounded(b.rows, 15);
	});
	it("renders cursor correctly on wide characters", () => {
		const b = make({ text: "A✅B" }).paint();
		expect(b.lines[1]).toContain("A✅B▏");
		expect(b.rows[1]).not.toContain("\x1b[5m");
		bounded(b.rows, 20);
	});
	it("keeps the bordered editor inside `width` when the cursor lands past a wide trailing grapheme (#3431)", () => {
		for (const paddingX of [1, 2]) {
			const { paint } = make({ paddingX, text: "asd，" });
			for (let width = 2 * paddingX + 5; width <= 2 * paddingX + 11; width++) bounded(paint(width).rows, width);
		}
	});
	it("keeps the terminal-cursor editor compact by default", () => {
		const b = make({ text: "ast", caret: "terminal" }).paint();
		expect(b.lines).toEqual(["╭" + "─".repeat(18) + "╮", "╰─ ast            ─╯"]);
		expect(b.cursor).toEqual({ row: 1, col: 6 });
	});
	it("keeps terminal-local IME preedit from displacing the editor border (#5563)", () => {
		const { editor } = make({ text: "ast", caret: "terminal" });
		editor.setImeSafeCursor(true);
		const driver = new VtDriver({ columns: 20, rows: 6 });
		const surface = createSurface(() => ({ main: [], dock: [editor.node] }));
		surface.focus(editor.field);
		const backend = new TermBackend({ surface, driver, theme: corpusEnvironment("dark").theme });
		backend.start();
		try {
			backend.renderNow();
			const before = driver.vt.screen();
			const row = before.findIndex(s => s.includes("ast"));
			expect(row).toBeGreaterThan(0);
			expect(before.slice(row - 1, row + 2)).toEqual([
				"╭" + "─".repeat(18) + "╮",
				"│  ast",
				"╰" + "─".repeat(18) + "╯",
			]);
			driver.vt.term.write("\x1b[4hast，\x1b[4l");
			const after = driver.vt.screen();
			expect(after[row]).toBe("│  astast，");
			expect(after[row + 1]).toBe(before[row + 1]);
		} finally {
			backend.stop();
			surface.dispose();
			driver.vt.writer.stop();
		}
	});
	it("shows cursor at end before wrap and wraps on next char", () => {
		for (const paddingX of [0, 1]) {
			const { editor, paint, press } = make({ paddingX });
			editor.setText("a".repeat(20 - 2 * (paddingX + 1) - (paddingX === 0 ? 1 : 0)));
			const b = paint();
			expect(b.lines).toHaveLength(2);
			expect(b.lines[1]).toContain("▏");
			press("a");
			expect(paint().lines).toHaveLength(3);
		}
	});
	it("keeps a persistent prompt gutter visible after typing in borderless mode", () => {
		const b = make({ shape: "borderless", text: "hello" }).paint();
		expect(b.lines[0]).toStartWith("❯ hello");
		bounded(b.rows, 20);
	});
	it("pads wrapped borderless lines to the prompt gutter width", () => {
		const b = make({ shape: "borderless", text: "abcdefghij", caret: "terminal" }).paint(10);
		expect(b.lines).toEqual(["❯ abcdefgh", "  ij      "]);
	});
	it("keeps the prompt gutter visible on the first rendered row after scrolling", () => {
		const { editor, paint } = make({ shape: "borderless", text: "l0\nl1\nl2\nl3" });
		editor.setMaxLines(3);
		const b = paint(10);
		expect(b.lines).toHaveLength(3);
		expect(b.lines[0]).toStartWith("❯ l1");
		expect(b.lines.slice(1).every(x => x.startsWith("  "))).toBeTrue();
		bounded(b.rows, 10);
	});
	it("keeps the prompt gutter visible when scrolling starts on a wrapped continuation chunk", () => {
		const { editor, paint } = make({ shape: "borderless", text: "abcdefghijklmno\nz", caret: "terminal" });
		editor.setMaxLines(2);
		const b = paint(10);
		expect(b.lines).toEqual(["❯ ijklmno ", "  z       "]);
		bounded(b.rows, 10);
	});
	for (const gutter of [false, true])
		for (const caret of ["drawn", "terminal"] as const)
			it(`distinguishes end-of-line from on-character cursor at full width (${caret}, gutter=${gutter})`, () => {
				const shape = gutter ? "borderless" : plainShape();
				const { editor, paint } = make({ shape, text: "abc", caret });
				const width = gutter ? 5 : 3;
				const end = paint(width);
				editor.setCursor(2);
				const last = paint(width);
				expect(end.lines).toEqual([gutter ? "❯ abc" : "abc"]);
				expect(end.cursor?.col).toBe(width);
				expect(last.cursor?.col).toBe(width - 1);
				if (caret === "drawn") {
					expect(end.rows).not.toEqual(last.rows);
					expect(cellRow(end.rows[0]!)[width - 1]?.underline).toBe(1);
				}
				bounded(end.rows, width);
				bounded(last.rows, width);
			});
	it("keeps cursor-following movement stable when the prompt gutter consumes the full borderless width", () => {
		const { editor, paint, press } = make({ shape: "borderless", text: "a\nb\nc" });
		editor.setMaxLines(2);
		const b = paint(2);
		expect(b.lines).toEqual(["❯ ", " ▏"]);
		press("\x1b[A");
		expect(editor.cursor()).toBe(3);
		expect(paint(2).lines).toEqual(["❯▏", "  "]);
	});
	it("highlights the only visible prompt-gutter cell when the zero-content prompt gutter truncates to one visible cell", () => {
		const { paint } = make({ shape: "borderless", text: "abc" });
		const b = paint(1);
		expect(b.lines).toEqual(["❯"]);
		expect(cellRow(b.rows[0]!)[0]!.inverse).toBeTrue();
		bounded(b.rows, 1);
	});
	for (const [glyph, result] of [
		[undefined, "❯▏"],
		["\x1b[35m~\x1b[0m", "❯~"],
		["好", "❯▏"],
	] as const)
		it(`retains the prompt and a visible caret with zero content cells (${glyph ?? "default"})`, () => {
			const { editor, paint } = make({ shape: "borderless" });
			editor.setCaretGlyph(glyph);
			for (const text of ["", "abc"]) {
				editor.setText(text);
				const b = paint(2);
				expect(b.lines).toEqual([result]);
				bounded(b.rows, 2);
				if (glyph?.includes("~")) expect(b.rows[0]).toContain(glyph);
			}
		});
	it("does not overflow prompt-gutter wraps when a wide grapheme lands in a 1-column content area", () => {
		const b = make({ shape: "borderless", text: "好a", caret: "terminal" }).paint(3);
		expect(b.lines).toEqual(["❯  ", "  a"]);
		bounded(b.rows, 3);
	});
	it("clamps terminal-cursor rows when a wide grapheme lands in a 1-column prompt-gutter content area", () => {
		const b = make({ shape: "borderless", text: "好", caret: "terminal" }).paint(3);
		expect(b.lines).toEqual(["❯  "]);
		expect(b.cursor?.col).toBeLessThanOrEqual(3);
		bounded(b.rows, 3);
	});
	for (const text of ["a".repeat(20), "a".repeat(18) + "✅"])
		it(`keeps a full-row mic visible over ${text.at(0)} ending in ${text.slice(-2)}`, () => {
			const { editor, paint } = make({ shape: plainShape(), text });
			editor.setCaretGlyph("\x1b[35m~\x1b[0m");
			const b = paint();
			expect(b.rows[0]).toContain("\x1b[35m~\x1b[0m");
			expect(visibleWidth(b.rows[0]!)).toBe(20);
			expect(b.cursor).toBeUndefined();
		});
	for (const [text, expected] of [
		["a", "a"],
		["", "▏"],
		["好", "▏"],
	] as const)
		it(`keeps one narrow cell visible when a glyph cannot fit: '${text}'`, () => {
			const { editor, paint } = make({ shape: plainShape(), text });
			if (text !== "好") editor.setCaretGlyph("好");
			const b = paint(1);
			expect(b.lines).toEqual([expected]);
			bounded(b.rows, 1);
			if (text === "a") expect(cellRow(b.rows[0]!)[0]!.underline).toBe(1);
		});
	for (const ime of [false, true])
		it(`hands the hardware cursor to the microphone and back (IME=${ime})`, () => {
			const { editor, paint } = make({ text: "hi", caret: "terminal" });
			editor.setImeSafeCursor(ime);
			const original = paint();
			expect(original.cursor).toBeDefined();
			editor.setCaretGlyph("M");
			const b = paint();
			expect(b.lines.join("")).toContain("hiM");
			expect(b.cursor).toBeUndefined();
			editor.setCaretGlyph(undefined);
			expect(paint().rows).toEqual(original.rows);
			expect(paint().cursor).toEqual(original.cursor);
		});
	it("shows the microphone over the Vim Normal block", () => {
		const { editor, paint, press } = make({ vim: true });
		press("\x1b");
		editor.setCaretGlyph("M");
		expect(paint().lines.join("")).toContain("M");
	});
});

it("moves Up by the displayed row after returning to a cached terminal width", () => {
	const { editor, press } = make({ shape: "borderless", text: "abcdefghijklmnopqrstuvwxyz" });
	const driver = new VtDriver({ columns: 10, rows: 10 });
	const surface = createSurface(() => ({ main: [], dock: [editor.node] }));
	surface.focus(editor.field);
	const backend = new TermBackend({ surface, driver, theme: corpusEnvironment("dark").theme });
	backend.start();
	try {
		const original = driver.vt.screen();
		expect(original.some(line => line.includes("abcdefgh"))).toBeTrue();
		for (const width of [20, 10]) {
			driver.resize(width, 10);
			driver.vt.settle();
			backend.renderNow();
		}
		expect(driver.vt.screen()).toEqual(original);
		press("\x1b[A");
		expect(editor.cursor()).toBe(18);
	} finally {
		backend.stop();
		surface.dispose();
		driver.vt.writer.stop();
	}
});

describe("decorateText around the cursor seam", () => {
	for (const [name, text, cursor] of [
		["decorates a keyword glued to the trailing cursor marker", "ultrathink", 10],
		["decorates keywords on both sides of the cursor in terminal-cursor mode", "ultrathink ultrathink", 11],
		["preserves the marker as-is — never splits or duplicates it", "ultrathink", 10],
	] as const)
		it(name, () => {
			const { editor, paint } = make({ text, caret: cursor === 11 ? "terminal" : "drawn" });
			editor.setCursor(cursor);
			const bare = cellRow(paint(60).rows[1]!);
			editor.addDecorator(
				magicKeywordDecorator(
					() => [{ word: "ultrathink", hue: [20, 160] }],
					() => false,
				),
			);
			const b = paint(60);
			const cells = cellRow(b.rows[1]!);
			expect(b.cursor).toEqual({ row: 1, col: 3 + cursor });
			expect(b.lines[1]).toContain(text);
			for (let i = 0; i < text.length; i++) if (text[i] !== " ") expect(cells[i + 3]!.fg).not.toBe(bare[i + 3]!.fg);
			expect(b.lines.join("").split("▏").length - 1).toBe(cursor === 11 ? 0 : 1);
		});
});

describe("Word wrapping", () => {
	it("wraps at word boundaries instead of mid-word", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 40;

		editor.setText("Hello world this is a test of word wrapping functionality");
		const lines = paint(width).lines;

		// Check that all lines fit within width
		for (const line of lines) {
			const lineWidth = visibleWidth(line);
			expect(lineWidth).toBe(width);
		}

		// Extract text content (strip borders and control characters)
		const allText = lines
			.map(l => l)
			.join("")
			.replace(/[╭╮╰╯─│]/g, "")
			.replace(/\s+/g, " ")
			.trim();

		// Should contain the full text (with normalized whitespace)
		expect(allText).toBe("Hello world this is a test of word wrapping functionality");
	});

	it("breaks long words (URLs) at character level", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 30;

		editor.setText("Check https://example.com/very/long/path/that/exceeds/width here");
		const lines = paint(width).lines;

		// All lines should fit within width
		for (let i = 1; i < lines.length - 1; i++) {
			const lineWidth = visibleWidth(lines[i]!);
			expect(lineWidth).toBe(width);
		}
	});

	it("uses remaining width before breaking a long token", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 16; // 6 chars for borders, 10 for content
		editor.setText("word 一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十");
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		// The first visual line should not waste remaining width by leaving just "word".
		expect(contentLines[0]?.includes("word")).toBeTruthy();
		expect(contentLines[0]?.includes("一")).toBeTruthy();
	});
	it("uses remaining width before wrapping a short wide token (CJK)", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 16; // 6 chars for borders, 10 for content
		// This CJK token fits within maxWidth, but not within the remaining width after "word ".
		editor.setText("word 一二三四五");
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		// Should fill the first line with as much of the CJK token as fits.
		expect(contentLines[0]?.includes("word")).toBeTruthy();
		expect(contentLines[0]?.includes("一")).toBeTruthy();
		expect(contentLines[0]?.includes("二")).toBeTruthy();
		expect(contentLines.join("\n").includes("三")).toBeTruthy();
	});
	it("wraps a longer friendly Chinese sentence without wasting remaining width", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 16; // 6 chars for borders, 10 for content
		editor.setText(
			"word 愿世界各地的朋友都被善意连接，愿每个人都拥有幸福灿烂的人生；愿AI与人类相互成就、共同成长，携手创造更美好的明天与未来。",
		);
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		// First line should not be just the ASCII prefix.
		expect(contentLines[0]?.includes("word")).toBeTruthy();
		expect(contentLines[0]?.includes("愿")).toBeTruthy();
	});
	it("wraps Japanese kana/kanji without wasting remaining width", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 16; // 6 chars for borders, 10 for content
		const phrase = "天気がいいから、散歩しましょう！";
		editor.setText(`word ${phrase}${phrase}${phrase}`);
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		expect(contentLines[0]?.includes("word")).toBeTruthy();
		expect(contentLines[0]?.includes("天")).toBeTruthy();
	});
	it("uses remaining width when wrapping an emoji token", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 16; // 6 chars for borders, 10 for content
		editor.setText("word ✅✅✅✅✅ emoji-wrap-test with friends");
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		// Each ✅ is 2 columns wide; remaining width should fit two of them.
		expect(contentLines[0]?.includes("word ✅✅")).toBeTruthy();
		expect(contentLines.join("").includes("emoji-wrap-test")).toBeTruthy();
	});
	it("does not split narrow non-ASCII words (German)", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 14; // 6 chars for borders, 8 for content
		editor.setText("word über und danke fuer deine freundschaft");
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		// "über" should wrap as a whole word, not be split into the remaining width.
		expect(contentLines[0]?.includes("ü")).toBe(false);
		expect(contentLines[1]?.startsWith("über")).toBeTruthy();
	});
	it("does not split narrow non-ASCII words (Russian)", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 14; // 6 chars for borders, 8 for content
		editor.setText("word привет мой друг и спасибо за дружбу");
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		// "привет" should wrap as a whole word, not be split into the remaining width.
		expect(contentLines[0]?.includes("п")).toBe(false);
		expect(contentLines[1]?.includes("привет")).toBeTruthy();
	});
	it("uses remaining width for mixed wide and narrow graphemes in one token", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 16; // 6 chars for borders, 10 for content
		editor.setText("word 一a二b三c四d五e六f七g八h九");
		const contentLines = paint(width)
			.lines.slice(1)
			.map(line => line.slice(3, -3).trimEnd());
		expect(contentLines.length).toBeGreaterThanOrEqual(2);
		expect(contentLines[0]?.includes("word 一a二")).toBeTruthy();
		expect(contentLines[1]?.startsWith("b三")).toBeTruthy();
	});
	it("preserves multiple spaces within words on same line", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 50;

		editor.setText("Word1   Word2    Word3");
		const lines = paint(width).lines;

		const contentLine = lines[1]!.trim();
		// Multiple spaces should be preserved
		expect(contentLine.includes("Word1   Word2")).toBeTruthy();
	});

	it("handles empty string", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 40;

		editor.setText("");
		const lines = paint(width).lines;

		// Should have at least 2 lines (borders)
		expect(lines.length).toBeGreaterThanOrEqual(2);

		// All lines should fit within width
		for (const line of lines) {
			const lineWidth = visibleWidth(line);
			expect(lineWidth).toBe(width);
		}
	});

	it("handles single word that fits exactly", () => {
		const { editor, paint } = make({ caret: "terminal" });
		const width = 20;

		editor.setText("1234567890");
		const lines = paint(width).lines;

		// Check all lines fit within width
		for (const line of lines) {
			const lineWidth = visibleWidth(line);
			expect(lineWidth).toBe(width);
		}

		// Extract and verify content
		const allText = lines
			.map(l => l)
			.join("")
			.replace(/[╭╮╰╯─│]/g, "")
			.trim();
		expect(allText).toBe("1234567890");
	});
});
it("uses the displayed wrap width when the side panel shrinks back", () => {
	const { editor, press } = make({ shape: "borderless", text: "abcdefghijklmnopqrstuvwxyz" });
	const panel = make({ text: "x", shape: "borderless" }).editor.node;
	const fixed = signal(7);
	const driver = new VtDriver({ columns: 20, rows: 10 });
	const surface = createSurface(() => ({
		main: [],
		dock: [editor.node],
		sideDock: () => ({ node: panel, side: "right", width: { fixed: fixed(), min: 4 }, splitAt: 18, chatMinWidth: 5 }),
	}));
	surface.focus(editor.field);
	const backend = new TermBackend({ surface, driver, theme: corpusEnvironment("dark").theme });
	backend.start();
	try {
		const original = driver.vt.screen();
		expect(original.some(line => line.includes("abcdefgh"))).toBeTrue();
		fixed.set(11);
		backend.renderNow();
		expect(driver.vt.screen()).not.toEqual(original);
		fixed.set(7);
		backend.renderNow();
		expect(driver.vt.screen()).toEqual(original);
		press("\x1b[A");
		expect(editor.cursor()).toBe(18);
	} finally {
		backend.stop();
		surface.dispose();
		driver.vt.writer.stop();
	}
});
it("only paints a selected newline in a spare cell", () => {
	const { press, paint, editor } = make({ shape: "borderless", text: "abc\nd" });
	press("\x1b[1;2H");
	press("\x1b[1;2D");
	expect(editor.cursor()).toBe(3);
	bounded(paint(5).rows, 5);
	expect(cellRow(paint(6).rows[0]!)[5]?.inverse).toBeTrue();
});
