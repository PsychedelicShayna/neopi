import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ImageContent, UserMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { ircDmId, ircRoomId } from "@oh-my-pi/pi-coding-agent/irc/client-model";
import { OperatorIrcClient } from "@oh-my-pi/pi-coding-agent/irc/operator";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { recapBlock } from "../../../src/modes/controllers/event-blocks";
import { initTheme } from "../../../src/ui/theme/service";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createRoot, effect, isSettled } from "@oh-my-pi/pi-tui";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";

beforeAll(() => {
	initTheme();
});

function createUserMessage(text: string): UserMessage {
	return {
		role: "user",
		content: [{ type: "text", text }],
		attribution: "user",
		timestamp: Date.now(),
	};
}

function createContext(options: {
	editorText: string;
	optimisticSignature?: string;
	locallySubmittedSignatures?: string[];
	pendingImages?: ImageContent[];
}) {
	const ctx = createInteractiveModeContext({
		optimisticUserMessageSignature: options.optimisticSignature,
		locallySubmittedUserSignatures: new Set<string>(options.locallySubmittedSignatures ?? []),
	});
	const clearOptimisticUserMessage = vi.fn(() => {
		ctx.optimisticUserMessageSignature = undefined;
	});
	const replaceOptimisticUserMessage = vi.fn(() => {
		ctx.optimisticUserMessageSignature = undefined;
	});
	ctx.clearOptimisticUserMessage = clearOptimisticUserMessage;
	ctx.replaceOptimisticUserMessage = replaceOptimisticUserMessage;
	const composer = ctx.composer;
	composer.setText(options.editorText);
	for (const image of options.pendingImages ?? []) {
		composer.pendingImages.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}
	const setText = vi.spyOn(composer, "setText");
	const editor = {
		getText: () => composer.text(),
		get pendingImages() {
			return composer.pendingImages.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType }));
		},
	};
	return {
		ctx,
		editor,
		setText,
		addMessageToChat: ctx.addMessageToChat,
		updatePendingMessagesDisplay: ctx.updatePendingMessagesDisplay,
		clearOptimisticUserMessage,
		replaceOptimisticUserMessage,
	};
}

