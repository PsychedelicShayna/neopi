import {
	applyMenuMotion,
	type Component,
	FuzzyQuery,
	getKeybindings,
	getMenuSearchVimMode,
	isKeyRepeat,
	matchesKey,
	menuHintLines,
	MenuKeyReader,
	MenuSearchField,
	MenuSelection,
	MenuViewport,
	replaceTabs,
	truncateToWidth,
	visibleWidth,
} from "@oh-my-pi/pi-tui";
import { bottomBorder, row, topBorder } from "@oh-my-pi/pi-tui/chrome/overlay-box";
import { formatKeyHints, type KeyName } from "@oh-my-pi/pi-tui/key-hint-format";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { EMPTY_NODE, item, node, span, stableKey } from "@oh-my-pi/pi-tui/native/describe";
import { Memo } from "@oh-my-pi/pi-tui/native/memo";
import type { DescribeContext, NativeNode, NativeUiEvent } from "@oh-my-pi/pi-tui/native/node";
import {
	actionBar,
	actionButton,
	hintsRow,
	type NativeHint,
	overlayCard,
	selectList,
} from "@oh-my-pi/pi-tui/native/overlay";
import type { AgentStatus } from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import { sanitizeDisplaySingleLine } from "@oh-my-pi/pi-tui/overlays/extensions/display-text";
import { theme } from "@oh-my-pi/pi-tui/theme";
import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";

const GROUP_ORDER: Record<AgentStatus, number> = { parked: 0, aborted: 1, idle: 2, running: 3 };
const STATES = ["any", "running", "idle", "parked"] as const;
const CONDITIONS = ["state", "name", "slug"] as const;
const NOTICE_MODES = ["next-turn", "wake-now", "verbose", "silent"] as const;
const CONFIRM_ROWS = [...NOTICE_MODES, "back", "add"] as const;
const SEARCH_THEME = { muted: (text: string) => theme.fg("muted", text) };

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

/**
 * The invite picker's agent filter: fuzzy (or `/regex/`) over name and full model
 * slug, and over the activity when one is given. Composer `@` mentions match the same way.
 */
export function ircAgentMatcher(
	pattern: string,
): (agent: { name: string; modelSlug: string; activity?: string }) => boolean {
	const query = new FuzzyQuery(pattern);
	return agent =>
		query.match(agent.name).matches ||
		query.match(agent.modelSlug).matches ||
		(agent.activity !== undefined && query.match(agent.activity).matches);
}

/**
 * A search field's nodes: an `input` keyed `key` while it is edited, then what `MenuSearchField.render`
 * puts beside the text: the invalid-regex error, else the keys the field owns while it is edited.
 */
function fieldNodes(field: MenuSearchField, editing: boolean, prompt: string, key: string, vim: boolean): NativeNode[] {
	const nodes: NativeNode[] = [];
	if (editing) {
		nodes.push(
			node("input", { text: field.value, cursor: field.cursor, prompt: [span(prompt, "muted")] }, undefined, key),
		);
	}
	const error = compileMenuRegex(field.value)?.error;
	if (error) {
		const message = t("tui.components.search.invalid_regex", { error });
		nodes.push(node("text", { spans: [span(message, "error")] }, undefined, `${key}-error`));
	} else if (editing) {
		const insert = field.vimMode === "insert";
		const keys = t("tui.components.search.focused_hint", {
			vim: vim ? `${insert ? "I" : "N"} · ` : "",
			escape: t(vim && insert ? "tui.components.search.normal" : "tui.components.search.cancel"),
		});
		// The catalog entry continues a line; here it stands alone.
		nodes.push(node("text", { spans: [span(keys.replace(/^\s*·\s*/, ""), "muted")] }, undefined, `${key}-keys`));
	}
	return nodes;
}

