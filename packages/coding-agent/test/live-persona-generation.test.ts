import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	AuthorOverrideMemory,
	type AuthorGenerationDeps,
	type AuthorTarget,
} from "../src/modes/view-model/overlays/author-generation";
import type { PersonaConfigDoc, PersonaConfigVariant } from "../src/modes/view-model/overlays/persona-config";
import * as authorTarget from "../src/config/author-target";
import type { ModelRegistry } from "../src/config/model-registry";
import { createLivePersonaGeneration } from "../src/live/persona-generation";
import { defaultLiveInstructions } from "../src/live/personas";
import {
	createPersonaFeature,
	PersonaStore,
	type PersonaDefinitionScope,
	type PersonaFeature,
} from "../src/neopi/persona";
import { Settings, resetSettingsForTest } from "../src/config/settings";

const model = buildModel({
	id: "generator",
	name: "Generator",
	provider: "test",
	api: "ollama-chat",
	baseUrl: "https://example.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
});
/** A reasoning model the Agent author role can be assigned, distinct from the inherited default. */
const authorModel = {
	...model,
	id: "author",
	name: "Author",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
} as typeof model;
const registry = {
	getAvailable: () => [model, authorModel],
	getProviderModels: () => [model, authorModel],
	hasConcreteAuth: () => true,
	resolver: () => async () => "test-key",
} as unknown as ModelRegistry;
const author = { memory: new AuthorOverrideMemory() } as unknown as AuthorGenerationDeps;
const ROLE: AuthorTarget = { kind: "role" };

function response(text: string, stopReason: ai.StopReason = "stop"): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}
const doc: PersonaConfigDoc = {
	entries: [
		{
			name: "default",
			builtin: true,
			content: defaultLiveInstructions,
			mode: "replace",
			sourceKind: "inline",
			path: "",
			literal: "",
			inheritToTasks: false,
		},
		{
			name: "creative",
			content: "Speak in nautical riddles, {{firstName}}.",
			mode: "replace",
			sourceKind: "inline",
			path: "",
			literal: "",
			inheritToTasks: false,
		},
	],
};