describe("EventController message_start (user role)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("preserves an in-progress editor draft when delivering a queued submission", async () => {
		// Reproduces the bug: user sends a message during streaming (queued) and then
		// types a follow-up draft. When the queue drains and message_start fires,
		// the editor MUST keep the draft.
		const message = createUserMessage("queued during streaming");
		const signature = "queued during streaming\u00000";
		const { ctx, editor, setText, addMessageToChat, updatePendingMessagesDisplay } = createContext({
			editorText: "draft typed after queuing",
			locallySubmittedSignatures: [signature],
		});
		const controller = new EventController(ctx);

		await controller.handleEvent({ type: "message_start", message });

		expect(setText).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("draft typed after queuing");
		// Queued message was not optimistically rendered, so it must still land in chat.
		expect(addMessageToChat).toHaveBeenCalledWith(message);
		// Pending list always refreshes so the dequeued entry disappears.
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
		// Signature is consumed so a future external message with the same shape is
		// not matched to this local submission again. The composer is never cleared
		// on message_start, so consumption no longer affects the draft.
		expect(ctx.locallySubmittedUserSignatures.has(signature)).toBe(false);
	});

	it("preserves the in-progress draft for a user message from an extension", async () => {
		// Regression: a user message this session never submitted locally is a real,
		// non-synthetic prompt (an extension delivering `sendUserMessage`, e.g. HCOM).
		// "Not local" must not mean "reset the editor": the draft being typed — text
		// and pasted images — has to survive the delivery.
		const message = createUserMessage("inbound from an extension");
		const draftImage: ImageContent = { type: "image", data: "AAAA", mimeType: "image/png" };
		const { ctx, editor, setText, addMessageToChat, updatePendingMessagesDisplay } = createContext({
			editorText: "hello",
			pendingImages: [draftImage],
		});
		const controller = new EventController(ctx);

		await controller.handleEvent({ type: "message_start", message });

		expect(setText).not.toHaveBeenCalled();
		expect(editor.getText()).toBe("hello");
		expect(editor.pendingImages).toEqual([draftImage]);
		// The inbound message still reaches the transcript.
		expect(addMessageToChat).toHaveBeenCalledWith(message);
		// The pending list still refreshes.
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
	});

	it("preserves the editor for an optimistic submission and skips the duplicate chat add", async () => {
		// Optimistic path already added the user message to chat and cleared the
		// editor at submit time. message_start must not re-add or re-clear.
		const message = createUserMessage("optimistic send");
		const signature = "optimistic send\u00000";
		const { ctx, setText, addMessageToChat } = createContext({
			editorText: "",
			optimisticSignature: signature,
			locallySubmittedSignatures: [signature],
		});
		const controller = new EventController(ctx);

		await controller.handleEvent({ type: "message_start", message });

		expect(addMessageToChat).not.toHaveBeenCalled();
		expect(setText).not.toHaveBeenCalled();
		expect(ctx.optimisticUserMessageSignature).toBeUndefined();
	});

	it("appends a queued image submission synchronously so later events cannot reorder it", async () => {
		// Regression (da636e3f5): AgentSession.#emit dispatches listeners fire-and-forget,
		// so an await between the user message_start and addMessageToChat lets the next
		// synchronously-handled events (assistant message_start, tool execution start/end)
		// append their components first — dropping the user bubble *below* the very tool
		// output it was sent to steer. The append must happen before the handler settles.
		const message: UserMessage = {
			role: "user",
			content: [
				{ type: "text", text: "steer mid-stream" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			attribution: "user",
			timestamp: Date.now(),
		};
		const signature = "steer mid-stream\u00001";
		const { ctx, addMessageToChat } = createContext({
			editorText: "",
			locallySubmittedSignatures: [signature],
		});
		const controller = new EventController(ctx);

		// Fire WITHOUT awaiting: the bubble must already be appended synchronously.
		const pending = controller.handleEvent({ type: "message_start", message }).catch(() => {});
		expect(addMessageToChat).toHaveBeenCalledTimes(1);
		expect(addMessageToChat).toHaveBeenCalledWith(message);
		await pending;
	});
});

function createIrcMessage(timestamp: number): CustomMessage<{ from: string; message: string }> {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: "Ready",
		display: true,
		details: { from: "0-Main", message: `Ready ${timestamp}` },
		timestamp,
	};
}

const ircCleanups: (() => void)[] = [];
afterEach(() => { for (const dispose of ircCleanups.splice(0)) dispose(); });

function observeTranscript(ctx: ReturnType<typeof createInteractiveModeContext>, live: boolean) {
	const transcript = ctx.shell.transcript;
	const runningTool = live ? ctx.present(() => recapBlock("running tool"), { live: true }) : undefined;
	const published = vi.fn();
	const dispose = createRoot(stop => {
		effect(() => published(transcript.blocks()));
		return stop;
	});
	published.mockClear();
	ircCleanups.push(() => {
		dispose();
		ctx.shell.surface.dispose();
	});
	const rendered = () => transcript.blocks().map(block => blockText(block, 80));
	return { ctx, transcript, runningTool, published, rendered };
}

function createIrcContext(options: { liveBlockAbove?: boolean } = {}) {
	return observeTranscript(createInteractiveModeContext(), !!options.liveBlockAbove);
}

