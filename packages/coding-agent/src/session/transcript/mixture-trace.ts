/**
 * Display-only transcript card for one mixture trace event: a collapsible
 * block headed `◆ <mixture> · hop N · <member> (<model>) ← <edge> · $cost · 12s`,
 * collapsed by default and expanded with the tool-output toggle. The body is
 * the hop's output when it is visible; header-only cards (hidden output, the
 * terminal hop whose output is the answer) still carry the run totals.
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { MixtureTraceDetails } from "../../modes/view-model/overlays/mixture-types";

function formatCost(usd: number): string {
	return usd >= 0.01 || usd === 0 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}

function formatElapsed(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const seconds = Math.round(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

/** The card's one-line header text (no styling). */
export function mixtureTraceTitle(details: MixtureTraceDetails): string {
	switch (details.kind) {
		case "hop":
		case "branch": {
			const parts = [
				details.mixture,
				t("overlays.mixture_trace.hop", { hop: `${details.hop}` }),
				`${details.memberId} (${details.model})${details.edgeInId ? ` ← ${details.edgeInId}` : ""}`,
				formatCost(details.usage.cost.total),
				formatElapsed(details.elapsedMs),
			];
			if (details.status !== "done") parts.push(details.status);
			return parts.join(" · ");
		}
		case "decision":
			return t("overlays.mixture_trace.hop_decision", {
				mixture: `${details.mixture}`,
				hop: `${details.hop}`,
				kind: `${details.decision.kind}`,
				outcome: `${details.decision.outcome}`,
				judge: `${details.decision.judge}`,
				judgeKind: `${details.decision.judgeKind}`,
			});
		case "steering":
			return t("overlays.mixture_trace.steering_target", {
				mixture: `${details.mixture}`,
				targetMemberId: `${details.targetMemberId}`,
			});
		case "limit":
			return t("overlays.mixture_trace.limit", {
				mixture: `${details.mixture}`,
				limit: `${details.limit}`,
				value: `${details.value}`,
				action: `${details.action}`,
			});
		case "checkpoint":
			return t("overlays.mixture_trace.checkpoint", {
				mixture: `${details.mixture}`,
				reason: `${details.reason}`,
				value: `${details.note ? ` · ${details.note}` : ""}`,
			});
		case "run_start":
			return t("overlays.mixture_trace.run_started", { mixture: `${details.mixture}` });
		case "run_end":
			return t("overlays.mixture_trace.run_ended", {
				mixture: `${details.mixture}`,
				endReason: `${details.endReason}`,
			});
	}
}

export function mixtureTraceBody(details: MixtureTraceDetails): string | undefined {
	if (details.kind === "hop" || details.kind === "branch") return details.visible ? details.output : undefined;
	if (details.kind === "steering") return details.text;
	return undefined;
}
