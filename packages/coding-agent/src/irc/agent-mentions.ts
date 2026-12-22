/**
 * Agent rows for `@` mentions in the main composer: the Agent Hub's roster,
 * captured once per typed `@` so the rows (and what they match) hold still
 * while the operator types.
 */
import type { AutocompleteItem } from "@oh-my-pi/pi-tui";
import { agentOperation, liveAgentProgress } from "@oh-my-pi/pi-tui/overlays/agent-hub-renderer";
import { STATUS_ORDER } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { type AgentRecordLike, agentModelSlug } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import { agentColored } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { sanitizeDisplaySingleLine } from "@oh-my-pi/pi-tui/overlays/extensions/display-text";
import type { ObservableSession } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import {
	type AgentMentionAnchor,
	type AgentMentionSource,
	agentMentionToken,
} from "@oh-my-pi/pi-tui/prompt/agent-mention-syntax";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { ircAgentMatcher } from "../modes/components/irc-invite-picker";

/** Rows offered for a bare `@`, before the operator types a query. */
const UNFILTERED_LIMIT = 10;

/** One Agent Hub roster entry with its live observer, if any. */
export interface AgentMentionRosterEntry {
	ref: AgentRecordLike;
	observed?: ObservableSession;
}

/** Composer `@` source that also answers, from the live roster, who a sent mention can reach. */
export interface ComposerAgentMentionSource extends AgentMentionSource {
	/** Whether `name` is a listed agent that can receive an IRC message now. */
	mentionable(name: string): boolean;
}

interface CapturedAgent {
	name: string;
	modelSlug: string;
	activity: string;
	/** Why the agent cannot be messaged; listed but not selectable. */
	unavailable?: string;
}

interface Capture {
	/** The `@` this capture belongs to; unset until the first lookup after {@link AgentMentionSource.capture}. */
	anchor?: AgentMentionAnchor;
	agents: CapturedAgent[];
}

/** Why `ref` cannot receive IRC (the bus refuses it), or undefined when it can. */
function unavailableReason(ref: AgentRecordLike): string | undefined {
	if (ref.kind === "advisor" || ref.history?.readOnly) return t("overlays.agent_mention.read_only");
	// IRC reads `all` as a broadcast to every visible peer, so a private mention cannot address it.
	if (ref.id === "all") return t("overlays.agent_mention.reserved");
	if (ref.status === "aborted") return t("overlays.agent_mention.aborted");
	return undefined;
}

function hubOrder(a: AgentMentionRosterEntry, b: AgentMentionRosterEntry): number {
	return (
		STATUS_ORDER[a.ref.status] - STATUS_ORDER[b.ref.status] ||
		b.ref.lastActivity - a.ref.lastActivity ||
		a.ref.id.localeCompare(b.ref.id)
	);
}

function captureRoster(entries: readonly AgentMentionRosterEntry[]): CapturedAgent[] {
	return [...entries].sort(hubOrder).map(({ ref, observed }) => ({
		name: ref.id,
		modelSlug: agentModelSlug(ref),
		activity: sanitizeDisplaySingleLine(agentOperation(ref, liveAgentProgress(ref, observed))),
		unavailable: unavailableReason(ref),
	}));
}

function mentionRow(agent: CapturedAgent): AutocompleteItem {
	const token = agentMentionToken(agent.name);
	const detail = [agent.modelSlug, agent.unavailable ?? agent.activity].filter(Boolean).join(" · ");
	return {
		value: token,
		label: agentColored(theme, agent.name, token),
		description: detail || undefined,
		icon: theme.symbol("icon.agents"),
		agentMention: true,
		...(agent.unavailable !== undefined && { disabled: true }),
	};
}

/** The composer's `@` agent source over `roster`, the Agent Hub's agents with their observers. */
export function createAgentMentionSource(options: {
	roster: () => readonly AgentMentionRosterEntry[];
}): ComposerAgentMentionSource {
	let capture: Capture | undefined;
	return {
		capture() {
			capture = { agents: captureRoster(options.roster()) };
		},
		rows(anchor, query) {
			if (
				!capture ||
				(capture.anchor && (capture.anchor.line !== anchor.line || capture.anchor.col !== anchor.col))
			) {
				capture = { anchor, agents: captureRoster(options.roster()) };
			}
			capture.anchor ??= anchor;
			if (!query) return capture.agents.slice(0, UNFILTERED_LIMIT).map(mentionRow);
			return capture.agents.filter(ircAgentMatcher(query)).map(mentionRow);
		},
		knows(name) {
			return capture?.agents.some(agent => agent.name === name) ?? false;
		},
		release() {
			capture = undefined;
		},
		mentionable(name) {
			const entry = options.roster().find(candidate => candidate.ref.id === name);
			return entry !== undefined && unavailableReason(entry.ref) === undefined;
		},
	};
}
