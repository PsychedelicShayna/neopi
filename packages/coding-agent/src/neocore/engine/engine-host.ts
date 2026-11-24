import type { AgentToolContext, StreamFn, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl, MessageOrigin, Model } from "@oh-my-pi/pi-ai";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import type { Settings } from "../../config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "../../sdk";
import type { AgentSession } from "../../session/agent-session";
import { readToolExecutionStart } from "../../session/exit-diagnostics";
import { SessionManager } from "../../session/session-manager";
import { BUILTIN_TOOL_HELP, BUILTIN_TOOL_NAMES } from "../../tools/builtin-names";
import { HOST_PROTOCOL_VERSION, type Hello, type SessionOpen, type ToolGate } from "../hostproto";
import { bindNativeRpcSession, type KeyedRpcSession } from "../publish/native-mux";
import { DaemonSessionStorage } from "../storage/daemon-session-storage";
import type { Delivery, EngineInbound, EngineTransport, NativeRpc } from "./frames";
import { createDrainFetch } from "./drain-fetch";
import { SocketEngineTransport } from "./socket";

const DELIVERED = "neocore.delivered";
const ORIGIN = "NeoCore room";
const TURN = "neocore.turn";
const UNSUPPORTED_TOOLS: Record<string, true> = { task: true, irc: true };
const DEFAULT_TOOLS = BUILTIN_TOOL_NAMES.filter(name => BUILTIN_TOOL_HELP[name].defaultState !== "off");
const NATIVE_DAEMON_COMMANDS: ReadonlySet<string> = new Set([
	"prompt",
	"steer",
	"follow_up",
	"abort_and_prompt",
	"new_session",
	"switch_session",
	"open_session",
	"branch",
	"fork",
]);

export interface EngineHostOptions {
	identity: Pick<Hello, "buildVersion" | "formatVersion" | "hostId" | "schemaHash" | "launchToken">;
	settings: Settings;
	sessionOptions?: (open: SessionOpen) => Omit<CreateAgentSessionOptions, "settings" | "sessionManager">;
	/** Non-secret daemon account identity for the model selected by this hosted session. */
	accountFor(session: AgentSession, model: Model): string;
	fetch?: FetchImpl;
	rpcOptions?: KeyedRpcSession["options"];
	toolStartTimeoutMs?: number;
}

interface PendingDelivery {
	frame: Delivery;
	markerEntryId: string;
}

interface ActiveToolExecution {
	name: string;
	entryId: string;
	turnId: string;
	call: ToolCallContext | undefined;
}

interface LiveSession {
	open: SessionOpen;
	session: AgentSession;
	stop: AbortController;
	rpc?: { receive(frame: unknown): void; close(): Promise<void> };
	close?: Promise<void>;
	deliveryIds: Set<string>;
	pending: Map<string, PendingDelivery>;
	pendingIds: Set<string>;
	startIndex: number;
	entered: Set<string>;
	enteredTurnId?: string;
	activeTools: Map<string, ActiveToolExecution>;
	licence?: string;
}

/** One host process has one shell policy: the existing process-wide executor loads it.
 * Per-session settings sidecars do not change the executor's shell policy. */
export class EngineHost {
	readonly #transport: EngineTransport;
	readonly #options: EngineHostOptions;
	readonly #life = new AbortController();
	readonly #closed = Promise.withResolvers<void>();
	readonly #sessions = new Map<string, Promise<LiveSession>>();
	readonly #fetch: FetchImpl;
	#draining = false;
	#close?: Promise<void>;

	constructor(transport: EngineTransport | string, options: EngineHostOptions) {
		this.#transport = typeof transport === "string" ? new SocketEngineTransport(transport) : transport;
		this.#options = options;
		this.#fetch = createDrainFetch(options.fetch ?? globalThis.fetch, () => this.#draining);
	}

	/** Run the hosted connection until disconnect or daemon shutdown. */
	async run(): Promise<void> {
		await this.start();
		await this.#closed.promise;
	}

