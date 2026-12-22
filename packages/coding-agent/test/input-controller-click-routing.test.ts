import { describe, expect, it, vi } from "bun:test";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { SubagentHud, SubagentHudModel, subagentEntries } from "../src/ui/dock/subagents";
import { Shell } from "../src/ui/shell";

// This ID used to identify the toggle, but is now a valid agent ID.
const PINNED_HUD_TOGGLE_ID = "@omp:toggle-pinned-hud";

function mount(firstId = "Worker") {
	const model = new SubagentHudModel();
	const focus = vi.fn(),
		toggle = vi.fn();
	model.onFocus = focus;
	model.onToggle = toggle;
	model.entries.set(
		subagentEntries(
			[firstId, "Beta", "Gamma", "Delta"].map(id => ({
				kind: "subagent",
				id,
				label: id,
				status: "active",
				detached: true,
				lastUpdate: Date.now(),
			})),
		),
	);
	const term = createTestTerminal(() => ({ main: SubagentHud({ model }) }), {
		columns: 120,
		rows: 30,
		theme: currentTheme(),
	});
	return {
		term,
		focus,
		toggle,
		press(label: string, button: "left" | "wheel-up" | "wheel-down" = "left") {
			const row = term.screen().findIndex(text => text.includes(label));
			if (row < 0) throw new Error("Missing HUD row: " + label + "\n" + term.screen().join("\n"));
			term.mouse({ row, col: 2, button, action: "press", mods: [] });
		},
		[Symbol.dispose]() {
			term.dispose();
		},
	};
}

describe("Pinned HUD click routing", () => {
	it("focuses a live agent whose id equals the toggle sentinel", () => {
		using h = mount(PINNED_HUD_TOGGLE_ID);
		h.press("toggle-pinned-hud");
		expect(h.focus).toHaveBeenCalledWith(PINNED_HUD_TOGGLE_ID);
		expect(h.toggle).not.toHaveBeenCalled();
	});

	it("toggles when no live agent matches the sentinel", () => {
		using h = mount();
		h.press("more — expand");
		expect(h.toggle).toHaveBeenCalledTimes(1);
		expect(h.focus).not.toHaveBeenCalled();
	});

	it("consumes wheel ticks without scrolling or clicking", () => {
		using h = mount();
		const before = h.term.screen();
		h.press("more — expand", "wheel-up");
		h.press("Worker", "wheel-down");
		expect(h.term.screen()).toEqual(before);
		expect(h.toggle).not.toHaveBeenCalled();
		expect(h.focus).not.toHaveBeenCalled();
	});

	it("leaves wheel ticks unclaimed with capture off", async () => {
		const shell = new Shell();
		const term = memoryTerminal({ columns: 80, rows: 20 });
		await shell.start({ theme: currentTheme, driver: term.options, native: false });
		try {
			shell.setInlineMouse("any");
			expect(term.output.join("")).toContain("\x1b[?1003h");
			const at = term.output.length;
			shell.setInlineMouse("off");
			const released = term.output.slice(at).join("");
			expect(released).toContain("\x1b[?1003l");
			expect(released).toContain("\x1b[?1006l");
		} finally {
			await shell.stop();
			shell.surface.dispose();
		}
	});
});
