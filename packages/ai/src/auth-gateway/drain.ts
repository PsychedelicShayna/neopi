import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { MeterObservation } from "../auth/meter-observation";
import type { CredentialBinding } from "../auth/types";
import { resolveUsedFraction, type UsageLimit, type UsageReport } from "../usage";
import { claudeCoupledWeeklyMeter, claudeRankingStrategy } from "../usage/claude";
import { codexRankingStrategy } from "../usage/openai-codex";

export const AUTH_GATEWAY_DRAIN_SAMPLE_INTERVAL_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;
const RESET_JITTER_MS = 60_000;
const HISTORY_LIMIT = 64;
const MODEL_LIMIT = 128;
const SHARE_LIMIT = 512;
const SERIES_LIMIT = 256;
const WINDOWS_PER_SERIES = 32;
const UNBOUND_LIMIT = 1024;
const LEDGER_LIMIT = 4096;
const PRIVATE_SCOPE_LIMIT = 4096;
const LEDGER_AGE_MS = 24 * HOUR_MS;
const SERIES_AGE_MS = 30 * LEDGER_AGE_MS;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const CALIBRATED_STEPS = 10;
const CALIBRATION_AGE_MS = 6 * HOUR_MS;
const EPSILON = 1e-9;
const GATEWAY_CLIENT = "";
const OWNER_PROBE_CLIENT = "\0owner-probe";
export const UNLISTED_PROBE_MODEL_LABEL = "<unlisted-probe>";

/** Internal match key for identities that must not be used as usage labels. */
export function authGatewayDrainMatchKey(value: string): string {
	// JSON encoding preserves exact string identity, including lone surrogates.
	return new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
}

const Tokens = type({
	input: "number >= 0",
	output: "number >= 0",
	cacheRead: "number >= 0",
	cacheWrite: "number >= 0",
});
type Tokens = typeof Tokens.infer;
const CostDisposition = type("'catalog-estimated' | 'unknown'");
type CostDisposition = typeof CostDisposition.infer;

/** One settled request. A request without a verified generation does not enter the ledger. */
export interface AuthGatewayDrainUsage {
	client: string | undefined;
	source?: "owner_probe";
	provider: string;
	model: string;
	/** Exact scope match for an unlisted model; its reported model label is fixed. */
	modelScopeKey?: string;
	readonly binding: CredentialBinding | undefined;
	at?: number;
	/** Earliest dispatch/attempt time at which the usage could have reached the meter. */
	startedAt?: number;
	tokens: Tokens;
	costUsd: number;
	/** Absent for older callers; positive finite cost implies a catalog estimate. */
	costDisposition?: CostDisposition;
}

export interface AuthGatewayDrainRecorder {
	record(usage: AuthGatewayDrainUsage): void;
	observe(observation: MeterObservation): void;
	/** Suppress attribution while work is unsettled. Unbound work may restore a known dispatch lower bound. */
	trackTurn?(provider: string, kind?: "unbound", since?: number): () => void;
	/** Redact a privately probed model before any response or polling sample is recorded. */
	protectModelScope?(scopeKey: string): void;
	/** Passive snapshot for one immutable account generation and one applicable meter. */
	forecastFor?(
		binding: CredentialBinding,
		limitId: string,
	): { observedAt: number | null; forecast: AuthGatewayDrainForecast };
}

export type AuthGatewayDrainCalibration = "uncalibrated" | "learning" | "calibrated";

export interface AuthGatewayDrainClientShare {
	client: string | null;
	source?: "owner_probe";
	attributedPct: number;
	uncertaintyPct: number;
	estimatedUsd: number;
	requests: number;
}

export interface AuthGatewayDrainModelRate {
	model: string;
	state: AuthGatewayDrainCalibration;
	ratePctPerUsd: number | undefined;
	ratePctPerMillionTokens?: number;
	relativeError: number;
	samples: number;
}

const Reading = type({
	at: "number",
	usedPct: "number >= 0",
	"resetsAt?": "number",
	"timeUncertaintyMs?": "number > 0",
});
type Reading = typeof Reading.infer;
const ModelTotals = type({
	model: "string",
	tokens: Tokens,
	requests: "number.integer >= 0",
	estimatedUsd: "number >= 0 | null",
	unknownCostRequests: "number.integer >= 0",
	costDisposition: "'catalog-estimated' | 'unknown' | 'mixed'",
});
export type AuthGatewayDrainIntervalModel = typeof ModelTotals.infer;
const Observation = type({
	at: "number",
	source: "'headers' | 'report'",
	state: "'fresh' | 'stale' | 'external' | 'calibration'",
	"reason?": "'binding' | 'cached' | 'age' | 'timing' | 'incomplete-ledger' | 'unbound-traffic'",
	"resetsAt?": "number",
	"usedPct?": "number >= 0",
	"deltaPct?": "number",
	"elapsedMs?": "number > 0",
	"elapsedUncertaintyMs?": "number > 0",
	"reset?": "'scheduled' | 'partial' | 'model-coupled' | 'unknown'",
	"resetAdjustmentPct?": "number >= 0",
	"attributedPct?": "number >= 0",
	"externalPct?": "number >= 0",
	"models?": ModelTotals.array().atMostLength(MODEL_LIMIT),
});
export type AuthGatewayDrainObservation = typeof Observation.infer;

export type AuthGatewayDrainForecast =
	| { state: "unknown"; reason: "stale" | "no-evidence" | "no-reset" }
	| {
			state: "estimated";
			ratePctPerHour: number;
			resetAt: number;
			usedPctBeforeReset: { low: number; high: number };
			models: { model: string; ratePctPerHour: number }[];
	  };

export interface AuthGatewayDrainWindowReport {
	limitId: string;
	label: string;
	modelId: string | undefined;
	resetsAt: number | undefined;
	usedPct: number | undefined;
	readingAt: number | undefined;
	lastSampleAt: number;
	granularityPct: number;
	cycleStartedAt: number | undefined;
	unmeasuredPct: number;
	clients: AuthGatewayDrainClientShare[];
	externalPct: number;
	externalUncertaintyPct: number;
	carriedPct: number;
	/** Unassigned reductions, in this window's units, since the cycle began. */
	resetAdjustmentPct: number;
	models: AuthGatewayDrainModelRate[];
	/** Read-only bounded history; header samples never consume settled usage. */
	observations: AuthGatewayDrainObservation[];
	forecast: AuthGatewayDrainForecast;
}

export interface AuthGatewayDrainAccountReport {
	account: string;
	provider: string;
	credentialIds: number[];
	windows: AuthGatewayDrainWindowReport[];
}

export interface AuthGatewayDrainReport {
	measureOnly: true;
	accounts: AuthGatewayDrainAccountReport[];
	history?: (Omit<AuthGatewayDrainAccountReport, "windows"> & {
		windows: Omit<AuthGatewayDrainWindowReport, "forecast">[];
	})[];
}

