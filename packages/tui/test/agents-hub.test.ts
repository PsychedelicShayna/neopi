import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
/**
 * Contracts of the fullscreen /agents configurator: roster and editable fields,
 * scope filtering, external editing, and separate per-agent settings overrides.
 */
import { beforeAll, describe, expect, test, beforeEach, afterEach } from "bun:test";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspPickerProps, TspPrefsProps } from "@oh-my-pi/pi-wire";
import * as timers from "node:timers/promises";
import { AgentsHubComponent, type AgentsHubDeps, type HubAgent } from "../src/overlays/agents-hub";
import { type AuthorGenerationDeps, AuthorOverrideMemory } from "../src/overlays/author-generation";
import { initTheme } from "../src/theme";
import type { TUI } from "../src/index";
import type { DescribeContext, NativeChild, NativeNode } from "../src/native/node";

const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OVERRIDE_KEYS = {
	model: "task.agentModelOverrides",
	prewalk: "task.agentPrewalk",
	advisor: "task.agentAdvisor",
} as const;

/** Settings double with entry-level writers; `writes` records every entry the hub touched. */
class TestSettings {
	readonly lists = new Map<string, string[]>();
	readonly records = new Map<string, Record<string, string>>();
	readonly writes: string[] = [];

	setMember(key: string, item: string, { member }: { member: boolean }): void {
		const rest = (this.lists.get(key) ?? []).filter(entry => entry !== item);
		this.lists.set(key, member ? [...rest, item] : rest);
		this.writes.push(`${key}[${item}]`);
	}

	setEntry(key: string, name: string, value: string | undefined): void {
		const record = { ...this.records.get(key) };
		if (value === undefined) delete record[name];
		else record[name] = value;
		this.records.set(key, record);
		this.writes.push(`${key}.${name}`);
	}
}

// Narrow TUI stub: the hub only reads terminal rows and requests renders.
const tuiStub = { requestRender: () => {}, terminal: { rows: 30 } } as unknown as TUI;

const sonnet = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	thinking: { mode: "budget", efforts: [Effort.Low, Effort.Medium, Effort.High] },
	input: ["text"],
	cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	contextWindow: 200000,
	maxTokens: 8192,
});

