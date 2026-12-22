import { Database, type Statement } from "bun:sqlite";
import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import { logger, openSqliteDatabase } from "@oh-my-pi/pi-utils";
import { classifyGatewayError } from "../error/gateway";
import type { Api, AssistantMessage, FetchImpl, Model, Usage } from "../types";
import { safetyStop } from "../utils/provider-stop-details";
import { type AuthGatewayPriceDisposition, authGatewayPriceDisposition } from "./clients";
import { setGatewayActivityHeaders } from "./http";
import { AuthGatewayRequestSelection, type AuthGatewaySelectionHistory } from "./selection";
import type { AuthGatewaySpendCharge } from "./spend";
import { AuthGatewayVideoStore, type GatewayTrackedVideo } from "./video-store";

const RETAINED_OWNER_OUTCOMES = 4096;
const RECENT_OUTCOMES = 50;

const REASONS = {
	invalid_request: "The request is invalid or incompatible with this endpoint.",
	model_not_available: "The requested model is unknown or is not granted to this key.",
	forbidden: "This key cannot use the requested operation.",
	spend_cap: "A spend cap has been reached, including in-flight reservations.",
	spend_unavailable: "The spend ledger is unavailable.",
	price_unknown: "The gateway has no enforceable USD price for this model; capped keys cannot use it.",
	credential_unavailable: "No usable upstream credential was available.",
	upstream_auth: "The upstream rejected authentication or authorization.",
	upstream_rate_limit: "The upstream limited the request.",
	upstream_error: "The upstream request failed.",
	upstream_refusal: "The upstream refused the request on safety grounds.",
	aborted: "The request was cancelled or the caller disconnected.",
	internal_error: "The gateway encountered an internal error.",
} as const;

type Reason = keyof typeof REASONS;
type Tokens = Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens">;

const StoredOutcome = type({
	"+": "reject",
	requestId: "string",
	at: "number",
	route: "string",
	model: "string | null",
	provider: "string | null",
	"source?": "'owner_probe'",
	status: "'succeeded' | 'refused' | 'error' | 'aborted'",
	httpStatus: "number.integer",
	reason: type.enumerated(...(Object.keys(REASONS) as Reason[])).or("null"),
	priceDisposition: "'priced' | 'free' | 'unknown'",
	attempts: "number.integer >= 0",
	tokens: type({
		"+": "reject",
		input: "number >= 0",
		output: "number >= 0",
		cacheRead: "number >= 0",
		cacheWrite: "number >= 0",
		totalTokens: "number >= 0",
	}).or("null"),
	estimatedUsd: "number >= 0 | null",
	billedUsd: "number >= 0 | null",
});

type StoredOutcome = typeof StoredOutcome.infer;

/** Safe terminal activity: a missing estimate or upstream bill is null, not a known zero. */
export type AuthGatewayOutcome = Omit<StoredOutcome, "reason"> & {
	reason: { code: Reason; message: string } | null;
	priceReason: string | null;
};

function readOutcome(json: string): AuthGatewayOutcome {
	const { reason, ...outcome } = StoredOutcome.assert(JSON.parse(json));
	return {
		...outcome,
		reason: reason === null ? null : { code: reason, message: REASONS[reason] },
		priceReason:
			outcome.priceDisposition !== "unknown"
				? null
				: outcome.provider === null
					? "No model was resolved for this request."
					: "The catalog has no enforceable USD rate for this model.",
	};
}

interface OwnerOutcome extends AuthGatewayOutcome {
	key: string | null;
}

interface OutcomeFilter {
	requestId?: string;
	model?: string;
	key?: string;
}

