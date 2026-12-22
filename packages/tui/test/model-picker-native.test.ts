import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { afterEach, beforeAll, expect, spyOn, test, beforeEach, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { TspPickerGroup, TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext, NativeChild, NativeNode } from "../src/native/node";
import { plainText } from "../src/native/spans";
import {
	ModelHubComponent,
	type HubEffortRule,
	type HubModelVariant,
	type HubModelVariantDraft,
	type ModelHubRegistry,
	type ModelHubSource,
} from "../src/overlays/model-hub";
import { buildBrowserItems, ModelBrowser, providerMark } from "../src/overlays/model-browser";
import { ModelPickerComponent, type ModelPickerOptions } from "../src/overlays/model-picker";
import { initTheme, theme } from "../src/theme";
import type { TUI } from "../src/tui";

const withPicker: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};
const withoutPicker: DescribeContext = { ...withPicker, supports: kind => kind !== "picker" };

beforeAll(async () => {
	await initTheme(false);
});

function model(provider: string, id: string, extra: Partial<Model> = {}): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
		...extra,
	} as Parameters<typeof buildModel>[0]);
}

const MODELS = [
	model("anthropic", "claude-sonnet-5-5", { int: 60 }),
	model("anthropic", "claude-opus-5"),
	model("demo", "demo"),
	model("openai", "gpt-5.6"),
	model("openai", "gpt-5.6-mini", { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
];

function source(roles: Record<string, string>, mru: string[]): ModelHubSource {
	return {
		revision: 0,
		defaultThinkingLevel: "off",
		modelProviderOrder: [],
		knownRoleIds: ["default", "smol"],
		mruOrder: mru,
		modelPerf: new Map(),
		getRoleInfo: role => ({ tag: role, name: `${role} role`, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: (value, models) => ({
			model: models.find(candidate => `${candidate.provider}/${candidate.id}` === value),
			explicitThinkingLevel: false,
		}),
		getModelRole: role => roles[role],
		disabledProviders: [],
		fallbackChains: { default: ["openai/gpt-5.6"] },
		modelRoleStorage: "global",
		cycleOrder: [],
		getProjectModelRole: () => undefined,
		getGlobalModelRole: role => roles[role],
		getModelRoleSource: () => "global",
		effortRules: [],
		permittedEfforts: () => [],
		getProjectRoleEffortSelection: () => undefined,
		getGlobalRoleEffortSelection: () => undefined,
		getRoleEffortSelection: () => undefined,
		getFallbackEffortSelection: () => undefined,
		formatModelSelector: selected => `${selected.provider}/${selected.id}`,
	};
}

function registry(models: Model[]): ModelHubRegistry {
	return {
		getError: () => undefined,
		getAvailable: () => models,
		getAll: () => models,
		authStorage: { keys: { source: () => "env" } },
		getDiscoverableProviders: () => [],
		getProviderDiscoveryState: () => undefined,
		find: (provider: string, id: string) =>
			models.find(candidate => candidate.provider === provider && candidate.id === id),
		refresh: async () => {},
		refreshProvider: async () => {},
	} as unknown as ModelHubRegistry;
}

const ui = { requestRender: () => {}, terminal: { rows: 40 } } as unknown as TUI;
const hubs: ModelHubComponent[] = [];
afterEach(() => {
	for (const hub of hubs.splice(0)) hub.dispose();
});

function openHub(
	calls: { assign: string[]; cancel: number },
	models: Model[] = MODELS,
	overrides: Partial<ModelHubSource> = {},
): ModelHubComponent {
	const hub = new ModelHubComponent(
		ui,
		{ ...source({ default: "demo/demo" }, ["demo/demo"]), ...overrides },
		registry(models),
		models.map(entry => ({ model: entry })),
		{
			onAssign: (_model, role, _level, selector) => {
				calls.assign.push(`${role}=${selector}`);
			},
			onUnassign: () => {},
			onCancel: () => {
				calls.cancel++;
			},
		},
		{ currentSelector: "demo/demo" },
	);
	hubs.push(hub);
	return hub;
}

function openQuickPicker(calls: { assign: string[]; cancel: number }, models: Model[] = MODELS): ModelPickerComponent {
	return new ModelPickerComponent(
		ui,
		source({ default: "demo/demo" }, ["demo/demo"]),
		registry(models),
		models.map(entry => ({ model: entry })),
		{
			onPick: (_model, selector) => calls.assign.push(selector),
			onPickTask: (_model, selector) => calls.assign.push(`task:${selector}`),
			onCancel: () => {
				calls.cancel++;
			},
		},
		{ currentSelector: "demo/demo", taskModeKeys: ["alt+p"] },
	);
}

function props(root: NativeNode): TspPickerProps {
	expect(root.k).toBe("picker");
	return root.p as TspPickerProps;
}

function groups(p: TspPickerProps): string[] {
	return (p.order ?? [])
		.filter((entry): entry is TspPickerGroup => typeof entry !== "string")
		.map(g => String(g.label));
}

/** A described child's prop, when the child is a node carrying it. */
function prop(child: NativeChild, name: string): unknown {
	return "k" in child && child.p ? Reflect.get(child.p, name) : undefined;
}

function titleOf(children: readonly NativeChild[] | undefined): unknown {
	const title = children?.find(child => prop(child, "role") === "omp.picker.title");
	return title ? prop(title, "text") : undefined;
}

test("the model hub describes a data-first picker when the terminal has the kind, else its generic frame", () => {
	const hub = openHub({ assign: [], cancel: 0 });
	expect(hub.nativeSheet(withPicker)).toBe(true);
	expect(hub.nativeSheet(withoutPicker)).toBe(false);
	expect(hub.describe(withoutPicker).k).not.toBe("picker");

	const root = hub.describe(withPicker);
	const p = props(root);
	// A 120-cell surface (Tern's console layout) gives the list the width: the preview sits below it.
	expect(p).toMatchObject({
		size: "lg",
		layout: "rows",
		preview: "below",
		icon: "cpu",
		title: `Models ${theme.symbol("provenance.moon")}`,
		scope: "all",
	});
	expect(p.scopes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: "roles", count: 2 }),
			expect.objectContaining({ id: "all", count: 5 }),
			expect.objectContaining({ id: "provider:anthropic", count: 2, group: "Providers" }),
			expect.objectContaining({ id: "provider:demo", count: 1, group: "Providers" }),
			expect.objectContaining({ id: "provider:openai", count: 2, group: "Providers" }),
		]),
	);
	expect(p.scopes?.find(scope => scope.id === "provider:anthropic")?.mark).toEqual({
		text: "An",
		seed: "anthropic",
		icon: "provider:anthropic",
	});
	// The recent/role block, then one group per provider.
	expect(groups(p)).toEqual(["Recent", "anthropic", "openai"]);
	expect(p.current).toEqual(["demo/demo"]);
	expect(p.total).toBe(5);
	const demo = p.items?.find(entry => entry.id === "demo/demo");
	// Model rows lead with their provider's mark too.
	expect(demo?.mark).toEqual({ text: "De", seed: "demo", icon: "provider:demo" });
	// The default role runs with thinking off (`defaultThinkingLevel`): its chip carries that level's dot.
	expect(demo?.chips).toEqual([{ text: "default", on: true, dot: "thinkingOff" }]);
	expect(p.items?.find(entry => entry.id === "anthropic/claude-sonnet-5-5")?.facts?.int).toBe("60");
	expect(p.items?.find(entry => entry.id === "openai/gpt-5.6-mini")?.badges).toEqual([
		{ text: "free", tone: "success" },
	]);
	expect(titleOf(root.c)).toBe("demo");
	// Unchanged state keeps the node.
	expect(hub.describe(withPicker)).toBe(root);
});

test("native folder scopes browse curated models and edit membership from a provider", () => {
	let folders: readonly { name: string; models: readonly string[] }[] = [
		{ name: "Review", models: ["openai/gpt-5.6"] },
	];
	const hub = openHub({ assign: [], cancel: 0 }, MODELS, {
		modelFolders: {
			get entries() {
				return folders;
			},
			save: value => {
				folders = value;
			},
		},
	});
	const picker = () => props(hub.describe(withPicker));
	const scope = (value: string) => hub.handleNativeEvent({ type: "action", key: "", act: "scope", value, mods: [] });
	const act = (action: string) => hub.handleNativeEvent({ type: "action", key: "", act: action, mods: [] });

	expect(picker().scopes).toContainEqual({
		id: "folder:Review",
		label: "Review",
		group: "Folders",
		icon: "folder",
		count: 1,
	});
	scope("folder:Review");
	expect(picker()).toMatchObject({ scope: "folder:Review", selected: "openai/gpt-5.6", total: 1 });

	scope("provider:openai");
	hub.handleNativeEvent({ type: "select", key: "", item: "openai/gpt-5.6" });
	expect(picker().actions?.find(action => action.id === "folderMembership")?.keys).toEqual(["ctrl", "alt", "a"]);
	act("folderMembership");
	expect(picker().strip?.items).toEqual([{ id: "0", label: "− Review" }]);
	act("stripApply");
	scope("folder:Review");
	expect(picker()).toMatchObject({ scope: "folder:Review", selected: null, total: 0 });
});

test.each([false, true])("pins and ages discovered models in the hub (session only: %s)", async sessionOnly => {
	const saved = vi.fn();
	const settings: ModelHubSource = {
		...source({ default: "demo/demo" }, ["demo/demo"]),
		modelFolders: { entries: [{ name: "Review", models: [] }], save: saved },
		newModelTierDays: 2,
	};
	const start = Date.UTC(2026, 10, 22, 12);
	const tier = 2 * 86_400_000;
	let now = start;
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	try {
		let notify: (() => void) | undefined;
		const sightings = new Map([
			["demo/demo", start - tier],
			["openai/gpt-5.6", start],
		]);
		const hub = new ModelHubComponent(
			ui,
			settings,
			{
				...registry(MODELS),
				getAvailable: () => MODELS.filter(model => model.provider !== "openai"),
				getModelSightings: () => sightings,
				subscribeCatalogChanges(listener) {
					notify = listener;
					return () => {
						notify = undefined;
					};
				},
			},
			[],
			{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
			{ sessionOnly },
		);
		hubs.push(hub);
		const picker = () => props(hub.describe(withPicker));
		const folders = picker().scopes?.filter(scope => scope.group === "Folders") ?? [];
		expect(folders.map(scope => scope.id)).toEqual(["newModels", "folder:Review"]);
		expect(folders[0]?.label).toEqual([
			{ t: "New models" },
			{ t: ` ${theme.symbol("provenance.moon")}`, s: "provenancePurple" },
		]);
		hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "newModels", mods: [] });
		for (const act of ["folderRename", "folderDelete", "folderClear", "folderRemove"]) {
			expect(picker().actions?.some(action => action.id === act)).toBe(false);
			hub.handleNativeEvent({ type: "action", key: "", act, mods: [] });
		}
		expect(picker().strip).toBeNull();
		expect(saved).not.toHaveBeenCalled();

		const latest = () => {
			const data = picker();
			return [...(data.itemsAdd ?? []), ...(data.items ?? [])].find(entry => entry.id === "openai/gpt-5.6");
		};
		expect(picker().order).toEqual(["openai/gpt-5.6", "demo/demo"]);
		expect(picker().columns?.at(-1)).toMatchObject({ id: "discovered", head: "Discovered" });
		expect(latest()?.facts?.discovered).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);
		expect(latest()?.label).toEqual([
			{ t: `${theme.symbol("provenance.star")} `, s: "provenanceGold" },
			{ t: "openai/gpt-5.6" },
		]);
		expect(hub.render(120).some(line => Bun.stripANSI(line).includes(String(latest()?.facts?.discovered)))).toBe(
			true,
		);
		now = start + tier;
		notify?.();
		await Promise.resolve();
		expect(latest()?.label).toMatchObject([{ s: "provenanceSilver" }, { t: "openai/gpt-5.6" }]);
		now = start + 2 * tier;
		notify?.();
		await Promise.resolve();
		expect(latest()?.label).toMatchObject([{ s: "provenanceBronze" }, { t: "openai/gpt-5.6" }]);
		expect(picker().order).toEqual(["openai/gpt-5.6"]);
		now = start + 3 * tier;
		notify?.();
		await Promise.resolve();
		expect(picker().order).toEqual([]);
		expect(picker().scopes?.find(scope => scope.id === "newModels")?.count).toBe(0);
	} finally {
		clock.mockRestore();
	}
});

