import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs } from "../../utils/text-width";

export function sanitizeLoadedText(text: string): string {
	// Normalize CRLF/CR → LF, then strip C0 control chars except \n.
	return replaceTabs(text.replace(/\r\n?/g, "\n")).replace(/[\x00-\x09\x0b-\x1f]/g, "");
}

/** Pasted filenames may arrive decomposed from Finder. Normalize before measuring or collapsing. */
export function sanitizePaste(text: string): string {
	return replaceTabs(stripControl(text.replace(/\r\n?/g, "\n")).normalize("NFC"));
}
