import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentsSection } from "@oh-my-pi/pi-coding-agent/modes/side-panel/agents-section";
import { cfgSidebarAgentOrder } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { SidePanelController } from "../src/modes/controllers/side-panel-controller";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { Shell } from "../src/ui/shell";
import type { AgentRecordLike } from "../src/registry/agent-hub-types";
import type { ObservableSession } from "../src/task/session-observer-registry";
import { initTheme } from "../src/ui/theme/service";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { cfgSidebarEnabled, cfgSidebarSide, cfgSidebarWidthColumns } from "../src/modes/settings";

function ref(id: string, overrides: Partial<AgentRecordLike> = {}): AgentRecordLike {
	return {
		id,
		displayName: id,
		kind: "sub",
		status: "running",
		session: null,
		sessionFile: null,
		createdAt: 0,
		lastActivity: 0,
		...overrides,
	};
}

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const stop of cleanup.splice(0)) stop();
});

/** A real shell and controller with a deterministic terminal size. */
function harness(
	agents: AgentRecordLike[],
	sessions = new Map<string, ObservableSession>(),
	settings = Settings.isolated(),
) {
	const calls: string[] = [];
	let focused: string | undefined;
	let renders = 0;
	const section = new AgentsSection({
		settings,
		observed: id => sessions.get(id),
		visible: () => false,
		agents: () => agents,
		focusedAgentId: () => focused,
		focus: id => {
			calls.push(`focus ${id}`);
			focused = id;
		},
		returnToPrimary: () => {
			calls.push("primary");
			focused = undefined;
		},
		openTranscript: id => calls.push(`open ${id}`),
		message: id => calls.push(`dm ${id}`),
		revive: id => calls.push(`revive ${id}`),
		kill: id => calls.push(`kill ${id}`),
		requestRender: () => {
			renders++;
		},
		onChange: () => () => {},
	});
	let rows = 10;
	class TestShell extends Shell {
		override readonly size = () => ({ columns: 140, rows });
	}
	const shell = new TestShell();
	cfgSidebarEnabled.override(settings, true);
	cfgSidebarSide.override(settings, "left");
	cfgSidebarWidthColumns.override(settings, 40);
	const panel = new SidePanelController({ shell, settings, keybindings: KeybindingsManager.inMemory() });
	cleanup.push(() => {
		panel.dispose();
		shell.surface.dispose();
	});
	panel.registerView("agents", section);
	panel.applySettings();
	const setHeight = (height: number) => {
		rows = height;
	};
	const pointer = (action: "move" | "press", row: number, col: number) =>
		panel.routeInlineMouse({
			action,
			row,
			col,
			button: action === "move" ? "none" : "left",
			mods: [],
		});
	const render = () => panel.render(40).map(line => Bun.stripANSI(line));
	render();
	return { panel, setHeight, pointer, calls, render, section, settings, renders: () => renders };
}

beforeAll(() => {
	initTheme({
		capabilities: {
			truecolor: true,
			colors: 16_777_216,
			dark: true,
			emoji: CONSERVATIVE_EMOJI,
			styledUnderlines: true,
			italics: true,
		},
	});
});

