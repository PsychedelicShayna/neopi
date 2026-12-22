import {
	applyMenuMotion,
	type AutocompleteItem,
	type Component,
	FuzzyQuery,
	getKeybindings,
	getMenuSearchVimMode,
	Input,
	isKeyRepeat,
	type KeyId,
	matchesKey,
	MenuKeyReader,
	MenuSearchField,
	MenuSelection,
	MenuViewport,
	truncateToWidth,
	visibleWidth,
} from "@oh-my-pi/pi-tui";
import { bottomBorder, row, topBorder } from "@oh-my-pi/pi-tui/chrome/overlay-box";
import { formatKeyHints } from "@oh-my-pi/pi-tui/key-hint-format";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { parseSgrMouse } from "@oh-my-pi/pi-tui/mouse";
import { agentColored } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { statusGlyph, statusGlyphSpan } from "@oh-my-pi/pi-tui/overlays/agent-hub-renderer";
import { col, compact, item, keyed, list, node, span, stableKey, text } from "@oh-my-pi/pi-tui/native/describe";
import {
	type DescribeContext,
	leafKey,
	type NativeChild,
	type NativeNode,
	type NativeScreen,
	type NativeUiEvent,
} from "@oh-my-pi/pi-tui/native/node";
import { escCloseButton } from "@oh-my-pi/pi-tui/native/overlay";
import { sanitizeDisplaySingleLine } from "@oh-my-pi/pi-tui/overlays/extensions/display-text";
import { clockTime } from "@oh-my-pi/pi-tui/overlays/irc-viewer";
import { type IrcLogEntry, ircRemotePartyLabel, ircRemoteSessionLabel } from "@oh-my-pi/pi-tui/tools/irc";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { getEditorTheme, theme } from "@oh-my-pi/pi-tui/theme";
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
	requestRender(): void;
	onClose(): void;
	maxRows(): number;
	viewerKeys?: readonly KeyId[];
	trafficKeys?: readonly KeyId[];
	quickReplyKeys?: readonly KeyId[];
	editDraft?(editor: CustomEditor): Promise<void>;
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
	| { title: string; type: "create"; input: Input };

const FILTERS = ["all", "joined", "not_joined", "pinned", "unread"] as const;
const SORTS = ["activity", "name", "members"] as const;
const SEARCH_THEME = { muted: (text: string) => theme.fg("muted", text) };
const MIN_PANE_WIDTH = 16;
const NATIVE_SIDEBAR_MAX = "30ch";
const RECENT_DMS = 6;

function label(key: string, values?: TranslationValues): string {
	return t(`overlays.irc_client.${key}`, values);
}

