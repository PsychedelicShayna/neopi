/**
 * Remote-object protocols of the main-owned agent singletons, as spoken by a
 * worker's proxies to the main thread's instances (see `./agents`).
 */
import type { IrcDeliveryReceipt, IrcMessage } from "../../irc/irc-types";
import type { IrcReceiver, IrcWaitFilter, UnansweredSend } from "../../irc/bus";
import type { AwaitHoldOptions, AwaitWaiter } from "../../registry/agent-awaits";
import type { AdoptOptions, AgentReleaseOptions } from "../../registry/agent-lifecycle";
import type {
	AgentHistorySummary,
	AgentRef,
	AgentRefExpectation,
	AgentRegistryApi,
	AgentStatus,
	RegisterInput,
	RegistryListener,
	SubagentTranscriptReservation,
	SubagentTranscriptSelection,
	TranscriptHandoff,
	TranscriptPlacement,
} from "../../registry/agent-registry";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import type { ProjectPathMove } from "../../session/move-control";
import type { RpcMethod } from "../rpc";
import type { IrcSend } from "../../irc/bus";
import type { IrcSendOptions } from "../../irc/bus";
import type { SessionIrcPeer } from "../../irc/session-transport";
import type { IrcSessionSendOptions } from "../../irc/bus";
import type { IrcSessionSendResult } from "../../irc/bus";
import type { IrcGroupRequest } from "../../irc/groups";
import type { IrcGroupResult } from "../../irc/groups";
import type { IrcLocalMessage } from "../../irc/bus";

/** Remote-object kind of the main `AgentRegistry`. */
export const AGENT_REGISTRY_KIND = "agent-registry";
/** Remote-object kind of the main `AgentLifecycleManager`. */
export const AGENT_LIFECYCLE_KIND = "agent-lifecycle";
/** Remote-object kind of the main `IrcBus`. */
export const IRC_BUS_KIND = "irc-bus";
/** Remote-object kind of main's per-worker session bridge. */
export const AGENT_SESSION_BRIDGE_KIND = "agent-session-bridge";
/** Remote-object kind of a worker's session publisher. */
export const AGENT_SESSION_HOST_KIND = "agent-session-host";

/** `AgentRegistryApi` (with its `awaits`) over the link. */
export type AgentRegistryProtocol = {
	register: RpcMethod<[input: RegisterInput], AgentRef>;
	registerIfAvailable: RpcMethod<[input: RegisterInput, expected: AgentRef | null], AgentRef | undefined>;
	reopen: RpcMethod<[id: string, expected: AgentRef], AgentRef | undefined>;
	reserveLaunch: RpcMethod<[id: string, token?: string], string | undefined>;
	releaseLaunch: RpcMethod<[id: string, token: string], void>;
	setHistory: RpcMethod<[id: string, history: AgentHistorySummary, expectedSessionFile?: string], boolean>;
	adoptProjectPaths: RpcMethod<[token: string, paths: readonly ProjectPathMove[]], void>;
	setStatus: RpcMethod<[id: string, status: AgentStatus, expected?: AgentRefExpectation], boolean>;
	markResultAccepted: RpcMethod<[id: string, expected?: AgentRefExpectation, responseAt?: number], boolean>;
	staleAcceptedRuns: RpcMethod<[], AgentRef[]>;
	setActivity: RpcMethod<[id: string, activity: string, expected?: AgentRefExpectation], void>;
	attachSession: RpcMethod<
		[id: string, session: AgentSessionHandle, sessionFile?: string | null, expected?: AgentRefExpectation],
		boolean
	>;
	detachSession: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	unregister: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	beginTranscriptMove: RpcMethod<[source: string], () => void>;
	reserveSubagentTranscript: RpcMethod<
		[parentId: string, parentFile: string, targetFile?: string, targetToken?: number],
		SubagentTranscriptReservation
	>;
	watchTranscriptTarget: RpcMethod<
		[file: string, verifyIdentity?: boolean, handoff?: TranscriptHandoff],
		SubagentTranscriptSelection
	>;
	resolveSubagentParent: RpcMethod<[parentId: string, parentFile: string], string>;
	isTranscriptMoveActive: RpcMethod<[source: string, includeAncestors?: boolean], boolean>;
	rebaseSessionFiles: RpcMethod<
		[
			source: string,
			destination: string,
			transcripts: readonly (readonly [string, string])[],
			artifactsRenamed?: boolean,
			placement?: TranscriptPlacement,
		],
		void
	>;
	get: RpcMethod<[id: string], AgentRef | undefined>;
	list: RpcMethod<[], readonly AgentRef[]>;
	listVisibleTo: RpcMethod<[id: string], AgentRef[]>;
	rootOf: RpcMethod<[id: string], AgentRef | undefined>;
	rootForSession: RpcMethod<[session: AgentSessionHandle], AgentRef | undefined>;
	isInRootTree: RpcMethod<[id: string, root: AgentRef | undefined], boolean>;
	runGeneration: RpcMethod<[ref: AgentRef], number>;
	isRunning: RpcMethod<[ref: AgentRef], boolean>;
	/** One forwarding subscription per worker; returns a sync unsubscribe. */
	subscribe: RpcMethod<[listener: RegistryListener], () => void>;
	awaitsHold: RpcMethod<[waiter: string, awaited: readonly string[], options: AwaitHoldOptions], () => void>;
	awaitsBlocksOn: RpcMethod<[agent: string, target: string, sentAt: number], boolean>;
	awaitsBlockedVia: RpcMethod<[agent: string, target: string, sentAt: number], readonly string[] | undefined>;
	awaitsWaitersOn: RpcMethod<[target: string], AwaitWaiter[]>;
	/** One forwarding subscription per worker; returns a sync unsubscribe. */
	awaitsSubscribe: RpcMethod<[listener: () => void], () => void>;
};

