/** Schema-independent display definitions for the settings overlay. */
import { APP_NAME } from "@oh-my-pi/pi-utils/dirs";
import { getCatalogOverrides, getLocale, t, type Locale, type TranslationValues } from "@oh-my-pi/pi-utils/i18n";
import type { SymbolKey } from "../theme/symbols";
import type { EntryProvenance } from "../theme/provenance";

export type SettingTab =
	| "appearance"
	| "model"
	| "interaction"
	| "context"
	| "memory"
	| "chronicler"
	| "files"
	| "shell"
	| "tools"
	| "tasks"
	| "providers";

/** Tab display metadata - icon is resolved via theme.symbol() */
export type TabMetadata = { label: string; icon: Extract<SymbolKey, `tab.${string}`> };

/** Ordered list of tabs for UI rendering */
export const SETTING_TABS: SettingTab[] = [
	"appearance",
	"model",
	"interaction",
	"context",
	"memory",
	"chronicler",
	"files",
	"shell",
	"tools",
	"tasks",
	"providers",
];

/** Tab display metadata - icon is a symbol key from theme.ts (tab.*) */
export const TAB_METADATA: Record<SettingTab, TabMetadata> = {
	appearance: { label: "Appearance", icon: "tab.appearance" },
	model: { label: "Model", icon: "tab.model" },
	interaction: { label: "Interaction", icon: "tab.interaction" },
	context: { label: "Context", icon: "tab.context" },
	memory: { label: "Memory", icon: "tab.memory" },
	chronicler: { label: "Chronicler", icon: "tab.chronicler" },
	files: { label: "Files", icon: "tab.files" },
	shell: { label: "Shell", icon: "tab.shell" },
	tools: { label: "Tools", icon: "tab.tools" },
	tasks: { label: "Tasks", icon: "tab.tasks" },
	providers: { label: "Providers", icon: "tab.providers" },
};

/** One-sentence lead per tab, under the page title of the native settings page. */
export const TAB_LEADS: Record<SettingTab, string> = {
	appearance: "Theme, composer, status line and how the transcript renders.",
	model: "Thinking, sampling, the system prompt, retries and the helper models.",
	interaction: "Input, approvals, notifications, speech and what happens at startup.",
	context: "What the model sees, and when and how the conversation compacts.",
	memory: "What omp remembers across sessions and where it keeps it.",
	chronicler: "Capture session history, build the Chronicle index, and recall past events.",
	files: "How files are read, summarized and edited, and the language servers.",
	shell: "The bash tool and the eval runtimes.",
	tools: t("en", "settings.tab.tools.lead"),
	tasks: "Modes, subagents, isolation and custom commands.",
	providers: "Services, provider protocols, timeouts and privacy.",
};

/**
 * Ordered section groups per tab. Settings declare their section via `ui.group`;
 * the settings UI renders groups in this order with a heading row between them.
 * Ungrouped settings render first, before any section heading.
 */
export const TAB_GROUPS: Record<SettingTab, readonly string[]> = {
	appearance: ["Theme", "Composer", "Status Line", "Display", "Side Panel", "Images"],
	model: [
		"Thinking",
		"Sampling",
		"Prompt",
		"Retry & Fallback",
		"Advisor",
		"Prewalk",
		"Vision",
		"Mixture of Agents",
		"Model Catalog",
	],
	interaction: [
		"Input",
		"Language",
		"Approvals",
		"Notifications",
		"Speech",
		"Collab",
		"Stream",
		"Magic Keywords",
		"Startup & Updates",
		"Power",
		"Agent",
		"Git",
		"Skills",
		"Chaining",
		"Control",
		"Agent monitor",
		"Settings",
	],
	context: ["General", "Compaction", "Rules (TTSR)", "Experimental"],
	memory: ["General", "Auto-Learn", "Mnemopi", "Hindsight", "Sharpshooter"],
	chronicler: ["Chronicler"],
	files: ["Editing", "Reading", "Read Summaries", "LSP"],
	shell: ["Bash", "Eval & Runtimes"],
	tools: [
		"Available Tools",
		"Todos",
		"Grep & Browser",
		"Find",
		"Computer",
		"Disassembler",
		"IDA Pro",
		"Ghidra",
		"Binary Ninja",
		"GitHub",
		"Output Limits",
		"Execution",
		"Discovery & MCP",
		"Extensions",
		"Developer",
	],
	tasks: ["Modes", "Subagents", "Agent Definitions", "Messaging", "Isolation", "Commands & Skills"],
	providers: ["Services", "Fireworks", "Tiny Model", "Protocol", "Timeouts", "Privacy"],
};

