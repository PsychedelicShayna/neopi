/**
 * The state behind every model list (the alt+p switcher, the /models hub,
 * the standalone browser, setup): the scope's rows, the query and its
 * ranking, the selection, the scroll window and the pointer hover, plus the
 * row and preview facts every view of it shows.
 *
 * Rows the user has used or that hold a role lead the list (the Recent
 * block), split from the rest by a rule. A blank query lists the scope in
 * display order; a query ranks it ({@link ModelItemRanker}, or fuzzy order
 * when the host keeps its own order). Single steps wrap, page and edge jumps
 * clamp; the window follows the selection only as far as it must, while the
 * wheel pans it without moving the selection.
 *
 * Views read it reactively: terminal looks through {@link ModelBrowserState.view},
 * native trees through the picker helpers ({@link ModelBrowserState.pickerItems},
 * {@link ModelBrowserState.pickerOrder}) or the row facts.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { batch, type KeyEvent, type Signal, signal } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import {
	type ListSourceState,
	type ListState,
	pickerListState,
	resolveListState,
} from "@oh-my-pi/pi-tui/components/list-state";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { sanitizeText, formatNumber } from "@oh-my-pi/pi-utils";
import type { TspPickerGroup, TspPickerItem, TspText } from "@oh-my-pi/pi-wire";
import {
	buildSearchAffinity,
	formatCostDetail,
	formatCostPair,
	type HeldRole,
	hasTieredPerf,
	heldRoles,
	heldRolesByModel,
	inProviderScope,
	isFreeModel,
	isRecentOrRole,
	modelMatchesRegex,
	type ModelAvailabilitySnapshot,
	MODEL_PICKER_COLUMNS,
	NEW_MODEL_PICKER_COLUMNS,
	type ModelBrowserItem,
	type ModelBrowserPerf,
	type ModelBrowserSource,
	ModelItemRanker,
	type ModelSearchIndex,
	measuredPerf,
	modelIdentityKey,
	modelSearchText,
	nextPriceChange,
	parseProviderScopedQuery,
	pickerPrice,
	providerMark,
	recentBlockLength,
	type RoleAssignments,
	roleChipLabel,
	type SearchAffinity,
	sameItems,
	type TieredPerf,
	tieredPerf,
	thinkingDotToken,
} from "../../../modes/view-model/overlays/model-browser";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { fuzzyHits, fuzzyRank } from "../../../utils/fuzzy";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import type { LineState } from "../settings/line-edit";
import { MenuSearchField } from "../../keys/menu-search-field";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { providerIconsRevision } from "../../../config/provider-icons";

/** The rule between the Recent block and the rest. */
export const SEPARATOR = Object.freeze({ separator: true as const });
const UNAVAILABLE = Object.freeze({ separator: true as const });

/** One list row: a model or the Recent rule. */
export type BrowserRow = ModelBrowserItem | typeof SEPARATOR;

/** Whether a row is the Recent rule. */
export function isSeparator(row: BrowserRow | undefined): row is typeof SEPARATOR {
	return row === SEPARATOR || row === UNAVAILABLE;
}

/** What a row's perf column shows: nothing (narrow), output speed, or time-to-first-token and speed. */
export type PerfMode = "off" | "tps" | "full";

/** `118t/s` average output speed; one decimal below 10 t/s. */
export function formatTps(tps: number): string {
	return `${tps >= 10 ? String(Math.round(tps)) : tps.toFixed(1)}t/s`;
}

