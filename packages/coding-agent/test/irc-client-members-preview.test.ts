import { expect, it } from "bun:test";
import { IrcClientModel, ircRoomId } from "../src/irc/client-model";
import { IrcClientComponent, type IrcClientRoom } from "../src/modes/components/irc-client";
import { stableKey } from "../src/ui/overlays/pickers/format";
import { nativeShell } from "./helpers/native-shell";
it("ignores a click then activate on a member of a sidebar-previewed room", async () => {
	await using ui = await nativeShell();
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
		native: () => true,
		columns: () => 160,
		focused: () => true,
		onClose: () => {},
		maxRows: () => 40,
	});
	try {
		client.open();
		ui.shell.overlays.show(() => client.view());
		ui.send({ ev: "select", sf: ui.sf, id: ui.node("list", "sidebar").id, item: "s" + stableKey("room:beta") });
		const members = ui.node("list", "members");
		expect(members.p.actions).toBeUndefined();
		const item = "p" + stableKey(shared.id);
		for (const ev of ["select", "activate"] as const) ui.send({ ev, sf: ui.sf, id: members.id, item });
		expect(ui.node("list", "members").p.actions).toBeUndefined();
		expect(JSON.stringify(ui.tree("layer"))).not.toContain("omp.irc.popup");
		expect(model.selected).toBe(ircRoomId("alpha"));
	} finally {
		client.dispose();
		model.dispose();
	}
});
