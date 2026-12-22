import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { SelectList, type SelectListTheme } from "@oh-my-pi/pi-tui/components/select-list";
import { MenuKeyReader } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@oh-my-pi/pi-tui/keybindings";
import type { SgrMouseEvent } from "@oh-my-pi/pi-tui/mouse";
import { getHangulCompatibilityJamoWidth, setHangulCompatibilityJamoWidth, visibleWidth } from "@oh-my-pi/pi-tui/utils";
import { SelectListSheet } from "@oh-my-pi/pi-tui/native/picker";

const nativeContext = {
	cols: 100,
	dark: true,
	reduceMotion: false,
	supports: () => true,
	feature: () => true,
};

const testTheme = {
	selectedPrefix: (text: string) => text,
	selectedText: (text: string) => text,
	description: (text: string) => text,
	scrollInfo: (text: string) => text,
	noMatch: (text: string) => text,
	symbols: {
		cursor: "→",
		inputCursor: "|",
		hrChar: "─",
		quoteBorder: "│",
		boxRound: { topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯", horizontal: "─", vertical: "│" },
		boxSharp: {
			topLeft: "┌",
			topRight: "┐",
			bottomLeft: "└",
			bottomRight: "┘",
			horizontal: "─",
			vertical: "│",
			teeDown: "┬",
			teeUp: "┴",
			teeLeft: "┤",
			teeRight: "├",
			cross: "┼",
		},
		table: {
			topLeft: "┌",
			topRight: "┐",
			bottomLeft: "└",
			bottomRight: "┘",
			horizontal: "─",
			vertical: "│",
			teeDown: "┬",
			teeUp: "┴",
			teeLeft: "┤",
			teeRight: "├",
			cross: "┼",
		},
		spinnerFrames: ["|"],
	},
};

const visibleIndexOf = (line: string, text: string): number => {
	const index = line.indexOf(text);
	expect(index).not.toBe(-1);
	return visibleWidth(line.slice(0, index));
};

describe("SelectList", () => {
	beforeEach(() => {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
	});

	afterEach(() => {
		setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS));
	});

	it("shows the selected row after a controlled list reuses its array", () => {
		const items = [{ value: "a", label: "Alpha" }];
		const list = new SelectList(items, 8, testTheme);
		list.render(60);
		items.push({ value: "b", label: "Bravo" });
		list.setItems(items);
		list.setSelectedValue("b");
		expect(list.render(60).join("\n")).toContain("Bravo");
		expect(list.getSelectedItem()?.value).toBe("b");
	});

	it("remeasures primary and icon columns when the terminal's glyph widths change", () => {
		const previous = getHangulCompatibilityJamoWidth();
		try {
			setHangulCompatibilityJamoWidth(1);
			const list = new SelectList(
				[
					{ value: "a", label: "\u3131\u314f", icon: "\u3131", description: "first" },
					{ value: "b", label: "B", description: "second" },
				],
				4,
				testTheme,
				{ minPrimaryColumnWidth: 1, maxPrimaryColumnWidth: 20 },
			);
			const narrow = visibleIndexOf(list.render(80)[1]!, "second");
			setHangulCompatibilityJamoWidth(2);
			const wide = list.render(80);
			expect(visibleIndexOf(wide[0]!, "first")).toBe(narrow + 3);
			expect(visibleIndexOf(wide[1]!, "second")).toBe(narrow + 3);
		} finally {
			setHangulCompatibilityJamoWidth(previous);
		}
	});

	it("reveals the selected row when only description wrapping changes with the width profile", () => {
		const previous = getHangulCompatibilityJamoWidth();
		try {
			setHangulCompatibilityJamoWidth(1);
			const list = new SelectList(
				[
					{ value: "a", label: "First", description: "\u3131 ".repeat(10) },
					{ value: "b", label: "Second" },
				],
				2,
				testTheme,
				{ wrapDescription: true },
			);
			expect(list.render(60).join("\n")).not.toContain("█");
			setHangulCompatibilityJamoWidth(2);
			list.setSelectedValue("b");
			const rendered = list.render(60).join("\n");
			expect(rendered).toContain("Second");
			expect(rendered).toContain("█");
		} finally {
			setHangulCompatibilityJamoWidth(previous);
		}
	});

	it("localizes search feedback without changing selectable values", () => {
		const previousLocale = getLocale();
		try {
			setLocale("es");
			const list = new SelectList([{ value: "original-id", label: "Original" }], 3, testTheme, { search: "always" });
			list.handleInput("/");
			list.handleInput("sin coincidencias");
			const output = list.render(100).join("\n");
			expect(output).toContain("Buscar:");
			expect(output).toContain("No hay elementos coincidentes");
			list.handleInput("\x1b");
			list.handleInput("\x1b");
			expect(list.getSelectedItem()?.value).toBe("original-id");
		} finally {
			setLocale(previousLocale);
		}
	});

	it("reports the source lifecycle, not a stale result or a synthetic selectable row", () => {
		const list = new SelectList([], 5, testTheme, {
			search: "always",
			emptyText: "Nothing saved yet. Use New to add an item.",
		});
		const sheet = new SelectListSheet(list, { title: "Records", confirm: "Remove" }, { docked: false });
		const removed: string[] = [];
		list.onSelect = item => removed.push(item.value);
		const cases = [
			{ kind: "empty", text: "Nothing saved yet. Use New to add an item." },
			{ kind: "loading", text: "Loading records…" },
			{ kind: "error", text: "Error: cannot read the records" },
			{ kind: "unavailable", text: "Unavailable: enable storage first" },
			{ kind: "noMatches", text: "No matching items. Press Esc to clear the search." },
		] as const;
		for (const { kind, text } of cases) {
			if (kind === "loading") {
				list.setItems([{ value: "saved-record", label: "Saved record" }]);
				list.setSourceState({ kind, message: text });
			} else if (kind === "error") list.setSourceState({ kind, reason: "cannot read the records" });
			else if (kind === "unavailable") list.setSourceState({ kind, reason: "enable storage first" });
			else if (kind === "noMatches") {
				list.setSourceState(undefined);
				list.setFilter("zzzzz");
			}
			expect(list.render(100).join("\n")).toContain(text);
			expect(list.describe(nativeContext).c?.[0]).toMatchObject({
				k: "list",
				p: { empty: text, selected: null },
			});
			expect(sheet.describe()).toMatchObject({
				k: "picker",
				p: {
					...(kind === "error" || kind === "loading" ? { state: kind, message: text } : { empty: text }),
					items: [],
					actions: [{ id: "close" }],
				},
			});
			sheet.handle({ type: "action", key: "", act: "confirm", mods: [] });
			list.clickItem(0);
			list.handleInput("\r");
		}
		expect(removed).toEqual([]);
		sheet.handle({ type: "action", key: "", act: "close", mods: [] });
		sheet.handle({ type: "action", key: "", act: "confirm", mods: [] });
		expect(removed).toEqual(["saved-record"]);
	});

	it("does not let a malformed draft activate the previous result in any renderer", () => {
		const selected: string[] = [];
		const list = new SelectList([{ value: "record", label: "Record" }], 5, testTheme, { search: "always" });
		const sheet = new SelectListSheet(list, { title: "Records" }, { docked: false });
		list.onSelect = item => selected.push(item.value);
		list.handleInput("/");
		list.handleInput("re:[");
		expect(list.render(120).join("\n")).toContain("Invalid regex:");
		expect(list.describe(nativeContext).c?.[0]).toMatchObject({ p: { selected: null } });
		expect(sheet.describe()).toMatchObject({ p: { state: "error", items: [], actions: [{ id: "close" }] } });
		list.handleInput("\r");
		list.handleNativeEvent({ type: "activate", key: "list", item: "record" });
		sheet.handle({ type: "activate", key: "", item: "record" });
		sheet.handle({ type: "action", key: "", act: "confirm", mods: [] });
		expect(selected).toEqual([]);
		sheet.handle({ type: "action", key: "", act: "close", mods: [] });
		list.handleInput("\r");
		expect(selected).toEqual(["record"]);
	});

	it("does not offer a destructive action for a disabled row", () => {
		const list = new SelectList([{ value: "builtin", label: "Built-in", disabled: true }], 5, testTheme);
		const sheet = new SelectListSheet(list, { title: "Records", confirm: "Remove" }, { docked: false });
		expect(sheet.describe()).toMatchObject({
			p: { items: [{ id: "builtin", disabled: true }], actions: [{ id: "close" }] },
		});
	});

	it("lets a parent own gg prefixes while applying decoded list actions", () => {
		const list = new SelectList(
			["a", "b", "c"].map(value => ({ value, label: value })),
			3,
			testTheme,
		);
		const parent = new MenuKeyReader();
		const send = (data: string) => {
			const action = parent.read(data);
			if (action && action !== "pending" && action.kind !== "horizontal") list.handleNavigation(action);
		};
		send("G");
		send("g");
		send("h"); // Consumed by the parent; cancels only its own pending prefix.
		send("g");
		expect(list.getSelectedItem()?.value).toBe("c");
		send("g");
		expect(list.getSelectedItem()?.value).toBe("a");

		list.handleNavigation({ kind: "boundary", edge: "last" });
		list.handleInput("g");
		list.handleNavigation({ kind: "move", delta: -1 });
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("b");
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("a");
	});

	it("disables Space activation without retaining a pending navigation prefix", () => {
		const selected: string[] = [];
		const list = new SelectList(
			["a", "b"].map(value => ({ value, label: value })),
			2,
			testTheme,
			{
				search: "always",
				activateOnSpace: false,
			},
		);
		list.onSelect = item => selected.push(item.value);
		list.handleInput("G");
		list.handleInput("g");
		list.handleNavigation({ kind: "toggle" });
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("b");
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("a");
		expect(selected).toEqual([]);
		list.handleNavigation({ kind: "confirm" });
		expect(selected).toEqual(["a"]);
		list.handleInput("/");
		list.handleInput(" ");
		expect(list.navigationState().filterDraft).toBe(" ");
		expect(list.navigationState().filter).toBe("");
		expect(selected).toEqual(["a"]);
	});

	it("re-sanitizes a reused item object whose label changed", () => {
		const item = { value: "test", label: "before", description: "desc" };
		const list = new SelectList([item], 5, testTheme);
		expect(list.render(80)[0]).toContain("before");
		item.label = "after";
		list.setItems([item]);
		expect(list.render(80)[0]).toContain("after");
	});

	it("normalizes multiline descriptions to single line", () => {
		const items = [
			{
				value: "test",
				label: "test",
				description: "Line one\nLine two\nLine three",
			},
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(80);

		expect(rendered.length).toBeGreaterThanOrEqual(1);
		expect(rendered[0]).not.toContain("\n");
		expect(rendered[0]).toContain("Line one Line two Line three");
	});

	it("falls back to an ASCII cursor when a legacy theme omits symbols", () => {
		const legacyTheme: SelectListTheme = { ...testTheme };
		Reflect.deleteProperty(legacyTheme, "symbols");
		const list = new SelectList([{ value: "run", label: "run" }], 1, legacyTheme);

		expect(list.render(40)).toEqual(["> run"]);
	});

	it("caps wrapped descriptions at maxDescriptionRows with a trailing ellipsis", () => {
		const longDescription = Array.from({ length: 12 }, (_, i) => `chunk${i} filler words`).join(" ");
		const items = [
			{ value: "long", label: "long", description: longDescription },
			{ value: "short", label: "short", description: "fits" },
		];

		const list = new SelectList(items, 10, testTheme, {
			wrapDescription: true,
			maxDescriptionRows: 2,
			maxPrimaryColumnWidth: 12,
		});
		const rendered = list.render(60);

		// One capped item (2 rows) + one single-row item.
		expect(rendered.length).toBe(3);
		expect(rendered[1]).toContain("…");
	});

	it("reserves one icon column so labels and descriptions align across icon and iconless rows", () => {
		const items = [
			{ value: "changelog", label: "changelog", icon: "★", description: "Show changelog entries" },
			{ value: "hotkeys", label: "hotkeys", description: "Show all keyboard shortcuts" },
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(80);

		expect(rendered[0]).toContain("★ changelog");
		expect(rendered[1]).not.toContain("★");
		expect(visibleIndexOf(rendered[0]!, "changelog")).toBe(visibleIndexOf(rendered[1]!, "hotkeys"));
		expect(visibleIndexOf(rendered[0]!, "Show changelog")).toBe(visibleIndexOf(rendered[1]!, "Show all"));
	});

	it("styles icons on unselected rows only, leaving the selected row to selectedText", () => {
		const themeWithIcon: SelectListTheme = { ...testTheme, icon: (text: string) => `«${text}»` };
		const items = [
			{ value: "first", label: "first", icon: "★" },
			{ value: "second", label: "second", icon: "☂" },
		];

		const list = new SelectList(items, 5, themeWithIcon);
		const rendered = list.render(80);

		expect(rendered[0]).toContain("★");
		expect(rendered[0]).not.toContain("«");
		expect(rendered[1]).toContain("«☂");
	});

	it("keeps descriptions aligned when the primary text is truncated", () => {
		const items = [
			{ value: "short", label: "short", description: "short description" },
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "long description",
			},
		];

		const list = new SelectList(items, 5, testTheme);
		const rendered = list.render(80);

		expect(visibleIndexOf(rendered[0], "short description")).toBe(visibleIndexOf(rendered[1], "long description"));
	});

	it("uses the configured minimum primary column width", () => {
		const items = [
			{ value: "a", label: "a", description: "first" },
			{ value: "bb", label: "bb", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		expect(rendered[0].indexOf("first")).toBe(14);
		expect(rendered[1].indexOf("second")).toBe(14);
	});

	it("uses the configured maximum primary column width", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 20,
		});
		const rendered = list.render(80);

		expect(visibleIndexOf(rendered[0], "first")).toBe(22);
		expect(visibleIndexOf(rendered[1], "second")).toBe(22);
	});

	it("allows overriding primary truncation while preserving description alignment", () => {
		const items = [
			{
				value: "very-long-command-name-that-needs-truncation",
				label: "very-long-command-name-that-needs-truncation",
				description: "first",
			},
			{ value: "short", label: "short", description: "second" },
		];

		const list = new SelectList(items, 5, testTheme, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: 12,
			truncatePrimary: ({ text, maxWidth }) => {
				if (text.length <= maxWidth) {
					return text;
				}

				return `${text.slice(0, Math.max(0, maxWidth - 1))}…`;
			},
		});
		const rendered = list.render(80);

		expect(rendered[0]).toContain("…");
		expect(visibleIndexOf(rendered[0], "first")).toBe(visibleIndexOf(rendered[1], "second"));
	});

	it("confirms the selected item when Enter arrives as LF", () => {
		const items = [{ value: "run", label: "run" }];
		const list = new SelectList(items, 5, testTheme);
		let selectedValue: string | undefined;
		list.onSelect = item => {
			selectedValue = item.value;
		};

		list.handleInput("\n");

		expect(selectedValue).toBe("run");
	});

	it("focuses the filter only through /, types hjkl and / literally there, and Esc returns to the list", () => {
		const items = [
			{ value: "ollama", label: "Ollama" },
			{ value: "kagi", label: "Kagi" },
			{ value: "opencode-go", label: "OpenCode Go" },
			{ value: "tavily", label: "Tavily" },
		];
		const list = new SelectList(items, 3, testTheme);

		let cancelled = 0;
		list.onCancel = () => cancelled++;
		list.handleInput("j");
		expect(list.getSelectedItem()?.value).toBe("kagi");
		list.handleInput("k");
		expect(list.getSelectedItem()?.value).toBe("ollama");
		// `i` is not a mode switch: outside the filter it is an unbound key.
		list.handleInput("i");
		expect(list.debugState().filterText).toBe("");
		list.handleInput("/");
		for (const key of "og/hjkl") list.handleInput(key);
		expect(list.navigationState().filterDraft).toBe("og/hjkl");
		expect(list.debugState().filterText).toBe("og/hjkl");
		list.handleInput("\x1b");
		expect(list.filterFocused).toBe(true);
		list.handleInput("\x1b");
		expect(cancelled).toBe(0);
		expect(list.debugState()).toMatchObject({ filterText: "", filterFocused: false });
		list.handleInput("\x1b");
		expect(cancelled).toBe(1);
		list.setFilter("");
		list.handleInput("/");
		list.handleInput("o");
		list.handleInput("g");
		list.handleInput("\r");

		const rendered = list.render(80).join("\n");
		expect(rendered).toContain("OpenCode Go");
		expect(rendered).not.toContain("Ollama");
		expect(rendered).toContain("Search: og");
		expect(list.getSelectedItem()?.value).toBe("opencode-go");
	});

	it("scrolls the view with Ctrl-e/Ctrl-y without moving the selection, and a motion brings it back", () => {
		const items = Array.from({ length: 10 }, (_, i) => ({ value: `v${i}`, label: `Item ${i}` }));
		const list = new SelectList(items, 3, testTheme, { search: "never" });
		const visible = () =>
			list
				.render(40)
				.map(line => line.match(/Item \d/)?.[0])
				.filter(Boolean);
		expect(visible()).toEqual(["Item 0", "Item 1", "Item 2"]);

		list.handleInput("\x05"); // Ctrl-e
		list.handleInput("\x05");
		expect(visible()).toEqual(["Item 2", "Item 3", "Item 4"]);
		expect(list.getSelectedItem()?.value).toBe("v0");
		list.handleInput("\x19"); // Ctrl-y
		expect(visible()).toEqual(["Item 1", "Item 2", "Item 3"]);
		expect(list.getSelectedItem()?.value).toBe("v0");

		list.handleInput("j");
		expect(list.getSelectedItem()?.value).toBe("v1");
		expect(visible()).toEqual(["Item 1", "Item 2", "Item 3"]);
		for (let i = 0; i < 20; i++) list.handleInput("\x05");
		expect(visible()).toEqual(["Item 7", "Item 8", "Item 9"]);
	});

	it("scrolls one visual line within a multi-line item without changing selection", () => {
		const items = ["a", "b", "c"].map(value => ({ value, label: value }));
		const list = new SelectList(items, 4, testTheme, {
			search: "never",
			renderItem: ({ item }) => [0, 1, 2].map(line => `${item.value}${line}`),
		});
		list.render(30);
		list.handleInput("\x05");
		const lines = list.render(30);
		expect(lines[0]).toContain("a1");
		expect(lines[1]).toContain("a2");
		expect(lines[2]).toContain("b0");
		expect(lines[3]).toContain("b1");
		expect(list.getSelectedItem()?.value).toBe("a");
		expect(list.navigationState().viewportTop).toEqual({ item: 0, lineOffset: 1 });
		const reopened = new SelectList(items, 4, testTheme, {
			search: "never",
			renderItem: ({ item }) => [0, 1, 2].map(line => `${item.value}${line}`),
		});
		reopened.restoreNavigation(list.navigationSnapshot());
		expect(reopened.render(30)).toEqual(lines);
	});

	it("jumps with gg/G, moves by half page with Ctrl-d/Ctrl-u, and lets any other key cancel a pending g", () => {
		const items = Array.from({ length: 10 }, (_, i) => ({ value: `v${i}`, label: `Item ${i}` }));
		const list = new SelectList(items, 4, testTheme, { search: "never" });
		list.render(40);
		list.handleInput("G");
		expect(list.getSelectedItem()?.value).toBe("v9");
		list.handleInput("g");
		list.handleInput("k"); // cancels the prefix and moves up on its own
		expect(list.getSelectedItem()?.value).toBe("v8");
		list.handleInput("g");
		list.handleInput("g");
		expect(list.getSelectedItem()?.value).toBe("v0");
		list.render(40);
		list.handleInput("\x04"); // Ctrl-d: half of the four visible rows
		expect(list.getSelectedItem()?.value).toBe("v2");
		list.handleInput("\x15"); // Ctrl-u
		expect(list.getSelectedItem()?.value).toBe("v0");
	});

	it("restores selection, filter, and scroll from a navigation snapshot", () => {
		const items = Array.from({ length: 10 }, (_, i) => ({ value: `v${i}`, label: `Item ${i}` }));
		const list = new SelectList(items, 3, testTheme, { search: "always" });
		list.render(40);
		list.handleInput("j");
		list.handleInput("\x05");
		list.render(40);
		const state = list.navigationState();
		expect(state).toEqual({
			selectedValue: "v1",
			filter: "",
			viewportTop: { item: 1, lineOffset: 0 },
			filterFocused: false,
			filterCursor: 0,
		});

		const reopened = new SelectList(items, 3, testTheme, { search: "always" });
		reopened.restoreNavigationState(state);
		reopened.render(40);
		expect(reopened.navigationState()).toEqual(state);
	});

	it("restores literal filter focus and caret without activating the saved row", () => {
		const items = [{ value: "a", label: "alpha" }];
		const list = new SelectList(items, 3, testTheme, { search: "always" });
		list.handleInput("/");
		list.handleInput("aa");
		list.handleInput("\x1b[D");
		const reopened = new SelectList(items, 3, testTheme, { search: "always" });
		let activated = false;
		reopened.onSelect = () => {
			activated = true;
		};
		reopened.restoreNavigation(list.navigationSnapshot());
		expect(reopened.filterFocused).toBe(true);
		reopened.handleInput("lph");
		expect(reopened.navigationState().filterDraft).toBe("alpha");
		expect(reopened.navigationState().filter).toBe("");
		expect(activated).toBe(false);
		reopened.handleInput("\r");
		expect(reopened.filterFocused).toBe(false);
		expect(reopened.getSelectedItem()?.value).toBe("a");
	});

	it("confirms a Vim search without activating, then navigates and cancels it", () => {
		const activated: string[] = [];
		const list = new SelectList(
			["Live", "Voice", "Revoice"].map(label => ({ value: label, label })),
			5,
			testTheme,
			{ search: "always" },
		);
		list.onSelect = item => activated.push(item.value);
		list.handleInput("/");
		list.handleInput("/<live>|<voice>");
		const selected = list.getSelectedItem()?.value;
		list.handleInput("\x1b[B");
		expect(list.getSelectedItem()?.value).toBe(selected);
		list.handleInput("\r");
		expect(list.filterFocused).toBe(false);
		expect(list.navigationState().filter).toBe("/<live>|<voice>");
		expect(activated).toEqual([]);
		list.handleInput("j");
		expect(list.getSelectedItem()?.value).toBe("Voice");
		list.handleInput("/");
		list.handleInput("\x1b");
		list.handleInput("\x1b");
		expect(list.navigationState().filter).toBe("/<live>|<voice>");
		expect(list.render(120).join("\n")).not.toContain("Revoice");
		list.handleInput("\x1b");
		expect(list.navigationState().filter).toBe("");
		expect(list.render(120).join("\n")).toContain("Revoice");
	});

	it("keeps printable keys inert when the list does not overflow", () => {
		const items = [
			{ value: "alpha", label: "Alpha" },
			{ value: "beta", label: "Beta" },
		];
		const list = new SelectList(items, 2, testTheme);

		list.handleInput("b");

		const rendered = list.render(80).join("\n");
		expect(rendered).toContain("Alpha");
		expect(rendered).toContain("Beta");
		expect(rendered).not.toContain("Search:");
		expect(list.getSelectedItem()?.value).toBe("alpha");
	});

	it("renders a right-edge scrollbar when the list overflows maxVisible", () => {
		const items = Array.from({ length: 8 }, (_, i) => ({ value: `v${i}`, label: `Item ${i}` }));
		const list = new SelectList(items, 3, testTheme);

		const rendered = list.render(40);

		// Default ScrollView glyphs: track │, thumb █. Overflow must surface the bar
		// and drop the old (N/M) text indicator.
		expect(rendered.join("\n")).toContain("█");
		expect(rendered.join("\n")).not.toContain("(1/8)");
	});

	it("omits the scrollbar when every item fits", () => {
		const items = [
			{ value: "alpha", label: "Alpha" },
			{ value: "beta", label: "Beta" },
		];
		const list = new SelectList(items, 5, testTheme);

		expect(list.render(40).join("\n")).not.toContain("█");
	});

	describe("wrapDescription", () => {
		const longDescription =
			"Plan and execute non-trivial architectural improvements to the codebase. Use this skill when you need to refactor existing systems, restructure modules, or change interfaces across multiple files.";

		it("keeps short descriptions on a single row", () => {
			const items = [{ value: "short", label: "short", description: "fits easily" }];
			const list = new SelectList(items, 5, testTheme, { wrapDescription: true });

			const rendered = list.render(80);

			expect(rendered).toHaveLength(1);
			expect(rendered[0]).toContain("fits easily");
		});

		it("wraps long descriptions under the description column", () => {
			const items = [{ value: "long", label: "long-skill-name", description: longDescription }];
			const list = new SelectList(items, 5, testTheme, {
				minPrimaryColumnWidth: 12,
				maxPrimaryColumnWidth: 32,
				wrapDescription: true,
			});

			const rendered = list.render(80);

			// Long description must materialize as multiple rows; truncation would
			// silently drop the tail (the issue).
			expect(rendered.length).toBeGreaterThan(1);
			// Every visual row must fit within the picker width.
			for (const row of rendered) {
				expect(visibleWidth(row)).toBeLessThanOrEqual(80);
			}
			// The first row carries the primary label and the wrapped tail must
			// reach the closing words of the description.
			expect(rendered[0]).toContain("long-skill-name");
			expect(rendered.join("\n")).toContain("across multiple files.");
			// Continuation rows align under the description column. The cursor
			// column on the first row is occupied; continuation rows lead with
			// spaces up to the same offset where the description starts.
			const descStart = visibleIndexOf(rendered[0], "Plan");
			for (let i = 1; i < rendered.length; i++) {
				expect(rendered[i].slice(0, descStart)).toBe(" ".repeat(descStart));
			}
		});

		it("falls back to the no-description layout at narrow widths", () => {
			const items = [{ value: "long", label: "long", description: longDescription }];
			const list = new SelectList(items, 5, testTheme, { wrapDescription: true });

			// width <= 40 trips the existing primary-only fallback.
			const rendered = list.render(40);

			expect(rendered).toHaveLength(1);
			expect(rendered[0]).not.toContain("Plan and execute");
		});

		it("advances selection by one item even when items wrap", () => {
			const items = [
				{ value: "a", label: "a", description: longDescription },
				{ value: "b", label: "b", description: "short" },
			];
			const list = new SelectList(items, 5, testTheme, { wrapDescription: true });

			expect(list.getSelectedItem()?.value).toBe("a");
			// Press Down once → second item, regardless of how many visual rows
			// the first item spans.
			list.handleInput("\x1b[B");
			expect(list.getSelectedItem()?.value).toBe("b");
		});

		it("renders the scrollbar when wrapped items overflow the visible window", () => {
			const items = Array.from({ length: 6 }, (_, i) => ({
				value: `v${i}`,
				label: `Item ${i}`,
				description: longDescription,
			}));
			const list = new SelectList(items, 3, testTheme, { wrapDescription: true });

			const rendered = list.render(80).join("\n");
			expect(rendered).toContain("█");
		});

		it("caps the popup height at maxVisible rows even when items wrap", () => {
			// Three matching items, each wraps to ~5 rows, fits within maxVisible=5
			// budget but the popup must NOT grow to 15 rows.
			const items = Array.from({ length: 3 }, (_, i) => ({
				value: `v${i}`,
				label: `Item ${i}`,
				description: longDescription,
			}));
			const maxVisible = 5;
			const list = new SelectList(items, maxVisible, testTheme, {
				minPrimaryColumnWidth: 12,
				maxPrimaryColumnWidth: 32,
				wrapDescription: true,
			});

			const rendered = list.render(80);
			// Status status line is gated on overflow (#shouldRenderSearchStatus),
			// so the picker proper occupies up to `maxVisible` rows.
			expect(rendered.length).toBeLessThanOrEqual(maxVisible);
			// Scrollbar must appear since visual rows exceed the budget.
			expect(rendered.join("\n")).toContain("█");
		});

		it("keeps the selected item visible when navigation shifts the window past the budget", () => {
			const items = Array.from({ length: 4 }, (_, i) => ({
				value: `v${i}`,
				label: `Item ${i}`,
				description: longDescription,
			}));
			const maxVisible = 5;
			const list = new SelectList(items, maxVisible, testTheme, {
				minPrimaryColumnWidth: 12,
				maxPrimaryColumnWidth: 32,
				wrapDescription: true,
			});

			// Down to the last item.
			list.handleInput("\x1b[B");
			list.handleInput("\x1b[B");
			list.handleInput("\x1b[B");
			expect(list.getSelectedItem()?.value).toBe("v3");

			const rendered = list.render(80);
			expect(rendered.length).toBeLessThanOrEqual(maxVisible);
			// The selected item's label must appear on screen.
			expect(rendered.some(row => row.includes("Item 3"))).toBe(true);
		});

		it("clips a single oversize wrapped item so the popup never exceeds maxVisible rows", () => {
			const items = [{ value: "huge", label: "huge", description: longDescription }];
			const maxVisible = 3;
			const list = new SelectList(items, maxVisible, testTheme, {
				minPrimaryColumnWidth: 12,
				maxPrimaryColumnWidth: 32,
				wrapDescription: true,
			});

			const rendered = list.render(80);
			expect(rendered.length).toBeLessThanOrEqual(maxVisible);
			// Scrollbar reflects the offscreen tail.
			expect(rendered.join("\n")).toContain("█");
			// The first wrapped line (with the primary label) is still visible.
			expect(rendered.some(row => row.includes("huge"))).toBe(true);
		});
	});
});

