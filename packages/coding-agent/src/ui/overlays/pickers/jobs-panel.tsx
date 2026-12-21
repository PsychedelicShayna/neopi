/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The jobs pill's sheet: the background jobs of the viewed agent and its
 * subagents as a tree (a task job heads the jobs its subagent started) beside
 * the selected job's detail, and a Close action.
 *
 * The detail leads with a status line (pill, live elapsed, type · id, Cancel
 * job while it runs and the sheet may cancel), then what the job is for (a
 * task's intent and caption) or the command it runs, its facts, its live
 * widget, and its output: the run's own output, or — for a traced command —
 * the output of a step the user picked in the command's step view or a pipe
 * or file it writes, chosen from the source menu.
 *
 * The sheet reads the session through {@link JobsPanelSource} whenever
 * `refresh` changes (the host ticks it while the sheet is open). A selected
 * job the session evicts stays listed until the selection moves.
 *
 * The terminal draws the list and the selected job's facts as plain rows
 * (look `omp.jobs.sheet`, `src/ui/styles/pickers/jobs.ts`).
 */
import { type Accessor, computed, onCleanup, type JSXNode, type KeyEvent, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { provenanceColor, uiProvenance, uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { MenuSearchField } from "../../keys/menu-search-field";
import { MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { shortenEmbeddedPaths } from "../../../utils/render-utils";
import { ShellVisualization } from "@oh-my-pi/pi-natives";
import type {
	ShellTrace,
	ShellVizLayer,
	ShellVizPreferences,
	ShellVizPresentation,
	TspKvProps,
	TspMenuProps,
	TspSpan,
	TspTone,
} from "@oh-my-pi/pi-wire";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { ShellSteps, type ShellStepView, type ShellStream } from "../../../tools/shell-steps";
import { defaultShellVizPreferences, readShellPresentation } from "../../../tools/shell-viz";
import { buildJobTree, type JobTreeAgent } from "../../../modes/view-model/overlays/job-tree";
import "../../styles/pickers/jobs";
import type { JobsSheetTerm, JobsTermDetail, JobsTermRow } from "../../styles/pickers/jobs";
import { JobWidget } from "../../tools/jobs/widget";
import { stableKey } from "./format";
import type { SheetAttributes } from "../sheet";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { ActionButton, QuietButton } from "../panels/common";

/** One async job as the session snapshots it. */
export interface JobsPanelJob {
	readonly id: string;
	readonly type: string;
	readonly status: "running" | "completed" | "failed" | "cancelled";
	readonly label: string;
	/** What the job is for, in the model's words. */
	readonly intent?: string;
	/** One line on what a command does and when it ends. */
	readonly caption?: string;
	readonly startTime: number;
	readonly endTime?: number;
	/** Registry id of the agent that owns the job. */
	readonly ownerId?: string;
	/** Registry id of the subagent a task job runs. */
	readonly agentId?: string;
}

/** Running and recently settled jobs of an agent and its subagents. */
export interface JobsPanelSnapshot {
	readonly running: readonly JobsPanelJob[];
	readonly recent: readonly JobsPanelJob[];
	/** The agent the sheet is for: its jobs sit at the top level. */
	readonly rootId?: string;
	/** Subagents owning listed jobs, with the ancestors linking them to the root. */
	readonly agents?: readonly JobTreeAgent[];
}

/** What the sheet shows about the selected job beyond its row. */
export interface JobsPanelDetail {
	readonly command?: string;
	readonly cwd?: string;
	readonly pids: readonly number[];
	readonly exitCode?: number;
	/** Output tail while running; the final text once settled. */
	readonly output?: string;
	/** Milliseconds since the UNIX epoch the command last wrote `output`. */
	readonly outputModified?: number;
	/** Artifact holding the full output when `output` is cut. */
	readonly artifactId?: string;
	readonly widget?: JobWidgetView;
	/** The command's shell trace: the command is drawn as its steps, the running one marked. */
	readonly trace?: ShellTrace;
	/** Where the command writes besides its own output (pipes, redirected files), oldest first. */
	readonly streams?: readonly ShellStream[];
}

/** The session behind the sheet. */
export interface JobsPanelSource {
	load(): JobsPanelSnapshot;
	/** The job's detail; undefined once the job is gone. */
	inspect(id: string): JobsPanelDetail | undefined;
	/** Cancel a running job; omitted by a read-only sheet. */
	cancel?(id: string): void;
	close(): void;
}

export interface JobsNavigation {
	readonly selected?: string;
	readonly search: ReturnType<MenuSearchField["navigationSnapshot"]>;
	readonly outputFocus: boolean;
	readonly listTop?: number;
	readonly outputTop?: number;
}

export interface JobsPanelProps {
	readonly source: JobsPanelSource;
	/** The job selected at open (when listed). */
	readonly selected?: string;
	/** Read the session again whenever this changes. */
	readonly refresh?: Accessor<unknown>;
	/** Wall clock (ms); default `Date.now`. */
	readonly now?: () => number;
	readonly initial?: JobsNavigation;
	onLeave?(state: JobsNavigation): void;
}

const STATUS_LABEL = {
	running: "overlays.jobs_panel.jobs_panel_running",
	completed: "overlays.jobs_panel.jobs_panel_done",
	failed: "overlays.jobs_panel.jobs_panel_failed",
	cancelled: "overlays.jobs_panel.jobs_panel_cancelled",
} as const;

const STATUS_TONE: Record<JobsPanelJob["status"], TspTone> = {
	running: "pending",
	completed: "success",
	failed: "error",
	cancelled: "muted",
};

const STATUS_GLYPH: Record<JobsPanelJob["status"], TspSpan> = {
	running: { t: "●", fx: "pulse" },
	completed: { t: "✓" },
	failed: { t: "✕" },
	cancelled: { t: "⊘" },
};

const TYPE_ICON: Record<string, string> = { bash: "bash", task: "agent" };

/** Lines of the command shown before Expand. */
const COMMAND_PREVIEW_LINES = 6;
const SOURCE_ACT = "source:";
/** Key of the job list; its events arrive at this keypath. */
const LIST_KEY = "jobs";
const STEP_ACT = "select:";

/** How long the job ran (running: so far). */
function jobAge(job: JobsPanelJob, now: number): number {
	return Math.max(0, (job.status === "running" ? now : (job.endTime ?? now)) - job.startTime);
}

function jobTitle(job: JobsPanelJob): string {
	return shortenEmbeddedPaths(sanitizeText(job.intent ?? job.label).replace(/\s+/g, " "));
}

/** The flattened tree, with the held selection kept where it was. */
interface JobsView {
	readonly rows: readonly { job: JobsPanelJob; depth: number }[];
	readonly running: number;
	readonly recent: number;
}

/** Tern's sheet: a large centered one titled Background jobs. */
export const JOBS_SHEET: SheetAttributes = {
	role: "omp.overlay.jobs",
	size: "lg",
	anchor: "center",
	get head() {
		return [
			{ t: t("overlays.jobs_panel.jobs_panel_title") },
			{ t: uiProvenanceSuffix("features", "jobs-panel"), s: provenanceColor(uiProvenance("features", "jobs-panel")) },
		];
	},
};

/** The jobs sheet. */
export function JobsPanel(props: JobsPanelProps): JSXNode {
	const { source } = props;
	const now = props.now ?? Date.now;
	const selectedId = signal<string | undefined>(props.initial?.selected ?? props.selected);
	let held: { job: JobsPanelJob; detail?: JobsPanelDetail; agents: readonly JobTreeAgent[] } | undefined;
	const field = new MenuSearchField();
	if (props.initial) field.restoreNavigation(props.initial.search);
	const keys = new MenuKeyReader();
	const search = signal(field.navigationSnapshot());
	const query = signal(field.query);
	const help = signal(false);
	const outputFocus = signal(props.initial?.outputFocus ?? false);
	const listTop = signal<number | undefined>(props.initial?.listTop);
	const outputTop = signal<number | undefined>(props.initial?.outputTop);
	const listScroll = signal<ScrollRequest | undefined>(undefined);
	const outputScroll = signal<ScrollRequest | undefined>(undefined);
	const stepsRevision = signal(0);
	const sameJob = (a: JobsPanelJob, b: JobsPanelJob) => a.id === b.id && a.startTime === b.startTime && a.ownerId === b.ownerId;
	let stepOwner: { job: JobsPanelJob; steps: ShellSteps } | undefined;
	const stepsOf = (job: JobsPanelJob) => {
		if (!stepOwner || !sameJob(stepOwner.job, job)) stepOwner = { job, steps: new ShellSteps() };
		return stepOwner.steps;
	};
	const preferences = signal<ShellVizPreferences>(defaultShellVizPreferences());

	const snapshot = computed(() => {
		props.refresh?.();
		return { jobs: source.load(), now: now() };
	});

	const view = computed((): JobsView => {
		const { jobs } = snapshot();
		const selected = selectedId();
		const { running } = jobs;
		let { recent, agents = [] } = jobs;
		if (held && held.job.status !== "running" && !running.some(job => job.id === held?.job.id) && !recent.some(job => job.id === held?.job.id)) {
			recent = [...recent, held.job];
			const known = new Set(agents.map(agent => agent.id));
			agents = [...agents, ...held.agents.filter(agent => !known.has(agent.id))];
		}
		const all = [...running, ...recent];
		const text = query();
		const pattern = compileMenuRegex(text)?.regex;
		const label = (job: JobsPanelJob) => `${job.label} ${job.id} ${job.type} ${job.status}`;
		const filtered = pattern ? all.filter(job => pattern.test(label(job))) : text.trim() ? fuzzyFilter(all, text, label) : all;
		const tree = buildJobTree(filtered, agents, jobs.rootId);
		const rows: { job: JobsPanelJob; depth: number }[] = [];
		for (const row of tree) if (row.kind === "job") rows.push({ job: row.job, depth: row.depth });
		const job = rows.find(row => row.job.id === selected)?.job ?? rows[0]?.job;
		if (!job) held = undefined;
		else if (held?.job !== job) held = { job, agents, detail: held && sameJob(held.job, job) ? held.detail : undefined };
		return { rows, running: running.length, recent: recent.length };
	});

	const selectedJob = computed(() => {
		const rows = view().rows;
		return rows.find(row => row.job.id === selectedId())?.job ?? rows[0]?.job;
	});
	const detail = computed(() => {
		snapshot();
		const job = selectedJob();
		if (!job) return undefined;
		const result = source.inspect(job.id);
		if (held?.job.id !== job.id) return result;
		if (result) held.detail = result;
		return held.detail;
	});

	const select = (id: string | undefined): void => {
		if (id === undefined || id === selectedId()) return;
		if (!view().rows.some(row => row.job.id === id)) return;
		listTop.set(undefined);
		outputTop.set(undefined);
		selectedId.set(id);
	};

	const move = (delta: number): void => {
		const rows = view().rows;
		const at = rows.findIndex(row => row.job === selectedJob());
		const next = rows[Math.max(0, Math.min(rows.length - 1, at + delta))];
		select(next?.job.id);
	};

	const owned = (job: JobsPanelJob) => job.ownerId === undefined || job.ownerId === snapshot().jobs.rootId;
	const cancellable = (job: JobsPanelJob) => job.status === "running" && source.cancel !== undefined && owned(job);
	const cancel = (): void => {
		const job = selectedJob();
		if (!job || !cancellable(job)) return;
		const live = source.load();
		if (live.running.some(row => row.id === job.id && row.status === "running" && row.startTime === job.startTime && row.ownerId === job.ownerId && (row.ownerId === undefined || row.ownerId === live.rootId))) source.cancel?.(job.id);
	};

	const onAction = (act: string, event: { readonly key: string; readonly value?: unknown }): void => {
		// The step view's controls arrive as `shell-viz` actions carrying the control's action.
		if (act === "shell-viz" && typeof event.value === "string") act = event.value;
		if (act === "close") source.close();
		else if (act === "cancel") cancel();
		else if (act === "follow" || act.startsWith(SOURCE_ACT) || act.startsWith(STEP_ACT)) {
			const job = selectedJob();
			if (!job) return;
			const steps = stepsOf(job);
			if (act === "follow") steps.follow();
			else if (act.startsWith(SOURCE_ACT)) steps.pick(act.slice(SOURCE_ACT.length));
			else steps.select(act.slice(STEP_ACT.length));
			outputTop.set(undefined);
			stepsRevision.set(stepsRevision.peek() + 1);
		} else preferences.set(changePreferences(preferences(), act));
	};

	const listRows = () => Math.max(1, Math.min(12, Math.floor(((process.stdout.rows || 24) - 6) / 2)));
	const currentTop = () => Math.max(0, Math.min(view().rows.length - listRows(), listTop() ?? view().rows.findIndex(row => row.job === selectedJob()) - Math.floor(listRows() / 2)));
	const syncSearch = () => {
		search.set(field.navigationSnapshot());
		if (query() === field.query) return;
		query.set(field.query);
		listTop.set(undefined);
		outputTop.set(undefined);
		selectedId.set(selectedJob()?.id);
	};
	const status = () => {
		const state = search();
		if (state.focused || state.value) return compileMenuRegex(state.value)?.error ?? `/ ${state.value}`;
		if (help()) return t("overlays.jobs_panel.jobs_panel_controls", { value: source.cancel ? t("overlays.jobs_panel.jobs_panel_cancel_hint") : "" });
		return outputFocus() ? "Output · Tab list · ? help" : "List · / search · ? help";
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (!help() && field.handle(key)) {
			keys.reset();
			syncSearch();
			return true;
		}
		if (help() || key.text === "?") {
			keys.reset();
			if (key.text === "?" || matchesSelectCancel(key)) help.set(!help());
			return true;
		}
		const action = keys.read(key);
		if (!action || action === "pending") {
			if (key.id === "x") cancel();
			return key.id === "x" || action === "pending";
		}
		if (action.kind === "cancel") source.close();
		else if (action.kind === "search") {
			outputFocus.set(false);
			field.focus();
			syncSearch();
		} else if (action.kind === "context") outputFocus.set(!outputFocus());
		else if (action.kind === "horizontal") outputFocus.set(action.delta > 0);
		else if (action.kind === "confirm" || action.kind === "toggle") outputFocus.set(true);
		else if (outputFocus()) {
			const by = menuScrollBy(action);
			if (by) outputScroll.set({ by, n: (outputScroll()?.n ?? 0) + 1 });
			const last = Math.max(0, (shown()?.text ?? "").trimEnd().split("\n").length - 8);
			if (action.kind === "boundary") outputTop.set(action.edge === "first" ? 0 : undefined);
			else {
				const step = action.kind === "page" ? 8 : action.kind === "halfPage" ? 4 : 1;
				outputTop.set(Math.max(0, Math.min(last, (outputTop() ?? last) + step * action.delta)));
			}
		} else if (action.kind === "scroll") {
			const by = menuScrollBy(action);
			if (by) listScroll.set({ by, n: (listScroll()?.n ?? 0) + 1 });
			listTop.set(Math.max(0, Math.min(view().rows.length - listRows(), currentTop() + action.delta)));
		} else if (action.kind === "boundary") select(view().rows.at(action.edge === "first" ? 0 : -1)?.job.id);
		else move(action.delta * (action.kind === "page" ? listRows() : action.kind === "halfPage" ? Math.max(1, Math.floor(listRows() / 2)) : 1));
		return true;
	};

	const term = computed((): JobsSheetTerm => {
		const { now: at } = snapshot();
		const { rows, running } = view();
		const selected = selectedJob();
		const termRows = rows.map(({ job, depth }): JobsTermRow => ({
			status: job.status,
			type: job.type,
			age: formatDuration(jobAge(job, at)),
			label: job.agentId !== undefined && job.intent ? `${sanitizeText(job.agentId)}: ${jobTitle(job)}` : jobTitle(job),
			depth,
		}));
		return {
			role: "omp.jobs.sheet",
			running,
			rows: termRows,
			selected: rows.findIndex(row => row.job === selected),
			status: status(), listTop: currentTop(), listRows: listRows(), outputTop: outputTop(),
			detail: selected ? termDetail(selected, detail(), shown()) : undefined,
		};
	});

	const shown = computed((): ShellStepView | undefined => {
		stepsRevision();
		const job = selectedJob();
		if (!job) return undefined;
		const data = detail();
		return stepsOf(job).show({
			trace: data?.trace, presentation: stepPresentation(data?.trace, preferences()),
			streams: data?.streams ?? [], output: data?.output ?? "", outputModified: data?.outputModified,
			settled: job.status !== "running", now: snapshot().now,
		});
	});
	onCleanup(() => props.onLeave?.({
		selected: held?.job.id ?? selectedId.peek(), search: field.navigationSnapshot(),
		outputFocus: outputFocus.peek(), listTop: listTop.peek(), outputTop: outputTop.peek(),
	}));

	return (
		<col
			term={term}
			onKey={onKey}
			onAction={onAction}
			onSelect={(item, event) => {
				if (event.key.endsWith(LIST_KEY) && view().rows.some(row => row.job.id === item)) {
					field.acceptPreview();
					syncSearch();
					select(item);
					outputFocus.set(false);
				}
			}}
			onActivate={(item, event) => {
				if (event.key.endsWith(LIST_KEY) && view().rows.some(row => row.job.id === item)) {
					field.acceptPreview();
					syncSearch();
					select(item);
					outputFocus.set(true);
				}
			}}
		>
			<text key="navigation" text={status} wrap="word" />
			{() =>
				view().rows.length === 0 ? (
					<col key="empty" role="omp.jobs.empty" align="center">
						<icon name="jobs" />
						<text role="omp.jobs.empty.title" text={query() ? t("overlays.jobs_panel.jobs_panel_no_matches") : t("overlays.jobs_panel.jobs_panel_empty")} />
						<text
							role="omp.jobs.empty.note"
							text={t("overlays.jobs_panel.jobs_panel_empty_note")}
							wrap="word"
						/>
					</col>
				) : (
					<row key="split" role="omp.jobs.split">
						<col key="master" role="omp.jobs.master">
							<list
								key={LIST_KEY}
								scroll={listScroll}
								selected={() => selectedJob()?.id}
								max={{ lines: 12 }}
								actions={{ click: "select", dblclick: "activate" }}
							>
								{() =>
									view().rows.map(({ job, depth }) => <JobItem job={job} depth={depth} now={snapshot().now} />)
								}
							</list>
						</col>
						{() => {
							const job = selectedJob();
							const output = shown();
							if (!job || !output) return null;
							return (
								<JobDetail
									job={job}
									detail={detail()}
									now={snapshot().now}
									cancellable={cancellable(job)}
									shown={output}
									preferences={preferences()}
									scroll={outputScroll()} follow={outputTop() === undefined}
								/>
							);
						}}
					</row>
				)
			}
			<row key="actions" role="omp.actions" gap="sm" align="center">
				{() =>
					view().rows.length > 0 && (
						<text
							key="summary"
							role="omp.jobs.summary"
							text={`${view().running} running · ${view().recent} recent`}
							wrap="none"
						/>
					)
				}
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}

function JobItem(props: { job: JobsPanelJob; depth: number; now: number }): JSXNode {
	const { job, depth } = props;
	const age = formatDuration(jobAge(job, props.now));
	const title = jobTitle(job);
	const state = job.status === "completed" ? "done" : job.status;
	const label: TspSpan[] = [];
	if (depth > 0) label.push({ t: `${"   ".repeat(depth - 1)}└─ `, s: "mono dim" });
	if (job.agentId !== undefined) label.push({ t: `${job.agentId} `, s: "strong" }, { t: title });
	else label.push({ t: title, s: "mono" });
	const tooltip = [
		title,
		job.caption,
		job.intent !== undefined && job.intent !== job.label ? job.label : undefined,
		`${t(STATUS_LABEL[job.status])} · ${job.type} · ${job.id}`,
	].filter(line => line !== undefined);
	return (
		<item
			key={job.id}
			icon={TYPE_ICON[job.type] ?? "jobs"}
			label={label}
			value={[{ t: age, s: "mono" }]}
			tone={STATUS_TONE[job.status]}
			aria={`${title}, ${state}, ${age}`}
			title={tooltip.join("\n")}
		/>
	);
}

/** Facts of the selected job as a `kv` row. */
function jobFacts(job: JobsPanelJob, detail: JobsPanelDetail | undefined): TspKvProps["items"] {
	const items: TspKvProps["items"][number][] = [];
	if (job.agentId !== undefined) items.push({ k: "Agent", v: [{ t: job.agentId, s: "mono" }] });
	if (detail?.cwd) items.push({ k: "Directory", v: [{ t: detail.cwd, s: "path" }] });
	if (detail && detail.pids.length > 0) items.push({ k: "PIDs", v: [{ t: detail.pids.join(", "), s: "num" }] });
	if (detail?.exitCode !== undefined)
		items.push({
			k: "Exit code",
			v: [{ t: String(detail.exitCode), s: detail.exitCode === 0 ? "success" : "error" }],
		});
	if (detail?.artifactId) items.push({ k: "Full output", v: [{ t: `local://${detail.artifactId}.log`, s: "mono" }] });
	return items;
}

/** A trace snapshot's restored visualization, once read (null: the engine rejected it). */
const kVisualization = Symbol("jobs.visualization");

interface VisualizedTrace extends ShellTrace {
	[kVisualization]?: ShellVisualization | null;
}

/** The command as its shell steps (a traced run); undefined without a trace or when the engine rejects it. */
function stepPresentation(
	trace: ShellTrace | undefined,
	preferences: ShellVizPreferences,
): ShellVizPresentation | undefined {
	if (!trace) return undefined;
	const held = trace as VisualizedTrace;
	let visualization = held[kVisualization];
	if (visualization === undefined) {
		try {
			visualization = new ShellVisualization(JSON.stringify(trace));
		} catch {
			visualization = null;
		}
		held[kVisualization] = visualization;
	}
	return visualization ? readShellPresentation(visualization, preferences, trace) : undefined;
}

const SHELL_LAYERS: readonly ShellVizLayer[] = ["color", "inline", "idioms", "effects", "unwrap"];

/** `preferences` after a step view control (`view:raw`, `layer:color`, `split`); unchanged for anything else. */
function changePreferences(preferences: ShellVizPreferences, act: string): ShellVizPreferences {
	if (act === "view:raw" || act === "view:pseudo") return { ...preferences, view: act.slice(5) as "raw" | "pseudo" };
	if (act === "split") return { ...preferences, split: !preferences.split };
	const layer = SHELL_LAYERS.find(name => act === `layer:${name}`);
	if (layer) return { ...preferences, layers: { ...preferences.layers, [layer]: !preferences.layers[layer] } };
	return preferences;
}

function JobDetail(props: {
	job: JobsPanelJob;
	detail: JobsPanelDetail | undefined;
	now: number;
	cancellable: boolean;
	shown: ShellStepView;
	preferences: ShellVizPreferences;
	scroll?: ScrollRequest;
	follow: boolean;
}): JSXNode {
	const { job, detail, shown } = props;
	const running = job.status === "running";
	const age = Math.round(jobAge(job, props.now));
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	const facts = jobFacts(job, detail);
	const presentation = stepPresentation(detail?.trace, props.preferences);
	return (
		<col key={stableKey(job.id)} role="omp.jobs.detail">
			<row role="omp.jobs.status" gap="sm" align="center">
				<text
					role="omp.jobs.state"
					spans={[STATUS_GLYPH[job.status], { t: ` ${t(STATUS_LABEL[job.status])}` }]}
					tone={STATUS_TONE[job.status]}
					wrap="none"
				/>
				<elapsed
					role="omp.jobs.age"
					age={age}
					format="short"
					title={running ? "Running for" : "Ran for"}
					stopped={running ? undefined : age}
				/>
				<text role="omp.jobs.id" spans={[{ t: `${job.type} · ${job.id}`, s: "mono" }]} wrap="none" truncate="end" />
				<spacer grow={1} />
				{running && props.cancellable && (
					<ActionButton id="cancel" label={t("overlays.jobs_panel.jobs_panel_cancel_job")} title={`${t("overlays.jobs_panel.jobs_panel_cancel_job")}  x`} tone="error" keys={["x"]} />
				)}
			</row>
			{job.type === "task" && (
				<col key="about" role="omp.jobs.about" gap="xs">
					<text role="omp.jobs.title" text={jobTitle(job)} title={jobTitle(job)} wrap="word" />
					{job.caption && (
						<text
							role="omp.jobs.caption"
							spans={[{ t: job.caption, s: "muted" }]}
							title={job.caption}
							wrap="word"
						/>
					)}
				</col>
			)}
			{presentation ? (
				<shell
					key="command"
					role="omp.jobs.command"
					presentation={presentation}
					lang="bash"
					preview={{ lines: COMMAND_PREVIEW_LINES }}
					steps
					focus={shown.focus}
				/>
			) : (
				command !== undefined && (
					<code
						role="omp.jobs.command"
						text={command}
						lang="bash"
						wrap
						preview={{ lines: COMMAND_PREVIEW_LINES }}
					/>
				)
			)}
			{facts.length > 0 && <kv role="omp.jobs.facts" layout="inline" items={facts} />}
			{detail?.widget && (
				<col key="widget" role="omp.jobs.widget">
					<JobWidget view={detail.widget} />
				</col>
			)}
			<JobOutput shown={shown} running={running} scroll={props.scroll} follow={props.follow} />
		</col>
	);
}

function JobOutput(props: { shown: ShellStepView; running: boolean; scroll?: ScrollRequest; follow: boolean }): JSXNode {
	const { shown, running } = props;
	const source = shown;
	const flowing = source.flowing;
	const menu: TspMenuProps | undefined =
		shown.sources.length > 1
			? {
					text: source.label,
					trigger: "quiet",
					align: "start",
					items: shown.sources.map(entry => ({
						id: `${SOURCE_ACT}${entry.id}`,
						label: entry.label,
						...(entry.detail ? { detail: entry.detail } : {}),
						radio: "source",
						checked: entry.id === source.id,
					})),
				}
			: undefined;
	const note =
		source.text === undefined
			? "Binary data"
			: source.text === ""
				? source.open
					? t("overlays.jobs_panel.jobs_panel_no_output_yet")
					: t("overlays.jobs_panel.jobs_panel_no_output")
				: undefined;
	return (
		<col key="out" role="omp.jobs.out" gap="sm">
			<row key="source" role="omp.jobs.source" gap="sm" align="center">
				{menu ? (
					<menu key="sources" title="Output source" {...menu} />
				) : (
					<text role="omp.jobs.label" text={source.label} />
				)}
				{source.note && shown.pinned && (
					<text
						key="stream"
						role="omp.jobs.stream"
						spans={[{ t: source.note, s: "mono" }]}
						wrap="none"
						truncate="end"
					/>
				)}
				<spacer grow={1} />
				{shown.pinned ? (
					<QuietButton label="Follow live" act="follow" title="Show what the command writes now">
						<row
							key="follow"
							role="omp.btn"
							gap="xs"
							align="center"
							title="Show what the command writes now"
							actions={{ click: "follow" }}
						>
							<text text="Follow live" />
						</row>
					</QuietButton>
				) : (
					running && (
						<text
							key="follow"
							role="omp.jobs.follow"
							text="Following"
							title="Shows what the command writes now; click a step of the command to show its output"
							wrap="none"
							tone={flowing ? "pending" : undefined}
						/>
					)
				)}
			</row>
			{note !== undefined ? (
				<text key="empty" role="omp.jobs.nooutput" text={note} />
			) : (
				<ansi
					key={`text-${stableKey(source.id)}`}
					role="omp.jobs.output"
					text={source.text ?? ""}
					follow={source.open && props.follow} scroll={props.scroll}
					max={{ h: "16lines" }}
				/>
			)}
		</col>
	);
}

/** The selected job's terminal facts. */
function termDetail(
	job: JobsPanelJob,
	detail: JobsPanelDetail | undefined,
	shown: ShellStepView | undefined,
): JobsTermDetail {
	const facts: string[] = [];
	if (detail?.cwd) facts.push(`cwd ${detail.cwd}`);
	if (detail && detail.pids.length > 0) facts.push(`pid ${detail.pids.join(", ")}`);
	if (detail?.exitCode !== undefined) facts.push(`exit ${detail.exitCode}`);
	if (detail?.artifactId) facts.push(`local://${detail.artifactId}.log`);
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	return {
		caption: job.caption ? shortenEmbeddedPaths(sanitizeText(job.caption)) : undefined,
		command: command ? shortenEmbeddedPaths(sanitizeText(command)) : undefined,
		facts: facts.join(" · "),
		widget: detail?.widget,
		output: shown?.text,
	};
}
