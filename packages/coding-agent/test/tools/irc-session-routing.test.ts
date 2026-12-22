import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { IrcDeliveryReceipt, IrcMessage } from "@oh-my-pi/pi-tui/tools/irc";
import { TempDir } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../src/irc/bus";
import { type SessionIrcOrigin, type SessionIrcPayload, SessionIrcTransport } from "../../src/irc/session-transport";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { IrcBridge } from "../../src/session/irc-bridge";
import { SessionManager } from "../../src/session/session-manager";
import { IrcTool } from "../../src/tools/irc";

const peer = { sessionId: "remote-session", primaryId: "Main", title: "Peer workspace" };

function fixture(
	deliverIrcMessage?: (message: IrcMessage) => Promise<"injected" | "woken">,
	sessionManager = SessionManager.inMemory("/tmp"),
) {
	const registry = new AgentRegistry();
	const bus = new IrcBus(registry);
	const deliver = vi.fn(deliverIrcMessage ?? (async (_message: IrcMessage) => "woken" as const));
	const root = registry.register({
		id: "Main",
		kind: "main",
		displayName: "Main",
		session: {
			sessionManager,
			deliverIrcMessage: deliver,
			activeToolExecutionUpdates: () => [],
		} as unknown as AgentSessionHandle,
	});
	const list = vi.fn(async () => [peer]);
	const send = vi.fn(
		async (
			_sessionId: string,
			payload: SessionIrcPayload,
			_isSenderCurrent?: () => boolean,
		): Promise<IrcDeliveryReceipt> => ({ to: payload.to, outcome: "woken" }),
	);
	bus.setSessionTransport(root, { list, send });
	vi.spyOn(IrcBus, "global").mockReturnValue(bus);
	const tool = new IrcTool({
		cwd: "/tmp",
		agentRegistry: registry,
		getAgentId: () => root.id,
		getSessionFile: () => null,
	});
	return { bus, deliver, list, registry, root, send, sessionManager, tool };
}

async function persistChildTranscript(root: SessionManager, directory: string): Promise<string> {
	const child = SessionManager.create(root.getCwd(), path.join(root.getArtifactsDir()!, directory));
	try {
		await child.ensureOnDisk();
		return child.getSessionFile()!;
	} finally {
		await child.close();
	}
}

afterEach(() => vi.restoreAllMocks());

