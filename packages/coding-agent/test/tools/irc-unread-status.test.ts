import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createStartupStatusLine } from "@oh-my-pi/pi-tui/status-line/startup";
import type { StatusLineSegmentId, StatusLineSettings } from "@oh-my-pi/pi-tui/status-line/types";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { IrcBus } from "../../src/irc/bus";
import { bindIrcUnreadStatus, IRC_TRAFFIC_ID, IrcClientModel, ircDmId } from "../../src/irc/client-model";
import { ircHistoryMaxEntries, setIrcHistoryMaxEntries } from "../../src/irc/policy";
import { IrcClientComponent } from "../../src/modes/components/irc-client";
import { withUsageTemplates } from "../../src/neopi/status-line-draft";
import { AgentRegistry } from "../../src/registry/agent-registry";

const historyCap = ircHistoryMaxEntries();

beforeAll(async () => {
	await initTheme();
});

afterEach(() => {
	setIrcHistoryMaxEntries(historyCap);
});

function fixture() {
	const registry = new AgentRegistry();
	// Local participants with no model session: sends still go through the real bus and its ledger.
	for (const id of ["Shayna", "A", "B", "C", "D"]) {
		registry.register({ id, displayName: id, kind: "operator", session: null, status: "idle" });
	}
	const bus = new IrcBus(registry);
	const source = { entries: () => bus.history(), subscribe: (listener: () => void) => bus.onHistory(listener) };
	const send = async (from: string, to: string, body: string): Promise<void> => {
		await bus.send({ from, to, body, localOnly: true });
	};
	return { source, send };
}

function statusLine(rightSegments: StatusLineSegmentId[]) {
	return createStartupStatusLine({
		settings: { preset: "custom", leftSegments: [], rightSegments, separator: "none" },
		gitEnabled: false,
		autoThinking: false,
		fastMode: false,
		usingSubscription: false,
		autoCompactEnabled: false,
		compactionBoundaries: null,
	});
}

function mount(source: ConstructorParameters<typeof IrcClientModel>[0]) {
	const model = new IrcClientModel(source, { operatorId: "Shayna" });
	const client = new IrcClientComponent({
		model,
		host: {
			operatorId: "Shayna",
			operatorName: "Shayna",
			canCreate: true,
			rooms: () => [],
			agents: () => [],
			act: () => undefined,
		},
		onClose() {},
		requestRender() {},
		maxRows: () => 30,
	});
	return {
		model,
		client,
		dispose() {
			client.dispose();
			model.dispose();
		},
	};
}

