import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type ModelManagerOptions, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { removeWithRetries } from "../../utils/src/temp";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { nanoGptModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch } from "./helpers/ucatalog2";

const PER_M = { currency: "USD", unit: "per_million_tokens" };

async function discover(data: unknown[]) {
	const { fetch, calls } = listFetch(data);
	const models = await discoverById(
		nanoGptModelManagerOptions({ apiKey: "nano-key", baseUrl: "https://nano-gpt.com/api/v1", fetch }),
	);
	expect(calls.map(call => [call.url, call.init?.method, call.init?.headers])).toEqual([
		[
			"https://nano-gpt.com/api/v1/models?detailed=true",
			"GET",
			{ Accept: "application/json", Authorization: "Bearer nano-key" },
		],
	]);
	return models;
}

describe("nanogpt model limits mapping", () => {
	it("prefers OpenAI bundled metadata over Copilot metadata for gpt-5.4-mini", async () => {
		const models = await discover([{ id: "gpt-5.4-mini", context_length: 400_000, max_completion_tokens: 128_000 }]);
		const model = models.get("gpt-5.4-mini");
		expect(model).toMatchObject({
			api: "openai-completions",
			provider: "nanogpt",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
		});
		expect(model?.premiumMultiplier).toBeUndefined();
	});

	it("prices and sizes rows from the detailed roster over the bundled reference", async () => {
		const models = await discover([
			{
				id: "google/gemini-4-argon",
				pricing: {
					prompt: 2,
					completion: 10,
					cacheReadInputPer1kTokens: 0.0001,
					cacheWriteInputPer1kTokens: 0.0001875,
					...PER_M,
				},
			},
			// Bundled at $0.75/$4.50: the live card and limits win; the omitted cache-read leg keeps the reference rate.
			{
				id: "gpt-5.4-mini",
				context_length: 300_000,
				max_output_tokens: 64_000,
				pricing: { prompt: 0.8, completion: 4.8, ...PER_M },
			},
			// Not bundled: the live name and limits are all there is.
			{ id: "nimbz/gemma-4-31b-v2", name: "Gemma 4 V2 31B", context_length: 65_536, max_output_tokens: 8_192 },
		]);
		const argon = models.get("google/gemini-4-argon")!.cost;
		expect([argon.input, argon.output]).toEqual([2, 10]);
		expect(argon.cacheRead).toBeCloseTo(0.1, 10);
		expect(argon.cacheWrite).toBeCloseTo(0.1875, 10);
		expect(models.get("gpt-5.4-mini")).toMatchObject({
			cost: { input: 0.8, output: 4.8, cacheRead: 0.075, cacheWrite: 0 },
			contextWindow: 300_000,
			maxTokens: 64_000,
		});
		expect(models.get("nimbz/gemma-4-31b-v2")).toMatchObject({
			name: "Gemma 4 V2 31B",
			contextWindow: 65_536,
			maxTokens: 8_192,
		});
	});

	it("preserves explicit detailed availability facts without inferring from omission", async () => {
		const models = await discover([
				{
					id: "openai/gpt-5.4-mini",
					available: false,
					subscription: { included: false },
					unavailable_reason: "tee_verification",
				},
				{ id: "google/gemini-4-argon", available: true, subscription: { included: true } },
				{ id: "qwen/qwen4-max", available: "false", subscription: { included: 0 } },
		]);
		const facts = new Map(Array.from(models, ([id, model]) => [id, model.catalogAvailability]));
		expect(facts.get("openai/gpt-5.4-mini")).toEqual({
			baseUrl: "https://nano-gpt.com/api/v1",
			available: false,
			subscriptionIncluded: false,
			unavailableReason: "tee_verification",
		});
		expect(facts.get("google/gemini-4-argon")).toEqual({
			baseUrl: "https://nano-gpt.com/api/v1",
			available: true,
			subscriptionIncluded: true,
		});
		expect(facts.has("qwen/qwen4-max")).toBe(true);
		expect(facts.get("qwen/qwen4-max")).toBeUndefined();
	});

	it("keeps cached rows but drops availability evidence after failed discovery", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "npi-nanogpt-availability-"));
		try {
			const id = "qwen/qwen4-max";
			let response = () => Response.json({ data: [{ id, available: false, subscription: { included: false } }] });
			const options = {
				...nanoGptModelManagerOptions({ apiKey: "fixture-key", fetch: async () => response() }),
				cacheDbPath: path.join(directory, "models.db"),
				staticModels: [],
			};
			const catalog = async (strategy: "online" | "offline") =>
				(await resolveProviderModels(options, strategy)).models.find(model => model.id === id);
			expect((await catalog("online"))?.catalogAvailability).toEqual({
				baseUrl: "https://nano-gpt.com/api/v1",
				available: false,
				subscriptionIncluded: false,
			});
			response = () => new Response(null, { status: 503 });
			for (const strategy of ["online", "offline"] as const) {
				const model = await catalog(strategy);
				expect(model?.id).toBe(id);
				expect(model?.catalogAvailability).toBeUndefined();
			}
			response = () => Response.json({ data: [{ id }] });
			expect((await catalog("online"))?.catalogAvailability).toBeUndefined();
		} finally {
			await removeWithRetries(directory);
		}
	});

	it("enriches existing rows with anonymous public facts without adding rows or changing private metadata", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "npi-nanogpt-public-"));
		try {
			const baseUrl = "https://api.nano-gpt.com/api/v1";
			const bundled = "qwen/qwen4-max";
			const live = "google/gemini-4-argon";
			const publicOnly = "openai/gpt-public-only";
			let publicFails = false;
			const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
				new Headers(init?.headers).has("authorization")
					? Response.json({ data: [{ id: live, name: "Private name", subscription: { included: true } }] })
					: publicFails
						? new Response(null, { status: 503 })
						: Response.json({
								data: [
									{
										id: bundled,
										name: "Public name",
										context_length: 1024,
										subscription: { included: false },
									},
									{ id: live, subscription: { included: false } },
									{ id: publicOnly, available: false },
								],
							}),
			);
			const options: ModelManagerOptions<"openai-completions"> = {
				...nanoGptModelManagerOptions({ baseUrl, fetch, apiKey: "fixture-key" }),
				cacheDbPath: path.join(directory, "models.db"),
				staticModels: [
					{
						id: bundled,
						name: "Bundled name",
						provider: "nanogpt",
						api: "openai-completions",
						baseUrl,
						input: ["text"],
						contextWindow: 128_000,
						maxTokens: 4096,
						cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
					},
				],
			};
			const result = await resolveProviderModels(options, "online");
			expect(result.models.map(model => model.id).sort()).toEqual([live, bundled]);
			expect(result.models.find(model => model.id === bundled)).toMatchObject({
				name: "Bundled name",
				contextWindow: 128_000,
				cost: { input: 1, output: 2 },
				catalogAvailability: { baseUrl, subscriptionIncluded: false },
			});
			expect(result.models.find(model => model.id === live)).toMatchObject({
				name: "Private name",
				catalogAvailability: { subscriptionIncluded: true },
			});
			expect(fetch.mock.calls).toHaveLength(2);
			expect(fetch.mock.calls.every(([url]) => url === `${baseUrl}/models?detailed=true`)).toBe(true);
			expect(fetch.mock.calls.filter(([, init]) => !new Headers(init?.headers).has("authorization"))).toHaveLength(
				1,
			);
			publicFails = true;
			const fallback = await resolveProviderModels(options, "online");
			expect(fallback.models.find(model => model.id === bundled)?.catalogAvailability).toBeUndefined();
			expect(fallback.models.find(model => model.id === live)?.catalogAvailability?.subscriptionIncluded).toBe(true);
		} finally {
			await removeWithRetries(directory);
		}
	});
});
