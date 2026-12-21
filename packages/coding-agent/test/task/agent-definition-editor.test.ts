import { afterEach, describe, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { AgentDefinitionEditor, type DefinitionHandle } from "../../src/ui/overlays/pickers/agent-definition-editor";
import type {
	AgentDefinitionDraft,
	AgentEditorDeps,
	AgentDefinitionScope,
} from "../../src/modes/view-model/overlays/agent-definition-fields";
import type { AgentsHubDeps, HubAgent } from "../../src/ui/overlays/pickers/agents-hub";
import { mountLayer } from "../helpers/layer-terminal";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { UiEvent } from "@oh-my-pi/pi-tui";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import {
	parseAgentDefinitionDocument,
	serializeAgentDefinitionDocument,
} from "@oh-my-pi/pi-coding-agent/task/agent-definition-document";
import { listAgentDefinitionTools } from "@oh-my-pi/pi-coding-agent/tools/tool-catalog";
import { isJTDSchema } from "@oh-my-pi/pi-coding-agent/tools/jtd-to-json-schema";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { AuthorOverrideMemory } from "../../src/modes/view-model/overlays/author-generation";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
});

const roleModel = buildModel({
	id: "role-model",
	name: "Role model",
	provider: "example",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 1024,
});
const alternateModel = { ...roleModel, id: "alternate", name: "Alternate model" };
const ONCE = { kind: "once", selector: "example/alternate", effort: Effort.High } as const;
const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const SAVE_BRIEF = "\x11";

interface SaveCall {
	draft: AgentDefinitionDraft;
	scope: AgentDefinitionScope;
	asCopy?: boolean;
}

