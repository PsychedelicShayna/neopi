import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { beforeEach, describe, expect, afterEach, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { formatKeyHint } from "../../../../src/ui/keys/hints";
import { KeybindingsManager, getKeybindings, setKeybindings } from "../../../../src/config/keybindings/keybindings";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { mountLayer } from "../../../helpers/layer-terminal";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { sliceCells, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { UiEvent } from "@oh-my-pi/pi-tui";
import { AnnotationReview, annotationReviewSheet } from "../../../../src/ui/overlays/panels/annotation-review";
import {
	AnnotationReviewModel,
	type AnnotationReviewCallbacks,
	type AnnotationReviewInput,
} from "../../../../src/ui/overlays/panels/annotation-review-model";
import type {
	CodeReviewOverlayResult,
	ReviewDiffFile,
	TextReviewOverlayResult,
	TextReviewSource,
} from "../../../../src/extensibility/custom-commands/bundled/annotate/annotation-types";
const ENTER = "\r";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const DOWN = "\x1b[B";
const CANCEL = "\x1b";
const SHIFT_ENTER = "\x1b[13;2~";
const CTRL_U = "\x15";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const CTRL_E = "\x05";
const env = corpusEnvironment("dark");
const cleanup: Array<() => void> = [];
let previousKeybindings: KeybindingsManager;

function render(overlay: Review, width = 90): string {
	return overlay.render(width).map(stripVTControlCharacters).join("\n");
}

interface PhysicalSourceRows {
	cells: string[];
	capacity: number;
}

function diffSourceRows(overlay: Review, width: number, firstPrefix: string, nextPrefix: string): PhysicalSourceRows {
	const rows = overlay.render(width).map(stripVTControlCharacters);
	const first = rows.findIndex(row => row.includes(firstPrefix));
	const next = rows.findIndex((row, index) => index > first && row.includes(nextPrefix));
	expect(first).toBeGreaterThanOrEqual(0);
	expect(next).toBeGreaterThan(first);
	const sourceColumn = visibleWidth(rows[first]!.split(firstPrefix)[0]!) + visibleWidth(firstPrefix);
	// The source ends before the scroll indicator and the frame's right inset.
	const capacity = width - sourceColumn - 3;
	return {
		cells: rows.slice(first, next).map(row => sliceCells(row, sourceColumn, capacity, true).text),
		capacity,
	};
}

function textSourceRows(overlay: Review, width: number, endMarker: string): PhysicalSourceRows {
	const rows = overlay.render(width).map(stripVTControlCharacters);
	const next = rows.findIndex(row => row.includes(endMarker));
	expect(next).toBeGreaterThan(2);
	const sourceColumn = visibleWidth(rows[next]!.split(endMarker)[0]!);
	const capacity = width - sourceColumn - 3;
	return {
		cells: rows.slice(2, next).map(row => sliceCells(row, sourceColumn, capacity, true).text),
		capacity,
	};
}

function expectLiteralRows(actual: PhysicalSourceRows, expected: readonly string[]): void {
	expect(actual.cells).toEqual(expected.map(row => row + " ".repeat(actual.capacity - visibleWidth(row))));
}

function expectAsciiSource(actual: PhysicalSourceRows, source: string): void {
	const expected: string[] = [];
	for (let offset = 0; offset < source.length; offset += actual.capacity) {
		expected.push(source.slice(offset, offset + actual.capacity));
	}
	expectLiteralRows(actual, expected.length ? expected : [""]);
}

function mountReview(
	input: AnnotationReviewInput,
	callbacks: AnnotationReviewCallbacks,
	rows = 40,
	keybindings = getKeybindings(),
) {
	let columns = 90;
	const model = new AnnotationReviewModel(
		input,
		callbacks,
		{ theme: env.theme, size: () => ({ columns, rows }) },
		{ keybindings },
	);
	const layer = mountLayer(() => AnnotationReview({ model }), { rows, columns, focusKind: "col" });
	const root = layer.term.surface.layer()[0]!;
	cleanup.push(() => {
		layer.dispose();
		model.dispose();
	});
	return {
		model,
		handleInput: layer.handleInput,
		render(width: number) {
			columns = width;
			model.drawnAt(width);
			return layer.render(width);
		},
		emit: (event: UiEvent) => bubbleEvent([root], event),
	};
}
type Review = ReturnType<typeof mountReview>;
type DiffOverlayOptions = Omit<AnnotationReviewCallbacks, "onComplete"> & {
	onComplete?: (result: CodeReviewOverlayResult | undefined) => void;
	rows?: number;
};
function makeDiffOverlay(files: readonly ReviewDiffFile[], options: DiffOverlayOptions = {}) {
	const { onComplete = () => {}, rows = 40, ...callbacks } = options;
	return mountReview(
		{ kind: "diff", files, mode: "Reviewing changes" },
		{ ...callbacks, onComplete: result => onComplete(result as CodeReviewOverlayResult | undefined) },
		rows,
	);
}
function makeTextOverlay(
	source: TextReviewSource,
	onComplete: (result: TextReviewOverlayResult | undefined) => void = () => {},
	rows = 40,
) {
	return mountReview(
		{ kind: "text", source },
		{ onComplete: result => onComplete(result as TextReviewOverlayResult | undefined) },
		rows,
	);
}
function click(act: string): UiEvent {
	return { type: "action", key: "actions/" + act, act, mods: [] };
}

function diffFile(path: string, hunkHeader: string, rows: ReviewDiffFile["rows"]): ReviewDiffFile {
	return {
		path,
		oldPath: path,
		newPath: path,
		occurrence: 1,
		rawDiff: [`diff --git a/${path} b/${path}`, hunkHeader, ...rows.map(row => row.raw)].join("\n"),
		rows: [{ kind: "hunk", raw: hunkHeader, hunkHeader }, ...rows],
		linesAdded: rows.filter(row => row.kind === "added").length,
		linesRemoved: rows.filter(row => row.kind === "removed").length,
		isBinary: false,
	};
}

const ONE_LINE_HUNK = "@@ -1 +1 @@";
const oneLineFiles = [
	diffFile("src/value.ts", ONE_LINE_HUNK, [
		{ kind: "removed", raw: "-old", content: "old", oldLine: 1, hunkHeader: ONE_LINE_HUNK },
		{ kind: "added", raw: "+new", content: "new", newLine: 1, hunkHeader: ONE_LINE_HUNK },
	]),
];

describe("Annotation review", () => {
	beforeEach(() => {
		previousKeybindings = getKeybindings() as KeybindingsManager;
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.select.cancel": "escape",
				"app.editor.external": "ctrl+e",
			}),
		);
	});

	afterEach(() => {
		for (const dispose of cleanup.splice(0)) dispose();
		setKeybindings(previousKeybindings);
	});

	it("drops a pending gg prefix when native line selection changes context", () => {
		const text = Array.from({ length: 50 }, (_, index) => `line-${index}`).join("\n");
		const overlay = makeTextOverlay({ id: "source", kind: "message", text, label: "source" });
		overlay.handleInput("g");
		overlay.emit({ type: "select", key: "lines", item: "l20" });
		overlay.handleInput("g");
		overlay.handleInput("a");
		overlay.handleInput("picked");
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations()).toEqual([
			{ scope: "line", line: 21, quote: "line-20", note: "picked" },
		]);
	});

	it("shares bounded file motions and independent file-view scrolling with explicit pane contexts", () => {
		const rows = oneLineFiles[0]!.rows.slice(1);
		const files = Array.from({ length: 40 }, (_, index) => diffFile(`src/file-${index}.ts`, ONE_LINE_HUNK, rows));
		const completed: (CodeReviewOverlayResult | undefined)[] = [];
		const overlay = makeDiffOverlay(files, { rows: 20, onComplete: result => completed.push(result) });
		const rail = () =>
			render(overlay)
				.split("\n")
				.map(line => line.split("│")[1] ?? "")
				.join("\n");
		expect(rail()).toContain("file-0.ts");
		overlay.handleInput(CTRL_E);
		expect(rail()).not.toContain("file-0.ts");
		expect(overlay.model.reviewFilePath()).toBe("src/file-0.ts");
		overlay.handleInput("\x19");
		expect(rail()).toContain("file-0.ts");
		overlay.handleInput("\x04");
		expect(overlay.model.reviewFilePath()).not.toBe("src/file-0.ts");
		overlay.handleInput(CTRL_U);
		expect(overlay.model.reviewFilePath()).toBe("src/file-0.ts");
		overlay.handleInput(PAGE_DOWN);
		expect(overlay.model.reviewFilePath()).not.toBe("src/file-0.ts");
		overlay.handleInput(PAGE_UP);
		expect(overlay.model.reviewFilePath()).toBe("src/file-0.ts");
		overlay.handleInput("G");
		overlay.handleInput("j");
		expect(overlay.model.reviewFilePath()).toBe("src/file-39.ts");
		overlay.handleInput("g");
		expect(overlay.model.reviewFilePath()).toBe("src/file-39.ts");
		overlay.handleInput("g");
		expect(overlay.model.reviewFilePath()).toBe("src/file-0.ts");
		overlay.handleInput("\x0e"); // files -> diff
		overlay.handleInput("a");
		overlay.handleInput("line note");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations()[0]?.scope).toBe("line");
		overlay.handleInput("\x10"); // diff -> files
		overlay.handleInput(" ");
		overlay.handleInput("l"); // diff -> actions
		overlay.handleInput(" ");
		expect(completed).toEqual([]);
	});

	it("uses the exact injected keybinding manager instead of global context aliases", () => {
		const files = [diffFile("one.ts", ONE_LINE_HUNK, []), diffFile("two.ts", ONE_LINE_HUNK, [])];
		const overlay = mountReview(
			{ kind: "diff", files, mode: "review" },
			{ onComplete() {} },
			40,
			KeybindingsManager.inMemory({ "tui.select.down": "ctrl+n" }),
		);
		render(overlay);
		overlay.handleInput("\x0e");
		expect(overlay.model.reviewFilePath()).toBe("two.ts");
	});

	it("moves only the visual body on Ctrl-e/y and keeps annotation text literal", () => {
		const text = Array.from({ length: 200 }, (_, index) => `line-${String(index).padStart(3, "0")}`).join("\n");
		const completed: (TextReviewOverlayResult | undefined)[] = [];
		const overlay = makeTextOverlay(
			{ id: "source", kind: "message", text, label: "source" },
			result => completed.push(result),
			20,
		);
		expect(render(overlay)).toContain("line-000");
		overlay.handleInput(CTRL_E);
		expect(render(overlay)).not.toContain("line-000");
		overlay.handleInput("\x19");
		expect(render(overlay)).toContain("line-000");
		overlay.handleInput(CTRL_E);
		render(overlay);
		overlay.handleInput("a");
		const literal = "j/k h l gg G / note";
		for (const char of literal) overlay.handleInput(char);
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations()).toEqual([
			{ scope: "line", line: 1, note: literal, quote: "line-000" },
		]);
		overlay.handleInput("G");
		expect(render(overlay)).toContain("line-199");
		overlay.handleInput("g");
		expect(render(overlay)).toContain("line-199");
		overlay.handleInput("g");
		expect(render(overlay)).toContain("line-000");
		overlay.handleInput("\x04");
		expect(render(overlay)).not.toContain("line-000");
		overlay.handleInput(" ");
		overlay.handleInput("l");
		overlay.handleInput(" ");
		expect(completed).toEqual([]);
	});

	it("shares existing-note chooser bounds and Space edits without completing the review", () => {
		const completed: (TextReviewOverlayResult | undefined)[] = [];
		const overlay = makeTextOverlay(
			{ id: "source", kind: "message", text: "source", label: "source" },
			result => completed.push(result),
			20,
		);
		for (const note of ["first", "middle", "last"]) {
			overlay.handleInput("a");
			overlay.handleInput(note);
			overlay.handleInput(ENTER);
		}
		overlay.handleInput("e");
		render(overlay);
		overlay.handleInput("G");
		overlay.handleInput("j");
		overlay.handleInput(" ");
		overlay.handleInput(CTRL_U);
		overlay.handleInput("changed");
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations().map(annotation => annotation.note)).toEqual([
			"first",
			"middle",
			"changed",
		]);
		expect(completed).toEqual([]);
	});

	it("types printable submit, delete, cancel and external-editor bindings literally", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.input.submit": ["j", "enter"],
				"tui.editor.deleteCharBackward": "k",
				"tui.select.cancel": "g",
				"app.editor.external": "h",
			}),
		);
		const completed: (TextReviewOverlayResult | undefined)[] = [];
		let externalEdits = 0;
		const overlay = mountReview(
			{ kind: "text", source: { id: "source", kind: "message", text: "source", label: "source" } },
			{
				onComplete: result => completed.push(result as TextReviewOverlayResult | undefined),
				onExternalEditor: () => {
					externalEdits++;
				},
			},
		);
		overlay.handleInput("a");
		const literal = "j/k h l gg G / note";
		for (const char of literal) overlay.handleInput(char);
		overlay.handleInput("\x1b[107u");
		expect(overlay.model.getTextAnnotations()).toEqual([]);
		expect(externalEdits).toBe(0);
		expect(completed).toEqual([]);
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations().map(annotation => annotation.note)).toEqual([`${literal}k`]);
	});

	it("keeps annotation word typing in one undo unit", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.editor.undo": "ctrl+z" }));
		const overlay = makeTextOverlay({ id: "source", kind: "message", text: "source", label: "source" });
		overlay.handleInput("a");
		for (const char of "discard") overlay.handleInput(char);
		overlay.handleInput("\x1a");
		for (const char of "kept") overlay.handleInput(char);
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations().map(annotation => annotation.note)).toEqual(["kept"]);
	});

	it("forwards a pending character-jump target before printable submit bindings", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.submit": ["j", "enter"] }));
		const overlay = makeTextOverlay({ id: "source", kind: "message", text: "source", label: "source" });
		overlay.handleInput("a");
		for (const char of "alpha j omega") overlay.handleInput(char);
		overlay.handleInput("\x01"); // line start
		overlay.handleInput("\x1d"); // jump forward
		overlay.handleInput("\x1b[106u"); // jump target, not a submission or insertion
		overlay.handleInput("X");
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations().map(annotation => annotation.note)).toEqual(["alpha Xj omega"]);
	});

	describe("native sheet", () => {
		it("titles the sheet by the review and routes its footer buttons like the keys", () => {
			let result: CodeReviewOverlayResult | undefined;
			const overlay = makeDiffOverlay(oneLineFiles, { onComplete: value => (result = value) });
			expect(annotationReviewSheet(overlay.model)).toMatchObject({ role: "omp.overlay.codeReview", size: "full" });

			render(overlay);
			// Paste needs a note first; a draft blocks both actions.
			overlay.emit(click("paste"));
			expect(result).toBeUndefined();
			overlay.handleInput(TAB);
			overlay.handleInput("a");
			for (const glyph of "rename this") overlay.handleInput(glyph);
			overlay.emit(click("paste"));
			expect(result).toBeUndefined();
			overlay.handleInput(ENTER);

			overlay.emit(click("paste"));
			expect(result).toEqual({
				action: "paste",
				annotations: [expect.objectContaining({ scope: "line", note: "rename this" })],
			});
		});

		it("opens a line's note on double-click; closing keeps the unfinished note in the draft", () => {
			let completed = 0;
			const overlay = makeDiffOverlay(oneLineFiles, { onComplete: () => void completed++ });
			render(overlay);
			overlay.emit({ type: "activate", key: "split/pane/lines", item: "l1" });
			for (const glyph of "why") overlay.handleInput(glyph);
			overlay.emit(click("close"));
			expect(completed).toBe(1);
			expect(overlay.model.getAnnotations()).toEqual([]);
			expect(overlay.model.getDraft()).toMatchObject({ kind: "diff", editor: { scope: "line", text: "why" } });
		});

		it("annotates text as a full sheet with only the paste action", () => {
			let result: TextReviewOverlayResult | undefined;
			const overlay = makeTextOverlay({ id: "t", kind: "message", label: "Reply", text: "one\ntwo" }, value => {
				result = value;
			});
			expect(annotationReviewSheet(overlay.model)).toMatchObject({ role: "omp.overlay.annotateText", size: "full" });
			render(overlay);
			overlay.emit(click("review"));
			expect(result).toBeUndefined();
			overlay.handleInput("A");
			for (const glyph of "tighten") overlay.handleInput(glyph);
			overlay.handleInput(ENTER);
			overlay.emit(click("paste"));
			expect(result).toEqual({ action: "paste", annotations: [{ scope: "text", note: "tighten" }] });
		});
	});

	it("anchors a line note to the frozen source row and deletes it on an empty edit", () => {
		const hunkHeader = "@@ -12,2 +12,2 @@";
		const files = [
			diffFile("src/long.ts", hunkHeader, [
				{ kind: "context", raw: " context", content: "context", oldLine: 12, newLine: 12, hunkHeader },
				{ kind: "removed", raw: "-removed", content: "removed", oldLine: 13, hunkHeader },
				{ kind: "added", raw: "+added", content: "added", newLine: 13, hunkHeader },
			]),
		];
		const overlay = makeDiffOverlay(files);

		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput(DOWN);
		overlay.handleInput("a");
		overlay.handleInput("keep this exact row");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations()).toEqual([
			expect.objectContaining({
				scope: "line",
				path: "src/long.ts",
				oldLine: 13,
				rawLine: "-removed",
				note: "keep this exact row",
			}),
		]);
		const annotation = overlay.model.getAnnotations()[0];
		expect(annotation?.scope).toBe("line");
		if (annotation?.scope === "line") expect(annotation.newLine).toBeUndefined();

		overlay.handleInput("e");
		overlay.handleInput("\x15");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations()).toEqual([]);
	});

	it("preserves a saved note when editing is cancelled", () => {
		const overlay = makeDiffOverlay(oneLineFiles);
		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput("a");
		overlay.handleInput("saved");
		overlay.handleInput(ENTER);
		overlay.handleInput("e");
		overlay.handleInput("\x15");
		overlay.handleInput("discarded");
		overlay.handleInput(CANCEL);
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["saved"]);
	});

	it("undoes the latest change instead of dropping the newest note", () => {
		const overlay = makeDiffOverlay(oneLineFiles);
		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput("a");
		overlay.handleInput("first");
		overlay.handleInput(ENTER);
		overlay.handleInput(DOWN);
		overlay.handleInput("a");
		overlay.handleInput("second");
		overlay.handleInput(ENTER);
		overlay.handleInput("\x1b[A");
		overlay.handleInput("e");
		overlay.handleInput(CTRL_U);
		overlay.handleInput("edited");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["edited", "second"]);

		overlay.handleInput("u");
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["first", "second"]);

		overlay.handleInput("e");
		overlay.handleInput(CTRL_U);
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["second"]);
		overlay.handleInput("u");
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["first", "second"]);
	});

	it("preserves exact text quotes while annotating a selected line", () => {
		const source: TextReviewSource = {
			id: "reply",
			kind: "message",
			label: "Latest assistant reply",
			text: "first\r\n  exact source line  ",
		};
		const completed: Array<TextReviewOverlayResult | undefined> = [];
		const overlay = makeTextOverlay(source, result => completed.push(result));
		render(overlay);
		overlay.handleInput(DOWN);
		overlay.handleInput("a");
		overlay.handleInput("note");
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations()).toEqual([
			{ scope: "line", line: 2, quote: "  exact source line  ", note: "note" },
		]);
		overlay.handleInput(TAB);
		overlay.handleInput(ENTER);
		expect(completed).toEqual([{ action: "paste", annotations: overlay.model.getTextAnnotations() }]);
	});

	it("chooses duplicate line notes and deletes only the selected note", () => {
		const overlay = makeDiffOverlay(oneLineFiles);
		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput("a");
		overlay.handleInput("first");
		overlay.handleInput(ENTER);
		overlay.handleInput("a");
		overlay.handleInput("second");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["first", "second"]);

		overlay.handleInput("e");
		expect(render(overlay)).toContain("Edit annotation");
		overlay.handleInput(DOWN);
		overlay.handleInput(ENTER);
		overlay.handleInput(CTRL_U);
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations().map(annotation => annotation.note)).toEqual(["first"]);
	});
	it("keeps the selected annotation visible in a short chooser window", () => {
		const overlay = makeDiffOverlay(oneLineFiles, { rows: 12 });
		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput("a");
		overlay.handleInput("first");
		overlay.handleInput(ENTER);
		overlay.handleInput("a");
		overlay.handleInput("second");
		overlay.handleInput(ENTER);

		overlay.handleInput("e");
		const firstWindow = render(overlay).split("\n");
		expect(firstWindow.length).toBeLessThanOrEqual(12);
		expect(firstWindow.join("\n")).toContain("first");
		overlay.handleInput(DOWN);
		const secondWindow = render(overlay).split("\n");
		expect(secondWindow.length).toBeLessThanOrEqual(12);
		expect(secondWindow.join("\n")).toContain("second");
	});

	it("supports multiline notes and treats a blank new draft as a no-op", () => {
		const overlay = makeDiffOverlay(oneLineFiles);
		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput("a");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations()).toEqual([]);

		overlay.handleInput("a");
		overlay.handleInput("first");
		overlay.handleInput(SHIFT_ENTER);
		overlay.handleInput("second");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations()).toEqual([expect.objectContaining({ note: "first\nsecond" })]);
	});

	it("deletes a note on blank submit; Escape closes keeping the edit in progress, which a restore reopens", () => {
		const source: TextReviewSource = {
			id: "reply",
			kind: "message",
			label: "Reply",
			text: "first line\nsecond line",
		};
		const overlay = makeTextOverlay(source);
		render(overlay);
		overlay.handleInput("A");
		overlay.handleInput("whole note");
		overlay.handleInput(ENTER);
		overlay.handleInput("e");
		overlay.handleInput(CTRL_U);
		overlay.handleInput(ENTER);
		expect(overlay.model.getTextAnnotations()).toEqual([]);

		let closed: TextReviewOverlayResult | undefined | null = null;
		const first = makeTextOverlay(source, result => {
			closed = result;
		});
		first.handleInput("A");
		first.handleInput("whole note");
		first.handleInput(ENTER);
		first.handleInput("e");
		first.handleInput(CTRL_U);
		first.handleInput("rewritten");
		first.handleInput(CANCEL);
		expect(closed).toBeUndefined();
		const draft = first.model.getDraft();
		expect(draft).toMatchObject({
			annotations: [{ annotation: { note: "whole note" } }],
			editor: { text: "rewritten" },
		});

		const second = makeTextOverlay(source);
		// A note anchored past the source is dropped instead of restored onto nothing.
		const stale = { sourceIndex: 9, annotation: { scope: "line" as const, line: 10, quote: "", note: "stale" } };
		second.model.restoreDraft({ ...draft, annotations: [...draft.annotations, stale] } as typeof draft);
		expect(second.model.getDraft()).toEqual(draft);
		second.handleInput(ENTER);
		expect(second.model.getTextAnnotations()).toEqual([{ scope: "text", note: "rewritten" }]);
	});

	it("discards every note only on a second confirm, from the keys or the native button", () => {
		let closed = 0;
		const overlay = makeDiffOverlay(oneLineFiles, { onComplete: result => void (result === undefined && closed++) });
		overlay.handleInput("A");
		overlay.handleInput("note");
		overlay.handleInput(ENTER);
		overlay.emit(click("discard"));
		overlay.emit(click("review-missing"));
		overlay.emit(click("discard"));
		expect(closed).toBe(0);
		overlay.emit(click("discard"));
		expect(closed).toBe(1);
		expect(overlay.model.getDraft()).toEqual({ kind: "diff", annotations: [] });
	});

	it("starts code review on Paste, so a stray Enter never sends the LLM review", () => {
		let result: CodeReviewOverlayResult | undefined | null = null;
		const overlay = makeDiffOverlay(oneLineFiles, {
			onComplete: value => {
				result = value;
			},
		});
		render(overlay);
		overlay.handleInput(SHIFT_TAB);
		overlay.handleInput(ENTER);
		expect(result).toBeNull();
		overlay.handleInput(TAB);
		overlay.handleInput("A");
		overlay.handleInput("note");
		overlay.handleInput(ENTER);
		overlay.handleInput(SHIFT_TAB);
		overlay.handleInput(ENTER);
		expect(result).toMatchObject({ action: "paste" });
	});

	it("commits external-editor drafts", async () => {
		const observedDrafts: string[] = [];
		const overlay = mountReview(
			{ kind: "diff", files: oneLineFiles, mode: "PR #1" },
			{
				onAnnotationExternalEditor: (draft, commit) => {
					observedDrafts.push(draft);
					commit("external\neditor");
				},
				onComplete: () => {},
			},
		);

		render(overlay);
		overlay.handleInput(TAB);
		overlay.handleInput("a");
		overlay.handleInput("draft");
		overlay.handleInput(CTRL_E);
		await Bun.sleep(0);
		expect(observedDrafts).toEqual(["draft"]);
		expect(render(overlay)).toContain("external");
		overlay.handleInput(ENTER);
		expect(overlay.model.getAnnotations()).toEqual([expect.objectContaining({ note: "external\neditor" })]);
	});

	it.each([
		["ctrl+e", CTRL_E],
		["ctrl+g", "\x07"],
	] as const)("opens the source editor on %s ahead of menu motions and names that key", (key, input) => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "escape", "app.editor.external": key }));
		const opened: string[] = [];
		const overlay = mountReview(
			{ kind: "diff", files: oneLineFiles, mode: "PR #1" },
			{
				onExternalEditor: () => {
					opened.push("source");
				},
				onComplete: () => {},
			},
		);

		expect(render(overlay)).toContain(`${formatKeyHint(key)} editor`);
		overlay.handleInput(input);
		expect(opened).toEqual(["source"]);
		expect(overlay.model.reviewFilePath()).toBe("src/value.ts");
	});

	it("keeps a note chooser from opening the source editor", () => {
		const opened: string[] = [];
		const overlay = mountReview(
			{ kind: "text", source: { id: "reply", kind: "message", label: "Reply", text: "same line\nsame line" } },
			{
				onExternalEditor: () => {
					opened.push("source");
				},
				onComplete: () => {},
			},
		);

		render(overlay);
		overlay.handleInput("a");
		overlay.handleInput("first");
		overlay.handleInput(ENTER);
		overlay.handleInput("A");
		overlay.handleInput("whole");
		overlay.handleInput(ENTER);
		overlay.handleInput("e");
		overlay.handleInput(CTRL_E);
		expect(render(overlay)).toContain("choose");
		expect(opened).toEqual([]);
		expect(overlay.model.getTextAnnotations()).toHaveLength(2);
	});

	it("retargets a moved unique quote, drops a stale one, and pastes the edited text", () => {
		const completed: Array<TextReviewOverlayResult | undefined> = [];
		const overlay = makeTextOverlay(
			{ id: "prompt", kind: "prompt", label: "Text prompt", text: "alpha\nbeta\nalpha" },
			result => completed.push(result),
		);
		render(overlay);
		overlay.handleInput("a");
		overlay.handleInput("on alpha");
		overlay.handleInput(ENTER);
		overlay.handleInput(DOWN);
		overlay.handleInput("a");
		overlay.handleInput("on beta");
		overlay.handleInput(ENTER);
		expect(overlay.model.replaceTextSource("beta\nalpha\nalpha")).toBe(1);
		overlay.handleInput(TAB);
		overlay.handleInput(ENTER);
		expect(completed).toEqual([
			{
				action: "paste",
				annotations: [{ scope: "line", line: 1, quote: "beta", note: "on beta" }],
				editedText: "beta\nalpha\nalpha",
			},
		]);
	});

	it("does not resurrect a dropped line note when undoing after the source was replaced", () => {
		const overlay = makeTextOverlay({ id: "prompt", kind: "prompt", label: "Text prompt", text: "old" });
		render(overlay);
		overlay.handleInput("a");
		overlay.handleInput("on old");
		overlay.handleInput(ENTER);
		overlay.handleInput("A");
		overlay.handleInput("whole");
		overlay.handleInput(ENTER);
		expect(overlay.model.replaceTextSource("new")).toBe(1);
		overlay.handleInput("u");
		expect(overlay.model.getTextAnnotations()).toEqual([{ scope: "text", note: "whole" }]);
	});

	it("returns undefined on cancel without a review result", () => {
		const completed: Array<CodeReviewOverlayResult | undefined> = [];
		const overlay = makeDiffOverlay(oneLineFiles, {
			onComplete: result => completed.push(result),
		});
		overlay.handleInput(CANCEL);
		expect(completed).toEqual([undefined]);
	});
	it("selects the last and first rows of a diff that fits without scrolling", () => {
		for (const [toEnd, toStart] of [
			["G", "\x1b[H"],
			[PAGE_DOWN, PAGE_UP],
		]) {
			const overlay = makeDiffOverlay(oneLineFiles);
			render(overlay, 100);
			overlay.handleInput(TAB);
			overlay.handleInput(toEnd);
			render(overlay, 100);
			overlay.handleInput("a");
			overlay.handleInput("end");
			overlay.handleInput(ENTER);
			overlay.handleInput(toStart);
			render(overlay, 100);
			overlay.handleInput("a");
			overlay.handleInput("start");
			overlay.handleInput(ENTER);
			expect(overlay.model.getAnnotations()).toEqual([
				expect.objectContaining({ rawLine: "+new", note: "end" }),
				expect.objectContaining({ rawLine: "-old", note: "start" }),
			]);
		}
	});
	describe("diff row wrapping", () => {
		it("keeps forty indentation cells and a long identifier on the numbered row at 60 and 80 columns", () => {
			const content = " ".repeat(40) + "LONG_IDENTIFIER_".repeat(8);
			const overlay = makeDiffOverlay(
				[
					diffFile("src/indent.ts", ONE_LINE_HUNK, [
						{ kind: "added", raw: `+${content}`, content, newLine: 17, hunkHeader: ONE_LINE_HUNK },
						{ kind: "added", raw: "+END", content: "END", newLine: 18, hunkHeader: ONE_LINE_HUNK },
					]),
				],
				{ rows: 40 },
			);
			for (const width of [60, 80, 60]) {
				const physical = diffSourceRows(overlay, width, "+  17 ", "+  18 ");
				expectAsciiSource(physical, content);
				expect(physical.cells[0]).toStartWith(" ".repeat(40) + "LO");
			}
		});

		it("preserves expanded tabs and internal and trailing spaces in all diff row kinds", () => {
			const trailing = " ".repeat(20);
			const content = "\t\t" + " ".repeat(34) + "identifier".repeat(8) + "\t  tail" + trailing;
			const display = " ".repeat(40) + "identifier".repeat(8) + "     tail" + trailing;
			for (const kind of ["added", "removed", "context"] as const) {
				const marker = kind === "added" ? "+" : kind === "removed" ? "-" : " ";
				const overlay = makeDiffOverlay(
					[
						diffFile("src/spaces.ts", ONE_LINE_HUNK, [
							{ kind, raw: `${marker}${content}`, content, oldLine: 17, newLine: 17, hunkHeader: ONE_LINE_HUNK },
							{ kind: "added", raw: "+END", content: "END", newLine: 18, hunkHeader: ONE_LINE_HUNK },
						]),
					],
					{ rows: 40 },
				);
				expectAsciiSource(diffSourceRows(overlay, 60, `${marker}  17 `, "+  18 "), display);
			}
		});

		it("moves wide and ZWJ graphemes intact across cell boundaries without losing combining marks", () => {
			const probe = makeDiffOverlay(
				[
					diffFile("src/graphemes.ts", ONE_LINE_HUNK, [
						{ kind: "added", raw: "+probe", content: "probe", newLine: 17, hunkHeader: ONE_LINE_HUNK },
						{ kind: "added", raw: "+END", content: "END", newLine: 18, hunkHeader: ONE_LINE_HUNK },
					]),
				],
				{ rows: 40 },
			);
			const diffCapacity = diffSourceRows(probe, 60, "+  17 ", "+  18 ").capacity;
			const textProbe = makeTextOverlay(
				{ id: "probe", kind: "prompt", label: "Source", text: "probe\nTEXT_END" },
				undefined,
				40,
			);
			const textCapacity = textSourceRows(textProbe, 60, "TEXT_END").capacity;
			for (const mode of ["diff", "text"] as const) {
				const capacity = mode === "diff" ? diffCapacity : textCapacity;
				const first = "A".repeat(capacity - 1);
				const second = "界" + "e\u0301".repeat(capacity - 3);
				const last = "👩‍💻 Z";
				const content = first + second + last;
				const overlay =
					mode === "diff"
						? makeDiffOverlay(
								[
									diffFile("src/graphemes.ts", ONE_LINE_HUNK, [
										{ kind: "added", raw: `+${content}`, content, newLine: 17, hunkHeader: ONE_LINE_HUNK },
										{ kind: "added", raw: "+END", content: "END", newLine: 18, hunkHeader: ONE_LINE_HUNK },
									]),
								],
								{ rows: 40 },
							)
						: makeTextOverlay(
								{ id: "graphemes", kind: "prompt", label: "Source", text: `${content}\nTEXT_END` },
								undefined,
								40,
							);
				const actual =
					mode === "diff"
						? diffSourceRows(overlay, 60, "+  17 ", "+  18 ")
						: textSourceRows(overlay, 60, "TEXT_END");
				expectLiteralRows(actual, [first, second, last]);
			}
		});

		it("retains whitespace-only hard rows and exactly one row for an empty logical line", () => {
			const spaces = " ".repeat(100);
			const diff = makeDiffOverlay(
				[
					diffFile("src/blank.ts", ONE_LINE_HUNK, [
						{ kind: "added", raw: `+${spaces}`, content: spaces, newLine: 17, hunkHeader: ONE_LINE_HUNK },
						{ kind: "added", raw: "+", content: "", newLine: 18, hunkHeader: ONE_LINE_HUNK },
						{ kind: "added", raw: "+END", content: "END", newLine: 19, hunkHeader: ONE_LINE_HUNK },
					]),
				],
				{ rows: 40 },
			);
			expectAsciiSource(diffSourceRows(diff, 60, "+  17 ", "+  18 "), spaces);
			expectLiteralRows(diffSourceRows(diff, 60, "+  18 ", "+  19 "), [""]);
			const text = makeTextOverlay(
				{ id: "blank", kind: "prompt", label: "Source", text: `${spaces}\n\nTEXT_END` },
				undefined,
				40,
			);
			const actual = textSourceRows(text, 60, "TEXT_END");
			expectLiteralRows(actual, [spaces.slice(0, actual.capacity), spaces.slice(actual.capacity), ""]);
		});

		it("shows text-source whitespace literally while preserving the original quoted line", () => {
			const trailing = " ".repeat(60);
			const quote = "\t\t" + " ".repeat(34) + "longIdentifier".repeat(8) + "\t  tail" + trailing;
			const display = " ".repeat(40) + "longIdentifier".repeat(8) + "     tail" + trailing;
			const overlay = makeTextOverlay(
				{ id: "literal", kind: "prompt", label: "Source", text: `${quote}\nTEXT_END` },
				undefined,
				40,
			);
			for (const width of [60, 80]) expectAsciiSource(textSourceRows(overlay, width, "TEXT_END"), display);
			overlay.handleInput("a");
			overlay.handleInput("literal-note");
			overlay.handleInput(ENTER);
			expect(overlay.model.getTextAnnotations()).toEqual([{ scope: "line", line: 1, quote, note: "literal-note" }]);
		});

		it("anchors a note to its logical source row after a wrapped row and resize", () => {
			const firstContent = "\t" + " ".repeat(37) + "FIRST_IDENTIFIER_".repeat(8) + "界e\u0301👩‍💻";
			const targetContent = "\tconst target = TARGET_LOGICAL_ROW;  ";
			const overlay = makeDiffOverlay(
				[
					diffFile("src/anchor.ts", ONE_LINE_HUNK, [
						{
							kind: "added",
							raw: `+${firstContent}`,
							content: firstContent,
							newLine: 10,
							hunkHeader: ONE_LINE_HUNK,
						},
						{
							kind: "added",
							raw: `+${targetContent}`,
							content: targetContent,
							newLine: 11,
							hunkHeader: ONE_LINE_HUNK,
						},
					]),
				],
				{ rows: 40 },
			);
			render(overlay, 60);
			render(overlay, 80);
			render(overlay, 60);
			overlay.handleInput(DOWN);
			render(overlay, 60);
			overlay.handleInput("a");
			overlay.handleInput("logical-row-note");
			overlay.handleInput(ENTER);

			expect(overlay.model.getAnnotations()).toEqual([
				expect.objectContaining({
					scope: "line",
					newLine: 11,
					hunkHeader: ONE_LINE_HUNK,
					rawLine: `+${targetContent}`,
					note: "logical-row-note",
				}),
			]);
			const output = render(overlay, 60);
			expect(output.indexOf("logical-row-note")).toBeGreaterThan(output.indexOf("+  10 "));
			expect(output.indexOf("logical-row-note")).toBeLessThan(output.indexOf("+  11 "));
		});

		it("pages through one oversized wrapped source row and keeps its raw annotation anchor", () => {
			const rawLine = `+START_MARKER ${"segment ".repeat(100)}TAIL_MARKER`;
			const overlay = makeDiffOverlay(
				[
					diffFile("src/long.ts", ONE_LINE_HUNK, [
						{ kind: "added", raw: rawLine, content: rawLine.slice(1), newLine: 27, hunkHeader: ONE_LINE_HUNK },
					]),
				],
				{ rows: 15 },
			);
			render(overlay, 72);
			overlay.handleInput(TAB);
			expect(render(overlay, 72)).toContain("START_MARKER");
			expect(render(overlay, 72)).not.toContain("TAIL_MARKER");

			const pageUntilVisible = (key: string, marker: string) => {
				// Even a one-column viewport has at most one visual row per source character.
				for (let page = 0; page < rawLine.length; page++) {
					overlay.handleInput(key);
					const output = render(overlay, 72);
					// Repeated source text can paint identical pages at different offsets.
					if (output.includes(marker)) break;
				}
				expect(render(overlay, 72)).toContain(marker);
			};
			pageUntilVisible(PAGE_DOWN, "TAIL_MARKER");
			overlay.handleInput("g");
			overlay.handleInput("g");
			expect(render(overlay, 72)).toContain("START_MARKER");
			pageUntilVisible(PAGE_DOWN, "TAIL_MARKER");
			pageUntilVisible(PAGE_UP, "START_MARKER");
			overlay.handleInput("G");
			expect(render(overlay, 72)).toContain("TAIL_MARKER");

			overlay.handleInput("a");
			overlay.handleInput("note");
			overlay.handleInput(ENTER);
			expect(overlay.model.getAnnotations()).toEqual([
				expect.objectContaining({
					scope: "line",
					path: "src/long.ts",
					newLine: 27,
					rawLine,
					note: "note",
				}),
			]);
		});

		it("keeps the end-selected diff row anchored while the annotation editor shrinks the viewport", () => {
			const firstContent = `FIRST_WRAP_HEAD ${"segment ".repeat(100)}`;
			const lastRaw = "+FINAL_LOGICAL_ROW";
			const overlay = makeDiffOverlay(
				[
					diffFile("src/last.ts", ONE_LINE_HUNK, [
						{
							kind: "added",
							raw: `+${firstContent}`,
							content: firstContent,
							newLine: 1,
							hunkHeader: ONE_LINE_HUNK,
						},
						{
							kind: "added",
							raw: lastRaw,
							content: "FINAL_LOGICAL_ROW",
							newLine: 2,
							hunkHeader: ONE_LINE_HUNK,
						},
					]),
				],
				{ rows: 14 },
			);
			render(overlay, 72);
			overlay.handleInput(TAB);
			overlay.handleInput("G");
			expect(render(overlay, 72)).toContain("FINAL_LOGICAL_ROW");
			overlay.handleInput("a");
			render(overlay, 72);
			overlay.handleInput("anchor-check");
			overlay.handleInput(ENTER);
			expect(overlay.model.getAnnotations()).toEqual([
				expect.objectContaining({
					scope: "line",
					path: "src/last.ts",
					newLine: 2,
					rawLine: lastRaw,
					note: "anchor-check",
				}),
			]);
		});

		it("keeps the highlighted source row and annotation anchor aligned after viewport reflow", () => {
			const firstContent = `FIRST_ROW_MARKER ${"wrap ".repeat(16)}`;
			const firstRaw = `+${firstContent}`;
			const lastRaw = "+LAST_ROW_MARKER";
			const overlay = makeDiffOverlay(
				[
					diffFile("src/reflow.ts", ONE_LINE_HUNK, [
						{
							kind: "added",
							raw: firstRaw,
							content: firstContent,
							newLine: 1,
							hunkHeader: ONE_LINE_HUNK,
						},
						{
							kind: "added",
							raw: lastRaw,
							content: "LAST_ROW_MARKER",
							newLine: 2,
							hunkHeader: ONE_LINE_HUNK,
						},
					]),
				],
				{ rows: 14 },
			);
			render(overlay, 42);
			overlay.handleInput("G");
			render(overlay, 42);

			const wide = render(overlay, 180);
			const selectedRow = wide
				.split("\n")
				.find(
					line =>
						line.includes(env.theme().symbols.symbol("nav.cursor")) &&
						(line.includes("FIRST_ROW_MARKER") || line.includes("LAST_ROW_MARKER")),
				);
			expect(selectedRow).toBeDefined();
			const expectedRaw = selectedRow!.includes("FIRST_ROW_MARKER") ? firstRaw : lastRaw;
			overlay.handleInput("a");
			overlay.handleInput("resize-anchor");
			overlay.handleInput(ENTER);
			expect(overlay.model.getAnnotations()).toEqual([
				expect.objectContaining({ rawLine: expectedRaw, note: "resize-anchor" }),
			]);
		});
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