test.each(["keyboard", "native"])(
	"session-only rich hub starts on recent models and picks without roles via %s",
	mode => {
		const picked: string[] = [];
		let assignments = 0;
		const hub = new ModelHubComponent(
			ui,
			source({ default: "demo/demo" }, ["openai/gpt-5.6", "demo/demo"]),
			registry(MODELS),
			MODELS.map(entry => ({ model: entry })),
			{
				onPick: (_model, selector) => {
					picked.push(selector);
				},
				onAssign: () => {
					assignments++;
				},
				onUnassign: () => {
					assignments++;
				},
				onCancel: () => {},
			},
			{ sessionOnly: true, currentSelector: "demo/demo" },
		);
		hubs.push(hub);
		const p = props(hub.describe(withPicker));
		expect(p.scope).toBe("recent");
		expect(p.scopes?.map(scope => scope.id)).toEqual([
			"recent",
			"all",
			"newModels",
			"provider:anthropic",
			"provider:demo",
			"provider:openai",
		]);
		expect(p.order).toEqual(["openai/gpt-5.6", "demo/demo"]);
		expect(p.actions?.find(action => action.id === "assign")?.label).toBe("Use for session");
		expect(hub.render(120).join("\n")).not.toContain("Effort rules");
		if (mode === "keyboard") {
			hub.handleInput("l");
			hub.handleInput("g");
			hub.handleInput("g");
			hub.handleInput("\r");
		} else {
			hub.handleNativeEvent({ type: "activate", key: "", item: "openai/gpt-5.6" });
		}
		expect(picked).toEqual(["openai/gpt-5.6"]);
		expect(assignments).toBe(0);
		expect(props(hub.describe(withPicker)).strip).toBeNull();
		hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "roles", mods: [] });
		expect(props(hub.describe(withPicker)).scope).toBe("recent");
		hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "provider:anthropic", mods: [] });
		expect(props(hub.describe(withPicker)).selected).toStartWith("anthropic/");
	},
);

test("session-only rich hub has an empty recent view before its first selection", () => {
	const hub = new ModelHubComponent(
		ui,
		source({}, []),
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{ onPick: () => {}, onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
		{ sessionOnly: true },
	);
	hubs.push(hub);
	expect(props(hub.describe(withPicker))).toMatchObject({ scope: "recent", order: [], total: 0 });
	hub.handleInput("j");
	expect(props(hub.describe(withPicker)).scope).toBe("all");
});

test("Factory Droid rows carry the base credit rate and a credit-only model is never free", () => {
	const priced = { ...model("factory-droid", "claude-opus-5"), factoryDroidCredits: 2 };
	const creditOnly = {
		...model("factory-droid", "preview-credit-model", { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }),
		factoryDroidCredits: 0.5,
	};
	const hub = openHub({ assign: [], cancel: 0 }, [...MODELS, priced, creditOnly]);
	const items = props(hub.describe(withPicker)).items ?? [];
	const row = (id: string) => items.find(entry => entry.id === `factory-droid/${id}`);
	expect(row("claude-opus-5")?.facts?.price).toBe("$3·15 2×");
	expect(row("preview-credit-model")?.facts?.price).toBe("0.5×");
	expect(row("preview-credit-model")?.badges ?? []).not.toContainEqual({ text: "free", tone: "success" });
});

test("a dated Factory Droid credit rate keeps the narrow price column to the rate alone", () => {
	const promoted = {
		...model("factory-droid", "gpt-5.6-sol"),
		factoryDroidCredits: 2,
		factoryDroidCreditCards: [
			{ effectiveFrom: Date.now() - 86_400_000, input: 1.6 },
			{ effectiveFrom: Date.parse("2099-11-22T00:00:00Z"), input: 2 },
		],
	};
	const hub = openHub({ assign: [], cancel: 0 }, [...MODELS, promoted]);
	const items = props(hub.describe(withPicker)).items ?? [];
	expect(items.find(entry => entry.id === "factory-droid/gpt-5.6-sol")?.facts?.price).toBe("$3·15 1.6×");
});

test("typing changes the order, hits, counts and head total but never the catalogue", () => {
	const hub = openHub({ assign: [], cancel: 0 });
	hub.handleInput("/");
	for (const ch of "sonnet") hub.handleInput(ch);
	hub.handleInput("\r");
	const after = props(hub.describe(withPicker));
	expect(after.query).toBe("sonnet");
	expect(after.order).toEqual(["anthropic/claude-sonnet-5-5"]);
	expect(after.hits?.["anthropic/claude-sonnet-5-5"]).toEqual([[17, 23]]);
	expect(after.total).toBe(5);
	expect(after.scopes?.find(scope => scope.id === "all")?.count).toBe(1);
	expect(after.scopes?.find(scope => scope.id === "provider:openai")?.count).toBe(0);
	expect(after.selected).toBe("anthropic/claude-sonnet-5-5");
});

test("a re-sync that moves a role patches the catalogue instead of resending it", () => {
	const models = [...MODELS, ...Array.from({ length: 30 }, (_, i) => model("bulk", `m-${i}`))];
	const roles: Record<string, string> = { default: "demo/demo" };
	const hub = new ModelHubComponent(
		ui,
		source(roles, []),
		registry(models),
		models.map(entry => ({ model: entry })),
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
		},
	);
	hubs.push(hub);
	const first = props(hub.describe(withPicker));
	expect(first.itemsAdd).toBeUndefined();

	roles.default = "openai/gpt-5.6";
	hub.refreshAfterExternalMutation();
	const moved = props(hub.describe(withPicker));
	expect(moved.items).toBe(first.items);
	expect(moved.itemsAdd?.map(row => [row.id, row.chips?.map(chip => chip.text)]).sort()).toEqual([
		["demo/demo", undefined],
		["openai/gpt-5.6", ["default"]],
	]);

	// Back to the original: the terminal kept the patch, so the reverted rows are still sent.
	roles.default = "demo/demo";
	hub.refreshAfterExternalMutation();
	const reverted = props(hub.describe(withPicker));
	expect(reverted.items).toBe(first.items);
	expect(reverted.itemsAdd?.map(row => [row.id, row.chips?.map(chip => chip.text)]).sort()).toEqual([
		["demo/demo", ["default"]],
		["openai/gpt-5.6", undefined],
	]);
});

test("pointer events drive the hub through the same paths as its keys", () => {
	const calls = { assign: [] as string[], cancel: 0 };
	const hub = openHub(calls);
	const act = (act: string, value?: string) =>
		hub.handleNativeEvent({ type: "action", key: "", act, value, mods: [] });

	hub.handleNativeEvent({ type: "select", key: "", item: "openai/gpt-5.6" });
	let p = props(hub.describe(withPicker));
	expect(p.selected).toBe("openai/gpt-5.6");
	expect(p.focus).toBe("list");
	expect(titleOf(hub.describe(withPicker).c)).toBe("gpt-5.6");

	// Activate = Enter: the role-assignment strip opens and takes the focus.
	hub.handleNativeEvent({ type: "activate", key: "", item: "openai/gpt-5.6" });
	p = props(hub.describe(withPicker));
	expect(p.focus).toBe("strip");
	expect(p.strip?.items.map(chip => chip.label).slice(0, 2)).toEqual(["default", "smol"]);
	act("strip", "1");
	// A reasoning model's role change is staged until an effort choice is committed.
	expect(calls.assign).toEqual([]);
	act("strip", "0"); // inherit thinking
	expect(calls.assign).toEqual(["smol=openai/gpt-5.6"]);

	// The kind tab and scope clicks land where alt+→ and the sidebar do.
	act("tab", "image");
	expect(props(hub.describe(withPicker)).tab).toBe("image");
	act("tab", "all");
	act("scope", "provider:openai");
	p = props(hub.describe(withPicker));
	expect(p.scope).toBe("provider:openai");
	expect(p.order?.filter(entry => typeof entry === "string")).toEqual(["openai/gpt-5.6", "openai/gpt-5.6-mini"]);
	expect(p.actions?.map(action => action.id)).toContain("refresh");

	// Roles scope: roles with their fallback chain one level deep.
	act("scope", "roles");
	p = props(hub.describe(withPicker));
	expect(p.items?.find(entry => entry.id === "fallback:default:0")).toMatchObject({
		label: "openai/gpt-5.6",
		depth: 1,
	});
	expect(p.items?.find(entry => entry.id === "role:default")?.facts).toEqual({ model: "demo/demo", thinking: "off" });
	expect(groups(p)).toContain("Model fallback chains");
	// The head's total counts the rows Tern counts as shown (fallbacks, chains, "New …" rows), so All reads no "N of M".
	expect(p.total).toBe(p.order?.filter(entry => typeof entry === "string").length);

	// Native Close clears the search without activating a model or closing the hub.
	act("scope", "all");
	hub.handleInput("/");
	hub.handleInput("x");
	act("close");
	expect(hub.navigationSnapshot().filterFocused).toBe(false);
	expect(props(hub.describe(withPicker)).query).toBe("");
	expect(calls.cancel).toBe(0);
	act("clear");
	expect(props(hub.describe(withPicker)).query).toBe("");
	act("close");
	expect(calls.cancel).toBe(1);
});

test.each(["Alt+R", "pointer Refresh"])(
	"a scoped hub does not auto-refresh a non-discoverable provider but honors %s",
	action => {
		const modelRegistry = registry(MODELS);
		const refreshProvider = spyOn(modelRegistry, "refreshProvider");
		vi.useFakeTimers();
		try {
			const hub = new ModelHubComponent(
				ui,
				source({ default: "demo/demo" }, ["demo/demo"]),
				modelRegistry,
				MODELS.map(entry => ({ model: entry })),
				{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
			);
			hubs.push(hub);
			hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "provider:openai", mods: [] });
			expect(props(hub.describe(withPicker)).scope).toBe("provider:openai");
			vi.advanceTimersByTime(1);
			expect(refreshProvider).not.toHaveBeenCalled();

			if (action === "Alt+R") hub.handleInput("\x1br");
			else hub.handleNativeEvent({ type: "action", key: "", act: "refresh", mods: [] });
			vi.advanceTimersByTime(1);
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("openai", "online", { refreshCommandCredentials: true });
		} finally {
			vi.useRealTimers();
			refreshProvider.mockRestore();
		}
	},
);

