/**
 * Fullscreen interactive git TUI: split-pane diff viewer with minimap, file
 * staging sidebar, and generated or manual commit composer.
 */

import { APP_NAME, getProjectDir } from "@oh-my-pi/pi-utils";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { gitHelp as commandHelp } from "../cli/command-help";
import { runGitTui } from "../cli/git-tui";
import { Settings, settings } from "../config/settings";
import { setMenuSearchVimMode } from "../ui/keys/menu-navigation";

import { cfgColorBlindMode, cfgSymbolPreset, cfgSymbolBrandGlyph, cfgSymbolEffortGlyphs, cfgThemeDark, cfgThemeLight, cfgTuiVimMode } from "../modes/settings";
import { initTheme } from "../ui/theme/service";

export default class Git extends Command {
	static description = commandHelp.description;

	static args = {
		revision: Args.string({
			description: "Pin the view to one commit (any revision, e.g. HEAD~2 or a sha)",
			required: false,
		}),
	};

	static flags = {
		dir: Flags.string({ char: "C", description: "Run in another directory instead of the current one" }),
	};

	static examples = [`${APP_NAME} git`, `${APP_NAME} git HEAD~2`, `${APP_NAME} git -C ~/projects/app`];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Git);
		if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
			console.error(t("cli.commands.git.ttyRequired", { app: APP_NAME }));
			process.exit(1);
		}
		// Load settings first so the user's configured theme/symbol preset apply
		// exactly like interactive mode (bare initTheme falls back to built-ins).
		await Settings.init({ cwd: getProjectDir() });
		setMenuSearchVimMode(cfgTuiVimMode.get(settings));
		initTheme({
			symbolPreset: cfgSymbolPreset.get(settings),
			symbolCyclers: { brand: cfgSymbolBrandGlyph.get(settings), effort: cfgSymbolEffortGlyphs.get(settings) },
			colorBlindMode: cfgColorBlindMode.get(settings),
			dark: cfgThemeDark.get(settings),
			light: cfgThemeLight.get(settings),
		});
		await runGitTui({ cwd: flags.dir, revision: args.revision });
	}
}
