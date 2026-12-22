/**
 * Money caps for scoped auth-gateway clients: a reserve → settle spend ledger.
 *
 * Spend is keyed on the client's `name` and tracked in four UTC calendar
 * windows at once — `day`, `week` (Monday 00:00 UTC), `month` and `total`
 * (never resets) — so a reload that changes a client's cap, its period
 * included, keeps everything the client already spent. Only capped clients
 * are charged; uncapped clients and the gateway bearer never reach the ledger.
 *
 * ## Sides and billed totals
 *
 * A cap limits up to three sides, each its own limit: `input` (input,
 * cache-read and cache-write tokens), `output`, and `total` (both). Every
 * charge carries the catalog estimate per side and, when the upstream reported
 * one, the total it billed. The ledger records the estimate and the billed
 * total separately and enforces:
 *
 * - no billed total: the estimate, side by side;
 * - a billed total and an estimate: the billed total, split across the sides
 *   in the estimate's ratio;
 * - a billed total without an estimate: the billed total against `total` and
 *   in full against each side, also kept as `unsplitUsd` so it reads as such.
 *
 * ## Admission
 *
 * {@link AuthGatewaySpendLedger.admit} is synchronous, so within one process
 * it is atomic with respect to every other admission. A request is refused
 * while `settled + reserved >= L` on any side the cap limits, where `settled`
 * is the client's enforced spend on that side in the cap's current window,
 * `reserved` the sum of its outstanding reservations on that side and `L` the
 * side's limit. Otherwise it takes a reservation of
 *
 *     r = max(reservationFloorUsd, max enforced total of the client's last `historyLength` settled requests)
 *
 * held on every side at once. Charges ({@link AuthGatewaySpendReservation.charge},
 * possibly several for one request: split judgments report partial usage)
 * move money from the reservation into `settled`; on each side the reservation
 * shrinks by the amount charged to that side, never below zero. The last
 * hold's release returns whatever is left, exactly once, whether the request
 * answered, failed, or was aborted. {@link AuthGatewaySpendLedger.check} answers
 * the same refusal without reserving.
 *
 * ## Overshoot bound
 *
 * The bound holds on each side separately. Every admission happens while
 * `settled + reserved < L`, and a charge of `c_i <= r_i` to the side never
 * raises its `settled + reserved`. So for the requests admitted against one
 * window, with `S0` settled on the side before them:
 *
 *     final side spend < L + max_i(r_i) + Σ_i max(0, c_i − r_i)
 *
 * No side of a charge exceeds its enforced total, so a reservation taken from
 * past totals covers every side. When no request costs more than its
 * reservation the overshoot is below one reservation, however many requests
 * arrive at once. Each outstanding request holds at least
 * `reservationFloorUsd`, so at most `⌈(L − S0) / reservationFloorUsd⌉`
 * requests are admitted against a side's headroom before any of them settles;
 * the excess term sums over at most that many requests. The history is held
 * in memory: after a restart reservations start at the floor until the client
 * settles a request.
 *
 * ## Persistence
 *
 * Window totals persist through an {@link AuthGatewaySpendStore}:
 * {@link AuthGatewayMemorySpendStore} for tests and stdio,
 * {@link AuthGatewaySpendFileStore} for `serve`. A store that cannot be read
 * fails closed: every capped client is refused until it is repaired, and the
 * damaged store is never overwritten. Uncapped callers never consult it.
 * Reservations are not persisted; a restart drops only in-flight estimates.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { GatewayErrorClassification } from "../error/gateway";
import { AUTH_GATEWAY_SPEND_PERIODS, type AuthGatewaySpendCap } from "./clients";

/** Scope ids cannot collide with legacy cap names, which cannot contain a control character. */
const MEMBER_PREFIX = "\0member:";

/** A spend window: UTC calendar `day`, `week` (from Monday), `month`, or `total`. */
export type AuthGatewaySpendPeriod = AuthGatewaySpendCap["period"];

const DAY_MS = 86_400_000;

