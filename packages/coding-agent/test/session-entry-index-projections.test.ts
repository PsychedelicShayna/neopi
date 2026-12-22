/**
 * The active-branch projections on `SessionEntryIndex` (message persistence
 * keys, credential pins) must stay O(1) across ordinary appends — including the
 * non-message entries a tool call writes and off-branch late-usage markers —
 * while matching a from-scratch scan of the branch after every move.
 */
import { describe, expect, it, spyOn } from "bun:test";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionEntryIndex, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { createAssistantMessage } from "./helpers/agent-session-setup";

let nextId = 0;
const iso = (ms: number) => new Date(ms).toISOString();

function userEntry(parentId: string | null, text: string, timestamp: number): SessionMessageEntry {
	return {
		type: "message",
		id: `m${nextId++}`,
		parentId,
		timestamp: iso(timestamp),
		message: userMessage(text, timestamp),
	};
}

function assistantEntry(parentId: string | null, timestamp: number): SessionMessageEntry {
	const message = createAssistantMessage(`reply ${timestamp}`);
	message.timestamp = timestamp;
	return { type: "message", id: `m${nextId++}`, parentId, timestamp: iso(timestamp), message };
}

function customEntry(parentId: string | null, activeLeafId?: string | null): SessionEntry {
	return {
		type: "custom",
		id: `c${nextId++}`,
		parentId,
		timestamp: iso(0),
		customType: "tool_execution_start",
		data: {},
		...(activeLeafId === undefined ? {} : { activeLeafId }),
	} as SessionEntry;
}

function pinEntry(parentId: string | null, provider: string, hash: string, timestamp: number): SessionEntry {
	return { type: "credential_pin", id: `p${nextId++}`, parentId, timestamp: iso(timestamp), provider, hash };
}

function labelEntry(parentId: string | null, targetId: string): SessionEntry {
	return { type: "label", id: `l${nextId++}`, parentId, timestamp: iso(0), targetId, label: "mark" };
}

function userMessage(text: string, timestamp: number): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function textOf(entry: SessionMessageEntry): string | undefined {
	const content = (entry.message as UserMessage).content;
	return typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : undefined;
}

function keyOf(entry: SessionMessageEntry): string {
	return sessionMessagePersistenceKey(entry.message)!;
}

describe("SessionEntryIndex active-branch projections", () => {
	it("advances a warmed key index across non-message and late-usage entries without rescanning", () => {
		const index = new SessionEntryIndex();
		const first = userEntry(null, "first", 1_000);
		index.insert(first);
		expect(index.hasBranchMessage(keyOf(first))).toBe(true);

		const branchView = spyOn(index, "branchView");
		try {
			const start = customEntry(first.id);
			index.insert(start);
			const pin = pinEntry(start.id, "anthropic", "hash-a", 1_001);
			index.insert(pin);
			const label = labelEntry(pin.id, first.id);
			index.insert(label);
			const reply = assistantEntry(label.id, 1_002);
			index.insert(reply);
			// Late usage / off-branch append: physically appended elsewhere, replays
			// to the active leaf. The manager detaches issued branch views first.
			const lateUsage = customEntry(first.id, reply.id);
			index.detachBranchView();
			index.insert(lateUsage);
			expect(index.leafId()).toBe(reply.id);
			const next = userEntry(reply.id, "next", 1_003);
			index.insert(next);

			expect(index.hasBranchMessage(keyOf(first))).toBe(true);
			expect(index.hasBranchMessage(keyOf(reply))).toBe(true);
			expect(index.hasBranchMessage(keyOf(next))).toBe(true);
			expect(index.findBranchMessage(keyOf(reply), () => true)).toBe(reply);
			expect(index.credentialPinHash("anthropic")).toBe("hash-a");
			// The pin projection was cold: it seeded once, and nothing else rescanned.
			expect(branchView).toHaveBeenCalledTimes(1);
		} finally {
			branchView.mockRestore();
		}
	});

	it("drops later messages after the leaf moves back and rebuilds from the new branch", () => {
		const index = new SessionEntryIndex();
		const first = userEntry(null, "first", 2_000);
		const second = userEntry(first.id, "second", 2_001);
		index.insert(first);
		index.insert(second);
		expect(index.hasBranchMessage(keyOf(second))).toBe(true);

		index.setLeaf(first.id);
		expect(index.hasBranchMessage(keyOf(second))).toBe(false);
		expect(index.hasBranchMessage(keyOf(first))).toBe(true);

		const sibling = userEntry(first.id, "sibling", 2_002);
		index.insert(sibling);
		expect(index.hasBranchMessage(keyOf(sibling))).toBe(true);
		expect(index.hasBranchMessage(keyOf(second))).toBe(false);
	});

	it("keeps a branch off the projection when the leaf jumps to an unrelated entry", () => {
		const index = new SessionEntryIndex();
		const root = userEntry(null, "root", 3_000);
		const left = userEntry(root.id, "left", 3_001);
		index.insert(root);
		index.insert(left);
		expect(index.hasBranchMessage(keyOf(left))).toBe(true);
		// A new leaf whose parent is not the old leaf moves to a sibling branch.
		const right = userEntry(root.id, "right", 3_002);
		index.insert(right);
		expect(index.hasBranchMessage(keyOf(left))).toBe(false);
		expect(index.hasBranchMessage(keyOf(right))).toBe(true);
	});

	it("returns the newest same-key entry that matches", () => {
		const index = new SessionEntryIndex();
		const older = userEntry(null, "same", 4_000);
		const newer = userEntry(older.id, "different", 4_000);
		const newest = userEntry(newer.id, "same", 4_000);
		index.insert(older);
		index.insert(newer);
		expect(keyOf(older)).toBe(keyOf(newest));
		expect(index.hasBranchMessage(keyOf(older))).toBe(true);
		index.insert(newest);

		expect(index.findBranchMessage(keyOf(older), entry => textOf(entry) === "same")).toBe(newest);
		expect(index.findBranchMessage(keyOf(older), entry => textOf(entry) === "different")).toBe(newer);
		expect(index.findBranchMessage(keyOf(older), () => false)).toBeUndefined();
		expect(index.findBranchMessage("user:missing:", () => true)).toBeUndefined();
	});

	it("keeps incremental credential pins equal to a fresh scan", () => {
		const index = new SessionEntryIndex();
		const entries: SessionEntry[] = [];
		const add = (entry: SessionEntry) => {
			entries.push(entry);
			index.insert(entry);
		};
		const root = userEntry(null, "root", 5_000);
		add(root);
		expect(index.credentialPins().size).toBe(0);
		const pin = pinEntry(root.id, "anthropic", "hash-a", 5_001);
		add(pin);
		const reply = assistantEntry(pin.id, 5_100);
		add(reply);
		const repin = pinEntry(reply.id, "anthropic", "hash-b", 5_200);
		add(repin);
		const later = assistantEntry(repin.id, 5_300);
		add(later);

		const fresh = new SessionEntryIndex();
		fresh.rebuild(entries);
		expect(index.credentialPins()).toEqual(fresh.credentialPins());
		expect(index.credentialPins().get("anthropic")).toEqual({ hash: "hash-b", lastUsedAt: 5_300 });
		// Callers get a copy: mutating it must not leak into the projection.
		index.credentialPins().get("anthropic")!.lastUsedAt = 0;
		expect(index.credentialPins().get("anthropic")?.lastUsedAt).toBe(5_300);

		index.setLeaf(reply.id);
		expect(index.credentialPinHash("anthropic")).toBe("hash-a");
		expect(index.credentialPins().get("anthropic")?.lastUsedAt).toBe(5_100);
	});
});