function fit(text: string, width: number): string {
	const clipped = truncateToWidth(text, width);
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

export class IrcClientComponent implements Component {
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
	readonly #editors = new Map<IrcConversationId, CustomEditor>();
	readonly #invite: IrcInvitePickerComponent;
	#popup: Popup | undefined;
	#open = false;
	#opening = 0;
	#disposed = false;
	#terminalCursor = false;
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
	focused = true;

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
			onClose: options.requestRender,
			requestRender: options.requestRender,
			maxRows: options.maxRows,
		});
		this.#unsubscribe = this.#model.subscribe(() => {
			if (this.#open) options.requestRender();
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
		this.options.requestRender();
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
		this.#editors.clear();
	}

	invalidate(): void {
		for (const editor of this.#editors.values()) editor.invalidate();
	}

	setUseTerminalCursor(value: boolean): void {
		this.#terminalCursor = value;
	}

	#dismissTransient(): void {
		this.#quickReply = false;
		this.#insert = false;
		this.#notice = undefined;
		this.#keys.reset();
		this.#popup = undefined;
		this.#invite.close();
		this.#search.focused = false;
		this.#search.setValue("");
		this.#messageSearch.focused = false;
		this.#messageSearch.setValue("");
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

	async #editDraft(editor: CustomEditor): Promise<void> {
		if (this.#busy || this.#editingDraft || !this.options.editDraft) return;
		this.#editingDraft = true;
		this.#syncEditorSubmit();
		try {
			await this.options.editDraft(editor);
		} finally {
			this.#editingDraft = false;
			this.#syncEditorSubmit();
			if (this.#open) this.options.requestRender();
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

	#editor(id: IrcConversationId): CustomEditor {
		let editor = this.#editors.get(id);
		if (editor) return editor;
		editor = new CustomEditor(getEditorTheme());
		editor.setPromptGutter("> ");
		editor.setAutocompleteMaxVisible(4);
		editor.onAutocompleteUpdate = this.options.requestRender;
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
		editor.setAutocompleteProvider({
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
		editor.onChange = () => {
			const { line, col } = composer.getCursor();
			updateMention(composer.getLines(), line, col);
		};
		editor.onSubmit = async text => {
			if (text) {
				const sent = await this.#act({ kind: "send", conversationId: id, text });
				if (this.#disposed) return;
				if (sent) composer.addToHistory(text);
				else composer.restoreSubmittedDraft();
			}
			composer.clearSubmittedDraft();
			if (this.#open) this.options.requestRender();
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
		const input = new Input();
		input.prompt = "";
		input.placeholder = label("room_name");
		input.focused = true;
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
				label: `${permissions[permission] ? theme.checkbox.checked : theme.checkbox.unchecked} ${label(`permission.${permission}`)}`,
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
		for (const editor of this.#editors.values()) editor.disableSubmit = blocked;
	}

	async #act(action: IrcClientAction, onSuccess?: () => void): Promise<boolean> {
		if (this.#busy) return false;
		const opening = this.#opening;
		this.#busy = true;
		this.#syncEditorSubmit();
		this.#error = undefined;
		this.options.requestRender();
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
			this.options.requestRender();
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

	handleInput(data: string): void {
		if (!this.#open) return;
		try {
			this.#handleInput(data);
		} finally {
			this.options.requestRender();
		}
	}

	#handleInput(data: string): void {
		this.#notice = undefined;
		if (data.startsWith("\x1b[<")) {
			const event = parseSgrMouse(data);
			const hit = this.#feedHit;
			if (
				event &&
				event.wheel !== null &&
				!event.release &&
				hit &&
				!this.#popup &&
				!this.#invite.isOpen &&
				event.row >= 2 &&
				event.row < hit.bottom &&
				event.col >= hit.left &&
				event.col < hit.right
			) {
				(this.#preview() ? this.#previewFeed : this.#feed).scroll(event.wheel, 3);
			}
			return;
		}
		if (this.options.viewerKeys?.some(key => matchesKey(data, key))) {
			this.options.onClose();
			return;
		}
		if (this.options.trafficKeys?.some(key => matchesKey(data, key))) {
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
				const room = popup.input.getValue().trim().replace(/^#/, "");
				if (!room || this.#busy || isKeyRepeat(data)) return;
				void this.#act({ kind: "create", room }, () => {
					if (this.#popup === popup) this.#activate(ircRoomId(room), false);
				});
			} else if (!this.#busy) popup.input.handleInput(data);
			return;
		}
		if (this.#messageSearch.focused) {
			this.#messageSearch.handleInput(data);
			this.#syncMessageSearch();
			return;
		}
		if (this.#search.focused) {
			this.#search.handleInput(data);
			this.#previewEnabled = true;
			this.#refresh();
			return;
		}
		const action = this.#keys.read(data);
		if (this.#popup?.type === "choices") {
			const { list, viewport } = this.#popup;
			if (action && action !== "pending" && applyMenuMotion(action, list, viewport).handled) return;
			if (action && action !== "pending" && action.kind === "cancel") this.#popup = undefined;
			if (action && action !== "pending" && action.kind === "confirm" && !isKeyRepeat(data)) {
				const choice = list.selectedItem;
				this.#popup = undefined;
				choice?.run?.();
			}
			return;
		}
		if (this.options.quickReplyKeys?.some(key => matchesKey(data, key))) {
			if (!isKeyRepeat(data) && this.#region === "center" && this.#page !== "roster") {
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
		if (
			action &&
			action !== "pending" &&
			action.kind === "context" &&
			(action.delta < 0 || !editor?.isAutocompleteActive())
		) {
			this.#cycle(action.delta);
			return;
		}
		if (action && action !== "pending" && action.kind === "cancel") {
			// Escape steps back toward the message list and never closes the viewer.
			if (editor?.isAutocompleteActive()) editor.handleInput(data);
			else if (editor) {
				this.#insert = false;
				this.#keys.reset();
			} else if (this.#messageSearch.value && this.#region === "center") {
				this.#messageSearch.setValue("");
				this.#syncMessageSearch();
			} else if (this.#search.value) {
				this.#search.setValue("");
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
				if (!isKeyRepeat(data)) void this.#editDraft(editor);
			} else if (!this.#busy && !this.#editingDraft && !(isKeyRepeat(data) && kb.matches(data, "tui.input.submit")))
				editor.handleInput(data);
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
		if (action?.kind === "confirm" && isKeyRepeat(data)) return;
		if (matchesKey(data, "q")) {
			this.options.onClose();
			return;
		}
		const target = this.#displayId() ?? this.#model.selected;
		if (this.#region === "members") {
			if (action && applyMenuMotion(action, this.#members, this.#membersView).handled) return;
			const room = this.#room(target);
			const member = this.#members.selectedItem;
			if (matchesKey(data, "i")) this.#inviteRoom(room);
			else if (room && member) {
				if (action?.kind === "confirm") this.#memberMenu(room, member);
				else if (matchesKey(data, "m")) this.#toggleMute(room, member);
			}
			return;
		}
		if (this.#page === "roster" && this.#region === "center") {
			if (action && applyMenuMotion(action, this.#roster, this.#rosterView).handled) {
				this.#refresh();
				return;
			}
			if (action?.kind === "confirm" && this.#roster.selectedItem) this.#activate(this.#roster.selectedItem.id);
			else if (action?.kind === "search") this.#search.focused = true;
			else if (matchesKey(data, "f")) {
				this.#filter = (this.#filter + 1) % FILTERS.length;
				this.#refresh();
			} else if (matchesKey(data, "s")) {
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
			if (action?.kind === "search") this.#search.focused = true;
			else if (action?.kind === "confirm") this.#confirmSidebar();
			else this.#shortcuts(data, selected?.type === "conversation" ? selected.key : target);
			return;
		}
		const entries = this.#entries();
		if (action?.kind === "search") {
			this.#messageSearch.focused = true;
			return;
		}
		const compose = matchesKey(data, "i") || (action?.kind === "confirm" && target !== IRC_TRAFFIC_ID);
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

	#shortcuts(data: string, id: IrcConversationId): void {
		const kb = getKeybindings();
		if (kb.matches(data, "app.session.pin")) this.#model.setPinned(id, true);
		else if (kb.matches(data, "app.session.unpin")) this.#model.setPinned(id, false);
		else if (matchesKey(data, "n")) this.#create();
		else if (matchesKey(data, "o")) this.#optionsFor(id);
		else if (matchesKey(data, "i")) this.#inviteRoom(this.#room(id));
	}

	render(width: number): readonly string[] {
		this.#feedHit = undefined;
		if (!this.#open || width < 5) return [];
		const height = Math.max(5, this.options.maxRows());
		this.#sidebarRows = height - 4;
		this.#refresh();
		if (this.#invite.isOpen) {
			this.#invite.refresh();
			return this.#invite.render(width, this.focused);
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
						: this.#renderConversation(id, room, centerWidth, mainRows, preview, centerLeft),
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
		const vertical = theme.fg("border", theme.boxRound.vertical);
		const activeVertical = theme.fg("accent", theme.boxRound.vertical);
		const activeColumn = this.focused ? columns.findIndex(column => column.region === this.#region) : -1;
		// A shared separator belongs to both adjacent panes.
		const edges = Array.from({ length: columns.length + 1 }, (_, edge) =>
			activeColumn >= 0 && (edge === activeColumn || edge === activeColumn + 1) ? activeVertical : vertical,
		);
		const lines = [topBorder(width, `IRC${uiProvenanceSuffix("features", "irc-client", true)}`)];
		for (let i = 0; i < mainRows; i++) {
			let line = edges[0]!;
			for (let index = 0; index < columns.length; index++) {
				const column = columns[index]!;
				line += fit(column.lines[i] ?? "", column.width) + edges[index + 1]!;
			}
			lines.push(line);
		}
		const search = this.#messageSearch.focused ? this.#messageSearch : this.#search;
		const hint = search.focused
			? search.render(Math.max(1, inner - 2), SEARCH_THEME)
			: theme.fg("dim", this.#hints(room));
		const query =
			this.#region === "center" && this.#page !== "roster" ? this.#messageSearch.value : this.#search.value;
		lines.push(
			row(
				!search.focused && query ? `${label("search")}: ${sanitizeDisplaySingleLine(query)}  ${hint}` : hint,
				width,
			),
		);
		const status = this.#error
			? theme.fg("error", this.#error)
			: this.#busy
				? label("working")
				: this.#notice
					? theme.fg("warning", this.#notice)
					: "";
		lines.push(row(status, width));
		lines.push(bottomBorder(width));
		return lines;
	}

	// ========================================================================
	// Native: the client as a Tern page
	// ========================================================================

	/** The client fills a screen surface of its own while open. */
	describeScreen(_cx: DescribeContext): NativeScreen {
		return { role: "omp.irc", main: [this], dock: [] };
	}

	/**
	 * The three panes as native nodes: conversations, the open conversation (heading, message list, composer)
	 * and the room's members, with the same state and keys as {@link render}. Every pointer action routes to
	 * the code path of the key it mirrors (see {@link handleNativeEvent}).
	 */
	describe(cx: DescribeContext): NativeNode | null {
		if (!this.#open) return null;
		if (this.#invite.isOpen) {
			this.#invite.refresh();
			return keyed(this.#invite.describe(cx, this.focused), "invite");
		}
		this.#sidebarRows = Math.max(1, this.options.maxRows() - 4);
		this.#refresh();
		if (this.#popup) return this.#describePopup(this.#popup);
		const id = this.#displayId() ?? this.#model.selected;
		const room = this.#room(id);
		const preview = this.#preview() !== undefined;
		const showSidebar = cx.cols >= 2 * MIN_PANE_WIDTH + 1 || this.#region === "sidebar";
		const showMembers =
			(cx.cols >= 3 * MIN_PANE_WIDTH + 2 && (room?.members.length ?? 0) > 0) || this.#region === "members";
		const search = this.#messageSearch.focused ? this.#messageSearch : this.#search;
		const query =
			this.#region === "center" && this.#page !== "roster" ? this.#messageSearch.value : this.#search.value;
		const regexError = search.focused ? compileMenuRegex(search.value)?.error : undefined;
		const center =
			this.#page === "roster"
				? this.#describeRoster()
				: this.#describeConversation(id, room, preview, cx, showSidebar, showMembers);
		const panes = compact([
			showSidebar && this.#describeSidebar(),
			keyed(col([center], { grow: 1, basis: 0, role: "omp.irc.center", gap: "sm" }), "center"),
			showMembers && this.#describeMembers(room),
		]);
		if (this.focused && this.#page !== "roster" && !preview && !this.#messageQuery && this.#feed.following)
			this.#model.markRead();
		const status = regexError
			? t("tui.components.search.invalid_regex", { error: regexError })
			: (this.#error ?? (this.#busy ? label("working") : this.#notice));
		return node("col", { role: "omp.irc.client", gap: "sm", grow: 1 }, [
			node(
				"row",
				{ justify: "between", align: "center" },
				[
					text([
						span("IRC", "title"),
						span(
							uiProvenanceSuffix("features", "irc-client"),
							provenanceColor(uiProvenance("features", "irc-client")),
						),
					]),
					escCloseButton(),
				],
				"head",
			),
			...(search.focused
				? [
						node(
							"input",
							{ text: search.value, cursor: search.cursor, sendable: false, prompt: [span("/", "muted")] },
							undefined,
							"search",
						),
					]
				: []),
			node("row", { gap: "lg", align: "stretch", grow: 1, role: "omp.irc.panes" }, panes, "panes"),
			...compact([
				!search.focused && query
					? keyed(text([span(`${label("search")}: ${sanitizeDisplaySingleLine(query)}`, "accent")]), "query")
					: undefined,
				status
					? keyed(
							text([span(status, regexError || this.#error ? "error" : this.#notice ? "warning" : "muted")], {
								wrap: "word",
							}),
							"status",
						)
					: undefined,
			]),
			keyed(text([span(this.#hints(room), "muted")], { wrap: "word" }), "hints"),
		]);
	}

	#paneHeading(title: string, region: Region): NativeNode {
		const focused = this.focused && this.#region === region;
		return text([
			span(focused ? `${theme.nav.selected} ${title}` : title, focused ? "accent strong" : "muted strong"),
		]);
	}

	#describeSidebar(): NativeNode {
		const items = this.#sidebar.visibleItems;
		const cursor = this.#region === "sidebar" ? this.#sidebar.selectedKey : undefined;
		const active = this.#model.selected;
		const rows = items.map(row => {
			const key = `s${stableKey(row.key)}`;
			if (row.type === "group") return item(key, { label: [span(`─ ${row.text}`, "dim")], disabled: true });
			const conversation = row.type === "conversation" ? row.conversation : undefined;
			const unread =
				row.type === "conversation"
					? (conversation?.unread ?? (row.key === IRC_TRAFFIC_ID ? this.#model.unread() : 0))
					: 0;
			const quiet =
				row.type === "conversation" &&
				row.key !== IRC_TRAFFIC_ID &&
				this.#model.notificationLevel(row.key) === "none";
			const lead = `${conversation?.pinned ? "★ " : ""}${unread && conversation && conversation.kind !== "room" ? "✉ " : ""}`;
			const tone = unread && !quiet ? "accent" : row.key === active ? undefined : "muted";
			return item(key, {
				label: [span(`${lead}${row.text}`, row.key === active ? `strong${tone ? ` ${tone}` : ""}` : tone)],
				value: unread ? [span(String(unread), quiet ? "dim" : "accent")] : undefined,
			});
		});
		const selected = cursor ?? (items.some(row => row.key === active) ? active : undefined);
		const children: NativeChild[] = [
			this.#paneHeading(label(this.#page === "dms" ? "open_dms_title" : "conversations"), "sidebar"),
			list(
				rows,
				{
					selected: selected ? `s${stableKey(selected)}` : null,
					empty: [span(label("no_dms"), "dim")],
					actions: { click: "select", dblclick: "activate" },
					grow: 1,
					// Bound the list itself so Tern can ellipsize labels before laying out unread counts.
					max: { w: NATIVE_SIDEBAR_MAX },
				},
				"sidebar",
			),
		];
		return keyed(
			col(children, { gap: "xs", min: { w: "22ch" }, max: { w: NATIVE_SIDEBAR_MAX }, role: "omp.irc.sidebar" }),
			"side",
		);
	}

	#describeRoster(): NativeNode {
		const items = this.#roster.visibleItems.map(entry => {
			const room = this.#rooms.get(entry.room);
			const details = [
				label("member_count", { count: room?.members.length ?? 0 }),
				label(room?.joined ? "joined" : "not_joined"),
			];
			if (room?.notifications) details.push(label(`level.${room.notifications}`));
			if (entry.lastMessageAt !== undefined) details.push(clockTime(entry.lastMessageAt));
			const quiet = this.#model.notificationLevel(entry.id) === "none";
			return item(`r${stableKey(entry.id)}`, {
				label: [span(`${entry.pinned ? "★ " : ""}${this.#title(entry.id)}`, "strong")],
				detail: [span(details.join(" · "), "muted")],
				value: entry.unread
					? [span(label("unread", { count: entry.unread }), quiet ? "dim" : "accent")]
					: undefined,
			});
		});
		const selected = this.#roster.selectedKey;
		return col(
			[
				this.#paneHeading(label("roster"), "center"),
				text([
					span(
						label("roster_view", {
							filter: label(`filter.${FILTERS[this.#filter]}`),
							sort: label(`sort.${SORTS[this.#sort]}`),
						}),
						"muted",
					),
				]),
				list(
					items,
					{
						selected: selected ? `r${stableKey(selected)}` : null,
						empty: [span(label("no_rooms"), "dim")],
						actions: { click: "select", dblclick: "activate" },
						grow: 1,
					},
					"roster",
				),
			],
			{ gap: "xs", grow: 1 },
		);
	}

	#describeConversation(
		id: IrcConversationId,
		room: IrcClientRoom | undefined,
		preview: boolean,
		cx: DescribeContext,
		showSidebar: boolean,
		showMembers: boolean,
	): NativeNode {
		const entries = this.#entries(id);
		const canSend = !preview && this.#canSend(id);
		const traffic = id === IRC_TRAFFIC_ID;
		const listFocused = this.focused && this.#region === "center" && !preview;
		const head: NativeChild[] = [this.#paneHeading(this.#title(id), "center")];
		const badge = (value: string, tone: "accent" | "success" | "warning" | "muted", key: string) =>
			node("badge", { text: value, tone }, undefined, key);
		if (preview) head.push(badge(label("preview"), "muted", "preview"));
		else if (room)
			head.push(
				room.joined ? badge(label("joined"), "success", "room") : badge(label("watching"), "warning", "room"),
			);
		if (canSend)
			head.push(
				this.#insert
					? badge(t("status.vim.insert"), "success", "mode")
					: badge(t("status.vim.normal"), "accent", "mode"),
			);
		const attributes: string[] = [];
		if (room?.members.length) {
			const names = room.members.map(member => sanitizeDisplaySingleLine(member.name)).join(", ");
			attributes.push(`${label("member_count", { count: room.members.length })}: ${names}`);
		}
		if (room?.notifications) attributes.push(label(`level.${room.notifications}`));
		if (this.#isAddressedDm(id)) attributes.push(label(`level.${this.#model.notificationLevel(id)}`));
		if (attributes.length) head.push(text([span(attributes.join(" · "), "dim")], { truncate: "end" }));
		const feed = preview ? this.#previewFeed : this.#feed;
		// Motions measure pages against the share of the window the list may take.
		const sides = Number(showSidebar) * 30 + Number(showMembers) * 32;
		feed.measure(Math.max(MIN_PANE_WIDTH, cx.cols - sides), Math.floor(this.options.maxRows() * 0.66));
		const messages = feed.describe(
			entries,
			listFocused && !this.#insert && !this.#messageSearch.focused,
			name => this.#name(name),
			traffic,
			label(!preview && this.#messageQuery ? "no_matches" : "no_messages"),
		);
		const { index, total } = feed.position;
		const children: NativeChild[] = [
			node("row", { gap: "sm", align: "center", wrap: true }, head, "heading"),
			messages,
			...compact([total ? keyed(text([span(label("position", { index, total }), "dim")]), "position") : undefined]),
		];
		if (canSend) {
			const editor = this.#editor(id);
			editor.focused = listFocused && this.#insert;
			editor.disableSubmit = this.#busy || this.#editingDraft;
			editor.nativeKeyPassthrough = !editor.focused;
			editor.setVimMode(getMenuSearchVimMode());
			children.push(editor);
		} else if (!traffic) {
			const notice = this.#readOnlyNotice(id, preview);
			children.push(keyed(text([span(notice, "dim")]), "composer"));
		}
		return col(children, { gap: "sm", grow: 1 });
	}

	#readOnlyNotice(id: IrcConversationId, preview: boolean): string {
		if (preview) return label("preview_only");
		if (this.#quickReply && id.startsWith("room:")) return label("room_send_unavailable", { room: this.#title(id) });
		return label(ircSessionDmPeer(id) ? "session_read_only" : "read_only");
	}

	#describeMembers(room: IrcClientRoom | undefined): NativeNode {
		const members = this.#members.visibleItems.map(member => {
			const tags: string[] = [];
			if (member.muted) tags.push(label("badge.muted"));
			if (member.permissions?.send === false) tags.push(label("badge.read_only"));
			if (member.permissions?.admin) tags.push(label("badge.admin"));
			const details = [member.agentType, member.displayModelSlug ?? member.modelSlug].filter(Boolean).join(" · ");
			return item(`p${stableKey(member.id)}`, {
				label: [
					statusGlyphSpan(member.status),
					span(` ${sanitizeDisplaySingleLine(member.name)}`, "strong"),
					...(tags.length ? [span(` ${tags.join(" ")}`, "muted")] : []),
				],
				detail: [span(sanitizeDisplaySingleLine([details, member.activity].filter(Boolean).join(" · ")), "muted")],
			});
		});
		const selected = this.#region === "members" ? this.#members.selectedKey : undefined;
		return keyed(
			col(
				[
					this.#paneHeading(label("members"), "members"),
					list(
						members,
						{
							selected: selected ? `p${stableKey(selected)}` : null,
							empty: [span(label(room ? "no_members" : "no_room_selected"), "dim")],
							// Preview members are read-only: advertising actions would invite a click
							// whose select packet drops the preview before any activate packet arrives.
							...(this.#preview() ? {} : { actions: { click: "select", dblclick: "activate" } as const }),
							grow: 1,
						},
						"members",
					),
				],
				{ gap: "xs", min: { w: "24ch" }, max: { w: "34ch" }, role: "omp.irc.members" },
			),
			"members",
		);
	}

	#describePopup(popup: Popup): NativeNode {
		const status = this.#error
			? text([span(this.#error, "error")])
			: this.#busy
				? text([span(label("working"), "muted")])
				: undefined;
		const body: NativeChild[] =
			popup.type === "create"
				? [popup.input]
				: [
						list(
							popup.list.visibleItems.map((choice, index) => item(`c${index}`, { label: choice.label })),
							{ selected: `c${popup.list.selectedIndex}`, actions: { click: "select", dblclick: "activate" } },
							"choices",
						),
					];
		return node("card", { head: popup.title, role: "omp.irc.popup", max: { w: "60ch" } }, compact([...body, status]));
	}

	/** Pointer actions on the described client; each runs the code path of the key it mirrors. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (!this.#open) return;
		try {
			this.#handleNativeEvent(event);
		} finally {
			this.options.requestRender();
		}
	}

	#handleNativeEvent(event: NativeUiEvent): void {
		this.#notice = undefined;
		if (this.#invite.isOpen) {
			// The picker's keys are relative to its own card, which this client keys `invite`.
			const key = event.key === "invite" ? "" : event.key.replace(/^invite\//, "");
			this.#invite.handleNativeEvent({ ...event, key });
			return;
		}
		if (leafKey(event.key) === "search" && (event.type === "edit" || event.type === "undo")) {
			const search = this.#messageSearch.focused ? this.#messageSearch : this.#search;
			if (search.focused) search.input.handleNativeEvent(event);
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
			search.setValue(search.query);
			search.focused = false;
		}
		this.#syncMessageSearch();
	}

	#hints(room: IrcClientRoom | undefined): string {
		const kb = getKeybindings();
		const keys = {
			move: getMenuSearchVimMode() ? "↑↓/jk" : "↑↓",
			page: getMenuSearchVimMode()
				? `${formatKeyHints(kb.getKeys("tui.select.halfPageDown"))}/${formatKeyHints(kb.getKeys("tui.select.halfPageUp"))}`
				: `${formatKeyHints(kb.getKeys("tui.select.pageUp"))}/${formatKeyHints(kb.getKeys("tui.select.pageDown"))}`,
			ends: getMenuSearchVimMode()
				? "g/G"
				: `${formatKeyHints(kb.getKeys("tui.select.first"))}/${formatKeyHints(kb.getKeys("tui.select.last"))}`,
			context: formatKeyHints(kb.getKeys("tui.select.nextContext")),
			confirm: formatKeyHints(kb.getKeys("tui.select.confirm")),
			search: formatKeyHints(kb.getKeys("tui.select.search")),
			submit: formatKeyHints(kb.getKeys("tui.input.submit")),
			external: formatKeyHints(kb.getKeys("app.editor.external")),
			scroll: `${formatKeyHints(kb.getKeys("tui.select.scrollUp"))}/${formatKeyHints(kb.getKeys("tui.select.scrollDown"))}`,
			cancel: formatKeyHints(kb.getKeys("tui.select.cancel")),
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

	#heading(text: string, region: Region): string {
		const focused = this.focused && this.#region === region;
		const title = focused ? `${theme.nav.selected} ${text}` : text;
		return ` ${theme.fg(focused ? "accent" : "dim", theme.bold(title))}`;
	}

	#renderSidebar(width: number, height: number): string[] {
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
				? theme.fg("accent", theme.bold(text))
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
		return rows.slice(0, height).map(line => truncateToWidth(line, width));
	}

	#renderConversation(
		id: IrcConversationId,
		room: IrcClientRoom | undefined,
		width: number,
		height: number,
		preview: boolean,
		left: number,
	): string[] {
		const entries = this.#entries(id);
		const canSend = !preview && this.#canSend(id);
		const traffic = id === IRC_TRAFFIC_ID;
		const listFocused = this.focused && this.#region === "center" && !preview;
		const badge = (text: string, color: "accent" | "success" | "warning" | "muted") =>
			theme.fg(color, theme.bold(`[${text}]`));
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
		const heading = truncateToWidth(
			`${this.#heading(this.#title(id), "center")}  ${badges.join(" ")}${attributes.length ? theme.fg("dim", `  ${attributes.join(" · ")}`) : ""}`,
			width,
		);
		let composer: readonly string[] = [];
		if (canSend && height >= 5 && width >= 8) {
			const editor = this.#editor(id);
			editor.focused = listFocused && this.#insert;
			editor.setUseTerminalCursor(this.#terminalCursor);
			editor.setVimMode(getMenuSearchVimMode());
			editor.setMaxHeight(Math.max(1, Math.floor(height / 4)));
			editor.viewportRowsProvider = () => height - 1;
			composer = editor.render(width).slice(0, height - 2);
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
		const rule = theme.fg("border", theme.boxRound.horizontal.repeat(Math.max(0, width - visibleWidth(status) - 1)));
		return [heading, ...lines, truncateToWidth(`${rule} ${status}`, width), ...composer];
	}

	#renderMembers(room: IrcClientRoom | undefined, width: number, height: number): string[] {
		const lines = [this.#heading(label("members"), "members")];
		const members = this.#members.visibleItems;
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
				`${i === this.#members.selectedIndex && this.#region === "members" ? theme.fg("accent", "›") : " "}${statusGlyph(member.status)} ${member.color?.(name) ?? agentColored(theme, member.id, name)}${tags.length ? theme.fg("muted", ` ${tags.join(" ")}`) : ""}`,
				`   ${theme.fg("muted", sanitizeDisplaySingleLine(details))}`,
				`   ${theme.fg("dim", sanitizeDisplaySingleLine(member.activity ?? ""))}`,
			];
			lines.push(...memberRows.slice(skip));
			skip = 0;
		}
		if (!room) lines.push(` ${theme.fg("dim", label("no_room_selected"))}`);
		else if (!members.length) lines.push(` ${theme.fg("dim", label("no_members"))}`);
		return lines.slice(0, height).map(line => truncateToWidth(line, width));
	}

	#renderPopup(width: number, height: number): string[] {
		const popup = this.#popup!;
		const color = this.focused ? "accent" : "border";
		const title = this.focused ? `${theme.nav.selected} ${popup.title}` : popup.title;
		const lines = [topBorder(width, title, color)];
		if (popup.type === "create") {
			popup.input.setUseTerminalCursor(this.#terminalCursor);
			lines.push(row(popup.input.render(Math.max(1, width - 4))[0] ?? "", width, color));
		} else {
			const items = popup.list.visibleItems;
			const window = popup.viewport.layout(
				items.map(() => 1),
				popup.list.selectedIndex,
				height - 3,
			);
			for (let i = window.startIndex; i < window.endIndex; i++) {
				const text = `${i === popup.list.selectedIndex ? "›" : " "} ${items[i]!.label}`;
				lines.push(row(i === popup.list.selectedIndex ? theme.fg("accent", text) : text, width, color));
			}
		}
		if (this.#error) lines.push(row(theme.fg("error", this.#error), width, color));
		else if (this.#busy) lines.push(row(label("working"), width, color));
		lines.push(bottomBorder(width, color));
		return lines;
	}
}
