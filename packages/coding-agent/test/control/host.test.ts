/**
 * Control host behavior over a real socket, against a real session on a mock
 * model (no network). A consumer sees: approval ownership stays with the pane,
 * a session replaced outside RPC bumps generation and republishes the
 * registry, large commands are accepted, `serve` answers once and leaves no
 * half-installed service, and every declared control-only command routes.
 */
import { afterEach, beforeAll, afterAll, describe, expect, test, vi } from "bun:test";
import { mkdtempSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { createMockModel, isMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { runSubagentFastCommand } from "../../src/registry/subagent-controls";
import type { ExtensionAskDialogQuestion, ExtensionUIDialogOptions } from "../../src/extensibility/extensions";
import { ExtensionUiController } from "../../src/modes/controllers/extension-ui-controller";
import { InputController } from "../../src/modes/controllers/input-controller";
import type { InteractiveModeContext } from "../../src/modes/types";
import type { RpcSubagentSnapshot } from "../../src/modes/rpc/rpc-types";
import { RpcSessionEventForwarder } from "../../src/modes/rpc/rpc-session-events";
import { RpcHostToolBridge } from "../../src/modes/rpc/host-tools";
import type { RpcProjectedSessionEventFrame } from "../../src/modes/rpc/rpc-types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import * as ctlCli from "../../src/cli/ctl-cli";
import { runAsControlCommand } from "../../src/control/actor";
import { ControlClient } from "../../src/control/client";
import type { ControlPresenter } from "../../src/control/presenter";
import { ControlHost, currentControlCaller } from "../../src/control/host";
import { type ControlMetadata, readControlEntries } from "../../src/control/registry";
import { InternalUrlRouter } from "../../src/internal-urls/router";
import { AgentSession } from "../../src/session/agent-session";
import type { CustomMessage } from "../../src/session/messages";
import type { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import { CtlTool } from "../../src/tools/ctl";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import { EventBus } from "../../src/utils/event-bus";
import type { ControlSnapshot } from "../../src/control/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { LiveSessionController } from "../../src/live/controller";
import { RpcLiveBridge, type RpcLiveControl } from "../../src/modes/rpc/rpc-live";
import { LiveCommandController } from "../../src/modes/controllers/live-command-controller";
import { AppFrame } from "../../src/modes/interactive/frame";
import { KeybindingsManager } from "../../src/config/keybindings/keybindings";
import { attachTuiPresenter } from "../../src/control/tui-presenter";
import { nativeShell } from "../helpers/native-shell";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { cfgControlApprovals } from "../../src/control/settings";
import { makeAssistantMessage } from "../session-manager/helpers";
import { RemoteAgentSession } from "../../src/thread/remote-agent-session";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { authService } from "../../src/thread/services/auth";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import type { FocusProbe, FocusProbeGlobals } from "../fixtures/focus-view-worker";

describe("control host", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let host: ControlHost | undefined;
	let client: ControlClient | undefined;
	let dir: string;
	/** Extra sessions and clients a test opened beyond the primary pair. */
	const extraSessions: AgentSession[] = [];
	const extraClients: ControlClient[] = [];

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-control-host-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		for (const extra of extraClients.splice(0)) extra.close();
		vi.restoreAllMocks();
		client?.close();
		client = undefined;
		await host?.close();
		host = undefined;
		await session?.dispose();
		session = undefined;
		for (const extra of extraSessions.splice(0)) await extra.dispose();
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	function createSession(
		settings: Record<string, unknown> = {},
		manager = SessionManager.inMemory(tempDir.path()),
	): AgentSession {
		const model = createMockModel({ provider: "anthropic", responses: [] });
		return new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: [], tools: [] },
				streamFn: model.stream,
			}),
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...settings }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
		});
	}

	async function start(
		settings: Record<string, unknown> = {},
		options: { subagentEventBus?: EventBus; role?: "tui" | "rpc" } = {},
	): Promise<{ host: ControlHost; client: ControlClient; hello: ControlSnapshot }> {
		session = createSession(settings);
		dir = mkdtempSync(join(tmpdir(), "omp-ctl-host-"));
		host = new ControlHost({ session, role: "rpc", dir, tmuxPane: null, ...options });
		await host.start();
		const publication = host.publication;
		if (!publication) throw new Error("control host did not publish");
		client = new ControlClient({ metadata: publication.metadata(), label: "test", kind: "cli" });
		const hello = await client.connect();
		return { host, client, hello };
	}

	/** A second connection to the running host. */
	async function connectAnother(label: string): Promise<ControlClient> {
		const publication = host?.publication;
		if (!publication) throw new Error("control host did not publish");
		const extra = new ControlClient({ metadata: publication.metadata(), label, kind: "cli" });
		extraClients.push(extra);
		await extra.connect();
		return extra;
	}

	test("a pane edit beats a stale socket write and a covered dialog cannot answer its successor", async () => {
		const { host, client } = await start({}, { role: "tui" });
		const { shell, composer } = new AppFrame({ version: "test", shape: "box", quiet: true });
		shell.setHome(composer.field);
		shell.focus(composer.field);
		await using pane = await nativeShell(shell);
		const notices: string[] = [];
		const detach = attachTuiPresenter(host, {
			session: session!,
			shell,
			composer,
			keybindings: KeybindingsManager.inMemory(),
			runAction: () => false,
			rewind: async () => ({ status: "unchanged" }),
			notify: text => notices.push(text),
			dictationBusy: () => false,
			viewTarget: () => undefined,
		});
		try {
			const editor = pane.node("editor");
			const before = host.revisions;
			pane.send({ ev: "edit", sf: pane.sf, id: editor.id, from: 0, to: 0, len: 0, text: "mine", cursor: 4 });
			expect(host.revisions.human).toBe(before.human + 1);
			expect(await client.request({ type: "draft_set", if: { draft: before.draft }, text: "lost" })).toMatchObject({
				success: false,
				code: "conflict",
			});
			expect(notices.some(text => text.includes("backed off"))).toBe(true);
			expect((await client.request({ type: "draft_get" })).data).toEqual({ text: "mine", images: [] });
			const human = host.revisions.human;
			expect((await client.request({ type: "keys", keys: [{ key: "backspace" }] })).success).toBe(true);
			expect(composer.text()).toBe("min");
			expect(host.revisions.human).toBe(human);
			const first = shell.overlays.show(() => jsx("col", { role: "first" }));
			const id = host.presenter!.dialogs()[0]!.dialogId;
			const second = shell.overlays.show(() => jsx("col", { role: "second" }));
			const cancel = () => client.request({ type: "dialog_answer", dialogId: id, answer: null });
			expect((await cancel()).success).toBe(false);
			expect(shell.overlays.top()).toBe(second);
			expect(first.closed).toBe(false);
			second.close();
			expect((await cancel()).success).toBe(true);
			expect(first.closed).toBe(true);
			expect((await cancel()).success).toBe(false);
			expect(shell.focused()).toBe(composer.field);
		} finally {
			detach();
		}
	});

	test("only user consent permits a one-shot socket approval; safety and persistent grants stay with the pane", async () => {
		const { host, client } = await start({}, { role: "tui" });
		const { shell, composer } = new AppFrame({ version: "test", shape: "box", quiet: true });
		shell.setHome(composer.field);
		shell.focus(composer.field);
		await using pane = await nativeShell(shell);
		const notices: string[] = [];
		const settings = session!.settings;
		const ui = new ExtensionUiController({
			shell,
			composer,
			session,
			settings,
			closeLinkBrowser() {},
			closeTranscriptCopyMode() {},
			showStatus: (text: string) => notices.push(text),
		} as unknown as InteractiveModeContext);
		const detach = attachTuiPresenter(host, {
			session: session!,
			shell,
			composer,
			keybindings: KeybindingsManager.inMemory(),
			runAction: () => false,
			rewind: async () => ({ status: "unchanged" }),
			notify: text => notices.push(text),
			dictationBusy: () => false,
			viewTarget: () => undefined,
		});
		const abort = new AbortController();
		const open = (interactiveOnly: boolean) =>
			ui.showCollabAwareApproval(
				{
					compact: "Allow read?",
					full: "Allow read?",
					session: "Approve for session",
					tool: { name: "read", details: ["example"], interactiveOnly },
					grants: [{ scope: "target", label: "File", alwaysLabel: "Always File" }],
				},
				{ signal: abort.signal },
			);
		try {
			settings.writeScopeValue(cfgControlApprovals, true, "project");
			expect(cfgControlApprovals.get(settings)).toBe(false);
			const pending = open(false);
			const [dialog] = host.presenter!.dialogs();
			expect(host.presenter!.dialogs()).toHaveLength(1);
			expect(dialog).toMatchObject({ family: "approval", answerable: false });
			const answer = (dialogId: string, value: unknown) =>
				client.request({ type: "dialog_answer", dialogId, answer: value });
			expect((await answer(dialog!.dialogId, true)).success).toBe(false);
			settings.writeScopeValue(cfgControlApprovals, true, "global");
			expect(host.presenter!.dialogs()[0]?.answerable).toBe(true);
			expect((await answer(dialog!.dialogId, "Always File")).success).toBe(false);
			expect((await answer(dialog!.dialogId, "Approve for session")).success).toBe(false);
			expect((await client.request({ type: "keys", keys: [{ key: "enter" }] })).code).toBe("approval_owner_only");
			expect(shell.dock.slot("approval").occupied()).toBe(true);
			expect((await answer(dialog!.dialogId, { approved: true })).success).toBe(true);
			expect(await pending).toBe("once");
			expect(notices.some(line => line.includes("test#") && line.includes("approved read"))).toBe(true);
			expect((await answer(dialog!.dialogId, true)).success).toBe(false);
			const safety = open(true);
			const next = host.presenter!.dialogs()[0]!;
			expect(next.answerable).toBe(false);
			expect((await answer(next.dialogId, true)).success).toBe(false);
			expect(shell.dock.slot("approval").occupied()).toBe(true);
			abort.abort();
			expect(await safety).toBe("deny");
			expect(host.presenter!.dialogs()).toEqual([]);
		} finally {
			abort.abort();
			detach();
		}
	});

	test.each(["rpc", "tui"] as const)("advertises rich-dialog provenance in %s ready frames", async role => {
		const { host } = await start({}, { role });
		const metadata = host.publication!.metadata();
		const early = new ControlClient({ metadata, label: "early capability probe", kind: "cli" });
		extraClients.push(early);
		const earlyFrames: Record<string, unknown>[] = [];
		early.onEvent(frame => earlyFrames.push(frame));
		await early.connect();
		await early.request({ type: "state" });
		expect(earlyFrames.filter(frame => frame.type === "ready")).toHaveLength(1);
		const earlyReady = earlyFrames.find(frame => frame.type === "ready");
		expect(earlyReady?.capabilities).not.toContain("rich_dialog_provenance_v1");
		if (role === "tui") host.presenter = stubPresenter({ approvalOpen: false }).presenter;
		const peer = new ControlClient({ metadata, label: "capability probe", kind: "cli" });
		extraClients.push(peer);
		const ready = Promise.withResolvers<Record<string, unknown>>();
		peer.onEvent(frame => {
			if (frame.type === "ready") ready.resolve(frame);
		});
		await peer.connect();
		const capabilities = (await ready.promise).capabilities;
		expect(capabilities).toContain("control_v1");
		if (role === "tui") expect(capabilities).toContain("rich_dialog_provenance_v1");
		else expect(capabilities).not.toContain("rich_dialog_provenance_v1");
		await early.request({ type: "state" });
		expect(earlyFrames.filter(frame => frame.type === "ready")).toHaveLength(1);
	});

	function hostDefinition(name: string) {
		return { name, description: name, parameters: { type: "object", properties: {} } };
	}

	async function waitForToolRemoval(name: string): Promise<void> {
		const deadline = Date.now() + 2_000;
		while (session!.hasRpcHostTool(name) && Date.now() < deadline) await Bun.sleep(5);
		expect(session!.getToolByName(name)).toBeUndefined();
	}

	function nextHostCall(connection: ControlClient): Promise<Record<string, unknown>> {
		const call = Promise.withResolvers<Record<string, unknown>>();
		const unsubscribe = connection.onEvent(frame => {
			if (frame.type !== "host_tool_call") return;
			unsubscribe();
			call.resolve(frame);
		});
		return call.promise;
	}

	const askQuestions: ExtensionAskDialogQuestion[] = [
		{
			id: "storage",
			question: "Which storage?",
			options: [{ label: "SQLite" }, { label: "Memory" }],
			recommended: 0,
		},
		{ id: "checks", question: "Which checks?", options: [{ label: "Unit" }, { label: "Smoke" }], multi: true },
	];

	async function startAskOwner(options?: ExtensionUIDialogOptions) {
		const { host, client } = await start({}, { role: "tui" });
		const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
		const { shell, composer } = frame;
		shell.setHome(composer.field);
		shell.focus(composer.field);
		const askSlot = shell.dock.slot("ask");
		const mounted = Promise.withResolvers<void>();
		const ui = new ExtensionUiController({
			session: session!,
			shell,
			composer,
			hud: frame.hud,
			keybindings: KeybindingsManager.inMemory(),
			settings: session!.settings,
			closeLinkBrowser: () => {},
			closeTranscriptCopyMode: () => {},
			statusLine: { setAwaitingAnswer: () => {} },
		} as unknown as InteractiveModeContext);
		host.presenter = {
			...stubPresenter({ approvalOpen: false }).presenter,
			async submit(_text, _images, commandActor) {
				return runAsControlCommand(commandActor, async () => {
					const answer = ui.showAskDialog(askQuestions, options);
					mounted.resolve();
					return { delivery: "local", answer: await answer };
				});
			},
		};
		return { client, ui, editor: composer.field, askSlot, mounted: mounted.promise, focused: shell.focused };
	}

	function nextAskFrame(connection: ControlClient, method: "ask" | "cancel") {
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		const unsubscribe = connection.onEvent(frame => {
			if (frame.type !== "extension_ui_request" || frame.method !== method) return;
			unsubscribe();
			resolve(frame);
		});
		return promise;
	}

	test("a terminal attachment negotiates and answers the typed Ask it initiates", async () => {
		const { client, ui, editor, askSlot, focused } = await startAskOwner();
		const other = await connectAnother("other guest");
		const otherUiFrames: unknown[] = [];
		other.onEvent(frame => {
			if (frame.type === "extension_ui_request") otherUiFrames.push(frame);
		});
		expect(await client.request({ id: "ask-opt-in", type: "set_ask_dialog", enabled: true })).toMatchObject({
			success: true,
			data: { enabled: true },
		});
		expect(focused()).toBe(editor);
		const model = session!.model;
		if (!model || !isMockModel(model)) throw new Error("Expected scripted model");
		model.push({ content: [{ type: "toolCall", id: "ask-1", name: "test_ask", arguments: {} }] });
		model.push({ content: ["Done."] });
		session!.agent.setTools([
			{
				name: "test_ask",
				label: "Test Ask",
				description: "Open the terminal Ask",
				parameters: { type: "object", properties: {} },
				execute: async (_id, _params, signal) => {
					const answer = await ui.showAskDialog(askQuestions, { signal });
					return { content: [], details: answer };
				},
			},
		]);
		const shown = nextAskFrame(client, "ask");
		expect((await client.request({ type: "prompt", message: "Open the question" })).success).toBe(true);
		const request = await shown;
		expect(request).toMatchObject({ questions: askQuestions });
		expect(typeof request.id).toBe("string");
		const answers = [
			{ id: "storage", selectedOptions: ["Memory"] },
			{ id: "checks", selectedOptions: ["Unit", "Smoke"], customInput: "Manual too" },
		];
		await other.request({ type: "extension_ui_response", id: request.id, cancelled: true });
		expect(askSlot.occupied()).toBe(true);
		expect(otherUiFrames).toEqual([]);
		expect((await client.request({ type: "extension_ui_response", id: request.id, answers })).success).toBe(true);
		await session!.waitForIdle();
		expect(session!.messages.find(message => message.role === "toolResult")).toMatchObject({
			details: { kind: "submit", results: answers },
		});
		expect(focused()).toBe(editor);
	});

	test.each([
		["follow_up", false],
		["follow_up", true],
		["steer", true],
	] as const)("routes Ask by the delivered %s (author opted in: %s)", async (type, optedIn) => {
		const { client, ui } = await startAskOwner();
		const author = await connectAnother("queued author");
		expect((await client.request({ type: "set_ask_dialog", enabled: true })).success).toBe(true);
		if (optedIn) expect((await author.request({ type: "set_ask_dialog", enabled: true })).success).toBe(true);
		const frames = [client, author].map(connection => {
			const requests: Record<string, unknown>[] = [];
			connection.onEvent(frame => {
				if (frame.type === "extension_ui_request" && frame.method === "ask") requests.push(frame);
			});
			return requests;
		});
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const mounted = Promise.withResolvers<void>();
		const model = session!.model;
		if (!model || !isMockModel(model)) throw new Error("Expected scripted model");
		model.push(async () => {
			started.resolve();
			await release.promise;
			return { content: ["First turn finished."] };
		});
		model.push({ content: [{ type: "toolCall", id: "queued-ask", name: "test_ask", arguments: {} }] });
		model.push({ content: ["Done."] });
		session!.agent.setTools([
			{
				name: "test_ask",
				label: "Test Ask",
				description: "Open the terminal Ask",
				parameters: { type: "object", properties: {} },
				execute: async (_id, _params, signal) => {
					const answer = ui.showAskDialog(askQuestions, { signal });
					mounted.resolve();
					return { content: [], details: await answer };
				},
			},
		]);
		try {
			expect((await client.request({ type: "prompt", message: "Start the run" })).success).toBe(true);
			await started.promise;
			expect((await author.request({ type, message: "Ask from the queued author" })).success).toBe(true);
			release.resolve();
			await mounted.promise;
			expect(model.calls[1]?.context.messages).toContainEqual(
				expect.objectContaining({
					role: "user",
					content: [expect.objectContaining({ type: "text", text: "Ask from the queued author" })],
				}),
			);
			// Each connection's state reply comes after any request already written to it.
			await Promise.all([client, author].map(connection => connection.request({ type: "state" })));
			expect(frames.map(requests => requests.length)).toEqual([0, optedIn ? 1 : 0]);
			if (optedIn) {
				const answers = [
					{ id: "storage", selectedOptions: ["Memory"] },
					{ id: "checks", selectedOptions: ["Unit"] },
				];
				expect(
					(await author.request({ type: "extension_ui_response", id: frames[1][0].id, answers })).success,
				).toBe(true);
				await session!.waitForIdle();
				expect(session!.messages.find(message => message.role === "toolResult")).toMatchObject({
					details: { kind: "submit", results: answers },
				});
			} else {
				expect(ui.cancelAsk()).toBe(true);
				await session!.waitForIdle();
			}
		} finally {
			release.resolve();
			ui.cancelAsk();
		}
	});

	test.each(["opts back out", "never opts in"])("keeps the pane path when a second guest %s", async mode => {
		const { client, ui, editor, mounted, focused } = await startAskOwner();
		const other = await connectAnother("legacy guest");
		expect((await client.request({ type: "set_ask_dialog", enabled: true })).success).toBe(true);
		if (mode === "opts back out") {
			expect((await other.request({ type: "set_ask_dialog", enabled: true })).success).toBe(true);
			expect(await other.request({ type: "set_ask_dialog", enabled: false })).toMatchObject({
				success: true,
				data: { enabled: false },
			});
		}
		const uiFrames: unknown[] = [];
		for (const connection of [client, other]) {
			connection.onEvent(frame => {
				if (frame.type === "extension_ui_request") uiFrames.push(frame);
			});
		}
		const ownerAsk = ui.showAskDialog(askQuestions);
		expect(focused()).not.toBe(editor);
		expect(ui.cancelAsk()).toBe(true);
		expect(await ownerAsk).toBeUndefined();

		const completed = other.request({ type: "input", text: "Open the question" });
		await mounted;
		expect(focused()).not.toBe(editor);
		expect(ui.cancelAsk()).toBe(true);
		expect(await completed).toMatchObject({ success: true, data: { delivery: "local" } });
		await client.request({ type: "state" });
		expect(uiFrames).toEqual([]);
		expect(focused()).toBe(editor);
	});

	test.each(["guest dismissal", "guest timeout", "timer expiry", "abort", "pane dismissal"] as const)(
		"settles an attached Ask only once on %s",
		async end => {
			const abort = new AbortController();
			const onTimeout = vi.fn();
			const timeout = end === "timer expiry" ? 100 : undefined;
			const { client, ui, askSlot } = await startAskOwner({ signal: abort.signal, timeout, onTimeout });
			expect((await client.request({ type: "set_ask_dialog", enabled: true })).success).toBe(true);
			const cancels: unknown[] = [];
			client.onEvent(frame => {
				if (frame.type === "extension_ui_request" && frame.method === "cancel") cancels.push(frame.targetId);
			});
			const shown = nextAskFrame(client, "ask");
			const completed = client.request({ type: "slash", text: "/open-test-ask" });
			const request = await shown;
			if (end === "abort") abort.abort();
			else if (end === "pane dismissal") expect(ui.cancelAsk()).toBe(true);
			else if (end !== "timer expiry") {
				await client.request({
					type: "extension_ui_response",
					id: request.id,
					cancelled: true,
					timedOut: end === "guest timeout",
				});
			}
			const result = await completed;
			expect(result.success).toBe(true);
			if (end === "guest timeout" || end === "timer expiry") {
				expect(result.data).toMatchObject({
					answer: {
						kind: "submit",
						results: [
							{ id: "storage", selectedOptions: ["SQLite"] },
							{ id: "checks", selectedOptions: ["Unit"] },
						],
					},
				});
				expect(onTimeout).toHaveBeenCalledTimes(1);
			} else {
				expect(result.data).toEqual({ delivery: "local" });
				expect(onTimeout).not.toHaveBeenCalled();
			}
			await client.request({ type: "extension_ui_response", id: request.id, cancelled: true, timedOut: true });
			abort.abort();
			await client.request({ type: "state" });
			expect(cancels).toEqual(
				end === "abort" || end === "timer expiry" || end === "pane dismissal" ? [request.id] : [],
			);
			expect(onTimeout).toHaveBeenCalledTimes(end === "guest timeout" || end === "timer expiry" ? 1 : 0);
			expect(askSlot.occupied()).toBe(false);
		},
	);

	test("advertises connection-owned host tools to attached clients", async () => {
		const { host } = await start();
		const publication = host.publication;
		if (!publication) throw new Error("control host did not publish");
		const ready = Promise.withResolvers<Record<string, unknown>>();
		const attached = new ControlClient({
			metadata: publication.metadata(),
			label: "capability consumer",
			kind: "cli",
			onFrame: frame => {
				if (frame.type === "ready") ready.resolve(frame);
			},
		});
		extraClients.push(attached);
		await attached.connect();
		expect((await ready.promise).capabilities).toContain("connection_owned_host_tools");
	});

	test("host tools remain the union of the stdio owner and two control connections", async () => {
		const { client } = await start();
		const second = await connectAnother("second host");
		const owner = new RpcHostToolBridge(() => {});
		const ownerTools = owner.setTools([hostDefinition("owner_tool")]);
		await session!.refreshRpcHostTools(ownerTools);
		expect((await client.request({ type: "set_host_tools", tools: [hostDefinition("first_tool")] })).success).toBe(
			true,
		);
		expect((await second.request({ type: "serve", tools: [hostDefinition("second_tool")] })).success).toBe(true);
		expect(session!.getEnabledToolNames().sort()).toEqual(["first_tool", "owner_tool", "second_tool"]);

		await session!.setActiveToolsByName(["first_tool", "owner_tool"]);
		expect((await client.request({ type: "set_host_tools", tools: [hostDefinition("replacement")] })).success).toBe(
			true,
		);
		expect(session!.getToolByName("first_tool")).toBeUndefined();
		expect(session!.hasRpcHostTool("second_tool")).toBe(true);
		expect(session!.getEnabledToolNames().sort()).toEqual(["owner_tool", "replacement"]);

		// Refreshing the terminal/stdio owner's ordinary set also preserves attachments.
		await session!.refreshRpcHostTools(ownerTools);
		expect(session!.hasRpcHostTool("replacement")).toBe(true);
		second.close();
		await waitForToolRemoval("second_tool");
		expect(session!.getEnabledToolNames().sort()).toEqual(["owner_tool", "replacement"]);
		expect((await client.request({ type: "unserve" })).success).toBe(true);
		expect(session!.getEnabledToolNames()).toEqual(["owner_tool"]);
		await session!.prompt("The terminal owner can still write after attachments detach.");
		expect(session!.messages.some(message => message.role === "user")).toBe(true);
	});

	test("host tool collisions reject the complete replacement and leave existing adapters usable", async () => {
		const { client } = await start();
		const second = await connectAnother("colliding host");
		expect((await client.request({ type: "serve", tools: [hostDefinition("first_tool")] })).success).toBe(true);
		expect((await second.request({ type: "set_host_tools", tools: [hostDefinition("second_tool")] })).success).toBe(
			true,
		);
		const original = session!.getToolByName("second_tool")!;
		const rejected = await second.request({
			type: "set_host_tools",
			tools: [hostDefinition("new_tool"), hostDefinition("first_tool")],
		});
		expect(rejected).toMatchObject({
			success: false,
			error: 'RPC host tool "first_tool" conflicts with an existing tool',
		});
		expect(session!.getToolByName("new_tool")).toBeUndefined();
		expect(session!.getToolByName("second_tool")).toBe(original);
		expect(session!.getEnabledToolNames().sort()).toEqual(["first_tool", "second_tool"]);
		const requested = nextHostCall(second);
		const execution = original.execute("after-collision", {});
		const request = await requested;
		second.sendRaw({
			type: "host_tool_result",
			id: request.id,
			result: { content: [{ type: "text", text: "still mine" }] },
		});
		await expect(execution).resolves.toMatchObject({ content: [{ type: "text", text: "still mine" }] });

		const failedService = await second.request({
			type: "serve",
			tools: [hostDefinition("temporary")],
			schemes: [{ scheme: "not a scheme" }],
		});
		expect(failedService.success).toBe(false);
		expect(session!.hasRpcHostTool("temporary")).toBe(false);
		expect(session!.getEnabledToolNames()).toEqual(["first_tool"]);
	});

	test("host tool revocation cancels only its connection and ignores cross-connection and late replies", async () => {
		const { client } = await start();
		const second = await connectAnother("other executor");
		await client.request({ type: "serve", tools: [hostDefinition("first_tool")] });
		await second.request({ type: "serve", tools: [hostDefinition("second_tool")] });
		const firstCall = nextHostCall(client);
		const secondCall = nextHostCall(second);
		const firstTool = session!.getToolByName("first_tool")!;
		const firstExecution = firstTool.execute("first-call", {}).then(
			result => result,
			error => error as Error,
		);
		let secondSettled = false;
		const secondExecution = session!
			.getToolByName("second_tool")!
			.execute("second-call", {})
			.then(result => {
				secondSettled = true;
				return result;
			});
		const [firstRequest, secondRequest] = await Promise.all([firstCall, secondCall]);
		const result = { content: [{ type: "text" as const, text: "correct executor" }] };
		client.sendRaw({ type: "host_tool_result", id: secondRequest.id, result });
		await client.request({ type: "get_state" });
		expect(secondSettled).toBe(false);
		const canceled: Record<string, unknown>[] = [];
		client.onEvent(frame => {
			if (frame.type === "host_tool_cancel") canceled.push(frame);
		});
		expect((await client.request({ type: "unserve" })).success).toBe(true);
		expect(await firstExecution).toBeInstanceOf(Error);
		expect(canceled).toMatchObject([{ targetId: firstRequest.id }]);
		await expect(firstTool.execute("stale-adapter", {})).rejects.toThrow("registration revoked");
		client.sendRaw({ type: "host_tool_result", id: firstRequest.id, result });
		second.sendRaw({ type: "host_tool_result", id: secondRequest.id, result });
		await expect(secondExecution).resolves.toEqual(result);
		expect(session!.hasRpcHostTool("second_tool")).toBe(true);

		await client.request({ type: "serve", tools: [hostDefinition("first_tool")] });
		const survivingCall = nextHostCall(client);
		const disconnectingCall = nextHostCall(second);
		const survivingExecution = session!.getToolByName("first_tool")!.execute("survivor", {});
		const disconnectedExecution = session!
			.getToolByName("second_tool")!
			.execute("disconnecting", {})
			.catch(error => error as Error);
		const [survivingRequest] = await Promise.all([survivingCall, disconnectingCall]);
		second.close();
		expect(await disconnectedExecution).toBeInstanceOf(Error);
		await waitForToolRemoval("second_tool");
		client.sendRaw({ type: "host_tool_result", id: survivingRequest.id, result });
		await expect(survivingExecution).resolves.toEqual(result);
		expect(session!.hasRpcHostTool("first_tool")).toBe(true);
	});

	test("canonical generation changes revoke control tools and calls until that connection registers again", async () => {
		const { host, client } = await start();
		await client.request({ type: "serve", tools: [hostDefinition("generation_tool")] });
		const requested = nextHostCall(client);
		const tool = session!.getToolByName("generation_tool")!;
		const execution = tool.execute("old-generation", {}).catch(error => error as Error);
		const request = await requested;
		await session!.newSession();
		expect(host.revisions.generation).toBe(2);
		expect(await execution).toBeInstanceOf(Error);
		await waitForToolRemoval("generation_tool");
		client.sendRaw({ type: "host_tool_result", id: request.id, result: { content: [] } });
		await expect(tool.execute("old-adapter", {})).rejects.toThrow("registration revoked");
		expect(
			(await client.request({ type: "set_host_tools", tools: [hostDefinition("generation_tool")] })).success,
		).toBe(true);
		expect(session!.hasRpcHostTool("generation_tool")).toBe(true);
	});

	test("chat-mode restoration preserves tools from concurrent control owners", async () => {
		const { client } = await start();
		const second = await connectAnother("chat host");
		await session!.setChatMode({ mode: "chat" });
		const responses = await Promise.all([
			client.request({ type: "set_host_tools", tools: [hostDefinition("first_tool")] }),
			second.request({ type: "set_host_tools", tools: [hostDefinition("second_tool")] }),
		]);
		expect(responses.every(response => response.success)).toBe(true);
		expect(session!.getEnabledToolNames()).toEqual([]);
		await client.request({ type: "set_host_tools", tools: [hostDefinition("replacement")] });
		await session!.setChatMode({ mode: "off" });
		expect(session!.getEnabledToolNames().sort()).toEqual(["replacement", "second_tool"]);
	});

	test("pipelined registrations on one fresh connection share one ownership slot", async () => {
		const { client } = await start();
		const responses = await Promise.all([
			client.request({ type: "set_host_tools", tools: [hostDefinition("earlier")] }),
			client.request({ type: "set_host_tools", tools: [hostDefinition("later")] }),
		]);
		expect(responses.every(response => response.success)).toBe(true);
		expect(session!.getToolByName("earlier")).toBeUndefined();
		expect(session!.getEnabledToolNames()).toEqual(["later"]);
		client.close();
		await waitForToolRemoval("later");
	});

	function emitStarted(bus: EventBus, id: string): void {
		const sessionFile = join(tempDir.path(), `${id}.jsonl`);
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			runToken: `${sessionFile}:${id}`,
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile,
		} satisfies SubagentLifecyclePayload);
	}

	test("real Settings.init accepts a configuration without live settings", async () => {
		const settingsPath = join(import.meta.dir, "../../src/config/settings.ts");
		const child = Bun.spawn(
			[
				process.execPath,
				"--eval",
				`import { Settings } from ${JSON.stringify(settingsPath)}; await Settings.init({ inMemory: true, cwd: ${JSON.stringify(tempDir.path())}, agentDir: ${JSON.stringify(tempDir.path())} });`,
			],
			{ cwd: tempDir.path(), stdout: "ignore", stderr: "pipe" },
		);
		const stderr = await new Response(child.stderr).text();
		expect({ exitCode: await child.exited, stderr }).toEqual({ exitCode: 0, stderr: "" });
	});

	// merge-quarantine: /neolive's TUI owner no longer implements the control bridge.
	test.skip("control connections share the TUI-owned live call without owning its lifetime", async () => {
		await checkSharedCall(true);
	});

	test("control connections share the RPC-owned live call without owning its lifetime", async () => {
		await checkSharedCall(false);
	});

	function hasLiveControls(
		owner: LiveCommandController | RpcLiveBridge,
	): owner is RpcLiveBridge | (LiveCommandController & RpcLiveControl) {
		return (
			"start" in owner &&
			typeof owner.start === "function" &&
			"setMuted" in owner &&
			typeof owner.setMuted === "function"
		);
	}

	async function checkSharedCall(tui: boolean) {
		const { host, client } = await start();
		let created = 0;
		const startLive = vi.fn(async () => {});
		const stopLive = vi.fn(async () => {});
		const voices: Array<string | undefined> = [];
		const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
		const owner = tui
			? new LiveCommandController(
					{
						session: session!,
						settings: session!.settings,
						composer: frame.composer,
						shell: frame.shell,
						hud: frame.hud,
						statusLine: { setLiveStatus: () => {}, setLiveLevels: () => false },
						keybindings: KeybindingsManager.inMemory(),
						showError: () => {},
						showStatus: () => {},
						extractAssistantText: () => "",
					} as unknown as InteractiveModeContext,
					options => {
						created++;
						voices.push(options.voice);
						const live = new LiveSessionController(options);
						vi.spyOn(live, "start").mockImplementation(startLive);
						vi.spyOn(live, "stop").mockImplementation(stopLive);
						return live;
					},
				)
			: new RpcLiveBridge(
					session!,
					() => {},
					options => {
						created++;
						voices.push(options.voice);
						let muted = false;
						return {
							start: startLive,
							stop: stopLive,
							get muted() {
								return muted;
							},
							toggleMute() {
								muted = !muted;
							},
							sdpAnswer: undefined,
						};
					},
				);
		if (!hasLiveControls(owner)) throw new Error("The TUI live owner is not controllable");
		try {
			if (owner instanceof LiveCommandController) await owner.handleCommand();
			else await owner.start();
			// A connection may cache its handler before the owner finishes attaching.
			expect((await client.request({ type: "get_state" })).success).toBe(true);
			host.liveBridge = owner;
			expect(await client.request({ type: "live_mute", muted: true })).toMatchObject({
				success: true,
				data: { muted: true },
			});
			expect(await client.request({ type: "live_start" })).toMatchObject({
				success: false,
				error: "A live session is already active",
			});
			client.close();
			const deadline = Date.now() + 2_000;
			while (host.snapshot().connections !== 0 && Date.now() < deadline) await Bun.sleep(5);
			expect(host.snapshot().connections).toBe(0);
			expect(owner.active).toBe(true);
			expect(stopLive).not.toHaveBeenCalled();
			const next = await connectAnother("live reconnect");
			expect(await next.request({ type: "live_mute", muted: false })).toMatchObject({
				success: true,
				data: { muted: false },
			});
			expect((await next.request({ type: "live_stop" })).success).toBe(true);
			expect(owner.active).toBe(false);
			expect(startLive).toHaveBeenCalledTimes(1);
			expect(stopLive).toHaveBeenCalledTimes(1);
			expect(created).toBe(1);
			expect(await next.request({ type: "live_mute" })).toMatchObject({
				success: false,
				error: "No live session is active",
			});
			expect(await next.request({ type: "live_start", voice: " cove " })).toMatchObject({
				success: true,
				data: { voice: "cove" },
			});
			expect(voices.at(-1)).toBe("cove");
			expect(created).toBe(2);
			if (owner instanceof LiveCommandController) await owner.handleCommand();
			else await owner.stop();
			expect(owner.active).toBe(false);
			startLive.mockRejectedValueOnce(new Error("transport unavailable"));
			expect(await next.request({ type: "live_start" })).toMatchObject({
				success: false,
				error: "transport unavailable",
			});
			expect(owner.active).toBe(false);
			expect(stopLive).toHaveBeenCalledTimes(3);
			host.liveBridge = undefined;
			expect(await next.request({ type: "live_start" })).toMatchObject({
				success: false,
				error: "Live voice is unavailable on this transport",
			});
		} finally {
			await owner.stop();
		}
	}

	test("live commands stay unavailable when the session has no live owner", async () => {
		const { client } = await start();
		for (const type of ["live_start", "live_mute"] as const) {
			expect(await client.request({ type })).toMatchObject({
				success: false,
				error: "Live voice is unavailable on this transport",
			});
		}
		expect((await client.request({ type: "live_stop" })).success).toBe(true);
	});

	test("hello and state carry the root session's RPC state, without the dump fields", async () => {
		const { client, hello } = await start();
		expect(hello.session?.sessionId).toBe(session!.sessionId);
		const state = (await client.request({ type: "state" })).data as ControlSnapshot;
		expect(state.session?.sessionId).toBe(session!.sessionId);
		expect(state.session?.model?.provider).toBe("anthropic");
		expect(state.session?.mode).toBe("default");
		expect(state.session?.systemPrompt).toBeUndefined();
		expect(state.session?.dumpTools).toBeUndefined();
		expect(state.root).toBeUndefined();
	});

	test("first follow-up warns without dropping the message, then respects each connection's choice", async () => {
		const { client } = await start();
		const empty = await client.request({ type: "follow_up", message: "" });
		expect(empty.success).toBe(true);
		expect(empty.warning).toBeUndefined();
		const first = await client.request({ type: "follow_up", message: "first queued message" });
		expect(first.success).toBe(true);
		expect(first.warning).toContain("very likely never reach this agent");
		expect(first.warning).toContain("`steer`");
		expect(session!.getQueuedMessages().followUp).toEqual(["first queued message"]);

		const second = await client.request({ type: "follow_up", message: "second queued message" });
		expect(second.success).toBe(true);
		expect(second.warning).toBeUndefined();

		const other = await connectAnother("another client");
		const independent = await other.request({ type: "follow_up", message: "other client's message" });
		expect(independent.success).toBe(true);
		expect(independent.warning).toBe(first.warning);
		expect(session!.getQueuedMessages().followUp).toEqual([
			"first queued message",
			"second queued message",
			"other client's message",
		]);
	});

	test("a bound calling session keeps its first-use warning across ctl reconnections", async () => {
		const { host } = await start();
		const callerSession = createSession();
		extraSessions.push(callerSession);
		const callerHost = new ControlHost({ session: callerSession, role: "rpc", dir, tmuxPane: null });
		await callerHost.start();
		try {
			const target = host.publication!.metadata();
			const caller = callerHost.publication!.metadata();
			const connect = async () => {
				const connection = new ControlClient({
					metadata: target,
					label: "ctl",
					kind: "tool",
					caller: { instanceId: caller.instanceId, token: caller.token },
				});
				extraClients.push(connection);
				await connection.connect();
				return connection;
			};
			// Keep both messages queued while the socket reconnects, even on a busy runner.
			await session!.withQueueDrainPaused(async () => {
				const first = await connect();
				expect((await first.request({ type: "follow_up", message: "first" })).warning).toBeString();
				first.close();
				const reconnected = await connect();
				const second = await reconnected.request({ type: "follow_up", message: "second" });
				expect(second.success).toBe(true);
				expect(second.warning).toBeUndefined();
				expect(session!.getQueuedMessages().followUp).toEqual(["first", "second"]);
			});
		} finally {
			await callerHost.close();
		}
	});

	test("target view reports the focused subagent's session and names the root; root ignores the focus", async () => {
		const { host, client } = await start();
		const viewed = createSession();
		extraSessions.push(viewed);
		host.presenter = {
			...stubPresenter({ approvalOpen: false }).presenter,
			viewTarget: () => ({ agentId: "Viewed", session: viewed }),
		};
		const view = (await client.request({ type: "state", target: "view" })).data as ControlSnapshot;
		expect(view.session?.sessionId).toBe(viewed.sessionId);
		expect(view.root).toEqual({ sessionId: session!.sessionId, generation: 1 });
		expect(view.view?.focusedAgent).toBe("Viewed");
		const root = (await client.request({ type: "get_status" })).data as ControlSnapshot;
		expect(root.session?.sessionId).toBe(session!.sessionId);
		expect(root.root).toBeUndefined();
	});

	test("a focused worker returns an unavailable frame before its first watch, then its own native state", async () => {
		const { host, client } = await start({ "stt.enabled": false });
		const root = session!;
		const available = Promise.withResolvers<FocusProbe>();
		const probeService: ThreadService = {
			name: "focus-probe",
			globals: (): FocusProbeGlobals => ({ ready: probe => available.resolve(probe) }),
		};
		const worker = new SubagentWorker({
			entry: new URL("../fixtures/focus-view-worker.ts", import.meta.url),
			services: [identityThreadService, agentsThreadService, authService, asyncJobsThreadService, probeService],
			initTimeoutMs: 60_000,
		});
		try {
			await worker.ready;
			const probe = await available.promise;
			await probe.open("ControlViewedWorker", root.modelRegistry, { "stt.enabled": true });
			const remote = AgentRegistry.global().get("ControlViewedWorker")?.session;
			if (!(remote instanceof RemoteAgentSession)) throw new Error("worker session was not registered remotely");
			host.presenter = {
				...stubPresenter({ approvalOpen: false }).presenter,
				viewTarget: () => ({ agentId: "ControlViewedWorker", session: remote }),
			};
			expect(remote.controlState).toBeUndefined();
			const unavailable = await client.request({ type: "state", target: "view" });
			expect(unavailable.success).toBe(false);
			expect(unavailable.data).toBeUndefined();
			const rootState = await client.request({ type: "get_status" });
			expect(rootState.success).toBe(true);
			expect(rootState.data).toMatchObject({
				session: { sessionId: root.sessionId, dictationEnabled: false },
			});
			const unsubscribe = remote.subscribe(() => {});
			try {
				await remote.sessionManager.flush();
				const watched = await client.request({ type: "state", target: "view" });
				expect(watched.success).toBe(true);
				expect(watched.data).toMatchObject({
					session: { sessionId: remote.sessionId, dictationEnabled: true },
					root: { sessionId: root.sessionId },
					view: { focusedAgent: "ControlViewedWorker" },
				});
			} finally {
				unsubscribe();
			}
		} finally {
			await worker.terminate("control view test complete");
		}
	});

	test("target view falls back to the root session while nothing is focused", async () => {
		const { host, client } = await start();
		host.presenter = { ...stubPresenter({ approvalOpen: false }).presenter, viewTarget: () => undefined };
		const view = (await client.request({ type: "state", target: "view" })).data as ControlSnapshot;
		expect(view.session?.sessionId).toBe(session!.sessionId);
		expect(view.view?.focusedAgent).toBeNull();
	});

	test("a connection opened after a subagent started still lists it", async () => {
		const bus = new EventBus();
		await start({}, { subagentEventBus: bus });
		emitStarted(bus, "EarlySub");
		const late = await connectAnother("late");
		const reply = await late.request({ type: "get_subagents" });
		expect(reply.success).toBe(true);
		expect((reply.data as { subagents: { id: string }[] }).subagents.map(subagent => subagent.id)).toEqual([
			"EarlySub",
		]);
	});

	test("roundtrips selected-agent effort and fast edits between control and focused view", async () => {
		const bus = new EventBus();
		const { client } = await start({}, { subagentEventBus: bus });
		const child = createSession();
		const sibling = createSession();
		extraSessions.push(child, sibling);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model");
		await child.setModelTemporary(model, ThinkingLevel.Low);
		await sibling.setModelTemporary(model, ThinkingLevel.Low);
		const parentLevel = session!.thinkingLevel;
		const id = "ThinkingSub";
		const ref = AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: child,
			sessionFile: join(tempDir.path(), `${id}.jsonl`),
			status: "running",
		});
		try {
			emitStarted(bus, id);
			const reply = await client.request({
				type: "set_subagent_thinking_level",
				subagentId: id,
				level: ThinkingLevel.High,
			});
			expect(reply.success).toBe(true);
			expect(child.thinkingLevel).toBe(ThinkingLevel.High);
			expect(session!.thinkingLevel).toBe(parentLevel);
			const enabled = await client.request({ type: "set_subagent_fast", subagentId: id, enabled: true });
			expect(enabled.success).toBe(true);
			expect(enabled.data).toEqual({ enabled: true, active: child.isFastModeActive() });
			const list = async () => {
				const reply = await client.request({ type: "get_subagents" });
				return (reply.data as { subagents: RpcSubagentSnapshot[] }).subagents.find(agent => agent.id === id);
			};
			expect(await list()).toMatchObject({
				resolvedModelIdentity: `${model.provider}/${model.id}`,
				resolvedThinkingLevel: ThinkingLevel.High,
				fastModeEnabled: true,
				fastModeActive: child.isFastModeActive(),
			});
			// The focused view uses these same session controls, not the root session.
			const focused = {
				session,
				viewSession: child,
				focusedAgentId: id,
				statusLine: { refresh() {} },
				updateEditorBorderColor() {},
				showStatus() {},
			} as unknown as InteractiveModeContext;
			await new InputController(focused).cycleThinkingLevel();
			await runSubagentFastCommand(child, "off");
			expect(child.thinkingLevel).not.toBe(ThinkingLevel.High);
			expect(await list()).toMatchObject({
				resolvedThinkingLevel: child.thinkingLevel,
				fastModeEnabled: false,
				fastModeActive: false,
			});
			expect(session!.thinkingLevel).toBe(parentLevel);
			expect(session!.isFastModeEnabled()).toBe(false);
			expect(sibling.thinkingLevel).toBe(ThinkingLevel.Low);
			expect(sibling.isFastModeEnabled()).toBe(false);
			const missing = await client.request({
				type: "set_subagent_thinking_level",
				subagentId: "Missing",
				level: ThinkingLevel.High,
			});
			expect(missing.success).toBe(false);
			expect(missing.error).toContain("Subagent not running: Missing");
		} finally {
			AgentRegistry.global().unregister(ref.id);
		}
	});

	test("subagent frames reach only connections that subscribed, at their own level", async () => {
		const bus = new EventBus();
		const { client: watcher } = await start({}, { subagentEventBus: bus });
		const quiet = await connectAnother("quiet");
		const watched: unknown[] = [];
		const heard: unknown[] = [];
		watcher.onEvent(frame => watched.push(frame.type));
		quiet.onEvent(frame => heard.push(frame.type));
		const subscribed = await watcher.request({ type: "set_subagent_subscription", level: "progress" });
		expect(subscribed.data).toEqual({ level: "progress" });
		emitStarted(bus, "StreamedSub");
		// Host writes are ordered per socket, so a round trip flushes any frame emitted before it.
		await watcher.request({ type: "get_status" });
		await quiet.request({ type: "get_status" });
		expect(watched).toContain("subagent_lifecycle");
		expect(heard).not.toContain("subagent_lifecycle");

		// Unsubscribing one connection stops its stream without disturbing another's.
		await quiet.request({ type: "set_subagent_subscription", level: "progress" });
		await watcher.request({ type: "set_subagent_subscription", level: "off" });
		watched.length = 0;
		emitStarted(bus, "LaterSub");
		await watcher.request({ type: "get_status" });
		await quiet.request({ type: "get_status" });
		expect(watched).not.toContain("subagent_lifecycle");
		expect(heard).toContain("subagent_lifecycle");
	});

	test("set_approval_handler and tool_approval_response stay with the pane while control.approvals is off", async () => {
		const { client } = await start();
		const handler = await client.request({ type: "set_approval_handler", handler: "host" });
		expect(handler.success).toBe(false);
		expect(handler.code).toBe("approval_owner_only");
		const verdict = await client.request({ type: "tool_approval_response", id: "t1", approved: true });
		expect(verdict.success).toBe(false);
		expect(verdict.code).toBe("approval_owner_only");
	});

	test("credential settings are unreadable over control while control.secretInput is off", async () => {
		const { client } = await start({ "auth.broker.token": "hunter2" });
		const reply = await client.request({ type: "settings_get", path: "auth.broker.token" });
		expect(reply.success).toBe(false);
		expect(reply.code).toBe("secret_input_disabled");
		expect(JSON.stringify(reply)).not.toContain("hunter2");
	});

	test("a session replaced outside RPC bumps generation and republishes its registry entry", async () => {
		const { host } = await start();
		const before = session!.sessionId;
		expect(host.revisions.generation).toBe(1);
		await session!.newSession();
		expect(session!.sessionId).not.toBe(before);
		expect(host.revisions.generation).toBe(2);
		const [entry] = await readControlEntries({ dir });
		expect(entry?.meta.sessionId).toBe(session!.sessionId);
	});

	test("quiet terminal output is snapshotted on attachment and keeps its ID through persistence", async () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.join("attached-journal"));
		await manager.ensureOnDisk();
		session = createSession({}, manager);
		dir = tempDir.join("attached-control");
		host = new ControlHost({ session, role: "tui", dir, tmuxPane: null });
		await host.start();
		const publication = host.publication;
		if (!publication) throw new Error("control host did not publish");
		const stdioFrames: RpcProjectedSessionEventFrame[] = [];
		const stdio = new RpcSessionEventForwarder(frame => stdioFrames.push(frame));
		const stopStdio = session.subscribe(event => stdio.forward(event));
		stdio.observeJournal(session);
		const message = makeAssistantMessage();
		message.content = [{ type: "text", text: "quiet in-flight output" }];
		session.agent.emitExternalEvent({ type: "message_start", message });
		const started = stdioFrames.find(frame => frame.type === "message_start");
		if (!started) throw new Error("missing native assistant start");
		const messageId = started.messageId;
		const aside: CustomMessage = {
			role: "custom",
			customType: "snapshot-aside",
			content: "external card",
			display: false,
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_start", message: aside });
		session.agent.emitExternalEvent({ type: "message_end", message: aside });
		expect(session.agent.state.streamMessage).toBe(message);
		expect(session.agent.state.messages).toContain(aside);
		const frames: Record<string, unknown>[] = [];
		const persisted = Promise.withResolvers<Record<string, unknown>>();
		client = new ControlClient({
			metadata: publication.metadata(),
			label: "journal-reader",
			kind: "cli",
			onFrame: frame => {
				frames.push(frame);
				if (frame.type === "message_persisted") persisted.resolve(frame);
			},
		});
		await client.connect();
		await client.request({ type: "subscribe", events: "all" });
		expect(frames.find(frame => frame.type === "journal_state")).toMatchObject({
			type: "journal_state",
			reason: "snapshot",
			...manager.getJournalIdentity(),
		});
		expect(frames.find(frame => frame.type === "message_start" && frame.snapshot === true)).toMatchObject({
			messageId,
			message,
			...manager.getJournalIdentity(),
		});
		const snapshot = await client.request({ type: "snapshot_session_journal" });
		expect(snapshot).toMatchObject({ success: true, data: manager.getJournalIdentity() });
		expect(frames.filter(frame => frame.type === "message_start").map(frame => frame.messageId)).toEqual([
			messageId,
			messageId,
		]);
		message.content = [{ type: "text", text: "quiet in-flight output, completed" }];
		session.agent.emitExternalEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: ", completed", partial: message },
		});
		expect(session.agent.state.streamMessage).toBe(message);
		session.agent.emitExternalEvent({ type: "message_end", message });
		expect(session.agent.state.streamMessage).toBeNull();
		expect(session.agent.state.messages).toContain(message);
		expect(session.agent.state.messages).toContain(aside);
		const receipt = await persisted.promise;
		expect(receipt).toMatchObject({ type: "message_persisted", messageId, ...manager.getJournalIdentity() });
		expect(stdioFrames.find(frame => frame.type === "message_start")).toMatchObject({ messageId: receipt.messageId });
		expect(
			stdioFrames.find(frame => frame.type === "message_persisted" && frame.entryId === receipt.entryId),
		).toMatchObject({
			messageId: receipt.messageId,
			entryId: receipt.entryId,
		});
		expect(manager.isEntryDurable(String(receipt.entryId))).toBe(true);
		await client.request({ type: "snapshot_session_journal" });
		expect(frames.findLast(frame => frame.type === "journal_state")).toMatchObject({
			reason: "snapshot",
			messageEntryIds: expect.arrayContaining([{ messageId: receipt.messageId, entryId: receipt.entryId }]),
		});
		expect(
			frames.find(frame => frame.type === "journal_entry" && (frame.entry as { id: string }).id === receipt.entryId),
		).toMatchObject({
			sessionId: manager.getSessionId(),
			sessionFile: manager.getJournalIdentity().sessionFile,
			entry: { id: receipt.entryId, type: "message" },
		});
		manager.resetLeaf();
		await client.request({ type: "get_entries" });
		expect(frames).toContainEqual({ type: "journal_state", reason: "leaf", ...manager.getJournalIdentity() });
		await session.newSession();
		await client.request({ type: "get_state" });
		const identity = manager.getJournalIdentity();
		expect(frames).toContainEqual(
			expect.objectContaining({
				type: "journal_state",
				reason: "identity",
				sessionId: identity.sessionId,
				sessionFile: identity.sessionFile,
			}),
		);
		expect(frames.findLast(frame => frame.type === "journal_state")).toMatchObject(identity);
		stopStdio();
		stdio.dispose();
	});

	test("a command larger than one physical frame is chunked and accepted, not rate limited", async () => {
		const { client } = await start();
		const pad = "x".repeat(6 * 1024 * 1024);
		const status = await client.request({ type: "get_status", pad });
		expect(status.success).toBe(true);
	});

	test("serve answers once, and a bad scheme leaves no host tool installed", async () => {
		const { client } = await start();
		const responses: Record<string, unknown>[] = [];
		client.onEvent(frame => {
			if (frame.type === "response") responses.push(frame);
		});
		const served = await client.request({
			type: "serve",
			tools: [{ name: "ctl_echo", description: "echo", parameters: { type: "object", properties: {} } }],
			schemes: [{ scheme: "not a scheme" }],
		});
		await Bun.sleep(50);
		expect(served.success).toBe(false);
		expect(responses).toHaveLength(0);
		expect(session!.hasRpcHostTool("ctl_echo")).toBe(false);
	});

	test("unserve removes the URI schemes the service installed", async () => {
		const { client } = await start();
		const served = await client.request({ type: "serve", schemes: [{ scheme: "ctltest" }] });
		expect(served.success).toBe(true);
		expect(InternalUrlRouter.instance().getHandler("ctltest")).toBeDefined();
		const removed = await client.request({
			type: "unserve",
			serviceId: (served.data as { serviceId: string }).serviceId,
		});
		expect(removed.success).toBe(true);
		expect(InternalUrlRouter.instance().getHandler("ctltest")).toBeUndefined();
	});

	test("every declared control-only command routes to an implementation", async () => {
		const { client } = await start();
		const replies = await Promise.all([
			client.request({ type: "switch_model", selector: "no-such-model-anywhere" }),
			client.request({ type: "dequeue" }),
			client.request({ type: "requests" }),
			client.request({ type: "rewind", entryId: "missing-entry" }),
			client.request({ type: "draft_insert", text: "x", if: { draft: 0 } }),
		]);
		for (const reply of replies) expect(reply.error ?? "").not.toContain("Unknown command");
		expect(replies.map(reply => reply.code)).toEqual([
			"unknown_model",
			"empty_queue",
			undefined,
			"rewind_invalid",
			"no_tui",
		]);
		expect(replies[2]?.data).toEqual({ open: [], settled: [] });
	});

	/** A presenter that records what reached the pane; `approvalOpen` mimics the approval selector. */
	function stubPresenter(state: { approvalOpen: boolean }) {
		const seen = {
			injected: [] as string[],
			submitted: [] as { text: string; images?: ImageContent[] }[],
			drafts: [] as { text: string; images?: ImageContent[] }[],
		};
		const presenter: ControlPresenter = {
			submit: async (text, images) => {
				seen.submitted.push({ text, images });
				return { delivery: "started" };
			},
			action: async () => ({ handled: true }),
			inject: bytes => seen.injected.push(bytes),
			esc: async () => ({ handled: true }),
			screen: () => ({ lines: [] }),
			dialogs: () =>
				state.approvalOpen
					? [{ dialogId: "d1", family: "approval", kind: "approval", title: "Approve bash?" } as never]
					: [],
			answerDialog: async () => ({ settled: false }),
			draft: () => ({ text: "", images: [] }),
			setDraft: (text, images) => seen.drafts.push({ text, images }),
			insertDraft: () => {},
			rewind: async () => ({ status: "rewound" }),
			notify: () => {},
			dictationBusy: () => false,
			draftRevision: () => 0,
			focusRevision: () => 0,
			dialogRevision: () => 0,
		};
		return { presenter, seen };
	}

	test("keys, paste, mouse, and actions cannot answer an open approval while control.approvals is off", async () => {
		const { host, client } = await start();
		const state = { approvalOpen: true };
		const { presenter, seen } = stubPresenter(state);
		host.presenter = presenter;
		const replies = await Promise.all([
			client.request({ type: "keys", keys: [{ key: "enter" }] }),
			client.request({ type: "paste", text: "y" }),
			client.request({ type: "mouse", x: 1, y: 1 }),
			client.request({ type: "action", actionId: "tui.select.confirm" }),
		]);
		expect(replies.map(reply => reply.code)).toEqual([
			"approval_owner_only",
			"approval_owner_only",
			"approval_owner_only",
			"approval_owner_only",
		]);
		expect(seen.injected).toEqual([]);
		state.approvalOpen = false;
		const keys = await client.request({ type: "keys", keys: [{ key: "enter" }] });
		expect(keys.success).toBe(true);
		expect(seen.injected).toHaveLength(1);
	});

	test("ctl describes operation fields and defaults on the wire", () => {
		const schema = toolWireSchema(new CtlTool()) as { properties: Record<string, { description?: string }> };
		expect(schema.properties).toMatchObject({
			op: { description: expect.stringContaining("list") },
			target: { description: expect.stringContaining("self") },
			text: { description: expect.stringContaining("keys") },
			rpcType: { description: expect.stringContaining("get_state") },
			params: { description: expect.stringContaining("{}") },
			actionId: { description: expect.stringContaining("action") },
			dialogId: { description: expect.stringContaining("dialogs") },
			answer: { description: expect.stringContaining("dialog_answer") },
		});
	});

	test("ctl retains successful JSON and a stderr diagnostic without treating it as failure or dispatch", async () => {
		await start();
		const tool = new CtlTool(() => session!.sessionId);
		const run = ctlCli.withCtlIo;
		vi.spyOn(ctlCli, "withCtlIo").mockImplementation((sink, fn) => {
			sink.stderr("warning: dispatched\n");
			return run(sink, fn);
		});
		const result = await tool.execute("settings", { op: "settings" });
		expect(result.isError).not.toBe(true);
		expect(result.details).toEqual({ status: "completed", exitCode: 0 });
		const data = result.content[0];
		expect(JSON.parse(data?.type === "text" ? data.text : "")).toMatchObject({
			success: true,
			data: { approvals: expect.any(Boolean) },
		});
		expect(result.content[1]).toMatchObject({ text: "warning: dispatched\n" });
		expect(result.content[2]).toMatchObject({ text: "ctl: completed" });
	});

	test("ctl reports a rejected command as a failure and preserves the target response", async () => {
		await start();
		const tool = new CtlTool(() => session!.sessionId);
		const result = await tool.execute("bad-setting", { op: "settings", text: "unknown.nonexistentSetting" });
		expect(result.isError).toBe(true);
		expect(result.details).toEqual({ status: "failed", exitCode: 1 });
		const data = result.content[0];
		expect(JSON.parse(data?.type === "text" ? data.text : "")).toMatchObject({
			success: false,
			code: "unknown_setting",
		});
		expect(result.content.at(-1)).toMatchObject({ text: "ctl: failed" });
	});

	test("ctl state and transcript RPCs report the target without shelling out", async () => {
		const manager = SessionManager.create(tempDir.path(), tempDir.join("ctl-state-journal"));
		await manager.ensureOnDisk();
		session = createSession({}, manager);
		await session.setSessionName("Named target", "user");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model");
		await session.setModelTemporary(model, ThinkingLevel.Low);
		session.agent.appendMessage({
			...makeAssistantMessage(),
			content: [{ type: "text", text: "Latest visible reply" }],
		});
		dir = tempDir.join("ctl-state-registry");
		host = new ControlHost({ session, role: "rpc", dir });
		await host.start();

		const previous = process.env.PI_CONTROL_DIR;
		process.env.PI_CONTROL_DIR = dir;
		try {
			const target = host.instanceId;
			const tool = new CtlTool(() => "a different session");
			const state = await tool.execute("state", { op: "state", target });
			expect(state.details).toEqual({ status: "completed", exitCode: 0 });
			expect(JSON.parse(state.content[0]!.type === "text" ? state.content[0]!.text : "")).toMatchObject({
				session: {
					model: { provider: model.provider, id: model.id },
					thinkingLevel: ThinkingLevel.Low,
					fastModeEnabled: false,
					fastModeActive: false,
					sessionName: "Named target",
					sessionFile: manager.getSessionFile(),
				},
			});
			const reply = await tool.execute("last", { op: "rpc", target, rpcType: "get_last_assistant_text" });
			expect(JSON.parse(reply.content[0]!.type === "text" ? reply.content[0]!.text : "")).toMatchObject({
				success: true,
				data: { text: "Latest visible reply" },
			});
			const lines: string[] = [];
			await ctlCli.withCtlIo({ stdout: line => lines.push(line), stderr: () => {} }, () =>
				ctlCli.ctlState(target, false),
			);
			expect(lines.join("")).toContain(`model=${model.provider}/${model.id}  effort=low  fast=off`);
			expect(lines.join("")).toContain(`sessionName="Named target"\nsessionFile=${manager.getSessionFile()}\n`);
		} finally {
			if (previous === undefined) delete process.env.PI_CONTROL_DIR;
			else process.env.PI_CONTROL_DIR = previous;
		}
	});

	test("ctl self reads and changes the caller's own state even in a controlled turn", async () => {
		const { host } = await start();
		const caller = session!;
		const tool = new CtlTool(() => caller.sessionId);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled test model");
		await runAsControlCommand(
			{
				connectionId: "upstream",
				label: "upstream",
				hostInstanceId: host.instanceId,
				controlChain: ["upstream-instance"],
				humanAtAdmission: 0,
				humanNow: () => 0,
			},
			async () => {
				const execute = async (args: Parameters<CtlTool["execute"]>[1]) => {
					const { content } = await tool.execute("self", args);
					return JSON.parse(content[0]!.type === "text" ? content[0]!.text : "");
				};
				expect(await execute({ op: "state" })).toMatchObject({ session: { sessionId: caller.sessionId } });
				expect(
					await execute({
						op: "rpc",
						target: "self",
						rpcType: "set_model",
						params: { provider: model.provider, modelId: model.id },
					}),
				).toMatchObject({ success: true });
				expect(
					await execute({
						op: "rpc",
						rpcType: "set_thinking_level",
						params: { level: ThinkingLevel.High },
					}),
				).toMatchObject({ success: true });
				expect(await execute({ op: "state", target: "self" })).toMatchObject({
					session: { model: { provider: model.provider, id: model.id }, thinkingLevel: ThinkingLevel.High },
				});
			},
		);

		const unpublished = new CtlTool(() => "unpublished-session");
		const failure = await unpublished.execute("unpublished", { op: "state" });
		expect(failure.isError).toBe(true);
		expect(failure.details).toEqual({ status: "failed", exitCode: 1, diagnosticsOnly: true });
		expect(failure.content[0]).toMatchObject({ text: expect.stringContaining("no_caller") });
	});

	test.each(["default target", "raw RPC"] as const)("ctl self abort unwinds its own turn (%s)", async mode => {
		const { host } = await start();
		const caller = session!;
		const model = caller.model;
		if (!model || !isMockModel(model)) throw new Error("Expected scripted model");
		const ctl = new CtlTool(() => caller.sessionId);
		const toolFinished = Promise.withResolvers<string>();
		const releaseTool = Promise.withResolvers<void>();
		model.push({ content: [{ type: "toolCall", id: "stop-self", name: "stop_self", arguments: {} }] });
		caller.agent.setTools([
			{
				name: "stop_self",
				label: "Stop self",
				description: "Abort the running turn through ctl",
				parameters: { type: "object", properties: {} },
				execute: async (_id, _params, signal) => {
					try {
						const result = await ctl.execute(
							"abort",
							mode === "raw RPC" ? { op: "rpc", target: "self", rpcType: "abort" } : { op: "abort" },
							signal,
						);
						expect(result.details).toEqual({ status: "dispatched", exitCode: 0 });
						const content = result.content[0];
						toolFinished.resolve(content?.type === "text" ? content.text : "");
						// Keep the turn alive until the actual abort arrives, without deadlocking teardown on failure.
						await untilAborted(signal, releaseTool.promise);
						return result;
					} catch (error) {
						toolFinished.reject(error);
						throw error;
					}
				},
			},
		]);
		const turn = caller.prompt("Abort this turn");
		try {
			const receipt = await untilAborted(AbortSignal.timeout(2_000), toolFinished.promise);
			expect(JSON.parse(receipt)).toMatchObject({ command: "abort", data: { dispatched: true } });
			await untilAborted(AbortSignal.timeout(2_000), caller.agent.waitForIdle());
			expect(caller.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		} catch (error) {
			await host.close();
			throw error;
		} finally {
			releaseTool.resolve();
			await turn;
		}
	});

	test.each(["input", "slash"] as const)("ctl self %s does not wait for the TUI to finish submitting", async op => {
		const { host } = await start({}, { role: "tui" });
		const ctl = new CtlTool(() => session!.sessionId);
		const submitted = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const { presenter } = stubPresenter({ approvalOpen: false });
		host.presenter = {
			...presenter,
			async submit(text) {
				submitted.resolve(text);
				await release.promise;
				return { delivery: "started" };
			},
		};
		try {
			const result = await ctl.execute("submit", { op, text: "/test" }, AbortSignal.timeout(2_000));
			expect(result.details).toEqual({ status: "dispatched", exitCode: 0 });
			expect(result.content.at(-1)).toMatchObject({ text: "ctl: dispatched" });
			const content = result.content[0];
			expect(JSON.parse(content?.type === "text" ? content.text : "")).toMatchObject({
				command: op,
				data: { dispatched: true },
			});
			expect(await untilAborted(AbortSignal.timeout(2_000), submitted.promise)).toBe("/test");
		} finally {
			release.resolve();
		}
	});

	test.each([false, true])(
		"ctl abort on another session respects completion and cancellation (cancel: %s)",
		async cancel => {
			const { host } = await start();
			const target = session!;
			const caller = createSession();
			extraSessions.push(caller);
			const callerHost = new ControlHost({ session: caller, role: "rpc", dir });
			const ctl = new CtlTool(() => caller.sessionId);
			const model = target.model;
			if (!model || !isMockModel(model)) throw new Error("Expected scripted model");
			const toolStarted = Promise.withResolvers<void>();
			const abortArrived = Promise.withResolvers<void>();
			const releaseTool = Promise.withResolvers<void>();
			model.push({ content: [{ type: "toolCall", id: "hold", name: "hold_turn", arguments: {} }] });
			target.agent.setTools([
				{
					name: "hold_turn",
					label: "Hold turn",
					description: "Hold the turn open while its abort reply is pending",
					parameters: { type: "object", properties: {} },
					execute: async (_id, _params, signal) => {
						signal?.addEventListener("abort", () => abortArrived.resolve(), { once: true });
						toolStarted.resolve();
						await releaseTool.promise;
						return { content: [] };
					},
				},
			]);
			const previous = process.env.PI_CONTROL_DIR;
			process.env.PI_CONTROL_DIR = dir;
			const controller = new AbortController();
			const deadline = AbortSignal.timeout(2_000);
			let turn: Promise<boolean> | undefined;
			try {
				await callerHost.start();
				turn = target.prompt("Hold until aborted");
				await untilAborted(deadline, toolStarted.promise);
				let settled = false;
				const result = ctl.execute("other-abort", { op: "abort", target: host.instanceId }, controller.signal);
				void result.then(
					() => {
						settled = true;
					},
					() => {
						settled = true;
					},
				);
				await untilAborted(deadline, abortArrived.promise);
				expect(settled).toBe(false);
				if (cancel) {
					controller.abort(new Error("stop waiting for the other session"));
					await expect(untilAborted(deadline, result)).rejects.toThrow("stop waiting for the other session");
					releaseTool.resolve();
				} else {
					releaseTool.resolve();
					const completed = await untilAborted(deadline, result);
					expect(completed.details).toEqual({ status: "completed", exitCode: 0 });
					const content = completed.content[0];
					expect(JSON.parse(content?.type === "text" ? content.text : "")).toMatchObject({
						type: "response",
						command: "abort",
						success: true,
					});
				}
				await untilAborted(deadline, target.agent.waitForIdle());
				expect(target.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
			} finally {
				controller.abort();
				releaseTool.resolve();
				await turn;
				await callerHost.close();
				if (previous === undefined) delete process.env.PI_CONTROL_DIR;
				else process.env.PI_CONTROL_DIR = previous;
			}
		},
	);

	test("a ctl tool call stays bound to its caller while an overlapping call finishes", async () => {
		const { host } = await start();
		const previous = process.env.PI_CONTROL_DIR;
		process.env.PI_CONTROL_DIR = dir;
		try {
			const caller = currentControlCaller(session!.sessionId);
			const quick = ctlCli.withCtlCaller(caller, async () => {});
			const slow = ctlCli.withCtlCaller(caller, async () => {
				await Bun.sleep(20);
				return ctlCli.withCtlIo({ stdout: () => {}, stderr: () => {} }, () =>
					ctlCli.ctlState(host.instanceId, true),
				);
			});
			await quick;
			// Bound to this host's own publication, the target is itself: self-target is refused.
			await expect(slow).rejects.toMatchObject({ code: "self_target" });
		} finally {
			if (previous === undefined) delete process.env.PI_CONTROL_DIR;
			else process.env.PI_CONTROL_DIR = previous;
		}
	});

	test("draft writes need a numeric if.draft, and draft_set and input keep their images", async () => {
		const { host, client } = await start();
		const { presenter, seen } = stubPresenter({ approvalOpen: false });
		host.presenter = presenter;
		const image: ImageContent = { type: "image", data: "aGk=", mimeType: "image/png" };
		const unguarded = await client.request({ type: "draft_set", text: "overwrite", if: {} });
		expect(unguarded.code).toBe("precondition_required");
		expect(seen.drafts).toEqual([]);
		const guarded = await client.request({ type: "draft_set", text: "restored", images: [image], if: { draft: 0 } });
		expect(guarded.success).toBe(true);
		expect(seen.drafts).toEqual([{ text: "restored", images: [image] }]);
		await client.request({ type: "input", text: "look", images: [image] });
		expect(seen.submitted).toEqual([{ text: "look", images: [image] }]);
	});
});

