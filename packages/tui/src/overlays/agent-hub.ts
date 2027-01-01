/**
 * Agent Hub overlay component.
 *
 * One overlay, two views:
 * - Table view: every registered agent except Main (Main IS the ambient
 *   chat), live from the global AgentHubRegistry — status, unread irc count,
 *   current/last task, last activity. Navigate with keys, wheel, hover, and
 *   click; `r` explicitly revives a parked or killed agent, `x` aborts + releases one.
 *   `R` restarts a selected live local advisor without opening its transcript.
 * - Chat view: per-agent transcript (incremental session-file tail, absorbed
 *   from the old session observer overlay) plus an input line. Submitting
 *   revives a parked agent, then prompts/steers it; the message
 *   lands in the agent's persisted history via the normal prompt path.
 *
 * Replaces the old SessionObserverOverlayComponent (ctrl+s observer).
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import { toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type {
	TspPickerAction,
	TspPickerColumn,
	TspPickerItem,
	TspPickerProps,
	TspPickerScope,
	TspSpan,
	TspTreeNode,
} from "@oh-my-pi/pi-wire";
import { Container, type TUI } from "../tui";
import { matchesKey } from "../keys";
import { routeSelectListMouse, routeSgrMouseInput, type SelectListMouseTarget } from "../mouse";
import { padding, visibleWidth, wrapTextWithAnsi } from "../utils";
import { APP_NAME, formatAge, formatDuration, formatNumber, getProjectDir, logger } from "@oh-my-pi/pi-utils";
import {
	type AgentActivitySource,
	type AgentActivityKind,
	type AgentActivityRow,
	activityRowsFromProgress,
	activitySummaryLabel,
} from "./agent-activity";
import { formatKeyHint, type KeyId } from "../app-keybindings";
import type { MessageRenderer } from "../chat/extension-types";
import type { AgentLifecycleLike, IrcBusLike } from "./agent-hub-types";
import {
	type AgentRecordLike,
	type AgentHubRegistry,
	type AgentStatus,
	MAIN_AGENT_ID,
	canReviveAgent,
	isAgentTranscriptReadOnly,
	isHubRosterRef,
} from "./agent-hub-types";
import { agentColored } from "./agent-identity";
import { USER_INTERRUPT_LABEL } from "../chat/messages";
import { shortModelSlugsRevision } from "../render/model-slug";
import { shortenPath, truncateToWidth } from "../render/render-utils";
import { formatLocalDateTimeWithOffset } from "../chrome/local-date";
import { getContextUsageLevel, getContextUsageTone } from "../chrome/context-thresholds";
import type { ObservableSession, SessionObserverRegistry } from "./session-observer-registry";
import { theme } from "../theme/theme";
import {
	type AgentMetrics,
	type AggregateMetrics,
	aggregateMetrics,
	hubFallbackStatsSession,
	hubRowMetrics,
	projectAgentTree,
	STATUS_ORDER,
} from "./agent-hub-projection";
import {
	clampHubLine,
	contextGauge,
	formatChildIds,
	formatCost,
	formatMetricColumns,
	formatMetricDuration,
	formatMetrics,
	formatRoleBadge,
	metricsText,
	modelBadge,
	modelBadgeSpans,
	modelChip,
	type ShortModelSlugs,
	shortModelSlugsFor,
	roleBadgeSpan,
	type RosterRender,
	sanitizeLine,
	statusGlyph,
	statusDot,
	statusGlyphSpan,
	statusText,
	statusTone,
	taskSummary,
	treeBranch,
	treeContinuation,
	treeMetadataIndent,
} from "./agent-hub-renderer";
import { sanitizeDisplaySingleLine } from "./extensions/display-text";
import { formatAgentUsageBreakdown } from "../tools/agent-usage";
import { AgentTranscriptViewer, type AgentTranscriptSource } from "./agent-transcript-viewer";
import type { AgentRoleDisplay } from "./agent-hub-renderer";
import { fuzzyMatch } from "../fuzzy";
import { compileMenuRegex } from "../menu-search";
import { bottomBorder, divider, dividerSplit, PanelRows, row, topBorder, topBorderSplit } from "../chrome/overlay-box";
import { SplitPane } from "../components/layout/split-pane";
import { Stack } from "../components/layout/stack";
import { MenuHelp, menuHintLines } from "../components/menu-hints";
import { node, span, stableKey, text } from "../native/describe";
import { type DescribeContext, leafKey, type NativeChild, type NativeNode, type NativeUiEvent } from "../native/node";
import { hintsRow, type NativeHint, overlayCard } from "../native/overlay";
import { CLOSE_ACTION, picker, pickerQuery } from "../native/picker";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	type MenuNavAction,
	type MenuSearchState,
	type MenuViewportPosition,
} from "../components/menu-navigation";

/** A running row's clock: its `time` fact is `durationMs` aged from `progressAt` at send. */
interface PickerClock {
	index: number;
	durationMs: number;
	progressAt: number | undefined;
}

/** Two-pane mode needs a useful roster and a readable inspector. */
const SPLIT_MIN_WIDTH = 96;
const DETAIL_MIN_WIDTH = 34;
const ROSTER_MIN_WIDTH = 48;

export type AgentHubSection = "agents" | "activity";
type ActivityFilter = "all" | "errors" | "responses" | "tools";
type ActivityScope = "all" | "agent" | "subtree";

type HubViewMode = "roster" | "tree";
/** The roster's status scopes: what a phone filters agents by. */
type StatusScope = "all" | "running" | "done" | "parked";
const STATUS_SCOPES: readonly { id: StatusScope; label: string; icon: string; status?: AgentRecordLike["status"] }[] = [
	{
		id: "all",
		get label() {
			return t("overlays.agent_hub.filter_all");
		},
		icon: "list",
	},
	{
		id: "running",
		get label() {
			return t("overlays.agent_hub.filter_running");
		},
		icon: "play",
		status: "running",
	},
	{
		id: "done",
		get label() {
			return t("overlays.agent_hub.filter_done");
		},
		icon: "check",
		status: "idle",
	},
	{
		id: "parked",
		get label() {
			return t("overlays.agent_hub.filter_parked");
		},
		icon: "pause",
		status: "parked",
	},
];

const SECTION_TABS = [
	{
		id: "agents",
		get label() {
			return t("overlays.agent_hub.tab_agents_numbered");
		},
	},
	{
		id: "activity",
		get label() {
			return t("overlays.agent_hub.tab_activity_numbered");
		},
	},
] as const satisfies ReadonlyArray<{ id: AgentHubSection; label: string }>;
const VIEW_TABS = [
	{
		id: "roster",
		get label() {
			return t("overlays.agent_hub.view_flat");
		},
	},
	{
		id: "tree",
		get label() {
			return t("overlays.agent_hub.view_by_parent");
		},
	},
] as const satisfies ReadonlyArray<{ id: HubViewMode; label: string }>;
const RESTART_ADVISOR_KEY = "shift+r";
const RESTART_ADVISOR_HINT: NativeHint = {
	keys: [RESTART_ADVISOR_KEY],
	get label() {
		return t("overlays.agent_hub.hint_restart_advisor");
	},
};
const ACTIVITY_HINTS: readonly NativeHint[] = [
	{
		keys: ["up", "down"],
		get label() {
			return t("tui.ask.hint.select");
		},
	},
	{
		keys: ["enter"],
		get label() {
			return t("overlays.native_hint.transcript");
		},
	},
	{
		keys: ["space"],
		get label() {
			return t("overlays.native_hint.follow");
		},
	},
	{
		keys: ["f"],
		get label() {
			return t("overlays.agent_hub.hint_filter");
		},
	},
	{
		keys: ["s"],
		get label() {
			return t("overlays.native_hint.scope");
		},
	},
	{
		keys: ["/"],
		get label() {
			return t("overlays.agent_hub.hint_search");
		},
	},
	{
		keys: ["escape"],
		get label() {
			return t("settings.selector.close");
		},
	},
];
/** Recent-activity entries the native inspector lists for the selected agent. */
const NATIVE_RECENT_ACTIVITY = 20;
/** Child ids the native inspector names before summarizing the rest. */
const NATIVE_CHILD_IDS = 12;

/** Picker tabs: the two top-level projections (keys 1/2). */
const PICKER_TABS = [
	{
		id: "agents",
		get label() {
			return t("settings.option.sidebar.view.agents.label");
		},
	},
	{
		id: "activity",
		get label() {
			return t("overlays.agent_hub.tab_activity");
		},
	},
] as const satisfies ReadonlyArray<{ id: AgentHubSection; label: string }>;
/** Roster fact columns; lower priorities hide first on narrow sheets. */
const AGENT_COLUMNS: readonly TspPickerColumn[] = [
	{
		id: "cost",
		get head() {
			return t("overlays.agent_hub.column_cost");
		},
		format: "price",
		priority: 6,
	},
	{
		id: "time",
		get head() {
			return t("overlays.agent_hub.column_time");
		},
		format: "elapsed",
		priority: 5,
	},
	{
		id: "req",
		get head() {
			return t("overlays.agent_hub.column_requests");
		},
		format: "num",
		priority: 2,
	},
	{
		id: "tools",
		get head() {
			return t("settings.tab.tools.label");
		},
		format: "num",
		priority: 1,
	},
	{
		id: "tok",
		get head() {
			return t("overlays.agent_hub.column_tokens");
		},
		format: "num",
		priority: 3,
	},
	{
		id: "ctx",
		get head() {
			return t("overlays.agent_hub.column_context");
		},
		format: "bar",
		priority: 4,
	},
];
const ACTIVITY_COLUMNS: readonly TspPickerColumn[] = [
	{
		id: "agent",
		get head() {
			return t("settings.group.agent");
		},
		format: "text",
		priority: 2,
	},
	{
		id: "at",
		get head() {
			return t("overlays.agent_hub.column_activity_time");
		},
		format: "dim",
		priority: 1,
	},
];
/** What the roster/activity projections contribute to the picker (the shared head is added once). */
type PickerBody = Omit<Partial<TspPickerProps>, "title">;
const ACTIVITY_FILTERS: readonly ActivityFilter[] = ["all", "errors", "responses", "tools"];
/** Activity filters as the picker's scope column (`f` cycles them). */
const ACTIVITY_FILTER_SCOPES: readonly TspPickerScope[] = [
	{
		id: "all",
		get label() {
			return t("overlays.agent_hub.activity_all");
		},
		icon: "list",
		get group() {
			return t("tui.ask.show");
		},
	},
	{
		id: "errors",
		get label() {
			return t("overlays.agent_hub.activity_errors");
		},
		icon: "x-circle",
		get group() {
			return t("tui.ask.show");
		},
	},
	{
		id: "responses",
		get label() {
			return t("overlays.agent_hub.activity_responses");
		},
		icon: "message",
		get group() {
			return t("tui.ask.show");
		},
	},
	{
		id: "tools",
		get label() {
			return t("settings.tab.tools.label");
		},
		icon: "wrench",
		get group() {
			return t("tui.ask.show");
		},
	},
];
const ACTIVITY_KIND_ICON: Readonly<Record<AgentActivityKind, string>> = {
	response: "message",
	tool: "wrench",
	irc: "send",
	lifecycle: "activity",
};

function agentHints(nextView: string): readonly NativeHint[] {
	return [
		{ keys: ["up", "down"], label: t("tui.ask.hint.select") },
		{ keys: ["enter"], label: t("overlays.agent_hub.hint_open") },
		{ keys: ["t"], label: nextView },
		{ keys: ["/"], label: t("overlays.agent_hub.hint_filter") },
		{ keys: ["r"], label: t("overlays.native_hint.revive") },
		{ keys: ["x"], label: t("overlays.native_hint.kill") },
		{ keys: ["escape"], label: t("settings.selector.close") },
	];
}

/** A tree node whose children are still being attached while the roster projects. */
interface AgentTreeEntry extends TspTreeNode {
	children?: AgentTreeEntry[];
}

/** Refresh cadence for the relative-time column. */
const AGE_TICK_MS = 5_000;
const DATA_CHANGE_RENDER_COALESCE_MS = 100;
/**
 * The picker re-sends every row on any change (TSP has no per-item op), so its
 * data-change window grows with the rows it ships: 100 ms up to 50 rows, 1 s
 * from 500. Running clocks keep ticking terminal-side in between.
 */
const PICKER_COALESCE_MS_PER_ROW = 2;
const PICKER_COALESCE_MAX_MS = 1_000;
/**
 * How long an unchanged agent picker list keeps the elapsed ages it was sent
 * with. Reusing it sends no `items` op (hundreds of rows per repaint otherwise);
 * a picker re-added from the cache rewinds running clocks by at most this.
 */
const PICKER_CLOCK_REUSE_MS = 1_000;
/** Double-tap window for the table's left-left "close hub" gesture. */
const LEFT_TAP_WINDOW_MS = 500;

/** A row's rank, frozen when the hub first saw its generation: the batch it came in, and its status and recency then. */
interface FrozenRank extends Pick<AgentRecordLike, "id" | "status" | "lastActivity"> {
	/** 0 for the agents the hub opened with or the saved-agent scan found; each later batch of new generations is one lower. */
	batch: number;
}

function compareFrozenRanks(a: FrozenRank, b: FrozenRank): number {
	return (
		a.batch - b.batch ||
		STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
		b.lastActivity - a.lastActivity ||
		a.id.localeCompare(b.id)
	);
}

function activityGlyph(row: AgentActivityRow): string {
	if (row.status === "error") return theme.fg("error", theme.status.error);
	if (row.status === "aborted") return theme.fg("warning", theme.status.aborted);
	if (row.status === "pending") return theme.fg("accent", theme.status.running);
	switch (row.kind) {
		case "response":
			return theme.fg("success", "◆");
		case "tool":
			return theme.fg("success", theme.status.success);
		case "irc":
			return theme.fg("accent", "→");
		case "lifecycle":
			return theme.fg("muted", "○");
	}
}

/** Native span of {@link activityGlyph}. */
function activityGlyphSpan(row: AgentActivityRow): TspSpan {
	if (row.status === "error") return span(theme.status.error, "error");
	if (row.status === "aborted") return span(theme.status.aborted, "warning");
	if (row.status === "pending") return span(theme.status.running, "accent");
	switch (row.kind) {
		case "response":
			return span("◆", "success");
		case "tool":
			return span(theme.status.success, "success");
		case "irc":
			return span("→", "accent");
		case "lifecycle":
			return span("○", "muted");
	}
}

const ACTIVITY_CLOCK_FORMAT = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	second: "2-digit",
	hour12: false,
});
const ACTIVITY_CLOCK_CACHE_LIMIT = 512;
const activityClockCache = new Map<number, string>();

function activityClock(timestamp: number): string {
	let text = activityClockCache.get(timestamp);
	if (text === undefined) {
		text = ACTIVITY_CLOCK_FORMAT.format(timestamp);
		if (activityClockCache.size >= ACTIVITY_CLOCK_CACHE_LIMIT) activityClockCache.clear();
		activityClockCache.set(timestamp, text);
	}
	return text;
}
/** Result of one host-backed transcript read for the Agent Hub viewer. */
export interface AgentHubRemoteTranscript {
	text: string;
	newSize: number;
	/** Terminal read failure reported by the host; guests should surface it instead of retrying hot. */
	error?: string;
}

/** Guest-side proxy for hub actions executed on the collab host. */
export interface AgentHubRemote {
	/** Fire-and-forget for collab guests; a promise lets the viewer show a rejected send. */
	chat(id: string, text: string): void | Promise<void>;
	kill(id: string): void;
	revive(id: string): void;
	/** Mirrors readFileIncremental: text from fromByte (complete JSONL lines), newSize = next fromByte base; null = temporarily unavailable. */
	readTranscript(id: string, fromByte: number): Promise<AgentHubRemoteTranscript | null>;
}

