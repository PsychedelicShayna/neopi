import { afterEach, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createInteractiveModeContext } from "./interactive-mode-context";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createToolCommandState, type Tool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createInMemoryAuthStorage } from "./agent-session-setup";

export const disposals: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of disposals.splice(0)) await dispose();
});

export function harness(inventory = false) {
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
	const showError = vi.fn();
	const ctx = createInteractiveModeContext({
		session,
		sessionManager: session.sessionManager,
		settings,
		showError,
		showStatus: vi.fn(),
		handleToolCatalogCommand: (name?: string) => reports.push(session.getToolCatalogDocs(name)),
	});
	return { session, source, registry, device, execute, stream, reports, showError, runtime: { ctx } };
}
