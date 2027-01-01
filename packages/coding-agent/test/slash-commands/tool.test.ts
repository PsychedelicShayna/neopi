import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { settingsToolEntries } from "@oh-my-pi/pi-coding-agent/config/tool-settings";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createToolCommandState, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { SettingsList } from "@oh-my-pi/pi-tui/components/settings-list";
import type { DescribeContext } from "@oh-my-pi/pi-tui/native/node";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { ensureThemeSync } from "@oh-my-pi/pi-tui/theme/theme";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const disposals: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of disposals.splice(0)) await dispose();
});

function harness(inventory = false) {
	const execute = vi.fn(async (_id: string, _args: unknown, _signal?: AbortSignal) => ({
		content: [{ type: "text" as const, text: "executed" }],
	}));
	const stream = vi.fn(() => {
		throw new Error("Human tool invocation must not call a model");
	});
	const makeTool = (name: string): Tool => ({
		name,
		label: name,
		description: `Docs for ${name}`,
		summary: `Summary for ${name}`,
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		examples: [{ call: { path: "notes.txt" } }],
		execute,
	});
	const read = makeTool("read");
	const device = { ...makeTool("mcp:Server/Query"), loadMode: "discoverable" as const };
	const { summary: _summary, ...inactive } = makeTool("inactive");
	const registry = new Map([read, device, inactive].map(tool => [tool.name, tool]));
	const evalBound = inventory ? makeTool("mcp__fixture_eval") : undefined;
	if (evalBound) registry.set(evalBound.name, evalBound);
	if (inventory) registry.set("edit", { ...makeTool("edit"), customWireName: "apply_patch" });
	const settings = Settings.isolated();
	const source: ToolSession = {
		cwd: os.tmpdir(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		toolRegistry: registry,
	};
	const toolCommands = createToolCommandState(source, registry, new Set(registry.keys()), new Set([device.name]));
	source.toolCommands = toolCommands;
	const auth = createInMemoryAuthStorage();
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				tools: [read],
				systemPrompt: ["Test"],
				messages: [],
			},
			streamFn: stream,
		}),
		sessionManager: SessionManager.inMemory(os.tmpdir()),
		settings,
		modelRegistry: new ModelRegistry(auth, path.join(os.tmpdir(), "tool-slash-models.yml")),
		evalBoundToolNames: evalBound ? [evalBound.name] : undefined,
		toolRegistry: registry,
		builtInToolNames: ["read", "edit"],
		toolCommands,
	});
	disposals.push(async () => {
		await session.dispose();
		auth.close();
	});
	source.getEnabledToolNames = () => session.getEnabledToolNames();
	source.isToolActive = name => session.getActiveToolNames().includes(name);
	const reports: string[] = [];
	const setText = vi.fn();
	const showError = vi.fn();
	const ctx = {
		session,
		editor: { setText },
		showError,
		showStatus: vi.fn(),
		handleToolCatalogCommand: (name?: string) => reports.push(session.getToolCatalogDocs(name)),
	} as unknown as InteractiveModeContext;
	return { session, source, registry, device, execute, stream, reports, setText, showError, runtime: { ctx } };
}

