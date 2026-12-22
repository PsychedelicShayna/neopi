import { resolvePromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
/**
 * Per-session control host (issue #171).
 *
 * Publishes the socket, authenticates connections, and dispatches every RPC
 * command plus the control-only commands. A TUI presenter is attached once
 * the interactive mode is up; until then screen commands answer `no_tui`.
 */
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { BUILD_INFO } from "../build-info";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../discovery/helpers";
import { buildAvailableSlashCommands } from "../slash-commands/available-commands";
import followUpWarning from "../prompts/control-follow-up-warning.md" with { type: "text" };
import { lookup } from "../config/registry";
import { resolveSessionModelSelector } from "../config/session-model-selector";
import { readSetting, writeSetting } from "./settings-adapter";
import { RpcPromptResults } from "../modes/rpc/rpc-prompt-results";
import { RpcRoles } from "../modes/rpc/rpc-roles";
import {
	RpcDictationBridge,
	type RpcDictationControl,
	type RpcDictationControllerFactory,
} from "../modes/rpc/rpc-dictation";
import type { RpcLiveControl } from "../modes/rpc/rpc-live";
import { RPC_CAPABILITIES } from "../modes/rpc/rpc-capabilities";
import type { RpcCommand, RpcSubagentSubscriptionLevel } from "../modes/rpc/rpc-types";
import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
} from "../extensibility/extensions";
import type { AgentSession } from "../session/agent-session";
import { inspectSessionFileLease } from "../session/session-lease";
import { AgentRegistry } from "../registry/agent-registry";
import { executeSend } from "../irc/messaging";
import { IrcBus } from "../irc/bus";
import {
	type ControlActor,
	controlOperationActor,
	currentControlActor,
	runAsControlActor,
	runAsControlCommand,
} from "./actor";
import { HostBudget, MAX_KEYS_BYTES, workClass } from "./budget";
import { RPC_COMMAND_TYPES } from "./parity";
import { encodeKeyId, encodeSgrMouse } from "./keys";
import { ControlMonitorService, type MonitorGrantInfo } from "./monitor-service";
import type { ControlPresenter, RewindOutcome } from "./presenter";
import {
	type ControlMetadata,
	type ControlPublication,
	newControlInstanceId,
	publishControlEndpoint,
} from "./registry";
import { ControlServer, type ControlConnection } from "./server";
import { APPROVAL_GATED_SETTINGS, cfgControlApprovals, cfgControlSecretInput } from "./settings";
import { settingsProjectPath } from "./settings-reload";
import { isRpcPlanProposalResponse, RpcPlanModeController } from "../modes/rpc/rpc-plan-mode";
import { RpcSessionSettleWatcher } from "../modes/rpc/rpc-session-settle";
import { buildRpcSessionState, CONTROL_QUEUE_LIMIT, copyQueue } from "../modes/rpc/rpc-session-state";
import { type RpcSubagentBus, RpcSubagentRegistry } from "../modes/rpc/rpc-subagents";
import type { EventBus } from "../utils/event-bus";
import { RpcSessionEventForwarder } from "../modes/rpc/rpc-session-events";
import { RpcHostToolBridge } from "../modes/rpc/host-tools";
import type { RpcPendingExtensionRequests } from "../modes/rpc/rpc-mode";
import { RpcHostUriBridge } from "../modes/rpc/host-uris";
import { RpcToolApprovalBridge } from "../modes/rpc/rpc-tool-approval";
import { RpcExtensionUserMessageTracker } from "../modes/rpc/rpc-prompt-results";
import type { RpcResponse } from "../modes/rpc/rpc-types";
import {
	CONTROL_EXEMPTIONS,
	type ControlResponse,
	type ControlRole,
	type ControlSnapshot,
	type Revisions,
} from "./types";

const RPC_TYPES = new Set<string>(RPC_COMMAND_TYPES);

function rpcError(response: RpcResponse): string | undefined {
	return "error" in response && typeof response.error === "string" ? response.error : undefined;
}

export interface ControlHostOptions {
	session: AgentSession;
	role: ControlRole;
	/** Registry directory override (tests). */
	dir?: string;
	tmuxPane?: string | null;
	/** Subagent observability bus behind `get_subagents` and subagent event streaming. */
	subagentEventBus?: EventBus;
	/**
	 * `--model` selector the process launched with (absent with `--provider`).
	 * A role selector seeds `activeRole` in snapshots, as it does for RPC `get_state`.
	 */
	launchModel?: string;
	/** Builds the capture behind control `dictation_start`; tests substitute the microphone boundary. */
	createDictationController?: RpcDictationControllerFactory;
}

/** Field that failed an optimistic revision check, if any. */
export function revisionConflict(
	expected: unknown,
	revisions: Revisions,
): "generation" | "human" | "focus" | "draft" | "dialogs" | undefined {
	if (!expected || typeof expected !== "object") return undefined;
	const check = expected as Record<string, unknown>;
	for (const field of ["generation", "human", "focus", "draft", "dialogs"] as const) {
		if (typeof check[field] === "number" && check[field] !== revisions[field]) return field;
	}
	return undefined;
}

const hosts = new WeakMap<AgentSession, ControlHost>();
const liveHosts = new Set<ControlHost>();

export interface ControlCallerIdentity {
	metadata: ControlMetadata;
	controlChain: string[];
}

/** Publication of the in-process host, so the ctl tool can bind its caller. */
export function currentControlCaller(sessionId?: string): ControlCallerIdentity | null {
	let fallback: ControlCallerIdentity | null = null;
	for (const host of liveHosts) {
		const metadata = host.publication?.metadata();
		if (!metadata || (sessionId !== undefined && metadata.sessionId !== sessionId)) continue;
		const actor = host.dialogActor();
		if (actor?.hostInstanceId === host.instanceId) {
			return { metadata, controlChain: actor.controlChain?.slice() ?? [] };
		}
		if (sessionId !== undefined) return { metadata, controlChain: [] };
		if (!fallback || host.hasTurnInput()) fallback = { metadata, controlChain: [] };
	}
	return fallback;
}

type GuestAskDialog = (
	questions: ExtensionAskDialogQuestion[],
	options: ExtensionUIDialogOptions,
) => Promise<ExtensionAskDialogResult | "unavailable" | undefined>;