describe("AgentsSection", () => {
	it("lists running subagents and advisors by default, orders revivals last, and labels advisors read-only", () => {
		const agents = [
			ref("Runner", { createdAt: 2 }),
			ref("Parked", { status: "parked", createdAt: 1 }),
			ref("Advisor", { kind: "advisor", status: "idle", createdAt: 3 }),
			ref("Main", { kind: "main" }),
			ref("Operator", { kind: "operator" }),
		];
		const h = harness(agents);
		const order = () => {
			const rows = h.render();
			return ["Parked", "Runner", "Advisor"].map(id => rows.findIndex(row => row.includes(id)));
		};
		// The idle advisor's last state change (0) precedes the runner's start (2).
		expect(order()).toEqual([-1, 4, 1]);
		expect(h.render().find(row => row.includes("Advisor"))).toContain("read-only");
		expect(h.render().some(row => row.includes("Main") || row.includes("Operator"))).toBe(false);
		h.setHeight(12);
		agents[1] = ref("Parked", { status: "running", createdAt: 1, lastActivity: 4 });
		expect(order()).toEqual([7, 4, 1]);
	});

	it("shows the agent clicked in the main area and returns to the primary on a second click or empty space", () => {
		const h = harness([ref("Runner"), ref("Other", { createdAt: 1 })]);
		// Row 0 is the title; agent rows follow in order.
		h.pointer("press", 1, 2);
		expect(h.calls).toEqual(["focus Runner"]);
		h.pointer("press", 1, 2);
		expect(h.calls).toEqual(["focus Runner", "primary"]);
		h.pointer("press", 4, 2);
		h.render();
		// Far below the document is empty panel space.
		h.pointer("press", 8, 2);
		expect(h.calls).toEqual(["focus Runner", "primary", "focus Other", "primary"]);
		// Empty space while the primary is shown does nothing.
		h.pointer("press", 8, 2);
		expect(h.calls).toHaveLength(4);
	});

	it("selects agents by keyboard, reveals the selection, and acts on the selected agent", () => {
		const agents = [ref("First", { createdAt: 1 }), ref("Second", { createdAt: 2 }), ref("Third", { createdAt: 3 })];
		const h = harness(agents);
		h.setHeight(6);
		const selected = () =>
			h.panel
				.render(40)
				.filter(line => line.includes("\x1b[48"))
				.map(line => Bun.stripANSI(line));
		// Nothing selected: only the filter key is offered, and Down starts at the first agent.
		expect(h.section.actions().map(action => action.key)).toEqual(["f"]);
		expect(h.section.moveSelection(1)).toBe(true);
		expect(selected()[0]).toContain("First");
		h.section.moveSelection(1);
		h.section.moveSelection(1);
		const screen = h.render().join("\n");
		expect(screen).toContain("Third");
		expect(screen).not.toContain("First");
		expect(selected()[0]).toContain("Third");
		h.section.expand();
		for (const key of ["i", "r", "x"])
			h.section
				.actions()
				.find(action => action.key === key)!
				.run();
		expect(h.calls).toEqual(["open Third", "dm Third", "revive Third", "kill Third"]);
		// The selected agent leaving the list clears the selection.
		agents.pop();
		h.render();
		expect(h.section.actions().map(action => action.key)).toEqual(["f"]);
	});

	it("repaints only when the hovered row changes and drops the hover when the pointer leaves", () => {
		const h = harness([ref("Runner")]);
		const before = h.renders();
		h.pointer("move", 1, 2);
		h.pointer("move", 1, 3);
		expect(h.renders()).toBe(before + 1);
		h.pointer("move", 1, 90);
		expect(h.renders()).toBe(before + 2);
		h.pointer("move", 1, 90);
		expect(h.renders()).toBe(before + 2);
	});

	it("keeps the Agents heading and filter controls when no agents match", () => {
		const h = harness([]);
		const rows = h.render();
		expect(rows[0]).toContain("AGENTS");
		expect(rows[1]).toContain("No agents match these filters");
		expect(rows[9]).toContain("+Run -Idle -Park +Adv -End +Auto");
	});
});

