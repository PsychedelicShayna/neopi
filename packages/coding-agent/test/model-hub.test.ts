import { afterEach, describe, expect, type Mock, test, vi, beforeEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getSupportedEfforts, getSupportedThinkingLevels } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type HubEffortSelection,
	type ModelHubCallbacks,
	type ModelHubOptions,
	type ModelHubRegistry,
	type ModelHubSource,
} from "../src/modes/view-model/overlays/model-hub";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { nativeShell } from "./helpers/native-shell";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import { ModelHub } from "../src/ui/overlays/pickers/model-hub";
import type { ModelHubState } from "../src/ui/overlays/pickers/model-hub-state";
import { thinkingGlyph } from "../src/ui/overlays/pickers/model-browser-state";
import { KeybindingsManager, getKeybindings, setKeybindings } from "../src/config/keybindings/keybindings";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { getKnownRoleIds, getRoleInfo, setRoleDescription } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import {
	cfgCatalogProviderStalenessMinutes,
	cfgCycleOrder,
	cfgModelPresets,
	cfgModelFolders,
	cfgModelRoles,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgEffortRules, cfgFallbackEffortSelections } from "@oh-my-pi/pi-coding-agent/config/effort-policy";
import { cfgContextRules } from "../src/config/context-policy";
import { parseCompactionPointInput } from "../src/config/compaction-threshold";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgCompactionThresholdTokens } from "../src/session/context-settings";
import { cfgRoleSettings } from "../src/config/role-settings";
import { createSettingsHost } from "../src/config/settings-ui";

function normalize(lines: readonly string[]): string {
	return stripVTControlCharacters(lines.join("\n")).replace(/\s+/g, " ").trim();
}

/** The footer row (hint line or an active chip strip) of a rendered frame. */
function footerLine(lines: readonly string[]): string {
	return stripVTControlCharacters(lines[lines.length - 2] ?? "");
}

function makeModel(
	provider: string,
	id: string,
	contextWindow = 128_000,
	cost?: Model["cost"],
	kind?: Model["kind"],
): Model {
	return buildModel({
		id,
		name: id,
		api: kind === "image" ? "openai-images" : "ollama-chat",
		...(kind ? { kind } : {}),
		provider,
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 1024,
	});
}

interface RegistryOverrides {
	refresh?: (mode: string) => Promise<void>;
	refreshProvider?: ModelRegistry["refreshProvider"];
	refreshCatalogProvider?: ModelHubRegistry["refreshCatalogProvider"];
	subscribeCatalogChanges?: ModelHubRegistry["subscribeCatalogChanges"];
	getAvailable?: (kind?: ModelKind | "all") => Model[];
	getAll?: () => Model[];
	getDiscoverableProviders?: () => string[];
	getProviderDiscoveryState?: (providerId: string) => unknown;
	find?: (provider: string, id: string) => Model | undefined;
	modelConfig?: ModelHubRegistry["modelConfig"];
}

function makeRegistry(models: () => Model[], overrides: RegistryOverrides = {}): ModelRegistry {
	const getAll = overrides.getAll ?? models;
	return {
		refresh: overrides.refresh ?? (async () => {}),
		refreshProvider: overrides.refreshProvider ?? (async () => {}),
		refreshCatalogProvider: overrides.refreshCatalogProvider,
		subscribeCatalogChanges: overrides.subscribeCatalogChanges,
		getError: () => undefined,
		modelConfig: overrides.modelConfig,
		getAvailable: overrides.getAvailable ?? models,
		getAll,
		// Mirrors the production lookup's case-insensitivity (alias/variant
		// tables live in the real resolver and need no mock here).
		find:
			overrides.find ??
			((provider: string, id: string) =>
				getAll().find(
					model =>
						model.provider.toLowerCase() === provider.toLowerCase() &&
						model.id.toLowerCase() === id.toLowerCase(),
				)),
		getDiscoverableProviders: overrides.getDiscoverableProviders ?? (() => []),
		getProviderDiscoveryState: overrides.getProviderDiscoveryState ?? (() => undefined),
		authStorage: { keys: { source: () => undefined }, credentials: { generation: 0 } },
	} as unknown as ModelRegistry;
}

type MountedHub = LayerTerminal & { readonly state: ModelHubState };

function picker(hub: MountedHub): TspPickerProps {
	const node = firstOfKind(hub.term.surface.layer()[0]!, "picker");
	if (!node) throw new Error("Expected a mounted Model Hub picker");
	return node.props() as TspPickerProps;
}

interface HubHarness {
	hub: MountedHub;
	onAssign: ReturnType<typeof vi.fn>;
	onUnassign: ReturnType<typeof vi.fn>;
	onLoginRequest: ReturnType<typeof vi.fn>;
	onCancel: ReturnType<typeof vi.fn>;
	onFallbackChainChange: Mock<
		(
			role: string,
			chain: string[],
			effort?: { selector: string; selection: HubEffortSelection },
			copiedSelections?: Readonly<Record<string, HubEffortSelection>>,
		) => void
	>;
}

const openHubs: MountedHub[] = [];

function createHub(options: {
	models: Model[] | (() => Model[]);
	scoped?: boolean;
	scope?: "session" | "project" | "global";
	settings?: Settings;
	registry?: RegistryOverrides;
	hub?: ModelHubOptions;
	callbacks?: Partial<ModelHubCallbacks>;
	terminalRows?: number;
	modelAvailability?: () => ModelHubSource["modelAvailability"];
}): HubHarness {
	const modelsFn = typeof options.models === "function" ? options.models : () => options.models as Model[];
	const settings = options.settings ?? Settings.isolated({});
	const registry = makeRegistry(modelsFn, options.registry);
	const rows = options.terminalRows ?? 40;
	const onAssign = vi.fn();
	const onUnassign = vi.fn();
	const onLoginRequest = vi.fn();
	const onCancel = vi.fn();
	// Mirror the controller's chain/metadata result in the isolated overlay used by this UI fixture.
	const onFallbackChainChange = vi.fn(
		(
			role: string,
			chain: string[],
			effort?: { selector: string; selection: HubEffortSelection },
			copiedSelections?: Readonly<Record<string, HubEffortSelection>>,
		) => {
			const chains = { ...cfgRetryFallbackChains.get(settings) };
			if (chain.length === 0) delete chains[role];
			else chains[role] = chain;
			const selections = { ...cfgFallbackEffortSelections.get(settings)[role] };
			for (const selector of Object.keys(selections)) if (!chain.includes(selector)) delete selections[selector];
			if (effort) selections[effort.selector] = effort.selection;
			if (copiedSelections) {
				for (const [selector, selection] of Object.entries(copiedSelections)) {
					if (chain.includes(selector) && !(selector in selections)) selections[selector] = selection;
				}
			}
			cfgRetryFallbackChains.override(settings, chains);
			const stored = { ...cfgFallbackEffortSelections.get(settings) };
			if (chain.length === 0) delete stored[role];
			else stored[role] = selections;
			cfgFallbackEffortSelections.override(settings, stored);
		},
	);
	const callbacks: ModelHubCallbacks = {
		onAssign: (model, role, level, selector, scope, selection) => {
			const result = options.callbacks?.onAssign
				? options.callbacks.onAssign(model, role, level, selector, scope, selection)
				: onAssign(model, role, level, selector, scope, selection);
			const save = () => {
				if (!selection) return;
				if (scope === "project") settings.setProjectRoleEffortSelection(role, selection);
				else settings.setRoleEffortSelection(role, selection);
			};
			if (result instanceof Promise)
				return result.then(applied => {
					if (applied !== false) save();
					return applied;
				});
			if (result !== false) save();
			return result;
		},
		onUnassign: options.callbacks?.onUnassign ?? onUnassign,
		onLoginRequest: options.callbacks?.onLoginRequest ?? onLoginRequest,
		onEditFacts: options.callbacks?.onEditFacts,
		onDefineMixture: options.callbacks?.onDefineMixture,
		onCycleOrderChange: options.callbacks?.onCycleOrderChange,
		onSavePreset: options.callbacks?.onSavePreset,
		onSwitchPreset: options.callbacks?.onSwitchPreset,
		onOpenConfigFile: options.callbacks?.onOpenConfigFile,
		onCompactionPointChange: options.callbacks?.onCompactionPointChange,
		onFallbackChainChange: options.callbacks?.onFallbackChainChange ?? onFallbackChainChange,
		onFallbackChainKeyChange:
			options.callbacks?.onFallbackChainKeyChange ??
			((previousKey, key) => {
				const chains = { ...cfgRetryFallbackChains.get(settings) };
				const efforts = { ...cfgFallbackEffortSelections.get(settings) };
				chains[key] = chains[previousKey];
				delete chains[previousKey];
				if (efforts[previousKey]) efforts[key] = efforts[previousKey];
				delete efforts[previousKey];
				cfgRetryFallbackChains.override(settings, chains);
				cfgFallbackEffortSelections.override(settings, efforts);
				return true;
			}),
		onRoleDescriptionChange:
			options.callbacks?.onRoleDescriptionChange ??
			((role, description) => setRoleDescription(role, description, settings)),
		onRoleTokenBudgetChange:
			options.callbacks?.onRoleTokenBudgetChange ??
			((role, value) => settings.setRoleSetting(role, cfgCompactionThresholdTokens, value)),
		onEffortRulesChange:
			options.callbacks?.onEffortRulesChange ?? (rules => cfgEffortRules.override(settings, rules)),
		onContextRulesChange:
			options.callbacks?.onContextRulesChange ??
			(rules => {
				try {
					cfgContextRules.override(
						settings,
						rules.map(rule => ({
							selector: rule.selector,
							limit: typeof rule.limit === "number" ? rule.limit : parseCompactionPointInput(rule.limit)!,
						})),
					);
					return true;
				} catch {
					return false;
				}
			}),
		onCancel: options.callbacks?.onCancel ?? onCancel,
	};
	let state!: ModelHubState;
	const layer = mountLayer(() => ModelHub({
		source: createModelBrowserSource(settings, undefined, options.scope, undefined, options.modelAvailability),
		registry,
		scopedModels: options.scoped ? modelsFn().map(model => ({ model })) : [],
		callbacks,
		options: { vim: true, ...options.hub },
		terminalRows: () => rows,
		onState: value => { state = value; },
	}), { columns: 120, rows });
	const hub = Object.assign(layer, { state });
	openHubs.push(hub);
	return { hub, onAssign, onUnassign, onLoginRequest, onCancel, onFallbackChainChange };
}

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const ALT_RIGHT = "\x1b[1;3C";
/** What macOS terminals (ghostty, Terminal.app, iTerm) emit for Option+→. */
const OPTION_RIGHT_MAC = "\x1bf";
const CTRL_LEFT = "\x1b[1;5D";
const CTRL_RIGHT = "\x1b[1;5C";
const ESC = "\x1b";

afterEach(() => {
	for (const hub of openHubs.splice(0)) {
		hub.dispose();
	}
});

