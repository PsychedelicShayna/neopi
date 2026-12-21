/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test, vi } from "bun:test";
import { mountLayer } from "../../../helpers/layer-terminal";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { HubEffortRule, HubModelFolder, ModelHubRegistry, ModelHubSource } from "../../../../src/modes/view-model/overlays/model-hub";
import { ModelHub } from "../../../../src/ui/overlays/pickers/model-hub";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { type Driver, keyFromRaw, pickerSuite } from "./harness";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";

const mk = (id: string, provider: string, reasoning = false, input: ("text" | "image")[] = ["text"]): Model =>
	buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://x",
		reasoning,
		input,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});

const models = [
	mk("claude-sonnet-4-5", "anthropic", true, ["text", "image"]),
	mk("claude-haiku", "anthropic"),
	mk("gpt-5-codex-extremely-long-model-identifier-名前", "openai", true),
	mk("llama-3.1-70b", "ollama"),
];
const roles: Record<string, string> = { default: "anthropic/claude-sonnet-4-5", smol: "anthropic/claude-haiku" };
const selectorOf = (model: Model): string => `${model.provider}/${model.id}`;

const source: ModelHubSource = {
	revision: 0,
	disabledProviders: [],
	effortRules: [],
	permittedEfforts: getSupportedEfforts,
	getRoleEffortSelection: () => undefined,
	getProjectRoleEffortSelection: () => undefined,
	getGlobalRoleEffortSelection: () => undefined,
	getFallbackEffortSelection: () => undefined,
	formatModelSelector: selectorOf,
	fallbackChains: { default: ["openai/gpt-5-codex-extremely-long-model-identifier-名前"] },
	modelRoleStorage: "global",
	cycleOrder: ["default", "smol"],
	getProjectModelRole: () => undefined,
	getGlobalModelRole: role => roles[role],
	getModelRoleSource: () => "global",
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default", "smol", "slow"],
	mruOrder: ["anthropic/claude-haiku"],
	modelPerf: new Map(),
	getModelRole: role => roles[role],
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: value => ({
		model: models.find(model => selectorOf(model) === value),
		explicitThinkingLevel: false,
	}),
};

const registry: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => models,
	getAll: () => models,
	authStorage: { keys: { source: () => undefined } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
	refresh: async () => {},
	refreshProvider: async () => {},
};

const scope = (value: string) => (d: Driver) => void d.emit({ type: "action", key: "", act: "scope", value, mods: [] });
const key = (raw: string) => (d: Driver) => d.press(raw);

pickerSuite({
	dir: "overlays/model-hub",
	mount() {
		let hub: ModelHubState | undefined;
		return {
			view: () => (
				<ModelHub
					source={source}
					registry={registry}
					scopedModels={models.map(model => ({ model }))}
					callbacks={{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {}, onSavePreset: () => {} }}
					options={{ currentSelector: "anthropic/claude-sonnet-4-5" }}
					terminalRows={() => 30}
					onState={state => {
						hub = state;
					}}
				/>
			),
			steps: {
				refresh: () => hub?.refreshAfterExternalMutation(),
				"click roles": scope("roles"),
				down: key("\x1b[B"),
				save: key("s"),
				type: key("p"),
				esc: key("\x1b"),
				fallback: key("f"),
				enter: key("\r"),
				provider: scope("provider:openai"),
				enter2: key("\r"),
			},
		};
	},
});

