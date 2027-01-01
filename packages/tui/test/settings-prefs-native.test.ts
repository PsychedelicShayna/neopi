import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext, NativeNode, NativeUiEvent } from "@oh-my-pi/pi-tui/native/node";
import type { InstalledPlugin, PluginSettingsHost } from "@oh-my-pi/pi-tui/overlays/plugin-settings";
import {
	SETTINGS_FILE_SCOPES,
	type SettingsDisplayEntry,
	type SettingsFileScope,
	type SettingsHost,
	type SettingsResolution,
	type SettingsToolEntry,
} from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { getCurrentThemeName, getThemeByName, setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import type { SelectListNavigationState } from "../src/components/select-list";
import { getMenuSearchVimMode, isMenuHistoryLeaver, setMenuSearchVimMode } from "../src/components/menu-navigation";
import { loadThemeSync } from "../src/theme/loader";
import { getAvailableSymbolPresets, SYMBOL_PRESETS } from "../src/theme/symbols";
import { visibleWidth } from "../src/utils";

const ENTER = "\n";
const DOWN = "\x1b[B";
const BACKSPACE = "\x7f";
const NEXT_SCOPE = "\x13";
const PREVIOUS_SCOPE = "\x1b[115;6u";

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});

const ENTRIES: SettingsDisplayEntry[] = [
	{
		path: "theme.dark",
		type: "string",
		defaultValue: "dark",
		ui: { tab: "appearance", group: "Theme", label: "Dark theme", description: "Theme on dark", options: "runtime" },
	},
	{
		path: "display.colorBlind",
		type: "boolean",
		defaultValue: false,
		ui: { tab: "appearance", group: "Theme", label: "Color-blind mode", description: "Blue additions" },
	},
	{
		path: "display.risky",
		type: "boolean",
		defaultValue: false,
		ui: { tab: "appearance", group: "Status Line", label: "Risky", description: "d", warning: "Can get you flagged" },
	},
	{
		path: "tracker.backend",
		type: "string",
		defaultValue: "native",
		ui: { tab: "tools", group: "Todos", label: "Backend", description: "Where the list goes", options: "runtime" },
	},
	{
		path: "compaction.thresholdPercent",
		type: "number",
		defaultValue: -1,
		ui: {
			tab: "context",
			group: "Compaction",
			label: "Threshold",
			description: "When to compact",
			options: [
				{ value: "default", label: "Default" },
				{ value: "50", label: "50%" },
				{ value: "80", label: "80%" },
			],
		},
	},
	{ path: "shell.path", type: "string", defaultValue: "", ui: { tab: "shell", label: "Shell path", description: "" } },
	{
		path: "edit.mode",
		type: "enum",
		enumValues: ["apply_patch", "hashline", "patch", "replace", "sloppy", "none"],
		defaultValue: "hashline",
		ui: { tab: "files", group: "Editing", label: "Edit Mode", description: "" },
	},
	{
		path: "providers.order",
		type: "array",
		defaultValue: ["a", "b"],
		ui: {
			tab: "providers",
			label: "Order",
			description: "",
			ordered: true,
			options: [
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
				{ value: "c", label: "C" },
			],
		},
	},
	{
		path: "providers.tokens",
		type: "array",
		defaultValue: [],
		credential: true,
		ui: { tab: "providers", label: "Tokens", description: "", editor: "json" },
	},
];

const PLUGIN: InstalledPlugin = {
	name: "hjkl",
	version: "1",
	enabled: true,
	enabledFeatures: null,
	manifest: {
		settings: {
			message: { type: "string", default: "" },
			mode: {
				type: "enum",
				values: ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa"],
				default: "alpha",
			},
		},
	},
};

interface Harness {
	selector: SettingsSelectorComponent;
	values: Map<string, unknown>;
	changes: [string, unknown][];
	previews: string[];
	whenRendered: (ready: (props: TspPrefsProps) => boolean) => Promise<void>;
}

interface HarnessOptions {
	entries?: readonly SettingsDisplayEntry[];
	settings?: SettingsHost;
	plugins?: PluginSettingsHost;
	providers?: string[];
	tools?: () => readonly SettingsToolEntry[];
	onPluginsChanged?: () => void | Promise<void>;
	onCancel?: () => void;
	requestRender?: () => void;
	onOpenConfigFile?: () => Promise<void>;
	onApply?: (scope: "global" | "project" | "session") => Promise<string>;
}

function pluginHost(installed: InstalledPlugin[] = []): PluginSettingsHost {
	return {
		manager: {
			list: async () => installed,
			getPlugin: async name => installed.find(plugin => plugin.name === name),
			getPluginSettings: async () => ({}),
			setEnabled: async () => {},
			getEnabledFeatures: async () => null,
			setEnabledFeatures: async () => {},
			setPluginSetting: async () => {},
		},
		createMarketplaceManager: async () => ({
			listInstalledPlugins: async () => [],
			setPluginEnabled: async () => {},
		}),
		parsePluginId: id => ({ name: id }),
	};
}

function providerLimits(value: unknown): Record<string, number> {
	const limits: Record<string, number> = {};
	if (typeof value === "object" && value !== null) {
		for (const [provider, limit] of Object.entries(value)) {
			if (typeof limit === "number") limits[provider] = limit;
		}
	}
	return limits;
}

function harness(initial: Record<string, unknown> = {}, options: HarnessOptions = {}): Harness {
	const entries = options.entries ?? ENTRIES;
	const values = new Map<string, unknown>();
	for (const entry of entries) values.set(entry.path, entry.defaultValue);
	for (const key in initial) values.set(key, initial[key]);
	const settings: SettingsHost = options.settings ?? {
		entries,
		get: path => values.get(path),
		set: (path, value) => void values.set(path, value),
		unset: path => void values.set(path, entries.find(entry => entry.path === path)?.defaultValue),
		normalizeProviderLimits: providerLimits,
		validateProviderLimits: providerLimits,
	};
	const changes: [string, unknown][] = [];
	const previews: string[] = [];
	let rendered = () => {};
	const selector = new SettingsSelectorComponent(
		{
			settings,
			plugins: options.plugins ?? pluginHost(),
			tools: options.tools,
			availableThinkingLevels: [],
			thinkingLevel: undefined,
			availableThemes: ["dark", "light", "titanium"],
			runtimeOptions: new Map([
				[
					"tracker.backend",
					[
						{ value: "native", label: "Native" },
						{
							value: "ext",
							label: "Ext\x1b[31m Backend\x1b]0;title\x07",
							description: "line one\nline\x1b[2J two",
						},
					],
				],
			]),
			providers: options.providers ?? [],
			requestRender: () => {
				rendered();
				options.requestRender?.();
			},
		},
		{
			onChange: (path, value) => changes.push([path, value]),
			onThemePreview: name => void previews.push(name),
			onPluginsChanged: options.onPluginsChanged,
			onCancel: options.onCancel ?? (() => {}),
			onOpenConfigFile: options.onOpenConfigFile,
			onApply: options.onApply,
		},
	);
	return {
		selector,
		values,
		changes,
		previews,
		whenRendered: ready => {
			const pending = Promise.withResolvers<void>();
			rendered = () => {
				if (ready(prefs(selector).props)) pending.resolve();
			};
			rendered();
			return pending.promise;
		},
	};
}

const PREFS: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

function prefs(selector: SettingsSelectorComponent): { node: NativeNode; props: TspPrefsProps } {
	const described = selector.describe(PREFS);
	if (described.k !== "prefs" || !described.p) throw new Error(`described ${described.k}, not prefs`);
	return { node: described, props: described.p };
}

function row(props: TspPrefsProps, id: string) {
	for (const section of props.sections) for (const r of section.rows) if (r.id === id) return r;
	throw new Error(`no row ${id}`);
}

function send(selector: SettingsSelectorComponent, event: NativeUiEvent): void {
	selector.handleNativeEvent(event);
}

const LIMITS_LABEL = "Max In-Flight Requests";
const LIMITS: SettingsDisplayEntry = {
	path: "providers.maxInFlightRequests",
	type: "record",
	defaultValue: {},
	ui: { tab: "providers", label: LIMITS_LABEL, description: "" },
};
const BRANCH_FLOOR: SettingsDisplayEntry = {
	path: "chronicler.recall.branchFloor",
	type: "record",
	defaultValue: {},
	ui: { tab: "chronicler", label: "Branch floor", description: "", editor: "json" },
};
const COLOR_BLIND = "display.colorBlind";
const RISKY = "display.risky";

function scopedSettings(
	global: Record<string, unknown>,
	project: Record<string, unknown>,
	initialScope: SettingsFileScope = "project",
	options?: HarnessOptions,
) {
	const entries = options?.entries ?? [...ENTRIES, LIMITS, BRANCH_FLOOR];
	const layers: Record<SettingsFileScope, Map<string, unknown>> = {
		global: new Map(Object.entries(global)),
		project: new Map(Object.entries(project)),
		session: new Map(),
	};
	let scope = initialScope;
	const resolve = (path: string, through = scope): SettingsResolution => {
		const entry = entries.find(entry => entry.path === path);
		let value = entry?.defaultValue;
		let source: SettingsFileScope | undefined;
		for (const layer of SETTINGS_FILE_SCOPES) {
			const settings = layers[layer];
			if (settings.has(path)) {
				const stored = settings.get(path);
				value = entry?.type === "record" ? Object.assign({}, value, stored) : stored;
				source = layer;
			}
			if (layer === through) break;
		}
		return { value, source };
	};
	const writes: [string, unknown][] = [];
	const unsets: string[] = [];
	let reload: (() => void) | undefined;
	const settings: SettingsHost = {
		entries,
		get scope() {
			return scope;
		},
		selectScope: next => {
			scope = next;
		},
		details: path => {
			const effective = resolve(path, "session");
			const detail = (value: unknown) => ({ value: JSON.stringify(value) ?? "inherit" });
			return {
				global: detail(layers.global.get(path)),
				project: detail(layers.project.get(path)),
				session: detail(layers.session.get(path)),
				effective: detail(effective.value),
				winner: effective.source ?? "default",
				shadowed:
					effective.source !== undefined &&
					SETTINGS_FILE_SCOPES.indexOf(effective.source) > SETTINGS_FILE_SCOPES.indexOf(scope),
			};
		},
		get: path => resolve(path).value,
		resolve,
		// Like the real host (readScopeValue uses ??): a key stored as null reads as undefined.
		own: path => layers[scope].get(path) ?? undefined,
		onReload: listener => {
			reload = listener;
			return () => {
				reload = undefined;
			};
		},
		set: (path, value) => {
			writes.push([path, value]);
			layers[scope].set(path, value);
		},
		unset: path => {
			unsets.push(path);
			layers[scope].delete(path);
		},
		normalizeProviderLimits: providerLimits,
		validateProviderLimits: providerLimits,
	};
	return {
		...harness({}, { ...options, entries, settings }),
		writes,
		unsets,
		global: layers.global,
		project: layers.project,
		session: layers.session,
		reload: () => reload?.(),
	};
}

