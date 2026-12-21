import { fuzzyFilter } from "../../utils/fuzzy";
import type { MenuNavAction } from "./menu-navigation";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";

/** Describes how a menu identifies, searches, disables, and confirms its items. */
export interface MenuSelectionAdapter<T> {
	/** Stable identity used to retain selection while data or filtering changes. */
	getKey: (item: T) => string;
	/** Searchable text used by the default fuzzy filter. */
	getSearchText: (item: T) => string;
	/** Disabled items remain visible but are skipped by navigation and cannot activate. */
	isDisabled?: (item: T) => boolean;
	/** Items returning true require two activation requests without an intervening state change. */
	requiresConfirmation?: (item: T) => boolean;
	/** Optional domain-specific filtering/ranking. */
	filter?: (items: readonly T[], query: string) => readonly T[];
}

/** Result of requesting activation of the current menu item. */
export type MenuActivation<T> =
	| { kind: "empty" }
	| { kind: "disabled"; item: T }
	| { kind: "pending"; item: T }
	| { kind: "confirmed"; item: T };

/** A viewport over variable-height items. */
export interface MenuWindow {
	startIndex: number;
	endIndex: number;
	/** Visual rows clipped from the leading item. */
	lineOffset: number;
	/** Visual rows before the viewport, including clipping within its first item. */
	rowOffset: number;
	/** Total visual rows across every item. */
	totalRows: number;
}

/** Options for configuring menu window calculation. */
export interface MenuWindowOptions {
	/**
	 * Window alignment policy:
	 * - "center": selection is centered in the viewport (default).
	 * - "nearest": edge-triggered scrolling; preserves current scroll window until
	 *   selection moves past viewport boundaries.
	 */
	alignment?: "center" | "nearest";
	/** Prior window start index used to preserve viewport position in "nearest" mode. */
	currentStartIndex?: number;
}

/**
 * Pick a contiguous window over variable-height items whose visual rows fit `rowBudget`.
 * In "center" mode (default), the window is centered around `selectedIndex`.
 * In "nearest" mode, `currentStartIndex` is retained until the selection moves past the window edge.
 * A selected item taller than the budget is retained and clipped by the renderer.
 */
export function getMenuWindow(
	rowCounts: readonly number[],
	selectedIndex: number,
	rowBudget: number,
	options?: MenuWindowOptions,
): MenuWindow {
	let totalRows = 0;
	for (const count of rowCounts) totalRows += Math.max(0, count);
	if (rowCounts.length === 0) return { startIndex: 0, endIndex: 0, lineOffset: 0, rowOffset: 0, totalRows };

	const budget = Math.max(1, Math.trunc(rowBudget));
	const selected = Math.max(0, Math.min(Math.trunc(selectedIndex), rowCounts.length - 1));
	const selectedRows = Math.max(0, rowCounts[selected] ?? 0);

	let startIndex: number;
	let used: number;

	if (options?.alignment === "nearest") {
		const rawCurrentStart = options.currentStartIndex ?? 0;
		startIndex = Math.max(0, Math.min(Math.trunc(rawCurrentStart), selected));

		let rowsNeeded = 0;
		for (let i = startIndex; i <= selected; i++) {
			rowsNeeded += Math.max(0, rowCounts[i] ?? 0);
		}
		while (rowsNeeded > budget && startIndex < selected) {
			rowsNeeded -= Math.max(0, rowCounts[startIndex] ?? 0);
			startIndex++;
		}
		used = rowsNeeded;
	} else {
		const targetRowsBeforeSelection = Math.floor(Math.max(0, budget - Math.min(selectedRows, budget)) / 2);
		startIndex = selected;
		let rowsBeforeSelection = 0;
		while (startIndex > 0) {
			const cost = Math.max(0, rowCounts[startIndex - 1] ?? 0);
			if (rowsBeforeSelection + cost > targetRowsBeforeSelection) break;
			startIndex--;
			rowsBeforeSelection += cost;
		}
		used = rowsBeforeSelection + selectedRows;
	}

	let endIndex = selected + 1;
	while (endIndex < rowCounts.length) {
		const cost = Math.max(0, rowCounts[endIndex] ?? 0);
		if (used + cost > budget) break;
		used += cost;
		endIndex++;
	}
	while (startIndex > 0) {
		const cost = Math.max(0, rowCounts[startIndex - 1] ?? 0);
		if (used + cost > budget) break;
		startIndex--;
		used += cost;
	}

	let rowOffset = 0;
	for (let index = 0; index < startIndex; index++) rowOffset += Math.max(0, rowCounts[index] ?? 0);
	return { startIndex, endIndex, lineOffset: 0, rowOffset, totalRows };
}

