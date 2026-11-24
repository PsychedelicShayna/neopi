import { expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { SpeculativeOperationSink } from "@oh-my-pi/pi-agent-core";
import * as compaction from "@oh-my-pi/pi-agent-core/compaction";
import { streamSimple, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type } from "@oh-my-pi/omptype";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../../test/helpers/agent-session-setup";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import { cfgEditMode } from "../../edit/settings";
import type { ToolDefinition } from "../../extensibility/extensions";
import { getSessionSlashCommands } from "../../extensibility/extensions/get-commands-handler";
import { AgentRegistry } from "../../registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "../../sdk";
import type { AgentSession } from "../../session/agent-session";
import { TOOL_EXECUTION_START_CUSTOM_TYPE, type ToolExecutionStartData } from "../../session/exit-diagnostics";
import { SessionManager } from "../../session/session-manager";
import { createSpeculativeToolExecutionConfig } from "../../speculation/host";
import { TaskTool } from "../../task";
import { cfgTaskSpeculativeLaunch } from "../../task/settings";
import { IrcTool } from "../../tools/irc";
import type { LicenceReply, RequestLicence, ToolGate, ToolGateReply } from "../hostproto.ts";

const fakeKey = "neocore-test-only";
function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Missing fixture model ${provider}/${id}`);
	// Even SDK connection prewarm stays on loopback.
	return { ...model, baseUrl: "http://127.0.0.1:1" };
}

async function isolated(
	run: (fixture: {
		root: string;
		hostSettings: Settings;
		open: (name: string, options?: Partial<CreateAgentSessionOptions>) => Promise<AgentSession>;
	}) => Promise<void>,
): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "neocore-host-"));
	const vars = [
		"HOME",
		"PI_CODING_AGENT_DIR",
		"XDG_DATA_HOME",
		"XDG_STATE_HOME",
		"XDG_CACHE_HOME",
		"XDG_CONFIG_HOME",
	] as const;
	const previous = vars.map(key => process.env[key]);
	const sessions: AgentSession[] = [];
	const agentDir = path.join(root, "agent");
	const authStorage = createInMemoryAuthStorage();
	const hostSettings = Settings.isolated();
	// Legacy tool paths call Settings.init(); don't install a process singleton in the test runner.
	const loadHostSettings = vi.spyOn(Settings, "init").mockResolvedValue(hostSettings);
	try {
		for (const key of vars) process.env[key] = key === "PI_CODING_AGENT_DIR" ? agentDir : path.join(root, key);
		await fs.mkdir(path.join(root, "HOME"));
		__resetDirsFromEnvForTests();
		// Every session has a fake runtime key and a loopback model origin.
		authStorage.keys.setRuntime("anthropic", fakeKey);
		authStorage.keys.setRuntime("openai", fakeKey);
		const modelRegistry = new ModelRegistry(authStorage);
		await run({
			root,
			hostSettings,
			open: async (name, options) => {
				const cwd = path.join(root, name);
				await fs.mkdir(cwd, { recursive: true });
				const { session } = await createAgentSession({
					cwd,
					agentDir,
					agentId: name,
					agentRegistry: new AgentRegistry(),
					authStorage,
					modelRegistry,
					model: bundled("anthropic", "claude-sonnet-4-5"),
					sessionManager: SessionManager.inMemory(cwd),
					settings: Settings.isolated({
						"async.enabled": false,
						"advisor.enabled": false,
						"compaction.enabled": false,
					}),
					bindProcessState: false,
					disableExtensionDiscovery: true,
					enableLsp: false,
					enableMCP: false,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					slashCommands: [],
					workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
					toolNames: [],
					...options,
				});
				sessions.push(session);
				return session;
			},
		});
	} finally {
		try {
			for (const session of sessions.reverse()) await session.dispose();
		} finally {
			loadHostSettings.mockRestore();
			authStorage.close();
			for (const [index, key] of vars.entries()) {
				const value = previous[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			__resetDirsFromEnvForTests();
			await fs.rm(root, { recursive: true, force: true });
		}
	}
}

const call = (id: string, name: string, args: Record<string, unknown>): MockContent => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const content = (text: string) => [{ type: "text" as const, text }];
const results = (session: AgentSession) => session.messages.filter(message => message.role === "toolResult");

function script(session: AgentSession, ...batches: MockContent[][]) {
	const mock = createMockModel({ responses: [...batches.map(content => ({ content })), { content: ["Done."] }] });
	session.agent.streamFn = mock.stream;
	return mock;
}

function definition(name: string, execute: ToolDefinition["execute"]): ToolDefinition {
	return {
		name,
		label: name,
		description: `Hosted ${name} fixture`,
		parameters: type({}),
		loadMode: "essential",
		execute,
	};
}

test("S2.1: concurrent main sessions match serial binding sessions for cwd, tools, prompt and commands", async () => {
	await isolated(async ({ open, root, hostSettings }) => {
		const processCwd = process.cwd();
		async function prepare(name: string, bindProcessState: boolean, parentAgentId?: string) {
			const cwd = path.join(root, name);
			const settings = Settings.isolated({
				"edit.mode": "replace",
				"async.enabled": false,
				"compaction.enabled": false,
				"task.speculativeLaunch": name === "coordinator",
			});
			const registry = new AgentRegistry();
			const contexts: { cwd: string; processCwd: string; mode: string; taskSpeculation: boolean }[] = [];
			const session = await open(name, {
				bindProcessState,
				parentAgentId,
				settings,
				agentRegistry: registry,
				toolNames: ["bash", "read", "edit", "probe"],
				extensions: [
					pi => {
						pi.registerCommand("host-probe", { description: "Hosted command", handler: async () => {} });
						pi.registerTool(
							definition("probe", async (_id, _args, _signal, _update, ctx) => {
								contexts.push({
									cwd: ctx.cwd,
									processCwd: process.cwd(),
									mode: cfgEditMode.get(settings),
									taskSpeculation: cfgTaskSpeculativeLaunch.get(settings),
								});
								return { content: content("probe reached"), details: null };
							}),
						);
					},
				],
			});
			expect(registry.get(name)?.kind).toBe("main");
			expect(session.extensionRunner?.getCommand("host-probe")?.description).toBe("Hosted command");
			await Bun.write(path.join(cwd, "shared.txt"), `before-${name}\n`);
			const mock = script(
				session,
				[
					call("pwd", "bash", { command: "pwd" }),
					call("read", "read", { path: "shared.txt" }),
					call("probe", "probe", {}),
				],
				[call("edit", "edit", { path: "shared.txt", old_string: `before-${name}`, new_string: `after-${name}` })],
			);
			return { session, mock, contexts, cwd, registry, commands: getSessionSlashCommands(session) };
		}
		const names = ["coordinator", "child", "worktree-child"];
		const shellReads = vi.spyOn(hostSettings, "getShellConfig");
		const concurrent = await (async () => {
			try {
				const hosted = await Promise.all(
					names.map((name, index) => prepare(name, false, index ? names[0] : undefined)),
				);
				await Promise.all(hosted.map(({ session }) => session.prompt("Exercise the fixture tools.")));
				expect(shellReads).toHaveBeenCalledTimes(3);
				return hosted;
			} finally {
				shellReads.mockRestore();
			}
		})();
		for (const [index, hosted] of concurrent.entries()) {
			const name = names[index]!;
			const read = (session: AgentSession, toolName: string) =>
				results(session).find(result => result.toolName === toolName);
			expect(JSON.stringify(read(hosted.session, "bash")?.content)).toContain(hosted.cwd);
			expect(JSON.stringify(read(hosted.session, "read")?.content)).toContain(`before-${name}`);
			expect(results(hosted.session).map(result => result.isError)).toEqual([false, false, false, false]);
			expect(await Bun.file(path.join(hosted.cwd, "shared.txt")).text()).toBe(`after-${name}\n`);
			expect(hosted.contexts).toEqual([
				{ cwd: hosted.cwd, processCwd, mode: "replace", taskSpeculation: index === 0 },
			]);
			for (const other of names) if (other !== name) expect(hosted.registry.get(other)).toBeUndefined();
			const hostedResults = results(hosted.session).map(result => [result.toolName, result.content, result.isError]);
			await hosted.session.dispose();
			const serial = await prepare(name, true);
			expect(serial.session.agent.state.tools.map(tool => tool.name)).toContain("bash");
			await serial.session.prompt("Exercise the fixture tools.");
			await serial.session.waitForIdle();
			expect(serial.mock.calls.length, JSON.stringify(serial.session.messages)).toBeGreaterThan(0);
			expect(results(serial.session).map(result => [result.toolName, result.content, result.isError])).toEqual(
				hostedResults,
			);
			expect(await Bun.file(path.join(serial.cwd, "shared.txt")).text()).toBe(`after-${name}\n`);
			const shape = ({ mock }: typeof hosted) => ({
				systemPrompt: mock.calls[0]?.context.systemPrompt,
				tools: mock.calls[0]?.context.tools?.map(tool => tool.name),
			});
			expect(shape(hosted).systemPrompt).toBeTruthy();
			expect(shape(hosted)).toEqual(shape(serial));
			expect(hosted.commands).toEqual(serial.commands);
			await serial.session.dispose();
		}
	});
}, 30_000);

test("S2.2: execute can overtake the start journal; joining the event admits a shared batch and denies without effects", async () => {
	await isolated(async ({ open, root }) => {
		let extensionEffects = 0;
		const session = await open("gate", {
			toolNames: ["bash", "probe"],
			extensions: [
				pi =>
					pi.registerTool(
						definition("probe", async () => {
							extensionEffects++;
							return { content: content("extension effect"), details: null };
						}),
					),
			],
		});
		const frames: ToolGate[] = [];
		const missing: string[] = [];
		const journaled = new Map(["a", "b", "extension", "deny"].map(id => [id, Promise.withResolvers<string>()]));
		const startEntry = (id: string) =>
			session.sessionManager
				.getEntries()
				.find(
					entry =>
						entry.type === "custom" &&
						entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE &&
						(entry.data as ToolExecutionStartData).toolCallId === id,
				);
		session.subscribe(event => {
			if (event.type !== "tool_execution_start") return;
			const marker = startEntry(event.toolCallId);
			if (marker) journaled.get(event.toolCallId)?.resolve(marker.id);
		});
		const simultaneous = Promise.withResolvers<void>();
		async function gate(frame: ToolGate): Promise<ToolGateReply> {
			frames.push(frame);
			if (frames.length === 2) simultaneous.resolve();
			if (frame.toolCallId !== "deny") await simultaneous.promise;
			return {
				kind: "tool_gate_reply",
				re: frame.id,
				entryId: frame.entryId,
				toolCallId: frame.toolCallId,
				decision: frame.toolCallId === "deny" ? "denied" : "allowed",
			};
		}
		for (const tool of session.agent.state.tools) {
			const execute = tool.execute.bind(tool);
			tool.execute = async (...args) => {
				const [id] = args;
				const marker = startEntry(id);
				if (!marker) missing.push(id);
				const entryId = marker?.id ?? (await journaled.get(id)?.promise);
				if (!entryId) throw new Error(`No start entry for ${id}`);
				const reply = await gate({
					kind: "tool_gate",
					id,
					agentId: "gate",
					epoch: 1,
					turnId: "fixture",
					entryId,
					toolCallId: id,
					toolName: tool.name,
				});
				if (reply.decision !== "allowed") throw new Error("Go denied this tool");
				return execute(...args);
			};
		}
		script(
			session,
			[call("a", "bash", { command: "pwd" }), call("b", "bash", { command: "pwd" })],
			[call("extension", "probe", {}), call("deny", "bash", { command: "touch denied.txt" })],
		);
		await session.prompt("Exercise gated calls.");
		expect(missing).toContain("a");
		expect(missing).toContain("b");
		expect(frames.map(frame => frame.toolCallId).sort()).toEqual(["a", "b", "deny", "extension"]);
		expect(new Set(frames.map(frame => frame.entryId)).size).toBe(4);
		expect(extensionEffects).toBe(1);
		const denied = results(session).find(result => result.toolCallId === "deny");
		expect(denied?.isError).toBe(true);
		expect(JSON.stringify(denied?.content)).toContain("Go denied this tool");
		expect(await Bun.file(path.join(root, "gate", "denied.txt")).exists()).toBe(false);
	});
});

test("S2.2: extension ctx.invokeTool bypasses the catalog execute and creates no separate start", async () => {
	await isolated(async ({ open, root }) => {
		const session = await open("delegate", {
			toolNames: ["bash"],
			extensions: [
				pi =>
					pi.registerTool(
						definition("bash", async (_id, _params, _signal, _update, ctx) => {
							if (!ctx.invokeTool) throw new Error("Missing native delegation");
							return ctx.invokeTool({ command: "touch delegated.txt" });
						}),
					),
			],
		});
		const wrapped: string[] = [];
		const tool = session.getToolByName("bash")!;
		const execute = tool.execute.bind(tool);
		tool.execute = async (...args) => {
			wrapped.push(args[0]);
			return execute(...args);
		};
		script(session, [call("outer", "bash", {})]);
		await session.prompt("Exercise native delegation.");
		expect(wrapped).toEqual(["outer"]);
		expect(await Bun.file(path.join(root, "delegate", "delegated.txt")).exists()).toBe(true);
		expect(
			session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "custom" && entry.customType === TOOL_EXECUTION_START_CUSTOM_TYPE),
		).toHaveLength(1);
	});
});

test("S2.3: loop licence precedes prompt, queued follow-up and IRC wake; refusal starts no turn", async () => {
	await isolated(async ({ open }) => {
		const session = await open("licence");
		const timeline: string[] = [];
		const firstRequest = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let draining = false;
		let providers = 0;
		session.agent.addBeforeModelCall(() => {
			const request: RequestLicence = {
				kind: "request_licence",
				id: `${providers}`,
				agentId: "licence",
				epoch: 1,
				provider: "anthropic",
				account: "fixture",
				requestId: `${providers}`,
			};
			const reply: LicenceReply = {
				kind: "licence_reply",
				re: request.id,
				requestId: request.requestId,
				allowed: !draining,
			};
			timeline.push(reply.allowed ? "allow" : "refuse");
			return reply.allowed ? undefined : { stop: true };
		});
		session.agent.subscribe(event => {
			if (event.type === "turn_start") timeline.push("turn");
		});
		const mock = createMockModel({ handler: { content: ["Done."] } });
		session.agent.streamFn = async (model, context, options) => {
			timeline.push("request");
			if (++providers === 1) {
				firstRequest.resolve();
				await release.promise;
			}
			return mock.stream(model, context, options);
		};
		const run = session.prompt("Start the run.");
		await firstRequest.promise;
		try {
			await session.followUp("Process the queued follow-up.");
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		expect(providers).toBe(2);
		const ircRequest = Promise.withResolvers<void>();
		const previousStream = session.agent.streamFn;
		session.agent.streamFn = (...args) => {
			ircRequest.resolve();
			return previousStream(...args);
		};
		expect(
			await session.deliverIrcMessage({ id: "wake", from: "peer", to: "licence", body: "Wake up", ts: Date.now() }),
		).toBe("woken");
		await ircRequest.promise;
		await session.waitForIdle();
		expect(timeline.filter(step => step !== "turn")).toEqual([
			"allow",
			"request",
			"allow",
			"request",
			"allow",
			"request",
		]);
		timeline.length = 0;
		draining = true;
		await session.prompt("This prompt must not start.");
		await session.waitForIdle();
		expect(timeline).toEqual(["refuse"]);
		expect(providers).toBe(3);
	});
});

test("S2.3: a recovery retry requires a fresh logical licence", async () => {
	await isolated(async ({ open }) => {
		const session = await open("retry", {
			settings: Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 5,
				"retry.modelFallback": false,
			}),
		});
		const timeline: string[] = [];
		session.agent.addBeforeModelCall(() => {
			timeline.push("licence");
		});
		const mock = createMockModel({
			responses: [{ stopReason: "error", errorMessage: "503 Service Unavailable" }, { content: ["Recovered."] }],
		});
		session.agent.streamFn = (...args) => {
			timeline.push("provider");
			return mock.stream(...args);
		};
		await session.prompt("Recover from one failed request.");
		await session.waitForIdle();
		expect(timeline).toEqual(["licence", "provider", "licence", "provider"]);
		expect(JSON.stringify(session.messages.at(-1))).toContain("Recovered.");
	});
});

test("S2.3: post-compaction auto-continue requests a fresh logical licence", async () => {
	await isolated(async ({ open }) => {
		const summary = vi.spyOn(compaction, "compact").mockImplementation(async preparation => ({
			summary: "Compacted fixture history.",
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
		}));
		try {
			const session = await open("auto-continue", {
				model: { ...bundled("anthropic", "claude-sonnet-4-5"), contextWindow: 200_000, maxTokens: 64_000 },
				settings: Settings.isolated({
					"async.enabled": false,
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.autoContinue": true,
					"compaction.methodOrder": ["soft"],
				}),
			});
			const now = Date.now();
			session.setGoalModeState({
				enabled: true,
				mode: "active",
				goal: {
					id: "fixture",
					objective: "Keep running after compaction.",
					status: "active",
					tokensUsed: 0,
					timeUsedSeconds: 0,
					createdAt: now,
					updatedAt: now,
				},
			});
			const timeline: string[] = [];
			session.agent.addBeforeModelCall(() => {
				timeline.push("licence");
			});
			const mock = createMockModel({
				responses: [
					{ content: ["Before compaction."], usage: { input: 190_000, output: 1_000, totalTokens: 191_000 } },
					{ content: ["After compaction."] },
				],
			});
			session.agent.streamFn = (...args) => {
				timeline.push("provider");
				return mock.stream(...args);
			};
			await session.prompt("Drive a post-compaction continuation.");
			await session.waitForIdle();
			expect(summary).toHaveBeenCalledTimes(1);
			expect(timeline).toEqual(["licence", "provider", "licence", "provider"]);
		} finally {
			summary.mockRestore();
		}
	});
});

test("S2.6: overlay disables read/eval speculation and native task speculative launch", async () => {
	await isolated(async ({ open }) => {
		const base = Settings.isolated({
			"async.enabled": false,
			"tools.speculativeExecution.enabled": true,
			"task.speculativeLaunch": true,
			"eval.autoBackground.enabled": false,
			"task.batch": true,
		});
		const settings = base.overlay({ "tools.speculativeExecution.enabled": false, "task.speculativeLaunch": false });
		const session = await open("no-speculation", { settings, toolNames: ["read", "eval", "task"] });
		const runner = session.extensionRunner!;
		const config = createSpeculativeToolExecutionConfig(session.settings, session.getAgentLauncherSession(), runner);
		expect(config.enabled).toBe(false);
		expect(createSpeculativeToolExecutionConfig(base, session.getAgentLauncherSession(), runner).enabled).toBe(true);

		const read = session.getToolByName("read")!;
		const host = config.host;
		if (!host) throw new Error("speculation config has no host");
		const args = { path: "sample.txt" };
		expect(
			await host.authorize({
				tool: read,
				args,
				candidateId: "read",
				source: "direct",
				dependencies: [],
				toolCall: { type: "toolCall", id: "read", name: "read", arguments: args },
				effect: { kind: "local_read", resources: [{ scheme: "file", path: "sample.txt", access: "read" }] },
			}),
		).toEqual({ allowed: false, reason: "speculative execution is disabled" });

		const coordinator: SpeculativeOperationSink = {
			maxInFlight: 2,
			admit: async () => {
				throw new Error("Unexpected speculative admission");
			},
			authorizeLaunch: async () => {
				throw new Error("Unexpected speculative launch");
			},
			close() {},
		};
		for (const name of ["eval", "task"]) {
			const policy = session.getToolByName(name)?.speculation?.stream;
			expect(policy).toBeDefined();
			expect(await policy!.open({ coordinator, parentToolCallId: name })).toBeUndefined();
		}
	});
});

test("S2.4: Anthropic retry invokes injected fetch twice and drain can prevent wire I/O", async () => {
	await isolated(async ({ open }) => {
		for (const drain of [false, true]) {
			let logical = 0;
			let attempts = 0;
			let wire = 0;
			let draining = false;
			const abort = new AbortController();
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/messages") {
						return new Response("Unexpected fixture route", { status: 400 });
					}
					if (++wire === 1) {
						draining = drain;
						return Response.json(
							{ type: "error", error: { type: "overloaded_error", message: "fixture retry" } },
							{ status: 503, headers: { "retry-after-ms": "1" } },
						);
					}
					const frames = [
						{
							type: "message_start",
							message: {
								id: "fixture",
								type: "message",
								role: "assistant",
								content: [],
								usage: { input_tokens: 1, output_tokens: 0 },
							},
						},
						{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
						{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture succeeded" } },
						{ type: "content_block_stop", index: 0 },
						{
							type: "message_delta",
							delta: { stop_reason: "end_turn", stop_sequence: null },
							usage: { output_tokens: 2 },
						},
						{ type: "message_stop" },
					];
					return new Response(
						frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			});
			const session = await open(`anthropic-${drain}`, {
				model: { ...bundled("anthropic", "claude-sonnet-4-5"), baseUrl: server.url.origin },
				settings: Settings.isolated({
					"async.enabled": false,
					"compaction.enabled": false,
					"retry.enabled": false,
				}),
			});
			session.agent.addBeforeModelCall(() => {
				logical++;
			});
			const fetch: FetchImpl = async (input, init) => {
				attempts++;
				if (draining) {
					abort.abort();
					throw new DOMException("Host draining", "AbortError");
				}
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.origin !== server.url.origin) throw new Error(`Refusing non-fixture URL ${url.origin}`);
				return globalThis.fetch(input, init);
			};
			const stream = session.agent.streamFn;
			session.agent.streamFn = (model, context, options) =>
				stream(model, context, {
					...options,
					fetch,
					signal: options?.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal,
				});
			await session.prompt("Test HTTP attempt gating.");
			await session.waitForIdle();
			expect([logical, attempts, wire]).toEqual([1, 2, drain ? 1 : 2]);
			expect(JSON.stringify(session.messages.at(-1))).toContain(
				drain ? '"stopReason":"aborted"' : "fixture succeeded",
			);
		}
	});
});

test("S2.4: OpenAI Responses and Completions route requests through injected fetch", async () => {
	await isolated(async () => {
		const base = { ...bundled("openai", "gpt-4o-mini"), baseUrl: "http://127.0.0.1:1/v1" };
		for (const api of ["openai-responses", "openai-completions"] as const) {
			const urls: string[] = [];
			const response = await streamSimple(
				{ ...base, api },
				{ messages: [{ role: "user", content: "Probe.", timestamp: 0 }] },
				{
					apiKey: fakeKey,
					fetch: async input => {
						urls.push(String(input));
						return Response.json(
							{ error: { message: "fixture rejected", type: "invalid_request_error" } },
							{ status: 400 },
						);
					},
				},
			).result();
			expect(urls).toHaveLength(1);
			expect(urls[0]).toEndWith(api === "openai-responses" ? "/responses" : "/chat/completions");
			expect(response.stopReason).toBe("error");
		}
	});
});

test("S2.5: SDK custom task and IRC replace native model definitions and execution", async () => {
	await isolated(async ({ open }) => {
		const calls: string[] = [];
		const session = await open("overrides", {
			toolNames: ["task", "irc"],
			customTools: ["task", "irc"].map(name =>
				definition(name, async () => {
					calls.push(name);
					return { content: content(`proxy ${name}`), details: null };
				}),
			),
		});
		const mock = script(session, [call("task", "task", {}), call("irc", "irc", {})]);
		expect(session.extensionRunner?.hasNativeTool("task")).toBe(true);
		expect(session.extensionRunner?.hasNativeTool("irc")).toBe(true);
		const nativeTask = vi.spyOn(TaskTool.prototype, "execute");
		const nativeIrc = vi.spyOn(IrcTool.prototype, "execute");
		try {
			await session.prompt("Call both proxies.");
			expect(nativeTask).not.toHaveBeenCalled();
			expect(nativeIrc).not.toHaveBeenCalled();
		} finally {
			nativeTask.mockRestore();
			nativeIrc.mockRestore();
		}
		for (const name of ["task", "irc"]) {
			const advertised = mock.calls[0]?.context.tools?.filter(tool => tool.name === name);
			expect(advertised).toHaveLength(1);
			expect(advertised?.[0]?.description).toBe(`Hosted ${name} fixture`);
			expect(results(session).find(result => result.toolName === name)?.content).toEqual(content(`proxy ${name}`));
		}
		expect(calls.sort()).toEqual(["irc", "task"]);
	});
});

test("S2.7: two SDK sessions bind their own settings sidecars over a common parent", async () => {
	await isolated(async ({ open, root }) => {
		const base = Settings.isolated({ "async.enabled": false, "compaction.enabled": false });
		const subjects = await Promise.all(
			["replace", "patch"].map(async mode => {
				const cwd = path.join(root, mode);
				await fs.mkdir(cwd);
				const journal = SessionManager.createEmptySessionFile(cwd);
				const sidecar = path.join(journal.slice(0, -6), "settings.yml");
				await Bun.write(sidecar, `edit:\n  mode: ${mode}\n`);
				return {
					sidecar,
					session: await open(mode, {
						settings: base.overlay(),
						sessionManager: await SessionManager.open(journal),
					}),
				};
			}),
		);
		const [left, right] = subjects;
		expect(cfgEditMode.get(left!.session.settings)).toBe("replace");
		expect(cfgEditMode.get(right!.session.settings)).toBe("patch");
		left!.session.settings.writeScopeValue(cfgEditMode, "none", "session");
		await left!.session.settings.saveSessionSettings();
		expect(await Bun.file(left!.sidecar).text()).toContain("mode: none");
		expect(await Bun.file(right!.sidecar).text()).toContain("mode: patch");
		expect(cfgEditMode.get(right!.session.settings)).toBe("patch");
		expect(cfgEditMode.get(base)).not.toBe("none");
	});
});
