import type { IrcLogEntry, IrcLogSource } from "@oh-my-pi/pi-tui/tools/irc";
import type { IrcUnreadSource } from "@oh-my-pi/pi-tui/status-line/types";

export const IRC_TRAFFIC_ID = "traffic";
type IrcRoomId = `room:${string}`;
type IrcDmId = `dm:${string}`;
type IrcSessionDmId = `session:${string}`;
export type IrcConversationId = typeof IRC_TRAFFIC_ID | IrcRoomId | IrcDmId | IrcSessionDmId;

export const IRC_NOTIFICATION_LEVELS = ["all", "mentions", "none"] as const;
export type IrcNotificationLevel = (typeof IRC_NOTIFICATION_LEVELS)[number];

export function ircRoomId(name: string): IrcRoomId {
	return `room:${name}`;
}

/** Participants are real IRC ids, not display names or the direction of a particular send. */
export function ircDmId(a: string, b: string): IrcDmId {
	return `dm:${JSON.stringify(a <= b ? [a, b] : [b, a])}`;
}

export function ircSessionDmId(sessionId: string): IrcSessionDmId {
	return `session:${sessionId}`;
}

export function ircSessionDmPeer(id: IrcConversationId): string | undefined {
	return id.startsWith("session:") ? id.slice(8) || undefined : undefined;
}

function dmPeers(id: IrcConversationId): readonly [string, string] | undefined {
	if (!id.startsWith("dm:")) return undefined;
	try {
		const value: unknown = JSON.parse(id.slice(3));
		if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string") {
			return [value[0], value[1]];
		}
	} catch {
		// Ignore stale or malformed persisted DM ids.
	}
	return undefined;
}

/** Undefined for a read-only third-party conversation or a non-DM view. */
export function otherIrcDmPeer(id: IrcConversationId, operatorId?: string): string | undefined {
	const peers = dmPeers(id);
	if (!peers || peers[0] === peers[1]) return undefined;
	if (peers[0] === operatorId) return peers[1];
	if (peers[1] === operatorId) return peers[0];
	return undefined;
}

/** Stable even when a later-settling fan-out leg replaces the projected representative. */
export function ircEntryId({ message }: IrcLogEntry): string {
	return message.fanoutId ?? message.id;
}

export function ircEntryConversationId({ message, broadcast }: IrcLogEntry): IrcConversationId {
	if (message.remote) return ircSessionDmId(message.remote.sessionId);
	if (message.group !== undefined) return ircRoomId(message.group);
	// A legacy `all` send isn't a DM with any particular recipient.
	if (broadcast || message.broadcast) return IRC_TRAFFIC_ID;
	return ircDmId(message.from, message.to);
}

interface IrcConversationSummary {
	readonly unread: number;
	readonly pinned: boolean;
	readonly lastMessageAt: number | undefined;
}

export type IrcClientConversation = IrcConversationSummary &
	(
		| { readonly kind: "room"; readonly id: IrcRoomId; readonly room: string }
		| { readonly kind: "dm"; readonly id: IrcDmId; readonly peers: readonly [string, string] }
		| { readonly kind: "session"; readonly id: IrcSessionDmId }
	);

/** Persist with the same session as the ledger; these are view positions, not another log. */
export interface IrcClientSnapshot {
	readonly lastConversation: IrcConversationId;
	readonly pinned: readonly IrcConversationId[];
	readonly read: readonly string[];
	/** Read in Traffic but not yet viewed in their own conversation; absent in older snapshots. */
	readonly skimmed?: readonly string[];
	readonly notifications?: readonly (readonly [IrcConversationId, IrcNotificationLevel])[];
}

export interface IrcClientModelOptions {
	operatorId?: string;
	rootId?: string;
	snapshot?: IrcClientSnapshot;
	onStateChange?: (state: IrcClientSnapshot) => void;
	roomNotificationDefault?: () => IrcNotificationLevel;
}

