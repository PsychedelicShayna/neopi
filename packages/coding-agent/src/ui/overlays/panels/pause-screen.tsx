/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The pause screen: the session is held (every agent stops at its next
 * step) until the user resumes. Shows how long it has been paused, whether
 * outstanding work has settled, what pausing means, and a Resume button
 * (escape, enter or space in the terminal).
 *
 * The native clock advances locally; both renderers follow live settlement counts.
 */
import { type Accessor, type JSXNode } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { PauseWorkStatus } from "../../../modes/view-model/overlays/pause-screen";
import "../../styles/panels/pause-screen";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { kbdOf } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";
import { ActionButton } from "./common";
import { rowsRole, type SheetAttributes } from "../sheet";

/** Tern's sheet: a centered medium one titled Paused (the transcript stays visible, frozen, behind it). */
export const PAUSE_SHEET: SheetAttributes = {
	role: "omp.overlay.pause",
	size: "md",
	anchor: "center",
	get head() { return t("overlays.pause_screen.paused_title"); },
};

export interface PauseScreenProps {
	/** The session's name, if it has one. */
	readonly sessionName?: string;
	/** When the pause started (ms since epoch). */
	readonly since: Accessor<number>;
	/** Outstanding turns and jobs (the controller polls until settled). */
	readonly work: Accessor<PauseWorkStatus>;
	onResume(): void;
}

const holdFacts = () =>
	[
		["users", t("overlays.pause_screen.agents_hold_title"), t("overlays.pause_screen.agents_hold_detail")],
		["activity", t("overlays.pause_screen.calls_finish_title"), t("overlays.pause_screen.calls_finish_detail")],
		["message", t("overlays.pause_screen.queued_messages_title"), t("overlays.pause_screen.queued_messages_detail")],
		["pen", t("overlays.pause_screen.repo_title"), t("overlays.pause_screen.repo_detail")],
	] as const;

/** Whether no turn or job is outstanding. */
export function isSettled(work: PauseWorkStatus): boolean {
	return work.unsettledTurns === 0 && work.unfinishedJobs === 0;
}

/** Keys that resume; Ctrl+C resumes too, never aborts and stays paused. */
const RESUME_KEYS: ReadonlySet<string> = new Set(["enter", "space", "ctrl+c"]);

export function PauseScreen(props: PauseScreenProps): JSXNode {
	const bindings = getKeybindings();
	const resumeKey = bindings.keysFor("app.navigation.dismiss")[0] ?? "enter";
	return (
		<col
			role={rowsRole("omp.pause")}
			gap="md"
			term={() => ({ since: props.since(), session: props.sessionName, work: props.work() })}
			onKey={key => {
				if (key.kind === "release" || key.kind === "repeat" || (!RESUME_KEYS.has(key.id) && !bindings.matches(key, "app.navigation.dismiss"))) return false;
				props.onResume();
				return true;
			}}
			onAction={act => {
				if (act === "resume") props.onResume();
			}}
		>
			<row key="hero" role="omp.pause.hero" align="center" gap="md">
				<icon key="glyph" role="omp.pause.glyph" name="pause" />
				<col gap="none" grow={1} shrink={1}>
					<elapsed key="clock" role="omp.pause.clock" age={0} format="clock" title={t("overlays.pause_screen.paused_for")} />
					<text
						key="session"
						role="omp.pause.session"
						wrap="none"
						truncate="end"
						spans={[{ s: "muted", t: props.sessionName ?? t("overlays.pause_screen.session_agents") }]}
					/>
				</col>
			</row>
			<col key="settlement-status" role="omp.pause.settlement-status" gap="sm">
				{() => {
					const work = props.work();
					if (isSettled(work)) return <text key="settlement" role="omp.pause.settlement" spans={[{ s: "success", t: t("overlays.pause_screen.paused_status") }]} />;
					return <>
						<text key="settlement" role="omp.pause.settlement" spans={[{ s: "warning", t: t("overlays.pause_screen.pausing_status") }]} />
						<text key="unsettled-turns" role="omp.pause.unsettled-turn-count" spans={[{ s: "muted", t: t("overlays.pause_screen.unsettled_turns", { unsettledTurns: String(work.unsettledTurns) }) }]} />
						<text key="unfinished-jobs" role="omp.pause.unfinished-job-count" spans={[{ s: "muted", t: t("overlays.pause_screen.unfinished_jobs", { unfinishedJobs: String(work.unfinishedJobs) }) }]} />
					</>;
				}}
			</col>
			<col key="facts" role="omp.pause.facts" gap="md">
				{holdFacts().map(([icon, head, body], index) => (
					<row key={`fact-${index}`} role="omp.pause.fact" align="start" gap="md">
						<icon name={icon} />
						<col gap="none" grow={1} shrink={1}>
							<text spans={[{ s: "strong", t: head }]} />
							<text wrap="word" spans={[{ s: "muted", t: body }]} />
						</col>
					</row>
				))}
			</col>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton
					id="resume"
					label={t("overlays.pause_screen.resume")}
					title={t("overlays.pause_screen.resume_tooltip", { resumeKey: keyTitle(resumeKey), value: keyTitle("enter"), value2: keyTitle("space") })}
					tone="accent"
					keys={kbdOf(resumeKey)}
				/>
			</row>
		</col>
	);
}
