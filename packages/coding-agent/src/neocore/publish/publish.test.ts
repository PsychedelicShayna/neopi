import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createConnection, createServer, type Socket } from "node:net";
import { Agent, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@oh-my-pi/pi-ai";
import {
	clearStreamingPartialJson,
	getStreamingPartialJson,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type } from "@oh-my-pi/omptype";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import type { ExtensionUIContext } from "../../extensibility/extensions/types";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "../../modes/controllers/tool-args-reveal";
import { AgentSession } from "../../session/agent-session";
import type { AgentSessionEvent } from "../../session/agent-session-events";
import { AuthStorage, SqliteAuthCredentialStore } from "../../session/auth-storage";
import { SessionManager } from "../../session/session-manager";
import type { RemoteAgentSession } from "../../thread/remote-agent-session";
import { readJsonFrames } from "./json-link";
import { runNativeMux } from "./native-mux";
import { attachViewer, publishSession } from "./viewer-link";

const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
if (!bundled) throw new Error("Expected local bundled model metadata");
const model = bundled;
const PARAMETERS = type({ path: "string", content: "string" });
const CONTENT = "α long streamed write body\n".repeat(600);
const CALL_ID = "write-once";
let tmp: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
let home: string | undefined;
let agentDir: string | undefined;
let sequence = 0;
const sessions = new Set<AgentSession>();

beforeEach(() => {
	tmp = TempDir.createSync("@neocore-publish-");
	home = process.env.HOME;
	agentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.HOME = tmp.path();
	process.env.PI_CODING_AGENT_DIR = tmp.join("agent");
	refreshDirsFromEnv();
	auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	auth.keys.setRuntime("anthropic", "fixture-only");
	registry = new ModelRegistry(auth, tmp.join("models.yml"), { cacheDbPath: tmp.join("models.db") });
});

afterEach(async () => {
	try {
		await Promise.all([...sessions].map(session => session.dispose()));
		sessions.clear();
		auth.close();
		closeModelCache();
		await tmp.remove();
	} finally {
		if (home === undefined) delete process.env.HOME;
		else process.env.HOME = home;
		if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agentDir;
		refreshDirsFromEnv();
	}
});

function localSession(streamFn: StreamFn, tools: AgentTool[] = []): AgentSession {
	const session = new AgentSession({
		agent: new Agent({
			streamFn,
			getApiKey: () => "fixture-only",
			initialState: { model, tools, systemPrompt: ["Test"] },
		}),
		sessionManager: SessionManager.inMemory(tmp.path()),
		settings: Settings.isolated({ "compaction.enabled": false }),
		modelRegistry: registry,
	});
	sessions.add(session);
	return session;
}

function scriptedTurn() {
	const afterText = Promise.withResolvers<void>();
	const afterFirstDelta = Promise.withResolvers<void>();
	const afterSecondDelta = Promise.withResolvers<void>();
	const finishTool = Promise.withResolvers<void>();
	const written: string[] = [];
	const args = JSON.stringify({ path: "report.txt", content: CONTENT });
	const first = args.slice(0, 5000);
	const second = args.slice(0, 10000);
	let requests = 0;
	const streamFn: StreamFn = selected => {
		const stream = createAssistantMessageEventStream();
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: selected.api,
			provider: selected.provider,
			model: selected.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const complete = (reason: "stop" | "toolUse") => {
			output.stopReason = reason;
			stream.push({ type: "done", reason, message: output });
			stream.end();
		};
		const request = ++requests;
		void (async () => {
			stream.push({ type: "start", partial: output });
			const block = { type: "text" as const, text: "" };
			output.content.push(block);
			stream.push({ type: "text_start", contentIndex: 0, partial: output });
			block.text = request === 1 ? "Writing the report" : "Done writing";
			stream.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: output });
			if (request === 1) await afterText.promise;
			stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: output });
			if (request !== 1) return complete("stop");
			const call: ToolCall = { type: "toolCall", id: CALL_ID, name: "write", arguments: {} };
			output.content.push(call);
			stream.push({ type: "toolcall_start", contentIndex: 1, partial: output });
			setStreamingPartialJson(call, first);
			stream.push({ type: "toolcall_delta", contentIndex: 1, delta: first, partial: output });
			await afterFirstDelta.promise;
			setStreamingPartialJson(call, second);
			stream.push({ type: "toolcall_delta", contentIndex: 1, delta: second.slice(first.length), partial: output });
			await afterSecondDelta.promise;
			call.arguments = JSON.parse(args);
			clearStreamingPartialJson(call);
			stream.push({ type: "toolcall_end", contentIndex: 1, toolCall: call, partial: output });
			complete("toolUse");
		})();
		return stream;
	};
	const tool: AgentTool<typeof PARAMETERS> = {
		name: "write",
		label: "Write",
		description: "Fixture write",
		parameters: PARAMETERS,
		async execute(_id, params, _signal, onUpdate) {
			written.push(params.content);
			onUpdate?.({ content: [{ type: "text", text: "writing fixture" }], details: {} });
			await finishTool.promise;
			if (params.path !== "report.txt") throw new Error("Unexpected fixture path");
			await Bun.write(tmp.join(params.path), params.content);
			return { content: [{ type: "text", text: "fixture written" }], details: {} };
		},
	};
	return {
		session: localSession(streamFn, [tool]),
		afterText,
		afterFirstDelta,
		afterSecondDelta,
		finishTool,
		written,
		args,
		release() {
			afterText.resolve();
			afterFirstDelta.resolve();
			afterSecondDelta.resolve();
			finishTool.resolve();
		},
	};
}

