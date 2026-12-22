import { describe, expect, it } from "bun:test";
import { Text } from "@oh-my-pi/pi-tui/components/text";
import { formatOutputPaneLines, type OutputPaneEdge } from "@oh-my-pi/pi-tui/render/output-pane";
import { ensureThemeSync, theme } from "@oh-my-pi/pi-tui/theme";

ensureThemeSync();

type Style = ((line: string, index: number) => string) | undefined;

const toolOutput: Style = line => theme.fg("toolOutput", line);

/** Visual capping as defined: every styled row wrapped as one text, then the edge's rows kept. */
function joinedWrap(lines: string[], style: Style, limit: number, width: number, edge: OutputPaneEdge) {
	const rows = new Text(lines.map((line, index) => style?.(line, index) ?? line).join("\n"), 0, 0).render(width);
	const keep = Math.min(limit, rows.length);
	const visible = edge === "tail" ? rows.slice(rows.length - keep) : rows.slice(0, keep);
	return { lines: [...visible], hiddenCount: rows.length - keep };
}

function clip(lines: string[], style: Style, limit: number, width: number, edge: OutputPaneEdge, balanced = true) {
	const { lines: rows, hiddenCount } = formatOutputPaneLines(
		{
			lines,
			expanded: false,
			collapsedMaxLines: limit,
			edge,
			visual: true,
			width,
			styleLine: style,
			balancedPlainStyle: balanced,
			showHiddenMarker: false,
		},
		theme,
	);
	return { lines: [...rows], hiddenCount };
}

describe("formatOutputPaneLines visual clipping", () => {
	it("carries a hidden row's ANSI state into the shown tail", () => {
		const lines = ["\x1b[31mfirst", "second\x1b[0m"];
		const clipped = clip(lines, undefined, 1, 20, "tail");
		expect(clipped).toEqual(joinedWrap(lines, undefined, 1, 20, "tail"));
		expect(clipped.lines[0]).toContain("\x1b[31m");
	});

	it("keeps styled hidden rows' state, links and resets in the shown tail", () => {
		const lines = [
			"\x1b[1mbold opens",
			"\x1b]8;;https://example.com\x1b\\link opens",
			...Array.from({ length: 40 }, (_, i) => `plain ${i} that keeps going past the width`),
			"\x1b[4munderline \x1b[31mred",
			"\x1b[39mfg resets only",
			"shown",
			"tail",
		];
		const clipped = clip(lines, toolOutput, 2, 16, "tail");
		expect(clipped).toEqual(joinedWrap(lines, toolOutput, 2, 16, "tail"));
		expect(clipped.lines[0]).toContain("https://example.com");
	});

	it("carries ANSI state between shown rows after plain hidden rows", () => {
		const lines = [...Array.from({ length: 50 }, (_, i) => `plain ${i}`), "\x1b[1;4mbold underlined", "after", "end"];
		for (const edge of ["tail", "head"] as const) {
			expect(clip(lines, toolOutput, 3, 12, edge)).toEqual(joinedWrap(lines, toolOutput, 3, 12, edge));
		}
	});

	it("styles only the shown rows of escape-free output and every row once ESC appears", () => {
		const plain = Array.from({ length: 1000 }, (_, i) => `plain ${i}`);
		let styled = 0;
		const counting: Style = line => {
			styled++;
			return theme.fg("toolOutput", line);
		};
		for (const edge of ["tail", "head"] as const) {
			styled = 0;
			const clipped = clip(plain, counting, 3, 40, edge);
			expect(styled).toBe(3);
			expect(clipped).toEqual(joinedWrap(plain, toolOutput, 3, 40, edge));
		}
		const escaped = ["\x1b[31mred opens", ...plain];
		styled = 0;
		expect(clip(escaped, counting, 3, 40, "tail")).toEqual(joinedWrap(escaped, toolOutput, 3, 40, "tail"));
		expect(styled).toBe(escaped.length);
	});

	it("decides blankness from the styled rows", () => {
		const blank = ["", "  ", ""];
		const styled = clip(blank, toolOutput, 2, 10, "tail");
		expect(styled).toEqual(joinedWrap(blank, toolOutput, 2, 10, "tail"));
		expect(styled.lines).toHaveLength(2);
		expect(clip(blank, undefined, 2, 10, "tail")).toEqual({ lines: [], hiddenCount: 0 });
		const labelled: Style = line => (line.trim() ? line : "(blank)");
		expect(clip([""], labelled, 1, 10, "head", false)).toEqual(joinedWrap([""], labelled, 1, 10, "head"));
	});

	it("counts wrapped heights of hidden wide, tabbed and long rows", () => {
		const lines = [
			"日本語のテキストが折り返す",
			"tab\tseparated\tcolumns",
			"x".repeat(55),
			"🙂 emoji row",
			"",
			"tail",
		];
		for (const edge of ["tail", "head"] as const) {
			for (const style of [undefined, toolOutput]) {
				expect(clip(lines, style, 2, 9, edge)).toEqual(joinedWrap(lines, style, 2, 9, edge));
			}
		}
	});

	it("matches joined wrapping across generated output", () => {
		const pool = [
			"",
			"   ",
			"plain output line",
			"a much longer plain output line that wraps over several rows at narrow widths",
			"tab\there",
			"日本語テキスト",
			"emoji 🙂 row",
			"\x1b[31mred opens",
			"resets\x1b[0m",
			"\x1b[4munderline opens",
			"\x1b]8;;https://example.com\x1b\\link opens",
			"closes link\x1b]8;;\x1b\\",
			"x".repeat(33),
		];
		// xorshift32; sampling the high bits keeps every bound evenly covered.
		let seed = 1038;
		const next = (bound: number) => {
			seed ^= seed << 13;
			seed ^= seed >>> 17;
			seed ^= seed << 5;
			return Math.floor(((seed >>> 0) / 0x1_0000_0000) * bound);
		};
		const escapeFree = pool.filter(line => !line.includes("\x1b"));
		const escaped = pool.filter(line => line.includes("\x1b"));
		for (let run = 0; run < 150; run++) {
			// Mixed rows, escape-free rows, or escape-free rows with escapes only at the shown edge.
			const mode = run % 3;
			const source = mode === 0 ? pool : escapeFree;
			const body = Array.from({ length: 1 + next(30) }, () => source[next(source.length)]!);
			const edgeRows = Array.from({ length: 1 + next(2) }, () => escaped[next(escaped.length)]!);
			const limit = 1 + next(6);
			const width = 1 + next(40);
			for (const edge of ["tail", "head"] as const) {
				const lines = mode !== 2 ? body : edge === "tail" ? [...body, ...edgeRows] : [...edgeRows, ...body];
				for (const style of [undefined, toolOutput]) {
					expect({ run, edge, ...clip(lines, style, limit, width, edge) }).toEqual({
						run,
						edge,
						...joinedWrap(lines, style, limit, width, edge),
					});
				}
			}
		}
	});
});
