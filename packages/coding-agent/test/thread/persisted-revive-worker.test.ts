/**
 * Worker placement of a cold revival: the production reviver builds the spec on main and sends
 * its Session definitions provider across a real RPC link. The worker holds that provider once,
 * as the revived child does, and every later read must reach main's record of the conversation
 * the child was spawned in, never a copy taken at placement.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import type { ModelRegistry } from "../../src/config/model-registry";
import { AgentRegistry, type AgentRef } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { artifactsDirectoryFor, SessionManager } from "../../src/session/session-manager";
import { createPersistedSubagentReviverFactory, type PersistedReviveSpec } from "../../src/task/persisted-revive";
import { trackSessionDefinitionsRoot } from "../../src/task/session-definitions";
import { type SubagentWorkerPool, setSubagentWorkerPoolForTests } from "../../src/thread/subagent-worker";
import type { IntegrationsProbe } from "../fixtures/integrations-worker";
import { INTEGRATIONS_WORKER_SERVICES } from "../fixtures/integrations-worker-services";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

async function persistedChild(cwd: string): Promise<string> {
	const manager = SessionManager.create(cwd, path.join(cwd, "children"));
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("Expected a persisted session file");
	manager.appendSessionInit({ systemPrompt: ["persisted prompt"], task: "persisted task", tools: ["read", "yield"] });
	manager.appendMessage({
		role: "assistant",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		content: [{ type: "text", text: "persisted" }],
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		api: "anthropic-messages",
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await manager.close();
	return sessionFile;
}

describe("cold revival placed in a worker", () => {
	let dir: string;
	let fixture: ServiceWorker<IntegrationsProbe>;

	beforeEach(async () => {
		dir = path.join(os.tmpdir(), `omp-revive-worker-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		AgentRegistry.resetGlobalForTests();
		fixture = await startServiceWorker<IntegrationsProbe>(
			new URL("../fixtures/integrations-worker.ts", import.meta.url),
			INTEGRATIONS_WORKER_SERVICES,
		);
	});

	afterEach(async () => {
		setSubagentWorkerPoolForTests(undefined);
		AgentRegistry.resetGlobalForTests();
		await fixture.stop();
		removeSyncWithRetries(dir);
	});

	it("follows the spawning conversation's moves through main after revival and keeps it past /new", async () => {
		const root = SessionManager.create(dir, path.join(dir, "sessions"));
		await root.ensureOnDisk();
		const tracker = trackSessionDefinitionsRoot(root);
		const conversation = root.getSessionId();
		const rootSession = {
			sessionManager: root,
			getSessionDefinitionsRoot: tracker.root,
			getAgentId: () => "Main",
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		registry.register({ id: "Main", displayName: "Main", kind: "main", status: "idle", session: rootSession });
		registry.register({
			id: "child",
			displayName: "child",
			kind: "sub",
			parentId: "Main",
			status: "parked",
			session: null,
			sessionFile: await persistedChild(dir),
		});
		// Discovery of the nested child resolves through its parent's conversation.
		registry.register({
			id: "nested",
			displayName: "nested",
			kind: "sub",
			parentId: "child",
			status: "parked",
			session: null,
			sessionFile: await persistedChild(dir),
		});
		// The production placement path: the spec crosses the worker's real link, which holds its provider.
		const placed: string[] = [];
		setSubagentWorkerPoolForTests({
			acquire: async () => ({
				worker: {
					link: {
						call: async (method: string, spec: PersistedReviveSpec) => {
							placed.push(`${method}:${spec.id}`);
							await fixture.probe.holdDefinitionsRoot(spec.sessionDefinitionsRoot);
							return {};
						},
					},
				},
				release: () => {},
			}),
		} as unknown as SubagentWorkerPool);
		const factory = createPersistedSubagentReviverFactory({
			session: rootSession,
			authStorage: {} as never,
			modelRegistry: {} as ModelRegistry,
			settings: Settings.isolated(),
			enableLsp: false,
		});
		const revive = async (id: string): Promise<void> => {
			const ref = registry.get(id) as AgentRef;
			const reviver = await factory(ref);
			if (typeof reviver !== "function") throw new Error(`${id} is not revivable`);
			await reviver(ref);
		};
		try {
			await revive("nested");
			expect(placed).toEqual(["revivePersisted:nested"]);
			const original = { owner: conversation, dir: artifactsDirectoryFor(root.getSessionFile()) };
			expect(await fixture.probe.readHeldDefinitionsRoot()).toEqual(original);

			// The worker reads the same held provider again; only main's record moved.
			fs.mkdirSync(path.join(dir, "moved"));
			await root.moveTo(path.join(dir, "moved"), path.join(dir, "sessions-moved"));
			const moved = { owner: conversation, dir: artifactsDirectoryFor(root.getSessionFile()) };
			expect(moved.dir).not.toBe(original.dir);
			expect(await fixture.probe.readHeldDefinitionsRoot()).toEqual(moved);

			// `/new` replaces the root's foreground, not the conversation the child belongs to.
			await root.newSession();
			expect(tracker.root().owner).not.toBe(conversation);
			expect(await fixture.probe.readHeldDefinitionsRoot()).toEqual(moved);
			await revive("child");
			expect(placed).toEqual(["revivePersisted:nested", "revivePersisted:child"]);
			expect(await fixture.probe.readHeldDefinitionsRoot()).toEqual(moved);
		} finally {
			tracker.dispose();
			await root.close();
		}
	}, 20_000);
});
