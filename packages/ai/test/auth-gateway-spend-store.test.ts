import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthGatewaySpendCap,
	type AuthGatewaySpendCharge,
	AuthGatewaySpendFileStore,
	type AuthGatewaySpendReservation,
	AuthGatewaySpendLedger,
	AuthGatewayMemorySpendStore,
	spendWindowStart,
} from "@oh-my-pi/pi-ai/auth-gateway";

const DAY: AuthGatewaySpendCap = { limitUsd: 1, period: "day" };

/** `costUsd` as a catalog estimate, all on the input side. */
function cost(costUsd: number): AuthGatewaySpendCharge {
	return { estimatedInputUsd: costUsd, estimatedOutputUsd: 0 };
}

function admitted(ledger: AuthGatewaySpendLedger, cap: AuthGatewaySpendCap = DAY): AuthGatewaySpendReservation {
	const result = ledger.admit("ci", cap);
	if ("status" in result) throw new Error(`refused: ${result.status} ${result.type}`);
	return result;
}

describe("spend windows", () => {
	it("starts weeks on Monday 00:00 UTC and months on the 1st", () => {
		// Saturday 2026-12-05 15:00 UTC.
		const now = Date.UTC(2026, 11, 5, 15);
		expect(spendWindowStart("day", now)).toBe(Date.UTC(2026, 11, 5));
		expect(spendWindowStart("week", now)).toBe(Date.UTC(2026, 10, 30));
		expect(spendWindowStart("week", Date.UTC(2026, 10, 30))).toBe(Date.UTC(2026, 10, 30));
		// Sunday belongs to the week that started six days earlier.
		expect(spendWindowStart("week", Date.UTC(2026, 11, 6, 23, 59))).toBe(Date.UTC(2026, 10, 30));
		expect(spendWindowStart("month", now)).toBe(Date.UTC(2026, 11, 1));
		expect(spendWindowStart("total", now)).toBe(0);
	});

	it("resets a week cap on Monday but not on Sunday", () => {
		const clock = { now: Date.UTC(2026, 11, 2, 9) };
		const ledger = new AuthGatewaySpendLedger({ now: () => clock.now });
		const week: AuthGatewaySpendCap = { limitUsd: 1, period: "week" };
		const reservation = admitted(ledger, week);
		reservation.charge(cost(1));
		reservation.release();
		clock.now = Date.UTC(2026, 11, 6, 23, 59);
		expect(ledger.admit("ci", week)).toMatchObject({ status: 429, type: "insufficient_quota" });
		clock.now = Date.UTC(2026, 11, 7);
		admitted(ledger, week).release();
		expect(ledger.status("ci").windows.week.enforcedTotalUsd).toBe(0);
		expect(ledger.status("ci").windows.total.enforcedTotalUsd).toBe(1);
	});
});