/** Start, in epoch ms, of the UTC `period` window containing `now`; `0` for `total`. */
export function spendWindowStart(period: AuthGatewaySpendPeriod, now: number): number {
	if (period === "total") return 0;
	const date = new Date(now);
	const year = date.getUTCFullYear();
	const month = date.getUTCMonth();
	if (period === "month") return Date.UTC(year, month, 1);
	const day = Date.UTC(year, month, date.getUTCDate());
	if (period === "day") return day;
	// getUTCDay: 0 = Sunday; weeks start Monday.
	return day - ((date.getUTCDay() + 6) % 7) * DAY_MS;
}

/** One request's settlement: the catalog estimate per side and, when the upstream reported one, the billed total. */
export interface AuthGatewaySpendCharge {
	/** Input, cache-read and cache-write tokens at catalog prices, in US dollars. */
	estimatedInputUsd: number;
	/** Output tokens at catalog prices, in US dollars. */
	estimatedOutputUsd: number;
	/** What the upstream reported billing (OpenRouter-style `cost`); enforced in place of the estimate. */
	billedUsd?: number;
}

/** A client's spend in one window, as it is recorded and reported. */
export interface AuthGatewaySpendAmounts {
	/** Catalog estimate of the input side. */
	estimatedInputUsd: number;
	/** Catalog estimate of the output side. */
	estimatedOutputUsd: number;
	/** Totals the upstream reported billing. */
	billedUsd: number;
	/**
	 * Enforced spend with no input/output split, already counted in full in
	 * both {@link enforcedInputUsd} and {@link enforcedOutputUsd}: billed
	 * totals without an estimate, and spend carried over from a version-1 store.
	 */
	unsplitUsd: number;
	/** What the `total` limit counts: billed totals where reported, estimates elsewhere. */
	enforcedTotalUsd: number;
	/** What the `input` limit counts. */
	enforcedInputUsd: number;
	/** What the `output` limit counts. */
	enforcedOutputUsd: number;
}

const AMOUNT_FIELDS = [
	"estimatedInputUsd",
	"estimatedOutputUsd",
	"billedUsd",
	"unsplitUsd",
	"enforcedTotalUsd",
	"enforcedInputUsd",
	"enforcedOutputUsd",
] as const satisfies readonly (keyof AuthGatewaySpendAmounts)[];

function zeroAmounts(): AuthGatewaySpendAmounts {
	return {
		estimatedInputUsd: 0,
		estimatedOutputUsd: 0,
		billedUsd: 0,
		unsplitUsd: 0,
		enforcedTotalUsd: 0,
		enforcedInputUsd: 0,
		enforcedOutputUsd: 0,
	};
}

function copyAmounts(amounts: AuthGatewaySpendAmounts): AuthGatewaySpendAmounts {
	return {
		estimatedInputUsd: amounts.estimatedInputUsd,
		estimatedOutputUsd: amounts.estimatedOutputUsd,
		billedUsd: amounts.billedUsd,
		unsplitUsd: amounts.unsplitUsd,
		enforcedTotalUsd: amounts.enforcedTotalUsd,
		enforcedInputUsd: amounts.enforcedInputUsd,
		enforcedOutputUsd: amounts.enforcedOutputUsd,
	};
}

