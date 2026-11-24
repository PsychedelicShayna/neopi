import { expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent, isRecord, VERSION } from "@oh-my-pi/pi-utils";
import type { DaemonReply, HostRequest } from "../hostproto";
import { anthropic } from "./engine-fixture";
import { FakeEngineDaemon } from "./fake-engine-daemon";
import type { EngineOutbound } from "./frames";

const TOKEN = "private launcher fixture";
const AGENT = "spawned-agent";

class ObservableDaemon extends FakeEngineDaemon {
	readonly #events = new EventEmitter();

	override async request(frame: HostRequest): Promise<DaemonReply> {
		const reply = await super.request(frame);
		this.#events.emit("frame");
		return reply;
	}

	override send(frame: EngineOutbound): void {
		super.send(frame);
		this.#events.emit("frame");
	}

	async waitFor<T>(read: () => T | undefined, label: string): Promise<T> {
		const signal = AbortSignal.timeout(6_000);
		try {
			for (;;) {
				const value = read();
				if (value !== undefined) return value;
				await once(this.#events, "frame", { signal });
			}
		} catch (error) {
			throw new Error(`Waiting for ${label}`, { cause: error });
		}
	}
}

async function withHost(
	token: string | undefined,
	accept: (socket: net.Socket) => Promise<void> | void,
	run: (fixture: { root: string; exited: Promise<{ code: number; stdout: string; stderr: string }> }) => Promise<void>,
	modelConfig?: string,
): Promise<void> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "neocore-host-"));
	const agentDir = path.join(root, "agent");
	const socketPath = path.join(root, "host.sock");
	const sockets = new Set<net.Socket>();
	const failed = Promise.withResolvers<never>();
	const server = net.createServer(socket => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
		void accept(socket)?.catch(error => {
			if (!isRecord(error) || error.code !== "ECONNRESET") failed.reject(error);
		});
	});
	const listening = Promise.withResolvers<void>();
	try {
		server.once("error", listening.reject).listen(socketPath, listening.resolve);
		await listening.promise;
		await fs.mkdir(agentDir);
		if (modelConfig) await Bun.write(path.join(agentDir, "models.yml"), modelConfig);
		const tokenPath = path.join(root, "launch-token");
		if (token !== undefined) await Bun.write(tokenPath, token, { mode: 0o600 });
		await using launch = token === undefined ? undefined : await fs.open(tokenPath, "r");
		const child = Bun.spawn(
			[process.execPath, "src/cli.ts", "__omp_worker_neocore_host", socketPath, "host-fixture"],
			{
				cwd: path.resolve(import.meta.dir, "../../.."),
				env: {
					HOME: root,
					PI_CODING_AGENT_DIR: agentDir,
					PI_CONTROL_DIR: path.join(root, "control"),
					PATH: "/usr/bin:/bin",
				},
				stdio: ["pipe", "pipe", "pipe", ...(launch ? [launch.fd] : [])],
				signal: AbortSignal.timeout(12_000),
			},
		);
		const exited = Promise.all([child.exited, child.stdout.text(), child.stderr.text()]).then(
			([code, stdout, stderr]) => ({ code, stdout, stderr }),
		);
		try {
			await Promise.race([run({ root, exited }), failed.promise]);
		} catch (error) {
			child.kill();
			const { stderr } = await exited;
			if (stderr) throw new Error(stderr.trim(), { cause: error });
			throw error;
		} finally {
			child.kill();
			await exited;
		}
	} finally {
		for (const socket of sockets) socket.destroy();
		server.close();
		await fs.rm(root, { recursive: true, force: true });
	}
}

test("the private host rejects a missing fd 3 launch token before connecting", async () => {
	let connections = 0;
	await withHost(
		undefined,
		() => {
			connections++;
		},
		async ({ exited }) => {
			expect(await exited).toEqual({
				code: 1,
				stdout: "",
				stderr: "NeoCore host: missing launch token on fd 3\n",
			});
			expect(connections).toBe(0);
		},
	);
}, 15_000);