/** The host-supplied author slot; quick `r` must reach `editor.generate` with the panel's target. */
const author: AuthorGenerationDeps = {
	browserSource: {
		revision: 0,
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: [],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: name => ({ name, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	},
	models: () => [sonnet],
	preview: () => ({ selector: "anthropic/claude-sonnet-4-5", effort: Effort.High, model: sonnet }),
	memory: new AuthorOverrideMemory(),
};

async function createHub(
	settings: TestSettings,
	overrides: Partial<AgentsHubDeps> = {},
): Promise<{
	hub: AgentsHubComponent;
	strip: () => string;
	type: (text: string) => void;
	cancelled: () => boolean;
}> {
	let cancelled = false;
	const hub = await AgentsHubComponent.create(
		tuiStub,
		{
			browserSource: {
				revision: 0,
				defaultThinkingLevel: "high",
				modelProviderOrder: [],
				knownRoleIds: [],
				mruOrder: [],
				modelPerf: new Map(),
				getModelRole: () => undefined,
				getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
				defaultRoleChain: () => [],
				resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
			},
			loadAgents: async () => {
				const agents: HubAgent[] = [
					{
						name: "dev",
						description: "Development agent",
						systemPrompt: "",
						source: "project",
						scope: "project",
						disabled: false,
					},
					{
						name: "scout",
						description: "Read-only research",
						systemPrompt: "",
						source: "bundled",
						disabled: false,
					},
					{
						name: "task",
						description: "Generic task agent",
						systemPrompt: "",
						source: "bundled",
						disabled: false,
					},
				];
				for (const agent of agents) {
					agent.disabled = settings.lists.get("task.disabledAgents")?.includes(agent.name) ?? false;
					agent.overrideModel = settings.records.get(OVERRIDE_KEYS.model)?.[agent.name];
					agent.prewalkOverride = settings.records.get(OVERRIDE_KEYS.prewalk)?.[agent.name];
					agent.advisorOverride = settings.records.get(OVERRIDE_KEYS.advisor)?.[agent.name];
				}
				return agents;
			},
			getAvailableModels: () => [sonnet],
			effectiveModelPatterns: agent => (agent.overrideModel ? [agent.overrideModel] : []),
			resolvePatterns: () => undefined,
			effectivePrewalkPattern: () => undefined,
			effectiveAdvisorPattern: agent => (agent.advisorOverride === "on" ? "@advisor" : undefined),
			setAgentDisabled: (name, { disabled }) =>
				settings.setMember("task.disabledAgents", name, { member: disabled }),
			setAgentOverride: (property, name, value) => settings.setEntry(OVERRIDE_KEYS[property], name, value),
			editor: {
				author,
				tools: [{ name: "read", description: "Read files" }],
				listAdvisors: async () => [],
				parse: raw => JSON.parse(raw),
				serialize: definition => JSON.stringify(definition),
				generate: async () => {
					throw new Error("Not used by navigation tests");
				},
			},
			saveDefinition: async () => {
				throw new Error("Not used by navigation tests");
			},
			...overrides,
		},
		{ onCancel: () => (cancelled = true) },
	);
	return {
		hub,
		strip: () => hub.render(120).join("\n").replace(ANSI_PATTERN, ""),
		type: (text: string) => {
			for (const char of text) hub.handleInput(char);
		},
		cancelled: () => cancelled,
	};
}

beforeAll(async () => {
	await initTheme(false);
});

describe("AgentsHub layout", () => {
	test("renders the full-height split frame with the scope strip and agent rows", async () => {
		const { hub, strip } = await createHub(new TestSettings());
		const lines = hub.render(120);
		// top border + content rows + divider + footer + bottom border = terminal rows.
		expect(lines.length).toBe(30);
		const rendered = strip();
		expect(rendered).toContain("Agents");
		expect(rendered).toMatch(/Scope:\s+User\s+\[ Project \]\s+Session/);
		expect(rendered).toContain("bundled");
		expect(rendered).toContain("dev");
		expect(rendered).toContain("scout");
		expect(rendered).toContain("+ New agent");
		expect(rendered).toContain("Edit dev");
		expect(rendered).toContain("Tools");
		expect(rendered).toContain("Inherits");
	});

	test("Ctrl+S cycles scopes horizontally: each roster shows its own definitions plus overridable bundled ones", async () => {
		const { hub, strip } = await createHub(new TestSettings());
		hub.handleInput("\x13"); // Ctrl+S → Session
		expect(hub.navigationSnapshot().scope).toBe("session");
		let rendered = strip();
		expect(rendered).toMatch(/\[ Session \]/);
		expect(rendered).not.toMatch(/dev\b/);
		expect(rendered).toContain("scout");
		hub.handleInput("\x1b[115;6u"); // Ctrl+Shift+S → back to Project
		hub.handleInput("\x1b[115;6u"); // → User
		expect(hub.navigationSnapshot().scope).toBe("global");
		hub.handleInput("\x1b[115;6u"); // wraps → Session
		expect(hub.navigationSnapshot().scope).toBe("session");
		hub.handleInput("\x13"); // wraps → User
		hub.handleInput("\x13"); // → Project
		rendered = strip();
		expect(rendered).toContain("dev");
		expect(hub.navigationSnapshot().scope).toBe("project");
	});

	test("Tab only moves between panes and never changes scope", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleInput("\t");
		expect(hub.navigationSnapshot()).toMatchObject({ scope: "project", definitionFocused: true });
		hub.handleInput("\t");
		expect(hub.navigationSnapshot()).toMatchObject({ scope: "project", definitionFocused: false });
		hub.dispose();
	});

	test("a dirty draft locks the scope strip and says why", async () => {
		const { hub, strip } = await createHub(new TestSettings());
		hub.handleInput("\t");
		hub.handleInput("\x1b[B"); // Description
		hub.handleInput("\r");
		hub.handleInput("x");
		hub.handleInput("\r");
		hub.handleInput("\t"); // back to the roster with the draft retained
		hub.handleInput("\x13");
		expect(hub.navigationSnapshot().scope).toBe("project");
		expect(hub.isLocked).toBe(true);
		expect(strip()).toContain(hub.lockReason!);
		// History cannot carry the draft into another scope's roster either.
		expect(hub.menuHistoryBlockedReason({ ...hub.navigationSnapshot(), scope: "global" })).toBe(hub.lockReason);
		expect(hub.menuHistoryBlockedReason(hub.navigationSnapshot())).toBeUndefined();
		hub.dispose();
	});

	test("Space on a writable definition changes only that file, never the global ban", async () => {
		const settings = new TestSettings();
		const user: HubAgent = {
			name: "dev",
			description: "Vault",
			systemPrompt: "",
			source: "user",
			scope: "user",
			filePath: "/user/dev.md",
			disabled: false,
		};
		const session: HubAgent = {
			...user,
			source: "session",
			scope: "session",
			filePath: "/session/dev.md",
			disabled: true,
			scopeEnabled: false,
		};
		const { hub } = await createHub(settings, {
			loadAgents: async () => [{ ...user }, { ...session }],
			saveDefinition: async (scope, _draft, original, _pins, operation) => {
				const target = scope === "user" ? user : session;
				expect(original?.filePath).toBe(target.filePath);
				target.scopeEnabled = operation === "enable";
				target.disabled = !target.scopeEnabled;
				return target.filePath!;
			},
		});
		hub.requestScope("global");
		hub.handleInput(" ");
		await timers.setImmediate();
		expect(user.disabled).toBe(true);
		hub.requestScope("session");
		hub.handleInput(" ");
		await timers.setImmediate();
		expect(session.disabled).toBe(false);
		expect(user.disabled).toBe(true);
		expect(settings.writes).toEqual([]);
		hub.dispose();
	});

	test.each(["keyboard", "native"])("%s clears a global ban without enabling a parked file", async input => {
		const settings = new TestSettings();
		settings.lists.set("task.disabledAgents", ["dev", "other"]);
		const agent: HubAgent = {
			name: "dev",
			description: "",
			systemPrompt: "",
			source: "project",
			scope: "project",
			filePath: "/project/dev.md",
			disabled: true,
			globallyDisabled: true,
			scopeEnabled: false,
		};
		const { hub, strip } = await createHub(settings, { loadAgents: async () => [agent] });
		expect(strip()).toContain("Clear global ban");
		if (input === "keyboard") hub.handleInput("b");
		else hub.handleNativeEvent({ type: "action", key: "", act: "clear-ban", mods: [] });
		expect(settings.lists.get("task.disabledAgents")).toEqual(["other"]);
		expect(agent.disabled).toBe(true);
		expect(strip()).not.toContain("Clear global ban");
		hub.dispose();
	});

	test("a settings toggle for a fileless definition reaches the same name in every scope", async () => {
		const settings = new TestSettings();
		const { hub } = await createHub(settings, {
			loadAgents: async () => [
				{ name: "dev", description: "", systemPrompt: "", source: "project", scope: "project", disabled: false },
				{
					name: "dev",
					description: "",
					systemPrompt: "",
					source: "user",
					scope: "user",
					disabled: false,
					overriddenBy: "project",
				},
			],
		});
		hub.handleInput(" ");
		expect(settings.lists.get("task.disabledAgents")).toEqual(["dev"]);
		hub.handleInput("\x1b[115;6u"); // → User
		const items = pickerProps(hub).items ?? [];
		expect(items.find(item => item.id === "agent:user:dev")?.dot).toBe("muted");
		hub.dispose();
	});

	test("/ previews a literal filter live, restores its confirmed query on Escape, and clears before closing", async () => {
		const { hub, strip, type, cancelled } = await createHub(new TestSettings());
		hub.handleInput("/");
		type("sco");
		const rendered = strip();
		expect(rendered).toContain("scout");
		expect(rendered).not.toContain("dev");
		hub.handleInput("\r");
		expect(strip()).not.toContain("dev");
		hub.handleInput("/");
		for (const key of "hjkl") hub.handleInput(key);
		expect(hub.navigationSnapshot().search).toMatchObject({ value: "scohjkl", query: "sco", focused: true });
		hub.handleInput("\x1b");
		expect(cancelled()).toBe(false);
		expect(hub.navigationSnapshot().search).toMatchObject({ value: "scohjkl", focused: true });
		hub.handleInput("\x1b");
		expect(cancelled()).toBe(false);
		expect(hub.navigationSnapshot().search).toMatchObject({ value: "sco", query: "sco", focused: false });
		expect(strip()).toContain("scout");
		expect(strip()).not.toContain("dev");
		hub.handleInput("\x1b");
		expect(cancelled()).toBe(false);
		expect(strip()).toContain("dev");
		hub.handleInput("\x1b");
		expect(cancelled()).toBe(true);
	});
});

describe("AgentsHub author adapter", () => {
	test("quick r runs through the host's author slot and the generated patch pins history until saved", async () => {
		const pending = Promise.withResolvers<{ fields: { description: string } }>();
		const requests: unknown[] = [];
		const { hub, strip } = await createHub(new TestSettings(), {
			editor: {
				author,
				tools: [],
				listAdvisors: async () => [],
				parse: raw => JSON.parse(raw),
				serialize: definition => JSON.stringify(definition),
				generate: request => {
					requests.push(request);
					return pending.promise;
				},
			},
		});
		hub.handleInput("\t");
		hub.handleInput("r");
		expect(requests).toMatchObject([{ target: "name", authorTarget: { kind: "role" } }]);
		expect(strip()).toContain("Name · Project");
		expect(strip()).not.toContain("Choose a model");
		expect(hub.blocksMenuHistory).toBe(true);
		pending.resolve({ fields: { description: "Generated description" } });
		await timers.setImmediate();
		expect(hub.navigationSnapshot().create?.definition.description).toBe("Generated description");
		expect(hub.blocksMenuHistory).toBe(true);
		hub.dispose();
	});

	test("SGR clicks reach the mounted author panel's rows while clicks outside it stay blocked", async () => {
		const requests: unknown[] = [];
		const { hub, strip } = await createHub(new TestSettings(), {
			editor: {
				author,
				tools: [],
				listAdvisors: async () => [],
				parse: raw => JSON.parse(raw),
				serialize: definition => JSON.stringify(definition),
				generate: request => {
					requests.push(request);
					return Promise.withResolvers<{ fields: { description: string } }>().promise;
				},
			},
		});
		hub.handleInput("\t");
		hub.handleInput("R");
		const at = (label: string) => {
			const rendered = hub.render(120).map(line => line.replace(ANSI_PATTERN, ""));
			const y = rendered.findIndex(line => line.includes(label));
			expect(y).toBeGreaterThan(0);
			return { x: rendered[y]!.indexOf(label), y };
		};
		const click = ({ x, y }: { x: number; y: number }) => {
			hub.handleInput(`\x1b[<0;${x + 1};${y + 1}M`);
			hub.handleInput(`\x1b[<0;${x + 1};${y + 1}m`);
		};
		// The panel fills the editor; its frame border on the Generate row lies outside the panel and stays inert.
		const generate = at("Generate with Agent author");
		click({ x: 0, y: generate.y });
		expect(strip()).toContain("Generate with Agent author");
		expect(requests).toEqual([]);
		click(generate);
		expect(requests).toMatchObject([{ target: "name", authorTarget: { kind: "role" } }]);
		hub.dispose();
	});
});

describe("AgentsHub configuration strips", () => {
	test("Space toggles only the selected agent's entry", async () => {
		const settings = new TestSettings();
		settings.lists.set("task.disabledAgents", ["scout"]);
		const { hub } = await createHub(settings);
		hub.handleInput(" ");
		expect(settings.lists.get("task.disabledAgents")).toEqual(["scout", "dev"]);
		hub.handleInput(" ");
		expect(settings.lists.get("task.disabledAgents")).toEqual(["scout"]);
		expect(settings.writes).toEqual(["task.disabledAgents[dev]", "task.disabledAgents[dev]"]);
	});

	test("the overrides shortcut opens the property strip; advisor → on persists only that agent's entry", async () => {
		const settings = new TestSettings();
		settings.records.set("task.agentAdvisor", { scout: "off" });
		const { hub, strip } = await createHub(settings);
		hub.handleInput("o"); // agent overrides for dev
		expect(strip()).toContain("dev →");
		hub.handleInput("\x1b[B"); // model → prewalk
		hub.handleInput("\x1b[B"); // prewalk → advisor
		hub.handleInput("\r"); // advisor value strip
		expect(strip()).toContain("dev · advisor →");
		hub.handleInput("\x1b[B"); // agent default → on
		hub.handleInput("\r");
		expect(settings.records.get("task.agentAdvisor")).toEqual({ scout: "off", dev: "on" });
		expect(settings.writes).toEqual(["task.agentAdvisor.dev"]);
		expect(strip()).toContain("dev advisor: on (@advisor)");
	});

	test("pattern… commits a custom advisor pattern and empty submit clears it", async () => {
		const settings = new TestSettings();
		settings.records.set("task.agentAdvisor", { dev: "on" });
		const { hub, type } = await createHub(settings);
		hub.handleInput("o");
		hub.handleInput("\x1b[B");
		hub.handleInput("\x1b[B");
		hub.handleInput("\r"); // advisor strip
		// agent default → on → off → pick model… → pattern…
		for (let i = 0; i < 4; i++) hub.handleInput("\x1b[B");
		hub.handleInput("\r"); // pattern input, pre-filled "on"
		type("\x7f\x7f"); // clear the prefill
		type("moonshot/k3:high");
		hub.handleInput("\r");
		expect(settings.records.get("task.agentAdvisor")).toEqual({ dev: "moonshot/k3:high" });
	});

	test("pick model… dives into the model browser and persists the model override", async () => {
		const settings = new TestSettings();
		const { hub, strip } = await createHub(settings);
		hub.handleInput("o"); // agent strip (model chip preselected)
		hub.handleInput("\r"); // model value strip → [pick model…] first
		expect(strip()).toContain("dev · model →");
		hub.handleInput("\r"); // assign mode: model browser
		expect(strip()).toContain("Picking model override for dev");
		expect(strip()).toContain("claude-sonnet-4-5");
		hub.handleInput("\r"); // pick the only model
		expect(settings.records.get("task.agentModelOverrides")).toEqual({ dev: "anthropic/claude-sonnet-4-5" });
		// Back on the list with the override reflected.
		expect(strip()).toContain("anthropic/claude-sonnet-4-5");
	});

	test("model pattern entry persists a selectable subagent override", async () => {
		const settings = new TestSettings();
		const { hub, type, strip } = await createHub(settings);
		hub.handleInput("o"); // agent properties
		hub.handleInput("\r"); // model choices
		expect(strip()).toContain("pick model");
		expect(strip()).toContain("pattern");
		hub.handleInput("\x1b[B"); // pattern entry
		hub.handleInput("\r");
		type("anthropic/claude-*");
		hub.handleInput("\r");
		expect(settings.records.get("task.agentModelOverrides")).toEqual({ dev: "anthropic/claude-*" });
	});

	test("clear override chip removes an existing model override", async () => {
		const settings = new TestSettings();
		settings.records.set("task.agentModelOverrides", { dev: "anthropic/claude-sonnet-4-5" });
		const { hub, strip } = await createHub(settings);
		hub.handleInput("o"); // agent strip
		hub.handleInput("\r"); // model value strip
		expect(strip()).toContain("clear override");
		hub.handleInput("\x1b[B"); // pick model… → pattern…
		hub.handleInput("\x1b[B"); // pattern… → clear override
		hub.handleInput("\r");
		expect(settings.records.get("task.agentModelOverrides")).toEqual({});
	});

	test("Esc steps back from a value strip to the agent strip before closing", async () => {
		const settings = new TestSettings();
		const { hub, strip, cancelled } = await createHub(settings);
		hub.handleInput("o"); // agent strip
		hub.handleInput("\r"); // model value strip
		hub.handleInput("\x1b"); // back to agent strip
		expect(strip()).toContain("dev →");
		hub.handleInput("\x1b"); // close strip
		expect(strip()).not.toContain("dev →");
		expect(cancelled()).toBe(false);
	});
});

/** The generic composition: a terminal without the `picker` kind. */
const cx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: kind => kind !== "picker" && kind !== "prefs",
	feature: () => true,
};
const pickerCx: DescribeContext = { ...cx, supports: kind => kind !== "prefs" };
const prefsCx: DescribeContext = { ...cx, supports: () => true };

