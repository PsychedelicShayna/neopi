/** @jsxImportSource @oh-my-pi/pi-tui */
import { computed, For, type JSXNode, type ScrollRequest } from "@oh-my-pi/pi-tui";
import { visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { stableKey } from "../../ui/overlays/pickers/format";
import { clockTime } from "../view-model/overlays/irc-viewer";
import { agentColored, agentTinted } from "../../ui/tools/agent-identity";

import { sanitizeDisplaySingleLine, sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { type IrcLogEntry, ircRemoteAgentLabel, ircRemotePartyLabel } from "../../irc/irc-types";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { ircEntryId } from "../../irc/client-model";

/** Native message lists cap themselves at this share of the window height and scroll inside it. */
const NATIVE_FEED_MAX = 0.66;
/**
 * Most messages a native list mounts at once. Tern lays out every card it is given (a list of cards is never
 * virtualized), so a long history is shown a page at a time, with a row at each cut that opens the next page.
 */
const NATIVE_FEED_PAGE = 100;
/** Messages two consecutive native pages share, so the reader keeps their place across a page turn. */
const NATIVE_PAGE_OVERLAP = 10;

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

/** One message's rows in the row renderer: wrapped body, group and day breaks, and its total height. */
interface FeedBlock {
	body: readonly string[];
	day: boolean;
	joined: boolean;
	height: number;
}

/** A message's native card parts that never change: its node key and its Markdown body. */
interface NativeCard {
	key: string;
	body: string;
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
	#nativeScroll: ScrollRequest = { by: "end", n: 0 };
	#pendingPages = 0;
	#pendingLines = 0;
	#displayedSelection: string | undefined;

	/** Native cards by message, built once: an arrival or a cursor move must not rebuild every body. */
	readonly #cards = new WeakMap<IrcLogEntry, NativeCard>();
	/** The first message of the native page, which holds the page in place while not following. */
	#pageStart: string | undefined;
	/** Whether the last native page ended at the newest message. */
	#pageAtTail = true;
	/** Message ids by the node keys of the cards last described. */
	readonly #mounted = new Map<string, string>();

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
		this.#pageStart = undefined;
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
		const id = this.#mounted.get(key);
		const index = id === undefined ? -1 : entries.findIndex(entry => ircEntryId(entry) === id);
		if (index < 0) return false;
		this.select(entries, index);
		return true;
	}

	/**
	 * Mount the native page before (`-1`) or after (`1`) the current one, overlapping it, and select the
	 * message next to the old page so the terminal reveals where reading continues.
	 */
	turnPage(entries: readonly IrcLogEntry[], delta: -1 | 1): void {
		const selected = this.selected(entries);
		const [start, end] = this.#nativePage(entries, selected ? entries.indexOf(selected) : -1);
		const step = NATIVE_FEED_PAGE - NATIVE_PAGE_OVERLAP;
		if (delta < 0 ? start === 0 : end === entries.length) return;
		const next = delta < 0 ? Math.max(0, start - step) : Math.min(entries.length - NATIVE_FEED_PAGE, start + step);
		this.#pageStart = ircEntryId(entries[next]!);
		this.select(entries, delta < 0 ? start - 1 : end);
	}

	/**
	 * The [start, end) messages the native list mounts. Following, the newest page. Otherwise the page stays
	 * where it starts, taking arrivals while it ends at the newest message and the selection is on its last
	 * page, and moves only to keep the selection on it: a quarter page inside the edge the selection left by.
	 */
	#nativePage(entries: readonly IrcLogEntry[], selectedIndex: number): [number, number] {
		const total = entries.length;
		const last = Math.max(0, total - NATIVE_FEED_PAGE);
		let start = last;
		if (!this.#follow && selectedIndex >= 0) {
			const pageStart = this.#pageStart;
			let anchored = -1;
			if (pageStart !== undefined) {
				// A page whose first message the history dropped now starts at the oldest message kept.
				anchored = Math.max(
					0,
					entries.findIndex(entry => ircEntryId(entry) === pageStart),
				);
			}
			const margin = Math.floor(NATIVE_FEED_PAGE / 4);
			if (anchored < 0) start = selectedIndex - Math.floor(NATIVE_FEED_PAGE / 2);
			else if (selectedIndex < anchored) start = selectedIndex - margin;
			else if (selectedIndex >= anchored + NATIVE_FEED_PAGE) start = selectedIndex + 1 + margin - NATIVE_FEED_PAGE;
			else if (!(this.#pageAtTail && selectedIndex >= last)) start = anchored;
			start = Math.max(0, Math.min(last, start));
		}
		const end = Math.min(total, start + NATIVE_FEED_PAGE);
		this.#pageStart = total > 0 ? ircEntryId(entries[start]!) : undefined;
		this.#pageAtTail = end === total;
		return [start, end];
	}

	#card(entry: IrcLogEntry): NativeCard {
		let card = this.#cards.get(entry);
		if (!card) {
			const { message } = entry;
			card = { key: ircFeedNodeKey(entry), body: sanitizeDisplayText(message.groupText ?? message.body) };
			this.#cards.set(entry, card);
		}
		return card;
	}

	/** Keep the list mounted: Tern baselines the scroll counter on a new node. */
	view(
		source: () => {
			entries: readonly IrcLogEntry[];
			showCursor: boolean;
			name: (id: string) => string;
			traffic: boolean;
			empty: string;
		},
		act: (action: string, key: string) => void,
	): JSXNode {
		const page = computed(() => {
			const { entries, showCursor, name, traffic, empty } = source();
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
			const selectedIndex = selected ? entries.indexOf(selected) : -1;
			this.#position = { index: selectedIndex + 1, total: entries.length, below: 0 };
			const [start, end] = this.#nativePage(entries, selectedIndex);
			const selectedKey = selected ? this.#card(selected).key : null;

			this.#mounted.clear();
			const visible = entries.slice(start, end);
			for (const entry of visible) this.#mounted.set(this.#card(entry).key, ircEntryId(entry));
			return {
				visible,
				start,
				remaining: entries.length - end,
				selectedKey,
				selected,
				showCursor,
				traffic,
				name,
				empty,
				scroll: this.#nativeScroll,
				previous: entries[start - 1],
			};
		});
		return (
			<list
				key="feed"
				role="omp.irc.feed"
				selected={() => page().selectedKey}
				max={NATIVE_FEED_MAX}
				empty={() => [{ t: page().empty, s: "muted" }]}
				grow={1}
				scroll={() => page().scroll}
			>
				{() =>
					page().start > 0 ? (
						<text
							key="earlier"
							spans={[{ t: t("overlays.irc_client.show_earlier", { count: page().start }), s: "accent" }]}
							actions={{ click: "earlier" }}
							onAction={a => act(a, "earlier")}
						/>
					) : undefined
				}
				<For each={() => page().visible}>
					{(entry, index) => {
						const card = this.#card(entry);
						const { message } = entry;
						const group = computed(() => {
							const p = page();
							const i = index();
							return grouping((i ? p.visible[i - 1] : p.previous)?.message, message, p.traffic);
						});
						const header = () => index() === 0 || !group().joined;
						return (
							<>
								{() =>
									group().day ? (
										<rule
											key={"d" + card.key}
											label={[{ t: new Date(message.ts).toDateString(), s: "muted" }]}
										/>
									) : undefined
								}
								<card
									key={card.key}
									variant="bare"
									role="omp.irc.message"
									selected={() => page().showCursor && page().selected === entry}
									head={() => {
										if (!header()) return undefined;
										const { from, to } = entryParties(entry, page().name, page().traffic);
										return [
											{ t: from, s: "strong" },
											...(to === undefined ? [] : [{ t: " → ", s: "dim" }, { t: to }]),
											{ t: "  " + clockTime(message.ts).slice(0, 5), s: "dim mono" },
										];
									}}
									title={() => (header() ? undefined : clockTime(message.ts))}
									actions={{ click: "pick", dblclick: "open" }}
									onAction={a => act(a, card.key)}
								>
									<md text={card.body} />
									{() => {
										page();
										return entry.outcome === "failed" ? (
											<text
												spans={[
													{
														t: t("overlays.irc_client.delivery.failed", {
															error: sanitizeDisplaySingleLine(entry.error ?? ""),
														}),
														s: "error",
													},
												]}
											/>
										) : entry.outcome === "queued" ? (
											<text spans={[{ t: t("overlays.irc_viewer.irc_viewer_queued"), s: "muted" }]} />
										) : undefined;
									}}
								</card>
							</>
						);
					}}
				</For>
				{() =>
					page().remaining > 0 ? (
						<text
							key="newer"
							spans={[{ t: t("overlays.irc_client.show_newer", { count: page().remaining }), s: "accent" }]}
							actions={{ click: "newer" }}
							onAction={a => act(a, "newer")}
						/>
					) : undefined
				}
			</list>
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

	/**
	 * Select the message whose block starts nearest `rows` rendered rows away, as Traffic or a room lays it
	 * out. Only the blocks between the selection and that row are measured.
	 */
	#moveRows(entries: readonly IrcLogEntry[], delta: -1 | 1, rows: number): void {
		const selected = this.selected(entries);
		if (!selected) return;
		let next = entries.indexOf(selected) + delta;
		if (delta > 0) {
			// Rows from the selection's block to the start of `next`.
			let distance = this.#block(entries, next - 1).height;
			while (next < entries.length - 1 && distance < rows) distance += this.#block(entries, next++).height;
		} else if (next >= 0) {
			// Rows from the start of `next` to the selection's block.
			let distance = this.#block(entries, next).height;
			while (next > 0 && distance < rows) distance += this.#block(entries, --next).height;
		}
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

	/** Message `index`'s rows at the current width, as Traffic (by the last render) or a room lays them out. */
	#block(entries: readonly IrcLogEntry[], index: number): FeedBlock {
		const entry = entries[index]!;
		let body = this.#cache.get(entry);
		if (!body) {
			const text = sanitizeDisplayText(entry.message.groupText ?? entry.message.body);
			body = text.split("\n").flatMap(line => (line ? wrap(line, Math.max(1, this.#width - 2)) : [""]));
			this.#cache.set(entry, body);
		}
		const { day, joined } = grouping(entries[index - 1]?.message, entry.message, this.#traffic);
		// A blank line separates each group from the next; a day change adds its rule.
		const lead = index === 0 || joined ? 0 : 1 + Number(day);
		return { body, day, joined, height: lead + Number(!joined) + body.length };
	}

	#layout(entries: readonly IrcLogEntry[]): FeedLayout {
		const starts = [0];
		const grouped: boolean[] = [];
		const newDay: boolean[] = [];
		const bodies = entries.map((_, index) => {
			const { body, day, joined, height } = this.#block(entries, index);
			grouped.push(joined);
			newDay.push(day);
			starts.push(starts[starts.length - 1]! + height);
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
		const { bodies, grouped, newDay, starts } = this.#layout(entries);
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
		const theme = currentTheme();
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
							`${theme.symbols.box.horizontal.repeat(Math.floor(side / 2))}${date}${theme.symbols.box.horizontal.repeat(Math.ceil(side / 2))}`,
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
						`${rail}${agentColored(theme, message.from, theme.style("strong", sender))}${to}  ${theme.fg("dim", clockTime(message.ts).slice(0, 5))}`,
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
