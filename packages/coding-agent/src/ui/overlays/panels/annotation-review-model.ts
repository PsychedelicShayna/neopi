/**
 * Annotating a review: notes on a diff (per line or per file, across the
 * changed files) or on a text (per line or on the whole text), kept with an
 * undo history, then handed back as the paste/review result.
 *
 * Regions: the file rail (diffs only, when it fits), the lines and the
 * actions (Continue with LLM review, Paste, Discard; Discard asks twice).
 * The note editor and the note chooser take the keys while open.
 *
 * The terminal face scrolls the lines in a box sized to the terminal; its
 * geometry at the terminal's size ({@link AnnotationReviewModel.reference})
 * is what paging and the cursor's scrolling act on.
 */
import type { Accessor, KeyEvent, TextEdit } from "@oh-my-pi/pi-tui";
import type { TspScrollBy } from "@oh-my-pi/pi-wire";
import { signal } from "@oh-my-pi/pi-tui";
import type { HighlightedLine } from "@oh-my-pi/pi-tui/text/highlight";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type {
	AnnotationOverlayDraft,
	CodeReviewAnnotation,
	CodeReviewOverlayResult,
	ReviewDiffFile,
	ReviewDiffRow,
	ReviewSourceRow,
	TextReviewAnnotation,
	TextReviewOverlayResult,
	TextReviewSource,
} from "../../../extensibility/custom-commands/bundled/annotate/annotation-types";
import { type AnnotationFrame, annotationFrame, canShowRail, viewportSource } from "./annotation-review-frame";
import { getKeybindings, type KeybindingsManager } from "../../../config/keybindings/keybindings";
import { splitTextLines } from "../../../modes/view-model/overlays/annotation-overlay";
import { UndoHistory } from "../../composer/vim-editor";
import { applyEdit } from "./common";
import { MenuKeyReader, menuScrollBy, type MenuNavAction } from "../../keys/menu-navigation";
import { highlightReviewDiff, highlightReviewText } from "./annotation-review-syntax";

export const CONTINUE_CODE_REVIEW_ACTION = "Continue with LLM review";
export const PASTE_CODE_REVIEW_ACTION = "Paste annotations into prompt";
/** Clears every note and closes; needs a second confirm. */
export const DISCARD_ANNOTATIONS_ACTION = "Discard notes and close";

/** What is under review. */
export type AnnotationReviewInput =
	| { readonly kind: "diff"; readonly files: readonly ReviewDiffFile[]; readonly mode: string }
	| { readonly kind: "text"; readonly source: TextReviewSource };

export interface AnnotationReviewCallbacks {
	onComplete(result: CodeReviewOverlayResult | TextReviewOverlayResult | undefined): void;
	onWarning?(message: string): void;
	/** Edit the note draft in the host's editor; `commit` puts the result back (null: unchanged). */
	onAnnotationExternalEditor?(draft: string, commit: (text: string | null) => void): void | Promise<void>;
	/** Open the source in the host's editor; the review stays open. */
	onExternalEditor?(): void | Promise<void>;
}

export interface AnnotationReviewOptions {
	readonly keybindings?: KeybindingsManager;
}

/** The terminal the review is drawn on. */
export interface AnnotationReviewTerminal {
	readonly theme: Accessor<Theme>;
	readonly size: Accessor<{ readonly columns: number; readonly rows: number }>;
}

export type ReviewFocus = "files" | "diff" | "actions";
export type NoteScope = "file" | "line" | "text";

export interface DiffNote {
	readonly fileIndex: number;
	readonly sourceIndex: number;
	readonly annotation: CodeReviewAnnotation;
}

export interface TextNote {
	readonly sourceIndex: number;
	readonly annotation: TextReviewAnnotation;
}

const MIN_BODY_ROWS = 3;
const FAST_ROWS = 5;

/** Whether a diff row is a source line (one a note can be on). */
export function isSourceRow(row: ReviewDiffRow): row is ReviewSourceRow {
	return row.kind === "context" || row.kind === "added" || row.kind === "removed";
}

/** `path`, or `path (n)` for a later occurrence of the same path. */
export function fileLabel(file: ReviewDiffFile): string {
	return file.occurrence > 1 ? `${file.path} (${file.occurrence})` : file.path;
}

