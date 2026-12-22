import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { __resetProxyCache } from "@oh-my-pi/pi-ai/utils/proxy";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as classifier from "../src/auto-thinking/classifier";
import type { ModelRegistry } from "../src/config/model-registry";
import { formatModelStringWithRouting } from "../src/config/model-resolver";
import { Settings, resetSettingsForTest } from "../src/config/settings";
import { createDefinitionGenerator, type DefinitionGenerator } from "../src/task/definition-generation";
import { cfgDefinitionGenerationConversationTtlMs } from "../src/task/settings";
import { asGlobalFetch } from "./helpers/fetch-mock";

const model = buildModel({
	id: "generator",
	name: "Generator",
	provider: "test",
	api: "ollama-chat",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
});
const authorModel = buildModel({ ...model, id: "author", name: "Author" });
const reasoningAuthor: ai.Model = {
	...buildModel({ ...model, id: "thinker", name: "Thinker", reasoning: true }),
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
};
interface Definition {
	name: string;
	description: string;
	tools?: string[];
}
const schema = {
	type: "object",
	properties: {
		name: { type: "string" },
		description: { type: "string" },
		tools: { type: "array", items: { type: "string" } },
	},
	required: ["name", "description"],
};
/** A registry double that serves `available` as both the routable pool and each provider's catalog. */
function registry(available: ai.Model[], key = "test-key"): ModelRegistry {
	return {
		refresh: async () => {},
		getAvailable: () => available,
		getProviderModels: (provider: string) => available.filter(candidate => candidate.provider === provider),
		hasConcreteAuth: () => true,
		resolver: () => async () => key,
	} as unknown as ModelRegistry;
}
/** One Messages API answer streamed as server-sent events: adaptive thinking, then one submission per argument. */
function anthropicSubmission(...submissions: Record<string, unknown>[]): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_definition",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-4-7",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
		{ type: "content_block_stop", index: 0 },
		...submissions.flatMap((fields, offset) => {
			const index = offset + 1;
			return [
				{
					type: "content_block_start",
					index,
					content_block: { type: "tool_use", id: `toolu_${index}`, name: "submit_definition", input: {} },
				},
				{
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(fields) },
				},
				{ type: "content_block_stop", index },
			];
		}),
		{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
function response(fields: Record<string, unknown>): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "submission", name: "submit_definition", arguments: fields }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

