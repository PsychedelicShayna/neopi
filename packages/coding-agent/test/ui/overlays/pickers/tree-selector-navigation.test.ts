import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import type { TreeSelectorNode, TreeSelectorProps } from "../../../../src/ui/overlays/pickers/tree-selector";
import { mountTreeSelector } from "../../../helpers/tree-selector";
import { findKind } from "../../../helpers/overlay-terminal";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";

function node(id: string, parentId: string | null = null, children: TreeSelectorNode[] = []): TreeSelectorNode {
	return {
		entry: {
			type: "message",
			id,
			parentId,
			timestamp: "2026-09-28T09:05:00",
			message: { role: "user", content: `Row ${id}`, timestamp: 1 },
		},
		children,
	};
}
const flat = () => Array.from({ length: 40 }, (_, i) => node(`row-${i}`));

type Navigation = NonNullable<TreeSelectorProps["navigation"]>;
function open(props: Partial<TreeSelectorProps> = {}) {
	let saved: Navigation | undefined;
	const term = mountTreeSelector(
		{
			roots: flat(),
			currentLeafId: "row-0",
			vim: true,
			onLeave: state => {
				saved = state;
			},
			...props,
		},
		{ rows: 24, columns: 100 },
	);
	return {
		term,
		picker: () => findKind(term.surface.layer()[0]!, "picker")!.props() as TspPickerProps,
		close() {
			term.dispose();
			return saved!;
		},
	};
}

it("pages and clamps independently from one-line scrolling and restores an offscreen selection", () => {
	const v = open();
	v.term.type("G");
	expect(v.picker().selected).toBe("row-39");
	v.term.press("ctrl+d");
	expect(v.picker().selected).toBe("row-39");
	v.term.type("gg");
	v.term.press("ctrl+e");
	expect(v.term.screen().join("\n")).not.toContain("Row row-0");
	const navigation = v.close();
	expect(navigation).toMatchObject({ selected: "row-0", topId: "row-1" });
	const restored = open({ navigation });
	expect(restored.close()).toEqual(navigation);
	const next = open({ navigation });
	next.term.press("ctrl+d");
	expect(next.close().selected).toBe("row-6");
});

it("keeps collapsed nodes and selection by id when the tree grows", () => {
	const roots = [node("root", null, [node("child", "root", [node("leaf", "child")])])];
	const onSelect = vi.fn();
	const v = open({ roots, currentLeafId: "leaf", onSelect });
	v.term.type("h");
	expect(v.picker().selected).toBe("child");
	v.term.type("h");
	expect(v.term.screen().join("\n")).not.toContain("Row leaf");
	v.term.type("l");
	expect(v.term.screen().join("\n")).toContain("Row leaf");
	v.term.type(" ");
	const navigation = v.close();
	expect(navigation.collapsed).toEqual(["child"]);
	expect(onSelect).not.toHaveBeenCalled();
	const restored = open({ roots: [node("new"), ...roots], currentLeafId: "new", navigation });
	expect(restored.picker().selected).toBe("child");
	expect(restored.term.screen().join("\n")).not.toContain("Row leaf");
	restored.term.type("h");
	expect(restored.close().selected).toBe("root");
});

it("keeps focused search literal and moves filters off Ctrl-O onto contexts", () => {
	const v = open();
	v.term.press("ctrl+o");
	expect(v.picker().tab).toBe("default");
	v.term.type("/jkgG/ ");
	v.term.press("home");
	expect(v.picker()).toMatchObject({ query: "jkgG/ ", cursor: 0 });
	v.term.press("escape");
	expect(v.picker().query).toBe("jkgG/ ");
	v.term.press("escape");
	expect(v.picker().query).toBe("");
	v.term.press("tab");
	expect(v.picker().tab).toBe("no-tools");
	v.term.press("ctrl+p");
	expect(v.picker().tab).toBe("default");
	v.term.press("alt+a");
	expect(v.close().filter).toBe("all");
});

it("records label visits and restores drafts and carets only on the same entry", () => {
	const onLabelChange = vi.fn();
	const visits: string[] = [];
	const v = open({ onLabelChange, onVisit: (_, page) => visits.push(page) });
	v.term.type("edraft j/k");
	v.term.press("left");
	v.term.press("escape");
	v.term.type("e");
	expect(visits).toEqual(["label:row-0", "", "label:row-0"]);
	const navigation = v.close();
	expect(navigation.label).toEqual({ entryId: "row-0", line: { text: "draft j/k", cursor: 8 } });
	const missing = open({ navigation, roots: [node("other")], currentLeafId: "other", onLabelChange });
	expect(missing.close().label).toBeNull();
	const restored = open({ navigation, onLabelChange });
	expect(onLabelChange).not.toHaveBeenCalled();
	restored.term.type("X");
	restored.term.press("enter");
	expect(onLabelChange).toHaveBeenCalledWith("row-0", "draft j/Xk");
	expect(restored.close().label).toBeNull();
});

it("leaves an empty tree without a deferred close", () => {
	vi.useFakeTimers();
	try {
		const onCancel = vi.fn();
		const v = open({ roots: [], currentLeafId: null, onCancel });
		v.close();
		vi.runAllTimers();
		expect(onCancel).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
