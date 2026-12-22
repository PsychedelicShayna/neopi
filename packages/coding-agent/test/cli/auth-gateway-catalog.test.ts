import { afterEach, describe, expect, test } from "bun:test";
import { type Api, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { AuthGatewayClientTable, createAuthGatewayRouter, hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	createGatewayModelRefresher,
	createSerializedRebuilder,
	gatewayRoutableModels,
	gatewayRoutableProviders,
	indexModelsByRequestId,
	resolveGatewayModel,
} from "../../src/cli/auth-gateway-cli";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";

const authStores: AuthStorage[] = [];

/** In-memory auth storage holding API keys for `providers`; closed after each test. */
async function createAuthStorage(...providers: string[]): Promise<AuthStorage> {
	const storage = await AuthStorage.create(":memory:");
	authStores.push(storage);
	for (const provider of providers)
		await storage.credentials.set(provider, { type: "api_key", key: `sk-test-${provider}` });
	return storage;
}

afterEach(() => {
	for (const storage of authStores.splice(0)) storage.close();
});

/** A models.yml routing each provider to the local gateway port, `pi-native` ones through the gateway transport. */
async function writeModelsYml(dir: TempDir, providers: Record<string, boolean>): Promise<string> {
	const lines = ["providers:"];
	for (const provider in providers) {
		lines.push(`  ${provider}:`, "    baseUrl: http://127.0.0.1:18899", "    apiKey: gateway-token");
		if (providers[provider]) lines.push("    transport: pi-native");
	}
	const file = dir.join("models.yml");
	await Bun.write(file, `${lines.join("\n")}\n`);
	return file;
}

/** Gateway catalog index over a registry that ignores local config, scoped to credentialed, enabled providers. */
async function gatewayIndex(providers: string[], settingsOverrides: Record<string, unknown> = {}) {
	const storage = await createAuthStorage(...providers);
	const settings = Settings.isolated(settingsOverrides);
	const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
	const routable = gatewayRoutableProviders(storage, settings);
	return { routable, index: indexModelsByRequestId(gatewayRoutableModels(registry), routable) };
}

describe("indexModelsByRequestId (auth-gateway catalog)", () => {
	test("resolves a discovery-only model absent from the bundled catalog", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		// Simulate a model reached via provider discovery but not compiled into
		// the bundle (e.g. a post-release id). registerProvider merges it into
		// getAll() exactly as runtime discovery does.
		registry.registerProvider("anthropic", {
			baseUrl: "https://api.anthropic.com",
			api: "anthropic-messages",
			apiKey: "test-key",
			models: [
				{
					id: "claude-opus-5-repro",
					name: "Claude Opus 5 (repro)",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200000,
					maxTokens: 8192,
				},
			],
		});
		expect(getBundledModels("anthropic").map(m => m.id)).not.toContain("claude-opus-5-repro");

		const index = indexModelsByRequestId(registry.getAll(), new Set(["anthropic"]));

		// The gateway can now resolve it by qualified id and bare id — was
		// "Unknown model" when the index was built from getBundledModels only.
		expect(resolveGatewayModel("anthropic/claude-opus-5-repro", index)?.id).toBe("claude-opus-5-repro");
		expect(resolveGatewayModel("claude-opus-5-repro", index)?.id).toBe("claude-opus-5-repro");
	});

	test("gateway registry ignores local models.yml credential and routing overrides", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		// anthropic: a plain credential/baseUrl override (a key leak); openai: a pi-native self-routing loop.
		const modelsPath = await writeModelsYml(tempDir, { anthropic: false, openai: true });

		// A normal client registry applies the overrides and installs config API keys into AuthStorage.
		const clientAuthStorage = await createAuthStorage();
		const clientRegistry = new ModelRegistry(clientAuthStorage, modelsPath);
		expect(clientRegistry.find("anthropic", "claude-sonnet-4-5")?.baseUrl).toBe("http://127.0.0.1:18899");
		expect(clientRegistry.getAll().find(model => model.provider === "openai")?.transport).toBe("pi-native");
		expect(await clientAuthStorage.keys.get("anthropic")).toBe("gateway-token");

		// The gateway registry ignores models.yml: bundled routing wins, no config key or self-route survives.
		const gatewayAuthStorage = await createAuthStorage();
		const gatewayRegistry = new ModelRegistry(gatewayAuthStorage, modelsPath, {
			ignoreLocalModelConfig: true,
		});
		const gatewayModel = gatewayRegistry.find("anthropic", "claude-sonnet-4-5");
		const bundledModel = getBundledModels("anthropic").find(model => model.id === "claude-sonnet-4-5");
		if (!gatewayModel || !bundledModel) throw new Error("expected bundled Anthropic model");

		expect(gatewayModel.baseUrl).toBe(bundledModel.baseUrl);
		expect(gatewayModel.transport).toBeUndefined();
		expect(await gatewayAuthStorage.keys.get("anthropic")).not.toBe("gateway-token");
		expect(gatewayRegistry.getAll().find(model => model.provider === "openai")?.transport).toBeUndefined();
		const gatewayIndex = indexModelsByRequestId(gatewayRegistry.getAll(), new Set(["anthropic"]));
		expect(resolveGatewayModel(gatewayModel.id, gatewayIndex)).toBe(gatewayModel);
	});

	test("a pi-native provider override lists models only through the gateway", async () => {
		using tempDir = TempDir.createSync("omp-pi-native-discovery-");
		const modelsPath = await writeModelsYml(tempDir, { google: true });
		const requests: string[] = [];
		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, {
			fetch: async input => {
				requests.push(String(input));
				return new Response("{}", { status: 404 });
			},
		});

		await registry.refreshProvider("google", "online");

		// The roster comes from the gateway's catalog route (a provider-shaped listing would leak the token
		// elsewhere); a gateway without the route keeps the bundled roster.
		expect(requests).toEqual(["http://127.0.0.1:18899/v1/pi/models"]);
		expect(registry.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});

	test("a pi-native provider keeps its gateway roster when reloaded from the model cache", async () => {
		using tempDir = TempDir.createSync("omp-pi-native-cache-");
		const modelsPath = await writeModelsYml(tempDir, { google: true });
		const bundled = getBundledModels("google").find(model => model.id === "gemini-2.5-flash");
		if (!bundled) throw new Error("bundled google catalog lacks gemini-2.5-flash");
		const body = JSON.stringify({ models: [toPiNativeModelSpec(bundled)] });
		const fetch = async () => new Response(body, { headers: { "content-type": "application/json" } });

		const registry = new ModelRegistry(await createAuthStorage(), modelsPath, { fetch });
		await registry.refreshProvider("google", "online");
		expect(registry.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");

		// A fresh registry over the populated cache must not filter the gateway roster
		// as an additive models.dev cache and then prune the bundled fallback.
		const reloaded = new ModelRegistry(await createAuthStorage(), modelsPath, { fetch });
		expect(reloaded.find("google", "gemini-2.5-flash")?.transport).toBe("pi-native");
	});

	test("scopes the catalog to providers with credentials", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		const all = registry.getAll();
		const anthropicModel = all.find(m => m.provider === "anthropic");
		const foreignModel = all.find(m => m.provider !== "anthropic");
		if (!anthropicModel || !foreignModel) throw new Error("expected mixed-provider bundled catalog");

		const index = indexModelsByRequestId(all, new Set(["anthropic"]));

		expect(resolveGatewayModel(`anthropic/${anthropicModel.id}`, index)).toBeDefined();
		expect(resolveGatewayModel(`${foreignModel.provider}/${foreignModel.id}`, index)).toBeUndefined();
	});

	test("drops providers disabled in settings from the served catalog", async () => {
		const { routable, index } = await gatewayIndex(["anthropic", "openrouter"], {
			disabledProviders: ["openrouter"],
		});

		expect([...routable].sort()).toEqual(["anthropic"]);
		expect(index.models.some(model => model.provider === "openrouter")).toBe(false);
		expect(index.models.some(model => model.provider === "anthropic")).toBe(true);
	});

	test("serves judge-kind models alongside chat and keeps unrouted kinds out", async () => {
		using tempDir = TempDir.createSync("omp-auth-gateway-catalog-");
		const registry = new ModelRegistry(await createAuthStorage(), tempDir.join("models.yml"));
		const routable = gatewayRoutableModels(registry);
		// `getAll()` alone is chat-only, which is what left `/v1/systemone` with
		// "Unknown model: jev-latest" for a credentialed TypeSafe account.
		expect(registry.getAll().some(model => model.provider === "typesafe")).toBe(false);

		const index = indexModelsByRequestId(routable, new Set(["typesafe", "local"]));

		expect(resolveGatewayModel("typesafe/jev-latest", index)?.api).toBe("typesafe");
		expect(resolveGatewayModel("jev-latest", index)?.provider).toBe("typesafe");
		// Tiny on-device models have no gateway route and are not advertised.
		expect(index.models.some(model => modelKind(model) === "tiny")).toBe(false);
	});
});

