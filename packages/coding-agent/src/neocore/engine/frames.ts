import type { DaemonReply, DaemonRequest, HostReply, HostRequest } from "../hostproto";

// These additional frames are local to the TypeScript slice until the Go socket lands.
interface SessionFrame {
	id: string;
	agentId: string;
	epoch: number;
}

export interface Delivery extends SessionFrame {
	kind: "delivery";
	roomSeq: number;
	deliveryId: string;
	text: string;
}

export interface DeliveryAck {
	kind: "delivery_ack";
	re: string;
	agentId: string;
	epoch: number;
	roomSeq: number;
	deliveryId: string;
	markerEntryId: string;
	userEntryId: string;
}

interface AbortSession extends SessionFrame {
	kind: "abort";
}

interface Drain {
	kind: "drain";
}

interface Shutdown {
	kind: "shutdown";
}

interface SessionCloseAck {
	kind: "session_close_ack";
	re: string;
	agentId: string;
	epoch: number;
	error?: string;
}

export interface NativeRpc {
	kind: "native_rpc";
	agentId: string;
	epoch: number;
	frame: unknown;
}

export type EngineInbound = DaemonRequest | Delivery | AbortSession | Drain | Shutdown | NativeRpc;
export type EngineOutbound = HostRequest | HostReply | DeliveryAck | SessionCloseAck | NativeRpc;

/** One private daemon connection. Request replies and pushed session frames are independently routed. */
export interface EngineTransport {
	request(frame: HostRequest): Promise<DaemonReply>;
	send(frame: EngineOutbound): void;
	listen(receive: (frame: EngineInbound) => void, disconnected: (error: Error) => void): void;
	close(): void;
}
