import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AdvisorTranscriptRecorder } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { placementGatePath, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileLock } from "@oh-my-pi/pi-natives";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { stripOuterDoubleQuotes } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { getConfigRootDir, setAgentDir, spillFileName } from "@oh-my-pi/pi-utils";

// -- helpers ----------------------------------------------------------------

import { makeAssistantMessage } from "./helpers";

function getHeader(entries: unknown[]): SessionHeader | undefined {
	return entries.find(
		(e): e is SessionHeader => typeof e === "object" && e !== null && "type" in e && (e as any).type === "session",
	) as SessionHeader | undefined;
}

/** Where spill `id` lives under a session's artifacts dir: its `local://` root. */
function spillPath(artifactsDir: string, id: string): string {
	return path.join(artifactsDir, "local", spillFileName(id));
}

function hasAssistantEntry(entries: unknown[]): boolean {
	return entries.some(
		e =>
			typeof e === "object" &&
			e !== null &&
			"type" in e &&
			(e as any).type === "message" &&
			"message" in e &&
			(e as any).message?.role === "assistant",
	);
}

// -- stripOuterDoubleQuotes tests -------------------------------------------

describe("stripOuterDoubleQuotes", () => {
	it("strips matching double quotes", () => {
		expect(stripOuterDoubleQuotes('"C:\\Users\\test"')).toBe("C:\\Users\\test");
	});
	it("does not strip mismatched quotes", () => {
		expect(stripOuterDoubleQuotes('"mismatched')).toBe('"mismatched');
	});
	it("does not strip single quotes", () => {
		expect(stripOuterDoubleQuotes("'foo'")).toBe("'foo'");
	});
	it("does not strip a lone double quote", () => {
		expect(stripOuterDoubleQuotes('"')).toBe('"');
	});
	it("strips empty quoted string to empty", () => {
		expect(stripOuterDoubleQuotes('""')).toBe("");
	});
});

// -- moveTo() tests ---------------------------------------------------------

