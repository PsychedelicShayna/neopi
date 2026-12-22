import { getSupportedThinkingLevels } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import { SpawnScreen } from "../src/modes/spawn-screen";
import type { AgentLauncher, SpawnDraft } from "@oh-my-pi/pi-coding-agent/neopi/agent-launcher";

import { getKeybindings, setKeybindings, KeybindingsManager } from "../src/config/keybindings/keybindings";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import { HookEditor } from "../src/ui/overlays/panels/hook-dialogs";
import type { HookEditorOptions } from "../src/modes/view-model/overlays/hook-editor";
import { firstOfKind, mountLayer, type LayerTerminal } from "./helpers/layer-terminal";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { spyOn } from "bun:test";
import * as launchers from "../src/neopi/agent-launcher";
import { nativeShell } from "./helpers/native-shell";
import { SelectorController } from "../src/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "../src/modes/types";
const layers: LayerTerminal[] = [];
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!model) throw new Error("Expected the bundled Sonnet model for the spawn screen fixture.");
const selector = `${model.provider}/${model.id}`;
let previousBindings = getKeybindings();
let previousVim = false;

beforeEach(() => {
	previousBindings = getKeybindings();
	previousVim = getMenuSearchVimMode();
	setKeybindings(KeybindingsManager.inMemory());
	setMenuSearchVimMode(false);
});

afterEach(() => {
	for (const layer of layers.splice(0)) layer.dispose();
	setKeybindings(previousBindings);
	setMenuSearchVimMode(previousVim);
});

function createScreen() {
	const defaults: Record<string, Partial<SpawnDraft>> = {
		scout: { model: `${selector}:low`, tools: ["read"], prewalk: "off" },
		task: { model: `${selector}:high`, tools: ["read", "task"], delegation: "*", prewalk: "on", advisor: "on" },
		advisor: { model: `${selector}:medium`, tools: ["read"] },
	};
	const read = { value: "read", label: "read" };
	const launcher: AgentLauncher = {
		presets: [
			{ type: "scout", description: "Explore", tools: [read] },
			{ type: "scout@slow", description: "Literal", tools: [read] },
			{ type: "task", description: "Work", tools: [read, { value: "task", label: "task" }] },
			{
				type: "advisor",
				advisorSeat: true,
				description: "Advise",
				tools: [read, { value: "advise", label: "advise", disabled: true }],
			},
		],
		resolveSpec: spec => {
			if (spec.startsWith('"')) return { type: JSON.parse(spec), name: "Amber", assignment: "", tools: ["read"] };
			const separator = spec.indexOf("@");
			const type = separator < 0 ? spec : spec.slice(0, separator);
			return {
				type,
				name: "Amber",
				assignment: "",
				...defaults[type],
				...(separator < 0 ? {} : { model: spec.slice(separator + 1) }),
			};
		},
		launch: vi.fn(async () => "Launched"),
	};

	const done = vi.fn<(draft: SpawnDraft | undefined) => void>();
	const externalEditor = vi.fn(async (text: string) => `${text}\nsecond line`);

	const modelScreen: SpawnScreen = new SpawnScreen({
		focus: () => {
			const root = layer.term.surface.layer()[0]!;
			layer.term.focus(firstOfKind(root, "editor") ?? firstOfKind(root, "picker"));
		},
		vim: () => (getMenuSearchVimMode() ? { startMode: () => "insert" } : undefined),
		launcher,
		browserSource: createModelBrowserSource(Settings.isolated()),
		getAvailableModels: () => [model],
		workspace: "Workspace: /repo",
		externalEditor,
		done,
	});

	const layer: LayerTerminal = mountLayer(() => modelScreen.view(), { fullscreen: true });
	layers.push(layer);
	const screen = {
		...layer,
		model: modelScreen,
		picker() {
			const node = firstOfKind(layer.term.surface.layer()[0]!, "picker");
			if (!node) throw Error("expected picker");
			return node;
		},
	};
	return { screen, done, externalEditor, launcher };
}
type Mounted = ReturnType<typeof createScreen>["screen"];
function rows(screen: Mounted) {
	return (screen.picker().props() as TspPickerProps).items ?? [];
}
function activate(screen: Mounted, item: string) {
	bubbleEvent([screen.picker()], { type: "activate", key: "", item });
}
function selectType(screen: Mounted, type: string): void {
	activate(screen, "type");
	activate(screen, type);
}

