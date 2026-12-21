import { describe, expect, it } from "bun:test";
import { type CopyBlock, CopyModeState } from "../../../src/session/transcript/copy-mode";

/** Feed a run of keys: single graphemes, or `<name>` for a named key (`<escape>`, `<ctrl+v>`). */
function press(state: CopyModeState, keys: string): { yanks: string[]; closed: boolean } {
	const yanks: string[] = [];
	let closed = false;
	for (const match of keys.matchAll(/<([^>]+)>|./gsu)) {
		const result = state.handleKey(match[1] ?? match[0]);
		if (result.yank !== undefined) yanks.push(result.yank);
		if (result.close) closed = true;
	}
	return { yanks, closed };
}

function at(state: CopyModeState, line: number, col: number): CopyModeState {
	state.moveToCell(line, col);
	return state;
}

const LINES = [
	"  alpha beta gamma",
	"  second line here",
	"",
	"  ```ts",
	"  const x = (a, b);",
	"  ```",
	"  last word",
];

const BLOCKS: CopyBlock[] = [
	{ start: 0, end: 3, kind: "user" },
	{ start: 3, end: 6, kind: "assistant" },
	{ start: 6, end: 7, kind: "tool" },
];

function make(lines = LINES, blocks = BLOCKS, height = 5): CopyModeState {
	const state = new CopyModeState(lines, blocks);
	state.setViewportHeight(height);
	return state;
}

