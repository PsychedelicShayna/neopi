import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { bindEffects } from "../../src/config/registry";
import { Settings } from "../../src/config/settings";
import { MCPManager } from "../../src/mcp/manager";
import { AgentStorage } from "../../src/session/agent-storage";
import type { IntegrationsProbe } from "../fixtures/integrations-worker";
import { INTEGRATIONS_WORKER_SERVICES } from "../fixtures/integrations-worker-services";
import { type ServiceWorker, startServiceWorker } from "../helpers/service-worker";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");

let dir: string;
let manager: MCPManager;
let fixture: ServiceWorker<IntegrationsProbe> | undefined;

beforeEach(async () => {
	dir = path.join(os.tmpdir(), `omp-mcp-tools-version-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	manager = new MCPManager(dir, null, async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
	await manager.connectServers(
		{
			progress: { type: "stdio", command: process.execPath, args: [path.join(FIXTURES, "progress-mcp.ts")] },
			cancel: {
				type: "stdio",
				command: process.execPath,
				args: [path.join(FIXTURES, "cancellable-mcp.ts"), path.join(dir, "frames.log")],
			},
		},
		{},
	);
	expect((await manager.waitForStartup(0)).failed).toEqual([]);
	MCPManager.setInstance(manager);
	// Boot a storage-backed mirror even when no other suite has initialized Settings.
	// The test preload routes the process-owned database to the suite's temporary agent dir.
	const storage = await AgentStorage.open();
	using bootSettings = new DisposableStack();
	bootSettings.defer(bindEffects(Settings.isolated({}, { storage })));
	fixture = await startServiceWorker<IntegrationsProbe>(
		new URL("../fixtures/integrations-worker.ts", import.meta.url),
		INTEGRATIONS_WORKER_SERVICES,
	);
});

afterEach(async () => {
	await fixture?.stop();
	fixture = undefined;
	MCPManager.resetForTests();
	await manager.disconnectAll();
	removeSyncWithRetries(dir);
});

function mainToolNames(): string[] {
	return manager
		.getTools()
		.map(tool => tool.name)
		.sort();
}

it("a worker's MCP tool list follows main's tool set after it was read once", async () => {
	if (!fixture) throw new Error("expected the integrations worker to be booted");
	const before = mainToolNames();
	expect((await fixture.probe.mcpGlobal()).tools.sort()).toEqual(before);
	// Unchanged set: the worker answers from what it already holds.
	expect((await fixture.probe.mcpGlobal()).tools.sort()).toEqual(before);

	await manager.disconnectServer("cancel");
	const after = mainToolNames();
	expect(after.length).toBeLessThan(before.length);
	expect((await fixture.probe.mcpGlobal()).tools.sort()).toEqual(after);
}, 20_000);
