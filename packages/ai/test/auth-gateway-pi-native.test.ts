import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	AuthGatewayActivity,
	AuthGatewayDrainMeter,
	type AuthGatewayDrainUsage,
	createAuthGatewayRouter,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { type MeterObservation, bindMeterCredential } from "@oh-my-pi/pi-ai/auth/meter-observation";
import * as coworkTransport from "@oh-my-pi/pi-ai/providers/cowork-fetch";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { noStoreErrorResponse } from "@oh-my-pi/pi-ai/auth-gateway/http";
import { encodeStream, parseRequest } from "@oh-my-pi/pi-ai/providers/pi-native-server";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	Usage,
} from "@oh-my-pi/pi-ai/types";
import { parseClaudeRateLimitHeaders } from "@oh-my-pi/pi-ai/usage/claude";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { anthropicChunks } from "./helpers/factory-droid";

function makeEventStream(events: AssistantMessageEvent[], final: AssistantMessage): AssistantMessageEventStream {
	async function* iter() {
		for (const e of events) yield e;
	}
	const stream = iter() as unknown as AssistantMessageEventStream;
	(stream as { result(): Promise<AssistantMessage> }).result = async () => final;
	return stream;
}

async function collectSse(stream: ReadableStream<Uint8Array>): Promise<string[]> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buf = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
	}
	buf += decoder.decode();
	// SSE comment frames (`: keepalive`) carry no event; spec-compliant clients skip them.
	return buf.split("\n\n").filter(s => s.length > 0 && !s.startsWith(":"));
}

