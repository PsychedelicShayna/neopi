import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { ToolCall, ToolBlock } from "../src/ui/transcript/tool-block";
import { evalPresenter } from "../src/ui/tools/eval";
import type { EvalToolDetails } from "../src/tools/details/eval";
import "../src/ui/styles/tools";
const disposers: (() => void)[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
});
const lines = Array.from({ length: 30 }, (_, i) => `value_${i} = ${i}`);
const code = lines.join("\n");
const output = lines.map((_, i) => `output_${i}`).join("\n");
const statusEvents = lines.map((_, i) => ({ op: "log", message: `event_${i}` }));
function mount(args: unknown = { language: "py", code }) {
	return createRoot(dispose => {
		disposers.push(dispose);
		const call = new ToolCall({ id: "cell", name: "eval", args, presenter: evalPresenter });
		const viewportRows = signal(26);
		const env = { ...corpusEnvironment("dark"), viewportRows };
		const node = ToolBlock({ call });
		if (!isUiNode(node)) throw Error("missing eval block");
		const render = () => Bun.stripANSI(paintNode(env, node, 120).rows.join("\n"));
		function finish(phase: "cells" | "output" = "cells", previewLines = 30) {
			const details: EvalToolDetails = {
				language: "python",
				languages: ["python"],
				...(phase === "cells"
					? { cells: [{ index: 0, code, language: "python", output, status: "complete", statusEvents }] }
					: { statusEvents }),
			};
			call.setRenderContext({ previewLines });
			call.setExecutionStarted();
			call.updateResult({ content: [{ type: "text", text: output }], details }, false);
		}
		return { call, render, finish, viewportRows };
	});
}
describe("eval renderer: viewport tail window for cell code", () => {
	function tail(rendered: string, count: number) {
		expect(rendered).toContain(lines.at(-1)!);
		expect(rendered).toContain("earlier line");
		expect(rendered).not.toContain(lines[0]!);
		expect<string[]>(rendered.match(/value_\d+ = \d+/g) ?? []).toEqual(lines.slice(-count));
	}
	it("caps collapsed result code to the tail window with an earlier-lines marker", () => {
		const h = mount();
		h.finish();
		tail(h.render(), 6);
	});
	it("shows the full source when expanded", () => {
		const h = mount();
		h.finish();
		h.call.setExpanded(true);
		const rendered = h.render();
		expect(rendered).toContain(lines[0]!);
		expect(rendered).toContain(lines.at(-1)!);
		expect(rendered).not.toContain("earlier line");
		expect<string[]>(rendered.match(/value_\d+ = \d+/g) ?? []).toEqual(lines);
	});
	it("bounds the pending preview to the same live tail window", () => {
		const h = mount();
		tail(h.render(), 6);
		h.viewportRows.set(45);
		tail(h.render(), 25);
		h.finish();
		tail(h.render(), 25);
		h.viewportRows.set(26);
		tail(h.render(), 6);
	});
	it("renders every cell of a streamed call while a later cell's code has not arrived", () => {
		const h = mount({
			cells: [
				{ language: "js", title: "first cell", code: "const ready = 1;" },
				{ language: "js", title: "second cell" },
			],
		});
		expect(h.render()).toContain("const ready = 1;");
		expect(h.render()).toContain("second cell");
	});
	for (const phase of ["cells", "output"] as const)
		it(`resizes ${phase} preview and expanded status without changing width`, () => {
			const h = mount();
			h.finish(phase);
			for (const [height, n] of [
				[26, 6],
				[45, 25],
				[26, 6],
			] as const) {
				h.viewportRows.set(height);
				const body = h.render();
				expect<string[]>(body.match(/output_\d+/g) ?? []).toEqual(output.split("\n").slice(-n));
				expect<string[]>(body.match(/event_\d+/g) ?? []).toEqual(["event_27", "event_28", "event_29"]);
			}
			h.call.setExpanded(true);
			for (const [height, n] of [
				[26, 10],
				[45, 25],
				[26, 10],
			] as const) {
				h.viewportRows.set(height);
				const body = h.render();
				expect<string[]>(body.match(/output_\d+/g) ?? []).toEqual(output.split("\n"));
				expect<string[]>(body.match(/event_\d+/g) ?? []).toEqual(statusEvents.slice(-n).map(e => e.message));
			}
		});
	it("honors a smaller configured output budget without shrinking the source window", () => {
		const h = mount();
		h.finish("cells", 2);
		tail(h.render(), 6);
		expect(h.render().match(/output_\d+/g)).toEqual(["output_28", "output_29"]);
	});
});