function pickerProps(hub: AgentsHubComponent): TspPickerProps {
	const root = hub.describe(pickerCx);
	if (root.k !== "picker" || !root.p) throw new Error(`expected a picker root, got ${root.k}`);
	return root.p;
}

function prefsProps(hub: AgentsHubComponent): TspPrefsProps {
	const root = hub.describe(prefsCx);
	if (root.k !== "prefs" || !root.p) throw new Error(`expected prefs, got ${root.k}`);
	return root.p;
}

describe("AgentsHub configurator", () => {
	test("lands on a native roster and allows selecting an agent and opening its fields immediately", async () => {
		const { hub } = await createHub(new TestSettings());
		expect(hub.nativeSheet(prefsCx)).toBe(true);
		expect(prefsProps(hub).page).toBe("agent:project:dev");
		expect(prefsProps(hub).pages.map(page => page.id)).toEqual([
			"agent:project:dev",
			"agent:bundled:scout",
			"agent:bundled:task",
			"new",
		]);
		const fields = prefsProps(hub).sections.flatMap(section => section.rows);
		expect(fields.map(field => field.id)).toContain("tools");
		expect(fields.find(field => field.id === "inherit")).toMatchObject({
			label: "Inherits",
			control: { k: "action", label: "all (default)", act: "edit" },
		});
		expect(fields.find(field => field.id === "inherit")?.disabled).toBeUndefined();
		hub.handleNativeEvent({ type: "action", key: "", act: "page", value: "agent:bundled:scout", mods: [] });
		expect(prefsProps(hub).page).toBe("agent:bundled:scout");
		hub.handleNativeEvent({ type: "action", key: "", act: "edit", value: "tools", mods: [] });
		expect(hub.navigationSnapshot().create?.definition.name).toBe("scout");
		expect(hub.describe(prefsCx).k).not.toBe("prefs");
		hub.dispose();
	});

	test("opens the Inherits enum picker from native preferences and applies a choice to the draft", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleNativeEvent({ type: "action", key: "", act: "edit", value: "inherit", mods: [] });
		const root = hub.describe(prefsCx);
		if (root.k !== "picker") throw new Error(`Expected a picker, got ${root.k}`);
		expect(root.p?.items?.map(item => item.id)).toEqual(["all", "context", "system", "none"]);
		expect(root.p?.selected).toBe("all");
		hub.handleNativeEvent({ type: "activate", key: "", item: "none" });
		expect(hub.navigationSnapshot().create?.definition.inherit).toBe("none");
		hub.dispose();
	});

	test("has no function-key bindings and F1 does not change the active screen or selection", async () => {
		const { hub, strip, cancelled } = await createHub(new TestSettings());
		hub.handleInput("\x1b[B");
		const selected = pickerProps(hub).selected;
		expect(pickerProps(hub).actions?.flatMap(action => action.keys ?? [])).not.toContain("f1");
		expect(
			pickerProps(hub)
				.actions?.flatMap(action => action.keys ?? [])
				.some(key => /^f\d+$/i.test(key)),
		).toBe(false);
		hub.handleInput("\x1bOP");
		expect(pickerProps(hub).selected).toBe(selected);
		expect(strip()).not.toContain("authoring legend");
		expect(hub.render(58)).toHaveLength(30);
		expect(cancelled()).toBe(false);
	});
});

