import { FuzzyQuery } from "../utils/fuzzy";

/**
 * The invite picker's agent filter: fuzzy (or `/regex/`) over name and full model
 * slug, and over the activity when one is given. Composer `@` mentions match the same way.
 */
export function ircAgentMatcher(
	pattern: string,
): (agent: { name: string; modelSlug: string; activity?: string }) => boolean {
	const query = new FuzzyQuery(pattern);
	return agent =>
		query.match(agent.name).matches ||
		query.match(agent.modelSlug).matches ||
		(agent.activity !== undefined && query.match(agent.activity).matches);
}
