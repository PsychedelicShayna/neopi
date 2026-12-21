/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Prompt history search: past prompts, newest first, filtered as you type
 * (each word must appear), with query hits marked. Enter confirms the field;
 * Enter in the list inserts a prompt. Delete removes an entry only in the list.
 *
 * When the host gives a scheduler, query edits search after a quiet period;
 * navigation and picks run a pending search first so they act on the
 * current query's results.
 */
import { batch, onCleanup, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { shortenHome } from "@oh-my-pi/pi-tui/text/sanitize";
import type { TspPickerAction, TspPickerItem } from "@oh-my-pi/pi-wire";
import "../../styles/pickers/history";
import type { HistoryLookTerm } from "../../styles/pickers/history";
import { tokenHits } from "../../styles/pickers/common";
import { editLine, type LineState } from "../settings/line-edit";
import { pickerAge, pickerDate } from "./format";
import { PICKER_KEY, pickerAction } from "./select-sheet";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { cancelKbd, confirmKbd } from "../../keys/hints";
import { PICKER_MAX_ROWS, scrollWindow } from "@oh-my-pi/pi-tui/term/painters/picker";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { menuHelpLines } from "../../keys/menu-hints";

/** A past prompt the search shows. */
export interface HistorySearchEntry {
	readonly id: number;
	readonly prompt: string;
	/** Unix seconds of its latest submission. */
	readonly created_at: number;
	readonly cwd?: string;
}

/** Searchable prompt history. */
export interface HistorySource {
	search(query: string, limit: number): readonly HistorySearchEntry[];
	getRecent(limit: number): readonly HistorySearchEntry[];
	delete(id: number): void;
}

export interface HistoryNavigation {
	readonly field: LineState;
	readonly confirmed: LineState;
	readonly editing: boolean;
	readonly selected: string | null;
	readonly top?: number;
}

export interface HistorySearchProps {
	readonly source: HistorySource;
	readonly vim?: boolean;
	readonly initial?: HistoryNavigation;
	onLeave?(state: HistoryNavigation): void;
	onSelect(prompt: string): void;
	onCancel(): void;
	/** The clock ages are measured against (default `Date.now`). */
	now?(): number;
	/** Run `search` after `ms` of quiet; returns its cancel. Absent: every edit searches at once. */
	schedule?(search: () => void, ms: number): () => void;
}

const RESULT_LIMIT = 100;
const DEBOUNCE_MS = 100;
const normalizedQuery = (raw: string) => compileMenuRegex(raw) ? raw : raw.trim();

/** Query words as the history store splits them. */
function queryTokens(query: string): string[] {
	if (compileMenuRegex(query)) return [];
	return query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(token => token.length > 0);
}

/** A key-path safe id stable across queries (prompts may hold `/` and newlines). */
function entryKey(entry: HistorySearchEntry): string {
	return `${entry.created_at}-${Bun.hash(entry.prompt).toString(36)}`;
}

/** List navigation for the picker widget after leaving the field. */
const NAVIGATION: Readonly<Record<string, true>> = {
	up: true,
	down: true,
	pageUp: true,
	pageDown: true,
	home: true,
	end: true,
	enter: true,
};

export function HistorySearch(props: HistorySearchProps): JSXNode {
	const now = (): number => props.now?.() ?? Date.now();
	const line = signal<LineState>(props.initial?.field ?? { text: "", cursor: 0 });
	const editing = signal(props.initial?.editing ?? true);
	const top = signal<number | undefined>(undefined);
	const help = signal(false);
	const queryError = () => compileMenuRegex(line().text)?.error;
	const actions = (): TspPickerAction[] => [
		pickerAction("insert", t("overlays.history_search.history_search_insert"), confirmKbd(), { primary: true }),
		pickerAction("close", t(editing() ? "tui.picker.back_to_list" : "tui.picker.close"), cancelKbd(), { end: true }),
	];
	let confirmed = props.initial?.confirmed ?? line();
	let pendingG = false;
	const results = signal<readonly HistorySearchEntry[]>([]);
	/** The trimmed query `results` belong to. */
	const resultsQuery = signal("");
	const selected = signal<string | null>(null);
	let cancelPending: (() => void) | undefined;

	const update = (): void => {
		cancelPending?.();
		cancelPending = undefined;
		const query = normalizedQuery(line().text);
		const found = queryError() ? [] : query ? props.source.search(query, RESULT_LIMIT) : props.source.getRecent(RESULT_LIMIT);
		batch(() => {
			resultsQuery.set(query);
			results.set(found);
			top.set(undefined);
			selected.set(found[0] ? entryKey(found[0]) : null);
		});
	};
	const flush = (): void => {
		if (cancelPending) update();
	};
	const schedule = (): void => {
		const query = normalizedQuery(line().text);
		if (query === resultsQuery()) {
			cancelPending?.();
			cancelPending = undefined;
			return;
		}
		if (!query || !props.schedule || queryError()) {
			update();
			return;
		}
		cancelPending?.();
		cancelPending = props.schedule(() => {
			cancelPending = undefined;
			update();
		}, DEBOUNCE_MS);
	};
	update();

	const entryById = (id: string): HistorySearchEntry | undefined => results().find(entry => entryKey(entry) === id);
	if (props.initial?.selected && entryById(props.initial.selected)) {
		selected.set(props.initial.selected);
		top.set(props.initial.top);
	}
	onCleanup(() => {
		cancelPending?.();
		props.onLeave?.({ field: line(), confirmed, editing: editing(), selected: selected(), top: top() });
	});
	const insert = (): void => {
		flush();
		const entry = entryById(selected() ?? "");
		if (entry) {
			cancelPending?.();
			props.onSelect(entry.prompt);
		}
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return true;
		if (help() || (!editing() && key.text === "?")) {
			help.set(!help());
			pendingG = false;
			return true;
		}
		if (editing()) {
			if (key.id === "ctrl+c" || (!key.text && matchesSelectCancel(key))) {
				if (key.id === "ctrl+c") confirmed = { text: "", cursor: 0 };
				line.set(confirmed);
				editing.set(false);
				update();
			} else if (!key.text && (selectKeyId(key) === "enter" || key.id === "tab")) {
				if (queryError()) return true;
				confirmed = line();
				editing.set(false);
				flush();
			} else {
				const next = editLine(line(), key);
				if (next) {
					line.set(next);
					schedule();
				}
			}
			return true;
		}
		if (getKeybindings().matches(key, "tui.select.search") || getKeybindings().matches(key, "tui.select.nextContext") || getKeybindings().matches(key, "tui.select.prevContext")) {
			editing.set(true);
			pendingG = false;
			return true;
		}
		if (matchesSelectCancel(key)) {
			if (line().text && key.id !== "ctrl+c") {
				confirmed = { text: "", cursor: 0 };
				line.set(confirmed);
				update();
			} else {
				cancelPending?.();
				props.onCancel();
			}
			return true;
		}
		if (getKeybindings().matches(key, "tui.select.toggle")) { insert(); return true; }
		if (props.vim) {
			const id = key.text || key.id;
			const first = id === "g" && pendingG;
			pendingG = id === "g" && !pendingG;
			if (pendingG) return true;
			const rows = results();
			const index = rows.findIndex(row => entryKey(row) === selected());
			if (id === "ctrl+e" || id === "ctrl+y") {
				const start = top() ?? scrollWindow(rows.length, index, PICKER_MAX_ROWS).start;
				top.set(Math.max(0, Math.min(rows.length - PICKER_MAX_ROWS, start + (id === "ctrl+e" ? 1 : -1))));
				return true;
			}
			const half = Math.max(1, Math.floor(PICKER_MAX_ROWS / 2));
			const target = first ? 0 : id === "G" ? rows.length - 1 : id === "j" ? index + 1 : id === "k" ? index - 1
				: id === "ctrl+d" ? index + half : id === "ctrl+u" ? index - half : undefined;
			if (target !== undefined) {
				const entry = rows[Math.max(0, Math.min(rows.length - 1, target))];
				if (entry) selected.set(entryKey(entry));
				top.set(undefined);
				return true;
			}
		}
		if (NAVIGATION[selectKeyId(key)]) {
			// The widget moves through (or picks from) the current query's results.
			flush();
			return false;
		}
		if (key.id === "delete") {
			flush();
			const entry = entryById(selected() ?? "");
			if (entry) {
				props.source.delete(entry.id);
				update();
			}
			return true;
		}
		return true;
	};

	const items = (): TspPickerItem[] => {
		const tokens = queryTokens(resultsQuery());
		const at = now();
		return results().map(entry => {
			const label = entry.prompt.trim().split("\n", 1)[0]!.replace(/\s+/g, " ").trim();
			const hits = tokenHits(label, tokens);
			return {
				id: entryKey(entry),
				label,
				...(entry.cwd ? { detail: shortenHome(entry.cwd) } : {}),
				facts: { when: pickerAge(entry.created_at * 1000, at) },
				...(hits.length > 0 ? { hits } : {}),
				title: pickerDate(entry.created_at * 1000),
			};
		});
	};
	const term = (): HistoryLookTerm => {
		const prompts: Record<string, string> = {};
		for (const entry of results()) prompts[entryKey(entry)] = entry.prompt.replace(/\s+/g, " ").trim();
		const query = resultsQuery();
		return {
			look: "omp.history",
			title: t("overlays.history_search.history_search_title"),
			field: line(),
			help: help() ? menuHelpLines("jk gg/G C-u d e y") : undefined,
			error: queryError(),
			editing: editing(),
			top: top(),
			prompts,
			tokens: queryTokens(query),
			searched: query.length > 0,
			wrap: false,
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={() => t("overlays.history_search.history_search_title")}
				icon="history"
				subtitle={() => help() ? menuHelpLines("jk gg/G C-u d e y").join(" · ") : queryError()}
				noun="prompts"
				size="md"
				layout="rows"
				preview="none"
				query={() => line().text}
				cursor={() => line().cursor}
				placeholder={() => t("overlays.history_search.history_search_placeholder")}
				columns={[{ id: "when", format: "time" }]}
				items={items}
				selected={selected}
				empty={() => resultsQuery() ? t("overlays.history_search.history_search_no_matches") : t("overlays.history_search.history_search_empty")}
				actions={actions}
				term={term}
				onKey={onKey}
				onSelect={id => {
					if (help()) return;
					flush();
					top.set(undefined);
					if (entryById(id)) selected.set(id);
				}}
				onActivate={id => {
					if (help()) return;
					flush();
					const entry = entryById(id);
					if (!entry) return;
					selected.set(id);
					props.onSelect(entry.prompt);
				}}
				onAction={act => {
					if (help()) { help.set(false); return; }
					if (act === "close") {
						onKey({ kind: "press", id: "escape", raw: "\x1b" });
					} else if (act === "insert") insert();
					else if (act === "clear") {
						confirmed = { text: "", cursor: 0 };
						line.set(confirmed);
						update();
					}
				}}
			/>
		</col>
	);
}
