import { expect, it } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { printRows } from "../src/ui/print-rows";
import {
	getCurrentThemeName,
	getTerminalAppearance,
	getThemePreferences,
	initTheme,
	onThemeChange,
	setTerminalAppearance,
} from "../src/ui/theme/service";
import { NoticeLine } from "../src/ui/transcript/messages/notices";
import "../src/ui/styles/messages/notice";

// #6337: a warning already on screen must follow a late terminal appearance report.
it("repaints the same warning with the light palette after a dark startup guess", async () => {
	const previous = getThemePreferences();
	const appearance = getTerminalAppearance();
	initTheme({ dark: "dark-catppuccin", light: "light-catppuccin", appearance: "dark" });
	const { node, dispose } = createRoot(dispose => ({
		node: NoticeLine({ tone: "warning", message: "Failed to load extension" }),
		dispose,
	}));
	const paint = () => printRows(() => node, 80).join("");
	const changes: string[] = [];
	const off = onThemeChange(() => changes.push(getCurrentThemeName()!));
	try {
		expect(getCurrentThemeName()).toBe("dark-catppuccin");
		const dark = currentTheme().fgSgr("warning");
		expect(paint()).toContain(dark);
		await setTerminalAppearance("light");
		expect(changes).toContain("light-catppuccin");
		expect(getCurrentThemeName()).toBe("light-catppuccin");
		const light = currentTheme().fgSgr("warning");
		expect(light).not.toBe(dark);
		const row = paint();
		expect(Bun.stripANSI(row)).toContain("Warning: Failed to load extension");
		expect(row).toContain(light);
		expect(row).not.toContain(dark);
	} finally {
		off();
		dispose();
		initTheme({ dark: "dark", light: "light", ...previous, appearance });
	}
});
