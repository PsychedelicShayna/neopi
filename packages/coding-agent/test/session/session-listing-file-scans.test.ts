import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import {
	findSessionContinuation,
	listSessions,
	listSessionsForPicker,
	resolveResumableSession,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

/**
 * Listing, resume and continuation scans that read session files directly on
 * FileSessionStorage: the gap probe, picker cache verification, the resume
 * resolver's partial scan, and the chunked entry/activity scans.
 */

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir: TempDir | undefined;

beforeEach(() => {
	agentDir = TempDir.createSync("@omp-listing-file-scans-agent-");
	setAgentDir(agentDir.join("agent"));
});

afterEach(() => {
	// Windows cannot delete the open history.db.
	closeSessionIndex();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	__resetDirsFromEnvForTests();
	agentDir?.removeSync();
	agentDir = undefined;
});

const lines = (...records: unknown[]): string =>
	records.map(record => (typeof record === "string" ? record : JSON.stringify(record))).join("\n") + "\n";

const header = (id: string, extra: Record<string, unknown> = {}) => ({
	type: "session",
	version: 3,
	id,
	cwd: "/proj",
	timestamp: "2026-01-01T00:00:00.000Z",
	...extra,
});
const recall = (size: number) => ({ type: "custom", customType: "memory_recall", data: "r".repeat(size) });
const message = (id: string, role: string, content: string, timestamp = "2026-01-01T00:01:00.000Z") => ({
	type: "message",
	id,
	parentId: null,
	timestamp,
	message: { role, content },
});

describe("gap probe on FileSessionStorage", () => {
	it("recovers prompts behind a large entry with the prefix window's preview rules", async () => {
		using dir = TempDir.createSync("@omp-listing-probe-");
		const spacedPrompt = JSON.stringify(message("u1", "user", "spaced prompt")).replace('"role":', '"role" :');
		await Bun.write(
			dir.join("after-skill-reply.jsonl"),
			lines(
				header("after-skill-reply"),
				{ type: "custom_message", customType: "skill-prompt", content: "/skill:docs", display: false },
				message("a1", "assistant", "done"),
				recall(8_000),
				message("u1", "user", "Now update the changelog"),
			),
		);
		await Bun.write(
			dir.join("long-prompt.jsonl"),
			lines(header("long-prompt"), recall(5_000), message("u1", "user", "p".repeat(8_192))),
		);
		await Bun.write(dir.join("spaced-role.jsonl"), lines(header("spaced-role"), recall(8_000), spacedPrompt));
		await Bun.write(
			dir.join("past-probe.jsonl"),
			lines(header("past-probe"), recall(40_000), message("u1", "user", "far prompt")),
		);

		const byId = new Map((await listSessions(dir.path(), new FileSessionStorage())).map(s => [s.id, s]));

		expect(byId.get("after-skill-reply")?.firstMessage).toBe("Now update the changelog");
		// The recovered prompt leads the search text, ahead of the reply the prefix held.
		expect(byId.get("after-skill-reply")?.allMessagesText).toBe("Now update the changelog done");
		expect(byId.get("long-prompt")?.firstMessage).toBe("p".repeat(4096));
		expect(byId.get("spaced-role")?.firstMessage).toBe("spaced prompt");
		expect(byId.get("past-probe")?.firstMessage).toBe("far prompt");
	});
});

describe("picker scan cache on FileSessionStorage", () => {
	async function probedSession(dir: TempDir): Promise<string> {
		const file = dir.join("2026-01-01T00-00-00-000Z_probed.jsonl");
		await Bun.write(
			file,
			lines(header("probed", { title: "Readable header" }), recall(8_000), message("u1", "user", "probed prompt")),
		);
		// Prime the shared cache with a probe-backed result.
		const primed = await listSessions(dir.path(), new FileSessionStorage());
		expect(primed.map(s => s.firstMessage)).toEqual(["probed prompt"]);
		return file;
	}

	it("shows the replacement transcript when its size and mtime match a cached file", async () => {
		using dir = TempDir.createSync("@omp-listing-picker-cache-");
		const file = dir.join("session.jsonl");
		const time = new Date("2026-01-01T01:00:00Z");
		await Bun.write(file, lines(header("old"), message("u1", "user", "old prompt")));
		await fs.promises.utimes(file, time, time);
		const storage = new FileSessionStorage();
		expect((await listSessions(dir.path(), storage)).map(s => s.id)).toEqual(["old"]);

		await Bun.write(`${file}.replacement`, lines(header("new"), message("u1", "user", "new prompt")));
		await fs.promises.utimes(`${file}.replacement`, time, time);
		await fs.promises.rename(`${file}.replacement`, file);
		const complete = await (await listSessionsForPicker(dir.path(), storage, new Set())).complete;

		expect(complete.sessions.map(s => [s.id, s.firstMessage])).toEqual([["new", "new prompt"]]);
	});

	it("rescans a probe-backed hit when the storage reads its own lines, and reports their failure", async () => {
		using dir = TempDir.createSync("@omp-listing-picker-cache-");
		const file = await probedSession(dir);
		const storage = new FileSessionStorage();
		spyOn(storage, "scanLines").mockRejectedValue(
			Object.assign(new Error("EIO: could not read transcript gap"), { code: "EIO" }),
		);

		const listing = await listSessionsForPicker(dir.path(), storage, new Set());
		const complete = await listing.complete;

		expect(complete.sessions.map(s => [s.path, s.title])).toEqual([[file, "Readable header"]]);
		expect(complete.readError).toContain("EIO: could not read transcript gap");
	});

	it("keeps the readable header when a probe-backed hit's wider window no longer reads", async () => {
		using dir = TempDir.createSync("@omp-listing-picker-cache-");
		const file = await probedSession(dir);
		const storage = new FileSessionStorage();
		const read = storage.readTextSlices.bind(storage);
		spyOn(storage, "readTextSlices").mockImplementation((target, head, tail) =>
			head > 4096
				? Promise.reject(Object.assign(new Error("EIO: wide read"), { code: "EIO" }))
				: read(target, head, tail),
		);

		const complete = await (await listSessionsForPicker(dir.path(), storage, new Set())).complete;

		expect(complete.sessions.map(s => [s.path, s.title, s.firstMessage])).toEqual([
			[file, "Readable header", "probed prompt"],
		]);
		expect(complete.readError).toBeUndefined();
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a cached transcript that stopped reading without changing its stat identity",
		async () => {
			using dir = TempDir.createSync("@omp-listing-picker-cache-");
			const file = await probedSession(dir);
			fs.chmodSync(file, 0o000);
			try {
				const complete = await (
					await listSessionsForPicker(dir.path(), new FileSessionStorage(), new Set())
				).complete;

				expect(complete.sessions).toEqual([]);
				expect(complete.readError).toContain("EACCES");
			} finally {
				fs.chmodSync(file, 0o644);
			}
		},
	);
});

describe("resolveResumableSession partial scan", () => {
	const setModified = (file: string, iso: string) => {
		const time = new Date(iso);
		fs.utimesSync(file, time, time);
	};

	it("prefers a newer header-id match over an older file-name match", async () => {
		using dir = TempDir.createSync("@omp-listing-resume-");
		const named = dir.join("2026-01-01T00-00-00-000Z_abc1.jsonl");
		const current = dir.join("current.jsonl");
		await Bun.write(named, lines(header("abc1"), message("u1", "user", "named")));
		await Bun.write(current, lines(header("abc2"), message("u1", "user", "current")));
		setModified(named, "2026-01-01T00:00:00.000Z");
		setModified(current, "2026-01-02T00:00:00.000Z");

		const match = await resolveResumableSession("abc", "/proj", dir.path(), new FileSessionStorage());

		expect(match?.session.path).toBe(current);
		expect(match?.session.status).toBe("pending");
	});

	it("finds an older file-name match behind newer unrelated sessions", async () => {
		using dir = TempDir.createSync("@omp-listing-resume-");
		const named = dir.join("2026-01-01T00-00-00-000Z_old1.jsonl");
		await Bun.write(named, lines(header("old1"), message("u1", "user", "old")));
		setModified(named, "2026-01-01T00:00:00.000Z");
		for (const id of ["new1", "new2"]) {
			const file = dir.join(`2026-01-03T00-00-00-000Z_${id}.jsonl`);
			await Bun.write(file, lines(header(id), message("u1", "user", id)));
			setModified(file, "2026-01-03T00:00:00.000Z");
		}

		const match = await resolveResumableSession("old", "/proj", dir.path(), new FileSessionStorage());

		expect(match?.session.path).toBe(named);
	});

	it("falls back to an older header match if the newest filename match disappears after its probe", async () => {
		using dir = TempDir.createSync("@omp-listing-resume-");
		const older = dir.join("older.jsonl");
		const newest = dir.join("2026-01-02T00-00-00-000Z_abc2.jsonl");
		await Bun.write(older, lines(header("abc1"), message("u1", "user", "older")));
		await Bun.write(newest, lines(header("abc2"), message("u1", "user", "newest")));
		setModified(older, "2026-01-01T00:00:00.000Z");
		setModified(newest, "2026-01-02T00:00:00.000Z");
		const storage = new FileSessionStorage();
		const read = storage.readTextSlices.bind(storage);
		spyOn(storage, "readTextSlices").mockImplementation(async (file, head, tail) => {
			const slices = await read(file, head, tail);
			if (file === newest) await fs.promises.unlink(file);
			return slices;
		});

		const match = await resolveResumableSession("abc", "/proj", dir.path(), storage);

		expect(match?.session.path).toBe(older);
	});

	it("promotes an orphaned backup before matching", async () => {
		using dir = TempDir.createSync("@omp-listing-resume-");
		const primary = dir.join("2026-01-01T00-00-00-000Z_bak1.jsonl");
		await Bun.write(`${primary}.123.bak`, lines(header("bak1"), message("u1", "user", "recovered")));

		const match = await resolveResumableSession("bak1", "/proj", dir.path(), new FileSessionStorage());

		expect(match?.session.path).toBe(primary);
	});
});

describe("continuation scans on FileSessionStorage", () => {
	const copiedTurn = message("m1", "user", "original turn");
	const nextTurn = (content = "went on") => message("m2", "user", content, "2026-01-02T00:01:00.000Z");

	/** An original session and a later continuation of it whose body is `body`. */
	async function continuationFixture(dir: TempDir, body: unknown[]): Promise<{ original: string; next: string }> {
		const original = dir.join("2026-01-01T00-00-00-000Z_orig.jsonl");
		const next = dir.join("2026-01-02T00-00-00-000Z_next.jsonl");
		await Bun.write(original, lines(header("orig"), copiedTurn));
		await Bun.write(
			next,
			lines(header("next", { continuationOf: "orig", timestamp: "2026-01-02T00:00:00.000Z" }), ...body),
		);
		return { original, next };
	}

	it.each([
		["an indented copy of the newest turn", [`  ${JSON.stringify(copiedTurn)}`, nextTurn()]],
		[
			"an escaped spelling of the newest turn's id",
			[JSON.stringify(copiedTurn).replace('"id":"m1"', '"id":"\\u006d1"'), nextTurn()],
		],
		[
			"records larger than every read chunk",
			[
				{ type: "custom", customType: "filler", data: "x".repeat(3_000_000) },
				copiedTurn,
				nextTurn("y".repeat(2_000_000)),
			],
		],
	])("follows a continuation holding %s", async (_name, body) => {
		using dir = TempDir.createSync("@omp-listing-continuation-");
		const { original, next } = await continuationFixture(dir, body);

		const continuation = await findSessionContinuation(original, new FileSessionStorage());

		expect(continuation?.session.path).toBe(next);
	});

	it("does not take a line inside a multi-line record for the newest turn", async () => {
		using dir = TempDir.createSync("@omp-listing-continuation-");
		const pretty = `{"type":"custom","customType":"pasted","id":"c1","data":[\n${JSON.stringify({ id: "m1", type: "message" })}\n]}`;
		const { original } = await continuationFixture(dir, [pretty, nextTurn()]);

		expect(await findSessionContinuation(original, new FileSessionStorage())).toBeUndefined();
	});
});