test.each(["Enter", "Right", "pointer", "native activate"])(
	"a scoped hub refreshes stale discovery only on explicit %s entry",
	action => {
		const refreshDiscoverableProviders = vi.fn(async (_providerIds: string[], _strategy: "online") => {});
		const refreshProvider = vi.fn(async () => {});
		const modelRegistry: ModelHubRegistry = {
			...registry(MODELS),
			getDiscoverableProviders: () => ["openai"],
			getProviderDiscoveryState: () => ({
				optional: false,
				status: "ok",
				fetchedAt: Date.now() - 4 * 60 * 60 * 1000,
			}),
			refreshDiscoverableProviders,
			refreshProvider,
		};
		vi.useFakeTimers();
		try {
			const hub = new ModelHubComponent(
				ui,
				source({}, []),
				modelRegistry,
				MODELS.map(entry => ({ model: entry })),
				{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
				{ initialProviderId: "openai" },
			);
			hubs.push(hub);
			vi.advanceTimersByTime(1);
			expect(refreshDiscoverableProviders).not.toHaveBeenCalled();

			const scope = "provider:openai";
			hub.handleNativeEvent({ type: "select", key: "scopes", item: scope });
			hub.handleInput("\t"); // focus swap is not explicit entry
			hub.handleInput("\t");
			vi.advanceTimersByTime(1);
			expect(refreshDiscoverableProviders).not.toHaveBeenCalled();

			switch (action) {
				case "pointer":
					hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: scope, mods: [] });
					break;
				case "native activate":
					hub.handleNativeEvent({ type: "activate", key: "scopes", item: scope });
					break;
				case "Enter":
					hub.handleInput("\r");
					break;
				case "Right":
					hub.handleInput("\x1b[C");
					break;
			}
			vi.advanceTimersByTime(1);
			expect(refreshDiscoverableProviders).toHaveBeenCalledTimes(1);
			expect(refreshDiscoverableProviders).toHaveBeenCalledWith(["openai"], "online");
			expect(refreshProvider).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	},
);

test("the Roles view picker names the active preset and ctrl+←/→ switches it", () => {
	const presets = { names: ["fast", "slow"], active: "fast" as string | undefined };
	let revision = 0;
	const switched: string[] = [];
	const base = source({ default: "demo/demo" }, []);
	const hub = new ModelHubComponent(
		ui,
		Object.defineProperty({ ...base, getModelPresets: () => presets }, "revision", { get: () => revision }),
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
			onSwitchPreset: name => {
				switched.push(name);
				presets.active = name;
				revision++;
			},
		},
	);
	hubs.push(hub);
	const subtitleText = () => {
		const subtitle = props(hub.describe(withPicker)).subtitle;
		return Array.isArray(subtitle) ? subtitle.map(part => part.t).join("") : subtitle;
	};

	hub.handleInput("\x1b[A"); // All models → Roles
	expect(subtitleText()).toStartWith("Preset fast");
	hub.handleInput("\x1b[1;5C");
	expect(switched).toEqual(["slow"]);
	expect(subtitleText()).toStartWith("Preset slow");
	hub.handleInput("\x1b[1;5D");
	expect(switched).toEqual(["slow", "fast"]);
});

const QUICK_MODELS = [
	...MODELS,
	model("demo", "demo-lite", { thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium] } }),
	model("local", "tiny", { reasoning: false }),
];

function openScopedPicker(picked: string[], options: ModelPickerOptions = {}): ModelPickerComponent {
	return new ModelPickerComponent(
		ui,
		source({ default: "demo/demo" }, ["demo/demo"]),
		registry(QUICK_MODELS),
		QUICK_MODELS.map(entry => ({ model: entry })),
		{
			onPick: (_model, selector, meta) =>
				picked.push(`session:${selector}${meta.thinkingLevel ? `:${meta.thinkingLevel}` : ""}`),
			onPickTask: (_model, selector) => picked.push(`task:${selector}`),
			onKeepThinking: level => picked.push(`keep:${level}`),
			onCancel: () => picked.push("cancel"),
		},
		{ currentSelector: "demo/demo", taskModeKeys: ["alt+p"], thinkingLevelFor: () => Effort.High, ...options },
	);
}

function quickAct(picker: ModelPickerComponent, act: string, value?: string): void {
	picker.handleNativeEvent({ type: "action", key: "", act, mods: [], ...(value !== undefined ? { value } : {}) });
}

/** Item ids the picker lists, group heads dropped. */
function rowIds(p: TspPickerProps): string[] {
	return (p.order ?? []).filter((entry): entry is string => typeof entry === "string");
}

function modelBrowserList(child: NativeChild): Extract<NativeNode, { k: "list" }> | undefined {
	if (child instanceof ModelBrowser) return modelBrowserList(child.describe());
	if (!("k" in child)) return undefined;
	if (child.k === "list" && child.p?.role === "omp.model-browser.list") return child;
	for (const nested of child.c ?? []) {
		const list = modelBrowserList(nested);
		if (list) return list;
	}
}

function expectModelListState(
	component: ModelHubComponent | ModelPickerComponent,
	copy: string,
	state?: "loading" | "error",
): void {
	const picker = props(component.describe(withPicker));
	expect(rowIds(picker)).toEqual([]);
	expect(picker.selected).toBeNull();
	expect(picker.actions?.some(action => action.id === "assign" || action.id === "folderRemove")).toBe(false);
	expect(picker.state).toBe(state);
	const message = state ? picker.message : picker.empty;
	expect(message).toEqual(expect.stringContaining(copy));
	expect(state ? picker.empty : picker.message).toBeUndefined();
	const list = modelBrowserList(component.describe(withoutPicker));
	expect(list?.c).toEqual([]);
	expect(list?.p?.selected).toBeNull();
	expect(JSON.stringify(list?.p?.empty)).toContain(copy);
	const lines = component.render(220).map(plainText);
	expect(lines.filter(line => line.includes(copy))).toHaveLength(1);
}

test("legacy Agent assignment copy only explains an empty source, not a search miss or invalid draft", () => {
	const remedy = "No models available — configure a provider in /roles first.";
	const browser = new ModelBrowser(source({}, []), { emptyText: () => remedy });
	const picks: string[] = [];
	browser.onActivate = item => picks.push(item.selector);
	expect(browser.render(220).map(plainText).join("\n")).toContain(remedy);
	expect(JSON.stringify(modelBrowserList(browser)?.p?.empty)).toContain(remedy);

	browser.setItems(buildBrowserItems([MODELS[0]]));
	browser.setQuery("no-such-model");
	expect(browser.render(220).map(plainText).join("\n")).toContain("No matching models");
	expect(JSON.stringify(modelBrowserList(browser)?.p?.empty)).not.toContain(remedy);
	browser.handleInput("\x1b");
	browser.handleInput("/");
	for (const key of "re:(") browser.handleInput(key);
	expect(browser.render(220).map(plainText).join("\n")).toMatch(/invalid/i);
	expect(modelBrowserList(browser)?.p?.selected).toBeNull();
	browser.handleNativeEvent({ type: "activate", key: "list", item: "anthropic/claude-sonnet-5-5" });
	browser.handleInput("\r");
	expect(picks).toEqual([]);
});

test("Recent shows first-use guidance only before any model was used", () => {
	for (const mru of [[], ["demo/demo"]] as const) {
		const calls: string[] = [];
		const hub = new ModelHubComponent(
			ui,
			source({}, [...mru]),
			registry(MODELS),
			[],
			{
				onPick: (_model, selector) => {
					calls.push(selector);
				},
				onAssign: () => {},
				onUnassign: () => {},
				onCancel: () => {},
			},
			{ sessionOnly: true },
		);
		hubs.push(hub);
		for (const key of "/no-such-model") hub.handleInput(key);
		hub.handleInput("\r");
		expectModelListState(hub, mru.length > 0 ? "No matching models" : "Pick a model from All models");
		hub.handleNativeEvent({ type: "activate", key: "", item: "demo/demo" });
		hub.handleInput("\r");
		expect(calls).toEqual([]);
	}
});

test("session-only Recent reports a registry load failure on first render", () => {
	const hub = new ModelHubComponent(
		ui,
		source({}, []),
		{
			...registry([]),
			getAvailable: () => {
				throw new Error("fixture catalog load failed");
			},
		},
		[],
		{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
		{ sessionOnly: true },
	);
	hubs.push(hub);
	expect(props(hub.describe(withPicker)).scope).toBe("recent");
	expectModelListState(hub, "fixture catalog load failed", "error");
});

test.each([false, true])(
	"session-only Recent exposes catalog loading and failure without usable models (has history: %s)",
	async hasHistory => {
		const pending = Promise.withResolvers<void>();
		const modelRegistry = { ...registry([]), refresh: () => pending.promise };
		const hub = new ModelHubComponent(
			ui,
			source({}, hasHistory ? ["demo/used"] : []),
			modelRegistry,
			[],
			{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
			{ sessionOnly: true },
		);
		hubs.push(hub);
		expect(props(hub.describe(withPicker)).scope).toBe("recent");
		vi.useFakeTimers();
		try {
			hub.handleNativeEvent({ type: "action", key: "", act: "refreshAll", mods: [] });
			expectModelListState(hub, "Refreshing", "loading");
			vi.advanceTimersByTime(1);
			pending.reject(new Error("fixture catalog refresh failed"));
			await pending.promise.catch(() => {});
			expectModelListState(hub, "fixture catalog refresh failed", "error");
		} finally {
			vi.useRealTimers();
		}
	},
);

test("folder scope distinguishes an empty folder, unusable members, and a search miss", () => {
	const hub = openHub({ assign: [], cancel: 0 }, MODELS, {
		modelFolders: {
			entries: [
				{ name: "Empty", models: [] },
				{ name: "Missing", models: ["demo/missing"] },
				{ name: "Review", models: ["demo/demo"] },
			],
			save: () => {},
		},
	});
	const scope = (label: string) => hub.handleNativeEvent({ type: "select", key: "scopes", item: `folder:${label}` });
	scope("Empty");
	expectModelListState(hub, "This folder is empty");
	scope("Missing");
	expectModelListState(hub, "No models in this folder are usable");
	scope("Review");
	for (const key of "/no-such-model") hub.handleInput(key);
	hub.handleInput("\r");
	expectModelListState(hub, "No matching models");
	hub.handleInput("\x1b");
	expect(rowIds(props(hub.describe(withPicker)))).toEqual(["demo/demo"]);
});

test("provider discovery distinguishes unavailable, loading, failure and successful empty", async () => {
	const pending = Promise.withResolvers<void>();
	let discovery: "idle" | "empty" = "idle";
	const modelRegistry: ModelHubRegistry = {
		...registry([]),
		getDiscoverableProviders: () => ["demo"],
		getProviderDiscoveryState: () => ({ optional: false, status: discovery }),
		refreshProvider: () => pending.promise,
	};
	const hub = new ModelHubComponent(
		ui,
		source({}, []),
		modelRegistry,
		[],
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
		},
		{ initialProviderId: "demo" },
	);
	hubs.push(hub);
	expectModelListState(hub, "has not been refreshed yet");
	vi.useFakeTimers();
	try {
		hub.handleInput("\x1br");
		expectModelListState(hub, "refreshing model list", "loading");
		vi.advanceTimersByTime(1);
		pending.reject(new Error("fixture discovery failed"));
		await pending.promise.catch(() => {});
		expectModelListState(hub, "fixture discovery failed", "error");
	} finally {
		vi.useRealTimers();
	}

	discovery = "empty";
	const refreshed = new ModelHubComponent(
		ui,
		source({}, []),
		modelRegistry,
		[],
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
		},
		{ initialProviderId: "demo" },
	);
	hubs.push(refreshed);
	expectModelListState(refreshed, "returned 0 models");
});

