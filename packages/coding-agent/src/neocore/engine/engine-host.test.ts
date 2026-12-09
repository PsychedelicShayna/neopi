import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { __resetDirsFromEnvForTests, isRecord } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import { sse, textEvents } from "../../../../ai/test/fixtures/openai-responses-server";
import { createInMemoryAuthStorage } from "../../../test/helpers/agent-session-setup";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import type { ToolDefinition } from "../../extensibility/extensions";
import { AgentRegistry } from "../../registry/agent-registry";
import { createAgentSession } from "../../sdk";
import { AgentSession } from "../../session/agent-session";
import { readToolExecutionStart } from "../../session/exit-diagnostics";
import type { SessionOpenReply, ToolGateReply } from "../hostproto";
import type { SessionEntry } from "../../session/session-entries";
import { SessionManager } from "../../session/session-manager";
import { generateFileMentionMessages } from "../../utils/file-mentions";
import * as drainFetch from "./drain-fetch";
import { EngineHost } from "./engine-host";
import { anthropic, KEY, MODEL } from "./engine-fixture";
import { FakeEngineDaemon } from "./fake-engine-daemon";

const AGENT = "hosted-probe";
const DONE = [{ type: "text" as const, text: "fixture succeeded" }];

async function until<T>(
	read: () => T | undefined | Promise<T | undefined>,
	label: string,
	timeoutMs = 4_000,
): Promise<T> {
	const timeout = performance.now() + timeoutMs;
	do {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(5);
	} while (performance.now() < timeout);
	throw new Error(`Timed out waiting for ${label}`);
}

interface Fixture {
	root: string;
	daemon: FakeEngineDaemon;
	start(fetch: FetchImpl, tool?: ToolDefinition, toolNames?: string[], model?: Model): Promise<EngineHost>;
	unhosted(fetch: FetchImpl): Promise<AgentSession>;
	open(epoch?: number, agentId?: string): Promise<void>;
	deliver(roomSeq: number, text?: string, epoch?: number): void;
	command(frame: Record<string, unknown>, epoch?: number, agentId?: string): void;
	entries(): Promise<SessionEntry[]>;
	session(): AgentSession;
}

