import { bottomBorder, divider, dividerSplit, PanelRows, row, topBorder, topBorderSplit } from "../chrome/overlay-box";
import { SplitPane } from "../components/layout/split-pane";
import { Stack } from "../components/layout/stack";
import { matchesKey } from "../keys";
import { type ThemeColor, theme } from "../theme/theme";
import { truncateToWidth, visibleWidth } from "../utils";
import type { TspText } from "@oh-my-pi/pi-wire";
import { node, span, text } from "../native/describe";
import type { NativeChild, NativeNode } from "../native/node";
import { overlayCard } from "../native/overlay";
import { plainText } from "../native/spans";

/** Largest share of the frame a sidebar may take to fit its own rows. */
const SIDEBAR_FIT_SHARE = 0.34;

/** A sidebar row shared by fullscreen hubs, with hub-specific kinds and metadata. */
export interface SidebarEntry<TKind extends string> {
	id: string;
	kind: TKind;
	label: string;
	annotation?: string;
}

/** A pre-styled footer choice carrying a hub-specific action. */
export interface StripChip<TAction> {
	label: string;
	styled: string;
	action: TAction;
}

/** Shared selection state for a hub's chip-bearing strip variants. */
export interface StripState<TChip extends StripChip<unknown>> {
	chips: TChip[];
	index: number;
}

/** A chip hit range in frame-relative columns. */
export interface ChipRange {
	start: number;
	end: number;
	index: number;
}

/** Hub-specific sidebar decoration, independent of viewport and row layout. */
export interface SidebarStyle {
	icon: string;
	annotation: string;
	muted?: boolean;
	hovered?: boolean;
	padTruncated?: boolean;
	labelColor?: ThemeColor;
	labelSuffix?: string;
}

/** Cycle a strip's selection for directional and tab input, returning whether it handled the key. */
export function moveStripSelection(strip: StripState<StripChip<unknown>>, data: string): boolean {
	if (matchesKey(data, "left") || matchesKey(data, "up") || matchesKey(data, "shift+tab")) {
		strip.index = (strip.index - 1 + strip.chips.length) % strip.chips.length;
		return true;
	}
	if (matchesKey(data, "right") || matchesKey(data, "down") || matchesKey(data, "tab")) {
		strip.index = (strip.index + 1) % strip.chips.length;
		return true;
	}
	return false;
}

/** Shared horizontal selector used by agent property strips and advisor scopes. */
export function renderHubChips(
	width: number,
	prefix: string,
	strip: StripState<StripChip<unknown>>,
	ranges: ChipRange[],
	start = 0,
	selectedOnly = false,
): string {
	ranges.length = 0;
	const end = selectedOnly ? strip.index + 1 : strip.chips.length;
	if (selectedOnly) start = strip.index;
	let line = prefix;
	let col = 2 + visibleWidth(prefix);
	if (start > 0 && !selectedOnly) {
		line += theme.fg("dim", "… ");
		col += 2;
	}
	for (let i = start; i < end; i++) {
		const chip = strip.chips[i];
		if (!chip) continue;
		const selected = i === strip.index;
		const body = ` ${chip.styled} `;
		const rendered = selected
			? theme.bg("selectedBg", `${theme.fg("accent", "[")}${body}${theme.fg("accent", "]")}`)
			: body;
		const w = visibleWidth(body) + (selected ? 2 : 0);
		ranges.push({ start: col, end: col + w, index: i });
		line += `${rendered} `;
		col += w + 1;
	}
	return truncateToWidth(line, width);
}

/**
 * Native sidebar: a `list` whose `item`s are keyed by entry id (the `item` of
 * `select`/`activate` events), separators as `rule`s. Scrolling and clipping
 * are the terminal's; `style` supplies icon, annotation and muting.
 */
