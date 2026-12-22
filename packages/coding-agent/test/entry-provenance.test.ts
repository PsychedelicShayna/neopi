import { expect, test } from "bun:test";
import { CombinedAutocompleteProvider } from "../src/autocomplete/autocomplete";
import { composerShape } from "../src/ui/styles/composer/shapes";
import { SettingsWindow } from "../src/ui/overlays/settings/settings";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import type { SettingsHost } from "../src/config/settings-defs";
import { mountOverlay } from "./helpers/overlay-terminal";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import { Settings } from "../src/config/settings";
import { createSettingsHost } from "../src/config/settings-ui";
import { createPluginSettingsHost } from "../src/extensibility/plugins/settings-host";
import { buildTuiBuiltinSlashCommands } from "../src/slash-commands/builtin-registry";

function settingsView(host: SettingsHost) {
	const term = mountOverlay(
		() =>
			SettingsWindow({
				context: {
					availableThinkingLevels: [],
					availableThemes: [],
					providers: [],
					settings: host,
					plugins: createPluginSettingsHost(process.cwd()),
				},
				callbacks: { onChange() {}, onCancel() {} },
			}),
		{ focusKind: "prefs", columns: 160 },
	);
	const root = term.surface.layer()[0]!;
	const row = (id: string) => {
		const page = host.entries.find(entry => entry.path === id)!.ui!.tab;
		root.handlers.onAction!("page", { type: "action", key: "", act: "page", value: page, mods: [] });
		const prefs = root.props() as TspPrefsProps;
		return prefs.sections.flatMap(section => section.rows).find(item => item.id === id)!;
	};
	return { term, root, row };
}

test("amethyst Nerd Settings and builtin completions retain upstream stars and distinct NeoPi crescents", () => {
	const previousTheme = currentTheme();
	const amethyst = createTheme(builtinThemes().amethyst!, { symbolPreset: "nerd" });
	setCurrentTheme(amethyst);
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
			expect(amethyst.hex(color)).toMatch(/^#[\da-f]{6}$/i);
			for (const other of palette.slice(index + 1)) {
				expect(amethyst.hex(color)).not.toBe(amethyst.hex(other));
			}
		}
		const host = createSettingsHost(Settings.isolated());
		const view = settingsView(host);
		try {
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
				expect(view.row(path).label).toContain(amethyst.fg(color, amethyst.symbols.symbol(glyph)));
			}
		} finally {
			view.term.dispose();
		}

		setLocale("es");
		const provider = new CombinedAutocompleteProvider(
			[...buildTuiBuiltinSlashCommands({ ctx: createInteractiveModeContext() })],
			process.cwd(),
		);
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
			expect(item.label).toBe(`${name} ${amethyst.fg(color, amethyst.symbols.symbol(glyph))}`);
			expect(provider.applyCompletion([`/${name}`], 0, name.length + 1, item, `/${name}`).lines).toEqual([
				`/${name} `,
			]);
		}
		const models = provider.trySyncSlashCompletion("/models")!.items.find(candidate => candidate.value === "models");
		expect(models?.label).toBe("models");
	} finally {
		setLocale(previousLocale);
		setCurrentTheme(previousTheme);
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
	const theme = currentTheme();
	const edited = Settings.isolated({ "composer.shape": "band" });
	const host = createSettingsHost(edited);
	const { term, root, row } = settingsView(host);
	try {
		const { control } = row("composer.shape");
		if (control.k !== "choice") throw new Error("Expected composer shape choices");
		root.handlers.onActivate!("composer.shape", { type: "activate", key: "", item: "composer.shape" });
		const mark = theme.fg("provenanceBronze", theme.symbols.symbol("provenance.star"));
		const box = control.options.find(option => option.value === "box")!;
		expect(box.label).toContain(composerShape("box").label ?? "box");
		expect(box.label).toContain(mark);
		root.handlers.onSelect!("composer.shape=box", { type: "select", key: "", item: "composer.shape=box" });
		term.press("enter");
		expect(host.get("composer.shape")).toBe("box");
	} finally {
		term.dispose();
	}
});