describe("Settings Tools catalogue", () => {
	const cx: DescribeContext = {
		cols: 120,
		dark: true,
		reduceMotion: false,
		supports: () => true,
		feature: () => true,
	};

	function settingsPanel(prepareRegistry?: (registry: ReadonlyMap<string, Tool>) => void) {
		ensureThemeSync();
		const fixture = harness(true);
		prepareRegistry?.(fixture.registry);
		const host = createSettingsHost(fixture.session.settings, "session");
		const onChange = vi.fn();
		const selector = new SettingsSelectorComponent(
			{
				settings: host,
				tools: () => settingsToolEntries(fixture.session.getToolInventory()),
				plugins: createPluginSettingsHost(os.tmpdir()),
				availableThinkingLevels: [],
				thinkingLevel: undefined,
				availableThemes: [],
				providers: [],
			},
			{ onChange, onCancel: () => {} },
		);
		disposals.push(async () => selector.dispose());
		const prefs = (): TspPrefsProps => {
			const page = selector.describe(cx);
			if (page.k !== "prefs" || !page.p) throw new Error("Expected native preferences");
			return page.p;
		};
		selector.handleNativeEvent({ type: "action", act: "page", value: "tools", key: "", mods: [] });
		return { ...fixture, selector, prefs, host, onChange };
	}

	it("renders each builtin once and groups available tools by the live canonical catalogue", () => {
		const { prefs, session, host, device, execute } = settingsPanel();
		const [available, other] = prefs().sections.filter(section => section.rows.length > 0);
		expect(available?.id).toBe("in-this-session");
		expect(other?.id).toBe("other-tools");
		const enabled = session
			.getToolCatalogEntries()
			.map(tool => tool.name)
			.sort();
		expect(available?.rows.map(row => row.label).sort()).toEqual(enabled);
		expect(other?.rows.find(row => row.label === "edit")?.hint).toContain("Called as apply_patch");
		const allNames = [...available!.rows, ...other!.rows].map(row => row.label).sort();
		expect(allNames).toEqual(
			[...BUILTIN_TOOL_NAMES, ...HIDDEN_TOOL_NAMES, device.name, "mcp__fixture_eval", "inactive"].sort(),
		);
		for (const [name, status] of [
			["read", "Direct"],
			[device.name, "Via command"],
			["mcp__fixture_eval", "Via eval"],
		]) {
			expect(available?.rows.find(row => row.label === name)?.control).toEqual({
				k: "action",
				label: status,
				act: "tool-settings",
			});
		}
		for (const row of settingsToolEntries(session.getToolInventory())) {
			expect(host.entries.filter(entry => entry.path === row.setting)).toHaveLength(1);
		}
		expect(execute).not.toHaveBeenCalled();
	});

	it("uses a supported text hint in Preferences and a muted span in the generic native card", () => {
		const { prefs, selector } = settingsPanel();
		const preferencesRow = prefs()
			.sections.find(section => section.id === "other-tools")
			?.rows.find(row => row.label === "irc");
		expect(preferencesRow?.hint).toMatch(/^Unavailable · Not loaded for this session/);
		expect(preferencesRow?.control).toEqual({ k: "action", label: "Open setting", act: "tool-settings" });
		expect(preferencesRow?.disabled).toBeUndefined();
		expect(preferencesRow).not.toHaveProperty("muted");

		const fallbackContext: DescribeContext = { ...cx, supports: kind => kind !== "prefs" };
		const card = selector.describe(fallbackContext);
		const list = card.c?.find(child => child instanceof SettingsList);
		const listNode = list?.describe(fallbackContext).c?.find(child => "k" in child && child.k === "list");
		if (!list || !listNode || !("k" in listNode)) throw new Error("Expected generic native settings list");
		const row = listNode.c?.find(child => "k" in child && child.key === "__tool:irc");
		expect(row).toMatchObject({ k: "item", p: { label: [{ t: "irc", s: "muted" }] } });
		list.handleNativeEvent({ type: "activate", item: "__tool:irc", key: "list" });
		expect(prefs().focus).toBe("task.crossInstance");
	});

	it("does not read a registered tool's description even when it has no summary", () => {
		const describeTool = vi.fn(() => "/private/workspace/profile.txt");
		const { prefs } = settingsPanel(registry => {
			const tool = registry.get("inactive")!;
			expect(tool.summary).toBeUndefined();
			Object.defineProperty(tool, "description", { get: describeTool });
		});
		expect(JSON.stringify(prefs().sections)).not.toContain("/private/workspace");
		expect(describeTool).not.toHaveBeenCalled();
	});

	it("keeps registered tool summaries out of Settings", () => {
		const { prefs, device } = settingsPanel();
		expect(device.summary).toBe("Summary for mcp:Server/Query");
		const row = prefs()
			.sections.find(section => section.id === "in-this-session")
			?.rows.find(entry => entry.label === device.name);
		expect(row?.hint).toContain("Registered tool");
		expect(row?.hint).not.toContain(device.summary!);
	});

	it("updates a mounted tool arriving in an open panel without leaking a removed registration", () => {
		const { prefs, source, registry, device } = settingsPanel();
		const mounts = source.toolCommands!.mountedNames;
		const name = "mcp__late_tool";
		prefs();
		registry.set(name, { ...device, name });
		mounts.add(name);
		expect(
			prefs()
				.sections.find(section => section.id === "in-this-session")
				?.rows.find(row => row.label === name)?.control,
		).toMatchObject({ label: "Via command" });
		mounts.delete(name);
		expect(
			prefs()
				.sections.find(section => section.id === "other-tools")
				?.rows.find(row => row.label === name)?.hint,
		).toContain("Unavailable · Loaded but not enabled");
		registry.delete(name);
		expect(
			prefs()
				.sections.flatMap(section => section.rows)
				.some(row => row.label === name),
		).toBe(false);
	});

	it("links IRC and Chronicler recall to their existing settings without changing scope or values", () => {
		const { prefs, host, selector, onChange, session } = settingsPanel();
		for (const [tool, page, setting] of [
			["irc", "tasks", "task.crossInstance"],
			["chronicle_recall", "chronicler", "chronicler.recall.enabled"],
		]) {
			prefs();
			selector.handleNativeEvent({ type: "select", item: `__tool:${tool}`, key: "" });
			selector.handleInput(" ");
			selector.handleInput("\x7f");
			expect(prefs().page).toBe("tools");
			if (tool === "irc") selector.handleInput("\r");
			else
				selector.handleNativeEvent({
					type: "action",
					act: "tool-settings",
					value: `__tool:${tool}`,
					key: "",
					mods: [],
				});
			const opened = prefs();
			expect(opened.page).toBe(page);
			expect(opened.focus).toBe(setting);
			expect(opened.sections.flatMap(section => section.rows).filter(row => row.id === setting)).toHaveLength(1);
			expect(host.scope).toBe("session");
			expect(host.own?.(setting)).toBeUndefined();
			selector.handleNativeEvent({ type: "action", act: "page", value: "tools", key: "", mods: [] });
		}
		expect(onChange).not.toHaveBeenCalled();
		expect(session.getToolCatalogEntries().some(tool => tool.name === "irc")).toBe(false);
	});
});