describe("spend reservations", () => {
	it("settles partial charges against one reservation and returns the remainder exactly once", () => {
		const ledger = new AuthGatewaySpendLedger({ reservationFloorUsd: 0.1 });
		const reservation = admitted(ledger);
		expect(reservation.estimateUsd).toBe(0.1);
		reservation.charge(cost(0.03));
		reservation.charge(cost(0.02));
		expect(ledger.status("ci").reservations).toBe(1);
		expect(ledger.status("ci").reservedUsd).toBeCloseTo(0.05, 10);
		const streamHold = reservation.retain();
		reservation.release();
		reservation.release();
		// The stream's hold keeps the reservation open past the route's release.
		expect(ledger.status("ci").reservations).toBe(1);
		streamHold();
		streamHold();
		expect(ledger.status("ci")).toMatchObject({ reservedUsd: 0, reservations: 0 });
		// A charge reported after release still settles; it never re-opens the reservation.
		reservation.charge(cost(0.01));
		expect(ledger.status("ci")).toMatchObject({ reservedUsd: 0, reservations: 0 });
		expect(ledger.status("ci").windows.day.enforcedTotalUsd).toBeCloseTo(0.06, 10);
	});

	it("counts a charge above the estimate in full without driving reservations negative", () => {
		const ledger = new AuthGatewaySpendLedger({ reservationFloorUsd: 0.1 });
		const other = admitted(ledger);
		const reservation = admitted(ledger);
		reservation.charge(cost(0.5));
		expect(ledger.status("ci").reservedUsd).toBeCloseTo(0.1, 10);
		reservation.release();
		other.release();
		expect(ledger.status("ci")).toMatchObject({ reservedUsd: 0, reservations: 0 });
		// The next estimate learns from the 0.5 request.
		expect(admitted(ledger).estimateUsd).toBe(0.5);
	});

	it("holds the reservation on each side apart, drawing each down by what that side was charged", () => {
		const ledger = new AuthGatewaySpendLedger({ reservationFloorUsd: 0.1 });
		const reservation = admitted(ledger, { period: "day", inputLimitUsd: 1, outputLimitUsd: 1 });
		reservation.charge({ estimatedInputUsd: 0.06, estimatedOutputUsd: 0.01 });
		expect(ledger.status("ci")).toMatchObject({
			reservedUsd: expect.closeTo(0.03, 10),
			reservedInputUsd: expect.closeTo(0.04, 10),
			reservedOutputUsd: expect.closeTo(0.09, 10),
			reservations: 1,
		});
		reservation.release();
		expect(ledger.status("ci")).toMatchObject({ reservedUsd: 0, reservedInputUsd: 0, reservedOutputUsd: 0 });
	});

	it("answers check exactly as admit would, without reserving", () => {
		const ledger = new AuthGatewaySpendLedger({ reservationFloorUsd: 0.25 });
		const cap: AuthGatewaySpendCap = { period: "day", outputLimitUsd: 1 };
		expect(ledger.check("ci", cap)).toBeUndefined();
		const first = admitted(ledger, cap);
		first.charge({ estimatedInputUsd: 0, estimatedOutputUsd: 0.5 });
		first.release();
		expect(ledger.check("ci", cap)).toBeUndefined();
		expect(ledger.status("ci").reservations).toBe(0);

		// The next reservation holds the last request's $0.5, which fills the output side.
		const second = admitted(ledger, cap);
		const refusal = ledger.check("ci", cap);
		expect(refusal).toEqual({
			status: 429,
			type: "insufficient_quota",
			message:
				"Spend cap reached: $0.5 spent of the $1 output limit per day ($0.5 more reserved by requests in flight)",
		});
		expect(ledger.status("ci").reservations).toBe(1);
		if (!refusal) throw new Error("expected check to refuse");
		expect(ledger.admit("ci", cap)).toEqual(refusal);
		expect(ledger.status("ci").reservations).toBe(1);
		second.release();
		expect(ledger.check("ci", cap)).toBeUndefined();
		// The input side has spent nothing.
		expect(ledger.check("ci", { period: "day", inputLimitUsd: 0.1 })).toBeUndefined();
	});

	it("charges an unreserved cost once per retained settlement receipt", async () => {
		const ledger = new AuthGatewaySpendLedger();
		const at = Date.now();
		const expiresAt = at + 86_400_000;
		const receipt = { id: "job-1", expiresAt };
		await ledger.settleDelayed(receipt, "ci", undefined, cost(0.4), at);
		await ledger.settleDelayed(receipt, "ci", undefined, cost(0.4), at);
		await ledger.settleDelayed({ id: "job-2", expiresAt }, "ci", undefined, cost(0.4), at);
		expect(ledger.status("ci").windows.total.enforcedTotalUsd).toBeCloseTo(0.8, 10);
	});
});

