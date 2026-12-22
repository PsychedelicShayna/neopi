/**
 * Regression: cancelling the startup `--resume` session picker (e.g. pressing
 * Esc) must terminate the process cleanly. Startup arms long-lived handles
 * (theme/appearance listeners via initTheme, settings save timer, model
 * registry), so the previous bare `return` left the event loop with live
 * handles and the process hung after the picker left the alternate screen.
 *
 * The fix exits via `process.exit(0)` — matching the `--version`/`--export`
 * early-exit convention in the same function. Only this startup call site
 * exits; the in-session `/resume` picker (selector-controller.ts) keeps its own
 * onCancel that just closes the overlay.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

class ProcessExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
		this.name = "ProcessExitSignal";
	}
}

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
});

describe("runRootCommand — startup --resume picker cancellation", () => {
	it.each([false, true])(
		"opens and exits cleanly on cancel (folder read failure: %s)",
		async failFolder => {
			using tempDir = TempDir.createSync("@omp-resume-cancel-");
			const sessionDir = tempDir.path();
			// One answered session so folderSessions is non-empty and the picker (not the
			// "No sessions found" probe) is the path under test.
			await Bun.write(
				path.join(sessionDir, "existing.jsonl"),
				[
					JSON.stringify({
						type: "session",
						id: "existing-session",
						cwd: sessionDir,
						timestamp: new Date().toISOString(),
					}),
					JSON.stringify({
						type: "message",
						id: "e1",
						parentId: null,
						timestamp: new Date().toISOString(),
						message: { role: "assistant", content: "prior work" },
					}),
				].join("\n"),
			);

			const authStorage = await AuthStorage.create(path.join(sessionDir, "auth.db"));
			const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });

			// --print keeps initTheme non-interactive so no global appearance/SIGWINCH
			// listeners leak into the rest of the suite; the picker branch is gated on
			// `resume === true`, not on interactivity, so it still runs.
			const parsed = parseArgs(["--resume", "--print"]);
			parsed.noExtensions = true;
			parsed.noSkills = true;
			parsed.noRules = true;
			parsed.noTools = true;
			parsed.noLsp = true;
			parsed.sessionDir = sessionDir;

			const exitCodes: number[] = [];
			vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
				exitCodes.push(code ?? 0);
				throw new ProcessExitSignal(code ?? 0);
			}) as typeof process.exit);
			vi.spyOn(process.stdout, "write").mockImplementation(() => true);
			if (failFolder) {
				vi.spyOn(SessionManager, "listForPicker").mockRejectedValueOnce(new Error("folder is unreadable"));
				vi.spyOn(SessionManager, "listAllForPicker").mockResolvedValueOnce({
					sessions: [],
					complete: Promise.resolve({ sessions: [] }),
				});
			}

			let pickerCalled = false;
			let thrown: unknown;
			try {
				await runRootCommand(parsed, ["--resume", "--print"], {
					discoverAuthStorage: async () => authStorage,
					settings,
					selectSession: async (sessions, options) => {
						if (failFolder) {
							expect(sessions).toEqual([]);
							expect(options?.folderReadError).toBe("folder is unreadable");
							expect(options?.allSessions?.sessions).toEqual([]);
						}
						pickerCalled = true;
						return null; // user cancelled (Esc)
					},
				});
			} catch (err) {
				thrown = err;
			} finally {
				vi.restoreAllMocks();
				authStorage.close();
			}

			expect(pickerCalled).toBe(true);
			expect(thrown).toBeInstanceOf(ProcessExitSignal);
			// Exactly one clean exit — proves the cancel branch terminates instead of
			// falling through to session creation or returning into a hang.
			expect(exitCodes).toEqual([0]);
		},
		15_000,
	);
});