function parseSseLine(line: string): unknown {
	const stripped = line.replace(/^data: /, "");
	if (stripped === "[DONE]") return "[DONE]";
	return JSON.parse(stripped);
}

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function baseAssistant(overrides?: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

const baseContext: Context = {
	systemPrompt: ["you are helpful"],
	messages: [{ role: "user", content: "hi", timestamp: 0 }],
};

describe("pi-native parseRequest", () => {
	it("accepts modelId + context and returns canonical shape", () => {
		const parsed = parseRequest({
			modelId: "claude-sonnet-4-5",
			context: baseContext,
			options: { temperature: 0.5, reasoning: Effort.High },
			stream: false,
		});
		expect(parsed.modelId).toBe("claude-sonnet-4-5");
		expect(parsed.context).toEqual(baseContext);
		expect(parsed.options.temperature).toBe(0.5);
		expect(parsed.options.reasoning).toBe(Effort.High);
		expect(parsed.stream).toBe(false);
	});

	it("falls back to model.id when modelId is absent (streamProxy compat)", () => {
		const parsed = parseRequest({
			model: { id: "claude-opus-4-1", provider: "anthropic", api: "anthropic-messages" },
			context: baseContext,
		});
		expect(parsed.modelId).toBe("claude-opus-4-1");
	});

	it("accepts top-level string `model` as the id (extra compat)", () => {
		const parsed = parseRequest({
			model: "gpt-5",
			context: baseContext,
		});
		expect(parsed.modelId).toBe("gpt-5");
	});

	it("defaults stream to true when omitted", () => {
		const parsed = parseRequest({ modelId: "x", context: baseContext });
		expect(parsed.stream).toBe(true);
	});

	it("drops server-controlled and unknown option keys", () => {
		const parsed = parseRequest({
			modelId: "x",
			context: baseContext,
			options: {
				temperature: 0.2,
				cachedContent: "cachedContents/caller-owned-corpus",
				apiKey: "should-be-stripped",
				signal: {},
				fetch: () => {},
				onPayload: () => {},
				onResponse: () => {},
				onSseEvent: () => {},
				execHandlers: {},
				providerSessionState: new Map(),
				notARealField: "ignored",
			},
		});
		expect(parsed.options).toEqual({ temperature: 0.2, cachedContent: "cachedContents/caller-owned-corpus" });
		expect("apiKey" in parsed.options).toBe(false);
		expect("signal" in parsed.options).toBe(false);
		expect("fetch" in parsed.options).toBe(false);
		expect("onPayload" in parsed.options).toBe(false);
		expect("onResponse" in parsed.options).toBe(false);
		expect("onSseEvent" in parsed.options).toBe(false);
		expect("notARealField" in parsed.options).toBe(false);
	});

	it("preserves loopGuard so the remote cook pass can disable the server-side guard", () => {
		const parsed = parseRequest({
			modelId: "x",
			context: baseContext,
			options: { loopGuard: { enabled: false } },
		});
		expect(parsed.options.loopGuard).toEqual({ enabled: false });
	});

	it("forwards acceptEmptyResponse so a passive Google advisor can accept silence server-side", () => {
		const parsed = parseRequest({
			modelId: "google/gemini-3.6-flash",
			context: baseContext,
			options: { acceptEmptyResponse: true },
		});
		expect(parsed.options.acceptEmptyResponse).toBe(true);
	});

	it("forwards omitDemotedReasoning so a stripped retry leaves other models' reasoning out server-side", () => {
		const parsed = parseRequest({
			modelId: "anthropic/claude-opus-5-5",
			context: baseContext,
			options: { omitDemotedReasoning: true },
		});
		expect(parsed.options.omitDemotedReasoning).toBe(true);
	});

	it("preserves headers, metadata, sessionId, thinkingBudgets, and hidden thinking summaries", () => {
		const parsed = parseRequest({
			modelId: "x",
			context: baseContext,
			options: {
				headers: { "x-foo": "bar" },
				metadata: { user_id: "u" },
				sessionId: "explicit-session",
				thinkingBudgets: { high: 8192 },
				hideThinkingSummary: true,
				stopSequences: ["\n\n"],
				toolChoice: "required",
				serviceTier: "priority",
				cacheRetention: "long",
			},
		});
		expect(parsed.options.headers).toEqual({ "x-foo": "bar" });
		expect(parsed.options.metadata).toEqual({ user_id: "u" });
		expect(parsed.options.sessionId).toBe("explicit-session");
		expect(parsed.options.thinkingBudgets).toEqual({ high: 8192 });
		expect(parsed.options.hideThinkingSummary).toBe(true);
		expect(parsed.options.stopSequences).toEqual(["\n\n"]);
		expect(parsed.options.toolChoice).toBe("required");
		expect(parsed.options.serviceTier).toBe("priority");
		expect(parsed.options.cacheRetention).toBe("long");
	});
	it("preserves Bedrock guardrails in the canonical options bag", () => {
		const parsed = parseRequest({
			modelId: "amazon-bedrock/amazon.nova-lite-v1:0",
			context: baseContext,
			options: {
				guardrailIdentifier: "arn:aws:bedrock:eu-west-1:123456789012:guardrail/example",
				guardrailVersion: "7",
				guardrailTrace: "enabled_full",
			},
		});

		expect(parsed.options).toMatchObject({
			guardrailIdentifier: "arn:aws:bedrock:eu-west-1:123456789012:guardrail/example",
			guardrailVersion: "7",
			guardrailTrace: "enabled_full",
		});
	});
	it("preserves requestMetadata in the canonical options bag", () => {
		const parsed = parseRequest({
			modelId: "amazon-bedrock/amazon.nova-lite-v1:0",
			context: baseContext,
			options: { requestMetadata: { team: "growth" } },
		});

		expect(parsed.options.requestMetadata).toEqual({ team: "growth" });
	});

	it("rejects missing required fields", () => {
		expect(() => parseRequest({ context: baseContext })).toThrow(/modelId/);
		expect(() => parseRequest({ modelId: "x" })).toThrow(/context/);
		expect(() => parseRequest({ modelId: "x", context: { systemPrompt: [] } })).toThrow(/messages/);
	});

	it("rejects non-object body", () => {
		expect(() => parseRequest(null)).toThrow();
		expect(() => parseRequest("hello")).toThrow();
		expect(() => parseRequest([])).toThrow();
	});

	it("validates systemPrompt and tools shape", () => {
		expect(() => parseRequest({ modelId: "x", context: { systemPrompt: "not array", messages: [] } })).toThrow(
			/systemPrompt/,
		);
		expect(() => parseRequest({ modelId: "x", context: { messages: [], tools: "not array" } })).toThrow(/tools/);
	});

	it("skips null and undefined option values", () => {
		const parsed = parseRequest({
			modelId: "x",
			context: baseContext,
			options: { temperature: null, topP: undefined, maxTokens: 100 },
		});
		expect("temperature" in parsed.options).toBe(false);
		expect("topP" in parsed.options).toBe(false);
		expect(parsed.options.maxTokens).toBe(100);
	});
});

describe("pi-native gateway cache controls", () => {
	it("delivers statefulResponses false to the provider stream", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-pi-native-cache-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
		const mock = createMockModel({ provider: "openrouter", id: "pi-native-cache" });
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => mock,
			version: "test",
		});

		try {
			mock.push({ content: ["ok"] });
			const response = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
				body: JSON.stringify({
					modelId: "pi-native-cache",
					context: baseContext,
					options: { promptCacheKey: "bench-cache-pair", statefulResponses: false },
					stream: false,
				}),
			});

			expect(response.status).toBe(200);
			await response.json();
			expect(mock.calls).toHaveLength(1);
			expect(mock.calls[0]?.options).toMatchObject({
				promptCacheKey: "bench-cache-pair",
				statefulResponses: false,
			});
		} finally {
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
			clearCustomApis();
		}
	});
});
describe("pi-native gateway catalog", () => {
	it("serves model facts without the gateway's routing or account state", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-pi-native-models-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		const served = buildModel({
			id: "gpt-gateway-only",
			name: "Gateway Only",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 500_000,
			maxContextWindow: 922_000,
			maxTokens: 128_000,
			headers: { "chatgpt-account-id": "acct-1" },
			accountAccess: { "acct-1": {} },
		});
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => served,
			listModels: () => [served],
			version: "test",
		});
		try {
			expect((await fetch(`${handle.url}/v1/pi/models`)).status).toBe(401);
			const response = await fetch(`${handle.url}/v1/pi/models`, {
				headers: { Authorization: "Bearer test-token" },
			});
			expect(response.status).toBe(200);
			const { models } = (await response.json()) as { models: Array<Record<string, unknown>> };
			expect(models).toHaveLength(1);
			expect(models[0]).toMatchObject({
				id: "gpt-gateway-only",
				provider: "openai-codex",
				contextWindow: 500_000,
				maxContextWindow: 922_000,
				thinking: { efforts: served.thinking?.efforts },
			});
			for (const key of ["baseUrl", "headers", "accountAccess"]) expect(models[0]).not.toHaveProperty(key);
		} finally {
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("pi-native gateway retry budgets", () => {
	it("limits upstream OpenAI requests on persistent 429", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-pi-native-retry-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openai", "test-key");
		const model = buildModel({
			id: "memory-429",
			name: "Memory 429",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.test/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32_000,
			maxTokens: 4096,
		});
		let upstreamRequests = 0;
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => model,
			version: "test",
			fetch: async () => {
				upstreamRequests++;
				return Response.json(
					{ error: { message: "rate limited", type: "rate_limit_error" } },
					{ status: 429, headers: { "retry-after": "0" } },
				);
			},
		});

		try {
			const response = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
				body: JSON.stringify({
					modelId: "openai/memory-429",
					context: baseContext,
					options: { maxHttpAttempts: 3 },
					stream: false,
				}),
			});
			expect(response.ok).toBe(false);
			expect(upstreamRequests).toBe(3);
		} finally {
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

it("meters native Claude through its default transport and binds both same-bearer attempts", async () => {
	// If the gateway bypasses coworkFetch, the fallback can only reach this local rejection.
	const upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => new Response("unexpected fallback transport", { status: 400 }),
	});
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: () => undefined,
		rankingStrategyResolver: () => undefined,
	});
	const model = buildModel({
		provider: "anthropic",
		id: "claude-sonnet-5",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		baseUrl: upstream.url.origin,
		reasoning: false,
		input: ["text"],
		cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 128,
	});
	const observations: MeterObservation[] = [];
	const settlements: AuthGatewayDrainUsage[] = [];
	const pending: Promise<void>[] = [];
	const router = createAuthGatewayRouter(
		{
			storage,
			resolveModel: () => model,
			drain: {
				observe: observation => observations.push(observation),
				record: usage => settlements.push(usage),
			},
		},
		task => pending.push(task),
	);
	const access = "sk-ant-oat01-gateway-meter-fixture";
	const seen: { authorization: string | null; receivedAt: number }[] = [];
	const send = vi.spyOn(coworkTransport, "coworkFetch").mockImplementation(async (_input, init) => {
		const first = seen.length === 0;
		const full = anthropicChunks("retried successfully");
		const frames = first
			? [full[0], JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })]
			: full;
		const wire = frames.map(chunk => `event: ${JSON.parse(chunk).type}\ndata: ${chunk}\n\n`).join("");
		seen.push({ authorization: new Headers(init?.headers).get("authorization"), receivedAt: Date.now() });
		return new Response(wire, {
			headers: {
				"content-type": "text/event-stream",
				"anthropic-ratelimit-unified-7d-utilization": first ? "0.21" : "0.73",
			},
		});
	});
	const capture = vi.spyOn(storage.usage, "observeMeterHeaders");
	const billing = vi.spyOn(storage.usage, "observe");
	try {
		await storage.credentials.set("anthropic", [
			{ type: "oauth", accountId: "meter-fixture", access, refresh: "unused", expires: Date.now() + 3_600_000 },
		]);
		storage.usage.setProvider("anthropic", {
			id: "anthropic",
			fetchUsage: async () => null,
			parseRateLimitHeaders: parseClaudeRateLimitHeaders,
		});
		const [row] = storage.credentials.list("anthropic");
		const response = await router.route(
			new Request("http://gateway.test/v1/pi/stream", {
				method: "POST",
				body: JSON.stringify({ modelId: model.id, context: baseContext, stream: false }),
			}),
			"test",
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			message: { content: [{ type: "text", text: "retried successfully" }] },
		});
		await Promise.all(pending);
		expect(seen.map(attempt => attempt.authorization)).toEqual([`Bearer ${access}`, `Bearer ${access}`]);
		expect(observations.map(observation => observation.report?.limits[0]?.amount)).toMatchObject([
			{ used: 21 },
			{ used: 73 },
		]);
		expect(settlements).toMatchObject([
			{ binding: { credentialId: row.id }, tokens: { input: 7, output: 0 } },
			{ binding: { credentialId: row.id }, tokens: { input: 7, output: 5 } },
		]);
		expect(billing.mock.calls).toHaveLength(2);
		expect(settlements[0]?.at).toBeGreaterThanOrEqual(billing.mock.calls[0][0].at!);
		for (const [i, attempt] of seen.entries()) {
			const capturedAt = capture.mock.calls[i]?.[3];
			if (capturedAt === undefined) throw new Error("meter observation omitted its capture time");
			expect(capturedAt).toBeGreaterThanOrEqual(attempt.receivedAt);
			expect(observations[i]?.at).toBe(capturedAt);
			expect(settlements[i]?.startedAt).toBeLessThanOrEqual(attempt.receivedAt);
			expect(settlements[i]?.at).toBeGreaterThanOrEqual(capturedAt);
		}
	} finally {
		billing.mockRestore();
		capture.mockRestore();
		send.mockRestore();
		router.close();
		storage.close();
		upstream.stop(true);
	}
});