describe("resolveGatewayModel", () => {
	test("routes an OpenRouter variant selector the catalog does not list to its base model", async () => {
		const { index } = await gatewayIndex(["openrouter", "anthropic"]);
		const base = index.models.find(model => model.provider === "openrouter" && !model.id.includes(":"));
		// A priced, sized base, so "not inherited" is observable (the first-listed row may be free).
		const anthropic = index.models.find(model => model.provider === "anthropic" && model.id === "claude-sonnet-4-5");
		if (!base || !anthropic) throw new Error("expected bundled openrouter and anthropic models");

		// Previously "Unknown model: openrouter/<id>:floor" — the suffix must survive to the wire id.
		expect(resolveGatewayModel(`openrouter/${base.id}:floor`, index)).toMatchObject({
			provider: "openrouter",
			id: `${base.id}:floor`,
			api: base.api,
		});
		// Route suffixes are an OpenRouter concept; other providers stay exact-match.
		expect(resolveGatewayModel(`anthropic/${anthropic.id}:floor`, index)).toBeUndefined();
		expect(resolveGatewayModel("openrouter/no-such-vendor/no-such-model:floor", index)).toBeUndefined();
	});

	/** A served chat model, built through the catalog rules like discovery output. */
	function servedModel(provider: string, id: string, api: Api): Model<Api> {
		return buildModel({
			id,
			name: id,
			api,
			provider,
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8192,
		});
	}

	// `cursor`, `snowflake` and `venice` are unranked by the built-in provider order; `anthropic` is native.
	const anthropic = servedModel("anthropic", "claude-x", "anthropic-messages");
	const cursor = servedModel("cursor", "claude-x", "cursor-agent");
	const snowflake = servedModel("snowflake", "claude-x", "anthropic-messages");
	const venice = servedModel("venice", "claude-x", "openai-completions");
	const catalog = [cursor, venice, snowflake, anthropic];
	const credentialed = new Set(catalog.map(model => model.provider));

	test("a bare id resolves to the highest-priority provider whatever order the catalog lists it in", () => {
		// A discovery refresh re-appends a provider's models at the catalog's end; a bare id
		// used to follow that order and land on whichever mirror stayed in front.
		for (const order of [catalog, [...catalog].reverse()]) {
			const index = indexModelsByRequestId(order, credentialed);
			expect(resolveGatewayModel("claude-x", index)).toBe(anthropic);
			// The route's wire never outranks provider priority.
			expect(resolveGatewayModel("claude-x", index, { api: "openai-completions" })).toBe(anthropic);
		}
	});

	test("the configured provider order outranks the built-in one", () => {
		const index = indexModelsByRequestId(catalog, credentialed, ["venice"]);
		expect(resolveGatewayModel("claude-x", index)).toBe(venice);
	});

	test("among equally ranked providers a bare id prefers the route's wire, then provider id", () => {
		const index = indexModelsByRequestId(catalog, credentialed);
		const unranked = { accepts: (model: Model<Api>) => model !== anthropic };
		expect(resolveGatewayModel("claude-x", index, unranked)).toBe(cursor);
		expect(resolveGatewayModel("claude-x", index, { ...unranked, api: "anthropic-messages" })).toBe(snowflake);
		expect(resolveGatewayModel("claude-x", index, { ...unranked, api: "openai-completions" })).toBe(venice);
	});

	test("a refused provider/id never resolves to another provider's bare id spelled the same way", () => {
		const aggregated = servedModel("openrouter", "anthropic/claude-x", "openai-completions");
		const index = indexModelsByRequestId([anthropic, aggregated], new Set(["anthropic", "openrouter"]));
		expect(resolveGatewayModel("anthropic/claude-x", index)).toBe(anthropic);
		expect(
			resolveGatewayModel("anthropic/claude-x", index, { accepts: model => model !== anthropic }),
		).toBeUndefined();
	});

	describe("role selectors", () => {
		const index = indexModelsByRequestId(catalog, credentialed);
		/** Resolve `selector` with `modelRoles.smol` and `retry.fallbackChains.smol` set. */
		function resolveSmol(
			smol: string,
			chain: string[],
			options?: Parameters<typeof resolveGatewayModel>[2],
			selector = "@smol",
		) {
			const settings = Settings.isolated({ modelRoles: { smol }, retry: { fallbackChains: { smol: chain } } });
			return resolveGatewayModel(selector, index, options, settings);
		}

		test("a served primary resolves to its exact provider/id, not the bare id's best provider", () => {
			expect(resolveSmol("venice/claude-x:low", ["snowflake/claude-x"])).toBe(venice);
			expect(resolveSmol("venice/claude-x", [], undefined, "@smol:high")).toBe(venice);
		});

		test("an unserved primary resolves to the first served fallback-chain entry, never the same id elsewhere", () => {
			const fireworks = servedModel("fireworks", "deepseek-v4.1-flash", "openai-completions");
			const openrouter = servedModel("openrouter", "deepseek/deepseek-v4.1-flash", "openai-completions");
			const deepseek = indexModelsByRequestId([fireworks, openrouter], new Set(["fireworks", "openrouter"]));
			const settings = Settings.isolated({
				modelRoles: { smol: "fal-deepseek/deepseek-v4.1-flash:low" },
				retry: {
					fallbackChains: {
						smol: ["fal-deepseek/other-model", "openrouter/deepseek/deepseek-v4.1-flash:low"],
					},
				},
			});
			expect(resolveGatewayModel("@smol", deepseek, undefined, settings)).toBe(openrouter);
		});

		test("a chain entry the route refuses yields to the next", () => {
			expect(resolveSmol("venice/claude-x", ["snowflake/claude-x"], { accepts: model => model !== venice })).toBe(
				snowflake,
			);
		});

		test("a role nothing in its chain serves resolves to nothing", () => {
			expect(resolveSmol("fal-deepseek/claude-x", [])).toBeUndefined();
			expect(resolveSmol("venice/claude-x", [], { accepts: model => model !== venice })).toBeUndefined();
		});

		test("an unknown role resolves to nothing", () => {
			expect(resolveSmol("venice/claude-x", [], undefined, "@no-such-role")).toBeUndefined();
		});
	});
});

