import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { ExtensionListModel } from "../../../../src/ui/overlays/panels/extension-list-model";
import { listRows } from "../../../../src/ui/styles/panels/extensions";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { key } from "../../composer/harness";
const theme = loadThemeSync("dark");
function press(list: ExtensionListModel, raw: string) {
	const event = key(raw);
	list.key(event.id, event.text);
}
function skill(name: string, state: Extension["state"] = "active"): Extension {
	return {
		id: `skill:${name}`,
		kind: "skill",
		name,
		displayName: name,
		path: `/tmp/skill-${name}`,
		source: { provider: "native", providerName: "Native", level: "native" },
		state,
		raw: {},
	};
}

/**
 * ALL view layout (no master switch): the list renders a search banner, a blank
 * separator, one kind header ("Skills"), then one row per extension. Rendered
 * line indices therefore are: 0 search, 1 blank, 2 header, 3 alpha, 4 beta,
 * 5 gamma. `hitTest` maps those lines to absolute list-item indices.
 */
function buildList(onToggle: (id: string, enabled: boolean) => void, onSelect: (ext: Extension | null) => void) {
	const list = new ExtensionListModel([skill("alpha"), skill("beta"), skill("gamma")], {
		masterSwitchProvider: null,
		onSelectionChange: onSelect,
		onToggle,
	});
	list.setFocused(true);
	expect(Bun.stripANSI(listRows(list, 40, theme)[3]!)).toContain("alpha");
	return list;
}

describe("ExtensionList mouse routing", () => {
	test("hitTest skips the search banner and blank row, mapping item rows by offset", () => {
		const list = buildList(
			() => {},
			() => {},
		);
		expect(list.hitTest(0)).toBeNull(); // search banner
		expect(list.hitTest(1)).toBeNull(); // blank separator
		expect(list.hitTest(2)).toBe(0); // kind header
		expect(list.hitTest(3)).toBe(1); // alpha
		expect(list.hitTest(5)).toBe(3); // gamma
		expect(list.hitTest(6)).toBeNull(); // past the last rendered row
	});

	test("clicking a row selects its extension; clicking the selected row toggles it", () => {
		const toggles: Array<{ id: string; enabled: boolean }> = [];
		let selected: Extension | null = null;
		const list = buildList(
			(id, enabled) => toggles.push({ id, enabled }),
			ext => {
				selected = ext;
			},
		);

		// First click on alpha's row (line 3) selects it — no toggle yet.
		list.handleClick(3);
		expect(list.selectedExtension()?.id).toBe("skill:alpha");
		expect(selected).not.toBeNull();
		expect(toggles).toHaveLength(0);

		// Clicking the already-selected row activates it; an active skill toggles off.
		list.handleClick(3);
		expect(toggles).toEqual([{ id: "skill:alpha", enabled: false }]);
	});

	test("clicking the search banner or a padding row is a no-op", () => {
		const toggles: string[] = [];
		const list = buildList(
			id => toggles.push(id),
			() => {},
		);
		list.handleClick(0); // search banner
		list.handleClick(9); // below the last row
		expect(list.selectedExtension()).toBeNull(); // selection still on the header
		expect(toggles).toHaveLength(0);
	});

	test("wheel notches move the selection like j/k", () => {
		const seen: Array<string | null> = [];
		const list = buildList(
			() => {},
			ext => seen.push(ext?.id ?? null),
		);
		list.handleClick(3); // select alpha (index 1)
		list.handleWheel(1); // down -> beta
		expect(list.selectedExtension()?.id).toBe("skill:beta");
		list.handleWheel(-1); // up -> alpha
		expect(list.selectedExtension()?.id).toBe("skill:alpha");
		expect(seen).toEqual(["skill:alpha", "skill:beta", "skill:alpha"]);
	});

	test("clicking a filtered row cancels the draft without selecting a different row", () => {
		const toggles: string[] = [];
		const list = buildList(
			id => toggles.push(id),
			() => {},
		);
		for (const char of "/beta") press(list, char);
		listRows(list, 40, theme);
		list.handleClick(2);
		expect(list.navigationSnapshot().search).toMatchObject({ value: "", query: "", focused: false });
		expect(list.pickerView().items.map(item => item.label)).toEqual(["alpha", "beta", "gamma"]);
		expect(list.selectedExtension()?.name).toBe("beta");
		expect(toggles).toEqual(["skill:beta"]);
	});
});

