// Wire mirror of core/internal/hostproto/hostproto.go. Frames are LF-delimited JSON.
export const HOST_PROTOCOL_VERSION = 1;

interface RequestFrame {
	id: string;
}

interface EpochRequest extends RequestFrame {
	agentId: string;
	epoch: number;
}

interface ReplyFrame {
	re: string;
}

export interface Hello extends RequestFrame {
	kind: "hello";
	protocolVersion: number;
	buildVersion: string;
	schemaHash: string;
	formatVersion: number;
	hostId: string;
	/** SHA-256 of the inherited host launch token; absent for in-process embeddings. */
	launchToken?: string;
}

export interface Welcome extends ReplyFrame {
	kind: "welcome";
	daemon: string;
}

export interface SessionOpen extends EpochRequest {
	kind: "session_open";
	journalPath: string;
	committedLength: number;
	leafId: string;
	title: string;
	cwd: string;
	engine: string;
}

export interface SessionOpenReply extends ReplyFrame {
	kind: "session_open_reply";
	agentId: string;
	epoch: number;
	leafId: string;
	error?: string;
}

export interface SessionClose extends EpochRequest {
	kind: "session_close";
	reason: string;
}

export interface MarkerRequest extends EpochRequest {
	kind: "marker_request";
	customType: string;
	/** JSON text, not a decoded object. */
	data: string;
}

export interface StorageOp extends EpochRequest {
	kind: "storage_op";
	op: "append" | "rewrite" | "title";
	lines?: string[];
	/** Rewrite CAS length; -1 when unused. */
	expectedSize: number;
	title?: string;
	titleSource?: string;
	updatedAt?: string;
}

export interface StorageAck extends ReplyFrame {
	kind: "storage_ack";
	ok: boolean;
	committedLength: number;
	leafId: string;
	error?: string;
}

export interface ToolGate extends EpochRequest {
	kind: "tool_gate";
	turnId: string;
	entryId: string;
	toolCallId: string;
	toolName: string;
	/** Recheck the inner tool grant under an already allowed parent execution; do not record a second allow. */
	nested?: { parentToolCallId: string };
}

export interface ToolGateReply extends ReplyFrame {
	kind: "tool_gate_reply";
	entryId: string;
	toolCallId: string;
	decision: "allowed" | "denied" | "stale_epoch";
	ticket?: string;
}

export interface RunLicence extends EpochRequest {
	kind: "run_licence";
	origin: string;
}

export interface RequestLicence extends EpochRequest {
	kind: "request_licence";
	provider: string;
	account: string;
	requestId: string;
}

export interface LicenceReply extends ReplyFrame {
	kind: "licence_reply";
	requestId?: string;
	allowed: boolean;
	reason?: string;
}

// Deliberately no epoch: release returns an already-issued request slot.
export interface RequestRelease extends RequestFrame {
	kind: "request_release";
	agentId: string;
	requestId: string;
}

export type HostRequest = Hello | StorageOp | ToolGate | RunLicence | RequestLicence | RequestRelease;
export type DaemonRequest = SessionOpen | SessionClose | MarkerRequest;
export type HostReply = SessionOpenReply;
export type DaemonReply = Welcome | StorageAck | ToolGateReply | LicenceReply;
export type HostFrame = HostRequest | DaemonRequest | HostReply | DaemonReply;