describe("EventController IRC messages", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("renders an IRC message immediately and keeps it: nothing expires it", async () => {
		vi.useFakeTimers();
		const message = createIrcMessage(1);
		const { ctx, transcript, published } = createIrcContext({ liveBlockAbove: true });
		const controller = new EventController(ctx);

		await controller.handleEvent({ type: "irc_message", message });

		expect(transcript.blocks()).toHaveLength(2);
		// One observable transcript publication for the card; expiry must not republish it.
		expect(published).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(60_000);
		expect(transcript.blocks()).toHaveLength(2);
		expect(published).toHaveBeenCalledTimes(1);
		expect(blockText(transcript.blocks()[0]!, 80)).toContain("Ready 1");
	});

	it("keeps every message of a burst, in arrival order, above the running block they arrived under", async () => {
		const { ctx, transcript, runningTool } = createIrcContext({ liveBlockAbove: true });
		const controller = new EventController(ctx);

		for (let i = 0; i < 6; i++) {
			await controller.handleEvent({ type: "irc_message", message: createIrcMessage(100 + i) });
		}
		expect(transcript.blocks()).toHaveLength(7);
		// The running block stays last: everything above it can scroll into history.
		expect(transcript.blocks()[6]).toBe(runningTool!);
		const rendered = transcript.blocks().slice(0, 6).map(block => blockText(block, 80));
		for (let i = 0; i < 6; i++) expect(rendered[i]).toContain(`Ready ${100 + i}`);
	});

	it("renders a duplicate IRC event once", async () => {
		const message = createIrcMessage(2);
		const { ctx, transcript } = createIrcContext({ liveBlockAbove: true });
		const controller = new EventController(ctx);

		await controller.handleEvent({ type: "irc_message", message });
		await controller.handleEvent({ type: "irc_message", message });

		expect(ctx.presentMessage).toHaveBeenCalledTimes(1);
		expect(transcript.blocks()).toHaveLength(2);
	});

	it("keeps both remote cards arriving in one millisecond and does not redraw a message when the model consumes it", async () => {
		const { ctx, transcript } = createIrcContext({ liveBlockAbove: true });
		ctx.initialChatRendered = true;
		const controller = new EventController(ctx);
		try {
			for (const sessionId of ["workspace-one", "workspace-two"]) {
				const message: CustomMessage = {
					...createIrcMessage(2),
					attribution: "agent",
					details: {
						id: `message-${sessionId}`,
						from: "Main",
						message: `Ready from ${sessionId}`,
						remote: { sessionId, primaryId: "Main", actingId: "Main", role: "primary", direction: "inbound" },
					},
				};
				await controller.handleEvent({ type: "irc_message", message });
				await controller.handleEvent({ type: "message_start", message });
			}
			expect(transcript.blocks()).toHaveLength(3);
			const rendered = transcript.blocks().map(block => blockText(block, 80));
			expect(rendered[0]).toContain("Main (primary) @ session workspace-one");
			expect(rendered[1]).toContain("Main (primary) @ session workspace-two");
		} finally {
			controller.dispose();
		}
	});

	it("shows one group send once, keeping the leg delivered to this session over a leg observed on its way to another member", async () => {
		const text = "Compare findings.";
		const body = `Scout sent this to group council, which you are part of.\n\n${text}`;
		const group = { broadcast: true, group: "council", groupText: text, fanoutId: "f1" };
		const observed: CustomMessage = {
			role: "custom",
			customType: "irc:relay",
			content: body,
			display: true,
			details: { from: "Scout", to: "Operator", body, ...group },
			timestamp: 10,
		};
		const delivered: CustomMessage = {
			role: "custom",
			customType: "irc:incoming",
			content: body,
			display: true,
			details: { from: "Scout", message: body, ...group },
			timestamp: 11,
		};
		for (const order of [
			[observed, delivered],
			[delivered, observed],
		]) {
			const { ctx, transcript } = createIrcContext();
			const controller = new EventController(ctx);
			for (const message of order) await controller.handleEvent({ type: "irc_message", message });

			expect(transcript.blocks()).toHaveLength(1);
			const rendered = blockText(transcript.blocks()[0]!, 80);
			expect(rendered).toContain("#council");
			expect(rendered).toContain(text);
			// The delivered leg has no recipient to name; the observed one named the operator.
			expect(rendered).not.toContain("Operator");
		}
	});
});

/** The operator's own copy of a message, as the bus shows it on her UI: a DM to her, or her leg of a group send. */
function createOperatorNotice(
	timestamp: number,
	extra: Record<string, unknown> = {},
): CustomMessage<Record<string, unknown>> {
	const body = `Decision ${timestamp}`;
	return {
		role: "custom",
		customType: "irc:relay",
		content: body,
		display: true,
		details: { from: "Scout", to: "Operator", body, ...extra },
		timestamp,
	};
}

const operatorCleanup: (() => void)[] = [];

