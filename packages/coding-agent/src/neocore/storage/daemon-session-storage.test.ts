import { afterEach, beforeEach, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { __resetDirsFromEnvForTests } from "@oh-my-pi/pi-utils/dirs";
import { CURRENT_SESSION_VERSION, SESSION_TITLE_SLOT_BYTES } from "../../session/session-entries";
import { SessionManager } from "../../session/session-manager";
import * as migrations from "../../session/session-migrations";
import { FileSessionStorage } from "../../session/session-storage";
import { serializeTitleSlot } from "../../session/session-title-slot";
import type { StorageAck, StorageOp } from "../hostproto";
import { DaemonSessionStorage } from "./daemon-session-storage";
import { FakeDaemon } from "./fake-daemon";
import { SocketStorageTransport } from "./socket-storage-transport";

const stamp = "2026-01-02T00:00:00.000Z";
const agentId = "spike-storage";
const epoch = 17;
let root: string;
let oldHome: string | undefined;
let oldAgentDir: string | undefined;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "neocore-s1-"));
	oldHome = process.env.HOME;
	oldAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.HOME = path.join(root, "home");
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	await fs.mkdir(process.env.HOME);
	await fs.mkdir(process.env.PI_CODING_AGENT_DIR);
	__resetDirsFromEnvForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	setSystemTime();
	if (oldHome === undefined) delete process.env.HOME;
	else process.env.HOME = oldHome;
	if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
	__resetDirsFromEnvForTests();
	await fs.rm(root, { force: true, recursive: true });
});

function seed(): string {
	return `${serializeTitleSlot({ updatedAt: stamp })}${JSON.stringify({
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: "00000000-0000-0000-0000-000000000001",
		timestamp: stamp,
		cwd: root,
	})}\n`;
}

async function fixture(name = "hosted") {
	const journal = path.join(root, `${name}.jsonl`);
	const initial = seed();
	await Bun.write(journal, initial);
	const initialLength = Buffer.byteLength(initial);
	const go = new FakeDaemon(journal, agentId, epoch, initialLength);
	const storage = new DaemonSessionStorage(go, agentId, epoch, journal, initialLength);
	const session = await SessionManager.open(journal, root, storage, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	return { go, storage, journal, session, initial };
}

function assistantMessage(): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-completions",
		provider: "openai",
		model: "scripted-no-provider",
		content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { text: "γειά" } }],
		stopReason: "toolUse",
		timestamp: 2,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function script(session: SessionManager): void {
	session.appendMessage({ role: "user", content: "Question α", timestamp: 1 });
	session.appendMessage(assistantMessage());
	session.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "echo",
		content: [{ type: "text", text: "γειά" }],
		isError: false,
		timestamp: 3,
	});
	session.appendCustomEntry("neocore.turn", { turnId: "turn-1" });
}