test("a nonblocking refresh failure never turns a usable provider or its filter miss into a catalog error", async () => {
	const pending = Promise.withResolvers<void>();
	const modelRegistry: ModelHubRegistry = { ...registry(MODELS), refreshProvider: () => pending.promise };
	const hub = new ModelHubComponent(
		ui,
		source({}, []),
		modelRegistry,
		[],
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
		},
		{ initialProviderId: "demo" },
	);
	hubs.push(hub);
	vi.useFakeTimers();
	try {
		hub.handleInput("\x1br");
		expect(rowIds(props(hub.describe(withPicker)))).toEqual(["demo/demo"]);
		for (const key of "/no-such-model") hub.handleInput(key);
		hub.handleInput("\r");
		expectModelListState(hub, "No matching models in demo");
		vi.advanceTimersByTime(1);
		pending.reject(new Error("fixture refresh failed"));
		await pending.promise.catch(() => {});
		expectModelListState(hub, "No matching models in demo");
		hub.handleInput("\x1b");
		const ready = props(hub.describe(withPicker));
		expect(rowIds(ready)).toEqual(["demo/demo"]);
		expect(JSON.stringify(ready.subtitle)).toContain("fixture refresh failed");
	} finally {
		vi.useRealTimers();
	}
});

test("compact model picker distinguishes Quick Roles misses, source emptiness, and invalid regex", () => {
	const active = openScopedPicker([], {
		quickRoles: [{ role: "default", model: MODELS[0], explicitThinkingLevel: false }],
	});
	const empty = openScopedPicker([]);
	const unavailable = openScopedPicker([], { quickRoleOrder: ["default"] });
	for (const picker of [active, empty, unavailable]) {
		for (const key of "/@no-such-role") picker.handleInput(key);
		picker.handleInput("\r");
	}
	expectModelListState(active, "No matching quick roles");
	expectModelListState(empty, "Configure quick roles in /roles");
	expectModelListState(unavailable, "No quick roles resolve to usable models");
	const picked: string[] = [];
	const picker = openScopedPicker(picked);
	for (const key of "/re:(") picker.handleInput(key);
	expectModelListState(picker, "Invalid regex", "error");
	picker.handleNativeEvent({ type: "activate", key: "", item: "demo/demo" });
	picker.handleInput("\r");
	expect(picked).toEqual([]);
	quickAct(picker, "close");
	expect(rowIds(props(picker.describe(withPicker)))).toContain("demo/demo");
});

test("compact model picker keeps a live catalog diagnostic without blocking usable rows", () => {
	let catalog: Model[] = [];
	let models: Model[] = [];
	let error: string | undefined;
	let changed: (() => void) | undefined;
	const picker = new ModelPickerComponent(
		ui,
		source({}, []),
		{
			getAll: () => catalog,
			getAvailable: () => models,
			getError: () => error,
			subscribeCatalogChanges: listener => {
				changed = listener;
				return () => {
					changed = undefined;
				};
			},
		},
		[],
		{ onPick: () => {}, onCancel: () => {} },
	);
	try {
		expectModelListState(picker, "No chat models in this catalog");
		catalog = MODELS;
		changed?.();
		expectModelListState(picker, "No chat models are usable");
		error = "catalog configuration fixture";
		changed?.();
		expectModelListState(picker, error, "error");
		models = MODELS;
		changed?.();
		const ready = props(picker.describe(withPicker));
		expect(ready.state).toBeUndefined();
		expect(rowIds(ready)).toContain("demo/demo");
		expect(JSON.stringify(ready.subtitle)).toContain(error);

		quickAct(picker, "scope", "provider:demo");
		error = undefined;
		models = MODELS.filter(entry => entry.provider !== "demo");
		changed?.();
		expect(props(picker.describe(withPicker)).scope).toBe("provider:demo");
		expectModelListState(picker, "No usable models from demo");
		picker.handleInput("\t");
		expect(rowIds(props(picker.describe(withPicker))).length).toBeGreaterThan(0);
	} finally {
		picker.dispose();
	}
});

test("the quick picker is a composer drop-up with a provider rail, a thinking slider and a task-model toggle", () => {
	const picked: string[] = [];
	const picker = openScopedPicker(picked);
	expect(picker.describe(withoutPicker).k).not.toBe("picker");
	let root = picker.describe(withPicker);
	let p = props(root);
	expect(p).toMatchObject({
		size: "md",
		anchor: "composer",
		search: "list",
		density: "snug",
		preview: "none",
		scopeStyle: "rail",
		scope: "all",
		placeholder: "Search, @ for roles…",
		selected: "demo/demo",
	});
	expect(p.title).toBeUndefined();
	expect(p.subtitle).toBeUndefined();
	expect(root.c ?? []).toEqual([]);
	// The rail lists providers only: none active is all models.
	expect(p.scopes).toEqual([
		{ id: "provider:anthropic", label: "anthropic", mark: providerMark("anthropic"), count: 2 },
		{ id: "provider:demo", label: "demo", mark: providerMark("demo"), count: 2 },
		{ id: "provider:local", label: "local", mark: providerMark("local"), count: 1 },
		{ id: "provider:openai", label: "openai", mark: providerMark("openai"), count: 2 },
	]);
	expect(groups(p)).toEqual(["Recent", "All"]);
	// No action bar: only the Task / Main toggle, drawn atop the rail.
	expect(p.actions).toEqual([
		{ id: "task", label: "Task / Main", keys: ["alt", "p"], on: false, head: true, icon: "users" },
	]);
	expect(p.level).toEqual({
		label: "Thinking",
		steps: [
			{ id: "auto", label: "Auto" },
			{ id: "off", label: "Off" },
			{ id: "minimal", label: "Min" },
			{ id: "low", label: "Low" },
			{ id: "medium", label: "Med" },
			{ id: "high", label: "High" },
			{ id: "xhigh", label: "XHigh" },
		],
		value: "high",
		detail: "demo",
		icon: "brain",
		keys: ["left", "right"],
	});

	// A model without reasoning freezes the slider at Off.
	picker.handleNativeEvent({ type: "select", key: "", item: "local/tiny" });
	expect(props(picker.describe(withPicker)).level).toMatchObject({
		steps: ["off", "minimal", "low", "medium", "high"].map(id => expect.objectContaining({ id })),
		value: "off",
		detail: "local",
		disabled: "tiny does not reason",
	});

	quickAct(picker, "task");
	root = picker.describe(withPicker);
	p = props(root);
	expect(p.placeholder).toBe("Search Task models…");
	expect(p.actions).toEqual([
		{ id: "task", label: "Task / Main", keys: ["alt", "p"], on: true, head: true, icon: "users" },
	]);
	picker.handleNativeEvent({ type: "activate", key: "", item: "openai/gpt-5.6" });
	expect(picked).toEqual(["task:openai/gpt-5.6"]);
});

test("the fullscreen session picker toggles the configured temporary Task target without editing roles", () => {
	const picked: string[] = [];
	const hub = new ModelHubComponent(
		ui,
		source({ default: "demo/demo" }, ["demo/demo", "openai/gpt-5.6"]),
		registry(MODELS),
		MODELS.map(model => ({ model })),
		{
			onPick: (_model, selector) => {
				picked.push(`session:${selector}`);
			},
			onPickTask: (_model, selector) => {
				picked.push(`task:${selector}`);
			},
			onAssign: () => {
				throw new Error("Session picker must not author roles");
			},
			onUnassign: () => {},
			onCancel: () => {},
		},
		{
			sessionOnly: true,
			currentSelector: "demo/demo",
			taskSelector: "openai/gpt-5.6",
			taskModeKeys: ["alt+t"],
		},
	);
	hubs.push(hub);
	const session = hub.navigationSnapshot();
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "provider:demo", mods: [] });
	hub.handleInput("\x1bt");
	const task = hub.navigationSnapshot();
	expect(hub.describe(withPicker).p).toMatchObject({
		title: `Task model ${theme.symbol("provenance.moon")}`,
		tone: "error",
		current: ["openai/gpt-5.6"],
		selected: "openai/gpt-5.6",
	});
	expect(hub.describe(withoutPicker).p).toMatchObject({ tone: "error" });
	expect(hub.render(120)[0]).toContain(theme.fg("error", theme.boxRound.topLeft + theme.boxRound.horizontal));
	hub.handleInput("\r");
	expect(picked).toEqual(["task:openai/gpt-5.6"]);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "provider:openai", mods: [] });
	hub.handleInput("\x1bt");
	expect(hub.describe(withPicker).p).toMatchObject({
		title: `Session model ${theme.symbol("provenance.moon")}`,
		current: ["demo/demo"],
		selected: "demo/demo",
	});
	hub.restoreNavigation(task);
	expect(hub.describe(withPicker).p).toMatchObject({
		title: `Task model ${theme.symbol("provenance.moon")}`,
		tone: "error",
	});
	hub.restoreNavigation(session);
	hub.handleNativeEvent({ type: "activate", key: "", item: "demo/demo" });
	expect(picked).toEqual(["task:openai/gpt-5.6", "session:demo/demo"]);
});

for (const kind of ["hub", "picker"] as const) {
	test(`${kind} caller synchronizes filter entry and exit with the shared browser`, () => {
		const menu =
			kind === "hub"
				? openHub({ assign: [], cancel: 0 })
				: new ModelPickerComponent(
						ui,
						source({ default: "demo/demo" }, ["demo/demo"]),
						registry(MODELS),
						MODELS.map(entry => ({ model: entry })),
						{ onPick: () => {}, onCancel: () => {} },
					);
		menu.handleInput("/");
		for (const character of "jkggG/ ") menu.handleInput(character);
		expect(props(menu.describe(withPicker)).query).toBe("jkggG/ ");
		menu.handleInput("\n");
		menu.handleInput("j");
		expect(props(menu.describe(withPicker)).query).toBe("jkggG/ ");
		menu.handleInput("/");
		menu.handleInput("x");
		expect(props(menu.describe(withPicker)).query).toBe("jkggG/ x");
	});
}

