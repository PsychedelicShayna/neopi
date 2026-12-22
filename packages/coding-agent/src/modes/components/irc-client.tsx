/** @jsxImportSource @oh-my-pi/pi-tui */
import { computed, createRoot, signal, type JSXNode, type KeyEvent, type UiEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { pathTo, bubblePaste } from "@oh-my-pi/pi-tui/dispatch";
import { widgetContext, widgetFor, defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { boxBottom, boxRow, boxTop } from "@oh-my-pi/pi-tui/term/painters/picker";
import { visibleWidth, truncate } from "@oh-my-pi/pi-tui/text/width";
import { getKeybindings } from "../../config/keybindings/keybindings";
import type { KeyId } from "../../config/keybindings/key-id";
import { matchesAnyKey } from "../../config/keybindings/matchers";
import { MenuKeyReader, getMenuSearchVimMode } from "../../ui/keys/menu-navigation";
import { MenuSearchField } from "../../ui/keys/menu-search-field";
import { MenuSelection, MenuViewport, applyMenuMotion } from "../../ui/keys/menu-selection";
import { formatKeyHints } from "../../ui/keys/hints";
import { FuzzyQuery } from "../../utils/fuzzy";
import { Composer } from "../../ui/composer/composer";
import type { AutocompleteItem } from "../../ui/composer/autocomplete";
import { applyEdit, ActionButton } from "../../ui/overlays/panels/common";
import { termOf, boxRows } from "../../ui/styles/panels/common";
import { stableKey } from "../../ui/overlays/pickers/format";
import { clockTime } from "../view-model/overlays/irc-viewer";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { agentColored } from "../../ui/tools/agent-identity";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { STATUS_COLOR, STATUS_SYMBOL } from "../../ui/overlays/pickers/agent-hub-model";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { type IrcLogEntry, ircRemotePartyLabel, ircRemoteSessionLabel } from "../../irc/irc-types";
import { provenanceColor, uiProvenance, uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { t, type TranslationValues } from "@oh-my-pi/pi-utils/i18n";
import {
	IRC_NOTIFICATION_LEVELS,
	IRC_TRAFFIC_ID,
	type IrcClientConversation,
	type IrcClientModel,
	type IrcConversationId,
	ircDmId,
	ircEntryConversationId,
	ircEntryId,
	type IrcNotificationLevel,
	ircRoomId,
	ircSessionDmPeer,
	otherIrcDmPeer,
} from "../../irc/client-model";
import { IrcClientFeed } from "./irc-client-feed";
import { type IrcInviteAgent, type IrcInviteConfirmation, IrcInvitePickerComponent } from "./irc-invite-picker";

export interface IrcClientTarget {
	conversationId: IrcConversationId;
	entryId?: string;
}

const PERMISSIONS = ["receive", "send", "invite", "admin"] as const;
type Permission = (typeof PERMISSIONS)[number];
const JOIN_MODES = ["silent", "announce", "invisible"] as const;
type JoinMode = (typeof JOIN_MODES)[number];
type Capability = "invite" | "leave" | "notifications" | "mute" | "remove" | "permissions" | `join-${JoinMode}`;

export interface IrcClientMember extends IrcInviteAgent {
	agentType?: string;
	displayModelSlug?: string;
	activity?: string;
	color?(text: string): string;
	muted?: boolean;
	permissions?: Readonly<Record<Permission, boolean>>;
}

export interface IrcClientRoom {
	name: string;
	joined: boolean;
	/** Effective send right, even when the joined operator is invisible in members. */
	canSend?: boolean;
	notifications?: IrcNotificationLevel;
	members: readonly IrcClientMember[];
	capabilities?: readonly Capability[];
}

export type IrcClientAction =
	| { kind: "send"; conversationId: IrcConversationId; text: string }
	| { kind: "create"; room: string }
	| { kind: "join"; room: string; mode: JoinMode }
	| { kind: "leave"; room: string }
	| { kind: "notifications"; conversationId: IrcConversationId; level: IrcNotificationLevel }
	| { kind: "invite"; confirmation: IrcInviteConfirmation }
	| { kind: "mute"; room: string; memberId: string; muted: boolean }
	| { kind: "remove"; room: string; memberId: string }
	| { kind: "permission"; room: string; memberId: string; permission: Permission; enabled: boolean };

export interface IrcClientHost {
	operatorId?: string;
	operatorName: string;
	canCreate?: boolean;
	rooms(): readonly IrcClientRoom[];
	agents(): readonly IrcInviteAgent[];
	/** Resolve with the actual error text, or undefined only when the operation succeeded. */
	act(action: IrcClientAction): Promise<string | undefined> | string | undefined;
}

interface ClientOptions {
	model: IrcClientModel;
	host: IrcClientHost;
	native(): boolean;
	columns(): number;
	focused(): boolean;
	onClose(): void;
	maxRows(): number;
	viewerKeys?: readonly KeyId[];
	trafficKeys?: readonly KeyId[];
	quickReplyKeys?: readonly KeyId[];
	editDraft?(editor: Composer): Promise<void>;
}

type Page = "quick" | "dms" | "roster";
type Region = "sidebar" | "center" | "members";
type Shortcut = "roster" | "see_all" | "open_dms" | "new_room";
type SidebarRow =
	| { key: string; type: "group"; text: string }
	| { key: Shortcut; type: "shortcut"; text: string }
	| { key: IrcConversationId; type: "conversation"; text: string; conversation?: IrcClientConversation };

type Choice = { label: string; run?: () => void };
type Popup =
	| { title: string; type: "choices"; list: MenuSelection<Choice>; viewport: MenuViewport }
	| { title: string; type: "create"; input: MenuSearchField };

const FILTERS = ["all", "joined", "not_joined", "pinned", "unread"] as const;
const SORTS = ["activity", "name", "members"] as const;
const MIN_PANE_WIDTH = 16;
const NATIVE_SIDEBAR_MAX = "30ch";
const RECENT_DMS = 6;

function label(key: string, values?: TranslationValues): string {
	return t(`overlays.irc_client.${key}`, values);
}

function fit(text: string, width: number): string {
	const clipped = truncate(text, width);
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

function supports(room: IrcClientRoom, capability: Capability): boolean {
	return room.capabilities?.includes(capability) ?? false;
}

function matcher(query: string): (text: string) => boolean {
	if (!query) return () => true;
	const compiled = compileMenuRegex(query);
	if (compiled) return text => compiled.regex?.test(text) ?? false;
	const fuzzy = new FuzzyQuery(query);
	return text => fuzzy.match(text).matches;
}

export class IrcClientComponent {
	readonly #model: IrcClientModel;
	readonly #host: IrcClientHost;
	readonly #unsubscribe: () => void;
	readonly #keys = new MenuKeyReader();
	readonly #sidebar = new MenuSelection<SidebarRow>([], {
		getKey: item => item.key,
		getSearchText: item => item.text,
		isDisabled: item => item.type === "group",
	});
	readonly #members = new MenuSelection<IrcClientMember>([], {
		getKey: member => member.id,
		getSearchText: member => member.name,
	});
	readonly #sidebarView = new MenuViewport();
	readonly #membersView = new MenuViewport();
	readonly #roster = new MenuSelection<IrcClientConversation & { kind: "room" }>([], {
		getKey: item => item.id,
		getSearchText: item => item.room,
	});
	readonly #rosterView = new MenuViewport();
	readonly #search = new MenuSearchField();
	readonly #messageSearch = new MenuSearchField();
	#messageMatches: { entries: readonly IrcLogEntry[]; query: string; result: readonly IrcLogEntry[] } | undefined;
	#messageQuery = "";
	#feedHit: { left: number; right: number; bottom: number } | undefined;
	#editingDraft = false;
	readonly #feed = new IrcClientFeed();
	readonly #previewFeed = new IrcClientFeed();
	readonly #editors = new Map<IrcConversationId, Composer>();
	readonly #invite: IrcInvitePickerComponent;
	#popup: Popup | undefined;
	#open = false;
	#opening = 0;
	#disposed = false;

	#page: Page = "quick";
	#region: Region = "sidebar";
	#quickReply = false;
	/** Insert mode: the composer has the keys. Otherwise the message list does, and no key edits the draft. */
	#insert = false;
	/** One-shot explanation for a key that could not act (insert in a watched room), cleared by the next key. */
	#notice: string | undefined;
	#filter = 0;
	#sort = 0;
	#previewEnabled = false;
	#previousDisplay: IrcConversationId | undefined;
	#membersFor: IrcConversationId | undefined;
	#rooms = new Map<string, IrcClientRoom>();
	#names = new Map<string, string>();
	#lastVisibleRoom: IrcConversationId | undefined;
	#sidebarRows = 1;
	#busy = false;
	#error: string | undefined;
	get focused() {
		return this.options.focused();
	}
	readonly #revision = signal(0);
	readonly #releaseEditors: (() => void)[] = [];
	refresh() {
		this.#invalidate();
	}
	#invalidate() {
		if (this.#open) this.#revision.set(this.#revision.peek() + 1);
	}

	constructor(private readonly options: ClientOptions) {
		this.#model = options.model;
		this.#host = options.host;
		this.#invite = new IrcInvitePickerComponent({
			getRoomRoster: room => ({
				agents: this.#host.agents(),
				memberIds: new Set(
					this.#host
						.rooms()
						.find(candidate => candidate.name === room)
						?.members.map(member => member.id),
				),
			}),
			onConfirm: confirmation => {
				void this.#act({ kind: "invite", confirmation });
			},
			onClose: () => this.#invalidate(),
			native: options.native,
			maxRows: options.maxRows,
		});
		this.#unsubscribe = this.#model.subscribe(() => {
			this.#invalidate();
		});
	}

	open(mode: "resume" | "traffic" | "quickReply" = "resume", target?: IrcClientTarget): void {
		if (this.#disposed) return;
		this.#open = true;
		this.#opening++;
		this.#dismissTransient();
		this.#page = "quick";
		if (mode === "quickReply") {
			const entry = this.#model.latestNotification();
			if (entry) {
				const conversationId = this.#replyConversation(entry);
				if (conversationId) {
					target = { conversationId, entryId: ircEntryId(entry) };
					this.#quickReply = true;
					this.#insert = true;
				}
			}
		}
		this.#region = mode === "traffic" || target ? "center" : "sidebar";
		const previous = this.#model.selected;
		const id = this.#model.open(mode === "traffic" ? "traffic" : "resume", target?.conversationId);
		if (mode === "traffic" || target || previous !== id) this.#feed.reset(target?.entryId);
		this.#refresh(id);
		this.#invalidate();
	}

	close(): void {
		if (!this.#open) return;
		this.#open = false;
		this.#dismissTransient();
		this.#model.close();
	}

	dispose(): void {
		this.close();
		this.#disposed = true;
		this.#unsubscribe();
		for (const release of this.#releaseEditors.splice(0)) release();
		this.#editors.clear();
	}

	#dismissTransient(): void {
		this.#quickReply = false;
		this.#insert = false;
		this.#notice = undefined;
		this.#keys.reset();
		this.#popup = undefined;
		this.#invite.close();
		this.#search.restoreNavigation({ value: "", query: "", focused: false });
		this.#messageSearch.restoreNavigation({ value: "", query: "", focused: false });
		this.#syncMessageSearch();
		this.#previewEnabled = false;
	}

	#name(id: string): string {
		return id === this.#host.operatorId ? this.#host.operatorName : (this.#names.get(id) ?? id);
	}

	#syncMessageSearch(): void {
		const query = this.#messageSearch.value;
		if (query === this.#messageQuery) return;
		this.#messageQuery = query;
		this.#messageMatches = undefined;
		this.#feed.reset();
	}

	#entries(id = this.#model.selected): readonly IrcLogEntry[] {
		const entries = this.#model.entries(id);
		if (id !== this.#model.selected || !this.#messageQuery) return entries;
		const query = this.#messageQuery;
		const cached = this.#messageMatches;
		if (cached?.entries === entries && cached.query === query) return cached.result;
		const match = matcher(query);
		const result = entries.filter(({ message }) =>
			match(
				`${sanitizeDisplaySingleLine(message.remote?.direction === "inbound" ? ircRemotePartyLabel(message.remote) : this.#name(message.from))}: ${message.groupText ?? message.body}`,
			),
		);
		this.#messageMatches = { entries, query, result };
		return result;
	}

	async #editDraft(editor: Composer): Promise<void> {
		if (this.#busy || this.#editingDraft || !this.options.editDraft) return;
		this.#editingDraft = true;
		this.#syncEditorSubmit();
		try {
			await this.options.editDraft(editor);
		} finally {
			this.#editingDraft = false;
			this.#syncEditorSubmit();
			if (this.#open) this.#invalidate();
		}
	}

	#title(id: IrcConversationId, compact = false): string {
		if (id === IRC_TRAFFIC_ID) return label("traffic");
		if (id.startsWith("room:")) return `#${sanitizeDisplaySingleLine(id.slice(5))}`;
		const sessionId = ircSessionDmPeer(id);
		if (sessionId) {
			const remote = this.#model.entries(id).at(-1)?.message.remote;
			// The sidebar is narrow: lead with the title and keep a short ID suffix so equal titles stay distinct.
			const short = sessionId.slice(-8);
			return sanitizeDisplaySingleLine(
				compact
					? remote?.title
						? `${remote.title} · ${short}`
						: `session ${short}`
					: ircRemoteSessionLabel(remote ?? { sessionId }),
			);
		}
		const other = otherIrcDmPeer(id, this.#host.operatorId);
		if (other) return sanitizeDisplaySingleLine(this.#name(other));
		const { message } = this.#model.entries(id)[0] ?? {};
		return message
			? `${sanitizeDisplaySingleLine(this.#name(message.from))} ↔ ${sanitizeDisplaySingleLine(this.#name(message.to))}`
			: label("direct");
	}

	#room(id: IrcConversationId): IrcClientRoom | undefined {
		return id.startsWith("room:") ? this.#rooms.get(id.slice(5)) : undefined;
	}

	#preview(): IrcConversationId | undefined {
		if (!this.#previewEnabled || this.#region !== "sidebar" || this.#page === "roster") return undefined;
		const choice = this.#sidebar.selectedItem;
		return choice?.type === "conversation" && choice.key !== this.#model.selected ? choice.key : undefined;
	}

	#canSend(id: IrcConversationId): boolean {
		const room = this.#room(id);
		return (
			this.#host.operatorId !== undefined &&
			(!!otherIrcDmPeer(id, this.#host.operatorId) || (room?.joined === true && room.canSend !== false))
		);
	}

	#replyConversation(entry: IrcLogEntry): IrcConversationId | undefined {
		const operator = this.#host.operatorId;
		if (!operator) return undefined;
		const { message } = entry;
		if (message.remote) return ircEntryConversationId(entry);
		if (message.group !== undefined) return ircRoomId(message.group);
		if (message.from !== operator) return ircDmId(operator, message.from);
		// An outgoing DM is already in the right conversation; a broadcast has no single recipient.
		return entry.broadcast || message.broadcast ? undefined : ircDmId(operator, message.to);
	}

	#refresh(preferred?: IrcConversationId): void {
		const rooms = this.#host.rooms();
		const agents = this.#host.agents();
		this.#rooms = new Map(rooms.map(room => [room.name, room]));
		this.#names = new Map(agents.map(agent => [agent.id, agent.name]));
		for (const room of rooms) for (const member of room.members) this.#names.set(member.id, member.name);
		const conversations = this.#model.conversations(rooms.map(room => room.name));
		const dms = conversations.filter(item => item.kind !== "room");
		const roomItems = conversations.filter(item => item.kind === "room");
		const query = this.#search.query;
		const match = matcher(query);
		const matchesRoom = (item: (typeof roomItems)[number]) =>
			match(item.room) || this.#rooms.get(item.room)?.members.some(member => match(member.name)) === true;
		const matchesDm = (item: (typeof dms)[number]) => match(this.#title(item.id));
		const asRow = (item: IrcClientConversation): SidebarRow => ({
			key: item.id,
			type: "conversation",
			conversation: item,
			text: this.#title(item.id, true),
		});
		const create: SidebarRow[] = this.#host.canCreate
			? [{ key: "new_room", type: "shortcut", text: label("new_room") }]
			: [];
		const quick: SidebarRow[] = [
			{ key: IRC_TRAFFIC_ID, type: "conversation", text: label("traffic") },
			{ key: "roster", type: "shortcut", text: label("roster") },
		];
		const filteredDms = query && this.#page !== "roster" ? dms.filter(matchesDm) : dms;
		const filteredRooms = query && this.#page !== "roster" ? roomItems.filter(matchesRoom) : roomItems;
		const overhead =
			1 +
			quick.length +
			create.length +
			1 +
			(dms.length ? 1 + Math.min(dms.length, RECENT_DMS) + Number(dms.length > RECENT_DMS) : 0);
		const roomSlots = Math.max(
			1,
			this.#sidebarRows - overhead - Number(filteredRooms.length > this.#sidebarRows - overhead),
		);
		const shownRooms = query ? filteredRooms : filteredRooms.slice(0, roomSlots);
		this.#lastVisibleRoom = shownRooms.at(-1)?.id;
		if (this.#page === "dms") {
			quick.length = 0;
			quick.push(...filteredDms.map(asRow));
		} else {
			if (filteredDms.length > 0) {
				quick.push({ key: "direct", type: "group", text: label("direct") });
				quick.push(...(query ? filteredDms : filteredDms.slice(0, RECENT_DMS)).map(asRow));
				if (!query && dms.length > RECENT_DMS)
					quick.push({ key: "open_dms", type: "shortcut", text: label("open_dms", { count: dms.length }) });
			}
			if (filteredRooms.length > 0) {
				quick.push({ key: "rooms", type: "group", text: label("rooms") }, ...shownRooms.map(asRow));
				if (shownRooms.length < filteredRooms.length)
					quick.push({ key: "see_all", type: "shortcut", text: label("see_all") });
			}
			quick.push(...create);
		}
		// A DM opened from a member may not have its first ledger row yet.
		const active = this.#model.selected;
		if (this.#page === "quick" && !query && active !== IRC_TRAFFIC_ID && !quick.some(item => item.key === active)) {
			const item = conversations.find(item => item.id === active);
			if (!item) quick.splice(2, 0, { key: active, type: "conversation", text: this.#title(active, true) });
		}
		if (this.#sidebar.setItems(quick, preferred ?? this.#sidebar.selectedKey)) this.#sidebarView.reveal();
		if (this.#page === "roster") {
			const roster = roomItems.filter(item => {
				if (!matchesRoom(item)) return false;
				const joined = this.#rooms.get(item.room)?.joined === true;
				switch (FILTERS[this.#filter]) {
					case "joined":
						return joined;
					case "not_joined":
						return !joined;
					case "pinned":
						return item.pinned;
					case "unread":
						return item.unread > 0;
					default:
						return true;
				}
			});
			if (SORTS[this.#sort] === "name") roster.sort((a, b) => a.room.localeCompare(b.room));
			else if (SORTS[this.#sort] === "members")
				roster.sort(
					(a, b) =>
						(this.#rooms.get(b.room)?.members.length ?? 0) - (this.#rooms.get(a.room)?.members.length ?? 0),
				);
			if (this.#roster.setItems(roster)) this.#rosterView.reveal();
		}
		const display = this.#displayId();
		if (display !== this.#previousDisplay) {
			this.#previousDisplay = display;
			this.#previewFeed.reset();
		}
		const nextMembers = display && this.#room(display)?.members;
		if (this.#members.setItems(nextMembers || [], this.#membersFor === display ? this.#members.selectedKey : ""))
			this.#membersView.reveal();
		this.#membersFor = display;
	}

	#displayId(): IrcConversationId | undefined {
		return this.#page === "roster" ? this.#roster.selectedItem?.id : (this.#preview() ?? this.#model.selected);
	}

	#editor(id: IrcConversationId): Composer {
		let editor = this.#editors.get(id);
		if (editor) return editor;
		editor = createRoot(dispose => {
			this.#releaseEditors.push(dispose);
			return new Composer({ autocompleteMaxVisible: 4 });
		});
		editor.setNativePlaceholder("> ");
		let candidates: AutocompleteItem[] = [];
		let tokenStart: string | undefined;
		const updateMention = (lines: readonly string[], row: number, col: number) => {
			const line = lines[row] ?? "";
			const prefix = /(?:^|[^\p{L}\p{N}_@/-])(@[\p{L}\p{N}_/-]*)$/u.exec(line.slice(0, col))?.[1];
			const room = this.#room(id);
			if (!prefix || !room) {
				tokenStart = undefined;
				return null;
			}
			const start = `${row}:${col - prefix.length}`;
			if (tokenStart !== start) {
				tokenStart = start;
				const handles = new Set(["everyone", ...room.members.map(member => member.name)]);
				candidates = [...handles].map(handle => ({
					value: `@${handle}`,
					label: sanitizeDisplaySingleLine(`@${handle}`),
				}));
			}
			const items = candidates.filter(candidate => candidate.value.toLowerCase().startsWith(prefix.toLowerCase()));
			return items.length ? { items, prefix } : null;
		};
		editor.setAutocomplete({
			getSuggestions: async (lines, row, col) => updateMention(lines, row, col),
			applyCompletion: (lines, row, col, item, prefix) => {
				const line = lines[row] ?? "";
				const start = col - prefix.length;
				const end = line.slice(col).match(/^[\p{L}\p{N}_/-]*/u)?.[0].length ?? 0;
				const insert = `${item.value} `;
				lines[row] = line.slice(0, start) + insert + line.slice(col + end);
				tokenStart = undefined;
				return { lines, cursorLine: row, cursorCol: start + insert.length };
			},
		});
		const composer = editor;
		editor.onSubmit = async (text, richText) => {
			if (text) {
				const sent = await this.#act({ kind: "send", conversationId: id, text });
				if (this.#disposed) return;
				if (sent || composer.text()) composer.addToHistory(text, richText);
				else composer.setRichText(richText ?? text);
			}
			if (this.#open) this.#invalidate();
		};
		this.#editors.set(id, editor);
		return editor;
	}

	#activate(id: IrcConversationId, queryMembership = true, entryId?: string): void {
		const room = this.#room(id);
		if (queryMembership && id.startsWith("room:") && !room?.joined) {
			const choices: Choice[] = [{ label: label("join.spy"), run: () => this.#activate(id, false, entryId) }];
			if (room)
				for (const mode of JOIN_MODES) {
					if (supports(room, `join-${mode}`))
						choices.push({
							label: label(`join.${mode}`),
							run: () => {
								void this.#act({ kind: "join", room: room.name, mode }, () =>
									this.#activate(id, false, entryId),
								);
							},
						});
				}
			this.#choices(this.#title(id), choices);
			return;
		}
		this.#dismissTransient();
		if (this.#page === "roster") this.#page = "quick";
		this.#region = "center";
		if (entryId || id !== this.#model.selected || this.#feed.following) this.#feed.reset(entryId);
		this.#model.select(id);
		this.#refresh(id);
	}

	#openRoster(anchor?: IrcConversationId): void {
		this.#dismissTransient();
		this.#page = "roster";
		this.#region = "center";
		this.#filter = 0;
		this.#sort = 0;
		this.#rosterView.setTop(undefined);
		this.#refresh();
		if (anchor && this.#roster.setSelectedKey(anchor)) this.#rosterView.reveal();
		this.#refresh();
	}

	#choices(title: string, choices: Choice[], defaultToBack = false): void {
		const back = label("back");
		choices.push({ label: back });
		const list = new MenuSelection(
			choices,
			{ getKey: choice => choice.label, getSearchText: choice => choice.label },
			defaultToBack ? back : undefined,
		);
		this.#popup = { title, type: "choices", list, viewport: new MenuViewport() };
		this.#keys.reset();
	}

	#create(): void {
		if (!this.#host.canCreate || this.#busy) return;
		const input = new MenuSearchField();
		input.focus();
		this.#popup = { title: label("new_room"), type: "create", input };
	}

	#inviteRoom(room: IrcClientRoom | undefined): void {
		if (!room || !supports(room, "invite") || this.#busy) return;
		this.#invite.open(room.name, room.name);
	}

	#isAddressedDm(id: IrcConversationId): boolean {
		return !!(otherIrcDmPeer(id, this.#host.operatorId) || (this.#host.operatorId && ircSessionDmPeer(id)));
	}

	#optionsFor(id: IrcConversationId): void {
		if (id === IRC_TRAFFIC_ID || this.#busy) return;
		const room = this.#room(id);
		const pinned = this.#model.conversations().some(item => item.id === id && item.pinned);
		const choices: Choice[] = [
			{ label: label(pinned ? "unpin" : "pin"), run: () => this.#model.setPinned(id, !pinned) },
		];
		if ((room && supports(room, "notifications")) || this.#isAddressedDm(id))
			choices.push({
				label: label("notifications"),
				run: () => {
					const current = this.#model.notificationLevel(id);
					this.#choices(
						label("notifications"),
						IRC_NOTIFICATION_LEVELS.map(level => ({
							label: `${level === current ? "✓ " : ""}${label(`level.${level}`)}`,
							run: () => {
								void this.#act({ kind: "notifications", conversationId: id, level });
							},
						})),
					);
				},
			});
		if (room && supports(room, "invite")) choices.push({ label: label("invite"), run: () => this.#inviteRoom(room) });
		if (room && supports(room, "leave"))
			choices.push({
				label: label("leave"),
				run: () => {
					this.#choices(
						this.#title(id),
						[
							{
								label: label("leave"),
								run: () => {
									void this.#act({ kind: "leave", room: room.name });
								},
							},
						],
						true,
					);
				},
			});
		this.#choices(this.#title(id), choices);
	}

	#memberMenu(room: IrcClientRoom, member: IrcClientMember): void {
		if (this.#busy) return;
		const id = ircRoomId(room.name);
		const choices: Choice[] = [];
		if (this.#canSend(id))
			choices.push({
				label: label("mention"),
				run: () => {
					this.#activate(id, false);
					this.#editor(id).insertText(`@${member.name} `);
				},
			});
		const operator = this.#host.operatorId;
		if (operator && operator !== member.id)
			choices.push({ label: label("direct_message"), run: () => this.#activate(ircDmId(operator, member.id)) });
		if (member.permissions && supports(room, "permissions")) {
			choices.push({ label: label("permissions"), run: () => this.#permissions(room, member) });
		}
		if (supports(room, "mute"))
			choices.push({ label: label(member.muted ? "unmute" : "mute"), run: () => this.#toggleMute(room, member) });
		if (supports(room, "remove"))
			choices.push({
				label: label("remove"),
				run: () => {
					this.#choices(
						sanitizeDisplaySingleLine(member.name),
						[
							{
								label: label("remove"),
								run: () => {
									void this.#act({ kind: "remove", room: room.name, memberId: member.id });
								},
							},
						],
						true,
					);
				},
			});
		if (choices.length) this.#choices(sanitizeDisplaySingleLine(member.name), choices);
	}

	#permissions(room: IrcClientRoom, member: IrcClientMember): void {
		const permissions = member.permissions;
		if (!permissions || !supports(room, "permissions")) return;
		this.#choices(
			label("permissions"),
			PERMISSIONS.map(permission => ({
				label: `${permissions[permission] ? currentTheme().symbols.symbol("checkbox.checked") : currentTheme().symbols.symbol("checkbox.unchecked")} ${label(`permission.${permission}`)}`,
				run: () => {
					void this.#act(
						{
							kind: "permission",
							room: room.name,
							memberId: member.id,
							permission,
							enabled: !permissions[permission],
						},
						() => {
							const current = this.#host.rooms().find(item => item.name === room.name);
							const updated = current?.members.find(item => item.id === member.id);
							if (current && updated) this.#permissions(current, updated);
						},
					);
				},
			})),
		);
	}

	#toggleMute(room: IrcClientRoom, member: IrcClientMember): void {
		if (supports(room, "mute"))
			void this.#act({ kind: "mute", room: room.name, memberId: member.id, muted: !member.muted });
	}

	/** Keep every composer unsubmittable while an action or external edit is in flight, at the
	 * editor boundary itself: a native Send that reaches the editor before the next repaint
	 * would otherwise replace the in-flight submission's recovery snapshot. */
	#syncEditorSubmit(): void {
		const blocked = this.#busy || this.#editingDraft;
		for (const editor of this.#editors.values()) editor.setDisableSubmit(blocked);
	}

	async #act(action: IrcClientAction, onSuccess?: () => void): Promise<boolean> {
		if (this.#busy) return false;
		const opening = this.#opening;
		this.#busy = true;
		this.#syncEditorSubmit();
		this.#error = undefined;
		this.#invalidate();
		let error: string | undefined;
		try {
			error = await this.#host.act(action);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			this.#busy = false;
			this.#syncEditorSubmit();
		}
		if (this.#disposed) return false;
		this.#error = error === undefined ? undefined : sanitizeDisplaySingleLine(error || label("action_failed"));
		if (this.#open) {
			if (error === undefined) {
				this.#refresh();
				if (opening === this.#opening) onSuccess?.();
			}
			this.#invalidate();
		}
		return error === undefined;
	}

	#cycle(delta: -1 | 1): void {
		const regions: Region[] = ["sidebar", "center"];
		const active = this.#page === "roster" ? this.#roster.selectedItem?.id : this.#model.selected;
		if (active && this.#room(active)?.members.length) regions.push("members");
		const current = regions.indexOf(this.#region);
		this.#region = regions[(current + delta + regions.length) % regions.length]!;
		this.#previewEnabled = false;
		this.#refresh();
	}

	#draftKey(editor: Composer, key: KeyEvent) {
		if (editor.handleDraftKey(key)) return;
		const field = editor.field;
		const path = pathTo([editor.node], field);
		widgetFor(field)?.key?.(field, key, widgetContext(path, { focus: () => {}, pageRows: this.options.maxRows() }));
	}
	handleInput(data: KeyEvent) {
		if (!this.#open || data.kind === "release") return;
		try {
			this.#handleInput(data);
		} finally {
			this.#invalidate();
		}
	}
	#handleInput(data: KeyEvent) {
		this.#notice = undefined;
		if (matchesAnyKey(data, this.options.viewerKeys ?? [])) {
			this.options.onClose();
			return;
		}
		if (matchesAnyKey(data, this.options.trafficKeys ?? [])) {
			this.open("traffic");
			return;
		}
		if (this.#invite.isOpen) {
			this.#invite.handleInput(data);
			return;
		}
		const kb = getKeybindings();
		if (this.#popup?.type === "create") {
			const popup = this.#popup;
			if (kb.matches(data, "tui.select.cancel")) this.#popup = undefined;
			else if (kb.matches(data, "tui.select.confirm")) {
				const room = popup.input.value.trim().replace(/^#/, "");
				if (!room || this.#busy || data.kind === "repeat" || data.afterPaste) return;
				void this.#act({ kind: "create", room }, () => {
					if (this.#popup === popup) this.#activate(ircRoomId(room), false);
				});
			} else if (!this.#busy) popup.input.handle(data);
			return;
		}
		if (this.#messageSearch.focused) {
			this.#messageSearch.handle(data);
			this.#syncMessageSearch();
			return;
		}
		if (this.#search.focused) {
			this.#search.handle(data);
			this.#previewEnabled = true;
			this.#refresh();
			return;
		}
		const action = this.#keys.read(data);
		if (this.#popup?.type === "choices") {
			const { list, viewport } = this.#popup;
			if (action && action !== "pending" && applyMenuMotion(action, list, viewport).handled) return;
			if (action && action !== "pending" && action.kind === "cancel") this.#popup = undefined;
			if (
				action &&
				action !== "pending" &&
				action.kind === "confirm" &&
				!(data.kind === "repeat" || data.afterPaste)
			) {
				const choice = list.selectedItem;
				this.#popup = undefined;
				choice?.run?.();
			}
			return;
		}
		if (matchesAnyKey(data, this.options.quickReplyKeys ?? [])) {
			if (!(data.kind === "repeat" || data.afterPaste) && this.#region === "center" && this.#page !== "roster") {
				const entry = this.#feed.selected(this.#entries());
				const id = entry && this.#replyConversation(entry);
				if (entry && id) {
					this.#activate(id, false, id === ircEntryConversationId(entry) ? ircEntryId(entry) : undefined);
					this.#quickReply = true;
					this.#insert = this.#canSend(id);
				}
			}
			return;
		}
		const listFocused = this.#page !== "roster" && this.#region === "center";
		// A denied quick reply must not turn type-ahead into room-management shortcuts.
		if (this.#quickReply && listFocused && !this.#canSend(this.#model.selected)) {
			if (action !== "pending" && action?.kind === "cancel") {
				this.#quickReply = false;
				this.#insert = false;
				return;
			}
			if (data.text || (action !== "pending" && action?.kind === "confirm")) return;
		}
		if (this.#insert && !(listFocused && this.#canSend(this.#model.selected))) this.#insert = false;
		// Only insert mode hands keys to the composer; in normal mode nothing reaches the draft.
		const editor = this.#insert ? this.#editor(this.#model.selected) : undefined;
		if (action && action !== "pending" && this.#page !== "roster") {
			if (action.kind === "page") {
				if (this.#preview()) this.#previewFeed.scrollPage(action.delta);
				else if (listFocused) this.#feed.page(this.#entries(), action.delta);
				else this.#feed.scrollPage(action.delta);
				return;
			}
			// In navigation, page the visible feed without first leaving the sidebar.
			if (!editor && (listFocused || this.#region === "sidebar")) {
				if (action.kind === "halfPage") {
					if (listFocused) this.#feed.halfPage(this.#entries(), action.delta);
					else (this.#preview() ? this.#previewFeed : this.#feed).scrollHalfPage(action.delta);
					return;
				}
				if (action.kind === "scroll") {
					(this.#preview() ? this.#previewFeed : this.#feed).scroll(action.delta);
					return;
				}
			}
		}
		if (action && action !== "pending" && action.kind === "context" && (action.delta < 0 || !editor?.completing())) {
			this.#cycle(action.delta);
			return;
		}
		if (action && action !== "pending" && action.kind === "cancel") {
			// Escape steps back toward the message list and never closes the viewer.
			if (editor?.completing()) this.#draftKey(editor, data);
			else if (editor) {
				this.#insert = false;
				this.#keys.reset();
			} else if (this.#messageSearch.value && this.#region === "center") {
				this.#messageSearch.restoreNavigation({ value: "", query: "", focused: false });
				this.#syncMessageSearch();
			} else if (this.#search.value) {
				this.#search.restoreNavigation({ value: "", query: "", focused: false });
				this.#refresh();
			} else if (this.#page !== "quick") {
				this.#page = "quick";
				this.#region = "sidebar";
				this.#previewEnabled = false;
				this.#refresh(this.#model.selected);
			} else if (this.#region !== "center") {
				this.#region = "center";
				this.#previewEnabled = false;
				this.#refresh();
			}
			return;
		}
		if (editor) {
			if (kb.matches(data, "app.editor.external")) {
				if (!(data.kind === "repeat" || data.afterPaste)) void this.#editDraft(editor);
			} else if (
				!this.#busy &&
				!this.#editingDraft &&
				!((data.kind === "repeat" || data.afterPaste) && kb.matches(data, "tui.input.submit"))
			)
				this.#draftKey(editor, data);
			return;
		}
		if (action === "pending") {
			// The message list answers a lone `g` at once; menus elsewhere keep Vim's `gg`.
			if (listFocused) {
				this.#keys.reset();
				this.#feed.select(this.#entries(), 0);
			}
			return;
		}
		if (action?.kind === "confirm" && (data.kind === "repeat" || data.afterPaste)) return;
		if (data.id === "q") {
			this.options.onClose();
			return;
		}
		const target = this.#displayId() ?? this.#model.selected;
		if (this.#region === "members") {
			if (action && applyMenuMotion(action, this.#members, this.#membersView).handled) return;
			const room = this.#room(target);
			const member = this.#members.selectedItem;
			if (data.id === "i") this.#inviteRoom(room);
			else if (room && member) {
				if (action?.kind === "confirm") this.#memberMenu(room, member);
				else if (data.id === "m") this.#toggleMute(room, member);
			}
			return;
		}
		if (this.#page === "roster" && this.#region === "center") {
			if (action && applyMenuMotion(action, this.#roster, this.#rosterView).handled) {
				this.#refresh();
				return;
			}
			if (action?.kind === "confirm" && this.#roster.selectedItem) this.#activate(this.#roster.selectedItem.id);
			else if (action?.kind === "search") this.#search.focus();
			else if (data.id === "f") {
				this.#filter = (this.#filter + 1) % FILTERS.length;
				this.#refresh();
			} else if (data.id === "s") {
				this.#sort = (this.#sort + 1) % SORTS.length;
				this.#rosterView.reveal();
				this.#refresh();
			} else this.#shortcuts(data, target);
			return;
		}
		if (this.#region === "sidebar") {
			if (action && applyMenuMotion(action, this.#sidebar, this.#sidebarView).handled) {
				this.#previewEnabled = true;
				this.#refresh();
				return;
			}
			const selected = this.#sidebar.selectedItem;
			if (action?.kind === "search") this.#search.focus();
			else if (action?.kind === "confirm") this.#confirmSidebar();
			else this.#shortcuts(data, selected?.type === "conversation" ? selected.key : target);
			return;
		}
		const entries = this.#entries();
		if (action?.kind === "search") {
			this.#messageSearch.focus();
			return;
		}
		const compose = data.id === "i" || (action?.kind === "confirm" && target !== IRC_TRAFFIC_ID);
		if (compose) {
			if (this.#canSend(target)) this.#insert = true;
			else {
				const room = this.#room(target);
				this.#notice =
					target === IRC_TRAFFIC_ID
						? label("notice.traffic")
						: room && !room.joined
							? label("notice.watching")
							: room
								? label("room_send_unavailable", { room: this.#title(target) })
								: label("read_only");
			}
		} else if (action?.kind === "move") this.#feed.move(entries, action.delta);
		else if (action?.kind === "boundary")
			this.#feed.select(entries, action.edge === "first" ? 0 : entries.length - 1);
		else if (action?.kind === "confirm" && target === IRC_TRAFFIC_ID) this.#openTrafficEntry();
		else this.#shortcuts(data, target);
	}

	/** Enter on the sidebar row under the cursor: open a conversation, or run a shortcut row. */
	#confirmSidebar(): void {
		const selected = this.#sidebar.selectedItem;
		if (selected?.type === "conversation") this.#activate(selected.key);
		else if (selected?.type === "shortcut") {
			switch (selected.key) {
				case "new_room":
					this.#create();
					break;
				case "roster":
					this.#openRoster();
					break;
				case "see_all":
					this.#openRoster(this.#lastVisibleRoom);
					break;
				case "open_dms":
					this.#page = "dms";
					this.#sidebarView.setTop(undefined);
					this.#refresh();
					this.#previewEnabled = true;
					break;
			}
		}
	}

	/** Enter on a Traffic message: open the conversation it belongs to, at that message. */
	#openTrafficEntry(): void {
		const entries = this.#entries();
		const entry = this.#feed.selected(entries);
		if (!entry) return;
		const id = ircEntryConversationId(entry);
		if (id === IRC_TRAFFIC_ID) return;
		const inConversation = this.#model.entries(id);
		this.#activate(
			id,
			true,
			ircEntryId(inConversation.at(-1) ?? entry) === ircEntryId(entry) ? undefined : ircEntryId(entry),
		);
	}

	#shortcuts(data: KeyEvent, id: IrcConversationId): void {
		const kb = getKeybindings();
		if (kb.matches(data, "app.session.pin")) this.#model.setPinned(id, true);
		else if (kb.matches(data, "app.session.unpin")) this.#model.setPinned(id, false);
		else if (data.id === "n") this.#create();
		else if (data.id === "o") this.#optionsFor(id);
		else if (data.id === "i") this.#inviteRoom(this.#room(id));
	}

	#readOnlyNotice(id: IrcConversationId, preview: boolean): string {
		if (preview) return label("preview_only");
		if (this.#quickReply && id.startsWith("room:")) return label("room_send_unavailable", { room: this.#title(id) });
		return label(ircSessionDmPeer(id) ? "session_read_only" : "read_only");
	}

	handleNativeEvent(event: UiEvent): void {
		if (!this.#open) return;
		try {
			this.#handleNativeEvent(event);
		} finally {
			this.#invalidate();
		}
	}

	#handleNativeEvent(event: UiEvent): void {
		this.#notice = undefined;
		if (this.#invite.isOpen) return;
		if (
			(event.type === "edit" || event.type === "undo") &&
			leafKey(event.key) === "create" &&
			this.#popup?.type === "create"
		) {
			this.#editField(this.#popup.input, event);
			return;
		}
		if (leafKey(event.key) === "search" && (event.type === "edit" || event.type === "undo")) {
			const search = this.#messageSearch.focused ? this.#messageSearch : this.#search;
			if (search.focused) this.#editField(search, event);
			if (search === this.#search) {
				this.#previewEnabled = true;
				this.#refresh();
			}
			this.#syncMessageSearch();
			return;
		}
		if (event.type === "action") {
			this.#blurSearch();
			if (event.act === "close") this.options.onClose();
			else if (event.act === "pick" || event.act === "open")
				this.#pickMessage(leafKey(event.key), event.act === "open");
			// The rows at a cut of a long message list turn the page of whichever list is shown, a preview's too.
			else if ((event.act === "earlier" || event.act === "newer") && this.#page !== "roster")
				(this.#preview() ? this.#previewFeed : this.#feed).turnPage(
					this.#entries(this.#displayId() ?? this.#model.selected),
					event.act === "earlier" ? -1 : 1,
				);
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		this.#blurSearch();
		const activate = event.type === "activate" && !this.#busy;
		const popup = this.#popup;
		switch (leafKey(event.key)) {
			case "choices": {
				if (popup?.type !== "choices") return;
				const index = Number(event.item.slice(1));
				if (!Number.isInteger(index) || !popup.list.visibleItems[index]) return;
				// False only when it is already selected: the second half of a double-click.
				popup.list.setSelectedIndex(index);
				if (activate) {
					const choice = popup.list.selectedItem;
					this.#popup = undefined;
					choice?.run?.();
				}
				return;
			}
			case "sidebar": {
				const row = this.#sidebar.visibleItems.find(candidate => `s${stableKey(candidate.key)}` === event.item);
				if (!row || row.type === "group") return;
				this.#sidebar.setSelectedKey(row.key);
				this.#region = "sidebar";
				this.#insert = false;
				this.#previewEnabled = true;
				this.#refresh();
				if (activate) this.#confirmSidebar();
				return;
			}
			case "roster": {
				const entry = this.#roster.visibleItems.find(candidate => `r${stableKey(candidate.id)}` === event.item);
				if (!entry) return;
				this.#roster.setSelectedKey(entry.id);
				this.#region = "center";
				this.#refresh();
				if (activate) this.#activate(entry.id);
				return;
			}
			case "members": {
				// Preview members are non-actionable: even the select half of a click would switch
				// region, drop the preview, and make a later activate resolve the active room.
				if (this.#preview()) return;
				const member = this.#members.visibleItems.find(candidate => `p${stableKey(candidate.id)}` === event.item);
				if (!member) return;
				const room = this.#room(this.#displayId() ?? this.#model.selected);
				this.#members.setSelectedKey(member.id);
				this.#region = "members";
				this.#insert = false;
				if (activate && room) this.#memberMenu(room, member);
				return;
			}
		}
	}

	/** A click on a message selects it as `j`/`k` would; a double-click then opens it as Enter does. */
	#pickMessage(key: string, open: boolean): void {
		if (this.#page === "roster" || this.#preview()) return;
		const entries = this.#entries();
		if (!this.#feed.selectNodeKey(entries, key)) return;
		this.#region = "center";
		this.#insert = false;
		if (!open) return;
		if (this.#model.selected === IRC_TRAFFIC_ID) this.#openTrafficEntry();
		else if (this.#canSend(this.#model.selected)) this.#insert = true;
	}

	#blurSearch(): void {
		// Keep the filter that produced the pointer target visible through select and activate.
		for (const search of [this.#messageSearch, this.#search]) {
			if (!search.focused) continue;
			search.acceptPreview();
		}
		this.#syncMessageSearch();
	}

	#hints(room: IrcClientRoom | undefined): string {
		const kb = getKeybindings();
		const keys = {
			move: getMenuSearchVimMode() ? "↑↓/jk" : "↑↓",
			page: getMenuSearchVimMode()
				? `${formatKeyHints(kb.keysFor("tui.select.halfPageDown"))}/${formatKeyHints(kb.keysFor("tui.select.halfPageUp"))}`
				: `${formatKeyHints(kb.keysFor("tui.select.pageUp"))}/${formatKeyHints(kb.keysFor("tui.select.pageDown"))}`,
			ends: getMenuSearchVimMode()
				? "g/G"
				: `${formatKeyHints(kb.keysFor("tui.select.first"))}/${formatKeyHints(kb.keysFor("tui.select.last"))}`,
			context: formatKeyHints(kb.keysFor("tui.select.nextContext")),
			confirm: formatKeyHints(kb.keysFor("tui.select.confirm")),
			search: formatKeyHints(kb.keysFor("tui.select.search")),
			submit: formatKeyHints(kb.keysFor("tui.input.submit")),
			external: formatKeyHints(kb.keysFor("app.editor.external")),
			scroll: `${formatKeyHints(kb.keysFor("tui.select.scrollUp"))}/${formatKeyHints(kb.keysFor("tui.select.scrollDown"))}`,
			cancel: formatKeyHints(kb.keysFor("tui.select.cancel")),
		};
		if (this.#region === "members")
			return `${label("hint.members", keys)}${room && supports(room, "invite") ? `  ${label("hint.invite")}` : ""}${room && supports(room, "mute") ? `  ${label("hint.mute")}` : ""}`;
		if (this.#page === "roster" && this.#region === "center") return label("hint.roster", keys);
		if (this.#region === "sidebar")
			return `${label("hint.sidebar", keys)}${this.#host.canCreate ? `  ${label("hint.create")}` : ""}${room && supports(room, "invite") ? `  ${label("hint.invite")}` : ""}`;
		const id = this.#model.selected;
		if (this.#insert)
			return `${label("hint.compose", keys)}${this.options.editDraft && keys.external ? ` · ${label("hint.external", keys)}` : ""}`;
		const scroll = getMenuSearchVimMode() ? ` · ${label("hint.scroll", keys)}` : "";
		if (this.#canSend(id)) return `${label("hint.normal", keys)}${scroll}`;
		const hint = `${label(id === IRC_TRAFFIC_ID ? "hint.traffic" : "hint.read_only", keys)}${scroll}`;
		const reply = formatKeyHints(this.options.quickReplyKeys ?? []);
		return reply ? `${hint} · ${label("hint.quick_reply", { reply })}` : hint;
	}

	#editField(field: MenuSearchField, event: Extract<UiEvent, { type: "edit" | "undo" }>) {
		if (event.type === "undo") field.undoDraft();
		else {
			const next = applyEdit({ text: field.value, cursor: field.cursor }, event);
			if (next) field.replaceDraft(next, true);
		}
	}
	#headingView(title: string, region: Region): JSXNode {
		const focused = this.focused && this.#region === region;
		return (
			<text
				spans={[
					{
						t: focused ? `${currentTheme().symbols.symbol("nav.cursor")} ${title}` : title,
						s: focused ? "accent strong" : "muted strong",
					},
				]}
			/>
		);
	}
	#sideView() {
		const items = this.#sidebar.visibleItems;
		const active = this.#model.selected;
		const selected =
			(this.#region === "sidebar" ? this.#sidebar.selectedKey : undefined) ??
			(items.some(row => row.key === active) ? active : undefined);
		this.#sidebarView.layout(
			items.map(() => 1),
			this.#sidebar.selectedIndex,
			this.#sidebarRows,
		);
		return (
			<col key="side" gap="xs" min={{ w: "22ch" }} max={{ w: NATIVE_SIDEBAR_MAX }} role="omp.irc.sidebar">
				{this.#headingView(label(this.#page === "dms" ? "open_dms_title" : "conversations"), "sidebar")}
				<list
					key="sidebar"
					selected={selected ? `s${stableKey(selected)}` : null}
					empty={label("no_dms")}
					actions={{ click: "select", dblclick: "activate" }}
					grow={1}
					max={{ w: NATIVE_SIDEBAR_MAX }}
				>
					{items.map(row => {
						const key = `s${stableKey(row.key)}`;
						if (row.type === "group")
							return <item key={key} label={[{ t: `─ ${row.text}`, s: "dim" }]} disabled />;
						const conversation = row.type === "conversation" ? row.conversation : undefined;
						const unread = conversation?.unread ?? (row.key === IRC_TRAFFIC_ID ? this.#model.unread() : 0);
						const quiet =
							row.type === "conversation" &&
							row.key !== IRC_TRAFFIC_ID &&
							this.#model.notificationLevel(row.key) === "none";
						const lead = `${conversation?.pinned ? "★ " : ""}${unread && conversation && conversation.kind !== "room" ? "✉ " : ""}`;
						const tone = unread && !quiet ? "accent" : row.key === active ? undefined : "muted";
						return (
							<item
								key={key}
								label={[
									{ t: lead + row.text, s: row.key === active ? `strong${tone ? ` ${tone}` : ""}` : tone },
								]}
								value={unread ? [{ t: String(unread), s: quiet ? "dim" : "accent" }] : undefined}
							/>
						);
					})}
				</list>
			</col>
		);
	}
	#rosterViewNode() {
		const selected = this.#roster.selectedKey;
		this.#rosterView.layout(
			this.#roster.visibleItems.map(() => 2),
			this.#roster.selectedIndex,
			this.#sidebarRows,
		);
		return (
			<col gap="xs" grow={1}>
				{this.#headingView(label("roster"), "center")}
				<text
					tone="muted"
					text={label("roster_view", {
						filter: label(`filter.${FILTERS[this.#filter]}`),
						sort: label(`sort.${SORTS[this.#sort]}`),
					})}
				/>
				<list
					key="roster"
					selected={selected ? `r${stableKey(selected)}` : null}
					empty={label("no_rooms")}
					actions={{ click: "select", dblclick: "activate" }}
					grow={1}
				>
					{this.#roster.visibleItems.map(entry => {
						const room = this.#rooms.get(entry.room);
						const details = [
							label("member_count", { count: room?.members.length ?? 0 }),
							label(room?.joined ? "joined" : "not_joined"),
						];
						if (room?.notifications) details.push(label(`level.${room.notifications}`));
						if (entry.lastMessageAt !== undefined) details.push(clockTime(entry.lastMessageAt));
						const quiet = this.#model.notificationLevel(entry.id) === "none";
						return (
							<item
								key={`r${stableKey(entry.id)}`}
								label={[{ t: `${entry.pinned ? "★ " : ""}${this.#title(entry.id)}`, s: "strong" }]}
								detail={[{ t: details.join(" · "), s: "muted" }]}
								value={
									entry.unread
										? [{ t: label("unread", { count: entry.unread }), s: quiet ? "dim" : "accent" }]
										: undefined
								}
							/>
						);
					})}
				</list>
			</col>
		);
	}
	#memberView(room: IrcClientRoom | undefined) {
		const selected = this.#region === "members" ? this.#members.selectedKey : undefined;
		this.#membersView.layout(
			this.#members.visibleItems.map(() => 3),
			this.#members.selectedIndex,
			this.#sidebarRows,
		);
		return (
			<col key="members" role="omp.irc.members" min={{ w: "24ch" }} max={{ w: "34ch" }} gap="xs">
				{this.#headingView(label("members"), "members")}
				<list
					key="members"
					selected={selected ? `p${stableKey(selected)}` : null}
					empty={label(room ? "no_members" : "no_room_selected")}
					actions={this.#preview() ? undefined : { click: "select", dblclick: "activate" }}
					grow={1}
				>
					{this.#members.visibleItems.map(member => {
						const tags = [];
						if (member.muted) tags.push(label("badge.muted"));
						if (member.permissions?.send === false) tags.push(label("badge.read_only"));
						if (member.permissions?.admin) tags.push(label("badge.admin"));
						const detail = [member.agentType, member.displayModelSlug ?? member.modelSlug, member.activity]
							.filter(Boolean)
							.join(" · ");
						return (
							<item
								key={`p${stableKey(member.id)}`}
								label={[
									{
										t: currentTheme().symbols.symbol(STATUS_SYMBOL[member.status]),
										s: STATUS_COLOR[member.status],
									},
									{ t: ` ${sanitizeDisplaySingleLine(member.name)}`, s: "strong" },
									...(tags.length ? [{ t: ` ${tags.join(" ")}`, s: "muted" }] : []),
								]}
								detail={[{ t: sanitizeDisplaySingleLine(detail), s: "muted" }]}
							/>
						);
					})}
				</list>
			</col>
		);
	}
	#conversationHeader(id: IrcConversationId, room: IrcClientRoom | undefined, preview: boolean) {
		const attributes: string[] = [];
		if (room?.members.length)
			attributes.push(
				`${label("member_count", { count: room.members.length })}: ${room.members.map(m => sanitizeDisplaySingleLine(m.name)).join(", ")}`,
			);
		if (room?.notifications) attributes.push(label(`level.${room.notifications}`));
		if (this.#isAddressedDm(id)) attributes.push(label(`level.${this.#model.notificationLevel(id)}`));
		return (
			<row key="heading" gap="sm" align="center" wrap>
				{this.#headingView(this.#title(id), "center")}
				{preview ? (
					<badge key="preview" text={label("preview")} tone="muted" />
				) : room ? (
					<badge
						key="room"
						text={label(room.joined ? "joined" : "watching")}
						tone={room.joined ? "success" : "warning"}
					/>
				) : undefined}
				{!preview && this.#canSend(id) && (
					<badge
						key="mode"
						text={t(this.#insert ? "status.vim.insert" : "status.vim.normal")}
						tone={this.#insert ? "success" : "accent"}
					/>
				)}
				{attributes.length > 0 && <text text={attributes.join(" · ")} tone="muted" truncate="end" />}
			</row>
		);
	}
	#composerView(id: IrcConversationId, preview: boolean) {
		if (preview || !this.#canSend(id))
			return id === IRC_TRAFFIC_ID ? undefined : (
				<text key="composer" tone="muted" text={this.#readOnlyNotice(id, preview)} />
			);
		const editor = this.#editor(id);
		const insert = this.focused && this.#region === "center" && this.#insert && !this.#messageSearch.focused;
		editor.setKeyPassthrough(!insert);
		editor.setDisableSubmit(!insert || this.#busy || this.#editingDraft);
		editor.setVim(getMenuSearchVimMode());
		editor.setMaxLines(Math.max(1, Math.floor(this.options.maxRows() / 4)));
		return <col key={`draft-${stableKey(id)}`}>{editor.node}</col>;
	}
	view(): JSXNode {
		const state = computed(() => {
			this.#revision();
			this.#sidebarRows = Math.max(1, this.options.maxRows() - 4);
			this.#refresh();
			if (this.#invite.isOpen) this.#invite.refresh();
			const id = this.#displayId() ?? this.#model.selected;
			const room = this.#room(id);
			const preview = !!this.#preview();
			const cols = this.options.columns();
			const sidebar = cols >= 2 * MIN_PANE_WIDTH + 1 || this.#region === "sidebar";
			const members = (cols >= 3 * MIN_PANE_WIDTH + 2 && !!room?.members.length) || this.#region === "members";
			return {
				id,
				room,
				preview,
				cols,
				sidebar,
				members,
				search: this.#messageSearch.focused ? this.#messageSearch : this.#search,
			};
		});
		const page = computed(() => {
			state();
			return this.#invite.isOpen
				? "invite"
				: (this.#popup ?? (this.#page === "roster" ? "roster" : this.#preview() ? "preview" : "feed"));
		});
		const native = this.options.native();
		const content = () => {
			const active = page();
			if (active === "invite") return this.#invite.view(() => this.focused);
			if (!native) return undefined;
			if (typeof active === "object")
				return (
					<card role="omp.irc.popup" head={active.title} max={{ w: "60ch" }}>
						{() => {
							state();
							if (active.type === "create")
								return (
									<input
										key="create"
										prompt={label("room_name")}
										text={active.input.value}
										cursor={active.input.cursor}
										sendable={false}
									/>
								);
							active.viewport.layout(
								active.list.items.map(() => 1),
								active.list.selectedIndex,
								this.#sidebarRows,
							);
							return (
								<list
									key="choices"
									selected={`c${active.list.selectedIndex}`}
									actions={{ click: "select", dblclick: "activate" }}
								>
									{active.list.visibleItems.map((choice, i) => (
										<item key={`c${i}`} label={choice.label} />
									))}
								</list>
							);
						}}
						{() => {
							state();
							return this.#error ? (
								<text tone="error" text={this.#error} />
							) : this.#busy ? (
								<text text={label("working")} />
							) : undefined;
						}}
					</card>
				);
			const feed = active === "preview" ? this.#previewFeed : this.#feed;
			return (
				<>
					<row key="head" justify="between" align="center">
						<text
							spans={[
								{ t: "IRC", s: "title" },
								{
									t: uiProvenanceSuffix("features", "irc-client"),
									s: provenanceColor(uiProvenance("features", "irc-client")),
								},
							]}
						/>
						<ActionButton
							id="close"
							nodeKey="esc-close"
							label={formatKeyHints(getKeybindings().keysFor("tui.select.cancel"))}
						/>
					</row>
					{() => {
						const { search } = state();
						return search.focused ? (
							<input key="search" text={search.value} cursor={search.cursor} sendable={false} prompt="/" />
						) : undefined;
					}}
					<row key="panes" gap="lg" align="stretch" grow={1} role="omp.irc.panes">
						{() => state().sidebar && this.#sideView()}
						<col key="center" grow={1} basis={0} role="omp.irc.center" gap="sm">
							{active === "roster" ? (
								() => {
									state();
									return this.#rosterViewNode();
								}
							) : (
								<>
									{() => {
										const { id, room, preview } = state();
										return this.#conversationHeader(id, room, preview);
									}}
									{feed.view(
										() => {
											const { id, preview, cols, sidebar, members } = state();
											feed.measure(
												Math.max(MIN_PANE_WIDTH, cols - Number(sidebar) * 30 - Number(members) * 32),
												Math.floor(this.options.maxRows() * 0.66),
											);
											const entries = this.#entries(id);
											return {
												entries,
												showCursor:
													this.focused &&
													this.#region === "center" &&
													!preview &&
													!this.#insert &&
													!this.#messageSearch.focused,
												name: id => this.#name(id),
												traffic: id === IRC_TRAFFIC_ID,
												empty: label(!preview && this.#messageQuery ? "no_matches" : "no_messages"),
											};
										},
										(act, key) => this.handleNativeEvent({ type: "action", key, act, mods: [] }),
									)}
									{() => {
										const { id, preview } = state();
										const entries = this.#entries(id);
										const selected = feed.selected(entries);
										return selected ? (
											<text
												key="position"
												tone="muted"
												text={label("position", {
													index: entries.indexOf(selected) + 1,
													total: entries.length,
												})}
											/>
										) : undefined;
									}}
									{() => {
										const { id, preview } = state();
										return this.#composerView(id, preview);
									}}
								</>
							)}
						</col>
						{() => state().members && this.#memberView(state().room)}
					</row>
					{() => {
						const { search, preview } = state();
						const query =
							this.#region === "center" && active !== "roster" ? this.#messageSearch.value : this.#search.value;
						const error = search.focused ? compileMenuRegex(search.value)?.error : undefined;
						const status = error
							? t("tui.components.search.invalid_regex", { error })
							: (this.#error ?? (this.#busy ? label("working") : this.#notice));
						if (this.focused && active === "feed" && !preview && !this.#messageQuery && feed.following)
							this.#model.markRead();
						return (
							<>
								{!search.focused && !!query && (
									<text
										key="query"
										text={`${label("search")}: ${sanitizeDisplaySingleLine(query)}`}
										tone="accent"
									/>
								)}
								{status && (
									<text
										key="status"
										text={status}
										tone={error || this.#error ? "error" : this.#notice ? "warning" : "muted"}
										wrap="word"
									/>
								)}
							</>
						);
					}}
					<text key="hints" text={() => this.#hints(state().room)} tone="muted" wrap="word" />
				</>
			);
		};
		return (
			<col
				role="omp.irc.client"
				gap="sm"
				grow={1}
				term={{ client: this }}
				onKey={key => {
					this.handleInput(key);
					return true;
				}}
				onEvent={event => this.handleNativeEvent(event)}
				onPaste={paste => {
					if (
						this.#insert &&
						!this.#busy &&
						!this.#editingDraft &&
						!this.#popup &&
						!this.#invite.isOpen &&
						this.#canSend(this.#model.selected)
					) {
						const editor = this.#editor(this.#model.selected);
						const field = editor.field;
						const path = pathTo([editor.node], field);
						if (!bubblePaste(path, paste))
							widgetFor(field)?.paste?.(
								field,
								paste,
								widgetContext(path, { focus: () => {}, pageRows: this.options.maxRows() }),
							);
					}
					return true;
				}}
			>
				{content}
			</col>
		);
	}
	paint(cx: PaintContext, node: UiNode) {
		this.#revision();
		const width = cx.width;
		const rows = this.#rows(cx, node, width);
		const hit = this.#feedHit;
		return {
			rows,
			hits: hit
				? [{ node, row: 2, col: hit.left, width: hit.right - hit.left, height: hit.bottom - 2, item: "feed" }]
				: [],
		};
	}
	wheel(delta: -1 | 1) {
		(this.#preview() ? this.#previewFeed : this.#feed).scroll(delta, 3);
		this.#invalidate();
	}
	#rows(cx: PaintContext, node: UiNode, width: number): readonly string[] {
		const theme = cx.theme;
		this.#feedHit = undefined;
		if (!this.#open || width < 5) return [];
		const height = Math.max(5, this.options.maxRows());
		this.#sidebarRows = height - 4;
		this.#refresh();
		if (this.#invite.isOpen) {
			this.#invite.refresh();
			const child = node.children()[0];
			if (!child) return [];
			const step = child.children().find(c => c.key() === "step");
			const title = step ? (step.props() as { text: string }).text : (child.props() as { head: string }).head;
			const content = child
				.children()
				.filter(c => c !== step)
				.flatMap(c => cx.paint(c, Math.max(1, width - 4)).rows);
			return boxRows(
				theme,
				this.focused ? theme.symbols.symbol("nav.cursor") + " " + title : title,
				content,
				width,
				this.focused ? "accent" : "border",
			);
		}
		if (this.#popup) return this.#renderPopup(width, height);
		const inner = width - 2;
		const id = this.#displayId() ?? this.#model.selected;
		const room = this.#room(id);
		const preview = this.#preview() !== undefined;
		const mainRows = height - 4;
		const showSidebar = inner >= 2 * MIN_PANE_WIDTH + 1 || this.#region === "sidebar";
		const showMembers = inner >= 3 * MIN_PANE_WIDTH + 2 || this.#region === "members";
		const sidebarWidth = showSidebar ? Math.min(26, Math.max(MIN_PANE_WIDTH, Math.floor(inner / 4))) : 0;
		const membersWidth = showMembers ? Math.min(32, Math.max(MIN_PANE_WIDTH, Math.floor(inner / 4))) : 0;
		const sideOnly = inner < 2 * MIN_PANE_WIDTH + 1 && showSidebar;
		const membersOnly = showMembers && inner < 3 * MIN_PANE_WIDTH + 2;
		const centerWidth = Math.max(1, inner - sidebarWidth - membersWidth - Number(showSidebar) - Number(showMembers));
		const centerLeft = 1 + sidebarWidth + Number(showSidebar);
		const columns: { region: Region; width: number; lines: readonly string[] }[] = [];
		if (showSidebar && !membersOnly) {
			const columnWidth = sideOnly ? inner : sidebarWidth;
			columns.push({ region: "sidebar", width: columnWidth, lines: this.#renderSidebar(columnWidth, mainRows) });
		}
		if (!sideOnly && !membersOnly) {
			columns.push({
				region: "center",
				width: centerWidth,
				lines:
					this.#page === "roster"
						? this.#renderRoster(centerWidth, mainRows)
						: this.#renderConversation(id, room, centerWidth, mainRows, preview, centerLeft, cx),
			});
		}
		if (showMembers) {
			const columnWidth = membersOnly ? inner : membersWidth;
			columns.push({
				region: "members",
				width: columnWidth,
				lines: this.#renderMembers(room, columnWidth, mainRows),
			});
		}
		// Only the activated conversation at the live edge marks arrivals read.
		if (
			!sideOnly &&
			!membersOnly &&
			this.focused &&
			this.#page !== "roster" &&
			!preview &&
			!this.#messageQuery &&
			this.#feed.following
		) {
			this.#model.markRead();
		}
		const vertical = theme.fg("border", theme.symbols.box.vertical);
		const activeVertical = theme.fg("accent", theme.symbols.box.vertical);
		const activeColumn = this.focused ? columns.findIndex(column => column.region === this.#region) : -1;
		// A shared separator belongs to both adjacent panes.
		const edges = Array.from({ length: columns.length + 1 }, (_, edge) =>
			activeColumn >= 0 && (edge === activeColumn || edge === activeColumn + 1) ? activeVertical : vertical,
		);
		const lines = [boxTop(theme, width, `IRC${uiProvenanceSuffix("features", "irc-client", true)}`)];
		for (let i = 0; i < mainRows; i++) {
			let line = edges[0]!;
			for (let index = 0; index < columns.length; index++) {
				const column = columns[index]!;
				line += fit(column.lines[i] ?? "", column.width) + edges[index + 1]!;
			}
			lines.push(line);
		}
		const search = this.#messageSearch.focused ? this.#messageSearch : this.#search;
		const hint = search.focused ? this.#searchHint(search) : theme.fg("dim", this.#hints(room));
		const query =
			this.#region === "center" && this.#page !== "roster" ? this.#messageSearch.value : this.#search.value;
		lines.push(
			boxRow(
				theme,
				width,
				!search.focused && query ? `${label("search")}: ${sanitizeDisplaySingleLine(query)}  ${hint}` : hint,
			),
		);
		const status = this.#error
			? theme.fg("error", this.#error)
			: this.#busy
				? label("working")
				: this.#notice
					? theme.fg("warning", this.#notice)
					: "";
		lines.push(boxRow(theme, width, status));
		lines.push(boxBottom(theme, width));
		return lines;
	}

	#heading(text: string, region: Region): string {
		const theme = currentTheme();
		const focused = this.focused && this.#region === region;
		const title = focused ? `${theme.symbols.symbol("nav.cursor")} ${text}` : text;
		return ` ${theme.fg(focused ? "accent" : "dim", theme.style("strong", title))}`;
	}

	#renderSidebar(width: number, height: number): string[] {
		const theme = currentTheme();
		const lines = [this.#heading(label(this.#page === "dms" ? "open_dms_title" : "conversations"), "sidebar")];
		const items = this.#sidebar.visibleItems;
		const window = this.#sidebarView.layout(
			items.map(() => 1),
			this.#sidebar.selectedIndex,
			height - 1,
		);
		for (let i = window.startIndex; i < window.endIndex; i++) {
			const item = items[i]!;
			if (item.type === "group") {
				lines.push(theme.fg("dim", ` ─ ${item.text}`));
				continue;
			}
			const cursor = this.#region === "sidebar" && i === this.#sidebar.selectedIndex;
			const active = item.type === "conversation" && item.key === this.#model.selected;
			const unread =
				item.type === "conversation"
					? (item.conversation?.unread ?? (item.key === IRC_TRAFFIC_ID ? this.#model.unread() : 0))
					: 0;
			const pin = item.type === "conversation" && item.conversation?.pinned ? "★ " : "";
			const envelope =
				unread && item.type === "conversation" && item.conversation && item.conversation.kind !== "room"
					? "✉ "
					: "";
			const quiet =
				item.type === "conversation" &&
				item.key !== IRC_TRAFFIC_ID &&
				this.#model.notificationLevel(item.key) === "none";
			const count = unread ? ` ${unread} ` : "";
			const text = fit(
				`${cursor ? "›" : active ? "▏" : " "} ${pin}${envelope}${item.text}`,
				Math.max(0, width - visibleWidth(count)),
			);
			const title = cursor
				? theme.fg("accent", theme.style("strong", text))
				: unread && !quiet
					? theme.fg("accent", text)
					: active
						? text
						: theme.fg("muted", text);
			lines.push(`${title}${quiet ? theme.fg("dim", count) : cursor || unread ? theme.fg("accent", count) : count}`);
		}
		if (items.length === 0) lines.push(` ${theme.fg("dim", label("no_dms"))}`);
		return lines;
	}

	#renderRoster(width: number, height: number): string[] {
		const theme = currentTheme();
		const list = this.#roster.visibleItems;
		const rows = [
			this.#heading(label("roster"), "center"),
			` ${theme.fg("muted", label("roster_view", { filter: label(`filter.${FILTERS[this.#filter]}`), sort: label(`sort.${SORTS[this.#sort]}`) }))}`,
		];
		const window = this.#rosterView.layout(
			list.map(() => 2),
			this.#roster.selectedIndex,
			height - 2,
		);
		let skip = window.lineOffset;
		for (let i = window.startIndex; i < window.endIndex; i++) {
			const item = list[i]!;
			const room = this.#rooms.get(item.room);
			const cursor = i === this.#roster.selectedIndex;
			const unread = item.unread ? `  ${label("unread", { count: item.unread })}` : "";
			const first = `${cursor ? "›" : " "} ${item.pinned ? "★ " : ""}${this.#title(item.id)}`;
			const count =
				this.#model.notificationLevel(item.id) === "none"
					? theme.fg("dim", unread)
					: cursor
						? theme.fg("accent", unread)
						: unread;
			const details = [
				label("member_count", { count: room?.members.length ?? 0 }),
				label(room?.joined ? "joined" : "not_joined"),
			];
			if (room?.notifications) details.push(label(`level.${room.notifications}`));
			if (item.lastMessageAt !== undefined) details.push(clockTime(item.lastMessageAt));
			const itemRows = [
				`${cursor ? theme.fg("accent", first) : first}${count}`,
				`   ${theme.fg("muted", details.join(" · "))}`,
			];
			rows.push(...itemRows.slice(skip));
			skip = 0;
		}
		if (!list.length) rows.push(` ${theme.fg("dim", label("no_rooms"))}`);
		return rows.slice(0, height).map(line => truncate(line, width));
	}

	#renderConversation(
		id: IrcConversationId,
		room: IrcClientRoom | undefined,
		width: number,
		height: number,
		preview: boolean,
		left: number,
		cx: PaintContext,
	): string[] {
		const theme = currentTheme();
		const entries = this.#entries(id);
		const canSend = !preview && this.#canSend(id);
		const traffic = id === IRC_TRAFFIC_ID;
		const listFocused = this.focused && this.#region === "center" && !preview;
		const badge = (text: string, color: "accent" | "success" | "warning" | "muted") =>
			theme.fg(color, theme.style("strong", `[${text}]`));
		const badges: string[] = [];
		if (preview) badges.push(badge(label("preview"), "muted"));
		else if (room) badges.push(room.joined ? badge(label("joined"), "success") : badge(label("watching"), "warning"));
		if (canSend)
			badges.push(this.#insert ? badge(t("status.vim.insert"), "success") : badge(t("status.vim.normal"), "accent"));
		const attributes: string[] = [];
		if (room?.members.length) {
			const names = room.members.map(member => sanitizeDisplaySingleLine(member.name)).join(", ");
			attributes.push(`${label("member_count", { count: room.members.length })}: ${names}`);
		}
		if (room?.notifications) attributes.push(label(`level.${room.notifications}`));
		if (this.#isAddressedDm(id)) attributes.push(label(`level.${this.#model.notificationLevel(id)}`));
		const heading = truncate(
			`${this.#heading(this.#title(id), "center")}  ${badges.join(" ")}${attributes.length ? theme.fg("dim", `  ${attributes.join(" · ")}`) : ""}`,
			width,
		);
		let composer: readonly string[] = [];
		if (canSend && height >= 5 && width >= 8) {
			const editor = this.#editor(id);
			editor.setVim(getMenuSearchVimMode());
			editor.setMaxLines(Math.max(1, Math.floor(height / 4)));
			composer = cx.paint(editor.node, width).rows.slice(0, height - 2);
		} else if (height >= 3 && !traffic) {
			composer = [theme.fg("dim", ` ${this.#readOnlyNotice(id, preview)}`)];
		}
		const feed = preview ? this.#previewFeed : this.#feed;
		// One row reports where the selection sits and what lies below it.
		const budget = Math.max(1, height - 2 - composer.length);
		this.#feedHit = { left, right: left + width, bottom: budget + 2 };
		const showMessageCursor = listFocused && !this.#insert && !this.#messageSearch.focused;
		const lines = feed.render(entries, width, budget, showMessageCursor, id => this.#name(id), traffic);
		if (!entries.length)
			lines.push(theme.fg("dim", ` ${label(!preview && this.#messageQuery ? "no_matches" : "no_messages")}`));
		while (lines.length < budget) lines.push("");
		const { index, total, below } = feed.position;
		const where = total ? theme.fg("dim", label("position", { index, total })) : "";
		const more = below > 0 && !feed.following ? theme.fg("accent", ` ${label("below", { count: below })}`) : "";
		const status = `${more}${more ? "  " : ""}${where}`;
		const rule = theme.fg(
			"border",
			theme.symbols.box.horizontal.repeat(Math.max(0, width - visibleWidth(status) - 1)),
		);
		return [heading, ...lines, truncate(`${rule} ${status}`, width), ...composer];
	}

	#renderMembers(room: IrcClientRoom | undefined, width: number, height: number): string[] {
		const theme = currentTheme();
		const lines = [this.#heading(label("members"), "members")];
		const members: readonly IrcClientMember[] = this.#members.visibleItems;
		const window = this.#membersView.layout(
			members.map(() => 3),
			this.#members.selectedIndex,
			height - 1,
		);
		let skip = window.lineOffset;
		for (let i = window.startIndex; i < window.endIndex; i++) {
			const member = members[i]!;
			const name = sanitizeDisplaySingleLine(member.name);
			const tags = [];
			if (member.muted) tags.push(label("badge.muted"));
			if (member.permissions?.send === false) tags.push(label("badge.read_only"));
			if (member.permissions?.admin) tags.push(label("badge.admin"));
			const details = [member.agentType, member.displayModelSlug ?? member.modelSlug].filter(Boolean).join(" · ");
			const memberRows = [
				`${i === this.#members.selectedIndex && this.#region === "members" ? theme.fg("accent", "›") : " "}${currentTheme().fg(STATUS_COLOR[member.status], currentTheme().symbols.symbol(STATUS_SYMBOL[member.status]))} ${member.color?.(name) ?? agentColored(currentTheme(), member.id, name)}${tags.length ? theme.fg("muted", ` ${tags.join(" ")}`) : ""}`,
				`   ${theme.fg("muted", sanitizeDisplaySingleLine(details))}`,
				`   ${theme.fg("dim", sanitizeDisplaySingleLine(member.activity ?? ""))}`,
			];
			lines.push(...memberRows.slice(skip));
			skip = 0;
		}
		if (!room) lines.push(` ${theme.fg("dim", label("no_room_selected"))}`);
		else if (!members.length) lines.push(` ${theme.fg("dim", label("no_members"))}`);
		return lines.slice(0, height).map(line => truncate(line, width));
	}

	#searchHint(field: MenuSearchField) {
		const error = compileMenuRegex(field.value)?.error;
		return (
			"/ " +
			sanitizeDisplaySingleLine(field.value) +
			(error ? "  " + t("tui.components.search.invalid_regex", { error }) : "")
		);
	}
	#renderPopup(width: number, height: number) {
		const theme = currentTheme();
		const popup = this.#popup!;
		const title = this.focused ? theme.symbols.symbol("nav.cursor") + " " + popup.title : popup.title;
		const lines: string[] = [];
		if (popup.type === "create") lines.push(popup.input.value || label("room_name"));
		else {
			const items = popup.list.visibleItems;
			const window = popup.viewport.layout(
				items.map(() => 1),
				popup.list.selectedIndex,
				height - 3,
			);
			for (let i = window.startIndex; i < window.endIndex; i++) {
				const choice = items[i]!;
				lines.push(i === popup.list.selectedIndex ? theme.fg("accent", "› " + choice.label) : "  " + choice.label);
			}
		}
		if (this.#error) lines.push(theme.fg("error", this.#error));
		else if (this.#busy) lines.push(label("working"));
		return boxRows(theme, title, lines, width, this.focused ? "accent" : "border");
	}
}
function leafKey(path: string) {
	return path.slice(path.lastIndexOf("/") + 1);
}
defineRolePainter("col", "omp.irc.client", (node, cx) =>
	termOf<{ client: IrcClientComponent }>(node).client!.paint(cx, node),
);
defineRoleWidget("col", "omp.irc.client", {
	mouse(node, mouse, _at, _cx, hit) {
		if (mouse.action !== "press" || hit.item !== "feed") return false;
		const delta = mouse.button === "wheel-up" ? -1 : mouse.button === "wheel-down" ? 1 : 0;
		if (!delta) return false;
		termOf<{ client: IrcClientComponent }>(node).client!.wheel(delta);
		return true;
	},
});
