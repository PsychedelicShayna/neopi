import { isRecord } from "@oh-my-pi/pi-utils";
import type { IrcOutgoingTranscript } from "../irc/irc-types";
import type { IrcMessageView } from "../session/transcript/irc-message";

/** A settled delivery owns the outgoing body. Failed calls have only a receipt. */
export function outgoingMessage(
	args: unknown,
	result: { details?: { outgoing?: IrcOutgoingTranscript }; isError?: boolean },
): IrcMessageView | undefined {
	const route = result.details?.outgoing;
	if (!route || result.isError || !isRecord(args) || typeof args.message !== "string") return undefined;
	return {
		kind: "outgoing",
		from: route.from,
		to: route.to.join(", "),
		body: args.message,
		replyTo: typeof args.replyTo === "string" ? args.replyTo.trim() : undefined,
		progress: args.progress === true,
		remote: route.remote,
	};
}
