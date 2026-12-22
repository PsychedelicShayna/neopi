/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The ask dialog: the ask tool's questions as one card (`omp.ask.card`).
 *
 * Every question stacks in one column; the focused one is open (its header,
 * the question, its answers as radio or check rows, the highlighted option's
 * preview), the rest fold to their question over option pills or the typed
 * answer. The action bar carries the countdown, Note, Cancel and Submit.
 *
 * Keys walk the rows (crossing into the neighbouring questions), Tab/←/→
 * switch questions, Enter picks and moves on (Space flips a multi-select
 * option), `n` notes the highlighted row; Other and notes ask the host for
 * text. Escape hands the keys back to the composer. The terminal draws the
 * same column in a scrolling box ({@link AskDialogModel} is what it reads).
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	type Accessor,
	type KeyEvent,
	type ScrollRequest,
	type JSXNode,
	computed,
	onCleanup,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { displayLocale } from "../../locale";
import { kbdOf } from "../../keys/hints";
import {
	type AskDialogItemNote,
	type AskDialogPrompt,
	type AskDialogPromptDraft,
	type AskDialogPromptValue,
	type ExtensionAskDialogQuestion,
	type ExtensionAskDialogResult,
	type ExtensionAskDialogResultItem,
	normalizeDialogQuestions,
} from "../../../modes/view-model/overlays/ask-dialog";
import { disambiguateDisplayLabels, sanitizeCarriageReturns } from "../../../utils/render-utils";
import "../../styles/panels/ask-dialog";
import { matchesAppInterrupt, matchesAnyKey, appToolsExpandKeys } from "../../../config/keybindings/matchers";
import { MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { ActionButton } from "./common";

/** Label of the free-text row in the terminal. */
export const OTHER_OPTION = "Other (type your own)";
const RECOMMENDED_SUFFIX = " (Recommended)";
/** Native label of the free-text row. */
const OTHER_LABEL = "Other…";
/** Widest a folded question's text grows, in cells, before it is cut. */
const MAX_FOLD_QUESTION_WIDTH = 200;
/** Rows a guest participant appends; options sanitizing to them disambiguate the same way on both sides. */
const GUEST_ACTION_LABELS = ["Chat about this", "Next →"];
/** Option pills a folded question shows; the rest fold into `+N`. */
export const PILL_LIMIT = 4;
/** Widest a pill's label grows, in cells. */
export const PILL_LABEL_WIDTH = 20;

export interface AskDialogCallbacks {
	onSubmit(result: ExtensionAskDialogResult): void;
	onCancel(): void;
	/** Resolves the submitted text; on cancel, the editor's draft, or undefined when none is kept. */
	onPrompt(prompt: AskDialogPrompt, prefill?: string): Promise<string | AskDialogPromptDraft | undefined>;
	/** Prompt that accepts pasted images; without it prompts use `onPrompt`. */
	onImagePrompt?(
		prompt: AskDialogPrompt,
		prefill: AskDialogPromptValue | undefined,
	): Promise<AskDialogPromptValue | AskDialogPromptDraft | undefined>;
}

export interface AskDialogOptions {
	/** Answer the recommended options after this many ms without input. */
	readonly timeout?: number;
	onTimeout?(): void;
	/** While it returns text, the card dims its questions and warns with it (sending the draft skips the ask). */
	readonly skipNotice?: Accessor<string | undefined>;
	/** A pointer action on the card: the host gives it the keyboard. */
	claimKeys?(): void;
	/** Escape (and Tab past the last question): the host hands the keyboard to the composer. */
	releaseKeys?(): void;
	/** Pass otherwise unclaimed printable input to the draft underneath. */
	typeDraft?(text: string): void;
	/** Terminal rows (the terminal box takes at most 70% of them). */
	readonly terminalRows?: Accessor<number>;
}

/** A question's answer state. */
export interface AskQuestionState {
	selected: Set<string>;
	customInput: string | undefined;
	customInputImages: ImageContent[] | undefined;
	/** Unsubmitted custom answer left by a cancelled prompt; prefills the next one. */
	customDraft: AskDialogPromptValue | undefined;
	readonly notes: Map<string, AskDialogPromptValue>;
	cursor: number;
	timedOut: boolean;
}

/** One answer row of the open question. */
export interface AskRow {
	readonly kind: "option" | "other";
	readonly key: string;
	readonly label: string;
	readonly optionIndex: number | undefined;
}

/** A folded question's summary. */
export type AskFoldSummary = (
	| { readonly kind: "pills"; readonly pills: readonly AskPill[] }
	| { readonly kind: "answer"; readonly text: string; readonly spans?: readonly TspSpan[] }
) & { readonly note?: string; readonly noteSpans?: readonly TspSpan[] };

/** One option of a folded question. */
export interface AskPill {
	readonly label: string;
	readonly spans?: readonly TspSpan[];
	readonly chosen: boolean;
	readonly act: string;
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

/** Whitespace runs as one space, tabs expanded, trimmed. */
export function inlineText(input: string): string {
	return replaceTabs(input).replace(/\s+/g, " ").trim();
}

/** Inline code runs as `code` spans, Markdown links and bare URLs as `link` spans with their `href`, the rest plain. */
export function inlineCodeSpans(value: string): TspSpan[] {
	return value
		.split(/(`[^`]+`)/)
		.flatMap(piece =>
			piece === ""
				? []
				: piece.length > 2 && piece.startsWith("`") && piece.endsWith("`")
					? [{ s: "code", t: piece.slice(1, -1) }]
					: linkSpans(piece),
		);
}

/** A Markdown link `[label](url)` (groups 1, 2) or a bare URL (group 3); trailing sentence punctuation stays text. */
const INLINE_LINK =
	/\[([^\]\n]+)\]\(((?:https?|tern):\/\/[^\s)]+)\)|((?:https?|tern):\/\/[^\s<>()[\]]*[^\s<>()[\].,;:!?'"])/g;

/** `text` with its links as `link` spans carrying `href`, the rest plain. */
function linkSpans(text: string): TspSpan[] {
	const spans: TspSpan[] = [];
	let at = 0;
	for (const match of text.matchAll(INLINE_LINK)) {
		if (match.index > at) spans.push({ t: text.slice(at, match.index) });
		const href = match[2] ?? match[3]!;
		spans.push({ s: "link", t: match[1] ?? href, href });
		at = match.index + match[0].length;
	}
	if (at < text.length) spans.push({ t: text.slice(at) });
	return spans;
}

/** Display labels: sanitized, the recommendation badged, unique, never a reserved label. */
export function displayLabels(question: ExtensionAskDialogQuestion): string[] {
	const badged = question.options.map((option, index) => {
		const base = sanitizeCarriageReturns(option.label);
		return question.recommended === index && !base.endsWith(RECOMMENDED_SUFFIX)
			? `${base}${RECOMMENDED_SUFFIX}`
			: base;
	});
	return disambiguateDisplayLabels(badged, [OTHER_OPTION, ...GUEST_ACTION_LABELS]);
}

/** The native label of option `index`: without its badge, inline code mono. */
function optionLabelSpans(question: ExtensionAskDialogQuestion, index: number, label: string): TspSpan[] {
	const badged = question.recommended === index && label.endsWith(RECOMMENDED_SUFFIX);
	return inlineCodeSpans(badged ? label.slice(0, -RECOMMENDED_SUFFIX.length) : label);
}

/** The pills a fold shows (the chosen ones always among them) and how many hide behind `+N`. */
export function foldPills(pills: readonly AskPill[]): { shown: (AskPill & { cut: string })[]; hidden: number } {
	let room = Math.max(0, PILL_LIMIT - pills.filter(pill => pill.chosen).length);
	const kept = pills.filter(pill => {
		if (pill.chosen) return true;
		if (room === 0) return false;
		room--;
		return true;
	});
	const shown = kept.slice(0, PILL_LIMIT).map(pill => ({
		...pill,
		cut: truncate(pill.label, PILL_LABEL_WIDTH, "…").replace(/\s+…$/, "…"),
	}));
	return { shown, hidden: pills.length - shown.length };
}

function isAnswered(state: AskQuestionState): boolean {
	return state.selected.size > 0 || state.customInput !== undefined;
}

/** A prompt's outcome: the submitted value, or after a cancel the draft the host kept. */
type PromptOutcome =
	| { readonly submitted: true; readonly text: string; readonly images: ImageContent[] | undefined }
	| { readonly submitted: false; readonly draft: AskDialogPromptValue | undefined };

function promptOutcome(result: string | AskDialogPromptValue | AskDialogPromptDraft | undefined): PromptOutcome {
	if (result === undefined) return { submitted: false, draft: undefined };
	if (typeof result === "string") return { submitted: true, text: result, images: undefined };
	if ("draft" in result) return { submitted: false, draft: result.draft };
	return { submitted: true, text: result.text, images: result.images?.length ? result.images : undefined };
}

function* itemNotes(question: ExtensionAskDialogQuestion, state: AskQuestionState): Iterable<AskDialogItemNote> {
	if (!state.notes.size) return;
	for (const [index, option] of question.options.entries()) {
		const value = state.notes.get(`option:${index}`);
		if (value) yield { option: option.label, note: value.text, images: value.images };
	}
	const other = state.notes.get("other");
	if (other) yield { note: other.text, images: other.images };
}

/**
 * The dialog's state and behaviour, apart from its look: what the native
 * card describes and the terminal box draws. `rev` changes on every change.
 */
export class AskDialogModel {
	readonly questions: ExtensionAskDialogQuestion[];
	readonly states: AskQuestionState[];
	readonly rev = signal(0);
	/** The open question. */
	open = 0;
	/** Bumped whenever another question opens (natively it scrolls into view). */
	reveal = 0;
	/** The terminal's expanded question header and descriptions. */
	expanded = false;
	/** The open question's header or a description is cut where the terminal last painted it (the painter sets it). */
	revealable = false;
	/** The terminal's one-line hidden form. */
	hidden = false;
	readonly #keys = new MenuKeyReader();
	readonly scroll = signal<ScrollRequest | undefined>(undefined);
	readonly previewScroll = signal<ScrollRequest | undefined>(undefined);
	rowStarts: readonly number[] = [];
	#reviewOffset = 0;
	manualScroll = false;
	bodyRows = 1;
	maxOffset = 0;
	/** Where the terminal body was last scrolled (it moves as little as it can). */
	scrollOffset = 0;
	/** Seconds left on the countdown, if any. */
	remaining: number | undefined;
	closed = false;
	#promptActive = false;
	#timeoutExpired = false;

	constructor(
		questions: ExtensionAskDialogQuestion[],
		readonly callbacks: AskDialogCallbacks,
		readonly options: AskDialogOptions,
	) {
		this.questions = normalizeDialogQuestions(questions);
		this.states = this.questions.map(question => ({
			selected: new Set<string>(),
			customInput: undefined,
			customInputImages: undefined,
			customDraft: undefined,
			notes: new Map<string, AskDialogPromptValue>(),
			cursor: clamp(question.recommended ?? 0, 0, Math.max(0, question.options.length - 1)),
			timedOut: false,
		}));
		if (options.timeout && options.timeout > 0) this.remaining = Math.ceil(options.timeout / 1000);
	}

	touch(): void {
		this.rev.set(untrack(this.rev) + 1);
	}

	get current(): number {
		return clamp(this.open, 0, Math.max(0, this.questions.length - 1));
	}

	answered(index: number): boolean {
		const state = this.states[index];
		return state !== undefined && isAnswered(state);
	}

	rows(question: ExtensionAskDialogQuestion): AskRow[] {
		const labels = displayLabels(question);
		const rows: AskRow[] = question.options.map((option, index) => ({
			kind: "option",
			key: `option:${index}`,
			label: labels[index] ?? sanitizeCarriageReturns(option.label),
			optionIndex: index,
		}));
		rows.push({ kind: "other", key: "other", label: OTHER_OPTION, optionIndex: undefined });
		return rows;
	}

	foldSummary(index: number): AskFoldSummary {
		const question = this.questions[index]!;
		const state = this.states[index]!;
		const labels = displayLabels(question);
		const note = Array.from(
			itemNotes(question, state),
			entry => `${inlineText(entry.option ?? OTHER_OPTION)}: ${inlineText(entry.note)}`,
		).join(" · ");
		const custom = state.customInput === undefined ? undefined : `Other: “${inlineText(state.customInput)}”`;
		if (custom !== undefined && !question.multi) return { kind: "answer", text: custom, ...(note ? { note } : {}) };
		const pills: AskPill[] = question.options.map((option, optionIndex) => ({
			label: optionLabelSpans(question, optionIndex, labels[optionIndex] ?? option.label)
				.map(part => part.t)
				.join(""),
			chosen: state.selected.has(option.label),
			act: `pick:${index}:${optionIndex}`,
		}));
		if (custom !== undefined) pills.push({ label: custom, chosen: true, act: `open:${index}` });
		return { kind: "pills", pills, ...(note ? { note } : {}) };
	}

	/** A folded question's text on one line, cut to {@link MAX_FOLD_QUESTION_WIDTH}. */
	foldQuestion(index: number): string {
		return truncate(
			inlineText(sanitizeCarriageReturns(this.questions[index]!.question)),
			MAX_FOLD_QUESTION_WIDTH,
			"…",
		);
	}

	/** Restart the countdown (any input). */
	setHidden(hidden: boolean): void {
		if (this.hidden === hidden) return;
		this.#keys.reset();
		this.resetCountdown();
		this.hidden = hidden;
		this.touch();
	}

	resetCountdown(): void {
		if (this.options.timeout && this.options.timeout > 0) this.remaining = Math.ceil(this.options.timeout / 1000);
	}

	/** One countdown second passed. */
	tick(): void {
		if (this.remaining === undefined || this.closed) return;
		this.remaining = Math.max(0, this.remaining - 1);
		if (this.remaining === 0) this.#timeout();
		this.touch();
	}

	openAt(index: number): void {
		if (!this.questions[index] && !(this.hasReview && index === this.questions.length)) return;
		this.#keys.reset();
		if (this.open === index) return;
		if (this.reviewing) this.#reviewOffset = this.scrollOffset;
		this.manualScroll = false;
		this.scrollOffset = index === this.questions.length ? this.#reviewOffset : 0;
		this.rowStarts = [];
		this.scroll.set(undefined);
		this.previewScroll.set(undefined);
		this.open = index;
		this.reveal += 1;
	}

	pick(questionIndex: number, optionIndex: number): void {
		const question = this.questions[questionIndex];
		const state = this.states[questionIndex];
		const option = question?.options[optionIndex];
		if (!question || !state || !option) return;
		if (question.multi) {
			if (state.selected.has(option.label)) {
				state.selected.delete(option.label);
			} else state.selected.add(option.label);
			return;
		}
		state.selected = new Set([option.label]);
		state.customInput = undefined;
		state.customInputImages = undefined;
	}

	get hasReview(): boolean {
		return this.questions.length > 1 || this.questions[0]?.multi === true;
	}

	get reviewing(): boolean {
		return this.hasReview && this.open === this.questions.length;
	}

	/** Do not fold away selected answers or notes on unselected rows during review. */
	reviewLines(enter?: string): string[] {
		const lines = [t("tui.ask.review_answers")];
		const unanswered = this.states.filter(state => !isAnswered(state)).length;
		if (unanswered)
			lines.push(
				enter
					? t(unanswered === 1 ? "tui.ask.unanswered_one" : "tui.ask.unanswered_many", {
							count: unanswered,
							enter,
						})
					: t("tui.ask.unanswered_count", { count: unanswered }) +
							t(unanswered === this.questions.length ? "tui.ask.submit_questions" : "tui.ask.submit_rest"),
			);
		for (const [index, question] of this.questions.entries()) {
			const state = this.states[index]!;
			const answers = question.options.filter(o => state.selected.has(o.label)).map(o => inlineText(o.label));
			if (state.customInput !== undefined) answers.push(inlineText(state.customInput));
			lines.push(`${index + 1}. ${inlineText(question.question)}: ${answers.join(", ") || t("tui.ask.unanswered")}`);
			for (const entry of itemNotes(question, state)) {
				lines.push(`  ✎ ${inlineText(entry.option ?? OTHER_OPTION)}: ${inlineText(entry.note)}`);
			}
		}
		return lines;
	}

	advance(): void {
		if (this.questions.length === 1) this.finishSubmit();
		else this.openAt(this.current + 1);
	}

	/** Enter (`enter`) or a multi-select Space on a row. */
	commit(row: AskRow, enter: boolean): void {
		const question = this.questions[this.current]!;
		if (row.kind === "other") {
			void this.#promptCustom();
			return;
		}
		if (!question.options[row.optionIndex ?? -1]) return;
		if (question.multi && enter) {
			this.advance();
			return;
		}
		this.pick(this.current, row.optionIndex!);
		if (!question.multi) this.advance();
	}

	/** Keys over the stacked questions; true when the key was the dialog's. */
	key(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (this.closed || this.#promptActive) return true;
		this.resetCountdown();
		const kb = getKeybindings();
		if (matchesAppInterrupt(key) || kb.matches(key, "app.ask.cancel")) {
			this.finishCancel();
			return true;
		}
		if (kb.matches(key, "app.navigation.dismiss")) {
			this.#keys.reset();
			this.options.releaseKeys?.();
			return true;
		}
		if (kb.matches(key, "app.ask.hide")) {
			this.setHidden(!this.hidden);
			if (this.hidden) this.options.releaseKeys?.();
			return true;
		}
		if (matchesAnyKey(key, appToolsExpandKeys())) {
			this.#keys.reset();
			if (this.hidden || this.reviewing || (!this.expanded && !this.revealable)) return false;
			this.expanded = !this.expanded;
			this.touch();
			return true;
		}
		const action = this.#keys.read(key);
		if (action === "pending") return true;
		if (key.kind === "repeat" && (action?.kind === "confirm" || key.id === "ctrl+j")) return true;
		if (this.hidden) {
			if (action?.kind === "confirm") {
				this.setHidden(false);
			}
			return true;
		}
		if (action?.kind === "context" || action?.kind === "horizontal") {
			if (
				action.kind === "context" &&
				action.delta > 0 &&
				(!this.hasReview || this.reviewing) &&
				this.options.releaseKeys
			) {
				this.options.releaseKeys();
			} else if (this.hasReview) {
				const count = this.questions.length + 1;
				this.openAt((this.open + action.delta + count) % count);
				this.touch();
			}
			return true;
		}
		if (
			action?.kind === "page" ||
			action?.kind === "halfPage" ||
			action?.kind === "scroll" ||
			(this.reviewing && (action?.kind === "move" || action?.kind === "boundary"))
		) {
			const state = this.states[this.current];
			const cursor = state?.cursor ?? 0;
			const start = this.rowStarts[cursor] ?? 0;
			const end = this.rowStarts[cursor + 1] ?? start;
			const preview = !this.reviewing && this.questions[this.current]?.options[cursor]?.preview?.trim();
			if (
				!this.reviewing &&
				state &&
				(action.kind === "halfPage" ||
					(action.kind === "page" && end - start <= this.bodyRows && !(preview && !this.rowStarts.length)))
			) {
				let visible = 0;
				for (let i = 0; i + 1 < this.rowStarts.length; i++) {
					if (this.rowStarts[i]! >= this.scrollOffset + this.bodyRows) break;
					if (this.rowStarts[i + 1]! > this.scrollOffset) visible++;
				}
				if (!this.rowStarts.length) visible = Math.max(1, Math.floor((this.options.terminalRows?.() ?? 40) / 2));
				const step = Math.max(1, action.kind === "halfPage" ? Math.floor(visible / 2) : visible);
				state.cursor = clamp(cursor + action.delta * step, 0, this.questions[this.current]!.options.length);
				this.manualScroll = false;
				this.touch();
				return true;
			}
			const by = menuScrollBy(action);
			if (by) (preview ? this.previewScroll : this.scroll).update(prev => ({ by, n: (prev?.n ?? 0) + 1 }));
			const step =
				action.kind === "page"
					? Math.max(1, this.bodyRows - 1)
					: action.kind === "halfPage"
						? Math.max(1, Math.floor(this.bodyRows / 2))
						: 1;
			if (action.kind === "move" && action.delta > 0 && this.scrollOffset >= this.maxOffset)
				this.options.releaseKeys?.();
			else
				this.scrollOffset =
					action.kind === "boundary"
						? action.edge === "first"
							? 0
							: this.maxOffset
						: clamp(this.scrollOffset + action.delta * step, 0, this.maxOffset);
			if (!this.reviewing && action.kind === "page" && end - start > this.bodyRows)
				this.scrollOffset = clamp(this.scrollOffset, start, end - this.bodyRows);
			this.manualScroll = true;
			this.touch();
			return true;
		}
		const enter = action?.kind === "confirm" || key.id === "ctrl+j";
		const text = key.text;
		if (this.reviewing) {
			if (enter) this.finishSubmit();
			else if (action?.kind !== "toggle" && text && !/[\x00-\x1f\x7f]/.test(text)) this.options.typeDraft?.(text);
			else if (!action) return false;
			return true;
		}
		const question = this.questions[this.current];
		const state = this.states[this.current];
		if (!question || !state) return true;
		const rows = this.rows(question);
		const last = rows.length - 1;
		state.cursor = clamp(state.cursor, 0, last);
		if (action?.kind === "move" || action?.kind === "boundary") {
			if (action.kind === "move" && action.delta > 0 && state.cursor === last) this.options.releaseKeys?.();
			else
				state.cursor =
					action.kind === "boundary"
						? action.edge === "first"
							? 0
							: last
						: clamp(state.cursor + action.delta, 0, last);
			this.manualScroll = false;
		} else {
			const row = rows[state.cursor]!;
			if (!action && kb.matches(key, "app.ask.note")) void this.#promptNote(row);
			else if (enter || (action?.kind === "toggle" && question.multi && row.kind === "option"))
				this.commit(row, enter);
			else if (action?.kind !== "toggle" && text && !/[\x00-\x1f\x7f]/.test(text)) this.options.typeDraft?.(text);
			// Unbound: app-wide shortcuts (the display reset) still work while the question holds the keys.
			else if (!action) return false;
		}
		this.touch();
		return true;
	}

	/** Pointer actions and list events. */
	action(act: string, keypath: string): void {
		if (this.closed || this.#promptActive) return;
		if (act === "cancel") return this.finishCancel();
		if (this.hidden || act === "hide" || act === "show") {
			if (act !== (this.hidden ? "show" : "hide")) return;
			this.setHidden(act === "hide");
			if (this.hidden) this.options.releaseKeys?.();
			else this.options.claimKeys?.();
			return;
		}
		this.#keys.reset();
		this.options.claimKeys?.();
		if (act === "submit") {
			this.resetCountdown();
			if (this.reviewing) this.finishSubmit();
			else {
				const question = this.questions[this.current];
				const row = question && this.rows(question)[this.states[this.current]!.cursor];
				if (row?.kind === "other" && this.hasReview) this.advance();
				else if (row) this.commit(row, true);
			}
		} else if (act === "review" && this.hasReview) this.openAt(this.questions.length);
		else if (act === "note" && !this.reviewing) this.#noteFromPointer(keypath);
		else {
			const open = /^open:(\d+)$/.exec(act);
			const pick = /^pick:(\d+):(\d+)$/.exec(act);
			if (open && Number(open[1]) < this.questions.length) {
				this.resetCountdown();
				this.openAt(Number(open[1]));
			} else if (pick && !this.reviewing) {
				this.resetCountdown();
				this.pick(Number(pick[1]), Number(pick[2]));
			}
		}
		this.touch();
	}

	rowEvent(kind: "select" | "activate", list: string, item: string): void {
		if (this.closed || this.#promptActive) return;
		if (this.hidden || this.reviewing || list.split("/").at(-1) !== `q${this.current}`) return;
		this.#keys.reset();
		this.options.claimKeys?.();
		const question = this.questions[this.current]!;
		const state = this.states[this.current]!;
		const rows = this.rows(question);
		const at = rows.findIndex(row => row.key === item);
		if (at < 0) return;
		this.resetCountdown();
		state.cursor = at;
		this.manualScroll = false;
		const toggles = kind === "select" && question.multi === true && rows[at]!.kind === "option";
		this.commit(rows[at]!, !toggles);
		this.touch();
	}

	#noteFromPointer(keypath: string): void {
		const [list, rowKey] = keypath.split("/").slice(-2);
		if (list && /^q\d+$/.test(list)) {
			if (list !== `q${this.current}`) return;
			const question = this.questions[this.current]!;
			const at = this.rows(question).findIndex(row => row.key === rowKey);
			if (at < 0) return;
			this.states[this.current]!.cursor = at;
			this.manualScroll = false;
		}
		const question = this.questions[this.current];
		const state = this.states[this.current];
		const row = question && state ? this.rows(question)[state.cursor] : undefined;
		if (row) void this.#promptNote(row);
	}

	#prompt(
		prompt: AskDialogPrompt,
		prefill: AskDialogPromptValue | undefined,
	): Promise<string | AskDialogPromptValue | AskDialogPromptDraft | undefined> {
		return this.callbacks.onImagePrompt
			? this.callbacks.onImagePrompt(prompt, prefill)
			: this.callbacks.onPrompt(prompt, prefill?.text);
	}

	async #promptCustom(): Promise<void> {
		const index = this.current;
		const question = this.questions[index]!;
		const state = this.states[index]!;
		this.#promptActive = true;
		try {
			const prefill =
				state.customDraft ??
				(state.customInput === undefined
					? undefined
					: { text: state.customInput, images: state.customInputImages });
			const outcome = promptOutcome(
				await this.#prompt({ title: t("tui.ask.custom_answer"), question: question.question }, prefill),
			);
			if (this.closed) return;
			if (!outcome.submitted) {
				const draft = outcome.draft;
				state.customDraft = draft && (draft.text.trim() !== "" || draft.images?.length) ? draft : undefined;
				return;
			}
			state.customDraft = undefined;
			if (outcome.text.trim() === "") {
				state.customInput = undefined;
				state.customInputImages = undefined;
				return;
			}
			state.customInput = outcome.text;
			state.customInputImages = outcome.images;
			if (!question.multi) {
				state.selected.clear();
			}
			if (!question.multi || this.questions.length > 1) this.advance();
			else this.openAt(this.questions.length);
		} finally {
			this.#promptActive = false;
			if (this.#timeoutExpired) {
				this.#timeoutExpired = false;
				this.#timeout();
			}
			this.touch();
		}
	}

	async #promptNote(row: AskRow): Promise<void> {
		this.resetCountdown();
		const question = this.questions[this.current]!;
		const state = this.states[this.current]!;
		this.#promptActive = true;
		try {
			const prefill = state.notes.get(row.key);
			const outcome = promptOutcome(
				await this.#prompt(
					{ title: t("tui.ask.note_for", { option: row.label }), question: question.question, saveOnEscape: true },
					prefill,
				),
			);
			if (this.closed || !outcome.submitted) return;
			if (!outcome.text.trim() && !outcome.images?.length) state.notes.delete(row.key);
			else if (
				prefill?.text !== outcome.text ||
				prefill.images?.length !== outcome.images?.length ||
				outcome.images?.some((image, i) => image !== prefill.images?.[i])
			) {
				state.notes.set(row.key, { text: outcome.text, images: outcome.images });
			}
		} finally {
			this.#promptActive = false;
			if (this.#timeoutExpired) {
				this.#timeoutExpired = false;
				this.#timeout();
			}
			this.touch();
		}
	}

	#timeout(): void {
		if (this.closed) return;
		if (this.#promptActive) {
			this.#timeoutExpired = true;
			return;
		}
		this.options.onTimeout?.();
		this.questions.forEach((question, index) => {
			const state = this.states[index]!;
			if (isAnswered(state)) return;
			const fallback = clamp(question.recommended ?? 0, 0, Math.max(0, question.options.length - 1));
			const option = question.options[fallback];
			if (option) state.selected.add(option.label);
			state.timedOut = true;
		});
		this.finishSubmit();
	}

	finishSubmit(): void {
		if (this.closed) return;
		this.closed = true;
		this.callbacks.onSubmit({ kind: "submit", results: this.results() });
	}

	finishCancel(): void {
		if (this.closed) return;
		this.closed = true;
		this.callbacks.onCancel();
	}

	results(): ExtensionAskDialogResultItem[] {
		return this.questions.map((question, index) => {
			const state = this.states[index]!;
			const notes = [...itemNotes(question, state)];
			return {
				id: question.id,
				question: question.question,
				options: question.options.map(option => option.label),
				multi: question.multi ?? false,
				selectedOptions: question.options.map(option => option.label).filter(label => state.selected.has(label)),
				customInput: state.customInput,
				customInputImages: state.customInputImages,
				notes: notes.length ? notes : undefined,
				timedOut: state.timedOut || undefined,
			};
		});
	}
}

/** The pills (or typed answer) under a folded question, keyed `nodeKey`; the `+N` pill sends `more`. */
export function FoldSummaryNode(props: {
	readonly summary: AskFoldSummary;
	readonly nodeKey: string;
	readonly more: string;
}): JSXNode {
	const { summary, nodeKey: key } = props;
	const note = summary.note ? (
		<text
			role="omp.ask.fold.note"
			truncate="end"
			lines={1}
			spans={[{ s: "dim", t: "✎ " }, ...(summary.noteSpans ?? [{ s: "em", t: summary.note }])]}
		/>
	) : null;
	if (summary.kind === "answer") {
		const spans = summary.spans ?? [{ s: "muted", t: summary.text }];
		if (!note)
			return <text key={key} motionKey={key} role="omp.ask.fold.answer" truncate="end" lines={1} spans={spans} />;
		return (
			<row key={key} motionKey={key} role="omp.ask.pills" gap="xs" align="center">
				<text role="omp.ask.fold.answer" truncate="end" lines={1} spans={spans} />
				{note}
			</row>
		);
	}
	const { shown, hidden } = foldPills(summary.pills);
	return (
		<row key={key} motionKey={key} role="omp.ask.pills" gap="xs" align="center" wrap>
			{shown.map((pill, i) =>
				// A native button's label is plain text. Keep a rich answer clickable without flattening its atoms.
				pill.spans ? (
					<text
						key={`p${i}`}
						role="omp.ask.fold.answer"
						actions={{ click: pill.act }}
						title={pill.label}
						lines={1}
						truncate="end"
						spans={pill.spans}
					/>
				) : (
					<button
						key={`p${i}`}
						role="omp.ask.pill"
						text={pill.cut}
						size="sm"
						actions={{ click: pill.act }}
						on={pill.chosen ? true : undefined}
						icon={pill.chosen ? "check" : undefined}
						title={pill.cut === pill.label ? undefined : pill.label}
					/>
				),
			)}
			{hidden > 0 && (
				<button
					key="more"
					role="omp.ask.pill.more"
					text={`+${hidden}`}
					size="sm"
					actions={{ click: props.more }}
					title="Show every option"
				/>
			)}
			{note}
		</row>
	);
}

function FoldedQuestion(props: { readonly model: AskDialogModel; readonly index: number }): JSXNode {
	const { model, index } = props;
	const answered = model.answered(index);
	return (
		<col
			key={`q${index}`}
			motionKey={`q${index}`}
			role="omp.ask.fold"
			gap="xs"
			title="Answer this question"
			actions={{ click: `open:${index}` }}
		>
			<row role="omp.ask.fold.head" gap="sm" align="baseline">
				<text role="omp.ask.fold.mark" spans={[answered ? { s: "success", t: "✓" } : { s: "muted", t: "○" }]} />
				<text role="omp.ask.fold.question" wrap="word" spans={inlineCodeSpans(model.foldQuestion(index))} />
			</row>
			<FoldSummaryNode summary={model.foldSummary(index)} nodeKey={`q${index}.summary`} more={`open:${index}`} />
		</col>
	);
}

function OpenQuestion(props: { readonly model: AskDialogModel; readonly index: number }): JSXNode {
	const { model, index } = props;
	const question = model.questions[index]!;
	const state = model.states[index]!;
	const rows = model.rows(question);
	state.cursor = clamp(state.cursor, 0, Math.max(0, rows.length - 1));
	const header = question.header?.trim();
	const highlighted = rows[state.cursor];
	const preview =
		highlighted?.kind === "option" ? question.options[highlighted.optionIndex ?? -1]?.preview?.trim() : undefined;
	return (
		<col
			key={`q${index}`}
			motionKey={`q${index}`}
			role="omp.ask.open"
			gap="sm"
			reveal={{ at: "start", n: model.reveal }}
		>
			{header && <text role="omp.ask.header" spans={[{ s: "muted", t: replaceTabs(header) }]} />}
			<md key="question" role="omp.ask.question" text={replaceTabs(sanitizeCarriageReturns(question.question))} />
			<list scroll={model.scroll} key={`q${index}`} role="omp.ask.options" selected={highlighted?.key ?? null}>
				{rows.map(row => {
					const option = row.kind === "option" ? question.options[row.optionIndex ?? -1] : undefined;
					const checked =
						row.kind === "other"
							? state.customInput !== undefined
							: option !== undefined && state.selected.has(option.label);
					const detail: TspSpan[] = [];
					if (row.kind === "option") {
						const description = option?.description?.trim();
						if (description) detail.push(...inlineCodeSpans(inlineText(description)));
					} else if (state.customInput !== undefined) detail.push({ t: `“${inlineText(state.customInput)}”` });
					const note = state.notes.get(row.key);
					if (note) {
						detail.push(
							{ s: "dim", t: `${detail.length > 0 ? "  " : ""}✎ ` },
							{ s: "em", t: inlineText(note.text) },
						);
					}
					if (detail.length === 0 && row.kind === "other") detail.push({ t: "Type your own answer" });
					const role =
						row.kind === "other"
							? question.multi
								? "omp.ask.other.check"
								: "omp.ask.other"
							: question.multi
								? "omp.ask.check"
								: "omp.ask.option";
					return (
						<item
							key={row.key}
							role={role}
							label={
								row.kind === "other"
									? [{ t: OTHER_LABEL }]
									: optionLabelSpans(question, row.optionIndex!, row.label)
							}
							detail={detail.length > 0 ? detail : undefined}
							value={
								row.kind === "option" && question.recommended === row.optionIndex
									? [{ t: "Recommended" }]
									: undefined
							}
							tone={checked ? "accent" : undefined}
							icon={checked && question.multi ? "check" : undefined}
							actions={{ menu: ["note"] }}
						/>
					);
				})}
			</list>
			{preview && (
				<md
					scroll={model.previewScroll}
					key="preview"
					role="omp.ask.preview"
					text={replaceTabs(question.options[highlighted!.optionIndex!]!.preview!)}
				/>
			)}
		</col>
	);
}

export interface AskDialogProps {
	readonly model: AskDialogModel;
}

export function AskDialog(props: AskDialogProps): JSXNode {
	const { model } = props;
	if (model.remaining !== undefined) {
		const timer = setInterval(() => model.tick(), 1000);
		timer.unref?.();
		onCleanup(() => clearInterval(timer));
	}
	const hidden = computed(() => (model.rev(), model.hidden));
	const noteKey = getKeybindings().keysFor("app.ask.note")[0];
	const skip = () => model.options.skipNotice?.();
	return (
		<col
			role="omp.ask.card"
			gap="md"
			transition="layout"
			reveal="start"
			term={() => (displayLocale(), model.rev(), { model })}
			onKey={key => model.key(key)}
			onAction={(act, event) => model.action(act, event.key)}
			onSelect={(item, event) => model.rowEvent("select", event.key, item)}
			onActivate={(item, event) => model.rowEvent("activate", event.key, item)}
		>
			{() => {
				displayLocale();
				if (hidden())
					return (
						<row key="hidden" align="center" gap="sm">
							<text grow={1} truncate="end" text={inlineText(model.questions[model.current]?.question ?? "")} />
							{model.remaining !== undefined && (
								<text key="remaining" text={() => (model.rev(), `${model.remaining}s`)} />
							)}
							<ActionButton id="cancel" label={t("tui.ask.skip")} title={t("tui.ask.skip_unanswered")} />
							<ActionButton id="show" label={t("tui.ask.show")} title={t("tui.ask.show_question")} />
						</row>
					);
				return (
					<>
						{() => {
							model.rev();
							const total = model.questions.length;
							const answered = model.states.filter(isAnswered).length;
							return (
								<row
									key="head"
									motionKey="head"
									role="omp.ask.card.head"
									gap="sm"
									align="baseline"
									justify="between"
								>
									<text role="omp.ask.card.tag" spans={[{ s: "accent", t: "ask" }]} />
									{total > 1 && (
										<text
											role="omp.ask.card.progress"
											spans={[{ s: "muted", t: `${answered} of ${total} answered` }]}
										/>
									)}
								</row>
							);
						}}
						<col key="body" role="omp.ask.card.body" gap="lg" mark={() => (skip() ? "drop" : undefined)}>
							{() => {
								model.rev();
								displayLocale();
								if (model.reviewing)
									return (
										<col key="review" scroll={model.scroll} reveal={{ at: "start", n: model.reveal }}>
											{model.reviewLines().map((line, i) => (
												<text key={String(i)} wrap="word" text={line} />
											))}
										</col>
									);
								return model.questions.map((_, index) =>
									index === model.current ? (
										<OpenQuestion model={model} index={index} />
									) : (
										<FoldedQuestion model={model} index={index} />
									),
								);
							}}
						</col>
						{() => {
							const notice = skip();
							return (
								notice && (
									<text
										key="skip"
										motionKey="skip"
										role="omp.ask.skip"
										wrap="word"
										spans={[{ s: "warning", t: `⚠ ${notice}` }]}
									/>
								)
							);
						}}
						<row key="actions" motionKey="actions" role="omp.actions" align="center" gap="sm">
							{model.options.timeout !== undefined && model.options.timeout > 0 && (
								<elapsed format="short" age={-model.options.timeout} />
							)}
							<spacer grow={1} />
							<ActionButton id="hide" label={t("tui.ask.hide")} title={t("tui.ask.hide_until_ready")} />
							{() => (
								displayLocale(),
								model.rev(),
								model.reviewing ? (
									<ActionButton id="open:0" label={t("tui.ask.hint.answer")} />
								) : (
									<ActionButton
										id="note"
										label={t("overlays.ask_dialog.note_button")}
										keys={noteKey ? kbdOf(noteKey) : []}
									/>
								)
							)}
							{() => (
								displayLocale(),
								model.rev(),
								model.hasReview && !model.reviewing && <ActionButton id="review" label={t("tui.ask.review")} />
							)}
							{() => (
								displayLocale(),
								(<ActionButton id="cancel" label={t("tui.ask.skip")} title={t("tui.ask.skip_unanswered")} />)
							)}
							{() => (
								displayLocale(),
								model.rev(),
								(
									<ActionButton
										id="submit"
										label={model.hasReview && !model.reviewing ? t("tui.ask.next") : t("tui.ask.submit")}
										title={
											model.hasReview && !model.reviewing ? t("tui.ask.next") : t("tui.ask.submit_answers")
										}
										tone="accent"
									/>
								)
							)}
						</row>
					</>
				);
			}}
		</col>
	);
}
