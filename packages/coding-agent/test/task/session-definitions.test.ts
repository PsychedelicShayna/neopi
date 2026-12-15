import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionJournalEvent } from "@oh-my-pi/pi-coding-agent/session/session-journal-events";
import type { SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { artifactsDirectoryFor, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	pinSessionDefinitionsRoot,
	type SessionDefinitionsRoot,
	trackSessionDefinitionsRoot,
} from "@oh-my-pi/pi-coding-agent/task/session-definitions";

const dirs: string[] = [];
const disposers: (() => void)[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const view = ({ owner, dir }: SessionDefinitionsRoot) => ({ owner, dir });

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-session-definitions-"));
	dirs.push(dir);
	return dir;
}

/** Track `manager` for the test's lifetime and return the foreground provider. */
function track(manager: Parameters<typeof trackSessionDefinitionsRoot>[0]): () => SessionDefinitionsRoot {
	const tracker = trackSessionDefinitionsRoot(manager);
	disposers.push(tracker.dispose);
	return tracker.root;
}

/**
 * A root manager the test changes the way SessionManager does: a relocation
 * (new id, persistence notice, then a journal identity event), an explicit
 * move (same id, journal identity event) or `/new` (new id, journal identity event).
 */
function fakeRoot(sessionFile: string | undefined, sessionId = "conversation-a") {
	let id = sessionId;
	let file = sessionFile;
	const noticeListeners = new Set<(notice: SessionPersistenceNotice) => void>();
	const journalListeners = new Set<(event: SessionJournalEvent) => void>();
	const identity = () => {
		for (const cb of journalListeners)
			cb({ type: "journal_state", reason: "identity", sessionId: id, sessionFile: file ?? null, leafId: null });
	};
	return {
		getSessionId: () => id,
		getSessionFile: () => file,
		onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void) {
			noticeListeners.add(cb);
			return () => noticeListeners.delete(cb);
		},
		subscribeJournal(cb: (event: SessionJournalEvent) => void) {
			journalListeners.add(cb);
			return () => journalListeners.delete(cb);
		},
		listenerCount: () => noticeListeners.size + journalListeners.size,
		/** Notice listeners registered before the tracker run first, as in SessionManager. */
		onNoticeFirst(cb: (notice: SessionPersistenceNotice) => void) {
			const rest = [...noticeListeners];
			noticeListeners.clear();
			noticeListeners.add(cb);
			for (const listener of rest) noticeListeners.add(listener);
		},
		relocate(nextId: string, nextFile: string) {
			const from = file!;
			id = nextId;
			file = nextFile;
			for (const cb of noticeListeners) cb({ reason: "open-elsewhere", from, to: nextFile });
			identity();
		},
		move(nextFile: string) {
			file = nextFile;
			identity();
		},
		startNew(nextId: string, nextFile: string | undefined) {
			id = nextId;
			file = nextFile;
			identity();
		},
	};
}