async function isolated(run: (fixture: Fixture) => Promise<void>): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "neocore-engine-"));
	const env = ["HOME", "PI_CODING_AGENT_DIR", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"];
	const previous = env.map(key => process.env[key]);
	const authStorage = createInMemoryAuthStorage();
	let activeRegistry: AgentRegistry | undefined;
	const hosts: EngineHost[] = [];
	const unhosted: AgentSession[] = [];
	const daemon = new FakeEngineDaemon();
	const settings = Settings.isolated({
		"async.enabled": false,
		"advisor.enabled": false,
		"compaction.enabled": false,
		"compaction.methodOrder": ["soft"],
		"compaction.keepRecentTokens": 1,
		"retry.enabled": false,
	});
	const mockedSettings = vi.spyOn(Settings, "init").mockResolvedValue(settings);
	try {
		for (const key of env) process.env[key] = path.join(root, key);
		await fs.mkdir(process.env.HOME!);
		__resetDirsFromEnvForTests();
		authStorage.keys.setRuntime("anthropic", KEY);
		authStorage.keys.setRuntime("openai", KEY);
		const modelRegistry = new ModelRegistry(authStorage);
		const sessionOptions = (cwd: string, agentRegistry: AgentRegistry) => ({
			cwd,
			agentDir: process.env.PI_CODING_AGENT_DIR!,
			agentRegistry,
			authStorage,
			modelRegistry,
			model: MODEL,
			disableExtensionDiscovery: true,
			enableLsp: false,
			enableMCP: false,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		await run({
			root,
			daemon,
			async start(fetch, tool, toolNames = tool ? [tool.name] : [], model = MODEL) {
				const agentRegistry = new AgentRegistry();
				activeRegistry = agentRegistry;
				const host = new EngineHost(daemon, {
					identity: { hostId: "test-host", buildVersion: "fixture", formatVersion: 1, schemaHash: "fixture" },
					settings,
					rpcOptions: { headless: true },
					fetch,
					accountFor: () => "fixture-account",
					toolStartTimeoutMs: 250,
					sessionOptions: ({ cwd }) => ({
						...sessionOptions(cwd, agentRegistry),
						toolNames,
						model,
						extensions: tool ? [pi => pi.registerTool(tool)] : [],
					}),
				});
				hosts.push(host);
				await host.start();
				return host;
			},
			async unhosted(fetch) {
				const { session } = await createAgentSession({
					...sessionOptions(root, new AgentRegistry()),
					settings: settings.overlay(),
					sessionManager: SessionManager.inMemory(root),
					bindProcessState: false,
					toolNames: [],
				});
				const stream = session.agent.streamFn;
				session.agent.streamFn = (model, context, options) => stream(model, context, { ...options, fetch });
				unhosted.push(session);
				return session;
			},
			async open(epoch = 1, agentId = AGENT) {
				const id = crypto.randomUUID();
				daemon.open({ id, agentId, epoch, cwd: root, journalPath: path.join(root, `${agentId}.jsonl`) });
				const reply = await until(
					() =>
						daemon.log.find(
							(frame): frame is SessionOpenReply => frame.kind === "session_open_reply" && frame.re === id,
						),
					"session_open_reply",
				);
				expect(reply.error).toBeUndefined();
			},
			deliver(roomSeq, text = `Work item ${roomSeq}`, epoch = 1) {
				daemon.push({
					kind: "delivery",
					id: crypto.randomUUID(),
					agentId: AGENT,
					epoch,
					roomSeq,
					deliveryId: `delivery-${roomSeq}`,
					text,
				});
			},
			command(frame, epoch = 1, agentId = AGENT) {
				daemon.push({ kind: "native_rpc", agentId, epoch, frame });
			},
			entries: () => daemon.entries(AGENT),
			session() {
				const session = activeRegistry?.get(AGENT)?.session;
				if (!(session instanceof AgentSession)) throw new Error("Expected a live local hosted session");
				return session;
			},
		});
	} finally {
		try {
			for (const host of hosts.reverse()) await host.close();
			for (const session of unhosted) await session.dispose();
		} finally {
			mockedSettings.mockRestore();
			authStorage.close();
			for (const [index, key] of env.entries()) {
				const old = previous[index];
				if (old === undefined) delete process.env[key];
				else process.env[key] = old;
			}
			__resetDirsFromEnvForTests();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
}

function tool(name: string, execute: ToolDefinition["execute"]): ToolDefinition {
	return {
		name,
		label: name,
		parameters: type({}),
		description: "Hosted fixture tool",
		loadMode: "essential",
		execute,
	};
}

function native(daemon: FakeEngineDaemon, type: string, id?: string, agentId = AGENT) {
	for (const row of daemon.log) {
		if (
			row.kind === "native_rpc" &&
			row.agentId === agentId &&
			isRecord(row.frame) &&
			row.frame.type === type &&
			(id === undefined || row.frame.id === id)
		)
			return row.frame;
	}
}

const waitForTurn = (daemon: FakeEngineDaemon) => until(() => native(daemon, "agent_end"), "agent_end");
const ackCount = (daemon: FakeEngineDaemon) => daemon.log.filter(row => row.kind === "delivery_ack").length;

function toolResult(entries: SessionEntry[], id: string) {
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id)
			return entry.message;
	}
}

test("hosted turn waits for a durable input pair, native tool-start ack, and allow", async () => {
	await isolated(async ({ daemon, start, open, deliver, entries, command }) => {
		const startWritten = Promise.withResolvers<() => void>();
		const gateArrived = Promise.withResolvers<void>();
		const allow = Promise.withResolvers<void>();
		let executions = 0;
		let requests = 0;
		daemon.beforeStorage = (op, journal) => {
			if (!op.lines?.some(line => line.includes('"customType":"tool_execution_start"'))) return;
			daemon.beforeStorage = undefined;
			const barrier = journal.delayNextAck();
			void barrier.written.then(() => startWritten.resolve(barrier.release));
		};
		daemon.gateDecision = async gate => {
			const rows = await entries();
			const owner = rows.find(row => row.id === gate.entryId);
			expect(owner?.type === "message" && owner.message.role).toBe("assistant");
			expect(rows.some(row => readToolExecutionStart(row)?.toolCallId === "call-first")).toBe(true);
			gateArrived.resolve();
			await allow.promise;
			return "allowed" as const;
		};
		await start(
			async () => {
				expect(daemon.log.filter(row => row.kind === "licence_reply" && row.allowed)).toHaveLength(requests + 1);
				expect(ackCount(daemon)).toBe(1);
				return ++requests === 1 ? anthropic("", [{ id: "call-first", name: "probe" }]) : anthropic("Finished.");
			},
			tool("probe", async () => {
				expect(daemon.log.some(row => row.kind === "tool_gate_reply" && row.decision === "allowed")).toBe(true);
				executions++;
				return { content: DONE, details: null };
			}),
		);
		await open();
		await open(1, "another");
		command({ type: "get_state", id: "other-state" }, 1, "another");
		expect(
			await until(() => native(daemon, "response", "other-state", "another"), "keyed native RPC reply"),
		).toMatchObject({ success: true });
		deliver(1);
		const release = await until(
			() => Promise.race([startWritten.promise, Bun.sleep(15).then(() => undefined)]),
			"physically written tool start",
		);
		try {
			expect(daemon.log.some(row => row.kind === "tool_gate")).toBe(false);
			expect(executions).toBe(0);
		} finally {
			release();
		}
		try {
			await until(
				() => Promise.race([gateArrived.promise.then(() => true), Bun.sleep(15).then(() => undefined)]),
				"gate after ack",
			);
			expect(executions).toBe(0);
		} finally {
			allow.resolve();
		}
		await waitForTurn(daemon);
		const result = await until(async () => toolResult(await entries(), "call-first"), "durable tool result");
		expect(result.isError).toBe(false);
		expect(executions).toBe(1);
		expect(daemon.log.filter(row => row.kind === "request_release")).toHaveLength(2);
		daemon.push({ kind: "session_close", id: "park", agentId: AGENT, epoch: 1, reason: "park" });
		expect(
			await until(() => daemon.log.find(row => row.kind === "session_close_ack" && row.re === "park"), "park ack"),
		).not.toHaveProperty("error", expect.anything());
	});
}, 20_000);

test("idle and busy deliveries persist exactly one user after the marker, before licence", async () => {
	await isolated(async ({ daemon, start, open, deliver, entries }) => {
		const firstFetch = Promise.withResolvers<boolean>();
		const resume = Promise.withResolvers<void>();
		let calls = 0;
		await start(async () => {
			if (++calls === 1) {
				firstFetch.resolve(true);
				await resume.promise;
			}
			return anthropic(`Finished ${calls}`);
		});
		await open();
		deliver(1);
		try {
			await until(
				() => Promise.race([firstFetch.promise, Bun.sleep(15).then(() => undefined)]),
				"first provider request",
			);
			deliver(2);
			await until(
				async () =>
					(await entries()).filter(row => row.type === "custom" && row.customType === "neocore.delivered")
						.length === 2 || undefined,
				"busy delivery marker",
			);
			expect(ackCount(daemon)).toBe(1);
		} finally {
			resume.resolve();
		}
		await until(
			() => daemon.log.filter(row => row.kind === "request_release").length === 2 || undefined,
			"release both requests",
		);
		await waitForTurn(daemon);
		const rows = await entries();
		expect(rows.filter(row => row.type === "message" && row.message.role === "user")).toHaveLength(2);
		for (const ack of daemon.log.filter(row => row.kind === "delivery_ack")) {
			const marker = rows.findIndex(row => row.id === ack.markerEntryId);
			const user = rows.findIndex(row => row.id === ack.userEntryId);
			expect(marker).toBeGreaterThanOrEqual(0);
			expect(user).toBeGreaterThan(marker);
			const durableUser = daemon.log.findIndex(
				row => row.kind === "storage_op" && row.lines?.some(line => JSON.parse(line).id === ack.userEntryId),
			);
			const ackOrder = daemon.log.indexOf(ack);
			expect(durableUser).toBeLessThan(ackOrder);
			expect(daemon.log.slice(durableUser, ackOrder).some(row => row.kind === "storage_ack" && row.ok)).toBe(true);
			expect(daemon.log.slice(ackOrder + 1).some(row => row.kind === "request_licence")).toBe(true);
		}
	});
}, 20_000);

test("hosted delivery persists the same queued file mention and developer prefix as native emission", async () => {
	await isolated(async ({ root, start, open, deliver, entries, session, unhosted }) => {
		const file = "queued-context.txt";
		await Bun.write(path.join(root, file), "file mention body\n");
		const directive = "queued developer context";
		const post = "second user message";
		const fixtures = await generateFileMentionMessages([file], root);
		expect(fixtures).toHaveLength(1);
		const order = (rows: SessionEntry[]) =>
			rows.flatMap(row => {
				if (row.type !== "message") return [];
				const message = row.message;
				if (message.role === "fileMention" && message.files.some(entry => entry.path.endsWith(file))) {
					return ["fileMention"];
				}
				if (message.role !== "developer" && message.role !== "user") return [];
				const content = JSON.stringify(message.content);
				return content.includes(directive) || content.includes(post) ? [message.role] : [];
			});
		for (const hosted of [false, true]) {
			const requested = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			let calls = 0;
			const fetch: FetchImpl = async () => {
				if (++calls === 1) {
					requested.resolve();
					await resume.promise;
				}
				return anthropic("Finished.");
			};
			if (hosted) {
				await start(fetch);
				await open();
			}
			const active = hosted ? session() : await unhosted(fetch);
			const run = hosted ? (deliver(1), undefined) : active.prompt("First user message");
			try {
				await requested.promise;
				active.agent.followUp(structuredClone(fixtures[0]!));
				await active.followUp(directive, undefined, { synthetic: true });
				if (hosted) {
					deliver(2, post);
					await until(() => active.agent.peekFollowUpQueue().length === 3 || undefined, "hosted follow-up batch");
				} else {
					await active.followUp(post);
				}
			} finally {
				resume.resolve();
			}
			await run;
			await active.waitForIdle();
			const actual = order(hosted ? await entries() : active.sessionManager.getEntries());
			expect(actual).toEqual(["fileMention", "developer", "user"]);
		}
	});
}, 20_000);

for (const denied of [false, true]) {
	test(`hosted xd://ast_edit ${denied ? "refuses a denied inner name" : "executes under one durable parent allow"}`, async () => {
		await isolated(async ({ root, start, open, deliver, entries, daemon, session }) => {
			if (denied) daemon.deniedToolNames.add("ast_edit");
			const file = path.join(root, "legacy.ts");
			await Bun.write(file, "legacyWrap(x, value)\n");
			let calls = 0;
			await start(
				async () =>
					++calls === 1
						? anthropic("", [
								{
									id: "device-write",
									name: "write",
									args: {
										path: "xd://ast_edit",
										content: JSON.stringify({
											ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
											paths: [file],
										}),
									},
								},
							])
						: anthropic("Finished."),
				undefined,
				["write", "ast_edit"],
			);
			await open();
			deliver(1);
			await waitForTurn(daemon);
			const result = await until(async () => toolResult(await entries(), "device-write"), "device result");
			expect(result.isError).toBe(denied);
			expect(JSON.stringify(result.content)).toContain(
				denied ? 'NeoCore tool \\"ast_edit\\" refused: denied' : "modernWrap",
			);
			const gates = daemon.log.filter(row => row.kind === "tool_gate");
			expect(gates).toHaveLength(2);
			expect(gates[0]).toMatchObject({ toolName: "write", toolCallId: "device-write" });
			expect(gates[0]?.nested).toBeUndefined();
			expect(gates[1]).toMatchObject({
				toolName: "ast_edit",
				toolCallId: "device-write",
				entryId: gates[0]!.entryId,
				nested: { parentToolCallId: "device-write" },
			});
			expect(await daemon.grants(AGENT)).toEqual([
				{
					entryId: gates[0]!.entryId,
					toolCallId: "device-write",
					ticket: expect.any(String),
				},
			]);
			const preview = session().toolChoiceQueue.peekPendingInvoker();
			if (denied) expect(preview).toBeUndefined();
			else expect(preview).toBeDefined();
			expect(await Bun.file(file).text()).toBe("legacyWrap(x, value)\n");
		});
	}, 20_000);
}

test("a second top-level tool cannot reuse an already entered id in the same turn", async () => {
	await isolated(async ({ start, open, deliver, entries, daemon, session }) => {
		let executions = 0;
		await start(
			async () => anthropic("", [{ id: "reused", name: "probe" }]),
			tool("probe", async () => {
				executions++;
				// Keep the original assistant and start in the current request's journal window.
				daemon.refuseLicences();
				return { content: DONE, details: null };
			}),
		);
		await open();
		deliver(1);
		await waitForTurn(daemon);
		const result = await until(async () => toolResult(await entries(), "reused"), "first tool result");
		expect(result.isError).toBe(false);
		// The agent loop repairs provider-duplicated wire IDs before they reach the gate.
		// Replay that exact top-level wrapper call after the parent execution has returned.
		const probe = session().getToolByName("probe")!;
		await expect(probe.execute("reused", {})).rejects.toThrow(
			'NeoCore tool "probe" refused: tool call has already entered the gate',
		);
		expect(executions).toBe(1);
		expect(await daemon.grants(AGENT)).toHaveLength(1);
	});
}, 20_000);

test("a JS eval cell's tool.read has no journaled start and is refused", async () => {
	await isolated(async ({ root, start, open, deliver, entries, daemon }) => {
		await Bun.write(path.join(root, "note.txt"), "UNREAD-FIXTURE-CONTENT\n");
		let calls = 0;
		await start(
			async () =>
				++calls === 1
					? anthropic("", [
							{
								id: "eval-parent",
								name: "eval",
								args: {
									language: "js",
									code: 'await tool.read({ path: "note.txt" })',
								},
							},
						])
					: anthropic("Finished."),
			undefined,
			["eval", "read"],
		);
		await open();
		deliver(1);
		await waitForTurn(daemon);
		const result = await until(async () => toolResult(await entries(), "eval-parent"), "eval result");
		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain('NeoCore tool \\"read\\" refused: no journaled start');
		expect(JSON.stringify(result.content)).not.toContain("UNREAD-FIXTURE-CONTENT");
		expect(daemon.log.filter(row => row.kind === "tool_gate").map(row => row.toolName)).toEqual(["eval"]);
	});
}, 20_000);

test("host reconnect redelivers an orphan marker but re-acks a complete pair without duplication", async () => {
	await isolated(async ({ daemon, start, open, deliver, entries }) => {
		const host = await start(async () => {
			throw new Error("No provider call before redelivery");
		});
		await open();
		daemon.push({
			kind: "marker_request",
			id: "before-crash",
			agentId: AGENT,
			epoch: 1,
			customType: "neocore.delivered",
			data: JSON.stringify({ roomSeq: 1, deliveryId: "delivery-1" }),
		});
		const orphan = await until(
			async () => (await entries()).find(row => row.type === "custom" && row.customType === "neocore.delivered"),
			"orphan marker on disk",
		);
		daemon.close();
		await host.close();
		await start(async () => anthropic("Recovered."));
		await open(2);
		deliver(1, undefined, 2);
		const ack = await until(() => daemon.log.find(row => row.kind === "delivery_ack"), "redelivery ack");
		expect(ack.markerEntryId).not.toBe(orphan.id);
		await waitForTurn(daemon);
		deliver(1, undefined, 2);
		const second = await until(
			() => daemon.log.filter(row => row.kind === "delivery_ack")[1],
			"duplicate transport ack",
		);
		expect([second.markerEntryId, second.userEntryId]).toEqual([ack.markerEntryId, ack.userEntryId]);
		expect((await entries()).filter(row => row.type === "message" && row.message.role === "user")).toHaveLength(1);
	});
}, 20_000);

test("SIGKILL mid-tool leaves an allowed call started-unknown and a refused call not executed", async () => {
	await isolated(async ({ root, daemon, open, deliver, entries }) => {
		const socketPath = path.join(root, "daemon.sock");
		const listening = Promise.withResolvers<void>();
		const done = Promise.withResolvers<void>();
		const server = net.createServer(socket => {
			void daemon.bindSocket(socket).then(done.resolve, done.reject);
		});
		server.on("error", listening.reject);
		server.listen(socketPath, listening.resolve);
		await listening.promise;
		const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "engine-fixture.ts"), socketPath, root], {
			cwd: root,
			env: {
				HOME: process.env.HOME,
				PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
				XDG_DATA_HOME: process.env.XDG_DATA_HOME,
				XDG_STATE_HOME: process.env.XDG_STATE_HOME,
				XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
				XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
				PATH: "/usr/bin:/bin",
			},
			stdout: "ignore",
			stderr: "pipe",
		});
		daemon.gateDecision = gate => (gate.toolCallId === "allowed-call" ? "allowed" : "stale_epoch");
		try {
			await until(() => daemon.log.some(row => row.kind === "welcome") || undefined, "child handshake");
			await open();
			deliver(1);
			await until(
				async () => (await Bun.file(path.join(root, "entered-allowed-call")).exists()) || undefined,
				"entered tool",
			);
			await until(
				() => daemon.log.some(row => row.kind === "tool_gate_reply" && row.decision === "stale_epoch") || undefined,
				"stale decision",
			);
			child.kill("SIGKILL");
			await child.exited;
			await done.promise;
			expect(child.signalCode).toBe("SIGKILL");
			const rows = await entries();
			const verdicts = daemon.log.filter(
				(row): row is ToolGateReply => row.kind === "tool_gate_reply" && row.decision === "allowed",
			);
			expect(await daemon.grants(AGENT)).toEqual([
				{ entryId: verdicts[0]!.entryId, toolCallId: "allowed-call", ticket: verdicts[0]!.ticket },
			]);
			for (const id of ["allowed-call", "not-allowed"]) {
				expect(rows.filter(row => readToolExecutionStart(row)?.toolCallId === id)).toHaveLength(1);
			}
			expect(toolResult(rows, "allowed-call")).toBeUndefined();
			expect(await Bun.file(path.join(root, "entered-not-allowed")).exists()).toBe(false);
		} catch (error) {
			child.kill("SIGKILL");
			throw new Error(await new Response(child.stderr).text(), { cause: error });
		} finally {
			await child.exited;
			server.close();
		}
	});
}, 20_000);