describe("IRC unviewed count", () => {
	it("keeps the number through a default Alt+I that lands on Traffic, until each conversation is viewed", async () => {
		const { source, send } = fixture();
		const { model, client, dispose } = mount(source);
		try {
			model.trackUnviewed(true);
			await send("A", "B", "between agents");
			await send("A", "B", "between agents again");
			await send("C", "D", "other agents");
			await send("Shayna", "B", "her own message");
			expect(model.unviewed()).toBe(3);
			expect(model.arrivedSinceOpen).toBe(true);

			// Nothing notified her, so the real default open lands on Traffic; rendering it marks every entry read.
			client.open("resume");
			client.render(120);
			expect(model.selected).toBe(IRC_TRAFFIC_ID);
			expect(model.unread()).toBe(0);
			expect(model.unviewed()).toBe(3);
			expect(model.arrivedSinceOpen).toBe(false);

			model.select(ircDmId("A", "B"));
			expect(model.unviewed()).toBe(1);
			model.select(ircDmId("C", "D"));
			expect(model.unviewed()).toBe(0);

			// While the client is open, arrivals count but do not colour.
			await send("C", "D", "seen arriving");
			expect(model.unviewed()).toBe(1);
			expect(model.arrivedSinceOpen).toBe(false);
			client.close();
			await send("C", "D", "after closing");
			expect(model.unviewed()).toBe(2);
			expect(model.arrivedSinceOpen).toBe(true);
		} finally {
			dispose();
		}
	});

	it("deducts only the conversation a default Alt+I lands on when a message notified the operator", async () => {
		const { source, send } = fixture();
		const { model, client, dispose } = mount(source);
		try {
			model.trackUnviewed(true);
			await send("A", "B", "between agents");
			await send("A", "B", "between agents again");
			await send("B", "Shayna", "to the operator");
			expect(model.unviewed()).toBe(3);
			expect(model.arrivedSinceOpen).toBe(true);

			client.open("resume");
			client.render(120);
			expect(model.selected).toBe(ircDmId("B", "Shayna"));
			expect(model.unviewed()).toBe(2);
			expect(model.arrivedSinceOpen).toBe(false);
		} finally {
			dispose();
		}
	});

	it("counts only while tracking, seeding from the backlog without colour", async () => {
		const { source, send } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			await send("A", "B", "before any segment");
			expect(model.unviewed()).toBe(0);
			expect(model.arrivedSinceOpen).toBe(false);

			model.trackUnviewed(true);
			expect(model.unviewed()).toBe(1);
			expect(model.arrivedSinceOpen).toBe(false);
			await send("A", "B", "while shown");
			expect(model.unviewed()).toBe(2);
			expect(model.arrivedSinceOpen).toBe(true);

			model.trackUnviewed(false);
			expect(model.unviewed()).toBe(0);
			expect(model.arrivedSinceOpen).toBe(false);
			await send("A", "B", "segment removed");
			expect(model.unviewed()).toBe(0);
		} finally {
			model.dispose();
		}
	});

	it("keeps climbing past the ledger's entry cap, and stops when tracking stops", async () => {
		setIrcHistoryMaxEntries(2);
		const { source, send } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			for (let i = 0; i < 3; i++) await send("A", "B", `untracked ${i}`);
			expect(model.entries(IRC_TRAFFIC_ID)).toHaveLength(2);
			model.trackUnviewed(true);
			expect(model.unviewed()).toBe(2);
			for (let i = 0; i < 5; i++) await send("A", "B", `tracked ${i}`);
			expect(model.entries(IRC_TRAFFIC_ID)).toHaveLength(2);
			expect(model.unviewed()).toBe(7);

			model.trackUnviewed(false);
			for (let i = 0; i < 3; i++) await send("A", "B", `untracked again ${i}`);
			expect(model.unviewed()).toBe(0);
			// Re-enabling starts over from what the ledger still holds.
			model.trackUnviewed(true);
			expect(model.unviewed()).toBe(2);
		} finally {
			model.dispose();
		}
	});

	it("keeps a counted conversation selectable after the ledger dropped its entries", async () => {
		setIrcHistoryMaxEntries(1);
		const { source, send } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			model.trackUnviewed(true);
			await send("A", "B", "evicted soon");
			await send("C", "D", "the only retained entry");
			expect(model.unviewed()).toBe(2);
			const ids = model.conversations().map(conversation => conversation.id);
			expect(ids).toContain(ircDmId("A", "B"));
			expect(ids).toContain(ircDmId("C", "D"));
			for (const id of ids) model.select(id);
			expect(model.unviewed()).toBe(0);
			expect(model.conversations().map(conversation => conversation.id)).toEqual([ircDmId("C", "D")]);
		} finally {
			model.dispose();
		}
	});

	it("still counts messages read only in Traffic after a restart; an older snapshot counts none of them", async () => {
		const { source, send } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		try {
			await send("A", "B", "skimmed");
			await send("B", "Shayna", "skimmed too");
			model.open("traffic");
			model.close();
			await send("A", "B", "unread");
			const snapshot = model.snapshot();
			expect(snapshot.skimmed).toHaveLength(2);

			const restored = new IrcClientModel(source, { operatorId: "Shayna", snapshot });
			const older = new IrcClientModel(source, {
				operatorId: "Shayna",
				snapshot: { lastConversation: snapshot.lastConversation, pinned: [], read: snapshot.read },
			});
			try {
				restored.trackUnviewed(true);
				expect(restored.unviewed()).toBe(3);
				expect(restored.arrivedSinceOpen).toBe(false);
				restored.select(ircDmId("A", "B"));
				expect(restored.unviewed()).toBe(1);
				expect(restored.snapshot().skimmed).toHaveLength(1);
				older.trackUnviewed(true);
				expect(older.unviewed()).toBe(1);
			} finally {
				restored.dispose();
				older.dispose();
			}
		} finally {
			model.dispose();
		}
	});
});

