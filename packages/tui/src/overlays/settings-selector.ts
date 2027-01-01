import { provenanceGlyph, provenanceSuffix, uiProvenance, uiProvenanceSuffix } from "../theme/provenance";
import { slugify } from "@oh-my-pi/pi-utils";
import { getLocale, t, type Locale } from "@oh-my-pi/pi-utils/i18n";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Effort } from "@oh-my-pi/pi-ai";
import {
	type Component,
	Container,
	FuzzyCorpus,
	getSettingItemFilterText,
	getKeybindings,
	type ImageBudget,
	Input,
	matchesKey,
	routeSelectListMouse,
	routeSgrMouseInput,
	type SelectItem,
	SelectList,
	type SettingItem,
	SettingsList,
	type SgrMouseEvent,
	type Tab,
	TabBar,
	truncateToWidth,
	visibleWidth,
} from "../index";
import { MenuHelp, menuHintLines } from "../components/menu-hints";
import { adjacentScope, scopeLabel, ScopeSection } from "../components/scope-section";
import { ScrollView } from "../components/scroll-view";
import type { ShapeTarget } from "@oh-my-pi/snapcompact";
import type {
	ContextLineMode,
	StatusLinePreset,
	StatusLineSegmentId,
	StatusLineSeparatorStyle,
} from "../status-line/schema";
import {
	localizeSettingOption,
	numberSteps,
	numericOption,
	SETTINGS_FILE_SCOPES,
	SETTING_TABS,
	type SubmenuOption,
	TAB_METADATA,
	type SettingTab,
	type SettingsFileScope,
	type SettingsHost,
	type SettingsValueDetails,
	type SettingsDisplayEntry,
	type SettingsToolEntry,
} from "./settings-defs";
import type { TspPrefsControl, TspPrefsProps } from "@oh-my-pi/pi-wire";
import { prefsSectionId, type SettingsListNavigationState } from "../components/settings-list";
import { getCurrentThemeName, getSelectListTheme, getSettingsListTheme, theme } from "../theme/theme";
import { AUTO_THINKING, type ConfiguredThinkingLevel } from "../thinking";
import { getTabBarTheme } from "../chrome/shared";
import { type ComposerPreviewStatusSource, ComposerShapePreview } from "./composer-shape-preview";
import { getComposerShapeOptions } from "./composer-shape-registry";
import { bottomBorder, divider, row, topBorder } from "../chrome/overlay-box";
import { sanitizeDisplayLineField, sanitizeDisplaySingleLine } from "./extensions/display-text";
import { PluginSettingsComponent, type PluginSettingsHost } from "./plugin-settings";
import { getSettingDef, getSettingsForTab, type SettingDef } from "./settings-defs";
import { SnapcompactShapePreview } from "./snapcompact-shape-preview";
import { themePickerOptions } from "./theme-selector";
import type { SelectPickerOptions } from "../native/picker";
import { getPreset } from "../status-line/presets";
import { FormField, SelectFormField, TextFormField } from "../components/form";
import { formTheme } from "../chrome/form-theme";
import { formatKeyHint } from "../app-keybindings";
import { editorKey } from "../chrome/keybinding-hints";
import type { DescribeContext, NativeChild, NativeNode, NativeUiEvent } from "../native/node";
import { col, keyed, node, span, text } from "../native/describe";
import { actionHint, hintsRow, type NativeHint, overlayCard } from "../native/overlay";
import { plainLine, styledSpans } from "../native/spans";
import { sameItems } from "../native/memo";
import {
	MenuKeyReader,
	MenuSearchField,
	isMenuHistoryLeaver,
	isMenuHistoryParticipant,
} from "../components/menu-navigation";
import { compileMenuRegex } from "../menu-search";
import type { KeyName } from "../key-hint-format";
import { describeSettingsHelp, settingsHelpRows, settingsValuesRows, settingsValuesText } from "./settings-inspector";

/** The native page id of the plugins tab. */
const PLUGINS_PAGE = "plugins";
/** Role of the status-line preview child: the page places it after the status-line section. */
const PREFS_STATUS_ROLE = "omp.prefs.preview.status";
/** Role of a sub-editor child without a native control: the page shows it in a card over itself. */
const PREFS_EDITOR_ROLE = "omp.prefs.editor";
const PREFS_CHROME = "settings-chrome";
const DETAILS_KEY = "f2";
/** Most choices a native popup menu lists; larger submenus open as a picker over the page. */
const PREFS_MENU_MAX = 12;
/** Text settings whose values are paths, ids or commands (drawn in mono). */
const MONO_TEXT_SETTING = /(path|dir|url|endpoint|host|command|model|id)$/i;
/** Submenus whose choices preview live while highlighted (the branches of `#createSubmenu`). */
const PREVIEWED_SETTINGS = new Set([
	"theme.dark",
	"theme.light",
	"statusLine.preset",
	"statusLine.separator",
	"statusLine.contextLine",
	"snapcompact.shape",
	"composer.shape",
]);
/** The byte a cancel key sends: native menu closes go through the same cancel handling as the key. */
const ESCAPE = "\x1b";

const TOOL_ROW_PREFIX = "__tool:";
const TOOL_GROUPS = ["In This Session", "Other Tools"] as const;

function settingItemTab(item: SettingItem, entries: readonly SettingsDisplayEntry[]): SettingTab | undefined {
	return item.id.startsWith(TOOL_ROW_PREFIX) ? "tools" : getSettingDef(entries, item.id)?.tab;
}

/** Footer hint set of the settings overlay, by what currently owns the keys. */
type SettingsHintMode = "search" | "search-results" | "plugins" | "sections" | "rows" | "rows-sections";

/** The settings tab strip; muted tabs (no search matches) keep their place, dimmed. */
function settingsTabsNode(tabs: readonly Tab[], active: string | undefined): NativeNode {
	return node(
		"tabs",
		{
			items: tabs.map(tab => ({ id: tab.id, label: tab.muted ? [span(tab.label, "muted")] : tab.label })),
			active,
		},
		undefined,
		"tabs",
	);
}

/** Footer hints for `mode`, mirroring the ANSI footer line. */
function settingsHintsNode(
	mode: SettingsHintMode,
	canUnset: boolean,
	canScope: boolean,
	canInspect: boolean,
	toolLink: boolean,
	extra: readonly (NativeHint | undefined)[],
): NativeNode {
	const confirmKeys: readonly KeyName[] = actionHint("tui.select.confirm", "")?.keys ?? [];
	const openToolSettings = toolLink ? actionHint("tui.select.confirm", t("settings.tools.open_settings")) : undefined;
	const close = actionHint("tui.select.cancel", t("settings.selector.close"));
	const switchTabs: NativeHint = { keys: ["left", "right"], label: t("settings.selector.switch_tabs") };
	const unset: NativeHint | undefined = canUnset
		? { keys: ["backspace"], label: t("settings.selector.unset") }
		: undefined;
	let hints: (NativeHint | undefined)[];
	switch (mode) {
		case "search":
		case "search-results":
			hints = [
				openToolSettings ?? actionHint("tui.select.confirm", t("settings.selector.change")),
				mode === "search-results" ? unset : undefined,
				{ keys: ["tab"], label: t("settings.selector.jump_tabs") },
				actionHint("tui.select.cancel", t("settings.selector.exit_search")),
			];
			break;
		case "plugins":
			hints = [{ keys: ["tab"], label: t("settings.selector.switch_tabs") }, close];
			break;
		case "sections":
			hints = [
				actionHint(["tui.select.up", "tui.select.down"], t("settings.selector.jump_sections")),
				{ keys: ["tab", ...confirmKeys], label: t("settings.selector.to_settings") },
				switchTabs,
				close,
			];
			break;
		case "rows":
		case "rows-sections":
			hints = [
				openToolSettings ?? { keys: [...confirmKeys, "space"], label: t("settings.selector.change") },
				unset,
				...(mode === "rows-sections"
					? [{ keys: ["tab"], label: t("settings.selector.jump_sections") } satisfies NativeHint, switchTabs]
					: [{ keys: ["tab"], label: t("settings.selector.switch_tabs") } satisfies NativeHint]),
				{ keys: ["/"], label: t("settings.selector.search") },
				close,
			];
			break;
	}
	if (canScope) hints.unshift({ keys: ["ctrl+s", "ctrl+shift+s"], label: t("tui.scope.label") });
	if (canInspect)
		hints.push({
			keys: [DETAILS_KEY],
			label: t("settings.inspector.details"),
			provenance: uiProvenance("features", "settings-inspector"),
		});
	return hintsRow([...hints, ...extra]);
}

interface SettingsNativeMemo {
	locale?: Locale;
	prefs?: { signature: string; children: readonly NativeChild[]; node: NativeNode };
	prefsPreview?: { source: string; node: NativeNode };
	tabs?: { tabs: readonly Tab[]; active: string | undefined; node: NativeNode };
	search?: { input: Input; count: number; locale: Locale; node: NativeNode };
	preview?: { source: string; node: NativeNode };
	chrome?: { signature: string; children: readonly NativeNode[]; prefs: NativeNode };
	help?: { item: SettingItem; node: NativeNode };
	hints?: { signature: string; node: NativeNode };
	root?: { children: readonly NativeChild[]; node: NativeNode };
}

/**
 * Free-text string setting field backed by the shared text form field.
 * Current values prefill, including secrets retained behind Input masking;
 * submitting an empty string clears the setting and validation errors stay inline.
 */
function createSettingsTextField(
	label: string,
	description: string,
	currentValue: string,
	secret: boolean,
	onSubmit: (value: string) => void | Promise<void>,
	onCancel: () => void,
	requestRender?: () => void,
): TextFormField {
	return new TextFormField({
		theme: formTheme,
		label,
		description: description || undefined,
		secret,
		initialValue: currentValue || undefined,
		empty: "submit",
		hint: t("settings.selector.text_hint", {
			submit_key: editorKey("tui.input.submit"),
			cancel_key: editorKey("tui.select.cancel"),
		}),
		onSubmit,
		onCancel,
		requestRender,
	});
}

const CUSTOM_NUMBER_OPTION = "__custom_number__";

/** A numeric preset picker with an explicit free-entry choice. */
class NumericSettingsField extends Container {
	#field: SelectFormField | TextFormField;

	constructor(
		def: SettingDef & { type: "submenu" },
		options: readonly SubmenuOption[],
		currentValue: string,
		onSubmit: (value: string) => void,
		onCancel: () => void,
		requestRender?: () => void,
	) {
		super();
		this.#field = createSettingsSelectField(
			def.label,
			def.description,
			options,
			options.some(option => option.value === currentValue) ? currentValue : CUSTOM_NUMBER_OPTION,
			value => {
				if (value !== CUSTOM_NUMBER_OPTION) {
					onSubmit(value);
					return;
				}
				this.#field = createSettingsTextField(
					def.label,
					t("settings.selector.token_count_help"),
					Number(currentValue) > 0 ? currentValue : "",
					false,
					input => {
						if (input.trim() && !Number.isFinite(Number(input)))
							throw new Error(t("settings.selector.finite_number_error"));
						onSubmit(input.trim());
					},
					onCancel,
					requestRender,
				);
				this.clear();
				this.addChild(this.#field);
				requestRender?.();
			},
			onCancel,
			undefined,
			undefined,
			undefined,
			requestRender,
		);
		this.addChild(this.#field);
	}