function openPlain(journal: string) {
	return SessionManager.open(journal, root, new FileSessionStorage(), {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
}

test("S1.1 hosted and file SessionManagers produce byte-identical JSONL", async () => {
	const { go, journal, session } = await fixture();
	const plain = path.join(root, "plain.jsonl");
	await Bun.write(plain, seed());
	const fileSession = await openPlain(plain);
	setSystemTime(new Date(stamp));
	let nextId = 0;
	vi.spyOn(migrations, "generateId").mockImplementation(() => (++nextId).toString(16).padStart(8, "0"));
	try {
		script(session);
		await session.flush();
		nextId = 0;
		script(fileSession);
		await fileSession.flush();
		expect(go.operations.map(frame => frame.op)).toEqual(["append", "append", "append", "append"]);
		expect(await Bun.file(journal).bytes()).toEqual(await Bun.file(plain).bytes());
	} finally {
		await session.close();
		await fileSession.close();
	}
});

test("S1.2 interleaved daemon markers preserve parents and leaf on nightly reload", async () => {
	const { journal, session } = await fixture();
	const user = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	const marker = session.appendCustomEntry("neocore.turn", { turnId: "turn-1" });
	const assistant = session.appendMessage(assistantMessage());
	const leaf = session.appendCustomEntry("neocore.membership", { member: "test" });
	await session.close();
	const reloaded = await openPlain(journal);
	try {
		expect(reloaded.getEntries()).toEqual(session.getEntries());
		expect(reloaded.getEntries().map(entry => [entry.id, entry.parentId])).toEqual([
			[user, null],
			[marker, user],
			[assistant, marker],
			[leaf, assistant],
		]);
		expect(reloaded.getLeafId()).toBe(leaf);
	} finally {
		await reloaded.close();
	}
});

test("S1.3 pruning rewrite CAS and subsequent append preserve durable byte bookkeeping", async () => {
	const { go, journal, session } = await fixture();
	const data = { output: "🧪".repeat(512) };
	session.appendCustomEntry("spike.output", data);
	// Leave the append in flight: closing its writer must drain the append before sending the CAS.
	data.output = "pruned";
	await session.rewriteEntries();
	const fullAppend = go.operations[0]?.lines?.[0];
	const rewrite = go.operations[1];
	expect(fullAppend).toContain("🧪");
	expect(rewrite?.op).toBe("rewrite");
	expect(rewrite?.expectedSize).toBe(Buffer.byteLength(seed()) + Buffer.byteLength(`${fullAppend}\n`));
	const afterRewrite = (await Bun.file(journal).bytes()).length;
	const leaf = session.appendCustomEntry("spike.after-rewrite", { ok: true });
	await session.flush();
	const append = go.operations[2];
	expect(append?.op).toBe("append");
	await session.rewriteEntries();
	expect(go.operations[3]?.expectedSize).toBe(afterRewrite + Buffer.byteLength(`${append?.lines?.[0]}\n`));
	await session.close();
	const reloaded = await openPlain(journal);
	try {
		expect(reloaded.getLeafId()).toBe(leaf);
		expect(reloaded.getEntries()).toEqual(session.getEntries());
	} finally {
		await reloaded.close();
	}
});

test("S1.4 manager title uses the positional op and matches FileSessionStorage's 256-byte slot", async () => {
	const { go, journal, session } = await fixture();
	const plain = path.join(root, "plain.jsonl");
	await Bun.write(plain, seed());
	const fileSession = await openPlain(plain);
	setSystemTime(new Date(stamp));
	try {
		const title = "Room 🏠 / créneau";
		expect(await session.setSessionName(title, "user")).toBe(true);
		expect(await fileSession.setSessionName(title, "user")).toBe(true);
		expect(go.operations.map(frame => frame.op)).toEqual(["append", "title"]);
		const hostedSlot = await Bun.file(journal).slice(0, SESSION_TITLE_SLOT_BYTES).bytes();
		expect(hostedSlot).toEqual(await Bun.file(plain).slice(0, SESSION_TITLE_SLOT_BYTES).bytes());
		expect(hostedSlot.length).toBe(256);
	} finally {
		await session.close();
		await fileSession.close();
	}
});

test("S1.5 disconnect before commit rejects confirmation and triggers manager persistence failure", async () => {
	const { go, journal, session, storage } = await fixture();
	const stable = session.appendCustomEntry("spike.stable");
	await session.flush();
	const committed = await Bun.file(journal).text();
	const observed = Promise.withResolvers<Error>();
	const unsubscribe = session.onPersistenceError(observed.resolve);
	try {
		go.dropNextBeforeCommit();
		const lost = session.appendCustomEntry("spike.lost");
		await expect(storage.confirmWrites(journal)).rejects.toThrow("Transport lost before daemon committed append");
		await expect(observed.promise).resolves.toHaveProperty(
			"message",
			"Transport lost before daemon committed append",
		);
		await expect(session.flush()).rejects.toThrow("Transport lost before daemon committed append");
		expect(session.getLeafId()).toBe(lost);
		expect(await Bun.file(journal).text()).toBe(committed);
	} finally {
		unsubscribe();
		await expect(session.close()).rejects.toThrow("Transport lost before daemon committed append");
	}
	const reloaded = await openPlain(journal);
	try {
		expect(reloaded.getLeafId()).toBe(stable);
		expect(reloaded.getEntries()).toHaveLength(1);
	} finally {
		await reloaded.close();
	}
});

test("S1.6 daemon rejects an append after revoking the host epoch without writing", async () => {
	const { go, journal, session, storage, initial } = await fixture();
	go.epoch++;
	try {
		session.appendCustomEntry("spike.stale");
		await expect(storage.confirmWrites(journal)).rejects.toThrow("stale_epoch");
		expect(go.operations[0]?.epoch).toBe(epoch);
		expect(await Bun.file(journal).text()).toBe(initial);
	} finally {
		await expect(session.close()).rejects.toThrow("stale_epoch");
	}
});

test("reads and CAS stat hide appended disk bytes pending acknowledgement", async () => {
	const { go, journal, session, storage, initial } = await fixture();
	const ack = go.delayNextAck();
	try {
		session.appendCustomEntry("spike.delayed");
		await ack.written;
		expect(await Bun.file(journal).text()).toContain("spike.delayed");
		expect(storage.statSync(journal).size).toBe(Buffer.byteLength(initial));
		expect(storage.readTextSync(journal)).toBe(initial);
		expect(await storage.readText(journal)).toBe(initial);
		expect(await storage.readTextSlices(journal, 0, 16)).toEqual(["", initial.slice(-16)]);
		const lines: string[] = [];
		await storage.scanLines(journal, line => {
			lines.push(line);
			return false;
		});
		expect(`${lines.join("\n")}\n`).toBe(initial);
		ack.release();
		await storage.confirmWrites(journal);
		expect(await storage.readText(journal)).toContain("spike.delayed");
	} finally {
		ack.release();
		await session.close();
	}
});

test("sync replacements use CAS without duplicating the journal; local files stay local", async () => {
	const { go, journal, session, storage, initial } = await fixture();
	const line = `${JSON.stringify({ type: "custom", id: "standalone", parentId: null, timestamp: stamp, customType: "spike.sync" })}\n`;
	const localFile = path.join(root, "local-artifact");
	try {
		storage.writeLinesSync(journal, [initial, line], { expectedSize: Buffer.byteLength(initial) });
		await storage.confirmWrites(journal);
		expect(go.operations.map(frame => frame.op)).toEqual(["rewrite"]);
		expect(await Bun.file(journal).text()).toBe(initial + line);
		await storage.writeText(localFile, "artifact");
		expect(await storage.readText(localFile)).toBe("artifact");
		await expect(storage.rename(localFile, journal)).rejects.toThrow("Only neocored");
		await expect(storage.unlink(journal)).rejects.toThrow("Only neocored");
		await expect(storage.deleteSessionWithArtifacts(journal)).rejects.toThrow("Only neocored");
		await storage.unlink(localFile);
		expect(go.operations).toHaveLength(1);
	} finally {
		await session.close();
	}
});

test("Unix socket transport correlates reordered replies and rejects on disconnect", async () => {
	const socketPath = path.join(root, "daemon.sock");
	const connected = Promise.withResolvers<net.Socket>();
	const listening = Promise.withResolvers<void>();
	const server = net.createServer(connected.resolve);
	server.once("error", listening.reject);
	server.listen(socketPath, listening.resolve);
	await listening.promise;
	const transport = new SocketStorageTransport(socketPath);
	const wire = await connected.promise;
	const commands: StorageOp[] = [];
	const received = Promise.withResolvers<void>();
	let tail = "";
	wire.setEncoding("utf8").on("data", (part: string) => {
		tail += part;
		for (let end = tail.indexOf("\n"); end !== -1; end = tail.indexOf("\n")) {
			commands.push(JSON.parse(tail.slice(0, end)) as StorageOp);
			tail = tail.slice(end + 1);
		}
		if (commands.length >= 2) received.resolve();
	});
	const frame = { kind: "storage_op", op: "append", agentId, epoch, expectedSize: -1 } as const;
	try {
		const one = transport.request({ ...frame, id: "first" });
		const two = transport.request({ ...frame, id: "second" });
		await received.promise;
		expect(commands).toEqual([
			{ ...frame, id: "first" },
			{ ...frame, id: "second" },
		]);
		const ack: StorageAck = { kind: "storage_ack", re: "second", ok: true, committedLength: 2, leafId: "" };
		const line = JSON.stringify(ack);
		wire.write(line.slice(0, 5));
		wire.write(`${line.slice(5)}\n${JSON.stringify({ ...ack, re: "first", committedLength: 1 })}\n`);
		expect((await two).committedLength).toBe(2);
		expect((await one).committedLength).toBe(1);
		const disconnected = transport.request({ ...frame, id: "third" });
		wire.end();
		await expect(disconnected).rejects.toThrow("Daemon socket closed");
	} finally {
		wire.destroy();
		transport.close();
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
	}
});
