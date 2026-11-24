import * as fs from "node:fs";
import * as path from "node:path";
import { readLines } from "@oh-my-pi/pi-utils/stream";
import { toError } from "@oh-my-pi/pi-utils/type-guards";
import type { SessionLease } from "../../session/session-lease";
import {
	FileSessionStorage,
	type SessionStorage,
	type SessionStorageWriteOptions,
	type SessionStorageWriter,
	SessionWriteConflictError,
	type WriteTextAtomicOptions,
} from "../../session/session-storage";
import type { SessionTitleUpdate } from "../../session/session-title-slot";
import type { StorageAck, StorageOp } from "../hostproto";

export interface StorageTransport {
	request(frame: StorageOp): Promise<StorageAck>;
}

type Operation = Pick<StorageOp, "op" | "lines" | "expectedSize" | "title" | "titleSource" | "updatedAt">;

function wireLines(content: string): string[] {
	if (!content) return [];
	if (!content.endsWith("\n")) throw new Error("Daemon journal writes require complete JSONL lines");
	return content.slice(0, -1).split("\n");
}

function wireChunks(chunks: readonly string[]): string[] {
	const lines: string[] = [];
	for (const chunk of chunks) {
		if (!chunk) continue;
		const firstBreak = chunk.indexOf("\n");
		if (firstBreak === chunk.length - 1) lines.push(chunk.slice(0, -1));
		else if (chunk.endsWith("\n")) {
			for (const line of wireLines(chunk)) lines.push(line);
		} else {
			// FileSessionStorage also accepts fragments spanning line boundaries.
			return wireLines(chunks.join(""));
		}
	}
	return lines;
}

/** One daemon-owned journal and its immutable host epoch. The host never writes journal bytes. */
export class DaemonSessionStorage implements SessionStorage {
	readonly defersSyncPublish = true;
	readonly #local = new FileSessionStorage();
	readonly #transport: StorageTransport;
	readonly #agentId: string;
	readonly #epoch: number;
	readonly #journalPath: string;
	#committedLength: number;
	#confirmedExists: boolean;
	#projectedLength: number | null;
	#pending = 0;
	#tail = Promise.resolve();
	#failure: Error | undefined;

	constructor(
		transport: StorageTransport,
		agentId: string,
		epoch: number,
		journalPath: string,
		committedLength: number,
	) {
		this.#transport = transport;
		this.#agentId = agentId;
		this.#epoch = epoch;
		this.#journalPath = path.resolve(journalPath);
		this.#committedLength = committedLength;
		this.#confirmedExists = committedLength > 0;
		this.#projectedLength = this.#confirmedExists ? committedLength : null;
	}