/** Keep one instance for the lifetime of the IRC client, not one per popup. */
export class IrcInvitePickerComponent implements Component {
	readonly #options: IrcInvitePickerOptions;
	readonly #marks = new Map<string, Set<string>>();
	readonly #keys = new MenuKeyReader();
	readonly #search = new MenuSearchField("", false, "retain");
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
	readonly #native = new Memo();
	readonly #hints = new Memo();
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
		this.#search.focused = false;
		this.#search.setValue("");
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
		this.#agents.setItems(candidates);
		this.#viewport.reveal();
	}

	close(): void {
		if (!this.#room) return;
		this.#dismiss();
		this.#options.onClose();
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const room = this.#room;
		if (!room) return;
		const page = this.#page;
		if (page.kind === "list" && this.#search.focused) {
			this.#search.handleInput(data);
			if (this.#search.query !== this.#agents.query) {
				this.#agents.setQuery(this.#search.query);
				this.#viewport.reveal();
			}
			return;
		}
		if (page.kind === "matching") {
			const field = page.name.focused ? page.name : page.slug.focused ? page.slug : undefined;
			if (field) {
				field.handleInput(data);
				return;
			}
		}

		const action = this.#keys.read(data);
		if (action === "pending") return;
		if (action?.kind === "cancel") {
			if (page.kind === "list") this.close();
			else this.#page = { kind: "list" };
			return;
		}
		if (action?.kind === "confirm" && isKeyRepeat(data)) return;

		if (page.kind === "list") {
			if (action && applyMenuMotion(action, this.#agents, this.#viewport).handled) return;
			if (action?.kind === "search") this.#search.focused = true;
			else if (action?.kind === "toggle") this.#toggleSelectedAgent(room);
			else if (action?.kind === "confirm") {
				this.#openConfirmation(room);
			} else if (!action && matchesKey(data, "c")) room.marks.clear();
			else if (!action && matchesKey(data, "s")) {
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
				page[field].focused = true;
			}
			return;
		}

		if (action.kind === "confirm" || action.kind === "toggle") {
			this.#runConfirmRow(room, page, action.kind === "confirm");
		}
	}

	/** The picker as native nodes; the caller returns this as its own root while the picker is open. */
	describe(_cx: DescribeContext, focused = true): NativeNode {
		const room = this.#room;
		if (!room) return EMPTY_NODE;
		const page = this.#page;
		const vim = getMenuSearchVimMode();
		const hints = this.#describeHints(page.kind, vim);
		const { checked, unchecked } = theme.checkbox;
		const mark = (on: boolean) => span(`${on ? checked : unchecked} `, on ? "success" : "dim");
		const muted = (content: string, key: string) => node("text", { spans: [span(content, "muted")] }, undefined, key);
		// The room stays in the head on every page; a sub-page names its step in the body.
		const card = (children: readonly NativeNode[]) =>
			overlayCard(
				"omp.overlay.ircInvite",
				t("overlays.irc_invite.title", { room: sanitizeDisplaySingleLine(room.name) }),
				page.kind === "list"
					? children
					: [
							node(
								"text",
								{ spans: [span(t(`overlays.irc_invite.${page.kind}_title`), "strong")] },
								undefined,
								"step",
							),
							...children,
						],
			);

		if (page.kind === "list") {
			const agents = this.#agents.visibleItems;
			const search = this.#search;
			const editing = focused && search.focused;
			const noCandidates = this.#agents.items.length === 0;
			const deps: unknown[] = [
				page.kind,
				hints,
				getLocale(),
				checked,
				unchecked,
				room.name,
				room.marks.size,
				this.#agents.selectedKey,
				noCandidates,
				editing,
				search.value,
				search.cursor,
				search.vimMode,
			];
			for (const agent of agents) {
				deps.push(agent.id, agent.name, agent.modelSlug, agent.status, room.marks.has(agent.id));
			}
			return this.#native.get(deps, () => {
				const rows: NativeNode[] = [];
				let group: AgentStatus | undefined;
				for (const agent of agents) {
					if (agent.status !== group) {
						group = agent.status;
						rows.push(muted(t(`overlays.irc_invite.state.${group}`), `group-${group}`));
					}
					rows.push(
						item(stableKey(agent.id), {
							label: [mark(room.marks.has(agent.id)), span(sanitizeDisplaySingleLine(agent.name))],
							value: [span(sanitizeDisplaySingleLine(agent.modelSlug), "muted")],
						}),
					);
				}
				const selected = this.#agents.selectedItem;
				const empty = noCandidates ? "overlays.irc_invite.no_agents" : "tui.components.search.no_matching_items";
				const prefix = t("tui.components.search.prefix");
				const children: NativeNode[] = [
					selectList("agents", rows, {
						selected: selected ? stableKey(selected.id) : null,
						virtual: true,
						empty: [span(t(empty), "muted")],
						grow: 1,
					}),
					muted(t("overlays.irc_invite.selected", { count: room.marks.size }), "count"),
				];
				if (!editing) {
					children.push(
						search.value
							? node(
									"text",
									{ spans: [span(prefix, "muted"), span(replaceTabs(search.value), "accent")] },
									undefined,
									"search",
								)
							: muted(t("tui.components.search.placeholder"), "search"),
					);
				}
				children.push(...fieldNodes(search, editing, prefix, "search", vim), hints);
				children.push(
					actionBar([
						actionButton(t("overlays.irc_invite.matching_title"), "match"),
						actionButton(t("overlays.irc_invite.confirm_title"), "review", {
							disabled: room.marks.size ? undefined : t("overlays.irc_invite.selected", { count: 0 }),
						}),
					]),
				);
				return card(children);
			});
		}

		if (page.kind === "matching") {
			const field = page.name.focused ? "name" : page.slug.focused ? "slug" : undefined;
			const editing = focused && field !== undefined;
			const deps = [
				page.kind,
				hints,
				getLocale(),
				room.name,
				page.menu.selectedKey,
				page.state,
				page.name.confirmedQuery,
				page.slug.confirmedQuery,
				field ? page[field].value : undefined,
				field,
				editing,
				field ? page[field].cursor : 0,
				field ? page[field].vimMode : undefined,
			];
			return this.#native.get(deps, () => {
				// A row shows the pattern Enter would apply; the draft being typed is in the input below.
				const rows = page.menu.visibleItems.map(condition => {
					const value =
						condition === "state"
							? t(`overlays.irc_invite.state.${STATES[page.state]}`)
							: sanitizeDisplaySingleLine(page[condition].confirmedQuery);
					return item(condition, {
						label: t(`overlays.irc_invite.condition.${condition}`),
						value: value ? [span(value, "muted")] : undefined,
					});
				});
				const children: NativeNode[] = [
					selectList("conditions", rows, { selected: page.menu.selectedKey ?? null }),
				];
				if (field) {
					const prompt = `${t(`overlays.irc_invite.condition.${field}`)}: `;
					children.push(...fieldNodes(page[field], editing, prompt, "field", vim));
				}
				children.push(actionBar([actionButton(t("overlays.irc_invite.apply_matching"), "apply-matching")]), hints);
				return card(children);
			});
		}

		const deps = [
			page.kind,
			hints,
			getLocale(),
			room.name,
			checked,
			unchecked,
			page.menu.selectedKey,
			page.mode,
			room.marks.size,
		];
		return this.#native.get(deps, () => {
			const rows = page.menu.visibleItems.map(choice =>
				choice === "back" || choice === "add"
					? item(choice, { label: t(`overlays.irc_invite.${choice}`, { count: room.marks.size }) })
					: item(choice, {
							label: [mark(page.mode === choice), span(t(`overlays.irc_invite.notice.${choice}`))],
						}),
			);
			return card([selectList("confirm", rows, { selected: page.menu.selectedKey ?? null }), hints]);
		});
	}

	/** Pointer actions on the described picker; `event.key` is relative to the node `describe` returned. */
	handleNativeEvent(event: NativeUiEvent): void {
		const room = this.#room;
		if (!room) return;
		if (event.type === "edit" || event.type === "undo") {
			// Forward terminal edits only to the field currently being edited, keyed as in `describe`.
			const page = this.#page;
			if (page.kind === "list" && event.key === "search" && this.#search.focused) {
				this.#search.input.handleNativeEvent(event);
				if (this.#search.query !== this.#agents.query) {
					this.#agents.setQuery(this.#search.query);
					this.#viewport.reveal();
				}
				this.#options.requestRender?.();
			} else if (page.kind === "matching" && event.key === "field") {
				const field = page.name.focused ? page.name : page.slug.focused ? page.slug : undefined;
				if (!field) return;
				field.input.handleNativeEvent(event);
				this.#options.requestRender?.();
			}
			return;
		}
		if (event.type === "action") {
			if (this.#page.kind === "list" && event.act === "review") this.#openConfirmation(room);
			else if (this.#page.kind === "list" && event.act === "match") this.#openMatching();
			else if (this.#page.kind === "matching" && event.act === "apply-matching") {
				this.#applyMatching(room, this.#page);
			} else return;
			this.#options.requestRender?.();
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		const page = this.#page;
		const activate = event.type === "activate";
		if (page.kind === "list") {
			if (event.key !== "agents") return;
			const agent = this.#agents.visibleItems.find(candidate => stableKey(candidate.id) === event.item);
			if (!agent) return;
			const moved = this.#agents.setSelectedKey(agent.id);
			if (moved) this.#viewport.reveal();
			if (activate) this.#toggleSelectedAgent(room);
			if (moved || activate) this.#options.requestRender?.();
			return;
		}
		if (event.key !== (page.kind === "matching" ? "conditions" : "confirm")) return;
		const moved = page.menu.setSelectedKey(event.item);
		if (page.menu.selectedKey !== event.item) return;
		if (moved) page.viewport.reveal();
		if (activate) {
			if (page.kind === "confirm") this.#runConfirmRow(room, page, true);
			else if (event.item === "state") page.state = (page.state + 1) % STATES.length;
			else if (event.item === "name" || event.item === "slug") {
				if (!this.#confirmMatchingField(page)) return;
				page.name.focused = event.item === "name";
				page.slug.focused = event.item === "slug";
			}
		} else if (!moved) return;
		this.#options.requestRender?.();
	}

	render(width: number, focused = true): readonly string[] {
		const room = this.#room;
		if (!room) return [];
		const page = this.#page;
		const columns = Math.max(0, width - 4);
		const label = (text: string) => truncateToWidth(replaceTabs(text), columns);
		const title =
			page.kind === "list"
				? t("overlays.irc_invite.title", { room: sanitizeDisplaySingleLine(room.name) })
				: t(`overlays.irc_invite.${page.kind}_title`);
		const color = focused ? "accent" : "border";
		const lines = [topBorder(width, focused ? `${theme.nav.selected} ${title}` : title, color)];
		const muted = (text: string) => theme.fg("muted", label(text));
		const put = (text: string) => lines.push(row(text, width, color));
		const kb = getKeybindings();
		const vim = getMenuSearchVimMode();
		const height = this.#options.maxRows?.() ?? Math.min(24, process.stdout.rows ?? 24);
		const chrome = page.kind === "list" ? 4 : 2;
		const hints = menuHintLines(
			t(`overlays.irc_invite.${page.kind}_hint`, {
				toggle: formatKeyHints(kb.getKeys("tui.select.toggle")),
				search: formatKeyHints(kb.getKeys("tui.select.search")),
				confirm: formatKeyHints(kb.getKeys("tui.select.confirm")),
				cancel: formatKeyHints(kb.getKeys("tui.select.cancel")),
				move: vim ? "↑↓/jk" : "↑↓",
				horizontal: vim ? "←→/hl" : "←→",
			}),
			columns,
			"",
		).slice(0, Math.max(0, height - chrome - 1));
		const budget = Math.max(1, height - hints.length - chrome);
		if (page.kind === "list") {
			const items = this.#agents.visibleItems;
			const grouped = items.map((agent, index) => (budget > 1 && agent.status !== items[index - 1]?.status ? 2 : 1));
			const window = this.#viewport.layout(grouped, this.#agents.selectedIndex, budget);
			let remaining = budget;
			for (let index = window.startIndex; index < window.endIndex && remaining > 0; index++) {
				const agent = items[index]!;
				if (grouped[index] === 2 && remaining > 1 && (index !== window.startIndex || window.lineOffset === 0)) {
					put(muted(t(`overlays.irc_invite.state.${agent.status}`)));
					remaining--;
				}
				const check = room.marks.has(agent.id) ? theme.checkbox.checked : theme.checkbox.unchecked;
				const text = `${check} ${sanitizeDisplaySingleLine(agent.name)} · ${sanitizeDisplaySingleLine(agent.modelSlug)}`;
				put(this.#renderChoice(label, text, index === this.#agents.selectedIndex));
				remaining--;
			}
			if (items.length === 0) {
				const key =
					this.#agents.items.length === 0
						? "overlays.irc_invite.no_agents"
						: "tui.components.search.no_matching_items";
				put(muted(t(key)));
			}
			put(muted(t("overlays.irc_invite.selected", { count: room.marks.size })));
			for (const hint of hints) put(muted(hint));
			put(this.#search.render(columns, SEARCH_THEME));
		} else {
			const items = page.menu.visibleItems;
			const window = page.viewport.layout(
				items.map(() => 1),
				page.menu.selectedIndex,
				budget,
			);
			for (let index = window.startIndex; index < window.endIndex; index++) {
				const item = items[index]!;
				const selected = index === page.menu.selectedIndex;
				if (page.kind === "matching") {
					if (item !== "state" && item !== "name" && item !== "slug") continue;
					const name = t(`overlays.irc_invite.condition.${item}`);
					const field = item === "state" ? undefined : page[item];
					if (field?.focused) {
						const prefix = label(`${name} · `);
						put(`${prefix}${field.render(Math.max(0, columns - visibleWidth(prefix)), SEARCH_THEME)}`);
					} else {
						const value = field
							? sanitizeDisplaySingleLine(field.confirmedQuery)
							: t(`overlays.irc_invite.state.${STATES[page.state]}`);
						put(this.#renderChoice(label, `${name}: ${value}`, selected));
					}
				} else if (item === "add" || item === "back") {
					put(this.#renderChoice(label, t(`overlays.irc_invite.${item}`, { count: room.marks.size }), selected));
				} else {
					const mark = page.mode === item ? theme.checkbox.checked : theme.checkbox.unchecked;
					put(this.#renderChoice(label, `${mark} ${t(`overlays.irc_invite.notice.${item}`)}`, selected));
				}
			}
			for (const hint of hints) put(muted(hint));
		}
		lines.push(bottomBorder(width, color));
		return lines;
	}

	#renderChoice(fit: (text: string) => string, text: string, selected: boolean): string {
		const fitted = fit(`${selected ? "> " : "  "}${text}`);
		return selected ? theme.fg("accent", fitted) : fitted;
	}

	#openConfirmation(room: Room): void {
		if (this.#search.focused) this.#search.setValue(this.#search.query);
		this.#search.focused = false;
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
		if (this.#search.focused) this.#search.setValue(this.#search.query);
		this.#search.focused = false;
		this.#page = {
			kind: "matching",
			menu: actionMenu(CONDITIONS),
			viewport: new MenuViewport(),
			state: 0,
			name: new MenuSearchField("", false, "retain"),
			slug: new MenuSearchField("", false, "retain"),
		};
	}

	#confirmMatchingField(page: Extract<Page, { kind: "matching" }>): boolean {
		const field = page.name.focused ? page.name : page.slug.focused ? page.slug : undefined;
		if (field) {
			if (compileMenuRegex(field.value)?.error) return false;
			field.setValue(field.value);
			field.focused = false;
		}
		return true;
	}

	#applyMatching(room: Room, page: Extract<Page, { kind: "matching" }>): void {
		if (!this.#confirmMatchingField(page)) return;
		const status = STATES[page.state];
		const matchesName = containsMatcher(page.name.confirmedQuery);
		const matchesSlug = containsMatcher(page.slug.confirmedQuery);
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

	/**
	 * The page's hint line as keycaps. It is the line `render` shows, read as ` · `-separated
	 * `<key> <label>` parts, where the key is a placeholder of the catalog entry or a literal key.
	 */
	#describeHints(kind: Page["kind"], vim: boolean): NativeNode {
		const kb = getKeybindings();
		const template = t(`overlays.irc_invite.${kind}_hint`);
		const toggle = kb.getKeys("tui.select.toggle");
		const search = kb.getKeys("tui.select.search");
		const confirm = kb.getKeys("tui.select.confirm");
		const cancel = kb.getKeys("tui.select.cancel");
		const deps = [template, vim, toggle.join(" "), search.join(" "), confirm.join(" "), cancel.join(" ")];
		return this.#hints.get(deps, () => {
			const bound: Record<string, readonly KeyName[]> = {
				move: vim ? ["up", "down", "j", "k"] : ["up", "down"],
				horizontal: vim ? ["left", "right", "h", "l"] : ["left", "right"],
				toggle,
				search,
				confirm,
				cancel,
			};
			const hints: NativeHint[] = [];
			for (const part of template.split(" · ")) {
				const match = /^(?:\{(\w+)\}|(\S+)) (.+)$/.exec(part);
				if (!match) {
					hints.push({ keys: [], label: part });
					continue;
				}
				const [, placeholder, literal, label = ""] = match;
				const keys = placeholder === undefined ? [literal as KeyName] : (bound[placeholder] ?? []);
				// An unbound action has no key to show, so its hint is dropped like `actionHint` does.
				if (keys.length > 0) hints.push({ keys, label });
			}
			return hintsRow(hints);
		});
	}

	#dismiss(): void {
		if (this.#room?.marks.size === 0) this.#marks.delete(this.#room.id);
		this.#room = undefined;
		this.#page = { kind: "list" };
		this.#agents.setItems([]);
	}
}
