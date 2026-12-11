import { getInlineImagePresentation } from "../components/image";
import { Text } from "../components/text";
import { ansi } from "../native/describe";
import { Memo } from "../native/memo";
import type { DescribeContext, NativeNode } from "../native/node";
import { ImageProtocol, TERMINAL } from "../terminal-capabilities";
import { getThemeEpoch, type Theme } from "../theme/theme";
import type { Component } from "../tui";
import { getPaddingX, getWidthConfigEpoch, padding, visibleWidth, wrapTextWithAnsi } from "../utils";
import { getSixelLineMask, replaceSixelSequences } from "./sixel";
import { formatExpandHint, replaceTabs } from "./render-utils";

/** Which side of an output stream remains visible when the pane is capped. */
export type OutputPaneEdge = "head" | "tail";

/** Inputs for the shared output capping and styling algorithm. */
export interface OutputPaneFormatOptions {
	lines: readonly string[];
	expanded: boolean;
	collapsedMaxLines: number;
	expandedMaxLines?: number;
	edge?: OutputPaneEdge;
	/** Apply the cap after terminal-width wrapping instead of to logical rows. */
	visual?: boolean;
	/** Content width used by visual capping. Required when `visual` is true. */
	width?: number;
	styleLine?: (line: string, index: number) => string;
	/**
	 * True when `styleLine` only adds SGR styling / tab expansion without
	 * changing the visible width of plain printable ASCII lines, enabling
	 * O(1) hidden-row counting for offscreen lines in visual mode.
	 */
	preservesPlainAsciiWidth?: boolean;
	/** Keep sixel payload rows byte-for-byte and show the complete payload. */
	uncapSixel?: boolean;
	/**
	 * The leading rows continue a SIXEL payload whose start row the producer
	 * no longer retains (bounded streaming storage).
	 */
	sixelContinuation?: boolean;
	showHiddenMarker?: boolean;
	showExpandHint?: boolean;
	showExpandHintWhenUncapped?: boolean;
	formatHidden?: (hidden: number, shown: number, total: number, edge: OutputPaneEdge) => string;
}

/** Result of formatting one bounded output pane. */
export interface OutputPaneFormatResult {
	lines: readonly string[];
	hiddenCount: number;
	hasSixel: boolean;
}

/**
 * Split terminal text without allowing carriage-return progress updates to
 * corrupt following TUI rows. The final segment after a bare CR wins, matching
 * a terminal cursor-return overwrite.
 */
export function splitTerminalOutputLines(text: string): string[] {
	return text.split(/\r?\n/u).map(line => {
		const carriageReturn = line.lastIndexOf("\r");
		return carriageReturn < 0 ? line : line.slice(carriageReturn + 1);
	});
}

function defaultHiddenLabel(hidden: number, shown: number, total: number, edge: OutputPaneEdge): string {
	return edge === "tail"
		? `… (${hidden} earlier lines, showing ${shown} of ${total})`
		: `… ${hidden} more line${hidden === 1 ? "" : "s"}`;
}

