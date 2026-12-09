import * as net from "node:net";
import { isRecord, toError } from "@oh-my-pi/pi-utils";
import type { DaemonReply, HostRequest } from "../hostproto";
import { readJsonFrames } from "../publish/json-link";
import type { EngineInbound, EngineOutbound, EngineTransport } from "./frames";

interface Pending {
	resolve: (reply: DaemonReply) => void;
	reject: (error: Error) => void;
}

export class SocketEngineTransport implements EngineTransport {
	readonly #socket: net.Socket;
	readonly #pending = new Map<string, Pending>();
	#failure?: Error;
	#disconnect?: (error: Error) => void;

	constructor(socketPath: string) {
		this.#socket = net.createConnection(socketPath);
		this.#socket.on("error", error => this.#fail(error));
		this.#socket.on("close", () => this.#fail(new Error("NeoCore daemon socket closed")));
	}

	listen(receive: (frame: EngineInbound) => void, disconnected: (error: Error) => void): void {
		if (this.#disconnect) throw new Error("NeoCore daemon socket already bound");
		this.#disconnect = disconnected;
		if (this.#failure) {
			disconnected(this.#failure);
			return;
		}
		void readJsonFrames(this.#socket, frame => {
			if (!isRecord(frame) || typeof frame.kind !== "string") throw new Error("Invalid NeoCore daemon frame");
			if (typeof frame.re !== "string") {
				receive(frame as unknown as EngineInbound);
				return;
			}
			const pending = this.#pending.get(frame.re);
			if (!pending) throw new Error(`Unexpected NeoCore daemon reply ${frame.re}`);
			this.#pending.delete(frame.re);
			pending.resolve(frame as unknown as DaemonReply);
		}).then(
			() => this.close(),
			error => this.#fail(toError(error)),
		);
	}

	async request(frame: HostRequest): Promise<DaemonReply> {
		if (this.#failure) throw this.#failure;
		if (this.#pending.has(frame.id)) throw new Error(`Duplicate NeoCore request ${frame.id}`);
		const { promise, resolve, reject } = Promise.withResolvers<DaemonReply>();
		this.#pending.set(frame.id, { resolve, reject });
		try {
			this.send(frame);
		} catch (error) {
			this.#pending.delete(frame.id);
			throw error;
		}
		return promise;
	}

	send(frame: EngineOutbound): void {
		if (this.#failure) throw this.#failure;
		this.#socket.write(`${JSON.stringify(frame)}\n`);
	}

	close(): void {
		this.#fail(new Error("NeoCore host disconnected"));
	}

	#fail(error: Error): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#socket.destroy();
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		this.#disconnect?.(error);
	}
}