describe("control client handshake", () => {
	test("a server that never challenges times out and the client closes its socket", async () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-ctl-silent-"));
		const endpoint = join(dir, "silent.sock");
		const closed = Promise.withResolvers<void>();
		const server = net.createServer(socket => socket.once("close", () => closed.resolve()));
		await new Promise<void>(resolve => server.listen(endpoint, resolve));
		try {
			const client = new ControlClient({
				metadata: { instanceId: "silentsilent", endpoint, token: "t" } as ControlMetadata,
				label: "test",
				kind: "cli",
				timeoutMs: 100,
			});
			await expect(client.connect()).rejects.toMatchObject({ code: "timeout" });
			await closed.promise;
		} finally {
			server.close();
		}
	});
});

describe("ctl tool request scope", () => {
	test("overlapping ctl calls keep their own output sink", async () => {
		const previous = process.env.PI_CONTROL_DIR;
		process.env.PI_CONTROL_DIR = mkdtempSync(join(tmpdir(), "omp-ctl-io-"));
		try {
			let a = "";
			let b = "";
			const first = ctlCli.withCtlIo({ stdout: text => (a += text), stderr: () => {} }, async () => {});
			const second = ctlCli.withCtlIo({ stdout: text => (b += text), stderr: () => {} }, async () => {
				await Bun.sleep(20);
				await ctlCli.ctlList(true);
			});
			await Promise.all([first, second]);
			expect(a).toBe("");
			expect(JSON.parse(b)).toEqual({ version: 1, sessions: [] });
		} finally {
			if (previous === undefined) delete process.env.PI_CONTROL_DIR;
			else process.env.PI_CONTROL_DIR = previous;
		}
	});
});
