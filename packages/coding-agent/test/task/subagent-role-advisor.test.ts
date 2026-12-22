/**
 * Role-assigned advisor sets reach spawned subagents: the child runs its planning
 * role's advisor, switches to its execution role's advisor at the prewalk handoff,
 * keeps it across park/revive, and an explicit "off" vetoes role assignment.
 */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { revivedSubagentActiveRole, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir, setInteractiveHost } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";

const AGENT_ID = "RoleCruiser";
const MOCK_API_SOURCE = "test/subagent-role-advisor";
const PLANNER = "mock-model";
const TARGET = "mock-handoff";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const thinking = { mode: "effort", efforts: [Effort.Medium, Effort.High] } as const;

let savedEnv: Record<string, string | undefined> = {};
let root: string;
let home: string;
let savedInteractiveHost: boolean;

function restoreEnvValue(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedInteractiveHost = setInteractiveHost(false);
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-role-advisor-"));
	home = path.join(root, "home");
	await fs.mkdir(home, { recursive: true });
	restoreEnvValue("HOME", home);
	vi.spyOn(os, "homedir").mockReturnValue(home);
	const agentDir = path.join(home, ".omp", "agent");
	setAgentDir(agentDir);
	// Both advisors are disabled for ordinary sessions; only role sets may select them.
	await Bun.write(
		path.join(agentDir, "WATCHDOG.yml"),
		[
			"advisors:",
			"  - id: plan-advisor-id",
			"    name: Plan Advisor",
			`    model: mock/${PLANNER}`,
			"    instructions: Review the plan.",
			"    scope: subagent",
			"    enabled: false",
			"  - id: impl-advisor-id",
			"    name: Impl Advisor",
			`    model: mock/${PLANNER}`,
			"    instructions: Review the implementation.",
			"    scope: subagent",
			"    enabled: false",
			"",
		].join("\n"),
	);
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_API_SOURCE);
});

afterEach(async () => {
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	setInteractiveHost(savedInteractiveHost);
	await removeWithRetries(root);
});

function advisorStatuses(session: AgentSession): Record<string, string> {
	return Object.fromEntries(session.getAdvisorStatusOverview().advisors.map(a => [a.name, a.status]));
}

async function spawnCruiser(extraSettings: Record<string, unknown> = {}) {
	const cwd = path.join(home, "work");
	const artifactsDir = path.join(root, "artifacts");
	await fs.mkdir(cwd, { recursive: true });
	await fs.mkdir(artifactsDir, { recursive: true });
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	let planningStatuses: Record<string, string> | undefined;
	let planningRole: string | undefined;
	const planner = Object.assign(
		createMockModel({
			id: PLANNER,
			reasoning: true,
			handler: context => {
				if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
				if (!planningStatuses) {
					const handle = AgentRegistry.global().get(AGENT_ID)?.session;
					if (handle) {
						const live = localSession(handle);
						planningStatuses = advisorStatuses(live);
						planningRole = live.settings.activeRole;
					}
				}
				return {
					content: [
						{
							type: "toolCall",
							name: "write",
							arguments: { path: path.join(cwd, "out.txt"), content: "done\n" },
						},
					],
				};
			},
		}),
		{ thinking },
	);
	const target = Object.assign(
		createMockModel({
			id: TARGET,
			reasoning: true,
			handler: context =>
				(context.tools ?? []).some(tool => tool.name === "yield")
					? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
					: { content: ["label"] },
		}),
		{ thinking },
	);
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [planner, target, ...catalogAvailable(kind)]);

	const result = await runSubprocess({
		outputSchema: {},
		cwd,
		artifactsDir,
		agent: {
			name: "task",
			description: "test",
			systemPrompt: "test",
			tools: ["read", "write"],
			source: "bundled",
		},
		task: "write out.txt",
		index: 0,
		id: AGENT_ID,
		// Spawn preflight expands the role alias and preserves the role separately.
		modelOverride: `mock/${PLANNER}:medium`,
		modelRole: "cruiser-plan",
		authStorage,
		modelRegistry,
		settings: Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"task.agentPrewalk": { task: "@cruiser-impl" },
			"async.enabled": false,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			modelRoles: {
				default: `mock/${PLANNER}`,
				"cruiser-plan": `mock/${PLANNER}:medium`,
				"cruiser-impl": `mock/${TARGET}:high`,
			},
			roleSettings: {
				"cruiser-plan": { "advisor.activationSet": ["plan-advisor-id"] },
				"cruiser-impl": { "advisor.activationSet": ["impl-advisor-id"] },
			},
			...extraSettings,
		}),
		enableLsp: false,
		enableMCP: false,
		enableIrc: false,
	});
	return { result, authStorage, planning: () => ({ statuses: planningStatuses, role: planningRole }) };
}