describe("resolveGatewayModel pass-through", () => {
	/** The gateway's served catalog over bundled rows, for the credentialed providers. */
	async function servedIndex(credentialed: string[], disabled: string[] = []) {
		const storage = await createAuthStorage();
		for (const provider of credentialed) {
			await storage.credentials.set(provider, { type: "api_key", key: `sk-test-${provider}` });
		}
		const settings = Settings.isolated({ disabledProviders: disabled });
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
		const index = indexModelsByRequestId(
			gatewayRoutableModels(registry),
			gatewayRoutableProviders(storage, settings),
		);
		return { storage, index };
	}

	/** A scoped client's real grant check, as `scopeRouteOptions` hands it to the resolver. */
	function grants(storage: AuthStorage, models: string[]): (model: Model<Api>) => boolean {
		const token = `client-${models.join(",")}`;
		const table = new AuthGatewayClientTable(storage.sessions, []);
		table.set([{ name: "ci", tokenSha256: hashAuthGatewayToken(token), models }]);
		const client = table.authenticate(token);
		if (!client) throw new Error("expected the client to authenticate");
		return model => client.allows(model);
	}

	test("an unlisted judge slug of a served provider resolves on that provider's Decisions transport", async () => {
		const { index } = await servedIndex(["openrouter"]);
		expect(index.qualified.has("openrouter/typesafe/jev-9.9")).toBe(false);

		const model = resolveGatewayModel("openrouter/typesafe/jev-9.9", index);
		expect(model).toMatchObject({ provider: "openrouter", id: "typesafe/jev-9.9", api: "openrouter-decisions" });
		expect(modelKind(model!)).toBe("judge");
		const decisions = index.models.find(row => row.api === "openrouter-decisions");
		expect(model?.baseUrl).toBe(decisions?.baseUrl);
	});

	test("an unlisted chat slug keeps exactly the price and limits the catalog infers, never a sibling's", async () => {
		const { index } = await servedIndex(["anthropic"]);
		const model = resolveGatewayModel("anthropic/claude-unreleased-9", index);
		expect(model).toMatchObject({ provider: "anthropic", id: "claude-unreleased-9", api: "anthropic-messages" });
		expect(model?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
		expect(model?.contextWindow).toBeNull();
	});

	test("a listed model is never shadowed by pass-through", async () => {
		const { index } = await servedIndex(["openrouter"]);
		const listed = index.models.find(row => row.provider === "openrouter" && row.api === "openrouter-decisions");
		if (!listed) throw new Error("expected a bundled OpenRouter decision model");
		expect(resolveGatewayModel(`openrouter/${listed.id}`, index)).toBe(listed);
	});

	test("refuses a provider without credentials, a disabled provider, and bare unlisted ids", async () => {
		const { index } = await servedIndex(["anthropic", "openrouter"], ["openrouter"]);
		expect(resolveGatewayModel("openai/gpt-unreleased-9", index)).toBeUndefined();
		expect(resolveGatewayModel("openrouter/typesafe/jev-9.9", index)).toBeUndefined();
		expect(resolveGatewayModel("claude-unreleased-9", index)).toBeUndefined();
		expect(resolveGatewayModel("anthropic/", index)).toBeUndefined();
		expect(resolveGatewayModel("/claude-unreleased-9", index)).toBeUndefined();
	});

	test("a scoped client needs an exact or provider-wide grant covering the unlisted slug", async () => {
		const { storage, index } = await servedIndex(["anthropic", "openrouter"]);
		const slug = "openrouter/typesafe/jev-9.9";
		expect(resolveGatewayModel(slug, index, { accepts: grants(storage, ["openrouter/*"]) })?.id).toBe(
			"typesafe/jev-9.9",
		);
		expect(resolveGatewayModel(slug, index, { accepts: grants(storage, [slug]) })?.id).toBe("typesafe/jev-9.9");
		expect(
			resolveGatewayModel(slug, index, { accepts: grants(storage, ["openrouter/typesafe/jev-1.14"]) }),
		).toBeUndefined();
		expect(resolveGatewayModel(slug, index, { accepts: grants(storage, ["anthropic/*"]) })).toBeUndefined();
	});

	test("discovered judge and image models of any provider are served and resolve with their kind", async () => {
		const storage = await createAuthStorage();
		const registry = new ModelRegistry(storage, undefined, {
			ignoreLocalModelConfig: true,
			settings: Settings.isolated({}),
		});
		const row = { reasoning: false, input: ["text"] as ("text" | "image")[], contextWindow: 32_000, maxTokens: 0 };
		const cost = { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 };
		registry.registerProvider("acme", {
			baseUrl: "https://acme.example/v1",
			api: "openai-completions",
			apiKey: "test-key",
			models: [
				{ id: "acme-judge-2", name: "Acme Judge", api: "openrouter-decisions", kind: "judge", cost, ...row },
				{ id: "acme-image-2", name: "Acme Image", api: "openai-images", kind: "image", cost, ...row },
			],
		});
		const index = indexModelsByRequestId(gatewayRoutableModels(registry), new Set(["acme"]));

		expect(modelKind(resolveGatewayModel("acme/acme-judge-2", index)!)).toBe("judge");
		expect(modelKind(resolveGatewayModel("acme-image-2", index)!)).toBe("image");
		expect([...index.qualified.keys()]).toEqual(expect.arrayContaining(["acme/acme-judge-2", "acme/acme-image-2"]));
	});
});

describe("Decisions through pass-through", () => {
	const REQUEST = {
		state: "Help! My payouts have been failing for 3 days.",
		questions: { urgent: { type: "noul", instructions: { question: "Does this convey urgency?" } } },
	};
	const UPSTREAM_ANSWER = {
		model: "typesafe/jev-9.9",
		answers: { urgent: { type: "noul", noul: 0.92 } },
		usage: { input_tokens: 300, output_tokens: 20 },
	};

	test("a judgment on /alpha/decisions for an unlisted Jev slug reaches OpenRouter's Decisions API", async () => {
		const storage = await createAuthStorage();
		await storage.credentials.set("openrouter", { type: "api_key", key: "or-secret" });
		const settings = Settings.isolated({});
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true, settings });
		const index = indexModelsByRequestId(
			gatewayRoutableModels(registry),
			gatewayRoutableProviders(storage, settings),
		);
		const upstream: { url: string; body: unknown }[] = [];
		const router = createAuthGatewayRouter({
			storage,
			resolveModel: (id, options) => resolveGatewayModel(id, index, options),
			fetch: async (input, init) => {
				upstream.push({ url: String(input), body: JSON.parse(String(init?.body)) });
				return Response.json(UPSTREAM_ANSWER);
			},
		});
		try {
			const response = await router.route(
				new Request("http://gateway.test/alpha/decisions", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ model: "openrouter/typesafe/jev-9.9", ...REQUEST }),
				}),
				"test",
			);
			expect(response.status).toBe(200);
			expect(upstream).toHaveLength(1);
			expect(upstream[0].url).toBe("https://openrouter.ai/api/alpha/decisions");
			expect(upstream[0].body).toMatchObject({ model: "typesafe/jev-9.9", questions: REQUEST.questions });
		} finally {
			router.close();
		}
	});
});

