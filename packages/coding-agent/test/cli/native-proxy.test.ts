import { expect, test } from "bun:test";
import * as path from "node:path";
import { AuthStorage, type Context, type FetchImpl, streamSimple } from "@oh-my-pi/pi-ai";
import { hashAuthGatewayToken, startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { parseAuthGatewayCatalog } from "@oh-my-pi/pi-ai/auth-gateway/catalog";
import { getOAuthProvider, registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { indexModelsByRequestId, resolveGatewayModel } from "../../src/cli/auth-gateway-cli";
import { cfgModelFactsEnabled, cfgModelFactsSources } from "../../src/config/model-facts";
import { ModelRegistry } from "../../src/config/model-registry";
import { resolveCliModel, resolveProviderModelReference } from "../../src/config/model-resolver";
import { ModelsConfigFile } from "../../src/config/models-config";
import { Settings } from "../../src/config/settings";
import { logoutCredential } from "../../src/slash-commands/helpers/logout";

function chatReply(model: string, answer: string): Response {
	const chunk = { id: "chat-fixture", object: "chat.completion.chunk", created: 1, model };
	const events = [
		{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] },
		{
			...chunk,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
		},
	];
	return new Response(`${events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

const firstKey = "NPI_TEST_PROXY_TOKEN";
const secondKey = "!gateway-command-shaped-token";

test("native proxy login discovers scoped resolved models and streams beside NeoProxy without sharing keys", async () => {
	using profile = TempDir.createSync("@native-proxy-");
	const configPath = path.join(profile.path(), "models.yml");
	const storage = await AuthStorage.create(":memory:");
	const serverStorage = await AuthStorage.create(":memory:");
	const priorProviders = ["proxy", "neoproxy"].map(id => ({ id, provider: getOAuthProvider(id) }));
	const upstreamCalls: Array<[string, string | null]> = [];
	const legacyCalls: Array<[string, string | null]> = [];
	using upstream = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = await request.json();
			if (!isRecord(body) || typeof body.model !== "string") return new Response(null, { status: 400 });
			upstreamCalls.push([body.model, request.headers.get("authorization")]);
			return chatReply(body.model, "native answer");
		},
	});
	using legacy = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			const credential = request.headers.get("authorization");
			legacyCalls.push([pathname, credential]);
			if (credential !== "Bearer legacy-key") return new Response(null, { status: 401 });
			if (pathname === "/v1/models") {
				return Response.json({ data: [{ id: "neoproxy/old-model", supported_endpoint_types: ["openai"] }] });
			}
			const body = await request.json();
			if (pathname === "/v1/chat/completions" && isRecord(body) && body.model === "neoproxy/old-model") {
				return chatReply(body.model, "legacy answer");
			}
			return new Response(null, { status: 404 });
		},
	});
	const serverModel = {
		...buildModel({
			id: "shared-model",
			provider: "first",
			name: "Our Resolved Model",
			api: "openai-completions",
			baseUrl: `${upstream.url.origin}/v1`,
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 30_123,
			maxTokens: 4_321,
			cost: {
				input: 2.1,
				output: 6.3,
				cacheRead: 0.3,
				cacheWrite: 2.9,
				longContext: { inputThreshold: 28_000, input: 3, output: 8, cacheRead: 0.8, cacheWrite: 4 },
			},
		}),
		thinking: { mode: "effort" as const, efforts: [Effort.Low, Effort.XHigh], defaultLevel: Effort.XHigh },
	};
	const freeRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const secondModel = {
		...serverModel,
		provider: "second",
		contextWindow: null,
		maxTokens: null,
		cost: freeRates,
		pricingStatus: "free" as const,
	};
	const providers = new Set(["first", "second"]);
	let index = indexModelsByRequestId([serverModel, secondModel], providers, ["first", "second"]);
	const gateway = startAuthGateway({
		bind: "127.0.0.1:0",
		bearerTokens: ["owner-key"],
		storage: serverStorage,
		clients: [
			{ name: "first", tokenSha256: hashAuthGatewayToken(firstKey), models: ["first/*"] },
			{ name: "second", tokenSha256: hashAuthGatewayToken(secondKey), models: ["second/shared-model"] },
		],
		resolveModel: (id, options) => resolveGatewayModel(id, index, options),
		listModels: () => index.models,
		version: "test",
	});
	try {
		await serverStorage.credentials.set("first", { type: "api_key", key: "server-first-upstream-key" });
		await serverStorage.credentials.set("second", { type: "api_key", key: "server-second-upstream-key" });
		const origin = new URL(gateway.url).origin;
		const localFetch: FetchImpl = (input, init) => {
			const target = new URL(input instanceof Request ? input.url : String(input));
			if (target.origin !== origin && target.origin !== legacy.url.origin)
				throw new Error("Non-fixture network request blocked");
			return fetch(input, init);
		};
		const settings = Settings.isolated({});
		cfgModelFactsEnabled.set(settings, true);
		cfgModelFactsSources.set(settings, ["local-collision"]);
		const registry = new ModelRegistry(storage, configPath, {
			fetch: localFetch,
			settings,
			cacheDbPath: path.join(profile.path(), "models.db"),
		});
		storage.keys.setResolver(async value =>
			value === firstKey || value === secondKey ? "test-config-value-expansion" : value,
		);
		const cliModel = "proxy/second/shared-model";
		const localBaseUrl = "https://collision.invalid/v1";
		registry.registerProvider("local-collision", {
			baseUrl: localBaseUrl,
			api: "openai-completions",
			apiKey: "test-local-collision-key",
			fetchDynamicModels: async () =>
				[cliModel, "second/shared-model"].map(id => ({
					id,
					name: "Wrong provider",
					provider: "local-collision",
					baseUrl: localBaseUrl,
					api: "openai-completions",
					reasoning: false,
					input: ["text"],
					contextWindow: 80_000,
					maxTokens: 8_000,
					cost: { input: 88, output: 99, cacheRead: 0, cacheWrite: 0 },
				})),
		});
		const login = async (provider: string, endpoint: string, key: string) => {
			await storage.oauth.login(provider, {
				onAuth: () => {
					throw new Error("Expected assigned-key onboarding");
				},
				onPrompt: async prompt => (prompt.secret ? ` \t${key}\n ` : prompt.allowEmpty ? "" : endpoint),
				fetch: localFetch,
			});
		};
		await login("neoproxy", legacy.url.origin, "legacy-key");
		const legacyConfig = ModelsConfigFile.relocate(configPath).load()!.providers?.neoproxy;
		await login("proxy", origin, firstKey);
		await login("proxy", origin, secondKey);
		const file = ModelsConfigFile.relocate(configPath);
		const config = file.load()!;
		expect(config.providers?.proxy?.baseUrl).toBe(`${origin}/v1`);
		expect(config.providers?.neoproxy?.baseUrl).toBe(`${legacy.url.origin}/v1`);
		expect(config.providers?.neoproxy).toEqual(legacyConfig);
		expect(await Bun.file(file.path()).text()).not.toContain(firstKey);
		for (const [key, selector] of [
			[firstKey, "first/shared-model"],
			[secondKey, "second/shared-model"],
		]) {
			const response = await fetch(`${origin}/v1/models`, { headers: { Authorization: `Bearer ${key}` } });
			expect(response.headers.get("cache-control")).toBe("no-store");
			const rows = parseAuthGatewayCatalog(await response.json());
			expect(rows.map(row => row.id)).toEqual([selector]);
		}
		await registry.refreshProvider("neoproxy", "online");
		await registry.refreshProvider("proxy", "online");
		const models = registry.getProviderModels("proxy");
		const selected = resolveProviderModelReference("proxy", "first/shared-model", models)!;
		expect(selected).toMatchObject({
			provider: "proxy",
			id: "first/shared-model",
			gatewayModelId: "first/shared-model",
			transport: "pi-native",
			name: serverModel.name,
			reasoning: serverModel.reasoning,
			input: serverModel.input,
			contextWindow: serverModel.contextWindow,
			maxTokens: serverModel.maxTokens,
			cost: serverModel.cost,
		});
		expect(getSupportedEfforts(selected)).toEqual(getSupportedEfforts(serverModel));
		expect(selected.thinking?.defaultLevel).toBe(serverModel.thinking.defaultLevel);
		const second = resolveProviderModelReference("proxy", "second/shared-model", models)!;
		expect(second).toMatchObject({ contextWindow: null, maxTokens: null, cost: freeRates, pricingStatus: "free" });
		expect(registry.getAvailable().some(model => model.provider === "local-collision" && model.id === cliModel)).toBe(
			true,
		);
		expect(resolveCliModel({ cliModel, modelRegistry: registry }).model?.provider).toBe("proxy");
		const context: Context = { messages: [{ role: "user", content: "test native dispatch", timestamp: 1 }] };
		const observed: Array<[string, string | null, string]> = [];
		const inferenceFetch: FetchImpl = async (input, init) => {
			const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
			const body = await request.json();
			if (!isRecord(body) || typeof body.modelId !== "string") throw new Error("Expected a native gateway request");
			observed.push([new URL(request.url).pathname, request.headers.get("authorization"), body.modelId]);
			return localFetch(input, init);
		};
		for (const model of [selected, second]) {
			const result = await streamSimple(model, context, {
				apiKey: registry.resolver(model),
				fetch: inferenceFetch,
			}).result();
			expect(result.content).toContainEqual({ type: "text", text: "native answer" });
		}
		expect(observed).toEqual([
			["/v1/pi/stream", `Bearer ${firstKey}`, "first/shared-model"],
			["/v1/pi/stream", `Bearer ${secondKey}`, "second/shared-model"],
		]);
		expect(upstreamCalls).toEqual([
			["shared-model", "Bearer server-first-upstream-key"],
			["shared-model", "Bearer server-second-upstream-key"],
		]);
		for (const { id, credential } of storage.credentials.list("proxy")) {
			if (credential.type !== "api_key") throw new Error("Expected a stored bearer");
			const expectedFingerprint = await storage.keys.fingerprintPinned(id, "proxy");
			expect(expectedFingerprint).toBeDefined();
			expect(
				await storage.keys.getPinned(id, "literal-key-test", {
					expectedProvider: "proxy",
					expectedFingerprint: expectedFingerprint!,
				}),
			).toBe(credential.key);
		}
		expect(await storage.keys.peek("proxy")).toBe(firstKey);

		const rollback = resolveCliModel({ cliModel: "neoproxy/old-model:high", modelRegistry: registry });
		expect(rollback).toMatchObject({
			model: { provider: "neoproxy", id: "old-model" },
			thinkingLevel: Effort.High,
		});
		const old = rollback.model!;
		const oldResult = await streamSimple(old, context, {
			apiKey: registry.resolver(old),
			fetch: localFetch,
		}).result();
		expect(oldResult).toMatchObject({ provider: "neoproxy", model: "old-model", stopReason: "stop" });
		expect(oldResult.content).toContainEqual({ type: "text", text: "legacy answer" });
		expect(legacyCalls.at(-1)).toEqual(["/v1/chat/completions", "Bearer legacy-key"]);

		// Same bare id chooses the allowed provider, never rebinding a denied qualified id.
		const nativeRequest = (modelId: string) =>
			fetch(`${origin}/v1/pi/stream`, {
				method: "POST",
				headers: { Authorization: `Bearer ${secondKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ modelId, context, stream: false }),
			});
		expect((await nativeRequest("first/shared-model")).status).toBe(404);
		const bare = await nativeRequest("shared-model");
		expect(bare.status).toBe(200);
		await bare.json();
		expect(upstreamCalls.at(-1)).toEqual(["shared-model", "Bearer server-second-upstream-key"]);
		expect(resolveGatewayModel("first/new-unlisted-model", index)?.contextWindow).toBeNull();
		expect(resolveGatewayModel("new-unlisted-model", index)).toBeUndefined();

		index = indexModelsByRequestId([{ ...serverModel, maxTokens: 1_203, input: ["text"] }], providers);
		await registry.refreshProvider("proxy", "online-if-uncached");
		expect(registry.getProviderModels("proxy")).toEqual([
			expect.objectContaining({ id: "first/shared-model", maxTokens: 1_203, input: ["text"] }),
		]);
		expect(resolveCliModel({ cliModel, modelRegistry: registry })).toMatchObject({
			model: undefined,
			error: expect.stringContaining("not granted"),
		});
		const offline = new ModelRegistry(storage, configPath, {
			fetch: localFetch,
			settings: Settings.isolated({}),
			cacheDbPath: path.join(profile.path(), "models.db"),
		});
		expect(offline.getProviderModels("proxy")).toEqual([
			expect.objectContaining({ gatewayModelId: "first/shared-model", maxTokens: 1_203 }),
		]);

		// A changed endpoint cannot use the key from the old origin, even on loopback.
		const beforeSwitch = legacyCalls.length;
		const moved = structuredClone(config);
		moved.providers!.proxy.baseUrl = `${legacy.url.origin}/v1`;
		await file.save(moved, config);
		await registry.refreshProvider("proxy", "online");
		expect(registry.getProviderModels("proxy")).toEqual([]);
		const wrongOrigin = { ...selected, baseUrl: `${legacy.url.origin}/v1` };
		await expect(
			streamSimple(wrongOrigin, context, { apiKey: registry.resolver(wrongOrigin), fetch: localFetch }).result(),
		).rejects.toThrow();
		expect(legacyCalls).toHaveLength(beforeSwitch);

		await file.save(config, moved);
		await registry.refreshProvider("proxy", "online");
		expect(registry.find("proxy", "first/shared-model")).toBeDefined();
		let scopedRefreshes = 0;
		for (const key of [secondKey, firstKey]) {
			const row = storage.credentials
				.list("proxy")
				.find(({ credential }) => credential.type === "api_key" && credential.key === key);
			if (!row) throw new Error("Expected the gateway key to be stored");
			const result = await logoutCredential(
				{
					modelRegistry: registry,
					sessionId: "test-session",
					refreshScopedModels: async () => {
						scopedRefreshes++;
					},
				},
				"proxy",
				row.id,
			);
			expect(result.removed).toBe(true);
			if (key === secondKey) {
				// The second key no longer grants anything; the first still does.
				expect(registry.getProviderModels("proxy").map(model => model.id)).toEqual(["first/shared-model"]);
			}
		}
		expect(scopedRefreshes).toBe(2);
		expect(registry.getProviderModels("proxy")).toEqual([]);
		expect(registry.find("proxy", "first/shared-model")).toBeUndefined();
		expect(registry.getProviderModels("neoproxy")).toContainEqual(expect.objectContaining({ id: "old-model" }));
	} finally {
		await gateway.close();
		storage.close();
		serverStorage.close();
		for (const { id, provider } of priorProviders) {
			if (provider) registerOAuthProvider(provider);
			else unregisterOAuthProvider(id);
		}
	}
}, 30_000);