	#isJournal(file: string): boolean {
		return path.resolve(file) === this.#journalPath;
	}

	#assertLocal(file: string): void {
		if (this.#isJournal(file)) throw new Error(`Only neocored may move or delete ${this.#journalPath}`);
	}

	#enqueue(operation: Operation, commitGuard?: () => boolean): Promise<void> {
		const frame: StorageOp = {
			kind: "storage_op",
			id: crypto.randomUUID(),
			agentId: this.#agentId,
			epoch: this.#epoch,
			...operation,
		};
		if (operation.op !== "title") {
			const bytes = operation.lines?.reduce((size, line) => size + Buffer.byteLength(line) + 1, 0) ?? 0;
			this.#projectedLength = (operation.op === "append" ? (this.#projectedLength ?? 0) : 0) + bytes;
		}
		this.#pending++;
		const done = this.#tail
			.catch(() => {})
			.then(async () => {
				if (this.#failure) throw this.#failure;
				// The JS guard cannot run at Go's rename. Go independently fences the
				// publish with the host epoch and the journal's accepted byte length.
				if (commitGuard && !commitGuard()) throw new Error("Daemon journal rewrite superseded before dispatch");
				try {
					const ack = await this.#transport.request(frame);
					if (ack.kind !== "storage_ack" || ack.re !== frame.id)
						throw new Error("Mismatched storage acknowledgement");
					if (!ack.ok) throw new Error(ack.error || "Daemon refused journal write");
					this.#committedLength = ack.committedLength;
					this.#confirmedExists = true;
				} catch (err) {
					// A lost reply is ambiguous. Do not permit more writes from this
					// host view; reopen using a fresh SessionOpen from the daemon.
					this.#failure = toError(err);
					throw this.#failure;
				}
			})
			.finally(() => {
				if (--this.#pending === 0) this.#projectedLength = this.#confirmedExists ? this.#committedLength : null;
			});
		this.#tail = done;
		// Sync callers observe failure through their writer or confirmWrites.
		void done.catch(() => {});
		return done;
	}

	confirmWrites(file: string): Promise<void> {
		return this.#isJournal(file) ? this.#tail : this.#local.drain();
	}

	drain(): Promise<void> {
		return this.#tail;
	}

	ensureDirSync(dir: string): void {
		this.#local.ensureDirSync(dir);
	}

	listFilesSync(dir: string, pattern: string): string[] {
		return this.#local.listFilesSync(dir, pattern);
	}

	existsConfirmedSync(file: string): boolean {
		return (!this.#isJournal(file) || this.#confirmedExists) && this.#local.existsSync(file);
	}

	existsSync(file: string): boolean {
		return (
			(this.#isJournal(file) && this.#projectedLength !== null && this.#pending > 0) ||
			this.existsConfirmedSync(file)
		);
	}

	async exists(file: string): Promise<boolean> {
		return this.#isJournal(file) ? this.existsConfirmedSync(file) : this.#local.exists(file);
	}

	#requireConfirmed(file: string): void {
		if (!this.#confirmedExists) throw Object.assign(new Error(`No committed journal at ${file}`), { code: "ENOENT" });
	}

	statSync(file: string) {
		if (!this.#isJournal(file)) return this.#local.statSync(file);
		this.#requireConfirmed(file);
		// SessionManager uses this to reset #expectedDiskSize after a refusal.
		// Never expose pending or physical unacknowledged bytes as a CAS token.
		return { ...this.#local.statSync(file), size: this.#committedLength };
	}

	async readText(file: string): Promise<string> {
		if (!this.#isJournal(file)) return this.#local.readText(file);
		this.#requireConfirmed(file);
		return Bun.file(file).slice(0, this.#committedLength).text();
	}

	readTextSync(file: string): string {
		if (!this.#isJournal(file)) return this.#local.readTextSync(file);
		this.#requireConfirmed(file);
		const fd = fs.openSync(file, "r");
		try {
			const bytes = Buffer.allocUnsafe(this.#committedLength);
			let offset = 0;
			while (offset < bytes.length) {
				const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
				if (!count) break;
				offset += count;
			}
			return bytes.toString("utf8", 0, offset);
		} finally {
			fs.closeSync(fd);
		}
	}

	async readTextSlices(file: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		if (!this.#isJournal(file)) return this.#local.readTextSlices(file, prefixBytes, suffixBytes);
		this.#requireConfirmed(file);
		const length = this.#committedLength;
		const journal = Bun.file(file);
		return Promise.all([
			journal.slice(0, Math.min(length, prefixBytes)).text(),
			journal.slice(Math.max(0, length - suffixBytes), length).text(),
		]);
	}

	async scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
		if (!this.#isJournal(file)) return this.#local.scanLines(file, visit);
		this.#requireConfirmed(file);
		const decoder = new TextDecoder();
		for await (const line of readLines(Bun.file(file).slice(0, this.#committedLength).stream())) {
			if (visit(decoder.decode(line))) return;
		}
	}

	#writeSync(lines: string[], expectedSize?: number | null): void {
		if (this.#failure) throw this.#failure;
		if (expectedSize !== undefined && expectedSize !== this.#projectedLength) {
			throw new SessionWriteConflictError(this.#journalPath, expectedSize, this.#projectedLength);
		}
		// SessionManager also uses the sync API for full replacements. A
		// size-bearing publish on an existing journal cannot append a second
		// header and transcript. With no precondition (or bootstrap) append.
		const op = typeof expectedSize === "number" ? "rewrite" : "append";
		void this.#enqueue({ op, lines, expectedSize: expectedSize ?? -1 });
	}

	writeTextSync(file: string, content: string, options?: SessionStorageWriteOptions): void {
		if (!this.#isJournal(file)) return this.#local.writeTextSync(file, content, options);
		this.#writeSync(wireLines(content), options?.expectedSize);
	}

	writeLinesSync(file: string, lines: readonly string[], options?: SessionStorageWriteOptions): void {
		if (!this.#isJournal(file)) return this.#local.writeLinesSync(file, lines, options);
		this.#writeSync(wireChunks(lines), options?.expectedSize);
	}

	async writeText(file: string, content: string): Promise<void> {
		if (!this.#isJournal(file)) return this.#local.writeText(file, content);
		return this.writeTextAtomic(file, content);
	}

	async writeTextAtomic(file: string, content: string, options?: WriteTextAtomicOptions): Promise<void> {
		if (!this.#isJournal(file)) return this.#local.writeTextAtomic(file, content, options);
		return this.#rewrite(wireLines(content), options);
	}

	async writeLinesAtomic(file: string, lines: readonly string[], options?: WriteTextAtomicOptions): Promise<void> {
		if (!this.#isJournal(file)) return this.#local.writeLinesAtomic(file, lines, options);
		return this.#rewrite(wireChunks(lines), options);
	}

	#rewrite(lines: string[], options?: WriteTextAtomicOptions): Promise<void> {
		if (options?.expectedSize === null && this.#projectedLength !== null) {
			throw new SessionWriteConflictError(this.#journalPath, null, this.#projectedLength);
		}
		return this.#enqueue({ op: "rewrite", lines, expectedSize: options?.expectedSize ?? -1 }, options?.commitGuard);
	}

	updateSessionTitle(file: string, update: SessionTitleUpdate): Promise<void> {
		if (!this.#isJournal(file)) return this.#local.updateSessionTitle(file, update);
		return this.#enqueue({
			op: "title",
			expectedSize: -1,
			title: update.title ?? "",
			titleSource: update.source,
			updatedAt: update.updatedAt,
		});
	}

	async unlink(file: string): Promise<void> {
		this.#assertLocal(file);
		return this.#local.unlink(file);
	}

	async rename(file: string, next: string): Promise<void> {
		this.#assertLocal(file);
		this.#assertLocal(next);
		return this.#local.rename(file, next);
	}

	async deleteSessionWithArtifacts(
		file: string,
		options?: { historyDbPath?: string; statsDbPath?: string },
	): Promise<void> {
		this.#assertLocal(file);
		return this.#local.deleteSessionWithArtifacts(file, options);
	}

	withSessionFileLockSync<T>(file: string, operation: () => T): T {
		return this.#isJournal(file) ? operation() : this.#local.withSessionFileLockSync(file, operation);
	}

	claimSession(sessionId: string, file: string): (() => void) | null {
		return this.#isJournal(file) ? () => {} : this.#local.claimSession(sessionId, file);
	}

	acquireSessionLease(file: string): SessionLease {
		if (!this.#isJournal(file)) return this.#local.acquireSessionLease(file);
		// Every publish uses this storage's immutable epoch; only Go grants or
		// revokes access. Releasing the manager's local reference makes no RPC.
		const grant: SessionLease = {
			sessionFile: this.#journalPath,
			retain: () => grant,
			release: () => {},
			[Symbol.dispose]: () => {},
		};
		return grant;
	}

	inspectSessionLease(file: string) {
		return this.#isJournal(file) ? undefined : this.#local.inspectSessionLease(file);
	}

	openWriter(file: string, options?: { flags?: "a" | "w"; onError?: (err: Error) => void }): SessionStorageWriter {
		if (!this.#isJournal(file)) return this.#local.openWriter(file, options);
		let open = true;
		let truncate = options?.flags === "w";
		let error: Error | undefined;
		let last = Promise.resolve();
		const appendSync = (line: string) => {
			if (!open) throw new Error("Daemon journal writer is closed");
			if (error) throw error;
			const lines = wireLines(line);
			last = this.#enqueue({ op: truncate ? "rewrite" : "append", lines, expectedSize: -1 });
			truncate = false;
			void last.catch(err => {
				if (error) return;
				error = toError(err);
				options?.onError?.(error);
			});
		};
		return {
			appendSync,
			async append(line) {
				appendSync(line);
				await last;
			},
			flush: () => last,
			isOpen: () => open,
			getError: () => error,
			async close() {
				open = false;
				await last;
			},
		};
	}
}
