import { t } from "@oh-my-pi/pi-utils/i18n";
import type { AgentRecordLike } from "../../../registry/agent-hub-types";
import type { ObservableSession } from "../../../task/session-observer-registry";

/** A running agent's progress while its observer reports it active, else undefined. */
export function liveAgentProgress(
	ref: Pick<AgentRecordLike, "status">,
	observed: ObservableSession | undefined,
): ObservableSession["progress"] {
	return ref.status === "running" && observed?.status === "active" && observed.progressAt !== undefined
		? observed.progress
		: undefined;
}

/**
 * What an agent is doing now, as its roster line shows it: the running tool's
 * intent, else its last intent or recorded activity while running, else its state.
 */
export function agentOperation(
	ref: Pick<AgentRecordLike, "status" | "activity">,
	live: ObservableSession["progress"],
): string {
	const current = live?.currentTool;
	if (current) return live?.currentToolIntent ?? [current, live?.currentToolArgs].filter(Boolean).join(" ");
	if (ref.status === "running") return live?.lastIntent ?? ref.activity ?? t(`overlays.agent_hub.${ref.status}`);
	return t(`overlays.agent_hub.${ref.status}`);
}

/** Legacy progress snapshots may omit counters; snapshot absence remains distinct. */
function metricNumber(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** `$0.0421`, `$0.389`, `$12.30`. */
export function formatCost(cost: number): string {
	const amount = metricNumber(cost);
	if (amount < 0.01) return `$${amount.toFixed(4)}`;
	if (amount < 1) return `$${amount.toFixed(3)}`;
	return `$${amount.toFixed(2)}`;
}
