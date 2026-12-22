import { describe, expect, it } from "bun:test";
import { usageResponseSchema } from "../src/auth-broker/wire-schemas";
import type { FetchImpl } from "../src/types";
import { usagePaidSpendAllowed, usageReportSchema, type UsageFetchParams } from "../src/usage";
import { defaultRankingStrategy, defaultUsageProvider } from "../src/usage/registry";

const params: UsageFetchParams = { provider: "nanogpt", credential: { type: "api_key", apiKey: "fixture-key" } };
const provider = defaultUsageProvider("nanogpt")!;
const resetAt = 1788652800000;
const images = { used: 2, remaining: 8, percentUsed: 0.2, resetAt };
const fixture = {
	active: true,
	state: "active",
	limits: { dailyInputTokens: 1000000, weeklyInputTokens: 6000000, dailyImages: 10 },
	dailyInputTokens: { used: 250000, remaining: 750000, percentUsed: 0.25, resetAt },
	weeklyInputTokens: { used: 1500000, remaining: 4500000, percentUsed: 0.25, resetAt: 1788739200000 },
	dailyImages: images,
};
const trial = {
	usageUnits: "tokens",
	tokenLimits: { total: 100 },
	tokens: { used: 120, remaining: 0, percentUsed: 1.2, resetAt: null },
};

function probe(payload: unknown, status = 200) {
	const fetch: FetchImpl = Object.assign(async () => Response.json(payload, { status }), { preconnect: () => {} });
	return provider.fetchUsage(params, { fetch });
}

describe("NanoGPT subscription usage", () => {
	it("reads documented token and image meters without registering a ranker", async () => {
		expect(defaultRankingStrategy("nanogpt")).toBeUndefined();
		const report = await probe(fixture);
		expect(
			report?.limits.map(({ id, amount, window }) => [id, amount.used, amount.limit, amount.unit, window?.resetsAt]),
		).toEqual([
			["daily-input-tokens", 250000, 1000000, "tokens", resetAt],
			["weekly-input-tokens", 1500000, 6000000, "tokens", 1788739200000],
			["daily-images", 2, 10, "images", resetAt],
		]);
		expect(usageReportSchema(report)).toHaveProperty("limits.2.amount.unit", "images");
		expect(usageResponseSchema({ reports: [report], generatedAt: Date.now() })).toHaveProperty(
			"reports.0.limits.2.amount.unit",
			"images",
		);
	});

	it("never sends a stored or configured key to a custom or cleartext inference endpoint", async () => {
		let calls = 0;
		const fetch: FetchImpl = async () => {
			calls++;
			return Response.json(fixture);
		};
		for (const baseUrl of [
			"https://proxy.example/api/v1",
			"http://nano-gpt.com/api/v1",
			"https://nano-gpt.com:8443/api/v1",
		]) {
			expect(await provider.fetchUsage({ ...params, baseUrl }, { fetch })).toBeNull();
		}
		expect(calls).toBe(0);
	});

	it("keeps degraded counters unknown and excludes unconfigured windows", async () => {
		const report = await probe({
			...fixture,
			dailyImages: { ...images, degraded: true },
			dailyInputTokens: null,
			weeklyInputTokens: undefined,
		});
		expect(report?.limits.map(({ amount, status, window }) => [amount, status, window?.resetsAt])).toEqual([
			[{ limit: 6000000, unit: "tokens" }, "unknown", undefined],
			[{ limit: 10, unit: "images" }, "unknown", resetAt],
		]);
	});

	it("preserves active trial overage without inventing a reset and suppresses inactive quota", async () => {
		const active = await probe({ ...fixture, ...trial });
		expect(active?.limits.at(-1)).toMatchObject({
			id: "trial-tokens",
			amount: { used: 120, limit: 100, usedFraction: 1.2 },
			status: "exhausted",
		});
		expect(active?.limits.at(-1)?.window).toBeUndefined();
		const inactive = await probe({
			...fixture,
			...trial,
			state: "inactive",
			routing: { paidSpendPolicyAllowsBalance: false },
		});
		expect(inactive?.limits).toEqual([]);
		expect(inactive?.metadata?.subscriptionActive).toBe(false);
		expect(usagePaidSpendAllowed(inactive)).toBe(false);
	});

	it("does not substitute account overage permission for key policy", async () => {
		expect(usagePaidSpendAllowed(await probe({ ...fixture, allowOverage: true }))).toBeUndefined();
		expect(usagePaidSpendAllowed(await probe({ ...fixture, routing: { paidSpendPolicyAllowsBalance: true } }))).toBe(
			true,
		);
	});

	it("contacts only the subscription endpoint with the supplied key and signal", async () => {
		const signal = new AbortController().signal;
		const fetch: FetchImpl = Object.assign(
			async (input: string | URL | Request, init?: RequestInit) => {
				expect(String(input)).toBe("https://nano-gpt.com/api/subscription/v1/usage");
				expect(init?.method ?? "GET").toBe("GET");
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
				expect(init?.signal).toBe(signal);
				expect(init?.redirect).toBe("error");
				return Response.json(fixture);
			},
			{ preconnect: () => {} },
		);
		expect(
			await provider.fetchUsage({ ...params, signal, baseUrl: "https://nano-gpt.com/api/v1/" }, { fetch }),
		).not.toBeNull();
	});

	it("rejects invalid keys and does not report transient failures or malformed replies", async () => {
		await expect(probe({}, 401)).rejects.toThrow("401");
		for (const status of [429, 500, 503]) expect(await probe(fixture, status)).toBeNull();
		expect(await probe({ limits: {} })).toBeNull();
	});
});