it("runs each prewalk phase's role-assigned advisor and keeps the execution one across revival", async () => {
	const { result, authStorage, planning } = await spawnCruiser();
	try {
		expect(result.exitCode).toBe(0);
		expect(planning()).toEqual({
			role: "cruiser-plan",
			statuses: { "Plan Advisor": "running", "Impl Advisor": "paused" },
		});

		const handle = AgentRegistry.global().get(AGENT_ID)?.session;
		if (!handle) throw new Error("Expected a kept-alive subagent session");
		const live = localSession(handle);
		expect(live.model?.id).toBe(TARGET);
		expect(live.settings.activeRole).toBe("cruiser-impl");
		expect(advisorStatuses(live)).toEqual({ "Plan Advisor": "paused", "Impl Advisor": "running" });
		expect(live.formatAdvisorStatus()).toContain(
			'Role "cruiser-impl": user-scoped activation set replaces enabled flags. Selected advisors: Impl Advisor.',
		);

		await AgentLifecycleManager.global().park(AGENT_ID);
		const revived = localSession(await AgentLifecycleManager.global().ensureLive(AGENT_ID));
		expect(revived.settings.activeRole).toBe("cruiser-impl");
		expect(advisorStatuses(revived)).toEqual({ "Plan Advisor": "paused", "Impl Advisor": "running" });
	} finally {
		authStorage.close();
	}
}, 30_000);

it("an explicit task.agentAdvisor off keeps a role-assigned subagent unadvised", async () => {
	const { result, authStorage, planning } = await spawnCruiser({ "task.agentAdvisor": { task: "off" } });
	try {
		expect(result.exitCode).toBe(0);
		const handle = AgentRegistry.global().get(AGENT_ID)?.session;
		if (!handle) throw new Error("Expected a kept-alive subagent session");
		const live = localSession(handle);
		expect(live.getAdvisorStatusOverview().configured).toBe(false);
		expect(planning().role).toBe("cruiser-plan");
		expect(Object.values(planning().statuses ?? {}).includes("running")).toBe(false);
	} finally {
		authStorage.close();
	}
}, 30_000);

it("revives in the phase role its newest model change implies, past retry fallback hops", () => {
	const manager = SessionManager.inMemory(root);
	manager.appendModelChange(`mock/${PLANNER}`);
	expect(revivedSubagentActiveRole(manager, "cruiser-plan", "cruiser-impl")).toBe("cruiser-plan");
	manager.appendModelChange(`mock/${TARGET}`, "prewalk");
	manager.appendModelChange(`mock/${PLANNER}`, "fallback");
	expect(revivedSubagentActiveRole(manager, "cruiser-plan", "cruiser-impl")).toBe("cruiser-impl");
	expect(revivedSubagentActiveRole(manager, "cruiser-plan", null)).toBeNull();
	manager.appendModelChange(`mock/${PLANNER}`, "temporary");
	expect(revivedSubagentActiveRole(manager, "cruiser-plan", "cruiser-impl")).toBeNull();
});
