import { beforeAll, expect, it } from "bun:test";
import { IrcClientModel, ircRoomId } from "@oh-my-pi/pi-coding-agent/irc/client-model";
import { IrcClientComponent, type IrcClientRoom } from "@oh-my-pi/pi-coding-agent/modes/components/irc-client";
import { stableKey } from "@oh-my-pi/pi-tui/native/describe";
import type { DescribeContext, NativeChild, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

const cx: DescribeContext = {
	cols: 160,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};

beforeAll(async () => {
	await initTheme();
});

function isNode(child: NativeChild): child is NativeNode {
	return "k" in child && typeof child.k === "string";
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

it("ignores a click then activate on a member of a sidebar-previewed room", () => {
	const shared = { id: "shared", name: "Shared", modelSlug: "muse/test", status: "idle" } as const;
	const room = (name: string): IrcClientRoom => ({
		name,
		joined: true,
		members: [shared],
		capabilities: ["mute", "remove"],
	});
	const model = new IrcClientModel(
		{ entries: () => [], subscribe: () => () => {} },
		{ snapshot: { lastConversation: ircRoomId("alpha"), pinned: [], read: [] } },
	);
	const client = new IrcClientComponent({
		model,
		host: {
			operatorId: "op",
			operatorName: "Operator",
			rooms: () => [room("alpha"), room("beta")],
			agents: () => [shared],
			act: () => undefined,
		},
		requestRender: () => {},
		onClose: () => {},
		maxRows: () => 40,
	});
	try {
		client.open();
		client.describe(cx);
		// Preview #beta from the sidebar without activating it.
		client.handleNativeEvent({ type: "select", key: "sidebar", item: `s${stableKey("room:beta")}` });
		const previewed = client.describe(cx);
		if (!previewed) throw new Error("expected a described client");
		const members = find(previewed, node => node.k === "list" && node.key === "members");
		if (members?.k !== "list") throw new Error("expected a members list");
		expect(members.p?.actions).toBeUndefined();

		// A double-click arrives as select then activate; neither may act in preview.
		const item = `p${stableKey(shared.id)}`;
		client.handleNativeEvent({ type: "select", key: "members", item });
		client.handleNativeEvent({ type: "activate", key: "members", item });

		const after = client.describe(cx);
		if (!after) throw new Error("expected a described client");
		// No member menu opened for either room, and the preview members are still shown.
		expect(find(after, node => node.k === "card" && node.p?.role === "omp.irc.popup")).toBeUndefined();
		expect(model.selected).toBe(ircRoomId("alpha"));
	} finally {
		client.dispose();
	}
});
