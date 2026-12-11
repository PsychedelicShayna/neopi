import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { refreshAgentDiscovery, refreshSessionAgentDiscovery, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";

const TEST_AGENTS = [
	{
		name: "task",
		description: "General-purpose task agent",
		systemPrompt: "You are a task agent.",
		source: "bundled" as const,
	},
];

const REFRESHED_AGENTS = [
	{
		name: "task",
		description: "Refreshed task agent",
		systemPrompt: "You are the refreshed task agent.",
		source: "bundled" as const,
	},
];

function createSession(cwd: string, extensions: readonly string[] = [], artifactsDir?: string): ToolSession {
	return {
		cwd,
		getArtifactsDir: () => artifactsDir ?? null,
		hasUI: false,
		settings: Settings.isolated({ extensions: [...extensions] }),
		effectiveExtensionRoots: () => ({
			explicit: [],
			mode: "merge",
			configured: [...extensions],
			configuredLevel: "user",
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	} as unknown as ToolSession;
}

describe("TaskTool.create discovery memo", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reuses one discovery scan across repeated creations with the same cwd", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValue({ agents: TEST_AGENTS, projectAgentsDir: null });

		const first = await TaskTool.create(createSession("/tmp"));
		const second = await TaskTool.create(createSession("/tmp"));

		expect(spy).toHaveBeenCalledTimes(1);
		expect(first.description).toBe(second.description);
	});

	it("rescans for a different cwd", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValue({ agents: TEST_AGENTS, projectAgentsDir: null });

		await TaskTool.create(createSession("/tmp"));
		await TaskTool.create(createSession("/tmp/omp-memo-other"));

		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("isolates sessions sharing a cwd when effective extensions differ", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValueOnce({ agents: TEST_AGENTS, projectAgentsDir: null })
			.mockResolvedValueOnce({ agents: REFRESHED_AGENTS, projectAgentsDir: null });

		const first = await TaskTool.create(createSession("/tmp/omp-memo-shared", ["/extensions/first"]));
		const second = await TaskTool.create(createSession("/tmp/omp-memo-shared", ["/extensions/second"]));

		expect(spy).toHaveBeenCalledTimes(2);
		expect(first.description).toContain("General-purpose task agent");
		expect(second.description).toContain("Refreshed task agent");
	});

	it("does not cache a rejected discovery", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValue({ agents: TEST_AGENTS, projectAgentsDir: null });

		await expect(TaskTool.create(createSession("/tmp"))).rejects.toThrow("boom");
		const tool = await TaskTool.create(createSession("/tmp"));

		expect(tool.description).toContain("task");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("reflects a runtime settings override through the live provider (no stale snapshot)", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValueOnce({ agents: TEST_AGENTS, projectAgentsDir: null })
			.mockResolvedValueOnce({ agents: REFRESHED_AGENTS, projectAgentsDir: null });
		const settings = Settings.isolated({ extensions: [] });
		const session = {
			cwd: "/tmp/omp-memo-live",
			hasUI: false,
			settings,
			// Provider reads settings live — a stored snapshot would freeze the key.
			effectiveExtensionRoots: () => ({
				explicit: [],
				mode: "merge" as const,
				configured: cfgExtensions.get(settings) ?? [],
				configuredLevel: "user" as const,
			}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession;

		const before = await TaskTool.create(session);
		expect(before.description).toContain("General-purpose task agent");

		cfgExtensions.override(settings, ["/extensions/live"]);
		const after = await TaskTool.create(session);
		expect(after.description).toContain("Refreshed task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("publishes refreshed definitions to existing and future tools", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockResolvedValueOnce({ agents: TEST_AGENTS, projectAgentsDir: null })
			.mockResolvedValueOnce({ agents: REFRESHED_AGENTS, projectAgentsDir: null });
		const session = createSession("/tmp/omp-memo-refresh");
		const existing = await TaskTool.create(session);

		expect(existing.description).toContain("General-purpose task agent");
		await refreshAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.());

		expect(existing.description).toContain("Refreshed task agent");
		expect(existing.description).not.toContain("General-purpose task agent");
		const future = await TaskTool.create(session);
		expect(future.description).toContain("Refreshed task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("keeps one session's private agents out of another session sharing the cwd", async () => {
		const privateAgent = {
			name: "private-scout",
			description: "Session-only scout",
			systemPrompt: "Scout privately.",
			source: "session" as const,
		};
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockImplementation(async (_cwd, _home, _roots, options) => ({
				agents: options?.sessionDir === "/tmp/omp-memo-a" ? [privateAgent, ...TEST_AGENTS] : TEST_AGENTS,
				projectAgentsDir: null,
			}));
		const first = createSession("/tmp/omp-memo-sessions", [], "/tmp/omp-memo-a");
		const second = createSession("/tmp/omp-memo-sessions", [], "/tmp/omp-memo-b");

		expect((await TaskTool.create(first)).description).toContain("private-scout");
		const other = await TaskTool.create(second);
		expect(other.description).not.toContain("private-scout");
		expect(spy).toHaveBeenCalledTimes(2);

		// A project/user reload from one session rescans the other without leaking.
		await refreshAgentDiscovery(first.cwd, first.effectiveExtensionRoots?.(), "/tmp/omp-memo-a");
		expect(spy).toHaveBeenCalledTimes(4);
		expect(other.description).not.toContain("private-scout");
	});

	it("advertises only the current session directory's agents from one retained tool", async () => {
		const agent = (name: string, description: string) => ({
			name,
			description,
			systemPrompt: `Act as ${name}.`,
			source: "session" as const,
		});
		const privateAgents = new Map([
			["/tmp/omp-memo-switch-a", [agent("alpha-private", "Alpha session scout")]],
			["/tmp/omp-memo-switch-b", [agent("beta-private", "Beta session scout")]],
		]);
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async (_cwd, _home, _roots, options) => ({
			agents: [...(privateAgents.get(options?.sessionDir ?? "") ?? []), ...TEST_AGENTS],
			projectAgentsDir: null,
		}));
		let artifactsDir = "/tmp/omp-memo-switch-a";
		const session = {
			...createSession("/tmp/omp-memo-switch"),
			getArtifactsDir: () => artifactsDir,
		} as ToolSession;
		const tool = await TaskTool.create(session);
		expect(tool.description).toContain("alpha-private");

		// Before the destination publishes, the roster never falls back to the previous directory's agents.
		artifactsDir = "/tmp/omp-memo-switch-b";
		expect(tool.description).not.toContain("alpha-private");
		await refreshSessionAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.(), artifactsDir);
		expect(tool.description).toContain("beta-private");
		expect(tool.description).not.toContain("alpha-private");

		// Re-entering a directory rescans it: an agent added while it was inactive appears.
		privateAgents.get("/tmp/omp-memo-switch-a")!.push(agent("gamma-private", "Gamma session scout"));
		artifactsDir = "/tmp/omp-memo-switch-a";
		await refreshSessionAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.(), artifactsDir);
		expect(tool.description).toContain("alpha-private");
		expect(tool.description).toContain("gamma-private");
		expect(tool.description).not.toContain("beta-private");
	});
});
