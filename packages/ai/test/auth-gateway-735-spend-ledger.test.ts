/**
 * #735 spend caps under concurrency, with fake costs and explicit barriers (no
 * live credentials, no wall clock): simultaneous admission at the cap,
 * settlement against actual cost, and reservation release on abort and failure.
 *
 * The first block drives the real {@link AuthGatewaySpendLedger} the way a route
 * does: admit, wait on the upstream, charge what it billed, release on every
 * exit. The second drives the same scenarios through the gateway router, where
 * refusal is a 429 `insufficient_quota` before any upstream call.
 *
 * Every client is capped at {@link CAP}. Costs are dyadic dollar amounts so sums
 * compare exactly. Expected counts follow spend.ts's contract: a request is
 * refused while `settled + reserved >= limitUsd`, and reserves
 * `max(reservationFloorUsd, largest recently settled cost)`. The cap limits
 * the total only, so the ledger block charges each cost as an estimate and
 * the router block as an upstream-billed total on a priced model.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	type AuthGatewayClientScope,
	AuthGatewayClientTable,
	AuthGatewayMemorySpendStore,
	type AuthGatewayRouter,
	type AuthGatewaySpendCap,
	type AuthGatewaySpendCharge,
	AuthGatewaySpendLedger,
	type AuthGatewaySpendReservation,
	createAuthGatewayRouter,
	hashAuthGatewayToken,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";

const LIMIT = 8;
const CAP: AuthGatewaySpendCap = { limitUsd: LIMIT, period: "month" };
const CLIENT = "alice";
/** Mid-month, so no test crosses a window boundary. */
const NOW = Date.UTC(2026, 11, 15, 12);

/** In-memory ledger on a fixed clock; the floor sits below every warm-up cost, so reservations track observed cost. */
function openLedger(): AuthGatewaySpendLedger {
	return new AuthGatewaySpendLedger({
		store: new AuthGatewayMemorySpendStore(),
		now: () => NOW,
		reservationFloorUsd: 0.125,
	});
}

/** Settled spend in the cap's window and the outstanding reservations, the quantities every assertion reads. */
function view(ledger: AuthGatewaySpendLedger): { settledUsd: number; reservedUsd: number; reservations: number } {
	const status = ledger.status(CLIENT);
	return {
		settledUsd: status.windows[CAP.period].enforcedTotalUsd,
		reservedUsd: status.reservedUsd,
		reservations: status.reservations,
	};
}

/** `costUsd` as a catalog estimate, all on the input side. */
function cost(costUsd: number): AuthGatewaySpendCharge {
	return { estimatedInputUsd: costUsd, estimatedOutputUsd: 0 };
}

