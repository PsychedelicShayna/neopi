/** @jsxImportSource @oh-my-pi/pi-tui */
/** Scoped agent definitions and independent name-based override strips. */
import { t } from "@oh-my-pi/pi-utils/i18n";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { Model } from "@oh-my-pi/pi-ai";
import { computed, type JSXNode, type KeyEvent, signal, type UiEvent, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type {
	TspKvProps,
	TspPrefsSection,
	TspPickerAction,
	TspPickerColumn,
	TspPickerItem,
	TspPickerProps,
	TspSpan,
} from "@oh-my-pi/pi-wire";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import {
	buildBrowserItems,
	type ModelBrowserItem,
	type ModelBrowserSource,
	sortModelItems,
} from "../../../modes/view-model/overlays/model-browser";
import type { AgentSource } from "../../../task/task-details";
import type {
	AgentDefinitionDraft,
	AgentDefinitionInspection,
	AgentDefinitionScope,
	AgentEditorDeps,
} from "../../../modes/view-model/overlays/agent-definition-fields";
import { FuzzyQuery } from "../../../utils/fuzzy";
import { shortenPath } from "../../../utils/render-utils";
import "../../styles/pickers/agents-hub";
import type {
	AgentsHubBody,
	AgentsHubFooter,
	AgentsHubTerm,
	AgentsListRow,
	AgentsSidebarEntry,
} from "../../styles/pickers/agents-hub";
import { span } from "./agent-hub-model";
import { ModelBrowser } from "./model-browser";
import { ModelBrowserState } from "./model-browser-state";
import { closeAction, pickerKeys } from "./select-sheet";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { AGENT_DEFINITION_SCOPES } from "../../../modes/view-model/overlays/agent-definition-fields";
import {
	AgentDefinitionEditor,
	definitionDraft,
	definitionFields,
	type DefinitionSummary,
	type DefinitionHandle,
	type DefinitionPosition,
} from "./agent-definition-editor";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import { bindingGlyph } from "../../styles/panels/common";
import { actionKeyId, cancelKbd, confirmKbd } from "../../keys/hints";
import { getOwner } from "@oh-my-pi/pi-tui";
import { onCleanup } from "@oh-my-pi/pi-tui";
import { runWithOwner } from "@oh-my-pi/pi-tui";
import { createRoot } from "@oh-my-pi/pi-tui";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import { nativeSupports } from "@oh-my-pi/pi-tui";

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

/** The per-agent knob a strip or the model browser edits. */
export type PropertyKind = "model" | "prewalk" | "advisor";

/** Concrete directories pinned when a draft starts; null means the scope could not be resolved. */
export type AgentDefinitionDestinations = Readonly<Partial<Record<AgentDefinitionScope, string | null>>>;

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

export interface AgentsPosition {
	target?: string;
	scope: AgentDefinitionScope;
	selected?: string;
	scroll: number;
	filter: { value: string; query: string; focused: boolean; cursor: number };
	document?: DefinitionPosition;
	rosterFocused: boolean;
	strip?: Strip;
	assigning?: {
		property: PropertyKind;
		browser: {
			query: string;
			value: string;
			cursor: number;
			filterFocused: boolean;
			selected?: string;
			top: { item: number; lineOffset: number };
		};
	};
}
/** What the hub hands its host through {@link AgentsHubProps.ref}. */
export interface AgentsHubHandle {
	/** Rediscover agents (the host awaits the first load before showing the hub). */
	reload(): Promise<void>;
	position(): AgentsPosition;
	blocksHistory(): boolean;
	/**
	 * The hub's key handler, for the host to route keys from a node that
	 * outlives the hub's root: the root swaps between a picker and a card
	 * (pattern input, model browser, create flow), so focus on it goes stale.
	 */
	onKey(key: KeyEvent): boolean;
}

export interface AgentsHubProps {
	readonly initial?: AgentsPosition;
	readonly visit?: (page: string) => void;
	readonly deps: AgentsHubDeps;
	/** Terminal rows (the hub fills them). */
	readonly rows: () => number;
	readonly onCancel: () => void;
	readonly focusPage?: () => void;
	readonly ref?: (hub: AgentsHubHandle) => void;
}

const SOURCE_LABEL: Record<AgentSource, string> = {
	session: "Session",
	project: "Project",
	user: "User",
	bundled: "Bundled",
};
const originOrder = (agent: HubAgent) => (agent.scope ? 0 : agent.plugin ? 1 : 2);
const AGENT_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "model", head: "Model", format: "text", priority: 4, min: 8 },
	{ id: "prewalk", head: "Prewalk", format: "text", priority: 2 },
	{ id: "advisor", head: "Advisor", format: "text", priority: 3 },
];
const SOURCE_COLUMN: TspPickerColumn = { id: "source", head: "Source", format: "dim", priority: 1 };
const NEW_ROW = "new";
/** Summary rows pinned under the list. */
const DETAIL_ROWS = 4;

/** A body row: an agent or the trailing "+ New agent…". */
type ListRow = { kind: "agent"; agent: HubAgent } | { kind: "new" };

type StripAction =
	| { kind: "toggle" }
	| { kind: "property"; property: PropertyKind }
	| { kind: "set"; property: PropertyKind; value: string | undefined }
	| { kind: "pick"; property: PropertyKind }
	| { kind: "pattern"; property: PropertyKind };

interface StripChip {
	readonly label: string;
	readonly action: StripAction;
}

type Strip =
	| { kind: "chips"; agent: HubAgent; property?: PropertyKind; chips: StripChip[]; index: number }
	| { kind: "pattern"; agent: HubAgent; property: PropertyKind; text: string; cursor: number };

/** A one-line or multi-line text field state. */
interface Field {
	text: string;
	cursor: number;
}

function rowId(row: ListRow): string {
	return row.kind === "new"
		? NEW_ROW
		: row.agent.filePath
			? `file:${row.agent.filePath}`
			: `agent:${row.agent.source}:${row.agent.name}`;
}

/** Edit a field with `key` (printable text, deletion, caret moves); `multiline` takes Enter as a newline. */
function editField(field: Field, key: KeyEvent): boolean {
	const { text, cursor } = field;
	switch (key.id) {
		case "backspace":
			if (cursor > 0) {
				field.text = text.slice(0, cursor - 1) + text.slice(cursor);
				field.cursor = cursor - 1;
			}
			return true;
		case "delete":
			field.text = text.slice(0, cursor) + text.slice(cursor + 1);
			return true;
		case "left":
			field.cursor = Math.max(0, cursor - 1);
			return true;
		case "right":
			field.cursor = Math.min(text.length, cursor + 1);
			return true;
		case "home":
			field.cursor = text.lastIndexOf("\n", cursor - 1) + 1;
			return true;
		case "end": {
			const end = text.indexOf("\n", cursor);
			field.cursor = end < 0 ? text.length : end;
			return true;
		}
	}
	if (key.text && !/[\x00-\x1f\x7f]/.test(key.text)) {
		field.text = text.slice(0, cursor) + key.text + text.slice(cursor);
		field.cursor = cursor + key.text.length;
		return true;
	}
	return false;
}

