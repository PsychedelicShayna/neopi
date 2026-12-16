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

interface ProjectedRow {
	entry: IrcLogEntry;
	notified: boolean;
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
	#lastSourceLen = 0;
	#lastSourceFirst: IrcLogEntry | undefined;
	#lastSourceLast: IrcLogEntry | undefined;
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
		for (const entry of this.entries(id)) {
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
				lastMessageAt: this.entries(id).at(-1)?.message.ts,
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
		const sourceEntries = this.source.entries();
		const sourceLen = sourceEntries.length;
		const sourceFirst = sourceLen > 0 ? sourceEntries[0] : undefined;
		const sourceLast = sourceLen > 0 ? sourceEntries[sourceLen - 1] : undefined;

		// Fast path: nothing changed since the last refresh.
		if (
			mode !== "hydrate" &&
			sourceLen === this.#lastSourceLen &&
			sourceFirst === this.#lastSourceFirst &&
			sourceLast === this.#lastSourceLast
		) {
			return;
		}

		// Incremental append fast path: when new entries were only appended at the
		// tail of an existing non-empty log, update #rows/#traffic/#conversations
		// in O(delta) instead of rebuilding every Map, Set, and conversation list.
		if (
			mode !== "hydrate" &&
			this.#lastSourceLen > 0 &&
			sourceLen > this.#lastSourceLen &&
			sourceFirst === this.#lastSourceFirst &&
			sourceEntries[this.#lastSourceLen - 1] === this.#lastSourceLast
		) {
			for (let i = this.#lastSourceLen; i < sourceLen; i++) {
				const entry = sourceEntries[i]!;
				const key = ircEntryId(entry);
				const before = this.#rows.get(key);
				const leg = entry.message.id;
				const wasNotified = before?.notified === true;
				const notified = wasNotified || (!this.#observedLegs.has(leg) && this.notifies(entry));
				this.#observedLegs.add(leg);
				if (!before) {
					this.#rows.set(key, { entry, notified });
					this.#traffic.push(entry);
					const id = ircEntryConversationId(entry);
					if (this.#trackingUnviewed && entry.message.from !== this.options.operatorId) {
						this.#countUnviewed(entry);
						if (mode === "closed") this.#arrivedSinceOpen = true;
					}
					if (id !== IRC_TRAFFIC_ID) {
						const list = this.#conversations.get(id);
						if (list) list.push(entry);
						else this.#conversations.set(id, [entry]);
					}
					if (mode === "closed" && notified) this.#pendingNotifications.add(key);
				} else {
					before.notified = notified;
					if (
						entry.outcome !== "failed" &&
						(before.entry.outcome === "failed" || entry.message.to === this.options.operatorId)
					) {
						const prevEntry = before.entry;
						before.entry = entry;
						const tIdx = this.#traffic.lastIndexOf(prevEntry);
						if (tIdx >= 0) this.#traffic[tIdx] = entry;
						const id = ircEntryConversationId(entry);
						if (id !== IRC_TRAFFIC_ID) {
							const list = this.#conversations.get(id);
							if (list) {
								const cIdx = list.lastIndexOf(prevEntry);
								if (cIdx >= 0) list[cIdx] = entry;
							}
						}
					}
					if (mode === "closed" && notified && !wasNotified) this.#pendingNotifications.add(key);
				}
			}
			this.#lastSourceLen = sourceLen;
			this.#lastSourceFirst = sourceFirst;
			this.#lastSourceLast = sourceLast;
			return;
		}

		const rows = new Map<string, ProjectedRow>();
		const observedLegs = new Set<string>();
		for (const entry of sourceEntries) {
			const key = ircEntryId(entry);
			const before = rows.get(key);
			const leg = entry.message.id;
			// Remember the policy at arrival time; changing it must not promote old chatter.
			const notified =
				before?.notified ||
				this.#rows.get(key)?.notified ||
				(mode !== "hydrate" && !this.#observedLegs.has(leg) && this.notifies(entry));
			observedLegs.add(leg);
			if (!before) rows.set(key, { entry, notified });
			else {
				before.notified = notified;
				// Prefer a successful leg over a failure, and the operator's own
				// successful delivery when available. Map position remains the first send leg's.
				if (
					entry.outcome !== "failed" &&
					(before.entry.outcome === "failed" || entry.message.to === this.options.operatorId)
				) {
					before.entry = entry;
				}
			}
		}
		const traffic: IrcLogEntry[] = [];
		const conversations = new Map<IrcConversationId, IrcLogEntry[]>();
		for (const [key, row] of rows) {
			const { entry } = row;
			traffic.push(entry);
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
				if (entries) entries.push(entry);
				else conversations.set(id, [entry]);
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
		this.#lastSourceLen = sourceLen;
		this.#lastSourceFirst = sourceFirst;
		this.#lastSourceLast = sourceLast;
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
		for (const entry of this.entries(id)) {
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