/**
 * Controlled menu data, filtering, selection, disabled-row navigation, and
 * confirmation state. Renderers remain domain-owned and consume `visibleItems`.
 */
export class MenuSelection<T> {
	#items: readonly T[];
	#visibleItems: readonly T[];
	#query = "";
	#selectedIndex = -1;
	#selectionCleared = false;
	#pendingKey: string | undefined;

	constructor(
		items: readonly T[],
		readonly adapter: MenuSelectionAdapter<T>,
		initialKey?: string,
	) {
		this.#items = items;
		this.#visibleItems = items;
		this.#selectedIndex = this.#findInitialIndex(initialKey);
	}

	get items(): readonly T[] {
		return this.#items;
	}

	get visibleItems(): readonly T[] {
		return this.#visibleItems;
	}

	get query(): string {
		return this.#query;
	}

	get selectedIndex(): number {
		return this.#selectedIndex;
	}

	get selectedItem(): T | undefined {
		return this.#visibleItems[this.#selectedIndex];
	}

	get selectedKey(): string | undefined {
		const item = this.selectedItem;
		return item === undefined ? undefined : this.adapter.getKey(item);
	}

	get pendingKey(): string | undefined {
		return this.#pendingKey;
	}

	isDisabled(item: T): boolean {
		return this.adapter.isDisabled?.(item) ?? false;
	}

	isPending(item: T): boolean {
		return this.#pendingKey === this.adapter.getKey(item);
	}

	/** Replace controlled data, retaining the selected key when it remains visible. */
	setItems(items: readonly T[], selectedKey = this.selectedKey): boolean {
		const previousKey = this.selectedKey;
		this.#items = items;
		this.#applyFilter(selectedKey);
		this.#pendingKey = undefined;
		return previousKey !== this.selectedKey;
	}