describe("SessionManager branch message lookups", () => {
	it("tracks off-branch appends with and without preserving the active leaf", () => {
		const manager = SessionManager.inMemory();
		const first = userMessage("one", 6_000);
		const firstId = manager.appendMessage(first);
		const second = userMessage("two", 6_001);
		manager.appendMessage(second);
		const firstKey = sessionMessagePersistenceKey(first)!;
		const secondKey = sessionMessagePersistenceKey(second)!;
		expect(manager.hasBranchMessage(secondKey)).toBe(true);

		const offBranch = userMessage("off", 6_002);
		manager.appendMessageToBranch(offBranch, firstId);
		expect(manager.hasBranchMessage(sessionMessagePersistenceKey(offBranch)!)).toBe(false);
		expect(manager.hasBranchMessage(secondKey)).toBe(true);

		const selected = userMessage("sel", 6_003);
		manager.appendMessageToBranch(selected, firstId, { preserveActiveLeaf: false });
		expect(manager.hasBranchMessage(sessionMessagePersistenceKey(selected)!)).toBe(true);
		expect(manager.hasBranchMessage(firstKey)).toBe(true);
		expect(manager.hasBranchMessage(secondKey)).toBe(false);
	});

	it("drops the key index when entries are rewritten in place", async () => {
		const manager = SessionManager.inMemory();
		const message = userMessage("a", 7_000);
		manager.appendMessage(message);
		const oldKey = sessionMessagePersistenceKey(message)!;
		expect(manager.hasBranchMessage(oldKey)).toBe(true);
		const entry = manager.getBranch().at(-1) as SessionMessageEntry;
		entry.message = userMessage("a", 7_001);
		await manager.rewriteEntries();
		expect(manager.hasBranchMessage(oldKey)).toBe(false);
		expect(manager.hasBranchMessage(sessionMessagePersistenceKey(entry.message)!)).toBe(true);
	});
});

describe("buildSessionContext with a migrated v1 compaction", () => {
	it("emits the summary and later messages when the kept index pointed at the header", () => {
		const entries = [
			{ type: "session", id: "header", version: 1, timestamp: iso(0), cwd: "/tmp" },
			{
				type: "message",
				timestamp: iso(1),
				message: { role: "user", content: [{ type: "text", text: "old" }], timestamp: 1 },
			},
			{ type: "compaction", timestamp: iso(2), summary: "summary", firstKeptEntryIndex: 0, tokensBefore: 10 },
			{
				type: "message",
				timestamp: iso(3),
				message: { role: "user", content: [{ type: "text", text: "new" }], timestamp: 3 },
			},
		] as unknown as Parameters<typeof migrateSessionEntries>[0];
		migrateSessionEntries(entries);
		const sessionEntries = entries.filter(entry => entry.type !== "session") as SessionEntry[];
		const compaction = sessionEntries.find(entry => entry.type === "compaction");
		expect(compaction && "firstKeptEntryId" in compaction).toBe(false);

		const index = new SessionEntryIndex();
		index.rebuild(sessionEntries);
		const context = buildSessionContext(sessionEntries, index.leafId(), index.entriesById(), {
			branch: index.branchView(),
		});
		expect(context.messages.map(message => message.role)).toEqual(["compactionSummary", "user"]);
		expect((context.messages[1] as UserMessage).content).toEqual([{ type: "text", text: "new" }]);
	});
});
