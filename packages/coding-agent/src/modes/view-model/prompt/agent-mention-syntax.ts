/**
 * Dependency-free `@agent` mention syntax shared by the composer, its
 * autocomplete, and the submit path that DMs the mentioned agents.
 */
import type { AutocompleteItem } from "../../../autocomplete/autocomplete";
import { resolveModelMentionToken } from "../../../session/model-mention-syntax";
import { isLocalExecutionDraft } from "../../../extensibility/skill-tokens";

/** Whitespace-delimited `@token`; groups are leading delimiter and token. Reset lastIndex before reuse. */
export const AGENT_MENTION_RE = /(^|\s)@([^\s@]+)(?=\s|$)/g;

/** The text an agent mention is typed, shown and sent as. */
export function agentMentionToken(name: string): string {
	return `@${name}`;
}

/**
 * The `@token` ending `textBeforeCursor` when it starts a whitespace-delimited word,
 * the same boundary {@link AGENT_MENTION_RE} reads on submit; undefined otherwise
 * (`key=@x` and quoted `@"…"` stay file references).
 */
export function agentMentionPrefixAt(textBeforeCursor: string): string | undefined {
	const match = /(?:^|\s)(@[^\s@"]*)$/.exec(textBeforeCursor);
	return match?.[1];
}

/**
 * Whether `@name` tokens in `text` address agents. Only a plain prompt DMs
 * them: a slash command or local-execution draft consumes its body verbatim.
 */
export function allowsAgentMentions(text: string): boolean {
	const trimmedStart = text.trimStart();
	return !trimmedStart.startsWith("/") && !isLocalExecutionDraft(trimmedStart);
}

/** Resolve one whitespace-delimited token to an agent name, leaving trailing prose punctuation outside it. */
export function resolveAgentMentionToken(
	token: string,
	isAgent: (name: string) => boolean,
): { name: string; suffix: string } | undefined {
	const mention = resolveModelMentionToken(token, name => (isAgent(name) ? name : undefined));
	return mention && { name: mention.value, suffix: mention.suffix };
}

/** Complete quoted file references (`@"…"` / `@'…'`): `@name` inside them is path text, never a mention. */
export function quotedFileReferenceRanges(text: string): { start: number; end: number }[] {
	const ranges: { start: number; end: number }[] = [];
	for (const match of text.matchAll(/(^|[\s([{<"'`])@(?:"[^"]+"|'[^']+')/g)) {
		const start = match.index + match[1]!.length;
		ranges.push({ start, end: start + match[0].length - match[1]!.length });
	}
	return ranges;
}

/** Every agent-mention occurrence in a plain prompt (the shared grammar: quoted file references excluded). */
export function agentMentionOccurrences(
	text: string,
	isAgent: (name: string) => boolean,
): { name: string; start: number; end: number }[] {
	if (!text.includes("@") || !allowsAgentMentions(text)) return [];
	const quoted = quotedFileReferenceRanges(text);
	const occurrences: { name: string; start: number; end: number }[] = [];
	AGENT_MENTION_RE.lastIndex = 0;
	for (const match of text.matchAll(AGENT_MENTION_RE)) {
		const at = match.index + match[1]!.length;
		if (quoted.some(range => at >= range.start && at < range.end)) continue;
		const mention = resolveAgentMentionToken(match[2]!, isAgent);
		if (mention) occurrences.push({ name: mention.name, start: at, end: at + 1 + mention.name.length });
	}
	return occurrences;
}

/** Whether the end of `textBeforeCursor` lies inside a quoted file reference, finished or still being typed. */
export function insideQuotedFileReference(textBeforeCursor: string): boolean {
	const end = textBeforeCursor.length;
	for (const match of textBeforeCursor.matchAll(/(^|[\s([{<"'`])@(["'])/g)) {
		const start = match.index + match[1]!.length;
		const close = textBeforeCursor.indexOf(match[2]!, start + 2);
		if (close === -1) return true;
		if (end <= close + 1) return true;
	}
	return false;
}

/** Distinct agents mentioned in a plain prompt, in order of first mention. */
export function mentionedAgents(text: string, isAgent: (name: string) => boolean): string[] {
	return [...new Set(agentMentionOccurrences(text, isAgent).map(occurrence => occurrence.name))];
}

/** Position of an `@` in the composer buffer. */
export interface AgentMentionAnchor {
	line: number;
	col: number;
}

/**
 * `@` agent rows for the composer, read from one capture of the roster per
 * `@`, so the rows stay as they were when it was typed.
 */
export interface AgentMentionSource {
	/** Capture the roster for an `@` typed just now. */
	capture(): void;
	/**
	 * Rows matching `query` from the capture that belongs to the `@` at `anchor`.
	 * An `@` that was never typed (pasted or restored text) is captured here.
	 */
	rows(anchor: AgentMentionAnchor, query: string): AutocompleteItem[];
	/** Whether `name` is an agent in the current capture, listed or not (unfiltered rows are capped). */
	knows(name: string): boolean;
	/** The cursor is in no `@` token: forget the capture. */
	release(): void;
}