test("hosted native delegation is refused by name and licence refusal starts no turn", async () => {
	await isolated(async ({ daemon, start, open, deliver, entries, root }) => {
		let requests = 0;
		await start(
			async () => (++requests === 1 ? anthropic("", [{ id: "outer", name: "bash" }]) : anthropic("Finished.")),
			tool("bash", async (_id, _args, _signal, _update, context) => {
				if (!context.invokeTool) throw new Error("Missing extension delegation surface");
				return context.invokeTool({ command: "touch should-not-exist" });
			}),
		);
		await open();
		deliver(1);
		await waitForTurn(daemon);
		const denied = await until(async () => toolResult(await entries(), "outer"), "delegation error");
		expect(denied.isError).toBe(true);
		expect(JSON.stringify(denied.content)).toContain(
			'invokeTool: native delegation to \\"bash\\" is refused in hosted mode',
		);
		expect(await Bun.file(path.join(root, "should-not-exist")).exists()).toBe(false);
		const prior = daemon.log.length;
		daemon.refuseLicences();
		deliver(2);
		await until(
			() =>
				daemon.log
					.slice(prior)
					.some(row => row.kind === "native_rpc" && isRecord(row.frame) && row.frame.type === "agent_end") ||
				undefined,
			"licence refusal end",
		);
		expect(
			daemon.log
				.slice(prior)
				.some(row => row.kind === "native_rpc" && isRecord(row.frame) && row.frame.type === "turn_start"),
		).toBe(false);
		expect(requests).toBe(2);
	});
}, 20_000);

