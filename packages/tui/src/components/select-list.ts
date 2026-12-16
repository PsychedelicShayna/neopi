import { popLoopPhase, pushLoopPhase } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { resolveListState, type ListSourceState, type ListState } from "./list-state";
import { MenuSelection } from "./menu-selection";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	type MenuNavAction,
	type MenuViewportPosition,
} from "./menu-navigation";
import { compileMenuRegex } from "../menu-search";
import { type MouseRoutable, routeSelectListMouse, type SgrMouseEvent } from "../mouse";
import { col, node, span } from "../native/describe";
import { sameItems, sameProps } from "../native/memo";
import { plainLine } from "../native/spans";
import type { TspProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext, NativeChild, NativeNode, NativeUiEvent } from "../native/node";
import type { SymbolTheme } from "../symbols";
import { type EntryProvenance, provenanceColor, provenanceGlyph, provenanceSuffix } from "../theme/provenance";
import type { Component } from "../tui";
import { Ellipsis, padding, replaceTabs, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils";
import { ScrollView } from "./scroll-view";

const DEFAULT_PRIMARY_COLUMN_WIDTH = 32;
const PRIMARY_COLUMN_GAP = 2;
const MIN_DESCRIPTION_WIDTH = 10;

const DEFAULT_CURSOR_SYMBOL = ">";

function sanitizeSingleLine(text: string): string {
	return replaceTabs(text)
		.replace(/[\r\n]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));

/** Described `item` node cached on the item, rebuilt only when its visible fields change. */
const kNativeItem = Symbol("selectList.nativeItem");

interface NativeDescribedItem extends SelectItem {
	[kNativeItem]?: { signature: string; node: NativeNode };
}

export interface SelectItem {
	value: string;
	label: string;
	description?: string;
	/** Display-only origin; not included in matching or activation. */
	provenance?: EntryProvenance;
	/** Optional type-indicator glyph rendered in an aligned column before the label */
	icon?: string;
	/** Named icon a TSP terminal draws from its own set (replaces the {@link icon} glyph natively). */
	iconName?: string;
	/** Native detail text when it differs from the ANSI {@link description} (which may embed {@link state}). */
	nativeDetail?: string;
	/** Live state drawn right-aligned natively ("demo/demo", "off"). */
	state?: string;
	/** Dim hint text shown inline after cursor when this item is selected */
	hint?: string;
	/** Disabled rows stay visible but are skipped by navigation and cannot activate. */
	disabled?: boolean;
	/** When set, activation requires a second Enter/click and this text becomes the status line. */
	confirmation?: string;
	/** Additional text included by the default fuzzy filter without being rendered. */
	searchText?: string;
}

const EMPTY_ITEMS: readonly SelectItem[] = [];

export interface SelectListTheme {
	selectedPrefix: (text: string) => string;
	selectedText: (text: string) => string;
	description: (text: string) => string;
	scrollInfo: (text: string) => string;
	noMatch: (text: string) => string;
	symbols: SymbolTheme;
	/** Style for the type-icon column on unselected rows. Defaults to plain text. */
	icon?: (text: string) => string;
	/** Hover band applied to the full row under the mouse pointer. */
	hovered?: (text: string) => string;
}

export interface SelectListTruncatePrimaryContext {
	text: string;
	maxWidth: number;
	columnWidth: number;
	item: SelectItem;
	isSelected: boolean;
}

/** State supplied to a rich SelectList row renderer or measurer. */
export interface SelectListRenderItemContext {
	item: SelectItem;
	index: number;
	width: number;
	selected: boolean;
	hovered: boolean;
	pendingConfirmation: boolean;
	theme: SelectListTheme;
}

/** Current controlled menu state supplied to a custom status renderer. */
export interface SelectListStatusContext {
	query: string;
	selectedIndex: number;
	visibleCount: number;
	totalCount: number;
	pendingItem: SelectItem | undefined;
}

export interface SelectListLayoutOptions {
	minPrimaryColumnWidth?: number;
	maxPrimaryColumnWidth?: number;
	truncatePrimary?: (context: SelectListTruncatePrimaryContext) => string;
	/** Allow `/` to focus the filter when the item count exceeds maxVisible. Defaults to true. */
	overflowSearch?: boolean;
	/** Search activation policy. `overflowSearch` remains authoritative when this is omitted. */
	search?: "overflow" | "always" | "never";
	/** Treat Space as Enter. Disable for destructive or credential choices. Defaults to true. */
	activateOnSpace?: boolean;
	/** Domain-specific filtering/ranking. Selection is retained by item value when possible. */
	filterItems?: (items: readonly SelectItem[], query: string) => readonly SelectItem[];
	/** Custom rich-row renderer. Every returned line is mouse-hit-tested as the same item. */
	renderItem?: (context: SelectListRenderItemContext) => readonly string[];
	/** Cheap row measurement for custom renderers; defaults to calling renderItem and reading its length. */
	measureItem?: (context: SelectListRenderItemContext) => number;
	/** How to create or configure the first item, when this collection is empty. */
	emptyText?: string;
	/** No-match message (after filtering). */
	noMatchText?: string;
	/** Initial status if this collection is not ready to show choices. */
	sourceState?: ListSourceState;
	/** Optional status renderer. Return undefined to omit the status row. */
	statusText?: (context: SelectListStatusContext) => string | undefined;
	/** Whether single-step keyboard navigation wraps at the edges. Defaults to true. */
	wrapNavigation?: boolean;
	/**
	 * Wrap long descriptions onto continuation rows indented under the
	 * description column instead of truncating. Defaults to false so existing
	 * single-line consumers are unaffected. Navigation remains item-to-item;
	 * the scrollbar tracks visual rows so the thumb stays correct when items
	 * wrap unevenly.
	 */
	wrapDescription?: boolean;
	/**
	 * Cap wrapped descriptions at this many visual rows; the last kept row is
	 * ellipsized. Only meaningful with `wrapDescription`.
	 */
	maxDescriptionRows?: number;
}

/** What {@link SelectList.navigationState} captures for menu history and drafts. */
export interface SelectListNavigationState {
	selectedValue: string | undefined;
	filter: string;
	viewportTop: MenuViewportPosition | number | undefined;
	filterFocused?: boolean;
	filterCursor?: number;
	filterDraft?: string;
}

type SelectItemLayout =
	| {
			kind: "description";
			prefix: string;
			iconCell: string;
			truncatedValue: string;
			spacing: string;
			descriptionSingleLine: string;
			descriptionStart: number;
			remainingWidth: number;
	  }
	| {
			kind: "primary";
			prefix: string;
			iconCell: string;
			truncatedValue: string;
			spacing: "";
	  };

export class SelectList implements Component, MouseRoutable {
	/**
	 * Sanitized `{label, description}` per item object. `sanitizeSingleLine`
	 * is 3 passes + 2 regex execs per call and render() used to run it up to
	 * 3x per item per frame (column widths, row counts, item render). Items
	 * are host-owned and stable across frames; the map is cleared when the
	 * visible item list identity changes.
	 */
	#sanitized = new WeakMap<
		SelectItem,
		{ sourceLabel: string; sourceDescription: string | undefined; label: string; description: string | undefined }
	>();
	#maxVisible: number;
	#preferredRows: number;
	#selection: MenuSelection<SelectItem>;
	#sourceState: ListSourceState | undefined;
	#hoveredIndex: number | null = null;
	/** Per-render map of 0-based output line → filtered-item index. */
	#hitRows: (number | undefined)[] = [];
	#nativeList?: { props: TspProps<"list">; items: readonly NativeNode[]; node: NativeNode };
	#nativeRoot?: { list: NativeNode; status: string; node: NativeNode };
	/** Typed text marked at the start of native item labels (an autocomplete popup's query). */
	#nativeMark: string | undefined;
	/** The filter field; its value is pushed into the selection's query. Focused only through `/`. */
	readonly #search = new MenuSearchField();
	readonly #keys = new MenuKeyReader();
	readonly #viewport = new MenuViewport();
	#columnMetricsCache?: { items: readonly SelectItem[]; primaryColumnWidth: number; iconColumnWidth: number };
	#rowCountsCache?: {
		items: readonly SelectItem[];
		width: number;
		primaryColumnWidth: number;
		iconColumnWidth: number;
		counts: readonly number[];
	};

	onSelect?: (item: SelectItem) => void;
	onCancel?: () => void;
	onSelectionChange?: (item: SelectItem) => void;

	constructor(
		items: ReadonlyArray<SelectItem>,
		maxVisible: number,
		private readonly theme: SelectListTheme,
		private readonly layout: SelectListLayoutOptions = {},
	) {
		this.#maxVisible = Math.max(1, Math.trunc(maxVisible));
		this.#preferredRows = this.#maxVisible;
		this.#sourceState = layout.sourceState;
		this.#selection = new MenuSelection(items, {
			getKey: item => item.value,
			getSearchText: item => this.#getFilterText(item),
			isDisabled: item => item.disabled === true,
			requiresConfirmation: item => item.confirmation !== undefined,
			filter: layout.filterItems,
		});
	}
	/** Return item, selection, and filter state for debug inspection. */
	debugState(): Record<string, unknown> {
		const selected = this.#selection.selectedItem;
		return {
			itemCount: this.#selection.items.length,
			filteredItemCount: this.#selection.visibleItems.length,
			selectedIndex: this.#selection.selectedIndex,
			selectedItemId: selected?.value ?? null,
			selectedItemLabel: selected?.label ?? null,
			filterText: this.#selection.query,
			pendingItemId: this.#selection.pendingKey ?? null,
			maxVisible: this.#maxVisible,
			filterFocused: this.#search.focused,
			viewportTop: this.#viewport.top ?? null,
		};
	}

	/** Hosts route focused filter input before their own printable shortcuts. */
	get filterFocused(): boolean {
		return this.#search.focused;
	}

	/** Selection, filter, and scroll position, for menu history and drafts to restore. */
	navigationState(): SelectListNavigationState {
		return {
			selectedValue: this.#selection.selectedKey,
			filter: this.#search.confirmedQuery,
			viewportTop: this.#viewport.top,
			filterFocused: this.#search.focused,
			filterCursor: this.#search.cursor,
			...(this.#search.focused ? { filterDraft: this.#search.value } : {}),
		};
	}

	/** Reapply selection, field focus/caret, and viewport without activating a row. */
	restoreNavigationState(state: SelectListNavigationState): void {
		this.#keys.reset();
		this.#search.restoreNavigation({
			value: state.filterDraft ?? state.filter,
			query: state.filter,
			focused: state.filterFocused === true,
			cursor: state.filterCursor ?? state.filter.length,
		});
		this.#setFilter(this.#search.query, false);
		if (state.selectedValue !== undefined) this.#selection.setSelectedKey(state.selectedValue);
		this.#viewport.setTop(state.viewportTop);
	}

	navigationSnapshot(): SelectListNavigationState {
		return this.navigationState();
	}

	restoreNavigation(snapshot: unknown): void {
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as Partial<SelectListNavigationState>;
		if (typeof state.filter !== "string") return;
		if (state.selectedValue !== undefined && typeof state.selectedValue !== "string") return;
		this.restoreNavigationState({
			filter: state.filter,
			selectedValue: state.selectedValue,
			viewportTop: state.viewportTop,
			filterFocused: state.filterFocused === true,
			filterCursor: typeof state.filterCursor === "number" ? state.filterCursor : undefined,
			filterDraft: typeof state.filterDraft === "string" ? state.filterDraft : undefined,
		});
	}

	/** Refit the visible row budget (hosts clamp the list to available height). */
	setMaxVisible(rows: number): void {
		this.#maxVisible = Math.max(1, Math.trunc(rows));
		this.#preferredRows = this.#maxVisible;
	}

	/** Space for one choice plus a status/filter row when the choices overflow. */
	get minimumRows(): number {
		return this.#shouldRenderSearchStatus(1) ? 2 : 1;
	}

	/** Fit both the choices and their search/status row into a form's remaining space. */
	fitRows(rows: number): void {
		const candidate = Math.max(1, Math.min(this.#preferredRows, rows));
		const budget = this.#shouldRenderSearchStatus(candidate)
			? Math.max(1, Math.min(this.#preferredRows, rows - 1))
			: candidate;
		if (budget < this.#maxVisible) this.#viewport.reveal();
		this.#maxVisible = budget;
	}

	/** Report a blocked source without replacing the rows that will return when it is ready. */
	setSourceState(state: ListSourceState | undefined): void {
		this.#sourceState = state;
		this.#selection.cancelConfirmation();
		this.#hitRows = [];
	}

	listState(): ListState | undefined {
		const visibleCount = this.#selection.visibleItems.length;
		const filterError = compileMenuRegex(this.#search.value)?.error;
		if (visibleCount > 0 && !this.#sourceState && !filterError) return undefined;
		return resolveListState({
			sourceCount: this.#selection.items.length,
			visibleCount,
			filtered: this.#selection.query.trim().length > 0,
			filterError,
			source: this.#sourceState,
			empty: this.layout.emptyText,
			noMatches: this.layout.noMatchText,
		});
	}

	/** Replace the filter text (caret to end) and refilter. */
	setFilter(filter: string): void {
		this.#selection.cancelConfirmation();
		this.#search.setValue(filter);
		this.#setFilter(this.#search.query, true);
	}

	/** Replace controlled items while retaining the selected value when possible. */
	setItems(items: readonly SelectItem[]): void {
		if (this.#selection.setItems(items)) {
			this.#viewport.reveal();
			this.#notifySelectionChange();
		}
	}

	setSelectedIndex(index: number): void {
		if (this.#selection.setSelectedIndex(index)) this.#viewport.reveal();
	}

	/** Select a visible item by its stable value. */
	setSelectedValue(value: string): void {
		if (this.#selection.setSelectedKey(value)) this.#viewport.reveal();
	}

	/** Leave the rows available, but do not replace a missing target with another. */
	clearSelection(): void {
		this.#selection.clearSelection();
	}

	/** Every item, before filtering. */
	get items(): readonly SelectItem[] {
		return this.#selection.items;
	}

	getFilter(): string {
		return this.#selection.query;
	}

	/**
	 * What a native `picker` shows: the filtered items in order, the selected
	 * and pending values, the query and its caret (UTF-16 offset).
	 */
	pickerView(): {
		readonly items: readonly SelectItem[];
		readonly selected: string | null;
		readonly pending: string | null;
		readonly query: string;
		readonly cursor: number;
	} {
		const blocked = this.#isBlocked();
		return {
			items: blocked ? EMPTY_ITEMS : this.#selection.visibleItems,
			selected: blocked ? null : (this.#selection.selectedKey ?? null),
			pending: blocked ? null : (this.#selection.pendingKey ?? null),
			query: this.#search.value,
			cursor: this.#search.cursor,
		};
	}

	/** Resolve a 0-based rendered-line index to a filtered-item index. */
	hitTest(line: number): number | undefined {
		return this.#hitRows[line];
	}

	/** Highlight the item under the pointer (null clears). */
	setHoverIndex(index: number | null): void {
		this.#hoveredIndex = index;
	}

	/** Move the selection one step for a wheel notch. */
	handleWheel(delta: -1 | 1): void {
		if (this.#selection.move(delta)) {
			this.#viewport.reveal();
			this.#notifySelectionChange();
		}
	}

	/** Mouse click: select the item under the pointer and request activation. */
	clickItem(index: number): void {
		if (this.#isBlocked()) return;
		const item = this.#selection.visibleItems[index];
		if (!item || item.disabled) return;
		if (this.#selection.setSelectedIndex(index)) this.#notifySelectionChange();
		this.#activateSelected();
	}

	routeMouse(event: SgrMouseEvent, line: number, _col: number): void {
		routeSelectListMouse(this, event, line);
	}

	/**
	 * A `list` of `item`s keyed by item value, with the selection, the search
	 * query and the empty/no-match text, plus a status line (search query,
	 * pending confirmation, host status) under it when one applies.
	 */
	describe(_cx: DescribeContext): NativeNode {
		const items: NativeNode[] = [];
		const state = this.listState();
		if (!state) {
			for (const item of this.#selection.visibleItems) items.push(this.#describeItem(item));
		}
		const query = this.#selection.query;
		const cachedMax = this.#nativeList?.props.max;
		const props: TspProps<"list"> = {
			selected: state ? null : (this.#selection.selectedKey ?? null),
			filter: !state && this.#nativeMark === undefined ? query.trim() || undefined : undefined,
			empty: state?.text,
			max:
				typeof cachedMax === "object" && cachedMax.lines === this.#maxVisible
					? cachedMax
					: { lines: this.#maxVisible },
		};
		const cachedList = this.#nativeList;
		const list =
			cachedList && sameProps(cachedList.props, props) && sameItems(cachedList.items, items)
				? cachedList.node
				: node("list", props, items, "list");
		if (list !== cachedList?.node) this.#nativeList = { props, items, node: list };

		const status = this.#shouldRenderSearchStatus() ? plainLine(this.#statusText()) : "";
		const cachedRoot = this.#nativeRoot;
		if (cachedRoot && cachedRoot.list === list && cachedRoot.status === status) return cachedRoot.node;
		const children: NativeChild[] = [list];
		if (status) children.push(node("text", { spans: [span(status, "muted")], wrap: "none" }, undefined, "status"));
		const root = col(children, { role: "omp.select" });
		this.#nativeRoot = { list, status, node: root };
		return root;
	}

	/**
	 * Mark `typed` where it leads a native item label (`{s:"mark"}`), for lists
	 * whose items were matched against text outside the list (autocomplete).
	 * The list then sends no `filter`: the marks already say what matched.
	 */
	setNativeMark(typed: string): void {
		this.#nativeMark = typed;
	}

	/** Pointer select/activate on an item does what a click does today: select it and request activation. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (event.type !== "select" && event.type !== "activate") return;
		const index = this.#selection.visibleItems.findIndex(item => item.value === event.item);
		if (index >= 0) this.clickItem(index);
	}

	#describeItem(item: NativeDescribedItem): NativeNode {
		const pending = this.#selection.isPending(item);
		const label = plainLine(this.#sanitizedLabel(item));
		const description = plainLine((pending ? item.confirmation : this.#sanitizedDescription(item)) ?? "");
		const detail = pending || item.nativeDetail === undefined ? description : plainLine(item.nativeDetail);
		const icon = item.icon && item.iconName === undefined ? plainLine(item.icon) : "";
		const state = item.state ? plainLine(item.state) : "";
		const mark = this.#nativeMark ?? "";
		const marked = mark.length > 0 && label.toLowerCase().startsWith(mark.toLowerCase()) ? mark.length : 0;
		const glyph = item.provenance ? provenanceGlyph(item.provenance) : "";
		const signature =
			`${label}\0${detail}\0${icon}\0${item.iconName}\0${state}\0${marked}\0` +
			`${item.disabled === true}\0${pending}\0${item.provenance}\0${glyph}`;
		const cached = item[kNativeItem];
		if (cached?.signature === signature) return cached.node;
		const name = marked === 0 ? [span(label)] : [span(label.slice(0, marked), "mark")];
		if (marked > 0 && marked < label.length) name.push(span(label.slice(marked)));
		if (glyph) name.push(span(` ${glyph}`, provenanceColor(item.provenance)));
		const described = node(
			"item",
			{
				// A named icon comes from the terminal's set; a bare glyph leads the label.
				icon: item.iconName,
				label: icon ? [span(`${icon} `, "muted"), ...name] : name,
				detail: detail ? [span(detail, pending ? "warning" : "muted")] : undefined,
				value: state ? [span(state, "muted")] : undefined,
				disabled: item.disabled === true ? true : undefined,
				tone: pending ? "warning" : undefined,
			},
			undefined,
			item.value,
		);
		item[kNativeItem] = { signature, node: described };
		return described;
	}

	invalidate(): void {
		this.#columnMetricsCache = undefined;
		this.#rowCountsCache = undefined;
	}

	render(width: number, showSelection = true): readonly string[] {
		const lines: string[] = [];
		this.#hitRows = [];
		let showSearchStatus = this.#shouldRenderSearchStatus();

		const state = this.listState();
		if (state) {
			if (showSearchStatus) {
				lines.push(this.#renderStatusLine(width));
			}
			const indent = width > 2 ? "  " : "";
			for (const line of wrapTextWithAnsi(state.text, Math.max(1, width - indent.length))) {
				lines.push(this.theme.noMatch(`${indent}${line}`));
			}
			return lines;
		}

		const visibleItems = this.#selection.visibleItems;
		let columnMetrics = this.#columnMetricsCache;
		if (!columnMetrics || columnMetrics.items !== visibleItems) {
			columnMetrics = {
				items: visibleItems,
				primaryColumnWidth: this.#getPrimaryColumnWidth(),
				iconColumnWidth: this.#getIconColumnWidth(),
			};
			this.#columnMetricsCache = columnMetrics;
		}
		const { primaryColumnWidth, iconColumnWidth } = columnMetrics;
		const wrapEnabled = this.layout.wrapDescription === true;
		// `maxVisible` is the picker's visual row budget. For non-wrap layouts
		// every item is one row, so the budget matches the original item count.
		const visualBudget = this.#maxVisible;

		// Compute per-item visual row counts at the conservative width (i.e.
		// assume the scrollbar column might be reserved). For non-wrap layouts
		// every count is 1, so total visual rows equal the visible item count.
		const conservativeRowWidth = Math.max(0, width - 1);
		let rowCounts: readonly number[];
		let preRenderedRows: (readonly string[] | undefined)[] | undefined;
		if (this.layout.measureItem) {
			// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
			const counts = new Array<number>(visibleItems.length);
			for (let i = 0; i < visibleItems.length; i++) {
				const item = visibleItems[i];
				counts[i] = item
					? Math.max(1, Math.trunc(this.layout.measureItem(this.#renderContext(item, i, conservativeRowWidth))))
					: 0;
			}
			rowCounts = counts;
		} else if (this.layout.renderItem) {
			// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
			const counts = new Array<number>(visibleItems.length);
			// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
			preRenderedRows = new Array<readonly string[] | undefined>(visibleItems.length);
			for (let i = 0; i < visibleItems.length; i++) {
				const item = visibleItems[i];
				if (!item) {
					counts[i] = 0;
					continue;
				}
				const rendered = this.layout.renderItem(this.#renderContext(item, i, conservativeRowWidth));
				preRenderedRows[i] = rendered;
				counts[i] = Math.max(1, rendered.length);
			}
			rowCounts = counts;
		} else {
			const cachedCounts = this.#rowCountsCache;
			if (
				cachedCounts &&
				cachedCounts.items === visibleItems &&
				cachedCounts.width === conservativeRowWidth &&
				cachedCounts.primaryColumnWidth === primaryColumnWidth &&
				cachedCounts.iconColumnWidth === iconColumnWidth
			) {
				rowCounts = cachedCounts.counts;
			} else {
				// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
				const counts = new Array<number>(visibleItems.length);
				for (let i = 0; i < visibleItems.length; i++) {
					const item = visibleItems[i];
					if (!item) {
						counts[i] = 0;
					} else if (wrapEnabled) {
						counts[i] = this.#computeItemRowCount(item, conservativeRowWidth, primaryColumnWidth, iconColumnWidth);
					} else {
						counts[i] = 1;
					}
				}
				this.#rowCountsCache = {
					items: visibleItems,
					width: conservativeRowWidth,
					primaryColumnWidth,
					iconColumnWidth,
					counts,
				};
				rowCounts = counts;
			}
		}

		const window = this.#viewport.layout(rowCounts, this.#selection.selectedIndex, visualBudget);
		const overflow = window.totalRows > visualBudget;
		showSearchStatus = this.#shouldRenderSearchStatus();
		const rowWidth = Math.max(0, width - (overflow ? 1 : 0));

		// The viewport keeps its own top: motions reveal the selection with the
		// least scrolling, and Ctrl-e/Ctrl-y move the view without moving it.
		const { startIndex, endIndex, rowOffset } = window;

		// Render visible items. Cap rows at the budget so a single item that
		// wraps to more than `visualBudget` rows (pathological — e.g. a 5-row
		// description with maxVisible=3) still keeps the popup bounded; the
		// scrollbar carries the offscreen rows.
		const rows: string[] = [];
		const canReusePreRendered = preRenderedRows !== undefined && rowWidth === conservativeRowWidth;
		for (let i = startIndex; i < endIndex && rows.length < visualBudget; i++) {
			const item = visibleItems[i];
			if (!item) continue;
			const isSelected = i === this.#selection.selectedIndex;
			const hovered = i === this.#hoveredIndex && !isSelected;
			const itemRows = this.layout.renderItem
				? canReusePreRendered && preRenderedRows[i]
					? preRenderedRows[i]!
					: this.layout.renderItem(this.#renderContext(item, i, rowWidth))
				: this.#renderItem(item, isSelected && showSelection, rowWidth, primaryColumnWidth, iconColumnWidth);
			for (let line = i === startIndex ? window.lineOffset : 0; line < itemRows.length; line++) {
				const row = itemRows[line]!;
				if (rows.length >= visualBudget) break;
				this.#hitRows[rows.length] = i;
				const styled =
					this.layout.renderItem !== undefined
						? row
						: item.disabled
							? this.theme.description(row)
							: hovered && this.theme.hovered
								? this.theme.hovered(row)
								: row;
				rows.push(styled);
			}
		}

		const sv = new ScrollView(rows, {
			height: rows.length,
			scrollbar: "auto",
			totalRows: window.totalRows,
			theme: { track: t => this.theme.scrollInfo(t), thumb: t => this.theme.selectedPrefix(t) },
		});
		sv.setScrollOffset(rowOffset);
		lines.push(...sv.render(width));

		// Add search status when relevant (scrollbar now indicates overflow)
		if (showSearchStatus) {
			lines.push(this.#renderStatusLine(width));
		}

		return lines;
	}

	handleInput(rawData: string): void {
		if (this.#search.focused) {
			this.#handleFilterInput(rawData);
			return;
		}
		const action = this.#keys.read(rawData);
		if (action === undefined || action === "pending") return;
		this.handleNavigation(action);
	}

	/** Apply a host-decoded normal action; focused fields still receive raw input first. */
	handleNavigation(action: MenuNavAction): void {
		this.#keys.reset();
		switch (action.kind) {
			case "search":
				if (this.#canEditSearch()) {
					this.#selection.cancelConfirmation();
					this.#search.focused = true;
				}
				return;
			case "cancel":
				if (this.#search.value) this.setFilter("");
				else if (!this.#selection.cancelConfirmation()) this.onCancel?.();
				return;
			case "toggle":
				if (this.layout.activateOnSpace === false) return;
				this.#activateSelected();
				return;
			case "confirm":
				this.#activateSelected();
				return;
			case "horizontal":
			case "context":
				// One pane, no tabs: hosts with either handle these before the list.
				return;
			default: {
				const result = applyMenuMotion(action, this.#selection, this.#viewport, {
					wrap: this.layout.wrapNavigation !== false,
				});
				if (result.selectionChanged) this.#notifySelectionChange();
			}
		}
	}

	/** The shared composer owns every key while focused, including modal Escape. */
	#handleFilterInput(rawData: string): void {
		const before = this.#search.query;
		this.#search.handleInput(rawData);
		if (this.#search.query !== before) this.#setFilter(this.#search.query, true);
	}

	#renderItem(
		item: SelectItem,
		isSelected: boolean,
		width: number,
		primaryColumnWidth: number,
		iconColumnWidth: number,
	): string[] {
		const layout = this.#computeItemLayout(item, isSelected, width, primaryColumnWidth, iconColumnWidth);
		const { prefix, truncatedValue, spacing } = layout;
		const iconCell =
			layout.iconCell && !isSelected && this.theme.icon ? this.theme.icon(layout.iconCell) : layout.iconCell;

		if (layout.kind === "description") {
			const { descriptionSingleLine, descriptionStart, remainingWidth } = layout;
			if (this.layout.wrapDescription) {
				const wrapped = this.#wrapDescription(descriptionSingleLine, remainingWidth);
				if (wrapped.length === 0) wrapped.push("");
				const indent = padding(descriptionStart);
				const first = wrapped[0] ?? "";
				if (isSelected) {
					const rows = [this.theme.selectedText(`${prefix}${iconCell}${truncatedValue}${spacing}${first}`)];
					for (let i = 1; i < wrapped.length; i++) {
						rows.push(this.theme.selectedText(`${indent}${wrapped[i]}`));
					}
					return rows;
				}
				const rows = [prefix + iconCell + truncatedValue + this.theme.description(spacing + first)];
				for (let i = 1; i < wrapped.length; i++) {
					rows.push(this.theme.description(`${indent}${wrapped[i]}`));
				}
				return rows;
			}

			const truncatedDesc = truncateToWidth(descriptionSingleLine, remainingWidth, Ellipsis.Omit);
			if (isSelected) {
				return [this.theme.selectedText(`${prefix}${iconCell}${truncatedValue}${spacing}${truncatedDesc}`)];
			}
			return [prefix + iconCell + truncatedValue + this.theme.description(spacing + truncatedDesc)];
		}

		if (isSelected) {
			return [this.theme.selectedText(`${prefix}${iconCell}${truncatedValue}`)];
		}
		return [prefix + iconCell + truncatedValue];
	}

	#computeItemRowCount(item: SelectItem, width: number, primaryColumnWidth: number, iconColumnWidth: number): number {
		// Selection style does not change row count; pass isSelected=false to
		// keep the cheap path uniform for items outside the visible window.
		const layout = this.#computeItemLayout(item, false, width, primaryColumnWidth, iconColumnWidth);
		if (layout.kind !== "description") return 1;
		if (visibleWidth(layout.descriptionSingleLine) <= layout.remainingWidth) return 1;
		const wrapped = this.#wrapDescription(layout.descriptionSingleLine, layout.remainingWidth);
		return Math.max(1, wrapped.length);
	}
	/** Wrap a description, capping it at `maxDescriptionRows` with a trailing ellipsis. */
	#wrapDescription(description: string, width: number): string[] {
		const wrapped = wrapTextWithAnsi(description, width);
		const cap = this.layout.maxDescriptionRows;
		if (cap === undefined || cap < 1 || wrapped.length <= cap) return wrapped;
		const kept = wrapped.slice(0, cap);
		kept[cap - 1] = truncateToWidth(`${kept[cap - 1]} …`, width, Ellipsis.Unicode);
		return kept;
	}

	#computeItemLayout(
		item: SelectItem,
		isSelected: boolean,
		width: number,
		primaryColumnWidth: number,
		iconColumnWidth: number,
	): SelectItemLayout {
		const cursor = this.theme.symbols?.cursor ?? DEFAULT_CURSOR_SYMBOL;
		const prefix = isSelected ? `${cursor} ` : padding(visibleWidth(cursor) + 1);
		// Icon column: every row reserves the same width so labels stay aligned
		// whether or not an individual item carries an icon.
		const iconWidth = item.icon ? visibleWidth(item.icon) : 0;
		const iconCell = iconColumnWidth > 0 ? (item.icon ?? "") + padding(iconColumnWidth - iconWidth + 1) : "";
		const prefixWidth = visibleWidth(prefix) + (iconColumnWidth > 0 ? iconColumnWidth + 1 : 0);
		const descriptionSingleLine = this.#sanitizedDescription(item);

		if (descriptionSingleLine && width > 40) {
			const effectivePrimaryColumnWidth = Math.max(1, Math.min(primaryColumnWidth, width - prefixWidth - 4));
			const maxPrimaryWidth = Math.max(1, effectivePrimaryColumnWidth - PRIMARY_COLUMN_GAP);
			const truncatedValue = this.#truncatePrimary(item, isSelected, maxPrimaryWidth, effectivePrimaryColumnWidth);
			const truncatedValueWidth = visibleWidth(truncatedValue);
			const spacing = padding(Math.max(1, effectivePrimaryColumnWidth - truncatedValueWidth));
			const descriptionStart = prefixWidth + truncatedValueWidth + spacing.length;
			const remainingWidth = width - descriptionStart - 2; // -2 for safety

			if (remainingWidth > MIN_DESCRIPTION_WIDTH) {
				return {
					kind: "description",
					prefix,
					iconCell,
					truncatedValue,
					spacing,
					descriptionSingleLine,
					descriptionStart,
					remainingWidth,
				};
			}
		}

		const fallbackMax = width - prefixWidth - 2;
		const truncatedValue = this.#truncatePrimary(item, isSelected, fallbackMax, fallbackMax);
		return {
			kind: "primary",
			prefix,
			iconCell,
			truncatedValue,
			spacing: "",
		};
	}

	#getIconColumnWidth(): number {
		let widest = 0;
		for (const item of this.#selection.visibleItems) {
			if (item.icon) widest = Math.max(widest, visibleWidth(item.icon));
		}
		return widest;
	}

	#getPrimaryColumnWidth(): number {
		const { min, max } = this.#getPrimaryColumnBounds();
		if (min === max) return min;
		let widestPrimary = 0;
		for (const item of this.#selection.visibleItems) {
			const width = visibleWidth(this.#getDisplayValue(item)) + PRIMARY_COLUMN_GAP;
			if (width > widestPrimary) {
				widestPrimary = width;
				if (widestPrimary >= max) return max;
			}
		}

		return clamp(widestPrimary, min, max);
	}

	#getPrimaryColumnBounds(): { min: number; max: number } {
		const rawMin =
			this.layout.minPrimaryColumnWidth ?? this.layout.maxPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH;
		const rawMax =
			this.layout.maxPrimaryColumnWidth ?? this.layout.minPrimaryColumnWidth ?? DEFAULT_PRIMARY_COLUMN_WIDTH;

		return {
			min: Math.max(1, Math.min(rawMin, rawMax)),
			max: Math.max(1, Math.max(rawMin, rawMax)),
		};
	}

	#truncatePrimary(item: SelectItem, isSelected: boolean, maxWidth: number, columnWidth: number): string {
		const displayValue = this.#getDisplayValue(item);
		const truncatedValue = this.layout.truncatePrimary
			? this.layout.truncatePrimary({
					text: displayValue,
					maxWidth,
					columnWidth,
					item,
					isSelected,
				})
			: truncateToWidth(displayValue, maxWidth, Ellipsis.Omit);

		return truncateToWidth(truncatedValue, maxWidth, Ellipsis.Omit);
	}

	#getDisplayValue(item: SelectItem): string {
		const label = this.#sanitizedLabel(item);
		return item.provenance ? label + provenanceSuffix(item.provenance) : label;
	}

	#sanitizedLabel(item: SelectItem): string {
		return this.#sanitizedEntry(item).label;
	}

	#sanitizedDescription(item: SelectItem): string | undefined {
		return this.#sanitizedEntry(item).description;
	}

	#sanitizedEntry(item: SelectItem): { label: string; description: string | undefined } {
		const sourceLabel = item.label || item.value;
		const sourceDescription = item.description;
		const cached = this.#sanitized.get(item);
		if (
			cached !== undefined &&
			cached.sourceLabel === sourceLabel &&
			cached.sourceDescription === sourceDescription
		) {
			return cached;
		}
		const entry = {
			sourceLabel,
			sourceDescription,
			label: sanitizeSingleLine(sourceLabel),
			description: sourceDescription ? sanitizeSingleLine(sourceDescription) : undefined,
		};
		this.#sanitized.set(item, entry);
		return entry;
	}

	#renderStatusLine(width: number): string {
		const avail = Math.max(1, width - 2);
		if (
			this.layout.statusText === undefined &&
			this.#selection.pendingKey === undefined &&
			(this.#search.focused || this.#selection.query.length > 0)
		) {
			return `  ${this.#search.render(avail, { muted: this.theme.scrollInfo, showRegexError: false })}`;
		}
		return this.theme.scrollInfo(truncateToWidth(this.#statusText(), avail, Ellipsis.Omit));
	}

	#statusText(): string {
		const pendingItem =
			this.#selection.pendingKey === undefined
				? undefined
				: this.#selection.visibleItems.find(item => item.value === this.#selection.pendingKey);
		const query = sanitizeSingleLine(this.#search.value);
		const custom = this.layout.statusText?.({
			query,
			selectedIndex: this.#selection.selectedIndex,
			visibleCount: this.#selection.visibleItems.length,
			totalCount: this.#selection.items.length,
			pendingItem,
		});
		return this.layout.statusText !== undefined
			? (custom ?? "")
			: (pendingItem?.confirmation ??
					(query
						? t(this.#search.focused ? "tui.components.search.list_focused" : "tui.components.search.list_idle", {
								query,
							})
						: this.#canEditSearch()
							? t(
									this.#search.focused
										? "tui.components.search.list_empty_focused"
										: "tui.components.search.list_empty_idle",
								)
							: ""));
	}

	#shouldRenderSearchStatus(visibleRows = this.#maxVisible): boolean {
		const policy = this.layout.search ?? (this.layout.overflowSearch === false ? "never" : "overflow");
		return (
			this.#search.focused ||
			this.#selection.pendingKey !== undefined ||
			this.layout.statusText !== undefined ||
			(policy !== "never" && this.#search.value.length > 0) ||
			(policy !== "never" && this.#selection.items.length > visibleRows)
		);
	}

	#canEditSearch(): boolean {
		const policy = this.layout.search ?? (this.layout.overflowSearch === false ? "never" : "overflow");
		return policy === "always" || (policy === "overflow" && this.#selection.items.length > this.#maxVisible);
	}

	#setFilter(filter: string, notify: boolean): void {
		let changed: boolean;
		if (filter.trim()) {
			pushLoopPhase("ui.select-filter");
			try {
				changed = this.#selection.setQuery(filter);
			} finally {
				popLoopPhase();
			}
		} else {
			changed = this.#selection.setQuery(filter);
		}
		this.#viewport.reveal();
		if (notify && changed) this.#notifySelectionChange();
	}

	#getFilterText(item: SelectItem): string {
		let text = `${item.label} ${item.value}`;
		if (item.description) {
			text += ` ${item.description}`;
		}
		if (item.hint) {
			text += ` ${item.hint}`;
		}
		if (item.searchText) {
			text += ` ${item.searchText}`;
		}
		return sanitizeSingleLine(text);
	}

	#renderContext(item: SelectItem, index: number, width: number): SelectListRenderItemContext {
		return {
			item,
			index,
			width,
			selected: index === this.#selection.selectedIndex,
			hovered: index === this.#hoveredIndex,
			pendingConfirmation: this.#selection.isPending(item),
			theme: this.theme,
		};
	}

	#isBlocked(): boolean {
		return this.#sourceState !== undefined || compileMenuRegex(this.#search.value)?.error !== undefined;
	}

	#activateSelected(): void {
		if (this.#isBlocked()) return;
		const activation = this.#selection.requestActivation();
		if (activation.kind === "confirmed") this.onSelect?.(activation.item);
	}

	#notifySelectionChange(): void {
		const selectedItem = this.getSelectedItem();
		if (selectedItem && this.onSelectionChange) {
			this.onSelectionChange(selectedItem);
		}
	}

	getSelectedItem(): SelectItem | null {
		return this.#isBlocked() ? null : (this.#selection.selectedItem ?? null);
	}
}