/** Submenu choice metadata. */
export type SubmenuOption<V extends string = string> = {
	value: V;
	label: string;
	description?: string;
	/** Display-only origin; never part of the label or accepted value. */
	provenance?: EntryProvenance;
};

export interface UiBase {
	tab: SettingTab;
	/** Section within the tab; must be listed in TAB_GROUPS[tab]. Ungrouped settings render at the top. */
	group?: string;
	label: string;
	provenance?: EntryProvenance;
	description: string;
	/**
	 * Risk note. Marks the settings row with a warning glyph and renders above
	 * the description in warning styling. For settings that can get the user
	 * rate-limited, flagged, or banned — not for merely advanced options.
	 */
	warning?: string;
	/** Condition function name - setting only shown when true */
	condition?: string;
}

/** Wide ui shape exposed to consumers that walk the schema generically. */
export type AnyUiMetadata = UiBase & {
	options?: ReadonlyArray<SubmenuOption> | "runtime";
	secret?: boolean;
	ordered?: boolean;
	editor?: "json";
	customInput?: true;
};

/** Structural schema entries supplied by the application host. */
export interface SettingsDisplayEntry {
	path: string;
	type: string;
	defaultValue: unknown;
	ui?: AnyUiMetadata;
	/** Runtime values for placeholders in a catalog description. */
	descriptionValues?: TranslationValues;
	/** A host-specific note following the setting description, including any leading space. */
	descriptionSuffix?: () => string;
	enumValues?: readonly string[];
	credential?: boolean;
	condition?: () => boolean;
}

/** Read-only session facts; `setting` points to the sole editable owner. */
export interface SettingsToolEntry {
	name: string;
	available: boolean;
	status: string;
	description: string;
	setting: string;
}

/** Settings file layers the panel can edit, broadest first. A future scope is inserted here. */
export const SETTINGS_FILE_SCOPES = ["global", "project", "session"] as const;
/** A settings file layer the panel can edit. */
export type SettingsFileScope = (typeof SETTINGS_FILE_SCOPES)[number];

/** What a row shows at the selected scope, resolved over setting files only. */
export interface SettingsResolution {
	/**
	 * The value that applies at the selected scope from the selected file and every broader one
	 * (session ← project ← global), merged the way settings layers merge; the schema default when
	 * none sets it. Never an environment variable, CLI overlay or runtime override.
	 */
	value: unknown;
	/** The narrowest file at or above the selected scope that sets the key; undefined when none does. */
	source?: SettingsFileScope;
}

/** Redacted, display-ready value. Long values can also carry a compact summary for the header. */
export interface SettingsValueDetail {
	value: string;
	summary?: string;
}

export interface SettingsValueDetails extends Record<SettingsFileScope, SettingsValueDetail> {
	effective: SettingsValueDetail;
	winner: string;
	shadowed: boolean;
}

export interface SettingsHost {
	entries: readonly SettingsDisplayEntry[];
	readonly scope?: SettingsFileScope;
	selectScope?(scope: SettingsFileScope): void;
	details?(path: string): SettingsValueDetails;
	/** Adopted durable layers changed, including values hidden by a higher scope. */
	onReload?(listener: () => void): () => void;
	/** The resolved value at the selected scope: `resolve(path).value` for scoped hosts. */
	get(path: string): unknown;
	/** Value and source at the selected scope. Hosts without scopes omit it. */
	resolve?(path: string): SettingsResolution;
	/** The value stored in the selected scope's own file; undefined when absent. Seed partial writes from this. */
	own?(path: string): unknown;
	set(path: string, value: unknown): void;
	/** Removes the key from the selected scope's file so the setting inherits again. */
	unset(path: string): void;
	normalizeProviderLimits(value: unknown): Record<string, number>;
	validateProviderLimits(value: unknown): Record<string, number>;
}

