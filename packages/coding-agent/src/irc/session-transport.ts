/** Owner-private, opt-in session discovery and message-only IPC. No control commands or session secrets cross this socket. */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import type { IrcDeliveryReceipt } from "@oh-my-pi/pi-tui/tools/irc";
import { oneLineLabel } from "@oh-my-pi/pi-tui/tools/task";
import { getBaseConfigRoot, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { isSameUserPeer, peerCredentials, peerCredentialsSupported } from "../control/peercred";
import { procStartTicks } from "../control/registry";
import { Semaphore } from "../task/parallel";
import { writeFileAtomically, writeFileAtomicallySync } from "../utils/atomic-file";
import { assertOwnerPrivateDir } from "../utils/owner-private-dir";

const VERSION = 1;
const PUBLICATION_ID = /^[a-f0-9]{32}$/;
const SELECTOR = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_LABEL = 256;
const MAX_SCOPE = 4096;
const MAX_ENTRY_BYTES = 32 * 1024;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 6 * MAX_MESSAGE_BYTES + 4096; // worst-case JSON string escaping
const PROBE_MS = 1500;
const DELIVERY_MS = 40_000;
const MAX_CONNECTIONS = 32;
/** Discovery probes have a separate budget from inbound connections. */
const MAX_PROBES = 8;
export const SESSION_IRC_WAKE_LIMIT = 20;
const WAKE_WINDOW_MS = 10 * 60_000;

export interface SessionIrcPeer {
	/** Exact transcript session id; never a process id, title, or local IRC name. */
	sessionId: string;
	title?: string;
	primaryId: string;
}

export interface SessionIrcOrigin extends SessionIrcPeer {
	actingId: string;
	role: "primary" | "agent";
}

export type SessionIrcTarget = { peer: string } | { group: string };

export interface SessionIrcPayload {
	actingId: string;
	to: string;
	/** The published primary binds the envelope; only the receiver resolves an explicit target. */
	target?: SessionIrcTarget;
	body: string;
	progress?: boolean;
}

interface SessionIrcOptions {
	identity: SessionIrcPeer;
	/** The operator-authorized scope, resolved by the interactive runtime. Empty scope is not authorized. */
	scope: string;
	/** Recheck that the runtime owns this acting agent at send time. */
	canSendFrom: (actingId: string) => boolean;
	/** Reject while a session is switching, even before its old publication has been removed. */
	isCurrent?: () => boolean;
	receive: (
		origin: SessionIrcOrigin,
		payload: SessionIrcPayload,
		reserveWakes: (count: number) => boolean,
	) => Promise<IrcDeliveryReceipt>;
	dir?: string;
}

interface Publication {
	peer: SessionIrcPeer;
	scope: string;
	pid: number;
	startTicks: number;
}

interface Entry extends Publication {
	id: string;
}

interface Route {
	version: number;
	from: string;
	to: string;
}

type Request = Route & ({ op: "probe" } | { op: "send"; message: SessionIrcPayload });

/** Session and peer IDs use the same wire selector in either direction. */
export function isSessionIrcSelector(value: unknown): value is string {
	return typeof value === "string" && SELECTOR.test(value);
}

function validScope(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_SCOPE;
}

function validPublicationId(value: unknown): value is string {
	return typeof value === "string" && PUBLICATION_ID.test(value);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function parsePublication(value: unknown): Publication | undefined {
	if (!isRecord(value) || value.version !== VERSION || !isRecord(value.peer) || !validScope(value.scope)) return;
	const { peer, scope, pid, startTicks } = value;
	const { sessionId, primaryId, title } = peer;
	if (!isSessionIrcSelector(sessionId) || !isSessionIrcSelector(primaryId)) return;
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return;
	if (typeof startTicks !== "number" || !Number.isSafeInteger(startTicks) || startTicks < 0) return;
	if (title !== undefined && (typeof title !== "string" || title.length > 2 * MAX_LABEL)) return;
	return {
		pid,
		startTicks,
		scope,
		peer: { sessionId, primaryId, ...(title ? { title: oneLineLabel(title, MAX_LABEL) } : {}) },
	};
}

function parsePayload(value: unknown): SessionIrcPayload | undefined {
	if (!isRecord(value)) return;
	const { actingId, to, body, progress, target } = value;
	if (!isSessionIrcSelector(actingId) || !isSessionIrcSelector(to) || typeof body !== "string" || !body.trim()) return;
	if (Buffer.byteLength(body) > MAX_MESSAGE_BYTES || (progress !== undefined && typeof progress !== "boolean")) return;
	if (Object.keys(value).some(key => !["actingId", "to", "body", "progress", "target"].includes(key))) return;
	if (target === undefined) return { actingId, to, body, ...(progress ? { progress } : {}) };
	if (!isRecord(target) || Object.keys(target).length !== 1) return;
	const { peer, group } = target;
	if (isSessionIrcSelector(peer)) {
		return { actingId, to, body, ...(progress ? { progress } : {}), target: { peer } };
	}
	if (
		!progress &&
		typeof group === "string" &&
		group.trim() === group &&
		group &&
		Buffer.byteLength(group) <= MAX_LABEL
	) {
		return { actingId, to, body, target: { group } };
	}
}

function parseRequest(value: unknown): Request | undefined {
	if (
		!isRecord(value) ||
		value.version !== VERSION ||
		!validPublicationId(value.from) ||
		!validPublicationId(value.to)
	)
		return;
	const route = { version: VERSION, from: value.from, to: value.to };
	if (value.op === "probe" && Object.keys(value).length === 4) return { ...route, op: "probe" };
	if (value.op !== "send" || Object.keys(value).length !== 5) return;
	const message = parsePayload(value.message);
	if (message) return { ...route, op: "send", message };
}

function fail(to: string, error: string): IrcDeliveryReceipt {
	return { to, outcome: "failed", error };
}

function parseReceipt(value: unknown, to: string): IrcDeliveryReceipt | undefined {
	if (!isRecord(value) || value.to !== to) return;
	const { outcome, error } = value;
	if (
		outcome !== "injected" &&
		outcome !== "woken" &&
		outcome !== "revived" &&
		outcome !== "queued" &&
		outcome !== "failed"
	)
		return;
	if (error !== undefined && (typeof error !== "string" || error.length > 1024)) return;
	return { to, outcome, ...(error ? { error } : {}) };
}

/** Read exactly one bounded JSON line; no pipelining or command dispatch. */
function readFrame(socket: net.Socket, onFrame: (value: unknown) => void): void {
	const chunks: Buffer[] = [];
	let bytes = 0;
	const onData = (chunk: Buffer) => {
		const newline = chunk.indexOf(10);
		if (
			bytes + (newline < 0 ? chunk.length : newline) > MAX_FRAME_BYTES ||
			(newline >= 0 && newline !== chunk.length - 1)
		) {
			socket.destroy();
			return;
		}
		if (newline < 0) {
			bytes += chunk.length;
			chunks.push(chunk);
			return;
		}
		socket.off("data", onData);
		socket.pause();
		const last = chunk.subarray(0, newline);
		let line = last;
		if (chunks.length) {
			chunks.push(last);
			line = Buffer.concat(chunks, bytes + last.length);
		}
		onFrame(parseJson(line.toString("utf8")));
	};
	socket.on("data", onData);
}

function metadataPath(dir: string, id: string): string {
	return path.join(dir, `${id}.json`);
}

async function readEntry(dir: string, id: string): Promise<Entry | undefined> {
	try {
		const filePath = metadataPath(dir, id);
		const stat = await fs.promises.lstat(filePath);
		if (
			!stat.isFile() ||
			stat.uid !== process.getuid?.() ||
			(stat.mode & 0o777) !== 0o600 ||
			stat.size > MAX_ENTRY_BYTES
		)
			return;
		const publication = parsePublication(parseJson(await Bun.file(filePath).text()));
		if (!publication) return;
		const current = procStartTicks(publication.pid);
		if (current === publication.startTicks) return { id, ...publication };
		if (current === null) {
			try {
				process.kill(publication.pid, 0);
				return;
			} catch (error) {
				if (!isRecord(error) || error.code !== "ESRCH") return;
			}
		}
		// Per-publication names are random, so a dead entry cannot name its successor's artifacts.
		await fs.promises.rm(filePath, { force: true });
		await fs.promises.rm(ipcEndpoint(dir, id), { force: true });
	} catch (error) {
		if (!isEnoent(error)) logger.debug("session IRC: discovery entry unavailable", { error: String(error) });
	}
}

export class SessionIrcTransport {
	readonly #dir: string;
	readonly #entry: Entry;
	readonly #options: SessionIrcOptions;
	readonly #server: net.Server;
	readonly #sockets = new Set<net.Socket>();
	#inbound = 0;
	/** Held from a probe's connect until its socket leaves {@link #sockets}. */
	readonly #probes = new Semaphore(MAX_PROBES);
	readonly #wakes = new Map<string, { since: number; count: number }>();
	#close: Promise<void> | undefined;

	private constructor(options: SessionIrcOptions, dir: string, entry: Entry) {
		this.#options = options;
		this.#dir = dir;
		this.#entry = entry;
		this.#server = net.createServer(socket => this.#accept(socket));
	}

	static async open(options: SessionIrcOptions): Promise<SessionIrcTransport> {
		// The shared peer helper provides PID credentials only on Linux. A UID alone cannot attest a session.
		const startTicks =
			process.platform === "linux" && peerCredentialsSupported() ? procStartTicks(process.pid) : null;
		if (startTicks === null) throw new Error("Session IRC requires local Unix peer PID credentials (Linux).");
		const { sessionId, primaryId, title } = options.identity;
		if (!isSessionIrcSelector(sessionId) || !isSessionIrcSelector(primaryId) || !validScope(options.scope)) {
			throw new Error("Session IRC requires a valid session identity and authorized scope.");
		}
		const dir = path.resolve(options.dir ?? path.join(getBaseConfigRoot(), "run", "session-irc"));
		await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
		assertOwnerPrivateDir(dir, "Session IRC registry");
		const id = crypto.randomUUID().replaceAll("-", "");
		const entry = {
			id,
			peer: { sessionId, primaryId, ...(title ? { title: oneLineLabel(title, MAX_LABEL) } : {}) },
			scope: options.scope,
			pid: process.pid,
			startTicks,
		};
		const transport = new SessionIrcTransport(options, dir, entry);
		await transport.#publish();
		return transport;
	}

	async #publish(): Promise<void> {
		const { id, ...publication } = this.#entry;
		const endpoint = ipcEndpoint(this.#dir, id);
		if (path.dirname(endpoint) !== this.#dir) {
			await fs.promises.mkdir(path.dirname(endpoint), { mode: 0o700, recursive: true });
			assertOwnerPrivateDir(path.dirname(endpoint), "Session IRC socket directory");
		}
		const listening = Promise.withResolvers<void>();
		this.#server.once("error", listening.reject);
		this.#server.listen(endpoint, () => listening.resolve());
		await listening.promise;
		try {
			await fs.promises.chmod(endpoint, 0o600);
			await writeFileAtomically(metadataPath(this.#dir, id), JSON.stringify({ version: VERSION, ...publication }));
			process.once("exit", this.#removeArtifacts);
			this.#server.unref();
		} catch (error) {
			await this.close();
			throw error;
		}
	}

	#removeArtifacts = (): void => {
		try {
			fs.rmSync(metadataPath(this.#dir, this.#entry.id), { force: true });
			fs.rmSync(ipcEndpoint(this.#dir, this.#entry.id), { force: true });
		} catch {
			// Discovery prunes a surviving dead publication.
		}
	};

	#current(): boolean {
		return this.#close === undefined && (this.#options.isCurrent?.() ?? true);
	}

	updateTitle(title: string | undefined): void {
		if (!this.#current()) return;
		const label = title ? oneLineLabel(title, MAX_LABEL) || undefined : undefined;
		const { id, ...publication } = this.#entry;
		if (publication.peer.title === label) return;
		const peer = { ...publication.peer, title: label };
		try {
			writeFileAtomicallySync(
				metadataPath(this.#dir, id),
				JSON.stringify({ version: VERSION, ...publication, peer }),
			);
			this.#entry.peer = peer;
		} catch (error) {
			logger.debug("session IRC: title update unavailable", { error: String(error) });
		}
	}

	close(): Promise<void> {
		if (this.#close) return this.#close;
		const done = Promise.withResolvers<void>();
		this.#close = done.promise;
		process.off("exit", this.#removeArtifacts);
		this.#server.close(() => done.resolve());
		for (const socket of this.#sockets) socket.destroy();
		this.#removeArtifacts();
		return this.#close;
	}

	async #entries(): Promise<Entry[]> {
		assertOwnerPrivateDir(this.#dir, "Session IRC registry");
		const names = await fs.promises.readdir(this.#dir);
		const reads: Promise<Entry | undefined>[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const id = name.slice(0, -5);
			if (validPublicationId(id) && id !== this.#entry.id) reads.push(readEntry(this.#dir, id));
		}
		const entries: Entry[] = [];
		for (const entry of await Promise.all(reads)) {
			if (entry?.scope === this.#entry.scope) entries.push(entry);
		}
		return entries;
	}

	/** List live, compatible, mutually opted-in peers. Ambiguous session IDs are not advertised. */
	async list(): Promise<SessionIrcPeer[]> {
		if (!this.#current()) return [];
		const entries = await this.#entries();
		const counts = new Map([[this.#entry.peer.sessionId, 1]]);
		for (const entry of entries) counts.set(entry.peer.sessionId, (counts.get(entry.peer.sessionId) ?? 0) + 1);
		const live = await Promise.all(
			entries.map(async entry => {
				if (counts.get(entry.peer.sessionId) !== 1) return false;
				await this.#probes.acquire();
				let held = true;
				const release = () => {
					if (!held) return;
					held = false;
					this.#probes.release();
				};
				if (!this.#current()) {
					release();
					return false;
				}
				let result: unknown;
				try {
					result = await this.#query(
						entry,
						{ version: VERSION, from: this.#entry.id, to: entry.id, op: "probe" },
						undefined,
						release,
					);
				} catch (error) {
					// Only a connection that never opened; otherwise its close releases the slot.
					release();
					throw error;
				}
				return isRecord(result) && result.ok === true;
			}),
		);
		return this.#current() ? entries.filter((_, index) => live[index]).map(entry => entry.peer) : [];
	}

	async send(
		sessionId: string,
		payload: SessionIrcPayload,
		isSenderCurrent?: () => boolean,
	): Promise<IrcDeliveryReceipt> {
		const message = parsePayload(payload);
		if (!message) return fail(payload.to, "Invalid or oversized session IRC message.");
		if (!this.#current()) return fail(message.to, "Session IRC is not active in this session.");
		if (!isSessionIrcSelector(sessionId) || sessionId === this.#entry.peer.sessionId) {
			return fail(message.to, "Session IRC requires a different peer's exact session ID.");
		}
		const authorized = () => this.#options.canSendFrom(message.actingId) && (isSenderCurrent?.() ?? true);
		try {
			const entries = (await this.#entries()).filter(entry => entry.peer.sessionId === sessionId);
			if (entries.length !== 1) {
				return fail(
					message.to,
					entries.length ? "Peer session ID is ambiguous." : "No live, authorized peer session with that ID.",
				);
			}
			const [entry] = entries;
			if (entry.peer.primaryId !== message.to)
				return fail(message.to, "Recipient is not the session's published primary.");
			if (!this.#current() || !authorized()) {
				return fail(message.to, "Acting agent is not authorized for this session.");
			}
			const result = await this.#query(
				entry,
				{ version: VERSION, from: this.#entry.id, to: entry.id, op: "send", message },
				authorized,
			);
			return (
				parseReceipt(result, message.to) ??
				fail(message.to, "Session IRC delivery unconfirmed; the peer may have moved or disconnected.")
			);
		} catch (error) {
			logger.debug("session IRC: send unavailable", { error: String(error) });
			return fail(message.to, "Session IRC transport unavailable.");
		}
	}

	#track(socket: net.Socket): void {
		this.#sockets.add(socket);
		socket.once("close", () => this.#sockets.delete(socket));
	}

	#query(entry: Entry, request: Request, authorized?: () => boolean, closed?: () => void): Promise<unknown> {
		const { promise, resolve } = Promise.withResolvers<unknown>();
		const socket = net.createConnection(ipcEndpoint(this.#dir, entry.id));
		this.#track(socket);
		if (closed) socket.once("close", closed);
		const finish = (value?: unknown) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const timer = setTimeout(finish, request.op === "probe" ? PROBE_MS : DELIVERY_MS);
		socket.once("error", () => finish());
		socket.once("close", () => finish());
		socket.once("connect", () => {
			const peer = peerCredentials(socket);
			if (
				!this.#current() ||
				!isSameUserPeer(peer) ||
				peer.pid !== entry.pid ||
				procStartTicks(peer.pid) !== entry.startTicks ||
				(authorized && !authorized())
			) {
				finish();
				return;
			}
			readFrame(socket, finish);
			socket.write(`${JSON.stringify(request)}\n`);
		});
		return promise;
	}

	#accept(socket: net.Socket): void {
		const peer = peerCredentials(socket);
		if (!this.#current() || !isSameUserPeer(peer) || peer.pid <= 0 || this.#inbound >= MAX_CONNECTIONS) {
			socket.destroy();
			return;
		}
		this.#track(socket);
		this.#inbound++;
		const deadline = setTimeout(() => socket.destroy(), PROBE_MS);
		let deliveryDeadline: NodeJS.Timeout | undefined;
		socket.once("error", () => socket.destroy());
		socket.once("close", () => {
			this.#inbound--;
			clearTimeout(deadline);
			clearTimeout(deliveryDeadline);
		});
		readFrame(socket, value => {
			clearTimeout(deadline);
			deliveryDeadline = setTimeout(() => socket.destroy(), DELIVERY_MS);
			void this.#receive(value, peer.pid, socket).then(
				response => {
					if (response && !socket.destroyed) socket.end(`${JSON.stringify(response)}\n`, () => socket.destroy());
					else socket.destroy();
				},
				error => {
					logger.debug("session IRC: inbound transport failed", { error: String(error) });
					socket.destroy();
				},
			);
		});
	}

	async #receive(value: unknown, pid: number, socket: net.Socket): Promise<object | undefined> {
		const request = parseRequest(value);
		if (!request || request.to !== this.#entry.id || request.from === this.#entry.id) return;
		const sender = await readEntry(this.#dir, request.from);
		if (
			!sender ||
			sender.pid !== pid ||
			sender.scope !== this.#entry.scope ||
			sender.peer.sessionId === this.#entry.peer.sessionId ||
			!this.#current() ||
			socket.destroyed
		)
			return;
		if (request.op === "probe") return { ok: true };
		const entries = await this.#entries();
		if (
			!this.#current() ||
			socket.destroyed ||
			!entries.some(entry => entry.id === sender.id) ||
			entries.some(
				entry =>
					entry.peer.sessionId === this.#entry.peer.sessionId ||
					(entry.id !== sender.id && entry.peer.sessionId === sender.peer.sessionId),
			)
		)
			return;
		const { message } = request;
		if (message.to !== this.#entry.peer.primaryId)
			return fail(message.to, "Recipient is not this session's published primary.");
		const reserveWakes = (count: number) =>
			this.#current() && !socket.destroyed && this.#spendWakes(sender.peer.sessionId, count);
		if (!message.progress && !(message.target && "group" in message.target) && !reserveWakes(1))
			return fail(message.to, "Peer session wake limit reached.");
		const role = message.actingId === sender.peer.primaryId ? "primary" : "agent";
		try {
			const receipt = await this.#options.receive(
				{ ...sender.peer, actingId: message.actingId, role },
				message,
				reserveWakes,
			);
			return (
				parseReceipt(receipt, message.to) ?? fail(message.to, "Recipient returned an invalid delivery receipt.")
			);
		} catch (error) {
			logger.debug("session IRC: recipient failed", { error: String(error) });
			return fail(message.to, "Peer session could not deliver the message.");
		}
	}

	#spendWakes(sessionId: string, count: number): boolean {
		const now = Date.now();
		for (const [id, budget] of this.#wakes) if (now - budget.since >= WAKE_WINDOW_MS) this.#wakes.delete(id);
		if (count > SESSION_IRC_WAKE_LIMIT) return false;
		const budget = this.#wakes.get(sessionId);
		if (!budget) {
			this.#wakes.set(sessionId, { since: now, count });
			return true;
		}
		if (budget.count + count > SESSION_IRC_WAKE_LIMIT) return false;
		budget.count += count;
		return true;
	}
}
