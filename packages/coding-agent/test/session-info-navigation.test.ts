import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { SessionInfo } from "../src/ui/overlays/panels/session-info";
import { mountOverlay } from "./helpers/overlay-terminal";

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
const theme = loadThemeSync("dark");
const report = Array.from({ length: 60 }, (_, i) => "Entry " + i).join("\n");
function mount(viewport: { offset: number }, onClose = () => {}) {
	return mountOverlay(() => SessionInfo({ report, viewport, theme, rows: () => 16, onClose }), {
		columns: 80,
		rows: 16,
		focusKind: "col",
	});
}

describe("session information viewer navigation", () => {
	it("shares scrolling motions and restores the viewport on the first reopened frame", () => {
		let closed = 0;
		const viewport = { offset: 0 };
		let view = mount(viewport, () => {
			closed++;
		});
		try {
			view.render();
			view.type("j");
			view.render();
			expect(viewport.offset).toBe(1);
			view.press("ctrl+d");
			view.render();
			expect(viewport.offset).toBe(7);
			const saved = { ...viewport };
			view.type("Gg");
			view.render();
			expect(viewport.offset).toBeGreaterThan(7);
			view.type("g");
			view.render();
			expect(viewport.offset).toBe(0);
			view.type("?");
			view.press("escape");
			expect(closed).toBe(0);
			view.press("escape");
			expect(closed).toBe(1);
			view.dispose();
			view = mount(saved);
			view.render();
			expect(view.screen().join("\n")).toContain("Entry 7");
		} finally {
			view.dispose();
		}
	});

	it("forwards native line and boundary requests without substituting a full page for half", () => {
		const view = mount({ offset: 0 });
		const request = () => view.surface.layer()[0]!.scroll();
		try {
			view.type("j");
			expect(request()?.by).toBe("line-down");
			const before = request();
			view.press("ctrl+d");
			expect(request()).toEqual(before);
			view.type("G");
			expect(request()?.by).toBe("end");
		} finally {
			view.dispose();
		}
	});
});