/** Primitive value displayed by a settings control. */
export type SettingsDisplayValue = boolean | string;

interface BaseSettingDef {
	path: string;
	defaultValue: unknown;
	schemaType: string;
	label: string;
	provenance?: EntryProvenance;
	description: string;
	/** Risk note shown in warning styling; set for settings that can get the user flagged or banned. */
	warning?: string;
	tab: SettingTab;
	/** Section within the tab; items are ordered by TAB_GROUPS[tab] and rendered under a heading row. */
	group?: string;
	/**
	 * Optional visibility predicate. When supplied and returning false, the
	 * setting is hidden from the UI. Applies to every variant — booleans,
	 * enums, submenus, and text inputs.
	 */
	condition?: () => boolean;
}

export interface BooleanSettingDef extends BaseSettingDef {
	type: "boolean";
}

export interface EnumSettingDef extends BaseSettingDef {
	type: "enum";
	values: readonly string[];
}

type OptionList = ReadonlyArray<SubmenuOption>;

export interface SubmenuSettingDef extends BaseSettingDef {
	type: "submenu";
	options: OptionList;
	customInput?: true;
	onPreview?: (value: string) => void;
	onPreviewCancel?: (originalValue: string) => void;
}

export interface TextInputSettingDef extends BaseSettingDef {
	type: "text";
	secret: boolean;
}

export interface ProviderLimitsSettingDef extends BaseSettingDef {
	type: "providerLimits";
}

/** Array-of-enum setting edited as a toggle list; `ordered` lists render positions and support reordering. */
export interface MultiSelectSettingDef extends BaseSettingDef {
	type: "multiselect";
	options: OptionList;
	ordered: boolean;
}

export type SettingDef =
	| BooleanSettingDef
	| EnumSettingDef
	| SubmenuSettingDef
	| TextInputSettingDef
	| ProviderLimitsSettingDef
	| MultiSelectSettingDef;

const OPTION_DESCRIPTION_VALUES = { app_name: APP_NAME };

/** Localize only the displayed label and prose; the option value is a configuration literal. */
export function localizeSettingOption(path: string, option: SubmenuOption): SubmenuOption {
	if (getLocale() === "en") return option;
	const catalog = getCatalogOverrides();
	const key = `settings.option.${path}.${option.value.replaceAll(".", "_")}`;
	const label =
		catalog[`${key}.label`] ??
		(option.label === option.value ? catalog[`settings.value.${option.value}`] : undefined) ??
		option.label;
	const descriptionKey = `${key}.description`;
	const description = catalog[descriptionKey] ? t(descriptionKey, OPTION_DESCRIPTION_VALUES) : option.description;
	return label === option.label && description === option.description ? option : { ...option, label, description };
}

