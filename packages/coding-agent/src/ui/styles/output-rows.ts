import { replaceTabs, wrap } from "@oh-my-pi/pi-tui/text/width";

export type OutputEdge = "head" | "tail";

/** Wrap as a single stream so hidden rows can establish styles and links on visible rows.
 * A balanced style only adds self-closing escapes to printable ASCII. */
export function outputRows(
	lines: readonly string[],
	width: number,
	limit: number,
	edge: OutputEdge,
	style?: (line: string, index: number) => string,
	balanced = false,
): { lines: string[]; hiddenCount: number } {
	const styled = (index: number) => (style ? style(lines[index]!, index) : lines[index]!);
	if (Number.isFinite(limit) && (!style || balanced)) {
		const clipped = clipVisualRows(lines, styled, limit, width, edge);
		if (clipped) return clipped;
	}
	const text = (style ? lines.map(style) : lines).join("\n");
	if (!text.trim()) return { lines: [], hiddenCount: 0 };
	const rows = wrap(replaceTabs(text), width);
	if (rows.length <= limit) return { lines: rows, hiddenCount: 0 };
	const hiddenCount = rows.length - limit;
	return { lines: edge === "tail" ? rows.slice(hiddenCount) : rows.slice(0, limit), hiddenCount };
}

/**
 * Visual capping that styles and wraps only the logical rows it shows,
 * byte-identical to wrapping every styled row as one text. Returns
 * `undefined` (joined wrapping) for any raw row with ESC, whose state can
 * carry across rows, or when the shown rows wrap to other than their
 * separate heights.
 *
 * Without ESC in the raw rows, the balanced style leaves no state between
 * rows, so each hidden row's height is its own and hidden rows are neither
 * styled nor wrapped unless they need wrapping or blankness is still open.
 */
function clipVisualRows(
	rawLines: readonly string[],
	style: (index: number) => string,
	limit: number,
	width: number,
	edge: OutputEdge,
): { lines: string[]; hiddenCount: number } | undefined {
	for (const line of rawLines) {
		if (line.includes("\x1b")) return undefined;
	}
	const total = rawLines.length;
	const shownStyled = new Map<number, string>();
	const showRow = (index: number): number => {
		const line = style(index);
		shownStyled.set(index, line);
		return fitsOneAsciiRow(rawLines[index]!, width) ? 1 : wrap(replaceTabs(line), width).length;
	};

	// Shown logical rows [start, end).
	let start = edge === "tail" ? total : 0;
	let end = start;
	let shownRows = 0;
	while (shownRows < limit && (edge === "tail" ? start > 0 : end < total)) {
		shownRows += showRow(edge === "tail" ? --start : end++);
	}

	let hiddenRows = 0;
	let blank = true;
	for (const line of shownStyled.values()) {
		if (line.trim() !== "") {
			blank = false;
			break;
		}
	}
	for (let index = edge === "tail" ? 0 : end, hiddenTo = edge === "tail" ? start : total; index < hiddenTo; index++) {
		let line: string | undefined;
		if (fitsOneAsciiRow(rawLines[index]!, width)) {
			hiddenRows += 1;
		} else {
			line = replaceTabs(style(index));
			hiddenRows += wrap(line, width).length;
		}
		if (blank) blank = (line ?? style(index)).trim() === "";
	}
	// A wholly blank styled text renders no rows at all, as `Text` does.
	if (blank) return { lines: [], hiddenCount: 0 };

	const shown: string[] = [];
	for (let index = start; index < end; index++) shown.push(shownStyled.get(index)!);
	const wrapped = wrap(replaceTabs(shown.join("\n")), width);
	if (wrapped.length !== shownRows) return undefined;

	const keep = Math.min(limit, wrapped.length);
	const kept = edge === "tail" ? wrapped.slice(wrapped.length - keep) : wrapped.slice(0, keep);
	return { lines: kept, hiddenCount: hiddenRows + wrapped.length - keep };
}

/** Printable ASCII no wider than `width`: one wrapped row under any balanced style. */
function fitsOneAsciiRow(line: string, width: number): boolean {
	if (line.length > width) return false;
	for (let i = 0; i < line.length; i++) {
		const code = line.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
	}
	return true;
}
