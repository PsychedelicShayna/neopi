import { afterEach, expect, test } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { ipcEndpoint } from "@oh-my-pi/pi-natives";
import { type SessionIrcOrigin, type SessionIrcPayload, SessionIrcTransport } from "../src/irc/session-transport";

const linux = test.skipIf(process.platform !== "linux");
const resources: { dir: string; peers: SessionIrcTransport[] }[] = [];
const message = { actingId: "Main", to: "Main", body: "Meet at 16:00." };

async function fixture() {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "npi-session-irc-"));
	const peers: SessionIrcTransport[] = [];
	const received: { origin: SessionIrcOrigin; message: SessionIrcPayload }[] = [];
	resources.push({ dir, peers });
	return {
		dir,
		received,
		async open(sessionId: string, scope = "/project", isCurrent?: () => boolean) {
			const peer = await SessionIrcTransport.open({
				dir,
				scope,
				isCurrent,
				identity: { sessionId, title: `Title for ${sessionId}`, primaryId: "Main" },
				canSendFrom: id => id === "Main" || id === "scout",
				receive: async (origin, message) => {
					received.push({ origin, message });
					return { to: message.to, outcome: "queued" };
				},
			});
			peers.push(peer);
			return peer;
		},
	};
}

afterEach(async () => {
	for (const { dir, peers } of resources.splice(0)) {
		await Promise.all(peers.map(peer => peer.close()));
		await fs.rm(dir, { force: true, recursive: true });
	}
});

async function runChild(source: string, ...args: string[]): Promise<string> {
	const child = Bun.spawn([process.execPath, "-e", source, ...args], { stdout: "pipe", stderr: "pipe" });
	try {
		const [out, err, exit] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exit !== 0) throw new Error(`Session IRC child exited ${exit}: ${err}`);
		return out.trim();
	} finally {
		child.kill();
	}
}

linux("discovers the exact same-named primary in another process and returns its receipt", async () => {
	const local = await fixture();
	await local.open("receiving-session");
	const transportModule = path.resolve(import.meta.dir, "../src/irc/session-transport.ts");
	const result = await runChild(
		`
		import { SessionIrcTransport } from ${JSON.stringify(transportModule)};
		const peer = await SessionIrcTransport.open({
			dir: process.argv.at(-1), scope: "/project", identity: { sessionId: "sending-session", primaryId: "Main", title: "Sender" },
			canSendFrom: id => id === "Scout", receive: async (_, message) => ({ to: message.to, outcome: "queued" }),
		});
		try {
			const peers = await peer.list();
			const receipt = await peer.send(peers[0].sessionId, { actingId: "Scout", to: "Main", body: "Model-to-model only" });
			console.log(JSON.stringify({ peers, receipt }));
		} finally { await peer.close(); }
	`,
		local.dir,
	);
	expect(JSON.parse(result)).toEqual({
		peers: [{ primaryId: "Main", sessionId: "receiving-session", title: "Title for receiving-session" }],
		receipt: { outcome: "queued", to: "Main" },
	});
	expect(local.received).toEqual([
		{
			origin: { actingId: "Scout", role: "agent", primaryId: "Main", sessionId: "sending-session", title: "Sender" },
			message: { actingId: "Scout", body: "Model-to-model only", to: "Main" },
		},
	]);
});

linux("refuses unauthorized scope, ambiguous or inexact session IDs, and non-primary targets", async () => {
	const local = await fixture();
	const a = await local.open("a-session");
	const b = await local.open("b-session");
	await local.open("other-scope", "/other");
	const duplicate = await local.open("b-session");
	expect(await a.list()).toEqual([]);
	for (const selector of ["b", "Main", "a-session", "other-scope", "b-session"]) {
		expect(await a.send(selector, message)).toMatchObject({ outcome: "failed" });
	}
	await duplicate.close();
	b.updateTitle("New\ntitle");
	expect(await a.list()).toEqual([{ sessionId: "b-session", primaryId: "Main", title: "New title" }]);
	expect(await a.send("b-session", { ...message, actingId: "operator" })).toMatchObject({ outcome: "failed" });
	expect(await a.send("b-session", { ...message, to: "scout" })).toMatchObject({ outcome: "failed" });
	let checks = 0;
	expect(await a.send("b-session", message, () => ++checks === 1)).toMatchObject({ outcome: "failed" });
	const otherA = await local.open("a-session");
	expect(await a.send("b-session", message)).toMatchObject({ outcome: "failed" });
	await otherA.close();
	expect(local.received).toEqual([]);
	expect(await a.send("b-session", message)).toEqual({ to: "Main", outcome: "queued" });
	expect(local.received[0]?.origin).toMatchObject({ sessionId: "a-session", actingId: "Main", role: "primary" });
});

