import { beforeEach, describe, expect, it } from "bun:test";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

const A = "/sessions/a/root.jsonl";
const B = "/sessions/b/root.jsonl";
const C = "/sessions/c/root.jsonl";
const childOf = (root: string, id: string) => `${root.slice(0, -".jsonl".length)}/${id}.jsonl`;

describe("subagent transcript reservations across /move", () => {
	let registry: AgentRegistry;

	beforeEach(() => {
		registry = new AgentRegistry();
	});

	function register(id: string, sessionFile: string) {
		return registry.register({ id, displayName: "task", kind: "sub", session: null, sessionFile, status: "idle" });
	}

	async function move(source: string, destination: string) {
		const end = await registry.beginTranscriptMove(source, destination);
		try {
			registry.rebaseSessionFiles(source, destination);
		} finally {
			end();
		}
	}

	async function reserved(id: string, file: string) {
		const reservation = await registry.reserveSubagentTranscript(id, file);
		reservation.release();
		return reservation.parentFile;
	}

	it("keeps an exact spawn path when the parent's transcript shares its basename but never moved", async () => {
		register("Parent", B);
		expect(await reserved("Parent", A)).toBe(A);
	});

	it("keeps a spawn in its own conversation after the parent switched to another one", async () => {
		register("Parent", A);
		registry.attachSession("Parent", {} as never, "/sessions/a/replacement.jsonl");
		expect(await reserved("Parent", A)).toBe(A);
	});

	it("relocates nothing for a move that never committed", async () => {
		register("Parent", A);
		register("Child", childOf(A, "Child"));
		const end = await registry.beginTranscriptMove(A, B);
		end();
		expect(await reserved("Parent", A)).toBe(A);
		expect(await reserved("Child", childOf(A, "Child"))).toBe(childOf(A, "Child"));
	});

	it("follows chained and inverse committed moves of exact transcripts", async () => {
		register("Parent", A);
		register("Child", childOf(A, "Child"));

		await move(A, B);
		expect(await reserved("Parent", A)).toBe(B);
		expect(await reserved("Child", childOf(A, "Child"))).toBe(childOf(B, "Child"));

		await move(B, C);
		expect(await reserved("Parent", A)).toBe(C);
		expect(await reserved("Parent", B)).toBe(C);
		expect(await reserved("Child", childOf(A, "Child"))).toBe(childOf(C, "Child"));

		await move(C, A);
		for (const file of [A, B, C]) expect(await reserved("Parent", file)).toBe(A);
		expect(await reserved("Child", childOf(B, "Child"))).toBe(childOf(A, "Child"));
	});

	it("does not replay a move onto a transcript it never recorded", async () => {
		register("Parent", A);
		await move(A, B);
		const unrecorded = childOf(A, "Later");
		expect(await reserved("Later", unrecorded)).toBe(unrecorded);
	});

	it("records a transcript that left the registry between the barrier and the commit", async () => {
		register("Parent", A);
		const oneShot = register("OneShot", childOf(A, "OneShot"));
		const end = await registry.beginTranscriptMove(A, B);
		registry.unregister("OneShot", oneShot);
		registry.rebaseSessionFiles(A, B);
		end();
		expect(await reserved("OneShot", childOf(A, "OneShot"))).toBe(childOf(B, "OneShot"));
	});

	it("records a transcript stranded at its destination by a rolled-back move", async () => {
		register("Parent", A);
		register("Child", childOf(A, "Child"));
		const end = await registry.beginTranscriptMove(A, B);
		registry.rebaseSessionFiles(childOf(A, "Child"), childOf(B, "Child"), true);
		end();
		expect(await reserved("Parent", A)).toBe(A);
		expect(await reserved("Child", childOf(A, "Child"))).toBe(childOf(B, "Child"));
	});

	it("holds a reservation during an in-flight move and resolves it to the committed destination", async () => {
		register("Parent", A);
		const end = await registry.beginTranscriptMove(A, B);
		const pending = registry.reserveSubagentTranscript("Parent", A);
		expect(pending).toBeInstanceOf(Promise);
		registry.rebaseSessionFiles(A, B);
		end();
		const reservation = await pending;
		reservation.release();
		expect(reservation.parentFile).toBe(B);
	});

	it("does not apply a move record to a new conversation reopened at the vacated path", async () => {
		register("Parent", A);
		await move(A, B);
		expect(await reserved("Parent", A)).toBe(B);
		registry.unregister("Parent");
		// A different conversation now writes A; its children belong under A.
		register("Fresh", A);
		expect(await reserved("Fresh", A)).toBe(A);
		expect(registry.resolveSubagentParent("Fresh", A)).toBe(A);
	});
});
