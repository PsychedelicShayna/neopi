/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `/omfg` sheet: a complaint turned into a TTSR rule. The head names the
 * complaint (a spinner while work runs), then the current status, the
 * candidate rule as it streams in (or the error), and a state-specific footer.
 * Interrupt cancels active work; dismiss closes a settled result.
 *
 * {@link OmfgPanelState} holds what the controller drives.
 */
import { type JSXNode, signal, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import "../../styles/panels/omfg";
import { Hints } from "./common";
import { matchesAppInterrupt } from "../../../config/keybindings/matchers";
import { interruptKbd, kbdOf } from "../../keys/hints";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { t } from "@oh-my-pi/pi-utils/i18n";

/** What the controller is doing. */
export type OmfgWork = "generating" | "validating" | "confirming" | "saving";

/** How the run ended. */
export type OmfgEnd = "rejected" | "aborted" | "error";

export class OmfgPanelState {
	readonly work = signal<OmfgWork>("generating");
	readonly message = signal(t("overlays.omfg_panel.generating_rule"));
	/** The candidate rule: streamed draft text, or the rule set whole. */
	readonly candidate = signal("");
	readonly end = signal<OmfgEnd | undefined>(undefined);
	readonly error = signal("");
	#closed = false;

	appendDraft(delta: string): void {
		if (!this.#closed && delta) this.candidate.set(this.candidate() + delta);
	}
	setRule(rule: string): void {
		if (!this.#closed) this.candidate.set(rule);
	}
	setStatus(work: OmfgWork, message: string): void {
		if (this.#closed) return;
		this.work.set(work);
		this.message.set(message);
		this.end.set(undefined);
	}
	markRejected(): void {
		this.#finish("rejected", t("overlays.omfg_panel.rule_not_saved"));
	}
	markAborted(): void {
		this.#finish("aborted", t("overlays.omfg_panel.cancelled"));
	}
	markError(error: string): void {
		if (this.#closed) return;
		this.error.set(error);
		this.#finish("error", t("overlays.omfg_panel.rule_create_failed"));
	}
	/** Freeze the sheet: later updates are ignored. */
	close(): void {
		this.#closed = true;
	}
	#finish(end: OmfgEnd, message: string): void {
		if (this.#closed) return;
		this.message.set(message);
		this.end.set(end);
	}
}

const ENDINGS: Readonly<Record<OmfgEnd, { readonly tone: TspTone; readonly status: TspSpan }>> = {
	rejected: { tone: "warning", get status() { return { s: "warning", t: t("overlays.omfg_panel.not_saved", { warning: "⚠" }) }; } },
	aborted: { tone: "warning", get status() { return { s: "warning", t: t("overlays.omfg_panel.cancelled_status", { warning: "⚠" }) }; } },
	error: { tone: "error", get status() { return { s: "error", t: t("overlays.omfg_panel.error_status", { error: "✘" }) }; } },
};

export interface OmfgPanelProps {
	readonly complaint: string;
	readonly state: OmfgPanelState;
	/** Interrupt while working. */
	onCancel?(): void;
	/** Dismiss once ended. */
	onDismiss?(): void;
}

export function OmfgPanel(props: OmfgPanelProps): JSXNode {
	const { state } = props;
	const complaint = sanitizeDisplayText(props.complaint);
	const ending = () => {
		const end = state.end();
		return end ? ENDINGS[end] : undefined;
	};
	return (
		<col
			role="omp.overlay.omfg"
			gap="sm"
			tone={() => ending()?.tone}
			term={{ title: `/omfg${complaint.trim() ? ` ${complaint.replace(/\s+/g, " ").trim()}` : ""}` }}
			onKey={key => {
				if (key.kind === "release" || key.kind === "repeat") return false;
				if (untrack(state.end)) {
					if (!getKeybindings().matches(key, "app.navigation.dismiss")) return false;
					props.onDismiss?.();
				} else {
					if (!matchesAppInterrupt(key)) return false;
					props.onCancel?.();
				}
				return true;
			}}
		>
			<row role="omp.sheet.head" align="center" gap="sm">
				{() => !state.end() && <spinner />}
				<text lines={1} truncate="end" spans={[{ s: "accent", t: "/omfg" }, { t: ` ${complaint}` }]} />
			</row>
			<text wrap="word" spans={() => [{ s: "muted", t: sanitizeDisplayText(state.message()) }]} />
			{() => {
				if (state.end() === "error") {
					return <text wrap="word" spans={[{ s: "error", t: sanitizeDisplayText(state.error()).trim() }]} />;
				}
				const candidate = sanitizeDisplayText(state.candidate()).trim();
				if (!candidate) return <text spans={[{ s: "dim", t: t("overlays.omfg_panel.waiting_candidate", { pending: "…" }) }]} />;
				return <md text={candidate} stream={!state.end() && state.work() === "generating"} />;
			}}
			{() => {
				const end = ending();
				if (!end) return <Hints hints={[{ keys: interruptKbd(), label: "cancel /omfg" }]} />;
				const [dismiss] = getKeybindings().keysFor("app.navigation.dismiss");
				return (
					<row align="center" gap="md" wrap>
						<text spans={[end.status]} />
						{dismiss && <Hints hints={[{ keys: kbdOf(dismiss), label: t("overlays.omfg_panel.dismiss") }]} />}
					</row>
				);
			}}
		</col>
	);
}
