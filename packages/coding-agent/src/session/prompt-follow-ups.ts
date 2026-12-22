/**
 * Follow-ups that must run after one prompt, in order (`PromptOptions.followUps`).
 *
 * They stay off the queue until their prompt reaches the agent: its run goes live, it lands
 * on a queue, or a local command finishes handling it. Until then no drain or other run can
 * deliver them ahead of it, and a prompt that never gets there hands them back with itself.
 * Reserved entry ids (`PromptOptions.followUpEntryIds`) travel with them and are released
 * on hand-back.
 */
/** Dispatch/exclusion carry for one held follow-up; consumed only on actual release. */
export interface PromptFollowUpDispatch {
	onPromptDispatched?: () => void;
	excludeFileMentions?: readonly string[];
}

export class PromptFollowUps {
	readonly #texts: readonly string[];
	readonly #entryIds: readonly string[];
	readonly #enqueue: (
		texts: readonly string[],
		entryIds: readonly string[],
		dispatch: readonly (PromptFollowUpDispatch | undefined)[],
	) => void;
	readonly #dispatch: readonly (PromptFollowUpDispatch | undefined)[];
	readonly #releaseEntryIds: ((entryIds: readonly string[]) => void) | undefined;
	#state: "held" | "released" | "handedBack" = "held";

	constructor(
		texts: readonly string[],
		enqueue: (
			texts: readonly string[],
			entryIds: readonly string[],
			dispatch: readonly (PromptFollowUpDispatch | undefined)[],
		) => void,
		entryIds: readonly string[] = [],
		releaseEntryIds?: (entryIds: readonly string[]) => void,
		dispatch: readonly (PromptFollowUpDispatch | undefined)[] = [],
	) {
		this.#texts = texts;
		this.#enqueue = enqueue;
		this.#entryIds = entryIds;
		this.#releaseEntryIds = releaseEntryIds;
		this.#dispatch = dispatch;
	}

	/** The prompt reached the agent: queue the follow-ups behind it. */
	release(): void {
		if (this.#state !== "held") return;
		this.#state = "released";
		this.#enqueue(this.#texts, this.#entryIds, this.#dispatch);
	}

	/** True until the follow-ups are released or handed back. */
	get held(): boolean {
		return this.#state === "held";
	}

	/** The prompt never reached the agent: return the follow-ups, once; `[]` after release or a prior hand-back. */
	handBack(): string[] {
		if (this.#state !== "held") return [];
		this.#state = "handedBack";
		if (this.#entryIds.length > 0) this.#releaseEntryIds?.(this.#entryIds);
		return [...this.#texts];
	}
}
