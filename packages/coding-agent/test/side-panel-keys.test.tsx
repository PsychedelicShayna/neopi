/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { firstOfKind } from "../src/modes/controllers/selector-views";
import { mountNode } from "../src/ui/shell";
import {
	cfgSidebarAgentAutoscroll,
	cfgSidebarAgentFilters,
	cfgSidebarAgentOrder,
	cfgSidebarEnabled,
	cfgSidebarView,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentsSection } from "@oh-my-pi/pi-coding-agent/modes/side-panel/agents-section";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest } from "../src/config/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { InteractiveMode } from "../src/modes/interactive-mode";
import type { AgentRecordLike } from "../src/registry/agent-hub-types";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import { TreeSelector } from "../src/ui/overlays/pickers/tree-selector";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";

const ALT_T = "\x1bt";

async function harness(columns: number, rows = 24) {
	resetSettingsForTest();
	const dir = TempDir.createSync("@pi-side-panel-keys-");
	await Settings.init({ inMemory: true, cwd: dir.path() });
	const auth = await AuthStorage.create(dir.path() + "/auth.db");
	const modelRegistry = new ModelRegistry(auth);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing fixture model");
	const settings = Settings.isolated({ "startup.quiet": true });
	const session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.create(dir.path(), dir.path()), settings, modelRegistry,
	});
	const term = createModeTerminal({ columns, rows });
	const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
	await mode.init();
	void mode.getUserInput();
	await term.settle();
	return { mode, term, settings, sidePanel: mode.sidePanel, settle: () => term.settle(), stop: async () => {
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await session.dispose();
		auth.close();
		dir.removeSync();
		resetSettingsForTest();
	} };
}


beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("app.sidebar.toggle routing", () => {
	it("leaves alt+t to a focused inline tree selector", async () => {
		const h = await harness(120);
		try {
			let filter: string | undefined;
			const tree = mountNode(() => <TreeSelector roots={[]} currentLeafId={null} terminalHeight={24}
				onSelect={() => {}} onCancel={() => {}} onLeave={state => { filter = state.filter; }} />, "inline tree");
			h.term.frame.editorArea.set(tree.node);
			h.mode.shell.focus(firstOfKind(tree.node, "picker"));
			await h.settle();
			h.term.feed(ALT_T);
			await h.settle();
			h.term.frame.editorArea.set(undefined);
			h.mode.shell.focus(null);
			tree.dispose();
			expect(filter).toBe("no-tools");
			expect(cfgSidebarEnabled.get(h.settings)).toBe(false);
		} finally {
			await h.stop();
		}
	});

	it("gives alt+t to a dialog stacked above the fullscreen panel", async () => {
		const h = await harness(100);
		try {
			h.term.feed(ALT_T);
			await h.settle();
			expect(h.sidePanel.fullscreenOpen).toBe(true);

			const received: string[] = [];
			const dialog = h.mode.shell.overlays.show(() => <text text="dialog" onKey={key => {
				if (key.kind === "press") received.push(key.id);
				return true;
			}} />);
			await h.settle();
			h.term.feed(ALT_T);
			await h.settle();
			expect(received).toEqual(["alt+t"]);
			expect(h.sidePanel.fullscreenOpen).toBe(true);

			// Once the dialog closes, alt+t returns to the transcript, closing the covering form.
			dialog.close();
			await h.settle();
			h.term.feed(ALT_T);
			await h.settle();
			expect(h.sidePanel.fullscreenOpen).toBe(false);
		} finally {
			await h.stop();
		}
	});
});

