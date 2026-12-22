import { expect, test } from "bun:test";
import { AuthStorage, type UsageReport } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	eligibleCredentialIdentitiesForModel,
	modelPaidPolicies,
	resolveModelAvailability,
	sessionModelAvailability,
} from "../src/config/model-availability";
import { withEnv } from "../../ai/test/helpers";
import type { ModelRegistry } from "../src/config/model-registry";

const model = buildModel({
	provider: "nanogpt",
	id: "qwen/qwen4-max",
	name: "Qwen 4 Max",
	api: "openai-completions",
	baseUrl: "https://nano-gpt.com/api/v1",
	input: ["text"],
	contextWindow: 128_000,
	maxTokens: 4096,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	catalogAvailability: { subscriptionIncluded: false },
});

function report(metadata: UsageReport["metadata"]): UsageReport {
	return { provider: model.provider, limits: [], fetchedAt: 1, metadata };
}

test("a subscription exclusion needs an explicit restriction from every eligible credential", () => {
	const denied = report({ credentialId: 1, paidSpendAllowed: false });
	const anotherDenied = report({ credentialId: 2, paidSpendAllowed: false });
	const paid = report({ credentialId: 2, paidSpendAllowed: true });
	const merged = report({ credentialId: 1, credentialIds: [1, 2], paidSpendAllowed: false });
	const classify = (identities: number[], reports: UsageReport[]) =>
		resolveModelAvailability(model, {
			paidPoliciesFor: entry =>
				modelPaidPolicies(
					entry,
					{ complete: true, identities },
					reports,
					(candidate, id) => candidate.metadata?.credentialId === id,
				),
		});
	expect(classify([1], [denied])?.source).toBe("credential");
	expect(modelPaidPolicies(model, { complete: true, identities: [1] }, [denied])).toEqual([undefined]);
	expect(classify([1, 2], [denied, anotherDenied])?.source).toBe("credential");
	expect(classify([1, 2], [denied, paid])).toBeUndefined();
	expect(classify([1, 2], [denied])).toBeUndefined();
	expect(classify([1], [merged])).toBeUndefined();
	expect(classify([], [denied])).toBeUndefined();
});

test("an untagged broker report cannot establish the local environment key's policy", () => {
	const untargeted = report({ paidSpendAllowed: false });
	const eligible = { complete: true, identities: ["env"] } as const;
	expect(modelPaidPolicies(model, eligible, [untargeted])).toEqual([undefined]);
	expect(modelPaidPolicies(model, eligible, [untargeted], candidate => candidate === untargeted)).toEqual([false]);
});

test("an active runtime key shadows the environment and its denial expires when the key changes", async () => {
	const storage = await AuthStorage.create(":memory:", {
		usageProviderResolver: provider =>
			provider === "nanogpt"
				? { id: provider, fetchUsage: async () => report({ paidSpendAllowed: false }) }
				: undefined,
	});
	try {
		await withEnv({ NANO_GPT_API_KEY: "fixture-env" }, async () => {
			let reports = (await storage.usage.reports({ provider: model.provider })) ?? [];
			const classify = () =>
				resolveModelAvailability(model, {
					paidPoliciesFor: entry =>
						modelPaidPolicies(
							entry,
							eligibleCredentialIdentitiesForModel(storage, entry, "fixture-session"),
							reports,
						),
				});
			expect(classify()?.source).toBe("credential");
			storage.keys.setRuntime(model.provider, "fixture-runtime");
			expect(classify()).toBeUndefined();
			reports = (await storage.usage.reports({ provider: model.provider })) ?? [];
			expect(classify()?.source).toBe("credential");
			storage.keys.setRuntime(model.provider, "fixture-new-runtime");
			expect(classify()).toBeUndefined();
		});
	} finally {
		storage.close();
	}
});

test("a current explicit denial wins over an observation; stale facts do not", () => {
	const observed = { source: "observed", reason: "Recent rate limit" } as const;
	const blocked = { ...model, catalogAvailability: { available: false, subscriptionIncluded: false } };
	const evidence = { paidPoliciesFor: () => [false], observed: { availabilityFor: () => observed } };
	expect(resolveModelAvailability(blocked, evidence)?.source).toBe("catalog");
	expect(resolveModelAvailability(model, evidence)?.source).toBe("credential");
	expect(resolveModelAvailability(blocked, { ...evidence, catalogCurrent: () => false })).toBe(observed);
	expect(resolveModelAvailability({ ...model, catalogAvailability: { available: true } }, evidence)).toBe(observed);
});

