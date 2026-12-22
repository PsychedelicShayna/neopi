import { afterEach, describe, expect, test } from "bun:test";
import {
	type AuthGatewayModelRefresh,
	type AuthGatewayRouteOptions,
	AuthGatewayClientTable,
	createAuthGatewayRouter,
	hashAuthGatewayToken,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

const CLIENT_TOKEN = "client-token-for-tests";

const stores: AuthStorage[] = [];
afterEach(() => {
	for (const storage of stores.splice(0)) storage.close();
});

async function routeOptions(overrides: Partial<AuthGatewayRouteOptions> = {}): Promise<AuthGatewayRouteOptions> {
	const storage = await AuthStorage.create(":memory:");
	stores.push(storage);
	return { storage, resolveModel: () => undefined, ...overrides };
}

/** A scoped client allowed every model, admitted through a real client table. */
function scopedClient(storage: AuthStorage) {
	const table = new AuthGatewayClientTable(storage.sessions, []);
	table.set([{ name: "ci", tokenSha256: hashAuthGatewayToken(CLIENT_TOKEN) }]);
	const client = table.authenticate(CLIENT_TOKEN);
	if (!client) throw new Error("expected the client to authenticate");
	return client;
}

function refreshRequest(body?: string): Request {
	return new Request("http://gateway.test/v1/models/refresh", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		...(body === undefined ? {} : { body }),
	});
}

function judgeModel(): Model<Api> {
	return buildModel({
		id: "vendor/judge-next",
		name: "Judge Next",
		api: "openrouter-decisions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/alpha",
		kind: "judge",
		reasoning: false,
		input: ["text"],
		cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: null,
	} as ModelSpec<"openrouter-decisions">);
}

function imageModel(): Model<Api> {
	return buildModel({
		id: "vendor/image-next",
		name: "Image Next",
		api: "openrouter-images",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		kind: "image",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	} as ModelSpec<"openrouter-images">);
}

describe("GET /v1/models non-chat rows", () => {
	test("advertises judge and image rows with their kind and leaves chat rows unmarked", async () => {
		const chat = createMockModel({ provider: "openrouter", id: "chat-model" });
		const router = createAuthGatewayRouter(
			await routeOptions({ listModels: () => [chat, judgeModel(), imageModel()] }),
		);
		try {
			const response = await router.route(new Request("http://gateway.test/v1/models"), "test");
			expect(response.status).toBe(200);
			const { data } = (await response.json()) as { data: { id: string; kind?: string }[] };
			const kinds = Object.fromEntries(data.map(row => [row.id, row.kind]));
			expect(kinds).toEqual({
				"openrouter/chat-model": undefined,
				"openrouter/vendor/judge-next": "judge",
				"openrouter/vendor/image-next": "image",
			});
		} finally {
			router.close();
		}
	});
});

describe("POST /v1/models/refresh", () => {
	function recordingHook(answer: (provider?: string) => AuthGatewayModelRefresh | undefined) {
		const calls: (string | undefined)[] = [];
		const refreshModels = async (provider?: string) => {
			calls.push(provider);
			return answer(provider);
		};
		return { calls, refreshModels };
	}

	test("forces the named provider's discovery and answers its refreshed count", async () => {
		const hook = recordingHook(provider =>
			provider === undefined ? { scope: "all", models: 12 } : { scope: "provider", provider, models: 3 },
		);
		const router = createAuthGatewayRouter(await routeOptions({ refreshModels: hook.refreshModels }));
		try {
			const named = await router.route(refreshRequest(JSON.stringify({ provider: "openrouter" })), "test");
			expect(named.status).toBe(200);
			expect(await named.json()).toEqual({ scope: "provider", provider: "openrouter", models: 3 });

			// No body, or a body without `provider`, refreshes every served provider.
			const all = await router.route(refreshRequest(), "test");
			expect(await all.json()).toEqual({ scope: "all", models: 12 });
			const empty = await router.route(refreshRequest("{}"), "test");
			expect(empty.status).toBe(200);
			expect(hook.calls).toEqual(["openrouter", undefined, undefined]);
		} finally {
			router.close();
		}
	});

	test("answers 404 for a provider the host does not serve", async () => {
		const hook = recordingHook(() => undefined);
		const router = createAuthGatewayRouter(await routeOptions({ refreshModels: hook.refreshModels }));
		try {
			const response = await router.route(refreshRequest(JSON.stringify({ provider: "nobody" })), "test");
			expect(response.status).toBe(404);
			expect(hook.calls).toEqual(["nobody"]);
		} finally {
			router.close();
		}
	});

	test("rejects malformed bodies with 400 before running discovery", async () => {
		const hook = recordingHook(() => ({ scope: "all", models: 0 }));
		const router = createAuthGatewayRouter(await routeOptions({ refreshModels: hook.refreshModels }));
		try {
			for (const body of ["{not json", "[]", JSON.stringify({ provider: 7 }), JSON.stringify({ provider: "" })]) {
				const response = await router.route(refreshRequest(body), "test");
				expect(response.status).toBe(400);
			}
			expect(hook.calls).toEqual([]);
		} finally {
			router.close();
		}
	});

	test("refuses a scoped client with 403 without running discovery", async () => {
		const hook = recordingHook(() => ({ scope: "all", models: 0 }));
		const opts = await routeOptions({ refreshModels: hook.refreshModels });
		const router = createAuthGatewayRouter(opts);
		try {
			const response = await router.route(
				refreshRequest(JSON.stringify({ provider: "openrouter" })),
				"test",
				scopedClient(opts.storage),
			);
			expect(response.status).toBe(403);
			expect(hook.calls).toEqual([]);
		} finally {
			router.close();
		}
	});

	test("answers 404 when the host offers no refresh hook", async () => {
		const router = createAuthGatewayRouter(await routeOptions());
		try {
			expect((await router.route(refreshRequest(), "test")).status).toBe(404);
		} finally {
			router.close();
		}
	});

	test("closing the HTTP gateway does not wait on a stalled catalog refresh", async () => {
		const entered = Promise.withResolvers<void>();
		const stalled = Promise.withResolvers<AuthGatewayModelRefresh>();
		const gateway = startAuthGateway({
			...(await routeOptions({
				refreshModels: () => {
					entered.resolve();
					return stalled.promise;
				},
			})),
			bind: "127.0.0.1:0",
			bearerTokens: ["owner-test"],
		});
		const response = fetch(`${gateway.url}/v1/models/refresh`, {
			method: "POST",
			headers: { Authorization: "Bearer owner-test" },
		}).then(
			() => {},
			() => {},
		);
		try {
			await raceWithSignal(entered.promise, AbortSignal.timeout(2_000));
			await raceWithSignal(gateway.close(), AbortSignal.timeout(2_000));
			await response;
		} finally {
			stalled.resolve({ scope: "all", models: 0 });
			await gateway.close();
		}
	});
});