export interface AuthGatewayDrainMeterOptions {
	sample: () => Promise<readonly MeterObservation[] | null>;
	now?: () => number;
	intervalMs?: number;
	path?: string;
	persisted?: string;
}

const LedgerEntry = type({
	client: "string",
	model: "string",
	"modelScopeKey?": "string",
	at: "number",
	"startedAt?": "number",
	tokens: Tokens,
	costUsd: "number >= 0 | null",
});
type LedgerEntry = typeof LedgerEntry.infer;
const Share = type({ client: "string", model: "string", weight: "number >= 0" });
type Share = typeof Share.infer;
const Credit = type({
	client: "string",
	model: "string",
	pct: "number >= 0",
	systematic: "number >= 0",
	weight: "number >= 0",
	costUsd: "number >= 0",
	requests: "number.integer >= 0",
});
type Credit = typeof Credit.infer;
const CalibrationSample = type({
	at: "number",
	pct: "number >= 0",
	weight: "number > 0",
	costUsd: "number >= 0 | null",
});
type CalibrationSample = typeof CalibrationSample.infer;
const ModelCalibration = type({
	model: "string",
	samples: CalibrationSample.array().atMostLength(HISTORY_LIMIT),
});
type ModelCalibration = typeof ModelCalibration.infer;
const WindowFile = type({
	limitId: "string",
	"limitKey?": "string",
	label: "string",
	"modelId?": "string",
	"last?": Reading,
	"header?": Reading,
	sampledAt: "number",
	"reportObservedAt?": "number",
	granularity: "0.01 <= number <= 1",
	"cycleStartedAt?": "number",
	baselinePct: "number >= 0",
	externalPct: "number >= 0",
	resetAdjustmentPct: "number >= 0",
	"staleAt?": "number",
	"reportIssueAt?": "number",
	credits: Credit.array().atMostLength(SHARE_LIMIT),
	pool: Share.array().atMostLength(SHARE_LIMIT),
	calibration: ModelCalibration.array().atMostLength(MODEL_LIMIT),
	observations: Observation.array().atMostLength(HISTORY_LIMIT),
});
type WindowFile = typeof WindowFile.infer;
interface WindowState extends Omit<WindowFile, "credits" | "pool" | "calibration"> {
	credits: Map<string, Credit>;
	pool: Map<string, Share>;
	calibration: Map<string, ModelCalibration>;
}
const Binding = type({ provider: "string", credentialId: "number.integer", fingerprint: "string" });
const SeriesFile = type({
	binding: Binding,
	activeAt: "number",
	touchedAt: "number",
	"headerObservedAt?": "number",
	"headerRejectedAt?": "number",
	"ledgerTruncatedAt?": "number",
	ledger: LedgerEntry.array().atMostLength(LEDGER_LIMIT),
	windows: WindowFile.array().atMostLength(WINDOWS_PER_SERIES),
});
type SeriesFile = typeof SeriesFile.infer;
interface Series extends Omit<SeriesFile, "windows"> {
	windows: Map<string, WindowState>;
}
// Version 1 keyed data by row id alone. It cannot be attached to a verified generation.
const Coverage = type(["number", "number"]);
type Coverage = typeof Coverage.infer;
const UnboundTraffic = type({
	provider: "string",
	"times?": type("number").array().atMostLength(UNBOUND_LIMIT),
	"spans?": Coverage.array().atMostLength(UNBOUND_LIMIT),
	"truncatedAt?": "number",
});
type UnboundTraffic = { provider: string; spans: Coverage[]; truncatedAt?: number };
const DrainFile = type({
	version: "2",
	series: SeriesFile.array().atMostLength(SERIES_LIMIT),
	unbound: UnboundTraffic.array().atMostLength(SERIES_LIMIT),
	"unboundOverflowAt?": "number",
	"privateScopes?": type("string").array().atMostLength(PRIVATE_SCOPE_LIMIT).or("null"),
});

function seriesId(binding: CredentialBinding): string {
	return JSON.stringify([binding.provider, binding.credentialId, binding.fingerprint]);
}

function clientModelKey(credit: Pick<Credit, "client" | "model">): string {
	return JSON.stringify([credit.client, credit.model]);
}

