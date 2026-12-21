import { SelectorController } from "../../src/modes/controllers/selector-controller";
import { getKeybindings } from "../../src/config/keybindings/keybindings";
import { Settings } from "../../src/config/settings";
import type { InteractiveModeContext } from "../../src/modes/types";
import { nativeShell } from "../helpers/native-shell";
import { describe, expect, it, vi } from "bun:test";
import { setMenuSearchVimMode } from "../../src/ui/keys/menu-navigation";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { mountLayer } from "../helpers/layer-terminal";
import type { TspNode } from "@oh-my-pi/pi-wire";
import { findNode } from "../../src/ui/styles/panels/common";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
const theme = currentTheme();
import type { IrcLogEntry } from "../../src/irc/irc-types";
import { IrcBus } from "../../src/irc/bus";
import {
	IRC_TRAFFIC_ID,
	IrcClientModel,
	ircDmId,
	ircEntryConversationId,
	ircEntryId,
	ircRoomId,
	ircSessionDmId,
	otherIrcDmPeer,
} from "../../src/irc/client-model";

import { stableKey } from "../../src/ui/overlays/pickers/format";
import { ircFeedNodeKey } from "../../src/modes/components/irc-client-feed";
import { type IrcClientAction, IrcClientComponent } from "../../src/modes/components/irc-client";
import { AgentRegistry } from "../../src/registry/agent-registry";

interface ClientView {
	render(width: number): readonly string[];
	tree(cols?: number): TspNode;
}
function snapshot(node: UiNode): TspNode {
	return {
		id: node.key() ?? "",
		k: node.kind,
		p: Object.fromEntries(Object.entries(node.props()).filter(([key]) => key !== "term")),
		c: node.children().map(snapshot),
	} as TspNode;
}
function clientViews(
	options: Omit<ConstructorParameters<typeof IrcClientComponent>[0], "native" | "columns" | "focused">,
) {
	const width = signal(160);
	const focused = signal(true);
	let native = false;
	const client = new IrcClientComponent({ ...options, native: () => native, columns: width, focused });
	const layer = mountLayer(() => client.view(), { fullscreen: true, rows: options.maxRows() });
	let disposeNative: (() => void) | undefined;
	let root: UiNode | undefined;
	const nativeRoot = (cols = 160) => {
		width.set(cols);
		native = true;
		return (root ??= createRoot(dispose => {
			disposeNative = dispose;
			return resolveChildren(() => client.view())()[0]!;
		}));
	};
	return {
		client,
		focused,
		render: layer.render,
		press: layer.handleInput,
		nativeRoot,
		tree: (cols = 160) => snapshot(nativeRoot(cols)),
		dispose() {
			disposeNative?.();
			layer.dispose();
			client.dispose();
		},
	};
}
function fixture() {
	const registry = new AgentRegistry();
	// Local participants with no model session avoid wake-turn side effects;
	// their messages and fan-outs still go through the real bus and its ledger.
	for (const id of ["Shayna", "A", "B"]) {
		registry.register({ id, displayName: id, kind: "operator", session: null, status: "idle" });
	}
	const bus = new IrcBus(registry);
	const source = { entries: () => bus.history(), subscribe: (listener: () => void) => bus.onHistory(listener) };
	return { bus, source };
}

async function send(bus: IrcBus, from: string, to: string, body: string): Promise<void> {
	await bus.send({ from, to, body, localOnly: true });
}

function bodies(client: IrcClientModel, id = client.selected): string[] {
	return client.entries(id).map(({ message }) => message.groupText ?? message.body);
}

