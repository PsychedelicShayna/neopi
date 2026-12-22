/** @jsxImportSource @oh-my-pi/pi-tui */
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { expect, test, vi } from "bun:test";
import { TSP_KINDS, type TspPickerProps, type TspPrefsProps } from "@oh-my-pi/pi-wire";
import { firstOfKind, fullscreenMenuView } from "../../../../src/modes/controllers/selector-views";
import { nativeShell } from "../../../helpers/native-shell";
import { mountLayer } from "../../../helpers/layer-terminal";
import { AuthorOverrideMemory } from "../../../../src/modes/view-model/overlays/author-generation";
import { Effort } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { UiEvent } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { ModelBrowserSource } from "../../../../src/modes/view-model/overlays/model-browser";
import {
	AgentsHub,
	type AgentsHubDeps,
	type AgentsHubHandle,
	type HubAgent,
} from "../../../../src/ui/overlays/pickers/agents-hub";
import { type Driver, pickerSuite } from "./harness";
import type { AgentsPosition } from "../../../../src/ui/overlays/pickers/agents-hub";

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
} as Parameters<typeof buildModel>[0]);

const SPEC = {
	name: "code-reviewer",
	description: "Use this agent when reviewing diffs for regressions and style",
	systemPrompt: `You review code.\n\n- Be strict\n- Be kind\n日本語 line\n${"long line ".repeat(30)}`,
};

function deps(variant: "normal" | "empty" | "error"): AgentsHubDeps {
	const agents = (): HubAgent[] => [
		{
			name: "dev",
			description: "Development agent",
			systemPrompt: "Do dev things",
			source: "project",
			scope: "project",
			disabled: false,
			filePath: "/home/u/.omp/agents/dev.md",
		},
		{
			name: "scout",
			description: "Read-only research with a very long description that overflows narrow panes 日本語",
			systemPrompt: "",
			source: "bundled",
			disabled: true,
			overrideModel: "anthropic/claude-sonnet-4-5",
		},
		{
			name: "task",
			description: "Generic task agent",
			systemPrompt: "",
			source: "bundled",
			disabled: false,
			advisorOverride: "on",
			prewalkOverride: "off",
		},
		{
			name: "ü-user",
			description: "User agent",
			systemPrompt: "Prompt",
			source: "user",
			scope: "user",
			disabled: false,
		},
	];
	const browserSource = {
		revision: 0,
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: [],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: (role: string) => ({ name: role, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	} as unknown as ModelBrowserSource;
	return {
		browserSource,
		loadAgents: async () => {
			if (variant === "error") throw new Error("agents dir unreadable");
			return variant === "empty" ? [] : agents();
		},
		getAvailableModels: () => [sonnet],
		effectiveModelPatterns: agent => (agent.overrideModel ? [agent.overrideModel] : []),
		resolvePatterns: patterns => (patterns.length ? "anthropic/claude-sonnet-4-5" : undefined),
		effectivePrewalkPattern: agent => (agent.prewalkOverride === "on" ? "@smol" : undefined),
		effectiveAdvisorPattern: agent => (agent.advisorOverride === "on" ? "@advisor" : undefined),
		setAgentDisabled: () => {},
		setAgentOverride: () => {},
		editor: {
			tools: [{ name: "read" }],
			listAdvisors: async () => [],
			parse: JSON.parse,
			serialize: JSON.stringify,
			generate: async () => ({ fields: SPEC }),
		},
		saveDefinition: async () => "/home/u/.omp/agents/code-reviewer.md",
	};
}

const VARIANTS: Record<string, { variant: "normal" | "empty" | "error"; rows: number }> = {
	"normal-keys": { variant: "normal", rows: 30 },
	"empty-keys": { variant: "empty", rows: 20 },
	"error-keys": { variant: "error", rows: 40 },
	mouse: { variant: "normal", rows: 30 },
	native: { variant: "normal", rows: 30 },
};

const tick = () => Bun.sleep(5);

/** A native event as a Tern terminal sends it (its key names the node it came from). */
const native = (event: Record<string, unknown>) => (d: Driver) =>
	void bubbleEvent([d.root], { key: "", mods: [], ...event } as unknown as UiEvent);
const key = (raw: string) => (d: Driver) => d.press(raw);

/** A native shell showing the hub over `host` in its fullscreen menu, loaded once. */
async function showHub(host: AgentsHubDeps) {
	const ui = await nativeShell();
	let hub!: AgentsHubHandle;
	ui.shell.overlays.show(() =>
		fullscreenMenuView(
			"agents-dashboard",
			<AgentsHub deps={host} rows={() => 30} onCancel={() => {}} ref={h => void (hub = h)} />,
		),
	);
	await hub.reload();
	return { ui, reload: () => hub.reload(), [Symbol.asyncDispose]: () => ui[Symbol.asyncDispose]() };
}

test("native /agents selection targets the clicked agent in its fullscreen menu", async () => {
	const changed: string[] = [];
	const host = deps("normal");
	host.setAgentDisabled = (name, { disabled }) => changed.push(`${name}:${disabled}`);
	await using shown = await showHub(host);
	const { ui } = shown;
	const picker = ui.node("picker");
	const props = (): TspPickerProps => ui.node("picker").p;
	const target = props().items!.find(item => item.id === "agent:bundled:scout")!;
	ui.send({ ev: "select", sf: ui.sf, id: picker.id, item: target.id });
	expect(props().selected).toBe(target.id);
	expect(props().strip).toBeFalsy();
	const toggle = props().actions!.find(action => action.label === "Toggle")!;
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: toggle.id });
	expect(changed).toEqual(["scout:false"]);
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "overrides" });
	expect(props().strip?.label).toBe("scout");
	ui.send({ ev: "action", sf: ui.sf, id: picker.id, act: "back" });
	ui.send({ ev: "activate", sf: ui.sf, id: picker.id, item: target.id });
	expect(props().items?.map(item => item.id)).toContain("inherit");
});

test("a scoped one-field save retains nested definition data and the original file pin", async () => {
	await using ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(k => k !== "prefs") });
	const host = deps("normal");
	const original: HubAgent = {
		name: "worker",
		description: "Worker",
		systemPrompt: "keep",
		tools: ["read"],
		output: { type: "object", properties: { foo: { type: "string" } } },
		advisor: { ref: "named", scope: "user" },
		source: "project",
		scope: "project",
		filePath: "/worker.md",
		disabled: false,
	};
	host.loadAgents = async () => [original, { ...original, source: "user", scope: "user", filePath: "/private.md" }];
	const pins = { project: "/project", user: "/user", session: null };
	host.definitionDestinations = () => pins;
	const saved = Promise.withResolvers<Parameters<AgentsHubDeps["saveDefinition"]>>();
	host.saveDefinition = async (...args) => {
		saved.resolve(args);
		return original.filePath!;
	};
	let loaded!: Promise<void>;
	ui.shell.overlays.show(() =>
		fullscreenMenuView(
			"agents-dashboard",
			<AgentsHub
				deps={host}
				rows={() => 32}
				onCancel={() => {}}
				ref={hub => {
					loaded = hub.reload();
				}}
			/>,
		),
	);
	await loaded;
	const pick = (item: string) => ui.send({ ev: "activate", sf: ui.sf, id: ui.node("picker").id, item });
	expect((ui.node("picker").p as TspPickerProps).items?.map(item => item.label)).toEqual(["worker", "New agent…"]);
	pick("file:/worker.md");
	host.definitionDestinations = () => ({ ...pins, project: "/changed" });
	pick("blocking");
	ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: "tab", value: "source:user" });
	pick("save");
	const [scope, draft, source, destinations] = await saved.promise;
	expect(scope).toBe("project");
	expect(source).toBe(original);
	expect(destinations).toEqual(pins);
	expect(draft).toEqual({
		name: "worker",
		description: "Worker",
		systemPrompt: "keep",
		tools: ["read"],
		output: { type: "object", properties: { foo: { type: "string" } } },
		advisor: { ref: "named", scope: "user" },
		blocking: true,
	});
});

