/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SidePanelController } from "@oh-my-pi/pi-coding-agent/modes/controllers/side-panel-controller";
import { cfgSidebarEnabled, cfgSidebarView, cfgSidebarWidthColumns } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { initTheme } from "../src/ui/theme/service";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { decodeMouse } from "@oh-my-pi/pi-tui/driver/input/mouse";
import { measureSideDock } from "@oh-my-pi/pi-tui/side-dock";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { logger } from "@oh-my-pi/pi-utils";
import { createModeTerminal } from "./helpers/mode-terminal";

defineRolePainter("canvas", "test.sidebar.card", (node, cx) => ({
	rows: [cx.hovered(node) ? cx.theme.bg("selectedBg", "card one") : "card one"],
	hits: [{ node, item: "card", row: 0, col: 0, height: 1, width: cx.width }],
}));

async function harness(columns: number, overrides: Record<string, unknown> = {}) {
	const term = createModeTerminal({ columns, rows: 24 });
	const shell = term.frame.shell;
	const settings = Settings.isolated(overrides);
	const controller = new SidePanelController({ shell, settings, keybindings: KeybindingsManager.inMemory() });
	shell.transcript.append(() => <canvas role="test.sidebar.card" paint={() => ["card one"]} />);
	await term.start();
	shell.setInlineMouse("any");
	await term.settle();
	const geometry = () => {
		const dock = shell.sideDock();
		return dock && measureSideDock(dock, shell.size().columns);
	};
	return { term, shell, settings, controller, geometry, settle: () => term.settle(), stop: async () => {
		await shell.stop();
		controller.dispose();
		term.dispose();
	} };
}