describe("auth-gateway #735 spend ledger under concurrency", () => {
	/** How one simulated upstream call ends. */
	interface Answer {
		/** What the provider bills; charged on success, on failure, and before an abort lands. */
		costUsd: number;
		/** The upstream answers once this resolves. */
		gate?: Promise<void>;
		/** Reported usage arrives as several partial charges (split judgments). */
		parts?: number;
		/** The upstream fails after billing. */
		fail?: boolean;
		/** Client abort; ends the wait at once and bills nothing further. */
		signal?: AbortSignal;
		/** A streamed turn: the body outlives the admitting caller, which releases before the stream settles. */
		stream?: Promise<void>;
	}

	type Outcome = "refused" | "served" | "failed" | "aborted";

	/**
	 * One request the way a route handles it: yield (body parsing), admit
	 * synchronously, wait on the upstream, charge what it billed, and release
	 * in `finally`. `admitted` settles at the admission decision.
	 */
	function request(
		ledger: AuthGatewaySpendLedger,
		answer: Answer,
	): { admitted: Promise<boolean>; done: Promise<Outcome> } {
		const admitted = Promise.withResolvers<boolean>();
		const done = (async (): Promise<Outcome> => {
			await Promise.resolve();
			const result = ledger.admit(CLIENT, CAP);
			if ("status" in result) {
				expect(result).toMatchObject({ status: 429, type: "insufficient_quota" });
				admitted.resolve(false);
				return "refused";
			}
			admitted.resolve(true);
			const reservation: AuthGatewaySpendReservation = result;
			const streamHold = answer.stream ? reservation.retain() : undefined;
			try {
				const aborted = Promise.withResolvers<"aborted">();
				answer.signal?.addEventListener("abort", () => aborted.resolve("aborted"), { once: true });
				if (answer.signal?.aborted) return "aborted";
				if ((await Promise.race([answer.gate ?? Promise.resolve(), aborted.promise])) === "aborted")
					return "aborted";
				if (answer.stream) {
					// The admitting caller hands the turn to its stream and returns; the stream settles later.
					void answer.stream.then(() => {
						reservation.charge(cost(answer.costUsd));
						streamHold?.();
					});
					return "served";
				}
				const parts = answer.parts ?? 1;
				for (let part = 0; part < parts; part++) reservation.charge(cost(answer.costUsd / parts));
				return answer.fail ? "failed" : "served";
			} finally {
				reservation.release();
			}
		})();
		return { admitted: admitted.promise, done };
	}

	/** Settle one unheld request billing `costUsd`, so the ledger has observed a per-request cost. */
	async function warmUp(ledger: AuthGatewaySpendLedger, costUsd: number): Promise<void> {
		expect(await request(ledger, { costUsd }).done).toBe("served");
	}

	/** Fire `count` requests in one tick; resolves once every admission is decided. */
	async function burst(ledger: AuthGatewaySpendLedger, count: number, answer: Answer) {
		const requests = Array.from({ length: count }, () => request(ledger, answer));
		const decisions = await Promise.all(requests.map(r => r.admitted));
		return {
			admitted: decisions.filter(Boolean).length,
			refused: decisions.filter(decision => !decision).length,
			done: Promise.all(requests.map(r => r.done)),
		};
	}

	describe("simultaneous admission at the cap", () => {
		it("admits a same-tick burst only into the headroom left and refuses the rest", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const gate = Promise.withResolvers<void>();
			const { admitted, refused, done } = await burst(ledger, 20, { costUsd: 1, gate: gate.promise });

			// $1 reservations into $7 of headroom.
			expect([admitted, refused]).toEqual([7, 13]);
			expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 7, reservations: 7 });

			gate.resolve();
			expect((await done).filter(outcome => outcome === "served")).toHaveLength(7);
			// Each actual cost matched its reservation, so the burst lands exactly on the cap.
			expect(view(ledger)).toEqual({ settledUsd: LIMIT, reservedUsd: 0, reservations: 0 });
			expect(await request(ledger, { costUsd: 1 }).done).toBe("refused");
		});

		it("reserves the largest recent actual cost, keeping a burst's overshoot under one reservation", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			await warmUp(ledger, 2);
			const gate = Promise.withResolvers<void>();
			const { admitted, refused, done } = await burst(ledger, 10, { costUsd: 2, gate: gate.promise });

			// $3 settled, $2 reservations: admitted at 3, 5 and 7, refused from 9.
			expect([admitted, refused]).toEqual([3, 7]);
			expect(view(ledger)).toEqual({ settledUsd: 3, reservedUsd: 6, reservations: 3 });

			gate.resolve();
			await done;
			const { settledUsd } = view(ledger);
			expect(settledUsd).toBe(9);
			expect(settledUsd - LIMIT).toBeLessThan(2);
		});

		it("counts an earlier burst's outstanding reservations against a later burst's admissions", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const first = Promise.withResolvers<void>();
			const second = Promise.withResolvers<void>();
			const early = await burst(ledger, 4, { costUsd: 1, gate: first.promise });
			expect(early.admitted).toBe(4);
			// The second wave is admitted while the first still holds $4, before any of it settles.
			const late = burst(ledger, 10, { costUsd: 1, gate: second.promise });
			first.resolve();
			await early.done;
			const { admitted, done } = await late;
			expect(admitted).toBe(3);
			second.resolve();
			await done;
			expect(view(ledger)).toEqual({ settledUsd: LIMIT, reservedUsd: 0, reservations: 0 });
		});
	});

	describe("settlement against actual cost", () => {
		it("charges each request its actual cost, never its reservation", async () => {
			const ledger = openLedger();
			for (const costUsd of [0.25, 3, 0.5]) await warmUp(ledger, costUsd);
			expect(view(ledger)).toEqual({ settledUsd: 3.75, reservedUsd: 0, reservations: 0 });
		});

		it("settles in-flight costs above their reservations in full, within the documented bound", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const gate = Promise.withResolvers<void>();
			const { admitted, done } = await burst(ledger, 4, { costUsd: 3, gate: gate.promise });
			expect(admitted).toBe(4);

			gate.resolve();
			await done;
			// Never clipped to the cap: 1 + 4 × 3. Bound: L + max r + Σ (c − r) = 8 + 1 + 4 × 2.
			const { settledUsd } = view(ledger);
			expect(settledUsd).toBe(13);
			expect(settledUsd).toBeLessThan(LIMIT + 1 + 4 * 2);
			expect(view(ledger).reservations).toBe(0);
			expect(await request(ledger, { costUsd: 1 }).done).toBe("refused");
		});

		it("draws partial charges out of the reservation, never below zero, and settles their sum", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 2);
			const result = ledger.admit(CLIENT, CAP);
			if ("status" in result) throw new Error(`expected admission, got ${result.status}`);
			expect(view(ledger)).toEqual({ settledUsd: 2, reservedUsd: 2, reservations: 1 });

			result.charge(cost(0.5));
			expect(view(ledger)).toEqual({ settledUsd: 2.5, reservedUsd: 1.5, reservations: 1 });
			result.charge(cost(2));
			expect(view(ledger)).toEqual({ settledUsd: 4.5, reservedUsd: 0, reservations: 1 });
			result.release();
			// A late charge after release still settles, without touching reservations.
			result.charge(cost(0.25));
			expect(view(ledger)).toEqual({ settledUsd: 4.75, reservedUsd: 0, reservations: 0 });
		});

		it("holds a streamed turn's reservation past the caller's release until the stream settles its cost", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const stream = Promise.withResolvers<void>();
			const turn = request(ledger, { costUsd: 2, stream: stream.promise });
			expect(await turn.done).toBe("served");
			// The admitting caller has released; the stream still holds the headroom.
			expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 1, reservations: 1 });

			stream.resolve();
			await stream.promise;
			expect(view(ledger)).toEqual({ settledUsd: 3, reservedUsd: 0, reservations: 0 });
		});

		it("charges what a failed turn billed, in parts, and refuses once settled spend reaches the cap", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			expect(await request(ledger, { costUsd: 0.5, parts: 2, fail: true }).done).toBe("failed");
			expect(view(ledger)).toEqual({ settledUsd: 1.5, reservedUsd: 0, reservations: 0 });

			await warmUp(ledger, LIMIT - 1.5);
			expect(view(ledger).settledUsd).toBe(LIMIT);
			expect(await request(ledger, { costUsd: 1 }).done).toBe("refused");
		});
	});

	describe("release on abort and failure", () => {
		it("releases the reservation when the upstream fails without billing", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			expect(await request(ledger, { costUsd: 0, fail: true }).done).toBe("failed");
			expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 0, reservations: 0 });
		});

		it("releases the reservation when the client aborts while the upstream holds", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const abort = new AbortController();
			const turn = request(ledger, {
				costUsd: 1,
				gate: Promise.withResolvers<void>().promise,
				signal: abort.signal,
			});
			expect(await turn.admitted).toBe(true);
			expect(view(ledger).reservations).toBe(1);

			abort.abort();
			expect(await turn.done).toBe("aborted");
			expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 0, reservations: 0 });
		});

		it("releases the reservation when the code between admission and settlement throws", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const result = ledger.admit(CLIENT, CAP);
			if ("status" in result) throw new Error(`expected admission, got ${result.status}`);
			const route = async (): Promise<void> => {
				try {
					throw new Error("credential lookup failed");
				} finally {
					result.release();
				}
			};
			await expect(route()).rejects.toThrow("credential lookup failed");
			expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 0, reservations: 0 });
		});

		it("releases each reservation exactly once, so the next burst sees the true headroom", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const gate = Promise.withResolvers<void>();
			const held = request(ledger, { costUsd: 1, gate: gate.promise });
			expect(await held.admitted).toBe(true);

			// An aborted request whose caller and stream both release twice.
			const aborted = ledger.admit(CLIENT, CAP);
			if ("status" in aborted) throw new Error(`expected admission, got ${aborted.status}`);
			const streamHold = aborted.retain();
			aborted.release();
			aborted.release();
			streamHold();
			streamHold();
			expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 1, reservations: 1 });

			const { admitted, refused, done } = await burst(ledger, 20, { costUsd: 1, gate: gate.promise });
			// $8 cap − $1 settled − $1 held: six. A double release admits seven; a leak admits five.
			expect([admitted, refused]).toEqual([6, 14]);

			gate.resolve();
			await Promise.all([held.done, done]);
			expect(view(ledger)).toEqual({ settledUsd: LIMIT, reservedUsd: 0, reservations: 0 });
		});

		it("never charges an unbilled abort into the next reservation's estimate", async () => {
			const ledger = openLedger();
			await warmUp(ledger, 1);
			const abort = new AbortController();
			abort.abort();
			expect(await request(ledger, { costUsd: 4, signal: abort.signal }).done).toBe("aborted");
			const next = ledger.admit(CLIENT, CAP);
			if ("status" in next) throw new Error(`expected admission, got ${next.status}`);
			expect(next.estimateUsd).toBe(1);
			next.release();
		});
	});
});

