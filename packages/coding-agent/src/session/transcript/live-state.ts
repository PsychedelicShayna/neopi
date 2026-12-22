import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { ToolResultFrame } from "./tool-execution";

/** A running call as reported by the owning session, not a persisted result. */
export interface TranscriptLiveTool {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: unknown;
	readonly partialResult?: ToolResultFrame;
}

/** The provisional tail of one owner's transcript. A missing state clears it. */
export interface TranscriptLiveState {
	readonly assistant?: AssistantMessage;
	readonly tools: readonly TranscriptLiveTool[];
}

export interface AgentTranscriptLiveFeed {
	subscribe(listener: (state: TranscriptLiveState | undefined) => void): () => void;
}