function click(row: number, col: number) {
	return decodeMouse(`\x1b[<0;${col + 1};${row + 1}M`)!;
}

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("SidePanelController", () => {
	it("toggles the dock when wide and a fullscreen form when narrow", async () => {
		const wide = await harness(120);
		try {
			wide.controller.toggle();
			await wide.settle();
			expect(cfgSidebarEnabled.get(wide.settings)).toBe(true);
			expect(wide.controller.docked).toBe(true);
			expect(wide.controller.fullscreenOpen).toBe(false);
			wide.controller.toggle();
			await wide.settle();
			expect(cfgSidebarEnabled.get(wide.settings)).toBe(false);
			expect(wide.controller.docked).toBe(false);
		} finally {
			await wide.stop();
		}

		const narrow = await harness(100);
		try {
			const ui = narrow.shell;
			narrow.controller.toggle();
			await narrow.settle();
			expect(narrow.controller.fullscreenOpen).toBe(true);
			expect(cfgSidebarEnabled.get(narrow.settings)).toBe(false);
			expect(ui.overlays.open()).toBe(true);

			// Escape inside the form closes it through onClose.
			narrow.term.press("escape");
			await narrow.settle();
			expect(narrow.controller.fullscreenOpen).toBe(false);
			expect(ui.overlays.open()).toBe(false);
			// The next toggle reopens rather than hiding an overlay that is already gone.
			narrow.controller.toggle();
			await narrow.settle();
			expect(narrow.controller.fullscreenOpen).toBe(true);

			// Widening past the threshold does not turn the same key into "dock".
			narrow.term.resize(120, 24);
			await narrow.settle();
			narrow.controller.toggle();
			await narrow.settle();
			expect(narrow.controller.fullscreenOpen).toBe(false);
			expect(cfgSidebarEnabled.get(narrow.settings)).toBe(false);
		} finally {
			await narrow.stop();
		}

		const stacked = await harness(100);
		try {
			const ui = stacked.shell;
			stacked.controller.toggle();
			const dialog = ui.overlays.show(() => <text text="dialog" />);
			await stacked.settle();
			stacked.controller.closeFullscreen();
			await stacked.settle();
			expect(stacked.controller.fullscreenOpen).toBe(false);
			expect(ui.overlays.open()).toBe(true);
			expect(ui.focused()).toBe(dialog.node);
		} finally {
			await stacked.stop();
		}
	});

	it("warns once about out-of-range widths and docks with the defaults", async () => {
		const warn = vi.spyOn(logger, "warn");
		const ratio = await harness(120, { "sidebar.enabled": true, "sidebar.width.ratio": 0.9 });
		try {
			ratio.controller.applySettings();
			ratio.controller.applySettings();
			await ratio.settle();
			const warnings = warn.mock.calls.filter(([, meta]) => JSON.stringify(meta).includes("sidebar.width.ratio"));
			expect(warnings).toHaveLength(1);
			// The default ratio 0.3 of 120 columns, not 0.9.
			expect(ratio.geometry()?.panelWidth).toBe(36);
		} finally {
			await ratio.stop();
		}

		warn.mockClear();
		const negative = await harness(120, {
			"sidebar.enabled": true,
			"sidebar.width.min": -1,
			"sidebar.width.max": -1,
		});
		try {
			negative.controller.applySettings();
			negative.controller.applySettings();
			await negative.settle();
			const warnings = warn.mock.calls.filter(([, meta]) => JSON.stringify(meta).includes("sidebar.width"));
			expect(warnings).toHaveLength(1);
			// Defaults (32–48, ratio 0.3 of 120 → 36), not a zero-width panel.
			expect(negative.geometry()?.panelWidth).toBe(36);
		} finally {
			await negative.stop();
		}

		warn.mockClear();
		const bounds = await harness(120, { "sidebar.enabled": true, "sidebar.width.min": 50, "sidebar.width.max": 40 });
		try {
			bounds.controller.applySettings();
			bounds.controller.applySettings();
			await bounds.settle();
			const warnings = warn.mock.calls.filter(([, meta]) => JSON.stringify(meta).includes("sidebar.width.min"));
			expect(warnings).toHaveLength(1);
			expect(bounds.geometry()?.panelWidth).toBe(36);
		} finally {
			await bounds.stop();
		}
	});

	it("raises the dock threshold to what custom minimum widths need", async () => {
		// 60-column panel + 60-column chat + divider need 123 columns; the default 110 cannot dock them.
		const h = await harness(120, { "sidebar.width.min": 60, "sidebar.width.max": 80, "sidebar.splitAt": 110 });
		try {
			h.controller.toggle();
			await h.settle();
			// 120 columns is narrow for these widths: the toggle shows the fullscreen form.
			expect(h.controller.fullscreenOpen).toBe(true);
			expect(cfgSidebarEnabled.get(h.settings)).toBe(false);
			h.controller.closeFullscreen();
			h.term.resize(130, 24);
			await h.settle();
			h.controller.toggle();
			await h.settle();
			expect(h.controller.docked).toBe(true);
			expect(h.geometry()?.panelWidth).toBeGreaterThanOrEqual(60);
		} finally {
			await h.stop();
		}
	});

	it("decides wide versus narrow from the same whole-column widths the split docks with", async () => {
		// SplitPane floors 60.9 to 60, so 123 columns fit 60 + divider + 60: the dock
		// shows, and the toggle must dock rather than open the fullscreen form over it.
		const h = await harness(123, { "sidebar.width.min": 60.9, "sidebar.width.max": 80, "sidebar.splitAt": 110 });
		try {
			h.controller.toggle();
			await h.settle();
			expect(h.controller.fullscreenOpen).toBe(false);
			expect(cfgSidebarEnabled.get(h.settings)).toBe(true);
			expect(h.controller.docked).toBe(true);
		} finally {
			await h.stop();
		}
	});

	for (const side of ["right", "left"] as const) {
		it(`routes inline mouse by column on a ${side} dock`, async () => {
			const h = await harness(120, { "sidebar.enabled": true, "sidebar.side": side, "sidebar.view": "todo" });
			try {
				const routed: number[] = [];
				h.controller.registerView("todo", {
					id: "todo",
					title: "TODO",
					content: {
						render: () => ["task"],
					routeMouse: (_event, line) => routed.push(line),
					},
				});
				h.controller.applySettings();
				await h.settle();
				const geometry = h.geometry();
				if (!geometry) throw new Error("expected a docked frame");
				const { chatLeft, panelLeft, divider } = geometry;
				const cardRow = h.term.screen().findIndex(row => row.includes("card one"));
				const background = () => h.term.engine.cell(chatLeft + 1, cardRow)?.bg;
				const plain = background();
				const hover = () => h.term.feed(`\x1b[<35;${chatLeft + 2};${cardRow + 1}M`);
				hover();
				await h.settle();
				expect(background()).not.toEqual(plain);

				// Chat column: not consumed, row routing continues.
				expect(h.controller.routeInlineMouse(click(cardRow, chatLeft + 1))).toBe(false);
				// Panel body row 1 (under the title): routed with the panel-local row.
				expect(h.controller.routeInlineMouse(click(1, panelLeft + 1))).toBe(true);
				expect(routed).toEqual([0]);
				// Divider: consumed with no action; the painted hover band clears on its own.
				hover();
				await h.settle();
				expect(background()).not.toEqual(plain);
				h.term.feed(`\x1b[<0;${divider + 2};${cardRow + 1}M`);
				expect(routed).toEqual([0]);
				await h.settle();
				expect(background()).toEqual(plain);
				// With no hover target left, further motion over the divider paints nothing.
				const writes = h.term.memory.output.length;
				h.term.feed(`\x1b[<35;${divider + 2};${cardRow + 1}M`);
				await h.settle();
				expect(h.term.memory.output).toHaveLength(writes);
				// Out-of-range rows are not routed.
				expect(h.controller.routeInlineMouse(click(24, panelLeft + 1))).toBe(false);
				// While the alt screen owns the display no viewport is published: nothing routes.
				const overlay = h.shell.overlays.show(() => <overlay size="full"><text text="modal" /></overlay>);
				await h.settle();
				expect(h.controller.routeInlineMouse(click(1, panelLeft + 1))).toBe(false);
				overlay.close();
			} finally {
				await h.stop();
			}
		});
	}

	for (const side of ["right", "left"] as const) {
		it(`resizes a ${side} dock by dragging the divider and resets it on a right-click`, async () => {
			const h = await harness(160, { "sidebar.enabled": true, "sidebar.side": side });
			try {
				h.controller.applySettings();
				await h.settle();
				const before = h.geometry();
				if (!before) throw new Error("expected a docked frame");
				const report = (button: number, col: number, suffix = "M") => {
					const event = decodeMouse(`\x1b[<${button};${col + 1};2${suffix}`);
					if (!event) throw new Error("bad report");
					return h.controller.routeInlineMouse(event);
				};
				const bar = before.divider + 1;
				expect(report(0, bar)).toBe(true);
				// Drag ten columns toward the chat: the panel widens live.
				const toward = side === "right" ? -10 : 10;
				expect(report(32, bar + toward)).toBe(true);
				await h.settle();
				expect(h.geometry()?.panelWidth).toBe(before.panelWidth + 10);
				expect(cfgSidebarWidthColumns.get(h.settings)).toBe(0);
				// Release (over the chat column, still consumed) keeps the width.
				expect(report(0, bar + toward, "m")).toBe(true);
				await h.settle();
				expect(cfgSidebarWidthColumns.get(h.settings)).toBe(before.panelWidth + 10);
				expect(h.geometry()?.panelWidth).toBe(before.panelWidth + 10);
				// If release happened outside the terminal, plain hover must not keep resizing.
				const movedBar = h.geometry()!.divider + 1;
				report(0, movedBar);
				report(35, movedBar + toward);
				await h.settle();
				expect(h.geometry()?.panelWidth).toBe(before.panelWidth + 10);
				// The chat keeps its minimum however far the pointer goes.
				const after = h.geometry()!;
				report(0, after.divider + 1);
				report(32, side === "right" ? 0 : 159);
				report(0, side === "right" ? 0 : 159, "m");
				await h.settle();
				expect(h.geometry()!.chatWidth).toBeGreaterThanOrEqual(60);
				// Right-click on the divider returns to the ratio and bounds.
				report(2, h.geometry()!.divider + 1);
				await h.settle();
				expect(cfgSidebarWidthColumns.get(h.settings)).toBe(0);
				expect(h.geometry()?.panelWidth).toBe(before.panelWidth);
			} finally {
				await h.stop();
			}
		});
	}

	it("re-renders cached section titles in a new theme after invalidate", async () => {
		const h = await harness(120, { "sidebar.enabled": true, "sidebar.view": "todo" });
		const original = currentTheme();
		try {
			h.controller.registerView("todo", { id: "todo", title: "TODO", content: () => ["task"] });
			h.controller.applySettings();
			await h.settle();
			const light = loadThemeSync("light");
			expect(light).toBeDefined();
			const darkTitle = currentTheme().style("accent strong", "TODO");
			setCurrentTheme(light);
			const lightTitle = currentTheme().style("accent strong", "TODO");
			expect(lightTitle).not.toBe(darkTitle);
			h.controller.invalidate();
			await h.settle();
			expect(h.controller.render(36)[0]).toContain(lightTitle);
		} finally {
			setCurrentTheme(original);
			await h.stop();
		}
	});

	it("shows one view at a time and cycles views on a right-click in the panel", async () => {
		const h = await harness(120, { "sidebar.enabled": true });
		try {
			cfgSidebarView.set(h.settings, "todo");
			h.controller.registerView("todo", { id: "todo", title: "TODO", content: () => ["task one"] });
			h.controller.registerView("agents", { id: "agents", title: "AGENTS", content: () => ["agent row"] });
			h.controller.registerView("irc", { id: "irc", title: "IRC", content: () => ["irc line"] });
			h.controller.applySettings();
			await h.settle();
			const screen = () => h.term.screen().join("\n");
			expect(screen()).toContain("task one");
			expect(screen()).not.toContain("agent row");
			expect(h.controller.dockedView).toBe("todo");

			const geometry = h.geometry();
			if (!geometry) throw new Error("expected a docked frame");
			const rightClick = decodeMouse(`\x1b[<2;${geometry.panelLeft + 2};2M`);
			if (!rightClick) throw new Error("bad report");
			expect(h.controller.routeInlineMouse(rightClick)).toBe(true);
			await h.settle();
			expect(cfgSidebarView.get(h.settings)).toBe("agents");
			expect(screen()).toContain("agent row");
			expect(screen()).not.toContain("task one");

			h.controller.routeInlineMouse(rightClick);
			h.controller.routeInlineMouse(rightClick);
			await h.settle();
			expect(h.controller.dockedView).toBe("todo");
			expect(screen()).toContain("task one");
		} finally {
			await h.stop();
		}
	});

	it("opens a narrow terminal's fullscreen form on the chosen view and closes it with close()", async () => {
		const h = await harness(100);
		try {
			h.controller.registerView("todo", { id: "todo", title: "TODO", content: () => ["task one"] });
			h.controller.registerView("irc", { id: "irc", title: "IRC", content: () => ["irc line"] });
			h.controller.showView("irc");
			await h.settle();
			expect(h.controller.fullscreenOpen).toBe(true);
			expect(cfgSidebarEnabled.get(h.settings)).toBe(false);
			expect(h.controller.dockedView).toBeUndefined();
			expect(h.term.screen().join("\n")).toContain("irc line");

			h.controller.showView("todo");
			await h.settle();
			expect(h.controller.fullscreenOpen).toBe(true);
			expect(h.term.screen().join("\n")).toContain("task one");

			h.controller.close();
			await h.settle();
			expect(h.controller.fullscreenOpen).toBe(false);
		} finally {
			await h.stop();
		}
	});
});