describe("SessionManager.moveTo", () => {
	let testAgentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

	beforeEach(async () => {
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-test-"));
		setAgentDir(testAgentDir);
		cwdA = path.join(testAgentDir, "cwd-a");
		cwdB = path.join(testAgentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
	});

	afterEach(async () => {
		// Title changes open history.db under testAgentDir; Windows cannot delete an open file.
		closeSessionIndex();
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(fallbackAgentDir);
			delete process.env.PI_CODING_AGENT_DIR;
		}
		await fsp.rm(testAgentDir, { recursive: true, force: true });
	});

	it("moves session file and updates header cwd (baseline)", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		const oldFile = session.getSessionFile()!;
		expect(fs.existsSync(oldFile)).toBe(true);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		expect(fs.existsSync(oldFile)).toBe(false);

		const newFile = session.getSessionFile()!;
		expect(fs.existsSync(newFile)).toBe(true);

		// Reload and verify content
		const entries = await loadEntriesFromFile(newFile);
		const header = getHeader(entries);
		expect(header?.cwd).toBe(path.resolve(cwdB));
		expect(header?.previousSessionFiles).toEqual([path.resolve(oldFile)]);
		expect(hasAssistantEntry(entries)).toBe(true);
	});

	it("moves a custom session and artifacts when rename crosses devices", async () => {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "custom"));
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		const oldArtifacts = oldFile.slice(0, -6);
		await fsp.mkdir(path.join(oldArtifacts, "child"), { recursive: true });
		await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
		await Bun.write(path.join(oldArtifacts, "child", "2.md"), "nested output");
		const rename = fs.promises.rename.bind(fs.promises);
		const link = fs.promises.link.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() === oldFile || from.toString().startsWith(oldArtifacts)) {
				throw Object.assign(new Error("cross-device move"), { code: "EXDEV" });
			}
			return rename(from, to);
		});
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			if (from.toString().startsWith(oldArtifacts)) {
				throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
			}
			return link(from, to);
		});
		try {
			await session.moveTo(cwdB);
		} finally {
			renameSpy.mockRestore();
			linkSpy.mockRestore();
		}
		const newFile = session.getSessionFile()!;
		expect(fs.existsSync(oldFile)).toBe(false);
		expect(fs.existsSync(oldArtifacts)).toBe(false);
		expect(getHeader(await loadEntriesFromFile(newFile))?.cwd).toBe(cwdB);
		expect(await Bun.file(spillPath(newFile.slice(0, -6), "1")).text()).toBe("saved output");
		expect(await Bun.file(path.join(newFile.slice(0, -6), "child", "2.md")).text()).toBe("nested output");
		await session.close();
	});

	it("retains the source when cross-device publication finds an occupied destination", async () => {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "custom"));
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		const destinationDir = path.join(testAgentDir, "occupied");
		await fsp.mkdir(destinationDir);
		const destination = path.join(destinationDir, path.basename(oldFile));
		await Bun.write(destination, "another session");
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() === oldFile) throw Object.assign(new Error("cross-device move"), { code: "EXDEV" });
			return rename(from, to);
		});
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow();
		} finally {
			renameSpy.mockRestore();
		}
		expect(session.getSessionFile()).toBe(oldFile);
		expect(getHeader(await loadEntriesFromFile(oldFile))?.cwd).toBe(cwdA);
		expect(await Bun.file(destination).text()).toBe("another session");
		expect(await fsp.readdir(destinationDir)).toEqual([path.basename(oldFile)]);
		await session.close();
	});

	it("includes completed appends made while a cross-device copy is staged", async () => {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "custom"));
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		const rename = fs.promises.rename.bind(fs.promises);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		let appended = false;
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() === oldFile) throw Object.assign(new Error("cross-device move"), { code: "EXDEV" });
			return rename(from, to);
		});
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, flags) => {
			await copyFile(from, to, flags);
			if (from.toString() === oldFile && !appended) {
				appended = true;
				session.appendMessage({ role: "user", content: "during staged copy", timestamp: 2 });
			}
		});
		try {
			await session.moveTo(cwdB);
		} finally {
			renameSpy.mockRestore();
			copySpy.mockRestore();
		}
		const entries = await loadEntriesFromFile(session.getSessionFile()!);
		expect(
			entries.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "during staged copy",
			),
		).toBe(true);
		expect(fs.existsSync(oldFile)).toBe(false);
		await session.close();
	});

	it("rolls a cross-device session back when its artifacts cannot be relocated", async () => {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "custom"));
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		const oldArtifacts = oldFile.slice(0, -6);
		await fsp.mkdir(oldArtifacts);
		await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationFile = path.join(destinationDir, path.basename(oldFile));
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() === oldFile || from.toString() === destinationFile) {
				throw Object.assign(new Error("cross-device move"), { code: "EXDEV" });
			}
			if (from.toString() === oldArtifacts) {
				throw Object.assign(new Error("artifact move denied"), { code: "EACCES" });
			}
			return rename(from, to);
		});
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("artifact move denied");
		} finally {
			renameSpy.mockRestore();
		}
		expect(session.getSessionFile()).toBe(oldFile);
		expect(getHeader(await loadEntriesFromFile(oldFile))?.cwd).toBe(cwdA);
		expect(await Bun.file(spillPath(oldArtifacts, "1")).text()).toBe("saved output");
		expect(await fsp.readdir(destinationDir)).toEqual([]);
		await session.close();
	});

	it("retains the source when cross-device source cleanup fails", async () => {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "custom"));
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		const destinationDir = path.join(testAgentDir, "destination");
		const rename = fs.promises.rename.bind(fs.promises);
		const unlink = fs.unlinkSync.bind(fs);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() === oldFile) throw Object.assign(new Error("cross-device move"), { code: "EXDEV" });
			return rename(from, to);
		});
		const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (file.toString() === oldFile) throw Object.assign(new Error("source removal denied"), { code: "EACCES" });
			return unlink(file);
		});
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("source removal denied");
		} finally {
			renameSpy.mockRestore();
			unlinkSpy.mockRestore();
		}
		expect(session.getSessionFile()).toBe(oldFile);
		expect(getHeader(await loadEntriesFromFile(oldFile))?.cwd).toBe(cwdA);
		expect(await fsp.readdir(destinationDir)).toEqual([]);
		await session.close();
	});

	it("persists the captured header and workspace roots after a rollback relocation", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.addWorkspaceDirectory(cwdB);
		await session.flush();
		const originalFile = session.getSessionFile()!;
		const snapshot = session.captureState();

		// Move to a target that is also an additional workspace root: moveTo
		// filters it from #additionalDirectories in the rewritten header.
		await session.moveTo(cwdB);
		await session.rollbackMove(snapshot);

		// Reopen the restored source file: disk must carry the captured header,
		// including the workspace root the forward move filtered out.
		const entries = await loadEntriesFromFile(originalFile);
		const header = getHeader(entries);
		expect(header?.cwd).toBe(path.resolve(cwdA));
		expect(header?.additionalDirectories ?? []).toContain(path.resolve(cwdB));
		expect(session.getCwd()).toBe(path.resolve(cwdA));
	});
	it("relocates a fallback session whose bucket matches the runtime cwd", async () => {
		const deniedDir = path.join(testAgentDir, "denied-project");
		const deniedFile = path.join(deniedDir, "session.jsonl");
		await fsp.mkdir(deniedDir);
		await Bun.write(
			deniedFile,
			`${JSON.stringify({
				type: "session",
				id: "019e84ed-b4cc-7000-9c87-5afe6df992c1",
				cwd: deniedDir,
				timestamp: new Date(0).toISOString(),
			})}\n`,
		);
		const realAccess = fs.promises.access.bind(fs.promises);
		const access = spyOn(fs.promises, "access").mockImplementation(async (target, mode) => {
			if (path.resolve(String(target)) === path.resolve(deniedDir)) {
				throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			}
			return realAccess(target, mode);
		});
		try {
			const session = await SessionManager.open(deniedFile, undefined, undefined, { initialCwd: cwdA });
			try {
				const snapshot = session.captureState();
				await session.moveTo(cwdA);
				const movedFile = session.getSessionFile()!;
				expect(movedFile).not.toBe(deniedFile);

				await session.rollbackMove(snapshot);

				expect(fs.existsSync(deniedFile)).toBe(true);
				expect(fs.existsSync(movedFile)).toBe(false);
				expect(session.getSessionFile()).toBe(deniedFile);
			} finally {
				await session.close();
			}
		} finally {
			access.mockRestore();
		}
	});

	it("succeeds on fresh session without ENOENT, then deferred persistence works", async () => {
		const session = SessionManager.create(cwdA);
		// No messages — file never written to disk
		const oldFile = session.getSessionFile()!;
		expect(fs.existsSync(oldFile)).toBe(false);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		const newFile = session.getSessionFile()!;
		// Lazy-persist preserved: no header-only .jsonl created
		expect(fs.existsSync(newFile)).toBe(false);

		// Verify deferred persistence at the new path
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		expect(fs.existsSync(newFile)).toBe(true);
		const entries = await loadEntriesFromFile(newFile);
		const header = getHeader(entries);
		expect(header?.cwd).toBe(path.resolve(cwdB));
		expect(header?.previousSessionFiles).toBeUndefined();
	});

	it("recreates file from memory when old file is deleted (assistant exists)", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		await session.close();

		const oldFile = session.getSessionFile()!;
		// Delete the file to simulate unexpected removal
		await fsp.unlink(oldFile);
		expect(fs.existsSync(oldFile)).toBe(false);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		const newFile = session.getSessionFile()!;
		expect(fs.existsSync(newFile)).toBe(true);

		// Verify content recreated from memory
		const entries = await loadEntriesFromFile(newFile);
		const header = getHeader(entries);
		expect(header?.cwd).toBe(path.resolve(cwdB));
		expect(hasAssistantEntry(entries)).toBe(true);
	});

	it("moves header-only session and rewrites cwd", async () => {
		// Create a header-only session via open() with a non-existent explicit path
		const explicitPath = path.join(cwdA, "explicit-session.jsonl");
		const session = await SessionManager.open(explicitPath);

		expect(fs.existsSync(explicitPath)).toBe(true);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		expect(fs.existsSync(explicitPath)).toBe(false);

		const newFile = session.getSessionFile()!;
		expect(fs.existsSync(newFile)).toBe(true);

		const entries = await loadEntriesFromFile(newFile);
		const header = getHeader(entries);
		expect(header?.cwd).toBe(path.resolve(cwdB));
	});

	it("moves header-only session with pending user message (#flushed regression)", async () => {
		// Create a header-only session
		const explicitPath = path.join(cwdA, "explicit-session-2.jsonl");
		const session = await SessionManager.open(explicitPath);

		expect(fs.existsSync(explicitPath)).toBe(true);

		// Add a user message only — _persist() sets #flushed=false (line 1827)
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		expect(fs.existsSync(explicitPath)).toBe(false);

		const newFile = session.getSessionFile()!;
		expect(fs.existsSync(newFile)).toBe(true);

		// Rewrite must have run (hadSessionFile=true) even though #flushed was reset
		const entries = await loadEntriesFromFile(newFile);
		const header = getHeader(entries);
		expect(header?.cwd).toBe(path.resolve(cwdB));
	});

	it("moves artifact dir independently when session file does not exist", async () => {
		const session = SessionManager.create(cwdA);
		// Allocate an artifact — creates dir via ArtifactManager
		const { path: artifactPath } = await session.allocateArtifactPath();
		if (!artifactPath) throw new Error("Expected artifact path");

		const oldArtifactDir = path.dirname(artifactPath);
		expect(fs.existsSync(oldArtifactDir)).toBe(true);

		// No messages — session file doesn't exist
		const oldFile = session.getSessionFile()!;
		expect(fs.existsSync(oldFile)).toBe(false);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		// Old artifact dir moved
		expect(fs.existsSync(oldArtifactDir)).toBe(false);
		// New artifact dir exists
		const newFile = session.getSessionFile()!;
		const newArtifactDir = newFile.slice(0, -6); // strip .jsonl
		expect(fs.existsSync(newArtifactDir)).toBe(true);
	});

	it("keeps spills readable after a move and allocates new ids past them", async () => {
		// Spills live at the session's `local://` root (`<session>/local/<N>.log`);
		// a move carries them along, and the next spill must not reuse an id a
		// moved file already holds.
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const firstId = (await session.saveArtifact("first spill"))!;
		const secondId = (await session.saveArtifact("second spill"))!;

		await session.moveTo(cwdB);

		const movedDir = session.getSessionFile()!.slice(0, -6);
		expect(await session.getArtifactPath(firstId)).toBe(spillPath(movedDir, firstId));
		expect(await fsp.readFile(spillPath(movedDir, secondId), "utf8")).toBe("second spill");
		const thirdId = (await session.saveArtifact("third spill"))!;
		expect([firstId, secondId]).not.toContain(thirdId);
		expect(await fsp.readFile(spillPath(movedDir, firstId), "utf8")).toBe("first spill");
		expect(await fsp.readFile(spillPath(movedDir, thirdId), "utf8")).toBe("third spill");
	});
	it("does not orphan appends that race the session file rename", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		const oldFile = session.getSessionFile();
		if (!oldFile) throw new Error("Expected session file");

		const renameFinished = Promise.withResolvers<void>();
		const allowMoveToResume = Promise.withResolvers<void>();
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			await rename(source, target);
			if (path.resolve(source.toString()) !== path.resolve(oldFile)) return;
			renameFinished.resolve();
			await allowMoveToResume.promise;
		});

		try {
			const move = session.moveTo(cwdB);
			await renameFinished.promise;
			session.appendMessage({ role: "user", content: "during move", timestamp: 2 });
			allowMoveToResume.resolve();
			await move;
			await session.flush();
		} finally {
			allowMoveToResume.resolve();
			renameSpy.mockRestore();
		}

		expect(fs.existsSync(oldFile)).toBe(false);
		const movedFile = session.getSessionFile();
		if (!movedFile) throw new Error("Expected moved session file");
		const entries = await loadEntriesFromFile(movedFile);
		expect(
			entries.some(
				entry =>
					entry.type === "message" && entry.message.role === "user" && entry.message.content === "during move",
			),
		).toBe(true);
	});

	it("does not orphan a flushSync that races the session file rename", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		const oldFile = session.getSessionFile();
		if (!oldFile) throw new Error("Expected session file");

		const renameFinished = Promise.withResolvers<void>();
		const allowMoveToResume = Promise.withResolvers<void>();
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			await rename(source, target);
			if (path.resolve(source.toString()) !== path.resolve(oldFile)) return;
			renameFinished.resolve();
			await allowMoveToResume.promise;
		});

		try {
			const move = session.moveTo(cwdB);
			await renameFinished.promise;
			// A fenced append followed by a Ctrl+C flushSync in the post-rename,
			// pre-repoint window must not recreate the old JSONL path.
			session.appendMessage({ role: "user", content: "during move", timestamp: 2 });
			session.flushSync();
			allowMoveToResume.resolve();
			await move;
			await session.flush();
		} finally {
			allowMoveToResume.resolve();
			renameSpy.mockRestore();
		}

		expect(fs.existsSync(oldFile)).toBe(false);
		const movedFile = session.getSessionFile();
		if (!movedFile) throw new Error("Expected moved session file");
		const entries = await loadEntriesFromFile(movedFile);
		expect(
			entries.some(
				entry =>
					entry.type === "message" && entry.message.role === "user" && entry.message.content === "during move",
			),
		).toBe(true);
	});

	it("does not orphan title changes that race the session file rename", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		const oldFile = session.getSessionFile();
		if (!oldFile) throw new Error("Expected session file");

		const renameFinished = Promise.withResolvers<void>();
		const allowMoveToResume = Promise.withResolvers<void>();
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			await rename(source, target);
			if (path.resolve(source.toString()) !== path.resolve(oldFile)) return;
			renameFinished.resolve();
			await allowMoveToResume.promise;
		});

		try {
			const move = session.moveTo(cwdB);
			await renameFinished.promise;
			await session.setSessionName("during move", "user");
			allowMoveToResume.resolve();
			await move;
			await session.flush();
		} finally {
			allowMoveToResume.resolve();
			renameSpy.mockRestore();
		}

		expect(fs.existsSync(oldFile)).toBe(false);
		const movedFile = session.getSessionFile();
		if (!movedFile) throw new Error("Expected moved session file");
		const entries = await loadEntriesFromFile(movedFile);
		expect(entries.some(entry => entry.type === "title_change" && entry.title === "during move")).toBe(true);
	});

	it("materializes an ensureOnDisk session when moveTo races the queued rewrite", async () => {
		// A header-only session (ACP session/new, drafts) forces creation via
		// ensureOnDisk(), which schedules its materializing rewrite on the disk
		// chain. Starting moveTo() before that task runs must not cancel it, or
		// the explicitly materialized session is lost and never discoverable.
		const session = SessionManager.create(cwdA);
		const ensure = session.ensureOnDisk();
		await session.moveTo(cwdB);
		await ensure;
		await session.flush();

		const movedFile = session.getSessionFile();
		if (!movedFile) throw new Error("Expected moved session file");
		expect(fs.existsSync(movedFile)).toBe(true);

		// An explicit ensureOnDisk() stub stays on disk even though the picker
		// hides untitled empties; resolveResumableSession keeps it discoverable.
		const sessionId = path.basename(movedFile, ".jsonl").split("_").at(-1) ?? "";
		const resolved = await resolveResumableSession(sessionId, cwdB);
		expect(resolved?.session.path).toBe(movedFile);
	});

	it("keeps post-rename fenced appends durable before trailing rewrite", async () => {
		// Crash window: session file has been renamed to dest, `#sessionFile` is
		// still the source path, and the trailing atomic rewrite has not run.
		// Completed entries appended in this window must land on dest (not recreate
		// source) and survive a crash-equivalent snapshot + reopen.
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		const oldFile = session.getSessionFile();
		if (!oldFile) throw new Error("Expected session file");

		const renameFinished = Promise.withResolvers<{ dest: string }>();
		const allowMoveToResume = Promise.withResolvers<void>();
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			await rename(source, target);
			if (path.resolve(source.toString()) !== path.resolve(oldFile)) return;
			renameFinished.resolve({ dest: path.resolve(target.toString()) });
			await allowMoveToResume.promise;
		});

		let dest = "";
		try {
			const move = session.moveTo(cwdB);
			({ dest } = await renameFinished.promise);

			session.appendMessage({ role: "user", content: "during move crash window", timestamp: 2 });
			session.appendCustomEntry("tool_execution_start", {
				toolCallId: "move-call",
				toolName: "bash",
			});
			session.appendMessage({
				role: "toolResult",
				toolCallId: "move-call",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			});

			// Crash-equivalent: only dest bytes exist; source must stay absent.
			expect(fs.existsSync(oldFile)).toBe(false);
			expect(fs.existsSync(dest)).toBe(true);
			const crashBytes = fs.readFileSync(dest, "utf8");
			expect(crashBytes).toContain("during move crash window");
			expect(crashBytes).toContain('"customType":"tool_execution_start"');
			expect(crashBytes).toContain("move-call");

			const crashPath = path.join(testAgentDir, "crashed-move.jsonl");
			fs.writeFileSync(crashPath, crashBytes);
			const reopened = await SessionManager.open(crashPath);
			const reopenedEntries = reopened.getEntries();
			expect(
				reopenedEntries.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						entry.message.content === "during move crash window",
				),
			).toBe(true);
			expect(
				reopenedEntries.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolCallId === "move-call",
				),
			).toBe(true);
			expect(
				reopenedEntries.some(entry => entry.type === "custom" && entry.customType === "tool_execution_start"),
			).toBe(true);

			allowMoveToResume.resolve();
			await move;
			await session.flush();
		} finally {
			allowMoveToResume.resolve();
			renameSpy.mockRestore();
		}

		expect(fs.existsSync(oldFile)).toBe(false);
		const movedFile = session.getSessionFile();
		if (!movedFile) throw new Error("Expected moved session file");
		const entries = await loadEntriesFromFile(movedFile);
		expect(
			entries.some(
				entry =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					entry.message.content === "during move crash window",
			),
		).toBe(true);
	});

	it("keeps the manager pointed at the moved file when the inverse relocation fails", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const snapshot = session.captureState();
		await session.moveTo(cwdB);
		const movedFile = session.getSessionFile()!;

		// Make the inverse rename fail on the rollback call.
		const moveTo = spyOn(session, "moveTo").mockRejectedValueOnce(new Error("rename denied"));
		try {
			await expect(session.rollbackMove(snapshot)).rejects.toThrow("the session file remains at");
		} finally {
			moveTo.mockRestore();
		}

		// The manager must keep pointing at the actual on-disk file so later
		// appends continue there instead of splitting the transcript.
		expect(session.getSessionFile()).toBe(movedFile);
	});

	/**
	 * A session that lived in cwdA, moved to cwdB, and comes back: the home
	 * bucket's `<stem>/` is repopulated by a stale writer meanwhile. Returns the
	 * two artifact directories; the caller seeds the collision it wants.
	 */
	async function sessionAwayFromHome(): Promise<{
		session: SessionManager;
		homeArtifactsDir: string;
		awayArtifactsDir: string;
	}> {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const homeArtifactsDir = session.getSessionFile()!.slice(0, -6);
		await session.moveTo(cwdB);
		const awayArtifactsDir = session.getSessionFile()!.slice(0, -6);
		await fsp.mkdir(homeArtifactsDir, { recursive: true });
		return { session, homeArtifactsDir, awayArtifactsDir };
	}

	it("merges into an artifacts dir that already exists at the destination", async () => {
		// A session that returns to a bucket it lived in before finds its own
		// `<stem>/` still there whenever a writer holding the old path (subagents
		// adopt the parent's ArtifactManager) kept writing after the move away.
		// rename(2) onto a non-empty dir is ENOTEMPTY and used to abort the
		// resume; the move must merge instead, including directories that exist
		// on both sides.
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const homeArtifactsDir = session.getSessionFile()!.slice(0, -6);
		const firstId = (await session.saveArtifact("first"))!;

		await session.moveTo(cwdB);
		const awayArtifactsDir = session.getSessionFile()!.slice(0, -6);
		expect(fs.existsSync(homeArtifactsDir)).toBe(false);
		const secondId = (await session.saveArtifact("second"))!;
		await fsp.mkdir(path.join(awayArtifactsDir, "Sub"));
		await fsp.writeFile(path.join(awayArtifactsDir, "Sub", "away.md"), "written away");

		// Stale writer repopulates the home bucket while the session is away.
		await fsp.mkdir(path.join(homeArtifactsDir, "Sub"), { recursive: true });
		await fsp.writeFile(path.join(homeArtifactsDir, "Sub", "home.md"), "written at home");
		await fsp.writeFile(path.join(homeArtifactsDir, "SubagentA.md"), "stale summary");
		await fsp.mkdir(path.join(homeArtifactsDir, "local"));
		await fsp.writeFile(path.join(homeArtifactsDir, "local", "notes.md"), "model notes");

		await session.moveTo(cwdA);

		expect(session.getSessionFile()!.slice(0, -6)).toBe(homeArtifactsDir);
		expect(fs.existsSync(awayArtifactsDir)).toBe(false);
		expect(await session.getArtifactPath(firstId)).toBe(spillPath(homeArtifactsDir, firstId));
		expect(await session.getArtifactPath(secondId)).toBe(spillPath(homeArtifactsDir, secondId));
		expect(await fsp.readFile(path.join(homeArtifactsDir, "local", "notes.md"), "utf8")).toBe("model notes");
		expect((await fsp.readdir(path.join(homeArtifactsDir, "Sub"))).sort()).toEqual(["away.md", "home.md"]);
		expect(await fsp.readFile(path.join(homeArtifactsDir, "SubagentA.md"), "utf8")).toBe("stale summary");
	});

	it("keeps both copies when a merged spill name collides", async () => {
		// Two buckets can each hold `local/0.log` (ids are seeded per directory),
		// and `local://0.log` names one file, so the merge must neither
		// overwrite the destination copy nor stack a renamed duplicate beside
		// it: the colliding source entry stays where it was. Same for a nested
		// name that exists on both sides.
		const { session, homeArtifactsDir, awayArtifactsDir } = await sessionAwayFromHome();
		const id = (await session.saveArtifact("written while away"))!;
		await Bun.write(spillPath(homeArtifactsDir, id), "written by a stale writer");
		await fsp.writeFile(path.join(awayArtifactsDir, "unique.md"), "moves fine");
		for (const dir of [homeArtifactsDir, awayArtifactsDir]) {
			await fsp.mkdir(path.join(dir, "Sub"));
			await fsp.writeFile(path.join(dir, "Sub", "same.md"), dir === homeArtifactsDir ? "home copy" : "away copy");
		}

		await session.moveTo(cwdA);

		expect(await session.getArtifactPath(id)).toBe(spillPath(homeArtifactsDir, id));
		expect(await fsp.readFile(spillPath(homeArtifactsDir, id), "utf8")).toBe("written by a stale writer");
		expect((await fsp.readdir(homeArtifactsDir)).sort()).toEqual(["Sub", "local", "unique.md"]);
		expect(await fsp.readFile(path.join(homeArtifactsDir, "Sub", "same.md"), "utf8")).toBe("home copy");
		expect((await fsp.readdir(awayArtifactsDir)).sort()).toEqual(["Sub", "local"]);
		expect(await fsp.readFile(spillPath(awayArtifactsDir, id), "utf8")).toBe("written while away");
		expect(await fsp.readdir(path.join(awayArtifactsDir, "Sub"))).toEqual(["same.md"]);
	});

	it("finishes the merge and keeps the session at the destination when one entry cannot move", async () => {
		// Once entries have started moving, a failure on one of them must not
		// abort the relocation: rolling the session file back would leave it
		// pointing away from the artifacts that already moved. The entry stays
		// at the source and the rest of the merge completes.
		const { session, homeArtifactsDir, awayArtifactsDir } = await sessionAwayFromHome();
		const id = (await session.saveArtifact("written while away"))!;
		await fsp.writeFile(path.join(awayArtifactsDir, "stuck.md"), "cannot move");
		await fsp.writeFile(path.join(homeArtifactsDir, "stale.md"), "already here");
		// Both the no-replace link and its exclusive-copy fallback refuse this one
		// entry; everything else, including the session file rename, goes through.
		const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
		const link = fs.promises.link.bind(fs.promises);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (existing, target) => {
			if (path.basename(existing.toString()) === "stuck.md") throw denied;
			return link(existing, target);
		});
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (source, target, mode) => {
			if (path.basename(source.toString()) === "stuck.md") throw denied;
			return copyFile(source, target, mode);
		});

		try {
			await session.moveTo(cwdA);
		} finally {
			linkSpy.mockRestore();
			copySpy.mockRestore();
		}

		expect(session.getSessionFile()!.slice(0, -6)).toBe(homeArtifactsDir);
		expect(await session.getArtifactPath(id)).toBe(spillPath(homeArtifactsDir, id));
		expect(await fsp.readFile(path.join(homeArtifactsDir, "stale.md"), "utf8")).toBe("already here");
		expect(await fsp.readdir(awayArtifactsDir)).toEqual(["stuck.md"]);
	});

	it("notices a spill a writer publishes after the destination was listed", async () => {
		// The destination's `local/` is listed before moving; a writer landing
		// `local/<id>.log` after that listing must win over the source's copy,
		// never be replaced by it.
		const { session, homeArtifactsDir, awayArtifactsDir } = await sessionAwayFromHome();
		const id = (await session.saveArtifact("written while away"))!;
		const homeLocal = path.join(homeArtifactsDir, "local");
		await fsp.mkdir(homeLocal);
		await fsp.writeFile(path.join(homeLocal, "stale.md"), "already here");
		const readdir = fs.promises.readdir.bind(fs.promises);
		let published = false;
		// The relocation only ever lists with `withFileTypes: true`; satisfy the
		// overload set with that shape.
		const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
			const entries = await readdir(target, options);
			if (!published && path.resolve(target.toString()) === homeLocal) {
				published = true;
				await fsp.writeFile(spillPath(homeArtifactsDir, id), "published after the listing");
			}
			return entries;
		};
		const readdirSpy = spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
		try {
			await session.moveTo(cwdA);
		} finally {
			readdirSpy.mockRestore();
		}

		expect((await fsp.readdir(homeLocal)).sort()).toEqual([spillFileName(id), "stale.md"]);
		expect(await fsp.readFile(spillPath(homeArtifactsDir, id), "utf8")).toBe("published after the listing");
		expect(await fsp.readFile(spillPath(awayArtifactsDir, id), "utf8")).toBe("written while away");
	});

	it("does not merge through a symlink on either side", async () => {
		// A symlink where an artifacts directory should be would make the merge
		// move files into, or out of, whatever it points at. That is a
		// relocation failure, not a merge: the move fails and the session stays
		// where it was.
		const { session, homeArtifactsDir, awayArtifactsDir } = await sessionAwayFromHome();
		const id = (await session.saveArtifact("written while away"))!;
		const awaySessionFile = session.getSessionFile()!;
		const elsewhere = path.join(testAgentDir, "elsewhere");
		await fsp.mkdir(elsewhere);
		await fsp.writeFile(path.join(elsewhere, "unrelated.md"), "untouched");

		// Destination is a symlink.
		await fsp.rmdir(homeArtifactsDir);
		await fsp.symlink(elsewhere, homeArtifactsDir);
		await expect(session.moveTo(cwdA)).rejects.toThrow();
		expect(await fsp.readdir(elsewhere)).toEqual(["unrelated.md"]);
		expect(session.getSessionFile()).toBe(awaySessionFile);
		expect(await session.getArtifactPath(id)).toBe(spillPath(awayArtifactsDir, id));

		// Source is a symlink and the destination is an occupied real directory.
		await fsp.unlink(homeArtifactsDir);
		await fsp.mkdir(homeArtifactsDir);
		await fsp.writeFile(path.join(homeArtifactsDir, "stale.md"), "already here");
		await fsp.rename(awayArtifactsDir, path.join(testAgentDir, "moved-away"));
		await fsp.symlink(elsewhere, awayArtifactsDir);
		await expect(session.moveTo(cwdA)).rejects.toThrow();
		expect(await fsp.readdir(elsewhere)).toEqual(["unrelated.md"]);
		expect(await fsp.readdir(homeArtifactsDir)).toEqual(["stale.md"]);
		expect(session.getSessionFile()).toBe(awaySessionFile);
	});

	it("strands an entry whose occupancy re-read fails instead of aborting the merge", async () => {
		// The re-read before an id-bearing move is a syscall that can fail like
		// the move itself; once entries have moved it must not throw out of the
		// merge, or the session file is rolled back away from them.
		const { session, homeArtifactsDir, awayArtifactsDir } = await sessionAwayFromHome();
		const id = (await session.saveArtifact("written while away"))!;
		await fsp.writeFile(path.join(awayArtifactsDir, "unique.md"), "moves fine");
		const homeLocal = path.join(homeArtifactsDir, "local");
		await fsp.mkdir(homeLocal);
		await fsp.writeFile(path.join(homeLocal, "stale.md"), "already here");
		const readdir = fs.promises.readdir.bind(fs.promises);
		let homeListings = 0;
		const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
			if (path.resolve(target.toString()) === homeLocal && ++homeListings === 2) {
				throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
			}
			return readdir(target, options);
		};
		const readdirSpy = spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
		try {
			await session.moveTo(cwdA);
		} finally {
			readdirSpy.mockRestore();
		}

		expect(session.getSessionFile()!.slice(0, -6)).toBe(homeArtifactsDir);
		expect((await fsp.readdir(homeArtifactsDir)).sort()).toEqual(["local", "unique.md"]);
		expect(await fsp.readdir(homeLocal)).toEqual(["stale.md"]);
		expect(await fsp.readdir(path.join(awayArtifactsDir, "local"))).toEqual([spillFileName(id)]);
	});

	it("keeps the no-replace guarantee when hard links are unavailable", async () => {
		// Without link(2), the fallback must still refuse a file a writer
		// published between the listing and the move, rather than replacing it.
		const { session, homeArtifactsDir, awayArtifactsDir } = await sessionAwayFromHome();
		await fsp.mkdir(awayArtifactsDir, { recursive: true });
		await fsp.writeFile(path.join(awayArtifactsDir, "unique.md"), "moves fine");
		await fsp.writeFile(path.join(awayArtifactsDir, "raced.md"), "source copy");
		await fsp.writeFile(path.join(homeArtifactsDir, "stale.md"), "already here");
		const noLinks = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
		const linkSpy = spyOn(fs.promises, "link").mockRejectedValue(noLinks);
		const readdir = fs.promises.readdir.bind(fs.promises);
		let published = false;
		const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
			const entries = await readdir(target, options);
			if (!published && path.resolve(target.toString()) === homeArtifactsDir) {
				published = true;
				await fsp.writeFile(path.join(homeArtifactsDir, "raced.md"), "published after the listing");
			}
			return entries;
		};
		const readdirSpy = spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
		try {
			await session.moveTo(cwdA);
		} finally {
			linkSpy.mockRestore();
			readdirSpy.mockRestore();
		}

		expect(await fsp.readFile(path.join(homeArtifactsDir, "raced.md"), "utf8")).toBe("published after the listing");
		expect(await fsp.readFile(path.join(homeArtifactsDir, "unique.md"), "utf8")).toBe("moves fine");
		expect(await fsp.readdir(awayArtifactsDir)).toEqual(["raced.md"]);
	});

	it("restores a copied session file when artifact relocation fails", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();

		const oldFile = session.getSessionFile()!;
		const oldArtifactsDir = oldFile.slice(0, -6);
		await session.saveArtifact("keep me");

		const realRename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			const resolvedSource = path.resolve(source.toString());
			if (resolvedSource === path.resolve(oldFile)) {
				throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
			}
			if (resolvedSource === path.resolve(oldArtifactsDir)) {
				throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
			}
			return realRename(source, target);
		});
		try {
			await expect(session.moveTo(cwdB)).rejects.toThrow("EACCES");
		} finally {
			renameSpy.mockRestore();
		}

		expect(fs.existsSync(oldFile)).toBe(true);
		expect(hasAssistantEntry(await loadEntriesFromFile(oldFile))).toBe(true);
	});

	/** User message texts in a journal, in order. */
	async function userTexts(file: string): Promise<unknown[]> {
		return (await loadEntriesFromFile(file)).flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
		);
	}

	/**
	 * A persisted session with a registered parked descendant whose transcript
	 * sits in the session's artifacts dir, plus a destination session dir whose
	 * matching child transcript slot already holds unrelated bytes.
	 */
	async function sessionWithOccupiedChildSlot(registry: AgentRegistry) {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "source"));
		session.setAgentRegistry(registry);
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sourceFile = session.getSessionFile()!;
		const sourceArtifacts = sourceFile.slice(0, -6);
		const childSource = path.join(sourceArtifacts, "Child.jsonl");
		await fsp.mkdir(sourceArtifacts, { recursive: true });
		await Bun.write(childSource, "descendant transcript\n");
		registry.register({
			id: "Child",
			displayName: "Child",
			kind: "sub",
			session: null,
			sessionFile: childSource,
			status: "parked",
		});
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationFile = path.join(destinationDir, path.basename(sourceFile));
		const destinationArtifacts = path.join(destinationDir, path.basename(sourceArtifacts));
		const childDestination = path.join(destinationArtifacts, "Child.jsonl");
		await fsp.mkdir(destinationArtifacts, { recursive: true });
		await Bun.write(childDestination, "unrelated transcript\n");
		return {
			session,
			sourceFile,
			childSource,
			destinationDir,
			destinationFile,
			destinationArtifacts,
			childDestination,
		};
	}

	it("refuses a move onto a same-named inactive journal and an occupied child slot without touching either", async () => {
		// The occupied child slot fails the move only after the root journal
		// would have been published; the inactive destination journal with the
		// same name must neither be replaced on the way there nor lost by rollback.
		const registry = new AgentRegistry();
		const { session, sourceFile, childSource, destinationDir, destinationFile, childDestination } =
			await sessionWithOccupiedChildSlot(registry);
		try {
			await Bun.write(
				destinationFile,
				`${JSON.stringify({
					type: "session",
					id: "019e84ed-b4cc-7000-9c87-5afe6df99999",
					cwd: cwdB,
					timestamp: new Date(0).toISOString(),
				})}\n`,
			);
			const sourceBytes = await fsp.readFile(sourceFile);
			const destinationBytes = await fsp.readFile(destinationFile);

			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow();

			expect(session.getSessionFile()).toBe(sourceFile);
			expect(session.getCwd()).toBe(path.resolve(cwdA));
			expect(await fsp.readFile(sourceFile)).toEqual(sourceBytes);
			expect(await fsp.readFile(destinationFile)).toEqual(destinationBytes);
			expect(await fsp.readFile(childSource, "utf8")).toBe("descendant transcript\n");
			expect(await fsp.readFile(childDestination, "utf8")).toBe("unrelated transcript\n");
			expect(registry.get("Child")?.sessionFile).toBe(childSource);

			// The refused move must leave the manager writing to its source.
			session.appendMessage({ role: "user", content: "after refused move", timestamp: 2 });
			await session.flush();
			expect(await userTexts(sourceFile)).toEqual(["before move", "after refused move"]);
			expect(await fsp.readFile(destinationFile)).toEqual(destinationBytes);
		} finally {
			registry.unregister("Child");
			await session.close();
		}
	});

	it("refuses a move onto an occupied child transcript slot when the destination has no root journal", async () => {
		// No root collision here, so the refusal must come from the
		// descendant's occupied slot itself.
		const registry = new AgentRegistry();
		const {
			session,
			sourceFile,
			childSource,
			destinationDir,
			destinationFile,
			destinationArtifacts,
			childDestination,
		} = await sessionWithOccupiedChildSlot(registry);
		try {
			const sourceBytes = await fsp.readFile(sourceFile);
			expect(fs.existsSync(destinationFile)).toBe(false);

			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow();

			expect(session.getSessionFile()).toBe(sourceFile);
			expect(session.getCwd()).toBe(path.resolve(cwdA));
			expect(await fsp.readFile(sourceFile)).toEqual(sourceBytes);
			expect(await fsp.readdir(destinationDir)).toEqual([path.basename(destinationArtifacts)]);
			expect(await fsp.readdir(destinationArtifacts)).toEqual(["Child.jsonl"]);
			expect(await fsp.readFile(childSource, "utf8")).toBe("descendant transcript\n");
			expect(await fsp.readFile(childDestination, "utf8")).toBe("unrelated transcript\n");
			expect(registry.get("Child")?.sessionFile).toBe(childSource);

			session.appendMessage({ role: "user", content: "after refused move", timestamp: 2 });
			await session.flush();
			expect(await userTexts(sourceFile)).toEqual(["before move", "after refused move"]);
			expect(fs.existsSync(destinationFile)).toBe(false);
		} finally {
			registry.unregister("Child");
			await session.close();
		}
	});

	it("keeps root writes at the source while a refused move is still deciding", async () => {
		const registry = new AgentRegistry();
		const { session, sourceFile, destinationDir, destinationFile, destinationArtifacts } =
			await sessionWithOccupiedChildSlot(registry);
		try {
			await Bun.write(destinationFile, "inactive journal\n");
			const lstat = fs.promises.lstat.bind(fs.promises);
			const during = spyOn(fs.promises, "lstat").mockImplementation((async file => {
				if (file === destinationArtifacts) {
					session.appendMessage({ role: "user", content: "during refused move", timestamp: 2 });
					session.flushSync();
				}
				return lstat(file);
			}) as typeof fs.promises.lstat);
			try {
				await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("already exists");
			} finally {
				during.mockRestore();
			}
			expect(await fsp.readFile(destinationFile, "utf8")).toBe("inactive journal\n");
			expect(await userTexts(sourceFile)).toEqual(["before move", "during refused move"]);
		} finally {
			registry.unregister("Child");
			await session.close();
		}
	});

	it("refuses a move onto an unregistered nested transcript slot", async () => {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "before move", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sourceFile = session.getSessionFile()!;
		const sourceArtifacts = sourceFile.slice(0, -6);
		await fsp.mkdir(path.join(sourceArtifacts, "Child"), { recursive: true });
		await Bun.write(path.join(sourceArtifacts, "Child.jsonl"), "child\n");
		await Bun.write(path.join(sourceArtifacts, "Child", "__advisor.reviewer.jsonl"), "nested advisor\n");
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationArtifacts = path.join(destinationDir, path.basename(sourceArtifacts));
		const occupied = path.join(destinationArtifacts, "Child", "__advisor.reviewer.jsonl");
		await fsp.mkdir(path.dirname(occupied), { recursive: true });
		await Bun.write(occupied, "unrelated\n");
		try {
			await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("already exists");
			expect(session.getSessionFile()).toBe(sourceFile);
			expect(await fsp.readFile(occupied, "utf8")).toBe("unrelated\n");
			expect(fs.existsSync(path.join(destinationDir, path.basename(sourceFile)))).toBe(false);
			expect(await fsp.readFile(path.join(sourceArtifacts, "Child", "__advisor.reviewer.jsonl"), "utf8")).toBe(
				"nested advisor\n",
			);
		} finally {
			await session.close();
		}
	});

	/** A live descendant whose transcript moves with `root`, driven through its own manager. */
	async function liveChild(root: SessionManager, registry: AgentRegistry) {
		const child = SessionManager.create(cwdA, root.getArtifactsDir()!);
		child.appendMessage({ role: "user", content: "child before move", timestamp: 1 });
		child.appendMessage(makeAssistantMessage());
		await child.flush();
		const handle = {
			prepareTranscriptRelocation: (source: string, destination: string) =>
				child.prepareTranscriptRelocation(source, destination),
			claimRelocatedTranscript: (destination: string) => child.claimRelocatedTranscript(destination),
			finishTranscriptRelocation: (destination: string, moved: boolean, stranded?: readonly string[]) =>
				child.finishTranscriptRelocation(destination, moved, stranded),
		} as unknown as AgentSessionHandle;
		registry.register({
			id: "Live",
			displayName: "Live",
			kind: "sub",
			session: handle,
			sessionFile: child.getSessionFile()!,
			status: "running",
		});
		return child;
	}

	async function persistedRoot(registry: AgentRegistry) {
		const root = SessionManager.create(cwdA);
		root.setAgentRegistry(registry);
		root.appendMessage({ role: "user", content: "root", timestamp: 1 });
		root.appendMessage(makeAssistantMessage());
		await root.flush();
		return root;
	}

	it.each(["newSession", "fork"] as const)(
		"refuses a move when a descendant's %s already holds its identity",
		async transition => {
			const registry = new AgentRegistry();
			const root = await persistedRoot(registry);
			const child = await liveChild(root, registry);
			const childFile = child.getSessionFile()!;
			const childBytes = await fsp.readFile(childFile);
			try {
				const changed = transition === "newSession" ? child.newSession() : child.fork();
				const move = root.moveTo(cwdB, path.join(testAgentDir, "destination"));
				const [changeResult, moveResult] = await Promise.allSettled([changed, move]);
				expect(changeResult.status).toBe("fulfilled");
				expect(moveResult.status).toBe("rejected");
				expect(child.getSessionFile()).not.toBe(childFile);
				expect(path.dirname(child.getSessionFile()!)).toBe(path.dirname(childFile));
				expect(await fsp.readFile(childFile)).toEqual(childBytes);
				expect(root.getCwd()).toBe(path.resolve(cwdA));
			} finally {
				registry.unregister("Live");
				await child.close();
				await root.close();
			}
		},
	);

	it.each(["newSession", "fork"] as const)(
		"runs a descendant's %s only after a move it raced has committed",
		async transition => {
			const registry = new AgentRegistry();
			const root = await persistedRoot(registry);
			const child = await liveChild(root, registry);
			const childFile = child.getSessionFile()!;
			const handle = registry.get("Live")!.session!;
			let changed: Promise<unknown> | undefined;
			const prepare = handle.prepareTranscriptRelocation.bind(handle);
			(handle as { prepareTranscriptRelocation: typeof prepare }).prepareTranscriptRelocation = async (s, d) => {
				await prepare(s, d);
				// The fence is up and the writer drained: a /new or fork now waits.
				changed = transition === "newSession" ? child.newSession() : child.fork();
			};
			try {
				await root.moveTo(cwdB, path.join(testAgentDir, "destination"));
				await changed;
				const movedChild = path.join(root.getArtifactsDir()!, path.basename(childFile));
				expect(await userTexts(movedChild)).toEqual(["child before move"]);
				expect(child.getSessionFile()).not.toBe(movedChild);
				expect(path.dirname(child.getSessionFile()!)).toBe(root.getArtifactsDir()!);
				expect(fs.existsSync(childFile)).toBe(false);
			} finally {
				registry.unregister("Live");
				await child.close();
				await root.close();
			}
		},
	);

	it("refuses before anything moves when a descendant's destination lease is denied", async () => {
		const registry = new AgentRegistry();
		const root = await persistedRoot(registry);
		const child = await liveChild(root, registry);
		const rootFile = root.getSessionFile()!;
		const childFile = child.getSessionFile()!;
		const rootBytes = await fsp.readFile(rootFile);
		const childBytes = await fsp.readFile(childFile);
		const rename = spyOn(fs.promises, "rename");
		const claim = spyOn(child, "claimRelocatedTranscript").mockRejectedValue(new Error("lease denied"));
		try {
			await expect(root.moveTo(cwdB, path.join(testAgentDir, "destination"))).rejects.toThrow("lease denied");
			expect(rename).not.toHaveBeenCalled();
			expect(await fsp.readFile(rootFile)).toEqual(rootBytes);
			expect(await fsp.readFile(childFile)).toEqual(childBytes);
			child.appendMessage({ role: "user", content: "child after refusal", timestamp: 2 });
			await child.flush();
			expect(await userTexts(childFile)).toEqual(["child before move", "child after refusal"]);
		} finally {
			claim.mockRestore();
			rename.mockRestore();
			registry.unregister("Live");
			await child.close();
			await root.close();
		}
	});

	it("leaves a route that a revived owner's advisor follows to its stranded journal", async () => {
		const registry = new AgentRegistry();
		const root = await persistedRoot(registry);
		const rootFile = root.getSessionFile()!;
		const sourceArtifacts = root.getArtifactsDir()!;
		const advisorFile = path.join(sourceArtifacts, "__advisor.reviewer.jsonl");
		const firstRecorder = new AdvisorTranscriptRecorder(
			() => rootFile,
			() => cwdA,
			"__advisor.reviewer.jsonl",
		);
		firstRecorder.record(makeAssistantMessage());
		await firstRecorder.close();
		await Bun.write(path.join(sourceArtifacts, "Child.jsonl"), "parked child\n");
		for (const [id, file] of [
			["Advisor", advisorFile],
			["Child", path.join(sourceArtifacts, "Child.jsonl")],
		] as const) {
			registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile: file, status: "parked" });
		}
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationArtifacts = path.join(destinationDir, path.basename(sourceArtifacts));
		const strandedAdvisor = path.join(destinationArtifacts, "__advisor.reviewer.jsonl");
		// Occupied, so the artifacts merge entry by entry instead of renaming.
		await fsp.mkdir(destinationArtifacts, { recursive: true });
		await Bun.write(path.join(destinationArtifacts, "unrelated.txt"), "kept\n");
		const mkdir = fs.promises.mkdir.bind(fs.promises);
		const failing = spyOn(fs.promises, "mkdir").mockImplementation((async (folder, options) => {
			if (folder === destinationArtifacts && fs.existsSync(strandedAdvisor)) {
				// The advisor journal moved; an unrelated writer takes its old
				// slot, then placing the next transcript fails.
				await Bun.write(advisorFile, "unrelated\n");
				throw Object.assign(new Error("placement failed"), { code: "EIO" });
			}
			return mkdir(folder, options);
		}) as typeof fs.promises.mkdir);
		try {
			await expect(root.moveTo(cwdB, destinationDir)).rejects.toThrow("Could not restore");
		} finally {
			failing.mockRestore();
			registry.unregister("Advisor");
			registry.unregister("Child");
		}
		try {
			expect(root.getSessionFile()).toBe(rootFile);
			expect(await fsp.readFile(advisorFile, "utf8")).toBe("unrelated\n");
			// A revived owner starts with no in-memory routes.
			const revived = new AdvisorTranscriptRecorder(
				() => rootFile,
				() => cwdA,
				"__advisor.reviewer.jsonl",
				undefined,
				new Map(),
			);
			expect(revived.targetFile()).toBe(strandedAdvisor);
			revived.record(makeAssistantMessage());
			await revived.close();
			const assistants = (await loadEntriesFromFile(strandedAdvisor)).filter(
				entry => entry.type === "message" && entry.message.role === "assistant",
			);
			expect(assistants).toHaveLength(2);
			expect(await fsp.readFile(advisorFile, "utf8")).toBe("unrelated\n");

			// A fork copies the routed history into its own slot, not the route
			// or the occupant: its advisor continues a copy of that history.
			const forked = await root.fork({ copyArtifacts: true });
			const forkedAdvisor = path.join(forked!.newSessionFile.slice(0, -6), "__advisor.reviewer.jsonl");
			expect(fs.existsSync(`${forkedAdvisor}.route`)).toBe(false);
			const forkRecorder = new AdvisorTranscriptRecorder(
				() => forked!.newSessionFile,
				() => cwdA,
				"__advisor.reviewer.jsonl",
				undefined,
				new Map(),
			);
			const strandedBefore = await fsp.readFile(strandedAdvisor);
			forkRecorder.record(makeAssistantMessage());
			await forkRecorder.close();
			expect(await fsp.readFile(strandedAdvisor)).toEqual(strandedBefore);
			const forkedTurns = (await loadEntriesFromFile(forkedAdvisor)).filter(
				entry => entry.type === "message" && entry.message.role === "assistant",
			);
			expect(forkedTurns).toHaveLength(3);
		} finally {
			await root.close();
		}
	});

	it.each(["newSession", "fork", "setSessionFile"] as const)(
		"never relocates onto a descendant's %s while its writer drain is held",
		async transition => {
			const registry = new AgentRegistry();
			const root = await persistedRoot(registry);
			const elsewhere = SessionManager.create(cwdA, path.join(testAgentDir, "elsewhere"));
			elsewhere.appendMessage({ role: "user", content: "other conversation", timestamp: 1 });
			elsewhere.appendMessage(makeAssistantMessage());
			await elsewhere.flush();
			const otherFile = elsewhere.getSessionFile()!;
			await elsewhere.close();

			const hold: { promise?: Promise<void> } = {};
			class HeldCloseStorage extends FileSessionStorage {
				override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
					const writer = super.openWriter(...args);
					const close = writer.close.bind(writer);
					writer.close = async () => {
						await hold.promise;
						await close();
					};
					return writer;
				}
			}
			const child = SessionManager.create(cwdA, root.getArtifactsDir()!, new HeldCloseStorage());
			child.appendMessage({ role: "user", content: "child before move", timestamp: 1 });
			child.appendMessage(makeAssistantMessage());
			await child.flush();
			child.appendMessage({ role: "user", content: "child appended", timestamp: 2 });
			await child.flush();
			const childFile = child.getSessionFile()!;
			registry.register({
				id: "Live",
				displayName: "Live",
				kind: "sub",
				session: {
					prepareTranscriptRelocation: (a: string, b: string) => child.prepareTranscriptRelocation(a, b),
					claimRelocatedTranscript: (d: string) => child.claimRelocatedTranscript(d),
					finishTranscriptRelocation: (d: string, m: boolean, x?: readonly string[]) =>
						child.finishTranscriptRelocation(d, m, x),
				} as unknown as AgentSessionHandle,
				sessionFile: childFile,
				status: "running",
			});
			const gate = Promise.withResolvers<void>();
			hold.promise = gate.promise;
			try {
				const changed =
					transition === "newSession"
						? child.newSession()
						: transition === "fork"
							? child.fork()
							: child.setSessionFile(otherFile);
				const move = root.moveTo(cwdB, path.join(testAgentDir, "destination"));
				// Let the move reach its descendant fence while the drain is held.
				await Bun.sleep(20);
				gate.resolve();
				const [changeResult, moveResult] = await Promise.allSettled([changed, move]);
				expect(changeResult.status).toBe("fulfilled");
				expect(moveResult.status).toBe("rejected");
				expect(child.getSessionFile()).not.toBe(childFile);
				expect(child.getSessionFile()!.startsWith(path.join(testAgentDir, "destination"))).toBe(false);
				expect(await userTexts(childFile)).toEqual(["child before move", "child appended"]);
			} finally {
				gate.resolve();
				registry.unregister("Live");
				await child.close();
				await root.close();
			}
		},
	);

	/** Hold `file`'s lease from another process until the returned release is called. */
	async function holdLeaseElsewhere(file: string): Promise<() => Promise<void>> {
		const script = `
			const { acquireSessionLease } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/session/session-lease.ts"))});
			acquireSessionLease(${JSON.stringify(file)}, { create: false });
			console.log("held");
			await new Promise(resolve => process.stdin.once("data", resolve));
		`;
		const child = Bun.spawn(["bun", "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
		const reader = child.stdout.getReader();
		const { value } = await reader.read();
		expect(new TextDecoder().decode(value)).toContain("held");
		return async () => {
			child.stdin.write("x");
			await child.stdin.end();
			await child.exited;
		};
	}

	/** Whether another process may take `file`'s lease right now. */
	async function leaseFreeElsewhere(file: string): Promise<boolean> {
		const script = `
			const { acquireSessionLease } = await import(${JSON.stringify(path.resolve(import.meta.dir, "../../src/session/session-lease.ts"))});
			try { acquireSessionLease(${JSON.stringify(file)}, { create: false }).release(); console.log("free"); }
			catch { console.log("taken"); }
		`;
		const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "inherit" });
		const out = await new Response(child.stdout).text();
		await child.exited;
		return out.includes("free");
	}

	it("holds every destination slot from the preflight until the move settles", async () => {
		const registry = new AgentRegistry();
		const { session, sourceFile, childSource, destinationDir, destinationFile, destinationArtifacts } =
			await sessionWithOccupiedChildSlot(registry);
		const parkedSlot = path.join(destinationArtifacts, "Child.jsonl");
		await fsp.rm(destinationArtifacts, { recursive: true });
		await Bun.write(destinationFile, "inactive journal\n");
		try {
			// Another process already holds the parked child's slot: refused, untouched.
			const release = await holdLeaseElsewhere(parkedSlot);
			try {
				await expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow();
			} finally {
				await release();
			}
			expect(await fsp.readFile(destinationFile, "utf8")).toBe("inactive journal\n");
			expect(fs.existsSync(destinationArtifacts)).toBe(false);
			expect(session.getSessionFile()).toBe(sourceFile);

			// After the preflight, the slot stays ours until the move settles.
			let freeDuringMove: boolean | undefined;
			const rename = fs.promises.rename.bind(fs.promises);
			const during = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
				if (from === sourceFile) freeDuringMove = await leaseFreeElsewhere(parkedSlot);
				return rename(from, to);
			});
			try {
				await session.moveTo(cwdB, destinationDir);
			} finally {
				during.mockRestore();
			}
			expect(freeDuringMove).toBe(false);
			expect(await fsp.readFile(parkedSlot, "utf8")).toBe("descendant transcript\n");
			expect(fs.existsSync(childSource)).toBe(false);
		} finally {
			registry.unregister("Child");
			await session.close();
		}
	});

	it("moves a lazy root whose first assistant message lands during the preflight", async () => {
		const registry = new AgentRegistry();
		const session = SessionManager.create(cwdA);
		session.setAgentRegistry(registry);
		session.appendMessage({ role: "user", content: "lazy", timestamp: 1 });
		const sourceFile = session.getSessionFile()!;
		expect(fs.existsSync(sourceFile)).toBe(false);
		const sourceArtifacts = sourceFile.slice(0, -6);
		await fsp.mkdir(sourceArtifacts, { recursive: true });
		await Bun.write(path.join(sourceArtifacts, "Parked.jsonl"), "parked\n");
		registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			session: null,
			sessionFile: path.join(sourceArtifacts, "Parked.jsonl"),
			status: "parked",
		});
		const destinationDir = path.join(testAgentDir, "destination");
		const lstat = fs.promises.lstat.bind(fs.promises);
		let wrote = false;
		const during = spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike) => {
			if (!wrote && String(file) === sourceArtifacts) {
				wrote = true;
				session.appendMessage(makeAssistantMessage());
			}
			return lstat(file);
		}) as typeof fs.promises.lstat);
		try {
			await session.moveTo(cwdB, destinationDir);
		} finally {
			during.mockRestore();
			registry.unregister("Parked");
		}
		try {
			expect(wrote).toBe(true);
			const moved = path.join(destinationDir, path.basename(sourceFile));
			expect(session.getSessionFile()).toBe(moved);
			expect(fs.existsSync(sourceFile)).toBe(false);
			expect(hasAssistantEntry(await loadEntriesFromFile(moved))).toBe(true);
		} finally {
			await session.close();
		}
	});

	it("moves the artifacts directory in one rename when a live descendant moves with it", async () => {
		const registry = new AgentRegistry();
		const root = await persistedRoot(registry);
		const child = await liveChild(root, registry);
		const sourceArtifacts = root.getArtifactsDir()!;
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationArtifacts = path.join(destinationDir, path.basename(sourceArtifacts));
		const rename = spyOn(fs.promises, "rename");
		try {
			await root.moveTo(cwdB, destinationDir);
			expect(rename.mock.calls.some(([from, to]) => from === sourceArtifacts && to === destinationArtifacts)).toBe(
				true,
			);
			expect(fs.existsSync(sourceArtifacts)).toBe(false);
			expect(child.getSessionFile()).toBe(path.join(destinationArtifacts, path.basename(child.getSessionFile()!)));
		} finally {
			rename.mockRestore();
			registry.unregister("Live");
			await child.close();
			await root.close();
		}
	});

	it("leaves no destination artifacts directory behind a refused move", async () => {
		const registry = new AgentRegistry();
		const root = await persistedRoot(registry);
		const child = await liveChild(root, registry);
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationArtifacts = path.join(destinationDir, path.basename(root.getArtifactsDir()!));
		const claim = spyOn(child, "claimRelocatedTranscript").mockRejectedValue(new Error("lease denied"));
		try {
			await expect(root.moveTo(cwdB, destinationDir)).rejects.toThrow("lease denied");
			expect(fs.existsSync(destinationArtifacts)).toBe(false);
		} finally {
			claim.mockRestore();
			registry.unregister("Live");
			await child.close();
			await root.close();
		}
	});

	it("flushes a fenced descendant to the name that survives placement in either direction", async () => {
		const registry = new AgentRegistry();
		const root = await persistedRoot(registry);
		const kept = await liveChild(root, registry);
		const keptFile = kept.getSessionFile()!;
		const sourceArtifacts = root.getArtifactsDir()!;
		const destinationDir = path.join(testAgentDir, "destination");
		const destinationArtifacts = path.join(destinationDir, path.basename(sourceArtifacts));
		const keptDestination = path.join(destinationArtifacts, path.basename(keptFile));
		// An occupied destination forces the per-entry merge.
		await fsp.mkdir(destinationArtifacts, { recursive: true });
		await Bun.write(path.join(destinationArtifacts, "unrelated.txt"), "kept\n");
		const failing = path.join(sourceArtifacts, "Failing.jsonl");
		await Bun.write(failing, "failing\n");
		registry.register({
			id: "Failing",
			displayName: "Failing",
			kind: "sub",
			session: null,
			sessionFile: failing,
			status: "parked",
		});
		const link = fs.promises.link.bind(fs.promises);
		const unlink = fs.promises.unlink.bind(fs.promises);
		const gateHeld: boolean[] = [];
		const forward: string[] = [];
		const reverse: string[] = [];
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			if (from === failing) throw Object.assign(new Error("placement failed"), { code: "EIO" });
			return link(from, to);
		});
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
			if (from === failing) throw Object.assign(new Error("placement failed"), { code: "EIO" });
			return copyFile(from, to, mode);
		});
		const unlinkSpy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
			if (file === keptFile || file === keptDestination) {
				const survivor = file === keptFile ? keptDestination : keptFile;
				// Writers in other threads wait on this gate before choosing a name.
				gateHeld.push(FileLock.isHeld(placementGatePath(keptDestination)));
				kept.appendCustomEntry(file === keptFile ? "forward" : "reverse", "once");
				kept.flushSync();
				(file === keptFile ? forward : reverse).push(await Bun.file(survivor).text());
			}
			return unlink(file);
		});
		try {
			await expect(root.moveTo(cwdB, destinationDir)).rejects.toThrow("placement failed");
		} finally {
			linkSpy.mockRestore();
			copySpy.mockRestore();
			unlinkSpy.mockRestore();
			registry.unregister("Failing");
		}
		try {
			expect(gateHeld).toEqual([true, true]);
			expect(forward).toHaveLength(1);
			expect(forward[0]).toContain('"forward"');
			expect(reverse).toHaveLength(1);
			expect(reverse[0]).toContain('"reverse"');
			const entries = await loadEntriesFromFile(keptFile);
			for (const type of ["forward", "reverse"]) {
				expect(entries.filter(entry => entry.type === "custom" && entry.customType === type)).toHaveLength(1);
			}
			expect(await fsp.readFile(path.join(destinationArtifacts, "unrelated.txt"), "utf8")).toBe("kept\n");
		} finally {
			registry.unregister("Live");
			await kept.close();
			await root.close();
		}
	});

	it("moves when two registry refs name the same transcript", async () => {
		const registry = new AgentRegistry();
		const root = await persistedRoot(registry);
		const shared = path.join(root.getArtifactsDir()!, "Shared.jsonl");
		await Bun.write(shared, "shared\n");
		for (const id of ["SharedA", "SharedB"]) {
			registry.register({ id, displayName: id, kind: "sub", session: null, sessionFile: shared, status: "parked" });
		}
		try {
			await root.moveTo(cwdB, path.join(testAgentDir, "destination"));
			expect(await fsp.readFile(path.join(root.getArtifactsDir()!, "Shared.jsonl"), "utf8")).toBe("shared\n");
		} finally {
			registry.unregister("SharedA");
			registry.unregister("SharedB");
			await root.close();
		}
	});
});