it.each(["disconnect", "silent retry", "pre-dispatch cancellation"])(
	"measures quota coverage without inventing usage after %s",
	async scenario => {
		const disconnect = scenario === "disconnect";
		const beforeDispatch = scenario === "pre-dispatch cancellation";
		const caller = new AbortController();
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
			usageProviderResolver: () => undefined,
			rankingStrategyResolver: () => undefined,
		});
		const model = buildModel({
			provider: "anthropic",
			id: "claude-sonnet-5",
			name: "Claude Sonnet",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 128,
		});
		let now = Date.now() - 1;
		const meter = new AuthGatewayDrainMeter({ now: () => now, sample: async () => null });
		if (beforeDispatch) {
			const trackTurn = meter.trackTurn.bind(meter);
			vi.spyOn(meter, "trackTurn").mockImplementation((provider, kind, since) => {
				const release = trackTurn(provider, kind, since);
				if (kind === undefined) caller.abort();
				return release;
			});
		}
		const activity = new AuthGatewayActivity();
		const pending: Promise<void>[] = [];
		const submitted = Promise.withResolvers<number>();
		const lostConnection = Promise.withResolvers<void>();
		const billing = vi.spyOn(storage.usage, "observe");
		let attempts = 0;
		const router = createAuthGatewayRouter(
			{
				storage,
				resolveModel: () => model,
				drain: meter,
				activity,
				fetch: async () => {
					const first = ++attempts === 1;
					const headers = { "content-type": "text/event-stream" };
					if (first) {
						const capturedAt = Date.now();
						now = capturedAt + 1_000;
						submitted.resolve(capturedAt);
						if (disconnect) {
							return new Response(
								new ReadableStream({
									async pull(controller) {
										await lostConnection.promise;
										controller.error(new Error("connection closed before first frame"));
									},
								}),
								{ headers },
							);
						}
					}
					const frames = first
						? [JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })]
						: anthropicChunks("retried successfully");
					const wire = frames.map(chunk => `event: ${JSON.parse(chunk).type}\ndata: ${chunk}\n\n`).join("");
					return new Response(wire, { headers });
				},
			},
			task => pending.push(task),
		);
		try {
			await storage.credentials.set("anthropic", { type: "api_key", key: "meter-fixture-key" });
			const binding = bindMeterCredential(storage.credentials.list("anthropic")[0]);
			if (!binding) throw new Error("missing fixture credential");
			const observe = (at: number, usedFraction: number): void => {
				meter.observe({
					at,
					binding,
					source: "report",
					report: {
						provider: binding.provider,
						fetchedAt: at,
						limits: [
							{
								id: "quota",
								label: "Quota",
								scope: { provider: binding.provider, shared: true },
								amount: { unit: "percent", usedFraction },
							},
						],
					},
				});
			};
			observe(now, 0.1);
			const response = await router.route(
				new Request("http://gateway.test/v1/pi/stream", {
					method: "POST",
					signal: caller.signal,
					body: JSON.stringify({ modelId: model.id, context: baseContext, stream: disconnect }),
				}),
				"test",
			);
			expect(response.status).toBe(beforeDispatch ? 499 : 200);
			if (beforeDispatch) now += 1_000;
			const capturedAt = beforeDispatch ? now : await submitted.promise;
			if (disconnect) {
				await response.body?.cancel();
				lostConnection.resolve();
			} else if (!beforeDispatch) {
				expect(await response.json()).toMatchObject({
					message: { content: [{ type: "text", text: "retried successfully" }] },
				});
			}
			await Promise.all(pending);
			// Deliver the quota increase after settlement, even when sampled at dispatch.
			observe(capturedAt, 0.2);
			const window = meter.report([binding]).accounts[0]?.windows[0];
			expect(window?.observations.at(-1)).toMatchObject(
				beforeDispatch ? { state: "external" } : { state: "stale", reason: "unbound-traffic" },
			);
			expect(window?.externalPct).toBeCloseTo(beforeDispatch ? 10 : 0);
			const expectedAttempts = beforeDispatch ? 0 : disconnect ? 1 : 2;
			expect(attempts).toBe(expectedAttempts);
			expect(billing.mock.calls.map(([report]) => report.usage)).toEqual(
				expectedAttempts === 2 ? [{ input: 7, output: 5, cacheRead: 0, cacheWrite: 0 }] : [],
			);
			expect(activity.query({})).toMatchObject([
				expectedAttempts === 2
					? { attempts: 2, status: "succeeded", billedUsd: null, tokens: { input: 7, output: 5 } }
					: { attempts: expectedAttempts, status: "aborted", billedUsd: null, estimatedUsd: null, tokens: null },
			]);
		} finally {
			lostConnection.resolve();
			billing.mockRestore();
			router.close();
			activity.close();
			storage.close();
		}
	},
);