export class AnnotationReviewModel {
	readonly rev = signal(0);
	readonly files: readonly ReviewDiffFile[];
	readonly mode: string;
	readonly actions: readonly string[];
	readonly #bindings: KeybindingsManager;
	readonly #keys: MenuKeyReader;
	readonly cancelKey: string;
	readonly externalEditorKey: string;
	readonly bodyScroll = signal<{ by: TspScrollBy; n: number } | undefined>(undefined);
	readonly fileScroll = signal<{ by: TspScrollBy; n: number } | undefined>(undefined);
	#fileTop: number | undefined;
	viewportDetached = false;
	textSource: TextReviewSource | undefined;
	textLines: string[] = [];
	focus: ReviewFocus = "files";
	fileIndex = 0;
	sourceIndex = 0;
	actionIndex = 0;
	annotating = false;
	scope: NoteScope = "line";
	editingIndex: number | undefined;
	chooser: { kind: "diff" | "text"; entries: number[]; selected: number } | undefined;
	draft = { text: "", cursor: 0 };
	#draftHistory = new UndoHistory();
	#wordEnd = -1;
	#jump?: "forward" | "backward";
	discardArmed = false;
	finished = false;
	notes: DiffNote[] = [];
	textNotes: TextNote[] = [];
	undoStack: { notes: DiffNote[]; textNotes: TextNote[] }[] = [];
	/** The lines' scroll offset (in the terminal's geometry). */
	offset = 0;
	/** The last move scrolled the view (paging); the cursor follows the view rather than the reverse. */
	viewportDriven = false;
	viewportTowardEnd = false;
	#textEdited = false;
	#sourceSyntaxKey: readonly string[] | ReviewDiffFile | undefined;
	#sourceSyntaxRows: readonly (HighlightedLine | undefined)[] | undefined;
	#external = false;
	#rev = 0;
	/** Moves since the last draw: the view follows the cursor (or the cursor the view) once drawn. */
	#unsettled = false;

	constructor(
		input: AnnotationReviewInput,
		readonly callbacks: AnnotationReviewCallbacks,
		readonly terminal: AnnotationReviewTerminal,
		options: AnnotationReviewOptions = {},
	) {
		this.#bindings = options.keybindings ?? getKeybindings();
		this.#keys = new MenuKeyReader(this.#bindings);
		this.cancelKey = this.#bindings.keysFor("tui.select.cancel")[0] ?? "";
		this.externalEditorKey = this.#bindings.keysFor("app.editor.external")[0] ?? "";
		if (input.kind === "text") {
			this.files = [];
			this.mode = "Annotating text";
			this.actions = [PASTE_CODE_REVIEW_ACTION, DISCARD_ANNOTATIONS_ACTION];
			this.textSource = { ...input.source };
			this.textLines = splitTextLines(input.source.text);
			this.focus = "diff";
		} else {
			this.files = input.files;
			this.mode = input.mode;
			this.actions = [CONTINUE_CODE_REVIEW_ACTION, PASTE_CODE_REVIEW_ACTION, DISCARD_ANNOTATIONS_ACTION];
			// Start on Paste: a stray Enter must not start the LLM review.
			this.actionIndex = 1;
		}
	}

	touch(): void {
		this.#unsettled = true;
		this.rev.set(++this.#rev);
	}

	// ─── Geometry ───────────────────────────────────────────────────────────

	/** The terminal face at `width` (as tall as the terminal). */
	frame(width: number, theme: Theme): AnnotationFrame {
		this.#settle();
		return annotationFrame(this, width, this.terminal.size().rows, theme);
	}

	/** The face at the terminal's size, as the last draw left it. */
	reference(): AnnotationFrame {
		const size = this.terminal.size();
		return annotationFrame(this, size.columns, size.rows, this.terminal.theme());
	}

	/** Rows the native lines list shows (the page natively). */
	nativeBodyRows(): number {
		return Math.max(MIN_BODY_ROWS, this.terminal.size().rows - (this.actions.length + 8));
	}

	/** After moves, as a draw does: the view scrolls to the cursor, or (after paging) the cursor follows the view. */
	#settle(): void {
		if (!this.#unsettled) return;
		this.#unsettled = false;
		const frame = this.reference();
		this.offset = frame.offset;
		if (this.viewportDriven) {
			if (!this.annotating && !this.chooser) this.sourceIndex = this.#viewportSource(frame, frame.bodyRows);
		} else if (!this.viewportDetached) {
			const row = frame.rowBySource[this.sourceIndex];
			if (row !== undefined) {
				if (row < this.offset) this.offset = row;
				else if (row >= this.offset + frame.bodyRows) this.offset = row - frame.bodyRows + 1;
			}
		}
	}

	/** The source line the view rests on: its top line, or its last after paging to the end. */
	#viewportSource(frame: AnnotationFrame, rows: number): number {
		if (frame.rowBySource.length === 0) return this.sourceIndex;
		const top = Math.max(0, Math.min(this.offset, frame.maxOffset));
		return viewportSource(frame.rowBySource, top, rows, this.viewportTowardEnd, frame.maxOffset);
	}

