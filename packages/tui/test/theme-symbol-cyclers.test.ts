import { expect, it } from "bun:test";
import { loadThemeJson } from "@oh-my-pi/pi-tui/theme/loader";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";

it("keeps poimandres heritage glyphs when the cyclers follow the theme", async () => {
	const json = await loadThemeJson("dark-poimandres");
	const theme = createTheme(json, { depth: "truecolor", symbolCyclers: { brand: "theme", effort: "theme" } });
	expect(theme.symbols.symbol("icon.omp")).toBe("π");
	expect(theme.symbols.symbol("icon.model")).toBe("◇");
	expect(theme.symbols.symbol("thinking.high")).toBe("◎");
});

it("lets the cyclers override the theme's brand and effort glyphs", async () => {
	const json = await loadThemeJson("dark-poimandres");
	const theme = createTheme(json, { depth: "truecolor", symbolCyclers: { brand: "md-axis-z", effort: "nerd" } });
	expect(theme.symbols.symbol("icon.omp")).toBe("\u{f0d57}");
	expect(theme.symbols.symbol("thinking.high")).toBe("\u{F0AA3} high");
	expect(theme.symbols.symbol("icon.model")).toBe("◇");
});