test("picker selection and restoration treat punctuation in preset names literally", () => {
	const { screen } = createScreen();
	selectType(screen, "scout@slow");
	const saved = screen.model.navigationSnapshot();
	expect(saved).toMatchObject({ draft: { type: "scout@slow" } });
	selectType(screen, "task");
	screen.model.restoreNavigation(saved);
	expect(screen.model.navigationSnapshot()).toMatchObject({ draft: { type: "scout@slow" } });
});

test("type switching refreshes defaults; task checkbox gates delegation; fixed tools stay checked", () => {
	const { screen } = createScreen();
	expect(rows(screen).map(row => row.id)).not.toContain("delegation");
	expect(rows(screen).find(row => row.id === "item:read")?.label).toBe("[x] read");

	selectType(screen, "task");
	let display = Bun.stripANSI(screen.render(120).join("\n"));
	for (const value of [
		`${selector}:high`,
		"Delegation",
		"Amber",
		"Prewalk",
		"Advisor",
		"Assignment",
		"Workspace: /repo",
	])
		expect(display).toContain(value);
	activate(screen, "item:task");
	expect(rows(screen).map(row => row.id)).not.toContain("delegation");
	expect(rows(screen).find(row => row.id === "item:task")?.label).toBe("[ ] task");
	activate(screen, "item:task");
	expect(rows(screen).map(row => row.id)).toContain("delegation");

	selectType(screen, "advisor");
	display = Bun.stripANSI(screen.render(120).join("\n"));
	expect(display).toContain(`${selector}:medium`);
	expect(rows(screen).find(row => row.id === "item:advise")).toMatchObject({ label: "[x] advise", disabled: true });
	for (const id of ["delegation", "prewalk", "advisor", "item:task"])
		expect(rows(screen).map(row => row.id)).not.toContain(id);
});

test("only Launch returns the draft, with a real supported effort and externally edited multiline assignment", async () => {
	const { screen, done, externalEditor } = createScreen();
	activate(screen, "launch");
	expect(done).not.toHaveBeenCalled();
	expect((screen.picker().props() as TspPickerProps).selected).toBe("assignment");
	expect(Bun.stripANSI(screen.render(120).join("\n"))).toContain("Add an assignment");

	activate(screen, "model");
	activate(screen, selector);
	const efforts = getSupportedThinkingLevels(model);
	expect(rows(screen).map(row => row.id)).toEqual(["", "auto", ...efforts]);
	const effort = efforts.at(-1)!;
	activate(screen, effort);

	activate(screen, "assignment");
	screen.handleInput("first line");
	screen.handleInput("\x07");
	await Promise.resolve();
	expect(externalEditor).toHaveBeenCalledWith("first line");
	screen.handleInput("\x1b");
	expect(done).not.toHaveBeenCalled();
	activate(screen, "launch");
	expect(done).toHaveBeenCalledWith(
		expect.objectContaining({
			model: `${formatModelStringWithRouting(model)}:${effort}`,
			assignment: "first line\nsecond line",
			name: "Amber",
		}),
	);
});

test("spawn model sheet shows an invalid regex without a stale Use model action", () => {
	const { screen } = createScreen();
	activate(screen, "model");
	for (const key of "/re:(") screen.handleInput(key);
	const picker = screen.picker().props() as TspPickerProps;
	expect(picker).toMatchObject({
		state: "error",
		message: expect.stringMatching(/invalid regex/i),
		order: [],
		selected: null,
	});
	expect(picker.actions?.map(action => action.id)).toEqual(["close"]);
	bubbleEvent([screen.picker()], { type: "action", key: "", act: "use", mods: [] });
	activate(screen, selector);
	expect(screen.picker().props()).toMatchObject({ state: "error", selected: null });
});

test("assignment uses Vim when enabled; Escape navigates, app.interrupt cancels the draft", () => {
	const { screen, done } = createScreen();
	setMenuSearchVimMode(true);
	setKeybindings(KeybindingsManager.inMemory({ "app.interrupt": "ctrl+x" }));
	activate(screen, "assignment");
	screen.handleInput("remove");
	screen.handleInput("\x1b");
	expect(firstOfKind(screen.term.surface.layer()[0]!, "editor")?.kind).toBe("editor");
	screen.handleInput("dd");
	screen.handleInput("iKeep this");
	screen.handleInput("\x1b");
	screen.handleInput("\x1b");
	expect(rows(screen).map(row => row.id)).toContain("assignment");
	expect(Bun.stripANSI(screen.render(120).join("\n"))).toContain("Keep this");
	expect(done).not.toHaveBeenCalled();
	activate(screen, "assignment");
	screen.handleInput("\x18");
	expect(done).toHaveBeenCalledTimes(1);
	expect(done).toHaveBeenCalledWith(undefined);
});