describe("ModelHub", () => {
	test("a native /model role action changes the quick-switch cycle in isolated settings", async () => {
		await using ui = await nativeShell();
		const settings = Settings.isolated();
		const model = makeModel("ollama", "local");
		const ctx = {
			shell: ui.shell,
			keybindings: KeybindingsManager.inMemory(),
			session: {
				sessionId: "cycle-test",
				model,
				modelRegistry: makeRegistry(() => [model]),
				scopedModels: [{ model }],
				effectiveServiceTier: () => undefined,
				refreshScopedModels: async () => {},
			},
			settings,
			showStatus: () => {},
			showError: (message: string) => {
				throw new Error(message);
			},
		} as unknown as InteractiveModeContext;
		new SelectorController(ctx).showModelSelector();
		const picker = ui.node("picker");
		const shown = (): TspPickerProps => ui.node("picker").p;
		const roles = shown().scopes!.find(scope => scope.id === "roles")!;
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "scope", value: roles.id });
		const slow = shown().items!.find(item => item.id === "role:slow")!;
		ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: slow.id });
		expect(shown().selected).toBe(slow.id);
		const leave = shown().actions!.find(action => action.label === "Leave cycle")!;
		const before = [...cfgCycleOrder.get(settings)];
		expect(before).toContain("slow");
		ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: leave.id });
		expect(cfgCycleOrder.get(settings)).toEqual(before.filter(role => role !== "slow"));
		expect(shown().actions!.some(action => action.label === "Add to cycle")).toBe(true);
	});

	test("model folders cross the fullscreen and Roles pickers and survive settings reload", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-model-folders-"));
		const options = { cwd: root, agentDir: path.join(root, "agent") };
		const models = [makeModel("alpha", "review-model"), makeModel("beta", "other-model")];
		const create = "\x1b[110;7u"; // Ctrl+Alt+N
		const add = "\x1b[97;7u"; // Ctrl+Alt+A
		const rename = "\x1b[114;7u"; // Ctrl+Alt+R
		const clear = "\x1b[120;7u"; // Ctrl+Alt+X
		const del = "\x1b[3~";
		try {
			const settings = await Settings.loadIsolated(options);
			const { hub: session } = createHub({
				models,
				settings,
				hub: { sessionOnly: true, initialProviderId: "alpha" },
			});
			expect(normalize(session.render(220))).toContain("Folders");
			for (const key of [create, ..."Code review", "\n", "\n", add, "\n"]) session.handleInput(key);
			session.handleInput(LEFT);
			session.handleInput(UP); // alpha → Code review
			expect(session.state.activeEntryId).toBe("folder:Code review");
			expect(normalize(session.render(220))).toContain("alpha/review-model");
			expect(normalize(session.render(220))).not.toContain("other-model");
			await settings.flush();

			const reloaded = await Settings.loadIsolated(options);
			const { hub: roles, onAssign } = createHub({ models, settings: reloaded, scoped: true, scope: "session" });
			for (const key of [UP, "\n", "\n", "\n", LEFT]) roles.handleInput(key);
			for (let i = 0; i < 8 && roles.state.activeEntryId !== "folder:Code review"; i++)
				roles.handleInput(DOWN);
			expect(roles.state.activeEntryId).toBe("folder:Code review");
			expect(normalize(roles.render(220))).toContain("alpha/review-model");
			roles.handleInput("\n"); // Sidebar → list.
			roles.handleInput("\n"); // Assign saved member to the role.
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(onAssign.mock.calls[0]?.[3]).toBe("alpha/review-model");

			const { hub: edit } = createHub({
				models,
				settings: reloaded,
				hub: { sessionOnly: true, initialProviderId: "alpha" },
			});
			for (const key of [UP, rename, "\x01", "\x0b", ..."Review", "\n"]) edit.handleInput(key);
			expect(edit.state.activeEntryId).toBe("folder:Review");
			expect(normalize(edit.render(220))).toContain("alpha/review-model");
			for (const key of ["\n", "\x7f"]) edit.handleInput(key);
			expect(normalize(edit.render(220))).toContain("This folder is empty");

			for (const key of [LEFT, DOWN, "\n", add, "\n", LEFT, UP]) edit.handleInput(key);
			expect(normalize(edit.render(220))).toContain("alpha/review-model");
			for (const key of [clear, ..."Review", "\n"]) edit.handleInput(key);
			expect(normalize(edit.render(220))).toContain("This folder is empty");

			for (const key of [del, ..."Wrong", "\n"]) edit.handleInput(key);
			expect(normalize(edit.render(220))).toContain("Type the exact folder name to confirm");
			expect(edit.state.activeEntryId).toBe("folder:Review");
			for (const key of ["\x01", "\x0b", ..."Review", "\n"]) edit.handleInput(key);
			expect(normalize(edit.render(220))).not.toContain("Review");
			await reloaded.flush();
			const last = await Settings.loadReadOnly(options);
			expect(last.getGlobalSettings()).toHaveProperty("modelFolders", []);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("the project folder list is shared with the session picker without altering the global list", () => {
		const settings = Settings.isolated();
		const models = [makeModel("alpha", "review-model")];
		const { hub: global } = createHub({ models, settings, scoped: true, scope: "global" });
		const { hub: project } = createHub({ models, settings, scoped: true, scope: "project" });
		for (const key of ["\x1b[110;7u", ..."Personal", "\n"]) global.handleInput(key);
		for (const key of ["\x1b[110;7u", ..."Team", "\n"]) project.handleInput(key);
		const { hub: session } = createHub({ models, settings, scoped: true, hub: { sessionOnly: true } });
		expect(normalize(global.render(220))).toContain("Personal");
		expect(normalize(global.render(220))).not.toContain("Team");
		expect(normalize(session.render(220))).toContain("Team");
		expect(settings.getGlobalSettings()).toHaveProperty("modelFolders", [{ name: "Personal", models: [] }]);
		expect(settings.getProjectSettings()).toHaveProperty("modelFolders", [
			{ name: "Personal", models: [] },
			{ name: "Team", models: [] },
		]);
	});

	test("folder rules run once without removing manual entries, then force apply replaces them", () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgModelFolders, [{ name: "Smart", models: ["alpha/manual"] }], "global");
		const models = [
			makeModel("alpha", "manual"),
			makeModel("alpha", "eligible-chat"),
			makeModel("beta", "eligible-other"),
		];
		const { hub } = createHub({ models, settings, hub: { sessionOnly: true } });
		hub.state.clickSidebarEntry("folder:Smart");
		const open = "\x1b[105;7u"; // Ctrl+Alt+I
		hub.handleInput(open);
		expect(normalize(hub.render(220))).toContain("Folder rules");

		for (const key of [
			// First condition: Slug *= alpha/eligible-*
			"\n",
			"\n",
			"\x1b[F",
			"\n",
			..."alpha/eligible-*",
			"\n",
		])
			hub.handleInput(key);
		expect(normalize(hub.render(220))).toContain("alpha/eligible-*");
		expect(normalize(hub.render(220))).toContain("Match every condition in any clause");
		expect(normalize(hub.render(220))).not.toContain("Apply condition");
		for (const key of [DOWN, DOWN, DOWN, DOWN, DOWN, "\n"]) hub.handleInput(key);
		const rules = { ingest: false, clauses: [[{ attribute: "slug", operator: "*=", value: "alpha/eligible-*" }]] };
		expect(settings.getGlobalSettings().modelFolders).toEqual([
			{ name: "Smart", models: ["alpha/manual", "alpha/eligible-chat"], rules },
		]);
		hub.handleInput(DOWN);
		hub.handleInput("\n");
		expect(settings.getGlobalSettings().modelFolders).toEqual([
			{ name: "Smart", models: ["alpha/manual", "alpha/eligible-chat"], rules },
		]);
		hub.handleInput("\n");
		expect(settings.getGlobalSettings().modelFolders).toEqual([
			{ name: "Smart", models: ["alpha/eligible-chat"], rules },
		]);
		hub.handleInput(ESC);
		expect(normalize(hub.render(220))).toContain("alpha/eligible-chat");
		expect(normalize(hub.render(220))).not.toContain("alpha/manual");
		for (const key of [open, DOWN, DOWN, DOWN, " ", DOWN, "\n"]) hub.handleInput(key);
		expect(settings.getGlobalSettings().modelFolders).toEqual([
			{ name: "Smart", models: ["alpha/eligible-chat"], rules: { ...rules, ingest: true } },
		]);
		for (const key of [UP, " ", DOWN, "\n", "\x03"]) hub.handleInput(key);
		expect(settings.getGlobalSettings().modelFolders).toEqual([
			{ name: "Smart", models: ["alpha/eligible-chat"], rules },
		]);
	});

	test("folder rules validate regex and Ctrl+C discards uncommitted edits", () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgModelFolders, [{ name: "Smart", models: [] }], "global");
		const { hub } = createHub({ models: [makeModel("alpha", "model")], settings, hub: { sessionOnly: true } });
		hub.state.clickSidebarEntry("folder:Smart");
		for (const key of ["\x1b[105;7u", "\n", "\n", DOWN, DOWN, "\n", "[", "\n"]) hub.handleInput(key);
		expect(normalize(hub.render(220))).toContain("Invalid regular expression");
		hub.handleInput("\x03");
		expect(normalize(hub.render(220))).toContain("This folder is empty");
		expect(settings.getGlobalSettings().modelFolders).toEqual([{ name: "Smart", models: [] }]);
	});

	test("folder rules show the whole expression after Enter and add And to its clause", () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgModelFolders, [{ name: "Smart", models: [] }], "global");
		const { hub } = createHub({ models: [makeModel("alpha", "model")], settings, hub: { sessionOnly: true } });
		hub.state.clickSidebarEntry("folder:Smart");
		const type = (...keys: string[]) => {
			for (const key of keys) hub.handleInput(key);
		};
		const screen = () => normalize(hub.render(220));
		const enter = "\n";
		const home = "\x1b[H";
		const end = "\x1b[F";

		type("\x1b[105;7u", enter);
		expect(screen()).toContain("Choose model attribute");
		type(enter);
		expect(screen()).toContain("Choose comparison operator");
		type(DOWN, DOWN, enter);
		expect(screen()).toContain("Slug · case-insensitive regex");
		type("^OPENAI-CODEX/", enter);
		expect(screen()).toContain("If Slug");
		expect(screen()).toContain("^OPENAI-CODEX/");

		type(DOWN, enter, DOWN, DOWN, enter, home, DOWN, enter, "500000", enter);
		expect(screen()).toContain("And Context window");
		expect(screen()).toContain(">= 500000");
		type(DOWN, DOWN, enter, DOWN, enter, enter, "anthropic", enter);
		expect(screen()).toContain("Or Provider");
		expect(screen()).toContain("If Slug");
		type(DOWN, enter, DOWN, DOWN, DOWN, DOWN, DOWN, enter, home, DOWN, DOWN, enter, "25", enter);
		expect(screen()).toContain("And Output price");
		expect(screen()).toContain("<= 25");

		// Edit the last value: the first Enter after typing still returns directly to the expression.
		type(enter, DOWN, DOWN, enter, "\x01", "\x0b", "24", enter);
		expect(screen()).toContain("<= 24");
		expect(screen()).toContain("Or Provider");
		type(end, UP, UP, enter);
		expect(settings.getGlobalSettings().modelFolders).toEqual([
			{
				name: "Smart",
				models: [],
				rules: {
					ingest: false,
					clauses: [
						[
							{ attribute: "slug", operator: "~=", value: "^OPENAI-CODEX/" },
							{ attribute: "contextWindow", operator: ">=", value: "500000" },
						],
						[
							{ attribute: "provider", operator: "==", value: "anthropic" },
							{ attribute: "outputPrice", operator: "<=", value: "24" },
						],
					],
				},
			},
		]);
	});

	test.each(["session", "project", "global"] as const)(
		"Models %s edits its own assignment and shows higher-scope shadowing",
		scope => {
			const settings = Settings.isolated({});
			settings.writeScopeValue(cfgModelRoles, { default: "test/global" }, "global");
			settings.writeScopeValue(cfgModelRoles, { default: "test/project" }, "project");
			settings.writeScopeValue(cfgModelRoles, { default: "test/session" }, "session");
			const models = ["global", "project", "session"].map(id => makeModel("test", id));
			const source = createModelBrowserSource(settings, undefined, scope);
			expect(source.getModelRole("default")).toBe(`test/${scope}`);
			expect(settings.getModelRole("default")).toBe("test/session");
			const { hub, onUnassign } = createHub({ models, settings, scoped: true, scope });
			for (const key of [UP, "\n"]) hub.handleInput(key);
			const rendered = normalize(hub.render(220));
			if (scope !== "session") expect(rendered).toContain("shadowed by session: test/session");
			hub.handleInput("x");
			expect(onUnassign).toHaveBeenCalledWith("default", scope);
		},
	);

	test("role token budgets are editable in Models without changing stored keys", () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgRoleSettings, { default: { "compaction.thresholdTokens": 120000 } }, "global");
		const { hub } = createHub({ models: [makeModel("test", "model")], settings, scoped: true });
		for (const key of [UP, "\n", "b"]) hub.handleInput(key);
		expect(normalize(hub.render(220))).toContain("default token budget");
		for (const key of ["\x01", "\x0b", ..."64000", "\n"]) hub.handleInput(key);
		expect(cfgRoleSettings.get(settings).default).toEqual({ "compaction.thresholdTokens": 64000 });
		expect(normalize(hub.render(220))).toContain("budget 64,000");
		for (const key of ["b", "\x01", "\x0b", "\n"]) hub.handleInput(key);
		expect(settings.getRoleSetting("default", cfgCompactionThresholdTokens)).toBeUndefined();
		expect(createSettingsHost(settings).entries.some(entry => entry.path.startsWith("roleSettings."))).toBe(false);
	});

	test("editing a role context cap leaves another slot on the same model unchanged after reopening", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "model-hub-role-cap-"));
		try {
			const options = { agentDir: path.join(dir, "agent"), cwd: dir };
			const settings = await Settings.init(options);
			const models = [makeModel("test", "shared")];
			settings.writeScopeValue(cfgModelRoles, { default: "test/shared", smol: "test/shared" }, "global");
			settings.setRoleSetting("default", cfgCompactionThresholdTokens, 80_000);
			settings.setRoleSetting("smol", cfgCompactionThresholdTokens, 32_000);
			const onCompactionPointChange = vi.fn(() => undefined);
			const { hub } = createHub({ models, settings, callbacks: { onCompactionPointChange } });
			hub.state.handleEvent({ type: "action", act: "scope", value: "roles" });
			hub.handleInput("m");
			expect(footerLine(hub.render(220))).toContain("default token budget:");
			for (const key of ["\x01", "\x0b", ..."64000", "\n"]) hub.handleInput(key);
			expect(onCompactionPointChange).not.toHaveBeenCalled();
			await settings.flush();

			const reopened = await Settings.init(options);
			expect(reopened.getRoleSetting("default", cfgCompactionThresholdTokens)).toBe(64_000);
			expect(reopened.getRoleSetting("smol", cfgCompactionThresholdTokens)).toBe(32_000);
			const { hub: reopenedHub } = createHub({ models, settings: reopened });
			reopenedHub.state.handleEvent({ type: "action", act: "scope", value: "roles" });
			const rows = reopenedHub.render(220).map(line => normalize([line]));
			expect(rows.find(line => line.includes("test/shared") && line.includes("budget 64,000"))).toBeDefined();
			expect(rows.find(line => line.includes("test/shared") && line.includes("budget 32,000"))).toBeDefined();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("invalid role budget edits retain the field and saved budget", () => {
		const settings = Settings.isolated({ roleSettings: { default: { "compaction.thresholdTokens": 32000 } } });
		const { hub } = createHub({ models: [makeModel("test", "model")], settings, scoped: true });
		for (const key of [UP, "\n", "b", "\x01", "\x0b", ..."-3", "\n"]) hub.handleInput(key);
		expect(hub.state.strip?.kind).toBe("name");
		expect(settings.getRoleSetting("default", cfgCompactionThresholdTokens)).toBe(32000);
		hub.handleInput("\x1b");
		expect(settings.getRoleSetting("default", cfgCompactionThresholdTokens)).toBe(32000);
	});

	test("roles marked hidden remain listed and D edits the selected description", () => {
		const settings = Settings.isolated({
			modelTags: { smol: { name: "My fast model", hidden: true }, private: { name: "Private", hidden: true } },
		});
		const { hub } = createHub({ models: [makeModel("test", "model")], settings, scoped: true, terminalRows: 80 });
		hub.handleInput(UP);
		hub.handleInput("\n");
		expect(normalize(hub.render(220))).toContain("Private");
		expect(normalize(hub.render(220))).toContain("The main model for conversations and coding.");
		hub.handleInput(DOWN);
		expect(normalize(hub.render(220))).toContain(getRoleInfo("smol", settings).description!);
		hub.handleInput("D");
		hub.handleInput("\x01");
		hub.handleInput("\x0b");
		for (const ch of "Quick answers only") hub.handleInput(ch);
		hub.handleInput("\n");
		expect(getRoleInfo("smol", settings).description).toBe("Quick answers only");
		expect(normalize(hub.render(220))).toContain("Quick answers only");
		expect(getRoleInfo("smol", settings)).toMatchObject({ name: "My fast model", hidden: true });
	});

	test("role descriptions stay on one truncated header line", () => {
		const settings = Settings.isolated({
			modelTags: {
				default: { name: "Default", description: `Header start\n${"long description ".repeat(50)}Header end` },
			},
		});
		const { hub } = createHub({ models: [makeModel("test", "model")], settings, scoped: true });
		hub.handleInput(UP);
		const lines = hub.render(120).map(line => stripVTControlCharacters(line));
		expect(lines.filter(line => line.includes("Header start"))).toHaveLength(1);
		expect(lines.join("\n")).not.toContain("Header end");
		expect(lines.every(line => Bun.stringWidth(line) <= 120)).toBe(true);
	});


	test("session-only picking hides context and override editing along with effort rules and model facts", () => {
		const open = vi.fn(async () => {});
		const facts = vi.fn();
		const { hub } = createHub({
			models: [makeModel("test", "model")],
			scoped: true,
			hub: { sessionOnly: true },
			callbacks: { onOpenConfigFile: open, onEditFacts: facts },
		});
		const native = picker(hub);
		const scopes = native.scopes?.map(scope => scope.id);
		expect(scopes).toContain("recent");
		expect(scopes).toContain("all");
		for (const scope of ["roles", "effort", "context", "overrides"]) expect(scopes).not.toContain(scope);
		expect(footerLine(hub.render(220))).not.toContain("config file");
		expect(footerLine(hub.render(220))).not.toContain("model facts");
		hub.handleInput("\x07");
		hub.handleInput("\x1bd");
		expect(open).not.toHaveBeenCalled();
		expect(facts).not.toHaveBeenCalled();
	});

	test("an open provider picker updates both its groups and reasons without changing the stats", () => {
		const model = makeModel("test", "blocked-model");
		const ordinary = makeModel("test", "aaa-ordinary-model");
		let availability: ModelHubSource["modelAvailability"];
		const { hub } = createHub({
			models: [ordinary, model],
			settings: Settings.isolated({ modelRoles: { default: "test/aaa-ordinary-model" } }),
			scoped: true,
			hub: { initialProviderId: "test" },
			modelAvailability: () => availability,
		});
		const before = picker(hub);
		const id = "test/blocked-model";
		const facts = before.items?.find(row => row.id === id)?.facts;
		expect(facts).toBeDefined();
		availability = {
			availabilityFor: row =>
				row.id === model.id ? { source: "catalog", reason: "Unavailable at provider" } : undefined,
		};
		hub.state.refreshAfterExternalMutation();
		const after = picker(hub);
		const row = (after.itemsAdd ?? after.items)?.find(item => item.id === id);
		expect(row?.facts).toEqual(facts);
		expect(row?.detail).toEqual([{ t: "Unavailable at provider", s: "error" }]);
		expect(row?.disabled).toBeUndefined();
		expect(after.order?.slice(-2)).toEqual([
			{ group: "unavailable", label: "Unavailable or recently failed", count: 1 },
			id,
		]);
		availability = undefined;
		hub.state.refreshAfterExternalMutation();
		const restored = picker(hub);
		expect(restored.order).toEqual(before.order);
		expect((restored.itemsAdd ?? restored.items)?.find(item => item.id === id)?.detail).toBeUndefined();
	});

	test.each(["roles", "effort", "context", "all"])(
		"confirmed %s search keeps help, model facts and config file actions usable",
		async entry => {
			const open = vi.fn(async () => {});
			const facts = vi.fn();
			const { hub } = createHub({
				models: [makeModel("test", "model")],
				scoped: true,
				callbacks: { onOpenConfigFile: open, onEditFacts: facts },
			});
			hub.state.handleEvent({ type: "action", act: "scope", value: entry });
			hub.handleInput("/");
			hub.handleInput(".");
			hub.handleInput("\n");
			hub.handleInput("?");
			const help = normalize(hub.render(320));
			expect(help).toContain("gg / G: first / last item");
			expect(help).toContain("Ctrl-u / Ctrl-d: half page up / down");
			hub.handleInput(ESC);
			hub.handleInput("\x1bd");
			expect(facts).toHaveBeenCalledTimes(1);
			hub.handleInput("\x07");
			await Bun.sleep(0);
			expect(open).toHaveBeenCalledWith(entry === "all" ? "overrides" : entry, "global");
		},
	);

	test("opens schema-driven model overrides beside the rule sections and returns to normal navigation", async () => {
		const open = vi.fn(async () => {});
		const { hub } = createHub({
			models: [],
			scoped: true,
			callbacks: { onOpenConfigFile: open },
			registry: {
				modelConfig: {
					list: () => [
						{ provider: "local", id: "private", kind: "override", fields: { name: "Private", future: true } },
					],
					schema: () => ({ type: "object", properties: { name: { type: "string" } } }),
					save: async () => {},
					remove: async () => {},
				},
			},
		});
		hub.handleInput(DOWN);
		hub.handleInput(DOWN);
		hub.handleInput(DOWN);
		expect(normalize(hub.render(160))).toContain("local/private");
		expect(normalize(hub.render(160))).toContain("Ctrl+G config file");
		hub.handleInput("\x07");
		expect(open).toHaveBeenCalledWith("overrides", "global");
		await open.mock.results[0]!.value; // Input stays locked while the external editor owns the file.
		hub.handleInput("\r");
		hub.handleInput("\r");
		expect(normalize(hub.render(160))).toContain("future");
		expect(normalize(hub.render(160))).toContain("read-only");
		hub.handleInput("\x1b");
		hub.handleInput("\x1b");
		hub.handleInput(UP);
		expect(normalize(hub.render(160))).toContain("context rules");
	});

	test("keeps the mixture provider available with zero models and opens its creation action", () => {
		const create = vi.fn();
		const { hub } = createHub({
			models: [],
			hub: {
				initialProviderId: "mixture",
				pinnedProviders: [
					{
						id: "mixture",
						label: "Mixture of Agents",
						action: { label: "+ Define mixture model…", onSelect: create },
					},
				],
			},
		});
		expect(normalize(hub.render(120))).toContain("Mixture of Agents");
		expect(normalize(hub.render(120))).toContain("+ Define mixture model");
		hub.handleInput("\r");
		hub.handleInput("\r");
		expect(create).toHaveBeenCalledTimes(1);
	});

	test("edits a mixture row without assigning it and still allows model assignment", () => {
		const edit = vi.fn();
		const create = vi.fn();
		const { hub, onAssign } = createHub({
			models: [makeModel("mixture", "graph")],
			hub: {
				initialProviderId: "mixture",
				pinnedProviders: [
					{
						id: "mixture",
						label: "Mixture of Agents",
						action: { label: "+ Define mixture model…", onSelect: create },
					},
				],
			},
			callbacks: { onDefineMixture: edit },
		});
		hub.handleInput("\r");
		hub.handleInput(DOWN);
		hub.handleInput("\r");
		expect(create).toHaveBeenCalledTimes(1);
		hub.handleInput(UP);
		hub.handleInput("e");
		expect(edit).toHaveBeenCalledWith("graph");
		expect(onAssign).not.toHaveBeenCalled();
		hub.handleInput("\r");
		hub.handleInput("\r");
		hub.handleInput("\r");
		expect(onAssign).toHaveBeenCalled();
	});

	test("hjkl navigates panes and rows while Vim search owns literal text until two Escapes", () => {
		const { hub, onCancel, onAssign } = createHub({
			models: [makeModel("test", "hjkl-model"), makeModel("test", "other-model")],
			scoped: true,
		});
		hub.handleInput("j"); // sidebar: next provider
		hub.handleInput("k"); // sidebar: back to All models
		hub.handleInput("l"); // model list
		hub.handleInput("j"); // second model
		hub.handleInput("k"); // first model
		hub.handleInput("i");
		expect(hub.state.filterFocused).toBe(false);
		hub.handleInput("/");
		for (const key of "hjkl") hub.handleInput(key);
		expect(normalize(hub.render(220))).toContain("hjkl-model");
		expect(hub.state.filterFocused).toBe(true);
		hub.handleInput(ESC);
		expect(hub.state.filterFocused).toBe(true);
		expect(hub.state.browser.query).toBe("hjkl");
		hub.handleInput(ESC); // leave Normal search and restore the unfiltered list
		expect(onCancel).not.toHaveBeenCalled();
		expect(hub.state.filterFocused).toBe(false);
		hub.handleInput("j");
		hub.handleInput("h"); // back to sidebar, without typing h
		expect(normalize(hub.render(220))).toContain("hjkl-model");
		expect(onAssign).not.toHaveBeenCalled();
		hub.handleInput(ESC);
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
	describe("responsive layout", () => {
		test("keeps model scopes and names visible at phone-sized widths", () => {
			const { hub } = createHub({ models: [makeModel("test", "phone-model")] });
			const lines = hub.render(36).map(line => stripVTControlCharacters(line));

			expect(lines.some(line => line.includes("Models"))).toBe(true);
			expect(lines.some(line => line.includes("All models"))).toBe(true);
			expect(lines.some(line => line.includes("test/ph"))).toBe(true);
		});

		test("shrinks a wide provider sidebar so model rows stay readable", () => {
			const { hub } = createHub({ models: [makeModel("github-copilot-enterprise", "phone-model")] });
			const lines = hub.render(36).map(line => stripVTControlCharacters(line));

			expect(lines[0]).toStartWith(`╭─ Models ${currentTheme().symbols.symbol("provenance.moon")} ─────────┬`);
			// Body row (not the sidebar's "● github-…" entry) keeps the provider-qualified name.
			expect(lines.some(line => /│ {2,}github-/.test(line))).toBe(true);
		});
	});

	describe("role chips and roles view", () => {
		test("separates chat and kind roles and filters role tabs", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const settings = Settings.isolated({
				modelRoles: {
					default: "test/chat-model",
					image: "test/image-model",
				},
			});
			const { hub } = createHub({ models: [chat, image], scoped: true, settings });

			hub.handleInput(UP);
			let lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const chatIndex = lines.findIndex(line => line.includes("DEFAULT"));
			const kindIndex = lines.findIndex(line => line.includes("IMAGE"));
			expect(chatIndex).toBeGreaterThan(-1);
			expect(kindIndex).toBeGreaterThan(chatIndex);
			expect(lines.slice(chatIndex + 1, kindIndex).some(line => line.includes("─"))).toBe(true);

			hub.handleInput(ALT_RIGHT);
			lines = hub.render(220).map(line => stripVTControlCharacters(line));
			expect(lines.some(line => line.includes("DEFAULT"))).toBe(true);
			expect(lines.some(line => line.includes("IMAGE"))).toBe(false);

			hub.handleInput(OPTION_RIGHT_MAC);
			lines = hub.render(220).map(line => stripVTControlCharacters(line));
			expect(lines.some(line => line.includes("DEFAULT"))).toBe(false);
			expect(lines.some(line => line.includes("IMAGE"))).toBe(true);
		});

		test("role assignment candidates honor the role's accepted model kinds", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			hub.handleInput(UP);
			hub.handleInput(ALT_RIGHT);
			hub.handleInput(ALT_RIGHT);
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n"); // conventional exact-model picker

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("Assigning IMAGE");
			expect(rendered).toContain("image-model");
			expect(rendered).not.toContain("chat-model");
		});

		test("a chat-only --models scope keeps non-chat runners and their role assignments (#14016)", () => {
			// The startup scope only ever holds chat models; judge/search/image
			// runners must still be browsable and assignable from the catalog.
			const chat = makeModel("test", "chat-model");
			const judge = makeModel("openrouter", "~typesafe/jev-latest", 128_000, undefined, "judge");
			const settings = Settings.isolated({ modelRoles: { judge: "openrouter/~typesafe/jev-latest" } });
			const { hub } = createHub({
				models: [chat],
				scoped: true,
				settings,
				registry: { getAvailable: kind => (kind === "all" ? [chat, judge] : [chat]) },
			});

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput(OPTION_RIGHT_MAC);
			hub.handleInput(OPTION_RIGHT_MAC); // Kind roles tab.
			const judgeRow = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("JUDGE"));
			expect(judgeRow).toContain("~typesafe/jev-latest");

			hub.handleInput(DOWN); // Roles → All models.
			hub.handleInput("/");
			for (const ch of "jev") hub.handleInput(ch);
			const rendered = normalize(hub.render(220));
			expect(rendered).not.toContain("No matching models");
			expect(rendered).toContain("● judge");
		});

		test("tags the selected model's roles in the detail line, including custom roles", () => {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model anthropic/claude-sonnet-4-5");
			const settings = Settings.isolated({
				cycleOrder: ["smol", "custom-fast", "default"],
				modelRoles: {
					default: `${model.provider}/${model.id}`,
					"custom-fast": `${model.provider}/${model.id}:low`,
					smol: `${model.provider}/${model.id}`,
				},
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("● default");
			expect(rendered).toContain("● custom-fast");
			// Explicit :low suffix surfaces as the low thinking glyph on the chip.
			expect(rendered).toContain("◔");
			expect(rendered).toContain("● smol");
		});

		test("list rows carry no role chips; only the selected model's detail line is tagged", () => {
			const settings = Settings.isolated({});
			const haiku = makeModel("test", "claude-haiku-4.5");
			const codex = makeModel("test", "gpt-5.1-codex");
			const { hub } = createHub({ models: [codex, haiku], scoped: true, settings });

			const rendered = normalize(hub.render(220));
			// Auto-selection tags smol → haiku and slow → codex, but only the
			// selected model's chips render (in the detail line). With row
			// chips both would appear at once.
			const hollow = ["○ smol", "○ slow"].filter(chip => rendered.includes(chip));
			expect(hollow).toHaveLength(1);
			expect(rendered).not.toContain("● smol");
		});

		test("roles view reflects auto thinking from defaultThinkingLevel and :auto suffixes", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const settings = Settings.isolated({
				defaultThinkingLevel: AUTO_THINKING,
				modelRoles: {
					default: `${model.provider}/${model.id}`,
					smol: `${model.provider}/${model.id}:auto`,
				},
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			const lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const defaultRow = lines.find(line => line.includes("DEFAULT"));
			const smolRow = lines.find(line => line.includes("SMOL"));
			expect(defaultRow).toContain("auto");
			expect(defaultRow).not.toContain("inherit");
			expect(smolRow).toContain("auto");
		});
		test.each([
			[120_000, "120k"],
			["60%", "60%"],
			["f120000", "f120k"],
		] as const)("separates role budgets from the model-wide compaction entry %s", (entry, label) => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const selector = `${model.provider}/${model.id}`;
			const settings = Settings.isolated({
				modelRoles: { default: selector, smol: selector },
				"compaction.modelThresholds": { [selector]: entry },
				"compaction.modelThresholdsEnabled": false,
			});
			settings.setRoleEffortSelection("default", { mode: "auto", allowed: [Effort.Low, Effort.High] });
			settings.setRoleSetting("default", cfgCompactionThresholdTokens, 80_000);
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
				callbacks: { onCompactionPointChange: () => undefined },
			});
			hub.handleInput(UP);
			const lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const defaultRow = lines.find(line => line.includes("DEFAULT"));
			const smolRow = lines.find(line => line.includes("SMOL"));
			expect(defaultRow).toContain("Auto [low, high]");
			expect(defaultRow).toContain("budget 80,000");
			expect(smolRow).not.toContain("budget");
			expect(defaultRow).not.toContain(`compact ${label}`);
			expect(smolRow).not.toContain(`compact ${label}`);
			const native = picker(hub);
			expect(native.items?.find(item => item.id === "role:default")?.facts).toMatchObject({ budget: "80000" });
			expect(native.items?.find(item => item.id === "role:smol")?.facts?.budget).toBeUndefined();
			expect(native.items?.find(item => item.id === "role:default")?.facts?.compaction).toBeUndefined();
			for (const width of [36, 60, 90]) {
				expect(hub.render(width).every(line => Bun.stringWidth(line) <= width)).toBe(true);
			}
			hub.state.handleEvent({ type: "action", act: "scope", value: "all" });
			hub.handleInput("\n");
			hub.handleInput("m");
			expect(footerLine(hub.render(220))).toContain(`${model.id} limit:`);
			expect(footerLine(hub.render(220))).toContain(label);
		});

		test("real settings initialization without model limits renders no compaction summary", async () => {
			const parent = path.join(os.homedir(), ".cache/npi-canary");
			await fs.mkdir(parent, { recursive: true });
			const root = await fs.mkdtemp(path.join(parent, "model-limit-"));
			try {
				const settings = await Settings.init({ cwd: root, agentDir: root, inMemory: true });
				const model = makeModel("test", "no-limit");
				settings.setModelRole("default", "test/no-limit");
				const { hub } = createHub({ models: [model], scoped: true, settings });
				hub.handleInput(UP);
				const lines = hub.render(220).map(line => stripVTControlCharacters(line));
				expect(lines.find(line => line.includes("DEFAULT"))).toContain("no-limit");
				expect(lines.some(line => line.includes("compact "))).toBe(false);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		});
		test.each(["fixed", "auto"] as const)(
			"selected role highlights its %s reasoning cell across pane focus",
			mode => {
				const model = getBundledModel("openai", "gpt-5.5");
				if (!model) throw new Error("Expected bundled reasoning model");
				const settings = Settings.isolated({
					modelRoles: { default: "openai/gpt-5.5", smol: "openai/gpt-5.5" },
				});
				const selection: HubEffortSelection =
					mode === "auto"
						? { mode: "auto", allowed: [Effort.Low, Effort.High] }
						: { mode: "fixed", level: Effort.High };
				settings.setRoleEffortSelection("default", selection);
				settings.setRoleEffortSelection("smol", selection);
				const { hub } = createHub({ models: [model], scoped: true, settings });
				const glyph = thinkingGlyph(mode === "auto" ? AUTO_THINKING : ThinkingLevel.High);
				const label = mode === "auto" ? "Auto [low, high]" : "high";
				const effort = glyph ? `${glyph} ${label}` : label;

				hub.handleInput(UP); // Roles preview; sidebar still owns focus.
				for (const focusKey of ["", "\n", LEFT]) {
					if (focusKey) hub.handleInput(focusKey);
					for (const width of [120, 220]) {
						const lines = hub.render(width);
						const selected = lines.find(line => stripVTControlCharacters(line).includes("DEFAULT"));
						const other = lines.find(line => stripVTControlCharacters(line).includes("SMOL"));
						expect(selected).toContain(currentTheme().fg("accent", effort));
						expect(other).toContain(currentTheme().fg("dim", effort));
					}
					for (const width of [36, 60, 90]) {
						const lines = hub.render(width);
						expect(lines.every(line => Bun.stringWidth(line) <= width)).toBe(true);
						const selected = lines.find(line => stripVTControlCharacters(line).includes("DEFAULT"));
						if (selected && stripVTControlCharacters(selected).includes(label)) {
							expect(selected).toContain(currentTheme().fg("accent", effort));
						}
					}
				}
				hub.handleInput("\n"); // Return focus to role rows.
				hub.handleInput(DOWN); // DEFAULT → SMOL.
				const moved = hub.render(120);
				expect(moved.find(line => stripVTControlCharacters(line).includes("SMOL"))).toContain(
					currentTheme().fg("accent", effort),
				);
				expect(moved.find(line => stripVTControlCharacters(line).includes("DEFAULT"))).toContain(
					currentTheme().fg("dim", effort),
				);
			},
		);

		test("thinking-only edits preserve the model and scope from the persisted role layer", () => {
			// Reasoning models: `t` only opens a strip where a level can apply.
			const storedModel = getBundledModel("openai", "gpt-5.5");
			const effectiveModel = getBundledModel("openai", "gpt-5.6");
			if (!storedModel || !effectiveModel) throw new Error("Expected bundled OpenAI models");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", `${storedModel.provider}/${storedModel.id}`);
			settings.overrideModelRoles({ default: `${effectiveModel.provider}/${effectiveModel.id}` });
			const { hub, onAssign } = createHub({ models: [storedModel, effectiveModel], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput("\n"); // Dive into role rows on DEFAULT.
			hub.handleInput("t");
			hub.handleInput(DOWN); // Inherit → off.
			hub.handleInput("\n");

			expect(onAssign.mock.calls[0]?.[0]).toBe(storedModel);
			expect(onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(onAssign.mock.calls[0]?.[4]).toBe("global");
		});

		test("x clears a configured role back to auto-selection", () => {
			const model = makeModel("test", "worker-model");
			const settings = Settings.isolated({
				modelRoles: { smol: "test/worker-model" },
			});
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
				callbacks: {
					// Emulate the controller: clearing deletes the persisted role.
					onUnassign: role => settings.setModelRole(role, undefined),
				},
			});

			hub.handleInput(UP); // All models → Roles (top of the sidebar)
			hub.handleInput("\n"); // dive into the role rows
			hub.handleInput(DOWN); // default → smol row
			hub.handleInput("x");

			expect(settings.getModelRole("smol")).toBeUndefined();
			const lines = hub.render(220).map(line => stripVTControlCharacters(line));
			const smolRow = lines.find(line => line.includes("SMOL"));
			// No auto candidate resolves for this synthetic model, so the row
			// reads as unassigned instead of keeping the cleared value.
			expect(smolRow).not.toContain("worker-model");
			expect(smolRow).toContain("—");
		});
	});

	describe("model kind tabs", () => {
		test("filters the browser to the selected catalog kind", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			const initial = normalize(hub.render(220));
			expect(initial).toContain("Kind:");
			expect(initial).toContain("all");
			expect(initial).toContain("chat");
			expect(initial).toContain("image");
			hub.handleInput(ALT_RIGHT);
			hub.handleInput(ALT_RIGHT);
			hub.handleInput(ALT_RIGHT);

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("image-model");
			expect(rendered).not.toContain("chat-model");
		});
	});

	describe("hop focus stability", () => {
		test("hopping onto Roles keeps provider navigation instead of capturing the arrows", () => {
			const model = makeModel("prov-a", "model-a");
			const { hub } = createHub({ models: [model] });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			// The roles view shows as a preview, but arrows keep hopping.
			hub.handleInput(DOWN); // continues to All models — not a role row
			expect(normalize(hub.render(220))).toContain("All available models");
		});

		test("searching retains Roles and effort scopes while provider hops remain reachable", () => {
			const model = makeModel("prov-a", "target-model");
			const { hub } = createHub({ models: [model] });

			hub.handleInput("/");
			for (const ch of "target") hub.handleInput(ch);
			hub.handleInput("\n"); // retain the query and return to navigation
			hub.handleInput(LEFT); // switch focus to sidebar
			hub.handleInput("G"); // last matching provider without wrapping
			expect(normalize(hub.render(220))).toContain("prov-a ·");
		});

		test("provider sidebar counts agree with the free keyword", () => {
			// Regression: the sidebar counts come from the hub's own filter, so
			// if only the browser learned the cost keyword a free provider would
			// render 0, gray out, and drop out of the scope hop while its rows
			// were still listed.
			const { hub } = createHub({
				models: [
					makeModel("nvidia", "nemotron-3-nano"),
					makeModel("anthropic", "claude-sonnet-4-5", 128_000, {
						input: 3,
						output: 15,
						cacheRead: 0.3,
						cacheWrite: 3.75,
					}),
				],
			});

			hub.handleInput("/");
			for (const ch of "free") hub.handleInput(ch);
			hub.handleInput("\n");

			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("All models 1");
			expect(rendered).toContain("nvidia 1");
			expect(rendered).toContain("anthropic 0");
		});
	});

	describe("sidebar rebuild during navigation", () => {
		test("keeps focus on a surviving provider when the focused entry vanishes on refresh", async () => {
			vi.useFakeTimers();
			try {
				const models = [makeModel("alpha", "m"), makeModel("beta", "m"), makeModel("gamma", "m")];
				// A keyless discoverable local endpoint: starts visible (discovery
				// "empty"), then entering its catalog finds it unreachable and it
				// flips to hidden (optional + "unavailable"), vanishing from the list.
				let localStatus = "empty";
				const { hub } = createHub({
					models,
					registry: {
						getDiscoverableProviders: () => ["delta-local"],
						getProviderDiscoveryState: providerId =>
							providerId === "delta-local" ? { optional: true, status: localStatus } : undefined,
						refreshProvider: async providerId => {
							if (providerId === "delta-local") localStatus = "unavailable";
						},
					},
				});

				// Highlight the keyless provider, then enter to schedule its refresh.
				hub.handleInput(DOWN); // All models → Effort rules
				hub.handleInput(DOWN); // Effort rules → Context rules
				hub.handleInput(DOWN); // Context rules → Model overrides
				hub.handleInput(DOWN); // Model overrides → New models
				hub.handleInput(DOWN); // New models → alpha
				hub.handleInput(DOWN); // alpha → beta
				hub.handleInput(DOWN); // beta → delta-local
				hub.handleInput("\r");
				expect(normalize(hub.render(220))).toContain("delta-local ·");

				// Fire the queued explicit-entry refresh, then flush the async rebuild
				// (refreshProvider resolves on a microtask before #syncFromRegistryState).
				vi.advanceTimersByTime(200);
				await Promise.resolve();
				await Promise.resolve();

				// delta-local is gone; focus must land on the neighbouring provider,
				// not snap back to "All models" at the top.
				const rendered = normalize(hub.render(220));
				expect(rendered).not.toContain("All available models");
				expect(rendered).toContain("gamma ·");
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("typing focus", () => {
		test("typing on All models switches focus to model list and navigates results with arrows", () => {
			const modelA = makeModel("test", "model-a");
			const modelB = makeModel("test", "model-b");
			const { hub, onAssign } = createHub({ models: [modelA, modelB], scoped: true });

			// Type to search
			hub.handleInput("/");
			for (const ch of "model") hub.handleInput(ch);

			// Focus is now on the model list
			expect(hub.state.filterFocused).toBe(true);
			expect(hub.state.focus).toBe("list");
			hub.handleInput("\n"); // confirm search before navigating its results
			// Down arrow navigates within the model list (from model-a to model-b)
			hub.handleInput(DOWN);
			hub.handleInput("\n"); // open role strip for model-b

			hub.handleInput("\n"); // assign to default
			hub.handleInput("\n"); // confirm effort, then persist assignment
			expect(onAssign.mock.calls[0]?.[0]).toBe(modelB);
		});

		test("slash on Roles searches roles in place and focuses their rows", () => {
			const model = makeModel("prov-a", "target-model");
			const { hub } = createHub({ models: [model] });

			hub.handleInput(UP); // All models → Roles (scope focus)

			// Roles owns its own search rather than switching to the model catalog.
			hub.handleInput("/");
			hub.handleInput("t");
			expect(hub.state.activeEntryId).toBe("roles");
			expect(hub.state.rolesQuery).toBe("t");
			expect(picker(hub).query).toBe("t");
			expect(hub.state.focus).toBe("list");
			expect(hub.state.filterFocused).toBe(true);
			hub.handleInput(ESC);
			expect(hub.state.filterFocused).toBe(true); // Insert → Normal
			hub.handleInput(ESC);
			expect(hub.state.filterFocused).toBe(false);
		});

		test("locked provider requires returning to All models before searching available models", () => {
			const model = makeModel("anthropic", "claude-locked-test");
			const { hub } = createHub({
				models: [model],
				registry: { getAvailable: () => [] },
			});

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN); // New models → locked anthropic
			expect(normalize(hub.render(220))).toContain("anthropic has no credentials configured");

			hub.handleInput(UP); // locked provider → New models
			hub.handleInput(UP); // New models → Model overrides
			hub.handleInput(UP); // Model overrides → Context rules
			hub.handleInput(UP); // Context rules → Effort rules
			hub.handleInput(UP); // Effort rules → All models
			hub.handleInput("/");
			hub.handleInput("t");
			expect(normalize(hub.render(220))).toContain("All available models");
			expect(hub.state.filterFocused).toBe(true);
			hub.handleInput(ESC);
			expect(hub.state.filterFocused).toBe(true); // Insert → Normal
			hub.handleInput(ESC);
			expect(hub.state.filterFocused).toBe(false);
			expect(hub.state.focus).toBe("list");
		});
	});

	describe("quick-switch cycle and custom roles", () => {
		test("c toggles cycle membership, [ reorders, and the preview tracks the order", () => {
			const model = makeModel("test", "cycle-model");
			const settings = Settings.isolated({});
			const changes: string[][] = [];
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
				callbacks: {
					onCycleOrderChange: order => {
						changes.push([...order]);
						cfgCycleOrder.set(settings, order);
					},
				},
			});

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			hub.handleInput("\n"); // dive into rows; cursor on DEFAULT

			// Default cycle is [smol, default, slow]: c removes default…
			hub.handleInput("c");
			expect(changes[0]).toEqual(["smol", "slow"]);
			// …c again re-appends it at the end…
			hub.handleInput("c");
			expect(changes[1]).toEqual(["smol", "slow", "default"]);
			// …and [ moves it one slot earlier.
			hub.handleInput("[");
			expect(changes[2]).toEqual(["smol", "default", "slow"]);

			// The preview line renders the resulting ctrl+p track in order.
			const preview = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("cycle:"));
			expect(preview).toBeDefined();
			const previewText = preview ?? "";
			expect(previewText.indexOf("smol")).toBeGreaterThan(-1);
			expect(previewText.indexOf("smol")).toBeLessThan(previewText.indexOf("default"));
			expect(previewText.indexOf("default")).toBeLessThan(previewText.indexOf("slow"));
		});

		test("separates the quick-cycle icon from its ordinal", () => {
			const model = makeModel("test", "cycle-model");
			const settings = Settings.isolated({
				cycleOrder: ["default"],
				modelRoles: { default: `${model.provider}/${model.id}` },
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles.
			const defaultRow = hub
				.render(220)
				.map(line => stripVTControlCharacters(line))
				.find(line => line.includes("DEFAULT"));

			expect(defaultRow).toContain(`${currentTheme().symbols.symbol("icon.loop")} 1`);
		});

		test("the + New role row names a custom role and jumps into assigning it", () => {
			const model = makeModel("test", "reviewer-model");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			hub.handleInput("\n"); // dive into rows
			hub.handleInput("G"); // trailing "+ New fallback…" row
			hub.handleInput(UP); // skips the section divider up to "+ New role…"
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toContain("New role name:");

			for (const ch of "reviewer") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Assigning reviewer");

			hub.handleInput("\n"); // focus already on the model rows: pick the sole model
			hub.handleInput("\n"); // Confirm staged effort.
			expect(onAssign).toHaveBeenCalledTimes(1);
			const call = onAssign.mock.calls[0];
			expect(call?.[1]).toBe("reviewer");
			expect(call?.[3]).toBe("test/reviewer-model");
		});

		test("s saves the current setup as a named model preset", () => {
			const model = makeModel("test", "preset-model");
			const onSavePreset = vi.fn();
			const { hub } = createHub({ models: [model], scoped: true, callbacks: { onSavePreset } });

			hub.handleInput(UP); // All models → Roles (since Recent is removed)
			hub.handleInput("\n"); // dive into rows
			expect(footerLine(hub.render(220))).toContain("save preset");

			hub.handleInput("s");
			expect(footerLine(hub.render(220))).toContain("Preset name:");

			for (const ch of "work-setup") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(onSavePreset).toHaveBeenCalledTimes(1);
			expect(onSavePreset).toHaveBeenCalledWith("work-setup");

			hub.handleInput("s");
			for (const ch of "1bad") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(onSavePreset).toHaveBeenCalledTimes(1);
			expect(footerLine(hub.render(220))).toContain("Preset name:");

			const { hub: bareHub } = createHub({ models: [model], scoped: true });
			bareHub.handleInput(UP); // All models → Roles (since Recent is removed)
			bareHub.handleInput("\n"); // dive into rows
			expect(footerLine(bareHub.render(220))).not.toContain("save preset");

			bareHub.handleInput("s");
			expect(footerLine(bareHub.render(220))).not.toContain("Preset name:");
		});

		test("name strips keep printable cancel/submit/delete bindings literal and retain physical exits", () => {
			const previous = getKeybindings();
			setKeybindings(
				KeybindingsManager.inMemory({
					"tui.select.cancel": "j",
					"tui.input.submit": "s",
					"tui.editor.deleteCharBackward": "k",
				}),
			);
			try {
				const onSavePreset = vi.fn();
				const { hub, onCancel } = createHub({
					models: [makeModel("test", "preset-model")],
					scoped: true,
					callbacks: { onSavePreset },
				});
				for (const key of [UP, "\n", "s"]) hub.handleInput(key);
				for (const char of "jsk-work") hub.handleInput(char);
				hub.handleInput("\x1b[115u");
				const typed = hub.state.strip;
				if (typed?.kind !== "name") throw new Error("Expected a focused preset-name strip");
				expect(typed.field.text).toBe("jsk-works");
				expect(typed.focused !== false).toBe(true);
				expect(onSavePreset).not.toHaveBeenCalled();
				hub.handleInput("\r");
				expect(onSavePreset).toHaveBeenCalledTimes(1);
				expect(onSavePreset).toHaveBeenCalledWith("jsk-works");

				hub.handleInput("s");
				for (const char of "jsk-draft") hub.handleInput(char);
				hub.handleInput(ESC);
				const defocused = hub.state.strip;
				if (defocused?.kind !== "name") throw new Error("Expected Escape to retain the name strip");
				expect(defocused.field.text).toBe("jsk-draft");
				expect(defocused.focused !== false).toBe(false);
				expect(onCancel).not.toHaveBeenCalled();
				hub.handleInput(ESC);
				expect(hub.state.strip).toBeNull();
				expect(onCancel).not.toHaveBeenCalled();
				expect(onSavePreset).toHaveBeenCalledTimes(1);
			} finally {
				setKeybindings(previous);
			}
		});

		test("name-strip typing keeps an ordinary word in one undo unit", () => {
			const previous = getKeybindings();
			setKeybindings(
				KeybindingsManager.inMemory({
					"tui.select.cancel": "j",
					"tui.input.submit": "s",
					"tui.editor.deleteCharBackward": "k",
					"tui.editor.undo": "ctrl+z",
				}),
			);
			try {
				const onSavePreset = vi.fn();
				const { hub } = createHub({
					models: [makeModel("test", "preset-model")],
					scoped: true,
					callbacks: { onSavePreset },
				});
				for (const key of [UP, "\n", "s"]) hub.handleInput(key);
				for (const char of "discard") hub.handleInput(char);
				hub.handleInput("\x1a");
				for (const char of "kept") hub.handleInput(char);
				hub.handleInput("\r");
				expect(onSavePreset).toHaveBeenCalledTimes(1);
				expect(onSavePreset).toHaveBeenCalledWith("kept");
			} finally {
				setKeybindings(previous);
			}
		});

		test("ctrl+←/→ switch between saved model presets from the Roles view", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const c = makeModel("test", "model-c");
			const settings = Settings.isolated({ modelRoles: { default: "test/model-a" } });
			cfgModelPresets.setEntry(settings, "alpha", { modelRoles: { default: "test/model-a" } });
			cfgModelPresets.setEntry(settings, "beta", { modelRoles: { default: "test/model-b" } });
			cfgModelPresets.setEntry(settings, "gamma", { modelRoles: { default: "test/model-c" } });
			// Mirror the controller: applying a preset writes its roles; "beta" is refused and writes nothing.
			const onSwitchPreset = vi.fn((name: string) => {
				if (name === "beta") return;
				settings.setModelRole("default", name === "alpha" ? "test/model-a" : "test/model-c");
			});
			const { hub } = createHub({ models: [a, b, c], scoped: true, settings, callbacks: { onSwitchPreset } });

			hub.handleInput(UP); // All models → Roles
			expect(normalize(hub.render(220))).toContain("Preset: alpha");

			hub.handleInput(CTRL_RIGHT); // alpha → beta (refused: nothing written)
			expect(onSwitchPreset).toHaveBeenLastCalledWith("beta");
			expect(normalize(hub.render(220))).toContain("Preset: alpha");

			hub.handleInput(CTRL_RIGHT); // steps past the refused preset
			expect(onSwitchPreset).toHaveBeenLastCalledWith("gamma");
			expect(normalize(hub.render(220))).toContain("Preset: gamma");
			expect(settings.getModelRole("default")).toBe("test/model-c");

			hub.handleInput(CTRL_RIGHT); // wraps to the first preset
			expect(onSwitchPreset).toHaveBeenLastCalledWith("alpha");
			expect(normalize(hub.render(220))).toContain("Preset: alpha");

			hub.handleInput(CTRL_LEFT); // wraps back to the last preset
			expect(onSwitchPreset).toHaveBeenLastCalledWith("gamma");

			// p/P are the fork's paste keys on the role rows; presets switch only on ctrl+←/→,
			// and outside the Roles view the keys never switch presets.
			hub.handleInput("\n"); // dive into the rows
			hub.handleInput("p");
			hub.handleInput("P");
			expect(onSwitchPreset).toHaveBeenCalledTimes(4);
			hub.handleInput(LEFT); // back to the sidebar
			hub.handleInput(DOWN); // Roles → All models
			hub.handleInput(CTRL_RIGHT);
			expect(onSwitchPreset).toHaveBeenCalledTimes(4);
		});

		test("picking a role lands the arrows on the model rows, keeping the assignment flow", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, onAssign } = createHub({ models: [a, b], scoped: true });

			hub.handleInput(UP); // All models → Roles
			hub.handleInput("\n"); // dive into the rows
			hub.handleInput("\n"); // DEFAULT row → selector-choice strip
			hub.handleInput("\n"); // "pick model…" → assign mode
			expect(normalize(hub.render(220))).toContain("Assigning DEFAULT");

			hub.handleInput(DOWN); // moves through the models, not the sidebar
			hub.handleInput("\n");
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(onAssign.mock.calls[0]?.[3]).toBe("test/model-b");
		});
	});

	describe("assignment strips", () => {
		test("stage selector and effort together, then persist once on confirmation", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });
			hub.handleInput("\n"); // model list
			hub.handleInput("\n"); // role strip
			hub.handleInput("\n"); // effort strip
			expect(onAssign).not.toHaveBeenCalled();
			expect(footerLine(hub.render(220))).toContain("xhigh");
			expect(footerLine(hub.render(220))).not.toContain("max");
			hub.handleInput(DOWN); // off
			hub.handleInput("\n");
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[0]).toBe(model);
			expect(onAssign.mock.calls[0]?.[5]).toEqual({ mode: "fixed", level: ThinkingLevel.Off });
		});
		test("a model with no reasoning surface is assigned without a thinking strip", () => {
			// inherit/off/auto are all no-ops for an STT/TTS/image model, so the
			// assignment completes instead of parking on a dead strip (#13111).
			const model = makeModel("local", "parakeet-tdt-0.6b-v3", 128_000, undefined, "stt");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toContain("dictation");

			hub.handleInput("\n"); // assign to dictation (first chip)
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[1]).toBe("dictation");
			expect(onAssign.mock.calls[0]?.[2]).toBe(ThinkingLevel.Inherit);
			const footer = footerLine(hub.render(220));
			expect(footer).not.toContain("inherit");
			expect(footer).not.toContain("auto");
		});
		test("t and its hint stay inert on a role row whose model cannot reason", () => {
			const model = makeModel("local", "parakeet-tdt-0.6b-v3", 128_000, undefined, "stt");
			const settings = Settings.isolated({ modelRoles: { dictation: "local/parakeet-tdt-0.6b-v3" } });
			const { hub } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP); // All models → Roles.
			hub.handleInput("\n"); // Dive into the role rows.
			const selected = () =>
				hub
					.render(220)
					.map(line => stripVTControlCharacters(line))
					.find(line => line.includes("❯")) ?? "";
			for (let step = 0; step < getKnownRoleIds(settings).length && !selected().includes("DICTATION"); step++)
				hub.handleInput(DOWN);
			expect(selected()).toContain("DICTATION");

			expect(footerLine(hub.render(220))).not.toContain("t thinking");
			hub.handleInput("t");
			expect(footerLine(hub.render(220))).not.toContain("inherit");
		});
		test("a reasoner without an effort ladder keeps the always-on levels", () => {
			// `thinking: undefined` means "no dial", not "no thinking": off and
			// auto still change what the model does, so the strip must open.
			const model = getBundledModel("xai", "grok-code-fast-1");
			if (!model) throw new Error("Expected bundled model xai/grok-code-fast-1");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n"); // assign to default (first chip)
			const thinking = footerLine(hub.render(220));
			expect(thinking).toContain("inherit");
			expect(thinking).toContain("off");
			expect(thinking).toContain("auto");
			expect(thinking).not.toContain("high");
		});
		test("awaits an async default assignment and does not recommit its preselected thinking", async () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const assignment = Promise.withResolvers<boolean>();
			const onAssign = vi.fn(() => assignment.promise);
			const { hub } = createHub({ models: [model], scoped: true, callbacks: { onAssign } });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n"); // Open role strip.
			hub.handleInput("\n"); // Stage default; thinking strip opens without writing.
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput("\n"); // Confirm inherit and begin async assignment.
			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(normalize(hub.render(220))).toContain("Applying model");
			hub.handleInput("\n"); // A repeated Enter while persistence is pending is ignored.
			expect(onAssign).toHaveBeenCalledTimes(1);
			assignment.resolve(true);
			await assignment.promise;
			await Promise.resolve();
			expect(onAssign).toHaveBeenCalledTimes(1);
		});
		test("retains a failed async role draft for retry without persisting it", async () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const settings = Settings.isolated({});
			const assignment = Promise.withResolvers<boolean>();
			let attempts = 0;
			const onAssign = vi.fn(() => (attempts++ === 0 ? assignment.promise : true));
			const { hub } = createHub({ models: [model], scoped: true, settings, callbacks: { onAssign } });

			hub.handleInput("\n"); // Select model.
			hub.handleInput("\n"); // Select role.
			hub.handleInput("\n"); // Select effort.
			hub.handleInput("\n"); // First save fails asynchronously.
			assignment.resolve(false);
			await assignment.promise;
			await Promise.resolve();
			expect(settings.getGlobalRoleEffortSelection("default")).toBeUndefined();

			hub.handleInput("\n"); // Retry the same draft.
			expect(onAssign).toHaveBeenCalledTimes(2);
			expect(settings.getGlobalRoleEffortSelection("default")).toEqual({ mode: "inherit" });
		});
		test("ignores changes to staged effort while async persistence is pending", async () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const settings = Settings.isolated({});
			const pending = Promise.withResolvers<boolean>();
			const onAssign = vi.fn(() => pending.promise);
			const { hub } = createHub({ models: [model], scoped: true, settings, callbacks: { onAssign } });

			hub.handleInput("\n"); // Select model.
			hub.handleInput("\n"); // Select role.
			hub.handleInput("\n"); // Open effort choices.
			hub.handleInput(DOWN); // Inherit → Off.
			hub.handleInput("\n"); // Begin async save.
			hub.handleInput(DOWN); // Attempt to change the pending choice.
			hub.handleInput("\n"); // Attempt a duplicate save.
			expect(onAssign).toHaveBeenCalledTimes(1);
			pending.resolve(true);
			await pending.promise;
			await Promise.resolve();
			expect(settings.getGlobalRoleEffortSelection("default")).toEqual({ mode: "fixed", level: ThinkingLevel.Off });
		});
		test.each([false, true])("role save scope defaults globally for replacement=%s", replacement => {
			const model = makeModel("test", "safe-scope-model");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			if (replacement) settings.setProjectModelRole("default", "test/safe-scope-model");
			const { hub, onAssign } = createHub({ models: [model], scoped: true, settings });

			hub.handleInput(UP);
			hub.handleInput("\n"); // Focus DEFAULT.
			hub.handleInput("\n"); // Open selector choice.
			hub.handleInput("\n"); // Pick model.
			hub.handleInput("\n"); // Open save-scope chooser.
			hub.handleInput("\n"); // Accept the default scope without moving.

			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[4]).toBe("global");
		});

		test("role save scope requires an explicit move to select project", () => {
			const model = makeModel("test", "project-scope-model");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			const { hub, onAssign } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput(UP);
			for (let step = 0; step < 4; step++) hub.handleInput("\n");
			hub.handleInput(DOWN);
			hub.handleInput("\n");

			expect(onAssign).toHaveBeenCalledTimes(1);
			expect(onAssign.mock.calls[0]?.[4]).toBe("project");
		});

		test("project storage exposes project and global role actions with callback scopes", () => {
			const model = makeModel("test", "scoped-role-model");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			const projectHarness = createHub({ models: [model], scoped: true, settings });

			projectHarness.hub.handleInput("\n"); // Sidebar → model list.
			projectHarness.hub.handleInput("\n");
			const projectStrip = footerLine(projectHarness.hub.render(220));
			expect(projectStrip).toContain("project default");
			expect(projectStrip).toContain("global default");
			projectHarness.hub.handleInput("\n");
			projectHarness.hub.handleInput("\n"); // Confirm inherited effort.
			expect(projectHarness.onAssign.mock.calls[0]?.[4]).toBe("global");

			const globalHarness = createHub({ models: [model], scoped: true, settings });
			globalHarness.hub.handleInput("\n"); // Sidebar → model list.
			globalHarness.hub.handleInput("\n");
			globalHarness.hub.handleInput(DOWN);
			globalHarness.hub.handleInput("\n");
			globalHarness.hub.handleInput("\n"); // Confirm inherited effort.
			expect(globalHarness.onAssign.mock.calls[0]?.[4]).toBe("project");
		});
		test("shadowed global assignments unassign from the global chip", () => {
			const globalModel = makeModel("test", "a-global-role-model");
			const projectModel = makeModel("test", "z-project-role-model");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("default", `${globalModel.provider}/${globalModel.id}`);
			settings.setProjectModelRole("default", `${projectModel.provider}/${projectModel.id}`);
			const { hub, onAssign, onUnassign } = createHub({
				models: [globalModel, projectModel],
				scoped: true,
				settings,
			});

			hub.handleInput("\t"); // Sidebar → model list.
			hub.handleInput(DOWN); // Effective project model → shadowed global model.
			hub.handleInput("\n");
			hub.handleInput("\n");

			expect(onUnassign).toHaveBeenCalledWith("default", "global");
			expect(onAssign).not.toHaveBeenCalled();
		});
		test("overlay tombstones do not hide stored scoped default assignments", async () => {
			const model = makeModel("test", "claude-haiku-4.5");
			const selector = `${model.provider}/${model.id}`;
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-model-hub-"));
			const cwd = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			const overlayPath = path.join(root, "overlay.yml");

			try {
				await Bun.write(
					path.join(agentDir, "config.yml"),
					`modelRoleStorage: project\nmodelRoles:\n  default: ${selector}\n  smol: ${selector}\n`,
				);
				await Bun.write(
					path.join(cwd, ".omp", "config.yml"),
					`modelRoles:\n  default: ${selector}\n  smol: ${selector}\n`,
				);
				await Bun.write(overlayPath, "modelRoles:\n  default: null\n  smol: null\n");
				const settings = await Settings.loadReadOnly({ cwd, agentDir, configFiles: [overlayPath] });
				expect(settings.getModelRole("default")).toBeUndefined();
				expect(settings.getGlobalModelRole("default")).toBe(selector);
				expect(settings.getProjectModelRole("default")).toBe(selector);

				const projectDefault = createHub({ models: [model], scoped: true, settings });
				expect(normalize(projectDefault.hub.render(220))).toContain("○ smol");
				projectDefault.hub.handleInput("\n"); // Sidebar → model list.
				projectDefault.hub.handleInput("\n");
				projectDefault.hub.handleInput("\n");
				expect(projectDefault.onUnassign).toHaveBeenCalledWith("default", "global");
				expect(projectDefault.onAssign).not.toHaveBeenCalled();

				const globalDefault = createHub({ models: [model], scoped: true, settings });
				globalDefault.hub.handleInput("\n"); // Sidebar → model list.
				globalDefault.hub.handleInput("\n");
				globalDefault.hub.handleInput(DOWN);
				globalDefault.hub.handleInput("\n");
				expect(globalDefault.onUnassign).toHaveBeenCalledWith("default", "project");
				expect(globalDefault.onAssign).not.toHaveBeenCalled();

				const projectAutoSelected = createHub({ models: [model], scoped: true, settings });
				projectAutoSelected.hub.handleInput("\n"); // Sidebar → model list.
				projectAutoSelected.hub.handleInput("\n");
				projectAutoSelected.hub.handleInput(DOWN);
				projectAutoSelected.hub.handleInput(DOWN);
				projectAutoSelected.hub.handleInput("\n");
				expect(projectAutoSelected.onUnassign).toHaveBeenCalledWith("smol", "global");
				expect(projectAutoSelected.onAssign).not.toHaveBeenCalled();

				const globalAutoSelected = createHub({ models: [model], scoped: true, settings });
				globalAutoSelected.hub.handleInput("\n"); // Sidebar → model list.
				globalAutoSelected.hub.handleInput("\n");
				globalAutoSelected.hub.handleInput(DOWN);
				globalAutoSelected.hub.handleInput(DOWN);
				globalAutoSelected.hub.handleInput(DOWN);
				globalAutoSelected.hub.handleInput("\n");
				expect(globalAutoSelected.onUnassign).toHaveBeenCalledWith("smol", "project");
				expect(globalAutoSelected.onAssign).not.toHaveBeenCalled();
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		});

		test("auto-selected roles remain assignable when the selected scope has no stored role", () => {
			const model = makeModel("test", "claude-haiku-4.5");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			const { hub, onAssign, onUnassign } = createHub({ models: [model], scoped: true, settings });
			expect(normalize(hub.render(220))).toContain("○ smol");

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput(DOWN); // Global smol → project smol.
			hub.handleInput("\n");
			hub.handleInput("\n"); // Confirm staged effort.

			expect(onAssign.mock.calls[0]?.[1]).toBe("smol");
			expect(onAssign.mock.calls[0]?.[4]).toBe("project");
			expect(onUnassign).not.toHaveBeenCalled();
		});

		test("global assignments preserve thinking from the global role instead of the project override", () => {
			const configuredModel = getBundledModel("openai", "gpt-5.5");
			const targetModel = getBundledModel("openai", "gpt-5.6");
			if (!configuredModel || !targetModel) {
				throw new Error("Expected bundled OpenAI models for scoped thinking test");
			}
			const selector = `${configuredModel.provider}/${configuredModel.id}`;
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			settings.setModelRole("smol", `${selector}:low,missing/unavailable:high`);
			settings.setModelRole("default", "@smol");
			settings.setProjectModelRole("smol", `${selector}:high`);
			settings.setProjectModelRole("default", "@smol");
			const { hub, onAssign } = createHub({ models: [configuredModel, targetModel], scoped: true, settings });

			hub.handleInput("\t"); // Sidebar → model list.
			hub.handleInput(DOWN); // Effective configured model → assignment target.
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n"); // Confirm preserved global effort.

			expect(onAssign.mock.calls[0]?.[2]).toBe(ThinkingLevel.Low);
			expect(onAssign.mock.calls[0]?.[4]).toBe("global");
			expect(onAssign).toHaveBeenCalledTimes(1);
		});
		test("project-scope alias falls back to the global role when the project role is absent", () => {
			const configuredModel = getBundledModel("openai", "gpt-5.5");
			const targetModel = getBundledModel("openai", "gpt-5.6");
			if (!configuredModel || !targetModel) {
				throw new Error("Expected bundled OpenAI models for project alias fallback test");
			}
			const selector = `${configuredModel.provider}/${configuredModel.id}`;
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			// Global smol selects a concrete model with :low plus an unavailable
			// fallback — the alias must resolve to this, not built-in priority.
			settings.setModelRole("smol", `${selector}:low,missing/unavailable:high`);
			// Global default also points at @smol — another project/effective
			// conflict that would expose merged-resolution contamination if the
			// alias lookup consulted merged settings instead of project-first.
			settings.setModelRole("default", "@smol");
			// Project default is @smol; project smol is absent — the alias must
			// fall back to the global smol, not built-in priority defaults.
			settings.setProjectModelRole("default", "@smol");

			// Assignment thinking: the preserved level comes from the global
			// smol fallback (:low), not built-in priority defaults (Inherit).
			const assignHub = createHub({ models: [configuredModel, targetModel], scoped: true, settings });
			assignHub.hub.handleInput("\t"); // Sidebar → model list.
			assignHub.hub.handleInput(DOWN); // gpt-5.5 → gpt-5.6.
			assignHub.hub.handleInput("\n"); // Open the role strip for gpt-5.6.
			assignHub.hub.handleInput(DOWN); // Global default → project default.
			assignHub.hub.handleInput("\n"); // Assign to project default.
			assignHub.hub.handleInput("\n"); // Confirm preserved project effort.
			expect(assignHub.onAssign).toHaveBeenCalledTimes(1);
			expect(assignHub.onAssign.mock.calls[0]?.[1]).toBe("default");
			expect(assignHub.onAssign.mock.calls[0]?.[2]).toBe(ThinkingLevel.Low);
			expect(assignHub.onAssign.mock.calls[0]?.[4]).toBe("project");

			// Chip classification: on gpt-5.5, the project default chip is
			// "assigned here" because @smol falls back to global smol → gpt-5.5.
			const classifyHub = createHub({ models: [configuredModel, targetModel], scoped: true, settings });
			classifyHub.hub.handleInput("\t"); // Sidebar → model list.
			classifyHub.hub.handleInput("\n"); // Open the role strip for gpt-5.5.
			classifyHub.hub.handleInput(DOWN); // Global default → project default.
			classifyHub.hub.handleInput("\n"); // Select project default.
			expect(classifyHub.onUnassign).toHaveBeenCalledWith("default", "project");
			expect(classifyHub.onAssign).not.toHaveBeenCalled();
		});

		test("renders max as a real final tier on max-capable models (gpt-5.6)", () => {
			const model = getBundledModel("openai", "gpt-5.6");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.6");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n");
			hub.handleInput("\n");
			const thinking = footerLine(hub.render(220));
			expect(thinking).toContain("xhigh");
			expect(thinking).toContain("max");
		});

		test("Enter on a chip already holding this model unassigns it", () => {
			const model = makeModel("test", "toggled-model");
			const settings = Settings.isolated({ modelRoles: { smol: "test/toggled-model" } });
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
				callbacks: {
					onUnassign: (role, scope) => {
						if (scope === "global") settings.setModelRole(role, undefined);
					},
				},
			});

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n"); // role strip
			hub.handleInput(DOWN); // default → smol chip (down moves right)
			hub.handleInput("\n");

			expect(settings.getGlobalModelRole("smol")).toBeUndefined();
		});

		test("role strip offers only roles the model can fill", () => {
			const chat = makeModel("test", "chat-model");
			const search = makeModel("web", "perplexity", 128_000, undefined, "search");
			const { hub } = createHub({ models: [chat, search], scoped: true });
			hub.handleInput("\t");

			hub.handleInput("/");
			for (const ch of "chat-model") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");
			const chatStrip = footerLine(hub.render(400));
			expect(chatStrip).toContain("default");
			expect(chatStrip).toContain("smol");
			expect(chatStrip).toContain("judge");
			expect(chatStrip).toContain("retry-fallback");
			expect(chatStrip).not.toContain("image");
			expect(chatStrip).not.toContain("web");
			expect(chatStrip).not.toContain("speech");
			expect(chatStrip).not.toContain("dictation");
			hub.handleInput(ESC);
			hub.handleInput("/"); // explicitly refocus the retained query

			hub.handleInput("\x15"); // clear the query while editing
			for (const ch of "perplexity") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");
			const searchStrip = footerLine(hub.render(400));
			expect(searchStrip).toContain("web");
			expect(searchStrip).toContain("fallbacks:perplexity");
			expect(searchStrip).not.toContain("default");
			expect(searchStrip).not.toContain("smol");
			expect(searchStrip).not.toContain("judge");
			expect(searchStrip).not.toContain("retry-fallback");
		});

		test("retry fallback is staged until effort confirmation, and cancel makes no change", () => {
			const model = makeModel("test", "retry-fallback-model");
			const settings = Settings.isolated({});
			const { hub, onAssign, onFallbackChainChange } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput("\n"); // model list
			hub.handleInput("\n"); // role strip
			hub.handleInput("G"); // retry fallback
			hub.handleInput("\n"); // effort strip, still uncommitted
			expect(onFallbackChainChange).not.toHaveBeenCalled();
			hub.handleInput(ESC);
			expect(cfgRetryFallbackChains.get(settings).default).toBeUndefined();
			expect(onAssign).not.toHaveBeenCalled();
			const resumed = createHub({ models: [model], scoped: true, settings });
			resumed.hub.handleInput("\n");
			resumed.hub.handleInput("\n");
			resumed.hub.handleInput("G");
			resumed.hub.handleInput("\n");
			resumed.hub.handleInput("\n"); // confirm Inherit
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/retry-fallback-model"]);
			expect(cfgFallbackEffortSelections.get(settings).default?.["test/retry-fallback-model"]).toEqual({
				mode: "inherit",
			});
		});

		test("overflowing role strip scrolls left so the selected chip stays visible", () => {
			const model = makeModel("test", "narrow-strip-model");
			const { hub } = createHub({ models: [model], scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			hub.handleInput("\n"); // open the role strip
			// At a deliberately wide viewport every chip fits and no left ellipsis appears.
			expect(footerLine(hub.render(400))).not.toContain("…");

			hub.handleInput("G"); // trailing retry-fallback chip
			const narrow = footerLine(hub.render(80));
			expect(narrow).toContain("[ retry-fallback");
			expect(narrow).toContain("…");

			// Back on the first chip the window resets — no leading ellipsis.
			hub.handleInput("g");
			hub.handleInput("g"); // first chip
			const reset = footerLine(hub.render(80));
			expect(reset).toContain("[ default");
			expect(reset.trimStart().startsWith("…")).toBe(false);
		});
	});

	describe("fallback chains in the roles view", () => {
		/** Hop to the Roles sidebar entry and dive into its rows. */
		function enterRolesView(hub: MountedHub): void {
			hub.handleInput(UP); // All models → Roles
			hub.handleInput("\n"); // dive into the rows
		}

		test("renders configured chain entries as indented rows under their role", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: ["test/model-a", "test/model-b"] },
			});
			const { hub } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("↳ test/model-a");
			expect(rendered).toContain("↳ test/model-b");
		});

		test.each(["re:model-a$", "test/*", "test/vendor/*", "test/not-in-catalog"])(
			"authors a %s chain key before selecting a fallback model",
			key => {
				const settings = Settings.isolated({});
				const { hub, onAssign } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
				enterRolesView(hub);
				hub.handleInput("G"); // New fallback
				for (const input of ["\n", DOWN, "\n"]) hub.handleInput(input);
				for (const char of key) hub.handleInput(char);
				hub.handleInput("\n"); // key -> fallback selector choice, no primary-model picker
				expect(hub.state.strip?.kind).toBe("selectorChoice");
				expect(cfgRetryFallbackChains.get(settings)).toEqual({});
				for (const input of ["\n", "\n", "\n"]) hub.handleInput(input); // model, effort, save
				expect(cfgRetryFallbackChains.get(settings)[key]).toEqual(["test/model-a"]);
				expect(onAssign).not.toHaveBeenCalled();
				expect(normalize(hub.render(220))).toContain(key);
			},
		);

		test.each(["test/model-*", "*/model-a", "test/?", "test/[ab]/*", "re:("])(
			"rejects unsupported or malformed fallback key %s without changing a chain",
			key => {
				const settings = Settings.isolated({});
				const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
				enterRolesView(hub);
				hub.handleInput("G");
				for (const input of ["\n", DOWN, "\n"]) hub.handleInput(input);
				for (const char of key) hub.handleInput(char);
				hub.handleInput("\n");
				expect(hub.state.strip).toMatchObject({ kind: "name", purpose: "pattern" });
				expect(cfgRetryFallbackChains.get(settings)).toEqual({});
			},
		);

		test("cancels a newly authored regex chain without writing an empty chain", () => {
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [], settings });
			hub.state.handleEvent({ type: "action", act: "scope", value: "roles" });
			hub.handleInput("G");
			for (const input of ["\n", DOWN, "\n"]) hub.handleInput(input);
			for (const char of "re:not-in-catalog") hub.handleInput(char);
			hub.handleInput("\n");
			expect(hub.state.strip?.kind).toBe("selectorChoice");
			hub.handleInput(ESC);
			expect(cfgRetryFallbackChains.get(settings)).toEqual({});
		});

		test("edits slashless regex keys and preserves chain entries and effort selections", () => {
			const original = "re:model-a$";
			const renamed = "re:model-b$";
			const fallback = "test/model-a";
			const settings = Settings.isolated({
				"retry.fallbackChains": { [original]: [fallback] },
				"retry.fallbackEffortSelections": { [original]: { [fallback]: { mode: "auto", allowed: ["high"] } } },
			});
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.state.handleEvent({ type: "select", item: `chain:${original}` });
			hub.handleInput("\n");
			const strip = hub.state.strip;
			if (strip?.kind !== "name" || strip.purpose !== "pattern") throw new Error("Expected chain key editor");
			expect(strip.field.text).toBe(original);
			hub.handleInput("\x15"); // clear before typing the replacement
			for (const char of renamed) hub.handleInput(char);
			hub.handleInput("\n");
			expect(cfgRetryFallbackChains.get(settings)).toEqual({ [renamed]: [fallback] });
			expect(cfgFallbackEffortSelections.get(settings)).toEqual({
				[renamed]: { [fallback]: { mode: "auto", allowed: [Effort.High] } },
			});
			hub.handleInput("f"); // renamed header remains selected and can add entries
			expect(hub.state.strip?.kind).toBe("selectorChoice");
		});

		test("cancelled key edits and duplicate keys leave existing chains intact", () => {
			const settings = Settings.isolated({
				"retry.fallbackChains": { "re:model-a": ["test/model-a"], "test/*": ["test/model-b"] },
			});
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.state.handleEvent({ type: "select", item: "chain:re:model-a" });
			hub.handleInput("\n");
			hub.handleInput("\x15");
			for (const char of "test/*") hub.handleInput(char);
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Fallback chain already exists");
			hub.handleInput(ESC); // blur field
			hub.handleInput(ESC); // cancel editor
			expect(cfgRetryFallbackChains.get(settings)).toEqual({
				"re:model-a": ["test/model-a"],
				"test/*": ["test/model-b"],
			});
		});

		test("f on a role offers exact or pattern and saves fallback effort with its selector", () => {
			const a = makeModel("test", "model-a");
			const settings = Settings.isolated({});
			const { hub, onFallbackChainChange, onAssign } = createHub({ models: [a], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("f");
			expect(footerLine(hub.render(220))).toContain("pick model");
			expect(footerLine(hub.render(220))).toContain("pattern");
			hub.handleInput("\n"); // exact model picker
			hub.handleInput("\n"); // focus already on the model rows: model → effort choices
			hub.handleInput("\n"); // Inherit
			expect(onFallbackChainChange).toHaveBeenCalledWith("default", ["test/model-a"], {
				selector: "test/model-a",
				selection: { mode: "inherit" },
			});
			expect(onAssign).not.toHaveBeenCalled();
			expect(normalize(hub.render(220))).toContain("↳ test/model-a");
		});

		test("pattern entry creates a fallback with its own Auto set", () => {
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput(DOWN); // pattern…
			hub.handleInput("\n");
			for (const ch of "test/*") hub.handleInput(ch);
			hub.handleInput("\n"); // model pattern → effort options
			hub.handleInput(DOWN); // Off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n"); // allowed levels
			hub.handleInput(" "); // exclude minimal
			hub.handleInput("\n"); // save
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/*"]);
			expect(cfgFallbackEffortSelections.get(settings).default?.["test/*"]).toEqual({
				mode: "auto",
				allowed: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			});
		});

		test("re: entry stores a regex fallback verbatim instead of parsing it as a model", () => {
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput(DOWN); // pattern…
			hub.handleInput("\n");
			for (const ch of "re:^test/model-a$") hub.handleInput(ch);
			expect(footerLine(hub.render(220))).toContain("regex");
			hub.handleInput("\n"); // regex → effort options
			hub.handleInput(DOWN); // Off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n"); // allowed levels
			hub.handleInput(" "); // exclude minimal
			hub.handleInput("\n"); // save
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["re:^test/model-a$"]);
			expect(cfgFallbackEffortSelections.get(settings).default?.["re:^test/model-a$"]).toEqual({
				mode: "auto",
				allowed: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			});
			expect(normalize(hub.render(220))).toContain("↳ re:^test/model-a$");
		});

		test("a malformed re: fallback keeps the strip open until the expression compiles", () => {
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("f");
			hub.handleInput(DOWN); // pattern…
			hub.handleInput("\n");
			for (const ch of "re:^test/(model") hub.handleInput(ch);
			hub.handleInput("\n"); // rejected: unterminated group
			expect(cfgRetryFallbackChains.get(settings).default).toBeUndefined();
			expect(normalize(hub.render(220))).toContain("Invalid regular expression");
			hub.handleInput(")"); // same strip, now a valid expression
			hub.handleInput("\n"); // regex → effort options
			hub.handleInput("\n"); // inherit
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["re:^test/(model)"]);
		});

		test("pattern strips keep printable remaps literal through physical Escape, refocus and confirmation", () => {
			const previous = getKeybindings();
			setKeybindings(
				KeybindingsManager.inMemory({
					"tui.select.cancel": "j",
					"tui.input.submit": "s",
					"tui.editor.deleteCharBackward": "k",
				}),
			);
			try {
				const { hub, onFallbackChainChange, onCancel } = createHub({
					models: [makeModel("test", "jsk-model")],
					scoped: true,
				});
				enterRolesView(hub);
				for (const key of ["f", DOWN, "\n"]) hub.handleInput(key);
				for (const char of "test/j") hub.handleInput(char);
				hub.handleInput("\x1b[115u");
				for (const char of "k*") hub.handleInput(char);
				const typed = hub.state.strip;
				if (typed?.kind !== "name" || typed.purpose !== "pattern") throw new Error("Expected a focused selector-pattern strip");
				expect(typed.field.text).toBe("test/jsk*");
				expect(typed.focused !== false).toBe(true);
				expect(onFallbackChainChange).not.toHaveBeenCalled();
				hub.handleInput(ESC);
				const defocused = hub.state.strip;
				if (defocused?.kind !== "name" || defocused.purpose !== "pattern") throw new Error("Expected Escape to retain the pattern strip");
				expect(defocused.field.text).toBe("test/jsk*");
				expect(defocused.focused !== false).toBe(false);
				hub.handleInput("/");
				hub.handleInput("\r"); // physical Enter opens effort despite the printable submit remap
				expect(onFallbackChainChange).not.toHaveBeenCalled();
				hub.handleInput("\n"); // Inherit confirms the staged fallback
				expect(onFallbackChainChange).toHaveBeenCalledTimes(1);
				expect(onFallbackChainChange).toHaveBeenCalledWith("default", ["test/jsk*"], {
					selector: "test/jsk*",
					selection: { mode: "inherit" },
				});

				for (const key of ["f", DOWN, "\n"]) hub.handleInput(key);
				for (const char of "test/jsk*") hub.handleInput(char);
				hub.handleInput(ESC);
				hub.handleInput(ESC);
				expect(hub.state.strip?.kind).toBe("selectorChoice");
				expect(onFallbackChainChange).toHaveBeenCalledTimes(1);
				expect(onCancel).not.toHaveBeenCalled();
			} finally {
				setKeybindings(previous);
			}
		});

		test("role fallback candidates honor the role's accepted model kinds", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			enterRolesView(hub);
			hub.handleInput("f"); // add a fallback for the first role (default): model or pattern
			hub.handleInput("\n"); // pick model
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("Adding fallback for");
			expect(rendered).toContain("chat-model");
			expect(rendered).not.toContain("image-model");
		});

		test("model-keyed fallback candidates are not filtered by a role", () => {
			const chat = makeModel("test", "chat-model");
			const image = makeModel("test", "image-model", 128_000, undefined, "image");
			const { hub } = createHub({ models: [chat, image], scoped: true });

			hub.handleInput("/");
			for (const ch of "chat-model") hub.handleInput(ch);
			hub.handleInput("\n"); // confirm the search
			hub.handleInput("\n"); // open the strip for chat-model
			hub.handleInput("G"); // retry-fallback
			hub.handleInput(UP); // fallbacks:test/*
			hub.handleInput("\n");
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("Adding fallback for test/*");
			expect(rendered).toContain("image-model");
		});

		test("x removes a chain entry and Enter on an entry replaces it", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: ["test/model-a", "test/model-b"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its first chain entry (model-a)
			hub.handleInput("\n"); // exact/pattern choice
			hub.handleInput("\n"); // exact picker
			hub.handleInput("/");
			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n"); // model → effort choices
			hub.handleInput("\n"); // model → effort choices
			hub.handleInput("\n"); // Inherit
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b"], {
				selector: "test/model-b",
				selection: { mode: "inherit" },
			});

			hub.handleInput("x"); // cursor landed on the replaced entry — remove it
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", []);
			expect(normalize(hub.render(220))).not.toContain("↳");
		});

		test("] moves a chain entry later and the cursor follows it", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: ["test/model-a", "test/model-b"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // first chain entry (model-a)
			hub.handleInput("]");
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b", "test/model-a"]);

			// Cursor followed the moved entry: x removes model-a, not model-b.
			hub.handleInput("x");
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", ["test/model-b"]);
		});

		test("y on a configured primary appends its model to another role without changing other chains", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = Settings.isolated({
				modelRoles: { default: "test/model-a" },
				"retry.fallbackChains": { smol: ["test/model-b"], slow: ["test/model-a"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("y"); // default primary model
			hub.handleInput(DOWN); // smol role
			hub.handleInput("p");

			expect(onFallbackChainChange).toHaveBeenCalledWith("smol", ["test/model-b", "test/model-a"]);
			expect(cfgRetryFallbackChains.get(settings).slow).toEqual(["test/model-a"]);
		});

		test("y on a routed role primary keeps its upstream when pasted into another chain", () => {
			const model = getBundledModel("openrouter", "z-ai/glm-4.7");
			if (!model) throw new Error("Expected bundled OpenRouter model z-ai/glm-4.7");
			const settings = Settings.isolated({
				modelRoles: { default: "openrouter/z-ai/glm-4.7@fireworks" },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [model], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("y");
			hub.handleInput(DOWN); // smol role
			hub.handleInput("p");

			expect(onFallbackChainChange).toHaveBeenCalledWith("smol", ["openrouter/z-ai/glm-4.7@fireworks"]);
		});

		test("y on a fallback preserves its configured effort and appends only once", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: ["test/model-a:low"], smol: ["test/model-b"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default fallback
			hub.handleInput("y");
			hub.handleInput(DOWN); // smol role
			hub.handleInput("p");
			hub.handleInput("p");

			expect(onFallbackChainChange).toHaveBeenCalledTimes(1);
			expect(onFallbackChainChange).toHaveBeenCalledWith("smol", ["test/model-b", "test/model-a:low"]);
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/model-a:low"]);
		});

		test("Shift+Y from a later fallback appends missing entries in source order to the target chain", () => {
			const models = ["model-a", "model-b", "model-c"].map(id => makeModel("test", id));
			const source = ["test/model-a:low", "test/model-b", "test/model-c"];
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: source, smol: ["test/model-b"], slow: ["test/model-c"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models, scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // first default fallback
			hub.handleInput(DOWN); // middle default fallback
			hub.handleInput("Y");
			hub.handleInput(DOWN); // last default fallback
			hub.handleInput(DOWN); // smol role
			hub.handleInput("p");

			expect(onFallbackChainChange).toHaveBeenCalledWith("smol", [
				"test/model-b",
				"test/model-a:low",
				"test/model-c",
			]);
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(source);
			expect(cfgRetryFallbackChains.get(settings).slow).toEqual(["test/model-c"]);
		});

		test("p on a model-keyed chain header appends a yanked fallback without replacing the source", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: ["test/model-a"], "test/*": ["test/model-b"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput(DOWN); // default fallback
			hub.handleInput("y");
			hub.handleInput(UP); // default role
			hub.handleInput("G"); // + New fallback…
			hub.handleInput(UP); // test/* fallback
			hub.handleInput(UP); // test/* chain header
			hub.handleInput("p");

			expect(onFallbackChainChange).toHaveBeenCalledWith("test/*", ["test/model-b", "test/model-a"]);
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/model-a"]);
		});

		test("y snapshots a routed primary's fixed effort and saves it with the target chain", () => {
			const model = getBundledModel("openrouter", "z-ai/glm-4.7");
			if (!model) throw new Error("Expected bundled OpenRouter model z-ai/glm-4.7");
			const selector = "openrouter/z-ai/glm-4.7@fireworks";
			const settings = Settings.isolated({});
			settings.setRoleModelAndEffort("default", selector, { mode: "fixed", level: ThinkingLevel.High }, "global");
			const { hub, onFallbackChainChange } = createHub({ models: [model], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("y");
			settings.setRoleEffortSelection("default", { mode: "fixed", level: ThinkingLevel.Low });
			hub.handleInput(DOWN); // smol role
			hub.handleInput("p");
			expect(onFallbackChainChange).toHaveBeenCalledWith("smol", [selector], undefined, {
				[selector]: { mode: "fixed", level: ThinkingLevel.High },
			});
			expect(cfgFallbackEffortSelections.get(settings).smol?.[selector]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.High,
			});
		});

		test("y copies a routed primary's Auto allowlist without aliasing its mutable source", () => {
			const model = getBundledModel("openrouter", "z-ai/glm-4.7");
			if (!model) throw new Error("Expected bundled OpenRouter model z-ai/glm-4.7");
			const selector = "openrouter/z-ai/glm-4.7@fireworks";
			const allowed = [Effort.Low, Effort.High];
			const settings = Settings.isolated({});
			settings.setRoleModelAndEffort(
				"default",
				selector,
				{
					mode: "auto",
					selector: "openrouter/z-ai/glm-4.7",
					allowed,
				},
				"global",
			);
			const { hub } = createHub({ models: [model], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("y");
			allowed.push(Effort.Max);
			hub.handleInput(DOWN);
			hub.handleInput("p");
			expect(cfgFallbackEffortSelections.get(settings).smol?.[selector]).toEqual({
				mode: "auto",
				selector: "openrouter/z-ai/glm-4.7",
				allowed: [Effort.Low, Effort.High],
			});
		});

		test("y copies effective overlay role effort even without a persisted role source", () => {
			const model = makeModel("test", "model-a");
			const settings = Settings.isolated({
				modelRoles: { default: "test/model-a" },
				roleEffortSelections: { default: { mode: "fixed", level: ThinkingLevel.Off } },
			});
			const { hub } = createHub({ models: [model], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("y");
			hub.handleInput(DOWN);
			hub.handleInput("p");
			expect(cfgFallbackEffortSelections.get(settings).smol?.["test/model-a"]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.Off,
			});
		});

		test("y converts a legacy primary thinking suffix to fallback effort metadata", () => {
			const model = getBundledModel("openrouter", "z-ai/glm-4.7");
			if (!model) throw new Error("Expected bundled OpenRouter model z-ai/glm-4.7");
			const selector = "openrouter/z-ai/glm-4.7@fireworks";
			const settings = Settings.isolated({ modelRoles: { default: `${selector}:high` } });
			const { hub } = createHub({ models: [model], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput("y");
			hub.handleInput(DOWN);
			hub.handleInput("p");
			expect(cfgRetryFallbackChains.get(settings).smol).toEqual([selector]);
			expect(cfgFallbackEffortSelections.get(settings).smol?.[selector]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.High,
			});
		});

		test("Y copies sparse Auto and fixed metadata in order without replacing duplicate target effort", () => {
			const a = "test/model-a";
			const b = "test/model-b";
			const c = "test/model-c@route";
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: [a, b, c], smol: [b] },
				"retry.fallbackEffortSelections": {
					default: {
						[a]: { mode: "auto", allowed: [Effort.Low, Effort.High] },
						[b]: { mode: "fixed", level: ThinkingLevel.Low },
						[c]: { mode: "fixed", level: ThinkingLevel.High },
					},
					smol: { [b]: { mode: "fixed", level: ThinkingLevel.Off } },
				},
			});
			const models = ["model-a", "model-b", "model-c"].map(id => makeModel("test", id));
			const { hub, onFallbackChainChange } = createHub({ models, scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput(DOWN); // first default fallback
			hub.handleInput("Y");
			const sourceSelections = cfgFallbackEffortSelections.get(settings);
			(sourceSelections.default[a] as { allowed: Effort[] }).allowed.push(Effort.Max);
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput(DOWN); // smol role
			hub.handleInput("p");
			hub.handleInput("p"); // deduped: no second persistence
			expect(onFallbackChainChange).toHaveBeenCalledTimes(1);
			expect(cfgRetryFallbackChains.get(settings).smol).toEqual([b, a, c]);
			expect(cfgFallbackEffortSelections.get(settings).smol).toEqual({
				[b]: { mode: "fixed", level: ThinkingLevel.Off },
				[a]: { mode: "auto", allowed: [Effort.Low, Effort.High] },
				[c]: { mode: "fixed", level: ThinkingLevel.High },
			});
			expect(cfgFallbackEffortSelections.get(settings).default[b]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.Low,
			});
		});

		test("y on one fallback copies Auto metadata into a model-keyed chain without changing source", () => {
			const selector = "test/model-a@upstream";
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: [selector], "test/*": ["test/model-b"] },
				"retry.fallbackEffortSelections": {
					default: { [selector]: { mode: "auto", allowed: [Effort.Medium, Effort.Max] } },
				},
			});
			const { hub } = createHub({
				models: [makeModel("test", "model-a"), makeModel("test", "model-b")],
				scoped: true,
				settings,
			});
			enterRolesView(hub);
			hub.handleInput(DOWN);
			hub.handleInput("y");
			hub.handleInput(UP); // default role
			hub.handleInput("G"); // + New fallback…
			hub.handleInput(UP); // test/* fallback
			hub.handleInput(UP); // test/* header
			hub.handleInput("p");
			expect(cfgRetryFallbackChains.get(settings)["test/*"]).toEqual(["test/model-b", selector]);
			expect(cfgFallbackEffortSelections.get(settings)["test/*"]?.[selector]).toEqual({
				mode: "auto",
				allowed: [Effort.Medium, Effort.Max],
			});
			expect(cfgFallbackEffortSelections.get(settings).default?.[selector]).toEqual({
				mode: "auto",
				allowed: [Effort.Medium, Effort.Max],
			});
		});

		test("windows the roles list so model-keyed chains past the panel height stay reachable", () => {
			const settings = Settings.isolated({
				// Model-keyed chains sort alphabetically; the unique tail key lands last.
				"retry.fallbackChains": {
					"aa-provider/head-chain": ["x/y"],
					"mm-provider/mid-chain": ["x/y"],
					"zz-provider/tail-chain-marker": ["x/y"],
				},
			});
			// A short terminal makes the built-in roles alone fill the panel, so the
			// model-keyed chains that follow the separator land below the fold. The
			// chain keys are not available models, so no role auto-assignment leaks
			// their names into the visible role rows.
			const { hub } = createHub({ models: [makeModel("test", "solo")], settings, terminalRows: 16 });

			enterRolesView(hub);
			const top = normalize(hub.render(120));
			// The alphabetically last model-keyed chain is clipped, but the panel
			// now advertises the hidden rows instead of dropping them silently.
			expect(top).not.toContain("tail-chain-marker");
			expect(top).toContain("more");

			// Jump to the trailing row without wrapping; reveal the clipped chain.
			hub.handleInput("G");
			const bottom = normalize(hub.render(120));
			expect(bottom).toContain("tail-chain-marker");
		});

		test("clicking a roles row hits the row under the pointer", () => {
			const a = makeModel("test", "model-a");
			const { hub } = createHub({ models: [a], scoped: true });

			hub.handleInput(UP); // All models → Roles
			// Derive the pointer row from the frame itself: the fullscreen
			// overlay paints from screen row 0, so frame index == screen row.
			const frame = hub.render(220).map(line => stripVTControlCharacters(line));
			const screenRow = frame.findIndex(line => line.includes("DEFAULT"));
			expect(screenRow).toBeGreaterThan(0);
			const sgr = `\x1b[<0;61;${screenRow + 1}M`; // SGR reports are 1-based
			hub.handleInput(sgr); // select (dive into rows)
			hub.handleInput(sgr); // click-again activates
			expect(footerLine(hub.render(220))).toContain("pick model");
		});

		test("fallbacks chip keys a new chain by the selected model", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true });

			hub.handleInput("/");
			for (const ch of "model-a") hub.handleInput(ch);
			hub.handleInput("\n"); // open the strip for model-a
			hub.handleInput("\n");
			hub.handleInput("G"); // retry-fallback
			hub.handleInput(UP); // fallbacks:test/*
			hub.handleInput(UP); // fallbacks:model-a
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Adding fallback for test/model-a");

			hub.handleInput("/");
			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n"); // confirm fallback effort
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/model-a", ["test/model-b"], {
				selector: "test/model-b",
				selection: { mode: "inherit" },
			});
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("test/model-a");
			expect(rendered).toContain("↳ test/model-b");
		});

		test("provider chip keys the chain by provider/*", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true });

			hub.handleInput("/");
			for (const ch of "model-a") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("G"); // retry-fallback
			hub.handleInput(UP); // fallbacks:test/*
			hub.handleInput("\n");
			expect(normalize(hub.render(220))).toContain("Adding fallback for test/*");

			hub.handleInput("/");
			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n"); // confirm fallback effort
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/*", ["test/model-b"], {
				selector: "test/model-b",
				selection: { mode: "inherit" },
			});
		});

		test("+ New fallback… picks the protected model, then keys the chain via the strip", () => {
			const a = makeModel("test", "model-a");
			const b = makeModel("test", "model-b");
			const { hub, onFallbackChainChange } = createHub({ models: [a, b], scoped: true });

			enterRolesView(hub);
			hub.handleInput("G"); // trailing "+ New fallback…"
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toContain("pattern");
			hub.handleInput("\n"); // pick model remains the first choice
			expect(normalize(hub.render(220))).toContain("New fallback chain");

			hub.handleInput("/");
			for (const ch of "model-a") hub.handleInput(ch);
			hub.handleInput("\n"); // pick the protected model
			hub.handleInput("\n");
			const strip = footerLine(hub.render(220));
			expect(strip).toContain("for test/model-a");
			expect(strip).toContain("for test/*");

			hub.handleInput("\n"); // key by the exact model
			expect(normalize(hub.render(220))).toContain("Adding fallback for test/model-a");
			hub.handleInput("/");
			for (const ch of "model-b") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n"); // confirm fallback effort
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/model-a", ["test/model-b"], {
				selector: "test/model-b",
				selection: { mode: "inherit" },
			});
		});

		test("model-keyed chains render below the separator and x clears the whole chain", () => {
			const a = makeModel("test", "model-a");
			const settings = Settings.isolated({
				"retry.fallbackChains": { "test/*": ["test/model-a"] },
			});
			const { hub, onFallbackChainChange } = createHub({ models: [a], scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("G"); // Bring model-keyed chains into view regardless of the built-in role count.
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("test/*");
			expect(rendered).toContain("↳ test/model-a");
			expect(rendered).toContain("+ New fallback…");
			expect(rendered).toMatch(/─{10,}/); // the roles/fallbacks divider

			hub.handleInput("G"); // + New fallback…
			hub.handleInput(UP); // ↳ test/model-a
			hub.handleInput(UP); // test/* header (separator is skipped)
			hub.handleInput("x");
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("test/*", []);
			expect(normalize(hub.render(220))).not.toContain("↳ test/model-a");
		});

		test("exact fallback choices store fixed effort separately from the model selector", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const selector = `${model.provider}/${model.id}`;
			const settings = Settings.isolated({ "retry.fallbackChains": { default: [selector] } });
			const { hub, onFallbackChainChange } = createHub({ models: [model], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput(DOWN);
			hub.handleInput("t");
			hub.handleInput(DOWN); // Inherit → Off
			hub.handleInput("\n");
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", [selector], {
				selector,
				selection: { mode: "fixed", level: ThinkingLevel.Off },
			});
			expect(cfgFallbackEffortSelections.get(settings).default?.[selector]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.Off,
			});
		});

		test("wildcard fallback edits Auto candidates rather than ignoring effort", () => {
			const settings = Settings.isolated({ "retry.fallbackChains": { default: ["test/*"] } });
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput(DOWN);
			hub.handleInput("t");
			expect(footerLine(hub.render(220))).toContain("auto");
			hub.handleInput(DOWN); // Off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n");
			hub.handleInput(" "); // disable minimal
			hub.handleInput("\n");
			expect(cfgFallbackEffortSelections.get(settings).default?.["test/*"]).toEqual({
				mode: "auto",
				allowed: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			});
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/*"]);
		});

		test("a regex-keyed chain lists its expression and edits the regex entry's effort", () => {
			const settings = Settings.isolated({
				"retry.fallbackChains": { "re:^test/model-a$": ["re:^test/model-b$"] },
			});
			const models = [makeModel("test", "model-a"), makeModel("test", "model-b")];
			const { hub } = createHub({ models, scoped: true, settings });

			enterRolesView(hub);
			hub.handleInput("G"); // Bring model-keyed chains into view regardless of the built-in role count.
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("re:^test/model-a$");
			expect(rendered).toContain("↳ re:^test/model-b$");

			hub.handleInput("G"); // + New fallback…
			hub.handleInput(UP); // ↳ re:^test/model-b$
			hub.handleInput("t");
			hub.handleInput(DOWN); // Off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n");
			hub.handleInput(" "); // disable minimal
			hub.handleInput("\n");
			expect(cfgFallbackEffortSelections.get(settings)["re:^test/model-a$"]?.["re:^test/model-b$"]).toEqual({
				mode: "auto",
				allowed: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			});
			expect(cfgRetryFallbackChains.get(settings)["re:^test/model-a$"]).toEqual(["re:^test/model-b$"]);
		});

		test("editing a legacy suffixed pattern retains its authored effort", () => {
			const settings = Settings.isolated({ "retry.fallbackChains": { default: ["test/*:high"] } });
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput(DOWN);
			hub.handleInput("t");
			hub.handleInput("\n"); // confirm the preselected effort without changing it
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/*"]);
			expect(cfgFallbackEffortSelections.get(settings).default?.["test/*"]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.High,
			});
		});

		test("a rejected fallback save retains its draft for retry without changing the chain", () => {
			const settings = Settings.isolated({ "retry.fallbackChains": { default: ["test/*"] } });
			let reject = true;
			const { hub } = createHub({
				models: [makeModel("test", "model-a")],
				scoped: true,
				settings,
				callbacks: {
					onFallbackChainChange: (role, _chain, effort) => {
						if (reject) {
							reject = false;
							return false;
						}
						if (effort)
							cfgFallbackEffortSelections.override(settings, {
								[role]: { [effort.selector]: effort.selection },
							});
						return true;
					},
				},
			});
			enterRolesView(hub);
			hub.handleInput(DOWN);
			hub.handleInput("t");
			hub.handleInput(DOWN); // choose Off
			hub.handleInput("\n"); // rejected
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/*"]);
			expect(cfgFallbackEffortSelections.get(settings).default).toBeUndefined();
			hub.handleInput("\n"); // retry same staged choice
			expect(cfgFallbackEffortSelections.get(settings).default?.["test/*"]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.Off,
			});
		});

		test("literal @ model IDs and routed selectors retain their identity when editing effort", () => {
			const literal = makeModel("test", "model@default");
			const routed = makeModel("openrouter", "z-ai/glm-4.7");
			const route = `${routed.provider}/${routed.id}@fireworks`;
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: [`${literal.provider}/${literal.id}`, route] },
			});
			const { hub } = createHub({ models: [literal, routed], scoped: true, settings });
			enterRolesView(hub);
			hub.handleInput(DOWN);
			hub.handleInput("t");
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			hub.handleInput(DOWN);
			hub.handleInput("t");
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			expect(cfgRetryFallbackChains.get(settings).default).toEqual(["test/model@default", route]);
			expect(cfgFallbackEffortSelections.get(settings).default?.["test/model@default"]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.Off,
			});
			expect(cfgFallbackEffortSelections.get(settings).default?.[route]).toEqual({
				mode: "fixed",
				level: ThinkingLevel.Off,
			});
		});

		test("t on a locked fallback entry resolves the ladder from the catalog", () => {
			const available = makeModel("test", "model-a");
			const locked = makeModel("locked", "model-x");
			const selector = `${locked.provider}/${locked.id}`;
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: [selector] },
			});
			const { hub, onFallbackChainChange } = createHub({
				models: [available],
				scoped: true,
				settings,
				registry: {
					getAvailable: () => [available],
					getAll: () => [available, locked],
				},
			});

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(footerLine(hub.render(220))).toContain("t thinking");

			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", [selector], {
				selector, selection: { mode: "fixed", level: ThinkingLevel.Off },
			});
		});

		test("t on a case-variant entry resolves through the registry and saves canonically", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled model openai/gpt-5.5");
			const selector = `${model.provider}/${model.id}`;
			const settings = Settings.isolated({
				"retry.fallbackChains": { default: ["OpenAI/GPT-5.5"] },
			});
			const { hub, onFallbackChainChange } = createHub({
				models: [model],
				scoped: true,
				settings,
			});

			enterRolesView(hub);
			hub.handleInput(DOWN); // default → its fallback entry
			expect(normalize(hub.render(220))).toContain("↳ OpenAI/GPT-5.5");
			expect(footerLine(hub.render(220))).toContain("t thinking");

			hub.handleInput("t");
			hub.handleInput("\x1b[C"); // inherit → off
			hub.handleInput("\n");
			expect(onFallbackChainChange).toHaveBeenLastCalledWith("default", [selector], {
				selector, selection: { mode: "fixed", level: ThinkingLevel.Off },
			});
		});
	});

	describe("mouse wheel", () => {
		// SGR wheel reports: button 64 = up, 65 = down. Column 100 lands in the
		// body pane, column 3 in the sidebar; row 10 is inside the content rows.
		const WHEEL_UP_BODY = "\x1b[<64;100;10M";
		const WHEEL_DOWN_BODY = "\x1b[<65;100;10M";
		const WHEEL_UP_SIDEBAR = "\x1b[<64;3;10M";
		const WHEEL_DOWN_SIDEBAR = "\x1b[<65;3;10M";

		test("wheel pans the model list without moving the selection and clamps at the ends", () => {
			const models = Array.from({ length: 40 }, (_, i) => makeModel("test", `model-${String(i).padStart(2, "0")}`));
			const { hub } = createHub({ models, scoped: true });

			hub.handleInput("\n"); // Sidebar → model list.
			const before = normalize(hub.render(220)); // establishes mouse geometry
			// Enter opens the role strip for the selected model — its footer
			// (`<model-id> → …`) identifies the selection.
			hub.handleInput("\n");
			const initialStrip = footerLine(hub.render(220));
			expect(initialStrip).toContain("→");
			hub.handleInput(ESC); // close the strip

			// Panning reveals rows that were below the fold...
			for (let i = 0; i < 8; i++) hub.handleInput(WHEEL_DOWN_BODY);
			const panned = normalize(hub.render(220));
			const modelIdsIn = (frame: string) => new Set(Array.from(frame.matchAll(/model-\d\d/g), match => match[0]));
			const beforeIds = modelIdsIn(before);
			const revealed = [...modelIdsIn(panned)].filter(id => !beforeIds.has(id));
			expect(revealed.length).toBeGreaterThan(0);

			// ...but never moves the selection: Enter still opens the same model's strip.
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toBe(initialStrip);
			hub.handleInput(ESC);

			// The window clamps at the bottom instead of wrapping back to the top...
			for (let i = 0; i < 500; i++) hub.handleInput(WHEEL_DOWN_BODY);
			const saturated = normalize(hub.render(220));
			hub.handleInput(WHEEL_DOWN_BODY);
			expect(normalize(hub.render(220))).toBe(saturated);

			// ...and scrolling back up restores the original window exactly.
			for (let i = 0; i < 500; i++) hub.handleInput(WHEEL_UP_BODY);
			expect(normalize(hub.render(220))).toBe(before);
		});

		test("wheel over the sidebar never changes the active scope or schedules refreshes", () => {
			vi.useFakeTimers();
			try {
				const refreshProvider = vi.fn(async () => {});
				const { hub } = createHub({
					models: [makeModel("prov-a", "model-a"), makeModel("prov-b", "model-b")],
					registry: { refreshProvider, getDiscoverableProviders: () => ["prov-a", "prov-b"] },
				});

				expect(normalize(hub.render(220))).toContain("All available models");

				// Two hops under the old wheel-selects behavior would land on a
				// provider scope; the viewport pan must leave the scope alone.
				for (let i = 0; i < 2; i++) hub.handleInput(WHEEL_DOWN_SIDEBAR);
				expect(normalize(hub.render(220))).toContain("All available models");
				for (let i = 0; i < 2; i++) hub.handleInput(WHEEL_UP_SIDEBAR);
				expect(normalize(hub.render(220))).toContain("All available models");

				// No scope change means no provider auto-refresh either.
				vi.advanceTimersByTime(1);
				expect(refreshProvider).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		test("wheel in the roles view clamps at the top instead of wrapping to the bottom rows", () => {
			const { hub } = createHub({ models: [makeModel("test", "model-a")], scoped: true });

			hub.handleInput(UP); // All models → Roles
			hub.render(220); // establish mouse geometry
			for (let i = 0; i < 4; i++) hub.handleInput(WHEEL_UP_BODY); // cursor stays on the first role
			hub.handleInput("\n"); // dive into the rows
			hub.handleInput("\n"); // activate the cursor row
			expect(footerLine(hub.render(220))).toContain("pick model");
		});
	});

	describe("provider scopes and search", () => {
		test.each(["/<live>|<voice>", "re:<live>|<voice>"])(
			"models accepts Vim regex %s without activating while editing",
			query => {
				const { hub, onAssign } = createHub({
					models: [
						makeModel("test", "live"),
						makeModel("test", "voice"),
						makeModel("test", "lively"),
						makeModel("test", "voicemail"),
					],
					scoped: true,
				});
				hub.handleInput("/");
				for (const ch of query) hub.handleInput(ch);
				const rendered = normalize(hub.render(220));
				expect(rendered).toContain("test/live");
				expect(rendered).toContain("test/voice");
				expect(rendered).not.toContain("lively");
				expect(rendered).not.toContain("voicemail");
				for (const key of [DOWN, UP, "\x1b[5~", "\x1b[6~", "\t"]) hub.handleInput(key);
				expect(hub.state.filterFocused).toBe(true);
				expect(hub.state.strip).toBeNull();
				hub.handleInput("\n");
				expect(hub.state.filterFocused).toBe(false);
				expect(hub.state.strip).toBeNull();
				expect(normalize(hub.render(220))).not.toContain("lively");
				expect(normalize(hub.render(220))).not.toContain("voicemail");
				expect(onAssign).not.toHaveBeenCalled();
				hub.handleInput("\n");
				expect(footerLine(hub.render(220))).toContain("live →");
			},
		);

		test.each(["/(", "re:("])("models reports invalid regex %s instead of showing stale selectable rows", query => {
			const { hub, onAssign } = createHub({ models: [makeModel("test", "live")], scoped: true });
			hub.handleInput("/");
			for (const ch of query) hub.handleInput(ch);
			hub.handleInput("\n");
			const rendered = normalize(hub.render(220));
			expect(rendered).toMatch(/invalid.*(?:regex|pattern)|(?:regex|pattern).*error/i);
			expect(rendered).not.toContain("No matching models");
			expect(rendered).not.toContain("test/live");
			hub.handleInput("\n");
			expect(onAssign).not.toHaveBeenCalled();
			expect(hub.state.strip).toBeNull();
			expect(hub.state.filterFocused).toBe(true);
		});

		test("search inside a provider scope keeps that provider's model (#4522)", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customGlm = makeModel("custom-provider", "glm-5.2");
			const { hub } = createHub({ models: [openrouterGlm, customGlm] });

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			expect(normalize(hub.render(220))).toContain("openrouter ·");

			hub.handleInput("/");
			for (const ch of "glm-5.2") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput("\n");

			// The role strip opened for the provider-scoped match, not the
			// identically named custom-provider model.
			expect(footerLine(hub.render(220))).toContain("z-ai/glm-5.2 →");
		});

		test("search on All models spans every provider", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customGlm = makeModel("custom-provider", "glm-5.2");
			const { hub } = createHub({ models: [openrouterGlm, customGlm] });

			hub.handleInput("/");
			for (const ch of "glm") hub.handleInput(ch);
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("openrouter/z-ai/glm-5.2");
			expect(rendered).toContain("custom-provider/glm-5.2");
		});

		test("keeps the provider scope and its recovery hint visible at 80 columns", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customGlm = makeModel("custom-provider", "glm-5.2");
			const { hub } = createHub({ models: [openrouterGlm, customGlm] });

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN);
			hub.handleInput(DOWN); // openrouter scope
			hub.handleInput("/");
			for (const ch of "does-not-exist") hub.handleInput(ch);
			hub.handleInput("\n");

			const rows = hub.render(80);
			expect(rows.every(line => Bun.stringWidth(line) <= 80)).toBe(true);
			const rendered = normalize(rows.map(line => stripVTControlCharacters(line).split("│")[2] ?? ""));
			expect(rendered).toContain("No matching models in openrouter");
			expect(rendered).toContain("switch to All models");
		});

		test("scope hop skips providers without matches while searching", () => {
			const openrouterGlm = makeModel("openrouter", "z-ai/glm-5.2");
			const customOther = makeModel("custom-provider", "different-model");
			const { hub } = createHub({ models: [openrouterGlm, customOther] });

			hub.handleInput("/");
			for (const ch of "z-ai") hub.handleInput(ch);
			hub.handleInput("\n");
			hub.handleInput(LEFT); // switch focus to sidebar
			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN); // skips custom-provider (0 matches), lands on openrouter
			expect(normalize(hub.render(220))).toContain("openrouter ·");
		});
		test("providers with matches float to the top of the sidebar while searching", () => {
			const noMatch = makeModel("aaa-provider", "different-model");
			const withMatch = makeModel("zzz-provider", "target-model");
			const { hub } = createHub({ models: [noMatch, withMatch] });

			// Sidebar cell = the first `│`-delimited column of each split row;
			// body rows may also mention provider names, so scope the check.
			const sidebarIndexOf = (provider: string): number =>
				hub
					.render(220)
					.map(line => stripVTControlCharacters(line).split("│")[1] ?? "")
					.findIndex(cell => cell.includes(provider));

			expect(sidebarIndexOf("aaa-provider")).toBeLessThan(sidebarIndexOf("zzz-provider"));

			hub.handleInput("/");
			for (const ch of "target") hub.handleInput(ch);
			expect(sidebarIndexOf("zzz-provider")).toBeLessThan(sidebarIndexOf("aaa-provider"));

			// Enter returns to normal mode without clearing the query.
			hub.handleInput("\n");
			expect(sidebarIndexOf("zzz-provider")).toBeLessThan(sidebarIndexOf("aaa-provider"));
		});

		test("Vim Escape leaves Insert, restores the query, then closes the hub", () => {
			const model = makeModel("test", "escape-model");
			const { hub, onCancel } = createHub({ models: [model] });

			hub.handleInput("/");
			for (const ch of "esc") hub.handleInput(ch);
			hub.handleInput("\x1b");
			expect(hub.state.filterFocused).toBe(true);
		expect(hub.state.browser.query).toBe("esc");
			hub.handleInput("\x1b");
			expect(onCancel).not.toHaveBeenCalled();
			expect(hub.state.filterFocused).toBe(false);
			expect(hub.state.browser.query).toBe("");
			hub.handleInput("\x1b");
			expect(onCancel).toHaveBeenCalledTimes(1);
		});

		test("left/right arrows switch between the sidebar and the model list", () => {
			const modelA = makeModel("prov-a", "model-a");
			const modelB = makeModel("prov-b", "model-b");
			const { hub } = createHub({ models: [modelA, modelB] });

			// Right enters list mode: Down now moves the model selection, the
			// scope stays on All models.
			hub.handleInput("\x1b[C");
			hub.handleInput(DOWN);
			expect(normalize(hub.render(220))).toContain("All available models");

			// Left returns to the sidebar: Down hops to the first provider.
			hub.handleInput(LEFT);
			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN);
			expect(normalize(hub.render(220))).toContain("prov-a ·");
		});
	});

	describe("provider refresh lifecycle", () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		async function flushRefresh(): Promise<void> {
			vi.advanceTimersByTime(1);
			// Flush refreshProvider, the host callback, reconciliation and its finally.
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
			await Promise.resolve();
		}

		test("adopts an independently landed catalog without requesting discovery", async () => {
			let models = [makeModel("prov-a", "cached-model")];
			let notify: (() => void) | undefined;
			const refresh = vi.fn(async () => {});
			const { hub } = createHub({
				models,
				registry: {
					refresh,
					getAll: () => models,
					getAvailable: () => models,
					subscribeCatalogChanges: listener => {
						notify = listener;
						return () => {
							notify = undefined;
						};
					},
				},
			});
			expect(normalize(hub.render(220))).toContain("cached-model");
			models = [...models, makeModel("prov-a", "new-model")];
			notify?.();
			await flushRefresh();
			expect(normalize(hub.render(220))).toContain("new-model");
			expect(refresh).not.toHaveBeenCalled();
			hub.dispose();
			expect(notify).toBeUndefined();
		});

		test("entry refreshes stale discoverable data, while Alt+R forces a credential refresh", async () => {
			const model = makeModel("prov-a", "model-a");
			const refresh = vi.fn(async () => {});
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(async () => {});
			let fetchedAt = Date.now() - 60_000;
			const refreshCatalogProvider = vi.fn(async (_providerId: string) => {
				fetchedAt = Date.now();
			});
			const settings = Settings.isolated({});
			cfgCatalogProviderStalenessMinutes.override(settings, 1);
			const { hub } = createHub({
				models: [model],
				settings,
				registry: {
					refresh,
					refreshProvider,
					refreshCatalogProvider,
					getDiscoverableProviders: () => ["prov-a"],
					getProviderDiscoveryState: () => ({ optional: false, status: "ok", fetchedAt }),
				},
			});

			await flushRefresh();
			expect(refresh).not.toHaveBeenCalled();
			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN); // highlight prov-a without fetching
			await flushRefresh();
			expect(refreshCatalogProvider).not.toHaveBeenCalled();
			hub.handleInput("\r"); // enter its catalog
			await flushRefresh();
			expect(refreshCatalogProvider).toHaveBeenCalledTimes(1);
			expect(refreshCatalogProvider).toHaveBeenCalledWith("prov-a");
			expect(refreshProvider).not.toHaveBeenCalled();

			hub.handleInput(LEFT);
			hub.handleInput("\x1b[C"); // re-enter while fresh
			await flushRefresh();
			expect(refreshCatalogProvider).toHaveBeenCalledTimes(1);

			fetchedAt = Date.now() - 60_000;
			hub.handleInput(LEFT);
			hub.handleInput("\r");
			await flushRefresh();
			expect(refreshCatalogProvider).toHaveBeenCalledTimes(2);

			hub.handleInput("\x1br");
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online", { refreshCommandCredentials: true });
		});

		test.each([["Alt+R", "\x1br"], ["F5", "\x1b[15~"]])("%s upgrades an explicit entry queued before the catalog fetch begins", async (_label, shortcut) => {
			const model = makeModel("prov-a", "model-a");
			const refreshProvider = vi.fn(async () => {});
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider, getDiscoverableProviders: () => ["prov-a"] },
			});

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN);
			hub.handleInput("\r");
			hub.handleInput(shortcut);
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider).toHaveBeenCalledWith("prov-a", "online", { refreshCommandCredentials: true });
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(1);
		});

		test.each([["Alt+R", "\x1br"], ["F5", "\x1b[15~"]])("%s while a catalog refresh is in flight queues a credential re-mint", async (_label, shortcut) => {
			const model = makeModel("prov-a", "model-a");
			const gate = Promise.withResolvers<void>();
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(() => gate.promise);
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider, getDiscoverableProviders: () => ["prov-a"] },
			});

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN);
			hub.handleInput("\r");
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider.mock.calls[0]?.[2]).toBeUndefined();

			hub.handleInput(shortcut);
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			gate.resolve();
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", { refreshCommandCredentials: true });
		});

		test.each([["Alt+R", "\x1br"], ["F5", "\x1b[15~"]])("%s still re-mints credentials after navigating away mid-fetch", async (_label, shortcut) => {
			const modelA = makeModel("prov-a", "model-a");
			const modelB = makeModel("prov-b", "model-b");
			const gate = Promise.withResolvers<void>();
			const refreshProvider = vi.fn<ModelRegistry["refreshProvider"]>(() => gate.promise);
			const { hub } = createHub({
				models: [modelA, modelB],
				registry: { refreshProvider, getDiscoverableProviders: () => ["prov-a"] },
			});

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN); // New models → prov-a
			hub.handleInput("\r");
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(1);
			expect(refreshProvider.mock.calls[0]?.[2]).toBeUndefined();

			hub.handleInput(shortcut); // queue credential refresh behind the in-flight catalog fetch
			hub.handleInput(LEFT);
			hub.handleInput(UP); // leaving the provider must not drop the explicit refresh
			expect(refreshProvider).toHaveBeenCalledTimes(1);

			gate.resolve();
			await flushRefresh();
			expect(refreshProvider).toHaveBeenCalledTimes(2);
			expect(refreshProvider).toHaveBeenLastCalledWith("prov-a", "online", { refreshCommandCredentials: true });
		});

		test("shows a refreshing status while the provider fetch is in flight", async () => {
			const model = makeModel("prov-b", "model-b");
			const gate = Promise.withResolvers<void>();
			const { hub } = createHub({
				models: [model],
				registry: { refreshProvider: () => gate.promise, getDiscoverableProviders: () => ["prov-b"] },
			});

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN);
			hub.handleInput("\r");
			await flushRefresh();
			expect(normalize(hub.render(220))).toContain("refreshing model list");

			gate.resolve();
			await flushRefresh();
			expect(normalize(hub.render(220))).not.toContain("refreshing model list");
		});

		test("refresh all updates the cached list in place without interrupting model navigation", async () => {
			const gate = Promise.withResolvers<void>();
			let models = [makeModel("prov-a", "model-a"), makeModel("prov-b", "model-b")];
			const { hub } = createHub({
				models: () => models,
				registry: {
					refresh: async () => {
						await gate.promise;
						models = [...models, makeModel("prov-b", "model-c")];
					},
				},
			});
			hub.handleInput("\x12");
			await flushRefresh();
			hub.handleInput("\r");
			hub.handleInput(DOWN);
			expect(hub.state.focus).toBe("list");
			expect(hub.state.browser.selected()?.selector).toBe("prov-b/model-b");
			gate.resolve();
			await flushRefresh();
			expect(hub.state.focus).toBe("list");
			expect(hub.state.browser.selected()?.selector).toBe("prov-b/model-b");
			hub.handleInput(DOWN);
			expect(hub.state.browser.selected()?.selector).toBe("prov-b/model-c");
		});

		test("refresh all can populate an initially locked-only catalog", async () => {
			const locked = makeModel("anthropic", "locked-model");
			let available: Model[] = [];
			const { hub } = createHub({
				models: () => [locked, ...available],
				registry: {
					getAvailable: () => available,
					refresh: async () => {
						available = [makeModel("local", "discovered-model")];
					},
				},
			});
			expect(hub.state.browser.selected()?.selector).toBeUndefined();
			hub.handleInput("\x12");
			await flushRefresh();
			hub.handleInput("\r");
			expect(hub.state.focus).toBe("list");
			expect(hub.state.browser.selected()?.selector).toBe("local/discovered-model");
		});
	});

	describe("locked providers", () => {
		test("speech-only providers offer sign-in alongside configured providers without unlocking models", () => {
			const local = makeModel("local", "parakeet", undefined, undefined, "stt");
			const speech = ["assemblyai", "elevenlabs", "soniox"];
			const { hub, onLoginRequest, onAssign } = createHub({
				models: [
					local,
					...speech.map(id => makeModel(id, "transcribe", undefined, undefined, "stt")),
					makeModel("openai", "whisper", undefined, undefined, "stt"),
					makeModel("openai", "chat"),
				],
				registry: { getAvailable: () => [local] },
				hub: { sessionOnly: true },
			});
			const native = picker(hub);
			const providers = native.scopes?.filter(scope => scope.id.startsWith("provider:")) ?? [];
			const group = providers.find(scope => scope.id === "provider:local")?.group;
			expect(providers.filter(scope => scope.group === group).map(scope => scope.id)).toEqual([
				"provider:assemblyai",
				"provider:elevenlabs",
				"provider:local",
				"provider:soniox",
			]);
			for (const id of speech) {
				const value = `provider:${id}`;
				expect(providers.find(scope => scope.id === value)?.disabled).toBeTruthy();
				const click = { type: "action" as const, key: "", act: "scope", value, mods: [] };
				hub.state.handleEvent(click);
				expect(onLoginRequest).not.toHaveBeenCalled();
				hub.state.handleEvent(click);
				expect(onLoginRequest).toHaveBeenCalledWith(id);
				onLoginRequest.mockClear();
			}
			expect(onAssign).not.toHaveBeenCalled();
		});

		test("catalog providers without credentials appear locked and forward to login", () => {
			const anthropicModel = makeModel("anthropic", "claude-locked-test");
			const { hub, onLoginRequest } = createHub({
				models: [anthropicModel],
				registry: { getAvailable: () => [] },
			});

			hub.handleInput(DOWN); // All models → Effort rules
			hub.handleInput(DOWN); // Effort rules → Context rules
			hub.handleInput(DOWN); // Context rules → Model overrides
			hub.handleInput(DOWN); // Model overrides → New models
			hub.handleInput(DOWN); // New models → locked anthropic (separator skipped)
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("anthropic has no credentials configured");
			expect(rendered).toContain("claude-locked-test");

			hub.handleInput("\n");
			expect(onLoginRequest).toHaveBeenCalledWith("anthropic");
		});
	});
	describe("context rule editor", () => {
		test.each(["test/*", "re:^test/"])("authors %s limits through the shared pattern editor", selector => {
			const settings = Settings.isolated();
			const { hub } = createHub({ models: [makeModel("test", "model")], scoped: true, settings });
			hub.handleInput(DOWN);
			expect(normalize(hub.render(100))).toContain("Not Auto-only");
			expect(normalize(hub.render(100))).toContain("Caller/manual efforts bypass rules");
			hub.handleInput(DOWN);
			const description = normalize(hub.render(100));
			expect(description).toContain("including subagents and explicit efforts");
			expect(description).toContain("N model limits > context rules");
			hub.handleInput("\n");
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			for (const key of selector) hub.handleInput(key);
			hub.handleInput("\n");
			for (const key of "50k") hub.handleInput(key);
			hub.handleInput("\n");
			expect(cfgContextRules.get(settings)).toEqual([{ selector, limit: 50_000 }]);
			hub.handleInput("\n");
			hub.handleInput("\x15");
			for (const key of "bad") hub.handleInput(key);
			hub.handleInput("\n");
			expect(cfgContextRules.get(settings)).toEqual([{ selector, limit: 50_000 }]);
			hub.handleInput("\x15");
			for (const key of "f40000") hub.handleInput(key);
			hub.handleInput("\n");
			expect(cfgContextRules.get(settings)).toEqual([{ selector, limit: "f40000" }]);
			hub.handleInput("x");
			expect(cfgContextRules.get(settings)).toEqual([]);
		});

		test("picks exact models and cancels a draft without persisting it", () => {
			const settings = Settings.isolated();
			const { hub } = createHub({ models: [makeModel("test", "model")], scoped: true, settings });
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			hub.handleInput("\n");
			hub.handleInput("\n");
			expect(footerLine(hub.render(220))).toContain("test/model limit");
			for (const key of "40k") hub.handleInput(key);
			hub.handleInput(ESC);
			hub.handleInput(ESC);
			expect(cfgContextRules.get(settings)).toEqual([]);
		});

		test("reorders patterns within their kind and retains exact precedence", () => {
			const settings = Settings.isolated({
				"context.rules": [
					{ selector: "test/*", limit: 50_000 },
					{ selector: "test/model", limit: 60_000 },
					{ selector: "*/model", limit: 70_000 },
				],
			});
			const { hub } = createHub({ models: [makeModel("test", "model")], scoped: true, settings });
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput("[");
			expect(cfgContextRules.get(settings).map(rule => rule.selector)).toEqual(["*/model", "test/model", "test/*"]);
			expect(normalize(hub.render(220))).toContain("exact test/model");
		});
	});

	describe("effort policy editors", () => {
		test.each([false, true])(
			"exact effort rules offer native off only when requiresEffort=%s permits it",
			requiresEffort => {
				const model: Model = {
					...makeModel("test", "native-reasoning"),
					reasoning: true,
					thinking: { mode: "effort", efforts: [Effort.Low, Effort.High], requiresEffort },
				};
				const settings = Settings.isolated({});
				cfgEffortRules.set(settings, [{ selector: "test/native-reasoning", allowed: [Effort.Low, Effort.High] }]);
				const { hub } = createHub({ models: [model], scoped: true, settings });
				hub.handleInput(DOWN);
				hub.handleInput("\n");
				hub.handleInput("\n");
				const footer = footerLine(hub.render(220));
				if (requiresEffort) {
					expect(footer).not.toContain(" off");
				} else {
					expect(footer).toContain(`${currentTheme().symbols.symbol("status.disabled")} off`);
					hub.handleInput(" ");
					hub.handleInput("\n");
					expect(cfgEffortRules.get(settings)[0]?.allowed).toEqual(["off", Effort.Low, Effort.High]);
					hub.handleInput("\n");
					expect(footerLine(hub.render(220))).toContain(`${currentTheme().symbols.symbol("status.enabled")} off`);
					hub.handleInput(" ");
					hub.handleInput("\n");
					expect(cfgEffortRules.get(settings)[0]?.allowed).toEqual([Effort.Low, Effort.High]);
				}
			},
		);

		test("Auto edits a sparse set, cancels atomically, and saves in the selected role scope", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const settings = Settings.isolated({ modelRoleStorage: "project" });
			const assigned = vi.fn();
			const { hub } = createHub({
				models: [model],
				scoped: true,
				settings,
				callbacks: {
					onAssign: (selectedModel, role, level, selector, scope, selection) => {
						assigned(selectedModel, role, level, selector, scope, selection);
						settings.setProjectModelRole(role, selector);
						return true;
					},
				},
			});
			hub.handleInput("\n"); // model list
			hub.handleInput("\n"); // role choices
			hub.handleInput(DOWN); // Explicitly choose project default.
			hub.handleInput("\n"); // project default role
			hub.handleInput(DOWN); // off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n"); // Auto set editor
			expect(footerLine(hub.render(220))).not.toContain("inherit");
			expect(footerLine(hub.render(220))).not.toContain("auto");
			hub.handleInput(" "); // create a hole
			hub.handleInput(ESC); // no partial assignment
			expect(assigned).not.toHaveBeenCalled();
			expect(settings.getProjectRoleEffortSelection("default")).toBeUndefined();
			hub.handleInput(ESC); // effort choices → role choices
			hub.handleInput(ESC); // role choices → model list

			hub.handleInput("\n"); // select model
			hub.handleInput(DOWN); // Explicitly choose project default again.
			hub.handleInput("\n"); // project role opens effort choices
			hub.handleInput(DOWN);
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			hub.handleInput(" ");
			hub.handleInput(DOWN);
			hub.handleInput(" ");
			hub.handleInput(DOWN);
			hub.handleInput(" ");
			hub.handleInput("\n"); // confirm sparse Auto selection
			const auto = settings.getProjectRoleEffortSelection("default");
			expect(auto).toEqual({
				mode: "auto",
				allowed: getSupportedEfforts(model).slice(2),
				selector: "openai/gpt-5.5",
			});
			expect(settings.getGlobalRoleEffortSelection("default")).toBeUndefined();
			expect(assigned).toHaveBeenCalledTimes(1);
			expect(assigned.mock.calls[0]?.[5]).toEqual(auto);
			const reopened = createHub({ models: [model], scoped: true, settings });
			reopened.hub.handleInput(UP); // Roles
			reopened.hub.handleInput("\n"); // role rows
			reopened.hub.handleInput("t"); // saved Auto is preselected
			expect(footerLine(reopened.hub.render(220))).toContain("auto");
			reopened.hub.handleInput("\n"); // existing enabled set
			const first = getSupportedEfforts(model)[0];
			const third = getSupportedEfforts(model)[2];
			const restored = footerLine(reopened.hub.render(220));
			expect(restored).toContain(`${currentTheme().symbols.symbol("status.disabled")} ${first}`);
			expect(restored).toContain(`${currentTheme().symbols.symbol("status.enabled")} ${third}`);
		});

		test("role rows offer exact picking and pattern entry before effort confirmation", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });
			hub.handleInput(UP); // All → Roles
			hub.handleInput("\n"); // focus role rows
			hub.handleInput("\n"); // selector choices
			expect(footerLine(hub.render(220))).toContain("pick model");
			expect(footerLine(hub.render(220))).toContain("pattern");
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			for (const ch of "openai/gpt-5.?") hub.handleInput(ch);
			hub.handleInput("\n"); // pattern resolves to compatible model; opens effort
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput(DOWN); // Off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n"); // toggle menu
			hub.handleInput("\n"); // save all permitted
			expect(onAssign.mock.calls[0]?.[3]).toBe("openai/gpt-5.?");
			expect(onAssign.mock.calls[0]?.[5]).toEqual({
				mode: "auto",
				allowed: [...getSupportedThinkingLevels(model)],
				selector: "openai/gpt-5.?",
			});
		});

		test("a role accepts a re: selector and keeps the expression as its stored value", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });
			hub.handleInput(UP); // All → Roles
			hub.handleInput("\n"); // focus role rows
			hub.handleInput("\n"); // selector choices
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			for (const ch of "re:^openai/gpt-5\\.5$") hub.handleInput(ch);
			hub.handleInput("\n"); // regex resolves to a compatible model; opens effort
			expect(onAssign).not.toHaveBeenCalled();
			hub.handleInput(DOWN); // Off
			hub.handleInput(DOWN); // Auto
			hub.handleInput("\n"); // toggle menu
			hub.handleInput("\n"); // save all permitted
			expect(onAssign.mock.calls[0]?.[3]).toBe("re:^openai/gpt-5\\.5$");
			expect(onAssign.mock.calls[0]?.[5]).toEqual({
				mode: "auto",
				allowed: [...getSupportedThinkingLevels(model)],
				selector: "re:^openai/gpt-5\\.5$",
			});
		});

		test("a role re: selector that matches nothing is refused without an assignment", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const { hub, onAssign } = createHub({ models: [model], scoped: true });
			hub.handleInput(UP); // All → Roles
			hub.handleInput("\n"); // focus role rows
			hub.handleInput("\n"); // selector choices
			hub.handleInput(DOWN);
			hub.handleInput("\n");
			for (const ch of "re:^nowhere/") hub.handleInput(ch);
			hub.handleInput("\n");
			expect(onAssign).not.toHaveBeenCalled();
			expect(normalize(hub.render(220))).toContain("does not resolve");
		});

		test("global pattern rules reject empty sets and retain prior rules on cancel", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput(DOWN); // All → Effort rules
			hub.handleInput("\n"); // rules list
			hub.handleInput(DOWN); // pattern entry
			hub.handleInput("\n");
			for (const ch of "openai/*") hub.handleInput(ch);
			hub.handleInput("\n"); // enabled-level editor
			for (let i = 0; i < 7; i++) {
				hub.handleInput(" ");
				hub.handleInput(DOWN);
			}
			hub.handleInput("\n"); // empty rejected
			expect(cfgEffortRules.get(settings)).toEqual([]);
			expect(normalize(hub.render(220))).toContain("at least one");
			hub.handleInput("g");
			hub.handleInput("g"); // return to off; bounded movement does not wrap
			hub.handleInput(DOWN); // minimal
			hub.handleInput(" "); // permit just minimal
			hub.handleInput("\n");
			expect(cfgEffortRules.get(settings)).toEqual([{ selector: "openai/*", allowed: [Effort.Minimal] }]);
			hub.handleInput("\n"); // reopen existing
			expect(footerLine(hub.render(220))).toContain("minimal");
			hub.handleInput(DOWN);
			hub.handleInput(" ");
			hub.handleInput(ESC);
			expect(cfgEffortRules.get(settings)).toEqual([{ selector: "openai/*", allowed: [Effort.Minimal] }]);
		});
		test("pattern reordering skips exact entries without moving their precedence", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const settings = Settings.isolated({});
			cfgEffortRules.set(settings, [
				{ selector: "openai/*", allowed: [Effort.Low] },
				{ selector: "openai/gpt-5.5", allowed: [Effort.High] },
				{ selector: "*/gpt-5.?", allowed: [Effort.Medium] },
			]);
			const { hub } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput(DOWN); // global effort menu
			hub.handleInput("\n");
			hub.handleInput(DOWN);
			hub.handleInput(DOWN); // second pattern, with an exact row between
			hub.handleInput("[");
			expect(cfgEffortRules.get(settings).map(rule => rule.selector)).toEqual([
				"*/gpt-5.?",
				"openai/gpt-5.5",
				"openai/*",
			]);
		});

		test("rule rows name their selector kind: exact, regex, or glob", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const settings = Settings.isolated({});
			cfgEffortRules.set(settings, [
				{ selector: "openai/gpt-5.5", allowed: [Effort.High] },
				{ selector: "re:^openai/gpt-5\\.\\d$", allowed: [Effort.Medium] },
				{ selector: "openai/*", allowed: [Effort.Low] },
			]);
			const { hub } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput(DOWN); // global effort menu
			const rendered = normalize(hub.render(220));
			expect(rendered).toContain("exact openai/gpt-5.5 [high]");
			expect(rendered).toContain("2. regex re:^openai/gpt-5\\.\\d$ [medium]");
			expect(rendered).toContain("3. glob openai/* [low]");
		});

		test("a re: rule saves its expression and a broken one reports the compile error", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const settings = Settings.isolated({});
			const { hub } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput(DOWN); // global effort menu
			hub.handleInput("\n"); // rules list
			hub.handleInput(DOWN); // pattern entry
			hub.handleInput("\n");
			for (const ch of "re:^openai/(gpt") hub.handleInput(ch);
			expect(footerLine(hub.render(220))).toContain("regex ·");
			hub.handleInput("\n"); // rejected before any rule is written
			expect(cfgEffortRules.get(settings)).toEqual([]);
			expect(normalize(hub.render(220))).toContain("Invalid regular expression");
			hub.handleInput(")"); // close the group and retry from the same strip
			hub.handleInput("\n"); // enabled-level editor
			hub.handleInput(" "); // exclude off
			hub.handleInput(DOWN);
			hub.handleInput(" "); // exclude minimal
			hub.handleInput("\n");
			expect(cfgEffortRules.get(settings)).toEqual([
				{
					selector: "re:^openai/(gpt)",
					allowed: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
				},
			]);
			expect(normalize(hub.render(220))).toContain("1. regex re:^openai/(gpt)");
		});

		test("reordering a regex rule hops over glob rules, which always rank below it", () => {
			const model = getBundledModel("openai", "gpt-5.5");
			if (!model) throw new Error("Expected bundled reasoning model");
			const settings = Settings.isolated({});
			cfgEffortRules.set(settings, [
				{ selector: "re:^openai/gpt-5\\.5$", allowed: [Effort.Low] },
				{ selector: "openai/*", allowed: [Effort.Medium] },
				{ selector: "re:^openai/o3$", allowed: [Effort.High] },
			]);
			const { hub } = createHub({ models: [model], scoped: true, settings });
			hub.handleInput(DOWN); // global effort menu
			hub.handleInput("\n"); // rules list
			hub.handleInput(DOWN);
			hub.handleInput(DOWN); // second regex, with a glob row between
			hub.handleInput("[");
			expect(cfgEffortRules.get(settings).map(rule => rule.selector)).toEqual([
				"re:^openai/o3$",
				"openai/*",
				"re:^openai/gpt-5\\.5$",
			]);
			// The cursor followed the moved rule, so the next move returns it.
			hub.handleInput("]");
			expect(cfgEffortRules.get(settings).map(rule => rule.selector)).toEqual([
				"re:^openai/gpt-5\\.5$",
				"openai/*",
				"re:^openai/o3$",
			]);
		});
	});
});

