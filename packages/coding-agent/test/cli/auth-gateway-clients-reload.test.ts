import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AuthGatewayActivity,
	AuthGatewaySpendFileStore,
	AuthGatewaySpendLedger,
	hashAuthGatewayToken,
	parseAuthGatewayClients,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createAuthGatewayClientsReloader } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";

describe("auth-gateway serve --clients reload", () => {
	let dir = "";

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-clients-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("leaves a file that does not exist yet alone, then serves it once it appears", async () => {
		const file = path.join(dir, "clients.json");
		const applied: (string[] | undefined)[] = [];
		const reload = createAuthGatewayClientsReloader(file, undefined, clients => {
			applied.push(clients?.map(client => client.name));
		});

		await reload();
		expect(applied).toEqual([]);

		await Bun.write(file, JSON.stringify({ ci: { tokenSha256: hashAuthGatewayToken("ci-token") } }));
		await reload();
		expect(applied).toEqual([["ci"]]);

		await fs.rm(file);
		await reload();
		expect(applied).toEqual([["ci"], undefined]);

		await Bun.write(file, "{}");
		await reload();
		expect(applied).toEqual([["ci"], undefined, []]);
	});

	it("applies edits, refuses every client while the file is invalid, and recovers once it is fixed", async () => {
		const file = path.join(dir, "clients.json");
		const original = JSON.stringify({ ci: { tokenSha256: hashAuthGatewayToken("ci-token") } });
		await Bun.write(file, original);
		const applied: (string[] | undefined)[] = [];
		const reload = createAuthGatewayClientsReloader(file, original, clients => {
			applied.push(clients?.map(client => client.name));
		});

		await reload();
		expect(applied).toEqual([]);

		await Bun.write(
			file,
			JSON.stringify({
				ci: { tokenSha256: hashAuthGatewayToken("ci-token") },
				ops: { tokenSha256: hashAuthGatewayToken("ops-token") },
			}),
		);
		await reload();
		expect(applied).toEqual([["ci", "ops"]]);

		await Bun.write(file, '{ "ci": { "tokenSha256": "');
		await reload();
		await reload();
		expect(applied).toEqual([["ci", "ops"], undefined]);

		// The file the gateway started with is applied again after a failure.
		await Bun.write(file, original);
		await reload();
		expect(applied).toEqual([["ci", "ops"], undefined, ["ci"]]);
	});

	it("preserves private member activity and total spend when the same roster is restored", async () => {
		await using resources = new AsyncDisposableStack();
		const storage = await AuthStorage.create(path.join(dir, "auth.db"), {
			usageProviderResolver: () => undefined,
		});
		resources.defer(() => storage.close());
		storage.keys.setRuntime("openrouter", "fixture-upstream-key");
		const activity = await AuthGatewayActivity.open(path.join(dir, "activity.sqlite"));
		resources.defer(() => activity.close());
		const spendLedger = new AuthGatewaySpendLedger({
			store: await AuthGatewaySpendFileStore.open(path.join(dir, "spend.json")),
		});
		resources.defer(() => spendLedger.close());

		const model = buildModel({
			id: "qwen/qwen3-embedding-8b",
			name: "qwen3 embedding",
			api: "openai-embeddings",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: null,
			kind: "embedding",
			supportsTools: false,
		});
		const modelId = `${model.provider}/${model.id}`;
		const token = "ci-token";
		const limitUsd = 0.5;
		const original = JSON.stringify({
			ci: { tokenSha256: hashAuthGatewayToken(token), models: [modelId], spend: { period: "total", limitUsd } },
		});
		const file = path.join(dir, "clients.json");
		await Bun.write(file, original);

		let upstreamCalls = 0;
		const gateway = startAuthGateway({
			storage,
			bind: "127.0.0.1:0",
			bearerTokens: [],
			clients: parseAuthGatewayClients(original),
			version: "test",
			activity,
			spendLedger,
			resolveModel: id => (id === modelId ? model : undefined),
			listModels: () => [model],
			fetch: async () => {
				upstreamCalls++;
				return Response.json({
					object: "list",
					data: [{ object: "embedding", index: 0, embedding: [0.5, 0.25] }],
					model: model.id,
					usage: { prompt_tokens: 4, total_tokens: 4, cost: limitUsd },
				});
			},
		});
		resources.defer(() => gateway.close());
		const reload = createAuthGatewayClientsReloader(file, original, gateway.setClients);
		const authorization = { Authorization: `Bearer ${token}` };
		const embed = () =>
			fetch(`${gateway.url}/v1/embeddings`, {
				method: "POST",
				headers: { ...authorization, "Content-Type": "application/json" },
				body: JSON.stringify({ model: modelId, input: "hello" }),
			});
		const me = () => fetch(`${gateway.url}/v1/me`, { headers: authorization });

		const paid = await embed();
		expect(paid.status).toBe(200);
		const requestId = paid.headers.get("x-request-id");
		expect(requestId).toBeTruthy();
		const accounting = {
			key: "ci",
			activity: [{ requestId, route: "/v1/embeddings", status: "succeeded", billedUsd: limitUsd }],
			spend: {
				caps: [{ side: "total", period: "total", limitUsd, spentUsd: limitUsd }],
				windows: { total: { billedUsd: limitUsd, enforcedTotalUsd: limitUsd } },
			},
		};
		const before = await me();
		expect(before.status).toBe(200);
		expect(await before.json()).toMatchObject(accounting);

		await Bun.write(file, "{");
		await reload();
		expect((await me()).status).toBe(401);
		expect((await embed()).status).toBe(401);

		await Bun.write(file, original);
		await reload();
		const restored = await me();
		expect(restored.status).toBe(200);
		expect(await restored.json()).toMatchObject(accounting);
		expect((await embed()).status).toBe(429);
		expect(upstreamCalls).toBe(1);
	});
});