/** `0.9s` average time-to-first-token; whole seconds from 10s up. */
export function formatTtft(ms: number): string {
	const seconds = ms / 1000;
	return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

/** A model's measured perf, with the tier aggregate it came from. */
type MeasuredPerf = { perf: ModelBrowserPerf; tier?: string };

/** The perf column for `measured` (else the catalog's speed as `~80t/s`); `mode` is not `off`. */
function perfText(item: ModelBrowserItem, measured: MeasuredPerf | undefined, mode: "tps" | "full"): string {
	if (measured) {
		const tps = formatTps(measured.perf.tps);
		const tier = measured.tier ? ` ${measured.tier}` : "";
		if (mode === "full" && measured.perf.ttftMs !== null) return `${formatTtft(measured.perf.ttftMs)} ${tps}${tier}`;
		return `${tps}${tier}`;
	}
	const tps = item.model.tps;
	return tps != null && Number.isFinite(tps) && tps > 0 ? `~${formatTps(tps)}` : "";
}

/** Every input a picker row reads besides its item (and the service tier, kept per row). */
interface PickerRowKey {
	readonly roles: RoleAssignments;
	readonly perf: ReadonlyMap<string, ModelBrowserPerf>;
	/** The source's preference store (role labels and visibility). */
	readonly preferences: object;
	readonly revision: number;
	/** Whether row labels are model names ({@link ModelBrowserState.setPickerNames}). */
	readonly pickerNames: boolean;
	/** Whether rows over the session's context are flagged (the tokens they compare against are kept per row). */
	readonly markOverContext: boolean;
	/** {@link providerIconsRevision}: rows hold provider marks, which a configured icon changes. */
	readonly icons: number;
}

/** Picker rows per item for one {@link PickerRowKey}, valid until a price falls due. */
interface PickerRowStore extends PickerRowKey {
	/** The earliest price change among the stored rows (Unix ms): the store is dropped from then. */
	until: number;
	readonly held: Map<string, HeldRole[]>;
	readonly tiers: TieredPerf;
	/** Each row with the service tier its perf was looked up under and the session tokens it flags (0: none). */
	readonly rows: Map<ModelBrowserItem, { row: TspPickerItem; tier: string | undefined; overContext: number }>;
}

/**
 * The last row store built, shared by every browser: one reading the same
 * inputs (a reopened picker over the same scope) adopts it and builds no rows.
 */
let sharedPickerRows: PickerRowStore | undefined;

/** Whether `store` serves `key` now, its perf map aside (the clock is read only while a price change is pending). */
function storeServes(store: PickerRowStore, key: PickerRowKey): boolean {
	return (
		store.roles === key.roles &&
		store.preferences === key.preferences &&
		store.revision === key.revision &&
		store.pickerNames === key.pickerNames &&
		store.markOverContext === key.markOverContext &&
		store.icons === key.icons &&
		(store.until === Number.POSITIVE_INFINITY || Date.now() < store.until)
	);
}

/** Whether two perf maps hold equal aggregates under the same keys, in the same order. */
function samePerf(a: ReadonlyMap<string, ModelBrowserPerf>, b: ReadonlyMap<string, ModelBrowserPerf>): boolean {
	if (a === b) return true;
	if (a.size !== b.size) return false;
	const others = b.entries();
	for (const [key, entry] of a) {
		const next = others.next();
		if (next.done) return false;
		const [otherKey, other] = next.value;
		if (
			otherKey !== key ||
			other.samples !== entry.samples ||
			!Object.is(other.tps, entry.tps) ||
			!Object.is(other.ttftMs, entry.ttftMs)
		)
			return false;
	}
	return true;
}

/** `200k` token count as rows show it. */
export function tokenCount(n: number): string {
	return formatNumber(n).toLowerCase();
}

/** A model's intelligence score, rounded; undefined when the catalog has none. */
export function intelligenceOf(model: Model): number | undefined {
	return model.int != null && Number.isFinite(model.int) ? Math.round(model.int) : undefined;
}

/** A provider blurb flattened to one line. */
export function flatDescription(description: string | undefined): string {
	if (!description) return "";
	return sanitizeText(description)
		.replace(/\t/g, "   ")
		.replace(/[\r\n]+/g, " ")
		.trim();
}

/** A role chip of the detail line: its label, whether auto-selected, its color, its thinking level. */
export interface RoleChip {
	readonly label: string;
	readonly auto: boolean;
	readonly color: string | undefined;
	readonly level: ConfiguredThinkingLevel;
}

/** One model row of a view: what the row draws, before width decides the columns. */
export interface ModelRowView {
	readonly selector: string;
	readonly provider: string;
	readonly id: string;
	readonly displayName?: string;
	readonly unavailable?: string;
	readonly labelColor?: string;
	readonly discovery?: ModelBrowserItem["discovery"];
	readonly current: boolean;
	/** The context window the session exceeds (`4.1k`); undefined when it fits. */
	readonly overContext?: string;
	readonly intelligence?: number;
	/** Context window (`200k`); undefined when unknown. */
	readonly ctx?: string;
	readonly cost: string;
	/** Perf column text per mode. */
	readonly perf: { readonly tps: string; readonly full: string };
}

/** The selection's detail: its facts, then the over-context warning or its role chips. */
export interface DetailView {
	readonly facts: readonly string[];
	/** Over the context window: `[session tokens, model window]`. */
	readonly overContext?: readonly [string, string];
	readonly current: boolean;
	readonly roles: readonly RoleChip[];
}

/** A terminal snapshot of the browser. */
export interface ModelBrowserView {
	readonly query: string;
	readonly filterFocused: boolean;
	readonly cursor: number;
	readonly focused: boolean;
	readonly providerPlacement: "prefix" | "suffix" | "none";
	/** Rows in the window, from {@link start}. */
	readonly rows: readonly (ModelRowView | null)[];
	readonly headings?: Readonly<Record<number, string>>;
	/** Visible rows in total (scrollbar). */
	readonly total: number;
	readonly start: number;
	/** Window rows (blank rows pad the list to it). */
	readonly maxVisible: number;
	/** Index into the visible rows; -1 when none. */
	readonly selected: number;
	readonly hovered: number | null;
	/** The empty list's text (with its indent). */
	readonly empty: string;
	readonly detail: DetailView | undefined;
}

/** How {@link ModelBrowserState.pickerOrder} heads its rows. */
export interface PickerGrouping {
	/** One group per provider after the Recent block. */
	readonly providers: boolean;
	/** Label of the rows after the Recent block when not split by provider; null drops every head. */
	readonly rest: string | null;
}

/** A picker's catalogue props: `items` as last sent whole, plus patches since. */
export interface PickerCatalogue {
	readonly items: readonly TspPickerItem[];
	readonly itemsAdd?: readonly TspPickerItem[];
	readonly itemsDel?: readonly string[];
}

/** Options of a {@link ModelBrowserState}. */
export interface ModelBrowserOptions {
	readonly searchIndex?: ModelSearchIndex;
	/** Rows lead with a dim `provider/` (default true). */
	readonly showProvider?: boolean;
	/** Session tokens: rows whose window is smaller are flagged (when {@link markOverContext}). */
	readonly currentContextTokens?: number;
	readonly markOverContext?: boolean;
	/** Host empty-state text (provider discovery status), with its indent. */
	readonly emptyText?: () => string | undefined;
	readonly listSource?: () => ListSourceState | undefined;
	readonly noMatchesText?: () => string | undefined;
}

/** The browser state. */
export class ModelBrowserState {
	readonly source: ModelBrowserSource;
	readonly #items = signal<readonly BrowserRow[]>([]);
	readonly #visible = signal<readonly BrowserRow[]>([]);
	readonly #selected = signal(-1);
	readonly #start = signal(0);
	readonly #hovered = signal<number | null>(null);
	readonly #search = new MenuSearchField();
	readonly #keys = new MenuKeyReader();
	readonly #line = signal<LineState & { query: string; focused: boolean; error?: string }>({
		text: "",
		cursor: 0,
		query: "",
		focused: false,
	});
	readonly #roles = signal<RoleAssignments>({});
	readonly #mru = signal<readonly string[]>([]);
	readonly #perf = signal<ReadonlyMap<string, ModelBrowserPerf>>(new Map());
	readonly #current = signal<string | undefined>(undefined);
	readonly #maxVisible = signal(10);
	readonly #showProvider: Signal<boolean>;
	readonly #pickerNames = signal(false);
	readonly #markOverContext: Signal<boolean>;
	readonly #preserveOrder = signal(false);
	readonly #focused = signal(true);
	readonly #contextTokens: number;
	readonly #emptyText: (() => string | undefined) | undefined;
	readonly #listSource?: () => ListSourceState | undefined;
	readonly #noMatchesText?: () => string | undefined;
	#affinity: SearchAffinity = { models: new Map(), providers: new Map() };
	readonly #searchIndex?: ModelSearchIndex;
	#base: readonly ModelBrowserItem[] = [];
	#availability: ModelAvailabilitySnapshot | undefined;
	#reasons = new WeakMap<ModelBrowserItem, string | undefined>();
	#ranker: { source: readonly BrowserRow[]; affinity: SearchAffinity; ranker: ModelItemRanker } | undefined;
	/** The rows last sent whole as picker `items`, and the ids patched since. */
	#pickerBase: readonly TspPickerItem[] | undefined;
	readonly #pickerPatched = new Set<string>();
	/** The row store serving this browser, and the perf map it was matched against. */
	#pickerRows: { perf: ReadonlyMap<string, ModelBrowserPerf>; store: PickerRowStore } | undefined;
	/** The rows of the last {@link pickerItems} call and the catalogue it returned. */
	#pickerLast: { rows: readonly TspPickerItem[]; catalogue: PickerCatalogue } | undefined;

	/** Enter, a click on the selected row, or a native pick. */
	onActivate?: (item: ModelBrowserItem) => void;
	onSelectionChange?: (item: ModelBrowserItem | undefined) => void;
	onQueryChange?: (query: string) => void;
	/** The cancel key with an empty query (a non-empty query is cleared first). */
	onCancel?: () => void;

	constructor(source: ModelBrowserSource, options: ModelBrowserOptions = {}) {
		this.source = source;
		this.#searchIndex = options.searchIndex;
		this.#showProvider = signal(options.showProvider ?? true);
		this.#markOverContext = signal(options.markOverContext ?? false);
		const tokens = options.currentContextTokens ?? 0;
		this.#contextTokens = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
		this.#emptyText = options.emptyText;
		this.#listSource = options.listSource;
		this.#noMatchesText = options.noMatchesText;
		this.#syncAffinity();
	}

	// ─── Inputs ─────────────────────────────────────────────────────────────

	/** Replace the scope's rows; the query re-applies and the selection stays on its model when listed. */
	setItems(items: readonly ModelBrowserItem[]): void {
		batch(() => {
			const key = this.selected()?.selector;
			this.#base = items;
			this.#items.set(this.#browseRows());
			this.#refilter(key);
			this.onSelectionChange?.(this.selected());
			if (key) this.selectSelector(key);
			this.#clampWindow();
		});
	}

	setRoles(roles: RoleAssignments): void {
		this.#roles.set(roles);
		this.#syncAffinity();
	}

	setMruOrder(order: readonly string[]): void {
		this.#mru.set(order);
		this.#syncAffinity();
	}

	/** Measured speeds keyed by `provider/id` (and `provider/id@tier`). */
	setPerfStats(perf: ReadonlyMap<string, ModelBrowserPerf>): void {
		this.#perf.set(perf);
	}

	/** Mark `selector` as the session's model (undefined clears the mark). */
	setCurrentSelector(selector: string | undefined): void {
		this.#current.set(selector);
	}

	/** List window rows (the rest scrolls). */
	setMaxVisible(rows: number): void {
		batch(() => {
			this.#maxVisible.set(Math.max(1, rows));
			this.#clampWindow();
		});
	}

	setShowProvider(show: boolean): void {
		this.#showProvider.set(show);
	}

	/** Show model names in the switcher; the selected model's exact selector is shown separately. */
	setPickerNames(names: boolean): void {
		this.#pickerNames.set(names);
	}

	/** Keep the host's order while searching (virtual rows such as quick roles). */
	setPreserveQueryOrder(preserve: boolean): void {
		this.#preserveOrder.set(preserve);
	}

	setMarkOverContext(mark: boolean): void {
		this.#markOverContext.set(mark);
	}

	/** Focused: the selected row shows the cursor glyph. */
	setFocused(focused: boolean): void {
		this.#focused.set(focused);
	}

	/** Replace the query (caret at its end). */
	setQuery(query: string): void {
		batch(() => {
			this.#keys.reset();
			this.#search.restoreNavigation({ value: query, query });
			this.#line.set({
				text: query,
				cursor: query.length,
				query,
				focused: false,
				error: compileMenuRegex(query)?.error,
			});
			this.#applyQuery(true);
		});
	}

	// ─── Reads ──────────────────────────────────────────────────────────────

	get query(): string {
		return this.#line().query;
	}

	get cursor(): number {
		return this.#line().cursor;
	}

	get roles(): RoleAssignments {
		return this.#roles();
	}

	get currentSelector(): string | undefined {
		return this.#current();
	}

	get maxVisible(): number {
		return this.#maxVisible();
	}

	/** Whether rows lead with a dim `provider/`. */
	get showProvider(): boolean {
		return this.#showProvider();
	}

	/** One status for the browser's ANSI, native list, and picker presentations. */
	get listState(): ListState | undefined {
		const sourceCount = this.#base.length;
		const filterError = this.filterError;
		const visibleCount = this.#visible().length;
		if (visibleCount > 0 && !filterError) return undefined;
		const filtered = !!this.query.trim();
		const source = sourceCount === 0 && !filterError ? this.#listSource?.() : undefined;
		return resolveListState({
			sourceCount,
			visibleCount,
			filtered,
			filterError,
			source,
			empty:
				sourceCount === 0 && !source && !filterError
					? this.#emptyText?.()?.trim() || t("overlaysModel.browser.empty.noModels")
					: undefined,
			noMatches:
				sourceCount > 0 && filtered
					? (this.#noMatchesText?.() ?? t("overlaysModel.browser.empty.noMatch"))
					: undefined,
		});
	}

	/** The rows the list shows now, rule included. */
	get visible(): readonly BrowserRow[] {
		this.#syncAvailability();
		return this.filterError ? [] : this.#visible();
	}

	/** The selected model; undefined when the list is empty. */
	selected(): ModelBrowserItem | undefined {
		if (this.filterError) return undefined;
		this.#syncAvailability();
		const row = this.#visible()[this.#selected()];
		return row && !isSeparator(row) ? row : undefined;
	}

	/** The selected row's selector, null when none. */
	get pickerSelected(): string | null {
		return this.selected()?.selector ?? null;
	}

	/** Rows of the scope before the query. */
	get baseCount(): number {
		let count = 0;
		for (const row of this.#items()) if (!isSeparator(row)) count++;
		return count;
	}

	/** Base rows matching the query, best first (rule dropped); undefined while the query is blank. */
	get queryMatches(): readonly ModelBrowserItem[] | undefined {
		if (!this.query.trim()) return undefined;
		this.#syncAvailability();
		return this.#visible().filter((row): row is ModelBrowserItem => !isSeparator(row));
	}

	/** Whether `item`'s window is smaller than the session (flagged rows; hosts compact before switching). */
	isOverContext(item: ModelBrowserItem): boolean {
		if (!this.#markOverContext() || this.#contextTokens <= 0) return false;
		const window = item.model.contextWindow ?? 0;
		return window > 0 && this.#contextTokens > window;
	}

	/** Session tokens over-context rows compare against. */
	get contextTokens(): number {
		return this.#contextTokens;
	}

	// ─── Navigation ─────────────────────────────────────────────────────────

	/** Select `selector` when listed (scrolling it into view when the selection moves); false when it is not. */
	selectSelector(selector: string): boolean {
		const index = this.#visible().findIndex(row => !isSeparator(row) && row.selector === selector);
		if (index < 0) return false;
		// The window follows only a moved selection: re-selecting the selected row keeps a panned window.
		batch(() => {
			if (this.#select(index, 1)) this.#reveal();
		});
		return true;
	}

	/** Move by `delta` models (the rule is skipped); single steps wrap unless `wrap` is false. */
	moveSelection(delta: number, options: { wrap?: boolean } = {}): void {
		const rows = this.#visible();
		const total = rows.length;
		if (total === 0 || delta === 0) return;
		const wrap = options.wrap ?? true;
		const direction: -1 | 1 = delta < 0 ? -1 : 1;
		let remaining = Math.max(1, Math.abs(Math.trunc(delta)));
		const from = this.#selected();
		let at = from;
		for (let attempts = 0; attempts < total && remaining > 0; attempts++) {
			let next = at + direction;
			if (next < 0 || next >= total) {
				if (!wrap) break;
				next = direction > 0 ? 0 : total - 1;
			}
			if (next === at) break;
			at = next;
			if (!isSeparator(rows[at])) remaining--;
		}
		if (at === from) return;
		batch(() => {
			if (!this.#select(at, direction)) return;
			this.#reveal();
			this.onSelectionChange?.(this.selected());
		});
	}

	/** A picker row press: select it; `activate` also runs Enter. False when it is not a listed model. */
	routePickerItem(selector: string, activate: boolean): boolean {
		const index = this.#visible().findIndex(row => !isSeparator(row) && row.selector === selector);
		const row = this.#visible()[index];
		if (!row || isSeparator(row)) return false;
		if (this.filterError) return false;
		if (this.filterFocused) {
			this.#search.acceptPreview();
			this.#publishSearch();
		}
		batch(() => {
			if (this.#select(index, 1)) {
				this.#reveal();
				this.onSelectionChange?.(this.selected());
			}
		});
		if (activate) this.onActivate?.(row);
		return true;
	}

	get value(): string {
		return this.#line().text;
	}
	get filterFocused(): boolean {
		return this.#line().focused;
	}
	get filterError(): string | undefined {
		return this.#line().error;
	}

	focusFilter(): void {
		this.#keys.reset();
		this.#search.focus();
		this.#publishSearch();
	}

	navigationSnapshot() {
		const { query, value, cursor, focused } = this.#search.navigationSnapshot();
		return {
			query,
			value,
			cursor,
			filterFocused: focused,
			selected: this.selected()?.selector,
			top: { item: this.#start(), lineOffset: 0 },
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as Partial<ReturnType<ModelBrowserState["navigationSnapshot"]>>;
		if (typeof state.query !== "string") return;
		this.#keys.reset();
		this.#search.restoreNavigation({ ...state, value: state.value ?? state.query, focused: state.filterFocused });
		batch(() => {
			this.#publishSearch();
			if (typeof state.selected === "string") this.selectSelector(state.selected);
			const top = typeof state.top === "number" ? state.top : state.top?.item;
			if (typeof top === "number" && Number.isFinite(top)) this.#start.set(this.#clampStart(top));
		});
	}

	#publishSearch(cursor = this.#search.cursor): void {
		const before = this.query;
		const { query, value: text, focused } = this.#search;
		batch(() => {
			this.#line.set({ text, cursor, focused, query, error: compileMenuRegex(text)?.error });
			if (query !== before) this.#applyQuery(true);
		});
		if (query !== before) this.onQueryChange?.(query);
	}

	handleCancel(): void {
		this.#keys.reset();
		if (this.#search.back()) this.#publishSearch();
		else this.onCancel?.();
	}

	handleKey(key: KeyEvent): boolean {
		if (this.#search.handle(key)) {
			this.#keys.reset();
			this.#publishSearch();
			return true;
		}
		const action = this.#keys.read(key);
		if (!action) return false;
		if (action === "pending") return true;
		switch (action.kind) {
			case "search":
				this.focusFilter();
				break;
			case "cancel":
				this.handleCancel();
				break;
			case "move":
				this.moveSelection(action.delta, { wrap: false });
				break;
			case "boundary":
				this.moveSelection((action.edge === "first" ? -1 : 1) * this.visible.length, { wrap: false });
				break;
			case "scroll":
				this.wheel(action.delta, null);
				break;
			case "halfPage":
			case "page": {
				const step = action.kind === "page" ? this.maxVisible : Math.max(1, Math.floor(this.maxVisible / 2));
				this.moveSelection(action.delta * step, { wrap: false });
				break;
			}
			case "toggle":
			case "confirm": {
				const selected = this.selected();
				if (selected) this.onActivate?.(selected);
				break;
			}
			default:
				return false;
		}
		return true;
	}

	/** Embedded hosts own their editor; standalone native edits preview until confirmation. */
	editQuery(line: LineState): void {
		if (this.filterFocused) this.#search.replaceDraft(line);
		else this.#search.restoreNavigation({ value: line.text, query: line.text });
		this.#publishSearch(line.cursor);
	}

	// ─── Pointer ────────────────────────────────────────────────────────────

	/** The wheel pans the window by `delta` rows (never the selection); the hover follows the pointer's row. */
	wheel(delta: number, row: number | null): void {
		batch(() => {
			this.#start.set(this.#clampStart(this.#start() + delta));
			this.#hovered.set(this.#hoverable(row));
		});
	}

	/** Pointer motion over window row `row` (null: off the list). */
	hover(row: number | null): void {
		this.#hovered.set(this.#hoverable(row));
	}

	/** A click on window row `row`: selects it, or activates the selected one. */
	click(row: number): void {
		const index = this.#hoverable(row);
		const item = index === null ? undefined : this.#visible()[index];
		if (index === null || !item || isSeparator(item)) return;
		if (this.filterError) return;
		if (this.filterFocused) {
			this.#search.acceptPreview();
			this.#publishSearch();
		}
		if (index === this.#selected()) {
			this.onActivate?.(item);
			return;
		}
		batch(() => {
			if (!this.#select(index, 1)) return;
			this.#reveal();
			this.onSelectionChange?.(this.selected());
		});
	}

	/** Drop the hover band (the pointer left the list). */
	clearHover(): void {
		this.#hovered.set(null);
	}

	// ─── Facts ──────────────────────────────────────────────────────────────

	/** Measured perf of `item`, else nothing. */
	measured(item: ModelBrowserItem): MeasuredPerf | undefined {
		const perf = this.#perf();
		// Only tier aggregates make the service tier matter: skip the lookup for the rest.
		return measuredPerf(
			perf,
			item,
			hasTieredPerf(perf, item.selector) ? this.source.serviceTierFor?.(item.model) : undefined,
		);
	}

	/** The perf column: measured speed (`25t/s`, `0.5s 25t/s`, with its tier), else the catalog's as `~80t/s`. */
	perfCell(item: ModelBrowserItem, mode: PerfMode): string {
		if (mode === "off") return "";
		return perfText(item, this.measured(item), mode);
	}

	/** The detail line's facts after the name: badges, window, output, price, capabilities, speed, blurb. */
	detailFacts(
		item: ModelBrowserItem,
		options: { badges: boolean; description: boolean; symbol?: (key: string) => string },
	): string[] {
		const model = item.model;
		const facts: string[] = [];
		if (options.badges) {
			if (model.isNew) facts.push("new");
			if (model.isBeta) facts.push("beta");
			if (model.isRecommended) facts.push("recommended");
		}
		const context = this.contextLabel(model);
		if (context) facts.push(`${context} ctx`);
		if (model.maxTokens) facts.push(`${tokenCount(model.maxTokens)} out`);
		facts.push(formatCostDetail(model));
		if (model.reasoning) facts.push("reasoning");
		if (model.input.includes("image")) facts.push("vision");
		const int = intelligenceOf(model);
		if (int !== undefined) facts.push(`${(options.symbol ?? glyph)("icon.intelligence")} ${int}`);
		const measured = this.measured(item);
		if (measured) {
			facts.push(`~${formatTps(measured.perf.tps)}${measured.tier ? ` ${measured.tier}` : ""}`);
			if (measured.perf.ttftMs !== null) facts.push(`${formatTtft(measured.perf.ttftMs)} ttft`);
		} else if (model.tps != null && Number.isFinite(model.tps) && model.tps > 0) {
			facts.push(`~${formatTps(model.tps)}`);
		}
		if (options.description) {
			const description = flatDescription(model.description);
			if (description) facts.push(description);
		}
		return facts;
	}

	/** Visible roles `model` holds, as detail chips. */
	roleChips(model: Model): RoleChip[] {
		return heldRoles(model, this.#roles(), this.source).map(({ role, assignment }) => ({
			label: roleChipLabel(role, this.source),
			auto: assignment.autoSelected,
			color: this.source.getRoleInfo(role).color,
			level: assignment.thinkingLevel,
		}));
	}

	#displayName(item: ModelBrowserItem): string | undefined {
		if (item.provider === "") return undefined;
		return this.#pickerNames() || providerEntry(item.provider)?.useModelNamesInPicker ? item.model.name : undefined;
	}

	/** One model row's facts. */
	rowView(item: ModelBrowserItem): ModelRowView {
		const model = item.model;
		const window = model.contextWindow ?? 0;
		const unavailable = this.#availabilityReason(item);
		const displayName = this.#displayName(item);
		return {
			selector: item.selector,
			provider: item.provider,
			id: item.id,
			...(item.labelColor ? { labelColor: item.labelColor } : {}),
			...(item.discovery ? { discovery: item.discovery } : {}),
			...(displayName !== undefined ? { displayName } : {}),
			current: item.selector === this.#current(),
			...(this.isOverContext(item) ? { overContext: tokenCount(window) } : {}),
			...(intelligenceOf(model) !== undefined ? { intelligence: intelligenceOf(model) } : {}),
			ctx: this.contextLabel(model),
			...(unavailable ? { unavailable } : {}),
			cost: formatCostPair(model),
			perf: { tps: this.perfCell(item, "tps"), full: this.perfCell(item, "full") },
		};
	}

	/** The terminal snapshot; `symbol` resolves the theme's glyphs. */
	view(symbol: (key: string) => string = glyph): ModelBrowserView {
		const rows = this.#visible();
		const max = this.#maxVisible();
		const start = this.#start();
		const end = Math.min(start + max, rows.length);
		const window: (ModelRowView | null)[] = [];
		const headings: Record<number, string> = {};
		const first = this.section(rows[start]);
		if (first && !isSeparator(rows[start])) headings[-1] = first;
		for (let i = start; i < end; i++) {
			const row = rows[i]!;
			if (isSeparator(row)) {
				const heading = this.section(row);
				if (heading) headings[i - start] = heading;
			}
			window.push(isSeparator(row) ? null : this.rowView(row));
		}
		const selected = this.selected();
		const query = this.#line();
		return {
			query: query.text,
			filterFocused: query.focused,
			cursor: query.cursor,
			focused: this.#focused(),
			providerPlacement: !this.#showProvider() ? "none" : this.#pickerNames() ? "suffix" : "prefix",
			rows: window,
			headings,
			total: rows.length,
			start,
			maxVisible: max,
			selected: this.#selected(),
			hovered: this.#hovered(),
			empty: this.listState?.text ?? "",
			detail: selected
				? {
						facts: [
							this.#pickerNames() && selected.provider !== "" ? selected.selector : selected.model.name,
							...this.detailFacts(selected, { badges: true, description: true, symbol }),
						],
						...(this.isOverContext(selected)
							? { overContext: [tokenCount(this.#contextTokens), tokenCount(selected.model.contextWindow ?? 0)] }
							: {}),
						current: selected.selector === this.#current(),
						roles: this.roleChips(selected.model),
					}
				: undefined,
		};
	}

	// ─── Picker (`picker` kind) ─────────────────────────────────────────────

	/** A picker row's label: a quick role's `@role` key, a model name, or a provider label and model id. */
	pickerLabel(item: ModelBrowserItem): string {
		if (item.provider === "") return item.id;
		return this.#displayName(item) ?? `${providerDisplayName(item.provider)}/${item.id}`;
	}

	/** The row store for the inputs as they are now: this browser's, the shared one, or a fresh one. */
	#pickerRowStore(): PickerRowStore {
		const perf = this.#perf();
		const key: PickerRowKey = {
			roles: this.#roles(),
			perf,
			preferences: this.source.preferences ?? this.source,
			revision: this.source.revision,
			pickerNames: this.#pickerNames(),
			markOverContext: this.#markOverContext(),
			icons: providerIconsRevision(),
		};
		const current = this.#pickerRows;
		if (current && current.perf === perf && storeServes(current.store, key)) return current.store;
		let store = sharedPickerRows;
		if (!store || !storeServes(store, key) || !samePerf(store.perf, perf)) {
			store = {
				...key,
				until: Number.POSITIVE_INFINITY,
				held: heldRolesByModel(key.roles, this.source),
				tiers: tieredPerf(perf),
				rows: new Map(),
			};
			sharedPickerRows = store;
		}
		this.#pickerRows = { perf, store };
		return store;
	}

	/** `item`'s row from `store`, built when missing or when the service tier picking its perf or its context flag moved. */
	#pickerItem(item: ModelBrowserItem, store: PickerRowStore): TspPickerItem {
		const tier = store.tiers.has(item.selector) ? this.source.serviceTierFor?.(item.model) : undefined;
		const overContext = this.isOverContext(item) ? this.#contextTokens : 0;
		const cached = store.rows.get(item);
		if (cached && cached.tier === tier && cached.overContext === overContext) return cached.row;
		const model = item.model;
		store.until = Math.min(store.until, nextPriceChange(model));
		const facts: Record<string, TspText | number> = {};
		const int = intelligenceOf(model);
		if (int !== undefined) facts.int = String(int);
		const speed = perfText(item, measuredPerf(store.perf, item, tier, store.tiers), "tps")
			.replace(/\s*t\/s\s*/, " ")
			.trim();
		if (speed) facts.speed = speed;
		const effective = this.source.effectiveContextWindowFor?.(model) ?? model.contextWindow;
		if (effective) facts.ctx = effective === model.contextWindow ? effective : `${tokenCount(effective)}*`;
		facts.price = pickerPrice(model);
		if (item.discovery) facts.discovered = item.discovery.date;
		const badges: { text: string; tone?: "accent" | "warning" | "success"; title?: string }[] = [];
		if (item.discovery?.unavailable) badges.push({ text: t("overlaysModel.browser.unavailable"), tone: "warning" });
		if (overContext) {
			badges.push({
				text: `ctx>${tokenCount(model.contextWindow ?? 0)}`,
				tone: "warning",
				title: `Context ${tokenCount(this.#contextTokens)} exceeds this model's limit; picking it compacts first`,
			});
		}
		if (model.isNew) badges.push({ text: "new", tone: "accent" });
		if (model.isBeta) badges.push({ text: "beta", tone: "warning" });
		if (isFreeModel(model)) badges.push({ text: "free", tone: "success" });
		const chips = (store.held.get(modelIdentityKey(model)) ?? []).map(({ role, assignment }) => {
			const dot = thinkingDotToken(assignment.thinkingLevel);
			return {
				text: roleChipLabel(role, this.source),
				on: !assignment.autoSelected,
				...(assignment.autoSelected ? { auto: true } : {}),
				...(dot ? { dot } : {}),
			};
		});
		// Quick-role rows (`@role`) name the role and trail the model they apply.
		const quickRole = item.provider === "" && item.id.startsWith("@");
		const label = this.pickerLabel(item);
		const reason = this.#availabilityReason(item);
		const title = [
			...(item.provider !== "" && label !== item.selector ? [item.selector] : []),
			...(model.int != null && Number.isFinite(model.int) ? [`Intelligence ${Math.round(model.int)}`] : []),
		].join(" · ");
		const row: TspPickerItem = {
			id: item.selector,
			label: item.discovery ? [{ t: `${glyph("provenance.star")} `, s: item.discovery.color }, { t: label }] : label,
			mark: providerMark(model.provider),
			mono: true,
			...(quickRole ? { detail: `${model.provider}/${model.id}` } : {}),
			...(reason ? { detail: [{ t: reason, s: "error" }] } : {}),
			facts,
			...(badges.length > 0 ? { badges: badges.slice(0, 3) } : {}),
			...(chips.length > 0 ? { chips } : {}),
			...(title ? { title } : {}),
		};
		store.rows.set(item, { row, tier, overContext });
		return row;
	}

	/**
	 * Picker rows for `catalogue`. A catalogue that differs from the rows
	 * last sent whole in up to a quarter of them patches it (`itemsAdd`,
	 * `itemsDel`; a patched row stays in the patch), else it is sent whole.
	 */
	pickerItems(catalogue: readonly ModelBrowserItem[]): PickerCatalogue {
		this.#syncAvailability();
		return this.#pickerItemsNow(catalogue);
	}

	/**
	 * Builds the picker rows of `catalogue` into the shared row store ahead of
	 * a picker reading them, a row per step; stops when the inputs move.
	 */
	*pickerItemsWork(catalogue: readonly ModelBrowserItem[]): Generator<void, void, undefined> {
		const store = this.#pickerRowStore();
		for (const item of catalogue) {
			if (this.#pickerRowStore() !== store) return;
			this.#pickerItem(item, store);
			yield;
		}
	}

	#pickerItemsNow(catalogue: readonly ModelBrowserItem[]): PickerCatalogue {
		const store = this.#pickerRowStore();
		const rows = catalogue.map(item => this.#pickerItem(item, store));
		// The same rows again (a query or selection moved): the same patch.
		const last = this.#pickerLast;
		if (last && sameItems(last.rows, rows)) return last.catalogue;
		const result = this.#pickerPatch(rows);
		this.#pickerLast = { rows, catalogue: result };
		return result;
	}

	#pickerPatch(rows: readonly TspPickerItem[]): PickerCatalogue {
		const base = this.#pickerBase;
		if (base) {
			const baseById = new Map(base.map(row => [row.id, row]));
			const listed = new Set(rows.map(row => row.id));
			const add = rows.filter(row => {
				if (this.#pickerPatched.has(row.id)) return true;
				const sent = baseById.get(row.id);
				return sent !== row && !Bun.deepEquals(sent, row);
			});
			const del: string[] = [];
			for (const row of base) if (!listed.has(row.id)) del.push(row.id);
			for (const id of this.#pickerPatched) if (!baseById.has(id) && !listed.has(id)) del.push(id);
			if (add.length + del.length === 0) return { items: base };
			if ((add.length + del.length) * 4 <= base.length) {
				for (const row of add) this.#pickerPatched.add(row.id);
				for (const id of del) this.#pickerPatched.add(id);
				return {
					items: base,
					...(add.length > 0 ? { itemsAdd: add } : {}),
					...(del.length > 0 ? { itemsDel: del } : {}),
				};
			}
		}
		this.#pickerBase = rows;
		this.#pickerPatched.clear();
		return { items: rows };
	}

	/**
	 * The visible rows as picker `order` (the Recent block under "Recent",
	 * then the rest per provider or under `grouping.rest`), the query's hit
	 * ranges, and the selectable count.
	 */
	pickerOrder(grouping: PickerGrouping): {
		order: (string | TspPickerGroup)[];
		hits: Record<string, [number, number][]> | undefined;
		count: number;
	} {
		const visible = this.#visible();
		const query = this.query.trim();
		const split = visible.indexOf(SEPARATOR);
		const order: (string | TspPickerGroup)[] = [];
		let count = 0;
		const push = (rows: readonly BrowserRow[]): void => {
			for (const row of rows) {
				if (isSeparator(row)) continue;
				order.push(row.selector);
				count++;
			}
		};
		const grouped = this.#availability && !this.#base[0]?.discovery && !query && grouping.rest !== null;
		const end = grouped ? visible.indexOf(UNAVAILABLE) : -1;
		const head = visible[0];
		const onlyRestricted =
			grouped &&
			head &&
			!isSeparator(head) &&
			!isRecentOrRole(head, this.#roles.peek(), this.#mru.peek()) &&
			this.#availabilityReason(head) &&
			end < 0;
		const restricted = end >= 0 ? visible.slice(end + 1) : onlyRestricted ? visible : [];
		const available = end >= 0 ? visible.slice(0, end) : onlyRestricted ? [] : visible;
		const first = available[0];
		const allRecent =
			grouped && first && !isSeparator(first) && isRecentOrRole(first, this.#roles.peek(), this.#mru.peek());
		const recent = split > 0 ? available.slice(0, split) : allRecent ? available : [];
		const rest = split > 0 ? available.slice(split + 1) : allRecent ? [] : available;
		if (grouping.rest === null) push(visible);
		else {
			if (recent.length > 0) {
				order.push({ group: "recent", label: "Recent", count: recent.length });
				push(recent);
			}
			if (grouping.providers) {
				for (let start = 0; start < rest.length;) {
					const provider = (rest[start] as ModelBrowserItem).provider;
					let end = start + 1;
					while (end < rest.length && (rest[end] as ModelBrowserItem).provider === provider) end++;
					order.push({
						group: `provider:${provider}:${start}`,
						label: providerDisplayName(provider),
						count: end - start,
					});
					push(rest.slice(start, end));
					start = end;
				}
			} else {
				if ((recent.length > 0 || restricted.length > 0) && rest.length > 0)
					order.push({ group: "rest", label: grouping.rest, count: rest.length });
				push(rest);
			}
			if (restricted.length) {
				order.push({
					group: "unavailable",
					label: t("overlaysModel.browser.unavailableOrRecentlyFailed"),
					count: restricted.length,
				});
				push(restricted);
			}
		}
		let hits: Record<string, [number, number][]> | undefined;
		if (query) {
			hits = {};
			const scoped = parseProviderScopedQuery(query);
			for (const row of visible) {
				if (isSeparator(row)) continue;
				const ranges =
					scoped && inProviderScope(scoped, row.provider)
						? this.#scopedHits(row, scoped.provider, scoped.model)
						: fuzzyHits(this.pickerLabel(row), query);
				if (ranges) {
					const offset = row.discovery ? glyph("provenance.star").length + 1 : 0;
					hits[row.selector] = offset ? ranges.map(([start, end]) => [start + offset, end + offset]) : ranges;
				}
			}
		}
		return { order, hits, count };
	}

	/** The search, column and row props of a model picker sheet. */
	pickerRows(catalogue: PickerCatalogue, grouping: PickerGrouping, current: string | undefined) {
		const view = this.pickerOrder(grouping);
		return {
			query: this.value,
			cursor: this.cursor,
			columns: this.#base[0]?.discovery ? NEW_MODEL_PICKER_COLUMNS : MODEL_PICKER_COLUMNS,
			...catalogue,
			order: view.order,
			...(view.hits ? { hits: view.hits } : {}),
			selected: this.pickerSelected,
			...(current ? { current: [current] } : {}),
			total: this.baseCount,
			...pickerListState(this.listState),
		};
	}

	// ─── Internals ──────────────────────────────────────────────────────────

	#scopedHits(item: ModelBrowserItem, provider: string, model: string): [number, number][] | undefined {
		const name = this.#displayName(item);
		if (name !== undefined) return fuzzyHits(name, model);
		const providerLabel = providerDisplayName(item.provider);
		const idHits = fuzzyHits(item.id, model) ?? [];
		const offset = providerLabel.length + 1;
		const ranges = [
			...(fuzzyHits(providerLabel, provider) ?? []),
			...idHits.map(([start, end]): [number, number] => [start + offset, end + offset]),
		];
		return ranges.length > 0 ? ranges : undefined;
	}

	#syncAffinity(): void {
		this.#affinity = buildSearchAffinity(this.source.modelProviderOrder, this.#roles.peek(), this.#mru.peek());
	}

	#availabilityReason(item: ModelBrowserItem): string | undefined {
		if (!this.#availability || !item.provider || item.discovery) return undefined;
		if (!this.#reasons.has(item)) {
			const reason = this.#availability.availabilityFor(item.model)?.reason;
			this.#reasons.set(item, flatDescription(reason) || undefined);
		}
		return this.#reasons.get(item);
	}

	#syncAvailability(): void {
		const next = this.source.modelAvailability;
		if (next === this.#availability) return;
		this.#availability = next;
		this.#reasons = new WeakMap();
		const selected = this.#visible.peek()[this.#selected.peek()];
		batch(() => {
			this.#items.set(this.#browseRows());
			this.#refilter(selected && !isSeparator(selected) ? selected.selector : undefined);
			this.#reveal();
		});
	}

	#browseRows(): BrowserRow[] {
		if (this.#base[0]?.discovery) return this.#base.slice();
		if (!this.#availability || !this.#base[0]?.provider) return this.#withSeparator(this.#base);
		const recent: BrowserRow[] = [];
		const ordinary: ModelBrowserItem[] = [];
		const restricted: ModelBrowserItem[] = [];
		for (const item of this.#base) {
			if (isRecentOrRole(item, this.#roles.peek(), this.#mru.peek())) recent.push(item);
			else if (this.#availabilityReason(item)) restricted.push(item);
			else ordinary.push(item);
		}
		if (ordinary.length) {
			if (recent.length) recent.push(SEPARATOR);
			recent.push(...ordinary);
		}
		if (restricted.length) {
			if (recent.length) recent.push(UNAVAILABLE);
			recent.push(...restricted);
		}
		return recent;
	}

	/** Headings occupy the blank row above the list or an existing non-selectable rule. */
	section(row: BrowserRow | undefined): string | undefined {
		if (!this.#availability || this.query.trim() || !row || this.#base[0]?.discovery) return undefined;
		if (row === UNAVAILABLE) return t("overlaysModel.browser.unavailableOrRecentlyFailed");
		if (isSeparator(row)) return t("overlaysModel.browser.models");
		if (!row.provider) return undefined;
		if (isRecentOrRole(row, this.#roles.peek(), this.#mru.peek())) return t("overlaysModel.browser.recent");
		return this.#availabilityReason(row)
			? t("overlaysModel.browser.unavailableOrRecentlyFailed")
			: t("overlaysModel.browser.models");
	}

	contextLabel(model: Model): string | undefined {
		const window = this.source.effectiveContextWindowFor?.(model) ?? model.contextWindow;
		return window ? tokenCount(window) + (window !== model.contextWindow ? "*" : "") : undefined;
	}

	/** `items` with the Recent rule after its block (none when the block is empty or everything). */
	#withSeparator(items: readonly BrowserRow[]): BrowserRow[] {
		const models = items.filter((row): row is ModelBrowserItem => !isSeparator(row));
		const recent = recentBlockLength(models, this.#roles.peek(), this.#mru.peek());
		return recent > 0 ? [...models.slice(0, recent), SEPARATOR, ...models.slice(recent)] : models;
	}

	/** The rows a non-blank query lists. */
	#rank(query: string): BrowserRow[] {
		const items = this.#items.peek();
		const models = items.filter((row): row is ModelBrowserItem => !isSeparator(row));
		const pattern = compileMenuRegex(query);
		if (pattern) return models.filter(item => !!pattern.regex && modelMatchesRegex(item, pattern.regex));
		if (this.#preserveOrder.peek()) {
			const matches = this.#searchIndex?.rank(models, query) ?? fuzzyRank(models, query, modelSearchText);
			return this.#withSeparator(matches.map(r => r.item));
		}
		let cached = this.#ranker;
		if (cached?.source !== items || cached.affinity !== this.#affinity) {
			cached = {
				source: items,
				affinity: this.#affinity,
				ranker: new ModelItemRanker(models, {
					roles: this.#roles.peek(),
					mruOrder: this.#mru.peek(),
					affinity: this.#affinity,
				}),
			};
			this.#ranker = cached;
		}
		const ranked = cached.ranker.rank(query, this.#searchIndex);
		if (this.#base[0]?.discovery)
			return ranked.slice().sort((a, b) => b.discovery!.timestamp - a.discovery!.timestamp);
		return this.#availability ? ranked : this.#withSeparator(ranked);
	}

	/** Recompute the visible rows; the selection lands on `preferred` when listed, else the first model. */
	#refilter(preferred: string | undefined): void {
		const query = this.query;
		const rows = query.trim() ? this.#rank(query) : this.#items.peek();
		this.#visible.set(rows);
		let index = -1;
		if (preferred !== undefined) index = rows.findIndex(row => !isSeparator(row) && row.selector === preferred);
		this.#selected.set(index >= 0 ? index : this.#coerce(rows, 0, 1));
	}

	/**
	 * Re-apply the query after it changed. The selection resets to the first
	 * row unless every choice up to it is unchanged; a blank query re-seats
	 * the rule on the base order.
	 */
	#applyQuery(resetChangedPrefix: boolean): void {
		const previous = this.#visible.peek();
		const previousIndex = this.#selected.peek();
		const previousRow = previous[previousIndex];
		const previousKey = previousRow && !isSeparator(previousRow) ? previousRow.selector : undefined;
		if (!this.query.trim()) this.#items.set(this.#browseRows());
		this.#refilter(resetChangedPrefix ? undefined : previousKey);
		if (resetChangedPrefix && previousKey && this.#stablePrefix(previous, previousIndex)) {
			const index = this.#visible.peek().findIndex(row => !isSeparator(row) && row.selector === previousKey);
			if (index >= 0) this.#select(index, 1);
		}
		this.#reveal();
		this.onSelectionChange?.(this.selected());
	}

	/** Whether the new rows keep every model up to the previous selection, in order. */
	#stablePrefix(previous: readonly BrowserRow[], previousIndex: number): boolean {
		const current = this.#visible.peek();
		let at = 0;
		for (let i = 0; i <= previousIndex; i++) {
			const before = previous[i];
			if (!before || isSeparator(before)) continue;
			let found: ModelBrowserItem | undefined;
			while (at < current.length) {
				const candidate = current[at++];
				if (candidate && !isSeparator(candidate)) {
					found = candidate;
					break;
				}
			}
			if (found?.selector !== before.selector) return false;
		}
		return true;
	}

	/** Select `index` (a rule moves on in `direction`); false when the selection did not move. */
	#select(index: number, direction: -1 | 1): boolean {
		const next = this.#coerce(this.#visible.peek(), index, direction);
		if (next === this.#selected.peek()) return false;
		this.#selected.set(next);
		return true;
	}

	/** `index` clamped into `rows`, moved off the rule (`direction` first); -1 for no rows. */
	#coerce(rows: readonly BrowserRow[], index: number, direction: -1 | 1): number {
		if (rows.length === 0) return -1;
		const clamped = Math.max(0, Math.min(Math.trunc(index), rows.length - 1));
		if (!isSeparator(rows[clamped])) return clamped;
		for (let next = clamped + direction; next >= 0 && next < rows.length; next += direction)
			if (!isSeparator(rows[next])) return next;
		for (let next = clamped - direction; next >= 0 && next < rows.length; next -= direction)
			if (!isSeparator(rows[next])) return next;
		return clamped;
	}

	#clampStart(start: number): number {
		return Math.max(
			0,
			Math.min(Math.trunc(start), Math.max(0, this.#visible.peek().length - this.#maxVisible.peek())),
		);
	}

	#clampWindow(): void {
		this.#start.set(this.#clampStart(this.#start.peek()));
	}

	/** Scroll just enough to show the selection. */
	#reveal(): void {
		const total = this.#visible.peek().length;
		const height = this.#maxVisible.peek();
		if (total === 0) {
			this.#start.set(0);
			return;
		}
		const selected = Math.max(0, Math.min(this.#selected.peek(), total - 1));
		let start = this.#clampStart(this.#start.peek());
		if (selected < start) start = selected;
		else if (selected >= start + height) start = selected - height + 1;
		this.#start.set(this.#clampStart(start));
	}

	/** The list index under window row `row`; null off the list or on the rule. */
	#hoverable(row: number | null): number | null {
		if (row === null || row < 0) return null;
		const start = this.#start.peek();
		const end = Math.min(start + this.#maxVisible.peek(), this.#visible.peek().length);
		if (row >= end - start) return null;
		const index = start + row;
		return isSeparator(this.#visible.peek()[index]) ? null : index;
	}
}

const UNICODE_GLYPHS = presetSymbols("unicode");

/** A unicode-preset glyph for native text (`status.enabled` → `●`). */
export function glyph(key: string): string {
	return UNICODE_GLYPHS[key] ?? "";
}

/**
 * The thinking glyph of a role chip: ⦸ for off, the level's own (its first word) otherwise; none for
 * inherit. `symbol` resolves glyph keys: the theme's symbol preset in the terminal, unicode by default.
 */
export function thinkingGlyph(level: ConfiguredThinkingLevel, symbol: (key: string) => string = glyph): string {
	if (level === ThinkingLevel.Inherit) return "";
	if (level === ThinkingLevel.Off) return symbol("status.disabled");
	const levelSymbol = symbol(`thinking.${level === "auto" ? "autoPending" : level}`);
	const space = levelSymbol.indexOf(" ");
	return space < 0 ? levelSymbol : levelSymbol.slice(0, space);
}
