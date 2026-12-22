/**
 * Contract: when delivering the messages typed during compaction fails, the batch goes back to
 * the compaction queue and the messages that flush queued leave the session queue. Messages other
 * sources queued in the session (an extension's prompt, for example) stay queued whether they
 * arrived before the flush, while it was delivering, or after it finished; they are never
 * discarded with the failed batch.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, mock, vi } from "bun:test";
import { Agent, AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { initTheme } from "../src/ui/theme/service";

const typed = (...texts: string[]): CompactionQueuedMessage[] => texts.map(text => ({ text, mode: "steer" }));
const fromExtension = (live: AgentSession) => live.sendUserMessage("from the extension", { deliverAs: "followUp" });

describe("flushCompactionQueue failure", () => {
	let tempDir: TempDir;
	let session: AgentSession | undefined;
	let running: Promise<boolean> | undefined;
	const authStorages: AuthStorage[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-compaction-flush-failure-");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			await session?.abort();
			await running?.catch(() => {});
			await session?.dispose();
		} finally {
			session = undefined;
			running = undefined;
			for (const authStorage of authStorages.splice(0)) authStorage.close();
		}
	});

	afterAll(async () => {
		await tempDir?.remove();
	});

	/** A session whose first turn is still streaming (a 60 s mock delay the abort cancels). */
	async function startStreamingSession(options?: {
		registerLitCommand?: boolean;
		promptTemplates?: PromptTemplate[];
	}): Promise<AgentSession> {
		const started = Promise.withResolvers<void>();
		const model = createMockModel({
			responses: [
				() => {
					started.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			convertToLlm,
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: model.stream,
		});
		const authStorage = await AuthStorage.create(":memory:");
		authStorages.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		const sessionManager = SessionManager.inMemory();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		let extensionRunner: ExtensionRunner | undefined;
		if (options?.registerLitCommand) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.registerCommand("litcmd", { description: "test", handler: async () => {} });
				},
				process.cwd(),
				new EventBus(),
				runtime,
				"literal-admission-test",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, modelRegistry);
		}
		const live = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry,
			promptTemplates: options?.promptTemplates ?? [],
			extensionRunner,
		});
		session = live;
		running = live.prompt("first task");
		await started.promise;
		return live;
	}

	function flushContext(
		live: AgentSession,
		queue: CompactionQueuedMessage[],
		showError: (message: string) => void = () => {},
		skillCommands = new Map<string, Skill>(),
	) {
		return createInteractiveModeContext({
			session: live,
			compactionQueuedMessages: [...queue],
			skillCommands,
			fileSlashCommands: new Set<string>(),
			isKnownSlashCommand: () => false,
			recordLocalSubmission: () => () => {},
			withLocalSubmission: async <T>(_text: string, fn: () => Promise<T>) => fn(),
			showError,
		});
	}

	/** The `n`th steer throws; the others deliver after running `before`. */
	function failNthSteer(live: AgentSession, n: number, before?: () => Promise<void>) {
		const steer = live.steer.bind(live);
		let steers = 0;
		vi.spyOn(live, "steer").mockImplementation(async (text, images, options) => {
			if (++steers === n) throw new Error("delivery failed");
			await before?.();
			return steer(text, images, options);
		});
	}

	function failPrompt(live: AgentSession) {
		vi.spyOn(live, "prompt").mockImplementation(async () => {
			throw new Error("No API key found");
		});
	}

	/** Steers block until `release` resolves, then deliver. */
	function gateSteer(live: AgentSession) {
		const steer = live.steer.bind(live);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(live, "steer").mockImplementation(async (text, images, options) => {
			started.resolve();
			await release.promise;
			return steer(text, images, options);
		});
		return { started: started.promise, release: () => release.resolve() };
	}

	function expectQueues(live: AgentSession, steering: string[], followUp: string[]) {
		expect(live.getQueuedMessages()).toMatchObject({ steering, followUp });
	}

	it.each([
		["queued before the flush", false],
		["queued while the flush was delivering", true],
	])("keeps an extension prompt %s when a later delivery fails", async (_label, during) => {
		const live = await startStreamingSession();
		if (!during) await fromExtension(live);
		failNthSteer(live, 2, during ? () => fromExtension(live) : undefined);
		const queue = typed("typed one", "typed two");
		const ctx = flushContext(live, queue);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });

		// The failed batch is held for retry; the flush takes back only what it queued itself.
		expect(ctx.compactionQueuedMessages).toEqual(queue);
		expectQueues(live, [], ["from the extension"]);
	});

	it("keeps messages queued after the flush returned when its first prompt fails later", async () => {
		const live = await startStreamingSession();
		// The first typed prompt is fire-and-forget; its setup fails only after the flush returns.
		const setupFails = Promise.withResolvers<void>();
		const prompted = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async () => {
			prompted.resolve();
			await setupFails.promise;
			throw new Error("No API key found");
		});
		const queue = typed("typed first", "typed second");
		// The restore reports the failure last, once the queues are settled.
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, queue, () => reported.resolve());

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await prompted.promise;
		expect(live.getQueuedMessages().steering).toEqual(["typed second"]);

		await live.sendUserMessage("queued afterwards", { deliverAs: "followUp" });
		setupFails.resolve();
		await reported.promise;
		expect(ctx.compactionQueuedMessages).toEqual(queue);
		// The flush took back its own delivered message, not the one queued after it.
		expectQueues(live, [], ["queued afterwards"]);
	});

	it("stops delivering and takes back the rest when the first prompt fails mid-delivery", async () => {
		const live = await startStreamingSession();
		failPrompt(live);
		const gate = gateSteer(live);
		const queue = typed("typed first", "typed second", "typed third");
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, queue, () => reported.resolve());

		const flushing = new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await gate.started;
		await reported.promise;
		// An extension queues its own prompt in the window before the rest delivery finishes.
		await fromExtension(live);
		gate.release();
		await flushing;

		// The batch is back in the compaction queue once, and none of it stays in the session queue.
		expect(ctx.compactionQueuedMessages).toEqual(queue);
		expectQueues(live, [], ["from the extension"]);
	});

	it("does not send an already-sent first prompt again when a later message fails", async () => {
		const live = await startStreamingSession();
		// The first typed prompt is queued into the running turn; only then does the next message fail.
		vi.spyOn(live, "steer").mockImplementation(async () => {
			while (!live.getQueuedMessages().steering.includes("typed first")) await Bun.sleep(1);
			throw new Error("delivery failed");
		});
		const queue = typed("typed first", "typed second");
		const ctx = flushContext(live, queue);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });

		expect(live.getQueuedMessages().steering).toEqual(["typed first"]);
		expect(ctx.compactionQueuedMessages).toEqual([queue[1]]);
	});

	it("puts the first prompt back when it fails after a later message's failure left it out", async () => {
		const live = await startStreamingSession();
		const setupFails = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async (_text, options) => {
			options?.onPromptAdmitted?.();
			await setupFails.promise;
			throw new Error("No API key found");
		});
		failNthSteer(live, 1);
		const queue = typed("typed first", "typed second");
		let reports = 0;
		const secondReport = Promise.withResolvers<void>();
		const ctx = flushContext(live, queue, () => {
			if (++reports === 2) secondReport.resolve();
		});

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(ctx.compactionQueuedMessages).toEqual([queue[1]]);

		setupFails.resolve();
		await secondReport.promise;
		// Nothing is lost: the failed first prompt returns ahead of the message after it.
		expect(ctx.compactionQueuedMessages).toEqual(queue);
	});

	it("puts a skill first prompt back when the session drops it after a later message's failure left it out", async () => {
		const live = await startStreamingSession();
		const skillPath = tempDir.join("ship.md");
		await Bun.write(skillPath, "---\nname: ship\n---\nShip it.\n");
		const skills = new Map<string, Skill>([
			[
				"skill:ship",
				{ name: "ship", description: "", filePath: skillPath, baseDir: tempDir.path(), source: "test" },
			],
		]);
		// The skill prompt is admitted, then dropped before it is sent (as a usage preflight or cost
		// cap denial does): it resolves `false` instead of rejecting.
		const dropped = Promise.withResolvers<void>();
		const promptCustomMessage = vi
			.spyOn(live, "promptCustomMessage")
			.mockImplementation(async (_message, options) => {
				options?.onPromptAdmitted?.();
				await dropped.promise;
				return false;
			});
		failNthSteer(live, 1);
		const queue = typed("/skill:ship now", "typed second");
		const ctx = flushContext(live, queue, undefined, skills);

		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(ctx.compactionQueuedMessages).toEqual([queue[1]]);

		dropped.resolve();
		// The flush reacts to the dispatch result before this await resumes.
		await promptCustomMessage.mock.results[0]?.value;
		expect(ctx.compactionQueuedMessages).toEqual(queue);
	});

	it("fires a later held message's dispatch after a soft first-prompt admission failure", async () => {
		const live = await startStreamingSession();
		vi.spyOn(live, "prompt").mockResolvedValue(true);
		const secondDispatched = vi.fn();
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer" },
			{ text: "typed second", mode: "steer", onDispatched: secondDispatched },
		];
		const ctx = flushContext(live, typed, () => {});
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await Bun.sleep(1);
		expect(secondDispatched).toHaveBeenCalledTimes(1);
		await live.abort();
		await running?.catch(() => {});
	});

	it("never fires a later held message's dispatch when the first prompt rejects late", async () => {
		const live = await startStreamingSession();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async (_text, options) => {
			options?.onPromptQueued?.([]);
			options?.onPromptAdmitted?.();
			options?.onPromptDispatched?.();
			await gate.promise;
			throw new Error("late failure");
		});
		const secondDispatched = vi.fn();
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer" },
			{ text: "typed second", mode: "steer", onDispatched: secondDispatched },
		];
		const reported = Promise.withResolvers<void>();
		const ctx = flushContext(live, typed, () => reported.resolve());
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(secondDispatched).not.toHaveBeenCalled();
		gate.resolve();
		await reported.promise;
		expect(secondDispatched).not.toHaveBeenCalled();
		expect(ctx.compactionQueuedMessages.map(m => m.text)).toContain("typed second");
		await live.abort();
		await running?.catch(() => {});
	});
	it("never fires a later held message's dispatch after the operator dequeues it before the first prompt settles", async () => {
		const live = await startStreamingSession();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async (_text, options) => {
			options?.onPromptQueued?.([]);
			options?.onPromptAdmitted?.();
			options?.onPromptDispatched?.();
			await gate.promise;
			return true;
		});
		const secondDispatched = vi.fn();
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer" },
			{ text: "typed second", mode: "steer", onDispatched: secondDispatched },
		];
		const ctx = flushContext(live, typed, () => {});
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(live.getQueuedMessages().steering).toEqual(["typed second"]);
		// Operator takes the queued message back before the first prompt settles.
		live.clearQueue();
		gate.resolve();
		await Bun.sleep(1);
		expect(secondDispatched).not.toHaveBeenCalled();
		await live.abort();
		await running?.catch(() => {});
	});
	it("never fires a queued first held prompt's dispatch after the operator removes it during later delivery", async () => {
		const live = await startStreamingSession();
		const firstQueuedMessage = {
			role: "user",
			content: [{ type: "text", text: "typed first" }],
			attribution: "user",
			timestamp: Date.now(),
		} as never;
		live.agent.steer(firstQueuedMessage);
		const firstGate = Promise.withResolvers<void>();
		vi.spyOn(live, "prompt").mockImplementation(async (_text, options) => {
			options?.onPromptQueued?.([firstQueuedMessage]);
			options?.onPromptAdmitted?.();
			options?.onPromptDispatched?.();
			await firstGate.promise;
			return true;
		});
		const steer = live.steer.bind(live);
		const secondEntered = Promise.withResolvers<void>();
		const secondGate = Promise.withResolvers<void>();
		vi.spyOn(live, "steer").mockImplementationOnce(async (text, images, options) => {
			secondEntered.resolve();
			await secondGate.promise;
			return steer(text, images, options);
		});
		const firstDispatched = vi.fn();
		const typed: CompactionQueuedMessage[] = [
			{ text: "typed first", mode: "steer", onDispatched: firstDispatched },
			{ text: "typed second", mode: "steer" },
		];
		const ctx = flushContext(live, typed, () => {});
		const flushing = new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		await secondEntered.promise;
		live.clearQueue();
		secondGate.resolve();
		await flushing;
		firstGate.resolve();
		await Bun.sleep(1);
		expect(firstDispatched).not.toHaveBeenCalled();
		await live.abort();
		await running?.catch(() => {});
	});
	it("delivers a literal queue payload /quit as prompt text without invoking shutdown", async () => {
		const live = await startStreamingSession();
		const shutdown = vi.fn(async () => {});
		const typed: CompactionQueuedMessage[] = [{ text: "/quit", mode: "followUp", literalPayload: true }];
		const ctx = flushContext(live, typed, () => {});
		ctx.shutdown = shutdown;
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: true });
		expect(shutdown).not.toHaveBeenCalled();
		expect(live.getQueuedMessages().followUp).toEqual(["/quit"]);
		await live.abort();
		await running?.catch(() => {});
	});
	it("admits literal held rest items without template expansion or extension-command rejection", async () => {
		const live = await startStreamingSession({
			promptTemplates: [{ name: "greet", description: "t", content: "EXPANDED TEMPLATE", source: "test" }],
			registerLitCommand: true,
		});
		// Normal admission retains its behavior.
		await expect(live.followUp("/litcmd normal")).rejects.toThrow("cannot be queued");
		await live.followUp("/prompts:greet");
		expect(live.getQueuedMessages().followUp.join(" ")).toContain("EXPANDED TEMPLATE");
		live.clearQueue();

		const typed: CompactionQueuedMessage[] = [
			{ text: "first", mode: "steer" },
			{ text: "/prompts:greet", mode: "followUp", literalPayload: true },
			{ text: "/litcmd hello", mode: "steer", literalPayload: true },
		];
		const ctx = flushContext(live, typed, () => {});
		await new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
		expect(live.getQueuedMessages().followUp).toEqual(["/prompts:greet"]);
		expect(live.getQueuedMessages().steering).toContain("/litcmd hello");
		await live.abort();
		await running?.catch(() => {});
	});
});