test("Ctrl-G routes roles, effort, context and catalog files and refreshes after editing", async () => {
	const settings = Settings.isolated({});
	const calls: string[] = [];
	const updated = Promise.withResolvers<void>();
	const { hub } = createHub({
		models: [makeModel("test", "one")],
		settings,
		callbacks: {
			onOpenConfigFile: async (section, scope) => {
				calls.push(`${section}:${scope}`);
				if (section === "roles") {
					settings.setModelRole("new-role", "test/one");
					updated.resolve();
				}
			},
		},
	});
	hub.state.handleEvent({ type: "action", act: "scope", value: "roles" });
	hub.handleInput("\x07");
	await updated.promise;
	await Bun.sleep(0);
	expect(normalize(hub.render(140))).toContain("new-role");
	hub.state.handleEvent({ type: "action", act: "scope", value: "effort" });
	hub.handleInput("\x07");
	await Bun.sleep(0);
	hub.state.handleEvent({ type: "action", act: "scope", value: "context" });
	hub.handleInput("\x07");
	await Bun.sleep(0);
	hub.state.handleEvent({ type: "action", act: "scope", value: "all" });
	hub.handleInput("\x07");
	await Bun.sleep(0);
	expect(calls).toEqual(["roles:global", "effort:global", "context:global", "overrides:global"]);
});