	async start(): Promise<void> {
		let initialFrames: EngineInbound[] | undefined = [];
		this.#transport.listen(
			frame => {
				if (initialFrames) initialFrames.push(frame);
				else this.#runFrame(frame);
			},
			error => void this.#stop(error).catch(error => logger.warn("NeoCore host cleanup failed", { error })),
		);
		const id = crypto.randomUUID();
		try {
			const reply = await untilAborted(AbortSignal.timeout(10_000), () =>
				this.#transport.request({
					kind: "hello",
					id,
					protocolVersion: HOST_PROTOCOL_VERSION,
					...this.#options.identity,
				}),
			);
			if (reply.kind !== "welcome" || reply.re !== id || typeof reply.daemon !== "string" || !reply.daemon) {
				throw new Error("Invalid NeoCore daemon welcome");
			}
			const queued = initialFrames;
			initialFrames = undefined;
			for (const frame of queued) this.#runFrame(frame);
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	async close(): Promise<void> {
		if (this.#close) return this.#close;
		try {
			await this.#stop(new Error("NeoCore engine host closed"));
		} finally {
			this.#transport.close();
		}
	}

	#stop(error: Error): Promise<void> {
		if (this.#close) return this.#close;
		this.#draining = true;
		this.#life.abort(error);
		this.#close = Promise.allSettled(
			[...this.#sessions.values()].map(async opening => {
				await this.#closeSession(await opening);
			}),
		).then(results => {
			this.#sessions.clear();
			for (const result of results) {
				if (result.status === "rejected") logger.warn("NeoCore session teardown failed", { error: result.reason });
			}
			this.#closed.resolve();
		});
		return this.#close;
	}

	#runFrame(frame: EngineInbound): void {
		if (this.#life.signal.aborted) return;
		void this.#handle(frame).catch(error =>
			logger.warn("NeoCore daemon command failed", { kind: frame.kind, error }),
		);
	}

	async #handle(frame: EngineInbound): Promise<void> {
		if (frame.kind === "drain") {
			this.#draining = true;
			return;
		}
		if (frame.kind === "shutdown") {
			await this.close();
			return;
		}
		if (frame.kind === "session_open") {
			await this.#open(frame);
			return;
		}
		const opening = this.#sessions.get(frame.agentId);
		const live = await opening;
		if (!live || live.open.epoch !== frame.epoch || live.close) return;
		switch (frame.kind) {
			case "session_close": {
				let error: string | undefined;
				try {
					await this.#closeSession(live);
				} catch (cause) {
					error = toError(cause).message;
				} finally {
					if (this.#sessions.get(frame.agentId) === opening) this.#sessions.delete(frame.agentId);
				}
				this.#transport.send({
					kind: "session_close_ack",
					re: frame.id,
					agentId: frame.agentId,
					epoch: frame.epoch,
					error,
				});
				break;
			}
			case "marker_request":
				live.session.sessionManager.appendCustomEntry(frame.customType, JSON.parse(frame.data));
				await live.session.sessionManager.flush();
				break;
			case "delivery":
				await this.#deliver(live, frame);
				break;
			case "abort":
				await live.session.abort();
				break;
			case "native_rpc":
				this.#receiveNative(live, frame);
				break;
		}
	}

	async #open(frame: SessionOpen): Promise<void> {
		let leafId = "";
		let error: string | undefined;
		try {
			if (this.#draining) throw new Error("NeoCore engine host is draining");
			if (this.#sessions.has(frame.agentId)) throw new Error(`NeoCore session ${frame.agentId} is already open`);
			const opening = this.#create(frame);
			this.#sessions.set(frame.agentId, opening);
			try {
				const live = await opening;
				leafId = live.session.sessionManager.getLeafId() ?? "";
			} catch (cause) {
				this.#sessions.delete(frame.agentId);
				throw cause;
			}
		} catch (cause) {
			error = toError(cause).message;
		}
		this.#transport.send({
			kind: "session_open_reply",
			re: frame.id,
			agentId: frame.agentId,
			epoch: frame.epoch,
			leafId,
			error,
		});
	}

	async #create(open: SessionOpen): Promise<LiveSession> {
		const storage = new DaemonSessionStorage(
			{
				request: async frame => {
					const reply = await this.#transport.request(frame);
					if (
						reply.kind !== "storage_ack" ||
						typeof reply.ok !== "boolean" ||
						!Number.isSafeInteger(reply.committedLength) ||
						reply.committedLength < 0 ||
						typeof reply.leafId !== "string"
					) {
						throw new Error("Invalid NeoCore storage acknowledgement");
					}
					return reply;
				},
			},
			open.agentId,
			open.epoch,
			open.journalPath,
			open.committedLength,
		);
		const manager = await SessionManager.open(open.journalPath, undefined, storage, {
			initialCwd: open.cwd,
			suppressBreadcrumb: true,
			throwIfMissing: open.committedLength > 0,
		});
		let session: AgentSession | undefined;
		try {
			if ((manager.getLeafId() ?? "") !== open.leafId)
				throw new Error("Daemon and host disagree on the journal leaf");
			await manager.ensureOnDisk();
			if (!open.committedLength && open.title) await manager.setSessionName(open.title, "user");
			await manager.flush();
			const options = this.#options.sessionOptions?.(open);
			const settings = (await this.#options.settings.cloneForCwd(open.cwd)).overlay({
				"ask.timeout": 0,
				"tools.speculativeExecution.enabled": false,
				"task.speculativeLaunch": false,
			});
			({ session } = await createAgentSession({
				...options,
				cwd: open.cwd,
				agentId: open.agentId,
				sessionManager: manager,
				settings,
				bindProcessState: false,
				enableIrc: false,
				cacheWarming: "off",
				toolNames: (options?.toolNames ?? DEFAULT_TOOLS).filter(name => !Object.hasOwn(UNSUPPORTED_TOOLS, name)),
				fetch: this.#fetch,
			}));
			await manager.flush();
			const live: LiveSession = {
				open,
				session,
				stop: new AbortController(),
				deliveryIds: new Set(),
				pending: new Map(),
				pendingIds: new Set(),
				startIndex: manager.getEntriesView().length,
				entered: new Set(),
				activeTools: new Map(),
			};
			const runner = session.extensionRunner;
			if (!runner) throw new Error("Hosted session has no native tool wrapper");
			runner.setHostedToolGate((name, callId, signal, context) =>
				this.#gateTool(live, name, callId, signal, context),
			);
			this.#bindLicence(live);
			const rpc = bindNativeRpcSession({ session, options: this.#options.rpcOptions }, frame => {
				if (!this.#life.signal.aborted)
					this.#transport.send({ kind: "native_rpc", agentId: open.agentId, epoch: open.epoch, frame });
			});
			live.rpc = rpc;
			void rpc.done.catch(error =>
				logger.warn("NeoCore native RPC route closed with an error", { agentId: open.agentId, error }),
			);
			return live;
		} catch (error) {
			if (session) await session.dispose();
			else await manager.close();
			throw error;
		}
	}

	#closeSession(live: LiveSession): Promise<void> {
		return (live.close ??= (async () => {
			live.stop.abort(new Error("NeoCore hosted session closed"));
			try {
				await live.session.abort();
			} finally {
				try {
					await live.rpc?.close();
				} finally {
					await live.session.dispose();
				}
			}
		})());
	}

	#receiveNative(live: LiveSession, { frame }: NativeRpc): void {
		// The daemon owns which journal this route runs against and delivers room prompts itself.
		if (isRecord(frame) && typeof frame.type === "string" && NATIVE_DAEMON_COMMANDS.has(frame.type)) {
			const { agentId, epoch } = live.open;
			this.#transport.send({
				kind: "native_rpc",
				agentId,
				epoch,
				frame: {
					type: "response",
					id: frame.id,
					command: frame.type,
					success: false,
					error: "This command is owned by the NeoCore daemon",
				},
			});
			return;
		}
		live.rpc?.receive(frame);
	}

	async #deliver(live: LiveSession, frame: Delivery): Promise<void> {
		if (this.#draining || live.deliveryIds.has(frame.deliveryId)) return;
		const { session } = live;
		const manager = session.sessionManager;
		const entries = manager.getEntriesView();
		const markerIds = new Set<string>();
		for (const entry of entries) {
			if (
				entry.type === "custom" &&
				entry.customType === DELIVERED &&
				isRecord(entry.data) &&
				entry.data.deliveryId === frame.deliveryId &&
				entry.data.roomSeq === frame.roomSeq
			)
				markerIds.add(entry.id);
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			const origin = entry.message.origin;
			if (
				origin?.label === ORIGIN &&
				origin.requestHandle === frame.deliveryId &&
				markerIds.has(origin.connectionId)
			) {
				await manager.flush();
				this.#ackDelivery(frame, origin.connectionId, entry.id);
				return;
			}
		}
		// A marker with no matching later user record is not a delivery. In particular,
		// a crash may leave only the marker; retry via the same submission path.
		live.deliveryIds.add(frame.deliveryId);
		const markerEntryId = manager.appendCustomEntry(DELIVERED, {
			roomSeq: frame.roomSeq,
			deliveryId: frame.deliveryId,
		});
		const userEntryId = manager.reserveEntryId();
		live.pending.set(userEntryId, { frame, markerEntryId });
		live.pendingIds.add(userEntryId);
		const origin: MessageOrigin = {
			kind: "control",
			label: ORIGIN,
			connectionId: markerEntryId,
			requestHandle: frame.deliveryId,
		};
		let queued = false;
		const options = {
			entryId: userEntryId,
			origin,
			expandPromptTemplates: false,
			onPromptQueued: () => {
				queued = true;
			},
		};
		try {
			await manager.flush();
			if (this.#draining || live.stop.signal.aborted) return;
			if (session.isStreaming) {
				await session.followUp(frame.text, undefined, options);
			} else {
				await session.prompt(frame.text, { ...options, runCommands: false, throwOnDrop: true });
			}
		} finally {
			if (!queued || live.stop.signal.aborted) {
				this.#forgetDelivery(live, userEntryId);
			}
		}
	}

	#forgetDelivery(live: LiveSession, userEntryId: string): void {
		const delivery = live.pending.get(userEntryId);
		if (!delivery) return;
		live.pending.delete(userEntryId);
		live.pendingIds.delete(userEntryId);
		live.deliveryIds.delete(delivery.frame.deliveryId);
		live.session.sessionManager.releaseEntryId(userEntryId);
	}

	#ackDelivery(frame: Delivery, markerEntryId: string, userEntryId: string): void {
		const { agentId, epoch, roomSeq, deliveryId } = frame;
		this.#transport.send({
			kind: "delivery_ack",
			re: frame.id,
			agentId,
			epoch,
			roomSeq,
			deliveryId,
			markerEntryId,
			userEntryId,
		});
	}

	#bindLicence(live: LiveSession): void {
		const { session, open } = live;
		const manager = session.sessionManager;
		const release = (requestId: string): void => {
			if (!this.#life.signal.aborted)
				this.#transport.send({
					kind: "request_release",
					id: crypto.randomUUID(),
					agentId: open.agentId,
					requestId,
				});
		};
		session.agent.addBeforeModelCall(async (_context, signal) => {
			const waiting = signal ? AbortSignal.any([signal, live.stop.signal]) : live.stop.signal;
			try {
				if (live.pending.size) {
					await session.commitTurnInputBeforeRequest(live.pendingIds);
					for (const [userEntryId, { frame, markerEntryId }] of live.pending) {
						const entry = manager.getEntry(userEntryId);
						if (entry?.type !== "message" || entry.message.role !== "user") continue;
						this.#ackDelivery(frame, markerEntryId, userEntryId);
						this.#forgetDelivery(live, userEntryId);
					}
				}
				if (this.#draining || signal?.aborted || live.stop.signal.aborted) return { stop: true };
				const model = session.model;
				if (!model) return { stop: true, reason: "Hosted session has no model" };
				const requestId = crypto.randomUUID();
				const requesting = this.#transport.request({
					kind: "request_licence",
					id: requestId,
					agentId: open.agentId,
					epoch: open.epoch,
					provider: model.provider,
					account: this.#options.accountFor(session, model),
					requestId,
				});
				const reply = await untilAborted(
					waiting,
					requesting.then(reply => {
						if (
							waiting.aborted &&
							reply.kind === "licence_reply" &&
							reply.re === requestId &&
							reply.requestId === requestId &&
							reply.allowed === true
						)
							release(requestId);
						return reply;
					}),
				);
				if (
					reply.kind !== "licence_reply" ||
					reply.re !== requestId ||
					reply.requestId !== requestId ||
					reply.allowed !== true
				) {
					return { stop: true, reason: reply.kind === "licence_reply" ? reply.reason : "Invalid licence reply" };
				}
				if (this.#draining || signal?.aborted || live.stop.signal.aborted) {
					release(requestId);
					return { stop: true };
				}
				live.licence = requestId;
			} catch (error) {
				return { stop: true, reason: toError(error).message };
			}
		});
		const stream: StreamFn = session.agent.streamFn;
		session.agent.streamFn = async (...args) => {
			const requestId = live.licence;
			if (!requestId) throw new Error("NeoCore model request has no licence");
			live.licence = undefined;
			live.startIndex = manager.getEntriesView().length;
			try {
				const result = await stream(...args);
				void result
					.result()
					.finally(() => release(requestId))
					.catch(error => logger.warn("NeoCore request release failed", { error }));
				return result;
			} catch (error) {
				release(requestId);
				throw error;
			}
		};
		session.agent.subscribe(event => {
			if (event.type !== "agent_end" || !live.licence) return;
			const requestId = live.licence;
			live.licence = undefined;
			release(requestId);
		});
	}

	async #gateTool(
		live: LiveSession,
		name: string,
		callId: string,
		signal?: AbortSignal,
		context?: AgentToolContext,
	): Promise<(() => void) | undefined> {
		const refuse = (reason: string) => new Error(`NeoCore tool "${name}" refused: ${reason}`);
		if (Object.hasOwn(UNSUPPORTED_TOOLS, name)) throw refuse("no hosted backend");
		const { session } = live;
		const manager = session.sessionManager;
		const deadline = performance.now() + (this.#options.toolStartTimeoutMs ?? 5_000);
		const waiting = signal ? AbortSignal.any([signal, live.stop.signal]) : live.stop.signal;
		if (context?.xdevTierResolved) {
			const parent = live.activeTools.get(callId);
			if (parent?.name !== "write" || !parent.call || parent.call !== context.toolCall) {
				throw refuse("no active parent execution for this device call");
			}
			try {
				await this.#requestToolGate(
					live,
					{
						turnId: parent.turnId,
						entryId: parent.entryId,
						toolCallId: callId,
						toolName: name,
						nested: { parentToolCallId: callId },
					},
					waiting,
				);
				if (live.activeTools.get(callId) !== parent) throw new Error("parent execution has ended");
				return;
			} catch (error) {
				throw refuse(toError(error).message);
			}
		}
		while (!waiting.aborted && !this.#life.signal.aborted) {
			const entries = manager.getEntriesView();
			let started = false;
			let entryId: string | undefined;
			let turnId: string | undefined;
			for (let i = entries.length - 1; i >= 0; i--) {
				const entry = entries[i]!;
				if (
					!turnId &&
					entry.type === "custom" &&
					entry.customType === TURN &&
					isRecord(entry.data) &&
					typeof entry.data.turnId === "string"
				) {
					turnId = entry.data.turnId;
				}
				if (i < live.startIndex) {
					if (turnId) break;
					continue;
				}
				const start = readToolExecutionStart(entry);
				if (start?.toolCallId === callId && start.toolName === name) started = true;
				if (
					!entryId &&
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some(
						block => block.type === "toolCall" && block.id === callId && block.name === name,
					)
				)
					entryId = entry.id;
			}
			if (started && entryId && turnId) {
				if (live.enteredTurnId !== turnId) {
					live.enteredTurnId = turnId;
					live.entered.clear();
				}
				if (live.entered.has(callId) || live.activeTools.has(callId))
					throw refuse("tool call has already entered the gate");
				live.entered.add(callId);
				try {
					await untilAborted(waiting, () => manager.flush());
					await this.#requestToolGate(live, { turnId, entryId, toolCallId: callId, toolName: name }, waiting);
					live.activeTools.set(callId, { name, entryId, turnId, call: context?.toolCall });
					return () => {
						live.activeTools.delete(callId);
					};
				} catch (error) {
					throw refuse(toError(error).message);
				}
			}
			if (performance.now() >= deadline) throw refuse("no journaled start for this assistant tool call");
			await Bun.sleep(5);
		}
		throw refuse("tool call cancelled");
	}

	async #requestToolGate(
		live: LiveSession,
		call: Pick<ToolGate, "turnId" | "entryId" | "toolCallId" | "toolName" | "nested">,
		signal: AbortSignal,
	): Promise<void> {
		const id = crypto.randomUUID();
		const reply = await untilAborted(signal, () =>
			this.#transport.request({
				kind: "tool_gate",
				id,
				agentId: live.open.agentId,
				epoch: live.open.epoch,
				...call,
			}),
		);
		if (
			reply.kind !== "tool_gate_reply" ||
			reply.re !== id ||
			reply.entryId !== call.entryId ||
			reply.toolCallId !== call.toolCallId
		) {
			throw new Error("invalid tool gate reply");
		}
		if (reply.decision !== "allowed") throw new Error(reply.decision);
		signal.throwIfAborted();
	}
}