describe("model hub flows the corpus does not record", () => {
	const press = (hub: ModelHubState, raw: string): void => void hub.handleKey(keyFromRaw(raw));

	test("folder run keeps manual members; force requires confirmation and replaces them", () => {
		let entries: readonly HubModelFolder[] = [{ name: "Smart", models: [selectorOf(models[3]!)] }];
		const folders = { get entries() { return entries; }, save(next: readonly HubModelFolder[]) { entries = next; } };
		let hub!: ModelHubState;
		const layer = mountLayer(() => ModelHub({ source: { ...source, modelFolders: folders }, registry,
			scopedModels: models.map(model => ({ model })), callbacks: { onAssign: () => true, onCancel: () => {}, onUnassign: () => {} },
			options: { sessionOnly: true }, onState: state => { hub = state; }, terminalRows: () => 40 }), { rows: 40, columns: 160 });
		try {
			hub.clickSidebarEntry("folder:Smart");
			for (const key of ["\x1b[105;7u", "\r", "\r", "\x1b[F", "\r", ..."anthropic/claude-haiku*", "\r"]) layer.handleInput(key);
			expect(layer.text(160)).toContain("anthropic/claude-haiku*");
			for (let i = 0; i < 5; i++) layer.handleInput("\x1b[B");
			layer.handleInput("\r");
			expect(entries[0]?.models).toEqual([selectorOf(models[3]!), selectorOf(models[1]!)]);
			layer.handleInput("\x1b[B");
			layer.handleInput("\r");
			expect(entries[0]?.models).toEqual([selectorOf(models[3]!), selectorOf(models[1]!)]);
			layer.handleInput("\r");
			expect(entries[0]?.models).toEqual([selectorOf(models[1]!)]);
			layer.handleInput("\x1b");
			expect(layer.text(160)).toContain("claude-haiku");
			expect(layer.text(160)).not.toContain("llama-3.1-70b");
			for (const key of ["\x1b[3~", ..."Wrong", "\r"]) layer.handleInput(key);
			expect(layer.text(160)).toContain("Type the exact folder name");
			expect(entries[0]?.name).toBe("Smart");
			for (const key of ["\x15", ..."Smart", "\r"]) layer.handleInput(key);
			expect(entries).toEqual([]);
		} finally { layer.dispose(); }
	});

	test("variant retry retains identity, opaque overrides and the edited draft", async () => {
		const variant = { id: "saved", name: "Local", baseModel: selectorOf(models[0]!), overrides: { opaque: [3] } };
		const save = vi.fn(async () => { if (save.mock.calls.length === 1) throw new Error("disk unavailable"); });
		const hub = new ModelHubState({ ...source, modelVariants: [variant], onSaveModelVariant: save }, registry,
			models.map(model => ({ model })), { onAssign: () => true, onUnassign: () => {}, onCancel: () => {} });
		try {
			hub.clickSidebarEntry("variants");
			for (const key of ["\r", "\r", "\r", "!", "\r", "s"]) press(hub, key);
			await Promise.resolve();
			expect(hub.configPanel?.error).toContain("disk unavailable");
			expect(hub.configLocked).toBe(true);
			press(hub, "s");
			await Promise.resolve();
			expect(save).toHaveBeenCalledTimes(2);
			expect(save).toHaveBeenLastCalledWith({ ...variant, name: "Local!" });
			expect(variant.name).toBe("Local");
			expect(hub.configLocked).toBe(false);
		} finally { hub.dispose(); }
	});

	test("a refused effort write keeps the old role and cannot suppress a later explicit unassign", async () => {
		let saved = selectorOf(models[1]!);
		const read = (role: string) => role === "default" ? saved : roles[role];
		const unassign = vi.fn(() => {});
		const hub = new ModelHubState({ ...source, getModelRole: read, getGlobalModelRole: read }, registry,
			models.map(model => ({ model })), { onAssign: async () => false, onUnassign: unassign, onCancel: () => {} });
		try {
			hub.browser.selectSelector(selectorOf(models[0]!));
			for (let i = 0; i < 4; i++) press(hub, "\r");
			expect(hub.assignmentPending).toBe(true);
			await Promise.resolve();
			expect(hub.assignmentPending).toBe(false);
			expect(hub.roles.default?.model?.id).toBe(models[1]!.id);
			expect(hub.strip?.kind).toBe("thinking");
			press(hub, "\x1b");
			saved = selectorOf(models[0]!);
			hub.refreshAfterExternalMutation();
			hub.browser.selectSelector(selectorOf(models[0]!));
			press(hub, "\r");
			press(hub, "\r");
			expect(unassign).toHaveBeenCalledWith("default");
		} finally { hub.dispose(); }
	});

	test("mounted override edits preserve unknown fields and lock scope until the draft settles", async () => {
		const entry = { provider: "local", id: "private", kind: "override" as const, fields: { name: "Private", future: { enabled: true } } };
		const save = vi.fn(async () => {});
		const cycleScope = vi.fn(() => {});
		let hub!: ModelHubState;
		const layer = mountLayer(() => ModelHub({ source: { ...source, cycleScope }, registry: { ...registry,
			modelConfig: { list: () => [entry], schema: () => ({ type: "object", properties: { name: { type: "string" } } }), save, remove: async () => {} } },
			scopedModels: models.map(model => ({ model })), callbacks: { onAssign: () => true, onCancel: () => {}, onUnassign: () => {} },
			onState: state => { hub = state; }, terminalRows: () => 40 }), { rows: 40, columns: 160 });
		try {
			hub.clickSidebarEntry("overrides");
			expect(layer.text(160)).toContain("local/private");
			layer.handleInput("\r");
			layer.handleInput("\r");
			expect(layer.text(160)).toContain("future");
			expect(layer.text(160)).toContain("read-only");
			hub.handleEvent({ type: "action", act: "cycleScope" });
			expect(cycleScope).not.toHaveBeenCalled();
			layer.handleInput("\r");
			layer.handleInput("!");
			layer.handleInput("\r");
			layer.handleInput("s");
			expect(save).toHaveBeenCalledWith({ ...entry, fields: { name: "Private!", future: { enabled: true } } }, entry);
			expect(entry.fields.name).toBe("Private");
			await Bun.sleep(0);
			expect(hub.canCycleScope).toBe(true);
		} finally { layer.dispose(); }
	});

	test("policy drafts lock scope switching, reject malformed regex and preserve pattern precedence", () => {
		let scope = 0;
		let rules: HubEffortRule[] = [];
		const hub = new ModelHubState({ ...source, cycleScope: () => { scope++; }, get effortRules() { return rules; } }, registry, [], {
			onAssign: () => {}, onUnassign: () => {}, onCancel: () => {}, onEffortRulesChange: next => { rules = next; },
		});
		try {
			hub.clickSidebarEntry("effort");
			for (const raw of ["\r", "\x1b[B", "\r", ..."re:^anthropic/(claude", "\r"]) press(hub, raw);
			expect(hub.ruleEditor?.error).toContain("Invalid regular expression");
			hub.handleEvent({ type: "action", act: "cycleScope" });
			expect(scope).toBe(0);
			expect(rules).toEqual([]);
			for (const raw of [")", "\r", " ", "\r"]) press(hub, raw);
			expect(rules[0]?.selector).toBe("re:^anthropic/(claude)");
			expect(rules[0]?.allowed).not.toContain("off");
			rules.push({ selector: "anthropic/*", allowed: [Effort.High] }, { selector: "re:^openai/", allowed: [Effort.Low] });
			hub.handleEvent({ type: "select", item: "rule:re:^openai/" });
			press(hub, "[");
			expect(rules.map(rule => rule.selector)).toEqual(["re:^openai/", "anthropic/*", "re:^anthropic/(claude)"]);
			hub.handleEvent({ type: "action", act: "cycleScope" });
			expect(scope).toBe(1);
		} finally { hub.dispose(); }
	});

	test("unavailable sightings cannot assign or refresh credentials when highlighted", () => {
		const selected: string[] = [];
		const refresh = vi.fn(async () => {});
		const hub = new ModelHubState(source, { ...registry, getAvailable: () => models.slice(1),
			getModelSightings: () => new Map([[selectorOf(models[0]!), Date.now()]]), refresh, refreshProvider: refresh }, [], {
			onAssign: () => {}, onUnassign: () => {}, onCancel: () => {}, onPick: (_model, id) => { selected.push(id); },
		}, { sessionOnly: true });
		try {
			hub.clickSidebarEntry("newModels");
			expect(hub.browser.selected()?.discovery?.unavailable).toBe(true);
			hub.handleEvent({ type: "activate", item: selectorOf(models[0]!) });
			expect(selected).toEqual([]);
			expect(hub.configError).toContain("anthropic");
			expect(refresh).not.toHaveBeenCalled();
		} finally { hub.dispose(); }
	});

	test("Enter on a model offers its roles, assigning one offers its thinking levels", () => {
		const assigned: string[] = [];
		const hub = new ModelHubState(
			source,
			registry,
			models.map(model => ({ model })),
			{
				onAssign: (_model, role, level, selector) => void assigned.push(`${role}:${selector}:${level}`),
				onUnassign: () => {},
				onCancel: () => {},
			},
		);
		press(hub, "\r"); // sidebar → rows
		press(hub, "\r"); // pick the first model
		const strip = hub.strip;
		expect(strip?.kind).toBe("role");
		if (strip?.kind !== "role") return;
		expect(strip.chips.map(chip => chip.label)).toEqual([
			"default",
			"smol",
			"slow",
			"fallbacks:claude-sonnet-4-5",
			"fallbacks:anthropic/*",
			"fallback",
		]);
		press(hub, "\x1b[C");
		press(hub, "\x1b[C"); // slow
		press(hub, "\r");
		expect(assigned).toEqual([]);
		expect(hub.strip?.kind).toBe("thinking");
		press(hub, "\x1b");
		expect(hub.strip).toBeNull();
		expect(assigned).toEqual([]);
		press(hub, "\r");
		press(hub, "\x1b[C");
		press(hub, "\x1b[C");
		press(hub, "\r");
		expect(assigned).toEqual([]);
		press(hub, "\r");
		expect(assigned).toEqual(["slow:anthropic/claude-sonnet-4-5:inherit"]);
		hub.dispose();
	});

	test("the Roles view edits the ctrl+p cycle and fallback order", () => {
		const cycles: string[][] = [];
		const hub = new ModelHubState(
			source,
			registry,
			models.map(model => ({ model })),
			{
				onAssign: () => {},
				onUnassign: () => {},
				onCancel: () => {},
				onCycleOrderChange: order => void cycles.push(order),
			},
		);
		hub.clickSidebarEntry("roles");
		press(hub, "c"); // default leaves the cycle
		press(hub, "\x1b[B");
		press(hub, "\x1b[B");
		press(hub, "]"); // smol moves later: nothing after it
		press(hub, "[");
		expect(cycles).toEqual([["smol"], ["smol", "default"]]);
		hub.dispose();
	});
});
