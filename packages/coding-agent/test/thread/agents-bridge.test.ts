import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { setIrcRelayToMainTranscript } from "../../src/irc/policy";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm, type CustomMessage } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { collectIrcPeerRoster } from "../../src/task/executor";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { AgentsProbe, AgentsProbeGlobals } from "../fixtures/agents-bridge-worker";

const cleanups: Array<() => unknown> = [];

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	setIrcRelayToMainTranscript(true);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	setIrcRelayToMainTranscript(true);
});

async function startWorker(): Promise<{ worker: SubagentWorker; probe: AgentsProbe }> {
	const probe = Promise.withResolvers<AgentsProbe>();
	const probeService: ThreadService = {
		name: "agents-probe",
		globals: (): AgentsProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/agents-bridge-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return { worker, probe: await probe.promise };
}

/**
 * Poll a condition fed by another thread (mirror patches, worker-side state).
 * There is no in-process clock to fake across a real worker; this waits on the
 * condition itself, never a guessed duration.
 */
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await Bun.sleep(10);
	}
}

function liveRef(id: string): AgentRef {
	const ref = AgentRegistry.global().get(id);
	if (!ref) throw new Error(`no ref ${id}`);
	return ref;
}

function mirrorOf(session: AgentSessionHandle | null | undefined): RemoteAgentSession {
	if (!(session instanceof RemoteAgentSession)) throw new Error("expected a worker session mirror");
	return session;
}

async function mainSession(id: string): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
	});
	cleanups.push(async () => {
		await session.dispose();
		authStorage.close();
	});
	return session;
}

