import type { IrcRemoteMessage } from "../../irc/irc-types";

/** What an `irc:incoming` or `irc:relay` transcript entry keeps in `details` for its block. */
export interface IrcMessageDetails {
	from?: string;
	to?: string;
	/** The delivered body: `irc:incoming` keeps it in `message`, `irc:relay` in `body`. */
	message?: string;
	body?: string;
	replyTo?: string;
	wakeRelay?: boolean;
	broadcast?: boolean;
	progress?: boolean;
	/** Group named by the message when it was sent; later membership changes never rewrite it. */
	group?: string;
	/** The sender's own text of a group send, without the heading the delivered body opens with. */
	groupText?: string;
	/** Other groups sender and recipient shared when it was sent. */
	sharedGroups?: string[];
	remote?: IrcRemoteMessage;
}

/** One peer message as the transcript shows it. */
export interface IrcMessageView {
	/** `incoming`: delivered here; `outgoing`: sent from here; `relay`: observed between others. */
	kind: "incoming" | "outgoing" | "relay";
	from?: string;
	/** The recipient of an outgoing or relayed message. */
	to?: string;
	body?: string;
	timestamp?: number;
	replyTo?: string;
	wakeRelay?: boolean;
	broadcast?: boolean;
	progress?: boolean;
	group?: string;
	/** True when `group` is where the message was sent; false when the message is a notice about it. */
	sentToGroup?: boolean;
	sharedGroups?: readonly string[];
	remote?: IrcRemoteMessage;
}

/** The view of a stored `irc:incoming` / `irc:relay` entry. */
export function ircMessageView(
	kind: IrcMessageView["kind"],
	details: IrcMessageDetails | undefined,
	timestamp: number | undefined,
): IrcMessageView {
	return {
		kind,
		from: details?.from,
		to: details?.to,
		body: details?.groupText ?? (kind === "incoming" ? details?.message : details?.body),
		timestamp,
		replyTo: details?.replyTo,
		wakeRelay: details?.wakeRelay,
		broadcast: details?.broadcast,
		progress: details?.progress,
		group: details?.group,
		sentToGroup: typeof details?.groupText === "string",
		sharedGroups: Array.isArray(details?.sharedGroups) ? details.sharedGroups : undefined,
		remote: details?.remote,
	};
}

/**
 * Whether `message` is the operator's own copy of an IRC message: a DM to her,
 * or her leg of a group send. The bus shows it on her UI as a display-only
 * `irc:relay` record addressed to her id; nothing stores it in a transcript.
 */
export function isOperatorIrcNotice(
	message: { customType?: string; details?: unknown },
	operatorId: string | undefined,
): boolean {
	if (operatorId === undefined || message.customType !== "irc:relay") return false;
	const details = message.details;
	return typeof details === "object" && details !== null && Reflect.get(details, "to") === operatorId;
}
