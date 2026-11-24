import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sessionStagingPath } from "../../session/session-storage";
import { parseTitleSlotLine, serializeTitleSlot } from "../../session/session-title-slot";
import type { StorageAck, StorageOp } from "../hostproto";
import type { StorageTransport } from "./daemon-session-storage";

/** In-process daemon stand-in: ownership, disk writes, fsync and acks are separate from the host. */
export class FakeDaemon implements StorageTransport {
	readonly operations: StorageOp[] = [];
	#leafId = "";
	#length: number;
	#drop = false;
	#delay: { written: () => void; resume: Promise<void> } | undefined;

	constructor(
		readonly journal: string,
		readonly agentId: string,
		publicEpoch: number,
		initialLength: number,
	) {
		this.epoch = publicEpoch;
		this.#length = initialLength;
	}

	epoch: number;

	dropNextBeforeCommit(): void {
		this.#drop = true;
	}

	delayNextAck(): { written: Promise<void>; release: () => void } {
		const written = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		this.#delay = { written: written.resolve, resume: resume.promise };
		return { written: written.promise, release: resume.resolve };
	}

	async request(frame: StorageOp): Promise<StorageAck> {
		this.operations.push(frame);
		const reply = (error?: string): StorageAck => ({
			kind: "storage_ack",
			re: frame.id,
			ok: error === undefined,
			committedLength: this.#length,
			leafId: this.#leafId,
			error,
		});
		if (frame.agentId !== this.agentId || frame.epoch !== this.epoch) return reply("stale_epoch");
		if (this.#drop) {
			this.#drop = false;
			throw new Error("Transport lost before daemon committed append");
		}
		const delay = this.#delay;
		this.#delay = undefined;
		const body = (frame.lines ?? []).map(line => `${line}\n`).join("");
		switch (frame.op) {
			case "append": {
				const handle = await fs.open(this.journal, "a");
				try {
					await handle.writeFile(body);
					await handle.sync();
				} finally {
					await handle.close();
				}
				if (!this.#length) await this.#syncParent();
				this.#length += Buffer.byteLength(body);
				break;
			}
			case "rewrite": {
				if (frame.expectedSize !== -1 && frame.expectedSize !== this.#length) return reply("size_conflict");
				const staging = sessionStagingPath(this.journal);
				try {
					const handle = await fs.open(staging, "wx");
					try {
						await handle.writeFile(body);
						await handle.sync();
					} finally {
						await handle.close();
					}
					await fs.rename(staging, this.journal);
					await this.#syncParent();
				} finally {
					await fs.rm(staging, { force: true });
				}
				this.#length = Buffer.byteLength(body);
				this.#leafId = "";
				break;
			}
			case "title": {
				const slot = Buffer.from(
					serializeTitleSlot({
						title: frame.title,
						source: frame.titleSource === "user" || frame.titleSource === "auto" ? frame.titleSource : undefined,
						updatedAt: frame.updatedAt ?? "",
					}),
				);
				const handle = await fs.open(this.journal, "r+");
				try {
					const current = Buffer.alloc(slot.length);
					const { bytesRead } = await handle.read(current, 0, current.length, 0);
					if (bytesRead !== slot.length || !parseTitleSlotLine(current.toString("utf8").slice(0, -1))) {
						return reply("missing_title_slot");
					}
					for (let offset = 0; offset < slot.length;) {
						const { bytesWritten } = await handle.write(slot, offset, slot.length - offset, offset);
						if (!bytesWritten) throw new Error("No progress writing title slot");
						offset += bytesWritten;
					}
					await handle.sync();
				} finally {
					await handle.close();
				}
				break;
			}
		}
		for (const line of frame.lines ?? []) {
			const entry = JSON.parse(line) as { type: string; id?: string };
			if (entry.type !== "session" && entry.id) this.#leafId = entry.id;
		}
		if (delay) {
			delay.written();
			await delay.resume;
		}
		return reply();
	}

	async #syncParent(): Promise<void> {
		const directory = await fs.open(path.dirname(this.journal), "r");
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
	}
}