	select(value: string): void {
		if (this.#field instanceof SelectFormField)
			this.#field.selectList.handleNativeEvent({ type: "activate", key: "", item: value });
	}

	handleInput(data: string): void {
		this.#field.handleInput(data);
	}

	routeMouse(event: SgrMouseEvent, line: number, col: number): void {
		if (this.#field instanceof SelectFormField) this.#field.routeMouse(event, line, col);
	}
}

function subtreeFormField(component: Component | undefined): FormField | undefined {
	while (component instanceof Container && component.children.length === 1) component = component.children[0];
	return component instanceof FormField ? component : undefined;
}

/** An enum setting's values as choices, each labelled by its value. */
function enumOptions(def: SettingDef & { type: "enum" }): SelectItem[] {
	return def.values.map(value => localizeSettingOption(def.path, { value, label: value }));
}
/**
 * Single-choice setting field backed by the shared select form field.
 * Preserves the current selection, live async previews, footer previews,
 * and select/cancel dispatch of the bespoke submenu it replaces.
 */
function createSettingsSelectField(
	title: string,
	description: string,
	options: ReadonlyArray<SelectItem>,
	currentValue: string,
	onSelect: (value: string) => void,
	onCancel: () => void,
	onSelectionChange?: (value: string) => void | Promise<void>,
	getPreview?: () => string,
	footer?: Component,
	requestRender?: () => void,
	picker?: SelectPickerOptions,
	onLeaveMenu?: () => void,
): SelectFormField {
	const field = new SelectFormField({
		theme: formTheme,
		label: title,
		description: description || undefined,
		items: options,
		currentValue,
		maxVisible: 10,
		selectTheme: getSelectListTheme(),
		getPreview,
		onSelectionChange,
		onSubmit: onSelect,
		onCancel,
		onLeaveMenu,
		hint: t("settings.selector.select_hint", {
			confirm_key: editorKey("tui.select.confirm"),
			cancel_key: editorKey("tui.select.cancel"),
		}),
		footer,
		requestRender,
		picker,
	});
	const keys = new MenuKeyReader();
	const handleInput = field.handleInput.bind(field);
	field.handleInput = data => {
		if (field.filterFocused) {
			keys.reset();
			handleInput(data);
			return;
		}
		if (matchesKey(data, "escape")) {
			keys.reset();
			onCancel();
			return;
		}
		const action = keys.read(data);
		if (action === "pending") return;
		if (action?.kind === "horizontal") {
			if (action.delta < 0) onCancel();
			return;
		}
		if (action) field.selectList.handleNavigation(action);
		else handleInput(data);
	};
	return field;
}

/**
 * Submenu for array-of-enum settings: every option is a toggle row. Enter or
 * Space flips membership; ordered lists render 1-based positions and reorder
 * the highlighted member with ←/→. Changes apply live; Esc goes back.
 */
class MultiSelectSubmenu extends Container {
	#selectList!: SelectList;
	#field!: FormField;
	#value: string[];
	#cursor = 0;
	readonly #keys = new MenuKeyReader();
	#pressedItemId: string | undefined;
	#dropItemId: string | undefined;
	readonly #title: string;
	readonly #description: string;
	readonly #options: ReadonlyArray<SelectItem>;
	readonly #ordered: boolean;
	readonly #onApply: (value: string[]) => void;
	readonly #onClose: () => void;

	constructor(
		title: string,
		description: string,
		options: ReadonlyArray<SelectItem>,
		initial: readonly string[],
		ordered: boolean,
		onApply: (value: string[]) => void,
		onClose: () => void,
	) {
		super();
		this.#title = title;
		this.#description = description;
		this.#options = options;
		this.#ordered = ordered;
		this.#onApply = onApply;
		this.#onClose = onClose;
		// Drop stale ids (renamed/removed providers) so positions stay contiguous.
		this.#value = initial.filter(id => options.some(option => option.value === id));
		this.#rebuild();
	}

	#rebuild(): void {
		const navigation = this.#selectList?.navigationState();
		this.clear();

		const items = this.#options.map((option): SelectItem => {
			const position = this.#value.indexOf(option.value);
			const mark =
				position === -1
					? theme.fg("dim", this.#ordered ? " · " : " ○ ")
					: this.#ordered
						? theme.fg("accent", `${String(position + 1).padStart(2)}.`)
						: theme.fg("accent", " ● ");
			return { value: option.value, label: `${mark} ${option.label}`, description: option.description };
		});
		this.#selectList = new SelectList(items, Math.min(items.length, 12), getSelectListTheme(), { search: "always" });
		this.#selectList.setSelectedIndex(this.#cursor);
		if (navigation)
			this.#selectList.restoreNavigation({
				...navigation,
				selectedValue: this.#options[this.#cursor]?.value,
			});
		this.#selectList.onSelect = item => this.#toggle(item.value);
		this.#selectList.onSelectionChange = item => {
			this.#cursor = this.#options.findIndex(option => option.value === item.value);
		};
		this.#selectList.onCancel = this.#onClose;
		const back = t("settings.selector.multiselect.back", { cancel_key: editorKey("tui.select.cancel") });
		const hint = this.#ordered
			? t("settings.selector.multiselect.ordered_hint", { back })
			: t("settings.selector.multiselect.hint", {
					confirm_key: editorKey("tui.select.confirm"),
					space_key: formatKeyHint("space"),
					back,
				});
		this.#field = new FormField(this.#selectList, {
			theme: formTheme,
			label: this.#title,
			description: this.#description || undefined,
			hint,
		});
		this.addChild(this.#field);
	}

	/** The highlighted option (a native settings page rings it). */
	get prefsOption(): string | undefined {
		return this.#selectList.getSelectedItem()?.value;
	}

	/** Applies a whole new selection (a native page's chip toggle or drag), as a key toggle or move does. */
	setValues(next: readonly string[]): void {
		this.#apply(next.filter(id => this.#options.some(option => option.value === id)));
	}

	#apply(next: string[]): void {
		this.#value = next;
		this.#onApply([...next]);
		this.#rebuild();
	}

	#toggle(id: string): void {
		const next = this.#value.includes(id) ? this.#value.filter(v => v !== id) : [...this.#value, id];
		this.#apply(next);
	}

	#move(id: string, delta: -1 | 1): void {
		const from = this.#value.indexOf(id);
		if (from === -1) return;
		const to = from + delta;
		if (to < 0 || to >= this.#value.length) return;
		const next = [...this.#value];
		next[from] = next[to]!;
		next[to] = id;
		this.#apply(next);
	}

	/** Move a selected item before another selected item, retaining every other preference. */
	#moveBefore(id: string, beforeId: string): void {
		if (id === beforeId) return;
		const next = this.#value.filter(value => value !== id);
		const target = next.indexOf(beforeId);
		if (target === -1) return;
		next.splice(target, 0, id);
		this.#apply(next);
	}

	/** Splice the option into the 1-based `position` of the selection (adding it if unselected). */
	#placeAt(id: string, position: number): void {
		const next = this.#value.filter(v => v !== id);
		next.splice(Math.min(position - 1, next.length), 0, id);
		this.#apply(next);
	}

	routeMouse(event: SgrMouseEvent, line: number, _col: number): void {
		this.#keys.reset();
		const controlLine = this.#field.controlLineAt(line);
		if (controlLine === undefined) return;
		const itemIndex = this.#selectList.hitTest(controlLine);
		if (event.wheel !== null) {
			routeSelectListMouse(this.#selectList, event, controlLine);
			return;
		}
		if (event.motion) {
			this.#selectList.setHoverIndex(itemIndex ?? null);
			const target = itemIndex === undefined ? undefined : this.#selectList.pickerView().items[itemIndex]?.value;
			if (
				this.#ordered &&
				this.#pressedItemId !== undefined &&
				target !== undefined &&
				target !== this.#pressedItemId &&
				this.#value.includes(target)
			) {
				this.#dropItemId = target;
			}
			return;
		}
		if (event.leftClick && itemIndex !== undefined) {
			const item = this.#selectList.pickerView().items[itemIndex];
			if (!item) return;
			this.#cursor = this.#options.findIndex(option => option.value === item.value);
			this.#selectList.setSelectedIndex(itemIndex);
			this.#pressedItemId = item.value;
			this.#dropItemId = item.value;
			return;
		}
		if (!event.release) return;

		const pressedItemId = this.#pressedItemId;
		const dropItemId = this.#dropItemId;
		this.#pressedItemId = undefined;
		this.#dropItemId = undefined;
		if (!pressedItemId) return;
		if (this.#ordered && dropItemId !== undefined && dropItemId !== pressedItemId) {
			this.#moveBefore(pressedItemId, dropItemId);
			return;
		}
		this.#toggle(pressedItemId);
	}

	handleInput(data: string): void {
		if (this.#selectList.filterFocused) {
			this.#keys.reset();
			this.#selectList.handleInput(data);
			return;
		}
		const action = this.#keys.read(data);
		if (action === "pending") return;
		const current = this.#selectList.getSelectedItem()?.value;
		if (action?.kind === "toggle" && current !== undefined) {
			this.#toggle(current);
			return;
		}
		if (action?.kind === "horizontal") {
			if (this.#ordered && current !== undefined) this.#move(current, action.delta);
			else if (!this.#ordered && action.delta < 0) this.#onClose();
			return;
		}
		if (this.#ordered && current !== undefined && data.length === 1 && data >= "1" && data <= "9") {
			this.#placeAt(current, Number(data));
			return;
		}
		if (action) this.#selectList.handleNavigation(action);
		else this.#selectList.handleInput(data);
	}

	get filterFocused(): boolean {
		return this.#selectList.filterFocused;
	}

	navigationSnapshot(): unknown {
		return { list: this.#selectList.navigationSnapshot(), value: [...this.#value] };
	}

	restoreNavigation(snapshot: unknown): void {
		this.#keys.reset();
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as { list?: unknown; value?: string[] };
		if (Array.isArray(state.value))
			this.#value = state.value.filter(value => this.#options.some(option => option.value === value));
		this.#rebuild();
		this.#selectList.restoreNavigation(state.list);
		this.#cursor = this.#options.findIndex(option => option.value === this.#selectList.getSelectedItem()?.value);
	}
}

class ProviderLimitsSubmenu extends Container {
	#listField: SelectFormField | undefined;
	readonly #settings: SettingsHost;
	readonly #providers: readonly string[];
	readonly #onChange: (value: Record<string, number>) => void;
	readonly #onCancel: () => void;
	readonly #canWrite: () => boolean;
	readonly #requestRender: (() => void) | undefined;
	#editingProvider: string | undefined;
	#restoringNavigation = false;
	#listNavigation: unknown;
	readonly #keys = new MenuKeyReader();
	onNavigationVisit?: (page: string, previousSnapshot: unknown) => void;

	constructor(
		settings: SettingsHost,
		providers: readonly string[],
		onChange: (value: Record<string, number>) => void,
		onCancel: () => void,
		canWrite: () => boolean,
		requestRender?: () => void,
	) {
		super();
		this.#settings = settings;
		this.#providers = providers;
		this.#onChange = onChange;
		this.#onCancel = onCancel;
		this.#canWrite = canWrite;
		this.#requestRender = requestRender;
		this.#showProviderList();
	}

	#providerIds(): string[] {
		const limits = this.#settings.normalizeProviderLimits(this.#settings.get("providers.maxInFlightRequests"));
		return [...new Set([...this.#providers, ...Object.keys(limits)])].sort((a, b) => a.localeCompare(b));
	}

	#showProviderList(): void {
		const previous = this.navigationSnapshot();
		const changedPage = this.#editingProvider !== undefined;
		this.#keys.reset();
		if (!this.#restoringNavigation && this.#listField) this.#listNavigation = this.#listField.navigationSnapshot();
		this.#editingProvider = undefined;
		this.clear();

		const limits = this.#settings.normalizeProviderLimits(this.#settings.get("providers.maxInFlightRequests"));
		const providerItems = this.#providerIds().map((provider): SelectItem => {
			const limit = limits[provider];
			return {
				value: provider,
				label: provider,
				description:
					limit === undefined ? t("settings.selector.unlimited") : t("settings.selector.limit", { limit }),
			};
		});
		const clearItem: SelectItem[] =
			Object.keys(limits).length === 0
				? []
				: [
						{
							value: "__clear_all",
							label: t("settings.selector.clear_limits.label"),
							description: t("settings.selector.clear_limits.description"),
						},
					];
		const items = [...providerItems, ...clearItem];
		this.#listField = new SelectFormField({
			theme: formTheme,
			label: t("settings.selector.provider_limits.label"),
			description: t("settings.selector.provider_limits.description"),
			items,
			maxVisible: 12,
			selectTheme: getSelectListTheme(),
			hint: t("settings.selector.provider_limits.hint", {
				confirm_key: editorKey("tui.select.confirm"),
				cancel_key: editorKey("tui.select.cancel"),
			}),
			onSubmit: value => {
				if (value === "__clear_all") {
					if (!this.#canWrite()) return;
					this.#settings.set("providers.maxInFlightRequests", {});
					this.#onChange({});
					this.#requestRender?.();
					return;
				}
				this.#showProviderEditor(value);
			},
			onCancel: this.#onCancel,
			requestRender: this.#requestRender,
		});
		this.addChild(this.#listField);
		if (this.#listNavigation !== undefined) this.#listField.restoreNavigation(this.#listNavigation);
		if (changedPage && !this.#restoringNavigation) this.onNavigationVisit?.("", previous);
	}

	#showProviderEditor(provider: string): void {
		const previous = this.navigationSnapshot();
		this.#keys.reset();
		if (!this.#restoringNavigation && this.#listField) this.#listNavigation = this.#listField.navigationSnapshot();
		this.#editingProvider = provider;
		const path = "providers.maxInFlightRequests";
		const settings = this.#settings;
		const limits = settings.normalizeProviderLimits(settings.own ? settings.own(path) : settings.get(path));
		this.clear();
		this.#listField = undefined;
		this.addChild(
			new TextFormField({
				theme: formTheme,
				label: t("settings.selector.provider_limit.label", { provider }),
				description: t(
					this.#settings.own
						? "settings.selector.provider_limit.inherit_description"
						: "settings.selector.provider_limit.description",
				),
				initialValue: limits[provider]?.toString() ?? undefined,
				empty: "submit",
				hint: t("settings.selector.text_hint", {
					submit_key: editorKey("tui.input.submit"),
					cancel_key: editorKey("tui.select.cancel"),
				}),
				validate: value => {
					if (value.trim() === "") return undefined;
					const limit = Number(value.trim());
					if (!Number.isFinite(limit) || limit <= 0) return t("settings.selector.provider_limit.error");
					return undefined;
				},
				onSubmit: value => {
					const next = { ...(settings.own ? settings.normalizeProviderLimits(settings.own(path)) : limits) };
					const trimmed = value.trim();
					if (trimmed === "") {
						delete next[provider];
					} else {
						const limit = Number(trimmed);
						if (!Number.isFinite(limit) || limit <= 0)
							throw new Error(t("settings.selector.provider_limit.error"));
						next[provider] = Math.max(1, Math.floor(limit));
					}
					const normalized = this.#settings.validateProviderLimits(next);
					if (!this.#canWrite()) return;
					settings.set(path, normalized);
					this.#onChange(settings.own ? settings.normalizeProviderLimits(settings.get(path)) : normalized);
					this.#requestRender?.();
				},
				onCancel: () => {
					this.#showProviderList();
					this.#requestRender?.();
				},
				requestRender: this.#requestRender,
			}),
		);
		if (!this.#restoringNavigation) this.onNavigationVisit?.(provider, previous);
	}

	routeMouse(event: SgrMouseEvent, line: number, col: number): void {
		this.#keys.reset();
		this.#listField?.routeMouse(event, line, col);
	}

	handleInput(data: string): void {
		if (this.#listField) {
			const list = this.#listField.selectList;
			if (list.filterFocused) {
				this.#keys.reset();
				this.#listField.handleInput(data);
				return;
			}
			const action = this.#keys.read(data);
			if (action === "pending") return;
			const selected = list.getSelectedItem();
			if (action?.kind === "horizontal") {
				if (action.delta < 0) this.#onCancel();
				else if (selected && selected.value !== "__clear_all") list.onSelect?.(selected);
				return;
			}
			if (action?.kind === "toggle" && selected?.value === "__clear_all") return;
			if (action) list.handleNavigation(action);
			else this.#listField.handleInput(data);
			return;
		}
		this.#keys.reset();
		this.children[0]?.handleInput?.(data);
	}

	get filterFocused(): boolean {
		const child = this.children[0];
		return child instanceof FormField ? child.filterFocused : false;
	}

	navigationSnapshot(): unknown {
		const child = this.children[0];
		return {
			provider: this.#editingProvider,
			list: this.#listField?.navigationSnapshot() ?? this.#listNavigation,
			content: isMenuHistoryParticipant(child) ? child.navigationSnapshot() : undefined,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as { provider?: string; list?: unknown; content?: unknown };
		this.#restoringNavigation = true;
		try {
			this.#keys.reset();
			this.#listNavigation = state.list;
			if (state.provider !== undefined) this.#showProviderEditor(state.provider);
			else this.#showProviderList();
			const child = this.children[0];
			if (isMenuHistoryParticipant(child)) child.restoreNavigation(state.content);
		} finally {
			this.#restoringNavigation = false;
		}
	}
}

/** Translate known section labels without changing the identity used for ordering and history. */
function settingsGroupLabel(group: string): string {
	const key = `settings.group.${slugify(group).replaceAll("-", "_")}`;
	const translated = t(key);
	return translated === key ? group : translated;
}

/** Stable sidebar width derived from the host's complete schema. */
function settingsSidebarWidth(entries: readonly SettingsDisplayEntry[]): number {
	let nameWidth = 0;
	for (const tab of SETTING_TABS) {
		for (const def of getSettingsForTab(entries, tab)) {
			if (def.group) nameWidth = Math.max(nameWidth, visibleWidth(settingsGroupLabel(def.group)));
		}
	}
	return Math.min(22, nameWidth) + 4;
}

function getSettingsTabs(): Tab[] {
	return [
		...SETTING_TABS.map(id => {
			const meta = TAB_METADATA[id];
			const icon = theme.symbol(meta.icon);
			return { id, label: `${icon} ${t(`settings.tab.${id}.label`)}`, short: icon };
		}),
		{ id: "plugins", label: `${theme.icon.package} ${t("settings.selector.plugins")}`, short: theme.icon.package },
	];
}

/**
 * Dynamic context for settings that need runtime data.
 * Some settings (like thinking level) are managed by the session, not Settings.
 */
export interface SettingsRuntimeContext {
	settings: SettingsHost;
	/** Live catalogue, independent of the scope being edited. */
	tools?: () => readonly SettingsToolEntry[];
	plugins: PluginSettingsHost;
	/** Available thinking levels (from session) */
	availableThinkingLevels: Effort[];
	/** Current thinking level (from session) */
	thinkingLevel: ThinkingLevel | undefined;
	/** Available themes */
	availableThemes: string[];
	/**
	 * Choices the host supplies for a setting that is drawn as a choice menu, by setting path; they
	 * are shown in place of any the setting declares. Thinking levels, themes and composer shapes
	 * keep their own choices, and a setting drawn any other way (toggles, plain enums,
	 * multi-selects) does not read an entry. Do not supply one for a number setting: the native
	 * page keeps that setting's declared steps.
	 */
	runtimeOptions?: ReadonlyMap<string, readonly SubmenuOption[]>;
	/** Provider/source ids shown in /model. */
	providers: string[];
	/** Active model (api + id); resolves what the snapcompact `auto` shape maps to. */
	model?: ShapeTarget;
	/** Shared TUI image budget (graphics ids + transmit-once) for image previews. */
	imageBudget?: ImageBudget;
	/** Schedules a re-render after async preview work completes. */
	requestRender?: () => void;
	/** Live status renderer for composer-shape previews (the session's status line). */
	composerPreviewStatus?: ComposerPreviewStatusSource;
}

/** Status line settings subset for preview */
export interface StatusLinePreviewSettings {
	preset?: StatusLinePreset;
	contextLine?: ContextLineMode;
	leftSegments?: StatusLineSegmentId[];
	rightSegments?: StatusLineSegmentId[];
	separator?: StatusLineSeparatorStyle;
	sessionAccent?: boolean;
	transparent?: boolean;
	compactThinkingLevel?: boolean;
}

function personaEditorFor(path: string): "personality" | "live" | undefined {
	if (path === "personality") return "personality";
	if (path === "live.persona") return "live";
	return undefined;
}

export interface SettingsCallbacks {
	/** Build the slash-command editor, pinned to the captured Settings scope. */
	openPersonaEditor?: (
		variant: "personality" | "live",
		scope: SettingsFileScope,
		close: () => void,
	) => Promise<Component>;
	/** Configured winner and provenance can differ from the persona that will actually run. */
	personaSelection?: (variant: "personality" | "live") => {
		configured: string;
		source: string;
		effective: string;
		fallback?: "missing" | "unavailable";
	};
	/** Subscribe to changes in the checked persona definitions. */
	onPersonaSelectionChange?: (refresh: () => void) => () => void;
	/** Called when any setting value changes */
	onChange: (path: string, newValue: unknown) => void;
	/** Called for theme preview while browsing */
	onThemePreview?: (theme: string) => void | Promise<void>;
	/** Called for status line preview while configuring */
	onStatusLinePreview?: (settings: StatusLinePreviewSettings) => void;
	/** Get current rendered status line for inline preview */
	getStatusLinePreview?: () => string;
	/** Native status bar for the inline preview (TSP terminals dock the bar; its ANSI border geometry doesn't apply) */
	describeStatusLinePreview?: () => NativeNode;
	/** Called when plugins change */
	onPluginsChanged?: () => void | Promise<void>;
	/** Called when settings panel is closed */
	onCancel: () => void;
	/** Edit the persisted settings file, then re-read it before resolving. */
	onOpenConfigFile?: () => Promise<void>;
	/** Persist and apply the selected scope to other sessions through the host's reload mechanism. */
	onApply?: (scope: "global" | "project" | "session") => Promise<string>;
}

/**
 * Main tabbed settings selector component.
 * Uses declarative settings definitions from settings-defs.ts.
 */
export class SettingsSelectorComponent implements Component {
	#tabBar: TabBar;
	/** The tab bar's current tab list (the bar keeps no public getter). */
	#tabs: Tab[];
	readonly #native: SettingsNativeMemo = {};
	/** Changed-setting counts per tab for the native page nav, cleared whenever the items rebuild. */
	readonly #changedCounts = new Map<SettingTab, number>();
	#tools: readonly SettingsToolEntry[] = [];
	#currentList: SettingsList | null = null;
	#searchList: SettingsList | null = null;
	#pluginComponent: PluginSettingsComponent | null = null;
	#pendingPluginWrites = 0;
	#currentTabId: SettingTab | "plugins" = "appearance";
	#preSearchTabId: SettingTab | "plugins" = "appearance";
	#personaPage?: { component?: Component; close: () => void };
	#personaFeedback?: string;
	#preSearchList: SettingsListNavigationState | undefined;
	/** Selection and scroll position before refocusing a confirmed search with `/`. */
	#preDraftList?: SettingsListNavigationState;
	#searchQuery = "";
	/** Single-line editor backing the search banner (cursor, word ops, paste). */
	readonly #search = new MenuSearchField();
	#searchMatchCount = 0;
	#searchItems: SettingItem[] = [];
	/** Returning from a persona editor holds the result set while the query, scope, and visibility stay unchanged. */
	#heldSearchScope?: SettingsFileScope;
	/** First matching item id per tab id, for Tab-key jumps while searching. */
	#searchFirstMatch = new Map<string, string>();
	/**
	 * Per-tab search candidates prepared once per search session. Dropped on
	 * search start/end and whenever a value or condition may have changed
	 * (`#refreshItems`, `#onSearchSettingChange`); rebuilt lazily by `#setSearchQuery`.
	 * The fuzzy index is built on the first non-empty query.
	 */
	#searchCorpora: { tab: SettingTab; candidates: SettingItem[]; corpus?: FuzzyCorpus<SettingItem> }[] | null = null;
	#restoringNavigation = false;
	#externalEditPending = false;
	#applyPending = false;
	#applyFeedback = "";
	#stopReload?: () => void;
	#stopPersonaSelectionChange?: () => void;
	#editingSetting?: { path: string; baseline: string | undefined; changedElsewhere: boolean };
	#historyFeedback?: string;
	readonly #menuKeys = new MenuKeyReader();
	readonly #help = new MenuHelp();
	readonly #scopeSection: ScopeSection;
	#detailPage?: { item: SettingItem; values: SettingsValueDetails | undefined };
	readonly #detailScroll = new ScrollView([], { height: 0 });
	#scopeRow = -1;
	#contentWidth = 0;
	#hoverPoint?: { row: number; col: number };
	onNavigationVisit?: (page: string, previousSnapshot: unknown) => void;
	#hasSectionJump = false;
	// Frame geometry from the last render, for mouse hit-testing (the
	// fullscreen overlay paints from screen row 0, so mouse rows map 1:1).
	#tabRowStart = 0;
	#tabRowCount = 0;
	#contentRowStart = 0;
	#contentRowCount = 0;
	#contentLineOffset = 0;
	#sidebarWidth: number;
	#locale = getLocale();
	readonly #context: SettingsRuntimeContext;
	readonly #callbacks: SettingsCallbacks;

	constructor(context: SettingsRuntimeContext, callbacks: SettingsCallbacks) {
		this.#context = context;
		this.#callbacks = callbacks;
		const selector = this;
		this.#scopeSection = new ScopeSection({
			get scope() {
				return context.settings.scope ?? "global";
			},
			get isLocked() {
				return selector.#scopeLocked;
			},
			get lockReason() {
				return undefined;
			},
			requestScope: next => this.#requestScope(next),
			cycleScope: delta => this.#requestScope(adjacentScope(context.settings.scope ?? "global", delta)),
		});
		this.#sidebarWidth = settingsSidebarWidth(context.settings.entries);
		// No label prefix (the frame title already says Settings) and no
		// "(tab to cycle)" hint (folded into the footer hint line).
		const tabs = getSettingsTabs();
		this.#tabs = tabs;
		this.#tabBar = new TabBar("", tabs, getTabBarTheme());
		this.#tabBar.showHint = false;
		this.#tabBar.onTabChange = () => {
			const tabId = this.#tabBar.getActiveTab().id as SettingTab | "plugins";
			if (this.#searchList) {
				// While searching, tabs act as jump targets into the result list.
				const firstId = this.#searchFirstMatch.get(tabId);
				if (firstId) this.#searchList.selectItem(firstId);
				return;
			}
			this.#switchToTab(tabId);
		};

		// Initialize with first tab
		this.#switchToTab("appearance");
		this.#stopReload = context.settings.onReload?.(() => this.#refreshReloadedSettings());
		this.#stopPersonaSelectionChange = callbacks.onPersonaSelectionChange?.(() => this.refreshValues());
	}

	dispose(): void {
		this.#stopReload?.();
		this.#stopReload = undefined;
		this.#stopPersonaSelectionChange?.();
		this.#stopPersonaSelectionChange = undefined;
		this.#personaPage = undefined;
	}

	/** Refresh existing lists: setItems preserves their cursor, filter, viewport and open editor. */
	#refreshReloadedSettings(): void {
		if (this.#personaPage) return;
		const edit = this.#editingSetting;
		if (edit && JSON.stringify(this.#getSettingEditValue(edit.path)) !== edit.baseline) edit.changedElsewhere = true;
		this.#refreshItems();
		this.#context.requestRender?.();
	}

	#getSettingEditValue(path: string): unknown {
		const settings = this.#context.settings;
		if (settings.own && getSettingDef(settings.entries, path)?.schemaType === "record") return settings.own(path);
		return settings.get(path);
	}

	#editSetting(
		path: string,
		done: (value?: string) => void,
		build: (finish: (value?: string) => void, canWrite: () => boolean) => Component,
	): Component {
		const scope = this.#context.settings.scope;
		const edit = (this.#editingSetting = {
			path,
			baseline: JSON.stringify(this.#getSettingEditValue(path)),
			changedElsewhere: false,
		});
		return build(
			value => {
				if (this.#editingSetting !== edit) return;
				this.#editingSetting = undefined;
				done(value);
				this.#refreshItems();
			},
			() =>
				this.#editingSetting === edit &&
				this.#context.settings.scope === scope &&
				this.#displayList?.openSubmenu?.id === path,
		);
	}

	#getReloadConflict(): string | undefined {
		const edit = this.#editingSetting;
		if (!edit?.changedElsewhere) return undefined;
		const label = getSettingDef(this.#context.settings.entries, edit.path)?.label ?? edit.path;
		return t("settings.selector.reload_conflict", { label });
	}

	invalidate(): void {
		this.#personaPage?.component?.invalidate?.();
		this.#tabBar.invalidate();
		this.#currentList?.invalidate();
		this.#searchList?.invalidate();
		this.#pluginComponent?.invalidate();
	}

	#openPersonaEditor(variant: "personality" | "live"): void {
		const open = this.#callbacks.openPersonaEditor;
		if (!open || this.#personaPage || this.#externalEditPending || this.#applyPending) return;
		const scope = this.#context.settings.scope ?? "global";
		const list = this.#displayList;
		const navigation = list?.navigationSnapshot();
		const tab = this.#tabBar.getActiveTab().id;
		const page: { component?: Component; close: () => void } = {
			close: () => {
				if (this.#personaPage !== page) return;
				this.#personaPage = undefined;
				this.#heldSearchScope = list !== null && list === this.#searchList ? scope : undefined;
				this.#refreshItems();
				list?.restoreNavigation(navigation);
				this.#tabBar.setActiveById(tab);
				this.#context.requestRender?.();
			},
		};
		this.#personaPage = page;
		this.#personaFeedback = t("settings.selector.persona_loading");
		void open(variant, scope, page.close)
			.then(component => {
				if (this.#personaPage !== page) return;
				page.component = component;
				this.#personaFeedback = undefined;
				this.#context.requestRender?.();
			})
			.catch((error: unknown) => {
				if (this.#personaPage !== page) return;
				this.#personaFeedback = t("settings.selector.persona_load_failed", { error: String(error) });
				page.close();
			});
		this.#context.requestRender?.();
	}

	refreshValues(): void {
		if (this.#personaPage) return;
		this.#refreshItems();
		this.#context.requestRender?.();
	}

	/** Swap the active content (per-tab list, search list, or plugins). */
	#setContent(build: () => void): void {
		this.#menuKeys.reset();
		this.#currentList = null;
		this.#searchList = null;
		this.#preDraftList = undefined;
		this.#pluginComponent = null;
		build();
		this.#wireNavigation();
	}

	#switchToTab(tabId: SettingTab | "plugins"): void {
		this.#currentTabId = tabId;
		this.#setContent(() => {
			if (tabId === "plugins") {
				this.#showPluginsTab();
			} else {
				this.#showSettingsTab(tabId);
			}
		});
	}

	get #showScope(): boolean {
		return this.#context.settings.selectScope !== undefined && this.#currentTabId !== "plugins";
	}

	get #scopeLocked(): boolean {
		return (
			!this.#showScope ||
			this.#personaPage !== undefined ||
			this.#detailPage !== undefined ||
			this.#help.open ||
			this.#externalEditPending ||
			this.#applyPending ||
			this.#displayList?.hasOpenSubmenu() === true
		);
	}

	#requestScope(scope: SettingsFileScope): void {
		const settings = this.#context.settings;
		if (this.#scopeLocked || scope === settings.scope) return;
		settings.selectScope?.(scope);
		this.#displayList?.setHoverItem(null);
		this.#menuKeys.reset();
		this.#refreshItems();
		this.#context.requestRender?.();
	}

	#inspectedItem(pointer = false): SettingItem | undefined {
		const list = this.#displayList;
		if (list?.openSubmenu) {
			const selected = list.getSelectedItem();
			return selected?.id === list.openSubmenu.id ? selected : undefined;
		}
		return (
			(pointer ? list?.getHoveredItem() : undefined) ?? (list?.sectionFocused ? undefined : list?.getSelectedItem())
		);
	}

	#inspectedValues(item: SettingItem | undefined): SettingsValueDetails | undefined {
		if (item && !item.id.startsWith(TOOL_ROW_PREFIX)) return this.#context.settings.details?.(item.id);
	}

	get #canUnset(): boolean {
		const settings = this.#context.settings;
		const list = this.#displayList;
		const item = list?.getSelectedItem();
		return (
			!!item &&
			!item.id.startsWith(TOOL_ROW_PREFIX) &&
			!list?.sectionFocused &&
			!list?.hasOpenSubmenu() &&
			!this.#search.focused &&
			!personaEditorFor(item.id) &&
			settings.scope !== undefined &&
			settings.resolve?.(item.id).source === settings.scope
		);
	}

	#footerWithChrome(hint: string, canInspect: boolean): string {
		if (!this.#scopeLocked) {
			hint += ` · ${formatKeyHint("ctrl+s")}/${formatKeyHint("ctrl+shift+s")} ${t("tui.scope.label")}`;
		}
		if (canInspect)
			hint += ` · ${formatKeyHint(DETAILS_KEY)} ${t("settings.inspector.details")}${uiProvenanceSuffix("features", "settings-inspector", true)}`;
		return hint;
	}

	#footerHintText(): string {
		const confirm = editorKey("tui.select.confirm");
		const cancel = editorKey("tui.select.cancel");
		const tab = formatKeyHint("tab");
		const toolRow = this.#displayList?.getSelectedItem()?.id.startsWith(TOOL_ROW_PREFIX);
		const unset = this.#canUnset ? ` · ${formatKeyHint("backspace")} ${t("settings.selector.unset")}` : "";
		if (this.#searchList) {
			return this.#search.focused
				? t("settings.selector.search_focused_hint", { confirm, cancel })
				: t("settings.selector.search_hint", { tab, cancel, unset });
		}
		if (this.#currentTabId === "plugins") {
			return t(
				this.#pluginComponent?.atRoot
					? "settings.selector.plugins_root_hint"
					: "settings.selector.plugins_nested_hint",
				{ tab, cancel },
			);
		}
		if (this.#currentList?.sectionFocused) {
			return t("settings.selector.sections_hint", { tab, confirm, cancel });
		}
		const nav = t(this.#hasSectionJump ? "settings.selector.nav_sections" : "settings.selector.nav_tabs", { tab });
		if (toolRow) return t("settings.tools.rows_hint", { confirm, nav, cancel });
		return t("settings.selector.rows_hint", {
			confirm,
			unset,
			space_key: formatKeyHint("space"),
			nav,
			apply_hint: this.#callbacks.onApply ? t("settings.selector.apply_hint") : "",
			cancel,
			config_hint: this.#callbacks.onOpenConfigFile ? t("settings.selector.config_hint") : "",
			feedback: this.#applyFeedback ? t("settings.selector.feedback", { feedback: this.#applyFeedback }) : "",
		});
	}

	#openDetails(item: SettingItem | undefined): void {
		if (!item) return;
		this.#detailPage = { item, values: this.#inspectedValues(item) };
		this.#detailScroll.setScrollOffset(0);
		this.#context.requestRender?.();
	}

	#closeDetails(): void {
		this.#detailPage = undefined;
		this.#context.requestRender?.();
	}

	#renderDetails(
		width: number,
		height: number,
		page: { item: SettingItem; values: SettingsValueDetails | undefined },
	): string[] {
		const innerWidth = Math.max(1, width - 4);
		const textWidth = Math.max(1, innerWidth - 1);
		const lines = page.values ? [...settingsValuesRows(page.values, textWidth, true), ""] : [];
		lines.push(...settingsHelpRows(page.item, textWidth));
		const hints = menuHintLines(
			`${editorKey("tui.select.pageUp")}/${editorKey("tui.select.pageDown")} ${t("settings.inspector.scroll")} · ${editorKey("tui.select.cancel")} ${t("settings.selector.close")}`,
			innerWidth,
			"",
		);
		this.#detailScroll.setHeight(Math.max(1, height - 3 - hints.length));
		this.#detailScroll.setLines(lines);
		return [
			topBorder(width, page.item.label),
			...this.#detailScroll.render(innerWidth).map(line => row(line, width)),
			divider(width),
			...hints.map(hint => row(theme.fg("dim", hint), width)),
			bottomBorder(width),
		];
	}

	#describeDetails(page: { item: SettingItem; values: SettingsValueDetails | undefined }): NativeNode {
		const content = page.values
			? [text(settingsValuesText(page.values), { wrap: "word" }), node("rule"), describeSettingsHelp(page.item)]
			: [describeSettingsHelp(page.item)];
		return overlayCard("omp.settings.details", page.item.label, [
			col(content, { gap: "sm" }),
			hintsRow([actionHint("tui.select.cancel", t("settings.selector.close"))]),
		]);
	}

	/** Single-line search banner: accent icon, editable query with live cursor, right-aligned match count. */
	#renderSearchBanner(width: number): string {
		const icon = theme.symbol("icon.search");
		const countText =
			this.#searchMatchCount === 1
				? t("settings.selector.match_one")
				: t("settings.selector.match_many", { count: this.#searchMatchCount });
		const rightWidth = visibleWidth(countText) + 1; // trailing margin
		const prefix = ` ${theme.fg("accent", icon)} `;
		// Reserve the count's columns before the editable field lays out its cursor.
		const inputWidth = Math.max(4, width - visibleWidth(prefix) - rightWidth - 1);
		const inputLine = this.#search.render(
			inputWidth,
			{ muted: text => theme.fg("muted", text) },
			{ showKeyHints: false },
		);
		const count = theme.fg(this.#searchMatchCount > 0 ? "dim" : "warning", countText);
		return truncateToWidth(
			`${prefix}${theme.bold(truncateToWidth(inputLine, inputWidth, "", true))} ${count} `,
			width,
		);
	}

	get #hasSearchResults(): boolean {
		return this.#searchList !== null && this.#searchQuery.length > 0 && this.#search.value.length > 0;
	}

	get #displayList(): SettingsList | null {
		return this.#hasSearchResults ? this.#searchList : this.#currentList;
	}

	/** Fullscreen frame, with independent scope, value, help, and footer bands. */
	render(width: number): readonly string[] {
		if (this.#personaPage?.component) return this.#personaPage.component.render(width);
		this.#refreshLocale();
		this.#refreshTools();
		const height = Math.max(14, process.stdout.rows || 40);
		if (this.#detailPage) return this.#renderDetails(width, height, this.#detailPage);
		const innerWidth = Math.max(1, width - 4);
		this.#contentWidth = innerWidth;
		const list = this.#displayList;
		const hovered = list?.getHoveredItem();
		const inspected = this.#inspectedItem(true);
		const editing = list?.hasOpenSubmenu() === true;
		const values = this.#inspectedValues(inspected);
		const scopeLines = this.#showScope
			? [row(this.#scopeSection.render(innerWidth, false), width), divider(width)]
			: [];
		const valuesLines =
			this.#showScope && list
				? [
						...settingsValuesRows(values, Math.max(1, innerWidth - 2)).map(line =>
							row(theme.fg("muted", line), width),
						),
						divider(width),
					]
				: [];
		const feedback =
			this.#pendingOperationReason() ?? this.#getReloadConflict() ?? this.#historyFeedback ?? this.#personaFeedback;
		const hints = menuHintLines(
			editing ? (feedback ?? "") : this.#footerWithChrome(feedback ?? this.#footerHintText(), !!inspected),
			innerWidth,
			this.#search.focused || editing ? "" : undefined,
		);

		const tabLines = this.#tabBar.render(innerWidth);
		const searching = this.#hasSearchResults;
		const showSearch = searching || this.#search.focused;
		const fixedRows =
			4 + scopeLines.length + valuesLines.length + tabLines.length + (showSearch ? 1 : 0) + hints.length;
		const availableRows = Math.max(1, height - fixedRows);
		const helpWidth = Math.max(1, innerWidth - 4);
		// Give narrow prose more lines, but never let the hovered item resize
		// the list. A different row or a tall description only changes the
		// text in this band. F2 retains access to the complete help.
		const helpAllowance = list && !editing ? Math.max(5, Math.ceil(360 / helpWidth)) : 0;
		const showPreview =
			!searching && !editing && this.#currentTabId === "appearance" && availableRows >= helpAllowance + 7;
		const previewLines = showPreview
			? ["", theme.fg("muted", t("settings.selector.preview")), this.#getStatusPreviewString()]
			: [];
		const bodyRows = availableRows - previewLines.length;
		const helpRows = Math.min(helpAllowance, Math.max(0, bodyRows - 4));
		const help = inspected && helpRows > 0 ? settingsHelpRows(inspected, helpWidth) : [];
		const contentRows = bodyRows - (helpRows > 0 ? helpRows + 1 : 0);
		this.#contentRowStart = 1 + scopeLines.length + valuesLines.length + tabLines.length + 1 + (showSearch ? 1 : 0);
		this.#contentRowCount = contentRows;
		this.#contentLineOffset = 0;

		let contentLines: readonly string[];
		if (list) {
			list.setMaxVisible(contentRows);
			const submenu = list.openSubmenu?.component;
			const field = subtreeFormField(submenu);
			// Decide the frame before rendering a choice field. Probing the
			// smaller normal frame would scroll farther than the final budget.
			if (submenu && field && field.minimumChoiceRows(innerWidth) > contentRows)
				return this.#renderTightEditor(width, height, list, submenu, field, feedback);
			if (field) field.setAvailableRows(contentRows);
			else if (submenu && "setAvailableRows" in submenu && typeof submenu.setAvailableRows === "function")
				submenu.setAvailableRows(contentRows);
			contentLines = list.render(innerWidth);
			if (submenu && contentLines.length > contentRows) {
				return this.#renderTightEditor(width, height, list, submenu, field, feedback);
			}
			const pointer = this.#hoverPoint;
			if (hovered && pointer && list.hoverTest(pointer.row - this.#contentRowStart, pointer.col) !== hovered.id) {
				list.setHoverItem(null);
				return this.render(width);
			}
		} else if (this.#pluginComponent) {
			contentLines = this.#pluginComponent.render(innerWidth);
		} else {
			contentLines = [];
		}

		const out: string[] = [];
		out.push(topBorder(width, t("settings.selector.title")));
		this.#scopeRow = scopeLines.length ? out.length : -1;
		out.push(...scopeLines, ...valuesLines);
		this.#tabRowStart = out.length;
		this.#tabRowCount = tabLines.length;
		for (const line of tabLines) {
			out.push(row(line, width));
		}
		out.push(divider(width));
		if (showSearch) {
			out.push(row(this.#renderSearchBanner(innerWidth), width));
		}
		for (let i = 0; i < contentRows; i++) {
			out.push(row(contentLines[i] ?? "", width));
		}
		if (helpRows) {
			out.push(row("", width));
			for (let i = 0; i < helpRows; i++) out.push(row(`  ${help[i] ?? ""}`, width));
		}
		for (const line of previewLines) {
			out.push(row(line, width));
		}
		out.push(divider(width));
		for (const hint of hints) out.push(row(theme.fg("dim", hint), width));
		out.push(bottomBorder(width));
		return this.#help.render(out, width);
	}

	/** An editor's controls take priority over the parent tabs, inspector, and preview. */
	#renderTightEditor(
		width: number,
		height: number,
		list: SettingsList,
		editor: Component,
		field: FormField | undefined,
		feedback: string | undefined,
	): string[] {
		const innerWidth = Math.max(1, width - 4);
		const hints = feedback ? menuHintLines(feedback, innerWidth, "") : [];
		const out = [topBorder(width, t("settings.selector.title"))];
		this.#scopeRow = this.#showScope ? out.length : -1;
		if (this.#showScope) out.push(row(this.#scopeSection.render(innerWidth, false), width), divider(width));
		const rows = Math.max(1, height - out.length - hints.length - 1);
		list.setMaxVisible(rows);
		if (field) field.setAvailableRows(rows);
		else if ("setAvailableRows" in editor && typeof editor.setAvailableRows === "function")
			editor.setAvailableRows(rows);
		const lines = list.render(innerWidth);
		// If the form chrome alone is too tall, favor the control and its
		// current option (or a text input's validation message) over that prose.
		let controlEnd = 0;
		if (field) {
			for (let i = 0; i < lines.length; i++) {
				if (field.controlLineAt(i) !== undefined) controlEnd = i + 1;
			}
			if (controlEnd && field instanceof TextFormField && field.hasError) controlEnd += 2;
		}
		const start = Math.max(0, controlEnd - rows);
		this.#contentRowStart = out.length;
		this.#contentRowCount = rows;
		this.#contentLineOffset = start;
		for (let index = 0; index < rows; index++) out.push(row(lines[start + index] ?? "", width));
		for (const hint of hints) out.push(row(theme.fg("dim", hint), width));
		out.push(bottomBorder(width));
		return out;
	}

	/**
	 * Over a live session the native page is its own sheet: the backend puts
	 * it in `layer`, where a terminal with the `aside` feature docks it at the
	 * pane's right edge with the transcript beside it. Without `aside` it
	 * fills a screen surface instead.
	 */
	nativeSheet(cx: DescribeContext): boolean {
		return !this.#personaPage && !this.#detailPage && cx.supports("prefs") && cx.feature("aside");
	}

	/**
	 * The native settings page (`prefs`) when the terminal draws it, else the
	 * root card of today's generic composition.
	 */
	describe(cx: DescribeContext): NativeNode {
		if (this.#personaPage) {
			const child = this.#personaPage.component;
			return col(child ? [child] : [text([span(t("settings.selector.persona_loading"), "muted")])], {
				role: "omp.settings.persona-editor",
			});
		}
		this.#refreshLocale();
		if (this.#detailPage) return this.#describeDetails(this.#detailPage);
		this.#refreshTools();
		if (this.#help.open) return this.#help.describe();
		return cx.supports("prefs") ? this.#describePrefs() : this.#describeCard();
	}

	#nativeChrome(values: SettingsValueDetails | undefined): SettingsNativeMemo["chrome"] {
		if (!this.#showScope) return undefined;
		const valuesText = values ? settingsValuesText(values, 42) : undefined;
		const signature = JSON.stringify([this.#locale, this.#context.settings.scope, this.#scopeLocked, valuesText]);
		if (this.#native.chrome?.signature === signature) return this.#native.chrome;
		const children = [this.#scopeSection.describe(), keyed(node("rule"), "after-scope")];
		if (valuesText) {
			children.push(
				keyed(text([span(valuesText, "muted")], { wrap: "word", role: "omp.settings.values" }), "values"),
				keyed(node("rule"), "after-values"),
			);
		}
		return (this.#native.chrome = {
			signature,
			children,
			prefs: node("col", { slot: `section:${PREFS_CHROME}`, gap: "xs" }, children, PREFS_CHROME),
		});
	}

	#nativeFooter(canInspect: boolean): NativeNode {
		const mode: SettingsHintMode = this.#search.focused
			? "search"
			: this.#hasSearchResults
				? "search-results"
				: this.#currentTabId === "plugins"
					? "plugins"
					: this.#currentList?.sectionFocused
						? "sections"
						: this.#hasSectionJump
							? "rows-sections"
							: "rows";
		const canUnset = this.#canUnset;
		const canScope = !this.#scopeLocked;
		const selected = this.#displayList?.getSelectedItem();
		const toolLink =
			mode !== "search" &&
			mode !== "sections" &&
			selected?.id.startsWith(TOOL_ROW_PREFIX) === true &&
			selected.openLink !== undefined;
		const signature = JSON.stringify([this.#locale, mode, canUnset, canScope, canInspect, toolLink]);
		if (this.#native.hints?.signature !== signature) {
			this.#native.hints = {
				signature,
				node: keyed(
					settingsHintsNode(mode, canUnset, canScope, canInspect, toolLink, [
						this.#callbacks.onApply && mode !== "search"
							? { keys: ["f6"], label: t("settings.selector.apply") }
							: undefined,
						this.#callbacks.onOpenConfigFile
							? { keys: ["ctrl+g"], label: t("settings.selector.config_file") }
							: undefined,
					]),
					"footer",
				),
			};
		}
		return this.#native.hints.node;
	}

	/**
	 * The settings as a native page: every tab (and the plugins page) in the
	 * nav with its changed count, the current tab's sections (or the search
	 * results grouped by tab), the keyboard focus and open editor, the
	 * status-line preview on Appearance, and editors without a native control
	 * (large choice pickers, provider limits) as children over the page.
	 */
	#describePrefs(): NativeNode {
		const memo = this.#native;
		const searching = this.#hasSearchResults;
		const list = this.#displayList;
		const entries = this.#context.settings.entries;
		const plugins = this.#currentTabId === "plugins" ? this.#pluginComponent : null;
		const pluginPage = plugins?.prefsPage();
		const tab = this.#currentTabId === "plugins" ? undefined : this.#currentTabId;
		const values = this.#inspectedValues(this.#inspectedItem());

		const pages: TspPrefsProps["pages"][number][] = SETTING_TABS.map(id => {
			const changed = this.#changedCount(id);
			return { id, label: t(`settings.tab.${id}.label`), icon: id, changed: changed > 0 ? changed : undefined };
		});
		pages.push({
			id: PLUGINS_PAGE,
			label: t("settings.selector.installed"),
			icon: "plugins",
			group: t("settings.selector.plugins"),
		});

		let sections: TspPrefsProps["sections"] = [];
		let focus: string | null = null;
		let editing: TspPrefsProps["editing"] = null;
		const children: NativeChild[] = [];
		if (pluginPage) {
			sections = pluginPage.sections;
			focus = pluginPage.focus;
			editing = pluginPage.editing;
			if (pluginPage.editor) children.push(pluginPage.editor);
		} else if (list) {
			sections = list.prefsSections(
				item => {
					const def = getSettingDef(entries, item.id);
					const group = item.id.startsWith(TOOL_ROW_PREFIX)
						? TOOL_GROUPS[item.muted ? 1 : 0]
						: (def?.group ?? "General");
					const id = prefsSectionId(group);
					const title = plainLine(this.#groupLabel(group));
					const page = searching ? settingItemTab(item, entries) : undefined;
					return page ? { id: `${page}/${id}`, title, page } : { id, title };
				},
				item =>
					item.id.startsWith(TOOL_ROW_PREFIX)
						? {
								k: "action",
								label: item.muted ? t("settings.tools.open_settings") : item.currentValue,
								act: "tool-settings",
							}
						: this.#prefsControl(item.id, item.currentValue),
			);
			const at = list.prefsFocus();
			const focused = list.getSelectedItem();
			const page = searching && focused ? settingItemTab(focused, entries) : undefined;
			const toolSection = at.section && TOOL_GROUPS.find(group => this.#groupLabel(group) === at.section);
			const group = toolSection || (focused ? getSettingDef(entries, focused.id)?.group : undefined) || "General";
			const id = prefsSectionId(group);
			focus = at.row ?? (at.section ? (page ? `${page}/${id}` : id) : null);
			if (this.#showScope && at.row) {
				const scope = t("settings.inspector.write_scope", {
					scope: scopeLabel(this.#context.settings.scope ?? "global"),
				});
				const provenance = values
					? `${scope} · ${t("settings.inspector.effective_source", { source: values.winner })}`
					: scope;
				// Tern scrolls the divided inspector with the document. Keep
				// just the write target and source beside keyboard focus.
				for (const section of sections) {
					const row = section.rows.find(row => row.id === at.row);
					if (!row) continue;
					row.hint = row.hint ? `${provenance} — ${row.hint}` : provenance;
					break;
				}
			}
			editing = list.prefsEditing(id => this.#inlineMenu(id));
			const open = list.openSubmenu;
			if (open && !editing) {
				// Pickers describe themselves as a sheet; anything else sits in a card over the page.
				children.push(
					open.component instanceof SelectFormField
						? open.component
						: col([open.component], { role: PREFS_EDITOR_ROLE }),
				);
			}
		}

		if (tab === "appearance" && !searching) {
			const source = this.#getStatusPreviewString();
			if (memo.prefsPreview?.source !== source) {
				memo.prefsPreview = {
					source,
					node: node(
						"col",
						{ role: PREFS_STATUS_ROLE },
						[
							this.#callbacks.describeStatusLinePreview?.() ??
								text(styledSpans(source), { wrap: "none", truncate: "end" }),
						],
						"status-preview",
					),
				};
			}
			children.push(memo.prefsPreview.node);
		}
		const chrome = this.#nativeChrome(values);
		if (chrome) {
			// Preferences places a section-slot child even when its section has
			// no rows. Reserve the first section for shared Settings chrome.
			sections = [
				{ id: PREFS_CHROME, page: searching ? sections[0]?.page : undefined, title: "", rows: [] },
				...sections,
			];
			children.unshift(chrome.prefs);
		}
		if (!list?.hasOpenSubmenu()) children.push(this.#nativeFooter(!!this.#inspectedItem()));

		const searchError = searching ? compileMenuRegex(this.#searchQuery)?.error : undefined;
		const props: TspPrefsProps = {
			title: t("settings.selector.title"),
			pages,
			page: searching ? this.#preSearchTabId : this.#currentTabId,
			lead: [
				searchError
					? t("settings.selector.invalid_regex", { error: searchError })
					: searching
						? undefined
						: (pluginPage?.lead ?? (tab ? t(`settings.tab.${tab}.lead`) : undefined)),
				this.#pendingOperationReason() ?? this.#historyFeedback ?? this.#applyFeedback,
				this.#personaFeedback,
				this.#getReloadConflict(),
			]
				.filter(Boolean)
				.join(" · "),
			query: searching || this.#search.focused ? this.#search.value : pluginPage?.query,
			cursor: searching || this.#search.focused ? this.#search.input.getCursor() : pluginPage?.cursor,
			sections,
			focus,
			editing,
		};
		const signature = JSON.stringify(props);
		if (memo.prefs && memo.prefs.signature === signature && sameItems(memo.prefs.children, children)) {
			return memo.prefs.node;
		}
		const root = node("prefs", props, children);
		memo.prefs = { signature, children, node: root };
		return root;
	}

	/** Configured settings on `tab` (visible ones only); cached until the items rebuild. */
	#changedCount(tab: SettingTab): number {
		const cached = this.#changedCounts.get(tab);
		if (cached !== undefined) return cached;
		const settings = this.#context.settings;
		let count = 0;
		for (const def of getSettingsForTab(this.#context.settings.entries, tab)) {
			if (def.condition && !def.condition()) continue;
			const resolution = settings.resolve?.(def.path);
			if (resolution ? resolution.source !== undefined : this.#differsFromDefault(def, settings.get(def.path)))
				count++;
		}
		this.#changedCounts.set(tab, count);
		return count;
	}

	/** Whether row `id`'s choices fit its popup menu (else the submenu opens as a picker over the page). */
	#inlineMenu(id: string): boolean {
		const def = getSettingDef(this.#context.settings.entries, id);
		return def?.type !== "submenu" || this.#submenuOptions(def).length <= PREFS_MENU_MAX;
	}

	/** Setting `id`'s typed control for the native page; `shown` is the list's display value. */
	#prefsControl(id: string, shown: string): TspPrefsControl | undefined {
		const def = getSettingDef(this.#context.settings.entries, id);
		if (!def) return undefined;
		if (personaEditorFor(id)) return { k: "action", label: shown, act: "edit" };
		const value = this.#context.settings.get(def.path);
		switch (def.type) {
			case "boolean":
				return { k: "switch", on: value === true };
			case "enum":
				return { k: "choice", value: shown, options: enumOptions(def) };
			case "submenu": {
				const labels = numberSteps(def);
				if (labels) {
					const n = Number(value);
					return { k: "number", value: Number.isFinite(n) ? n : -1, labels };
				}
				const options = this.#submenuOptions(def).map(o => ({
					value: o.value,
					label: o.provenance ? `${o.label} ${provenanceGlyph(o.provenance)}` : o.label,
					detail: o.description,
				}));
				// Few short plain choices segment; described ones and live-previewed ones
				// (hovering the menu previews, see #createSubmenu) keep the menu.
				return {
					k: "choice",
					value: shown,
					options,
					style: PREVIEWED_SETTINGS.has(def.path) || options.some(o => o.detail) ? "menu" : "auto",
					mono: options.every(o => o.label === o.value),
				};
			}
			case "text":
				return {
					k: "text",
					value: shown,
					secret: def.secret || undefined,
					mono: !def.secret && MONO_TEXT_SETTING.test(def.path) ? true : undefined,
				};
			case "providerLimits":
				return { k: "action", label: t("settings.selector.edit"), act: "edit" };
			case "multiselect":
				return {
					k: "multi",
					values: Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [],
					options: def.options.map(o => ({ value: o.value, label: o.label, detail: o.description })),
					ordered: def.ordered || undefined,
				};
		}
	}

	/** The default of `def` as its control names it (the changed dot's title). */
	#defaultLabel(def: SettingDef): string {
		const value: unknown = def.defaultValue;
		switch (def.type) {
			case "boolean":
				return t(value ? "settings.selector.boolean.on" : "settings.selector.boolean.off");
			case "enum": {
				const raw = String(value ?? "");
				return localizeSettingOption(def.path, { value: raw, label: raw }).label;
			}
			case "submenu": {
				const raw = this.#getSubmenuCurrentValue(def.path, value);
				return this.#submenuOptions(def).find(o => o.value === raw)?.label ?? raw;
			}
			case "multiselect":
				return this.#formatMultiSelectValue(def, value);
			case "text":
				return def.secret ? "" : this.#formatTextInputEditValue(def.path, value);
			default:
				return value === undefined || value === null ? "" : String(value);
		}
	}

	/**
	 * Pointer actions on the native page, each through the code the keys use:
	 * a page click switches tabs (leaving a search), a row click moves the
	 * selection, a value change goes through the row's cycle, submenu or text
	 * field (`null` unsets the setting), menu hovers preview, and closing an
	 * open menu cancels it (reverting its preview).
	 */
	#handlePrefsEvent(event: NativeUiEvent): void {
		this.#menuKeys.reset();
		const list = this.#displayList;
		const open = list?.openSubmenu;
		if (open) {
			// The child owns its draft, including when a stale click reaches
			// the page underneath a native picker or inline editor.
			if (
				event.type === "action" &&
				event.act === "close" &&
				(event.value === undefined || event.value === open.id)
			) {
				list?.handleInput(ESCAPE);
				return;
			}
			if (
				!(event.type === "select" && event.item.startsWith(`${open.id}=`)) &&
				!(event.type === "change" && event.item === open.id && event.value !== null)
			)
				return;
		}
		if (event.type === "action" && event.act === "close" && event.value === undefined) {
			if (this.#pendingOperationReason()) {
				this.#requestClose();
				return;
			}
			if (
				(this.#searchList && (this.#search.focused || this.#searchQuery.length > 0)) ||
				list?.filterFocused ||
				list?.hasSearchQuery() ||
				this.#pluginComponent?.filterFocused ||
				this.#pluginComponent?.prefsPage()?.query
			) {
				this.handleInput(ESCAPE);
				return;
			}
		}
		if (this.#currentTabId === "plugins" && this.#pluginComponent) {
			if (event.type === "action" && event.act === "page" && event.value === PLUGINS_PAGE) {
				this.#switchToTab("plugins");
				return;
			}
			if (
				!(event.type === "action" && (event.act === "page" || (event.act === "close" && event.value === undefined)))
			) {
				this.#pluginComponent.handlePrefsEvent(event);
				return;
			}
		}
		switch (event.type) {
			case "action":
				if (event.act === "page" && event.value) {
					this.#showPage(event.value);
				} else if (event.act === "close") {
					if (event.value === undefined) this.#requestClose();
					else if (list?.openSubmenu?.id === event.value) list.handleInput(ESCAPE);
				} else if (event.act === "tool-settings" && event.value?.startsWith(TOOL_ROW_PREFIX)) {
					list?.handleNativeEvent({ type: "activate", key: event.key, item: event.value });
				} else if (event.act === "edit" && event.value) {
					if (!list?.openLinkFor(event.value)) list?.openSubmenuFor(event.value);
				}
				return;
			case "select": {
				if (!list) return;
				const eq = event.item.indexOf("=");
				if (eq >= 0) {
					const open = list.openSubmenu;
					if (open?.id !== event.item.slice(0, eq) || !(open.component instanceof SelectFormField)) return;
					const select = open.component.selectList;
					select.setSelectedValue(event.item.slice(eq + 1));
					const item = select.getSelectedItem();
					if (item) select.onSelectionChange?.(item);
					return;
				}
				list.selectItem(event.item);
				return;
			}
			case "activate":
				if (event.item.startsWith(TOOL_ROW_PREFIX)) list?.handleNativeEvent(event);
				else if (!list?.openLinkFor(event.item)) list?.openSubmenuFor(event.item);
				return;
			case "change":
				if (list) this.#applyPrefsChange(list, event.item, event.value);
				return;
			case "toggle":
				return;
		}
	}

	/** Shows page `id` (a tab or the plugins page), leaving a search. */
	#showPage(id: string): void {
		if (this.#searchList) this.#endSearch(false);
		if (id !== this.#currentTabId) this.#tabBar.selectTab(id);
	}

	/** A pointer value change on row `id`, through the path its keys take (see {@link #handlePrefsEvent}). */
	#applyPrefsChange(
		list: SettingsList,
		id: string,
		value: boolean | number | string | readonly string[] | null,
	): void {
		const def = getSettingDef(this.#context.settings.entries, id);
		if (!def || personaEditorFor(id) || (def.condition && !def.condition())) return;
		if (value === null) {
			this.#unsetSetting(def, list);
			return;
		}
		switch (def.type) {
			case "boolean":
				if (typeof value === "boolean") list.applyValue(id, String(value));
				return;
			case "enum": {
				if (typeof value !== "string") return;
				const open = list.openSubmenu;
				if (open?.id === id && open.component instanceof SelectFormField) {
					open.component.selectList.handleNativeEvent({ type: "activate", key: "", item: value });
				} else {
					list.applyValue(id, value);
				}
				return;
			}
			case "submenu": {
				const choice =
					typeof value === "number"
						? this.#submenuOptions(def).find(o => numericOption(o.value) === value)?.value
						: typeof value === "string"
							? value
							: undefined;
				if (choice === undefined) return;
				const field = list.openSubmenuFor(id);
				if (field instanceof SelectFormField) {
					field.selectList.handleNativeEvent({ type: "activate", key: "", item: choice });
				} else if (field instanceof NumericSettingsField) {
					field.select(choice);
				}
				return;
			}
			case "text": {
				if (typeof value !== "string") return;
				const field = list.openSubmenuFor(id);
				if (field instanceof TextFormField) {
					field.setValue(value);
					field.submit();
				}
				return;
			}
			case "multiselect": {
				if (!Array.isArray(value)) return;
				const open = list.openSubmenu;
				if (open?.id === id && open.component instanceof MultiSelectSubmenu) {
					open.component.setValues(value);
					// The native page applies a chip toggle without closing its
					// editor, so the row and its tab badge only update here.
					this.#refreshItems();
					return;
				}
				const next = [...value];
				this.#context.settings.set(def.path, next);
				this.#callbacks.onChange(def.path, next);
				list.updateValue(id, this.#formatMultiSelectValue(def, next));
				this.#refreshItems();
				return;
			}
			case "providerLimits":
				return;
		}
	}

	#unsetSetting(def: SettingDef, list: SettingsList): void {
		if (personaEditorFor(def.path)) return;
		const settings = this.#context.settings;
		// Ownership follows presence, the same rule as the yellow colour: a key set to null in the
		// selected file is present and removable even though its own value reads as undefined.
		if (settings.resolve && (settings.scope === undefined || settings.resolve(def.path).source !== settings.scope))
			return;
		if (list.openSubmenu) list.handleInput(ESCAPE);
		settings.unset(def.path);
		this.#callbacks.onChange(def.path, settings.get(def.path));
		if (def.tab === "appearance") this.#triggerStatusLinePreview();
		this.#refreshItems();
		this.#context.requestRender?.();
	}

	/** Rebuilds the visible items after a change made outside a list's own `onChange` (changed flags, conditions). */
	#refreshItems(): void {
		// An empty global search still displays the underlying tab.
		if (this.#currentTabId !== "plugins")
			this.#refreshCurrentTabItems(getSettingsForTab(this.#context.settings.entries, this.#currentTabId));
		if (this.#searchList) {
			this.#searchCorpora = null;
			this.#setSearchQuery(this.#searchQuery);
		}
	}

	#refreshLocale(): void {
		const locale = getLocale();
		if (this.#locale === locale) return;
		this.#locale = locale;
		this.#sidebarWidth = settingsSidebarWidth(this.#context.settings.entries);
		const activeTab = this.#tabBar.getActiveTab().id;
		this.#tabs = getSettingsTabs();
		this.#tabBar.setTabs(this.#tabs, activeTab);
		this.#refreshItems();
	}

	/**
	 * Root card: tab strip, search field while searching, the active content
	 * component (settings list, search results, or plugins), the appearance
	 * status-line preview, and the footer hints.
	 */
	#describeCard(): NativeNode {
		const memo = this.#native;
		if (memo.locale !== getLocale()) {
			memo.locale = getLocale();
			memo.preview = undefined;
		}
		const searching = this.#hasSearchResults;
		const inspected = this.#inspectedItem();
		const children: NativeChild[] = [];
		children.push(...(this.#nativeChrome(this.#inspectedValues(inspected))?.children ?? []));

		const active = this.#tabBar.getActiveTab()?.id;
		if (memo.tabs?.tabs !== this.#tabs || memo.tabs.active !== active) {
			memo.tabs = { tabs: this.#tabs, active, node: settingsTabsNode(this.#tabs, active) };
		}
		children.push(memo.tabs.node);

		if (searching || this.#search.focused) {
			const count = this.#searchMatchCount;
			const locale = getLocale();
			if (
				memo.search?.input !== this.#search.input ||
				memo.search.count !== count ||
				memo.search.locale !== locale
			) {
				const countText =
					count === 1 ? t("settings.selector.match_one") : t("settings.selector.match_many", { count });
				memo.search = {
					input: this.#search.input,
					count,
					locale,
					node: node(
						"row",
						{ gap: "xs", align: "center", role: "omp.settings.search" },
						[
							text([span(theme.symbol("icon.search"), "accent")]),
							col([this.#search.input], { grow: 1 }),
							text([span(countText, count > 0 ? "dim" : "warning")], { wrap: "none" }),
						],
						"search",
					),
				};
			}
			children.push(memo.search.node);
		}

		const content = this.#displayList ?? this.#pluginComponent;
		if (content) children.push(content);
		const editing = this.#displayList?.hasOpenSubmenu();
		if (inspected && !editing && (inspected.warning || inspected.description)) {
			if (memo.help?.item !== inspected) {
				memo.help = { item: inspected, node: keyed(describeSettingsHelp(inspected), "help") };
			}
			children.push(memo.help.node);
		}

		if (!searching && this.#currentTabId === "appearance") {
			const source = this.#getStatusPreviewString();
			if (memo.preview?.source !== source) {
				memo.preview = {
					source,
					node: node(
						"col",
						{ gap: "xs" },
						[
							text([span(t("settings.selector.preview"), "muted")]),
							this.#callbacks.describeStatusLinePreview?.() ??
								text(styledSpans(source), { wrap: "none", truncate: "end" }),
						],
						"preview",
					),
				};
			}
			children.push(memo.preview.node);
		}

		if (!editing) children.push(this.#nativeFooter(!!inspected));
		const feedback =
			this.#pendingOperationReason() ?? this.#historyFeedback ?? this.#applyFeedback ?? this.#personaFeedback;
		if (feedback) children.push(keyed(text([span(feedback, "muted")]), "operation"));

		if (memo.root && sameItems(memo.root.children, children)) return memo.root.node;
		const root = overlayCard("omp.overlay.settings", t("settings.selector.title"), children);
		memo.root = { children, node: root };
		return root;
	}

	/**
	 * Native page events (the root node, see {@link #handlePrefsEvent}); in the
	 * generic composition a tab pick does what a tab click does: switch tabs (or
	 * jump, while searching), unless an open submenu owns the pointer.
	 */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#personaPage || this.#detailPage || this.#help.open) return;
		const scopeEvent = event.key.startsWith(`${PREFS_CHROME}/`)
			? { ...event, key: event.key.slice(PREFS_CHROME.length + 1) }
			: event;
		if (this.#scopeSection.handleNativeEvent(scopeEvent)) return;
		this.#displayList?.setHoverItem(null);
		this.#personaFeedback = undefined;
		this.#menuKeys.reset();
		if (event.key === "") {
			this.#handlePrefsEvent(event);
			return;
		}
		if ((event.type !== "select" && event.type !== "activate") || event.key !== "tabs") return;
		if (this.#displayList?.hasOpenSubmenu()) return;
		this.#tabBar.selectTab(event.item);
	}

	/**
	 * Route an SGR mouse report against the frame geometry of the last render.
	 * Wheel scrolls the focused list, motion drives the hover highlights (tabs
	 * and rows), and a left click activates: tabs switch (or jump, while
	 * searching), a row click selects, and a click on the already-selected row
	 * activates it (toggle / open submenu).
	 */
	#handleMouse(data: string): boolean {
		return routeSgrMouseInput(data, event => this.#routeMouseEvent(event));
	}

	#routeMouseEvent(event: SgrMouseEvent): boolean {
		const list = this.#displayList;
		// row() insets content by the border column plus a space.
		const contentColInset = 2;
		const innerCol = event.col - contentColInset;
		const contentLine = event.row - this.#contentRowStart;
		const inside = innerCol >= 0 && innerCol < this.#contentWidth;
		const overContent = inside && contentLine >= 0 && contentLine < this.#contentRowCount;

		// An open submenu owns the pointer: wheel, hover, and clicks route into
		// it (text-input submenus ignore routed events).
		if (list?.hasOpenSubmenu()) {
			if (overContent) list.routeSubmenuMouse(event, contentLine + this.#contentLineOffset, innerCol);
			return true;
		}

		const tabLine = event.row - this.#tabRowStart;
		const overTabs = inside && tabLine >= 0 && tabLine < this.#tabRowCount;

		if (event.wheel !== null) {
			list?.setHoverItem(null);
			if (overContent) {
				list?.handleWheelAt(event.wheel, contentLine, innerCol);
			}
			return true;
		}

		if (event.motion) {
			const hovered = overTabs ? this.#tabBar.tabAt(tabLine, innerCol) : undefined;
			this.#tabBar.setHoverTab(hovered && !hovered.muted ? hovered.id : null);
			// hoverTest: never light up pane rows while the pointer is on the
			// sidebar — only rows the pointer is actually on.
			this.#hoverPoint = { row: event.row, col: innerCol };
			list?.setHoverItem(overContent ? (list.hoverTest(contentLine, innerCol) ?? null) : null);
			return true;
		}
		if (!event.leftClick) return true;
		list?.setHoverItem(null);
		if (event.row === this.#scopeRow && inside) {
			this.#scopeSection.handleClick(event.col);
			return true;
		}

		if (overTabs) {
			const tab = this.#tabBar.tabAt(tabLine, innerCol);
			if (tab) this.#tabBar.selectTab(tab.id);
			return true;
		}
		if (overContent && list) {
			const itemId = list.hoverTest(contentLine, innerCol);
			const id = itemId ?? list.hitTest(contentLine, innerCol);
			if (id !== undefined) {
				const wasSelected = list.getSelectedItem()?.id === id;
				list.selectItem(id);
				// Only repeated setting-row clicks activate. Sidebar section clicks navigate.
				if (wasSelected && itemId !== undefined) list.handleInput("\n");
			}
		}
		return true;
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Global search (type-to-search across every tab)
	// ═══════════════════════════════════════════════════════════════════════

	/** Swap the tab content for the global search result list. */
	#startSearch(initialQuery: string): void {
		this.#preSearchTabId = this.#currentTabId;
		// Search indexes this inventory, and Esc keeps the Tools list, so both must agree.
		if (this.#currentTabId === "tools") this.#refreshTools();
		else this.#tools = this.#context.tools?.() ?? [];
		this.#preSearchList = this.#currentList?.navigationSnapshot();
		this.#searchCorpora = null;
		this.#heldSearchScope = undefined;
		this.#search.setValue(initialQuery);
		this.#search.focused = true;
		const list = new SettingsList(
			[],
			10,
			getSettingsListTheme(),
			(id, newValue) => this.#onSearchSettingChange(id, newValue),
			() => this.#endSearch(false),
			{
				layout: "flat",
				typeToSearch: false,
				emptyText: t("settings.selector.no_matches"),
				hint: "",
				externalDescription: true,
			},
		);
		// Keep the footer tab highlight on the tab owning the selected result.
		list.onSelectionChange = item => this.#syncTabBarToSelection(item);
		const currentList = this.#currentList;
		this.#setContent(() => {
			// Empty drafts show the original sectioned list, not all global results.
			this.#currentList = currentList;
			this.#searchList = list;
		});
		this.#setSearchQuery(initialQuery);
	}

	/**
	 * Recompute matches across every settings tab. Results render as one flat
	 * list with a heading row per tab; the footer tab bar reorders to show
	 * matching tabs (with counts) first and the rest muted at the end.
	 */
	#setSearchQuery(query: string): void {
		if (!this.#searchList) return;
		this.#searchList.setHoverItem(null);
		const settings = this.#context.settings;
		if (this.#heldSearchScope === (settings.scope ?? "global") && query === this.#searchQuery) {
			const refreshed: SettingItem[] = [];
			for (const item of this.#searchItems) {
				let next: SettingItem | null | undefined;
				if (item.heading) next = item;
				else if (item.id.startsWith(TOOL_ROW_PREFIX)) {
					const name = item.id.slice(TOOL_ROW_PREFIX.length);
					const tool = this.#tools.find(entry => entry.name === name);
					next = tool && this.#toolItem(tool);
				} else {
					const def = getSettingDef(settings.entries, item.id);
					next = def && this.#defToItem(def);
				}
				if (!next) break;
				refreshed.push(next);
			}
			if (refreshed.length === this.#searchItems.length) {
				this.#searchItems = refreshed;
				this.#searchList.setItems(refreshed);
				return;
			}
		}
		this.#heldSearchScope = undefined;
		this.#searchQuery = query;
		this.#changedCounts.clear();

		const counts = new Map<SettingTab, number>();
		const items: SettingItem[] = [];
		const tabResults: { tab: SettingTab; matched: SettingItem[]; bestScore: number; order: number }[] = [];
		this.#searchFirstMatch.clear();
		let total = 0;
		this.#searchCorpora ??= SETTING_TABS.map(tab => {
			const candidates: SettingItem[] = [];
			if (tab === "tools") candidates.push(...this.#tools.map(tool => this.#toolItem(tool)));
			for (const def of getSettingsForTab(this.#context.settings.entries, tab)) {
				const item = this.#defToItem(def);
				if (item) candidates.push(item);
			}
			return { tab, candidates };
		});
		for (let order = 0; order < this.#searchCorpora.length; order++) {
			const entry = this.#searchCorpora[order]!;
			const tab = entry.tab;
			// Even while the underlying tab is displayed, seed the full count and selection
			// in tab order. Empty queries need neither a fuzzy index nor scored results.
			const ranked =
				query.length === 0
					? undefined
					: (entry.corpus ??= new FuzzyCorpus(entry.candidates, getSettingItemFilterText)).rank(query);
			const matched = ranked ? ranked.map(result => result.item) : entry.candidates;
			counts.set(tab, matched.length);
			if (matched.length === 0) continue;
			total += matched.length;
			tabResults.push({
				tab,
				matched,
				bestScore: ranked?.[0]?.score ?? 0,
				order,
			});
		}

		tabResults.sort((a, b) => a.bestScore - b.bestScore || a.order - b.order);
		for (const result of tabResults) {
			const meta = TAB_METADATA[result.tab];
			items.push({
				id: `__tab:${result.tab}`,
				label: `${theme.symbol(meta.icon)} ${t(`settings.tab.${result.tab}.label`)}`,
				currentValue: "",
				heading: true,
			});
			this.#searchFirstMatch.set(result.tab, result.matched[0]?.id ?? "");
			items.push(...result.matched);
		}

		this.#searchItems = items;
		this.#searchList.setItems(items);
		this.#searchMatchCount = total;
		if (this.#hasSearchResults) {
			this.#tabs = this.#buildSearchTabs(
				counts,
				tabResults.map(result => result.tab),
			);
			this.#tabBar.setTabs(this.#tabs);
			this.#syncTabBarToSelection(this.#searchList.getSelectedItem());
		} else {
			this.#tabs = getSettingsTabs();
			this.#tabBar.setTabs(this.#tabs, this.#preSearchTabId);
		}
	}

	/**
	 * Leave search mode. With `jumpToSelection`, land on the tab containing
	 * the selected result and keep it selected there — search doubles as
	 * navigation. Otherwise restore the pre-search tab.
	 */
	#endSearch(jumpToSelection: boolean): void {
		if (!this.#searchList) return;
		const selected = jumpToSelection ? this.#searchList.getSelectedItem() : undefined;
		const targetTab = (selected && settingItemTab(selected, this.#context.settings.entries)) ?? this.#preSearchTabId;
		const previousList = this.#preSearchList;
		this.#preSearchList = undefined;

		this.#searchQuery = "";
		this.#search.setValue("");
		this.#search.focused = false;
		this.#searchCorpora = null;
		this.#searchItems = [];
		this.#heldSearchScope = undefined;
		this.#searchFirstMatch.clear();
		this.#searchMatchCount = 0;
		this.#tabs = getSettingsTabs();
		this.#tabBar.setTabs(this.#tabs, targetTab);
		// Every change made while searching refreshes the underlying list in place
		// (#refreshItems), so Esc back to it can keep it instead of rebuilding the tab.
		const keptList = !jumpToSelection && previousList && targetTab === this.#currentTabId ? this.#currentList : null;
		if (keptList) {
			this.#setContent(() => {
				this.#currentList = keptList;
			});
			keptList.setHoverItem(null);
		} else {
			this.#switchToTab(targetTab);
		}
		if (!jumpToSelection && previousList) this.#currentList?.restoreNavigation(previousList);
		if (selected) {
			this.#currentList?.selectItem(selected.id);
		}
	}

	/** Matching tabs first (counts attached), ordered by best result score; the rest stay muted at the end. */
	#buildSearchTabs(counts: Map<SettingTab, number>, matchedTabOrder: readonly SettingTab[]): Tab[] {
		const matched: Tab[] = [];
		const empty: Tab[] = [];
		const matchedIds = new Set<SettingTab>(matchedTabOrder);
		for (const id of matchedTabOrder) {
			const meta = TAB_METADATA[id];
			const icon = theme.symbol(meta.icon);
			const count = counts.get(id) ?? 0;
			if (count > 0) {
				matched.push({
					id,
					label: `${icon} ${t(`settings.tab.${id}.label`)} (${count})`,
					short: `${icon} ${count}`,
				});
			}
		}
		for (const id of SETTING_TABS) {
			if (matchedIds.has(id)) continue;
			const meta = TAB_METADATA[id];
			const icon = theme.symbol(meta.icon);
			empty.push({ id, label: `${icon} ${t(`settings.tab.${id}.label`)}`, short: icon, muted: true });
		}
		// Plugins hosts its own UI; it is not part of the schema-backed search.
		empty.push({
			id: "plugins",
			label: `${theme.icon.package} ${t("settings.selector.plugins")}`,
			short: theme.icon.package,
			muted: true,
		});
		return [...matched, ...empty];
	}

	#syncTabBarToSelection(item: SettingItem | undefined): void {
		if (!this.#hasSearchResults || !item) return;
		const tab = settingItemTab(item, this.#context.settings.entries);
		if (tab) this.#tabBar.setActiveById(tab);
	}

	/** Value-change dispatch for the search result list (any tab's setting). */
	#onSearchSettingChange(path: string, newValue: string): void {
		const def = getSettingDef(this.#context.settings.entries, path);
		if (!def) return;
		if (def.type === "boolean") {
			const boolValue = newValue === "true";
			this.#context.settings.set(path, boolValue);
			this.#callbacks.onChange(path, boolValue);
		} else if (def.type === "enum") {
			this.#context.settings.set(path, newValue);
			this.#callbacks.onChange(path, newValue);
		}
		// Submenu/text types already persisted inside their own done callbacks.
		if (def.tab === "appearance") {
			this.#triggerStatusLinePreview();
		}
		// Values feed the searchable text and condition gates may have flipped: recompute
		// results in place (selection is preserved by item id) and the underlying tab.
		this.#refreshItems();
	}

	/**
	 * Convert a setting definition to a SettingItem for the UI.
	 */
	#defToItem(def: SettingDef): SettingItem | null {
		// Check condition: applies to every variant — booleans, enums, submenus, text inputs.
		if (def.condition && !def.condition()) {
			return null;
		}

		const settings = this.#context.settings;
		const currentValue = settings.get(def.path);
		const resolution = settings.resolve?.(def.path);
		const source = resolution?.source;
		const changed = resolution ? source !== undefined : this.#differsFromDefault(def, currentValue);
		const valueSymbol = source !== undefined && source !== settings.scope ? (`scope.${source}` as const) : undefined;
		const item = {
			id: def.path,
			label: `${def.label}${provenanceSuffix(def.provenance)}`,
			description: def.description,
			warning:
				[def.warning, this.#editingSetting?.path === def.path ? this.#getReloadConflict() : undefined]
					.filter(Boolean)
					.join("\n") || undefined,
			changed,
			scopedValue: resolution !== undefined,
			valueSymbol,
			defaultLabel: changed ? this.#defaultLabel(def) : undefined,
		};
		const editor = personaEditorFor(def.path);
		if (editor) {
			const effective = this.#callbacks.personaSelection?.(editor);
			const value = String(currentValue ?? "");
			const summary = !effective
				? value
				: effective.fallback
					? (value === effective.configured ? "" : `${value} · `) +
						t("settings.selector.persona_fallback", {
							configured: effective.configured,
							source: effective.source,
							reason: t(`settings.selector.persona_${effective.fallback}`),
							effective: effective.effective,
						})
					: effective.effective === value
						? t("settings.selector.persona_effective", { value, source: effective.source })
						: t("settings.selector.persona_shadowed", {
								value,
								effective: effective.effective,
								source: effective.source,
							});
			return {
				...item,
				description: effective?.fallback ? `${def.description}\n${summary}` : item.description,
				currentValue: t("settings.selector.persona_link", { value: summary }),
				openLink: () => this.#openPersonaEditor(editor),
			};
		}
		const localized = getLocale() !== "en";

		switch (def.type) {
			case "boolean":
				return {
					...item,
					currentValue: currentValue ? "true" : "false",
					values: ["true", "false"],
					valueLabel: localized
						? value => t(value === "true" ? "settings.selector.boolean.true" : "settings.selector.boolean.false")
						: undefined,
				};

			case "enum": {
				const options = localized ? enumOptions(def) : undefined;
				return {
					...item,
					currentValue: String(currentValue ?? ""),
					values: [...def.values],
					valueLabel: options
						? value => options.find(option => option.value === value)?.label ?? value
						: undefined,
					menu: (cv, done) =>
						this.#editSetting(def.path, done, (finish, canWrite) =>
							createSettingsSelectField(
								def.label,
								def.description,
								options ?? enumOptions(def),
								cv,
								value => {
									if (canWrite()) finish(value);
								},
								() => finish(),
							),
						),
				};
			}

			case "submenu": {
				const options = localized ? this.#submenuOptions(def) : undefined;
				return {
					...item,
					currentValue: this.#getSubmenuCurrentValue(def.path, currentValue),
					valueLabel: options
						? value => options.find(option => option.value === value)?.label ?? value
						: undefined,
					submenu: (cv, done) =>
						this.#editSetting(def.path, done, (finish, canWrite) =>
							this.#createSubmenu(def, cv, finish, canWrite),
						),
				};
			}

			case "text":
				return {
					...item,
					currentValue: this.#formatTextInputValue(def, currentValue),
					submenu: (_cv, done) =>
						this.#editSetting(def.path, done, (finish, canWrite) => this.#createTextInput(def, finish, canWrite)),
				};

			case "providerLimits":
				return {
					...item,
					currentValue: this.#formatProviderLimitsValue(currentValue),
					submenu: (_cv, done) =>
						this.#editSetting(def.path, done, (finish, canWrite) =>
							this.#createProviderLimitsInput(finish, canWrite),
						),
				};

			case "multiselect":
				return {
					...item,
					currentValue: this.#formatMultiSelectValue(def, currentValue),
					submenu: (_cv, done) =>
						this.#editSetting(def.path, done, (finish, canWrite) =>
							this.#createMultiSelect(def, finish, canWrite),
						),
				};
		}
	}

	#differsFromDefault(def: SettingDef, currentValue: unknown): boolean {
		const defaultValue: unknown = def.defaultValue;
		if (Array.isArray(currentValue) && Array.isArray(defaultValue)) {
			return (
				currentValue.length !== defaultValue.length ||
				currentValue.some((entry, index) => entry !== defaultValue[index])
			);
		}
		return !Object.is(currentValue, defaultValue);
	}

	#getSubmenuCurrentValue(path: string, value: unknown): string {
		const rawValue = String(value ?? "");
		const def = getSettingDef(this.#context.settings.entries, path);
		if (
			def?.schemaType === "number" &&
			def.type === "submenu" &&
			(rawValue === "-1" || rawValue === "") &&
			def.options.some(option => option.value === "default")
		)
			return "default";
		// A stored value can name a choice that is gone: one an extension offered, or one typed into the settings file.
		return this.#context.runtimeOptions?.has(path) ? sanitizeDisplaySingleLine(rawValue) : rawValue;
	}

	/** A submenu's choices: the declared ones, the runtime ones (thinking levels, themes, composer shapes), or the host's `runtimeOptions`. */
	#submenuOptions(def: SettingDef & { type: "submenu" }): readonly SubmenuOption[] {
		if (def.path === "defaultThinkingLevel") {
			// Prepend `auto`; the rest are the model's runtime-supported efforts.
			const levels: ConfiguredThinkingLevel[] = [AUTO_THINKING, ...this.#context.availableThinkingLevels];
			return levels.map(
				level =>
					def.options.find(o => o.value === level) ??
					localizeSettingOption(def.path, { value: level, label: level }),
			);
		}
		if (def.path === "theme.dark" || def.path === "theme.light") {
			return this.#context.availableThemes.map(t => ({ value: t, label: t }));
		}
		if (def.path === "composer.shape") return getComposerShapeOptions();
		// The host's choices can come from extensions.
		const options =
			this.#context.runtimeOptions?.get(def.path)?.map(option => ({
				value: option.value,
				label: sanitizeDisplaySingleLine(option.label),
				description: sanitizeDisplayLineField(option.description),
			})) ?? def.options;
		if (def.customInput)
			return [
				{
					value: CUSTOM_NUMBER_OPTION,
					label: t("settings.selector.custom.label"),
					description: t("settings.selector.custom.description"),
				},
				...options,
			];
		return options;
	}

	/**
	 * Create a submenu for a submenu-type setting.
	 */
	#createSubmenu(
		def: SettingDef & { type: "submenu" },
		currentValue: string,
		done: (value?: string) => void,
		canWrite: () => boolean,
	): Component {
		if (def.customInput) {
			return new NumericSettingsField(
				def,
				this.#submenuOptions(def),
				currentValue,
				value => {
					if (!canWrite()) return;
					if (value === "") this.#context.settings.unset(def.path);
					else this.#setSettingValue(def.path, value);
					this.#callbacks.onChange(def.path, this.#context.settings.get(def.path));
					done(this.#getSubmenuCurrentValue(def.path, this.#context.settings.get(def.path)));
				},
				() => done(),
				this.#context.requestRender,
			);
		}
		const options = this.#submenuOptions(def);
		// Preview handlers
		let onPreview: ((value: string) => void | Promise<void>) | undefined;
		let onPreviewCancel: (() => void) | undefined;
		let footer: Component | undefined;

		const activeThemeBeforePreview = getCurrentThemeName() ?? currentValue;
		if (def.path === "theme.dark" || def.path === "theme.light") {
			onPreview = value => {
				if (!this.#context.settings.details?.(def.path).shadowed) return this.#callbacks.onThemePreview?.(value);
			};
			onPreviewCancel = () => {
				this.#callbacks.onThemePreview?.(activeThemeBeforePreview);
			};
		} else if (def.path === "statusLine.preset") {
			onPreview = value => {
				const presetDef = getPreset(
					value as "default" | "minimal" | "compact" | "full" | "nerd" | "ascii" | "custom",
				);
				this.#callbacks.onStatusLinePreview?.({
					preset: value as StatusLinePreset,
					leftSegments: presetDef.leftSegments,
					rightSegments: presetDef.rightSegments,
					separator: presetDef.separator,
				});
			};
			onPreviewCancel = () => {
				const currentPreset = this.#context.settings.get("statusLine.preset") as StatusLinePreset;
				const presetDef = getPreset(currentPreset);
				this.#callbacks.onStatusLinePreview?.({
					preset: currentPreset,
					leftSegments: presetDef.leftSegments,
					rightSegments: presetDef.rightSegments,
					separator: presetDef.separator,
				});
			};
		} else if (def.path === "statusLine.separator") {
			onPreview = value => {
				this.#callbacks.onStatusLinePreview?.({ separator: value as StatusLineSeparatorStyle });
			};
			onPreviewCancel = () => {
				const separator = this.#context.settings.get("statusLine.separator") as StatusLineSeparatorStyle;
				this.#callbacks.onStatusLinePreview?.({ separator });
			};
		} else if (def.path === "statusLine.contextLine") {
			onPreview = value => {
				this.#callbacks.onStatusLinePreview?.({ contextLine: value as ContextLineMode });
			};
			onPreviewCancel = () => {
				this.#callbacks.onStatusLinePreview?.({
					contextLine: this.#context.settings.get("statusLine.contextLine") as ContextLineMode,
				});
			};
		} else if (def.path === "snapcompact.shape") {
			const shapePreview = new SnapcompactShapePreview(currentValue, {
				model: this.#context.model,
				imageBudget: this.#context.imageBudget,
				requestRender: this.#context.requestRender,
			});
			onPreview = value => shapePreview.setValue(value);
			footer = shapePreview;
		} else if (def.path === "composer.shape") {
			const shapePreview = new ComposerShapePreview(String(currentValue ?? "band"), {
				requestRender: this.#context.requestRender,
				status: this.#context.composerPreviewStatus,
			});
			onPreview = value => shapePreview.setValue(value);
			footer = shapePreview;
		}
		// Provide status line preview for theme selection
		const isThemeSetting = def.path === "theme.dark" || def.path === "theme.light";
		const getPreview = isThemeSetting ? this.#callbacks.getStatusLinePreview : undefined;

		return createSettingsSelectField(
			def.label,
			def.description,
			options,
			currentValue,
			value => {
				if (!canWrite()) return;
				this.#setSettingValue(def.path, value);
				this.#callbacks.onChange(def.path, value);
				done(value);
			},
			() => {
				onPreviewCancel?.();
				done();
			},
			onPreview,
			getPreview,
			footer,
			this.#context.requestRender,
			isThemeSetting ? themePickerOptions(def.label, String(currentValue)) : undefined,
			onPreviewCancel,
		);
	}

	/**
	 * Create a text input submenu for a string or structured setting.
	 */
	#createTextInput(
		def: SettingDef & { type: "text" },
		done: (value?: string) => void,
		canWrite: () => boolean,
	): Component {
		return createSettingsTextField(
			def.label,
			def.description,
			this.#formatTextInputEditValue(def.path, this.#getSettingEditValue(def.path)),
			def.secret,
			value => {
				if (!canWrite()) return;
				// An empty field removes the persisted value so the setting inherits again.
				if (value === "") this.#context.settings.unset(def.path);
				else this.#setSettingValue(def.path, value);
				const current = this.#context.settings.get(def.path);
				this.#callbacks.onChange(def.path, current);
				done(this.#formatTextInputValue(def, current));
			},
			() => done(),
			this.#context.requestRender,
		);
	}

	#createProviderLimitsInput(done: (value?: string) => void, canWrite: () => boolean): Container {
		return new ProviderLimitsSubmenu(
			this.#context.settings,
			this.#context.providers,
			value => {
				this.#callbacks.onChange("providers.maxInFlightRequests", value);
				done(this.#formatProviderLimitsValue(value));
			},
			() => done(),
			canWrite,
			this.#context.requestRender,
		);
	}

	#formatProviderLimitsValue(value: unknown): string {
		const limits = this.#context.settings.normalizeProviderLimits(value);
		const entries = Object.entries(limits).sort(([a], [b]) => a.localeCompare(b));
		if (entries.length === 0) return t("settings.selector.unlimited");
		return entries.map(([provider, limit]) => `${provider}: ${limit}`).join(", ");
	}

	#createMultiSelect(
		def: SettingDef & { type: "multiselect" },
		done: (value?: string) => void,
		canWrite: () => boolean,
	): Container {
		const current: unknown = this.#context.settings.get(def.path);
		const initial = Array.isArray(current)
			? current.filter((entry): entry is string => typeof entry === "string")
			: [];
		return new MultiSelectSubmenu(
			def.label,
			def.description,
			def.options,
			initial,
			def.ordered,
			value => {
				if (!canWrite()) return;
				this.#context.settings.set(def.path, value);
				this.#callbacks.onChange(def.path, value);
			},
			() => done(this.#formatMultiSelectValue(def, this.#context.settings.get(def.path))),
		);
	}

	#formatMultiSelectValue(def: SettingDef & { type: "multiselect" }, value: unknown): string {
		const { options } = def;
		const labels = Array.isArray(value)
			? value.flatMap(entry => {
					if (typeof entry !== "string") return [];
					const option = options.find(candidate => candidate.value === entry);
					return option ? [option.label] : [];
				})
			: [];
		if (labels.length === 0)
			return t(def.ordered ? "settings.selector.multiselect.default" : "settings.selector.multiselect.none");
		return def.ordered ? labels.join(" → ") : labels.join(", ");
	}

	#formatTextInputValue(def: SettingDef & { type: "text" }, value: unknown): string {
		if (def.secret) return value ? "••••••••" : "";
		return this.#formatTextInputEditValue(def.path, value);
	}

	#formatTextInputEditValue(_path: string, value: unknown): string {
		if (value === undefined || value === null) return "";
		if (typeof value === "object") return JSON.stringify(value);
		return String(value);
	}

	/**
	 * Set a setting value, handling type conversion.
	 */
	#setSettingValue(path: string, value: string): void {
		const currentValue = this.#context.settings.get(path);
		const schemaType = getSettingDef(this.#context.settings.entries, path)?.schemaType;
		if (schemaType === "number") {
			this.#context.settings.set(path, value === "default" ? -1 : Number(value));
		} else if (schemaType === "array") {
			let parsed: unknown;
			try {
				parsed = JSON.parse(value);
			} catch {
				throw new Error(t("settings.selector.invalid_array", { path }));
			}
			if (!Array.isArray(parsed)) throw new Error(t("settings.selector.invalid_array", { path }));
			this.#context.settings.set(path, parsed);
		} else if (schemaType === "record") {
			let parsed: unknown;
			try {
				parsed = JSON.parse(value || "{}");
			} catch {
				throw new Error(t("settings.selector.invalid_record", { path }));
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error(t("settings.selector.invalid_record", { path }));
			}
			if (path === "providers.maxInFlightRequests") {
				parsed = this.#context.settings.validateProviderLimits(parsed);
			}
			this.#context.settings.set(path, parsed);
		} else if (typeof currentValue === "number") {
			this.#context.settings.set(path, Number(value));
		} else if (typeof currentValue === "boolean") {
			this.#context.settings.set(path, value === "true");
		} else {
			this.#context.settings.set(path, value);
		}
	}

	/**
	 * Show a settings tab using definitions.
	 */
	#showSettingsTab(tabId: SettingTab): void {
		if (tabId === "tools") this.#tools = this.#context.tools?.() ?? [];
		const defs = getSettingsForTab(this.#context.settings.entries, tabId);

		const items = this.#buildItemsForDefs(defs);
		// Mirror SettingsList's section detection (leading ungrouped items form
		// an implicit section) so the footer hint only advertises PgUp/PgDn
		// when the jump actually changes sections.
		const sectionCount = items.filter(item => item.heading).length + (items.length > 0 && !items[0].heading ? 1 : 0);
		this.#hasSectionJump = sectionCount >= 2;

		this.#currentList = new SettingsList(
			items,
			10,
			getSettingsListTheme(),
			(id, newValue) => {
				const def = defs.find(d => d.path === id);
				if (!def) return;

				const path = def.path;

				if (def.type === "boolean") {
					const boolValue = newValue === "true";
					this.#context.settings.set(path, boolValue);
					this.#callbacks.onChange(path, boolValue);

					if (tabId === "appearance") {
						this.#triggerStatusLinePreview();
					}
				} else if (def.type === "enum") {
					this.#context.settings.set(path, newValue);
					this.#callbacks.onChange(path, newValue);
				}
				// Submenu/text types already persisted the value inside their own
				// done callbacks before SettingsList re-dispatches here. Re-run the
				// definition-to-item mapping so condition-gated settings (e.g. the
				// Hindsight cluster guarded by memory.backend) appear/disappear
				// immediately instead of waiting for the next tab switch.
				this.#refreshCurrentTabItems(getSettingsForTab(this.#context.settings.entries, tabId));
			},
			() => this.#requestClose(),
			// The selector owns type-to-search and the footer hint; pin the
			// split sidebar width so the divider never jumps between tabs.
			{ typeToSearch: false, hint: "", sidebarWidth: this.#sidebarWidth, externalDescription: true },
		);
	}

	/**
	 * Map a definition list to UI items, dropping any whose condition is false.
	 * Inserts a heading row whenever the (group-sorted) definition list crosses
	 * into a new group; groups whose items are all condition-hidden emit none.
	 */
	#buildItemsForDefs(defs: SettingDef[]): SettingItem[] {
		this.#changedCounts.clear();
		const items: SettingItem[] = [];
		if (this.#currentTabId === "tools") {
			for (const group of TOOL_GROUPS) {
				const available = group === TOOL_GROUPS[0];
				const rows = this.#tools.filter(tool => tool.available === available);
				if (rows.length === 0) continue;
				items.push({ id: `__heading:${group}`, label: this.#groupLabel(group), currentValue: "", heading: true });
				for (const tool of rows) items.push(this.#toolItem(tool));
			}
		}
		let lastGroup: string | undefined;
		for (const def of defs) {
			const item = this.#defToItem(def);
			if (!item) continue;
			if (def.group && def.group !== lastGroup) {
				items.push({
					id: `__heading:${def.group}`,
					label: settingsGroupLabel(def.group),
					currentValue: "",
					heading: true,
				});
				lastGroup = def.group;
			}
			items.push(item);
		}
		return items;
	}

	#groupLabel(group: string): string {
		return (
			settingsGroupLabel(group) +
			(TOOL_GROUPS.some(candidate => candidate === group)
				? uiProvenanceSuffix("features", "settings-tool-catalogue", true)
				: "")
		);
	}

	#toolItem(tool: SettingsToolEntry): SettingItem {
		const def = getSettingDef(this.#context.settings.entries, tool.setting);
		const target = def && (!def.condition || def.condition()) ? def : undefined;
		const destination =
			target &&
			[t(`settings.tab.${target.tab}.label`), target.group && settingsGroupLabel(target.group), target.label]
				.filter(Boolean)
				.join(" › ");
		return {
			id: TOOL_ROW_PREFIX + tool.name,
			label: plainLine(tool.name),
			currentValue: tool.status,
			description: [
				destination && t("settings.tools.link", { confirm: editorKey("tui.select.confirm"), destination }),
				plainLine(tool.description),
			]
				.filter(Boolean)
				.join("\n"),
			muted: !tool.available,
			openLink: target && (() => this.#followToolSetting(target)),
		};
	}

	#followToolSetting(def: SettingDef): void {
		const before = this.navigationSnapshot();
		if (this.#searchList) this.#endSearch(false);
		this.#tabBar.selectTab(def.tab);
		this.#currentList?.selectItem(def.path);
		if (!this.#restoringNavigation) this.onNavigationVisit?.(`${def.tab}:${def.path}`, before);
	}

	/** The session can register or re-route tools while Settings is open, e.g. deferred MCP. */
	#refreshTools(): void {
		if (!this.#context.tools || (this.#currentTabId !== "tools" && !this.#searchList)) return;
		const next = this.#context.tools();
		if (
			next.length === this.#tools.length &&
			next.every((tool, i) => {
				const previous = this.#tools[i]!;
				return (
					tool.name === previous.name &&
					tool.available === previous.available &&
					tool.status === previous.status &&
					tool.description === previous.description &&
					tool.setting === previous.setting
				);
			})
		)
			return;
		this.#tools = next;
		this.#refreshItems();
	}

	/** Re-evaluate condition gates against the current settings and refresh the active list. */
	#refreshCurrentTabItems(defs: SettingDef[]): void {
		if (this.#currentTabId === "plugins" || !this.#currentList) return;
		this.#currentList.setItems(this.#buildItemsForDefs(defs));
	}

	/**
	 * Get the status line preview string.
	 */
	#getStatusPreviewString(): string {
		if (this.#callbacks.getStatusLinePreview) {
			return this.#callbacks.getStatusLinePreview();
		}
		return theme.fg("dim", t("settings.selector.preview_unavailable"));
	}

	/**
	 * Trigger status line preview with current settings.
	 */
	#triggerStatusLinePreview(): void {
		const statusLineSettings: StatusLinePreviewSettings = {
			preset: this.#context.settings.get("statusLine.preset") as StatusLinePreset,
			leftSegments: this.#context.settings.get("statusLine.leftSegments") as StatusLineSegmentId[],
			rightSegments: this.#context.settings.get("statusLine.rightSegments") as StatusLineSegmentId[],
			separator: this.#context.settings.get("statusLine.separator") as StatusLineSeparatorStyle,
			sessionAccent: this.#context.settings.get("statusLine.sessionAccent") as boolean,
			transparent: this.#context.settings.get("statusLine.transparent") as boolean,
		};
		this.#callbacks.onStatusLinePreview?.(statusLineSettings);
	}

	#showPluginsTab(): void {
		this.#pluginComponent = new PluginSettingsComponent(this.#context.plugins, {
			onClose: () => this.#requestClose(),
			onPluginChanged: () => this.#callbacks.onPluginsChanged?.(),
			onPendingWrite: delta => {
				this.#pendingPluginWrites += delta;
			},
			requestRender: this.#context.requestRender,
		});
	}

	handleInput(data: string): void {
		if (this.#personaPage) {
			const page = this.#personaPage;
			if (page.component) page.component.handleInput?.(data);
			else {
				const action = this.#menuKeys.read(data);
				if (action && action !== "pending" && action.kind === "cancel") {
					this.#personaFeedback = undefined;
					page.close();
				}
			}
			return;
		}
		if (this.#detailPage) {
			if (getKeybindings().matches(data, "tui.select.cancel") || matchesKey(data, DETAILS_KEY)) this.#closeDetails();
			else if (data.startsWith("\x1b[<")) {
				routeSgrMouseInput(data, event => {
					if (event.wheel !== null) this.#detailScroll.scroll(event.wheel);
					return true;
				});
			} else this.#detailScroll.handleScrollKey(data);
			return;
		}
		this.#personaFeedback = undefined;
		this.#historyFeedback = undefined;
		if (this.#help.open && this.#help.handleInput(data)) return;
		// SGR mouse reports (the fullscreen overlay enables tracking).
		if (data.startsWith("\x1b[<")) {
			this.#menuKeys.reset();
			this.#handleMouse(data);
			return;
		}
		const activeList = this.#displayList;
		if (activeList?.hasOpenSubmenu() || activeList?.filterFocused) {
			this.#menuKeys.reset();
			activeList.handleInput(data);
			return;
		}
		if (this.#pluginComponent && (this.#pluginComponent.filterFocused || this.#pluginComponent.hasOpenSubmenu)) {
			this.#menuKeys.reset();
			this.#pluginComponent.handleInput(data);
			return;
		}
		// Full details can be opened from a hover without moving the cursor.
		if (matchesKey(data, DETAILS_KEY)) {
			this.#openDetails(this.#inspectedItem(true));
			return;
		}
		this.#displayList?.setHoverItem(null);
		if (this.#scopeSection.handleInput(data)) return;
		if (!this.#search.focused && this.#help.handleInput(data)) return;
		if (matchesKey(data, "ctrl+g") && !this.#menuKeys.read(data) && this.#callbacks.onOpenConfigFile) {
			if (!this.#pendingOperationReason()) {
				this.#externalEditPending = true;
				void this.#callbacks.onOpenConfigFile().finally(() => {
					this.#externalEditPending = false;
					this.#refreshItems();
					this.#context.requestRender?.();
				});
				this.#context.requestRender?.();
			}
			return;
		}
		if (this.#searchList && this.#search.focused) {
			this.#menuKeys.reset();
			this.#handleSearchModeInput(data, this.#searchList);
			return;
		}
		if (matchesKey(data, "f6") && this.#callbacks.onApply) {
			if (!this.#pendingOperationReason()) {
				this.#applyPending = true;
				this.#applyFeedback = t("settings.selector.applying");
				void this.#callbacks
					.onApply(this.#context.settings.scope ?? "global")
					.then(message => {
						this.#applyFeedback = message;
					})
					.catch((error: unknown) => {
						this.#applyFeedback = t("settings.selector.apply_failed", {
							error: error instanceof Error ? error.message : String(error),
						});
					})
					.finally(() => {
						this.#applyPending = false;
						this.#refreshReloadedSettings();
					});
				this.#context.requestRender?.();
			}
			return;
		}

		const vimPrefix = this.#menuKeys.pending;
		const action = this.#menuKeys.read(data);
		if (action === "pending") return;
		if (!action && !vimPrefix && matchesKey(data, "backspace") && this.#context.settings.resolve) {
			const list = this.#displayList;
			if (list && !list.sectionFocused) {
				const item = list.getSelectedItem();
				const def = item && getSettingDef(this.#context.settings.entries, item.id);
				if (def) this.#unsetSetting(def, list);
			}
			return;
		}
		if (action?.kind === "context") {
			if (this.#currentList?.hasSectionFocusTargets()) this.#currentList.toggleSectionFocus();
			else if (action.delta > 0) this.#tabBar.nextTab();
			else this.#tabBar.prevTab();
			return;
		}
		if (action?.kind === "horizontal") {
			if (this.#pluginComponent && !this.#pluginComponent.atRoot) this.#pluginComponent.handleNavigation(action);
			else if (action.delta > 0) this.#tabBar.nextTab();
			else this.#tabBar.prevTab();
			return;
		}
		if (action?.kind === "search" && this.#currentTabId !== "plugins") {
			if (this.#searchList) {
				this.#preDraftList = this.#searchList.navigationSnapshot();
				this.#search.focused = true;
			} else this.#startSearch(this.#searchQuery);
			return;
		}
		if (activeList) {
			if (action) activeList.handleNavigation(action);
			else activeList.handleInput(data);
		} else if (this.#pluginComponent) {
			if (action) this.#pluginComponent.handleNavigation(action);
			else this.#pluginComponent.handleInput(data);
		}
	}

	#handleSearchModeInput(data: string, list: SettingsList): void {
		const hadPattern = this.#search.value.length > 0;
		const field = this.#search.handleInput(data);
		if (field !== "pass") {
			this.#menuKeys.reset();
			if (field === "exited" && !this.#search.query) {
				this.#endSearch(false);
				return;
			}
			if (this.#search.query !== this.#searchQuery || hadPattern !== this.#search.value.length > 0)
				this.#setSearchQuery(this.#search.query);
			if (field === "exited") this.#finishSearchDraft(matchesKey(data, "escape"));
			return;
		}
		const action = this.#menuKeys.read(data);
		if (action === "pending") return;
		if (action?.kind === "context") {
			if (action.delta > 0) this.#tabBar.nextTab();
			else this.#tabBar.prevTab();
			return;
		}
		if (action?.kind === "horizontal") {
			if (action.delta > 0) this.#tabBar.nextTab();
			else this.#tabBar.prevTab();
			return;
		}
		if (action) list.handleNavigation(action);
		else list.handleInput(data);
	}

	#finishSearchDraft(cancelled: boolean): void {
		const previous = this.#preDraftList;
		this.#preDraftList = undefined;
		if (cancelled && previous && this.#searchList) {
			this.#searchList.restoreNavigation(previous);
			this.#syncTabBarToSelection(this.#searchList.getSelectedItem());
		}
	}

	/** A credential editor is open: its value is never snapshotted and it holds history until closed. */
	#secretSubmenuOpen(list: SettingsList | null | undefined): boolean {
		const submenuId = list?.openSubmenu?.id;
		if (submenuId === undefined) return false;
		const def = getSettingDef(this.#context.settings.entries, submenuId);
		return def?.type === "text" && def.secret;
	}

	get blocksMenuHistory(): boolean {
		const list = this.#displayList;
		return (
			this.#personaPage !== undefined ||
			this.#externalEditPending ||
			this.#applyPending ||
			this.#detailPage !== undefined ||
			list?.blocksMenuHistory === true ||
			this.#pendingPluginWrites > 0 ||
			this.#pluginComponent?.blocksMenuHistory === true ||
			this.#secretSubmenuOpen(list)
		);
	}

	#pendingOperationReason(): string | undefined {
		if (this.#applyPending) return t("settings.selector.applying");
		if (this.#externalEditPending) return t("settings.selector.external_edit_pending");
	}

	#requestClose(): void {
		const reason = this.#pendingOperationReason();
		if (reason) this.onMenuHistoryBlocked(reason);
		else this.#callbacks.onCancel();
	}

	onMenuHistoryBlocked(reason: string): void {
		// Pending operations carry their own live notice, so completion replaces
		// it rather than leaving an old history failure in the footer.
		if (!this.#pendingOperationReason()) this.#historyFeedback = reason;
		this.#context.requestRender?.();
	}

	menuHistoryBlockedReason(snapshot: unknown): string | undefined {
		const pending = this.#pendingOperationReason();
		if (pending) return pending;
		if (this.blocksMenuHistory) return t("overlaysModel.controller.menu.finish_prompt");
		if (!this.#displayList?.hasOpenSubmenu()) return;
		if (
			snapshot &&
			typeof snapshot === "object" &&
			"scope" in snapshot &&
			snapshot.scope !== this.#context.settings.scope
		)
			return t("overlaysModel.controller.menu.finish_prompt");
	}
	navigationSnapshot(): unknown {
		const list = this.#displayList;
		let listSnapshot = list?.navigationSnapshot();
		if (this.#secretSubmenuOpen(list) && typeof listSnapshot === "object" && listSnapshot !== null) {
			listSnapshot = { ...listSnapshot, submenu: undefined };
		}
		return {
			tab: this.#currentTabId,
			scope: this.#context.settings.scope,
			preSearchTab: this.#preSearchTabId,
			preSearchList: this.#preSearchList,
			preDraftList: this.#preDraftList,
			searching: this.#searchList !== null,
			query: this.#searchQuery,
			search: this.#search.navigationSnapshot(),
			searchFocused: this.#search.focused,
			searchCursor: this.#search.input.getCursor(),
			list: listSnapshot,
			plugin: isMenuHistoryParticipant(this.#pluginComponent)
				? this.#pluginComponent.navigationSnapshot()
				: undefined,
		};
	}

	leaveMenu(): void {
		const list = this.#displayList;
		this.#search.focused = false;
		if (this.#searchList && this.#search.query !== this.#searchQuery) this.#setSearchQuery(this.#search.query);
		this.#finishSearchDraft(true);
		list?.leaveMenu();
		this.#editingSetting = undefined;
		if (isMenuHistoryLeaver(this.#pluginComponent)) this.#pluginComponent.leaveMenu();
	}

	restoreNavigation(snapshot: unknown): void {
		this.#menuKeys.reset();
		if (typeof snapshot !== "object" || snapshot === null) return;
		if (this.blocksMenuHistory || this.menuHistoryBlockedReason(snapshot)) return;
		const state = snapshot as {
			tab?: string;
			scope?: SettingsFileScope;
			preSearchTab?: string;
			preSearchList?: SettingsListNavigationState;
			preDraftList?: SettingsListNavigationState;
			searching?: boolean;
			query?: string;
			search?: unknown;
			searchFocused?: boolean;
			searchCursor?: number;
			list?: unknown;
			plugin?: unknown;
		};
		if (!this.#tabs.some(tab => tab.id === state.tab)) return;
		this.leaveMenu();
		const scope = SETTINGS_FILE_SCOPES.find(value => value === state.scope);
		if (scope !== undefined) this.#context.settings.selectScope?.(scope);
		this.#restoringNavigation = true;
		try {
			const tab = state.tab as SettingTab | "plugins";
			this.#tabs = getSettingsTabs();
			this.#tabBar.setTabs(this.#tabs, tab);
			this.#switchToTab(tab);
			if (state.searching) {
				this.#startSearch(state.query ?? "");
				if (typeof state.preSearchTab === "string")
					this.#preSearchTabId = state.preSearchTab as SettingTab | "plugins";
				if (state.preSearchList !== undefined) this.#preSearchList = state.preSearchList;
				this.#preDraftList = state.preDraftList;
				this.#search.focused = state.searchFocused === true;
				if (typeof state.searchCursor === "number") this.#search.input.setCursor(state.searchCursor);
				if (state.search !== undefined) this.#search.restoreNavigation(state.search);
			}
			this.#displayList?.restoreNavigation(state.list);
			if (isMenuHistoryParticipant(this.#pluginComponent)) this.#pluginComponent.restoreNavigation(state.plugin);
		} finally {
			this.#restoringNavigation = false;
		}
	}

	#wireNavigation(): void {
		for (const list of [this.#currentList, this.#searchList]) {
			if (!list) continue;
			list.onNavigationVisit = (page, previousList) => {
				if (list !== this.#displayList) return;
				if (!this.#restoringNavigation)
					this.onNavigationVisit?.(page ? `${this.#currentTabId}:${page}` : "", {
						...(this.navigationSnapshot() as object),
						list: previousList,
					});
			};
		}
		const plugin = this.#pluginComponent;
		if (isMenuHistoryParticipant(plugin))
			plugin.onNavigationVisit = (page, previousPlugin) => {
				if (plugin !== this.#pluginComponent) return;
				if (!this.#restoringNavigation)
					this.onNavigationVisit?.(page ? `plugins:${page}` : "", {
						...(this.navigationSnapshot() as object),
						plugin: previousPlugin,
					});
			};
	}
}