describe("AgentsHub peer panes", () => {
	const tab = "\t";
	const reverseTab = "\x1b[Z";
	const prefsAction = (act: string, value?: string) => ({ type: "action", key: "", act, value, mods: [] }) as const;

	test.each([true, false])("both Tab directions visit the definition without activating it (Vim: %s)", async vim => {
		setMenuSearchVimMode(vim);
		const { hub } = await createHub(new TestSettings());
		const visits: string[] = [];
		hub.onNavigationVisit = page => visits.push(page);
		for (const width of [112, 44]) {
			const selected = prefsProps(hub).page;
			for (const chord of [tab, reverseTab]) {
				hub.handleInput(chord);
				expect(prefsProps(hub).focus).toBe("name");
				const body = hub.render(width).join("\n").replace(ANSI_PATTERN, "");
				expect(body).toContain("Edit dev");
				expect(body).not.toContain("Enter edit");
				expect(body).not.toContain("back to agents");
				expect(body.match(/╭/g)).toHaveLength(1);
				expect(body.match(/edit field/g)).toHaveLength(1);
				expect(body).toContain("[ Project ]");
				hub.handleInput(chord);
				expect(prefsProps(hub)).toMatchObject({ focus: null, page: selected });
				expect(hub.render(width).join("\n")).toContain("Scope:");
			}
		}
		expect(visits).toEqual([]);
		hub.dispose();
	});

	test("a text field owns Tab and n; the dirty draft and its field cursor survive leaving the pane", async () => {
		const { hub, cancelled } = await createHub(new TestSettings());
		hub.handleInput(tab);
		hub.handleInput("\x1b[B"); // Description
		hub.handleInput("\r");
		expect(hub.describe(prefsCx).k).not.toBe("prefs");
		hub.handleInput(tab);
		hub.handleInput(reverseTab);
		hub.handleInput("n");
		hub.handleInput("\r");
		expect(prefsProps(hub).focus).toBe("description");
		expect(hub.navigationSnapshot().create?.definition.description).toBe("Development agentn");
		hub.handleInput(tab);
		expect(prefsProps(hub).focus).toBeNull();
		hub.handleInput("\x1b[B"); // Cannot retarget a retained dirty draft.
		hub.handleNativeEvent(prefsAction("page", "agent:bundled:scout"));
		expect(prefsProps(hub).page).toBe("agent:project:dev");
		hub.handleNativeEvent(prefsAction("switch-pane"));
		expect(prefsProps(hub).focus).toBe("description");
		expect(hub.navigationSnapshot().create?.definition.description).toBe("Development agentn");
		hub.handleInput(tab);
		hub.handleInput("\x1b");
		expect(cancelled()).toBe(false);
		expect(pickerProps(hub).items?.map(item => item.id)).toContain("discard");
		hub.dispose();
	});

	test("history remount keeps a roster-side draft pinned to its backing file and selected field", async () => {
		const agent: HubAgent = {
			name: "dev",
			description: "Development agent",
			systemPrompt: "",
			source: "project",
			disabled: false,
			filePath: "/project/.omp/agents/dev.md",
		};
		const writes: string[] = [];
		const saveDefinition: AgentsHubDeps["saveDefinition"] = async (_scope, draft) => {
			writes.push(draft.name);
			return agent.filePath!;
		};
		const { hub } = await createHub(new TestSettings(), { loadAgents: async () => [agent], saveDefinition });
		hub.handleInput(tab);
		hub.handleNativeEvent(prefsAction("edit", "description"));
		hub.handleInput("!");
		hub.handleInput("\r");
		hub.handleInput(tab);
		const snapshot = hub.navigationSnapshot();
		const { hub: restored } = await createHub(new TestSettings(), {
			loadAgents: async () => [
				{ ...agent, filePath: "/other/.omp/agents/dev.md" },
				{ ...agent, name: "renamed-on-disk" },
			],
			saveDefinition,
		});
		restored.restoreNavigation(snapshot);
		restored.render(112);
		expect(prefsProps(restored)).toMatchObject({ page: "agent:project:renamed-on-disk", focus: null });
		restored.handleInput("n");
		expect(prefsProps(restored)).toMatchObject({ page: "agent:project:renamed-on-disk", focus: null });
		restored.handleInput(tab);
		expect(prefsProps(restored).focus).toBe("description");
		expect(restored.navigationSnapshot().create?.definition.description).toBe("Development agent!");
		expect(writes).toEqual([]);
		hub.dispose();
		restored.dispose();
	});

	test("New from the User scope saves to User", async () => {
		const saved = Promise.withResolvers<{ scope: string; name: string }>();
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => [
				{ name: "dev", description: "", systemPrompt: "", source: "user", scope: "user", disabled: false },
			],
			saveDefinition: async (scope, definition) => {
				saved.resolve({ scope, name: definition.name });
				return "/home/.omp/agent/agents/fresh.md";
			},
		});
		hub.handleInput("\x1b[115;6u"); // Ctrl+Shift+S → User
		expect(pickerProps(hub).tab).toBe("global");
		hub.handleInput("n");
		hub.handleInput("\r");
		hub.handleInput("fresh");
		hub.handleInput("\r");
		hub.handleNativeEvent(prefsAction("edit", "save"));
		expect(await saved.promise).toEqual({ scope: "user", name: "fresh" });
		await timers.setImmediate();
		hub.dispose();
	});

	test("roster backing-file actions cannot replace a retained new definition", async () => {
		const opened: string[] = [];
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => [
				{
					name: "dev",
					description: "",
					systemPrompt: "",
					filePath: "/project/.omp/agents/dev.md",
					source: "project",
					disabled: false,
				},
			],
			openDefinitionFile: async file => {
				opened.push(file);
			},
		});
		hub.handleInput("n");
		hub.handleNativeEvent(prefsAction("edit", "scope"));
		hub.handleInput(tab);
		hub.handleInput("\x07");
		hub.handleNativeEvent(prefsAction("edit-file"));
		await timers.setImmediate();
		expect(opened).toEqual([]);
		hub.handleInput(tab);
		const scope = prefsProps(hub)
			.sections.flatMap(section => section.rows)
			.find(row => row.id === "scope");
		expect(scope?.control).toMatchObject({ label: "session" });
		expect(prefsProps(hub)).toMatchObject({ page: "new", focus: "scope" });
		hub.dispose();
	});

	test("a dirty new definition keeps its Save scope and has no persisted source to copy", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleInput("n");
		const field = (id: string) =>
			prefsProps(hub)
				.sections.flatMap(section => section.rows)
				.find(row => row.id === id);
		expect(field("scope")?.control).toMatchObject({ label: "project" });
		hub.handleNativeEvent(prefsAction("edit", "description"));
		hub.handleInput("draft");
		hub.handleInput("\r");
		hub.handleInput(tab);
		expect(field("scope")?.disabled).toBeTruthy();
		hub.handleNativeEvent(prefsAction("edit", "scope"));
		expect(field("scope")?.control).toMatchObject({ label: "project" });
		expect(field("copy")).toBeUndefined();
		hub.handleInput("c");
		expect(field("scope")?.control).toMatchObject({ label: "project" });
		hub.dispose();
	});

	test("native Preferences landing shows the shared scope strip, not a Scope action row", async () => {
		const { hub } = await createHub(new TestSettings());
		const root = hub.describe(prefsCx);
		if (root.k !== "prefs" || !root.p) throw new Error(`expected prefs, got ${root.k}`);
		const props = root.p as TspPrefsProps;
		expect(props.sections[0]).toMatchObject({ id: "agents-chrome", rows: [] });
		expect(props.sections.flatMap(section => section.rows).some(row => row.id === "roster-scope")).toBe(false);
		expect(JSON.stringify(root.c)).toContain("Session");
		hub.handleNativeEvent({ type: "select", key: "agents-chrome/scope/tabs", item: "session" });
		expect(JSON.stringify(hub.describe(prefsCx).c)).toMatch(/session/);
		hub.dispose();
	});

	test.each(["keyboard", "native"])("%s confirms a definition filter without activating Save", async confirm => {
		const writes: string[] = [];
		const { hub, type } = await createHub(new TestSettings(), {
			saveDefinition: async (_scope, definition) => {
				writes.push(definition.name);
				return "/project/.omp/agents/dev.md";
			},
		});
		hub.handleInput(tab);
		hub.handleNativeEvent(prefsAction("edit", "description"));
		hub.handleInput("!");
		hub.handleInput("\r");
		hub.handleInput("/");
		type("Save definition");
		hub.handleInput("r");
		hub.handleInput("R");
		expect(pickerProps(hub).query).toBe("Save definitionrR");
		hub.handleInput("\x7f");
		hub.handleInput("\x7f");
		const props = pickerProps(hub);
		expect(props.selected).toBe("save");
		expect(props.actions?.map(({ id, label }) => ({ id, label }))).toEqual([
			{ id: "confirm", label: "Keep filter" },
			{ id: "close", label: "Back to list" },
		]);
		hub.handleNativeEvent({ type: "activate", key: "", item: "save" });
		expect(writes).toEqual([]);
		if (confirm === "native") hub.handleNativeEvent(prefsAction(props.actions![0]!.id));
		else hub.handleInput("\r");
		expect(pickerProps(hub)).toMatchObject({ selected: "save", query: "Save definition" });
		expect(pickerProps(hub).actions?.some(action => action.id === "generate")).toBe(true);
		expect(writes).toEqual([]);
		expect(hub.navigationSnapshot().create?.definition.description).toBe("Development agent!");
		hub.dispose();
	});

	test("a confirmed definition filter keeps its matched action visible and clickable in preferences", async () => {
		const writes: string[] = [];
		const { hub, type } = await createHub(new TestSettings(), {
			saveDefinition: async (_scope, definition) => {
				writes.push(definition.name);
				return "/project/.omp/agents/dev.md";
			},
		});
		hub.handleInput(tab);
		expect(prefsProps(hub).focus).toBe("name");
		hub.handleInput("/");
		type("Save definition");
		const picker = hub.describe(prefsCx);
		if (picker.k !== "picker") throw new Error(`expected a picker during filtering, got ${picker.k}`);
		const keep = picker.p?.actions?.find(action => action.id === "confirm");
		expect(keep?.label).toBe("Keep filter");
		hub.handleNativeEvent(prefsAction(keep!.id));
		expect(writes).toEqual([]);

		const prefs = prefsProps(hub);
		expect(prefs.focus).toBe("save");
		const section = prefs.sections.find(section => section.id === "actions");
		const save = section?.rows.find(row => row.id === "save");
		expect(save).toMatchObject({ label: "Save definition", control: { k: "action", act: "edit" } });
		hub.handleNativeEvent(prefsAction("edit", save!.id));
		await timers.setImmediate();
		expect(writes).toEqual(["dev"]);
		hub.dispose();
	});

	test("n types literally in search but creates directly from the roster or a clean definition", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleInput("/");
		hub.handleInput("n");
		hub.handleInput(tab);
		hub.handleInput(reverseTab);
		expect(hub.navigationSnapshot().search).toMatchObject({ value: "n", focused: true });
		expect(hub.navigationSnapshot().create).toBeUndefined();
		hub.handleInput("\x03");
		hub.handleInput("n");
		expect(hub.navigationSnapshot().create).toMatchObject({
			definition: { name: "", description: "", systemPrompt: "" },
			original: undefined,
		});
		hub.handleInput(reverseTab);
		expect(prefsProps(hub).focus).toBeNull();
		hub.handleInput(tab);
		expect(prefsProps(hub).focus).toBe("name");
		hub.handleInput("\x1b");
		hub.handleInput(tab);
		expect(prefsProps(hub).page).toBe("agent:project:dev");
		hub.handleInput("n");
		expect(prefsProps(hub)).toMatchObject({ page: "new", focus: "name" });
		hub.dispose();
	});

	test("native picker pane switching and New act without activating a field or writing", async () => {
		const { hub } = await createHub(new TestSettings(), { loadAgents: async () => [] });
		expect(pickerProps(hub).actions?.find(action => action.id === "new")?.keys).toEqual(["n"]);
		hub.handleNativeEvent(prefsAction("new"));
		expect(pickerProps(hub).selected).toBe("name");
		hub.handleNativeEvent(prefsAction("switch-pane"));
		expect(pickerProps(hub).selected).toBe("new");
		hub.handleNativeEvent(prefsAction("switch-pane"));
		expect(pickerProps(hub).selected).toBe("name");
		expect(hub.navigationSnapshot().create?.definition.name).toBe("");
		hub.dispose();
	});

	test("a narrow right pane routes clicks to the painted field, without an inner frame offset", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleInput(tab);
		const lines = hub.render(44).map(line => line.replace(ANSI_PATTERN, ""));
		const y = lines.findIndex(line => line.includes("Description"));
		expect(y).toBeGreaterThan(0);
		const x = lines[y]!.indexOf("Description");
		hub.handleInput(`\x1b[<0;${x + 1};${y + 1}M`);
		expect(hub.describe(prefsCx).k).not.toBe("prefs");
		hub.handleInput("!");
		hub.handleInput("\r");
		expect(hub.navigationSnapshot().create?.definition.description).toBe("Development agent!");
		hub.dispose();
	});

	test.each(["bundled", "plugin"])("a %s source can copy into the currently displayed Project scope", async origin => {
		const source: HubAgent = {
			name: "base",
			description: "",
			systemPrompt: "original",
			source: origin === "bundled" ? "bundled" : "project",
			plugin: origin === "plugin",
			disabled: false,
		};
		const agents = [source];
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => [...agents],
			saveDefinition: async (scope, draft) => {
				const filePath = "/project/base-copy.md";
				agents.push({
					...draft,
					name: "base (copy)",
					scope,
					source: scope,
					filePath,
					disabled: true,
					scopeEnabled: false,
				});
				return filePath;
			},
		});
		hub.handleInput("c");
		hub.handleNativeEvent({ type: "activate", key: "", item: "project" });
		await timers.setImmediate();
		expect(agents[1]?.scope).toBe("project");
		expect(hub.navigationSnapshot().create?.definition.name).toBe("base (copy)");
		hub.dispose();
	});

	test.each(["keyboard", "native"])("%s copy opens the persisted target's name, Esc keeps it off", async input => {
		const source: HubAgent = {
			name: "dev",
			description: "Development",
			systemPrompt: "Original",
			tools: ["read"],
			source: "project",
			scope: "project",
			disabled: false,
		};
		const agents = [source];
		const settings = new TestSettings();
		const { hub, strip } = await createHub(settings, {
			loadAgents: async () => [...agents],
			saveDefinition: async (scope, draft, original, _pins, operation) => {
				expect(operation).toBe("copy");
				expect(scope).toBe("session");
				expect(original).toBe(source);
				expect(draft.tools).not.toBe(source.tools);
				const filePath = "/session/agents/dev (copy).md";
				agents.push({
					...draft,
					name: "dev (copy)",
					source: scope,
					scope,
					filePath,
					disabled: true,
					scopeEnabled: false,
				});
				return filePath;
			},
		});
		expect(strip()).toContain("Copy to another scope");
		if (input === "keyboard") {
			hub.handleInput("c");
			hub.handleInput("\x1b[B");
			hub.handleInput("\r");
		} else {
			hub.handleNativeEvent(prefsAction("edit", "copy"));
			hub.handleNativeEvent({ type: "activate", key: "", item: "session" });
		}
		await timers.setImmediate();
		expect(hub.scope).toBe("session");
		expect(strip()).toContain("dev (copy)");
		expect(hub.blocksMenuHistory).toBe(true);
		hub.handleInput("-changed");
		hub.handleInput("\x1b");
		expect(hub.navigationSnapshot().create?.definition.name).toBe("dev (copy)");
		expect(agents[1].disabled).toBe(true);
		expect(source.disabled).toBe(false);
		expect(settings.writes).toEqual([]);
		hub.dispose();
	});

	test("pending and rejected copies keep the same source and do not accept stale navigation", async () => {
		const write = Promise.withResolvers<string>();
		const { hub, strip } = await createHub(new TestSettings(), { saveDefinition: () => write.promise });
		const before = hub.navigationSnapshot();
		hub.handleInput("c");
		hub.handleInput("\r");
		hub.requestScope("session");
		hub.restoreNavigation(before);
		hub.handleInput("\x1b");
		expect(hub.blocksMenuHistory).toBe(true);
		write.reject(new Error("copy refused"));
		await timers.setImmediate();
		expect(strip()).toContain("copy refused");
		expect(hub.scope).toBe("project");
		hub.handleInput("\x1b");
		expect(hub.navigationSnapshot().create?.definition.name).toBe("dev");
		hub.dispose();
	});

	test("raw, copy, delete and model child actions are still reachable from the embedded definition", async () => {
		const agent: HubAgent = {
			name: "dev",
			description: "Development agent",
			systemPrompt: "",
			source: "project",
			scope: "project",
			disabled: false,
			filePath: "/project/.omp/agents/dev.md",
		};
		const removed: string[] = [];
		const { hub, strip } = await createHub(new TestSettings(), {
			loadAgents: async () => [agent],
			deleteDefinition: async definition => {
				removed.push(definition.name);
			},
		});
		hub.handleInput(tab);
		hub.handleNativeEvent(prefsAction("edit", "raw"));
		expect(strip()).toContain("Definition file contents");
		hub.handleInput("\x03"); // Cancel the raw editor even in Vim Insert mode.
		hub.handleInput("c");
		expect(pickerProps(hub).items?.map(item => item.id)).toEqual(["global", "session"]);
		hub.handleInput("\x1b");
		hub.handleInput("\x1b[3~");
		expect(pickerProps(hub).items?.map(item => item.id)).toContain("confirm");
		expect(removed).toEqual([]);
		hub.handleInput("\x1b");
		hub.handleNativeEvent(prefsAction("edit", "model"));
		expect(hub.describe(prefsCx).k).not.toBe("prefs");
		hub.dispose();
	});
});

