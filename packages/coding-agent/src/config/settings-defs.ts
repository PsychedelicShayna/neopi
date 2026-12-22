/** Schema-independent display definitions for the settings overlay. */
import { APP_NAME } from "@oh-my-pi/pi-utils/dirs";
import { getCatalogOverrides, getLocale, t, type Locale, type TranslationValues } from "@oh-my-pi/pi-utils/i18n";
import type { EntryProvenance } from "@oh-my-pi/pi-tui/theme/provenance";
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
	tasks: ["Modes", "Subagents", "Isolation", "Commands & Skills"],
	providers: ["Services", "Fireworks", "Tiny Model", "Protocol", "Timeouts", "Privacy", "Beta"],
};

/** Submenu choice metadata. */
export type SubmenuOption<V extends string = string> = {
	value: V;
	label: string;
	description?: string;
	/**
	 * Condition function name, as {@link UiBase.condition}: a multi-select offers and shows the option only while it
	 * holds, and keeps a configured value it hides ({@link editedValues}).
	 */
	condition?: string;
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
	/** Whether the named option {@link SubmenuOption.condition} holds; omitted, every option shows. */
	optionCondition?: (name: string) => boolean;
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

/** Compare destination identities, including names reserved by active selections. */
export function scopeCopyName(
	name: string,
	occupied: Iterable<string>,
	identity: (name: string) => string = value => value,
): string {
	const taken = new Set(Array.from(occupied, identity));
	const base = `${name} (copy)`;
	let candidate = base;
	for (let number = 2; taken.has(identity(candidate)); number++) candidate = `${base} ${number}`;
	return candidate;
}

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
	/** Every choice, hidden ones included; the panel lists {@link offeredOptions}. */
	options: OptionList;
	ordered: boolean;
	optionCondition?: (name: string) => boolean;
}

/** The choices `def` offers now: its options whose {@link SubmenuOption.condition} holds. */
export function offeredOptions(def: MultiSelectSettingDef): OptionList {
	const holds = def.optionCondition;
	return holds ? def.options.filter(option => !option.condition || holds(option.condition)) : def.options;
}

/**
 * The value a multi-select edit stores: the offered choices of `edit`, plus the values of `current` that `def` hides,
 * at their old positions, so editing what the panel shows never drops a choice it cannot show.
 */
export function editedValues(def: MultiSelectSettingDef, current: unknown, edit: readonly string[]): string[] {
	const offered = offeredOptions(def);
	const next = edit.filter(value => offered.some(option => option.value === value));
	if (offered.length === def.options.length || !Array.isArray(current)) return next;
	current.forEach((value, index) => {
		if (typeof value !== "string" || next.includes(value)) return;
		if (offered.some(option => option.value === value) || !def.options.some(option => option.value === value)) return;
		next.splice(Math.min(index, next.length), 0, value);
	});
	return next;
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
		return {
			...base,
			type: "multiselect",
			options,
			ordered: ui.ordered === true,
			optionCondition: entry.optionCondition,
		};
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
