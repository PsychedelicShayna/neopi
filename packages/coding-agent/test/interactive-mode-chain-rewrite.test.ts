import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import * as chainConfig from "../src/chains/config";
import * as chainRunner from "../src/chains/runner";
import { cfgChainingActive } from "../src/chains/settings";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings, settings } from "../src/config/settings";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

describe("preprocessing chain dispatch", () => {
	let saved: SettingsTestState;
	let directory: string;
	let auth: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let request: PromiseWithResolvers<string>;

	beforeAll(async () => {
		await initTheme();
	});
	beforeEach(async () => {
		saved = beginSettingsTest();
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "chain-rewrite-"));
		setAgentDir(directory);
		await Settings.init({ inMemory: true, cwd: directory });
		cfgChainingActive.set(settings, "rewrite");
		auth = createInMemoryAuthStorage();
		const registry = new ModelRegistry(auth);
		vi.spyOn(registry, "getApiKey").mockResolvedValue("test-key");
		request = Promise.withResolvers();
		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: registry.find("anthropic", "claude-sonnet-4-5")!,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
				streamFn: (_model, context) => {
					request.resolve(JSON.stringify(context.messages));
					const stream = new AssistantMessageEventStream();
					const message = createAssistantMessage("Done.");
					queueMicrotask(() => {
						stream.push({ type: "start", partial: message });
						stream.push({ type: "done", reason: "stop", message });
					});
					return stream;
				},
			}),
			sessionManager: SessionManager.create(directory, directory),
			settings,
			modelRegistry: registry,
		});
		term = createModeTerminal();
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		vi.spyOn(mode, "refreshSlashCommandState").mockResolvedValue(undefined);
		await mode.init({ suppressWelcomeIntro: true });
	});
	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		auth?.close();
		vi.restoreAllMocks();
		restoreSettingsTestState(saved);
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("sends the rewrite to the model and recalls what was typed", async () => {
		vi.spyOn(chainConfig, "discoverChains").mockResolvedValue({
			chains: [{ name: "rewrite", steps: [{ name: "rewrite", prompt: "rewrite", enabled: true }] }],
			warnings: [],
		});
		vi.spyOn(chainRunner, "runChain").mockResolvedValue("Rewritten prompt");
		mode.composer.setText("Typed prompt");
		term.press("ctrl+alt+c");
		const messages = await request.promise;
		expect(messages).toContain("Rewritten prompt");
		expect(messages).not.toContain("Typed prompt");
		await session.waitForIdle();
		await term.settle();
		term.press("up");
		expect(mode.composer.text()).toBe("Typed prompt");
	});
});