describe("Session definitions ownership", () => {
	it("follows the root transcript, never an adopted artifact manager", async () => {
		const dir = tempDir();
		const root = SessionManager.create(dir, path.join(dir, "sessions"));
		const child = SessionManager.create(dir, path.join(dir, "sessions"));
		try {
			const rootDefinitions = view(track(root)());
			const ownDefinitions = view(track(child)());
			child.adoptArtifactManager(root.getArtifactManager());
			// Adoption moves spills into the root's tree but never the child's Session authority.
			expect(child.getArtifactsDir()).toBe(root.getArtifactsDir());
			expect(view(track(child)())).toEqual(ownDefinitions);
			expect(ownDefinitions.dir).not.toBe(rootDefinitions.dir);
			// A dispatched child resolves its root's definitions, adopted manager or not.
			expect(view(pinSessionDefinitionsRoot(track(root))!())).toEqual(rootDefinitions);
		} finally {
			await child.close();
			await root.close();
		}
	});

	it("keeps a child and its nested spawn on the root through explicit /move, but not past /new", async () => {
		const dir = tempDir();
		const root = SessionManager.create(dir, path.join(dir, "sessions"));
		try {
			await root.ensureOnDisk();
			const owner = root.getSessionId();
			const foreground = track(root);
			const child = pinSessionDefinitionsRoot(foreground)!;
			// A nested spawn forwards its parent's pinned provider unchanged.
			const nested = pinSessionDefinitionsRoot(child)!;
			expect(nested).toBe(child);

			// Two moves in a row, with nothing reading in between.
			fs.mkdirSync(path.join(dir, "moved-1"));
			fs.mkdirSync(path.join(dir, "moved-2"));
			await root.moveTo(path.join(dir, "moved-1"), path.join(dir, "sessions-1"));
			await root.moveTo(path.join(dir, "moved-2"), path.join(dir, "sessions-2"));
			const moved = { owner, dir: artifactsDirectoryFor(root.getSessionFile()) };
			expect(moved.dir!.startsWith(path.join(dir, "sessions-2"))).toBe(true);
			expect(view(child())).toEqual(moved);
			expect(view(nested())).toEqual(moved);

			await root.newSession();
			expect(view(child())).toEqual(moved);
			expect(view(foreground())).toEqual({
				owner: root.getSessionId(),
				dir: artifactsDirectoryFor(root.getSessionFile()),
			});
			expect(root.getSessionId()).not.toBe(owner);
		} finally {
			await root.close();
		}
	});

	it("follows its conversation through relocations without being read in between", () => {
		const root = fakeRoot("/tmp/omp-defs/a.jsonl");
		const foreground = track(root);
		const child = pinSessionDefinitionsRoot(foreground)!;
		root.relocate("conversation-a-1", "/tmp/omp-defs/a1.jsonl");
		root.move("/tmp/omp-defs/moved/a1.jsonl");
		root.relocate("conversation-a-2", "/tmp/omp-defs/moved/a2.jsonl");
		expect(view(child())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/moved/a2" });
		expect(view(foreground())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/moved/a2" });
	});

	it("stays on its conversation when an earlier notice observer reads mid-relocation", () => {
		const root = fakeRoot("/tmp/omp-defs/a.jsonl");
		const foreground = track(root);
		const child = pinSessionDefinitionsRoot(foreground)!;
		root.onNoticeFirst(() => foreground());
		root.relocate("conversation-a-1", "/tmp/omp-defs/a1.jsonl");
		expect(view(child())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/a1" });
	});

	it("keeps a child on its conversation when the foreground starts another and relocates it", () => {
		const root = fakeRoot("/tmp/omp-defs/a.jsonl");
		const foreground = track(root);
		const child = pinSessionDefinitionsRoot(foreground)!;
		root.startNew("conversation-b", "/tmp/omp-defs/b.jsonl");
		root.relocate("conversation-b-1", "/tmp/omp-defs/b1.jsonl");
		root.move("/tmp/omp-defs/moved/b1.jsonl");
		expect(view(child())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/a" });
		expect(view(foreground())).toEqual({ owner: "conversation-b", dir: "/tmp/omp-defs/moved/b1" });
	});

	it("stops following the manager once disposed", () => {
		const root = fakeRoot("/tmp/omp-defs/a.jsonl");
		const tracker = trackSessionDefinitionsRoot(root);
		expect(root.listenerCount()).toBe(2);
		tracker.dispose();
		expect(root.listenerCount()).toBe(0);
		root.move("/tmp/omp-defs/moved/a.jsonl");
		expect(view(tracker.root())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/a" });
	});

	it("an AgentSession that tracks its own root stops following the manager on dispose", async () => {
		const dir = tempDir();
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Test model not found");
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		const manager = SessionManager.inMemory();
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["t"], tools: [], messages: [] } }),
			sessionManager: manager,
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage, path.join(dir, "models.yml")),
		});
		const released: string[] = [];
		const subscribeJournal = manager.subscribeJournal.bind(manager);
		const onPersistenceNotice = manager.onPersistenceNotice.bind(manager);
		manager.subscribeJournal = listener => {
			const off = subscribeJournal(listener);
			return () => {
				released.push("journal");
				off();
			};
		};
		manager.onPersistenceNotice = cb => {
			const off = onPersistenceNotice(cb);
			return () => {
				released.push("notice");
				off();
			};
		};
		try {
			// Bare sessions start tracking on first use.
			session.getSessionDefinitionsRoot();
			expect(released).toEqual([]);
			await session.dispose();
			expect(released.sort()).toEqual(["journal", "notice"]);
		} finally {
			authStorage.close();
		}
	});

	it("reports no directory for a root without a transcript", () => {
		expect(track(fakeRoot(undefined))().dir).toBeNull();
	});
});
