import { afterEach, describe, expect, test, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { classifyDifficulty } from "../src/auto-thinking/classifier";
import { resolveAuthorTarget } from "../src/config/author-target";
import { cfgOffline } from "../src/config/auxiliary-model-policy";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function model(id: string, provider: string): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.test",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
	});
}

const author = model("author", "local");
const foreign = model("classifier", "foreign");

function registry(): ModelRegistry {
	const storage = createInMemoryAuthStorage();
	storage.keys.setRuntime("local", "local-key");
	storage.keys.setRuntime("foreign", "foreign-key");
	const result = new ModelRegistry(storage, "/nonexistent/author-offline-models.yml");
	const models = [author, foreign];
	vi.spyOn(result, "getAvailable").mockReturnValue(models);
	vi.spyOn(result, "getProviderModels").mockImplementation(provider =>
		models.filter(model => model.provider === provider),
	);
	return result;
}

function answer(text: string) {
	return {
		api: foreign.api,
		provider: foreign.provider,
		model: foreign.id,
		stopReason: "stop",
		content: [{ type: "text", text }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} as never;
}

describe("offline Auto author classification", () => {
	afterEach(() => vi.restoreAllMocks());

	test("a foreign @effort never receives the brief; the lowest permitted effort is used", async () => {
		const settings = Settings.isolated({
			modelRoles: { "agent-author": "local/author", effort: "foreign/classifier:high" },
		});
		cfgOffline.override(settings, true);
		settings.setRoleEffortSelection("agent-author", { mode: "auto", allowed: [Effort.Low, Effort.High] });
		const calls = vi.spyOn(ai, "completeSimple").mockResolvedValue(answer("high"));
		const resolved = await resolveAuthorTarget(
			{ settings, modelRegistry: registry(), structured: true, sessionProvider: "local" },
			undefined,
			"secret brief",
		);
		expect(calls.mock.calls.filter(call => call[0].provider === "foreign")).toEqual([]);
		expect(resolved.model).toBe(author);
		expect(resolved.reasoning).toBe(Effort.Low);
	});

	test("the classifier drops a foreign @effort candidate before dispatch", async () => {
		const settings = Settings.isolated({ modelRoles: { effort: "foreign/classifier:high" } });
		const calls = vi.spyOn(ai, "completeSimple").mockResolvedValue(answer("high"));
		await expect(
			classifyDifficulty(
				{ request: "secret brief" },
				{ settings, registry: registry(), model: author, allowedProvider: "local" },
			),
		).rejects.toThrow("no effort model available");
		expect(calls).not.toHaveBeenCalled();
	});
});
