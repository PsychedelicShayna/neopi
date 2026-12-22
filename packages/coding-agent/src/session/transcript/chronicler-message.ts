import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import type { CustomMessage } from "./messages";
import { textContent } from "./transcript-entry";

/** Keep Luna's note plain text, even when a stored note contains markup. */
export function chroniclerNote(message: Pick<CustomMessage, "content" | "details">): string {
	const note =
		message.details && typeof message.details === "object" ? Reflect.get(message.details, "note") : undefined;
	return sanitizeDisplayText(typeof note === "string" ? note : textContent(message.content, "\n"));
}