	/** Whether the file rail is shown (diffs, wide enough). */
	railShown(): boolean {
		return !this.textSource && canShowRail(this.terminal.size().columns);
	}

	/** A face drawn `width` wide: without room for the rail, the files cannot have focus. */
	drawnAt(width: number): void {
		if ((this.textSource || !canShowRail(width)) && this.focus === "files") this.focus = "diff";
	}

	// ─── Draft API ──────────────────────────────────────────────────────────

	/** Notes, the open note and any source edit, as {@link restoreDraft} replays them. */
	getDraft(): AnnotationOverlayDraft {
		const editing = this.editingIndex === undefined ? {} : { editingAnnotationIndex: this.editingIndex };
		const text = this.draft.text;
		if (this.textSource) {
			const scope = this.scope === "text" ? "text" : "line";
			return {
				kind: "text",
				annotations: this.textNotes.map(entry => ({ ...entry, annotation: { ...entry.annotation } })),
				...(this.#textEdited ? { editedText: this.textSource.text } : {}),
				...(this.annotating
					? { editor: { sourceIndex: scope === "text" ? -1 : this.sourceIndex, scope, ...editing, text } }
					: {}),
			};
		}
		const scope = this.scope === "file" ? "file" : "line";
		return {
			kind: "diff",
			annotations: this.notes.map(entry => ({ ...entry, annotation: { ...entry.annotation } })),
			...(this.annotating
				? { editor: { fileIndex: this.fileIndex, sourceIndex: this.sourceIndex, scope, ...editing, text } }
				: {}),
		};
	}

	/** Replay a draft of this same source; anything anchored outside it is dropped. */
	restoreDraft(draft: AnnotationOverlayDraft): void {
		const rows = (fileIndex: number) =>
			this.textSource ? this.textLines.length : (this.files[fileIndex]?.rows.filter(isSourceRow).length ?? -1);
		const fits = (fileIndex: number, sourceIndex: number, whole: boolean) =>
			rows(fileIndex) >= 0 && (whole ? sourceIndex === -1 : sourceIndex >= 0 && sourceIndex < rows(fileIndex));
		if (draft.kind === "text" && this.textSource) {
			if (draft.editedText !== undefined) this.replaceTextSource(draft.editedText);
			this.textNotes = draft.annotations.filter(entry =>
				fits(0, entry.sourceIndex, entry.annotation.scope === "text"),
			);
		} else if (draft.kind === "diff" && !this.textSource) {
			this.notes = draft.annotations.filter(entry =>
				fits(entry.fileIndex, entry.sourceIndex, entry.annotation.scope === "file"),
			);
		} else return;
		const editor = draft.editor;
		const fileIndex = editor && "fileIndex" in editor ? editor.fileIndex : 0;
		if (editor && fits(fileIndex, editor.sourceIndex, editor.scope === "text" || editor.scope === "file")) {
			this.fileIndex = fileIndex;
			if (editor.sourceIndex >= 0) this.sourceIndex = editor.sourceIndex;
			this.scope = editor.scope;
			const count = this.textSource ? this.textNotes.length : this.notes.length;
			this.editingIndex =
				(editor.editingAnnotationIndex ?? count) < count ? editor.editingAnnotationIndex : undefined;
			this.#startDraft(editor.text);
		}
		this.touch();
	}

	getAnnotations(): CodeReviewAnnotation[] {
		return this.notes.map(entry => ({ ...entry.annotation }));
	}

	getTextAnnotations(): TextReviewAnnotation[] {
		return this.textNotes.map(entry => ({ ...entry.annotation }));
	}

	/** Path of the diff file under the cursor (code reviews). */
	reviewFilePath(): string | undefined {
		const file = this.files[this.fileIndex];
		return file ? (file.newPath ?? file.oldPath ?? file.path) : undefined;
	}

	textSourceText(): string | undefined {
		return this.textSource?.text;
	}

	/**
	 * Replace the text under review: a line note stays when its quote is
	 * still on its line, moves when the quote is now on exactly one line, and
	 * is dropped otherwise. Returns how many were dropped.
	 */
	replaceTextSource(text: string): number {
		if (!this.textSource) return 0;
		this.textSource = { ...this.textSource, text };
		this.#textEdited = true;
		this.textLines = splitTextLines(text);
		this.viewportDetached = false;
		this.viewportDriven = false;
		this.sourceIndex = Math.min(this.sourceIndex, Math.max(0, this.textLines.length - 1));
		let dropped = 0;
		const kept: TextNote[] = [];
		for (const entry of this.textNotes) {
			if (entry.annotation.scope !== "line") {
				kept.push(entry);
				continue;
			}
			const quote = entry.annotation.quote;
			if (this.textLines[entry.sourceIndex] === quote) {
				kept.push(entry);
				continue;
			}
			const matches = this.textLines.flatMap((line, index) => (line === quote ? [index] : []));
			if (matches.length === 1) {
				kept.push({ sourceIndex: matches[0]!, annotation: { ...entry.annotation, line: matches[0]! + 1 } });
				continue;
			}
			dropped++;
		}
		this.textNotes = kept;
		// Older snapshots anchor notes to the old text.
		this.undoStack = [];
		this.touch();
		return dropped;
	}

	dispose(): void {
		this.finished = true;
	}

	// ─── Queries ────────────────────────────────────────────────────────────

	currentFile(): ReviewDiffFile | undefined {
		return this.files[this.fileIndex];
	}

	currentSourceRows(): ReviewSourceRow[] {
		return this.currentFile()?.rows.filter(isSourceRow) ?? [];
	}

	/** Syntax spans for the current snapshot, independent of width, theme and note edits. */
	sourceSyntax(): readonly (HighlightedLine | undefined)[] | undefined {
		const source = this.textSource;
		const file = this.currentFile();
		const key = source ? this.textLines : file;
		if (this.#sourceSyntaxKey !== key) {
			this.#sourceSyntaxKey = key;
			this.#sourceSyntaxRows = source
				? highlightReviewText(source, this.textLines)
				: file && highlightReviewDiff(file);
		}
		return this.#sourceSyntaxRows;
	}

	#rowCount(): number {
		return this.textSource ? this.textLines.length : this.currentSourceRows().length;
	}

