import { agentMentionOccurrences } from "../../modes/view-model/prompt/agent-mention-syntax";
import type { TokenAtomizer } from "./composer";

/** Mentions are atomic editing ranges, not substitutions: dispatch still sees the original text. */
export function agentMentionAtomizer(mentionable: (name: string) => boolean): TokenAtomizer {
	return (text, taken) => {
		const tokens = [];
		for (const { name, start, end } of agentMentionOccurrences(text, mentionable)) {
			const label = text.slice(start, end);
			if (taken(label, label)) continue;
			let matchEnd = end;
			while (matchEnd < text.length && !/\s/.test(text[matchEnd]!)) matchEnd++;
			tokens.push({ from: start, to: end, matchEnd, label, expansion: label, agent: name, s: "customMessageLabel strong" });
		}
		return tokens;
	};
}