const MENTION_CONTINUATION = /[\p{L}\p{N}_/-]/u;
const MENTION_PREFIX = /[\p{L}\p{N}_@]/u;

function hasMention(text: string, handle: string): boolean {
	const token = `@${handle.toLowerCase()}`;
	let index = text.indexOf(token);
	while (index !== -1) {
		if (!MENTION_PREFIX.test(text[index - 1] ?? "") && !MENTION_CONTINUATION.test(text[index + token.length] ?? "")) {
			return true;
		}
		index = text.indexOf(token, index + token.length);
	}
	return false;
}

type NotificationEntry = Pick<IrcLogEntry, "outcome" | "broadcast"> & {
	message: Partial<
		Pick<IrcLogEntry["message"], "from" | "to" | "body" | "group" | "groupText" | "broadcast" | "remote">
	>;
};

/** One logical message: a send, or every leg of one fan-out. */
interface ProjectedRow {
	/** The leg it shows. */
	entry: IrcLogEntry;
	notified: boolean;
	readonly firstLeg: IrcLogEntry;
	/** Ledger ordinals of its first and latest legs; a trim through the row needs a rebuild. */
	readonly first: number;
	last: number;
	readonly legs: string[];
	/** Positions in Traffic and its conversation since their last rebuild (-1 when Traffic is its only view). */
	trafficIndex: number;
	conversationIndex: number;
}

/** The ledger the projection covers: its first entry's ordinal, length and end entries. */
interface ProjectedSource {
	readonly base: number;
	readonly length: number;
	readonly first: IrcLogEntry | undefined;
	readonly last: IrcLogEntry | undefined;
}

/** Prefer a successful leg over a failure, and the operator's own successful delivery when available. */
function replacesRepresentative(current: IrcLogEntry, leg: IrcLogEntry, operatorId: string | undefined): boolean {
	return leg.outcome !== "failed" && (current.outcome === "failed" || leg.message.to === operatorId);
}

const NO_ENTRIES: readonly IrcLogEntry[] = [];

/** Operator's per-session read/selection state over the existing bus ledger. */
export class IrcClientModel {
	readonly #read: Set<string>;
	readonly #skimmed: Set<string>;
	readonly #pinned: Set<IrcConversationId>;
	readonly #listeners = new Set<() => void>();
	readonly #pendingNotifications = new Set<string>();
	readonly #unsubscribe: () => void;
	readonly #notificationLevels: Map<IrcConversationId, IrcNotificationLevel>;
	#rows = new Map<string, ProjectedRow>();
	#observedLegs = new Set<string>();
	#traffic: IrcLogEntry[] = [];
	#conversations = new Map<IrcConversationId, IrcLogEntry[]>();
	/** Rows trimmed from the front of Traffic and of each conversation since the last rebuild. */
	#trafficBase = 0;
	readonly #conversationBases = new Map<IrcConversationId, number>();
	/**
	 * Projection arrays {@link entries} handed out. Readers cache by array identity,
	 * so an append or replacement copies a published array before changing it.
	 */
	readonly #published = new WeakSet<readonly IrcLogEntry[]>();
	#projected: ProjectedSource = { base: 0, length: 0, first: undefined, last: undefined };
	#lastConversation: IrcConversationId;
	#selected: IrcConversationId;
	/**
	 * Messages from others not yet viewed in their own conversation, per conversation,
	 * kept only while {@link trackUnviewed} is on. A running tally, not a ledger scan:
	 * the ledger keeps only its newest entries.
	 */
	readonly #unviewed = new Map<IrcConversationId, number>();
	#unviewedTotal = 0;
	#trackingUnviewed = false;
	#arrivedSinceOpen = false;
	#open = false;