function setup(
	definition: AgentDefinitionDraft = { name: "draft", description: "A draft", systemPrompt: "Be useful." },
	overrides: Partial<AgentEditorDeps> = {},
	scope?: AgentDefinitionScope,
) {
	let closed = false;
	let externalValue: string | undefined;
	const saves: SaveCall[] = [];
	const requests: Parameters<AgentEditorDeps["generate"]>[0][] = [];
	const memory = new AuthorOverrideMemory();
	const browserSource: AgentsHubDeps["browserSource"] = {
		revision: 0,
		defaultThinkingLevel: "low",
		modelProviderOrder: [],
		knownRoleIds: [],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: name => ({ name, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
	};
	const config: AgentEditorDeps = {
		tools: listAgentDefinitionTools([{ name: "extension_tool", description: "Run the extension operation." }]),
		readOnlyTools: ["read", "grep"],
		roles: [{ id: "smol", label: "Smol", description: "Fast model" }],
		listAdvisors: async () => [
			{
				name: "velvet",
				scope: "project-omp",
				config: { name: "velvet", model: "@advisor", instructions: "Watch closely." },
			},
		],
		parse: parseAgentDefinitionDocument,
		serialize: serializeAgentDefinitionDocument,
		generate: async request => {
			requests.push(request);
			return {
				fields: request.target === "name" ? { name: "generated" } : { description: "Generated description" },
				conversationId: "retained",
			};
		},
		existing: [{ name: "base", description: "A base", systemPrompt: "Base instructions" }],
		save: async (draft, scope, options) => {
			saves.push({
				draft: parseAgentDefinitionDocument(serializeAgentDefinitionDocument(draft)),
				scope,
				asCopy: options?.asCopy,
			});
		},
		externalEditor: async () => externalValue ?? null,
		author: {
			browserSource,
			models: () => [roleModel, alternateModel],
			preview: target =>
				target.kind === "once"
					? { selector: target.selector, effort: target.effort, model: alternateModel }
					: { selector: "example/role-model", effort: ThinkingLevel.Low, model: roleModel },
			memory,
		},
		outputSchemaDialect: schema => (isJTDSchema(schema) ? "jtd" : "json-schema"),
		...overrides,
	};
	const savedFile = !!(config.openDefinitionFile || config.remove || config.copy || config.definitionPath);
	const destination = scope ?? "project";
	const original: HubAgent | undefined = savedFile
		? { ...definition, source: destination, scope: destination, filePath: "/project/draft.md", disabled: false }
		: undefined;
	const deps: AgentsHubDeps = {
		editor: config,
		browserSource,
		loadAgents: async () => [],
		getAvailableModels: () => [roleModel, alternateModel],
		effectiveModelPatterns: () => [],
		resolvePatterns: () => undefined,
		effectivePrewalkPattern: () => undefined,
		effectiveAdvisorPattern: () => undefined,
		setAgentDisabled() {},
		setAgentOverride() {},
		sessionScopeAvailable: () => !config.sessionUnavailableReason?.(),
		inspectDefinition: config.inspect,
		openDefinitionFile: config.openDefinitionFile,
		deleteDefinition: config.remove,
		saveDefinition: async (target, draft, _original, _pins, operation) => {
			if (operation === "copy") await config.copy!.save(target);
			else await config.save(draft, target, { asCopy: !!original && !_original });
			return "/project/" + draft.name + ".md";
		},
	};
	let handle!: DefinitionHandle;
	const layer = mountLayer(
		() =>
			AgentDefinitionEditor({
				deps,
				all: config.existing.map(a => ({ ...a, source: a.scope ?? "bundled", disabled: false })),
				scope: destination,
				original,
				initial: {
					original,
					scope: destination,
					draft: definition,
					starting: config.serialize(definition),
					filter: { value: "", focused: false, cursor: 0, query: "" },
				},
				ref: h => {
					handle = h;
				},
				close: () => {
					closed = true;
				},
				saved: async () => {
					closed = true;
				},
				missing: name => config.createMissing?.(name),
				create() {},
				toRoster() {},
			}),
		{ columns: 140, rows: 35, fullscreen: true },
	);
	cleanup.push(layer.dispose);
	const node = layer.term.surface.layer()[0]!.children()[0]!;
	const picker = () => node.props() as TspPickerProps;
	const rows = () => picker().items ?? [];
	const send = (event: UiEvent) => bubbleEvent([node], event);
	const activate = (item: string) => send({ type: "activate", key: "", item });
	const select = (item: string) => send({ type: "select", key: "", item });
	const submit = () => layer.handleInput("\r");
	const position = () => handle.position();
	const dirty = () => config.serialize(position().draft) !== position().starting;

	/** Multiline fields go through the external editor path, as a user's $EDITOR would. */
	const fill = async (id: string, value: string) => {
		externalValue = value;
		activate(id);
		layer.press("ctrl+g");
		await Bun.sleep(0);
		submit();
		externalValue = undefined;
	};
	/** Single-line fields are typed and submitted with Enter. */
	const type = (value: string) => {
		layer.handleInput(value);
		layer.handleInput("\r");
	};
	const back = () => layer.handleInput("\x1b");
	/** Keys through the editor's real input path; the mounted author panel receives them as the user's keyboard. */
	const press = (...keys: string[]) => {
		for (const key of keys) layer.handleInput(key);
	};
	const screen = () => layer.text();
	return {
		layer,
		picker,
		send,
		position,
		dirty,
		handle,
		rows,
		activate,
		select,
		fill,
		type,
		submit,
		back,
		screen,
		requests,
		saves,
		press,
		memory,
		closed: () => closed,
		setExternal: (value: string) => {
			externalValue = value;
		},
	};
}

describe("agent definition editor", () => {
	test("inline authoring help preserves the draft and exposes no function-key actions", () => {
		const ui = setup({ name: "", description: "A draft", systemPrompt: "Be useful." });
		ui.activate("name");
		ui.type("unsaved-draft");
		ui.select("description");
		expect(ui.screen()).toContain("When the delegating agent should choose this definition.");
		const before = ui.screen();
		ui.layer.handleInput("\x1bOP");
		expect(ui.screen()).toBe(before);
		const root = ui.picker();
		expect(root.actions?.flatMap(action => action.keys ?? [])).not.toEqual(
			expect.arrayContaining([expect.stringMatching(/^f\d+$/i)]),
		);
		expect(root.selected).toBe("description");
		expect(ui.position().draft.name).toBe("unsaved-draft");
		expect(ui.closed()).toBe(false);
	});

	test("Ctrl+G opens the backing file on detail and edits the draft on text screens", async () => {
		let opens = 0;
		const ui = setup(undefined, {
			openDefinitionFile: async () => {
				opens++;
			},
			externalEditor: async raw => `${raw} External draft change.`,
		});
		expect(ui.screen()).toContain("Ctrl+G open file");
		ui.layer.handleInput("\x07");
		await Bun.sleep(0);
		expect(opens).toBe(1);
		ui.send({ type: "action", key: "", act: "open-file", mods: [] });
		await Bun.sleep(0);
		expect(opens).toBe(2);
		ui.activate("systemPrompt");
		ui.layer.handleInput("\x07");
		await Bun.sleep(0);
		ui.submit();
		expect(ui.position().draft.systemPrompt).toBe("Be useful. External draft change.");
		expect(opens).toBe(2);
		expect(ui.rows().find(row => row.id === "open-file")?.disabled).toBeTruthy();
		ui.layer.handleInput("\x07");
		expect(opens).toBe(2);
		expect(ui.screen()).toContain("Save or discard draft changes before opening the backing file.");
	});

	test("embedded detail exposes live field sections and respects the parent height", () => {
		const ui = setup();
		expect(ui.handle.fields()?.find(row => row.id === "inherit")).toMatchObject({
			label: "Inherits",
			detail: "all (default)",
		});
		for (const height of [9, 2]) {
			ui.layer.term.resize(70, height);
			expect(ui.layer.lines()).toHaveLength(height);
		}
		ui.select("description");
		expect(ui.handle.selected()).toBe("description");
		ui.activate("description");
		expect(ui.handle.fields()).toBeUndefined();
		ui.back();
		expect(ui.handle.fields()).toBeDefined();
	});

	test("Inherits opens from ANSI, defaults to all, and saves the selected mode", async () => {
		const saved = Promise.withResolvers<AgentDefinitionDraft>();
		const ui = setup(undefined, {
			save: async draft => saved.resolve(parseAgentDefinitionDocument(serializeAgentDefinitionDocument(draft))),
		});
		expect(ui.screen()).toContain("Inherits");
		expect(ui.rows().filter(row => row.id === "inherit")).toHaveLength(1);
		ui.select("harness");
		ui.layer.handleInput("\x1b[B");
		expect(ui.handle.selected()).toBe("inherit");
		ui.layer.handleInput("\r");
		const root = ui.picker();
		expect(root.selected).toBe("all");
		expect(ui.rows().map(row => row.id)).toEqual(["all", "context", "system", "none"]);
		ui.layer.handleInput("\x1b[B");
		ui.layer.handleInput("\r");
		expect(ui.position().draft.inherit).toBe("context");
		ui.select("save");
		ui.layer.handleInput("\r");
		expect((await saved.promise).inherit).toBe("context");
	});

	test("lists every manifest field for new and existing definitions; a clean draft closes on Esc", () => {
		const expected = [
			"name",
			"description",
			"systemPrompt",
			"inherit",
			"harness",
			"model",
			"thinkingLevel",
			"prewalk",
			"advisor",
			"spawns",
			"tools",
			"output",
			"structured",
			"blocking",
			"autoloadSkills",
			"readSummarize",
		];
		for (const draft of [
			{ name: "", description: "", systemPrompt: "" },
			{ name: "existing", description: "Existing", systemPrompt: "Instructions" },
		]) {
			const ui = setup(draft);
			expect(ui.rows().map(row => row.id)).toEqual(expect.arrayContaining(expected));
			ui.back();
			expect(ui.closed()).toBe(true);
		}
	});

	test("tool checklist offers catalog, hidden and extension tools and round-trips an explicit list", async () => {
		const ui = setup();
		ui.activate("tools");
		expect(ui.rows().map(row => row.id)).toEqual(
			expect.arrayContaining(["default", "readonly", "none", "item:read", "item:yield", "item:extension_tool"]),
		);
		ui.activate("none");
		ui.activate("item:read");
		ui.activate("item:extension_tool");
		ui.back(); // Esc applies the checklist
		expect(ui.position().draft.tools).toEqual(["read", "extension_tool"]);
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves[0]?.draft.tools).toEqual(["read", "extension_tool"]);
		expect(ui.closed()).toBe(true);
	});

	test("the read-only preset selects only read-only catalog tools; default selection omits the field", () => {
		const ui = setup({ name: "d", description: "D", systemPrompt: "", tools: ["bash"] });
		ui.activate("tools");
		ui.activate("readonly");
		ui.activate(ui.rows().find(row => row.id === "done")!.id);
		expect(ui.position().draft.tools).toEqual(["read", "grep"]);
		ui.activate("tools");
		ui.activate("default");
		ui.back();
		expect(ui.position().draft.tools).toBeUndefined();
	});

	test("ordinary tool toggles grant and remove explicitly without silently replacing omitted defaults", () => {
		const ui = setup();
		ui.activate("tools");
		ui.back();
		expect(ui.position().draft.tools).toBeUndefined();
		expect(ui.dirty()).toBe(false);
		ui.activate("tools");
		ui.activate("item:read");
		ui.activate("item:bash");
		ui.activate("item:read");
		ui.activate("done");
		expect(ui.position().draft.tools).toEqual(["bash"]);
		ui.activate("tools");
		ui.activate("item:bash");
		ui.back();
		expect(ui.position().draft.tools).toEqual([]);
		ui.activate("tools");
		ui.activate("default");
		ui.back();
		expect(ui.position().draft.tools).toBeUndefined();
	});

	test("spawns keep selection order, accept unknown names and offer to create a missing target", () => {
		const created: string[] = [];
		const ui = setup(undefined, { createMissing: name => created.push(name) });
		ui.activate("spawns");
		ui.activate("item:base");
		ui.activate("custom");
		ui.type("later");
		expect(ui.rows().find(row => row.id === "item:later")?.label).toContain("[2]");
		ui.back();
		expect(ui.position().draft.spawns).toEqual(["base", "later"]);
		expect(ui.rows().map(row => row.id)).toContain("missing:later");
		ui.activate("missing:later");
		expect(created).toEqual([]); // unsaved draft is never replaced silently
		ui.activate("spawns");
		ui.activate("any");
		ui.back();
		expect(ui.position().draft.spawns).toBe("*");
	});

	test("model fallbacks are added from roles and selectors, then reordered", () => {
		const ui = setup();
		ui.activate("model");
		ui.activate("pattern");
		ui.type("anthropic/claude-x:high");
		ui.activate("role:smol");
		expect(ui.position().draft.model).toEqual(["anthropic/claude-x:high", "@smol"]);
		ui.activate("fallback:1");
		ui.activate("up");
		expect(ui.position().draft.model).toEqual(["@smol", "anthropic/claude-x:high"]);
		ui.activate("fallback:1");
		ui.activate("remove");
		expect(ui.position().draft.model).toEqual(["@smol"]);
	});

	test("prewalk and booleans write the manifest values the parser reads back", async () => {
		const ui = setup();
		ui.activate("prewalk");
		ui.activate("pattern");
		ui.type("@smol");
		ui.activate("blocking");
		ui.activate("readSummarize");
		ui.activate("readSummarize");
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves[0]?.draft).toMatchObject({ prewalk: "@smol", blocking: true, readSummarize: false });
	});

	test("builds nested required fields, types and descriptions and round-trips the output schema", async () => {
		const ui = setup();
		ui.activate("output");
		ui.activate("enable");
		await ui.fill("add-field", "result");
		ui.activate("property:result");
		ui.activate("required");
		ui.activate("type");
		ui.activate("object");
		await ui.fill("add-field", "score");
		ui.activate("property:score");
		ui.activate("required");
		ui.activate("type");
		ui.activate("number");
		await ui.fill("description", "Confidence rating");
		ui.back();
		ui.back();
		ui.back(); // score → result → output → definition
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves[0]?.draft.output).toEqual({
			type: "object",
			required: ["result"],
			properties: {
				result: {
					type: "object",
					required: ["score"],
					properties: { score: { type: "number", description: "Confidence rating" } },
				},
			},
		});
	});

	test("schema keyword forms express enums without raw schema editing", async () => {
		const ui = setup();
		ui.activate("output");
		ui.activate("enable");
		ui.activate("keywords");
		await ui.fill("add", "enum");
		ui.activate("enum");
		ui.activate("array");
		ui.activate("add");
		ui.activate("0");
		await ui.fill("text", "approved");
		for (let i = 0; i < 5; i++) ui.back();
		expect(ui.position().draft.output).toMatchObject({ enum: ["approved"] });
	});

	test("an output schema pasted as JSON replaces the structured schema", async () => {
		const ui = setup();
		ui.activate("output");
		await ui.fill("json", '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}');
		expect(ui.position().draft.output).toEqual({
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
		});
	});

	test("builds JTD optional and required integer fields with metadata descriptions", async () => {
		const ui = setup();
		ui.activate("output");
		ui.activate("enable");
		ui.activate("format");
		await ui.fill("add-field", "count");
		ui.activate("property:count");
		ui.activate("required");
		ui.activate("type");
		ui.activate("uint32");
		await ui.fill("description", "Item count");
		ui.back();
		ui.back();
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves[0]?.draft.output).toEqual({
			properties: { count: { type: "uint32", metadata: { description: "Item count" } } },
			optionalProperties: {},
		});
	});

	test("raw file editing updates rich fields and preserves unrelated schema keywords", async () => {
		const ui = setup();
		const output = {
			type: "object",
			additionalProperties: false,
			properties: {
				items: {
					type: "array",
					items: {
						anyOf: [
							{ type: "string", minLength: 2 },
							{ type: "number", minimum: 0 },
						],
					},
				},
			},
			required: ["items"],
			$defs: { label: { type: "string", enum: ["x", "y"] } },
		};
		await ui.fill(
			"raw",
			serializeAgentDefinitionDocument({
				name: "raw-agent",
				description: "Raw edited",
				systemPrompt: "New instructions",
				tools: ["read"],
				model: ["@task", "@smol"],
				output,
			}),
		);
		expect(ui.position().draft).toMatchObject({
			name: "raw-agent",
			tools: ["read"],
			model: ["@task", "@smol"],
			output,
		});
		ui.activate("tools");
		ui.activate("item:bash");
		ui.back();
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves[0]?.draft).toMatchObject({ name: "raw-agent", tools: ["read", "bash"], output });
	});

	test("named advisors carry their source scope; a private advisor exposes every configurable field", async () => {
		const ui = setup();
		ui.activate("advisor");
		ui.activate("named");
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(ui.rows()[0]).toMatchObject({ label: "velvet", detail: "project-omp · @advisor" });
		ui.activate(ui.rows()[0]!.id);
		expect(ui.position().draft.advisor).toEqual({ ref: "velvet", scope: "project-omp" });
		ui.activate("advisor");
		ui.activate("private");
		expect(ui.rows().map(row => row.id)).toEqual(
			expect.arrayContaining([
				"name",
				"model",
				"instructions",
				"systemPrompt",
				"enabled",
				"includeThinking",
				"maxNotesPerUpdate",
				"reviewMode",
				"reviewInterval",
				"syncBacklog",
				"scope",
				"tools",
				"delivery:nit",
				"delivery:concern",
				"delivery:blocker",
			]),
		);
		await ui.fill("instructions", "Private instructions");
		ui.activate("delivery:concern");
		ui.activate("on-yield");
		expect(ui.position().draft.advisor).toMatchObject({
			inline: { instructions: "Private instructions", delivery: { concern: "on-yield" } },
		});
		ui.back();
		ui.back();
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves[0]?.draft.advisor).toMatchObject({
			inline: { instructions: "Private instructions", delivery: { concern: "on-yield" } },
		});
	});

	test("R adds a comment to field generation, retains the conversation, and never claims text field keys", async () => {
		const ui = setup();
		ui.select("name");
		ui.press("R");
		expect(ui.requests).toHaveLength(0);
		ui.press(ENTER, "Make the name specific", SAVE_BRIEF, ENTER);
		await Bun.sleep(0);
		expect(ui.requests[0]).toMatchObject({
			target: "name",
			comment: "Make the name specific",
			definition: { name: "draft", description: "A draft" },
			authorTarget: { kind: "role" },
		});
		expect(ui.handle.selected()).toBe("name");
		ui.select("description");
		ui.layer.handleInput("r");
		await Bun.sleep(0);
		expect(ui.requests[1]).toMatchObject({ target: "description", conversationId: "retained" });
		ui.activate("description");
		ui.layer.handleInput("r");
		ui.layer.handleInput("R");
		expect(ui.requests).toHaveLength(2);
		ui.back(); // leaves the text field
		ui.back(); // generated changes are unsaved: the leave guard asks
		expect(ui.closed()).toBe(false);
		ui.activate("discard");
		expect(ui.closed()).toBe(true);
	});

	test("a field's own screens regenerate that field", async () => {
		const ui = setup();
		ui.activate("output");
		ui.activate("enable");
		ui.activate("keywords");
		await ui.fill("add", "enum");
		ui.activate("enum");
		ui.activate("array");
		ui.activate("add");
		ui.activate("0");
		ui.select("text");
		ui.layer.handleInput("r");
		await Bun.sleep(0);
		expect(ui.requests[0]?.target).toBe("output");
		ui.activate("advisor");
		ui.activate("private");
		ui.activate("reviewMode");
		ui.select("turn");
		ui.press("\x12"); // Ctrl-R opens the author panel for this field.
		ui.press(ENTER, "Review once per turn", SAVE_BRIEF, ENTER);
		await Bun.sleep(0);
		expect(ui.requests[1]).toMatchObject({
			target: "advisor",
			comment: "Review once per turn",
			conversationId: "retained",
		});
	});

	test("generate from existing sends selected definitions and preset fields", async () => {
		const ui = setup({ name: "preset", description: "", systemPrompt: "", blocking: false, tools: [] });
		ui.activate("generate");
		ui.activate("sources");
		await Bun.sleep(0);
		ui.activate("base:0");
		ui.back();
		ui.activate("run"); // no extra comment
		await Bun.sleep(0);
		expect(ui.requests[0]).toMatchObject({
			target: "all",
			definition: { name: "preset", blocking: false, tools: [] },
			baseDefinitions: [{ name: "base", systemPrompt: "Base instructions" }],
			authorTarget: { kind: "role" },
		});
		expect(ui.requests[0]?.comment).toBeUndefined();
		expect(ui.handle.selected()).toBe("generate");
	});

	test("generation can combine an existing agent, other sources, and free text without choosing a model", async () => {
		const sources = [
			{ kind: "advisor", name: "base", content: "Review correctness." },
			{ kind: "prompt", name: "example", description: "An example", content: "Show your work." },
			{ kind: "agent", name: "shadow", content: "Full scoped definition." },
			{ kind: "skill", name: "unused", content: "Do not select." },
		];
		const ui = setup(undefined, {
			listGenerationSources: async () => sources,
			existing: [
				{ name: "base", description: "A base", systemPrompt: "Base instructions" },
				{ name: "shadow", description: "Duplicate", systemPrompt: "Fallback" },
			],
		});
		ui.activate("generate");
		ui.activate("sources");
		await Bun.sleep(0);
		const screen = ui.screen();
		for (const label of ["agent: base", "advisor: base", "prompt: example", "agent: shadow", "skill: unused"])
			expect(screen).toContain(label);
		expect(screen.split("agent: shadow")).toHaveLength(2);
		expect(screen).not.toContain("Choose a model");
		for (const id of ["base:0", "source:0", "source:1", "source:2", "source:3", "source:3"]) ui.activate(id);
		ui.back();
		ui.activate("brief");
		ui.layer.term.paste("Combine the agent and the examples.");
		ui.press(SAVE_BRIEF, ENTER);
		await Bun.sleep(0);
		expect(ui.requests).toHaveLength(1);
		expect(ui.requests[0]).toMatchObject({
			target: "all",
			comment: "Combine the agent and the examples.",
			baseDefinitions: [{ name: "base" }],
			sources: sources.slice(0, 3),
			authorTarget: { kind: "role" },
		});
	});

	test("Esc backs out of field dialogs and nested pages, then prompts before closing a dirty draft", () => {
		const ui = setup();
		const rowIds = () => ui.rows().map(row => row.id);
		const fields = rowIds();
		const title = () => {
			const node = ui.picker();
			return node.title?.split(" · ")[0];
		};

		ui.activate("description");
		expect(ui.screen()).toContain("Enter applies");
		ui.back();
		expect(ui.closed()).toBe(false);
		expect(rowIds()).toEqual(fields);

		ui.activate("output");
		ui.activate("enable");
		ui.activate("items");
		expect(title()).toBe("Array items");
		ui.back();
		expect(ui.closed()).toBe(false);
		expect(title()).toBe("Structured output");
		expect(rowIds()).toContain("enable");
		ui.back();
		expect(ui.closed()).toBe(false);
		expect(rowIds()).toEqual(fields);

		ui.activate("advisor");
		expect(title()).toBe("Advisor");
		ui.activate("private");
		expect(title()).toBe("Private advisor — saved in this definition only");
		ui.back();
		expect(ui.closed()).toBe(false);
		expect(title()).toBe("Advisor");
		expect(rowIds()).toContain("private");
		ui.back();
		expect(ui.closed()).toBe(false);
		expect(rowIds()).toEqual(fields);

		ui.back();
		expect(ui.closed()).toBe(false);
		expect(title()).toBe("Unsaved changes");
		expect(ui.rows().map(row => row.label)).toEqual(["Keep editing", "Save and close", "Discard changes"]);
	});

	test("cancelling a run returns to the panel, then Esc to the field, without applying the late result", async () => {
		const pending = Promise.withResolvers<{ fields: Partial<AgentDefinitionDraft> }>();
		const ui = setup(undefined, { generate: () => pending.promise });
		ui.select("name");
		ui.press("r");
		expect(ui.handle.blocksHistory()).toBe(true);
		ui.press("\x03");
		expect(ui.requests).toHaveLength(0);
		expect(ui.screen()).toContain("Generate with");
		expect(ui.handle.blocksHistory()).toBe(true);
		ui.back();
		expect(ui.handle.blocksHistory()).toBe(false);
		expect(ui.handle.selected()).toBe("name");
		pending.resolve({ fields: { name: "late-write" } });
		await Bun.sleep(0);
		expect(ui.position().draft.name).toBe("draft");
		ui.back();
		expect(ui.closed()).toBe(true);
	});

	test("a one-run override reaches the Agent API intact and the generated patch stays unsaved in its scope", async () => {
		const ui = setup();
		ui.memory.remember("agent", ONCE);
		ui.activate("scope"); // manual edits before generation still retarget the save
		ui.activate("scope"); // project → session → user
		expect(ui.position()).toMatchObject({ scope: "user" });
		ui.select("description");
		ui.press("R");
		ui.activate("last");
		expect(ui.screen()).toContain("example/alternate");
		expect(ui.picker().items?.find(r => r.id === "run")?.detail).toContain("high");
		expect(ui.requests).toHaveLength(0);
		ui.activate("run");
		await Bun.sleep(0);
		expect(ui.requests[0]).toMatchObject({ target: "description", authorTarget: ONCE });
		expect(ui.position().draft.description).toBe("Generated description");
		expect(ui.saves).toEqual([]);
		expect(ui.dirty()).toBe(true);
		expect(ui.handle.blocksHistory()).toBe(true);
		expect(ui.position()).toMatchObject({ scope: "user" });
		ui.activate("scope");
		expect(ui.position()).toMatchObject({ scope: "user" });
		expect(ui.rows().find(row => row.id === "scope")?.disabled).toBeTruthy();
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves).toMatchObject([{ scope: "user", draft: { description: "Generated description" } }]);
	});

	test("root and docked events cannot act behind a mounted author panel", () => {
		const ui = setup();
		ui.select("description");
		ui.press("R");
		ui.activate("save");
		ui.send({ type: "action", key: "", act: "generate", mods: [] });
		expect(ui.saves).toEqual([]);
		expect(ui.requests).toEqual([]);
		expect(ui.handle.blocksHistory()).toBe(true);
	});

	test("without author deps the editor offers no generation path and never opens a model picker", () => {
		const ui = setup(undefined, { author: undefined });
		expect(ui.rows().map(row => row.id)).not.toEqual(expect.arrayContaining(["generate", "generate"]));
		const root = ui.picker();
		expect(root.actions?.map(action => action.id)).not.toEqual(expect.arrayContaining(["generate", "comment"]));
		ui.select("name");
		ui.press("r", "R", "\x12");
		expect(ui.requests).toEqual([]);
		expect(ui.handle.blocksHistory()).toBe(false);
		expect(ui.screen()).not.toContain("Choose a model");
	});

	test("save as copy writes a new definition under a new name", async () => {
		const ui = setup(undefined, { definitionPath: "/project/draft.md" });
		ui.activate("clone");
		ui.layer.handleInput("\r");
		ui.activate("confirm");
		await Bun.sleep(0);
		expect(ui.saves[0]).toMatchObject({ draft: { name: "draft-copy" }, asCopy: true });
		expect(ui.closed()).toBe(true);
	});

	test("a same-scope clone only avoids names that scope owns", async () => {
		const existing = [
			{ name: "draft-copy", description: "", systemPrompt: "", scope: "project" as const },
			{ name: "draft-copy-2", description: "", systemPrompt: "" },
		];
		const intoProject = setup(undefined, { existing, definitionPath: "/project/draft.md" });
		intoProject.activate("clone");
		intoProject.layer.handleInput("\r");
		intoProject.activate("confirm");
		await Bun.sleep(0);
		expect(intoProject.saves).toMatchObject([{ scope: "project", draft: { name: "draft-copy-2" }, asCopy: true }]);
	});

	test("an unavailable Session is skipped as a destination, explained, and refused even by stale intents", async () => {
		const reason = "Session agent definitions are unavailable.";
		const ui = setup(undefined, { sessionUnavailableReason: () => reason }, "session");
		expect(ui.screen()).toContain(reason);
		expect(ui.rows().find(row => row.id === "save")?.disabled).toBeTruthy();
		expect(ui.rows().find(row => row.id === "clone")?.disabled).toBeTruthy();
		ui.layer.handleInput("c");
		ui.activate("save");
		await Bun.sleep(0);
		expect(ui.saves).toEqual([]);
		expect(ui.closed()).toBe(false);
	});

	test("the picker leaves unavailable Session visible and rejects stale save intents", async () => {
		const writes: string[] = [];
		let unavailable = false;
		const ui = setup(undefined, {
			copy: {
				source: "project",
				save: async scope => {
					writes.push(scope);
					return () => {};
				},
			},
			sessionUnavailableReason: () => (unavailable ? "No session directory" : undefined),
		});
		ui.layer.handleInput("c");
		expect(ui.rows().map(row => row.id)).toEqual(["user", "session"]);
		unavailable = true;
		ui.activate("session");
		await setImmediate();
		expect(ui.screen()).toContain("No session directory");
		expect(writes).toEqual([]);
		ui.layer.handleInput("\x1b");
		ui.activate("copy");
		expect(ui.rows().find(row => row.id === "session")?.disabled).toBeTruthy();
	});

	test("delete asks for confirmation before removing the file", async () => {
		let removed = 0;
		const ui = setup(undefined, {
			remove: async () => {
				removed++;
			},
		});
		ui.activate("delete");
		ui.activate("back");
		expect(removed).toBe(0);
		ui.activate("delete");
		ui.activate("confirm");
		await Bun.sleep(0);
		expect(removed).toBe(1);
		expect(ui.closed()).toBe(true);
	});

	test("the preview shows the inspection and marks the field a warning concerns", () => {
		const ui = setup(undefined, {
			inspect: () => ({
				facts: [{ k: "Spawns", v: "any type (default task)" }],
				findings: [{ level: "warn", text: "The task tool without spawns grants everything.", field: "spawns" }],
			}),
		});
		const screen = ui.screen();
		expect(screen).toContain("What the harness will do");
		expect(screen).toContain("any type (default task)");
		expect(screen).toContain("The task tool without spawns grants everything.");
		expect(ui.rows().find(row => row.id === "spawns")?.label).toContain("⚠");
	});
});