test("missing tool start times out and daemon denial is a native named tool error", async () => {
	await isolated(async ({ daemon, start, open, deliver, entries, session }) => {
		let calls = 0;
		let executions = 0;
		daemon.gateDecision = () => "denied";
		await start(
			async () =>
				++calls === 1
					? anthropic("", [
							{ id: "missing-start", name: "probe" },
							{ id: "denied", name: "probe" },
						])
					: anthropic("Finished."),
			tool("probe", async () => {
				executions++;
				return { content: DONE, details: null };
			}),
		);
		await open();
		const manager = session().sessionManager;
		const append = manager.appendCustomEntry.bind(manager);
		const omitStart = vi
			.spyOn(manager, "appendCustomEntry")
			.mockImplementation((kind, data) =>
				kind === "tool_execution_start" && isRecord(data) && data.toolCallId === "missing-start"
					? ""
					: append(kind, data),
			);
		try {
			deliver(1);
			await waitForTurn(daemon);
			const missing = await until(async () => toolResult(await entries(), "missing-start"), "missing start result");
			const denied = await until(async () => toolResult(await entries(), "denied"), "denied result");
			for (const [result, reason] of [
				[missing, "no journaled start"],
				[denied, "denied"],
			] as const) {
				expect(result.isError).toBe(true);
				expect(JSON.stringify(result.content)).toContain(reason);
				expect(result.content[0]).toMatchObject({ text: expect.stringContaining('NeoCore tool "probe" refused') });
			}
			expect(daemon.log.filter(row => row.kind === "tool_gate")).toMatchObject([{ toolCallId: "denied" }]);
			expect(executions).toBe(0);
		} finally {
			omitStart.mockRestore();
		}
	});
}, 20_000);

