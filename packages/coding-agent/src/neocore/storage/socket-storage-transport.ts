import * as net from "node:net";
import type { StorageAck, StorageOp } from "../hostproto";
import type { StorageTransport } from "./daemon-session-storage";

interface InFlight {
	resolve: (reply: StorageAck) => void;
	reject: (error: Error) => void;
}

/** LF JSON request/reply adapter for the private daemon socket. */
export class SocketStorageTransport implements StorageTransport {
	readonly #socket: net.Socket;
	readonly #inFlight = new Map<string, InFlight>();
	#tail = "";
	#failure: Error | undefined;

	constructor(socketPath: string) {
		this.#socket = net.createConnection(socketPath);
		this.#socket.setEncoding("utf8");
		this.#socket.on("data", (chunk: string) => this.#receive(chunk));
		this.#socket.on("error", error => this.#disconnect(error));
		this.#socket.on("close", () =>
			this.#disconnect(new Error("Daemon socket closed before storage acknowledgement")),
		);
	}

	async request(frame: StorageOp): Promise<StorageAck> {
		if (this.#failure) throw this.#failure;
		if (this.#inFlight.has(frame.id)) throw new Error(`Duplicate host request ID: ${frame.id}`);
		const { promise, resolve, reject } = Promise.withResolvers<StorageAck>();
		this.#inFlight.set(frame.id, { resolve, reject });
		this.#socket.write(`${JSON.stringify(frame)}\n`);
		return promise;
	}

	close(): void {
		this.#disconnect(new Error("Daemon storage transport closed"));
	}

	#receive(chunk: string): void {
		this.#tail += chunk;
		let start = 0;
		for (let end = this.#tail.indexOf("\n"); end !== -1; end = this.#tail.indexOf("\n", start)) {
			try {
				const ack = JSON.parse(this.#tail.slice(start, end)) as StorageAck;
				if (
					ack?.kind !== "storage_ack" ||
					typeof ack.re !== "string" ||
					typeof ack.ok !== "boolean" ||
					!Number.isSafeInteger(ack.committedLength) ||
					ack.committedLength < 0 ||
					typeof ack.leafId !== "string"
				) {
					throw new Error("Invalid storage acknowledgement");
				}
				const pending = this.#inFlight.get(ack.re);
				if (!pending) throw new Error(`No storage request matches acknowledgement ${ack.re}`);
				this.#inFlight.delete(ack.re);
				pending.resolve(ack);
			} catch (err) {
				this.#disconnect(err instanceof Error ? err : new Error(String(err)));
				return;
			}
			start = end + 1;
		}
		this.#tail = this.#tail.slice(start);
	}

	#disconnect(error: Error): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#socket.destroy();
		for (const pending of this.#inFlight.values()) pending.reject(error);
		this.#inFlight.clear();
		this.#tail = "";
	}
}