describe("alt+t focus and the panel keymap", () => {
	it("opens with focus, returns focus on a second alt+t, Esc or Left, and closes on q", async () => {
		const h = await harness(120);
		try {
			h.term.feed(ALT_T);
			await h.settle();
			expect(cfgSidebarEnabled.get(h.settings)).toBe(true);
			expect(h.sidePanel.active).toBe(true);

			// A second alt+t hands the keyboard back with the panel still docked.
			h.term.feed(ALT_T);
			h.term.feed("a");
			await h.settle();
			expect(h.sidePanel.active).toBe(false);
			expect(h.sidePanel.docked).toBe(true);
			expect(h.mode.composer.text()).toBe("a");

			for (const back of ["\x1b", "\x1b[D"]) {
				h.term.feed(ALT_T);
				await h.settle();
				expect(h.sidePanel.active).toBe(true);
				h.term.feed(back);
				await h.settle();
				expect(h.sidePanel.active).toBe(false);
				expect(h.sidePanel.docked).toBe(true);
			}

			h.term.feed(ALT_T);
			h.term.feed("q");
			await h.settle();
			expect(cfgSidebarEnabled.get(h.settings)).toBe(false);
			expect(h.sidePanel.active).toBe(false);
			expect(h.mode.composer.text()).toBe("a");
		} finally {
			await h.stop();
		}
	});

	it("cycles views with Tab and Shift+Tab without view letters", async () => {
		const h = await harness(120);
		try {
			h.term.feed(ALT_T);
			await h.settle();
			expect(cfgSidebarView.get(h.settings)).toBe("agents");
			h.term.feed("\t");
			await h.settle();
			expect(h.sidePanel.dockedView).toBe("irc");
			h.term.feed("\t");
			await h.settle();
			expect(h.sidePanel.dockedView).toBe("todo");
			h.term.feed("\x1b[Z");
			await h.settle();
			expect(h.sidePanel.dockedView).toBe("irc");
			// Letters no longer pick views.
			h.term.feed("t");
			await h.settle();
			expect(h.sidePanel.dockedView).toBe("irc");
			expect(h.sidePanel.active).toBe(true);
		} finally {
			await h.stop();
		}
	});

	for (const vim of [false, true]) {
		it(`selects rows with arrows${vim ? " and j/k, and h/l move focus and expand," : ""} with Vim ${vim ? "on" : "off"}`, async () => {
			const previousVim = getMenuSearchVimMode();
			const h = await harness(120);
			setMenuSearchVimMode(vim);
			try {
				const ids = ["one", "two", "three"];
				let selected = -1;
				const expanded: string[] = [];
				h.sidePanel.registerView("agents", {
					id: "agents",
					title: "AGENTS",
					content: () => ids.map((id, index) => (index === selected ? `> ${id}` : `  ${id}`)),
					moveSelection: delta => {
						selected = Math.max(0, Math.min(ids.length - 1, selected < 0 ? 0 : selected + delta));
						return true;
					},
					clearSelection: () => {
						selected = -1;
					},
					expand: () => expanded.push(ids[selected]!),
				});
				const send = async (...keys: string[]) => {
					for (const key of keys) h.term.feed(key);
					await h.settle();
				};
				await send(ALT_T, "\x1b[B", "\x1b[B");
				expect(selected).toBe(1);
				await send("\x1b[A");
				expect(selected).toBe(0);
				await send("\x1b[C");
				expect(expanded).toEqual(["one"]);
				await send("j");
				expect(selected).toBe(vim ? 1 : 0);
				await send("l");
				expect(expanded).toEqual(vim ? ["one", "two"] : ["one"]);
				await send("h");
				expect(h.sidePanel.active).toBe(!vim);
			} finally {
				setMenuSearchVimMode(previousVim);
				await h.stop();
			}
		});
	}
});