// While the agent streams, a flush must deliver through the session steer/follow-up
// queues (which Alt+Up and the post-stream drain consult) instead of stranding a
// busy-rejected message in compactionQueuedMessages, and its local-submission
// bookkeeping must be undone whenever delivery rejects.
describe("flushCompactionQueue delivery against a streaming session", () => {
	beforeAll(() => {
		initTheme();
	});

	type PromptOpts = { streamingBehavior?: "steer" | "followUp" } | undefined;
	const fail = () =>
		mock(async () => {
			throw new Error("delivery failed");
		});

	function makeFakeFlushContext(text: string, mode: CompactionQueuedMessage["mode"] = "steer") {
		const steering: { text: string }[] = [];
		const followUp: { text: string }[] = [];
		const session = {
			isStreaming: true,
			isCompacting: false,
			extensionRunner: undefined,
			customCommands: [],
			getQueuedMessages: () => ({ steering: steering.map(e => e.text), followUp: followUp.map(e => e.text) }),
			dropQueuedMessages: (messages: Iterable<object>) => {
				const dropped = new Set(messages);
				for (const queue of [steering, followUp]) {
					queue.splice(0, queue.length, ...queue.filter(entry => !dropped.has(entry)));
				}
			},
			// Mirrors the real session: busy without streamingBehavior throws AgentBusyError.
			prompt: mock(async (text: string, opts?: PromptOpts): Promise<void> => {
				if (!opts?.streamingBehavior) throw new AgentBusyError();
				(opts.streamingBehavior === "followUp" ? followUp : steering).push({ text });
			}),
			steer: mock(async (text: string) => void steering.push({ text })),
			followUp: mock(async (text: string) => void followUp.push({ text })),
		};
		const signatures = new Set<string>();
		const ctx = {
			session,
			compactionQueuedMessages: [{ text, mode }],
			pendingMessagesContainer: { clear: () => {}, addChild: () => {}, removeChild: () => {} },
			editor: { addToHistory: () => {}, setText: () => {}, getText: () => "" },
			keybindings: { getKeys: () => ["alt+up"] },
			fileSlashCommands: new Set<string>(),
			locallySubmittedUserSignatures: signatures,
			isKnownSlashCommand: (t: string) => t.startsWith("/"),
			recordLocalSubmission(t: string, imageCount = 0) {
				const sig = `${t}\u0000${imageCount}`;
				signatures.add(sig);
				return () => signatures.delete(sig);
			},
			async withLocalSubmission<T>(t: string, fn: () => Promise<T>): Promise<T> {
				const dispose = ctx.recordLocalSubmission(t);
				try {
					return await fn();
				} catch (err) {
					dispose();
					throw err;
				}
			},
			updatePendingMessagesDisplay: () => {},
			showError: () => {},
			showStatus: () => {},
		};
		const flush = async (willRetry: boolean) => {
			await new UiHelpers(ctx as unknown as InteractiveModeContext).flushCompactionQueue({ willRetry });
			// Let the fire-and-forget prompt's .catch run.
			await Bun.sleep(0);
		};
		return { ctx, session, steering, signed: () => signatures.has(`${text}\u00000`), flush };
	}

	it("AgentBusyError on flush leaves the steer message in the session queue (submittable on next turn)", async () => {
		const { ctx, steering, flush } = makeFakeFlushContext("address review feedback");
		await flush(false);
		// Alt+Up and the post-stream drain consult the steering queue; it must not stay stranded.
		expect(steering).toEqual([{ text: "address review feedback" }]);
		expect(ctx.compactionQueuedMessages).toEqual([]);
	});

	it("marks flushed compaction messages as local submissions before delivery", async () => {
		const { session, signed, flush } = makeFakeFlushContext("draft-safe queued message");
		session.isStreaming = false;
		session.prompt = mock(async () => {});
		await flush(false);
		expect(signed()).toBe(true);
	});

	it("removes the local-submission signature when willRetry delivery rejects", async () => {
		const { ctx, session, signed, flush } = makeFakeFlushContext("willRetry boom", "followUp");
		session.followUp = fail();
		await flush(true);
		expect(signed()).toBe(false);
		expect(ctx.compactionQueuedMessages).toEqual([{ text: "willRetry boom", mode: "followUp" }]);
	});

	it("removes the local-submission signature when the fire-and-forget firstPrompt rejects", async () => {
		const { session, signed, flush } = makeFakeFlushContext("fire and forget");
		session.prompt = fail();
		await flush(false);
		expect(signed()).toBe(false);
	});
});
