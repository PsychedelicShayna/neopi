/**
 * The working row's session accent follows the session mid-run, as the old loader re-read it per
 * frame: a rename recolors the running row, and turning `statusLine.sessionAccent` off drops it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStatusLineSessionAccent } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { adjustHsv, relativeLuminance, TempDir } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { sessionAccentHex } from "../src/ui/status/accent";
import { workingLabel, type WorkingAccent } from "../src/ui/dock/working";
import { endThemePreview, initTheme, previewTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";

function find(node: UiNode, role: string): UiNode | undefined {
	if (node.props().role === role) return node;
	for (const child of node.children()) {
		const found = find(child, role);
		if (found) return found;
	}
	return undefined;
}

describe("working row session accent", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-working-accent-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		await mode.init({ suppressWelcomeIntro: true });
	});

	afterEach(() => {
		cfgStatusLineSessionAccent.set(settings, true);
		mode.statusLine.reloadSettings();
		mode.clearWorking();
	});

	afterAll(async () => {
		mode?.stop();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	const accentPair = (): WorkingAccent | undefined => {
		const row = mode.shell.surface
			.dock()
			.map(node => find(node, "omp.working"))
			.find(node => node !== undefined);
		if (!row) throw new Error("expected the working row");
		return (row.props() as { term?: { accent?: WorkingAccent } }).term?.accent;
	};
	const accent = () => accentPair()?.main;

	it("recolors the running row when the session is renamed, and drops the accent when it is turned off", async () => {
		await session.sessionManager.setSessionName("Audit the parser", "user");
		mode.ensureWorkingRow();
		const first = accent();
		expect(first).toMatch(/^#/);

		await session.sessionManager.setSessionName("Ship the renderer", "user");
		const renamed = accent();
		expect(renamed).toMatch(/^#/);
		expect(renamed).not.toBe(first);

		cfgStatusLineSessionAccent.set(settings, false);
		mode.statusLine.reloadSettings();
		expect(accent()).toBeUndefined();
		cfgStatusLineSessionAccent.set(settings, true);
		mode.statusLine.reloadSettings();
		expect(accent()).toBe(renamed);
	});

	it("uses the current title, not the old cached hue, when re-enabling accents", async () => {
		await session.sessionManager.setSessionName("Before toggle", "user");
		mode.ensureWorkingRow();
		cfgStatusLineSessionAccent.set(settings, false);
		mode.statusLine.reloadSettings();
		await session.sessionManager.setSessionName("While disabled", "user");
		expect(accent()).toBeUndefined();
		cfgStatusLineSessionAccent.set(settings, true);
		mode.statusLine.reloadSettings();
		expect(accent()).toBe(sessionAccentHex(currentTheme(), "While disabled"));
	});

	const working = () => {
		const row = mode.hud.status.current();
		if (row?.kind !== "working") throw new Error("Expected a mounted working row");
		return row.spec;
	};

	it("shares the session hue between the label and the dim running glyph across repaints", async () => {
		const title = "Shared accent";
		await session.sessionManager.setSessionName(title, "user");
		mode.ensureWorkingRow();
		const main = sessionAccentHex(currentTheme(), title)!;
		expect(main).toMatch(/^#/);
		const expected = { main, dim: adjustHsv(main, { s: 0.55, v: 0.65 }) };
		expect(accentPair()).toEqual(expected);
		mode.statusLine.refresh();
		expect(accentPair()).toEqual(expected);
	});

	it("updates the running accent for a light surface and restores the dark palette", async () => {
		await session.sessionManager.setSessionName("Luminance session", "user");
		mode.ensureWorkingRow();
		try {
			await previewTheme("dark");
			const dark = accent();
			expect(dark).toMatch(/^#/);
			await previewTheme("light");
			const light = accent();
			expect(light).toMatch(/^#/);
			expect(light).not.toBe(dark);
			const surface = relativeLuminance(currentTheme().hex("statusLineBg"))!;
			expect((surface + 0.05) / (relativeLuminance(light!)! + 0.05)).toBeGreaterThanOrEqual(3);
			await previewTheme("dark");
			expect(accent()).toBe(dark);
		} finally {
			await endThemePreview();
		}
	});

	it("preserves the active loader when blank /rename reports usage", async () => {
		Object.defineProperty(session, "isStreaming", { configurable: true, value: true });
		const rename = vi.spyOn(session, "renameTitle").mockResolvedValue(null);
		try {
			mode.ensureWorkingRow();
			const start = working().startedAt;
			expect(await executeBuiltinSlashCommand("/rename", { ctx: mode })).toBe(true);
			expect(session.isStreaming).toBe(true);
			expect(working().startedAt).toBe(start);
			expect(workingLabel(working())).toContain("Working");
		} finally {
			rename.mockRestore();
			Reflect.deleteProperty(session, "isStreaming");
		}
	});

	it("restarts a working loader detached by transient status cleanup", async () => {
		await session.sessionManager.setSessionName("Detached loader session", "user");
		mode.ensureWorkingRow();
		expect(workingLabel(working())).toContain("Working");
		mode.clearTransientSessionUi();
		expect(mode.hud.status.current()?.kind).not.toBe("working");
		mode.ensureWorkingRow();
		expect(workingLabel(working())).toContain("Working");
		expect(accent()).toMatch(/^#/);
	});

	it("keeps the run's elapsed origin when a focus switch recreates the loader", () => {
		const runStartedAt = Date.now() - 90_000;
		Object.defineProperty(session, "runStartedAt", { configurable: true, value: runStartedAt });
		try {
			mode.ensureWorkingRow();
			expect(working().startedAt).toBe(runStartedAt);
			mode.clearTransientSessionUi();
			mode.ensureWorkingRow();
			expect(working().startedAt).toBe(runStartedAt);
		} finally {
			Reflect.deleteProperty(session, "runStartedAt");
		}
	});
});
