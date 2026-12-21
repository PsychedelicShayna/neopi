/**
 * The Agent Hub's transcript viewer in Tern, opened through
 * `SelectorController.showAgentHub`: a page of its own holding the agent's
 * transcript with the session's transcript controls, a message draft that
 * sends, Escape back to the hub and the hub key closing both.
 */
import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { agentTranscriptSource } from "../../../src/modes/agent-hub-runtime";
import { fullscreenMenuView } from "../../../src/modes/controllers/selector-views";
import { AgentTranscriptViewer } from "../../../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../../../src/ui/overlays/panels/agent-transcript-viewer-model";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentHubRemote } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { Shell } from "../../../src/ui/shell/shell";
import { initTheme } from "../../../src/ui/theme/service";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { nativeShell } from "../../helpers/native-shell";

const AGENT_ID = "Worker";
const TEST_CWD = path.resolve("agent-transcript-cwd");
const PROMPT_AT = Date.UTC(2026, 6, 30, 9, 45);
const KEYS: Record<string, string[]> = {
	"app.agents.hub": ["alt+a"],
	"app.session.observe": ["ctrl+s"],
	"app.tools.expand": ["ctrl+o"],
};

const usage = {
	input: 1_000,
	output: 78,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 1_078,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A subagent's session as the host serves it: its assignment (agent-attributed), then its reply. */
const TRANSCRIPT = `${[
	{
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: new Date(PROMPT_AT).toISOString(),
		message: { role: "user", content: "Reply with a greeting.", attribution: "agent", timestamp: PROMPT_AT },
	},
	{
		type: "message",
		id: "a1",
		parentId: "u1",
		timestamp: new Date(PROMPT_AT + 900).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "Hello from the worker." }],
			api: "openai-completions",
			provider: "parity",
			model: "alpha",
			usage,
			stopReason: "stop",
			timestamp: PROMPT_AT + 100,
			completedAt: PROMPT_AT + 900,
		},
	},
]
	.map(entry => JSON.stringify(entry))
	.join("\n")}\n`;

interface Acted {
	prompts: [act: string, text: string, timestamp: number][];
	replies: [act: string, copyText: string | undefined][];
	chats: [id: string, text: string][];
}

/** A collab guest's hub (its agents chat in the viewer) over a composer field, in Tern. */
async function openHub() {
	const agents = new AgentRegistry();
	agents.register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		parentId: "Main",
		session: { subscribe: () => () => {} } as unknown as AgentSession,
		sessionFile: null,
		status: "parked",
	});
	const acted: Acted = { prompts: [], replies: [], chats: [] };
	const loaded = Promise.withResolvers<void>();
	const remote: AgentHubRemote = {
		chat: (id, text) => void acted.chats.push([id, text]),
		kill: () => {},
		revive: () => {},
		readTranscript: async (_id, fromByte) => {
			queueMicrotask(loaded.resolve);
			return fromByte === 0
				? { text: TRANSCRIPT, newSize: Buffer.byteLength(TRANSCRIPT) }
				: { text: "", newSize: fromByte };
		},
	};
	const shell = new Shell();
	const field = jsx("editor", { key: "input", text: "", cursor: 0 }) as UiNode;
	shell.dock.slot("composer").set(() => field);
	const ui = await nativeShell(shell);
	shell.setHome(field);
	const ctx = {
		settings: Settings.isolated(),
		keybindings: { keysFor: (id: string) => KEYS[id] ?? [] },
		shell,
		composer: { field, completing: () => false },
		collabGuest: { agentRegistry: agents, hubRemote: remote },
		focusAgentSession: async () => {},
		session: {},
		sessionManager: { getCwd: () => TEST_CWD, getSessionFile: () => null },
	} as unknown as InteractiveModeContext;
	const controller = new SelectorController(ctx);
	const observers = new SessionObserverRegistry();
	controller.showAgentHub(observers, undefined, {
		prompt: (act, text, timestamp) => void acted.prompts.push([act, text, timestamp]),
		reply: (act, _message, copyText) => void acted.replies.push([act, copyText]),
	});
	/** Enter on the hub's agent: a guest's agents open in the viewer. */
	const openViewer = async () => {
		ui.type("\r");
		await loaded.promise;
	};
	const openById = async () => {
		controller.showAgentHub(observers, { initialTranscript: AGENT_ID });
		await loaded.promise;
	};
	return { ui, acted, openViewer, openById, controller, observers, shell, agents };
}