describe("IRC unread status-line binding", () => {
	it("shows arrivals in the unread colour and returns to the read colour, same number, when IRC opens", async () => {
		const { source, send } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		const line = statusLine(["irc_unread_hex"]);
		let renders = 0;
		const release = bindIrcUnreadStatus(model, line, () => renders++);
		try {
			expect(Bun.stripANSI(line.getTopBorder(120).content)).not.toContain("0x");
			for (let i = 0; i < 300; i++) await send("A", "B", `chatter ${i}`);
			expect(renders).toBe(300);
			expect(line.getTopBorder(120).content).toContain(`${theme.getFgAnsi("accent")}0x12C`);

			model.open();
			expect(renders).toBe(301);
			const opened = line.getTopBorder(120).content;
			expect(opened).toContain(`${theme.getFgAnsi("muted")}0x12C`);
			expect(opened).not.toContain(`${theme.getFgAnsi("accent")}0x12C`);

			model.select(ircDmId("A", "B"));
			expect(Bun.stripANSI(line.getTopBorder(120).content)).not.toContain("0x");
		} finally {
			release();
			line.dispose();
			model.dispose();
		}
	});

	it("leaves the model uncounted and the bar unrepainted while no segment shows the number", async () => {
		const { source, send } = fixture();
		const model = new IrcClientModel(source, { operatorId: "Shayna" });
		const line = statusLine(["time"]);
		let renders = 0;
		const release = bindIrcUnreadStatus(model, line, () => renders++);
		try {
			await send("A", "B", "not shown anywhere");
			expect(model.unviewed()).toBe(0);
			expect(renders).toBe(0);

			const custom: StatusLineSettings = { preset: "custom", leftSegments: [], separator: "none" };
			line.updateSettings({ ...custom, rightSegments: ["irc_unread"] });
			expect(model.unviewed()).toBe(1);
			await send("A", "B", "now shown");
			expect(renders).toBe(1);
			expect(Bun.stripANSI(line.getTopBorder(120).content)).toContain("2");

			line.updateSettings({ ...custom, rightSegments: ["time"] });
			expect(model.unviewed()).toBe(0);
			line.updateSettings({ ...custom, rightSegments: ["irc_unread"] });
			release();
			expect(model.unviewed()).toBe(0);
		} finally {
			release();
			line.dispose();
			model.dispose();
		}
	});
});

describe("status-line template routing", () => {
	it("stores each widget's template under its own segment options and drops removed ones", () => {
		const options = withUsageTemplates(
			{
				path: { abbreviate: true },
				usageBars: { templates: { "usage:acme:5h": "old" } },
				ircUnread: { templates: { irc_unread: "old {n}" } },
			},
			{ irc_unread_hex: "{hex}", "usage:anthropic:5h": "{percent} used", live_meter: "{mic}" },
		);
		expect(options).toEqual({
			path: { abbreviate: true },
			usageBars: { templates: { "usage:anthropic:5h": "{percent} used" } },
			liveMeter: { template: "{mic}" },
			ircUnread: { templates: { irc_unread_hex: "{hex}" } },
		});
		expect(withUsageTemplates(options, {})).toEqual({ path: { abbreviate: true } });
	});
});
