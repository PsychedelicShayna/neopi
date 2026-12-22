import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	AuthGatewayClientTable,
	type AuthGatewayDrainClientShare,
	AuthGatewayDrainMeter,
	type AuthGatewayDrainMeterOptions,
	type AuthGatewayDrainWindowReport,
	createAuthGatewayRouter,
	hashAuthGatewayToken,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { bindMeterCredential, type MeterObservation } from "@oh-my-pi/pi-ai/auth/meter-observation";
import type { CredentialBinding } from "@oh-my-pi/pi-ai/auth/types";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { openaiCodexUsageProvider } from "@oh-my-pi/pi-ai/usage/openai-codex";
import { authGatewayDrainMatchKey } from "../src/auth-gateway/drain";

const T0 = Date.UTC(2026, 11, 8, 12);
const STEP_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;

interface LimitSpec {
	id?: string;
	usedPct: number;
	resetsAt?: number;
	modelId?: string;
	tier?: string;
	shared?: boolean;
	windowId?: string;
}

function usageReport(fetchedAt: number, credentialId: number, limits: readonly LimitSpec[]): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt,
		metadata: { credentialId },
		limits: limits.map((spec): UsageLimit => ({
			id: spec.id ?? "5h",
			label: spec.id ?? "5h",
			scope: { provider: "anthropic", modelId: spec.modelId, tier: spec.tier, shared: spec.shared },
			window: {
				id: spec.windowId ?? spec.id ?? "5h",
				label: spec.id ?? "5h",
				resetsAt: spec.resetsAt,
				durationMs: 5 * HOUR_MS,
			},
			amount: { used: spec.usedPct, limit: 100, unit: "percent" },
		})),
	};
}

function bindingFor(credentialId = 1, fingerprint = `generation-${credentialId}`): CredentialBinding {
	return { provider: "anthropic", credentialId, fingerprint };
}

function observed(at: number, limits: readonly LimitSpec[], binding = bindingFor()): MeterObservation {
	return { binding, source: "report", at, report: usageReport(at, binding.credentialId, limits) };
}

type Use = [client: string | undefined, model: string, costUsd: number];

/** A meter driven by a synthetic clock and a queue of synthetic usage reports. */
class Simulation {
	readonly clock: { now: number };
	readonly queue: MeterObservation[][] = [];
	readonly meter: AuthGatewayDrainMeter;

	constructor(options: Partial<AuthGatewayDrainMeterOptions> = {}, clock = { now: T0 }) {
		this.clock = clock;
		this.meter = new AuthGatewayDrainMeter({
			now: () => this.clock.now,
			sample: async () => this.queue.shift() ?? null,
			...options,
		});
	}

	use(
		client: string | undefined,
		model: string,
		costUsd: number | null,
		credentialId = 1,
		binding: CredentialBinding | null = bindingFor(credentialId),
		input = (costUsd ?? 1) * 1000,
	): void {
		this.clock.now += 1000;
		this.meter.record({
			client,
			provider: "anthropic",
			model,
			binding: binding ?? undefined,
			at: this.clock.now,
			tokens: { input, output: input / 10, cacheRead: input / 5, cacheWrite: input / 20 },
			costUsd: costUsd ?? 0,
			costDisposition: costUsd === null ? "unknown" : "catalog-estimated",
		});
	}

	/** Advance to the next reading and sample it. */
	async read(limits: readonly LimitSpec[], credentialId = 1, binding = bindingFor(credentialId)): Promise<void> {
		this.clock.now += STEP_MS;
		this.queue.push([observed(this.clock.now, limits, binding)]);
		await this.meter.sampleNow();
	}

	/** Record `uses`, then read the single `5h` window at `usedPct`. */
	async interval(uses: readonly Use[], usedPct: number): Promise<void> {
		for (const [client, model, cost] of uses) this.use(client, model, cost);
		await this.read([{ usedPct }]);
	}

	window(limitId = "5h", account = "anthropic:1"): AuthGatewayDrainWindowReport {
		const found = this.meter
			.report()
			.accounts.find(entry => entry.account === account)
			?.windows.find(entry => entry.limitId === limitId);
		if (!found) throw new Error(`no window ${account} ${limitId}`);
		return found;
	}

	share(client: string | null, limitId = "5h"): AuthGatewayDrainClientShare | undefined {
		return this.window(limitId).clients.find(entry => entry.client === client);
	}
}

/**
 * One client, two models with different drain per dollar: haiku drains 0.5 %/$,
 * opus 1 %/$ (2 %/$ when `opusRate` says so). Each is calibrated over ten
 * single-model intervals; haiku first, so nothing is carried into opus.
 */
async function calibrateTwoModels(
	sim: Simulation,
	haikuClient: string,
	opusClient: string,
	opusRate: number,
): Promise<number> {
	let used = 0;
	await sim.read([{ usedPct: used }]);
	for (let i = 0; i < 10; i++) await sim.interval([[haikuClient, "haiku", 2]], (used += 1));
	for (let i = 0; i < 10; i++) await sim.interval([[opusClient, "opus", 1]], (used += opusRate));
	return used;
}

