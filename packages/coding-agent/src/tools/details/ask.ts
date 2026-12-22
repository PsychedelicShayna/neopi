import type { FormAnswer } from "../html-form/data";
import type { OptionNote } from "../html-form/data";
/** An annotation on a single answer row, selected or not. */
export interface AskItemNote {
	/** Offered option label; unset for the Other row. */
	option?: string;
	note: string;
}

/** Result for a single question */
export interface QuestionResult {
	id: string;
	question: string;
	options: string[];
	multi: boolean;
	selectedOptions: string[];
	customInput?: string;
	notes?: AskItemNote[];
	/** True when the answer was auto-selected because the dialog timed out. */
	timedOut?: boolean;
}

/** Answers and their notes (on options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to options (chosen or not) and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline submitted the form's current values instead of the user. */
	timedOut?: boolean;
	/** Multi-part question mode */
	results?: QuestionResult[];
	/** Chat redirect: the user chose "Chat about this" instead of answering. */
	chatRedirect?: boolean;
	/** Questions surfaced when chatRedirect is true. */
	questions?: string[];
}