describe("side-panel popups", () => {
	it("opens help on ? and the Agents filter popup on f, which toggles live and closes on Esc", async () => {
		const h = await harness(120);
		try {
			h.sidePanel.registerView(
				"agents",
				new AgentsSection({
					settings: h.settings,
					observed: () => undefined,
					visible: () => true,
					agents: () => [],
					focusedAgentId: () => undefined,
					focus: () => {},
					returnToPrimary: () => {},
					openTranscript: () => {},
					message: () => {},
					revive: () => {},
					kill: () => {},
					requestRender: () => h.sidePanel.invalidate(),
					onChange: () => () => {},
				}),
			);
			const screen = () => h.term.screen().join("\n");
			const send = async (...keys: string[]) => {
				for (const key of keys) h.term.feed(key);
				await h.settle();
			};
			await send(ALT_T);
			expect(screen()).toContain("? help");
			await send("?");
			expect(screen()).toContain("i DM · r revive · x kill");
			// The card swallows other keys and closes on Esc, leaving the panel focused.
			await send("q");
			expect(h.sidePanel.active).toBe(true);
			expect(screen()).toContain("i DM · r revive · x kill");
			await send("\x1b");
			expect(h.sidePanel.active).toBe(true);
			expect(screen()).not.toContain("i DM · r revive · x kill");

			await send("f");
			expect(screen()).toContain("Filters");
			expect(screen()).toContain(`Filters ${currentTheme().symbols.symbol("provenance.moon")}`);
			expect(screen()).toContain("[x] Running subagents");
			expect(screen()).toContain("[ ] Idle subagents");
			await send("\x1b[B", " ");
			expect(cfgSidebarAgentFilters.get(h.settings)).toEqual(["running", "advisors", "idle"]);
			expect(screen()).toContain("[x] Idle subagents");
			await send("\x1b[F", " ");
			expect(cfgSidebarAgentOrder.get(h.settings)).toBe("newest-at-top");
			// Esc closes the popup, not the panel or its focus.
			await send("\x1b");
			expect(screen()).not.toContain("Filters");
			expect(h.sidePanel.active).toBe(true);
		} finally {
			await h.stop();
		}
	});

	it("keeps filters actionable and shields agent rows in an eight-row fullscreen panel", async () => {
		const previousVim = getMenuSearchVimMode();
		const h = await harness(100, 8);
		// Compare the entire viewport before and after help, including the running agent’s clock.
		vi.spyOn(Date, "now").mockReturnValue(Date.now());
		const runner: AgentRecordLike = {
			id: "runner",
			displayName: "Runner",
			kind: "sub",
			status: "running",
			session: null,
			sessionFile: null,
			createdAt: 0,
			lastActivity: 0,
		};
		const focus = vi.fn();
		const openTranscript = vi.fn();
		const viewport = () => h.term.screen();
		const screen = () => viewport().join("\n");
		const send = async (...keys: string[]) => {
			for (const key of keys) h.term.feed(key);
			await h.settle();
		};
		try {
			setMenuSearchVimMode(false);
			h.sidePanel.registerView(
				"agents",
				new AgentsSection({
					settings: h.settings,
					observed: () => undefined,
					visible: () => h.sidePanel.visible,
					agents: () => [runner],
					focusedAgentId: () => undefined,
					focus,
					returnToPrimary: () => {},
					openTranscript,
					message: () => {},
					revive: () => {},
					kill: () => {},
					requestRender: () => h.sidePanel.invalidate(),
					onChange: () => () => {},
				}),
			);
			await send(ALT_T);
			expect(h.sidePanel.fullscreenActive).toBe(true);
			const underlying = viewport();
			await send("f");
			expect(screen()).toContain("[x] Running subagents");
			expect(screen()).not.toContain("Order: newest at bottom");

			await send("\x1b[F");
			expect(screen()).not.toContain("[x] Running subagents");
			expect(screen()).toContain(`${currentTheme().symbols.symbol("nav.selected")} Order: newest at bottom`);
			expect(viewport().at(-1)).toContain("└─");
			await send(" ");
			expect(cfgSidebarAgentOrder.get(h.settings)).toBe("newest-at-top");
			expect(screen()).toContain(`${currentTheme().symbols.symbol("nav.selected")} Order: newest at top`);

			const checkbox = "[ ] Parked subagents";
			const row = viewport().findIndex(line => line.includes(checkbox));
			const agentRow = underlying.findIndex(line => line.includes(runner.id));
			expect(agentRow).toBeGreaterThanOrEqual(0);
			// A hit on the agent's elapsed/operation rows also targets that agent.
			expect(row).toBeGreaterThanOrEqual(agentRow);
			expect(row).toBeLessThan(agentRow + 3);
			await send(`\x1b[<0;${viewport()[row]!.indexOf(checkbox) + 1};${row + 1}M`);
			expect(cfgSidebarAgentFilters.get(h.settings)).toEqual(["running", "advisors", "parked"]);
			expect(screen()).toContain("[x] Parked subagents");
			expect(focus).not.toHaveBeenCalled();
			expect(openTranscript).not.toHaveBeenCalled();

			await send("\x1b");
			const beforeHelp = viewport();
			await send("?");
			const helpFooter = "? / Enter / Esc: return to menu";
			expect(screen()).not.toContain(helpFooter);
			expect(screen()).not.toContain("i DM · r revive · x kill");
			expect(viewport().at(-1)).toContain("└─");
			await send(`\x1b[<0;50;${row + 1}M`, "\x1b[F");
			expect(screen()).toContain("i DM · r revive · x kill");
			expect(screen()).toContain(helpFooter);
			await send("\x1b[H");
			expect(screen()).not.toContain(helpFooter);
			await send("\x1b[6~");
			expect(screen()).toContain("i DM · r revive · x kill");
			await send("\x1b[6~");
			expect(screen()).toContain(helpFooter);

			await send("\x1b");
			expect(screen()).not.toContain(helpFooter);
			expect(viewport()).toEqual(beforeHelp);
			expect(h.sidePanel.fullscreenActive).toBe(true);
			expect(focus).not.toHaveBeenCalled();
			expect(openTranscript).not.toHaveBeenCalled();
		} finally {
			setMenuSearchVimMode(previousVim);
			await h.stop();
		}
	});
});