describe("auth-gateway drain attribution", () => {
	it("splits one model's delta by its clients' token shares, not API-equivalent price", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 10 }]);
		sim.use("alice", "opus", 3);
		sim.use("bob", "opus", 3, 1, bindingFor(), 1000);
		await sim.read([{ usedPct: 14 }]);
		const window = sim.window();
		expect(window.usedPct).toBeCloseTo(14, 9);
		expect(window.unmeasuredPct).toBeCloseTo(10, 9);
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(3, 9);
		expect(sim.share("bob")?.attributedPct).toBeCloseTo(1, 9);
		expect(window.externalPct).toBe(0);
		expect(sim.share("alice")).toMatchObject({ estimatedUsd: 3, requests: 1 });
	});

	it("splits a two-model interval by learned rates, not by tokens or cost", async () => {
		const sim = new Simulation();
		let used = await calibrateTwoModels(sim, "bob", "alice", 2);
		const models = sim.window().models;
		expect(models.find(entry => entry.model === "haiku")).toMatchObject({ state: "calibrated" });
		expect(models.find(entry => entry.model === "haiku")?.ratePctPerUsd).toBeCloseTo(0.5, 9);
		expect(models.find(entry => entry.model === "opus")?.ratePctPerUsd).toBeCloseTo(2, 9);

		const before = { alice: sim.share("alice")?.attributedPct ?? 0, bob: sim.share("bob")?.attributedPct ?? 0 };
		// Same tokens and dollars in this interval, but the trained %/token differs fourfold.
		await sim.interval(
			[
				["alice", "opus", 2],
				["bob", "haiku", 2],
			],
			(used += 5),
		);
		const alice = (sim.share("alice")?.attributedPct ?? 0) - before.alice;
		const bob = (sim.share("bob")?.attributedPct ?? 0) - before.bob;
		expect(alice).toBeCloseTo(4, 9);
		expect(bob).toBeCloseTo(1, 9);
		// A naive token (or cost) split would have given each 2.5.
		expect(Math.abs(alice - 2.5)).toBeGreaterThan(1);
	});

	it("puts drain the proxy did not cause in external, never on clients", async () => {
		const sim = new Simulation();
		let used = 20;
		await sim.read([{ usedPct: used }]);
		// Uncalibrated, no proxy traffic at all: the whole delta is external.
		await sim.interval([], (used += 3));
		expect(sim.window().externalPct).toBeCloseTo(3, 9);
		expect(sim.window().clients).toHaveLength(0);

		for (let i = 0; i < 10; i++) await sim.interval([["alice", "opus", 1]], (used += 1));
		const alice = sim.share("alice")?.attributedPct ?? 0;
		const external = sim.window().externalPct;
		// Calibrated at 1 %/$: a 4-point rise beside $1 of proxy traffic is 3 points of someone else's.
		await sim.interval([["alice", "opus", 1]], (used += 4));
		expect((sim.share("alice")?.attributedPct ?? 0) - alice).toBeCloseTo(1, 9);
		expect(sim.window().externalPct - external).toBeCloseTo(3, 9);
		// The outlier does not inflate the learned rate.
		expect(sim.window().models[0]?.ratePctPerUsd).toBeCloseTo(1, 9);
	});

	it("closes the cycle on a reset and never attributes negative drain", async () => {
		const sim = new Simulation();
		const resetsAt = T0 + 20 * 60_000;
		await sim.read([{ usedPct: 50, resetsAt }]);
		sim.use("alice", "opus", 2);
		await sim.read([{ usedPct: 54, resetsAt }]);
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(4, 9);

		// Requests on either side of the reset; the reading after it is low again with a new reset time.
		sim.use("alice", "opus", 5);
		sim.clock.now = resetsAt + 60_000;
		sim.use("bob", "opus", 1.5);
		await sim.read([{ usedPct: 3, resetsAt: resetsAt + 5 * HOUR_MS }]);
		const window = sim.window();
		expect(window.cycleStartedAt).toBe(resetsAt);
		expect(window.unmeasuredPct).toBe(0);
		// Only bob's post-reset request explains the new cycle's 3 points; alice's pre-reset spend is gone.
		expect(window.clients.map(entry => entry.client)).toEqual(["bob"]);
		expect(sim.share("bob")?.attributedPct).toBeCloseTo(3, 9);
		for (const entry of window.clients) expect(entry.attributedPct).toBeGreaterThanOrEqual(0);
		expect(window.externalPct).toBeGreaterThanOrEqual(0);

		// An unclocked drop is ambiguous and cannot erase completed attribution.
		await sim.interval([["alice", "opus", 1]], 9);
		const beforeDrop = sim.window();
		const aliceBeforeDrop = sim.share("alice")?.attributedPct ?? 0;
		await sim.interval([["alice", "opus", 1]], 1);
		const dropped = sim.window();
		expect(dropped.cycleStartedAt).toBe(window.cycleStartedAt);
		expect(dropped.observations.at(-1)).toMatchObject({ reset: "unknown" });
		expect(sim.share("bob")?.attributedPct).toBeCloseTo(3, 9);
		expect(dropped.externalPct).toBeCloseTo(beforeDrop.externalPct, 9);
		await sim.interval([["alice", "opus", 1]], 2);
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(aliceBeforeDrop + 1, 9);
	});

	it("accumulates coarse integer readings instead of attributing zero forever", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 10 }]);
		// Three intervals read no change; the tick on the fourth spreads over all of them.
		await sim.interval([["alice", "opus", 1]], 10);
		await sim.interval([["bob", "opus", 1]], 10);
		await sim.interval([["alice", "opus", 2]], 11);
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(0.75, 9);
		expect(sim.share("bob")?.attributedPct).toBeCloseTo(0.25, 9);

		// A true rate of 0.25 %/$ read in whole percents: 0, 0, 0, 1, ...
		const coarse = new Simulation();
		let truth = 10;
		await coarse.read([{ usedPct: 10 }]);
		for (let i = 0; i < 40; i++) {
			truth += 0.25;
			await coarse.interval([["alice", "opus", 1]], Math.floor(truth + 1e-9));
		}
		const window = coarse.window();
		expect(window.models[0]?.ratePctPerUsd).toBeCloseTo(0.25, 9);
		expect(coarse.share("alice")?.attributedPct).toBeCloseTo(10, 9);
		expect(window.externalPct).toBeCloseTo(0, 9);
		expect(window.carriedPct).toBeCloseTo(0, 9);

		// Mid-step, the predicted but not yet visible drain is carried, not dropped (the zero
		// reading also joins the rate: 10 points over $41).
		await coarse.interval([["alice", "opus", 1]], 20);
		expect(coarse.window().carriedPct).toBeCloseTo(10 / 41, 9);
		expect(coarse.share("alice")?.attributedPct).toBeCloseTo(10, 9);
	});

	it("attributes a model-scoped window only to that model's traffic", async () => {
		const sim = new Simulation();
		const limits = (all: number, opus: number): LimitSpec[] => [
			{ id: "7d", usedPct: all },
			{ id: "7d-opus", usedPct: opus, modelId: "opus" },
		];
		await sim.read(limits(0, 0));
		sim.use("alice", "opus", 1);
		sim.use("bob", "sonnet", 1);
		await sim.read(limits(4, 2));
		const opus = sim.window("7d-opus");
		expect(opus.modelId).toBe("opus");
		expect(opus.clients.map(entry => entry.client)).toEqual(["alice"]);
		expect(sim.share("alice", "7d-opus")?.attributedPct).toBeCloseTo(2, 9);
		expect(sim.share("alice", "7d")?.attributedPct).toBe(0);
		expect(sim.share("bob", "7d")?.attributedPct).toBe(0);
		expect(sim.window("7d").unmeasuredPct).toBeCloseTo(4, 9);
	});

	it("reports more uncertainty for uncalibrated rates and mixed-model intervals", async () => {
		const relative = async (sim: Simulation, uses: readonly Use[], usedPct: number) => {
			const before = sim.share("alice") ?? { attributedPct: 0, uncertaintyPct: 0 };
			await sim.interval(uses, usedPct);
			const after = sim.share("alice");
			if (!after) throw new Error("alice unattributed");
			return (after.uncertaintyPct - before.uncertaintyPct) / (after.attributedPct - before.attributedPct);
		};

		const uncalibrated = new Simulation();
		await uncalibrated.read([{ usedPct: 0 }]);
		const uncalibratedRel = await relative(uncalibrated, [["alice", "opus", 2]], 2);

		const calibrated = new Simulation();
		let used = await calibrateTwoModels(calibrated, "alice", "alice", 1);
		const singleRel = await relative(calibrated, [["alice", "opus", 2]], (used += 2));
		const mixedRel = await relative(
			calibrated,
			[
				["alice", "opus", 1],
				["alice", "haiku", 2],
			],
			(used += 2),
		);

		expect(uncalibratedRel).toBeGreaterThanOrEqual(1);
		expect(singleRel).toBeLessThan(0.5);
		expect(mixedRel).toBeGreaterThan(singleRel);
		expect(mixedRel).toBeLessThan(uncalibratedRel);
		// Even a calibrated client's estimate carries at least its share of one reading step.
		expect(calibrated.share("alice")?.uncertaintyPct).toBeGreaterThan(calibrated.window().granularityPct);
	});

	it("ignores stale readings, ledgers by credential, and survives a failing sampler", async () => {
		const failing = new Simulation({
			sample: async () => {
				throw new Error("broker down");
			},
		});
		await failing.meter.sampleNow();
		expect(failing.meter.report()).toEqual({ measureOnly: true, accounts: [] });

		const sim = new Simulation();
		await sim.read([{ usedPct: 0 }]);
		sim.use("alice", "opus", 1, 2); // on a credential no report covers
		sim.use("bob", "opus", 1);
		await sim.read([{ usedPct: 2 }]);
		expect(sim.window().clients.map(entry => entry.client)).toEqual(["bob"]);

		// A cached report with an unchanged fetchedAt is not a new interval; carol stays pending.
		const fetchedAt = sim.clock.now;
		sim.use("carol", "opus", 1);
		sim.queue.push([observed(fetchedAt, [{ usedPct: 5 }])]);
		await sim.meter.sampleNow();
		expect(sim.window().usedPct).toBeCloseTo(2, 9);
		expect(sim.share("carol")).toBeUndefined();
		await sim.read([{ usedPct: 3 }]);
		expect(sim.share("carol")?.attributedPct).toBeCloseTo(1, 9);
		expect(sim.meter.report().accounts.map(entry => entry.account)).toEqual(["anthropic:1"]);
	});

	it("keeps initial headers separate from settled-token calibration", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 20 }]);
		const header = observed(sim.clock.now + 1, [{ usedPct: 22 }]);
		sim.meter.observe({ ...header, source: "headers" });
		expect(sim.window().externalPct).toBe(0);
		expect(sim.window().observations.at(-1)).toMatchObject({ source: "headers", state: "fresh", usedPct: 22 });
		sim.use("alice", "opus", 1);
		await sim.read([{ usedPct: 22 }]);
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(2, 9);
		expect(sim.window().observations.at(-1)).toMatchObject({
			source: "report",
			state: "calibration",
			models: [
				{
					model: "opus",
					tokens: { input: 1000, output: 100, cacheRead: 200, cacheWrite: 50 },
					estimatedUsd: 1,
					unknownCostRequests: 0,
				},
			],
		});
	});

	it("withholds a mixed-model split when neither model has its own rate", async () => {
		const sim = new Simulation();
		const resetsAt = T0 + HOUR_MS;
		await sim.read([{ usedPct: 3, resetsAt }]);
		sim.use("alice", "opus", 1);
		sim.use("bob", "haiku", null);
		await sim.read([{ usedPct: 8, resetsAt }]);
		const window = sim.window();
		expect(window.forecast).toEqual({ state: "unknown", reason: "no-evidence" });
		expect(window.unmeasuredPct).toBeCloseTo(8, 9);
		expect(window.clients.every(client => client.attributedPct === 0)).toBe(true);
		expect(window.observations.at(-1)?.models?.find(model => model.model === "haiku")).toMatchObject({
			estimatedUsd: null,
			unknownCostRequests: 1,
			costDisposition: "unknown",
		});
	});

	it("does not identify unbound provider traffic as an external jump, including tokenless media", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 3 }]);
		sim.use("media", "video", null, 1, null, 0);
		sim.use("alice", "opus", 1);
		await sim.read([{ usedPct: 8 }]);
		const window = sim.window();
		expect(window.externalPct).toBe(0);
		expect(window.clients).toMatchObject([{ client: "alice", attributedPct: 0 }]);
		expect(window.models.every(model => model.samples === 0)).toBe(true);
		expect(window.observations.at(-1)).toMatchObject({ state: "stale", reason: "unbound-traffic" });
	});

	it("withholds attribution during unbound work and for delayed reports from before it released", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 3 }]);
		const release = sim.meter.trackTurn("anthropic", "unbound");
		await sim.read([{ usedPct: 5 }]);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "unbound-traffic" });
		const delayedReading = observed(sim.clock.now + 1000, [{ usedPct: 8 }]);
		sim.clock.now += STEP_MS;
		release();
		// This result was captured during media work, but the media is no longer live.
		sim.meter.observe(delayedReading);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "unbound-traffic" });
		await sim.read([{ usedPct: 10 }]);
		expect(sim.window().externalPct).toBe(0);
		await sim.read([{ usedPct: 11 }]);
		expect(sim.window().externalPct).toBeCloseTo(1, 9);
	});

	it("does not call a turn external when it drains only after crossing a sampled baseline", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 10 }]);
		const startedAt = ++sim.clock.now;
		const release = sim.meter.trackTurn("anthropic");
		await sim.read([{ usedPct: 10 }]);
		sim.meter.record({
			client: "alice",
			binding: bindingFor(),
			provider: "anthropic",
			model: "opus",
			startedAt,
			at: ++sim.clock.now,
			tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
			costUsd: 1,
		});
		release();
		await sim.read([{ usedPct: 14 }]);
		expect(sim.window().externalPct).toBe(0);
		expect(sim.window().observations.at(-1)).toMatchObject({
			state: "stale",
			reason: "incomplete-ledger",
			models: [{ model: "opus", requests: 1 }],
		});
		expect(sim.share("alice")).toMatchObject({ requests: 1, attributedPct: 0 });
		await sim.read([{ usedPct: 15 }]);
		expect(sim.window().externalPct).toBeCloseTo(1, 9);
		expect(sim.share("alice")?.requests).toBe(1);
	});

	it("uses broker clock bounds at both interval endpoints and rejects unknowable or future samples", () => {
		const sim = new Simulation();
		const resetsAt = T0 + HOUR_MS;
		const broker = (fetchedAt: number, usedPct: number, timeUncertaintyMs: number) =>
			sim.meter.observe({
				...observed(fetchedAt, [{ usedPct, resetsAt }]),
				at: Math.max(fetchedAt, sim.clock.now),
				timeUncertaintyMs,
			});
		broker(T0, 10, 5_000);
		sim.use("alice", "opus", 1); // completion could precede or follow the initial sample
		sim.clock.now += STEP_MS;
		broker(sim.clock.now - 5_000, 12, 2_000);
		expect(sim.window().externalPct).toBe(0);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "timing" });
		expect(sim.window().forecast).toMatchObject({ state: "unknown", reason: "stale" });

		// A completion could also occur after the upper sample despite preceding its midpoint.
		sim.clock.now += STEP_MS;
		sim.use("alice", "opus", 1);
		const nearCompletion = sim.clock.now;
		sim.clock.now += 10_000;
		broker(nearCompletion + 1_000, 14, 2_000);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "timing" });
		expect(sim.window().externalPct).toBe(0);

		// The preceding uncertain endpoint belongs to both adjoining intervals.
		// Allow the first new reading to clear it, then collect two clean samples.
		sim.clock.now += STEP_MS;
		for (let used = 16; used <= 20; used += 2) {
			sim.use("alice", "opus", 1);
			sim.clock.now += STEP_MS;
			broker(sim.clock.now - 5_000, used, 2_000);
		}
		expect(sim.window().forecast).toMatchObject({ state: "estimated" });
		const good = sim.window().readingAt!;
		broker(good + 500, 20, 2_000); // the cached sample aligned with a different midpoint
		expect(sim.window().forecast).toMatchObject({ state: "estimated" });
		broker(good + 1000, 22, 2_000);
		expect(sim.window().forecast).toMatchObject({ state: "unknown", reason: "stale" });
		expect(sim.window().usedPct).toBe(20);

		sim.clock.now += STEP_MS;
		broker(sim.clock.now + 6 * 60_000, 60, 0);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "timing", usedPct: 60 });
		sim.clock.now++;
		broker(sim.clock.now, 50, Infinity);
		expect(sim.window().usedPct).toBe(20);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "timing", usedPct: 50 });
		expect(sim.window().forecast).toMatchObject({ state: "unknown", reason: "stale" });
	});

	it("keeps only the newest header capture and ignores older binding rejections", async () => {
		const sim = new Simulation();
		const resetsAt = T0 + HOUR_MS;
		await sim.read([{ usedPct: 10, resetsAt }]);
		for (let used = 12; used <= 14; used += 2) {
			sim.use("alice", "opus", 1);
			const fetchedAt = sim.clock.now + STEP_MS;
			sim.clock.now = fetchedAt + 1000;
			sim.meter.observe({ ...observed(fetchedAt, [{ usedPct: used, resetsAt }]), at: sim.clock.now });
		}
		const forecast = sim.window().forecast;
		expect(forecast.state).toBe("estimated");
		sim.meter.observe({ binding: bindingFor(), source: "report", at: sim.clock.now - 1 });
		expect(sim.window().forecast).toEqual(forecast);
		const earlier = sim.clock.now + 1;
		const newer = sim.clock.now + 2;
		sim.clock.now = newer;
		sim.meter.observe({ ...observed(newer, [{ usedPct: 73 }]), source: "headers" });
		sim.meter.observe({ ...observed(earlier, [{ usedPct: 21 }]), source: "headers" });
		sim.meter.observe({ ...observed(newer, [{ usedPct: 99 }]), source: "headers" });
		sim.meter.observe({ binding: bindingFor(), source: "headers", at: earlier });
		sim.meter.observe({ binding: bindingFor(), source: "report", at: earlier });
		expect(sim.window().forecast).toEqual(forecast);
		expect(sim.window().observations.filter(entry => entry.source === "headers")).toMatchObject([
			{ at: newer, source: "headers", state: "fresh", usedPct: 73 },
		]);
		expect(sim.window().observations.at(-1)).toMatchObject({ source: "headers", state: "fresh" });
	});

	it("forecasts linear burn before reset only while recent measured evidence is available", async () => {
		const sim = new Simulation();
		const resetsAt = T0 + 2 * HOUR_MS;
		await sim.read([{ usedPct: 10, resetsAt }]);
		for (let i = 0; i < 3; i++) await sim.read([{ usedPct: 10, resetsAt }]);
		expect(sim.window().forecast).toMatchObject({ state: "unknown", reason: "no-evidence" });
		for (let used = 11; used <= 20; used++) {
			sim.use("alice", "opus", null);
			await sim.read([{ usedPct: used, resetsAt }]);
		}
		const prediction = sim.window().forecast;
		expect(prediction.state).toBe("estimated");
		if (prediction.state !== "estimated") throw new Error("expected forecast");
		const heldOutPct = 20 + Math.floor((resetsAt - sim.clock.now) / (STEP_MS + 1000));
		expect(prediction.ratePctPerHour).toBeCloseTo((10 * HOUR_MS) / (10 * (STEP_MS + 1000) + STEP_MS), 7);
		expect(prediction.models[0]?.ratePctPerHour).toBeCloseTo(prediction.ratePctPerHour, 7);
		expect(prediction.usedPctBeforeReset.low).toBeLessThan(heldOutPct);
		expect(prediction.usedPctBeforeReset.high).toBeGreaterThan(heldOutPct);
		expect(sim.window().models[0]).toMatchObject({ ratePctPerUsd: undefined, state: "calibrated" });
		sim.clock.now += 4 * STEP_MS;
		expect(sim.window().forecast).toEqual({ state: "unknown", reason: "stale" });
		sim.clock.now -= 4 * STEP_MS;
		sim.meter.observe({ binding: bindingFor(), source: "headers", at: sim.clock.now });
		expect(sim.window().forecast).toEqual({ state: "unknown", reason: "stale" });
		expect(sim.window().observations.at(-1)).toMatchObject({ source: "headers", state: "stale", reason: "binding" });
	});

	it("recognizes a free/partial reset without rebasing the unchanged clock", async () => {
		const sim = new Simulation();
		const resetsAt = T0 + HOUR_MS;
		await sim.read([{ usedPct: 20, resetsAt }]);
		sim.use("alice", "opus", 1);
		await sim.read([{ usedPct: 22, resetsAt }]);
		const cycleStartedAt = sim.window().cycleStartedAt;
		await sim.read([{ usedPct: 16, resetsAt }]);
		expect(sim.window()).toMatchObject({ cycleStartedAt, resetsAt, usedPct: 16 });
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(2, 9);
		expect(sim.window().observations.at(-1)).toMatchObject({ reset: "partial", resetAdjustmentPct: 6 });
	});

	it("keeps cycle history on a drop without a clock and does not blame an unsettled turn on outside usage", async () => {
		const sim = new Simulation();
		await sim.read([{ usedPct: 20 }]);
		await sim.interval([["alice", "opus", 1]], 22);
		const cycleStartedAt = sim.window().cycleStartedAt;
		await sim.read([{ usedPct: 16 }]);
		expect(sim.window()).toMatchObject({ cycleStartedAt, usedPct: 16 });
		expect(sim.share("alice")?.attributedPct).toBeCloseTo(2);
		expect(sim.window().observations.at(-1)).toMatchObject({ reset: "unknown" });
		const settle = sim.meter.trackTurn("anthropic");
		await sim.read([{ usedPct: 24 }]);
		settle();
		expect(sim.window().externalPct).toBeCloseTo(0, 9);
		expect(sim.window().observations.at(-1)).toMatchObject({ state: "stale", reason: "incomplete-ledger" });
	});

	it("clears the Fable contribution to weekly without converting its normalized percent to shared points", async () => {
		const sim = new Simulation();
		const resetsAt = T0 + 24 * HOUR_MS;
		const weekly = (shared: number, fable: number): LimitSpec[] => [
			{ id: "anthropic:7d", windowId: "7d", usedPct: shared, shared: true, resetsAt },
			{ id: "anthropic:7d:fable", windowId: "7d", usedPct: fable, tier: "fable", resetsAt },
		];
		await sim.read(weekly(20, 0));
		sim.use("standard", "claude-opus-5-5", 1);
		await sim.read(weekly(23, 0));
		sim.use("scoped", "claude-mythos-5", 1);
		await sim.read(weekly(28, 10));
		expect(sim.share("scoped", "anthropic:7d:fable")?.attributedPct).toBeCloseTo(10, 9);
		await sim.read(weekly(23, 0));
		expect(sim.window("anthropic:7d").observations.at(-1)).toMatchObject({
			reset: "model-coupled",
			resetAdjustmentPct: 0,
		});
		expect(sim.share("standard", "anthropic:7d")?.attributedPct).toBeCloseTo(3, 9);
		expect(sim.share("scoped", "anthropic:7d")?.attributedPct).toBeCloseTo(0, 9);
		expect(sim.window("anthropic:7d:fable").clients).toEqual([]);
	});

	it.each([false, true])("preserves an uncorroborated Fable drop (shared reading present: %s)", async withShared => {
		const sim = new Simulation();
		const sharedId = "anthropic:7d";
		const childId = "anthropic:7d:fable";
		const shared = (usedPct: number): LimitSpec => ({ id: sharedId, windowId: "7d", shared: true, usedPct });
		const child = (usedPct: number): LimitSpec => ({ id: childId, windowId: "7d", tier: "fable", usedPct });
		await sim.read([shared(20), child(0)]);
		for (let used = 23; used <= 32; used += 3) {
			sim.use("standard", "claude-opus-5-5", 1);
			await sim.read([shared(used), child(0)]);
		}
		sim.use("scoped", "claude-mythos-5", 1);
		await sim.read([shared(37), child(10)]);
		await sim.read(withShared ? [shared(37), child(0)] : [child(0)]);
		expect(sim.window(childId).observations.at(-1)).toMatchObject({ reset: "unknown", resetAdjustmentPct: 10 });
		expect(sim.share("scoped", childId)?.attributedPct).toBeCloseTo(10, 9);

		// A shared-only drop is likewise not evidence to debit the scoped client.
		await sim.read([shared(32), child(0)]);
		expect(sim.window(sharedId).observations.at(-1)).toMatchObject({ reset: "unknown", resetAdjustmentPct: 5 });
		expect(sim.share("scoped", sharedId)?.attributedPct).toBeCloseTo(5, 9);
		expect(sim.share("standard", sharedId)?.attributedPct).toBeCloseTo(12, 9);
		expect(sim.window(sharedId).models.find(model => model.model === "claude-opus-5-5")).toMatchObject({
			state: "calibrated",
		});
	});

	it.each([true, false])("calibrates Codex chat and parsed Spark meters (limit_name present: %s)", async named => {
		let now = T0;
		const meter = new AuthGatewayDrainMeter({ now: () => now, sample: async () => null });
		const binding = { ...bindingFor(), provider: "openai-codex" };
		const read = async (chat: number, spark: number) => {
			now += STEP_MS;
			const payload = {
				plan_type: "pro",
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: { used_percent: chat, limit_window_seconds: 17940, reset_at: 2_000_000_000 },
					secondary_window: { used_percent: 1, limit_window_seconds: 604740, reset_at: 2_000_500_000 },
				},
				additional_rate_limits: [
					{
						...(named && { limit_name: "GPT-5.3-Codex-Spark" }),
						metered_feature: "codex_bengalfox",
						rate_limit: {
							allowed: true,
							limit_reached: false,
							primary_window: { used_percent: spark, limit_window_seconds: 18000, reset_at: 2_000_001_000 },
							secondary_window: { used_percent: 61, limit_window_seconds: 604800, reset_at: 2_000_600_000 },
						},
					},
				],
			};
			const report = await openaiCodexUsageProvider.fetchUsage(
				{ provider: "openai-codex", credential: { type: "oauth", accessToken: "fake", accountId: "fixture" } },
				{ fetch: (() => Promise.resolve(Response.json(payload))) as unknown as FetchImpl },
			);
			if (!report) throw new Error("could not parse the Codex fixture");
			meter.observe({ binding, source: "report", at: now, report: { ...report, fetchedAt: now } });
		};
		await read(0, 0);
		for (const [client, model] of [
			["chat", "gpt-5.3-codex"],
			["spark", "gpt-5.3-codex-spark"],
		]) {
			meter.record({
				client,
				model,
				binding,
				provider: binding.provider,
				at: ++now,
				tokens: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
				costUsd: 0,
				costDisposition: "catalog-estimated",
			});
		}
		await read(2, 4);
		const windows = meter.report().accounts[0]?.windows;
		const chat = windows?.find(win => win.limitId === "openai-codex:primary");
		expect(chat?.clients.map(client => client.client)).toEqual(["chat"]);
		expect(chat?.clients[0]?.attributedPct).toBeCloseTo(2, 9);
		const spark = windows?.find(win => win.limitId === "openai-codex:spark:primary");
		expect(spark?.modelId).toBe(named ? "GPT-5.3-Codex-Spark" : "codex_bengalfox");
		expect(spark?.clients.map(client => client.client)).toEqual(["spark"]);
		expect(spark?.clients[0]?.attributedPct).toBeCloseTo(4, 9);
		expect(spark?.externalPct).toBe(0);
		expect(spark?.observations.at(-1)?.models).toMatchObject([
			{ estimatedUsd: 0, costDisposition: "catalog-estimated" },
		]);
	});

	it("isolates generations of the same row across sampling, races, and restart", async () => {
		const file = await fs.mkdtemp(path.join(os.tmpdir(), "gw-drain-binding-"));
		try {
			const statePath = path.join(file, "state.json");
			const first = new Simulation({ path: statePath });
			const previous = bindingFor(1, "private-old");
			const current = bindingFor(1, "private-current");
			const resetsAt = T0 + HOUR_MS;
			await first.read([{ usedPct: 8, resetsAt }], 1, previous);
			for (const usedPct of [10, 12]) {
				first.use("old", "opus", 1, 1, previous);
				await first.read([{ usedPct, resetsAt }], 1, previous);
			}
			expect(first.meter.report([previous]).accounts[0]?.windows[0]?.forecast.state).toBe("estimated");
			first.use("old", "opus", 10, 1, previous);
			await first.meter.close();
			const second = new Simulation({ persisted: await Bun.file(statePath).text() }, first.clock);
			const rotated = second.meter.report([current]);
			expect(rotated.accounts).toEqual([
				{ account: "anthropic:1", provider: "anthropic", credentialIds: [1], windows: [] },
			]);
			expect(rotated.history?.[0]?.windows[0]).toMatchObject({ usedPct: 12 });
			expect(rotated.history?.[0]?.windows[0]).not.toHaveProperty("forecast");
			expect(JSON.stringify(rotated)).not.toContain("private-");
			await second.read([{ usedPct: 12 }], 1, current);
			second.meter.observe({ binding: previous, source: "report", at: second.clock.now });
			second.use("new", "opus", 1, 1, current);
			await second.read([{ usedPct: 13 }], 1, current);
			expect(second.window().clients.map(share => share.client)).toEqual(["new"]);
			expect(second.window().clients[0]?.attributedPct).toBeCloseTo(1, 9);
			expect(second.window().models[0]?.samples).toBe(1);
			const removed = second.meter.report([]);
			expect(removed.accounts).toEqual([]);
			expect(removed.history).toHaveLength(2);
			expect(removed.history?.flatMap(account => account.windows).map(win => win.usedPct)).toEqual([12, 13]);
			expect(removed.history?.every(account => account.windows.every(win => !("forecast" in win)))).toBe(true);
			expect(JSON.stringify(second.meter.report())).not.toContain("private-");
		} finally {
			await fs.rm(file, { recursive: true, force: true });
		}
	});
});