test("header-auth models do not inherit the resolver credential's paid-spend denial", () => {
	const evidence = { paidPoliciesFor: () => [false] };
	expect(
		resolveModelAvailability({ ...model, headers: { authorization: "Bearer fixture" } }, evidence),
	).toBeUndefined();
	expect(resolveModelAvailability({ ...model, resolveHeaders: async () => ({}) }, evidence)).toBeUndefined();
});

test("same-id route overrides cannot inherit a catalog restriction", () => {
	const catalogAvailability = { available: false, subscriptionIncluded: false, baseUrl: model.baseUrl };
	const original = { ...model, catalogAvailability };
	const evidence = { paidPoliciesFor: () => [false] };
	expect(resolveModelAvailability(original, evidence)?.source).toBe("catalog");
	expect(
		resolveModelAvailability({ ...original, baseUrl: "https://gateway.example/api/v1" }, evidence),
	).toBeUndefined();
	expect(resolveModelAvailability({ ...original, transport: "pi-native" }, evidence)).toBeUndefined();
});

test("a policy from another origin cannot restrict a model on this catalog route", async () => {
	const storage = await AuthStorage.create(":memory:", {
		usageProviderResolver: provider =>
			provider === "nanogpt"
				? {
						id: provider,
						fetchUsage: async ({ baseUrl }) => report({ paidSpendAllowed: false, endpoint: baseUrl }),
					}
				: undefined,
	});
	try {
		storage.keys.setRuntime(model.provider, "fixture-key");
		let stale = false;
		const modelRegistry = {
			authStorage: storage,
			getProviderDiscoveryState: () => ({ stale }),
		} as unknown as ModelRegistry;
		const candidate = { ...model, catalogAvailability: { subscriptionIncluded: false, baseUrl: model.baseUrl } };
		const session = {
			modelRegistry,
			sessionId: "fixture-session",
			modelAvailabilityUsageReports: [] as UsageReport[],
		};
		const snapshot = sessionModelAvailability(session);
		session.modelAvailabilityUsageReports =
			(await storage.usage.reports({
				provider: model.provider,
				baseUrlResolver: () => "https://gateway.example",
			})) ?? [];
		expect(snapshot().availabilityFor(candidate)).toBeUndefined();
		session.modelAvailabilityUsageReports =
			(await storage.usage.reports({ provider: model.provider, baseUrlResolver: () => model.baseUrl })) ?? [];
		const fresh = snapshot();
		expect(fresh.availabilityFor(candidate)?.source).toBe("credential");
		stale = true;
		expect(snapshot()).not.toBe(fresh);
		expect(snapshot().availabilityFor(candidate)).toBeUndefined();
		stale = false;
		expect(snapshot().availabilityFor(candidate)?.source).toBe("credential");
	} finally {
		storage.close();
	}
});

test("an open picker drops a stored row's failure when its env-backed key rotates", async () => {
	const { ObservedModelFailures, observedRoute } = await import("../src/session/observed-model-failures");
	const storage = await AuthStorage.create(":memory:");
	try {
		await storage.credentials.upsert(model.provider, { type: "api_key", key: "NPI_FIXTURE_ROTATING_ROW" });
		const [row] = storage.credentials.list(model.provider);
		const store = new ObservedModelFailures();
		const modelRegistry = {
			authStorage: storage,
			observedModelFailures: store,
			getProviderDiscoveryState: () => undefined,
		} as unknown as ModelRegistry;
		const plain = { ...model, catalogAvailability: undefined };
		await withEnv({ NPI_FIXTURE_ROTATING_ROW: "fixture-row-a", NANO_GPT_API_KEY: undefined }, async () => {
			const credential = storage.keys.storedIdentity?.(model.provider, row!.id);
			expect(credential).toBeDefined();
			store.settle(
				{ ...observedRoute(plain), credential: credential! },
				{ order: 1, at: Date.now(), reason: "Row A failed" },
			);
			const snapshot = sessionModelAvailability({ modelRegistry, sessionId: "fixture-session" });
			expect(snapshot().availabilityFor(plain)?.reason).toBe("Row A failed");
			await withEnv({ NPI_FIXTURE_ROTATING_ROW: "fixture-row-b" }, async () => {
				expect(snapshot().availabilityFor(plain)).toBeUndefined();
			});
		});
	} finally {
		storage.close();
	}
});