async function listeningSocket(): Promise<{ path: string; accepted: Promise<Socket>; close(): void }> {
	const path = tmp.join(`s${++sequence}`);
	const accepted = Promise.withResolvers<Socket>();
	const ready = Promise.withResolvers<void>();
	const server = createServer({ allowHalfOpen: true }, socket => {
		accepted.resolve(socket);
		server.close();
	});
	server.once("error", ready.reject);
	server.listen(path, () => ready.resolve());
	await ready.promise;
	return { path, accepted: accepted.promise, close: () => server.close() };
}

interface TestViewer {
	mirror: RemoteAgentSession;
	viewReady: Promise<void>;
	close(): void;
}

async function viewerFor(session: AgentSession, preservePreviews = true): Promise<TestViewer> {
	const listening = await listeningSocket();
	const socket = createConnection(listening.path);
	const viewer = attachViewer(socket);
	const detach = publishSession(session, await listening.accepted, preservePreviews);
	return {
		mirror: await viewer.opened,
		viewReady: viewer.viewReady,
		close() {
			detach();
			socket.destroy();
		},
	};
}

function nextEvent(
	session: Pick<AgentSession, "subscribe">,
	predicate: (event: AgentSessionEvent) => boolean,
): Promise<AgentSessionEvent> {
	const next = Promise.withResolvers<AgentSessionEvent>();
	const stop = session.subscribe(event => {
		if (!predicate(event)) return;
		stop();
		next.resolve(event);
	});
	return next.promise;
}

interface WritePreview {
	raw: string | undefined;
	content: unknown;
}

function preview(event: AgentSessionEvent): WritePreview | undefined {
	if (event.type !== "message_update" || event.assistantMessageEvent?.type !== "toolcall_delta") return;
	if (event.message.role !== "assistant") throw new Error("Missing assistant snapshot");
	const call = event.message.content[event.assistantMessageEvent.contentIndex];
	if (call?.type !== "toolCall") throw new Error("Missing streamed write block");
	const raw = getStreamingPartialJson(call);
	return {
		raw,
		content:
			raw === undefined
				? undefined
				: decodeStreamedToolArgs(raw, {
						rawInput: false,
						fullArgs: call.arguments,
						streamingStringKeys: streamingStringKeysForTool("write", false),
					}).content,
	};
}

function journalShape(session: {
	sessionManager: Pick<RemoteAgentSession["sessionManager"], "getEntries">;
}): unknown[] {
	return session.sessionManager.getEntries().map(entry => [entry.id, entry.parentId, entry.type]);
}

