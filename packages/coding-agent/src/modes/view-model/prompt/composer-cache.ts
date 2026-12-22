import type { SymbolPreset } from "../theme/symbols";
import type { SymbolCyclers } from "@oh-my-pi/pi-tui/theme/symbols";

/** Theme inputs cached from the last resolved settings load for stable prepaint colors. */
export interface ComposerThemePreferences {
	readonly symbolPreset?: SymbolPreset;
	readonly symbolCyclers?: SymbolCyclers;
	readonly colorBlindMode?: boolean;
	readonly darkTheme?: string;
	readonly lightTheme?: string;
}