test("an existing menu Ctrl-G binding wins over opening the model config", () => {
	const previous = getKeybindings();
	const open = vi.fn(async () => {});
	setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": ["ctrl+g"] }));
	try {
		const { hub, onCancel } = createHub({ models: [], callbacks: { onOpenConfigFile: open } });
		hub.handleInput("\x07");
		expect(open).not.toHaveBeenCalled();
		expect(onCancel).toHaveBeenCalledTimes(1);
	} finally {
		setKeybindings(previous);
	}
});

test("Ctrl-G opens global settings for the model row's per-model compaction editor", async () => {
	const open = vi.fn(async () => {});
	const settings = Settings.isolated({
		modelRoleStorage: "project",
		"compaction.modelThresholds": { "test/one": 96_000 },
	});
	settings.setProjectModelRole("default", "test/one");
	settings.setRoleSetting("default", cfgCompactionThresholdTokens, 80_000);
	settings.setActiveRole("default");
	const onCompactionPointChange = vi.fn(() => undefined);
	const { hub } = createHub({
		models: [makeModel("test", "one")],
		settings,
		callbacks: {
			onOpenConfigFile: open,
			onCompactionPointChange,
		},
	});
	hub.state.handleEvent({ type: "action", act: "scope", value: "all" });
	hub.handleInput("\n");
	hub.handleInput("m");
	expect(footerLine(hub.render(140))).toContain("one limit:");
	expect(footerLine(hub.render(140))).toContain("96k");
	hub.handleInput("\x07");
	await Bun.sleep(0);
	expect(open).toHaveBeenCalledWith("context", "global");
	for (const key of ["\x01", "\x0b", ..."48k", "\n"]) hub.handleInput(key);
	expect(onCompactionPointChange).toHaveBeenCalledWith(
		expect.objectContaining({ provider: "test", id: "one" }),
		"48k",
		false,
	);
	expect(settings.getRoleSetting("default", cfgCompactionThresholdTokens)).toBe(80_000);
});

