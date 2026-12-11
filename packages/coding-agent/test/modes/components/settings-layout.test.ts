import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";

import { getSettingsForTab, SETTING_TABS, TAB_GROUPS } from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { getSelectListTheme, initTheme, setTheme } from "@oh-my-pi/pi-tui/theme";
import { plainText } from "@oh-my-pi/pi-tui/native/spans";
import { cfgRetryUsageAwareFallback } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgToolsFormat } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { cfgLiveDelegationTiming } from "@oh-my-pi/pi-coding-agent/live/settings";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { wrapTextWithAnsi } from "@oh-my-pi/pi-tui";

beforeAll(async () => {
	await initTheme();
});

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
		const advisorDependentPaths = ["advisor.syncBacklog"];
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

	it("renders preview inside SettingsSelectorComponent submenu without crashing", async () => {
		await setTheme("dark");
		const selector = new SettingsSelectorComponent(
			{
				availableThinkingLevels: [],
				thinkingLevel: undefined,
				availableThemes: ["dark", "light"],
				providers: [],
				settings: createSettingsHost(),
				plugins: createPluginSettingsHost(process.cwd()),
			},
			{
				onChange: () => {},
				onCancel: () => {},
			},
		);

		selector.handleInput("/");
		for (const ch of "composer shape") selector.handleInput(ch);
		selector.handleInput("\n"); // confirm search without opening a setting
		// Open the composer.shape submenu
		selector.handleInput("\n");

		const rendered = selector.render(80).join("\n");
		expect(rendered).toContain("Composer Shape");
		expect(rendered).toContain("Preview:");
		expect(rendered).toContain("Ask anything");

		// Cycle down to claude
		selector.handleInput("\x1b[B");
		const nextRendered = selector.render(80).join("\n");
		expect(nextRendered).toContain("Claude Code");
		expect(nextRendered).toContain("Preview:");
	});

	it.each(["en", "es"] as const)("shows the longest current %s setting descriptions at 80 columns", locale => {
		const previous = getLocale();
		const host = createSettingsHost(Settings.isolated(), "global");
		try {
			setLocale(locale);
			const longest = SETTING_TABS.flatMap(tab => getSettingsForTab(host.entries, tab))
				.filter(def => def.condition?.() !== false)
				.map(def => ({ def, help: wrapTextWithAnsi(def.description, 72) }))
				.sort((a, b) => b.help.length - a.help.length)
				.slice(0, 3);
			expect(longest[0]!.help.length).toBeGreaterThan(3);
			const selector = new SettingsSelectorComponent(
				{
					settings: host,
					plugins: createPluginSettingsHost(process.cwd()),
					availableThinkingLevels: [],
					thinkingLevel: undefined,
					availableThemes: ["dark", "light"],
					providers: [],
				},
				{ onChange: () => {}, onCancel: () => {} },
			);
			try {
				for (const { def, help } of longest) {
					selector.handleNativeEvent({ type: "action", key: "", act: "page", value: def.tab, mods: [] });
					selector.handleNativeEvent({ type: "select", key: "", item: def.path });
					const lines = selector.render(80).map(plainText);
					expect(lines[0]).not.toContain("Ctrl+");
					for (const line of help) expect(lines.some(rendered => rendered.includes(line.trim()))).toBe(true);
				}
			} finally {
				selector.dispose();
			}
		} finally {
			setLocale(previous);
		}
	});

	it.each(["en", "es"] as const)("shows the live delegation settings' full %s help at 80 columns", locale => {
		const previous = getLocale();
		const scope = Settings.isolated();
		cfgLiveDelegationTiming.set(scope, "after-speech");
		const host = createSettingsHost(scope, "global");
		try {
			setLocale(locale);
			const rows = getSettingsForTab(host.entries, "providers").filter(def =>
				[
					"live.backendNotice",
					"live.delegationEnvelope",
					"live.delegationTiming",
					"live.delegationBargeIn",
				].includes(def.path),
			);
			expect(rows.map(def => def.path)).toEqual([
				"live.backendNotice",
				"live.delegationEnvelope",
				"live.delegationTiming",
				"live.delegationBargeIn",
			]);
			expect(rows.every(def => def.condition?.() !== false)).toBe(true);
			const envelope = rows[1]!.description;
			for (const variable of ["{{input}}", "{{delta}}", "{{userdelta}}", "{{agentdelta}}"]) {
				expect(envelope).toContain(variable);
			}
			const selector = new SettingsSelectorComponent(
				{
					settings: host,
					plugins: createPluginSettingsHost(process.cwd()),
					availableThinkingLevels: [],
					thinkingLevel: undefined,
					availableThemes: ["dark", "light"],
					providers: [],
				},
				{ onChange: () => {}, onCancel: () => {} },
			);
			try {
				for (const def of rows) {
					selector.handleNativeEvent({ type: "action", key: "", act: "page", value: def.tab, mods: [] });
					selector.handleNativeEvent({ type: "select", key: "", item: def.path });
					const lines = selector.render(80).map(plainText);
					for (const line of wrapTextWithAnsi(def.description, 72)) {
						expect(lines.some(rendered => rendered.includes(line.trim()))).toBe(true);
					}
				}
			} finally {
				selector.dispose();
			}
			cfgLiveDelegationTiming.set(scope, "immediate");
			const bargeIn = getSettingsForTab(host.entries, "providers").find(
				def => def.path === "live.delegationBargeIn",
			);
			expect(bargeIn?.condition?.()).toBe(false);
		} finally {
			setLocale(previous);
		}
	});

	it.each([14, 40])("keeps the Tool Calling Mode choice visible at 80×14 after starting at 80×%i", initialHeight => {
		const settings = Settings.isolated();
		const selector = new SettingsSelectorComponent(
			{
				settings: createSettingsHost(settings, "session"),
				plugins: createPluginSettingsHost(process.cwd()),
				availableThinkingLevels: [],
				thinkingLevel: undefined,
				availableThemes: [],
				providers: [],
			},
			{ onChange: () => {}, onCancel: () => {} },
		);
		const original = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: initialHeight });
		try {
			selector.handleNativeEvent({ type: "action", key: "", act: "page", value: "context", mods: [] });
			selector.handleNativeEvent({ type: "activate", key: "", item: cfgToolsFormat.id });
			const cursor = getSelectListTheme().symbols?.cursor ?? "❯";
			for (const option of ["Auto", "Native", "GLM", "Hermes", "Kimi", "XML"]) {
				const screen = selector.render(80).map(Bun.stripANSI);
				expect(screen.length).toBeLessThanOrEqual(initialHeight);
				expect(screen.some(line => line.includes(`${cursor} ${option}`))).toBe(true);
				if (option !== "XML") selector.handleInput("\x1b[B");
			}
			if (initialHeight !== 14) {
				Object.defineProperty(process.stdout, "rows", { configurable: true, value: 14 });
				const screen = selector.render(80).map(Bun.stripANSI);
				expect(screen).toHaveLength(14);
				expect(screen.some(line => line.includes(`${cursor} XML`))).toBe(true);
				// Keep the preceding choice when it fits, rather than scrolling
				// farther than the final compact viewport actually needs.
				expect(screen.some(line => line.includes("Kimi"))).toBe(true);
			}
			expect(cfgToolsFormat.get(settings)).toBe("auto");
			selector.handleInput("\r");
			expect(cfgToolsFormat.get(settings)).toBe("xml");
		} finally {
			selector.dispose();
			if (original) Object.defineProperty(process.stdout, "rows", original);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it.each(["/<live>|<voice>", "re:<live>|<voice>"])(
		"searches settings with Vim alternation and boundaries using %s",
		async query => {
			await setTheme("dark");
			let changes = 0;
			let cancellations = 0;
			const selector = new SettingsSelectorComponent(
				{
					availableThinkingLevels: [],
					thinkingLevel: undefined,
					availableThemes: ["dark", "light"],
					providers: [],
					settings: createSettingsHost(),
					plugins: createPluginSettingsHost(process.cwd()),
				},
				{ onChange: () => changes++, onCancel: () => cancellations++ },
			);
			selector.handleInput("/");
			for (const ch of query) selector.handleInput(ch);
			expect(plainText(selector.render(160).join("\n"))).toContain("Live Voice");
			expect(plainText(selector.render(160).join("\n"))).not.toContain("Composer Shape");
			for (const key of ["\x1b[B", "\x1b[A", "\x1b[5~", "\x1b[6~", "\t"]) selector.handleInput(key);
			selector.handleInput("\n");
			expect(changes).toBe(0);
			expect(cancellations).toBe(0);
			expect(plainText(selector.render(160).join("\n"))).toContain("Live Voice");
			selector.handleInput("/");
			selector.handleInput("\x1b");
			expect(cancellations).toBe(0);
			expect(selector.navigationSnapshot()).toMatchObject({ query });
		},
	);

	it.each(["/(", "re:("])("shows invalid settings regex %s without activating rows", async query => {
		await setTheme("dark");
		let changes = 0;
		const selector = new SettingsSelectorComponent(
			{
				availableThinkingLevels: [],
				thinkingLevel: undefined,
				availableThemes: ["dark", "light"],
				providers: [],
				settings: createSettingsHost(),
				plugins: createPluginSettingsHost(process.cwd()),
			},
			{ onChange: () => changes++, onCancel: () => {} },
		);
		selector.handleInput("/");
		for (const ch of query) selector.handleInput(ch);
		const rendered = plainText(selector.render(160).join("\n"));
		expect(rendered).toMatch(/invalid.*(?:regex|pattern)|(?:regex|pattern).*error/i);
		selector.handleInput("\n");
		selector.handleInput("\n");
		expect(changes).toBe(0);
	});
});
