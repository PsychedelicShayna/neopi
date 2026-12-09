import * as fs from "node:fs/promises";
import type { Socket } from "node:net";
import { isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import { readJsonFrames } from "../publish/json-link";
import type { SessionEntry } from "../../session/session-entries";
import type { DaemonReply, HostRequest, SessionOpen, ToolGate, ToolGateReply } from "../hostproto";
import { FakeDaemon } from "../storage/fake-daemon";
import type { DeliveryAck, EngineInbound, EngineOutbound, EngineTransport } from "./frames";

export class FakeEngineDaemon implements EngineTransport {
	readonly log: Array<EngineOutbound | DaemonReply> = [];
	readonly deniedToolNames = new Set<string>();
	readonly #deliveries = new Map<string, DeliveryAck>();
	readonly #turns = new Map<string, string>();
	readonly #journals = new Map<string, FakeDaemon>();
	readonly #heads = new Map<string, { committedLength: number; leafId: string }>();
	#receive?: (frame: EngineInbound) => void;
	#disconnect?: (error: Error) => void;
	#closed = false;
	#refuseLicence = false;
	gateDecision?: (gate: ToolGate) => ToolGateReply["decision"] | Promise<ToolGateReply["decision"]>;
	beforeStorage?: (frame: Extract<HostRequest, { kind: "storage_op" }>, storage: FakeDaemon) => void;

	listen(receive: (frame: EngineInbound) => void, disconnected: (error: Error) => void): void {
		this.#receive = receive;
		this.#disconnect = disconnected;
		this.#closed = false;
	}

	push(frame: EngineInbound): void {
		if (!this.#closed) this.#receive?.(frame);
	}

	async bindSocket(socket: Socket): Promise<void> {
		this.listen(
			frame => void socket.write(`${JSON.stringify(frame)}\n`),
			error => socket.destroy(error),
		);
		try {
			await readJsonFrames(socket, value => {
				const frame = value as EngineOutbound;
				if (
					frame.kind === "hello" ||
					frame.kind === "storage_op" ||
					frame.kind === "request_licence" ||
					frame.kind === "tool_gate"
				) {
					void this.request(frame).then(
						reply => void socket.write(`${JSON.stringify(reply)}\n`),
						error => socket.destroy(error),
					);
				} else {
					this.send(frame);
				}
			});
		} finally {
			this.#closed = true;
		}
	}

	open(open: Pick<SessionOpen, "id" | "agentId" | "epoch" | "cwd" | "journalPath">): void {
		const head = this.#heads.get(open.agentId) ?? { committedLength: 0, leafId: "" };
		const journal =
			this.#journals.get(open.agentId) ??
			new FakeDaemon(open.journalPath, open.agentId, open.epoch, head.committedLength);
		journal.epoch = open.epoch;
		this.#journals.set(open.agentId, journal);
		this.#turns.delete(open.agentId);
		this.push({ kind: "session_open", ...open, ...head, title: "", engine: "npi" });
	}

	async entries(agentId: string): Promise<SessionEntry[]> {
		const daemon = this.#journals.get(agentId)!;
		const head = this.#heads.get(agentId);
		if (!head?.committedLength) return [];
		const entries = Bun.JSONL.parse(await Bun.file(daemon.journal).slice(0, head.committedLength).text());
		return entries.filter(
			entry => isRecord(entry) && entry.type !== "session" && entry.type !== "title_slot",
		) as SessionEntry[];
	}

	async grants(agentId: string): Promise<unknown[]> {
		return Bun.JSONL.parse(await Bun.file(`${this.#journals.get(agentId)!.journal}.grants`).text());
	}

	async request(frame: HostRequest): Promise<DaemonReply> {
		if (this.#closed) throw new Error("Fake engine connection closed");
		this.log.push(frame);
		let reply: DaemonReply;
		switch (frame.kind) {
			case "hello":
				reply = { kind: "welcome", re: frame.id, daemon: "fake" };
				break;
			case "storage_op": {
				const journal = this.#journals.get(frame.agentId)!;
				this.beforeStorage?.(frame, journal);
				reply = await journal.request(frame);
				if (reply.ok) {
					this.#heads.set(frame.agentId, { committedLength: reply.committedLength, leafId: reply.leafId });
				}
				break;
			}
			case "tool_gate": {
				const journal = this.#journals.get(frame.agentId);
				const parent = frame.nested?.parentToolCallId;
				let decision: ToolGateReply["decision"];
				if (journal?.epoch !== frame.epoch) {
					decision = "stale_epoch";
				} else if (this.deniedToolNames.has(frame.toolName)) {
					decision = "denied";
				} else if (
					parent !== undefined &&
					!(
						await this.grants(frame.agentId).catch(error => {
							if (isEnoent(error)) return [];
							throw error;
						})
					).some(row => isRecord(row) && row.entryId === frame.entryId && row.toolCallId === parent)
				) {
					decision = "denied";
				} else {
					decision = (await this.gateDecision?.(frame)) ?? "allowed";
				}
				reply = {
					kind: "tool_gate_reply",
					re: frame.id,
					entryId: frame.entryId,
					toolCallId: frame.toolCallId,
					decision,
				};
				if (reply.decision === "allowed" && !frame.nested) {
					reply.ticket = crypto.randomUUID();
					const registry = await fs.open(`${journal!.journal}.grants`, "a");
					try {
						await registry.writeFile(
							`${JSON.stringify({
								entryId: frame.entryId,
								toolCallId: frame.toolCallId,
								ticket: reply.ticket,
							})}\n`,
						);
						await registry.sync();
					} finally {
						await registry.close();
					}
				}
				break;
			}
			case "request_licence":
				reply = {
					kind: "licence_reply",
					re: frame.id,
					requestId: frame.requestId,
					allowed: !this.#refuseLicence && this.#turns.has(frame.agentId),
				};
				break;
			default:
				throw new Error(`Unexpected hosted request: ${frame.kind}`);
		}
		if (this.#closed) throw new Error("Fake engine connection closed before reply");
		this.log.push(reply);
		return reply;
	}

	send(frame: EngineOutbound): void {
		if (this.#closed) throw new Error("Fake engine connection closed");
		this.log.push(frame);
		if (frame.kind !== "delivery_ack" || this.#deliveries.has(frame.deliveryId)) return;
		this.#deliveries.set(frame.deliveryId, frame);
		const turnId = `turn:${frame.deliveryId}`;
		this.#turns.set(frame.agentId, turnId);
		this.push({
			kind: "marker_request",
			id: turnId,
			agentId: frame.agentId,
			epoch: frame.epoch,
			customType: "neocore.turn",
			data: JSON.stringify({ turnId, originSeq: frame.roomSeq }),
		});
	}

	refuseLicences(): void {
		this.#refuseLicence = true;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#disconnect?.(new Error("Fake engine connection lost"));
	}
}