describe("auth-gateway drain persistence", () => {
	const dirs: string[] = [];
	afterEach(async () => {
		for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	async function tempPath(): Promise<string> {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-drain-"));
		dirs.push(dir);
		return path.join(dir, "auth-gateway.drain.json");
	}

	it("round-trips cycles, carried predictions, learned rates and pending requests through a restart", async () => {
		const file = await tempPath();
		const first = new Simulation({ path: file });
		let used = 0;
		await first.read([{ usedPct: used }]);
		for (let i = 0; i < 10; i++) {
			await first.interval(
				[
					["alice", "opus", 1],
					[undefined, "opus", 1],
				],
				(used += 2),
			);
		}
		// Predicted but not yet visible, then one request still pending at shutdown. The zero
		// reading is itself a calibration sample: 20 points over $20.5.
		await first.interval([["alice", "opus", 0.5]], used);
		const rate = 20 / 20.5;
		first.use("alice", "opus", 1);
		await first.meter.close();
		const saved = first.meter.report();
		expect(saved.accounts[0]?.windows[0]?.carriedPct).toBeCloseTo(0.5 * rate, 9);

		const second = new Simulation({ path: file, persisted: await Bun.file(file).text() }, first.clock);
		expect(second.meter.report()).toEqual(saved);
		expect(second.share(null)?.attributedPct).toBeCloseTo(10, 9);
		expect(second.window().models[0]).toMatchObject({ model: "opus", state: "calibrated" });

		// Restored rate, carry and pending request all count: $0.5 carried + $1 pending + $1 new.
		// The 8-point rise is far above that prediction, so it neither joins the rate nor lands on alice.
		await second.interval([["alice", "opus", 1]], used + 8);
		expect(second.share("alice")?.attributedPct).toBeCloseTo(10 + 2.5 * rate, 9);
		expect(second.window().externalPct).toBeCloseTo(8 - 2.5 * rate, 9);
		await second.meter.close();
	});

	it("attributes unlisted owner probes to the exact model-scoped window after restart", async () => {
		const file = await tempPath();
		const first = new Simulation({ path: file });
		const selectors = ["private-probe-alpha", "private-probe/beta"] as const;
		const providerIds = [
			`quota-${Buffer.from(selectors[0]).toString("base64url")}`,
			`quota-${encodeURIComponent(selectors[1])}`,
		];
		const opaqueId = (id: string) => `private:${authGatewayDrainMatchKey(id)}`;
		const limits = (alpha: number, beta: number, unrelated: number): LimitSpec[] => [
			...selectors.map((modelId, index) => ({
				id: providerIds[index],
				usedPct: index === 0 ? alpha : beta,
				modelId,
			})),
			{ id: "unrelated", usedPct: unrelated, modelId: "<unlisted-probe>" },
		];
		await first.read(limits(10, 20, 30));
		for (const [index, selector] of selectors.entries()) {
			first.meter.record({
				client: undefined,
				source: "owner_probe",
				provider: "anthropic",
				binding: bindingFor(),
				model: "<unlisted-probe>",
				modelScopeKey: authGatewayDrainMatchKey(selector),
				startedAt: first.clock.now + 500,
				at: first.clock.now + 1000,
				tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
				costUsd: index + 1,
			});
		}
		first.clock.now += 1000;
		await first.meter.close();
		const persisted = await Bun.file(file).text();
		const second = new Simulation({ path: file, persisted }, first.clock);
		expect(second.meter.report()).toEqual(first.meter.report());
		await second.read(limits(13, 25, 34));
		for (const [index, expectedDrain] of [3, 5].entries()) {
			const window = second.window(opaqueId(providerIds[index]));
			expect(window.clients).toEqual([
				expect.objectContaining({ client: null, source: "owner_probe", requests: 1, estimatedUsd: index + 1 }),
			]);
			expect(window.clients[0]?.attributedPct).toBeCloseTo(expectedDrain, 9);
			expect(window.externalPct).toBeCloseTo(0, 9);
			expect(window.models.map(entry => entry.model)).toEqual(["<unlisted-probe>"]);
		}
		expect(second.window("unrelated").clients).toHaveLength(0);
		expect(second.window("unrelated").externalPct).toBeCloseTo(4, 9);
		// After consumption and another restart, the provider can introduce a new window for the same model.
		await second.meter.close();
		const saved = await Bun.file(file).text();
		const third = new Simulation({ path: file, persisted: saved }, second.clock);
		const lateId = `late-${Buffer.from(selectors[0]).toString("hex")}`;
		await third.read([...limits(13, 25, 34), { id: lateId, usedPct: 8, modelId: selectors[0] }]);
		expect(third.window(opaqueId(lateId))).toMatchObject({
			modelId: "<unlisted-probe>",
			usedPct: 8,
			clients: [],
		});
		await third.meter.close();
		const later = await Bun.file(file).text();
		for (const selector of [...selectors, ...providerIds, lateId]) {
			expect(persisted).not.toContain(selector);
			expect(saved).not.toContain(selector);
			expect(JSON.stringify(first.meter.report())).not.toContain(selector);
			expect(JSON.stringify(second.meter.report())).not.toContain(selector);
			expect(later).not.toContain(selector);
			expect(JSON.stringify(third.meter.report())).not.toContain(selector);
		}
	});

	it("restarts measurement on a corrupt or malformed file and overwrites it on the next sample", async () => {
		for (const contents of ["{not json", JSON.stringify({ version: 1, windows: [{ account: 5 }], pending: [] })]) {
			const file = await tempPath();
			await Bun.write(file, contents);
			const queue: MeterObservation[][] = [[observed(T0, [{ usedPct: 7 }])]];
			const meter = await AuthGatewayDrainMeter.open({
				path: file,
				now: () => T0,
				sample: async () => queue.shift() ?? null,
			});
			expect(meter.report()).toEqual({ measureOnly: true, accounts: [] });
			await meter.sampleNow();
			await meter.close();
			const restored = await AuthGatewayDrainMeter.open({ path: file, now: () => T0, sample: async () => null });
			expect(restored.report().accounts[0]?.windows[0]?.usedPct).toBeCloseTo(7, 9);
		}
	});
});

describe("auth-gateway drain through the router", () => {
	let cleanup: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
		clearCustomApis();
	});

	it("ledgers every settled request on the credential it ran on and never refuses one", async () => {
		registerMockApi();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-drain-router-"));
		const storage = await AuthStorage.create(path.join(dir, "auth.db"));
		await storage.credentials.set("drain-mock", { type: "api_key", key: "fake-drain-key" });
		const row = storage.credentials.list("drain-mock")[0];
		const binding = bindMeterCredential(row);
		if (!binding) throw new Error("fixture credential could not be bound");
		const chat = createMockModel({
			provider: "drain-mock",
			id: "mock/drain-chat",
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		});
		let readingAt = Date.now() - 60_000;
		const queue: MeterObservation[][] = [];
		const meter = new AuthGatewayDrainMeter({
			now: () => Math.max(Date.now(), readingAt),
			sample: async () => queue.shift() ?? null,
		});
		const router = createAuthGatewayRouter({
			storage,
			drain: meter,
			resolveModel: id => (id === "drain-mock/mock/drain-chat" ? chat : undefined),
		});
		const table = new AuthGatewayClientTable(storage.sessions, []);
		table.set([{ name: "alice", tokenSha256: hashAuthGatewayToken("alice-token") }]);
		cleanup = async () => {
			router.close();
			table.close();
			storage.close();
			await fs.rm(dir, { recursive: true, force: true });
		};
		const alice = table.authenticate("alice-token");
		if (!alice) throw new Error("alice not authenticated");
		const chatRequest = (stream: boolean) =>
			new Request("http://gateway/v1/chat/completions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					model: "drain-mock/mock/drain-chat",
					stream,
					messages: [{ role: "user", content: "hi" }],
				}),
			});
		const turn = (costUsd: number) => ({
			content: ["ok"],
			usage: { input: 10, output: 5, cost: { input: costUsd, total: costUsd } },
		});
		const reading = (usedPct: number): MeterObservation => ({
			binding,
			source: "report",
			at: readingAt,
			report: { ...usageReport(readingAt, row.id, [{ usedPct }]), provider: binding.provider },
		});

		queue.push([reading(100)]);
		await meter.sampleNow();
		// The account window reads exhausted; the meter is measure-only, so every request is still served.
		chat.push(turn(0.3));
		chat.push(turn(0.1));
		chat.push(turn(0.2));
		expect((await router.route(chatRequest(false), "test", alice)).status).toBe(200);
		expect((await router.route(chatRequest(false), "test")).status).toBe(200);
		const streamed = await router.route(chatRequest(true), "test", alice);
		expect(streamed.status).toBe(200);
		expect(await streamed.text()).toContain("ok");
		// A streamed turn settles a few microtasks after its body ends.
		for (let i = 0; i < 100; i++) await Promise.resolve();

		readingAt = Date.now() + 1;
		queue.push([reading(100)]);
		await meter.sampleNow();
		const window = meter.report().accounts.find(entry => entry.credentialIds.includes(row.id))?.windows[0];
		expect(window?.clients.find(entry => entry.client === "alice")).toMatchObject({ requests: 2 });
		expect(window?.clients.find(entry => entry.client === "alice")?.estimatedUsd).toBeCloseTo(0.5, 9);
		expect(window?.clients.find(entry => entry.client === null)?.estimatedUsd).toBeCloseTo(0.1, 9);
	});
});
