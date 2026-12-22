import { getLocale, type Locale, t } from "@oh-my-pi/pi-utils/i18n";
import {
	type Component,
	Container,
	FuzzyQuery,
	fuzzyLetterMask,
	FuzzyText,
	matchesKey,
	padding,
	replaceTabs,
	routeSgrMouseInput,
	type Input,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "../index";
import * as path from "node:path";
import { formatBytes, getProjectDir } from "@oh-my-pi/pi-utils";
import type { TspPickerGroup, TspPickerItem, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { compact, kv, md, node, span } from "../native/describe";
import {
	bindingKeys,
	picker,
	pickerAction,
	pickerAge,
	pickerDate,
	type PickerEvent,
	pickerEvent,
	pickerHits,
} from "../native/picker";
import type { DescribeContext, NativeChild, NativeNode, NativeScroll, NativeUiEvent } from "../native/node";
import { actionHint, hintsRow, type NativeHint, overlayCard } from "../native/overlay";
import { plainText } from "../native/spans";
import { compileMenuRegex } from "../menu-search";
import { theme } from "../theme/theme";
import { contentRowWidth, renderScrollableList } from "../chrome/selector-helpers";
import { matchesAppDismiss } from "../keybinding-matchers";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	menuScrollBy,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import { MenuHelp, menuHintLines } from "../components/menu-hints";
import { type ListSourceState, type ListState, pickerListState, resolveListState } from "../components/list-state";
/** Session lifecycle status presented by the picker. */
export type SessionSelectorStatus = "complete" | "interrupted" | "aborted" | "error" | "pending" | "unknown";

/** Session listing fields consumed by the picker. */
export interface SessionSelectorEntry {
	path: string;
	id: string;
	cwd: string;
	title?: string;
	modified: Date;
	created?: Date;
	size: number;
	firstMessage: string;
	allMessagesText: string;
	status?: SessionSelectorStatus;
	/** Path to the parent session when this one was forked. */
	parentSessionPath?: string;
}

export interface SessionListingResult<T extends SessionSelectorEntry = SessionSelectorEntry> {
	sessions: T[];
	/** A read failed; the rows that were successfully read are still valid. */
	readError?: string;
}

/**
 * One picker scope's rows, possibly in two passes: `sessions` show at once
 * (e.g. rows built from a title index), and `complete` settles with the full
 * listing that replaces them, keeping the query, the selected session, and
 * deletes/renames made meanwhile.
 */
export interface SessionListing<T extends SessionSelectorEntry = SessionSelectorEntry> extends SessionListingResult<T> {
	complete?: Promise<SessionListingResult<T>>;
}
import { shortenPath } from "../render/render-utils";
import { formTheme } from "../chrome/form-theme";
import { HookSelectorComponent } from "./hook-selector";
import { bottomBorder, OverlayPanel, row, topBorder } from "../chrome/overlay-box";
import { TextFormField } from "../components/form";
import { MenuSelection } from "../components/menu-selection";
import { formatKeyHint } from "../app-keybindings";
import { boundKeys, dismissKey } from "../chrome/keybinding-hints";
import { getKeybindings } from "../keybindings";

/**
 * Themed glyph + colored label for a session's lifecycle status, or `undefined`
 * when there is nothing useful to show (`unknown`/unset) so the metadata line
 * stays uncluttered. The glyph resolves through the active symbol preset
 * (nerdfont / unicode / ascii) via `theme.status.*`.
 */
function formatSessionStatus(status: SessionSelectorStatus | undefined): string | undefined {
	switch (status) {
		case "complete":
			return theme.fg(
				"success",
				t("overlays.session_selector.status_done_icon", { success: `${theme.status.success}` }),
			);
		case "interrupted":
			return theme.fg(
				"warning",
				t("overlays.session_selector.status_interrupted_icon", { warning: `${theme.status.warning}` }),
			);
		case "aborted":
			return theme.fg(
				"muted",
				t("overlays.session_selector.status_aborted_icon", { aborted: `${theme.status.aborted}` }),
			);
		case "error":
			return theme.fg("error", t("overlays.session_selector.status_error_icon", { error: `${theme.status.error}` }));
		case "pending":
			return theme.fg(
				"accent",
				t("overlays.session_selector.status_pending_icon", { pending: `${theme.status.pending}` }),
			);
		default:
			return undefined;
	}
}

/** Lifecycle status as one theme-colored span (native picker), mirroring {@link formatSessionStatus}. */
function sessionStatusSpan(status: SessionSelectorStatus | undefined): TspSpan | undefined {
	switch (status) {
		case "complete":
			return span(t("overlays.session_selector.status_done"), "success");
		case "interrupted":
			return span("interrupted", "warning");
		case "aborted":
			return span("aborted", "muted");
		case "error":
			return span("error", "error");
		case "pending":
			return span(t("overlays.session_selector.status_pending"), "accent");
		default:
			return undefined;
	}
}

/** Status dot tone of a session row in the native picker; none when the status is unknown. */
function sessionStatusTone(status: SessionSelectorStatus | undefined): TspTone | undefined {
	switch (status) {
		case "complete":
			return "success";
		case "interrupted":
			return "warning";
		case "aborted":
		case "error":
			return "error";
		case "pending":
			return "pending";
		default:
			return undefined;
	}
}

/** The name a session goes by: its title, else its first message on one line, else its id. */
function sessionLabel(session: SessionSelectorEntry): string {
	const title = session.title ? plainText(session.title).trim() : "";
	return title || plainText(session.firstMessage).replace(/\s+/g, " ").trim() || session.id;
}

/** Longest prompt or answer excerpt the native preview shows. */
const PREVIEW_EXCERPT_CHARS = 1200;
/** The preview follows the selection once it rests this long (holding ↓ doesn't flood the wire). */
const PREVIEW_SETTLE_MS = 60;
const DAY_MS = 86_400_000;
const PINNED_GROUP = {
	id: "pinned",
	get label() {
		return t("overlays.session_selector.pinned_group");
	},
};

/** Day group of a session's last modification, relative to local midnight today. */
function sessionDayGroup(modified: Date, startOfToday: number): { id: string; label: string } {
	const at = modified.getTime();
	if (at >= startOfToday) return { id: "today", label: t("overlays.session_selector.today") };
	if (at >= startOfToday - DAY_MS) return { id: "yesterday", label: t("overlays.session_selector.yesterday") };
	if (at >= startOfToday - 6 * DAY_MS) return { id: "week", label: t("overlays.session_selector.this_week") };
	return { id: "earlier", label: t("overlays.session_selector.earlier") };
}

/** A cwd as dim-prefix / strong-tail path spans. */
function cwdSpans(cwd: string): TspSpan[] {
	const short = shortenPath(cwd);
	const cut = short.lastIndexOf("/") + 1;
	return cut > 0 && cut < short.length
		? [span(short.slice(0, cut), "path dim"), span(short.slice(cut), "path")]
		: [span(short, "path")];
}

/**
 * The native preview of a session: its title, a fact grid, and the
 * conversation's first prompt (user tint) plus the tail of the rest as an
 * excerpt of the latest answer, both clipped to {@link PREVIEW_EXCERPT_CHARS}.
 */
function sessionPreview(session: SessionSelectorEntry, forkedFrom: string | undefined): NativeChild[] {
	const status = sessionStatusSpan(session.status);
	const created = session.created && !Number.isNaN(session.created.getTime()) ? session.created : undefined;
	const first = session.firstMessage.trim();
	const rest = session.allMessagesText.startsWith(session.firstMessage)
		? session.allMessagesText.slice(session.firstMessage.length).trim()
		: "";
	const conversation = compact([
		first.length > 0 &&
			md(first.length > PREVIEW_EXCERPT_CHARS ? `${first.slice(0, PREVIEW_EXCERPT_CHARS)}…` : first, {
				tone: "user",
			}),
		rest.length > 0 && md(rest.length > PREVIEW_EXCERPT_CHARS ? `…${rest.slice(-PREVIEW_EXCERPT_CHARS)}` : rest),
	]);
	return compact([
		node("text", { text: sessionLabel(session), role: "omp.picker.title" }),
		kv([
			[t("overlays.session_selector.folder"), session.cwd ? cwdSpans(session.cwd) : undefined],
			[t("overlays.session_selector.created"), created && pickerDate(created)],
			[t("overlays.session_selector.modified"), pickerDate(session.modified)],
			[t("overlays.session_selector.size"), formatBytes(session.size)],
			[t("overlays.session_selector.status"), status && [status]],
			[t("overlays.session_selector.forked_from"), forkedFrom],
		]),
		conversation.length > 0 && node("section", { head: t("overlays.session_selector.conversation") }, conversation),
	]);
}

/** BCP 47 tag from the POSIX locale variables (`LC_ALL`, then `LC_TIME`, then `LANG`), or `undefined` to use the runtime default. */
export function systemDateLocale(env: Readonly<Record<string, string | undefined>>): string | undefined {
	const raw = env.LC_ALL || env.LC_TIME || env.LANG;
	const tag = raw?.replace(/[.@].*$/, "").replace(/_/g, "-");
	if (!tag || tag === "C" || tag === "POSIX") return undefined;
	try {
		return Intl.DateTimeFormat.supportedLocalesOf(tag)[0];
	} catch {
		return undefined;
	}
}

const dateLocale = systemDateLocale(process.env);

/** Absolute dates of week-old sessions; `toLocaleDateString` goes through Intl on every call. */
const localeDateCache = new WeakMap<Date, { time: number; text: string }>();

/** Relative age of a session's last modification (`"3 hours ago"`), falling back to the date after a week. */
function formatSessionDate(date: Date): string {
	const time = date.getTime();
	const diffMs = Date.now() - time;
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return t("overlays.session_selector.just_now");
	if (diffMins < 60)
		return t("overlays.session_selector.minutes_ago", {
			diffMins: `${diffMins}`,
			plural: `${diffMins !== 1 ? "s" : ""}`,
		});
	if (diffHours < 24)
		return t("overlays.session_selector.hours_ago", {
			diffHours: `${diffHours}`,
			plural: `${diffHours !== 1 ? "s" : ""}`,
		});
	if (diffDays === 1) return t("overlays.session_selector.one_day_ago");
	if (diffDays < 7) return t("overlays.session_selector.days_ago", { diffDays: `${diffDays}` });

	const cached = localeDateCache.get(date);
	if (cached?.time === time) return cached.text;
	const text = date.toLocaleDateString(dateLocale);
	localeDateCache.set(date, { time, text });
	return text;
}

/** A cached native session item and the inputs it was built from. */
interface SessionItemMemo {
	node: NativeNode;
	date: string;
	pinned: boolean;
	current: boolean;
	showCwd: boolean;
}

/** Cached native item node on the session entry, rebuilt when its inputs change. */
const kNativeItem = Symbol("session.nativeItem");

interface NativeSessionInfo extends SessionSelectorEntry {
	[kNativeItem]?: SessionItemMemo;
}

/** The session picker's catalogue: one item per session in scope, and the inputs it was built from. */
interface SessionCatalogue {
	version: number;
	showCwd: boolean;
	currentPath: string | undefined;
	pinnedIds: ReadonlySet<string>;
	minute: number;
	items: readonly TspPickerItem[];
	byPath: ReadonlyMap<string, TspPickerItem>;
}

/** The session list's part of the picker props, plus the memo keys it was built from. */
interface SessionPickerView {
	items: readonly TspPickerItem[];
	itemsAdd?: readonly TspPickerItem[];
	version: number;
	query: string;
	/** Search caret (UTF-16 offset into `query`). */
	cursor: number;
	order: readonly (string | TspPickerGroup)[];
	hits?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
	selected: string | null;
	current: readonly string[];
	total: number;
}

/** An open delete confirmation: the session and the dialog's two answers. */
interface DeleteChoice<T extends SessionSelectorEntry> {
	session: T;
	confirm(): void;
	cancel(): void;
}

type SessionScope = "folder" | "all";

/** Transient error from a row operation, not a failure to list its scope. */
interface SessionPickerMessage {
	kind: "error";
	text: string;
}

const SCOPE_TABS: readonly { id: "folder" | "all"; label: string }[] = [
	{
		id: "folder",
		get label() {
			return t("overlays.session_selector.current_folder_tab");
		},
	},
	{
		id: "all",
		get label() {
			return t("overlays.session_selector.all_projects_tab");
		},
	},
];

/** Returns the IDs of sessions whose recorded prompts match a query, best first. */
export type SessionHistoryMatcher = (query: string) => string[];

function sessionSearchText(session: SessionSelectorEntry): string {
	const parts = [
		session.id,
		session.title ?? "",
		session.cwd ?? "",
		session.firstMessage ?? "",
		session.allMessagesText,
		session.path,
	];
	return parts.filter(Boolean).join(" ");
}

/**
 * Lowercased per-session search haystack, built once and cached on the
 * {@link SessionSelectorEntry} itself (so it dies with the listing that produced it).
 * Rebuilding it per keystroke — a ~4KB string join plus `toLowerCase` per
 * session — was one of the costs that made resume search visibly lag.
 *
 * Only the string is cached. A prebuilt fuzzy index (~60KB per 4KB session)
 * would cost hundreds of MB on multi-thousand-session listings, so fuzzy
 * indexes are built transiently per scan visit instead (see
 * {@link scoreFuzzySession} callers).
 */
const kSearchTextLower = Symbol("session.searchTextLower");
const kSearchTextRaw = Symbol("session.searchTextRaw");
const kSearchLetterMask = Symbol("session.searchLetterMask");

interface SearchableSessionInfo extends SessionSelectorEntry {
	[kSearchTextLower]?: string;
	[kSearchTextRaw]?: string;
	[kSearchLetterMask]?: number;
}

function sessionTextLower(session: SessionSelectorEntry): string {
	const tagged = session as SearchableSessionInfo;
	let textLower = tagged[kSearchTextLower];
	if (textLower === undefined) {
		textLower = sessionSearchText(session).toLowerCase();
		tagged[kSearchTextLower] = textLower;
	}
	return textLower;
}

/**
 * Cached {@link fuzzyLetterMask} of the haystack: checked against
 * {@link FuzzyQuery.requiredLetters} so sessions that cannot match skip the
 * transient fuzzy index entirely.
 */
function sessionLetterMask(session: SessionSelectorEntry): number {
	const tagged = session as SearchableSessionInfo;
	let mask = tagged[kSearchLetterMask];
	if (mask === undefined) {
		mask = fuzzyLetterMask(sessionTextLower(session));
		tagged[kSearchLetterMask] = mask;
	}
	return mask;
}

function sessionTextRaw(session: SessionSelectorEntry): string {
	const tagged = session as SearchableSessionInfo;
	return (tagged[kSearchTextRaw] ??= sessionSearchText(session));
}

/**
 * Set a session's title and drop the caches built from the old one: the
 * native row embeds it and the search haystack holds it, so the next describe
 * rebuilds the row and search matches the new title.
 */
function retitle(session: SessionSelectorEntry, title: string): void {
	session.title = title;
	delete (session as NativeSessionInfo)[kNativeItem];
	delete (session as SearchableSessionInfo)[kSearchTextLower];
	delete (session as SearchableSessionInfo)[kSearchTextRaw];
	delete (session as SearchableSessionInfo)[kSearchLetterMask];
}

function tokenizeSessionQuery(query: string): string[] {
	const trimmed = query.trim().toLowerCase();
	return trimmed ? trimmed.split(/\s+/) : [];
}

function compareSessionRecency(a: SessionSelectorEntry, b: SessionSelectorEntry): number {
	return b.modified.getTime() - a.modified.getTime();
}

const MIN_PURE_FUZZY_TOKEN_SCORE = -20;

/** One ranked search hit; `index` is the session's position in the unfiltered list (recency order). */
interface RankedSessionMatch<T extends SessionSelectorEntry = SessionSelectorEntry> {
	session: T;
	score: number;
	index: number;
}

/**
 * True when every query token appears verbatim in the haystack. Literal
 * matches rank purely by recency, so they skip fuzzy scoring entirely — a pure
 * fast path, not a semantic change: a contiguous substring of the lowercased
 * text always lies within one normalized word per query sub-token, so every
 * literal token also fuzzy-matches.
 */
function isLiteralMatch(textLower: string, tokens: string[]): boolean {
	for (const token of tokens) {
		if (!textLower.includes(token)) return false;
	}
	return true;
}

/**
 * Fuzzy-score one non-literal session against every query token. Returns
 * undefined when a token fails to match or the weakest token is pure-fuzzy
 * noise. The caller builds `fuzzy` once per session visit so multi-token
 * queries share a single index.
 */
function scoreFuzzySession<T extends SessionSelectorEntry>(
	session: T,
	index: number,
	queries: readonly FuzzyQuery[],
	fuzzy: FuzzyText,
): RankedSessionMatch<T> | undefined {
	let score = 0;
	let worstTokenScore = Number.NEGATIVE_INFINITY;
	for (const query of queries) {
		const match = fuzzy.match(query);
		if (!match.matches) return undefined;
		score += match.score;
		worstTokenScore = Math.max(worstTokenScore, match.score);
	}
	if (worstTokenScore >= MIN_PURE_FUZZY_TOKEN_SCORE) return undefined;
	return { session, score, index };
}

/** Letters a session must contain to fuzzy-match every token ({@link FuzzyQuery.requiredLetters}). */
function requiredQueryLetters(queries: readonly FuzzyQuery[]): number {
	let mask = 0;
	for (const query of queries) mask |= query.requiredLetters;
	return mask;
}

function compareLiteralRank(a: RankedSessionMatch, b: RankedSessionMatch): number {
	return compareSessionRecency(a.session, b.session) || a.index - b.index;
}

function compareFuzzyRank(a: RankedSessionMatch, b: RankedSessionMatch): number {
	return a.score - b.score || compareSessionRecency(a.session, b.session) || a.index - b.index;
}

/** Exact titles lead partial titles; other matches retain their existing order. */
function prioritizeTitleMatches<T extends SessionSelectorEntry>(
	sessions: T[],
	tokens: string[],
	literal: RankedSessionMatch<T>[],
): T[] {
	const query = tokens.join(" ");
	const exact: T[] = [];
	const partial: T[] = [];
	const titleMatches = new Set<T>();
	// Title hits are literal matches, already ranked by recency and source index.
	for (const { session } of literal) {
		const title = session.title?.trim().toLowerCase().replace(/\s+/g, " ");
		if (title === query) exact.push(session);
		else if (title && isLiteralMatch(title, tokens)) partial.push(session);
		else continue;
		titleMatches.add(session);
	}
	if (titleMatches.size === 0) return sessions;
	return [...exact, ...partial, ...sessions.filter(session => !titleMatches.has(session))];
}

/**
 * Filter and rank session picker search results.
 *
 * Exact and partial title matches lead. Other literal matches rank by recency
 * rather than a slightly better fuzzy position match. Pure fuzzy/acronym
 * matches still sort by fuzzy score after literal matches, but weak pure
 * fuzzy tokens are dropped as noise.
 *
 * This is the synchronous reference implementation; {@link SessionList} runs
 * the same primitives incrementally so huge listings never block a keystroke.
 */
export function rankSessionSearchMatches<T extends SessionSelectorEntry>(allSessions: T[], query: string): T[] {
	const regex = compileMenuRegex(query);
	if (regex) return regex.regex ? allSessions.filter(session => regex.regex!.test(sessionTextRaw(session))) : [];
	const tokens = tokenizeSessionQuery(query);
	if (tokens.length === 0) return allSessions;

	const literal: RankedSessionMatch<T>[] = [];
	const fuzzyMatches: RankedSessionMatch<T>[] = [];
	const queries = tokens.map(token => new FuzzyQuery(token));
	const queryMask = requiredQueryLetters(queries);
	for (let index = 0; index < allSessions.length; index++) {
		const session = allSessions[index]!;
		const textLower = sessionTextLower(session);
		if (isLiteralMatch(textLower, tokens)) {
			literal.push({ session, score: 0, index });
			continue;
		}
		if ((sessionLetterMask(session) & queryMask) !== queryMask) continue;
		const match = scoreFuzzySession(session, index, queries, new FuzzyText(textLower));
		if (match) fuzzyMatches.push(match);
	}

	literal.sort(compareLiteralRank);
	fuzzyMatches.sort(compareFuzzyRank);
	const out: T[] = [];
	for (const match of literal) out.push(match.session);
	for (const match of fuzzyMatches) out.push(match.session);
	return prioritizeTitleMatches(out, tokens, literal);
}

/**
 * Combine metadata matches with prompt-history matches for ranking, using both
 * signals rather than replacing one with the other.
 *
 * - `fuzzy` is the ordered metadata/session-text result.
 * - `historyIds` are session IDs whose recorded prompts matched the query,
 *   ordered by prompt-history rank (typically newest matching prompt first); duplicates are tolerated.
 *
 * Ranking: prompt-history matches lead in history order, then remaining
 * metadata matches keep their existing order. A metadata match is never dropped,
 * and history matches not present in `allSessions` (e.g. deleted or out-of-scope
 * sessions) are ignored since they cannot be resumed from here.
 */
export function mergeSessionRanking<T extends SessionSelectorEntry>(
	allSessions: T[],
	fuzzy: T[],
	historyIds: string[],
): T[] {
	if (historyIds.length === 0) return fuzzy;

	const sessionsById = new Map<string, T>();
	for (const session of allSessions) {
		if (!sessionsById.has(session.id)) sessionsById.set(session.id, session);
	}

	const historyMatches: T[] = [];
	const historyPaths = new Set<string>();
	for (const id of historyIds) {
		const session = sessionsById.get(id);
		if (!session || historyPaths.has(session.path)) continue;
		historyMatches.push(session);
		historyPaths.add(session.path);
	}
	if (historyMatches.length === 0) return fuzzy;

	const metadataOnly = fuzzy.filter(session => !historyPaths.has(session.path));
	return [...historyMatches, ...metadataOnly];
}

/**
 * Delay before the prompt-history DB is consulted for the current query.
 * History matching hits SQLite synchronously (an FTS lookup plus a LIKE scan
 * over every stored prompt — tens to hundreds of ms on a year-old database),
 * so it must never run per keystroke: fuzzy results render immediately and
 * the history merge lands once typing pauses.
 */
const HISTORY_MERGE_DEBOUNCE_MS = 150;
/**
 * Minimum query length for history augmentation. A single character matches
 * essentially every stored prompt — the most expensive FTS prefix to expand —
 * and only reorders the recency-ranked list by noise.
 */
const HISTORY_MERGE_MIN_QUERY = 2;

/**
 * Sessions fuzzy-scored synchronously inside the keystroke itself. Small
 * listings finish within it, keeping the complete-in-one-frame behavior;
 * anything left spills into async chunks. A fuzzy visit costs ~100µs (index
 * build over the ≤4KB per-session corpus dominates), so 100 visits ≈ 10ms —
 * about one frame. Counts rather than a deadline keep chunk boundaries
 * deterministic (and testable under fake timers).
 */
const FUZZY_SCAN_INLINE_COUNT = 100;
/**
 * Sessions fuzzy-scored per async chunk (~15ms). Each chunk yields back to
 * the event loop so the next keystroke is never blocked behind a long scan; a
 * new query bumps the scan generation and orphans pending chunks.
 */
const FUZZY_SCAN_CHUNK_COUNT = 150;

/**
 * Idle time (ms) a Delete press needs after the previous Delete/Backspace before it may delete a
 * session. Held-key auto-repeat that empties the filter keeps refreshing the stamp, so it cannot
 * roll over into a delete request; the user has to release the key and press Delete again.
 */
export const SESSION_DELETE_REARM_MS = 500;

/**
 * Custom session list component with multi-line items and search
 */
class SessionList<T extends SessionSelectorEntry> implements Component {
	#menu: MenuSelection<T>;
	// Maps a 0-based line within this list's own render to a filtered-session
	// index, or undefined for chrome rows (search line, blanks, scrollbar gap).
	// Rebuilt every render so the picker's mouse hit-testing tracks the live
	// scroll window. Only consulted while the picker holds the alternate screen
	// (where the overlay enables mouse tracking and paints from screen row 0).
	#hitRows: (number | undefined)[] = [];
	#hitRowsVersion = -1;
	readonly #searchInput: Input;
	readonly #search = new MenuSearchField();
	readonly #keys = new MenuKeyReader();
	readonly #viewport = new MenuViewport();
	#nativeScroll: NativeScroll | undefined;
	#restoredSelected: string | undefined;
	onSelect?: (session: T) => void;
	onCancel?: () => void;
	onToggleScope?: () => void;
	// Snapshot of the live terminal-row getter; the visible window is derived
	// from it per render so the picker fits the viewport (and adapts to resize).
	readonly #getTerminalRows: () => number;

	onDeleteRequest?: (session: T) => void;
	/** Monotonic time of the last Delete/Backspace press, for {@link SESSION_DELETE_REARM_MS}. */
	#lastEraseKeyAt = Number.NEGATIVE_INFINITY;
	onRenameRequest?: (session: T) => void;
	onPinRequest?: (session: T, pinned: boolean) => void;

	#allSessions: T[];
	#showCwd: boolean;
	#pinnedIds: ReadonlySet<string>;
	readonly #getCurrentSessionPath: () => string | undefined;
	readonly #historyMatcher?: SessionHistoryMatcher;
	#historyMergeTimer: NodeJS.Timeout | undefined;
	/** Re-render hook for async list updates (fuzzy scan completion, history merge). */
	onRequestRender?: () => void;

	// ── Incremental search state ──────────────────────────────────────────
	// The menu's visible list is always composed from these three inputs (see
	// #composeFiltered), so a late-finishing fuzzy scan and the debounced
	// history merge can land in any order without clobbering each other.
	/** Recency-ranked sessions whose text contains every query token verbatim. */
	#literalRanked: RankedSessionMatch<T>[] = [];
	/** Score-ranked fuzzy-only matches, appended by scan chunks. */
	#fuzzyRanked: RankedSessionMatch<T>[] = [];
	/** Prompt-history session IDs for the current query, once the merge landed. */
	#historyIds: string[] = [];
	/** Invalidates in-flight scan chunks when the query or dataset changes. */
	#scanGeneration = 0;
	#scanTimer: NodeJS.Timeout | undefined;
	/**
	 * True once the user moved the selection for the current query; blocks the
	 * history merge from reordering the list under their cursor. (The fuzzy scan
	 * only appends below the literal group, which never shifts existing rows.)
	 */
	#selectionMoved = false;
	/** True after a nonempty query; empty refilter restores current only then. */
	#hadFilterQuery = false;
	/** Last query passed to {@link #filterSessions}; same-query refilter keeps the index. */
	#lastFilterQuery = "";
	/** Bumped whenever the visible session set may have changed (native memo key). */
	#itemsVersion = 0;
	/** Per-row line heights of the visible list for the ANSI window, reused until the set changes. */
	#rowHeights: { items: readonly T[]; length: number; version: number; heights: readonly number[] } | undefined;
	#itemsNative:
		| { version: number; showCwd: boolean; currentPath: string | undefined; items: NativeNode[] }
		| undefined;
	#listNative:
		| {
				items: readonly NativeNode[];
				selected: string | undefined;
				query: string;
				focused: boolean;
				scroll: NativeScroll | undefined;
				node: NativeNode;
		  }
		| undefined;
	/** Bumped when the session set itself changes (scope switch, delete): the picker catalogue's memo key. */
	#datasetVersion = 0;
	/** The picker catalogue (every session in scope), rebuilt only when the set, markers or minute change. */
	#pickerCatalogue: SessionCatalogue | undefined;
	/** Paths upserted through `itemsAdd` (history badges) since the catalogue was last sent. */
	#pickerPatched = new Set<string>();
	#pickerPatch: { catalogue: readonly TspPickerItem[]; flagged: string; add: readonly TspPickerItem[] } | undefined;
	#pickerView: SessionPickerView | undefined;

	constructor(
		sessions: T[],
		showCwd = false,
		historyMatcher?: SessionHistoryMatcher,
		getTerminalRows: () => number = () => 24,
		pinnedIds: ReadonlySet<string> = new Set(),
		currentSessionPath?: string | (() => string | undefined),
	) {
		this.#getTerminalRows = getTerminalRows;
		this.#allSessions = sessions;
		this.#showCwd = showCwd;
		this.#pinnedIds = pinnedIds;
		this.#getCurrentSessionPath =
			typeof currentSessionPath === "function" ? currentSessionPath : () => currentSessionPath;
		this.#historyMatcher = historyMatcher;
		this.#menu = new MenuSelection<T>(this.#pinnedFirst(sessions), {
			getKey: session => session.path,
			getSearchText: sessionSearchText,
		});
		this.#selectCurrentSession();
		this.#searchInput = this.#search.input;
	}

	get filterFocused(): boolean {
		return this.#search.focused;
	}

	navigationSnapshot(): unknown {
		return {
			search: this.#search.navigationSnapshot(),
			selected: this.#restoredSelected ?? this.#menu.selectedKey,
			order: this.#menu.visibleItems.map(session => session.path),
			historyIds: this.#historyIds,
			top: this.#viewport.top,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as {
			search?: unknown;
			selected?: string;
			order?: string[];
			historyIds?: string[];
			top?: MenuViewportPosition | number;
		};
		this.dispose();
		this.#search.restoreNavigation(state.search);
		this.#restoredSelected = typeof state.selected === "string" ? state.selected : undefined;
		this.#filterSessions(this.#search.query);
		if (Array.isArray(state.historyIds)) this.#historyIds = state.historyIds;
		if (Array.isArray(state.order) && !this.filterError) {
			const byPath = new Map(this.#allSessions.map(session => [session.path, session]));
			const ordered: T[] = [];
			for (const path of state.order) {
				const session = byPath.get(path);
				if (session) {
					ordered.push(session);
					byPath.delete(path);
				}
			}
			// Keep saved history-only hits, then include newly discovered matches.
			for (const session of this.#menu.visibleItems) {
				if (byPath.delete(session.path)) ordered.push(session);
			}
			this.#menu.setItems(ordered, this.#restoredSelected);
			this.#itemsVersion++;
		} else if (this.#restoredSelected) this.#menu.setSelectedKey(this.#restoredSelected);
		this.#selectionMoved = true;
		this.#viewport.setTop(state.top);
		this.#nativeScroll = undefined;
		this.#keys.reset();
	}

	escape(): void {
		if (this.#search.focused || this.#search.value) {
			this.#search.setValue("");
			this.#search.focused = false;
			this.#filterSessions("");
		} else this.onCancel?.();
		this.#keys.reset();
	}

	/**
	 * Session-row line budget for one render, sized so the whole picker fits
	 * the current viewport instead of pushing its header/search off the top.
	 *
	 * Chrome (7) is the panel's top border, one spacer, the list's search line
	 * and its blank, and the pinned footer minus its leading blank (hint,
	 * blank, bottom border) — the last visible session's separator blank is
	 * never rendered, so the footer's own blank stands in for it. The reserve
	 * covers below-editor hook widgets / cursor. The floor of 8 always admits
	 * two titled sessions (the tallest item at 4 lines: title + preview +
	 * metadata + separator).
	 */
	#lineBudget(): number {
		const CHROME = 7;
		const RESERVE = 1;
		return Math.max(8, this.#getTerminalRows() - CHROME - RESERVE);
	}

	/** Focus the live session when it is in the visible list. */
	#selectCurrentSession(): void {
		const currentPath = this.#getCurrentSessionPath();
		if (!currentPath) return;
		const index = this.#menu.visibleItems.findIndex(s => s.path === currentPath);
		if (index >= 0) this.#menu.setSelectedIndex(index);
	}

	/**
	 * Swap in the complete listing of the shown scope (a scan that finished
	 * after the picker opened), keeping the query and the selected session:
	 * rows arriving above the cursor never move it onto another session.
	 */
	refreshSessions(sessions: T[], showCwd: boolean): void {
		const selected = this.#menu.selectedItem?.path;
		const moved = this.#selectionMoved;
		this.#datasetVersion++;
		this.#allSessions = sessions;
		this.#showCwd = showCwd;
		this.#filterSessions(this.#search.query);
		if (selected !== undefined) this.#menu.setSelectedKey(selected);
		this.#selectionMoved = moved;
	}

	/** Replace the visible dataset, e.g. when toggling folder/all-projects scope. */
	setSessions(sessions: T[], showCwd: boolean, pinnedIds?: ReadonlySet<string>): void {
		this.#restoredSelected = undefined;
		this.#datasetVersion++;
		this.#allSessions = sessions;
		this.#showCwd = showCwd;
		if (pinnedIds !== undefined) this.#pinnedIds = pinnedIds;
		this.#menu.setSelectedIndex(0);
		this.#filterSessions(this.#search.query);
		this.#selectCurrentSession();
	}

	#filterSessions(query: string): void {
		this.#scanGeneration++;
		this.#itemsVersion++;
		this.#viewport.reveal();
		if (this.#scanTimer !== undefined) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = undefined;
		}
		this.#selectionMoved = false;
		this.#historyIds = [];
		this.#literalRanked = [];
		this.#fuzzyRanked = [];

		const regex = compileMenuRegex(query);
		if (regex) {
			const queryChanged = query !== this.#lastFilterQuery;
			this.#hadFilterQuery = true;
			this.#lastFilterQuery = query;
			this.#fuzzyRanked = rankSessionSearchMatches(this.#allSessions, query).map((session, index) => ({
				session,
				score: 0,
				index,
			}));
			this.#composeFiltered();
			if (queryChanged) this.#menu.setSelectedIndex(0);
			this.#scheduleHistoryMerge(query);
			return;
		}
		const tokens = tokenizeSessionQuery(query);
		const hadQuery = this.#hadFilterQuery;
		const queryChanged = query !== this.#lastFilterQuery;
		this.#hadFilterQuery = tokens.length > 0;
		this.#lastFilterQuery = query;
		if (tokens.length === 0) {
			const items = this.#pinnedFirst(this.#allSessions);
			const keepIndex = Math.min(this.#menu.selectedIndex, Math.max(0, items.length - 1));
			this.#menu.setItems(items, keepIndex >= 0 ? items[keepIndex]?.path : undefined);
			if (hadQuery) this.#selectCurrentSession();
			this.#scheduleHistoryMerge(query);
			return;
		}

		// Literal pass: one substring scan per token per session, synchronous so
		// every keystroke gets immediate recency-ranked feedback regardless of
		// listing size.
		const literal: RankedSessionMatch<T>[] = [];
		const rest: number[] = [];
		const all = this.#allSessions;
		for (let index = 0; index < all.length; index++) {
			if (isLiteralMatch(sessionTextLower(all[index]!), tokens)) {
				literal.push({ session: all[index]!, score: 0, index });
			} else {
				rest.push(index);
			}
		}
		literal.sort(compareLiteralRank);
		this.#literalRanked = literal;

		// Fuzzy pass: building a fuzzy index per session is too expensive to run
		// across a huge listing inside one keystroke, so scan a bounded slice now
		// and spill the remainder into async chunks.
		const queries = tokens.map(token => new FuzzyQuery(token));
		const queryMask = requiredQueryLetters(queries);
		const inlineEnd = Math.min(rest.length, FUZZY_SCAN_INLINE_COUNT);
		this.#scoreFuzzy(queries, queryMask, rest, 0, inlineEnd);
		this.#composeFiltered();
		if (inlineEnd < rest.length) {
			this.#scheduleFuzzyScan(this.#scanGeneration, queries, queryMask, rest, inlineEnd, this.#fuzzyRanked.length);
		}
		// New query rebuilds ranking from scratch. Same-query refilter (delete)
		// and async compose (fuzzy scan / history merge) only clamp so an
		// arrow selection survives. A live-session index > 0 would otherwise
		// land on a lower-ranked match after the first keystroke.
		if (queryChanged) this.#menu.setSelectedIndex(0);
		this.#scheduleHistoryMerge(query);
	}

	/** Fuzzy-score `rest[start..end)` (indexes into the unfiltered list) into {@link #fuzzyRanked}. */
	#scoreFuzzy(queries: readonly FuzzyQuery[], queryMask: number, rest: number[], start: number, end: number): void {
		const all = this.#allSessions;
		for (let i = start; i < end; i++) {
			const index = rest[i]!;
			const session = all[index]!;
			if ((sessionLetterMask(session) & queryMask) !== queryMask) continue;
			const match = scoreFuzzySession(session, index, queries, new FuzzyText(sessionTextLower(session)));
			if (match) this.#fuzzyRanked.push(match);
		}
	}

	/**
	 * Score `rest[start..]` in {@link FUZZY_SCAN_CHUNK_COUNT}-session macrotask
	 * chunks so pending input runs between them, then recompose the visible
	 * list once if the scan matched more than the `shown` fuzzy hits already
	 * composed. Publishing per chunk reorders the list dozens of times per
	 * keystroke on a large listing, and the native picker replays its
	 * row-arrival animation on every reorder. A stale generation aborts silently.
	 */
	#scheduleFuzzyScan(
		generation: number,
		queries: readonly FuzzyQuery[],
		queryMask: number,
		rest: number[],
		start: number,
		shown: number,
	): void {
		this.#scanTimer = setTimeout(() => {
			this.#scanTimer = undefined;
			if (generation !== this.#scanGeneration) return;
			const end = Math.min(rest.length, start + FUZZY_SCAN_CHUNK_COUNT);
			this.#scoreFuzzy(queries, queryMask, rest, start, end);
			if (end < rest.length) {
				this.#scheduleFuzzyScan(generation, queries, queryMask, rest, end, shown);
			} else {
				if (this.#fuzzyRanked.length > shown) this.#composeFiltered();
				this.onRequestRender?.();
			}
		}, 0);
	}

	/**
	 * Rebuild the menu's visible list with pinned sessions first, then title
	 * matches, other prompt-history hits, literal matches (recency), and
	 * fuzzy-only hits (score).
	 */
	#composeFiltered(): void {
		this.#itemsVersion++;
		this.#fuzzyRanked.sort(compareFuzzyRank);
		const base: T[] = [];
		for (const match of this.#literalRanked) base.push(match.session);
		for (const match of this.#fuzzyRanked) base.push(match.session);
		const composed = this.#pinnedFirst(
			prioritizeTitleMatches(
				this.#historyIds.length > 0 ? mergeSessionRanking(this.#allSessions, base, this.#historyIds) : base,
				tokenizeSessionQuery(this.#search.query),
				this.#literalRanked,
			),
		);
		// A late pinned or history match can land above the cursor: a moved
		// selection follows its session, an untouched one keeps the top rank.
		// The query path resets explicitly.
		if (this.#selectionMoved) {
			this.#menu.setItems(composed);
			return;
		}
		const keepIndex = Math.min(this.#menu.selectedIndex, Math.max(0, composed.length - 1));
		this.#menu.setItems(composed, this.#restoredSelected ?? (keepIndex >= 0 ? composed[keepIndex]?.path : undefined));
	}

	/** Stable partition: pinned sessions first, each group in its incoming order. */
	#pinnedFirst(sessions: readonly T[]): readonly T[] {
		const pins = this.#pinnedIds;
		const pinned = pins.size > 0 ? sessions.filter(session => pins.has(session.id)) : [];
		return pinned.length > 0 ? [...pinned, ...sessions.filter(session => !pins.has(session.id))] : sessions;
	}

	/**
	 * Augment ranked results with prompt-history matches without replacing them.
	 * The session-list corpus only sees the first 4KB of each session, so a prompt
	 * typed deep into a long session is invisible to text search; `historyMatcher`
	 * recovers those via `history.db`. The lookup hits SQLite synchronously, so it
	 * is debounced off the keystroke path ({@link HISTORY_MERGE_DEBOUNCE_MS}) and
	 * composed in when it lands, discarded if the query changed meanwhile.
	 */
	#scheduleHistoryMerge(query: string): void {
		if (this.#historyMergeTimer !== undefined) {
			clearTimeout(this.#historyMergeTimer);
			this.#historyMergeTimer = undefined;
		}
		const matcher = this.#historyMatcher;
		const trimmed = query.trim();
		if (!matcher || trimmed.length < HISTORY_MERGE_MIN_QUERY || compileMenuRegex(query)?.error) return;
		this.#historyMergeTimer = setTimeout(() => {
			this.#historyMergeTimer = undefined;
			if (this.#search.query !== query) return;
			if (!this.#selectionMoved) {
				const historyIds = matcher(compileMenuRegex(query) ? query : trimmed);
				if (historyIds.length > 0) {
					this.#historyIds = historyIds;
					this.#composeFiltered();
				}
			}
			this.onRequestRender?.();
		}, HISTORY_MERGE_DEBOUNCE_MS);
	}

	/** Cancel pending async search work; idempotent, called on every picker exit path. */
	dispose(): void {
		this.#search.focused = false;
		this.#scanGeneration++;
		if (this.#scanTimer !== undefined) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = undefined;
		}
		if (this.#historyMergeTimer !== undefined) {
			clearTimeout(this.#historyMergeTimer);
			this.#historyMergeTimer = undefined;
		}
	}

	removeSession(sessionPath: string): void {
		const index = this.#allSessions.findIndex(s => s.path === sessionPath);
		if (index === -1) return;
		if (sessionPath === this.#restoredSelected) this.#restoredSelected = undefined;
		this.#datasetVersion++;
		this.#allSessions.splice(index, 1);
		// Re-filter to update the composed result set
		this.#filterSessions(this.#search.query);
		// Adjust selection if we deleted the last item or beyond
		if (this.#menu.selectedIndex >= this.#menu.visibleItems.length) {
			this.#menu.setSelectedIndex(Math.max(0, this.#menu.visibleItems.length - 1));
		}
	}

	/** Update a session's title in place and refresh the visible list, keeping the selection. */
	renameSessionTitle(sessionPath: string, title: string): void {
		const entry = this.#allSessions.find(s => s.path === sessionPath);
		if (!entry) return;
		this.#datasetVersion++;
		// Selection is path-keyed, so the same-query refilter keeps the cursor
		// on the renamed session.
		retitle(entry, title);
		this.#filterSessions(this.#search.query);
	}

	/** Resolve a list-local rendered-line index to a filtered-session index. */
	hitTestSession(line: number): number | undefined {
		return this.#hitRowsVersion === this.#itemsVersion ? this.#hitRows[line] : undefined;
	}

	/** Wheel notch: move the selection one step (clamped, no wrap). */
	handleWheel(delta: -1 | 1): void {
		if (this.#menu.visibleItems.length === 0) return;
		this.#restoredSelected = undefined;
		this.#selectionMoved = true;
		this.#menu.move(delta, false);
		this.#viewport.reveal();
	}

	/** Mouse click: select the session under the pointer and resume it. */
	selectAndConfirm(index: number): void {
		const session = this.filterError ? undefined : this.#menu.visibleItems[index];
		if (!session) return;
		this.#restoredSelected = undefined;
		this.#menu.setSelectedIndex(index);
		this.#search.focused = false;
		this.#keys.reset();
		this.#viewport.reveal();
		this.onSelect?.(session);
	}

	/** Native click on a session item: the same outcome as a mouse click (select + resume). */
	confirmSession(path: string): void {
		const index = this.#menu.visibleItems.findIndex(s => s.path === path);
		if (index >= 0) this.selectAndConfirm(index);
	}

	/** Native row click: move the selection there, as the arrow keys would. */
	selectSession(path: string): void {
		if (this.filterError) return;
		const index = this.#menu.visibleItems.findIndex(session => session.path === path);
		if (index < 0) return;
		this.#restoredSelected = undefined;
		if (this.#menu.setSelectedIndex(index)) this.#selectionMoved = true;
		this.#search.focused = false;
		this.#keys.reset();
		this.#viewport.reveal();
	}

	/** Enter: resume the selected session. */
	resumeSelected(): void {
		const selected = this.selectedSession;
		if (selected) this.onSelect?.(selected);
	}

	/** Delete in the list (or the picker's Delete action): ask the parent to confirm deleting the selected session. */
	requestDelete(): void {
		const selected = this.selectedSession;
		if (selected) this.onDeleteRequest?.(selected);
	}

	/** F2: ask the parent to rename the selected session. */
	requestRename(): void {
		const selected = this.selectedSession;
		if (selected) this.onRenameRequest?.(selected);
	}

	/** Pin keys: ask the parent to pin or unpin the selected session (default: flip it); no-op when already there. */
	requestPin(pinned?: boolean): void {
		const selected = this.selectedSession;
		if (!selected) return;
		const isPinned = this.#pinnedIds.has(selected.id);
		if (pinned !== isPinned) this.onPinRequest?.(selected, !isPinned);
	}

	/** Apply a persisted pin change; the list re-partitions and the cursor follows the session. */
	setPinned(sessionId: string, pinned: boolean): void {
		const pinnedIds = new Set(this.#pinnedIds);
		if (pinned) pinnedIds.add(sessionId);
		else pinnedIds.delete(sessionId);
		this.#pinnedIds = pinnedIds;
		// Counts as moving the selection: it keeps the cursor on this session
		// and a pending history merge from reordering under it.
		this.#selectionMoved = true;
		if (this.#hadFilterQuery) {
			this.#composeFiltered();
		} else {
			this.#itemsVersion++;
			this.#menu.setItems(this.#pinnedFirst(this.#allSessions));
		}
	}

	/** Whether the selected session is pinned (picks the pin action's direction). */
	get selectedPinned(): boolean {
		const selected = this.selectedSession;
		return selected !== undefined && this.#pinnedIds.has(selected.id);
	}

	/** Empty the search query (the empty state's "Clear search"). */
	clearSearch(): void {
		this.#restoredSelected = undefined;
		this.#search.setValue("");
		this.#filterSessions("");
	}

	get selectedSession(): T | undefined {
		return this.filterError ? undefined : this.#menu.selectedItem;
	}

	get filterError(): string | undefined {
		return compileMenuRegex(this.#search.value)?.error;
	}

	resolveState(source?: ListSourceState, empty?: string): ListState | undefined {
		const visibleCount = this.#menu.visibleItems.length;
		const sourceCount = this.#allSessions.length;
		const filterError = this.filterError;
		return resolveListState({
			sourceCount,
			visibleCount,
			filtered: this.#search.value.trim().length > 0,
			filterError,
			source:
				visibleCount > 0
					? undefined
					: ((sourceCount > 0 && source?.kind === "error" ? undefined : source) ??
						(!filterError && sourceCount > 0 && (this.#scanTimer || this.#historyMergeTimer)
							? { kind: "loading", message: t("overlays.session_selector.searching_sessions") }
							: undefined)),
			empty,
			noMatches: t("overlays.session_selector.no_matching_sessions"),
		});
	}

	#sessionsByPathCache: { version: number; sessions: T[]; length: number; map: Map<string, T> } | undefined;

	/** Path index of {@link #allSessions}; the first entry wins, matching a linear `find`. */
	#sessionsByPath(): Map<string, T> {
		const cached = this.#sessionsByPathCache;
		const sessions = this.#allSessions;
		if (
			cached?.version === this.#datasetVersion &&
			cached.sessions === sessions &&
			cached.length === sessions.length
		) {
			return cached.map;
		}
		const map = new Map<string, T>();
		for (const session of sessions) if (!map.has(session.path)) map.set(session.path, session);
		this.#sessionsByPathCache = { version: this.#datasetVersion, sessions, length: sessions.length, map };
		return map;
	}

	hasSession(path: string): boolean {
		return this.#sessionsByPath().has(path);
	}

	/** Label of the session at `sessionPath` in this listing, else its file name. */
	parentLabel(sessionPath: string): string {
		const parent = this.#sessionsByPath().get(sessionPath);
		return parent ? sessionLabel(parent) : path.basename(sessionPath, ".jsonl");
	}

	/**
	 * The session list's picker data. `items` is the whole scope and keeps its
	 * identity while typing (rebuilt when the set, pins, the live session or
	 * the minute change); a query changes only `order`, `hits` and
	 * `selected`, plus `itemsAdd` upserts for prompt-history badges. Without
	 * a query `order` groups pinned sessions, then by day (Today, Yesterday,
	 * This week, Earlier); with one it is the flat ranking.
	 */
	pickerView(): SessionPickerView {
		const catalogue = this.#catalogue();
		const query = this.#searchInput.getValue();
		const cursor = this.#searchInput.getCursor();
		const selected = this.#menu.selectedKey ?? null;
		const flagged = this.#historyFlagged();
		const itemsAdd = this.#historyPatch(catalogue.items, catalogue.byPath, flagged);
		const view = this.#pickerView;
		if (
			view?.items === catalogue.items &&
			view.version === this.#itemsVersion &&
			view.query === query &&
			view.cursor === cursor &&
			view.selected === selected &&
			view.itemsAdd === itemsAdd
		) {
			return view;
		}
		const visible = this.#menu.visibleItems;
		const tokens = tokenizeSessionQuery(this.#search.query);
		const order: (string | TspPickerGroup)[] = [];
		let hits: Record<string, (readonly [number, number])[]> | undefined;
		if (tokens.length === 0) {
			const now = new Date();
			const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
			// Pins lead the listing (`#pinnedFirst`), so they get their own group ahead of the days.
			const groups = visible.map(session =>
				this.#pinnedIds.has(session.id) ? PINNED_GROUP : sessionDayGroup(session.modified, startOfToday),
			);
			for (let i = 0; i < visible.length; i++) {
				const group = groups[i]!;
				if (i === 0 || groups[i - 1]!.id !== group.id) {
					let count = 1;
					while (i + count < visible.length && groups[i + count]!.id === group.id) count++;
					order.push({ group: `${group.id}-${i}`, label: group.label, count });
				}
				order.push(visible[i]!.path);
			}
		} else {
			for (const session of visible) {
				order.push(session.path);
				const label = catalogue.byPath.get(session.path)?.label;
				if (typeof label !== "string" || compileMenuRegex(this.#search.query)) continue;
				const ranges = pickerHits(label, tokens);
				if (ranges.length > 0) (hits ??= {})[session.path] = ranges;
			}
		}
		const next: SessionPickerView = {
			items: catalogue.items,
			...(itemsAdd.length > 0 ? { itemsAdd } : {}),
			version: this.#itemsVersion,
			query,
			cursor,
			order,
			...(hits ? { hits } : {}),
			selected,
			current: catalogue.currentPath !== undefined ? [catalogue.currentPath] : [],
			total: this.#allSessions.length,
		};
		this.#pickerView = next;
		return next;
	}

	#catalogue(): SessionCatalogue {
		const currentPath = this.#getCurrentSessionPath();
		const minute = Math.floor(Date.now() / 60_000);
		const cached = this.#pickerCatalogue;
		if (
			cached?.version === this.#datasetVersion &&
			cached.showCwd === this.#showCwd &&
			cached.currentPath === currentPath &&
			cached.pinnedIds === this.#pinnedIds &&
			cached.minute === minute
		) {
			return cached;
		}
		const now = Date.now();
		const byPath = new Map<string, TspPickerItem>();
		const items = this.#allSessions.map(session => {
			const item = this.#pickerItem(session, currentPath, now);
			byPath.set(session.path, item);
			return item;
		});
		this.#pickerPatched.clear();
		const catalogue: SessionCatalogue = {
			version: this.#datasetVersion,
			showCwd: this.#showCwd,
			currentPath,
			pinnedIds: this.#pinnedIds,
			minute,
			items,
			byPath,
		};
		this.#pickerCatalogue = catalogue;
		return catalogue;
	}

	#pickerItem(session: T, currentPath: string | undefined, now: number): TspPickerItem {
		const message = plainText(session.firstMessage).replace(/\s+/g, " ").trim();
		const title = session.title ? plainText(session.title).trim() : "";
		const badges: { text: string; tone?: TspTone; title?: string }[] = [];
		if (session.parentSessionPath) {
			badges.push({
				text: "fork",
				title: t("overlays.session_selector.forked_from_title", {
					parentLabel: `${this.parentLabel(session.parentSessionPath)}`,
				}),
			});
		}
		if (session.path === currentPath) badges.push({ text: "current", tone: "accent" });
		const when = pickerDate(session.modified);
		const detail = this.#showCwd ? (session.cwd ? cwdSpans(session.cwd) : undefined) : title ? message : undefined;
		const dot = sessionStatusTone(session.status);
		return {
			id: session.path,
			label: title || message || session.id,
			...(detail ? { detail } : {}),
			facts: { when: pickerAge(session.modified, now), size: formatBytes(session.size) },
			...(dot ? { dot } : {}),
			...(this.#pinnedIds.has(session.id) ? { icon: "pin" } : {}),
			...(badges.length > 0 ? { badges } : {}),
			title: this.#showCwd && message ? `${message}\n${when}` : when,
		};
	}

	/** Paths of the visible sessions the prompt-history merge surfaced for the current query. */
	#historyFlagged(): string {
		if (this.#historyIds.length === 0 || tokenizeSessionQuery(this.#search.query).length === 0) return "";
		const ids = new Set(this.#historyIds);
		const paths: string[] = [];
		for (const session of this.#menu.visibleItems) if (ids.has(session.id)) paths.push(session.path);
		return paths.join("\n");
	}

	/**
	 * `itemsAdd` for the history badges: every session flagged now gets the
	 * badge, and every one flagged since the catalogue was sent but not now
	 * gets its plain item back (upserts stick until `items` is replaced).
	 */
	#historyPatch(
		catalogue: readonly TspPickerItem[],
		byPath: ReadonlyMap<string, TspPickerItem>,
		flagged: string,
	): readonly TspPickerItem[] {
		const memo = this.#pickerPatch;
		if (memo?.catalogue === catalogue && memo.flagged === flagged) return memo.add;
		const now = new Set(flagged ? flagged.split("\n") : []);
		for (const key of now) this.#pickerPatched.add(key);
		const add: TspPickerItem[] = [];
		for (const key of this.#pickerPatched) {
			const base = byPath.get(key);
			if (!base) continue;
			add.push(
				now.has(key)
					? {
							...base,
							badges: [
								...(base.badges ?? []),
								{
									text: t("overlays.session_selector.history_badge"),
									title: t("overlays.session_selector.history_match"),
								},
							],
						}
					: base,
			);
		}
		this.#pickerPatch = { catalogue, flagged, add };
		return add;
	}

	get searchInput(): Input {
		return this.#searchInput;
	}

	/**
	 * The session list as a native `list` keyed `"list"`, items keyed by
	 * session path. The terminal owns scrolling and virtualization; item nodes
	 * are cached per session and the list node while nothing visible changed.
	 */
	describeList(): NativeNode {
		const currentPath = this.#getCurrentSessionPath();
		let items = this.#itemsNative;
		if (
			items?.version !== this.#itemsVersion ||
			items.showCwd !== this.#showCwd ||
			items.currentPath !== currentPath
		) {
			items = {
				version: this.#itemsVersion,
				showCwd: this.#showCwd,
				currentPath,
				items: this.#menu.visibleItems.map(session => this.#describeSession(session, currentPath)),
			};
			this.#itemsNative = items;
		}
		const selected = this.#menu.selectedKey;
		const query = this.#search.query;
		const memo = this.#listNative;
		if (
			memo?.items === items.items &&
			memo.selected === selected &&
			memo.query === query &&
			memo.focused === this.#search.focused &&
			memo.scroll === this.#nativeScroll
		)
			return memo.node;
		const list = {
			...node(
				"list",
				{ selected: selected ?? null, filter: query.trim() || undefined, virtual: true },
				items.items,
				"list",
			),
			scroll: this.#nativeScroll,
		};
		this.#listNative = {
			items: items.items,
			selected,
			query,
			focused: this.#search.focused,
			scroll: this.#nativeScroll,
			node: list,
		};
		return list;
	}

	#describeSession(session: T, currentPath: string | undefined): NativeNode {
		const date = formatSessionDate(session.modified);
		const pinned = this.#pinnedIds.has(session.id);
		const current = currentPath !== undefined && session.path === currentPath;
		const tagged = session as NativeSessionInfo;
		const cached = tagged[kNativeItem];
		if (
			cached?.date === date &&
			cached.pinned === pinned &&
			cached.current === current &&
			cached.showCwd === this.#showCwd
		) {
			return cached.node;
		}
		const message = plainText(session.firstMessage).replace(/\s+/g, " ").trim();
		const detail: TspSpan[] = [];
		const push = (part: TspSpan): void => {
			if (detail.length > 0) detail.push(span(` ${theme.sep.dot} `, "dim"));
			detail.push(part);
		};
		if (session.title && message) push(span(message, "dim"));
		if (current) push(span("current", "accent"));
		const status = sessionStatusSpan(session.status);
		if (status) push(status);
		if (session.parentSessionPath) push(span("fork", "dim"));
		if (this.#showCwd && session.cwd) push(span(shortenPath(session.cwd), "path"));
		const item = node(
			"item",
			{
				label: (session.title && plainText(session.title)) || message || session.id,
				detail: detail.length > 0 ? detail : undefined,
				value: [span(`${date} ${theme.sep.dot} ${formatBytes(session.size)}`, "dim")],
				icon: pinned ? "pin" : undefined,
			},
			undefined,
			session.path,
		);
		tagged[kNativeItem] = { node: item, date, pinned, current, showCwd: this.#showCwd };
		return item;
	}

	invalidate(): void {
		// No cached state to invalidate currently
	}

	render(width: number, state?: ListState): readonly string[] {
		const lines: string[] = [];
		this.#hitRows = [];
		this.#hitRowsVersion = this.#itemsVersion;

		lines.push(this.#search.render(width, { muted: text => theme.fg("dim", text), showRegexError: false }));
		lines.push(""); // Blank line after search

		if (state) {
			const tone = state.kind === "error" ? "error" : "muted";
			lines.push(...new Text(theme.fg(tone, replaceTabs(state.text)), 0, 0).render(width));
			return lines;
		}

		// Window the list around the selection by actual line height (3 lines
		// per session, 4 when a title adds a preview line) until the viewport
		// budget is spent, so short sessions never strand blank rows a
		// worst-case count-based window would leave (then padded by
		// fill-height).
		const filtered = this.#menu.visibleItems;
		const budget = this.#lineBudget();
		const {
			startIndex,
			endIndex,
			lineOffset,
			rowOffset: offsetRows,
			totalRows: rawTotalRows,
		} = this.#viewport.layout(this.#visibleRowHeights(filtered), this.#menu.selectedIndex, budget);

		// Session blocks retain physical-line heights for the shared viewport
		// and proportional right-edge scrollbar.
		const sessionLines: string[] = [];
		const sessionRowIndex: number[] = [];
		const rowWidth = contentRowWidth(width, rawTotalRows, budget);
		const currentPath = this.#getCurrentSessionPath();
		for (let i = startIndex; i < endIndex; i++) {
			const blockStart = sessionLines.length;
			const session = filtered[i];
			if (!session) continue;
			const isSelected = i === this.#menu.selectedIndex;

			// Normalize first message to single line
			const normalizedMessage = session.firstMessage.replace(/\n/g, " ").trim();

			// First line: cursor + optional pin icon + title (or first message if no title)
			const cursorSymbol = `${theme.nav.cursor} `;
			const cursorWidth = visibleWidth(cursorSymbol);
			const cursor = isSelected ? theme.fg("accent", cursorSymbol) : padding(cursorWidth);
			const maxWidth = rowWidth - cursorWidth; // Account for cursor width

			const isPinned = this.#pinnedIds.has(session.id);
			const pinPrefix = isPinned ? `${theme.fg("accent", theme.icon.pin)} ` : "";
			const pinPrefixWidth = isPinned ? visibleWidth(`${theme.icon.pin} `) : 0;
			const maxTextWidth = Math.max(0, maxWidth - pinPrefixWidth);

			if (session.title) {
				// Has title: show title on first line, dimmed first message on second line
				const truncatedTitle = truncateToWidth(session.title, maxTextWidth);
				const titleLine = `${cursor}${pinPrefix}${isSelected ? theme.bold(truncatedTitle) : truncatedTitle}`;
				sessionLines.push(titleLine);

				// Second line: dimmed first message preview
				const truncatedPreview = truncateToWidth(normalizedMessage, maxWidth);
				sessionLines.push(`  ${theme.fg("dim", truncatedPreview)}`);
			} else {
				// No title: show first message as main line
				const truncatedMsg = truncateToWidth(normalizedMessage, maxTextWidth);
				const messageLine = `${cursor}${pinPrefix}${isSelected ? theme.bold(truncatedMsg) : truncatedMsg}`;
				sessionLines.push(messageLine);
			}

			// Metadata line: date + file size + current marker + lifecycle status
			// (+ project dir in all-projects scope). The status segment carries
			// its own color, so each segment is dimmed individually rather than
			// wrapping the whole line.
			const dim = (s: string) => theme.fg("dim", s);
			const dot = dim(theme.sep.dot);
			const modified = formatSessionDate(session.modified);
			let metadata = `  ${dim(modified)} ${dot} ${dim(formatBytes(session.size))}`;
			if (currentPath !== undefined && session.path === currentPath) {
				metadata += ` ${dot} ${theme.fg("accent", "current")}`;
			}
			const status = formatSessionStatus(session.status);
			if (status) {
				metadata += ` ${dot} ${status}`;
			}
			if (session.parentSessionPath) {
				metadata += ` ${dot} ${dim(t("overlays.session_selector.fork_badge", { branch: `${theme.icon.branch}` }))}`;
			}
			if (this.#showCwd && session.cwd) {
				metadata += ` ${dot} ${dim(shortenPath(session.cwd))}`;
			}
			const metadataLine = truncateToWidth(metadata, rowWidth);

			sessionLines.push(metadataLine);
			// Keep physical item heights exact even when the window clips inside
			// the separator; the dataset's final item alone has no separator.
			if (i < filtered.length - 1) sessionLines.push("");
			for (let k = blockStart; k < sessionLines.length; k++) sessionRowIndex[k] = i;
		}

		const visibleLines =
			lineOffset === 0 && sessionLines.length <= budget
				? sessionLines
				: sessionLines.slice(lineOffset, lineOffset + budget);
		const sessionRegionStart = lines.length;
		const svLines = renderScrollableList(visibleLines, { width, totalRows: rawTotalRows, scrollOffset: offsetRows });
		for (let k = 0; k < svLines.length; k++) this.#hitRows[sessionRegionStart + k] = sessionRowIndex[k + lineOffset];
		lines.push(...svLines);

		return lines;
	}

	/** Line height per visible session (3, or 4 when a title adds a preview line), memoized per visible set. */
	#visibleRowHeights(items: readonly T[]): readonly number[] {
		const cached = this.#rowHeights;
		if (cached?.items === items && cached.length === items.length && cached.version === this.#itemsVersion) {
			return cached.heights;
		}
		const heights = items.map((session, index) => (session.title ? 4 : 3) - (index === items.length - 1 ? 1 : 0));
		this.#rowHeights = { items, length: items.length, version: this.#itemsVersion, heights };
		return heights;
	}

	handleInput(data: string): void {
		const isDelete = matchesKey(data, "delete");
		const isErase = isDelete || matchesKey(data, "backspace");
		let sinceLastErase = Number.POSITIVE_INFINITY;
		if (isErase) {
			const now = performance.now();
			sinceLastErase = now - this.#lastEraseKeyAt;
			this.#lastEraseKeyAt = now;
		}
		const before = this.#search.query;
		const field = this.#search.handleInput(data);
		if (field !== "pass") {
			this.#keys.reset();
			if (this.#search.query !== before) {
				this.#restoredSelected = undefined;
				this.#filterSessions(this.#search.query);
			}
			return;
		}
		if (matchesKey(data, "f2")) {
			this.requestRename();
			return;
		}
		const keybindings = getKeybindings();
		if (keybindings.matches(data, "app.session.pin")) {
			this.requestPin(true);
			return;
		}
		if (keybindings.matches(data, "app.session.unpin")) {
			this.requestPin(false);
			return;
		}
		if (isErase) {
			// A focused query always owns erasing. Only a fresh Delete in the
			// list with an empty query may request the destructive confirmation.
			if (isDelete && !this.#search.query && sinceLastErase >= SESSION_DELETE_REARM_MS) this.requestDelete();
			return;
		}
		if (matchesAppDismiss(data)) return this.escape();
		const action = this.#keys.read(data);
		if (!action || action === "pending") return;
		if (action.kind === "search") {
			this.#search.focused = true;
			return;
		}
		// Leaving the session list follows the app navigation binding.
		if (action.kind === "cancel") return;
		if (action.kind === "context") {
			this.#search.focused = false;
			this.onToggleScope?.();
			return;
		}
		if (action.kind === "confirm" || action.kind === "toggle") {
			this.resumeSelected();
			return;
		}
		this.#viewport.layout(
			this.#visibleRowHeights(this.#menu.visibleItems),
			this.#menu.selectedIndex,
			this.#lineBudget(),
		);
		applyMenuMotion(action, this.#menu, this.#viewport, { wrap: false });
		if (
			action.kind === "move" ||
			action.kind === "page" ||
			action.kind === "halfPage" ||
			action.kind === "boundary"
		) {
			this.#restoredSelected = undefined;
			this.#selectionMoved = true;
		}
		if (action.kind === "scroll") {
			const by = menuScrollBy(action);
			if (by) this.#nativeScroll = { by, n: (this.#nativeScroll?.n ?? 0) + 1 };
		}
	}
}

export interface SessionSelectorOptions<T extends SessionSelectorEntry = SessionSelectorEntry> {
	onDelete?: (session: T) => Promise<boolean>;
	/**
	 * Rename the selected session to a user-supplied title; resolve with the
	 * title as stored (the session canonicalizes it) or null when the rename
	 * did not happen.
	 */
	onRename?: (session: T, title: string) => Promise<string | null>;
	/** Persist the selected session's pin state (pin keys / the picker's Pin action). */
	onSetPinned?: (session: T, pinned: boolean) => Promise<void>;
	historyMatcher?: SessionHistoryMatcher;
	/**
	 * Complete folder listing when the constructor's `sessions` are a
	 * preliminary subset; replaces them once it settles (see {@link SessionListing}).
	 */
	completeSessions?: SessionListing<T>["complete"];
	folderReadError?: string;
	/** Loads sessions across all projects for the all-projects scope toggle (Tab). */
	loadAllSessions?: () => Promise<SessionListing<T>>;
	/** Preloaded all-projects listing; cached so the first Tab toggle is instant. */
	allSessions?: SessionListing<T>;
	/** Picker heading; defaults to "Resume Session". */
	title?: string;
	/** Fixed scope label, or false to omit the scope suffix. */
	scopeLabel?: string | false;
	/**
	 * Show each session's working directory in the list. Defaults to on when
	 * the session files live in more than one directory (e.g. the folder scope
	 * merging a repository's worktrees).
	 */
	showCwd?: boolean;
	/**
	 * Reads the live terminal height so the visible window fits the viewport.
	 * Omitted only in tests; defaults to a conservative 24 rows.
	 */
	getTerminalRows?: () => number;
	/**
	 * Fill the whole viewport and pin the footer (hint + bottom border) to the
	 * last rows, so the footer stops drifting as the list window changes height.
	 * Set by the standalone `--resume` picker (fullscreen alternate screen); the
	 * in-editor selector leaves it off and renders compactly.
	 */
	fillHeight?: boolean;
	/** Set of pinned session ids to display with a pin indicator. */
	pinnedIds?: ReadonlySet<string>;
	/** Path of the live session, or a getter so detach/newSession stays accurate. */
	currentSessionPath?: string | (() => string | undefined);
	/**
	 * The picker is the whole program (`omp --resume`): the native picker
	 * fills the screen surface (`size:"screen"`) instead of floating as a
	 * sheet over the transcript.
	 */
	standalone?: boolean;
}

/**
 * Component that renders a session selector with optional confirmation dialog
 */
export class SessionSelectorComponent<T extends SessionSelectorEntry = SessionSelectorEntry> extends OverlayPanel {
	#sessionList: SessionList<T>;
	readonly #help = new MenuHelp("jk gg/G C-u d e y");
	#confirmationDialog: HookSelectorComponent | null = null;
	/** Open rename dialog: an OverlayPanel hosting the rename TextFormField. */
	#renameDialog: OverlayPanel | null = null;
	/** The rename dialog's input; keystrokes route here while the dialog is open. */
	#renameField: TextFormField | null = null;
	// Hosts whichever of `#sessionList` / `#confirmationDialog` / `#renameDialog`
	// is live this frame. The delete dialog REPLACES the list in this slot rather
	// than being appended below the picker chrome, so the picker is always
	// `chrome + max(list, dialog) + chrome` and never overflows the viewport
	// (issue #3283: an overflowing dialog frame committed the header into
	// scrollback, stranding it above the viewport once the dialog closed).
	#contentSlot: Container;
	#messageContainer: Container;
	readonly #topSpacer = new Spacer(1);
	#onDelete?: (session: T) => Promise<boolean>;
	#onRename?: (session: T, title: string) => Promise<string | null>;
	#onSetPinned?: (session: T, pinned: boolean) => Promise<void>;
	#onRequestRender?: () => void;
	readonly #loadAllSessions?: () => Promise<SessionListing<T>>;
	#folderSessions: T[];
	readonly #showCwdOption: boolean | undefined;
	#globalSessions: T[] | null = null;
	/** Paths deleted in this picker: a listing scanned before the delete must not bring them back. */
	readonly #deletedPaths = new Set<string>();
	/** Titles renamed in this picker, by path: a listing scanned before the rename must not revert them. */
	readonly #renamedTitles = new Map<string, string>();
	/** The picker resolved (select, cancel, exit) or was disposed; {@link unlockInput} reopens it after a failed resume. */
	#closed = false;
	/** The shown scope's complete listing landed while closed; {@link unlockInput} shows it. */
	#refreshPending = false;
	#scope: SessionScope = "folder";
	readonly #scopeSources: Partial<Record<SessionScope, ListSourceState>> = {};
	#unknownScope: ListSourceState | undefined;
	#loadingAll = false;
	#scopeGeneration = 0;
	#inputLocked = false;
	#deleting = false;
	// 0-based line where the session list begins within this component's own
	// render, captured each frame. The fullscreen picker overlay paints from
	// screen row 0, so a mouse row maps to `row - #listLineOffset` inside the
	// list. Only meaningful while the picker holds the alternate screen.
	#listLineOffset = 0;
	// 0-based line where the pinned footer begins; clicks at or below it never
	// hit-test the list, so a footer click on a cramped (trimmed) frame can't
	// resume a session scrolled off-screen.
	#footerStart = 0;
	readonly #getTerminalRows: () => number;
	#extraFooterRows = 0;
	readonly #fillHeight: boolean;
	readonly #title: string;
	readonly #scopeLabel: string | false | undefined;
	/** What `#messageContainer` shows, for the native description. */
	#message: SessionPickerMessage | undefined;
	/** The native picker shows `#message`'s error until the next key or pointer event. */
	#pickerErrorOpen = false;
	readonly #standalone: boolean;
	/** A caller's heading for the picker head; the default `/resume` picker has none (the search names it). */
	readonly #pickerTitle: string | undefined;
	/** The open delete confirmation's two answers, for the picker's confirm strip. */
	#deleteChoice: DeleteChoice<T> | null = null;
	/** The preview pane's content and the session it shows; follows the selection once it settles. */
	#preview: { session: T | undefined; version: number; nodes: readonly NativeChild[] } | undefined;
	#previewPending: T | undefined;
	#previewSettled: T | undefined;
	#previewTimer: NodeJS.Timeout | undefined;
	#pickerMemo:
		| {
				view: SessionPickerView;
				locale: Locale;
				state: ListState | undefined;
				partialError: string | undefined;
				preview: readonly NativeChild[];
				scope: "folder" | "all";
				message: SessionPickerMessage | undefined;
				errorOpen: boolean;
				choice: DeleteChoice<T> | null;
				focused: boolean;
				rename: OverlayPanel | null;
				node: NativeNode;
		  }
		| undefined;
	#nativeMemo:
		| {
				locale: Locale;
				state: ListState | undefined;
				partialError: string | undefined;
				title: string;
				scope: "folder" | "all";
				message: SessionPickerMessage | undefined;
				dialog: HookSelectorComponent | OverlayPanel | null;
				list: NativeNode | undefined;
				focused: boolean;
				node: NativeNode;
		  }
		| undefined;

	constructor(
		sessions: T[],
		onSelect: (session: T) => void,
		onCancel: () => void,
		options: SessionSelectorOptions<T> = {},
	) {
		super(options.title ?? t("overlays.session_selector.resume_session_title"));

		this.#messageContainer = new Container();
		this.#onDelete = options.onDelete;
		this.#onRename = options.onRename;
		this.#onSetPinned = options.onSetPinned;
		this.#loadAllSessions = options.loadAllSessions;
		this.#folderSessions = sessions;
		this.#showCwdOption = options.showCwd;
		this.#globalSessions = options.allSessions?.sessions ?? null;
		this.#getTerminalRows = options.getTerminalRows ?? (() => 24);
		this.#fillHeight = options.fillHeight ?? false;
		this.#title = options.title ?? t("overlays.session_selector.resume_session_title");
		this.#pickerTitle = options.title;
		this.#standalone = options.standalone ?? false;
		this.#scopeLabel = options.scopeLabel;
		this.title = this.#headerLabel();
		// One spacer of breathing room; OverlayPanel supplies the two outer
		// border rows and the horizontal inset.
		this.addChild(this.#topSpacer);
		this.addChild(this.#messageContainer);
		// Create session list in folder scope; the empty-state hint invites the
		// user to Tab into all-projects rather than silently surfacing other
		// projects' history (issue #3099).
		this.#sessionList = new SessionList(
			sessions,
			this.#folderShowCwd(),
			options.historyMatcher,
			() => this.#getTerminalRows() - this.#extraFooterRows,
			options.pinnedIds,
			options.currentSessionPath,
		);
		// Every exit path cancels the list's pending history merge, so a stale
		// debounce timer can never run its SQLite lookup after the picker closed.
		this.#sessionList.onSelect = session => {
			this.#closed = true;
			this.#sessionList.dispose();
			onSelect(session);
		};
		this.#sessionList.onCancel = () => {
			this.#closed = true;
			this.#sessionList.dispose();
			onCancel();
		};
		this.#sessionList.onRequestRender = () => this.#onRequestRender?.();
		if (this.#onDelete) {
			this.#sessionList.onDeleteRequest = (session: T) => {
				this.#showDeleteConfirmation(session);
			};
		}
		if (this.#onRename) {
			this.#sessionList.onRenameRequest = (session: T) => {
				this.#showRenameDialog(session);
			};
		}
		if (this.#onSetPinned) {
			this.#sessionList.onPinRequest = (session: T, pinned: boolean) => {
				void this.#setPinned(session, pinned);
			};
		}
		if (this.#loadAllSessions || this.#globalSessions) {
			this.#sessionList.onToggleScope = () => {
				void this.#toggleScope();
			};
		}
		this.#contentSlot = new Container();
		this.#contentSlot.addChild(this.#sessionList);
		this.addChild(this.#contentSlot);
		this.#awaitComplete("folder", {
			sessions,
			complete: options.completeSessions,
			readError: options.folderReadError,
		});
		if (options.allSessions) this.#awaitComplete("all", options.allSessions);
	}

	#listState(): ListState | undefined {
		const list = this.#sessionList;
		if (list.selectedSession) return undefined;
		const empty =
			this.#scopeLabel !== undefined
				? t("overlays.session_selector.no_sessions_source")
				: this.#scope === "all"
					? t("overlays.session_selector.no_sessions_yet")
					: t("overlays.session_selector.no_sessions_folder_yet");
		return list.resolveState(this.#unknownScope ?? this.#scopeSources[this.#scope], empty);
	}

	/** An incomplete scan may fail without invalidating the real rows it returned. */
	#partialError(state: ListState | undefined): string | undefined {
		const source = this.#scopeSources[this.#scope];
		return (!state || state.kind === "noMatches") && source?.kind === "error" ? source.reason : undefined;
	}

	#scopeError(scope: SessionScope, error: unknown): ListSourceState {
		const reason = plainText(error instanceof Error ? error.message : String(error));
		return {
			kind: "error",
			reason: t(
				scope === "all"
					? "overlays.session_selector.load_all_failed"
					: this.#scopeLabel !== undefined
						? "overlays.session_selector.load_source_failed"
						: "overlays.session_selector.load_folder_failed",
				{ reason },
			),
		};
	}

	/**
	 * Whether folder rows show their directory: when the caller did not say,
	 * when they span storage directories (e.g. merged worktrees). Storage
	 * directory, not recorded cwd: one folder's sessions may record symlink
	 * aliases of the same path, which must not turn the column on.
	 */
	#folderShowCwd(): boolean {
		return this.#showCwdOption ?? new Set(this.#folderSessions.map(session => path.dirname(session.path))).size > 1;
	}

	/**
	 * Replace `scope`'s preliminary rows with `listing.complete` once it
	 * settles. A rejected scan keeps the preliminary rows; a completed scan
	 * replaces them even if it could not read some or all of the transcripts.
	 */
	#awaitComplete(scope: SessionScope, listing: SessionListing<T>): void {
		const complete = listing.complete;
		const updateReadStatus = ({ sessions, readError }: SessionListingResult<T>) => {
			if (readError === undefined) delete this.#scopeSources[scope];
			else if (sessions.length === 0) this.#scopeSources[scope] = this.#scopeError(scope, readError);
			else {
				this.#scopeSources[scope] = {
					kind: "error",
					reason: t("overlays.session_selector.partial_list_warning", { reason: plainText(readError) }),
				};
			}
		};
		if (!complete) {
			updateReadStatus(listing);
			return;
		}
		this.#scopeSources[scope] = {
			kind: "loading",
			message:
				scope === "all"
					? t("overlays.session_selector.loading_projects")
					: this.#scopeLabel === undefined
						? t("overlays.session_selector.loading_folder")
						: undefined,
		};
		const redraw = () => {
			if (!this.#closed && scope === this.#scope) this.#onRequestRender?.();
		};
		void complete.then(
			result => {
				const { sessions } = result;
				updateReadStatus(result);
				if (sessions === listing.sessions) {
					redraw();
					return;
				}
				const next = this.#withEdits(sessions);
				if (scope === "folder") this.#folderSessions = next;
				else this.#globalSessions = next;
				if (scope !== this.#scope) return;
				if (this.#closed) this.#refreshPending = true;
				else this.#refreshShownScope();
			},
			(err: unknown) => {
				this.#scopeSources[scope] = this.#scopeError(scope, err);
				redraw();
			},
		);
	}

	#refreshShownScope(): void {
		this.#refreshPending = false;
		if (this.#unknownScope) return;
		if (this.#scope === "folder") this.#sessionList.refreshSessions(this.#folderSessions, this.#folderShowCwd());
		else if (this.#globalSessions) this.#sessionList.refreshSessions(this.#globalSessions, true);
		const choice = this.#deleteChoice;
		if (choice && !this.#sessionList.hasSession(choice.session.path)) {
			choice.cancel();
			return;
		}
		this.#onRequestRender?.();
	}

	/** `sessions` with this picker's deletes and renames applied. */
	#withEdits(sessions: T[]): T[] {
		if (this.#deletedPaths.size === 0 && this.#renamedTitles.size === 0) return sessions;
		const kept = sessions.filter(session => !this.#deletedPaths.has(session.path));
		for (const session of kept) {
			const title = this.#renamedTitles.get(session.path);
			if (title !== undefined) retitle(session, title);
		}
		return kept;
	}

	get filterFocused(): boolean {
		return this.#sessionList.filterFocused;
	}

	get blocksMenuHistory(): boolean {
		return this.#inputLocked || this.#deleting;
	}

	navigationSnapshot(): unknown {
		return {
			// Leaving during a read-only scope request restores the prior folder.
			scope: this.#loadingAll ? "folder" : this.#scope,
			allSessions: this.#globalSessions,
			list: this.#sessionList.navigationSnapshot(),
			message: this.#message?.kind === "error" ? this.#message : undefined,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as { scope?: string; allSessions?: T[]; list?: unknown; message?: SessionPickerMessage };
		this.leaveMenu();
		if (Array.isArray(state.allSessions)) {
			this.#globalSessions ??= this.#withEdits(state.allSessions);
			this.#sessionList.onToggleScope ??= () => {
				void this.#toggleScope();
			};
		}
		this.#unknownScope = undefined;
		this.#scope = state.scope === "all" ? "all" : "folder";
		if (state.scope !== undefined && state.scope !== "all" && state.scope !== "folder") {
			this.#unknownScope = { kind: "unavailable", reason: t("overlays.session_selector.unknown_scope") };
		} else if (this.#scope === "all" && !this.#globalSessions && this.#scopeSources.all?.kind !== "error") {
			this.#unknownScope = {
				kind: "unavailable",
				reason: t(
					this.#sessionList.onToggleScope
						? "overlays.session_selector.unsaved_scope"
						: "overlays.session_selector.unavailable_scope",
				),
			};
		}
		this.#closed = false;
		this.#sessionList.setSessions(
			this.#unknownScope ? [] : this.#scope === "all" ? (this.#globalSessions ?? []) : this.#folderSessions,
			this.#scope === "all" || this.#folderShowCwd(),
		);
		// setSessions applied the latest listing, including any completion while hidden.
		this.#refreshPending = false;
		this.#sessionList.restoreNavigation(state.list);
		this.title = this.#headerLabel();
		this.#clearError();
		if (state.message?.kind === "error") this.#showError(state.message.text.replace(/^Error: /, ""));
		this.#nativeMemo = undefined;
		this.#pickerMemo = undefined;
	}

	leaveMenu(): void {
		this.#closed = true;
		this.#scopeGeneration++;
		if (this.#loadingAll) {
			this.#loadingAll = false;
			delete this.#scopeSources.all;
			this.#scope = "folder";
			this.#sessionList.setSessions(this.#folderSessions, this.#folderShowCwd());
			this.title = this.#headerLabel();
		}
		this.#sessionList.dispose();
		clearTimeout(this.#previewTimer);
		this.#previewTimer = undefined;
		this.#confirmationDialog = null;
		this.#deleteChoice = null;
		this.#contentSlot.clear();
		this.#contentSlot.addChild(this.#sessionList);
	}

	#headerLabel(): string {
		if (this.#scopeLabel === false) return this.#title;
		const scopeLabel =
			this.#scopeLabel ??
			(this.#scope === "all"
				? t("overlays.session_selector.all_projects_scope")
				: t("overlays.session_selector.current_folder_scope"));
		return `${this.#title} (${scopeLabel})`;
	}

	/**
	 * Toggle between current-folder and all-projects scope. The global list is
	 * loaded lazily on first switch and cached, so the common folder-scope path
	 * never pays for the cross-project scan.
	 */
	async #toggleScope(): Promise<void> {
		if (!this.#sessionList.onToggleScope || this.#confirmationDialog || this.#renameDialog) return;
		const generation = ++this.#scopeGeneration;
		this.#clearError();
		this.#unknownScope = undefined;
		if (this.#scope === "all") {
			if (this.#loadingAll) delete this.#scopeSources.all;
			this.#loadingAll = false;
			this.#scope = "folder";
			this.#sessionList.setSessions(this.#folderSessions, this.#folderShowCwd());
		} else {
			this.#scope = "all";
			this.#sessionList.setSessions(this.#globalSessions ?? [], true);
			if (!this.#globalSessions && this.#loadAllSessions) {
				this.#loadingAll = true;
				this.#scopeSources.all = { kind: "loading", message: t("overlays.session_selector.loading_projects") };
				this.title = this.#headerLabel();
				this.#onRequestRender?.();
				try {
					const listing = await this.#loadAllSessions();
					if (generation !== this.#scopeGeneration) return;
					this.#globalSessions = this.#withEdits(listing.sessions);
					delete this.#scopeSources.all;
					this.#awaitComplete("all", listing);
					this.#sessionList.setSessions(this.#globalSessions, true);
				} catch (err) {
					if (generation !== this.#scopeGeneration) return;
					this.#scopeSources.all = this.#scopeError("all", err);
				}
				this.#loadingAll = false;
			}
		}
		this.title = this.#headerLabel();
		this.#onRequestRender?.();
	}

	setOnRequestRender(callback: () => void): void {
		this.#onRequestRender = callback;
	}
	/** Ignore input after selection while the host resumes the session. */
	lockInput(): void {
		this.#inputLocked = true;
	}
	/** Re-enable input after a failed resume so the user can pick again. */
	unlockInput(): void {
		this.#inputLocked = false;
		this.#closed = false;
		if (this.#refreshPending) this.#refreshShownScope();
	}

	/**
	 * Dispose the session list explicitly: while the delete-confirmation dialog
	 * is mounted the list is detached from the child tree, so Container's
	 * child-walking dispose would miss its pending history-merge timer.
	 */
	override dispose(): void {
		this.leaveMenu();
		super.dispose();
	}

	#clearError(): void {
		this.#messageContainer.clear();
		this.#message = undefined;
	}

	#showError(message: string): void {
		this.#messageContainer.clear();
		this.#message = {
			kind: "error",
			text: t("overlays.session_selector.error_message", { plainText: `${plainText(message)}` }),
		};
		this.#pickerErrorOpen = true;
		this.#messageContainer.addChild(
			new Text(
				theme.fg(
					"error",
					t("overlays.session_selector.error_message_2", { replaceTabs: `${replaceTabs(message)}` }),
				),
				0,
				0,
			),
		);
		this.#messageContainer.addChild(new Spacer(1));
	}

	#showDeleteConfirmation(session: T): void {
		const displayName = session.title || session.firstMessage.slice(0, 40) || session.id;
		const closeDialog = () => {
			this.#confirmationDialog = null;
			this.#deleteChoice = null;
			// Restore the SessionList into the content slot so the picker is back
			// to its normal layout on the very next render — the same frame the
			// dialog disappears.
			this.#contentSlot.clear();
			this.#contentSlot.addChild(this.#sessionList);
			this.#onRequestRender?.();
		};
		const yes = t("overlays.confirm.yes");
		const answer = async (confirmed: boolean) => {
			if (this.#deleting) return;
			if (confirmed && this.#onDelete && this.#sessionList.hasSession(session.path)) {
				this.#clearError();
				this.#deleting = true;
				try {
					const deleted = await this.#onDelete(session);
					if (deleted) {
						this.#deletedPaths.add(session.path);
						this.#sessionList.removeSession(session.path);
						this.#folderSessions = this.#folderSessions.filter(s => s.path !== session.path);
						if (this.#globalSessions) {
							this.#globalSessions = this.#globalSessions.filter(s => s.path !== session.path);
						}
					}
				} catch (err) {
					this.#showError(err instanceof Error ? err.message : String(err));
				} finally {
					this.#deleting = false;
				}
			}
			closeDialog();
		};
		this.#confirmationDialog = new HookSelectorComponent(
			t("overlays.session_selector.delete_session_prompt", { displayName: `${displayName}` }),
			[yes, t("overlays.confirm.no")],
			option => answer(option === yes),
			closeDialog,
		);
		this.#deleteChoice = {
			session,
			confirm: () => {
				// The strip goes at once; the dialog stays until the delete settles, as after Enter on "Yes".
				this.#deleteChoice = null;
				void answer(true);
			},
			cancel: closeDialog,
		};
		// Swap the SessionList out of the content slot and mount the dialog in its
		// place: the dialog competes only with the SessionList's rendered budget,
		// never the SessionList AND the picker chrome, so the picker frame stays
		// inside the terminal viewport and the TUI never commits the header into
		// scrollback (issue #3283).
		this.#contentSlot.clear();
		this.#contentSlot.addChild(this.#confirmationDialog);
		this.#onRequestRender?.();
	}

	/**
	 * Mirror a renamed title into the scope caches. The visible list holds
	 * one entry per session, but the folder and all-projects caches can hold
	 * their own copies of the same session, so a rename has to reach all of
	 * them or a scope switch shows the old title again.
	 */
	#syncScopeTitles(sessionPath: string, title: string): void {
		this.#renamedTitles.set(sessionPath, title);
		for (const cache of [this.#folderSessions, this.#globalSessions]) {
			const entry = cache?.find(s => s.path === sessionPath);
			if (entry) retitle(entry, title);
		}
	}

	/** Close the rename dialog without changes, restoring the session list. */
	#closeRenameDialog(): void {
		if (!this.#renameDialog) return;
		this.#renameDialog = null;
		this.#renameField = null;
		// Restore the SessionList into the content slot so the picker is back
		// to its normal layout on the very next render — the same frame the
		// dialog disappears.
		this.#contentSlot.clear();
		this.#contentSlot.addChild(this.#sessionList);
		this.#onRequestRender?.();
	}

	#showRenameDialog(session: T): void {
		if (!this.#onRename || this.#confirmationDialog || this.#renameDialog) return;
		// One submit at a time: a second Enter while the rename is still
		// awaiting disk I/O would queue a second write for the same session.
		let pending = false;
		// This editor's own identity: a submit that settles after the user
		// opened another editor must not close it.
		const owner = new OverlayPanel(t("overlays.session_selector.rename_session_title"));
		const submit = async (value: string) => {
			if (pending) return;
			const title = value.trim();
			// Empty treated as cancel: Esc and a blank submit both leave the title.
			if (title.length === 0) {
				this.#closeRenameDialog();
				return;
			}
			const rename = this.#onRename;
			if (!rename) {
				this.#closeRenameDialog();
				return;
			}
			this.#clearError();
			pending = true;
			try {
				const stored = await rename(session, title);
				if (stored) {
					// The stored title is the canonical one (the session may
					// collapse whitespace), so the row and the search index
					// match what is on disk.
					this.#sessionList.renameSessionTitle(session.path, stored);
					this.#syncScopeTitles(session.path, stored);
					if (this.#preview?.session === session) this.#preview = undefined;
				} else {
					this.#showError(t("overlays.session_selector.rename_failed"));
				}
			} catch (err) {
				this.#showError(err instanceof Error ? err.message : String(err));
			} finally {
				pending = false;
			}
			if (this.#renameDialog === owner) this.#closeRenameDialog();
		};
		const field = new TextFormField({
			theme: formTheme,
			label: t("overlays.session_selector.rename_session"),
			initialValue: session.title ?? "",
			empty: "cancel",
			onSubmit: value => {
				void submit(value);
			},
			onCancel: () => {
				// A cancel while the rename is still in flight must not tear
				// the editor down underneath it; the submit closes it.
				if (pending) return;
				this.#closeRenameDialog();
			},
		});
		field.focused = true;
		owner.addChild(field);
		this.#renameDialog = owner;
		this.#renameField = field;
		// Swap the SessionList out of the content slot and mount the dialog in its
		// place: the dialog competes only with the SessionList's rendered budget,
		// never the SessionList AND the picker chrome, so the picker frame stays
		// inside the terminal viewport and the TUI never commits the header into
		// scrollback (issue #3283).
		this.#contentSlot.clear();
		this.#contentSlot.addChild(owner);
		this.#onRequestRender?.();
	}

	/**
	 * Render the panel directly so fill-height mode can keep its footer pinned
	 * while sharing OverlayPanel's exact rounded-box chrome. Children receive
	 * the panel's inner width before their rows are wrapped.
	 */
	override render(width: number): readonly string[] {
		const innerWidth = Math.max(1, width - 4);
		const dialog = this.#confirmationDialog ?? this.#renameDialog;
		const state = dialog ? undefined : this.#listState();
		const partialError = this.#partialError(state);
		const partialLines =
			partialError && !this.#message
				? new Text(theme.fg("error", replaceTabs(partialError)), 0, 0).render(innerWidth)
				: [];
		const footer = this.#footerLines(width);
		// The list budget includes the usual four footer rows; wrapped hints need more.
		this.#extraFooterRows = Math.max(0, footer.length - 4) + partialLines.length;
		const lines: string[] = [topBorder(width, this.title)];
		let topSpacerLine: number | undefined;
		for (const child of this.children) {
			if (child === this.#messageContainer && state) continue;
			if (child === this.#topSpacer) topSpacerLine = lines.length;
			if (child === this.#contentSlot) {
				for (const line of partialLines) lines.push(row(line, width));
				this.#listLineOffset = lines.length;
			}
			const childLines =
				child === this.#contentSlot && !dialog
					? this.#sessionList.render(innerWidth, state)
					: child.render(innerWidth);
			for (const line of childLines) lines.push(row(line, width));
		}
		if (
			topSpacerLine !== undefined &&
			(this.#confirmationDialog || this.#renameDialog) &&
			lines.length + footer.length > this.#getTerminalRows()
		) {
			// A nested dialog already supplies breathing room; reclaim the outer padding before clipping content.
			lines.splice(topSpacerLine, 1);
			this.#listLineOffset--;
		}
		if (this.#fillHeight) {
			const target = Math.max(0, this.#getTerminalRows() - footer.length);
			if (lines.length > target) lines.length = target;
			else for (let i = lines.length; i < target; i++) lines.push(row("", width));
		}
		this.#footerStart = lines.length;
		for (const line of footer) lines.push(line);
		return this.#help.render(lines, width);
	}

	/** Persist a pin change, then reorder the list; a failure shows the error and leaves the list as it was. */
	async #setPinned(session: T, pinned: boolean): Promise<void> {
		if (!this.#onSetPinned) return;
		this.#clearError();
		try {
			await this.#onSetPinned(session, pinned);
			this.#sessionList.setPinned(session.id, pinned);
		} catch (err) {
			this.#showError(err instanceof Error ? err.message : String(err));
		}
		this.#onRequestRender?.();
	}

	/** The pin action that applies to the selected session: unpin when it is pinned, else pin. */
	#pinAction(): { binding: "app.session.pin" | "app.session.unpin"; label: string } | undefined {
		if (!this.#onSetPinned || !this.#hasTarget()) return undefined;
		return this.#sessionList.selectedPinned
			? { binding: "app.session.unpin", label: "unpin" }
			: { binding: "app.session.pin", label: "pin" };
	}

	#hasTarget(): boolean {
		return !this.#confirmationDialog && !this.#renameDialog && this.#sessionList.selectedSession !== undefined;
	}

	#showDeleteHint(): boolean {
		// The Delete key edits search and requires a fresh press in the unfiltered list.
		return !!this.#onDelete && this.#hasTarget() && !this.filterFocused && !this.#sessionList.searchInput.getValue();
	}

	/** Blank · keybinding hint · bottom border. Rendered by {@link render}. */
	#footerLines(width: number): string[] {
		const scopeHint =
			this.#scope === "all"
				? t("overlays.session_selector.current_folder_scope")
				: t("overlays.session_selector.all_projects_scope");
		// Backspace only edits the filter; Delete requests session deletion.
		const cancel = dismissKey();
		const pin = this.#pinAction();
		const pinKey = pin && getKeybindings().getKeys(pin.binding)[0];
		const hint = t("overlays.session_selector.footer_hint", {
			value: this.#showDeleteHint()
				? t("overlays.session_selector.delete_hint", { value: formatKeyHint("delete") })
				: "",
			value2:
				this.#onRename && this.#hasTarget()
					? t("overlays.session_selector.rename_hint", { value: formatKeyHint("f2") })
					: "",
			value3: pinKey ? `${formatKeyHint(pinKey)} ${pin.label} · ` : "",
			select: this.#hasTarget() ? t("overlays.session_selector.select_hint") : "",
			scope: this.#sessionList.onToggleScope ? `${formatKeyHint("tab")} ${scopeHint} · ` : "",
			cancel: `${cancel}`,
		});
		return [
			row("", width),
			...menuHintLines(hint, Math.max(1, width - 4), "jk gg/G C-u d e y").map(line =>
				row(theme.fg("muted", line), width),
			),
			row("", width),
			bottomBorder(width),
		];
	}

	/** Scope tabs replace the "(current folder)" title suffix when the scope can toggle. */
	#hasScopeTabs(): boolean {
		return this.#scopeLabel === undefined && this.#sessionList.onToggleScope !== undefined;
	}

	/** Over the transcript the picker is its own sheet (`layer`); the standalone app fills the screen surface. */
	nativeSheet(cx: DescribeContext): boolean {
		// A rename editor is a card with a text field, not a picker sheet: it
		// renders in place, like the generic composition does.
		if (this.#renameDialog) return false;
		return cx.supports("picker") && !this.#standalone;
	}

	/**
	 * With the `picker` kind: the data-first session picker (§4.7). Otherwise
	 * scope `tabs`, loading/error message, then the search `input` and session
	 * `list` — or the delete-confirmation / rename dialog in their place, as on
	 * the ANSI path — and the key-hint footer.
	 */
	override describe(cx: DescribeContext): NativeNode {
		if (this.#help.open) return this.#help.describe();
		// The picker kind has no text-input affordance, so a rename would
		// capture every keystroke into an invisible field. While the rename
		// editor is open, describe the card path instead (the same fallback
		// the hook selector uses for its slider and countdown).
		if (cx.supports("picker") && !this.#renameDialog) return this.#describePicker();
		const sessionList = this.#sessionList;
		const dialog = this.#confirmationDialog ?? this.#renameDialog;
		const state = dialog ? undefined : this.#listState();
		const list = dialog || state ? undefined : sessionList.describeList();
		const partialError = this.#partialError(state);
		const locale = getLocale();
		const memo = this.#nativeMemo;
		if (
			memo?.locale === locale &&
			memo.title === this.title &&
			memo.scope === this.#scope &&
			memo.message === this.#message &&
			memo.state?.kind === state?.kind &&
			memo.state?.text === state?.text &&
			memo.partialError === partialError &&
			memo.dialog === dialog &&
			memo.focused === this.filterFocused &&
			memo.list === list
		) {
			return memo.node;
		}
		const tabs = this.#hasScopeTabs();
		const children: NativeChild[] = [];
		if (tabs) children.push(node("tabs", { items: SCOPE_TABS, active: this.#scope }, undefined, "scope"));
		const message = this.#message;
		const warning = message?.text ?? partialError;
		if (warning && (!state || warning === partialError)) {
			children.push(node("text", { spans: [span(warning, "error")] }, undefined, "message"));
		}
		if (dialog) {
			children.push(dialog);
		} else {
			children.push(sessionList.searchInput);
			if (state?.kind === "loading") {
				children.push(node("spinner", { label: [span(state.text, "muted")] }, undefined, "list-state"));
			} else if (state) {
				children.push(
					node(
						"text",
						{ spans: [span(state.text, state.kind === "error" ? "error" : "muted")] },
						undefined,
						"list-state",
					),
				);
			} else if (list) children.push(list);
		}
		const hints: (NativeHint | undefined)[] = [];
		if (this.#showDeleteHint()) hints.push({ keys: ["delete"], label: t("overlays.session_selector.delete_list") });
		if (this.#onRename && this.#hasTarget()) hints.push({ keys: ["f2"], label: t("overlays.native_hint.rename") });
		const pin = this.#pinAction();
		if (pin) hints.push(actionHint(pin.binding, pin.label));
		if (this.#hasTarget()) hints.push({ keys: ["enter"], label: t("tui.ask.hint.select") });
		hints.push({ keys: ["/"], label: t("overlays.session_selector.search") });
		if (this.#sessionList.onToggleScope) {
			hints.push({
				keys: ["tab"],
				label:
					this.#scope === "all"
						? t("overlays.session_selector.current_folder_scope")
						: t("overlays.session_selector.all_projects_scope"),
			});
		}
		hints.push({
			keys: [boundKeys("app.navigation.dismiss", ["escape"])[0] ?? "escape"],
			label: this.filterFocused ? t("overlays.session_selector.back_to_list_hint") : t("settings.selector.close"),
		});
		const result = overlayCard("omp.overlay.sessions", tabs ? this.#title : this.title, [
			...children,
			hintsRow(hints),
		]);
		this.#nativeMemo = {
			locale,
			title: this.title,
			scope: this.#scope,
			message,
			state,
			partialError,
			dialog,
			focused: this.filterFocused,
			list,
			node: result,
		};
		return result;
	}

	/**
	 * `lg` cards sheet (`screen` for the standalone app): sessions grouped by
	 * day (ranked flat while searching), the selected session's preview, the
	 * delete confirm strip, and the actions of the keys Enter, Delete,
	 * F2 (rename), the pin keys (Pin / Unpin, whichever applies to the selected
	 * session), Tab (the scope toggle, labelled with the scope it switches
	 * to) and Esc. Untitled unless the caller named it; the placeholder says the scope.
	 */
	#describePicker(): NativeNode {
		const list = this.#sessionList;
		const view = list.pickerView();
		const locale = getLocale();
		const state = this.#listState();
		const partialError = this.#partialError(state);
		const target = list.selectedSession;
		const preview = this.#previewFor(target, view.version);
		const message = this.#message;
		const errorOpen = !state && this.#pickerErrorOpen && message !== undefined;
		const choice = this.#deleteChoice;
		const rename = this.#renameDialog;
		const memo = this.#pickerMemo;
		if (
			memo?.view === view &&
			memo.locale === locale &&
			memo.state?.kind === state?.kind &&
			memo.state?.text === state?.text &&
			memo.partialError === partialError &&
			memo.preview === preview &&
			memo.scope === this.#scope &&
			memo.message === message &&
			memo.errorOpen === errorOpen &&
			memo.choice === choice &&
			memo.focused === list.filterFocused &&
			memo.rename === rename
		) {
			return memo.node;
		}
		const toggle = list.onToggleScope !== undefined;
		const actions = [];
		if (this.#hasTarget()) {
			actions.push(pickerAction("resume", t("overlays.session_selector.resume"), "enter", { primary: true }));
			if (this.#onDelete) actions.push(pickerAction("delete", t("overlays.session_selector.delete"), "delete"));
			if (this.#onRename) actions.push(pickerAction("rename", t("overlays.session_selector.rename"), "f2"));
		}
		if (state?.kind === "noMatches" || list.filterError) {
			actions.push(pickerAction("clear", t("overlays.session_selector.clear_search"), []));
		}
		const pin = this.#pinAction();
		if (pin)
			actions.push(
				pickerAction(
					"pin",
					pin.label === "pin" ? t("overlays.session_selector.pin") : t("overlays.session_selector.unpin"),
					bindingKeys(pin.binding),
				),
			);
		if (toggle) {
			actions.push(
				pickerAction(
					"scope",
					this.#scope === "all"
						? t("overlays.session_selector.this_folder")
						: t("overlays.session_selector.all_projects_tab"),
					"tab",
				),
			);
		}
		actions.push(
			pickerAction(
				"close",
				list.filterFocused ? t("tui.picker.back_to_list") : t("tui.picker.close"),
				boundKeys("app.navigation.dismiss", ["escape"])[0] ?? "escape",
				{ end: true },
			),
		);
		const folder = this.#scopeLabel === false ? undefined : (this.#scopeLabel ?? path.basename(getProjectDir()));
		const title = this.#pickerTitle;
		const placeholder =
			this.#scope === "all"
				? t("overlays.session_selector.search_all_sessions")
				: folder && !title
					? t("overlays.session_selector.search_folder_sessions", { folder: `${folder}` })
					: t("overlays.session_selector.search_sessions");
		const result = picker(
			{
				...(title ? { title } : {}),
				subtitle: partialError ?? (title ? folder : undefined),
				icon: "history",
				noun: "sessions",
				size: this.#standalone ? "screen" : "lg",
				layout: "cards",
				preview: "side",
				query: view.query,
				cursor: view.cursor,
				placeholder,
				columns: [
					{ id: "when", format: "time" },
					{ id: "size", format: "dim" },
				],
				items: view.items,
				...(view.itemsAdd ? { itemsAdd: view.itemsAdd } : {}),
				order: state ? [] : view.order,
				...(!state && view.hits ? { hits: view.hits } : {}),
				selected: state ? null : view.selected,
				current: state ? [] : view.current,
				total: view.total,
				actions,
				state: "ready",
				...pickerListState(state),
				...(errorOpen ? { state: "error", message: message.text } : {}),
				confirm: choice
					? {
							text: t("overlays.session_selector.delete_session_confirm", {
								sessionLabel: `${sessionLabel(choice.session)}`,
							}),
							act: "delete-confirm",
							label: t("overlays.session_selector.delete"),
						}
					: null,
			},
			preview,
		);
		this.#pickerMemo = {
			view,
			locale,
			state,
			partialError,
			preview,
			scope: this.#scope,
			message,
			errorOpen,
			choice,
			rename,
			focused: list.filterFocused,
			node: result,
		};
		return result;
	}

	/**
	 * The preview children for `target`: built at once for the first
	 * selection, then only after the selection has rested
	 * {@link PREVIEW_SETTLE_MS} (the old preview stays meanwhile).
	 */
	#previewFor(target: T | undefined, version: number): readonly NativeChild[] {
		const shown = this.#preview;
		if (shown?.version === version && shown.session === target) return shown.nodes;
		if (target && shown?.version === version && shown.session && target !== this.#previewSettled) {
			if (this.#previewPending !== target || this.#previewTimer === undefined) {
				clearTimeout(this.#previewTimer);
				this.#previewPending = target;
				this.#previewTimer = setTimeout(() => {
					this.#previewTimer = undefined;
					this.#previewSettled = this.#previewPending;
					this.#onRequestRender?.();
				}, PREVIEW_SETTLE_MS);
			}
			return shown.nodes;
		}
		clearTimeout(this.#previewTimer);
		this.#previewTimer = undefined;
		this.#previewPending = undefined;
		this.#previewSettled = undefined;
		const nodes = target
			? sessionPreview(
					target,
					target.parentSessionPath ? this.#sessionList.parentLabel(target.parentSessionPath) : undefined,
				)
			: [];
		this.#preview = { session: target, version, nodes };
		return nodes;
	}

	/**
	 * Picker pointer events run the keys' paths: a row click selects (arrows),
	 * a second click or `Resume` resumes (Enter), `Delete` asks (Delete),
	 * `Rename` renames (F2), `Pin` / `Unpin` flips the pin, the tab or `All projects` toggles scope (Tab),
	 * `Close` cancels (Esc), and the confirm strip answers the delete dialog (Yes / Esc).
	 */
	#handlePickerEvent(ev: PickerEvent): void {
		const list = this.#sessionList;
		const choice = this.#deleteChoice;
		if (ev.kind !== "action") {
			if (choice || this.#renameDialog) return;
			if (ev.kind === "select") list.selectSession(ev.item);
			else list.confirmSession(ev.item);
			return;
		}
		if (ev.act === "delete-confirm") choice?.confirm();
		else if (ev.act === "cancel") {
			if (choice) choice.cancel();
			else if (this.#renameDialog) this.#closeRenameDialog();
			else list.escape();
		} else if (ev.act === "close") {
			if (choice) choice.cancel();
			else if (this.#renameDialog) this.#closeRenameDialog();
			else list.escape();
		} else if (choice || this.#renameDialog) return;
		else if (ev.act === "resume") list.resumeSelected();
		else if (ev.act === "delete") list.requestDelete();
		else if (ev.act === "rename") list.requestRename();
		else if (ev.act === "pin") list.requestPin();
		else if (ev.act === "scope") {
			list.onToggleScope?.();
		} else if (ev.act === "clear") list.clearSearch();
	}

	/** Picker events (root keypath); fallback: scope tab → toggle scope, click on a session → resume it, exactly like a mouse click. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#help.open) {
			if (event.type === "action") this.#help.handleInput("\x1b");
			this.#onRequestRender?.();
			return;
		}
		if (this.#inputLocked || this.#deleting) return;
		const ev = pickerEvent(event);
		if (ev) {
			this.#pickerErrorOpen = false;
			this.#handlePickerEvent(ev);
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		if (event.key === "scope") {
			if (event.type === "select" && (event.item === "folder" || event.item === "all") && event.item !== this.#scope)
				void this.#toggleScope();
			return;
		}
		if (event.key === "list" && !this.#confirmationDialog && !this.#renameDialog)
			this.#sessionList.confirmSession(event.item);
	}

	handleInput(keyData: string): void {
		if (this.#inputLocked || this.#deleting) return;
		if (!this.#confirmationDialog && !this.#renameDialog && !this.filterFocused && this.#help.handleInput(keyData)) {
			this.#onRequestRender?.();
			return;
		}
		this.#pickerErrorOpen = false;
		if (keyData.startsWith("\x1b[<")) {
			this.#handleMouse(keyData);
			return;
		}
		if (this.#confirmationDialog) {
			if (getKeybindings().matches(keyData, "tui.select.toggle")) return;
			this.#confirmationDialog.handleInput(keyData);
		} else if (this.#renameDialog) {
			this.#renameField?.handleInput(keyData);
		} else {
			this.#sessionList.handleInput(keyData);
		}
	}

	/**
	 * SGR mouse reports, delivered only while the picker holds the alternate
	 * screen (the fullscreen overlay enables tracking and paints from screen row
	 * 0). Wheel scrolls the list; a left click resumes the session under the
	 * pointer. Mouse is inert while the delete-confirmation dialog is open.
	 */
	#handleMouse(data: string): void {
		if (this.#confirmationDialog || this.#renameDialog) return;
		routeSgrMouseInput(data, event => {
			if (event.wheel !== null) {
				this.#sessionList.handleWheel(event.wheel);
				return true;
			}
			if (!event.leftClick || event.row >= this.#footerStart) return true;
			const index = this.#sessionList.hitTestSession(event.row - this.#listLineOffset);
			if (index !== undefined) this.#sessionList.selectAndConfirm(index);
			return true;
		});
	}

	getSessionList(): SessionList<T> {
		return this.#sessionList;
	}
}
