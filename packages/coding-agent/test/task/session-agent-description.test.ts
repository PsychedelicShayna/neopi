import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type AgentDefinition, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const tagged = (name: string, selector: string): AgentDefinition => ({
	name,
	description: `Pinned to ${selector}.`,
	systemPrompt: "You are a task agent.",
	model: [selector],
	source: "bundled",
});

const DISCOVERED: AgentDefinition[] = [{ name: "task", description: "General", systemPrompt: "", source: "bundled" }];

function createSession(
	getSessionAgents: () => AgentDefinition[],
	advertisedSessionAgents?: () => AgentDefinition[],
	cwd = "/tmp/omp-session-agent-description",
) {
	const session = {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents,
		advertisedSessionAgents,
	};
	return session as ToolSession;
}

function createTool(getSessionAgents: () => AgentDefinition[], advertisedSessionAgents?: () => AgentDefinition[]) {
	return TaskTool.create(createSession(getSessionAgents, advertisedSessionAgents));
}

describe("task description session agents", () => {
	beforeEach(() => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: DISCOVERED, projectAgentsDir: null });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lists the frozen surface and stays byte-identical when a later tag lands", async () => {
		const live = [tagged("m1", "b/y")];
		const tool = await createTool(
			() => live,
			() => [tagged("m1", "b/y")],
		);
		expect(tool.description).toContain("`m1`");
		expect(tool.description).toContain("b/y");

		// A mid-session registration only reaches the live set; the description is part of the provider
		// tool prefix, and mutating it would drop the prompt cache for the whole turn.
		const frozen = tool.description;
		live.push(tagged("m2", "c/w"));
		expect(tool.description).toBe(frozen);
	});

	it("advertises a retained model tag without recommending it when all ordinary workers are disabled", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [...DISCOVERED, { ...DISCOVERED[0]!, name: "scout" }],
			projectAgentsDir: null,
		});
		const retained = [tagged("m1", "b/y")];
		const session = createSession(
			() => retained,
			() => retained,
		);
		const tool = await TaskTool.create(session);
		expect(tool.examples).toHaveLength(1);
		cfgTaskDisabledAgents.override(session.settings, ["task", "scout"]);
		expect(tool.description).toContain("`m1`");
		expect(tool.description).toContain("Pinned to b/y.");
		expect(tool.description).toContain("spawn only when user names it");
		expect(tool.examples).toEqual([]);
		expect(tool.examplesForIntent("i")).toEqual([]);
		session.getSessionSpawns = () => "m1";
		expect(tool.examples).toEqual([]);
	});

	it("falls back to the live set when the embedder has no prompt surface", async () => {
		const live: AgentDefinition[] = [];
		const tool = await createTool(() => live);
		expect(tool.description).not.toContain("`m1`");
		live.push(tagged("m1", "b/y"));
		expect(tool.description).toContain("`m1`");
	});

	it("reloads project prompt templates through the description getter without freezing agent data", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: DISCOVERED, projectAgentsDir: null });
		const scratch = path.join(os.homedir(), ".cache", "npi-canary");
		await fs.mkdir(scratch, { recursive: true });
		await using project = await TempDir.create(path.join(scratch, "task-description-prompts-"));
		const tool = await TaskTool.create(createSession(() => [], undefined, project.path()));
		const bundledDescription = tool.description;
		const override = project.join(".omp", "builtin-prompts", "tools", "task.md");

		await Bun.write(override, "Delegates {{len agents}}: {{#each agents}}{{name}}={{blocking}}{{/each}}");
		expect(tool.description).toBe("Delegates 1: task=false");
		await Bun.write(override, "Updated {{#each agents}}{{name}}{{/each}}");
		expect(tool.description).toBe("Updated task");

		await Bun.write(override, "{{#each agents}}unclosed");
		expect(() => tool.description).toThrow();
		await fs.unlink(override);
		expect(tool.description).toBe(bundledDescription);
	});
});