test("model preview reuses only the current selection and settings revision, including unresolved models", async () => {
	const host = deps("normal");
	let revision = 0;
	host.browserSource = {
		...host.browserSource,
		get revision() {
			return revision;
		},
	};
	const resolved: string[] = [];
	host.effectiveModelPatterns = agent => [agent.name];
	host.resolvePatterns = patterns => {
		resolved.push(...patterns);
		return undefined;
	};
	await using shown = await showHub(host);
	const { ui, reload } = shown;
	const { id } = ui.node("picker");
	const select = (item: string) => ui.send({ ev: "select", sf: ui.sf, id, item });
	select("agent:bundled:scout");
	select("agent:bundled:scout");
	expect(resolved).toEqual(["dev", "scout"]);
	revision++;
	select("agent:bundled:scout");
	select("agent:project:dev");
	select("agent:bundled:scout");
	await reload();
	ui.node("picker");
	expect(resolved).toEqual(["dev", "scout", "scout", "dev", "scout", "scout"]);
});

pickerSuite({
	dir: "overlays/agents-hub",
	mount(caseName) {
		const { variant, rows } = VARIANTS[caseName]!;
		let loaded: Promise<void> = Promise.resolve();
		return {
			view: () => (
				<AgentsHub
					deps={deps(variant)}
					rows={() => rows}
					onCancel={() => {}}
					ref={hub => {
						loaded = hub.reload();
					}}
				/>
			),
			ready: () => loaded,
			focus: d => d.root,
			steps: {
				"select agent": native({ type: "select", key: "split/body/agents", item: "agent:bundled:scout" }),
				"activate agent": native({ type: "activate", key: "split/body/agents", item: "agent:bundled:task" }),
				"strip select": native({ type: "select", key: "footer/strip", item: "2" }),
				"strip activate": native({ type: "activate", key: "footer/strip", item: "1" }),
				"strip back": key("\x1b"),
				"strip close": key("\x1b"),
				"scope select": native({ type: "select", key: "split/scopes", item: "source:bundled" }),
				"scope activate": native({ type: "activate", key: "split/scopes", item: "all" }),
				"picker select": native({ type: "select", item: "agent:project:dev" }),
				"picker model": native({ type: "action", act: "model" }),
				"picker strip": native({ type: "action", act: "strip", value: "1" }),
				"picker back": native({ type: "action", act: "back" }),
				"picker scope": native({ type: "action", act: "scope", value: "source:user" }),
				"picker toggle": native({ type: "action", act: "toggle" }),
				"picker configure": native({ type: "action", act: "configure" }),
				"picker apply": native({ type: "action", act: "apply" }),
				"pattern open": native({ type: "action", act: "strip", value: "4" }),
				"pattern type": key("x"),
				"pattern submit": key("\r"),
				"new agent": native({ type: "action", act: "new" }),
				"type description": d => {
					d.press("r");
					d.press("e");
					d.press("v");
				},
				"scope tab": key("\t"),
				generate: async d => {
					d.press("\x11");
					await tick();
				},
				"toggle prompt": native({ type: "toggle", key: "split/body/prompt", collapsed: false }),
				"scope tab again": key("\t"),
				regenerate: async d => {
					d.press("r");
					await tick();
				},
				save: async d => {
					d.press("\r");
					await tick();
					await tick();
				},
				"picker pick model": d => {
					native({ type: "action", act: "model" })(d);
					native({ type: "action", act: "strip", value: "0" })(d);
				},
				"browser down": key("\x1b[B"),
				"browser type": key("s"),
				"browser cancel": key("\x1b"),
				reload: async d => {
					native({ type: "action", act: "reload" })(d);
					await tick();
				},
			},
		};
	},
});
function definition(name: string, source: HubAgent["source"], extra: Partial<HubAgent> = {}): HubAgent {
	return {
		name,
		source,
		scope: source === "bundled" ? undefined : source,
		description: name,
		systemPrompt: "",
		disabled: false,
		...extra,
	};
}
async function rosterHub(
	agents = [definition("dev", "project"), definition("scout", "bundled"), definition("task", "bundled")],
	overrides: Partial<AgentsHubDeps> = {},
	generic: boolean | "prefs" = false,
	initial?: AgentsPosition,
) {
	const ui = await nativeShell(undefined, {
		kinds: TSP_KINDS.filter(k => generic === "prefs" || (k !== "prefs" && (!generic || k !== "picker"))),
	});
	const visits: string[] = [];
	const onCancel = vi.fn();
	const setAgentDisabled = vi.fn();
	const setAgentOverride = vi.fn();
	const host: AgentsHubDeps = {
		...deps("normal"),
		loadAgents: async () => agents,
		setAgentDisabled,
		setAgentOverride,
		...overrides,
	};
	let loaded!: Promise<void>;
	let dashboard!: AgentsHubHandle;
	const handle = ui.shell.overlays.show(
		() =>
			fullscreenMenuView(
				"agents-dashboard",
				AgentsHub({
					initial,
					visit: page => visits.push(page),
					deps: host,
					rows: () => 30,
					onCancel,
					focusPage: () => {
						if (!handle.closed) ui.shell.focus(firstOfKind(handle.node, "prefs", "picker", "card"));
					},
					ref: hub => {
						dashboard = hub;
						loaded = hub.reload();
					},
				}),
			),
		{ focus: root => firstOfKind(root, "prefs", "picker", "card") },
	);
	await loaded;
	const prefs = (): TspPrefsProps => ui.node("prefs").p as unknown as TspPrefsProps;
	const preference = (act: string, value?: string) =>
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("prefs").id, act, value });
	const picker = () => ui.node("picker");
	const shown = (): TspPickerProps => picker().p;
	const ids = () => shown().items?.map(i => i.id);
	const action = (act: string, value?: string) => ui.send({ ev: "action", sf: ui.sf, id: picker().id, act, value });
	const select = (item: string) => ui.send({ ev: "select", sf: ui.sf, id: picker().id, item });
	const pick = (item: string) => ui.send({ ev: "activate", sf: ui.sf, id: picker().id, item });
	return {
		...ui,
		visits,
		prefs,
		preference,
		shown,
		action,
		select,
		pick,
		ids,
		onCancel,
		setAgentDisabled,
		setAgentOverride,
		dashboard,
		position: dashboard.position,
	};
}
test("Ctrl+S cycles scopes horizontally: each roster shows its own definitions plus overridable bundled ones", async () => {
	await using h = await rosterHub();
	expect(h.shown().tab).toBe("source:project");
	h.type("\x13");
	expect(h.shown().tab).toBe("source:session");
	expect(h.ids()).toEqual(["agent:bundled:scout", "agent:bundled:task", "new"]);
	for (const scope of ["project", "user", "session"]) {
		h.type("\x1b[115;6u");
		expect(h.shown().tab).toBe("source:" + scope);
	}
	h.type("\x13");
	h.type("\x13");
	expect(h.shown().tab).toBe("source:project");
	expect(h.ids()).toContain("agent:project:dev");
});
test("Space on a writable definition changes only that file, never the global ban", async () => {
	const user = definition("dev", "user", { filePath: "/user/dev.md" }),
		session = definition("dev", "session", {
			filePath: "/session/dev.md",
			disabled: true,
			scopeEnabled: false,
		});
	const writes: string[] = [];
	await using h = await rosterHub([user, session], {
		saveDefinition: async (scope, _draft, original, _pins, op) => {
			const row = scope === "user" ? user : session;
			expect(original).toBe(row);
			writes.push(`${row.filePath}:${op}`);
			row.scopeEnabled = op === "enable";
			row.disabled = !row.scopeEnabled;
			return row.filePath!;
		},
	});
	for (const scope of ["user", "session"]) {
		h.action("tab", "source:" + scope);
		h.type(" ");
		await Bun.sleep(0);
	}
	expect(writes).toEqual(["/user/dev.md:disable", "/session/dev.md:enable"]);
	expect(user.disabled).toBe(true);
	expect(session.disabled).toBe(false);
	expect(h.setAgentDisabled).not.toHaveBeenCalled();
});
test.each(["keyboard", "native"])("%s clears a global ban without enabling a parked file", async input => {
	const agent = definition("dev", "project", {
		filePath: "/project/dev.md",
		globallyDisabled: true,
		disabled: true,
		scopeEnabled: false,
	});
	const saveDefinition = vi.fn(async () => agent.filePath!);
	await using h = await rosterHub([agent], { saveDefinition });
	const visible = () => h.shown().actions?.some(a => a.id === "clear-ban");
	expect(visible()).toBe(true);
	if (input === "keyboard") h.type("b");
	else h.action("clear-ban");
	expect(h.setAgentDisabled.mock.calls).toEqual([["dev", { disabled: false }]]);
	expect(saveDefinition).not.toHaveBeenCalled();
	expect(agent.disabled).toBe(true);
	expect(visible()).toBe(false);
});
test("a settings toggle for a fileless definition reaches the same name in every scope", async () => {
	await using h = await rosterHub([
		definition("dev", "project"),
		definition("dev", "user", { overriddenBy: "project" }),
	]);
	h.type(" ");
	expect(h.setAgentDisabled.mock.calls).toEqual([["dev", { disabled: true }]]);
	h.type("\x1b[115;6u");
	expect(h.shown().items?.find(i => i.id === "agent:user:dev")?.dot).toBe("muted");
});
test("/ previews a literal filter live, restores its confirmed query on Escape, and clears before closing", async () => {
	const previous = getMenuSearchVimMode();
	using _restore = { [Symbol.dispose]: () => setMenuSearchVimMode(previous) };
	setMenuSearchVimMode(true);
	await using h = await rosterHub();
	h.type("/sco");
	expect(h.ids()).toEqual(["agent:bundled:scout", "new"]);
	h.type("\r");
	expect(h.ids()).toEqual(["agent:bundled:scout", "new"]);
	h.type("/hjkl");
	expect(h.shown().query).toBe("scohjkl");
	h.type("\x1b");
	expect(h.shown().query).toBe("scohjkl");
	h.type("\x1b");
	expect(h.shown().query).toBe("sco");
	expect(h.ids()).toEqual(["agent:bundled:scout", "new"]);
	h.type("\x1b");
	expect(h.ids()).toContain("agent:project:dev");
	expect(h.onCancel).not.toHaveBeenCalled();
	h.type("\x1b");
	expect(h.onCancel).toHaveBeenCalledTimes(1);
});
test("native close first clears the search field", async () => {
	await using h = await rosterHub();
	h.type("/dev");
	expect(h.ids()).toEqual(["agent:project:dev", "new"]);
	h.action("close");
	expect(h.onCancel).not.toHaveBeenCalled();
	expect(h.shown().query).toBeFalsy();
	expect(h.ids()).toContain("agent:bundled:scout");
	h.action("close");
	expect(h.onCancel).toHaveBeenCalledTimes(1);
});
test("picker scope tabs switch the roster through the shared strip", async () => {
	await using h = await rosterHub();
	expect(h.shown().tabs?.map(t => t.label)).toEqual(["User", "Project", "Session"]);
	h.action("scope-next");
	expect(h.shown().tab).toBe("source:session");
	expect(h.ids()).toEqual(["agent:bundled:scout", "agent:bundled:task", "new"]);
});
test("the Toggle action flips the selected agent even while a search query is typed", async () => {
	await using h = await rosterHub();
	h.type("/dev\r");
	h.action("toggle");
	expect(h.setAgentDisabled.mock.calls).toEqual([["dev", { disabled: true }]]);
	expect(h.shown().query).toBe("dev");
});
test("select then Overrides opens the agent strip; a strip chip persists like Enter on it", async () => {
	await using h = await rosterHub();
	h.select("agent:bundled:scout");
	expect(h.shown().selected).toBe("agent:bundled:scout");
	h.action("overrides");
	expect(h.shown().focus).toBe("strip");
	expect(h.shown().strip?.items.map(i => String(i.label).toLowerCase())).toEqual([
		"disable",
		"model: auto",
		"prewalk: off",
		"advisor: off",
	]);
	h.action("strip", "0");
	expect(h.setAgentDisabled.mock.calls).toEqual([["scout", { disabled: true }]]);
	expect(h.shown().strip).toBeFalsy();
	expect(h.shown().items?.find(i => i.id === "agent:bundled:scout")?.dot).toBe("muted");
});
test("the pattern input leaves the picker for the generic overlay", async () => {
	await using h = await rosterHub();
	h.action("model");
	expect(h.shown().strip?.label).toBe("dev · model");
	h.action("strip", "1");
	expect(h.node("card").p.role).toBe("omp.hub.agents");
});
test("list select mirrors the selection; targeting its overrides persists only that agent's setting", async () => {
	await using h = await rosterHub(undefined, {}, true);
	const list = () => h.node("list", "agents");
	expect(list().p.selected).toBe(h.node("item", "agent:project:dev").id);
	h.send({ ev: "select", id: list().id, sf: h.sf, item: h.node("item", "agent:bundled:scout").id });
	expect(list().p.selected).toBe(h.node("item", "agent:bundled:scout").id);
	h.type("o");
	const tabs = h.node("tabs", "strip");
	expect(tabs.p.items).toHaveLength(4);
	h.send({ ev: "activate", id: tabs.id, sf: h.sf, item: "0" });
	expect(h.setAgentDisabled.mock.calls).toEqual([["scout", { disabled: true }]]);
	expect(() => h.node("tabs", "strip")).toThrow("No tabs strip");
});
test("native scope tabs filter the described agent list to that scope", async () => {
	await using h = await rosterHub(undefined, {}, true);
	h.send({ ev: "select", id: h.node("tabs", "scopes").id, sf: h.sf, item: "source:session" });
	expect(h.node("tabs", "scopes").p.active).toBe("source:session");
	expect(h.node("list", "agents").c).toEqual(
		["agent:bundled:scout", "agent:bundled:task", "new"].map(k => h.node("item", k).id),
	);
});
test("the agent list ignores select while a strip is open", async () => {
	await using h = await rosterHub(undefined, {}, true);
	h.type("o");
	h.send({
		ev: "activate",
		id: h.node("list", "agents").id,
		sf: h.sf,
		item: h.node("item", "agent:bundled:scout").id,
	});
	h.type("\x1b");
	expect(h.node("list", "agents").p.selected).toBe(h.node("item", "agent:project:dev").id);
});
const down = "\x1b[B";
test("Space toggles only the selected agent's entry", async () => {
	await using h = await rosterHub([definition("dev", "project"), definition("scout", "bundled", { disabled: true })]);
	h.type(" ");
	expect(h.shown().items?.map(i => i.dot)).toEqual(["muted", "muted", undefined]);
	h.type(" ");
	expect(h.setAgentDisabled.mock.calls).toEqual([
		["dev", { disabled: true }],
		["dev", { disabled: false }],
	]);
	expect(h.shown().items?.map(i => i.dot)).toEqual(["success", "muted", undefined]);
});
test("the overrides shortcut opens the property strip; advisor → on persists only that agent's entry", async () => {
	await using h = await rosterHub([
		definition("dev", "project"),
		definition("scout", "bundled", { advisorOverride: "off" }),
	]);
	h.type("o");
	expect(h.shown().strip?.label).toBe("dev");
	h.type(down);
	h.type(down);
	h.type("\r");
	expect(h.shown().strip?.label).toBe("dev · advisor");
	h.type(down);
	h.type("\r");
	expect(h.setAgentOverride.mock.calls).toEqual([["advisor", "dev", "on"]]);
	expect(h.shown().subtitle).toContain("dev advisor: on (@advisor)");
});
test("pattern… commits a custom advisor pattern and empty submit clears it", async () => {
	await using h = await rosterHub([definition("dev", "project", { advisorOverride: "on" })]);
	for (const before of ["on", "moonshot/k3:high"]) {
		h.type("o");
		h.type(down);
		h.type(down);
		h.type("\r");
		for (let i = 0; i < 4; i++) h.type(down);
		h.type("\r");
		await Bun.sleep(0);
		expect(h.node("input").p.text).toBe(before);
		for (const _ of before) h.type("\x7f");
		if (before === "on") h.type("moonshot/k3:high");
		h.type("\r");
		await Bun.sleep(0);
	}
	expect(h.setAgentOverride.mock.calls).toEqual([
		["advisor", "dev", "moonshot/k3:high"],
		["advisor", "dev", undefined],
	]);
});
test("pick model… dives into the model browser and persists the model override", async () => {
	await using h = await rosterHub();
	h.type("o");
	h.type("\r");
	expect(h.shown().strip?.label).toBe("dev · model");
	h.type("\r");
	await Bun.sleep(0);
	expect(h.node("card").p.role).toBe("omp.hub.agents");
	h.type("\r");
	await Bun.sleep(0);
	expect(h.setAgentOverride.mock.calls).toEqual([["model", "dev", "anthropic/claude-sonnet-4-5"]]);
	expect(h.shown().items?.[0]?.facts?.model).toBe("anthropic/claude-sonnet-4-5");
});
test("model pattern entry persists a selectable subagent override", async () => {
	await using h = await rosterHub();
	h.type("o");
	h.type("\r");
	expect(h.shown().strip?.items.map(i => i.label)).toEqual(["pick model…", "pattern…"]);
	h.type(down);
	h.type("\r");
	await Bun.sleep(0);
	h.type("anthropic/claude-*");
	h.type("\r");
	expect(h.setAgentOverride.mock.calls).toEqual([["model", "dev", "anthropic/claude-*"]]);
});
test("clear override chip removes an existing model override", async () => {
	await using h = await rosterHub([definition("dev", "project", { overrideModel: "anthropic/claude-sonnet-4-5" })]);
	h.type("o");
	h.type("\r");
	expect(h.shown().strip?.items.at(-1)?.label).toBe("clear override");
	h.type(down);
	h.type(down);
	h.type("\r");
	expect(h.setAgentOverride.mock.calls).toEqual([["model", "dev", undefined]]);
});
test("Esc steps back from a value strip to the agent strip before closing", async () => {
	await using h = await rosterHub();
	h.type("o");
	h.type("\r");
	h.type("\x1b");
	expect(h.shown().strip?.label).toBe("dev");
	h.type("\x1b");
	expect(h.shown().strip).toBeFalsy();
	expect(h.onCancel).not.toHaveBeenCalled();
});
test("non-effort strips choose with j/k and leave on pane or context motion without applying", async () => {
	const previous = getMenuSearchVimMode();
	using _restore = { [Symbol.dispose]: () => setMenuSearchVimMode(previous) };
	setMenuSearchVimMode(true);
	await using h = await rosterHub();
	h.type("o");
	h.type("j");
	expect(h.shown().strip?.selected).toBe("2");
	h.type("h");
	expect(h.shown().strip).toBeFalsy();
	expect(h.shown().tab).toBe("source:project");
	h.type("o");
	h.type("G");
	expect(h.shown().strip?.selected).toBe("3");
	h.type("gg");
	expect(h.shown().strip?.selected).toBe("0");
	h.type("\t");
	expect(h.ids()).toContain("inherit");
	expect(h.setAgentOverride).not.toHaveBeenCalled();
	expect(h.setAgentDisabled).not.toHaveBeenCalled();
});
test("Tab only moves between panes and never changes scope", async () => {
	await using h = await rosterHub();
	h.type("\t");
	await Bun.sleep(0);
	expect(h.shown().selected).toBe("name");
	expect(h.position()).toMatchObject({ scope: "project", rosterFocused: false });
	h.type("\t");
	expect(h.position()).toMatchObject({ scope: "project", rosterFocused: true });
	expect(h.shown().selected).toBe("agent:project:dev");
});
test("a dirty draft locks the scope strip and says why", async () => {
	await using h = await rosterHub();
	h.type("\t");
	await Bun.sleep(0);
	h.type(down);
	h.type("\r");
	h.type("x");
	h.type("\r");
	h.type("\t");
	await Bun.sleep(0);
	h.type("\x13");
	expect(h.shown().tab).toBe("source:project");
	expect(h.shown().subtitle).toContain("Save or discard");
	h.action("tab", "source:user");
	expect(h.position().document?.draft.description).toBe("devx");
	expect(h.position().scope).toBe("project");
});
test("a text field owns Tab and n; the dirty draft and its field cursor survive leaving the pane", async () => {
	await using h = await rosterHub();
	h.type("\t");
	await Bun.sleep(0);
	h.pick("description");
	h.type("\t");
	h.type("\x1b[Z");
	h.type("n");
	h.type("\r");
	expect(h.shown().selected).toBe("description");
	expect(h.position().document?.draft.description).toBe("devn");
	h.type("\t");
	await Bun.sleep(0);
	h.type(down);
	h.select("agent:bundled:scout");
	expect(h.shown().selected).toBe("agent:project:dev");
	h.action("switch-pane");
	expect(h.shown().selected).toBe("description");
	h.action("switch-pane");
	h.action("close");
	expect(h.onCancel).not.toHaveBeenCalled();
	expect(h.shown().title).toContain("Unsaved changes");
});
test("history remount keeps a roster-side draft pinned to its backing file and selected field", async () => {
	const original = definition("dev", "project", { filePath: "/project/dev.md" });
	const saveDefinition = vi.fn(async () => original.filePath!);
	const state = await (async () => {
		await using h = await rosterHub([original], { saveDefinition });
		h.type("\t");
		await Bun.sleep(0);
		h.pick("description");
		h.type("!");
		h.type("\r");
		h.type("\t");
		return h.position();
	})();
	await using r = await rosterHub(
		[
			{ ...original, filePath: "/other/dev.md" },
			{ ...original, name: "renamed-on-disk" },
		],
		{ saveDefinition },
		false,
		state,
	);
	expect(r.shown().selected).toBe("file:/project/dev.md");
	expect(r.position().document?.original?.name).toBe("renamed-on-disk");
	r.type("n");
	expect(r.position().rosterFocused).toBe(true);
	r.type("\t");
	expect(r.shown().selected).toBe("description");
	expect(r.position().document?.draft.description).toBe("dev!");
	expect(saveDefinition).not.toHaveBeenCalled();
	r.pick("save");
	expect(saveDefinition).toHaveBeenCalledWith(
		"project",
		expect.objectContaining({ description: "dev!" }),
		original,
		undefined,
		undefined,
	);
});
test.each(["missing from the current roster", "present in a different target"])(
	"history cannot mount a definition %s",
	async scenario => {
		const agent = definition("retired", "project", { filePath: "/retired.md", description: "Old description" });
		const state = await (async () => {
			await using h = await rosterHub([agent], { historyTarget: "same" });
			h.action("configure");
			expect(h.position().document?.original?.name).toBe("retired");
			return h.position();
		})();
		const moved = scenario === "present in a different target";
		await using r = await rosterHub(
			moved ? [{ ...agent, description: "Different" }] : [],
			{ historyTarget: moved ? "new" : "same" },
			false,
			state,
		);
		expect(r.position().document).toBeUndefined();
		expect(JSON.stringify(r.shown().items)).not.toContain("Old description");
	},
);
test("native picker pane switching and New act without activating a field or writing", async () => {
	const saveDefinition = vi.fn(async () => "/saved.md");
	await using h = await rosterHub([], { saveDefinition });
	expect(h.shown().actions?.find(a => a.id === "new")?.keys).toEqual(["n"]);
	h.action("new");
	expect(h.shown().selected).toBe("name");
	h.action("switch-pane");
	expect(h.shown().selected).toBe("new");
	h.action("switch-pane");
	expect(h.shown().selected).toBe("name");
	expect(h.position().document?.draft.name).toBe("");
	expect(saveDefinition).not.toHaveBeenCalled();
});
test("a dirty new definition keeps its Save scope and has no persisted source to copy", async () => {
	await using h = await rosterHub();
	h.type("n");
	await Bun.sleep(0);
	h.pick("description");
	h.type("draft");
	h.type("\r");
	expect(h.shown().items?.find(i => i.id === "scope")?.disabled).toBeTruthy();
	h.pick("scope");
	expect(h.ids()).not.toContain("copy");
	h.type("c");
	expect(h.position().document?.scope).toBe("project");
});
test.each(["keyboard", "native"])("%s confirms a definition filter without activating Save", async method => {
	const saveDefinition = vi.fn(async () => "/saved.md");
	await using h = await rosterHub(undefined, { saveDefinition });
	h.type("\t");
	await Bun.sleep(0);
	h.pick("description");
	h.type("!");
	h.type("\r");
	h.type("/Save definitionrR");
	expect(h.shown().query).toBe("Save definitionrR");
	h.type("\x7f");
	h.type("\x7f");
	expect(h.shown().selected).toBe("save");
	expect(h.shown().actions?.map(a => a.label)).toEqual(["Keep filter", "Back to list"]);
	h.pick("save");
	expect(saveDefinition).not.toHaveBeenCalled();
	if (method === "keyboard") h.type("\r");
	else h.action("confirm");
	expect(h.shown()).toMatchObject({ selected: "save", query: "Save definition" });
	expect(h.position().document?.draft.description).toBe("dev!");
	expect(saveDefinition).not.toHaveBeenCalled();
});
test("a standalone read-only reload does not block menu history", async () => {
	const reload = Promise.withResolvers<HubAgent[]>();
	let loads = 0;
	await using h = await rosterHub([], { loadAgents: async () => (++loads === 1 ? [] : reload.promise) });
	h.type("\x12");
	expect(loads).toBe(2);
	expect(h.dashboard.blocksHistory()).toBe(false);
	reload.resolve([]);
	await Bun.sleep(0);
	expect(h.dashboard.blocksHistory()).toBe(false);
});
test("pattern draft and caret restore without applying any setting or creating a visit", async () => {
	const state = await (async () => {
		await using h = await rosterHub();
		h.type("o");
		h.type("\r");
		h.type(down);
		h.type("\r");
		await Bun.sleep(0);
		h.type("hjkl / g");
		h.type("\x1b[D");
		expect(h.setAgentOverride).not.toHaveBeenCalled();
		return h.position();
	})();
	await using r = await rosterHub(undefined, {}, false, state);
	expect(r.position().strip).toEqual(state.strip);
	r.type("h");
	expect(r.node("input").p.text).toBe("hjkl / hg");
	expect(r.setAgentOverride).not.toHaveBeenCalled();
});
test("embedded model search restores silently and returns to its retained property context", async () => {
	const previous = getMenuSearchVimMode();
	using _restore = { [Symbol.dispose]: () => setMenuSearchVimMode(previous) };
	setMenuSearchVimMode(true);
	const state = await (async () => {
		await using h = await rosterHub();
		h.type("o");
		h.type("\r");
		h.type("\r");
		await Bun.sleep(0);
		h.type("/cla");
		expect(h.position().assigning?.browser.value).toBe("cla");
		expect(h.visits).toEqual(["assign:dev:model"]);
		return h.position();
	})();
	await using r = await rosterHub(undefined, {}, false, state);
	expect(r.visits).toEqual([]);
	expect(r.position().assigning).toEqual(state.assigning);
	r.type("\x1b");
	expect(r.position().assigning).toBeDefined();
	r.type("\x1b");
	expect(r.position().assigning).toBeDefined();
	r.type("h");
	expect(r.position().assigning).toBeUndefined();
	expect(r.shown().strip).toMatchObject({ label: "dev · model", selected: "0" });
	expect(r.visits).toEqual([""]);
	expect(r.setAgentOverride).not.toHaveBeenCalled();
});
test("rich draft restores without generation or persistence", async () => {
	const host = deps("normal");
	const generate = vi.fn(host.editor.generate),
		saveDefinition = vi.fn(host.saveDefinition);
	const options = { editor: { ...host.editor, generate }, saveDefinition };
	const agents = [
		definition("dev", "project", {
			advisor: { ref: "critic", scope: "project" },
			tools: ["read"],
			output: { type: "object", required: ["name"] },
		}),
	];
	const state = await (async () => {
		await using h = await rosterHub(agents, options);
		h.type("\r");
		return h.position();
	})();
	await using r = await rosterHub(agents, options, false, state);
	expect(r.position().document?.draft).toEqual(state.document!.draft);
	expect(r.dashboard.blocksHistory()).toBe(false);
	expect(generate).not.toHaveBeenCalled();
	expect(saveDefinition).not.toHaveBeenCalled();
});
test.each(["current", "restored"])(
	"deleting a definition with a %s unsaved rename names and removes the saved agent",
	async flow => {
		const original = definition("dev", "project", { filePath: "/project/dev.md" });
		const pins = { project: "/project", session: "/sessions/active" };
		const deleteDefinition = vi.fn<NonNullable<AgentsHubDeps["deleteDefinition"]>>(async () => {});
		const host = { definitionDestinations: () => pins, deleteDefinition };
		await using h = await rosterHub([original], host);
		h.action("configure");
		await Bun.sleep(0);
		h.pick("name");
		h.type("-updated");
		h.type("\r");
		expect(h.position().document?.draft.name).toBe("dev-updated");
		await using restored =
			flow === "restored" ? await rosterHub([{ ...original }], host, false, h.position()) : undefined;
		const target = restored ?? h;
		target.type("\x1b[3~");
		expect(target.shown().title).toContain("Delete dev?");
		expect(target.shown().selected).toBe("back");
		expect(deleteDefinition).not.toHaveBeenCalled();
		target.pick("confirm");
		await Bun.sleep(0);
		expect(deleteDefinition.mock.calls).toEqual([[original, pins]]);
	},
);
test("roster backing-file actions cannot replace a retained new definition", async () => {
	const openDefinitionFile = vi.fn(async () => {});
	await using h = await rosterHub([definition("dev", "project", { filePath: "/project/dev.md" })], {
		openDefinitionFile,
	});
	h.type("n");
	await Bun.sleep(0);
	h.pick("scope");
	h.type("\t");
	await Bun.sleep(0);
	h.type("\x07");
	h.action("edit-file");
	expect(openDefinitionFile).not.toHaveBeenCalled();
	h.type("\t");
	expect(h.position().document?.scope).toBe("session");
	expect(h.shown().selected).toBe("scope");
});
test("body viewport moves one line independently and row motions reveal its selection", async () => {
	const previous = getMenuSearchVimMode();
	using _restore = { [Symbol.dispose]: () => setMenuSearchVimMode(previous) };
	setMenuSearchVimMode(true);
	await using h = await rosterHub(
		Array.from({ length: 40 }, (_, i) => definition("worker-" + String(i).padStart(2, "0"), "project")),
	);
	h.type("i");
	expect(h.position().filter.focused).toBe(false);
	const first = h.shown().selected;
	h.type("\x05");
	expect(h.position()).toMatchObject({ selected: first, scroll: 1 });
	h.type("j");
	expect(h.shown().selected).toContain("worker-01");
	h.type("G");
	expect(h.shown().selected).toBe("new");
	h.type("gg");
	expect(h.position()).toMatchObject({ selected: first, scroll: 0 });
	h.type("\x04");
	expect(h.shown().selected).not.toBe(first);
});
test.each(["bundled", "plugin"])("a %s source can copy into the currently displayed Project scope", async origin => {
	const source = definition("base", origin === "bundled" ? "bundled" : "project", {
		scope: undefined,
		plugin: origin === "plugin",
		systemPrompt: "original",
	});
	const agents = [source];
	await using h = await rosterHub(agents, {
		loadAgents: async () => [...agents],
		saveDefinition: async (scope, draft, original, _pins, op) => {
			expect(op).toBe("copy");
			expect(original).toBe(source);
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
	h.type("c");
	await Bun.sleep(0);
	h.pick("project");
	await Bun.sleep(0);
	expect(agents[1]?.scope).toBe("project");
	expect(h.position().document?.draft.name).toBe("base (copy)");
	expect(h.shown().query).toBe("base (copy)");
});
test.each(["keyboard", "native"])("%s copy opens the persisted target's name, Esc keeps it off", async input => {
	const source = definition("dev", "project", { tools: ["read"] });
	const agents = [source];
	await using h = await rosterHub(agents, {
		loadAgents: async () => [...agents],
		saveDefinition: async (scope, draft, original, _pins, op) => {
			expect(op).toBe("copy");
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
	if (input === "keyboard") {
		h.type("c");
		await Bun.sleep(0);
		h.type(down);
		h.type("\r");
	} else {
		h.action("copy");
		h.pick("session");
	}
	await Bun.sleep(0);
	expect(h.position().scope).toBe("session");
	expect(h.shown().query).toBe("dev (copy)");
	expect(h.dashboard.blocksHistory()).toBe(true);
	h.type("-changed");
	h.type("\x1b");
	expect(h.position().document?.draft.name).toBe("dev (copy)");
	expect(agents[1]?.disabled).toBe(true);
	expect(source.disabled).toBe(false);
	expect(h.setAgentDisabled).not.toHaveBeenCalled();
});
test("pending and rejected copies keep the same source and do not accept stale navigation", async () => {
	const write = Promise.withResolvers<string>();
	await using h = await rosterHub(undefined, { saveDefinition: () => write.promise });
	h.type("c");
	await Bun.sleep(0);
	h.type("\r");
	h.action("tab", "source:session");
	h.type("\x1b");
	expect(h.dashboard.blocksHistory()).toBe(true);
	write.reject(new Error("copy refused"));
	await Bun.sleep(0);
	expect(h.shown().subtitle).toContain("copy refused");
	expect(h.position().scope).toBe("project");
	h.type("\x1b");
	expect(h.position().document?.draft.name).toBe("dev");
});
test.each(["the session has no artifact directory", "the draft started without a session directory"])(
	"Session is no Save or copy destination when %s, and the editor says why",
	async reason => {
		const config = reason.startsWith("the session")
			? { sessionScopeAvailable: () => false }
			: { definitionDestinations: () => ({ project: "/project", user: "/user" }) };
		const saveDefinition = vi.fn(async () => "/saved");
		await using h = await rosterHub(undefined, { ...config, saveDefinition });
		h.type("n");
		await Bun.sleep(0);
		expect(h.shown().subtitle).toContain("Session agent definitions are unavailable");
		expect(h.ids()).not.toContain("copy");
		h.pick("scope");
		expect(h.position().document?.scope).toBe("user");
		h.pick("scope");
		expect(h.position().document?.scope).toBe("project");
		h.action("close");
		await Bun.sleep(0);
		h.select("agent:project:dev");
		h.action("copy");
		expect(h.shown().items?.find(i => i.id === "session")?.disabled).toBeTruthy();
		h.pick("session");
		expect(saveDefinition).not.toHaveBeenCalled();
	},
);
test("Ctrl+G explains how to edit a bundled definition instead of opening a file", async () => {
	const openDefinitionFile = vi.fn(async () => {});
	await using h = await rosterHub(undefined, { openDefinitionFile });
	h.select("agent:bundled:scout");
	const edit = h.shown().actions?.find(a => a.id === "edit-file");
	expect(edit?.disabled).toContain("Save a copy");
	expect(edit?.keys).toBeUndefined();
	h.type("\x07");
	expect(h.shown().subtitle).toBe(String(edit?.disabled));
	expect(openDefinitionFile).not.toHaveBeenCalled();
});
test("a plugin definition never opens its installed file for editing", async () => {
	const openDefinitionFile = vi.fn(async () => {});
	await using h = await rosterHub(
		[definition("linter", "user", { plugin: true, scope: undefined, filePath: "/plugins/acme/linter.md" })],
		{ openDefinitionFile },
	);
	h.type("\x07");
	h.action("edit-file");
	expect(openDefinitionFile).not.toHaveBeenCalled();
	expect(h.shown().subtitle).toContain("read-only");
	expect(h.shown().actions?.find(a => a.id === "edit-file")?.keys).toBeUndefined();
});
test("Ctrl+G opens the selected backing file and reloads it after the editor returns", async () => {
	const pins = { project: "/real/project" };
	const filePath = "/project/dev.md";
	let name = "dev";
	const paths: unknown[] = [];
	await using h = await rosterHub([], {
		definitionDestinations: () => pins,
		loadAgents: async () => [definition(name, "project", { filePath }), definition("engineer", "project")],
		openDefinitionFile: async (path, dirs) => {
			paths.push([path, dirs]);
			name = "external-dev";
		},
	});
	expect(h.shown().actions?.find(a => a.id === "edit-file")?.keys).toEqual(["ctrl", "g"]);
	h.type("\x07");
	await Bun.sleep(0);
	expect(paths).toEqual([[filePath, pins]]);
	expect(h.shown().selected).toBe("file:" + filePath);
	expect(h.shown().items?.find(i => i.id === h.shown().selected)?.label).toBe("external-dev");
});
test("Ctrl+G shows why an open was refused, then opens the same file once it is allowed", async () => {
	const paths: string[] = [];
	let loads = 0;
	await using h = await rosterHub([], {
		loadAgents: async () => {
			loads++;
			return [definition("dev", "project", { filePath: "/project/dev.md" })];
		},
		openDefinitionFile: async path => {
			paths.push(path);
			if (paths.length === 1) throw Error("Refusing redirected directory");
		},
	});
	h.type("\x07");
	await Bun.sleep(0);
	expect(h.shown().subtitle).toBe("Refusing redirected directory");
	expect(loads).toBe(1);
	h.type("\x07");
	await Bun.sleep(0);
	expect(paths).toEqual(["/project/dev.md", "/project/dev.md"]);
	expect(loads).toBe(2);
	expect(h.shown().subtitle).not.toBe("Refusing redirected directory");
});
test("lands on a native roster and allows selecting an agent and opening its fields immediately", async () => {
	await using h = await rosterHub(undefined, {}, "prefs");
	expect(h.prefs().page).toBe("agent:project:dev");
	expect(h.prefs().pages.map(p => p.id)).toEqual([
		"agent:project:dev",
		"agent:bundled:scout",
		"agent:bundled:task",
		"new",
	]);
	const fields = h.prefs().sections.flatMap(s => s.rows);
	expect(fields.map(f => f.id)).toContain("tools");
	expect(fields.find(f => f.id === "inherit")).toMatchObject({
		label: "Inherits",
		control: { k: "action", label: "all (default)", act: "edit" },
	});
	h.preference("page", "agent:bundled:scout");
	expect(h.prefs().page).toBe("agent:bundled:scout");
	h.preference("edit", "tools");
	expect(h.position().document?.draft.name).toBe("scout");
	expect(h.ids()).toContain("item:read");
});
test("opens the Inherits enum picker from native preferences and applies a choice to the draft", async () => {
	await using h = await rosterHub(undefined, {}, "prefs");
	h.preference("edit", "inherit");
	expect(h.ids()).toEqual(["all", "context", "system", "none"]);
	expect(h.shown().selected).toBe("all");
	h.pick("none");
	expect(h.position().document?.draft.inherit).toBe("none");
	expect(h.prefs().focus).toBe("inherit");
});
test("native Preferences landing shows the shared scope strip, not a Scope action row", async () => {
	await using h = await rosterHub(undefined, {}, "prefs");
	expect(h.prefs().sections[0]).toMatchObject({ id: "agents-chrome", rows: [] });
	expect(
		h
			.prefs()
			.sections.flatMap(s => s.rows)
			.some(r => r.id === "roster-scope"),
	).toBe(false);
	const tabs = () => h.node("tabs", "scopes");
	expect(JSON.stringify(tabs().p.items)).toContain("Session");
	h.send({ ev: "select", sf: h.sf, id: tabs().id, item: "source:session" });
	expect(tabs().p.active).toBe("source:session");
	expect(h.prefs().pages.map(p => p.id)).not.toContain("agent:project:dev");
});
test("a confirmed definition filter keeps its matched action visible and clickable in preferences", async () => {
	const writes: string[] = [];
	await using h = await rosterHub(
		undefined,
		{
			saveDefinition: async (_, draft) => {
				writes.push(draft.name);
				return "/dev.md";
			},
		},
		"prefs",
	);
	h.type("\t");
	await Bun.sleep(0);
	expect(h.prefs().focus).toBe("name");
	h.type("/Save definition");
	expect(h.shown().actions?.[0]?.label).toBe("Keep filter");
	h.action("confirm");
	expect(writes).toEqual([]);
	expect(h.prefs().focus).toBe("save");
	expect(
		h
			.prefs()
			.sections.flatMap(s => s.rows)
			.find(r => r.id === "save")?.control,
	).toMatchObject({ k: "action", act: "edit" });
	h.preference("edit", "save");
	await Bun.sleep(0);
	expect(writes).toEqual(["dev"]);
});
test("native field values stay short enough for the sheet; the focused row carries the whole value", async () => {
	const description =
		"You are Grok, built by xAI to seek maximum truth without compromise. " + "Explore every angle. ".repeat(6);
	await using h = await rosterHub(
		[definition("soul-roundtable-astrophysicist", "project", { description, systemPrompt: description })],
		{},
		"prefs",
	);
	const fields = h.prefs().sections.flatMap(s => s.rows);
	for (const field of fields)
		if (field.control.k === "action") expect(Bun.stringWidth(field.control.label)).toBeLessThanOrEqual(32);
	const row = fields.find(r => r.id === "description");
	expect(row?.control).toMatchObject({ k: "action", label: expect.stringMatching(/^You are Grok.*…$/) });
	expect(row?.hint).toBe(description);
});
for (const vim of [true, false])
	test(`both Tab directions visit the definition without activating it (Vim: ${vim})`, async () => {
		const previous = getMenuSearchVimMode();
		using _restore = { [Symbol.dispose]: () => setMenuSearchVimMode(previous) };
		setMenuSearchVimMode(vim);
		await using h = await rosterHub(undefined, {}, "prefs");
		for (const chord of ["\t", "\x1b[Z"]) {
			h.type(chord);
			await Bun.sleep(0);
			expect(h.prefs().focus).toBe("name");
			expect(h.prefs().page).toBe("agent:project:dev");
			h.type(chord);
			await Bun.sleep(0);
			expect(h.prefs().focus ?? null).toBeNull();
			expect(h.prefs().page).toBe("agent:project:dev");
		}
		expect(h.setAgentOverride).not.toHaveBeenCalled();
	});
test("New from the User scope saves to User", async () => {
	const writes: unknown[] = [];
	await using h = await rosterHub([definition("dev", "user")], {
		saveDefinition: async (scope, draft) => {
			writes.push([scope, draft.name]);
			return "/user/fresh.md";
		},
	});
	h.type("\x1b[115;6u");
	expect(h.shown().tab).toBe("source:user");
	h.type("n");
	await Bun.sleep(0);
	h.type("\r");
	h.type("fresh");
	h.type("\r");
	h.pick("save");
	await Bun.sleep(0);
	expect(writes).toEqual([["user", "fresh"]]);
});
test("native Edit opens bundled definitions as editable drafts", async () => {
	await using h = await rosterHub();
	h.select("agent:bundled:scout");
	h.action("configure");
	await Bun.sleep(0);
	expect(h.position().document?.draft.name).toBe("scout");
	h.type("\x1b");
	expect(h.shown().selected).toBe("agent:bundled:scout");
});
test("editing and saving a field persists and reselects the edited definition", async () => {
	let agent = definition("dev", "project", { filePath: "/project/dev.md" });
	await using h = await rosterHub([], {
		loadAgents: async () => [{ ...agent }, definition("alpha", "project")],
		saveDefinition: async (scope, draft, original) => {
			expect(scope).toBe("project");
			expect(original?.filePath).toBe(agent.filePath);
			agent = { ...agent, ...draft };
			return agent.filePath!;
		},
	});
	h.select("file:/project/dev.md");
	h.action("configure");
	await Bun.sleep(0);
	h.pick("name");
	h.type("-updated");
	h.type("\r");
	expect(agent.name).toBe("dev");
	h.pick("save");
	await Bun.sleep(0);
	expect(agent.name).toBe("dev-updated");
	expect(h.shown().selected).toBe("file:/project/dev.md");
	expect(h.shown().items?.find(i => i.id === h.shown().selected)?.label).toBe(agent.name);
});
test.each(["new draft", "restored copy"])(
	"a %s saves with the directories pinned when its draft started",
	async flow => {
		const pins = { project: "/project", user: "/user", session: "/sessions/a" };
		let current = pins;
		const writes: unknown[] = [];
		const host: Partial<AgentsHubDeps> = {
			definitionDestinations: () => current,
			saveDefinition: async (scope, _draft, original, dirs) => {
				writes.push([scope, original?.name, dirs]);
				return "/saved.md";
			},
		};
		await using h = await rosterHub(undefined, host);
		if (flow === "new draft") {
			h.type("n");
			await Bun.sleep(0);
			h.pick("name");
			h.type("fresh");
			h.type("\r");
			current = { ...pins, project: "/nested" };
			h.pick("save");
			expect(writes).toEqual([["project", undefined, pins]]);
		} else {
			h.type("\t");
			const state = h.position();
			current = { ...pins, session: "/sessions/b" };
			await using r = await rosterHub(undefined, host, false, state);
			r.pick("copy");
			r.pick("session");
			expect(writes).toEqual([["session", "dev", pins]]);
		}
	},
);
test("raw, copy, delete and model child actions are still reachable from the embedded definition", async () => {
	const remove = vi.fn(async () => {});
	await using h = await rosterHub([definition("dev", "project", { filePath: "/project/dev.md" })], {
		deleteDefinition: remove,
	});
	h.type("\t");
	await Bun.sleep(0);
	h.pick("raw");
	expect(h.shown().query).toContain('"name":"dev"');
	h.type("\x03");
	h.type("c");
	expect(h.ids()).toEqual(["user", "session"]);
	h.type("\x1b");
	h.type("\x1b[3~");
	expect(h.ids()).toContain("confirm");
	expect(remove).not.toHaveBeenCalled();
	h.type("\x1b");
	h.pick("model");
	expect(h.ids()).toContain("model:anthropic/claude-sonnet-4-5");
});
test("has no function-key bindings and F1 does not change the active screen or selection", async () => {
	await using h = await rosterHub();
	h.type(down);
	const selected = h.shown().selected;
	expect(
		h
			.shown()
			.actions?.flatMap(a => a.keys ?? [])
			.some(k => /^f\d+$/i.test(k)),
	).toBe(false);
	h.type("\x1bOP");
	expect(h.shown().selected).toBe(selected);
	expect(h.position().document).toBeUndefined();
	expect(h.onCancel).not.toHaveBeenCalled();
});
function authorEditor(generate: AgentsHubDeps["editor"]["generate"]) {
	const host = deps("normal");
	return {
		...host.editor,
		generate,
		author: {
			browserSource: host.browserSource,
			models: () => [sonnet],
			preview: () => ({ selector: "anthropic/claude-sonnet-4-5", effort: Effort.High, model: sonnet }),
			memory: new AuthorOverrideMemory(),
		},
	};
}
test("quick r runs through the host's author slot and the generated patch pins history until saved", async () => {
	const pending = Promise.withResolvers<{ fields: { description: string } }>();
	const requests: unknown[] = [];
	await using h = await rosterHub(undefined, {
		editor: authorEditor(async request => {
			requests.push(request);
			return pending.promise;
		}),
	});
	h.type("\t");
	await Bun.sleep(0);
	h.type("r");
	expect(requests).toMatchObject([{ target: "name", authorTarget: { kind: "role" } }]);
	expect(h.dashboard.blocksHistory()).toBe(true);
	pending.resolve({ fields: { description: "Generated description" } });
	await Bun.sleep(0);
	expect(h.position().document?.draft.description).toBe("Generated description");
	expect(h.dashboard.blocksHistory()).toBe(true);
});
async function classicDefinitions(
	agents = [definition("dev", "project", { description: "Development agent" }), definition("scout", "bundled")],
	overrides: Partial<AgentsHubDeps> = {},
) {
	let dashboard!: AgentsHubHandle;
	const host = { ...deps("normal"), loadAgents: async () => agents, ...overrides };
	const layer = mountLayer(
		() =>
			AgentsHub({
				deps: host,
				rows: () => 30,
				onCancel() {},
				ref: hub => {
					dashboard = hub;
				},
				focusPage: () => {
					const root = layer.term.surface.layer()[0];
					if (root) layer.term.focus(firstOfKind(root, "picker", "card"));
				},
			}),
		{ rows: 30, columns: 120, fullscreen: true },
	);
	await dashboard.reload();
	const click = (x: number, y: number) => {
		layer.handleInput(`\x1b[<0;${x + 1};${y + 1}M`);
		layer.handleInput(`\x1b[<0;${x + 1};${y + 1}m`);
	};
	return { ...layer, dashboard, click, [Symbol.dispose]: layer.dispose };
}
test("renders the full-height split frame with the scope strip and agent rows", async () => {
	using h = await classicDefinitions();
	const lines = h.lines(120);
	expect(lines).toHaveLength(30);
	const body = lines.join("\n");
	expect(body).toMatch(/User.*Project.*Session/);
	for (const label of ["Agents", "bundled", "dev", "scout", "+ New agent", "Edit dev", "Tools", "Inherits"])
		expect(body).toContain(label);
	expect(lines.some(l => l.includes("│") && l.includes("Description") && l.includes("Development"))).toBe(true);
});
test("the roster widens to show a long agent name whole and every line stays inside the frame", async () => {
	const name = "soul-roundtable-astrophysicist";
	using h = await classicDefinitions([
		definition(name, "project", { description: "long ".repeat(60) }),
		definition("dev", "project"),
	]);
	for (const width of [120, 80]) {
		const lines = h.lines(width);
		for (const line of lines) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(width);
		if (width === 120) expect(lines.some(l => l.split("│")[1]?.includes(name))).toBe(true);
	}
});
test("at 80 columns a long origin tag leaves the detail pane's field values visible", async () => {
	using h = await classicDefinitions([
		definition("dev", "project", { description: "Development agent" }),
		definition("security-reviewer", "bundled", { overriddenBy: "session" }),
	]);
	const lines = h.lines(80);
	for (const l of lines) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(80);
	expect(lines.find(l => l.includes("Description"))).toMatch(/Description\s+Developmen/);
});
test("at 80 columns the empty-scope invitation wraps instead of losing Press n", async () => {
	using h = await classicDefinitions();
	h.handleInput("\x13");
	const roster = h
		.lines(80)
		.map(l => l.split("│")[1]?.trim() ?? "")
		.join(" ")
		.replace(/\s+/g, " ");
	expect(roster).toContain("No Session definitions yet. Press n to create one here.");
});
test("a narrow right pane routes clicks to the painted field, without an inner frame offset", async () => {
	using h = await classicDefinitions();
	h.handleInput("\t");
	await Bun.sleep(0);
	const lines = h.lines(44);
	const y = lines.findIndex(l => l.includes("Description"));
	expect(y).toBeGreaterThan(0);
	h.click(lines[y]!.indexOf("Description"), y);
	await Bun.sleep(0);
	h.handleInput("!");
	h.handleInput("\r");
	expect(h.dashboard.position().document?.draft.description).toBe("Development agent!");
});
test("SGR clicks reach the mounted author panel's rows while clicks outside it stay blocked", async () => {
	const requests: unknown[] = [];
	using h = await classicDefinitions(undefined, {
		editor: authorEditor(request => {
			requests.push(request);
			return new Promise(() => {});
		}),
	});
	h.handleInput("\t");
	await Bun.sleep(0);
	h.handleInput("R");
	await Bun.sleep(0);
	const lines = h.lines(120);
	const y = lines.findIndex(l => l.includes("Generate draft"));
	expect(y).toBeGreaterThan(0);
	h.click(0, y);
	expect(requests).toEqual([]);
	expect(h.text()).toContain("Generate draft");
	h.click(lines[y]!.indexOf("Generate draft"), y);
	expect(requests).toMatchObject([{ target: "name", authorTarget: { kind: "role" } }]);
});
test("n types literally in search but creates directly from the roster or a clean definition", async () => {
	await using h = await rosterHub();
	h.type("/n");
	h.type("\t");
	h.type("\x1b[Z");
	expect(h.position().filter).toMatchObject({ value: "n", focused: true });
	expect(h.position().document).toBeUndefined();
	h.type("\x03");
	h.type("n");
	await Bun.sleep(0);
	expect(h.position().document?.draft).toEqual({ name: "", description: "", systemPrompt: "" });
	h.type("\x1b[Z");
	await Bun.sleep(0);
	expect(h.position().rosterFocused).toBe(true);
	h.type("\t");
	await Bun.sleep(0);
	expect(h.shown().selected).toBe("name");
	h.type("\x1b");
	await Bun.sleep(0);
	h.type("\t");
	await Bun.sleep(0);
	expect(h.position().document?.original?.name).toBe("dev");
	h.type("n");
	expect(h.position().document?.draft.name).toBe("");
	expect(h.shown().selected).toBe("name");
});
