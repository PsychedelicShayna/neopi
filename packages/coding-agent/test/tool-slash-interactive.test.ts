import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import type { AutocompleteProvider } from "../src/autocomplete/autocomplete";
import { initTheme } from "../src/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const scratchRoot = path.join(os.homedir(), ".cache", "npi-canary");

describe("live /tool: command reports and completion", () => {
	let tempDir: TempDir;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let terminal: ModeTerminal;
	let provider: AutocompleteProvider;
	let releaseCapture: (() => void) | undefined;
	const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "executed" }] }));

	beforeAll(() => initTheme());

	beforeEach(async () => {
		resetSettingsForTest();
		await fs.mkdir(scratchRoot, { recursive: true });
		tempDir = await TempDir.create(path.join(scratchRoot, "tool-slash-test-"));
		vi.spyOn(os, "homedir").mockReturnValue(tempDir.path());
		execute.mockClear();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		auth = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const registry = new ModelRegistry(auth, path.join(tempDir.path(), "models.yml"));
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 in model registry");
		const makeTool = (name: string): Tool => ({
			name,
			label: name,
			description: `Docs for ${name}`,
			parameters: { type: "object", properties: {} },
			execute,
		});
		const read = makeTool("read");
		const mission = makeTool("mission");
		const disabled = makeTool("disabled");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, tools: [read, mission], systemPrompt: ["Test"], messages: [] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: registry,
			toolRegistry: new Map([read, mission, disabled].map(tool => [tool.name, tool])),
		});
		terminal = createModeTerminal({ columns: 120, rows: 32 });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		mode.addAutocompleteProvider(base => {
			provider = base;
			return base;
		});
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await terminal.settle();
	});

	afterEach(async () => {
		releaseCapture?.();
		releaseCapture = undefined;
		mode?.stop();
		await mode?.shell.stop();
		terminal?.dispose();
		await session?.dispose();
		auth?.close();
		await tempDir?.remove();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	function screen(): string {
		return terminal.screen().join("\n");
	}

	async function enter(command: string): Promise<void> {
		terminal.type(command);
		await terminal.waitFor(() => mode.composer.text() === command);
		terminal.press("enter");
	}

	it.each(["missing", "disabled", "xd://read", "raed"])(
		"Enter on /tool:%s resolves to a report without invoking or sending to the agent",
		async name => {
			const command = `/tool:${name}`;
			const blocks = mode.shell.transcript.shownBlocks().length;
			await enter(command);
			await terminal.waitFor(() => screen().includes(`No enabled tool named "${name}"`));
			expect(screen()).toContain("Nearest enabled matches:");
			expect(screen()).toContain("/tool:read");
			expect(screen()).not.toContain("/tool:disabled");
			if (name === "raed") expect(screen().indexOf("/tool:read")).toBeLessThan(screen().indexOf("/tool:mission"));
			expect(mode.shell.transcript.shownBlocks()).toHaveLength(blocks);
			expect(session.messages).toEqual([]);
			expect(execute).not.toHaveBeenCalled();
			terminal.press("escape");
			await terminal.waitFor(() => !screen().includes("No enabled tool named"));
			terminal.type("draft after report");
			await terminal.waitFor(() => mode.composer.text() === "draft after report");
		},
	);

	it("Enter invokes directly, renders the ordinary result card, and replays it", async () => {
		const stream = vi.spyOn(session.agent, "streamFn").mockImplementation(() => {
			throw new Error("Unexpected provider call");
		});
		const command = "/tool:read {}";
		await enter(command);
		await terminal.waitFor(() => screen().includes("executed"));
		await mode.waitForSubmissionDispatches();
		expect(execute).toHaveBeenCalledTimes(1);
		expect(session.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "read" });
		expect(mode.pendingTools.size).toBe(0);
		const transcript = mode.shell.transcript;
		const live = transcript.shownBlocks().filter(block => !block.head);
		expect(live.length).toBeGreaterThan(0);
		mode.rebuildChatFromMessages();
		expect(transcript.shownBlocks().some(block => live.includes(block))).toBe(false);
		await terminal.settle();
		expect(screen()).toContain("executed");
		expect(screen()).toContain("read");
		expect(stream).not.toHaveBeenCalled();
		terminal.type("next draft");
		await terminal.waitFor(() => mode.composer.text() === "next draft");
	});

	it("Ctrl+C cancels a human call and leaves the composer usable", async () => {
		const started = Promise.withResolvers<void>();
		const tool = session.getToolCatalogTool("mission")!;
		vi.spyOn(tool, "execute").mockImplementation(async (_id, _args, signal) => {
			const stopped = Promise.withResolvers<void>();
			releaseCapture = stopped.resolve;
			signal!.addEventListener("abort", () => stopped.resolve(), { once: true });
			started.resolve();
			await stopped.promise;
			signal!.throwIfAborted();
			return { content: [] };
		});
		await enter("/tool:mission {}");
		await started.promise;
		terminal.press("ctrl+c");
		await mode.waitForSubmissionDispatches();
		expect(session.isStreaming).toBe(false);
		expect(session.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
		terminal.type("draft after cancel");
		await terminal.waitFor(() => mode.composer.text() === "draft after cancel");
	});

	async function toolCompletions(): Promise<string[]> {
		const query = "/tool ";
		const result = await provider.getSuggestions([query], 0, query.length);
		return result?.items.map(item => item.value.trimEnd()) ?? [];
	}

	it("rebuilds enabled-tool completion after runtime selection changes", async () => {
		expect(await toolCompletions()).toEqual(expect.arrayContaining(["read", "mission"]));
		expect(await toolCompletions()).not.toContain("disabled");
		await session.setActiveToolsByName([]);
		expect(await toolCompletions()).toEqual([]);
		await session.setActiveToolsByName(["disabled"]);
		expect(await toolCompletions()).toContain("disabled");
		expect(await toolCompletions()).not.toContain("read");
		expect(await toolCompletions()).not.toContain("mission");
	});
});
