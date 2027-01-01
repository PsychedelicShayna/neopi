import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import {
	listAllSessionsForPicker,
	listSessions,
	listSessionsForPicker,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { SessionSelectorComponent } from "@oh-my-pi/pi-tui/overlays/session-selector";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { getConfigRootDir, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { makeAssistantMessage } from "../session-manager/helpers";

/**
 * The resume picker opens on rows built from history.db titles, before any
 * session file is read, then completes with the full scan, which backfills
 * the titles the index lacks.
 */
describe("resume picker title index", () => {
	let testAgentDir: string;
	let cwd: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousKeybindings = getKeybindings();

	beforeAll(async () => {
		await initTheme(false);
		setKeybindings(KeybindingsManager.inMemory());
	});

	afterAll(() => setKeybindings(previousKeybindings));

	beforeEach(() => {
		testAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-picker-titles-"));
		cwd = path.join(testAgentDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		setAgentDir(testAgentDir);
	});

	afterEach(() => {
		// Windows cannot delete the open history.db.
		closeSessionIndex();
		if (originalAgentDir) {
			setAgentDir(originalAgentDir);
		} else {
			setAgentDir(path.join(getConfigRootDir(), "agent"));
			delete process.env.PI_CODING_AGENT_DIR;
		}
		removeSyncWithRetries(testAgentDir);
	});

	async function createSession(title?: string): Promise<string> {
		const session = SessionManager.create(cwd);
		session.appendMessage({ role: "user", content: `prompt for ${title ?? "untitled"}`, timestamp: 1 });
		if (title) await session.setSessionName(title, "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const file = session.getSessionFile();
		if (!file) throw new Error("session did not materialize");
		await session.close();
		return file;
	}

	function storageFailingTranscript(file: string, code: string): FileSessionStorage {
		const storage = new FileSessionStorage();
		const read = storage.readTextSlices.bind(storage);
		spyOn(storage, "readTextSlices").mockImplementation((target, head, tail) =>
			target === file
				? Promise.reject(Object.assign(new Error(`${code}: could not read transcript`), { code }))
				: read(target, head, tail),
		);
		return storage;
	}

	it("distinguishes a missing folder from a failed folder picker scan", async () => {
		const folderDir = path.join(testAgentDir, "folder-sessions");
		expect((await SessionManager.listForPicker(cwd, folderDir, undefined, "directory")).sessions).toEqual([]);

		await Bun.write(folderDir, "not a directory");
		await expect(SessionManager.listForPicker(cwd, folderDir, undefined, "directory")).rejects.toMatchObject({
			code: "ENOTDIR",
		});
		expect(await SessionManager.list(cwd, folderDir)).toEqual([]);
	});

	it("keeps sessions from a readable folder when the sibling worktree cannot be read", async () => {
		const saved = await createSession("Readable worktree session");
		const badSibling = path.join(testAgentDir, "broken-sibling");
		await Bun.write(badSibling, "not a directory");
		const result = await listSessionsForPicker(path.dirname(saved), new FileSessionStorage(), new Set(), [
			badSibling,
		]);
		expect(result.sessions.map(session => session.path)).toEqual([saved]);
		expect(result.readError).toContain("broken-sibling");
		expect(await result.complete).toMatchObject({
			sessions: [expect.objectContaining({ path: saved })],
			readError: expect.stringContaining("broken-sibling"),
		});
	});

	it("distinguishes a missing sessions root from a failed all-projects picker scan", async () => {
		const sessionsRoot = getSessionsDir();
		expect((await SessionManager.listAllForPicker()).sessions).toEqual([]);

		await Bun.write(sessionsRoot, "not a directory");
		await expect(SessionManager.listAllForPicker()).rejects.toMatchObject({ code: "ENOTDIR" });
		expect(await SessionManager.listAll()).toEqual([]);
	});

	it("lists indexed titles without reading session files, then completes with the full scan", async () => {
		const titled = await createSession("Indexed title");
		const untitled = await createSession();
		// Unreadable now: only the index can still name this session.
		fs.truncateSync(titled, 0);

		const listing = await SessionManager.listForPicker(cwd);

		expect(listing.sessions.map(session => [session.path, session.title])).toEqual([[titled, "Indexed title"]]);
		expect((await listing.complete).sessions.map(session => session.path)).toEqual([untitled]);
	});

	it("shows a standalone folder error when no unindexed transcript can be read", async () => {
		const broken = await createSession();
		const storage = storageFailingTranscript(broken, "EACCES");
		const folder = path.dirname(broken);
		expect(await listSessions(folder, storage)).toEqual([]);

		const listing = await listSessionsForPicker(folder, storage, new Set());
		// The standalone launcher uses these initial fields to distinguish failure from clean emptiness.
		expect(listing.sessions).toEqual([]);
		expect(listing.readError).toContain("EACCES");
		const selector = new SessionSelectorComponent(
			listing.sessions,
			() => {},
			() => {},
			{
				completeSessions: listing.complete,
				folderReadError: listing.readError,
				standalone: true,
			},
		);
		try {
			await listing.complete;
			const screen = Bun.stripANSI(selector.render(120).join("\n"));
			expect(screen).toContain("Could not list sessions in the current folder: EACCES");
			expect(screen).not.toContain("Send a message to save a session here");
		} finally {
			selector.dispose();
		}
	});

	it.each([true, false])(
		"replaces an unreadable indexed row after an all-projects scan (healthy row: %s)",
		async healthy => {
			const broken = await createSession("Stale indexed title");
			if (healthy) await createSession();
			// Prime the best-effort metadata cache without changing the file's stat identity.
			const cached = await listSessions(path.dirname(broken), new FileSessionStorage());
			expect(cached.map(row => row.path)).toContain(broken);
			const listing = await listAllSessionsForPicker(storageFailingTranscript(broken, "EIO"), new Set());
			expect(listing.sessions.map(session => session.path)).toEqual([broken]);
			const selector = new SessionSelectorComponent(
				[],
				() => {},
				() => {},
				{ allSessions: listing },
			);
			try {
				selector.handleInput("\t");
				expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain("Stale indexed title");
				await listing.complete;
				const screen = Bun.stripANSI(selector.render(120).join("\n"));
				expect(screen).not.toContain("Stale indexed title");
				if (healthy) {
					expect(screen).toContain("prompt for untitled");
					expect(screen).toContain("Some sessions could not be read: EIO");
				} else {
					expect(screen).toContain("Could not list sessions across all projects: EIO");
					expect(screen).not.toContain("No saved sessions yet");
				}
			} finally {
				selector.dispose();
			}
		},
	);

	it("treats a transcript that disappears before its read as a clean miss", async () => {
		const gone = await createSession();
		const listing = await listSessionsForPicker(
			path.dirname(gone),
			storageFailingTranscript(gone, "ENOENT"),
			new Set(),
		);
		expect(listing.sessions).toEqual([]);
		expect(listing.readError).toBeUndefined();
	});

	it("reports a failed gap read without losing the transcript's readable header", async () => {
		const folder = SessionManager.getDefaultSessionDir(cwd);
		const id = Bun.randomUUIDv7();
		const timestamp = "2026-10-15T00:00:00.000Z";
		const file = path.join(folder, `2026-10-15T00-00-00-000Z_${id}.jsonl`);
		await Bun.write(
			file,
			`${JSON.stringify({ type: "session", version: 4, id, timestamp, cwd, title: "Readable header" })}\n` +
				`${JSON.stringify({ type: "custom", data: "x".repeat(8192) })}\n`,
		);
		const storage = new FileSessionStorage();
		spyOn(storage, "scanLines").mockRejectedValue(
			Object.assign(new Error("EIO: could not read transcript gap"), { code: "EIO" }),
		);
		// The best-effort scan keeps header evidence, but its cache must not hide the error from the picker.
		expect((await listSessions(folder, storage)).map(row => row.title)).toEqual(["Readable header"]);
		const listing = await listSessionsForPicker(folder, storage, new Set());
		expect(listing.sessions.map(row => row.title)).toEqual(["Readable header"]);
		expect(listing.readError).toContain("EIO: could not read transcript gap");
	});

	it("backfills header titles the index lacks, so the next listing starts with them", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd);
		fs.mkdirSync(sessionDir, { recursive: true });
		const id = Bun.randomUUIDv7();
		const legacy = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const header = { type: "session", version: 4, id, timestamp: "2024-01-01T00:00:00.000Z", cwd, title: "Legacy" };
		fs.writeFileSync(legacy, `${JSON.stringify(header)}\n`);

		// Nothing indexed: the first listing waits for the full scan.
		const first = await SessionManager.listForPicker(cwd);
		expect(first.sessions.map(session => session.title)).toEqual(["Legacy"]);
		await first.complete;

		fs.truncateSync(legacy, 0);
		const second = await SessionManager.listForPicker(cwd);
		expect(second.sessions.map(session => [session.path, session.title, session.created.toISOString()])).toEqual([
			[legacy, "Legacy", "2024-01-01T00:00:00.000Z"],
		]);
	});

	it("leaves side panel chats out of both picker passes and out of --continue", async () => {
		const terminal = await createSession("Terminal chat");
		process.env.PI_SESSION_ORIGIN = "chrome";
		try {
			await createSession("Panel chat");
		} finally {
			delete process.env.PI_SESSION_ORIGIN;
		}

		const listing = await SessionManager.listForPicker(cwd);
		expect(listing.sessions.map(session => session.path)).toEqual([terminal]);
		expect((await listing.complete).sessions.map(session => session.path)).toEqual([terminal]);
		const resumed = await SessionManager.continueRecent(cwd);
		expect(resumed.getSessionFile()).toBe(terminal);
		await resumed.close();
	});
});
