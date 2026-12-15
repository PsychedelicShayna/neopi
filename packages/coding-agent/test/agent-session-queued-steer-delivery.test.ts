/**
 * Contract: a custom message steered into a streaming session (the collab-host
 * and skill-prompt path: `promptCustomMessage(..., { streamingBehavior: "steer" })`)
 * is always delivered — never silently stranded in the agent's steering queue.
 *
 * Two regression seams, both observed as "guest messages just disappear" in
 * collab sessions:
 *  1. A steer landing at the run's yield boundary (after the stop-boundary
 *     dequeue) must force another turn instead of stranding.
 *  2. A steer landing while the prompt unwinds (isStreaming stays true through
 *     post-prompt recovery, but the loop is already done) must be drained when
 *     the session settles.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { cfgMagicKeyword, cfgMagicKeywordsEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, type CustomMessage, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-tui/prompt/image-source";
import { removeSyncWithRetries, Snowflake, withTimeout } from "@oh-my-pi/pi-utils";
import { type LiveDelegationDelivery, LiveSessionController } from "../src/live/controller";
import type { LiveClientMessage, LiveServerEvent } from "../src/live/protocol";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "../src/session/messages";
import type { LiveDelegationDetails } from "../src/live/handoff-transcript";
import { UiHelpers } from "../src/modes/utils/ui-helpers";
import * as fileMentionsModule from "../src/utils/file-mentions";
import type { CompactionQueuedMessage, InteractiveModeContext } from "../src/modes/types";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const COLLAB_PROMPT_TYPE = "collab-prompt";
const IMAGE_SOURCE_PATH = "/tmp/private-project/screenshot.png";
/** A path-pasted image: its source path rides in a hidden `image-attachment` companion. */
const PATH_PASTED_IMAGE = tagImageAttachmentSource(
	{
		type: "image",
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
	},
	IMAGE_SOURCE_PATH,
	"image",
);

interface SteerHarness {
	session: AgentSession;
	sessionManager: SessionManager;
	mock: MockModel;
}