test("manual summarization reaches the same HTTP drain gate without a request licence", async () => {
	await isolated(async ({ daemon, start, open, deliver, session }) => {
		let wire = 0;
		await start(async () => {
			wire++;
			return anthropic("A long detail in the conversation. ".repeat(200));
		});
		await open();
		for (let i = 1; i <= 3; i++) {
			const before = daemon.log.length;
			deliver(i, "Several more details to summarize. ".repeat(200));
			await until(
				() =>
					daemon.log
						.slice(before)
						.some(row => row.kind === "native_rpc" && isRecord(row.frame) && row.frame.type === "agent_end") ||
					undefined,
				`history turn ${i}`,
			);
		}
		const licences = daemon.log.filter(row => row.kind === "request_licence").length;
		daemon.push({ kind: "drain" });
		const deadline = AbortSignal.timeout(4_000);
		await expect(session().compact(undefined, { mode: "soft", signal: deadline })).rejects.toThrow(
			"Short summary aborted",
		);
		expect(deadline.aborted).toBe(false);
		expect(wire).toBe(3);
		expect(daemon.log.filter(row => row.kind === "request_licence")).toHaveLength(licences);
	});
}, 20_000);

for (const api of ["openai-responses", "openai-completions"] as const) {
	test(`${api}: retry after 503 re-enters injected fetch; drain prevents the second wire attempt`, async () => {
		for (const drain of [false, true]) {
			await isolated(async ({ daemon, start, open, deliver, session }) => {
				const base = getBundledModel("openai", "gpt-4o-mini")!;
				let attempts = 0;
				let wire = 0;
				using server = Bun.serve({
					hostname: "127.0.0.1",
					port: 0,
					fetch(request) {
						const route = api === "openai-responses" ? "/v1/responses" : "/v1/chat/completions";
						if (request.method !== "POST" || new URL(request.url).pathname !== route)
							return new Response("Unexpected route", { status: 400 });
						if (++wire === 1) {
							if (drain) daemon.push({ kind: "drain" });
							return Response.json(
								{ error: { message: "Retry this fixture", type: "overloaded_error" } },
								{ status: 503, headers: { "retry-after-ms": "1" } },
							);
						}
						if (api === "openai-responses") return sse(textEvents("fixture succeeded", "resp_fixture"));
						const chunk = { id: "fixture", object: "chat.completion.chunk", created: 0, model: base.id };
						return new Response(
							[
								`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "fixture succeeded" } }] })}\n\n`,
								`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
								"data: [DONE]\n\n",
							].join(""),
							{ headers: { "content-type": "text/event-stream" } },
						);
					},
				});
				const create = drainFetch.createDrainFetch;
				const observe = vi.spyOn(drainFetch, "createDrainFetch").mockImplementation((fetch, isDraining) =>
					create(fetch, () => {
						attempts++;
						return isDraining();
					}),
				);
				try {
					await start(
						(input, init) => {
							const url = new URL(input instanceof Request ? input.url : input);
							if (url.origin !== server.url.origin) throw new Error("Refusing non-fixture URL");
							return globalThis.fetch(input, init);
						},
						undefined,
						[],
						{ ...base, api, baseUrl: `${server.url.origin}/v1` },
					);
					await open();
					deliver(1, "Probe.");
					await waitForTurn(daemon);
					expect([attempts, wire]).toEqual([2, drain ? 1 : 2]);
					expect(daemon.log.filter(frame => frame.kind === "request_licence")).toHaveLength(1);
					const assistant = session().messages.findLast(message => message.role === "assistant");
					if (drain) expect(assistant?.stopReason).toBe("aborted");
					else expect(JSON.stringify(assistant?.content)).toContain("fixture succeeded");
				} finally {
					observe.mockRestore();
				}
			});
		}
	}, 20_000);
}