function createOperatorContext(focusedAgentId?: string) {
	const ctx = createInteractiveModeContext({
		ircOperatorId: "Operator",
		focusedAgentId,
		viewSession: focusedAgentId ? {} : undefined,
	});
	const registry = AgentRegistry.global();
	const root = registry.register({
		id: "irc-notification-test-root",
		displayName: "Main",
		kind: "main",
		session: ctx.session,
	});
	const ircClient = new OperatorIrcClient(root, ctx.session, {
		operatorId: "Operator",
		operatorName: "Operator",
		requestRender() {},
		reconcileOverlay() {},
	});
	Object.defineProperty(ctx, "ircClient", { value: ircClient });
	operatorCleanup.push(() => {
		ircClient.dispose();
		registry.unregister(root.id, root);
	});
	return { ...observeTranscript(ctx, true), ircClient };
}

describe("EventController IRC notifications to the operator", () => {
	afterEach(() => {
		for (const clean of operatorCleanup.splice(0)) clean();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("shows a message addressed to her as a short card that retires after ten seconds, while a message delivered to the agent stays", async () => {
		vi.useFakeTimers();
		const { ctx, transcript, rendered, published } = createOperatorContext();
		const controller = new EventController(ctx);
		const lines = Array.from({ length: 6 }, (_, index) => `line ${index + 1}`).join("\n");
		const notice = createOperatorNotice(1, { body: lines });

		await controller.handleEvent({ type: "irc_message", message: createIrcMessage(2) });
		await controller.handleEvent({ type: "irc_message", message: notice });

		expect(transcript.blocks()).toHaveLength(3);
		const card = rendered().find(text => text.includes("line 1"));
		// A preview, not the message: she reads the whole of it in the IRC viewer.
		expect(card).toContain("Scout");
		expect(card).toContain("Operator");
		expect(card).not.toContain("line 6");
		expect(published).toHaveBeenCalledTimes(2);

		vi.advanceTimersByTime(9_999);
		// Redelivery just before expiry must not duplicate the card or restart its lifetime.
		await controller.handleEvent({ type: "irc_message", message: notice });
		expect(published).toHaveBeenCalledTimes(2);
		expect(transcript.blocks()).toHaveLength(3);

		vi.advanceTimersByTime(1);
		expect(transcript.blocks()).toHaveLength(2);
		expect(rendered().some(text => text.includes("line 1"))).toBe(false);
		expect(rendered().some(text => text.includes("Ready 2"))).toBe(true);
		expect(published).toHaveBeenCalledTimes(3);

		vi.advanceTimersByTime(60_000);
		expect(transcript.blocks()).toHaveLength(2);
	});

	it("applies room and DM policies to operator cards while viewing a child's transcript", async () => {
		const { ctx, rendered, ircClient } = createOperatorContext("Scout");
		const controller = new EventController(ctx);
		const room = ircRoomId("council");
		const text = "@Operator compare findings.";
		const body = `Scout sent this to group council, which you are part of.\n\n${text}`;
		try {
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(3, {
					body: "passive room chat",
					broadcast: true,
					group: "council",
					groupText: "passive room chat",
				}),
			});
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(4, { body: "a direct decision" }),
			});
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(8, {
					from: "irc-notification-test-root",
					body: "already shown in the main tool call",
				}),
			});
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(3, {
					body,
					broadcast: true,
					group: "council",
					groupText: text,
					fanoutId: "f3",
				}),
			});
			ircClient.model.setNotificationLevel(room, "none");
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(5, { group: "council", groupText: "@Operator quiet room" }),
			});
			ircClient.model.setNotificationLevel(room, "all");
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(6, { group: "council", groupText: "all room activity" }),
			});
			ircClient.model.setNotificationLevel(ircDmId("Scout", "Operator"), "none");
			await controller.handleEvent({
				type: "irc_message",
				message: createOperatorNotice(7, { body: "a quiet direct decision" }),
			});
		} finally {
			controller.dispose();
		}
		expect(rendered().join("\n")).not.toContain("passive room chat");
		expect(rendered().join("\n")).not.toContain("already shown in the main tool call");
		expect(rendered().join("\n")).toContain("a direct decision");
		expect(rendered().join("\n")).toContain("all room activity");
		expect(rendered().join("\n")).not.toContain("quiet room");
		expect(rendered().join("\n")).not.toContain("a quiet direct decision");

		const card = rendered().find(row => row.includes(text));
		expect(card).toContain("#council");
		expect(card).not.toContain("sent this to group");
	});

	it("evicts the oldest notification beyond four at once", async () => {
		vi.useFakeTimers();
		const { ctx, transcript, rendered } = createOperatorContext();
		const controller = new EventController(ctx);

		for (let i = 0; i < 5; i++) {
			await controller.handleEvent({ type: "irc_message", message: createOperatorNotice(100 + i) });
		}

		// The running block and four cards: the fifth notification evicted the first.
		expect(transcript.blocks()).toHaveLength(5);
		const text = rendered().join("\n");
		expect(text).not.toContain("Decision 100");
		for (let i = 1; i < 5; i++) expect(text).toContain(`Decision ${100 + i}`);

		// The evicted card's timer is gone with it: the other four retire together, once.
		vi.advanceTimersByTime(10_000);
		expect(transcript.blocks()).toHaveLength(1);
	});

	it("never shows a message between two other agents on the main screen", async () => {
		const { ctx, transcript, published } = createOperatorContext();
		const controller = new EventController(ctx);

		// As the bus reports traffic she is not part of: an observation, not a display record.
		await controller.handleEvent({
			type: "irc_message",
			message: { ...createOperatorNotice(200, { to: "Builder" }), display: false },
		});

		expect(transcript.blocks()).toHaveLength(1);
		expect(published).not.toHaveBeenCalled();
	});

	it("clears pending notification timers on dispose", async () => {
		vi.useFakeTimers();
		const { ctx, transcript, published } = createOperatorContext();
		const controller = new EventController(ctx);

		await controller.handleEvent({ type: "irc_message", message: createOperatorNotice(4) });
		controller.dispose();
		vi.advanceTimersByTime(10_000);

		expect(transcript.blocks()).toHaveLength(2);
		expect(published).toHaveBeenCalledTimes(1);
	});
});