describe("ExtensionList menu navigation", () => {
	test("uses clamped shared motions and scrolls the viewport independently", () => {
		const extensions = Array.from({ length: 20 }, (_, index) => skill(`skill-${String(index).padStart(2, "0")}`));
		const toggles: string[] = [];
		const list = new ExtensionListModel(extensions, { onToggle: id => toggles.push(id) }, 5);
		list.setFocused(true);
		listRows(list, 50, theme);
		press(list, "j");
		expect(list.selectedExtension()?.id).toBe(extensions[0]!.id);
		expect(list.query).toBe("");
		const selected = list.navigationSnapshot().selected;
		press(list, "\x05");
		listRows(list, 50, theme);
		expect(list.navigationSnapshot().offset).toBe(1);
		expect(list.navigationSnapshot().selected).toBe(selected);
		press(list, "\x19");
		expect(list.navigationSnapshot().offset).toBe(0);
		press(list, "\x04");
		expect(list.selectedExtension()?.id).toBe(extensions[2]!.id);
		press(list, "\x15");
		expect(list.selectedExtension()?.id).toBe(extensions[0]!.id);
		press(list, "\x1b[6~");
		expect(list.selectedExtension()?.id).toBe(extensions[5]!.id);
		press(list, "\x1b[5~");
		expect(list.selectedExtension()?.id).toBe(extensions[0]!.id);
		press(list, "G");
		expect(list.selectedExtension()?.id).toBe(extensions[19]!.id);
		press(list, "j");
		expect(list.selectedExtension()?.id).toBe(extensions[19]!.id);
		press(list, "g");
		press(list, "g");
		expect(list.selectedExtension()).toBeNull();
		press(list, "k");
		expect(list.selectedExtension()).toBeNull();
		press(list, "j");
		press(list, " ");
		expect(toggles).toEqual([extensions[0]!.id]);
	});

	test("keeps focused filtering literal and restores query caret, stable selection and viewport", () => {
		const name = "j/k hg G / l";
		const list = new ExtensionListModel([skill(name), skill("other")], {}, 5);
		listRows(list, 50, theme);
		press(list, "/");
		for (const char of name) press(list, char);
		press(list, "\x1b[D");
		expect(list.query).toBe(name);
		expect(list.search.cursor).toBe(name.length - 1);
		press(list, "\n");
		expect(list.editingSearch).toBe(false);
		expect(list.query).toBe(name);
		const saved = list.navigationSnapshot();
		list.clearSearch();
		press(list, "G");
		list.restoreNavigation(saved);
		expect(list.navigationSnapshot()).toEqual(saved);
		expect(list.selectedExtension()?.id).toBe(`skill:${name}`);
		list.field.focus();
		press(list, "\x01");
		press(list, "X");
		expect(list.query).toBe(`X${name}`);
	});
});

describe("ExtensionList list hints", () => {
	test("collapses newlines in rule triggers to one physical row", () => {
		const list = new ExtensionListModel(
			[
				{
					id: "rule:dirty",
					kind: "rule",
					name: "dirty",
					displayName: "dirty",
					path: "/tmp/dirty.md",
					trigger: "src/**/*.ts\nextra",
					source: { provider: "native", providerName: "Native", level: "native" },
					state: "active",
					raw: {},
				},
			],
			{ masterSwitchProvider: null },
		);
		list.setFocused(true);
		const lines = listRows(list, 80, theme);
		expect(lines.some(line => line.includes("\n"))).toBe(false);
		expect(lines.join("\n").split("\n")).toHaveLength(lines.length);
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