function ansiRow(selector: SettingsSelectorComponent, label: string): string {
	const line = selector.render(160).find(line => line.includes(label));
	if (!line) throw new Error(`no ANSI row ${label}`);
	return line;
}

describe("settings as a native prefs page", () => {
	beforeAll(async () => {
		const dark = await getThemeByName("dark");
		if (!dark) throw new Error("Failed to load dark theme");
		setThemeInstance(dark);
	});

	it("colors scoped values by file presence, including values explicitly set to their default", () => {
		const { selector } = scopedSettings({}, { [COLOR_BLIND]: false });
		const { props } = prefs(selector);
		expect(props.pages.find(page => page.id === "appearance")?.changed).toBe(1);
		expect(row(props, COLOR_BLIND)).toMatchObject({ changed: true, control: { k: "switch", on: false } });
		expect(row(props, "theme.dark").changed).toBeUndefined();
		expect(ansiRow(selector, "Color-blind mode")).toContain(theme.fg("statusLineGitDirty", "false"));
		expect(ansiRow(selector, "Dark theme")).toContain(theme.fg("muted", "dark"));
	});

	for (const preset of getAvailableSymbolPresets()) {
		it(`shows the inherited global and project scope icons with the ${preset} preset`, () => {
			setThemeInstance(loadThemeSync("dark", { symbolPresetOverride: preset }));
			try {
				const { selector } = scopedSettings({ [COLOR_BLIND]: true }, { [RISKY]: true }, "session");
				const { props } = prefs(selector);
				const symbols = SYMBOL_PRESETS[preset];
				expect(ansiRow(selector, "Color-blind mode")).toContain(`true ${symbols["scope.global"]}`);
				expect(ansiRow(selector, "Risky")).toContain(`true ${symbols["scope.project"]}`);
				expect(row(props, COLOR_BLIND)).toMatchObject({
					label: `Color-blind mode ${symbols["scope.global"]}`,
					changed: true,
					control: { k: "switch", on: true },
				});
				expect(row(props, RISKY).label).toBe(`Risky ${symbols["scope.project"]}`);
			} finally {
				setThemeInstance(loadThemeSync("dark"));
			}
		});
	}

	it("previews hover without selecting or changing the Backspace target", () => {
		const { selector, unsets, changes } = scopedSettings(
			{ [COLOR_BLIND]: true },
			{ [COLOR_BLIND]: false, "theme.dark": "light" },
		);
		const render = () => selector.render(160).map(Bun.stripANSI);
		const before = render();
		const y = before.findIndex(line => line.includes("Color-blind mode")) + 1;
		expect(y).toBeGreaterThan(0);
		selector.handleInput(`\x1b[<35;55;${y}M`);
		const preview = render();
		expect(preview.find(line => line.includes("Global: true"))).toContain("Project: false");
		expect(preview.join("\n")).toContain("Blue additions");
		expect(prefs(selector).props.focus).toBe("theme.dark");
		expect(changes).toEqual([]);
		expect(unsets).toEqual([]);
		selector.handleInput(BACKSPACE);
		expect(unsets).toEqual(["theme.dark"]);
		expect(ansiRow(selector, "Color-blind mode")).toContain("false");
		selector.handleInput(DOWN);
		expect(render().find(line => line.includes("Global: true"))).toContain("Project: false");
	});

	it("cycles both ways without scope focus, including while typing a search", () => {
		const { selector } = scopedSettings({}, {});
		const plain = () => selector.render(80).map(Bun.stripANSI);
		expect(plain()[0]).toMatch(/^╭─ Settings ─+╮$/);
		expect(plain()[1]).toContain("[ Project ]");
		for (const [key, scope] of [
			[NEXT_SCOPE, "Session"],
			[NEXT_SCOPE, "User"],
			[PREVIOUS_SCOPE, "Session"],
		]) {
			selector.handleInput(key);
			expect(plain()[1]).toContain(`[ ${scope} ]`);
		}
		selector.handleInput("/");
		selector.handleInput("color");
		selector.handleInput(NEXT_SCOPE);
		expect(plain()[1]).toContain("[ User ]");
		expect(prefs(selector).props).toMatchObject({ focus: COLOR_BLIND, query: "color", cursor: 5 });
		const stroke = plain()[1]!.indexOf("Project") + 1;
		selector.handleInput(`\x1b[<0;${stroke};2M`);
		expect(plain()[1]).toContain("[ Project ]");
		selector.handleInput(ENTER);
		expect(plain().find(line => line.includes("Search: color"))).not.toContain("/ search");
	});

	it("uses supported native slots and scope tabs in Preferences and cards, with keyboard inspection", () => {
		const { selector } = scopedSettings({ [COLOR_BLIND]: true }, {});
		const before = prefs(selector);
		expect(before.props.title).toBe("Settings");
		expect(before.props.lead).not.toContain("Ctrl+S");
		expect(before.props.sections[0]).toMatchObject({ id: "settings-chrome", rows: [] });
		expect(before.node.c?.[0]).toMatchObject({ p: { slot: "section:settings-chrome" } });
		send(selector, { type: "select", key: "settings-chrome/scope/tabs", item: "session" });
		selector.handleInput(DOWN);
		const selected = prefs(selector);
		expect(selected.props.focus).toBe(COLOR_BLIND);
		expect(row(selected.props, COLOR_BLIND).hint).toBe("Writes: Session · Source: global — Blue additions");
		const chrome = JSON.stringify(selected.node.c?.[0]);
		expect(chrome).toContain("omp.settings.values");
		expect(chrome).toContain("Global: true · Project: inherit · Session: inherit · Effective: true (global)");
		expect(chrome).not.toContain("Blue additions");
		expect(row(selected.props, "theme.dark").hint).toBe("Theme on dark");
		const describeCard = () => selector.describe({ ...PREFS, supports: kind => kind !== "prefs" });
		expect(describeCard()).toMatchObject({ k: "card", p: { head: "Settings" } });
		expect(JSON.stringify(describeCard().c)).toContain("Effective: true (global)");
		send(selector, { type: "select", key: "scope/tabs", item: "global" });
		expect(selector.navigationSnapshot()).toMatchObject({ scope: "global" });
	});

	it("keeps provenance by a late native selection without putting layer values in its help", () => {
		const entries = Array.from({ length: 80 }, (_, index): SettingsDisplayEntry => ({
			path: `test.appearance${index}`,
			type: "boolean",
			defaultValue: false,
			ui: { tab: "appearance", group: "Long Page", label: `Test setting ${index}`, description: `Help ${index}` },
		}));
		const last = entries[79]!.path;
		const { selector } = scopedSettings({}, { [last]: true }, "project", { entries });
		for (let i = 0; i < 79; i++) selector.handleInput(DOWN);
		const { props, node } = prefs(selector);
		expect(props.focus).toBe(last);
		expect(row(props, last).hint).toBe("Writes: Project · Source: project — Help 79");
		expect(row(props, entries[0]!.path).hint).toBe("Help 0");
		const chrome = JSON.stringify(node.c?.[0]);
		expect(chrome).toContain("omp.settings.values");
		expect(chrome).toContain("Global: inherit · Project: true · Session: inherit · Effective: true (project)");
		expect(chrome).not.toContain("Help 79");
	});

	it("rejects keyboard, ANSI pointer, native scope and old history targets while an editor owns a draft", () => {
		const { selector, project, global } = scopedSettings({ "shell.path": "global-path" }, { "shell.path": "ab" });
		send(selector, { type: "action", key: "", act: "page", value: "shell", mods: [] });
		selector.handleInput(PREVIOUS_SCOPE);
		const oldScope = selector.navigationSnapshot();
		selector.handleInput(NEXT_SCOPE);
		send(selector, { type: "activate", key: "", item: "shell.path" });
		selector.handleInput("-draft");
		const strip = Bun.stripANSI(selector.render(80)[1]!);
		const x = strip.indexOf("Session") + 1;
		selector.handleInput(`\x1b[<0;${x};2M`);
		selector.handleInput(NEXT_SCOPE);
		selector.handleInput(PREVIOUS_SCOPE);
		send(selector, { type: "select", key: "settings-chrome/scope/tabs", item: "session" });
		send(selector, { type: "select", key: "scope/tabs", item: "global" });
		expect(selector.menuHistoryBlockedReason(oldScope)).toBeTruthy();
		selector.restoreNavigation(oldScope);
		expect(prefs(selector).props.editing).toMatchObject({ row: "shell.path", draft: "ab-draft" });
		expect(selector.navigationSnapshot()).toMatchObject({ scope: "project" });
		selector.handleInput(ENTER);
		expect(project.get("shell.path")).toBe("ab-draft");
		expect(global.get("shell.path")).toBe("global-path");
		selector.handleInput(NEXT_SCOPE);
		expect(selector.navigationSnapshot()).toMatchObject({ scope: "session" });
	});

	it("commits the Preferences Edit Mode popup to Project with an empty search field open", () => {
		const { selector, project, session } = scopedSettings({}, { "edit.mode": "hashline" });
		send(selector, { type: "action", key: "", act: "page", value: "files", mods: [] });
		selector.handleInput("/");
		expect(prefs(selector).props.query).toBe("");
		send(selector, { type: "activate", key: "", item: "edit.mode" });
		expect(prefs(selector).props.editing?.row).toBe("edit.mode");
		selector.handleInput(NEXT_SCOPE);
		send(selector, { type: "change", key: "", item: "edit.mode", value: "replace" });
		expect(project.get("edit.mode")).toBe("replace");
		expect(session.has("edit.mode")).toBe(false);
		expect(selector.navigationSnapshot()).toMatchObject({ scope: "project" });
	});

	it("keeps Tools row geometry fixed when hovering from a catalogue row onto a setting", () => {
		const id = "test.tool.enabled";
		const label = "Tool toggle setting";
		const { selector, writes } = scopedSettings({}, { [id]: true }, "project", {
			entries: [
				{
					path: id,
					type: "boolean",
					defaultValue: false,
					ui: { tab: "tools", group: "Available Tools", label, description: "Turn on the test tool." },
				},
			],
			tools: () => [
				{ name: "test-tool", available: true, status: "Direct", description: "Test tool.", setting: id },
			],
		});
		send(selector, { type: "action", key: "", act: "page", value: "tools", mods: [] });
		const y = selector.render(80).findIndex(line => line.includes(label));
		expect(y).toBeGreaterThan(0);
		expect(prefs(selector).props.focus).toBe("__tool:test-tool");
		selector.handleInput(`\x1b[<35;20;${y + 1}M`);
		const hovered = selector.render(80).map(Bun.stripANSI);
		expect(hovered[y]).toContain(label);
		expect(hovered.join("\n")).toContain("Project: true");
		expect(prefs(selector).props.focus).toBe("__tool:test-tool");
		expect(writes).toEqual([]);
	});

	it("does not scroll the list when a hovered row has longer help than the last selected row", () => {
		const longHelp = "Hover-only explanation. " + "The complete explanation has several paragraphs. ".repeat(30);
		const entries = Array.from({ length: 32 }, (_, index): SettingsDisplayEntry => ({
			path: `test.long${index}`,
			type: "boolean",
			defaultValue: false,
			ui: {
				tab: "context",
				group: "Long Page",
				label: `Fixture ${index}`,
				description: index === 31 ? "Last row's brief help." : longHelp,
			},
		}));
		const { selector, writes } = scopedSettings({}, {}, "project", { entries });
		const original = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
		try {
			send(selector, { type: "action", key: "", act: "page", value: "context", mods: [] });
			for (let i = 0; i < 31; i++) selector.handleInput(DOWN);
			const before = selector.render(80).map(Bun.stripANSI);
			const earlierRow = before.findIndex(line => line.includes("Fixture "));
			expect(earlierRow).toBeGreaterThan(0);
			expect(before[earlierRow]).not.toContain("Fixture 0 ");
			expect(before[earlierRow]).not.toContain("Fixture 31 ");
			const selectedRow = before.findIndex(line => line.includes("Fixture 31"));
			expect(selectedRow).toBeGreaterThan(earlierRow);
			expect(before.join("\n")).toContain("Last row's brief help.");
			selector.handleInput(`\x1b[<35;20;${earlierRow + 1}M`);
			const after = selector.render(80).map(Bun.stripANSI);
			expect(after[earlierRow]?.match(/Fixture \d+/)?.[0]).toBe(before[earlierRow]?.match(/Fixture \d+/)?.[0]);
			expect(after[selectedRow]).toContain("Fixture 31");
			expect(after.join("\n")).toContain("Hover-only explanation.");
			expect(prefs(selector).props.focus).toBe("test.long31");
			expect(writes).toEqual([]);
		} finally {
			if (original) Object.defineProperty(process.stdout, "rows", original);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("keeps a short-terminal provider limit's invalid input and error visible together", () => {
		const { selector, writes } = scopedSettings({}, {}, "project", { providers: ["one-provider"] });
		const original = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		Object.defineProperty(process.stdout, "rows", { configurable: true, value: 14 });
		try {
			send(selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
			send(selector, { type: "activate", key: "", item: LIMITS.path });
			selector.handleInput(ENTER);
			selector.handleInput("-12");
			selector.handleInput(ENTER);
			const screen = selector.render(80).map(Bun.stripANSI);
			expect(screen.length).toBeLessThanOrEqual(14);
			expect(screen.join("\n")).toContain("-12");
			expect(screen.join("\n")).toContain("Limit must be a positive number.");
			expect(writes).toEqual([]);
		} finally {
			if (original) Object.defineProperty(process.stdout, "rows", original);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("keeps the end of a description reachable when it is taller than the whole terminal", () => {
		const description = `${"Long explanatory text with several words. ".repeat(150)}The final sentence.`;
		const { selector } = harness(
			{},
			{
				entries: [
					{
						path: "example",
						type: "boolean",
						defaultValue: false,
						ui: { tab: "appearance", label: "Example", description },
					},
				],
			},
		);
		expect(selector.render(80).join("\n")).not.toContain("The final sentence.");
		selector.handleInput("\x1bOQ"); // F2
		expect(selector.render(80).join("\n")).toContain("Example");
		selector.handleInput("\x1b[F"); // End
		expect(selector.render(80).join("\n")).toContain("sentence.");
		selector.handleInput("\x1b");
		expect(Bun.stripANSI(selector.render(80)[0]!)).toContain("Settings");
	});

	it("lets search and text editors handle Backspace before unsetting a row", () => {
		const { selector, unsets } = scopedSettings({}, { [COLOR_BLIND]: true, "shell.path": "ab" });
		send(selector, { type: "select", key: "", item: COLOR_BLIND });
		for (const key of ["/", "Color", BACKSPACE]) selector.handleInput(key);
		expect(prefs(selector).props.query).toBe("Colo");
		expect(unsets).toEqual([]);
		selector.handleInput("\x03");
		send(selector, { type: "action", key: "", act: "page", value: "shell", mods: [] });
		send(selector, { type: "activate", key: "", item: "shell.path" });
		selector.handleInput(BACKSPACE);
		selector.handleInput(ENTER);
		expect(row(prefs(selector).props, "shell.path").control).toMatchObject({ k: "text", value: "a" });
		expect(unsets).toEqual([]);
	});

	it("native Reset clears an own file value even when it matches the default", () => {
		const { selector, unsets } = scopedSettings({}, { [COLOR_BLIND]: false });
		send(selector, { type: "change", key: "", item: COLOR_BLIND, value: null });
		expect(unsets).toEqual([COLOR_BLIND]);
		expect(row(prefs(selector).props, COLOR_BLIND).changed).toBeUndefined();
		expect(ansiRow(selector, "Color-blind mode")).toContain(theme.fg("muted", "false"));
	});

	it("Backspace removes a key the selected file sets to null", () => {
		const { selector, unsets } = scopedSettings({ [COLOR_BLIND]: true }, { [COLOR_BLIND]: null });
		send(selector, { type: "change", key: "", item: COLOR_BLIND, value: null });
		expect(unsets).toEqual([COLOR_BLIND]);
	});

	it("edits only the project provider map without pinning inherited global limits", () => {
		const { selector, writes, global } = scopedSettings({ [LIMITS.path]: { a: 2 } }, { [LIMITS.path]: { b: 3 } });
		send(selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		expect(ansiRow(selector, LIMITS_LABEL)).toContain("a: 2, b: 3");
		send(selector, { type: "activate", key: "", item: LIMITS.path });
		for (const key of [DOWN, ENTER, "\x01", "\x0b", "5", ENTER]) selector.handleInput(key);
		expect(writes).toEqual([[LIMITS.path, { b: 5 }]]);
		expect(ansiRow(selector, LIMITS_LABEL)).toContain("a: 2, b: 5");
		global.set(LIMITS.path, { a: 7 });
		selector.refreshValues();
		expect(ansiRow(selector, LIMITS_LABEL)).toContain("a: 7, b: 5");
	});

	it("does not seed a project provider edit with its inherited limit", () => {
		const { selector, writes } = scopedSettings({ [LIMITS.path]: { a: 2 } }, { [LIMITS.path]: { b: 3 } });
		send(selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		send(selector, { type: "activate", key: "", item: LIMITS.path });
		selector.handleInput(ENTER); // Edit provider a; its limit is inherited.
		selector.handleInput(ENTER); // Submit without adding a project override.
		expect(writes).toEqual([[LIMITS.path, { b: 3 }]]);
		expect(ansiRow(selector, LIMITS_LABEL)).toContain("a: 2, b: 3");
	});

	it("edits only the project record and flags external changes to that scope", () => {
		const { path } = BRANCH_FLOOR;
		const { selector, writes, global, project, reload } = scopedSettings(
			{ [path]: { year: 0.8 } },
			{ [path]: { day: 0.25 } },
		);
		send(selector, { type: "action", key: "", act: "page", value: "chronicler", mods: [] });
		expect(row(prefs(selector).props, path).control).toMatchObject({ value: '{"year":0.8,"day":0.25}' });
		send(selector, { type: "activate", key: "", item: path });
		expect(prefs(selector).props.editing?.draft).toBe('{"day":0.25}');
		for (const key of ["\x01", "\x0b", '{"day":0.5}']) selector.handleInput(key);
		global.set(path, { year: 0.9 });
		reload();
		expect(prefs(selector).props.lead).not.toContain("changed elsewhere");
		project.set(path, { day: 0.4 });
		reload();
		expect(prefs(selector).props.lead).toContain("changed elsewhere");
		expect(prefs(selector).props.editing?.draft).toBe('{"day":0.5}');
		selector.handleInput(ENTER);
		expect(writes).toEqual([[path, { day: 0.5 }]]);
		expect(row(prefs(selector).props, path).control).toMatchObject({ value: '{"year":0.9,"day":0.5}' });
	});

	it("falls back to the overlay card when the terminal lacks prefs", () => {
		const { selector } = harness();
		const card = selector.describe({ ...PREFS, supports: kind => kind !== "prefs" });
		expect(card.k).toBe("card");
	});

	it("docks beside the transcript only where the terminal advertises aside", () => {
		const { selector } = harness();
		expect(selector.nativeSheet(PREFS)).toBe(true);
		expect(selector.nativeSheet({ ...PREFS, feature: name => name !== "aside" })).toBe(false);
		expect(selector.nativeSheet({ ...PREFS, supports: kind => kind !== "prefs" })).toBe(false);
	});

	it("draws tabs as pages with changed counts, groups as sections and settings as typed controls", () => {
		const { selector } = harness({ "display.colorBlind": true, "compaction.thresholdPercent": 80 });
		const { props } = prefs(selector);
		expect(props.page).toBe("appearance");
		expect(props.lead).toBeTruthy();
		expect(props.pages.find(p => p.id === "appearance")?.changed).toBe(1);
		expect(props.pages.find(p => p.id === "context")?.changed).toBe(1);
		expect(props.pages.find(p => p.id === "shell")?.changed).toBeUndefined();
		expect(props.pages.at(-1)).toMatchObject({ id: "plugins", group: "Plugins" });
		expect(props.sections.map(s => s.id)).toEqual(["theme", "status-line"]);

		expect(row(props, "theme.dark").control).toMatchObject({ k: "choice", value: "dark", style: "menu", mono: true });
		expect(row(props, "display.colorBlind")).toMatchObject({
			changed: true,
			defaultLabel: "Off",
			control: { k: "switch", on: true },
		});
		expect(row(props, "display.risky").warning).toBe("Can get you flagged");
		expect(props.focus).toBe("theme.dark");
	});

	it("localizes section labels without changing native focus or setting identities", () => {
		const previous = getLocale();
		try {
			setLocale("es");
			const { selector, changes } = harness();
			expect(prefs(selector).props.sections[0]).toMatchObject({ id: "theme", title: "Tema" });
			expect(Bun.stripANSI(selector.render(180).join("\n"))).toContain("Tema");
			selector.handleInput("\t");
			expect(prefs(selector).props.focus).toBe("theme");
			selector.handleInput("j");
			expect(prefs(selector).props.focus).toBe("status-line");
			send(selector, { type: "change", key: "", item: "display.colorBlind", value: true });
			expect(changes).toContainEqual(["display.colorBlind", true]);
		} finally {
			setLocale(previous);
		}
	});

	it("offers the host's runtime choices by value and strips control sequences from their text", () => {
		const { selector, changes } = harness({ "tracker.backend": "ext" });
		send(selector, { type: "action", key: "", act: "page", value: "tools", mods: [] });
		const control = row(prefs(selector).props, "tracker.backend").control;
		if (control.k !== "choice") throw new Error(`expected a choice control, got ${control.k}`);

		expect(control.value).toBe("ext");
		expect(control.options).toEqual([
			{ value: "native", label: "Native", detail: undefined },
			{ value: "ext", label: "Ext Backend", detail: "line one line two" },
		]);
		send(selector, { type: "change", key: "", item: "tracker.backend", value: "native" });
		expect(changes).toEqual([["tracker.backend", "native"]]);
	});

	it("shows a stored runtime value that no choice offers without its control sequences", () => {
		// An id whose extension is gone since it was picked, or one typed into the settings file.
		const { selector } = harness({ "tracker.backend": "gone\x1b]0;title\x07\x1b[2J" });
		send(selector, { type: "action", key: "", act: "page", value: "tools", mods: [] });

		const { props } = prefs(selector);
		const rendered = selector.render(120).join("\n");

		expect(row(props, "tracker.backend").control).toMatchObject({ k: "choice", value: "gone" });
		expect(Bun.stripANSI(rendered)).toContain("gone");
		expect(rendered).not.toContain("\x1b]0;title");
		expect(rendered).not.toContain("\x1b[2J");
	});

	it("puts the status-line preview after its section on Appearance only", () => {
		const { selector } = harness();
		const roles = (n: NativeNode) => (n.c ?? []).map(c => ("k" in c && c.p && "role" in c.p ? c.p.role : undefined));
		expect(roles(prefs(selector).node)).toContain("omp.prefs.preview.status");
		send(selector, { type: "action", key: "", act: "page", value: "shell", mods: [] });
		const shell = prefs(selector);
		expect(shell.props.page).toBe("shell");
		expect(roles(shell.node)).not.toContain("omp.prefs.preview.status");
	});

	it("maps number-like choices to a stepper and sets the chosen step like the submenu", () => {
		const { selector, values, changes } = harness();
		send(selector, { type: "action", key: "", act: "page", value: "context", mods: [] });
		expect(row(prefs(selector).props, "compaction.thresholdPercent").control).toEqual({
			k: "number",
			value: -1,
			labels: { "-1": "Default", "50": "50%", "80": "80%" },
		});
		send(selector, { type: "change", key: "", item: "compaction.thresholdPercent", value: 50 });
		expect(values.get("compaction.thresholdPercent")).toBe(50);
		expect(changes.at(-1)).toEqual(["compaction.thresholdPercent", "50"]);
		send(selector, { type: "change", key: "", item: "compaction.thresholdPercent", value: -1 });
		expect(values.get("compaction.thresholdPercent")).toBe(-1);
		// The submenu closed after the pick, as Enter closes it.
		expect(prefs(selector).props.editing).toBeNull();
	});

	it("flips a switch through the list's change path and resets to the default with null", () => {
		const { selector, values, changes } = harness();
		send(selector, { type: "change", key: "", item: "display.colorBlind", value: true });
		expect(values.get("display.colorBlind")).toBe(true);
		expect(changes).toEqual([["display.colorBlind", true]]);
		expect(row(prefs(selector).props, "display.colorBlind").changed).toBe(true);

		send(selector, { type: "change", key: "", item: "display.colorBlind", value: null });
		expect(values.get("display.colorBlind")).toBe(false);
		expect(row(prefs(selector).props, "display.colorBlind").changed).toBeUndefined();
	});

	it("opens a choice menu, previews on hover, and reverts the preview when the menu closes", () => {
		const { selector, values, previews } = harness();
		send(selector, { type: "activate", key: "", item: "theme.dark" });
		expect(prefs(selector).props.editing).toEqual({ row: "theme.dark", option: "dark" });

		send(selector, { type: "select", key: "", item: "theme.dark=titanium" });
		expect(previews).toEqual(["titanium"]);
		expect(prefs(selector).props.editing).toEqual({ row: "theme.dark", option: "titanium" });

		send(selector, { type: "action", key: "", act: "close", value: "theme.dark", mods: [] });
		expect(prefs(selector).props.editing).toBeNull();
		expect(previews.length).toBe(2);
		expect(values.get("theme.dark")).toBe("dark");
	});

	it.each(["leave", "restore"] as const)(
		"settles theme previews before history %s without saving or new visits",
		mode => {
			const { selector, values, changes, previews } = harness();
			const parent = selector.navigationSnapshot();
			const activeTheme = getCurrentThemeName() ?? "dark";
			send(selector, { type: "activate", key: "", item: "theme.dark" });
			send(selector, { type: "select", key: "", item: "theme.dark=titanium" });
			const nested = selector.navigationSnapshot();
			const visits: string[] = [];
			selector.onNavigationVisit = page => visits.push(page);
			expect(previews).toEqual(["titanium"]);

			if (mode === "leave") {
				expect(isMenuHistoryLeaver(selector)).toBe(true);
				if (isMenuHistoryLeaver(selector)) selector.leaveMenu();
			} else selector.restoreNavigation(parent);
			expect(previews.at(-1)).toBe(activeTheme);
			expect(values.get("theme.dark")).toBe("dark");
			expect(changes).toEqual([]);
			expect(visits).toEqual([]);

			const reopened = harness().selector;
			reopened.restoreNavigation(nested);
			expect(prefs(reopened).props.editing).toEqual({ row: "theme.dark", option: "titanium" });
		},
	);

	it.each(["plain", "filtered", "remapped-filter"] as const)(
		"commits a native enum pick and closes only its menu (%s)",
		mode => {
			const previous = getKeybindings();
			if (mode === "remapped-filter") {
				setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "j" }));
			}
			try {
				let closed = 0;
				const { selector, values, changes } = harness(
					{},
					{
						// SelectList offers search only for an overflowing choice list.
						entries: ENTRIES.map(entry =>
							entry.path === "edit.mode"
								? {
										...entry,
										enumValues: [
											...entry.enumValues!,
											"custom-1",
											"custom-2",
											"custom-3",
											"custom-4",
											"custom-5",
										],
									}
								: entry,
						),
						onCancel: () => {
							closed++;
						},
					},
				);
				send(selector, { type: "action", key: "", act: "page", value: "files", mods: [] });
				send(selector, { type: "activate", key: "", item: "edit.mode" });
				expect(prefs(selector).props.editing).toEqual({ row: "edit.mode", option: "hashline" });

				if (mode !== "plain") {
					for (const key of ["/", "s", "l"]) selector.handleInput(key);
					expect(selector.navigationSnapshot()).toMatchObject({
						list: { submenu: { filterFocused: true, filterDraft: "sl" } },
					});
				}
				send(selector, { type: "select", key: "", item: "edit.mode=sloppy" });
				expect(prefs(selector).props.editing).toEqual({ row: "edit.mode", option: "sloppy" });
				expect(values.get("edit.mode")).toBe("hashline");
				expect(changes).toEqual([]);

				send(selector, { type: "change", key: "", item: "edit.mode", value: "sloppy" });
				expect(values.get("edit.mode")).toBe("sloppy");
				expect(changes).toEqual([["edit.mode", "sloppy"]]);
				expect(prefs(selector).props.editing).toBeNull();
				expect(prefs(selector).props.page).toBe("files");
				expect(closed).toBe(0);
				send(selector, { type: "action", key: "", act: "close", mods: [] });
				expect(closed).toBe(1);
			} finally {
				setKeybindings(previous);
			}
		},
	);

	it("picks a menu option like Enter in the submenu", () => {
		const { selector, values, changes } = harness();
		send(selector, { type: "change", key: "", item: "theme.dark", value: "light" });
		expect(values.get("theme.dark")).toBe("light");
		expect(changes.at(-1)).toEqual(["theme.dark", "light"]);
		expect(row(prefs(selector).props, "theme.dark").control).toMatchObject({ value: "light" });
	});

	it.each(["compaction.thresholdTokens", "roleSettings.slow.compaction.thresholdTokens"])(
		"accepts arbitrary numeric budgets and retains presets and cancellation for %s",
		path => {
			const entry: SettingsDisplayEntry = {
				path,
				type: "number",
				defaultValue: -1,
				ui: {
					tab: "context",
					label: "Token budget",
					description: "Fixed token budget",
					customInput: true,
					options: [
						{ value: "default", label: "Default" },
						{ value: "100000", label: "100K" },
					],
				},
			};
			const { selector, values } = harness({}, { entries: [entry] });
			send(selector, { type: "action", key: "", act: "page", value: "context", mods: [] });
			send(selector, { type: "change", key: "", item: path, value: "__custom_number__" });
			for (const ch of "120000") selector.handleInput(ch);
			selector.handleInput(ENTER);
			expect(values.get(path)).toBe(120000);
			send(selector, { type: "change", key: "", item: path, value: "100000" });
			expect(values.get(path)).toBe(100000);
			send(selector, { type: "change", key: "", item: path, value: "__custom_number__" });
			selector.handleInput("\x1b");
			expect(values.get(path)).toBe(100000);
			send(selector, { type: "change", key: "", item: path, value: "default" });
			expect(values.get(path)).toBe(-1);
			expect(row(prefs(selector).props, path).control).toMatchObject({ value: "default" });
		},
	);

	it("shows localized numeric validation without accepting an invalid setting", () => {
		const previous = getLocale();
		try {
			setLocale("es");
			const path = "compaction.thresholdTokens";
			const entry: SettingsDisplayEntry = {
				path,
				type: "number",
				defaultValue: -1,
				ui: {
					tab: "context",
					label: "Token budget",
					description: "Fixed token budget",
					customInput: true,
					options: [{ value: "default", label: "Default" }],
				},
			};
			const { selector, values } = harness({}, { entries: [entry] });
			send(selector, { type: "action", key: "", act: "page", value: "context", mods: [] });
			send(selector, { type: "change", key: "", item: path, value: "__custom_number__" });
			selector.handleInput("invalid");
			selector.handleInput(ENTER);
			expect(Bun.stripANSI(selector.render(180).join("\n"))).toContain("Ingresa un número finito.");
			expect(values.get(path)).toBe(-1);
			selector.handleInput("\x01");
			selector.handleInput("\x0b");
			selector.handleInput("120000");
			selector.handleInput(ENTER);
			expect(values.get(path)).toBe(120000);
		} finally {
			setLocale(previous);
		}
	});

	it("shows the text editor's draft and cursor while the keys edit it, and submits a pointer change", () => {
		const { selector, values } = harness();
		send(selector, { type: "action", key: "", act: "page", value: "shell", mods: [] });
		send(selector, { type: "activate", key: "", item: "shell.path" });
		for (const ch of "/bin/zsh") selector.handleInput(ch);
		expect(prefs(selector).props.editing).toEqual({ row: "shell.path", draft: "/bin/zsh", cursor: 8 });
		selector.handleInput(ENTER);
		expect(values.get("shell.path")).toBe("/bin/zsh");

		send(selector, { type: "change", key: "", item: "shell.path", value: "/bin/fish" });
		expect(values.get("shell.path")).toBe("/bin/fish");
		expect(prefs(selector).props.editing).toBeNull();
	});

	it("masks credential arrays in rows and drafts without saving mask glyphs", () => {
		const { selector, values } = harness({ "providers.tokens": ["private-token"] });
		send(selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		const control = row(prefs(selector).props, "providers.tokens").control;
		expect(JSON.stringify(control)).not.toContain("private-token");
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("private-token");

		send(selector, { type: "activate", key: "", item: "providers.tokens" });
		expect(prefs(selector).props.editing?.draft).toMatch(/^•+$/);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("private-token");
		selector.handleInput("\x01");
		selector.handleInput("\x0b");
		for (const character of '["replacement-token"]') selector.handleInput(character);
		expect(prefs(selector).props.editing?.draft).toMatch(/^•+$/);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("replacement-token");
		selector.handleInput(ENTER);
		expect(values.get("providers.tokens")).toEqual(["replacement-token"]);
	});

	it("applies a reordered multiselect as the submenu would", () => {
		const { selector, values, changes } = harness();
		send(selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		expect(row(prefs(selector).props, "providers.order").control).toMatchObject({
			k: "multi",
			values: ["a", "b"],
			ordered: true,
		});
		send(selector, { type: "change", key: "", item: "providers.order", value: ["c", "a"] });
		expect(values.get("providers.order")).toEqual(["c", "a"]);
		expect(changes.at(-1)).toEqual(["providers.order", ["c", "a"]]);
		expect(row(prefs(selector).props, "providers.order")).toMatchObject({
			changed: true,
			control: { values: ["c", "a"] },
		});
	});

	it("refreshes the chip row and its tab badge when a chip is toggled while the submenu is open", () => {
		const { selector, values } = harness();
		send(selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		send(selector, { type: "activate", key: "", item: "providers.order" });
		expect(prefs(selector).props.editing?.row).toBe("providers.order");

		send(selector, { type: "change", key: "", item: "providers.order", value: ["a", "c"] });
		expect(values.get("providers.order")).toEqual(["a", "c"]);
		const after = prefs(selector).props;
		expect(row(after, "providers.order")).toMatchObject({
			changed: true,
			control: { values: ["a", "c"] },
		});
		expect(after.pages.find(p => p.id === "providers")?.changed).toBe(1);
		// The user keeps working in the submenu the toggle came from.
		expect(after.editing?.row).toBe("providers.order");
		// The submenu itself took the new order, so the refresh did not come
		// from silently dropping the toggle and letting the row catch up.
		const openRows = selector
			.render(100)
			.map(line => Bun.stripANSI(line))
			.filter(line => /[0-9]\. [AC]|·  B/.test(line));
		expect(openRows.length).toBe(3);
		expect(openRows.some(line => line.includes("1. A"))).toBe(true);
		expect(openRows.some(line => line.includes("2. C"))).toBe(true);
		expect(openRows.some(line => line.includes("·  B"))).toBe(true);
	});

	it("searches across pages, grouping results by page and section, and a page click leaves the search", () => {
		const { selector } = harness();
		selector.handleInput("/");
		selector.handleInput("t");
		selector.handleInput("h");
		selector.handleInput(ENTER);
		const { props } = prefs(selector);
		expect(props.query).toBe("th");
		expect(props.sections.every(s => s.page !== undefined)).toBe(true);
		expect(props.sections.some(s => s.id === "appearance/theme")).toBe(true);

		send(selector, { type: "action", key: "", act: "page", value: "context", mods: [] });
		const after = prefs(selector).props;
		expect(after.query).toBeUndefined();
		expect(after.page).toBe("context");
	});

	it("keyboard focus follows the list selection", () => {
		const { selector } = harness();
		selector.handleInput(DOWN);
		expect(prefs(selector).props.focus).toBe("display.colorBlind");
		send(selector, { type: "select", key: "", item: "display.risky" });
		expect(prefs(selector).props.focus).toBe("display.risky");
	});

	it("navigates normal-mode rows and sections, toggles with Space, and searches only with slash", () => {
		const { selector, values } = harness();
		selector.handleInput("j");
		expect(prefs(selector).props.focus).toBe("display.colorBlind");
		selector.handleInput(" ");
		expect(values.get("display.colorBlind")).toBe(true);
		selector.handleInput("k");
		expect(prefs(selector).props.focus).toBe("theme.dark");
		const originalPage = prefs(selector).props.page;
		selector.handleInput("l");
		expect(prefs(selector).props.page).not.toBe(originalPage);
		selector.handleInput("h");
		expect(prefs(selector).props.page).toBe(originalPage);
		selector.handleInput("i");
		for (const key of "typing") selector.handleInput(key);
		expect(prefs(selector).props.query).toBeUndefined();
		selector.handleInput("/");
		selector.handleInput("color");
		expect(prefs(selector).props.query).toBe("color");
		selector.handleInput(ENTER);
		expect(prefs(selector).props.focus).toBe("display.colorBlind");
	});

	it("reserves Ctrl+A for search text and F6 for Apply outside input", () => {
		const scopes: string[] = [];
		const { selector } = harness(
			{},
			{
				onApply: async scope => {
					scopes.push(scope);
					return "Applied";
				},
			},
		);
		for (const key of ["/", "theme", "\x01", "x", "\x1b[17~"]) selector.handleInput(key);
		expect(prefs(selector).props).toMatchObject({ query: "xtheme", cursor: 1 });
		expect(scopes).toEqual([]);
		selector.handleInput(ENTER);
		selector.handleInput("\x1b[17~");
		expect(scopes).toEqual(["global"]);
	});

	it("keeps plugin search text and Apply separate", async () => {
		const scopes: string[] = [];
		const h = harness(
			{},
			{
				plugins: pluginHost([PLUGIN]),
				onApply: async scope => {
					scopes.push(scope);
					return "Applied";
				},
			},
		);
		send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
		await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
		for (const key of ["/", "hj", "\x01", "x", "\x1b[17~"]) h.selector.handleInput(key);
		expect(prefs(h.selector).props).toMatchObject({ query: "xhj", cursor: 1 });
		expect(scopes).toEqual([]);
		h.selector.handleInput(ENTER);
		h.selector.handleInput("\x1b[17~");
		expect(scopes).toEqual(["global"]);
	});

	it("keeps global-search text literal and restores its focus and selection", () => {
		const { selector } = harness();
		selector.handleInput("j");
		expect(prefs(selector).props.query).toBeUndefined();
		selector.handleInput("/");
		selector.handleInput("theme");
		selector.handleInput(ENTER);
		expect(prefs(selector).props.query).toBe("theme");
		const snapshot = selector.navigationSnapshot();
		const restored = harness().selector;
		restored.restoreNavigation(snapshot);
		expect(prefs(restored).props.query).toBe("theme");
		expect(prefs(restored).props.focus).toBe(prefs(selector).props.focus);
		expect(restored.navigationSnapshot()).toEqual(snapshot);
		restored.handleInput("/");
		restored.handleInput(" hjkl");
		expect(prefs(restored).props.query).toBe("theme hjkl");
	});

	it("previews drafts live without applying settings until the menu regains focus", () => {
		const { selector, changes } = harness();
		selector.handleInput("/");
		const initial = prefs(selector).props;
		const rows = initial.sections.flatMap(section => section.rows.map(row => row.id));
		expect(rows.length).toBeGreaterThan(1);
		for (const key of ".{1000}") selector.handleInput(key);
		for (const key of ["\x1b[D", "\t", DOWN, "\x1b[A", "\x0e", "\x10"]) selector.handleInput(key);
		const drafting = prefs(selector).props;
		expect(drafting.page).toBe(initial.page);
		expect(drafting.focus).toBeNull();
		expect(drafting.query).toBe(".{1000}");
		expect(drafting.cursor).toBe(0);
		expect(drafting.sections.flatMap(section => section.rows.map(row => row.id))).toEqual([]);
		expect(selector.navigationSnapshot()).toMatchObject({
			search: { value: ".{1000}", query: "", focused: true, cursor: 0 },
		});
		expect(changes).toEqual([]);
		selector.handleInput(ENTER);
		expect(prefs(selector).props.sections.flatMap(section => section.rows)).toEqual([]);
		expect(selector.navigationSnapshot()).toMatchObject({
			search: { value: ".{1000}", query: ".{1000}", focused: false },
		});
		selector.handleInput("\x1b");
		expect(prefs(selector).props.query).toBeUndefined();
		expect(prefs(selector).props.page).toBe("appearance");
		selector.handleInput("/");
		for (const key of "/^dark/") selector.handleInput(key);
		expect(prefs(selector).props.sections.flatMap(section => section.rows.map(row => row.id))).toEqual([
			"theme.dark",
		]);
		selector.handleInput(ENTER);
		expect(prefs(selector).props.sections.flatMap(section => section.rows.map(row => row.id))).toEqual([
			"theme.dark",
		]);
		selector.handleInput("\x1b");
		expect(prefs(selector).props.query).toBeUndefined();
		expect(row(prefs(selector).props, "display.colorBlind")).toBeDefined();
	});

	for (const sectionFocused of [false, true]) {
		for (const { name, keys } of [
			{ name: "an empty pattern", keys: ["/", "\x1b", "\x1b"] },
			{ name: "a dotted draft", keys: ["/", ".", ".", ".", "\x1b", "\x1b"] },
			{ name: "a confirmed pattern", keys: ["/", "c", "o", "l", "o", "r", ENTER, "\x1b"] },
		]) {
			it(`restores the original tab, ${sectionFocused ? "section sidebar" : "setting selection"}, and tab cycling after Esc clears ${name}`, () => {
				let closed = 0;
				const { selector, changes } = harness(
					{},
					{
						entries: [
							...ENTRIES,
							{
								path: "compaction.enabled",
								type: "boolean",
								defaultValue: true,
								ui: { tab: "context", group: "Compaction", label: "Automatic compaction", description: "" },
							},
							{
								path: "context.keepRecent",
								type: "boolean",
								defaultValue: true,
								ui: { tab: "context", group: "Retention", label: "Keep recent messages", description: "" },
							},
						],
						onCancel: () => {
							closed++;
						},
					},
				);
				for (const key of ["l", "l", "l", "j"]) selector.handleInput(key);
				expect(prefs(selector).props.page).toBe("context");
				expect(prefs(selector).props.focus).toBe("compaction.enabled");
				if (sectionFocused) {
					selector.handleInput("\t");
					selector.handleInput("j");
					expect(prefs(selector).props.focus).toBe("retention");
				}
				const before = prefs(selector).props;
				const beforeRender = selector.render(180).map(line => Bun.stripANSI(line));
				expect(before.sections.map(section => section.id)).toEqual(["compaction", "retention"]);
				expect(beforeRender.some(line => /Compaction\s+│/.test(line))).toBe(true);

				for (const key of keys) selector.handleInput(key);
				const after = prefs(selector).props;
				const afterRender = selector.render(180).map(line => Bun.stripANSI(line));
				expect(closed).toBe(0);
				expect(changes).toEqual([]);
				expect(after.query).toBeUndefined();
				expect(after.page).toBe("context");
				expect(after.sections).toEqual(before.sections);
				expect(after.sections.every(section => section.page === undefined)).toBe(true);
				expect(afterRender.join("\n")).not.toMatch(/\d+ match/);

				selector.handleInput("l");
				expect(prefs(selector).props.page).toBe("memory");
				selector.handleInput("h");
				expect(prefs(selector).props.page).toBe("context");
				expect(prefs(selector).props.sections).toEqual(before.sections);

				expect(after.focus).toBe(before.focus);
				expect(afterRender).toEqual(beforeRender);
			});
		}
	}

	it("restores headings live when a search draft is deleted, and Enter confirms empty", () => {
		let closed = 0;
		const { selector, changes } = harness(
			{},
			{
				onCancel: () => {
					closed++;
				},
			},
		);
		const before = prefs(selector).props;
		const beforeRows = selector.render(180).map(line => Bun.stripANSI(line));
		for (const key of ["/", "color", ENTER, "/", "\x01", "\x0b"]) selector.handleInput(key);
		const cleared = prefs(selector).props;
		expect(cleared.sections).toEqual(before.sections);
		expect(cleared.sections.every(section => section.page === undefined)).toBe(true);
		expect(cleared.focus).toBe(before.focus);
		expect(selector.render(180).some(line => Bun.stripANSI(line).includes("Theme"))).toBe(true);
		expect(selector.navigationSnapshot()).toMatchObject({ searchFocused: true });
		selector.handleInput(ENTER);
		expect(closed).toBe(0);
		expect(prefs(selector).props.query).toBeUndefined();
		expect(selector.render(180).map(line => Bun.stripANSI(line))).toEqual(beforeRows);
		expect(changes).toEqual([]);
		selector.handleInput("\x1b");
		expect(closed).toBe(1);
	});

	it("keeps headings while composing an empty pattern and Enter returns to the normal list", () => {
		const { selector, changes } = harness();
		const before = prefs(selector).props;
		selector.handleInput("/");
		expect(prefs(selector).props.sections).toEqual(before.sections);
		selector.handleInput(ENTER);
		expect(prefs(selector).props.query).toBeUndefined();
		expect(prefs(selector).props.sections).toEqual(before.sections);
		expect(selector.navigationSnapshot()).toMatchObject({ searching: false, searchFocused: false });
		expect(changes).toEqual([]);
	});

	it("confirms a focused search pattern with Enter without activating the matched setting", () => {
		const { selector, changes, values } = harness();
		selector.handleInput("/");
		expect(prefs(selector).props.sections.flatMap(section => section.rows)).toHaveLength(3);
		for (const key of "/^color/") selector.handleInput(key);
		expect(prefs(selector).props.query).toBe("/^color/");
		expect(prefs(selector).props.sections.flatMap(section => section.rows.map(row => row.id))).toEqual([
			"display.colorBlind",
		]);
		expect(Bun.stripANSI(selector.render(180).at(-2) ?? "")).toContain("confirm search");

		selector.handleInput(ENTER);
		const confirmed = prefs(selector).props;
		expect(confirmed.query).toBe("/^color/");
		expect(confirmed.sections.flatMap(section => section.rows.map(row => row.id))).toEqual(["display.colorBlind"]);
		expect(confirmed.focus).toBe("display.colorBlind");
		expect(confirmed.editing).toBeNull();
		expect(values.get("display.colorBlind")).toBe(false);
		expect(changes).toEqual([]);
		expect(Bun.stripANSI(selector.render(180).at(-2) ?? "")).not.toContain("confirm search");

		selector.handleInput(ENTER);
		expect(values.get("display.colorBlind")).toBe(true);
		expect(changes).toEqual([["display.colorBlind", true]]);
	});

	it("shows compressed Vim motions in the footer after confirming search", () => {
		const { selector } = harness();
		for (const key of ["/", "e", ENTER]) selector.handleInput(key);
		expect(prefs(selector).props.sections.flatMap(section => section.rows).length).toBeGreaterThan(1);
		const footer = Bun.stripANSI(selector.render(240).at(-2) ?? "");
		expect(footer).not.toContain("confirm search");
		expect(footer).toContain("hjkl");
		expect(footer).toContain("C-u d e y");
		expect(footer).toContain("? help");
		expect(footer).toContain("gg/G");
	});

	it("discards an unconfirmed global-search draft on leave and restores confirmed results", () => {
		const { selector } = harness();
		selector.handleInput("/");
		selector.handleInput("theme");
		selector.handleInput(ENTER);
		const confirmed = prefs(selector).props.sections;
		selector.handleInput("/");
		selector.handleInput(" draft");
		expect(prefs(selector).props.query).toBe("theme draft");
		expect(prefs(selector).props.sections).toEqual([]);
		selector.leaveMenu();
		expect(prefs(selector).props.query).toBe("theme");
		expect(prefs(selector).props.sections).toEqual(confirmed);
		expect(selector.navigationSnapshot()).toMatchObject({
			search: { value: "theme", query: "theme", focused: false },
		});
		const restored = harness().selector;
		restored.restoreNavigation(selector.navigationSnapshot());
		expect(prefs(restored).props.sections).toEqual(confirmed);
	});

	it("reports nested settings pages and restores them without a fresh visit", () => {
		const { selector } = harness();
		const visits: string[] = [];
		selector.onNavigationVisit = page => {
			visits.push(page);
		};
		send(selector, { type: "action", key: "", act: "page", value: "context", mods: [] });
		send(selector, { type: "action", key: "", act: "edit", value: "compaction.thresholdPercent", mods: [] });
		const snapshot = selector.navigationSnapshot();
		expect(visits.some(page => page.includes("compaction.thresholdPercent"))).toBe(true);
		const count = visits.length;
		selector.restoreNavigation(snapshot);
		expect(visits).toHaveLength(count);
		expect(selector.navigationSnapshot()).toEqual(snapshot);
	});

	it("treats root plugin h/l and Tab as contexts without history visits", async () => {
		const h = harness({}, { plugins: pluginHost([PLUGIN]) });
		const visits: string[] = [];
		h.selector.onNavigationVisit = page => {
			visits.push(page);
		};
		const pages = prefs(h.selector).props.pages;
		for (const [key, page] of [
			["l", pages[0]!.id],
			["h", pages.at(-2)!.id],
			["\t", pages[0]!.id],
		] as const) {
			send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
			await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
			h.selector.handleInput(key);
			expect(prefs(h.selector).props.page).toBe(page);
			expect(visits).toEqual([]);
		}
	});

	it("mirrors filtered plugin rows, retained query and caret, and closes the filter before the page", async () => {
		let closed = 0;
		const h = harness(
			{},
			{
				plugins: pluginHost([PLUGIN, { ...PLUGIN, name: "alpha" }]),
				onCancel: () => {
					closed++;
				},
			},
		);
		send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
		await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
		for (const key of ["/", "h", "j", "\x01", "\x1b[C"]) h.selector.handleInput(key);
		expect(prefs(h.selector).props.sections.flatMap(section => section.rows)).toHaveLength(1);
		h.selector.handleInput(ENTER);
		expect(prefs(h.selector).props).toMatchObject({
			query: "hj",
			cursor: 1,
			focus: "npm:hjkl",
			sections: [{ rows: [{ id: "npm:hjkl" }] }],
		});
		send(h.selector, { type: "action", key: "", act: "close", mods: [] });
		expect(closed).toBe(0);
		expect(h.selector.navigationSnapshot()).toMatchObject({
			plugin: { content: { filter: "", filterFocused: false, filterCursor: 0 } },
		});
		expect(prefs(h.selector).props.query).toBeUndefined();
		send(h.selector, { type: "action", key: "", act: "close", mods: [] });
		expect(closed).toBe(1);
	});

	it("restores a filtered plugin detail after async loading without a new visit", async () => {
		const plugins = pluginHost([PLUGIN]);
		const h = harness({}, { plugins });
		send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
		await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
		for (const key of ["/", "hj", ENTER]) h.selector.handleInput(key);
		send(h.selector, { type: "activate", key: "", item: "npm:hjkl" });
		await h.whenRendered(props =>
			props.sections.some(section => section.rows.some(row => row.id === "config:message")),
		);
		for (const key of ["/", "message", "\x01", "\x1b[C", "\x1b[C", ENTER]) h.selector.handleInput(key);
		expect(prefs(h.selector).props).toMatchObject({
			query: "message",
			cursor: 2,
			focus: "config:message",
			sections: [{ rows: [{ id: "config:message" }] }],
		});
		const snapshot = h.selector.navigationSnapshot();
		const restored = harness({}, { plugins });
		const visits: string[] = [];
		restored.selector.onNavigationVisit = page => {
			visits.push(page);
		};
		restored.selector.restoreNavigation(snapshot);
		await restored.whenRendered(props =>
			props.sections.some(section => section.rows.some(row => row.id === "config:message")),
		);
		expect(prefs(restored.selector).props).toMatchObject({ query: "message", cursor: 2, focus: "config:message" });
		expect(restored.selector.navigationSnapshot()).toEqual(snapshot);
		expect(visits).toEqual([]);
		restored.selector.handleInput("h");
		await restored.whenRendered(props => props.sections.some(section => section.id === "installed"));
		expect(prefs(restored.selector).props).toMatchObject({ query: "hj", cursor: 2 });
		expect(visits).toEqual([""]);
	});

	it("exits text fields and native enum menus with printable cancel and submit remaps", () => {
		const previous = getKeybindings();
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.select.cancel": "j",
				"tui.input.submit": ["s", "enter"],
				"tui.editor.deleteCharBackward": "k",
			}),
		);
		try {
			let closed = 0;
			const h = harness(
				{},
				{
					onCancel: () => {
						closed++;
					},
				},
			);
			send(h.selector, { type: "action", key: "", act: "page", value: "shell", mods: [] });
			send(h.selector, { type: "activate", key: "", item: "shell.path" });
			const literal = "j/k h l gg G / note s";
			for (const char of literal) h.selector.handleInput(char);
			expect(prefs(h.selector).props.editing?.draft).toBe(literal);
			send(h.selector, { type: "action", key: "", act: "close", mods: [] });
			expect(prefs(h.selector).props.editing).toBeNull();
			expect(h.values.get("shell.path")).toBe("");
			expect(closed).toBe(0);
			send(h.selector, { type: "action", key: "", act: "page", value: "appearance", mods: [] });
			send(h.selector, { type: "activate", key: "", item: "theme.dark" });
			expect(prefs(h.selector).props.editing?.row).toBe("theme.dark");
			send(h.selector, { type: "action", key: "", act: "close", value: "theme.dark", mods: [] });
			expect(prefs(h.selector).props.editing).toBeNull();
			expect(closed).toBe(0);
			send(h.selector, { type: "action", key: "", act: "close", mods: [] });
			expect(closed).toBe(1);
		} finally {
			setKeybindings(previous);
		}
	});

	it("closes a literal plugin field and then its enum filter/menu before the root", async () => {
		const previous = getKeybindings();
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.select.cancel": "j",
				"tui.input.submit": ["s", "enter"],
				"tui.editor.deleteCharBackward": "k",
			}),
		);
		try {
			let closed = 0;
			const h = harness(
				{},
				{
					plugins: pluginHost([PLUGIN]),
					onCancel: () => {
						closed++;
					},
				},
			);
			send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
			await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
			send(h.selector, { type: "activate", key: "", item: "npm:hjkl" });
			await h.whenRendered(props =>
				props.sections.some(section => section.rows.some(row => row.id === "config:message")),
			);
			send(h.selector, { type: "action", key: "", act: "edit", value: "config:message", mods: [] });
			for (const char of "j/k h l gg G / note s") h.selector.handleInput(char);
			expect(h.selector.navigationSnapshot()).toMatchObject({
				plugin: { content: { submenuId: "config:message", submenu: { value: "j/k h l gg G / note s" } } },
			});
			send(h.selector, { type: "action", key: "", act: "close", mods: [] });
			expect(h.selector.navigationSnapshot()).toMatchObject({ plugin: { content: { submenuId: null } } });
			expect(closed).toBe(0);
			send(h.selector, { type: "action", key: "", act: "edit", value: "config:mode", mods: [] });
			for (const key of ["/", "b", "e"]) h.selector.handleInput(key);
			send(h.selector, { type: "action", key: "", act: "close", mods: [] });
			expect(h.selector.navigationSnapshot()).toMatchObject({
				plugin: { content: { submenu: { filterFocused: true } } },
			});
			send(h.selector, { type: "action", key: "", act: "close", mods: [] });
			expect(h.selector.navigationSnapshot()).toMatchObject({
				plugin: { content: { submenuId: "config:mode", submenu: { filter: "", filterFocused: false } } },
			});
			send(h.selector, { type: "action", key: "", act: "close", value: "config:mode", mods: [] });
			expect(h.selector.navigationSnapshot()).toMatchObject({ plugin: { content: { submenuId: null } } });
			expect(closed).toBe(0);
			send(h.selector, { type: "action", key: "", act: "close", mods: [] });
			expect(closed).toBe(1);
		} finally {
			setKeybindings(previous);
		}
	});

	it("preserves multiselect cursor, query, caret and detached viewport through rebuild and restore", () => {
		const ids = Array.from({ length: 20 }, (_, index) => `v${String(index).padStart(2, "0")}`);
		const order: SettingsDisplayEntry = {
			path: "providers.order",
			type: "array",
			defaultValue: ids,
			ui: {
				tab: "providers",
				label: "Order",
				description: "",
				ordered: true,
				options: ids.map(value => ({ value, label: `Option ${value}` })),
			},
		};
		const entries = ENTRIES.map(entry => (entry.path === order.path ? order : entry));
		const h = harness({}, { entries });
		send(h.selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		send(h.selector, { type: "activate", key: "", item: order.path });
		for (const key of ["/", "option", "\x01", "\x1b[C", "\x1b[C", ENTER, "G"]) h.selector.handleInput(key);
		h.selector.render(120);
		h.selector.handleInput("\x19");
		h.selector.render(120);
		const before = h.selector.navigationSnapshot() as { list: { submenu: { list: SelectListNavigationState } } };
		expect(before.list.submenu.list).toMatchObject({
			selectedValue: "v19",
			filter: "option",
			filterCursor: 2,
			filterFocused: false,
			viewportTop: { item: 7, lineOffset: 0 },
		});
		for (const key of [" ", " ", "h"]) {
			h.selector.handleInput(key);
			expect(h.selector.navigationSnapshot()).toMatchObject({
				list: { submenu: { list: before.list.submenu.list } },
			});
		}
		expect(h.values.get(order.path)).toEqual([...ids.slice(0, 18), ids[19]!, ids[18]!]);
		const snapshot = h.selector.navigationSnapshot();
		const restored = harness({}, { entries });
		restored.selector.restoreNavigation(snapshot);
		expect(restored.selector.navigationSnapshot()).toEqual(snapshot);
		restored.selector.handleInput("h");
		expect(prefs(restored.selector).props.editing).toEqual({ row: order.path, option: "v19" });
		expect(restored.values.get(order.path)).toEqual([...ids.slice(0, 17), ids[19]!, ids[17]!, ids[18]!]);
	});

	it("restores provider parent search and makes Space/l inert on clear-all without phantom visits", () => {
		const limits: SettingsDisplayEntry = {
			path: "providers.maxInFlightRequests",
			type: "record",
			defaultValue: { acme: 3, zeta: 4 },
			ui: { tab: "providers", label: "Max In-Flight Requests", description: "" },
		};
		const providers = ["acme", ...Array.from({ length: 12 }, (_, index) => `other-${index}`), "zeta"];
		const h = harness({}, { entries: [...ENTRIES, limits], providers });
		const visits: string[] = [];
		h.selector.onNavigationVisit = page => {
			visits.push(page);
		};
		send(h.selector, { type: "action", key: "", act: "page", value: "providers", mods: [] });
		send(h.selector, { type: "activate", key: "", item: limits.path });
		for (const key of ["/", "ze", "\x01", "\x1b[C", ENTER]) h.selector.handleInput(key);
		const parent = h.selector.navigationSnapshot();
		h.selector.handleInput("l");
		expect(h.selector.navigationSnapshot()).toMatchObject({ list: { submenu: { provider: "zeta" } } });
		h.selector.handleInput("\x1b");
		expect(h.selector.navigationSnapshot()).toEqual(parent);
		for (const key of ["/", "\x01", "\x0b", ENTER, "G", " ", "l"]) h.selector.handleInput(key);
		expect(h.changes).toEqual([]);
		expect(h.values.get(limits.path)).toEqual({ acme: 3, zeta: 4 });
		const count = visits.length;
		h.selector.handleInput("\r");
		expect(h.values.get(limits.path)).toEqual({});
		expect(h.changes).toEqual([[limits.path, {}]]);
		expect(h.selector.navigationSnapshot()).toMatchObject({ list: { submenuId: null } });
		expect(visits.slice(count)).toEqual([""]);
	});

	it("keeps an in-flight plugin write blocked across tab switches and onPluginsChanged", async () => {
		const plugins = pluginHost([PLUGIN]);
		const write = Promise.withResolvers<void>();
		const changed = Promise.withResolvers<void>();
		const changedStarted = Promise.withResolvers<void>();
		plugins.manager.setEnabled = () => write.promise;
		const h = harness(
			{},
			{
				plugins,
				onPluginsChanged: () => {
					changedStarted.resolve();
					return changed.promise;
				},
			},
		);
		send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
		await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
		send(h.selector, { type: "activate", key: "", item: "npm:hjkl" });
		await h.whenRendered(props => props.sections.some(section => section.rows.some(row => row.id === "__enabled__")));
		send(h.selector, { type: "change", key: "", item: "__enabled__", value: false });
		expect(h.selector.blocksMenuHistory).toBe(true);
		send(h.selector, { type: "action", key: "", act: "page", value: "appearance", mods: [] });
		expect(h.selector.blocksMenuHistory).toBe(true);
		write.resolve();
		await changedStarted.promise;
		expect(h.selector.blocksMenuHistory).toBe(true);
		const finished = h.whenRendered(() => !h.selector.blocksMenuHistory);
		changed.resolve();
		await finished;
		expect(h.selector.blocksMenuHistory).toBe(false);
	});

	it("does not block for async plugin reloads or emit visits from a detached child", async () => {
		const plugins = pluginHost([PLUGIN]);
		const listed = Promise.withResolvers<InstalledPlugin[]>();
		let lists = 0;
		plugins.manager.list = () => (++lists === 1 ? Promise.resolve([PLUGIN]) : listed.promise);
		const lateFrame = Promise.withResolvers<void>();
		let expectLateFrame = false;
		const h = harness(
			{},
			{
				plugins,
				requestRender: () => {
					if (expectLateFrame) lateFrame.resolve();
				},
			},
		);
		const visits: string[] = [];
		h.selector.onNavigationVisit = page => {
			visits.push(page);
		};
		send(h.selector, { type: "action", key: "", act: "page", value: "plugins", mods: [] });
		expect(h.selector.blocksMenuHistory).toBe(false);
		await h.whenRendered(props => props.sections.some(section => section.id === "installed"));
		send(h.selector, { type: "activate", key: "", item: "npm:hjkl" });
		expect(h.selector.blocksMenuHistory).toBe(false);
		await h.whenRendered(props =>
			props.sections.some(section => section.rows.some(row => row.id === "config:message")),
		);
		h.selector.handleInput("h"); // parent navigation starts a read-only registry reload
		expect(h.selector.blocksMenuHistory).toBe(false);
		send(h.selector, { type: "action", key: "", act: "page", value: "appearance", mods: [] });
		const count = visits.length;
		expectLateFrame = true;
		listed.resolve([PLUGIN]);
		await lateFrame.promise;
		expect(prefs(h.selector).props.page).toBe("appearance");
		expect(h.selector.blocksMenuHistory).toBe(false);
		expect(visits).toHaveLength(count);
	});
});

it("Ctrl-G reloads the settings rows after editing and ignores repeated launches", async () => {
	const edited = Promise.withResolvers<void>();
	let opens = 0;
	let cancelled = false;
	const h = harness(
		{},
		{
			onOpenConfigFile: async () => {
				opens++;
				await edited.promise;
				h.values.set("display.colorBlind", true);
			},
			onCancel: () => {
				cancelled = true;
			},
		},
	);
	const rendered = h.whenRendered(props => row(props, "display.colorBlind").changed === true);
	h.selector.handleInput("\x07");
	h.selector.handleInput("\x07");
	expect(opens).toBe(1);
	expect(h.selector.menuHistoryBlockedReason(undefined)).toBe("Finish the external settings edit first.");
	expect(prefs(h.selector).props.lead).toContain("Finish the external settings edit first.");
	send(h.selector, { type: "action", key: "", act: "close", mods: [] });
	h.selector.handleInput("\x1b");
	expect(cancelled).toBe(false);
	edited.resolve();
	await rendered;
	expect(h.changes).toEqual([]);
	expect(h.values.get("display.colorBlind")).toBe(true);
	h.selector.handleInput("\x1b");
	expect(cancelled).toBe(true);
});

it("an existing menu Ctrl-G binding wins over opening the settings file", () => {
	const previous = getKeybindings();
	let opened = false;
	let cancelled = false;
	setKeybindings(new KeybindingsManager({ "tui.select.cancel": ["ctrl+g"] }));
	try {
		const h = harness(
			{},
			{
				onOpenConfigFile: async () => {
					opened = true;
				},
				onCancel: () => {
					cancelled = true;
				},
			},
		);
		h.selector.handleInput("\x07");
		expect(opened).toBe(false);
		expect(cancelled).toBe(true);
	} finally {
		setKeybindings(previous);
	}
});

it("Settings keeps harness actions at narrow widths and right-aligns compressed motions when wide", () => {
	const { selector } = harness({}, { onOpenConfigFile: async () => {} });
	const narrow = selector.render(40);
	const narrowText = narrow.join("\n");
	for (const action of ["change", "sections", "/ search", "close", "Ctrl+G config file", "? help"])
		expect(narrowText).toContain(action);
	expect(narrowText).not.toContain("C-u d e y");
	const wide = selector.render(180);
	const hint = wide.find(line => line.includes("hjkl gg/G C-u d e y"));
	expect(hint).toBeDefined();
	expect(visibleWidth(hint!)).toBe(180);
	expect(hint!.indexOf("change")).toBeLessThan(hint!.indexOf("hjkl"));
});

it("Settings help is modal and focused search keeps question marks literal", () => {
	let closed = false;
	const { selector } = harness(
		{},
		{
			onCancel: () => {
				closed = true;
			},
		},
	);
	selector.handleInput("?");
	expect(selector.render(80).join("\n")).toContain("Vim navigation");
	expect(selector.describe(PREFS).p?.role).toBe("omp.menu.vim-help");
	selector.handleInput("\x1b");
	expect(closed).toBe(false);
	expect(selector.render(80).join("\n")).not.toContain("Vim navigation");
	selector.handleInput("/");
	selector.handleInput("?");
	expect(selector.render(80).join("\n")).not.toContain("Vim navigation");
	expect(closed).toBe(false);
});

describe("settings global search drafts and exit", () => {
	const ESC = "\x1b";
	const PAGE_DOWN = "\x1b[6~";
	const CARD: DescribeContext = { ...PREFS, supports: feature => feature !== "prefs" };
	const ECHOES = Array.from({ length: 40 }, (_, index): SettingsDisplayEntry => ({
		path: `test.echo${index}`,
		type: "boolean",
		defaultValue: false,
		ui: { tab: "appearance", group: "Echoes", label: `Echo ${String(index).padStart(2, "0")}`, description: "" },
	}));

	beforeAll(async () => {
		const dark = await getThemeByName("dark");
		if (!dark) throw new Error("Failed to load dark theme");
		setThemeInstance(dark);
	});
	beforeEach(() => {
		setMenuSearchVimMode(false);
	});

	it("reveals the last confirmed match if End, / and Esc arrive before the next paint", () => {
		const original = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		try {
			Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
			const { selector } = harness({}, { entries: ECHOES });
			for (const key of ["/", "echo", ENTER]) selector.handleInput(key);
			expect(selector.render(120).map(Bun.stripANSI).join("\n")).not.toContain("Echo 39");

			for (const key of ["\x1b[F", "/", ESC]) selector.handleInput(key);
			expect(prefs(selector).props.focus).toBe("test.echo39");
			const rows = selector.render(120).map(Bun.stripANSI).join("\n");
			expect(rows).toContain("Echo 39");
			expect(rows).not.toContain("Echo 00");
		} finally {
			if (original) Object.defineProperty(process.stdout, "rows", original);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
	});

	it("returns to the paged result row when an emptied draft is cancelled", () => {
		const { selector } = harness({}, { entries: ECHOES });
		selector.handleInput("/");
		selector.handleInput("echo");
		selector.handleInput(ENTER);
		for (let i = 0; i < 3; i++) selector.handleInput(PAGE_DOWN);
		const before = selector.render(120);
		const selected = prefs(selector).props.focus;
		expect(selected).toMatch(/^test\.echo/);
		expect(selected).not.toBe("test.echo0");

		selector.handleInput("/");
		for (let i = 0; i < 4; i++) selector.handleInput(BACKSPACE);
		selector.render(120); // The empty draft paints the underlying tab.
		selector.handleInput(ESC); // Cancelling the draft restores the confirmed pattern.

		expect(selector.navigationSnapshot()).toMatchObject({ query: "echo", searchFocused: false });
		expect(prefs(selector).props.focus).toBe(selected);
		expect(selector.render(120)).toEqual(before);
	});

	it("seeds the full match count and selection on opening search and after clearing a draft", () => {
		const entries: SettingsDisplayEntry[] = [
			{
				path: "appearance.themeBudget0",
				type: "boolean",
				defaultValue: false,
				ui: { tab: "appearance", label: "Custom theme", description: "" },
			},
			{
				path: "files.themeBudget19",
				type: "boolean",
				defaultValue: false,
				ui: { tab: "files", label: "Theme", description: "" },
			},
		];
		const { selector } = harness({}, { entries });
		const checkBlank = () => {
			expect(selector.render(120).map(Bun.stripANSI).join("\n")).toContain("2 matches");
			expect(JSON.stringify(selector.describe(CARD))).toContain("2 matches");
			expect(prefs(selector).props.sections.flatMap(section => section.rows.map(r => r.id))).toEqual([
				"appearance.themeBudget0",
			]);
		};
		const typeQuery = () => {
			selector.handleInput("theme");
			const { props } = prefs(selector);
			// Files ranks higher, but the first row in the blank projection still matches.
			expect(props.sections[0]?.page).toBe("files");
			expect(props.focus).toBe("appearance.themeBudget0");
		};

		selector.handleInput("/");
		checkBlank();
		typeQuery();
		selector.handleInput("zzzz");
		expect(prefs(selector).props.focus).toBeNull();
		selector.handleInput("\x01"); // Ctrl+A, Ctrl+K clear the draft in one edit.
		selector.handleInput("\x0b");
		checkBlank();
		typeQuery();

		// Clearing a nonempty result set retains its selected id in the full projection.
		send(selector, { type: "select", key: "", item: "files.themeBudget19" });
		selector.handleInput("\x01");
		selector.handleInput("\x0b");
		checkBlank();
		selector.handleInput("theme");
		expect(prefs(selector).props.focus).toBe("files.themeBudget19");
	});

	it("matches everything for whitespace, including rows on other tabs", () => {
		const { selector } = harness();
		selector.handleInput("/");
		selector.handleInput(" ");
		expect(prefs(selector).props.sections.flatMap(section => section.rows)).toHaveLength(ENTRIES.length);
		expect(selector.render(120).map(Bun.stripANSI).join("\n")).toContain(`${ENTRIES.length} matches`);
		expect(JSON.stringify(selector.describe(CARD))).toContain(`${ENTRIES.length} matches`);
	});

	it("restores the confirmed selection and viewport after a draft filters the selected row away", () => {
		const { selector } = harness({}, { entries: ECHOES });
		for (const key of ["/", "echo", ENTER, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN]) selector.handleInput(key);
		const before = selector.render(120);
		const focus = prefs(selector).props.focus;
		expect(focus).not.toBe("test.echo0");
		selector.handleInput("/");
		selector.handleInput(" zzzz");
		expect(prefs(selector).props.focus).toBeNull();
		selector.render(120);
		selector.handleInput(ESC);
		expect(prefs(selector).props).toMatchObject({ query: "echo", focus });
		expect(selector.render(120)).toEqual(before);
	});

	it("shows a value changed through the search results on the returned-to tab", () => {
		const { selector, values } = harness();
		selector.handleInput("/");
		selector.handleInput("color-blind");
		selector.handleInput(ENTER);
		selector.handleInput(ENTER); // Toggle the boolean result.
		expect(values.get(COLOR_BLIND)).toBe(true);
		selector.handleInput(ESC);

		expect(selector.navigationSnapshot()).toMatchObject({ tab: "appearance", searching: false });
		expect(row(prefs(selector).props, COLOR_BLIND)).toEqual(
			row(prefs(harness({ [COLOR_BLIND]: true }).selector).props, COLOR_BLIND),
		);
	});

	it("shows the scope selected during search on the returned-to tab", () => {
		const { selector } = scopedSettings({ [COLOR_BLIND]: false }, { [COLOR_BLIND]: true });
		expect(ansiRow(selector, "Color-blind mode")).toContain("true");
		selector.handleInput("/");
		selector.handleInput("color");
		selector.handleInput(PREVIOUS_SCOPE); // Project → User
		selector.handleInput(ESC);

		expect(selector.navigationSnapshot()).toMatchObject({ scope: "global", searching: false });
		expect(ansiRow(selector, "Color-blind mode")).toContain("false");
		expect(row(prefs(selector).props, COLOR_BLIND)).toEqual(
			row(
				prefs(scopedSettings({ [COLOR_BLIND]: false }, { [COLOR_BLIND]: true }, "global").selector).props,
				COLOR_BLIND,
			),
		);
	});

	it("shows a tool registered just before search opens once search is cancelled", () => {
		const tool = (name: string): SettingsToolEntry => ({
			name,
			available: true,
			status: "Direct",
			description: `${name} tool`,
			setting: "",
		});
		let inventory = [tool("alpha_tool")];
		const { selector } = harness({}, { tools: () => inventory });
		send(selector, { type: "action", key: "", act: "page", value: "tools", mods: [] });
		const labels = () => prefs(selector).props.sections.flatMap(section => section.rows.map(r => r.label));
		expect(labels()).toContain("alpha_tool");

		inventory = [tool("alpha_tool"), tool("beta_tool")];
		selector.handleInput("/");
		selector.handleInput(ESC);

		expect(selector.navigationSnapshot()).toMatchObject({ tab: "tools", searching: false });
		expect(labels()).toContain("beta_tool");
	});
});
