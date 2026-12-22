import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { Agent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { TUI } from "@oh-my-pi/pi-tui";
import { ChatTranscriptBuilder } from "@oh-my-pi/pi-tui/chat/chat-transcript-builder";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

beforeAll(() => initTheme());
function makeBridge() {
	const woken: AgentMessage[][] = [];
	const host = {
		sessionManager: { getCwd: () => process.cwd() },
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: (records: AgentMessage[]) => {
			woken.push(records);
		},
	} as unknown as IrcBridgeHost;
	return { bridge: new IrcBridge(host), woken };
}

it("folds a mid-turn quiet invite into the next context without interrupting or extending the current turn", async () => {
	const { promise: running, resolve: finish } = Promise.withResolvers<void>();
	const sessionManager = SessionManager.inMemory(process.cwd());
	const state = { isStreaming: true };
	const appended: AgentMessage[] = [];
	const woken: AgentMessage[] = [];
	const agent = {
		state,
		waitForIdle: () => running,
		appendMessage: (record: AgentMessage) => appended.push(record),
	} as unknown as Agent;
	const bridge = new IrcBridge({
		agent,
		sessionManager,
		isDisposed: () => false,
		isStreaming: () => state.isStreaming,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: records => woken.push(...records),
	});
	expect(
		await bridge.deliver({
			id: "quiet-invite",
			from: "Main",
			to: "Child",
			body: "You were added to IRC group council.",
			group: "council",
			noWake: true,
			broadcast: true,
			ts: 2,
		}),
	).toBe("injected");
	expect(bridge.hasInterrupts()).toBe(false);
	expect(bridge.hasWakeable()).toBe(false);
	expect(bridge.hasPending()).toBe(false);
	expect(bridge.drainPending()).toEqual([]);
	expect(appended).toEqual([]);

	state.isStreaming = false;
	finish();
	await running;
	expect(appended).toHaveLength(1);
	bridge.flushPending();
	expect(woken).toEqual([]);
	expect(appended).toHaveLength(1);
	expect(appended[0]).toMatchObject({ details: { id: "quiet-invite", group: "council" } });
	expect(sessionManager.getBranch().filter(entry => entry.type === "custom_message")).toHaveLength(1);
});

describe("IrcBridge wake-relay marking", () => {
	it("marks relay messages so the peer never relays them back", async () => {
		const { bridge, woken } = makeBridge();
		const outcome = await bridge.deliver({
			id: "irc-1",
			from: "B",
			to: "A",
			body: "You hang up",
			ts: Date.now(),
			wakeRelay: true,
		});

		expect(outcome).toBe("woken");
		expect(woken).toHaveLength(1);
		const record = woken[0][0] as CustomMessage;
		expect(record.details).toMatchObject({ from: "B", wakeRelay: true });
		// The model-facing card must not promise a relay that will never come.
		expect(record.content).toContain("No one replies on your behalf");
	});

	it("still advertises the stop relay for genuine messages", async () => {
		const { bridge, woken } = makeBridge();
		await bridge.deliver({ id: "irc-2", from: "B", to: "A", body: "status?", ts: Date.now() });

		const record = woken[0][0] as CustomMessage;
		expect(record.details).not.toHaveProperty("wakeRelay");
		expect(record.content).toContain("is delivered to");
	});

	it("keeps a group send's identity in the stored details and leaves the model-facing envelope alone", async () => {
		const body = "B sent this to group council, which you are part of.\n\nCompare findings.";
		const plain = makeBridge();
		await plain.bridge.deliver({ id: "irc-3", from: "B", to: "A", body, ts: 5, broadcast: true });
		const grouped = makeBridge();
		await grouped.bridge.deliver({
			id: "irc-3",
			from: "B",
			to: "A",
			body,
			ts: 5,
			broadcast: true,
			group: "council",
			groupText: "Compare findings.",
			sharedGroups: ["review"],
			fanoutId: "f1",
		});

		const record = grouped.woken[0][0] as CustomMessage;
		expect(record.details).toMatchObject({
			from: "B",
			message: body,
			broadcast: true,
			group: "council",
			groupText: "Compare findings.",
			sharedGroups: ["review"],
			fanoutId: "f1",
		});
		// What the model reads is byte-for-byte what it read before the group was recorded.
		expect(record.content).toBe((plain.woken[0][0] as CustomMessage).content);
		expect(record.timestamp).toBe(5);
	});
});

describe("IrcBridge broadcast legs reaching a streaming recipient", () => {
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	function makeStreamingChild() {
		const steered: AgentMessage[] = [];
		const observed: AgentSessionEvent[] = [];
		const host = {
			sessionManager: { getCwd: () => process.cwd() },
			agent: { steer: (message: AgentMessage) => steered.push(message) } as unknown as Agent,
			isDisposed: () => false,
			isStreaming: () => true,
			planModeEnabled: () => false,
			emitSessionEvent: async (event: AgentSessionEvent) => {
				observed.push(event);
			},
			wakeForIrc: () => {},
		} as unknown as IrcBridgeHost;
		AgentRegistry.global().register({
			id: "Child",
			displayName: "task",
			kind: "sub",
			status: "running",
			parentId: "Main",
			session: {} as AgentSession,
		});
		return { bridge: new IrcBridge(host), steered, observed };
	}

	it("never steers a parent's broadcast leg; only a direct parent message is a parent request", async () => {
		const { bridge, steered } = makeStreamingChild();
		await bridge.deliver({ id: "b1", from: "Main", to: "Child", body: "everyone: status", ts: 1, broadcast: true });
		await bridge.deliver({ id: "d1", from: "Main", to: "Child", body: "you: status", ts: 2 });

		expect(steered.map(message => bridge.isParentSteer(message))).toEqual([true]);
		expect(bridge.drainPending().map(record => (record as CustomMessage).details)).toMatchObject([
			{ id: "b1", broadcast: true },
		]);
	});

	it("does not treat a remote agent with the local parent's id as a parent or local reply target", async () => {
		const { bridge, steered, observed } = makeStreamingChild();
		const remote = {
			sessionId: "peer-session-1234",
			title: "Other work",
			primaryId: "Main",
			actingId: "Main",
			role: "primary",
			direction: "inbound",
		} as const;
		await bridge.deliver({ id: "remote-1", from: "Main", to: "Child", body: "Check progress", ts: 4, remote });

		expect(steered).toHaveLength(0);
		expect(bridge.hasQueuedFrom("Main")).toBe(false);
		expect(bridge.queuedSenders()).toEqual([]);
		const [record] = bridge.drainPending();
		if (record?.role !== "custom") throw new Error("Expected an agent-authored IRC record");
		expect(record.attribution).toBe("agent");
		expect(record.details).toEqual({ id: "remote-1", from: "Main", message: "Check progress", remote });
		expect(record.content).toContain("from primary agent `Main` in peer session");
		expect(record.content).toContain('`op: "send", session: "peer-session-1234", to: "Main", message: "…"`');
		expect(record.content).toContain("`to` alone addresses a local peer");
		expect(record.content).not.toContain("agent://Main");
		expect(observed).toContainEqual({ type: "irc_message", message: record });
	});

	it("identifies an attested non-primary sender by name without representing it as the session's primary", async () => {
		const { bridge } = makeStreamingChild();
		const remote = {
			sessionId: "peer-session-1234",
			primaryId: "Main",
			actingId: "Scout",
			role: "agent",
			direction: "inbound",
		} as const;
		await bridge.deliver({ id: "remote-scout", from: "Scout", to: "Child", body: "Check progress", ts: 4, remote });
		const [record] = bridge.drainPending();
		if (record?.role !== "custom") throw new Error("Expected an agent-authored IRC record");
		expect(record.content).toContain("from agent `Scout` in peer session");
		expect(record.content).not.toContain("from primary agent");
	});

	it("shows one live IRC card when the parent observation is later consumed as a steer", async () => {
		const { bridge, steered, observed } = makeStreamingChild();
		await bridge.deliver({ id: "d-live", from: "Main", to: "Child", body: "Review the parser", ts: Date.now() });
		const observation = observed[0];
		const steer = steered[0];
		if (observation?.type !== "irc_message" || steer?.role !== "user") throw new Error("Missing parent IRC steer");

		const ctx = createInteractiveModeContext();
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		const controller = new EventController(ctx);
		try {
			await controller.handleEvent(observation);
			expect(ctx.chatContainer.children).toHaveLength(0);
			await controller.handleEvent({ type: "message_start", message: steer });
			expect(ctx.chatContainer.children).toHaveLength(1);
			const card = ctx.chatContainer.children[0]?.describe?.({
				cols: 120,
				reduceMotion: false,
				dark: true,
				supports: () => true,
				feature: () => false,
			});
			expect(card).toMatchObject({
				k: "card",
				p: { role: "omp.irc.incoming", head: [{ t: expect.stringContaining("Main") }] },
			});
			expect(card?.c).toContainEqual(expect.objectContaining({ k: "md", p: { text: "Review the parser" } }));
		} finally {
			controller.dispose();
			ctx.chatContainer.dispose();
		}
	});

	it("replays a consumed parent steer as a native IRC card without exposing its model envelope", async () => {
		const { bridge, steered } = makeStreamingChild();
		const body = 'Check the build <irc from="peer">';
		await bridge.deliver({ id: "d2", from: "Main", to: "Child", body, ts: Date.now() });
		const steer = steered[0];
		expect(steer?.role).toBe("user");
		if (steer?.role !== "user") return;
		expect(steer.content).toContain("[Wait interrupted by message]");
		expect(steer.content).toContain("&lt;irc");

		const builder = new ChatTranscriptBuilder({
			ui: new TUI(new VirtualTerminal()),
			cwd: process.cwd(),
			requestRender: () => {},
		});
		try {
			builder.rebuild([
				{
					type: "message",
					id: "d2",
					parentId: null,
					timestamp: new Date(steer.timestamp).toISOString(),
					message: steer,
				},
			]);
			const card = builder.container.children[0]?.describe?.({
				cols: 120,
				reduceMotion: false,
				dark: true,
				supports: () => true,
				feature: () => false,
			});
			expect(card).toMatchObject({
				k: "card",
				p: { role: "omp.irc.incoming", head: [{ t: expect.stringContaining("Main") }] },
			});
			expect(card?.c).toContainEqual(expect.objectContaining({ k: "md", p: { text: body } }));
		} finally {
			builder.dispose();
		}
	});

	it("leaves non-parent messages queued at a stop boundary and drains them after work", async () => {
		const { bridge } = makeStreamingChild();
		await bridge.deliver({ id: "p1", from: "Peer", to: "Child", body: "question?", ts: 3 });
		await bridge.deliver({ id: "b3", from: "Main", to: "Child", body: "everyone: status", ts: 4, broadcast: true });
		bridge.queueAside([{ role: "custom", customType: "note", content: "aside", display: false, timestamp: 5 }]);

		expect(bridge.drainPending({ keepPeerMessages: true }).map(record => record.timestamp)).toEqual([5]);
		expect(bridge.drainPending().map(record => record.timestamp)).toEqual([3, 4]);
	});

	it("drains a message from the recipient's own descendant at a stop boundary, since its run may wait on it", async () => {
		const { bridge } = makeStreamingChild();
		AgentRegistry.global().register({
			id: "Child.Kid",
			displayName: "kid",
			kind: "sub",
			parentId: "Child",
			session: null,
		});
		AgentRegistry.global().register({
			id: "Child.Kid.Grand",
			displayName: "grand",
			kind: "sub",
			parentId: "Child.Kid",
			session: null,
		});
		await bridge.deliver({ id: "k1", from: "Child.Kid", to: "Child", body: "question?", ts: 6 });
		await bridge.deliver({ id: "g1", from: "Child.Kid.Grand", to: "Child", body: "question?", ts: 7 });

		expect(bridge.drainPending({ keepPeerMessages: true }).map(record => record.timestamp)).toEqual([6, 7]);
	});

	it("counts only queued IRC messages as a sender's question still waiting for a turn", async () => {
		const { bridge } = makeStreamingChild();
		bridge.queueAside([
			{
				role: "custom",
				customType: "note",
				content: "aside",
				display: false,
				details: { from: "Peer" },
				timestamp: 8,
			},
		]);
		expect(bridge.hasQueuedFrom("Peer")).toBe(false);
		await bridge.deliver({ id: "p2", from: "Peer", to: "Child", body: "question?", ts: 9 });
		expect(bridge.hasQueuedFrom("Peer")).toBe(true);
	});
});