describe("AgentSession queued steer delivery", () => {
	let tempDir: string;
	let fixtureDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession;

	beforeAll(async () => {
		fixtureDir = path.join(os.tmpdir(), `pi-steer-strand-fixture-${Snowflake.next()}`);
		fs.mkdirSync(fixtureDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(fixtureDir, "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(fixtureDir, "models.yml"));
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-steer-strand-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		await session?.dispose();
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	afterAll(() => {
		authStorage.close();
		removeSyncWithRetries(fixtureDir);
	});

	async function createSession(
		responses: MockHandler[],
		promptTemplates: PromptTemplate[] = [],
	): Promise<SteerHarness> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({ responses });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated({ "compaction.enabled": false });

		session = new AgentSession({ agent, sessionManager, settings, modelRegistry, promptTemplates });
		return { session, sessionManager, mock };
	}

	function steerCollabPrompt(target: AgentSession, text: string): Promise<boolean> {
		return target.promptCustomMessage(
			{
				customType: COLLAB_PROMPT_TYPE,
				content: text,
				display: true,
				details: { from: "guest" },
				attribution: "user",
			},
			{ streamingBehavior: "steer" },
		);
	}

	function nextUserMessage(target: AgentSession, expected: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const unsubscribe = target.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "user") return;
			const content = event.message.content;
			const text =
				typeof content === "string"
					? content
					: content
							.filter(part => part.type === "text")
							.map(part => part.text)
							.join("");
			if (text !== expected) return;
			unsubscribe();
			resolve();
		});
		return promise;
	}

	/** Resolves with the entry text when a collab-prompt entry is persisted. */
	function nextCollabEntry(sessionManager: SessionManager): Promise<string> {
		const { promise, resolve } = Promise.withResolvers<string>();
		sessionManager.subscribeEntries(entry => {
			if (entry.type === "custom_message" && entry.customType === COLLAB_PROMPT_TYPE) {
				resolve(typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content));
			}
		});
		return promise;
	}

	it.each(["steer", "followUp"] as const)(
		"preserves an accepted vocal %s when post-compaction prompt authentication fails",
		async mode => {
			const { session } = await createSession([
				{ content: ["recovered work"] },
				{ content: ["recovered follow-up"] },
				{ content: ["remaining work"] },
			]);
			const received = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (
					event.type === "message_end" &&
					event.message.role === "custom" &&
					event.message.customType === LIVE_DELEGATION_MESSAGE_TYPE
				)
					received.resolve();
			});
			const checkingCredentials = Promise.withResolvers<void>();
			const finishCredentials = Promise.withResolvers<void>();
			vi.spyOn(modelRegistry, "getApiKey").mockImplementationOnce(async () => {
				checkingCredentials.resolve();
				await finishCredentials.promise;
				return undefined;
			});
			const queued: CompactionQueuedMessage[] = [{ text: "typed request parked during compaction", mode: "steer" }];
			const restored = Promise.withResolvers<string>();
			const ctx = {
				session,
				compactionQueuedMessages: [...queued],
				skillCommands: new Map(),
				isKnownSlashCommand: () => false,
				recordLocalSubmission: () => () => {},
				updatePendingMessagesDisplay() {},
				showError: (message: string) => restored.resolve(message),
				loopModeEnabled: false,
			} as unknown as InteractiveModeContext;
			const helpers = new UiHelpers(ctx);
			let onLiveEvent: ((event: LiveServerEvent) => void) | undefined;
			const speech: string[] = [];
			const accepted = Promise.withResolvers<void>();
			const controller = new LiveSessionController({
				session,
				delegationDelivery: () => mode,
				extractAssistantText: () => "",
				callbacks: {
					onPhase() {},
					onLevels() {},
					onTranscript() {},
					onTerminal() {},
					onSpeechSent(text) {
						speech.push(text);
						accepted.resolve();
					},
				},
				createTransport: options => {
					onLiveEvent = options.callbacks.onEvent;
					return {
						async connect() {},
						async send() {},
						async close() {},
						async setMuted() {},
						pushAudio: () => true,
					};
				},
				createRecorder: () => ({ stop() {} }),
			});
			await controller.start();
			try {
				await helpers.flushCompactionQueue();
				await withTimeout(checkingCredentials.promise, 2_000, "Post-compaction credential lookup did not start");
				expect(session.isStreaming).toBe(true);
				expect(session.agent.state.isStreaming).toBe(false);
				onLiveEvent?.({ type: "turn.done", turn: { role: "user", transcript: "accepted operator speech" } });
				onLiveEvent?.({
					type: "delegation.created",
					item: { type: "delegation", target: "client", id: "during-auth", content: [] },
				});
				await withTimeout(accepted.promise, 2_000, "Vocal handoff was not accepted");
				expect(controller.pendingUserTurnCount()).toBe(0);
				expect(session.getQueuedMessages()[mode === "steer" ? "steering" : "followUp"]).toEqual([
					"accepted operator speech",
				]);
				finishCredentials.resolve();
				expect(
					await withTimeout(restored.promise, 2_000, "Authentication failure did not reach compaction restore"),
				).toContain("No API key found");
				expect(ctx.compactionQueuedMessages).toEqual(queued);
				// An idle continuation may already have claimed the preserved message. It must
				// remain owned by the real queue, its in-flight claim, or the recorded transcript.
				expect([
					...session.agent.peekSteeringQueue(),
					...session.agent.peekFollowUpQueue(),
					...session.agent.peekUndeliveredQueuedMessages(),
					...session.messages,
				]).toContainEqual(
					expect.objectContaining({
						role: "custom",
						customType: LIVE_DELEGATION_MESSAGE_TYPE,
						details: expect.objectContaining({ operator: "accepted operator speech" }),
					}),
				);
				await helpers.flushCompactionQueue();
				await withTimeout(received.promise, 2_000, "Accepted vocal input was not delivered after recovery");
				await session.waitForIdle();
				const delivered = session.messages.filter(
					message => message.role === "custom" && message.customType === LIVE_DELEGATION_MESSAGE_TYPE,
				);
				expect(delivered).toHaveLength(1);
				expect(delivered[0]).toMatchObject({
					details: { operator: "accepted operator speech" },
					attribution: "agent",
				});
				expect(speech).toEqual(["accepted operator speech"]);
			} finally {
				finishCredentials.resolve();
				await session.waitForIdle();
				await controller.stop();
				unsubscribe();
			}
		},
	);

	it.each(["steer", "followUp"] as const)(
		"restores queued vocal %s text on Esc without the envelope markup",
		async mode => {
			const { session } = await createSession([{ content: ["active answer"], delayMs: 1_000 }]);
			const streaming = Promise.withResolvers<void>();
			const unsubscribe = session.subscribe(event => {
				if (event.type === "message_start" && event.message.role === "assistant") streaming.resolve();
			});
			const run = session.prompt("existing task").catch(() => {});
			try {
				await withTimeout(streaming.promise, 2_000, "Active response did not start");
				const details: LiveDelegationDetails = { operator: "canonical operator request" };
				const content =
					"<realtime_delegation>\n  <input>canonical operator request</input>\n</realtime_delegation>";
				const delivery = session.sendCustomMessageWithReceipt(
					{ customType: LIVE_DELEGATION_MESSAGE_TYPE, content, details, display: true, attribution: "agent" },
					{ triggerTurn: true, deliverAs: mode, steeringInterruptMode: "wait" },
				);
				void delivery.completed.catch(() => {});
				await delivery.accepted;
				expect(session.getQueuedMessages()[mode === "steer" ? "steering" : "followUp"]).toEqual([
					"canonical operator request",
				]);
				const restored = session.clearQueue({ forInterrupt: true });
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				expect(restored[mode === "steer" ? "steering" : "followUp"]).toEqual([
					{ text: "canonical operator request", images: undefined },
				]);
				expect(session.agent.hasQueuedMessages()).toBe(false);
			} finally {
				unsubscribe();
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				await run;
			}
		},
	);

	it("dequeues only canonical operator speech and leaves a historical voice-only note unrestorable", async () => {
		const { session } = await createSession([]);
		const operator = { content: "spoken request", details: { operator: "spoken request" } };
		// Sessions recorded before voice notes were removed carry these note-only handoffs.
		const note = {
			content: "<voice-agent-note>\nIris question\n</voice-agent-note>",
			details: { operator: "", voice: "Iris question", noteId: "legacy-note" },
		};
		session.agent.followUp({
			role: "custom",
			customType: LIVE_DELEGATION_MESSAGE_TYPE,
			...operator,
			display: true,
			attribution: "agent",
			timestamp: 1,
		});
		session.agent.followUp({
			role: "custom",
			customType: LIVE_DELEGATION_MESSAGE_TYPE,
			...note,
			display: true,
			attribution: "agent",
			timestamp: 2,
		});
		expect(session.agent.peekFollowUpQueue()[0]).toMatchObject({ attribution: "agent" });
		expect(session.getQueuedMessages().followUp).toEqual(["spoken request"]);
		expect(session.popLastQueuedMessage()).toMatchObject({ text: "spoken request", queue: "followUp" });
		expect(session.popLastQueuedMessage()).toBeUndefined();
		expect(session.clearQueue({ forInterrupt: true })).toEqual({ steering: [], followUp: [] });
	});

	it("keeps old reasoning and progress on their consumed delegation while a new steer waits", async () => {
		const oldStarted = Promise.withResolvers<void>();
		const releaseOld = Promise.withResolvers<void>();
		const acceptedOld = Promise.withResolvers<void>();
		const acceptedNew = Promise.withResolvers<void>();
		const oldThinking = "Old reasoning still belongs to the first spoken request. ".repeat(6);
		const newThinking = "New reasoning belongs only to the newly consumed request. ".repeat(6);
		const oldProgress = "Finishing the first request before consuming the next steer.";
		const { session, mock } = await createSession([
			async () => {
				oldStarted.resolve();
				await releaseOld.promise;
				return {
					content: [
						{ type: "thinking", thinking: oldThinking },
						oldProgress,
						{ type: "toolCall", id: "finish", name: "finish", arguments: {} },
					],
				};
			},
			{ content: [{ type: "thinking", thinking: newThinking }, "The new request is complete."] },
		]);
		const schema = type({});
		const tool: AgentTool<typeof schema> = {
			name: "finish",
			label: "Finish",
			description: "Finish the current request",
			parameters: schema,
			async execute() {
				return { content: [{ type: "text", text: "First request finished." }], details: {} };
			},
		};
		session.agent.setTools([tool]);
		const consumed: string[] = [];
		const unsubscribe = session.subscribe(event => {
			if (
				event.type === "message_start" &&
				event.message.role === "custom" &&
				event.message.customType === LIVE_DELEGATION_MESSAGE_TYPE
			) {
				consumed.push((event.message.details as { operator: string }).operator);
			}
		});
		let onLiveEvent: ((event: LiveServerEvent) => void) | undefined;
		const sent: LiveClientMessage[] = [];
		const controller = new LiveSessionController({
			session,
			speakableIdleMs: 0,
			thinkingFlushMs: 0,
			extractAssistantText: message =>
				message.content
					.filter(part => part.type === "text")
					.map(part => part.text)
					.join(""),
			callbacks: {
				onPhase() {},
				onLevels() {},
				onTranscript() {},
				onTerminal() {},
				onSpeechSent(text) {
					if (text === "first spoken request") acceptedOld.resolve();
					if (text === "new spoken request") acceptedNew.resolve();
				},
			},
			createTransport: options => {
				onLiveEvent = options.callbacks.onEvent;
				return {
					async connect() {},
					async send(message) {
						sent.push(message);
					},
					async close() {},
					async setMuted() {},
					pushAudio: () => true,
				};
			},
			createRecorder: () => ({ stop() {} }),
		});
		const handoff = (text: string, id: string) => {
			onLiveEvent?.({ type: "turn.done", turn: { role: "user", transcript: text } });
			onLiveEvent?.({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [] },
			});
		};
		await controller.start();
		try {
			handoff("first spoken request", "dlg-old");
			await withTimeout(Promise.all([oldStarted.promise, acceptedOld.promise]), 2_000, "Old request did not start");
			handoff("new spoken request", "dlg-new");
			await withTimeout(acceptedNew.promise, 2_000, "New request was not queued");
			expect(session.isStreaming).toBe(true);
			expect(consumed).toEqual(["first spoken request"]);
			expect(session.getQueuedMessages().steering).toEqual(["new spoken request"]);
			expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain("new spoken request");
		} finally {
			releaseOld.resolve();
			// The final answer relays on the run's terminal agent_end, which follows idle.
			await withTimeout(session.waitForRunEnd(), 2_000, "Queued request did not finish");
			await controller.stop();
			unsubscribe();
		}
		const routed = sent.filter(message => message.type === "delegation.context.append");
		const routesFor = (text: string) =>
			routed
				.filter(message => message.content.some(part => part.text.includes(text)))
				.map(message => message.delegation_item_id);
		expect(routesFor("Old reasoning still belongs")).toEqual(["dlg-old"]);
		expect(routesFor(oldProgress)).toEqual(["dlg-old"]);
		expect(routesFor("New reasoning belongs only")).toEqual(["dlg-new"]);
		expect(routesFor("The new request is complete.")).toEqual(["dlg-new"]);
		expect(consumed).toEqual(["first spoken request", "new spoken request"]);
		expect(mock.calls).toHaveLength(2);
	});

	it.each([
		["B", "C", "before stop"],
		["C", "B", "before stop"],
		["B", "C", "at stop"],
		["C", "B", "at stop"],
	] as const)("routes A/C/B when %s arrives first and %s arrives %s", async (first, second, arrival) => {
		// The outer yield drain batches late steering before queued follow-ups in one request.
		const batchedAtYield = first === "B" && arrival === "at stop";
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const answersDelivered = Promise.withResolvers<void>();
		const accepted = new Map(
			["request A", "request B", "request C"].map(text => [text, Promise.withResolvers<void>()]),
		);
		const { session, mock } = await createSession([
			async () => {
				started.resolve();
				await release.promise;
				return { content: ["answer A"] };
			},
			{ content: [batchedAtYield ? "answer C and answer B" : "answer C"] },
			{ content: ["answer B"] },
		]);
		const consumed: LiveDelegationDetails[] = [];
		let handoffAtStop: (() => Promise<void>) | undefined;
		let boundaryHandoff: Promise<void> | undefined;
		const unsubscribe = session.subscribe(event => {
			if (
				event.type === "message_start" &&
				event.message.role === "custom" &&
				event.message.customType === LIVE_DELEGATION_MESSAGE_TYPE
			) {
				const details = event.message.details as LiveDelegationDetails;
				consumed.push({ operator: details.operator, delegationId: details.delegationId });
			}
			if (event.type === "turn_end" && event.message.role === "assistant" && handoffAtStop) {
				const handoff = handoffAtStop;
				handoffAtStop = undefined;
				// Deliver after the controller sees turn_end but before the loop drains input.
				boundaryHandoff = Promise.resolve().then(handoff);
				void boundaryHandoff.catch(() => {});
			}
		});
		let onLiveEvent: ((event: LiveServerEvent) => void) | undefined;
		let delivery: LiveDelegationDelivery = "steer";
		const sent: LiveClientMessage[] = [];
		const receipts: string[] = [];
		const controller = new LiveSessionController({
			session,
			delegationDelivery: () => delivery,
			extractAssistantText: message =>
				message.content
					.filter(part => part.type === "text")
					.map(part => part.text)
					.join(""),
			callbacks: {
				onPhase() {},
				onLevels() {},
				onTranscript() {},
				onTerminal() {},
				onSpeechSent(text) {
					receipts.push(text);
					accepted.get(text)?.resolve();
				},
			},
			createTransport: options => {
				onLiveEvent = options.callbacks.onEvent;
				return {
					async connect() {},
					async send(message) {
						sent.push(message);
						if (
							message.type === "delegation.context.append" &&
							message.delegation_item_id === "dlg-B" &&
							message.content.some(part => part.text.includes("answer B"))
						) {
							answersDelivered.resolve();
						}
					},
					async close() {},
					async setMuted() {},
					pushAudio: () => true,
				};
			},
			createRecorder: () => ({ stop() {} }),
		});
		const handoff = async (name: "A" | "B" | "C") => {
			delivery = name === "B" ? "followUp" : "steer";
			onLiveEvent?.({ type: "turn.done", turn: { role: "user", transcript: `request ${name}` } });
			onLiveEvent?.({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id: `dlg-${name}`, content: [] },
			});
			await withTimeout(accepted.get(`request ${name}`)!.promise, 2_000, `Handoff ${name} was not accepted`);
		};
		await controller.start();
		try {
			await handoff("A");
			await withTimeout(started.promise, 2_000, "Request A did not start");
			await handoff(first);
			if (arrival === "before stop") await handoff(second);
			else handoffAtStop = () => handoff(second);
			expect(consumed).toEqual([{ operator: "request A", delegationId: "dlg-A" }]);
			expect(session.getQueuedMessages()).toMatchObject({
				steering: first === "C" || arrival === "before stop" ? ["request C"] : [],
				followUp: first === "B" || arrival === "before stop" ? ["request B"] : [],
			});
		} finally {
			release.resolve();
			await withTimeout(session.waitForIdle(), 2_000, "Handoffs did not finish");
			await boundaryHandoff;
			await withTimeout(answersDelivered.promise, 2_000, "Final handoff answer was not delivered");
			await controller.stop();
			unsubscribe();
		}
		expect(receipts).toEqual(["request A", `request ${first}`, `request ${second}`]);
		expect(consumed).toEqual([
			{ operator: "request A", delegationId: "dlg-A" },
			{ operator: "request C", delegationId: "dlg-C" },
			{ operator: "request B", delegationId: "dlg-B" },
		]);
		for (const name of ["A", "C", "B"]) {
			const answers = sent.filter(
				message =>
					message.type === "delegation.context.append" &&
					message.content.some(part => part.text.includes(`answer ${name}`)),
			);
			expect(
				answers.map(message => message.type === "delegation.context.append" && message.delegation_item_id),
			).toEqual(batchedAtYield && name !== "A" ? ["dlg-C", "dlg-B"] : [`dlg-${name}`]);
		}
		expect(mock.calls).toHaveLength(batchedAtYield ? 2 : 3);
		expect(JSON.stringify(mock.calls[0]?.context.messages)).not.toContain("request C");
		expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("request C");
		if (batchedAtYield) {
			expect(JSON.stringify(mock.calls[1]?.context.messages)).toContain("request B");
		} else {
			expect(JSON.stringify(mock.calls[1]?.context.messages)).not.toContain("request B");
			expect(JSON.stringify(mock.calls[2]?.context.messages)).toContain("request B");
		}
		expect(
			session.messages.filter(message => message.role === "assistant").map(message => message.stopReason),
		).toEqual(batchedAtYield ? ["stop", "stop"] : ["stop", "stop", "stop"]);
	});

	it.each(["steer", "followUp"] as const)(
		"delivers a live %s once without aborting the active tool or reasoning turn",
		async (mode: LiveDelegationDelivery) => {
			const { session, mock } = await createSession([
				{ content: [{ type: "toolCall", id: "work", name: "work", arguments: {} }] },
				{ content: ["active run finished"] },
				{ content: ["follow-up finished"] },
			]);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const accepted = Promise.withResolvers<void>();
			let interrupted = false;
			const schema = type({});
			const tool: AgentTool<typeof schema> = {
				name: "work",
				label: "Work",
				description: "Complete the active work",
				parameters: schema,
				interruptible: false,
				async execute(_id, _params, signal) {
					const onAbort = () => {
						interrupted = true;
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					started.resolve();
					try {
						await release.promise;
						return { content: [{ type: "text", text: "work completed" }], details: {} };
					} finally {
						signal?.removeEventListener("abort", onAbort);
					}
				},
			};
			session.agent.setTools([tool]);
			let onLiveEvent: ((event: LiveServerEvent) => void) | undefined;
			const speech: string[] = [];
			const voiced: string[] = [];
			const audible: string[] = [];
			const controller = new LiveSessionController({
				session,
				delegationDelivery: () => mode,
				extractAssistantText: message =>
					message.content
						.filter(part => part.type === "text")
						.map(part => part.text)
						.join(""),
				callbacks: {
					onPhase() {},
					onLevels() {},
					onTranscript() {},
					onTerminal() {},
					onSpeechSent(text) {
						speech.push(text);
						accepted.resolve();
					},
				},
				createTransport: options => {
					onLiveEvent = options.callbacks.onEvent;
					return {
						async connect() {},
						async send(message) {
							if (message.type === "session.context.append" || message.type === "delegation.context.append") {
								const text = message.content.map(part => part.text).join("");
								voiced.push(text);
								// No channel: the voice model is told to speak it (commentary stays silent).
								if (message.channel === undefined) audible.push(text);
							}
						},
						async close() {},
						async setMuted() {},
						pushAudio: () => true,
					};
				},
				createRecorder: () => ({ stop() {} }),
			});
			await controller.start();
			const entryId = session.sessionManager.reserveEntryId();
			controller.expectOperatorTurn(entryId);
			const run = session.prompt("finish existing work", { entryId });
			try {
				await withTimeout(started.promise, 2_000, "Active work did not start");
				onLiveEvent?.({ type: "turn.done", turn: { role: "user", transcript: "new spoken request" } });
				onLiveEvent?.({
					type: "delegation.created",
					item: { type: "delegation", target: "client", id: "live-request", content: [] },
				});
				await withTimeout(accepted.promise, 2_000, "Live handoff was not queued");
				expect(interrupted).toBe(false);
				expect(session.isStreaming).toBe(true);
			} finally {
				release.resolve();
				await run;
				await session.waitForIdle();
				await controller.stop();
			}
			expect(interrupted).toBe(false);
			expect(speech).toEqual(["new spoken request"]);
			expect(
				session.messages.filter(message => message.role === "assistant").map(message => message.stopReason),
			).not.toContain("aborted");
			const deliveries = session.messages.filter(
				message => message.role === "custom" && message.customType === LIVE_DELEGATION_MESSAGE_TYPE,
			);
			expect(deliveries).toHaveLength(1);
			expect(mock.calls).toHaveLength(mode === "followUp" ? 3 : 2);
			const secondContext = JSON.stringify(mock.calls[1]?.context.messages);
			expect(secondContext.includes("new spoken request")).toBe(mode === "steer");
			expect(audible.join("\n")).toContain("active run finished");
			if (mode === "followUp") expect(voiced.join("\n")).toContain("follow-up finished");
			if (mode === "followUp")
				expect(JSON.stringify(mock.calls[2]?.context.messages)).toContain("new spoken request");
		},
	);

	it("delivers a collab steer that lands at the run's yield boundary", async () => {
		const { session, sessionManager, mock } = await createSession([
			{ content: ["host answer"] },
			{ content: ["ack guest"] },
		]);
		const entryAppended = nextCollabEntry(sessionManager);

		let streamingAtInject: boolean | undefined;
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			// The session is still mid-prompt here, so this takes the steer path.
			streamingAtInject = session.isStreaming;
			await steerCollabPrompt(session, "guest steer at yield");
		});

		await session.prompt("hello");

		expect(streamingAtInject).toBe(true);
		expect(await entryAppended).toBe("guest steer at yield");
		expect(mock.calls.length).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	// `.`/`c` on a running turn interrupts it and continues. A host driving the
	// session to a result (the subagent executor) awaits the interrupted prompt,
	// then waitForIdle(): reporting idle between the interrupt and the
	// continuation would end its run on the interrupted turn.
	it("resume interrupts a streaming request and reruns the unanswered prompt without an idle gap", async () => {
		const turnStarted = Promise.withResolvers<void>();
		const { session, mock } = await createSession([
			() => {
				turnStarted.resolve();
				return { content: ["slow response"], delayMs: 60_000 };
			},
			{ content: ["resumed"] },
		]);

		const run = session.prompt("hello");
		await turnStarted.promise;
		const resumed = session.resume();
		await run;
		await session.waitForIdle();

		expect(mock.calls.length).toBe(2);
		expect(JSON.stringify(mock.calls[1].context.messages)).not.toContain("<system-notice>");
		expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "resumed" }]);
		await resumed;
	});

	it("resume interrupts a running tool and continues with the hidden directive without an idle gap", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const { session, mock } = await createSession([
			{ content: ["checking", { type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
			{ content: ["resumed"] },
		]);
		const schema = type({});
		const tool: AgentTool<typeof schema> = {
			name: "pause",
			label: "Pause",
			description: "Wait for interruption",
			parameters: schema,
			async execute(_id, _params, signal) {
				const aborted = Promise.withResolvers<void>();
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				toolStarted.resolve();
				await aborted.promise;
				return { content: [{ type: "text", text: "interrupted" }], details: {} };
			},
		};
		session.agent.setTools([tool]);

		const run = session.prompt("hello");
		await withTimeout(toolStarted.promise, 2_000, "tool did not start");
		const resumed = session.resume();
		await run;
		await withTimeout(session.waitForIdle(), 2_000, "continuation did not finish");

		expect(mock.calls.length).toBe(2);
		expect(mock.calls[1].context.messages.filter(message => message.role === "developer")).toHaveLength(1);
		expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "resumed" }]);
		await resumed;
	});

	it("persists an agent-authored steer with its steering marker", async () => {
		const { session, sessionManager } = await createSession([
			{ content: ["host answer"] },
			{ content: ["ack parent"] },
		]);
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			await session.sendUserMessage("parent budget notice", {
				deliverAs: "steer",
				attribution: "agent",
			});
		});

		await session.prompt("hello");

		const entry = sessionManager.getEntries().find(candidate => {
			if (candidate.type !== "message" || candidate.message.role !== "user") return false;
			const content = candidate.message.content;
			return (
				Array.isArray(content) && content.some(part => part.type === "text" && part.text === "parent budget notice")
			);
		});
		if (entry?.type !== "message" || entry.message.role !== "user") {
			throw new Error("Expected persisted parent steer");
		}
		expect(entry.message.attribution).toBe("agent");
		expect(entry.message.steering).toBe(true);
	});

	it("defaults direct user steers and idle prompts to user attribution", async () => {
		const { session } = await createSession([{ content: ["ack user"] }]);

		await session.sendUserMessage("typed normally");
		const promptMessage = session.state.messages.find(candidate => {
			if (candidate.role !== "user") return false;
			const content = candidate.content;
			return (
				content === "typed normally" ||
				(Array.isArray(content) && content.some(part => part.type === "text" && part.text === "typed normally"))
			);
		});
		if (promptMessage?.role !== "user") {
			throw new Error("Expected user prompt in session state");
		}
		expect(promptMessage.attribution).toBe("user");

		await session.steer("user steer");
		const steer = session.agent.popLastSteer();
		if (steer?.role !== "user") throw new Error("Expected queued user steer");
		expect(steer.attribution).toBe("user");
		expect(steer.steering).toBe(true);
	});

	it("preserves explicit agent attribution across queued text-message APIs", async () => {
		const { session } = await createSession([]);

		await session.steer("parent steer", undefined, { attribution: "agent" });
		const steer = session.agent.popLastSteer();
		if (steer?.role !== "user") throw new Error("Expected queued agent-attributed steer");
		expect(steer.attribution).toBe("agent");
		expect(steer.steering).toBe(true);

		await session.followUp("parent follow-up", undefined, { attribution: "agent" });
		const followUp = session.agent.popLastFollowUp();
		if (followUp?.role !== "user") throw new Error("Expected queued agent-attributed follow-up");
		expect(followUp.attribution).toBe("agent");

		await session.sendUserMessage("host steer", { deliverAs: "steer", attribution: "agent" });
		const hostSteer = session.agent.popLastSteer();
		if (hostSteer?.role !== "user") throw new Error("Expected queued host steer");
		expect(hostSteer.attribution).toBe("agent");
	});

	it("drains a steer stranded in the agent queue when the session settles", async () => {
		const { session, sessionManager, mock } = await createSession([
			{ content: ["host answer"] },
			{ content: ["ack guest"] },
		]);
		const entryAppended = nextCollabEntry(sessionManager);

		// Inject from the wire agent_end subscriber: it fires synchronously while
		// the session settles (#promptInFlightCount just hit 0), after the agent
		// loop's final queue poll — a message queued here is invisible to the run
		// and must be picked up by the settle-time drain.
		const secondRunDone = Promise.withResolvers<void>();
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			agentEnds++;
			if (agentEnds === 1) {
				session.agent.steer({
					role: "custom",
					customType: COLLAB_PROMPT_TYPE,
					content: "guest steer at settle",
					display: true,
					details: { from: "guest" },
					attribution: "user",
					timestamp: Date.now(),
				});
			} else if (agentEnds === 2) {
				secondRunDone.resolve();
			}
		});

		await session.prompt("hello");
		expect(await entryAppended).toBe("guest steer at settle");
		await secondRunDone.promise;

		expect(mock.calls.length).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("drains steering left after aborting an auto-continued queued turn", async () => {
		const { session, mock } = await createSession([
			{ content: ["initial response"] },
			{ content: ["first queued response"], delayMs: 1_000 },
			{ content: ["second queued response"] },
		]);
		await session.prompt("hello");
		expect(mock.calls.length).toBe(1);

		const firstDelivered = nextUserMessage(session, "first queued");
		await session.steer("first queued");
		await firstDelivered;
		expect(mock.calls.length).toBe(2);

		await session.steer("second queued");
		expect(session.getQueuedMessages().steering).toContain("second queued");

		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();

		expect(
			session.agent.state.messages.some(message => message.role === "assistant" && message.stopReason === "aborted"),
		).toBe(true);

		expect(mock.calls.length).toBe(3);
		expect(session.agent.hasQueuedMessages()).toBe(false);
		expect(session.getQueuedMessages().steering).toEqual([]);
	});

	// Interrupt-and-send (empty Enter with a queued steer): the abort's own drain
	// resumes the run, so the interrupted loop only pauses it — otherwise the UI
	// flips to idle (title, OSC 7501, loader) for one frame before the steer runs.
	it("pauses the run on an interrupt when a queued steer resumes it", async () => {
		const { session } = await createSession([
			{ content: ["slow response"], delayMs: 1_000 },
			{ content: ["steered response"] },
		]);
		const settles: string[] = [];
		const runStates: string[] = [];
		session.subscribeRunState(state => runStates.push(state));
		const streaming = Promise.withResolvers<void>();
		const steered = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") streaming.resolve();
			if (event.type !== "agent_end" && event.type !== "agent_pause") return;
			settles.push(event.type);
			if (event.type === "agent_end") steered.resolve();
		});

		const run = session.prompt("hello").catch(() => {});
		await withTimeout(streaming.promise, 2_000, "first turn never streamed");
		await session.steer("change course");
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await withTimeout(steered.promise, 2_000, "queued steer never resumed the run");
		await run;

		expect(settles).toEqual(["agent_pause", "agent_end"]);
		expect(runStates).toEqual(["running", "idle"]);
	});

	// A host driving the session to a result (the subagent executor) awaits the
	// interrupted prompt, then waitForIdle(). The steer's turn is scheduled only as
	// abort() finishes unwinding; reporting idle before then ended a subagent run on
	// the interrupted turn and dropped the steer.
	it("stays busy through an interrupt's unwind until the queued steer is answered", async () => {
		const turnStarted = Promise.withResolvers<void>();
		const { session, mock } = await createSession([
			() => {
				turnStarted.resolve();
				return { content: ["slow response"], delayMs: 60_000 };
			},
			{ content: ["steered response"] },
		]);

		const run = session.prompt("hello");
		await turnStarted.promise;
		await session.steer("change course");
		const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
		await run;
		await session.waitForIdle();

		expect(mock.calls.length).toBe(2);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		await interrupt;
	});

	it("answers a message submitted and forced with Enter while a tool is running", async () => {
		const { session, mock } = await createSession([
			{ content: [{ type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
			{ content: ["answered steering"] },
		]);
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const schema = type({});
		const tool: AgentTool<typeof schema> = {
			name: "pause",
			label: "Pause",
			description: "Wait for interruption",
			parameters: schema,
			async execute(_id, _params, signal) {
				signal?.addEventListener("abort", () => releaseTool.resolve(), { once: true });
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text", text: "interrupted" }], details: {} };
			},
		};
		session.agent.setTools([tool]);
		const ctx = createInteractiveModeContext({
			session,
			sessionManager: session.sessionManager,
			editor: {
				pendingImages: [],
				pendingImageLinks: [],
				addToHistory: () => {},
				clearSubmittedDraft: () => {},
			},
			withLocalSubmission: async (_text, submit) => submit(),
			hasActiveBtw: () => false,
			hasActiveOmfg: () => false,
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();
		const run = session.prompt("start");
		try {
			await withTimeout(toolStarted.promise, 2_000, "tool did not start");
			await ctx.editor.onSubmit?.("change direction");
			await ctx.editor.onSubmit?.("");
			await withTimeout(session.waitForIdle(), 2_000, "steer did not finish");
			await run;
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("change direction");
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		} finally {
			releaseTool.resolve();
		}
	});

	it("answers a queued follow-up when an empty submit interrupts the running tool", async () => {
		const { session, mock } = await createSession([
			{ content: [{ type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
			{ content: ["answered follow-up"] },
		]);
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const schema = type({});
		const tool: AgentTool<typeof schema> = {
			name: "pause",
			label: "Pause",
			description: "Wait for interruption",
			parameters: schema,
			async execute(_id, _params, signal) {
				signal?.addEventListener("abort", () => releaseTool.resolve(), { once: true });
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text", text: "interrupted" }], details: {} };
			},
		};
		session.agent.setTools([tool]);
		const run = session.prompt("start");
		try {
			await withTimeout(toolStarted.promise, 2_000, "tool did not start");
			await session.followUp("change direction");
			await withTimeout(
				session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true }),
				2_000,
				"interrupt did not finish",
			);
			await withTimeout(session.waitForIdle(), 2_000, "follow-up did not finish");
			await run;
			expect(mock.calls).toHaveLength(2);
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("change direction");
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		} finally {
			releaseTool.resolve();
		}
	});

	for (const throwOnAbort of [false, true]) {
		it(`answers a steer interrupted during model preparation (${throwOnAbort ? "abort error" : "gate stop"})`, async () => {
			const { session, mock } = await createSession([
				{ content: [{ type: "toolCall", id: "pause", name: "pause", arguments: {} }] },
				{ content: ["answered steering"] },
			]);
			const toolStarted = Promise.withResolvers<void>();
			const releaseTool = Promise.withResolvers<void>();
			const preparing = Promise.withResolvers<void>();
			const releasePreparation = Promise.withResolvers<void>();
			const schema = type({});
			const tool: AgentTool<typeof schema> = {
				name: "pause",
				label: "Pause",
				description: "Wait for release",
				parameters: schema,
				async execute() {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: "finished" }], details: {} };
				},
			};
			session.agent.setTools([tool]);
			let calls = 0;
			const removeHook = session.agent.addBeforeModelCallHook(async signal => {
				if (++calls !== 2) return;
				preparing.resolve();
				await releasePreparation.promise;
				if (throwOnAbort) signal?.throwIfAborted();
			});
			const run = session.prompt("start");
			try {
				await withTimeout(toolStarted.promise, 2_000, "tool did not start");
				await session.steer("change direction");
				releaseTool.resolve();
				await withTimeout(preparing.promise, 2_000, "steered call was not prepared");
				expect(session.hasInterruptibleInput).toBe(true);
				const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
				releasePreparation.resolve();
				await withTimeout(interrupt, 2_000, "interrupt did not finish");
				await withTimeout(session.waitForIdle(), 2_000, "steer did not finish");
				await run;
				expect(mock.calls).toHaveLength(2);
				expect(JSON.stringify(mock.calls[1].context.messages)).toContain("change direction");
				expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
			} finally {
				releaseTool.resolve();
				releasePreparation.resolve();
				removeHook();
			}
		});
	}

	it("ends the run on an interrupt when nothing is queued to resume it", async () => {
		const { session } = await createSession([{ content: ["slow response"], delayMs: 1_000 }]);
		const settles: string[] = [];
		const streaming = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") streaming.resolve();
			if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
		});

		const run = session.prompt("hello").catch(() => {});
		await withTimeout(streaming.promise, 2_000, "first turn never streamed");
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await session.waitForIdle();
		await run;

		expect(settles).toEqual(["agent_end"]);
	});

	it("dequeuing an ultrathink prompt mid-stream restores the text and drops its companion notice", async () => {
		const { session } = await createSession([{ content: ["host answer"] }]);
		let queuedShape: string[] | undefined;
		let clearedSteering: unknown;
		let hasQueuedAfterClear: boolean | undefined;
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			// Real path: a magic-keyword prompt steered mid-stream enqueues the hidden
			// notice immediately before the user message.
			await session.prompt("ultrathink fix it", { streamingBehavior: "steer" });
			queuedShape = session.agent.peekSteeringQueue().map(m => (m.role === "custom" ? m.customType : m.role));
			// Alt+Up restore mid-flight: only the user's text returns; the companion
			// notice must not be left orphaned in the queue.
			const cleared = session.clearQueue();
			clearedSteering = cleared.steering;
			hasQueuedAfterClear = session.agent.hasQueuedMessages();
		});

		await session.prompt("hello");

		expect(queuedShape).toEqual(["ultrathink-notice", "user"]);
		expect(clearedSteering).toEqual([{ text: "ultrathink fix it", images: undefined }]);
		expect(hasQueuedAfterClear).toBe(false);
	});

	it("keeps the attachment of a keyword prompt steered mid-stream", async () => {
		const { session } = await createSession([{ content: ["host answer"] }]);
		const image = {
			type: "image" as const,
			mimeType: "image/png",
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
		};
		let queuedUserContent: string[] | undefined;
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			// The mid-stream branch queues before normalization runs: its
			// companion notices must not be mistaken for prepared attachments,
			// or the image never reaches the queued message.
			await session.prompt("ultrathink look at this", { images: [image], streamingBehavior: "steer" });
			const queued = session.agent.peekSteeringQueue();
			const userMessage = queued.find(message => message.role === "user");
			queuedUserContent = Array.isArray(userMessage?.content)
				? userMessage.content.map(part => part.type)
				: undefined;
		});

		await session.prompt("hello");

		expect(queuedUserContent).toEqual(["text", "image"]);
	});

	it("delivers a queued path-pasted image prompt in the same one-at-a-time turn as its source path", async () => {
		const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["image answer"] }]);
		session.agent.setFollowUpMode("one-at-a-time");
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			await session.followUp("What is in [Image #1]?", [PATH_PASTED_IMAGE]);
		});

		await session.prompt("start");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		const delivered = JSON.stringify(mock.calls[1].context.messages);
		expect(delivered).toContain(IMAGE_SOURCE_PATH);
		expect(delivered).toContain("What is in [Image #1]?");
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("keeps a path-pasted image's source path with a prompt sent as an aside mid-stream", async () => {
		const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["image answer"] }]);
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			await session.prompt("What is in [Image #1]?", { images: [PATH_PASTED_IMAGE], streamingBehavior: "aside" });
		});

		await session.prompt("start");
		await session.waitForIdle();

		const delivered = JSON.stringify(mock.calls.at(-1)?.context.messages);
		expect(delivered).toContain("What is in [Image #1]?");
		expect(delivered).toContain(IMAGE_SOURCE_PATH);
	});

	it("a fresh user prompt delivers queued steer and follow-up work", async () => {
		const { session } = await createSession([{ content: ["one"] }, { content: ["two"] }, { content: ["three"] }]);
		// Queue real pending work before the user's next send.
		session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "queued steer" }],
			steering: true,
			attribution: "user",
			timestamp: Date.now(),
		});
		session.agent.followUp({
			role: "user",
			content: [{ type: "text", text: "queued follow-up" }],
			attribution: "user",
			timestamp: Date.now(),
		});
		expect(session.agent.hasQueuedMessages()).toBe(true);

		await session.prompt("hello");
		await session.waitForIdle();

		// Sending a fresh prompt is the opportunity to drain everything: the steer folds
		// into the new turn and the follow-up runs as its continuation — nothing stranded.
		const userTexts = session.agent.state.messages
			.filter(message => message.role === "user")
			.map(message =>
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(part => part.type === "text")
							.map(part => part.text)
							.join(""),
			);
		expect(userTexts).toContain("hello");
		expect(userTexts).toContain("queued steer");
		expect(userTexts).toContain("queued follow-up");
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("resumes a queued steer left behind a non-advisor custom transcript tail", async () => {
		const { session } = await createSession([{ content: ["first answer"] }, { content: ["resumed"] }]);
		await session.prompt("first");
		// A non-advisor custom (e.g. a flushed irc:incoming aside) is the literal transcript tail.
		// A queued steer must resume regardless of tail role — Agent.continue injects it via the
		// initial steering poll — so the old advisor-only look-back can no longer strand it.
		const aside = {
			role: "custom" as const,
			customType: "irc:incoming",
			content: "peer pinged you",
			display: true,
			attribution: "agent" as const,
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_start", message: aside });
		session.agent.emitExternalEvent({ type: "message_end", message: aside });

		const delivered = nextUserMessage(session, "resume me");
		await session.steer("resume me");
		await delivered;
		await session.waitForIdle();

		expect(session.agent.peekSteeringQueue()).toEqual([]);
	});

	it("delivers an RPC skill through the default steering queue with its invocation intact", async () => {
		const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["skill response"] }]);
		const skillPath = path.join(tempDir, "SKILL.md");
		await Bun.write(skillPath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
		const invocation = "/skill:reviewer  focus on risks\nand correctness";
		let queued: { steering: readonly string[]; followUp: readonly string[]; liveSteered: number } | undefined;
		let injected = false;
		session.agent.setOnBeforeYield(async () => {
			if (injected) return;
			injected = true;
			await tryRunRpcSkillCommand(
				{
					buildUserSkillPrompt: session.buildUserSkillPrompt.bind(session),
					renderUserSkillPrompt: session.renderUserSkillPrompt.bind(session),
					skillsSettings: { enableSkillCommands: true },
					skills: [
						{
							name: "reviewer",
							description: "Review code",
							filePath: skillPath,
							baseDir: tempDir,
							source: "project",
						},
					],
					promptCustomMessage: session.promptCustomMessage.bind(session),
				},
				invocation,
			);
			queued = session.getQueuedMessages();
		});

		await session.prompt("start");
		await session.waitForIdle();

		expect(queued).toEqual({ steering: [invocation], followUp: [], liveSteered: 0 });
		const delivered = session.messages.filter(
			(message): message is CustomMessage => message.role === "custom" && message.customType === "skill-prompt",
		);
		expect(delivered).toHaveLength(1);
		expect(delivered[0].content).toContain("focus on risks\nand correctness");
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1].context.messages)).toContain("Review the supplied code.");
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	describe("removeQueuedMessage", () => {
		for (const kind of ["prompt", "skill"] as const) {
			it(`claims concurrent ${kind} companions atomically in one-at-a-time mode`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["kept B"] }]);
				const queue = kind === "prompt" ? "steering" : "followUp";
				const streamingBehavior = kind === "prompt" ? "steer" : "followUp";
				session.agent.setSteeringMode("one-at-a-time");
				session.agent.setFollowUpMode("one-at-a-time");
				const chip = (name: string) =>
					kind === "prompt" ? `ultrathink ${name}` : `/skill:reviewer ultrathink ${name}`;
				const submit = (name: string) =>
					kind === "prompt"
						? session.prompt(chip(name), { streamingBehavior })
						: session.promptCustomMessage(
								{
									customType: "skill-prompt",
									content: `Expanded review context for ${name}`,
									display: true,
									attribution: "user",
									details: { name: "reviewer", args: `ultrathink ${name}` },
								},
								{ streamingBehavior, queueChipText: chip(name) },
							);
				let queued: readonly AgentMessage[] = [];
				let remaining: readonly AgentMessage[] = [];
				let pendingAtFirstRecord: readonly string[] | undefined;
				let removedAfterClaim: boolean | undefined;
				let removed = false;
				let injected = false;
				session.agent.subscribe(event => {
					if (event.type !== "message_start" || event.message !== remaining[0]) return;
					pendingAtFirstRecord = session.getQueuedMessages()[queue];
					removedAfterClaim = session.removeQueuedMessage(chip("keep B"), queue);
				});
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					// Hold the running turn while both real submissions cross their async
					// preprocessing from the same barrier, without serializing either call.
					const release = Promise.withResolvers<void>();
					const first = release.promise.then(() => submit("cancel A"));
					const second = release.promise.then(() => submit("keep B"));
					release.resolve();
					await Promise.all([first, second]);
					queued = [
						...(queue === "steering" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue()),
					];
					removed = session.removeQueuedMessage(chip("cancel A"), queue);
					remaining = [
						...(queue === "steering" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue()),
					];
				});

				await session.prompt("start");
				await session.waitForIdle();

				const userRole = kind === "prompt" ? "user" : "skill-prompt";
				expect(queued.map(message => (message.role === "custom" ? message.customType : message.role))).toEqual([
					"ultrathink-notice",
					userRole,
					"ultrathink-notice",
					userRole,
				]);
				expect(removed).toBe(true);
				expect(remaining).toEqual(queued.slice(2));
				expect(pendingAtFirstRecord).toEqual([]);
				expect(removedAfterClaim).toBe(false);
				const notices = session.messages.filter(
					(message): message is CustomMessage =>
						message.role === "custom" && message.customType === "ultrathink-notice",
				);
				expect<readonly AgentMessage[]>(notices).toEqual([queued[2]]);
				expect(mock.calls).toHaveLength(2);
				const delivered = JSON.stringify(mock.calls[1].context.messages);
				expect(delivered).toContain("keep B");
				expect(delivered).not.toContain("cancel A");
				expect(delivered).toContain(JSON.stringify(notices[0].content).slice(1, -1));
				expect(session.agent.hasQueuedMessages()).toBe(false);
			});
		}

		for (const queue of ["steering", "followUp"] as const) {
			it(`prevents delivery of a ${queue} prompt and its hidden companions`, async () => {
				const { session, mock } = await createSession([{ content: ["initial"] }]);
				let injected = false;
				let removed: boolean | undefined;
				session.agent.setOnBeforeYield(async () => {
					if (injected) return;
					injected = true;
					await session.prompt("cancel this ultrathink", {
						streamingBehavior: queue === "steering" ? "steer" : "followUp",
					});
					removed = session.removeQueuedMessage("cancel this ultrathink", queue);
				});

				await session.prompt("start");
				await session.waitForIdle();

				expect(removed).toBe(true);
				expect(session.removeQueuedMessage("cancel this ultrathink", queue)).toBe(false);
				expect(session.agent.hasQueuedMessages()).toBe(false);
				expect(mock.calls).toHaveLength(1);
				expect(session.messages.filter(message => message.role === "user" || message.role === "custom")).toEqual([
					expect.objectContaining({ role: "user", content: [{ type: "text", text: "start" }] }),
				]);
			});

			it(`removes only the first user match and its companions from ${queue}`, async () => {
				const { session } = await createSession([]);
				const internal: AgentMessage = {
					role: "custom",
					customType: "advisor",
					content: "duplicate",
					attribution: "agent",
					display: true,
					timestamp: 1,
				};
				const internalUser: AgentMessage = {
					role: "user",
					content: "duplicate",
					attribution: "agent",
					timestamp: 1,
				};
				const companion: AgentMessage = {
					role: "custom",
					customType: "image-attachment-description",
					content: "hidden",
					attribution: "user",
					display: false,
					timestamp: 2,
				};
				const keyword: AgentMessage = { ...companion, customType: "ultrathink-notice" };
				const video: AgentMessage = { ...companion, customType: "video-attachment" };
				const first: AgentMessage = { role: "user", content: "duplicate", timestamp: 3 };
				const keptCompanion: AgentMessage = { ...companion, timestamp: 4 };
				const duplicate: AgentMessage = { ...first, timestamp: 5 };
				const selected = [internal, internalUser, keyword, video, companion, first, keptCompanion, duplicate];
				const other = [
					{ ...companion, timestamp: 6 },
					{ ...first, timestamp: 7 },
				];
				session.agent.replaceQueues(
					queue === "steering" ? selected : other,
					queue === "followUp" ? selected : other,
				);

				expect(session.getQueuedMessages()[queue]).toEqual(["duplicate", "duplicate"]);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(true);
				const remaining = [internal, internalUser, keptCompanion, duplicate];
				expect(session.agent.peekSteeringQueue()).toEqual(queue === "steering" ? remaining : other);
				expect(session.agent.peekFollowUpQueue()).toEqual(queue === "followUp" ? remaining : other);
				expect(session.removeQueuedMessage("hidden", queue)).toBe(false);
				expect(session.removeQueuedMessage("absent", queue)).toBe(false);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(true);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(false);
				expect(session.agent.peekSteeringQueue()).toEqual(queue === "steering" ? [internal, internalUser] : other);
				expect(session.agent.peekFollowUpQueue()).toEqual(queue === "followUp" ? [internal, internalUser] : other);
				expect(session.getQueuedMessages()[queue]).toEqual([]);
			});
		}

		it("removes a queued path-pasted image prompt together with its private source path", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }]);
			let injected = false;
			let removed: boolean | undefined;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await session.followUp("What is in [Image #1]?", [PATH_PASTED_IMAGE]);
				removed = session.removeQueuedMessage("What is in [Image #1]?", "followUp");
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(removed).toBe(true);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(mock.calls).toHaveLength(1);
			expect(session.messages.filter(message => message.role === "user" || message.role === "custom")).toEqual([
				expect.objectContaining({ role: "user", content: [{ type: "text", text: "start" }] }),
			]);
		});

		it("matches raw and expanded prompt-template chips without changing surviving work", async () => {
			const { session } = await createSession(
				[],
				[{ name: "review", description: "Review", content: "Review $1", source: "(test)" }],
			);
			await session.followUp("/review raw", undefined, { expandPromptTemplates: false });
			await session.followUp("/review expanded");
			await session.followUp("keep");

			expect(session.removeQueuedMessage("/review raw", "followUp")).toBe(true);
			expect(session.removeQueuedMessage("/review expanded", "followUp")).toBe(true);
			expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: ["keep"], liveSteered: 0 });
		});

		it.each(["prompt", "steer", "followUp"] as const)(
			"expands original inline references once before %s queues a message",
			async method => {
				const { session } = await createSession(
					[],
					[
						{ name: "first", description: "First", content: "/prompts:second", source: "(test)" },
						{ name: "second", description: "Second", content: "SECOND", source: "(test)" },
					],
				);
				const text = "Before /prompts:first then /prompts:second";
				session.agent.state.isStreaming = true;
				try {
					if (method === "prompt") await session.prompt(text, { streamingBehavior: "steer" });
					else if (method === "steer") await session.steer(text);
					else await session.followUp(text);
					const queued = session.getQueuedMessages();
					expect(method === "followUp" ? queued.followUp : queued.steering).toEqual([
						"Before /prompts:second then SECOND",
					]);
				} finally {
					session.agent.state.isStreaming = false;
				}
			},
		);

		it("keeps inline references raw when follow-up expansion is disabled", async () => {
			const { session } = await createSession(
				[],
				[{ name: "review", description: "Review", content: "REVIEW", source: "(test)" }],
			);
			await session.followUp("Keep /prompts:review", undefined, { expandPromptTemplates: false });
			expect(session.getQueuedMessages().followUp).toEqual(["Keep /prompts:review"]);
		});

		it("removes a queued file-based slash command by its raw /cmd invocation", async () => {
			const { session } = await createSession([]);
			session.setSlashCommands([{ name: "cmd", description: "Test", content: "Expanded $1", source: "(test)" }]);

			// #dispatchPrompt's slash-command rewrite only runs on prompt(); force
			// the busy-session queueing branch without a real turn.
			session.agent.state.isStreaming = true;
			try {
				const queued = await session.prompt("/cmd args", { streamingBehavior: "steer" });
				expect(queued).toBe(true);
				expect(session.getQueuedMessages().steering).toEqual(["Expanded args"]);

				// The caller only ever holds its raw "/cmd args" invocation; removal
				// must still find the slash-command-expanded queued chip.
				expect(session.removeQueuedMessage("/cmd args", "steering")).toBe(true);
				expect(session.getQueuedMessages().steering).toEqual([]);
			} finally {
				session.agent.state.isStreaming = false;
			}
		});

		it("cancels a skill queued through RPC by its original invocation before it reaches the model", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }]);
			const skillPath = path.join(tempDir, "SKILL.md");
			await Bun.write(
				skillPath,
				"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n",
			);
			const invocation = "/skill:reviewer  ultrathink focus on risks\nand correctness";
			let injected = false;
			let removed: boolean | undefined;
			let queued: readonly string[] | undefined;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await tryRunRpcSkillCommand(
					{
						buildUserSkillPrompt: session.buildUserSkillPrompt.bind(session),
						renderUserSkillPrompt: session.renderUserSkillPrompt.bind(session),
						skillsSettings: { enableSkillCommands: true },
						skills: [
							{
								name: "reviewer",
								description: "Review code",
								filePath: skillPath,
								baseDir: tempDir,
								source: "project",
							},
						],
						promptCustomMessage: session.promptCustomMessage.bind(session),
					},
					invocation,
					"followUp",
				);
				queued = session.getQueuedMessages().followUp;
				removed = session.removeQueuedMessage(invocation, "followUp");
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(queued).toEqual([invocation]);
			expect(removed).toBe(true);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(mock.calls).toHaveLength(1);
			expect(session.messages.filter(message => message.role === "user" || message.role === "custom")).toEqual([
				expect.objectContaining({ role: "user", content: [{ type: "text", text: "start" }] }),
			]);
		});
	});

	describe("promoteQueuedMessage", () => {
		it("promotes a skill queued through RPC by its original invocation and delivers it once", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["skill response"] }]);
			const skillPath = path.join(tempDir, "SKILL.md");
			await Bun.write(
				skillPath,
				"---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n",
			);
			const invocation = "/skill:reviewer  focus on risks\nand correctness";
			let injected = false;
			let promoted: boolean | undefined;
			let promotedAgain: boolean | undefined;
			let queueAfterPromotion:
				| { steering: readonly string[]; followUp: readonly string[]; liveSteered: number }
				| undefined;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				const queued = Promise.withResolvers<void>();
				void tryRunRpcSkillCommand(
					{
						buildUserSkillPrompt: session.buildUserSkillPrompt.bind(session),
						renderUserSkillPrompt: session.renderUserSkillPrompt.bind(session),
						skillsSettings: { enableSkillCommands: true },
						skills: [
							{
								name: "reviewer",
								description: "Review code",
								filePath: skillPath,
								baseDir: tempDir,
								source: "project",
							},
						],
						async promptCustomMessage(message, options) {
							const result = await session.promptCustomMessage(message, options);
							queued.resolve();
							return result;
						},
					},
					invocation,
					"followUp",
				).catch(error => queued.reject(error));
				await withTimeout(queued.promise, 2_000, "Skill did not reach the native queue");
				promoted = session.promoteQueuedMessage(invocation);
				queueAfterPromotion = session.getQueuedMessages();
				promotedAgain = session.promoteQueuedMessage(invocation);
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toBe(true);
			expect(queueAfterPromotion).toEqual({ steering: [invocation], followUp: [], liveSteered: 0 });
			expect(promotedAgain).toBe(false);
			const delivered = session.messages.filter(
				(message): message is CustomMessage => message.role === "custom" && message.attribution === "user",
			);
			expect(delivered).toHaveLength(1);
			expect(delivered[0].content).toContain("Review the supplied code.");
			expect(delivered[0].content).toContain("focus on risks\nand correctness");
			expect(JSON.stringify(mock.calls[1].context.messages)).toContain("Review the supplied code.");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("moves the first duplicate behind existing steering and delivers every queued occurrence once", async () => {
			const { session } = await createSession([
				{ content: ["initial"] },
				{ content: ["steered"] },
				{ content: ["followed up"] },
			]);
			session.setSteeringMode("all");
			session.setFollowUpMode("all");
			let promoted: boolean | undefined;
			let queued: object | undefined;
			let injected = false;
			let first: AgentMessage | undefined;
			let second: AgentMessage | undefined;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await session.steer("existing");
				await session.followUp("duplicate");
				await session.followUp("unrelated");
				await session.followUp("duplicate");
				[first, , second] = session.agent.peekFollowUpQueue();
				first!.timestamp = 1_000;
				second!.timestamp = 2_000;
				promoted = session.promoteQueuedMessage("duplicate");
				queued = session.getQueuedMessages();
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toBe(true);
			expect(queued).toEqual({
				steering: ["existing", "duplicate"],
				followUp: ["unrelated", "duplicate"],
				liveSteered: 0,
			});
			const delivered = session.messages.filter(message => message.role === "user");
			expect(delivered.map(message => message.content)).toEqual(
				["start", "existing", "duplicate", "unrelated", "duplicate"].map(text => [{ type: "text", text }]),
			);
			expect(delivered[2]).toMatchObject({ timestamp: first!.timestamp, steering: true });
			expect<AgentMessage | undefined>(delivered[4]).toEqual(second);
			expect(delivered[4]).not.toHaveProperty("steering");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("leaves both queues untouched when only agent-authored or hidden messages match", async () => {
			const { session } = await createSession([]);
			session.agent.steer({ role: "user", content: "existing", timestamp: 1 });
			session.agent.followUp({
				role: "custom",
				customType: "advisor",
				content: "target",
				attribution: "agent",
				display: true,
				timestamp: 2,
			});
			// An agent handoff is a user-role turn but not user input; it must never be promotable.
			session.agent.followUp({ role: "user", content: "target", attribution: "agent", timestamp: 2 });
			session.agent.followUp({
				role: "custom",
				customType: "ultrathink-notice",
				content: "target",
				attribution: "user",
				display: false,
				timestamp: 3,
			});
			const steering = structuredClone(session.agent.peekSteeringQueue());
			const followUp = structuredClone(session.agent.peekFollowUpQueue());

			expect(session.promoteQueuedMessage("target")).toBe(false);
			expect(session.promoteQueuedMessage("absent")).toBe(false);
			expect(session.agent.peekSteeringQueue()).toEqual(steering);
			expect(session.agent.peekFollowUpQueue()).toEqual(followUp);
		});

		it("matches raw and expanded template chips without expanding a queued prompt again", async () => {
			const { session } = await createSession(
				[{ content: ["initial"] }, { content: ["steered"] }],
				[{ name: "review", description: "Review", content: "Review $1", source: "(test)" }],
			);
			session.setSteeringMode("all");
			let promoted: boolean[] = [];
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await session.followUp("/review raw", undefined, { expandPromptTemplates: false });
				await session.followUp("/review expanded");
				await session.followUp("/review chip");
				promoted = [
					session.promoteQueuedMessage("/review raw"),
					session.promoteQueuedMessage("/review expanded"),
					session.promoteQueuedMessage("Review chip"),
				];
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toEqual([true, true, true]);
			expect(session.messages.filter(message => message.role === "user").map(message => message.content)).toEqual(
				["start", "/review raw", "Review expanded", "Review chip"].map(text => [{ type: "text", text }]),
			);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("promotes a queued file-based slash command by its raw invocation, then removes it from steering", async () => {
			const { session } = await createSession([]);
			session.setSlashCommands([{ name: "cmd", description: "Test", content: "Expanded $1", source: "(test)" }]);

			// #dispatchPrompt's slash-command rewrite only runs on prompt(); force
			// the busy-session queueing branch without a real turn.
			session.agent.state.isStreaming = true;
			try {
				const queued = await session.prompt("/cmd args", { streamingBehavior: "followUp" });
				expect(queued).toBe(true);
				expect(session.getQueuedMessages().followUp).toEqual(["Expanded args"]);

				// Promotion moves the same message object into the steering queue; its
				// raw-text record must follow so the caller can still remove it by the
				// exact "/cmd args" it originally submitted.
				expect(session.promoteQueuedMessage("/cmd args")).toBe(true);
				expect(session.getQueuedMessages()).toEqual({ steering: ["Expanded args"], followUp: [], liveSteered: 0 });

				expect(session.removeQueuedMessage("/cmd args", "steering")).toBe(true);
				expect(session.getQueuedMessages().steering).toEqual([]);
			} finally {
				session.agent.state.isStreaming = false;
			}
		});

		it("delivers each promoted companion group in one model turn in one-at-a-time mode", async () => {
			const { session, sessionManager, mock } = await createSession([
				{ content: ["initial"] },
				{ content: ["steered"] },
				{ content: ["custom prompt"] },
				{ content: ["followed up"] },
			]);
			session.setSteeringMode("one-at-a-time");
			session.setFollowUpMode("one-at-a-time");
			const companion: AgentMessage = {
				role: "custom",
				customType: "image-attachment-description",
				content: "The attached image contains a diagram.",
				attribution: "user",
				display: false,
				timestamp: 10,
			};
			const keywordNotice: AgentMessage = {
				...companion,
				customType: "ultrathink-notice",
				content: "Use extended reasoning for this request.",
				timestamp: 9,
			};
			const videoNotice: AgentMessage = {
				...companion,
				customType: "video-attachment",
				content: "Video source: /tmp/clip.mp4",
				timestamp: 8,
			};
			const image = {
				type: "image" as const,
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
			};
			const imagePrompt: AgentMessage = {
				role: "user",
				content: [image],
				attribution: "user",
				timestamp: 11,
			};
			const customPrompt: AgentMessage = {
				role: "custom",
				customType: COLLAB_PROMPT_TYPE,
				content: "Expanded guest request",
				attribution: "user",
				display: true,
				details: { from: "guest", __queueChipText: "/guest request", nested: { preserve: true } },
				timestamp: 12,
			};
			const otherCompanion: AgentMessage = { ...companion, content: "Other image description", timestamp: 13 };
			const otherPrompt: AgentMessage = { role: "user", content: "Other request", timestamp: 14 };
			let promoted: boolean[] = [];
			let injected = false;
			session.subscribe(event => {
				if (event.type !== "turn_end" || injected) return;
				injected = true;
				session.agent.replaceQueues(
					[],
					[videoNotice, keywordNotice, companion, imagePrompt, customPrompt, otherCompanion, otherPrompt],
				);
				promoted = [session.promoteQueuedMessage("[Image]"), session.promoteQueuedMessage("/guest request")];
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toEqual([true, true]);
			const delivered = session.messages.filter(message => message.role === "custom" || message.role === "user");
			expect(delivered.slice(1)).toEqual([
				videoNotice,
				keywordNotice,
				companion,
				{ ...imagePrompt, steering: true },
				customPrompt,
				otherCompanion,
				otherPrompt,
			]);
			expect(
				mock.calls[1].context.messages.some(
					message =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some(part => part.type === "image" && part.data === image.data),
				),
			).toBe(true);
			const firstSteeredContext = JSON.stringify(mock.calls[1].context.messages);
			expect(firstSteeredContext).toContain(companion.content as string);
			expect(firstSteeredContext).toContain(keywordNotice.content as string);
			expect(firstSteeredContext).toContain(videoNotice.content as string);
			expect(firstSteeredContext).not.toContain(customPrompt.content as string);
			expect(firstSteeredContext).not.toContain(otherPrompt.content as string);
			expect(JSON.stringify(mock.calls[2].context.messages)).toContain(customPrompt.content as string);
			expect(JSON.stringify(mock.calls[2].context.messages)).not.toContain(otherCompanion.content as string);
			expect(mock.calls).toHaveLength(4);
			expect(
				sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.customType === COLLAB_PROMPT_TYPE),
			).toMatchObject([
				{ content: customPrompt.content, details: { from: "guest", nested: { preserve: true } }, display: true },
			]);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("promotes a file-backed image prompt together with its hidden source-path notice", async () => {
			const { session } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
			let promoted = false;
			let steering: AgentMessage[] = [];
			let followUp: AgentMessage[] = [];
			let injected = false;
			session.agent.setOnBeforeYield(async () => {
				if (injected) return;
				injected = true;
				await session.followUp("Inspect [Image #1]", [PATH_PASTED_IMAGE]);
				promoted = session.promoteQueuedMessage("Inspect [Image #1]");
				steering = [...session.agent.peekSteeringQueue()];
				followUp = [...session.agent.peekFollowUpQueue()];
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toBe(true);
			expect(followUp).toEqual([]);
			expect(steering.map(message => (message.role === "custom" ? message.customType : message.role))).toEqual([
				"image-attachment",
				"user",
			]);
			expect(JSON.stringify(steering[0])).toContain(IMAGE_SOURCE_PATH);
		});

		it("enqueues live keyword companion groups synchronously during streaming in one-at-a-time mode", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			session.setSteeringMode("one-at-a-time");
			const image = {
				type: "image" as const,
				mimeType: "image/png",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
			};

			let steerPromise: Promise<boolean> | undefined;
			session.agent.setOnBeforeYield(async () => {
				if (steerPromise) return;
				steerPromise = session.prompt("review this ?ultrathink", {
					images: [image],
					streamingBehavior: "steer",
				});
			});

			await session.prompt("start");
			await steerPromise;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			const steeredContext = JSON.stringify(mock.calls[1].context.messages);
			expect(steeredContext).toContain("Multi-step reasoning");
			expect(steeredContext).toContain("review this ?ultrathink");
			// The early streaming branch queues before normalization runs; its
			// notice-only metadata must not be mistaken for prepared attachments,
			// or the attachment never reaches the model.
			expect(
				mock.calls[1].context.messages.some(
					message =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some(part => part.type === "text" && part.text.includes("review this")) &&
						message.content.some(part => part.type === "image"),
				),
			).toBe(true);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			const ultrathinkMessage = session.messages.find(
				message => message.role === "custom" && message.customType === "ultrathink-notice",
			);
			expect(ultrathinkMessage).toBeDefined();
		});

		it("promotes live keyword companion groups queued as follow-ups into steering atomically", async () => {
			const { session, mock } = await createSession([{ content: ["initial"] }, { content: ["steered"] }]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			session.setSteeringMode("one-at-a-time");

			let followUpPromise: Promise<boolean> | undefined;
			let promoted = false;
			session.agent.setOnBeforeYield(async () => {
				if (followUpPromise) return;
				followUpPromise = session.prompt("follow-up with ?ultrathink", {
					streamingBehavior: "followUp",
				});
				await followUpPromise;
				promoted = session.promoteQueuedMessage("follow-up with ?ultrathink");
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toBe(true);
			expect(mock.calls).toHaveLength(2);
			const steeredContext = JSON.stringify(mock.calls[1].context.messages);
			expect(steeredContext).toContain("Multi-step reasoning");
			expect(steeredContext).toContain("follow-up with ?ultrathink");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("wakes an idle follow-up and rejects a stale promotion without replaying it", async () => {
			const { session, mock } = await createSession([{ content: ["delivered"] }]);
			await session.followUp("wake me");
			expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: ["wake me"], liveSteered: 0 });
			const delivered = nextUserMessage(session, "wake me");

			expect(session.promoteQueuedMessage("wake me")).toBe(true);
			await delivered;
			await session.waitForIdle();

			expect(session.promoteQueuedMessage("wake me")).toBe(false);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(mock.calls).toHaveLength(1);
			expect(session.messages.filter(message => message.role === "user")).toHaveLength(1);
		});

		it("reports a promotion as one queue_update that never shows the message missing", async () => {
			const { session } = await createSession([{ content: ["delivered"] }]);
			await session.followUp("keep me visible");
			const updates: Array<{ steering: string[]; followUp: string[]; liveSteered: number }> = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "queue_update")
					updates.push({ steering: event.steering, followUp: event.followUp, liveSteered: event.liveSteered });
			});
			try {
				expect(session.promoteQueuedMessage("keep me visible")).toBe(true);
				// Synchronous snapshot: the idle drain has not dequeued it yet.
				expect(updates).toEqual([{ steering: ["keep me visible"], followUp: [], liveSteered: 0 }]);
			} finally {
				unsubscribe();
			}
			await session.waitForIdle();
		});

		for (const mode of ["immediate", "wait"] as const) {
			it(`honors ${mode} interruption when promoting during an interruptible tool`, async () => {
				const { session } = await createSession([
					{
						content: [
							{ type: "toolCall", id: "first", name: "pause", arguments: { value: "first" } },
							{ type: "toolCall", id: "second", name: "pause", arguments: { value: "second" } },
						],
					},
					{ content: ["steered"] },
				]);
				const started = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const interrupted = Promise.withResolvers<void>();
				const executed: string[] = [];
				const schema = type({ value: "string" });
				const tool: AgentTool<typeof schema> = {
					name: "pause",
					label: "Pause",
					description: "Wait for release",
					parameters: schema,
					concurrency: "exclusive",
					// "wait" mode spares only side-effecting work; interruptible
					// waits are cut short in either mode.
					interruptible: mode === "immediate",
					async execute(_id, params, signal) {
						executed.push(params.value);
						if (params.value === "first") {
							const onAbort = () => interrupted.resolve();
							signal?.addEventListener("abort", onAbort, { once: true });
							started.resolve();
							try {
								await Promise.race([release.promise, interrupted.promise]);
							} finally {
								signal?.removeEventListener("abort", onAbort);
							}
						}
						return { content: [{ type: "text", text: params.value }], details: {} };
					},
				};
				session.agent.setTools([tool]);
				session.setInterruptMode(mode);
				session.setSteeringMode("one-at-a-time");
				session.setFollowUpMode("one-at-a-time");
				const prompt = session.prompt("start");
				try {
					await withTimeout(started.promise, 2_000, "The first tool did not start");
					await session.followUp("change direction");
					expect(session.promoteQueuedMessage("change direction")).toBe(true);
					if (mode === "immediate")
						await withTimeout(interrupted.promise, 2_000, "Promotion did not wake the tool interrupt");
				} finally {
					release.resolve();
					await prompt;
				}
				await session.waitForIdle();

				expect(executed).toEqual(mode === "immediate" ? ["first"] : ["first", "second"]);
				expect(session.interruptMode).toBe(mode);
				expect(session.steeringMode).toBe("one-at-a-time");
				expect(session.followUpMode).toBe("one-at-a-time");
				expect(session.messages.filter(message => message.role === "user").map(message => message.content)).toEqual(
					["start", "change direction"].map(text => [{ type: "text", text }]),
				);
				expect(session.agent.hasQueuedMessages()).toBe(false);
			});
		}
	});

	describe("live-mode notice", () => {
		const NOTICE = "**Live mode started:**";
		function liveController(
			target: AgentSession,
			onEvent: (fire: (event: LiveServerEvent) => void) => void,
			teardown: {
				recorderStopped?: () => void;
				closed?: () => void;
				sent?: (message: LiveClientMessage) => void;
			} = {},
		) {
			return new LiveSessionController({
				session: target,
				liveModeNotice: () => true,
				extractAssistantText: () => "",
				callbacks: { onPhase() {}, onLevels() {}, onTranscript() {}, onTerminal() {} },
				createTransport: options => {
					onEvent(options.callbacks.onEvent);
					return {
						async connect() {},
						async send(message: LiveClientMessage) {
							teardown.sent?.(message);
						},
						async close() {
							teardown.closed?.();
						},
						async setMuted() {},
						pushAudio: () => true,
					};
				},
				createRecorder: () => ({ stop: () => teardown.recorderStopped?.() }),
			});
		}
		/** Resolves once the live-mode notice's receipt is accepted (queued, or appended when idle). */
		function noticeAccepted(target: AgentSession): Promise<void> {
			const original = target.sendCustomMessageWithReceipt.bind(target);
			const accepted = Promise.withResolvers<void>();
			vi.spyOn(target, "sendCustomMessageWithReceipt").mockImplementation((message, options) => {
				const receipt = original(message, options);
				const customType = typeof message === "string" ? undefined : message.customType;
				if (customType === "live-mode-notice")
					receipt.accepted.then(
						() => accepted.resolve(),
						() => {},
					);
				return receipt;
			});
			return accepted.promise;
		}
		const requestText = (mock: MockModel, index: number) => JSON.stringify(mock.calls[index]?.context.messages ?? []);
		const noticeCount = (text: string) => text.split(NOTICE).length - 1;

		it("tells the agent the call ended once the start notice is in its context", async () => {
			const { session, mock } = await createSession([{ content: ["hello back"] }]);
			const controller = liveController(session, () => {});
			await controller.start();
			// Idle, the notice is appended straight into context once accepted.
			for (let i = 0; i < 50 && !session.messages.some(message => message.role === "custom"); i++) {
				await Promise.resolve();
			}
			await controller.stop();
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(0);
			await session.prompt("hello");
			expect(mock.calls).toHaveLength(1);
			const request = requestText(mock, 0);
			expect(noticeCount(request)).toBe(1);
			expect(request).toContain("**Live mode ended:**");
		});

		it("sends neither notice when the call stops before the start notice was accepted", async () => {
			const { session, mock } = await createSession([{ content: ["hello back"] }]);
			const controller = liveController(session, () => {});
			await controller.start();
			await controller.stop();
			await session.waitForIdle();
			await session.prompt("hello");
			const request = requestText(mock, 0);
			expect(noticeCount(request)).toBe(0);
			expect(request).not.toContain("**Live mode ended:**");
		});

		it("withdraws a notice the agent never saw when the call ends during a run", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, mock } = await createSession([
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["working"] };
				},
				{ content: ["later"] },
			]);
			const run = session.prompt("existing task");
			await withTimeout(entered.promise, 2_000, "Provider was not called");
			const queued = noticeAccepted(session);
			const controller = liveController(session, () => {});
			await controller.start();
			// The notice is really queued for the next turn before the call ends.
			await withTimeout(queued, 2_000, "Notice was not queued");
			await controller.stop();
			release.resolve();
			await run;
			await session.waitForIdle();
			await session.prompt("anything else");
			const request = requestText(mock, mock.calls.length - 1);
			expect(noticeCount(request)).toBe(0);
			expect(request).not.toContain("**Live mode ended:**");
		});

		it("withdraws a notice a prompt reserved while still preparing its attachments", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, mock } = await createSession([
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["working"] };
				},
				{ content: ["read it"] },
			]);
			const run = session.prompt("existing task");
			await withTimeout(entered.promise, 2_000, "Provider was not called");
			const queued = noticeAccepted(session);
			const controller = liveController(session, () => {});
			await controller.start();
			await withTimeout(queued, 2_000, "Notice was not queued");
			release.resolve();
			await run;
			await session.waitForIdle();
			const file = path.join(tempDir, "attached.txt");
			fs.writeFileSync(file, "attached text");
			const preparing = Promise.withResolvers<void>();
			const attach = Promise.withResolvers<void>();
			const original = fileMentionsModule.generateFileMentionMessages;
			vi.spyOn(fileMentionsModule, "generateFileMentionMessages").mockImplementation(async (...args) => {
				preparing.resolve();
				await attach.promise;
				return original(...args);
			});
			const prompt = session.prompt(`look at @${file}`);
			await withTimeout(preparing.promise, 2_000, "Attachments were not prepared");
			await controller.stop();
			attach.resolve();
			await prompt;
			const request = requestText(mock, mock.calls.length - 1);
			expect(request).toContain("attached text");
			expect(noticeCount(request)).toBe(0);
			expect(request).not.toContain("**Live mode ended:**");
		});

		/** In the model's final request, every "started" is followed by an "ended". */
		function endsAfterStart(request: string): boolean {
			const started = request.lastIndexOf(NOTICE);
			return started < 0 || request.indexOf("**Live mode ended:**", started) > started;
		}

		it("announces the end when the hidden next-turn path took the notice before the call ended", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const hiddenEntered = Promise.withResolvers<void>();
			const hiddenRelease = Promise.withResolvers<void>();
			const { session, mock } = await createSession([
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["working"] };
				},
				async () => {
					hiddenEntered.resolve();
					await hiddenRelease.promise;
					return { content: ["noted"] };
				},
				{ content: ["later"] },
			]);
			const run = session.prompt("existing task");
			await withTimeout(entered.promise, 2_000, "Provider was not called");
			const queued = noticeAccepted(session);
			const controller = liveController(session, () => {});
			await controller.start();
			await withTimeout(queued, 2_000, "Notice was not queued");
			// A waking hidden next-turn message drains the queue, notice included, after the run.
			session.sendCustomMessage(
				{ customType: "test-wake", content: "wake up", display: false, attribution: "agent" },
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
			release.resolve();
			// The run awaits its post-prompt hidden turn, so stop while that turn is in flight.
			await withTimeout(hiddenEntered.promise, 2_000, "Hidden prompt did not run");
			expect(noticeCount(requestText(mock, 1))).toBe(1);
			try {
				await controller.stop();
			} finally {
				hiddenRelease.resolve();
			}
			await run;
			await session.waitForIdle();
			await session.prompt("anything else");
			const request = requestText(mock, mock.calls.length - 1);
			expect(noticeCount(request)).toBe(1);
			expect(request).toContain("**Live mode ended:**");
			expect(endsAfterStart(request)).toBe(true);
		});

		it("announces the end whenever the queued notice can no longer be withdrawn (simulated at the controller boundary)", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session } = await createSession([
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["working"] };
				},
			]);
			const run = session.prompt("existing task");
			await withTimeout(entered.promise, 2_000, "Provider was not called");
			const queued = noticeAccepted(session);
			const controller = liveController(session, () => {});
			await controller.start();
			await withTimeout(queued, 2_000, "Notice was not queued");
			// A prompt took the queued notice and committed (for example, while it waits behind an
			// autonomous run): it is neither queued, reserved nor in context yet.
			vi.spyOn(session, "withdrawNextTurnMessages").mockReturnValue(false);
			const sent = session.sendCustomMessageWithReceipt as unknown as { mock: { calls: Array<[unknown]> } };
			await controller.stop();
			release.resolve();
			await run;
			expect(
				sent.mock.calls.some(([message]) => (message as { customType?: string }).customType === "live-mode-ended"),
			).toBe(true);
		});

		it.each([
			["malformed", (file: string) => fs.writeFileSync(file, "{{#if}}")],
			["unreadable", (file: string) => fs.mkdirSync(file)],
		])("falls back to the bundled live notices and results for a %s override", async (_label, plant) => {
			const { session } = await createSession([{ content: ["hello back"] }]);
			vi.spyOn(session.sessionManager, "getCwd").mockReturnValue(tempDir);
			const dir = path.join(tempDir, ".omp", "builtin-prompts", "live");
			fs.mkdirSync(dir, { recursive: true });
			plant(path.join(dir, "backend-notice.md"));
			plant(path.join(dir, "delegation-result.md"));
			const sent: LiveClientMessage[] = [];
			let fire: ((event: LiveServerEvent) => void) | undefined;
			const controller = liveController(
				session,
				onEvent => {
					fire = onEvent;
				},
				{ sent: message => sent.push(message) },
			);
			await controller.start();
			for (let i = 0; i < 50 && !session.messages.some(message => message.role === "custom"); i++) {
				await Promise.resolve();
			}
			expect(JSON.stringify(session.messages)).toContain(NOTICE);
			fire?.({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id: "empty", content: [] },
			});
			for (let i = 0; i < 50 && !sent.some(message => message.type === "delegation.context.append"); i++) {
				await Promise.resolve();
			}
			expect(JSON.stringify(sent)).toContain("Nothing Delegated");
			await controller.stop();
		});

		it("tears the call down even when the end notice override cannot be read", async () => {
			const { session } = await createSession([{ content: ["hello back"] }]);
			vi.spyOn(session.sessionManager, "getCwd").mockReturnValue(tempDir);
			// A directory where the override file should be: reading it throws EISDIR.
			fs.mkdirSync(path.join(tempDir, ".omp", "builtin-prompts", "live", "backend-notice-ended.md"), {
				recursive: true,
			});
			let recorderStopped = 0;
			let closed = 0;
			const controller = liveController(session, () => {}, {
				recorderStopped: () => recorderStopped++,
				closed: () => closed++,
			});
			await controller.start();
			for (let i = 0; i < 50 && !session.messages.some(message => message.role === "custom"); i++) {
				await Promise.resolve();
			}
			expect(session.messages.some(message => message.role === "custom")).toBe(true);
			await controller.stop();
			await controller.stop();
			expect(recorderStopped).toBe(1);
			expect(closed).toBe(1);
		});

		it("reaches the model with the first handoff steered into a run that began before the call", async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { session, mock } = await createSession([
				async () => {
					entered.resolve();
					await release.promise;
					return { content: ["working"] };
				},
				{ content: ["handled"] },
				{ content: ["later"] },
			]);
			const run = session.prompt("existing task");
			let fire: ((event: LiveServerEvent) => void) | undefined;
			const accepted = Promise.withResolvers<void>();
			const controller = new LiveSessionController({
				session,
				liveModeNotice: () => true,
				extractAssistantText: () => "",
				callbacks: {
					onPhase() {},
					onLevels() {},
					onTranscript() {},
					onTerminal() {},
					onSpeechSent: () => accepted.resolve(),
				},
				createTransport: options => {
					fire = options.callbacks.onEvent;
					return {
						async connect() {},
						async send() {},
						async close() {},
						async setMuted() {},
						pushAudio: () => true,
					};
				},
				createRecorder: () => ({ stop() {} }),
			});
			try {
				await withTimeout(entered.promise, 2_000, "Provider was not called");
				await controller.start();
				expect(mock.calls).toHaveLength(1);
				fire?.({ type: "turn.done", turn: { role: "user", transcript: "fix the cache" } });
				fire?.({
					type: "delegation.created",
					item: { type: "delegation", target: "client", id: "first", content: [] },
				});
				await withTimeout(accepted.promise, 2_000, "Handoff was not accepted");
				release.resolve();
				await run;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(2);
				const handoffRequest = requestText(mock, 1);
				expect(handoffRequest).toContain("realtime_delegation");
				expect(noticeCount(handoffRequest)).toBeGreaterThanOrEqual(1);
				await session.prompt("anything else");
				expect(noticeCount(requestText(mock, 2))).toBeGreaterThanOrEqual(1);
			} finally {
				release.resolve();
				await controller.stop();
				await session.waitForIdle();
			}
		});
	});
});
