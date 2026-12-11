import { visibleWidth, wrapTextWithAnsi } from "@oh-my-pi/pi-tui";
import { compact, md, node, span, stableKey, text } from "@oh-my-pi/pi-tui/native/describe";
import { Memo } from "@oh-my-pi/pi-tui/native/memo";
import type { NativeChild, NativeNode, NativeScroll } from "@oh-my-pi/pi-tui/native/node";
import { agentColored, agentTinted } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { clockTime } from "@oh-my-pi/pi-tui/overlays/irc-viewer";
import { sanitizeDisplaySingleLine, sanitizeDisplayText } from "@oh-my-pi/pi-tui/overlays/extensions/display-text";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { type IrcLogEntry, ircRemoteAgentLabel, ircRemotePartyLabel } from "@oh-my-pi/pi-tui/tools/irc";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { ircEntryId } from "../../irc/client-model";

/** Native message lists cap themselves at this share of the window height and scroll inside it. */
const NATIVE_FEED_MAX = 0.66;

/** The sender's colour bar down the left of each message. */
const RAIL = "▎";
/** The selected message's gutter, in the accent so it never reads as Main's rail. */
const CURSOR = "▍";
/** Consecutive messages from one sender closer together than this share one header. */
const GROUP_WINDOW_MS = 5 * 60_000;

/** Whether `message` opens a new day after `previous`, and whether it continues `previous`'s group. */
function grouping(
	previous: IrcLogEntry["message"] | undefined,
	message: IrcLogEntry["message"],
	traffic: boolean,
): { day: boolean; joined: boolean } {
	const day = previous !== undefined && new Date(previous.ts).toDateString() !== new Date(message.ts).toDateString();
	const inbound = message.remote?.direction === "inbound";
	const joined =
		previous !== undefined &&
		!day &&
		previous.from === message.from &&
		previous.remote?.direction === message.remote?.direction &&
		previous.remote?.sessionId === message.remote?.sessionId &&
		previous.remote?.actingId === message.remote?.actingId &&
		previous.remote?.role === message.remote?.role &&
		message.ts - previous.ts < GROUP_WINDOW_MS &&
		(!(traffic || inbound) || previous.group === message.group) &&
		(!(traffic || (inbound && message.group === undefined)) || previous.to === message.to);
	return { day, joined };
}

/** Traffic identifies the remote session on each header; its own conversation already names it. */
function entryParties(entry: IrcLogEntry, name: (id: string) => string, traffic: boolean) {
	const { message, broadcast } = entry;
	const remote = message.remote;
	const label = remote && (traffic ? ircRemotePartyLabel(remote) : ircRemoteAgentLabel(remote));
	const from = remote?.direction === "inbound" && label !== undefined ? label : name(message.from);
	const to =
		remote?.direction === "outbound"
			? label
			: message.group && (traffic || remote?.direction === "inbound")
				? `#${message.group}`
				: traffic || remote?.direction === "inbound"
					? broadcast
						? "all"
						: name(message.to)
					: undefined;
	return { from: sanitizeDisplaySingleLine(from), to: to === undefined ? undefined : sanitizeDisplaySingleLine(to) };
}

/** The key a message's native card carries; entry ids hold `:` and `/`, which keypaths cannot. */
export function ircFeedNodeKey(entry: IrcLogEntry): string {
	return `m${stableKey(ircEntryId(entry))}`;
}

/** Where the selection and the viewport sit in the conversation, from the last render. */
export interface IrcFeedPosition {
	/** 1-based index of the selected message. */
	index: number;
	total: number;
	/** Messages wholly below the viewport. */
	below: number;
}

interface FeedLayout {
	bodies: (readonly string[])[];
	/** Whether each entry continues the previous sender's group (no header, no gap). */
	grouped: boolean[];
	/** Whether a day rule precedes each entry. */
	newDay: boolean[];
	/** First line of each entry's block (gap and day rule included); one extra end offset. */
	starts: number[];
}

/** Full message rows, with a stable scroll anchor independent of delivery settlement and cursor movement. */
export class IrcClientFeed {
	#cache = new WeakMap<IrcLogEntry, readonly string[]>();
	#width = 0;
	#height = 1;
	#follow = true;
	#selection: string | undefined;
	#reveal = false;
	#anchor: { id: string; line: number } | undefined;
	#offset = 0;
	#page = 0;
	#position: IrcFeedPosition = { index: 0, total: 0, below: 0 };
	/** Whether the last render grouped by route as well as sender (Traffic), so motions lay out the same rows. */
	#traffic = false;
	/** Scroll requests forwarded to Tern for motions that move the view and not the selection. */
	#nativeScroll: NativeScroll = { by: "end", n: 0 };
	#pendingPages = 0;
	#pendingLines = 0;
	#displayedSelection: string | undefined;
	readonly #native = new Memo();

