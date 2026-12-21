import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";

import { getSettingsForTab, SETTING_TABS, TAB_GROUPS } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { mountSettingsWindow, settingsScreen } from "../../helpers/settings-window";
import { cfgRetryUsageAwareFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { cfgToolsFormat } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { wrap } from "@oh-my-pi/pi-tui/text/width";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

describe("settings layout", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("every UI setting declares a group registered in TAB_GROUPS for its tab", () => {
		const violations: string[] = [];
		for (const setting of all()) {
			const ui = setting.ui;
			if (!ui) continue;
			if (!ui.group) {
				violations.push(`${setting.id}: missing ui.group`);
			} else if (!TAB_GROUPS[ui.tab].includes(ui.group)) {
				violations.push(`${setting.id}: group "${ui.group}" not in TAB_GROUPS["${ui.tab}"]`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("getSettingsForTab returns contiguous groups in TAB_GROUPS order", () => {
		for (const tab of SETTING_TABS) {
			const defs = getSettingsForTab(createSettingsHost().entries, tab);
			expect(defs.length).toBeGreaterThan(0);

			// Collapse the def sequence into the order groups first appear.
			const sequence: string[] = [];
			for (const def of defs) {
				const group = def.group ?? "";
				if (sequence[sequence.length - 1] !== group) sequence.push(group);
			}

			// Contiguous: no group appears twice in the collapsed sequence.
			expect(new Set(sequence).size).toBe(sequence.length);

			// Ordered: grouped sections follow the TAB_GROUPS declaration order.
			const grouped = sequence.filter(group => group !== "");
			const expected = TAB_GROUPS[tab].filter(group => grouped.includes(group));
			expect(grouped).toEqual(expected);
		}
	});

	it("hides advisor dependent settings when advisor is disabled", () => {
		const advisorDependentPaths = ["advisor.syncBacklog", "advisor.immuneTurns"];
		const advisorDependentPathSet = new Set<string>(advisorDependentPaths);
		const defs = getSettingsForTab(createSettingsHost().entries, "model").filter(def =>
			advisorDependentPathSet.has(def.path),
		);

		expect(defs.map(def => def.path)).toEqual(advisorDependentPaths);
		for (const def of defs) {
			expect(def.condition?.()).toBe(false);
		}

		cfgAdvisorEnabled.set(Settings.instance, true);

		for (const def of defs) {
			expect(def.condition?.()).toBe(true);
		}
	});

	it("exposes usage-aware fallback as an opt-in advanced policy", () => {
		const defs = getSettingsForTab(createSettingsHost().entries, "model").filter(def =>
			def.path.startsWith("retry.usage"),
		);
		expect(defs.map(def => def.path)).toEqual([
			"retry.usageAwareFallback",
			"retry.usageReservePct",
			"retry.usageReservePolicy",
		]);
		expect(defs[0]).toMatchObject({ type: "boolean", label: "Usage-Aware Fallback" });
		expect(defs[1]?.condition?.()).toBe(false);
		expect(defs[2]?.condition?.()).toBe(false);
		cfgRetryUsageAwareFallback.set(Settings.instance, true);
		expect(defs[1]?.condition?.()).toBe(true);
		expect(defs[2]?.condition?.()).toBe(true);
	});

	it("offers every composer shape in the composer.shape menu and previews the highlighted shape", () => {
		const term = mountSettingsWindow({}, { columns: 80 });
		try {
			term.type("/composer shape");
			term.press("enter");
			term.press("enter");
			const rendered = settingsScreen(term);
			expect(rendered).toContain("Composer Shape");
			expect(rendered).toContain("Rounded Box");
			expect(rendered).toContain("Claude Code");
			expect(rendered).toContain("Preview:");
			expect(rendered).toContain("Ask anything");
			term.press("down");
			expect(settingsScreen(term)).toContain("Claude Code");
			expect(settingsScreen(term)).toContain("Preview:");
		} finally {
			term.dispose();
		}
	});

	it.each(["en", "es"] as const)("shows the longest current %s setting descriptions at 80 columns", locale => {
		const previous = getLocale();
		try {
			setLocale(locale);
			const host = createSettingsHost(Settings.isolated(), "global");
			const longest = SETTING_TABS.flatMap(tab => getSettingsForTab(host.entries, tab))
				.filter(def => def.condition?.() !== false)
				.map(def => ({ def, help: wrap(def.description, 72) }))
				.sort((a, b) => b.help.length - a.help.length).slice(0, 3);
			expect(longest[0]!.help.length).toBeGreaterThan(3);
			const term = mountSettingsWindow({ context: { settings: host } }, { columns: 80, rows: 40 });
			try {
				const node = term.surface.layer()[0]!;
				for (const { def, help } of longest) {
					node.handlers.onAction!("page", { type: "action", key: "", act: "page", value: def.tab, mods: [] });
					node.handlers.onSelect!(def.path, { type: "select", key: "", item: def.path });
					const lines = settingsScreen(term).split("\n");
					expect(lines[0]).not.toContain("Ctrl+");
					for (const line of help) expect(lines.some(rendered => rendered.includes(line.trim()))).toBe(true);
				}
			} finally { term.dispose(); }
		} finally { setLocale(previous); }
	});

	it.each([14, 40])("keeps the Tool Calling Mode choice visible at 80×14 after starting at 80×%i", initialHeight => {
		const settings = Settings.isolated();
		const host = createSettingsHost(settings, "session");
		const term = mountSettingsWindow({ context: { settings: host } }, { columns: 80, rows: initialHeight });
		try {
			const node = term.surface.layer()[0]!;
			node.handlers.onAction!("page", { type: "action", key: "", act: "page", value: "context", mods: [] });
			node.handlers.onActivate!(cfgToolsFormat.id, { type: "activate", key: "", item: cfgToolsFormat.id });
			const cursor = currentTheme().symbols.symbol("nav.cursor") || ">";
			for (const option of ["Auto", "Native", "GLM", "Hermes", "Kimi", "XML"]) {
				const screen = settingsScreen(term);
				expect(screen.split("\n").length).toBeLessThanOrEqual(initialHeight);
				expect(screen).toContain(cursor + " " + option);
				if (option !== "XML") term.press("down");
			}
			if (initialHeight !== 14) {
				term.resize(80, 14);
				const screen = settingsScreen(term);
				expect(screen.split("\n")).toHaveLength(14);
				expect(screen).toContain(cursor + " XML");
				expect(screen).toContain("Kimi");
			}
			expect(cfgToolsFormat.get(settings)).toBe("auto");
			term.press("ctrl+s");
			expect(host.scope).toBe("session");
			term.press("enter");
			expect(cfgToolsFormat.get(settings)).toBe("xml");
		} finally { term.dispose(); }
	});

	it.each(["/<live>|<voice>", "re:<live>|<voice>"])("searches settings with Vim alternation and boundaries using %s", query => {
		let changes = 0;
		let cancellations = 0;
		const term = mountSettingsWindow({ callbacks: { onChange: () => changes++, onCancel: () => cancellations++ } }, { columns: 160 });
		try {
			term.type("/" + query);
			expect(settingsScreen(term)).toContain("Live Voice");
			expect(settingsScreen(term)).not.toContain("Composer Shape");
			for (const key of ["down", "up", "pageUp", "pageDown", "tab", "enter"]) term.press(key);
			expect(changes).toBe(0);
			expect(cancellations).toBe(0);
			expect(settingsScreen(term)).toContain("Live Voice");
			term.type("/");
			term.press("escape");
			expect(cancellations).toBe(0);
			expect(term.surface.layer()[0]!.props().query).toBe(query);
		} finally { term.dispose(); }
	});

	it.each(["/(", "re:("])("shows invalid settings regex %s without activating rows", query => {
		let changes = 0;
		const term = mountSettingsWindow({ callbacks: { onChange: () => changes++ } }, { columns: 160 });
		try {
			term.type("/" + query);
			expect(settingsScreen(term)).toMatch(/invalid.*(?:regex|pattern)|(?:regex|pattern).*error/i);
			term.press("enter");
			term.press("enter");
			expect(changes).toBe(0);
		} finally { term.dispose(); }
	});
});