function tokenCount(tokens: Tokens): number {
	return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

/** Measure only; no result from this ledger feeds request routing or enforcement. */
export class AuthGatewayDrainMeter implements AuthGatewayDrainRecorder {
	readonly #sample: AuthGatewayDrainMeterOptions["sample"];
	readonly #now: () => number;
	readonly #intervalMs: number;
	readonly #path: string | undefined;
	readonly #series = new Map<string, Series>();
	readonly #unbound = new Map<string, UnboundTraffic>();
	readonly #inFlight = new Map<string, { turns: number; unbound: number }>();
	readonly #inFlightOverflow = { turns: 0, unbound: 0 };
	#unboundOverflowAt: number | undefined;
	// On overflow, redact every model scope instead of forgetting which were private.
	#privateScopes: Set<string> | null = new Set();
	#timer: NodeJS.Timeout | undefined;
	#sampling: Promise<void> | undefined;
	#writeText: string | undefined;
	#writing: Promise<void> | undefined;

	constructor(options: AuthGatewayDrainMeterOptions) {
		this.#sample = options.sample;
		this.#now = options.now ?? Date.now;
		this.#intervalMs = options.intervalMs ?? AUTH_GATEWAY_DRAIN_SAMPLE_INTERVAL_MS;
		this.#path = options.path;
		if (options.persisted !== undefined) {
			try {
				if (options.persisted.length > MAX_FILE_BYTES) throw new Error("file too large");
				const state = DrainFile.assert(JSON.parse(options.persisted));
				for (const { provider, times, spans, truncatedAt } of state.unbound) {
					this.#unbound.set(provider, {
						provider,
						spans: spans ?? times?.map<Coverage>(at => [at, at]) ?? [],
						truncatedAt,
					});
				}
				this.#unboundOverflowAt = state.unboundOverflowAt;
				this.#privateScopes = state.privateScopes === null ? null : new Set(state.privateScopes);
				for (const entry of state.series) {
					const windows = new Map<string, WindowState>();
					for (const win of entry.windows) {
						windows.set(win.limitKey ?? authGatewayDrainMatchKey(win.limitId), {
							...win,
							credits: new Map(win.credits.map(credit => [clientModelKey(credit), credit])),
							pool: new Map(win.pool.map(share => [clientModelKey(share), share])),
							calibration: new Map(win.calibration.map(model => [model.model, model])),
						});
					}
					entry.headerObservedAt ??= entry.windows.reduce<number | undefined>(
						(latest, win) => (win.header ? Math.max(latest ?? -Infinity, win.header.at) : latest),
						undefined,
					);
					this.#series.set(seriesId(entry.binding), { ...entry, windows });
				}
				this.#prune(this.#now());
			} catch {
				// Schema diagnostics can include private generation material. Do not log the values.
				logger.warn("auth-gateway drain state unreadable; measurement restarts", { path: options.path });
			}
		}
	}

	static async open(options: Omit<AuthGatewayDrainMeterOptions, "persisted"> & { path: string }) {
		let persisted: string | undefined;
		try {
			const file = Bun.file(options.path);
			if ((await file.stat()).size > MAX_FILE_BYTES) throw new Error("file too large");
			persisted = await file.text();
		} catch (error) {
			if (!isEnoent(error))
				logger.warn("auth-gateway drain state unreadable; measurement restarts", { path: options.path });
		}
		return new AuthGatewayDrainMeter({ ...options, persisted });
	}

	#getSeries(binding: CredentialBinding, at: number): Series {
		const key = seriesId(binding);
		let series = this.#series.get(key);
		if (!series) {
			if (this.#series.size >= SERIES_LIMIT) {
				let oldest: [string, Series] | undefined;
				for (const entry of this.#series) if (!oldest || entry[1].touchedAt < oldest[1].touchedAt) oldest = entry;
				if (oldest) this.#series.delete(oldest[0]);
			}
			series = { binding: { ...binding }, activeAt: 0, touchedAt: at, ledger: [], windows: new Map() };
			this.#series.set(key, series);
		}
		series.touchedAt = Math.max(series.touchedAt, at);
		return series;
	}

	trackTurn(provider: string, kind?: "unbound", since?: number): () => void {
		const now = kind === "unbound" ? this.#now() : undefined;
		const startedAt =
			now === undefined || since === undefined || !Number.isFinite(since) ? now : Math.min(now, since);
		let active = this.#inFlight.get(provider);
		if (!active) {
			if (this.#inFlight.size >= SERIES_LIMIT) active = this.#inFlightOverflow;
			else {
				active = { turns: 0, unbound: 0 };
				this.#inFlight.set(provider, active);
			}
		}
		const tracked = active;
		tracked.turns++;
		if (startedAt !== undefined) tracked.unbound++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (--tracked.turns === 0 && tracked !== this.#inFlightOverflow) this.#inFlight.delete(provider);
			if (startedAt !== undefined) {
				tracked.unbound--;
				const at = this.#now();
				this.#recordUnbound(provider, Math.min(startedAt, at), at);
			}
		};
	}

	#recordUnbound(provider: string, start: number, end: number): void {
		let traffic = this.#unbound.get(provider);
		if (!traffic) {
			if (this.#unbound.size >= SERIES_LIMIT) {
				this.#unboundOverflowAt = Math.max(this.#unboundOverflowAt ?? -Infinity, end);
				return;
			}
			traffic = { provider, spans: [] };
			this.#unbound.set(provider, traffic);
		}
		traffic.spans.push([start, end]);
		if (traffic.spans.length > UNBOUND_LIMIT) {
			const [, lostEnd] = traffic.spans.shift()!;
			traffic.truncatedAt = Math.max(traffic.truncatedAt ?? -Infinity, lostEnd);
		}
	}

	record(usage: AuthGatewayDrainUsage): void {
		const { binding } = usage;
		const at = usage.at ?? this.#now();
		if (!Number.isFinite(at)) return;
		const startedAt =
			usage.startedAt !== undefined && Number.isFinite(usage.startedAt) ? Math.min(usage.startedAt, at) : undefined;
		if (!binding || binding.provider !== usage.provider) {
			this.#recordUnbound(usage.provider, startedAt ?? at, at);
			return;
		}
		const tokens = Tokens(usage.tokens);
		if (tokens instanceof type.errors || !Number.isFinite(tokenCount(tokens))) return;
		const known =
			usage.costDisposition === "catalog-estimated" || (usage.costDisposition === undefined && usage.costUsd > 0);
		const costUsd = known && Number.isFinite(usage.costUsd) && usage.costUsd >= 0 ? usage.costUsd : null;
		if (tokenCount(tokens) === 0 && !costUsd) return;
		const series = this.#getSeries(binding, at);
		if (usage.modelScopeKey !== undefined) this.protectModelScope(usage.modelScopeKey);
		series.ledger.push({
			client: usage.source === "owner_probe" ? OWNER_PROBE_CLIENT : (usage.client ?? GATEWAY_CLIENT),
			model: usage.model,
			modelScopeKey: usage.modelScopeKey,
			at,
			startedAt,
			tokens: { ...tokens },
			costUsd,
		});
		if (series.ledger.length > LEDGER_LIMIT) {
			const [lost] = series.ledger.splice(0, 1);
			series.ledgerTruncatedAt = Math.max(series.ledgerTruncatedAt ?? 0, lost.at);
		}
	}

	protectModelScope(scopeKey: string): void {
		if (!this.#privateScopes || this.#privateScopes.has(scopeKey)) return;
		if (this.#privateScopes.size < PRIVATE_SCOPE_LIMIT) this.#privateScopes.add(scopeKey);
		else this.#privateScopes = null;
		for (const { windows } of this.#series.values()) {
			for (const [key, win] of windows) {
				if (
					win.modelId !== undefined &&
					win.limitKey === undefined &&
					(this.#privateScopes === null || authGatewayDrainMatchKey(win.modelId) === scopeKey)
				) {
					redactWindow(win, key);
				}
			}
		}
	}

	observe({ binding, source, at, report, timeUncertaintyMs = 0 }: MeterObservation): void {
		if (!Number.isFinite(at)) return;
		const known = this.#series.get(seriesId(binding));
		if (source === "headers" && at <= (known?.headerObservedAt ?? -Infinity)) return;
		if (!report || report.provider !== binding.provider) {
			const series = source === "headers" ? this.#getSeries(binding, at) : known;
			if (!series) return;
			if (source === "headers") {
				series.headerObservedAt = at;
				series.headerRejectedAt = at;
			}
			for (const win of series.windows.values()) markIssue(series, win, { at, source, reason: "binding" });
			return;
		}

		const now = this.#now();
		const readingAt = source === "report" ? report.fetchedAt : at;
		const timed =
			source === "headers" ||
			(Number.isFinite(timeUncertaintyMs) &&
				timeUncertaintyMs >= 0 &&
				Number.isFinite(readingAt) &&
				readingAt <= Math.min(at, now) &&
				Number.isFinite(readingAt - timeUncertaintyMs) &&
				Number.isFinite(readingAt + timeUncertaintyMs));
		const series = this.#getSeries(binding, at);
		if (source === "headers") {
			series.headerObservedAt = at;
			series.headerRejectedAt = undefined;
		}
		const readings = new Map<UsageLimit, { win: WindowState; cur: Reading }>();
		const byId = new Map<string, { win: WindowState; cur: Reading }>();
		const privateMatch = new Map<UsageLimit, string>();
		for (const limit of report.limits) {
			const fraction = resolveUsedFraction(limit);
			if (fraction === undefined || !Number.isFinite(fraction * 100) || fraction < 0) continue;
			const modelId = limit.scope.modelId;
			const scopeKey =
				modelId !== undefined && (this.#privateScopes === null || this.#privateScopes.size > 0)
					? authGatewayDrainMatchKey(modelId)
					: undefined;
			if (scopeKey !== undefined) privateMatch.set(limit, scopeKey);
			const win = getWindow(
				series,
				limit,
				scopeKey !== undefined && (this.#privateScopes === null || this.#privateScopes.has(scopeKey)),
			);
			if (!win) continue;
			const cur: Reading = { at: readingAt, usedPct: fraction * 100 };
			const reset = limit.window?.resetsAt;
			if (reset !== undefined && Number.isFinite(reset)) cur.resetsAt = reset;
			if (source === "headers") {
				win.header = cur;
				appendObservation(win, { ...cur, source, state: "fresh" });
				continue;
			}
			if (!timed) {
				markIssue(series, win, { at: Math.min(at, now), source, reason: "timing", usedPct: cur.usedPct });
				continue;
			}
			if (timeUncertaintyMs > 0) cur.timeUncertaintyMs = timeUncertaintyMs;
			const prev = win.last;
			if (prev && latestAt(cur) <= earliestAt(prev)) continue;
			if (prev && earliestAt(cur) <= latestAt(prev)) {
				// Re-aligning a cached broker sample can shift its midpoint slightly.
				if (cur.usedPct === prev.usedPct && cur.resetsAt === prev.resetsAt) continue;
				markIssue(series, win, { at, source, reason: "timing", usedPct: cur.usedPct });
				continue;
			}
			if (now - earliestAt(cur) > this.#intervalMs * 3) {
				markIssue(series, win, { at, source, reason: "age", usedPct: cur.usedPct });
				continue;
			}
			if (prev && Math.abs(cur.usedPct - Math.round(cur.usedPct)) >= 1e-6) {
				const delta = Math.abs(cur.usedPct - prev.usedPct);
				if (delta > EPSILON) win.granularity = Math.max(0.01, Math.min(win.granularity, delta));
			}
			const reading = { win, cur };
			readings.set(limit, reading);
			byId.set(limit.id, reading);
		}
		if (source === "headers") {
			series.activeAt = Math.max(series.activeAt, readingAt);
			return;
		}

		// A scoped drop can rebase the child or debit the parent only if both
		// counters show a matching drop over the same pair of samples.
		const coupled = new Map<string, UsageLimit[]>();
		const coupledChildren = new Set<UsageLimit>();
		for (const [limit, { win, cur }] of readings) {
			const parentId = claudeCoupledWeeklyMeter(limit);
			const parent = parentId && byId.get(parentId);
			if (!parentId || !parent || !win.last || parent.win.last?.at !== win.last.at) continue;
			if (cur.usedPct > win.granularity / 2 || !meterDropped(win, cur) || !meterDropped(parent.win, parent.cur))
				continue;
			if (resetKind(win, cur) === "scheduled" || resetKind(parent.win, parent.cur) === "scheduled") continue;
			coupledChildren.add(limit);
			const peers = coupled.get(parentId);
			if (peers) peers.push(limit);
			else coupled.set(parentId, [limit]);
		}
		const unbound = this.#unbound.get(binding.provider);
		const active = this.#inFlight.get(binding.provider);
		const scopedByModel = new Map<string, ReadonlySet<UsageLimit>>();
		const applies = (model: string, limit: UsageLimit): boolean => {
			// Codex scopes use upstream meter labels, not catalog model IDs.
			if (report.provider !== "openai-codex" && limit.scope.modelId !== undefined)
				return limit.scope.modelId === model;
			let limits = scopedByModel.get(model);
			if (!limits) {
				limits = new Set(measurementLimits(report, model));
				scopedByModel.set(model, limits);
			}
			return limits.has(limit);
		};
		for (const [limit, { win, cur }] of readings) {
			series.activeAt = Math.max(series.activeAt, cur.at);
			win.sampledAt = now;
			win.reportObservedAt = Math.max(win.reportObservedAt ?? -Infinity, at);
			if (at >= (win.reportIssueAt ?? -Infinity)) win.reportIssueAt = undefined;
			const prev = win.last;
			const requests: LedgerEntry[] = [];
			let unknownReason: IntervalIssue | undefined;
			if (prev) {
				const earliestStart = earliestAt(prev);
				const latestEnd = latestAt(cur);
				const latestStart = latestAt(prev);
				const earliestEnd = earliestAt(cur);
				const resetBoundary = resetKind(win, cur) === "scheduled" ? prev.resetsAt : undefined;
				if (
					active?.unbound ||
					this.#inFlightOverflow.unbound ||
					(unbound?.truncatedAt ?? -Infinity) >= earliestStart ||
					(this.#unboundOverflowAt ?? -Infinity) >= earliestStart ||
					unbound?.spans.some(([start, end]) => end >= earliestStart && start <= latestEnd)
				) {
					unknownReason = "unbound-traffic";
				} else if (
					active?.turns ||
					this.#inFlightOverflow.turns ||
					(series.ledgerTruncatedAt ?? -Infinity) >= earliestStart
				) {
					unknownReason = "incomplete-ledger";
				}
				for (const request of series.ledger) {
					const start = request.startedAt ?? request.at;
					if (request.at < earliestStart || start > latestEnd) continue;
					if (request.modelScopeKey !== undefined && limit.scope.modelId !== undefined) {
						if (request.modelScopeKey !== privateMatch.get(limit)) continue;
					} else if (!applies(request.model, limit)) continue;
					// Totals use the nominal completion interval, so an ambiguous turn
					// is not counted twice. Attribution requires its whole span to fit.
					if (request.at > prev.at && request.at <= cur.at) requests.push(request);
					if (!unknownReason) {
						if (request.at === earliestStart && !prev.timeUncertaintyMs && request.startedAt === undefined)
							continue;
						if (
							start <= latestStart ||
							request.at > earliestEnd ||
							(resetBoundary !== undefined && start <= resetBoundary && request.at > resetBoundary)
						) {
							unknownReason = prev.timeUncertaintyMs || cur.timeUncertaintyMs ? "timing" : "incomplete-ledger";
						}
					}
				}
			}
			const siblings = coupled.get(limit.id);
			const affected = siblings && ((model: string) => siblings.some(sibling => applies(model, sibling)));
			observeReport(win, cur, requests, affected, coupledChildren.has(limit), unknownReason);
		}
	}

	start(): void {
		if (this.#timer) return;
		void this.sampleNow();
		this.#timer = setInterval(() => void this.sampleNow(), this.#intervalMs);
		this.#timer.unref();
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	async close(): Promise<void> {
		this.stop();
		await this.#sampling;
		this.#save();
		while (this.#writing) await this.#writing;
	}

	sampleNow(): Promise<void> {
		this.#sampling ??= this.#sampleOnce().finally(() => {
			this.#sampling = undefined;
		});
		return this.#sampling;
	}

	async #sampleOnce(): Promise<void> {
		try {
			const observations = await this.#sample();
			if (observations) for (const observation of observations) this.observe(observation);
		} catch {
			logger.warn("auth-gateway drain sample failed");
		}
		this.#prune(this.#now());
		this.#save();
	}

	#prune(now: number): void {
		for (const [provider, traffic] of this.#unbound) {
			traffic.spans = traffic.spans.filter(([, end]) => {
				if (end >= now - LEDGER_AGE_MS) return true;
				traffic.truncatedAt = Math.max(traffic.truncatedAt ?? -Infinity, end);
				return false;
			});
			if (traffic.spans.length === 0 && (traffic.truncatedAt ?? -Infinity) < now - SERIES_AGE_MS)
				this.#unbound.delete(provider);
		}
		for (const [key, series] of this.#series) {
			if (series.touchedAt < now - SERIES_AGE_MS) {
				this.#series.delete(key);
				continue;
			}
			series.ledger = series.ledger.filter(request => {
				if (request.at >= now - LEDGER_AGE_MS) return true;
				series.ledgerTruncatedAt = Math.max(series.ledgerTruncatedAt ?? 0, request.at);
				return false;
			});
			for (const [id, win] of series.windows) {
				if (Math.max(win.sampledAt, win.header?.at ?? 0, win.reportIssueAt ?? 0) < now - SERIES_AGE_MS)
					series.windows.delete(id);
			}
		}
	}
	forecastFor(
		binding: CredentialBinding,
		limitId: string,
	): { observedAt: number | null; forecast: AuthGatewayDrainForecast } {
		const series = this.#series.get(seriesId(binding));
		const window = series?.windows.get(authGatewayDrainMatchKey(limitId));
		if (!series || !window || window.limitKey !== undefined)
			return { observedAt: null, forecast: { state: "unknown", reason: "no-evidence" } };
		return {
			observedAt: window.last?.at ?? null,
			forecast: forecast(window, this.#now(), this.#intervalMs * 3, series.headerRejectedAt),
		};
	}

	report(visibleBindings?: Iterable<CredentialBinding>): AuthGatewayDrainReport {
		const now = this.#now();
		const active = new Map<string, { binding: CredentialBinding; series?: Series }>();
		let history: NonNullable<AuthGatewayDrainReport["history"]> | undefined;
		if (visibleBindings === undefined) {
			// Internal callers without an authority snapshot can inspect the last measured generation.
			for (const series of this.#series.values()) {
				if (series.windows.size === 0) continue;
				const id = accountId(series.binding);
				if (series.activeAt >= (active.get(id)?.series?.activeAt ?? -Infinity))
					active.set(id, { binding: series.binding, series });
			}
		} else {
			const visible = new Set<string>();
			for (const binding of visibleBindings) {
				const id = seriesId(binding);
				visible.add(id);
				active.set(accountId(binding), { binding, series: this.#series.get(id) });
			}
			for (const [id, series] of this.#series) {
				if (visible.has(id) || series.windows.size === 0) continue;
				(history ??= []).push({
					...accountProjection(series.binding),
					windows: sortedWindows(series).map(win => windowReport(win, now)),
				});
			}
			history?.sort((a, b) => a.account.localeCompare(b.account));
		}
		return {
			measureOnly: true,
			accounts: [...active]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([, { binding, series }]) => ({
					...accountProjection(binding),
					windows: series
						? sortedWindows(series).map(win => ({
								...windowReport(win, now),
								forecast: forecast(win, now, this.#intervalMs * 3, series.headerRejectedAt),
							}))
						: [],
				})),
			...(history && { history }),
		};
	}

	#save(): void {
		if (this.#path === undefined) return;
		// Keep newest generations when the disk budget is reached; never save a partial series.
		const unbound = JSON.stringify([...this.#unbound.values()]);
		const scopes = JSON.stringify(this.#privateScopes === null ? null : [...this.#privateScopes]);
		const entries: string[] = [];
		let bytes = Buffer.byteLength(unbound) + Buffer.byteLength(scopes) + 128;
		for (const series of [...this.#series.values()].sort((a, b) => b.touchedAt - a.touchedAt)) {
			const text = JSON.stringify({
				...series,
				windows: [...series.windows.values()].map(win => ({
					...win,
					credits: [...win.credits.values()],
					pool: [...win.pool.values()],
					calibration: [...win.calibration.values()],
				})),
			});
			bytes += Buffer.byteLength(text) + 1;
			if (bytes > MAX_FILE_BYTES) break;
			entries.push(text);
		}
		const overflow = this.#unboundOverflowAt === undefined ? "" : `,"unboundOverflowAt":${this.#unboundOverflowAt}`;
		this.#writeText = `{"version":2,"series":[${entries.join(",")}],"unbound":${unbound},"privateScopes":${scopes}${overflow}}`;
		this.#writing ??= this.#writeLoop(this.#path);
	}

	async #writeLoop(filePath: string): Promise<void> {
		const tempPath = `${filePath}.${process.pid}.tmp`;
		while (this.#writeText !== undefined) {
			const text = this.#writeText;
			this.#writeText = undefined;
			try {
				await Bun.write(tempPath, text, { mode: 0o600 });
				await fs.rename(tempPath, filePath);
			} catch (error) {
				logger.warn("auth-gateway drain state write failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		this.#writing = undefined;
	}
}

function accountId(binding: CredentialBinding): string {
	return `${binding.provider}:${binding.credentialId}`;
}

function accountProjection(binding: CredentialBinding): Omit<AuthGatewayDrainAccountReport, "windows"> {
	return { account: accountId(binding), provider: binding.provider, credentialIds: [binding.credentialId] };
}

function sortedWindows(series: Series): WindowState[] {
	return [...series.windows.values()].sort((a, b) => a.limitId.localeCompare(b.limitId));
}

function measurementLimits(report: UsageReport, modelId: string): UsageLimit[] {
	if (report.provider === "anthropic") {
		const applicable = claudeRankingStrategy.scopeLimitsForReserve?.(report, { modelId }) ?? [];
		const included = new Set(applicable);
		// Older/synthetic normalized account-wide rows may omit `shared`.
		return report.limits.filter(
			limit => included.has(limit) || (limit.scope.tier === undefined && limit.scope.shared !== false),
		);
	}
	if (report.provider === "openai-codex") return codexRankingStrategy.scopeLimits?.(report, { modelId }) ?? [];
	return report.limits.filter(limit => limit.scope.tier === undefined && limit.scope.shared !== false);
}

function redactWindow(win: WindowState, key: string): void {
	win.limitKey = key;
	win.limitId = `private:${key}`;
	win.label = UNLISTED_PROBE_MODEL_LABEL;
	win.modelId = UNLISTED_PROBE_MODEL_LABEL;
}

function getWindow(series: Series, limit: UsageLimit, privateModel: boolean): WindowState | undefined {
	const modelId = limit.scope.modelId;
	const key = authGatewayDrainMatchKey(limit.id);
	let win = series.windows.get(key);
	if (!win) {
		if (series.windows.size >= WINDOWS_PER_SERIES) return undefined;
		win = {
			limitId: limit.id,
			label: limit.label,
			modelId: limit.scope.modelId,
			sampledAt: 0,
			granularity: 1,
			baselinePct: 0,
			externalPct: 0,
			resetAdjustmentPct: 0,
			credits: new Map(),
			pool: new Map(),
			calibration: new Map(),
			observations: [],
		};
		series.windows.set(key, win);
	}
	if (privateModel && modelId !== undefined && win.limitKey === undefined) redactWindow(win, key);
	else if (win.limitKey === undefined) win.label = limit.label;
	return win;
}

function appendObservation(win: WindowState, observation: AuthGatewayDrainObservation): void {
	// Keep report evidence independently bounded so bursts of response headers cannot evict it.
	const limit = observation.source === "headers" ? HISTORY_LIMIT / 4 : (HISTORY_LIMIT * 3) / 4;
	let count = 0;
	for (let i = win.observations.length - 1; i >= 0; i--) {
		if (win.observations[i].source === observation.source && ++count >= limit) win.observations.splice(i, 1);
	}
	win.observations.push(observation);
}

type IntervalIssue = "timing" | "unbound-traffic" | "incomplete-ledger";

function earliestAt(reading: Reading): number {
	return reading.at - (reading.timeUncertaintyMs ?? 0);
}

function latestAt(reading: Reading): number {
	return reading.at + (reading.timeUncertaintyMs ?? 0);
}

function markIssue(
	series: Series,
	win: WindowState,
	issue: Pick<AuthGatewayDrainObservation, "at" | "source" | "reason" | "usedPct">,
): void {
	if (issue.at < Math.max(series.headerObservedAt ?? -Infinity, win.reportObservedAt ?? win.sampledAt)) return;
	if (issue.source === "report") {
		if (issue.at <= (win.reportIssueAt ?? -Infinity)) return;
		win.reportIssueAt = issue.at;
	}
	appendObservation(win, { ...issue, state: "stale" });
}

function meterDropped(win: WindowState, cur: Reading): boolean {
	return win.last !== undefined && cur.usedPct < win.last.usedPct - win.granularity / 2;
}

function resetKind(win: WindowState, cur: Reading): AuthGatewayDrainObservation["reset"] {
	const prev = win.last;
	if (!prev) return undefined;
	const boundary = prev.resetsAt;
	const dropped = meterDropped(win, cur);
	const advanced = boundary !== undefined && cur.resetsAt !== undefined && cur.resetsAt - boundary > RESET_JITTER_MS;
	if (boundary !== undefined && boundary > latestAt(prev) && boundary <= earliestAt(cur) && (advanced || dropped))
		return "scheduled";
	if (!dropped) return advanced ? "unknown" : undefined;
	return boundary !== undefined && cur.resetsAt !== undefined && Math.abs(cur.resetsAt - boundary) <= RESET_JITTER_MS
		? "partial"
		: "unknown";
}

function intervalModels(requests: readonly LedgerEntry[]): AuthGatewayDrainIntervalModel[] {
	const models = new Map<string, AuthGatewayDrainIntervalModel>();
	for (const { model, tokens, costUsd } of requests) {
		let entry = models.get(model);
		if (!entry) {
			if (models.size >= MODEL_LIMIT) continue;
			entry = {
				model,
				requests: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				estimatedUsd: null,
				unknownCostRequests: 0,
				costDisposition: "unknown",
			};
			models.set(model, entry);
		}
		entry.requests++;
		entry.tokens.input += tokens.input;
		entry.tokens.output += tokens.output;
		entry.tokens.cacheRead += tokens.cacheRead;
		entry.tokens.cacheWrite += tokens.cacheWrite;
		if (costUsd === null) entry.unknownCostRequests++;
		else entry.estimatedUsd = (entry.estimatedUsd ?? 0) + costUsd;
		entry.costDisposition =
			entry.estimatedUsd === null ? "unknown" : entry.unknownCostRequests > 0 ? "mixed" : "catalog-estimated";
	}
	return [...models.values()];
}

function observeReport(
	win: WindowState,
	cur: Reading,
	requests: readonly LedgerEntry[],
	affected: ((model: string) => boolean) | undefined,
	coupledChild: boolean,
	unknownReason: IntervalIssue | undefined,
): void {
	const prev = win.last;
	const reading: AuthGatewayDrainObservation = { at: cur.at, usedPct: cur.usedPct, source: "report", state: "fresh" };
	if (cur.resetsAt !== undefined) reading.resetsAt = cur.resetsAt;
	win.staleAt = undefined;
	if (!prev) {
		win.last = cur;
		win.cycleStartedAt = cur.at;
		win.baselinePct = cur.usedPct;
		appendObservation(win, reading);
		return;
	}
	const delta = cur.usedPct - prev.usedPct;
	reading.deltaPct = delta;
	reading.elapsedMs = cur.at - prev.at;
	const elapsedUncertainty = (prev.timeUncertaintyMs ?? 0) + (cur.timeUncertaintyMs ?? 0);
	if (elapsedUncertainty > 0) reading.elapsedUncertaintyMs = elapsedUncertainty;
	let reset = resetKind(win, cur);
	if (affected || coupledChild) reset = "model-coupled";
	win.last = cur;
	if (unknownReason && reset !== undefined && reset !== "scheduled") reset = "unknown";
	if (unknownReason || reset === "unknown") win.staleAt = cur.at;
	if (unknownReason) {
		reading.state = "stale";
		reading.reason = unknownReason;
	}
	if (reset) {
		reading.reset = reset;
		if (reset === "scheduled" || (reset === "model-coupled" && coupledChild)) {
			win.credits.clear();
			win.pool.clear();
			win.externalPct = 0;
			win.resetAdjustmentPct = 0;
			const boundary = reset === "scheduled" ? prev.resetsAt : undefined;
			win.cycleStartedAt = boundary ?? cur.at;
			win.baselinePct = boundary === undefined ? cur.usedPct : 0;
			const after = boundary === undefined ? requests : requests.filter(request => request.at > boundary);
			reading.models = intervalModels(after);
			if (boundary !== undefined && !unknownReason) {
				Object.assign(reading, attribute(win, cur.usedPct, after, cur.at, false));
			} else if (boundary !== undefined) {
				win.baselinePct = cur.usedPct;
				addRequestCredits(win, after);
			}
		} else {
			// A scoped reset is not a whole shared cycle reset. Keep unrelated contributions,
			// debiting only supported contributions in the *shared meter's own units*.
			const drop = Math.max(0, -delta);
			if (reset === "model-coupled" && affected && !unknownReason) {
				let eligible = 0;
				for (const credit of win.credits.values()) if (affected(credit.model)) eligible += credit.pct;
				const debit = Math.min(eligible, drop);
				for (const credit of win.credits.values())
					if (eligible > 0 && affected(credit.model)) {
						credit.pct *= 1 - debit / eligible;
						credit.systematic *= 1 - debit / eligible;
					}
				for (const [key, share] of win.pool) if (affected(share.model)) win.pool.delete(key);
				reading.resetAdjustmentPct = Math.max(0, drop - debit - EPSILON);
			} else {
				// Which clients were credited is not known. Keep the history and show the
				// unexplained adjustment instead of converting a credit into negative drain.
				win.pool.clear();
				reading.resetAdjustmentPct = drop;
			}
			win.resetAdjustmentPct += reading.resetAdjustmentPct;
			reading.models = intervalModels(requests);
			addRequestCredits(win, requests);
		}
		appendObservation(win, reading);
		return;
	}
	if (delta < 0) win.last = { ...cur, usedPct: prev.usedPct };
	reading.models = intervalModels(requests);
	if (unknownReason) {
		win.pool.clear();
		win.baselinePct += Math.max(0, delta);
		addRequestCredits(win, requests);
	} else {
		Object.assign(reading, attribute(win, Math.max(0, delta), requests, cur.at, true));
	}
	appendObservation(win, reading);
}

function addRequestCredits(win: WindowState, requests: readonly LedgerEntry[]): void {
	for (const request of requests) {
		const credit = creditFor(win, request.client, request.model);
		if (!credit) continue;
		credit.weight += tokenCount(request.tokens) / 1e6;
		credit.costUsd += request.costUsd ?? 0;
		credit.requests++;
	}
}

function creditFor(win: WindowState, client: string, model: string): Credit | undefined {
	const key = clientModelKey({ client, model });
	let credit = win.credits.get(key);
	if (!credit && win.credits.size < SHARE_LIMIT) {
		credit = { client, model, pct: 0, systematic: 0, weight: 0, costUsd: 0, requests: 0 };
		win.credits.set(key, credit);
	}
	return credit;
}

interface Rate {
	rate: number | undefined;
	ratePerUsd: number | undefined;
	relativeError: number;
	steps: number;
	samples: number;
}

function learnedRate(win: WindowState, model: string, now: number, sample?: CalibrationSample): Rate {
	const history = win.calibration.get(model)?.samples ?? [];
	let points = sample?.pct ?? 0;
	let weight = sample?.weight ?? 0;
	let cost = sample?.costUsd ?? 0;
	let pricedPoints = sample?.costUsd ? sample.pct : 0;
	let samples = 0;
	for (const entry of history) {
		if (entry.at < now - CALIBRATION_AGE_MS) continue;
		points += entry.pct;
		weight += entry.weight;
		if (entry.costUsd) {
			pricedPoints += entry.pct;
			cost += entry.costUsd;
		}
		samples++;
	}
	const steps = points / win.granularity;
	return {
		rate: steps + EPSILON >= 1 && weight > 0 ? points / weight : undefined,
		ratePerUsd: pricedPoints + EPSILON >= win.granularity && cost > 0 ? pricedPoints / cost : undefined,
		relativeError: steps >= 1 ? 1 / Math.sqrt(steps) : 1,
		steps,
		samples,
	};
}

function recordCalibration(win: WindowState, model: string, sample: CalibrationSample): void {
	let entry = win.calibration.get(model);
	if (!entry) {
		if (win.calibration.size >= MODEL_LIMIT) return;
		entry = { model, samples: [] };
		win.calibration.set(model, entry);
	}
	entry.samples.push(sample);
	if (entry.samples.length > HISTORY_LIMIT) entry.samples.shift();
}

function attribute(
	win: WindowState,
	observed: number,
	requests: readonly LedgerEntry[],
	at: number,
	calibrate: boolean,
): Pick<AuthGatewayDrainObservation, "state" | "reason" | "attributedPct" | "externalPct"> {
	const fresh = new Map<string, { weight: number; costUsd: number | null }>();
	const priorModels = new Set<string>();
	for (const share of win.pool.values()) priorModels.add(share.model);
	let truncated = false;
	for (const request of requests) {
		const { client, model, costUsd } = request;
		const weight = tokenCount(request.tokens) / 1e6;
		const credit = creditFor(win, client, model);
		if (credit) {
			credit.weight += weight;
			credit.costUsd += costUsd ?? 0;
			credit.requests++;
		} else {
			truncated = true;
		}
		if (weight <= 0) continue;
		const aggregate = fresh.get(model);
		if (aggregate) {
			aggregate.weight += weight;
			aggregate.costUsd = aggregate.costUsd === null || costUsd === null ? null : aggregate.costUsd + costUsd;
		} else if (fresh.size < MODEL_LIMIT) fresh.set(model, { weight, costUsd });
		else truncated = true;
		const pooledKey = JSON.stringify([client, model]);
		const pending = win.pool.get(pooledKey);
		if (pending) pending.weight += weight;
		else if (win.pool.size < SHARE_LIMIT) win.pool.set(pooledKey, { client, model, weight });
		else truncated = true;
	}
	if (truncated) {
		win.staleAt = at;
		win.pool.clear();
		win.baselinePct += observed;
		return { state: "stale", reason: "incomplete-ledger" };
	}
	if (win.pool.size === 0) {
		win.externalPct += observed;
		return { state: observed > EPSILON ? "external" : "fresh", attributedPct: 0, externalPct: observed };
	}

	let sample: CalibrationSample | undefined;
	let sampleKey: string | undefined;
	if (calibrate && fresh.size === 1) {
		const [[model, only]] = fresh;
		if (priorModels.size === 0 || (priorModels.size === 1 && priorModels.has(model))) {
			const past = learnedRate(win, model, at);
			let pooledWeight = 0;
			for (const share of win.pool.values()) pooledWeight += share.weight;
			// A large rise next to an independently learned rate cannot train that rate.
			if (past.rate === undefined || observed <= win.granularity + 2 * past.rate * pooledWeight + EPSILON) {
				sample = { at, pct: observed, ...only };
				sampleKey = model;
			}
		}
	}
	const rates = new Map<string, Rate>();
	let demand = 0;
	let totalWeight = 0;
	for (const share of win.pool.values()) {
		let rate = rates.get(share.model);
		if (!rate) {
			const past = learnedRate(win, share.model, at);
			rate =
				share.model === sampleKey
					? { ...learnedRate(win, share.model, at, sample), relativeError: past.relativeError }
					: past;
			rates.set(share.model, rate);
		}
		demand += share.weight * (rate.rate ?? 0);
		totalWeight += share.weight;
	}
	const relativeError = Math.sqrt([...rates.values()].reduce((sum, rate) => sum + rate.relativeError ** 2, 0));
	const allKnown = [...rates.values()].every(rate => rate.rate !== undefined);
	// There is no defensible weight split between unrelated models without rates.
	const proportional = rates.size === 1 && demand <= EPSILON && observed > 0;
	const attributed = proportional ? observed : Math.min(observed, demand);
	const fraction = demand > EPSILON ? attributed / demand : 0;
	const carry = Math.max(0, demand - attributed);
	const scale = carry > win.granularity ? win.granularity / carry : 1;
	for (const [key, share] of win.pool) {
		const rate = rates.get(share.model)?.rate;
		const pct = proportional ? (attributed * share.weight) / totalWeight : share.weight * (rate ?? 0) * fraction;
		const credit = creditFor(win, share.client, share.model);
		if (credit) {
			credit.pct += pct;
			credit.systematic += pct * relativeError;
		}
		if (proportional || (rate === undefined && observed > 0)) win.pool.delete(key);
		else if (rate !== undefined) {
			share.weight *= (1 - fraction) * scale;
			if (share.weight <= EPSILON) win.pool.delete(key);
		}
	}
	const remainder = Math.max(0, observed - attributed);
	const external = allKnown ? remainder : 0;
	win.externalPct += external;
	win.baselinePct += remainder - external;
	if (sample && sampleKey !== undefined) recordCalibration(win, sampleKey, sample);
	return {
		state: external > EPSILON ? "external" : sample ? "calibration" : "fresh",
		attributedPct: attributed,
		externalPct: external,
	};
}

function forecast(
	win: WindowState,
	now: number,
	freshnessMs: number,
	headerRejectedAt: number | undefined,
): AuthGatewayDrainForecast {
	const last = win.last;
	if (
		!last ||
		latestAt(last) > now ||
		now - earliestAt(last) > freshnessMs ||
		win.staleAt !== undefined ||
		win.reportIssueAt !== undefined ||
		(headerRejectedAt !== undefined && headerRejectedAt >= (win.reportObservedAt ?? win.sampledAt))
	)
		return { state: "unknown", reason: "stale" };
	if (last.resetsAt === undefined || last.resetsAt <= now) return { state: "unknown", reason: "no-reset" };
	let seen = 0;
	let elapsed = 0;
	let elapsedUncertainty = 0;
	const totals = new Map<string, number>();
	for (let i = win.observations.length - 1; i >= 0; i--) {
		const interval = win.observations[i];
		if (interval.source !== "report" || interval.elapsedMs === undefined) continue;
		if (interval.state === "stale" && elapsed === 0) return { state: "unknown", reason: "stale" };
		if (
			interval.at - interval.elapsedMs - (interval.elapsedUncertaintyMs ?? 0) < now - HOUR_MS ||
			interval.reset ||
			interval.state === "external" ||
			interval.state === "stale"
		)
			break;
		elapsed += interval.elapsedMs;
		elapsedUncertainty += interval.elapsedUncertaintyMs ?? 0;
		seen += Math.max(0, interval.deltaPct ?? 0);
		for (const model of interval.models ?? []) {
			const weight = tokenCount(model.tokens) / 1e6;
			totals.set(model.model, (totals.get(model.model) ?? 0) + weight);
		}
	}
	if (elapsed <= elapsedUncertainty || seen + EPSILON < 2 * win.granularity || totals.size === 0)
		return { state: "unknown", reason: "no-evidence" };
	let demand = 0;
	let error = win.granularity;
	const models: { model: string; ratePctPerHour: number }[] = [];
	for (const [model, weight] of totals) {
		if (weight <= 0) continue;
		const rate = learnedRate(win, model, now);
		if (rate.rate === undefined || rate.samples < 2) return { state: "unknown", reason: "no-evidence" };
		const predicted = rate.rate * weight;
		demand += predicted;
		error += predicted * rate.relativeError;
		models.push({ model, ratePctPerHour: (predicted * HOUR_MS) / elapsed });
	}
	if (demand <= 0 || Math.abs(demand - seen) > error) return { state: "unknown", reason: "no-evidence" };
	const remaining = {
		low: Math.max(0, last.resetsAt - latestAt(last)) / (elapsed + elapsedUncertainty),
		high: (last.resetsAt - earliestAt(last)) / (elapsed - elapsedUncertainty),
	};
	const bounded = (pct: number) => Math.min(Math.max(0, pct), Math.max(100, last.usedPct));
	return {
		state: "estimated",
		ratePctPerHour: (demand * HOUR_MS) / elapsed,
		resetAt: last.resetsAt,
		models,
		usedPctBeforeReset: {
			low: bounded(last.usedPct - win.granularity + Math.max(0, demand - error) * remaining.low),
			high: bounded(last.usedPct + win.granularity + (demand + error) * remaining.high),
		},
	};
}

function windowReport(win: WindowState, now: number): Omit<AuthGatewayDrainWindowReport, "forecast"> {
	let carriedPct = 0;
	const carriedBy = new Map<string, number>();
	const models = new Set(win.calibration.keys());
	for (const share of win.pool.values()) {
		models.add(share.model);
		const carried = share.weight * (learnedRate(win, share.model, now).rate ?? 0);
		carriedPct += carried;
		carriedBy.set(share.client, (carriedBy.get(share.client) ?? 0) + carried);
	}
	const clients = new Map<string, AuthGatewayDrainClientShare>();
	let totalWeight = 0;
	let systematic = 0;
	for (const credit of win.credits.values()) {
		models.add(credit.model);
		totalWeight += credit.weight;
		systematic += credit.systematic;
	}
	for (const credit of win.credits.values()) {
		let entry = clients.get(credit.client);
		if (!entry) {
			entry = {
				client: credit.client === GATEWAY_CLIENT || credit.client === OWNER_PROBE_CLIENT ? null : credit.client,
				...(credit.client === OWNER_PROBE_CLIENT && { source: "owner_probe" as const }),
				attributedPct: 0,
				uncertaintyPct: carriedBy.get(credit.client) ?? 0,
				estimatedUsd: 0,
				requests: 0,
			};
			clients.set(credit.client, entry);
		}
		entry.attributedPct += credit.pct;
		entry.uncertaintyPct +=
			credit.systematic + (totalWeight > 0 ? (win.granularity * credit.weight) / totalWeight : 0);
		entry.estimatedUsd += credit.costUsd;
		entry.requests += credit.requests;
	}
	const latest = win.last ?? win.header;
	return {
		limitId: win.limitId,
		label: win.label,
		modelId: win.modelId,
		resetsAt: latest?.resetsAt,
		usedPct: latest?.usedPct,
		readingAt: latest?.at,
		lastSampleAt: win.sampledAt || win.header?.at || 0,
		granularityPct: win.granularity,
		cycleStartedAt: win.cycleStartedAt,
		unmeasuredPct: win.baselinePct,
		clients: [...clients.values()].sort((a, b) => b.attributedPct - a.attributedPct),
		externalPct: win.externalPct,
		externalUncertaintyPct: systematic + win.granularity,
		carriedPct,
		resetAdjustmentPct: win.resetAdjustmentPct,
		models: [...models].sort().map(model => {
			const rate = learnedRate(win, model, now);
			const state =
				rate.rate === undefined
					? "uncalibrated"
					: rate.steps >= CALIBRATED_STEPS - EPSILON
						? "calibrated"
						: "learning";
			return {
				model,
				state,
				ratePctPerUsd: rate.ratePerUsd,
				ratePctPerMillionTokens: rate.rate,
				relativeError: rate.relativeError,
				samples: rate.samples,
			};
		}),
		observations: structuredClone(win.observations),
	};
}