describe("live Agents panel", () => {
	it("keeps independent bottom filters and autoscroll when reopened, with running subagents and advisors initially", () => {
		const agents = [
			ref("Runner"),
			ref("Parked", { status: "parked" }),
			ref("Idler", { status: "idle" }),
			ref("Advisor", { kind: "advisor", status: "running" }),
		];
		const h = harness(agents);
		h.setHeight(20);
		const click = (label: string) => {
			const lines = h.render();
			const row = lines.findIndex(line => line.includes(label));
			expect(row).toBe(19);
			h.pointer("press", row, lines[row]!.indexOf(label));
		};
		expect(h.render().join("\n")).toMatch(/Runner[\s\S]+Advisor|Advisor[\s\S]+Runner/);
		expect(h.render().join("\n")).not.toMatch(/Parked|Idler/);
		click("-Park");
		click("+Run");
		click("+Auto");
		const reopened = harness(agents, undefined, h.settings);
		reopened.setHeight(20);
		expect(reopened.render().join("\n")).toMatch(/Parked[\s\S]+Advisor/);
		expect(reopened.render().join("\n")).not.toMatch(/Runner|Idler/);
		expect(reopened.render()[19]).toContain("-Auto");
	});

	it("keeps the latest parked agent at the head of its group and follows an agent revived later", () => {
		const agents = [
			ref("Runner", { createdAt: 1 }),
			ref("OldPark", { status: "parked", lastActivity: 3 }),
			ref("NewPark", { status: "parked", lastActivity: 4 }),
		];
		const h = harness(agents, undefined, Settings.isolated({ "sidebar.agents.filters": ["running", "parked"] }));
		h.setHeight(20);
		expect(h.render().join("\n")).toMatch(/NewPark[\s\S]+OldPark[\s\S]+Runner/);
		agents[1] = ref("OldPark", { createdAt: 0, lastActivity: 5 });
		expect(h.render().join("\n")).toMatch(/NewPark[\s\S]+Runner[\s\S]+OldPark/);
		agents.push(ref("Fresh", { createdAt: 6, lastActivity: 6 }));
		h.setHeight(6);
		expect(h.render().join("\n")).toContain("Fresh");
		expect(h.render().join("\n")).not.toContain("NewPark");
		cfgSidebarAgentOrder.set(h.settings, "newest-at-top");
		h.setHeight(20);
		expect(h.render().join("\n")).toMatch(/Fresh[\s\S]+OldPark[\s\S]+Runner[\s\S]+NewPark/);
	});

	it("keeps following the latest running agent when an older agent parks", () => {
		const agents = [ref("FirstSpawn", { createdAt: 1 })];
		const h = harness(agents, undefined, Settings.isolated({ "sidebar.agents.filters": ["running", "parked"] }));
		h.setHeight(4);
		expect(h.render().join("\n")).toContain("FirstSpawn");

		agents.push(ref("LatestSpawn", { createdAt: 2 }));
		expect(h.render().join("\n")).toContain("LatestSpawn");

		agents[0] = ref("FirstSpawn", { createdAt: 1, status: "parked", lastActivity: 3 });
		const afterFirstParks = h.render().join("\n");
		expect(afterFirstParks).toContain("LatestSpawn");
		expect(afterFirstParks).not.toContain("FirstSpawn");

		agents[1] = ref("LatestSpawn", { createdAt: 2, status: "parked", lastActivity: 4 });
		const afterBothPark = h.render().join("\n");
		expect(afterBothPark).toContain("LatestSpawn");
		expect(afterBothPark).not.toContain("FirstSpawn");
	});

	it("shows the observed model, assignment, elapsed units, and only a current wait timer", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(20_000);
		try {
			const session: ObservableSession = {
				id: "Runner",
				kind: "subagent",
				label: "Runner",
				status: "active",
				lastUpdate: 20_000,
				progressAt: 20_000,
				progress: {
					index: 0,
					id: "Runner",
					agent: "task",
					agentSource: "bundled",
					status: "running",
					task: "prompt",
					assignment: "Inspect roster",
					resolvedModel: "local/roster-model",
					currentTool: "wait",
					currentToolIntent: "Waiting on reports",
					currentToolStartMs: 19_500,
					durationMs: 20_000,
					recentTools: [],
					recentOutput: [],
					toolCount: 1,
					requests: 1,
					tokens: 0,
					cost: 0,
				},
			};
			const h = harness([ref("Runner")], new Map([["Runner", session]]));
			const screen = () => h.render().join("\n");
			expect(screen()).toMatch(
				/Runner roster-model[\s\S]+20s Inspect roster[\s\S]+Waiting on reports[\s\S]+wait 500ms/,
			);
			now.mockReturnValue(62_000);
			expect(screen()).toContain("1:02 Inspect roster");
			now.mockReturnValue(3_662_000);
			expect(screen()).toContain("1:01:02 Inspect roster");
			session.progress!.currentTool = undefined;
			session.progress!.lastIntent = "Reviewing reports";
			expect(screen()).toContain("Reviewing reports");
			expect(screen()).not.toContain("wait ");
		} finally {
			now.mockRestore();
		}
	});
});
