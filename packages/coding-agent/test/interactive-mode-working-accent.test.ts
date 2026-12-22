/**
 * The working row's session accent follows the session mid-run, as the old loader re-read it per
 * frame: a rename recolors the running row, and turning `statusLine.sessionAccent` off drops it.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStatusLineSessionAccent } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { adjustHsv, relativeLuminance } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { sessionAccentHex } from "../src/ui/status/accent";
import { workingLabel, type WorkingAccent } from "../src/ui/dock/working";
import { endThemePreview, previewTheme } from "../src/ui/theme/service";
import { useModeHarness } from "./helpers/tcodingagen19";

function find(node: UiNode, role: string): UiNode | undefined {
	if (node.props().role === role) return node;
	for (const child of node.children()) {
		const found = find(child, role);
		if (found) return found;
	}
	return undefined;
}

describe("working row session accent", () => {
	const h = useModeHarness();

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	const accentPair = (): WorkingAccent | undefined => {
		const row = h.mode.shell.surface
			.dock()
			.map(node => find(node, "omp.working"))
			.find(node => node !== undefined);
		if (!row) throw new Error("expected the working row");
		return (row.props() as { term?: { accent?: WorkingAccent } }).term?.accent;
	};
	const accent = () => accentPair()?.main;

	it("recolors the running row when the session is renamed, and drops the accent when it is turned off", async () => {
		const { mode, session } = h;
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
		const { mode, session } = h;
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
		const row = h.mode.hud.status.current();
		if (row?.kind !== "working") throw new Error("Expected a mounted working row");
		return row.spec;
	};

	it("shares the session hue between the label and the dim running glyph across repaints", async () => {
		const { mode, session } = h;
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
		const { mode, session } = h;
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
		const { mode, session } = h;
		Object.defineProperty(session, "isStreaming", { configurable: true, value: true });
		const rename = vi.spyOn(session, "renameTitle").mockResolvedValue(null);
		try {
			mode.ensureWorkingRow();
			const start = working().startedAt;
			expect(await executeBuiltinSlashCommand("/rename", { ctx: mode })).toBe(true);
			expect(session.isStreaming).toBe(true);
			expect(working().startedAt).toBe(start);
			expect(workingLabel(working(), start)).toContain("Working");
		} finally {
			rename.mockRestore();
			Reflect.deleteProperty(session, "isStreaming");
		}
	});

	it("restarts a working loader detached by transient status cleanup", async () => {
		const { mode, session } = h;
		await session.sessionManager.setSessionName("Detached loader session", "user");
		mode.ensureWorkingRow();
		const original = working();
		expect(workingLabel(original, original.startedAt)).toContain("Working");
		mode.clearTransientSessionUi();
		expect(mode.hud.status.current()?.kind).not.toBe("working");
		mode.ensureWorkingRow();
		const restarted = working();
		expect(workingLabel(restarted, restarted.startedAt)).toContain("Working");
		expect(accent()).toMatch(/^#/);
	});

	it("keeps the run's elapsed origin when a focus switch recreates the loader", () => {
		const { mode, session } = h;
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