describe("/tool: catalog", () => {
	it("lists the enabled registry and shares docs with tool:// without invocation", async () => {
		const h = harness();
		expect(await executeBuiltinSlashCommand("/tool:", h.runtime)).toBe(true);
		expect(h.reports[0]).toContain("tool://read");
		expect(h.reports[0]).toContain("tool://mcp%3AServer%2FQuery");
		expect(h.reports[0]).not.toContain("inactive");
		expect(h.session.getToolCatalogEntries().map(tool => tool.name)).toEqual(["read", h.device.name]);
		expect(await executeBuiltinSlashCommand(`/tool:${h.device.name}`, h.runtime)).toBe(true);
		const resource = await new InternalUrlRouter().resolve(`tool://${encodeURIComponent(h.device.name)}`, {
			session: h.source,
		});
		expect(h.reports[1]).toBe(String(resource.content));
		expect(h.reports[1]).toContain("## Schema");
		expect(h.reports[1]).toContain("## Examples");
		expect(h.reports[1]).toContain("## Restrictions");
		expect(h.execute).not.toHaveBeenCalled();
		expect(h.setText).toHaveBeenCalledWith("");
	});

	it("reads registry replacements instead of caching a second schema catalog", async () => {
		const h = harness();
		h.registry.set(h.device.name, { ...h.device, description: "Replacement docs" });
		await executeBuiltinSlashCommand(`/tool:${h.device.name}`, h.runtime);
		expect(h.reports[0]).toContain("Replacement docs");
		expect(h.session.getToolCatalogDocs("inactive")).toContain('No enabled tool named "inactive"');
	});

	it("executes JSON and key=value calls through the journal without a model turn", async () => {
		const h = harness();
		expect(await executeBuiltinSlashCommand('/tool:read {"path":"notes.txt"}', h.runtime)).toBe(true);
		expect(await executeBuiltinSlashCommand('/tool:read path="other notes.txt"', h.runtime)).toBe(true);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.execute).toHaveBeenCalledTimes(2);
		expect(h.execute.mock.calls.map(call => call[1])).toEqual([{ path: "notes.txt" }, { path: "other notes.txt" }]);
		expect(h.session.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
		expect(h.session.sessionManager.getBranch().filter(entry => entry.type === "message")).toHaveLength(6);
		expect(h.stream).not.toHaveBeenCalled();
	});

	it("validates before execution and records the ordinary error result", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/tool:read {}", h.runtime);
		expect(h.execute).not.toHaveBeenCalled();
		expect(h.session.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "read", isError: true });
		expect(h.stream).not.toHaveBeenCalled();
	});

	it("keeps disabled tools uncallable and malformed arguments out of the transcript", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/tool:inactive path=notes.txt", h.runtime);
		await executeBuiltinSlashCommand('/tool:read {"path":', h.runtime);
		expect(h.showError).toHaveBeenCalledTimes(2);
		expect(h.execute).not.toHaveBeenCalled();
		expect(h.session.messages).toEqual([]);
	});

	it("invokes mounted tools by their exact case-sensitive canonical names", async () => {
		const h = harness();
		await executeBuiltinSlashCommand(`/tool:${h.device.name} path=notes.txt`, h.runtime);
		expect(h.showError).not.toHaveBeenCalled();
		expect(h.execute).toHaveBeenCalledTimes(1);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: h.device.name });
	});

	it.each(["allow_once", "reject_once"] as const)("honors ACP approval %s", async decision => {
		const h = harness();
		h.registry.set("bash", {
			...h.registry.get("read")!,
			name: "bash",
			approval: { tier: "exec", policy: "prompt" },
		});
		await h.session.setActiveToolsByName(["bash"]);
		const requestPermission = vi.fn(async () => ({
			outcome: "selected" as const,
			optionId: decision,
			kind: decision,
		}));
		h.session.setClientBridge({ capabilities: { requestPermission: true }, requestPermission });
		await executeBuiltinSlashCommand("/tool:bash path=notes.txt", h.runtime);
		expect(requestPermission).toHaveBeenCalledTimes(1);
		expect(h.execute).toHaveBeenCalledTimes(decision === "allow_once" ? 1 : 0);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "toolResult", isError: decision === "reject_once" });
		expect(h.stream).not.toHaveBeenCalled();
	});

	it("cancels through session abort and preserves a newer detached composer draft", async () => {
		const h = harness();
		const started = Promise.withResolvers<void>();
		h.execute.mockImplementation(async (_id, _args, signal) => {
			const stopped = Promise.withResolvers<void>();
			signal!.addEventListener("abort", () => stopped.resolve(), { once: true });
			started.resolve();
			await stopped.promise;
			signal!.throwIfAborted();
			return { content: [{ type: "text", text: "unreachable" }] };
		});
		const invocation = executeBuiltinSlashCommand("/tool:read path=notes.txt", { ...h.runtime, draftDetached: true });
		await started.promise;
		await expect(h.session.invokeTool("read", { path: "second.txt" })).rejects.toThrow("current operation");
		await h.session.abort();
		await invocation;
		expect(h.session.isStreaming).toBe(false);
		expect(h.session.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
		expect(h.setText).not.toHaveBeenCalled();
		expect(h.stream).not.toHaveBeenCalled();
	});

	it("leaves /force as a next-model-turn hint", async () => {
		const h = harness();
		const force = vi.spyOn(h.session, "setForcedToolChoice");
		await executeBuiltinSlashCommand("/force:read", h.runtime);
		expect(force).toHaveBeenCalled();
		expect(h.execute).not.toHaveBeenCalled();
		expect(h.session.messages).toEqual([]);
	});

	it("preserves a newer detached draft", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/tool:read", { ...h.runtime, draftDetached: true });
		expect(h.setText).not.toHaveBeenCalled();
	});
});