describe("createGatewayModelRefresher", () => {
	const served = (provider: string, id: string): Model<Api> =>
		buildModel({
			id,
			name: id,
			api: "openai-completions",
			provider,
			baseUrl: "https://example.test",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		});
	const catalog = () => ({
		models: [served("alpha", "a1"), served("alpha", "a2"), served("beta", "b1")],
		providers: new Set(["alpha", "beta"]),
	});

	test("concurrent refreshes of one provider share a single forced rebuild", async () => {
		const calls: (string | undefined)[] = [];
		const gate = Promise.withResolvers<void>();
		const refresh = createGatewayModelRefresher(async (_force, provider) => {
			calls.push(provider);
			await gate.promise;
		}, catalog);

		const first = refresh("alpha");
		const second = refresh("alpha");
		expect(second).toBe(first);
		gate.resolve();
		expect(await first).toEqual({ scope: "provider", provider: "alpha", models: 2 });
		expect(calls).toEqual(["alpha"]);

		// Once settled, a later call runs its own pass.
		expect(await refresh()).toEqual({ scope: "all", models: 3 });
		expect(calls).toEqual(["alpha", undefined]);
	});

	test("an unserved provider answers nothing without running discovery", async () => {
		const calls: (string | undefined)[] = [];
		const refresh = createGatewayModelRefresher(async (_force, provider) => {
			calls.push(provider);
		}, catalog);
		expect(await refresh("gamma")).toBeUndefined();
		expect(calls).toEqual([]);
	});
});