describe("EventController message_start (assistant role)", () => {
	const opening: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	};

	it("seals tool cards no result can reach, so they cannot block transcript retirement, and leaves a running call alone", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		const pendingTools = new Map<string, PendingTool>();
		const ctx = createInteractiveModeContext({ pendingTools });
		const controller = new EventController(ctx);
		const card = (id: string) =>
			ctx.presentToolCall({ name: "bash", args: { command: "echo hi" }, tool: undefined, id, cwd: process.cwd() });
		// No call id routes to it: a preview left behind by a stream that never ended.
		const untracked = card("gone");
		// Streamed by an earlier message, never started.
		const stale = card("stale");
		pendingTools.set("stale", stale);
		await controller.handleEvent({ type: "tool_execution_start", toolCallId: "run", toolName: "bash", args: {} });
		const running = pendingTools.get("run")!;

		await controller.handleEvent({ type: "message_start", message: opening });

		expect(isSettled(untracked.block.node)).toBe(true);
		expect(isSettled(stale.block.node)).toBe(true);
		expect(pendingTools.has("stale")).toBe(false);
		expect(isSettled(running.block.node)).toBe(false);
		expect(pendingTools.get("run")).toBe(running);
		running.seal();
		resetSettingsForTest();
	});

	it("leaves a finished todo snapshot displaceable, so the next todo update replaces its card", async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		const todo = async (id: string, status: string) => {
			const call = { type: "toolCall" as const, id, name: "todo", arguments: { op: "update" } };
			await controller.handleEvent({ type: "message_start", message: { ...opening, content: [] } });
			await controller.handleEvent({ type: "message_end", message: { ...opening, content: [call] } });
			await controller.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "todo", args: {} });
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "todo",
				result: {
					content: [{ type: "text", text: "ok" }],
					details: { phases: [{ name: "Work", tasks: [{ content: "task", status }] }] },
				},
				isError: false,
			});
		};
		const todoCards = () =>
			ctx.shell.transcript
				.blocks()
				.map(block => ctx.transcriptEntry(block))
				.filter(entry => entry?.kind === "tool" && entry.tool.call?.name === "todo");

		await todo("todo-1", "pending");
		// The next assistant message opens: the finished snapshot is not an orphan to seal.
		await todo("todo-2", "in_progress");

		expect(todoCards()).toHaveLength(1);
		controller.dispose();
		resetSettingsForTest();
	});
});