describe("agent bridging across subagent workers", () => {
	it("reads a watched transcript's current path from a worker after moving", async () => {
		const directory = TempDir.createSync("@omp-worker-transcript-watch-");
		cleanups.push(() => directory.remove());
		const { probe } = await startWorker();
		const rootSource = directory.join("before.jsonl");
		const rootDestination = directory.join("after.jsonl");
		const source = directory.join("before", "child.jsonl");
		const destination = directory.join("after", "child.jsonl");
		await Bun.write(source, '{"type":"session"}\n');
		expect(
			await probe.readWatchedTranscript(source, async () => {
				await fs.rename(directory.join("before"), directory.join("after"));
				AgentRegistry.global().rebaseSessionFiles(rootSource, rootDestination, [[source, destination]], true);
			}),
		).toEqual([source, destination]);
	});

	it("mirrors a real worker-homed AgentSession on main: streaming, run state, events, messages", async () => {
		const { worker, probe } = await startWorker();
		const key = await probe.open("W1", { gated: true });
		const ref = liveRef("W1");
		const remote = mirrorOf(ref.session);
		expect(remote.instanceKey).toBe(key);
		expect(remote.home).toBe(worker.threadId);
		expect(key.startsWith(`${worker.threadId}:`)).toBe(true);
		expect(worker.load).toBe(1);

		const runStates: string[] = [];
		remote.subscribeRunState(state => runStates.push(state));
		const events: string[] = [];
		remote.subscribe(event => events.push(event.type));

		const prompting = remote.prompt("hello from main");
		await waitFor(() => remote.isStreaming && ref.status === "running");
		expect(remote.runStartedAt).toBeNumber();

		await probe.openGate();
		expect(await prompting).toBe(true);
		await waitFor(() => !remote.isStreaming && ref.status === "idle");
		const roles = remote.messages.map(message => message.role);
		expect(roles).toContain("user");
		expect(roles).toContain("assistant");
		expect(remote.agent.state.messages).toBe(remote.messages);
		expect(remote.getSessionStats().assistantMessages).toBeGreaterThan(0);
		expect(runStates).toEqual(["running", "idle"]);
		expect(events).toContain("agent_end");
	});

	it("republishes the message mirror after a history rewrite that keeps both endpoints", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);
		await probe.prompt("W1", "first");
		await probe.prompt("W1", "second");
		await waitFor(() => remote.messages.length >= 4);

		// Pruning rebuilds the runtime history with new interior content but the same first/last objects.
		await probe.rewriteInterior("W1", "pruned");
		await probe.prompt("W1", "third");

		await waitFor(() => remote.messages.length >= 6);
		const interior = remote.messages[1];
		expect(interior?.role === "assistant" ? interior.content : undefined).toEqual([{ type: "text", text: "pruned" }]);
	});

	it("fails a worker's registry CAS against a stale main ref generation", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const before = await probe.grab("W1");
		const registry = AgentRegistry.global();
		const replaced = registry.register({
			id: "W1",
			displayName: "W1",
			kind: "sub",
			session: liveRef("W1").session,
			status: "idle",
		});
		expect(replaced.generation).not.toBe(before);

		expect(await probe.cas("W1", "running")).toEqual({ grabbed: false, fresh: true, canonical: true });
		expect(registry.get("W1")?.status).toBe("running");
		expect(await probe.manages()).toBe(true);
	});

	it("keeps late worker activity out of a same-id replacement's peer roster entry", async () => {
		const { probe } = await startWorker();
		const registry = AgentRegistry.global();
		const runs: Promise<boolean>[] = [];
		const openRun = async () => {
			const key = await probe.open("W1", { gated: true, monitored: true });
			const ref = liveRef("W1");
			const remote = mirrorOf(ref.session);
			runs.push(remote.prompt("Inspect the task"));
			await waitFor(() => ref.status === "running" && remote.isStreaming);
			return key;
		};
		const activity = () => collectIrcPeerRoster(registry, "Main").peers.find(peer => peer.id === "W1")?.activity;
		try {
			const old = await openRun();
			await probe.toolCall(old, "grep");
			expect(activity()).toBe("running grep");
			const current = await openRun();
			await probe.toolCall(current, "read");
			expect(activity()).toBe("running read");
			const lastActivity = liveRef("W1").lastActivity;

			// Tool start flushes progress at once (no 150ms coalescing), so the worker sends
			// the tool's heartbeat and then the probe reply on the same port.
			await probe.toolCall(old, "bash");
			expect(activity()).toBe("running read");
			expect(liveRef("W1").lastActivity).toBe(lastActivity);
		} finally {
			await probe.openGate();
			await Promise.all(runs);
		}
	});

	it("lets a worker read a main-homed session through one canonical peer handle", async () => {
		const { probe } = await startWorker();
		const main = await mainSession("Main");
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: main,
			status: "running",
		});

		const report = await probe.peer("Main");
		expect(report).toEqual({
			isPeer: true,
			key: main.instanceKey,
			isStreaming: false,
			messageCount: 0,
			sessionFile: undefined,
			canonical: true,
			casBySession: true,
		});
		expect(liveRef("Main").status).toBe("idle");

		await probe.peerSubscribe("Main");
		expect(await probe.peerPrompt("Main", "hello from a worker")).toEqual({ accepted: true });
		expect(main.messages.map(message => message.role)).toContain("assistant");
		await waitFor(async () => {
			const seen = await probe.peerSeen();
			return seen.events.includes("agent_end") && seen.runStates.includes("idle");
		});
		expect((await probe.peerSeen()).runStates).toEqual(["running", "idle"]);
	});

	it("delivers an IRC message from main into a worker-homed session", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);

		const receipt = await IrcBus.global().send({ from: "Main", to: "W1", body: "ping from main" });
		expect(["injected", "woken"]).toContain(receipt.outcome);
		await waitFor(async () => (await probe.localCustomTypes("W1")).includes("irc:incoming"));
		await waitFor(() =>
			remote.messages.some(message => message.role === "custom" && message.customType === "irc:incoming"),
		);
	});

	it("lets a worker agent granted only irc create and message a host-owned group", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", { ircOnly: true });
		await probe.open("W2", {});
		expect(await probe.ircTools("W1")).toEqual(["irc"]);
		expect((await probe.irc("W1", { op: "create", group: "review", members: ["W1", "W2"] })).isError).toBe(false);
		expect((await IrcBus.global().group("W2", { op: "members", group: "review" })).text).toContain("W1, W2");
		const send = await probe.irc("W1", { op: "send", group: "review", message: "Ready for review." });
		expect(send.isError).toBe(false);
		const sibling = mirrorOf(liveRef("W2").session);
		await waitFor(() =>
			sibling.messages.some(
				message =>
					message.role === "custom" &&
					message.customType === "irc:incoming" &&
					Reflect.get(message.details ?? {}, "message") ===
						"W1 sent this to group review, which you are part of.\n\nReady for review.",
			),
		);
	});

	it("broadcasts from a worker to its sibling and root without duplicate root cards or reply debt", async () => {
		const root = await mainSession("Root");
		AgentRegistry.global().register({
			id: "Root",
			displayName: "Root",
			kind: "main",
			session: root,
			status: "idle",
		});
		const cards: CustomMessage[] = [];
		cleanups.push(
			root.subscribe(event => {
				if (event.type === "irc_message") cards.push(event.message);
			}),
		);
		const { probe } = await startWorker();
		await probe.open("W1", { parentId: "Root" });
		await probe.open("W2", { parentId: "Root" });
		const sibling = mirrorOf(liveRef("W2").session);

		const result = await probe.send("W1", {
			to: "all",
			message: "shared worker update",
			replyTo: "earlier-message",
		});
		expect(result.isError).toBe(false);
		expect(result.details?.receipts?.map(receipt => receipt.to).sort()).toEqual(["Root", "W2"]);
		await waitFor(() =>
			sibling.messages.some(message => message.role === "custom" && message.customType === "irc:incoming"),
		);
		const incoming = sibling.messages.find(
			message => message.role === "custom" && message.customType === "irc:incoming",
		);
		expect(incoming?.role === "custom" ? incoming.details : undefined).toMatchObject({
			from: "W1",
			message: "shared worker update",
			replyTo: "earlier-message",
			broadcast: true,
		});
		expect(cards.map(message => ({ type: message.customType, details: message.details }))).toEqual([
			{
				type: "irc:incoming",
				details: expect.objectContaining({
					from: "W1",
					message: "shared worker update",
					replyTo: "earlier-message",
					broadcast: true,
				}),
			},
		]);
		const bus = IrcBus.global();
		if (!(bus instanceof IrcBus)) throw new Error("expected the main IRC bus");
		expect(
			bus
				.history({ rootId: "Root", sessionId: root.sessionManager.getSessionId() })
				.map(entry => [entry.message.to, entry.message.replyTo, entry.message.broadcast, entry.broadcast])
				.sort(),
		).toEqual([
			["Root", "earlier-message", true, true],
			["W2", "earlier-message", true, true],
		]);
		expect(bus.unansweredSends("W1", 0)).toEqual([]);
	});

	it("detaches refs and rejects in-flight commands when the worker dies", async () => {
		const { worker, probe } = await startWorker();
		await probe.open("Parked", { sessionFile: "/tmp/agents-bridge-parked.jsonl", gated: true });
		await probe.open("Lost", {});
		await probe.adopt("Parked");
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("Parked"));
		const parked = liveRef("Parked");
		const lost = liveRef("Lost");
		const remote = mirrorOf(parked.session);

		const pending = remote.prompt("never answered");
		await waitFor(() => remote.isStreaming);
		worker.terminate("killed by test");

		await expect(pending).rejects.toThrow(worker.threadId);
		expect(remote.closed).toBe(true);
		expect(parked.session).toBeNull();
		expect(parked.status).toBe("parked");
		expect(lost.session).toBeNull();
		expect(lost.status).toBe("aborted");
		// The adoption (and its release hook) survives; only the dead worker's warm reviver is gone.
		expect(lifecycle.has("Parked")).toBe(true);
		await expect(lifecycle.ensureLive("Parked")).rejects.toThrow("no reviver registered");
		await expect(remote.prompt("again")).rejects.toThrow(worker.threadId);
		await remote.dispose();
	});

	it("parks a worker-homed session and warm-revives it through the worker's reviver", async () => {
		const { worker, probe } = await startWorker();
		const key = await probe.open("W1", { sessionFile: "/tmp/agents-bridge-revive.jsonl" });
		await probe.adopt("W1");
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("W1"));
		const ref = liveRef("W1");
		const first = mirrorOf(ref.session);

		await lifecycle.park("W1");
		expect(ref.status).toBe("parked");
		expect(ref.session).toBeNull();
		expect(first.closed).toBe(true);
		expect(await probe.disposed(key)).toBe(true);

		const revived = mirrorOf(await lifecycle.ensureLive("W1"));
		expect(revived).not.toBe(first);
		expect(revived.instanceKey.startsWith(`${worker.threadId}:`)).toBe(true);
		expect(liveRef("W1").session).toBe(revived);
		expect(liveRef("W1").status).toBe("idle");
		expect(worker.load).toBe(1);
	});
});
