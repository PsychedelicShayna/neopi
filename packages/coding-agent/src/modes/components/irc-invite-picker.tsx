/** @jsxImportSource @oh-my-pi/pi-tui */
import { signal, type JSXNode, type KeyEvent, type UiEvent, type ScrollRequest } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ircAgentMatcher } from "../../irc/agent-matcher";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { getMenuSearchVimMode, MenuKeyReader } from "../../ui/keys/menu-navigation";
import { applyMenuMotion, MenuSelection, MenuViewport } from "../../ui/keys/menu-selection";
import { MenuSearchField } from "../../ui/keys/menu-search-field";
import { kbdOf } from "../../ui/keys/hints";
import { stableKey } from "../../ui/overlays/pickers/format";
import { ActionButton, applyEdit, KeycapHints, type KeycapHint } from "../../ui/overlays/panels/common";
import type { AgentStatus } from "../../registry/agent-hub-types";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";

import { t } from "@oh-my-pi/pi-utils/i18n";

const GROUP_ORDER: Record<AgentStatus, number> = { parked: 0, aborted: 1, idle: 2, running: 3 };
const STATES = ["any", "running", "idle", "parked"] as const;
const CONDITIONS = ["state", "name", "slug"] as const;
const NOTICE_MODES = ["next-turn", "wake-now", "verbose", "silent"] as const;
const CONFIRM_ROWS = [...NOTICE_MODES, "back", "add"] as const;

type Condition = (typeof CONDITIONS)[number];
type ConfirmRow = (typeof CONFIRM_ROWS)[number];
export type IrcInviteNoticeMode = (typeof NOTICE_MODES)[number];

export interface IrcInviteAgent {
	id: string;
	name: string;
	/** The full, unshortened model slug. */
	modelSlug: string;
	status: AgentStatus;
	/** Timestamp of the transition into this state, when known. */
	statusEnteredAt?: number;
}

export interface IrcInviteConfirmation {
	roomId: string;
	agentIds: readonly string[];
	noticeMode: IrcInviteNoticeMode;
}

export interface IrcInvitePickerOptions {
	/** Real agents eligible for the client to list, and the current room membership. */
	getRoomRoster(roomId: string): { agents: readonly IrcInviteAgent[]; memberIds: ReadonlySet<string> };
	/** Called once on Add, after closing the picker. The caller owns membership updates and delivery. */
	onConfirm(selection: IrcInviteConfirmation): void;
	/** Called when dismissed without confirming. */
	onClose(): void;
	/** Available popup height including borders. */
	maxRows?(): number;
	/** Called after a pointer action changed what the picker shows. */
	requestRender?(): void;
	native?(): boolean;
}

type Page =
	| { kind: "list" }
	| {
			kind: "matching";
			menu: MenuSelection<Condition>;
			viewport: MenuViewport;
			state: number;
			name: MenuSearchField;
			slug: MenuSearchField;
	  }
	| { kind: "confirm"; menu: MenuSelection<ConfirmRow>; viewport: MenuViewport; mode: IrcInviteNoticeMode };
type ConfirmPage = Extract<Page, { kind: "confirm" }>;

interface Room {
	id: string;
	name: string;
	marks: Set<string>;
}

function actionMenu<T extends string>(items: readonly T[], initial?: T): MenuSelection<T> {
	return new MenuSelection(items, { getKey: item => item, getSearchText: item => item }, initial);
}

function containsMatcher(pattern: string): (text: string) => boolean {
	const regex = compileMenuRegex(pattern);
	if (regex) return text => regex.regex?.test(text) ?? false;
	const needle = pattern.toLowerCase();
	return text => text.toLowerCase().includes(needle);
}

