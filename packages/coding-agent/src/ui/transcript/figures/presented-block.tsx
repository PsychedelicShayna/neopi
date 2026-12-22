/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A transcript block (a message or an event) drawn the way the extension
 * transcript presenters ask: in full (its own face), as one compact tool row
 * (omp's summary, or the presenter's label and rows), or not at all.
 *
 * The compact form is an inline, collapsed `tool` node: a face that is
 * itself a `tool` lends its props and body to it; any other face becomes its
 * body. A block the user expanded is always drawn in full; hidden tool
 * activity hides the compact row.
 *
 * Terminal look of the compact row: `src/ui/styles/figures/presented.ts`.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { computed, type JSXNode, type Reactive, read, resolveChildren, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import type { TspSpan, TspText, TspToolProps } from "@oh-my-pi/pi-wire";
import type { LateDiagnosticsFile } from "../../../session/transcript/late-diagnostics-message";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	type AsyncNotifyDetails,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
} from "../../../session/transcript/messages";
import type { AsyncResultDetails, LaunchCompletionDetails } from "../messages/async-cards";
import type { TranscriptBlock, TranscriptPresentation } from "../../../extensibility/extensions/render-types";

/** What a compact row says about a block. */
export interface PresentedFacts {
	readonly name: string;
	readonly title: string;
	/** Role of the compact tool node (the block's own look family). */
	readonly severity?: "error" | "warning" | "success" | "info";
	readonly role?: string;
	/** What the block is about, one line (the native row's target). */
	readonly target?: string;
	/** The terminal row's summary (after the status glyph). */
	readonly summary: readonly TspSpan[];
}

/** Roles a compact presented row can carry (each has the compact terminal look). */
export const PRESENTED_ROLES = [
	"omp.presented",
	"omp.notice.ttsr",
	"omp.notice.todo",
	"omp.advisor",
	"omp.skill",
	"omp.diagnostics.late",
	"omp.activity",
	"omp.notice.async",
] as const;

/** Terminal facts of a compact presented row. */
export type PresentedTerm = {
	readonly role: "omp.presented";
	readonly severity?: PresentedFacts["severity"];
	/** The summary row (omp's), or undefined when the presenter gave a label. */
	readonly summary?: readonly TspSpan[];
};

