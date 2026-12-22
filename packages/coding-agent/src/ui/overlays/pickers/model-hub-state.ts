/**
 * The /models hub's state: a sidebar of scopes (Roles, All models, one entry
 * per provider — signed-out providers too, dimmed) beside either a model list
 * ({@link ModelBrowserState}) or the Roles view, which manages assignments,
 * retry fallback chains, the ctrl+p cycle and presets.
 *
 * Arrow keys belong to one pane (`focus`): the sidebar hops scopes, the list
 * moves rows; Tab flips, ←/→ move between them, typing searches the catalog
 * (provider entries without matches dim and the hop skips them). Picking a
 * model opens a chip strip of the roles it can fill (and fallback chains);
 * assigning a role then offers its thinking levels. A footer name field
 * creates a role, saves a preset or sets a model's compaction limit.
 *
 * Every view reads it reactively through {@link ModelHubState.version}; the
 * terminal look is `styles/pickers/model-hub`, the native tree `model-hub.tsx`.
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { MODEL_KINDS, type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { batch, type KeyEvent, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { errorMessage } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { isValidModelPresetName } from "../../../config/model-presets";
import { formatModelSelectorValue, parseModelString, splitUpstreamRouting } from "../../../config/model-selector";
import { configuredProviderIconValue, ternLogo } from "../../../config/provider-icons";
import {
	providerAccessOff,
	providerDisplayName,
	providerManageUrl,
	providerRequiredScope,
} from "@oh-my-pi/pi-catalog/compat/auth";
import {
	buildSessionModelScope,
	CHAT_MODEL_ROLE_IDS,
	ModelSearchIndex,
	type ModelBrowserItem,
	type ModelRoleLookup,
	type ResolvedModelRoleValue,
	type RoleAssignments,
	scopedRolePool,
} from "../../../modes/view-model/overlays/model-browser";
import { type FrontierChart, frontierChart } from "../../../modes/view-model/overlays/model-frontier";
import type {
	HubEffortSelection,
	HubModelFolder,
	ModelHubCallbacks,
	ModelHubOptions,
	ModelHubRegistry,
	ModelHubSource,
	ModelRoleSelectionScope,
	ScopedModelItem,
} from "../../../modes/view-model/overlays/model-hub";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import { END_SLICE, runSlicedWork, type SlicedWork } from "../../../utils/sliced-work";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { hubGeometry } from "../../styles/pickers/hub-frame";
import { editLine, type LineState } from "../settings/line-edit";
import { glyph, ModelBrowserState, thinkingGlyph } from "./model-browser-state";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { ModelRuleEditor } from "./model-rule-editor";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { ModelOverridesPanel } from "./model-overrides-panel";
import { ModelVariantsPanel } from "./model-variants-panel";
import type { ModelConfigPanel } from "./model-config-list";
import { createModelFolderMatcher, type ModelFolderRules } from "../../../modes/view-model/overlays/model-folder-rules";
import { ModelFolderRulesPanel, type FolderRulesAction } from "./model-folder-rules-panel";
import { FOLDER_ACTIONS, type FolderAction, ModelFolderEditor } from "./model-folder-editor";
import { UndoHistory, VimEditor } from "../../composer/vim-editor";
import { EffortToggle } from "../../../modes/view-model/overlays/effort-toggle";
import {
	assertValidSelectorPattern,
	isGlobSelectorPattern,
	isRegexSelectorPattern,
	matchesSelectorPattern,
} from "../../../config/selector-pattern";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";

/** A Roles-view row: a role, a model/wildcard chain header, a chain entry, or a "+ New …" row. */
export type RolesRow =
	| { kind: "role"; role: string }
	| { kind: "chainKey"; role: string }
	| { kind: "fallback"; role: string; chainIndex: number; selector: string }
	| { kind: "separator" }
	| { kind: "newFallback" }
	| { kind: "newRole" };

/** What the model list is picking for: a role's model, a fallback slot, or a new chain's protected model. */
type AssignTarget =
	| { kind: "role"; role: string }
	| { kind: "fallback"; role: string; index: number | null }
	| { kind: "fallbackKey" };

/** A sidebar scope. */
export interface SidebarEntry {
	readonly id: string;
	readonly kind:
		| "folder"
		| "variants"
		| "overrides"
		| "recent"
		| "newModels"
		| "effort"
		| "context"
		| "roles"
		| "all"
		| "separator"
		| "provider";
	readonly label: string;
	readonly annotation?: string;
	readonly folder?: HubModelFolder;
	readonly providerId?: string;
	readonly locked?: boolean;
	readonly primaryLogin?: boolean;
	readonly oauth?: boolean;
	readonly catalogCount?: number;
}

/** A chip of the footer strip. */
export interface StripChip {
	readonly label: string;
	readonly action: "assign" | "unassign" | "fallback" | "fallbackModel" | "fallbackProvider" | "scope" | "thinking";
	readonly role?: string;
	readonly thinkingLevel?: ConfiguredThinkingLevel;
	readonly scope?: ModelRoleSelectionScope;
}

/** Printable characters inside an authored value are data, even when bound to a command. */
function literalEdit(line: LineState, key: KeyEvent): LineState | undefined {
	const typed = printable(key);
	if (typed === undefined) return editLine(line, key);
	return {
		text: line.text.slice(0, line.cursor) + typed + line.text.slice(line.cursor),
		cursor: line.cursor + typed.length,
	};
}

type HubField = { field: LineState; error?: string; focused?: boolean; history?: UndoHistory; typing?: boolean };

/** The footer strip: chips to pick from, or a name field. */
export type StripState =
	| { kind: "selectorChoice"; target: AssignTarget; chips: StripChip[]; index: number; toggle?: never }
	| {
			kind: "patternEffort";
			selector: string;
			target: { role: string; index: number | null };
			chips: StripChip[];
			index: number;
			initialSelection?: HubEffortSelection;
			toggle?: EffortToggle;
	  }
	| (HubField & { kind: "name"; purpose: "pattern"; target: AssignTarget; previousKey?: string })
	| {
			kind: "role" | "scope" | "thinking";
			item: ModelBrowserItem;
			chips: StripChip[];
			index: number;
			role?: string;
			/** A thinking strip editing a fallback-chain entry instead of a role. */
			fallbackTarget?: { role: string; index: number | null };
			fallbackSelector?: string;
			initialSelection?: HubEffortSelection;
			toggle?: EffortToggle;
			scope?: ModelRoleSelectionScope;
			/** Land back on the Roles view when a scope or thinking strip closes. */
			returnToRoles: boolean;
			/** The thinking level already committed. */
			initialThinkingLevel?: ConfiguredThinkingLevel;
	  }
	| (HubField & {
			kind: "name";
			purpose: "role" | "preset";
			/** Why the last submitted name was refused. */
			error?: string;
	  })
	| (HubField & { kind: "name"; purpose: "roleBudget" | "description"; role: string })
	| (HubField & {
			kind: "name";
			purpose: "compaction";
			model: Model;
			error?: string;
			/** The warning a second Enter on the same `value` accepts. */
			confirm?: { value: string; message: string };
	  });

/** A Roles-view command (keys and action buttons share it). */
export type RolesAction =
	| "budget"
	| "description"
	| "pick"
	| "clear"
	| "fallback"
	| "cycle"
	| "earlier"
	| "later"
	| "new"
	| "thinking"
	| "compaction"
	| "save"
	| "nextPreset"
	| "prevPreset";

/** Letter keys of the Roles view. */
const ROLES_ACTION_KEYS: Readonly<Record<string, RolesAction>> = {
	x: "clear",
	f: "fallback",
	c: "cycle",
	"[": "earlier",
	"]": "later",
	n: "new",
	t: "thinking",
	b: "budget",
	m: "budget",
	D: "description",
	s: "save",
};

export const MODEL_KIND_TABS: ReadonlyArray<"all" | ModelKind> = ["all", ...MODEL_KINDS];
export const ROLE_TABS = ["all", "chat", "kind"] as const;
export type RoleTab = (typeof ROLE_TABS)[number];

/** Kind tab labels. */
export const MODEL_KIND_LABELS: Readonly<Record<"all" | ModelKind, string>> = {
	all: "All",
	chat: "Chat",
	tiny: "Tiny",
	image: "Image",
	tts: "TTS",
	stt: "STT",
	search: "Search",
	judge: "Judge",
	embedding: "Embedding",
	rerank: "Rerank",
	video: "Video",
};

/** Accepted compaction-limit input, shown beside the field. */
export const COMPACTION_INPUT_HINT = "400k base · f400k fixed · 80% · empty resets";
const DEFAULT_PROVIDER_REFRESH_STALENESS_MS = 4 * 60 * 60 * 1000;
/** Accepted role/preset names, shown beside the field. */
export const NAME_INPUT_HINT = "letters, digits, - and _";
const PROVIDER_REFRESH_DEBOUNCE_MS = 120;
const RECENT_LIMIT = 15;
const DAY_MS = 86_400_000;
const DISCOVERY_TIERS = ["provenanceGold", "provenanceSilver", "provenanceBronze"] as const;
const DISCOVERY_DATE = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "short" });
/** Stable key of a Roles-view row (picker item id). */
export function rolesRowKey(row: RolesRow, index: number): string {
	switch (row.kind) {
		case "role":
			return `role:${row.role}`;
		case "chainKey":
			return `chain:${row.role}`;
		case "fallback":
			return `fallback:${row.role}:${row.chainIndex}`;
		case "separator":
			return `sep:${index}`;
		case "newRole":
		case "newFallback":
			return row.kind;
	}
}

/** Whether the compaction field still holds the text its pending warning was raised for. */
export function compactionConfirmPending(strip: Extract<StripState, { purpose: "compaction" }>): boolean {
	return strip.confirm !== undefined && strip.confirm.value === strip.field.text;
}

/** The printable text of a key, when it types one. */
function printable(key: KeyEvent): string | undefined {
	const text = key.text;
	return text !== undefined && text !== "" && !/[\x00-\x1f\x7f]/.test(text) ? text : undefined;
}

function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** The hub state. */
export class ModelHubState {
	readonly source: ModelHubSource;
	readonly registry: ModelHubRegistry;
	readonly callbacks: ModelHubCallbacks;
	readonly browser: ModelBrowserState;
	readonly sessionOnly: boolean;
	readonly #options: ModelHubOptions;
	#taskMode = false;
	/** Bumped on every change a view shows; views read it to follow the state. */
	readonly #version = signal(0);
	readonly #rows: () => number;

	#scopedModels: ReadonlyArray<ScopedModelItem>;
	#roles: RoleAssignments = {};
	readonly #searchIndex = new ModelSearchIndex();
	#availableItems: ModelBrowserItem[] = [];
	#recentItems: ModelBrowserItem[] = [];
	#newModelItems: ModelBrowserItem[] = [];
	#newModelTimer?: NodeJS.Timeout;
	#recentSelectors: ReadonlySet<string> = new Set();
	#candidateItems: ModelBrowserItem[] = [];
	/** The scope's rows on the current kind tab, before the query: what the frontier chart plots. */
	#listedItems: ModelBrowserItem[] = [];
	/** The frontier chart over `#listedItems`, rebuilt when they or the role assignments change. */
	#frontier: { items: readonly ModelBrowserItem[]; roles: RoleAssignments; chart: FrontierChart } | undefined;
	#modelKindTab: "all" | ModelKind = "all";
	#roleTab: RoleTab = "all";
	#configError: string | undefined;
	helpOpen = false;
	#pendingG = false;

	get helpLines(): string[] {
		return [
			t("tui.components.vim_help.title"),
			t("tui.components.vim_help.rows"),
			t("tui.components.vim_help.horizontal"),
			t("tui.components.vim_help.boundaries"),
			t("tui.components.vim_help.half_page"),
			t("tui.components.vim_help.return"),
		];
	}

	#entries: SidebarEntry[] = [];
	#fixedEntries: SidebarEntry[] = [];
	#unlockedProviders: SidebarEntry[] = [];
	#lockedProviders: SidebarEntry[] = [];
	#recentSearchCount = 0;
	#searchTotal = 0;
	/** Per-provider match counts while a query is live; null otherwise. */
	#searchCounts: Map<string, number> | null = null;
	#activeEntryId = "all";
	#sidebarScroll = 0;
	#sidebarHover: number | null = null;
	/** Arrow-key ownership: the sidebar (`scope`) or the rows (`list`). */
	#focus: "scope" | "list" = "scope";
	#roleSearch: LineState = { text: "", cursor: 0 };
	#filter?: { roles: boolean; current: LineState; original: LineState; vim?: VimEditor };

	#rolesRows: RolesRow[] = [];
	#roleIndex = 0;
	readonly #rules: Record<"effort" | "context", ModelRuleEditor>;
	#roleHover: number | null = null;
	#roleScrollStart = 0;

	#assigning: AssignTarget | null = null;
	#strip: StripState | null = null;
	#yankedFallback: readonly { selector: string; selection?: HubEffortSelection }[] | null = null;
	#assignmentPending = false;
	/** The role the last hub assign wrote and its row: a repeat Enter there must not toggle it off. */
	#committed: { selector: string; role: string; scope: ModelRoleSelectionScope | undefined } | null = null;
	#presetCursor: { name: string; revision: number } | undefined;
	#disposed = false;
	#externalEditPending = false;
	#pinnedFocused = false;

	#refreshingProviders = new Set<string>();
	#scheduledRefreshes = new Map<string, Timer>();
	#catalogTimer?: Timer;
	#pendingCredentialRefreshes = new Set<string>();
	#currentSelector: string | undefined;
	/** The opening freshness check is in flight (an empty scope shows as loading). */
	#catalogRefreshing = false;

