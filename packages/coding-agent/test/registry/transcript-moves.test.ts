import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";

it.skipIf(process.platform === "win32")("captures a selected FIFO without waiting for a writer", () => {
	using directory = TempDir.createSync("transcript-selection-");
	const fifo = path.resolve(directory.join("selected.jsonl"));
	expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
	// Exercise the real FIFO open without racing a subprocess's module load.
	// Stop a blocking regression before it enters the kernel. The header
	// reader catches open errors, so assert the observed mode outside it.
	const open = fs.openSync;
	const nonblocking: boolean[] = [];
	const probe = spyOn(fs, "openSync").mockImplementation((file, flags, mode) => {
		if (file === fifo) {
			const safe = typeof flags === "number" && (flags & fs.constants.O_NONBLOCK) !== 0;
			nonblocking.push(safe);
			if (!safe) throw new Error("Refusing a blocking FIFO open");
		}
		return open(file, flags, mode);
	});
	try {
		const selection = new AgentRegistry().watchTranscriptTarget(fifo, true);
		selection.release();
		expect(nonblocking).toEqual([true]);
		expect(selection.existed).toBe(true);
	} finally {
		probe.mockRestore();
	}
});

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
	const captured = registry.watchTranscriptTarget(after);
	registry.rebaseSessionFiles(destination, source, [[after, before]]);
	expect(registry.resolveSubagentParent("Child", after)).toBe(before);
	expect(registry.resolveSubagentParent("Child", before)).toBe(before);
	captured.release();
	expect(registry.resolveSubagentParent("Child", after)).toBe(after);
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