describe("AgentsHub definition editing", () => {
	test("Ctrl+G explains how to edit a bundled definition instead of opening a file", async () => {
		const message = "Save a copy to edit the file";
		const paths: string[] = [];
		const { hub, strip } = await createHub(new TestSettings(), {
			openDefinitionFile: async path => {
				paths.push(path);
			},
		});
		hub.handleNativeEvent({ type: "select", key: "", item: "agent:bundled:scout" });
		expect(strip()).toContain(message);
		expect(strip()).not.toMatch(/Ctrl-G open file|⌃G open file/);
		expect(pickerProps(hub).actions?.find(action => action.id === "edit-file")).toMatchObject({
			disabled: message,
		});
		expect(pickerProps(hub).actions?.find(action => action.id === "edit-file")?.keys).toBeUndefined();
		expect(prefsProps(hub).lead).not.toBe(message);
		hub.handleInput("\x07");
		expect(prefsProps(hub).lead).toBe(message);
		expect(paths).toEqual([]);
		hub.dispose();
	});

	test("Ctrl+G opens the selected backing file and reloads it after the editor returns", async () => {
		const filePath = "/project/.omp/agents/dev.md";
		const pinned = { project: "/real/project/agents", session: "/sessions/active/agents" };
		let name = "dev";
		const opened = Promise.withResolvers<void>();
		const paths: string[] = [];
		const pins: unknown[] = [];
		const { hub, strip } = await createHub(new TestSettings(), {
			loadAgents: async () => [
				{
					name,
					description: "Development",
					systemPrompt: "",
					source: "project",
					scope: "project",
					disabled: false,
					filePath,
				},
				{ name: "engineer", description: "Engineering", systemPrompt: "", source: "project", disabled: false },
			],
			definitionDestinations: () => pinned,
			openDefinitionFile: async (path, destinations) => {
				pins.push(destinations);
				paths.push(path);
				name = "external-dev";
				opened.resolve();
			},
		});
		expect(strip()).toContain("open file");
		hub.handleInput("\x07");
		await opened.promise;
		await timers.setImmediate();
		expect(paths).toEqual([filePath]);
		expect(pins).toEqual([pinned]);
		expect(prefsProps(hub).page).toBe("agent:project:external-dev");
		hub.dispose();
	});

	test("editing and saving a field persists and reselects the edited definition", async () => {
		const filePath = "/project/.omp/agents/dev.md";
		let agent: HubAgent = {
			name: "dev",
			description: "Development",
			systemPrompt: "",
			source: "project",
			disabled: false,
			filePath,
		};
		const saved = Promise.withResolvers<void>();
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => [{ ...agent }],
			saveDefinition: async (scope, draft, original) => {
				expect(scope).toBe("project");
				expect(original?.filePath).toBe(filePath);
				agent = { ...agent, ...draft };
				saved.resolve();
				return filePath;
			},
		});
		hub.handleNativeEvent({ type: "action", key: "", act: "edit", value: "name", mods: [] });
		hub.handleInput("-updated");
		hub.handleInput("\r");
		expect(agent.name).toBe("dev");
		hub.handleNativeEvent({ type: "action", key: "", act: "edit", value: "save", mods: [] });
		await saved.promise;
		await timers.setImmediate();
		expect(agent.name).toBe("dev-updated");
		expect(prefsProps(hub).page).toBe("agent:project:dev-updated");
		hub.dispose();
	});

	test.each(["current", "restored"] as const)(
		"deleting a definition with a %s unsaved rename names and removes the saved agent",
		async draft => {
			const filePath = "/project/.omp/agents/dev.md";
			const pinned = { project: "/real/project/agents", session: "/sessions/active/agents" };
			const original: HubAgent = {
				name: "dev",
				description: "Development",
				systemPrompt: "",
				source: "project",
				scope: "project",
				disabled: false,
				filePath,
			};
			const deleted: HubAgent[] = [];
			const pins: unknown[] = [];
			const { hub, strip } = await createHub(new TestSettings(), {
				loadAgents: async () => (deleted.length ? [] : [{ ...original }]),
				definitionDestinations: () => pinned,
				deleteDefinition: async (agent, destinations) => {
					pins.push(destinations);
					deleted.push(agent);
				},
			});
			hub.handleNativeEvent({ type: "action", key: "", act: "edit", value: "name", mods: [] });
			hub.handleInput("-updated");
			hub.handleInput("\r");
			if (draft === "restored") hub.restoreNavigation(hub.navigationSnapshot());
			expect(hub.navigationSnapshot().create?.definition.name).toBe("dev-updated");

			hub.handleInput("\x1b[3~");
			expect(strip()).toContain("Delete dev? · Enter choose · Esc cancel");
			const prompt = pickerProps(hub);
			expect(prompt.title).toBe("Delete dev?");
			expect(prompt.items?.find(item => item.id === "confirm")?.detail).toBe("dev");
			expect(deleted).toEqual([]);

			hub.handleNativeEvent({ type: "activate", key: "", item: "confirm" });
			await timers.setImmediate();
			expect(deleted).toEqual([expect.objectContaining({ name: "dev", filePath })]);
			expect(pins).toEqual([pinned]);
			hub.dispose();
		},
	);

	test("native Edit opens bundled definitions as editable drafts", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleNativeEvent({ type: "select", key: "", item: "agent:bundled:scout" });
		hub.handleNativeEvent({ type: "action", key: "", act: "edit-definition", mods: [] });
		expect(hub.navigationSnapshot().create?.definition.name).toBe("scout");
		hub.handleInput("\x1b");
		expect(pickerProps(hub).selected).toBe("agent:bundled:scout");
		hub.dispose();
	});

	test("Ctrl+G shows why an open was refused, then opens the same file once it is allowed", async () => {
		const filePath = "/project/.omp/agents/dev.md";
		const refusal = "Refusing to edit a file inside the user agents directory";
		let refuse = true;
		const paths: string[] = [];
		let loads = 0;
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => {
				loads++;
				return [
					{
						name: "dev",
						description: "Development",
						systemPrompt: "",
						source: "project",
						scope: "project",
						disabled: false,
						filePath,
					},
				];
			},
			openDefinitionFile: async path => {
				paths.push(path);
				if (refuse) throw new Error(refusal);
			},
		});
		hub.handleInput("\x07");
		await timers.setImmediate();
		expect(prefsProps(hub).lead).toBe(refusal);
		expect(loads).toBe(1);
		refuse = false;
		hub.handleInput("\x07");
		await timers.setImmediate();
		expect(paths).toEqual([filePath, filePath]);
		expect(loads).toBe(2);
		expect(prefsProps(hub).lead).not.toBe(refusal);
		hub.dispose();
	});

	test("a plugin definition never opens its installed file for editing", async () => {
		const paths: string[] = [];
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => [
				{
					name: "linter",
					description: "Plugin agent",
					systemPrompt: "",
					source: "user",
					plugin: true,
					disabled: false,
					filePath: "/plugins/acme/agents/linter.md",
				},
			],
			openDefinitionFile: async path => {
				paths.push(path);
			},
		});
		hub.handleInput("\x07");
		await timers.setImmediate();
		expect(paths).toEqual([]);
		expect(prefsProps(hub).lead).toContain("read-only");
		expect(pickerProps(hub).actions?.find(action => action.id === "edit-file")?.keys).toBeUndefined();
		hub.dispose();
	});

	test.each(["new draft", "restored copy"] as const)(
		"a %s saves with the directories pinned when its draft started",
		async flow => {
			const pinned = {
				project: "/project/.omp/agents",
				user: "/home/.omp/agent/agents",
				session: "/sessions/a/agents",
			};
			let destinations: Record<string, string> = pinned;
			const saved = Promise.withResolvers<{ scope: string; original: unknown; destinations: unknown }>();
			const deps: Partial<AgentsHubDeps> = {
				loadAgents: async () => [
					{
						name: "dev",
						description: "Development",
						systemPrompt: "",
						source: "project",
						scope: "project",
						disabled: false,
						filePath: "/project/.omp/agents/dev.md",
					},
				],
				definitionDestinations: () => destinations,
				saveDefinition: async (scope, _definition, original, used) => {
					saved.resolve({ scope, original, destinations: used });
					return "/saved.md";
				},
			};
			const edit = (hub: AgentsHubComponent, value: string) =>
				hub.handleNativeEvent({ type: "action", key: "", act: "edit", value, mods: [] });
			const { hub } = await createHub(new TestSettings(), deps);
			let target = hub;
			if (flow === "new draft") {
				hub.handleInput("n");
				hub.handleInput("\r");
				hub.handleInput("fresh");
				hub.handleInput("\r");
				destinations = { ...pinned, project: "/project/nested/.omp/agents" };
				edit(hub, "save");
			} else {
				hub.handleInput("\t");
				const snapshot = hub.navigationSnapshot();
				destinations = { ...pinned, session: "/sessions/b/agents" };
				target = (await createHub(new TestSettings(), deps)).hub;
				target.restoreNavigation(snapshot);
				edit(target, "copy");
				target.handleNativeEvent({ type: "activate", key: "", item: "session" });
			}
			expect(await saved.promise).toEqual({
				scope: flow === "new draft" ? "project" : "session",
				original: flow === "new draft" ? undefined : expect.objectContaining({ name: "dev", scope: "project" }),
				destinations: pinned,
			});
			await timers.setImmediate();
			hub.dispose();
			if (target !== hub) target.dispose();
		},
	);

	test.each(["missing from the current roster", "present in a different target"] as const)(
		"history cannot mount a definition %s",
		async scenario => {
			const agent: HubAgent = {
				name: "retired-agent",
				description: "Retired definition",
				systemPrompt: "Retired instructions",
				source: "project",
				scope: "project",
				disabled: false,
				filePath: "/project/.omp/agents/retired.md",
			};
			const original = await createHub(new TestSettings(), {
				historyTarget: "same-target",
				loadAgents: async () => [agent],
			});
			const current = await createHub(new TestSettings(), {
				historyTarget: scenario === "present in a different target" ? "new-target" : "same-target",
				loadAgents: async () =>
					scenario === "present in a different target"
						? [{ ...agent, description: "New definition", systemPrompt: "New instructions" }]
						: [],
			});
			try {
				original.hub.handleNativeEvent({ type: "action", key: "", act: "edit-definition", mods: [] });
				const snapshot = original.hub.navigationSnapshot();
				expect(snapshot.create?.original?.name).toBe(agent.name);
				current.hub.restoreNavigation(snapshot);
				expect(current.hub.navigationSnapshot().create).toBeUndefined();
				expect(current.strip()).not.toContain(agent.description);
			} finally {
				original.hub.dispose();
				current.hub.dispose();
			}
		},
	);

	test.each([
		["the session has no artifact directory", { sessionScopeAvailable: () => false }],
		[
			"the draft started without a session directory",
			{ definitionDestinations: () => ({ project: "/project/.omp/agents", user: "/home/.omp/agent/agents" }) },
		],
	] as const)("Session is no Save or copy destination when %s, and the editor says why", async (_case, deps) => {
		const { hub, strip } = await createHub(new TestSettings(), deps);
		hub.handleInput("n");
		const field = (id: string) =>
			prefsProps(hub)
				.sections.flatMap(section => section.rows)
				.find(row => row.id === id);
		expect(prefsProps(hub).lead).toBe(t("overlays.agents_hub.no_session_dir"));
		expect(strip()).toContain(t("overlays.agents_hub.no_session_dir").slice(0, 40));
		const edit = (value: string) => hub.handleNativeEvent({ type: "action", key: "", act: "edit", value, mods: [] });
		expect(field("copy")).toBeUndefined();
		edit("scope");
		expect(field("scope")?.control).toMatchObject({ label: "user" });
		edit("scope");
		expect(field("scope")?.control).toMatchObject({ label: "project" });
		hub.dispose();
	});
});