test.each([
	["\r", "Inspect the source."],
	["\x1b", undefined],
	["\x03", undefined],
] as const)("the assignment-only command handles %j in the shared editor", async (key, expected) => {
	let editor!: LayerTerminal;
	const mode = {
		showHookEditor(title: string, prefill: string | undefined, _dialog: unknown, options: HookEditorOptions) {
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			editor = mountLayer(
				() => HookEditor({ title, prefill, options, onSubmit: resolve, onCancel: () => resolve(undefined) }),
				{ focusKind: "editor" },
			);
			layers.push(editor);
			return promise;
		},
	} as unknown as InteractiveMode;
	const result = InteractiveMode.prototype.showSpawnAssignment.call(mode);
	editor.handleInput("Inspect the source.");
	editor.handleInput(key);
	expect(await result).toBe(expected);
});

test("Space toggles delegation in order but remains text in a filter", () => {
	const { screen } = createScreen();
	selectType(screen, "task");
	activate(screen, "delegation");
	screen.press("down", "down", "space", "down", "space");
	expect(rows(screen).map(r => r.label)).toContain("[1] scout");
	expect(rows(screen).map(r => r.label)).toContain("[2] scout@slow");
	screen.handleInput("/scout ");
	expect((screen.picker().props() as TspPickerProps).query).toBe("scout ");
	expect(screen.model.navigationSnapshot()).toMatchObject({ draft: { delegation: ["scout", "scout@slow"] } });
});
test("Back settles the original spawn and Forward restores its draft for one launch", async () => {
	await using ui = await nativeShell();
	const { launcher } = createScreen();
	const manager = { getSessionId: () => "one", getSessionFile: () => undefined, getCwd: () => "/repo" };
	const ctx = {
		shell: ui.shell,
		settings: Settings.isolated(),
		sessionManager: manager,
		session: { modelRegistry: { getAvailable: () => [model] } },
		composer: { field: null, completing: () => false },
		dialogVim: () => undefined,
		showStatus: vi.fn(),
		showError: vi.fn(),
	} as unknown as InteractiveModeContext;
	const ctl = new SelectorController(ctx);
	const fresh = { ...launcher, launch: vi.fn(async () => "Launched") };
	using discovery = spyOn(launchers, "createAgentLauncher").mockResolvedValue(fresh);
	const first = ctl.showSpawn(launcher);
	const choose = (item: string) => ui.send({ ev: "activate", sf: ui.sf, id: ui.node("picker").id, item });
	choose("assignment");
	ui.type("check the log");
	expect(ctl.navigateMenuHistory(-1)).toBe(true);
	expect(ui.node("editor").p.text).toBe("check the log");
	ui.type("\x1b");
	expect(ctl.navigateMenuHistory(-1)).toBe(true);
	expect(await first).toBeUndefined();
	expect(launcher.launch).not.toHaveBeenCalled();
	expect(ctl.navigateMenuHistory(1)).toBe(true);
	await Promise.resolve();
	expect(discovery).toHaveBeenCalledWith(ctx.session);
	choose("launch");
	await Promise.resolve();
	expect(launcher.launch).not.toHaveBeenCalled();
	expect(fresh.launch).toHaveBeenCalledTimes(1);
	expect(fresh.launch).toHaveBeenCalledWith(expect.objectContaining({ assignment: "check the log" }));
});

test("a filtered Launch reveals the missing field, and an invalid filter cannot target stale rows", () => {
	const { screen, done } = createScreen();
	screen.handleInput("/re:(");
	expect(screen.picker().props()).toMatchObject({
		state: "error",
		message: expect.stringMatching(/invalid regex/i),
		items: [],
		selected: null,
		actions: [{ id: "close" }],
	});
	expect(screen.text()).toMatch(/invalid regex/i);
	activate(screen, "assignment");
	expect(screen.model.blocksMenuHistory).toBe(false);
	screen.press("escape");
	screen.handleInput("/launch");
	const confirm = () => bubbleEvent([screen.picker()], { type: "action", key: "picker", act: "confirm", mods: [] });
	confirm();
	expect(screen.picker().props()).toMatchObject({ query: "launch", selected: "launch" });
	confirm();
	expect(screen.picker().props()).toMatchObject({ query: null, selected: "assignment" });
	expect(screen.text()).toContain("Add an assignment");
	expect(done).not.toHaveBeenCalled();
});
