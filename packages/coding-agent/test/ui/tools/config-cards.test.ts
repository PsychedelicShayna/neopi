import { expect, test } from "bun:test";
import { createRoot, isUiNode, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { printRows } from "../../../src/ui/print-rows";
import "../../../src/ui/styles/tools";
import type { ToolView } from "../../../src/ui/tools/contract";
import { readPresenter } from "../../../src/ui/tools/read";
import { writePresenter } from "../../../src/ui/tools/write";
import { toolNodeProps } from "../../../src/ui/transcript/tool-block";

const state = { expanded: false, argsComplete: true, executionStarted: false, isPartial: false };

function surfaces(name: string, args: unknown, view: ToolView | undefined, pending: boolean, expanded = false) {
	return createRoot(dispose => {
		try {
			const children = resolveChildren(() => view?.body)();
			const props = toolNodeProps({
				name,
				label: name,
				args,
				view,
				status: pending ? "pending" : "done",
				expanded,
				hasBody: children.length > 0,
			});
			const node = jsx("tool", { ...props, children: [...children] });
			if (!isUiNode(node)) throw new Error("Expected a mounted settings card");
			return {
				classic: Bun.stripANSI(printRows(() => node, 120).join("\n")),
				native: JSON.stringify(describeTree(node, staticEnvironment(currentTheme()))),
			};
		} finally {
			dispose();
		}
	});
}

test("configuration writes never echo a proposed credential, including during streaming and legacy replay", () => {
	const args = { path: "cfg://provider/token/save", content: "sensitive-proposal-123" };
	for (const argsComplete of [false, true]) {
		const call = writePresenter.call!(args, { ...state, argsComplete });
		for (const output of Object.values(surfaces("write", args, call, true))) {
			expect(output).toContain("provider.token");
			expect(output).not.toContain(args.content);
		}
	}
	for (const value of [undefined, "[redacted]"]) {
		const result = writePresenter.result!({ content: [], details: { cfg: { previous: "old", value } } }, state, args);
		for (const output of Object.values(surfaces("write", args, result, false))) {
			expect(output).toContain(value ?? "…");
			expect(output).not.toContain(args.content);
		}
	}
});

test("settings reads retain counts and expand the complete highlighted listing", () => {
	const args = { path: "cfg://core" };
	const text = Array.from({ length: 12 }, (_, i) => `item_${i}: true`).join("\n");
	const result = readPresenter.result!(
		{ content: [{ type: "text", text }], details: { cfg: { path: "core", count: 12, modified: 2 } } },
		state,
		args,
	);
	const collapsed = surfaces("read", args, result, false);
	const expanded = surfaces("read", args, result, false, true);
	expect(collapsed.classic).toContain("item_0");
	expect(collapsed.classic).not.toContain("item_11");
	for (const output of Object.values(expanded)) {
		expect(output).toContain("12 settings");
		expect(output).toContain("2 modified");
		expect(output).toContain("item_11");
	}
});