describe("pi-native gateway reasoning flags", () => {
	it("delivers a forced reasoning-off to the provider stream", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-pi-native-reasoning-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
		const mock = createMockModel({ provider: "openrouter", id: "pi-native-reasoning" });
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => mock,
			version: "test",
		});

		try {
			mock.push({ content: ["ok"] });
			const response = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
				body: JSON.stringify({
					modelId: "pi-native-reasoning",
					context: baseContext,
					options: { reasoning: Effort.Medium, forceReasoningOff: true },
					stream: false,
				}),
			});

			expect(response.status).toBe(200);
			await response.json();
			expect(mock.calls).toHaveLength(1);
			// A gateway-routed side turn must be able to force reasoning off, not
			// only disable it — dropping the flag here silently re-enables thinking.
			expect(mock.calls[0]?.options).toMatchObject({ reasoning: Effort.Medium, forceReasoningOff: true });
		} finally {
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
			clearCustomApis();
		}
	});
});

describe("pi-native gateway usage attribution", () => {
	it("records observed usage under the caller's x-omp-* identity, host-fallback when absent", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-pi-native-usage-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
		const recorded: Array<{
			provider: string;
			model: string;
			usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
			costUsd?: number;
			client?: { installId: string; hostname?: string; app?: string };
		}> = [];
		const spy = vi.spyOn(storage.usage, "observe").mockImplementation(entry => {
			recorded.push(entry);
		});
		const mock = createMockModel({ provider: "openrouter", id: "pi-native-usage" });
		const handle = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["test-token"],
			storage,
			resolveModel: () => mock,
			version: "test",
		});

		try {
			const usage = { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: { total: 0.75 } };
			mock.push({ content: ["ok"], usage });
			const attributed = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: {
					Authorization: "Bearer test-token",
					"Content-Type": "application/json",
					"x-omp-install-id": "robomp-install",
					"x-omp-hostname": "robomp-box",
					"x-omp-app": "robomp",
				},
				body: JSON.stringify({ modelId: "pi-native-usage", context: baseContext, stream: false }),
			});
			expect(attributed.status).toBe(200);
			await attributed.json();
			expect(recorded).toHaveLength(1);
			expect(recorded[0]).toMatchObject({
				provider: "openrouter",
				model: "pi-native-usage",
				usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2 },
				costUsd: 0.75,
				client: { installId: "robomp-install", hostname: "robomp-box", app: "robomp" },
			});

			// No identity headers → the burn still lands somewhere: the gateway
			// host's own install id under the `gateway` app label.
			mock.push({ content: ["ok"], usage });
			const anonymous = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
				body: JSON.stringify({ modelId: "pi-native-usage", context: baseContext, stream: false }),
			});
			expect(anonymous.status).toBe(200);
			await anonymous.json();
			expect(recorded).toHaveLength(2);
			expect(recorded[1]?.client?.app).toBe("gateway");
			expect(recorded[1]?.client?.installId.length).toBeGreaterThan(0);

			// Zero-usage turns (pre-flight failures) never record.
			mock.push({ content: ["ok"] });
			const zeroUsage = await fetch(`${handle.url}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
				body: JSON.stringify({ modelId: "pi-native-usage", context: baseContext, stream: false }),
			});
			expect(zeroUsage.status).toBe(200);
			await zeroUsage.json();
			expect(recorded).toHaveLength(2);
		} finally {
			spy.mockRestore();
			await handle.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
			clearCustomApis();
		}
	});
});

describe("pi-native encodeStream", () => {
	it("ships every AssistantMessageEvent verbatim, terminated by [DONE]", async () => {
		// Pi-native is omp-talks-to-omp: the client feeds parsed events directly
		// into `AssistantMessageEventStream.push()`, so the wire IS the canonical
		// event type. No partial-stripping, no per-event re-shaping.
		const finalMessage = baseAssistant({
			content: [{ type: "text", text: "hi" }],
			usage: { ...ZERO_USAGE, input: 4, output: 2, totalTokens: 6 },
		});
		const partialAfterDelta: AssistantMessage = baseAssistant({
			content: [{ type: "text", text: "hi" }],
		});
		const events: AssistantMessageEvent[] = [
			{ type: "start", partial: baseAssistant() },
			{ type: "text_start", contentIndex: 0, partial: baseAssistant({ content: [{ type: "text", text: "" }] }) },
			{ type: "text_delta", contentIndex: 0, delta: "hi", partial: partialAfterDelta },
			{ type: "text_end", contentIndex: 0, content: "hi", partial: partialAfterDelta },
			{ type: "done", reason: "stop", message: finalMessage },
		];
		const chunks = await collectSse(encodeStream(makeEventStream(events, finalMessage)));
		const parsed = chunks.map(parseSseLine);

		// Every payload is the input event verbatim — partials, signatures,
		// usage all intact. Terminator follows `done`/`error`.
		expect(parsed.length).toBe(events.length + 1);
		for (let i = 0; i < events.length; i++) {
			expect(parsed[i]).toEqual(JSON.parse(JSON.stringify(events[i])));
		}
		expect(parsed[parsed.length - 1]).toBe("[DONE]");
	});

	it("stops streaming after a terminal `done` and emits [DONE] once", async () => {
		const final = baseAssistant();
		const events: AssistantMessageEvent[] = [
			{ type: "done", reason: "stop", message: final },
			// This trailing event must NOT reach the wire — terminal events end
			// the stream so the client iterator resolves cleanly.
			{ type: "text_delta", contentIndex: 0, delta: "ghost", partial: final },
		];
		const parsed = (await collectSse(encodeStream(makeEventStream(events, final)))).map(parseSseLine);
		expect(parsed.length).toBe(2);
		expect((parsed[0] as { type: string }).type).toBe("done");
		expect(parsed[1]).toBe("[DONE]");
	});

	it("forwards `error` events verbatim, then closes with [DONE]", async () => {
		const errored = baseAssistant({
			stopReason: "error",
			errorMessage: "upstream blew up",
			usage: { ...ZERO_USAGE, input: 3 },
		});
		const events: AssistantMessageEvent[] = [{ type: "error", reason: "error", error: errored }];
		const parsed = (await collectSse(encodeStream(makeEventStream(events, errored)))).map(parseSseLine);
		expect(parsed[0]).toEqual({ type: "error", reason: "error", error: JSON.parse(JSON.stringify(errored)) });
		expect(parsed[1]).toBe("[DONE]");
	});

	it("emits a synthetic error envelope when the source iterator throws", async () => {
		// Source-stream failures (network drop after `streamSimple` returned)
		// must not hang the client. We surface a minimal `error` event followed
		// by `[DONE]` so the iterator on the other end resolves.
		const broken = (async function* () {
			yield { type: "start", partial: baseAssistant() } satisfies AssistantMessageEvent;
			throw new Error("connection reset");
		})() as unknown as AssistantMessageEventStream;
		(broken as { result(): Promise<AssistantMessage> }).result = async () => baseAssistant();

		const parsed = (await collectSse(encodeStream(broken))).map(parseSseLine);
		expect((parsed[0] as { type: string }).type).toBe("start");
		expect(parsed[1]).toEqual({ type: "error", reason: "error", errorMessage: "connection reset" });
		expect(parsed[2]).toBe("[DONE]");
	});

	it("puts a keepalive on the wire before a silent source yields its first event", async () => {
		// A model thinking for minutes must not leave the connection byte-less:
		// Bun fetch and proxies cut silent responses at ~300 s (issue #17363).
		const { promise: firstEvent, resolve: releaseFirstEvent } = Promise.withResolvers<void>();
		const final = baseAssistant();
		const silent = (async function* () {
			await firstEvent;
			yield { type: "done", reason: "stop", message: final } satisfies AssistantMessageEvent;
		})() as unknown as AssistantMessageEventStream;
		(silent as { result(): Promise<AssistantMessage> }).result = async () => final;

		const reader = encodeStream(silent).getReader();
		const first = await reader.read();
		expect(new TextDecoder().decode(first.value)).toBe(": keepalive\n\n");

		releaseFirstEvent();
		const rest: string[] = [];
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			rest.push(new TextDecoder().decode(value));
		}
		expect(rest.join("")).toBe(
			`data: ${JSON.stringify({ type: "done", reason: "stop", message: final })}\n\ndata: [DONE]\n\n`,
		);
	});
});

describe("pi-native error envelope", () => {
	it("emits { error: { type, message } } with the given status", async () => {
		const res = noStoreErrorResponse(401, "authentication_error", "no credential");
		expect(res.status).toBe(401);
		expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
		expect(await res.json()).toEqual({ error: { type: "authentication_error", message: "no credential" } });
	});
});