export interface AgentHubDeps<TRecord extends AgentRecordLike = AgentRecordLike> {
	/** Progress/status snapshot source (task lifecycle + progress channels). */
	observers: SessionObserverRegistry;
	/** Resolve the current display metadata for a model role. */
	getRoleInfo?: (role: string) => AgentRoleDisplay;
	/** Host-backed transcript parsing and local reads. */
	transcript: AgentTranscriptSource;
	/** Register persisted roster entries while the overlay remains alive. */
	loadPersisted: (shouldContinue: () => boolean) => Promise<void>;
	/** Keys that toggle the hub closed from inside (app.agents.hub + app.session.observe). */
	hubKeys: KeyId[];
	onDone: () => void;
	requestRender: () => void;
	/** Registry supplying the roster. */
	registry: AgentHubRegistry<TRecord>;
	/**
	 * Whether a registry ref belongs to the open session's tree. The host registry
	 * outlives `/new` and session switches, so earlier sessions' agents stay
	 * registered; absent, every ref is listed.
	 */
	inSession?: (ref: AgentRecordLike) => boolean;
	/** Resolve lifecycle actions lazily when a local action needs them. */
	lifecycle: () => AgentLifecycleLike<TRecord>;
	/** Resolve the local owner's restart action for this exact live advisor row. */
	advisorRestart?(ref: TRecord): (() => boolean) | undefined;
	/** Host message bus supplying unread counts. */
	irc: IrcBusLike;
	/** TUI handle for transcript components; tests omit it and get a render-only stub. */
	ui?: TUI;
	/** Tool lookup for transcript renderers (labels, custom render functions). */
	getTool?: (name: string) => AgentTool | undefined;
	/** Whether the active registry entry came from a built-in factory. */
	isBuiltInTool?: (name: string) => boolean;
	/** Extension message renderers for custom messages in the transcript. */
	getMessageRenderer?: (customType: string) => MessageRenderer | undefined;
	/** Cwd used by tool renderers for path shortening; defaults to the project dir. */
	cwd?: string;
	/** Mirrors the main transcript's thinking-block visibility. */
	hideThinkingBlock?: () => boolean;
	proseOnlyThinking?: () => boolean;
	expandThinkingBlocks?: () => boolean;
	/** Keys toggling tool output expansion (app.tools.expand). */
	expandKeys?: KeyId[];
	/** Focus the main view on this agent's live session (ctx.focusAgentSession). When absent (collab guest, tests), Enter opens the in-hub chat view instead. */
	focusAgent?: (id: string) => Promise<void>;
	onSlashCommand?: (id: string, text: string) => Promise<void>;
	/** Current main session file; used to seed parked historical subagents after restart. */
	sessionFile?: string | null;
	/** Initial top-level projection; slash commands deep-link into this surface. */
	initialSection?: AgentHubSection;
	/** Unified local or remote activity source. */
	activity: AgentActivitySource;
	/** Whether observer progress should update live activity rows. */
	manageActivityLive?: boolean;

	/** Collab guest: route actions/transcripts to the host instead of local sessions. */
	remote?: AgentHubRemote;
}

interface AgentHubNavigationSnapshot<TRecord extends AgentRecordLike = AgentRecordLike> {
	section: AgentHubSection;
	selectedAgentId?: string;
	selectedActivityId?: string;
	viewMode: HubViewMode;
	/** In-memory generations, not ids: a replacement record must receive a new rank. */
	frozenRanks: [TRecord, FrozenRank][];
	seenIds: string[];
	agentFilter: MenuSearchState;
	statusScope: StatusScope;
	spawnBatches: number;
	activitySearch: MenuSearchState;
	activityFilter: ActivityFilter;
	activityScope: ActivityScope;
	activityFollow: boolean;
	narrowDetailsOpen: boolean;
	detailScrollOffset: number;
	rosterViewport?: MenuViewportPosition;
	activityViewport?: MenuViewportPosition;
	detailAgentId?: string;
	transcript?: { agentId: string; state: unknown };
}

