import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as capabilities from "@oh-my-pi/pi-coding-agent/capability";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as repoContext from "@oh-my-pi/pi-coding-agent/utils/active-repo-context";
import type { WorkspaceTree } from "@oh-my-pi/pi-coding-agent/workspace-tree";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs/promises";
import { cfgTaskSteps } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import * as taskDiscovery from "@oh-my-pi/pi-coding-agent/task";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

function buildLocalModel(api: string): Model<Api> {
	return buildModel({
		id: "context-reload-model",
		name: "Context Reload Model",
		api,
		provider: "managed-primary",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
}

interface ReloadSession {
	session: AgentSession;
	close(): Promise<void>;
}

interface ReloadSessionOptions {
	settings?: Readonly<Record<string, unknown>>;
	sessionManager?: SessionManager;
	workspaceTree?: WorkspaceTree;
}

/** Session whose prompt inputs are discovered from `cwd` on disk. */
async function openReloadSession(
	tempDir: TempDir,
	cwd: string,
	options: ReloadSessionOptions = {},
): Promise<ReloadSession> {
	const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
	authStorage.keys.setRuntime("managed-primary", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
	const { session } = await createAgentSession({
		cwd,
		agentDir: tempDir.path(),
		sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
		authStorage,
		modelRegistry,
		settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
		workspaceTree: options.workspaceTree,
		model: buildLocalModel(`context-reload-${Bun.nanoseconds().toString(36)}`),
		disableExtensionDiscovery: true,
		skills: [],
		// contextFiles intentionally omitted so discovery runs against disk.
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	return {
		session,
		async close() {
			await session.dispose();
			authStorage.close();
		},
	};
}


const promptText = (session: AgentSession) => session.systemPrompt.join("\n");

/** Edits AGENTS.md, runs `reset`, and expects both the prompt and its attribution to show the new file. */
async function expectContextReload(reset: (session: AgentSession) => Promise<unknown>): Promise<void> {
	await using kit = new LeanSessionKit("pi-context-reload-", { keys: ["openai"] });
	await Bun.write(kit.dir.join("AGENTS.md"), "ORIGINAL_RULES");
	// `contextFiles` unset so discovery runs against disk.
	const session = await kit.start({ contextFiles: undefined });
	const instructionText = () =>
		buildSessionContextView(session)
			.categories.find(category => category.id === "instruction-files")!
			.entries.map(entry => entry.text)
			.join("\n");
	await session.proposeHeadRefresh();
	expect(promptText(session)).toContain("ORIGINAL_RULES");
	expect(instructionText()).toContain("ORIGINAL_RULES");

	await Bun.write(kit.dir.join("AGENTS.md"), "UPDATED_RULES");
	expect(await reset(session)).toBeTruthy();
	for (const text of [promptText(session), instructionText()]) {
		expect(text).toContain("UPDATED_RULES");
		expect(text).not.toContain("ORIGINAL_RULES");
	}
}

describe("AgentSession context-file reload on session reset", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("re-reads AGENTS.md on resetSessionContext() after a failed discovery left the prompt untouched", async () => {
		await expectContextReload(async session => {
			const previousPrompt = [...session.systemPrompt];
			const loadCapability = capabilities.loadCapability;
			const discovery = vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
				if (id === "rules") throw new Error("Rule discovery failed");
				return await loadCapability(id, options);
			});
			await expect(session.proposeHeadRefresh()).rejects.toThrow("Rule discovery failed");
			expect(session.systemPrompt).toEqual(previousPrompt);
			discovery.mockRestore();
			return await session.resetSessionContext();
		});
	});

	it("re-reads AGENTS.md on newSession(), starting rule discovery before the repository lookup settles", async () => {
		await expectContextReload(async session => {
			let rulesStarted = false;
			const observedAtRepoCompletion: boolean[] = [];
			const loadCapability = capabilities.loadCapability;
			vi.spyOn(repoContext, "resolveActiveRepoContext").mockImplementation(async () => {
				// One microtask, not a wall-clock delay: independent discovery must already have started.
				await Promise.resolve();
				observedAtRepoCompletion.push(rulesStarted);
				return null;
			});
			vi.spyOn(capabilities, "loadCapability").mockImplementation(async (id, options) => {
				if (id === "rules") rulesStarted = true;
				return await loadCapability(id, options);
			});
			const reset = await session.newSession();
			expect(observedAtRepoCompletion[0]).toBe(true);
			return reset;
		});
	});

	// A repository lookup that never settles is a cwd beside a dead network mount. Costs one
	// startup deadline (5 s): the deadline is a constant inside createAgentSession.
	it("starts without a repo context when the repository lookup never settles, and newSession() does not retry it", async () => {
		const lookup = vi
			.spyOn(repoContext, "resolveActiveRepoContext")
			.mockImplementation(() => new Promise<never>(() => {}));
		await using kit = new LeanSessionKit("@pi-dead-mount-", { keys: ["openai"] });
		const session = await kit.start({ contextFiles: undefined });
		expect(lookup).toHaveBeenCalledTimes(1);
		const started = performance.now();
		expect(await session.newSession()).toBe(true);
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(lookup).toHaveBeenCalledTimes(1);
	}, 20_000);
});

describe("task agent roster across session transitions", () => {
	async function prepareTaskRoster(tempDir: TempDir) {
		const cwd = tempDir.join("project");
		await fs.mkdir(cwd);
		const manager = SessionManager.create(cwd, tempDir.join("sessions"));
		manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		await manager.ensureOnDisk();
		await manager.flush();
		const file = manager.getSessionFile();
		const artifacts = manager.getArtifactsDir();
		if (!file || !artifacts) throw new Error("Expected a durable session");
		await Bun.write(
			path.join(artifacts, "agents", "startup-private.md"),
			"---\nname: startup-private\ndescription: Private startup scout.\n---\nScout for startup.",
		);
		return { cwd, manager, file };
	}

	it("inlines the discovered task roster in the first system prompt", async () => {
		using tempDir = TempDir.createSync("@pi-task-roster-");
		const { cwd, manager } = await prepareTaskRoster(tempDir);
		const { session, close } = await openReloadSession(tempDir, cwd, {
			sessionManager: manager,
			settings: { inlineToolDescriptors: true },
		});
		try {
			expect(session.systemPrompt.join("\n")).toContain("startup-private");
		} finally {
			await close();
		}
	});

	it("rebuilds the inline task example when sequential steps are enabled", async () => {
		using tempDir = TempDir.createSync("@pi-task-steps-");
		const { session, close } = await openReloadSession(tempDir, tempDir.path(), {
			settings: { inlineToolDescriptors: true, "task.steps": false },
		});
		try {
			const single = "Locate the parser entry point and cite its callers.";
			expect(session.systemPrompt.join("\n")).toContain(single);
			cfgTaskSteps.override(session.settings, true);
			await Promise.resolve();
			await session.runToolRegistryMutation(async () => undefined);
			const prompt = session.systemPrompt.join("\n");
			expect(prompt).not.toContain(single);
			expect(prompt).toContain("Cite its callers with file and line.");
			cfgTaskDisabledAgents.override(session.settings, ["scout", "task"]);
			await Promise.resolve();
			await session.runToolRegistryMutation(async () => undefined);
			expect(session.systemPrompt.join("\n")).toContain("default is unavailable");
		} finally {
			await close();
		}
	});

	it("refreshes the retained task roster after the transcript automatically relocates", async () => {
		using tempDir = TempDir.createSync("@pi-task-roster-");
		const { cwd, manager, file } = await prepareTaskRoster(tempDir);
		const { session, close } = await openReloadSession(tempDir, cwd, { sessionManager: manager });
		try {
			const task = session.getToolByName("task");
			if (!task) throw new Error("Expected the task tool");
			expect(task.description).toContain("startup-private");
			const refreshed = Promise.withResolvers<void>();
			const refresh = taskDiscovery.refreshSessionAgentDiscovery;
			vi.spyOn(taskDiscovery, "refreshSessionAgentDiscovery").mockImplementation(async (...args) => {
				try {
					await refresh(...args);
					refreshed.resolve();
				} catch (error) {
					refreshed.reject(error);
					throw error;
				}
			});

			const replacement = SessionManager.create(cwd, tempDir.join("sessions"));
			replacement.appendMessage({ role: "user", content: "replacement", timestamp: 2 });
			await replacement.ensureOnDisk();
			const replacementFile = replacement.getSessionFile();
			await replacement.close();
			if (!replacementFile) throw new Error("Expected a replacement transcript");
			await fs.rename(replacementFile, file);
			await manager.rewriteEntries();
			expect(manager.getSessionFile()).not.toBe(file);
			await refreshed.promise;
			expect(session.getToolByName("task")).toBe(task);
			expect(task.description).toContain("startup-private");
		} finally {
			await close();
		}
	});

	it("advertises the destination session's private agents from the retained task tool", async () => {
		using tempDir = TempDir.createSync("@pi-task-roster-");
		const cwd = tempDir.join("project");
		await fs.mkdir(cwd);
		const { session, close } = await openReloadSession(tempDir, cwd, {
			sessionManager: SessionManager.create(cwd, tempDir.join("sessions")),
		});
		const writePrivateAgent = (artifactsDir: string, name: string) =>
			Bun.write(
				path.join(artifactsDir, "agents", `${name}.md`),
				`---\nname: ${name}\ndescription: ${name} session scout.\n---\nScout for ${name}.`,
			);
		try {
			const task = session.getToolByName("task");
			if (!task) throw new Error("Expected the task tool");
			const originalDir = session.sessionManager.getArtifactsDir();
			if (!originalDir) throw new Error("Expected an artifacts directory");
			await writePrivateAgent(originalDir, "alpha-private");

			const earlier = SessionManager.create(cwd, tempDir.join("sessions"));
			earlier.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
			await earlier.ensureOnDisk();
			await earlier.flush();
			const earlierFile = earlier.getSessionFile();
			const earlierDir = earlier.getArtifactsDir();
			await earlier.close();
			if (!earlierFile || !earlierDir) throw new Error("Expected the earlier session to be on disk");
			await writePrivateAgent(earlierDir, "beta-private");

			expect(await session.switchSession(earlierFile)).toBe(true);
			expect(session.getToolByName("task")).toBe(task);
			expect(task.description).toContain("beta-private");
			expect(task.description).not.toContain("alpha-private");

			expect(await session.newSession()).toBe(true);
			expect(task.description).not.toContain("beta-private");

			// Re-entry rescans: an agent added while the session was inactive is advertised.
			await writePrivateAgent(earlierDir, "gamma-private");
			expect(await session.switchSession(earlierFile)).toBe(true);
			expect(task.description).toContain("beta-private");
			expect(task.description).toContain("gamma-private");
		} finally {
			await close();
		}
	});
});

describe("workspace tree in the system prompt", () => {
	async function withTreeSession(
		run: (session: AgentSession, kit: LeanSessionKit) => Promise<void>,
		options: { persisted?: boolean; workspaceTree?: WorkspaceTree } = {},
	): Promise<void> {
		await using kit = new LeanSessionKit("pi-workspace-tree-", { keys: ["openai"] });
		const cwd = kit.dir.join("project");
		await Bun.write(path.join(cwd, "original_entry.txt"), "x");
		const session = await kit.start({
			cwd,
			contextFiles: undefined,
			settings: Settings.isolated({ includeWorkspaceTree: true }),
			sessionManager: options.persisted ? SessionManager.create(cwd, kit.dir.join("sessions")) : undefined,
			workspaceTree: options.workspaceTree,
		});
		expect(promptText(session)).toContain(options.workspaceTree ? "supplied_entry.txt" : "original_entry.txt");
		await run(session, kit);
	}

	it("rescans for a new session but keeps each resumed or reloaded conversation on its own tree", async () => {
		await withTreeSession(
			async (session, kit) => {
				const earlier = SessionManager.create(session.sessionManager.getCwd(), kit.dir.join("sessions"));
				earlier.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
				await earlier.ensureOnDisk();
				await earlier.flush();
				const earlierFile = earlier.getSessionFile()!;
				await earlier.close();
				await Bun.write(kit.dir.join("project", "checked_out_entry.txt"), "x");

				// The resumed conversation may still be cached under this prefix; so may a reloaded one.
				expect(await session.switchSession(earlierFile)).toBe(true);
				expect(promptText(session)).not.toContain("checked_out_entry.txt");
				const before = [...session.systemPrompt];
				await session.reload();
				expect(session.systemPrompt).toEqual(before);

				expect(await session.newSession()).toBe(true);
				expect(promptText(session)).toContain("checked_out_entry.txt");
				// The earlier conversation was sent the first scan; the new one's rescan must not leak into it.
				expect(await session.switchSession(earlierFile)).toBe(true);
				expect(promptText(session)).not.toContain("checked_out_entry.txt");
			},
			{ persisted: true },
		);
	});

	it("keeps the tree within a transcript and rescans it, with nested AGENTS.md, on reset and cwd moves", async () => {
		await withTreeSession(async (session, kit) => {
			await Bun.write(kit.dir.join("project", "old_pkg", "AGENTS.md"), "old");
			// Same transcript: the cached prefix must stay byte-stable.
			await session.proposeHeadRefresh();
			expect(promptText(session)).not.toContain("old_pkg");
			expect(await session.resetSessionContext()).toBeTruthy();
			expect(promptText(session)).toContain("old_pkg/AGENTS.md");

			await Bun.write(kit.dir.join("moved", "moved_entry.txt"), "x");
			await Bun.write(kit.dir.join("moved", "new_pkg", "AGENTS.md"), "new");
			session.sessionManager.setCwdWithoutRelocation(kit.dir.join("moved"));
			await session.proposeHeadRefresh();
			const prompt = promptText(session);
			expect(prompt).toContain("moved_entry.txt");
			expect(prompt).toContain("new_pkg/AGENTS.md");
			expect(prompt).not.toContain("original_entry.txt");
			expect(prompt).not.toContain("old_pkg/AGENTS.md");
		});
	});

	it("never replaces a caller-supplied tree with a scan", async () => {
		const workspaceTree: WorkspaceTree = {
			rootPath: "/synthetic",
			rendered: ".\n  - supplied_entry.txt",
			truncated: false,
			totalLines: 2,
			agentsMdFiles: [],
		};
		await withTreeSession(
			async (session, kit) => {
				expect(await session.resetSessionContext()).toBeTruthy();
				await Bun.write(kit.dir.join("moved", "moved_entry.txt"), "x");
				session.sessionManager.setCwdWithoutRelocation(kit.dir.join("moved"));
				await session.proposeHeadRefresh();
				expect(promptText(session)).toContain("supplied_entry.txt");
				expect(promptText(session)).not.toContain("moved_entry.txt");
			},
			{ workspaceTree },
		);
	});
});
