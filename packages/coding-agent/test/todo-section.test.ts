import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgSidebarEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { TodoSection } from "../src/modes/side-panel/todo-section";
import { todoWindow } from "../src/ui/dock/todo";
import { todoHudRows } from "../src/ui/styles/dock/todo";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TodoPhase } from "../src/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const plain = (lines: readonly string[]): string => Bun.stripANSI(lines.join("\n"));

const PLAN: TodoPhase[] = [
	{
		name: "Build",
		tasks: [
			{ content: "write parser", status: "completed" },
			{ content: "wire the lexer", status: "pending" },
			...Array.from({ length: 7 }, (_, index) => ({ content: `task ${index}`, status: "pending" as const })),
		],
	},
];

describe("Todo side-panel document", () => {
	beforeAll(async () => {
		await initTheme();
	});

	const lines = (expanded: boolean): string[] => {
		const view = todoWindow(PLAN, expanded, ["wire the lexer"]);
		if (!view) throw new Error("Expected a todo window");
		return todoHudRows(currentTheme(), view, 200, false);
	};

	it("lights the task a subagent is working on and applies the collapsed caps", () => {
		const theme = currentTheme();
		const collapsed = lines(false);
		const matched = collapsed.find(line => line.includes("wire the lexer"));
		expect(matched).toContain(theme.fg("accent", `${theme.symbols.symbol("checkbox.unchecked")} wire the lexer`));
		// The collapsed window caps open tasks with a summary row.
		expect(plain(collapsed)).not.toContain("task 6");
		expect(plain(collapsed)).toContain("3 more");

		const expanded = lines(true);
		for (const task of PLAN[0]!.tasks) expect(plain(expanded)).toContain(task.content);
		expect(todoWindow([], true, [])).toBeUndefined();
	});

	it("section wraps a long task beneath its own checkbox, not the panel edge", () => {
		const section = new TodoSection();
		section.update({
			phases: [
				{
					name: "Ship",
					tasks: [
						{ content: "open the follow-up pull request and merge to nightly (blocked)", status: "pending" },
					],
				},
			],
			activeDescs: [],
			hidden: false,
		});
		const rows = section.content(36).map(row => Bun.stripANSI(row));
		const first = rows.findIndex(row => row.includes("open the"));
		const column = rows[first]!.indexOf(currentTheme().symbols.symbol("checkbox.unchecked"));
		const continuation = rows[first + 1]!;
		// Only the stage spine sits left of the continuation, which starts under the checkbox.
		expect(continuation.slice(0, column).trim()).toBe(currentTheme().symbols.symbol("tree.vertical"));
		expect(continuation[column]).not.toBe(" ");
		expect(rows.join(" ")).toContain("(blocked)");
	});

	it("section renders nothing while dismissed and the expanded list otherwise", () => {
		const section = new TodoSection();
		section.update({ phases: PLAN, activeDescs: [], hidden: true });
		expect(section.content(40)).toEqual([]);
		section.update({ phases: PLAN, activeDescs: [], hidden: false });
		expect(plain(section.content(40))).toContain("task 6");
	});
});

describe("InteractiveMode todo HUD and side panel", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;

	beforeAll(async () => {
		await initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-todo-section-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "sidebar.enabled": true }),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 30, settings: session.settings });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		await mode.init();
	});

	afterAll(async () => {
		mode?.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	const frame = async (): Promise<string> => {
		await term.settle();
		return term.text();
	};
	const dock = (enabled: boolean): void => {
		cfgSidebarEnabled.override(session.settings, enabled);
		mode.sidePanel.applySettings();
	};

	afterEach(() => {
		vi.useRealTimers();
		term.resize(120, 30);
	});

	it("hides the HUD only while the Todo view is docked and restores current phases on undock", async () => {
		dock(true);
		mode.sidePanel.showView("agents");
		mode.setTodos([{ name: "First", tasks: [{ content: "alpha task", status: "pending" }] }]);
		expect(await frame()).toContain("alpha task");
		expect(mode.hud.todo.window()?.stages[0]?.phase.tasks[0]?.content).toBe("alpha task");
		mode.sidePanel.showView("todo");
		expect(await frame()).toContain("alpha task");
		expect(mode.sidePanel.docked).toBe(true);
		expect(mode.hud.todo.window()).toBeUndefined();

		// Updated while docked, then the dock goes away: the HUD is already current.
		mode.setTodos([{ name: "Second", tasks: [{ content: "beta task", status: "pending" }] }]);
		cfgSidebarEnabled.override(session.settings, false);
		mode.sidePanel.applySettings();
		const undocked = await frame();
		expect(mode.sidePanel.docked).toBe(false);
		expect(undocked).toContain("beta task");
		expect(undocked).not.toContain("alpha task");
		expect(mode.hud.todo.window()?.stages[0]?.phase.tasks[0]?.content).toBe("beta task");
	});

	it("reveals both the HUD and the section after the auto-dismiss hides them", async () => {
		dock(true);
		mode.sidePanel.showView("todo");
		vi.useFakeTimers();
		cfgTasksTodoClearDelay.override(session.settings, 0);
		const closed: TodoPhase[] = [{ name: "Done", tasks: [{ content: "closed task", status: "completed" }] }];
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases: closed });
		session.setTodoPhases(closed);
		mode.setTodos(session.getTodoPhases());
		// The real auto-clear: the timer fires, the dismissal persists, the list hides.
		vi.advanceTimersByTime(0);
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		vi.advanceTimersByTime(0);
		vi.useRealTimers();
		mode.sidePanel.invalidate();
		const dismissed = await frame();
		expect(mode.sidePanel.docked).toBe(true);
		expect(dismissed).not.toContain("closed task");
		expect(dismissed).toContain("nothing to show");

		mode.setTodoExpanded(true);
		expect(await frame()).toContain("closed task");
		dock(false);
		const undocked = await frame();
		expect(mode.sidePanel.docked).toBe(false);
		expect(undocked).toContain("closed task");
		mode.setTodoExpanded(false);
		mode.setTodos([]);
	});

	it("keeps the compact one-line summary on a short docked terminal", async () => {
		dock(true);
		mode.sidePanel.showView("todo");
		mode.setTodos([{ name: "Short", tasks: [{ content: "compact task", status: "in_progress" }] }]);
		term.resize(120, 16);
		const docked = await frame();
		expect(mode.sidePanel.docked).toBe(true);
		expect(mode.hud.todo.compact()).toBe(true);
		// The HUD yields (compact rule first), the section still renders in the panel,
		// and the status row still merges the one-line TODO summary.
		expect(docked).toContain("compact task");
		const status = term.screen().find(line => line.includes("TODO 0/1"));
		expect(docked.match(/compact task/g)).toHaveLength(2);
		expect(status).toContain("TODO 0/1");
		expect(status).toContain("compact task");
		mode.setTodos([]);
	});
});