describe("persona generation catalogue and completion", () => {
	let dir: string;
	let personas: PersonaFeature;
	let settings: Settings;
	beforeEach(async () => {
		const root = path.join(os.homedir(), ".cache/npi-canary");
		await fs.mkdir(root, { recursive: true });
		dir = await fs.mkdtemp(path.join(root, "persona-generation-"));
		personas = createPersonaFeature(new PersonaStore(path.join(dir, "personas.json")), () => dir);
		await personas.create("inline", {
			mode: "replace",
			source: { kind: "inline", content: "Unselected secret example." },
		});
		await Bun.write(path.join(dir, "file.md"), "File-backed creative example.");
		await personas.create("file", { mode: "replace", source: { kind: "file", path: "file.md" } });
		resetSettingsForTest();
		// Real initialization with no generation configuration must remain safe.
		settings = await Settings.init({ inMemory: true, cwd: dir, agentDir: dir });
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		await fs.rm(dir, { recursive: true, force: true });
	});
	function generation(variant: PersonaConfigVariant = "live", definitionScope?: PersonaDefinitionScope) {
		return createLivePersonaGeneration({
			variant,
			registry,
			settings,
			author,
			personas,
			location: { sessionId: "generation-test", cwd: dir },
			definitionScope: definitionScope === undefined ? undefined : () => definitionScope,
			templates: [
				{
					name: "storyteller",
					description: "Creative voice",
					source: "(user)",
					content: "Tell stories in short beats.",
				},
			],
		});
	}
	function request(references: string[], description = "A patient cartographer", target: AuthorTarget = ROLE) {
		return { target, references, description, doc, signal: new AbortController().signal };
	}

	test("passes the author panel deps through for the overlay to mount", () => {
		expect(generation().author).toBe(author);
	});

	test.each([
		["persona", "self-contained instructions"],
		["live", "live voice assistant"],
		["personality", "personality injection"],
	] as const)("authors %s drafts with that variant's static system prompt only", async (variant, marker) => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		const deps = generation(variant);
		await deps.generate(request(["prompt:0"], "Write it"));
		const context = completion.mock.calls[0][1];
		expect(context.systemPrompt).toHaveLength(1);
		expect(context.systemPrompt?.[0]).toContain(marker);
		// Brief and reference bodies are data in the user turn, never part of the system instructions.
		expect(context.systemPrompt?.[0]).not.toContain("Write it");
		expect(context.systemPrompt?.[0]).not.toContain("Tell stories in short beats.");
		expect(context.messages[0].content).toContain("Write it");
		expect(context.messages[0].content).toContain("Tell stories in short beats.");
	});

	test.each(["persona", "live", "personality"] as const)(
		"sends the Agent author role's model and separately saved effort for %s without a picker",
		async variant => {
			settings.setModelRole("agent-author", "test/author");
			settings.setRoleEffortSelection("agent-author", { mode: "fixed", level: ThinkingLevel.High });
			const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
			const signal = new AbortController().signal;
			await generation(variant).generate({ ...request(["prompt:0"], "Brief"), signal });
			const [wireModel, , wire] = completion.mock.calls[0];
			expect(wireModel.id).toBe("author");
			expect(wire).toMatchObject({
				reasoning: Effort.High,
				disableReasoning: false,
				signal,
				sessionId: "generation-test",
			});
		},
	);

	test("defaults an unconfigured author role to the shared inherited baseline", async () => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		await generation("live").generate(request(["live:1"]));
		const baseline = authorTarget.previewAuthorTarget({ settings, modelRegistry: registry, structured: false });
		expect(baseline?.model).toBeDefined();
		expect(completion.mock.calls[0][0]).toBe(baseline!.model!);
	});

	test("hands a one-off override to the shared resolver once and sends its result", async () => {
		const once: AuthorTarget = { kind: "once", selector: "test/author", effort: ThinkingLevel.Low };
		const resolve = vi.spyOn(authorTarget, "resolveAuthorTarget").mockResolvedValue({
			model: authorModel,
			reasoning: Effort.Low,
			disableReasoning: false,
			effort: ThinkingLevel.Low,
		});
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		const signal = new AbortController().signal;
		await generation("personality").generate({ ...request(["prompt:0"], "Brief", once), signal });
		expect(resolve).toHaveBeenCalledTimes(1);
		const [options, sentTarget, brief, sentSignal] = resolve.mock.calls[0];
		expect(options).toMatchObject({ settings, modelRegistry: registry, structured: false });
		expect(sentTarget).toEqual(once);
		expect(brief).toBe("Brief");
		expect(sentSignal).toBe(signal);
		expect(completion.mock.calls[0][0]).toBe(authorModel);
		expect(completion.mock.calls[0][2]).toMatchObject({ reasoning: Effort.Low, disableReasoning: false });
	});

	test("forwards a disabled effort instead of omitting it", async () => {
		vi.spyOn(authorTarget, "resolveAuthorTarget").mockResolvedValue({
			model,
			reasoning: undefined,
			disableReasoning: true,
			effort: ThinkingLevel.Off,
		});
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		await generation("persona").generate(request([], "Only a brief"));
		expect(completion.mock.calls[0][2]).toMatchObject({ disableReasoning: true });
	});

	test("resolves generator templates from the session project without freezing reference values", async () => {
		await Bun.write(
			path.join(dir, ".omp/builtin-prompts/live/generate-persona.md"),
			"Custom generator instructions.\n",
		);
		await Bun.write(
			path.join(dir, ".omp/builtin-prompts/live/generate-persona-user.md"),
			"Description: {{description}}\n{{#each references}}{{label}}: {{instructions}}{{/each}}",
		);
		const deps = generation();
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Generated instructions."));
		await deps.generate(request(["live:1"], "A cartographer"));
		const context = completion.mock.calls[0][1];
		expect(context.systemPrompt).toEqual(["Custom generator instructions.\n"]);
		expect(context.messages[0].content).toContain("Description: A cartographer");
		expect(context.messages[0].content).toContain("Speak in nautical riddles, {{firstName}}.");
		await Bun.write(
			path.join(dir, ".omp/builtin-prompts/live/generate-persona.md"),
			"Updated generator instructions.",
		);
		await deps.generate(request(["live:1"], "A navigator"));
		expect(completion.mock.calls[1][1].systemPrompt).toEqual(["Updated generator instructions."]);
	});

	test("lists all references without reading unselected file-backed prompts", async () => {
		await fs.rm(path.join(dir, "file.md"));
		const deps = generation();
		expect(await deps.references(doc)).toEqual([
			{ id: "live:0", label: "Default live template" },
			{ id: "live:1", label: "Live persona: creative" },
			{ id: "persona:file", label: "Persona: file" },
			{ id: "persona:inline", label: "Persona: inline" },
			{ id: "prompt:0", label: "Prompt: storyteller (user)" },
		]);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Generated instructions."));
		expect(await deps.generate(request(["live:1"], "Use that voice"))).toBe("Generated instructions.");
		expect(completion).toHaveBeenCalledTimes(1);
	});

	test("lists each ordinary persona once and reads its saved file only when selected", async () => {
		const personaDoc: PersonaConfigDoc = {
			entries: [
				{
					...doc.entries[1]!,
					name: "file",
					originalName: "file",
					sourceKind: "file",
					path: "file.md",
					content: "",
				},
				{ ...doc.entries[1]!, name: "inline", originalName: "inline", content: "Unselected secret example." },
			],
		};
		const deps = generation("persona");
		expect(await deps.references(personaDoc)).toEqual([
			{ id: "persona:0", label: "Persona: file" },
			{ id: "persona:1", label: "Persona: inline" },
			{ id: "prompt:0", label: "Prompt: storyteller (user)" },
		]);
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		await deps.generate({ ...request(["persona:0"]), doc: personaDoc });
		const input = completion.mock.calls[0][1].messages[0].content;
		expect(input).toContain("File-backed creative example.");
		expect(input).not.toContain("Unselected secret example.");
	});

	test("reads the file owned by the selected persona scope even when a higher layer shadows the name", async () => {
		await Bun.write(path.join(dir, ".omp", "file.md"), "Project-only reference.");
		await personas.create(
			"file",
			{ mode: "replace", source: { kind: "file", path: "file.md" } },
			{
				scope: "project",
				cwd: dir,
			},
		);
		await personas.create(
			"file",
			{ mode: "replace", source: { kind: "inline", content: "Session-only reference." } },
			{
				scope: "session",
				cwd: dir,
				sessionId: "generation-test",
			},
		);
		const personaDoc: PersonaConfigDoc = {
			entries: [
				{
					...doc.entries[1]!,
					name: "file",
					originalName: "file",
					sourceKind: "file",
					path: "file.md",
					content: "",
				},
			],
		};
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		await generation("persona", "project").generate({ ...request(["persona:0"]), doc: personaDoc });
		const input = completion.mock.calls[0][1].messages[0].content;
		expect(input).toContain("Project-only reference.");
		expect(input).not.toContain("Session-only reference.");
		expect(input).not.toContain("File-backed creative example.");
	});

	test("refuses an ordinary file reference with unsaved source changes", async () => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		await Bun.write(path.join(dir, "other.md"), "Unsaved path content.");
		const edited: PersonaConfigDoc = {
			entries: [
				{
					...doc.entries[1]!,
					name: "file",
					originalName: "file",
					sourceKind: "file",
					path: "other.md",
					content: "",
				},
			],
		};
		await expect(generation("persona").generate({ ...request(["persona:0"]), doc: edited })).rejects.toThrow(
			"Save file",
		);
		expect(completion).not.toHaveBeenCalled();
	});

	test("lets an ordinary persona start from a brief but keeps references required for live and personality", async () => {
		const completion = vi.spyOn(ai, "completeSimple").mockResolvedValue(response("Draft."));
		expect(await generation("persona").generate(request([], "A terse reviewer"))).toBe("Draft.");
		await expect(generation("persona").generate(request([], "  "))).rejects.toThrow();
		await expect(generation("live").generate(request([], "A navigator"))).rejects.toThrow();
		await expect(generation("personality").generate(request([], "Warm"))).rejects.toThrow();
		expect(completion).toHaveBeenCalledTimes(1);
	});

	test.each([
		[["live:0"], [defaultLiveInstructions]],
		[
			["persona:file", "prompt:0"],
			["File-backed creative example.", "Tell stories in short beats."],
		],
		[
			["live:0", "live:1"],
			[defaultLiveInstructions, "Speak in nautical riddles, {{firstName}}."],
		],
	])("sends only selected reference bodies %j", async (selected, included) => {
		const completion = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(response("Final instructions with {{firstName}}."));
		const result = await generation().generate(request(selected));
		expect(result).toBe("Final instructions with {{firstName}}.");
		const input = completion.mock.calls[0]?.[1].messages[0]?.content;
		expect(typeof input).toBe("string");
		for (const text of included) expect(input).toContain(text);
		expect(input).toContain("A patient cartographer");
		expect(input).not.toContain("Unselected secret example.");
		if (!selected.includes("live:0")) expect(input).not.toContain(defaultLiveInstructions);
	});

	test("surfaces selected-file errors and rejects empty, truncated and failed completions", async () => {
		const deps = generation();
		const completion = vi.spyOn(ai, "completeSimple");
		await fs.rm(path.join(dir, "file.md"));
		const failing = request(["persona:file"], "new");
		await expect(deps.generate(failing)).rejects.toThrow();
		expect(completion).not.toHaveBeenCalled();
		const live = request(["live:0"], "new");
		completion.mockResolvedValue(response(""));
		await expect(deps.generate(live)).rejects.toThrow("empty instructions");
		completion.mockResolvedValue(response("partial", "length"));
		await expect(deps.generate(live)).rejects.toThrow("output limit");
		completion.mockResolvedValue({ ...response("", "error"), errorMessage: "Provider denied" });
		await expect(deps.generate(live)).rejects.toThrow("Provider denied");
	});
});
