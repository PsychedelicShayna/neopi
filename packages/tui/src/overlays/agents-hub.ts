/**
 * Fullscreen /agents hub, shown on the alternate screen like /models.
 *
 * The scope strip and the roster stay on the left; the selected agent's
 * editable definition fills the right. Settings overrides retain their separate strip
 * because changing them does not modify the definition file.
 */

import { t } from "@oh-my-pi/pi-utils/i18n";
import type { Model } from "@oh-my-pi/pi-ai";
import type {
	TspPickerAction,
	TspPickerColumn,
	TspPickerItem,
	TspPrefsProps,
	TspPrefsRow,
	TspSpan,
} from "@oh-my-pi/pi-wire";
import { compileMenuRegex } from "../menu-search";
import {
	type Component,
	FuzzyQuery,
	Input,
	matchesKey,
	routeSgrMouseInput,
	type SgrMouseEvent,
	type TUI,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../index";
import { code, col, md, node, row, span, text } from "../native/describe";
import type { DescribeContext, NativeChild, NativeNode, NativeUiEvent } from "../native/node";
import { actionHint, type NativeHint, hintsRow, overlayCard } from "../native/overlay";
import { bindingKeys, CLOSE_ACTION, type PickerEvent, picker, pickerEvent, pickerQuery } from "../native/picker";
import type { AgentSource } from "../tools/task";
import { shortenPath } from "../render/render-utils";
import { sanitizeDisplaySingleLine } from "./extensions/display-text";
import { theme } from "../theme";
import { provenanceSuffix } from "../theme/provenance";
import { matchesSelectCancel } from "../keybinding-matchers";
import { getKeybindings } from "../keybindings";
import { formatKeyHint } from "../app-keybindings";
import { editorKey } from "../chrome/keybinding-hints";
import { MenuHelp, menuHintLines } from "../components/menu-hints";
import { COPY_SCOPE_KEY, copyScopeLabel, copyScopeProvenance } from "../components/copy-to-scope";
import {
	buildBrowserItems,
	ModelBrowser,
	type ModelBrowserItem,
	type ModelBrowserSource,
	sortModelItems,
} from "./model-browser";
import { divider, row as boxRow } from "../chrome/overlay-box";
import { HubFrame, type StripChip as HubStripChip, type StripState as HubStripState } from "./hub-frame";
import { adjacentScope, ScopeSection, type ScopeView, scopeLabel } from "../components/scope-section";
import { SETTINGS_FILE_SCOPES, type SettingsFileScope } from "./settings-defs";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	type MenuNavAction,
	type MenuSearchState,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import {
	AgentDefinitionEditor,
	type AgentDefinitionDraft,
	type AgentDefinitionInspection,
	type AgentDefinitionNavigationState,
	type AgentDefinitionScope,
	type AgentEditorDeps,
} from "./agent-definition-editor";

/** One agent with its per-agent settings overrides resolved for display. */
export interface HubAgent extends AgentDefinitionDraft {
	source: AgentSource;
	filePath?: string;
	/** The writable scope whose agents directory holds this file; absent for plugin and bundled definitions. */
	scope?: AgentDefinitionScope;
	/** Loaded from an extension or plugin root: read-only here, overridable by saving into a scope. */
	plugin?: boolean;
	/** Where the definition that wins this name lives, when it is not this one. */
	overriddenBy?: AgentDefinitionScope | "plugin" | "bundled";
	disabled: boolean;
	globallyDisabled?: boolean;
	/** File-local activation is independent of the name-based global ban. */
	scopeEnabled?: boolean;
	/** `task.agentModelOverrides[name]` as a comma-joined pattern list. */
	overrideModel?: string;
	/** `task.agentPrewalk[name]`: "on", "off", or a model pattern. */
	prewalkOverride?: string;
	/** `task.agentAdvisor[name]`: "on", "off", or a model pattern. */
	advisorOverride?: string;
}

const SOURCE_LABEL: Record<AgentSource | "plugin", string> = {
	get project() {
		return t("overlays.agents_hub.source_project");
	},
	get user() {
		return t("overlays.agents_hub.source_user");
	},
	get session() {
		return t("overlays.agents_hub.source_session");
	},
	get bundled() {
		return t("overlays.agents_hub.source_bundled");
	},
	get plugin() {
		return t("overlays.agents_hub.plugin_source");
	},
};

/** The scope strip sits on frame row 1, above a divider on row 2. */
const SCOPE_ROW = 1;
const SCOPE_ROWS = 2;
/** Reserved Preferences section hosting the shared scope strip. */
const PREFS_CHROME = "agents-chrome";

/** Frame width from which roster rows widen the sidebar for their source tags. */
const ROSTER_TAGS_MIN_WIDTH = 100;
/** Border, divider and padding columns around the roster and detail panes. */
const FRAME_CHROME_WIDTH = 7;
/**
 * Detail pane floor: the editor's 32-column label column plus room for values
 * (SelectList hides descriptions narrower than 11 columns).
 */
const DETAIL_MIN_WIDTH = 51;

/** The strip's file scope names the user scope `global`; agent definitions call it `user`. */
function definitionScope(scope: SettingsFileScope): AgentDefinitionScope {
	return scope === "global" ? "user" : scope;
}

function fileScope(scope: AgentDefinitionScope): SettingsFileScope {
	return scope === "user" ? "global" : scope;
}

/** Where a definition comes from, as the roster labels it. */
function originLabel(agent: HubAgent): string {
	return SOURCE_LABEL[agent.plugin ? "plugin" : agent.source];
}

/** The definition fields alone: provenance and settings overrides never reach a saved file. */
function definitionDraft(agent: HubAgent): AgentDefinitionDraft {
	const {
		source: _source,
		filePath: _filePath,
		scope: _scope,
		plugin: _plugin,
		overriddenBy: _overriddenBy,
		disabled: _disabled,
		globallyDisabled: _globallyDisabled,
		scopeEnabled: _scopeEnabled,
		overrideModel: _overrideModel,
		prewalkOverride: _prewalkOverride,
		advisorOverride: _advisorOverride,
		...draft
	} = agent;
	return draft;
}

/** Plugin definitions sort before bundled ones; both follow the scope's own definitions. */
const ORIGIN_ORDER = (agent: HubAgent): number => (agent.scope ? 0 : agent.plugin ? 1 : 2);
/** Per-agent override columns of the config picker; lower priorities hide first. */
const AGENT_COLUMNS: readonly TspPickerColumn[] = [
	{
		id: "model",
		get head() {
			return t("settings.tab.model.label");
		},
		format: "text",
		priority: 4,
		min: 8,
	},
	{
		id: "prewalk",
		get head() {
			return t("settings.group.prewalk");
		},
		format: "text",
		priority: 2,
	},
	{
		id: "advisor",
		get head() {
			return t("settings.group.advisor");
		},
		format: "text",
		priority: 3,
	},
];
const ORIGIN_COLUMN: TspPickerColumn = {
	id: "source",
	get head() {
		return t("overlays.agents_hub.column_source");
	},
	format: "dim",
	priority: 1,
};

/** A body row of the agent list: an agent or the trailing "+ New agent…". */
type ListRow = { kind: "agent"; agent: HubAgent } | { kind: "new" };

/** The per-agent knob a strip or the model browser is editing. */
export type PropertyKind = "model" | "prewalk" | "advisor";

type StripChip = HubStripChip<
	| { kind: "toggle" }
	| { kind: "property"; property: PropertyKind }
	| { kind: "set"; property: PropertyKind; value: string | undefined }
	| { kind: "pick"; property: PropertyKind }
	| { kind: "pattern"; property: PropertyKind }
>;

type StripState =
	| (HubStripState<StripChip> & { kind: "chips"; agent: HubAgent; property?: PropertyKind })
	| { kind: "pattern"; agent: HubAgent; property: PropertyKind; input: Input };

/** Runtime-owned discovery, settings, generation and persistence. */
export interface AgentsHubDeps {
	browserSource: ModelBrowserSource;
	loadAgents: () => Promise<HubAgent[]>;
	/** Concrete session and project that supplied this roster, for menu history. */
	historyTarget?: string;
	getAvailableModels: () => Model[];
	effectiveModelPatterns: (agent: HubAgent) => string[];
	resolvePatterns: (patterns: string[]) => string | undefined;
	effectivePrewalkPattern: (agent: HubAgent) => string | undefined;
	effectiveAdvisorPattern: (agent: HubAgent) => string | undefined;
	/** Persist one agent's enabled state; other agents are untouched. */
	setAgentDisabled: (name: string, options: { disabled: boolean }) => void;
	/** Persist one agent's override for `property`; `undefined` clears it. Other agents are untouched. */
	setAgentOverride: (property: PropertyKind, name: string, value: string | undefined) => void;
	editor: Omit<
		AgentEditorDeps,
		"existing" | "save" | "remove" | "createMissing" | "inspect" | "browserSource" | "definitionPath"
	>;
	/**
	 * `destinations` are the concrete scope directories pinned when the draft started; Save refuses
	 * when the scope's directory has changed since. Absent, the last load's directories apply.
	 */
	saveDefinition: (
		scope: AgentDefinitionScope,
		definition: AgentDefinitionDraft,
		original?: HubAgent,
		destinations?: AgentDefinitionDestinations,
		operation?: "copy" | "enable" | "disable",
	) => Promise<string>;
	/** Concrete directory of each writable scope, as of the last `loadAgents`. */
	definitionDestinations?: () => AgentDefinitionDestinations;
	/** False when the session has no artifact directory to hold session definitions. */
	sessionScopeAvailable?: () => boolean;
	/** Delete the file backing a user, project or session definition. */
	deleteDefinition?: (agent: HubAgent, destinations?: AgentDefinitionDestinations) => Promise<void>;
	/** Edit the exact backing file in the configured external editor. */
	openDefinitionFile?: (filePath: string, destinations?: AgentDefinitionDestinations) => Promise<void>;
	/** Effective facts and findings for a draft; `original` is the definition being edited, if any. */
	inspectDefinition?: (definition: AgentDefinitionDraft, original?: HubAgent) => AgentDefinitionInspection;
	dispose?: () => void;
}

export interface AgentsHubCallbacks {
	onCancel: () => void;
}

type AgentStripNavigationState =
	| { kind: "chips"; agentName: string; property?: PropertyKind; index: number; start: number }
	| { kind: "pattern"; agentName: string; property: PropertyKind; value: string; cursor: number };

/** Concrete directories pinned when a draft starts; null means the scope could not be resolved. */
export type AgentDefinitionDestinations = Readonly<Partial<Record<AgentDefinitionScope, string | null>>>;

interface AgentsHubNavigationSnapshot {
	scope: SettingsFileScope;
	target?: string;
	selectedRow?: string;
	search: MenuSearchState;
	listViewport?: MenuViewportPosition;
	notice: string | null;
	strip: AgentStripNavigationState | null;
	assigning?: {
		agentName: string;
		property: PropertyKind;
		browser: unknown;
		parent: AgentStripNavigationState | null;
	};
	create?: AgentDefinitionNavigationState & { original?: HubAgent; destinations?: AgentDefinitionDestinations };
	definitionFocused?: boolean;
}

/** Definitions whose origin and name repeat another loaded definition's. */
const SHARED_ROW_IDS = new WeakSet<HubAgent>();

/** Stable native list-item id of an agent-list row. */
function listRowId(rowDef: ListRow): string {
	if (rowDef.kind === "new") return "new";
	const { agent } = rowDef;
	const base = `agent:${agent.plugin ? "plugin" : agent.source}:${agent.name}`;
	// Two files can declare one name; only then does the path join the id.
	return SHARED_ROW_IDS.has(agent) ? `${base}:${agent.filePath ?? ""}` : base;
}

/** All `tokens` (prepared once per query) fuzzy-match the agent's searchable text. */
function matchAgent(agent: HubAgent, tokens: readonly FuzzyQuery[]): boolean {
	// Not memoized: `overrideModel` is edited in place, and the module index
	// cache already reuses the per-text index for unchanged agents.
	const text = `${agent.name} ${agent.description} ${originLabel(agent)} ${agent.overrideModel ?? ""}`;
	return tokens.every(token => token.match(text).matches);
}

/**
 * The fullscreen agents hub component. Hosted via
 * `ui.showOverlay(..., { fullscreen: true })`; the host must call
 * {@link AgentsHubComponent.dispose} when the overlay closes.
 */
export class AgentsHubComponent implements Component, ScopeView {
	#tui: TUI;
	#deps: AgentsHubDeps;
	#callbacks: AgentsHubCallbacks;

	#allAgents: HubAgent[] = [];
	#scope: SettingsFileScope = "project";
	readonly #scopeSection = new ScopeSection(this);

	#rows: ListRow[] = [];
	#rowIndex = 0;
	#rowHover: number | null = null;
	#listScroll = 0;
	readonly #viewport = new MenuViewport();
	#rowCounts: number[] = [];
	readonly #keys = new MenuKeyReader();
	readonly #help = new MenuHelp(undefined, () =>
		this.#definitionFocused
			? `r ${t("overlays.agents_hub.generate_field")} · R ${t("overlays.agents_hub.generate_with_comment")}${this.#canDeleteDefinition(this.#editingOriginal) ? t("overlays.agent_definition_editor.delete_key") : ""}`
			: "",
	);
	readonly #rowMotion = {
		move: (delta: number) => this.#moveRow(this.#rowIndex + delta),
		moveToBoundary: (edge: "first" | "last") => this.#moveRow(edge === "first" ? 0 : this.#rows.length - 1),
	};
	/** Explicit slash-focused search; normal-mode letters never edit it. */
	readonly #search = new MenuSearchField();
	#retargetBlocked = false;
	/** Why the last scope request was refused; cleared by the next key. */
	#scopeNotice: string | undefined;
	#notice: string | null = null;
	#loadError: string | null = null;

	#strip: StripState | null = null;
	#stripStart = 0;
	#stripVisibleItems = 1;
	/** Non-null while the body shows the model browser for one agent property. */
	#assigning: { agent: HubAgent; property: PropertyKind } | null = null;
	#browser: ModelBrowser;
	#assignParent: AgentStripNavigationState | null = null;
	#restoringNavigation = false;
	#pendingOperations = 0;
	#reloading = false;
	#disposed = false;
	onNavigationVisit?: (page: string, previousSnapshot: unknown) => void;

	#definitionEditor: AgentDefinitionEditor | null = null;
	#editingOriginal: HubAgent | undefined;
	/** Concrete scope directories the open draft pinned when it started. */
	#draftDestinations: AgentDefinitionDestinations | undefined;
	#definitionFocused = false;
	#bodyStatusRows = 0;

	/** Bumped on every visible-state change; the described node is rebuilt when it moves. */
	#nativeVersion = 0;
	#nativeCache: { version: number; sheet: boolean; node: NativeNode } | undefined;

	#renderBodyPane = (width: number, height: number | undefined): readonly string[] => {
		const rows = Math.max(1, Math.floor(height ?? 10));
		const status = this.#statusRow(width);
		const lines: string[] = status ? [status] : [];
		this.#bodyStatusRows = lines.length;
		if (this.#assigning) {
			this.#browser.setMaxVisible(rows - lines.length - 5);
			this.#browser.setFocused(true);
			lines.push(...this.#browser.render(width));
		} else if (this.#definitionEditor) {
			lines.push(...this.#definitionEditor.renderEmbedded(width, rows - lines.length, this.#definitionFocused));
		} else {
			lines.push(theme.fg("dim", t("overlays.agents_hub.create_agent_hint")));
		}
		while (lines.length < rows) lines.push("");
		return lines.slice(0, rows);
	};
	readonly #frame: HubFrame = new HubFrame(
		"Agents",
		{ min: 22, max: 32 },
		(width, rows) => this.#renderList(width, rows),
		this.#renderBodyPane,
	);
	/** First agent row after the roster's search box. */
	#listRowStart = 2;

	private constructor(tui: TUI, deps: AgentsHubDeps, callbacks: AgentsHubCallbacks) {
		this.#tui = tui;
		this.#deps = deps;
		this.#callbacks = callbacks;
		this.#browser = new ModelBrowser(deps.browserSource, {
			emptyText: () => t("overlays.agents_hub.no_models"),
		});
		this.#browser.setShowProvider(true);
		this.#browser.onActivate = item => this.#commitPickedModel(item);
		this.#browser.onCancel = () => this.#cancelAssign();
	}

	static async create(
		tui: TUI,
		deps: AgentsHubDeps,
		callbacks: AgentsHubCallbacks = { onCancel: () => {} },
	): Promise<AgentsHubComponent> {
		const hub = new AgentsHubComponent(tui, deps, callbacks);
		await hub.#reload();
		return hub;
	}

	dispose(): void {
		this.#disposed = true;
		this.#definitionEditor?.dispose();
		this.#deps.dispose?.();
	}
	invalidate(): void {
		this.#nativeVersion++;
		this.#frame.invalidate();
	}

	/** Request a repaint after a state change, invalidating the described node. */
	#requestRender(): void {
		this.#nativeVersion++;
		this.#tui.requestRender();
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Data pipeline
	// ═══════════════════════════════════════════════════════════════════════

	async #reload(): Promise<void> {
		this.#reloading = true;
		this.#loadError = null;
		try {
			const agents = await this.#deps.loadAgents();
			if (this.#disposed) return;
			const selected = this.#selectedAgent();
			this.#installAgents(agents);
			if (selected) {
				let index = selected.filePath
					? this.#rows.findIndex(r => r.kind === "agent" && r.agent.filePath === selected.filePath)
					: -1;
				if (index < 0)
					index = this.#rows.findIndex(
						r => r.kind === "agent" && r.agent.name === selected.name && r.agent.source === selected.source,
					);
				if (index < 0) index = this.#rows.findIndex(r => r.kind === "agent" && r.agent.name === selected.name);
				if (index >= 0) this.#rowIndex = index;
			}
			this.#clampRowIndex();
		} catch (error) {
			this.#allAgents = [];
			this.#buildRows();
			this.#loadError = error instanceof Error ? error.message : String(error);
		} finally {
			this.#reloading = false;
		}
		this.#requestRender();
	}

	#installAgents(agents: HubAgent[]): void {
		this.#allAgents = agents.sort((a, b) => ORIGIN_ORDER(a) - ORIGIN_ORDER(b) || a.name.localeCompare(b.name));
		const seen = new Map<string, HubAgent>();
		for (const agent of this.#allAgents) {
			const key = `${agent.plugin ? "plugin" : agent.source}:${agent.name}`;
			const first = seen.get(key);
			if (first) {
				SHARED_ROW_IDS.add(first);
				SHARED_ROW_IDS.add(agent);
			} else seen.set(key, agent);
		}
		this.#buildRows();
	}

	/** Only a file a writable scope owns opens for editing; plugin, extension and bundled files are never edited in place. */
	#canOpenDefinitionFile(agent: HubAgent | undefined): agent is HubAgent & { filePath: string } {
		return !!agent?.filePath && agent.scope !== undefined && !!this.#deps.openDefinitionFile;
	}

	/** Only a definition a writable scope owns can be deleted; plugin and bundled ones are overridden instead. */
	#canDeleteDefinition(agent: HubAgent | undefined): agent is HubAgent & { filePath: string } {
		return !!agent?.filePath && agent.scope !== undefined && !!this.#deps.deleteDefinition;
	}

	async #openConfigFile(
		agent = this.#selectedAgent(),
		destinations = agent === this.#editingOriginal ? this.#draftDestinations : undefined,
	): Promise<void> {
		if (this.#draftPinned) return;
		if (agent && !agent.scope) {
			this.#notice =
				agent.source === "bundled"
					? t("overlays.agents_hub.bundled_file_hint")
					: t("overlays.agents_hub.plugin_read_only", { scope: scopeLabel(this.#scope) });
			this.#requestRender();
			return;
		}
		const open = this.#deps.openDefinitionFile;
		if (!open || !this.#canOpenDefinitionFile(agent) || this.#pendingOperations) return;
		const editor = this.#definitionEditor;
		this.#pendingOperations++;
		this.#notice = null;
		try {
			await open(agent.filePath, destinations);
			await this.#reload();
			if (this.#definitionEditor === editor && !this.#draftPinned) this.#clearCreateFlow();
		} catch (error) {
			this.#notice = error instanceof Error ? error.message : String(error);
		} finally {
			this.#pendingOperations--;
			this.#requestRender();
		}
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Scope
	// ═══════════════════════════════════════════════════════════════════════

	get scope(): SettingsFileScope {
		return this.#scope;
	}

	/** Switching scope would retarget the open draft or a running operation, so it waits for them. */
	get isLocked(): boolean {
		return this.lockReason !== undefined;
	}

	get lockReason(): string | undefined {
		if (this.#reloading || this.#pendingOperations > 0 || this.#definitionEditor?.busy)
			return t("overlays.agents_hub.scope_locked_busy");
		if (this.#draftPinned || this.#assigning || this.#strip || (this.#definitionFocused && this.#definitionEditor))
			return t("overlays.agents_hub.scope_locked_editing");
		if (this.#search.focused) return t("overlays.agents_hub.scope_locked_search");
		if (this.#help.open) return t("overlays.agents_hub.scope_locked_editing");
		return undefined;
	}

	requestScope(scope: SettingsFileScope): void {
		if (scope === this.#scope) return;
		if (this.isLocked) {
			this.#scopeNotice = this.lockReason;
			this.#requestRender();
			return;
		}
		this.#scope = scope;
		this.#keys.reset();
		this.#rowHover = null;
		this.#buildRows();
		this.#rowIndex = 0;
		this.#viewport.setTop(0);
		if (this.#definitionEditor) this.#clearCreateFlow(false);
		this.#requestRender();
	}

	cycleScope(delta: -1 | 1): void {
		this.requestScope(adjacentScope(this.#scope, delta));
	}

	/** The scope the roster shows; new definitions and overrides are saved here. */
	get #definitionScope(): AgentDefinitionScope {
		return definitionScope(this.#scope);
	}

	get #sessionUnavailable(): boolean {
		return this.#scope === "session" && this.#deps.sessionScopeAvailable?.() === false;
	}

	#buildRows(): void {
		const scope = this.#definitionScope;
		// The scope's own definitions first, then plugin and bundled ones, which any scope can override.
		const scoped = this.#allAgents.filter(agent => agent.scope === scope || agent.scope === undefined);
		const query = this.#search.query;
		let filtered = scoped;
		if (query) {
			const tokens = (compileMenuRegex(query) ? [query] : query.trim().split(/\s+/)).map(
				token => new FuzzyQuery(token),
			);
			filtered = scoped.filter(agent => matchAgent(agent, tokens));
		}
		this.#rows = [...filtered.map(agent => ({ kind: "agent", agent }) as ListRow), { kind: "new" }];
		if (this.#rowCounts.length !== this.#rows.length)
			this.#rowCounts = Array.from({ length: this.#rows.length }, () => 1);
	}

	#clampRowIndex(): void {
		this.#rowIndex = Math.max(0, Math.min(this.#rowIndex, this.#rows.length - 1));
	}

	#selectedAgent(): HubAgent | undefined {
		const rowDef = this.#rows[this.#rowIndex];
		return rowDef?.kind === "agent" ? rowDef.agent : undefined;
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Mutations
	// ═══════════════════════════════════════════════════════════════════════

	/** Settings overrides are keyed by name, so every scope's row for that name shares them. */
	#namesakes(agent: HubAgent): HubAgent[] {
		return this.#allAgents.filter(candidate => candidate.name === agent.name);
	}

	#clearGlobalBan(): void {
		const agent = this.#selectedAgent();
		if (!agent?.globallyDisabled || this.isLocked || this.#disposed) return;
		this.#deps.setAgentDisabled(agent.name, { disabled: false });
		for (const row of this.#namesakes(agent)) {
			row.globallyDisabled = false;
			row.disabled = row.scopeEnabled === false;
		}
		this.#notice = null;
		this.#requestRender();
	}

	#toggleAgent(agent: HubAgent): void {
		if (agent.scope && agent.filePath) {
			if (this.#canRetargetDraft()) void this.#toggleScopedAgent(agent, agent.scope);
			return;
		}
		const disabled = !agent.disabled;
		for (const namesake of this.#namesakes(agent)) {
			namesake.globallyDisabled = disabled;
			namesake.disabled = disabled || namesake.scopeEnabled === false;
		}
		agent.disabled = disabled;
		this.#deps.setAgentDisabled(agent.name, { disabled });
		this.#notice = `${agent.name} ${agent.disabled ? t("overlays.agents_hub.notice_disabled") : t("overlays.agents_hub.notice_enabled")}`;
		this.#requestRender();
	}

	async #toggleScopedAgent(agent: HubAgent, scope: AgentDefinitionScope): Promise<void> {
		this.#pendingOperations++;
		try {
			await this.#deps.saveDefinition(
				scope,
				definitionDraft(agent),
				agent,
				this.#draftDestinations,
				agent.disabled ? "enable" : "disable",
			);
			if (this.#disposed) return;
			this.#clearCreateFlow(false);
			await this.#reload();
		} catch (error) {
			this.#notice = error instanceof Error ? error.message : String(error);
		} finally {
			this.#pendingOperations--;
			this.#requestRender();
		}
	}

	#overrideFor(agent: HubAgent, property: PropertyKind): string | undefined {
		switch (property) {
			case "model":
				return agent.overrideModel;
			case "prewalk":
				return agent.prewalkOverride;
			case "advisor":
				return agent.advisorOverride;
		}
	}

	#setOverride(agent: HubAgent, property: PropertyKind, value: string | undefined): void {
		const trimmed = value?.trim() || undefined;
		for (const target of new Set([agent, ...this.#namesakes(agent)])) {
			switch (property) {
				case "model":
					target.overrideModel = trimmed;
					break;
				case "prewalk":
					target.prewalkOverride = trimmed;
					break;
				case "advisor":
					target.advisorOverride = trimmed;
					break;
			}
		}
		this.#deps.setAgentOverride(property, agent.name, trimmed);
		this.#notice = this.#describeProperty(agent, property);
		if (!this.#draftPinned && !this.#definitionFocused && this.#editingOriginal === agent)
			this.#clearCreateFlow(false);
		this.#requestRender();
	}

	/** One-line effective description used for notices and the status row. */
	#describeProperty(agent: HubAgent, property: PropertyKind): string {
		switch (property) {
			case "model": {
				const patterns = this.#deps.effectiveModelPatterns(agent);
				const resolved = this.#deps.resolvePatterns(patterns);
				const base =
					agent.overrideModel ??
					(patterns.length > 0 ? patterns.join(",") : t("overlays.agents_hub.session_model"));
				return t("overlays.agents_hub.model_notice", {
					name: `${agent.name}`,
					base: `${base}`,
					value: `${resolved ? ` → ${resolved}` : ""}`,
				});
			}
			case "prewalk": {
				const pattern = this.#deps.effectivePrewalkPattern(agent);
				return t("overlays.agents_hub.prewalk_notice", {
					name: `${agent.name}`,
					value: `${pattern ? t("overlays.agents_hub.prewalk_on", { pattern: `${pattern}` }) : "off"}`,
				});
			}
			case "advisor": {
				const pattern = this.#deps.effectiveAdvisorPattern(agent);
				return t("overlays.agents_hub.advisor_notice", {
					name: `${agent.name}`,
					value: `${pattern ? t("overlays.agents_hub.advisor_on", { pattern: `${pattern}` }) : "off"}`,
				});
			}
		}
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Strips
	// ═══════════════════════════════════════════════════════════════════════

	#propertySummary(agent: HubAgent, property: PropertyKind): string {
		switch (property) {
			case "model":
				return agent.overrideModel ?? "auto";
			case "prewalk": {
				const pattern = this.#deps.effectivePrewalkPattern(agent);
				return pattern ?? "off";
			}
			case "advisor": {
				const pattern = this.#deps.effectiveAdvisorPattern(agent);
				return pattern ?? "off";
			}
		}
	}

	/** Level-1 strip: pick which knob of `agent` to change. */
	#openAgentStrip(agent: HubAgent): void {
		this.#keys.reset();
		this.#stripStart = 0;
		const enabledChip: StripChip = {
			label: agent.disabled ? "enable" : "disable",
			styled: agent.disabled
				? theme.fg("success", t("overlays.agents_hub.enable_chip", { enabled: `${theme.status.enabled}` }))
				: theme.fg("dim", t("overlays.agents_hub.disable_chip", { disabled: `${theme.status.disabled}` })),
			action: { kind: "toggle" },
		};
		const propertyChip = (property: PropertyKind): StripChip => {
			const summary = this.#propertySummary(agent, property);
			return {
				label: property,
				styled: `${theme.fg("accent", property)}${theme.fg("dim", `: ${summary}`)}`,
				action: { kind: "property", property },
			};
		};
		this.#strip = {
			kind: "chips",
			agent,
			chips: [enabledChip, propertyChip("model"), propertyChip("prewalk"), propertyChip("advisor")],
			index: 1,
		};
	}

	/** Level-2 strip: value choices for one property of `agent`. */
	#openPropertyStrip(agent: HubAgent, property: PropertyKind): void {
		this.#keys.reset();
		this.#stripStart = 0;
		const current = this.#overrideFor(agent, property)?.toLowerCase();
		const chips: StripChip[] = [];
		const mark = (label: string, active: boolean, color: "accent" | "muted" = "muted"): string =>
			active ? theme.fg("accent", `${theme.status.enabled} ${label}`) : theme.fg(color, label);
		if (property === "model") {
			chips.push({
				label: t("overlays.agents_hub.pick_model"),
				styled: theme.fg("accent", t("overlays.agents_hub.pick_model")),
				action: { kind: "pick", property },
			});
			chips.push({
				label: t("overlays.agents_hub.pattern"),
				styled: theme.fg("muted", t("overlays.agents_hub.pattern")),
				action: { kind: "pattern", property },
			});
			if (agent.overrideModel) {
				chips.push({
					label: t("overlays.agents_hub.clear_override"),
					styled: theme.fg("warning", t("overlays.agents_hub.clear_override")),
					action: { kind: "set", property, value: undefined },
				});
			}
		} else {
			chips.push({
				label: t("overlays.agents_hub.agent_default"),
				styled: mark(t("overlays.agents_hub.agent_default"), current === undefined),
				action: { kind: "set", property, value: undefined },
			});
			chips.push({
				label: "on",
				styled: mark("on", current === "on"),
				action: { kind: "set", property, value: "on" },
			});
			chips.push({
				label: "off",
				styled: mark("off", current === "off"),
				action: { kind: "set", property, value: "off" },
			});
			chips.push({
				label: t("overlays.agents_hub.pick_model"),
				styled: theme.fg("accent", t("overlays.agents_hub.pick_model")),
				action: { kind: "pick", property },
			});
			chips.push({
				label: t("overlays.agents_hub.pattern"),
				styled: theme.fg("muted", t("overlays.agents_hub.pattern")),
				action: { kind: "pattern", property },
			});
		}
		this.#strip = { kind: "chips", agent, property, chips, index: 0 };
	}

	#openPatternStrip(agent: HubAgent, property: PropertyKind): void {
		this.#keys.reset();
		this.#stripStart = 0;
		const input = new Input();
		const current = this.#overrideFor(agent, property);
		if (current) input.setValue(current);
		this.#strip = { kind: "pattern", agent, property, input };
	}

	#closeStrip(): void {
		this.#strip = null;
		this.#keys.reset();
		this.#stripStart = 0;
		this.#frame.chipRanges = [];
	}

	#activateStripChip(): void {
		const strip = this.#strip;
		if (strip?.kind !== "chips") return;
		const chip = strip.chips[strip.index];
		if (!chip) return;
		const action = chip.action;
		switch (action.kind) {
			case "toggle":
				this.#toggleAgent(strip.agent);
				this.#closeStrip();
				return;
			case "property":
				this.#openPropertyStrip(strip.agent, action.property);
				return;
			case "set":
				this.#setOverride(strip.agent, action.property, action.value);
				this.#closeStrip();
				return;
			case "pick":
				this.#startAssign(strip.agent, action.property);
				return;
			case "pattern":
				this.#openPatternStrip(strip.agent, action.property);
				return;
		}
	}

	#submitPattern(): void {
		const strip = this.#strip;
		if (strip?.kind !== "pattern") return;
		this.#setOverride(strip.agent, strip.property, strip.input.getValue());
		this.#closeStrip();
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Model browser assign mode
	// ═══════════════════════════════════════════════════════════════════════

	#startAssign(agent: HubAgent, property: PropertyKind): void {
		const previous = this.#restoringNavigation ? undefined : this.navigationSnapshot();
		this.#assignParent = this.#stripSnapshot();
		this.#closeStrip();
		const items = buildBrowserItems(this.#deps.getAvailableModels());
		sortModelItems(items, { mruOrder: this.#deps.browserSource.mruOrder });
		this.#assigning = { agent, property };
		this.#browser.setItems(items);
		this.#browser.setQuery("");
		this.#browser.focusFilter(false);
		const current = this.#overrideFor(agent, property);
		if (current) this.#browser.selectSelector(current);
		if (!this.#restoringNavigation) this.onNavigationVisit?.(`assign:${agent.name}:${property}`, previous);
	}

	#commitPickedModel(item: ModelBrowserItem): void {
		const target = this.#assigning;
		if (!target) return;
		const previous = this.#restoringNavigation ? undefined : this.navigationSnapshot();
		this.#assigning = null;
		this.#browser.setQuery("");
		this.#setOverride(target.agent, target.property, item.selector);
		this.#assignParent = null;
		this.#browser.focusFilter(false);
		if (!this.#restoringNavigation) this.onNavigationVisit?.("", previous);
	}

	#cancelAssign(): void {
		if (!this.#assigning) return;
		const previous = this.#restoringNavigation ? undefined : this.navigationSnapshot();
		this.#assigning = null;
		this.#browser.setQuery("");
		this.#restoreStrip(this.#assignParent);
		this.#assignParent = null;
		this.#browser.focusFilter(false);
		if (!this.#restoringNavigation) this.onNavigationVisit?.("", previous);
		this.#requestRender();
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Create flow
	// ═══════════════════════════════════════════════════════════════════════

	get #fullEditor(): boolean {
		return this.#definitionFocused && !this.#definitionEditor?.rosterVisible;
	}

	/** A dirty or new draft is not replaced by browsing the roster in the other pane. */
	get #draftPinned(): boolean {
		const editor = this.#definitionEditor;
		return editor !== null && (!this.#editingOriginal || editor.dirty);
	}

	#focusDefinition(focused: boolean): void {
		this.#definitionFocused = focused;
		this.#keys.reset();
		this.#definitionEditor?.resetNavigationKeys();
		if (focused) this.#search.focused = false;
	}

	#switchPane(): void {
		if (this.#definitionFocused) {
			this.#focusDefinition(false);
		} else {
			this.#syncDefinitionEditor();
			if (this.#definitionEditor) this.#focusDefinition(true);
		}
	}

	#canRetargetDraft(): boolean {
		if (this.#definitionEditor?.busy || this.#pendingOperations) return false;
		if (!this.#draftPinned) return true;
		this.#retargetBlocked = true;
		return false;
	}

	#newAgent(): void {
		if (this.#search.focused) return;
		if (this.#definitionEditor && !this.#editingOriginal) this.#focusDefinition(true);
		else if (this.#canRetargetDraft()) this.#beginCreateFlow();
	}

	#cancelRoster(): void {
		if (this.#draftPinned) {
			this.#focusDefinition(true);
			this.#definitionEditor?.handleInput("\x1b");
		} else this.#callbacks.onCancel();
	}

	#syncDefinitionEditor(): void {
		if (this.#definitionFocused || this.#draftPinned) return;
		const agent = this.#selectedAgent();
		if (agent && agent !== this.#editingOriginal) this.#beginCreateFlow(agent, undefined, false);
		else if (!agent && this.#definitionEditor) this.#clearCreateFlow(false);
	}

	#copySelected(): void {
		const agent = this.#selectedAgent();
		if (!agent || this.#search.focused || !this.#canRetargetDraft()) return;
		this.#beginCreateFlow(agent);
		this.#definitionEditor?.handleInput(COPY_SCOPE_KEY);
		this.#requestRender();
	}

	async #copyDefinition(
		agent: HubAgent,
		scope: AgentDefinitionScope,
		destinations?: AgentDefinitionDestinations,
	): Promise<() => void> {
		const filePath = await this.#deps.saveDefinition(
			scope,
			structuredClone(definitionDraft(agent)),
			agent,
			destinations,
			"copy",
		);
		const agents = await this.#deps.loadAgents();
		const copy = agents.find(item => item.scope === scope && item.filePath === filePath);
		if (!copy?.disabled || copy.scopeEnabled !== false)
			throw new Error(`Could not reload the inactive copy: ${shortenPath(filePath)}`);
		return () => {
			if (this.#disposed) return;
			this.#clearCreateFlow(false);
			this.#scope = fileScope(scope);
			this.#search.setValue("");
			this.#notice = null;
			this.#rowHover = null;
			this.#installAgents(agents);
			this.#rowIndex = this.#rows.findIndex(row => row.kind === "agent" && row.agent === copy);
			this.#viewport.reveal();
			this.#beginCreateFlow(copy);
			this.#definitionEditor?.rename();
			this.#requestRender();
		};
	}

	#beginCreateFlow(
		agent?: HubAgent,
		draft?: AgentDefinitionDraft,
		focus = true,
		navigation?: AgentDefinitionNavigationState & { destinations?: AgentDefinitionDestinations },
	): void {
		const previous = !focus || this.#restoringNavigation ? undefined : this.navigationSnapshot();
		if (focus) this.#focusDefinition(true);
		if (agent && agent === this.#editingOriginal && draft === undefined && !navigation && this.#definitionEditor) {
			if (!this.#restoringNavigation && previous) this.onNavigationVisit?.("definition", previous);
			return;
		}
		this.#editingOriginal = agent;
		// The draft writes into the concrete directories it started with; a restored draft keeps its own pin.
		const destinations = navigation ? navigation.destinations : this.#deps.definitionDestinations?.();
		this.#draftDestinations = destinations;
		this.#definitionEditor?.dispose();
		this.#definitionEditor = new AgentDefinitionEditor(
			this.#tui,
			{
				...this.#deps.editor,
				browserSource: this.#deps.browserSource,
				getAvailableModels: this.#deps.editor.getAvailableModels ?? this.#deps.getAvailableModels,
				openDefinitionFile: this.#canOpenDefinitionFile(agent)
					? () => this.#openConfigFile(agent, destinations)
					: undefined,
				existing: this.#allAgents,
				// A draft pinned without a Session directory never gains one: a root created later is not its target.
				sessionUnavailableReason: () =>
					this.#deps.sessionScopeAvailable?.() === false || (destinations && !destinations.session)
						? t("overlays.agents_hub.no_session_dir")
						: undefined,
				// A scope's own file saves in place; plugin and bundled definitions are saved as an override.
				saveScopeEditable: !agent?.scope,
				definitionPath: agent?.scope ? agent.filePath : undefined,
				copy: agent
					? {
							source: agent.scope,
							save: scope => this.#copyDefinition(agent, scope, destinations),
						}
					: undefined,
				save: async (definition, scope, options) => {
					const filePath = await this.#deps.saveDefinition(
						scope,
						definition,
						options?.asCopy ? undefined : agent,
						destinations,
					);
					this.#notice = t("overlays.agents_hub.agent_saved", {
						name: `${definition.name}`,
						filePath: `${shortenPath(filePath)}`,
					});
					// Show the roster the definition was saved into; the editor closes after this.
					this.#scope = fileScope(scope);
					await this.#reload();
					const index = this.#rows.findIndex(
						rowDef => rowDef.kind === "agent" && rowDef.agent.filePath === filePath,
					);
					if (index >= 0) this.#rowIndex = index;
				},
				remove: this.#canDeleteDefinition(agent)
					? async () => {
							await this.#deps.deleteDefinition!(agent, destinations);
							this.#notice = t("overlays.agents_hub.agent_deleted", {
								name: `${agent.name}`,
								value: `${shortenPath(agent.filePath)}`,
							});
							await this.#reload();
						}
					: undefined,
				createMissing: name => this.#beginCreateFlow(undefined, { name, description: "", systemPrompt: "" }),
				inspect: this.#deps.inspectDefinition
					? definition => this.#deps.inspectDefinition!(definition, agent)
					: undefined,
			},
			draft ?? (agent ? definitionDraft(agent) : { name: "", description: "", systemPrompt: "" }),
			() => {
				this.#clearCreateFlow();
				this.#requestRender();
			},
			agent?.scope ?? this.#definitionScope,
			agent?.name,
			navigation,
		);
		if (!this.#restoringNavigation && previous) this.onNavigationVisit?.("definition", previous);
	}

	#clearCreateFlow(visit = true): void {
		const previous = visit && this.#definitionFocused ? this.navigationSnapshot() : undefined;
		this.#definitionEditor?.dispose();
		this.#definitionEditor = null;
		this.#focusDefinition(false);
		this.#editingOriginal = undefined;
		this.#draftDestinations = undefined;
		this.#retargetBlocked = false;
		if (previous !== undefined && !this.#restoringNavigation) this.onNavigationVisit?.("", previous);
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Input
	// ═══════════════════════════════════════════════════════════════════════

	handleInput(data: string): void {
		if (this.#reloading || this.#pendingOperations || this.#disposed) return;
		this.#nativeVersion++;
		if (!data.startsWith("\x1b[<")) this.#scopeNotice = undefined;
		const textFocused =
			this.#strip?.kind === "pattern" ||
			(this.#definitionFocused && !this.#definitionEditor?.atNavigationRoot) ||
			(this.#assigning ? this.#browser.filterFocused : !this.#strip && this.#search.focused);
		if (!textFocused && this.#help.handleInput(data)) {
			this.#keys.reset();
			this.#requestRender();
			return;
		}
		if (data.startsWith("\x1b[<")) {
			if (this.#fullEditor) {
				this.#definitionEditor?.handleInput(data);
				return;
			}
			this.#keys.reset();
			routeSgrMouseInput(data, event => this.#routeMouseEvent(event));
			this.#requestRender();
			return;
		}
		// Scope chords work from every pane; a focused text field keeps its own keys.
		if (!textFocused && !this.#fullEditor && this.#scopeSection.handleInput(data)) {
			this.#keys.reset();
			this.#requestRender();
			return;
		}

		if (this.#strip) {
			this.#handleStripInput(data);
			this.#requestRender();
			return;
		}

		if (this.#definitionFocused) {
			const editor = this.#definitionEditor;
			if (editor?.atNavigationRoot) {
				const bindings = getKeybindings();
				if (bindings.matches(data, "tui.select.nextContext") || bindings.matches(data, "tui.select.prevContext")) {
					this.#switchPane();
					this.#requestRender();
					return;
				}
				if (matchesKey(data, "n")) {
					this.#newAgent();
					this.#requestRender();
					return;
				}
				if (this.#editingOriginal && !this.#editingOriginal.scope && matchesKey(data, "ctrl+g")) {
					void this.#openConfigFile(this.#editingOriginal);
					return;
				}
			}
			editor?.handleInput(data);
			this.#requestRender();
			return;
		}

		if (this.#assigning) {
			if (this.#browser.filterFocused) {
				this.#keys.reset();
				this.#browser.handleInput(data);
			} else {
				const action = this.#keys.read(data);
				if (action !== "pending") {
					if (action?.kind === "horizontal" && action.delta < 0) this.#cancelAssign();
					else if (action) this.#browser.handleNavigation(action);
					else this.#browser.handleInput(data);
				}
			}
			this.#requestRender();
			return;
		}
		const before = this.#search.query;
		const field = this.#draftPinned ? "pass" : this.#search.handleInput(data);
		if (field !== "pass") {
			this.#keys.reset();
			if (this.#search.query !== before) {
				this.#buildRows();
				this.#rowIndex = 0;
				this.#viewport.reveal();
			}
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "b")) {
			this.#clearGlobalBan();
			return;
		}
		if (matchesKey(data, COPY_SCOPE_KEY)) {
			this.#copySelected();
			return;
		}
		if (matchesKey(data, "n")) {
			this.#newAgent();
			this.#requestRender();
			return;
		}
		const action = this.#keys.read(data);
		if (action === "pending") return;
		if (action) {
			this.#handleMenuAction(action);
			this.#requestRender();
			return;
		}
		if (matchesKey(data, "ctrl+r") && this.#canRetargetDraft()) void this.#reload();
		if (!this.#search.focused && matchesKey(data, "ctrl+g")) void this.#openConfigFile();
		if (!this.#search.focused && matchesKey(data, "o")) {
			const agent = this.#selectedAgent();
			if (agent && this.#canRetargetDraft()) this.#openAgentStrip(agent);
			this.#requestRender();
		}
	}

	#handleMenuAction(action: MenuNavAction): void {
		if (applyMenuMotion(action, this.#rowMotion, this.#viewport).handled) return;
		switch (action.kind) {
			case "search":
				if (!this.#canRetargetDraft()) return;
				this.#search.focused = true;
				this.#keys.reset();
				return;
			case "horizontal":
				if (action.delta > 0) this.#switchPane();
				return;
			case "context":
				this.#switchPane();
				return;
			case "cancel":
				this.#cancelRoster();
				return;
			case "confirm":
				this.#activateRow(this.#rows[this.#rowIndex]);
				return;
			case "toggle": {
				const agent = this.#selectedAgent();
				if (agent) this.#toggleAgent(agent);
				return;
			}
		}
	}

	#moveRow(index: number): boolean {
		const next = Math.max(0, Math.min(index, this.#rows.length - 1));
		const changed = next !== this.#rowIndex;
		if (changed && !this.#canRetargetDraft()) return false;
		this.#rowIndex = next;
		return changed;
	}

	#activateRow(rowDef: ListRow | undefined): void {
		if (!rowDef) return;
		if (rowDef.kind === "new") {
			this.#newAgent();
			return;
		}
		if (this.#editingOriginal === rowDef.agent || this.#canRetargetDraft()) this.#beginCreateFlow(rowDef.agent);
	}

	#handleStripInput(data: string): void {
		const strip = this.#strip;
		if (!strip) return;
		if (matchesSelectCancel(data)) {
			this.#stripBack(strip);
			return;
		}
		if (strip.kind === "pattern") {
			if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "\n") {
				this.#submitPattern();
				return;
			}
			strip.input.handleInput(data);
			return;
		}
		const action = this.#keys.read(data);
		if (!action || action === "pending") return;
		switch (action.kind) {
			case "move":
				strip.index = (strip.index + action.delta + strip.chips.length) % strip.chips.length;
				return;
			case "halfPage":
				strip.index = Math.max(
					0,
					Math.min(
						strip.chips.length - 1,
						strip.index + action.delta * Math.max(1, Math.floor(this.#stripVisibleItems / 2)),
					),
				);
				return;
			case "page":
				strip.index = Math.max(
					0,
					Math.min(strip.chips.length - 1, strip.index + action.delta * this.#stripVisibleItems),
				);
				return;
			case "boundary":
				strip.index = action.edge === "first" ? 0 : strip.chips.length - 1;
				return;
			case "horizontal":
				this.#closeStrip();
				this.#search.focused = false;
				return;
			case "context":
				this.#closeStrip();
				this.#search.focused = false;
				this.#switchPane();
				return;
			case "confirm":
			case "toggle":
				this.#activateStripChip();
				return;
		}
	}

	/** Esc on a strip: a property strip steps back up to the agent strip, the agent strip closes. */
	#stripBack(strip: StripState): void {
		if (strip.kind === "chips" && strip.property) {
			this.#openAgentStrip(strip.agent);
			return;
		}
		if (strip.kind === "pattern") {
			this.#openPropertyStrip(strip.agent, strip.property);
			return;
		}
		this.#closeStrip();
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Mouse
	// ═══════════════════════════════════════════════════════════════════════

	#routeMouseEvent(raw: SgrMouseEvent): boolean {
		// Rows 1–2 are the full-width scope strip and its divider, painted between the title and the frame body.
		if (raw.row === SCOPE_ROW) {
			if (raw.leftClick) this.#scopeSection.handleClick(raw.col);
			return true;
		}
		if (raw.row === SCOPE_ROW + 1) return true;
		const event = raw.row > SCOPE_ROW ? { ...raw, row: raw.row - SCOPE_ROWS } : raw;
		const { footerColumn, contentColumn, contentLine, overSidebar, overBody, bodyLine } = this.#frame.locate(
			event.row,
			event.col,
		);

		if (footerColumn !== undefined && this.#strip?.kind === "chips") {
			const strip = this.#strip;
			if (event.leftClick && this.#frame.selectChipAt(strip, footerColumn)) {
				this.#activateStripChip();
			}
			return true;
		}

		if (this.#assigning) {
			if (overBody) this.#browser.routeMouse(event, bodyLine);
			return true;
		}
		if (this.#strip) return true;
		if (overBody && this.#definitionEditor) {
			if (event.leftClick && !this.#definitionFocused) this.#focusDefinition(true);
			return this.#definitionEditor.routeMouse({
				...event,
				row: contentLine - this.#bodyStatusRows,
				col: contentColumn,
			});
		}
		if (!overSidebar) return false;
		const rosterRow = contentLine - this.#listRowStart + this.#listScroll;
		if (event.motion) {
			this.#rowHover = rosterRow >= 0 && rosterRow < this.#rows.length ? rosterRow : null;
			return true;
		}
		if (this.#definitionFocused && event.leftClick) {
			if (!this.#definitionEditor?.atNavigationRoot) return true;
			this.#focusDefinition(false);
		}
		if (event.wheel !== null) {
			this.#moveRow(this.#rowIndex + event.wheel);
			this.#viewport.reveal();
			return true;
		}
		if (!event.leftClick) return true;
		if (rosterRow >= 0 && rosterRow < this.#rows.length) {
			if (rosterRow === this.#rowIndex) this.#activateRow(this.#rows[rosterRow]);
			else {
				this.#moveRow(rosterRow);
				this.#viewport.reveal();
			}
		}
		return true;
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Rendering
	// ═══════════════════════════════════════════════════════════════════════

	#terminalRows(): number {
		return Math.max(16, this.#tui.terminal?.rows || process.stdout.rows || 40);
	}

	/** Invitation shown when the active scope owns no definition yet. */
	#emptyScopeText(): string | undefined {
		if (this.#search.query || this.#sessionUnavailable) return undefined;
		const scope = this.#definitionScope;
		if (this.#allAgents.some(agent => agent.scope === scope)) return undefined;
		return t("overlays.agents_hub.empty_scope", { scope: scopeLabel(this.#scope) });
	}

	/** Roster annotation: where a borrowed definition comes from, and what hides it at spawn time. */
	#rowTag(agent: HubAgent): string {
		const parts = agent.scope ? [] : [originLabel(agent).toLowerCase()];
		if (agent.overriddenBy)
			parts.push(t("overlays.agents_hub.overridden_by", { scope: SOURCE_LABEL[agent.overriddenBy].toLowerCase() }));
		return parts.join(" · ");
	}

	#statusRow(width: number): string {
		if (this.#loadError) return truncateToWidth(theme.fg("error", ` ${this.#loadError}`), width);
		if (this.#scopeNotice) return truncateToWidth(theme.fg("warning", ` ${this.#scopeNotice}`), width);
		if (this.#sessionUnavailable)
			return truncateToWidth(theme.fg("warning", ` ${t("overlays.agents_hub.no_session_dir")}`), width);
		if (this.#assigning) {
			const { agent, property } = this.#assigning;
			const what =
				property === "model"
					? t("overlays.agents_hub.model_override")
					: t("overlays.agents_hub.property_model", { property: `${property}` });
			return truncateToWidth(
				theme.fg(
					"accent",
					t("overlays.agents_hub.picking_model_hint", {
						what: `${what}`,
						bold: `${theme.bold(agent.name)}`,
						value: `${formatKeyHint("enter")}`,
						editorKey: `${editorKey("tui.select.cancel")}`,
					}),
				),
				width,
			);
		}
		if (this.#retargetBlocked)
			return truncateToWidth(theme.fg("warning", t("overlays.agents_hub.save_or_discard")), width);
		if (this.#notice) return truncateToWidth(theme.fg("success", ` ${this.#notice}`), width);
		return "";
	}

	#renderList(width: number, rows: number): string[] {
		const lines: string[] = [];
		lines.push(this.#search.render(width, { muted: value => theme.fg("muted", value) }));
		const empty = this.#emptyScopeText();
		if (empty)
			for (const line of wrapTextWithAnsi(empty, Math.max(1, width - 1))) lines.push(theme.fg("dim", ` ${line}`));
		lines.push("");
		this.#listRowStart = lines.length;

		const visibleRows = Math.max(1, rows - lines.length);
		const window = this.#viewport.layout(this.#rowCounts, this.#rowIndex, visibleRows);
		this.#listScroll = window.startIndex;

		const listFocused = !this.#definitionFocused;
		for (let i = window.startIndex; i < window.endIndex; i++) {
			const rowDef = this.#rows[i];
			if (!rowDef) continue;
			const selected = i === this.#rowIndex;
			const hovered = i === this.#rowHover;
			const cursor = selected && listFocused ? theme.fg("accent", theme.nav.cursor) : " ";
			if (rowDef.kind === "new") {
				let line = ` ${cursor} ${theme.fg(selected ? "accent" : "dim", t("overlays.agents_hub.add_agent"))}`;
				if (hovered) line = theme.bg("selectedBg", line);
				lines.push(truncateToWidth(line, width));
				continue;
			}
			const agent = rowDef.agent;
			const dot = agent.disabled
				? theme.fg("dim", theme.status.disabled)
				: theme.fg("success", theme.status.enabled);
			const name = sanitizeDisplaySingleLine(agent.name);
			const nameStyled = agent.disabled
				? theme.fg("dim", name)
				: selected
					? theme.bold(theme.fg("accent", name))
					: name;
			const tag = this.#rowTag(agent);
			let line = ` ${cursor} ${dot} ${nameStyled}${tag ? `  ${theme.fg("dim", tag)}` : ""}`;
			line = truncateToWidth(line, width);
			if (hovered) {
				const w = visibleWidth(line);
				if (w < width) line += " ".repeat(width - w);
				line = theme.bg("selectedBg", line);
			}
			lines.push(line);
		}

		return lines.slice(0, rows);
	}

	#footerHint(): string {
		const enter = formatKeyHint("enter");
		const cancel = editorKey("tui.select.cancel");
		if (this.#strip) {
			if (this.#strip.kind === "pattern") {
				const property = this.#strip.property;
				const values =
					property === "model" ? t("overlays.agents_hub.model_pattern") : t("overlays.agents_hub.pattern_values");
				return t("overlays.agents_hub.enter_pattern_hint", { values: `${values}`, cancel: `${cancel}` });
			}
			return t("overlays.agents_hub.set_context_hint", { enter: `${enter}`, cancel: `${cancel}` });
		}
		if (this.#search.focused) return t("overlays.agents_hub.search_hint");
		if (this.#assigning) {
			return t("overlays.agents_hub.model_browser_hint", { enter: `${enter}`, cancel: `${cancel}` });
		}
		return this.#footerHints()
			.filter(hint => hint !== undefined)
			.map(hint => {
				const label = hint.label + provenanceSuffix(hint.provenance);
				return hint.keys.length ? `${hint.keys.map(formatKeyHint).join("/")} ${label}` : label;
			})
			.join(" · ");
	}

	#renderFooter(width: number): string[] {
		const strip = this.#strip;
		const editing =
			strip?.kind === "pattern" ||
			(this.#definitionFocused && !this.#definitionEditor?.atNavigationRoot) ||
			(this.#assigning ? this.#browser.filterFocused : this.#search.focused);
		const lines = menuHintLines(
			editing ? this.#footerHint() : t("overlays.agents_hub.help_hint", { footerHint: `${this.#footerHint()}` }),
			width,
			editing ? "" : undefined,
		).map(line => theme.fg("dim", line));
		const stripLine = this.#frame.renderFooter(width, "", strip ? () => this.#renderStrip(width, strip) : undefined);
		return strip ? [stripLine, ...lines] : lines;
	}

	#renderStrip(width: number, strip: StripState): string {
		if (strip.kind === "pattern") {
			const label = theme.fg(
				"accent",
				t("overlays.agents_hub.property_pattern_label", {
					name: `${strip.agent.name}`,
					property: `${strip.property}`,
				}),
			);
			const labelWidth = visibleWidth(
				t("overlays.agents_hub.property_pattern_label", {
					name: `${strip.agent.name}`,
					property: `${strip.property}`,
				}),
			);
			const inputWidth = Math.max(8, Math.min(40, width - labelWidth - 4));
			const inputLine = strip.input.render(inputWidth)[0] ?? "";
			return truncateToWidth(`${label} ${inputLine}`, width);
		}
		const prefix = strip.property
			? `${theme.fg("accent", strip.agent.name)}${theme.fg("dim", ` · ${strip.property} →`)} `
			: `${theme.fg("accent", strip.agent.name)}${theme.fg("dim", " →")} `;
		const prefixWidth = visibleWidth(prefix);
		let start = Math.max(0, Math.min(this.#stripStart, strip.index));
		let used = prefixWidth + Number(start > 0) * 2;
		for (let index = start; index <= strip.index; index++)
			used += visibleWidth(strip.chips[index]!.styled) + 3 + Number(index === strip.index) * 2;
		while (used > width && start < strip.index) {
			used -= visibleWidth(strip.chips[start]!.styled) + 3;
			if (start === 0) used += 2;
			start++;
		}
		this.#stripStart = start;
		used = prefixWidth + Number(start > 0) * 2;
		this.#stripVisibleItems = 0;
		for (let index = start; index < strip.chips.length; index++) {
			used += visibleWidth(strip.chips[index]!.styled) + 3 + Number(index === strip.index) * 2;
			if (used > width) break;
			this.#stripVisibleItems++;
		}
		this.#stripVisibleItems = Math.max(1, this.#stripVisibleItems);
		return this.#frame.renderChips(width, prefix, strip, start);
	}

	// ═══════════════════════════════════════════════════════════════════════
	// Native (TSP) description
	// ═══════════════════════════════════════════════════════════════════════

	/**
	 * Field sub-screens and override strips use picker sheets; the landing
	 * page uses native preferences where supported.
	 */
	nativeSheet(cx: DescribeContext): boolean {
		if (this.#help.open) return false;
		if (this.#fullEditor) return this.#definitionEditor?.nativeSheet(cx) ?? false;
		if (cx.supports("prefs") && !this.#assigning && !this.#strip && !this.#search.focused) return cx.feature("aside");
		if (this.#definitionFocused) return this.#definitionEditor?.nativeSheet(cx) ?? false;
		return cx.supports("picker") && !this.#assigning && this.#strip?.kind !== "pattern";
	}

	describe(cx: DescribeContext): NativeNode {
		this.#syncDefinitionEditor();
		if (this.#fullEditor && this.#definitionEditor) return this.#definitionEditor.describe(cx);
		if (this.#help.open) return this.#help.describe();
		if (
			cx.supports("prefs") &&
			!this.#assigning &&
			!this.#strip &&
			!this.#search.focused &&
			(!this.#definitionFocused || this.#definitionEditor?.atNavigationRoot)
		)
			return this.#describePrefs();
		if (this.#definitionFocused && this.#definitionEditor && cx.supports("picker")) {
			const described = this.#definitionEditor.describe(cx);
			if (described.k !== "picker" || !described.p || !this.#definitionEditor.atNavigationRoot) return described;
			return {
				...described,
				p: {
					...described.p,
					actions: [this.#paneAction(), this.#newAction(), ...(described.p.actions ?? [])],
				},
			};
		}
		const sheet = this.nativeSheet(cx);
		const cached = this.#nativeCache;
		if (cached?.version === this.#nativeVersion && cached.sheet === sheet) return cached.node;
		if (sheet) {
			const described = this.#describePicker();
			this.#nativeCache = { version: this.#nativeVersion, sheet, node: described };
			return described;
		}
		const footer: NativeChild[] = [];
		const strip = this.#describeStrip();
		if (strip) footer.push(strip);
		footer.push(hintsRow(this.#footerHints()));
		// The scope strip spans the card above the split, as in the terminal frame.
		const described = overlayCard("omp.hub.agents", t("settings.option.sidebar.view.agents.label"), [
			this.#scopeSection.describe(),
			node("rule", undefined, undefined, "after-scope"),
			node(
				"row",
				{ gap: "md", align: "start", grow: 1 },
				[
					node("col", { basis: 0.28, min: { w: "18ch" }, max: { w: "32ch" } }, this.#describeList(), "roster"),
					this.#describeBody(),
				],
				"split",
			),
			node("rule", undefined, undefined, "divider"),
			node("col", { gap: "xs" }, footer, "footer"),
		]);
		this.#nativeCache = { version: this.#nativeVersion, sheet, node: described };
		return described;
	}

	#describePrefs(): NativeNode {
		const editor = this.#definitionEditor;
		const creating = editor !== null && !this.#editingOriginal;
		const agent = creating ? undefined : this.#selectedAgent();
		const lock = this.#draftPinned ? t("overlays.agents_hub.save_or_discard") : undefined;
		const pages: TspPrefsProps["pages"] = this.#rows.map(rowDef =>
			rowDef.kind === "agent"
				? {
						id: listRowId(rowDef),
						label: sanitizeDisplaySingleLine(rowDef.agent.name),
						icon: rowDef.agent.disabled ? "pause" : "agent",
						group: originLabel(rowDef.agent),
					}
				: { id: "new", label: t("overlays.agents_hub.new_agent_ellipsis"), icon: "plus" },
		);
		const page = creating ? "new" : listRowId(this.#rows[this.#rowIndex] ?? { kind: "new" });
		const rows: TspPrefsRow[] = agent
			? [
					{
						id: "enabled",
						label: t("overlays.agents_hub.enabled"),
						control: { k: "switch", on: !agent.disabled },
					},
					{
						id: "overrides",
						label: t("overlays.agents_hub.settings_overrides"),
						hint: t("overlays.agents_hub.overrides_hint"),
						disabled: lock,
						control: { k: "action", act: "edit", label: t("overlays.agents_hub.configure") },
					},
				]
			: creating
				? []
				: [
						{
							id: "create-agent",
							label: t("overlays.agents_hub.create_agent"),
							control: { k: "action", act: "edit", label: t("overlays.agents_hub.create_ellipsis") },
						},
					];
		// Preferences places a section-slot child even when its section has no rows: the shared
		// User/Project/Session strip occupies a reserved first section, as in Settings.
		const chrome = node(
			"col",
			{ slot: `section:${PREFS_CHROME}`, gap: "xs" },
			[this.#scopeSection.describe(), node("rule", undefined, undefined, "after-scope")],
			PREFS_CHROME,
		);
		return node(
			"prefs",
			{
				title: editor?.dirty
					? t("overlays.agents_hub.title_unsaved")
					: t("settings.option.sidebar.view.agents.label"),
				pages: lock ? pages.map(item => (item.id === page ? item : { ...item, disabled: lock })) : pages,
				page,
				lead:
					this.#loadError ??
					editor?.detailNotice ??
					(this.#retargetBlocked ? lock : undefined) ??
					this.#notice ??
					(agent ? sanitizeDisplaySingleLine(agent.description) : undefined),
				sections: [
					{ id: PREFS_CHROME, title: "", rows: [] },
					...(editor?.detailSections() ?? []),
					{ id: "roster", title: t("overlays.agents_hub.roster"), rows },
				],
				focus: this.#definitionFocused ? editor?.selectedDetailItem : null,
			} satisfies TspPrefsProps,
			[chrome],
		);
	}

	#handlePrefsEvent(event: NativeUiEvent): boolean {
		if (
			this.#strip ||
			this.#assigning ||
			this.#search.focused ||
			this.#help.open ||
			(event.key !== "" && !event.key.endsWith("/definition-fields"))
		)
			return false;
		const editor = this.#definitionEditor;
		const agent = this.#selectedAgent();
		if (editor?.busy) return true;
		if (event.type === "action" && event.act === "page") {
			const index = this.#rows.findIndex(rowDef => listRowId(rowDef) === event.value);
			if (index < 0 || !this.#canRetargetDraft()) return true;
			this.#focusDefinition(false);
			this.#moveRow(index);
			this.#viewport.reveal();
			return true;
		}
		if (event.type === "action" && event.act === "close" && this.#draftPinned && !this.#definitionFocused) {
			this.#cancelRoster();
			return true;
		}
		if (event.type === "change" && event.item === "enabled" && typeof event.value === "boolean") {
			if (agent && this.#editingOriginal && event.value === agent.disabled) this.#toggleAgent(agent);
			return true;
		}
		if (event.type === "action" && event.act === "close" && this.#definitionFocused) {
			editor?.handleNativeEvent(event);
			return true;
		}
		const item =
			event.type === "action" && event.act === "edit"
				? event.value
				: event.type === "activate" || event.type === "select"
					? event.item
					: undefined;
		if (!item) return false;
		if (item === "create-agent") {
			if (event.type !== "select") this.#newAgent();
			return true;
		}
		if (item === "overrides") {
			if (event.type !== "select" && agent && this.#canRetargetDraft()) {
				this.#focusDefinition(false);
				this.#openAgentStrip(agent);
			}
			return true;
		}
		const field = editor
			?.detailSections()
			.flatMap(section => section.rows)
			.find(rowDef => rowDef.id === item);
		if (!editor || !field) return false;
		if (field.disabled) return true;
		this.#focusDefinition(true);
		editor.handleNativeEvent({ type: event.type === "select" ? "select" : "activate", key: "", item });
		return true;
	}

	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#reloading || this.#pendingOperations || this.#disposed) return;
		this.#syncDefinitionEditor();
		if (this.#fullEditor) {
			this.#definitionEditor?.handleNativeEvent(event);
			return;
		}
		const editor = this.#definitionEditor;
		if (this.#definitionFocused && !editor?.atNavigationRoot) {
			editor?.handleNativeEvent(event);
			this.#requestRender();
			return;
		}
		const scopeEvent = event.key.startsWith(`${PREFS_CHROME}/`)
			? { ...event, key: event.key.slice(PREFS_CHROME.length + 1) }
			: event;
		if (this.#scopeSection.handleNativeEvent(scopeEvent)) {
			this.#requestRender();
			return;
		}
		if (event.type === "action" && (event.act === "switch-pane" || event.act === "new")) {
			if (!this.#strip && !this.#assigning && !this.#search.focused && !this.#help.open) {
				if (event.act === "switch-pane") this.#switchPane();
				else this.#newAgent();
			}
			this.#requestRender();
			return;
		}
		if (this.#handlePrefsEvent(event)) {
			this.#requestRender();
			return;
		}
		const target = event.key.slice(event.key.lastIndexOf("/") + 1);
		if (this.#definitionFocused && target !== "agents") {
			editor?.handleNativeEvent(event);
			this.#requestRender();
			return;
		}
		const pick = pickerEvent(event);
		if (pick) {
			this.#handlePickerEvent(pick);
			this.#requestRender();
			return;
		}
		if (event.type === "select" || event.type === "activate") {
			const activate = event.type === "activate";
			if (target === "strip") {
				const strip = this.#strip;
				const index = Number(event.item);
				if (strip?.kind !== "chips" || !Number.isInteger(index) || !strip.chips[index]) return;
				strip.index = index;
				if (activate) this.#activateStripChip();
			} else if (target === "agents") {
				if (this.#strip || this.#assigning || !this.#canRetargetDraft()) return;
				const index = this.#rows.findIndex(rowDef => listRowId(rowDef) === event.item);
				if (index < 0) return;
				this.#focusDefinition(false);
				this.#moveRow(index);
				this.#viewport.reveal();
				if (activate) this.#activateRow(this.#rows[index]);
			} else {
				return;
			}
		} else {
			return;
		}
		this.#requestRender();
	}

	/** Picker pointer events: each runs the path of the key it stands for. */
	#handlePickerEvent(pick: PickerEvent): void {
		const strip = this.#strip;
		if (pick.kind !== "action") {
			if (strip || !this.#canRetargetDraft()) return;
			const index = this.#rows.findIndex(rowDef => listRowId(rowDef) === pick.item);
			if (index < 0) return;
			this.#moveRow(index);
			this.#viewport.reveal();
			if (pick.kind === "activate") this.#activateRow(this.#rows[index]);
			return;
		}
		if (pick.act === "close") {
			const searching = this.#assigning ? this.#browser.filterFocused : !this.#strip && this.#search.focused;
			this.handleInput(searching ? "\x03" : "\x1b");
			return;
		}
		if (strip?.kind === "chips") {
			if (pick.act === "strip") {
				const index = Number(pick.value);
				if (!Number.isInteger(index) || !strip.chips[index]) return;
				strip.index = index;
				this.#activateStripChip();
			} else if (pick.act === "apply") {
				this.#activateStripChip();
			} else if (pick.act === "back") {
				this.#stripBack(strip);
			}
			return;
		}
		const agent = this.#selectedAgent();
		switch (pick.act) {
			case "clear-ban":
				this.#clearGlobalBan();
				return;
			case "copy":
				if (!this.#assigning && !this.#help.open) this.#copySelected();
				return;
			case "configure":
				if (agent && this.#canRetargetDraft()) this.#openAgentStrip(agent);
				return;
			case "edit-definition":
				this.#activateRow(this.#rows[this.#rowIndex]);
				return;
			case "toggle":
				if (agent) this.#toggleAgent(agent);
				return;
			case "model":
				if (agent && this.#canRetargetDraft()) this.#openPropertyStrip(agent, "model");
				return;
			case "reload":
				if (this.#canRetargetDraft()) void this.#reload();
				return;
			case "edit-file":
				void this.#openConfigFile();
				return;
		}
	}

	#paneAction(): TspPickerAction {
		return {
			id: "switch-pane",
			label: t("overlays.agents_hub.switch_pane"),
			keys: bindingKeys("tui.select.nextContext"),
		};
	}

	#newAction(): TspPickerAction {
		const disabled = this.#draftPinned
			? t("overlays.agents_hub.save_or_discard")
			: this.#search.focused || this.#pendingOperations > 0;
		return {
			id: "new",
			label: t("overlays.agents_hub.new_agent"),
			keys: disabled ? undefined : ["n"],
			disabled: disabled || undefined,
		};
	}

	/** The config hub as a `picker` (§9.1): source scopes, override columns, prompt preview. */
	#describePicker(): NativeNode {
		const strip = this.#strip?.kind === "chips" ? this.#strip : null;
		const agent = this.#selectedAgent();
		let actions: TspPickerAction[];
		if (strip) {
			actions = [
				{
					id: "apply",
					label: strip.property ? t("tui.theme.apply") : t("overlays.agents_hub.open"),
					keys: ["enter"],
					primary: true,
				},
				{
					id: "back",
					label: strip.property ? t("overlays.agents_hub.back") : t("tui.components.loader.cancel"),
					keys: ["esc"],
					end: true,
				},
			];
		} else {
			const locked = this.#draftPinned ? t("overlays.agents_hub.save_or_discard") : undefined;
			const noAgent = agent ? undefined : t("overlays.agents_hub.select_agent");
			const canOpenFile = !locked && !this.#pendingOperations && this.#canOpenDefinitionFile(agent);
			actions = [
				...(this.#definitionEditor && !this.#search.focused ? [this.#paneAction()] : []),
				{
					id: "edit-definition",
					label: agent ? t("overlays.agents_hub.edit_fields") : t("overlays.agents_hub.create"),
					keys: ["enter"],
					primary: true,
				},
				...(agent?.globallyDisabled && !locked && !this.#search.focused
					? [{ id: "clear-ban", label: t("overlays.agents_hub.clear_ban"), keys: ["b"] }]
					: []),
				...(agent && !locked && !this.#search.focused
					? [{ id: "copy", label: copyScopeLabel("plain"), keys: [COPY_SCOPE_KEY] }]
					: []),
				{ id: "configure", label: t("overlays.agents_hub.overrides"), keys: ["o"], disabled: locked ?? noAgent },
				{
					id: "toggle",
					label: t("overlays.agents_hub.toggle"),
					keys: ["space"],
					on: agent ? !agent.disabled : undefined,
					disabled: noAgent,
				},
				{ id: "model", label: t("settings.tab.model.label"), disabled: locked ?? noAgent },
				this.#newAction(),
				{
					id: "edit-file",
					label: t("overlays.agents_hub.open_file"),
					keys: canOpenFile ? ["ctrl", "g"] : undefined,
					disabled: canOpenFile
						? undefined
						: (locked ??
							(agent?.source === "bundled"
								? t("overlays.agents_hub.bundled_file_hint")
								: t("overlays.agents_hub.no_editable_file"))),
				},
				...this.#scopeSection.pickerActions(),
				{ id: "reload", label: t("overlays.agents_hub.reload"), keys: ["ctrl", "r"] },
				{ ...CLOSE_ACTION, label: this.#search.focused ? t("tui.picker.back_to_list") : t("tui.picker.close") },
			];
		}
		const selectedRow = this.#rows[this.#rowIndex];
		return picker(
			{
				title: t("settings.option.sidebar.view.agents.label"),
				subtitle:
					compileMenuRegex(this.#search.value)?.error ??
					this.#scopeNotice ??
					(this.#sessionUnavailable ? t("overlays.agents_hub.no_session_dir") : undefined) ??
					this.#notice ??
					this.#emptyScopeText(),
				icon: "users",
				noun: t("tools.count.agent.many"),
				size: "lg",
				layout: "rows",
				preview: "side",
				...pickerQuery(this.#search.input),
				placeholder: t("overlays.agents_hub.search_agents"),
				...this.#scopeSection.pickerTabs(),
				columns: [...AGENT_COLUMNS, ORIGIN_COLUMN],
				items: this.#rows.map(rowDef => this.#pickerItem(rowDef)),
				selected: selectedRow ? listRowId(selectedRow) : null,
				total: this.#rows.length - 1,
				state: this.#loadError ? "error" : "ready",
				message: this.#loadError ?? undefined,
				strip: strip
					? {
							label: strip.property ? `${strip.agent.name} · ${strip.property}` : strip.agent.name,
							items: strip.chips.map((chip, index) => ({
								id: String(index),
								label: this.#stripChipLabel(strip.agent, chip),
								on: this.#stripChipOn(strip.agent, strip.property, chip),
							})),
							selected: String(strip.index),
						}
					: null,
				actions,
				focus: strip ? "strip" : "list",
			},
			this.#describePreview(selectedRow),
		);
	}

	#pickerItem(rowDef: ListRow): TspPickerItem {
		if (rowDef.kind === "new") {
			return {
				id: listRowId(rowDef),
				label: t("overlays.agents_hub.new_agent_ellipsis"),
				icon: "plus",
				tone: "muted",
			};
		}
		const agent = rowDef.agent;
		const prewalk = this.#deps.effectivePrewalkPattern(agent);
		const advisor = this.#deps.effectiveAdvisorPattern(agent);
		return {
			id: listRowId(rowDef),
			label: agent.name,
			mono: true,
			detail: sanitizeDisplaySingleLine(agent.description),
			dot: agent.disabled ? "muted" : "success",
			disabled: agent.disabled ? t("overlays.agents_hub.disabled_hint") : undefined,
			facts: {
				model: agent.overrideModel ? agent.overrideModel : [span("auto", "dim")],
				prewalk: prewalk ?? [span("off", "dim")],
				advisor: advisor ?? [span("off", "dim")],
				source: this.#rowTag(agent) || originLabel(agent),
			},
		};
	}

	/** Chip text of a configuration strip, without the ANSI state glyphs (the chip's `on` carries state). */
	#stripChipLabel(agent: HubAgent, chip: StripChip): string {
		const action = chip.action;
		if (action.kind === "toggle")
			return agent.disabled ? t("overlays.agents_hub.enable") : t("overlays.agents_hub.disable");
		if (action.kind === "property") return `${action.property}: ${this.#propertySummary(agent, action.property)}`;
		return chip.label;
	}

	#stripChipOn(agent: HubAgent, property: PropertyKind | undefined, chip: StripChip): boolean | undefined {
		const action = chip.action;
		if (action.kind !== "set" || action.property === "model" || !property) return undefined;
		return this.#overrideFor(agent, property)?.toLowerCase() === action.value;
	}

	/** Preview of the selected agent: description, effective settings, system prompt. */
	#describePreview(rowDef: ListRow | undefined): NativeChild[] {
		if (!rowDef) return [];
		if (rowDef.kind === "new") {
			return [
				text(t("overlays.agents_hub.new_agent"), { role: "omp.picker.title" }),
				md(t("overlays.agents_hub.new_agent_description")),
			];
		}
		const agent = rowDef.agent;
		const patterns = this.#deps.effectiveModelPatterns(agent);
		const resolved = this.#deps.resolvePatterns(patterns);
		const model: TspSpan[] = [
			patterns.length > 0 ? span(patterns.join(","), "mono") : span(t("overlays.agents_hub.session_model"), "dim"),
		];
		if (resolved) model.push(span(" → ", "dim"), span(resolved, "mono success"));
		const prewalk = this.#deps.effectivePrewalkPattern(agent);
		const advisor = this.#deps.effectiveAdvisorPattern(agent);
		const facts: { k: string; v: TspSpan[] | string }[] = [
			{ k: t("settings.tab.model.label"), v: model },
			{ k: t("settings.group.prewalk"), v: [prewalk ? span(prewalk, "mono") : span("off", "dim")] },
			{ k: t("settings.group.advisor"), v: [advisor ? span(advisor, "mono") : span("off", "dim")] },
			{
				k: t("overlays.agents_hub.status"),
				v: [
					agent.disabled
						? span(t("settings.option.ask.timeout.0.label"), "warning")
						: span(t("overlays.agents_hub.enabled"), "success"),
				],
			},
			{ k: t("overlays.agents_hub.source"), v: this.#rowTag(agent) || originLabel(agent) },
			{ k: t("overlays.agents_hub.precedence"), v: t("overlays.agents_hub.precedence_order") },
		];
		if (agent.filePath) {
			// Bundled agents live in the binary (`embedded:…`): nothing to open.
			const href = agent.filePath.startsWith("/") ? { href: `file://${agent.filePath}` } : undefined;
			facts.push({ k: t("overlays.agents_hub.file"), v: [span(shortenPath(agent.filePath), "path", href)] });
		}
		const out: NativeChild[] = [
			node("text", { text: agent.name, role: "omp.picker.title" }, undefined, "title"),
			node("md", { text: agent.description }, undefined, "description"),
			node("kv", { items: facts, layout: "grid" }, undefined, "facts"),
			...(agent.plugin
				? [
						node(
							"md",
							{ text: t("overlays.agents_hub.plugin_read_only", { scope: scopeLabel(this.#scope) }) },
							undefined,
							"read-only",
						),
					]
				: []),
			...this.#describeFieldSummary(),
		];
		if (agent.systemPrompt.trim()) {
			out.push(
				node(
					"section",
					{ head: t("overlays.agents_hub.system_prompt"), role: "omp.agents.prompt" },
					[code(agent.systemPrompt, { lang: "md", wrap: true })],
					"prompt",
				),
			);
		}
		return out;
	}

	#describeBody(): NativeNode {
		const status = this.#statusSpans();
		const children: NativeChild[] = status.length
			? [node("text", { spans: status, truncate: "end" }, undefined, "status")]
			: [];
		if (this.#assigning) {
			this.#browser.setFocused(true);
			children.push(this.#browser);
		} else {
			const editor = this.#definitionEditor;
			if (editor) {
				children.push(text([span(sanitizeDisplaySingleLine(editor.title), "strong")]));
				if (editor.detailNotice) children.push(text([span(editor.detailNotice, "warning")]));
				children.push(
					node(
						"list",
						{
							selected: this.#definitionFocused ? (editor.selectedDetailItem ?? null) : null,
							virtual: true,
							grow: 1,
						},
						editor.detailSections().flatMap(section => [
							node("text", { spans: [span(section.title, "muted")] }, undefined, section.id),
							...section.rows.map(field =>
								node(
									"item",
									{
										label: field.label,
										detail: field.control.k === "action" ? field.control.label : field.hint,
										tone: field.disabled === undefined ? undefined : "muted",
									},
									undefined,
									field.id,
								),
							),
						]),
						"definition-fields",
					),
				);
			} else children.push(text([span(t("overlays.agents_hub.create_agent_hint"), "dim")]));
		}
		// Zero basis keeps the body within the space left of the sidebar.
		return {
			...node("col", { gap: "sm", grow: 1, basis: 0, min: { w: 0 } }, children, "body"),
		};
	}

	#statusSpans(): TspSpan[] {
		if (this.#loadError) return [span(this.#loadError, "error")];
		if (this.#assigning) {
			const { agent, property } = this.#assigning;
			const what =
				property === "model"
					? t("overlays.agents_hub.model_override")
					: t("overlays.agents_hub.property_model", { property: `${property}` });
			return [
				span(t("overlays.agents_hub.picking_for", { what: `${what}` }), "accent"),
				span(agent.name, "accent strong"),
			];
		}
		if (this.#notice) return [span(this.#notice, "success")];
		return this.#retargetBlocked ? [span(t("overlays.agents_hub.save_or_discard"), "warning")] : [];
	}

	#describeList(): NativeNode[] {
		const search = this.#search.focused
			? node(
					"input",
					{
						text: this.#search.value,
						cursor: this.#search.cursor,
						prompt: [span(t("tui.components.search.prefix"), "muted")],
					},
					undefined,
					"search",
				)
			: node(
					"text",
					{
						spans: [
							this.#search.value
								? span(
										t("overlays.agents_hub.search_value_hint", {
											value: `${sanitizeDisplaySingleLine(this.#search.value)}`,
										}),
										"muted",
									)
								: span(t("tui.components.search.placeholder"), "dim"),
						],
						truncate: "end",
					},
					undefined,
					"search",
				);
		const items = this.#rows.map(rowDef =>
			rowDef.kind === "new"
				? node("item", { label: [span(t("overlays.agents_hub.add_agent"), "dim")] }, undefined, listRowId(rowDef))
				: this.#describeAgentItem(rowDef.agent),
		);
		const selectedRow = this.#rows[this.#rowIndex];
		const list = node(
			"list",
			{
				selected: selectedRow ? listRowId(selectedRow) : null,
				filter: this.#search.query || undefined,
				virtual: true,
				grow: 1,
				tone: this.#definitionFocused ? undefined : "accent",
				aria: t("settings.option.sidebar.view.agents.label"),
			},
			items,
			"agents",
		);
		return [search, list];
	}

	#describeAgentItem(agent: HubAgent): NativeNode {
		const value: TspSpan[] = [];
		const badge = (t: string, s: string): void => {
			if (value.length > 0) value.push(span("  "));
			value.push(span(t, s));
		};
		if (agent.overrideModel) badge(agent.overrideModel, "warning");
		const prewalk = this.#deps.effectivePrewalkPattern(agent);
		if (prewalk) badge(`pre:${prewalk}`, "dim");
		const advisor = this.#deps.effectiveAdvisorPattern(agent);
		if (advisor) badge(`adv:${advisor}`, "dim");
		return node(
			"item",
			{
				label: [
					agent.disabled ? span(`${theme.status.disabled} `, "dim") : span(`${theme.status.enabled} `, "success"),
					span(agent.name, agent.disabled ? "dim" : "strong"),
				],
				detail: [span(this.#rowTag(agent), "dim")],
				value: value.length > 0 ? value : undefined,
				tone: agent.disabled ? "muted" : undefined,
			},
			undefined,
			listRowId({ kind: "agent", agent }),
		);
	}

	/** Field values for terminals that support picker sheets but not preferences. */
	#describeFieldSummary(): NativeChild[] {
		return (this.#definitionEditor?.detailSections() ?? []).map(section =>
			node(
				"section",
				{ head: section.title },
				[
					node("kv", {
						items: section.rows.map(field => ({
							k: field.label,
							v: field.control.k === "action" ? field.control.label : (field.hint ?? ""),
						})),
					}),
				],
				section.id,
			),
		);
	}

	/** Styled spans of one footer chip, from its action rather than its ANSI label. */
	#chipSpans(agent: HubAgent, property: PropertyKind | undefined, chip: StripChip): TspSpan[] {
		const action = chip.action;
		switch (action.kind) {
			case "toggle":
				return chip.label === "enable"
					? [span(t("overlays.agents_hub.enable_chip", { enabled: `${theme.status.enabled}` }), "success")]
					: [span(t("overlays.agents_hub.disable_chip", { disabled: `${theme.status.disabled}` }), "dim")];
			case "property":
				return [span(action.property, "accent"), span(`: ${this.#propertySummary(agent, action.property)}`, "dim")];
			case "set": {
				if (action.property === "model") return [span(chip.label, "warning")];
				const current = property ? this.#overrideFor(agent, property)?.toLowerCase() : undefined;
				return current === action.value
					? [span(`${theme.status.enabled} ${chip.label}`, "accent")]
					: [span(chip.label, "muted")];
			}
			case "pick":
				return [span(chip.label, "accent")];
			case "pattern":
				return [span(chip.label, "muted")];
		}
	}

	#describeStrip(): NativeNode | undefined {
		const strip = this.#strip;
		if (!strip) return undefined;
		if (strip.kind === "pattern") {
			return node(
				"row",
				{ gap: "sm", align: "center" },
				[
					text([
						span(
							t("overlays.agents_hub.property_pattern_label", {
								name: `${strip.agent.name}`,
								property: `${strip.property}`,
							}),
							"accent",
						),
					]),
					col([strip.input], { grow: 1 }),
				],
				"pattern",
			);
		}
		const prefix: TspSpan[] = strip.property
			? [span(strip.agent.name, "accent"), span(` · ${strip.property} →`, "dim")]
			: [span(strip.agent.name, "accent"), span(" →", "dim")];
		return row(
			[
				text(prefix),
				node(
					"tabs",
					{
						items: strip.chips.map((chip, index) => ({
							id: String(index),
							label: this.#chipSpans(strip.agent, strip.property, chip),
						})),
						active: String(strip.index),
						actions: { click: "activate" },
					},
					undefined,
					"strip",
				),
			],
			{ gap: "sm", align: "center" },
		);
	}

	#footerHints(): (NativeHint | undefined)[] {
		const cancel = (label: string) => actionHint("tui.select.cancel", label);
		const upDown = (label: string) => actionHint(["tui.select.up", "tui.select.down"], label);
		const strip = this.#strip;
		if (strip) {
			if (strip.kind === "pattern") {
				const values =
					strip.property === "model"
						? t("overlays.agents_hub.model_pattern")
						: t("overlays.agents_hub.pattern_values");
				return [
					{ keys: ["enter"], label: t("overlays.agents_hub.pattern_help", { values: `${values}` }) },
					cancel(t("overlays.agents_hub.back_lower")),
				];
			}
			return [
				{ keys: ["up", "down"], label: t("overlays.native_hint.choose") },
				{ keys: ["enter", "space"], label: t("overlays.native_hint.set") },
				{ keys: ["left", "right"], label: t("overlays.native_hint.pane") },
				cancel(t("overlays.agents_hub.back_lower")),
			];
		}
		if (this.#assigning) {
			return [
				{ keys: ["enter"], label: t("overlays.native_hint.pick") },
				upDown(t("overlays.native_hint.models")),
				{ keys: ["/"], label: t("overlays.agents_hub.search_lower") },
				cancel(t("tui.ask.hint.cancel")),
			];
		}
		if (this.#search.focused || (this.#definitionFocused && !this.#definitionEditor?.atNavigationRoot))
			return [cancel(t("overlays.agents_hub.back_to_list_lower"))];
		const agent = this.#selectedAgent();
		const locked = this.#draftPinned || this.#pendingOperations > 0;
		const newAgent: NativeHint | undefined = locked
			? undefined
			: { keys: ["n"], label: t("overlays.agents_hub.new_agent") };
		const peer = this.#definitionEditor
			? actionHint(["tui.select.nextContext", "tui.select.prevContext"], t("overlays.agents_hub.switch_pane"))
			: undefined;
		const search =
			locked && !this.#definitionFocused
				? undefined
				: actionHint("tui.select.search", t("overlays.agents_hub.search_lower"));
		const file: NativeHint | undefined =
			this.#canOpenDefinitionFile(agent) && !locked
				? { keys: ["ctrl+g"], label: t("overlays.agents_hub.open_file_lower") }
				: agent?.source === "bundled" && !this.#draftPinned
					? { keys: [], label: t("overlays.agents_hub.bundled_file_hint") }
					: undefined;
		const copy: NativeHint | undefined =
			agent && !locked
				? { keys: [COPY_SCOPE_KEY], label: copyScopeLabel(), provenance: copyScopeProvenance() }
				: undefined;
		if (this.#definitionFocused) {
			return [
				copy,
				actionHint("tui.select.confirm", t("overlays.agents_hub.edit_field")),
				peer,
				search,
				file,
				newAgent,
				cancel(t("overlays.agents_hub.back_lower")),
			];
		}
		return [
			agent?.globallyDisabled && !locked ? { keys: ["b"], label: t("overlays.agents_hub.clear_ban") } : undefined,
			copy,
			newAgent,
			peer,
			actionHint(
				"tui.select.confirm",
				agent ? t("overlays.agents_hub.edit_fields_lower") : t("overlays.agents_hub.create"),
			),
			agent && !locked ? { keys: ["o"], label: t("overlays.native_hint.overrides") } : undefined,
			agent ? actionHint("tui.select.toggle", t("overlays.native_hint.enable_disable")) : undefined,
			this.isLocked ? undefined : { keys: ["ctrl+s", "ctrl+shift+s"], label: t("tui.scope.label") },
			search,
			file,
			locked ? undefined : { keys: ["ctrl+r"], label: t("overlays.native_hint.reload") },
			cancel(this.#draftPinned ? t("overlays.agents_hub.back_lower") : t("settings.selector.close")),
		];
	}

	get blocksMenuHistory(): boolean {
		const editor = this.#definitionEditor;
		// Never jump away from a modal picker, pending rename, or unsaved generated patch.
		return (
			this.#fullEditor ||
			editor?.busy === true ||
			(editor?.reviewing === true && editor.dirty) ||
			this.#pendingOperations > 0
		);
	}

	/** History may not carry an unsaved draft or a running save into another scope's roster. */
	menuHistoryBlockedReason(snapshot: unknown): string | undefined {
		if (this.blocksMenuHistory) return this.lockReason;
		const scope =
			typeof snapshot === "object" && snapshot !== null && "scope" in snapshot
				? (snapshot as AgentsHubNavigationSnapshot).scope
				: undefined;
		if (scope === undefined || scope === this.#scope) return undefined;
		if (this.#pendingOperations > 0 || this.#definitionEditor?.busy || this.#draftPinned) return this.lockReason;
		return undefined;
	}

	leaveMenu(): void {
		this.#search.focused = false;
		this.#keys.reset();
	}

	#stripSnapshot(): AgentStripNavigationState | null {
		const strip = this.#strip;
		if (!strip) return null;
		return strip.kind === "chips"
			? {
					kind: "chips",
					agentName: strip.agent.name,
					property: strip.property,
					index: strip.index,
					start: this.#stripStart,
				}
			: {
					kind: "pattern",
					agentName: strip.agent.name,
					property: strip.property,
					value: strip.input.getValue(),
					cursor: strip.input.getCursor(),
				};
	}

	#restoreStrip(state: AgentStripNavigationState | null): void {
		this.#closeStrip();
		if (!state) return;
		const agent = this.#allAgents.find(candidate => candidate.name === state.agentName);
		if (!agent) return;
		if (state.kind === "pattern") {
			this.#openPatternStrip(agent, state.property);
			const strip = this.#strip;
			if (strip?.kind === "pattern") {
				strip.input.setValue(state.value);
				strip.input.setCursor(state.cursor);
			}
		} else {
			if (state.property) this.#openPropertyStrip(agent, state.property);
			else this.#openAgentStrip(agent);
			const strip = this.#strip;
			if (strip?.kind === "chips") strip.index = Math.max(0, Math.min(strip.chips.length - 1, state.index));
			this.#stripStart = Math.max(0, state.start);
		}
	}

	navigationSnapshot(): AgentsHubNavigationSnapshot {
		const selected = this.#rows[this.#rowIndex];
		return {
			scope: this.#scope,
			target: this.#deps.historyTarget,
			selectedRow: selected ? listRowId(selected) : undefined,
			search: this.#search.navigationSnapshot(),
			listViewport: this.#viewport.top,
			notice: this.#notice,
			strip: this.#stripSnapshot(),
			assigning: this.#assigning
				? {
						agentName: this.#assigning.agent.name,
						property: this.#assigning.property,
						browser: this.#browser.navigationSnapshot(),
						parent: this.#assignParent,
					}
				: undefined,
			create:
				(this.#definitionFocused || this.#draftPinned) && this.#definitionEditor
					? {
							...this.#definitionEditor.navigationSnapshot(),
							original: this.#editingOriginal,
							destinations: this.#draftDestinations,
						}
					: undefined,
			definitionFocused: this.#definitionFocused,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (this.blocksMenuHistory || this.#disposed) return;
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as AgentsHubNavigationSnapshot;
		if (!state.search || !SETTINGS_FILE_SCOPES.includes(state.scope)) return;
		this.#restoringNavigation = true;
		this.#keys.reset();
		try {
			this.#assigning = null;
			this.#assignParent = null;
			this.#clearCreateFlow(false);
			this.#scope = state.scope;
			this.#search.restoreNavigation(state.search);
			this.#buildRows();
			const selected = this.#rows.findIndex(rowDef => listRowId(rowDef) === state.selectedRow);
			this.#rowIndex = selected >= 0 ? selected : 0;
			this.#viewport.setTop(state.listViewport);
			const sameTarget = state.target === this.#deps.historyTarget;
			const original = sameTarget ? state.create?.original : undefined;
			const definitionIndex = original
				? this.#rows.findIndex(
						row =>
							row.kind === "agent" &&
							(original.filePath
								? row.agent.filePath === original.filePath
								: row.agent.source === original.source && row.agent.name === original.name),
					)
				: -1;
			// History can still move the roster cursor, but can't reopen a stale definition.
			if (!sameTarget || (original && definitionIndex < 0)) {
				this.#notice = null;
				this.#strip = null;
				this.#requestRender();
				return;
			}
			this.#notice = state.notice;
			this.#restoreStrip(state.strip);
			if (state.assigning) {
				const agent = this.#allAgents.find(candidate => candidate.name === state.assigning!.agentName);
				if (agent) {
					this.#startAssign(agent, state.assigning.property);
					this.#assignParent = state.assigning.parent;
					this.#browser.restoreNavigation(state.assigning.browser);
				}
			} else if (state.create) {
				const row = this.#rows[definitionIndex];
				if (definitionIndex >= 0) this.#rowIndex = definitionIndex;
				this.#beginCreateFlow(
					row?.kind === "agent" ? row.agent : undefined,
					undefined,
					state.definitionFocused ?? true,
					state.create,
				);
			}
		} finally {
			this.#restoringNavigation = false;
		}
		this.#requestRender();
	}

	render(width: number): readonly string[] {
		this.#syncDefinitionEditor();
		if (this.#fullEditor && this.#definitionEditor) return this.#definitionEditor.render(width);
		// The roster lives in the sidebar: widen it to the longest name, plus its source tag (` ❯ ● name  source`)
		// when the frame is wide. Narrow frames truncate names and tags instead, so the detail pane keeps its values.
		const withTags = width >= ROSTER_TAGS_MIN_WIDTH;
		let sidebarFit = 0;
		for (const rowDef of this.#rows) {
			if (rowDef.kind !== "agent") continue;
			const { agent } = rowDef;
			sidebarFit = Math.max(
				sidebarFit,
				visibleWidth(sanitizeDisplaySingleLine(agent.name)) +
					(withTags ? visibleWidth(this.#rowTag(agent)) : 0) +
					7,
			);
		}
		sidebarFit = Math.min(sidebarFit, width - FRAME_CHROME_WIDTH - DETAIL_MIN_WIDTH);
		const framed = this.#frame.render(width, this.#terminalRows() - SCOPE_ROWS, [], this.#renderFooter(width - 4), {
			sidebarFit,
			narrow: this.#definitionFocused || this.#assigning ? "right" : "left",
			splitAt: 52,
		});
		const [top = "", ...rest] = framed;
		return this.#help.render(
			[top, boxRow(this.#scopeSection.render(width - 4, false), width), divider(width), ...rest],
			width,
		);
	}
}