describe("session-addressed IRC", () => {
	it.each(["", " \t\n "])("ignores blank session %j for every operation", async session => {
		const { registry, root, send, tool } = fixture();
		registry.register({
			id: "Child",
			kind: "sub",
			parentId: root.id,
			displayName: "Child",
			session: root.session,
		});
		const failures: Record<string, unknown> = {};
		const run = async (params: Parameters<IrcTool["execute"]>[1]) => {
			const result = await tool.execute("blank-session", { session, ...params });
			if (result.isError) failures[params.op] = result.content;
		};
		await run({ op: "send", to: "Child", group: " ", message: "local DM" });
		await run({ op: "sessions" });
		await run({ op: "broadcast", message: "local broadcast" });
		await run({ op: "create", group: "crew", members: [root.id] });
		await run({ op: "keep", group: "crew", reason: "still working" });
		await run({ op: "add", group: "crew", members: ["Child"] });
		await run({ op: "send", to: " ", group: "crew", message: "local group" });
		await run({ op: "members", group: "crew" });
		await run({ op: "groups" });
		await run({ op: "my_groups" });
		await run({ op: "remove", group: "crew", members: ["Child"] });
		await run({ op: "leave", group: "crew" });
		expect(failures).toEqual({});
		expect(send).not.toHaveBeenCalled();
	});

	it("discovers exact live IDs and sends to a remote primary despite a same-named local primary", async () => {
		const { bus, deliver, root, send, tool } = fixture();
		const discovery = await tool.execute("discover", { op: "sessions" });
		expect(discovery.content).toEqual([{ type: "text", text: expect.stringContaining(JSON.stringify(peer.title)) }]);
		expect(discovery.content).toEqual([
			{ type: "text", text: expect.stringContaining(JSON.stringify(peer.sessionId)) },
		]);
		const result = await tool.execute("send", { op: "send", session: peer.sessionId, message: "compare findings" });
		expect(result.isError).not.toBe(true);
		expect(result.details?.receipts).toEqual([{ to: peer.sessionId, outcome: "woken" }]);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			peer.sessionId,
			{ actingId: "Main", to: "Main", body: "compare findings", progress: undefined },
			expect.any(Function),
		);
		const remote = { ...peer, direction: "outbound", actingId: "Main", role: "primary" } as const;
		expect(result.details?.outgoing?.remote).toEqual(remote);
		expect(bus.historyForRoot(root)).toEqual([
			expect.objectContaining({ message: expect.objectContaining({ remote }), outcome: "woken" }),
		]);
		expect(deliver).not.toHaveBeenCalled();
		expect(bus.unansweredSends(root.id, 0)).toEqual([]);
	});

	it("rejects conflicting destinations and exact-ID misses without delivering", async () => {
		const { deliver, send, tool } = fixture();
		for (const [args, given] of [
			[{}, "none"],
			[{ to: "Main", group: "everyone" }, "to, group"],
			[{ session: peer.sessionId, to: "Main", group: "everyone" }, "session, to, group"],
		] as const) {
			const result = await tool.execute("send", { op: "send", message: "should not arrive", ...args });
			expect(result.isError).toBe(true);
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`given: ${given}`) });
		}
		for (const args of [
			{ session: peer.sessionId, to: ["Main", "Scout"] },
			{ session: peer.sessionId, to: "Scout", replyTo: "unrelated-message" },
			{ session: peer.sessionId, group: "everyone", progress: true },
			{ session: peer.sessionId, replyTo: "unrelated-message" },
			{ session: peer.primaryId },
			{ session: peer.title },
			{ session: "remote" },
			{ session: ` ${peer.sessionId}` },
		]) {
			const result = await tool.execute("send", { op: "send", message: "should not arrive", ...args });
			expect(result.isError).toBe(true);
		}
		expect(send).not.toHaveBeenCalled();
		expect(deliver).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"routes exact peers and groups only inside the selected session",
		async () => {
			const source = fixture();
			const destination = fixture();
			const child = (registry: AgentRegistry, id: string, parentId: string) => {
				const deliverIrcMessage = vi.fn(async (_message: IrcMessage) => "injected" as const);
				registry.register({
					id,
					kind: "sub",
					displayName: id,
					parentId,
					session: { deliverIrcMessage } as unknown as AgentSessionHandle,
				});
				return deliverIrcMessage;
			};
			const localScout = child(source.registry, "Scout", source.root.id);
			const remoteScout = child(destination.registry, "Scout", destination.root.id);
			const reviewer = child(destination.registry, "Reviewer", destination.root.id);
			const literalAll = child(destination.registry, "all", destination.root.id);
			const muted = child(destination.registry, "Muted", destination.root.id);
			const boundaryId = "p".repeat(128);
			const boundaryPeer = child(destination.registry, boundaryId, destination.root.id);
			const tooLong = "p".repeat(129);
			child(destination.registry, tooLong, destination.root.id);
			destination.registry.register({
				id: "Parked",
				kind: "sub",
				displayName: "Parked",
				parentId: destination.root.id,
				status: "parked",
				session: null,
			});
			destination.registry.register({
				id: "OtherRoot",
				kind: "main",
				displayName: "OtherRoot",
				session: destination.root.session,
			});
			const unrelated = child(destination.registry, "Unrelated", "OtherRoot");
			expect(
				(
					await destination.bus.group(destination.root.id, {
						op: "create",
						group: "crew",
						members: ["Scout", "Reviewer", "Muted", "Parked"],
					})
				).isError,
			).toBeFalsy();
			await destination.bus.group(destination.root.id, { op: "mute", group: "crew", member: "Muted" });
			remoteScout.mockClear();
			reviewer.mockClear();
			muted.mockClear();

			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "npi-irc-targets-"));
			const transports: SessionIrcTransport[] = [];
			try {
				for (const [side, sessionId] of [
					[source, "source-session"],
					[destination, peer.sessionId],
				] as const) {
					const transport = await SessionIrcTransport.open({
						dir,
						identity: { sessionId, primaryId: side.root.id },
						scope: "/project",
						canSendFrom: id => side.bus.canSendFromSession(side.root, id),
						receive: (origin, payload, reserveWakes) =>
							side.bus.receiveSessionMessage(side.root, origin, payload, reserveWakes),
					});
					transports.push(transport);
					side.bus.setSessionTransport(side.root, transport);
				}
				vi.spyOn(IrcBus, "global").mockReturnValue(source.bus);
				const send = (target: { to: string; progress?: boolean } | { group: string }) =>
					source.tool.execute("route", { op: "send", session: peer.sessionId, message: "Check in", ...target });

				const dm = await send({ to: "Scout", progress: true });
				expect(dm.details?.outgoing?.to).toEqual(["Scout"]);
				expect(remoteScout).toHaveBeenCalledWith(
					expect.objectContaining({
						to: "Scout",
						body: "Check in",
						progress: true,
						noWake: true,
						remote: expect.objectContaining({ sessionId: "source-session", actingId: "Main" }),
					}),
				);
				expect((await send({ to: "all" })).details?.outgoing?.to).toEqual(["all"]);
				expect(literalAll).toHaveBeenCalledTimes(1);
				const group = await send({ group: "crew" });
				expect(group.details?.outgoing?.to).toEqual(["crew"]);
				expect(remoteScout).toHaveBeenCalledTimes(2);
				expect(remoteScout).toHaveBeenLastCalledWith(
					expect.objectContaining({ to: "Scout", group: "crew", groupText: "Check in" }),
				);
				expect(reviewer).toHaveBeenCalledTimes(1);
				expect(reviewer).toHaveBeenLastCalledWith(
					expect.objectContaining({ to: "Reviewer", group: "crew", groupText: "Check in" }),
				);
				expect((await send({ to: ` ${boundaryId} `, progress: true })).details?.outgoing?.to).toEqual([boundaryId]);
				expect(boundaryPeer).toHaveBeenCalledTimes(1);
				await destination.bus.sendToSession(boundaryId, "source-session", "Boundary reply", {
					target: { peer: source.root.id },
				});
				expect(source.deliver).toHaveBeenCalledWith(
					expect.objectContaining({ from: boundaryId, body: "Boundary reply" }),
				);
				expect((await send({ to: tooLong, progress: true })).content[0]).toMatchObject({
					text: expect.stringContaining("1–128 ASCII letters, digits, underscores, hyphens, or periods"),
				});

				// Three wake slots have been used: the literal `all` DM and two group legs.
				for (let i = 0; i < 16; i++) {
					expect((await send({ to: "all" })).isError).not.toBe(true);
				}
				expect((await send({ group: "crew" })).content[0]).toMatchObject({
					text: "Peer session wake limit reached.",
				});
				expect(remoteScout).toHaveBeenCalledTimes(2);
				expect(reviewer).toHaveBeenCalledTimes(1);
				for (let i = 0; i < 21; i++) child(destination.registry, `Extra-${i}`, destination.root.id);
				expect((await send({ group: "everyone" })).content[0]).toMatchObject({
					text: 'IRC group "everyone" exceeds the per-send limit of 20 live recipients.',
				});
				expect((await send({ to: "Parked", progress: true })).content[0]).toMatchObject({
					text: expect.stringContaining('Unknown live IRC peer "Parked"'),
				});
				expect(
					destination.bus
						.historyForRoot(destination.root)
						.some(entry => entry.message.to === "Parked" && entry.message.remote),
				).toBe(false);
				// A rejected group did not spend the last available wake.
				expect((await send({ to: "all" })).isError).not.toBe(true);
				for (const [target, error] of [
					[{ to: "Missing" }, 'Unknown live IRC peer "Missing"'],
					[{ to: "Unrelated" }, 'Unknown live IRC peer "Unrelated"'],
					[{ group: "missing" }, 'Unknown IRC group "missing"'],
				] as const) {
					const result = await send("to" in target ? { ...target, progress: true } : target);
					expect(result.isError).toBe(true);
					expect(result.content[0]).toMatchObject({ text: expect.stringContaining(error) });
				}
				expect(localScout).not.toHaveBeenCalled();
				expect(muted).not.toHaveBeenCalled();
				expect(unrelated).not.toHaveBeenCalled();
				expect(destination.deliver).not.toHaveBeenCalled();
			} finally {
				await Promise.all(transports.map(transport => transport.close()));
				await fs.rm(dir, { force: true, recursive: true });
			}
		},
	);

	it("excludes previous-conversation children from direct and everyone delivery after /new", async () => {
		const { bus, deliver, registry, root, send, list, sessionManager } = fixture();
		const old = vi.fn(async () => "injected" as const);
		registry.register({
			id: "OldChild",
			kind: "sub",
			displayName: "OldChild",
			parentId: root.id,
			status: "idle",
			session: { deliverIrcMessage: old } as unknown as AgentSessionHandle,
		});
		const origin: SessionIrcOrigin = { ...peer, actingId: peer.primaryId, role: "primary" };
		const payload = { actingId: peer.primaryId, to: root.id, body: "hello" };
		expect(
			(await bus.receiveSessionMessage(root, origin, { ...payload, target: { peer: "OldChild" } })).outcome,
		).toBe("injected");
		old.mockClear();
		await sessionManager.newSession({ drop: true });
		bus.setSessionTransport(root, { send, list });
		const current = vi.fn(async () => "injected" as const);
		registry.register({
			id: "NewChild",
			kind: "sub",
			displayName: "NewChild",
			parentId: root.id,
			session: { deliverIrcMessage: current } as unknown as AgentSessionHandle,
		});
		const direct = await bus.receiveSessionMessage(root, origin, { ...payload, target: { peer: "OldChild" } });
		expect((await bus.group(root.id, { op: "groups" })).isError).toBeFalsy();
		const everyone = await bus.receiveSessionMessage(
			root,
			origin,
			{ ...payload, target: { group: "everyone" } },
			() => true,
		);
		expect(direct.outcome).toBe("failed");
		expect(everyone.outcome).not.toBe("failed");
		await expect(bus.sendToSession("OldChild", peer.sessionId, "Stale sender")).rejects.toThrow("not authorized");
		expect(old).not.toHaveBeenCalled();
		expect(current).toHaveBeenCalledTimes(1);
		expect(deliver).toHaveBeenCalledTimes(1);
	});

	it.each(["vacant", "foreign", "rejected", "dangling", "unbound"] as const)(
		"protects a hot writer at a late rebind (%s)",
		async scenario => {
			using temp = TempDir.createSync("irc-late-collision-");
			const manager = SessionManager.create(temp.path(), temp.join("before"));
			const { bus, registry, root } = fixture(undefined, manager);
			manager.setAgentRegistry(registry);
			await manager.ensureOnDisk();
			const child = SessionManager.create(temp.path(), manager.getArtifactsDir()!);
			child.setAgentRegistry(registry, "Child");
			await child.ensureOnDisk();
			child.appendMessage({ role: "user", content: "hot writer", timestamp: 1 });
			await child.flush();
			const source = child.getSessionFile()!;
			const backup = temp.join("carried.jsonl");
			const before = await Bun.file(source).text();
			const foreign = '{"type":"session","id":"foreign"}\n';
			const fallback =
				scenario === "unbound"
					? vi.spyOn(child, "relocateTranscript").mockRejectedValue(new Error("local rebind failed"))
					: undefined;
			const ref = registry.register({
				id: "Child",
				kind: "sub",
				displayName: "Child",
				parentId: root.id,
				sessionFile: source,
				session: {
					sessionManager: child,
					async relocateTranscript(from: string, to: string, oldRoot?: string) {
						if (scenario === "rejected" || scenario === "unbound") throw new Error("worker handoff failed");
						await fs.rename(to, backup);
						if (scenario === "dangling") await fs.symlink(backup + ".missing", to);
						else await Bun.write(to, foreign);
						if (scenario === "foreign") await Bun.write(from, foreign);
						return child.relocateTranscript(from, to, oldRoot);
					},
				} as unknown as AgentSessionHandle,
			});
			const selection = registry.watchTranscriptTarget(source);
			try {
				await manager.moveTo(temp.path(), temp.join("after"));
				const target = path.join(manager.getArtifactsDir()!, path.basename(source));
				if (scenario === "unbound") {
					expect(fallback).toHaveBeenCalledTimes(1);
					expect(await Bun.file(target).text()).toBe(before);
					expect(child.getSessionFile()).toBe(source);
					expect(ref.sessionFile).toBe(source);
					expect(selection.getFile()).toBe(source);
					expect(bus.canSendFromSession(root, ref.id)).toBe(false);
					return;
				}
				child.appendMessage({ role: "user", content: "after refusal", timestamp: 2 });
				if (scenario === "foreign") {
					await expect(child.flush()).rejects.toThrow();
					expect(await Bun.file(source).text()).toBe(foreign);
					expect(bus.canSendFromSession(root, ref.id)).toBe(false);
				} else {
					await child.flush();
					const expected = scenario === "rejected" ? target : source;
					expect(ref.sessionFile).toBe(expected);
					expect(child.getSessionFile()).toBe(expected);
					expect(selection.getFile()).toBe(expected);
					expect((await Bun.file(expected).text()).match(/after refusal/g)).toHaveLength(1);
					expect(bus.canSendFromSession(root, ref.id)).toBe(true);
				}
				if (scenario !== "rejected") {
					expect(await Bun.file(backup).text()).toBe(before);
					if (scenario === "dangling") expect(await fs.readlink(target)).toBe(backup + ".missing");
					else expect(await Bun.file(target).text()).toBe(foreign);
				}
			} finally {
				selection.release();
				await Promise.allSettled([child.close(), manager.close()]);
			}
		},
	);

	it("#1052 keeps a colliding live writer in its owning IRC conversation only", async () => {
		using temp = TempDir.createSync("irc-session-collision-");
		const manager = SessionManager.create(temp.path(), temp.join("before"));
		const { bus, registry, root } = fixture(undefined, manager);
		manager.setAgentRegistry(registry);
		await manager.ensureOnDisk();
		const child = SessionManager.create(temp.path(), manager.getArtifactsDir()!);
		const deliverIrcMessage = vi.fn(async (_message: IrcMessage) => "injected" as const);
		try {
			await child.ensureOnDisk();
			const source = child.getSessionFile()!;
			const slot = temp.join("after", path.basename(manager.getArtifactsDir()!), path.basename(source));
			await Bun.write(slot, "not our transcript");
			const session = {
				sessionManager: child,
				deliverIrcMessage,
				relocateTranscript: child.relocateTranscript.bind(child),
			} as unknown as AgentSessionHandle;
			const ref = registry.register({
				id: "Child",
				kind: "sub",
				displayName: "Child",
				parentId: root.id,
				sessionFile: source,
				session,
			});
			await manager.moveTo(temp.path(), temp.join("after"));
			expect(await Bun.file(slot).text()).toBe("not our transcript");
			expect(ref.sessionFile).toBe(source);
			expect(bus.canSendFromSession(root, ref.id)).toBe(true);
			expect((await bus.group(root.id, { op: "create", group: "crew", members: [ref.id] })).isError).toBeFalsy();
			deliverIrcMessage.mockClear();
			const origin: SessionIrcOrigin = { ...peer, actingId: peer.primaryId, role: "primary" };
			for (const target of [{ peer: ref.id }, { group: "crew" }, { group: "everyone" }]) {
				await bus.receiveSessionMessage(
					root,
					origin,
					{ actingId: peer.primaryId, to: root.id, body: "hi", target },
					() => true,
				);
			}
			expect(deliverIrcMessage.mock.calls.map(([msg]) => msg.group)).toEqual([undefined, "crew", "everyone"]);
			const stranger = registry.register({
				id: "Stranger",
				kind: "sub",
				displayName: "Stranger",
				parentId: root.id,
				sessionFile: source,
				session,
			});
			expect(bus.canSendFromSession(root, stranger.id)).toBe(false);
			const grandchild = SessionManager.create(temp.path(), child.getArtifactsDir()!);
			try {
				await grandchild.ensureOnDisk();
				const nested = registry.register({
					id: "Nested",
					kind: "sub",
					displayName: "Nested",
					parentId: ref.id,
					sessionFile: grandchild.getSessionFile(),
					session: null,
				});
				const handle = { sessionManager: grandchild } as unknown as AgentSessionHandle;
				expect(registry.attachSession(nested.id, handle, grandchild.getSessionFile(), nested)).toBe(true);
				expect(bus.canSendFromSession(root, nested.id)).toBe(true);
			} finally {
				await grandchild.close();
			}
			const original = await Bun.file(source).text();
			const childId = child.getSessionId();
			await Bun.write(source, original.replace(childId, "replacement"));
			await child.setSessionFile(source);
			expect(child.getSessionId()).toBe("replacement");
			expect(bus.canSendFromSession(root, ref.id)).toBe(false);
			await Bun.write(source, original);
			await child.setSessionFile(source);
			expect(bus.canSendFromSession(root, ref.id)).toBe(true);
			const other = vi.spyOn(manager, "getSessionId").mockReturnValue("other-conversation");
			expect(bus.canSendFromSession(root, ref.id)).toBe(false);
			other.mockRestore();
			const replacement = registry.register({
				id: root.id,
				kind: "main",
				displayName: root.id,
				session: root.session,
			});
			expect(bus.canSendFromSession(replacement, ref.id)).toBe(false);
		} finally {
			await Promise.all([child.close(), manager.close()]);
		}
	});

	it("routes direct and everyone IRC to a file-backed child across /move and its later grandchild", async () => {
		using temp = TempDir.createSync("irc-session-move-");
		const rebindReached = Promise.withResolvers<void>();
		const releaseRebind = Promise.withResolvers<void>();
		const manager = SessionManager.create(temp.path(), temp.join("before"));
		const { bus, registry, root, send, list } = fixture(undefined, manager);
		manager.setAgentRegistry(registry);
		const deliverIrcMessage = vi.fn(async (_message: IrcMessage) => "injected" as const);
		try {
			await manager.ensureOnDisk();
			const sessionFile = await persistChildTranscript(manager, "nested");
			let liveFile = sessionFile;
			const child = registry.register({
				id: "Child",
				kind: "sub",
				displayName: "Child",
				parentId: root.id,
				sessionFile,
				session: {
					deliverIrcMessage,
					sessionManager: { getSessionFile: () => liveFile },
					// A worker rebind returns asynchronously after the root path changed.
					relocateTranscript: async (_source: string, destination: string) => {
						rebindReached.resolve();
						await releaseRebind.promise;
						liveFile = destination;
						return true;
					},
				} as unknown as AgentSessionHandle,
			});
			const origin: SessionIrcOrigin = { ...peer, actingId: peer.primaryId, role: "primary" };
			const payload = { actingId: peer.primaryId, to: root.id, body: "Hello" };
			const exercise = async (stage: string, id = "Child", deliver = deliverIrcMessage) => {
				await bus.sendToSession(id, peer.sessionId, stage, { target: { peer: peer.primaryId } });
				expect(send).toHaveBeenLastCalledWith(
					peer.sessionId,
					expect.objectContaining({ actingId: id, body: stage }),
					expect.any(Function),
				);
				deliver.mockClear();
				await bus.receiveSessionMessage(root, origin, { ...payload, target: { peer: id } });
				await bus.receiveSessionMessage(root, origin, { ...payload, target: { group: "everyone" } }, () => true);
				expect(deliver.mock.calls.map(([message]) => message.group)).toEqual([undefined, "everyone"]);
			};
			await exercise("before");
			const rootFile = manager.getSessionFile()!;
			const destination = path.resolve(temp.join("after"), path.basename(rootFile));
			expect(child.ownerSessionFile).toBe(rootFile);

			// Without an active move, an old-tree child of the same conversation stays unauthorized.
			const elsewhere = vi.spyOn(manager, "getSessionFile").mockReturnValue(destination);
			deliverIrcMessage.mockClear();
			await expect(bus.sendToSession("Child", peer.sessionId, "no move")).rejects.toThrow("not authorized");
			expect(await bus.receiveSessionMessage(root, origin, { ...payload, target: { peer: "Child" } })).toMatchObject(
				{ outcome: "failed" },
			);
			expect(deliverIrcMessage).not.toHaveBeenCalled();
			elsewhere.mockRestore();

			const sessionId = manager.getSessionId();
			const newCwd = temp.join("project");
			await fs.mkdir(newCwd);
			const moving = manager.moveTo(newCwd, temp.join("after"));
			try {
				await Promise.race([
					rebindReached.promise,
					moving.then(() => {
						throw new Error("/move finished without repointing the child transcript");
					}),
				]);
				expect(manager.getSessionFile()).toBe(destination);
				expect(child.sessionFile).toBe(sessionFile);
				expect(registry.isTranscriptMoveActive(rootFile)).toBe(true);
				await exercise("worker rebind");
			} finally {
				releaseRebind.resolve();
				await moving;
			}
			expect(registry.isTranscriptMoveActive(rootFile)).toBe(false);
			expect(manager.getSessionId()).toBe(sessionId);
			expect(await Bun.file(sessionFile).exists()).toBe(false);
			const movedChild = path.join(manager.getArtifactsDir()!, "nested", path.basename(sessionFile));
			expect(child.sessionFile).toBe(movedChild);
			expect(await Bun.file(movedChild).exists()).toBe(true);
			bus.setSessionTransport(root, { send, list });
			await exercise("after");

			const grandchild = SessionManager.create(temp.path(), movedChild.slice(0, -".jsonl".length));
			try {
				await grandchild.ensureOnDisk();
				const deliver = vi.fn(async (_message: IrcMessage) => "injected" as const);
				registry.register({
					id: "Grandchild",
					kind: "sub",
					displayName: "Grandchild",
					parentId: "Child",
					sessionFile: grandchild.getSessionFile(),
					session: { deliverIrcMessage: deliver } as unknown as AgentSessionHandle,
				});
				await exercise("spawned after move", "Grandchild", deliver);
			} finally {
				await grandchild.close();
			}
		} finally {
			await manager.close();
		}
	});

	it("rejects an old transcript registered after /new despite its current registration owner", async () => {
		using temp = TempDir.createSync("irc-session-new-");
		const manager = SessionManager.create(temp.path(), temp.path());
		const { bus, registry, root, send, list } = fixture(undefined, manager);
		try {
			await manager.ensureOnDisk();
			const sessionFile = await persistChildTranscript(manager, "old");
			await manager.newSession({ drop: true });
			await manager.ensureOnDisk();
			bus.setSessionTransport(root, { send, list });
			const deliverIrcMessage = vi.fn(async () => "injected" as const);
			const stale = registry.register({
				id: "Child",
				kind: "sub",
				displayName: "Child",
				parentId: root.id,
				sessionFile,
				session: { deliverIrcMessage } as unknown as AgentSessionHandle,
			});
			expect(stale.ownerSessionId).toBe(manager.getSessionId());
			await expect(bus.sendToSession(stale.id, peer.sessionId, "Stale")).rejects.toThrow("not authorized");
			const origin: SessionIrcOrigin = { ...peer, actingId: peer.primaryId, role: "primary" };
			const payload = { actingId: peer.primaryId, to: root.id, body: "Hello" };
			expect(
				await bus.receiveSessionMessage(root, origin, { ...payload, target: { peer: stale.id } }),
			).toMatchObject({ outcome: "failed" });
			expect(
				await bus.receiveSessionMessage(root, origin, { ...payload, target: { group: "everyone" } }, () => true),
			).toMatchObject({ outcome: "woken" });
			expect(deliverIrcMessage).not.toHaveBeenCalled();
		} finally {
			await manager.close();
		}
	});

	it("delivers an attested inbound actor to the exact receiving root, without settling a local reply wait", async () => {
		const { bus, deliver, root, registry } = fixture();
		const local = vi.fn(async () => "injected" as const);
		registry.register({
			id: "Scout",
			kind: "sub",
			displayName: "Scout",
			parentId: root.id,
			session: { deliverIrcMessage: local } as unknown as AgentSessionHandle,
		});
		await bus.send({ from: root.id, to: "Scout", body: "Local question" });
		const controller = new AbortController();
		const waiting = bus.wait(root.id, { from: "Scout" }, 0, controller.signal).catch(() => null);
		try {
			const origin: SessionIrcOrigin = { ...peer, actingId: "Scout", role: "agent" };
			const payload = { actingId: "not-the-origin", to: root.id, body: "Remote Scout's findings" };
			expect(await bus.receiveSessionMessage(root, origin, payload)).toEqual({ to: root.id, outcome: "woken" });
			const inbound = bus.historyForRoot(root).at(-1)?.message;
			expect(inbound).toMatchObject({
				from: "Scout",
				to: root.id,
				body: payload.body,
				remote: { ...peer, actingId: "Scout", direction: "inbound", role: "agent" },
			});
			expect(deliver).toHaveBeenCalledTimes(1);
			expect(deliver).toHaveBeenCalledWith(inbound);
			expect(bus.unansweredSends(root.id, 0)).toEqual([expect.objectContaining({ to: "Scout" })]);
			await bus.send({ from: "Scout", to: root.id, body: "Local answer" });
			expect((await waiting)?.body).toBe("Local answer");
		} finally {
			controller.abort();
		}
	});

	it("allows a live subagent to speak as itself but not an operator or another root", async () => {
		const { bus, registry, root, send } = fixture();
		for (const [id, kind, parentId] of [
			["Child", "sub", root.id],
			["Advisor", "advisor", root.id],
			["OtherRoot", "main", undefined],
		] as const) {
			registry.register({ id, kind, parentId, displayName: id, session: root.session });
		}
		registry.register({
			id: "Operator",
			kind: "operator",
			parentId: root.id,
			displayName: "Operator",
			session: null,
		});
		await expect(bus.sendToSession("Operator", peer.sessionId, "No operator route")).rejects.toThrow(
			"not authorized",
		);
		await expect(bus.sendToSession("Advisor", peer.sessionId, "Not an active subagent")).rejects.toThrow(
			"not authorized",
		);
		await expect(bus.sendToSession("OtherRoot", peer.sessionId, "Other tree")).rejects.toThrow("not enabled");
		await bus.sendToSession("Child", peer.sessionId, "Child report");
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith(
			peer.sessionId,
			expect.objectContaining({ actingId: "Child" }),
			expect.any(Function),
		);
	});

	it("does not send if the root's route closes during peer lookup", async () => {
		const { bus, list, root, send } = fixture();
		const deferred = Promise.withResolvers<(typeof peer)[]>();
		list.mockImplementationOnce(() => deferred.promise);
		const request = bus.sendToSession(root.id, peer.sessionId, "Do not send");
		bus.setSessionTransport(root, null);
		deferred.resolve([peer]);
		await expect(request).rejects.toThrow("changed before delivery");
		expect(send).not.toHaveBeenCalled();
	});

	it("fences a transport hand-off if the exact sender detaches after peer lookup", async () => {
		const { bus, registry, root, send } = fixture();
		const child = registry.register({
			id: "Child",
			kind: "sub",
			displayName: "Child",
			parentId: root.id,
			session: root.session,
		});
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		send.mockImplementationOnce(async (_id, payload, isSenderCurrent) => {
			entered.resolve();
			await proceed.promise;
			return isSenderCurrent?.()
				? { to: payload.to, outcome: "woken" }
				: { to: payload.to, outcome: "failed", error: "Sender detached" };
		});
		const request = bus.sendToSession(child.id, peer.sessionId, "Do not send from a detached child");
		await entered.promise;
		try {
			registry.detachSession(child.id, child);
		} finally {
			proceed.resolve();
		}
		await expect(request).rejects.toThrow("Sender detached");
	});

	it("records remote progress from a primary without waking the idle recipient", async () => {
		const agent = new Agent({ initialState: { systemPrompt: [], messages: [], tools: [] } });
		const sessionManager = SessionManager.inMemory("/tmp");
		const wakeForIrc = vi.fn();
		const bridge = new IrcBridge({
			agent,
			sessionManager,
			isDisposed: () => false,
			isStreaming: () => false,
			planModeEnabled: () => false,
			emitSessionEvent: async () => {},
			wakeForIrc,
		});
		const { bus, root } = fixture(message => bridge.deliver(message));
		const origin: SessionIrcOrigin = { ...peer, actingId: peer.primaryId, role: "primary" };
		const payload = { actingId: peer.primaryId, to: root.id, body: "Still investigating", progress: true };
		const remote = { ...origin, direction: "inbound" };
		expect(await bus.receiveSessionMessage(root, origin, payload)).toEqual({ to: root.id, outcome: "injected" });
		expect(wakeForIrc).not.toHaveBeenCalled();
		expect(bus.historyForRoot(root)).toEqual([
			expect.objectContaining({
				outcome: "injected",
				message: expect.objectContaining({ body: payload.body, progress: true, noWake: true, remote }),
			}),
		]);
		expect(agent.state.messages).toEqual([
			expect.objectContaining({
				role: "custom",
				attribution: "agent",
				details: expect.objectContaining({ remote }),
			}),
		]);
		await bus.receiveSessionMessage(
			root,
			{ ...origin, actingId: "Scout", role: "agent" },
			{
				actingId: "Scout",
				to: root.id,
				body: "Can you check this?",
			},
		);
		expect(wakeForIrc).toHaveBeenCalledWith([
			expect.objectContaining({ content: expect.stringContaining(`session: "${peer.sessionId}", to: "Scout"`) }),
		]);
	});

	it("reports recipient rejection, records failure, and rejects traffic after the root changes conversations", async () => {
		const { bus, deliver, root, send, sessionManager, tool } = fixture();
		send.mockResolvedValueOnce({ to: "Main", outcome: "failed", error: "Rejected by receiver" });
		const result = await tool.execute("send", { op: "send", session: peer.sessionId, message: "Not delivered" });
		expect(result.isError).toBe(true);
		expect(result.details?.receipts).toEqual([
			{ to: peer.sessionId, outcome: "failed", error: "Rejected by receiver" },
		]);
		expect(bus.historyForRoot(root)).toEqual([
			expect.objectContaining({ outcome: "failed", error: "Rejected by receiver" }),
		]);
		await sessionManager.newSession({ drop: true });
		const origin: SessionIrcOrigin = { ...peer, actingId: "Main", role: "primary" };
		const receipt = await bus.receiveSessionMessage(root, origin, {
			actingId: "Main",
			to: root.id,
			body: "Stale DM",
		});
		expect(receipt.outcome).toBe("failed");
		expect(await tool.execute("discover", { op: "sessions" })).toMatchObject({ isError: true });
		expect(bus.historyForRoot(root)).toEqual([]);
		expect(deliver).not.toHaveBeenCalled();
	});
});