type GuestFormDialog = (
	html: string,
	options: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | "unavailable" | undefined>;

interface ConnectionBridges {
	forwarder: RpcSessionEventForwarder;
	hostTools: RpcHostToolBridge;
	hostUris: RpcHostUriBridge;
	approvals: RpcToolApprovalBridge;
	pending: RpcPendingExtensionRequests;
	askDialog?: GuestAskDialog;
	formDialog?: GuestFormDialog;
}

type ConnectionRpcHandler = (command: RpcCommand) => Promise<RpcResponse>;

/** The control host for a session, once published. */
export function controlHostFor(session: AgentSession): ControlHost | undefined {
	return hosts.get(session);
}

export class ControlHost {
	readonly instanceId = newControlInstanceId();
	readonly imageId = randomBytes(8).toString("hex");
	readonly budget = new HostBudget();
	readonly roles: RpcRoles;
	readonly promptResults: RpcPromptResults;
	/** Narrow per-agent capabilities for monitor panes (#345). */
	readonly monitor: ControlMonitorService;
	presenter: ControlPresenter | undefined;
	/** Attached by the session's mode. Control connections never own a separate call. */
	liveBridge: RpcLiveControl | undefined;
	/** The one control connection recording with this process's microphone, and its capture. */
	#dictation: { owner: ControlConnection; bridge: RpcDictationBridge } | undefined;
	publication: ControlPublication | undefined;
	readonly #options: ControlHostOptions;
	readonly #connections = new Set<ControlConnection>();
	readonly #subscribed = new Set<ControlConnection>();
	readonly #handlers = new Map<ControlConnection, ConnectionRpcHandler>();
	readonly #handlerInitializations = new Map<ControlConnection, Promise<ConnectionRpcHandler>>();
	readonly #forwarders = new Map<ControlConnection, RpcSessionEventForwarder>();
	readonly #bridges = new Map<ControlConnection, ConnectionBridges>();
	readonly #hostToolRemovals = new Set<Promise<void>>();
	readonly #openHandles = new Set<string>();
	readonly #settledHandles = new Set<string>();
	readonly #followUpWarnedCallers = new Set<string>();
	readonly #followUpWarnedConnections = new WeakSet<ControlConnection>();
	#planMode: RpcPlanModeController | undefined;
	#settleWatcher: RpcSessionSettleWatcher | undefined;
	#unsubscribeJournalIdentity: (() => void) | undefined;
	/** Shared subagent roster, so a fresh connection sees subagents started before it opened. */
	#subagents: RpcSubagentRegistry | undefined;
	/** Per-connection `set_subagent_subscription` level; absent means `off`. */
	readonly #subagentLevels = new Map<ControlConnection, RpcSubagentSubscriptionLevel>();
	readonly #extensionTracker = new RpcExtensionUserMessageTracker();
	#runOwnerSeq = 0;
	#revisions: Revisions = {
		generation: 1,
		human: 0,
		focus: 0,
		draft: 0,
		dialogs: 0,
		paint: 0,
		model: null,
		role: null,
	};
	#ready = false;
	#closed = false;
	#seenSessionId: string | undefined;
	#identityKey = "";

	constructor(options: ControlHostOptions) {
		this.#options = options;
		this.roles = new RpcRoles(options.session, options.launchModel);
		this.promptResults = new RpcPromptResults(options.session, () => {});
		this.monitor = new ControlMonitorService({
			session: options.session,
			registry: AgentRegistry.global(),
			generation: () => this.#revisions.generation,
		});
		hosts.set(options.session, this);
	}

	get revisions(): Revisions {
		return { ...this.#revisions };
	}

	bumpHuman(): void {
		this.#revisions.human++;
	}
	bumpFocus(): void {
		this.#revisions.focus++;
	}
	bumpDialogs(): void {
		this.#revisions.dialogs++;
	}
	bumpDraft(): void {
		this.#revisions.draft++;
	}
	bumpGeneration(): void {
		this.#revisions.generation++;
		for (const bridges of this.#bridges.values()) {
			this.#revokeHostTools(bridges.hostTools, "control session generation changed");
		}
		this.monitor.recheck();
	}
	bumpPaint(): void {
		this.#revisions.paint++;
	}

	markReady(): void {
		this.#ready = true;
		this.#refreshIdentity();
	}

	/** Publish the socket. No-op when peer credentials are unavailable. */
	async start(): Promise<void> {
		liveHosts.add(this);
		const session = this.#options.session;
		const subagentEventBus = this.#options.subagentEventBus;
		if (subagentEventBus && !this.#subagents) {
			this.#subagents = new RpcSubagentRegistry(subagentEventBus, frame => {
				for (const [connection, level] of this.#subagentLevels) {
					if (level === "events" || frame.type !== "subagent_event") connection.write(frame);
				}
			});
		}
		this.#seenSessionId = session.sessionId;
		this.#identityKey = this.#currentIdentityKey();
		const connectionHost = {
			instanceId: this.instanceId,
			token: "",
			budget: this.budget,
			registryDir: this.#options.dir,
			snapshot: () => this.snapshot(),
			dispatch: (connection: ControlConnection, command: Record<string, unknown>) =>
				this.#dispatch(connection, command),
			onAuthenticated: (connection: ControlConnection) => {
				this.#connections.add(connection);
				if (connection.monitor) this.monitor.attach(connection, connection.monitor);
				connection.write({
					type: "ready",
					protocolVersion: 1,
					supportedProtocolVersions: [1, 2],
					// Dictation records with this process's microphone: only a terminal session owns one.
					capabilities: [
						...RPC_CAPABILITIES,
						"control_v1",
						...(this.presenter ? ["dictation", "rich_dialog_provenance_v1"] : []),
					],
				});
			},
			onClosed: (connection: ControlConnection) => {
				this.#connections.delete(connection);
				this.#subscribed.delete(connection);
				this.#handlers.delete(connection);
				this.#forwarders.get(connection)?.dispose();
				this.#forwarders.delete(connection);
				this.#closeBridges(connection);
				this.#setSubagentLevel(connection, "off");
				this.monitor.detach(connection);
			},
			authenticateMonitor: (capability: string) =>
				this.#closed ? undefined : this.monitor.authenticate(capability),
		};
		const server = new ControlServer({ metadata: { instanceId: this.instanceId }, host: connectionHost });
		if (server.disabled) {
			logger.warn("control: socket disabled (peer credentials unavailable)");
			return;
		}
		this.publication = await publishControlEndpoint({
			dir: this.#options.dir,
			role: this.#options.role,
			instanceId: this.instanceId,
			imageId: this.imageId,
			execPath: process.execPath,
			gitSha: BUILD_INFO.gitSha,
			profile: process.env.OMP_PROFILE ?? null,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile ?? null,
			title: session.sessionName ?? null,
			cwd: session.sessionManager.getCwd(),
			tmuxPane: this.#options.tmuxPane ?? process.env.TMUX_PANE ?? null,
			tmuxSession: null,
			tmuxWindow: null,
			tty: null,
			onConnection: socket => server.accept(socket),
		});
		connectionHost.token = this.publication.token;
		const dispose = session.dispose.bind(session);
		let disposing: Promise<void> | undefined;
		session.dispose = options => {
			disposing ??= (async () => {
				session.beginDispose();
				try {
					await this.close("owner_closed");
				} finally {
					await dispose(options);
				}
			})();
			return disposing;
		};
		this.#unsubscribeJournalIdentity = session.sessionManager.subscribeJournal(event => {
			if (event.type === "journal_state") this.#noteSessionIdentity();
		});
		session.subscribe(event => {
			this.#noteSessionIdentity();
			this.promptResults.observe(event);
			this.#planMode?.observe(event);
			this.#settleWatcher?.observe(event);
			if (event.type === "model_changed") {
				this.#revisions.model = session.model ? `${session.model.provider}/${session.model.id}` : null;
			}
			if (this.#forwarders.size === 0) return;
			// Same cap as the snapshots: a queue past the frame limit would replace the update with an error.
			const forwarded =
				event.type === "queue_update"
					? {
							...event,
							steering: copyQueue(event.steering, CONTROL_QUEUE_LIMIT),
							followUp: copyQueue(event.followUp, CONTROL_QUEUE_LIMIT),
						}
					: event;
			for (const forwarder of this.#forwarders.values()) forwarder.forward(forwarded);
		});
	}

	#currentIdentityKey(): string {
		const session = this.#options.session;
		return JSON.stringify([
			session.sessionId,
			session.sessionFile ?? null,
			session.sessionName ?? null,
			session.sessionManager.getCwd(),
		]);
	}

	#refreshIdentity(): void {
		const session = this.#options.session;
		this.#identityKey = this.#currentIdentityKey();
		this.publication?.update({
			sessionId: session.sessionId,
			sessionFile: session.sessionFile ?? null,
			title: session.sessionName ?? null,
			cwd: session.sessionManager.getCwd(),
		});
	}

	/**
	 * Host snapshot. `session` is the root session's RPC state, or, for `"view"`,
	 * the state of the subagent the pane is focused on (root when none is).
	 * Dump fields are omitted so the snapshot stays one frame.
	 */
	snapshot(target: "root" | "view" = "root"): ControlSnapshot {
		const session = this.#options.session;
		const presenter = this.presenter;
		return {
			version: 1,
			instanceId: this.instanceId,
			imageId: this.imageId,
			role: this.#options.role,
			pid: process.pid,
			ready: this.#ready,
			build: { ...BUILD_INFO, execPath: process.execPath },
			tmux: { pane: this.#options.tmuxPane ?? process.env.TMUX_PANE ?? null, session: null, window: null },
			cwd: session.sessionManager.getCwd(),
			title: session.sessionName ?? null,
			...this.#snapshotSession(target),
			busy: {
				streaming: session.isStreaming,
				compacting: session.isCompacting,
				pendingSteerAndFollowUp: session.queuedMessageCount,
				pendingAsyncWork: session.hasPendingAsyncWork(),
				settled: !session.isStreaming && session.queuedMessageCount === 0,
			},
			revisions: this.revisions,
			view: presenter
				? {
						focus: null,
						overlays: 0,
						focusedAgent: presenter.viewTarget?.()?.agentId ?? null,
						liveDestination: null,
						replMode: null,
						draftLength: presenter.draft().text.length,
					}
				: null,
			modes: {
				plan: session.getPlanModeState()?.enabled === true,
				chat: session.chatMode?.mode ?? "off",
				goal: session.getGoalModeState()?.enabled === true,
				vibe: false,
				live: false,
				repl: false,
			},
			dialogs: presenter?.dialogs() ?? [],
			connections: this.#connections.size,
			requests: { open: 0, retained: 0 },
			hosts: [{ kind: this.#options.role, canPresent: presenter !== undefined, canApprove: true }],
			approvals: { controlAllowed: cfgControlApprovals.get(session.settings) === true, pending: 0 },
			exemptions: [...CONTROL_EXEMPTIONS],
		};
	}

	#snapshotSession(target: "root" | "view"): Pick<ControlSnapshot, "session" | "root"> {
		const root = this.#options.session;
		const viewed = target === "view" ? this.presenter?.viewTarget?.() : undefined;
		if (viewed) {
			return {
				session: buildRpcSessionState(viewed.session, { includeDump: false, queueLimit: CONTROL_QUEUE_LIMIT }),
				root: { sessionId: root.sessionId, generation: this.#revisions.generation },
			};
		}
		return {
			session: buildRpcSessionState(root, {
				activeRole: this.roles.activeRole(),
				includeDump: false,
				queueLimit: CONTROL_QUEUE_LIMIT,
			}),
		};
	}

	/** Record a connection's subagent subscription and run the shared registry at the widest one. */
	#setSubagentLevel(connection: ControlConnection, level: RpcSubagentSubscriptionLevel): void {
		if (level === "off") this.#subagentLevels.delete(connection);
		else this.#subagentLevels.set(connection, level);
		const levels = new Set(this.#subagentLevels.values());
		this.#subagents?.setSubscriptionLevel(
			levels.has("events") ? "events" : levels.has("progress") ? "progress" : "off",
		);
	}

	/** This connection's view of the shared subagent registry, or undefined without a bus. */
	#subagentBusFor(connection: ControlConnection): RpcSubagentBus | undefined {
		const registry = this.#subagents;
		if (!registry) return undefined;
		return {
			clear: () => registry.clear(),
			getSubagents: () => registry.getSubagents(),
			resolveSessionFile: selector => registry.resolveSessionFile(selector),
			setSubscriptionLevel: level => this.#setSubagentLevel(connection, level),
			getSubscriptionLevel: () => this.#subagentLevels.get(connection) ?? "off",
		};
	}

	async close(reason = "shutdown"): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#unsubscribeJournalIdentity?.();
		this.#unsubscribeJournalIdentity = undefined;
		for (const connection of this.#connections) {
			connection.write({ type: "host_shutdown", reason });
			this.#closeBridges(connection);
			connection.close(reason);
		}
		liveHosts.delete(this);
		AgentRegistry.global().unregister(this.#mailboxId());
		await this.publication?.close();
		await Promise.all(this.#hostToolRemovals);
		hosts.delete(this.#options.session);
		this.#subagentLevels.clear();
		this.monitor.dispose();
		this.#subagents?.dispose();
		this.#subagents = undefined;
	}

	async #dispatch(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const type = frame.type;
		return runAsControlActor(
			{
				connectionId: connection.id,
				label: connection.label || "ctl",
				hostInstanceId: this.instanceId,
				controlChain:
					connection.callerInstanceId || connection.controlChain.length > 0
						? connection.propagatedChain
						: undefined,
				...(type === "prompt" || type === "steer" || type === "follow_up" || type === "abort_and_prompt"
					? { origin: connection.origin }
					: {}),
				humanAtAdmission: this.#revisions.human,
				humanNow: () => this.#revisions.human,
			},
			() => this.#dispatchInner(connection, frame),
		);
	}

	async #dispatchInner(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const type = String(frame.type ?? "");
		// A monitor connection is scoped to its one grant: nothing below this line is reachable from it.
		if (connection.monitor) {
			if (type === "bye") {
				connection.close("bye");
				return;
			}
			this.#reply(connection, frame, await this.monitor.handle(connection, connection.monitor, frame));
			return;
		}
		if (
			connection.probe &&
			type !== "get_status" &&
			type !== "state" &&
			type !== "get_session_file_lease" &&
			type !== "bye"
		) {
			this.#reply(connection, frame, {
				success: false,
				error: "probe connections are read-only",
				code: "probe_only",
			});
			return;
		}
		if (type === "bye") {
			connection.close("bye");
			return;
		}
		const conflict = this.#precondition(connection, frame);
		if (conflict) {
			this.#reply(connection, frame, conflict);
			return;
		}
		logger.info("control", {
			connectionId: connection.id,
			peerPid: connection.peer.pid,
			type,
			generation: this.#revisions.generation,
		});
		try {
			if (await this.#routeSideChannel(connection, frame)) return;
			if (RPC_TYPES.has(type)) {
				await this.#rpc(connection, frame);
				return;
			}
			await this.#control(connection, frame);
		} catch (error) {
			this.#reply(connection, frame, {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			const kind = workClass(type, frame);
			if (kind === "retained") connection.budget.release("retained");
		}
	}

	#precondition(
		connection: ControlConnection,
		frame: Record<string, unknown>,
	): { success: false; error: string; code: string } | undefined {
		const field = revisionConflict(frame.if, this.#revisions);
		if (!field) return undefined;
		const text = `⌁ ${connection.label}#${connection.id} backed off (${field} changed)`;
		this.presenter?.notify(text);
		this.#options.session.emitNotice("info", text, "control");
		return { success: false, error: text, code: "conflict" };
	}

	async #handlerFor(
		connection: ControlConnection,
		subscription?: Record<string, unknown>,
	): Promise<ConnectionRpcHandler> {
		const existing = this.#handlers.get(connection);
		if (existing) return existing;
		const pending = this.#handlerInitializations.get(connection);
		if (pending) return pending;
		const initialization = this.#createHandlerFor(connection, subscription).finally(() =>
			this.#handlerInitializations.delete(connection),
		);
		this.#handlerInitializations.set(connection, initialization);
		return initialization;
	}

	/** Only the attachment whose delivered input produced the Ask may answer it. */
	guestAskDialog(): GuestAskDialog | undefined {
		return this.#guestDialogBridges()?.askDialog;
	}

	hasTurnInput(): boolean {
		return this.#options.session.agent.turnInput !== undefined;
	}

	dialogActor(): ControlActor | undefined {
		return controlOperationActor(this.#options.session.agent.turnInput);
	}

	guestFormDialog(): GuestFormDialog | undefined {
		return this.#guestDialogBridges()?.formDialog;
	}

	#guestDialogBridges(): ConnectionBridges | undefined {
		const actor = this.dialogActor();
		if (!actor || actor.humanNow() !== actor.humanAtAdmission) return undefined;
		for (const connection of this.#connections) {
			if (connection.id === actor.connectionId) return this.#bridges.get(connection);
		}
		return undefined;
	}

	async #createHandlerFor(
		connection: ControlConnection,
		subscription?: Record<string, unknown>,
	): Promise<ConnectionRpcHandler> {
		const { RpcPendingExtensionRequests, createRpcCommandHandler, requestRpcAskDialog, requestRpcFormDialog } =
			await import("../modes/rpc/rpc-mode");
		if (!this.#connections.has(connection)) throw new Error("control connection closed");
		const session = this.#options.session;
		const output = (frame: object) => {
			this.#notePromptResult(frame);
			connection.write(frame);
		};
		const forwarder = new RpcSessionEventForwarder(output);
		this.#forwarders.set(connection, forwarder);
		if (subscription) this.#applySubscription(connection, subscription);
		forwarder.observeJournal(session);
		const hostTools = new RpcHostToolBridge(output);
		const hostUris = new RpcHostUriBridge(output);
		const approvals = new RpcToolApprovalBridge({
			output,
			runner: session.extensionRunner,
			settings: session.settings,
		});
		const pending = new RpcPendingExtensionRequests();
		this.#bridges.set(connection, { forwarder, hostTools, hostUris, approvals, pending });
		if (!this.#planMode)
			this.#planMode = new RpcPlanModeController(session, frame => {
				for (const subscriber of this.#subscribed) subscriber.write(frame);
			});
		if (!this.#settleWatcher)
			this.#settleWatcher = new RpcSessionSettleWatcher(session, frame => {
				for (const subscriber of this.#subscribed) subscriber.write(frame);
			});
		const planMode = this.#planMode;
		const settleWatcher = this.#settleWatcher;
		const success = (id: string | undefined, command: string, data?: object | null): RpcResponse =>
			(data === undefined
				? { id, type: "response", command, success: true }
				: { id, type: "response", command, success: true, data }) as RpcResponse;
		const error = (id: string | undefined, command: string, message: string, code?: string): RpcResponse =>
			({
				id,
				type: "response",
				command,
				success: false,
				error: message,
				...(code ? { code } : {}),
			}) as RpcResponse;
		const bridges = this.#bridges.get(connection);
		if (!bridges) throw new Error("control bridges were not installed");
		const host = this;
		const getAvailableCommands = () => buildAvailableSlashCommands(session);
		const emitAvailableCommandsUpdate = async () => {
			output({ type: "available_commands_update", commands: await getAvailableCommands() });
		};
		const handler = createRpcCommandHandler({
			session,
			output,
			get liveBridge() {
				return host.liveBridge;
			},
			get dictationBridge() {
				return host.#dictationFor(connection);
			},
			success,
			error,
			promptResults: this.promptResults,
			ownPrompt: ticket => {
				ticket.route = frame => {
					this.#notePromptResult(frame);
					connection.write(frame);
				};
				const owner = ticket.requestHandle ?? `r-${this.instanceId.slice(0, 8)}-${++this.#runOwnerSeq}`;
				ticket.requestHandle = owner;
				this.#openHandles.add(owner);
				this.promptResults.bindOwner(ticket, owner);
				return owner;
			},
			reservePromptEntryId: message =>
				session.isExtensionCommand(message) ? undefined : session.sessionManager.reserveEntryId(),
			executeCustomPromptCommand: async message => {
				if (!message.startsWith("/") || session.isExtensionCommand(message)) return null;
				const space = message.indexOf(" ");
				const name = message.slice(1, space < 0 ? undefined : space);
				if (!session.customCommands.some(loaded => loaded.command.name === name)) return null;
				return runAsControlCommand(currentControlActor(), () => session.executeCustomCommand(message));
			},
			emitAvailableCommandsUpdate,
			getAvailableCommands,
			reloadPluginState: async () => {
				const projectPath = await resolveActiveProjectRegistryPath(session.sessionManager.getCwd());
				clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
				await session.refreshSkillsAndCommands();
				await emitAvailableCommandsUpdate();
			},
			onPromptError: (id, command) => promptError => output(error(id, command, promptError.message)),
			extensionUserMessageTracker: this.#extensionTracker,
			maxResponseBytes: () => connection.encoder.maxIntactFrameBytes,
			trackBackground: task => {
				void task().catch(error => logger.warn("control: background command failed", { error: String(error) }));
			},
			subagentRegistry: this.#subagentBusFor(connection),
			planMode,
			settleWatcher,
			rpcRoles: this.roles,
			sessionEvents: forwarder,
			hostToolBridge: bridges.hostTools,
			hostUriBridge: bridges.hostUris,
			toolApprovalBridge: bridges.approvals,
			pendingExtensionRequests: bridges.pending,
			createUiContext: () => {
				throw new Error("control login uses the pane dialog");
			},
			setAskDialogEnabled:
				this.#options.role === "tui"
					? enabled => {
							bridges.askDialog = enabled
								? (questions, options) =>
										requestRpcAskDialog(pending, output, questions, options).catch(
											() => "unavailable" as const,
										)
								: undefined;
						}
					: undefined,
			get origin() {
				return currentControlActor()?.origin;
			},
			setFormDialogEnabled:
				this.#options.role === "tui"
					? enabled => {
							bridges.formDialog = enabled
								? (html, options) =>
										requestRpcFormDialog(
											pending,
											output,
											connection.encoder.maxIntactFrameBytes,
											html,
											options,
										).catch(() => "unavailable" as const)
								: undefined;
						}
					: undefined,
		});
		this.#handlers.set(connection, handler);
		return handler;
	}

	async #rpc(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const response = await this.#runRpc(connection, frame);
		let warning: string | undefined;
		if (response.command === "follow_up" && response.success && response.data?.userEntryId) {
			const caller = connection.callerInstanceId;
			const warned = caller
				? this.#followUpWarnedCallers.has(caller)
				: this.#followUpWarnedConnections.has(connection);
			if (!warned) {
				if (caller) this.#followUpWarnedCallers.add(caller);
				else this.#followUpWarnedConnections.add(connection);
				warning = resolvePromptAsset("control-follow-up-warning.md", followUpWarning).text.trim();
			}
		}
		connection.write({ ...response, requestId: response.id, ...(warning ? { warning } : {}) });
	}

	/** Run one RPC command for this connection and return its response without writing it. */
	async #runRpc(connection: ControlConnection, frame: Record<string, unknown>): Promise<RpcResponse> {
		const command = {
			...frame,
			id:
				typeof frame.id === "string" ? frame.id : typeof frame.requestId === "string" ? frame.requestId : undefined,
		} as RpcCommand;
		if (command.type === "set_approval_handler") {
			return {
				id: command.id,
				type: "response",
				command: command.type,
				success: false,
				error: "approvals belong to the pane",
				code: "approval_owner_only",
			} as RpcResponse;
		}
		const response = await (await this.#handlerFor(connection))(command);
		this.#noteSessionIdentity();
		return response;
	}

	async #control(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const type = String(frame.type);
		const presenter = this.presenter;
		const needTui = () => {
			if (presenter) return false;
			this.#reply(connection, frame, { success: false, error: "this session has no TUI", code: "no_tui" });
			return true;
		};
		switch (type) {
			case "get_status":
			case "state":
				this.#reply(connection, frame, {
					success: true,
					data: this.snapshot(frame.target === "view" ? "view" : "root"),
				});
				return;
			case "get_session_file_lease": {
				const { sessionFile } = frame;
				if (typeof sessionFile !== "string" || !path.isAbsolute(sessionFile)) {
					this.#reply(connection, frame, {
						success: false,
						code: "invalid_argument",
						error: "sessionFile must be an absolute path",
					});
					return;
				}
				this.#reply(connection, frame, {
					success: true,
					data: inspectSessionFileLease(sessionFile, {
						pid: process.pid,
						instanceId: this.instanceId,
						imageId: this.imageId,
					}),
				});
				return;
			}
			case "subscribe":
				this.#subscribed.add(connection);
				await this.#handlerFor(connection, frame);
				this.#applySubscription(connection, frame);
				this.#reply(connection, frame, { success: true, data: { cursor: 0 } });
				return;
			case "input":
			case "slash": {
				if (needTui()) return;
				const text = String(frame.text ?? "");
				const images =
					type === "input" && Array.isArray(frame.images) ? (frame.images as ImageContent[]) : undefined;
				const result = await presenter!.submit(text, images, type === "slash" ? currentControlActor() : undefined);
				this.#notify(connection, type === "slash" ? text : "input");
				this.#reply(connection, frame, { success: true, data: result });
				return;
			}
			case "action": {
				if (needTui()) return;
				if (this.blocksInjectedInput()) {
					this.#reply(connection, frame, {
						success: false,
						error: "approvals belong to the pane",
						code: "approval_owner_only",
					});
					return;
				}
				const actionId = String(frame.actionId ?? "");
				if (actionId === "app.suspend") {
					this.#reply(connection, frame, {
						success: false,
						error: "job control is exempt",
						code: "exempt_job_control",
					});
					return;
				}
				if (actionId === "app.editor.external") {
					this.#reply(connection, frame, {
						success: false,
						error: "external editor is exempt",
						code: "exempt_external_program",
					});
					return;
				}
				if (actionId === "app.agent.menu") {
					this.#reply(connection, frame, {
						success: false,
						error: "exiting this pane closes the control connection; exit from the pane itself",
						code: "exempt_process_exit",
					});
					return;
				}
				const result = await presenter!.action(actionId);
				if (result.exempt) {
					this.#reply(connection, frame, { success: false, error: result.exempt, code: result.exempt });
					return;
				}
				this.#reply(connection, frame, {
					success: result.handled,
					data: result,
					error: result.handled ? undefined : `unknown action ${actionId}`,
					code: result.handled ? undefined : "unknown_action",
				});
				return;
			}
			case "keys": {
				if (needTui()) return;
				if (this.blocksInjectedInput()) {
					this.#reply(connection, frame, {
						success: false,
						error: "approvals belong to the pane",
						code: "approval_owner_only",
					});
					return;
				}
				const tokens = Array.isArray(frame.keys) ? frame.keys : [];
				const encoded: string[] = [];
				let totalBytes = 0;
				for (const token of tokens) {
					const record = token as { key?: string; text?: string };
					const bytes = record.text ?? (record.key ? encodeKeyId(record.key) : undefined);
					if (!bytes) {
						this.#reply(connection, frame, {
							success: false,
							error: `cannot encode ${record.key}`,
							code: "key_unencodable",
						});
						return;
					}
					totalBytes += Buffer.byteLength(bytes);
					if (totalBytes > MAX_KEYS_BYTES) {
						this.#reply(connection, frame, {
							success: false,
							error: `keys payload exceeds ${MAX_KEYS_BYTES} bytes`,
							code: "frame_too_large",
						});
						return;
					}
					encoded.push(bytes);
				}
				for (const bytes of encoded) presenter!.inject(bytes);
				this.#reply(connection, frame, {
					success: true,
					data: { injected: encoded.length, revisions: this.revisions },
				});
				return;
			}
			case "paste":
				if (needTui()) return;
				if (this.blocksInjectedInput()) {
					this.#reply(connection, frame, {
						success: false,
						error: "approvals belong to the pane",
						code: "approval_owner_only",
					});
					return;
				}
				presenter!.inject(`\x1b[200~${String(frame.text ?? "")}\x1b[201~`);
				this.#reply(connection, frame, { success: true });
				return;
			case "mouse": {
				if (needTui()) return;
				if (this.blocksInjectedInput()) {
					this.#reply(connection, frame, {
						success: false,
						error: "approvals belong to the pane",
						code: "approval_owner_only",
					});
					return;
				}
				const action =
					frame.action === "release" ||
					frame.action === "scrollUp" ||
					frame.action === "scrollDown" ||
					frame.action === "move" ||
					frame.action === "press"
						? frame.action
						: "click";
				presenter!.inject(encodeSgrMouse(Number(frame.x ?? 0), Number(frame.y ?? 0), action));
				this.#reply(connection, frame, { success: true, data: { revisions: this.revisions } });
				return;
			}
			case "repl_execute": {
				const language = typeof frame.target === "string" && frame.target ? frame.target : "py";
				const result = await this.#options.session.executeEval(language, String(frame.code ?? ""));
				this.#reply(connection, frame, {
					success: result.exitCode === 0,
					data: { output: result.output, exitCode: result.exitCode, language },
				});
				return;
			}
			case "serve":
				await this.#serve(connection, frame);
				return;
			case "unserve":
				await this.#unserve(connection, frame);
				return;
			case "esc":
				if (needTui()) return;
				this.#reply(connection, frame, { success: true, data: await presenter!.esc() });
				return;
			case "screen":
				if (needTui()) return;
				this.#reply(connection, frame, {
					success: true,
					data: presenter!.screen(typeof frame.mode === "string" ? frame.mode : undefined),
				});
				return;
			case "dialogs":
				this.#reply(connection, frame, { success: true, data: { dialogs: presenter?.dialogs() ?? [] } });
				return;
			case "dialog_answer": {
				if (!presenter) {
					this.#reply(connection, frame, { success: false, error: "no dialogs", code: "unknown_dialog" });
					return;
				}
				const dialogId = String(frame.dialogId ?? "");
				if (
					presenter.dialogs().some(dialog => dialog.dialogId === dialogId && dialog.family === "approval") &&
					cfgControlApprovals.get(this.#options.session.settings) !== true
				) {
					this.#reply(connection, frame, {
						success: false,
						error: "approvals belong to the pane",
						code: "approval_owner_only",
					});
					return;
				}
				const settled = await presenter.answerDialog(dialogId, frame.answer);
				this.#reply(connection, frame, {
					success: settled.settled,
					error: settled.error,
					code: settled.settled ? undefined : "unknown_dialog",
				});
				return;
			}
			case "draft_get":
				if (needTui()) return;
				this.#reply(connection, frame, { success: true, data: presenter!.draft() });
				return;
			case "draft_set":
			case "draft_insert":
			case "draft_clear":
				if (needTui()) return;
				const draftRevision =
					frame.if && typeof frame.if === "object" ? (frame.if as Record<string, unknown>).draft : undefined;
				if (typeof draftRevision !== "number") {
					this.#reply(connection, frame, {
						success: false,
						error: "draft writes require if.draft",
						code: "precondition_required",
					});
					return;
				}
				if (type === "draft_clear") presenter!.setDraft("", []);
				else if (type === "draft_insert") presenter!.insertDraft(String(frame.text ?? ""));
				else
					presenter!.setDraft(
						String(frame.text ?? ""),
						Array.isArray(frame.images) ? (frame.images as ImageContent[]) : [],
					);
				this.#reply(connection, frame, { success: true, data: { revisions: this.revisions } });
				return;
			case "dequeue":
				await this.#dequeue(connection, frame);
				return;
			case "requests":
				this.#requests(connection, frame);
				return;
			case "switch_model":
				await this.#switchModel(connection, frame);
				return;
			case "reload_settings": {
				if (frame.scope !== "global" && frame.scope !== "project" && frame.scope !== "session") {
					this.#reply(connection, frame, {
						success: false,
						code: "invalid_value",
						error: "Reload scope must be global, project, or session",
					});
					return;
				}
				if (frame.scope === "session" && !this.#options.session.sessionFile) {
					this.#reply(connection, frame, {
						success: false,
						code: "invalid_value",
						error: "This host has no session file",
					});
					return;
				}
				if (frame.scope === "project") {
					if (typeof frame.projectDir !== "string" || !frame.projectDir) {
						this.#reply(connection, frame, {
							success: false,
							code: "invalid_value",
							error: "Project directory is required",
						});
						return;
					}
					if (
						(await settingsProjectPath(frame.projectDir)) !==
						(await settingsProjectPath(this.#options.session.settings.getCwd()))
					) {
						this.#reply(connection, frame, { success: true, data: { applied: false } });
						return;
					}
				}
				if (frame.scope === "session") await this.#options.session.settings.recheckSettingsFiles("session");
				else await this.#options.session.settings.applySettingsReload();
				this.#reply(connection, frame, { success: true, data: { applied: true } });
				return;
			}
			case "settings_get":
			case "settings_set":
			case "settings_unset":
				await this.#settings(connection, frame);
				return;
			case "commands": {
				const { buildAvailableSlashCommands } = await import("../slash-commands/available-commands");
				const commands = await buildAvailableSlashCommands(this.#options.session);
				this.#reply(connection, frame, { success: true, data: { commands } });
				return;
			}
			case "agents":
				await this.#agents(connection, frame);
				return;
			case "monitor_grant": {
				// A full (token) connection is owner-equivalent; it may mint a pane's narrow capability.
				let data: MonitorGrantInfo;
				try {
					data = this.monitor.grant(String(frame.agentId ?? ""));
				} catch (error) {
					this.#reply(connection, frame, {
						success: false,
						error: error instanceof Error ? error.message : String(error),
						code: "unknown_agent",
					});
					return;
				}
				this.#reply(connection, frame, { success: true, data });
				return;
			}
			case "cycle_role_model": {
				if (needTui()) return;
				const direction = frame.direction === "backward" ? "app.model.cycleBackward" : "app.model.cycleForward";
				const result = await presenter!.action(direction);
				this.#reply(connection, frame, { success: result.handled, data: result });
				return;
			}
			case "rewind":
				await this.#rewind(connection, frame);
				return;
			case "todo_set":
				await this.#rpc(connection, { ...frame, type: "set_todos" });
				return;
			case "wait":
				await this.#wait(connection, frame);
				return;
			case "keybindings_get":
			case "keybindings_set":
			case "keybindings_reload":
				this.#keybindings(connection, frame);
				return;
			default:
				this.#reply(connection, frame, { success: false, error: `Unknown command: ${type}` });
		}
	}

	async #wait(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const timeoutMs = Math.min(Math.max(Number(frame.timeoutMs ?? 30_000) || 30_000, 0), 120_000);
		const want = String(frame.for ?? "settled");
		const started = Date.now();
		const handle = typeof frame.requestHandle === "string" ? frame.requestHandle : "";
		if (want === "request" && !handle) {
			this.#reply(connection, frame, {
				success: false,
				error: "wait for request requires requestHandle",
				code: "invalid_value",
			});
			return;
		}
		const paintBaseline = this.#revisions.paint;
		const ready = (): boolean => {
			const session = this.#options.session;
			if (want === "dialog" || want === "approval") return (this.presenter?.dialogs().length ?? 0) > 0;
			if (want === "paint") return this.#revisions.paint > Number(frame.after ?? paintBaseline);
			if (want === "request") return this.#settledHandles.has(handle);
			return !session.isStreaming && session.queuedMessageCount === 0 && !session.isCompacting;
		};
		while (!ready() && Date.now() - started < timeoutMs) {
			await Bun.sleep(50);
		}
		const settled = ready();
		this.#reply(
			connection,
			frame,
			settled
				? { success: true, data: { waited: want, revisions: this.revisions, snapshot: this.snapshot() } }
				: { success: false, error: `timed out waiting for ${want}`, code: "timeout" },
		);
	}

	#keybindings(connection: ControlConnection, frame: Record<string, unknown>): void {
		const bindings = this.presenter?.keybindings;
		if (!bindings) {
			this.#reply(connection, frame, {
				success: false,
				error: "this session has no keybindings store",
				code: "no_tui",
			});
			return;
		}
		const type = String(frame.type);
		if (type === "keybindings_reload") {
			bindings.reload();
			this.#reply(connection, frame, { success: true });
			return;
		}
		if (type === "keybindings_get") {
			const actionId = typeof frame.actionId === "string" ? frame.actionId : undefined;
			this.#reply(connection, frame, {
				success: true,
				data: actionId ? { actionId, keys: bindings.get(actionId) } : { bindings: bindings.all() },
			});
			return;
		}
		const actionId = String(frame.actionId ?? "");
		const keys = Array.isArray(frame.keys) ? frame.keys.filter((key): key is string => typeof key === "string") : [];
		const saved = bindings.set(actionId, keys);
		this.#reply(
			connection,
			frame,
			saved
				? { success: true, data: { actionId, keys } }
				: { success: false, error: "keybindings file is not writable", code: "invalid_value" },
		);
	}

	/** Check the current owner on every event, including the next key in a multi-key injection. */
	blocksInjectedInput(): boolean {
		// Even an authorized client answers by id, never by a key that could remember a grant.
		return (this.presenter?.dialogs() ?? []).some(dialog => dialog.family === "approval");
	}

	#applySubscription(connection: ControlConnection, frame: Record<string, unknown>): void {
		const forwarder = this.#forwarders.get(connection);
		if (!forwarder) return;
		if (Array.isArray(frame.filter)) {
			forwarder.setFilter(frame.filter.filter((item): item is string => typeof item === "string"));
			return;
		}
		if (frame.events === "none") {
			forwarder.setFilter([]);
			return;
		}
		if (frame.events === "lifecycle") {
			forwarder.setFilter([
				"agent_start",
				"agent_end",
				"turn_end",
				"auto_compaction_start",
				"auto_compaction_end",
				"auto_retry_start",
				"auto_retry_end",
				"queue_update",
			]);
			return;
		}
		forwarder.setFilter(null);
	}

	#notePromptResult(frame: object): void {
		const record = frame as { type?: string; requestHandle?: string };
		if (record.type !== "prompt_result" || typeof record.requestHandle !== "string") return;
		this.#openHandles.delete(record.requestHandle);
		this.#settledHandles.add(record.requestHandle);
	}

	/** A control capture is recording; the terminal's own push-to-talk refuses to start meanwhile. */
	get dictationActive(): boolean {
		return this.#dictation !== undefined;
	}

	/**
	 * The dictation a control connection drives, or undefined for a headless session (no terminal owns a
	 * microphone there). One capture at a time per process: frames go only to the connection that started
	 * it, it is draft-only like stdio dictation, and the terminal's own recording blocks it.
	 */
	#dictationFor(connection: ControlConnection): RpcDictationControl | undefined {
		const presenter = this.presenter;
		if (!presenter) return undefined;
		const host = this;
		return {
			get active() {
				return host.#dictation?.owner === connection;
			},
			async start(captureId: string): Promise<void> {
				if (host.#dictation) {
					throw new Error(
						host.#dictation.owner === connection
							? "A dictation capture is already active"
							: "Dictation is already active on another control connection",
					);
				}
				if (presenter.dictationBusy()) throw new Error("The terminal's own dictation is active");
				const bridge: RpcDictationBridge = new RpcDictationBridge(
					host.#options.session,
					frame => {
						connection.write(frame);
						if (frame.type === "dictation_end" && host.#dictation?.bridge === bridge) host.#dictation = undefined;
					},
					host.#options.createDictationController,
				);
				host.#dictation = { owner: connection, bridge };
				try {
					await bridge.start(captureId);
				} catch (error) {
					if (host.#dictation?.bridge === bridge) host.#dictation = undefined;
					throw error;
				}
			},
			async stop(): Promise<{ text: string }> {
				const current = host.#dictation;
				if (!current || current.owner !== connection) return { text: "" };
				return current.bridge.stop();
			},
		};
	}

	/** Retire the connection's microphone subscription before reserved terminal recording. */
	cancelDictation(reason?: string): void {
		const current = this.#dictation;
		this.#dictation = undefined;
		current?.bridge.dispose(reason);
	}

	/** End a connection's capture without a stop: the microphone closes with the connection that asked for it. */
	#endDictationOf(connection: ControlConnection): void {
		if (this.#dictation?.owner === connection) this.cancelDictation();
	}

	#closeBridges(connection: ControlConnection): void {
		this.#endDictationOf(connection);
		const bridges = this.#bridges.get(connection);
		if (!bridges) return;
		this.#bridges.delete(connection);
		bridges.forwarder.dispose();
		bridges.hostTools.close("control connection closed");
		this.#revokeHostTools(bridges.hostTools, "control connection closed");
		bridges.hostUris.clear("control connection closed");
		bridges.approvals.close("control connection closed");
		bridges.pending.rejectAll("control connection closed");
	}

	#revokeHostTools(bridge: RpcHostToolBridge, message: string): void {
		const removal = bridge
			.revokeTools(message, tools => this.#options.session.refreshRpcHostTools(tools, bridge))
			.catch(error => logger.warn("control: host tool removal failed", { error: String(error) }));
		this.#hostToolRemovals.add(removal);
		void removal.finally(() => this.#hostToolRemovals.delete(removal));
	}

	async #routeSideChannel(connection: ControlConnection, frame: Record<string, unknown>): Promise<boolean> {
		const type = String(frame.type ?? "");
		if (
			type !== "host_tool_result" &&
			type !== "host_tool_update" &&
			type !== "host_uri_result" &&
			type !== "tool_approval_response" &&
			type !== "plan_proposal_response" &&
			type !== "extension_ui_response"
		) {
			return false;
		}
		if (type === "tool_approval_response") {
			this.#reply(connection, frame, {
				success: false,
				error: "approvals belong to the pane",
				code: "approval_owner_only",
			});
			return true;
		}
		if (isRpcPlanProposalResponse(frame)) {
			this.#planMode?.handleProposalResponse(frame);
			this.#reply(connection, frame, { success: true });
			return true;
		}
		await this.#handlerFor(connection);
		const bridges = this.#bridges.get(connection);
		if (!bridges) return false;
		const { dispatchRpcControlFrame } = await import("../modes/rpc/rpc-mode");
		const handled = dispatchRpcControlFrame(frame, {
			handleCommand: async () => ({ type: "response", command: type, success: false, error: "not a command" }),
			output: outbound => connection.write(outbound),
			errorResponse: (id, command, message) => ({ id, type: "response", command, success: false, error: message }),
			pendingExtensionRequests: bridges.pending,
			onHostToolResult: result => {
				bridges.hostTools.handleResult(result);
			},
			onHostToolUpdate: update => {
				bridges.hostTools.handleUpdate(update);
			},
			onHostUriResult: result => {
				bridges.hostUris.handleResult(result);
			},
			onToolApprovalResponse: response => bridges.approvals.handleResponse(response),
		});
		if (!handled) return false;
		this.#reply(connection, frame, { success: true });
		return true;
	}

	async #serve(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const tools = Array.isArray(frame.tools) ? frame.tools : undefined;
		const schemes = Array.isArray(frame.schemes) ? frame.schemes : undefined;
		if (!tools && !schemes) {
			this.#reply(connection, frame, {
				success: false,
				error: "serve requires tools or schemes",
				code: "invalid_value",
			});
			return;
		}
		const data: Record<string, unknown> = { serviceId: `svc-${connection.id}` };
		if (tools) {
			const response = await this.#runRpc(connection, { type: "set_host_tools", tools });
			if (!response.success) {
				this.#reply(connection, frame, { success: false, error: rpcError(response), code: "invalid_value" });
				return;
			}
			data.tools = (response as { data?: unknown }).data;
		}
		if (schemes) {
			const response = await this.#runRpc(connection, { type: "set_host_uri_schemes", schemes });
			if (!response.success) {
				// Leave no half-installed service behind.
				if (tools) await this.#runRpc(connection, { type: "set_host_tools", tools: [] });
				this.#reply(connection, frame, { success: false, error: rpcError(response), code: "invalid_value" });
				return;
			}
			data.schemes = (response as { data?: unknown }).data;
		}
		this.#reply(connection, frame, { success: true, data });
	}

	async #unserve(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const serviceId = `svc-${connection.id}`;
		if (typeof frame.serviceId === "string" && frame.serviceId !== serviceId) {
			this.#reply(connection, frame, {
				success: false,
				error: `unknown service ${frame.serviceId}`,
				code: "invalid_value",
			});
			return;
		}
		const tools = await this.#runRpc(connection, { type: "set_host_tools", tools: [] });
		const schemes = await this.#runRpc(connection, { type: "set_host_uri_schemes", schemes: [] });
		this.#reply(
			connection,
			frame,
			tools.success && schemes.success
				? { success: true, data: { serviceId } }
				: {
						success: false,
						error: rpcError(tools) ?? rpcError(schemes),
						code: "invalid_value",
					},
		);
	}

	async #dequeue(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const session = this.#options.session;
		if (frame.restoreToDraft === true) {
			if (!this.presenter) {
				this.#reply(connection, frame, { success: false, error: "this session has no TUI", code: "no_tui" });
				return;
			}
			const expected =
				frame.if && typeof frame.if === "object" ? (frame.if as Record<string, unknown>).draft : undefined;
			if (typeof expected !== "number") {
				this.#reply(connection, frame, {
					success: false,
					error: "dequeue into the draft requires if.draft",
					code: "precondition_required",
				});
				return;
			}
			if (session.queuedMessageCount === 0) {
				this.#reply(connection, frame, { success: false, error: "no queued message", code: "empty_queue" });
				return;
			}
			const result = await this.presenter.action("app.message.dequeue");
			this.#reply(connection, frame, {
				success: result.handled,
				data: { restored: this.presenter.draft(), revisions: this.revisions },
			});
			return;
		}
		const popped = session.popLastQueuedMessage();
		this.#reply(
			connection,
			frame,
			popped
				? { success: true, data: { message: popped } }
				: { success: false, error: "no queued message", code: "empty_queue" },
		);
	}

	#requests(connection: ControlConnection, frame: Record<string, unknown>): void {
		const handle = typeof frame.requestHandle === "string" ? frame.requestHandle : undefined;
		if (handle) {
			const status = this.#settledHandles.has(handle)
				? "settled"
				: this.#openHandles.has(handle)
					? "open"
					: undefined;
			this.#reply(
				connection,
				frame,
				status
					? { success: true, data: { requestHandle: handle, status } }
					: { success: false, error: `unknown request ${handle}`, code: "unknown_request" },
			);
			return;
		}
		this.#reply(connection, frame, {
			success: true,
			data: { open: [...this.#openHandles], settled: [...this.#settledHandles] },
		});
	}

	async #switchModel(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const session = this.#options.session;
		const base = typeof frame.selector === "string" ? frame.selector.trim() : "";
		if (!base) {
			this.#reply(connection, frame, {
				success: false,
				error: "switch_model requires a selector",
				code: "invalid_value",
			});
			return;
		}
		const selector = typeof frame.thinkingLevel === "string" ? `${base}:${frame.thinkingLevel}` : base;
		const resolved = resolveSessionModelSelector(selector, session, session.settings);
		if (!resolved.model) {
			this.#reply(connection, frame, { success: false, error: `Unknown model: ${selector}`, code: "unknown_model" });
			return;
		}
		// With a pane, go through /switch so the status line and title refresh as if typed.
		if (this.presenter) {
			await this.presenter.submit(`/switch ${selector}`, undefined, currentControlActor());
		} else await session.setModelTemporary(resolved.model, resolved.thinkingLevel);
		const model = session.model;
		const applied =
			model && model.provider === resolved.model.provider && model.id === resolved.model.id
				? "immediate"
				: "deferred";
		this.#reply(connection, frame, {
			success: true,
			data: {
				model: model ? `${model.provider}/${model.id}` : null,
				thinkingLevel: session.thinkingLevel,
				applied,
			},
		});
	}

	async #rewind(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const entryId = typeof frame.entryId === "string" ? frame.entryId : "";
		if (!entryId) {
			this.#reply(connection, frame, { success: false, error: "rewind requires entryId", code: "invalid_value" });
			return;
		}
		const prefillDraft = frame.prefillDraft === true;
		if (prefillDraft) {
			const expected =
				frame.if && typeof frame.if === "object" ? (frame.if as Record<string, unknown>).draft : undefined;
			if (typeof expected !== "number") {
				this.#reply(connection, frame, {
					success: false,
					error: "rewind with prefillDraft requires if.draft",
					code: "precondition_required",
				});
				return;
			}
		}
		let outcome: RewindOutcome;
		if (this.presenter) {
			outcome = await this.presenter.rewind(entryId, prefillDraft);
		} else {
			const session = this.#options.session;
			if (!session.sessionManager.getEntry(entryId)) {
				outcome = { status: "invalid", error: `no transcript entry ${entryId}` };
			} else {
				const result = await session.navigateTree(entryId, { summarize: false });
				outcome = { status: result.cancelled ? "cancelled" : "rewound" };
			}
		}
		if (outcome.status === "rewound") this.bumpGeneration();
		this.#reply(
			connection,
			frame,
			outcome.status === "invalid" || outcome.status === "cancelled"
				? { success: false, error: outcome.error ?? `rewind ${outcome.status}`, code: `rewind_${outcome.status}` }
				: { success: true, data: { ...outcome, revisions: this.revisions } },
		);
	}

	/** A session replaced under the connection bumps generation; any identity change republishes. */
	#noteSessionIdentity(): void {
		const id = this.#options.session.sessionId;
		if (id !== this.#seenSessionId) {
			this.#seenSessionId = id;
			this.bumpGeneration();
		}
		if (this.#currentIdentityKey() !== this.#identityKey) this.#refreshIdentity();
	}

	async #settings(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const session = this.#options.session;
		const path = typeof frame.path === "string" ? frame.path : "";
		const type = String(frame.type);
		if (type === "settings_get" && !path) {
			this.#reply(connection, frame, {
				success: true,
				data: { approvals: cfgControlApprovals.get(session.settings) === true },
			});
			return;
		}
		const setting = lookup(path);
		if (!setting) {
			this.#reply(connection, frame, { success: false, error: `unknown setting ${path}`, code: "unknown_setting" });
			return;
		}
		const secretInputDisabled = () => setting.isCredential && cfgControlSecretInput.get(session.settings) !== true;
		if (type === "settings_get") {
			if (secretInputDisabled()) {
				this.#reply(connection, frame, {
					success: false,
					error: "credential settings stay in the pane",
					code: "secret_input_disabled",
				});
				return;
			}
			const member = typeof frame.member === "string" ? frame.member : undefined;
			this.#reply(connection, frame, {
				success: true,
				data: { path, member, value: readSetting(session.settings, path, member) },
			});
			return;
		}
		if (
			APPROVAL_GATED_SETTINGS.some(id => path === id || path.startsWith(`${id}.`)) &&
			!cfgControlApprovals.get(session.settings)
		) {
			this.#reply(connection, frame, {
				success: false,
				error: "approval settings belong to the pane (control.approvals is off)",
				code: "approval_owner_only",
			});
			return;
		}
		// A supplied member must name one entry; treating a malformed one as absent would erase the whole map.
		if (
			frame.member !== undefined &&
			(typeof frame.member !== "string" || frame.member === "" || setting.type !== "record")
		) {
			this.#reply(connection, frame, {
				success: false,
				error: "member must be a non-empty string on a record setting",
				code: "invalid_value",
			});
			return;
		}
		// A set without a value would otherwise become an unset.
		if (frame.type === "settings_set" && !("value" in frame)) {
			this.#reply(connection, frame, {
				success: false,
				error: "settings_set requires a value",
				code: "invalid_value",
			});
			return;
		}
		const member = frame.member;
		const scope = frame.scope === undefined || frame.scope === "persist" ? "global" : frame.scope;
		if (scope !== "runtime" && scope !== "global" && scope !== "project" && scope !== "session") {
			this.#reply(connection, frame, {
				success: false,
				error: "Unknown settings write scope",
				code: "invalid_value",
			});
			return;
		}
		if (scope === "session" && !session.sessionFile?.endsWith(".jsonl")) {
			this.#reply(connection, frame, {
				success: false,
				error: "This host has no session file",
				code: "invalid_value",
			});
			return;
		}
		const hideValue = secretInputDisabled();
		try {
			const status = await writeSetting(session.settings, setting, {
				scope,
				member,
				value: type === "settings_unset" ? undefined : frame.value,
			});
			if (status === "conflict") {
				this.#reply(connection, frame, {
					success: false,
					error: `The ${scope} settings file changed on disk; ${path} was not written`,
					code: "conflict",
				});
				return;
			}
			this.#notify(connection, `settings ${path}`);
			this.#reply(connection, frame, {
				success: true,
				data:
					hideValue || secretInputDisabled()
						? { path, member }
						: { path, member, value: readSetting(session.settings, path, member) },
			});
		} catch (error) {
			this.#reply(connection, frame, {
				success: false,
				error:
					hideValue || secretInputDisabled()
						? `Cannot write credential setting ${path}`
						: error instanceof Error
							? error.message
							: String(error),
				code: "invalid_value",
			});
		}
	}

	#mailboxId(): string {
		return `ctl:${this.instanceId.slice(0, 8)}`;
	}

	#ensureMailbox(): string {
		const id = this.#mailboxId();
		const registry = AgentRegistry.global();
		if (!registry.get(id)) {
			const root = this.#options.session.getAgentId();
			registry.register({
				id,
				displayName: "⌁ control",
				kind: "mailbox",
				parentId: root,
				session: null,
				status: "idle",
			});
		}
		return id;
	}

	async #agents(connection: ControlConnection, frame: Record<string, unknown>): Promise<void> {
		const op = String(frame.op ?? "list");
		const registry = AgentRegistry.global();
		const mailboxId = this.#ensureMailbox();
		if (op === "list") {
			this.#reply(connection, frame, {
				success: true,
				data: {
					mailboxId,
					inboxHandle: `${this.instanceId}:${mailboxId}`,
					agents: registry.list().map(ref => ({ id: ref.id, status: ref.status, kind: ref.kind })),
				},
			});
			return;
		}
		if (op === "describe") {
			const ref = registry.get(String(frame.agentId ?? frame.to ?? ""));
			this.#reply(
				connection,
				frame,
				ref
					? {
							success: true,
							data: { id: ref.id, status: ref.status, kind: ref.kind, displayName: ref.displayName },
						}
					: { success: false, error: "unknown agent", code: "unknown_agent" },
			);
			return;
		}
		if (op === "send") {
			const result = await executeSend(
				{ registry, senderId: mailboxId, sessionFileHint: this.#options.session.sessionFile },
				{ to: String(frame.to ?? ""), message: String(frame.message ?? "") },
			);
			this.#reply(connection, frame, {
				success: result.isError !== true,
				data: { ...result.details, inboxHandle: `${this.instanceId}:${mailboxId}`, from: mailboxId },
				error: result.isError
					? result.content.map(part => (part.type === "text" ? part.text : "")).join("")
					: undefined,
			});
			return;
		}
		if (op === "inbox" || op === "wait") {
			const bus = IrcBus.global();
			const from = typeof frame.from === "string" ? frame.from : undefined;
			if (op === "inbox") {
				const messages = frame.peek === true ? bus.peek(mailboxId, from) : [];
				if (frame.peek !== true) {
					const taken = bus.take(mailboxId, from);
					this.#reply(connection, frame, {
						success: true,
						data: { inboxHandle: `${this.instanceId}:${mailboxId}`, messages: taken ? [taken] : [] },
					});
					return;
				}
				this.#reply(connection, frame, {
					success: true,
					data: { inboxHandle: `${this.instanceId}:${mailboxId}`, messages },
				});
				return;
			}
			const timeoutMs = Math.min(Math.max(Number(frame.timeoutMs ?? 1000) || 1000, 0), 120_000);
			const waited = await bus.wait(mailboxId, { from }, timeoutMs);
			this.#reply(
				connection,
				frame,
				waited
					? { success: true, data: { inboxHandle: `${this.instanceId}:${mailboxId}`, message: waited } }
					: { success: false, error: "timed out waiting for mail", code: "timeout" },
			);
			return;
		}
		this.#reply(connection, frame, { success: false, error: `unsupported agents op ${op}` });
	}

	#notify(connection: ControlConnection, what: string): void {
		const text = `⌁ ${connection.label}#${connection.id}: ${what}`;
		this.presenter?.notify(text);
		this.#options.session.emitNotice("info", text, "control");
	}

	#reply(
		connection: ControlConnection,
		frame: Record<string, unknown>,
		result: { success: boolean; data?: unknown; error?: string; code?: string },
	): void {
		const response: ControlResponse = {
			type: "response",
			command: String(frame.type ?? ""),
			requestId: typeof frame.requestId === "string" ? frame.requestId : undefined,
			id: typeof frame.id === "string" ? frame.id : undefined,
			success: result.success,
			...(result.data !== undefined ? { data: result.data } : {}),
			...(result.error ? { error: result.error } : {}),
			...(result.code ? { code: result.code } : {}),
		};
		connection.respond(response);
	}
}

/** Start the host unless the flag or setting disables it. */
export async function startControlHost(
	options: ControlHostOptions & { enabled: boolean },
): Promise<ControlHost | undefined> {
	if (!options.enabled || process.platform === "win32") return undefined;
	const host = new ControlHost(options);
	try {
		await host.start();
	} catch (error) {
		logger.warn("control: failed to publish", { error: String(error) });
		return undefined;
	}
	return host;
}