function oneLine(text: string): string {
	return sanitizeText(stripEscapes(text)).replace(/\s+/g, " ").trim();
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Title and target of a compact row: the title bold, the target muted. */
function titled(title: string, target: string | undefined): TspSpan[] {
	return target
		? [
				{ t: title, s: "toolTitle strong" },
				{ t: ` ${target}`, s: "muted" },
			]
		: [{ t: title, s: "toolTitle strong" }];
}

/** A run's compact row: the command in its mode color, then a failing exit code. */
function runFacts(
	name: string,
	title: string,
	mode: string,
	prompt: string,
	code: string,
	exit: number | undefined,
	cancelled?: boolean,
): PresentedFacts {
	// A recorded command may carry control sequences (a terminal title, a bell): never draw them raw.
	const target = oneLine(code.split("\n")[0] ?? "");
	const summary: TspSpan[] = [{ t: `${prompt} ${target}`, s: `${mode} strong` }];
	if (cancelled) summary.push({ t: t("overlays.transcript_presentation.cancelled"), s: "muted" });
	else if (exit !== undefined && exit !== 0)
		summary.push({ t: t("overlays.transcript_presentation.exit_code", { exitCode: String(exit) }), s: "error" });
	return { name, title, target, summary, role: "omp.presented" };
}

/** omp's own compact facts of a block, or undefined for a block type it does not know. */
export function presentedFacts(block: TranscriptBlock): PresentedFacts | undefined {
	if (block.type === "event") {
		const event = block.event;
		if (event.type === "ttsr_triggered") {
			const target = event.rules.map(rule => oneLine(rule.name)).join(", ");
			const title = t("overlays.transcript_presentation.rule");
			return { name: "ttsr", title, role: "omp.notice.ttsr", target, summary: titled(title, target) };
		}
		const open = event.todos.filter(todo => todo.status !== "completed").length;
		const target = t("overlays.transcript_presentation.reminder", {
			countOf: plural(open, "incomplete todo"),
			attempt: String(event.attempt),
			maxAttempts: String(event.maxAttempts),
		});
		const title = t("settings.group.todos");
		return { name: "todo", title, role: "omp.notice.todo", target, summary: titled(title, target) };
	}
	if (block.type !== "message") return undefined;
	const message = block.message;
	if (message.role !== "custom") {
		const bash = message.role === "bashExecution";
		const language = message.role === "evalExecution" ? oneLine(message.language) : undefined;
		return runFacts(
			bash ? "bash" : "eval",
			bash ? "Bash" : language ? `Eval (${language})` : "Python",
			message.excludeFromContext ? "dim" : bash ? "bashMode" : "pythonMode",
			bash ? "$" : language ? `[${language}] >>>` : ">>>",
			bash ? message.command : message.code,
			message.exitCode ?? undefined,
			message.cancelled,
		);
	}
	const details = (message.details ?? {}) as Record<string, unknown>;
	switch (message.customType) {
		case "advisor": {
			const notes = Array.isArray(details.notes) ? (details.notes as { severity?: string }[]) : [];
			const blockers = notes.filter(note => note.severity === "blocker").length;
			const target = [plural(notes.length, "note"), ...(blockers > 0 ? [plural(blockers, "blocker")] : [])].join(
				" · ",
			);
			const title = t("settings.group.advisor");
			return { name: "advisor", title, role: "omp.advisor", target, summary: titled(title, target) };
		}
		case "skill-prompt": {
			const target = oneLine(typeof details.name === "string" ? details.name : "");
			const title = t("overlays.transcript_presentation.skill");
			return { name: "skill", title, role: "omp.skill", target, summary: titled(title, target) };
		}
		case "lsp-late-diagnostic": {
			const files = (message.details as { files?: LateDiagnosticsFile[] } | undefined)?.files ?? [];
			const count = files.reduce((n, file) => n + (file.messages?.length ?? 0), 0);
			const summary = files.flatMap(file => (file.summary ? [oneLine(file.summary)] : [])).join(", ");
			const target =
				t(count === 1 ? "status.tool.diagnostics_one" : "status.tool.diagnostics_many", { count }) +
				(summary ? ` · ${summary}` : "");
			const title = t("overlays.transcript_presentation.late_diagnostics");
			return {
				name: "diagnostics",
				title,
				role: "omp.diagnostics.late",
				target,
				summary: titled(title, target),
				severity: files.some(file => file.errored) ? "error" : "warning",
			};
		}
		case "async-result": {
			const result = details as AsyncResultDetails;
			const jobs = result.jobs?.length ? result.jobs : [result];
			const target = jobs.map(job => oneLine(job.jobId ?? "unknown")).join(", ");
			const title =
				jobs.length === 1
					? t("overlays.transcript_presentation.job_completed")
					: t("overlays.transcript_presentation.jobs_completed", { length: String(jobs.length) });
			return {
				name: "job",
				title,
				role: "omp.activity",
				target,
				summary: titled(title, target),
				severity: "success",
			};
		}
		case ASYNC_NOTIFY_MESSAGE_TYPE: {
			const reports = (message.details as AsyncNotifyDetails | undefined)?.reports ?? [];
			const lines = reports.reduce((n, report) => n + report.lines.length + report.omitted, 0);
			const target = reports.map(report => oneLine(report.id)).join(", ") + " · " + plural(lines, "line");
			const title = t("overlays.transcript_presentation.background_output");
			return { name: "job", title, role: "omp.activity", target, summary: titled(title, target), severity: "info" };
		}
		case LAUNCH_COMPLETION_MESSAGE_TYPE: {
			const daemons = (message.details as LaunchCompletionDetails | undefined)?.daemons ?? [];
			const failed = daemons.some(d => d.state === "failed" || (d.exitCode !== undefined && d.exitCode !== 0));
			const names = daemons.map(d => oneLine("key" in d ? d.key : d.name)).join(", ");
			const target = names || (typeof message.content === "string" ? oneLine(message.content) : undefined);
			const title = t(
				failed
					? "overlays.transcript_presentation.process_failed"
					: "overlays.transcript_presentation.process_completed",
			);
			return {
				name: "process",
				title,
				role: "omp.activity",
				target,
				summary: titled(title, target),
				severity: failed ? "error" : "success",
			};
		}
		default:
			return {
				name: message.customType,
				title: message.customType,
				role: "omp.notice.async",
				summary: titled(message.customType, undefined),
			};
	}
}

/** A presenter's text as spans. */
function spansOf(text: TspText): TspSpan[] {
	return typeof text === "string" ? [{ t: text }] : [...text];
}

/** A presenter row on one line: tabs as spaces, line breaks as one space. */
function flatRow(text: TspText): TspSpan[] {
	return spansOf(text).map(span => ({ ...span, t: span.t.replaceAll("\t", "   ").replace(/\r?\n/g, " ") }));
}

/**
 * A presenter's compact rows as the spans of one text node: each row on one line, a `\n` span
 * between rows, theme tokens kept. Terminal rows: `paintPresenterRows` (`ui/styles/figures/presented.ts`).
 */
export function presenterRows(rows: readonly TspText[]): TspSpan[] {
	return rows.flatMap((row, i) => (i === 0 ? flatRow(row) : [{ t: "\n" }, ...flatRow(row)]));
}

/**
 * How a presented block draws: in full while expanded, when no presenter answered or one said
 * `"full"`, and for a block omp has no compact facts of; else as the presenters answered.
 */
export function presentedMode(
	block: TranscriptBlock,
	answer: TranscriptPresentation,
	expanded: boolean,
): "full" | "hidden" | "compact" {
	if (expanded || answer === undefined || answer === "full" || !presentedFacts(block)) return "full";
	return answer === "hidden" ? "hidden" : "compact";
}

/** See the module docs. */
export function PresentedBlock(props: {
	readonly block: TranscriptBlock;
	/** The presenters' answer (undefined: none answered). */
	readonly presentation: Reactive<TranscriptPresentation>;
	/** The user expanded the block: it draws in full whatever the presenters say. */
	readonly expanded: Reactive<boolean>;
	readonly onToggle: (collapsed: boolean) => void;
	/** The transcript shows tool activity (default true). */
	readonly activityVisible?: Reactive<boolean>;
	/** The block's own face (one node). */
	readonly children: JSXNode;
}): JSXNode {
	const faces = resolveChildren(props.children);
	const facts = presentedFacts(props.block);
	const mode = computed(() => presentedMode(props.block, read(props.presentation), read(props.expanded)));
	const custom = computed(() => {
		const answer = read(props.presentation);
		return typeof answer === "object" ? answer.compact : undefined;
	});
	const hidden = (): true | undefined =>
		props.activityVisible === undefined || read(props.activityVisible) ? undefined : true;
	return () => {
		const face = faces()[0];
		const shown = mode();
		const spec = custom();
		if (!face || !facts || shown === "full") return face;
		return untrack(() => compactNode(face, facts, shown, spec, hidden, props.onToggle));
	};
}

type CompactSpec = Extract<TranscriptPresentation, { compact: unknown }>["compact"];

function compactNode(
	face: UiNode,
	facts: PresentedFacts,
	shown: "hidden" | "compact",
	spec: CompactSpec | undefined,
	hidden: () => true | undefined,
	onToggle: (collapsed: boolean) => void,
): JSXNode {
	const isTool = face.kind === "tool";
	// A tool face lends its live head; the presenter's label, else the face's target, else omp's wins the target.
	const head = computed(() => {
		const own = isTool ? (face.props() as Partial<TspToolProps>) : undefined;
		const target: { target?: TspText; targetKind?: TspToolProps["targetKind"] } =
			spec?.label !== undefined
				? { target: spansOf(spec.label), targetKind: "text" }
				: own?.target !== undefined
					? { target: own.target, targetKind: own.targetKind }
					: { target: facts.target, targetKind: facts.target === undefined ? undefined : "text" };
		return {
			name: own?.name ?? facts.name,
			title: typeof own?.title === "string" ? own.title : facts.title,
			status: own?.status ?? (facts.severity === "error" ? ("error" as const) : ("done" as const)),
			...target,
		};
	});
	const term: PresentedTerm = {
		role: "omp.presented",
		severity: facts.severity,
		...(spec?.label === undefined ? { summary: facts.summary } : {}),
	};
	const rows = spec?.rows ?? [];
	const body: JSXNode = spec
		? rows.length > 0 && <text spans={presenterRows(rows)} wrap="none" />
		: isTool
			? () => face.children()
			: face;
	if (shown === "hidden") {
		return (
			<tool
				name={() => head().name}
				title={() => head().title}
				status={() => head().status}
				role={facts.role}
				target={() => head().target}
				targetKind={() => head().targetKind}
				hidden
				term={term}
			>
				{body}
			</tool>
		);
	}
	return (
		<tool
			name={() => head().name}
			title={() => head().title}
			status={() => head().status}
			role={facts.role}
			target={() => head().target}
			targetKind={() => head().targetKind}
			frame="inline"
			collapsible
			collapsed
			onToggle={onToggle}
			preview={spec ? { lines: rows.length } : "none"}
			hidden={hidden}
			term={term}
		>
			{body}
		</tool>
	);
}