/** A bounded journal of sanitized terminal outcomes, independent of spend enforcement. */
export class AuthGatewayActivity {
	readonly #db: Database;
	readonly videoJobs: AuthGatewayVideoStore;
	#closed = false;
	// Members are not visible until the host supplies the verified roster.
	#activeMembers: ReadonlySet<string> = new Set();
	readonly #pruneMembers: Statement<unknown, [string]>;
	readonly #write: (
		outcome: StoredOutcome,
		memberId: string | null,
		key: string | null,
		ownerModel: string | null,
	) => void;
	readonly #member: Statement<{ outcome: string }, [string, number]>;
	readonly #owner: Statement<
		{ outcome: string; key_name: string | null; model: string | null },
		[string | null, string | null, string | null, number]
	>;

	constructor(db = new Database(":memory:")) {
		this.#db = db;
		this.videoJobs = new AuthGatewayVideoStore(db);
		db.run(`CREATE TABLE IF NOT EXISTS gateway_outcomes (
			request_id TEXT NOT NULL UNIQUE, member_id TEXT, key_name TEXT, model TEXT, outcome TEXT NOT NULL
		) STRICT`);
		// Legacy outcomes remain owner-only. Their member_id column is not used or backfilled.
		db.run("DROP INDEX IF EXISTS gateway_outcomes_member");
		db.run(`CREATE TABLE IF NOT EXISTS gateway_member_outcomes (
			member_id TEXT NOT NULL, request_id TEXT NOT NULL, outcome TEXT NOT NULL, UNIQUE (member_id, request_id)
		) STRICT`);
		db.run("CREATE INDEX IF NOT EXISTS gateway_member_outcomes_member ON gateway_member_outcomes (member_id)");
		const insertOwner = db.query(
			"INSERT OR IGNORE INTO gateway_outcomes (request_id, key_name, model, outcome) VALUES (?, ?, ?, ?)",
		);
		const trimOwner = db.query("DELETE FROM gateway_outcomes WHERE rowid <= ?");
		const insertMember = db.query("INSERT OR IGNORE INTO gateway_member_outcomes VALUES (?, ?, ?)");
		const trimMember = db.query(`DELETE FROM gateway_member_outcomes WHERE member_id = ?1 AND rowid <= (
			SELECT rowid FROM gateway_member_outcomes WHERE member_id = ?1 ORDER BY rowid DESC LIMIT 1 OFFSET ?2
		)`);
		this.#write = db.transaction(
			(outcome: StoredOutcome, memberId: string | null, key: string | null, ownerModel: string | null) => {
				const json = JSON.stringify(outcome);
				const result = insertOwner.run(outcome.requestId, key, ownerModel, json);
				if (result.changes > 0 && Number(result.lastInsertRowid) > RETAINED_OWNER_OUTCOMES) {
					trimOwner.run(Number(result.lastInsertRowid) - RETAINED_OWNER_OUTCOMES);
				}
				if (
					memberId !== null &&
					this.#activeMembers.has(memberId) &&
					insertMember.run(memberId, outcome.requestId, json).changes > 0
				) {
					trimMember.run(memberId, RECENT_OUTCOMES);
				}
			},
		);
		this.#pruneMembers = db.query(
			"DELETE FROM gateway_member_outcomes WHERE member_id NOT IN (SELECT value FROM json_each(?))",
		);
		this.#member = db.query(
			"SELECT outcome FROM gateway_member_outcomes WHERE member_id = ? ORDER BY rowid DESC LIMIT ?",
		);
		this.#owner = db.query(`SELECT outcome, key_name, model FROM gateway_outcomes
			WHERE (?1 IS NULL OR request_id = ?1) AND (?2 IS NULL OR model = ?2) AND (?3 IS NULL OR key_name = ?3)
			ORDER BY rowid DESC LIMIT ?4`);
	}

	static open(filePath: string): Promise<AuthGatewayActivity> {
		return openSqliteDatabase(filePath, async db => {
			await fs.chmod(filePath, 0o600);
			return new AuthGatewayActivity(db);
		});
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#db.close();
	}

	/** Replace the active bearer generations and remove histories that no longer have an active bearer. */
	setActiveMembers(memberIds: ReadonlySet<string>): void {
		this.#activeMembers = new Set(memberIds);
		this.#pruneMembers.run(JSON.stringify([...this.#activeMembers]));
	}

	record(outcome: StoredOutcome, memberId: string | null, key: string | null, ownerModel: string | null): void {
		if (this.#closed) return;
		try {
			this.#write(outcome, memberId, key, ownerModel);
		} catch {
			// A reporting failure must never change the inference response or the spend settlement.
			logger.warn("auth-gateway activity write failed");
		}
	}

	/** Replay a billed submit under its original request ID before acknowledging the debit. */
	restoreVideoSubmit(job: GatewayTrackedVideo): void {
		if (this.#closed || job.submitOutcome === null) throw new Error("Video submit activity is unavailable");
		const outcome = StoredOutcome.assert(JSON.parse(job.submitOutcome));
		if (
			outcome.requestId !== job.requestId ||
			outcome.billedUsd !== job.billedUsd ||
			outcome.route !== "/v1/videos"
		) {
			throw new Error("Invalid staged video submit activity");
		}
		this.#write(outcome, job.memberId, job.keyName, job.listedModel);
	}

	forMember(memberId: string): AuthGatewayOutcome[] {
		if (!this.#activeMembers.has(memberId)) return [];
		return this.#member.all(memberId, RECENT_OUTCOMES).map(row => readOutcome(row.outcome));
	}

	lastForMember(memberId: string): AuthGatewayOutcome | null {
		if (!this.#activeMembers.has(memberId)) return null;
		const row = this.#member.get(memberId, 1);
		return row ? readOutcome(row.outcome) : null;
	}

	query({ requestId, model, key }: OutcomeFilter): OwnerOutcome[] {
		return this.#owner.all(requestId ?? null, model ?? null, key ?? null, RECENT_OUTCOMES).map(row => ({
			...readOutcome(row.outcome),
			key: row.key_name,
			model: row.model,
		}));
	}
}

/** Route-scoped accounting. Exactly one terminal record, even when the body outlives its HTTP handler. */
export class AuthGatewayActivityRequest {
	readonly id = crypto.randomUUID();
	readonly selection: AuthGatewayRequestSelection | undefined;
	readonly #at = Date.now();
	#model: string | null = null;
	#ownerModel: string | null = null;
	#provider: string | null = null;
	#price: AuthGatewayPriceDisposition = "unknown";
	#attempts = 0;
	#tokens: Tokens | null = null;
	#estimatedUsd: number | null = null;
	#billedUsd: number | null = null;
	#reason: Reason | undefined;
	#deferred = false;
	#finished = false;

	constructor(
		readonly journal: AuthGatewayActivity,
		readonly route: string,
		readonly memberId: string | null,
		readonly key: string | null,
		readonly onFinish?: (status: number, refused: boolean) => void,
		readonly source?: StoredOutcome["source"],
		selectionHistory?: AuthGatewaySelectionHistory,
	) {
		if (selectionHistory) this.selection = new AuthGatewayRequestSelection(selectionHistory, this.id, memberId);
	}

	selectModel(model: Model<Api>, listed: boolean): void {
		this.selectRecordedModel(
			model.provider,
			listed ? `${model.provider}/${model.id}` : null,
			authGatewayPriceDisposition(model),
		);
	}

	selectRecordedModel(provider: string, listedModel: string | null, price: AuthGatewayPriceDisposition): void {
		this.#model = listedModel;
		this.#ownerModel = this.#model;
		this.#provider = provider;
		this.#price = price;
	}

	get listedModel(): string | undefined {
		return this.#model ?? undefined;
	}

	modelRefused(model: string | undefined): void {
		this.#ownerModel = model ?? null;
		this.#reason = "model_not_available";
	}

	refuse(reason: Reason): void {
		this.#reason = reason;
	}

	attempt(headers?: RequestInit["headers"]): void {
		this.#attempts++;
		this.selection?.attempt(this.#attempts, headers, this.listedModel);
	}

	wrapFetch(fetchImpl: FetchImpl): FetchImpl {
		const wrapped: FetchImpl = (input, init) => {
			if (!(init?.signal ?? (input instanceof Request ? input.signal : undefined))?.aborted)
				this.attempt(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			return fetchImpl(input, init);
		};
		wrapped.preconnect = fetchImpl.preconnect;
		return wrapped;
	}

	usage(usage: Usage, charge: AuthGatewaySpendCharge): void {
		const tokens = (this.#tokens ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
			if (Number.isFinite(usage[key]) && usage[key] >= 0) tokens[key] += usage[key];
		}
		if (this.#price !== "unknown") {
			this.#estimatedUsd = (this.#estimatedUsd ?? 0) + charge.estimatedInputUsd + charge.estimatedOutputUsd;
		}
		if (charge.billedUsd !== undefined) this.bill(charge.billedUsd);
	}

	/** Record a bill from a provider response that carries no token or estimate evidence. */
	bill(billedUsd: number): void {
		this.#billedUsd = (this.#billedUsd ?? 0) + billedUsd;
	}

	defer(): void {
		this.#deferred = true;
	}

	respond(response: Response): Response {
		if (!this.#deferred) this.finish(response.status);
		setGatewayActivityHeaders(response.headers, this.id, this.#price, this.#billedUsd);
		return response;
	}

	complete(message: AssistantMessage, disconnected: boolean): void {
		if (disconnected || message.stopReason === "aborted") this.finish(499);
		else if (safetyStop(message)) this.finish(200, "upstream_refusal");
		else if (message.stopReason === "error") {
			const { status } = classifyGatewayError(message.errorClassificationMessage ?? message.errorMessage);
			this.finish(status, upstreamReason(status));
		} else this.finish(200);
	}

	finish(httpStatus: number, reason = this.#reason): void {
		if (this.#finished) return;
		this.#finished = true;
		this.onFinish?.(httpStatus, reason === "upstream_refusal");
		const outcome = this.#outcome(httpStatus, reason);
		this.selection?.finish(outcome.status, this.listedModel);
		this.journal.record(outcome, this.memberId, this.key, this.#ownerModel);
	}

	/** Preserve the exact sanitized outcome alongside an immediate video debit. */
	videoSubmitOutcome(httpStatus: number, billedUsd: number): string {
		return JSON.stringify(this.#outcome(httpStatus, this.#reason, billedUsd));
	}

	#outcome(httpStatus: number, reason: Reason | undefined, billedUsd = this.#billedUsd): StoredOutcome {
		if (httpStatus === 499) reason = "aborted";
		reason ??= defaultReason(httpStatus, this.#attempts > 0);
		const status =
			httpStatus === 499 ? "aborted" : reason === undefined ? "succeeded" : isRefusal(reason) ? "refused" : "error";
		return {
			requestId: this.id,
			at: this.#at,
			route: this.route,
			model: this.#model,
			provider: this.#provider,
			...(this.source ? { source: this.source } : {}),
			status,
			httpStatus,
			reason: reason ?? null,
			priceDisposition: this.#price,
			attempts: this.#attempts,
			tokens: this.#tokens,
			estimatedUsd: this.#estimatedUsd,
			billedUsd,
		};
	}
}

function isRefusal(reason: Reason): boolean {
	return (
		reason === "invalid_request" ||
		reason === "model_not_available" ||
		reason === "forbidden" ||
		reason === "spend_cap" ||
		reason === "spend_unavailable" ||
		reason === "price_unknown" ||
		reason === "upstream_refusal"
	);
}

function upstreamReason(status: number): Reason {
	if (status === 401 || status === 403) return "upstream_auth";
	if (status === 429) return "upstream_rate_limit";
	return "upstream_error";
}

function defaultReason(status: number, attempted: boolean): Reason | undefined {
	if (status < 400) return undefined;
	if (status === 499) return "aborted";
	if (attempted) return upstreamReason(status);
	if (status === 404) return "model_not_available";
	if (status === 401) return "credential_unavailable";
	if (status === 403) return "forbidden";
	if (status < 500) return "invalid_request";
	return "internal_error";
}