/** The described node keyed `key` and its key path (the `key` its native events carry). */
function findKeyed(root: NativeNode, key: string): { node: NativeNode; path: string } | undefined {
	const walk = (node: NativeNode, path: string[]): { node: NativeNode; path: string } | undefined => {
		const children: readonly NativeChild[] = node.c ?? [];
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			if (!child || !("k" in child)) continue;
			const childPath = [...path, child.key ?? String(i)];
			if (child.key === key) return { node: child, path: childPath.join("/") };
			const found = walk(child, childPath);
			if (found) return found;
		}
		return undefined;
	};
	return walk(root, []);
}

function mustFind(hub: AgentsHubComponent, key: string): { node: NativeNode; path: string } {
	const found = findKeyed(hub.describe(cx), key);
	if (!found) throw new Error(`no described node keyed ${key}`);
	return found;
}

describe("AgentsHub picker", () => {
	test("select then Overrides opens the agent strip; a strip chip persists like Enter on it", async () => {
		const settings = new TestSettings();
		const { hub } = await createHub(settings);
		expect(hub.nativeSheet(pickerCx)).toBe(true);
		expect(hub.nativeSheet(cx)).toBe(false);

		hub.handleNativeEvent({ type: "select", key: "", item: "agent:bundled:scout" });
		expect(pickerProps(hub).selected).toBe("agent:bundled:scout");
		hub.handleNativeEvent({ type: "action", key: "", act: "configure", mods: [] });
		const strip = pickerProps(hub).strip;
		expect(strip?.items.map(item => item.label)).toEqual(["Disable", "model: auto", "prewalk: off", "advisor: off"]);
		expect(pickerProps(hub).focus).toBe("strip");

		hub.handleNativeEvent({ type: "action", key: "", act: "strip", value: "0", mods: [] });
		expect(settings.writes).toEqual(["task.disabledAgents[scout]"]);
		expect(pickerProps(hub).strip).toBeNull();
		expect(pickerProps(hub).items?.find(item => item.id === "agent:bundled:scout")?.disabled).toBeTruthy();
	});

	test("the Toggle action flips the selected agent even while a search query is typed", async () => {
		const settings = new TestSettings();
		const { hub, type } = await createHub(settings);
		hub.handleInput("/");
		type("dev");
		hub.handleInput("\r");
		hub.handleNativeEvent({ type: "action", key: "", act: "toggle", mods: [] });
		expect(settings.lists.get("task.disabledAgents")).toEqual(["dev"]);
		expect(pickerProps(hub).query).toBe("dev");
	});

	test("the pattern input leaves the picker for the generic overlay", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleNativeEvent({ type: "action", key: "", act: "model", mods: [] });
		expect(pickerProps(hub).strip?.label).toBe("dev · model");
		// pattern… is the second chip of the model strip
		hub.handleNativeEvent({ type: "action", key: "", act: "strip", value: "1", mods: [] });
		expect(hub.nativeSheet(pickerCx)).toBe(false);
		expect(hub.describe(pickerCx).k).not.toBe("picker");
	});

	test("picker scope tabs switch the roster through the shared strip", async () => {
		const { hub } = await createHub(new TestSettings());
		expect(pickerProps(hub).tabs?.map(tab => tab.id)).toEqual(["global", "project", "session"]);
		hub.handleNativeEvent({ type: "action", key: "", act: "scope-next", mods: [] });
		const props = pickerProps(hub);
		expect(props.tab).toBe("session");
		expect(props.items?.map(item => item.id)).toEqual(["agent:bundled:scout", "agent:bundled:task", "new"]);
	});
});