for (const kind of ["hub", "picker"] as const) {
	test(`${kind} raw search keys keep punctuation and navigation modal until confirmation`, () => {
		const calls = { assign: [] as string[], cancel: 0 };
		const models = [...MODELS, model("test", "model-1000")];
		const menu = kind === "hub" ? openHub(calls, models) : openQuickPicker(calls, models);
		const initial = props(menu.describe(withPicker));
		for (const key of "/.{1000}") menu.handleInput(key);
		for (const key of ["\x1b[A", "\x1b[B", "\t", "\x04", "\x10", "\x1b[1;5C", "\x1b[1;3C"]) menu.handleInput(key);
		let p = props(menu.describe(withPicker));
		expect(p.query).toBe(".{1000}");
		expect(p.cursor).toBe(7);
		expect(p.order).toEqual([]); // valid drafts preview matching rows immediately
		expect(p.scope).toBe(initial.scope);
		expect(p.selected).toBeNull();
		expect(p.title).toBe(initial.title);
		expect(p.tab).toBe(initial.tab);
		expect(p.actions?.find(action => action.id === "searchConfirm")?.keys).toEqual(["enter"]);
		menu.handleInput("\x1b[D");
		expect(props(menu.describe(withPicker)).cursor).toBe(6);
		menu.handleInput("\x1b[C");
		expect(props(menu.describe(withPicker)).cursor).toBe(7);
		menu.handleInput("\r");
		p = props(menu.describe(withPicker));
		expect(p.query).toBe(".{1000}");
		expect(p.order).toEqual([]);
		expect(p.selected).toBeNull();
		expect(p.actions?.some(action => action.id === "searchConfirm")).toBe(false);
		expect(calls.assign).toEqual([]);
		expect(p.strip ?? null).toBeNull();
		expect(plainText(menu.render(120).join("\n"))).not.toContain("model-1000");
		menu.handleInput("/");
		menu.handleInput("\x15");
		for (const key of "/^claude/") menu.handleInput(key);
		expect(props(menu.describe(withPicker)).order?.filter(entry => typeof entry === "string")).toEqual(
			expect.arrayContaining(["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5"]),
		);
		menu.handleInput("\r");
		p = props(menu.describe(withPicker));
		expect(p.query).toBe("/^claude/");
		const matches = p.order?.filter(entry => typeof entry === "string");
		expect(matches).toHaveLength(2);
		expect(matches).toEqual(expect.arrayContaining(["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5"]));
		if (kind === "hub") {
			expect(p.scopes?.find(scope => scope.id === "provider:anthropic")?.count).toBe(2);
			expect(p.scopes?.find(scope => scope.id === "provider:test")?.count).toBe(0);
		}
		const selected = p.selected;
		menu.handleInput("\x1b[B");
		expect(props(menu.describe(withPicker)).selected).not.toBe(selected);
		expect(calls.assign).toEqual([]);
		menu.handleInput("/");
		menu.handleInput("x");
		menu.handleInput("\x1b");
		expect(props(menu.describe(withPicker)).query).toBe("/^claude/x");
		menu.handleInput("\x1b"); // Normal-mode Escape restores the confirmed pattern
		p = props(menu.describe(withPicker));
		expect(p.query).toBe("/^claude/");
		expect(p.order?.filter(entry => typeof entry === "string")).toHaveLength(2);
		expect(calls.cancel).toBe(0);
		menu.handleInput("\x1b"); // clear the confirmed pattern before closing
		p = props(menu.describe(withPicker));
		expect(p.query).toBe("");
		expect(p.order?.filter(entry => typeof entry === "string")).toHaveLength(models.length);
		expect(calls.cancel).toBe(0);
		menu.handleInput("\x1b");
		expect(calls.cancel).toBe(1);
	});

	test(`${kind} native picker confirmation commits its search instead of activating a row`, () => {
		const calls = { assign: [] as string[], cancel: 0 };
		const menu = kind === "hub" ? openHub(calls) : openQuickPicker(calls);
		const initial = props(menu.describe(withPicker));
		for (const key of "/sonnet") menu.handleInput(key);
		const preview = props(menu.describe(withPicker));
		expect(preview.selected).toBe("anthropic/claude-sonnet-5-5");
		menu.handleNativeEvent({ type: "select", key: "", item: "openai/gpt-5.6" });
		menu.handleNativeEvent({
			type: "action",
			key: "",
			act: kind === "hub" ? "scope" : "task",
			value: "roles",
			mods: [],
		});
		expect(props(menu.describe(withPicker)).selected).toBe(preview.selected);
		expect(props(menu.describe(withPicker)).scope).toBe(initial.scope);
		expect(props(menu.describe(withPicker)).title).toBe(initial.title);
		menu.handleNativeEvent({ type: "action", key: "", act: "searchConfirm", mods: [] });
		const filtered = props(menu.describe(withPicker));
		expect(filtered.order).toEqual(["anthropic/claude-sonnet-5-5"]);
		expect(calls.assign).toEqual([]);
		expect(filtered.strip ?? null).toBeNull();
		menu.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(props(menu.describe(withPicker)).query).toBe("");
		expect(calls.cancel).toBe(0);
	});
}

test("quick role search previews its mode live but Enter only confirms without picking", () => {
	const calls = { assign: [] as string[], cancel: 0 };
	const picker = openQuickPicker(calls);
	for (const key of "/@default") picker.handleInput(key);
	let p = props(picker.describe(withPicker));
	expect(p.noun).toBe("roles");
	expect(p.order).toEqual([]);
	expect(p.query).toBe("@default");
	picker.handleInput("\t");
	// Tab inside the search neither cycles a scope nor flips the target.
	expect(props(picker.describe(withPicker))).toMatchObject({
		noun: "roles",
		query: "@default",
		placeholder: "Search, @ for roles…",
	});
	picker.handleInput("\r");
	p = props(picker.describe(withPicker));
	expect(p.noun).toBe("roles");
	expect(p.order).toEqual([]);
	expect(calls.assign).toEqual([]);
	picker.handleInput("/");
	picker.handleInput("\x03"); // explicitly clear the confirmed role query and leave editing
	expect(props(picker.describe(withPicker)).noun).toBe("models");
	expect(props(picker.describe(withPicker)).query).toBe("");
});

test("a provider search retains its scope until the operator explicitly widens it", () => {
	const calls = { assign: [] as string[], cancel: 0 };
	const hub = openHub(calls);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "provider:demo", mods: [] });
	for (const key of "/sonnet") hub.handleInput(key);
	let p = props(hub.describe(withPicker));
	expect(p.query).toBe("sonnet");
	expect(p.scope).toBe("provider:demo");
	expect(p.order).toEqual([]);
	expect(p.empty).toEqual(expect.stringContaining("No matching models in demo"));
	expect(calls).toEqual({ assign: [], cancel: 0 });
	// "sonnet" matches Anthropic outside this scope; a later keystroke can remove that match.
	hub.handleInput("z");
	expect(props(hub.describe(withPicker))).toMatchObject({ query: "sonnetz", scope: "provider:demo", order: [] });
	hub.handleInput("\x7f");
	hub.handleInput("\r");
	expect(hub.navigationSnapshot().filterFocused).toBe(false);
	expect(props(hub.describe(withPicker)).scope).toBe("provider:demo");
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "all", mods: [] });
	p = props(hub.describe(withPicker));
	expect(p.scope).toBe("all");
	expect(p.order).toEqual(["anthropic/claude-sonnet-5-5"]);
	expect(p.scopes?.find(scope => scope.id === "provider:demo")?.count).toBe(0);
	expect(calls).toEqual({ assign: [], cancel: 0 });
});

for (const scope of ["all", "roles", "effort"] as const) {
	test(`/models ${scope} previews a dots filter, confirms no matches and restores on Esc`, () => {
		const calls = { assign: [] as string[], cancel: 0 };
		const hub = openHub(calls, MODELS, {
			effortRules: [
				{ selector: "demo/first", allowed: [] },
				{ selector: "demo/needle", allowed: [] },
			],
		});
		hub.handleNativeEvent({ type: "select", key: "scopes", item: scope });
		const initial = props(hub.describe(withPicker));
		expect(initial.order?.length).toBeGreaterThan(0);
		const initialRows = initial.order?.filter((entry): entry is string => typeof entry === "string") ?? [];
		hub.handleInput("/");
		const dots = ".".repeat(12);
		for (let index = 0; index < dots.length; index++) {
			hub.handleInput(".");
			const draft = props(hub.describe(withPicker));
			expect(draft.query).toBe(dots.slice(0, index + 1));
			const rows = draft.order?.filter((entry): entry is string => typeof entry === "string") ?? [];
			expect(rows.every(row => initialRows.includes(row))).toBe(true);
			expect(draft.selected === null || rows.includes(draft.selected ?? "")).toBe(true);
			expect(hub.navigationSnapshot().filterFocused).toBe(true);
			expect(calls).toEqual({ assign: [], cancel: 0 });
		}
		expect(props(hub.describe(withPicker)).query).toBe(dots);
		expect(hub.navigationSnapshot().filterFocused).toBe(true);
		expect(props(hub.describe(withPicker)).order?.filter(entry => typeof entry === "string")).toEqual([]);
		hub.handleInput("\r");
		const confirmed = props(hub.describe(withPicker));
		expect(confirmed.query).toBe(dots);
		expect(confirmed.order?.filter(entry => typeof entry === "string")).toEqual([]);
		expect(confirmed.selected).toBeNull();
		expect(confirmed.strip).toBeNull();
		expect(hub.navigationSnapshot().filterFocused).toBe(false);
		expect(calls).toEqual({ assign: [], cancel: 0 });
		hub.handleInput("\x1b");
		const cleared = props(hub.describe(withPicker));
		expect(cleared.scope).toBe(scope);
		expect(cleared.query).toBe(scope === "roles" ? null : "");
		expect(cleared.order).toEqual(initial.order);
		expect(hub.navigationSnapshot().filterFocused).toBe(false);
		expect(calls).toEqual({ assign: [], cancel: 0 });
	});
}

for (const [scope, query] of [
	["all", "claude"],
	["roles", "default"],
	["effort", "needle"],
	["provider:anthropic", "claude"],
	["provider:demo", "demo"],
	["provider:openai", "gpt"],
] as const) {
	test(`/models ${scope} search owns arrows and Tab, then Enter leaves editing without activating`, () => {
		const calls = { assign: [] as string[], cancel: 0 };
		const hub = openHub(calls, MODELS, {
			effortRules: [
				{ selector: "demo/first", allowed: [] },
				{ selector: "demo/needle", allowed: [] },
			],
		});
		hub.handleNativeEvent({ type: "select", key: "scopes", item: scope });
		const initial = props(hub.describe(withPicker));
		hub.handleInput("/");
		for (const key of query) hub.handleInput(key);
		const preview = props(hub.describe(withPicker));
		expect(preview.order?.filter(entry => typeof entry === "string").length).toBeGreaterThan(0);
		for (const key of ["\x1b[A", "\x1b[B", "\t", "\x04", "\x1b[1;3C"]) {
			hub.handleInput(key);
			const draft = props(hub.describe(withPicker));
			expect(draft.query).toBe(query);
			expect(draft.order).toEqual(preview.order);
			expect(draft.selected).toBe(preview.selected);
			expect(draft.scope).toBe(scope);
			expect(draft.tab).toBe(initial.tab);
			expect(draft.focus).toBe("list");
			expect(hub.navigationSnapshot().filterFocused).toBe(true);
		}
		hub.handleInput("\x1b[D");
		expect(props(hub.describe(withPicker)).cursor).toBe(query.length - 1);
		hub.handleInput("\x1b[C");
		expect(props(hub.describe(withPicker)).cursor).toBe(query.length);
		hub.handleInput("\r");
		const confirmed = props(hub.describe(withPicker));
		expect(confirmed.scope).toBe(scope);
		expect(confirmed.query).toBe(query);
		expect(confirmed.order?.filter(entry => typeof entry === "string").length).toBeGreaterThan(0);
		expect(confirmed.strip).toBeNull();
		expect(confirmed.actions?.some(action => action.id === "searchConfirm")).toBe(false);
		expect(hub.navigationSnapshot().filterFocused).toBe(false);
		expect(hub.navigationSnapshot().assigning).toBeNull();
		expect(calls).toEqual({ assign: [], cancel: 0 });
		hub.handleInput("j");
		expect(props(hub.describe(withPicker)).query).toBe(query);
	});
}

