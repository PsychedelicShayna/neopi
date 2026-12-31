import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentToolCall } from "../types";

const VIDEO_READ_TOOL = "video_read";
const MAX_SUBJECT_CHARS = 300;

/** A `video_read` result: labels, frames and one recording that only mean something together. */
export function isVideoRead(message: ToolResultMessage): boolean {
	return message.toolName === VIDEO_READ_TOOL;
}

function argument(value: unknown): string | undefined {
	return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

/** Path and interval of the read, else what the result says about itself. */
function videoReadSubject(message: ToolResultMessage, call: AgentToolCall | undefined): string {
	const args: Record<string, unknown> = call?.arguments ?? {};
	const details: Record<string, unknown> = isRecord(message.details) ? message.details : {};
	const path = argument(args.path) ?? argument(details.path);
	if (path !== undefined) {
		const start = argument(details.startSeconds) ?? argument(args.start_seconds) ?? "0";
		const end = argument(details.endSeconds) ?? argument(args.end_seconds);
		return `${path}, ${start}s to ${end === undefined ? "the end" : `${end}s`}`;
	}
	for (const block of message.content) {
		if (block.type === "audio" && block.source) return block.source;
	}
	for (const block of message.content) {
		const line = block.type === "text" ? block.text.trim().split("\n", 1)[0] : undefined;
		if (line) return line;
	}
	return "unknown file";
}

/** Stands in for a whole elided `video_read` result. */
export function videoReadElidedNote(message: ToolResultMessage, call: AgentToolCall | undefined): string {
	const subject = videoReadSubject(message, call).slice(0, MAX_SUBJECT_CHARS);
	return `[video_read result elided: ${subject}; call video_read again to see and hear it]`;
}
