/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Typed Ask replies and historical form records share a presentation, not an
 * execution protocol. A note never selects a row; historical passwords stay masked.
 *
 * Terminal look: `ask` (`src/ui/styles/tools/ask.ts`), fed by {@link AskTerm}.
 */
import { formatCount, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeCarriageReturns } from "../../utils/render-utils";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { type FormAnswer, fieldQuestions, type OptionNote } from "../../tools/html-form/data";
import { type HtmlForm, parseHtmlForm } from "../../tools/html-form/parse";
import type { ToolHead, ToolPresenter, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";
import { NoteText } from "./run";

/** Ask result details. */
export interface AskDetails {
	readonly options?: unknown;
	readonly multi?: boolean;
	readonly questions?: unknown;
	readonly chatRedirect?: boolean;
	readonly answers?: unknown;
	readonly notes?: unknown;
	readonly results?: unknown;
	readonly selectedOptions?: unknown;
	readonly question?: unknown;
	readonly customInput?: unknown;
	/** The deadline submitted the form's current values instead of the user. */
	readonly timedOut?: boolean;
}

interface AskArgs {
	readonly question?: unknown;
	readonly options?: unknown;
	readonly multi?: boolean;
	readonly questions?: unknown;
	readonly html?: string;
}

/** One answered question as the terminal shows it. */
export interface AskTermAnswer {
	readonly question: string;
	/** The shown answer ("" when left empty; masked for passwords). */
	readonly shown: string;
	/** `✎ option: note` lines. */
	readonly notes: readonly string[];
}

/** Terminal-only facts of an ask call (`term`). */
export interface AskTerm {
	readonly look: "ask";
	readonly questions?: readonly AskQuestionView[];
	readonly pending?: boolean;
	readonly redirect?: readonly string[];
	/** No answers in the details (cancelled, an error): a warning head over this text. */
	readonly fallback?: string;
	readonly answers?: readonly AskTermAnswer[];
	readonly timedOut?: boolean;
}

const TIMED_OUT_NOTE = "auto-selected after timeout — not a user choice";
const NO_ANSWER = "(no answer)";

/** Model-authored text made safe for a row: no controls, tabs expanded. */
function clean(value: string): string {
	return replaceTabs(sanitizeText(sanitizeCarriageReturns(value)));
}

function oneLine(value: string): string {
	return clean(value).replace(/\s+/g, " ").trim();
}

function argsForm(args: AskArgs | undefined): HtmlForm | undefined {
	const html = args?.html;
	if (typeof html !== "string" || html.trim() === "") return undefined;
	return parseHtmlForm(html);
}

function passwordNames(form: HtmlForm | undefined): Set<string> {
	const names = new Set<string>();
	for (const field of form?.fields ?? []) {
		if (field.kind === "text" && field.type === "password" && field.name) names.add(field.name);
	}
	return names;
}

function detailsAnswers(details: AskDetails | undefined): FormAnswer[] | undefined {
	const raw = details?.answers;
	if (!Array.isArray(raw)) return undefined;
	const answers: FormAnswer[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const { name, question, answer } = entry;
		if (typeof question !== "string" || typeof answer !== "string") continue;
		answers.push({ name: typeof name === "string" ? name : "", question, answer });
	}
	return answers;
}

function detailsNotes(details: AskDetails | undefined): OptionNote[] {
	const raw = details?.notes;
	if (!Array.isArray(raw)) return [];
	const notes: OptionNote[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const { name, question, option, value, text } = entry;
		if (
			typeof name === "string" &&
			typeof question === "string" &&
			typeof option === "string" &&
			typeof value === "string" &&
			typeof text === "string"
		)
			notes.push({ name, question, option, value, text });
	}
	return notes;
}

function answerShown(answer: FormAnswer, passwords: ReadonlySet<string>): string {
	if (passwords.has(answer.name)) return "•".repeat(Math.min(answer.answer.length, 12));
	return clean(answer.answer);
}

function askHead(question: string | undefined, meta?: string): ToolHead {
	const first = question ? oneLine(question) : "";
	return { title: "Ask", ...(first ? { target: first } : {}), targetKind: "text", ...(meta ? { meta: [meta] } : {}) };
}

function namedQuestions(form: HtmlForm | undefined): string[] {
	if (!form) return [];
	const questions = fieldQuestions(form);
	return form.fields.flatMap(field => (field.name ? [questions.get(field) ?? field.name] : []));
}

interface Choice {
	label: string;
	description?: string;
	selected: boolean;
	notes: string[];
}

export interface AskQuestionView {
	id?: string;
	question: string;
	multi: boolean;
	choices: Choice[];
	custom?: string;
	otherNotes: string[];
	timedOut: boolean;
	cancelled: boolean;
}

/** Match before cleaning: distinct persisted choices can collapse to identical display text. */
function questionView(row: Record<string, unknown>, grouped: boolean, pending: boolean): AskQuestionView {
	const selected = new Set(
		Array.isArray(row.selectedOptions) ? row.selectedOptions.filter(x => typeof x === "string") : [],
	);
	const custom = typeof row.customInput === "string" ? clean(row.customInput) : undefined;
	const notes = new Map<string | undefined, string[]>();
	if (Array.isArray(row.notes))
		for (const item of row.notes) {
			if (!isRecord(item) || typeof item.note !== "string") continue;
			const key = typeof item.option === "string" ? item.option : undefined;
			const list = notes.get(key) ?? [];
			list.push(clean(item.note));
			notes.set(key, list);
		}
	const choices: Choice[] = [];
	const offered = Array.isArray(row.options) && row.options.length ? row.options : [...selected];
	for (const option of offered) {
		const label = typeof option === "string" ? option : isRecord(option) ? option.label : undefined;
		if (typeof label !== "string") continue;
		const description =
			isRecord(option) && typeof option.description === "string" ? clean(option.description.trim()) : undefined;
		choices.push({ label: clean(label), description, selected: selected.has(label), notes: notes.get(label) ?? [] });
	}
	return {
		id: grouped ? oneLine(typeof row.id === "string" ? row.id : "?") : undefined,
		question: typeof row.question === "string" ? clean(row.question) : "",
		multi: row.multi === true,
		choices,
		custom,
		otherNotes: notes.get(undefined) ?? [],
		timedOut: row.timedOut === true,
		cancelled: !pending && !selected.size && custom === undefined && !notes.size,
	};
}

function callQuestions(args: AskArgs | undefined): AskQuestionView[] {
	let raw = args?.questions;
	if (typeof raw === "string") {
		try {
			raw = JSON.parse(raw);
		} catch {
			raw = undefined;
		}
	}
	if (Array.isArray(raw)) return raw.filter(isRecord).map(row => questionView(row, true, true));
	return args && typeof args.question === "string" ? [questionView({ ...args }, false, true)] : [];
}

function TypedSection({ row }: { row: AskQuestionView }): JSXNode {
	return (
		<section>
			<md text={row.question} />
			{row.cancelled ? (
				<text text={t("tools.ask.cancelled")} tone="warning" />
			) : (
				<>
					{row.choices.map(choice => (
						<col>
							<row role={choice.selected ? "omp.tool.answer" : "omp.tool.answer.off"}>
								{choice.selected && <icon name="check" tone="success" />}
								<text spans={[{ t: choice.label, s: choice.selected ? "toolOutput" : "muted" }]} wrap="word" />
							</row>
							{choice.notes.map(note => (
								<text text={choice.label + ": " + note} role="omp.tool.answer.note" wrap="word" />
							))}
						</col>
					))}
					{row.custom !== undefined && (
						<row role="omp.tool.answer">
							<icon name="check" tone="success" />
							<text text={row.custom} wrap="word" />
						</row>
					)}
					{row.otherNotes.map(note => (
						<text text={t("tools.ask.other") + ": " + note} role="omp.tool.answer.note" wrap="word" />
					))}
				</>
			)}
			{row.timedOut && <text text={t("tools.ask.auto_selected")} role="omp.tool.notice" />}
		</section>
	);
}

function AnswerSection(props: {
	readonly question: string;
	readonly shown: string;
	readonly notes: readonly (OptionNote | string)[];
	readonly nodeKey: string;
}): JSXNode {
	return (
		<section key={props.nodeKey}>
			<text spans={[{ t: oneLine(props.question) }]} wrap="word" />
			{props.shown ? (
				<row gap="sm" align="baseline" role="omp.tool.answer">
					<icon name="check" tone="success" />
					<text spans={[{ t: props.shown, s: "toolOutput" }]} wrap="word" />
				</row>
			) : (
				<text spans={[{ t: NO_ANSWER, s: "dim" }]} role="omp.tool.answer.off" />
			)}
			{props.notes.map(note => (
				<text
					spans={
						typeof note === "string"
							? [{ t: note, s: "em" }]
							: [
									{ t: "✎ ", s: "dim" },
									{ t: `${oneLine(note.option)}: ${clean(note.text)}`, s: "em" },
								]
					}
					wrap="word"
					role="omp.tool.answer.note"
				/>
			))}
		</section>
	);
}

export const askPresenter: ToolPresenter<AskArgs, AskDetails> = {
	merge: true,
	call(args): ToolView {
		const rows = args?.html === undefined ? callQuestions(args) : undefined;
		const questions = rows ? rows.map(row => row.question) : namedQuestions(argsForm(args));
		return {
			head: askHead(questions[0], questions.length > 1 ? formatCount("field", questions.length) : undefined),
			inline: true,
			body: <text spans={[{ t: t("tools.ask.waiting"), s: "muted" }]} />,
			term: { look: "ask", questions: rows, pending: true } satisfies AskTerm,
		};
	},
	result(result, _state, args): ToolView {
		const details = result.details;
		if (args?.html === undefined && details && details.answers === undefined) {
			if (details.chatRedirect) {
				const redirect = Array.isArray(details.questions)
					? details.questions.filter(x => typeof x === "string").map(clean)
					: [];
				return {
					head: askHead(redirect[0] ?? callQuestions(args)[0]?.question, t("tools.ask.chat_redirect")),
					tone: "info",
					body: redirect.map(question => <md text={question} />),
					term: { look: "ask", redirect } satisfies AskTerm,
				};
			}
			const grouped = Array.isArray(details.results) && details.results.length > 0;
			const raw = grouped && Array.isArray(details.results) ? details.results : [details];
			const rows = raw.flatMap(row =>
				isRecord(row) && typeof row.question === "string" ? [questionView(row, grouped, false)] : [],
			);
			if (rows.length)
				return {
					head: askHead(rows[0]?.question, rows.length > 1 ? formatCount("question", rows.length) : undefined),
					...(rows.every(row => row.cancelled) ? { tone: "warning" as const } : {}),
					body: rows.map(row => <TypedSection row={row} />),
					term: { look: "ask", questions: rows } satisfies AskTerm,
				};
		}
		const answers = detailsAnswers(result.details);
		const form = argsForm(args);
		if (!answers) {
			const fallback = clean(resultText(result));
			const first = result.content[0];
			return {
				head: askHead(callQuestions(args)[0]?.question ?? namedQuestions(form)[0]),
				tone: "warning",
				...(fallback ? { body: <NoteText text={fallback} /> } : {}),
				term: {
					look: "ask",
					fallback: first?.type === "text" && first.text ? clean(first.text) : "",
				} satisfies AskTerm,
			};
		}
		const notes = detailsNotes(result.details);
		const passwords = passwordNames(form);
		const timedOut = result.details?.timedOut === true;
		const notesOf = (answer: FormAnswer): OptionNote[] =>
			notes.filter(note => note.name === answer.name && note.question === answer.question);
		return {
			head: askHead(answers[0]?.question, answers.length > 1 ? formatCount("question", answers.length) : undefined),
			...(timedOut ? { tone: "warning" as const } : {}),
			body: [
				answers.map((answer, index) => (
					<AnswerSection
						nodeKey={String(index)}
						question={answer.question}
						shown={answerShown(answer, passwords)}
						notes={notesOf(answer)}
					/>
				)),
				timedOut && <text spans={[{ t: TIMED_OUT_NOTE, s: "muted" }]} wrap="word" role="omp.tool.notice" />,
			],
			term: {
				look: "ask",
				timedOut,
				answers: answers.map(answer => ({
					question: oneLine(answer.question),
					shown: answerShown(answer, passwords),
					notes: notesOf(answer).map(note => `✎ ${oneLine(note.option)}: ${oneLine(note.text)}`),
				})),
			} satisfies AskTerm,
		};
	},
};

registerToolPresenter("ask", askPresenter);
