import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	type IrcInviteAgent,
	type IrcInviteConfirmation,
	IrcInvitePickerComponent,
} from "@oh-my-pi/pi-coding-agent/modes/components/irc-invite-picker";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { setKittyProtocolActive } from "@oh-my-pi/pi-tui/keys";
import { stableKey } from "@oh-my-pi/pi-tui/native/describe";
import type { DescribeContext, NativeChild, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import type { TspText } from "@oh-my-pi/pi-wire";

const DOWN = "\x1b[B";
const ENTER = "\r";
const SPACE = " ";

const cx: DescribeContext = {
	cols: 100,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

const ROSTER: readonly IrcInviteAgent[] = [
	{ id: "rue", name: "Rue", modelSlug: "openai/gpt-run", status: "running" },
	{ id: "ida", name: "Ida", modelSlug: "anthropic/claude-idle", status: "idle" },
	{ id: "pax", name: "Pax", modelSlug: "muse/ember-parked", status: "parked" },
	{ id: "mem", name: "Member", modelSlug: "anthropic/claude-member", status: "idle" },
];

interface Harness {
	picker: IrcInvitePickerComponent;
	confirmed: IrcInviteConfirmation[];
	renders: () => number;
}

/** A picker open on `#dev`; the roster hands out fresh objects on every read, as the live host does. */
function openPicker(): Harness {
	const confirmed: IrcInviteConfirmation[] = [];
	let renders = 0;
	const picker = new IrcInvitePickerComponent({
		getRoomRoster: () => ({ agents: ROSTER.map(agent => ({ ...agent })), memberIds: new Set(["mem"]) }),
		onConfirm: confirmation => confirmed.push(confirmation),
		onClose: () => {},
		requestRender: () => {
			renders++;
		},
	});
	picker.open("dev");
	return { picker, confirmed, renders: () => renders };
}

function isNode(child: NativeChild): child is NativeNode {
	return "k" in child && typeof child.k === "string";
}

function plain(content: TspText | undefined): string {
	if (content === undefined) return "";
	return typeof content === "string" ? content : content.map(part => part.t).join("");
}

function find(root: NativeNode, match: (node: NativeNode) => boolean): NativeNode | undefined {
	const stack: NativeNode[] = [root];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (match(current)) return current;
		for (const child of current.c ?? []) if (isNode(child)) stack.push(child);
	}
	return undefined;
}

function listOf(root: NativeNode, key: string): Extract<NativeNode, { k: "list" }> {
	const list = find(root, node => node.k === "list" && node.key === key);
	if (list?.k !== "list") throw new Error(`no list "${key}" described`);
	return list;
}

/** A list's children as text: group headings as `# Heading`, items as `label | value`. */
function rows(list: NativeNode): string[] {
	const out: string[] = [];
	for (const child of list.c ?? []) {
		if (!isNode(child)) continue;
		if (child.k === "item") {
			const value = plain(child.p?.value);
			out.push(value ? `${plain(child.p?.label)} | ${value}` : plain(child.p?.label));
		} else if (child.k === "text") out.push(`# ${plain(child.p?.spans ?? child.p?.text)}`);
	}
	return out;
}

/** Every piece of text the description shows outside its lists and inputs. */
function texts(root: NativeNode): string[] {
	const out: string[] = [];
	const stack: NativeNode[] = [root];
	while (stack.length > 0) {
		const current = stack.pop()!;
		if (current.k === "list" || current.k === "input") continue;
		if (current.k === "text") out.push(plain(current.p?.spans ?? current.p?.text));
		for (const child of current.c ?? []) if (isNode(child)) stack.push(child);
	}
	return out;
}

/** The footer hints as `keys | label`, alternatives separated by spaces. */
function hints(root: NativeNode): string[] {
	const strip = find(root, node => node.k === "row" && node.p?.role === "omp.overlay.hints");
	if (!strip) throw new Error("no hint strip described");
	return (strip.c ?? []).filter(isNode).map(group => {
		const keys: string[] = [];
		let label = "";
		for (const part of (group.c ?? []).filter(isNode)) {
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
		await initTheme();
		on = theme.checkbox.checked;
		off = theme.checkbox.unchecked;
	});

	beforeEach(() => {
		setMenuSearchVimMode(false);
	});

	afterAll(() => {
		setMenuSearchVimMode(vim);
	});

	it("lists the eligible agents grouped by state with their marks, slugs, cursor and count", () => {
		const { picker } = openPicker();
		const root = picker.describe(cx, true);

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
		const { picker } = openPicker();
		const plainKeys = picker.describe(cx, true);
		setMenuSearchVimMode(true);

		const list = picker.describe(cx, true);
		expect(list).not.toBe(plainKeys);
		expect(hints(list)[0]).toBe("up down j k | move");

		picker.handleInput("s");
		expect(hints(picker.describe(cx, true))).toEqual([
			"up down j k | move",
			"left right h l | change state",
			"enter | apply",
			"escape ctrl+c | go back",
		]);

		picker.handleInput("\x1b");
		picker.handleInput("/");
		expect(texts(picker.describe(cx, true))).toContain("I · Enter confirm · Esc normal · Ctrl-c clear");
	});

	it("shows Space's mark, and a double-click toggles the same agent through the same path", () => {
		const keyed = openPicker();
		keyed.picker.handleInput(SPACE);
		const marked = keyed.picker.describe(cx, true);
		expect(rows(listOf(marked, "agents"))[1]).toBe(`${on} Pax | muse/ember-parked`);
		expect(texts(marked)).toContain("1 selected");

		const pointed = openPicker();
		pointed.picker.handleNativeEvent({ type: "activate", key: "agents", item: stableKey("pax") });
		expect(pointed.picker.describe(cx, true)).toEqual(marked);
		expect(pointed.renders()).toBe(1);

		pointed.picker.handleNativeEvent({ type: "activate", key: "agents", item: stableKey("pax") });
		expect(rows(listOf(pointed.picker.describe(cx, true), "agents"))[1]).toBe(`${off} Pax | muse/ember-parked`);
		expect(texts(pointed.picker.describe(cx, true))).toContain("0 selected");
	});

	it("a click moves the cursor Space acts on, and a double-click marks the row it lands on", () => {
		const { picker, renders } = openPicker();
		picker.handleNativeEvent({ type: "select", key: "agents", item: stableKey("rue") });
		expect(listOf(picker.describe(cx, true), "agents").p?.selected).toBe(stableKey("rue"));
		expect(rows(listOf(picker.describe(cx, true), "agents"))).not.toContainEqual(expect.stringContaining(on));

		picker.handleInput(SPACE);
		expect(rows(listOf(picker.describe(cx, true), "agents"))[5]).toBe(`${on} Rue | openai/gpt-run`);

		picker.handleNativeEvent({ type: "activate", key: "agents", item: stableKey("ida") });
		const after = listOf(picker.describe(cx, true), "agents");
		expect(after.p?.selected).toBe(stableKey("ida"));
		expect(rows(after)[3]).toBe(`${on} Ida | anthropic/claude-idle`);

		const settled = renders();
		picker.handleNativeEvent({ type: "activate", key: "agents", item: stableKey("gone") });
		picker.handleNativeEvent({ type: "select", key: "confirm", item: "add" });
		expect(renders()).toBe(settled);
		expect(texts(picker.describe(cx, true))).toContain("2 selected");
	});

	it("describes the focused search as an input holding the typed pattern, and as text when it is not editable", () => {
		const { picker } = openPicker();
		for (const key of ["/", "g", "p", "t"]) picker.handleInput(key);

		const editing = picker.describe(cx, true);
		const input = find(editing, node => node.k === "input");
		expect(input?.p).toMatchObject({ text: "gpt", cursor: 3 });
		expect(rows(listOf(editing, "agents"))).toEqual(["# Running", `${off} Rue | openai/gpt-run`]);
		expect(texts(editing)).toContain("Enter confirm · Esc cancel · Ctrl-c clear");

		const unfocused = picker.describe(cx, false);
		expect(find(unfocused, node => node.k === "input")).toBeUndefined();
		expect(texts(unfocused).some(line => line.endsWith("gpt"))).toBe(true);
		expect(texts(unfocused)).not.toContain("Enter confirm · Esc cancel · Ctrl-c clear");

		picker.handleInput(ENTER);
		const confirmed = picker.describe(cx, true);
		expect(find(confirmed, node => node.k === "input")).toBeUndefined();
		expect(texts(confirmed).some(line => line.endsWith("gpt"))).toBe(true);
	});

	it("reports an invalid search regex and keeps the last valid results", () => {
		const { picker } = openPicker();
		for (const key of ["/", "/", "["]) picker.handleInput(key);

		const root = picker.describe(cx, true);
		expect(find(root, node => node.k === "input")?.p).toMatchObject({ text: "/[" });
		expect(texts(root).some(line => line.includes("Invalid regex"))).toBe(true);
		expect(rows(listOf(root, "agents"))).toHaveLength(6);
	});

	it("describes the Select-matching form's three conditions and follows a click", () => {
		const { picker } = openPicker();
		picker.handleInput("s");

		const root = picker.describe(cx, true);
		expect(root.p).toMatchObject({ role: "omp.overlay.ircInvite", head: "Invite agents to #dev" });
		expect(texts(root)).toContain("Select matching agents");
		const conditions = listOf(root, "conditions");
		expect(conditions.p?.selected).toBe("state");
		expect(rows(conditions)).toEqual(["State | Any state", "Name contains", "Model slug contains"]);

		picker.handleNativeEvent({ type: "select", key: "conditions", item: "slug" });
		expect(listOf(picker.describe(cx, true), "conditions").p?.selected).toBe("slug");

		picker.handleInput(SPACE);
		for (const key of ["g", "p", "t"]) picker.handleInput(key);
		const editing = picker.describe(cx, true);
		expect(find(editing, node => node.k === "input")?.p).toMatchObject({ text: "gpt", cursor: 3 });
		picker.handleInput(ENTER);
		expect(rows(listOf(picker.describe(cx, true), "conditions"))[2]).toBe("Model slug contains | gpt");

		picker.handleInput(ENTER);
		expect(rows(listOf(picker.describe(cx, true), "agents"))[5]).toBe(`${on} Rue | openai/gpt-run`);
	});

	it("describes the confirmation's six rows with Go back selected, and a double-click on Add confirms once", () => {
		const { picker, confirmed } = openPicker();
		picker.handleInput(SPACE);
		picker.handleInput(DOWN);
		picker.handleInput(SPACE);
		picker.handleInput(ENTER);

		const root = picker.describe(cx, true);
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

		picker.handleNativeEvent({ type: "select", key: "confirm", item: "wake-now" });
		expect(listOf(picker.describe(cx, true), "confirm").p?.selected).toBe("wake-now");
		expect(rows(listOf(picker.describe(cx, true), "confirm"))[0]).toBe(`${on} Inform (Next Turn)`);

		picker.handleNativeEvent({ type: "activate", key: "confirm", item: "wake-now" });
		expect(rows(listOf(picker.describe(cx, true), "confirm")).slice(0, 2)).toEqual([
			`${off} Inform (Next Turn)`,
			`${on} Inform (Wake Now)`,
		]);
		expect(confirmed).toEqual([]);

		picker.handleNativeEvent({ type: "activate", key: "confirm", item: "add" });
		picker.handleNativeEvent({ type: "activate", key: "confirm", item: "add" });
		expect(confirmed).toEqual([{ roomId: "dev", agentIds: ["pax", "ida"], noticeMode: "wake-now" }]);
		expect(picker.isOpen).toBe(false);
	});

	it("completes a filtered invitation through Tern pointer actions", () => {
		const { picker, confirmed } = openPicker();
		const click = (act: string) => picker.handleNativeEvent({ type: "action", key: `actions/${act}`, act, mods: [] });
		click("match");
		picker.handleNativeEvent({ type: "activate", key: "conditions", item: "state" });
		picker.handleNativeEvent({ type: "activate", key: "conditions", item: "name" });
		picker.handleNativeEvent({ type: "edit", key: "field", from: 0, to: 0, text: "Rue", cursor: 3, len: 0 });
		picker.handleNativeEvent({ type: "activate", key: "conditions", item: "slug" });
		expect(rows(listOf(picker.describe(cx), "conditions"))).toContain("Name contains | Rue");
		click("apply-matching");
		click("review");
		picker.handleNativeEvent({ type: "activate", key: "confirm", item: "add" });
		expect(confirmed).toEqual([{ roomId: "dev", agentIds: ["rue"], noticeMode: "next-turn" }]);
	});

	it("a double-click on Go back returns to the list with the marks kept and nothing sent", () => {
		const { picker, confirmed } = openPicker();
		picker.handleInput(SPACE);
		picker.handleInput(ENTER);
		picker.handleNativeEvent({ type: "activate", key: "confirm", item: "back" });

		expect(confirmed).toEqual([]);
		expect(rows(listOf(picker.describe(cx, true), "agents"))[1]).toBe(`${on} Pax | muse/ember-parked`);
	});

	it("a held Enter on Add still adds nobody after the pointer moved the cursor there", () => {
		const { picker, confirmed } = openPicker();
		picker.handleInput(SPACE);
		picker.handleInput(ENTER);
		picker.handleNativeEvent({ type: "select", key: "confirm", item: "add" });

		setKittyProtocolActive(true);
		try {
			picker.handleInput("\x1b[13;1:2u");
			expect(confirmed).toEqual([]);
			expect(picker.isOpen).toBe(true);
			picker.handleInput("\x1b[13u");
		} finally {
			setKittyProtocolActive(false);
		}
		expect(confirmed).toEqual([{ roomId: "dev", agentIds: ["pax"], noticeMode: "next-turn" }]);
	});

	it("returns the same node until something visible changes", () => {
		const { picker } = openPicker();
		const first = picker.describe(cx, true);
		expect(picker.describe(cx, true)).toBe(first);

		picker.refresh();
		expect(picker.describe(cx, true)).toBe(first);
		picker.handleNativeEvent({ type: "select", key: "agents", item: stableKey("pax") });
		expect(picker.describe(cx, true)).toBe(first);

		picker.handleInput(DOWN);
		const moved = picker.describe(cx, true);
		expect(moved).not.toBe(first);
		expect(picker.describe(cx, true)).toBe(moved);

		picker.handleInput(SPACE);
		const marked = picker.describe(cx, true);
		expect(marked).not.toBe(moved);
		expect(picker.describe(cx, false)).toBe(marked);

		picker.handleInput(ENTER);
		const confirm = picker.describe(cx, true);
		expect(confirm).not.toBe(marked);
		expect(picker.describe(cx, true)).toBe(confirm);
	});
});
