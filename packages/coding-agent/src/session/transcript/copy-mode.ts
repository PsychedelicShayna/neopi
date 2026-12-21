/**
 * Copy mode over a read-only transcript: the state machine behind the fullscreen copy-mode view.
 *
 * Vim motions as a browser takes them (Tridactyl's principle): what serves reading and copying a
 * transcript stays, editing does not exist, and the transcript adds its own moves — between
 * messages, prompts, tool calls and code blocks — plus text objects for a whole message or code
 * block. `y` yanks and returns to Normal mode without closing the view; `Enter` in Visual mode
 * yanks and closes; `q`/`Esc` in Normal mode close.
 *
 * Positions are UTF-16 offsets into plain (ANSI-free) lines, resting on grapheme starts; block
 * selection and the sticky column work in terminal cells so wide characters line up as drawn.
 */
import { compileVimPattern } from "@oh-my-pi/pi-tui/menu-search";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { getSegmenter, sliceByColumn } from "../../utils/text-width";
import {
	bracketObject,
	charClass,
	countGraphemes,
	findGrapheme,
	firstNonBlank,
	lastGraphemeStart,
	matchDelimiter,
	nextGraphemeStart,
	paragraphBoundary,
	paragraphObject,
	prevGraphemeStart,
	quoteObject,
	type TextObjectRange,
	type VimPosition,
	wordObject,
} from "../../ui/composer/vim";

const segmenter = getSegmenter();

export type CopyModeMode = "normal" | "visual" | "visual-line" | "visual-block";

/** What a transcript block is, for the message/prompt/tool jumps and the message text object. */
export type CopyBlockKind = "user" | "assistant" | "tool" | "other";

/** Lines `[start, end)` one transcript component drew. */
export interface CopyBlock {
	start: number;
	end: number;
	kind: CopyBlockKind;
}

export type CopyModeNoticeKey =
	| "yanked_lines"
	| "yanked_chars"
	| "search_wrapped_bottom"
	| "search_wrapped_top"
	| "pattern_not_found"
	| "pattern_error"
	| "no_target"
	| "mark_unset";

/** A one-keystroke status message; the view translates `key` under `overlays.copy_mode`. */
export interface CopyModeNotice {
	key: CopyModeNoticeKey;
	values?: Record<string, string | number>;
	tone: "info" | "warning";
}

/** What a key asks of the host: put `yank` on the clipboard, then close when `close` is set. */
export interface CopyModeResult {
	yank?: string;
	close?: boolean;
}

/** The `/`/`?` prompt being typed. */
export interface CopySearchPrompt {
	forward: boolean;
	text: string;
	error?: string;
}

/** Cell ranges `[start, end)` to paint on one line. */
export interface CopyLineDecorations {
	selection?: [number, number];
	matches: Array<[number, number]>;
	currentMatch?: [number, number];
	cursor?: [number, number];
}

interface Motion {
	to: VimPosition;
	inclusive: boolean;
	linewise: boolean;
	/** Records the position left behind for `''`. */
	jump?: boolean;
}

interface Fence {
	start: number;
	end: number;
}

type Pending = "" | "g" | "z" | "[" | "]" | "m" | "'" | "`" | "f" | "F" | "t" | "T" | "i" | "a";

/** Named keys Vim treats as motions it already has. */
const KEY_ALIASES: Readonly<Record<string, string>> = {
	left: "h",
	right: "l",
	up: "k",
	down: "j",
	backspace: "h",
	" ": "l",
	home: "0",
	end: "$",
	pageUp: "ctrl+b",
	pageDown: "ctrl+f",
	"ctrl+up": "ctrl+y",
	"ctrl+down": "ctrl+e",
};

