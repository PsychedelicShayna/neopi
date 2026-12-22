import type { AssistantMessage } from "../types";

/** Only these terminal outcomes belong in a completion envelope rather than a transport error. */
export function safetyStop(message: AssistantMessage): "refusal" | "sensitive" | "content_filter" | undefined {
	if (message.stopReason === "aborted") return undefined;
	const type = message.stopDetails?.type;
	if (type === "refusal" || type === "sensitive" || type === "content_filter") return type;
	if (message.stopReason === "stop" && message.content.some(block => block.type === "text" && block.refusalParts)) {
		return "refusal";
	}
	return undefined;
}

/** Read only diagnostic fields when a compatible gateway supplies stop details. */
export function readSafetyStopDetails(value: unknown): AssistantMessage["stopDetails"] {
	if (typeof value !== "object" || value === null) return undefined;
	const fields = value as Record<string, unknown>;
	const { type, category, explanation } = fields;
	if (type !== "refusal" && type !== "sensitive" && type !== "content_filter") return undefined;
	return {
		type,
		...(typeof category === "string" ? { category } : {}),
		...(typeof explanation === "string" ? { explanation } : {}),
	};
}

/** Allowlist provider diagnostics; never serialize raw detail (notably fallback credit tokens). */
export function publicStopDetails(
	message: AssistantMessage,
): { type: string; category?: string; explanation?: string } | undefined {
	const details = message.stopDetails;
	const type = safetyStop(message) ?? details?.type;
	if (typeof type !== "string") return undefined;
	return {
		type,
		...(typeof details?.category === "string" ? { category: details.category } : {}),
		...(typeof details?.explanation === "string" ? { explanation: details.explanation } : {}),
	};
}

/** A terminal-only refusal doesn't have a native streamed text part (e.g. Anthropic Messages). */
export function terminalRefusalText(message: AssistantMessage): string | undefined {
	const kind = safetyStop(message);
	if (
		!kind ||
		kind === "content_filter" ||
		message.content.some(block => block.type === "text" && block.refusalParts)
	) {
		return undefined;
	}
	return (
		message.stopDetails?.explanation?.trim() ||
		(kind === "sensitive" ? "Content flagged by safety filters." : "The upstream model refused to continue.")
	);
}
