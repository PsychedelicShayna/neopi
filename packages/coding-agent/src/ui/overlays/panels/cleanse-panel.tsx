/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `/cleanse` sheet: a run that checks the workspace, repairs what the
 * checkers report with parallel agents, and verifies again.
 *
 * It shows a scrolling log (the latest {@link LOG_LIMIT} entries: plain lines,
 * checker verdicts, agent outcomes), the live area (the current phase,
 * running checkers, the repair head with its lane meter and the running
 * lanes), and the footer: interrupt cancels while running and Escape dismisses once
 * the run ended. {@link CleanseRun} is the board the cleanse command drives.
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatNumber } from "@oh-my-pi/pi-utils";
import { getLocale, t, type Locale } from "@oh-my-pi/pi-utils/i18n";
import { toolIntentLabel, type TspSpan, type TspTone } from "@oh-my-pi/pi-wire";
import { sanitizeDisplaySingleLine, sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import type {
	CleanseAgentOutcome,
	CleanseAssignment,
	CleanseCheckerDescriptor,
	CleanseCheckResult,
	CleanseStatusBoard,
} from "../../../modes/view-model/apps/cleanse-board";
import type { AgentProgress } from "../../../task/task-details";
import "../../styles/panels/cleanse-panel";
import { Hints } from "./common";
import { matchesAppInterrupt } from "../../../config/keybindings/matchers";
import { interruptKbd, kbdOf } from "../../keys/hints";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import { nativeSupports } from "@oh-my-pi/pi-tui";

/** Log entries kept on screen. */
export const LOG_LIMIT = 14;

/** A content-derived key, stable for one identity across renders. */
function stableKey(identity: string): string {
	return Bun.hash(identity).toString(36);
}

/** Duration as `850ms` / `1.2s` / `1m 5s`. */
function shortDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const s = Math.floor(ms / 1000);
	return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** One entry of a run's log. */
export interface CleanseLogEntry {
	readonly id: number;
	readonly spans: TspSpan[];
	readonly role?: string;
	readonly tone?: TspTone;
	/** A plain line (a `text` prop rather than spans). */
	readonly plain?: string;
}

interface RunningChecker {
	readonly id: string;
	readonly label: string;
	readonly startedAt: number;
}

interface Lane {
	readonly name: string;
	readonly assignment: CleanseAssignment;
	readonly startedAt: number;
	progress?: AgentProgress;
	tokens: number;
	cost: number;
}

interface RepairState {
	readonly startedAt: number;
	readonly lanes: Lane[];
	finished: number;
	tokens: number;
	cost: number;
}

/** How a run ended. */
export type CleanseEnding = "clean" | "unresolved" | "unsupported" | "cancelled";

const ENDINGS: Readonly<Record<CleanseEnding | "error", { readonly tone: TspTone; readonly label: string }>> = {
	clean: { tone: "success", label: "Clean" },
	unresolved: { tone: "warning", label: "Diagnostics remain" },
	unsupported: { tone: "warning", label: "No runnable checker" },
	cancelled: { tone: "warning", label: "Cancelled" },
	error: { tone: "error", label: "Error" },
};

/** The files of an assignment as a lane names them: the first, `+N` more. */
function assignmentLabel(assignment: CleanseAssignment): string {
	const groups = assignment.groups;
	const first = groups[0]?.file ?? t("cli.commands.cleanse.project");
	return groups.length > 1 ? `${first} +${groups.length - 1}` : first;
}

export function checkerVerdict(count: number, locale: Locale = getLocale()): string {
	if (count === 0) return t(locale, "cli.commands.cleanse.clean");
	return t(locale, count === 1 ? "cli.commands.cleanse.issue.one" : "cli.commands.cleanse.issue.many", { count });
}

function toolUsage(count: number): string {
	return t(count === 1 ? "cli.commands.cleanse.tools.one" : "cli.commands.cleanse.tools.many", { count });
}

function tokenCount(count: number): string {
	return t("cli.commands.cleanse.tokens", { count: formatNumber(count) });
}

/** The live state of one cleanse run: the board the cleanse command drives. */
export class CleanseRun implements CleanseStatusBoard {
	readonly interactive = true;
	readonly log$ = signal<readonly CleanseLogEntry[]>([]);
	readonly phase$ = signal<string | undefined>(undefined);
	readonly checkers$ = signal<readonly RunningChecker[]>([]);
	readonly repair$ = signal<RepairState | undefined>(undefined);
	readonly ending$ = signal<CleanseEnding | "error" | undefined>(undefined);
	readonly error$ = signal("");
	#nextLog = 0;
	#closed = false;

	constructor(readonly now: () => number = Date.now) {}

	#push(entry: Omit<CleanseLogEntry, "id">): void {
		const next = [...this.log$(), { ...entry, id: this.#nextLog++ }];
		this.log$.set(next.slice(-LOG_LIMIT));
	}
	#touchRepair(): void {
		const repair = this.repair$();
		if (repair) this.repair$.set({ ...repair });
	}

	log(text: string): void {
		if (!this.#closed) this.#push({ spans: [], plain: sanitizeDisplayText(text) });
	}
	logError(text: string): void {
		if (!this.#closed) this.#push({ spans: [{ s: "error", t: sanitizeDisplayText(text) }] });
	}
	phase(text: string | undefined): void {
		if (!this.#closed) this.phase$.set(text);
	}
	checkerStarted(checker: CleanseCheckerDescriptor): void {
		if (this.#closed) return;
		this.checkers$.set([...this.checkers$(), { id: checker.id, label: checker.label, startedAt: this.now() }]);
	}
	checkerFinished(check: CleanseCheckResult, durationMs: number): void {
		if (this.#closed) return;
		this.checkers$.set(this.checkers$().filter(checker => checker.id !== check.id));
		const issues = check.diagnostics.length;
		const tone = issues ? "warning" : "success";
		const verdict: TspSpan[] = [
			{ s: tone, t: issues ? "● " : "✓ " },
			{ t: `${check.label} ` },
			{ s: tone, t: checkerVerdict(issues) },
		];
		verdict.push({ s: "dim", t: ` · ${shortDuration(durationMs)}` });
		this.#push({ spans: verdict, role: "omp.cleanse.verdict" });
	}
	repairFinished(): void {
		if (!this.#closed) this.repair$.set(undefined);
	}
	agentStarted(name: string, assignment: CleanseAssignment): void {
		if (this.#closed) return;
		const repair = this.repair$() ?? { startedAt: this.now(), lanes: [], finished: 0, tokens: 0, cost: 0 };
		repair.lanes.push({ name, assignment, startedAt: this.now(), tokens: 0, cost: 0 });
		this.repair$.set({ ...repair });
	}
	agentProgress(name: string, progress: AgentProgress): void {
		const lane = this.repair$()?.lanes.find(l => l.name === name);
		if (!lane || this.#closed) return;
		lane.progress = progress;
		lane.tokens = progress.tokens;
		lane.cost = progress.cost;
		this.#touchRepair();
	}
	agentFinished(outcome: CleanseAgentOutcome, assignment: CleanseAssignment): void {
		if (this.#closed) return;
		const repair = this.repair$();
		const lane = repair?.lanes.find(l => l.name === outcome.name);
		const files = assignmentLabel(assignment);
		if (repair && lane) {
			repair.lanes.splice(repair.lanes.indexOf(lane), 1);
			repair.finished++;
			repair.tokens += lane.tokens;
			repair.cost += lane.cost;
			this.#touchRepair();
		}
		if (outcome.success) {
			const facts = [
				...(lane?.progress?.toolCount ? [toolUsage(lane.progress.toolCount)] : []),
				...(lane?.tokens ? [tokenCount(lane.tokens)] : []),
				shortDuration(this.now() - (lane?.startedAt ?? this.now())),
			];
			this.#push({
				role: "omp.cleanse.outcome",
				spans: [
					{ s: "success", t: "✓ " },
					{ t: `${outcome.name} ` },
					{ s: "path", t: files },
					{ s: "dim", t: ` · ${facts.join(" · ")}` },
				],
			});
		} else {
			const error = sanitizeDisplaySingleLine(outcome.error ?? t("cli.commands.cleanse.subagent_failed"))
				.replace(/\s+/g, " ")
				.trim();
			this.#push({
				role: "omp.cleanse.outcome",
				tone: "error",
				spans: [
					{ s: "error", t: "✗ " },
					{ t: `${outcome.name} ` },
					{ s: "path", t: files },
					{ s: "error", t: ` ${error}` },
				],
			});
		}
	}
	/** The run ended. */
	finish(ending: CleanseEnding): void {
		if (this.#closed) return;
		this.phase$.set(undefined);
		this.checkers$.set([]);
		this.repair$.set(undefined);
		this.ending$.set(ending);
	}
	markError(message: string): void {
		if (this.#closed) return;
		this.phase$.set(undefined);
		this.checkers$.set([]);
		this.repair$.set(undefined);
		this.error$.set(sanitizeDisplayText(message));
		this.ending$.set("error");
	}
	/** Freeze the sheet: later updates are ignored. */
	close(): void {
		this.#closed = true;
	}
}

function RepairHead(props: { readonly repair: RepairState; readonly now: number }): JSXNode {
	const { repair } = props;
	const total = repair.finished + repair.lanes.length;
	const facts: string[] = [];
	let tokens = repair.tokens;
	let cost = repair.cost;
	for (const lane of repair.lanes) {
		tokens += lane.tokens;
		cost += lane.cost;
	}
	if (repair.lanes.length) facts.push(t("cli.commands.cleanse.running", { count: repair.lanes.length }));
	if (tokens > 0) facts.push(tokenCount(tokens));
	if (cost > 0) facts.push(`$${cost.toFixed(cost >= 0.095 ? 2 : 3)}`);
	const progress = `${repair.finished}/${total}`;
	const label = t("cli.commands.cleanse.lanes", { progress });
	const value = total > 0 ? repair.finished / total : 0;
	return (
		<row key="repair" role="omp.cleanse.head" align="center" gap="sm">
			<spinner tone="accent" label={t("cli.commands.cleanse.repairing")} />
			{nativeRendering() && !nativeSupports("meter") ? (
				<progress value={value} label={label} />
			) : (
				<meter
					role="omp.cleanse.meter"
					style="bar"
					size="md"
					value={value}
					term={{ progress }}
					label={label}
					title={t("cli.commands.cleanse.lanes_finished", { done: repair.finished, total })}
				/>
			)}
			{facts.length > 0 && <text spans={[{ s: "muted", t: facts.join(" · ") }]} />}
			<elapsed format="short" age={props.now - repair.startedAt} />
		</row>
	);
}

/** One log entry of a run: a plain line, a checker verdict or an agent outcome. */
export function CleanseLogLine(props: { readonly entry: CleanseLogEntry }): JSXNode {
	const entry = props.entry;
	return entry.plain !== undefined ? (
		<text key={`log-${entry.id}`} wrap="word" text={entry.plain} />
	) : (
		<text key={`log-${entry.id}`} role={entry.role} tone={entry.tone} wrap="word" spans={entry.spans} />
	);
}

function repairLane(lane: Lane, now: number): JSXNode {
	const name = lane.name.replace(/^Cleanse/, "") || lane.name;
	const task = assignmentLabel(lane.assignment);
	const progress = lane.progress;
	const retry = progress?.retryState;
	const intent = sanitizeDisplaySingleLine(toolIntentLabel(progress?.lastIntent ?? ""))
		.replace(/\s+/g, " ")
		.trim();
	const args = sanitizeDisplaySingleLine(progress?.currentToolArgs ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (nativeRendering() && !nativeSupports("agent"))
		return (
			<text
				key={`agent-${stableKey(lane.name)}`}
				text={[name, task, progress?.currentTool, intent || args].filter(Boolean).join(" · ")}
				wrap="word"
			/>
		);
	return (
		<agent
			key={`agent-${stableKey(lane.name)}`}
			role="omp.cleanse.lane"
			name={name}
			status={progress?.status === "pending" ? "pending" : "running"}
			model={progress?.resolvedModel}
			task={[{ s: "path", t: task }]}
			term={{ started: !!progress, intent, args }}
			tool={
				progress?.currentTool
					? {
							name: progress.currentTool,
							intent: (progress.lastIntent === undefined ? args : intent) || undefined,
							age: progress.currentToolStartMs ? Math.max(0, now - progress.currentToolStartMs) : undefined,
						}
					: null
			}
			retry={
				retry
					? {
							attempt: retry.attempt,
							max: retry.maxAttempts,
							age: Math.max(0, now - retry.startedAtMs),
							delay: retry.delayMs,
							error: retry.errorMessage,
						}
					: null
			}
			stats={{
				tools: progress?.toolCount || undefined,
				tokens: lane.tokens || undefined,
				cost: lane.cost > 0 ? lane.cost : undefined,
				age: now - lane.startedAt,
			}}
		/>
	);
}

/** The run's live area: the phase, running checkers, the repair head and its lanes; nothing while idle. */
export function CleanseLive(props: { readonly run: CleanseRun }): JSXNode {
	const { run } = props;
	return () => {
		const phase = run.phase$();
		const checkers = run.checkers$();
		const repair = run.repair$();
		if (phase === undefined && checkers.length === 0 && !repair) return null;
		const now = run.now();
		return (
			<col key="live" role="omp.cleanse.live" gap="sm">
				{phase !== undefined && <spinner key="phase" tone="warning" label={phase} />}
				{checkers.map(checker => (
					<row key={`checker-${stableKey(checker.id)}`} gap="sm">
						<spinner tone="warning" label={checker.label} />
						<elapsed format="short" age={now - checker.startedAt} />
					</row>
				))}
				{repair && <RepairHead repair={repair} now={now} />}
				{repair && (
					<col key="lanes" role="omp.cleanse.lanes" gap="sm">
						{repair.lanes.map(lane => repairLane(lane, now))}
					</col>
				)}
			</col>
		);
	};
}

export interface CleansePanelProps {
	readonly run: CleanseRun;
	/** The user's request (absent for checker-discovery runs). */
	readonly request?: string;
	/** Interrupt while running. */
	onCancel?(): void;
	/** Escape once ended. */
	onDismiss?(): void;
}

export function CleansePanel(props: CleansePanelProps): JSXNode {
	const { run } = props;
	const request = props.request === undefined ? undefined : sanitizeDisplayText(props.request);
	const head: TspSpan[] = [{ s: "accent", t: "/cleanse" }];
	if (request) head.push({ t: ` ${request}` });
	const ending = () => {
		const end = run.ending$();
		return end ? ENDINGS[end] : undefined;
	};
	return (
		<col
			role="omp.overlay.cleanse"
			gap="sm"
			tone={() => ending()?.tone}
			term={{ title: `/cleanse${request?.trim() ? ` ${request.replace(/\s+/g, " ").trim()}` : ""}` }}
			onKey={key => {
				if (key.kind === "release") return false;
				if (run.ending$()) {
					if (!getKeybindings().matches(key, "app.navigation.dismiss")) return false;
					props.onDismiss?.();
				} else {
					if (!matchesAppInterrupt(key)) return false;
					props.onCancel?.();
				}
				return true;
			}}
		>
			<row key="head" role="omp.sheet.head" align="center" gap="sm">
				{() => !run.ending$() && <spinner />}
				<text lines={1} truncate="end" spans={head} />
			</row>
			{() =>
				run.log$().length > 0 && (
					<col key="log">
						{run.log$().map(entry => (
							<CleanseLogLine entry={entry} />
						))}
					</col>
				)
			}
			{() => !run.ending$() && <CleanseLive run={run} />}
			{() => run.ending$() === "error" && <text key="error" wrap="word" spans={[{ s: "error", t: run.error$() }]} />}
			{() => {
				const end = ending();
				if (!end)
					return (
						<Hints
							nodeKey="footer"
							hints={[{ keys: interruptKbd(), label: t("overlays.cleanse_panel.cancel_cleanse") }]}
						/>
					);
				const [dismiss] = getKeybindings().keysFor("app.navigation.dismiss");
				return (
					<row key="footer" align="center" gap="md" wrap>
						<text
							spans={[{ s: end.tone, t: `${currentTheme().symbols.symbol(`status.${end.tone}`)} ${end.label}` }]}
						/>
						<Hints hints={[{ keys: interruptKbd(), label: "dismiss" }]} />
					</row>
				);
			}}
		</col>
	);
}