const FENCE = /^\s*```/;
const KEYWORD = /[\p{L}\p{N}_]/u;

function isPrintableKey(key: string): boolean {
	return countGraphemes(key) === 1;
}

function before(a: VimPosition, b: VimPosition): boolean {
	return a.line < b.line || (a.line === b.line && a.col < b.col);
}

/** Smartcase over the menu search's Vim dialect: an uppercase letter makes the pattern case-sensitive. */
function compileSearch(pattern: string): { regex?: RegExp; error?: string } {
	if (pattern === "") return {};
	const smart = /\p{Lu}/u.test(pattern.replace(/\\./g, "")) && !pattern.includes("\\c") ? `\\C${pattern}` : pattern;
	const compiled = compileVimPattern(smart);
	if (!compiled.regex) return { error: compiled.error };
	return { regex: new RegExp(compiled.regex.source, `${compiled.regex.flags}g`) };
}

/** Width of the grapheme at `col`, at least one cell so an empty line still shows the cursor. */
function graphemeCells(text: string, col: number): number {
	const end = nextGraphemeStart(text, col);
	return Math.max(1, visibleWidth(text.slice(col, end)));
}

/** Strip the indent every non-empty row shares, keeping code's relative indentation. */
function dedent(rows: string[]): string[] {
	let indent = Number.POSITIVE_INFINITY;
	for (const row of rows) {
		if (row.trim() === "") continue;
		indent = Math.min(indent, row.length - row.trimStart().length);
	}
	if (!Number.isFinite(indent) || indent === 0) return rows;
	return rows.map(row => row.slice(Math.min(indent, row.length - row.trimStart().length)));
}

export class CopyModeState {
	#lines: readonly string[] = [""];
	#blocks: readonly CopyBlock[] = [];
	#fences: Fence[] = [];
	#height = 1;
	#top = 0;
	#cursor: VimPosition = { line: 0, col: 0 };
	#anchor: VimPosition | null = null;
	#mode: CopyModeMode = "normal";
	/** Sticky column in cells for `j`/`k`; `Infinity` after `$`. */
	#desiredCell: number | null = null;
	#count = "";
	#pending: Pending = "";
	#operator: "y" | null = null;
	#lastFind: { forward: boolean; till: boolean; target: string } | null = null;
	#marks = new Map<string, VimPosition>();
	#search: { regex: RegExp; forward: boolean } | undefined;
	#prompt:
		| (CopySearchPrompt & { regex?: RegExp; origin: { cursor: VimPosition; top: number; desired: number | null } })
		| undefined;
	/** Set by the last key, cleared by the next one. */
	notice: CopyModeNotice | undefined;

	constructor(lines: readonly string[], blocks: readonly CopyBlock[]) {
		this.setBuffer(lines, blocks);
		this.toBottom();
	}

	get mode(): CopyModeMode {
		return this.#mode;
	}

	get cursor(): VimPosition {
		return this.#cursor;
	}

	get top(): number {
		return this.#top;
	}

	get lineCount(): number {
		return this.#lines.length;
	}

	/** Cell column of the cursor, 0-based. */
	get cursorCell(): number {
		return this.#cellOf(this.#cursor);
	}

	get prompt(): CopySearchPrompt | undefined {
		const prompt = this.#prompt;
		return prompt ? { forward: prompt.forward, text: prompt.text, error: prompt.error } : undefined;
	}

	/** The half-typed command, echoed beside the mode (`"2y"`, `"]"`, `"yi"`). */
	get pendingText(): string {
		return `${this.#count}${this.#operator ?? ""}${this.#pending}`;
	}

	get pending(): boolean {
		return this.#count !== "" || this.#operator !== null || this.#pending !== "";
	}

	/**
	 * Replace the buffer, e.g. after older history loads above it (`shift` rows) or a resize
	 * rewraps it. Positions, marks and the scroll follow the shift and clamp to the new lines.
	 */
	setBuffer(lines: readonly string[], blocks: readonly CopyBlock[], shift = 0): void {
		this.#lines = lines.length > 0 ? lines : [""];
		this.#blocks = blocks;
		this.#fences = [];
		let open = -1;
		for (let line = 0; line < this.#lines.length; line++) {
			if (!FENCE.test(this.#lines[line]!)) continue;
			if (open < 0) open = line;
			else {
				this.#fences.push({ start: open, end: line });
				open = -1;
			}
		}
		const move = (pos: VimPosition): VimPosition => this.#clamp({ line: pos.line + shift, col: pos.col });
		this.#cursor = move(this.#cursor);
		if (this.#anchor) this.#anchor = move(this.#anchor);
		for (const [name, pos] of this.#marks) this.#marks.set(name, move(pos));
		if (this.#prompt) this.#prompt.origin = { ...this.#prompt.origin, cursor: move(this.#prompt.origin.cursor) };
		this.#top = this.#clampTop(this.#top + shift);
	}

	setViewportHeight(height: number): void {
		this.#height = Math.max(1, Math.trunc(height));
		this.#top = this.#clampTop(this.#top);
		this.#reveal(false);
	}

	/** Park on the last non-blank line, scrolled to the end, as the view opens. */
	toBottom(): void {
		let line = this.#lines.length - 1;
		while (line > 0 && this.#lines[line]!.trim() === "") line--;
		this.#cursor = { line, col: firstNonBlank(this.#lines[line]!) };
		this.#top = this.#clampTop(this.#lines.length);
		this.#reveal(false);
	}

	/** Scroll the view without moving the cursor more than it takes to keep it in view (wheel). */
	scrollLines(delta: number): void {
		this.#top = this.#clampTop(this.#top + delta);
		const line = Math.max(this.#top, Math.min(this.#cursor.line, this.#top + this.#height - 1));
		if (line !== this.#cursor.line) this.#moveToLineKeepingCell(line);
	}

	/** Put the cursor on the grapheme drawn at `cell` of `line` (a click). */
	moveToCell(line: number, cell: number): void {
		const target = Math.max(0, Math.min(line, this.#lines.length - 1));
		this.#cursor = { line: target, col: this.#colAtCell(this.#lines[target]!, cell) };
		this.#desiredCell = null;
		this.#reveal(false);
	}

	/** Cell ranges to paint on `line`: the selection, the search matches, and the cursor. */
	decorations(line: number): CopyLineDecorations {
		const text = this.#lines[line] ?? "";
		const decorations: CopyLineDecorations = { matches: [] };
		const selection = this.#selectionCells(line);
		if (selection) decorations.selection = selection;
		const regex = this.#prompt ? this.#prompt.regex : this.#search?.regex;
		if (regex) {
			for (const [start, end] of this.#matches(regex, line)) {
				const cells: [number, number] = [visibleWidth(text.slice(0, start)), visibleWidth(text.slice(0, end))];
				if (line === this.#cursor.line && start === this.#cursor.col) decorations.currentMatch = cells;
				else decorations.matches.push(cells);
			}
		}
		if (line === this.#cursor.line) {
			const start = this.#cellOf(this.#cursor);
			decorations.cursor = [start, start + graphemeCells(text, this.#cursor.col)];
		}
		return decorations;
	}

	/** Position of the current search match among all matches, for the status line. */
	searchProgress(): { index: number; total: number } | undefined {
		const regex = this.#prompt ? this.#prompt.regex : this.#search?.regex;
		if (!regex) return undefined;
		let total = 0;
		let index = 0;
		for (let line = 0; line < this.#lines.length; line++) {
			for (const [start] of this.#matches(regex, line)) {
				total++;
				if (!before({ line, col: start }, this.#cursor) && index === 0) index = total;
			}
		}
		return { index: index === 0 ? total : index, total };
	}

	/**
	 * Handle one key: a single printable grapheme (`"j"`, `"V"`, `" "`) or a canonical key name
	 * (`"escape"`, `"enter"`, `"ctrl+d"`, `"up"`).
	 */
	handleKey(key: string): CopyModeResult {
		this.notice = undefined;
		if (this.#prompt) return this.#promptKey(key);
		if (key === "ctrl+c") return { close: true };
		if (key === "escape") {
			if (this.pending) {
				this.#clearPending();
				return {};
			}
			if (this.#mode !== "normal") {
				this.#leaveVisual();
				return {};
			}
			return { close: true };
		}
		if (this.#pending !== "") return this.#pendingKey(key);
		if ((key >= "1" && key <= "9") || (key === "0" && this.#count !== "")) {
			if (this.#count.length < 5) this.#count += key;
			return {};
		}
		return this.#command(KEY_ALIASES[key] ?? key);
	}

	// ─── Commands ───────────────────────────────────────────────────────────────

	#command(key: string): CopyModeResult {
		if (key !== "j" && key !== "k" && !key.startsWith("ctrl+")) this.#desiredCell = null;
		switch (key) {
			case "q":
				if (this.pending) {
					this.#clearPending();
					return {};
				}
				return { close: true };
			case "g":
			case "z":
			case "[":
			case "]":
			case "m":
			case "'":
			case "`":
			case "f":
			case "F":
			case "t":
			case "T":
				this.#pending = key;
				return {};
			case "i":
			case "a":
				if (this.#operator !== null || this.#mode !== "normal") this.#pending = key;
				else this.#clearPending();
				return {};
			case "v":
				return this.#toggleVisual("visual");
			case "V":
				return this.#toggleVisual("visual-line");
			case "ctrl+v":
				return this.#toggleVisual("visual-block");
			case "o":
				if (this.#anchor && this.#mode !== "normal") [this.#anchor, this.#cursor] = [this.#cursor, this.#anchor];
				this.#clearPending();
				this.#reveal(false);
				return {};
			case "y":
				if (this.#mode !== "normal") return this.#yankSelection(false);
				if (this.#operator === "y") return this.#yankLines();
				this.#operator = "y";
				return {};
			case "Y":
				if (this.#mode !== "normal") {
					this.#mode = "visual-line";
					return this.#yankSelection(false);
				}
				return this.#yankLines();
			case "enter":
				if (this.#mode !== "normal") return this.#yankSelection(true);
				this.#clearPending();
				return {};
			case "/":
			case "?":
				this.#clearPending();
				this.#prompt = {
					forward: key === "/",
					text: "",
					origin: { cursor: this.#cursor, top: this.#top, desired: this.#desiredCell },
				};
				return {};
			case "n":
			case "N":
				return this.#searchAgain(key === "n");
			case "*":
			case "#":
				return this.#searchWord(key === "*");
			case "ctrl+d":
			case "ctrl+u":
			case "ctrl+f":
			case "ctrl+b":
			case "ctrl+e":
			case "ctrl+y":
				this.#scrollKey(key);
				return {};
			default: {
				const motion = this.#motion(key);
				if (motion) return this.#applyMotion(motion);
				this.#clearPending();
				return {};
			}
		}
	}

	#pendingKey(key: string): CopyModeResult {
		const pending = this.#pending;
		this.#pending = "";
		const printable = isPrintableKey(key);
		switch (pending) {
			case "g":
				if (key === "g") {
					const line = this.#count === "" ? 0 : this.#countValue() - 1;
					return this.#applyMotion(this.#lineMotion(line, true));
				}
				break;
			case "z":
				if (key === "z" || key === "t" || key === "b" || key === "." || key === "enter") {
					const h = this.#height;
					const line = this.#cursor.line;
					this.#top = this.#clampTop(
						key === "t" || key === "enter" ? line : key === "b" ? line - h + 1 : line - Math.floor(h / 2),
					);
					this.#count = "";
					return {};
				}
				break;
			case "[":
			case "]": {
				const motion = this.#blockJump(key, pending === "]");
				if (motion) return this.#applyMotion(motion);
				if (motion === null) this.notice = { key: "no_target", tone: "warning" };
				break;
			}
			case "m":
				if (/^[a-z]$/.test(key)) this.#marks.set(key, this.#cursor);
				this.#count = "";
				return {};
			case "'":
			case "`": {
				const name = key === "`" ? "'" : key;
				if (!/^[a-z']$/.test(name)) break;
				const mark = this.#marks.get(name);
				if (!mark) {
					this.notice = { key: "mark_unset", values: { mark: key }, tone: "warning" };
					break;
				}
				const line = this.#lineAt(mark.line);
				return this.#applyMotion(
					pending === "'"
						? { to: { line: mark.line, col: firstNonBlank(line) }, inclusive: false, linewise: true, jump: true }
						: { to: mark, inclusive: false, linewise: false, jump: true },
				);
			}
			case "f":
			case "F":
			case "t":
			case "T": {
				if (!printable) break;
				const spec = { forward: pending === "f" || pending === "t", till: pending === "t" || pending === "T" };
				this.#lastFind = { ...spec, target: key };
				const motion = this.#seek(key, spec, this.#countValue(), this.#cursor.col);
				if (motion) return this.#applyMotion(motion);
				break;
			}
			case "i":
			case "a":
				return this.#applyTextObject(key, pending === "a");
		}
		this.#clearPending();
		return {};
	}

	#toggleVisual(mode: CopyModeMode): CopyModeResult {
		if (this.#operator !== null) {
			this.#clearPending();
			return {};
		}
		this.#clearPending();
		if (this.#mode === mode) this.#leaveVisual();
		else {
			if (this.#mode === "normal") this.#anchor = this.#cursor;
			this.#mode = mode;
		}
		return {};
	}

	#leaveVisual(): void {
		this.#mode = "normal";
		this.#anchor = null;
	}

	#clearPending(): void {
		this.#count = "";
		this.#pending = "";
		this.#operator = null;
	}

	#countValue(): number {
		return this.#count === "" ? 1 : Math.max(1, Number.parseInt(this.#count, 10));
	}

	// ─── Motions ────────────────────────────────────────────────────────────────

	#motion(key: string): Motion | null {
		const count = this.#countValue();
		const cursor = this.#cursor;
		const text = this.#lineAt(cursor.line);
		const at = (col: number): VimPosition => ({ line: cursor.line, col });
		switch (key) {
			case "h": {
				let col = cursor.col;
				for (let n = 0; n < count; n++) col = prevGraphemeStart(text, col);
				return { to: at(col), inclusive: false, linewise: false };
			}
			case "l": {
				let col = cursor.col;
				for (let n = 0; n < count; n++) col = nextGraphemeStart(text, col);
				return {
					to: at(this.#operator ? col : Math.min(col, lastGraphemeStart(text))),
					inclusive: false,
					linewise: false,
				};
			}
			case "j":
			case "k": {
				const line = Math.max(0, Math.min(cursor.line + (key === "j" ? count : -count), this.#lines.length - 1));
				this.#desiredCell ??= this.#cellOf(cursor);
				return {
					to: { line, col: this.#colAtCell(this.#lineAt(line), this.#desiredCell) },
					inclusive: false,
					linewise: true,
				};
			}
			case "0":
				return { to: at(0), inclusive: false, linewise: false };
			case "^":
				return { to: at(firstNonBlank(text)), inclusive: false, linewise: false };
			case "$": {
				const line = Math.min(cursor.line + count - 1, this.#lines.length - 1);
				this.#desiredCell = Number.POSITIVE_INFINITY;
				return { to: { line, col: lastGraphemeStart(this.#lineAt(line)) }, inclusive: true, linewise: false };
			}
			case "w":
			case "W":
			case "e":
			case "E":
			case "b":
			case "B": {
				const big = key === "W" || key === "E" || key === "B";
				let pos = cursor;
				for (let n = 0; n < count; n++) {
					pos =
						key === "w" || key === "W"
							? this.#wordStart(pos, big)
							: key === "e" || key === "E"
								? this.#wordEnd(pos, big)
								: this.#wordBack(pos, big);
				}
				return { to: pos, inclusive: key === "e" || key === "E", linewise: false };
			}
			case "G":
				return this.#lineMotion(this.#count === "" ? this.#lines.length - 1 : count - 1, true);
			case "H":
			case "M":
			case "L": {
				const visible = Math.min(this.#height, this.#lines.length - this.#top);
				const line =
					key === "H"
						? this.#top + Math.min(count - 1, visible - 1)
						: key === "L"
							? this.#top + Math.max(0, visible - count)
							: this.#top + Math.floor((visible - 1) / 2);
				return this.#lineMotion(line, true);
			}
			case "%": {
				if (this.#count !== "") {
					if (count > 100) return null;
					return this.#lineMotion(Math.max(0, Math.floor((count * this.#lines.length + 99) / 100) - 1), true);
				}
				const to = matchDelimiter(this.#buffer());
				return to === null ? null : { to, inclusive: true, linewise: false, jump: true };
			}
			case "{":
			case "}": {
				let line = cursor.line;
				for (let n = 0; n < count; n++) {
					const next = paragraphBoundary(this.#lines, line, key === "}");
					if (next === line) break;
					line = next;
				}
				return { to: { line, col: 0 }, inclusive: false, linewise: false, jump: true };
			}
			case ";":
			case ",": {
				const last = this.#lastFind;
				if (!last) return null;
				const forward = key === ";" ? last.forward : !last.forward;
				// A till rests beside its target; repeating from there would find that same target.
				const from = last.till
					? forward
						? nextGraphemeStart(text, cursor.col)
						: prevGraphemeStart(text, cursor.col)
					: cursor.col;
				return this.#seek(last.target, { forward, till: last.till }, count, from);
			}
			default:
				return null;
		}
	}

	#lineMotion(line: number, jump: boolean): Motion {
		const target = Math.max(0, Math.min(line, this.#lines.length - 1));
		return { to: { line: target, col: firstNonBlank(this.#lineAt(target)) }, inclusive: false, linewise: true, jump };
	}

	#seek(target: string, spec: { forward: boolean; till: boolean }, count: number, from: number): Motion | null {
		const text = this.#lineAt(this.#cursor.line);
		const match = findGrapheme(text, from, target, spec.forward, count);
		if (match === null) return null;
		const land = spec.till ? (spec.forward ? prevGraphemeStart(text, match) : nextGraphemeStart(text, match)) : match;
		if (land === this.#cursor.col) return null;
		return { to: { line: this.#cursor.line, col: land }, inclusive: true, linewise: false };
	}

	/**
	 * `]]`/`[[` messages, `]u`/`[u` prompts, `]t`/`[t` tool calls, `]c`/`[c` code blocks. Returns
	 * `undefined` for an unknown second key, `null` when there is nothing in that direction.
	 */
	#blockJump(key: string, forward: boolean): Motion | null | undefined {
		const count = this.#countValue();
		let starts: number[];
		if (key === "c") starts = this.#fences.map(fence => Math.min(fence.start + 1, fence.end));
		else {
			const kinds: readonly CopyBlockKind[] | undefined = (forward ? key === "]" : key === "[")
				? ["user", "assistant"]
				: key === "u"
					? ["user"]
					: key === "t"
						? ["tool"]
						: undefined;
			if (!kinds) return undefined;
			starts = [];
			for (const block of this.#blocks) {
				if (!kinds.includes(block.kind)) continue;
				const first = this.#firstNonBlankLine(block.start, block.end);
				if (first !== undefined) starts.push(first);
			}
		}
		const line = this.#cursor.line;
		const candidates = forward
			? starts.filter(start => start > line)
			: starts.filter(start => start < line).reverse();
		const target = candidates[Math.min(count, candidates.length) - 1];
		if (target === undefined) return null;
		return {
			to: { line: target, col: firstNonBlank(this.#lineAt(target)) },
			inclusive: false,
			linewise: false,
			jump: true,
		};
	}

	#applyMotion(motion: Motion): CopyModeResult {
		const operator = this.#operator;
		this.#clearPending();
		if (operator === "y") return this.#yankMotion(motion);
		if (motion.jump) this.#marks.set("'", this.#cursor);
		this.#cursor = this.#clamp(motion.to);
		this.#reveal(motion.jump === true);
		return {};
	}

	#scrollKey(key: string): void {
		const explicit = this.#count === "" ? undefined : this.#countValue();
		this.#clearPending();
		const h = this.#height;
		const half = Math.max(1, Math.floor(h / 2));
		const page = Math.max(1, h - 2);
		let line = this.#cursor.line;
		switch (key) {
			case "ctrl+d":
				this.#top = this.#clampTop(this.#top + (explicit ?? half));
				line += explicit ?? half;
				break;
			case "ctrl+u":
				this.#top = this.#clampTop(this.#top - (explicit ?? half));
				line -= explicit ?? half;
				break;
			case "ctrl+f":
				this.#top = this.#clampTop(this.#top + page * (explicit ?? 1));
				line = Math.max(line, this.#top);
				break;
			case "ctrl+b":
				this.#top = this.#clampTop(this.#top - page * (explicit ?? 1));
				line = Math.min(line, this.#top + h - 1);
				break;
			case "ctrl+e":
				this.#top = this.#clampTop(this.#top + (explicit ?? 1));
				line = Math.max(line, this.#top);
				break;
			case "ctrl+y":
				this.#top = this.#clampTop(this.#top - (explicit ?? 1));
				line = Math.min(line, this.#top + h - 1);
				break;
		}
		this.#moveToLineKeepingCell(Math.max(0, Math.min(line, this.#lines.length - 1)));
		this.#reveal(false);
	}

	#moveToLineKeepingCell(line: number): void {
		this.#desiredCell ??= this.#cellOf(this.#cursor);
		this.#cursor = { line, col: this.#colAtCell(this.#lineAt(line), this.#desiredCell) };
	}

	// ─── Words ──────────────────────────────────────────────────────────────────

	/** Character class at `pos`: -1 for an empty line, which counts as a word of its own. */
	#classAt(pos: VimPosition, big: boolean): -1 | 0 | 1 | 2 {
		const text = this.#lineAt(pos.line);
		return text.length === 0 ? -1 : charClass(text.charAt(pos.col), big);
	}

	#next(pos: VimPosition): VimPosition | null {
		const text = this.#lineAt(pos.line);
		const col = nextGraphemeStart(text, pos.col);
		if (col < text.length) return { line: pos.line, col };
		return pos.line + 1 < this.#lines.length ? { line: pos.line + 1, col: 0 } : null;
	}

	#prev(pos: VimPosition): VimPosition | null {
		if (pos.col > 0) return { line: pos.line, col: prevGraphemeStart(this.#lineAt(pos.line), pos.col) };
		if (pos.line === 0) return null;
		return { line: pos.line - 1, col: lastGraphemeStart(this.#lineAt(pos.line - 1)) };
	}

	#wordStart(pos: VimPosition, big: boolean): VimPosition {
		let p = pos;
		const cls = this.#classAt(p, big);
		let n: VimPosition | null;
		if (cls > 0) while ((n = this.#next(p)) && n.line === p.line && this.#classAt(n, big) === cls) p = n;
		n = this.#next(p);
		if (!n) return p;
		p = n;
		while (this.#classAt(p, big) === 0) {
			n = this.#next(p);
			if (!n) return p;
			p = n;
		}
		return p;
	}

	#wordEnd(pos: VimPosition, big: boolean): VimPosition {
		let n = this.#next(pos);
		if (!n) return pos;
		let p = n;
		while (this.#classAt(p, big) <= 0) {
			n = this.#next(p);
			if (!n) return p;
			p = n;
		}
		const cls = this.#classAt(p, big);
		while ((n = this.#next(p)) && n.line === p.line && this.#classAt(n, big) === cls) p = n;
		return p;
	}

	#wordBack(pos: VimPosition, big: boolean): VimPosition {
		let n = this.#prev(pos);
		if (!n) return pos;
		let p = n;
		while (this.#classAt(p, big) === 0) {
			n = this.#prev(p);
			if (!n) return p;
			p = n;
		}
		const cls = this.#classAt(p, big);
		if (cls === -1) return p;
		while ((n = this.#prev(p)) && n.line === p.line && this.#classAt(n, big) === cls) p = n;
		return p;
	}

	// ─── Text objects ───────────────────────────────────────────────────────────

	#applyTextObject(key: string, around: boolean): CopyModeResult {
		const range = this.#textObject(key, around);
		const operator = this.#operator;
		this.#clearPending();
		if (!range) {
			this.notice = { key: "no_target", tone: "warning" };
			return {};
		}
		if (operator === "y") {
			this.#cursor = this.#clamp(range.from);
			return range.linewise
				? this.#yank(this.#linesText(range.from.line, range.to.line), range.to.line - range.from.line + 1)
				: this.#yank(this.#charText(range.from, range.to), range.to.line - range.from.line + 1);
		}
		// Visual: the object becomes the selection, its moving end on the object's last grapheme.
		this.#anchor = range.from;
		if (range.linewise) {
			this.#mode = "visual-line";
			this.#cursor = { line: range.to.line, col: 0 };
		} else {
			if (this.#mode !== "visual") this.#mode = "visual";
			let to = range.to;
			if (to.col > 0) to = { line: to.line, col: prevGraphemeStart(this.#lineAt(to.line), to.col) };
			else if (to.line > range.from.line)
				to = { line: to.line - 1, col: lastGraphemeStart(this.#lineAt(to.line - 1)) };
			else to = range.from;
			this.#cursor = this.#clamp(to);
		}
		this.#reveal(false);
		return {};
	}

	#textObject(key: string, around: boolean): TextObjectRange | null {
		const buf = this.#buffer();
		const line = this.#cursor.line;
		const text = this.#lineAt(line);
		const onLine = (range: [number, number] | null): TextObjectRange | null =>
			range === null ? null : { from: { line, col: range[0] }, to: { line, col: range[1] }, linewise: false };
		switch (key) {
			case "w":
			case "W":
				return onLine(wordObject(text, this.#cursor.col, around, key === "W", this.#countValue()));
			case '"':
			case "'":
			case "`":
				return onLine(quoteObject(text, this.#cursor.col, key, around));
			case "(":
			case ")":
			case "b":
				return bracketObject(buf, "(", ")", around);
			case "[":
			case "]":
				return bracketObject(buf, "[", "]", around);
			case "{":
			case "}":
			case "B":
				return bracketObject(buf, "{", "}", around);
			case "<":
			case ">":
				return bracketObject(buf, "<", ">", around);
			case "p":
				return paragraphObject(buf, around);
			case "m": {
				const block = this.#blocks.find(candidate => candidate.start <= line && line < candidate.end);
				if (!block) return null;
				let first = block.start;
				let last = block.end - 1;
				if (!around) {
					first = this.#firstNonBlankLine(block.start, block.end) ?? block.start;
					while (last > first && this.#lineAt(last).trim() === "") last--;
				}
				return this.#linesRange(first, last);
			}
			case "c": {
				const fence = this.#fences.find(candidate => candidate.start <= line && line <= candidate.end);
				if (!fence) return null;
				if (around) return this.#linesRange(fence.start, fence.end);
				return fence.end - fence.start < 2 ? null : this.#linesRange(fence.start + 1, fence.end - 1);
			}
			default:
				return null;
		}
	}

	#linesRange(first: number, last: number): TextObjectRange {
		return { from: { line: first, col: 0 }, to: { line: last, col: this.#lineAt(last).length }, linewise: true };
	}

	// ─── Yank ───────────────────────────────────────────────────────────────────

	#yankLines(): CopyModeResult {
		const first = this.#cursor.line;
		const last = Math.min(first + this.#countValue() - 1, this.#lines.length - 1);
		this.#clearPending();
		return this.#yank(this.#linesText(first, last), last - first + 1);
	}

	#yankMotion(motion: Motion): CopyModeResult {
		let from = this.#cursor;
		let to = motion.to;
		if (before(to, from)) [from, to] = [to, from];
		if (motion.linewise) {
			this.#cursor = this.#clamp({ line: from.line, col: this.#cursor.col });
			return this.#yank(this.#linesText(from.line, to.line), to.line - from.line + 1);
		}
		let end = motion.inclusive ? { line: to.line, col: nextGraphemeStart(this.#lineAt(to.line), to.col) } : to;
		// Vim: an exclusive motion ending at the start of a later line stops at the end of the one before.
		if (!motion.inclusive && end.col === 0 && end.line > from.line)
			end = { line: end.line - 1, col: this.#lineAt(end.line - 1).length };
		this.#cursor = this.#clamp(from);
		return this.#yank(this.#charText(from, end), end.line - from.line + 1);
	}

	#yankSelection(close: boolean): CopyModeResult {
		const anchor = this.#anchor ?? this.#cursor;
		let from = anchor;
		let to = this.#cursor;
		if (before(to, from)) [from, to] = [to, from];
		let text: string;
		const lines = to.line - from.line + 1;
		if (this.#mode === "visual-line") {
			text = this.#linesText(from.line, to.line);
			this.#cursor = this.#clamp({
				line: from.line,
				col: this.#cursor.line === from.line ? this.#cursor.col : anchor.col,
			});
		} else if (this.#mode === "visual-block") {
			const [left, right] = this.#blockCells();
			const rows: string[] = [];
			for (let line = from.line; line <= to.line; line++) {
				const row = this.#lineAt(line);
				rows.push(sliceByColumn(row, left, Math.min(right, visibleWidth(row)) - left).trimEnd());
			}
			text = rows.join("\n");
			this.#cursor = { line: from.line, col: this.#colAtCell(this.#lineAt(from.line), left) };
		} else {
			text = this.#charText(from, { line: to.line, col: nextGraphemeStart(this.#lineAt(to.line), to.col) });
			this.#cursor = from;
		}
		this.#clearPending();
		this.#leaveVisual();
		const result = this.#yank(text, lines);
		if (close) result.close = true;
		this.#reveal(false);
		return result;
	}

	#yank(text: string, lines: number): CopyModeResult {
		this.notice =
			lines > 1
				? { key: "yanked_lines", values: { count: lines }, tone: "info" }
				: { key: "yanked_chars", values: { count: countGraphemes(text) }, tone: "info" };
		return { yank: text };
	}

	/** Whole lines, dedented by the indent they share (the transcript gutter included). */
	#linesText(first: number, last: number): string {
		return dedent(this.#lines.slice(first, last + 1)).join("\n");
	}

	/** Text from `from` up to the exclusive `to`; continuation lines lose the indent they share. */
	#charText(from: VimPosition, to: VimPosition): string {
		if (from.line === to.line) return this.#lineAt(from.line).slice(from.col, to.col);
		const rows = [this.#lineAt(from.line).slice(from.col)];
		const rest = this.#lines.slice(from.line + 1, to.line + 1);
		const tail = dedent(rest);
		const lastCut = to.col - (rest.at(-1)!.length - tail.at(-1)!.length);
		for (let index = 0; index < tail.length - 1; index++) rows.push(tail[index]!);
		rows.push(tail.at(-1)!.slice(0, Math.max(0, lastCut)));
		return rows.join("\n");
	}

	// ─── Search ─────────────────────────────────────────────────────────────────

	#promptKey(key: string): CopyModeResult {
		const prompt = this.#prompt!;
		if (key === "escape" || key === "ctrl+c") {
			this.#restore(prompt.origin);
			this.#prompt = undefined;
			return {};
		}
		if (key === "enter") {
			this.#confirmSearch();
			return {};
		}
		if (key === "backspace") {
			if (prompt.text === "") {
				this.#restore(prompt.origin);
				this.#prompt = undefined;
				return {};
			}
			prompt.text = prompt.text.slice(0, prevGraphemeStart(prompt.text, prompt.text.length));
		} else if (key === "ctrl+u") prompt.text = "";
		else if (key === "ctrl+w") prompt.text = prompt.text.replace(/\S*\s*$/, "");
		else if (key === "space") prompt.text += " ";
		else if (isPrintableKey(key)) prompt.text += key;
		else return {};
		this.#incrementalSearch();
		return {};
	}

	/** Search as the pattern is typed, from where the prompt opened; no match leaves the view there. */
	#incrementalSearch(): void {
		const prompt = this.#prompt!;
		const compiled = compileSearch(prompt.text);
		prompt.regex = compiled.regex;
		prompt.error = compiled.error;
		this.#restore(prompt.origin);
		if (!compiled.regex) return;
		const hit = this.#find(compiled.regex, prompt.origin.cursor, prompt.forward);
		if (!hit) return;
		this.#cursor = hit.pos;
		this.#reveal(true);
	}

	#confirmSearch(): void {
		const prompt = this.#prompt!;
		this.#prompt = undefined;
		const origin = prompt.origin;
		if (prompt.text === "") {
			// An empty pattern repeats the last search in the prompt's direction, as in Vim.
			this.#restore(origin);
			if (this.#search) this.#search = { ...this.#search, forward: prompt.forward };
			this.#searchAgain(true);
			return;
		}
		const compiled = compileSearch(prompt.text);
		if (!compiled.regex) {
			this.#restore(origin);
			this.notice = { key: "pattern_error", values: { error: compiled.error ?? "" }, tone: "warning" };
			return;
		}
		this.#search = { regex: compiled.regex, forward: prompt.forward };
		this.#restore(origin);
		this.#jumpToMatch(compiled.regex, prompt.forward, 1, prompt.text);
	}

	#searchAgain(same: boolean): CopyModeResult {
		const count = this.#countValue();
		this.#clearPending();
		const search = this.#search;
		if (!search) {
			this.notice = { key: "no_target", tone: "warning" };
			return {};
		}
		this.#jumpToMatch(search.regex, same ? search.forward : !search.forward, count, search.regex.source);
		return {};
	}

	#searchWord(forward: boolean): CopyModeResult {
		const count = this.#countValue();
		this.#clearPending();
		const text = this.#lineAt(this.#cursor.line);
		let start = this.#cursor.col;
		while (start < text.length && !KEYWORD.test(text.charAt(start))) start++;
		if (start >= text.length) {
			this.notice = { key: "no_target", tone: "warning" };
			return {};
		}
		while (start > 0 && KEYWORD.test(text.charAt(start - 1))) start--;
		let end = start;
		while (end < text.length && KEYWORD.test(text.charAt(end))) end++;
		const word = text.slice(start, end);
		const flags = /\p{Lu}/u.test(word) ? "gu" : "giu";
		const literal = word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
		const regex = new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, flags);
		this.#search = { regex, forward };
		this.#cursor = { line: this.#cursor.line, col: start };
		this.#jumpToMatch(regex, forward, count, word);
		return {};
	}

	#jumpToMatch(regex: RegExp, forward: boolean, count: number, pattern: string): void {
		let pos = this.#cursor;
		let wrapped = false;
		for (let n = 0; n < count; n++) {
			const hit = this.#find(regex, pos, forward);
			if (!hit) {
				this.notice = { key: "pattern_not_found", values: { pattern }, tone: "warning" };
				return;
			}
			wrapped ||= hit.wrapped;
			pos = hit.pos;
		}
		this.#marks.set("'", this.#cursor);
		this.#cursor = pos;
		this.#desiredCell = null;
		if (wrapped) this.notice = { key: forward ? "search_wrapped_bottom" : "search_wrapped_top", tone: "warning" };
		this.#reveal(true);
	}

	/** Next match strictly after (or before) `from`, wrapping around the buffer once. */
	#find(regex: RegExp, from: VimPosition, forward: boolean): { pos: VimPosition; wrapped: boolean } | undefined {
		const total = this.#lines.length;
		for (let step = 0; step <= total; step++) {
			const line = forward ? (from.line + step) % total : (from.line - step + total) % total;
			const matches = this.#matches(regex, line);
			let col: number | undefined;
			if (step === 0) {
				col = forward ? matches.find(m => m[0] > from.col)?.[0] : matches.findLast(m => m[0] < from.col)?.[0];
			} else if (step === total) {
				col = forward ? matches.find(m => m[0] <= from.col)?.[0] : matches.findLast(m => m[0] >= from.col)?.[0];
			} else {
				col = forward ? matches[0]?.[0] : matches.at(-1)?.[0];
			}
			if (col !== undefined) {
				const wrapped = step === total || (forward ? line < from.line : line > from.line);
				return { pos: { line, col }, wrapped };
			}
		}
		return undefined;
	}

	#matches(regex: RegExp, line: number): Array<[number, number]> {
		const text = this.#lineAt(line);
		const found: Array<[number, number]> = [];
		regex.lastIndex = 0;
		for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
			if (match[0].length === 0) {
				regex.lastIndex++;
				continue;
			}
			found.push([match.index, match.index + match[0].length]);
		}
		return found;
	}

	#restore(origin: { cursor: VimPosition; top: number; desired: number | null }): void {
		this.#cursor = this.#clamp(origin.cursor);
		this.#top = this.#clampTop(origin.top);
		this.#desiredCell = origin.desired;
	}

	// ─── Geometry ───────────────────────────────────────────────────────────────

	#selectionCells(line: number): [number, number] | undefined {
		if (this.#mode === "normal" || !this.#anchor) return undefined;
		let from = this.#anchor;
		let to = this.#cursor;
		if (before(to, from)) [from, to] = [to, from];
		if (line < from.line || line > to.line) return undefined;
		const text = this.#lineAt(line);
		const width = visibleWidth(text);
		if (this.#mode === "visual-line") return [0, Math.max(1, width)];
		if (this.#mode === "visual-block") {
			const [left, right] = this.#blockCells();
			return [left, Math.max(left + 1, Math.min(right, Math.max(width, left + 1)))];
		}
		const start = line === from.line ? this.#cellOf(from) : 0;
		// A selection running onto the next line covers the newline too, drawn as one cell.
		const end = line === to.line ? this.#cellOf(to) + graphemeCells(text, to.col) : width + 1;
		return [start, Math.max(start + 1, end)];
	}

	/** Columns `[left, right)` of the block selection; `$` stretches it to every line's end. */
	#blockCells(): [number, number] {
		const anchor = this.#anchor ?? this.#cursor;
		const a = this.#cellOf(anchor);
		const c = this.#cellOf(this.#cursor);
		const left = Math.min(a, c);
		if (this.#desiredCell === Number.POSITIVE_INFINITY) return [left, Number.POSITIVE_INFINITY];
		const right = Math.max(
			a + graphemeCells(this.#lineAt(anchor.line), anchor.col),
			c + graphemeCells(this.#lineAt(this.#cursor.line), this.#cursor.col),
		);
		return [left, right];
	}

	#cellOf(pos: VimPosition): number {
		return visibleWidth(this.#lineAt(pos.line).slice(0, pos.col));
	}

	/** Start of the grapheme drawn at `cell`, or the last grapheme when the line is shorter. */
	#colAtCell(text: string, cell: number): number {
		let width = 0;
		for (const seg of segmenter.segment(text)) {
			width += visibleWidth(seg.segment);
			if (width > cell) return seg.index;
		}
		return lastGraphemeStart(text);
	}

	#firstNonBlankLine(start: number, end: number): number | undefined {
		for (let line = start; line < end; line++) if (this.#lineAt(line).trim() !== "") return line;
		return undefined;
	}

	#lineAt(line: number): string {
		return this.#lines[line] ?? "";
	}

	#buffer(): { lines: readonly string[]; cursorLine: number; cursorCol: number } {
		return { lines: this.#lines, cursorLine: this.#cursor.line, cursorCol: this.#cursor.col };
	}

	#clamp(pos: VimPosition): VimPosition {
		const line = Math.max(0, Math.min(pos.line, this.#lines.length - 1));
		return { line, col: Math.max(0, Math.min(pos.col, lastGraphemeStart(this.#lineAt(line)))) };
	}

	#clampTop(top: number): number {
		return Math.max(0, Math.min(top, this.#lines.length - this.#height));
	}

	/** Scroll the cursor into view; a jump that lands off screen centres it. */
	#reveal(jump: boolean): void {
		const line = this.#cursor.line;
		const h = this.#height;
		if (line >= this.#top && line < this.#top + h) return;
		if (jump) this.#top = this.#clampTop(line - Math.floor(h / 2));
		else if (line < this.#top) this.#top = this.#clampTop(line);
		else this.#top = this.#clampTop(line - h + 1);
	}
}
