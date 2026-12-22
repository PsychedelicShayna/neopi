import { foldCommandToken } from "@oh-my-pi/pi-utils/i18n";
import {
	getTuiBuiltinDisplayName,
	getTuiBuiltinTagSuggestion,
	resolveTuiBuiltinName,
} from "../../slash-commands/builtin-registry";
import { boundedEditDistance } from "../../utils/string-distance";

/**
 * Detects `/name` input that matches no registered command, so the TUI can warn instead of sending a
 * mistyped command to the model as prose.
 */

/** A leading `/name` or `/ns:name` token; a second `/` inside it (e.g. `/etc/hosts`) marks a path. */
const COMMAND_TOKEN = /^\/(\p{L}[\p{L}\p{M}\w.-]*(?::[\p{L}\p{M}\w.-]+)?)(?=\s|$)/u;

const MAX_SUGGESTION_DISTANCE = 2;

export interface UnknownSlashCommand {
	name: string;
	suggestion?: string;
}

/**
 * Suggest an exact catalog tag first, then a nearby registered name unless `tagsOnly` is set.
 * Returns `undefined` for non-command text and for any name in `known`.
 */
export function findUnknownSlashCommand(
	text: string,
	known: Iterable<string>,
	{ tagsOnly = false }: { tagsOnly?: boolean } = {},
): UnknownSlashCommand | undefined {
	const name = COMMAND_TOKEN.exec(text)?.[1];
	if (!name) return undefined;
	const separator = name.indexOf(":");
	const prefix = separator === -1 ? undefined : name.slice(0, separator);
	if (resolveTuiBuiltinName(name) || (prefix !== undefined && resolveTuiBuiltinName(prefix)?.allowArgs))
		return undefined;
	let taggedName = name;
	let localName = getTuiBuiltinTagSuggestion(taggedName);
	if (!localName && prefix !== undefined) {
		taggedName = prefix;
		localName = getTuiBuiltinTagSuggestion(taggedName);
	}
	const tagSuggestion = localName && `${localName}${text.slice(taggedName.length + 1)}`;
	if (tagsOnly && !tagSuggestion) return undefined;
	const foldedName = foldCommandToken(name);
	let suggestion: string | undefined;
	let best = MAX_SUGGESTION_DISTANCE + 1;
	for (const candidate of known) {
		if (candidate === name) return undefined;
		if (tagSuggestion !== undefined) continue;
		const distance = boundedEditDistance(foldedName, foldCommandToken(candidate), best - 1);
		if (distance < best) {
			best = distance;
			suggestion = getTuiBuiltinDisplayName(candidate);
		}
	}
	suggestion = tagSuggestion ?? suggestion;
	return suggestion === undefined ? { name } : { name, suggestion };
}