describe("spend persistence", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-spend-store-"));
	});
	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("keeps settled spend across a reopen of the file store", async () => {
		const storePath = path.join(dir, "spend.json");
		const first = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(storePath) });
		const reservation = admitted(first);
		reservation.charge(cost(0.7));
		reservation.charge(cost(0.3));
		reservation.release();
		await first.close();

		const reopened = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(storePath) });
		expect(reopened.failure).toBeUndefined();
		expect(reopened.status("ci").windows.day.enforcedTotalUsd).toBeCloseTo(1, 10);
		expect(reopened.admit("ci", DAY)).toMatchObject({ status: 429, type: "insufficient_quota" });
		expect(reopened.admit("ci", { limitUsd: 2, period: "day" })).not.toHaveProperty("status");
	});

	it("does not acknowledge a delayed debit when syncing the renamed snapshot's directory fails", async () => {
		const storePath = path.join(dir, "spend.json");
		const tempPath = `${storePath}.${process.pid}.tmp`;
		const ledger = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(storePath) });
		const now = Date.now();
		const receipt = { id: "video-debit", expiresAt: now + 60_000 };
		let staged: string | undefined;
		let renamed: string | undefined;
		const open = fs.open;
		const syncSpies: Array<{ mockRestore(): void }> = [];
		const openSpy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			if (args[0] === tempPath) {
				const sync = handle.sync.bind(handle);
				syncSpies.push(
					vi.spyOn(handle, "sync").mockImplementation(async () => {
						staged = await Bun.file(tempPath).text();
						await sync();
					}),
				);
			} else if (args[0] === dir) {
				syncSpies.push(
					vi.spyOn(handle, "sync").mockImplementation(async () => {
						renamed = await Bun.file(storePath).text();
						throw new Error("fixture: parent directory sync failed");
					}),
				);
			}
			return handle;
		});
		try {
			await expect(ledger.settleDelayed(receipt, "ci", undefined, cost(0.5), now)).rejects.toThrow(
				"Auth-gateway spend snapshot could not be saved",
			);
			const published = await Bun.file(storePath).text();
			expect(staged).toBe(published);
			expect(renamed).toBe(published);
			expect(JSON.parse(published)).toMatchObject({
				delayed: [receipt],
				windows: expect.arrayContaining([expect.objectContaining({ client: "ci", enforcedTotalUsd: 0.5 })]),
			});
		} finally {
			openSpy.mockRestore();
			for (const spy of syncSpies) spy.mockRestore();
		}
	});

	it("starts empty when the store does not exist yet", async () => {
		const ledger = new AuthGatewaySpendLedger({
			store: await AuthGatewaySpendFileStore.open(path.join(dir, "missing", "spend.json")),
		});
		expect(ledger.failure).toBeUndefined();
		admitted(ledger).release();
	});

	it("fails closed on a malformed store and never overwrites it", async () => {
		const storePath = path.join(dir, "spend.json");
		const damaged = JSON.stringify({ version: 1, windows: [{ client: "ci", period: "day", settledUsd: "lots" }] });
		await Bun.write(storePath, damaged);
		const ledger = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(storePath) });
		expect(ledger.failure?.message).toContain("Corrupt auth-gateway spend store");
		expect(ledger.admit("ci", { limitUsd: 1000, period: "total" })).toMatchObject({ status: 503 });
		ledger.charge("ci", cost(1));
		await ledger.close();
		expect(await Bun.file(storePath).text()).toBe(damaged);
	});

	it("reads a version-1 store as unsplit spend against every side and rewrites it as version 2", async () => {
		const storePath = path.join(dir, "spend.json");
		const now = Date.UTC(2026, 11, 5, 12);
		const windowStartMs = spendWindowStart("day", now);
		await Bun.write(
			storePath,
			JSON.stringify({ version: 1, windows: [{ client: "ci", period: "day", windowStartMs, settledUsd: 0.7 }] }),
		);
		const ledger = new AuthGatewaySpendLedger({
			store: await AuthGatewaySpendFileStore.open(storePath),
			now: () => now,
		});
		expect(ledger.failure).toBeUndefined();
		const migrated = {
			estimatedInputUsd: 0,
			estimatedOutputUsd: 0,
			billedUsd: 0,
			unsplitUsd: 0.7,
			enforcedTotalUsd: 0.7,
			enforcedInputUsd: 0.7,
			enforcedOutputUsd: 0.7,
		};
		expect(ledger.status("ci").windows.day).toEqual({ windowStartMs, ...migrated });
		// Never zero: either side's limit sees the old spend.
		expect(ledger.admit("ci", { period: "day", outputLimitUsd: 0.5 })).toMatchObject({ status: 429 });
		expect(ledger.admit("ci", { period: "day", inputLimitUsd: 0.7 })).toMatchObject({ status: 429 });

		ledger.charge("ci", { estimatedInputUsd: 0, estimatedOutputUsd: 0.1 });
		await ledger.close();
		const written = JSON.parse(await Bun.file(storePath).text());
		expect(written.version).toBe(2);
		const reopened = new AuthGatewaySpendLedger({
			store: await AuthGatewaySpendFileStore.open(storePath),
			now: () => now,
		});
		expect(reopened.status("ci").windows.day).toEqual({
			windowStartMs,
			...migrated,
			estimatedOutputUsd: 0.1,
			enforcedTotalUsd: expect.closeTo(0.8, 10),
			enforcedOutputUsd: expect.closeTo(0.8, 10),
		});
	});

	it.each([
		["an unknown version", { version: 3, windows: [] }, "expected { version: 2"],
		[
			"a version-2 window missing an amount",
			{ version: 2, windows: [{ client: "ci", period: "day", windowStartMs: 0, enforcedTotalUsd: 1 }] },
			"windows[0].estimatedInputUsd",
		],
		[
			"a version-2 window with a negative amount",
			{
				version: 2,
				windows: [
					{
						client: "ci",
						period: "total",
						windowStartMs: 0,
						estimatedInputUsd: 0,
						estimatedOutputUsd: 0,
						billedUsd: 0,
						unsplitUsd: 0,
						enforcedTotalUsd: 1,
						enforcedInputUsd: 1,
						enforcedOutputUsd: -1,
					},
				],
			},
			"windows[0].enforcedOutputUsd",
		],
	])("fails closed on %s and leaves the file alone", async (_label, contents, message) => {
		const storePath = path.join(dir, "spend.json");
		const text = JSON.stringify(contents);
		await Bun.write(storePath, text);
		const ledger = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(storePath) });
		expect(ledger.failure?.message).toContain(message);
		expect(ledger.admit("ci", { period: "total", limitUsd: 1000 })).toMatchObject({ status: 503 });
		expect(ledger.check("ci", { period: "total", limitUsd: 1000 })).toMatchObject({ status: 503 });
		ledger.charge("ci", cost(1));
		await ledger.close();
		expect(await Bun.file(storePath).text()).toBe(text);
	});

	it("fails closed when the store cannot be read", async () => {
		// A directory where the file should be: present but unreadable as a file.
		const storePath = path.join(dir, "spend.json");
		await fs.mkdir(storePath);
		const ledger = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(storePath) });
		expect(ledger.admit("ci", DAY)).toMatchObject({ status: 503 });
	});

	it("shares spend between ledgers over one memory store", () => {
		const store = new AuthGatewayMemorySpendStore();
		const first = new AuthGatewaySpendLedger({ store });
		const reservation = admitted(first);
		reservation.charge(cost(1));
		reservation.release();
		expect(new AuthGatewaySpendLedger({ store }).admit("ci", DAY)).toMatchObject({ status: 429 });
	});
});