/** Keep one instance for the lifetime of the IRC client, not one per popup. */
export class IrcInvitePickerComponent {
	readonly #options: IrcInvitePickerOptions;
	readonly #marks = new Map<string, Set<string>>();
	readonly #keys = new MenuKeyReader();
	readonly #search = new MenuSearchField();
	readonly #viewport = new MenuViewport();
	readonly #agents = new MenuSelection<IrcInviteAgent>([], {
		getKey: agent => agent.id,
		getSearchText: agent => agent.name,
		filter: (agents, pattern) => {
			const matches = ircAgentMatcher(pattern);
			// Members may carry `activity`; the picker matches name and slug only.
			return agents.filter(agent => matches({ name: agent.name, modelSlug: agent.modelSlug }));
		},
	});

	#room: Room | undefined;
	#page: Page = { kind: "list" };

	constructor(options: IrcInvitePickerOptions) {
		this.#options = options;
	}

	get isOpen(): boolean {
		return this.#room !== undefined;
	}

	open(roomId: string, roomName = roomId): void {
		const marks = this.#marks.get(roomId) ?? new Set<string>();
		this.#marks.set(roomId, marks);
		this.#room = { id: roomId, name: roomName, marks };
		this.#keys.reset();
		this.#page = { kind: "list" };
		this.#changed();
		this.#search.restoreNavigation({ value: "", query: "", focused: false });
		this.#agents.setItems([]);
		this.#agents.setQuery("");
		this.#viewport.setTop(undefined);
		this.refresh();
	}

	/** Reconcile changes to the real roster; filtering never changes the marks. */
	refresh(): void {
		const room = this.#room;
		if (!room) return;
		const { agents, memberIds } = this.#options.getRoomRoster(room.id);
		const candidates = agents.filter(agent => !memberIds.has(agent.id));
		candidates.sort((a, b) => {
			const group = GROUP_ORDER[a.status] - GROUP_ORDER[b.status];
			if (group !== 0) return group;
			if (a.statusEnteredAt === undefined) return b.statusEnteredAt === undefined ? 0 : -1;
			if (b.statusEnteredAt === undefined) return 1;
			return a.statusEnteredAt - b.statusEnteredAt;
		});
		if (room.marks.size > 0) {
			const eligible = new Set(candidates.map(agent => agent.id));
			const before = room.marks.size;
			for (const id of room.marks) if (!eligible.has(id)) room.marks.delete(id);
			// A changed batch must be reviewed again, not sent under the previous count.
			if (room.marks.size !== before && this.#page.kind === "confirm") this.#page = { kind: "list" };
		}
		const before = this.#agents.selectedKey;
		const old = this.#agents.items;
		if (
			old.length === candidates.length &&
			old.every((a, i) => {
				const b = candidates[i]!;
				return a.id === b.id && a.name === b.name && a.status === b.status && a.modelSlug === b.modelSlug;
			})
		)
			return;
		this.#agents.setItems(candidates);
		if (before !== this.#agents.selectedKey) this.#viewport.reveal();
		this.#changed();
	}

	close(): void {
		if (!this.#room) return;
		this.#dismiss();
		this.#options.onClose();
	}

	readonly #revision = signal(0);
	readonly #scroll = signal<ScrollRequest>({ by: "start", n: 0 });
	#changed() {
		this.#revision.set(this.#revision.peek() + 1);
	}
	handleInput(data: KeyEvent) {
		if (data.kind === "release") return;
		const scroll = this.#scroll.peek();
		this.#key(data);
		if (scroll === this.#scroll.peek() || this.#options.native?.() === false) this.#changed();
	}

	#key(data: KeyEvent): void {
		const room = this.#room;
		if (!room) return;
		const page = this.#page;
		if (page.kind === "list" && this.#search.focused) {
			this.#search.handle(data);
			if (this.#search.query !== this.#agents.query) {
				this.#agents.setQuery(this.#search.query);
				this.#viewport.reveal();
			}
			return;
		}
		if (page.kind === "matching") {
			const field = page.name.focused ? page.name : page.slug.focused ? page.slug : undefined;
			if (field) {
				field.handle(data);
				return;
			}
		}

		const action = this.#keys.read(data);
		if (action === "pending") return;
		if (action?.kind === "scroll") {
			this.#scroll.set({ by: action.delta > 0 ? "line-down" : "line-up", n: this.#scroll.peek().n + 1 });
		}
		if (action?.kind === "cancel") {
			if (page.kind === "list") this.close();
			else this.#page = { kind: "list" };
			return;
		}
		if (action?.kind === "confirm" && (data.kind === "repeat" || data.afterPaste)) return;

		if (page.kind === "list") {
			if (action && applyMenuMotion(action, this.#agents, this.#viewport).handled) return;
			if (action?.kind === "search") this.#search.focus();
			else if (action?.kind === "toggle") this.#toggleSelectedAgent(room);
			else if (action?.kind === "confirm") {
				this.#openConfirmation(room);
			} else if (!action && data.id === "c") room.marks.clear();
			else if (!action && data.id === "s") {
				this.#openMatching();
			}
			return;
		}

		if (!action) return;
		if (applyMenuMotion(action, page.menu, page.viewport).handled) return;
		if (page.kind === "matching") {
			const field = page.menu.selectedItem;
			if (action.kind === "context") {
				page.menu.move(action.delta, true);
				page.viewport.reveal();
			} else if (action.kind === "confirm") {
				this.#applyMatching(room, page);
			} else if (field === "state" && (action.kind === "horizontal" || action.kind === "toggle")) {
				const delta = action.kind === "horizontal" ? action.delta : 1;
				page.state = (page.state + delta + STATES.length) % STATES.length;
			} else if ((field === "name" || field === "slug") && (action.kind === "search" || action.kind === "toggle")) {
				page[field].focus();
			}
			return;
		}

		if (action.kind === "confirm" || action.kind === "toggle") {
			this.#runConfirmRow(room, page, action.kind === "confirm");
		}
	}

	#event(event: UiEvent) {
		const key = event.key.split("/").at(-1);
		const room = this.#room;
		if (!room) return;
		if (event.type === "edit" || event.type === "undo") {
			const page = this.#page;
			const field =
				page.kind === "list" && key === "search"
					? this.#search
					: page.kind === "matching" && key === "field"
						? page.name.focused
							? page.name
							: page.slug
						: undefined;
			if (!field?.focused) return;
			if (event.type === "undo") field.undoDraft();
			else {
				const next = applyEdit({ text: field.value, cursor: field.cursor }, event);
				if (!next) return;
				field.replaceDraft(next, true);
			}
			if (field === this.#search) {
				this.#agents.setQuery(field.query);
				this.#viewport.reveal();
			}
			this.#notify();
			return;
		}
		if (event.type === "action") {
			if (this.#page.kind === "list" && event.act === "review") this.#openConfirmation(room);
			else if (this.#page.kind === "list" && event.act === "match") this.#openMatching();
			else if (this.#page.kind === "matching" && event.act === "apply-matching") {
				this.#applyMatching(room, this.#page);
			} else return;
			this.#notify();
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		const page = this.#page;
		const activate = event.type === "activate";
		if (page.kind === "list") {
			if (key !== "agents" || compileMenuRegex(this.#search.value)?.error) return;
			const agent = this.#agents.visibleItems.find(candidate => stableKey(candidate.id) === event.item);
			if (!agent) return;
			const moved = this.#agents.setSelectedKey(agent.id);
			if (moved) this.#viewport.reveal();
			if (activate) this.#toggleSelectedAgent(room);
			if (moved || activate) this.#notify();
			return;
		}
		if (key !== (page.kind === "matching" ? "conditions" : "confirm")) return;
		const moved = page.menu.setSelectedKey(event.item);
		if (page.menu.selectedKey !== event.item) return;
		if (moved) page.viewport.reveal();
		if (activate) {
			if (page.kind === "confirm") this.#runConfirmRow(room, page, true);
			else if (event.item === "state") page.state = (page.state + 1) % STATES.length;
			else if (event.item === "name" || event.item === "slug") {
				if (!this.#confirmMatchingField(page)) return;
				page[event.item].focus();
			}
		} else if (!moved) return;
		this.#notify();
	}

	#notify() {
		this.#changed();
		this.#options.requestRender?.();
	}
	view(focused: () => boolean = () => true): JSXNode {
		return (
			<card
				key="invite"
				role="omp.overlay.ircInvite"
				head={() => {
					this.#revision();
					return t("overlays.irc_invite.title", { room: sanitizeDisplaySingleLine(this.#room?.name ?? "") });
				}}
				onKey={key => {
					this.handleInput(key);
					return true;
				}}
				onEvent={event => this.#event(event)}
			>
				{() => {
					this.#revision();
					const room = this.#room;
					if (!room) return;
					const page = this.#page;
					const vim = getMenuSearchVimMode();
					const symbols = currentTheme().symbols;
					const mark = (selected: boolean) => ({
						t: symbols.symbol(selected ? "checkbox.checked" : "checkbox.unchecked") + " ",
						s: selected ? "success" : "dim",
					});
					const hints = <KeycapHints nodeKey="hints" hints={() => this.#hintsFor(page.kind, vim)} />;
					const actions = { click: "select", dblclick: "activate" };
					const fieldView = (field: MenuSearchField, key: string, prompt: string) => {
						const editing = field.focused && focused();
						const error = compileMenuRegex(field.value)?.error;
						const insert = field.vimMode === "insert";
						return (
							<>
								{editing ? (
									<input key={key} text={field.value} cursor={field.cursor} prompt={prompt} sendable={false} />
								) : (
									<text
										key={key}
										text={
											field.value
												? prompt + sanitizeDisplaySingleLine(field.value)
												: t("tui.components.search.placeholder")
										}
									/>
								)}
								{error ? (
									<text tone="error" text={t("tui.components.search.invalid_regex", { error })} />
								) : editing ? (
									<text
										tone="muted"
										text={t("tui.components.search.focused_hint", {
											vim: vim ? (insert ? "I · " : "N · ") : "",
											escape: t(
												vim && insert ? "tui.components.search.normal" : "tui.components.search.cancel",
											),
										}).replace(/^\s*·\s*/, "")}
									/>
								) : undefined}
							</>
						);
					};
					const budget = Math.max(1, (this.#options.maxRows?.() ?? 24) - 8);
					if (page.kind === "list") {
						const agents = this.#agents.visibleItems;
						const rows: JSXNode[] = [];
						let group: AgentStatus | undefined;
						const window = this.#viewport.layout(
							agents.map((a, i) => (agents[i - 1]?.status === a.status ? 1 : 2)),
							this.#agents.selectedIndex,
							budget,
						);
						for (const a of agents) {
							if (group !== a.status) {
								group = a.status;
								rows.push(
									<text key={"group-" + group} tone="muted" text={t(`overlays.irc_invite.state.${group}`)} />,
								);
							}
							rows.push(
								<item
									key={stableKey(a.id)}
									label={[mark(room.marks.has(a.id)), { t: sanitizeDisplaySingleLine(a.name) }]}
									value={[{ t: sanitizeDisplaySingleLine(a.modelSlug), s: "muted" }]}
								/>,
							);
						}
						const selected = this.#agents.selectedItem;
						return (
							<>
								<list
									key="agents"
									actions={actions}
									selected={selected ? stableKey(selected.id) : null}
									virtual
									grow={1}
									scroll={this.#scroll}
									empty={t(
										this.#agents.items.length
											? "tui.components.search.no_matching_items"
											: "overlays.irc_invite.no_agents",
									)}
								>
									{this.#options.native?.() === false
										? rows.slice(window.rowOffset, window.rowOffset + budget)
										: rows}
								</list>
								<text key="count" text={t("overlays.irc_invite.selected", { count: room.marks.size })} />
								{fieldView(this.#search, "search", t("tui.components.search.prefix"))}
								{hints}
								<row key="actions">
									<ActionButton id="match" label={t("overlays.irc_invite.matching_title")} />
									<ActionButton
										id="review"
										label={t("overlays.irc_invite.confirm_title")}
										disabled={room.marks.size ? undefined : t("overlays.irc_invite.selected", { count: 0 })}
									/>
								</row>
							</>
						);
					}
					const title = <text key="step" text={t(`overlays.irc_invite.${page.kind}_title`)} />;
					page.viewport.layout(
						page.menu.items.map(() => 1),
						page.menu.selectedIndex,
						budget,
					);
					if (page.kind === "matching") {
						const field = page.name.focused ? "name" : page.slug.focused ? "slug" : undefined;
						return (
							<>
								{title}
								<list key="conditions" actions={actions} selected={page.menu.selectedKey ?? null}>
									{CONDITIONS.map(c => (
										<item
											key={c}
											label={t(`overlays.irc_invite.condition.${c}`)}
											value={
												c === "state"
													? t(`overlays.irc_invite.state.${STATES[page.state]}`)
													: sanitizeDisplaySingleLine(page[c].navigationSnapshot().query)
											}
										/>
									))}
								</list>
								{field && fieldView(page[field], "field", t(`overlays.irc_invite.condition.${field}`) + ": ")}
								<ActionButton id="apply-matching" label={t("overlays.irc_invite.apply_matching")} />
								{hints}
							</>
						);
					}
					return (
						<>
							{title}
							<list key="confirm" actions={actions} selected={page.menu.selectedKey ?? null}>
								{CONFIRM_ROWS.map(choice => (
									<item
										key={choice}
										label={
											choice === "back" || choice === "add"
												? t(`overlays.irc_invite.${choice}`, { count: room.marks.size })
												: [mark(page.mode === choice), { t: t(`overlays.irc_invite.notice.${choice}`) }]
										}
									/>
								))}
							</list>
							{hints}
						</>
					);
				}}
			</card>
		);
	}
	#openConfirmation(room: Room): void {
		if (this.#search.focused) this.#search.acceptPreview();
		this.refresh();
		if (room.marks.size === 0) return;
		this.#page = {
			kind: "confirm",
			menu: actionMenu(CONFIRM_ROWS, "back"),
			viewport: new MenuViewport(),
			mode: "next-turn",
		};
	}

	#openMatching(): void {
		if (this.#search.focused) this.#search.acceptPreview();
		this.#page = {
			kind: "matching",
			menu: actionMenu(CONDITIONS),
			viewport: new MenuViewport(),
			state: 0,
			name: new MenuSearchField(),
			slug: new MenuSearchField(),
		};
	}

	#confirmMatchingField(page: Extract<Page, { kind: "matching" }>): boolean {
		const field = page.name.focused ? page.name : page.slug.focused ? page.slug : undefined;
		if (field) {
			if (compileMenuRegex(field.value)?.error) return false;
			field.acceptPreview();
		}
		return true;
	}

	#applyMatching(room: Room, page: Extract<Page, { kind: "matching" }>): void {
		if (!this.#confirmMatchingField(page)) return;
		const status = STATES[page.state];
		const matchesName = containsMatcher(page.name.navigationSnapshot().query);
		const matchesSlug = containsMatcher(page.slug.navigationSnapshot().query);
		this.refresh();
		for (const agent of this.#agents.items) {
			if ((status === "any" || agent.status === status) && matchesName(agent.name) && matchesSlug(agent.modelSlug)) {
				room.marks.add(agent.id);
			}
		}
		this.#page = { kind: "list" };
	}

	/** Space on the agent list: flip the mark of the agent under the cursor. */
	#toggleSelectedAgent(room: Room): void {
		const agent = this.#agents.selectedItem;
		if (agent && !room.marks.delete(agent.id)) room.marks.add(agent.id);
	}

	/** Run the confirmation row under the cursor; only `confirm` (Enter), never Space, sends the batch. */
	#runConfirmRow(room: Room, page: ConfirmPage, confirm: boolean): void {
		const choice = page.menu.selectedItem;
		if (!choice) return;
		if (choice === "back") this.#page = { kind: "list" };
		else if (choice !== "add") page.mode = choice;
		else if (confirm) {
			this.refresh();
			if (this.#page !== page || room.marks.size === 0) return;
			const agentIds = this.#agents.items.filter(agent => room.marks.has(agent.id)).map(agent => agent.id);
			this.#marks.delete(room.id);
			this.#dismiss();
			this.#options.onConfirm({ roomId: room.id, agentIds, noticeMode: page.mode });
		}
	}

	#hintsFor(kind: Page["kind"], vim: boolean): KeycapHint[] {
		const kb = getKeybindings();
		const template = t(`overlays.irc_invite.${kind}_hint`);
		const toggle = kb.keysFor("tui.select.toggle");
		const search = kb.keysFor("tui.select.search");
		const confirm = kb.keysFor("tui.select.confirm");
		const cancel = kb.keysFor("tui.select.cancel");
		const bound: Record<string, readonly string[]> = {
			move: vim ? ["up", "down", "j", "k"] : ["up", "down"],
			horizontal: vim ? ["left", "right", "h", "l"] : ["left", "right"],
			toggle,
			search,
			confirm,
			cancel,
		};
		const hints: KeycapHint[] = [];
		for (const part of template.split(" · ")) {
			const match = /^(?:\{(\w+)\}|(\S+)) (.+)$/.exec(part);
			if (!match) {
				hints.push({ keys: [], label: part });
				continue;
			}
			const [, placeholder, literal, label = ""] = match;
			const keys = placeholder === undefined ? [literal as string] : (bound[placeholder] ?? []);
			// An unbound action has no key to show, so its hint is dropped like `actionHint` does.
			if (keys.length > 0) hints.push({ keys: keys.map(kbdOf), label });
		}
		return hints;
	}
	#dismiss(): void {
		if (this.#room?.marks.size === 0) this.#marks.delete(this.#room.id);
		this.#room = undefined;
		this.#page = { kind: "list" };
		this.#agents.setItems([]);
	}
}