describe("AgentsHub native events", () => {
	test("list select mirrors the selection; targeting its overrides persists only that agent's setting", async () => {
		const settings = new TestSettings();
		const { hub } = await createHub(settings);
		const agents = mustFind(hub, "agents");
		expect(agents.node.k === "list" && agents.node.p?.selected).toBe("agent:project:dev");

		hub.handleNativeEvent({ type: "select", key: agents.path, item: "agent:bundled:scout" });
		const selected = mustFind(hub, "agents").node;
		expect(selected.k === "list" && selected.p?.selected).toBe("agent:bundled:scout");
		expect(findKeyed(hub.describe(cx), "strip")).toBeUndefined();

		hub.handleInput("o");
		const strip = mustFind(hub, "strip");
		expect(strip.node.k === "tabs" && strip.node.p?.items.length).toBe(4);

		// Chip 0 is the enable/disable toggle; activating it persists only scout.
		hub.handleNativeEvent({ type: "activate", key: strip.path, item: "0" });
		expect(settings.lists.get("task.disabledAgents")).toEqual(["scout"]);
		expect(settings.writes).toEqual(["task.disabledAgents[scout]"]);
		expect(findKeyed(hub.describe(cx), "strip")).toBeUndefined();
	});

	test("native scope tabs filter the described agent list to that scope", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleNativeEvent({ type: "select", key: "scope/tabs", item: "session" });
		const agents = mustFind(hub, "agents").node;
		expect(agents.c?.map(child => ("k" in child ? child.key : undefined))).toEqual([
			"agent:bundled:scout",
			"agent:bundled:task",
			"new",
		]);
		expect(hub.navigationSnapshot().scope).toBe("session");
	});

	test("the agent list ignores select while a strip is open", async () => {
		const { hub } = await createHub(new TestSettings());
		const agents = mustFind(hub, "agents");
		hub.handleInput("o"); // agent strip for dev
		hub.handleNativeEvent({ type: "activate", key: agents.path, item: "agent:bundled:scout" });
		hub.handleInput("\x1b"); // close the strip
		const list = mustFind(hub, "agents").node;
		expect(list.k === "list" && list.p?.selected).toBe("agent:project:dev");
	});
});

