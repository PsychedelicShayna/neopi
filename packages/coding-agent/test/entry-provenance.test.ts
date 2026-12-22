import { expect, test } from "bun:test";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-tui";
import { getComposerShapeOption } from "@oh-my-pi/pi-tui/overlays/composer-shape-registry";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { createTheme, getBuiltinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { ensureThemeSync, setThemeInstance, theme } from "@oh-my-pi/pi-tui/theme/theme";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { Settings } from "../src/config/settings";
import { createSettingsHost } from "../src/config/settings-ui";
import { createPluginSettingsHost } from "../src/extensibility/plugins/settings-host";
import { buildTuiBuiltinSlashCommands } from "../src/slash-commands/builtin-registry";

test("amethyst Nerd Settings and builtin completions retain upstream stars and distinct NeoPi crescents", () => {
	ensureThemeSync();
	const previousTheme = theme;
	const amethyst = createTheme(getBuiltinThemes().amethyst!, { mode: "truecolor", symbolPresetOverride: "nerd" });
	setThemeInstance(amethyst);
	const previousLocale = getLocale();
	try {
		// Omitted optional tokens must inherit real, distinct hues, not default foreground.
		const palette = [
			"provenanceGold",
			"provenanceSilver",
			"provenanceBronze",
			"success",
			"provenancePurple",
		] as const;
		for (const [index, color] of palette.entries()) {
			expect(amethyst.getColorHex(color)).toMatch(/^#[\da-f]{6}$/i);
			for (const other of palette.slice(index + 1)) {
				expect(amethyst.getColorHex(color)).not.toBe(amethyst.getColorHex(other));
			}
		}
		const host = createSettingsHost(Settings.isolated());
		for (const [path, color, glyph] of [
			["tui.renderEmbeds", "provenanceGold", "provenance.star"],
			["tui.motion", "provenanceSilver", "provenance.star"],
			["computer.backgroundFallback", "provenanceBronze", "provenance.star"],
			["update.channel", "provenanceBronze", "provenance.star"],
			["update.auto", "provenanceSilver", "provenance.star"],
			["symbolBrandGlyph", "success", "provenance.moon"],
			["irc.operator.directMessages", "provenancePurple", "provenance.moon"],
			["settings.defaultScope", "provenancePurple", "provenance.moon"],
			["language", "provenancePurple", "provenance.moon"],
		] as const) {
			const entry = host.entries.find(item => item.path === path)!;
			const label = entry.ui!.label;
			const selector = new SettingsSelectorComponent(
				{
					availableThinkingLevels: [],
					thinkingLevel: undefined,
					availableThemes: [],
					providers: [],
					settings: host,
					plugins: createPluginSettingsHost(process.cwd()),
				},
				{ onChange: () => {}, onCancel: () => {} },
			);
			selector.handleInput("/");
			for (const character of label) selector.handleInput(character);
			selector.handleInput("\r");
			const rows = selector.render(160).filter(line => Bun.stripANSI(line).includes(label));
			expect(rows.join("\n")).toContain(amethyst.fg(color, amethyst.symbol(glyph)));
		}

		setLocale("es");
		const provider = new CombinedAutocompleteProvider([...buildTuiBuiltinSlashCommands()], process.cwd());
		for (const [name, color, glyph] of [
			["commit", "provenanceGold", "provenance.star"],
			["unpin", "provenanceSilver", "provenance.star"],
			["local", "provenanceBronze", "provenance.star"],
			["subagents", "provenanceBronze", "provenance.star"],
			["hub", "provenanceBronze", "provenance.star"],
			["persona", "success", "provenance.moon"],
			["proxy", "provenancePurple", "provenance.moon"],
			["idioma", "provenancePurple", "provenance.moon"],
			["personality", "provenancePurple", "provenance.moon"],
		] as const) {
			const item = provider.trySyncSlashCompletion(`/${name}`)!.items.find(candidate => candidate.value === name)!;
			expect(item.label).toBe(`${name} ${amethyst.fg(color, amethyst.symbol(glyph))}`);
			expect(provider.applyCompletion([`/${name}`], 0, name.length + 1, item, `/${name}`).lines).toEqual([
				`/${name} `,
			]);
		}
		const models = provider.trySyncSlashCompletion("/models")!.items.find(candidate => candidate.value === "models");
		expect(models?.label).toBe("models");
	} finally {
		setLocale(previousLocale);
		setThemeInstance(previousTheme);
	}
});

test("Session Update Channel help names what releases a rollback hold", () => {
	const host = createSettingsHost(Settings.isolated(), "session");
	const updateChannel = host.entries.find(entry => entry.path === "update.channel")!;
	expect(updateChannel.ui!.description).toContain(
		"A new saved Global channel or a successful npi update stable or npi update nightly releases a rollback hold.",
	);
});

test("Composer Shape chooser renders bronze names without changing the submitted shape", () => {
	ensureThemeSync();
	const edited = Settings.isolated({ "composer.shape": "band" });
	const host = createSettingsHost(edited);
	const label = host.entries.find(entry => entry.path === "composer.shape")!.ui!.label;
	const selector = new SettingsSelectorComponent(
		{
			availableThinkingLevels: [],
			thinkingLevel: undefined,
			availableThemes: [],
			providers: [],
			settings: host,
			plugins: createPluginSettingsHost(process.cwd()),
		},
		{ onChange: () => {}, onCancel: () => {} },
	);
	selector.handleInput("/");
	for (const character of label) selector.handleInput(character);
	selector.handleInput("\r");
	selector.handleInput("\r");
	const mark = theme.fg("provenanceBronze", theme.symbol("provenance.star"));
	const boxLabel = getComposerShapeOption("box")!.label;
	expect(selector.render(150).some(line => line.includes(boxLabel) && line.includes(mark))).toBe(true);
	selector.handleInput("\x1b[B");
	selector.handleInput("\r");
	expect(host.get("composer.shape")).toBe("box");
});
