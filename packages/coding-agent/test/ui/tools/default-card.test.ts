import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { toolCall, toolCallText, type ToolTextInput } from "../../helpers/tool-text";

function native(input: ToolTextInput): unknown[] {
	return createRoot(dispose => {
		try {
			const call = toolCall(input);
			const env = staticEnvironment(currentTheme());
			return resolveChildren(() => call.view()?.body)().map(node => describeTree(node, env));
		} finally {
			dispose();
		}
	});
}
function generic(text: string, expanded = true): ToolTextInput {
	return { name: "custom", args: { query: "tokyo" }, expanded, result: { content: [{ type: "text", text }] } };
}
function control(blocks: string[], failed = false): ToolTextInput {
	return {
		name: "ctl",
		args: { op: "state" },
		expanded: true,
		result: {
			content: blocks.map(text => ({ type: "text", text })),
			isError: failed,
			details: failed
				? { status: "failed", exitCode: 1, diagnosticsOnly: true }
				: { status: "completed", exitCode: 0 },
		},
	};
}

describe("generic fallback card", () => {
	it("keeps ctl stdout structured alongside diagnostics and status", () => {
		const value = { model: "probe" };
		const input = control([JSON.stringify(value), "diagnostic", "ctl: completed"]);
		expect(native(input)).toMatchObject([
			{ k: "json", p: { value } },
			{ k: "ansi", p: { text: "diagnostic\nctl: completed" } },
		]);
		const output = toolCallText(toolCall(input));
		expect(output).toContain("probe");
		expect(output).not.toContain(JSON.stringify(value));
		expect(output).toContain("diagnostic");
		expect(output).toContain("ctl: completed");
	});
	it("keeps stderr-only ctl failures in diagnostics even when the message looks like JSON", () => {
		const message = '{"error":"no_caller"}';
		const input = control([message, "ctl: failed"], true);
		expect(native(input).at(-1)).toMatchObject({ k: "ansi", p: { text: `${message}\nctl: failed` } });
		expect(
			toolCallText(toolCall(input))
				.trimEnd()
				.split("\n")
				.slice(-2)
				.map(line => line.trim()),
		).toEqual([message, "ctl: failed"]);
	});
	it("expands past 12 lines — Ctrl+O reveals the whole output", () => {
		const rows = Array.from({ length: 40 }, (_, i) => `row-${i}`);
		const call = toolCall(generic(rows.join("\n"), false));
		const folded = toolCallText(call);
		expect(folded).toContain("row-0");
		expect(folded).toContain("row-3");
		expect(folded).not.toContain("row-10");
		call.setExpanded(true);
		const expanded = toolCallText(call);
		expect(
			expanded
				.slice(expanded.indexOf("row-0"))
				.trimEnd()
				.split("\n")
				.map(line => line.trim()),
		).toEqual(rows);
		expect(expanded).not.toMatch(/more lines/);
	});
	it("keeps a >64 KiB result whole in the native view — no pre-slice before the terminal clamp", () => {
		const text = Array.from({ length: 4096 }, (_, i) => `line-${i}-${"x".repeat(20)}`).join("\n");
		expect(text.length).toBeGreaterThan(64 * 1024);
		expect(native(generic(text + "\n", false))).toEqual([{ k: "ansi", p: { text } }]);
	});
	it("routes JSON the tree would cut to the lossless raw text", () => {
		const raw = '{"id": 9223372036854775807}';
		expect(native(generic(raw))).toEqual([{ k: "ansi", p: { text: raw } }]);
		const large = JSON.stringify({ blob: "x".repeat(100 * 1024) });
		expect(native(generic(large))).toEqual([{ k: "ansi", p: { text: large } }]);
		const blob = JSON.stringify({ blob: "x".repeat(3000) });
		expect(toolCallText(toolCall(generic(blob)), 100).replace(/\s/g, "")).toContain(blob);
		expect(toolCallText(toolCall(generic('{"i":"kept","__partialJson":"also kept"}')))).toContain("also kept");
	});
	it("sends JSON whole to a host that draws json, which never cuts it", () => {
		for (const value of [
			{ query: "tokyo", hits: [1, 2, 3] },
			{ blob: "x".repeat(3000) },
			{ i: "kept" },
			Array.from({ length: 300 }, (_, i) => i),
		]) {
			expect(native(generic(JSON.stringify(value)))).toEqual([{ k: "json", p: { value } }]);
		}
	});
	it("expands JSON the tree would cut as every raw row", () => {
		const values = Array.from({ length: 300 }, (_, i) => `value-${i}`);
		const output = toolCallText(toolCall(generic(JSON.stringify(values, null, 2))));
		expect([...(output.match(/"value-\d+"/g) ?? [])]).toEqual(values.map(v => JSON.stringify(v)));
	});
});