	noteCount(fileIndex: number): number {
		return this.notes.filter(entry => entry.fileIndex === fileIndex).length;
	}

	hasNotes(): boolean {
		return this.textSource ? this.textNotes.length > 0 : this.notes.length > 0;
	}

	actionDisabled(index: number): boolean {
		if (this.actions[index] === DISCARD_ANNOTATIONS_ACTION) return false;
		return this.textSource ? !this.hasNotes() : index === 1 && !this.hasNotes();
	}

	/** Notes `e` edits: the line's, then the file's (text: the line's, then the whole text's). */
	noteCandidates(): number[] {
		if (this.focus !== "files" && this.focus !== "diff") return [];
		if (this.textSource) {
			if (this.focus !== "diff") return [];
			const lines: number[] = [];
			const whole: number[] = [];
			this.textNotes.forEach((entry, index) => {
				if (entry.annotation.scope === "text") whole.push(index);
				else if (entry.sourceIndex === this.sourceIndex) lines.push(index);
			});
			return [...lines, ...whole];
		}
		const lines: number[] = [];
		const whole: number[] = [];
		this.notes.forEach((entry, index) => {
			if (entry.fileIndex !== this.fileIndex) return;
			if (entry.annotation.scope === "file") whole.push(index);
			else if (this.focus === "diff" && entry.sourceIndex === this.sourceIndex) lines.push(index);
		});
		return this.focus === "files" ? whole : [...lines, ...whole];
	}

