import { describe, expect, it } from "bun:test";
import { getThemeByName } from "../src/theme";
import type { DefaultToolRenderInput } from "../src/tools/default-renderer";
import { describeDefaultToolExecution, formatDefaultToolExecution } from "../src/tools/default-renderer";
import type { RenderResultOptions } from "../src/tools/renderer";
import { toolRenderers } from "../src/tools";

/** A generic (MCP/custom/extension) tool call that fell through to the fallback card. */
function mcpResult(output: string, expanded: boolean, json = false): DefaultToolRenderInput {
	return {
		label: "srv/mcp_tool",
		args: { query: "tokyo" },
		result: { output, isError: false },
		options: { expanded, isPartial: false, json } satisfies RenderResultOptions,
	};
}

describe("generic fallback card", () => {
	it("keeps ctl stdout structured alongside diagnostics and status", async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("theme unavailable");
		const renderer = toolRenderers.ctl!;
		const options = { expanded: true, isPartial: false, json: true };
		const value = { model: "probe" };
		const result = {
			content: [JSON.stringify(value), "diagnostic", "ctl: completed"].map(text => ({ type: "text", text })),
			details: { status: "completed", exitCode: 0 },
		};
		const native = renderer.describeResult?.(result, options, { op: "state" });
		expect(native?.body).toMatchObject([
			{ k: "json", p: { value } },
			{ k: "ansi", p: { text: "diagnostic\nctl: completed" } },
		]);
		const card = renderer.renderResult(result, options, theme, { op: "state" });
		const output = Bun.stripANSI(card?.render(100).join("\n") ?? "");
		expect(output).toContain("probe");
		expect(output).not.toContain(JSON.stringify(value));
		expect(output).toContain("diagnostic");
		expect(output).toContain("ctl: completed");
	});

	it("keeps stderr-only ctl failures in diagnostics even when the message looks like JSON", async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("theme unavailable");
		const renderer = toolRenderers.ctl!;
		const options = { expanded: true, isPartial: false, json: true };
		const message = '{"error":"no_caller"}';
		const result = {
			isError: true,
			content: [message, "ctl: failed"].map(text => ({ type: "text", text })),
			details: { status: "failed", exitCode: 1, diagnosticsOnly: true },
		};
		const body = renderer.describeResult?.(result, options, { op: "state" })?.body;
		expect(body?.at(-1)).toMatchObject({ k: "ansi", p: { text: `${message}\nctl: failed` } });
		const card = renderer.renderResult(result, options, theme, { op: "state" });
		expect(
			card
				?.render(100)
				.slice(-2)
				.map(line => Bun.stripANSI(line).trimEnd()),
		).toEqual([message, "ctl: failed"]);
	});

	it("expands past 12 lines — Ctrl+O reveals the whole output", async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("theme unavailable");
		// 40 numbered rows: well past both the 12-row expanded cap and the 4-row collapsed window.
		const rows = Array.from({ length: 40 }, (_, i) => `row-${i}`);

		const collapsed = Bun.stripANSI(formatDefaultToolExecution(mcpResult(rows.join("\n"), false), 80, theme));
		expect(collapsed).toContain("row-0");
		expect(collapsed).toContain("row-3");
		expect(collapsed).not.toContain("row-10");

		const expanded = Bun.stripANSI(formatDefaultToolExecution(mcpResult(rows.join("\n"), true), 80, theme));
		// One exact ordered assertion: every row on its own line, no missing, extra, or reordered rows.
		expect(
			expanded
				.split("\n")
				.slice(5)
				.map(row => row.trimEnd()),
		).toEqual(rows);
		expect(expanded).toContain("row-39");
		expect(expanded).not.toMatch(/more lines/);
	});

	it("keeps a >64 KiB result whole in the native view — no pre-slice before the terminal clamp", () => {
		// 100 KiB of newline-joined text: past the old 64 KiB construction-time cut.
		const rows = Array.from({ length: 4096 }, (_, i) => `line-${i}-${"x".repeat(20)}`);
		const output = `${rows.join("\n")}\n`;
		expect(output.length).toBeGreaterThan(64 * 1024);

		const view = describeDefaultToolExecution(mcpResult(output, false));
		const body = view.body ?? [];
		expect(body).toHaveLength(1);
		const child = body[0];
		expect(child !== undefined && "k" in child && child.k).toBe("ansi");
		const props = child && "k" in child ? child.p : undefined;
		const text = props && "text" in props ? props.text : undefined;
		expect(typeof text).toBe("string");
		// Every byte survives construction; the terminal's disclosure clamp is the only bound.
		expect(text).toBe(output.trimEnd());
		expect(text?.length).toBeGreaterThan(64 * 1024);
		expect(text?.endsWith(`line-4095-${"x".repeat(20)}`)).toBe(true);
	});

	it("routes JSON the tree would cut to the lossless raw text", () => {
		// describeJsonTree clips every string scalar at 2,000 chars and the whole tree
		// at 200 rows, so a payload past either cap could never expand to as much as
		// the raw view shows, whatever its serialized size.
		const kindOf = (output: string) => {
			const child = (describeDefaultToolExecution(mcpResult(output, true)).body ?? [])[0];
			return child !== undefined && "k" in child ? child.k : undefined;
		};
		expect(kindOf(JSON.stringify({ query: "tokyo", hits: [1, 2, 3] }))).toBe("tree");
		expect(kindOf(JSON.stringify({ blob: "x".repeat(3000) }))).toBe("ansi");
		expect(kindOf(JSON.stringify(Array.from({ length: 300 }, (_, i) => i)))).toBe("ansi");
		// A 64-bit id would round when parsed into a double.
		expect(kindOf('{"id": 9223372036854775807}')).toBe("ansi");
		// `i` is result data here, not call metadata the argument tree hides.
		const withI = (describeDefaultToolExecution(mcpResult('{"i": "kept"}', true)).body ?? [])[0];
		expect(JSON.stringify(withI)).toContain("kept");

		const large = JSON.stringify({ blob: "x".repeat(100 * 1024) });
		const largeChild = (describeDefaultToolExecution(mcpResult(large, true)).body ?? [])[0];
		const props = largeChild && "k" in largeChild ? largeChild.p : undefined;
		expect(props && "text" in props ? props.text : undefined).toBe(large);
	});

	it("sends JSON whole to a host that draws json, which never cuts it", () => {
		const firstChild = (output: string) =>
			(describeDefaultToolExecution(mcpResult(output, true, true)).body ?? [])[0];
		for (const value of [{ query: "tokyo", hits: [1, 2, 3] }, { blob: "x".repeat(3000) }, { i: "kept" }]) {
			expect(firstChild(JSON.stringify(value))).toMatchObject({ k: "json", p: { value } });
		}
		const items = Array.from({ length: 300 }, (_, i) => i);
		const long = firstChild(JSON.stringify(items));
		expect(long && "k" in long ? long.p : undefined).toEqual({ value: items });
		// Still raw: a 64-bit id would round when parsed into a double.
		expect(firstChild('{"id": 9223372036854775807}')).toMatchObject({ k: "ansi" });
	});

	it("expands JSON the tree would cut as every raw row", async () => {
		const theme = await getThemeByName("dark");
		if (!theme) throw new Error("theme unavailable");
		const values = Array.from({ length: 300 }, (_, i) => `value-${i}`);
		const expanded = Bun.stripANSI(
			formatDefaultToolExecution(mcpResult(JSON.stringify(values, null, 2), true), 80, theme),
		);
		expect(expanded).toContain('"value-299"');
	});
});