describe("IRC client", () => {
	function mount(roomCanSend = true, joined = true, memberName = "A") {
		const { bus, source } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		const act = vi.fn((_action: IrcClientAction) => undefined);
		const member = { id: "A", name: memberName, modelSlug: "member-model", status: "idle" } as const;
		const candidate = { id: "B", name: "B", modelSlug: "candidate-model", status: "idle" } as const;
		const close = vi.fn(() => client.close());
		const views = clientViews({
			model,
			host: {
				operatorId: "Shayna",
				operatorName: "Shayna",
				canCreate: true,
				rooms: () => [
					{
						name: "council",
						joined,
						canSend: joined && roomCanSend,
						members: [member],
						capabilities: ["invite"],
					},
				],
				agents: () => [member, candidate],
				act,
			},
			quickReplyKeys: ["alt+r"],
			onClose: close,

			maxRows: () => 30,
		});
		const { client, press } = views;
		return {
			bus,
			...views,
			model,
			act,
			close,
			press,
			dispose() {
				views.dispose();
				model.dispose();
			},
		};
	}

	function expectPanes(client: ClientView, center: string, focused: number): void {
		const parts = client.render(120)[1]!.split(theme.symbols.box.vertical);
		const headings = ["Conversations", center, "Members"];
		for (const [index, title] of headings.entries()) {
			const pane = parts[index + 1]!;
			const titleAt = pane.indexOf(title);
			expect(titleAt).toBeGreaterThanOrEqual(0);
			const prefix = pane.slice(0, titleAt);
			expect(prefix).toContain(theme.fgSgr(index === focused ? "accent" : "dim"));
			if (index !== focused) expect(prefix).not.toContain(theme.fgSgr("accent"));
			expect(Bun.stripANSI(prefix).trim()).toBe(index === focused ? theme.symbols.symbol("nav.cursor") : "");
		}
		const borders = parts.slice(0, -1).map(part => part.match(/\x1b\[[0-9;]*m$/)?.[0]);
		const accent = theme.fgSgr("accent");
		const border = theme.fgSgr("border");
		const expected = [
			[accent, accent, border, border],
			[border, accent, accent, border],
			[border, border, accent, accent],
		];
		expect(borders).toEqual(expected[focused] ?? [border, border, border, border]);
	}

	it("moves the accent heading, marker and pane edges with Tab and Ctrl+N", () => {
		const view = mount();
		try {
			view.client.open("resume", { conversationId: ircRoomId("council") });
			expectPanes(view, "#council", 1);
			view.press("\t");
			expectPanes(view, "#council", 2);
			view.press("\x0e");
			expectPanes(view, "#council", 0);
			view.press("\t");
			expectPanes(view, "#council", 1);
			view.focused.set(false);
			expectPanes(view, "#council", -1);
		} finally {
			view.dispose();
		}
	});

	it("marks the Traffic feed on open and the roster when it takes over the center pane", () => {
		const view = mount();
		try {
			view.client.open("traffic");
			expectPanes(view, "Traffic", 1);
			view.press("\t");
			expectPanes(view, "Traffic", 0);
			view.press("\x1b[B");
			view.press("\r");
			expectPanes(view, "Roster", 1);
			view.press("\t");
			expectPanes(view, "Roster", 2);
			view.press("\t");
			const compactHeading = view.render(30)[1]!;
			expect(Bun.stripANSI(compactHeading)).toContain(`${theme.symbols.symbol("nav.cursor")} Conversations`);
			expect(compactHeading).toContain(theme.fgSgr("accent"));
		} finally {
			view.dispose();
		}
	});

	it("marks whichever IRC popup or invite page takes focus", () => {
		const view = mount();
		try {
			const expectPopup = (title: string) => {
				const lines = view.render(120);
				expect(lines[0]).toContain(theme.fg("accent", ` ${theme.symbols.symbol("nav.cursor")} ${title} `));
				expect(lines[1]?.startsWith(theme.fg("accent", theme.symbols.box.vertical))).toBe(true);
			};
			view.client.open();
			view.press("n");
			expectPopup("New room…");
			view.press("\x1b");
			view.client.open("resume", { conversationId: ircRoomId("council") });
			view.press("\t");
			view.press("i");
			expectPopup("Invite agents to #council");
			view.press("s");
			expectPopup("Select matching agents");
			view.press("\r");
			view.press("\r");
			expectPopup("Confirm invitations");
			view.press("\x1b");
			view.press("\x1b");
			expectPanes(view, "#council", 2);
			view.press("\t");
			view.press("o");
			expectPopup("#council");
		} finally {
			view.dispose();
		}
	});

	it("opens the latest notifying DM with its composer focused and preserves its draft on Escape", async () => {
		const view = mount();
		try {
			await send(view.bus, "A", "Shayna", "needs a reply");
			await send(view.bus, "B", "A", "newer, but passive");
			view.client.open("quickReply");
			view.press("my draft");
			view.press("\x1b");
			expect(view.close).not.toHaveBeenCalled();
			view.press("q");
			expect(view.close).toHaveBeenCalledTimes(1);
			view.client.open("quickReply");
			view.press("\r");
			expect(view.act).toHaveBeenCalledWith({
				kind: "send",
				conversationId: ircDmId("Shayna", "A"),
				text: "my draft",
			});
		} finally {
			view.dispose();
		}
	});

	it("opens the normal sidebar with no notification, even after broadcast traffic reached the operator", async () => {
		const view = mount();
		try {
			await view.bus.send({ from: "A", to: "Shayna", body: "broadcast", broadcast: true, localOnly: true });
			view.client.open("quickReply");
			expect(view.model.selected).toBe(IRC_TRAFFIC_ID);
			view.press("\x1b");
			expect(view.close).not.toHaveBeenCalled();
			view.press("q");
			expect(view.close).toHaveBeenCalledTimes(1);
		} finally {
			view.dispose();
		}
	});

	it("keeps the latest notifying room selected and explains when it is read-only", async () => {
		const view = mount(false);
		try {
			await send(view.bus, "B", "Shayna", "older DM");
			await view.bus.send({
				from: "A",
				to: "Shayna",
				body: "@Shayna room update",
				group: "council",
				broadcast: true,
				localOnly: true,
			});
			view.client.open("quickReply");
			expect(view.model.selected).toBe(ircRoomId("council"));
			expect(view.render(120).join("\n")).toContain("You can't send in #council");
			view.press("not sent");
			view.press("\r");
			expect(view.act).not.toHaveBeenCalled();
		} finally {
			view.dispose();
		}
	});

	it("opens the selected group's composer rather than the newest Traffic message", async () => {
		const view = mount();
		try {
			await view.bus.send({
				from: "A",
				to: "Shayna",
				body: "@Shayna question",
				group: "council",
				broadcast: true,
				localOnly: true,
			});
			await send(view.bus, "B", "Shayna", "more recent DM");
			view.client.open("traffic");
			view.press("\x1b[A");
			view.press("\x1br");
			view.press("room reply");
			view.press("\r");
			expect(view.act).toHaveBeenCalledWith({
				kind: "send",
				conversationId: ircRoomId("council"),
				text: "room reply",
			});
		} finally {
			view.dispose();
		}
	});

	it("replies privately to a group-less broadcast in Traffic", async () => {
		const view = mount();
		try {
			await view.bus.send({ from: "A", to: "Shayna", body: "broadcast", broadcast: true, localOnly: true });
			view.client.open("traffic");
			view.press("\x1br");
			view.press("private reply");
			view.press("\r");
			expect(view.act).toHaveBeenCalledWith({
				kind: "send",
				conversationId: ircDmId("Shayna", "A"),
				text: "private reply",
			});
		} finally {
			view.dispose();
		}
	});

	it("leaves the composer for the message list on Escape, keeps the draft through every motion, and never closes", async () => {
		const view = mount();
		setMenuSearchVimMode(true);
		try {
			await send(view.bus, "A", "Shayna", "needs a reply");
			view.client.open("quickReply");
			view.press("my draft");
			view.press("\x1b");
			// j, k, Ctrl+D, Ctrl+U, g, G, then a printable key with no meaning here.
			for (const key of ["j", "k", "\x04", "\x15", "g", "G", "x"]) view.press(key);
			view.press("\x1b");
			expect(view.close).not.toHaveBeenCalled();
			expect(view.act).not.toHaveBeenCalled();
			view.press("i");
			view.press("\r");
			expect(view.act).toHaveBeenCalledWith({
				kind: "send",
				conversationId: ircDmId("Shayna", "A"),
				text: "my draft",
			});
		} finally {
			setMenuSearchVimMode(false);
			view.dispose();
		}
	});

	it("moves the selection through a watched room without sending, composing or closing", async () => {
		const view = mount(true, false);
		setMenuSearchVimMode(true);
		try {
			// Alternating senders, so every message is its own group and keeps a header.
			for (let index = 1; index <= 30; index++) {
				await view.bus.send({
					from: index % 2 ? "A" : "B",
					to: "Shayna",
					body: `message ${index}`,
					group: "council",
					broadcast: true,
					localOnly: true,
				});
			}
			view.client.open("resume");
			view.render(120);
			view.client.handleNativeEvent({
				type: "activate",
				key: "sidebar",
				item: `s${stableKey(ircRoomId("council"))}`,
			});
			// Unjoined: Enter offers Spy first, which watches without joining.
			view.press("\r");
			const selected = () => {
				const lines = view.render(120).filter(line => line.includes(theme.bg("selectedBg", "x").split("x")[0]!));
				return Number(/message (\d+)/.exec(Bun.stripANSI(lines.join("\n")))?.[1]);
			};
			expect(view.render(120).join("\n")).toContain("Watching");
			expect(selected()).toBe(30);
			view.press("k");
			expect(selected()).toBe(29);
			view.press("\x15");
			const halfUp = selected();
			expect(halfUp).toBeLessThan(28);
			view.press("\x04");
			expect(selected()).toBeGreaterThan(halfUp);
			view.press("g");
			expect(selected()).toBe(1);
			view.press("k");
			expect(selected()).toBe(1);
			view.press("G");
			view.press("j");
			expect(selected()).toBe(30);
			// PageUp/PageDown move the selection a full page of rows, further than a half page, and stop at the ends.
			view.press("\x15");
			const halfPage = 30 - selected();
			view.press("G");
			view.press("\x1b[5~");
			const pageUp = selected();
			expect(30 - pageUp).toBeGreaterThan(halfPage);
			view.press("\x1b[5~");
			expect(selected()).toBeLessThan(pageUp);
			view.press("\x1b[6~");
			expect(selected()).toBe(pageUp);
			for (let press = 0; press < 10; press++) view.press("\x1b[6~");
			expect(selected()).toBe(30);
			view.press("i");
			expect(Bun.stripANSI(view.render(120).join("\n"))).toContain("join it to write");
			view.press("typed");
			view.press("\r");
			view.press("\x1b");
			expect(view.act).not.toHaveBeenCalled();
			expect(view.close).not.toHaveBeenCalled();
		} finally {
			setMenuSearchVimMode(false);
			view.dispose();
		}
	});

	it("filters Traffic by sender and body, and opens the selected match's conversation", async () => {
		const view = mount();
		try {
			await send(view.bus, "A", "Shayna", "ready from A");
			await send(view.bus, "A", "Shayna", "not a match");
			await send(view.bus, "B", "Shayna", "ready from B");
			view.client.open("traffic");
			view.press("/");
			for (const key of "/^A: ready") view.press(key);
			view.press("\r");
			const rows = () => Bun.stripANSI(view.render(120).join("\n"));
			expect(rows()).toContain("ready from A");
			expect(rows()).not.toContain("ready from B");
			expect(rows()).not.toContain("not a match");
			view.press("\r");
			expect(view.model.selected).toBe(ircDmId("Shayna", "A"));
			expect(rows()).toContain("not a match");
		} finally {
			view.dispose();
		}
	});

	it("shows a matching arrival under an unchanged Traffic filter", async () => {
		const view = mount();
		try {
			await send(view.bus, "A", "Shayna", "ready from A");
			view.client.open("traffic");
			view.press("/");
			for (const key of "ready") view.press(key);
			view.press("\r");
			const rows = () => Bun.stripANSI(view.render(120).join("\n"));
			expect(rows()).toContain("ready from A");
			await send(view.bus, "B", "Shayna", "ready from B");
			await send(view.bus, "B", "Shayna", "not a match");
			expect(rows()).toContain("ready from B");
			expect(rows()).not.toContain("not a match");
		} finally {
			view.dispose();
		}
	});

	describe("native description", () => {
		/** Depth-first search of a described tree, with each match's keypath. */
		function find(root: TspNode, test: (node: TspNode) => boolean, path = ""): [TspNode, string] | undefined {
			if (test(root)) return [root, path];
			for (const [index, child] of (root.c ?? []).entries()) {
				if (!("k" in child)) continue;
				const found = find(child, test, `${path}${path ? "/" : ""}${child.id || index}`);
				if (found) return found;
			}
			return undefined;
		}
		const feedOf = (view: ClientView) => find(view.tree(), node => node.id === "feed")!;

		it("bounds the conversation list itself while keeping unread counts and full message content", async () => {
			const name = "資料-ConversationPeerWithAnExtraordinarilyLongDisplayName";
			const message = `The build ID is ${"abcdef0123456789".repeat(7)}. Final words stay visible.`;
			const view = mount(true, true, name);
			try {
				for (let index = 0; index < 10; index++) await send(view.bus, "A", "Shayna", `Unread ${index}`);
				await send(view.bus, "Shayna", "B", message);
				view.client.open("resume", { conversationId: ircDmId("Shayna", "B") });
				for (const cols of [120, 80]) {
					const page = view.tree(cols);
					const side = find(page, node => node.id === "side")?.[0];
					const sidebar = side && find(side, node => node.id === "sidebar")?.[0];
					if (side?.k !== "col" || sidebar?.k !== "list") throw new Error("Expected the conversation sidebar");
					// The native list needs its own width bound; the outer column does not constrain it.
					expect(side.p?.max?.w).toBeDefined();
					expect(sidebar.p?.max).toMatchObject({ w: side.p?.max?.w });
					const dm = find(sidebar, node => node.id === `s${stableKey(ircDmId("Shayna", "A"))}`)![0];
					expect(dm.p).toMatchObject({ label: [{ t: `✉ ${name}` }], value: [{ t: "10" }] });
					expect(find(page, node => node.k === "md")?.[0].p).toMatchObject({ text: message });
				}
			} finally {
				view.dispose();
			}
		});

		async function councilView(count = 30) {
			const view = mount();
			for (let index = 1; index <= count; index++) {
				await view.bus.send({
					from: index % 2 ? "A" : "B",
					to: "Shayna",
					body: `message ${index}`,
					group: "council",
					broadcast: true,
					localOnly: true,
				});
			}
			view.client.open("resume", { conversationId: ircRoomId("council") });
			return view;
		}

		it("opens the message clicked under an unconfirmed replacement filter", async () => {
			const view = mount();
			try {
				await send(view.bus, "A", "Shayna", "first");
				await send(view.bus, "B", "Shayna", "second");
				view.client.open("traffic");
				view.press("/");
				for (const key of "first") view.press(key);
				view.press("\r");
				view.press("/");
				view.tree();
				view.client.handleNativeEvent({
					type: "edit",
					key: "search",
					from: 0,
					to: 5,
					text: "second",
					cursor: 6,
					len: 5,
				});
				const [, path] = feedOf(view);
				const target = view.model.entries(IRC_TRAFFIC_ID).at(-1)!;
				view.client.handleNativeEvent({
					type: "action",
					key: `${path}/${ircFeedNodeKey(target)}`,
					act: "open",
					mods: [],
				});
				expect(view.model.selected).toBe(ircDmId("Shayna", "B"));
			} finally {
				view.dispose();
			}
		});

		it("describes three panes, keeps the message cursor in view, and moves it with keys and PageUp alone", async () => {
			const view = await councilView();
			try {
				const entries = view.model.entries(ircRoomId("council"));
				const root = view.tree();
				expect(view.nativeRoot().props()).toMatchObject({ role: "omp.irc.client" });
				for (const key of ["side", "center", "members"]) expect(find(root, node => node.id === key)).toBeDefined();
				const [feed] = feedOf(view);
				expect(feed.k).toBe("list");
				expect(feed.p).toMatchObject({ selected: ircFeedNodeKey(entries[29]!) });
				// Each sender alternates, so every message is a headed card of its own.
				expect(feed.c?.filter(child => "k" in child && child.k === "card")).toHaveLength(30);
				// An unchanged client hands Tern the same node, so the reconciler skips it.
				const list = () => findNode(view.nativeRoot(), node => node.kind === "list" && node.key() === "feed");
				const mounted = list();
				expect(mounted).toBeDefined();
				expect(list()).toBe(mounted);
				expect(feedOf(view)[0]).toEqual(feed);
				view.press("\x1b[A");
				expect(feedOf(view)[0].p).toMatchObject({ selected: ircFeedNodeKey(entries[28]!) });
				// No rows were rendered: PageUp measures its page from the window, and still moves the selection.
				view.press("\x1b[5~");
				const paged = feedOf(view)[0].p as { selected: string };
				const pagedIndex = entries.findIndex(entry => ircFeedNodeKey(entry) === paged.selected);
				expect(pagedIndex).toBeLessThan(27);
				expect(pagedIndex).toBeGreaterThanOrEqual(0);
			} finally {
				view.dispose();
			}
		});

		it("routes clicks on messages, conversations and members through the keys' code paths", async () => {
			const view = await councilView();
			try {
				const entries = view.model.entries(ircRoomId("council"));
				const [, feedPath] = feedOf(view);
				view.client.handleNativeEvent({
					type: "action",
					key: `${feedPath}/${ircFeedNodeKey(entries[3]!)}`,
					act: "pick",
					mods: [],
				});
				expect(feedOf(view)[0].p).toMatchObject({ selected: ircFeedNodeKey(entries[3]!) });

				// A click on Traffic in the sidebar previews it; a double-click opens it as Enter does.
				const [sidebar, sidebarPath] = find(view.tree(), node => node.id === "sidebar")!;
				const traffic = sidebar.c?.find(child => "k" in child && JSON.stringify(child.p).includes("Traffic"));
				if (!traffic || !("k" in traffic) || !traffic.id) throw new Error("Expected a Traffic row");
				view.client.handleNativeEvent({ type: "select", key: sidebarPath, item: traffic.id });
				expect(view.model.selected).toBe(ircRoomId("council"));
				view.client.handleNativeEvent({ type: "activate", key: sidebarPath, item: traffic.id });
				expect(view.model.selected).toBe(IRC_TRAFFIC_ID);

				// Back in the room, a double-click on a member opens the member menu (a choices popup).
				view.client.open("resume", { conversationId: ircRoomId("council") });
				const [members, membersPath] = find(view.tree(), node => node.id === "members" && node.k === "list")!;
				const member = members.c?.[0];
				if (!member || !("k" in member) || !member.id) throw new Error("Expected a member row");
				view.client.handleNativeEvent({ type: "activate", key: membersPath, item: member.id });
				const popup = find(view.tree(), node => node.id === "choices");
				expect(popup?.[0].c?.length).toBeGreaterThan(1);
				// The close button closes the client, as `q` does.
				view.client.handleNativeEvent({ type: "action", key: "head/esc-close", act: "close", mods: [] });
				expect(view.close).toHaveBeenCalled();
			} finally {
				view.dispose();
			}
		});

		it("turns a long room's message list to the earlier page from its row, selecting where reading continues", async () => {
			const view = await councilView(130);
			try {
				const entries = view.model.entries(ircRoomId("council"));
				const [feed, feedPath] = feedOf(view);
				const hasRow = (list: TspNode, key: string) => list.c?.some(child => "k" in child && child.id === key);
				expect(hasRow(feed, "earlier")).toBe(true);
				view.client.handleNativeEvent({ type: "action", key: `${feedPath}/earlier`, act: "earlier", mods: [] });
				const [paged] = feedOf(view);
				expect(paged.p).toMatchObject({ selected: ircFeedNodeKey(entries[29]!) });
				expect(hasRow(paged, "earlier")).toBe(false);
				expect(hasRow(paged, "newer")).toBe(true);
				expect(view.model.selected).toBe(ircRoomId("council"));
			} finally {
				view.dispose();
			}
		});

		it("redraws a failed fan-out card once a later leg of the same send is delivered", async () => {
			const view = mount();
			try {
				const leg = {
					from: "A",
					group: "council",
					groupText: "room hello",
					body: "room hello",
					broadcast: true,
					localOnly: true,
					fanoutId: "one-room-send",
				};
				await view.bus.send({ ...leg, to: "Nobody" });
				view.client.open("resume", { conversationId: ircRoomId("council") });
				const feed = () => JSON.stringify(feedOf(view)[0]);
				expect(feed()).toContain("Unknown agent");
				await view.bus.send({ ...leg, to: "Shayna" });
				expect(feed()).toContain("room hello");
				expect(feed()).not.toContain("Unknown agent");
			} finally {
				view.dispose();
			}
		});
	});
});

describe("IRC conversation client model", () => {
	it("opens the stable remote session on arrival without merging identically named local or remote agents", async () => {
		const listeners = new Set<() => void>();
		const entries: IrcLogEntry[] = [];
		const source = {
			entries: () => entries,
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		};
		const push = (id: string, from: string, to: string, remote?: IrcLogEntry["message"]["remote"]) => {
			entries.push({ message: { id, from, to, body: id, ts: 1, remote }, outcome: "injected", broadcast: false });
			for (const listener of listeners) listener();
		};
		const first = ircSessionDmId("workspace-one");
		const second = ircSessionDmId("workspace-two");
		const local = ircDmId("Main", "Operator");
		const client = new IrcClientModel(source, { operatorId: "Operator", rootId: "Main" });
		let actions = 0;
		const remote = clientViews({
			model: client,
			host: {
				operatorId: "Operator",
				operatorName: "Operator",
				agents: () => [],
				rooms: () => [],
				act: () => {
					actions++;
					return undefined;
				},
			},
			onClose: () => {},

			maxRows: () => 24,
		});
		const { client: overlay } = remote;
		try {
			push("local", "Operator", "Main");
			push("other session", "Main", "Main", {
				sessionId: "workspace-two",
				title: "Work",
				primaryId: "Main",
				actingId: "Main",
				role: "primary",
				direction: "inbound",
			});
			push("remote ping", "Scout", "Main", {
				sessionId: "workspace-one",
				title: "Work",
				primaryId: "Main",
				actingId: "Scout",
				role: "agent",
				direction: "inbound",
			});
			push("explicit reply", "Main", "Main", {
				sessionId: "workspace-one",
				title: "Renamed Work",
				primaryId: "Main",
				actingId: "Main",
				role: "primary",
				direction: "outbound",
			});
			expect(bodies(client, local)).toEqual(["local"]);
			expect(bodies(client, second)).toEqual(["other session"]);
			expect(bodies(client, first)).toEqual(["remote ping", "explicit reply"]);
			expect(otherIrcDmPeer(first, "Operator")).toBeUndefined();
			expect(client.unread(second)).toBe(1);
			overlay.open();
			expect(client.selected).toBe(first);
			const screen = Bun.stripANSI(remote.render(180).join("\n"));
			expect(screen).toContain("session Renamed Work (workspace-one)");
			expect(screen).toContain("Scout (agent)");
			expect(screen).toContain("→ Main (primary)");
			expect(screen).not.toContain("@ session");
			expect(screen).toContain("Ask your agent to reply to this session");
			const native = JSON.stringify(remote.tree(180));
			expect(native).toContain("session Renamed Work (workspace-one)");
			expect(native).toContain("Scout (agent)");
			expect(native).toContain("Main (primary)");
			expect(native).toContain("Ask your agent to reply to this session");
			remote.press("\r");
			remote.press("should not send");
			remote.press("\r");
			expect(actions).toBe(0);
			expect(client.unread(first)).toBe(0);
			expect(client.unread(second)).toBe(1);
			client.setPinned(first, true);
			client.setNotificationLevel(second, "none");
			const restored = new IrcClientModel(source, {
				operatorId: "Operator",
				rootId: "Main",
				snapshot: client.snapshot(),
			});
			try {
				expect(restored.conversations()[0]).toMatchObject({ id: first, pinned: true, unread: 0 });
				push("quiet", "Main", "Main", {
					sessionId: "workspace-two",
					primaryId: "Main",
					actingId: "Main",
					role: "primary",
					direction: "inbound",
				});
				expect(restored.unread(second)).toBe(2);
				expect(restored.open()).toBe(first);
			} finally {
				restored.dispose();
			}
		} finally {
			remote.dispose();
			client.dispose();
		}
	});

	it("projects both directions of a DM in send order and previews without clearing unread", async () => {
		const { bus, source } = fixture();
		await send(bus, "A", "Shayna", "question");
		await send(bus, "Shayna", "A", "answer");
		await send(bus, "B", "A", "third-party");
		const client = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			const direct = ircDmId("Shayna", "A");
			const observed = ircDmId("A", "B");
			expect(otherIrcDmPeer(direct, "Shayna")).toBe("A");
			expect(otherIrcDmPeer(observed, "Shayna")).toBeUndefined();
			expect(bodies(client, direct)).toEqual(["question", "answer"]);
			expect(bodies(client, IRC_TRAFFIC_ID)).toEqual(["question", "answer", "third-party"]);
			expect(client.selected).toBe(IRC_TRAFFIC_ID);
			expect(client.unread(direct)).toBe(1);
			expect(client.unread()).toBe(2);
			client.open("resume", direct);
			expect(client.unread(direct)).toBe(0);
			expect(client.unread()).toBe(1);
			await send(bus, "A", "Shayna", "new while reading");
			expect(client.unread(direct)).toBe(1);
			client.markRead();
			expect(client.unread(direct)).toBe(0);
		} finally {
			client.dispose();
		}
	});

	it("keeps passive traffic from stealing the last position and jumps on a new addressed DM", async () => {
		const { bus, source } = fixture();
		const a = ircDmId("Shayna", "A");
		const b = ircDmId("Shayna", "B");
		await send(bus, "B", "Shayna", "hydrated backlog, not a new alert");
		const client = new IrcClientModel(source, {
			operatorId: "Shayna",
			snapshot: { lastConversation: a, pinned: [], read: [] },
		});
		try {
			expect(client.open()).toBe(a);
			client.close();
			await send(bus, "A", "B", "passive chatter");
			expect(client.open()).toBe(a);
			client.close();
			await send(bus, "B", "Shayna", "new alert");
			await send(bus, "A", "B", "newer, but passive");
			expect(client.open()).toBe(b);
			client.close();
			expect(client.open("traffic")).toBe(IRC_TRAFFIC_ID);
			expect(bodies(client).at(-1)).toBe("newer, but passive");
			expect(client.unread()).toBe(0);
		} finally {
			client.dispose();
		}
	});

	it("counts quiet room and DM arrivals without choosing them as the Alt+I target", async () => {
		const { bus, source } = fixture();
		const room = ircRoomId("council");
		const fallback = ircDmId("Shayna", "A");
		const dm = ircDmId("Shayna", "B");
		await bus.group("A", { op: "create", group: "council", members: ["A", "B", "Shayna"], notice: "silent" });
		const client = new IrcClientModel(source, { operatorId: "Shayna", roomNotificationDefault: () => "all" });
		try {
			client.open("resume", fallback);
			client.close();
			client.setNotificationLevel(room, "none");
			client.setNotificationLevel(dm, "mentions");
			await bus.group("A", { op: "send", group: "council", message: "@everyone quiet room" });
			await send(bus, "B", "Shayna", "hello @Shayna-other");
			expect(client.unread(room)).toBe(1);
			expect(client.unread(dm)).toBe(1);
			// Making the old room activity eligible now must not make it a fresh notification.
			client.setNotificationLevel(room, "all");
			expect(client.open()).toBe(fallback);
			client.close();
			await send(bus, "B", "Shayna", "(@operator) decision");
			expect(client.open()).toBe(dm);
			client.close();
			await bus.group("A", { op: "send", group: "council", message: "unmentioned activity" });
			expect(client.open()).toBe(room);
		} finally {
			client.dispose();
		}
	});

	it("counts a room fan-out once and restores room selection, pins, and read state", async () => {
		const { bus, source } = fixture();
		const room = ircRoomId("council");
		const created = await bus.group("A", { op: "create", group: "council", members: ["A", "B", "Shayna"] });
		expect(created.isError).not.toBe(true);
		const client = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			client.open("traffic");
			client.close();
			const receipt = await bus.group("A", { op: "send", group: "council", message: "@Shayna-other passive" });
			expect(receipt.receipts).toHaveLength(3);
			expect(client.open()).toBe(IRC_TRAFFIC_ID);
			client.close();
			await bus.group("A", { op: "send", group: "council", message: "(@Shayna) hello\nsecond line" });
			expect(client.unread(room)).toBe(1);
			expect(client.unread()).toBe(1);
			const traffic = client.entries(IRC_TRAFFIC_ID).at(-1)!;
			expect(ircEntryConversationId(traffic)).toBe(room);
			expect(ircEntryId(traffic)).toBe(ircEntryId(client.entries(room).at(-1)!));
			expect(bodies(client, room).filter(body => body.endsWith("second line"))).toEqual([
				"(@Shayna) hello\nsecond line",
			]);
			expect(client.open()).toBe(room);
			client.close();
			client.setPinned(room, true);
			await send(bus, "B", "A", "new unpinned conversation");
			const restored = new IrcClientModel(source, { operatorId: "Shayna", snapshot: client.snapshot() });
			try {
				expect(restored.conversations(["everyone"]).map(item => item.id)).toEqual([
					room,
					ircDmId("B", "A"),
					ircRoomId("everyone"),
				]);
				expect(restored.unread(room)).toBe(0);
				expect(restored.unread()).toBe(1);
				expect(restored.open()).toBe(room);
			} finally {
				restored.dispose();
			}
		} finally {
			client.dispose();
		}
	});

	it("keeps a logical row at its original position when a later leg becomes its representative", async () => {
		const { bus, source } = fixture();
		const client = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			const groupSend = {
				from: "A",
				group: "council",
				groupText: "@Shayna room message",
				body: "@Shayna room message",
				broadcast: true,
				localOnly: true,
				fanoutId: "one-room-send",
			};
			await bus.send({ ...groupSend, to: "B" });
			await send(bus, "A", "B", "later logical message");
			const initial = client.entries(IRC_TRAFFIC_ID);
			expect(initial.map(entry => entry.message.to)).toEqual(["B", "B"]);
			await bus.send({ ...groupSend, to: "Shayna" });
			const delivered = client.entries(IRC_TRAFFIC_ID);
			expect(delivered.map(entry => entry.message.to)).toEqual(["Shayna", "B"]);
			expect(delivered.map(ircEntryId)).toEqual(initial.map(ircEntryId));
			expect(client.unread()).toBe(2);
			expect(client.open()).toBe(ircRoomId("council"));
		} finally {
			client.dispose();
		}
	});

	it("hands out a fresh projection when an arrival or a later fan-out leg changes it, leaving earlier reads intact", async () => {
		const { bus, source } = fixture();
		const client = new IrcClientModel(source, { operatorId: "Shayna" });
		const room = ircRoomId("council");
		try {
			const leg = {
				from: "A",
				group: "council",
				groupText: "room message",
				body: "room message",
				broadcast: true,
				localOnly: true,
				fanoutId: "one-room-send",
			};
			await bus.send({ ...leg, to: "Nobody" });
			const failedTraffic = client.entries(IRC_TRAFFIC_ID);
			const failedRoom = client.entries(room);
			expect(failedRoom.map(entry => entry.outcome)).toEqual(["failed"]);
			await bus.send({ ...leg, to: "Shayna" });
			const traffic = client.entries(IRC_TRAFFIC_ID);
			expect(traffic).not.toBe(failedTraffic);
			expect(client.entries(room)).not.toBe(failedRoom);
			expect(traffic.map(entry => entry.message.to)).toEqual(["Shayna"]);
			expect(client.entries(room).map(entry => entry.message.to)).toEqual(["Shayna"]);
			expect(failedTraffic.map(entry => entry.outcome)).toEqual(["failed"]);
			expect(failedRoom.map(entry => entry.outcome)).toEqual(["failed"]);
			await send(bus, "B", "Shayna", "later arrival");
			expect(client.entries(IRC_TRAFFIC_ID)).not.toBe(traffic);
			expect(client.entries(IRC_TRAFFIC_ID)).toHaveLength(2);
			expect(traffic).toHaveLength(1);
		} finally {
			client.dispose();
		}
	});

	it("projects appended, reinserted, trimmed and rerouted history as a fresh projection of the same ledger would", () => {
		const listeners = new Set<() => void>();
		let ledger: IrcLogEntry[] = [];
		const source = {
			entries: () => ledger,
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		};
		const change = (next: IrcLogEntry[]) => {
			ledger = next;
			for (const listener of listeners) listener();
		};
		const leg = (
			id: string,
			from: string,
			to: string,
			extra: Partial<IrcLogEntry["message"]> = {},
			outcome: IrcLogEntry["outcome"] = "injected",
		): IrcLogEntry => ({ message: { id, from, to, body: id, ts: 1, ...extra }, outcome, broadcast: false });
		const remote = (sessionId: string) => ({
			sessionId,
			primaryId: "Main",
			actingId: "Main",
			role: "group" as const,
			direction: "outbound" as const,
		});
		const options = { operatorId: "Shayna" };
		const client = new IrcClientModel(source, options);
		const projection = (model: IrcClientModel) => {
			const conversations = model.conversations();
			return {
				traffic: model.entries(IRC_TRAFFIC_ID),
				unread: model.unread(),
				conversations: conversations.map(({ id, unread, lastMessageAt }) => ({
					id,
					unread,
					lastMessageAt,
					entries: model.entries(id),
				})),
			};
		};
		const expectFresh = () => {
			const fresh = new IrcClientModel(source, options);
			try {
				expect(projection(client)).toEqual(projection(fresh));
			} finally {
				fresh.dispose();
			}
		};
		try {
			const dm = leg("dm", "A", "Shayna");
			const failedRoom = leg("room-B", "A", "B", { group: "council", fanoutId: "room" }, "failed");
			change([dm, failedRoom]);
			expectFresh();
			const room = leg("room-Shayna", "A", "Shayna", { group: "council", fanoutId: "room" });
			const reply = leg("reply", "Shayna", "A");
			change([...ledger, room, reply]);
			expectFresh();
			expect(client.entries(ircRoomId("council"))).toEqual([room]);
			// A send that started earlier settles last: it lands before the newer rows.
			const settledLate = leg("late", "B", "Shayna");
			change([dm, settledLate, failedRoom, room, reply]);
			expectFresh();
			change(ledger.slice(2));
			expectFresh();
			// At the cap each arrival trims the oldest entries; a trim through a send's legs rebuilds.
			for (let index = 0; index < 4; index++) {
				change([...ledger.slice(1), leg(`capped-${index}`, index % 2 ? "A" : "B", "Shayna")]);
				expectFresh();
			}
			const failedSplit = leg("split-B", "A", "B", { group: "ops", fanoutId: "split" }, "failed");
			change([...ledger.slice(1), failedSplit, leg("between", "B", "Shayna")]);
			expectFresh();
			const split = leg("split-Shayna", "A", "Shayna", { group: "ops", fanoutId: "split" });
			change([...ledger.slice(1), split]);
			expectFresh();
			expect(client.entries(ircRoomId("ops"))).toEqual([split]);
			change(ledger.slice(ledger.indexOf(failedSplit) + 1));
			expectFresh();
			change([...ledger.slice(1), leg("after-split", "A", "Shayna")]);
			expectFresh();
			// A later leg of one send can name a different session than the row's representative.
			const failedRemote = leg(
				"remote-one",
				"Shayna",
				"Main",
				{ fanoutId: "remote", remote: remote("one") },
				"failed",
			);
			change([...ledger, failedRemote]);
			expectFresh();
			const rerouted = leg("remote-two", "Shayna", "Main", { fanoutId: "remote", remote: remote("two") });
			change([...ledger, rerouted]);
			expectFresh();
			expect(client.entries(ircSessionDmId("one"))).toEqual([]);
			expect(client.entries(ircSessionDmId("two"))).toEqual([rerouted]);
		} finally {
			client.dispose();
		}
	});

	it("keeps a read fan-out row read when a later leg arrives as the ledger trims its first leg", () => {
		const listeners = new Set<() => void>();
		let ledger: IrcLogEntry[] = [];
		const source = {
			entries: () => ledger,
			subscribe: (listener: () => void) => {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
		};
		const change = (next: IrcLogEntry[]) => {
			ledger = next;
			for (const listener of listeners) listener();
		};
		const leg = (id: string, from: string, to: string, fanoutId?: string): IrcLogEntry => ({
			message: { id, from, to, body: id, ts: 1, ...(fanoutId ? { group: "council", fanoutId } : {}) },
			outcome: "injected",
			broadcast: false,
		});
		const room = ircRoomId("council");
		const client = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			const first = leg("x-B", "A", "B", "x");
			const b = leg("b", "B", "Shayna");
			const c = leg("c", "C", "Shayna");
			change([first, b, c]);
			client.trackUnviewed(true);
			client.open("resume", room);
			client.close();
			expect(client.unread(room)).toBe(0);
			const unviewed = client.unviewed();
			change([b, c, leg("x-Shayna", "A", "Shayna", "x")]);
			expect(client.unread(room)).toBe(0);
			expect(client.unviewed()).toBe(unviewed);
			expect(client.arrivedSinceOpen).toBe(false);
		} finally {
			client.dispose();
		}
	});
});