describe("SelectList.routeMouse", () => {
	const hoverTheme = {
		...testTheme,
		hovered: (text: string) => `<hover>${text}</hover>`,
		selectedText: (text: string) => `<selected>${text}</selected>`,
	};

	const baseEvent: SgrMouseEvent = {
		button: 0,
		col: 0,
		row: 0,
		release: false,
		wheel: null,
		motion: false,
		leftClick: false,
	};

	function makeList() {
		const items = [
			{ value: "a", label: "a" },
			{ value: "b", label: "b" },
			{ value: "c", label: "c" },
		];
		return new SelectList(items, 5, hoverTheme);
	}

	it("advances selection on a wheel notch", () => {
		const list = makeList();
		let changed: string | undefined;
		list.onSelectionChange = item => {
			changed = item.value;
		};
		list.render(80);

		list.routeMouse({ ...baseEvent, wheel: 1 }, 0, 0);

		expect(changed).toBe("b");
	});

	it("hovers the row under the pointer on motion", () => {
		const list = makeList();
		list.render(80);

		list.routeMouse({ ...baseEvent, motion: true }, 1, 0);
		const rendered = list.render(80).join("\n");

		expect(rendered).toContain("<hover>");
		expect(rendered).not.toContain("<hover><selected>");
	});

	it("confirms the clicked row", () => {
		const list = makeList();
		let selected: string | undefined;
		list.onSelect = item => {
			selected = item.value;
		};
		list.render(80);

		list.routeMouse({ ...baseEvent, leftClick: true }, 2, 0);

		expect(selected).toBe("c");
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