linux("fences moved and closed peers without acknowledging delivery", async () => {
	const local = await fixture();
	const a = await local.open("a-session");
	let current = true;
	const b = await local.open("b-session", "/project", () => current);
	expect(await a.list()).toHaveLength(1);
	current = false;
	expect(await a.list()).toHaveLength(0);
	expect(await a.send("b-session", message)).toMatchObject({ outcome: "failed" });
	await b.close();
	expect(await a.send("b-session", message)).toMatchObject({ outcome: "failed" });
	expect(local.received).toEqual([]);
});

linux("refuses forged publication provenance and never accepts control or extra message fields", async () => {
	const local = await fixture();
	await local.open("target-session");
	const names = () => fs.readdir(local.dir);
	const [target] = (await names()).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5));
	await local.open("source-session");
	const [source] = (await names())
		.filter(name => name.endsWith(".json") && name !== `${target}.json`)
		.map(name => name.slice(0, -5));
	const raw = `
		import { createConnection } from "node:net";
		const socket = createConnection(process.argv.at(-2));
		socket.on("error", error => { console.error(error.message); process.exitCode = 1; });
		socket.on("data", body => console.log(body.toString()));
		socket.on("connect", () => socket.write(process.argv.at(-1) + "\\n"));
	`;
	const endpoint = ipcEndpoint(local.dir, target);
	const route = { version: 1, from: source, to: target };
	const got = await runChild(raw, endpoint, JSON.stringify({ ...route, op: "send", message }));
	expect(got).toBe(""); // Different kernel PID than the genuine sender named by `from`.
	for (const packet of [
		{ ...route, op: "prompt", body: "not a message" },
		{ ...route, version: 99, op: "send", message },
		{ ...route, op: "send", message: { ...message, role: "operator" } },
		{ ...route, op: "send", message: { ...message, body: "x".repeat(64 * 1024 + 1) } },
	]) {
		const socket = net.createConnection(endpoint);
		let receivedBytes = 0;
		socket.on("data", chunk => {
			receivedBytes += Buffer.byteLength(chunk);
		});
		const closed = once(socket, "close");
		socket.write(`${JSON.stringify(packet)}\n`);
		await closed;
		expect(receivedBytes).toBe(0);
	}
	expect(local.received).toEqual([]);
});

linux("keeps all 32 inbound slots available while discovery probes slow peers", async () => {
	const local = await fixture();
	const receiver = await local.open("receiver-session");
	const [receiverFile] = (await fs.readdir(local.dir)).filter(name => name.endsWith(".json"));
	const { startTicks } = await Bun.file(path.join(local.dir, receiverFile)).json();
	const receiverEndpoint = ipcEndpoint(local.dir, receiverFile.slice(0, -5));
	const sender = await local.open("sender-session");
	const inbound: net.Socket[] = [];
	const gate = Promise.withResolvers<void>();
	const servers: net.Server[] = [];
	let open = 0;
	let peak = 0;
	const saturated = Promise.withResolvers<void>();
	try {
		for (let index = 0; index < 40; index++) {
			const id = crypto.randomUUID().replaceAll("-", "");
			const endpoint = ipcEndpoint(local.dir, id);
			await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
			const server = net.createServer(socket => {
				peak = Math.max(peak, ++open);
				socket.once("close", () => open--);
				if (open >= 8) saturated.resolve();
				// A slow peer answers nothing until the delivery below has landed.
				void gate.promise.then(() => socket.destroy());
			});
			servers.push(server);
			server.listen(endpoint);
			await once(server, "listening");
			const publication = {
				version: 1,
				peer: { sessionId: `slow-${index}`, primaryId: "Main" },
				scope: "/project",
				pid: process.pid,
				startTicks,
			};
			await fs.writeFile(path.join(local.dir, `${id}.json`), JSON.stringify(publication), { mode: 0o600 });
		}
		// Hold 31 inbound frames open so a real delivery needs the final slot.
		for (let index = 0; index < 31; index++) inbound.push(net.createConnection(receiverEndpoint));
		await Promise.all(inbound.map(socket => once(socket, "connect")));
		const listing = receiver.list();
		await saturated.promise;
		expect(await sender.send("receiver-session", message)).toEqual({ to: "Main", outcome: "queued" });
		gate.resolve();
		expect(await listing).toEqual([
			{ sessionId: "sender-session", primaryId: "Main", title: "Title for sender-session" },
		]);
		expect(peak).toBe(8);
		expect(local.received.map(({ origin }) => origin.sessionId)).toEqual(["sender-session"]);
	} finally {
		gate.resolve();
		for (const socket of inbound) socket.destroy();
		for (const server of servers) server.close();
	}
});