/** A non-negative finite amount, else zero. */
function dollars(value: number | undefined): number {
	return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

/** What one charge adds to a window; see the module doc for the enforcement rules. */
function chargeAmounts(charge: AuthGatewaySpendCharge): AuthGatewaySpendAmounts {
	const estimatedInputUsd = dollars(charge.estimatedInputUsd);
	const estimatedOutputUsd = dollars(charge.estimatedOutputUsd);
	const estimate = estimatedInputUsd + estimatedOutputUsd;
	const billed = charge.billedUsd;
	if (billed === undefined || !Number.isFinite(billed) || billed < 0) {
		return {
			estimatedInputUsd,
			estimatedOutputUsd,
			billedUsd: 0,
			unsplitUsd: 0,
			enforcedTotalUsd: estimate,
			enforcedInputUsd: estimatedInputUsd,
			enforcedOutputUsd: estimatedOutputUsd,
		};
	}
	if (estimate > 0) {
		return {
			estimatedInputUsd,
			estimatedOutputUsd,
			billedUsd: billed,
			unsplitUsd: 0,
			enforcedTotalUsd: billed,
			enforcedInputUsd: (billed * estimatedInputUsd) / estimate,
			enforcedOutputUsd: (billed * estimatedOutputUsd) / estimate,
		};
	}
	return {
		estimatedInputUsd,
		estimatedOutputUsd,
		billedUsd: billed,
		unsplitUsd: billed,
		enforcedTotalUsd: billed,
		enforcedInputUsd: billed,
		enforcedOutputUsd: billed,
	};
}

function isZero(amounts: AuthGatewaySpendAmounts): boolean {
	return AMOUNT_FIELDS.every(field => amounts[field] === 0);
}

/** One client's spend in one window, as a store persists it. */
export interface AuthGatewaySpendRecord extends AuthGatewaySpendAmounts {
	client: string;
	period: AuthGatewaySpendPeriod;
	/** {@link spendWindowStart} of the window the amounts belong to. */
	windowStartMs: number;
}

/** The receipt and its debit are stored in the same atomic snapshot. */
interface DelayedSpendReceipt {
	id: string;
	expiresAt: number;
}

interface SpendFileState {
	windows: AuthGatewaySpendRecord[];
	delayed: DelayedSpendReceipt[];
}

/** Where window totals live between gateway runs. */
export interface AuthGatewaySpendStore {
	/** The persisted records, read once when a ledger opens. Throws when the store is unreadable. */
	load(): readonly AuthGatewaySpendRecord[];
	/** Job debits already present in those same totals. */
	loadDelayed(): readonly DelayedSpendReceipt[];
	/** Persist the complete ledger and its receipts together, without waiting on I/O. */
	save(records: readonly AuthGatewaySpendRecord[], delayed: readonly DelayedSpendReceipt[]): void;
	/** Resolves once the latest save is durable, or rejects if it could not be saved. */
	flush(): Promise<void>;
}

function copyRecord(record: AuthGatewaySpendRecord): AuthGatewaySpendRecord {
	return { client: record.client, period: record.period, windowStartMs: record.windowStartMs, ...copyAmounts(record) };
}

/** Process-lifetime store; a second ledger over the same instance sees the first one's spend. */
export class AuthGatewayMemorySpendStore implements AuthGatewaySpendStore {
	#records: AuthGatewaySpendRecord[];
	#delayed: DelayedSpendReceipt[] = [];

	constructor(records: readonly AuthGatewaySpendRecord[] = []) {
		this.#records = records.map(copyRecord);
	}

	load(): readonly AuthGatewaySpendRecord[] {
		return this.#records.map(copyRecord);
	}

	loadDelayed(): readonly DelayedSpendReceipt[] {
		return this.#delayed;
	}

	save(records: readonly AuthGatewaySpendRecord[], delayed: readonly DelayedSpendReceipt[]): void {
		this.#records = records.map(copyRecord);
		this.#delayed = [...delayed];
	}

	async flush(): Promise<void> {}
}

/**
 * Version 2 records every {@link AuthGatewaySpendAmounts} field. Version 1
 * held one `settledUsd` per window with no side split; it is read as
 * unsplit spend, counted in full against every side, and the next save
 * rewrites the file as version 2.
 */
const SPEND_FILE_VERSION = 2;

function isAmount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseSpendFile(text: string): SpendFileState {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("not valid JSON");
	}
	if (!isRecord(value) || (value.version !== 1 && value.version !== 2) || !Array.isArray(value.windows)) {
		throw new Error(`expected { version: ${SPEND_FILE_VERSION}, windows: [...] }`);
	}
	const version = value.version;
	const windows = value.windows.map((entry: unknown, index): AuthGatewaySpendRecord => {
		if (
			!isRecord(entry) ||
			typeof entry.client !== "string" ||
			typeof entry.period !== "string" ||
			!(AUTH_GATEWAY_SPEND_PERIODS as readonly string[]).includes(entry.period) ||
			typeof entry.windowStartMs !== "number" ||
			!Number.isFinite(entry.windowStartMs)
		) {
			throw new Error(`windows[${index}] is malformed`);
		}
		const key = {
			client: entry.client,
			period: entry.period as AuthGatewaySpendPeriod,
			windowStartMs: entry.windowStartMs,
		};
		if (version === 1) {
			const settled = entry.settledUsd;
			if (!isAmount(settled)) throw new Error(`windows[${index}] is malformed`);
			return {
				...key,
				...zeroAmounts(),
				unsplitUsd: settled,
				enforcedTotalUsd: settled,
				enforcedInputUsd: settled,
				enforcedOutputUsd: settled,
			};
		}
		const amounts = zeroAmounts();
		for (const field of AMOUNT_FIELDS) {
			const amount = entry[field];
			if (!isAmount(amount)) throw new Error(`windows[${index}].${field} is malformed`);
			amounts[field] = amount;
		}
		return { ...key, ...amounts };
	});
	const delayed: DelayedSpendReceipt[] = [];
	if (value.delayed !== undefined) {
		if (!Array.isArray(value.delayed)) throw new Error("delayed receipts are malformed");
		const seen = new Set<string>();
		for (const receipt of value.delayed) {
			if (
				!isRecord(receipt) ||
				typeof receipt.id !== "string" ||
				!isAmount(receipt.expiresAt) ||
				seen.has(receipt.id)
			) {
				throw new Error("delayed receipt is malformed");
			}
			seen.add(receipt.id);
			delayed.push({ id: receipt.id, expiresAt: receipt.expiresAt });
		}
	}
	return { windows, delayed };
}

