import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAskEnabled, cfgFindEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

async function withSession(settings: Settings, toolNames: string[], run: (session: AgentSession) => Promise<void>) {
	using dir = TempDir.createSync("@pi-sdk-tool-reasons-");
	const cwd = dir.path();
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("typesafe", "test-key");
	try {
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, dir.join("models.yml")),
			sessionManager: SessionManager.inMemory(cwd),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			toolNames,
			hasUI: false,
			interactivePrompts: false,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			enableMCP: false,
			enableLsp: false,
		});
		try {
			await run(session);
		} finally {
			await session.dispose();
		}
	} finally {
		authStorage.close();
	}
}

async function settleToolSettings(session: AgentSession): Promise<void> {
	// Settings listeners queue their reconcile on a microtask. Serialize behind it.
	await Promise.resolve();
	await session.runToolRegistryMutation(async () => undefined);
}

it("explains find auto as the session gains and loses a usable native judge", async () => {
	const localJudge = "local/qwen2.5-1.5b";
	const settings = Settings.isolated({ "find.enabled": "auto", modelRoles: { judge: localJudge } });
	await withSession(settings, ["read", "find"], async session => {
		const find = () => session.getToolInventory().find(entry => entry.name === "find");
		expect(find()).toMatchObject({ registered: false, unavailableReason: "no-usable-judge" });

		cfgModelRoles.override(settings, { judge: "typesafe/jev-latest" });
		await settleToolSettings(session);
		expect(session.getEnabledToolNames()).toContain("find");
		expect(find()).toMatchObject({ registered: true });
		expect(find()?.unavailableReason).toBeUndefined();

		cfgModelRoles.override(settings, { judge: localJudge });
		await settleToolSettings(session);
		expect(session.getEnabledToolNames()).not.toContain("find");
		expect(find()).toMatchObject({ registered: false, unavailableReason: "no-usable-judge" });

		cfgFindEnabled.override(settings, "off");
		await settleToolSettings(session);
		expect(find()).toMatchObject({ registered: false, unavailableReason: "switch-off" });
	});
});

it("distinguishes an ask factory declined by the host from a disabled switch", async () => {
	const settings = Settings.isolated({ "ask.enabled": true });
	await withSession(settings, ["read", "ask"], async session => {
		const ask = () => session.getToolInventory().find(entry => entry.name === "ask");
		expect(ask()).toMatchObject({ registered: false, unavailableReason: "unsupported-host" });

		cfgAskEnabled.override(settings, false);
		await settleToolSettings(session);
		expect(ask()).toMatchObject({ registered: false, unavailableReason: "switch-off" });

		cfgAskEnabled.override(settings, true);
		await settleToolSettings(session);
		expect(ask()).toMatchObject({ registered: false, unavailableReason: "unsupported-host" });
	});
});