describe("copy mode engine", () => {
	it("opens on the last non-blank line and closes with q or Escape", () => {
		const state = make([...LINES, "", ""]);
		expect(state.cursor).toEqual({ line: 6, col: 2 });
		expect(press(state, "q").closed).toBe(true);
		expect(press(make(), "<escape>").closed).toBe(true);
	});

	it("moves with counts and keeps the column across short lines", () => {
		const state = at(make(), 0, 14);
		press(state, "j");
		expect(state.cursor).toEqual({ line: 1, col: 14 });
		press(state, "j");
		expect(state.cursor).toEqual({ line: 2, col: 0 });
		press(state, "k");
		expect(state.cursor).toEqual({ line: 1, col: 14 });
		press(state, "gg3l");
		expect(state.cursor).toEqual({ line: 0, col: 5 });
		press(state, "2w");
		expect(state.cursor).toEqual({ line: 0, col: 13 });
		press(state, "w");
		expect(state.cursor).toEqual({ line: 1, col: 2 });
		press(state, "b");
		expect(state.cursor).toEqual({ line: 0, col: 13 });
		press(state, "$");
		expect(state.cursor).toEqual({ line: 0, col: 17 });
		press(state, "^");
		expect(state.cursor).toEqual({ line: 0, col: 2 });
		press(state, "G");
		expect(state.cursor.line).toBe(6);
		press(state, "2G");
		expect(state.cursor).toEqual({ line: 1, col: 2 });
	});

	it("finds on the line and repeats with ; and ,", () => {
		const state = at(make(), 0, 0);
		press(state, "fa");
		expect(state.cursor.col).toBe(2);
		press(state, ";");
		expect(state.cursor.col).toBe(6);
		press(state, ";");
		expect(state.cursor.col).toBe(11);
		press(state, ",");
		expect(state.cursor.col).toBe(6);
		press(state, "0tb");
		expect(state.cursor.col).toBe(7);
	});

	it("yanks linewise, charwise and blockwise without the shared indent", () => {
		expect(press(at(make(), 0, 4), "yj").yanks).toEqual(["alpha beta gamma\nsecond line here"]);
		expect(press(at(make(), 0, 2), "yiw").yanks).toEqual(["alpha"]);
		expect(press(at(make(), 0, 2), "ye").yanks).toEqual(["alpha"]);
		expect(press(at(make(), 0, 8), "vjy").yanks).toEqual(["beta gamma\nsecond "]);
		expect(press(at(make(), 0, 2), "<ctrl+v>jey").yanks).toEqual(["alpha\nsecond"]);
		expect(press(at(make(), 1, 4), "Vky").yanks).toEqual(["alpha beta gamma\nsecond line here"]);
		expect(press(at(make(), 0, 4), "2yy").yanks).toEqual(["alpha beta gamma\nsecond line here"]);
	});

	it("y stays open in Normal mode while Enter yanks and closes", () => {
		const state = at(make(), 0, 2);
		const yanked = press(state, "vey");
		expect(yanked).toEqual({ yanks: ["alpha"], closed: false });
		expect(state.mode).toBe("normal");
		expect(state.notice?.key).toBe("yanked_chars");
		const closing = press(state, "v$<enter>");
		expect(closing.closed).toBe(true);
		expect(closing.yanks).toEqual(["alpha beta gamma"]);
	});

	it("o swaps the selection ends", () => {
		const state = at(make(), 0, 8);
		press(state, "veo");
		expect(state.cursor).toEqual({ line: 0, col: 8 });
		expect(press(state, "hy").yanks).toEqual([" beta"]);
	});

	it("selects messages and code blocks as text objects", () => {
		expect(press(at(make(), 4, 4), "yim").yanks).toEqual(["```ts\nconst x = (a, b);\n```"]);
		expect(press(at(make(), 4, 4), "yic").yanks).toEqual(["const x = (a, b);"]);
		expect(press(at(make(), 4, 4), "yac").yanks).toEqual(["```ts\nconst x = (a, b);\n```"]);
		expect(press(at(make(), 4, 13), "yi(").yanks).toEqual(["a, b"]);
		const state = at(make(), 0, 4);
		press(state, "vim");
		expect(state.mode).toBe("visual-line");
		expect(press(state, "y").yanks).toEqual(["alpha beta gamma\nsecond line here"]);
	});

	it("jumps between messages, prompts, tool calls and code blocks", () => {
		const state = at(make(), 0, 0);
		press(state, "]]");
		expect(state.cursor.line).toBe(3);
		press(state, "]t");
		expect(state.cursor.line).toBe(6);
		press(state, "[u");
		expect(state.cursor.line).toBe(0);
		press(state, "]c");
		expect(state.cursor).toEqual({ line: 4, col: 2 });
		press(state, "[[");
		expect(state.cursor.line).toBe(3);
		press(state, "]u");
		expect(state.notice?.key).toBe("no_target");
		expect(state.cursor.line).toBe(3);
	});

	it("searches incrementally, restores on Escape, and wraps with n and N", () => {
		const state = at(make(), 0, 0);
		press(state, "/l");
		expect(state.prompt?.text).toBe("l");
		expect(state.cursor).toEqual({ line: 0, col: 3 });
		press(state, "a");
		expect(state.cursor).toEqual({ line: 6, col: 2 });
		expect(state.decorations(6).currentMatch).toEqual([2, 4]);
		press(state, "<escape>");
		expect(state.prompt).toBeUndefined();
		expect(state.cursor).toEqual({ line: 0, col: 0 });
		press(state, "/e<enter>");
		expect(state.cursor).toEqual({ line: 0, col: 9 });
		expect(state.searchProgress()).toEqual({ index: 1, total: 5 });
		press(state, "N");
		expect(state.cursor).toEqual({ line: 1, col: 17 });
		expect(state.notice?.key).toBe("search_wrapped_top");
		press(state, "n");
		expect(state.cursor).toEqual({ line: 0, col: 9 });
		expect(state.notice?.key).toBe("search_wrapped_bottom");
	});

	it("searches the word under the cursor with * and #", () => {
		const state = make(["  word other", "  words", "  word end"], []);
		at(state, 0, 3);
		press(state, "*");
		expect(state.cursor).toEqual({ line: 2, col: 2 });
		press(state, "#");
		expect(state.cursor).toEqual({ line: 0, col: 2 });
	});

	it("reports a bad pattern and leaves the cursor", () => {
		const state = at(make(), 1, 3);
		press(state, "/(<enter>");
		expect(state.notice?.key).toBe("pattern_error");
		expect(state.cursor).toEqual({ line: 1, col: 3 });
	});

	it("sets and jumps to marks", () => {
		const state = at(make(), 1, 5);
		press(state, "ma");
		press(state, "G");
		press(state, "`a");
		expect(state.cursor).toEqual({ line: 1, col: 5 });
		press(state, "''");
		expect(state.cursor.line).toBe(6);
		press(state, "'b");
		expect(state.notice?.key).toBe("mark_unset");
	});

	it("keeps wide characters in whole cells", () => {
		const state = make(["  漢字 text", "  abcdef"], []);
		at(state, 0, 4);
		expect(state.cursor).toEqual({ line: 0, col: 3 });
		expect(state.decorations(0).cursor).toEqual([4, 6]);
		press(state, "j");
		expect(state.cursor).toEqual({ line: 1, col: 4 });
		expect(press(at(state, 0, 2), "<ctrl+v>jllly").yanks).toEqual(["漢字\nabcd"]);
	});

	it("scrolls with the cursor kept in view", () => {
		const lines = Array.from({ length: 40 }, (_, index) => `  line ${index}`);
		const state = make(lines, [], 10);
		expect(state.top).toBe(30);
		press(state, "<ctrl+u>");
		expect(state.top).toBe(25);
		expect(state.cursor.line).toBe(34);
		press(state, "gg");
		expect(state.top).toBe(0);
		press(state, "<ctrl+f>");
		expect(state.top).toBe(8);
		expect(state.cursor.line).toBe(8);
		press(state, "zz");
		expect(state.top).toBe(3);
		state.scrollLines(-3);
		expect(state.top).toBe(0);
		expect(state.cursor.line).toBe(8);
	});

	it("keeps positions on their text when older rows load above", () => {
		const state = at(make(), 1, 4);
		press(state, "ma");
		state.setBuffer(["  older", "", ...LINES], [], 2);
		expect(state.cursor).toEqual({ line: 3, col: 4 });
		press(state, "gg`a");
		expect(state.cursor).toEqual({ line: 3, col: 4 });
	});

	it("Escape clears pending keys and selections before it closes", () => {
		const state = at(make(), 0, 2);
		press(state, "2y");
		expect(state.pendingText).toBe("2y");
		expect(press(state, "<escape>").closed).toBe(false);
		expect(state.pendingText).toBe("");
		press(state, "v");
		expect(press(state, "<escape>").closed).toBe(false);
		expect(state.mode).toBe("normal");
		expect(press(state, "<escape>").closed).toBe(true);
	});
});