const isCancel = (key: KeyEvent): boolean => matchesSelectCancel(key);

/** The agents hub. */
export function AgentsHub(props: AgentsHubProps): JSXNode {
	const { deps } = props;
	const revision = signal(0);

	let allAgents: HubAgent[] = [];
	let activeEntryId = "source:project";
	let rows: ListRow[] = [];
	let rowIndex = 0;
	let listScroll = 0;

	let notice: string | null = null;
	let loadError: string | null = null;
	let strip: Strip | null = null;
	let assigning: { agent: HubAgent; property: PropertyKind } | null = null;
	const editors: { node: JSXNode; handle: DefinitionHandle; dispose(): void }[] = [];
	let rosterFocused = true;
	const pinned = () => editors.at(-1)?.handle.pinned() ?? false;
	const lockReason = "Save or discard changes before changing the selected definition or scope.";
	let initial = props.initial?.target === deps.historyTarget ? props.initial : undefined;
	let writing = false;
	const owner = getOwner();
	let disposed = false;
	let busy = false;
	const closeEditor = () => {
		editors.pop()?.dispose();
		rosterFocused = !editors.length;
		if (rosterFocused && rows[rowIndex]?.kind === "new") rowIndex = 0;
		notice = null;
		touch();
	};
	onCleanup(() => {
		disposed = true;
		for (const editor of editors) editor.dispose();
	});
	const scope = () => activeEntryId.slice(7) as AgentDefinitionScope;
	const locked = () => disposed || busy || !rosterFocused;
	const keys = new MenuKeyReader();
	let filter = new MenuSearchField();

	const browser = new ModelBrowserState(deps.browserSource, {
		emptyText: () => "  No models available — configure a provider in /models first.",
	});
	browser.setShowProvider(true);

	// ─── Data ───────────────────────────────────────────────────────────────

	const entries = (): AgentsSidebarEntry[] =>
		AGENT_DEFINITION_SCOPES.map(source => ({
			id: "source:" + source,
			label: SOURCE_LABEL[source],
		}));
	let sidebar = entries();
	const activeEntry = (): AgentsSidebarEntry => sidebar.find(entry => entry.id === activeEntryId) ?? sidebar[0]!;
	const buildSidebar = () => {
		sidebar = entries();
	};

	const buildRows = (): void => {
		const scoped = allAgents.filter(agent => !agent.scope || agent.scope === scope());
		const query = filter.query.trim();
		let filtered = scoped;
		if (query) {
			const tokens = query.split(/\s+/).map(token => new FuzzyQuery(token));
			filtered = scoped.filter(agent => {
				const text = `${agent.name} ${agent.description} ${SOURCE_LABEL[agent.source]} ${agent.overrideModel ?? ""}`;
				return tokens.every(token => token.match(text).matches);
			});
		}
		rows = [...filtered.map((agent): ListRow => ({ kind: "agent", agent })), { kind: "new" }];
	};

	const clampRow = (): void => {
		rowIndex = Math.max(0, Math.min(rowIndex, rows.length - 1));
	};

	const selectedAgent = (): HubAgent | undefined => {
		const row = rows[rowIndex];
		return row?.kind === "agent" ? row.agent : undefined;
	};

	// Keep one preview for this selection, not a catalog cache shared between agents or hub opens.
	let modelPreview:
		| { agent: HubAgent; revision: number; override?: string; patterns: string; resolved?: string }
		| undefined;
	const modelFor = (agent: HubAgent) => {
		const settingsRevision = deps.browserSource.revision;
		if (
			modelPreview?.agent === agent &&
			modelPreview.revision === settingsRevision &&
			modelPreview.override === agent.overrideModel
		)
			return modelPreview;
		const patterns = deps.effectiveModelPatterns(agent);
		modelPreview = {
			agent,
			revision: settingsRevision,
			override: agent.overrideModel,
			patterns: patterns.join(","),
			resolved: deps.resolvePatterns(patterns),
		};
		return modelPreview;
	};
	const touch = (): void => {
		if (modelPreview && (modelPreview.agent !== selectedAgent() || assigning || editors.length > 0))
			modelPreview = undefined;
		revision.set(revision() + 1);
	};

	const reload = async (): Promise<void> => {
		if (disposed) return;
		busy = true;
		loadError = null;
		try {
			const selected = rows[rowIndex];
			const selectedId = selected && rowId(selected);
			const loaded = await deps.loadAgents();
			if (disposed) return;
			allAgents = loaded.sort((a, b) => originOrder(a) - originOrder(b) || a.name.localeCompare(b.name));
			buildSidebar();
			buildRows();
			if (initial) {
				const state = initial;
				initial = undefined;
				restore(state);
			} else if (selectedId) {
				const index = rows.findIndex(row => rowId(row) === selectedId);
				if (index >= 0) rowIndex = index;
			}
			clampRow();
		} catch (error) {
			allAgents = [];
			buildSidebar();
			buildRows();
			loadError = error instanceof Error ? error.message : String(error);
		}
		modelPreview = undefined;
		touch();
	};

	// ─── Settings ───────────────────────────────────────────────────────────

	const overrideFor = (agent: HubAgent, property: PropertyKind): string | undefined =>
		property === "model"
			? agent.overrideModel
			: property === "prewalk"
				? agent.prewalkOverride
				: agent.advisorOverride;

	/** One line on what `property` resolves to now (notices). */
	const describeProperty = (agent: HubAgent, property: PropertyKind): string => {
		if (property === "model") {
			const { patterns, resolved } = modelFor(agent);
			const base = agent.overrideModel ?? (patterns || "session model");
			return `${agent.name} model: ${base}${resolved ? ` → ${resolved}` : ""}`;
		}
		const pattern =
			property === "prewalk" ? deps.effectivePrewalkPattern(agent) : deps.effectiveAdvisorPattern(agent);
		return `${agent.name} ${property}: ${pattern ? `on (${pattern})` : "off"}`;
	};

	/** A property chip's short value. */
	const propertySummary = (agent: HubAgent, property: PropertyKind): string => {
		if (property === "model") return agent.overrideModel ?? "auto";
		return (
			(property === "prewalk" ? deps.effectivePrewalkPattern(agent) : deps.effectiveAdvisorPattern(agent)) ?? "off"
		);
	};

	const globalBan = (agent: HubAgent, disabled: boolean) => {
		deps.setAgentDisabled(agent.name, { disabled });
		for (const other of allAgents)
			if (other.name === agent.name) {
				other.globallyDisabled = disabled;
				other.disabled = disabled || other.scopeEnabled === false;
			}
	};
	const toggleAgent = (agent: HubAgent): void => {
		if (locked() || !allAgents.includes(agent)) return;
		if (!agent.scope || !agent.filePath) return globalBan(agent, !agent.disabled);
		busy = writing = true;
		void deps
			.saveDefinition(
				agent.scope,
				definitionDraft(agent),
				agent,
				deps.definitionDestinations?.(),
				agent.disabled ? "enable" : "disable",
			)
			.then(() => {
				if (!disposed) return reload();
			})
			.catch(error => {
				notice = error instanceof Error ? error.message : String(error);
			})
			.finally(() => {
				busy = writing = false;
				if (!disposed) touch();
			});
	};

	const setOverride = (agent: HubAgent, property: PropertyKind, value: string | undefined): void => {
		const trimmed = value?.trim() || undefined;
		deps.setAgentOverride(property, agent.name, trimmed);
		for (const other of allAgents)
			if (other.name === agent.name) {
				if (property === "model") other.overrideModel = trimmed;
				else if (property === "prewalk") other.prewalkOverride = trimmed;
				else other.advisorOverride = trimmed;
			}
		notice = describeProperty(agent, property);
	};

	// ─── Strips ─────────────────────────────────────────────────────────────

	/** The agent strip: enable/disable, then each knob. */
	const openAgentStrip = (agent: HubAgent): void => {
		strip = {
			kind: "chips",
			agent,
			chips: [
				{ label: agent.disabled ? "enable" : "disable", action: { kind: "toggle" } },
				...(["model", "prewalk", "advisor"] as const).map((property): StripChip => ({
					label: property,
					action: { kind: "property", property },
				})),
			],
			index: 1,
		};
	};

	/** A knob's value strip. */
	const openPropertyStrip = (agent: HubAgent, property: PropertyKind): void => {
		const chips: StripChip[] = [];
		if (property === "model") {
			chips.push({ label: "pick model…", action: { kind: "pick", property } });
			chips.push({ label: "pattern…", action: { kind: "pattern", property } });
			if (agent.overrideModel)
				chips.push({ label: "clear override", action: { kind: "set", property, value: undefined } });
		} else {
			chips.push({ label: "agent default", action: { kind: "set", property, value: undefined } });
			chips.push({ label: "on", action: { kind: "set", property, value: "on" } });
			chips.push({ label: "off", action: { kind: "set", property, value: "off" } });
			chips.push({ label: "pick model…", action: { kind: "pick", property } });
			chips.push({ label: "pattern…", action: { kind: "pattern", property } });
		}
		strip = { kind: "chips", agent, property, chips, index: 0 };
	};

	const openPatternStrip = (agent: HubAgent, property: PropertyKind): void => {
		const current = overrideFor(agent, property) ?? "";
		strip = { kind: "pattern", agent, property, text: current, cursor: current.length };
	};

	const startAssign = (agent: HubAgent, property: PropertyKind): void => {
		const items = buildBrowserItems(deps.getAvailableModels());
		sortModelItems(items, { mruOrder: deps.browserSource.mruOrder });
		assigning = { agent, property };
		// The body's rows less the status row, the search field, two blanks and the detail rows.
		browser.setMaxVisible(Math.max(10, Math.max(16, props.rows()) - 4) - 6);
		browser.setItems(items);
		browser.setQuery("");
		const current = overrideFor(agent, property);
		if (current) browser.selectSelector(current);
	};

	browser.onActivate = (item: ModelBrowserItem) => {
		const target = assigning;
		if (!target) return;
		props.visit?.("");
		assigning = null;
		browser.setQuery("");
		setOverride(target.agent, target.property, item.selector);
		touch();
	};
	browser.onCancel = () => {
		if (!assigning) return;
		props.visit?.("");
		openPropertyStrip(assigning.agent, assigning.property);
		assigning = null;
		browser.setQuery("");
		touch();
	};

	const activateChip = (): void => {
		if (strip?.kind !== "chips") return;
		const current = strip;
		const chip = current.chips[current.index];
		if (!chip) return;
		const action = chip.action;
		switch (action.kind) {
			case "toggle":
				toggleAgent(current.agent);
				strip = null;
				return;
			case "property":
				openPropertyStrip(current.agent, action.property);
				return;
			case "set":
				setOverride(current.agent, action.property, action.value);
				strip = null;
				return;
			case "pick":
				props.visit?.(`assign:${current.agent.name}:${action.property}`);
				strip = null;
				startAssign(current.agent, action.property);
				return;
			case "pattern":
				openPatternStrip(current.agent, action.property);
				return;
		}
	};

	/** Esc on a strip: a value strip steps back to the agent strip, the agent strip closes. */
	const stripBack = (current: Strip): void => {
		if (current.kind === "chips" && current.property) openAgentStrip(current.agent);
		else if (current.kind === "pattern") openPropertyStrip(current.agent, current.property);
		else strip = null;
	};

	const beginCreate = (
		original?: HubAgent,
		copy = false,
		rename = false,
		name?: string,
		restored?: DefinitionPosition,
	): void => {
		if ((busy && !restored) || disposed) return;
		let handle!: DefinitionHandle;
		const editor = runWithOwner(owner, () =>
			createRoot(dispose => ({
				dispose,
				node: AgentDefinitionEditor({
					initial: restored,
					ref: value => {
						handle = value;
					},
					toRoster: () => {
						if (editors.length !== 1) return;
						rosterFocused = true;
						if (pinned()) notice = lockReason;
						touch();
					},
					create: () => {
						closeEditor();
						activateRow({ kind: "new" });
					},
					deps,
					all: allAgents,
					scope: scope(),
					original,
					copy,
					rename,
					name,
					close: closeEditor,
					missing: target => beginCreate(undefined, false, false, target),
					saved: async (target, path, copied) => {
						activeEntryId = "source:" + target;
						filter = new MenuSearchField();
						await reload();
						if (disposed) return;
						const index = path
							? rows.findIndex(r => r.kind === "agent" && r.agent.filePath === path && r.agent.scope === target)
							: -1;
						const row = rows[index];
						if (copied && (row?.kind !== "agent" || !row.agent.disabled || row.agent.scopeEnabled !== false))
							throw new Error("Could not reload the inactive copy: " + path);
						closeEditor();
						if (index >= 0) {
							rowIndex = index;
							reveal();
						}
						if (copied && row?.kind === "agent") beginCreate(row.agent, false, true);
						else if (!loadError) notice = path ? "Saved " + shortenPath(path) : "Definition removed";
						touch();
					},
				}),
			})),
		);
		editors.push({ ...editor, handle });
		rosterFocused = false;
		touch();
	};

	// ─── Navigation ─────────────────────────────────────────────────────────

	const visibleRows = (): number => {
		const bodyRows = Math.max(10, Math.max(16, props.rows()) - 4);
		// Scope tabs, status, search and a blank before the list.
		return Math.max(3, bodyRows - 4 - DETAIL_ROWS);
	};

	/** Keep the selection inside the list's window. */
	const reveal = (): void => {
		const visible = visibleRows();
		if (rowIndex < listScroll) listScroll = rowIndex;
		else if (rowIndex >= listScroll + visible) listScroll = rowIndex - visible + 1;
		listScroll = Math.max(0, Math.min(listScroll, Math.max(0, rows.length - visible)));
	};

	const setScope = (id: string): void => {
		if (locked() || filter.focused || strip || assigning || !sidebar.some(item => item.id === id)) return;
		activeEntryId = id;
		buildRows();
		rowIndex = 0;
		listScroll = 0;
	};

	const moveSidebar = (delta: number): void => {
		const count = sidebar.length;
		const index = sidebar.findIndex(entry => entry.id === activeEntryId);
		setScope(sidebar[(index + delta + count) % count]!.id);
	};

	const activateRow = (row: ListRow | undefined): void => {
		if (!row) return;
		if (editors.length) {
			rosterFocused = false;
			notice = null;
			return;
		}
		if (row.kind === "new") {
			rowIndex = rows.length - 1;
			reveal();
			beginCreate();
		} else beginCreate(row.agent);
	};

	// ─── Keys ───────────────────────────────────────────────────────────────

	const restore = (state: AgentsPosition) => {
		activeEntryId = "source:" + state.scope;
		filter.restoreNavigation(state.filter);
		buildRows();
		const index = rows.findIndex(row => rowId(row) === state.selected);
		if (index < 0) return;
		rowIndex = index;
		listScroll = state.scroll;
		const agent = selectedAgent();
		if (state.document) {
			if (state.document.original && !agent) return;
			beginCreate(agent, false, false, undefined, state.document);
			rosterFocused = state.rosterFocused;
			if (rosterFocused && pinned()) notice = lockReason;
		} else if (agent && state.assigning) {
			startAssign(agent, state.assigning.property);
			browser.restoreNavigation(state.assigning.browser);
		} else if (agent && state.strip) strip = { ...state.strip, agent };
	};

	const onStripKey = (current: Strip, key: KeyEvent): void => {
		if (isCancel(key)) return stripBack(current);
		if (current.kind === "pattern") {
			if (key.id === "enter") {
				setOverride(current.agent, current.property, current.text);
				strip = null;
				return;
			}
			const field = { text: current.text, cursor: current.cursor };
			if (editField(field, key)) strip = { ...current, ...field };
			return;
		}
		const count = current.chips.length;
		const action = keys.read(key);
		if (!action || action === "pending") return;
		switch (action.kind) {
			case "move":
				current.index = (current.index + action.delta + count) % count;
				break;
			case "boundary":
				current.index = action.edge === "first" ? 0 : count - 1;
				break;
			case "confirm":
				activateChip();
				break;
			case "horizontal":
			case "context":
				strip = null;
				if (action.kind === "context" || action.delta > 0) activateRow(rows[rowIndex]);
				break;
		}
	};

	const editDisabled = (agent?: HubAgent) => {
		if (agent?.source === "bundled") return t("overlays.agents_hub.bundled_file_hint");
		if (agent?.plugin) return t("overlays.agents_hub.plugin_read_only", { scope: SOURCE_LABEL[scope()] });
		if (!agent?.scope || !agent.filePath || !deps.openDefinitionFile)
			return t("overlays.agents_hub.no_editable_file");
	};
	const editFile = (agent: HubAgent) => {
		notice = editDisabled(agent) ?? null;
		if (notice || !agent.filePath || !deps.openDefinitionFile) return;
		busy = writing = true;
		void deps
			.openDefinitionFile(agent.filePath, deps.definitionDestinations?.())
			.then(reload)
			.catch(error => {
				notice = error instanceof Error ? error.message : String(error);
			})
			.finally(() => {
				busy = writing = false;
				if (!disposed) touch();
			});
	};

	const onListKey = (key: KeyEvent): void => {
		if (assigning) {
			if (!browser.handleKey(key)) {
				const motion = keys.read(key);
				if (motion && motion !== "pending" && motion.kind === "horizontal" && motion.delta < 0)
					browser.onCancel?.();
			}
			return;
		}
		if (filter.handle(key)) {
			keys.reset();
			buildRows();
			rowIndex = listScroll = 0;
			return;
		}
		const agent = selectedAgent();
		if (key.id === "ctrl+s" || key.id === "ctrl+shift+s") return moveSidebar(key.id === "ctrl+s" ? 1 : -1);
		if (key.id === "ctrl+r") {
			void reload();
			return;
		}
		if (key.id === "n") return activateRow({ kind: "new" });
		if (key.id === "b" && agent?.globallyDisabled) return globalBan(agent, false);
		if (key.id === "c" && agent) return beginCreate(agent, true);
		if (key.id === "o" && agent) return openAgentStrip(agent);
		if (key.id === "ctrl+g" && agent) return editFile(agent);
		const action = keys.read(key);
		if (!action || action === "pending") return;
		switch (action.kind) {
			case "cancel":
				props.onCancel();
				return;
			case "search":
				filter.focus();
				return;
			case "context":
			case "confirm":
				activateRow(rows[rowIndex]);
				return;
			case "horizontal":
				if (action.delta > 0) activateRow(rows[rowIndex]);
				else props.onCancel();
				return;
			case "toggle":
				if (agent) toggleAgent(agent);
				return;
			case "scroll":
				listScroll = Math.max(0, Math.min(Math.max(0, rows.length - visibleRows()), listScroll + action.delta));
				return;
			case "boundary":
				rowIndex = action.edge === "first" ? 0 : rows.length - 1;
				break;
			default:
				rowIndex +=
					action.delta *
					(action.kind === "page"
						? visibleRows()
						: action.kind === "halfPage"
							? Math.max(1, Math.floor(visibleRows() / 2))
							: 1);
		}
		clampRow();
		reveal();
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (locked()) return true;
		if (editors.length) {
			if (key.id === "tab" || key.id === "shift+tab" || key.id === "enter") {
				activateRow(rows[rowIndex]);
				touch();
				return true;
			}
			if (pinned()) {
				if (isCancel(key)) {
					rosterFocused = false;
					editors.at(-1)!.handle.back();
				} else notice = lockReason;
				touch();
				return true;
			}
			closeEditor();
		}
		if (strip) onStripKey(strip, key);
		else onListKey(key);
		touch();
		return true;
	};

	// ─── Native events ──────────────────────────────────────────────────────

	const pickRow = (item: string, activate: boolean): void => {
		const index = rows.findIndex(row => rowId(row) === item);
		if (index < 0) return;
		rowIndex = index;
		reveal();
		if (activate) activateRow(rows[index]);
	};

	const pickChip = (item: string, activate: boolean): void => {
		const index = Number(item);
		if (strip?.kind !== "chips" || !Number.isInteger(index) || !strip.chips[index]) return;
		strip.index = index;
		if (activate) activateChip();
	};

	/** Card events name a child list; sheet rows belong to the picker, even inside a fullscreen layer. */
	const onPick = (item: string, keypath: string, activate: boolean): void => {
		const target = keypath.slice(keypath.lastIndexOf("/") + 1);
		if (locked() || pinned()) return;
		if (editors.length) closeEditor();
		const inert = strip !== null || assigning !== null;
		if (target === "strip") pickChip(item, activate);
		else if (target === "scopes") {
			if (!inert) setScope(item);
		} else if (!inert && (target === "agents" || sheetMode())) pickRow(item, activate);
		touch();
	};

	const editFieldRow = (id: string) => {
		if (busy || disposed || strip || assigning || filter.focused || !fieldRows()?.some(field => field.id === id))
			return;
		if (rosterFocused) activateRow(rows[rowIndex]);
		editors.at(-1)?.handle.pick(id);
		touch();
	};
	const onAction = (act: string, event: Extract<UiEvent, { type: "action" }>): void => {
		if (act === "edit" && typeof event.value === "string") return editFieldRow(event.value);
		if (locked()) return;
		if (editors.length) {
			if (act === "switch-pane" || act === "configure") {
				activateRow(rows[rowIndex]);
				touch();
				return;
			}
			if (pinned()) {
				if (act === "close") {
					rosterFocused = false;
					editors.at(-1)!.handle.back();
				} else notice = lockReason;
				touch();
				return;
			}
			closeEditor();
		}
		if (act === "close") {
			if (strip) stripBack(strip);
			else if (assigning) browser.handleCancel();
			else if (filter.back()) {
				keys.reset();
				buildRows();
				rowIndex = listScroll = 0;
			} else props.onCancel();
		} else if (strip?.kind === "chips") {
			if (act === "strip") pickChip(String(event.value), true);
			else if (act === "apply") activateChip();
			else if (act === "back") stripBack(strip);
		} else {
			const agent = selectedAgent();
			switch (act) {
				case "edit-file":
					if (agent) editFile(agent);
					break;
				case "overrides":
					if (agent) openAgentStrip(agent);
					break;
				case "copy":
					if (agent) beginCreate(agent, true);
					break;
				case "clear-ban":
					if (agent?.globallyDisabled) globalBan(agent, false);
					break;
				case "scope-next":
					moveSidebar(1);
					break;
				case "tab":
				case "scope":
					if (typeof event.value === "string") setScope(event.value);
					break;
				case "edit-definition":
				case "switch-pane":
				case "configure":
					activateRow(rows[rowIndex]);
					break;
				case "toggle":
					if (agent) toggleAgent(agent);
					break;
				case "model":
					if (agent) openPropertyStrip(agent, "model");
					break;
				case "new":
					activateRow({ kind: "new" });
					break;
				case "reload":
					void reload();
					break;
			}
		}
		touch();
	};

	// ─── Native tree ────────────────────────────────────────────────────────

	const sheetMode = computed(() => {
		revision();
		return (!nativeRendering() || nativeSupports("picker")) && !assigning && strip?.kind !== "pattern";
	});

	const chipLabel = (agent: HubAgent, chip: StripChip): string => {
		const action = chip.action;
		if (action.kind === "toggle") return agent.disabled ? "Enable" : "Disable";
		if (action.kind === "property") return `${action.property}: ${propertySummary(agent, action.property)}`;
		return chip.label;
	};

	const chipOn = (agent: HubAgent, property: PropertyKind | undefined, chip: StripChip): boolean | undefined => {
		const action = chip.action;
		if (action.kind !== "set" || action.property === "model" || !property) return undefined;
		return overrideFor(agent, property)?.toLowerCase() === action.value;
	};

	/** A chip's styled spans (footer strip). */
	const chipSpans = (agent: HubAgent, property: PropertyKind | undefined, chip: StripChip): TspSpan[] => {
		const action = chip.action;
		switch (action.kind) {
			case "toggle":
				return chip.label === "enable"
					? [span(`${currentTheme().symbols.symbol("status.enabled")} enable`, "success")]
					: [span(`${currentTheme().symbols.symbol("status.disabled")} disable`, "dim")];
			case "property":
				return [span(action.property, "accent"), span(`: ${propertySummary(agent, action.property)}`, "dim")];
			case "set": {
				if (action.property === "model") return [span(chip.label, "warning")];
				const current = property ? overrideFor(agent, property)?.toLowerCase() : undefined;
				return current === action.value
					? [span(`${currentTheme().symbols.symbol("status.enabled")} ${chip.label}`, "accent")]
					: [span(chip.label, "muted")];
			}
			case "pick":
				return [span(chip.label, "accent")];
			case "pattern":
				return [span(chip.label, "muted")];
		}
	};

	const pickerItem = (row: ListRow): TspPickerItem => {
		if (row.kind === "new") return { id: NEW_ROW, label: "New agent…", icon: "plus", tone: "muted" };
		const agent = row.agent;
		const prewalk = deps.effectivePrewalkPattern(agent);
		const advisor = deps.effectiveAdvisorPattern(agent);
		return {
			id: rowId(row),
			label: agent.name,
			mono: true,
			detail: sanitizeDisplaySingleLine(agent.description),
			dot: agent.disabled ? "muted" : "success",
			facts: {
				model: agent.overrideModel ? agent.overrideModel : [span("auto", "dim")],
				prewalk: prewalk ?? [span("off", "dim")],
				advisor: advisor ?? [span("off", "dim")],
				source: SOURCE_LABEL[agent.source],
			},
		};
	};

	const pickerProps = computed((): TspPickerProps => {
		revision();
		const tabs = sidebar.map(({ id, label }) => ({ id, label }));
		const chips = strip?.kind === "chips" ? strip : null;
		const agent = selectedAgent();
		const noAgent = agent ? undefined : "Select an agent";
		const fileReason = editDisabled(agent);
		const actions: TspPickerAction[] = chips
			? [
					{ id: "apply", label: chips.property ? "Apply" : "Open", keys: confirmKbd(), primary: true },
					{ id: "back", label: chips.property ? "Back" : "Cancel", keys: pickerKeys(cancelKbd()), end: true },
				]
			: [
					{ id: "configure", label: agent ? "Configure" : "Create", keys: confirmKbd(), primary: true },
					{
						id: "toggle",
						label: "Toggle",
						keys: ["space"],
						on: agent ? !agent.disabled : undefined,
						disabled: noAgent,
					},
					{ id: "overrides", label: "Overrides", keys: ["o"], disabled: noAgent },
					{ id: "copy", label: "Copy to scope", keys: ["c"], disabled: noAgent },
					{
						id: "edit-file",
						label: t("overlays.agents_hub.open_file"),
						keys: fileReason ? undefined : ["ctrl", "g"],
						disabled: fileReason,
					},
					...(agent?.globallyDisabled ? [{ id: "clear-ban", label: "Clear global ban", keys: ["b"] }] : []),
					{ id: "model", label: "Model", disabled: noAgent },
					{ id: "switch-pane", label: "Definition", keys: ["tab"] },
					{ id: "new", label: "New agent", keys: ["n"] },
					{ id: "reload", label: "Reload", keys: ["ctrl", "r"] },
					closeAction(),
				];
		const selected = rows[rowIndex];
		return {
			title: "Agents",
			subtitle: notice ?? undefined,
			icon: "users",
			noun: "agents",
			size: "lg",
			layout: "rows",
			preview: "side",
			query: filter.focused || filter.value ? filter.value : null,
			cursor: filter.cursor,
			placeholder: "Search agents…",
			tabs,
			tab: activeEntryId,
			columns: [...AGENT_COLUMNS, SOURCE_COLUMN],
			items: rows.map(pickerItem),
			selected: selected ? rowId(selected) : null,
			total: Math.max(0, rows.length - 1),
			state: loadError ? "error" : "ready",
			message: loadError ?? undefined,
			strip: chips
				? {
						label: chips.property ? `${chips.agent.name} · ${chips.property}` : chips.agent.name,
						items: chips.chips.map((chip, index) => ({
							id: String(index),
							label: chipLabel(chips.agent, chip),
							on: chipOn(chips.agent, chips.property, chip),
						})),
						selected: String(chips.index),
					}
				: null,
			actions,
			focus: chips ? "strip" : "list",
		};
	});

	const preview = (): JSXNode[] => {
		const row = rows[rowIndex];
		if (!row) return [];
		if (row.kind === "new")
			return [
				<text text="New agent" role="omp.picker.title" />,
				<md text="Create a definition manually or draft it with Author." />,
			];
		const agent = row.agent;
		const { patterns, resolved } = modelFor(agent);
		const model = [patterns ? span(patterns, "mono") : span("session model", "dim")];
		if (resolved) model.push(span(" → ", "dim"), span(resolved, "mono success"));
		const prewalk = deps.effectivePrewalkPattern(agent);
		const advisor = deps.effectiveAdvisorPattern(agent);
		const facts: TspKvProps["items"][number][] = [
			{ k: "Model", v: model },
			{ k: "Prewalk", v: [prewalk ? span(prewalk, "mono") : span("off", "dim")] },
			{ k: "Advisor", v: [advisor ? span(advisor, "mono") : span("off", "dim")] },
			{ k: "Status", v: [agent.disabled ? span("Disabled", "warning") : span("Enabled", "success")] },
			{ k: "Source", v: SOURCE_LABEL[agent.source] },
		];
		if (agent.filePath) {
			// Bundled agents live in the binary (`embedded:…`): nothing to open.
			const href =
				agent.scope && !agent.plugin && agent.filePath.startsWith("/") ? `file://${agent.filePath}` : undefined;
			facts.push({ k: "File", v: [{ t: shortenPath(agent.filePath), s: "path", ...(href ? { href } : {}) }] });
		}
		return [
			<text key="title" text={agent.name} role="omp.picker.title" />,
			<md key="description" text={agent.description} />,
			<kv key="facts" items={facts} layout="grid" />,
			agent.systemPrompt.trim() && (
				<section key="prompt" head="System prompt" role="omp.agents.prompt">
					<code text={agent.systemPrompt} lang="md" wrap />
				</section>
			),
		];
	};

	const statusSpans = (): TspSpan[] => {
		if (loadError) return [span(loadError, "error")];
		if (assigning) {
			const what = assigning.property === "model" ? "model override" : `${assigning.property} model`;
			return [span(`Picking ${what} for `, "accent"), span(assigning.agent.name, "accent strong")];
		}
		if (notice) return [span(notice, "success")];
		const entry = activeEntry();
		const label = `${entry.label} agents`;
		return [span(`${label} · ${rows.filter(row => row.kind === "agent").length}`, "muted")];
	};

	const agentItem = (agent: HubAgent): JSXNode => {
		const value: TspSpan[] = [];
		const badge = (t: string, s: string): void => {
			if (value.length > 0) value.push(span("  "));
			value.push(span(t, s));
		};
		if (agent.overrideModel) badge(agent.overrideModel, "warning");
		const prewalk = deps.effectivePrewalkPattern(agent);
		if (prewalk) badge(`pre:${prewalk}`, "dim");
		const advisor = deps.effectiveAdvisorPattern(agent);
		if (advisor) badge(`adv:${advisor}`, "dim");
		return (
			<item
				key={rowId({ kind: "agent", agent })}
				label={[
					span(
						`${currentTheme().symbols.symbol(agent.disabled ? "status.disabled" : "status.enabled")} `,
						agent.disabled ? "dim" : "success",
					),
					span(agent.name, agent.disabled ? "dim" : "strong"),
				]}
				detail={[span(SOURCE_LABEL[agent.source].toLowerCase(), "dim")]}
				value={value.length > 0 ? value : undefined}
				tone={agent.disabled ? "muted" : undefined}
			/>
		);
	};

	const detailSection = (): JSXNode => {
		const agent = selectedAgent();
		if (!agent)
			return (
				<section key="detail">
					<text spans={[span("Select an agent to inspect", "dim")]} />
				</section>
			);
		const { patterns, resolved } = modelFor(agent);
		const model = [patterns ? span(patterns) : span("(session model)", "dim")];
		if (resolved) model.push(span(" → ", "dim"), span(resolved, "success"));
		const prewalk = deps.effectivePrewalkPattern(agent);
		const advisor = deps.effectiveAdvisorPattern(agent);
		return (
			<section key="detail" head={[span(agent.name, "accent strong")]}>
				<text spans={[span(agent.description, "dim")]} wrap="word" lines={2} />
				<kv
					items={[
						{ k: [span("model", "muted")], v: model },
						{ k: [span("prewalk", "muted")], v: [prewalk ? span(prewalk, "success") : span("off", "dim")] },
						{ k: [span("advisor", "muted")], v: [advisor ? span(advisor, "success") : span("off", "dim")] },
					]}
					layout="inline"
				/>
				{agent.filePath && <text spans={[span(shortenPath(agent.filePath), "path dim")]} truncate="middle" />}
			</section>
		);
	};

	type Hint = { keys: readonly string[]; label: string };
	const hints = (): Hint[] => {
		const confirm = actionKeyId("tui.select.confirm", "enter");
		const cancel = actionKeyId("tui.select.cancel", "escape");
		const nav = [actionKeyId("tui.select.up", "up"), actionKeyId("tui.select.down", "down")];
		if (strip) {
			if (strip.kind === "pattern") {
				const values = strip.property === "model" ? "a model pattern" : '"on", "off", or a model pattern';
				return [
					{ keys: [confirm], label: `${values} (role aliases like @smol and :level suffixes work; empty clears)` },
					{ keys: [cancel], label: "back" },
				];
			}
			return [
				{ keys: nav, label: "choose" },
				{ keys: [confirm], label: strip.property ? "apply" : "open" },
				{ keys: [cancel], label: strip.property ? "back" : "cancel" },
			];
		}
		if (assigning)
			return [
				{ keys: [confirm], label: "pick" },
				{ keys: nav, label: "models" },
				{ keys: [], label: "type to search" },
				{ keys: [cancel], label: "cancel" },
			];
		return [
			{ keys: [confirm], label: "configure" },
			{ keys: ["space"], label: "enable/disable" },
			{ keys: nav, label: "rows" },
			{ keys: ["ctrl+s"], label: "scope" },
			{ keys: ["o"], label: "overrides" },
			{ keys: ["c"], label: "copy" },
			...(selectedAgent()
				? [
						{
							keys: editDisabled(selectedAgent()) ? [] : ["ctrl+g"],
							label: editDisabled(selectedAgent()) ?? t("overlays.agents_hub.open_file_lower"),
						},
					]
				: []),
			{ keys: ["ctrl+r"], label: "reload" },
			{ keys: [cancel], label: "close" },
		];
	};

	const stripNode = (): JSXNode => {
		if (!strip) return null;
		if (strip.kind === "pattern")
			return (
				<row key="pattern" gap="sm" align="center">
					<text spans={[span(`${strip.agent.name} ${strip.property} pattern:`, "accent")]} />
					<col grow={1}>
						<input text={strip.text} cursor={strip.cursor} prompt="> " sendable={false} />
					</col>
				</row>
			);
		const chips = strip;
		return (
			<row gap="sm" align="center">
				<text
					spans={
						chips.property
							? [span(chips.agent.name, "accent"), span(` · ${chips.property} →`, "dim")]
							: [span(chips.agent.name, "accent"), span(" →", "dim")]
					}
				/>
				<tabs
					key="strip"
					items={chips.chips.map((chip, index) => ({
						id: String(index),
						label: chipSpans(chips.agent, chips.property, chip),
					}))}
					active={String(chips.index)}
					actions={{ click: "activate" }}
				/>
			</row>
		);
	};

	const hintsNode = (): JSXNode => (
		<row key="hints" gap="md" wrap role="omp.overlay.hints">
			{hints().map(hint => (
				<row gap="xs" align="center">
					{hint.keys.map(key => (
						<kbd keys={key.split("+")} />
					))}
					<text spans={[span(hint.label, "muted")]} />
				</row>
			))}
		</row>
	);

	const cardChildren = (): JSXNode[] => {
		const entry = activeEntry();
		const sidebarList = (
			<list key="scopes" selected={entry.id} shrink={0}>
				{sidebar.map(item => (
					<item
						key={item.id}
						label={[span(currentTheme().symbols.symbol("status.enabled") + " ", "muted"), span(item.label)]}
					/>
				))}
			</list>
		);
		let body: JSXNode[];
		if (assigning) {
			browser.setFocused(true);
			body = [<ModelBrowser browser={browser} />];
		} else {
			const selected = rows[rowIndex];
			body = [
				<text
					key="search"
					spans={[
						span("search: ", "muted"),
						filter.value ? span(filter.value, "accent") : span("type to filter", "dim"),
					]}
					truncate="end"
				/>,
				<list
					key="agents"
					selected={selected ? rowId(selected) : null}
					filter={filter.value || undefined}
					virtual
					grow={1}
					tone="accent"
					aria="Agents"
				>
					{rows.map(row =>
						row.kind === "new" ? (
							<item key={NEW_ROW} label={[span("+ New agent…", "dim")]} />
						) : (
							agentItem(row.agent)
						),
					)}
				</list>,
				detailSection(),
			];
		}
		return [
			<row key="split" gap="md" align="start" grow={1}>
				<col key="body" gap="sm" grow={1} basis={0} min={{ w: 0 }}>
					{!assigning && (
						<tabs key="scopes" items={sidebar.map(({ id, label }) => ({ id, label }))} active={activeEntryId} />
					)}
					<text key="status" spans={statusSpans()} truncate="end" />
					{body}
				</col>
			</row>,
			<rule key="divider" />,
			<col key="footer" gap="xs">
				{stripNode()}
				{hintsNode()}
			</col>,
		];
	};

	// ─── Terminal look ──────────────────────────────────────────────────────

	const footerOf = (): AgentsHubFooter => {
		if (strip?.kind === "pattern")
			return {
				kind: "pattern",
				label: `${strip.agent.name} ${strip.property} pattern:`,
				text: strip.text,
				cursor: strip.cursor,
			};
		if (strip?.kind === "chips") {
			const chips = strip;
			return {
				kind: "chips",
				prefix: chips.property
					? [span(chips.agent.name, "accent"), span(` · ${chips.property} →`, "dim")]
					: [span(chips.agent.name, "accent"), span(" →", "dim")],
				chips: chips.chips.map(chip => chipSpans(chips.agent, chips.property, chip)),
				index: chips.index,
			};
		}
		return { kind: "hints", hints: hints() };
	};

	const listRow = (row: ListRow): AgentsListRow => {
		if (row.kind === "new") return { id: NEW_ROW };
		const agent = row.agent;
		return {
			id: rowId(row),
			name: agent.name,
			disabled: agent.disabled,
			source: SOURCE_LABEL[agent.source].toLowerCase(),
			override: agent.overrideModel,
			prewalk: deps.effectivePrewalkPattern(agent),
			advisor: deps.effectiveAdvisorPattern(agent),
		};
	};

	const preferences = nativeSupports("prefs");
	const fieldRows = computed((): readonly DefinitionSummary[] | undefined => {
		revision();
		if (strip || assigning || filter.focused || filter.value) return undefined;
		const editor = editors.at(-1);
		if (editor) return editor.handle.fields();
		const agent = selectedAgent();
		return agent ? definitionFields(agent) : [];
	});
	const bodyOf = (): AgentsHubBody => {
		if (assigning) return { kind: "browser", browser };
		const agent = selectedAgent();
		let detail: Extract<AgentsHubBody, { kind: "list" }>["detail"];
		if (agent) {
			const { patterns, resolved } = modelFor(agent);
			detail = {
				description: agent.description,
				patterns,
				resolved,
				prewalk: deps.effectivePrewalkPattern(agent),
				advisor: deps.effectiveAdvisorPattern(agent),
				path: agent.filePath ? shortenPath(agent.filePath) : undefined,
			};
		}
		return {
			kind: "list",
			search: { text: filter.value, cursor: filter.cursor },
			rows: rows.map(listRow),
			selected: rowIndex,
			scroll: listScroll,
			focused: rosterFocused,
			fields: fieldRows(),
			selectedField: rosterFocused ? undefined : editors.at(-1)?.handle.selected(),
			invitation: !allAgents.some(agent => agent.scope === scope())
				? t("overlays.agents_hub.empty_scope", { scope: SOURCE_LABEL[scope()] })
				: undefined,
			detail,
		};
	};

	const term = computed((): AgentsHubTerm => {
		revision();
		return {
			look: "omp.agents",
			role: "omp.agents",
			height: Math.max(16, props.rows()),
			sidebar,
			activeEntryId,
			status: assigning
				? [
						...statusSpans(),
						span(
							` — ${bindingGlyph("tui.select.confirm", "enter")} assigns, ${bindingGlyph("tui.select.cancel", "escape")} cancels`,
							"accent",
						),
					]
				: statusSpans(),
			body: bodyOf(),
			footer: footerOf(),
			// Mouse input reaches the list only when nothing covers it.
			inert: busy || strip !== null || assigning !== null,
		};
	});

	const handlers = {
		term,
		onKey,
		onAction,
		onSelect: (item: string, event: Extract<UiEvent, { type: "select" }>) => onPick(item, event.key, false),
		onActivate: (item: string, event: Extract<UiEvent, { type: "activate" }>) => onPick(item, event.key, true),
	};
	props.ref?.({
		reload,
		onKey,
		blocksHistory: () => writing || editors.length > 1 || !!editors.at(-1)?.handle.blocksHistory(),
		position: () => ({
			target: deps.historyTarget,
			scope: scope(),
			selected: rows[rowIndex] && rowId(rows[rowIndex]!),
			scroll: listScroll,
			filter: filter.navigationSnapshot(),
			rosterFocused,
			document: editors.at(-1)?.handle.position(),
			strip: strip ? { ...strip } : undefined,
			assigning: assigning ? { property: assigning.property, browser: browser.navigationSnapshot() } : undefined,
		}),
	});

	const prefsSections = (): TspPrefsSection[] => {
		const sections: TspPrefsSection[] = [{ id: "agents-chrome", title: "Scope", rows: [] }];
		const fields = fieldRows() ?? [];
		const actions = fields.findIndex(field =>
			["raw", "generate", "save", "clone", "copy", "delete"].includes(field.id),
		);
		const groups = actions < 0 ? [fields] : [fields.slice(0, actions), fields.slice(actions)];
		for (const [index, group] of groups.entries())
			sections.push({
				id: index ? "actions" : "definition",
				title: index ? "Actions" : "Definition",
				rows: group.map(({ id, label, detail, disabled }) => ({
					id,
					label,
					disabled,
					hint: detail,
					control: { k: "action", act: "edit", label: truncate(detail ?? label, 32) },
				})),
			});
		return sections;
	};
	const embedded = computed(() => !nativeRendering() && !!fieldRows());
	const showPrefs = computed(() => preferences && !!fieldRows());
	const currentEditor = computed(() => {
		revision();
		return rosterFocused ? undefined : editors.at(-1);
	});
	return () => {
		const editor = currentEditor();
		if (props.focusPage)
			queueMicrotask(() => {
				if (!disposed) props.focusPage?.();
			});
		if (showPrefs())
			return (
				<prefs
					title="Agents"
					pages={() => {
						revision();
						return rows.map(row => ({
							id: rowId(row),
							label: row.kind === "new" ? "New agent" : row.agent.name,
						}));
					}}
					page={() => {
						revision();
						return rows[rowIndex] ? rowId(rows[rowIndex]!) : NEW_ROW;
					}}
					sections={prefsSections}
					focus={() => editor?.handle.selected() ?? null}
					lead={() => {
						revision();
						return notice ?? selectedAgent()?.description;
					}}
					onKey={key => (editor ? editor.handle.onKey(key) : onKey(key))}
					onAction={(act, event) => {
						if (act === "edit" && typeof event.value === "string") editFieldRow(event.value);
						else if (act === "page" && typeof event.value === "string" && !busy && !pinned()) {
							if (editors.length) closeEditor();
							pickRow(event.value, event.value === NEW_ROW);
							touch();
						} else if (editor && act === "close") editor.handle.back();
						else onAction(act, event);
					}}
				>
					<tabs
						key="scopes"
						items={sidebar.map(({ id, label }) => ({ id, label }))}
						active={() => {
							revision();
							return activeEntryId;
						}}
						onSelect={id => {
							if (!editor && !pinned()) {
								if (editors.length) closeEditor();
								setScope(id);
								touch();
							}
						}}
					/>
				</prefs>
			);
		if (editor && !embedded()) return editor.node;
		return sheetMode() ? (
			<picker
				{...handlers}
				onKey={editor ? editor.handle.onKey : onKey}
				title="Agents"
				subtitle={() => pickerProps().subtitle}
				icon="users"
				noun="agents"
				size="lg"
				layout="rows"
				preview="side"
				query={() => pickerProps().query}
				cursor={() => pickerProps().cursor}
				placeholder="Search agents…"
				tabs={() => pickerProps().tabs}
				tab={() => pickerProps().tab}
				columns={() => pickerProps().columns}
				items={() => pickerProps().items}
				selected={() => pickerProps().selected}
				total={() => pickerProps().total}
				state={() => pickerProps().state}
				message={() => pickerProps().message}
				strip={() => pickerProps().strip}
				actions={() => pickerProps().actions}
				focus={() => pickerProps().focus}
			>
				{() => {
					revision();
					return untrack(preview);
				}}
			</picker>
		) : (
			<card {...handlers} head="Agents" role="omp.hub.agents">
				{() => {
					revision();
					return untrack(cardChildren);
				}}
			</card>
		);
	};
}