describe("createSerializedRebuilder", () => {
	// Deferred `run` gate so tests drive completion without wall-clock timers.
	function makeRun() {
		const calls: boolean[] = [];
		const gates: PromiseWithResolvers<void>[] = [];
		const run = (force: boolean): Promise<void> => {
			calls.push(force);
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			return gate.promise;
		};
		return { calls, gates, run };
	}
	// Flush queued microtasks so a resolved gate lets the serialized loop advance.
	async function flush(): Promise<void> {
		for (let i = 0; i < 8; i++) await Promise.resolve();
	}

	test.each([
		// A credential-triggered forced rebuild mid-flight must run a follow-up pass so the change is not missed.
		[true, [false, true]],
		// A non-forced one coalesces onto the in-flight pass with no redundant follow-up.
		[false, [false]],
	])("a rebuild(force=%p) requested mid-flight yields passes %j", async (force, expected) => {
		const { calls, gates, run } = makeRun();
		const rebuild = createSerializedRebuilder(run);

		const first = rebuild(false);
		rebuild(force);
		expect(calls).toEqual([false]);

		gates[0].resolve();
		await flush();
		expect(calls).toEqual(expected);
		gates[1]?.resolve();
		await first;
		expect(calls).toEqual(expected);
	});
});

describe("createSerializedRebuilder per-provider passes", () => {
	function recorder() {
		const calls: { force: boolean; providers?: string[] }[] = [];
		const gates: PromiseWithResolvers<void>[] = [];
		const run = (force: boolean, providers?: ReadonlySet<string>): Promise<void> => {
			calls.push(providers ? { force, providers: [...providers].sort() } : { force });
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			return gate.promise;
		};
		return { calls, gates, run };
	}
	async function flush(): Promise<void> {
		for (let i = 0; i < 8; i++) await Promise.resolve();
	}

	test("providers requested mid-flight run together in one forced follow-up pass", async () => {
		const { calls, gates, run } = recorder();
		const rebuild = createSerializedRebuilder(run);

		const first = rebuild(false);
		void rebuild(true, "beta");
		void rebuild(true, "alpha");
		void rebuild(true, "beta");
		gates[0].resolve();
		await flush();
		expect(calls).toEqual([{ force: false }, { force: true, providers: ["alpha", "beta"] }]);
		gates[1].resolve();
		await first;
		expect(calls).toHaveLength(2);
	});

	test("a forced full pass requested mid-flight replaces queued provider passes", async () => {
		const { calls, gates, run } = recorder();
		const rebuild = createSerializedRebuilder(run);

		const first = rebuild(true, "alpha");
		void rebuild(true, "beta");
		void rebuild(true);
		gates[0].resolve();
		await flush();
		expect(calls).toEqual([{ force: true, providers: ["alpha"] }, { force: true }]);
		gates[1].resolve();
		await first;
		expect(calls).toHaveLength(2);
	});
});
