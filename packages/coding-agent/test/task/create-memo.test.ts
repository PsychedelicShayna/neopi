import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	refreshAgentDiscovery,
	refreshSessionAgentDiscovery,
	retainAgentDiscovery,
	TaskTool,
} from "@oh-my-pi/pi-coding-agent/task";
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

function createSession(cwd: string, extensions: readonly string[] = [], definitionsDir?: string): ToolSession {
	return {
		cwd,
		getSessionDefinitionsRoot: () => ({ owner: definitionsDir ?? "none", dir: definitionsDir ?? null }),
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
		const releases = [retainAgentDiscovery(first), retainAgentDiscovery(second)];
		try {
			expect((await TaskTool.create(first)).description).toContain("private-scout");
			const other = await TaskTool.create(second);
			expect(other.description).not.toContain("private-scout");
			expect(scannedDirs(spy).sort()).toEqual(["/tmp/omp-memo-a", "/tmp/omp-memo-b", "base"]);

			// A project/user reload from one session rescans the other live session without leaking.
			spy.mockClear();
			await refreshAgentDiscovery(first.cwd, first.effectiveExtensionRoots?.(), "/tmp/omp-memo-a");
			expect(scannedDirs(spy).sort()).toEqual(["/tmp/omp-memo-a", "/tmp/omp-memo-b", "base"]);
			expect(other.description).not.toContain("private-scout");
		} finally {
			for (const release of releases) release();
		}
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
		let definitionsDir = "/tmp/omp-memo-switch-a";
		const session = {
			...createSession("/tmp/omp-memo-switch"),
			getSessionDefinitionsRoot: () => ({ owner: definitionsDir, dir: definitionsDir }),
		} as ToolSession;
		const tool = await TaskTool.create(session);
		expect(tool.description).toContain("alpha-private");

		// Before the destination publishes, the roster shows session-independent agents, never the previous directory's.
		definitionsDir = "/tmp/omp-memo-switch-b";
		expect(tool.description).not.toContain("alpha-private");
		expect(tool.description).toContain("General-purpose task agent");
		await refreshSessionAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.(), definitionsDir);
		expect(tool.description).toContain("beta-private");
		expect(tool.description).not.toContain("alpha-private");

		// Re-entering a directory rescans it: an agent added while it was inactive appears.
		privateAgents.get("/tmp/omp-memo-switch-a")!.push(agent("gamma-private", "Gamma session scout"));
		definitionsDir = "/tmp/omp-memo-switch-a";
		await refreshSessionAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.(), definitionsDir);
		expect(tool.description).toContain("alpha-private");
		expect(tool.description).toContain("gamma-private");
		expect(tool.description).not.toContain("beta-private");
	});

	it("shows the shadowed project definition while a relocated session's scan is pending", async () => {
		const reviewer = (description: string, source: "session" | "project") => ({
			name: "reviewer",
			description,
			systemPrompt: "Review.",
			source,
		});
		const pendingB = Promise.withResolvers<discoveryModule.DiscoveryResult>();
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async (_cwd, _home, _roots, options) => {
			if (options?.sessionDir === "/tmp/omp-memo-move-b") return pendingB.promise;
			return {
				agents: [
					options?.sessionDir === "/tmp/omp-memo-move-a"
						? reviewer("Session reviewer", "session")
						: reviewer("Project reviewer", "project"),
				],
				projectAgentsDir: null,
			};
		});
		let definitionsDir = "/tmp/omp-memo-move-a";
		const session = {
			...createSession("/tmp/omp-memo-move"),
			getSessionDefinitionsRoot: () => ({ owner: "conversation", dir: definitionsDir }),
		} as ToolSession;
		const tool = await TaskTool.create(session);
		expect(tool.description).toContain("Session reviewer");

		definitionsDir = "/tmp/omp-memo-move-b";
		const refresh = refreshSessionAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.(), definitionsDir);
		expect(tool.description).toContain("Project reviewer");
		expect(tool.description).not.toContain("Session reviewer");
		pendingB.resolve({ agents: [reviewer("Moved reviewer", "session")], projectAgentsDir: null });
		await refresh;
		expect(tool.description).toContain("Moved reviewer");
	});

	it("waits for the session-independent snapshot before the tool exists", async () => {
		const pendingBase = Promise.withResolvers<discoveryModule.DiscoveryResult>();
		vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(async (_cwd, _home, _roots, options) =>
			options?.sessionDir ? { agents: TEST_AGENTS, projectAgentsDir: null } : pendingBase.promise,
		);
		let definitionsDir = "/tmp/omp-memo-base-a";
		const session = {
			...createSession("/tmp/omp-memo-base"),
			getSessionDefinitionsRoot: () => ({ owner: "conversation", dir: definitionsDir }),
		} as ToolSession;
		let created = false;
		const creating = TaskTool.create(session).then(tool => {
			created = true;
			return tool;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(created).toBe(false);
		pendingBase.resolve({ agents: REFRESHED_AGENTS, projectAgentsDir: null });
		const tool = await creating;
		// A relocation right after creation still has a roster to show.
		definitionsDir = "/tmp/omp-memo-base-b";
		expect(tool.description).toContain("Refreshed task agent");
	});

	it("rescans only keys live sessions resolve, and forgets released sessions", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockImplementation(async () => ({ agents: TEST_AGENTS, projectAgentsDir: null }));
		const cwd = "/tmp/omp-memo-prune";
		const other = createSession(cwd, [], "/tmp/omp-memo-prune-a");
		let foregroundDir = "/tmp/omp-memo-prune-b";
		const foreground = {
			...createSession(cwd),
			getSessionDefinitionsRoot: () => ({ owner: foregroundDir, dir: foregroundDir }),
		} as ToolSession;
		const releaseOther = retainAgentDiscovery(other);
		const releaseForeground = retainAgentDiscovery(foreground);
		try {
			await TaskTool.create(other);
			await TaskTool.create(foreground);
			for (const dir of ["/tmp/omp-memo-prune-c", "/tmp/omp-memo-prune-d"]) {
				foregroundDir = dir;
				await refreshSessionAgentDiscovery(cwd, foreground.effectiveExtensionRoots?.(), dir);
			}

			spy.mockClear();
			await refreshAgentDiscovery(cwd, foreground.effectiveExtensionRoots?.(), foregroundDir);
			expect(scannedDirs(spy).sort()).toEqual(["/tmp/omp-memo-prune-a", "/tmp/omp-memo-prune-d", "base"]);

			// Releasing a session drops its keys at once, without waiting for another refresh.
			releaseOther();
			spy.mockClear();
			await TaskTool.create(other);
			expect(scannedDirs(spy)).toEqual(["/tmp/omp-memo-prune-a"]);
			spy.mockClear();
			await refreshAgentDiscovery(cwd, foreground.effectiveExtensionRoots?.(), foregroundDir);
			expect(scannedDirs(spy).sort()).toEqual(["/tmp/omp-memo-prune-d", "base"]);
		} finally {
			releaseOther();
			releaseForeground();
		}
	});
});

function scannedDirs(spy: { mock: { calls: unknown[][] } }): string[] {
	return spy.mock.calls.map(call => (call[3] as { sessionDir?: string } | undefined)?.sessionDir ?? "base");
}
