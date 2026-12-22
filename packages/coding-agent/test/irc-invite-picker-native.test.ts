import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	type IrcInviteAgent,
	type IrcInviteConfirmation,
	IrcInvitePickerComponent,
} from "../src/modes/components/irc-invite-picker";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import { stableKey } from "../src/ui/overlays/pickers/format";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { signal, type UiNode, type UiEvent } from "@oh-my-pi/pi-tui";
import { bubbleEvent, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { mountLayer, firstOfKind, type LayerTerminal } from "./helpers/layer-terminal";
import type { TspText, TspNode } from "@oh-my-pi/pi-wire";
import { nativeShell } from "./helpers/native-shell";
const mounted: LayerTerminal[] = [];
afterEach(() => {
	for (const m of mounted.splice(0)) m.dispose();
});
function snapshot(node: UiNode): TspNode {
	return { k: node.kind, id: node.key() ?? "", p: node.props(), c: node.children().map(snapshot) } as TspNode;
}
const DOWN = "\x1b[B";
const ENTER = "\r";
const SPACE = " ";

const ROSTER: readonly IrcInviteAgent[] = [
	{ id: "rue", name: "Rue", modelSlug: "openai/gpt-run", status: "running" },
	{ id: "ida", name: "Ida", modelSlug: "anthropic/claude-idle", status: "idle" },
	{ id: "pax", name: "Pax", modelSlug: "muse/ember-parked", status: "parked" },
	{ id: "mem", name: "Member", modelSlug: "anthropic/claude-member", status: "idle" },
];

/** A picker open on `#dev`; the roster hands out fresh objects on every read, as the live host does. */
function openPicker(memberIds = new Set(["mem"])) {
	const confirmed: IrcInviteConfirmation[] = [];
	let renders = 0;
	const picker = new IrcInvitePickerComponent({
		getRoomRoster: () => ({ agents: ROSTER.map(agent => ({ ...agent })), memberIds }),
		onConfirm: confirmation => confirmed.push(confirmation),
		onClose: () => {},
		requestRender: () => {
			renders++;
		},
	});
	picker.open("dev");
	const focus = signal(true);
	const layer = mountLayer(() => picker.view(focus), { focusKind: "card" });
	mounted.push(layer);
	const root = () => firstOfKind(layer.term.surface.layer()[0]!, "card")!;
	const tree = (active = true) => {
		focus.set(active);
		return snapshot(root());
	};
	function send(event: UiEvent) {
		const leaf = event.key.split("/").at(-1);
		const findNode = (node: UiNode): UiNode | undefined =>
			node.key() === leaf ? node : node.children().map(findNode).find(Boolean);
		const target = findNode(root());
		if (!target) return;
		const path = pathTo([root()], target);
		bubbleEvent(path, { ...event, key: keypathOf(path) });
	}
	return { picker, confirmed, renders: () => renders, tree, send, press: layer.handleInput, root };
}
function plain(content: TspText | undefined): string {
	if (content === undefined) return "";
	return typeof content === "string" ? content : content.map(part => part.t).join("");
}

function find(root: TspNode, match: (node: TspNode) => boolean): TspNode | undefined {
	const stack: TspNode[] = [root];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (match(current)) return current;
		for (const child of current.c ?? []) stack.push(child);
	}
	return undefined;
}

function listOf(root: TspNode, key: string): Extract<TspNode, { k: "list" }> {
	const list = find(root, node => node.k === "list" && node.id === key);
	if (list?.k !== "list") throw new Error(`no list "${key}" described`);
	return list;
}

/** A list's children as text: group headings as `# Heading`, items as `label | value`. */
function rows(list: TspNode): string[] {
	const out: string[] = [];
	for (const child of list.c ?? []) {
		if (child.k === "item") {
			const value = plain(child.p?.value);
			out.push(value ? `${plain(child.p?.label)} | ${value}` : plain(child.p?.label));
		} else if (child.k === "text") out.push(`# ${plain(child.p?.spans ?? child.p?.text)}`);
	}
	return out;
}

/** Every piece of text the description shows outside its lists and inputs. */
function texts(root: TspNode): string[] {
	const out: string[] = [];
	const stack: TspNode[] = [root];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.k === "list" || current.k === "input") continue;
		if (current.k === "text") out.push(plain(current.p?.spans ?? current.p?.text));
		for (const child of current.c ?? []) stack.push(child);
	}
	return out;
}