export class AgentHubOverlayComponent<TRecord extends AgentRecordLike = AgentRecordLike>
	extends Container
	implements SelectListMouseTarget
{
	#registry: AgentHubRegistry<TRecord>;
	#inSession: ((ref: AgentRecordLike) => boolean) | undefined;
	#observers: SessionObserverRegistry;
	#getRoleInfo: ((role: string) => AgentRoleDisplay) | undefined;
	#transcript: AgentTranscriptSource;
	#irc: IrcBusLike;
	#lifecycle: () => AgentLifecycleLike<TRecord>;
	readonly #advisorRestart: AgentHubDeps<TRecord>["advisorRestart"];
	#onDone: () => void;
	#requestRender: () => void;
	#hubKeys: KeyId[];
	#unsubscribers: Array<() => void> = [];
	#ageTimer: NodeJS.Timeout | undefined;
	#dataChangeTimer?: NodeJS.Timeout;
	#closeTapTimer?: NodeJS.Timeout;
	#remote: AgentHubRemote | undefined;
	#disposed = false;
	#pendingOperations = 0;
	/** Resolves after persisted historical subagents have been registered and rows refreshed. */
	readonly persistedSubagentsReady: Promise<void>;
	/** Prevent the async persisted-session scan from flashing a false empty state. */
	#loadingPersistedSubagents = false;
	#section: AgentHubSection;
	#activity: AgentActivitySource;
	#manageActivityLive: boolean;
	#activityRows: AgentActivityRow[] = [];
	#selectedActivityRow = 0;
	#activityFilter: ActivityFilter = "all";
	#activityScope: ActivityScope = "all";
	/** Activity search (`/`); shown while editing or non-empty. */
	readonly #activitySearch = new MenuSearchField();
	readonly #activityViewport = new MenuViewport();
	#activityRowCounts: number[] = [];
	#activityFollow = true;
	#activitySyncGeneration = 0;
	#activitySyncStamp = new Map<string, string>();

	// Table state
	#rows: TRecord[] = [];
	#rosterRowCounts: number[] = [];
	#rosterTotalRows = 0;
	readonly #rosterViewport = new MenuViewport();
	readonly #keys = new MenuKeyReader();
	readonly #help = new MenuHelp(undefined, () => t("overlays.agent_hub.help_restart_advisor"));
	readonly #rosterMotion = {
		move: (delta: number) => this.#moveRosterSelection(this.#selectedRow + delta),
		moveToBoundary: (edge: "first" | "last") =>
			this.#moveRosterSelection(edge === "first" ? 0 : this.#rows.length - 1),
	};
	readonly #activityMotion = {
		move: (delta: number) => this.#moveActivitySelection(this.#selectedActivityRow + delta),
		moveToBoundary: (edge: "first" | "last") =>
			this.#moveActivitySelection(edge === "first" ? 0 : this.#activityRows.length - 1),
	};
	#statusCounts: Record<AgentStatus, number> = { running: 0, idle: 0, parked: 0, aborted: 0 };
	#selectedRow = 0;
	/**
	 * Each row keeps the rank it got when the hub first saw its generation, so
	 * heartbeats and status changes do not move rows. An agent the saved-agent
	 * scan finds takes its place in the status/recency order; every other new
	 * generation goes on top.
	 */
	#frozenRank = new Map<TRecord, FrozenRank>();
	/** Every id ranked so far: a new object under a known id is a new generation, not a saved agent. */
	#seenIds = new Set<string>();
	#opened = false;
	#spawnBatches = 0;
	#hoveredRow: number | null = null;
	/** Per-render screen-line to agent-row map, shared by click and hover routing. */
	#hitRows: Array<number | undefined> = [];
	#notice: { message: string; tone?: "success" } | undefined;
	/** Double-tap window state for the table's left-left "close hub" gesture. */
	#lastLeftTap = 0;
	/** Operational ordering by default; tree mode groups descendants under their spawner. */
	#viewMode: HubViewMode = "roster";
	#treeDepthById = new Map<string, number>();
	#treeParentById = new Map<string, string>();
	#treeLastSiblingById = new Map<string, boolean>();
	#treeMaxDepth = 0;
	/** Fuzzy agent filter (`/`), applied to id and display name. */
	readonly #agentFilter = new MenuSearchField("", false, "retain");
	#statusScope: StatusScope = "all";
	/** Current observer index and summary data, rebuilt on source changes rather than every paint. */
	#observedById = new Map<string, ObservableSession>();
	/** Short model labels of the current rows (`display.shortModelSlugs`), and the revision they were read at. */
	#shortSlugs: ShortModelSlugs;
	#shortSlugsRevision = -1;
	#aggregate: AggregateMetrics = {
		tokens: 0,
		requests: 0,
		tools: 0,
		cost: 0,
		durationMs: 0,
		durationKind: "active",
		reportedAgents: 0,
		activeDurationAgents: 0,
	};
	#childrenByParent = new Map<string, TRecord[]>();
	/** Transcript-derived fallback stats are sampled only on the bounded age cadence. */
	#sessionMetrics = new WeakMap<object, { metrics: AgentMetrics | undefined }>();
	/** Avoid a cadence-time row scan for the common persisted-only roster. */
	#hasFallbackLiveSessions = false;
	/** Inspector focus also selects the visible pane when the terminal is narrow. */
	#narrowDetailsOpen = false;
	/** Pane-local roster hits from the last body render, translated to frame lines after layout. */
	#paneHitRows: Array<number | undefined> = [];
	#contentRowsLast = 1;
	#renderRosterPane = (width: number, height: number | undefined): readonly string[] => {
		const rows = Math.max(1, Math.floor(height ?? this.#contentRowsLast));
		const roster = this.#renderRosterPanel(width, rows, this.#observedById);
		this.#paneHitRows = roster.hitRows;
		return roster.lines;
	};
	#renderDetailPane = (width: number, height: number | undefined): readonly string[] => {
		const rows = Math.max(1, Math.floor(height ?? this.#contentRowsLast));
		this.#detailRowsLast = rows;
		return this.#renderDetailPanel(this.#rows[this.#selectedRow], width, rows, this.#observedById);
	};
	readonly #split = new SplitPane({
		left: this.#renderRosterPane,
		right: this.#renderDetailPane,
		leftSize: { ratio: 0.58, min: ROSTER_MIN_WIDTH },
		rightMinWidth: DETAIL_MIN_WIDTH,
		splitAt: SPLIT_MIN_WIDTH,
		narrowPane: "left",
		prefix: () => `${theme.fg("border", theme.boxRound.vertical)} `,
		divider: () => ` ${theme.fg("border", theme.boxRound.vertical)} `,
		suffix: () => ` ${theme.fg("border", theme.boxRound.vertical)}`,
	});
	readonly #frameTop = new PanelRows();
	readonly #frameDivider = new PanelRows();
	readonly #frameFooter = new PanelRows();
	readonly #frameBottom = new PanelRows();
	readonly #frame = new Stack({
		children: [
			{ content: this.#frameTop, height: 1 },
			{ content: this.#split, grow: 1 },
			{ content: this.#frameDivider, height: 1 },
			{ content: this.#frameFooter },
			{ content: this.#frameBottom, height: 1 },
		],
	});
	/** Scroll offset for the selected-agent inspector when its content overflows. */
	#detailScrollOffset = 0;
	#detailAgentId: string | undefined;
	#detailRowsLast = 1;
	#detailMaxScroll = 0;

	// Transcript-viewer launch deps (passed through to AgentTranscriptViewer).
	#ui: TUI;
	#getTool: ((name: string) => AgentTool | undefined) | undefined;
	#isBuiltInTool: ((name: string) => boolean) | undefined;
	#getMessageRenderer: ((customType: string) => MessageRenderer | undefined) | undefined;
	#cwd: string;
	#hideThinkingBlock: (() => boolean) | undefined;
	#proseOnlyThinking: (() => boolean) | undefined;
	#expandThinkingBlocks: (() => boolean) | undefined;
	#expandKeys: KeyId[];
	#focusAgent: ((id: string) => Promise<void>) | undefined;
	readonly #onSlashCommand: AgentHubDeps<TRecord>["onSlashCommand"];

	// A nested transcript page shares this registered overlay and its history owner.
	#transcriptViewer: AgentTranscriptViewer | undefined;
	#restoringNavigation = false;
	onNavigationVisit?: (page: string, previousSnapshot: unknown) => void;

	/** Last native description; every visible state change goes through requestRender, which drops it. */
	#native: NativeNode | undefined;
	/** Which terminal kinds {@link #native} was described for (support may change between frames). */
	#nativeVariant = "";
	/** Preview recent-activity rows by node key, for their pointer actions. */
	#recentByKey = new Map<string, AgentActivityRow>();
	/** Last agent picker list: clock-free rows (`key`), the sent rows, and when their clocks were read. */
	#agentItems: { key: TspPickerItem[]; items: TspPickerItem[]; at: number } | undefined;
	/** Session roster size before the filter, for the picker's `total`. */
	#sessionRefCount = 0;

	constructor(deps: AgentHubDeps<TRecord>) {
		super();
		this.#section = deps.initialSection ?? "agents";
		this.#activity = deps.activity;
		this.#manageActivityLive = deps.manageActivityLive ?? true;
		this.#registry = deps.registry;
		this.#inSession = deps.inSession;
		this.#observers = deps.observers;
		this.#getRoleInfo = deps.getRoleInfo;
		this.#transcript = deps.transcript;
		this.#irc = deps.irc;
		this.#lifecycle = deps.lifecycle;
		this.#advisorRestart = deps.remote ? undefined : deps.advisorRestart;
		this.#onDone = deps.onDone;
		this.#requestRender = () => {
			this.#native = undefined;
			deps.requestRender();
		};
		this.#hubKeys = deps.hubKeys;
		this.#remote = deps.remote;
		this.#loadingPersistedSubagents = !this.#remote && Boolean(deps.sessionFile?.endsWith(".jsonl"));
		this.#ui =
			deps.ui ??
			({
				requestRender: () => deps.requestRender(),
				requestComponentRender: () => deps.requestRender(),
			} as unknown as TUI);
		this.#getTool = deps.getTool;
		this.#isBuiltInTool = deps.isBuiltInTool;
		this.#getMessageRenderer = deps.getMessageRenderer;
		this.#cwd = deps.cwd ?? getProjectDir();
		this.#hideThinkingBlock = deps.hideThinkingBlock;
		this.#proseOnlyThinking = deps.proseOnlyThinking;
		this.#expandThinkingBlocks = deps.expandThinkingBlocks;
		this.#expandKeys = deps.expandKeys ?? ["alt+e"];
		this.#focusAgent = deps.focusAgent;
		this.#onSlashCommand = deps.onSlashCommand;

		this.#unsubscribers.push(this.#registry.onChange(() => this.#scheduleDataChange()));
		this.#unsubscribers.push(this.#observers.onChange(() => this.#scheduleDataChange()));
		this.#ageTimer = setInterval(() => {
			if (this.#hasFallbackLiveSessions) {
				this.#refreshAggregate(true);
			}
			this.#requestRender();
		}, AGE_TICK_MS);
		this.#ageTimer.unref?.();

		this.persistedSubagentsReady = this.#remote
			? Promise.resolve()
			: deps
					.loadPersisted(() => !this.#disposed)
					.catch((error: unknown) => {
						logger.warn("Failed to register persisted subagents", { error });
					})
					.finally(() => {
						if (this.#disposed) return;
						// Rank what the scan found before its end turns later arrivals into spawns.
						this.#refreshRows();
						this.#loadingPersistedSubagents = false;
						this.#requestRender();
					});
		this.#refreshRows();
	}

	/**
	 * Whether the current table view has no agents to show (every registered agent
	 * except Main). Persisted historical rows may arrive later; callers that need
	 * those included must wait for {@link persistedSubagentsReady} first.
	 */
	get isEmpty(): boolean {
		return this.#rows.length === 0;
	}

	/** Tear down every subscription and timer. Called by the overlay owner on close. */
	override dispose(): void {
		if (this.#disposed) return;
		this.#disarmCloseTap();
		this.#disposed = true;
		for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
		if (this.#ageTimer) {
			clearInterval(this.#ageTimer);
			this.#ageTimer = undefined;
		}
		if (this.#dataChangeTimer) {
			clearTimeout(this.#dataChangeTimer);
			this.#dataChangeTimer = undefined;
		}
		this.#closeTranscriptViewer(undefined, false);
	}

	override render(width: number): readonly string[] {
		if (this.#transcriptViewer) return this.#transcriptViewer.render(width);
		const termHeight = this.#ui.terminal?.rows || process.stdout.rows || 40;
		const frame = (
			this.#section === "activity"
				? this.#renderActivityTable(width, termHeight)
				: this.#renderTable(width, termHeight)
		).map(line => clampHubLine(line, width));
		if (frame.length <= termHeight) return this.#help.render(frame, width);

		// A tiny terminal can leave less room than the fixed chrome needs. Keep
		// the title and footer visible instead of spilling into scrollback.
		const footerLines = Math.min(1 + (this.#frameFooter.render(width).length || 1), frame.length);
		const bodyEnd = Math.max(0, termHeight - footerLines);
		return this.#help.render([...frame.slice(0, bodyEnd), ...frame.slice(-footerLines)], width);
	}

	handleInput(keyData: string): void {
		if (this.#transcriptViewer) {
			this.#transcriptViewer.handleInput(keyData);
			return;
		}
		const armedCloseTap = this.#lastLeftTap;
		this.#disarmCloseTap();
		if (
			routeSgrMouseInput(keyData, event => {
				if (this.#section === "agents" && (this.#split.mode === "split" || this.#narrowDetailsOpen)) {
					const frameHit = this.#frame.locate(event.row, event.col);
					const pane = frameHit?.index === 1 ? this.#split.locate(frameHit.line, frameHit.col) : undefined;
					if (pane?.pane === "right" && event.wheel !== null) {
						this.#scrollDetails(event.wheel);
						return true;
					}
					if (event.wheel === null && frameHit?.index === 1 && pane?.pane !== "left") return false;
				}
				return routeSelectListMouse(this, event, event.row);
			})
		) {
			return;
		}

		const search = this.#section === "activity" ? this.#activitySearch : this.#agentFilter;
		const before = search.query;
		const field = search.handleInput(keyData);
		if (field !== "pass") {
			this.#keys.reset();
			if (search.query !== before) {
				if (this.#section === "activity") {
					this.#activityFollow = false;
					this.#refreshActivityRows();
					this.#selectedActivityRow = 0;
					this.#activityViewport.reveal();
				} else {
					this.#refreshRows();
					this.#selectRow(0);
					this.#rosterViewport.reveal();
				}
			}
			this.#requestRender();
			return;
		}
		if (this.#help.handleInput(keyData)) {
			this.#keys.reset();
			this.#requestRender();
			return;
		}
		for (const key of this.#hubKeys) {
			if (matchesKey(keyData, key)) {
				this.#onDone();
				return;
			}
		}
		const action = this.#keys.read(keyData);
		if (action === "pending") return;
		if (action) {
			if (search.focused && (action.kind === "confirm" || action.kind === "context")) {
				search.focused = false;
				this.#requestRender();
				return;
			}
			this.#handleMenuAction(action, armedCloseTap);
			return;
		}
		if (keyData === "1" || keyData === "2") {
			this.#switchSection(keyData === "1" ? "agents" : "activity");
			return;
		}
		if (this.#section === "activity") {
			if (keyData === "f")
				this.#setActivityFilter(
					ACTIVITY_FILTERS[(ACTIVITY_FILTERS.indexOf(this.#activityFilter) + 1) % ACTIVITY_FILTERS.length]!,
				);
			else if (keyData === "s") this.#cycleActivityScope();
		} else if (keyData === "t") this.#toggleViewMode();
		else if (keyData === "r") this.#reviveSelected();
		else if (matchesKey(keyData, RESTART_ADVISOR_KEY)) this.#restartSelectedAdvisor();
		else if (keyData === "x") this.#killSelected();
	}

	#handleMenuAction(action: MenuNavAction, armedCloseTap: number): void {
		const activity = this.#section === "activity";
		if (!activity && this.#narrowDetailsOpen && this.#applyDetailMotion(action)) return;
		const motion = applyMenuMotion(
			action,
			activity ? this.#activityMotion : this.#rosterMotion,
			activity ? this.#activityViewport : this.#rosterViewport,
		);
		if (motion.handled) {
			if (activity) this.#activityFollow = false;
			this.#hoveredRow = null;
			this.#requestRender();
			return;
		}
		switch (action.kind) {
			case "search":
				(activity ? this.#activitySearch : this.#agentFilter).focused = true;
				this.#keys.reset();
				break;
			case "context":
				this.#switchSection(activity ? "agents" : "activity");
				return;
			case "horizontal":
				if (activity) return;
				if (action.delta > 0) {
					if (this.#rows.length > 0) this.#narrowDetailsOpen = true;
				} else if (this.#narrowDetailsOpen) this.#narrowDetailsOpen = false;
				else if (armedCloseTap > 0 && Date.now() - armedCloseTap < LEFT_TAP_WINDOW_MS) {
					this.#onDone();
					return;
				} else {
					this.armCloseTap();
					return;
				}
				break;
			case "cancel":
				if (!activity && this.#narrowDetailsOpen) this.#narrowDetailsOpen = false;
				else {
					this.#onDone();
					return;
				}
				break;
			case "confirm":
				if (activity) {
					const row = this.#activityRows[this.#selectedActivityRow];
					if (row) this.openChat(row.agentId, row.entryId);
				} else {
					const row = this.#rows[this.#selectedRow];
					if (row) this.#activateAgent(row);
				}
				return;
			case "toggle":
				if (activity) this.#toggleActivityFollow();
				return;
		}
		this.#requestRender();
	}

	#applyDetailMotion(action: MenuNavAction): boolean {
		switch (action.kind) {
			case "move":
			case "scroll":
				this.#scrollDetails(action.delta);
				return true;
			case "halfPage":
				this.#scrollDetails(action.delta * Math.max(1, Math.floor(this.#detailRowsLast / 2)));
				return true;
			case "page":
				this.#scrollDetails(action.delta * this.#detailRowsLast);
				return true;
			case "boundary":
				this.#detailScrollOffset = action.edge === "first" ? 0 : this.#detailMaxScroll;
				this.#requestRender();
				return true;
			default:
				return false;
		}
	}

	/**
	 * Seed the table's left-left close detector with the current time so a single
	 * subsequent `←` (within {@link LEFT_TAP_WINDOW_MS}) dismisses the hub.
	 *
	 * The editor's own double-tap detector consumes the `←←` that opens the hub,
	 * leaving this detector at its fresh `0` — without this handoff the user would
	 * have to press `←←` a second time to escape. Called by the opener when the hub
	 * was raised by that gesture.
	 */
	armCloseTap(): void {
		this.#lastLeftTap = Date.now();
		if (this.#closeTapTimer) clearTimeout(this.#closeTapTimer);
		this.#closeTapTimer = setTimeout(() => {
			this.#disarmCloseTap();
			this.#requestRender();
		}, LEFT_TAP_WINDOW_MS);
		this.#closeTapTimer.unref?.();
		this.#requestRender();
	}

	#disarmCloseTap(): void {
		this.#lastLeftTap = 0;
		if (this.#closeTapTimer) clearTimeout(this.#closeTapTimer);
		this.#closeTapTimer = undefined;
	}

	/** Show `section`, as a slash-command deep link into an already-open hub does. */
	showSection(section: AgentHubSection): void {
		this.#closeTranscriptViewer();
		this.#switchSection(section);
	}

	/** Report a deep-link error on the hub that received the request. */
	showNotice(message: string): void {
		if (this.#disposed) return;
		this.#closeTranscriptViewer();
		this.#notice = { message };
		this.#requestRender();
	}

	/** Open an agent transcript as a nested page in this same registered overlay. */
	openChat(id: string, entryId?: string): boolean {
		const ref = this.#registry.get(id);
		if (this.#disposed || !ref || this.#inSession?.(ref) === false) return false;
		const previous = this.navigationSnapshot();
		this.#closeTranscriptViewer(undefined, false);
		this.#notice = undefined;
		const onSlashCommand = this.#onSlashCommand;
		const viewer = new AgentTranscriptViewer({
			agentId: id,
			transcript: this.#transcript,
			initialEntryId: entryId,
			registry: this.#registry,
			remote: this.#remote,
			observers: this.#observers,
			lifecycle: this.#remote ? undefined : this.#lifecycle,
			onSlashCommand: onSlashCommand ? text => onSlashCommand(id, text) : undefined,
			ui: this.#ui,
			getTool: this.#getTool,
			isBuiltInTool: this.#isBuiltInTool,
			getMessageRenderer: this.#getMessageRenderer,
			cwd: this.#cwd,
			hideThinkingBlock: this.#hideThinkingBlock,
			proseOnlyThinking: this.#proseOnlyThinking,
			expandThinkingBlocks: this.#expandThinkingBlocks,
			expandKeys: this.#expandKeys,
			hubKeys: this.#hubKeys,
			requestRender: this.#requestRender,
			onClose: () => this.#closeTranscriptViewer(viewer),
			onHubClose: () => {
				if (this.#disposed) return;
				this.#closeTranscriptViewer(viewer, false);
				if (!this.#disposed) this.#onDone();
			},
		});
		this.#transcriptViewer = viewer;
		if (!this.#restoringNavigation) this.onNavigationVisit?.(`transcript:${id}`, previous);
		this.#requestRender();
		return true;
	}

	/** Dispose a transcript page and return to the retained hub view. */
	#closeTranscriptViewer(expectedViewer?: AgentTranscriptViewer, visit = true): void {
		if (expectedViewer && this.#transcriptViewer !== expectedViewer) return;
		const viewer = this.#transcriptViewer;
		if (!viewer) return;
		const previous = visit && !this.#restoringNavigation && !this.#disposed ? this.navigationSnapshot() : undefined;
		viewer.dispose();
		this.#transcriptViewer = undefined;
		if (previous !== undefined) this.onNavigationVisit?.("", previous);
		if (!this.#disposed) this.#requestRender();
	}

	// ========================================================================
	// Native description
	// ========================================================================

	/** A `picker` is its own sheet: the backend mounts it in `layer` without an `overlay` wrapper. */
	nativeSheet(cx: DescribeContext): boolean {
		return !this.#transcriptViewer && cx.supports("picker");
	}

	override describe(cx: DescribeContext): NativeNode {
		if (this.#transcriptViewer) return this.#transcriptViewer.describe(cx);
		if (this.#help.open) return this.#help.describe();
		const usePicker = cx.supports("picker");
		const nativeTree = cx.supports("tree");
		const meter = cx.supports("meter");
		// Short model labels can change with no hub event (setting, catalogue), so they key the cached tree too.
		const variant = `${usePicker ? `picker:${meter}` : nativeTree ? "tree" : "list"}:${shortModelSlugsRevision()}`;
		if (this.#native && this.#nativeVariant === variant) return this.#native;
		this.#nativeVariant = variant;
		if (usePicker) {
			this.#native = this.#describePicker(meter);
			return this.#native;
		}
		const tabs = node("tabs", { items: SECTION_TABS, active: this.#section }, undefined, "section");
		const body = this.#section === "activity" ? this.#describeActivity() : this.#describeAgents(nativeTree);
		this.#native = overlayCard("omp.overlay.agentHub", t("overlays.agent_hub.title_hub"), [tabs, ...body]);
		return this.#native;
	}

	/**
	 * Pointer actions on the described hub. `select` mirrors keyboard selection
	 * (roster row, activity row, section tab, projection tab); `activate` does
	 * what Enter does on that row. Picker actions run the key handlers' paths.
	 */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#transcriptViewer) {
			this.#transcriptViewer.handleNativeEvent(event);
			return;
		}
		this.#disarmCloseTap();
		if (event.key === "") {
			this.#handlePickerEvent(event);
			return;
		}
		if (event.type === "action") {
			const activity = this.#recentByKey.get(leafKey(event.key));
			if (event.act === "transcript" && activity) this.openChat(activity.agentId, activity.entryId);
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		const target = leafKey(event.key);
		const item = event.item;
		switch (target) {
			case "section":
				if (item === "agents" || item === "activity") this.#switchSection(item);
				return;
			case "view":
				if ((item === "roster" || item === "tree") && item !== this.#viewMode) {
					this.#hoveredRow = null;
					this.#viewMode = item;
					this.#refreshRows();
					this.#requestRender();
				}
				return;
			case "agents": {
				const index = this.#rows.findIndex(ref => ref.id === item);
				const ref = this.#rows[index];
				if (!ref) return;
				this.#hoveredRow = null;
				this.#selectRow(index);
				this.#requestRender();
				if (event.type === "activate") this.#activateAgent(ref);
				return;
			}
			case "activity": {
				const index = this.#activityRows.findIndex(row => row.id === item);
				const activity = this.#activityRows[index];
				if (!activity) return;
				if (event.type === "activate") {
					this.openChat(activity.agentId, activity.entryId);
					return;
				}
				this.#activityFollow = false;
				this.#selectedActivityRow = index;
				this.#activityViewport.reveal();
				this.#requestRender();
				return;
			}
			case "recent": {
				const agentId = this.#rows[this.#selectedRow]?.id;
				if (event.type !== "activate" || !agentId) return;
				const activity = this.#activity.recent(agentId, NATIVE_RECENT_ACTIVITY).find(row => row.id === item);
				if (activity) this.openChat(activity.agentId, activity.entryId);
				return;
			}
		}
	}

	/** Picker events (the sheet is this component's root): same paths as the keys. */
	#handlePickerEvent(event: NativeUiEvent): void {
		const activity = this.#section === "activity";
		if (event.type === "select" || event.type === "activate") {
			if (activity) {
				const index = this.#activityRows.findIndex(row => row.id === event.item);
				const row = this.#activityRows[index];
				if (!row) return;
				if (event.type === "activate") {
					this.openChat(row.agentId, row.entryId);
					return;
				}
				this.#activityFollow = false;
				this.#selectedActivityRow = index;
				this.#activityViewport.reveal();
				this.#requestRender();
				return;
			}
			const index = this.#rows.findIndex(ref => ref.id === event.item);
			const ref = this.#rows[index];
			if (!ref) return;
			this.#hoveredRow = null;
			this.#selectRow(index);
			this.#requestRender();
			if (event.type === "activate") this.#activateAgent(ref);
			return;
		}
		if (event.type !== "action") return;
		switch (event.act) {
			case "tab":
				if (event.value === "agents" || event.value === "activity") this.#switchSection(event.value);
				return;
			case "scope":
				if (activity && ACTIVITY_FILTERS.includes(event.value as ActivityFilter)) {
					this.#setActivityFilter(event.value as ActivityFilter);
				} else if (!activity && STATUS_SCOPES.some(scope => scope.id === event.value)) {
					this.#statusScope = event.value as StatusScope;
					this.#refreshRows();
					this.#requestRender();
				}
				return;
			case "close": {
				const search = activity ? this.#activitySearch : this.#agentFilter;
				this.handleInput(search.focused ? "\x03" : "\x1b");
				return;
			}
			case "filter":
				if (activity) this.#activitySearch.focused = true;
				else this.#agentFilter.focused = true;
				this.#requestRender();
				return;
		}
		if (activity) {
			switch (event.act) {
				case "open": {
					const row = this.#activityRows[this.#selectedActivityRow];
					if (row) this.openChat(row.agentId, row.entryId);
					return;
				}
				case "follow":
					this.#toggleActivityFollow();
					return;
				case "agents":
					this.#cycleActivityScope();
					return;
			}
			return;
		}
		switch (event.act) {
			case "open": {
				const ref = this.#rows[this.#selectedRow];
				if (ref) this.#activateAgent(ref);
				return;
			}
			case "revive":
				this.#reviveSelected();
				return;
			case "restart-advisor":
				this.#restartSelectedAdvisor();
				return;
			case "kill":
				this.#killSelected();
				return;
			case "view":
				this.#toggleViewMode();
				return;
		}
	}

	/** The hub as a data-first `picker` (§9.1): roster or activity log, selected agent as preview. */
	#describePicker(meter: boolean): NativeNode {
		const activity = this.#section === "activity";
		const props: TspPickerProps = {
			title: t("settings.option.sidebar.view.agents.label"),
			subtitle: this.#pickerSubtitle(),
			icon: "users",
			size: "lg",
			tabs: PICKER_TABS,
			tab: this.#section,
			...(activity ? this.#activityPickerProps() : this.#agentPickerProps()),
		};
		const preview = activity ? [] : this.#describePreview(this.#rows[this.#selectedRow], meter);
		return picker(props, preview);
	}

	/** Roster totals: `$0.389 · 18.7s · 6 req · 114K tok`. */
	#pickerSubtitle(): string {
		const search = this.#section === "activity" ? this.#activitySearch : this.#agentFilter;
		const error = compileMenuRegex(search.value)?.error;
		if (error) return t("overlays.agent_hub.invalid_regex", { error: `${error}` });
		const metrics = this.#aggregate;
		if (metrics.reportedAgents === 0) return t("overlays.agent_hub.usage_not_reported");
		const parts = [formatCost(metrics.cost)];
		if (metrics.durationMs > 0) parts.push(formatDuration(metrics.durationMs));
		parts.push(
			t("overlays.agent_hub.usage_requests", { requests: `${formatNumber(metrics.requests)}` }),
			t("overlays.agent_hub.usage_tokens", { tokens: `${formatNumber(metrics.tokens)}` }),
		);
		return parts.join(theme.sep.dot);
	}

	#agentPickerProps(): PickerBody {
		const selected = this.#rows[this.#selectedRow];
		const readOnly =
			selected && isAgentTranscriptReadOnly(selected) ? t("overlays.agent_hub.transcript_read_only") : undefined;
		const actions: TspPickerAction[] = [
			{
				id: "open",
				label: t("overlays.agent_hub.open_transcript"),
				keys: ["enter"],
				primary: true,
				disabled: selected ? undefined : true,
			},
			{
				id: "revive",
				label: t("overlays.agent_hub.revive"),
				keys: ["r"],
				disabled:
					readOnly ?? (selected && canReviveAgent(selected) ? undefined : t("overlays.agent_hub.revive_disabled")),
			},
			{
				id: "kill",
				label: t("overlays.agent_hub.kill"),
				keys: ["x"],
				danger: true,
				disabled: readOnly ?? (selected ? undefined : true),
			},
		];
		if (selected?.kind === "advisor" && this.#advisorRestart) {
			actions.push({
				id: "restart-advisor",
				label: t("overlays.agent_hub.restart_advisor"),
				keys: [RESTART_ADVISOR_KEY],
				disabled: this.#selectedAdvisorRestart() ? undefined : t("overlays.agent_hub.restart_advisor_disabled"),
			});
		}
		actions.push(
			{ id: "view", label: t("overlays.agent_hub.view_by_parent"), keys: ["t"], on: this.#viewMode === "tree" },
			{ id: "filter", label: t("overlays.agent_hub.filter"), keys: ["/"] },
			{
				...CLOSE_ACTION,
				label: this.#agentFilter.focused
					? t("tui.picker.back_to_list")
					: this.#narrowDetailsOpen
						? t("overlays.agent_hub.back_to_roster")
						: t("tui.picker.close"),
			},
		);
		return {
			noun: "agents",
			layout: this.#viewMode === "tree" ? "tree" : "rows",
			preview: "side",
			...pickerQuery(this.#agentFilter.focused || this.#agentFilter.value ? this.#agentFilter.input : null),
			placeholder: t("overlays.agent_hub.filter_agents_placeholder"),
			scopes: this.#statusScopes(),
			scope: this.#statusScope,
			columns: AGENT_COLUMNS,
			items: this.#agentPickerItems(),
			selected: selected?.id ?? null,
			total: this.#sessionRefCount,
			state: this.#rows.length === 0 && this.#loadingPersistedSubagents ? "loading" : "ready",
			empty: t("overlays.agent_hub.empty_agents_long"),
			actions,
			focus: "list",
		};
	}

	/** The status scopes with their counts over the whole session. */
	#statusScopes(): TspPickerScope[] {
		const refs = this.#sessionRefs();
		return STATUS_SCOPES.map(scope => ({
			id: scope.id,
			label: scope.label,
			icon: scope.icon,
			count: scope.status ? refs.filter(ref => ref.status === scope.status).length : refs.length,
		}));
	}

	/**
	 * Agent picker items. The picker ships `items` whole, so a repaint that
	 * changes no row (navigation, hover, the age tick) reuses the last list —
	 * including its sent running clocks, which Tern keeps ticking — instead of
	 * re-sending every row with a fresh age.
	 */
	#agentPickerItems(): TspPickerItem[] {
		const clocks: PickerClock[] = [];
		const key = this.#rows.map((ref, index) => this.#pickerAgentItem(ref, index, clocks));
		const now = Date.now();
		const cached = this.#agentItems;
		if (cached && now - cached.at < PICKER_CLOCK_REUSE_MS && Bun.deepEquals(cached.key, key)) return cached.items;
		const items = key.slice();
		for (const clock of clocks) {
			const item = items[clock.index]!;
			const age = clock.durationMs + (clock.progressAt === undefined ? 0 : Math.max(0, now - clock.progressAt));
			items[clock.index] = { ...item, facts: { ...item.facts, time: age } };
		}
		this.#agentItems = { key, items, at: now };
		return items;
	}

	/** One picker row; a running clock's `time` is its origin here, aged by {@link #agentPickerItems}. */
	#pickerAgentItem(ref: TRecord, index: number, clocks: PickerClock[]): TspPickerItem {
		const observed = this.#observableFor(ref.id);
		const metrics = this.#metricsFor(ref, observed);
		const task = observed?.description ?? observed?.progress?.task ?? ref.activity;
		const badges: { text: string; tone?: "warning" | "muted"; title?: string }[] = [];
		const modelRole = observed?.progress?.modelRole ?? ref.history?.modelRole;
		if (modelRole && this.#getRoleInfo) {
			const info = this.#getRoleInfo(modelRole);
			badges.push({
				text: sanitizeDisplaySingleLine(info.tag ?? info.name ?? modelRole),
				title: t("overlays.agent_hub.model_role"),
			});
		}
		if (ref.kind === "advisor")
			badges.push({ text: t("overlays.agent_hub.read_only_badge_native"), tone: "warning" });
		const unread = this.#irc.unreadCount(ref.id);
		if (unread > 0)
			badges.push({ text: t("overlays.agent_hub.unread_count", { unread: `${unread}` }), tone: "warning" });
		if (this.#viewMode === "roster" && ref.parentId && ref.parentId !== MAIN_AGENT_ID) {
			badges.push({
				text: `↳ ${sanitizeDisplaySingleLine(ref.parentId)}`,
				tone: "muted",
				title: t("overlays.agent_hub.spawned_by_2"),
			});
		}
		const model = modelChip(ref, observed, this.#currentShortSlugs());
		const item: TspPickerItem = {
			id: ref.id,
			label: sanitizeDisplaySingleLine(ref.id),
			mono: true,
			dot: statusDot(ref.status),
			detail: task ? taskSummary(task) : undefined,
			chips: model
				? [
						{
							text: model.fallback
								? t("overlays.agent_hub.fallback_model", { text: `${model.text}` })
								: model.text,
							dot: model.dot,
						},
					]
				: undefined,
			badges: badges.length > 0 ? badges.slice(0, 3) : undefined,
		};
		const placed: TspPickerItem =
			this.#viewMode === "tree"
				? {
						...item,
						depth: this.#treeDepthById.get(ref.id) ?? 0,
						open: this.#childrenByParent.has(ref.id) ? true : undefined,
					}
				: item;
		if (!metrics) return placed;
		// A running agent's active time ticks terminal-side from the age at send; a settled one
		// is frozen text. Progress `durationMs` was current when its frame arrived, so a send ages
		// it to now — re-sending the stale value rewinds Tern's clock. A first frame can report
		// 0 ms, so a progress timestamp alone makes the row clockable.
		const progressAt = observed?.progress ? observed.progressAt : undefined;
		const clocked = ref.status === "running" && (metrics.durationMs > 0 || progressAt !== undefined);
		if (clocked) clocks.push({ index, durationMs: metrics.durationMs, progressAt });
		const facts: Record<string, string | number> = {
			cost: formatCost(metrics.cost),
			// Constant while the clock runs, so an unchanged row compares equal across repaints.
			time: clocked ? metrics.durationMs - (progressAt ?? 0) : formatDuration(metrics.durationMs),
			req: metrics.requests,
			tools: metrics.tools,
			tok: metrics.tokens,
		};
		let title: string | undefined;
		if (metrics.contextTokens !== undefined && metrics.contextWindow) {
			facts.ctx = Math.max(0, Math.min(1, metrics.contextTokens / metrics.contextWindow));
			title = t("overlays.agent_hub.context_usage", {
				contextTokens: `${formatNumber(metrics.contextTokens)}`,
				contextWindow: `${formatNumber(metrics.contextWindow)}`,
			});
		}
		return { ...placed, facts, title };
	}

	/** Selected agent's preview: title with status, facts, context meter, recent activity. */
	#describePreview(ref: TRecord | undefined, meter: boolean): NativeChild[] {
		this.#recentByKey.clear();
		if (!ref) return [];
		const observed = this.#observableFor(ref.id);
		const metrics = this.#metricsFor(ref, observed);
		const out: NativeChild[] = [
			node(
				"row",
				{ role: "omp.hub.title", gap: "sm", align: "center" },
				[
					text(sanitizeDisplaySingleLine(ref.displayName || ref.id), {
						role: "omp.picker.title",
						truncate: "end",
					}),
					node("badge", { text: t(`overlays.agent_hub.${ref.status}`), tone: statusDot(ref.status) }),
				],
				"title",
			),
		];
		if (this.#notice) {
			const { message, tone = "error" } = this.#notice;
			out.push(node("text", { text: message, tone, wrap: "word" }, undefined, "notice"));
		}
		let model: TspSpan[] | undefined;
		const chip = modelChip(ref, observed, this.#currentShortSlugs());
		if (chip) {
			model = [];
			if (chip.fallback) model.push(span(t("overlays.agent_hub.fallback_prefix"), "warning"));
			model.push(span(chip.text, "mono"));
			if (chip.level && chip.dot) model.push(span(theme.sep.dot, "dim"), span(chip.level, chip.dot));
			const modelRole = observed?.progress?.modelRole ?? ref.history?.modelRole;
			if (modelRole && this.#getRoleInfo) {
				model.push(span(theme.sep.dot, "dim"), roleBadgeSpan(modelRole, this.#getRoleInfo(modelRole)));
			}
		}
		const facts = this.#detailFacts(ref, observed, metrics, model);
		out.push(node("kv", { items: facts, layout: "grid", role: "omp.hub.kv" }, undefined, "facts"));
		if (metrics?.contextTokens !== undefined && metrics.contextWindow) {
			const ratio = Math.max(0, Math.min(1, metrics.contextTokens / metrics.contextWindow));
			const label = `${formatNumber(metrics.contextTokens)} / ${formatNumber(metrics.contextWindow)} · ${Math.round(ratio * 100)}%`;
			out.push(
				meter
					? node(
							"meter",
							{
								value: ratio,
								style: "bar",
								size: "md",
								label,
								tone: getContextUsageTone(getContextUsageLevel(ratio * 100, metrics.contextWindow)),
							},
							undefined,
							"context",
						)
					: node("progress", { value: ratio, label }, undefined, "context"),
			);
		}
		const recent = this.#activity.recent(ref.id, NATIVE_RECENT_ACTIVITY);
		const rows: NativeChild[] = recent.map(activity => {
			const key = stableKey(activity.id);
			this.#recentByKey.set(key, activity);
			const name = activity.kind === "tool" ? (activity.toolName ?? activity.title) : activity.title;
			return node(
				"row",
				{
					role: "omp.hub.activity.row",
					gap: "sm",
					align: "baseline",
					actions: { click: "transcript" },
					title: t("overlays.agent_hub.open_in_transcript"),
				},
				[
					text([span(activityClock(activity.timestamp), "mono dim")]),
					text([activityGlyphSpan(activity)]),
					text([span(sanitizeDisplaySingleLine(name), "mono muted")]),
					text(sanitizeDisplaySingleLine(activitySummaryLabel(activity)), { truncate: "end", grow: 1 }),
				],
				key,
			);
		});
		if (rows.length === 0) rows.push(text([span(t("overlays.agent_hub.no_recent_activity"), "dim")]));
		out.push(
			node(
				"section",
				{ head: t("overlays.agent_hub.recent_activity"), role: "omp.hub.activity" },
				rows,
				"recentActivity",
			),
		);
		return out;
	}

	#activityPickerProps(): PickerBody {
		// The picker's `items` now hold activity rows; returning to agents must send fresh clocks.
		this.#agentItems = undefined;
		const agent = this.#rows[this.#selectedRow]?.id;
		const scope =
			this.#activityScope === "all"
				? t("overlays.agent_hub.scope_all_agents")
				: this.#activityScope === "agent"
					? (agent ?? t("overlays.agent_hub.scope_selected_agent"))
					: t("overlays.agent_hub.scope_subtree", { agent: `${agent ?? t("overlays.agent_hub.scope_selected")}` });
		const selected = this.#activityRows[this.#selectedActivityRow];
		return {
			noun: "events",
			layout: "rows",
			preview: "none",
			...pickerQuery(this.#activitySearch.focused || this.#activitySearch.value ? this.#activitySearch.input : null),
			placeholder: t("overlays.agent_hub.search_activity_placeholder"),
			scopes: ACTIVITY_FILTER_SCOPES,
			scope: this.#activityFilter,
			columns: ACTIVITY_COLUMNS,
			items: this.#activityRows.map(activity => this.#pickerActivityItem(activity)),
			selected: selected?.id ?? null,
			empty: t("overlays.agent_hub.no_agent_activity"),
			actions: [
				{
					id: "open",
					label: t("overlays.agent_hub.open_transcript"),
					keys: ["enter"],
					primary: true,
					disabled: selected ? undefined : true,
				},
				{ id: "follow", label: t("overlays.agent_hub.follow"), keys: ["space"], on: this.#activityFollow },
				{ id: "agents", label: sanitizeDisplaySingleLine(scope), keys: ["s"] },
				{ id: "filter", label: t("overlays.agent_hub.search"), keys: ["/"] },
				{
					...CLOSE_ACTION,
					label: this.#activitySearch.focused ? t("tui.picker.back_to_list") : t("tui.picker.close"),
				},
			],
			focus: "list",
		};
	}

	#pickerActivityItem(activity: AgentActivityRow): TspPickerItem {
		const title = activity.kind === "tool" ? (activity.toolName ?? activity.title) : activity.title;
		const tone = activity.status === "error" ? "error" : activity.status === "aborted" ? "warning" : undefined;
		return {
			id: activity.id,
			label: sanitizeDisplaySingleLine(title),
			mono: activity.kind === "tool" || undefined,
			detail: sanitizeDisplaySingleLine(activitySummaryLabel(activity)),
			icon: ACTIVITY_KIND_ICON[activity.kind],
			dot: activity.status === "pending" ? "pending" : undefined,
			tone,
			facts: {
				agent: [span(sanitizeDisplaySingleLine(activity.agentId), "mono")],
				at: activityClock(activity.timestamp),
			},
			title: formatLocalDateTimeWithOffset(new Date(activity.timestamp)),
		};
	}

	#describeAgents(nativeTree: boolean): NativeChild[] {
		const head: NativeChild[] = [
			text([span(t("overlays.agent_hub.roster"), "strong")]),
			node("tabs", { items: VIEW_TABS, active: this.#viewMode }, undefined, "view"),
		];
		const counts: TspSpan[] = [];
		for (const status of ["running", "idle", "parked", "aborted"] as const) {
			const count = this.#statusCounts[status];
			if (count === 0) continue;
			if (counts.length > 0) counts.push(span(theme.sep.dot, "dim"));
			counts.push(statusGlyphSpan(status), span(` ${count} ${status}`, statusTone(status)));
		}
		if (counts.length > 0) head.push(text(counts));

		const children: NativeChild[] = [
			node("row", { gap: "sm", wrap: true, align: "center" }, head, "head"),
			node("text", { spans: this.#usageSpans(), wrap: "word" }, undefined, "usage"),
		];
		if (this.#agentFilter.focused) {
			children.push(
				node(
					"input",
					{
						text: this.#agentFilter.value,
						cursor: this.#agentFilter.cursor,
						prompt: [span("/", "muted")],
					},
					undefined,
					"filter",
				),
			);
		} else if (this.#agentFilter.value) {
			children.push(node("text", { spans: [span(`/${this.#agentFilter.value}`, "accent")] }, undefined, "filter"));
		}
		const error = compileMenuRegex(this.#agentFilter.value)?.error;
		if (error) children.push(text([span(t("overlays.agent_hub.invalid_regex", { error: `${error}` }), "error")]));
		children.push(
			node(
				"row",
				{ gap: "md", wrap: true, align: "start", grow: 1 },
				[this.#describeRoster(nativeTree), this.#describeDetail(this.#rows[this.#selectedRow])],
				"body",
			),
		);
		if (this.#notice) {
			const { message, tone = "error" } = this.#notice;
			children.push(node("text", { spans: [span(message, tone)], wrap: "word", tone }, undefined, "notice"));
		}
		const hints = agentHints(
			t(this.#viewMode === "roster" ? "overlays.native_hint.by_parent" : "overlays.native_hint.flat"),
		);
		children.push(hintsRow(this.#selectedAdvisorRestart() ? [...hints, RESTART_ADVISOR_HINT] : hints));
		return children;
	}

	#usageSpans(): TspSpan[] {
		const metrics = this.#aggregate;
		const dot = theme.sep.dot;
		if (metrics.reportedAgents === 0)
			return [
				span(t("overlays.agent_hub.usage_none_measured", { dot: `${dot}`, length: `${this.#rows.length}` }), "dim"),
			];
		const activeTime = formatMetricDuration(metrics);
		return [
			span(formatCost(metrics.cost), "statusLineCost"),
			span(
				[
					"",
					activeTime
						? t("overlays.agent_hub.agent_time", { activeTime: `${activeTime}` })
						: t("overlays.agent_hub.agent_time_empty"),
					t("overlays.agent_hub.usage_requests", { requests: `${formatNumber(metrics.requests)}` }),
					t("overlays.agent_hub.usage_tools", { tools: `${formatNumber(metrics.tools)}` }),
					t("overlays.agent_hub.usage_tokens", { tokens: `${formatNumber(metrics.tokens)}` }),
					t("overlays.agent_hub.usage_timed", {
						activeDurationAgents: `${metrics.activeDurationAgents}`,
						reportedAgents: `${metrics.reportedAgents}`,
					}),
					t("overlays.agent_hub.usage_measured", {
						reportedAgents: `${metrics.reportedAgents}`,
						length: `${this.#rows.length}`,
					}),
				].join(dot),
				"dim",
			),
		];
	}

	#describeRoster(nativeTree: boolean): NativeNode {
		const layout = { grow: 3, min: { w: `${ROSTER_MIN_WIDTH}ch` } } as const;
		if (this.#rows.length === 0) {
			if (this.#loadingPersistedSubagents) {
				return node(
					"spinner",
					{ ...layout, label: [span(t("overlays.agent_hub.loading_agents"), "accent")] },
					undefined,
					"loading",
				);
			}
			return node(
				"col",
				layout,
				[
					text([span(`${theme.status.shadowed} `, "muted"), span(t("overlays.agent_hub.empty_agents"), "strong")]),
					text([span(t("overlays.agent_hub.subagents_remain_2"), "dim")], { wrap: "word" }),
					text([span(t("overlays.agent_hub.resume_or_spawn"), "dim")], {
						wrap: "word",
					}),
				],
				"empty",
			);
		}
		if (this.#viewMode === "tree" && nativeTree) {
			return node("tree", { ...layout, nodes: this.#agentTreeNodes() }, undefined, "agents");
		}
		// Without native trees the parent view degrades to the parent-first list, naming each parent.
		const showParent = this.#viewMode === "roster" || !nativeTree;
		return node(
			"list",
			{ ...layout, selected: this.#rows[this.#selectedRow]?.id ?? null, virtual: true },
			this.#rows.map((ref, index) => this.#describeAgentItem(ref, index === this.#selectedRow, showParent)),
			"agents",
		);
	}

	#agentLabel(ref: TRecord, selected: boolean, showParent: boolean): TspSpan[] {
		const label = [
			statusGlyphSpan(ref.status),
			span(" "),
			span(sanitizeDisplaySingleLine(ref.id), selected ? "accent strong" : "strong"),
		];
		if (showParent && ref.parentId && ref.parentId !== MAIN_AGENT_ID) {
			label.push(span(`  ↳ ${sanitizeDisplaySingleLine(ref.parentId)}`, "dim"));
		}
		if (ref.kind === "advisor") label.push(span(t("overlays.agent_hub.read_only_badge"), "warning"));
		const unread = this.#irc.unreadCount(ref.id);
		if (unread > 0) label.push(span(`  ⧉ ${unread}`, "warning"));
		return label;
	}

	#modelSpans(ref: TRecord, observed: ObservableSession | undefined): TspSpan[] | undefined {
		const spans: TspSpan[] = [];
		const modelRole = observed?.progress?.modelRole ?? ref.history?.modelRole;
		if (modelRole && this.#getRoleInfo) spans.push(roleBadgeSpan(modelRole, this.#getRoleInfo(modelRole)));
		const model = modelBadgeSpans(ref, observed, this.#currentShortSlugs());
		if (model) {
			if (spans.length > 0) spans.push(span(theme.sep.dot, "dim"));
			spans.push(...model);
		}
		return spans.length > 0 ? spans : undefined;
	}

	#describeAgentItem(ref: TRecord, selected: boolean, showParent: boolean): NativeNode {
		const observed = this.#observableFor(ref.id);
		const metrics = this.#metricsFor(ref, observed);
		const age = formatAge(Math.max(1, Math.round((Date.now() - ref.lastActivity) / 1000)));
		const detail = [
			span(metrics ? `${metricsText(metrics)}${theme.sep.dot}${age}` : `usage${theme.sep.dot}${age}`, "dim"),
		];
		const task = observed?.description ?? observed?.progress?.task ?? ref.activity;
		if (task) detail.push(span(theme.sep.dot, "dim"), span(sanitizeDisplaySingleLine(task), "muted"));
		return node(
			"item",
			{ label: this.#agentLabel(ref, selected, showParent), detail, value: this.#modelSpans(ref, observed) },
			undefined,
			ref.id,
		);
	}

	/** The parent projection as a disclosure tree; node ids are agent ids (the `item` of select events). */
	#agentTreeNodes(): AgentTreeEntry[] {
		const roots: AgentTreeEntry[] = [];
		const byId = new Map<string, AgentTreeEntry>();
		for (let index = 0; index < this.#rows.length; index++) {
			const ref = this.#rows[index]!;
			const observed = this.#observableFor(ref.id);
			const label = this.#agentLabel(ref, index === this.#selectedRow, false);
			const task = observed?.description ?? observed?.progress?.task ?? ref.activity;
			if (task) label.push(span(theme.sep.dot, "dim"), span(sanitizeDisplaySingleLine(task), "muted"));
			const model = this.#modelSpans(ref, observed);
			if (model) label.push(span(theme.sep.dot, "dim"), ...model);
			const entry: AgentTreeEntry = { id: ref.id, label, open: true };
			byId.set(ref.id, entry);
			const parentId = (this.#treeDepthById.get(ref.id) ?? 0) > 0 ? this.#treeParentById.get(ref.id) : undefined;
			const parent = parentId === undefined ? undefined : byId.get(parentId);
			if (!parent) roots.push(entry);
			else if (parent.children) parent.children.push(entry);
			else parent.children = [entry];
		}
		return roots;
	}

	#describeDetail(ref: TRecord | undefined): NativeNode {
		const layout = {
			grow: 2,
			min: { w: `${DETAIL_MIN_WIDTH}ch` },
			gap: "sm",
			role: "omp.overlay.agentHub.detail",
		} as const;
		if (!ref) return node("col", layout, [text([span(t("overlays.agent_hub.select_agent"), "dim")])], "detail");
		const observed = this.#observableFor(ref.id);
		const metrics = this.#metricsFor(ref, observed);

		const out: NativeChild[] = [
			text([
				statusGlyphSpan(ref.status),
				span(" "),
				span(sanitizeDisplaySingleLine(ref.displayName || ref.id), "strong"),
			]),
		];
		if (ref.displayName && ref.displayName !== ref.id)
			out.push(text([span(sanitizeDisplaySingleLine(ref.id), "dim")]));
		const state: NativeChild[] = [
			ref.status === "running"
				? node("spinner", { label: [span(t("overlays.agent_hub.running"), "accent")] })
				: text([span(t(`overlays.agent_hub.${ref.status}`), statusTone(ref.status))]),
		];
		const duration = metrics ? formatMetricDuration(metrics) : undefined;
		if (duration) state.push(text([span(duration, "dim")]));
		state.push(
			text([span(t("overlays.agent_hub.last_active"), "dim")]),
			node("elapsed", { age: Math.max(0, Date.now() - ref.lastActivity), format: "short" }),
			text([span("ago", "dim")]),
		);
		out.push(node("row", { gap: "sm", wrap: true, align: "baseline" }, state, "state"));
		const model = this.#modelSpans(ref, observed);
		if (model) out.push(node("text", { spans: model }, undefined, "model"));
		out.push(node("kv", { items: this.#detailFacts(ref, observed, metrics), layout: "grid" }, undefined, "facts"));
		if (metrics?.contextTokens !== undefined && metrics.contextWindow) {
			const ratio = Math.max(0, Math.min(1, metrics.contextTokens / metrics.contextWindow));
			out.push(
				node(
					"progress",
					{
						value: ratio,
						label: `${formatNumber(metrics.contextTokens)}/${formatNumber(metrics.contextWindow)} ${Math.round(ratio * 100)}%`,
					},
					undefined,
					"context",
				),
			);
		}
		if (metrics?.agentUsage) {
			out.push(
				node("text", { spans: [span(formatAgentUsageBreakdown(metrics.agentUsage), "dim")] }, undefined, "usage"),
			);
		}
		const recent = this.#activity.recent(ref.id, NATIVE_RECENT_ACTIVITY);
		out.push(
			node(
				"section",
				{ head: [span(t("overlays.agent_hub.recent_activity"), "accent strong")] },
				[
					node(
						"list",
						{ empty: [span(t("overlays.agent_hub.no_recent_activity"), "muted")] },
						recent.map(activity => this.#describeActivityItem(activity)),
						"recent",
					),
				],
				"recentActivity",
			),
		);
		return node("col", layout, out, "detail");
	}

	/** Inspector facts shared by the fallback detail pane and the picker preview. */
	#detailFacts(
		ref: TRecord,
		observed: ObservableSession | undefined,
		metrics: AgentMetrics | undefined,
		model?: TspSpan[],
	): Array<{ k: string; v: TspSpan[] | string }> {
		const progress = observed?.progress;
		const children = this.#childrenByParent.get(ref.id) ?? [];
		const dot = theme.sep.dot;
		const facts: Array<{ k: string; v: TspSpan[] | string }> = [];
		const task = observed?.description ?? progress?.task ?? ref.activity;
		if (task) facts.push({ k: t("overlays.agent_hub.task_fact"), v: taskSummary(task) });
		if (model) facts.push({ k: t("settings.tab.model.label"), v: model });
		const current = progress?.currentTool
			? `${progress.currentTool}${progress.currentToolArgs ? `${dot}${progress.currentToolArgs}` : ""}`
			: progress?.lastIntent === undefined
				? ref.activity
				: toolIntentLabel(progress.lastIntent);
		if (current) {
			const value = [span(sanitizeDisplaySingleLine(current))];
			if (progress?.retryState) {
				value.push(
					span(
						t("overlays.agent_hub.retry_progress_2", {
							dot: `${dot}`,
							attempt: `${progress.retryState.attempt}`,
							maxAttempts: `${progress.retryState.maxAttempts}`,
						}),
						"warning",
					),
				);
			}
			facts.push({ k: t("overlays.agent_hub.current"), v: value });
		}
		facts.push({
			k: t("overlays.agent_hub.usage"),
			v: metrics ? metricsText(metrics) : [span(t("overlays.agent_hub.usage_empty"), "dim")],
		});
		facts.push({
			k: t("overlays.agent_hub.lineage"),
			v: t("overlays.agent_hub.lineage_spawned_by", {
				parentId: `${sanitizeDisplaySingleLine(ref.parentId ?? MAIN_AGENT_ID)}`,
				value: `${children.length > 0 ? `${dot}${children.length} ${children.length === 1 ? "child" : "children"}` : ""}`,
			}),
		});
		if (children.length > 0) {
			const named = children.slice(0, NATIVE_CHILD_IDS).map(child => sanitizeDisplaySingleLine(child.id));
			const more = children.length - named.length;
			facts.push({
				k: t("overlays.agent_hub.children"),
				v: [span(`${named.join(", ")}${more > 0 ? `, … +${more}` : ""}`, "dim")],
			});
		}
		facts.push({
			k: t("overlays.agent_hub.registered"),
			v: [span(formatLocalDateTimeWithOffset(new Date(ref.createdAt)), "dim")],
		});
		facts.push({
			k: t("overlays.agent_hub.changes"),
			v: [
				span(
					ref.kind === "advisor" || ref.history?.readOnly
						? t("overlays.agent_hub.changes_read_only")
						: t("overlays.agent_hub.changes_shared"),
					"dim",
				),
			],
		});
		const artifacts = ref.history;
		if (artifacts?.outputPath) {
			facts.push({
				k: t("overlays.agent_hub.output"),
				v: [span(shortenPath(artifacts.outputPath), "path", { href: `file://${artifacts.outputPath}` })],
			});
		}
		if (artifacts?.patchPath)
			facts.push({ k: t("overlays.agent_hub.patch"), v: [span(shortenPath(artifacts.patchPath), "path")] });
		for (const nestedPath of artifacts?.nestedPatchPaths ?? []) {
			facts.push({ k: t("overlays.agent_hub.nested_patch"), v: [span(shortenPath(nestedPath), "path")] });
		}
		if (artifacts?.branchName)
			facts.push({ k: t("overlays.agent_hub.worktree_branch_2"), v: [span(artifacts.branchName, "code")] });
		return facts;
	}

	#describeActivityItem(activity: AgentActivityRow): NativeNode {
		const ref = this.#registry.get(activity.agentId);
		const observed = this.#observedById.get(activity.agentId);
		const role = observed?.progress?.modelRole ?? ref?.history?.modelRole;
		const label = [activityGlyphSpan(activity), span(" ")];
		if (role && this.#getRoleInfo) label.push(roleBadgeSpan(role, this.#getRoleInfo(role)), span(" "));
		const title = activity.kind === "tool" ? (activity.toolName ?? activity.title) : activity.title;
		label.push(
			span(sanitizeDisplaySingleLine(activity.agentId), "strong"),
			span(" "),
			span(sanitizeDisplaySingleLine(title), activity.kind === "response" ? "success" : "muted"),
		);
		return node(
			"item",
			{
				label,
				detail: sanitizeDisplaySingleLine(activitySummaryLabel(activity)),
				value: [span(activityClock(activity.timestamp), "dim")],
			},
			undefined,
			activity.id,
		);
	}

	#describeActivity(): NativeChild[] {
		const selectedAgent = this.#rows[this.#selectedRow]?.id;
		const scope =
			this.#activityScope === "all"
				? t("overlays.agent_hub.scope_all_agents_lower")
				: this.#activityScope === "agent"
					? (selectedAgent ?? t("overlays.agent_hub.scope_selected_agent_lower"))
					: t("overlays.agent_hub.scope_subtree_2", {
							selectedAgent: `${selectedAgent ?? t("overlays.agent_hub.scope_selected_lower")}`,
						});
		const dot = theme.sep.dot;
		const status: NativeChild[] = [
			text([
				span(
					`${sanitizeDisplaySingleLine(scope)}${dot}${this.#activityFilter}${dot}${this.#activityFollow ? "following" : t("overlays.agent_hub.paused")}`,
					"dim",
				),
			]),
			this.#activitySearch.focused
				? node(
						"input",
						{
							text: this.#activitySearch.value,
							cursor: this.#activitySearch.cursor,
							prompt: [span(t("overlays.agent_hub.search_prompt"), "muted")],
						},
						undefined,
						"search",
					)
				: text([
						span(
							this.#activitySearch.value
								? t("overlays.agent_hub.search_value", { value: `${this.#activitySearch.value}` })
								: t("overlays.agent_hub.search_empty"),
							"dim",
						),
					]),
		];
		const error = compileMenuRegex(this.#activitySearch.value)?.error;
		if (error) status.push(text([span(t("overlays.agent_hub.invalid_regex", { error: `${error}` }), "error")]));
		const selected = this.#activityRows[this.#selectedActivityRow]?.id ?? null;
		return [
			node("row", { gap: "md", wrap: true, align: "baseline" }, status, "status"),
			node(
				"list",
				{
					selected,
					filter: this.#activitySearch.query || undefined,
					virtual: true,
					grow: 1,
					empty: [
						span(
							this.#activitySearch.query
								? t("overlays.agent_hub.no_matching_activity")
								: t("overlays.agent_hub.no_agent_activity"),
							"muted",
						),
					],
				},
				this.#activityRows.map(activity => this.#describeActivityItem(activity)),
				"activity",
			),
			hintsRow(ACTIVITY_HINTS),
		];
	}

	// ========================================================================
	// Live data plumbing
	// ========================================================================

	#scheduleDataChange(): void {
		if (this.#dataChangeTimer) return;
		this.#dataChangeTimer = setTimeout(() => {
			this.#dataChangeTimer = undefined;
			this.#onDataChange();
		}, this.#dataChangeDelay());
		this.#dataChangeTimer.unref?.();
	}

	#dataChangeDelay(): number {
		if (!this.#nativeVariant.startsWith("picker")) return DATA_CHANGE_RENDER_COALESCE_MS;
		const rows = this.#section === "activity" ? this.#activityRows.length : this.#rows.length;
		return Math.min(
			PICKER_COALESCE_MAX_MS,
			Math.max(DATA_CHANGE_RENDER_COALESCE_MS, rows * PICKER_COALESCE_MS_PER_ROW),
		);
	}

	#onDataChange(): void {
		this.#refreshRows();
		this.#requestRender();
	}

	/** A parked or killed agent with no live session and an unknown id, seen while the saved-agent scan runs, is one the scan found. */
	#foundOnDisk(ref: TRecord): boolean {
		return (
			this.#loadingPersistedSubagents &&
			ref.session === null &&
			(ref.status === "parked" || ref.status === "aborted") &&
			!this.#seenIds.has(ref.id)
		);
	}

	/** Session roster refs: roots are separate sessions; the operator is the person viewing the hub. */
	#sessionRefs(): TRecord[] {
		return this.#registry.list().filter(ref => isHubRosterRef(ref) && (this.#inSession?.(ref) ?? true));
	}

	#refreshRows(): void {
		const selectedId = this.#rows[this.#selectedRow]?.id;
		const refs = this.#sessionRefs();
		this.#sessionRefCount = refs.length;
		this.#observedById = new Map();
		for (const session of this.#observers.getSessions()) this.#observedById.set(session.id, session);
		const live = new Set(refs);
		for (const ref of this.#frozenRank.keys()) if (!live.has(ref)) this.#frozenRank.delete(ref);
		let spawnBatch: number | undefined;
		for (const ref of refs) {
			if (this.#frozenRank.has(ref)) continue;
			this.#frozenRank.set(ref, {
				batch: this.#opened && !this.#foundOnDisk(ref) ? (spawnBatch ??= --this.#spawnBatches) : 0,
				id: ref.id,
				status: ref.status,
				lastActivity: ref.lastActivity,
			});
			this.#seenIds.add(ref.id);
		}
		this.#opened = true;
		const ordered = refs.sort((a, b) => compareFrozenRanks(this.#frozenRank.get(a)!, this.#frozenRank.get(b)!));
		const query = this.#agentFilter.query;
		const rosterRows =
			query.length > 0
				? ordered.filter(ref => fuzzyMatch(query, `${ref.id} ${ref.displayName ?? ""}`).matches)
				: ordered;
		const scoped = STATUS_SCOPES.find(scope => scope.id === this.#statusScope)?.status;
		const statusRows = scoped ? rosterRows.filter(ref => ref.status === scoped) : rosterRows;

		if (this.#viewMode === "tree") {
			const tree = projectAgentTree(statusRows, ref => this.#frozenRank.get(ref)!.batch < 0);
			this.#rows = tree.rows;
			this.#treeDepthById = tree.depthById;
			this.#treeParentById = tree.parentById;
			this.#treeLastSiblingById = tree.lastSiblingById;
			this.#treeMaxDepth = 0;
			for (const depth of tree.depthById.values()) this.#treeMaxDepth = Math.max(this.#treeMaxDepth, depth);
		} else {
			this.#rows = statusRows;
			this.#treeDepthById.clear();
			this.#treeParentById.clear();
			this.#treeLastSiblingById.clear();
			this.#treeMaxDepth = 0;
		}
		this.#shortSlugsRevision = -1;
		const keptIndex = selectedId ? this.#rows.findIndex(ref => ref.id === selectedId) : -1;
		this.#selectedRow = keptIndex >= 0 ? keptIndex : Math.min(this.#selectedRow, Math.max(0, this.#rows.length - 1));
		this.#rosterRowCounts = [];
		this.#rosterTotalRows = 0;
		for (const ref of this.#rows) {
			const observed = this.#observedById.get(ref.id);
			const count = (observed?.description ?? observed?.progress?.task ?? ref.activity) ? 3 : 2;
			this.#rosterRowCounts.push(count);
			this.#rosterTotalRows += count;
		}
		const detailAgentId = this.#rows[this.#selectedRow]?.id;
		if (detailAgentId !== this.#detailAgentId) {
			this.#detailAgentId = detailAgentId;
			this.#detailScrollOffset = 0;
		}

		this.#childrenByParent.clear();
		for (const ref of rosterRows) {
			const parent = ref.parentId ?? MAIN_AGENT_ID;
			const children = this.#childrenByParent.get(parent);
			if (children) children.push(ref);
			else this.#childrenByParent.set(parent, [ref]);
		}
		this.#statusCounts = { running: 0, idle: 0, parked: 0, aborted: 0 };
		for (const ref of rosterRows) this.#statusCounts[ref.status]++;
		this.#refreshAggregate();
		this.#refreshActivityData(rosterRows);
		// The 2,000-row activity query only feeds the Activity tab; switching to it refreshes.
		if (this.#section === "activity") this.#refreshActivityRows();
	}

	#refreshActivityData(refs: readonly TRecord[]): void {
		if (this.#manageActivityLive) {
			const liveIds = new Set<string>();
			for (const ref of refs) {
				const observed = this.#observedById.get(ref.id);
				if (observed?.progress) {
					liveIds.add(ref.id);
					this.#activity.setLive(ref.id, activityRowsFromProgress(observed.progress, observed.lastUpdate));
				}
			}
			for (const ref of refs) {
				if (!liveIds.has(ref.id)) this.#activity.setLive(ref.id, []);
			}
		}

		const generation = ++this.#activitySyncGeneration;
		const pending: Promise<void>[] = [];
		for (const ref of refs) {
			if (!this.#remote && !ref.sessionFile) continue;
			const stamp = `${ref.sessionFile ?? ""}:${ref.lastActivity}`;
			if (this.#activitySyncStamp.get(ref.id) === stamp) continue;
			this.#activitySyncStamp.set(ref.id, stamp);
			pending.push(this.#activity.sync(ref.id, ref.sessionFile));
		}
		if (pending.length === 0) return;
		void Promise.all(pending)
			.then(() => {
				if (this.#disposed || generation !== this.#activitySyncGeneration) return;
				if (this.#section === "activity") this.#refreshActivityRows();
				this.#requestRender();
			})
			.catch(() => {
				// Individual sync paths already guard I/O failures; keep the hub render loop alive.
			});
	}

	#activityAgentIds(): ReadonlySet<string> | undefined {
		if (this.#activityScope === "all") return undefined;
		const selected = this.#rows[this.#selectedRow]?.id;
		if (!selected) return new Set();
		const ids = new Set([selected]);
		if (this.#activityScope === "agent") return ids;
		const queue = [selected];
		for (let index = 0; index < queue.length; index++) {
			for (const child of this.#childrenByParent.get(queue[index]!) ?? []) {
				if (ids.has(child.id)) continue;
				ids.add(child.id);
				queue.push(child.id);
			}
		}
		return ids;
	}

	#refreshActivityRows(): void {
		const selectedId = this.#activityRows[this.#selectedActivityRow]?.id;
		const kinds: ReadonlySet<AgentActivityKind> | undefined =
			this.#activityFilter === "responses"
				? new Set(["response"])
				: this.#activityFilter === "tools"
					? new Set(["tool"])
					: undefined;
		let rows = this.#activity.query({
			agentIds: this.#activityAgentIds(),
			kinds,
			search: this.#activitySearch.query,
			limit: 2_000,
		});
		if (this.#activityFilter === "errors") rows = rows.filter(row => row.status === "error");
		this.#activityRows = rows;
		if (this.#activityRowCounts.length !== rows.length)
			this.#activityRowCounts = Array.from({ length: rows.length }, () => 1);
		if (rows.length === 0) this.#selectedActivityRow = 0;
		else if (this.#activityFollow) this.#selectedActivityRow = rows.length - 1;
		else {
			const kept = rows.findIndex(row => row.id === selectedId);
			this.#selectedActivityRow = kept >= 0 ? kept : Math.min(this.#selectedActivityRow, rows.length - 1);
		}
	}

	#metricsFor(ref: TRecord, observed: ObservableSession | undefined): AgentMetrics | undefined {
		return hubRowMetrics(ref, observed, this.#sessionMetrics);
	}

	// ========================================================================
	// Table view
	// ========================================================================

	#sectionTabs(): string {
		const tab = (section: AgentHubSection, label: string): string =>
			this.#section === section
				? theme.bg("selectedBg", theme.bold(theme.fg("accent", ` ${label} `)))
				: theme.fg("muted", ` ${label} `);
		return `${tab("agents", t("overlays.agent_hub.tab_agents_numbered"))}${theme.fg("dim", theme.sep.dot)}${tab("activity", t("overlays.agent_hub.tab_activity_numbered"))}`;
	}

	#renderActivityTable(width: number, termHeight: number): string[] {
		this.#hitRows.length = 0;
		const innerWidth = Math.max(1, width - 4);
		const hints = menuHintLines(
			t("overlays.agent_hub.activity_hints", { value: `${formatKeyHint("enter")}` }),
			innerWidth,
		);
		const contentRows = Math.max(1, termHeight - 3 - hints.length);
		const body: string[] = [this.#sectionTabs()];
		const selectedAgent = this.#rows[this.#selectedRow]?.id;
		const scope =
			this.#activityScope === "all"
				? t("overlays.agent_hub.scope_all_agents_lower")
				: this.#activityScope === "agent"
					? (selectedAgent ?? t("overlays.agent_hub.scope_selected_agent_lower"))
					: t("overlays.agent_hub.scope_subtree_2", {
							selectedAgent: `${selectedAgent ?? t("overlays.agent_hub.scope_selected_lower")}`,
						});
		body.push(
			theme.fg(
				"dim",
				`${scope}${theme.sep.dot}${this.#activityFilter}${theme.sep.dot}${this.#activityFollow ? "following" : t("overlays.agent_hub.paused")}`,
			),
		);
		body.push(this.#activitySearch.render(innerWidth, { muted: value => theme.fg("muted", value) }));
		if (contentRows >= 8) body.push("");

		const budget = Math.max(0, contentRows - body.length);
		if (this.#activityRows.length === 0 && budget > 0) {
			body.push(
				theme.fg(
					"muted",
					this.#activitySearch.query
						? t("overlays.agent_hub.no_matching_activity")
						: t("overlays.agent_hub.no_agent_activity"),
				),
			);
		} else if (budget > 0) {
			const selected = Math.min(this.#selectedActivityRow, this.#activityRows.length - 1);
			const overflow = this.#activityRows.length > budget && budget > 1;
			const listRows = budget - Number(overflow);
			if (this.#activityFollow) this.#activityViewport.setTop(Math.max(0, this.#activityRows.length - listRows));
			const window = this.#activityViewport.layout(this.#activityRowCounts, selected, listRows);
			for (let index = window.startIndex; index < window.endIndex; index++) {
				this.#hitRows[1 + body.length] = index;
				body.push(this.#formatActivityRow(this.#activityRows[index]!, index === selected, innerWidth));
			}
			if (overflow)
				body.push(
					theme.fg(
						"dim",
						t("overlays.agent_hub.activity_window", {
							startIndex: `${window.startIndex}`,
							dot: `${theme.sep.dot}`,
							value: `${this.#activityRows.length - window.endIndex}`,
						}),
					),
				);
		}
		while (body.length < contentRows) body.push("");

		const lines = [topBorder(width, t("overlays.agent_hub.title_hub"))];
		for (const line of body.slice(0, contentRows)) lines.push(row(line, width));
		lines.push(divider(width));
		lines.push(...hints.map(line => row(theme.fg("dim", line), width)));
		lines.push(bottomBorder(width));
		return lines;
	}

	#formatActivityRow(activity: AgentActivityRow, selected: boolean, width: number): string {
		const cursor = selected ? theme.fg("accent", theme.nav.cursor) : " ";
		const ref = this.#registry.get(activity.agentId);
		const observed = this.#observedById.get(activity.agentId);
		const role = observed?.progress?.modelRole ?? ref?.history?.modelRole;
		const roleBadge = role && this.#getRoleInfo ? `${formatRoleBadge(role, this.#getRoleInfo(role))} ` : "";
		const agent = sanitizeLine(activity.agentId, Math.max(8, Math.min(18, Math.floor(width * 0.18))));
		const title = sanitizeLine(
			activity.kind === "tool" ? (activity.toolName ?? activity.title) : activity.title,
			width,
		);
		const prefix =
			`${cursor} ${theme.fg("dim", activityClock(activity.timestamp))} ${activityGlyph(activity)} ` +
			`${roleBadge}${theme.bold(agent)} ${theme.fg(activity.kind === "response" ? "success" : "muted", title)}`;
		const available = Math.max(1, width - visibleWidth(prefix) - visibleWidth(theme.sep.dot));
		return `${prefix}${theme.fg("dim", theme.sep.dot)}${sanitizeLine(activitySummaryLabel(activity), available)}`;
	}
	#renderTable(width: number, termHeight: number): string[] {
		this.#hitRows.length = 0;
		const innerWidth = Math.max(1, width - 4);
		const hints = this.#footer(this.#narrowDetailsOpen, innerWidth);
		const contentRows = Math.max(1, termHeight - 3 - hints.length);
		this.#contentRowsLast = contentRows;
		this.#paneHitRows = [];
		const selected = this.#rows[this.#selectedRow];
		this.#split.setNarrowPane(this.#narrowDetailsOpen ? "right" : "left");
		this.#split.setHeight(contentRows);
		const geometry = this.#split.measure(width);
		const isSplit = geometry.mode === "split";
		let topLine: string;
		if (isSplit) {
			topLine = topBorderSplit(width, t("overlays.agent_hub.title_hub"), geometry.left?.width ?? 0);
		} else if (this.#narrowDetailsOpen && selected) {
			topLine = topBorder(width, t("overlays.agent_hub.title_hub_selected", { id: `${selected.id}` }));
		} else {
			topLine = topBorder(width, t("overlays.agent_hub.title_hub"));
		}
		const dividerLine = isSplit && geometry.left ? dividerSplit(width, geometry.left.width) : divider(width);
		this.#frameTop.setLines([topLine]);
		this.#frameDivider.setLines([dividerLine]);
		this.#frameFooter.setLines(hints.map(line => row(line, width)));
		this.#frameBottom.setLines([bottomBorder(width)]);
		this.#frame.setHeight(contentRows + 3 + hints.length);
		const lines = [...this.#frame.render(width)];
		const bodyRow = this.#frame.childRect(1)?.row ?? 1;
		for (let i = 0; i < this.#paneHitRows.length; i++) {
			const hit = this.#paneHitRows[i];
			if (hit !== undefined) this.#hitRows[bodyRow + i] = hit;
		}
		return lines;
	}

	#footer(detailsFocused: boolean, availableWidth: number): string[] {
		if (this.#agentFilter.focused)
			return [this.#agentFilter.render(availableWidth, { muted: value => theme.fg("muted", value) })];
		const filter = this.#agentFilter.value
			? `${this.#agentFilter.render(Math.min(34, availableWidth), { muted: value => theme.fg("muted", value) })}${theme.sep.dot}`
			: "";
		const close =
			this.#lastLeftTap > 0 && Date.now() - this.#lastLeftTap < LEFT_TAP_WINDOW_MS
				? t("overlays.agent_hub.hint_arrow_close")
				: "";
		const nextView = this.#viewMode === "roster" ? "tree" : "flat";
		const restart = this.#selectedAdvisorRestart()
			? t("overlays.agent_hub.restart_advisor_hint", {
					RESTART_ADVISOR_KEY: `${formatKeyHint(RESTART_ADVISOR_KEY)}`,
				})
			: "";
		const hint = detailsFocused
			? t("overlays.agent_hub.details_keys_hint", { filter: `${filter}` })
			: t("overlays.agent_hub.roster_keys_hint", {
					filter: `${filter}`,
					close: `${close}`,
					nextView: `${nextView}`,
					restart: `${restart}`,
				});
		return menuHintLines(hint, availableWidth).map(line => theme.fg("dim", line));
	}

	#renderRosterPanel(width: number, rows: number, observedById: ReadonlyMap<string, ObservableSession>): RosterRender {
		const lines = this.#summaryLines(width);
		const hitRows: Array<number | undefined> = Array.from({ length: lines.length });
		if (rows >= 8) {
			lines.push("");
			hitRows.push(undefined);
		}

		const notice = this.#notice;
		const noticeLines = notice
			? [theme.fg(notice.tone ?? "error", sanitizeLine(notice.message, Math.max(10, width)))]
			: [];
		const budget = Math.max(0, rows - lines.length - noticeLines.length);
		if (this.#rows.length === 0) {
			if (this.#loadingPersistedSubagents) {
				if (budget > 0) {
					lines.push(`${statusGlyph("running")} ${theme.fg("accent", t("overlays.agent_hub.loading_agents"))}`);
					hitRows.push(undefined);
				}
			} else {
				const emptyState = [
					`${theme.fg("muted", theme.status.shadowed)} ${theme.bold(t("overlays.agent_hub.no_session_agents"))}`,
					theme.fg("dim", t("overlays.agent_hub.subagents_remain")),
					theme.fg("dim", t("overlays.agent_hub.resume_session", { APP_NAME: `${APP_NAME}` })),
				];
				for (const line of emptyState.slice(0, budget)) {
					lines.push(line);
					hitRows.push(undefined);
				}
			}
		} else if (budget > 0) {
			const window = this.#renderRosterWindow(width, budget, observedById);
			lines.push(...window.lines);
			hitRows.push(...window.hitRows);
		}
		for (const notice of noticeLines) {
			lines.push(notice);
			hitRows.push(undefined);
		}
		while (lines.length < rows) {
			lines.push("");
			hitRows.push(undefined);
		}
		return { lines: lines.slice(0, rows), hitRows: hitRows.slice(0, rows) };
	}

	#renderRosterWindow(
		width: number,
		budget: number,
		observedById: ReadonlyMap<string, ObservableSession>,
	): RosterRender {
		const lines: string[] = [];
		const hitRows: Array<number | undefined> = [];
		const overflow = this.#rosterTotalRows > budget && budget > 1;
		const listRows = budget - Number(overflow);
		const window = this.#rosterViewport.layout(this.#rosterRowCounts, this.#selectedRow, listRows);
		// Render only intersecting entries, retaining bounded paint cost for 5,000 agents.
		for (let index = window.startIndex; index < window.endIndex && lines.length < listRows; index++) {
			const ref = this.#rows[index]!;
			const entry = this.#renderEntry(
				ref,
				index === this.#selectedRow,
				width,
				observedById.get(ref.id) ?? this.#observers.getSession(ref.id),
				index === this.#hoveredRow,
			);
			const start = index === window.startIndex ? window.lineOffset : 0;
			for (let line = start; line < entry.length && lines.length < listRows; line++) {
				lines.push(entry[line]!);
				hitRows.push(index);
			}
		}
		if (overflow) {
			lines.push(
				theme.fg(
					"dim",
					t("overlays.agent_hub.scroll_counts", {
						rowOffset: `${window.rowOffset}`,
						dot: `${theme.sep.dot}`,
						max: `${Math.max(0, window.totalRows - window.rowOffset - listRows)}`,
					}),
				),
			);
			hitRows.push(undefined);
		}
		return { lines, hitRows };
	}

	#summaryLines(width: number): string[] {
		const active = (label: string): string => theme.bg("selectedBg", theme.bold(theme.fg("accent", ` ${label} `)));
		const inactive = (label: string): string => theme.fg("muted", ` ${label} `);
		const projection =
			this.#viewMode === "roster"
				? `${active(t("overlays.agent_hub.view_flat"))}${theme.fg("dim", "/")}${inactive(t("overlays.agent_hub.view_by_parent"))}`
				: `${inactive(t("overlays.agent_hub.view_flat"))}${theme.fg("dim", "/")}${active(t("overlays.agent_hub.view_by_parent"))}`;
		const counts = this.#statusSummary();
		const header = `${theme.bold(t("overlays.agent_hub.roster_title"))}${theme.fg("dim", theme.sep.dot)}${projection}${counts ? theme.fg("dim", theme.sep.dot) + counts : ""}`;
		const lines = wrapTextWithAnsi(header, Math.max(1, width));

		const metrics = this.#aggregate;
		if (metrics.reportedAgents === 0) {
			lines.push(
				...wrapTextWithAnsi(
					theme.fg(
						"dim",
						t("overlays.agent_hub.usage_unmeasured", { dot: `${theme.sep.dot}`, length: `${this.#rows.length}` }),
					),
					Math.max(1, width),
				),
			);
			return lines;
		}
		const activeTime = formatMetricDuration(metrics);
		const usage = [
			theme.fg("statusLineCost", formatCost(metrics.cost)),
			theme.fg(
				"dim",
				activeTime
					? t("overlays.agent_hub.agent_time", { activeTime: `${activeTime}` })
					: t("overlays.agent_hub.agent_time_empty"),
			),
			theme.fg("dim", t("overlays.agent_hub.request_count", { requests: `${formatNumber(metrics.requests)}` })),
			theme.fg("dim", t("overlays.agent_hub.tool_count", { tools: `${formatNumber(metrics.tools)}` })),
			theme.fg("dim", t("overlays.agent_hub.token_count", { tokens: `${formatNumber(metrics.tokens)}` })),
			theme.fg(
				"dim",
				t("overlays.agent_hub.timed_count", {
					activeDurationAgents: `${metrics.activeDurationAgents}`,
					reportedAgents: `${metrics.reportedAgents}`,
				}),
			),
			theme.fg(
				"dim",
				t("overlays.agent_hub.measured_count", {
					reportedAgents: `${metrics.reportedAgents}`,
					length: `${this.#rows.length}`,
				}),
			),
		].join(theme.fg("dim", theme.sep.dot));
		lines.push(...wrapTextWithAnsi(usage, Math.max(1, width)));
		return lines;
	}

	#statusSummary(): string {
		const parts: string[] = [];
		for (const status of ["running", "idle", "parked", "aborted"] as const) {
			const count = this.#statusCounts[status];
			if (count > 0) parts.push(`${statusGlyph(status)} ${statusText(status, `${count} ${status}`)}`);
		}
		return parts.join(theme.sep.dot);
	}

	#refreshAggregate(refreshFallback = false): void {
		const result = aggregateMetrics({
			rows: this.#rows,
			observedById: this.#observedById,
			metricsFor: (ref, observed) => this.#metricsFor(ref, observed),
			fallbackStatsSession: hubFallbackStatsSession,
			sessionMetrics: this.#sessionMetrics,
			refreshFallback,
		});
		this.#aggregate = result.metrics;
		this.#hasFallbackLiveSessions = result.hasFallbackLiveSessions;
	}

	#observableFor(id: string): ObservableSession | undefined {
		return this.#observedById.get(id) ?? this.#observers.getSession(id);
	}

	/** Short labels of the current rows, read again once the rows, the setting or a provider's prefix changed. */
	#currentShortSlugs(): ShortModelSlugs {
		const revision = shortModelSlugsRevision();
		if (revision !== this.#shortSlugsRevision) {
			this.#shortSlugsRevision = revision;
			this.#shortSlugs = shortModelSlugsFor(
				this.#rows.map(ref => ({ ref, observed: this.#observedById.get(ref.id) })),
			);
		}
		return this.#shortSlugs;
	}

	#renderDetailPanel(
		ref: TRecord | undefined,
		width: number,
		rows: number,
		_observedById: ReadonlyMap<string, ObservableSession>,
	): string[] {
		if (!ref) {
			this.#detailMaxScroll = 0;
			this.#detailScrollOffset = 0;
			return [theme.fg("dim", t("overlays.agent_hub.select_agent")), ...Array.from({ length: rows - 1 }, () => "")];
		}
		const observed = this.#observableFor(ref.id);
		const progress = observed?.progress;
		const metrics = this.#metricsFor(ref, observed);
		const children = this.#childrenByParent.get(ref.id) ?? [];
		const lines: string[] = [];
		const add = (line = ""): void => {
			lines.push(truncateToWidth(line, width));
		};
		const addWrapped = (text: string, maxRows = 2): void => {
			for (const wrapped of wrapTextWithAnsi(sanitizeLine(text), Math.max(1, width)).slice(0, maxRows)) add(wrapped);
		};
		const section = (label: string, contentRows = 0): void => {
			if (lines.length > 0 && lines.length + 1 + contentRows < rows) add();
			add(theme.bold(theme.fg("accent", label)));
		};

		add(`${statusGlyph(ref.status)} ${theme.bold(sanitizeDisplaySingleLine(ref.displayName || ref.id))}`);
		if (ref.displayName && ref.displayName !== ref.id) add(theme.fg("dim", sanitizeDisplaySingleLine(ref.id)));
		const lifecycleDetails = [
			metrics ? formatMetricDuration(metrics) : undefined,
			t("overlays.agent_hub.active_age", {
				max: `${formatAge(Math.max(1, Math.round((Date.now() - ref.lastActivity) / 1000)))}`,
			}),
		].filter(Boolean);
		add(
			`${statusText(ref.status, ref.status)}${theme.fg("dim", `${theme.sep.dot}${lifecycleDetails.join(theme.sep.dot)}`)}`,
		);
		const modelDetails: string[] = [];
		const modelRole = progress?.modelRole ?? ref.history?.modelRole;
		if (modelRole && this.#getRoleInfo) modelDetails.push(formatRoleBadge(modelRole, this.#getRoleInfo(modelRole)));
		const badge = modelBadge(ref, observed, this.#currentShortSlugs());
		if (badge) modelDetails.push(badge);
		if (modelDetails.length > 0) add(modelDetails.join(theme.sep.dot));

		const task = observed?.description ?? progress?.task ?? ref.activity;
		if (task) {
			section(t("overlays.agent_hub.task_section"));
			addWrapped(task);
		}

		const current = progress?.currentTool
			? `${progress.currentTool}${progress.currentToolArgs ? ` · ${progress.currentToolArgs}` : ""}`
			: progress?.lastIntent === undefined
				? ref.activity
				: toolIntentLabel(progress.lastIntent);
		if (current) {
			section(t("overlays.agent_hub.current_section"));
			addWrapped(current);
			if (progress?.retryState) {
				add(
					theme.fg(
						"warning",
						t("overlays.agent_hub.retry_progress", {
							attempt: `${progress.retryState.attempt}`,
							maxAttempts: `${progress.retryState.maxAttempts}`,
						}),
					),
				);
			}
		}

		section(t("overlays.agent_hub.usage_section"), 1);
		if (metrics) {
			addWrapped(formatMetrics(metrics), 3);
			if (metrics.contextTokens !== undefined && metrics.contextWindow) {
				add(contextGauge(metrics.contextTokens, metrics.contextWindow));
			}
			if (metrics.agentUsage) addWrapped(theme.fg("dim", formatAgentUsageBreakdown(metrics.agentUsage)), 3);
		} else {
			add(theme.fg("dim", t("overlays.agent_hub.usage_empty")));
		}

		section(t("overlays.agent_hub.lineage_section"));
		add(
			t("overlays.agent_hub.spawned_by", {
				parentId: `${sanitizeDisplaySingleLine(ref.parentId ?? MAIN_AGENT_ID)}`,
				value: `${children.length > 0 ? t("overlays.agent_hub.children_count", { length: `${children.length}` }) : ""}`,
			}),
		);
		if (children.length > 0) add(theme.fg("dim", formatChildIds(children, width)));
		add(
			theme.fg(
				"dim",
				t("overlays.agent_hub.registered_at", {
					value: `${formatLocalDateTimeWithOffset(new Date(ref.createdAt))}`,
				}),
			),
		);

		section(t("overlays.agent_hub.changes_section"));
		add(
			theme.fg(
				"dim",
				ref.kind === "advisor" || ref.kind === "mailbox" || ref.history?.readOnly
					? t("overlays.agent_hub.readonly_loc")
					: t("overlays.agent_hub.shared_workspace_loc"),
			),
		);
		const artifacts = ref.history;
		if (artifacts?.outputPath)
			addWrapped(t("overlays.agent_hub.output_path", { outputPath: `${shortenPath(artifacts.outputPath)}` }));
		if (artifacts?.patchPath)
			addWrapped(t("overlays.agent_hub.patch_path", { patchPath: `${shortenPath(artifacts.patchPath)}` }));
		for (const nestedPath of artifacts?.nestedPatchPaths ?? [])
			addWrapped(t("overlays.agent_hub.nested_patch_path", { nestedPath: `${shortenPath(nestedPath)}` }));
		if (artifacts?.branchName)
			addWrapped(t("overlays.agent_hub.worktree_branch", { branchName: `${artifacts.branchName}` }));

		if (lines.length < rows) add();
		if (lines.length < rows) add(theme.bold(theme.fg("accent", t("overlays.agent_hub.recent_activity"))));
		const activityBudget = Math.max(0, rows - lines.length);
		const activity = this.#activity.recent(ref.id, activityBudget);
		if (activity.length === 0 && activityBudget > 0) add(theme.fg("muted", t("overlays.agent_hub.no_activity")));
		else {
			for (const event of activity) {
				const title = sanitizeLine(event.kind === "tool" ? (event.toolName ?? event.title) : event.title, width);
				const prefix = `${theme.fg("dim", activityClock(event.timestamp))} ${activityGlyph(event)} ${theme.fg("muted", title)} `;
				add(`${prefix}${sanitizeLine(activitySummaryLabel(event), Math.max(1, width - visibleWidth(prefix)))}`);
			}
		}
		const maxScroll = Math.max(0, lines.length - rows);
		this.#detailMaxScroll = maxScroll;
		this.#detailScrollOffset = Math.min(this.#detailScrollOffset, maxScroll);
		const visible = lines.slice(this.#detailScrollOffset, this.#detailScrollOffset + rows);
		while (visible.length < rows) visible.push("");
		return visible;
	}

	/**
	 * One agent entry keeps identity/model metadata on one line when it fits,
	 * then packs task and all five usage metrics together below. Narrow rows wrap
	 * only those dense secondary fields.
	 */
	#renderEntry(
		ref: TRecord,
		selected: boolean,
		width: number,
		observed: ObservableSession | undefined,
		hovered = false,
	): string[] {
		const max = Math.max(1, width);
		const cursor = selected ? theme.fg("accent", theme.nav.cursor) : " ";
		const treeMode = this.#viewMode === "tree";
		// Tree rails descend from the status dot: the connector sits between the
		// cursor and the glyph, so child rows hang under their parent's dot.
		const branch = treeMode
			? treeBranch(ref, max, this.#treeDepthById, this.#treeParentById, this.#treeLastSiblingById)
			: "";
		const id = sanitizeDisplaySingleLine(ref.id);
		const styledId = theme.bold(selected ? theme.fg("accent", id) : agentColored(theme, ref.id, id));
		const fields: string[] = [`${cursor} ${branch}${statusGlyph(ref.status)} ${styledId}`];
		if (this.#viewMode === "roster" && ref.parentId && ref.parentId !== MAIN_AGENT_ID) {
			fields.push(theme.fg("dim", `↳ ${sanitizeDisplaySingleLine(ref.parentId)}`));
		}
		if (ref.kind === "advisor" || ref.kind === "mailbox") {
			fields.push(theme.fg("warning", "read-only"));
		}
		const unread = this.#irc.unreadCount(ref.id);
		if (unread > 0) {
			fields.push(theme.fg("warning", `⧉ ${unread}`));
		}
		const left = fields.join("  ");

		// Line 1 right side carries variable-width badges only. Cost/turns/time
		// get their own always-present metadata line below so wrapping task text
		// can never mix with them.
		const metrics = this.#metricsFor(ref, observed);
		const meta: string[] = [];
		const modelRole = observed?.progress?.modelRole ?? ref.history?.modelRole;
		if (modelRole && this.#getRoleInfo) {
			meta.push(formatRoleBadge(modelRole, this.#getRoleInfo(modelRole)));
		}
		const badge = modelBadge(ref, observed, this.#currentShortSlugs());
		if (badge) meta.push(badge);
		const right = meta.join(theme.sep.dot);

		const entry: string[] = [];
		const detailIndent = Math.min(max - 1, 4 + visibleWidth(branch));
		const leftWidth = visibleWidth(left);
		const rightWidth = visibleWidth(right);
		if (rightWidth > 0 && leftWidth + 2 + rightWidth <= max) {
			entry.push(left + padding(max - leftWidth - rightWidth) + right);
		} else {
			entry.push(truncateToWidth(left.replace(/[\r\n]+/g, " "), max));
		}

		const ownChildRail = this.#childrenByParent.has(ref.id) ? theme.fg("dim", "│ ") : "  ";
		const continuation = treeMode
			? `  ${treeContinuation(ref, max, this.#treeDepthById, this.#treeParentById, this.#treeLastSiblingById)}${ownChildRail}`
			: "";
		const indent = treeMode && visibleWidth(continuation) === detailIndent ? continuation : padding(detailIndent);
		const metadataIndent = treeMode ? treeMetadataIndent(max, this.#treeMaxDepth) : detailIndent;
		const metadataPrefix =
			treeMode && visibleWidth(continuation) === detailIndent
				? continuation + padding(metadataIndent - detailIndent)
				: padding(metadataIndent);
		const detailWidth = Math.max(1, max - detailIndent);
		const task = observed?.description ?? observed?.progress?.task ?? ref.activity;
		if (task) {
			entry.push(`${indent}${theme.fg("muted", truncateToWidth(sanitizeLine(task, detailWidth), detailWidth))}`);
		}
		const age = formatAge(Math.max(1, Math.round((Date.now() - ref.lastActivity) / 1000)));
		const metadata = metrics
			? formatMetricColumns(metrics, age)
			: t("overlays.agent_hub.usage_metadata", { dot: `${theme.sep.dot}`, age: `${age}` });
		entry.push(`${metadataPrefix}${theme.fg("dim", metadata)}`);
		if (!hovered) return entry;
		return entry.map(lineRow => {
			const rowWidth = visibleWidth(lineRow);
			return theme.bg("selectedBg", rowWidth < max ? lineRow + padding(max - rowWidth) : lineRow);
		});
	}

	#scrollDetails(delta: number): void {
		this.#detailScrollOffset = Math.max(0, Math.min(this.#detailMaxScroll, this.#detailScrollOffset + delta));
		this.#requestRender();
	}

	#moveRosterSelection(index: number): boolean {
		const next = Math.max(0, Math.min(index, this.#rows.length - 1));
		const changed = next !== this.#selectedRow;
		this.#selectRow(next);
		return changed;
	}

	#moveActivitySelection(index: number): boolean {
		const next = Math.max(0, Math.min(index, this.#activityRows.length - 1));
		const changed = next !== this.#selectedActivityRow;
		this.#selectedActivityRow = next;
		return changed;
	}

	#selectRow(index: number): void {
		if (index !== this.#selectedRow) {
			this.#detailScrollOffset = 0;
			this.#detailAgentId = this.#rows[index]?.id;
		}
		this.#selectedRow = index;
		this.#rosterViewport.reveal();
	}

	handleWheel(delta: -1 | 1): void {
		this.#hoveredRow = null;
		if (this.#section === "activity") {
			if (this.#activityRows.length > 0) {
				this.#activityFollow = false;
				this.#selectedActivityRow = Math.max(
					0,
					Math.min(this.#selectedActivityRow + delta, this.#activityRows.length - 1),
				);
				this.#activityViewport.reveal();
			}
		} else if (this.#rows.length > 0) {
			this.#selectRow(Math.max(0, Math.min(this.#selectedRow + delta, this.#rows.length - 1)));
		}
		this.#requestRender();
	}

	hitTest(line: number): number | undefined {
		return this.#hitRows[line];
	}

	setHoverIndex(index: number | null): void {
		if (index === this.#hoveredRow) return;
		this.#hoveredRow = index;
		this.#requestRender();
	}

	clickItem(index: number): void {
		if (this.#section === "activity") {
			if (index === this.#selectedActivityRow) {
				const activity = this.#activityRows[index];
				if (activity) this.openChat(activity.agentId, activity.entryId);
				return;
			}
			this.#activityFollow = false;
			this.#selectedActivityRow = index;
			this.#activityViewport.reveal();
			this.#requestRender();
			return;
		}
		const selected = this.#rows[index];
		if (!selected) return;
		this.#hoveredRow = index;
		this.#selectRow(index);
		this.#requestRender();
		this.#activateAgent(selected);
	}

	#switchSection(section: AgentHubSection): void {
		if (this.#section === section) return;
		this.#section = section;
		this.#hoveredRow = null;
		if (section === "activity") this.#refreshActivityRows();
		this.#requestRender();
	}

	/** Space on the activity log: follow the newest row, or hold the selection. */
	#toggleActivityFollow(): void {
		this.#activityFollow = !this.#activityFollow;
		if (this.#activityFollow && this.#activityRows.length > 0) {
			this.#selectedActivityRow = this.#activityRows.length - 1;
			this.#activityViewport.reveal();
		}
		this.#requestRender();
	}

	/** `f` cycles through these; the picker's filter scopes set one directly. */
	#setActivityFilter(filter: ActivityFilter): void {
		this.#activityFilter = filter;
		this.#refreshActivityRows();
		this.#requestRender();
	}

	/** `s`: all agents → the selected agent → its subtree. */
	#cycleActivityScope(): void {
		const scopes: ActivityScope[] = ["all", "agent", "subtree"];
		this.#activityScope = scopes[(scopes.indexOf(this.#activityScope) + 1) % scopes.length]!;
		this.#refreshActivityRows();
		this.#requestRender();
	}

	/** `t`: flat roster ⇄ grouped by parent. */
	#toggleViewMode(): void {
		this.#hoveredRow = null;
		this.#viewMode = this.#viewMode === "roster" ? "tree" : "roster";
		this.#refreshRows();
		this.#requestRender();
	}

	/**
	 * Enter on a row: focus the main view on the agent's live session and close
	 * the hub. The transcript then renders through the regular session pipeline —
	 * exact parity by construction. Collab guests (no local sessions) keep the
	 * in-hub chat view.
	 */
	#activateAgent(ref: TRecord): void {
		this.#notice = undefined;
		const focusAgent = this.#focusAgent;
		// Opening a killed transcript is observational; only the explicit Revive
		// action starts a fresh generation. Session-less participants stay read-only.
		if (isAgentTranscriptReadOnly(ref) || ref.status === "aborted" || this.#remote || !focusAgent) {
			this.openChat(ref.id);
			return;
		}
		this.#pendingOperations++;
		void (async () => {
			try {
				await focusAgent(ref.id); // ensureLive inside revives parked agents
				this.#onDone();
			} catch (error) {
				this.#notice = { message: error instanceof Error ? error.message : String(error) };
				this.#requestRender();
			} finally {
				this.#pendingOperations--;
			}
		})();
	}

	#selectedAdvisorRestart(): (() => boolean) | undefined {
		if (this.#agentFilter.focused || this.#narrowDetailsOpen) return undefined;
		const ref = this.#rows[this.#selectedRow];
		if (ref?.kind !== "advisor" || (ref.status !== "idle" && ref.status !== "running")) return undefined;
		return this.#advisorRestart?.(ref);
	}

	#restartSelectedAdvisor(): void {
		if (this.#disposed || this.#help.open || this.#agentFilter.focused || this.#narrowDetailsOpen) return;
		const ref = this.#rows[this.#selectedRow];
		if (!ref) return;
		const restart = this.#selectedAdvisorRestart();
		if (!restart) {
			this.#notice = { message: t("overlays.agent_hub.select_advisor_restart") };
		} else {
			const id = sanitizeDisplaySingleLine(ref.id);
			this.#notice = restart()
				? { message: t("overlays.agent_hub.restart_success", { id: `${id}` }), tone: "success" }
				: { message: t("overlays.agent_hub.restart_failed", { id: `${id}` }) };
		}
		this.#requestRender();
	}

	#reviveSelected(): void {
		const ref = this.#rows[this.#selectedRow];
		if (!ref) return;
		if (isAgentTranscriptReadOnly(ref)) {
			this.#notice = { message: t("overlays.agent_hub.readonly_revive", { id: `${ref.id}` }) };
			this.#requestRender();
			return;
		}
		if (!canReviveAgent(ref)) {
			this.#notice = {
				message: t("overlays.agent_hub.revival_requires_agent", { id: `${ref.id}`, status: `${ref.status}` }),
			};
			this.#requestRender();
			return;
		}
		this.#notice = undefined;
		if (this.#remote) {
			this.#remote.revive(ref.id);
			this.#requestRender();
			return;
		}
		// Fire-and-forget; failures surface as an inline notice
		this.#pendingOperations++;
		this.#lifecycle()
			.ensureLive(ref.id)
			.catch((error: unknown) => {
				this.#notice = { message: error instanceof Error ? error.message : String(error) };
				this.#requestRender();
			})
			.finally(() => {
				this.#pendingOperations--;
			});
		this.#requestRender();
	}

	#killSelected(): void {
		const ref = this.#rows[this.#selectedRow];
		if (!ref) return;
		if (isAgentTranscriptReadOnly(ref)) {
			this.#notice = { message: t("overlays.agent_hub.readonly_kill", { id: `${ref.id}` }) };
			this.#requestRender();
			return;
		}
		this.#notice = undefined;
		if (this.#remote) {
			this.#remote.kill(ref.id);
			this.#refreshRows();
			this.#requestRender();
			return;
		}
		this.#pendingOperations++;
		void (async () => {
			try {
				if (ref.status === "running" && ref.session) {
					await ref.session.abort({ reason: USER_INTERRUPT_LABEL });
				}
				await this.#lifecycle().release(ref.id, ref, { tombstone: true });
			} catch (error) {
				logger.warn("Agent hub: kill failed", { id: ref.id, error: String(error) });
				this.#notice = { message: error instanceof Error ? error.message : String(error) };
			} finally {
				this.#pendingOperations--;
			}
			this.#refreshRows();
			this.#requestRender();
		})();
	}

	get blocksMenuHistory(): boolean {
		return this.#pendingOperations > 0 || this.#transcriptViewer?.blocksMenuHistory === true;
	}

	leaveMenu(): void {
		this.#agentFilter.focused = false;
		this.#activitySearch.focused = false;
		this.#keys.reset();
		this.#disarmCloseTap();
	}

	navigationSnapshot(): AgentHubNavigationSnapshot<TRecord> {
		return {
			section: this.#section,
			selectedAgentId: this.#rows[this.#selectedRow]?.id,
			selectedActivityId: this.#activityRows[this.#selectedActivityRow]?.id,
			viewMode: this.#viewMode,
			frozenRanks: [...this.#frozenRank],
			seenIds: [...this.#seenIds],
			spawnBatches: this.#spawnBatches,
			agentFilter: this.#agentFilter.navigationSnapshot(),
			statusScope: this.#statusScope,
			activitySearch: this.#activitySearch.navigationSnapshot(),
			activityFilter: this.#activityFilter,
			activityScope: this.#activityScope,
			activityFollow: this.#activityFollow,
			narrowDetailsOpen: this.#narrowDetailsOpen,
			detailScrollOffset: this.#detailScrollOffset,
			detailAgentId: this.#detailAgentId,
			rosterViewport: this.#rosterViewport.top,
			activityViewport: this.#activityViewport.top,
			transcript: this.#transcriptViewer
				? { agentId: this.#transcriptViewer.agentId, state: this.#transcriptViewer.navigationSnapshot() }
				: undefined,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as AgentHubNavigationSnapshot<TRecord>;
		if (state.section !== "agents" && state.section !== "activity") return;
		this.#keys.reset();
		this.#disarmCloseTap();
		this.#restoringNavigation = true;
		try {
			this.#closeTranscriptViewer(undefined, false);
			this.#section = state.section;
			this.#viewMode = state.viewMode;
			this.#agentFilter.restoreNavigation(state.agentFilter);
			this.#statusScope = STATUS_SCOPES.some(scope => scope.id === state.statusScope) ? state.statusScope : "all";
			this.#activitySearch.restoreNavigation(state.activitySearch);
			this.#activityFilter = state.activityFilter;
			this.#activityScope = state.activityScope;
			this.#activityFollow = state.activityFollow;
			this.#frozenRank = new Map(state.frozenRanks);
			this.#seenIds = new Set(state.seenIds);
			this.#spawnBatches = state.spawnBatches;
			this.#refreshRows();
			const selected = this.#rows.findIndex(ref => ref.id === state.selectedAgentId);
			if (selected >= 0) this.#selectRow(selected);
			this.#refreshActivityRows();
			const activity = this.#activityRows.findIndex(row => row.id === state.selectedActivityId);
			if (activity >= 0) this.#selectedActivityRow = activity;
			this.#narrowDetailsOpen = state.narrowDetailsOpen;
			this.#detailScrollOffset = state.detailScrollOffset;
			this.#detailAgentId = state.detailAgentId;
			this.#rosterViewport.setTop(state.rosterViewport);
			this.#activityViewport.setTop(state.activityViewport);
			if (state.transcript) {
				this.openChat(state.transcript.agentId);
				this.#transcriptViewer?.restoreNavigation(state.transcript.state);
			}
		} finally {
			this.#restoringNavigation = false;
		}
		this.#requestRender();
	}
}
