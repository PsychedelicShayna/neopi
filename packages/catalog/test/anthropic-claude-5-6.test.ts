import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";

// Anthropic's /v1/models reports no pricing and models.dev may lag a release,
// so the rules must restore the 5.6 model card on a bare discovered row.
test.each([
	["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }],
	["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
] as const)("%s resolves to its model card, discovered or bundled", (id, cost) => {
	const discovered = buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	});
	const bundled = getBundledModels("anthropic").find(model => model.id === id);
	for (const model of [discovered, bundled]) {
		expect(model).toMatchObject({
			cost,
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			thinking: {
				mode: "anthropic-adaptive",
				efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
				defaultLevel: Effort.Medium,
				requiresEffort: true,
			},
		});
	}
});
