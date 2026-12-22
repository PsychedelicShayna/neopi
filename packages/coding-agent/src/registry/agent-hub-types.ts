import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AiuTotals } from "../session/aiu-billing";
import type { AgentUsage } from "../tools/agent-usage";

/** Identity of the ambient main session in the agent roster. */
export const MAIN_AGENT_ID = "Main";

/** Lifecycle state shown in the roster. */
export type AgentStatus = "running" | "idle" | "parked" | "aborted";

/** Usage summary consumed by the roster and inspector. */
export interface AgentMetricsSummary {
	tokens: number;
	requests: number;
	tools: number;
	cost: number;
	durationMs: number;
	durationKind?: "active" | "span" | "unknown";
	contextTokens?: number;
	contextWindow?: number;
	/** Per-bucket tokens, cost, and last-request timing; the record subagent progress and advisors share. */
	agentUsage?: AgentUsage;
}

/** Live session data and actions used by the agent hub. */
export interface AgentHubSession {
	readonly thinkingLevel: ThinkingLevel | undefined;
	readonly model: Model | undefined;
	readonly servingModel?: { selector: string; isFallback: boolean; picked?: { selector: string } };
	readonly agent?: { state: { messages: AgentMessage[] } };
	/** Existing session ledger includes off-transcript model usage and nested-task attribution. */
	readonly sessionManager?: {
		getUsageStatistics(): { cost: number; subagentCost: number; aiuNano?: number; aiuUnknownCalls?: number };
	};
	getSessionStats(): {
		tokens: { input: number; output: number; cacheWrite: number };
		assistantMessages: number;
		toolCalls: number;
		cost: number;
		contextUsage?: { tokens: number; contextWindow: number } | null;
	};
	abort(options?: { reason?: string }): Promise<void>;
}

/** Structural view of an agent-registry record. */
export interface AgentRecordLike {
	id: string;
	displayName: string;
	kind: "main" | "sub" | "advisor" | "mailbox" | "operator";
	parentId?: string;
	status: AgentStatus;
	session: AgentHubSession | null;
	sessionFile: string | null;
	/** Driven by an extension that runs it elsewhere: no local session to focus or revive. */
	runsElsewhere?: true;
	createdAt: number;
	lastActivity: number;
	activity?: string;
	history?: {
		agent?: string;
		modelRole?: string;
		resolvedModel?: string;
		resolvedModelIsFallback?: boolean;
		metrics?: AgentMetricsSummary;
		/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
		directCost?: number;
		/** Cumulative own-session AI credits, counted where calls are recorded (assistant messages, model_usage). */
		directAiu?: AiuTotals;
		readOnly?: boolean;
		/** Id of the main session whose subagent tree this agent belongs to; scopes the roster to that session. */
		rootSessionId?: string;
		outputPath?: string;
		patchPath?: string;
		branchName?: string;
		nestedPatchPaths?: string[];
	};
	lifecycle?: { responseAt?: number; acceptedAt?: number; terminalAt?: number };
}

/** These participants have no agent session that hub actions may mutate. */
export function isAgentTranscriptReadOnly(ref: { kind: string; history?: { readOnly?: boolean } }): boolean {
	return ref.kind === "advisor" || ref.kind === "mailbox" || ref.kind === "operator" || ref.history?.readOnly === true;
}

/** Whether the Agent Hub lists `ref`: every agent except session roots and the operator viewing it. */
export function isHubRosterRef(ref: Pick<AgentRecordLike, "id" | "kind">): boolean {
	return ref.id !== MAIN_AGENT_ID && ref.kind !== "main" && ref.kind !== "operator";
}

/** The full, unshortened model slug an agent runs on, or "" when unknown. */
export function agentModelSlug(ref: Pick<AgentRecordLike, "session" | "history"> | undefined): string {
	const model = ref?.session?.model;
	return (
		ref?.session?.servingModel?.selector ??
		(model ? `${model.provider}/${model.id}` : undefined) ??
		ref?.history?.resolvedModel ??
		""
	);
}

/** Explicit revival is distinct from opening or messaging a killed transcript. */
export function canReviveAgent(ref: AgentRecordLike): boolean {
	return (
		!isAgentTranscriptReadOnly(ref) &&
		(ref.status === "parked" || (ref.status === "aborted" && ref.sessionFile !== null))
	);
}
/** Registry operations needed to display a live roster. */
export interface AgentHubRegistry<TRecord extends AgentRecordLike = AgentRecordLike> {
	list(): readonly TRecord[];
	get(id: string): TRecord | undefined;
	onChange(listener: () => void): () => void;
}