describe("structured definition generation", () => {
	let dir: string;
	let settings: Settings;
	let generator: DefinitionGenerator<Definition>;
	beforeEach(async () => {
		const root = path.join(os.homedir(), ".cache/npi-canary");
		await fs.mkdir(root, { recursive: true });
		dir = await fs.mkdtemp(path.join(root, "definition-generation-"));
		resetSettingsForTest();
		settings = await Settings.init({ inMemory: true, cwd: dir, agentDir: dir });
		generator = createDefinitionGenerator<Definition>({
			settings,
			cwd: dir,
			modelRegistry: registry([model, authorModel, reasoningAuthor]),
			schema: () => schema,
			// These stand in for the caller's prompt templates; no provider receives them in tests.
			systemPrompt: () => "Fixture definition schema",
			requestPrompt: request => JSON.stringify(request),
		});
	});
	afterEach(async () => {
		generator.dispose();
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("loads clean Settings with the default generation retention", () => {
		expect(cfgDefinitionGenerationConversationTtlMs.get(settings)).toBe(3_600_000);
	});

	test.each([0, 2_147_483_647])("accepts generation retention boundary %s", value => {
		cfgDefinitionGenerationConversationTtlMs.override(settings, value);
		expect(cfgDefinitionGenerationConversationTtlMs.get(settings)).toBe(value);
	});

	test.each([-1, 0.5, 2_147_483_648, NaN, Infinity])(
		"rejects invalid generation retention %s without changing the prior value",
		value => {
			cfgDefinitionGenerationConversationTtlMs.override(settings, 60_000);
			expect(() => cfgDefinitionGenerationConversationTtlMs.override(settings, value)).toThrow(
				"Definition generation retention must be a non-negative duration in milliseconds (at most 2147483647).",
			);
			expect(cfgDefinitionGenerationConversationTtlMs.get(settings)).toBe(60_000);
		},
	);

	test("single-field requests discard incidental fields and never mutate the draft", async () => {
		const completion = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(response({ description: "New description", name: "wrong", tools: ["write"] }));
		const definition = { name: "review", description: "Old description", tools: ["read"] };
		const result = await generator.generate({ definition, target: "description" });
		expect(result.fields).toEqual({ description: "New description" });
		expect(definition).toEqual({ name: "review", description: "Old description", tools: ["read"] });
		expect(completion.mock.calls[0][1].tools?.[0].parameters).toMatchObject({
			properties: { description: { type: "string" } },
			required: ["description"],
			additionalProperties: false,
		});
		expect(completion.mock.calls[0][2]?.toolChoice).toEqual({ type: "tool", name: "submit_definition" });
	});

	test("retains comments and complete prior turns only within the inactivity TTL", async () => {
		let now = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Original result" }));
		const first = await generator.generate({
			definition: { name: "review" },
			target: "description",
			comment: "Tools have been updated",
		});
		expect(completion.mock.calls[0][1].messages[0].content).toContain("Tools have been updated");
		expect(first.conversationId).toBeString();
		now += 3_599_999;
		completion.mockResolvedValue(response({ description: "Less formal result" }));
		const second = await generator.generate({
			definition: { name: "review" },
			target: "description",
			comment: "Less formal",
			conversationId: first.conversationId,
		});
		const retained = completion.mock.calls[1][1].messages;
		expect(retained.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		expect(JSON.stringify(retained)).toContain("Original result");
		expect(retained[3].content).toContain("Less formal");
		expect(second.conversationId).toBe(first.conversationId);
		now += 3_600_000;
		const third = await generator.generate({
			definition: { name: "review" },
			target: "description",
			comment: "Start again",
			conversationId: first.conversationId,
		});
		expect(completion.mock.calls[2][1].messages).toHaveLength(1);
		expect(JSON.stringify(completion.mock.calls[2][1].messages)).not.toContain("Original result");
		expect(third.conversationId).not.toBe(first.conversationId);
	});

	test("zero retention discards an existing conversation and returns no reusable id", async () => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Generated" }));
		const first = await generator.generate({ definition: {}, target: "description" });
		cfgDefinitionGenerationConversationTtlMs.override(settings, 0);
		const second = await generator.generate({
			definition: {},
			target: "description",
			conversationId: first.conversationId,
		});
		expect(second.conversationId).toBeUndefined();
		expect(completion.mock.calls[1][1].messages).toHaveLength(1);
		cfgDefinitionGenerationConversationTtlMs.override(settings, 3_600_000);
		await generator.generate({ definition: {}, target: "description", conversationId: first.conversationId });
		expect(completion.mock.calls[2][1].messages).toHaveLength(1);
	});

	test("a shorter retention setting expires idle history without another generation", async () => {
		let now = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Private draft" }));
		const first = await generator.generate({ definition: {}, target: "description" });
		now += 5_000;
		cfgDefinitionGenerationConversationTtlMs.override(settings, 1_000);
		await Bun.sleep(0);
		cfgDefinitionGenerationConversationTtlMs.override(settings, 3_600_000);
		await generator.generate({ definition: {}, target: "description", conversationId: first.conversationId });
		expect(completion.mock.calls[1][1].messages).toHaveLength(1);
	});

	test("mixes only selected bases while preserving preset fields, including empty lists", async () => {
		const completion = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(response({ name: "do-not-overwrite", description: "Mixed description", tools: ["write"] }));
		const bases = [
			{ name: "reader", description: "Read carefully", tools: ["read"] },
			{ name: "writer", description: "Write clearly", tools: ["write"] },
		];
		const result = await generator.generate({
			definition: { name: "chosen", tools: [] },
			target: "all",
			baseDefinitions: bases,
			comment: "Combine their strengths",
		});
		expect(result.fields).toEqual({ name: "chosen", description: "Mixed description", tools: [] });
		const input = completion.mock.calls[0][1].messages[0].content;
		expect(input).toContain("Read carefully");
		expect(input).toContain("Write clearly");
		expect(input).toContain("Combine their strengths");
	});

	test("uses the configured agent-author role rather than a hard-coded model", async () => {
		vi.spyOn(settings, "getModelRole").mockImplementation(role =>
			role === "agent-author" ? "test/author" : undefined,
		);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Generated" }));
		await generator.generate({ definition: {}, target: "description" });
		expect(completion.mock.calls[0][0]).toBe(authorModel);
	});

	test("a one-off author target reaches the wire once; the next run returns to the role", async () => {
		settings.setModelRole("agent-author", "test/author");
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Generated" }));
		await generator.generate({
			definition: {},
			target: "description",
			authorTarget: { kind: "once", selector: "test/thinker", effort: Effort.High },
		});
		expect(completion.mock.calls[0][0]).toBe(reasoningAuthor);
		expect(completion.mock.calls[0][2]).toMatchObject({ reasoning: Effort.High, disableReasoning: false });
		// Forcing the tool would make reasoning transports drop the selected effort.
		expect(completion.mock.calls[0][2]?.toolChoice).toBeUndefined();
		await generator.generate({ definition: {}, target: "description" });
		expect(completion.mock.calls[1][0]).toBe(authorModel);
	});

	test("the role's saved effort reaches the wire, and an unavailable target makes no request", async () => {
		settings.setModelRole("agent-author", "test/thinker:low");
		settings.setRoleEffortSelection("agent-author", { mode: "fixed", level: Effort.High });
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Generated" }));
		await generator.generate({ definition: {}, target: "description" });
		expect(completion.mock.calls[0][2]?.reasoning).toBe(Effort.High);
		await expect(
			generator.generate({
				definition: {},
				target: "description",
				authorTarget: { kind: "once", selector: "test/thinker", effort: Effort.XHigh },
			}),
		).rejects.toThrow();
		expect(completion).toHaveBeenCalledTimes(1);
	});

	test("a changed route starts a fresh conversation, keeping the old one until the new run succeeds", async () => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Role result" }));
		const first = await generator.generate({ definition: {}, target: "description" });
		const override = { kind: "once", selector: "test/thinker", effort: Effort.Low } as const;
		completion.mockResolvedValueOnce({ ...response({}), stopReason: "error", errorMessage: "Provider denied" });
		await expect(
			generator.generate({
				definition: {},
				target: "description",
				conversationId: first.conversationId,
				authorTarget: override,
			}),
		).rejects.toThrow("Provider denied");
		expect(completion.mock.calls[1][1].messages).toHaveLength(1);
		const retained = await generator.generate({
			definition: {},
			target: "description",
			conversationId: first.conversationId,
		});
		expect(completion.mock.calls[2][1].messages).toHaveLength(4);
		expect(retained.conversationId).toBe(first.conversationId);
		const switched = await generator.generate({
			definition: {},
			target: "description",
			conversationId: first.conversationId,
			authorTarget: override,
		});
		expect(completion.mock.calls[3][1].messages).toHaveLength(1);
		expect(switched.conversationId).not.toBe(first.conversationId);
		await generator.generate({ definition: {}, target: "description", conversationId: first.conversationId });
		expect(completion.mock.calls[4][1].messages).toHaveLength(1);
	});

	test("routing pins on one aggregator model are distinct routes, on the wire and in history", async () => {
		const router = buildModel({
			id: "z-ai/glm-4.7",
			name: "GLM 4.7",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		});
		const routed = createDefinitionGenerator<Definition>({
			settings,
			cwd: dir,
			modelRegistry: registry([router]),
			schema: () => schema,
			systemPrompt: () => "Fixture definition schema",
			requestPrompt: request => JSON.stringify(request),
		});
		try {
			const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: "Generated" }));
			const pin = (upstream: string) =>
				({ kind: "once", selector: `openrouter/z-ai/glm-4.7@${upstream}`, effort: "inherit" }) as const;
			const first = await routed.generate({ definition: {}, target: "description", authorTarget: pin("cerebras") });
			const second = await routed.generate({
				definition: {},
				target: "description",
				conversationId: first.conversationId,
				authorTarget: pin("openai"),
			});
			expect(formatModelStringWithRouting(completion.mock.calls[0][0])).toBe("openrouter/z-ai/glm-4.7@cerebras");
			expect(formatModelStringWithRouting(completion.mock.calls[1][0])).toBe("openrouter/z-ai/glm-4.7@openai");
			expect(completion.mock.calls[1][1].messages).toHaveLength(1);
			expect(second.conversationId).not.toBe(first.conversationId);
		} finally {
			routed.dispose();
		}
	});

	test("an Anthropic author at High sends High on the wire and still takes exactly one submission", async () => {
		const opus = getBundledModel("anthropic", "claude-opus-4-7");
		if (!opus) throw new Error("Expected bundled claude-opus-4-7");
		const previousProxy = Bun.env.PI_PROXY_ANTHROPIC;
		// A provider proxy moves first-party requests onto `globalThis.fetch`, where the spy answers them.
		Bun.env.PI_PROXY_ANTHROPIC = "http://proxy.example.test:8080";
		__resetProxyCache();
		const bodies: Record<string, unknown>[] = [];
		let reply = () => anthropicSubmission({ description: "Generated" });
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).startsWith("https://api.anthropic.com/v1/messages"))
					throw new Error(`Unexpected request to ${String(input)}`);
				bodies.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return reply();
			}),
		);
		const anthropic = createDefinitionGenerator<Definition>({
			settings,
			cwd: dir,
			modelRegistry: registry([opus], "sk-ant-test"),
			schema: () => schema,
			systemPrompt: () => "Fixture definition schema",
			requestPrompt: request => JSON.stringify(request),
		});
		try {
			settings.setModelRole("agent-author", "anthropic/claude-opus-4-7");
			settings.setRoleEffortSelection("agent-author", { mode: "fixed", level: Effort.High });
			const result = await anthropic.generate({ definition: {}, target: "description" });
			expect(result.fields).toEqual({ description: "Generated" });
			expect(bodies).toHaveLength(1);
			const body = bodies[0] as {
				thinking?: { type?: string };
				output_config?: { effort?: string };
				tool_choice?: { type?: string };
				tools?: { name?: string }[];
			};
			expect(body.thinking?.type).toBe("adaptive");
			expect(body.output_config?.effort).toBe("high");
			expect(body.tool_choice?.type ?? "auto").toBe("auto");
			expect(body.tools?.map(tool => tool.name)).toContain("submit_definition");

			// Unforced selection still accepts only one submission.
			reply = () => anthropicSubmission({ description: "First" }, { description: "Second" });
			await expect(anthropic.generate({ definition: {}, target: "description" })).rejects.toThrow(
				"structured definition",
			);
		} finally {
			anthropic.dispose();
			if (previousProxy === undefined) delete Bun.env.PI_PROXY_ANTHROPIC;
			else Bun.env.PI_PROXY_ANTHROPIC = previousProxy;
			__resetProxyCache();
		}
	});

	test("Auto effort is classified from the brief alone, never the references", async () => {
		const classify = vi.spyOn(classifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		const completion = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(response({ name: "mixed", description: "Mixed" }));
		await generator.generate({
			definition: {},
			target: "all",
			baseDefinitions: [{ name: "secret", description: "SENTINEL reference body" }],
			comment: "Make it brief",
			authorTarget: { kind: "once", selector: "test/thinker", effort: "auto" },
		});
		expect(classify.mock.calls[0][0]).toEqual({ request: "Make it brief" });
		expect(completion.mock.calls[0][1].messages[0].content).toContain("SENTINEL reference body");
		expect(completion.mock.calls[0][2]?.reasoning).toBe(Effort.High);
	});

	test("rejects invalid, truncated, failed and unstructured output without retaining it", async () => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response({ description: 17 }));
		await expect(generator.generate({ definition: {}, target: "description" })).rejects.toThrow(
			"Invalid generated definition",
		);
		completion.mockResolvedValue({ ...response({}), stopReason: "length" });
		await expect(generator.generate({ definition: {}, target: "description" })).rejects.toThrow("output limit");
		completion.mockResolvedValue({ ...response({}), stopReason: "error", errorMessage: "Provider denied" });
		await expect(generator.generate({ definition: {}, target: "description" })).rejects.toThrow("Provider denied");
		completion.mockResolvedValue({
			...response({}),
			content: [{ type: "text", text: '{"description":"raw JSON"}' }],
		});
		await expect(generator.generate({ definition: {}, target: "description" })).rejects.toThrow(
			"structured definition",
		);
		completion.mockResolvedValue(response({}));
		await expect(generator.generate({ definition: {}, target: "description" })).rejects.toThrow(
			"Invalid generated definition",
		);
	});

	test("cancellation and disposal never deliver or retain a late response", async () => {
		const pending = Promise.withResolvers<ai.AssistantMessage>();
		vi.spyOn(ai, "completeSimple").mockReturnValue(pending.promise);
		const controller = new AbortController();
		const generating = generator.generate({ definition: {}, target: "description", signal: controller.signal });
		await Bun.sleep(0);
		controller.abort();
		pending.resolve(response({ description: "Late result" }));
		await expect(generating).rejects.toThrow();
		generator.dispose();
		await expect(generator.generate({ definition: {}, target: "description" })).rejects.toThrow("disposed");
	});
});