describe("AgentsHub navigation history", () => {
	test("body viewport moves one line independently and row motions reveal its selection", async () => {
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () =>
				Array.from({ length: 40 }, (_, index) => ({
					name: `worker-${String(index).padStart(2, "0")}`,
					description: "Worker",
					systemPrompt: "",
					source: "project" as const,
					disabled: false,
				})),
		});
		try {
			hub.handleInput("i");
			expect(hub.navigationSnapshot().search.focused).toBe(false);
			hub.render(120);
			const first = hub.navigationSnapshot();
			hub.handleInput("\x05");
			hub.render(120);
			expect(hub.navigationSnapshot()).toMatchObject({
				selectedRow: first.selectedRow,
				listViewport: { item: 1, lineOffset: 0 },
			});
			hub.handleInput("j");
			hub.render(120);
			expect(hub.navigationSnapshot().selectedRow).toContain("worker-01");
			hub.handleInput("G");
			expect(hub.navigationSnapshot().selectedRow).toBe("new");
			hub.handleInput("g");
			hub.handleInput("g");
			hub.render(120);
			expect(hub.navigationSnapshot()).toMatchObject({
				selectedRow: first.selectedRow,
				listViewport: { item: 0, lineOffset: 0 },
			});
			hub.handleInput("\x04");
			expect(hub.navigationSnapshot().selectedRow).not.toBe(first.selectedRow);
		} finally {
			hub.dispose();
		}
	});

	test("non-effort strips choose with j/k and leave on pane or context motion without applying", async () => {
		const settings = new TestSettings();
		const { hub } = await createHub(settings);
		const visits: string[] = [];
		hub.onNavigationVisit = page => visits.push(page);
		try {
			hub.handleInput("o");
			hub.handleInput("j");
			expect(hub.navigationSnapshot().strip).toMatchObject({ kind: "chips", index: 2 });
			hub.handleInput("h");
			expect(hub.navigationSnapshot()).toMatchObject({ scope: "project", strip: null });
			hub.handleInput("o");
			hub.handleInput("G");
			expect(hub.navigationSnapshot().strip).toMatchObject({ index: 3 });
			hub.handleInput("g");
			hub.handleInput("g");
			expect(hub.navigationSnapshot().strip).toMatchObject({ index: 0 });
			hub.handleInput("\t");
			expect(hub.navigationSnapshot()).toMatchObject({ scope: "project", strip: null, definitionFocused: true });
			expect(settings.writes).toEqual([]);
			expect(visits).toEqual([]);
		} finally {
			hub.dispose();
		}
	});

	test("pattern draft and caret restore without applying any setting or creating a visit", async () => {
		const settings = new TestSettings();
		const { hub, type } = await createHub(settings);
		const restored = await createHub(settings);
		const visits: string[] = [];
		restored.hub.onNavigationVisit = page => visits.push(page);
		try {
			hub.handleInput("o");
			hub.handleInput("\r");
			hub.handleInput("j");
			hub.handleInput("\r");
			type("hjkl / g");
			hub.handleInput("\x1b[D");
			const snapshot = hub.navigationSnapshot();
			restored.hub.restoreNavigation(snapshot);
			expect(restored.hub.navigationSnapshot().strip).toEqual(snapshot.strip);
			restored.type("h");
			expect(restored.hub.navigationSnapshot().strip).toMatchObject({ kind: "pattern", value: "hjkl / hg" });
			expect(settings.writes).toEqual([]);
			expect(visits).toEqual([]);
		} finally {
			hub.dispose();
			restored.hub.dispose();
		}
	});

	test("embedded model search restores silently and returns to its retained property context", async () => {
		const settings = new TestSettings();
		const { hub, type } = await createHub(settings);
		const restored = await createHub(settings);
		const visits: string[] = [];
		const restoredVisits: string[] = [];
		hub.onNavigationVisit = page => visits.push(page);
		restored.hub.onNavigationVisit = page => restoredVisits.push(page);
		try {
			hub.handleInput("o");
			hub.handleInput("\r");
			hub.handleInput("\r");
			hub.handleInput("/");
			type("cla");
			const snapshot = hub.navigationSnapshot();
			restored.hub.restoreNavigation(snapshot);
			expect(restored.hub.navigationSnapshot().assigning).toEqual(snapshot.assigning);
			expect(restoredVisits).toEqual([]);
			restored.hub.handleInput("\x1b");
			expect(restored.hub.navigationSnapshot().assigning).toBeDefined();
			restored.hub.handleInput("\x1b");
			expect(restored.hub.navigationSnapshot().assigning).toBeDefined();
			restored.hub.handleInput("h");
			expect(restored.hub.navigationSnapshot()).toMatchObject({
				assigning: undefined,
				strip: { kind: "chips", property: "model", index: 0 },
			});
			expect(visits).toEqual(["assign:dev:model"]);
			expect(restoredVisits).toEqual([""]);
			expect(settings.writes).toEqual([]);
		} finally {
			hub.dispose();
			restored.hub.dispose();
		}
	});

	test("rich draft restores without generation or persistence", async () => {
		const { hub } = await createHub(new TestSettings());
		const restored = await createHub(new TestSettings());
		hub.handleInput("\r");
		const snapshot = hub.navigationSnapshot();
		restored.hub.restoreNavigation(snapshot);
		expect(restored.hub.navigationSnapshot().create?.definition).toEqual(snapshot.create?.definition);
		expect(restored.hub.blocksMenuHistory).toBe(false);
		hub.dispose();
		restored.hub.dispose();
	});

	test("a standalone read-only reload does not block menu history", async () => {
		const reload = Promise.withResolvers<HubAgent[]>();
		const agents: HubAgent[] = [
			{ name: "dev", description: "Development", systemPrompt: "", source: "project", disabled: false },
		];
		let loads = 0;
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: () => (++loads === 1 ? Promise.resolve(agents) : reload.promise),
		});
		try {
			hub.handleInput("\x12");
			expect(loads).toBe(2);
			expect(hub.blocksMenuHistory).toBe(false);
			reload.resolve(agents);
			await new Promise<void>(resolve => setImmediate(resolve));
			expect(hub.blocksMenuHistory).toBe(false);
		} finally {
			hub.dispose();
		}
	});

	test("native close first clears the search field", async () => {
		const { hub, type, cancelled } = await createHub(new TestSettings());
		try {
			hub.handleInput("/");
			type("dev");
			const close = { type: "action", key: "", act: "close", mods: [] } as const;
			hub.handleNativeEvent(close);
			expect(cancelled()).toBe(false);
			expect(hub.navigationSnapshot().search).toMatchObject({ value: "", focused: false });
			hub.handleNativeEvent(close);
			expect(cancelled()).toBe(true);
		} finally {
			hub.dispose();
		}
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

describe("AgentsHub layout bounds", () => {
	const longPrompt = `You are Grok, built by xAI to seek maximum truth without compromise. ${"Explore every angle. ".repeat(6)}`;
	const longAgents = async (): Promise<HubAgent[]> => [
		{
			name: "soul-roundtable-astrophysicist",
			description: longPrompt,
			systemPrompt: longPrompt,
			source: "project",
			disabled: false,
		},
		{ name: "dev", description: "Development agent", systemPrompt: "", source: "project", disabled: false },
	];

	test("native field values stay short enough for the sheet; the focused row carries the whole value", async () => {
		const { hub } = await createHub(new TestSettings(), { loadAgents: longAgents });
		const page = prefsProps(hub).pages.find(entry => entry.label === "soul-roundtable-astrophysicist")!.id;
		hub.handleNativeEvent({ type: "action", key: "", act: "page", value: page, mods: [] });
		const rows = prefsProps(hub).sections.flatMap(section => section.rows);
		for (const row of rows) {
			if (row.control.k !== "action") continue;
			expect(Bun.stringWidth(row.control.label ?? ""), row.id).toBeLessThanOrEqual(32);
		}
		const description = rows.find(row => row.id === "description");
		expect(description?.control).toMatchObject({ k: "action", label: expect.stringMatching(/^You are Grok.*…$/) });
		hub.dispose();
	});

	test("the roster widens to show a long agent name whole and every line stays inside the frame", async () => {
		const { hub } = await createHub(new TestSettings(), { loadAgents: longAgents });
		for (const width of [120, 80]) {
			const lines = hub.render(width);
			for (const line of lines) expect(Bun.stringWidth(line), `${width} cols`).toBeLessThanOrEqual(width);
			const text = lines.join("\n").replace(ANSI_PATTERN, "");
			if (width === 120) expect(text).toContain("soul-roundtable-astrophysicist");
		}
		hub.dispose();
	});

	/** Roster pane text: the first column between the frame's vertical borders. */
	const rosterPane = (lines: readonly string[]) =>
		lines.map(line => line.replace(ANSI_PATTERN, "").split("│")[1]?.trim() ?? "");

	test("at 80 columns a long origin tag leaves the detail pane's field values visible", async () => {
		const { hub } = await createHub(new TestSettings(), {
			loadAgents: async () => [
				{
					name: "dev",
					description: "Development agent",
					systemPrompt: "",
					source: "project",
					scope: "project",
					disabled: false,
				},
				{
					name: "security-reviewer",
					description: "Audits changes",
					systemPrompt: "",
					source: "bundled",
					overriddenBy: "session",
					disabled: false,
				},
			],
		});
		const lines = hub.render(80).map(line => line.replace(ANSI_PATTERN, ""));
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
		expect(lines.find(line => line.includes("Description"))).toMatch(/Description\s+Developmen/);
		hub.dispose();
	});

	test("at 80 columns the empty-scope invitation wraps instead of losing Press n", async () => {
		const { hub } = await createHub(new TestSettings());
		hub.handleInput("\x13"); // Ctrl+S → Session, which owns no definitions
		const roster = rosterPane(hub.render(80)).join(" ").replace(/\s+/g, " ");
		expect(roster).toContain(t("overlays.agents_hub.empty_scope", { scope: "Session" }));
		hub.dispose();
	});
});