/** `AgentLifecycleApi` over the link (the persisted reviver factory and teardown stay main-only). */
export type AgentLifecycleProtocol = {
	adopt: RpcMethod<[id: string, opts: AdoptOptions, expected?: AgentRefExpectation], boolean>;
	has: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	reclaimDeadCorpse: RpcMethod<[id: string, expected: AgentRef], boolean>;
	manages: RpcMethod<[registry: AgentRegistryApi], boolean>;
	isParking: RpcMethod<[id: string, expected?: AgentRefExpectation], boolean>;
	park: RpcMethod<[id: string], void>;
	ensureLive: RpcMethod<[id: string], AgentSessionHandle>;
	release: RpcMethod<[id: string, expected?: AgentRefExpectation, options?: AgentReleaseOptions], boolean>;
};

/** `IrcBusApi` over the link. */
export type IrcBusProtocol = {
	send: RpcMethod<[msg: IrcSend, opts?: IrcSendOptions], IrcDeliveryReceipt>;
	listSessions: RpcMethod<[sender: string], SessionIrcPeer[]>;
	sendToSession: RpcMethod<
		[sender: string, sessionId: string, body: string, options?: IrcSessionSendOptions],
		IrcSessionSendResult
	>;
	group: RpcMethod<[sender: string, request: IrcGroupRequest], IrcGroupResult>;
	filterBroadcastTargets: RpcMethod<[sender: string, targets: string[]], string[]>;
	sentSince: RpcMethod<[from: string, to: string, sinceTs: number], boolean>;
	unansweredSends: RpcMethod<[from: string, sinceTs: number], UnansweredSend[]>;
	lastMessageAt: RpcMethod<[from: string, to: string], number | undefined>;
	wait: RpcMethod<
		[
			agentId: string,
			filter: IrcWaitFilter,
			timeoutMs: number,
			signal?: AbortSignal,
			options?: { drainPending?: boolean },
		],
		IrcMessage | null
	>;
	take: RpcMethod<[agentId: string, from?: string], IrcMessage | undefined>;
	park: RpcMethod<[msg: IrcLocalMessage], IrcMessage>;
	peek: RpcMethod<[agentId: string, from?: string], IrcMessage[]>;
	unreadCount: RpcMethod<[agentId: string], number>;
	recordReply: RpcMethod<[from: string, to: string], void>;
	attachReceiver: RpcMethod<[agentId: string, receive: IrcReceiver], () => void>;
	hasReceiver: RpcMethod<[agentId: string], boolean>;
	handToReceiver: RpcMethod<[agentId: string, message: Pick<IrcMessage, "from" | "body">], void>;
};