describe("focused side-panel scrolling", () => {
	it("moves and reveals the agent selection before Enter acts on it", async () => {
		const previousVim = getMenuSearchVimMode();
		const h = await harness(120);
		const agents = Array.from({ length: 40 }, (_, index): AgentRecordLike => ({
			id: `agent-${String(index).padStart(2, "0")}`,
			displayName: `Agent ${index}`,
			kind: "sub",
			status: "running",
			session: null,
			sessionFile: null,
			createdAt: index,
			lastActivity: index,
		}));
		const opened: string[] = [];
		const section = new AgentsSection({
			settings: h.settings,
			agents: () => agents,
			focusedAgentId: () => undefined,
			observed: () => undefined,
			visible: () => h.sidePanel.visible,
			focus: () => {},
			returnToPrimary: () => {},
			openTranscript: id => opened.push(id),
			message: () => {},
			revive: () => {},
			kill: () => {},
			requestRender: () => h.sidePanel.invalidate(),
			onChange: () => () => {},
		});
		const send = async (...keys: string[]) => {
			for (const key of keys) h.term.feed(key);
			await h.settle();
		};
		const selected = () =>
			h.term.screen().flatMap((line, row) => {
				const id = line.match(/agent-\d\d/)?.[0];
				return id && h.term.engine.cell(line.indexOf(id), row)?.bg != null ? [id] : [];
			});
		try {
			cfgSidebarAgentAutoscroll.override(h.settings, false);
			cfgSidebarAgentOrder.override(h.settings, "newest-at-bottom");
			h.sidePanel.registerView("agents", section);
			setMenuSearchVimMode(false);
			await send(ALT_T);
			await send("\x1b[B");
			expect(selected()).toEqual(["agent-00"]);
			const page = h.term.screen().filter(line => /agent-\d\d/.test(line)).length;
			expect(page).toBeGreaterThan(2);
			const paged = agents[page]!.id;
			await send("\x1b[6~");
			expect(selected()).toEqual([paged]);
			await send("\r");
			expect(opened).toEqual([paged]);

			await send("\x1b[5~");
			expect(selected()).toHaveLength(1);
			expect(agents.findIndex(agent => agent.id === selected()[0])).toBeLessThan(page);

			setMenuSearchVimMode(true);
			await send("\x1b[H");
			// Home reveals the first agent, not necessarily the panel header. Count the
			// current viewport rather than reusing the height before the first PageDown.
			const homePage = h.term.screen().filter(line => /agent-\d\d/.test(line)).length;
			expect(homePage).toBeGreaterThan(2);
			await send("\x04");
			const half = agents[Math.floor(homePage / 2)]!.id;
			expect(selected()).toEqual([half]);
			await send("\r");
			expect(opened).toEqual([paged, half]);
			await send("\x15");
			expect(selected()).toHaveLength(1);
			expect(agents.findIndex(agent => agent.id === selected()[0])).toBeLessThan(Math.floor(homePage / 2));
		} finally {
			await h.stop();
			setMenuSearchVimMode(previousVim);
		}
	});

	for (const vim of [false, true]) {
		it(`opens immediately and jumps by two digits with Vim ${vim ? "on" : "off"}`, async () => {
			const previousVim = getMenuSearchVimMode();
			const h = await harness(100);
			setMenuSearchVimMode(vim);
			try {
				const content = Array.from({ length: 110 }, (_, i) => `fixture-row-${i}`);
				h.sidePanel.registerView("agents", { id: "agents", title: "AGENTS", content: () => content });
				const screen = () => h.term.screen().join("\n");
				const firstRow = () => Number(screen().match(/fixture-row-(\d+)/)?.[1]);
				const send = async (...keys: string[]) => {
					for (const key of keys) h.term.feed(key);
					await h.settle();
				};
				await send(ALT_T);
				expect(h.sidePanel.fullscreenActive).toBe(true);
				// No navigation hints clutter the bottom.
				expect(screen()).not.toContain("gg/G");
				expect(screen()).not.toContain("Esc");
				expect(firstRow()).toBe(0);
				await send("3");
				expect(firstRow()).toBe(0);
				await send("0");
				const jumped = firstRow();
				expect(jumped).toBeGreaterThanOrEqual(24);
				expect(jumped).toBeLessThanOrEqual(28);
				await send("\x1b[B");
				expect(firstRow()).toBe(jumped + 1);
				await send("j");
				expect(firstRow()).toBe(jumped + (vim ? 2 : 1));
				if (vim) {
					await send("k", "\x05");
					expect(firstRow()).toBe(jumped + 2);
					await send("\x19");
					expect(firstRow()).toBe(jumped + 1);
					await send("\x04");
					expect(firstRow()).toBeGreaterThan(jumped + 2);
					await send("\x15");
					expect(firstRow()).toBe(jumped + 1);
					await send("G");
					expect(screen()).toContain("fixture-row-109");
					await send("g", "g");
					expect(firstRow()).toBe(0);
				}
				await send("\x03");
				expect(h.sidePanel.fullscreenOpen).toBe(false);
			} finally {
				setMenuSearchVimMode(previousVim);
				await h.stop();
			}
		});
	}
});
