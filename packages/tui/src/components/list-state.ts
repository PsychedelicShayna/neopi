import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { stripEscapes } from "../text/ansi";

function plainLine(text: string): string {
	return sanitizeText(stripEscapes(text)).replace(/\s+/g, " ").trim();
}

/** When the source is not ready, the row count cannot explain the absence of choices. */
export type ListSourceState = { kind: "loading"; message?: string } | { kind: "error" | "unavailable"; reason: string };

export interface ListState {
	kind: "empty" | "noMatches" | "error" | "unavailable" | "loading";
	text: string;
}

interface ListStateInput {
	sourceCount: number;
	visibleCount: number;
	filtered?: boolean;
	/** The error from the current draft, even if the search retains its last valid results. */
	filterError?: string;
	source?: ListSourceState;
	/** Localized first-use guidance for this collection, where it has a creation path. */
	empty?: string;
	/** Localized recovery guidance for filters that do not clear with Escape. */
	noMatches?: string;
}

/** Status belongs to the list, never to a synthetic row or its selection. */
export function resolveListState(input: ListStateInput): ListState | undefined {
	const source = input.source;
	if (source?.kind === "loading") {
		return { kind: "loading", text: plainLine(source.message ?? t("tui.components.list.loading")) };
	}
	if (source?.kind === "error") {
		return { kind: "error", text: t("tui.components.list.error", { reason: plainLine(source.reason) }) };
	}
	if (source?.kind === "unavailable") {
		return { kind: "unavailable", text: t("tui.components.list.unavailable", { reason: plainLine(source.reason) }) };
	}
	if (input.filterError) {
		return { kind: "error", text: t("tui.components.search.invalid_regex", { error: plainLine(input.filterError) }) };
	}
	if (input.visibleCount > 0) return undefined;
	if (input.sourceCount > 0 && input.filtered) {
		return { kind: "noMatches", text: plainLine(input.noMatches ?? t("tui.components.list.no_matches")) };
	}
	return { kind: "empty", text: plainLine(input.empty ?? t("tui.components.search.no_items")) };
}

/** The wire picker has dedicated loading/error presentations; other messages explain zero visible rows. */
export function pickerListState(state: ListState | undefined): Pick<TspPickerProps, "state" | "message" | "empty"> {
	if (!state) return {};
	return state.kind === "loading" || state.kind === "error"
		? { state: state.kind, message: state.text }
		: { empty: state.text };
}