	// ─── Keys ───────────────────────────────────────────────────────────────

	/** A key; false when it belongs to the note editor's field. */
	key(key: KeyEvent): boolean {
		if (this.finished || this.#external || key.kind === "release") return true;
		this.drawnAt(this.terminal.size().columns);
		const armed = this.discardArmed;
		this.discardArmed = false;
		const handled = this.#key(key, armed);
		this.touch();
		return handled;
	}

	#key(key: KeyEvent, armed: boolean): boolean {
		const { id, text, raw } = key;
		if (this.annotating) {
			this.#keys.reset();
			const jump = this.#jump;
			this.#jump = undefined;
			if (text && !/[\x00-\x1f\x7f]/.test(text)) {
				if (!jump) return false;
				const { text: value, cursor } = this.draft;
				const at =
					jump === "forward"
						? value.indexOf(text, cursor + 1)
						: cursor > 0
							? value.lastIndexOf(text, cursor - 1)
							: -1;
				if (at >= 0) this.draft = { text: value, cursor: at };
				this.#wordEnd = -1;
				return true;
			}
			if (this.#bindings.matches(key, "tui.editor.jumpForward")) {
				this.#jump = "forward";
				return true;
			}
			if (this.#bindings.matches(key, "tui.editor.jumpBackward")) {
				this.#jump = "backward";
				return true;
			}
			if (this.#bindings.matches(key, "tui.editor.undo")) {
				this.undoDraft();
				return true;
			}
			if (this.#bindings.matches(key, "app.editor.external")) void this.#editDraftExternally();
			else if (this.#bindings.matches(key, "tui.select.cancel")) this.#finish(undefined);
			else if (this.#bindings.matches(key, "tui.input.submit") && raw !== "\n") this.#commitNote(this.draft.text);
			else return false;
			return true;
		}
		if (!this.chooser && this.callbacks.onExternalEditor && this.#bindings.matches(key, "app.editor.external")) {
			this.#keys.reset();
			void this.#editSourceExternally();
			return true;
		}
		const action = this.#keys.read(key);
		if (action === "pending") return true;
		if (action?.kind === "cancel") {
			if (this.chooser) this.chooser = undefined;
			else this.#finish(undefined);
			return true;
		}
		if (this.chooser) {
			if (action?.kind === "confirm" || action?.kind === "toggle") this.#pickChosen();
			else this.chooser.selected = this.#move(action, this.chooser.selected, this.chooser.entries.length);
			return true;
		}
		if (action?.kind === "context" || action?.kind === "horizontal") {
			const regions: ReviewFocus[] = this.railShown() ? ["files", "diff", "actions"] : ["diff", "actions"];
			const next = regions.indexOf(this.focus) + action.delta;
			this.focus =
				regions[
					action.kind === "context"
						? (next + regions.length) % regions.length
						: Math.max(0, Math.min(next, regions.length - 1))
				]!;
			return true;
		}
		if (text === "A" && this.focus !== "actions") this.#startNote(this.textSource ? "text" : "file");
		else if (text === "a" && this.focus !== "actions") this.#startNote(this.focus === "files" ? "file" : "line");
		else if (this.files.length && (text === "[" || text === "]"))
			this.#selectFile((this.fileIndex + (text === "[" ? -1 : 1) + this.files.length) % this.files.length);
		else if (text === "u") this.#undo();
		else if (text === "e") this.#editNote();
		else if (this.focus === "files") {
			if (action?.kind === "confirm" || action?.kind === "toggle") this.focus = "diff";
			else if (action?.kind === "scroll") {
				const rows = this.reference().bodyRows + 1;
				this.#fileTop = Math.max(0, Math.min(this.fileStart(rows) + action.delta, this.files.length - rows));
				this.#requestScroll(this.fileScroll, action);
			} else {
				const next = this.#move(action, this.fileIndex, this.files.length);
				if (next !== this.fileIndex) this.#selectFile(next);
			}
		} else if (this.focus === "actions") {
			if (action?.kind === "confirm") this.#confirm(armed);
			else {
				const next = this.#move(action, this.actionIndex, this.actions.length);
				const step = Math.sign(next - this.actionIndex);
				for (let i = next; step && i >= 0 && i < this.actions.length; i += step) {
					if (!this.actionDisabled(i)) {
						this.actionIndex = i;
						break;
					}
				}
			}
		} else if (action?.kind === "confirm") this.focus = "actions";
		else if (id === "shift+up" || id === "shift+down") this.#moveCursor(id === "shift+up" ? -FAST_ROWS : FAST_ROWS);
		else if (action?.kind === "move") this.#moveCursor(action.delta);
		else if (action?.kind === "boundary") {
			this.viewportDetached = false;
			this.sourceIndex = action.edge === "first" ? 0 : Math.max(0, this.#rowCount() - 1);
			this.#jumpEnd(action.edge === "last");
		} else if (action?.kind === "scroll" || action?.kind === "page" || action?.kind === "halfPage") {
			const frame = this.reference();
			const step =
				action.kind === "scroll"
					? 1
					: Math.max(1, action.kind === "page" ? frame.bodyRows - 1 : Math.floor(frame.bodyRows / 2));
			this.offset = Math.max(0, Math.min(frame.offset + action.delta * step, frame.maxOffset));
			this.viewportDetached = action.kind === "scroll";
			this.viewportDriven = !this.viewportDetached;
			this.viewportTowardEnd = action.delta > 0;
			if (this.viewportDriven) this.sourceIndex = this.#viewportSource(frame, frame.bodyRows);
			if (this.viewportDetached || this.textSource) this.#requestScroll(this.bodyScroll, action);
		}
		return true;
	}

	#move(action: MenuNavAction | undefined, index: number, count: number): number {
		if (!action || !count) return index;
		if (action.kind === "boundary") return action.edge === "first" ? 0 : count - 1;
		if (action.kind !== "move" && action.kind !== "page" && action.kind !== "halfPage") return index;
		const step =
			action.kind === "move"
				? 1
				: Math.max(1, Math.floor(this.reference().bodyRows / (action.kind === "halfPage" ? 2 : 1)));
		return Math.max(0, Math.min(count - 1, index + step * action.delta));
	}

	fileStart(rows: number): number {
		return Math.max(0, Math.min(this.#fileTop ?? this.fileIndex - Math.floor(rows / 2), this.files.length - rows));
	}

	#requestScroll(target: typeof this.bodyScroll, action: MenuNavAction): void {
		const by = menuScrollBy(action);
		if (by) target.update(last => ({ by, n: (last?.n ?? 0) + 1 }));
	}

	#jumpEnd(toEnd: boolean): void {
		if (this.textSource) {
			this.viewportDriven = false;
			return;
		}
		this.offset = toEnd ? this.reference().maxOffset : 0;
		this.viewportDriven = true;
		this.viewportTowardEnd = toEnd;
	}

	#confirm(armed: boolean): void {
		if (this.actionDisabled(this.actionIndex)) return;
		if (this.actions[this.actionIndex] === DISCARD_ANNOTATIONS_ACTION) {
			if (!armed) {
				this.discardArmed = true;
				return;
			}
			this.notes = [];
			this.textNotes = [];
			this.#textEdited = false;
			this.annotating = false;
			this.editingIndex = undefined;
			this.draft = { text: "", cursor: 0 };
			this.#finish(undefined);
		} else if (this.textSource) {
			this.#finish({
				action: "paste",
				annotations: this.getTextAnnotations(),
				...(this.#textEdited ? { editedText: this.textSource.text } : {}),
			});
		} else {
			this.#finish({ action: this.actionIndex === 0 ? "review" : "paste", annotations: this.getAnnotations() });
		}
	}

	#finish(result: CodeReviewOverlayResult | TextReviewOverlayResult | undefined): void {
		if (this.finished) return;
		this.finished = true;
		this.callbacks.onComplete(result);
	}

