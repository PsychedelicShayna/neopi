import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

const REFUSED_THINKING = "Planning entr.rs around the watcher core";

function refusal(thinking?: string): MockResponse {
	return {
		content: thinking ? [{ type: "thinking", thinking }] : [],
		stopReason: "error",
		stopDetails: {
			type: "refusal",
			category: "reasoning_extraction",
			explanation: "Blocked.",
			fallback_credit_token: "credit-token",
		},
		errorMessage: "Refusal (reasoning_extraction): Blocked.",
	};
}

describe("AgentSession reasoning_extraction refusals", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		tempDir = TempDir.createSync("@pi-refusal-record-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	async function run(responses: MockResponse[], streamFn?: Agent["streamFn"]) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model to exist");
		const mock = createMockModel({ responses });
		const contexts: Context[] = [];
		const agent = new Agent({
			getApiKey: agentModel => `${agentModel.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (streamModel, context, options) => {
				contexts.push(structuredClone(context));
				return streamFn ? streamFn(streamModel, context, options) : mock.stream(streamModel, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 1,
			"retry.modelFallback": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory();
		session = new AgentSession({ agent, sessionManager, settings, modelRegistry });
		await session.prompt("Implement entr");
		await session.waitForIdle();
		const records = sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE ? [entry] : [],
			);
		const last = agent.state.messages.at(-1);
		return { contexts, records, last };
	}

	it("resamples a mid-stream refusal on the same model without replaying it, and records it on disk", async () => {
		const { contexts, records, last } = await run([refusal(REFUSED_THINKING), { content: ["Done"] }]);

		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1]?.messages)).not.toContain(REFUSED_THINKING);
		expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(records).toHaveLength(1);
		expect(records[0]?.data).toMatchObject({
			stopType: "refusal",
			category: "reasoning_extraction",
			explanation: "Blocked.",
			content: [{ type: "thinking", thinking: REFUSED_THINKING }],
		});
		expect(JSON.stringify(records[0]?.data)).not.toContain("credit-token");
	});

	it("resamples only once per turn", async () => {
		const { contexts, records } = await run([refusal(REFUSED_THINKING), refusal(REFUSED_THINKING)]);

		expect(contexts).toHaveLength(2);
		expect(records).toHaveLength(2);
	});

	it("does not resample a refusal of the request itself", async () => {
		const { contexts, records } = await run([refusal(), { content: ["Done"] }]);

		expect(contexts).toHaveLength(1);
		expect(records).toHaveLength(1);
	});

	it("does not resample a zero-content Claude classifier refusal through Chat", async () => {
		const upstreamModel = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!upstreamModel) throw new Error("Expected bundled Claude test model");
		const token = "test-gateway-bearer";
		let attempts = 0;
		const gateway = startAuthGateway({
			storage: authStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			version: "test",
			resolveModel: () => upstreamModel,
			fetch: async () => {
				attempts++;
				return new Response(
					[
						{
							type: "message_start",
							message: {
								id: "msg_refusal",
								model: upstreamModel.id,
								role: "assistant",
								content: [],
								usage: { input_tokens: 9, output_tokens: 0 },
							},
						},
						{
							type: "message_delta",
							delta: {
								stop_reason: "refusal",
								stop_details: { type: "refusal", category: "reasoning_extraction", explanation: "Blocked." },
							},
							usage: { output_tokens: 0 },
						},
						{ type: "message_stop" },
					]
						.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
						.join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		try {
			const chat = buildModel({
				id: upstreamModel.id,
				name: "Test Claude gateway",
				api: "openai-completions",
				provider: "openai",
				baseUrl: `${gateway.url}/v1`,
				reasoning: false,
				input: ["text"],
				maxTokens: 1024,
				contextWindow: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			});
			const { contexts, records } = await run([], (_model, ctx, options) =>
				streamSimple(chat, ctx, {
					signal: options?.signal,
					apiKey: token,
				}),
			);
			expect(attempts).toBe(1);
			expect(contexts).toHaveLength(1);
			expect(records).toHaveLength(1);
			expect(records[0]?.data).toMatchObject({
				category: "reasoning_extraction",
				explanation: "Blocked.",
				content: [],
			});
		} finally {
			await gateway.close();
		}
	});
});
