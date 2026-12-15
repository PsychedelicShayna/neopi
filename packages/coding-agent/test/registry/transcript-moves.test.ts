import { expect, it } from "bun:test";
import * as path from "node:path";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";

it("follows exact committed transcript moves, including an inverse move", async () => {
	const registry = new AgentRegistry();
	const source = path.resolve("a/root.jsonl");
	const destination = path.resolve("b/root.jsonl");
	const before = path.resolve("a/root/child.jsonl");
	const after = path.resolve("b/root/child.jsonl");
	const unrelated = path.resolve("c/root/child.jsonl");
	const finish = await registry.beginTranscriptMove(source);
	const pending = registry.reserveSubagentTranscript("Child", before);
	expect(pending).toBeInstanceOf(Promise);
	registry.rebaseSessionFiles(source, destination, [[before, after]]);
	finish();
	const reservation = await pending;
	reservation.release();
	expect(reservation.parentFile).toBe(after);
	expect(registry.resolveSubagentParent("Child", unrelated)).toBe(unrelated);
	expect(registry.resolveSubagentParent("Child", path.resolve("a/root/unrecorded.jsonl"))).toBe(
		path.resolve("a/root/unrecorded.jsonl"),
	);
	registry.rebaseSessionFiles(destination, source, [[after, before]]);
	expect(registry.resolveSubagentParent("Child", after)).toBe(before);
	expect(registry.resolveSubagentParent("Child", before)).toBe(before);
});

it("does not apply an earlier move to a live parent that reopened the source path", () => {
	const registry = new AgentRegistry();
	const source = path.resolve("a/root.jsonl");
	const destination = path.resolve("b/root.jsonl");
	registry.rebaseSessionFiles(source, destination, []);
	registry.register({
		id: "Parent",
		kind: "main",
		displayName: "Parent",
		sessionFile: destination,
		session: { sessionManager: { getSessionFile: () => source } } as AgentSessionHandle,
	});
	expect(registry.resolveSubagentParent("Parent", source)).toBe(source);
});