export function describeHubSidebar<TEntry extends SidebarEntry<string>>(
	entries: readonly TEntry[],
	selectedId: string,
	style: (
		entry: TEntry,
		index: number,
	) => Pick<SidebarStyle, "icon" | "annotation" | "muted" | "labelColor" | "labelSuffix">,
	key = "sidebar",
): NativeNode {
	const items: NativeNode[] = [];
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.kind === "separator") {
			items.push(
				entry.label
					? node("text", { spans: [span(entry.label, "dim")] }, undefined, entry.id)
					: node("rule", undefined, undefined, entry.id),
			);
			continue;
		}
		const decoration = style(entry, i);
		const label = entry.label + (decoration.labelSuffix ?? "");
		const labelColor = decoration.muted ? "dim" : decoration.labelColor;
		items.push(
			node(
				"item",
				{
					label: decoration.icon
						? [span(`${plainText(decoration.icon)} `, "muted"), span(label, labelColor)]
						: [span(label, labelColor)],
					value: decoration.annotation ? plainText(decoration.annotation) : undefined,
				},
				undefined,
				entry.id,
			),
		);
	}
	// The sidebar keeps its width: a body line wider than the pane must not squeeze it.
	return node("list", { selected: selectedId, shrink: 0 }, items, key);
}

/**
 * Native footer chip strip: a `tabs` node whose tab ids come from the caller.
 * `select` events carry the id as `item`.
 */
export function describeHubChips<TChip extends StripChip<unknown>>(
	strip: StripState<TChip>,
	id: (chip: TChip) => string,
	prefix?: TspText,
	key = "chips",
): NativeNode {
	const tabs = node(
		"tabs",
		{
			items: strip.chips.map(chip => ({ id: id(chip), label: chip.label })),
			active: id(strip.chips[strip.index]!),
		},
		undefined,
		"tabs",
	);
	const children: NativeChild[] = prefix === undefined ? [tabs] : [text(prefix), tabs];
	return node("row", { gap: "sm", align: "center" }, children, key);
}

/**
 * Native fullscreen hub: a root card titled `title` over a sidebar/body row and
 * a footer. The split geometry, ring and dividers are the terminal's.
 */
export function describeHubFrame(
	role: string,
	title: TspText,
	sidebar: NativeChild,
	body: NativeChild,
	footer: NativeChild,
	tone?: "error",
): NativeNode {
	return overlayCard(
		role,
		title,
		[
			node("row", { gap: "md", align: "start", grow: 1 }, [sidebar, body], "split"),
			node("rule", undefined, undefined, "divider"),
			footer,
		],
		{ tone },
	);
}

/** Persistent fullscreen split frame, sidebar viewport, and footer chip renderer. */
export class HubFrame {
	/** Current sidebar viewport offset, shared with the hub's navigation. */
	sidebarScroll = 0;
	/** Chip hit ranges from the last footer render. */
	chipRanges: ChipRange[] = [];
	readonly #split: SplitPane;
	readonly #top = new PanelRows();
	readonly #divider = new PanelRows();
	readonly #footer = new PanelRows();
	readonly #bottom = new PanelRows();
	readonly #stack: Stack;
	readonly #title: string;
	readonly #sidebarBounds: { min: number; max: number };
	/** Whether narrow layouts may reduce the body floor to keep the sidebar usable. */
	readonly #preserveSidebar: boolean;
	#sidebarWidthCache?: { entries: readonly SidebarEntry<string>[]; length: number; width: number };
	/** Preferred body floor, reduced only as needed to retain sidebar navigation. */
	readonly #bodyMinWidth: number;
	#borderColor: "error" | undefined;