	get following(): boolean {
		return this.#follow && this.#page >= 0;
	}

	/** The selection and viewport as of the last render. */
	get position(): IrcFeedPosition {
		return this.#position;
	}

	reset(entryId?: string): void {
		this.#follow = !entryId;
		if (!entryId) this.#nativeScroll = { by: "end", n: this.#nativeScroll.n + 1 };
		this.#selection = entryId;
		this.#displayedSelection = entryId;
		this.#reveal = !!entryId;
		this.#anchor = undefined;
		this.#offset = 0;
		this.#page = 0;
		this.#pendingPages = this.#pendingLines = 0;
	}

	selected(entries: readonly IrcLogEntry[]): IrcLogEntry | undefined {
		return (
			(this.#selection &&
				entries.find(entry => ircEntryId(entry) === this.#selection || entry.message.id === this.#selection)) ||
			entries.at(-1)
		);
	}

	/** Scroll the view a page without moving the selection (a preview has no cursor to move). */
	scrollPage(delta: -1 | 1): void {
		this.#page += delta * Math.max(1, this.#height - 1);
		this.#pendingPages += delta;
	}

	scrollHalfPage(delta: -1 | 1): void {
		this.scroll(delta, Math.max(1, Math.floor(this.#height / 2)));
	}

	/** Scroll the view without moving the selection. */
	scroll(delta: -1 | 1, lines = 1): void {
		this.#page += delta * lines;
		this.#pendingLines += delta * lines;
	}

	/**
	 * The pane size motions measure against when no rows are rendered (the native view, where the
	 * terminal lays out): `width` cells, `height` rows. A rendered frame overwrites both.
	 */
	measure(width: number, height: number): void {
		if (width !== this.#width) {
			this.#width = width;
			this.#cache = new WeakMap();
		}
		this.#height = Math.max(1, height);
	}

	/** Select the message a native card reports by its {@link ircFeedNodeKey}; false when it is gone. */
	selectNodeKey(entries: readonly IrcLogEntry[], key: string): boolean {
		const index = entries.findIndex(entry => ircFeedNodeKey(entry) === key);
		if (index < 0) return false;
		this.select(entries, index);
		return true;
	}

	/**
	 * The conversation as native nodes: a list that caps its height and scrolls itself, one card per message
	 * (a group's later messages headless), day rules between days. `selected` keeps the cursor in view; scroll
	 * motions travel as `scroll` requests, since the terminal owns the viewport. A click on a message sends
	 * `select`, a double-click `open`, keyed by {@link ircFeedNodeKey}.
	 */
	describe(
		entries: readonly IrcLogEntry[],
		showCursor: boolean,
		name: (id: string) => string,
		traffic: boolean,
		empty: string,
	): NativeNode {
		// The terminal owns the viewport here; a pending rows-only scroll must not leak into a later frame.
		if (this.#page < 0 && entries.length > 0) {
			this.#follow = false;
			// Pin the last frame, not a message that arrived before this frame.
			this.#selection ??= this.#displayedSelection ?? ircEntryId(entries.at(-1)!);
		}
		const steps = this.#pendingLines === 0 ? this.#pendingPages : this.#page;
		if (steps !== 0) {
			const by =
				this.#pendingLines === 0 ? (steps < 0 ? "page-up" : "page-down") : steps < 0 ? "line-up" : "line-down";
			this.#nativeScroll = { by, n: this.#nativeScroll.n + Math.abs(steps) };
		}
		this.#pendingPages = this.#pendingLines = 0;
		this.#page = 0;
		this.#traffic = traffic;
		const selected = this.selected(entries);
		this.#displayedSelection = selected && ircEntryId(selected);
		this.#position = { index: selected ? entries.indexOf(selected) + 1 : 0, total: entries.length, below: 0 };
		const selectedKey = selected ? ircFeedNodeKey(selected) : null;
		return this.#native.get(
			[entries, entries.length, selectedKey, showCursor, traffic, this.#nativeScroll, empty],
			() => {
				const children: NativeChild[] = [];
				for (let index = 0; index < entries.length; index++) {
					const entry = entries[index]!;
					const { day, joined } = grouping(entries[index - 1]?.message, entry.message, traffic);
					if (day) {
						children.push(
							node(
								"rule",
								{ label: [span(new Date(entry.message.ts).toDateString(), "muted")] },
								undefined,
								`d${index}`,
							),
						);
					}
					children.push(this.#describeEntry(entry, !joined, showCursor && entry === selected, name, traffic));
				}
				return {
					...node(
						"list",
						{
							role: "omp.irc.feed",
							selected: selectedKey,
							max: NATIVE_FEED_MAX,
							empty: [span(empty, "muted")],
							grow: 1,
						},
						children,
						"feed",
					),
					scroll: this.#nativeScroll,
				};
			},
		);
	}

	#describeEntry(
		entry: IrcLogEntry,
		head: boolean,
		chosen: boolean,
		name: (id: string) => string,
		traffic: boolean,
	): NativeNode {
		const { message, outcome, error } = entry;
		const { from, to } = entryParties(entry, name, traffic);
		const spans = [span(from, "strong")];
		if (to !== undefined) spans.push(span(" → ", "dim"), span(to));
		spans.push(span(`  ${clockTime(message.ts).slice(0, 5)}`, "dim mono"));
		const state =
			outcome === "failed"
				? text([
						span(
							t("overlays.irc_client.delivery.failed", { error: sanitizeDisplaySingleLine(error ?? "") }),
							"error",
						),
					])
				: outcome === "queued"
					? text([span(t("overlays.irc_viewer.irc_viewer_queued"), "muted")])
					: undefined;
		return node(
			"card",
			{
				variant: "bare",
				head: head ? spans : undefined,
				selected: chosen,
				role: "omp.irc.message",
				actions: { click: "pick", dblclick: "open" },
				title: head ? undefined : clockTime(message.ts),
			},
			compact([md(sanitizeDisplayText(message.groupText ?? message.body)), state]),
			ircFeedNodeKey(entry),
		);
	}

	move(entries: readonly IrcLogEntry[], delta: number): void {
		const selected = this.selected(entries);
		const index = selected ? entries.indexOf(selected) + delta : entries.length - 1;
		this.select(entries, index);
	}

	/** Move the selection by half the visible rows, always at least one message. */
	halfPage(entries: readonly IrcLogEntry[], delta: -1 | 1): void {
		this.#moveRows(entries, delta, Math.max(1, Math.floor(this.#height / 2)));
	}

	/** Move the selection by a page of visible rows (one row of overlap), always at least one message. */
	page(entries: readonly IrcLogEntry[], delta: -1 | 1): void {
		this.#moveRows(entries, delta, Math.max(1, this.#height - 1));
	}

	/** Select the message whose block starts nearest `rows` rendered rows away, as Traffic or a room lays it out. */
	#moveRows(entries: readonly IrcLogEntry[], delta: -1 | 1, rows: number): void {
		const selected = this.selected(entries);
		if (!selected) return;
		const index = entries.indexOf(selected);
		const { starts } = this.#layout(entries, this.#traffic);
		const target = starts[index]! + delta * rows;
		let next = index + delta;
		if (delta > 0) while (next < entries.length - 1 && starts[next]! < target) next++;
		else while (next > 0 && starts[next]! > target) next--;
		this.select(entries, next);
	}

	select(entries: readonly IrcLogEntry[], index: number): void {
		const entry = entries[Math.max(0, Math.min(entries.length - 1, index))];
		if (!entry) return;
		if (index >= entries.length - 1) this.reset();
		else {
			this.#selection = ircEntryId(entry);
			this.#follow = false;
			this.#reveal = true;
		}
	}

	#layout(entries: readonly IrcLogEntry[], traffic: boolean): FeedLayout {
		const width = this.#width;
		const starts = [0];
		const grouped: boolean[] = [];
		const newDay: boolean[] = [];
		const bodies = entries.map((entry, index) => {
			let body = this.#cache.get(entry);
			if (!body) {
				const text = sanitizeDisplayText(entry.message.groupText ?? entry.message.body);
				body = text.split("\n").flatMap(line => (line ? wrapTextWithAnsi(line, Math.max(1, width - 2)) : [""]));
				this.#cache.set(entry, body);
			}
			const { day, joined } = grouping(entries[index - 1]?.message, entry.message, traffic);
			grouped.push(joined);
			newDay.push(day);
			// A blank line separates each group from the next; a day change adds its rule.
			const lead = index === 0 || joined ? 0 : 1 + Number(day);
			starts.push(starts[starts.length - 1]! + lead + Number(!joined) + body.length);
			return body;
		});
		return { bodies, grouped, newDay, starts };
	}

	render(
		entries: readonly IrcLogEntry[],
		width: number,
		height: number,
		showCursor: boolean,
		name: (id: string) => string,
		traffic: boolean,
	): string[] {
		if (width !== this.#width) {
			this.#width = width;
			this.#cache = new WeakMap();
		}
		this.#height = height;
		this.#traffic = traffic;
		const { bodies, grouped, newDay, starts } = this.#layout(entries, traffic);
		const maxTop = Math.max(0, starts.at(-1)! - height);
		const anchor = this.#anchor ? entries.findIndex(entry => ircEntryId(entry) === this.#anchor?.id) : -1;
		let top = this.#follow ? maxTop : anchor >= 0 ? starts[anchor]! + this.#anchor!.line : this.#offset;
		const page = this.#page;
		this.#page = 0;
		this.#pendingPages = this.#pendingLines = 0;
		if (maxTop > 0 && page < 0 && top + page < maxTop) this.#selection ??= this.#displayedSelection;
		const selected = this.selected(entries);
		this.#displayedSelection = selected && ircEntryId(selected);
		if (this.#reveal && selected) {
			const index = entries.indexOf(selected);
			const start = starts[index]!;
			const end = starts[index + 1]!;
			if (start < top || end > top + height) top = start;
			this.#selection = ircEntryId(selected);
		}
		this.#reveal = false;
		top = Math.max(0, Math.min(maxTop, top + page));
		if (page !== 0) this.#follow = top === maxTop;
		this.#offset = top;
		const firstHidden = starts.findIndex((start, index) => index < entries.length && start >= top + height);
		this.#position = {
			index: selected ? entries.indexOf(selected) + 1 : 0,
			total: entries.length,
			below: firstHidden < 0 ? 0 : entries.length - firstHidden,
		};
		const output: string[] = [];
		for (let index = 0; index < entries.length; index++) {
			if (starts[index + 1]! <= top) continue;
			if (output.length >= height) break;
			const entry = entries[index]!;
			const { message } = entry;
			const chosen = showCursor && entry === selected;
			const rail = chosen ? theme.fg("accent", CURSOR) : agentColored(theme, message.from, RAIL);
			// The whole selected block is lit, padded so the band spans the pane.
			const paint = (line: string) =>
				chosen ? theme.bg("selectedBg", line + " ".repeat(Math.max(0, width - visibleWidth(line)))) : line;
			const rows: string[] = [];
			if (index > 0 && !grouped[index]) {
				if (newDay[index]) {
					const date = ` ${new Date(message.ts).toDateString()} `;
					const side = Math.max(0, width - visibleWidth(date));
					rows.push(
						theme.fg(
							"dim",
							`${theme.boxRound.horizontal.repeat(Math.floor(side / 2))}${date}${theme.boxRound.horizontal.repeat(Math.ceil(side / 2))}`,
						),
					);
				}
				rows.push("");
			}
			if (!grouped[index]) {
				const { from: sender, to: recipient } = entryParties(entry, name, traffic);
				const to = recipient === undefined ? "" : ` ${theme.fg("dim", "→")} ${recipient}`;
				rows.push(
					paint(
						`${rail}${agentColored(theme, message.from, theme.bold(sender))}${to}  ${theme.fg("dim", clockTime(message.ts).slice(0, 5))}`,
					),
				);
			}
			const { outcome, error } = entry;
			const state =
				outcome === "failed"
					? `  ${theme.fg("error", t("overlays.irc_client.delivery.failed", { error: sanitizeDisplaySingleLine(error ?? "") }))}`
					: outcome === "queued"
						? `  ${theme.fg("dim", t("overlays.irc_viewer.irc_viewer_queued"))}`
						: "";
			const body = bodies[index]!;
			for (let line = 0; line < body.length; line++) {
				const text = `${rail} ${agentTinted(theme, message.from, body[line]!)}${line === body.length - 1 ? state : ""}`;
				rows.push(paint(text));
			}
			const skip = Math.max(0, top - starts[index]!);
			if (output.length === 0) this.#anchor = { id: ircEntryId(entry), line: skip };
			for (const row of rows.slice(skip)) {
				if (output.length >= height) break;
				output.push(row);
			}
		}
		return output;
	}
}
