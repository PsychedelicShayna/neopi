import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createAdvisorGenerator } from "../src/advisor/generate";
import type { ModelRegistry } from "../src/config/model-registry";
import { Settings, resetSettingsForTest } from "../src/config/settings";

const base = {
	name: "generator",
	provider: "test",
	api: "ollama-chat" as const,
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
};
const roleModel = buildModel({ ...base, id: "role" });
const onceModel = buildModel({ ...base, id: "once" });

function response(fields: Record<string, unknown>): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "submission", name: "submit_definition", arguments: fields }],
		api: roleModel.api,
		provider: roleModel.provider,
		model: roleModel.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
}

describe("advisor generation", () => {
	let dir: string;
	let settings: Settings;
	beforeEach(async () => {
		const root = path.join(os.homedir(), ".cache/npi-canary");
		await fs.mkdir(root, { recursive: true });
		dir = await fs.mkdtemp(path.join(root, "advisor-generate-"));
		resetSettingsForTest();
		settings = await Settings.init({ inMemory: true, cwd: dir, agentDir: dir });
		settings.setModelRole("agent-author", "test/role");
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.rm(dir, { recursive: true, force: true });
	});

	test("authors with the role or a one-off target, rendering the project's prompt overrides", async () => {
		await Bun.write(
			path.join(dir, ".omp", "builtin-prompts", "advisor", "generate-system.md"),
			"Project advisor system override",
		);
		await Bun.write(
			path.join(dir, ".omp", "builtin-prompts", "advisor", "generate-request.md"),
			"Project advisor request override: {{comment}}",
		);
		const generator = createAdvisorGenerator({
			settings,
			modelRegistry: {
				refresh: async () => {},
				getAvailable: () => [roleModel, onceModel],
				getProviderModels: () => [roleModel, onceModel],
				hasConcreteAuth: () => true,
				resolver: () => async () => "test-key",
			} as unknown as ModelRegistry,
			cwd: dir,
			availableToolNames: ["read"],
		});
		try {
			const completion = vi
				.spyOn(ai, "completeSimple")
				.mockResolvedValue(response({ name: "watch", instructions: "Watch closely" }));
			const signal = new AbortController().signal;
			const generated = await generator.generate([], "Watch closely", signal);
			expect(generated.name).toBe("watch");
			expect(completion.mock.calls[0][0]).toBe(roleModel);
			expect(completion.mock.calls[0][1].systemPrompt).toEqual(["Project advisor system override"]);
			expect(completion.mock.calls[0][1].messages[0].content).toBe(
				"Project advisor request override: Watch closely",
			);
			await generator.generate([], "Watch closely", signal, {
				kind: "once",
				selector: "test/once",
				effort: "inherit",
			});
			expect(completion.mock.calls[1][0]).toBe(onceModel);
		} finally {
			generator.dispose();
		}
	});
});