	/** Compose hub-specific sidebar and body renderers into a persistent frame. */
	constructor(
		title: string,
		sidebarBounds: { min: number; max: number },
		renderSidebar: (width: number, rows: number) => string[],
		renderBody: (width: number, height: number | undefined) => readonly string[],
		options: { bodyMinWidth?: number; preserveSidebar?: boolean } = {},
	) {
		this.#title = title;
		this.#sidebarBounds = sidebarBounds;
		this.#preserveSidebar = options.preserveSidebar ?? false;
		this.#bodyMinWidth = options.bodyMinWidth ?? 0;
		this.#split = new SplitPane({
			left: (width, height) => {
				const rows = Math.max(0, Math.floor(height ?? 10));
				const lines = renderSidebar(width, rows);
				while (lines.length < rows) lines.push("");
				return lines.slice(0, rows);
			},
			right: renderBody,
			rightMinWidth: this.#bodyMinWidth,
			prefix: () => `${theme.fg(this.#borderColor ?? "border", theme.boxRound.vertical)} `,
			divider: () => ` ${theme.fg(this.#borderColor ?? "border", theme.boxRound.vertical)} `,
			suffix: () => ` ${theme.fg(this.#borderColor ?? "border", theme.boxRound.vertical)}`,
		});
		this.#stack = new Stack({
			children: [
				{ content: this.#top, height: 1 },
				{ content: this.#split, grow: 1 },
				{ content: this.#divider, height: 1 },
				{ content: this.#footer },
				{ content: this.#bottom, height: 1 },
			],
		});
	}

	/** Invalidate the composed layout. */
	invalidate(): void {
		this.#sidebarWidthCache = undefined;
		this.#stack.invalidate();
	}

	/** Measure labels and annotations within this hub's sidebar width bounds. */
	sidebarWidth(entries: readonly SidebarEntry<string>[]): number {
		const cached = this.#sidebarWidthCache;
		if (cached && cached.entries === entries && cached.length === entries.length) {
			return cached.width;
		}
		let longest = 0;
		for (const entry of entries) {
			longest = Math.max(longest, visibleWidth(entry.label) + visibleWidth(entry.annotation ?? "") + 5);
		}
		const width = Math.max(this.#sidebarBounds.min, Math.min(this.#sidebarBounds.max, longest));
		this.#sidebarWidthCache = { entries, length: entries.length, width };
		return width;
	}

	/** Pan the sidebar within the current viewport's bounds. */
	scrollSidebar(delta: number, rows: number, entryCount: number): void {
		const maxScroll = Math.max(0, entryCount - rows);
		this.sidebarScroll = Math.max(0, Math.min(this.sidebarScroll + delta, maxScroll));
	}

	/** Select a footer chip at a frame-relative column, if one was painted there. */
	selectChipAt(strip: StripState<StripChip<unknown>>, col: number): boolean {
		for (const range of this.chipRanges) {
			if (col >= range.start && col < range.end) {
				strip.index = range.index;
				return true;
			}
		}
		return false;
	}

	/** Render the sidebar viewport while retaining each hub's follow and clipping policy. */
	renderSidebar<TEntry extends SidebarEntry<string>>(
		entries: readonly TEntry[],
		width: number,
		rows: number,
		selection: { id: string; focused: boolean; follow: boolean; clamp: boolean },
		style: (entry: TEntry, index: number) => SidebarStyle,
	): string[] {
		if (selection.follow) {
			const activeIndex = Math.max(
				0,
				entries.findIndex(entry => entry.id === selection.id),
			);
			if (activeIndex < this.sidebarScroll) this.sidebarScroll = activeIndex;
			else if (activeIndex >= this.sidebarScroll + rows) this.sidebarScroll = activeIndex - rows + 1;
		}
		if (selection.clamp) {
			this.sidebarScroll = Math.max(0, Math.min(this.sidebarScroll, Math.max(0, entries.length - rows)));
		}
		const lines: string[] = [];
		for (let i = this.sidebarScroll; i < Math.min(entries.length, this.sidebarScroll + rows); i++) {
			const entry = entries[i];
			if (!entry) continue;
			if (entry.kind === "separator") {
				const label = entry.label ? `─ ${entry.label} ` : "";
				lines.push(
					theme.fg(
						"border",
						truncateToWidth(`${label}${"─".repeat(Math.max(0, width - visibleWidth(label)))}`, width),
					),
				);
				continue;
			}
			const active = entry.id === selection.id;
			const cursor = active && selection.focused ? theme.fg("accent", theme.nav.cursor) : " ";
			const decoration = style(entry, i);
			const name = entry.label + (decoration.labelSuffix ?? "");
			const color = decoration.muted ? "dim" : (decoration.labelColor ?? (active ? "accent" : undefined));
			const painted = color ? theme.fg(color, name) : name;
			const label = active && !decoration.muted ? theme.bold(painted) : painted;
			const left = `${cursor} ${decoration.icon} ${label}`;
			const leftWidth = visibleWidth(left);
			const annWidth = visibleWidth(decoration.annotation);
			let line: string;
			if (leftWidth + annWidth + 1 <= width) {
				line = `${left}${" ".repeat(width - leftWidth - annWidth)}${decoration.annotation}`;
			} else {
				line = truncateToWidth(left, width);
				if (decoration.padTruncated) {
					const lineWidth = visibleWidth(line);
					if (lineWidth < width) line += " ".repeat(width - lineWidth);
				}
			}
			if (decoration.hovered) line = theme.bg("selectedBg", line);
			lines.push(line);
		}
		return lines;
	}

	/** Render footer hints or a hub-specific strip, resetting stale mouse ranges. */
	renderFooter(width: number, hint: string, renderStrip?: () => string): string {
		this.chipRanges = [];
		return renderStrip ? renderStrip() : truncateToWidth(theme.fg("dim", hint), width);
	}

	/** Render footer chips from a hub-selected horizontal window and record their hit ranges. */
	renderChips(width: number, prefix: string, strip: StripState<StripChip<unknown>>, start = 0): string {
		return renderHubChips(width, prefix, strip, this.chipRanges, start);
	}

	/** Translate a mouse position into footer, sidebar, and body coordinates. */
	locate(row: number, col: number) {
		const hit = this.#stack.locate(row, col);
		const bodyHeight = this.#stack.childRect(1)?.height ?? 0;
		let contentLine = -1;
		let contentColumn = -1;
		let overSidebar = false;
		let overBody = false;
		if (hit && hit.index === 1) {
			const pane = this.#split.locate(hit.line, hit.col);
			if (pane?.pane === "left") {
				overSidebar = true;
				contentLine = pane.line;
				contentColumn = pane.col;
			} else if (pane?.pane === "right") {
				overBody = true;
				contentLine = pane.line;
				contentColumn = pane.col;
			}
		}
		const overContent = contentLine >= 0 && contentLine < bodyHeight;
		return {
			footerColumn: hit?.index === 3 ? hit.col : undefined,
			bodyHeight,
			contentLine,
			contentColumn,
			overSidebar: overSidebar && overContent,
			overBody: overBody && overContent,
			bodyLine: contentLine - 1,
		};
	}

	/**
	 * Paint a complete fullscreen hub with its title, width bounds, and contextual footer.
	 * `sidebarFit` is the width the hub's own sidebar rows (a roster under the scopes) want:
	 * the sidebar grows past its usual maximum for them, up to a share of the frame.
	 */
	render(
		width: number,
		height: number,
		entries: readonly SidebarEntry<string>[],
		footer: string | readonly string[],
		chrome?: {
			title?: string;
			borderColor?: "error";
			sidebarFit?: number;
			narrow?: "left" | "right";
			splitAt?: number;
		},
	): readonly string[] {
		this.#borderColor = chrome?.borderColor;
		this.#split.setNarrowPane(chrome?.narrow);
		this.#split.setSplitAt(chrome?.splitAt ?? 0);
		const footerLines = typeof footer === "string" ? [footer] : footer;
		const contentRows = Math.max(1, height - 3 - footerLines.length);
		const sidebarWidth = Math.max(
			this.sidebarWidth(entries),
			Math.min(chrome?.sidebarFit ?? 0, Math.floor(width * SIDEBAR_FIT_SHARE)),
		);
		this.#split.setLeftSize({
			fixed: sidebarWidth,
			min: this.#preserveSidebar ? this.#sidebarBounds.min : undefined,
		});
		if (this.#preserveSidebar && this.#bodyMinWidth > 0) {
			const geometry = this.#split.measure(width);
			const splitWidth = (geometry.left?.width ?? 0) + (geometry.right?.width ?? 0);
			const rightMinWidth = Math.max(0, Math.min(this.#bodyMinWidth, splitWidth - this.#sidebarBounds.min));
			this.#split.setRightMinWidth(rightMinWidth);
		}
		const geometry = this.#split.measure(width);
		const leftWidth = geometry.left?.width ?? 0;
		const title = chrome?.title ?? this.#title;
		this.#top.setLines([
			geometry.mode === "split"
				? topBorderSplit(width, title, leftWidth, this.#borderColor)
				: topBorder(width, title, this.#borderColor),
		]);
		this.#divider.setLines([
			geometry.mode === "split" ? dividerSplit(width, leftWidth, this.#borderColor) : divider(width),
		]);
		this.#footer.setLines(footerLines.map(line => row(line, width, this.#borderColor)));
		this.#bottom.setLines([bottomBorder(width, this.#borderColor)]);
		this.#stack.setHeight(contentRows + 3 + footerLines.length);
		return this.#stack.render(width);
	}
}