function isSingleRowPlainAscii(line: string, width: number): boolean {
	if (line.length > width) return false;
	for (let i = 0; i < line.length; i++) {
		const code = line.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}

function wrapAndPadVisualLine(styled: string, width: number): string[] {
	const wrapped = wrapTextWithAnsi(replaceTabs(styled), width);
	const out: string[] = [];
	for (let i = 0; i < wrapped.length; i++) {
		const row = wrapped[i]!;
		const pad = width - visibleWidth(row);
		out.push(pad > 0 ? row + padding(pad) : row);
	}
	return out;
}

function styleOutputRow(
	rawLines: readonly string[],
	sixelMask: readonly boolean[] | undefined,
	styleLine: OutputPaneFormatOptions["styleLine"],
	index: number,
): string {
	const line = rawLines[index]!;
	return sixelMask?.[index] ? line : (styleLine?.(line, index) ?? line);
}

/**
 * Style and cap output rows for code cells, tool cards, and live execution
 * panes. Sixel rows are never styled or split; with `uncapSixel`, the complete
 * payload is retained so terminal image protocols remain valid.
 */
export function formatOutputPaneLines(options: OutputPaneFormatOptions, theme: Theme): OutputPaneFormatResult {
	const edge = options.edge ?? "head";
	let rawLines = options.lines;
	let sixelMask =
		TERMINAL.imageProtocol === ImageProtocol.Sixel && rawLines.length > 0
			? getSixelLineMask(rawLines, options.sixelContinuation)
			: undefined;
	let hasSixel = sixelMask?.some(Boolean) ?? false;
	// Whether the rows hold a SIXEL span, raw or already replaced by its text
	// fallback. Either way the span is shown whole when the caller uncaps it:
	// capping the fallback would keep a tail of blanks and drop the label.
	const sixelSpan = hasSixel;
	if (hasSixel && getInlineImagePresentation() === "text") {
		// A docked frame shows images as text. Replace each SIXEL sequence's
		// bytes with one label: surrounding output on the same row survives,
		// every payload gets its own label, and a multi-row payload's
		// continuation rows become blank, so the row count is unchanged and no
		// continuation row can leak raw SIXEL bytes even when the block's head
		// is later clipped or retired. The caller's raw lines are untouched, so
		// undocked frames render the image again.
		rawLines = replaceSixelSequences(
			rawLines,
			theme.fg("muted", "[image omitted while docked]"),
			options.sixelContinuation,
		);
		sixelMask = undefined;
		hasSixel = false;
	}

	const configuredLimit = options.expanded ? options.expandedMaxLines : options.collapsedMaxLines;
	const limit = sixelSpan && options.uncapSixel ? undefined : configuredLimit;
	const styleLine = options.styleLine;
	let visibleLines: readonly string[];
	let hiddenCount = 0;

	if (limit !== undefined && Number.isFinite(limit)) {
		const boundedLimit = Math.max(0, Math.floor(limit));
		if (boundedLimit === 0) {
			visibleLines = [];
			hiddenCount = rawLines.length;
		} else if (options.visual && rawLines.length > 0) {
			const wrapWidth = Math.max(1, options.width ?? 1);
			const canFastCountPlainAscii = styleLine === undefined || options.preservesPlainAsciiWidth === true;
			let hasNonBlank = false;
			for (let i = 0; i < rawLines.length; i++) {
				if (rawLines[i]!.trim().length > 0) {
					hasNonBlank = true;
					break;
				}
			}
			if (!hasNonBlank) {
				visibleLines = [];
				hiddenCount = 0;
			} else if (edge === "tail") {
				// Walk backwards from the end so only trailing lines that fill the
				// visible window are styled, wrapped, and padded; earlier hidden lines
				// only contribute their visual row count.
				const tailChunks: string[][] = [];
				let collected = 0;
				let splitIndex = rawLines.length - 1;
				for (; splitIndex >= 0; splitIndex--) {
					const styled = styleOutputRow(rawLines, sixelMask, styleLine, splitIndex);
					const wrapped = wrapAndPadVisualLine(styled, wrapWidth);
					tailChunks.push(wrapped);
					collected += wrapped.length;
					if (collected >= boundedLimit) {
						splitIndex--;
						break;
					}
				}
				const tailRows: string[] = [];
				for (let c = tailChunks.length - 1; c >= 0; c--) {
					const chunk = tailChunks[c]!;
					for (let k = 0; k < chunk.length; k++) tailRows.push(chunk[k]!);
				}
				if (tailRows.length > boundedLimit) {
					hiddenCount += tailRows.length - boundedLimit;
					visibleLines = tailRows.slice(tailRows.length - boundedLimit);
				} else {
					visibleLines = tailRows;
				}
				for (let j = 0; j <= splitIndex; j++) {
					if (sixelMask?.[j] || (canFastCountPlainAscii && isSingleRowPlainAscii(rawLines[j]!, wrapWidth))) {
						hiddenCount += 1;
					} else {
						const styled = styleOutputRow(rawLines, sixelMask, styleLine, j);
						hiddenCount += wrapTextWithAnsi(replaceTabs(styled), wrapWidth).length;
					}
				}
			} else {
				// Head-edge visual capping: stop styling/padding once `boundedLimit`
				// visual rows are collected, then count remaining hidden rows cheaply.
				const headRows: string[] = [];
				let splitIndex = 0;
				for (; splitIndex < rawLines.length; splitIndex++) {
					const styled = styleOutputRow(rawLines, sixelMask, styleLine, splitIndex);
					const wrapped = wrapAndPadVisualLine(styled, wrapWidth);
					for (let k = 0; k < wrapped.length; k++) {
						if (headRows.length < boundedLimit) headRows.push(wrapped[k]!);
						else hiddenCount += 1;
					}
					if (headRows.length >= boundedLimit) {
						splitIndex++;
						break;
					}
				}
				for (let j = splitIndex; j < rawLines.length; j++) {
					if (sixelMask?.[j] || (canFastCountPlainAscii && isSingleRowPlainAscii(rawLines[j]!, wrapWidth))) {
						hiddenCount += 1;
					} else {
						const styled = styleOutputRow(rawLines, sixelMask, styleLine, j);
						hiddenCount += wrapTextWithAnsi(replaceTabs(styled), wrapWidth).length;
					}
				}
				visibleLines = headRows;
			}
		} else if (options.visual) {
			visibleLines = [];
		} else if (rawLines.length > boundedLimit) {
			// Logical line capping: slice first so hidden rows are never styled.
			hiddenCount = rawLines.length - boundedLimit;
			const startIndex = edge === "tail" ? rawLines.length - boundedLimit : 0;
			const styled: string[] = [];
			for (let i = 0; i < boundedLimit; i++) {
				styled.push(styleOutputRow(rawLines, sixelMask, styleLine, startIndex + i));
			}
			visibleLines = styled;
		} else {
			visibleLines = rawLines.map((_, index) => styleOutputRow(rawLines, sixelMask, styleLine, index));
		}
	} else {
		visibleLines = rawLines.map((_, index) => styleOutputRow(rawLines, sixelMask, styleLine, index));
	}

	const lines = [...visibleLines];
	if (hiddenCount > 0 && options.showHiddenMarker !== false) {
		const label = (options.formatHidden ?? defaultHiddenLabel)(
			hiddenCount,
			visibleLines.length,
			hiddenCount + visibleLines.length,
			edge,
		);
		const hint = options.showExpandHint === false ? "" : formatExpandHint(theme, options.expanded, true);
		const marker = theme.fg("dim", `${label}${hint ? ` ${hint}` : ""}`);
		if (edge === "tail") lines.unshift(marker);
		else lines.push(marker);
	} else if (!options.expanded && options.showExpandHintWhenUncapped) {
		const hint = formatExpandHint(theme, false, true);
		if (hint) lines.push(hint);
	}

	return { lines, hiddenCount, hasSixel };
}

/** Display policy for {@link describeOutputLines}. */
export interface NativeOutputOptions {
	expanded: boolean;
	collapsedMaxLines: number;
	expandedMaxLines?: number;
	edge?: OutputPaneEdge;
	key?: string;
}

/**
 * Raw output rows as a native `ansi` mini-terminal: the terminal wraps and
 * styles them. The row cap becomes a `preview` clamp (with its own "N more"
 * affordance); a tail edge follows the stream.
 */
export function describeOutputLines(lines: readonly string[], options: NativeOutputOptions): NativeNode {
	const limit = options.expanded ? options.expandedMaxLines : options.collapsedMaxLines;
	const preview =
		limit !== undefined && Number.isFinite(limit) ? { lines: Math.max(0, Math.floor(limit)) } : undefined;
	const described = ansi(lines.join("\n"), { follow: options.edge === "tail" ? true : undefined, preview });
	return options.key === undefined ? described : { ...described, key: options.key };
}

/** Mutable options for a live {@link OutputPane}. */
export interface OutputPaneOptions extends Omit<OutputPaneFormatOptions, "lines"> {
	paddingX?: number;
	leadingBlank?: boolean;
	maxStoredLines?: number;
	/** Normalize each logical row before it enters the retained stream. */
	normalizeLine?: (line: string) => string;
}

/**
 * Stateful, cached output viewport. Streaming callers append chunks while
 * settled callers may replace all rows. Unchanged renders preserve array
 * identity through the inner Text cache.
 */
export class OutputPane implements Component {
	readonly #theme: Theme;
	#options: OutputPaneOptions;
	#lines: string[] = [];
	#pendingCarriageReturn = false;
	#text: Text;
	/** The content last handed to the inner `Text`, compared by identity. */
	#renderContent: string | undefined;
	#native: NativeNode | undefined;
	/**
	 * The styled-and-joined content of the last render, kept with the inputs
	 * that produced it. A pane re-renders every frame while it sits in the live
	 * transcript tail, but its content only changes when its rows, presentation,
	 * width, theme, or image protocol change — so the styling, joining and
	 * hashing would otherwise be repeated work on every frame.
	 */
	#memo = new Memo<string>();

	constructor(theme: Theme, options: OutputPaneOptions, text = "") {
		this.#theme = theme;
		this.#options = { ...options };
		this.#text = new Text("", options.paddingX ?? 0, 0);
		if (text) this.setText(text);
	}

	/** Replace the complete output snapshot. */
	setText(text: string): void {
		this.setLines(text ? splitTerminalOutputLines(text) : []);
	}

	/** Replace the complete output snapshot with caller-owned immutable rows. */
	setLines(lines: readonly string[]): void {
		const normalizeLine = this.#options.normalizeLine;
		const normalized = normalizeLine ? lines.map(line => normalizeLine(line)) : [...lines];
		this.#lines = this.#clampStoredLines(normalized);
		this.#pendingCarriageReturn = false;
		this.invalidate();
	}

	/**
	 * Append a streaming chunk. Bare CR overwrites the current logical row;
	 * a CRLF split across chunks remains a newline, so chunked and whole-text
	 * ingestion produce the same settled rows.
	 */
	append(chunk: string): void {
		if (!chunk) return;
		let index = 0;
		if (this.#pendingCarriageReturn) {
			this.#pendingCarriageReturn = false;
			if (chunk[0] === "\n") {
				this.#startLine();
				index = 1;
			} else {
				this.#replaceTail("");
			}
		}

		let segmentStart = index;
		while (index < chunk.length) {
			const char = chunk[index];
			if (char !== "\r" && char !== "\n") {
				index++;
				continue;
			}
			this.#appendToTail(chunk.slice(segmentStart, index));
			if (char === "\n") {
				this.#startLine();
			} else if (index + 1 < chunk.length) {
				if (chunk[index + 1] === "\n") {
					this.#startLine();
					index++;
				} else {
					this.#replaceTail("");
				}
			} else {
				this.#pendingCarriageReturn = true;
			}
			index++;
			segmentStart = index;
		}
		this.#appendToTail(chunk.slice(segmentStart));
		this.#lines = this.#clampStoredLines(this.#lines);
		this.invalidate();
	}

	/** Settle a trailing bare carriage return once no later LF can pair with it. */
	finish(): void {
		if (!this.#pendingCarriageReturn) return;
		this.#pendingCarriageReturn = false;
		this.#replaceTail("");
		this.invalidate();
	}

	/** Update presentation without replacing streamed content. */
	configure(options: Partial<OutputPaneOptions>): void {
		const previousPadding = this.#options.paddingX ?? 0;
		this.#options = { ...this.#options, ...options };
		const nextPadding = this.#options.paddingX ?? 0;
		if (previousPadding !== nextPadding) this.#text = new Text("", nextPadding, 0);
		this.#lines = this.#clampStoredLines(this.#lines);
		this.invalidate();
	}

	setExpanded(expanded: boolean): void {
		if (this.#options.expanded === expanded) return;
		this.#options = { ...this.#options, expanded };
		this.invalidate();
	}

	get lineCount(): number {
		return this.#lines.length;
	}

	get hasSixel(): boolean {
		if (TERMINAL.imageProtocol !== ImageProtocol.Sixel || this.#lines.length === 0) return false;
		return getSixelLineMask(this.#lines, this.#options.sixelContinuation).some(Boolean);
	}

	getText(): string {
		return this.#lines.join("\n");
	}

	/** The retained rows as an `ansi` node; streamed appends grow its text, so the reconciler sends `text append`. */
	describe(_cx: DescribeContext): NativeNode {
		this.#native ??= describeOutputLines(this.#lines, {
			expanded: this.#options.expanded,
			collapsedMaxLines: this.#options.collapsedMaxLines,
			expandedMaxLines: this.#options.expandedMaxLines,
			edge: this.#options.edge,
		});
		return this.#native;
	}

	/**
	 * The content the last render produced, rebuilt only when one of the
	 * inputs it depends on changes.
	 *
	 * The pane's own state — the stored rows and the options — changes only
	 * through methods that call {@link OutputPane.invalidate}, which drops
	 * this memo. The dependencies below are the inputs that can change
	 * *without* the pane hearing about it, and every one of them shapes the
	 * content:
	 *
	 * - `contentWidth` — the wrapping width that feeds the visual cap as well
	 *   as the inner `Text` render: `width` minus both horizontal paddings.
	 * - `widthConfigEpoch` — the width-affecting runtime configuration (the
	 *   Hangul compatibility-Jamo width), which `visibleWidth` — and so the
	 *   visual cap — depends on.
	 * - `themeEpoch` — the active theme's colors, which `styleLine` bakes into
	 *   the styled rows and which the inner `Text` re-resolves on every render.
	 * - `imageProtocol` — read by the formatter to decide whether rows carry
	 *   sixel payload that must not be styled or split.
	 *
	 * A `styleLine` whose *captured* state changes without the pane hearing
	 * about it would break this. Callers must call
	 * {@link OutputPane.invalidate} when that happens.
	 */
	#renderDeps(): readonly unknown[] {
		return [getWidthConfigEpoch(), getThemeEpoch(), TERMINAL.imageProtocol];
	}

	render(width: number): readonly string[] {
		const paddingX = getPaddingX(this.#options.paddingX ?? 0);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const content = this.#memo.get([...this.#renderDeps(), contentWidth], () => {
			const formatted = formatOutputPaneLines(
				{
					...this.#options,
					lines: this.#lines,
					width: contentWidth,
				},
				this.#theme,
			);
			return `${this.#options.leadingBlank && formatted.lines.length > 0 ? "\n" : ""}${formatted.lines.join("\n")}`;
		});
		// The memo hands back the same string while its inputs hold, so the
		// identity check is a pointer compare — no re-hash of the content.
		if (content !== this.#renderContent) {
			this.#renderContent = content;
			this.#text.setText(content);
		}
		return this.#text.render(width);
	}

	invalidate(): void {
		this.#renderContent = undefined;
		this.#native = undefined;
		this.#memo.clear();
		this.#text.invalidate();
	}

	releaseRenderCaches(): void {
		this.#renderContent = undefined;
		this.#memo.clear();
		this.#text.setText("");
		this.#text.releaseRenderCaches();
	}

	#appendToTail(text: string): void {
		if (!text) return;
		if (this.#lines.length === 0) this.#lines.push("");
		const last = this.#lines.length - 1;
		this.#replaceTail(`${this.#lines[last]}${text}`);
	}

	#replaceTail(text: string): void {
		const normalizeLine = this.#options.normalizeLine;
		const normalized = normalizeLine ? normalizeLine(text) : text;
		if (this.#lines.length === 0) this.#lines.push(normalized);
		else this.#lines[this.#lines.length - 1] = normalized;
	}

	#startLine(): void {
		if (this.#lines.length === 0) this.#lines.push("");
		this.#lines.push("");
	}

	#clampStoredLines(lines: string[]): string[] {
		const maxStoredLines = this.#options.maxStoredLines;
		if (maxStoredLines === undefined || lines.length <= maxStoredLines) return lines;
		const boundedMax = Math.max(0, Math.floor(maxStoredLines));
		return boundedMax === 0 ? [] : lines.slice(-boundedMax);
	}
}

/** Default styling for plain tool output while preserving existing ANSI. */
export function styleToolOutputLine(line: string, theme: Theme): string {
	const normalized = replaceTabs(line);
	return normalized.includes("\x1b[") ? normalized : theme.fg("toolOutput", normalized);
}