// ---------------------------------------------------------------------------
// Through the router.
// ---------------------------------------------------------------------------

const PROVIDER = "openrouter";
const MODEL = "spend/held";
const CLIENT_TOKEN = "spend-client-token";

/**
 * Wait for a streamed turn's settlement. The router settles it on the event
 * stream's result promise after the response body ends and exposes no signal
 * for it; one macrotask turn drains that microtask chain.
 */
function streamSettled(): Promise<void> {
	return Bun.sleep(0);
}

/** How the mock upstream answers a call. */
interface UpstreamAnswer {
	/** Actual cost the provider bills; 0 bills no tokens at all (a pre-flight failure). */
	costUsd: number;
	/** Held until this resolves; not abortable. */
	hold?: Promise<void>;
	/** Never answers on its own; ends as aborted once the request's signal aborts. */
	hang?: boolean;
	/** Ends in an upstream error after billing `costUsd`. */
	fail?: boolean;
}

/** The mock provider: counts calls as they arrive and answers each from the {@link UpstreamAnswer} current at arrival. */
class Upstream {
	readonly model: MockModel;
	answer: UpstreamAnswer = { costUsd: 1 };
	arrivals = 0;
	readonly #listeners = new Set<() => void>();

	constructor() {
		this.model = createMockModel({
			provider: PROVIDER,
			id: MODEL,
			// Priced: a capped client is refused a model without catalog prices.
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			handler: async (_context, options) => {
				const answer = this.answer;
				this.arrivals++;
				for (const listener of this.#listeners) listener();
				if (answer.hang) {
					const aborted = Promise.withResolvers<void>();
					if (options?.signal?.aborted) aborted.resolve();
					options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
					await aborted.promise;
					return { stopReason: "aborted", errorMessage: "client closed request" };
				}
				await answer.hold;
				// Non-zero tokens: zero-token usage is a pre-flight failure and never charges. A total
				// is explicitly reported as billed and enforced over the estimate.
				const usage =
					answer.costUsd > 0
						? { input: 1_000, output: 100, billedUsd: answer.costUsd, cost: { total: answer.costUsd } }
						: undefined;
				if (answer.fail) return { stopReason: "error", errorMessage: "upstream failed mid-turn", usage };
				return { content: ["ok"], usage };
			},
		});
	}

	/** Calls `listener` on every arrival until the returned function unsubscribes it. */
	onArrival(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Resolves once `count` calls in total have reached the upstream. */
	arrived(count: number): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const stop = this.onArrival(() => {
			if (this.arrivals >= count) resolve();
		});
		if (this.arrivals >= count) resolve();
		return promise.finally(stop);
	}
}

let seq = 0;
function chat(options: { stream?: boolean; model?: string; signal?: AbortSignal; body?: string } = {}): Request {
	// Distinct prompts keep concurrent requests on distinct provider sessions.
	const body =
		options.body ??
		JSON.stringify({
			model: options.model ?? `${PROVIDER}/${MODEL}`,
			messages: [{ role: "user", content: `request ${++seq}` }],
			stream: options.stream ?? false,
		});
	return new Request("http://gateway.test/v1/chat/completions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
		signal: options.signal,
	});
}

