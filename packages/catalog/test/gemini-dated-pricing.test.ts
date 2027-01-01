import { describe, expect, it } from "bun:test";
import { buildModel } from "../src/build";
import { getEffectiveTokenCost } from "../src/models";
import type { Api, ModelSpec, Provider, TokenCost } from "../src/types";

/** Rates for a request at `date`, for a row whose upstream price is `reported`. */
function ratesAt(provider: Provider, id: string, reported: TokenCost, date: string): number[] {
	const spec: ModelSpec<Api> = {
		id,
		name: id,
		api: provider === "google" ? "google-generative-ai" : "google-vertex",
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: reported,
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	};
	const cost = getEffectiveTokenCost(buildModel(spec).cost, Date.parse(date));
	return [cost.input, cost.output, cost.cacheRead, cost.cacheWrite];
}

describe("dated Gemini prices", () => {
	it("bills Flash 3.6 to 3.8 at the introductory price until 2027, whatever upstream reports", () => {
		const january = { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 };
		for (const provider of ["google", "google-vertex"] as const) {
			for (const id of ["gemini-3.6-flash", "gemini-3.7-flash", "gemini-3.8-flash"]) {
				expect(ratesAt(provider, id, january, "2027-01-01T07:59:59Z")).toEqual([0.75, 3.75, 0.075, 0]);
				expect(ratesAt(provider, id, january, "2027-01-01T08:00:00Z")).toEqual([1.5, 7.5, 0.15, 0]);
			}
		}
	});

	it("starts charging for Gemini 4 cache writes on 2027-01-12", () => {
		const cases: [Provider, string, number][] = [
			["google", "gemini-4-argon", 5],
			["google", "gemini-4-carbon", 5],
			["google", "gemini-4-neon", 3.75],
			["google-vertex", "gemini-4-neon", 3.75],
			["google", "gemini-4-hydrogen", 1.875],
			// Vertex lists no cache-write rate for Argon.
			["google-vertex", "gemini-4-argon", 0],
		];
		for (const [provider, id, write] of cases) {
			const reported = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
			expect(ratesAt(provider, id, reported, "2027-01-12T07:59:59Z")[3], `${provider}/${id}`).toBe(0);
			expect(ratesAt(provider, id, reported, "2027-01-12T08:00:00Z")[3], `${provider}/${id}`).toBe(write);
		}
	});
});
