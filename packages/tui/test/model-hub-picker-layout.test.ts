/** The Tern model hub sheet keeps its scope and gives the list room on narrow (console) surfaces. */
import { beforeAll, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspPickerAction, TspPickerProps } from "@oh-my-pi/pi-wire";
import { fitPickerActions, pickerPreviewFor } from "../src/native/picker";
import type { DescribeContext } from "../src/native/node";
import { ModelHubComponent, type ModelHubRegistry, type ModelHubSource } from "../src/overlays/model-hub";
import { initTheme } from "../src/theme";
import type { TUI } from "../src/index";

const tuiStub = { requestRender: () => {}, terminal: { rows: 30 } } as unknown as TUI;

const sonnet = buildModel({
	id: "claude-sonnet",
	name: "claude-sonnet",
	api: "ollama-chat",
	provider: "anthropic",
	baseUrl: "https://example.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 1024,
});

const source: ModelHubSource = {
	revision: 0,
	disabledProviders: [],
	fallbackChains: {},
	modelRoleStorage: "global",
	cycleOrder: [],
	getProjectModelRole: () => undefined,
	getGlobalModelRole: () => undefined,
	getModelRoleSource: () => "default",
	effortRules: [],
	permittedEfforts: () => [],
	getProjectRoleEffortSelection: () => undefined,
	getGlobalRoleEffortSelection: () => undefined,
	getRoleEffortSelection: () => undefined,
	getFallbackEffortSelection: () => undefined,
	formatModelSelector: selected => `${selected.provider}/${selected.id}`,
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default", "smol", "slow"],
	mruOrder: [],
	modelPerf: new Map(),
	getModelRole: () => undefined,
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	editingScope: "project",
	cycleScope: () => {},
};

const registryStub: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => [],
	getAll: () => [],
	authStorage: { keys: { source: () => undefined } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: () => undefined,
	refresh: async () => {},
	refreshProvider: async () => {},
};

function cx(cols: number): DescribeContext {
	return { cols, reduceMotion: false, dark: true, supports: () => true, feature: () => true };
}

function rolesPicker(cols: number): TspPickerProps {
	const hub = new ModelHubComponent(tuiStub, source, registryStub, [{ model: sonnet }], {
		onAssign: () => true,
		onUnassign: () => {},
		onCancel: () => {},
		onSavePreset: () => {},
	});
	hub.handleNativeEvent({ type: "select", key: "scopes", item: "roles" });
	const root = hub.describe(cx(cols));
	hub.dispose();
	if (root.k !== "picker" || !root.p) throw new Error(`expected a picker root, got ${root.k}`);
	return root.p;
}

beforeAll(async () => {
	await initTheme(false);
});

test("the editing scope leads the action bar at every width, named in its label", () => {
	for (const cols of [200, 120, 80, 60]) {
		const props = rolesPicker(cols);
		const first = props.actions?.[0];
		expect(first?.id, `${cols} cols`).toBe("cycleScope");
		expect(first?.label, `${cols} cols`).toContain("project");
		expect(first?.keys).toEqual(["ctrl", "s"]);
		// Key legends no longer ride on the subtitle: the subtitle is the scope chain alone.
		const subtitle = (props.subtitle ?? []) as readonly (string | { t: string })[];
		const text = subtitle.map(part => (typeof part === "string" ? part : part.t)).join("");
		expect(text).not.toContain("/ search");
	}
});

test("the preview moves below the list, then hides, before the list loses its columns", () => {
	expect(rolesPicker(200).preview).toBe("side");
	expect(rolesPicker(120).preview).toBe("below");
	expect(rolesPicker(60).preview).toBe("none");
});

test("a narrow bar keeps the scope, the primary and the escape action and drops whole entries", () => {
	const wide = rolesPicker(200).actions ?? [];
	const narrow = rolesPicker(60).actions ?? [];
	expect(narrow.length).toBeLessThan(wide.length);
	expect(narrow.map(action => action.id)).toContain("cycleScope");
	expect(narrow.some(action => action.primary)).toBe(true);
	expect(narrow.some(action => action.keys?.includes("esc"))).toBe(true);
	// Kept actions are the wide bar's, in the same order.
	const order = wide.map(action => action.id);
	const kept = narrow.map(action => order.indexOf(action.id));
	expect(kept).toEqual([...kept].sort((a, b) => a - b));
});

test("fitPickerActions keeps the earliest optional actions that fit", () => {
	const actions: TspPickerAction[] = [
		{ id: "scope", label: "Scope: project", keys: ["ctrl", "s"] },
		{ id: "pick", label: "Pick", keys: ["enter"], primary: true },
		{ id: "a", label: "Aaaaaaaa", keys: ["a"] },
		{ id: "b", label: "Bbbbbbbb", keys: ["b"] },
		{ id: "close", label: "Close", keys: ["esc"], end: true },
	];
	expect(fitPickerActions(actions, 200).map(action => action.id)).toEqual(["scope", "pick", "a", "b", "close"]);
	expect(fitPickerActions(actions, 66).map(action => action.id)).toEqual(["scope", "pick", "a", "close"]);
	// The lead action stays however narrow the bar.
	expect(fitPickerActions(actions, 10).map(action => action.id)).toEqual(["scope", "pick", "close"]);
	expect(pickerPreviewFor(149)).toBe("below");
});