it("owns one IRC screen, retains per-peer drafts and rejects sends from a previous conversation", async () => {
	await using ui = await nativeShell(undefined, { features: ["aside", "settle", "scroll"] });
	const { bus, source } = fixture();
	const model = new IrcClientModel(source, { operatorId: "Shayna" });
	const act = vi.fn((_action: IrcClientAction) => "Delivery failed");
	const setActive = vi.fn();
	const owner = {
		model,
		host: { operatorId: "Shayna", operatorName: "Shayna", rooms: () => [], agents: () => [], act },
		setActive,
		resolveTarget: ({ dm }: { dm: string }) => ({ conversationId: ircDmId("Shayna", dm) }),
	};
	const ctx = {
		shell: ui.shell,
		settings: Settings.isolated(),
		keybindings: getKeybindings(),
		ircClient: owner,
		composer: { field: null, completing: () => false },
		showStatus: vi.fn(),
	} as unknown as InteractiveModeContext;
	const selector = new SelectorController(ctx);
	try {
		selector.showIrcViewer({ dm: "A" });
		const screen = ui.surface("screen")!;
		expect(screen.role).toBe("omp.irc");
		expect(screen.main.map(n => n.p.role)).toContain("omp.irc.client");
		ui.type("i");
		ui.type("\x1b[200~tiny paste\x1b[201~");
		const a = ui.node("editor");
		expect(a.p.text).toBe("tiny paste");
		expect(a.p.sendable).toBe(true);
		ui.type("\x1b");
		expect(ui.node("editor").p).toMatchObject({ mode: "PTY", sendable: false, text: "tiny paste" });
		selector.showIrcViewer({ dm: "B" });
		ui.type("i");
		const b = ui.node("editor");
		expect(b.id).not.toBe(a.id);
		expect(b.p.text).toBe("");
		ui.send({ ev: "send", sf: screen.id, id: a.id, text: "late" });
		expect(act).not.toHaveBeenCalled();
		selector.showIrcViewer({ dm: "A" });
		ui.type("i");
		expect(ui.node("editor").p.text).toBe("tiny paste");
		ui.send({ ev: "send", sf: screen.id, id: ui.node("editor").id, text: "tiny paste" });
		await Promise.resolve();
		await Promise.resolve();
		expect(act).toHaveBeenCalledWith({ kind: "send", conversationId: ircDmId("Shayna", "A"), text: "tiny paste" });
		expect(ui.node("editor").p.text).toBe("tiny paste");
		expect(setActive.mock.calls).toEqual([[true]]);
		ui.shell.overlays.top()!.close();
		expect(setActive.mock.calls).toEqual([[true], [false]]);
		expect(ui.surface("screen")).toBeUndefined();
		await send(bus, "B", "Shayna", "while closed");
		selector.showIrcViewer();
		expect(model.selected).toBe(ircDmId("Shayna", "B"));
		selector.showIrcViewer({ dm: "A" });
		expect(ui.node("editor").p.text).toBe("tiny paste");
		selector.disposeIrcViewer();
		expect(ui.surface("screen")).toBeUndefined();
		expect(setActive.mock.calls).toEqual([[true], [false], [true], [false]]);
	} finally {
		selector.disposeIrcViewer();
		model.dispose();
	}
});