test.each([false, true])("publishes a real turn and feeds the write reveal (preview codec: %s)", async preserve => {
	const scripted = scriptedTurn();
	const viewer = await viewerFor(scripted.session, preserve);
	const first = Promise.withResolvers<WritePreview>();
	const second = Promise.withResolvers<WritePreview>();
	const runStates: string[] = [];
	viewer.mirror.subscribeRunState(state => runStates.push(state));
	const pending = [first, second];
	viewer.mirror.subscribe(event => {
		const update = preview(event);
		if (update) pending.shift()?.resolve(update);
	});
	let run: Promise<boolean> | undefined;
	try {
		await viewer.viewReady;
		// Remote command over the same link, not a direct call to the local session.
		run = viewer.mirror.prompt("Write the fixture report");
		scripted.afterText.resolve();
		const a = await first.promise;
		if (preserve) expect(a.raw).toBe(scripted.args.slice(0, 5000));
		else expect(a.raw).toBeUndefined();
		scripted.afterFirstDelta.resolve();
		const b = await second.promise;
		if (preserve) {
			expect(b.raw).toBe(scripted.args.slice(0, 10000));
			expect(typeof a.content).toBe("string");
			expect(typeof b.content).toBe("string");
			if (typeof a.content !== "string" || typeof b.content !== "string")
				throw new Error("Missing incremental content");
			expect(a.content.length).toBeGreaterThan(4000);
			expect(b.content.length).toBeGreaterThan(a.content.length);
			expect(CONTENT.startsWith(b.content)).toBe(true);
		} else expect(b.content).toBeUndefined();
		scripted.release();
		await run;
		expect(runStates).toEqual(["running", "idle"]);
		expect(scripted.written).toEqual([CONTENT]);
		expect(await Bun.file(tmp.join("report.txt")).text()).toBe(CONTENT);
		expect(viewer.mirror.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		expect(journalShape(viewer.mirror)).toEqual(journalShape(scripted.session));
		expect(viewer.mirror.buildTranscriptSessionContext().messages).toContainEqual(
			expect.objectContaining({
				role: "toolResult",
				toolCallId: CALL_ID,
				content: [{ type: "text", text: "fixture written" }],
			}),
		);
	} finally {
		scripted.release();
		await run?.catch(() => {});
		viewer.close();
	}
});

test("fresh watches snapshot a partial message and later one active tool, without commit duplicates", async () => {
	const script = scriptedTurn();
	const text = nextEvent(
		script.session,
		event => event.type === "message_update" && event.assistantMessageEvent.type === "text_delta",
	);
	const run = script.session.prompt("Start before a viewer is attached");
	let viewer: TestViewer | undefined;
	try {
		await text;
		viewer = await viewerFor(script.session);
		viewer.mirror.subscribe(() => {});
		await viewer.viewReady;
		expect(viewer.mirror.agent.state.streamMessage).toMatchObject({
			content: [{ type: "text", text: "Writing the report" }],
		});
		expect(viewer.mirror.messages.map(message => message.role)).toEqual(["user"]);
		expect(viewer.mirror.sessionManager.getEntries().filter(entry => entry.type === "message")).toHaveLength(1);
		const toolActive = nextEvent(viewer.mirror, event => event.type === "tool_execution_update");
		script.afterText.resolve();
		script.afterFirstDelta.resolve();
		script.afterSecondDelta.resolve();
		await toolActive;
		expect(viewer.mirror.agent.state.streamMessage).toBeNull();
		expect(viewer.mirror.messages.filter(message => message.role === "assistant")).toHaveLength(1);
		viewer.close();
		viewer = await viewerFor(script.session);
		viewer.mirror.subscribe(() => {});
		await viewer.viewReady;
		expect(viewer.mirror.agent.state.streamMessage).toBeNull();
		expect([...viewer.mirror.agent.state.pendingToolCalls]).toEqual([CALL_ID]);
		expect(viewer.mirror.activeToolExecutionUpdates().map(event => event.toolCallId)).toEqual([CALL_ID]);
		const idle = Promise.withResolvers<void>();
		viewer.mirror.subscribeRunState(state => {
			if (state === "idle") idle.resolve();
		});
		script.finishTool.resolve();
		await run;
		await idle.promise;
		expect(viewer.mirror.agent.state.streamMessage).toBeNull();
		expect(viewer.mirror.activeToolExecutionUpdates()).toHaveLength(0);
		const calls = viewer.mirror.messages.flatMap(message =>
			message.role === "assistant" ? message.content.filter(block => block.type === "toolCall") : [],
		);
		expect(calls.map(call => call.id)).toEqual([CALL_ID]);
		expect(viewer.mirror.messages.map(message => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		const entries = viewer.mirror.sessionManager.getEntries();
		expect(new Set(entries.map(entry => entry.id)).size).toBe(entries.length);
		expect(journalShape(viewer.mirror)).toEqual(journalShape(script.session));
	} finally {
		script.release();
		await run.catch(() => {});
		viewer?.close();
	}
});

test("constructs the viewer in a separate process with isolated settings and a local registry", async () => {
	const script = scriptedTurn();
	script.release();
	await script.session.prompt("Build a transcript for another process");
	const listening = await listeningSocket();
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/viewer-probe.ts`, listening.path, tmp.path()], {
		env: { PATH: process.env.PATH, HOME: tmp.path(), PI_CODING_AGENT_DIR: tmp.join("viewer-agent") },
		stdout: "pipe",
		stderr: "pipe",
	});
	const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	let detach: (() => void) | undefined;
	try {
		const accepted = await Promise.race([
			listening.accepted,
			output.then(([, stderr]) => {
				throw new Error(stderr);
			}),
		]);
		detach = publishSession(script.session, accepted);
		const [stdout, stderr, exit] = await output;
		expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
		const observed = JSON.parse(stdout);
		expect(observed.pid).not.toBe(process.pid);
		expect(observed).toMatchObject({
			roles: ["user", "assistant", "toolResult", "assistant"],
			entryCount: script.session.sessionManager.getEntries().length,
			modelId: model.id,
			registryIsLocal: true,
			compaction: false,
		});
	} finally {
		detach?.();
		listening.close();
		if (child.exitCode === null) child.kill();
		await child.exited;
	}
});

test("multiplexes two native handlers, overlapping command ids and isolated extension UI replies", async () => {
	const noProvider: StreamFn = () => {
		throw new Error("Unexpected provider request");
	};
	const left = localSession(noProvider);
	const right = localSession(noProvider);
	const listening = await listeningSocket();
	const socket = createConnection({ path: listening.path, allowHalfOpen: true });
	const controls = new Map<string, ExtensionUIContext>();
	const keyed = (key: string, session: AgentSession) => ({
		session,
		options: {
			setToolUIContext: (ui: ExtensionUIContext) => controls.set(key, ui),
		},
	});
	const host = runNativeMux(
		await listening.accepted,
		new Map([
			["a", keyed("a", left)],
			["b", keyed("b", right)],
		]),
	);
	const frames: { key: string; frame: Record<string, unknown> }[] = [];
	let changed = Promise.withResolvers<void>();
	const pump = readJsonFrames(socket, value => {
		frames.push(value as (typeof frames)[number]);
		changed.resolve();
		changed = Promise.withResolvers<void>();
	});
	const message = async (key: string, predicate: (frame: Record<string, unknown>) => boolean) => {
		for (;;) {
			const pending = changed.promise;
			const found = frames.find(item => item.key === key && predicate(item.frame));
			if (found) return found.frame;
			await Promise.race([
				pending,
				pump.then(() => {
					throw new Error("Native RPC closed early");
				}),
			]);
		}
	};
	const send = (key: string, frame: object) => socket.write(`${JSON.stringify({ key, frame })}\n`);
	try {
		send("a", { id: "same", type: "get_state" });
		send("b", { id: "same", type: "get_state" });
		const stateA = await message("a", frame => frame.id === "same");
		const stateB = await message("b", frame => frame.id === "same");
		expect(stateA).toMatchObject({ success: true, command: "get_state", data: { sessionId: left.sessionId } });
		expect(stateB).toMatchObject({ success: true, command: "get_state", data: { sessionId: right.sessionId } });
		expect(frames.some(({ frame }) => frame.type === "ready")).toBe(false);
		const a = controls.get("a");
		const b = controls.get("b");
		if (!a || !b) throw new Error("Expected two native UI contexts");
		let aSettled = false;
		const inputA = a.input("alpha").then(value => {
			aSettled = true;
			return value;
		});
		const inputB = b.input("beta");
		const reqA = await message("a", frame => frame.type === "extension_ui_request" && frame.title === "alpha");
		const reqB = await message("b", frame => frame.type === "extension_ui_request" && frame.title === "beta");
		send("b", { type: "extension_ui_response", id: reqA.id, value: "wrong routing key" });
		send("b", { type: "extension_ui_response", id: reqB.id, value: "B" });
		expect(await inputB).toBe("B");
		expect(aSettled).toBe(false);
		send("a", { type: "extension_ui_response", id: reqA.id, value: "A" });
		expect(await inputA).toBe("A");
	} finally {
		socket.end();
		await host;
		await pump;
	}
});