	constructor(
		private readonly source: IrcLogSource,
		private readonly options: IrcClientModelOptions = {},
	) {
		const { snapshot } = options;
		this.#read = new Set(snapshot?.read);
		this.#skimmed = new Set(snapshot?.skimmed);
		this.#pinned = new Set(snapshot?.pinned);
		this.#notificationLevels = new Map(snapshot?.notifications);
		this.#lastConversation = snapshot?.lastConversation ?? IRC_TRAFFIC_ID;
		this.#selected = this.#lastConversation;
		// Hydrated entries are backlog, not fresh notifications.
		this.#refresh("hydrate");
		this.#unsubscribe = source.subscribe(() => {
			this.#refresh(this.#open ? "open" : "closed");
			this.#emit();
		});
	}

	get selected(): IrcConversationId {
		return this.#selected;
	}

	/** Normal Alt+I resumes or follows a notification; Alt+Shift+I explicitly opens Traffic. */
	open(mode: "resume" | "traffic" = "resume", target?: IrcConversationId): IrcConversationId {
		let notified: IrcConversationId | undefined;
		if (!target && mode === "resume" && this.#pendingNotifications.size > 0) {
			for (let i = this.#traffic.length - 1; i >= 0; i--) {
				const entry = this.#traffic[i]!;
				if (!this.#pendingNotifications.has(ircEntryId(entry))) continue;
				notified = ircEntryConversationId(entry);
				break;
			}
		}
		this.#open = true;
		this.#arrivedSinceOpen = false;
		this.#pendingNotifications.clear();
		this.select(target ?? (mode === "traffic" ? IRC_TRAFFIC_ID : (notified ?? this.#lastConversation)));
		return this.#selected;
	}

	close(): void {
		this.#open = false;
	}

	/** Explicit activation. Sidebar previews use entries(id) without changing selection or unread state. */
	select(id: IrcConversationId): void {
		this.#selected = id;
		// Persist explicit activation while the owning session is current; a
		// control-driven transition can unmount the client after the id changes.
		const moved = this.#lastConversation !== id;
		this.#lastConversation = id;
		if (this.#readConversation(id) || moved) this.#save();
		this.#emit();
	}

	/** Call when live arrivals are actually being viewed, not merely when the client is open. */
	markRead(id: IrcConversationId = this.#selected): void {
		if (!this.#readConversation(id)) return;
		this.#save();
		this.#emit();
	}

	/** Chronological logical messages, in the bus's send order (not delivery completion order). */
	entries(id: IrcConversationId = this.#selected): readonly IrcLogEntry[] {
		const entries = this.#projection(id);
		if (entries !== NO_ENTRIES) this.#published.add(entries);
		return entries;
	}

	/** Internal reads that never hand the array out, so they need no copy before the next append. */
	#projection(id: IrcConversationId): readonly IrcLogEntry[] {
		return id === IRC_TRAFFIC_ID ? this.#traffic : (this.#conversations.get(id) ?? NO_ENTRIES);
	}

	/** The latest live notification, even if its conversation has already been read. */
	latestNotification(): IrcLogEntry | undefined {
		for (let i = this.#traffic.length - 1; i >= 0; i--) {
			const entry = this.#traffic[i]!;
			if (this.#rows.get(ircEntryId(entry))?.notified) return entry;
		}
		return undefined;
	}

	unread(id: IrcConversationId = IRC_TRAFFIC_ID): number {
		let count = 0;
		for (const entry of this.#projection(id)) {
			if (this.#isUnread(entry)) count++;
		}
		return count;
	}

	/**
	 * Start or stop counting unviewed messages. Starting seeds the count from the
	 * ledger's entries that are unread, or were read only in Traffic; from then on
	 * it keeps climbing past the ledger's entry cap. Stopping discards it.
	 */
	trackUnviewed(enabled: boolean): void {
		if (enabled === this.#trackingUnviewed) return;
		this.#trackingUnviewed = enabled;
		this.#unviewed.clear();
		this.#unviewedTotal = 0;
		this.#arrivedSinceOpen = false;
		if (!enabled) return;
		for (const entry of this.#traffic) {
			if (this.#isUnread(entry) || this.#skimmed.has(ircEntryId(entry))) this.#countUnviewed(entry);
		}
	}

	/**
	 * Messages from others not yet viewed in their own conversation, messages
	 * between other agents included; 0 while {@link trackUnviewed} is off.
	 */
	unviewed(): number {
		return this.#unviewedTotal;
	}

	/** While tracking: a message from someone else arrived with the client closed, and it has not been opened since. */
	get arrivedSinceOpen(): boolean {
		return this.#arrivedSinceOpen;
	}

	/** Pinned first, then by newest activity; current room names also supply rooms with no messages. */
	conversations(rooms: readonly string[] = []): IrcClientConversation[] {
		// Reverse the ledger projection for recency without sorting by wall clock (which can repeat or regress).
		const ids = new Set<IrcConversationId>();
		for (let i = this.#traffic.length - 1; i >= 0; i--) ids.add(ircEntryConversationId(this.#traffic[i]!));
		for (const room of rooms) ids.add(ircRoomId(room));
		for (const id of this.#pinned) ids.add(id);
		// A counted conversation whose entries the ledger dropped stays listed, so viewing it can clear its count.
		for (const id of this.#unviewed.keys()) ids.add(id);
		const pinned: IrcClientConversation[] = [];
		const recent: IrcClientConversation[] = [];
		for (const id of ids) {
			if (id === IRC_TRAFFIC_ID) continue;
			const isPinned = this.#pinned.has(id);
			const summary = {
				pinned: isPinned,
				unread: this.unread(id),
				lastMessageAt: this.#projection(id).at(-1)?.message.ts,
			};
			const target = isPinned ? pinned : recent;
			if (id.startsWith("room:")) {
				target.push({ ...summary, kind: "room", id: id as IrcRoomId, room: id.slice(5) });
			} else if (ircSessionDmPeer(id)) {
				target.push({ ...summary, kind: "session", id: id as IrcSessionDmId });
			} else {
				const peers = dmPeers(id);
				if (peers) target.push({ ...summary, kind: "dm", id: id as IrcDmId, peers });
			}
		}
		return pinned.concat(recent);
	}

	setPinned(id: IrcConversationId, pinned: boolean): void {
		if (id === IRC_TRAFFIC_ID || this.#pinned.has(id) === pinned) return;
		if (pinned) this.#pinned.add(id);
		else this.#pinned.delete(id);
		this.#save();
		this.#emit();
	}

	notificationLevel(id: IrcConversationId): IrcNotificationLevel {
		if (id === IRC_TRAFFIC_ID) return "none";
		return (
			this.#notificationLevels.get(id) ??
			(id.startsWith("room:") ? (this.options.roomNotificationDefault?.() ?? "mentions") : "all")
		);
	}

	setNotificationLevel(id: IrcConversationId, level: IrcNotificationLevel): void {
		if (id === IRC_TRAFFIC_ID || this.#notificationLevels.get(id) === level) return;
		this.#notificationLevels.set(id, level);
		this.#save();
		this.#emit();
	}

	/** The same addressed-message predicate drives live cards and the Alt+I target. */
	notifies({ message, outcome, broadcast }: NotificationEntry): boolean {
		const operatorId = this.options.operatorId;
		const { from, to, group, remote } = message;
		if (!operatorId || !from || outcome === "failed") return false;
		if (remote ? remote.direction !== "inbound" : from === operatorId || to !== operatorId) return false;
		if (!remote && group === undefined && (broadcast || message.broadcast || from === this.options.rootId))
			return false;
		const id = remote
			? ircSessionDmId(remote.sessionId)
			: group === undefined
				? ircDmId(from, operatorId)
				: ircRoomId(group);
		const level = this.notificationLevel(id);
		if (level !== "mentions") return level === "all";
		const body = (group === undefined ? message.body : (message.groupText ?? message.body))?.toLowerCase();
		return (
			body !== undefined &&
			(hasMention(body, operatorId) || hasMention(body, "operator") || hasMention(body, "everyone"))
		);
	}

	snapshot(): IrcClientSnapshot {
		return {
			lastConversation: this.#lastConversation,
			pinned: [...this.#pinned],
			read: [...this.#read],
			skimmed: [...this.#skimmed],
			notifications: [...this.#notificationLevels],
		};
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	dispose(): void {
		this.#unsubscribe();
		this.#listeners.clear();
	}

	#refresh(mode: "hydrate" | "open" | "closed"): void {
		const entries = this.source.entries();
		const base = mode === "hydrate" ? undefined : this.#advance(entries, mode);
		if (base === undefined) this.#rebuild(entries, mode);
		this.#projected = { base: base ?? 0, length: entries.length, first: entries[0], last: entries.at(-1) };
	}

	/**
	 * Project only what the ledger trimmed from its front or added after the
	 * projected entries, returning the new first entry's ordinal; undefined when
	 * only a rebuild reproduces the projection.
	 */
	#advance(entries: readonly IrcLogEntry[], mode: "open" | "closed"): number | undefined {
		const { base, length, first, last } = this.#projected;
		if (length === 0 || entries.length === 0) return undefined;
		let trimmed = 0;
		if (entries[0] !== first) {
			const row = this.#rows.get(ircEntryId(entries[0]!));
			if (row?.firstLeg !== entries[0]) return undefined;
			trimmed = row.first - base;
			if (trimmed <= 0 || trimmed >= length) return undefined;
		}
		// The ledger only inserts and trims, so unchanged ends mean the projected entries between them are intact.
		const kept = length - trimmed;
		const cut = base + trimmed;
		if (entries.length < kept || entries[kept - 1] !== last || !this.#appendable(entries, kept, cut)) {
			return undefined;
		}
		if (trimmed > 0 && !this.#trim(cut)) return undefined;
		this.#append(entries, kept, cut, mode);
		return cut;
	}

	#rebuild(entries: readonly IrcLogEntry[], mode: "hydrate" | "open" | "closed"): void {
		const rows = new Map<string, ProjectedRow>();
		const observedLegs = new Set<string>();
		for (let ordinal = 0; ordinal < entries.length; ordinal++) {
			const entry = entries[ordinal]!;
			const key = ircEntryId(entry);
			const before = rows.get(key);
			const leg = entry.message.id;
			// Remember the policy at arrival time; changing it must not promote old chatter.
			const notified =
				before?.notified ||
				this.#rows.get(key)?.notified ||
				(mode !== "hydrate" && !this.#observedLegs.has(leg) && this.notifies(entry));
			observedLegs.add(leg);
			if (!before) {
				rows.set(key, {
					entry,
					notified,
					firstLeg: entry,
					first: ordinal,
					last: ordinal,
					legs: [leg],
					trafficIndex: -1,
					conversationIndex: -1,
				});
			} else {
				before.notified = notified;
				before.last = ordinal;
				before.legs.push(leg);
				// Map position remains the first send leg's.
				if (replacesRepresentative(before.entry, entry, this.options.operatorId)) before.entry = entry;
			}
		}
		const traffic: IrcLogEntry[] = [];
		const conversations = new Map<IrcConversationId, IrcLogEntry[]>();
		for (const [key, row] of rows) {
			const { entry } = row;
			row.trafficIndex = traffic.push(entry) - 1;
			const id = ircEntryConversationId(entry);
			if (
				this.#trackingUnviewed &&
				mode !== "hydrate" &&
				!this.#rows.has(key) &&
				entry.message.from !== this.options.operatorId
			) {
				this.#countUnviewed(entry);
				if (mode === "closed") this.#arrivedSinceOpen = true;
			}
			if (id !== IRC_TRAFFIC_ID) {
				const entries = conversations.get(id);
				if (entries) row.conversationIndex = entries.push(entry) - 1;
				else {
					conversations.set(id, [entry]);
					row.conversationIndex = 0;
				}
			}
			if (mode === "closed" && row.notified && !this.#rows.get(key)?.notified) this.#pendingNotifications.add(key);
		}
		for (const key of this.#pendingNotifications) {
			if (!rows.has(key)) this.#pendingNotifications.delete(key);
		}
		for (const key of this.#read) {
			if (!rows.has(key)) this.#read.delete(key);
		}
		for (const key of this.#skimmed) {
			if (!rows.has(key)) this.#skimmed.delete(key);
		}
		this.#rows = rows;
		this.#observedLegs = observedLegs;
		this.#traffic = traffic;
		this.#conversations = conversations;
		this.#trafficBase = 0;
		this.#conversationBases.clear();
	}

	/**
	 * Whether each leg in `entries` from `start` continues a row that survives the
	 * trim at ordinal `cut`, in that row's conversation. A rebuild keeps a trimmed
	 * row's state for its later leg and moves a rerouted row between views.
	 */
	#appendable(entries: readonly IrcLogEntry[], start: number, cut: number): boolean {
		let added: Map<string, IrcConversationId> | undefined;
		for (let index = start; index < entries.length; index++) {
			const entry = entries[index]!;
			const key = ircEntryId(entry);
			const row = this.#rows.get(key);
			if (row && row.first < cut) return false;
			const projected = row ? ircEntryConversationId(row.entry) : added?.get(key);
			const conversation = ircEntryConversationId(entry);
			if (projected === undefined) (added ??= new Map()).set(key, conversation);
			else if (projected !== conversation) return false;
		}
		return true;
	}

	/**
	 * Forget the rows whose every leg precedes ordinal `cut`, as a rebuild of the
	 * trimmed ledger would. False, changing nothing, when the trim splits a row's legs.
	 */
	#trim(cut: number): boolean {
		let removed = 0;
		for (const row of this.#rows.values()) {
			if (row.first >= cut) break;
			if (row.last >= cut) return false;
			removed++;
		}
		const trimmedConversations = new Map<IrcConversationId, number>();
		let remaining = removed;
		for (const [key, row] of this.#rows) {
			if (remaining-- === 0) break;
			this.#rows.delete(key);
			for (const leg of row.legs) this.#observedLegs.delete(leg);
			this.#pendingNotifications.delete(key);
			this.#read.delete(key);
			this.#skimmed.delete(key);
			if (row.conversationIndex < 0) continue;
			const id = ircEntryConversationId(row.entry);
			trimmedConversations.set(id, (trimmedConversations.get(id) ?? 0) + 1);
		}
		this.#traffic = this.#traffic.slice(removed);
		this.#trafficBase += removed;
		for (const [id, count] of trimmedConversations) {
			const entries = this.#conversations.get(id)!;
			if (count === entries.length) {
				this.#conversations.delete(id);
				this.#conversationBases.delete(id);
			} else {
				this.#conversations.set(id, entries.slice(count));
				this.#conversationBases.set(id, (this.#conversationBases.get(id) ?? 0) + count);
			}
		}
		return true;
	}

	/** The same projection as {@link #rebuild} over the whole ledger, touching only the entries from `start`. */
	#append(entries: readonly IrcLogEntry[], start: number, base: number, mode: "open" | "closed"): void {
		for (let index = start; index < entries.length; index++) {
			const entry = entries[index]!;
			const ordinal = base + index;
			const key = ircEntryId(entry);
			const row = this.#rows.get(key);
			const leg = entry.message.id;
			const wasNotified = row?.notified === true;
			const notified = wasNotified || (!this.#observedLegs.has(leg) && this.notifies(entry));
			this.#observedLegs.add(leg);
			if (mode === "closed" && notified && !wasNotified) this.#pendingNotifications.add(key);
			if (row) {
				row.notified = notified;
				row.last = ordinal;
				row.legs.push(leg);
				if (!replacesRepresentative(row.entry, entry, this.options.operatorId)) continue;
				row.entry = entry;
				this.#writableTraffic()[row.trafficIndex - this.#trafficBase] = entry;
				if (row.conversationIndex >= 0) {
					const id = ircEntryConversationId(entry);
					this.#writableConversation(id)[row.conversationIndex - (this.#conversationBases.get(id) ?? 0)] = entry;
				}
				continue;
			}
			const traffic = this.#writableTraffic();
			const id = ircEntryConversationId(entry);
			let conversationIndex = -1;
			if (id !== IRC_TRAFFIC_ID) {
				const conversation = this.#writableConversation(id);
				conversationIndex = (this.#conversationBases.get(id) ?? 0) + conversation.push(entry) - 1;
			}
			this.#rows.set(key, {
				entry,
				notified,
				firstLeg: entry,
				first: ordinal,
				last: ordinal,
				legs: [leg],
				trafficIndex: this.#trafficBase + traffic.push(entry) - 1,
				conversationIndex,
			});
			if (this.#trackingUnviewed && entry.message.from !== this.options.operatorId) {
				this.#countUnviewed(entry);
				if (mode === "closed") this.#arrivedSinceOpen = true;
			}
		}
	}

	#writableTraffic(): IrcLogEntry[] {
		if (this.#published.has(this.#traffic)) this.#traffic = this.#traffic.slice();
		return this.#traffic;
	}

	#writableConversation(id: IrcConversationId): IrcLogEntry[] {
		const current = this.#conversations.get(id);
		const entries = !current ? [] : this.#published.has(current) ? current.slice() : current;
		if (entries !== current) this.#conversations.set(id, entries);
		return entries;
	}

	#isUnread(entry: IrcLogEntry): boolean {
		const { remote, from } = entry.message;
		return (
			(remote?.direction === "inbound" || from !== this.options.operatorId) && !this.#read.has(ircEntryId(entry))
		);
	}

	#countUnviewed(entry: IrcLogEntry): void {
		const id = ircEntryConversationId(entry);
		this.#unviewed.set(id, (this.#unviewed.get(id) ?? 0) + 1);
		this.#unviewedTotal++;
	}

	#readConversation(id: IrcConversationId): boolean {
		const unviewed = this.#unviewed.get(id);
		let changed = unviewed !== undefined;
		if (unviewed !== undefined) {
			this.#unviewed.delete(id);
			this.#unviewedTotal -= unviewed;
		}
		for (const entry of this.#projection(id)) {
			const key = ircEntryId(entry);
			// Traffic shows every conversation's messages; the other views are the conversation itself.
			if (id !== IRC_TRAFFIC_ID) {
				if (this.#skimmed.delete(key)) changed = true;
			} else if (this.#isUnread(entry) && ircEntryConversationId(entry) !== IRC_TRAFFIC_ID) {
				this.#skimmed.add(key);
			}
			if (!this.#isUnread(entry)) continue;
			this.#read.add(key);
			changed = true;
		}
		return changed;
	}

	#save(): void {
		this.options.onStateChange?.(this.snapshot());
	}

	#emit(): void {
		for (const listener of this.#listeners) listener();
	}
}

/** The status line's side of the `irc_unread*` segments. */
export interface IrcUnreadStatusSink {
	setIrcUnreadSource(source: IrcUnreadSource | undefined): void;
	ircUnreadChanged(): boolean;
}

/**
 * Feed the status line's unread counter from `model` and repaint when a shown
 * value moves. The model counts only while the sink has a segment showing it.
 * Returns the detach.
 */
export function bindIrcUnreadStatus(
	model: IrcClientModel,
	sink: IrcUnreadStatusSink,
	requestRender: () => void,
): () => void {
	sink.setIrcUnreadSource({
		track: enabled => model.trackUnviewed(enabled),
		read: () => ({ count: model.unviewed(), fresh: model.arrivedSinceOpen }),
	});
	const unsubscribe = model.subscribe(() => {
		if (sink.ircUnreadChanged()) requestRender();
	});
	return () => {
		unsubscribe();
		sink.setIrcUnreadSource(undefined);
		model.trackUnviewed(false);
	};
}