test("the private host rejects a malformed welcome", async () => {
	class BadWelcomeDaemon extends FakeEngineDaemon {
		override async request(frame: HostRequest): Promise<DaemonReply> {
			const reply = await super.request(frame);
			return reply.kind === "welcome" ? { ...reply, daemon: "" } : reply;
		}
	}
	const daemon = new BadWelcomeDaemon();
	await withHost(
		TOKEN,
		socket => daemon.bindSocket(socket),
		async ({ exited }) => {
			expect(await exited).toEqual({
				code: 1,
				stdout: "",
				stderr: "NeoCore host: Invalid NeoCore daemon welcome\n",
			});
		},
	);
	expect(daemon.log[0]).toMatchObject({ kind: "hello" });
}, 15_000);

test("the private host exits cleanly after a welcomed daemon closes the socket", async () => {
	const daemon = new ObservableDaemon();
	const connected = Promise.withResolvers<net.Socket>();
	await withHost(
		TOKEN,
		socket => {
			connected.resolve(socket);
			return daemon.bindSocket(socket);
		},
		async ({ exited }) => {
			const socket = await connected.promise;
			await daemon.waitFor(() => daemon.log.find(frame => frame.kind === "welcome"), "daemon welcome");
			socket.end();
			expect(await exited).toEqual({ code: 0, stdout: "", stderr: "" });
		},
	);
}, 15_000);

test("the private host opens a session, commits a scripted turn, and exits on shutdown without publishing control", async () => {
	const daemon = new ObservableDaemon();
	using provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/messages")) {
				return new Response("Unexpected route", { status: 400 });
			}
			return anthropic("Scripted host response.");
		},
	});
	await withHost(
		TOKEN,
		socket => daemon.bindSocket(socket),
		async ({ root, exited }) => {
			try {
				const hello = await daemon.waitFor(() => daemon.log.find(frame => frame.kind === "hello"), "host hello");
				expect(hello).toMatchObject({
					kind: "hello",
					hostId: "host-fixture",
					protocolVersion: 1,
					buildVersion: VERSION,
					schemaHash: expect.stringMatching(/^[0-9a-f]{64}$/),
					formatVersion: 3,
					launchToken: Bun.CryptoHasher.hash("sha256", TOKEN, "hex"),
				});
				daemon.open({
					id: "open",
					agentId: AGENT,
					epoch: 1,
					cwd: root,
					journalPath: path.join(root, "journal.jsonl"),
				});
				const opened = await daemon.waitFor(
					() => daemon.log.find(frame => frame.kind === "session_open_reply"),
					"session open reply",
				);
				expect(opened).toMatchObject({ re: "open", agentId: AGENT, epoch: 1 });
				expect(opened.error).toBeUndefined();
				daemon.push({
					kind: "delivery",
					id: "deliver",
					agentId: AGENT,
					epoch: 1,
					roomSeq: 1,
					deliveryId: "first-post",
					text: "Run the scripted turn.",
				});
				const ack = await daemon.waitFor(
					() => daemon.log.find(frame => frame.kind === "delivery_ack"),
					"delivery ack",
				);
				expect(ack).toMatchObject({ re: "deliver", deliveryId: "first-post", roomSeq: 1 });
				await daemon.waitFor(
					() =>
						daemon.log.find(
							frame => frame.kind === "native_rpc" && isRecord(frame.frame) && frame.frame.type === "agent_end",
						),
					"scripted turn end",
				);
				expect(daemon.log.filter(frame => frame.kind === "request_licence")).toHaveLength(1);
				const control = await fs.readdir(path.join(root, "control")).catch(error => {
					if (isEnoent(error)) return [];
					throw error;
				});
				expect(control).toEqual([]);
				daemon.push({ kind: "session_close", id: "close", agentId: AGENT, epoch: 1, reason: "shutdown" });
				const closed = await daemon.waitFor(
					() => daemon.log.find(frame => frame.kind === "session_close_ack"),
					"journal flush and session close",
				);
				expect(closed.error).toBeUndefined();
				const journal = await daemon.entries(AGENT);
				expect(journal).toContainEqual(expect.objectContaining({ id: ack.userEntryId }));
				expect(JSON.stringify(journal)).toContain("Scripted host response.");
			} finally {
				daemon.push({ kind: "shutdown" });
			}
			expect(await exited).toEqual({ code: 0, stdout: "", stderr: "" });
		},
		`providers:
  host-fixture:
    baseUrl: ${provider.url.origin}
    api: anthropic-messages
    apiKey: script-fixture-only
    models:
      - id: scripted-model
        input: [text]
`,
	);
}, 15_000);