async function expectQuotaRefusal(response: Response): Promise<void> {
	expect(response.status).toBe(429);
	expect(await response.json()).toMatchObject({ error: { type: "insufficient_quota" } });
}

describe("auth-gateway #735 spend caps through the router", () => {
	let dir = "";
	let storage: AuthStorage;
	let clients: AuthGatewayClientTable;
	let client: AuthGatewayClientScope;
	let ledger: AuthGatewaySpendLedger;
	let router: AuthGatewayRouter;
	let upstream: Upstream;

	beforeEach(async () => {
		registerMockApi();
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-735-spend-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime(PROVIDER, "fake-provider-key");
		clients = new AuthGatewayClientTable(storage.sessions, ["gateway-token"]);
		clients.set([{ name: CLIENT, tokenSha256: hashAuthGatewayToken(CLIENT_TOKEN), spend: CAP }]);
		const scope = clients.authenticate(CLIENT_TOKEN);
		if (!scope) throw new Error("client table did not admit the test client");
		client = scope;
		upstream = new Upstream();
		ledger = openLedger();
		router = createAuthGatewayRouter({
			storage,
			resolveModel: id => (id === `${PROVIDER}/${MODEL}` ? upstream.model : undefined),
			spendLedger: ledger,
		});
	});

	afterEach(async () => {
		router.close();
		clients.close();
		storage.close();
		clearCustomApis();
		await fs.rm(dir, { recursive: true, force: true });
	});

	const send = (req: Request): Promise<Response> => router.route(req, "test", client);

	/** One unheld request billing `costUsd`, so the ledger has observed a per-request cost. */
	async function warmUp(costUsd: number): Promise<void> {
		upstream.answer = { costUsd };
		const response = await send(chat());
		expect(response.status).toBe(200);
		await response.arrayBuffer();
	}

	/** Fire `count` requests in one tick, under the current (held) answer; resolves once each is refused or at the upstream. */
	async function burst(count: number): Promise<{ refused: Response[]; admitted: Promise<Response>[] }> {
		const before = upstream.arrivals;
		const requests = Array.from({ length: count }, () => ({ response: send(chat()), refused: false }));
		const refused: Response[] = [];
		const sorted = Promise.withResolvers<void>();
		const check = (): void => {
			if (refused.length + upstream.arrivals - before === count) sorted.resolve();
		};
		const stop = upstream.onArrival(check);
		for (const request of requests) {
			void request.response.then(response => {
				if (response.status !== 429) return;
				request.refused = true;
				refused.push(response);
				check();
			});
		}
		await sorted.promise.finally(stop);
		return { refused, admitted: requests.filter(request => !request.refused).map(request => request.response) };
	}

	it("admits a same-tick burst only into the headroom left, refusing the rest before any upstream call", async () => {
		await warmUp(1);
		const hold = Promise.withResolvers<void>();
		upstream.answer = { costUsd: 1, hold: hold.promise };
		const { refused, admitted } = await burst(20);

		expect(admitted).toHaveLength(7);
		expect(upstream.arrivals).toBe(1 + 7);
		expect(refused).toHaveLength(13);
		for (const response of refused) await expectQuotaRefusal(response);
		expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 7, reservations: 7 });

		hold.resolve();
		for (const response of await Promise.all(admitted)) {
			expect(response.status).toBe(200);
			await response.arrayBuffer();
		}
		expect(view(ledger)).toEqual({ settledUsd: LIMIT, reservedUsd: 0, reservations: 0 });
		await expectQuotaRefusal(await send(chat()));
		expect(upstream.arrivals).toBe(8);
	});

	it("holds a streamed turn's reservation until its stream ends, then settles the billed cost", async () => {
		await warmUp(1);
		const hold = Promise.withResolvers<void>();
		upstream.answer = { costUsd: 2, hold: hold.promise };
		const response = await send(chat({ stream: true }));
		expect(response.status).toBe(200);
		await upstream.arrived(2);
		expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 1, reservations: 1 });

		hold.resolve();
		await response.text();
		await streamSettled();
		expect(view(ledger)).toEqual({ settledUsd: 3, reservedUsd: 0, reservations: 0 });
	});

	it("charges what a failed turn billed and releases an unbilled failure", async () => {
		await warmUp(1);
		upstream.answer = { costUsd: 0.5, fail: true };
		expect((await send(chat())).ok).toBe(false);
		upstream.answer = { costUsd: 0, fail: true };
		expect((await send(chat())).ok).toBe(false);
		expect(view(ledger)).toEqual({ settledUsd: 1.5, reservedUsd: 0, reservations: 0 });
	});

	it("releases the reservation when the client aborts a non-streamed request in flight", async () => {
		await warmUp(1);
		upstream.answer = { costUsd: 1, hang: true };
		const abort = new AbortController();
		const pending = send(chat({ signal: abort.signal }));
		await upstream.arrived(2);
		expect(view(ledger).reservations).toBe(1);

		abort.abort();
		expect((await pending).status).toBe(499);
		expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 0, reservations: 0 });
	});

	it("releases the reservation when the client cancels a streamed response", async () => {
		await warmUp(1);
		upstream.answer = { costUsd: 1, hang: true };
		const response = await send(chat({ stream: true }));
		expect(response.status).toBe(200);
		await upstream.arrived(2);
		expect(view(ledger).reservations).toBe(1);

		await response.body?.cancel();
		await streamSettled();
		expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 0, reservations: 0 });
	});

	it.each([
		["a malformed body", () => chat({ body: "{" }), 400],
		["an unknown model", () => chat({ model: `${PROVIDER}/missing` }), 404],
		["a request aborted before dispatch", () => chat({ signal: AbortSignal.abort() }), 499],
	] as const)("releases the reservation on %s", async (_label, makeRequest, status) => {
		await warmUp(1);
		expect((await send(makeRequest())).status).toBe(status);
		expect(upstream.arrivals).toBe(1);
		expect(view(ledger)).toEqual({ settledUsd: 1, reservedUsd: 0, reservations: 0 });
	});
});
