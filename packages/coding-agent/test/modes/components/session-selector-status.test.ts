import { describe, expect, it } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { SessionSelectorStatus } from "../../../src/modes/view-model/overlays/session-selector";
import { SessionSelector } from "../../../src/ui/overlays/pickers/session-selector";
import { sessionEntry } from "../../helpers/session-selector";

function render(
	statuses: (SessionSelectorStatus | undefined)[],
	symbolPreset: "unicode" | "nerd" | "ascii" = "unicode",
) {
	const theme = loadThemeSync("dark", { symbolPreset });
	const sessions = statuses.map((status, i) =>
		sessionEntry(String(i), "Session " + i, "2024-01-02T00:00:00Z", { status }),
	);
	const term = createTestTerminal(
		() => ({ layer: SessionSelector({ sessions, terminalRows: 100, onSelect() {}, onCancel() {} }) }),
		{ columns: 120, rows: 100, theme },
	);
	try {
		return { theme, text: term.screen().join("\n") };
	} finally {
		term.dispose();
	}
}

describe("session selector status labels", () => {
	it("renders each derived status as a themed glyph + label on the metadata line", () => {
		const { text, theme } = render(["complete", "interrupted", "aborted", "error", "pending"]);
		for (const [symbol, label] of [
			["success", "done"],
			["warning", "interrupted"],
			["aborted", "aborted"],
			["error", "error"],
			["pending", "pending"],
		] as const) {
			const glyph = theme.symbols.symbol("status." + symbol);
			expect(glyph).not.toBe("");
			expect(text).toContain(glyph + " " + label);
		}
	});

	it("draws the glyph from the active symbol preset (nerdfont / unicode / ascii)", () => {
		const glyphs = new Set<string>();
		for (const preset of ["unicode", "nerd", "ascii"] as const) {
			const { text, theme } = render(["complete"], preset);
			const glyph = theme.symbols.symbol("status.success");
			expect(text).toContain(glyph + " done");
			glyphs.add(glyph);
		}
		expect(glyphs.size).toBe(3);
	});

	it("omits the status segment when status is unknown or unset", () => {
		const { text } = render(["unknown", undefined]);
		expect(text).toContain("Session 0");
		expect(text).toContain("Session 1");
		for (const label of ["done", "interrupted", "aborted", "error", "pending"]) expect(text).not.toContain(label);
	});
});