test("/models confirmed pattern restores working Vim motions without activation", () => {
	const calls = { assign: [] as string[], cancel: 0 };
	const models = Array.from({ length: 40 }, (_, index) => model("test", `model-${String(index).padStart(2, "0")}`));
	const hub = openHub(calls, models);
	hub.handleInput("/");
	for (const key of "/^model-/") hub.handleInput(key);
	hub.handleInput("\r");
	hub.render(240);
	const confirmed = props(hub.describe(withPicker));
	const order = confirmed.order?.filter((entry): entry is string => typeof entry === "string") ?? [];
	expect(order).toHaveLength(models.length);
	const first = order[0];
	expect(confirmed.selected).toBe(first);
	hub.handleInput("j");
	expect(props(hub.describe(withPicker)).selected).not.toBe(first);
	hub.handleInput("k");
	expect(props(hub.describe(withPicker)).selected).toBe(first);
	hub.handleInput("\x04");
	expect(props(hub.describe(withPicker)).selected).not.toBe(first);
	hub.handleInput("\x15");
	expect(props(hub.describe(withPicker)).selected).toBe(first);
	hub.handleInput("G");
	expect(props(hub.describe(withPicker)).selected).toBe(order.at(-1));
	hub.handleInput("g");
	hub.handleInput("g");
	expect(props(hub.describe(withPicker)).selected).toBe(first);
	expect(props(hub.describe(withPicker)).query).toBe("/^model-/");
	expect(calls).toEqual({ assign: [], cancel: 0 });
});

test("a provider scope lists only its models, Tab cycles scopes, and the active provider again restores all", () => {
	const picker = openScopedPicker([]);
	const all = rowIds(props(picker.describe(withPicker)));
	expect(all).toHaveLength(QUICK_MODELS.length);

	quickAct(picker, "scope", "provider:openai");
	let p = props(picker.describe(withPicker));
	expect(p.scope).toBe("provider:openai");
	expect(rowIds(p).toSorted()).toEqual(["openai/gpt-5.6", "openai/gpt-5.6-mini"]);
	expect(p.total).toBe(2);

	// Search applies within the scope (menu navigation: `/` opens the search).
	for (const char of "/mini") picker.handleInput(char);
	const searched = props(picker.describe(withPicker));
	expect(rowIds(searched)).toEqual(["openai/gpt-5.6-mini"]);
	// The row shows the model id alone (its provider in the tooltip); the hit marks the id.
	const label = "gpt-5.6-mini";
	const row = searched.items?.find(item => item.id === "openai/gpt-5.6-mini");
	expect(row?.label).toBe(label);
	expect(row?.title?.startsWith("openai")).toBe(true);
	const [[from, to]] = searched.hits?.["openai/gpt-5.6-mini"] ?? [[0, 0]];
	expect(label.slice(from, to)).toBe("mini");
	picker.handleInput("\r"); // confirm the search before the Clear action
	quickAct(picker, "clear");

	quickAct(picker, "scope", "provider:openai");
	p = props(picker.describe(withPicker));
	expect(p.scope).toBe("all");
	expect(rowIds(p).toSorted()).toEqual(all.toSorted());

	picker.handleInput("\t");
	expect(props(picker.describe(withPicker)).scope).toBe("provider:anthropic");
	picker.handleInput("\x1b[Z");
	picker.handleInput("\x1b[Z");
	expect(props(picker.describe(withPicker)).scope).toBe("provider:openai");

	// `@` quick roles drop the scopes and come back to All.
	picker.handleInput("/");
	picker.handleInput("@");
	expect(props(picker.describe(withPicker)).scopes).toBeUndefined();
	picker.handleInput("\x7f");
	expect(props(picker.describe(withPicker)).scope).toBe("all");
});

test("←/→ and the slider set the thinking level a pick applies, clamped to the picked model", () => {
	const picked: string[] = [];
	const picker = openScopedPicker(picked);
	const level = () => props(picker.describe(withPicker)).level;

	// Untouched, a pick leaves the level to the host.
	picker.handleInput("\r");
	expect(picked).toEqual(["session:demo/demo"]);

	picker.handleInput("\x1b[C"); // →
	expect(level()?.value).toBe("xhigh");
	picker.handleInput("\x1b[C"); // stops at the top step
	expect(level()?.value).toBe("xhigh");
	picker.handleInput("\x1b[D"); // ←
	picker.handleInput("\x1b[D");
	expect(level()?.value).toBe("medium");
	quickAct(picker, "level", "low");
	expect(level()?.value).toBe("low");
	quickAct(picker, "level", "bogus");
	expect(level()?.value).toBe("low");
	picker.handleInput("\r");
	expect(picked.at(-1)).toBe("session:demo/demo:low");

	// The pending level clamps to the highlighted model's ladder.
	quickAct(picker, "level", "xhigh");
	picker.handleNativeEvent({ type: "select", key: "", item: "demo/demo-lite" });
	expect(level()?.value).toBe("medium");
	picker.handleNativeEvent({ type: "activate", key: "", item: "demo/demo-lite" });
	expect(picked.at(-1)).toBe("session:demo/demo-lite:medium");

	// A model without reasoning gets no level.
	picker.handleNativeEvent({ type: "activate", key: "", item: "local/tiny" });
	expect(picked.at(-1)).toBe("session:local/tiny");
});

test("Esc keeps a level moved on the current model's row and drops one moved elsewhere", () => {
	const picked: string[] = [];
	const picker = openScopedPicker(picked);

	// Untouched: Esc only closes.
	picker.handleInput("\x1b");
	expect(picked).toEqual(["cancel"]);

	picker.handleInput("\x1b[D"); // ← on demo/demo (current)
	picker.handleInput("\x1b");
	expect(picked.slice(1)).toEqual(["keep:medium", "cancel"]);

	// Moved while another model is highlighted: Esc leaves the session's level alone.
	const other = openScopedPicker(picked);
	picked.length = 0;
	other.handleNativeEvent({ type: "select", key: "", item: "demo/demo-lite" });
	quickAct(other, "level", "low");
	other.handleInput("\x1b");
	expect(picked).toEqual(["cancel"]);
});

test("the thinking slider is session-only: none in task mode or among quick roles", () => {
	const picker = openScopedPicker([]);
	expect(props(picker.describe(withPicker)).level).not.toBeNull();
	quickAct(picker, "task");
	expect(props(picker.describe(withPicker)).level).toBeNull();
	quickAct(picker, "task");
	for (const key of "/@\r") picker.handleInput(key); // search `@`, confirmed: the quick roles list
	const p = props(picker.describe(withPicker));
	expect(p.level).toBeNull();
	expect(p.scopes).toBeUndefined();
	expect(p.actions).toEqual([]);
});

test("shows a non-default service tier's own speed aggregate", () => {
	const perf = new Map([
		["openai/gpt-5.6", { samples: 4, tps: 25, ttftMs: 500 }],
		["openai/gpt-5.6@ultrafast", { samples: 2, tps: 300, ttftMs: 120 }],
		["anthropic/claude-opus-5", { samples: 3, tps: 40, ttftMs: 300 }],
		["openai/gpt-5.6-mini@priority", { samples: 1, tps: 90, ttftMs: 200 }],
	]);
	const hub = new ModelHubComponent(
		ui,
		{
			...source({ default: "demo/demo" }, ["demo/demo"]),
			modelPerf: perf,
			serviceTierFor: model => (model.provider === "openai" ? "ultrafast" : undefined),
		},
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
		{ currentSelector: "demo/demo" },
	);
	hubs.push(hub);
	const items = props(hub.describe(withPicker)).items ?? [];
	const speed = (id: string) => items.find(entry => entry.id === id)?.facts?.speed;
	// The tier the host would send wins over the standard aggregate.
	expect(speed("openai/gpt-5.6")).toBe("300 ultrafast");
	// No tier configured for the family: the standard aggregate, unlabeled.
	expect(speed("anthropic/claude-opus-5")).toBe("40");
	// Only a tier aggregate exists: show it rather than nothing.
	expect(speed("openai/gpt-5.6-mini")).toBe("90 priority");
});

test("quick picker keeps literal search separate from navigation and restores its target", () => {
	const picked: string[] = [];
	const picker = new ModelPickerComponent(
		ui,
		source({}, []),
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{
			onPick: (_model, selector) => picked.push(`session:${selector}`),
			onPickTask: (_model, selector) => picked.push(`task:${selector}`),
			onCancel: () => {},
		},
		{ currentSelector: "demo/demo", taskSelector: "openai/gpt-5.6", taskModeKeys: ["alt+p"] },
	);
	picker.handleInput("i");
	expect(props(picker.describe(withPicker)).query).toBe("");
	picker.handleInput("G");
	const selected = props(picker.describe(withPicker)).selected;
	picker.handleInput("\x05");
	expect(props(picker.describe(withPicker)).selected).toBe(selected);
	picker.handleInput("/");
	for (const key of "hjklg/ ") picker.handleInput(key);
	expect(props(picker.describe(withPicker)).query).toBe("hjklg/ ");
	picker.handleInput("\x1b");
	picker.handleInput("\x1b"); // leave Normal search before invoking navigation actions
	picker.handleNativeEvent({ type: "action", key: "", act: "clear", mods: [] });
	const session = picker.navigationSnapshot();
	// Tab is the provider scope; the task-mode key flips the target.
	picker.handleInput("\x1bp");
	expect(props(picker.describe(withPicker)).placeholder).toBe("Search Task models…");
	const task = picker.navigationSnapshot();
	picker.restoreNavigation(session);
	expect(props(picker.describe(withPicker)).placeholder).toBe("Search, @ for roles…");
	picker.restoreNavigation(task);
	expect(picker.navigationSnapshot()).toEqual(task);
	picker.handleInput(" ");
	expect(picked).toEqual(["task:openai/gpt-5.6"]);
});

