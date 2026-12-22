import { expect, test } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../src/config/keybindings/keybindings";
import { setKeyHintPlatform } from "../../src/ui/keys/format";
import { capLines, tailRows } from "../../src/ui/styles/tools/frame";

test("collapsed output follows the expansion binding, locale and actual wrapped count", () => {
	const previous = getKeybindings();
	const original = currentTheme();
	const locale = getLocale();
	try {
		const theme = loadThemeSync("dark", { symbolPreset: "unicode" });
		setCurrentTheme(theme);
		setKeyHintPlatform("linux");
		setLocale("en");
		setKeybindings(KeybindingsManager.inMemory());
		const preview = () => Bun.stripANSI(tailRows(theme, ["abcdefgh", "tail"], 1, 4)[0]!);
		expect(preview()).toContain("Alt+E: Expand");
		expect(preview()).toContain("2 earlier lines, showing 1 of 3");
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "ctrl+x" }));
		expect(preview()).toContain("Ctrl+X: Expand");
		expect(Bun.stripANSI(capLines(theme, ["one", "two"], 1)[0]!)).toContain("Ctrl+X: Expand");
		setLocale("es");
		expect(preview()).toContain("2 líneas anteriores");
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": [] }));
		expect(preview()).toBe("… (2 líneas anteriores, se muestran 1 de 3)");
		expect(capLines(theme, ["one"], 1)).toEqual(["one"]);
	} finally {
		setKeybindings(previous);
		setKeyHintPlatform(undefined);
		setCurrentTheme(original);
		setLocale(locale);
	}
});