/** The footer hints as `keys | label`, alternatives separated by spaces. */
function hints(root: TspNode): string[] {
	const strip = find(root, node => node.k === "row" && node.p?.role === "omp.overlay.hints");
	if (!strip) throw new Error("no hint strip described");
	return (strip.c ?? []).map(group => {
		const keys: string[] = [];
		let label = "";
		for (const part of group.c ?? []) {
			if (part.k === "kbd") keys.push(part.p?.keys.join("+") ?? "");
			else if (part.k === "text") label = plain(part.p?.spans ?? part.p?.text);
		}
		return `${keys.join(" ")} | ${label}`;
	});
}

describe("IRC invite picker described natively", () => {
	let on: string;
	let off: string;

	const vim = getMenuSearchVimMode();

	beforeAll(async () => {
		const theme = currentTheme();
		on = theme.symbols.symbol("checkbox.checked");
		off = theme.symbols.symbol("checkbox.unchecked");
	});

	beforeEach(() => {
		setMenuSearchVimMode(false);
	});

	afterAll(() => {
		setMenuSearchVimMode(vim);
	});

	it("lists the eligible agents grouped by state with their marks, slugs, cursor and count", () => {
		const { tree, press, send, root: mountedRoot } = openPicker();
		const root = tree();

		expect(root.k).toBe("card");
		expect(root.p).toMatchObject({ role: "omp.overlay.ircInvite", head: "Invite agents to #dev" });
		const list = listOf(root, "agents");
		expect(list.p).toMatchObject({
			selected: stableKey("pax"),
			virtual: true,
			actions: { click: "select", dblclick: "activate" },
		});
		expect(rows(list)).toEqual([
			"# Parked",
			`${off} Pax | muse/ember-parked`,
			"# Idle",
			`${off} Ida | anthropic/claude-idle`,
			"# Running",
			`${off} Rue | openai/gpt-run`,
		]);
		expect(texts(root)).toContain("0 selected");
		expect(hints(root)).toEqual([
			"up down | move",
			"space | select",
			"c | clear",
			"s | select matching",
			"/ | search",
			"enter | confirm",
		]);
	});

	it("names the Vim motions in the hints only while Vim navigation is on", () => {
		const { tree, press, send, root: mountedRoot } = openPicker();
		const plainKeys = tree();
		setMenuSearchVimMode(true);

		const list = tree();
		expect(hints(plainKeys)[0]).toBe("up down | move");
		expect(hints(list)[0]).toBe("up down j k | move");

		press("s");
		expect(hints(tree())).toEqual([
			"up down j k | move",
			"left right h l | change state",
			"enter | apply",
			"escape ctrl+c | go back",
		]);

		press("\x1b");
		press("/");
		expect(texts(tree())).toContain("I · Enter confirm · Esc normal · Ctrl-c clear");
	});

	it("shows Space's mark, and a double-click toggles the same agent through the same path", () => {
		const keyed = openPicker();
		keyed.press(SPACE);
		const marked = keyed.tree();
		expect(rows(listOf(marked, "agents"))[1]).toBe(`${on} Pax | muse/ember-parked`);
		expect(texts(marked)).toContain("1 selected");

		const pointed = openPicker();
		pointed.send({ type: "activate", key: "agents", item: stableKey("pax") });
		expect(pointed.tree()).toEqual(marked);
		expect(pointed.renders()).toBe(1);

		pointed.send({ type: "activate", key: "agents", item: stableKey("pax") });
		expect(rows(listOf(pointed.tree(), "agents"))[1]).toBe(`${off} Pax | muse/ember-parked`);
		expect(texts(pointed.tree())).toContain("0 selected");
	});

	it("a click moves the cursor Space acts on, and a double-click marks the row it lands on", () => {
		const { picker, tree, press, send, renders } = openPicker();
		send({ type: "select", key: "agents", item: stableKey("rue") });
		expect(listOf(tree(), "agents").p?.selected).toBe(stableKey("rue"));
		expect(rows(listOf(tree(), "agents"))).not.toContainEqual(expect.stringContaining(on));

		press(SPACE);
		expect(rows(listOf(tree(), "agents"))[5]).toBe(`${on} Rue | openai/gpt-run`);

		send({ type: "activate", key: "agents", item: stableKey("ida") });
		const after = listOf(tree(), "agents");
		expect(after.p?.selected).toBe(stableKey("ida"));
		expect(rows(after)[3]).toBe(`${on} Ida | anthropic/claude-idle`);

		const settled = renders();
		send({ type: "activate", key: "agents", item: stableKey("gone") });
		send({ type: "select", key: "confirm", item: "add" });
		expect(renders()).toBe(settled);
		expect(texts(tree())).toContain("2 selected");
	});

	it("describes the focused search as an input holding the typed pattern, and as text when it is not editable", () => {
		const { tree, press, send, root: mountedRoot } = openPicker();
		for (const key of ["/", "g", "p", "t"]) press(key);

		const editing = tree();
		const input = find(editing, node => node.k === "input");
		expect(input?.p).toMatchObject({ text: "gpt", cursor: 3 });
		expect(rows(listOf(editing, "agents"))).toEqual(["# Running", `${off} Rue | openai/gpt-run`]);
		expect(texts(editing)).toContain("Enter confirm · Esc cancel · Ctrl-c clear");

		const unfocused = tree(false);
		expect(find(unfocused, node => node.k === "input")).toBeUndefined();
		expect(texts(unfocused).some(line => line.endsWith("gpt"))).toBe(true);
		expect(texts(unfocused)).not.toContain("Enter confirm · Esc cancel · Ctrl-c clear");

		press(ENTER);
		const confirmed = tree();
		expect(find(confirmed, node => node.k === "input")).toBeUndefined();
		expect(texts(confirmed).some(line => line.endsWith("gpt"))).toBe(true);
	});

	it("reports an invalid search regex and keeps the last valid results", () => {
		const { tree, press, send, root: mountedRoot } = openPicker();
		for (const key of ["/", "/", "["]) press(key);

		const root = tree();
		expect(find(root, node => node.k === "input")?.p).toMatchObject({ text: "/[" });
		expect(texts(root).some(line => line.includes("Invalid regex"))).toBe(true);
		expect(rows(listOf(root, "agents"))).toHaveLength(6);
	});

	it("describes the Select-matching form's three conditions and follows a click", () => {
		const { tree, press, send, root: mountedRoot } = openPicker();
		press("s");

		const root = tree();
		expect(root.p).toMatchObject({ role: "omp.overlay.ircInvite", head: "Invite agents to #dev" });
		expect(texts(root)).toContain("Select matching agents");
		const conditions = listOf(root, "conditions");
		expect(conditions.p?.selected).toBe("state");
		expect(rows(conditions)).toEqual(["State | Any state", "Name contains", "Model slug contains"]);

		send({ type: "select", key: "conditions", item: "slug" });
		expect(listOf(tree(), "conditions").p?.selected).toBe("slug");

		press(SPACE);
		for (const key of ["g", "p", "t"]) press(key);
		const editing = tree();
		expect(find(editing, node => node.k === "input")?.p).toMatchObject({ text: "gpt", cursor: 3 });
		press(ENTER);
		expect(rows(listOf(tree(), "conditions"))[2]).toBe("Model slug contains | gpt");

		press(ENTER);
		expect(rows(listOf(tree(), "agents"))[5]).toBe(`${on} Rue | openai/gpt-run`);
	});

	it("describes the confirmation's six rows with Go back selected, and a double-click on Add confirms once", () => {
		const { picker, tree, press, send, confirmed } = openPicker();
		press(SPACE);
		press(DOWN);
		press(SPACE);
		press(ENTER);

		const root = tree();
		expect(root.p).toMatchObject({ role: "omp.overlay.ircInvite", head: "Invite agents to #dev" });
		expect(texts(root)).toContain("Confirm invitations");
		const list = listOf(root, "confirm");
		expect(list.p).toMatchObject({ selected: "back", actions: { click: "select", dblclick: "activate" } });
		expect(rows(list)).toEqual([
			`${on} Inform (Next Turn)`,
			`${off} Inform (Wake Now)`,
			`${off} Inform (Verbosely)`,
			`${off} Don't Inform`,
			"Go back",
			"Add 2 agents",
		]);

		send({ type: "select", key: "confirm", item: "wake-now" });
		expect(listOf(tree(), "confirm").p?.selected).toBe("wake-now");
		expect(rows(listOf(tree(), "confirm"))[0]).toBe(`${on} Inform (Next Turn)`);

		send({ type: "activate", key: "confirm", item: "wake-now" });
		expect(rows(listOf(tree(), "confirm")).slice(0, 2)).toEqual([
			`${off} Inform (Next Turn)`,
			`${on} Inform (Wake Now)`,
		]);
		expect(confirmed).toEqual([]);

		send({ type: "activate", key: "confirm", item: "add" });
		send({ type: "activate", key: "confirm", item: "add" });
		expect(confirmed).toEqual([{ roomId: "dev", agentIds: ["pax", "ida"], noticeMode: "wake-now" }]);
		expect(picker.isOpen).toBe(false);
	});

	it("completes a filtered invitation through Tern pointer actions", () => {
		const { picker, tree, press, send, confirmed } = openPicker();
		const click = (act: string) => send({ type: "action", key: `actions/${act}`, act, mods: [] });
		click("match");
		send({ type: "activate", key: "conditions", item: "state" });
		send({ type: "activate", key: "conditions", item: "name" });
		send({ type: "edit", key: "field", from: 0, to: 0, text: "Rue", cursor: 3, len: 0 });
		send({ type: "activate", key: "conditions", item: "slug" });
		expect(rows(listOf(tree(), "conditions"))).toContain("Name contains | Rue");
		click("apply-matching");
		click("review");
		send({ type: "activate", key: "confirm", item: "add" });
		expect(confirmed).toEqual([{ roomId: "dev", agentIds: ["rue"], noticeMode: "next-turn" }]);
	});

	it("a double-click on Go back returns to the list with the marks kept and nothing sent", () => {
		const { picker, tree, press, send, confirmed } = openPicker();
		press(SPACE);
		press(ENTER);
		send({ type: "activate", key: "confirm", item: "back" });

		expect(confirmed).toEqual([]);
		expect(rows(listOf(tree(), "agents"))[1]).toBe(`${on} Pax | muse/ember-parked`);
	});

	it("a held Enter on Add still adds nobody after the pointer moved the cursor there", () => {
		const { picker, tree, press, send, confirmed } = openPicker();
		press(SPACE);
		press(ENTER);
		send({ type: "select", key: "confirm", item: "add" });

		press("\x1b[13;1:2u");
		expect(confirmed).toEqual([]);
		expect(picker.isOpen).toBe(true);
		press("\x1b[13u");

		expect(confirmed).toEqual([{ roomId: "dev", agentIds: ["pax"], noticeMode: "next-turn" }]);
	});

	it("returns the same node until something visible changes", () => {
		const { picker, tree, press, send, root: mountedRoot } = openPicker();
		const nodes = () => mountedRoot().children();
		const first = nodes();
		expect(nodes()).toBe(first);
		picker.refresh();
		expect(nodes()).toBe(first);
		send({ type: "select", key: "agents", item: stableKey("pax") });
		expect(nodes()).toBe(first);
		press(DOWN);
		const moved = nodes();
		expect(moved).not.toBe(first);
		expect(nodes()).toBe(moved);
		press(SPACE);
		const marked = nodes();
		expect(marked).not.toBe(moved);
		tree(false);
		expect(nodes()).toBe(marked);
		press(ENTER);
		const confirm = nodes();
		expect(confirm).not.toBe(marked);
		expect(nodes()).toBe(confirm);
	});
	it("requires a fresh review when one of two marked agents joins before Add", () => {
		const members = new Set(["mem"]);
		const { press, send, tree, confirmed } = openPicker(members);
		press(SPACE);
		press(DOWN);
		press(SPACE);
		press(ENTER);
		members.add("ida");
		send({ type: "activate", key: "confirm", item: "add" });
		expect(confirmed).toEqual([]);
		expect(texts(tree())).toContain("1 selected");
		expect(rows(listOf(tree(), "agents"))[1]).toBe(on + " Pax | muse/ember-parked");
	});
	it("undoes a native search edit with Vim off in a nested invite", async () => {
		await using ui = await nativeShell();
		const picker = new IrcInvitePickerComponent({
			getRoomRoster: () => ({ agents: ROSTER, memberIds: new Set(["mem"]) }),
			onConfirm: () => {},
			onClose: () => {},
		});
		picker.open("dev");
		ui.shell.overlays.show(() => picker.view());
		ui.type("/");
		const input = ui.node("input", "search");
		ui.send({ ev: "edit", sf: ui.sf, id: input.id, from: 0, to: 0, len: 0, text: "gpt", cursor: 3 });
		expect(ui.node("input", "search").p.text).toBe("gpt");
		ui.send({ ev: "undo", sf: ui.sf, id: ui.node("input", "search").id });
		expect(ui.node("input", "search").p.text).toBe("");
	});
	it("scrolls the native invite roster without moving selection", async () => {
		setMenuSearchVimMode(true);
		await using ui = await nativeShell(undefined, { features: ["aside", "settle", "scroll"] });
		const agents = Array.from({ length: 40 }, (_, i) => ({ ...ROSTER[0]!, id: "r" + i, name: "Rue " + i }));
		const picker = new IrcInvitePickerComponent({
			getRoomRoster: () => ({ agents, memberIds: new Set() }),
			onConfirm: () => {},
			onClose: () => {},
		});
		picker.open("dev");
		ui.shell.overlays.show(() => picker.view());
		const list = ui.node("list", "agents");
		const initial = list.p.selected;
		ui.type("\x05");
		expect(ui.scrolls()).toContainEqual([list.id, "line-down"]);
		expect(ui.node("list", "agents").p.selected).toBe(initial);
	});
});