test("native model hub exposes effort rules above providers and navigates its editor", () => {
	const hub = openHub({ assign: [], cancel: 0 });
	const scopes = props(hub.describe(withPicker)).scopes?.map(scope => scope.id) ?? [];
	expect(scopes.indexOf("effort")).toBeLessThan(scopes.indexOf("provider:anthropic"));
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "effort", mods: [] });
	expect(props(hub.describe(withPicker)).order).toEqual(["effort:0", "effort:1"]);
	hub.handleInput("l");
	hub.handleInput("G");
	expect(props(hub.describe(withPicker)).selected).toBe("effort:1");
	hub.handleInput(" ");
	for (const key of "re:demo/.*") hub.handleInput(key);
	const draft = hub.navigationSnapshot();
	expect(draft.strip?.kind).toBe("pattern");
	hub.handleInput("\r");
	expect(hub.navigationSnapshot().strip?.kind).toBe("effortLevels");
	hub.handleInput("\x1b");
	let pattern = hub.navigationSnapshot().strip;
	if (pattern?.kind !== "pattern") throw new Error("expected parent pattern editor");
	expect(pattern.input.getValue()).toBe("re:demo/.*");
	hub.handleInput("\x1b"); // Field focus leaves before the page.
	pattern = hub.navigationSnapshot().strip;
	if (pattern?.kind !== "pattern") throw new Error("expected defocused pattern editor");
	expect(pattern.input.focused).toBe(false);
	hub.handleInput("/");
	pattern = hub.navigationSnapshot().strip;
	if (pattern?.kind !== "pattern") throw new Error("expected refocused pattern editor");
	expect(pattern.input.focused).toBe(true);
	expect(pattern.input.getValue()).toBe("re:demo/.*");
	hub.handleInput("\x1b");
	hub.handleInput("\x1b");
	expect(hub.navigationSnapshot().strip).toBeNull();
	expect(hub.navigationSnapshot().entry).toBe("effort");
	hub.restoreNavigation(draft);
	pattern = hub.navigationSnapshot().strip;
	if (pattern?.kind !== "pattern") throw new Error("expected restored pattern editor");
	expect(pattern.input.getValue()).toBe("re:demo/.*");
});

test("hub context switches do not create visits; nested selectors and effort choices do", () => {
	const calls = { assign: [] as string[], cancel: 0 };
	const hub = openHub(calls);
	const visits: string[] = [];
	hub.onNavigationVisit = page => {
		visits.push(page);
	};
	hub.handleInput("k"); // All → Roles is a context, not a nested page.
	hub.handleInput("l");
	const parent = hub.navigationSnapshot();
	expect(visits).toEqual([]);
	hub.handleInput(" ");
	expect(visits).toHaveLength(1);
	let strip = hub.navigationSnapshot().strip;
	if (strip?.kind !== "selectorChoice") throw new Error("expected selector choice");
	expect(strip.index).toBe(0);
	hub.handleInput("j");
	strip = hub.navigationSnapshot().strip;
	if (strip?.kind !== "selectorChoice") throw new Error("expected selector choice");
	expect(strip.index).toBe(1);
	expect(visits).toHaveLength(1);
	hub.handleInput("h"); // Leave chips without committing, switch to scopes.
	expect(hub.navigationSnapshot().strip).toBeNull();
	expect(hub.navigationSnapshot().focus).toBe("scope");
	expect(visits.at(-1)).toBe("");
	expect(calls.assign).toEqual([]);
	hub.restoreNavigation(parent);
	const visitCount = visits.length;
	hub.handleInput("\r");
	hub.handleInput(" "); // Exact-model selector, then model assignment.
	expect(hub.navigationSnapshot().assigning?.kind).toBe("role");
	hub.handleNativeEvent({ type: "activate", key: "", item: "openai/gpt-5.6" });
	strip = hub.navigationSnapshot().strip;
	if (strip?.kind !== "thinking") throw new Error("expected effort chooser");
	hub.handleInput("g");
	hub.handleInput("g");
	hub.handleInput("l");
	strip = hub.navigationSnapshot().strip;
	if (strip?.kind !== "thinking") throw new Error("expected effort chooser");
	expect(strip.index).toBe(1);
	expect(hub.navigationSnapshot().focus).toBe("list");
	hub.handleInput("h");
	strip = hub.navigationSnapshot().strip;
	if (strip?.kind !== "thinking") throw new Error("expected effort chooser");
	expect(strip.index).toBe(0);
	expect(calls.assign).toEqual([]);
	expect(visits.length).toBeGreaterThan(visitCount);
	hub.handleInput("\x1b");
	expect(hub.navigationSnapshot().assigning?.kind).toBe("role");
	hub.handleInput("\x1b");
	expect(hub.navigationSnapshot().strip?.kind).toBe("selectorChoice");
	hub.handleInput("\x1b");
	expect(hub.navigationSnapshot().strip).toBeNull();
	expect(hub.navigationSnapshot().assigning).toBeNull();
	expect(calls.cancel).toBe(0);
	hub.handleInput("\x1b");
	expect(calls.cancel).toBe(1);
});

test("root-role yank includes configured fallbacks when pasted onto another role", () => {
	const chains: Record<string, string[]> = { default: ["openai/gpt-5.6"] };
	const hub = new ModelHubComponent(
		ui,
		{ ...source({ default: "demo/demo" }, []), fallbackChains: chains },
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
			onFallbackChainChange: (role, chain) => {
				chains[role] = chain;
			},
		},
	);
	hubs.push(hub);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "roles", mods: [] });
	hub.handleInput("y");
	hub.handleNativeEvent({ type: "select", key: "", item: "role:smol" });
	hub.handleInput("p");
	expect(chains.smol).toEqual(["demo/demo", "openai/gpt-5.6"]);
});

test("effort rules share paging, jumps and independent viewport scrolling", () => {
	const rules = Array.from({ length: 50 }, (_, index) => ({ selector: `demo/model-${index}`, allowed: [] }));
	const hub = new ModelHubComponent(
		ui,
		{ ...source({}, []), effortRules: rules },
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{ onAssign: () => {}, onUnassign: () => {}, onCancel: () => {} },
	);
	hubs.push(hub);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "effort", mods: [] });
	hub.render(120);
	hub.handleInput("\x04");
	const half = hub.navigationSnapshot().effortIndex;
	expect(half).toBeGreaterThan(0);
	hub.handleInput("\x1b[6~");
	expect(hub.navigationSnapshot().effortIndex).toBeGreaterThan(half);
	hub.handleInput("G");
	expect(hub.navigationSnapshot().effortIndex).toBe(51);
	hub.handleInput("j");
	expect(hub.navigationSnapshot().effortIndex).toBe(51);
	hub.handleInput("g");
	hub.handleInput("g");
	hub.render(120);
	const first = hub.navigationSnapshot();
	hub.handleInput("\x05");
	hub.render(120);
	expect(hub.navigationSnapshot().effortIndex).toBe(first.effortIndex);
	expect(hub.navigationSnapshot().effortTop).toEqual({ item: (first.effortTop?.item ?? 0) + 1, lineOffset: 0 });
	hub.handleInput("\x19");
	hub.render(120);
	expect(hub.navigationSnapshot().effortTop).toEqual(first.effortTop);
});

test("Roles, models and effort rules keep separate confirmed queries while switching panes", () => {
	const hub = openHub({ assign: [], cancel: 0 }, MODELS, {
		effortRules: [
			{ selector: "demo/first", allowed: [] },
			{ selector: "demo/needle", allowed: [] },
		],
	});
	hub.handleInput("/");
	for (const key of "sonnet") hub.handleInput(key);
	hub.handleInput("\n");
	hub.handleInput("h");
	hub.handleInput("g");
	hub.handleInput("g");
	expect(props(hub.describe(withPicker)).scope).toBe("roles");
	hub.handleInput("l");
	hub.handleInput("/");
	for (const key of "default") hub.handleInput(key);
	hub.handleInput("\n");
	expect(props(hub.describe(withPicker)).query).toBe("default");
	hub.handleInput("h");
	hub.handleInput("j");
	expect(props(hub.describe(withPicker)).scope).toBe("all");
	expect(props(hub.describe(withPicker)).query).toBe("sonnet");
	hub.handleInput("j");
	expect(props(hub.describe(withPicker)).scope).toBe("effort");
	expect(props(hub.describe(withPicker)).query).toBe("");
	const unfiltered = props(hub.describe(withPicker)).order;
	hub.handleInput("/");
	for (const key of "needle") hub.handleInput(key);
	expect(props(hub.describe(withPicker)).query).toBe("needle");
	expect(props(hub.describe(withPicker)).order).toEqual(["effort:1"]);
	expect(hub.navigationSnapshot().effortQuery).toBe("needle");
	hub.handleInput("\r");
	expect(props(hub.describe(withPicker)).scope).toBe("effort");
	expect(props(hub.describe(withPicker)).order).toEqual(["effort:1"]);
	expect(hub.navigationSnapshot().filterFocused).toBe(false);
	expect(hub.navigationSnapshot().strip).toBeNull();
	expect(hub.navigationSnapshot().browser.query).toBe("sonnet");
	expect(hub.navigationSnapshot().rolesQuery).toBe("default");
	expect(hub.navigationSnapshot().effortQuery).toBe("needle");
	hub.handleInput("h");
	hub.handleInput("k");
	expect(props(hub.describe(withPicker)).scope).toBe("all");
	expect(props(hub.describe(withPicker)).query).toBe("sonnet");
	hub.handleInput("k");
	expect(props(hub.describe(withPicker)).scope).toBe("roles");
	expect(props(hub.describe(withPicker)).query).toBe("default");
	hub.handleInput("j");
	hub.handleInput("j");
	expect(props(hub.describe(withPicker)).scope).toBe("effort");
	expect(props(hub.describe(withPicker)).query).toBe("needle");
	hub.handleInput("\x1b");
	expect(props(hub.describe(withPicker)).query).toBe("");
	expect(props(hub.describe(withPicker)).order).toEqual(unfiltered);
	expect(hub.navigationSnapshot().browser.query).toBe("sonnet");
	expect(hub.navigationSnapshot().rolesQuery).toBe("default");
});

test("Roles hides its clear hint and ignores stale clear actions after a confirmed miss", () => {
	const unassign = vi.fn();
	const hub = new ModelHubComponent(
		ui,
		source({ default: "demo/demo" }, []),
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{ onAssign: () => {}, onUnassign: unassign, onCancel: () => {} },
	);
	hubs.push(hub);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "roles", mods: [] });
	hub.handleNativeEvent({ type: "select", key: "", item: "role:default" });
	expect(hub.render(220).map(plainText).join("\n")).toContain("x clear");
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).toContain("x clear");
	for (const key of "/re:.*(") hub.handleInput(key);
	expect(props(hub.describe(withPicker))).toMatchObject({ state: "error", order: [], selected: null });
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).not.toContain("x clear");
	hub.handleNativeEvent({ type: "action", key: "", act: "roles:clear", mods: [] });
	expect(unassign).not.toHaveBeenCalled();
	hub.handleInput("\x03");
	for (const key of "/no-such-role") hub.handleInput(key);
	hub.handleInput("\r");
	expect(props(hub.describe(withPicker))).toMatchObject({ order: [], selected: null });
	expect(hub.render(220).map(plainText).join("\n")).not.toContain("x clear");
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).not.toContain("x clear");
	hub.handleInput("x");
	hub.handleNativeEvent({ type: "action", key: "", act: "roles:clear", mods: [] });
	expect(unassign).not.toHaveBeenCalled();
});

