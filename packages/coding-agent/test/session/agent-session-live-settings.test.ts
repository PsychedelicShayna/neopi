import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession, discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

import {
	cfgIncludeWorkspaceTree,
	cfgOmitThinking,
	cfgPersonality,
	cfgCustomPersonalities,
	cfgTemperature,
	cfgTierOpenai,
	cfgTopP,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTtsrEnabled } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { cfgToolsFormat } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgInterruptMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	deleteCustomPersonality,
	listCustomPersonalities,
	listCustomPersonalitiesForScope,
	saveCustomPersonality,
	selectPersonality,
} from "@oh-my-pi/pi-coding-agent/neopi/personality-settings";
import { cfgSteeringMode } from "@oh-my-pi/pi-coding-agent/modes/settings";

describe("AgentSession live settings", () => {
	const tempDirs: string[] = [];
	it("keeps custom definitions scoped and resolves the higher scope", () => {
		const settings = Settings.isolated();
		saveCustomPersonality(settings, "global", "warm", "global text");
		saveCustomPersonality(settings, "project", "warm", "project text");
		saveCustomPersonality(settings, "session", "warm", "session text");
		expect(listCustomPersonalities(settings)).toEqual([{ name: "warm", prompt: "session text", scope: "session" }]);
		expect(listCustomPersonalitiesForScope(settings, "global")[0]?.prompt).toBe("global text");
		deleteCustomPersonality(settings, "session", "warm");
		expect(listCustomPersonalities(settings)[0]).toEqual({ name: "warm", prompt: "project text", scope: "project" });
		selectPersonality(settings, "session", "warm");
		expect(cfgPersonality.get(settings)).toBe("warm");
		selectPersonality(settings, "global", "friendly");
		expect(cfgPersonality.get(settings)).toBe("warm");
	});
	it("rebuilds the prompt when a custom personality is selected", async () => {
		const settings = Settings.isolated();
		const live = await start(settings);
		session = live;
		cfgCustomPersonalities.set(settings, { warm: "A distinct custom personality" });
		cfgPersonality.set(settings, "warm");
		await Promise.resolve();
		await live.refreshBaseSystemPrompt();
		expect(live.systemPrompt.join("\n")).toContain("A distinct custom personality");
	});

	it("renders a scoped override for a built-in personality before falling back to its preset", async () => {
		const settings = Settings.isolated();
		selectPersonality(settings, "session", "default");
		saveCustomPersonality(settings, "project", "default", "Project-specific communication style");
		saveCustomPersonality(settings, "session", "default", "Session-specific communication style");
		const live = await start(settings);
		expect(live.systemPrompt.join("\n")).toContain("Session-specific communication style");
		expect(live.systemPrompt.join("\n")).not.toContain("Project-specific communication style");
		deleteCustomPersonality(settings, "session", "default");
		await live.refreshBaseSystemPrompt();
		expect(live.baseSystemPrompt.join("\n")).toContain("Project-specific communication style");
		deleteCustomPersonality(settings, "project", "default");
		await live.refreshBaseSystemPrompt();
		expect(live.baseSystemPrompt.join("\n")).not.toContain("Project-specific communication style");
	});

	it("previews a personality without changing the active prompt", async () => {
		const settings = Settings.isolated();
		const live = await start(settings);
		session = live;
		const before = [...live.systemPrompt];
		const preview = await live.previewPersonalityPrompt("A candidate personality");
		expect(preview.join("\n")).toContain("A candidate personality");
		expect(live.systemPrompt).toEqual(before);
		saveCustomPersonality(settings, "session", "candidate", "A candidate personality");
		selectPersonality(settings, "session", "candidate");
		await live.refreshBaseSystemPrompt();
		expect(live.baseSystemPrompt).toEqual(preview);
	});
	let modelRegistry!: ModelRegistry;
	let authDir: string;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		authDir = path.join(os.tmpdir(), `pi-live-settings-auth-${Snowflake.next()}`);
		fs.mkdirSync(authDir, { recursive: true });
		modelRegistry = new ModelRegistry(await discoverAuthStorage(authDir));
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});

	afterAll(() => {
		// The discovered auth DB lives in authDir; Windows cannot delete it while open.
		modelRegistry.authStorage.close();
		removeSyncWithRetries(authDir);
	});

	const start = async (
		settings: Settings,
		extra?: Pick<CreateAgentSessionOptions, "systemPrompt">,
	): Promise<AgentSession> => {
		const cwd = path.join(os.tmpdir(), `pi-live-settings-${Snowflake.next()}`);
		tempDirs.push(cwd);
		fs.mkdirSync(cwd, { recursive: true });
		const created = await createAgentSession({
			cwd,
			agentDir: cwd,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings,
			model: getBundledModel("openai-codex", "gpt-6-luna"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			rules: [],
			workspaceTree: {
				rootPath: cwd,
				rendered: "live-settings-tree-marker/",
				truncated: false,
				totalLines: 1,
				agentsMdFiles: [],
			},
			...extra,
		});
		session = created.session;
		return created.session;
	};

	it("applies settings changed through code to the running agent without a UI", async () => {
		const settings = Settings.isolated();
		const live = await start(settings);

		cfgTemperature.set(settings, 0.2);
		cfgTopP.set(settings, -1);
		cfgSteeringMode.set(settings, "all");
		cfgInterruptMode.set(settings, "wait");
		cfgOmitThinking.set(settings, true);
		cfgTierOpenai.set(settings, "priority");
		await Promise.resolve();

		expect(live.agent.temperature).toBe(0.2);
		expect(live.agent.topP).toBeUndefined();
		expect(live.steeringMode).toBe("all");
		expect(live.interruptMode).toBe("wait");
		expect(live.agent.hideThinkingSummary).toBe(true);
		expect(live.serviceTierByFamily.openai).toBe("priority");
		// Exactly one transcript entry: the watch applies the tier once.
		const tierEntries = live.sessionManager.getBranch().filter(entry => entry.type === "service_tier_change");
		expect(tierEntries).toHaveLength(1);
	});

	it("rebuilds the system prompt when prompt-affecting settings change", async () => {
		const settings = Settings.isolated();
		const live = await start(settings);
		expect(live.systemPrompt.join("\n")).not.toContain("live-settings-tree-marker/");

		cfgIncludeWorkspaceTree.set(settings, true);
		// The watch queues its rebuild on the next microtask; an explicit refresh
		// serializes behind it on the tool-registry mutation queue.
		await Promise.resolve();
		await live.refreshBaseSystemPrompt();
		expect(live.systemPrompt.join("\n")).toContain("live-settings-tree-marker/");

		const beforePersonality = live.systemPrompt.join("\n");
		cfgPersonality.set(settings, "none");
		await Promise.resolve();
		await live.refreshBaseSystemPrompt();
		expect(live.systemPrompt.join("\n")).not.toBe(beforePersonality);
	});

	it("rebuilds the system prompt once for a bulk change across several prompt inputs", async () => {
		const settings = Settings.isolated();
		let builds = 0;
		const live = await start(settings, {
			systemPrompt: defaultPrompt => {
				builds++;
				return defaultPrompt;
			},
		});
		// Let startup-queued rebuilds drain before counting.
		await live.runToolRegistryMutation(async () => {});
		const before = live.systemPrompt.join("\n");
		builds = 0;

		cfgPersonality.set(settings, "none");
		cfgIncludeWorkspaceTree.set(settings, true);
		cfgTtsrEnabled.set(settings, false);
		cfgToolsFormat.set(settings, "glm");
		await Promise.resolve();
		await live.runToolRegistryMutation(async () => {});

		expect(builds).toBe(1);
		expect(live.systemPrompt.join("\n")).not.toBe(before);
		expect(live.systemPrompt.join("\n")).toContain("live-settings-tree-marker/");
	});
});
