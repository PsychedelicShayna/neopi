import { afterEach, describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { postmortem } from "@oh-my-pi/pi-utils";

// A Ctrl+D during committed shutdown hard-exits through
// postmortem.exitProcess(), which skips the postmortem cleanups — including the
// terminal restore. The kitty keyboard frame omp pushed stayed on the terminal's
// stack, so the parent shell received Ctrl+C as `CSI 99;5u` and zsh printed
// `9;5u` at the prompt. The terminal must be handed back before the exit.

class ExitCalled extends Error {}

describe("InputController hard-abort Ctrl+D", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("pops the kitty keyboard frame before exiting mid-shutdown", async () => {
		const term = await startProcessDriver({}, "\x1b[?0u");
		try {
			expect(term.output.join("")).toContain("\x1b[>5u");
			term.output.length = 0;

			let atExit = "";
			const exitSpy = vi.spyOn(postmortem, "exitProcess").mockImplementation(() => {
				atExit = term.output.join("");
				throw new ExitCalled();
			});

			const ctx = {
				isShuttingDown: true,
				isTeardownCommitted: true,
				sessionManager: { flushSync: () => {} },
			} as unknown as InteractiveModeContext;
			const controller = new InputController(ctx);
			controller.handleCtrlC();
			expect(exitSpy).not.toHaveBeenCalled();
			expect(() => controller.handleCtrlD()).toThrow(ExitCalled);

			expect(exitSpy).toHaveBeenCalledWith(130);
			expect(atExit).toContain("\x1b[<u");
			expect(atExit).toContain("\x1b[?2004l");
			expect(term.raw()).toBe(false);
		} finally {
			await term.driver.stop();
		}
	});

	it("opens the menu rather than forcing exit while a close prompt is still open", () => {
		const showAgentMenu = vi.fn();
		const exit = vi.spyOn(postmortem, "exitProcess").mockImplementation(() => {
			throw new ExitCalled();
		});
		const ctx = {
			isShuttingDown: true,
			isTeardownCommitted: false,
			showAgentMenu,
		} as unknown as InteractiveModeContext;
		new InputController(ctx).handleCtrlD();
		expect(showAgentMenu).toHaveBeenCalledTimes(1);
		expect(exit).not.toHaveBeenCalled();
	});
});