test("effort rule search stays in section and destructive actions target the filtered source row", () => {
	let rules: HubEffortRule[] = [
		{ selector: "demo/first", allowed: [] },
		{ selector: "demo/needle", allowed: [] },
	];
	const hub = new ModelHubComponent(
		ui,
		{
			...source({}, []),
			get effortRules() {
				return rules;
			},
		},
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{
			onAssign: () => {},
			onUnassign: () => {},
			onCancel: () => {},
			onEffortRulesChange: next => {
				rules = next;
			},
		},
	);
	hubs.push(hub);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "effort", mods: [] });
	hub.handleInput("/");
	for (const key of "needle") hub.handleInput(key);
	expect(props(hub.describe(withPicker)).order).toEqual(["effort:1"]);
	hub.handleInput("\n");
	let p = props(hub.describe(withPicker));
	expect(p.scope).toBe("effort");
	expect(p.query).toBe("needle");
	expect(p.order).toEqual(["effort:1"]);
	expect(p.selected).toBe("effort:1");
	expect(hub.render(220).map(plainText).join("\n")).toContain("x remove");
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).toContain("x remove");
	const filtered = hub.navigationSnapshot();
	hub.handleInput("\x1b");
	for (const key of "/re:.*(") hub.handleInput(key);
	expect(props(hub.describe(withPicker))).toMatchObject({ state: "error", order: [], selected: null });
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).not.toContain("x remove");
	hub.handleNativeEvent({ type: "action", key: "", act: "effort:remove", mods: [] });
	expect(rules.map(rule => rule.selector)).toEqual(["demo/first", "demo/needle"]);
	hub.handleInput("\x03");
	rules = rules.toReversed();
	hub.restoreNavigation(filtered);
	expect(props(hub.describe(withPicker)).selected).toBe("effort:0");
	hub.handleInput("x");
	expect(rules.map(rule => rule.selector)).toEqual(["demo/first"]);
	p = props(hub.describe(withPicker));
	expect(p.order).toEqual([]);
	expect(p.selected).toBeNull();
	expect(hub.render(220).map(plainText).join("\n")).not.toContain("x remove");
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).not.toContain("x remove");
	hub.handleNativeEvent({ type: "action", key: "", act: "effort:remove", mods: [] });
	hub.restoreNavigation(filtered);
	expect(rules.map(rule => rule.selector)).toEqual(["demo/first"]);
	expect(props(hub.describe(withPicker)).query).toBe("needle");
	hub.handleNativeEvent({ type: "action", key: "", act: "clear", mods: [] });
	expect(props(hub.describe(withPicker)).order).toContain("effort:0");
	hub.handleNativeEvent({ type: "select", key: "", item: "effort:1" });
	expect(props(hub.describe(withPicker)).selected).toBe("effort:1"); // Add exact, not a saved rule.
	expect(hub.render(220).map(plainText).join("\n")).not.toContain("x remove");
	expect(JSON.stringify(hub.describe(withoutPicker).c?.at(-1))).not.toContain("x remove");
});

test("provider navigation counts ignore the retained All-models query outside All", () => {
	const hub = openHub({ assign: [], cancel: 0 });
	hub.handleInput("/");
	for (const key of "sonnet") hub.handleInput(key);
	hub.handleInput("\n");
	expect(props(hub.describe(withPicker)).scopes?.find(scope => scope.id === "provider:openai")?.count).toBe(0);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "roles", mods: [] });
	expect(props(hub.describe(withPicker)).scopes?.find(scope => scope.id === "provider:openai")?.count).toBe(2);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "provider:anthropic", mods: [] });
	let p = props(hub.describe(withPicker));
	expect(p.scopes?.find(scope => scope.id === "provider:anthropic")?.count).toBe(2);
	expect(p.scopes?.find(scope => scope.id === "provider:openai")?.count).toBe(2);
	hub.handleInput("h");
	hub.handleInput("G");
	expect(props(hub.describe(withPicker)).scope).toBe("provider:openai");
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "all", mods: [] });
	p = props(hub.describe(withPicker));
	expect(p.query).toBe("sonnet");
	expect(p.scopes?.find(scope => scope.id === "provider:openai")?.count).toBe(0);
});

test("native Close leaves each model-hub search field before closing", () => {
	for (const scope of ["all", "roles", "effort"]) {
		const calls = { assign: [] as string[], cancel: 0 };
		const hub = openHub(calls);
		hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: scope, mods: [] });
		hub.handleInput("/");
		for (const char of "jkl") hub.handleInput(char);
		hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(hub.navigationSnapshot().filterFocused).toBe(false);
		expect(calls.cancel).toBe(0);
		expect(props(hub.describe(withPicker)).query).toBe(scope === "roles" ? null : "");
		hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(calls.cancel).toBe(1);
		expect(calls.assign).toEqual([]);
	}
});

test("native Close leaves a text field before returning to its immediate strip parent", () => {
	const calls = { assign: [] as string[], cancel: 0 };
	const hub = openHub(calls);
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "effort", mods: [] });
	hub.handleInput("l");
	hub.handleInput("G");
	hub.handleInput(" ");
	for (const char of "re:demo/.*") hub.handleInput(char);
	hub.handleInput("\r");
	expect(hub.navigationSnapshot().strip?.kind).toBe("effortLevels");
	hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
	expect(hub.navigationSnapshot().strip?.kind).toBe("pattern");
	hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
	const pattern = hub.navigationSnapshot().strip;
	if (pattern?.kind !== "pattern") throw new Error("expected defocused pattern");
	expect(pattern.input.focused).toBe(false);
	expect(pattern.input.getValue()).toBe("re:demo/.*");
	hub.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
	expect(hub.navigationSnapshot().strip).toBeNull();
	expect(hub.navigationSnapshot().entry).toBe("effort");
	expect(calls.cancel).toBe(0);
	expect(calls.assign).toEqual([]);
});

test("quick picker native Close leaves literal search, repaints and closes only from the list", () => {
	let closes = 0;
	let renders = 0;
	const picker = new ModelPickerComponent(
		{
			requestRender: () => {
				renders++;
			},
			terminal: { rows: 40 },
		} as unknown as TUI,
		source({}, []),
		registry(MODELS),
		MODELS.map(entry => ({ model: entry })),
		{
			onPick: () => {},
			onCancel: () => {
				closes++;
			},
		},
	);
	for (const char of "/demo") picker.handleInput(char);
	const before = renders;
	picker.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
	expect(renders).toBeGreaterThan(before);
	expect(closes).toBe(0);
	expect(props(picker.describe(withPicker)).query).toBe("");
	picker.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
	expect(closes).toBe(1);
});

test("model facts opens from full model configuration but never from the session-only picker", () => {
	for (const sessionOnly of [false, true]) {
		const edits: Array<string | undefined> = [];
		const hub = new ModelHubComponent(
			ui,
			source({}, []),
			registry(MODELS),
			MODELS.map(model => ({ model })),
			{
				onAssign: () => {
					throw new Error("fact editing must not assign a role");
				},
				onUnassign: () => {
					throw new Error("fact editing must not clear a role");
				},
				onCancel: () => {},
				onEditFacts: provider => edits.push(provider),
			},
			{ initialProviderId: "demo", sessionOnly },
		);
		hubs.push(hub);
		expect(props(hub.describe(withPicker)).actions?.some(action => action.id === "modelFacts")).toBe(!sessionOnly);
		hub.handleInput("\x1bd");
		hub.handleNativeEvent({ type: "action", key: "", act: "modelFacts", mods: [] });
		expect(edits).toEqual(sessionOnly ? [] : ["demo", "demo"]);
		hub.handleInput("/");
		hub.handleInput("\x1bd");
		expect(edits).toHaveLength(sessionOnly ? 0 : 2);
	}
});

test("Model Variants creates, validates, inherits, renames and deletes through the hub", async () => {
	const variants: HubModelVariant[] = [];
	const saves: HubModelVariantDraft[] = [];
	const base = model("demo", "base-model");
	const derived: Model = {
		...base,
		id: "existing-variant-model",
		name: "Already a variant",
		variant: { baseModelId: base.id, settings: {}, request: {} },
	};
	const hub = openHub({ assign: [], cancel: 0 }, [...MODELS, base, derived], {
		modelVariants: variants,
		modelVariantFields: [
			{ key: "temperature", label: "Temperature", kind: "number", min: 0, max: 2 },
			{ key: "stop", label: "Stop sequences", kind: "string-list" },
		],
		onSaveModelVariant: draft => {
			saves.push(structuredClone(draft));
			const variant = { ...draft, id: draft.id ?? "stable-variant" };
			variants.splice(0, variants.length, variant);
		},
		onDeleteModelVariant: id => {
			expect(id).toBe("stable-variant");
			variants.splice(0);
		},
	});
	const scopes = props(hub.describe(withPicker)).scopes ?? [];
	const effortScope = scopes.findIndex(scope => scope.id === "effort");
	expect(effortScope).toBeGreaterThanOrEqual(0);
	expect(scopes[effortScope + 1]).toMatchObject({ id: "variants", count: 0 });
	hub.handleNativeEvent({ type: "action", key: "", act: "scope", value: "variants", mods: [] });
	expect(hub.nativeSheet(withPicker)).toBe(false);

	const click = (item: string) => hub.handleNativeEvent({ type: "select", key: "modelVariants/list", item });
	const type = (characters: string) => {
		for (const char of characters) hub.handleInput(char);
	};
	const screen = () => plainText(hub.render(120).join("\n"));
	click("new");
	click("save");
	expect(screen()).toContain("Enter a variant name");
	click("name");
	type("Draft\r");
	click("base");
	expect(screen()).toContain("demo/base-model");
	expect(screen()).not.toContain("existing-variant-model");
	click("base:demo/base-model");
	expect(screen()).toContain("Inherit");

	click("field:temperature");
	type("9\r");
	expect(screen()).toContain("Use a value of at most 2");
	type("\x7f0\r");
	click("field:stop");
	type('["finish, please"]\r');
	click("save");
	await Promise.resolve();
	expect(saves).toEqual([
		{ name: "Draft", baseModel: "demo/base-model", overrides: { temperature: 0, stop: ["finish, please"] } },
	]);
	expect(screen()).toContain("1 saved variant");

	click("variant:stable-variant");
	click("name");
	type("\x7f".repeat("Draft".length) + "Renamed\r");
	click("field:temperature");
	click("inherit");
	click("save");
	await Promise.resolve();
	expect(saves[1]).toEqual({
		id: "stable-variant",
		name: "Renamed",
		baseModel: "demo/base-model",
		overrides: { stop: ["finish, please"] },
	});
	expect(screen()).toContain("Renamed");

	click("variant:stable-variant");
	click("delete");
	click("confirm-delete");
	expect(variants).toHaveLength(1);
	expect(screen()).toContain("Enter again to delete this variant");
	click("confirm-delete");
	await Promise.resolve();
	expect(variants).toEqual([]);
	expect(screen()).toContain("+ New variant");
});

test("the model hub keyboard skips the Variants divider and Escape unwinds an unsaved draft", () => {
	const calls = { assign: [], cancel: 0 };
	const hub = openHub(calls, MODELS, { modelVariants: [], modelVariantFields: [] });
	hub.handleInput("\x1b[B");
	expect(hub.navigationSnapshot().entry).toBe("effort");
	hub.handleInput("\x1b[B");
	expect(hub.navigationSnapshot().entry).toBe("variants");
	hub.handleInput("\x1b[C");
	hub.handleInput("\r");
	hub.handleInput("\r");
	hub.handleInput("?");
	const screen = () => plainText(hub.render(120).join("\n"));
	expect(screen()).toContain("Variant name");
	hub.handleInput("\x1b");
	expect(screen()).toContain("New variant");
	expect(screen()).toContain("Required");
	hub.handleInput("\x1b");
	expect(screen()).toContain("+ New variant");
	hub.handleInput("\x1b");
	expect(hub.navigationSnapshot()).toMatchObject({ entry: "variants", focus: "scope" });
	expect(calls.cancel).toBe(0);
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
