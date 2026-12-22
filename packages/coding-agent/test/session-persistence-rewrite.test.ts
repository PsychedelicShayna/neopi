import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import { TempDir } from "@oh-my-pi/pi-utils";

type ToolResultMessage = Extract<AgentMessage, { role: "toolResult" }>;

const OVERSIZED = "x".repeat(600_000);

/** A data property literally named `__proto__`, as `JSON.parse` creates it. */
function protoKeyRecord(fields: [string, unknown][]): Record<string, unknown> {
	const record: Record<string, unknown> = {};
	for (const [key, value] of fields) {
		Object.defineProperty(record, key, { value, writable: true, enumerable: true, configurable: true });
	}
	return record;
}

function toolResultEntry(details: unknown): SessionMessageEntry {
	const message: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "tc1",
		toolName: "task",
		content: [{ type: "text", text: "done" }],
		details,
		isError: false,
		timestamp: 0,
	};
	return { type: "message", id: "entry-1", parentId: null, timestamp: new Date(0).toISOString(), message };
}

describe("session persistence rewrite", () => {
	it("preserves a clean tool detail's JSON projection when it contains NaN fields or array items", () => {
		using tempDir = TempDir.createSync("@session-persistence-rewrite-");
		const blobStore = new BlobStore(tempDir.path());
		class Details {
			measurement = Number.NaN;
			samples = [Number.NaN];

			toJSON() {
				return { status: "unavailable" };
			}
		}
		const entry = toolResultEntry(new Details());
		const persisted = prepareEntryForPersistence(entry, blobStore);

		expect(JSON.parse(JSON.stringify(persisted)).message.details).toEqual({ status: "unavailable" });
		expect(persisted).toBe(entry);
	});

	it("keeps an own __proto__ key as data on either side of the first rewritten field", () => {
		using tempDir = TempDir.createSync("@session-persistence-rewrite-");
		const blobStore = new BlobStore(tempDir.path());
		const marker = { source: "extension" };
		const before = toolResultEntry(
			protoKeyRecord([
				["__proto__", marker],
				["jsonlEvents", [{ type: "event" }]],
				["summary", "kept"],
			]),
		);
		const after = toolResultEntry(
			protoKeyRecord([
				["output", OVERSIZED],
				["__proto__", marker],
				["summary", "kept"],
			]),
		);

		const beforeLine = JSON.parse(JSON.stringify(prepareEntryForPersistence(before, blobStore)));
		const afterLine = JSON.parse(JSON.stringify(prepareEntryForPersistence(after, blobStore)));

		// `JSON.parse` keeps `__proto__` as an own data key, so these compare the line itself.
		expect(Object.keys(beforeLine.message.details)).toEqual(["__proto__", "summary"]);
		expect(Object.hasOwn(beforeLine.message.details, "__proto__")).toBe(true);
		expect(beforeLine.message.details.__proto__).toEqual(marker);
		expect(Object.keys(afterLine.message.details)).toEqual(["output", "__proto__", "summary"]);
		expect(afterLine.message.details.__proto__).toEqual(marker);
		expect(afterLine.message.details.output.length).toBeLessThan(OVERSIZED.length);
	});

	it("rewrites only the dirty path, sharing clean subtrees and leaving the live entry intact", () => {
		using tempDir = TempDir.createSync("@session-persistence-rewrite-");
		const blobStore = new BlobStore(tempDir.path());
		const clean = { nested: [{ id: 1 }, { id: 2 }] };
		const smallFile = { path: "small.txt" };
		const file = { path: "big.txt", content: OVERSIZED, lineCount: 1 };
		const entry = toolResultEntry({ clean, files: [smallFile, file] });

		const persisted = prepareEntryForPersistence(entry, blobStore) as SessionMessageEntry;
		const details = (persisted.message as ToolResultMessage).details as {
			clean: unknown;
			files: { path: string; content?: string; lineCount?: number }[];
		};

		expect(persisted).not.toBe(entry);
		expect(details.clean).toBe(clean);
		expect(details.files[0]).toBe(smallFile);
		const truncated = details.files[1];
		expect(truncated.content?.endsWith("[Session persistence truncated large content]")).toBe(true);
		expect(truncated.lineCount).toBe(truncated.content?.split("\n").length);
		expect(file.content).toBe(OVERSIZED);
		expect(file.lineCount).toBe(1);

		const cleanEntry = toolResultEntry({ clean });
		expect(prepareEntryForPersistence(cleanEntry, blobStore)).toBe(cleanEntry);
	});
});