function entryToSettingDef(entry: SettingsDisplayEntry): SettingDef | null {
	const { path, ui } = entry;
	if (!ui) return null;

	const schemaType = entry.type;
	const condition = entry.condition;
	const catalog = getLocale() === "en" ? undefined : getCatalogOverrides();
	const descriptionKey = `settings.setting.${path}.description`;
	const description = catalog?.[descriptionKey] ? t(descriptionKey, entry.descriptionValues) : ui.description;
	const base = {
		path,
		defaultValue: entry.defaultValue,
		schemaType,
		label: catalog?.[`settings.setting.${path}.label`] ?? ui.label,
		provenance: ui.provenance,
		description: description + (entry.descriptionSuffix?.() ?? ""),
		warning: catalog?.[`settings.setting.${path}.warning`] ?? ui.warning,
		tab: ui.tab,
		group: ui.group,
		condition,
	};

	if (schemaType === "boolean") {
		return { ...base, type: "boolean" };
	}

	const options =
		ui.options === "runtime" || getLocale() === "en"
			? ui.options
			: ui.options?.map(option => localizeSettingOption(path, option));

	if (schemaType === "enum") {
		if (options === undefined) {
			return { ...base, type: "enum", values: entry.enumValues ?? [] };
		}
		// "runtime" is not a valid sentinel for enums — schema types prevent this,
		// but treat defensively as an empty submenu.
		return { ...base, type: "submenu", options: options === "runtime" ? [] : options };
	}

	if (schemaType === "number") {
		// Numbers without options are intentionally hidden from the UI.
		if (!options || options === "runtime") return null;
		return { ...base, type: "submenu", options, customInput: ui.customInput };
	}

	if (schemaType === "string") {
		if (options === "runtime") {
			// Empty list now; the selector layer (theme handling, etc.) injects choices.
			return { ...base, type: "submenu", options: [] };
		}
		if (options) {
			return { ...base, type: "submenu", options };
		}
		// One classification drives both surfaces: a setting marked `credential`
		// masks here too, so the panel cannot display one that only the CLI knows
		// to redact.
		return { ...base, type: "text", secret: entry.credential === true };
	}

	if (schemaType === "array") {
		if (ui.editor === "json") return { ...base, type: "text", secret: entry.credential === true };
		if (!options) return null;
		if (options === "runtime") return null;
		return { ...base, type: "multiselect", options, ordered: ui.ordered === true };
	}

	if (schemaType === "record") {
		return path === "providers.maxInFlightRequests"
			? { ...base, type: "providerLimits" }
			: { ...base, type: "text", secret: false };
	}

	return null;
}

const definitions = new WeakMap<readonly SettingsDisplayEntry[], Map<Locale, SettingDef[]>>();

/** Get all setting definitions with UI, retaining live host visibility predicates. */
export function getAllSettingDefs(entries: readonly SettingsDisplayEntry[]): SettingDef[] {
	const locale = getLocale();
	let localized = definitions.get(entries);
	if (!localized) {
		localized = new Map();
		definitions.set(entries, localized);
	}
	let defs = localized.get(locale);
	if (!defs) {
		defs = [];
		for (const entry of entries) {
			const def = entryToSettingDef(entry);
			if (def) defs.push(def);
		}
		localized.set(locale, defs);
	}
	return defs;
}

/** Get settings ordered by their tab's section layout. */
export function getSettingsForTab(entries: readonly SettingsDisplayEntry[], tab: SettingTab): SettingDef[] {
	const defs = getAllSettingDefs(entries).filter(def => def.tab === tab);
	const order = TAB_GROUPS[tab];
	const rank = (def: SettingDef): number => {
		if (!def.group) return -1;
		const index = order.indexOf(def.group);
		return index >= 0 ? index : order.length;
	};
	return defs.sort((a, b) => rank(a) - rank(b));
}

/** Find the display definition for a host setting path. */
export function getSettingDef(entries: readonly SettingsDisplayEntry[], path: string): SettingDef | undefined {
	return getAllSettingDefs(entries).find(def => def.path === path);
}

/**
 * The numeric value a number-like choice option stands for: its number, or
 * -1 for `default` (the stored sentinel, see the selector's value mapping);
 * `undefined` when the option is not numeric.
 */
export function numericOption(value: string): number | undefined {
	if (value === "default") return -1;
	const n = Number(value);
	return value.trim() !== "" && Number.isFinite(n) ? n : undefined;
}

/**
 * Number hint: a numeric setting whose choices are all numbers (or the
 * `default` sentinel) edits as a stepper through those values on a native
 * settings page. Returns the steps (number → label), else `undefined`.
 */
export function numberSteps(def: SettingDef): Record<string, string> | undefined {
	if (def.schemaType !== "number" || def.type !== "submenu" || def.customInput || def.options.length < 2)
		return undefined;
	const labels: Record<string, string> = {};
	for (const option of def.options) {
		const n = numericOption(option.value);
		if (n === undefined) return undefined;
		labels[String(n)] = option.label;
	}
	return labels;
}

/** Format a setting's declared default for display. */
export function getDisplayDefault(entries: readonly SettingsDisplayEntry[], path: string): string {
	const value = entries.find(entry => entry.path === path)?.defaultValue;
	if (value === undefined) return "";
	if (typeof value === "boolean") return value ? "true" : "false";
	return String(value);
}
