import { afterEach, describe, expect, it, vi } from "bun:test";
import * as compatAuth from "@oh-my-pi/pi-catalog/compat/auth";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { buildRequest as buildGeminiRequest } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams as buildResponsesParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { RpcSubagentRegistry, resolveOwnedLiveSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isCurrentSessionRosterRef } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionInUseError } from "@oh-my-pi/pi-coding-agent/session/session-lease";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, type TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { readLines, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";

describe("task sibling prompt-cache routing", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// Rows whose parent runs on a different lane than its children: the parent
	// stays on the bundled, non-caching openai/gpt-5.4 lane while the mocked
	// agent definition overrides the siblings onto the row's child lane.
	const unoptedParentLanes: Record<string, readonly [provider: string, modelId: string]> = {
		"unopted parent seeds the Go Luna family key for eligible siblings": ["openai", "gpt-5.4"],
		"unopted parent passes explicit cache lineage to eligible Go Luna siblings": ["openai", "gpt-5.4"],
		"unopted parent keeps an ineligible child on its own wire identity": ["openai", "gpt-5.4"],
	};

	it.each([
		[
			"Muse standard provider-session fallback",
			"muse-code",
			"muse-spark-1.3",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Muse provider-session fallback",
			"muse-code",
			"muse-spark-1.3-contributor",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Wonder provider-session fallback",
			"muse-code",
			"muse-wonder-1.0",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Wonder Contributor provider-session fallback",
			"muse-code",
			"muse-wonder-1.0-contributor",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Wonder Full provider-session fallback",
			"muse-code",
			"muse-wonder-full-1.0",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Wonder Full Contributor provider-session fallback",
			"muse-code",
			"muse-wonder-full-1.0-contributor",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Wonder explicit parent key",
			"muse-code",
			"muse-wonder-full-1.0-contributor",
			"explicit-parent",
			"automatic-parent",
			"explicit-parent:task",
		],
		[
			"Muse explicit parent key",
			"muse-code",
			"muse-spark-1.3-contributor",
			"explicit-parent",
			"automatic-parent",
			"explicit-parent:task",
		],
		["Muse nested lineage", "muse-code", "muse-spark-1.3-contributor", undefined, "root:task", "root:task:task"],
		[
			"Go Muse contributor sibling key",
			"opencode-go",
			"muse-spark-1.3-contributor",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			// The standard Go Muse 1.3 id was never exactly lane-verified;
			// the opt-in covers Contributor 1.3 only, so a standard-id child
			// keeps its own native session identity on the wire.
			"Go Muse standard keeps child keys",
			"opencode-go",
			"muse-spark-1.3",
			undefined,
			undefined,
			undefined,
		],
		[
			"Go Muse 1.2 contributor sibling key",
			"opencode-go",
			"muse-spark-1.2-contributor",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"Go DeepSeek Pro Completions sibling key",
			"opencode-go",
			"deepseek-v4-pro",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			// Verified on the Go Responses lane, so the child now shares the
			// family key while its own conversation id stays per-child.
			"Go Luna sibling key",
			"opencode-go",
			"gpt-6-luna",
			"explicit-parent",
			"automatic-parent",
			"explicit-parent:task",
		],
		["Luna keeps child keys", "openai-codex", "gpt-6-luna", "explicit-parent", "automatic-parent", undefined],
		["OpenAI keeps child keys", "openai", "gpt-5.4", undefined, undefined, undefined],
		["Gemini omits cache keys", "google-antigravity", "gemini-3.8-flash", "explicit-parent", undefined, undefined],
		[
			// Unopted-parent rows: the parent never opts into task caching, yet an
			// agent override onto an eligible lane must still mint one family key
			// both siblings stream on (never on the parent's lane), while an
			// ineligible overridden child keeps its own wire identity.
			"unopted parent seeds the Go Luna family key for eligible siblings",
			"opencode-go",
			"gpt-6-luna",
			undefined,
			undefined,
			"parent-provider-lineage:task",
		],
		[
			"unopted parent passes explicit cache lineage to eligible Go Luna siblings",
			"opencode-go",
			"gpt-6-luna",
			"explicit-parent",
			undefined,
			"explicit-parent:task",
		],
		[
			"unopted parent keeps an ineligible child on its own wire identity",
			"openai-codex",
			"gpt-6-luna",
			"explicit-parent",
			undefined,
			undefined,
		],
	] as const)(
		"%s without sharing child conversation or response state",
		async (_name, provider, modelId, parentCacheKey, parentTaskKey, expected) => {
			using directory = TempDir.createSync("@omp-task-cache-");
			vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
			// Antigravity is paused in its auth rules; its transport stays for when it is turned back on.
			if (provider === "google-antigravity") {
				vi.spyOn(compatAuth, "providerDisabledReason").mockReturnValue(undefined);
			}
			const authStorage = await AuthStorage.create(directory.join("auth.db"));
			const parentOverride = unoptedParentLanes[_name];
			const [parentProvider, parentModelId] = parentOverride ?? [provider, modelId];
			authStorage.keys.setRuntime(
				provider,
				provider === "muse-code"
					? JSON.stringify({ oauthAccessToken: "test-oauth", apiKey: "test-key" })
					: "test-key",
			);
			if (parentOverride && parentProvider !== provider) authStorage.keys.setRuntime(parentProvider, "test-key");
			const modelRegistry = new ModelRegistry(authStorage, directory.join("models.yml"), {
				fetch: async () =>
					Response.json({ data: [{ id: modelId, object: "model", created: 0, owned_by: "meta" }] }),
			});
			if (provider === "muse-code" || provider === "opencode-go")
				await modelRegistry.refreshProvider(provider, "online");
			const model = modelRegistry.find(provider, modelId);
			if (!model) throw new Error(`Model missing from offline catalog fixture: ${provider}/${modelId}`);
			const parentModel = parentOverride ? modelRegistry.find(parentProvider, parentModelId) : model;
			if (!parentModel)
				throw new Error(`Model missing from offline catalog fixture: ${parentProvider}/${parentModelId}`);
			const requests: Array<{
				modelId: string;
				sessionId: string | undefined;
				cacheKey: string | undefined;
				state: Map<string, ProviderSessionState> | undefined;
				hasSiblingResponseState: boolean | undefined;
				wireKey: unknown;
			}> = [];
			const realCreateSession = sdk.createAgentSession;
			vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
				agents: [
					{
						name: "task",
						description: "Review",
						systemPrompt: "Review the assignment.",
						source: "bundled",
						...(parentOverride ? { model: [`${provider}/${modelId}`] } : {}),
					},
				],
				projectAgentsDir: null,
			});
			vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
				const result = await realCreateSession(options);
				sessions.push(result.session);
				return result;
			});
			const mock = createMockModel({
				handler: { content: [{ type: "toolCall", name: "yield", arguments: { data: { findings: [] } } }] },
			});
			const followup = createMockModel({ handler: { content: [{ type: "text", text: "Review complete." }] } });
			const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slowMode) =>
				realSettingsStream(
					settings,
					async (requestModel, context, streamOptions) => {
						const cacheOptions = {
							sessionId: streamOptions?.sessionId,
							promptCacheKey: streamOptions?.promptCacheKey,
							providerSessionState: streamOptions?.providerSessionState,
						};
						let wireKey: unknown;
						if (requestModel.api === "openai-codex-responses") {
							wireKey = (
								await buildTransformedCodexRequestBody(
									requestModel as Model<"openai-codex-responses">,
									context,
									cacheOptions,
								)
							).prompt_cache_key;
						} else if (requestModel.api === "openai-responses") {
							wireKey = buildResponsesParams(
								requestModel as Model<"openai-responses">,
								context,
								cacheOptions,
								undefined,
							).params.prompt_cache_key;
						} else if (requestModel.api === "google-gemini-cli") {
							const request = buildGeminiRequest(
								requestModel as Model<"google-gemini-cli">,
								context,
								"test-project",
								cacheOptions,
								true,
							);
							wireKey = JSON.stringify(request).includes('"prompt_cache_key"');
						}
						requests.push({
							modelId: requestModel.id,
							sessionId: streamOptions?.sessionId,
							cacheKey: streamOptions?.promptCacheKey,
							state: streamOptions?.providerSessionState,
							hasSiblingResponseState: streamOptions?.providerSessionState?.has("test-response-state"),
							wireKey,
						});
						streamOptions?.providerSessionState?.set("test-response-state", { close() {} });
						return (requests.length <= 2 ? mock : followup).stream(requestModel, context, streamOptions);
					},
					slowMode,
				),
			);
			try {
				const { session: parent } = await sdk.createAgentSession({
					agentId: `CacheParent${Bun.randomUUIDv7()}`,
					cwd: directory.path(),
					agentDir: directory.path(),
					authStorage,
					modelRegistry,
					model: parentModel,
					providerSessionId: "parent-provider-lineage",
					providerPromptCacheKey: parentCacheKey,
					taskPromptCacheKey: parentTaskKey,
					sessionManager: SessionManager.create(directory.path(), directory.join("parent")),
					settings: Settings.isolated({
						"async.enabled": false,
						"task.structured": true,
						"marketplace.autoUpdate": "off",
						"compaction.enabled": false,
					}),
					toolNames: ["task"],
					spawns: "*",
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					rules: [],
					enableMCP: false,
					enableLsp: false,
				});
				const tool = parent.getToolByName("task") as TaskTool;
				for (const name of ["SiblingA", "SiblingB"]) {
					const result = await tool.execute(name, {
						name,
						task: `Review ${name}.`,
						outputSchema: {},
					});
					expect(result.isError, JSON.stringify(result)).not.toBe(true);
					expect(result.details?.results[0]?.exitCode, JSON.stringify(result)).toBe(0);
				}
				expect(requests).toHaveLength(2);
				expect(requests.map(request => request.modelId)).toEqual([modelId, modelId]);
				expect(requests.map(request => request.cacheKey)).toEqual([expected, expected]);
				expect(requests[0]?.sessionId).not.toBe(requests[1]?.sessionId);
				expect(requests[0]?.sessionId).not.toBe("parent-provider-lineage");
				expect(requests.map(request => request.hasSiblingResponseState)).toEqual([false, false]);
				expect(requests[0]?.state).toBeInstanceOf(Map);
				expect(requests[1]?.state).toBeInstanceOf(Map);
				expect(requests[0]?.state).not.toBe(requests[1]?.state);
				if (model.api !== "openai-completions" && model.api !== "anthropic-messages") {
					expect(requests.map(request => request.wireKey)).toEqual(
						provider === "google-antigravity"
							? [false, false]
							: requests.map(request => expected ?? request.sessionId),
					);
				}
				if (provider === "openai" || provider === "openai-codex") {
					const childHandle = AgentRegistry.global()
						.list()
						.find(candidate => candidate.session && candidate.session !== parent)?.session;
					if (!childHandle) throw new Error("Expected a live Task child");
					const child = localSession(childHandle);
					const originalKey = child.agent.sessionId;
					const originalFile = child.sessionManager.getSessionFile();
					if (!originalFile) throw new Error("Expected a persisted Task child");
					expect(await child.fork(undefined, { requireIdle: true })).toBe(true);
					await child.prompt("Continue after forking.");
					expect(requests.at(-1)?.wireKey).toBe(originalKey);
					expect(requests.at(-1)?.sessionId).not.toBe(originalKey);
					await child.sessionManager.flush();
					const forkFile = child.sessionManager.getSessionFile()!;
					await child.dispose();
					const forked = await SessionManager.forkFrom(originalFile, directory.path(), directory.join("fork"));
					const reopened = await SessionManager.open(forkFile, directory.path());
					for (const sessionManager of [forked, reopened]) {
						const { session } = await sdk.createAgentSession({
							agentId: `CopiedReview${sessions.length}`,
							cwd: directory.path(),
							agentDir: directory.path(),
							authStorage,
							modelRegistry,
							sessionManager,
							settings: parent.settings,
							disableExtensionDiscovery: true,
							skills: [],
							contextFiles: [],
							promptTemplates: [],
							rules: [],
							enableMCP: false,
							enableLsp: false,
						});
						await session.prompt("Continue the copied review.");
						expect(requests.at(-1)?.wireKey).toBe(originalKey);
						expect(requests.at(-1)?.sessionId).not.toBe(originalKey);
						expect(sessionManager.getHeader()?.taskPromptCacheKey).toBeUndefined();
					}
				}
				if (_name === "Muse provider-session fallback") {
					const ref = AgentRegistry.global()
						.list()
						.find(candidate => candidate.session && candidate.session !== parent);
					if (!ref?.session || !ref.sessionFile) throw new Error("Expected a revivable Task child");
					await localSession(ref.session).sessionManager.setTaskPromptCacheKey("persisted:task");
					const lifecycle = AgentLifecycleManager.global();
					await lifecycle.park(ref.id);
					const restored = localSession(await lifecycle.ensureLive(ref.id));
					await restored.prompt("Continue the review.");
					expect(requests.findLast(request => request.sessionId === restored.agent.sessionId)?.wireKey).toBe(
						"persisted:task",
					);
					await lifecycle.park(ref.id);
					const records = Bun.JSONL.parse(await Bun.file(ref.sessionFile).text()) as Array<{
						type: string;
						taskPromptCacheKey?: string;
					}>;
					for (const record of records) {
						if (record.type === "session") delete record.taskPromptCacheKey;
					}
					await Bun.write(ref.sessionFile, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
					const withoutCandidate = localSession(await lifecycle.ensureLive(ref.id));
					await withoutCandidate.prompt("Continue without inherited affinity.");
					expect(
						requests.findLast(request => request.sessionId === withoutCandidate.agent.sessionId)?.wireKey,
					).toBe(withoutCandidate.agent.sessionId);
				}
			} finally {
				await Promise.all(sessions.splice(0).map(session => session.dispose()));
				authStorage.close();
			}
		},
	);

	// Two independent parents both pin the explicit empty provider cache key:
	// the SDK must hand that empty lineage to the Task boundary verbatim, and
	// the executor must not derive a shared ":task" family candidate from it —
	// each child keeps its own wire identity instead of coalescing every
	// empty-lineage parent onto one cache family.
	it("explicit empty parent lineage keeps independent parents' children on their own wire identity", async () => {
		using directory = TempDir.createSync("@omp-task-cache-empty-");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
		const authStorage = await AuthStorage.create(directory.join("auth.db"));
		authStorage.keys.setRuntime("opencode-go", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, directory.join("models.yml"), {
			fetch: async () =>
				Response.json({ data: [{ id: "gpt-6-luna", object: "model", created: 0, owned_by: "meta" }] }),
		});
		await modelRegistry.refreshProvider("opencode-go", "online");
		const model = modelRegistry.find("opencode-go", "gpt-6-luna");
		if (!model) throw new Error("Model missing from offline catalog fixture: opencode-go/gpt-6-luna");
		const requests: Array<{
			sessionId: string | undefined;
			cacheKey: string | undefined;
			wireKey: unknown;
		}> = [];
		const realCreateSession = sdk.createAgentSession;
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "Review",
					systemPrompt: "Review the assignment.",
					source: "bundled",
				},
			],
			projectAgentsDir: null,
		});
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const result = await realCreateSession(options);
			sessions.push(result.session);
			return result;
		});
		const mock = createMockModel({
			handler: { content: [{ type: "toolCall", name: "yield", arguments: { data: { findings: [] } } }] },
		});
		const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slowMode) =>
			realSettingsStream(
				settings,
				async (requestModel, context, streamOptions) => {
					const cacheOptions = {
						sessionId: streamOptions?.sessionId,
						promptCacheKey: streamOptions?.promptCacheKey,
						providerSessionState: streamOptions?.providerSessionState,
					};
					const wireKey = buildResponsesParams(
						requestModel as Model<"openai-responses">,
						context,
						cacheOptions,
						undefined,
					).params.prompt_cache_key;
					requests.push({
						sessionId: streamOptions?.sessionId,
						cacheKey: streamOptions?.promptCacheKey,
						wireKey,
					});
					return mock.stream(requestModel, context, streamOptions);
				},
				slowMode,
			),
		);
		try {
			for (const suffix of ["a", "b"]) {
				// Registry ownership is keyed by the invocation id, so each
				// independent parent's spawn needs its own id; the agent type
				// stays "task", keeping the derived family key ":task".
				const lineage = `parent-lineage-${suffix}`;
				const childName = `sibling-${suffix}`;
				const { session: parent } = await sdk.createAgentSession({
					agentId: `CacheParent${Bun.randomUUIDv7()}`,
					cwd: directory.path(),
					agentDir: directory.path(),
					authStorage,
					modelRegistry,
					model,
					providerSessionId: lineage,
					providerPromptCacheKey: "",
					sessionManager: SessionManager.create(directory.path(), directory.join(lineage)),
					settings: Settings.isolated({
						"async.enabled": false,
						"task.structured": true,
						"marketplace.autoUpdate": "off",
						"compaction.enabled": false,
					}),
					toolNames: ["task"],
					spawns: "*",
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					rules: [],
					enableMCP: false,
					enableLsp: false,
				});
				// The explicit empty key survives the nullish fallbacks into the Task
				// boundary verbatim; only the derivation step may decline to use it.
				expect(parent.getPromptCacheKeyForModel(parent.agent.state.model)).toBe("");
				const tool = parent.getToolByName("task") as TaskTool;
				const result = await tool.execute(childName, {
					name: childName,
					task: "Review the sibling.",
					outputSchema: {},
				});
				expect(result.isError, JSON.stringify(result)).not.toBe(true);
				expect(result.details?.results[0]?.exitCode, JSON.stringify(result)).toBe(0);
			}
			expect(requests).toHaveLength(2);
			// Break caught: deriving `${empty}:${agent.name}` yields ":task" for
			// every empty-lineage parent, coalescing unrelated families. Eligible
			// children instead keep their own wire identity (no family key).
			expect(requests.map(request => request.cacheKey)).toEqual([undefined, undefined]);
			expect(requests[0]?.sessionId).not.toBe(requests[1]?.sessionId);
			expect(requests.map(request => request.sessionId)).not.toContain("parent-lineage-a");
			expect(requests.map(request => request.sessionId)).not.toContain("parent-lineage-b");
			expect(requests.map(request => request.wireKey)).toEqual(requests.map(request => request.sessionId));
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	// Shared fixture for the stash-lifecycle regressions: a real Task child
	// spawns on the parent's unopted openai lane (the executor stashes the
	// parent-derived family candidate without seeding the persisted header copy
	// for an ineligible initial model), the opted opencode-go Luna lane is
	// available for runtime switches, and the stream wrapper records the real
	// Responses wire `prompt_cache_key` of every request.
	async function createUnoptedTaskFixture(directory: TempDir) {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
		const authStorage = await AuthStorage.create(directory.join("auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("opencode-go", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, directory.join("models.yml"), {
			fetch: async () =>
				Response.json({ data: [{ id: "gpt-6-luna", object: "model", created: 0, owned_by: "meta" }] }),
		});
		await modelRegistry.refreshProvider("opencode-go", "online");
		const initialModel = modelRegistry.find("openai", "gpt-5.4");
		const optedModel = modelRegistry.find("opencode-go", "gpt-6-luna");
		if (!initialModel) throw new Error("Model missing from offline catalog fixture: openai/gpt-5.4");
		if (!optedModel) throw new Error("Model missing from offline catalog fixture: opencode-go/gpt-6-luna");
		const sessionSettings = Settings.isolated({
			"async.enabled": false,
			"task.structured": true,
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
		});
		const requests: Array<{
			sessionId: string | undefined;
			cacheKey: string | undefined;
			wireKey: unknown;
			state: Map<string, ProviderSessionState> | undefined;
		}> = [];
		const realCreateSession = sdk.createAgentSession;
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "Review",
					systemPrompt: "Review the assignment.",
					spawns: "*",
					source: "bundled",
				},
			],
			projectAgentsDir: null,
		});
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
			const result = await realCreateSession(options);
			sessions.push(result.session);
			return result;
		});
		const taskMock = createMockModel({
			handler: { content: [{ type: "toolCall", name: "yield", arguments: { data: { findings: [] } } }] },
		});
		const chatMock = createMockModel({ handler: { content: [{ type: "text", text: "Review complete." }] } });
		let inTaskExecute = false;
		const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slowMode) =>
			realSettingsStream(
				settings,
				async (model, context, options) => {
					const cacheOptions = {
						sessionId: options?.sessionId,
						promptCacheKey: options?.promptCacheKey,
						providerSessionState: options?.providerSessionState,
					};
					requests.push({
						sessionId: options?.sessionId,
						cacheKey: options?.promptCacheKey,
						wireKey: buildResponsesParams(model as Model<"openai-responses">, context, cacheOptions, undefined)
							.params.prompt_cache_key,
						state: options?.providerSessionState,
					});
					return (inTaskExecute ? taskMock : chatMock).stream(model, context, options);
				},
				slowMode,
			),
		);
		async function createParent(lineage: string, model: Model, explicitKey?: string, subagentEventBus?: EventBus) {
			const { session } = await sdk.createAgentSession({
				agentId: `CacheParent${Bun.randomUUIDv7()}`,
				cwd: directory.path(),
				subagentEventBus,
				agentDir: directory.path(),
				authStorage,
				modelRegistry,
				model,
				providerSessionId: lineage,
				providerPromptCacheKey: explicitKey,
				sessionManager: SessionManager.create(directory.path(), directory.join(lineage)),
				settings: sessionSettings,
				toolNames: ["task"],
				spawns: "*",
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
			});
			return session;
		}
		async function runTask(tool: TaskTool, name: string) {
			inTaskExecute = true;
			try {
				const result = await tool.execute(name, { name, task: `Review ${name}.`, outputSchema: {} });
				expect(result.isError, JSON.stringify(result)).not.toBe(true);
				expect(result.details?.results[0]?.exitCode, JSON.stringify(result)).toBe(0);
			} finally {
				inTaskExecute = false;
			}
		}
		function childFor(sessionId: string | undefined) {
			const child = sessions.find(session => session.agent.sessionId === sessionId);
			if (!child) throw new Error(`Expected a live Task child for ${sessionId}`);
			return child;
		}
		return {
			authStorage,
			modelRegistry,
			settings: sessionSettings,
			initialModel,
			optedModel,
			requests,
			createParent,
			runTask,
			childFor,
		};
	}

	it("#1052 binds RPC controls to the moved child when queued IRC delays started", async () => {
		using directory = TempDir.createSync("@omp-task-move-rpc-");
		const { authStorage, initialModel, createParent, runTask } = await createUnoptedTaskFixture(directory);
		const events = new EventBus();
		const roster = new RpcSubagentRegistry(events, () => {});
		try {
			const root = await createParent("before", initialModel, undefined, events);
			await root.sessionManager.ensureOnDisk();
			const registry = AgentRegistry.global();
			const bus = IrcBus.global();
			const sync = registry.syncSessionStatus.bind(registry);
			let movedFile: string | undefined;
			let startedFile: string | undefined;
			let controlled = false;
			vi.spyOn(registry, "syncSessionStatus").mockImplementationOnce((id, child) => {
				bus.park({ from: root.getAgentId()!, to: id, body: "queued" });
				vi.spyOn(child, "deliverIrcMessage").mockImplementationOnce(async () => {
					await root.sessionManager.moveTo(directory.path(), directory.join("after"));
					movedFile = child.sessionManager.getSessionFile();
					return "injected";
				});
				return sync(id, child);
			});
			events.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, () => {
				const snapshot = roster.getSubagents()[0];
				if (!snapshot) return;
				startedFile = snapshot.sessionFile;
				controlled = !!resolveOwnedLiveSubagent(roster, snapshot.id);
			});
			await runTask(root.getToolByName("task") as TaskTool, "Child");
			expect(movedFile).toBeDefined();
			expect(startedFile).toBe(movedFile);
			expect(controlled).toBe(true);
		} finally {
			roster.dispose();
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	it("keeps a live child and its next grandchild writing under the moved root", async () => {
		using directory = TempDir.createSync("@omp-task-move-");
		const { authStorage, initialModel, requests, createParent, runTask, childFor } =
			await createUnoptedTaskFixture(directory);
		try {
			const root = await createParent("before", initialModel);
			const manager = root.sessionManager;
			await manager.ensureOnDisk();
			await runTask(root.getToolByName("task") as TaskTool, "Child");
			const child = childFor(requests.at(-1)?.sessionId);
			const oldRoot = manager.getArtifactsDir()!;
			const oldChild = child.sessionManager.getSessionFile()!;
			await runTask(child.getToolByName("task") as TaskTool, "ExistingGrandchild");
			const existing = childFor(requests.at(-1)?.sessionId);
			const oldExisting = existing.sessionManager.getSessionFile()!;
			const before = manager.captureState();
			const destination = directory.join("after");
			await manager.moveTo(directory.path(), destination);

			await child.prompt("Child wrote after the move.");
			await runTask(child.getToolByName("task") as TaskTool, "Grandchild");
			const grandchild = childFor(requests.at(-1)?.sessionId);
			const rootFile = manager.getSessionFile()!;
			const childFile = path.join(manager.getArtifactsDir()!, path.relative(oldRoot, oldChild));
			const existingFile = path.join(manager.getArtifactsDir()!, path.relative(oldRoot, oldExisting));
			const grandchildFile = path.join(childFile.slice(0, -".jsonl".length), `${grandchild.getAgentId()}.jsonl`);
			for (const [session, file, text] of [
				[child, childFile, "Child wrote after the move."],
				[existing, existingFile, "Review ExistingGrandchild."],
				[grandchild, grandchildFile, "Review Grandchild."],
			] as const) {
				const ref = AgentRegistry.global().get(session.getAgentId()!)!;
				expect(session.sessionManager.getSessionFile()).toBe(file);
				expect(ref.sessionFile).toBe(file);
				expect(ref.ownerSessionFile).toBe(rootFile);
				expect(isCurrentSessionRosterRef(ref, rootFile)).toBe(true);
				expect(await Bun.file(file).text()).toContain(text);
			}
			expect(await Bun.file(oldChild).exists()).toBe(false);

			await manager.rollbackMove(before);
			await existing.prompt("Grandchild wrote after the move back.");
			expect(existing.sessionManager.getSessionFile()).toBe(oldExisting);
			expect(await Bun.file(oldExisting).text()).toContain("Grandchild wrote after the move back.");
			expect(await Bun.file(existingFile).exists()).toBe(false);
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	async function saveUnregisteredChild(root: SessionManager): Promise<string> {
		const saved = SessionManager.create(root.getCwd(), root.getArtifactsDir()!);
		try {
			saved.appendMessage({ role: "user", content: "Previously saved sibling", timestamp: Date.now() });
			await saved.ensureOnDisk();
			return saved.getSessionFile()!;
		} finally {
			await saved.close();
		}
	}

	it.each(["/new", "fork", "entry fork", "reload", "switch"] as const)(
		"runs a child's %s after its in-flight move",
		async operation => {
			using directory = TempDir.createSync("@omp-task-move-new-");
			const { authStorage, initialModel, requests, createParent, runTask, childFor } =
				await createUnoptedTaskFixture(directory);
			try {
				const root = await createParent("before", initialModel);
				const manager = root.sessionManager;
				await manager.ensureOnDisk();
				await runTask(root.getToolByName("task") as TaskTool, "Child");
				const childSession = childFor(requests.at(-1)?.sessionId);
				const child = childSession.sessionManager;
				const oldChild = child.getSessionFile()!;
				const oldRoot = manager.getArtifactsDir()!;
				const selected = operation === "switch" ? await saveUnregisteredChild(manager) : undefined;
				const moving = Promise.withResolvers<void>();
				const continueMove = Promise.withResolvers<void>();
				const rename = fs.promises.rename.bind(fs.promises);
				const paused = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
					await rename(from, to);
					if (from === oldRoot) {
						moving.resolve();
						await continueMove.promise;
					}
				});
				const move = manager.moveTo(directory.path(), directory.join("after"));
				await moving.promise;
				const reachedPlacement = Promise.withResolvers<void>();
				const registry = AgentRegistry.global();
				const reserve = registry.reserveSubagentTranscript.bind(registry);
				const watched = vi.spyOn(registry, "reserveSubagentTranscript").mockImplementation((...args) => {
					if (args[0] === childSession.getAgentId()) reachedPlacement.resolve();
					return reserve(...args);
				});
				const entry = child.getBranch().find(row => row.type === "message" && row.message.role === "user");
				const transition = (() => {
					switch (operation) {
						case "/new":
							return child.newSession();
						case "fork":
							return child.fork({ copyArtifacts: true });
						case "entry fork":
							return childSession.fork(entry!.id);
						case "reload":
							return childSession.reload();
						case "switch":
							return childSession.switchSession(selected!);
					}
				})();
				try {
					await Promise.race([reachedPlacement.promise, transition]);
					expect(child.getSessionFile()).toBe(oldChild);
				} finally {
					continueMove.resolve();
					await Promise.allSettled([move, transition]);
					paused.mockRestore();
					watched.mockRestore();
				}
				await move;
				await transition;
				const newFile = child.getSessionFile()!;
				expect(newFile).not.toBe(oldChild);
				expect(path.dirname(newFile)).toBe(manager.getArtifactsDir()!);
				if (operation === "reload") expect(path.basename(newFile)).toBe(path.basename(oldChild));
				expect(await Bun.file(newFile).exists()).toBe(true);
				if (operation === "switch") {
					expect(path.basename(newFile)).toBe(path.basename(selected!));
					expect(await Bun.file(newFile).text()).toContain("Previously saved sibling");
					expect(await Bun.file(selected!).exists()).toBe(false);
				}
			} finally {
				await Promise.all(sessions.splice(0).map(session => session.dispose()));
				authStorage.close();
			}
		},
	);

	it.each(["new", "fork"] as const)("#1052 reports and drops the post-drain file for %s", async operation => {
		using directory = TempDir.createSync("@omp-task-whole-session-");
		const { authStorage, initialModel, requests, createParent, runTask, childFor } =
			await createUnoptedTaskFixture(directory);
		try {
			const root = await createParent("before", initialModel);
			await root.sessionManager.ensureOnDisk();
			await runTask(root.getToolByName("task") as TaskTool, "Child");
			const child = childFor(requests.at(-1)?.sessionId);
			const source = child.sessionFile!;
			const reported: Array<string | undefined> = [];
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_switch", event => {
						reported.push(event.previousSessionFile);
					});
				},
				directory.path(),
				new EventBus(),
				new ExtensionRuntime(),
			);
			await child.extensionRunner!.addExtensions([extension]);
			const drain = operation === "new" ? "abort" : "flushToDisk";
			const original = child[drain].bind(child);
			vi.spyOn(child, drain).mockImplementationOnce(async () => {
				await original();
				await root.sessionManager.moveTo(directory.path(), directory.join("after"));
			});
			expect(await (operation === "new" ? child.newSession({ drop: true }) : child.fork())).toBe(true);
			const moved = path.join(root.sessionManager.getArtifactsDir()!, path.basename(source));
			expect(reported).toEqual([moved]);
			expect(await Bun.file(moved).exists()).toBe(operation === "fork");
			expect(await Bun.file(source).exists()).toBe(false);
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	it("loads a saved sibling when the move finishes while the old turn is draining", async () => {
		using directory = TempDir.createSync("@omp-task-move-drain-");
		const { authStorage, initialModel, requests, createParent, runTask, childFor } =
			await createUnoptedTaskFixture(directory);
		try {
			const root = await createParent("before", initialModel);
			await root.sessionManager.ensureOnDisk();
			await runTask(root.getToolByName("task") as TaskTool, "Child");
			const child = childFor(requests.at(-1)?.sessionId);
			const selected = await saveUnregisteredChild(root.sessionManager);
			const draining = Promise.withResolvers<void>();
			const finishDrain = Promise.withResolvers<void>();
			const placement = vi.spyOn(AgentRegistry.global(), "reserveSubagentTranscript");
			const abort = child.abort.bind(child);
			vi.spyOn(child, "abort").mockImplementationOnce(async (...args) => {
				expect(placement).not.toHaveBeenCalled();
				draining.resolve();
				await finishDrain.promise;
				return abort(...args);
			});
			const switched = child.switchSession(selected);
			await Promise.race([draining.promise, switched]);
			const move = root.sessionManager.moveTo(directory.path(), directory.join("after"));
			try {
				await move;
				expect(await Bun.file(selected).exists()).toBe(false);
			} finally {
				finishDrain.resolve();
				await Promise.allSettled([move, switched]);
			}
			expect(await switched).toBe(true);
			const loadedFile = path.join(root.sessionManager.getArtifactsDir()!, path.basename(selected));
			expect(child.sessionManager.getSessionFile()).toBe(loadedFile);
			expect(await Bun.file(loadedFile).text()).toContain("Previously saved sibling");
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	it.each([
		["reopens the moved transcript for two queued direct reloads", "direct"],
		["reopens the moved transcript for two queued extension reloads", "extension"],
		["loads a saved sibling queued behind a reload after the root moves", "switch"],
		["checks a moved saved sibling's lease before invoking the switch hook or aborting", "locked"],
		["does not open a blank transcript when the rebased saved sibling disappears", "missing"],
		["#1052 rejects a vanished selection requested after the rename", "late"],
		["#1052 refuses a different transcript installed after the rename", "replaced"],
		["keeps its own async jobs when an explicit reopen follows the moved current transcript", "current"],
	] as const)("%s", async (_, entry) => {
		using directory = TempDir.createSync("@omp-task-move-reload-");
		const { authStorage, initialModel, requests, createParent, runTask, childFor } =
			await createUnoptedTaskFixture(directory);
		let holder: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
		const finishJob = Promise.withResolvers<string>();
		try {
			const root = await createParent("before", initialModel);
			await root.sessionManager.ensureOnDisk();
			await runTask(root.getToolByName("task") as TaskTool, "Child");
			const child = childFor(requests.at(-1)?.sessionId);
			let reload = child.reload.bind(child);
			if (entry === "extension") {
				const initialize = vi.spyOn(child.extensionRunner!, "initialize");
				await initializeExtensions(child, { reportSendError: () => {}, reportRuntimeError: () => {} });
				const actions = initialize.mock.calls[0]?.[2];
				if (!actions) throw new Error("Expected extension command actions for the child");
				reload = actions.reload;
				initialize.mockRestore();
			}
			const source = child.sessionFile!;
			const sessionId = child.sessionManager.getSessionId();
			const selected =
				entry === "direct" || entry === "extension"
					? undefined
					: entry === "current"
						? source
						: await saveUnregisteredChild(root.sessionManager);
			const jobManager = child.asyncJobManager;
			let jobId: string | undefined;
			if (entry === "current") {
				const ownerId = child.getAgentId();
				if (!jobManager || !ownerId) throw new Error("Expected an async job owner for the Task child");
				jobId = jobManager.register("task", "Child's background work", () => finishJob.promise, {
					ownerId,
					foreground: true,
				});
				expect(jobManager.getJob(jobId)?.status).toBe("running");
			}
			const hookTargets: Array<string | undefined> = [];
			const foreign = entry === "replaced" ? await Bun.file(source).text() : undefined;
			if (selected !== undefined && entry !== "current") {
				const extension = await loadExtensionFromFactory(
					pi =>
						pi.on("session_before_switch", async event => {
							hookTargets.push(event.targetSessionFile);
							if (
								(entry === "missing" || entry === "late") &&
								hookTargets.length === 2 &&
								event.targetSessionFile
							) {
								await fs.promises.unlink(event.targetSessionFile);
							}
							if (foreign && hookTargets.length === 2 && event.targetSessionFile)
								await Bun.write(event.targetSessionFile, foreign);
						}),
					directory.path(),
					new EventBus(),
					new ExtensionRuntime(),
				);
				await child.extensionRunner!.addExtensions([extension]);
			}
			const draining = Promise.withResolvers<void>();
			const finishDrain = Promise.withResolvers<void>();
			const abort = child.abort.bind(child);
			const abortSpy = vi.spyOn(child, "abort").mockImplementationOnce(async (...args) => {
				draining.resolve();
				await finishDrain.promise;
				return abort(...args);
			});
			const reopen = vi.spyOn(child.sessionManager, "setSessionFile");
			const first = reload();
			await Promise.race([draining.promise, first]);
			let second: Promise<boolean | void> | undefined;
			if (entry === "late" || entry === "replaced") {
				const artifacts = root.sessionManager.getArtifactsDir()!;
				const rename = fs.promises.rename.bind(fs.promises);
				vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
					await rename(from, to);
					if (from === artifacts) second = child.switchSession(selected!);
				});
			} else second = selected === undefined ? reload() : child.switchSession(selected);
			let destination: string;
			let target: string;
			try {
				await root.sessionManager.moveTo(directory.path(), directory.join("after"));
				const movedRoot = root.sessionManager.getArtifactsDir()!;
				destination = path.join(movedRoot, path.basename(source));
				target = selected === undefined ? destination : path.join(movedRoot, path.basename(selected));
				if (entry === "locked") {
					holder = Bun.spawn(
						["bun", path.join(import.meta.dir, "../session/fixtures/hold-session-lease.ts"), target],
						{
							env: { ...Bun.env, PI_CODING_AGENT_DIR: directory.path() },
							stdin: "ignore",
							stdout: "pipe",
							stderr: "pipe",
						},
					);
					const lines = readLines(holder.stdout, AbortSignal.timeout(5_000));
					try {
						expect(new TextDecoder().decode((await lines.next()).value)).toBe("held");
					} finally {
						await lines.return(undefined);
					}
				}
				expect(reopen).not.toHaveBeenCalled();
			} finally {
				finishDrain.resolve();
				await Promise.allSettled([first, second]);
			}
			await first;
			if (!second) throw new Error("The rename did not enqueue a switch");
			if (entry === "locked") {
				await expect(second).rejects.toMatchObject({
					name: SessionInUseError.name,
					pid: holder!.pid,
					sessionFile: target,
				});
				expect(hookTargets).toEqual([source]);
				expect(abortSpy).toHaveBeenCalledTimes(1);
				expect(reopen.mock.calls.map(([file]) => file)).toEqual([destination]);
				expect(child.sessionFile).toBe(destination);
				return;
			}
			if (selected !== undefined && entry !== "current") expect(hookTargets).toEqual([source, target]);
			if (entry === "replaced") {
				await expect(second).rejects.toThrow("the selected transcript was replaced");
				expect(child.sessionFile).toBe(destination);
				expect(await Bun.file(target).text()).toBe(foreign!);
				return;
			}
			if (entry === "missing" || entry === "late") {
				await expect(second).rejects.toThrow("the session file holds no entries");
				expect(child.sessionFile).toBe(destination);
				expect(child.sessionManager.getSessionId()).toBe(sessionId);
				expect(await Bun.file(target).exists()).toBe(false);
				expect(await Bun.file(selected!).exists()).toBe(false);
				return;
			}
			const switched = await second;
			expect(reopen.mock.calls.map(([file]) => file)).toEqual([destination, target]);
			expect(child.sessionFile).toBe(target);
			if (selected === undefined || entry === "current") {
				expect(child.sessionManager.getSessionId()).toBe(sessionId);
				expect(await Bun.file(target).text()).toContain("Review Child.");
				if (entry === "current") {
					expect(switched).toBe(true);
					expect(jobManager!.getJob(jobId!)?.status).toBe("running");
				}
			} else {
				expect(switched).toBe(true);
				expect(child.sessionManager.getBranch()).toContainEqual(
					expect.objectContaining({
						type: "message",
						message: expect.objectContaining({ role: "user", content: "Previously saved sibling" }),
					}),
				);
				expect(await Bun.file(selected).exists()).toBe(false);
			}
			expect(await Bun.file(source).exists()).toBe(false);
		} finally {
			finishJob.resolve("Child's background work finished");
			holder?.kill("SIGKILL");
			await holder?.exited;
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	it.each(["session_switch", "reconciler", "ancestor move"] as const)(
		"allows nested switch work to settle while a root move waits (%s)",
		async callback => {
			using directory = TempDir.createSync("@omp-task-move-reentry-");
			const { authStorage, initialModel, requests, createParent, runTask, childFor } =
				await createUnoptedTaskFixture(directory);
			try {
				const root = await createParent("before", initialModel);
				await root.sessionManager.ensureOnDisk();
				await runTask(root.getToolByName("task") as TaskTool, "Child");
				const child = childFor(requests.at(-1)?.sessionId);
				const original = root.sessionFile!;
				const registry = AgentRegistry.global();
				const moveWaiting = Promise.withResolvers<void>();
				const begin = registry.beginTranscriptMove.bind(registry);
				vi.spyOn(registry, "beginTranscriptMove").mockImplementation(source => {
					const move = begin(source);
					if (source === original) moveWaiting.resolve();
					return move;
				});

				// Break the old deadlock after a failing assertion so the fixture can dispose.
				const reserve = registry.reserveSubagentTranscript.bind(registry);
				let releaseOuter: (() => void) | undefined;
				vi.spyOn(registry, "reserveSubagentTranscript").mockImplementation((...args) => {
					const held = reserve(...args);
					if (!releaseOuter && args[0] === child.getAgentId() && !(held instanceof Promise)) {
						releaseOuter = held.release;
					}
					return held;
				});

				const entered = Promise.withResolvers<void>();
				const nested = Promise.withResolvers<boolean | string>();
				let requested = false;
				const reenter = async () => {
					if (requested) return;
					requested = true;
					entered.resolve();
					await moveWaiting.promise;
					if (callback === "ancestor move") {
						try {
							await root.moveSession(directory.path(), directory.join("reentrant"));
							nested.resolve("unexpectedly moved");
						} catch (error) {
							nested.resolve(String(error));
						}
					} else {
						nested.resolve(await child.newSession());
					}
				};
				if (callback === "session_switch") {
					const extension = await loadExtensionFromFactory(
						pi =>
							pi.on("session_switch", async event => {
								if (event.reason === "resume") await reenter();
							}),
						directory.path(),
						new EventBus(),
						new ExtensionRuntime(),
					);
					await child.extensionRunner!.addExtensions([extension]);
				} else {
					child.setSessionSwitchReconciler(reenter);
				}

				const switching = child.reload();
				let moving: Promise<void> | undefined;
				try {
					await Promise.race([entered.promise, switching]);
					moving = root.moveSession(directory.path(), directory.join("after"));
					const [outcome] = await withTimeout(
						Promise.all([nested.promise, switching, moving]),
						1_000,
						"Move and child transition deadlocked",
					);
					expect(outcome).toBe(
						callback === "ancestor move"
							? "Error: Cannot move this session from a callback that is still switching a transcript it contains."
							: true,
					);
					expect(path.dirname(root.sessionFile!)).toBe(directory.join("after"));
				} finally {
					moveWaiting.resolve();
					releaseOuter?.();
					await Promise.allSettled([switching, moving]);
				}
			} finally {
				await Promise.all(sessions.splice(0).map(session => session.dispose()));
				authStorage.close();
			}
		},
	);

	// The executor seeds the sibling family candidate from the nonempty parent
	// lineage once the child session exists; the per-request policy gate then
	// decides whether a given request uses it. A child that starts on an
	// unopted lane and later switches to an opted Go lane (the runtime retry
	// fallback's model change after creation) must find the candidate at the
	// first opted-in consumer request, while: ineligible initial requests stay
	// child-scoped, siblings keep isolated conversation and response state, an
	// explicit session key keeps priority, and an explicitly empty parent
	// lineage still derives no candidate across the switch.
	it("shares the family key across siblings after an initially unopted child switches to an opted lane", async () => {
		using directory = TempDir.createSync("@omp-task-cache-transition-");
		const h = await createUnoptedTaskFixture(directory);
		const { authStorage, initialModel, optedModel, requests, createParent, runTask, childFor } = h;
		try {
			const parent = await createParent("parent-lineage", initialModel);
			const tool = parent.getToolByName("task") as TaskTool;
			await runTask(tool, "SiblingA");
			await runTask(tool, "SiblingB");
			// Initial requests stay child-scoped: the child's own unopted model
			// fails the per-request gate, so each child keeps its own wire
			// session identity and response state.
			expect(requests).toHaveLength(2);
			expect(requests.map(request => request.cacheKey)).toEqual([undefined, undefined]);
			expect(requests[0]?.sessionId).not.toBe("parent-lineage");
			expect(requests[1]?.sessionId).not.toBe("parent-lineage");
			expect(requests[0]?.sessionId).not.toBe(requests[1]?.sessionId);
			expect(requests.map(request => request.wireKey)).toEqual([requests[0]?.sessionId, requests[1]?.sessionId]);
			expect(requests[0]?.state).toBeInstanceOf(Map);
			expect(requests[1]?.state).toBeInstanceOf(Map);
			expect(requests[0]?.state).not.toBe(requests[1]?.state);

			// Runtime model change after creation: the retry-fallback walk would
			// re-request on the opted Go lane here. The consumer request must find
			// the parent-derived candidate even though the initial model was
			// unopted, and both siblings must land on the same family key.
			const childA = childFor(requests[0]?.sessionId);
			const childB = childFor(requests[1]?.sessionId);
			childA.agent.setModel(optedModel);
			childB.agent.setModel(optedModel);
			await childA.agent.prompt("Continue on the fallback lane.");
			await childB.agent.prompt("Continue on the fallback lane.");
			expect(requests).toHaveLength(4);
			expect(requests.slice(2).map(request => request.cacheKey)).toEqual([
				"parent-lineage:task",
				"parent-lineage:task",
			]);
			expect(requests.slice(2).map(request => request.wireKey)).toEqual([
				"parent-lineage:task",
				"parent-lineage:task",
			]);
			// Conversation and response state stay per-child across the switch.
			expect(requests[2]?.sessionId).toBe(requests[0]?.sessionId);
			expect(requests[3]?.sessionId).toBe(requests[1]?.sessionId);
			expect(requests[2]?.sessionId).not.toBe(requests[3]?.sessionId);
			expect(requests[2]?.state).toBeInstanceOf(Map);
			expect(requests[3]?.state).toBeInstanceOf(Map);
			expect(requests[2]?.state).not.toBe(requests[3]?.state);

			// An explicit session key keeps priority over the family candidate.
			childA.agent.promptCacheKey = "explicit-child";
			await childA.agent.prompt("Explicit key still wins after the switch.");
			expect(requests).toHaveLength(5);
			expect(requests[4]?.cacheKey).toBe("explicit-child");
			expect(requests[4]?.wireKey).toBe("explicit-child");

			// An explicitly empty parent lineage still derives no candidate, both
			// before and across the model switch.
			const emptyParent = await createParent("parent-lineage-empty", initialModel, "");
			expect(emptyParent.getPromptCacheKeyForModel(emptyParent.agent.state.model)).toBe("");
			await runTask(emptyParent.getToolByName("task") as TaskTool, "SiblingC");
			expect(requests).toHaveLength(6);
			expect(requests[5]?.cacheKey).toBeUndefined();
			expect(requests[5]?.wireKey).toBe(requests[5]?.sessionId);
			expect(requests[5]?.sessionId).not.toBe("parent-lineage-empty");
			const childC = childFor(requests[5]?.sessionId);
			childC.agent.setModel(optedModel);
			await childC.agent.prompt("Continue on the fallback lane.");
			expect(requests).toHaveLength(7);
			expect(requests[6]?.cacheKey).toBeUndefined();
			expect(requests[6]?.wireKey).toBe(requests[6]?.sessionId);
			expect(requests[6]?.sessionId).toBe(requests[5]?.sessionId);
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	it.each([
		["muse-code/muse-spark-1.3-contributor", "openai-codex", "gpt-6-luna", undefined],
		["openai-codex/gpt-6-luna", "muse-code", "muse-spark-1.3-contributor", "parent:task"],
	] as const)(
		"gates the authenticated fallback after deferred %s selection",
		async (requested, provider, modelId, expected) => {
			using directory = TempDir.createSync("@omp-task-cache-fallback-");
			vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
			const requests: Array<{ model: Model; cacheKey: string | undefined }> = [];
			const mock = createMockModel({ handler: { content: [{ type: "text", text: "Done." }] } });
			const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slowMode) =>
				realSettingsStream(
					settings,
					(model, context, options) => {
						requests.push({ model, cacheKey: options?.promptCacheKey });
						return mock.stream(model, context, options);
					},
					slowMode,
				),
			);
			const authStorage = await AuthStorage.create(directory.join("auth.db"));
			authStorage.keys.setRuntime(provider, "test-key");
			try {
				const { session } = await sdk.createAgentSession({
					agentId: `CacheParent${Bun.randomUUIDv7()}`,
					cwd: directory.path(),
					agentDir: directory.path(),
					authStorage,
					modelPattern: requested,
					modelPatternParentFallback: `${provider}/${modelId}`,
					taskPromptCacheKey: "parent:task",
					sessionManager: SessionManager.inMemory(directory.path()),
					settings: Settings.isolated({
						"async.enabled": false,
						"marketplace.autoUpdate": "off",
						"compaction.enabled": false,
					}),
					toolNames: [],
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					rules: [],
					enableMCP: false,
					enableLsp: false,
				});
				sessions.push(session);
				await session.agent.prompt("Review the change.");
				expect(requests).toHaveLength(1);
				expect(requests[0]?.model.provider).toBe(provider);
				expect(requests[0]?.model.id).toBe(modelId);
				expect(requests[0]?.cacheKey).toBe(expected);
			} finally {
				await Promise.all(sessions.splice(0).map(session => session.dispose()));
				authStorage.close();
			}
		},
	);

	const cacheModels = ["muse-spark-1.3-contributor", "muse-wonder-full-1.0-contributor"];
	it.each(cacheModels)("rechecks %s while explicit session and request keys win", async modelId => {
		using directory = TempDir.createSync("@omp-task-cache-model-");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
		const requests: Array<{ provider: string; options: SimpleStreamOptions | undefined; wireKey: unknown }> = [];
		const mock = createMockModel({ handler: { content: [{ type: "text", text: "Done." }] } });
		const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slowMode) =>
			realSettingsStream(
				settings,
				async (model, context, options) => {
					const cacheOptions = {
						sessionId: options?.sessionId,
						promptCacheKey: options?.promptCacheKey,
						providerSessionState: options?.providerSessionState,
					};
					const wireKey =
						model.api === "openai-codex-responses"
							? (
									await buildTransformedCodexRequestBody(
										model as Model<"openai-codex-responses">,
										context,
										cacheOptions,
									)
								).prompt_cache_key
							: buildResponsesParams(model as Model<"openai-responses">, context, cacheOptions, undefined).params
									.prompt_cache_key;
					requests.push({ provider: model.provider, options, wireKey });
					return mock.stream(model, context, options);
				},
				slowMode,
			),
		);
		const authStorage = await AuthStorage.create(directory.join("auth.db"));
		authStorage.keys.setRuntime("muse-code", JSON.stringify({ oauthAccessToken: "test-oauth", apiKey: "test-key" }));
		authStorage.keys.setRuntime("openai-codex", "test-key");
		try {
			const modelRegistry = new ModelRegistry(authStorage, directory.join("models.yml"), {
				fetch: async () =>
					Response.json({ data: [{ id: modelId, object: "model", created: 0, owned_by: "meta" }] }),
			});
			await modelRegistry.refreshProvider("muse-code", "online");
			const muse = modelRegistry.find("muse-code", modelId);
			if (!muse) throw new Error(`Model missing from offline catalog fixture: muse-code/${modelId}`);
			const luna = getBundledModel("openai-codex", "gpt-6-luna");
			const { session } = await sdk.createAgentSession({
				agentId: `CacheParent${Bun.randomUUIDv7()}`,
				cwd: directory.path(),
				agentDir: directory.path(),
				authStorage,
				modelRegistry,
				modelPattern: `muse-code/${modelId}`,
				providerSessionId: "child-conversation",
				providerPromptCacheKey: "configured-child",
				taskPromptCacheKey: "parent:task",
				sessionManager: SessionManager.inMemory(directory.path()),
				settings: Settings.isolated({
					"async.enabled": false,
					"marketplace.autoUpdate": "off",
					"compaction.enabled": false,
				}),
				toolNames: [],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
			});
			sessions.push(session);
			await session.agent.prompt("Review first.");
			session.agent.setModel(luna);
			await session.agent.prompt("Review second.");
			session.agent.promptCacheKey = undefined;
			await session.agent.prompt("Review third.");
			session.agent.setModel(muse);
			await session.agent.prompt("Review fourth.");
			const fallback = await session.agent.streamFn(luna, { messages: [] }, { sessionId: "fallback-conversation" });
			await fallback.result();
			session.agent.promptCacheKey = "explicit-child";
			session.agent.setModel(luna);
			await session.agent.prompt("Review fifth.");
			const explicit = await session.agent.streamFn(
				luna,
				{ messages: [] },
				{
					sessionId: "request-conversation",
					promptCacheKey: "explicit-request",
				},
			);
			await explicit.result();
			expect(requests.map(request => request.provider)).toEqual([
				"muse-code",
				"openai-codex",
				"openai-codex",
				"muse-code",
				"openai-codex",
				"openai-codex",
				"openai-codex",
			]);
			expect(requests.map(request => request.options?.promptCacheKey)).toEqual([
				"configured-child",
				"configured-child",
				undefined,
				"parent:task",
				undefined,
				"explicit-child",
				"explicit-request",
			]);
			expect(requests.map(request => request.wireKey)).toEqual([
				"configured-child",
				"configured-child",
				"child-conversation",
				"parent:task",
				"fallback-conversation",
				"explicit-child",
				"explicit-request",
			]);
			expect(requests.map(request => request.options?.sessionId)).toEqual([
				"child-conversation",
				"child-conversation",
				"child-conversation",
				"child-conversation",
				"fallback-conversation",
				"child-conversation",
				"request-conversation",
			]);
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	// Thread C: the executor only seeds the persisted header copy when the
	// child's INITIAL model opts in; for an unopted start it stashes the family
	// candidate session-scoped. Switching to the opted lane at runtime must
	// promote the stash into the persisted header at the first eligible
	// request, because fork() drops the stash and reopen can only reconstruct
	// from disk — otherwise the next still-opted request reverts to the
	// conversation id.
	it("keeps the family key across fork and reopen after an unopted child switches to the opted lane", async () => {
		using directory = TempDir.createSync("@omp-task-cache-stash-fork-");
		const h = await createUnoptedTaskFixture(directory);
		const {
			authStorage,
			modelRegistry,
			settings,
			initialModel,
			optedModel,
			requests,
			createParent,
			runTask,
			childFor,
		} = h;
		try {
			const parent = await createParent("parent-lineage", initialModel);
			await runTask(parent.getToolByName("task") as TaskTool, "SiblingA");
			const child = childFor(requests[0]?.sessionId);

			// The runtime switch onto the opted lane: the first eligible request
			// still reads the stash (the header copy was never seeded for the
			// unopted initial model), so this guard passes before and after the
			// fix and proves the family key reaches the wire at all.
			child.agent.setModel(optedModel);
			await child.prompt("Continue on the fallback lane.");
			expect(requests).toHaveLength(2);
			expect(requests[1]?.cacheKey).toBe("parent-lineage:task");
			expect(requests[1]?.wireKey).toBe("parent-lineage:task");

			const originalFile = child.sessionManager.getSessionFile();
			if (!originalFile) throw new Error("Expected a persisted Task child");
			expect(await child.fork(undefined, { requireIdle: true })).toBe(true);
			await child.prompt("Continue after forking.");
			expect(requests).toHaveLength(3);
			expect(requests[2]?.cacheKey).toBe("parent-lineage:task");
			expect(requests[2]?.wireKey).toBe("parent-lineage:task");
			expect(child.sessionManager.getHeader()?.taskPromptCacheKey).toBe("parent-lineage:task");
			await child.sessionManager.flush();
			const forkFile = child.sessionManager.getSessionFile();
			if (!forkFile) throw new Error("Expected a persisted fork");
			await child.dispose();

			// Reopening either side reconstitutes the session from disk only: the
			// stashed candidate is gone, so the persisted header copy must carry
			// the family key onto these still-opted requests.
			const forked = await SessionManager.forkFrom(originalFile, directory.path(), directory.join("fork"));
			const reopened = await SessionManager.open(forkFile, directory.path());
			for (const sessionManager of [forked, reopened]) {
				const { session } = await sdk.createAgentSession({
					agentId: `CacheCopy${Bun.randomUUIDv7()}`,
					cwd: directory.path(),
					agentDir: directory.path(),
					authStorage,
					modelRegistry,
					model: optedModel,
					sessionManager,
					settings,
					disableExtensionDiscovery: true,
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					rules: [],
					enableMCP: false,
					enableLsp: false,
				});
				await session.prompt("Continue the copied review.");
				expect(requests.at(-1)?.cacheKey).toBe("parent-lineage:task");
				expect(requests.at(-1)?.wireKey).toBe("parent-lineage:task");
				expect(sessionManager.getHeader()?.taskPromptCacheKey).toBe("parent-lineage:task");
			}
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	// Thread D: the stash is scoped to the conversation that minted it. A
	// committed switch to a different session file must drop it — the resumed
	// file has its own identity and no task key — while a rolled-back switch
	// and a same-file reload keep it working (their headers are unseeded, so
	// those guards read the stash itself).
	it("does not leak the stashed family key across a switch to a different session", async () => {
		using directory = TempDir.createSync("@omp-task-cache-switch-");
		const h = await createUnoptedTaskFixture(directory);
		const {
			authStorage,
			modelRegistry,
			settings,
			initialModel,
			optedModel,
			requests,
			createParent,
			runTask,
			childFor,
		} = h;
		try {
			const parent = await createParent("parent-lineage", initialModel);
			await runTask(parent.getToolByName("task") as TaskTool, "SiblingA");
			const child = childFor(requests[0]?.sessionId);
			const childFile = child.sessionManager.getSessionFile();
			if (!childFile) throw new Error("Expected a persisted Task child");

			// Target: a different session at a different cwd with no task key of
			// its own, so the onCwdChange hook can drive both the rejected and
			// the committed switch below.
			const altCwd = directory.join("alt");
			fs.mkdirSync(altCwd, { recursive: true });
			const { session: alt } = await sdk.createAgentSession({
				agentId: `CacheAlternate${Bun.randomUUIDv7()}`,
				cwd: altCwd,
				agentDir: directory.path(),
				authStorage,
				modelRegistry,
				model: optedModel,
				sessionManager: SessionManager.create(altCwd, altCwd),
				settings,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
			});
			await alt.prompt("Warm the alternate session.");
			const altFile = alt.sessionManager.getSessionFile();
			if (!altFile) throw new Error("Expected a persisted alternate session");
			// The file must not stay owned by a live manager: the switched child
			// becomes its next claimant.
			await alt.dispose();

			// A rejected switch rolls back after the target header was already
			// loaded: the stash must survive it.
			expect(await child.switchSession(altFile, { onCwdChange: async () => false })).toBe(false);
			expect(child.sessionManager.getSessionFile()).toBe(childFile);

			// A same-file reload keeps the stash, and the first eligible request
			// still finds it — the child's header copy was never seeded, so this
			// guard reads the stash itself.
			expect(await child.switchSession(childFile)).toBe(true);
			child.agent.setModel(optedModel);
			await child.prompt("Continue after the reload.");
			expect(requests.at(-1)?.cacheKey).toBe("parent-lineage:task");
			expect(requests.at(-1)?.wireKey).toBe("parent-lineage:task");

			// The committed switch adopts the target's identity: its header has
			// no task key, so the outgoing session's family candidate must not
			// reach the wire on this still-opted request.
			expect(await child.switchSession(altFile, { onCwdChange: async () => true })).toBe(true);
			expect(child.sessionManager.getSessionFile()).toBe(altFile);
			child.agent.setModel(optedModel);
			expect(child.agent.state.model?.id).toBe("gpt-6-luna");
			await child.prompt("Review the alternate session.");
			expect(requests.at(-1)?.cacheKey).toBeUndefined();
			expect(requests.at(-1)?.wireKey).toBe(requests.at(-1)?.sessionId);
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	// Thread F: the stash is scoped to the conversation that minted it, and a
	// successful moveTo relocates that conversation to a new workspace and
	// session bucket. The first opted-in request after a completed move must
	// therefore stay child-scoped instead of promoting the pre-move parent
	// family, while a move that rolls back never moved anything — the stash
	// must keep feeding that child's opted-in requests.
	it("drops the stashed family key after a successful moveTo but keeps it across a rolled-back move", async () => {
		using directory = TempDir.createSync("@omp-task-cache-move-");
		const h = await createUnoptedTaskFixture(directory);
		const { authStorage, initialModel, optedModel, requests, createParent, runTask, childFor } = h;
		try {
			const parent = await createParent("parent-lineage", initialModel);
			const tool = parent.getToolByName("task") as TaskTool;
			await runTask(tool, "SiblingA");
			await runTask(tool, "SiblingB");
			expect(requests).toHaveLength(2);
			const movedChild = childFor(requests[0]?.sessionId);
			const rolledChild = childFor(requests[1]?.sessionId);
			// The executor stashed the parent-derived family key for both
			// unopted-start children; neither seeded its persisted header copy.
			expect(movedChild.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");
			expect(rolledChild.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");

			// Normal successful move: the child relocates into a fresh cwd and
			// session bucket, then switches onto the opted lane. The first
			// eligible request after the move must not promote the pre-move
			// parent family onto the wire.
			const movedFile = movedChild.sessionManager.getSessionFile();
			if (!movedFile) throw new Error("Expected a persisted Task child");
			const movedCwd = directory.join("moved-cwd");
			fs.mkdirSync(movedCwd, { recursive: true });
			await movedChild.sessionManager.moveTo(movedCwd, directory.join("moved-sessions"));
			expect(movedChild.sessionManager.getSessionFile()).not.toBe(movedFile);
			expect(fs.existsSync(movedFile)).toBe(false);
			movedChild.agent.setModel(optedModel);
			await movedChild.prompt("Continue after the move.");
			expect(requests.at(-1)?.cacheKey).toBeUndefined();
			expect(requests.at(-1)?.wireKey).toBe(requests.at(-1)?.sessionId);
			expect(movedChild.sessionManager.getTaskSiblingCandidate()).toBeUndefined();

			// Rollback control: the session file renames into the destination
			// bucket, the artifacts rename is denied, and moveTo renames the
			// session file back before rethrowing — the conversation never
			// moved, so the stash must survive it and still reach the wire on
			// the child's first opted-in request.
			const rolledFile = rolledChild.sessionManager.getSessionFile();
			if (!rolledFile) throw new Error("Expected a persisted Task child");
			const rolledArtifacts = rolledFile.slice(0, -".jsonl".length);
			expect(fs.existsSync(rolledFile)).toBe(true);
			fs.mkdirSync(rolledArtifacts, { recursive: true });
			const rolledCwd = directory.join("rolled-cwd");
			fs.mkdirSync(rolledCwd, { recursive: true });
			const rename = fs.promises.rename.bind(fs.promises);
			const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				if (from.toString() === rolledArtifacts) {
					throw Object.assign(new Error("artifact move denied"), { code: "EACCES" });
				}
				return rename(from, to);
			});
			try {
				await expect(
					rolledChild.sessionManager.moveTo(rolledCwd, directory.join("rolled-sessions")),
				).rejects.toThrow("artifact move denied");
			} finally {
				renameSpy.mockRestore();
			}
			expect(rolledChild.sessionManager.getSessionFile()).toBe(rolledFile);
			expect(rolledChild.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");
			rolledChild.agent.setModel(optedModel);
			await rolledChild.prompt("Continue after the rolled-back move.");
			expect(requests.at(-1)?.cacheKey).toBe("parent-lineage:task");
			expect(requests.at(-1)?.wireKey).toBe("parent-lineage:task");
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	// Thread H: the workspace step after a completed move (setProjectDir /
	// rescoping in builtin-lifecycle) can fail, so the caller undoes the move
	// with rollbackMove(snapshot) rather than moveTo's own internal rollback.
	// By then the successful forward move has already dropped the stash, and
	// neither captureState() nor restoreState() snapshots it, so a logically
	// rolled-back move lost the family candidate: the next eligible model
	// would send a child-scoped key instead of the parent family.
	it("keeps the stashed family key when a caller rolls back a completed moveTo", async () => {
		using directory = TempDir.createSync("@omp-task-cache-move-rollback-");
		const h = await createUnoptedTaskFixture(directory);
		const { authStorage, initialModel, optedModel, requests, createParent, runTask, childFor } = h;
		try {
			const parent = await createParent("parent-lineage", initialModel);
			const tool = parent.getToolByName("task") as TaskTool;
			await runTask(tool, "SiblingA");
			const child = childFor(requests[0]?.sessionId);
			// Unopted start: the executor stashed the parent-derived family key
			// without seeding the child's persisted header copy.
			expect(child.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");

			const childFile = child.sessionManager.getSessionFile();
			if (!childFile) throw new Error("Expected a persisted Task child");

			// builtin-lifecycle captures the pre-move state, the move completes,
			// and only then does the workspace step fail — so rollbackMove is the
			// only thing that can undo it.
			const previousState = child.sessionManager.captureState();
			const movedCwd = directory.join("moved-cwd");
			fs.mkdirSync(movedCwd, { recursive: true });
			await child.sessionManager.moveTo(movedCwd, directory.join("moved-sessions"));
			expect(child.sessionManager.getSessionFile()).not.toBe(childFile);
			expect(child.sessionManager.getTaskSiblingCandidate()).toBeUndefined();

			await child.sessionManager.rollbackMove(previousState);
			expect(child.sessionManager.getSessionFile()).toBe(childFile);

			// The conversation never moved: the stash must come back with the
			// restored snapshot and still feed the first eligible request.
			expect(child.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");
			child.agent.setModel(optedModel);
			await child.prompt("Continue after the rolled-back move.");
			expect(requests.at(-1)?.cacheKey).toBe("parent-lineage:task");
			expect(requests.at(-1)?.wireKey).toBe("parent-lineage:task");
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});

	// Warm revival: the family candidate for an unopted child exists only as
	// the session-scoped stash — the persisted header copy is seeded at the
	// first eligible request, which never happened before this park. The warm
	// reviver reopens a fresh SessionManager from the spawn-time spec, so the
	// pending candidate must be captured at park and restored on revive:
	// otherwise a runtime/auth fallback to an opted Go model after revival
	// finds neither header nor stash and falls back to the child's own wire
	// identity instead of the family key.
	it("carries the pending family key across park and revive before the first eligible request", async () => {
		using directory = TempDir.createSync("@omp-task-cache-revive-");
		const h = await createUnoptedTaskFixture(directory);
		const { authStorage, initialModel, optedModel, requests, createParent, runTask, childFor } = h;
		try {
			const parent = await createParent("parent-lineage", initialModel);
			await runTask(parent.getToolByName("task") as TaskTool, "SiblingA");
			const child = childFor(requests[0]?.sessionId);

			// Unopted start: one child-scoped request, stash only, no persisted
			// header copy — the stash is the sole carrier of the family key.
			expect(requests).toHaveLength(1);
			expect(requests[0]?.cacheKey).toBeUndefined();
			expect(requests[0]?.wireKey).toBe(requests[0]?.sessionId);
			expect(child.sessionManager.getHeader()?.taskPromptCacheKey).toBeUndefined();
			expect(child.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");

			const ref = AgentRegistry.global()
				.list()
				.find(candidate => candidate.session === child);
			if (!ref) throw new Error("Expected a registered Task child");
			const lifecycle = AgentLifecycleManager.global();
			await lifecycle.park(ref.id);
			const revived = localSession(await lifecycle.ensureLive(ref.id));

			// The revival rebuilt the manager from disk: still no header copy,
			// so only a captured-and-restored candidate can carry the family.
			expect(revived.sessionManager.getHeader()?.taskPromptCacheKey).toBeUndefined();

			// The runtime fallback walk onto the opted Go lane after revival:
			// this first eligible request must find the pending candidate and
			// promote it into the persisted header.
			revived.agent.setModel(optedModel);
			await revived.prompt("Continue on the fallback lane after revival.");
			expect(requests).toHaveLength(2);
			expect(requests[1]?.cacheKey).toBe("parent-lineage:task");
			expect(requests[1]?.wireKey).toBe("parent-lineage:task");
			expect(revived.sessionManager.getHeader()?.taskPromptCacheKey).toBe("parent-lineage:task");
			expect(revived.sessionManager.getTaskSiblingCandidate()).toBe("parent-lineage:task");
		} finally {
			await Promise.all(sessions.splice(0).map(session => session.dispose()));
			authStorage.close();
		}
	});
});