	constructor(
		source: ModelHubSource,
		registry: ModelHubRegistry,
		scopedModels: ReadonlyArray<ScopedModelItem>,
		callbacks: ModelHubCallbacks,
		options: ModelHubOptions & { terminalRows?: () => number } = {},
	) {
		this.source = source;
		this.registry = registry;
		this.callbacks = callbacks;
		this.#rules = {
			effort: new ModelRuleEditor("effort", source, callbacks, () => this.#availableItems),
			context: new ModelRuleEditor("context", source, callbacks, () => this.#availableItems),
		};
		this.#scopedModels = scopedModels;
		this.#currentSelector = options.currentSelector;
		this.#options = options;
		this.sessionOnly = options.sessionOnly === true;
		this.#rows = options.terminalRows ?? (() => 40);
		this.browser = new ModelBrowserState(source, {
			emptyText: () => this.emptyStateMessage(),
			searchIndex: this.#searchIndex,
		});
		this.browser.onActivate = item => this.#activateItem(item);
		this.browser.onCancel = () => this.callbacks.onCancel();
		this.browser.onQueryChange = query => this.#onQueryChanged(query);
		this.browser.onSelectionChange = item => {
			if (item?.selector !== this.#committed?.selector) this.#committed = null;
		};

		// Read the catalog as it is now, so the first Enter acts on cached models.
		this.#sync();
		const initial = options.initialProviderId;
		this.#setActiveEntry(
			initial && this.#entries.some(entry => entry.providerId === initial) ? `provider:${initial}` : "all",
		);

		// An explicit --models scope does not depend on catalog freshness.
		if (this.#scopedModels.length === 0) {
			this.#catalogRefreshing = true;
			this.registry
				.refreshIfStale()
				.then(changed => {
					if (changed) return this.#afterRegistryRefresh();
				})
				.catch(error => {
					this.#configError = errorMessage(error);
				})
				.finally(() => {
					this.#catalogRefreshing = false;
					this.#bump();
				});
		}
	}

	/** Cancel pending provider refreshes (the host calls this when the hub closes). */
	dispose(): void {
		this.#disposed = true;
		clearTimeout(this.#catalogTimer);
		clearTimeout(this.#newModelTimer);
		for (const timer of this.#scheduledRefreshes.values()) clearTimeout(timer);
		this.#scheduledRefreshes.clear();
		this.#refreshingProviders.clear();
		this.#pendingCredentialRefreshes.clear();
	}

	// ─── Reads ──────────────────────────────────────────────────────────────

	/** Read inside a view to follow every change. */
	version(): number {
		return this.#version();
	}

	/** Rows the hub's content takes (between the title row and the footer divider). */
	contentRows(): number {
		return Math.max(10, Math.max(16, this.#rows()) - 4);
	}

	get entries(): readonly SidebarEntry[] {
		return this.#entries;
	}

	get activeEntryId(): string {
		return this.#activeEntryId;
	}

	get focus(): "scope" | "list" {
		return this.#focus;
	}

	get strip(): StripState | null {
		return this.#strip;
	}

	get assigning(): AssignTarget | null {
		return this.#assigning;
	}

	get assignmentPending(): boolean {
		return this.#assignmentPending;
	}

	get configError(): string | undefined {
		return this.#configError;
	}

	get roles(): RoleAssignments {
		return this.#roles;
	}

	get rolesRows(): readonly RolesRow[] {
		return this.#rolesRows;
	}

	get roleIndex(): number {
		return this.#roleIndex;
	}

	get roleHover(): number | null {
		return this.#roleHover;
	}

	get roleTab(): RoleTab {
		return this.#roleTab;
	}

	get modelKindTab(): "all" | ModelKind {
		return this.#modelKindTab;
	}

	get availableItems(): readonly ModelBrowserItem[] {
		return this.#availableItems;
	}

	get candidateItems(): readonly ModelBrowserItem[] {
		return this.#candidateItems;
	}

	get recentItems(): readonly ModelBrowserItem[] {
		return this.#recentItems;
	}

	get scoped(): boolean {
		return this.#scopedModels.length > 0;
	}

	get currentSelector(): string | undefined {
		return this.#taskMode ? this.#options.taskSelector : this.#currentSelector;
	}

	get taskMode(): boolean {
		return this.#taskMode;
	}

	get catalogRefreshing(): boolean {
		return this.#catalogRefreshing;
	}

	get searchCounts(): ReadonlyMap<string, number> | null {
		return this.#searchCounts;
	}

	get searchTotal(): number {
		return this.#searchTotal;
	}

	get recentSearchCount(): number {
		return this.#recentSearchCount;
	}

	get sidebarHover(): number | null {
		return this.#sidebarHover;
	}

	isRefreshing(providerId: string | undefined): boolean {
		return providerId !== undefined && this.#refreshingProviders.has(providerId);
	}

	activeEntry(): SidebarEntry {
		return this.#entries.find(entry => entry.id === this.#activeEntryId) ?? this.#entries[0]!;
	}

	/** The Roles view is showing (not picking a model for it). */
	rolesView(): boolean {
		return this.activeEntry().kind === "roles" && this.#assigning === null;
	}

	/** A signed-out provider's pane is showing. */
	lockedView(): boolean {
		const entry = this.activeEntry();
		return entry.kind === "provider" && entry.locked === true && this.#assigning === null;
	}

	/** Whether `entry` shows the model list. */
	isBrowserView(entry: SidebarEntry): boolean {
		if (this.#assigning !== null) return true;
		return (
			entry.kind === "folder" ||
			entry.kind === "newModels" ||
			entry.kind === "recent" ||
			entry.kind === "all" ||
			(entry.kind === "provider" && !entry.locked)
		);
	}

	roleEffort(role: string): { level: ConfiguredThinkingLevel; label: string } | undefined {
		const saved = this.source.getRoleEffortSelection(role);
		const level =
			saved?.mode === "auto"
				? AUTO_THINKING
				: saved?.mode === "fixed"
					? saved.level
					: this.#roles[role]?.thinkingLevel;
		if (level === undefined || level === ThinkingLevel.Inherit) return undefined;
		const label =
			saved?.mode === "auto" && saved.allowed
				? `Auto [${saved.allowed.join(", ")}]`
				: getConfiguredThinkingLevelMetadata(level).label;
		return { level, label };
	}

	get roleHeader(): string {
		if (this.#filter?.roles) return "/" + this.#roleSearch.text;
		const row = this.#rolesRows[this.#roleIndex];
		if (row?.kind !== "role") return "Model roles";
		const description = this.source.getRoleInfo(row.role).description?.replace(/[\r\n]+/g, " ");
		return [this.source.getRoleScopeNote?.(row.role), description].filter(Boolean).join(" · ") || "Model roles";
	}

	/** The frontier chart over the listed models: one point per model with an Int score and a price. */
	frontierChart(): FrontierChart {
		const items = this.#listedItems;
		const roles = this.#roles;
		if (this.#frontier?.items !== items || this.#frontier.roles !== roles)
			this.#frontier = { items, roles, chart: frontierChart(items, this.source, roles) };
		return this.#frontier.chart;
	}

	/** A click on a frontier point: select the first of its model's routes the list shows (the query may hide some). */
	selectFrontierPoint(pointId: string): void {
		batch(() => {
			if (this.#assignmentPending || this.#strip || !this.isBrowserView(this.activeEntry())) return;
			const routes = this.frontierChart().routes.get(pointId) ?? [];
			if (routes.some(route => this.browser.routePickerItem(route, false))) this.#focus = "list";
			this.#bump();
		});
	}

	visibleRoleIds(): string[] {
		return [...this.source.knownRoleIds];
	}

	/** First sidebar entry drawn: follows the active entry, clamped to the list. */
	sidebarScroll(): number {
		return Math.max(0, Math.min(this.#sidebarScroll, Math.max(0, this.#entries.length - this.contentRows())));
	}

	/** Roles rows the view shows at once (one less when an overflow line is needed). */
	rolesWindow(): { start: number; end: number; overflow: boolean } {
		const total = this.#rolesRows.length;
		// The pane: status row, tabs row, rows, the overflow line, the cycle line.
		const capacity = Math.max(0, this.contentRows() - 1 - 2 - 1);
		const overflow = total > capacity;
		const height = overflow ? Math.max(0, capacity - 1) : capacity;
		let start = this.#roleScrollStart;
		if (height > 0) {
			if (this.#roleIndex < start) start = this.#roleIndex;
			else if (this.#roleIndex >= start + height) start = this.#roleIndex - height + 1;
			start = Math.max(0, Math.min(start, Math.max(0, total - height)));
		} else start = 0;
		return { start, end: Math.min(start + height, total), overflow };
	}

	/** The fallback chains with malformed keys and entries dropped. */
	fallbackChains(): Record<string, string[]> {
		try {
			const chains = this.source.fallbackChains;
			if (!chains || typeof chains !== "object" || Array.isArray(chains)) return {};
			const clean: Record<string, string[]> = {};
			for (const key in chains) {
				const chain: unknown = chains[key];
				if (Array.isArray(chain)) clean[key] = chain.filter((entry): entry is string => typeof entry === "string");
			}
			return clean;
		} catch {
			return {};
		}
	}

	cycleOrder(): string[] {
		try {
			return [...this.source.cycleOrder];
		} catch {
			return [];
		}
	}

	/** Saved presets and the one the setup matches; empty unless the host can both list and switch. */
	presets(): { names: readonly string[]; active: string | undefined } {
		if (!this.callbacks.onSwitchPreset || !this.source.getModelPresets) return { names: [], active: undefined };
		return this.source.getModelPresets();
	}

	/** Rows the Roles view lists on the All tab (separators aside): the picker's `total`. */
	allRolesRowCount(): number {
		const chains = this.fallbackChains();
		let count = 2;
		for (const role of this.visibleRoleIds()) count += 1 + (chains[role]?.length ?? 0);
		for (const key in chains) if (key.includes("/")) count += 1 + chains[key]!.length;
		return count;
	}

	/** Thinking levels a role assignment can apply to `model` (none when it does not reason). */
	thinkingOptionsFor(model: Model, role?: string): ConfiguredThinkingLevel[] {
		if (!model.reasoning) return [];
		if (model.thinking?.unverified) return [ThinkingLevel.Inherit, ThinkingLevel.Off, ...getSupportedEfforts(model)];
		return [
			ThinkingLevel.Inherit,
			ThinkingLevel.Off,
			...(role === "effort" ? [] : [AUTO_THINKING]),
			...getSupportedEfforts(model),
		];
	}

	/** What `t` on a role row edits: the role's model in its persisted scope; undefined when inert. */
	roleThinkingTarget(role: string): { item: ModelBrowserItem; scope?: ModelRoleSelectionScope } | undefined {
		const assignment = this.#roles[role];
		if (!assignment) return undefined;
		const source = this.source.modelRoleStorage === "project" ? this.source.getModelRoleSource(role) : "default";
		const scope = this.source.editingScope ?? (source === "project" || source === "global" ? source : undefined);
		const model = scope ? this.#roleForScope(role, scope).model : assignment.model;
		if (!model || this.thinkingOptionsFor(model).length === 0) return undefined;
		const storedSelector =
			scope === "project"
				? this.source.getProjectModelRole(role)
				: scope === "global"
					? this.source.getGlobalModelRole(role)
					: this.source.getModelRole(role);
		const selector =
			storedSelector &&
			(isGlobSelectorPattern(storedSelector) || isRegexSelectorPattern(storedSelector)) &&
			!storedSelector.includes(",")
				? storedSelector
				: `${model.provider}/${model.id}`;
		return {
			item: { provider: model.provider, id: model.id, model, selector },
			scope,
		};
	}

	/** The model a Roles row resolves to, whose compaction point `k` edits. */
	roleRowModel(): Model | undefined {
		const row = this.#rolesRows[this.#roleIndex];
		if (row?.kind === "role") return this.#roles[row.role]?.model;
		if (row?.kind === "fallback") return this.resolveFallbackEntry(row.role, row.chainIndex)?.item.model;
		return undefined;
	}

	/** A fallback entry's model, explicit effort and routing; undefined for wildcards and unknown models. */
	resolveFallbackEntry(
		role: string,
		index: number,
	):
		| { item: ModelBrowserItem; thinkingLevel: ConfiguredThinkingLevel | undefined; upstream: string | undefined }
		| undefined {
		const raw = this.fallbackChains()[role]?.[index];
		if (!raw || raw.endsWith("/*")) return undefined;
		const parsed = this.#parseFallbackEntry(raw);
		if (!parsed) return undefined;
		const item = this.#findFallbackModel(parsed.provider, parsed.id);
		if (!item) return undefined;
		return { item, thinkingLevel: parsed.thinkingLevel, upstream: parsed.upstream };
	}

	/** The empty list's text in the active scope (with its indent); undefined for the default. */
	emptyStateMessage(): string | undefined {
		if (this.#configError) return `  ${this.#configError}`;
		const entry = this.activeEntry();
		if (entry.kind === "recent") return "  No recently used models yet";
		if (entry.kind === "folder")
			return entry.folder?.models.length
				? t("overlaysModel.hub.empty.folderUnavailable")
				: t("overlaysModel.hub.empty.folder", { key: "Ctrl+Alt+A" });
		if (entry.kind === "newModels") return t("overlaysModel.hub.empty.new");
		if (entry.kind !== "provider" || entry.locked) return undefined;
		if (this.browser.query.trim()) {
			return t("overlaysModel.hub.empty.providerMatches", { provider: entry.label });
		}
		const state = this.registry.getProviderDiscoveryState(entry.providerId ?? "");
		if (!state) return undefined;
		const age = discoveryAge(state.fetchedAt);
		switch (state.status) {
			case "cached":
				return age
					? t("overlaysModel.hub.empty.cachedAge", { age, key: "Alt+R" })
					: t("overlaysModel.hub.empty.cached", { key: "Alt+R" });
			case "unavailable": {
				const http = state.error?.match(/^HTTP (\d+) from (.+)$/);
				if (http?.[1] === "404") {
					return t("overlaysModel.hub.empty.discovery404", { endpoint: http[2]! });
				}
				if (state.error) return `  Discovery failed: ${state.error}`;
				return age ? `  Provider unavailable. Using cached model list from ${age}.` : "  Provider unavailable.";
			}
			case "unauthenticated":
				return "  Provider requires authentication before models can be discovered.";
			case "idle":
				return t("overlaysModel.hub.empty.notRefreshed", { key: "Alt+R" });
			case "empty":
				return t("overlaysModel.hub.empty.zero");
			case "ok":
				return undefined;
		}
	}

	/**
	 * Whether `providerId` is signed in with its access off: every stored login
	 * lacks the provider's `required-scope` (declined, or turned off at the host).
	 */
	accessOff(providerId: string): boolean {
		if (providerRequiredScope(providerId) === undefined) return false;
		const scopes = this.registry.authStorage.credentials
			.list(providerId)
			.flatMap(({ credential }) => (credential.type === "oauth" ? [credential.scope] : []));
		return scopes.length > 0 && scopes.every(scope => providerAccessOff(providerId, scope));
	}

	/** The signed-in provider pane's `manage-url`, where the user turns its access on or off at the host. */
	manageUrl(entry: SidebarEntry = this.activeEntry()): string | undefined {
		if (entry.kind !== "provider" || entry.locked || !entry.providerId) return undefined;
		return providerManageUrl(entry.providerId);
	}

	/** How a signed-out provider signs in. */
	lockedMessage(entry: SidebarEntry): string {
		const envVars = entry.providerId ? (providerEntry(entry.providerId)?.envVars ?? []) : [];
		const how =
			envVars.length > 0
				? `Set ${envVars.join(" or ")} in your environment, or add a key in config.`
				: "Add an API key for this provider in config.";
		return `${entry.label} has no credentials configured. ${how}`;
	}

	/** Env vars that sign a provider in. */
	envVarsOf(providerId: string | undefined): readonly string[] {
		return providerId ? (providerEntry(providerId)?.envVars ?? []) : [];
	}

	/** Catalog models of a signed-out provider (none in a --models scope). */
	lockedCatalog(entry: SidebarEntry): Model[] {
		if (this.scoped) return [];
		return this.registry.getAll("all").filter(model => model.provider === entry.providerId);
	}

	/** A strip chip's spans (`symbol` resolves glyphs: the theme's in the terminal). */
	chipSpans(chip: StripChip, symbol: (key: string) => string = glyph): TspSpan[] {
		switch (chip.action) {
			case "assign":
			case "unassign": {
				const color = this.source.getRoleInfo(chip.role ?? "").color ?? "muted";
				return chip.action === "unassign"
					? [
							{ s: color, t: `${symbol("status.enabled")} ${chip.label}` },
							{ s: "dim", t: ` ${symbol("status.success")}` },
						]
					: [{ s: color, t: chip.label }];
			}
			case "scope":
				return [{ s: chip.scope === "project" ? "accent" : "muted", t: chip.label }];
			case "thinking": {
				const level = chip.thinkingLevel === undefined ? "" : thinkingGlyph(chip.thinkingLevel, symbol);
				return level ? [{ s: "accent", t: level }, { t: ` ${chip.label}` }] : [{ t: chip.label }];
			}
			default:
				return [{ s: "muted", t: chip.action === "fallback" ? "retry-fallback" : chip.label }];
		}
	}

	// ─── Data pipeline ──────────────────────────────────────────────────────

	#bump(): void {
		this.browser.setFocused(this.#focus === "list" && !this.#pinnedFocused);
		this.#version.update(v => v + 1);
	}

	#sync(): void {
		const anchorIndex = this.#entries.findIndex(entry => entry.id === this.#activeEntryId);
		const anchor = { id: this.#activeEntryId, index: anchorIndex, offset: anchorIndex - this.#sidebarScroll };
		const scope = buildSessionModelScope(
			this.source,
			this.registry,
			this.#scopedModels.map(entry => entry.model),
		);
		this.#configError = scope.error;
		this.#roles = scope.roles;
		this.#buildRolesRows();

		const { mruOrder } = scope;
		if (this.#availableItems !== scope.availableItems) {
			this.#availableItems = scope.availableItems;
			void runSlicedWork(this.#warmSearch(this.#availableItems));
		}
		this.browser.setRoles(this.#roles);
		this.browser.setMruOrder(mruOrder);
		this.browser.setPerfStats(this.source.modelPerf);
		const bySelector = new Map(this.#availableItems.map(item => [item.selector, item]));
		this.#recentItems = [];
		for (const key of mruOrder) {
			const item = bySelector.get(key);
			if (item) this.#recentItems.push(item);
			if (this.#recentItems.length >= RECENT_LIMIT) break;
		}
		this.#recentSelectors = new Set(this.#recentItems.map(item => item.selector));
		this.#updateNewModels(scope.catalogModels, bySelector);
		this.#buildSidebar(scope.catalogModels, scope.availableItems);
		// A background rebuild keeps the focused entry's screen row (or its nearest survivor's).
		if (anchor.index >= 0) {
			const survivor = this.#entries.findIndex(entry => entry.id === anchor.id);
			if (survivor >= 0) this.#sidebarScroll = Math.max(0, survivor - anchor.offset);
			else {
				const replacement = this.#nearestNavigableEntry(anchor.index);
				if (replacement) {
					this.#activeEntryId = replacement.id;
					this.#sidebarScroll = Math.max(0, this.#entries.indexOf(replacement) - anchor.offset);
				}
			}
		}
		this.#applyScope();
		this.#bump();
	}

	#updateNewModels(allModels: readonly Model[], bySelector: ReadonlyMap<string, ModelBrowserItem>): void {
		clearTimeout(this.#newModelTimer);
		const now = Date.now();
		const tierMs = (this.source.newModelTierDays ?? 14) * DAY_MS;
		const sightings = this.registry.getModelSightings?.(now - DISCOVERY_TIERS.length * tierMs);
		let next = Infinity;
		this.#newModelItems = [];
		if (!sightings?.size) return;
		for (const model of allModels) {
			const selector = `${model.provider}/${model.id}`;
			const timestamp = sightings.get(selector);
			if (timestamp === undefined) continue;
			const item = bySelector.get(selector);
			const tier = Math.floor(Math.max(0, now - timestamp) / tierMs);
			const color = DISCOVERY_TIERS[tier];
			if (!color) continue;
			this.#newModelItems.push({
				...(item ?? { provider: model.provider, id: model.id, model, selector }),
				discovery: { timestamp, date: DISCOVERY_DATE.format(timestamp), color, unavailable: !item },
			});
			next = Math.min(next, timestamp + (tier + 1) * tierMs);
		}
		this.#newModelItems.sort((a, b) => b.discovery!.timestamp - a.discovery!.timestamp);
		const delay = next - now;
		if (Number.isFinite(delay)) {
			this.#newModelTimer = setTimeout(
				() => {
					if (!this.#disposed) this.#sync();
				},
				Math.min(delay, 2_147_483_647),
			).unref();
		}
	}

	#buildSidebar(allModels: ReadonlyArray<Model>, availableItems: ReadonlyArray<ModelBrowserItem>): void {
		let disabled: ReadonlySet<string>;
		try {
			disabled = new Set(this.source.disabledProviders);
		} catch {
			disabled = new Set();
		}
		const available = new Map<string, number>();
		for (const item of availableItems) available.set(item.provider, (available.get(item.provider) ?? 0) + 1);
		const catalog = new Map<string, number>();
		const nonSpeech = new Set<string>();
		for (const model of allModels) {
			catalog.set(model.provider, (catalog.get(model.provider) ?? 0) + 1);
			const kind = modelKind(model);
			if (kind !== "stt" && kind !== "tts") nonSpeech.add(model.provider);
		}

		const unlocked = new Set<string>(available.keys());
		const locked = new Set<string>();
		if (!this.scoped) {
			for (const provider of catalog.keys()) {
				if (unlocked.has(provider) || disabled.has(provider)) continue;
				if (this.registry.authStorage.keys.source(provider) !== undefined) unlocked.add(provider);
				else locked.add(provider);
			}
			for (const provider of this.registry.getDiscoverableProviders()) {
				if (unlocked.has(provider) || disabled.has(provider)) continue;
				// Keyless discoverable endpoints surface so discovery can fill them; catalog providers without auth stay locked.
				const authenticated = this.registry.authStorage.keys.source(provider) !== undefined;
				if (!authenticated && locked.has(provider)) continue;
				if (!authenticated) {
					// Implicit local endpoints stay hidden until discovery reaches a server.
					const discovery = this.registry.getProviderDiscoveryState(provider);
					if (discovery?.optional && (discovery.status === "idle" || discovery.status === "unavailable")) continue;
				}
				locked.delete(provider);
				unlocked.add(provider);
			}
		}
		for (const pinned of this.#options.pinnedProviders ?? []) {
			unlocked.add(pinned.id);
			locked.delete(pinned.id);
		}
		const oauth = new Set(getOAuthProviders().map(provider => provider.id));
		const providerEntryOf = (providerId: string, isLocked: boolean): SidebarEntry => ({
			id: `provider:${providerId}`,
			kind: "provider",
			label: `${providerDisplayName(providerId)}${!isLocked && this.accessOff(providerId) ? " (off)" : ""}`,
			providerId,
			locked: isLocked,
			primaryLogin: isLocked && oauth.has(providerId) && !nonSpeech.has(providerId),
			...(isLocked ? {} : { annotation: String(available.get(providerId) ?? 0) }),
			oauth: oauth.has(providerId),
			catalogCount: catalog.get(providerId) ?? 0,
		});
		const visibleRoles = this.visibleRoleIds();
		let assigned = 0;
		for (const role of visibleRoles) {
			const assignment = this.#roles[role];
			if (assignment && !assignment.autoSelected) assigned++;
		}
		// Roles leads, so downward hops head into model scopes.
		this.#fixedEntries = [
			{ id: "roles", kind: "roles", label: "Roles", annotation: `${assigned}/${visibleRoles.length}` },
			{ id: "all", kind: "all", label: "All models", annotation: String(availableItems.length) },
		];
		if (this.#newModelItems.length) {
			this.#fixedEntries.push({
				id: "newModels",
				kind: "newModels",
				get label() {
					return t("overlaysModel.hub.sidebar.newModels");
				},
				annotation: String(this.#newModelItems.length),
			});
		}
		this.#unlockedProviders = [...unlocked].map(id => providerEntryOf(id, false));
		this.#lockedProviders = [];
		for (const id of locked) {
			const entry = providerEntryOf(id, true);
			(entry.primaryLogin ? this.#unlockedProviders : this.#lockedProviders).push(entry);
		}
		this.#unlockedProviders.sort((a, b) => a.label.localeCompare(b.label));
		this.#lockedProviders.sort((a, b) => a.label.localeCompare(b.label));
		this.#composeEntries();
	}

	/** Assemble the sidebar; while searching, providers with matches float up (each group alphabetical). */
	#composeEntries(): void {
		const counts = this.#searchCounts;
		let providers = this.#unlockedProviders;
		if (counts) {
			providers = [...providers].sort((a, b) => {
				const aMatched = (counts.get(a.providerId ?? "") ?? 0) > 0;
				const bMatched = (counts.get(b.providerId ?? "") ?? 0) > 0;
				if (aMatched !== bMatched) return aMatched ? -1 : 1;
				return a.label.localeCompare(b.label);
			});
		}
		const entries: SidebarEntry[] = [...this.#fixedEntries];
		if (providers.length > 0) entries.push({ id: "sep:providers", kind: "separator", label: "" }, ...providers);
		if (this.#lockedProviders.length > 0)
			entries.push({ id: "sep:locked", kind: "separator", label: "" }, ...this.#lockedProviders);
		this.#entries = entries;
		if (!entries.some(entry => entry.id === this.#activeEntryId)) {
			this.#activeEntryId = "all";
			this.#followSidebar();
		}
	}

	#nearestNavigableEntry(preferred: number): SidebarEntry | undefined {
		const entries = this.#entries;
		if (entries.length === 0) return undefined;
		const start = Math.max(0, Math.min(preferred, entries.length - 1));
		for (let radius = 0; radius < entries.length; radius++) {
			for (const index of radius === 0 ? [start] : [start + radius, start - radius]) {
				const entry = entries[index];
				if (entry && !this.#isHopSkipped(entry)) return entry;
			}
		}
		return undefined;
	}

	/** Scroll the sidebar just enough to show the active entry. */
	#followSidebar(): void {
		const index = Math.max(
			0,
			this.#entries.findIndex(entry => entry.id === this.#activeEntryId),
		);
		const rows = this.contentRows();
		if (index < this.#sidebarScroll) this.#sidebarScroll = index;
		else if (index >= this.#sidebarScroll + rows) this.#sidebarScroll = index - rows + 1;
		this.#sidebarScroll = this.sidebarScroll();
	}

	#setActiveEntry(id: string): void {
		if (!this.#entries.some(entry => entry.id === id)) return;
		this.#activeEntryId = id;
		this.#pinnedFocused = false;
		this.#committed = null;
		this.#followSidebar();
		this.#applyScope();
		// Hops never steal arrow focus; diving into rows is explicit.
		this.#focus = "scope";
	}

	#applyScope(): void {
		const entry = this.activeEntry();
		switch (entry.kind) {
			case "effort":
			case "context":
				return;
			case "variants":
			case "overrides":
				this.configPanel?.reload();
				return;
			case "folder": {
				const models = new Set(entry.folder?.models);
				this.browser.setShowProvider(true);
				this.#setCandidateItems(this.#availableItems.filter(item => models.has(item.selector)));
				break;
			}
			case "newModels":
				this.browser.setShowProvider(true);
				this.#setCandidateItems(this.#newModelItems);
				break;
			case "recent":
				this.browser.setShowProvider(true);
				this.#setCandidateItems(this.#recentItems);
				break;
			case "provider":
				if (entry.locked) {
					this.#setCandidateItems([]);
					break;
				}
				this.browser.setShowProvider(false);
				this.#setCandidateItems(this.#availableItems.filter(item => item.provider === entry.providerId));
				break;
			case "roles":
				this.#roleIndex = Math.min(this.#roleIndex, Math.max(0, this.#rolesRows.length - 1));
				break;
			default:
				this.browser.setShowProvider(true);
				this.#setCandidateItems(this.#availableItems);
				break;
		}
	}

	/**
	 * The scope's rows; while assigning a role (or a role's fallback) only models the role accepts.
	 * Model-keyed chains (`provider/model-id`, `provider/*`) and brand-new chain keys have no single
	 * role predicate. They are consumed by chat-section roles (including `tiny`/`memory`, whose
	 * `accepts` is `acceptsTinyOrChat`), so a model is eligible when any chat-section role accepts
	 * it — not only `default`. Kind-section models (image, judge, …) stay out. Regression: #20897.
	 */
	#setCandidateItems(items: ReadonlyArray<ModelBrowserItem>): void {
		const assigning = this.#assigning;
		const role =
			assigning?.kind === "role" || (assigning?.kind === "fallback" && !assigning.role.includes("/"))
				? assigning.role
				: undefined;
		const chatFallback = assigning?.kind === "fallback" || assigning?.kind === "fallbackKey";
		this.#candidateItems =
			role !== undefined
				? items.filter(item => this.source.getRoleInfo(role).accepts(item.model))
				: chatFallback
					? items.filter(item => this.#acceptedByChatSectionRole(item.model))
					: [...items];
		this.#applyModelKind();
	}

	/** True when any chat-section role accepts `model` (chat or tiny kinds today). */
	#acceptedByChatSectionRole(model: Model): boolean {
		return CHAT_MODEL_ROLE_IDS.some(role => this.source.getRoleInfo(role).accepts(model));
	}

	#applyModelKind(): void {
		const kind = this.#modelKindTab;
		this.#listedItems =
			kind === "all"
				? [...this.#candidateItems]
				: this.#candidateItems.filter(item => modelKind(item.model) === kind);
		this.browser.setItems(this.#listedItems);
	}

	/** The Roles rows: each visible role with its chain entries, then model-keyed chains. */
	#buildRolesRows(): void {
		const rows: RolesRow[] = [];
		const chains = this.fallbackChains();
		const appendRoles = (roles: ReadonlyArray<string>): void => {
			for (const role of roles) {
				rows.push({ kind: "role", role });
				const chain = chains[role] ?? [];
				for (let i = 0; i < chain.length; i++)
					rows.push({ kind: "fallback", role, chainIndex: i, selector: chain[i]! });
			}
		};
		const query = this.#roleSearch.text.trim();
		const roles = this.visibleRoleIds();
		const pattern = compileMenuRegex(query);
		const visible = !query
			? roles
			: roles.filter(role => {
					const info = this.source.getRoleInfo(role);
					const label = [role, info.name, info.tag, info.description].join(" ");
					return pattern ? pattern.regex?.test(label) : label.toLowerCase().includes(query.toLowerCase());
				});
		if (this.#roleTab === "all") {
			const chat = visible.filter(role => this.source.getRoleInfo(role).section === "chat");
			const kinds = visible.filter(role => this.source.getRoleInfo(role).section === "kind");
			appendRoles(chat);
			if (chat.length > 0 && kinds.length > 0) rows.push({ kind: "separator" });
			appendRoles(kinds);
		} else appendRoles(visible.filter(role => this.source.getRoleInfo(role).section === this.#roleTab));
		rows.push({ kind: "newRole" }, { kind: "separator" });
		for (const key of Object.keys(chains)
			.filter(key => key.includes("/") || isRegexSelectorPattern(key))
			.sort()) {
			const chain = chains[key] ?? [];
			rows.push({ kind: "chainKey", role: key });
			for (let i = 0; i < chain.length; i++)
				rows.push({ kind: "fallback", role: key, chainIndex: i, selector: chain[i]! });
		}
		rows.push({ kind: "newFallback" });
		this.#rolesRows = rows;
	}

	/** Re-read everything after settings changed outside the hub. */
	refreshAfterExternalMutation(): void {
		this.#sync();
	}

	*#warmSearch(items: readonly ModelBrowserItem[]): SlicedWork {
		yield END_SLICE; // Let the picker paint before indexing any rows.
		for (const item of items) {
			if (this.#disposed || items !== this.#availableItems) return;
			this.#searchIndex.warm(item);
			yield;
		}
	}

	/** Match counts per provider for the live query; a provider scope without matches falls back to All. */
	#onQueryChanged(query: string): void {
		if (!query.trim()) {
			this.#searchCounts = null;
			this.#composeEntries();
			this.#bump();
			return;
		}
		const prepared = this.#searchIndex.prepare(query);
		let total = 0;
		const counts = new Map<string, number>();
		let recent = 0;
		for (const item of this.#availableItems) {
			if (!this.#searchIndex.match(item, prepared).matches) continue;
			total++;
			counts.set(item.provider, (counts.get(item.provider) ?? 0) + 1);
			if (this.#recentSelectors.has(item.selector)) recent++;
		}
		this.#recentSearchCount = recent;
		this.#searchTotal = total;
		this.#searchCounts = counts;
		this.#composeEntries();
		this.#bump();
	}

	/** Entries the scope hop skips: separators; while searching also an empty Recent, locked and matchless providers. */
	#isHopSkipped(entry: SidebarEntry): boolean {
		if (entry.kind === "separator") return true;
		if (
			this.#assigning &&
			(entry.kind === "variants" ||
				entry.kind === "overrides" ||
				entry.kind === "effort" ||
				entry.kind === "context")
		)
			return true;
		const counts = this.#searchCounts;
		if (!counts) return false;
		if (entry.kind === "recent") return this.#recentSearchCount === 0;
		if (entry.kind === "provider") return entry.locked === true || (counts.get(entry.providerId ?? "") ?? 0) === 0;
		return false;
	}

	// ─── Provider refresh ───────────────────────────────────────────────────

	#setProviderRefreshing(providerId: string, refreshing: boolean): void {
		if (refreshing) this.#refreshingProviders.add(providerId);
		else this.#refreshingProviders.delete(providerId);
	}

	#isProviderStale(providerId: string): boolean {
		const fetchedAt = this.registry.getProviderDiscoveryState(providerId)?.fetchedAt;
		return (
			fetchedAt === undefined ||
			Date.now() - fetchedAt >= (this.source.providerRefreshStalenessMs ?? DEFAULT_PROVIDER_REFRESH_STALENESS_MS)
		);
	}

	#enterProvider(entry: SidebarEntry): void {
		if (entry.kind === "provider" && !entry.locked && entry.providerId)
			this.#scheduleProviderRefresh(entry.providerId);
	}

	#scheduleProviderRefresh(providerId: string, options?: { force?: boolean }): void {
		if (this.#disposed || this.scoped || !providerId || this.#options.pinnedProviders?.some(p => p.id === providerId))
			return;
		const force = options?.force === true;
		if (force) {
			const pending = this.#scheduledRefreshes.get(providerId);
			if (pending) {
				clearTimeout(pending);
				this.#scheduledRefreshes.delete(providerId);
			} else if (this.#catalogRefreshing || this.#refreshingProviders.has(providerId)) {
				this.#pendingCredentialRefreshes.add(providerId);
				return;
			}
		} else if (
			this.#catalogRefreshing ||
			this.#refreshingProviders.has(providerId) ||
			!this.registry.getDiscoverableProviders().includes(providerId) ||
			!this.#isProviderStale(providerId)
		)
			return;
		this.#setProviderRefreshing(providerId, true);
		const timer = setTimeout(() => {
			this.#scheduledRefreshes.delete(providerId);
			if (!force && !this.#isProviderStale(providerId)) {
				this.#setProviderRefreshing(providerId, false);
				this.#bump();
				return;
			}
			void this.#refreshProvider(providerId, force);
		}, 0);
		this.#scheduledRefreshes.set(providerId, timer);
	}

	#refreshAllProviders(): void {
		if (this.scoped || this.#disposed || this.#catalogRefreshing) return;
		this.#catalogRefreshing = true;
		for (const [id, timer] of this.#scheduledRefreshes) {
			clearTimeout(timer);
			this.#setProviderRefreshing(id, false);
		}
		this.#scheduledRefreshes.clear();
		this.#catalogTimer = setTimeout(() => {
			this.#catalogTimer = undefined;
			void this.#refreshCatalog();
		}, 0);
	}

	async #refreshCatalog(): Promise<void> {
		try {
			await this.registry.refresh("online", { refreshCommandCredentials: true });
			await this.#afterRegistryRefresh();
		} catch (error) {
			this.#configError = errorText(error);
		} finally {
			this.#catalogRefreshing = false;
			if (!this.#disposed) {
				for (const id of this.#pendingCredentialRefreshes) {
					if (this.#refreshingProviders.has(id)) continue;
					this.#pendingCredentialRefreshes.delete(id);
					this.#scheduleProviderRefresh(id, { force: true });
				}
				this.#bump();
			}
		}
	}

	async #afterRegistryRefresh(providerId?: string): Promise<void> {
		if (this.#disposed) return;
		const scope = await this.callbacks.onCatalogRefreshed?.(providerId);
		if (this.#disposed) return;
		if (scope) this.#scopedModels = scope;
		this.#sync();
	}

	async #refreshProvider(providerId: string, refreshCommandCredentials = false): Promise<void> {
		try {
			if (refreshCommandCredentials)
				await this.registry.refreshProvider(providerId, "online", { refreshCommandCredentials: true });
			else if (this.registry.refreshCatalogProvider) await this.registry.refreshCatalogProvider(providerId);
			else if (this.registry.refreshDiscoverableProviders)
				await this.registry.refreshDiscoverableProviders([providerId], "online");
			else await this.registry.refreshProvider(providerId, "online");
			await this.#afterRegistryRefresh(providerId);
		} catch (error) {
			this.#configError = errorMessage(error);
		} finally {
			this.#setProviderRefreshing(providerId, false);
			if (!this.#disposed && !this.#catalogRefreshing && this.#pendingCredentialRefreshes.delete(providerId)) {
				this.#setProviderRefreshing(providerId, true);
				void this.#refreshProvider(providerId, true);
			}
			if (!this.#disposed) this.#bump();
		}
	}

	// ─── Assignment ─────────────────────────────────────────────────────────

	#activateItem(item: ModelBrowserItem): void {
		batch(() => {
			if (this.#assignmentPending || this.#disposed) return;
			if (item.discovery?.unavailable) {
				const provider = this.#entries.find(entry => entry.locked && entry.providerId === item.provider);
				if (provider?.oauth && this.callbacks.onLoginRequest) this.#requestLogin(provider);
				else this.#configError = t("overlaysModel.hub.error.providerConfig", { provider: item.provider });
				this.#bump();
				return;
			}
			if (this.sessionOnly) {
				const pick = this.#taskMode ? this.callbacks.onPickTask : this.callbacks.onPick;
				if (pick) this.#finishAssignment(pick(item.model, item.selector), () => this.#bump());
				return;
			}
			const target = this.#assigning;
			if (target) {
				this.#assigning = null;
				if (target.kind === "role") this.#assignRole(item, target.role, true);
				else if (target.kind === "fallbackKey") this.#openFallbackKeyStrip(item);
				else this.#openFallbackChoice(item, target);
			} else this.#openRoleStrip(item);
			this.#bump();
		});
	}

	#roleForScope(role: string, scope: ModelRoleSelectionScope): ResolvedModelRoleValue {
		const roleValue =
			scope === "session"
				? this.source.getSessionModelRole?.(role)
				: scope === "project"
					? this.source.getProjectModelRole(role)
					: this.source.getGlobalModelRole(role);
		const allModels =
			this.#scopedModels.length > 0
				? scopedRolePool(
						this.#scopedModels.map(scoped => scoped.model),
						this.registry,
					)
				: this.registry.getAll("all");
		const roleLookup: ModelRoleLookup = {
			getModelRole: scopedRole =>
				scope === "session"
					? (this.source.getSessionModelRole?.(scopedRole) ??
						this.source.getProjectModelRole(scopedRole) ??
						this.source.getGlobalModelRole(scopedRole))
					: scope === "project"
						? (this.source.getProjectModelRole(scopedRole) ?? this.source.getGlobalModelRole(scopedRole))
						: this.source.getGlobalModelRole(scopedRole),
		};
		return this.source.resolveRoleValue(roleValue, allModels, roleLookup);
	}

	#thinkingLevelForScope(role: string, scope: ModelRoleSelectionScope): ConfiguredThinkingLevel {
		const resolved = this.#roleForScope(role, scope);
		return resolved.explicitThinkingLevel ? (resolved.thinkingLevel ?? ThinkingLevel.Inherit) : ThinkingLevel.Inherit;
	}

	/** Run `onSuccess` once a host write lands (a promise shows "Applying model…" meanwhile); `false` means refused. */
	#finishAssignment(result: void | boolean | Promise<void | boolean>, onSuccess: () => void): void {
		if (!(result instanceof Promise)) {
			if (result !== false) onSuccess();
			this.#bump();
			return;
		}
		this.#assignmentPending = true;
		this.#bump();
		void result.then(
			applied => {
				this.#assignmentPending = false;
				if (this.#disposed) return;
				if (applied !== false) onSuccess();
				this.#bump();
			},
			() => {
				this.#assignmentPending = false;
				if (!this.#disposed) this.#bump();
			},
		);
	}

	/** Stage a reasoning model and scope; cancel before choosing effort leaves the assignment unchanged. */
	#assignRole(item: ModelBrowserItem, role: string, returnToRoles: boolean, scope?: ModelRoleSelectionScope): void {
		scope = this.source.editingScope ?? scope;
		if (this.source.modelRoleStorage === "project" && scope === undefined) {
			this.#strip = {
				kind: "scope",
				item,
				role,
				chips: [
					{ label: "global", action: "scope", scope: "global" },
					{ label: "project", action: "scope", scope: "project" },
				],
				index: 0,
				returnToRoles,
			};
			return;
		}
		if (!item.model.reasoning) {
			const result = this.callbacks.onAssign(item.model, role, ThinkingLevel.Inherit, item.selector, scope);
			this.#finishAssignment(result, () => {
				this.#committed = { selector: item.selector, role, scope };
				this.#sync();
				if (returnToRoles) {
					this.#setActiveEntry("roles");
					this.#focus = "list";
				}
			});
			return;
		}
		this.#openThinkingStrip(item, role, returnToRoles, scope);
	}

	#unassignRole(role: string): void {
		const assignment = this.#roles[role];
		if (!assignment || assignment.autoSelected) return;
		if (this.source.editingScope) {
			this.callbacks.onUnassign(role, this.source.editingScope);
		} else if (this.source.modelRoleStorage === "project") {
			const source = this.source.getModelRoleSource(role);
			this.callbacks.onUnassign(role, source === "default" ? undefined : source);
		} else {
			this.callbacks.onUnassign(role);
		}
		this.#sync();
	}

	/** The roles `item` can fill (in each storage scope), then its fallback chains. */
	#openRoleStrip(item: ModelBrowserItem): void {
		const chips: StripChip[] = [];
		const scopedStorage = this.source.modelRoleStorage === "project";
		const scopes: readonly ModelRoleSelectionScope[] = this.source.editingScope
			? [this.source.editingScope]
			: scopedStorage
				? ["global", "project"]
				: ["global"];
		for (const role of this.visibleRoleIds()) {
			const info = this.source.getRoleInfo(role);
			if (!info.accepts(item.model)) continue;
			const assignment = this.#roles[role];
			for (const scope of scopes) {
				const model = scopedStorage
					? this.#roleForScope(role, scope).model
					: assignment && !assignment.autoSelected
						? assignment.model
						: undefined;
				const here = !!model && model.provider === item.model.provider && model.id === item.model.id;
				const roleLabel = (info.tag ?? info.name ?? role).toLowerCase();
				chips.push({
					label: scopedStorage ? `${scope} ${roleLabel}` : roleLabel,
					role,
					scope,
					action: here ? "unassign" : "assign",
				});
			}
		}
		// Fallback chains are consumed by chat-section roles, so `fallbacks:*`
		// (keyed by a model or its whole provider) is only offered when any
		// chat-section role accepts the model. A kind-section model (image,
		// judge, …) must never become a chat-section fallback or a chain key.
		// Regression: #20897.
		if (this.#acceptedByChatSectionRole(item.model)) {
			chips.push(
				{ label: `fallbacks:${item.model.id}`, action: "fallbackModel" },
				{ label: `fallbacks:${item.model.provider}/*`, action: "fallbackProvider" },
			);
		}
		// `retry-fallback` appends to the default chain: only models `default` accepts.
		if (this.source.getRoleInfo("default").accepts(item.model)) chips.push({ label: "fallback", action: "fallback" });
		this.#strip = { kind: "role", item, chips, index: 0, returnToRoles: false };
	}

	#openThinkingStrip(
		item: ModelBrowserItem,
		role: string,
		returnToRoles: boolean,
		scope?: ModelRoleSelectionScope,
		committedLevel?: ConfiguredThinkingLevel,
	): void {
		const scoped = scope ?? "global";
		const saved = this.source.editingScope
			? this.source.getRoleEffortSelection(role)
			: scoped === "project"
				? this.source.getProjectRoleEffortSelection(role)
				: this.source.getGlobalRoleEffortSelection(role);
		const selection =
			saved?.mode === "auto" && saved.selector && saved.selector !== item.selector ? undefined : saved;
		const options = this.thinkingOptionsFor(item.model, role);
		const current =
			committedLevel ??
			(selection?.mode === "auto"
				? AUTO_THINKING
				: selection?.mode === "fixed"
					? selection.level
					: this.source.modelRoleStorage === "project" && scope !== undefined
						? this.#thinkingLevelForScope(role, scope)
						: (this.#roles[role]?.thinkingLevel ?? ThinkingLevel.Inherit));
		const chips = thinkingChips(options);
		const preselect = options.indexOf(current);
		this.#strip = {
			kind: "thinking",
			item,
			role,
			scope,
			chips,
			index: preselect >= 0 ? preselect : 0,
			returnToRoles,
			initialThinkingLevel: current,
			initialSelection: selection,
		};
	}

	/** Registry lookup (case-insensitive, alias-aware; signed-out providers too) of a fallback entry's model. */
	#findFallbackModel(provider: string, id: string): ModelBrowserItem | undefined {
		const model = this.registry.find(provider, id);
		return model ? itemOf(model) : undefined;
	}

	/** A chain entry's model, effort and `@upstream` routing (an exact literal id wins over routing). */
	#parseFallbackEntry(
		raw: string,
	):
		| { provider: string; id: string; thinkingLevel?: ConfiguredThinkingLevel; upstream: string | undefined }
		| undefined {
		const trimmed = raw.trim();
		const parse = (pattern: string) =>
			parseModelString(pattern, {
				allowMaxSuffix: true,
				allowAutoAlias: true,
				isLiteralModelId: (provider, id) => this.#findFallbackModel(provider, id) !== undefined,
			});
		const literal = parse(trimmed);
		if (literal && this.#findFallbackModel(literal.provider, literal.id)) return { ...literal, upstream: undefined };
		const routing = splitUpstreamRouting(trimmed);
		if (!routing) return literal ? { ...literal, upstream: undefined } : undefined;
		const parsed = parse(routing.base.trim());
		return parsed ? { ...parsed, upstream: routing.upstream } : undefined;
	}

	#chooseSelector(target: AssignTarget): void {
		this.#strip = {
			kind: "selectorChoice",
			target,
			index: 0,
			chips: [
				{ label: t("overlaysModel.hub.strip.pickModel"), action: "assign" },
				{ label: t("overlaysModel.hub.strip.pattern"), action: "assign" },
			],
		};
	}

	#choosePattern(target: AssignTarget, previousKey?: string): void {
		const text =
			previousKey ??
			(target.kind === "fallback" && target.index !== null
				? this.fallbackChains()[target.role]?.[target.index]
				: undefined) ??
			"";
		this.#strip = { kind: "name", purpose: "pattern", target, previousKey, field: { text, cursor: text.length } };
		this.#configError = undefined;
	}

	#submitPattern(strip: Extract<StripState, { purpose: "pattern" }>): void {
		const selector = strip.field.text.trim();
		const target = strip.target;
		if (isRegexSelectorPattern(selector)) {
			try {
				if (selector.length === 3) throw new Error(t("overlaysModel.hub.error.regex"));
				new RegExp(selector.slice(3));
			} catch (error) {
				this.#configError = errorText(error);
				return;
			}
		} else {
			if (!selector.includes("/") || selector.startsWith("/") || selector.endsWith("/")) {
				this.#configError = t("overlaysModel.hub.error.selector");
				return;
			}
			if (
				target.kind === "fallbackKey" &&
				isGlobSelectorPattern(selector) &&
				!/^([^/*?[\]{}]+\/)+\*$/.test(selector)
			) {
				this.#configError = t("overlaysModel.hub.error.chainPattern");
				return;
			}
			try {
				assertValidSelectorPattern(selector);
			} catch {
				this.#configError = t("overlaysModel.hub.error.glob");
				return;
			}
		}
		this.#configError = undefined;
		if (target.kind === "fallbackKey") {
			const previous = strip.previousKey;
			if (selector !== previous && Object.hasOwn(this.fallbackChains(), selector)) {
				this.#configError = t("overlaysModel.hub.error.chainExists", { selector });
				return;
			}
			if (!previous) return this.#chooseSelector({ kind: "fallback", role: selector, index: null });
			if (
				selector !== previous &&
				(!this.callbacks.onFallbackChainKeyChange ||
					this.callbacks.onFallbackChainKeyChange(previous, selector) === false)
			)
				return;
			this.#strip = null;
			this.#sync();
			const index = this.#rolesRows.findIndex(row => row.kind === "chainKey" && row.role === selector);
			if (index >= 0) this.#selectRole(index);
		} else if (target.kind === "role") {
			const models = this.scoped ? this.#scopedModels.map(entry => entry.model) : this.registry.getAll("all");
			const { model } = this.source.resolveRoleValue(selector, models);
			if (!model || !this.source.getRoleInfo(target.role).accepts(model)) {
				this.#configError = t("overlaysModel.hub.error.patternModel");
				return;
			}
			this.#strip = null;
			this.#assignRole({ ...itemOf(model), selector }, target.role, true);
		} else this.#openPatternFallbackEffort(selector, target);
	}

	#activateSelectorChoice(target: AssignTarget, index: number): void {
		if (index === 1) return this.#choosePattern(target);
		this.#strip = null;
		if (target.kind === "role") this.#startAssign(target.role);
		else if (target.kind === "fallback") this.#startAssignFallback(target.role, target.index);
		else {
			this.#assigning = target;
			this.#startBrowsing();
		}
	}

	/** Edit an existing exact or pattern fallback without changing its selector on cancel. */
	#openFallbackThinkingStrip(row: { role: string; chainIndex: number }): void {
		const selector = this.fallbackChains()[row.role]?.[row.chainIndex];
		if (!selector) return;
		const target = { role: row.role, index: row.chainIndex };
		const resolved = this.resolveFallbackEntry(row.role, row.chainIndex);
		if (resolved) {
			this.#openFallbackChoice(resolved.item, target, selector);
		} else {
			this.#openPatternFallbackEffort(selector, target);
		}
	}

	#openPatternFallbackEffort(selector: string, target: { role: string; index: number | null }): void {
		const parsed = this.#parseFallbackEntry(selector);
		const canonical =
			parsed?.thinkingLevel === undefined
				? selector
				: `${parsed.provider}/${parsed.id}${parsed.upstream ? `@${parsed.upstream}` : ""}`;
		const saved =
			this.source.getFallbackEffortSelection(target.role, selector) ??
			this.source.getFallbackEffortSelection(target.role, canonical);
		const authoredLevel = parsed?.thinkingLevel;
		const options: ConfiguredThinkingLevel[] = [
			ThinkingLevel.Inherit,
			ThinkingLevel.Off,
			...(target.role === "effort" ? [] : [AUTO_THINKING]),
			...THINKING_EFFORTS,
		];
		const level =
			saved?.mode === "auto"
				? AUTO_THINKING
				: saved?.mode === "fixed"
					? saved.level
					: (authoredLevel ?? ThinkingLevel.Inherit);
		this.#strip = {
			kind: "patternEffort",
			selector: canonical,
			target,
			chips: thinkingChips(options),
			index: Math.max(0, options.indexOf(level)),
			initialSelection: saved,
		};
	}

	#openFallbackChoice(
		item: ModelBrowserItem,
		target: { role: string; index: number | null },
		previous?: string,
	): void {
		const saved = previous ? this.source.getFallbackEffortSelection(target.role, previous) : undefined;
		const parsed = previous ? this.#parseFallbackEntry(previous) : undefined;
		const options: ConfiguredThinkingLevel[] = [
			ThinkingLevel.Inherit,
			ThinkingLevel.Off,
			...(target.role === "effort" ? [] : [AUTO_THINKING]),
			...getSupportedEfforts(item.model),
		];
		const level =
			saved?.mode === "auto"
				? AUTO_THINKING
				: saved?.mode === "fixed"
					? saved.level
					: (parsed?.thinkingLevel ?? ThinkingLevel.Inherit);
		const routed = parsed?.upstream ? `${item.selector}@${parsed.upstream}` : item.selector;
		this.#strip = {
			kind: "thinking",
			item,
			role: target.role,
			fallbackTarget: target,
			fallbackSelector: routed,
			chips: thinkingChips(options),
			index: Math.max(0, options.indexOf(level)),
			returnToRoles: true,
			initialSelection: saved?.mode === "auto" && saved.selector && saved.selector !== routed ? undefined : saved,
		};
	}

	#saveRoleSelection(
		item: ModelBrowserItem,
		role: string,
		scope: ModelRoleSelectionScope | undefined,
		selection: HubEffortSelection,
	): void {
		const level =
			selection.mode === "auto"
				? AUTO_THINKING
				: selection.mode === "fixed"
					? selection.level
					: ThinkingLevel.Inherit;
		const result = this.callbacks.onAssign(item.model, role, level, item.selector, scope, selection);
		this.#finishAssignment(result, () => {
			this.#committed = { selector: item.selector, role, scope };
			this.#closeStrip();
			this.#sync();
		});
	}

