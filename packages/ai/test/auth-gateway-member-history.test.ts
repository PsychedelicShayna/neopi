import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthGatewayActivity } from "@oh-my-pi/pi-ai/auth-gateway";

const alice = "fixture-alice-generation";
const bob = "fixture-bob-generation";

function terminalOutcome(requestId: string) {
	return {
		requestId,
		at: 1,
		route: "/v1/chat/completions",
		model: null,
		provider: null,
		status: "succeeded",
		httpStatus: 200,
		reason: null,
		priceDisposition: "unknown",
		attempts: 0,
		tokens: null,
		estimatedUsd: null,
		billedUsd: null,
	} as const;
}

test("member history survives other members' owner-journal rollover and is discarded on retirement", () => {
	const activity = new AuthGatewayActivity();
	try {
		activity.setActiveMembers(new Set([alice, bob]));
		for (let i = 0; i < 52; i++) activity.record(terminalOutcome(`alice-${i}`), alice, "alice", null);
		const aliceRecent = Array.from({ length: 50 }, (_, i) => `alice-${51 - i}`);
		expect(activity.forMember(alice).map(row => row.requestId)).toEqual(aliceRecent);
		expect(activity.query({ requestId: "alice-0" })).toMatchObject([{ key: "alice" }]);

		for (let i = 0; i < 4097; i++) activity.record(terminalOutcome(`bob-${i}`), bob, "bob", null);
		expect(activity.query({ key: "alice" })).toEqual([]);
		expect(activity.query({ requestId: "bob-0" })).toEqual([]);
		expect(activity.query({ requestId: "bob-1" })).toMatchObject([{ key: "bob" }]);
		expect(activity.forMember(alice).map(row => row.requestId)).toEqual(aliceRecent);
		expect(activity.forMember(bob).map(row => row.requestId)).toEqual(
			Array.from({ length: 50 }, (_, i) => `bob-${4096 - i}`),
		);

		activity.setActiveMembers(new Set([alice]));
		activity.record(terminalOutcome("bob-late"), bob, "bob", null);
		expect(activity.forMember(bob)).toEqual([]);
		expect(activity.query({ key: "bob" }).slice(0, 2)).toMatchObject([
			{ requestId: "bob-late", key: "bob" },
			{ requestId: "bob-4096", key: "bob" },
		]);
		// Re-registering the same identity distinguishes physical pruning from a read-time filter.
		activity.setActiveMembers(new Set([alice, bob]));
		expect(activity.forMember(bob)).toEqual([]);
		expect(activity.forMember(alice).map(row => row.requestId)).toEqual(aliceRecent);
	} finally {
		activity.close();
	}
});

test("reopening preserves private history without backfilling legacy owner outcomes", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "auth-gateway-member-history-"));
	const file = path.join(dir, "activity.sqlite");
	try {
		const legacy = new Database(file);
		try {
			legacy.run(`CREATE TABLE gateway_outcomes (
				request_id TEXT NOT NULL UNIQUE, member_id TEXT, key_name TEXT, model TEXT, outcome TEXT NOT NULL
			) STRICT`);
			legacy.run("INSERT INTO gateway_outcomes VALUES (?, ?, ?, ?, ?)", [
				"legacy",
				alice,
				"alice",
				null,
				JSON.stringify(terminalOutcome("legacy")),
			]);
		} finally {
			legacy.close();
		}

		const first = await AuthGatewayActivity.open(file);
		try {
			first.setActiveMembers(new Set([alice]));
			expect(first.forMember(alice)).toEqual([]);
			expect(first.query({ requestId: "legacy" })).toMatchObject([{ requestId: "legacy", key: "alice" }]);
			first.record(terminalOutcome("current"), alice, "alice", null);
		} finally {
			first.close();
		}

		const reopened = await AuthGatewayActivity.open(file);
		try {
			expect(reopened.forMember(alice)).toEqual([]);
			reopened.setActiveMembers(new Set([alice]));
			expect(reopened.forMember(alice)).toMatchObject([{ requestId: "current" }]);
			expect(reopened.query({ key: "alice" }).map(row => row.requestId)).toEqual(["current", "legacy"]);
		} finally {
			reopened.close();
		}
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
