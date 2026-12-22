/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * IRC message cards: live agent-to-agent traffic in the transcript —
 * incoming DMs (`IRC ⟵ Anna`), auto-replies sent on this session's behalf
 * (`IRC ➤ Ben auto`), relayed traffic between other agents and workpool
 * fan-outs — with the message's age and its Markdown body.
 *
 * Terminal look: `omp.irc.*` cards (`src/ui/styles/tools/irc.ts`); the
 * transcript's expand state reaches it as `term.expanded`.
 */
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { cleanText } from "./agent-common";
import { ircRemotePartyLabel, type IrcOutgoingTranscript } from "../../irc/irc-types";
import { outgoingMessage } from "../../tools/irc-renderer";
import { defaultPresenter, resultText } from "./default";
import { registerToolPresenter } from "./registry";
import type { IrcMessageView } from "../../session/transcript/irc-message";

export interface IrcMessage extends Omit<IrcMessageView, "kind"> {
	readonly kind: IrcMessageView["kind"] | "autoreply" | "workpool";
	readonly pool?: string;
	readonly mode?: string;
}

/** An IRC heading with the given preset's directional glyph. */
export function ircTitle(card: IrcMessage, theme: Theme): string {
	const remote = card.remote;
	const from = cleanText(remote?.direction === "inbound" ? ircRemotePartyLabel(remote) : card.from?.trim() || "?");
	const to = cleanText(
		remote?.direction === "outbound"
			? ircRemotePartyLabel(remote)
			: card.group && card.sentToGroup
				? `#${card.group}`
				: card.to?.trim() || "?",
	);
	switch (card.kind) {
		case "incoming":
			return card.sentToGroup && card.group
				? `IRC ${from} ${theme.symbols.symbol("nav.selected")} ${to}`
				: `IRC ${theme.symbols.symbol("nav.back")} ${from}`;
		case "autoreply":
			return `IRC ${theme.symbols.symbol("nav.selected")} ${to}`;
		case "workpool":
			return `Pool ${cleanText(card.pool?.trim() || "?")} ${theme.symbols.symbol("nav.selected")} ${to}`;
		case "outgoing":
		case "relay":
			return `IRC ${from} ${theme.symbols.symbol("nav.selected")} ${to}`;
	}
}

/**
 * One IRC message as a card. `expanded` is the transcript's expand state. A note on the work around it:
 * standing in Tern's transcript, it folds into the work run before it instead of splitting it.
 */
export function IrcMessageCard(props: {
	readonly notice?: boolean;
	readonly message: IrcMessage;
	readonly expanded?: () => boolean;
}): JSXNode {
	const card = props.message;
	const peer = !props.notice && (card.kind === "incoming" || card.kind === "relay" || card.kind === "outgoing");
	const sender = card.remote?.direction === "inbound" ? card.remote.actingId : card.from;
	const body = typeof card.body === "string" ? cleanText(card.body) : "";
	const tail: TspSpan[] = [];
	if (card.kind === "autoreply") tail.push({ s: "muted", t: " auto" });
	if (card.kind === "workpool" && card.mode) tail.push({ s: "muted", t: ` ${cleanText(card.mode)}` });
	if (card.replyTo) tail.push({ s: "muted", t: " reply" });
	if (card.progress) tail.push({ s: "muted", t: " progress" });
	if (card.wakeRelay) tail.push({ s: "muted", t: " relay" });
	if (card.group && !card.sentToGroup) tail.push({ s: "muted", t: cleanText(` #${card.group}`) });
	if (card.broadcast && !card.group) tail.push({ s: "muted", t: " broadcast" });
	if (card.sharedGroups?.length) tail.push({ s: "muted", t: cleanText(` shared #${card.sharedGroups.join(" #")}`) });
	const expanded = props.expanded;
	return (
		<card
			role={`omp.irc.${card.kind}`}
			chatPart="note"
			tone="info"
			head={() => [{ s: "toolTitle strong", t: ircTitle(card, currentTheme()) }, ...tail]}
			collapsible={!peer && body.trim().length > 0}
			preview={peer ? undefined : { lines: 3 }}
			term={() => ({
				message: card,
				expanded: peer || expanded?.() === true,
				sender: peer && typeof sender === "string" ? cleanText(sender).replace(/\s+/g, " ") : undefined,
			})}
		>
			{card.timestamp ? (
				<row gap="xs">
					<elapsed age={Date.now() - card.timestamp} format="short" />
					<text spans={[{ s: "dim", t: "ago" }]} />
				</row>
			) : undefined}
			{body.trim() ? <md text={body} /> : undefined}
		</card>
	);
}

registerToolPresenter<unknown, { outgoing?: IrcOutgoingTranscript }>("irc", {
	merge: true,
	call: defaultPresenter.call,
	result(result, state, args) {
		const message = outgoingMessage(args, result);
		if (!message) return defaultPresenter.result?.(result, state, args);
		const receipt = cleanText(resultText(result));
		return {
			head: { title: "IRC" },
			body: [<IrcMessageCard message={message} />, <text text={receipt} wrap="word" />],
			open: true,
			preview: "none",
			term: { look: "irc-send" },
		};
	},
});
