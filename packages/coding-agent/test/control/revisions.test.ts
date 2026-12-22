/**
 * The human wins a concurrent edit: a stale revision is a conflict, and a
 * control submission writes a detached draft instead of the composer.
 */
import { describe, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { ControlClient } from "../../src/control/client";
import { ControlHost, revisionConflict } from "../../src/control/host";
import * as mesh from "../../src/irc/mesh";
import { AgentMesh } from "../../src/irc/mesh-link";
import { InteractiveMode } from "../../src/modes/interactive-mode";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { initTheme } from "../../src/ui/theme/service";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal } from "../helpers/mode-terminal";
import { encodeKeyId } from "../../src/control/keys";
import { currentDetachedDraft, runWithDetachedDraft } from "@oh-my-pi/pi-tui/draft-scope";
import type { Revisions } from "../../src/control/types";

const revisions: Revisions = {
	generation: 1,
	human: 4,
	focus: 0,
	draft: 2,
	dialogs: 0,
	paint: 0,
	model: null,
	role: null,
};

describe("control revisions", () => {
	test("a stale human revision is a conflict and a matching one is not", () => {
		expect(revisionConflict({ human: 3 }, revisions)).toBe("human");
		expect(revisionConflict({ human: 4, draft: 2 }, revisions)).toBeUndefined();
		expect(revisionConflict(undefined, revisions)).toBeUndefined();
	});

	test("a control draft write does not land on the human composer", () => {
		const human = "keep me";
		runWithDetachedDraft(() => {
			const detached = currentDetachedDraft();
			expect(detached).toBeDefined();
			detached!.text = "orchestrator";
			expect(human).toBe("keep me");
			expect(currentDetachedDraft()?.text).toBe("orchestrator");
		});
		expect(currentDetachedDraft()).toBeUndefined();
		expect(human).toBe("keep me");
	});

	test("detached control input leaves the pane's armed REPL submission and keyboard wake budget untouched", async () => {
		await using dir = await TempDir.create("@control-draft-");
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: dir.path() });
		initTheme();
		const auth = createInMemoryAuthStorage();
		const model = createMockModel({ provider: "anthropic", responses: [{ content: ["Done."] }] });
		const session = new AgentSession({
			agent: new Agent({ initialState: { model }, getApiKey: () => "test-key", streamFn: model.stream }),
			sessionManager: SessionManager.inMemory(dir.path()),
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
		});
		const term = createModeTerminal({ settings: session.settings, columns: 100, rows: 32 });
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		const host = new ControlHost({ session, role: "tui", dir: dir.join("ctl"), tmuxPane: null });
		let client: ControlClient | undefined;
		try {
			await host.start();
			await mode.init({ suppressWelcomeIntro: true });
			client = new ControlClient({ metadata: host.publication!.metadata(), kind: "cli", label: "controller" });
			await client.connect();
			const link = new AgentMesh(dir.path(), session);
			link.stop(); // Keep the local wake budget without joining the daemon room.
			vi.spyOn(mesh, "agentMesh").mockReturnValue(link);
			const attended = vi.spyOn(link, "noteUserInput");
			const bash = vi.spyOn(mode, "handleBashCommand").mockResolvedValue(undefined);
			const remote = mode.getUserInput();
			mode.setReplTarget("bash");
			mode.composer.setText("echo pane");
			const release = mode.composer.reserveAttachments();
			term.press(mode.keybindings.keysFor("app.repl.execute")[0]!);
			expect(mode.composer.waitingForAttachments()).toBe(true);

			expect((await client.request({ type: "input", text: "remote prompt" })).success).toBe(true);
			expect((await remote).text).toBe("remote prompt");
			expect(bash).not.toHaveBeenCalled();
			expect(attended).not.toHaveBeenCalled();
			expect(mode.composer.text()).toBe("echo pane");
			release();
			await mode.waitForSubmissionDispatches();
			expect(bash.mock.calls).toEqual([["echo pane"]]);

			mode.setReplTarget("agent");
			const next = mode.getUserInput();
			term.type("keyboard");
			term.press("enter");
			expect((await next).text).toBe("keyboard");
			expect(attended).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
			client?.close();
			mode.stop();
			await mode.shell.stop();
			term.dispose();
			await host.close();
			await session.dispose();
			auth.close();
			resetSettingsForTest();
		}
	});

	test("key ids used by dialogs encode to terminal bytes", () => {
		expect(encodeKeyId("enter")).toBe("\r");
		expect(encodeKeyId("escape")).toBe("\x1b");
		expect(encodeKeyId("down")).toBe("\x1b[B");
		expect(encodeKeyId("ctrl+c")).toBe("\x1b[99;5u");
		expect(encodeKeyId("alt+left")).toBe("\x1b[1;3D");
		expect(encodeKeyId("pageup")).toBe("\x1b[5~");
	});
});