/**
 * A JSON file holding every client's window totals, for `serve`.
 *
 * A file rather than SQLite: one gateway process writes it, the state is a few
 * records per capped client, and syncing a temporary file before rename avoids
 * torn snapshots. Syncing the directory after rename makes the replacement
 * durable before flush resolves. Saves coalesce: at most one write is in
 * flight and the next carries the latest state, so a crash loses at most the
 * charges made since the last completed write.
 */
export class AuthGatewaySpendFileStore implements AuthGatewaySpendStore {
	readonly path: string;
	readonly #records: readonly AuthGatewaySpendRecord[];
	readonly #delayed: readonly DelayedSpendReceipt[];
	readonly #loadError: Error | undefined;
	#pending: string | undefined;
	#writing: Promise<void> | undefined;
	#writeFailure: Error | undefined;

	/** `contents` is the file's text, or `undefined` for a store that does not exist yet. */
	constructor(filePath: string, contents: string | undefined, readError?: unknown) {
		this.path = filePath;
		let state: SpendFileState = { windows: [], delayed: [] };
		let loadError: Error | undefined;
		if (readError !== undefined) {
			loadError = new Error(
				`Unreadable auth-gateway spend store: ${readError instanceof Error ? readError.message : String(readError)}`,
			);
		} else if (contents !== undefined) {
			try {
				state = parseSpendFile(contents);
			} catch (error) {
				loadError = new Error(`Corrupt auth-gateway spend store: ${(error as Error).message}`);
			}
		}
		this.#records = state.windows;
		this.#delayed = state.delayed;
		this.#loadError = loadError;
	}

	/** Read the store at `filePath`. Never throws: an unreadable or corrupt file makes {@link load} throw instead. */
	static async open(filePath: string): Promise<AuthGatewaySpendFileStore> {
		try {
			return new AuthGatewaySpendFileStore(filePath, await Bun.file(filePath).text());
		} catch (error) {
			if (isEnoent(error)) return new AuthGatewaySpendFileStore(filePath, undefined);
			return new AuthGatewaySpendFileStore(filePath, undefined, error);
		}
	}

