import { afterAll, beforeAll, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { OperatorIrcClient } from "@oh-my-pi/pi-coding-agent/irc/operator";
import { within } from "../src/ui/shell";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { decodeMouse } from "@oh-my-pi/pi-tui/driver/input/mouse";
import { measureSideDock } from "@oh-my-pi/pi-tui/side-dock";
import { initTheme } from "../src/ui/theme/service";
import type { IrcLogEntry } from "../src/irc/irc-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal } from "./helpers/mode-terminal";

let tempDir: TempDir;
let authStorage: AuthStorage;
let session: AgentSession;

beforeAll(async () => {
	await initTheme();
	resetSettingsForTest();
	tempDir = TempDir.createSync("@pi-side-panel-irc-");
	await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	const modelRegistry = new ModelRegistry(authStorage);
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
	session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
		settings: Settings.isolated({ "sidebar.enabled": true, "sidebar.view": "irc" }),
		modelRegistry,
	});
});

afterAll(async () => {
	await session?.dispose();
	authStorage?.close();
	tempDir?.removeSync();
	resetSettingsForTest();
});

it("pages to an older IRC row and opens the matching message by Enter or click", async () => {
	const entries = Array.from({ length: 48 }, (_, index): IrcLogEntry => {
		const id = `irc-${String(index).padStart(2, "0")}`;
		return {
			message: { id, from: `peer-${id}`, to: "Main", group: "everyone", body: `body-${id}`, ts: index },
			outcome: "injected",
			broadcast: false,
		};
	});
	const history = vi.spyOn(IrcBus.prototype, "historyForRoot").mockReturnValue(entries);
	const term = createModeTerminal({ columns: 120, rows: 24 });
	const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
	const registry = AgentRegistry.global();
	const root = registry.register({ id: "side-panel-irc-test", displayName: "Main", kind: "main", session });
	const client = new OperatorIrcClient(root, session, {
		operatorName: "Operator",
		requestRender: () => mode.sidePanel?.invalidate(),
		reconcileOverlay() {},
		agentDir: tempDir.path(),
	});
	Object.defineProperty(mode, "ircClient", { get: () => client });
	const selected = () =>
		new Set(
			term.screen().flatMap((line, row) => {
				const id = line.match(/irc-\d\d/)?.[0];
				return id && term.engine.cell(line.indexOf(id), row)?.bg != null ? [id] : [];
			}),
		);
	const send = async (key: string) => {
		term.feed(key);
		await term.settle();
	};
	const viewerSelection = () => {
		const top = mode.shell.overlays.top();
		const focus = mode.shell.focused();
		if (!top || !focus || (focus !== top.node && !within(focus, top.node))) {
			throw new Error("Expected the IRC client to have focus");
		}
		const selectedHeader = term.screen().find(line => line.includes("▍"));
		return selectedHeader?.match(/irc-\d\d/)?.[0];
	};
	try {
		await mode.init();
		mode.sidePanel.applySettings();
		mode.sidePanel.toggleFocus();
		await term.settle();
		await send("\x1b[B");
		const newest = entries.at(-1)!.message.id;
		expect([...selected()]).toEqual([newest]);
		const page = new Set(term.screen().flatMap(line => line.match(/irc-\d\d/g) ?? [])).size;
		expect(page).toBeGreaterThan(2);
		const paged = entries.at(-1 - page)!.message.id;
		await send("\x1b[6~");
		expect([...selected()]).toEqual([paged]);
		await send("\r");
		// Under load the overlay can own focus before its first frame lands. Wait for any
		// selected message, then verify its identity independently of the readiness check.
		await term.waitFor(screen => screen.some(row => row.includes("▍") && row.includes("irc-")));
		expect(viewerSelection()).toBe(paged);
		expect(
			term
				.screen()
				.some((line, row, viewport) => line.includes("▍") && viewport[row + 1]?.includes(`body-${paged}`)),
		).toBe(true);

		// Esc only leaves to the message list; q closes the viewer.
		await send("\x1b");
		expect(viewerSelection()).toBe(paged);
		await send("q");
		const dock = mode.shell.sideDock();
		const panel = dock && measureSideDock(dock, term.frame.shell.size().columns);
		if (!panel) throw new Error("Expected the IRC side panel to be docked");
		const neighbor = entries.at(-page)!.message.id;
		const row = term.screen().findIndex(line => line.includes(`body-${neighbor}`));
		expect(row).toBeGreaterThanOrEqual(0);
		const click = decodeMouse(`\x1b[<0;${panel.panelLeft + 2};${row + 1}M`);
		if (!click) throw new Error("Expected a mouse report");
		expect(mode.sidePanel.routeInlineMouse(click)).toBe(true);
		await term.waitFor(screen => screen.some(row => row.includes("▍") && row.includes("irc-")));
		expect(viewerSelection()).toBe(neighbor);
		await send("q");
	} finally {
		mode.stop();
		client.dispose();
		registry.unregister(root.id, root);
		await mode.shell.stop();
		term.dispose();
		history.mockRestore();
	}
});