describe("the Agent Hub's transcript viewer in Tern", () => {
	beforeAll(() => {
		initTheme();
	});

	afterEach(() => {
		resetSettingsForTest();
	});

	it("honors a transcript deep link on an already open hub without stacking another picker", async () => {
		const { ui, openById } = await openHub();
		await using _ui = ui;
		await openById();
		expect(ui.surface().main.map(node => node.p.role)).toEqual(["omp.hub.transcript"]);
		expect(ui.surface().focus).toBe(ui.node("editor").id);
		ui.type("\x1b");
		expect(ui.surface().layer.map(node => node.k)).toEqual(["picker"]);
	});

	it("deep links open in-scope transcripts and Activity returns to the hub", async () => {
		const { ui, controller, observers, openById, shell } = await openHub();
		await using _ui = ui;
		const original = shell.overlays.top();
		controller.showAgentHub(observers, { initialTranscript: "missing" });
		await Bun.sleep(0);
		expect(ui.surface().layer.map(node => node.k)).toEqual(["picker"]);
		await openById();
		expect(ui.surface().main[0]?.p.role).toBe("omp.hub.transcript");
		controller.showAgentHub(observers, { initialSection: "activity" });
		expect(ui.node("picker").p.tab).toBe("activity");
		expect(shell.overlays.top()).toBe(original);
	});

	it("hub transcript stays in the same overlay and restores its unsent editor draft silently", async () => {
		const previous = getMenuSearchVimMode();
		using _restore = { [Symbol.dispose]: () => setMenuSearchVimMode(previous) };
		setMenuSearchVimMode(true);
		const { ui, controller, openViewer, shell, acted } = await openHub();
		await using _ui = ui;
		const original = shell.overlays.top();
		await openViewer();
		expect(shell.overlays.top()).toBe(original);
		ui.type("\t");
		ui.type("hjkl / draft");
		expect(ui.node("editor").p.text).toBe("hjkl / draft");
		ui.type("\x1b");
		expect(ui.surface().mode).toBe("screen");
		ui.type("h");
		expect(ui.node("picker").p.selected).toBe(AGENT_ID);
		expect(shell.overlays.top()).toBe(original);
		expect(controller.navigateMenuHistory(-1)).toBe(true);
		expect(ui.node("editor").p.text).toBe("hjkl / draft");
		expect(acted.chats).toEqual([]);
		ui.type("\t");
		ui.type(" updated");
		expect(controller.navigateMenuHistory(1)).toBe(true);
		expect(ui.node("picker").p.selected).toBe(AGENT_ID);
		expect(controller.navigateMenuHistory(-1)).toBe(true);
		expect(ui.node("editor").p.text).toBe("hjkl / draft updated");
		expect(acted.chats).toEqual([]);
	});

	it("restores collapsed paste and atom payloads into a new menu editor", async () => {
		const { ui, controller, openViewer, acted } = await openHub();
		await using _ui = ui;
		await openViewer();
		const first = "p".repeat(1500), second = "q".repeat(1500);
		ui.type("\x1b[200~" + first + "\x1b[201~");
		const marker = "[Paste #1, 1500 chars]";
		expect(ui.node("editor").p.text).toBe(marker);
		ui.type(" suffix");
		ui.type("\x1b[D");
		expect(controller.navigateMenuHistory(-1)).toBe(true);
		expect(controller.navigateMenuHistory(1)).toBe(true);
		expect(ui.node("editor").p.text).toBe(marker + " suffix");
		expect(ui.node("editor").p.cursor).toBe(marker.length + 6);
		expect(acted.chats).toEqual([]);
		ui.type("\x1b[200~" + second + "\x1b[201~");
		expect(ui.node("editor").p.text).toBe(marker + " suffi[Paste #2, 1500 chars]x");
		ui.type("\r");
		expect(acted.chats).toEqual([[AGENT_ID, first + " suffi" + second + "x"]]);
		ui.type(marker);
		ui.type("\r");
		expect(acted.chats.at(-1)).toEqual([AGENT_ID, marker]);
	});

	it("does not restore a private draft to a replacement with the same ID", async () => {
		const { ui, controller, openViewer, agents, acted } = await openHub();
		await using _ui = ui;
		await openViewer();
		ui.type("private draft");
		expect(ui.node("editor").p.text).toBe("private draft");
		expect(controller.navigateMenuHistory(-1)).toBe(true);
		const original = agents.get(AGENT_ID)!;
		expect(agents.unregister(AGENT_ID)).toBe(true);
		agents.register({ ...original });
		expect(agents.get(AGENT_ID)).not.toBe(original);
		expect(controller.navigateMenuHistory(1)).toBe(true);
		expect(ui.surface().layer.map(node => node.k)).toEqual(["picker"]);
		ui.type("\r");
		expect(ui.node("editor").p.text).toBe("");
		expect(acted.chats).toEqual([]);
	});

	it("opens as a page of its own: the viewer card in main, the message draft focused", async () => {
		const { ui, openViewer } = await openHub();
		await using _ui = ui;
		expect(ui.surface().layer.map(node => node.k)).toEqual(["picker"]);

		await openViewer();

		const page = ui.surface();
		expect({ mode: page.mode, role: page.role }).toEqual({ mode: "screen", role: "omp.session" });
		expect(page.main.map(node => [node.k, node.p.role])).toEqual([["card", "omp.hub.transcript"]]);
		expect(page.dock).toEqual([]);
		expect(page.layer).toEqual([]);
		expect(page.focus).toBe(ui.node("editor").id);
	});

	it("does not offer the guest host turn controls", async () => {
		const { ui, acted, openViewer } = await openHub();
		await using _ui = ui;
		await openViewer();
		expect(ui.node("row", "turn-usage").p.title).toContain("1,078");
		expect(() => ui.node("icon", "rewind")).toThrow("No icon rewind");
		expect(acted.prompts).toEqual([]);
		expect(acted.replies).toEqual([]);
	});

	it("shows the local session's transcript controls and runs the session's handlers", async () => {
		using temp = TempDir.createSync("viewer-actions-");
		const sessionFile = path.join(temp.path(), "worker.jsonl");
		writeFileSync(sessionFile, TRANSCRIPT);
		const shell = new Shell();
		await using ui = await nativeShell(shell);
		const acted: Acted = { prompts: [], replies: [], chats: [] };
		const ref = { kind: "sub", status: "idle" as const, sessionFile };
		const viewer = new AgentTranscriptViewerModel({
			agentId: AGENT_ID, transcript: agentTranscriptSource, registry: { get: () => ref },
			terminalRows: () => 24, expandKeys: [], hubKeys: [], onClose() {}, onHubClose() {},
			actions: {
				prompt: (act, text, ts) => void acted.prompts.push([act, text, ts]),
				reply: (act, _message, text) => void acted.replies.push([act, text]),
			},
		});
		const handle = shell.overlays.show(() => fullscreenMenuView("agent-transcript", AgentTranscriptViewer({ model: viewer })), { onClose: () => viewer.dispose() });
		using _close = { [Symbol.dispose]: () => handle.close() };

		// The prompt: a hold menu, and Copy, Rewind and the time sent under it.
		const tools = ui.node("row", "tools");
		const prompt = ui.get(tools.parent!);
		expect(prompt.p.role).toBe("omp.user");
		expect(tools.c).toHaveLength(4);
		expect(ui.get(tools.c[3]!).p.role).toBe("omp.user.time");
		expect((prompt.p.actions as { hold: { id: string }[] }).hold.map(entry => entry.id)).toEqual([
			"copy-message",
			"edit-turn",
			"retry-turn",
			"rewind-turn",
			"fork-turn",
		]);
		ui.click("icon", "copy");
		ui.click("icon", "rewind");
		expect(acted.prompts).toEqual([
			["copy-message", "Reply with a greeting.", PROMPT_AT],
			["rewind", "Reply with a greeting.", PROMPT_AT],
		]);

		// The reply: an agent-attributed assignment starts no turn clock, so the usage line has no duration.
		const usageRow = ui.node("row", "turn-usage");
		expect(usageRow.p.title).toBe("This turn: 1,078 tokens (1,000 in · 78 out)");
		const copy = ui.get(usageRow.c[0]!);
		expect(copy.p.role).toBe("omp.turn.copy");
		ui.send({ ev: "action", sf: ui.sf, id: copy.id, act: "copy-answer" });
		expect(acted.replies).toEqual([["copy-answer", "Hello from the worker."]]);
	});

	it("retains the draft on Escape and submits the continued message on Enter", async () => {
		const { ui, acted, openViewer } = await openHub();
		await using _ui = ui;
		await openViewer();

		ui.type("hello");
		expect(ui.node("editor").p.text).toBe("hello");
		ui.type("\x1b");
		expect(ui.node("editor").p.text).toBe("hello");
		expect(ui.surface().mode).toBe("screen");

		ui.type("\t");
		ui.type(" steer left");
		ui.type("\r");
		expect(acted.chats).toEqual([[AGENT_ID, "hello steer left"]]);
		expect(ui.node("editor").p.text).toBe("");
		expect(ui.surface().mode).toBe("screen");
	});

	it("goes back to the hub on Escape and on its close control", async () => {
		const { ui, openViewer } = await openHub();
		await using _ui = ui;

		await openViewer();
		ui.type("\x1b");
		expect(ui.surface().mode).toBe("inline");
		expect(ui.surface().layer.map(node => node.k)).toEqual(["picker"]);

		ui.type("\r");
		expect(ui.surface().mode).toBe("screen");
		ui.click("button", "esc-close");
		expect(ui.surface().mode).toBe("inline");
		expect(ui.surface().layer.map(node => node.k)).toEqual(["picker"]);
	});

	it("closes the viewer and the hub on the hub key, back on the composer", async () => {
		const { ui, openViewer } = await openHub();
		await using _ui = ui;
		await openViewer();

		// Alt+A.
		ui.type("\x1ba");

		const session = ui.surface();
		expect(session.mode).toBe("inline");
		expect(session.layer).toEqual([]);
		expect(session.focus).toBe(ui.node("editor").id);
	});
});
