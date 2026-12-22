import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { UiNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { SESSION_INFO_SHEET, SessionInfo } from "../../../src/ui/overlays/panels/session-info";
import { showSheet } from "../../../src/ui/overlays/sheet";
import { Shell } from "../../../src/ui/shell/shell";
import { mountOverlay } from "../../helpers/overlay-terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const previousKeybindings = getKeybindings();

afterEach(() => {
	setKeybindings(previousKeybindings);
	vi.restoreAllMocks();
});

describe("session info overlay", () => {
	function frame(report: string, columns: number, rows: number) {
		const term = mountOverlay(
			() => SessionInfo({ report, theme: loadThemeSync("dark"), rows: () => rows, onClose: () => {} }),
			{ columns, rows, focusKind: "col" },
		);
		try {
			term.render();
			return term.screen().filter(line => line.trim());
		} finally {
			term.dispose();
		}
	}

	it("renders session details, footer help, and fixed-width box rows", () => {
		const lines = frame("File: /tmp/session.jsonl\nProvider: openai\nTokens: 42", 48, 12);
		const text = lines.join("\n");
		expect(text).toContain("Session Info");
		expect(text).toContain("File: /tmp/session.jsonl");
		expect(text).toContain("close");
		expect(lines.map(line => visibleWidth(line))).toEqual(Array(lines.length).fill(48));
		expect(lines[0]).toContain(currentTheme().symbols.box.topLeft);
		expect(lines.at(-1)).toContain(currentTheme().symbols.box.bottomLeft);
		expect(lines).toHaveLength(7);
	});

	it("preserves exact-width details when the scrollbar is visible", () => {
		const lines = frame(["A".repeat(43) + "Z", "line 2", "line 3", "line 4", "line 5"].join("\n"), 48, 8);
		expect(lines.join("\n")).toContain("Z");
	});

	it("keeps narrow panels within the terminal height", () => {
		const lines = frame(Array.from({ length: 20 }, (_, i) => "Detail " + i).join("\n"), 12, 8);
		expect(lines.length).toBeLessThanOrEqual(8);
		expect(lines[0]).toContain(currentTheme().symbols.box.topLeft);
		expect(lines.at(-1)).toContain(currentTheme().symbols.box.bottomLeft);
	});

	it("owns Escape through TUI focus and restores the editor without forwarding it", () => {
		const shell = new Shell();
		const inputs = vi.fn(() => true);
		const editor = new UiNode("input", { onKey: inputs });
		shell.setHome(editor);
		const term = createTestTerminal(() => ({}), { surface: shell.surface, theme: loadThemeSync("dark") });
		let handle: ReturnType<typeof showSheet>;
		const onClose = vi.fn(() => handle.close());
		try {
			handle = showSheet(shell, SESSION_INFO_SHEET, () =>
				SessionInfo({ report: "File: in-memory", theme: currentTheme(), rows: () => 24, onClose }),
			);
			expect(shell.focused()).toBe(handle.node);
			term.press("escape");
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(inputs).not.toHaveBeenCalled();
			expect(shell.focused()).toBe(editor);
		} finally {
			shell.overlays.closeAll();
			term.dispose();
		}
	});
	it("scrolls long details and closes on the configured cancel key", () => {
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "ctrl+g" }));
		const onClose = vi.fn();
		const report = Array.from({ length: 20 }, (_, index) => `Detail ${index}`).join("\n");
		const term = mountOverlay(() => SessionInfo({ report, theme: loadThemeSync("dark"), rows: () => 8, onClose }), {
			columns: 40,
			rows: 8,
			focusKind: "col",
		});
		try {
			const initial = term.screen().join("\n");
			term.press("down");
			term.render();
			const scrolled = term.screen().join("\n");

			expect(scrolled).not.toBe(initial);
			expect(onClose).not.toHaveBeenCalled();
			term.press("escape");
			expect(onClose).not.toHaveBeenCalled();
			term.press("ctrl+g");
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			term.dispose();
		}
	});
});