	/** Set the query and retain the selected key when it survives filtering. */
	setQuery(query: string, retainSelection = true): boolean {
		if (query === this.#query) return false;
		const previousKey = this.selectedKey;
		this.#query = query;
		this.#pendingKey = undefined;
		this.#applyFilter(retainSelection ? previousKey : undefined);
		return previousKey !== this.selectedKey;
	}

	/** Select a visible row, coercing disabled rows to the nearest enabled row. */
	setSelectedIndex(index: number, direction: -1 | 1 = 1): boolean {
		const next = this.#coerceIndex(index, direction);
		if (next >= 0) this.#selectionCleared = false;
		if (next === this.#selectedIndex) return false;
		this.#selectedIndex = next;
		this.#pendingKey = undefined;
		return true;
	}

	setSelectedKey(key: string): boolean {
		const index = this.#visibleItems.findIndex(item => this.adapter.getKey(item) === key);
		return index >= 0 ? this.setSelectedIndex(index) : false;
	}

	/** Refuse to substitute another target until a row is explicitly selected again. */
	clearSelection(): void {
		this.#selectedIndex = -1;
		this.#pendingKey = undefined;
		this.#selectionCleared = true;
	}

	/** Move by item count, optionally wrapping at list edges. */
	move(delta: number, wrap = false): boolean {
		const total = this.#visibleItems.length;
		if (total === 0 || delta === 0) return false;
		const direction: -1 | 1 = delta < 0 ? -1 : 1;
		let remaining = Math.max(1, Math.abs(Math.trunc(delta)));
		let index = this.#selectedIndex;
		for (let attempts = 0; attempts < total && remaining > 0; attempts++) {
			let next = index + direction;
			if (next < 0 || next >= total) {
				if (!wrap) break;
				next = direction > 0 ? 0 : total - 1;
			}
			if (next === index) break;
			index = next;
			const item = this.#visibleItems[index];
			if (item !== undefined && !this.isDisabled(item)) remaining--;
		}
		return index !== this.#selectedIndex && this.setSelectedIndex(index, direction);
	}

	moveToBoundary(boundary: "first" | "last"): boolean {
		return this.setSelectedIndex(
			boundary === "first" ? 0 : this.#visibleItems.length - 1,
			boundary === "first" ? 1 : -1,
		);
	}

	/** Clear a pending confirmation. Returns true only when one was cleared. */
	cancelConfirmation(): boolean {
		if (this.#pendingKey === undefined) return false;
		this.#pendingKey = undefined;
		return true;
	}

	requestActivation(index = this.#selectedIndex): MenuActivation<T> {
		const item = this.#visibleItems[index];
		if (item === undefined) return { kind: "empty" };
		if (this.isDisabled(item)) return { kind: "disabled", item };
		const key = this.adapter.getKey(item);
		if (this.adapter.requiresConfirmation?.(item) === true && this.#pendingKey !== key) {
			this.#pendingKey = key;
			return { kind: "pending", item };
		}
		this.#pendingKey = undefined;
		return { kind: "confirmed", item };
	}

	#applyFilter(preferredKey: string | undefined): void {
		const query = compileMenuRegex(this.#query) ? this.#query : this.#query.trim();
		this.#visibleItems = query
			? (this.adapter.filter?.(this.#items, query) ??
				fuzzyFilter(this.#items, query, item => this.adapter.getSearchText(item)))
			: this.#items;
		this.#selectedIndex = this.#selectionCleared ? -1 : this.#findInitialIndex(preferredKey);
	}

	#findInitialIndex(preferredKey: string | undefined): number {
		if (this.#visibleItems.length === 0) return -1;
		if (preferredKey !== undefined) {
			const preferred = this.#visibleItems.findIndex(item => this.adapter.getKey(item) === preferredKey);
			if (preferred >= 0 && !this.isDisabled(this.#visibleItems[preferred]!)) return preferred;
		}
		return this.#coerceIndex(0, 1);
	}

	#coerceIndex(index: number, direction: -1 | 1): number {
		if (this.#visibleItems.length === 0) return -1;
		const clamped = Math.max(0, Math.min(Math.trunc(index), this.#visibleItems.length - 1));
		const candidate = this.#visibleItems[clamped];
		if (candidate !== undefined && !this.isDisabled(candidate)) return clamped;
		for (let next = clamped + direction; next >= 0 && next < this.#visibleItems.length; next += direction) {
			const item = this.#visibleItems[next];
			if (item !== undefined && !this.isDisabled(item)) return next;
		}
		for (let next = clamped - direction; next >= 0 && next < this.#visibleItems.length; next -= direction) {
			const item = this.#visibleItems[next];
			if (item !== undefined && !this.isDisabled(item)) return next;
		}
		return clamped;
	}
}

/** A viewport may start partway through a multi-line menu item. */
export interface MenuViewportPosition {
	readonly item: number;
	readonly lineOffset: number;
}

/**
 * Scroll position over a list of variable-height items, independent of the
 * selection. Motions call {@link reveal} so the next layout scrolls the
 * minimum needed to show the selection; {@link scroll} moves only the view,
 * so the selection may leave the window until the next motion.
 */
export class MenuViewport {
	#top: MenuViewportPosition | undefined;
	#revealPending = false;
	#lastVisibleItems = 1;
	#rowCounts: readonly number[] = [];

	get top(): MenuViewportPosition | undefined {
		return this.#top;
	}

	/** A selection motion since the last layout still needs to bring its row into view. */
	get revealPending(): boolean {
		return this.#revealPending;
	}

	/** Items the last layout showed (at least 1). */
	get visibleItems(): number {
		return this.#lastVisibleItems;
	}

	reveal(): void {
		this.#revealPending = true;
	}

	/** Move by visual lines without moving the selected item. */
	scroll(delta: number): void {
		if (!this.#top || !Number.isFinite(delta)) return;
		let { item, lineOffset } = this.#top;
		lineOffset += Math.trunc(delta);
		while (lineOffset < 0 && item > 0) {
			item--;
			lineOffset += Math.max(0, this.#rowCounts[item] ?? 0);
		}
		while (item < this.#rowCounts.length - 1 && lineOffset >= Math.max(0, this.#rowCounts[item] ?? 0)) {
			lineOffset -= Math.max(0, this.#rowCounts[item] ?? 0);
			item++;
		}
		this.#top = { item, lineOffset: Math.max(0, lineOffset) };
	}

	/** Older numeric snapshots mean an item boundary; current snapshots retain its line offset. */
	setTop(top: MenuViewportPosition | number | undefined): void {
		if (top === undefined) {
			this.#top = undefined;
		} else if (typeof top !== "number" && (typeof top !== "object" || top === null)) {
			return;
		} else {
			const item = typeof top === "number" ? top : top.item;
			const lineOffset = typeof top === "number" ? 0 : top.lineOffset;
			if (!Number.isFinite(item) || !Number.isFinite(lineOffset)) return;
			this.#top = { item: Math.max(0, Math.trunc(item)), lineOffset: Math.max(0, Math.trunc(lineOffset)) };
		}
		this.#revealPending = false;
	}

	/** Window intersections include a clipped leading and/or trailing item. */
	layout(rowCounts: readonly number[], selectedIndex: number, rowBudget: number): MenuWindow {
		this.#rowCounts = rowCounts;
		const count = rowCounts.length;
		const budget = Math.max(1, Math.trunc(rowBudget));
		let totalRows = 0;
		for (const rows of rowCounts) totalRows += Math.max(0, rows);
		if (count === 0) {
			this.#top = { item: 0, lineOffset: 0 };
			this.#revealPending = false;
			this.#lastVisibleItems = 1;
			return { startIndex: 0, endIndex: 0, lineOffset: 0, rowOffset: 0, totalRows };
		}
		if (!this.#top) {
			this.#top = { item: getMenuWindow(rowCounts, selectedIndex, budget).startIndex, lineOffset: 0 };
		}
		let top = Math.min(this.#top.item, count - 1);
		let lineOffset = Math.min(this.#top.lineOffset, Math.max(0, (rowCounts[top] ?? 0) - 1));
		if (this.#revealPending && selectedIndex >= 0 && selectedIndex < count) {
			if (selectedIndex <= top) {
				top = selectedIndex;
				lineOffset = 0;
			} else {
				let span = rowsBetween(rowCounts, top, selectedIndex + 1);
				while (top < selectedIndex && span - lineOffset > budget) {
					span -= Math.max(0, rowCounts[top] ?? 0);
					top++;
					lineOffset = 0;
				}
			}
		}
		this.#revealPending = false;
		const lastTop = maxTop(rowCounts, budget);
		if (top > lastTop) {
			top = lastTop;
			lineOffset = Math.max(0, rowsBetween(rowCounts, top, count) - budget);
		} else if (top === lastTop) {
			lineOffset = Math.min(lineOffset, Math.max(0, rowsBetween(rowCounts, top, count) - budget));
		}
		let endIndex = top;
		let used = -lineOffset;
		while (endIndex < count && used < budget) {
			used += Math.max(0, rowCounts[endIndex] ?? 0);
			endIndex++;
		}
		this.#top = { item: top, lineOffset };
		this.#lastVisibleItems = Math.max(1, endIndex - top);
		return {
			startIndex: top,
			endIndex,
			lineOffset,
			rowOffset: rowsBetween(rowCounts, 0, top) + lineOffset,
			totalRows,
		};
	}
}

function rowsBetween(rowCounts: readonly number[], start: number, end: number): number {
	let rows = 0;
	for (let index = start; index < end; index++) rows += Math.max(0, rowCounts[index] ?? 0);
	return rows;
}

/** The last top whose window still fills the budget, so the view never scrolls past the end. */
function maxTop(rowCounts: readonly number[], budget: number): number {
	let top = rowCounts.length - 1;
	let used = Math.max(0, rowCounts[top] ?? 0);
	while (top > 0) {
		const rows = Math.max(0, rowCounts[top - 1] ?? 0);
		if (used + rows > budget) break;
		used += rows;
		top--;
	}
	return Math.max(0, top);
}

/** The selection surface a motion drives; {@link MenuSelection} satisfies it. */
export interface MenuMotionTarget {
	move(delta: number, wrap?: boolean): boolean;
	moveToBoundary(edge: "first" | "last"): boolean;
}

/** Outcome of {@link applyMenuMotion}. */
export interface MenuMotionResult {
	/** The action was a motion; the host has nothing left to do for it. */
	handled: boolean;
	/** The selection moved; the host notifies its selection listeners. */
	selectionChanged: boolean;
}

const NOT_A_MOTION: MenuMotionResult = { handled: false, selectionChanged: false };

/**
 * Apply the vertical motions shared by every list: row, half page, page,
 * first/last, and view-only scroll. Half page and page move the view and the
 * selection by the same number of items, as Vim does. Returns unhandled for
 * horizontal, toggle, confirm, cancel, context, and search intents.
 */
export function applyMenuMotion(
	action: MenuNavAction,
	target: MenuMotionTarget,
	viewport: Pick<MenuViewport, "visibleItems" | "scroll" | "reveal">,
	options: { wrap?: boolean } = {},
): MenuMotionResult {
	let selectionChanged: boolean;
	switch (action.kind) {
		case "move":
			selectionChanged = target.move(action.delta, options.wrap ?? false);
			break;
		case "halfPage": {
			const step = Math.max(1, Math.floor(viewport.visibleItems / 2));
			viewport.scroll(action.delta * step);
			selectionChanged = target.move(action.delta * step);
			break;
		}
		case "page": {
			const step = viewport.visibleItems;
			viewport.scroll(action.delta * step);
			selectionChanged = target.move(action.delta * step);
			break;
		}
		case "boundary":
			selectionChanged = target.moveToBoundary(action.edge);
			break;
		case "scroll":
			viewport.scroll(action.delta);
			return { handled: true, selectionChanged: false };
		default:
			return NOT_A_MOTION;
	}
	viewport.reveal();
	return { handled: true, selectionChanged };
}