	load(): readonly AuthGatewaySpendRecord[] {
		if (this.#loadError) throw this.#loadError;
		return this.#records.map(copyRecord);
	}

	loadDelayed(): readonly DelayedSpendReceipt[] {
		if (this.#loadError) throw this.#loadError;
		return this.#delayed;
	}

	save(records: readonly AuthGatewaySpendRecord[], delayed: readonly DelayedSpendReceipt[]): void {
		// A store that failed to load is evidence; never replace it.
		if (this.#loadError) return;
		this.#pending = JSON.stringify({
			version: SPEND_FILE_VERSION,
			windows: records,
			...(delayed.length > 0 && { delayed }),
		});
		this.#writing ??= this.#drain();
	}

	async flush(): Promise<void> {
		while (this.#writing) await this.#writing;
		if (this.#writeFailure) throw this.#writeFailure;
	}

	async #drain(): Promise<void> {
		const tempPath = `${this.path}.${process.pid}.tmp`;
		const dir = path.dirname(this.path);
		while (this.#pending !== undefined) {
			const text = this.#pending;
			this.#pending = undefined;
			try {
				await fs.mkdir(dir, { recursive: true });
				const file = await fs.open(tempPath, "w", 0o600);
				try {
					await file.writeFile(text);
					await file.sync();
				} finally {
					await file.close();
				}
				await fs.rename(tempPath, this.path);
				const directory = await fs.open(dir, "r");
				try {
					await directory.sync();
				} finally {
					await directory.close();
				}
				this.#writeFailure = undefined;
			} catch (error) {
				this.#writeFailure = new Error("Auth-gateway spend snapshot could not be saved");
				logger.warn("auth-gateway spend store write failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#writing = undefined;
	}
}

/** A client's spend as the ledger sees it now. */
export interface AuthGatewaySpendStatus {
	client: string;
	/** Spend per window; a window that has rolled over reads zero. */
	windows: Record<AuthGatewaySpendPeriod, AuthGatewaySpendAmounts & { windowStartMs: number }>;
	/** Outstanding reservations' unsettled remainders against the `total` limit. */
	reservedUsd: number;
	/** Outstanding reservations' unsettled remainders against the `input` limit. */
	reservedInputUsd: number;
	/** Outstanding reservations' unsettled remainders against the `output` limit. */
	reservedOutputUsd: number;
	/** Requests admitted and not yet released. */
	reservations: number;
}

/**
 * One admitted request's claim on its client's headroom. The admitting caller
 * owns one hold and must {@link release} it on every exit path; work that
 * outlives the caller (a streamed turn) takes its own with {@link retain}.
 * The reservation closes when the last hold is released.
 */
export interface AuthGatewaySpendReservation {
	readonly client: string;
	/** Headroom held on every side at admission, `r` in the module's bound. */
	readonly estimateUsd: number;
	/** Settle what the upstream charged; may be called several times, also after release. */
	charge(cost: AuthGatewaySpendCharge): void;
	/** Take another hold; the returned function releases it, once. */
	retain(): () => void;
	/** Release the admitting caller's hold; later calls do nothing. */
	release(): void;
}

export interface AuthGatewaySpendLedgerOptions {
	/** Defaults to a fresh {@link AuthGatewayMemorySpendStore}. */
	store?: AuthGatewaySpendStore;
	/** Clock for window boundaries, in epoch ms. Defaults to `Date.now`. */
	now?: () => number;
	/** Smallest reservation, in USD; must be greater than zero. Defaults to 0.01. */
	reservationFloorUsd?: number;
	/** Settled requests per client the reservation estimate looks back over. Defaults to 16. */
	historyLength?: number;
}

/** The sides a cap limits, in the order a refusal names them. */
type SpendSide = "total" | "input" | "output";
const SPEND_SIDES: readonly SpendSide[] = ["total", "input", "output"];
const ENFORCED_FIELD = {
	total: "enforcedTotalUsd",
	input: "enforcedInputUsd",
	output: "enforcedOutputUsd",
} as const satisfies Record<SpendSide, keyof AuthGatewaySpendAmounts>;
const LIMIT_FIELD = {
	total: "limitUsd",
	input: "inputLimitUsd",
	output: "outputLimitUsd",
} as const satisfies Record<SpendSide, keyof AuthGatewaySpendCap>;

type SideAmounts = Record<SpendSide, number>;

interface WindowBucket {
	startMs: number;
	amounts: AuthGatewaySpendAmounts;
}

interface ClientSpend {
	windows: Record<AuthGatewaySpendPeriod, WindowBucket>;
	reserved: SideAmounts;
	reservations: number;
	/** Enforced totals of the client's most recent settled requests, oldest first. */
	history: number[];
}

/** A dollar amount for a refusal message: at most six decimals, no trailing zeros. */
function formatUsd(value: number): string {
	return `$${Math.round(value * 1e6) / 1e6}`;
}

/** Settled spend and outstanding reservations of every capped client; see the module doc for the contract. */
export class AuthGatewaySpendLedger {
	readonly #store: AuthGatewaySpendStore;
	readonly #now: () => number;
	readonly #floorUsd: number;
	readonly #historyLength: number;
	readonly #clients = new Map<string, ClientSpend>();
	readonly #failure: Error | undefined;
	readonly #delayed = new Map<string, DelayedSpendReceipt>();
	#trackedMembers: ReadonlySet<string> | undefined;

	constructor(options: AuthGatewaySpendLedgerOptions = {}) {
		this.#store = options.store ?? new AuthGatewayMemorySpendStore();
		this.#now = options.now ?? Date.now;
		const floor = options.reservationFloorUsd ?? 0.01;
		if (!(floor > 0) || !Number.isFinite(floor)) {
			throw new Error("auth-gateway spend ledger: reservationFloorUsd must be a positive number");
		}
		this.#floorUsd = floor;
		this.#historyLength = Math.max(1, Math.floor(options.historyLength ?? 16));
		let failure: Error | undefined;
		try {
			for (const record of this.#store.load()) {
				const bucket = this.#entry(record.client).windows[record.period];
				bucket.startMs = record.windowStartMs;
				bucket.amounts = copyAmounts(record);
			}
			for (const receipt of this.#store.loadDelayed()) this.#delayed.set(receipt.id, receipt);
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
			this.#clients.clear();
			this.#delayed.clear();
			logger.warn("auth-gateway spend store unreadable; refusing capped clients", { error: failure.message });
		}
		this.#failure = failure;
	}

	/** Why capped clients are refused regardless of spend, when the store could not be read. */
	get failure(): Error | undefined {
		return this.#failure;
	}

	/**
	 * Admit one request from capped client `client`: a reservation, or the
	 * refusal to answer with — 429 `insufficient_quota` once any side the cap
	 * limits is spent in its window, 503 `api_error` while the store is unreadable.
	 */
	admit(
		client: string,
		cap: AuthGatewaySpendCap,
		memberId?: string,
		pendingDebit = false,
	): AuthGatewaySpendReservation | GatewayErrorClassification {
		if (this.#failure || pendingDebit) return this.#unavailable();
		const entry = this.#entry(client);
		this.#roll(entry);
		const refusal = this.#refusal(entry, cap, memberId !== undefined);
		if (refusal) return refusal;
		const estimate = Math.max(this.#floorUsd, ...entry.history);
		for (const side of SPEND_SIDES) entry.reserved[side] += estimate;
		entry.reservations++;
		return this.#reservation(client, entry, estimate, memberId);
	}

	/** The refusal {@link admit} would answer for `client` under `cap` now, or `undefined`; reserves nothing. */
	check(client: string, cap: AuthGatewaySpendCap, pendingDebit = false): GatewayErrorClassification | undefined {
		if (this.#failure || pendingDebit) return this.#unavailable();
		const entry = this.#clients.get(client);
		return entry ? this.#refusal(entry, cap) : undefined;
	}

	/** Settle without a reservation. Only capped keys settle against a cap name. */
	charge(client: string | undefined, cost: AuthGatewaySpendCharge, memberId?: string): void {
		const amounts = chargeAmounts(cost);
		if (isZero(amounts)) return;
		this.#settle(client === undefined ? undefined : this.#entry(client), amounts, memberId);
	}

	/** Complete (or replay) a staged video debit. Its receipt is durable iff its charge is durable. */
	async settleDelayed(
		{ id, expiresAt }: DelayedSpendReceipt,
		client: string | undefined,
		memberId: string | undefined,
		cost: AuthGatewaySpendCharge,
		at: number,
	): Promise<void> {
		if (this.#failure) throw new Error("Auth-gateway spend ledger is unavailable");
		if (!this.#delayed.has(id)) {
			this.#delayed.set(id, { id, expiresAt });
			const amounts = chargeAmounts(cost);
			if (!isZero(amounts))
				this.#apply(client === undefined ? undefined : this.#entry(client), amounts, memberId, at);
		}
		// Resave even on a duplicate receipt: an earlier write might not have reached disk.
		this.#persist();
		await this.#store.flush();
	}

	/** Drop receipts older than the reference lifetime, but never while a debit can be replayed. */
	expireDelayed(now: number, pending: ReadonlySet<string>): void {
		let changed = false;
		for (const [id, { expiresAt }] of this.#delayed) {
			if (expiresAt <= now && !pending.has(id)) changed = this.#delayed.delete(id) || changed;
		}
		if (changed) this.#persist();
	}

	/** Only admitted bearers and those with a pending video need private windows. Named caps are untouched. */
	trackMembers(members: ReadonlySet<string>): void {
		this.#trackedMembers = members;
		let changed = false;
		for (const id of this.#clients.keys()) {
			if (id.startsWith(MEMBER_PREFIX) && !members.has(id.slice(MEMBER_PREFIX.length))) {
				changed = this.#clients.delete(id) || changed;
			}
		}
		if (changed) this.#persist();
	}

	/** Settled billing facts for just this bearer generation, independent of named cap totals. */
	memberWindows(memberId: string): AuthGatewaySpendStatus["windows"] {
		return this.status(`${MEMBER_PREFIX}${memberId}`).windows;
	}

	/** `client`'s spend in its current windows and its outstanding reservations. */
	status(client: string): AuthGatewaySpendStatus {
		const entry = this.#clients.get(client);
		const now = this.#now();
		const windows = {} as AuthGatewaySpendStatus["windows"];
		for (const period of AUTH_GATEWAY_SPEND_PERIODS) {
			windows[period] = { windowStartMs: spendWindowStart(period, now), ...this.#current(entry, period, now) };
		}
		return {
			client,
			windows,
			reservedUsd: entry?.reserved.total ?? 0,
			reservedInputUsd: entry?.reserved.input ?? 0,
			reservedOutputUsd: entry?.reserved.output ?? 0,
			reservations: entry?.reservations ?? 0,
		};
	}

	/** {@link status} of every client the ledger holds spend or reservations for. */
	statuses(): AuthGatewaySpendStatus[] {
		return Array.from(this.#clients.keys())
			.filter(client => !client.startsWith(MEMBER_PREFIX))
			.map(client => this.status(client));
	}

	/** Wait for persisted state to catch up with every charge so far. */
	flush(): Promise<void> {
		return this.#store.flush();
	}

	/** Flush; call on shutdown. */
	close(): Promise<void> {
		return this.flush();
	}

	#unavailable(): GatewayErrorClassification {
		return { status: 503, type: "api_error", message: "Spend ledger unavailable; capped clients are refused" };
	}

	/** The first side of `cap` whose window is spent, as a 429; `undefined` while every limited side has headroom. */
	#refusal(entry: ClientSpend, cap: AuthGatewaySpendCap, memberView = false): GatewayErrorClassification | undefined {
		const spent = this.#current(entry, cap.period, this.#now());
		for (const side of SPEND_SIDES) {
			const limit = cap[LIMIT_FIELD[side]];
			if (limit === undefined) continue;
			const settled = spent[ENFORCED_FIELD[side]];
			const reserved = entry.reserved[side];
			if (settled + reserved < limit) continue;
			const window = cap.period === "total" ? "in total" : `per ${cap.period}`;
			const inFlight = reserved > 0 ? ` (${formatUsd(reserved)} more reserved by requests in flight)` : "";
			return {
				status: 429,
				type: "insufficient_quota",
				message: memberView
					? `Spend cap reached: ${formatUsd(limit)} ${side} limit ${window}`
					: `Spend cap reached: ${formatUsd(settled)} spent of the ${formatUsd(limit)} ${side} limit ${window}${inFlight}`,
			};
		}
		return undefined;
	}

	/** `entry`'s amounts in the `period` window containing `now`; zero once that window has rolled over. Never mutates. */
	#current(entry: ClientSpend | undefined, period: AuthGatewaySpendPeriod, now: number): AuthGatewaySpendAmounts {
		const bucket = entry?.windows[period];
		return bucket && bucket.startMs >= spendWindowStart(period, now) ? copyAmounts(bucket.amounts) : zeroAmounts();
	}

	#entry(client: string): ClientSpend {
		let entry = this.#clients.get(client);
		if (!entry) {
			const now = this.#now();
			const windows = {} as ClientSpend["windows"];
			for (const period of AUTH_GATEWAY_SPEND_PERIODS) {
				windows[period] = { startMs: spendWindowStart(period, now), amounts: zeroAmounts() };
			}
			entry = { windows, reserved: { total: 0, input: 0, output: 0 }, reservations: 0, history: [] };
			this.#clients.set(client, entry);
		}
		return entry;
	}

	/** Start each elapsed window afresh. A window stored ahead of the clock (skew) is kept, never reset. */
	#roll(entry: ClientSpend): void {
		const now = this.#now();
		for (const period of AUTH_GATEWAY_SPEND_PERIODS) {
			const start = spendWindowStart(period, now);
			const bucket = entry.windows[period];
			if (bucket.startMs < start) {
				bucket.startMs = start;
				bucket.amounts = zeroAmounts();
			}
		}
	}

	#settle(entry: ClientSpend | undefined, amounts: AuthGatewaySpendAmounts, memberId?: string): void {
		this.#apply(entry, amounts, memberId);
		this.#persist();
	}

	#persist(): void {
		if (!this.#failure) this.#store.save(this.#records(), Array.from(this.#delayed.values()));
	}

	#apply(
		entry: ClientSpend | undefined,
		amounts: AuthGatewaySpendAmounts,
		memberId: string | undefined,
		at?: number,
	): void {
		if (entry) this.#addSpend(entry, amounts, at);
		if (memberId !== undefined && (this.#trackedMembers?.has(memberId) ?? true)) {
			this.#addSpend(this.#entry(`${MEMBER_PREFIX}${memberId}`), amounts, at);
		}
	}

	#addSpend(entry: ClientSpend, amounts: AuthGatewaySpendAmounts, at?: number): void {
		this.#roll(entry);
		const now = this.#now();
		for (const period of AUTH_GATEWAY_SPEND_PERIODS) {
			const bucket = entry.windows[period];
			if (at !== undefined && spendWindowStart(period, at) < spendWindowStart(period, now)) continue;
			for (const field of AMOUNT_FIELDS) bucket.amounts[field] += amounts[field];
		}
	}

	#records(): AuthGatewaySpendRecord[] {
		const records: AuthGatewaySpendRecord[] = [];
		for (const [client, entry] of this.#clients) {
			for (const period of AUTH_GATEWAY_SPEND_PERIODS) {
				const bucket = entry.windows[period];
				if (!isZero(bucket.amounts)) {
					records.push({ client, period, windowStartMs: bucket.startMs, ...copyAmounts(bucket.amounts) });
				}
			}
		}
		return records;
	}

	#reservation(
		client: string,
		entry: ClientSpend,
		estimateUsd: number,
		memberId?: string,
	): AuthGatewaySpendReservation {
		let holds = 1;
		let open = true;
		const charged: SideAmounts = { total: 0, input: 0, output: 0 };
		const held = (side: SpendSide): number => Math.max(0, estimateUsd - charged[side]);
		const drop = (): void => {
			if (!open || --holds > 0) return;
			open = false;
			for (const side of SPEND_SIDES) entry.reserved[side] -= held(side);
			entry.reservations--;
			// Clear accumulated float drift once nothing is outstanding.
			if (entry.reservations === 0) entry.reserved = { total: 0, input: 0, output: 0 };
			if (charged.total > 0) {
				entry.history.push(charged.total);
				if (entry.history.length > this.#historyLength) entry.history.shift();
			}
		};
		let admitHeld = true;
		return {
			client,
			estimateUsd,
			charge: cost => {
				const amounts = chargeAmounts(cost);
				if (isZero(amounts)) return;
				if (open) {
					for (const side of SPEND_SIDES) {
						const before = held(side);
						charged[side] += amounts[ENFORCED_FIELD[side]];
						entry.reserved[side] -= before - held(side);
					}
				}
				this.#settle(entry, amounts, memberId);
			},
			retain: () => {
				if (!open) return () => {};
				holds++;
				let holding = true;
				return () => {
					if (!holding) return;
					holding = false;
					drop();
				};
			},
			release: () => {
				if (!admitHeld) return;
				admitHeld = false;
				drop();
			},
		};
	}
}
