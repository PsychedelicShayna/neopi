import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	pinSessionDefinitionsRoot,
	type SessionDefinitionsRoot,
	trackSessionDefinitionsRoot,
} from "@oh-my-pi/pi-coding-agent/task/session-definitions";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const view = ({ owner, dir }: SessionDefinitionsRoot) => ({ owner, dir });

/** A root manager whose transcript the test moves like a relocation (notice) or `/new` (silent). */
function fakeRoot(sessionFile: string | undefined, sessionId = "conversation-a") {
	let id = sessionId;
	let file = sessionFile;
	const listeners = new Set<(notice: SessionPersistenceNotice) => void>();
	return {
		getSessionId: () => id,
		getSessionFile: () => file,
		onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		relocate(nextId: string, nextFile: string) {
			const from = file!;
			id = nextId;
			file = nextFile;
			for (const cb of listeners) cb({ reason: "open-elsewhere", from, to: nextFile } as SessionPersistenceNotice);
		},
		startNew(nextId: string, nextFile: string | undefined) {
			id = nextId;
			file = nextFile;
		},
	};
}

describe("Session definitions ownership", () => {
	it("follows the root transcript, never an adopted artifact manager", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-session-definitions-"));
		dirs.push(dir);
		const root = SessionManager.create(dir, path.join(dir, "sessions"));
		const child = SessionManager.create(dir, path.join(dir, "sessions"));
		try {
			const rootDefinitions = view(trackSessionDefinitionsRoot(root)());
			const ownDefinitions = view(trackSessionDefinitionsRoot(child)());
			child.adoptArtifactManager(root.getArtifactManager());
			// Adoption moves spills into the root's tree but never the child's Session authority.
			expect(child.getArtifactsDir()).toBe(root.getArtifactsDir());
			expect(view(trackSessionDefinitionsRoot(child)())).toEqual(ownDefinitions);
			expect(ownDefinitions.dir).not.toBe(rootDefinitions.dir);
			// A dispatched child resolves its root's definitions, adopted manager or not.
			expect(view(pinSessionDefinitionsRoot(trackSessionDefinitionsRoot(root))!())).toEqual(rootDefinitions);
		} finally {
			await child.close();
			await root.close();
		}
	});

	it("follows its conversation through relocations without being read in between", () => {
		const root = fakeRoot("/tmp/omp-defs/a.jsonl");
		const foreground = trackSessionDefinitionsRoot(root);
		const child = pinSessionDefinitionsRoot(foreground)!;
		root.relocate("conversation-a-1", "/tmp/omp-defs/a1.jsonl");
		root.relocate("conversation-a-2", "/tmp/omp-defs/a2.jsonl");
		expect(view(child())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/a2" });
		expect(view(foreground())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/a2" });
	});

	it("keeps a child on its conversation when the foreground starts another and relocates it", () => {
		const root = fakeRoot("/tmp/omp-defs/a.jsonl");
		const foreground = trackSessionDefinitionsRoot(root);
		const child = pinSessionDefinitionsRoot(foreground)!;
		// `/new` reuses the manager silently, then the new conversation relocates before any read.
		root.startNew("conversation-b", "/tmp/omp-defs/b.jsonl");
		root.relocate("conversation-b-1", "/tmp/omp-defs/b1.jsonl");
		expect(view(child())).toEqual({ owner: "conversation-a", dir: "/tmp/omp-defs/a" });
		expect(view(foreground())).toEqual({ owner: "conversation-b-1", dir: "/tmp/omp-defs/b1" });
	});

	it("reports no directory for a root without a transcript", () => {
		expect(trackSessionDefinitionsRoot(fakeRoot(undefined))().dir).toBeNull();
	});
});