	#acceptEffort(
		strip: Exclude<StripState, { kind: "name" | "selectorChoice" }>,
		level: ConfiguredThinkingLevel,
	): void {
		const pattern = strip.kind === "patternEffort";
		const selector = pattern ? strip.selector : (strip.fallbackSelector ?? strip.item.selector);
		const fallback = pattern ? strip.target : strip.fallbackTarget;
		let selection: HubEffortSelection;
		if (level === AUTO_THINKING) {
			if (!strip.toggle) {
				const saved = strip.initialSelection;
				const levels = pattern ? THINKING_EFFORTS : this.source.permittedEfforts(strip.item.model);
				strip.toggle = new EffortToggle(levels, saved?.mode === "auto" ? saved.allowed : undefined);
				strip.chips = thinkingChips(levels);
				strip.index = 0;
				return;
			}
			const allowed = strip.toggle.confirm();
			if (!allowed) {
				this.#configError = t("overlaysModel.hub.error.chooseEffort");
				return;
			}
			selection = fallback ? { mode: "auto", allowed } : { mode: "auto", allowed, selector };
		} else selection = level === ThinkingLevel.Inherit ? { mode: "inherit" } : { mode: "fixed", level };
		if (fallback) this.#commitFallbackSelection(selector, fallback, selection);
		else if (!pattern && strip.role) this.#saveRoleSelection(strip.item, strip.role, strip.scope, selection);
	}

	#toggleEffort(strip: Exclude<StripState, { kind: "name" }>): void {
		const level = strip.toggle?.options[strip.index];
		if (level !== undefined) strip.toggle?.toggle(level);
		this.#configError = undefined;
	}

	#closeStrip(): void {
		const strip = this.#strip;
		this.#strip = null;
		this.#configError = undefined;
		if ((strip?.kind === "scope" || strip?.kind === "thinking") && strip.returnToRoles) {
			this.#setActiveEntry("roles");
			this.#focus = "list";
		}
	}

	/** Apply the selected strip chip. */
	activateStripChip(): void {
		const strip = this.#strip;
		if (!strip || strip.kind === "name") return;
		const chip = strip.chips[strip.index];
		if (!chip) return;
		if (strip.kind === "selectorChoice") return this.#activateSelectorChoice(strip.target, strip.index);
		if (strip.kind === "patternEffort") {
			if (chip.thinkingLevel !== undefined)
				this.#acceptEffort(strip, strip.toggle ? AUTO_THINKING : chip.thinkingLevel);
			return;
		}
		switch (chip.action) {
			case "assign":
				if (chip.role) {
					this.#strip = null;
					this.#assignRole(strip.item, chip.role, false, chip.scope);
				}
				break;
			case "unassign": {
				const committed = this.#committed;
				// A repeat Enter on the row just committed is not a toggle back.
				const repeat =
					committed !== null &&
					committed.selector === strip.item.selector &&
					committed.role === chip.role &&
					committed.scope === chip.scope;
				if (chip.role && !repeat) {
					if (this.source.editingScope || this.source.modelRoleStorage === "project")
						this.callbacks.onUnassign(chip.role, chip.scope);
					else this.callbacks.onUnassign(chip.role);
					this.#sync();
				}
				this.#closeStrip();
				break;
			}
			case "fallback":
				this.#openFallbackChoice(strip.item, { role: "default", index: null });
				break;
			case "fallbackModel":
				this.#closeStrip();
				this.#startAssignFallback(strip.item.selector, null);
				break;
			case "fallbackProvider":
				this.#closeStrip();
				this.#startAssignFallback(`${strip.item.model.provider}/*`, null);
				break;
			case "scope":
				if (strip.role && chip.scope) {
					this.#strip = null;
					this.#assignRole(strip.item, strip.role, strip.returnToRoles, chip.scope);
				}
				break;
			case "thinking": {
				if (chip.thinkingLevel !== undefined)
					this.#acceptEffort(strip, strip.toggle ? AUTO_THINKING : chip.thinkingLevel);
				break;
			}
		}
		this.#bump();
	}

	/** Browse the whole catalog to assign `role` (its model preselected). */
	#startAssign(role: string): void {
		this.#assigning = { kind: "role", role };
		this.#startBrowsing();
		const current = this.#roles[role];
		if (current) this.browser.selectSelector(`${current.model.provider}/${current.model.id}`);
	}

	/** Browse to fill a chain slot: `index` replaces an entry, `null` appends. */
	#startAssignFallback(role: string, index: number | null): void {
		this.#assigning = { kind: "fallback", role, index };
		this.#startBrowsing();
		if (index === null) return;
		const selector = this.fallbackChains()[role]?.[index];
		if (selector) {
			// Suffixed entries carry effort the rows don't show: preselect by the base.
			const parsed = this.#parseFallbackEntry(selector);
			this.browser.selectSelector(parsed ? `${parsed.provider}/${parsed.id}` : selector);
		}
	}

	#startBrowsing(): void {
		this.#focus = "list";
		this.browser.setShowProvider(true);
		this.#setCandidateItems(this.#availableItems);
		this.browser.setQuery("");
	}

	/** Second step of "+ New fallback…": key the chain by the model or its whole provider. */
	#openFallbackKeyStrip(item: ModelBrowserItem): void {
		this.#strip = {
			kind: "role",
			item,
			chips: [
				{ label: `for ${item.selector}`, action: "fallbackModel" },
				{ label: `for ${item.model.provider}/*`, action: "fallbackProvider" },
			],
			index: 0,
			returnToRoles: false,
		};
	}

	#commitFallbackSelection(
		selector: string,
		target: { role: string; index: number | null },
		selection: HubEffortSelection,
	): boolean {
		const chain = [...(this.fallbackChains()[target.role] ?? [])];
		const index = target.index !== null && target.index < chain.length ? target.index : chain.length;
		if (index === chain.length) chain.push(selector);
		else chain[index] = selector;
		for (let i = chain.length - 1; i >= 0; i--) {
			if (i !== index && chain[i] === selector) chain.splice(i, 1);
		}
		if (this.callbacks.onFallbackChainChange?.(target.role, chain, { selector, selection }) === false) return false;
		this.#strip = null;
		this.#sync();
		this.browser.setQuery("");
		this.#setActiveEntry("roles");
		this.#focus = "list";
		const rowIndex = this.#rolesRows.findIndex(
			row => row.kind === "fallback" && row.role === target.role && row.selector === selector,
		);
		if (rowIndex >= 0) this.#roleIndex = rowIndex;
		return true;
	}

	/** Persist `role`'s chain through the host callback and rebuild dependent state. */
	#setFallbackChain(
		role: string,
		chain: string[],
		copiedSelections?: Readonly<Record<string, HubEffortSelection>>,
	): void {
		const applied =
			copiedSelections && Object.keys(copiedSelections).length > 0
				? this.callbacks.onFallbackChainChange?.(role, chain, undefined, copiedSelections)
				: this.callbacks.onFallbackChainChange?.(role, chain);
		if (applied !== false) this.#sync();
	}

	/** Take a snapshot, including the Auto allowlist, before the source can change. */
	#snapshotFallback(role: string, selector: string): { selector: string; selection?: HubEffortSelection } {
		const selection = this.source.getFallbackEffortSelection(role, selector);
		return {
			selector,
			selection:
				selection?.mode === "auto"
					? { ...selection, allowed: selection.allowed ? [...selection.allowed] : undefined }
					: selection
						? { ...selection }
						: undefined,
		};
	}

	/** Paste appends missing entries in yank order without replacing existing target metadata. */
	#pasteFallback(role: string): void {
		if (!this.#yankedFallback) return;
		const existing = this.fallbackChains()[role] ?? [];
		const chain = [...existing];
		const copiedSelections: Record<string, HubEffortSelection> = {};
		for (const { selector, selection } of this.#yankedFallback) {
			if (chain.includes(selector)) continue;
			chain.push(selector);
			if (selection) copiedSelections[selector] = structuredClone(selection);
		}
		if (chain.length !== existing.length) this.#setFallbackChain(role, chain, copiedSelections);
	}

	#cancelAssign(): void {
		this.#assigning = null;
		this.browser.setQuery("");
		this.#setActiveEntry("roles");
		this.#focus = "list";
	}

	#setCycleOrder(order: string[]): void {
		this.callbacks.onCycleOrderChange?.(order);
		this.#sync();
	}

	#submitNameStrip(): void {
		const strip = this.#strip;
		if (strip?.kind !== "name") return;
		if (strip.purpose === "pattern") return this.#submitPattern(strip);
		if (strip.purpose === "roleBudget") {
			const draft = strip.field.text.trim();
			const value = draft === "" ? undefined : Number(draft);
			if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
				this.#configError = t("overlaysModel.hub.error.tokenBudget");
				return;
			}
			if (this.callbacks.onRoleTokenBudgetChange?.(strip.role, value) === false) return;
			this.#configError = undefined;
			this.#strip = null;
			this.#sync();
			return;
		}
		if (strip.purpose === "description") {
			if (this.callbacks.onRoleDescriptionChange?.(strip.role, strip.field.text.trim()) === false) return;
			this.#strip = null;
			this.#sync();
			return;
		}
		if (strip.purpose === "compaction") {
			const value = strip.field.text;
			const result = this.callbacks.onCompactionPointChange?.(strip.model, value, compactionConfirmPending(strip));
			if (result?.kind === "error") {
				strip.error = result.message;
				strip.confirm = undefined;
				return;
			}
			if (result?.kind === "confirm") {
				strip.error = undefined;
				strip.confirm = { value, message: result.message };
				return;
			}
			this.#strip = null;
			this.#sync();
			return;
		}
		const name = strip.field.text.trim();
		const error = nameError(name, strip.purpose === "role" ? this.visibleRoleIds() : []);
		if (error) {
			strip.error = error;
			return;
		}
		if (strip.purpose === "preset") {
			this.#strip = null;
			this.callbacks.onSavePreset?.(name);
			this.#sync();
			return;
		}
		this.#strip = null;
		this.#startAssign(name);
	}

	/** Apply the previous/next saved preset (wrapping). */
	#switchPreset(delta: -1 | 1): void {
		const onSwitchPreset = this.callbacks.onSwitchPreset;
		const { names, active } = this.presets();
		if (!onSwitchPreset || names.length === 0) return;
		// Step from the last preset tried while nothing changed since (a refused switch writes nothing), else the active one.
		const cursor = this.#presetCursor;
		const base = cursor && (active === undefined || cursor.revision === this.source.revision) ? cursor.name : active;
		const current = base === undefined ? -1 : names.indexOf(base);
		const next = current < 0 ? (delta > 0 ? 0 : names.length - 1) : (current + delta + names.length) % names.length;
		const name = names[next];
		if (name === undefined) return;
		const settle = (): void => {
			this.#presetCursor = { name, revision: this.source.revision };
			this.#sync();
		};
		if (name === active) {
			settle();
			return;
		}
		this.#finishAssignment(onSwitchPreset(name), settle);
	}

	// ─── Input ──────────────────────────────────────────────────────────────
	get filterFocused(): boolean {
		return this.#filter !== undefined;
	}

	get rolesQuery(): string {
		return this.#roleSearch.text;
	}

	#overridesPanel?: ModelOverridesPanel;
	#variantsPanel?: ModelVariantsPanel;

	#variants(): ModelVariantsPanel {
		return (this.#variantsPanel ??= new ModelVariantsPanel({
			scope: () => this.source.editingScope,
			list: () => this.source.modelVariants ?? [],
			fields: () => this.source.modelVariantFields ?? [],
			models: () => this.registry.getAll("all"),
			save: variant => {
				if (!this.source.onSaveModelVariant) throw new Error(t("overlaysModel.hub.error.variantsReadOnly"));
				return this.source.onSaveModelVariant(variant);
			},
			remove: id => {
				if (!this.source.onDeleteModelVariant) throw new Error(t("overlaysModel.hub.error.variantsReadOnly"));
				return this.source.onDeleteModelVariant(id);
			},
			changed: () => {
				if (!this.#disposed) this.#sync();
			},
			back: () => {
				this.#focus = "scope";
			},
		}));
	}

	#overrides(): ModelOverridesPanel {
		return (this.#overridesPanel ??= new ModelOverridesPanel({
			list: () => {
				if (!this.registry.modelConfig) throw new Error(t("overlaysModel.hub.error.configUnavailable"));
				return this.registry.modelConfig.list();
			},
			schema: kind => this.registry.modelConfig?.schema(kind) ?? {},
			save: async (entry, original) => {
				if (!this.registry.modelConfig) throw new Error(t("overlaysModel.hub.error.configUnavailable"));
				await this.registry.modelConfig.save(entry, original);
				await this.registry.refresh("offline");
			},
			remove: async entry => {
				if (!this.registry.modelConfig) throw new Error(t("overlaysModel.hub.error.configUnavailable"));
				await this.registry.modelConfig.remove(entry);
				await this.registry.refresh("offline");
			},
			changed: () => {
				if (!this.#disposed) this.#sync();
			},
			back: () => {
				this.#focus = "scope";
			},
		}));
	}

	#folderPanel?: ModelConfigPanel;
	folderActions(): (typeof FOLDER_ACTIONS)[number][] {
		if (
			!this.source.modelFolders ||
			this.#strip ||
			this.#filter ||
			this.configPanel ||
			this.ruleEditor?.editing ||
			this.#assignmentPending ||
			this.#externalEditPending
		)
			return [];
		const entry = this.activeEntry();
		const selected =
			this.#focus === "list" && this.isBrowserView(entry) && !this.#pinnedFocused
				? this.browser.pickerSelected
				: null;
		return FOLDER_ACTIONS.filter(({ id }) => {
			switch (id) {
				case "folderNew":
					return true;
				case "folderMembership":
					return selected !== null && this.source.modelFolders!.entries.length > 0;
				case "folderRemove":
					return entry.folder !== undefined && selected !== null;
				case "folderRename":
				case "folderDelete":
					return entry.folder !== undefined && this.#focus === "scope";
				case "folderClear":
					return !!entry.folder?.models.length && this.#focus === "scope";
				case "folderRules":
					return entry.kind === "folder" && entry.folder !== undefined;
			}
		});
	}
	#runFolderAction(action: FolderAction): void {
		const source = this.source.modelFolders;
		if (!source) return;
		const folder = this.activeEntry().folder;
		const selector = this.browser.pickerSelected ?? undefined;
		const close = () => {
			this.#folderPanel = undefined;
			this.#focus = "scope";
		};
		if (action === "folderRules") {
			if (!folder) return;
			this.#folderPanel = new ModelFolderRulesPanel(
				folder.name,
				folder.rules,
				(rules, operation) => this.#applyFolderRules(folder.name, rules, operation),
				close,
			);
		} else if (action === "folderRemove") {
			if (!folder || !selector) return;
			try {
				source.save(
					source.entries.map(item =>
						item.name === folder.name ? { ...item, models: item.models.filter(id => id !== selector) } : item,
					),
				);
				this.#sync();
			} catch (error) {
				this.#configError = errorText(error);
			}
			return;
		} else {
			const previous = this.#focus;
			const restore = () => {
				this.#folderPanel = undefined;
				this.#focus = previous;
			};
			this.#folderPanel = new ModelFolderEditor(
				action,
				folder?.name,
				selector,
				() => source.entries,
				(folders, select) => {
					source.save(folders);
					restore();
					this.#sync();
					if (select !== undefined) this.#setActiveEntry("folder:" + select);
				},
				restore,
			);
		}
		this.#focus = "list";
	}
	#applyFolderRules(name: string, rules: ModelFolderRules, action: FolderRulesAction): string {
		const source = this.source.modelFolders;
		const folders = source?.entries;
		const folder = folders?.find(folder => folder.name === name);
		if (!source || !folders || !folder) throw new Error(t("overlaysModel.hub.error.folderMissing"));
		const models =
			action === "save"
				? folder.models
				: createModelFolderMatcher(() => this.source.modelPerf)(
						rules,
						this.registry.getAll("all"),
						folder.models,
						action === "force",
					);
		source.save(folders.map(candidate => (candidate === folder ? { ...folder, models, rules } : candidate)));
		this.#sync();
		if (action === "save") return t("overlaysModel.hub.folder.saved");
		if (action === "force") return t("overlaysModel.hub.folder.synced", { count: models.length });
		return t("overlaysModel.hub.folder.added", { count: models.length - folder.models.length });
	}
	get configPanel(): ModelConfigPanel | undefined {
		if (this.#folderPanel) return this.#folderPanel;
		const kind = this.activeEntry().kind;
		return kind === "variants" ? this.#variants() : kind === "overrides" ? this.#overrides() : undefined;
	}
	get configLocked(): boolean {
		const panel = this.configPanel;
		return !!panel && (panel.busy || panel.editing || !!panel.list.confirmation);
	}
	configStart(panel: ModelConfigPanel): number {
		const index = panel.list.rows.findIndex(row => row.value === panel.list.selected);
		return Math.max(0, index - Math.max(1, this.contentRows() - 4) + 1);
	}
	#panelKey(panel: ModelConfigPanel, raw: string): void {
		const key = decodeKey(raw, { kitty: false, backspaceIsCtrl: false });
		if (key) panel.key(key, Math.max(1, this.contentRows() - 4));
	}
	get ruleEditor(): ModelRuleEditor | undefined {
		const kind = this.activeEntry().kind;
		return kind === "effort" || kind === "context" ? this.#rules[kind] : undefined;
	}

	ruleStart(): number {
		return Math.max(0, (this.ruleEditor?.index ?? 0) - Math.max(1, this.contentRows() - 3) + 1);
	}

	get blocksMenuHistory(): boolean {
		return this.#externalEditPending || this.configLocked;
	}

	get canOpenConfig(): boolean {
		return (
			!this.configLocked &&
			!this.sessionOnly &&
			this.source.editingScope !== "session" &&
			!!this.callbacks.onOpenConfigFile &&
			!this.#externalEditPending &&
			!this.#assignmentPending &&
			!this.#disposed
		);
	}

	async #openConfig(): Promise<void> {
		if (!this.canOpenConfig) return;
		const entry = this.activeEntry();
		const compaction = this.#strip?.kind === "name" && this.#strip.purpose === "compaction";
		const section = compaction
			? "context"
			: (this.ruleEditor?.section ?? (entry.kind === "roles" ? "roles" : "overrides"));
		const row = this.#rolesRows[this.#roleIndex];
		const stored =
			section === "roles" &&
			this.#strip?.kind !== "name" &&
			this.source.modelRoleStorage === "project" &&
			row?.kind === "role"
				? this.source.getModelRoleSource(row.role)
				: "global";
		const scope =
			(section === "roles" ? this.source.editingScope : undefined) ?? (stored === "project" ? "project" : "global");
		this.#externalEditPending = true;
		try {
			await this.callbacks.onOpenConfigFile?.(section, scope);
			if (!this.#disposed) this.#sync();
		} catch (error) {
			if (!this.#disposed) this.#configError = errorText(error);
		} finally {
			this.#externalEditPending = false;
			if (!this.#disposed) this.#bump();
		}
	}

	get pinnedAction() {
		const entry = this.activeEntry();
		return entry.kind === "provider" && !this.#assigning && !this.sessionOnly
			? this.#options.pinnedProviders?.find(provider => provider.id === entry.providerId)?.action
			: undefined;
	}

	get pinnedFocused(): boolean {
		return this.#pinnedFocused && !!this.pinnedAction;
	}

	#pinnedKey(id: string): boolean {
		const action = this.pinnedAction;
		if (!action || this.#focus !== "list") return false;
		if (id === "e" && !this.#pinnedFocused) {
			const selected = this.browser.selected();
			if (selected) this.callbacks.onDefineMixture?.(selected.model.id);
		} else if ((id === "enter" || id === "space") && this.#pinnedFocused) action.onSelect();
		else if (id === "down") {
			const selected = this.browser.selected();
			this.browser.moveSelection(1, { wrap: false });
			this.#pinnedFocused = !selected || selected === this.browser.selected();
		} else if (id === "up" && this.#pinnedFocused) this.#pinnedFocused = false;
		else return false;
		return true;
	}

	get canCycleScope(): boolean {
		return (
			!this.configLocked &&
			!this.sessionOnly &&
			!!this.source.cycleScope &&
			!this.ruleEditor?.editing &&
			!this.#strip &&
			!this.#filter &&
			!this.#assignmentPending &&
			!this.#assigning &&
			!this.#externalEditPending &&
			!this.#disposed
		);
	}

	get scopeLabel(): string | undefined {
		const scope = this.source.editingScope;
		return !this.sessionOnly && scope ? t(`overlaysModel.hub.scope.${scope}`) : undefined;
	}

	#cycleScope(): void {
		if (!this.canCycleScope) return;
		this.source.cycleScope?.();
		this.#sync();
	}

	get canEditFacts(): boolean {
		return (
			!this.configPanel &&
			!this.sessionOnly &&
			!!this.callbacks.onEditFacts &&
			!this.ruleEditor?.editing &&
			!this.#strip &&
			!this.#filter &&
			!this.#assignmentPending &&
			!this.#assigning &&
			!this.#externalEditPending &&
			!this.#disposed
		);
	}

	#editFacts(): void {
		if (!this.canEditFacts) return;
		const entry = this.activeEntry();
		const model = this.rolesView()
			? this.roleRowModel()
			: this.#focus === "list" && !this.ruleEditor
				? this.browser.selected()?.model
				: undefined;
		this.callbacks.onEditFacts?.(model?.provider ?? entry.providerId, model);
	}

	#startFilter(): void {
		if (this.lockedView()) return;
		this.#pinnedFocused = false;
		this.#focus = "list";
		const roles = this.rolesView();
		const current = roles ? this.#roleSearch : { text: this.browser.query, cursor: this.browser.cursor };
		const filter = { roles, current, original: current, vim: undefined as VimEditor | undefined };
		this.#filter = filter;
		if (this.#options.vim) {
			filter.vim = new VimEditor({
				text: () => filter.current.text,
				cursor: () => filter.current.cursor,
				set: (text, cursor) => {
					if (this.#filter === filter) this.#editFilter({ text: text.replace(/[\r\n]/g, ""), cursor });
				},
				history: new UndoHistory(),
			});
			filter.vim.begin();
		}
	}

	#editFilter(next: LineState): void {
		const filter = this.#filter;
		if (!filter) return;
		filter.current = next;
		const error = compileMenuRegex(next.text)?.error;
		this.#configError = error ? "Invalid regex: " + error : undefined;
		if (filter.roles) {
			this.#roleSearch = next;
			this.#buildRolesRows();
			this.#roleIndex = 0;
		} else this.browser.editQuery(next);
	}

	#filterKey(key: KeyEvent): void {
		const filter = this.#filter!;
		if (key.id === "ctrl+c" || (key.id === "escape" && (!filter.vim || filter.vim.mode() === "normal"))) {
			this.#editFilter(key.id === "ctrl+c" ? { text: "", cursor: 0 } : filter.original);
			this.#filter = undefined;
			return;
		}
		if (key.id === "enter" || (printable(key) === undefined && selectKeyId(key) === "enter")) {
			if (!compileMenuRegex(filter.current.text)?.error) this.#filter = undefined;
			return;
		}
		if (filter.vim?.handle(key)) return;
		const before = filter.current;
		const next = literalEdit(before, key);
		if (next) {
			this.#editFilter(next);
			filter.vim?.edited(before);
		}
	}

	/** A key, as the old hub took it: strips first, then cancel, pane keys, the Roles view, the list. */
	handleKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		batch(() => {
			this.#handleKey(key);
			this.#bump();
		});
		return true;
	}

	#handleKey(key: KeyEvent): void {
		let id = selectKeyId(key);
		const cancelKey = matchesSelectCancel(key);
		if (this.#disposed || this.#externalEditPending) return;
		if (this.helpOpen) {
			if (cancelKey || key.id === "escape" || key.id === "enter" || key.text === "?") this.helpOpen = false;
			return;
		}
		if (!this.#strip && !this.#filter && !this.configLocked && !this.ruleEditor?.editing && key.text === "?") {
			this.helpOpen = true;
			return;
		}
		const rules = this.ruleEditor;
		const literal =
			this.#filter || this.#strip?.kind === "name" || this.configLocked || rules?.field || rules?.search.focused;
		if (this.#options.vim && !literal) {
			const previousG = this.#pendingG;
			this.#pendingG = false;
			if (key.id === "g" && !previousG) {
				this.#pendingG = true;
				return;
			}
			if (key.id === "shift+g" || key.text === "G" || (key.id === "g" && previousG)) {
				id = key.id === "g" ? "home" : "end";
				key = { ...key, id, text: undefined };
			}
		}
		if (!literal && !this.#strip && this.#focus === "scope" && (id === "home" || id === "end")) {
			const entry = this.#nearestNavigableEntry(id === "home" ? 0 : this.#entries.length - 1);
			if (entry) this.#setActiveEntry(entry.id);
			return;
		}
		if (key.id === "ctrl+g" && this.canOpenConfig && !new MenuKeyReader().read(key)) {
			void this.#openConfig();
			return;
		}
		if (this.#assignmentPending) {
			if (cancelKey) this.callbacks.onCancel();
			return;
		}
		if (this.#strip) {
			this.#handleStripKey(key);
			return;
		}
		if (this.#filter) return this.#filterKey(key);
		const folderAction = this.folderActions().find(action => action.key === key.id);
		if (folderAction) {
			if (key.kind !== "repeat") this.#runFolderAction(folderAction.id);
			return;
		}
		const panel = this.configPanel;
		if (panel) {
			if (panel.pending) return;
			if (this.configLocked || (this.#focus === "list" && !["tab", "shift+tab", "left", "ctrl+s"].includes(id))) {
				panel.key(key, Math.max(1, this.contentRows() - 4));
				return;
			}
			if (getKeybindings().matches(key, "tui.select.search")) {
				this.#focus = "list";
				panel.list.search.focus();
				return;
			}
			if (id === "enter" || id === "right" || id === "space") {
				this.#focus = "list";
				return;
			}
		}
		if (rules) {
			if (rules.editing) {
				rules.key(key, this.contentRows() - 3);
				return;
			}
			if (getKeybindings().matches(key, "tui.select.search")) {
				this.#focus = "list";
				rules.search.focus();
				return;
			}
			if (this.#focus === "scope" && ["enter", "right", "space"].includes(id)) {
				this.#focus = "list";
				return;
			}
			if (this.#focus === "list" && rules.key(key, this.contentRows() - 3)) return;
		}
		if (cancelKey) {
			this.cancel();
			return;
		}
		if (
			this.sessionOnly &&
			this.callbacks.onPickTask &&
			this.#options.taskModeKeys?.some(chord => chord === key.id)
		) {
			this.#taskMode = !this.#taskMode;
			const current = this.currentSelector;
			this.browser.setCurrentSelector(current);
			if (current) this.browser.selectSelector(current);
			return;
		}
		const entry = this.activeEntry();
		const rolesView = this.rolesView();
		const lockedView = this.lockedView();
		if (getKeybindings().matches(key, "tui.select.search")) return this.#startFilter();
		if (this.#options.vim) {
			if (id === "h") id = "left";
			else if (id === "l") id = "right";
			else if (id === "j") id = "down";
			else if (id === "k") id = "up";
		}
		if (id === "tab" || id === "shift+tab") {
			this.#focus = this.#focus === "scope" ? "list" : "scope";
			return;
		}
		if (key.id === "ctrl+s" && !new MenuKeyReader().read(key)) return this.#cycleScope();
		if (key.id === "alt+d") return this.#editFacts();
		if (id === "ctrl+r") {
			this.#refreshAllProviders();
			return;
		}
		if (id === "alt+r" || id === "f5") {
			if (entry.kind === "provider" && !entry.locked)
				this.#scheduleProviderRefresh(entry.providerId ?? "", { force: true });
			return;
		}
		if (id === "f6") {
			this.#manageAccess();
			return;
		}
		if (id === "f7") {
			this.#pickProviderIcon();
			return;
		}
		if (rolesView && (id === "ctrl+left" || id === "ctrl+right")) {
			this.#switchPreset(id === "ctrl+left" ? -1 : 1);
			return;
		}
		// Option+←/→ (ESC b / ESC f on macOS) step the tab strip on screen.
		if (id === "alt+left" || id === "alt+b" || id === "alt+right" || id === "alt+f") {
			const delta = id === "alt+left" || id === "alt+b" ? -1 : 1;
			if (rolesView) this.#moveRoleTab(delta);
			else this.#moveModelKind(delta);
			return;
		}
		// ←/→ switch panes; they never reach the query caret.
		if (id === "left") {
			this.#focus = "scope";
			this.#pinnedFocused = false;
			return;
		}
		if (id === "right") {
			if (this.#focus === "scope") this.#enterProvider(entry);
			if (rolesView || this.isBrowserView(entry)) this.#focus = "list";
			return;
		}
		if (this.#focus === "scope" && (id === "up" || id === "down")) {
			this.#moveSidebar(id === "up" ? -1 : 1);
			return;
		}
		if (rolesView) return this.#handleRolesKey(id === key.id ? key : { ...key, id, text: undefined });
		if (lockedView) {
			if (id === "enter") this.#requestLogin(entry);
			return;
		}
		if (this.#pinnedKey(id)) return;
		// Enter on the sidebar switches panes, like →.
		if (this.#focus === "scope" && id === "enter") {
			this.#enterProvider(entry);
			this.#focus = "list";
			this.#pinnedFocused = !!this.pinnedAction && !this.browser.selected();
			return;
		}
		if (!this.sessionOnly && id === "m" && this.callbacks.onCompactionPointChange) {
			const model = this.browser.selected()?.model;
			if (model) {
				const text = this.source.compactionPointFor?.(model)?.draft ?? "";
				this.#strip = { kind: "name", purpose: "compaction", model, field: { text, cursor: text.length } };
			}
			return;
		}
		if (id === key.id && printable(key) !== undefined && id !== "space") return;
		this.browser.handleKey(id === key.id ? key : { ...key, id, text: undefined });
	}

	/** The cancel ladder: close a strip, leave assign mode, clear the query, close the hub. */
	cancel(): void {
		if (this.configPanel && (this.configLocked || this.#focus === "list")) {
			this.#panelKey(this.configPanel, "\x1b");
			return;
		}
		if (this.ruleEditor?.back()) return;
		if (this.#assignmentPending) {
			this.callbacks.onCancel();
			return;
		}
		if (this.#strip) {
			this.#closeStrip();
			return;
		}
		if (this.#assigning !== null) {
			this.#cancelAssign();
			return;
		}
		if (this.rolesView() && this.#roleSearch.text) {
			this.#roleSearch = { text: "", cursor: 0 };
			this.#buildRolesRows();
			return;
		}
		if (this.isBrowserView(this.activeEntry()) && this.browser.query.length > 0) {
			this.browser.handleCancel();
			return;
		}
		this.callbacks.onCancel();
	}

	#handleStripKey(key: KeyEvent): void {
		const strip = this.#strip!;
		const id = selectKeyId(key);
		if (strip.kind === "name") {
			if (strip.focused === false) {
				if (key.id === "escape" || matchesSelectCancel(key)) {
					if (strip.purpose === "pattern" && !strip.previousKey) this.#chooseSelector(strip.target);
					else this.#closeStrip();
				} else if (getKeybindings().matches(key, "tui.select.search") || key.id === "enter") strip.focused = true;
				return;
			}
			if (key.id === "ctrl+c") return this.#closeStrip();
			if (key.id === "escape" || (printable(key) === undefined && matchesSelectCancel(key))) {
				strip.focused = false;
				return;
			}
			if (key.id === "enter" || (printable(key) === undefined && id === "enter")) return this.#submitNameStrip();
			const history = (strip.history ??= new UndoHistory());
			if (printable(key) === undefined && getKeybindings().matches(key, "tui.editor.undo")) {
				strip.field = history.undo(strip.field) ?? strip.field;
				strip.typing = false;
				return;
			}
			const next = literalEdit(strip.field, key);
			if (next) {
				const typing = !!printable(key)?.trim();
				if (next.text !== strip.field.text && !(typing && strip.typing)) history.push(strip.field);
				strip.typing = typing;
				strip.field = next;
				strip.error = undefined;
			}
			return;
		}
		if (matchesSelectCancel(key)) return this.#closeStrip();
		if (id === "home" || id === "end") {
			strip.index = id === "home" ? 0 : Math.max(0, strip.chips.length - 1);
			this.#committed = null;
			return;
		}
		if (strip.toggle && id === "space") {
			this.#toggleEffort(strip);
			return;
		}
		const back = id === "left" || id === "up" || id === "shift+tab";
		if (back || id === "right" || id === "down" || id === "tab") {
			const count = strip.chips.length;
			if (!count) return;
			const before = strip.index;
			strip.index = (strip.index + (back ? -1 : 1) + count) % count;
			// Moving within the strip re-arms the committed-row repeat guard.
			if (strip.index !== before) this.#committed = null;
			return;
		}
		if (id === "enter") this.activateStripChip();
	}

	#moveSidebar(delta: number): void {
		const count = this.#entries.length;
		if (count === 0) return;
		let index = Math.max(
			0,
			this.#entries.findIndex(entry => entry.id === this.#activeEntryId),
		);
		for (let step = 0; step < count; step++) {
			index = (index + delta + count) % count;
			const entry = this.#entries[index];
			if (entry && !this.#isHopSkipped(entry)) {
				// Landing on Roles cancels an assignment; other scopes keep it (scoping helps find the model).
				if (entry.kind === "roles") this.#assigning = null;
				this.#setActiveEntry(entry.id);
				return;
			}
		}
	}

	#moveModelKind(delta: -1 | 1): void {
		const at = Math.max(0, MODEL_KIND_TABS.indexOf(this.#modelKindTab));
		this.#modelKindTab = MODEL_KIND_TABS[(at + delta + MODEL_KIND_TABS.length) % MODEL_KIND_TABS.length] ?? "all";
		this.#applyModelKind();
	}

	#moveRoleTab(delta: -1 | 1): void {
		const at = Math.max(0, ROLE_TABS.indexOf(this.#roleTab));
		this.#setRoleTab(ROLE_TABS[(at + delta + ROLE_TABS.length) % ROLE_TABS.length] ?? "all");
	}

	#setRoleTab(tab: RoleTab): void {
		this.#roleTab = tab;
		this.#roleIndex = 0;
		this.#roleScrollStart = 0;
		this.#buildRolesRows();
	}

	/** Pick the kind tab `id` (unknown ids are ignored). */
	setModelKind(id: string | undefined): void {
		const kind = MODEL_KIND_TABS.find(candidate => candidate === id);
		if (!kind) return;
		this.#modelKindTab = kind;
		this.#applyModelKind();
		this.#bump();
	}

	/** Pick the role tab `id` (unknown ids are ignored). */
	setRoleTab(id: string | undefined): void {
		const tab = ROLE_TABS.find(candidate => candidate === id);
		if (!tab) return;
		this.#setRoleTab(tab);
		this.#bump();
	}

	/** Step the roles cursor one row past separators; wraps unless `wrap` is false. */
	#stepRoleIndex(from: number, delta: -1 | 1, wrap = true): number {
		const count = this.#rolesRows.length;
		if (count === 0) return 0;
		let index = from;
		for (let i = 0; i < count; i++) {
			const next = index + delta;
			if (next < 0 || next >= count) {
				if (!wrap) return from;
				index = (next + count) % count;
			} else index = next;
			if (this.#rolesRows[index]?.kind !== "separator") return index;
		}
		return from;
	}

	#selectRole(index: number): void {
		this.#roleIndex = index;
		this.#roleScrollStart = this.rolesWindow().start;
	}

	#handleRolesKey(key: KeyEvent): void {
		const id = selectKeyId(key);
		// The sidebar previews the Roles view: Enter/Space dive into the rows.
		if (this.#focus === "scope") {
			if (id === "enter" || id === "space") this.#focus = "list";
			return;
		}
		if (key.text === "G" || id === "end") return this.#selectRole(Math.max(0, this.#rolesRows.length - 1));
		if (id === "home") return this.#selectRole(0);
		switch (id) {
			case "up":
			case "down":
				this.#selectRole(this.#stepRoleIndex(this.#roleIndex, id === "up" ? -1 : 1));
				return;
			case "enter":
				this.runRolesAction("pick");
				return;
			case "backspace":
			case "delete":
				this.runRolesAction("clear");
				return;
			case "shift+up":
				this.runRolesAction("earlier");
				return;
			case "shift+down":
				this.runRolesAction("later");
				return;
		}
		const row = this.#rolesRows[this.#roleIndex];
		const character = printable(key);
		if ((this.#options.vim && character === "y") || id === "alt+y") {
			if (row?.kind === "role") {
				const model = this.#roles[row.role]?.model;
				if (model) {
					const selector = this.source.formatModelSelector(model);
					const saved = this.source.getRoleEffortSelection(row.role);
					const modelSelector = `${model.provider}/${model.id}`;
					let selection =
						saved?.mode === "auto" &&
						saved.selector &&
						saved.selector !== modelSelector &&
						saved.selector !== selector
							? undefined
							: saved;
					if (!selection) {
						const resolved = this.source.resolveRoleValue(this.source.getModelRole(row.role), [model]);
						if (resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined) {
							selection =
								resolved.thinkingLevel === AUTO_THINKING
									? { mode: "auto" }
									: resolved.thinkingLevel === ThinkingLevel.Inherit
										? { mode: "inherit" }
										: { mode: "fixed", level: resolved.thinkingLevel };
						}
					}
					this.#yankedFallback = [
						{
							selector,
							selection:
								selection?.mode === "auto"
									? { ...selection, allowed: selection.allowed ? [...selection.allowed] : undefined }
									: selection
										? { ...selection }
										: undefined,
						},
						...(this.fallbackChains()[row.role] ?? []).map(entry => this.#snapshotFallback(row.role, entry)),
					];
				}
			} else if (row?.kind === "fallback") {
				this.#yankedFallback = [this.#snapshotFallback(row.role, row.selector)];
			}
			return;
		}
		if ((this.#options.vim && character === "Y") || id === "alt+shift+y") {
			if (row?.kind === "fallback") {
				this.#yankedFallback = (this.fallbackChains()[row.role] ?? []).map(selector =>
					this.#snapshotFallback(row.role, selector),
				);
			}
			return;
		}
		if ((this.#options.vim && character === "p") || id === "alt+p") {
			if (row?.kind === "role" || row?.kind === "fallback" || row?.kind === "chainKey") {
				this.#pasteFallback(row.role);
			}
			return;
		}
		const action = character === undefined ? undefined : ROLES_ACTION_KEYS[character];
		if (action) this.runRolesAction(action);
	}

	#activateRolesRow(row: RolesRow): void {
		switch (row.kind) {
			case "role":
				this.#chooseSelector({ kind: "role", role: row.role });
				return;
			case "chainKey":
				this.#choosePattern({ kind: "fallbackKey" }, row.role);
				return;
			case "fallback":
				this.#chooseSelector({ kind: "fallback", role: row.role, index: row.chainIndex });
				return;
			case "newFallback":
				this.#chooseSelector({ kind: "fallbackKey" });
				return;
			case "newRole":
				this.#strip = { kind: "name", purpose: "role", field: { text: "", cursor: 0 } };
				return;
			case "separator":
				return;
		}
	}

	/** One Roles-view command on the selected row. */
	runRolesAction(action: RolesAction): void {
		const row = this.#rolesRows[this.#roleIndex];
		const role = row?.kind === "role" ? row.role : undefined;
		switch (action) {
			case "budget":
			case "description": {
				if (!role) return;
				const budget = action === "budget";
				if (budget ? !this.callbacks.onRoleTokenBudgetChange : !this.callbacks.onRoleDescriptionChange) return;
				const text = budget
					? String(this.source.getRoleTokenBudget?.(role) ?? "")
					: (this.source.getRoleInfo(role).description ?? "");
				this.#strip = {
					kind: "name",
					purpose: budget ? "roleBudget" : "description",
					role,
					field: { text, cursor: text.length },
				};
				return;
			}
			case "pick":
				if (row) this.#activateRolesRow(row);
				return;
			case "clear":
				if (role) this.#unassignRole(role);
				else if (row?.kind === "fallback") {
					const chain = [...(this.fallbackChains()[row.role] ?? [])];
					if (row.chainIndex >= chain.length) return;
					chain.splice(row.chainIndex, 1);
					this.#setFallbackChain(row.role, chain);
					this.#roleIndex = Math.min(this.#roleIndex, Math.max(0, this.#rolesRows.length - 1));
				} else if (row?.kind === "chainKey") this.#setFallbackChain(row.role, []);
				return;
			case "fallback":
				if (row?.kind === "newFallback") this.#activateRolesRow(row);
				else if (row && row.kind !== "newRole" && row.kind !== "separator")
					this.#chooseSelector({ kind: "fallback", role: row.role, index: null });
				return;
			case "cycle":
				if (role) {
					const order = this.cycleOrder();
					const at = order.indexOf(role);
					if (at >= 0) order.splice(at, 1);
					else order.push(role);
					this.#setCycleOrder(order);
				}
				return;
			case "earlier":
			case "later": {
				const delta = action === "earlier" ? -1 : 1;
				if (role) {
					const order = this.cycleOrder();
					const at = order.indexOf(role);
					const target = at + delta;
					if (at < 0 || target < 0 || target >= order.length) return;
					[order[at], order[target]] = [order[target]!, order[at]!];
					this.#setCycleOrder(order);
				} else if (row?.kind === "fallback") {
					const chain = [...(this.fallbackChains()[row.role] ?? [])];
					const target = row.chainIndex + delta;
					if (row.chainIndex >= chain.length || target < 0 || target >= chain.length) return;
					[chain[row.chainIndex], chain[target]] = [chain[target]!, chain[row.chainIndex]!];
					this.#setFallbackChain(row.role, chain);
					this.#roleIndex += delta;
				}
				return;
			}
			case "new":
				this.#strip = { kind: "name", purpose: "role", field: { text: "", cursor: 0 } };
				return;
			case "save":
				if (this.callbacks.onSavePreset)
					this.#strip = { kind: "name", purpose: "preset", field: { text: "", cursor: 0 } };
				return;
			case "nextPreset":
			case "prevPreset":
				this.#switchPreset(action === "nextPreset" ? 1 : -1);
				return;
			case "compaction": {
				if (!this.callbacks.onCompactionPointChange) return;
				const model = this.roleRowModel();
				if (!model) return;
				const draft = this.source.compactionPointFor?.(model)?.draft ?? "";
				this.#strip = { kind: "name", purpose: "compaction", model, field: { text: draft, cursor: draft.length } };
				return;
			}
			case "thinking":
				if (role) {
					const target = this.roleThinkingTarget(role);
					if (target) this.#openThinkingStrip(target.item, role, true, target.scope);
				} else if (row?.kind === "fallback") this.#openFallbackThinkingStrip(row);
				return;
		}
	}

	#manageAccess(): void {
		const url = this.manageUrl();
		if (url) this.callbacks.onManageAccess?.(url);
	}

	/**
	 * The provider whose icon the hub can set now: the open provider scope, in
	 * Tern only, when Tern has no logo for it (or the user already set one, so
	 * it can be changed back).
	 */
	iconProviderId(): string | undefined {
		const entry = this.activeEntry();
		const providerId = entry.kind === "provider" ? entry.providerId : undefined;
		if (!providerId || !this.callbacks.onPickProviderIcon || !nativeRendering()) return undefined;
		return ternLogo(providerId) && configuredProviderIconValue(providerId) === undefined ? undefined : providerId;
	}

	#pickProviderIcon(): void {
		const providerId = this.iconProviderId();
		if (providerId) this.callbacks.onPickProviderIcon?.(providerId);
	}

	#requestLogin(entry: SidebarEntry): void {
		if (entry.providerId && entry.oauth) this.callbacks.onLoginRequest?.(entry.providerId);
	}

	// ─── Pointer and native events ──────────────────────────────────────────

	/** A click on a sidebar entry: pick the scope (Roles dives into its rows; a second click on a locked provider logs in). */
	clickSidebarEntry(id: string | undefined): void {
		if (
			this.configLocked ||
			this.ruleEditor?.editing ||
			this.#externalEditPending ||
			this.#assignmentPending ||
			this.#strip
		)
			return;
		const clicked = this.#entries.find(entry => entry.id === id);
		if (!clicked || clicked.kind === "separator") return;
		if (
			this.#assigning &&
			(clicked.kind === "variants" ||
				clicked.kind === "overrides" ||
				clicked.kind === "effort" ||
				clicked.kind === "context")
		)
			return;
		batch(() => {
			const already = clicked.id === this.#activeEntryId;
			if (clicked.kind === "roles") this.#assigning = null;
			this.#setActiveEntry(clicked.id);
			this.#enterProvider(clicked);
			if (clicked.kind === "roles") this.#focus = "list";
			if (already && clicked.kind === "provider" && clicked.locked) this.#requestLogin(clicked);
			this.#bump();
		});
	}

	/**
	 * A pointer event at a cell of the hub painted `width` wide: sidebar
	 * (wheel pans, motion hovers, click picks), body (Roles rows or the model
	 * list), footer strip chips.
	 */
	routeMouse(
		event: { row: number; col: number; button: string; action: string },
		width: number,
		chipAt: (col: number) => number | undefined,
	): void {
		if (this.configPanel?.pending || this.#disposed || this.#externalEditPending || this.#assignmentPending) return;
		const rows = this.contentRows();
		const { sidebar } = hubGeometry(width, this.#entries);
		const footerRow = rows + 2;
		const content = event.row - 1;
		const inContent = content >= 0 && content < rows;
		const overSidebar = inContent && event.col >= 2 && event.col < 2 + sidebar;
		const overBody = inContent && event.col >= 2 + sidebar + 3 && event.col < width - 2;
		const bodyLine = content - 1;
		const wheel = event.button === "wheel-up" ? -1 : event.button === "wheel-down" ? 1 : 0;
		const click = event.button === "left" && event.action === "press";
		const entry = this.activeEntry();
		const rolesView = this.rolesView();
		batch(() => {
			if (event.row === footerRow && this.#strip) {
				const strip = this.#strip;
				const index = chipAt(event.col);
				if (click && strip.kind !== "name" && index !== undefined) {
					strip.index = index;
					// A pointer activation is deliberate: it re-arms the committed-row guard.
					this.#committed = null;
					this.activateStripChip();
				}
			} else if (wheel !== 0 && event.action === "press") {
				if (overSidebar) {
					this.#sidebarScroll = Math.max(
						0,
						Math.min(this.sidebarScroll() + wheel, Math.max(0, this.#entries.length - rows)),
					);
					this.#sidebarHover = this.#sidebarEntryAt(content);
				} else if (overBody) {
					if (rolesView) this.#selectRole(this.#stepRoleIndex(this.#roleIndex, wheel > 0 ? 1 : -1, false));
					else if (this.isBrowserView(entry) && bodyLine > 0)
						this.browser.wheel(wheel, this.#browserRow(bodyLine));
				}
			} else if (event.action === "move") {
				this.#sidebarHover = overSidebar ? this.#sidebarEntryAt(content) : null;
				if (overBody && rolesView) {
					const line = bodyLine - 1;
					const window = this.rolesWindow();
					this.#roleHover = line >= 0 && line < window.end - window.start ? line + window.start : null;
				} else {
					this.#roleHover = null;
					if (overBody && this.isBrowserView(entry) && bodyLine > 0)
						this.browser.hover(this.#browserRow(bodyLine));
					else this.browser.clearHover();
				}
			} else if (click) {
				if (overSidebar) {
					const index = this.#sidebarEntryAt(content);
					this.clickSidebarEntry(index === null ? undefined : this.#entries[index]?.id);
				} else if (overBody) {
					const panel = this.configPanel;
					if (panel) {
						const row = panel.list.rows[this.configStart(panel) + bodyLine - 3];
						if (bodyLine >= 3 && row && !panel.field) {
							this.#focus = "list";
							panel.list.select(row.value, panel.list.selected === row.value);
						}
					} else if (this.ruleEditor) {
						const index = this.ruleStart() + bodyLine - 2;
						const row = this.ruleEditor.rows[index];
						if (bodyLine >= 2 && row) {
							this.#focus = "list";
							this.ruleEditor.pick(row.id, index === this.ruleEditor.index);
						}
					} else if (rolesView) {
						this.#focus = "list";
						const line = bodyLine - 1;
						const window = this.rolesWindow();
						if (line >= 0 && line < window.end - window.start) {
							const index = line + window.start;
							const row = this.#rolesRows[index];
							if (row && row.kind !== "separator") {
								if (index === this.#roleIndex) this.#activateRolesRow(row);
								else this.#selectRole(index);
							}
						}
					} else if (this.lockedView()) {
						if (bodyLine === this.lockedLoginLine(entry)) this.#requestLogin(entry);
					} else if (this.isBrowserView(entry) && bodyLine > 0) {
						if (this.pinnedAction && bodyLine === this.browser.maxVisible + 3) {
							this.pinnedAction.onSelect();
							return;
						}
						this.#pinnedFocused = false;
						const row = this.#browserRow(bodyLine);
						if (row !== null) this.browser.click(row);
					}
				}
			}
			this.#bump();
		});
	}

	/** The body line (rows after the status row) of the locked pane's login row; OAuth providers only. */
	lockedLoginLine(entry: SidebarEntry): number | null {
		// Blank, warning, blank, how-to, then the login row.
		return entry.oauth ? 4 : null;
	}

	/** The browser's window row under body line `bodyLine` (the status and kind rows sit above it). */
	#browserRow(bodyLine: number): number | null {
		const line = bodyLine - 1 - 2;
		return line >= 0 && line < this.browser.maxVisible ? line : null;
	}

	#sidebarEntryAt(content: number): number | null {
		const index = this.sidebarScroll() + content;
		return index >= 0 && index < this.#entries.length ? index : null;
	}

	/** A picker event: rows, actions (roles commands, tabs, strip chips, refresh, login…). */
	handleEvent(event: { type: "select" | "activate" | "action"; item?: string; act?: string; value?: string }): void {
		batch(() => {
			this.#handleEvent(event);
			this.#bump();
		});
	}

	#handleEvent(event: { type: "select" | "activate" | "action"; item?: string; act?: string; value?: string }): void {
		if (this.#disposed || this.#externalEditPending) return;
		if (this.helpOpen) {
			this.helpOpen = false;
			return;
		}
		if (event.type === "action" && event.act === "close") {
			this.cancel();
			return;
		}
		if (this.#assignmentPending) return;
		const entry = this.activeEntry();
		const rolesView = this.rolesView();
		if (event.type !== "action") {
			if (this.#strip || event.item === undefined) return;
			const panel = this.configPanel;
			if (panel) {
				if (!panel.pending && !panel.field) {
					this.#focus = "list";
					panel.list.select(event.item, event.type === "activate");
				}
				return;
			}
			if (this.ruleEditor) {
				this.#focus = "list";
				this.ruleEditor.pick(event.item, event.type === "activate");
				return;
			}
			if (rolesView) {
				const index = this.#rolesRows.findIndex((row, i) => rolesRowKey(row, i) === event.item);
				const row = this.#rolesRows[index];
				if (!row || row.kind === "separator") return;
				this.#focus = "list";
				this.#selectRole(index);
				if (event.type === "activate") this.#activateRolesRow(row);
				return;
			}
			if (this.isBrowserView(entry) && this.browser.routePickerItem(event.item, event.type === "activate"))
				this.#focus = "list";
			return;
		}
		const act = event.act ?? "";
		const folderAction = this.folderActions().find(action => action.id === act);
		if (folderAction) return this.#runFolderAction(folderAction.id);
		if (act === "cycleScope") return this.#cycleScope();
		if (act === "modelFacts") return this.#editFacts();
		if (act === "openConfig") {
			void this.#openConfig();
			return;
		}
		if (this.configPanel && act !== "scope") {
			if (act === "configConfirm") {
				this.#focus = "list";
				this.#panelKey(this.configPanel, "\r");
			}
			return;
		}
		if (this.ruleEditor && act !== "scope") {
			if (act === "ruleConfirm") this.ruleEditor.confirm();
			else if (act === "ruleDelete") this.ruleEditor.mutate(0);
			else if (act === "ruleUp" || act === "ruleDown") this.ruleEditor.mutate(act === "ruleUp" ? -1 : 1);
			return;
		}
		if (act === "pinned" && !this.#strip && !this.#filter) return this.pinnedAction?.onSelect();
		if (act === "editMixture" && this.pinnedAction && !this.#strip && !this.#filter) {
			const selected = this.browser.selected();
			if (selected) this.callbacks.onDefineMixture?.(selected.model.id);
			return;
		}
		if (act.startsWith("roles:")) {
			if (!rolesView || this.#strip) return;
			this.#focus = "list";
			this.runRolesAction(act.slice("roles:".length) as RolesAction);
			return;
		}
		switch (act) {
			case "scope":
				this.clickSidebarEntry(event.value);
				return;
			case "tab":
				if (rolesView) this.setRoleTab(event.value);
				else this.setModelKind(event.value);
				return;
			case "strip": {
				const strip = this.#strip;
				const index = Number(event.value);
				if (!strip || strip.kind === "name" || !Number.isInteger(index) || !strip.chips[index]) return;
				strip.index = index;
				this.#committed = null;
				if (strip.toggle) this.#toggleEffort(strip);
				else this.activateStripChip();
				return;
			}
			case "stripApply":
				this.#committed = null;
				this.activateStripChip();
				return;
			case "roleName":
			case "presetName":
			case "compactionPoint":
				this.#submitNameStrip();
				return;
			case "cancel":
				if (this.#strip) this.#closeStrip();
				return;
			case "clear":
				if (this.browser.query.length > 0) this.browser.handleCancel();
				return;
			case "assign": {
				if (this.#strip || !this.isBrowserView(entry)) return;
				const selected = this.browser.pickerSelected;
				if (!selected) return;
				this.#focus = "list";
				this.browser.routePickerItem(selected, true);
				return;
			}
			case "refreshAll":
				this.#refreshAllProviders();
				return;
			case "refresh":
				if (entry.kind === "provider" && !entry.locked)
					this.#scheduleProviderRefresh(entry.providerId ?? "", { force: true });
				return;
			case "login":
				if (this.lockedView()) this.#requestLogin(entry);
				return;
			case "manage":
				this.#manageAccess();
				return;
			case "icon":
				this.#pickProviderIcon();
				return;
		}
	}
}

/** Why `name` can't be used for a new role or preset (`taken` lists names already in use), else `undefined`. */
function nameError(name: string, taken: readonly string[]): string | undefined {
	if (name.length === 0) return "Enter a name";
	if (isValidModelPresetName(name)) return taken.includes(name) ? `Role "${name}" already exists` : undefined;
	if (/\s/.test(name)) return "No spaces: use - or _ between words";
	if (!/^[a-zA-Z]/.test(name)) return "Start with a letter";
	return `Use only ${NAME_INPUT_HINT}`;
}

/** A browser row for `model`. */
function itemOf(model: Model): ModelBrowserItem {
	return { provider: model.provider, id: model.id, model, selector: `${model.provider}/${model.id}` };
}

/** Thinking strip chips for `options`. */
function thinkingChips(options: readonly ConfiguredThinkingLevel[]): StripChip[] {
	return options.map(level => ({
		label: getConfiguredThinkingLevelMetadata(level).label,
		action: "thinking",
		thinkingLevel: level,
	}));
}

/** How long ago a discovery fetch ran. */
function discoveryAge(fetchedAt: number | undefined): string | undefined {
	if (!fetchedAt) return undefined;
	const ms = Math.max(0, Date.now() - fetchedAt);
	return ms < 60_000 ? "less than a minute ago" : `${Math.round(ms / 60_000)}m ago`;
}