	#selectFile(index: number): void {
		if (this.files.length === 0) return;
		this.#fileTop = undefined;
		this.viewportDetached = false;
		this.fileIndex = Math.max(0, Math.min(this.files.length - 1, index));
		this.sourceIndex = 0;
		this.viewportDriven = false;
		this.offset = 0;
	}

	#moveCursor(delta: number): void {
		const count = this.#rowCount();
		if (count === 0) return;
		this.viewportDetached = false;
		this.sourceIndex = Math.max(0, Math.min(count - 1, this.sourceIndex + delta));
		this.viewportDriven = false;
	}

	// ─── Notes ──────────────────────────────────────────────────────────────

	#startNote(scope: NoteScope, existing?: number): void {
		if (this.textSource) {
			if (scope === "file") return;
			const entry = existing === undefined ? undefined : this.textNotes[existing];
			if (entry && entry.annotation.scope !== scope) return;
			this.#open(scope, existing, entry?.annotation.note ?? "");
			return;
		}
		const file = this.currentFile();
		const source = this.currentSourceRows()[this.sourceIndex];
		if (!file || (scope === "line" && (file.isBinary || !source))) {
			this.callbacks.onWarning?.("This file has no annotatable diff rows");
			return;
		}
		const entry = existing === undefined ? undefined : this.notes[existing];
		if (entry && (entry.fileIndex !== this.fileIndex || entry.annotation.scope !== scope)) return;
		this.#open(scope === "file" ? "file" : "line", existing, entry?.annotation.note ?? "");
	}

	#open(scope: NoteScope, existing: number | undefined, note: string): void {
		this.scope = scope;
		this.editingIndex = existing;
		this.#startDraft(note);
	}

	#startDraft(note: string): void {
		this.annotating = true;
		this.#draftHistory = new UndoHistory();
		this.#jump = undefined;
		this.#wordEnd = -1;
		this.draft = { text: note, cursor: note.length };
	}

	/** An edit of the note draft. */
	editDraft(edit: TextEdit): void {
		if (!this.annotating || this.finished || this.#external) return;
		const next = applyEdit(this.draft, edit);
		if (!next) return;
		const word = edit.from === edit.to && /^\S$/u.test(edit.text);
		if (next.text !== this.draft.text && !(word && this.#wordEnd === edit.from)) this.#draftHistory.push(this.draft);
		this.#wordEnd = word ? next.cursor : -1;
		this.#jump = undefined;
		this.draft = next;
		this.touch();
	}

	undoDraft(): void {
		if (!this.annotating || this.finished || this.#external) return;
		this.#wordEnd = -1;
		this.#jump = undefined;
		this.draft = this.#draftHistory.undo(this.draft) ?? this.draft;
		this.touch();
	}

	#pushUndo(): void {
		this.undoStack.push({ notes: [...this.notes], textNotes: [...this.textNotes] });
	}

	#undo(): void {
		const snapshot = this.undoStack.pop();
		if (!snapshot) return;
		this.notes = snapshot.notes;
		this.textNotes = snapshot.textNotes;
	}

	#commitNote(value: string): void {
		const note = value.trim();
		const editing = this.editingIndex;
		this.annotating = false;
		this.editingIndex = undefined;
		this.draft = { text: "", cursor: 0 };
		const list = this.textSource ? this.textNotes : this.notes;
		if (!note || editing !== undefined) {
			if (editing === undefined) return;
			const existing = list[editing];
			if (!note) {
				this.#pushUndo();
				list.splice(editing, 1);
			} else if (existing) {
				this.#pushUndo();
				list[editing] = { ...existing, annotation: { ...existing.annotation, note } } as never;
			}
			return;
		}
		if (this.textSource) {
			this.#pushUndo();
			const line = this.scope === "text" ? -1 : this.sourceIndex;
			this.textNotes.push({
				sourceIndex: line,
				annotation:
					line < 0
						? { scope: "text", note }
						: { scope: "line", line: line + 1, quote: this.textLines[line] ?? "", note },
			});
			return;
		}
		const file = this.currentFile();
		const source = this.currentSourceRows()[this.sourceIndex];
		const scope = this.scope === "file" ? "file" : "line";
		if (!file || (scope === "line" && !source)) return;
		this.#pushUndo();
		const common = {
			path: file.path,
			...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
			...(file.newPath === undefined ? {} : { newPath: file.newPath }),
			occurrence: file.occurrence,
			note,
		};
		this.notes.push({
			fileIndex: this.fileIndex,
			sourceIndex: scope === "line" ? this.sourceIndex : -1,
			annotation:
				scope === "file"
					? { ...common, scope: "file" }
					: {
							...common,
							scope: "line",
							hunkHeader: source!.hunkHeader,
							...(source!.oldLine === undefined ? {} : { oldLine: source!.oldLine }),
							...(source!.newLine === undefined ? {} : { newLine: source!.newLine }),
							rawLine: source!.raw,
						},
		});
	}

	#editNote(): void {
		const entries = this.noteCandidates();
		if (entries.length === 0) return;
		if (entries.length === 1) this.#openExisting(entries[0]!);
		else this.chooser = { kind: this.textSource ? "text" : "diff", entries, selected: 0 };
	}

	#openExisting(index: number): void {
		const scope = this.textSource ? this.textNotes[index]?.annotation.scope : this.notes[index]?.annotation.scope;
		if (scope) this.#startNote(scope, index);
	}

	#pickChosen(): void {
		const chooser = this.chooser!;
		const index = chooser.entries[chooser.selected];
		this.chooser = undefined;
		if (index !== undefined) this.#openExisting(index);
	}

	async #editDraftExternally(): Promise<void> {
		if (this.#external || !this.annotating) return;
		const open = this.callbacks.onAnnotationExternalEditor;
		if (!open) {
			this.callbacks.onWarning?.("External editor is unavailable in this UI host.");
			return;
		}
		this.#external = true;
		try {
			await open(this.draft.text, text => {
				if (text !== null && text !== this.draft.text) {
					this.#draftHistory.push(this.draft);
					this.#wordEnd = -1;
					this.draft = { text, cursor: text.length };
				}
			});
		} catch (error) {
			this.callbacks.onWarning?.(
				`Failed to open external editor: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.#external = false;
			this.touch();
		}
	}

	async #editSourceExternally(): Promise<void> {
		const open = this.callbacks.onExternalEditor;
		if (this.#external || !open) return;
		this.#external = true;
		try {
			await open();
		} catch (error) {
			this.callbacks.onWarning?.(
				`Failed to open external editor: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.#external = false;
			this.touch();
		}
	}

	// ─── Native events ──────────────────────────────────────────────────────

	/** A footer button. */
	action(act: string): void {
		if (this.finished || this.#external) return;
		this.#keys.reset();
		const armed = this.discardArmed;
		this.discardArmed = false;
		if (act === "close") {
			if (this.chooser) this.chooser = undefined;
			else this.#finish(undefined);
		} else if (!this.annotating && !this.chooser) {
			const index =
				act === "discard"
					? this.actions.indexOf(DISCARD_ANNOTATIONS_ACTION)
					: act === "review" && !this.textSource
						? 0
						: act === "paste"
							? this.textSource
								? 0
								: 1
							: -1;
			if (index >= 0 && !this.actionDisabled(index)) {
				this.actionIndex = index;
				this.#confirm(armed);
			}
		}
		this.touch();
	}

	/** A pick in the files, lines or chooser list. */
	pick(leaf: string, item: string, activate: boolean): void {
		if (this.finished || this.#external) return;
		this.#keys.reset();
		this.discardArmed = false;
		const index = (prefix: string): number =>
			item.startsWith(prefix) && /^\d+$/.test(item.slice(prefix.length)) ? Number(item.slice(prefix.length)) : -1;
		const chooser = this.chooser;
		if (leaf === "chooser") {
			const i = index("c");
			if (!chooser || i < 0 || i >= chooser.entries.length) return;
			chooser.selected = i;
			if (activate) this.#pickChosen();
		} else if (chooser || this.annotating) {
			return;
		} else if (leaf === "files") {
			const i = index("f");
			if (i < 0 || i >= this.files.length) return;
			this.#fileTop = undefined;
			this.focus = "files";
			if (i !== this.fileIndex) this.#selectFile(i);
			if (activate) this.focus = "diff";
		} else if (leaf === "lines") {
			const i = index("l");
			if (i < 0 || i >= this.#rowCount()) return;
			this.focus = "diff";
			this.viewportDetached = false;
			this.sourceIndex = i;
			this.viewportDriven = false;
			if (activate) this.#startNote("line");
		} else return;
		this.touch();
	}
}
