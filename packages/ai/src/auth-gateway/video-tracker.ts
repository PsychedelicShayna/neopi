import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { logger } from "@oh-my-pi/pi-utils";
import { fingerprintCredential } from "../auth/credential-binding";
import type { Api, Model, Usage } from "../types";
import { raceWithSignal } from "../utils/abort";
import { deterministicUuid } from "../utils/deterministic-id";
import { pollVideo } from "../video";
import type { VideoJob } from "../video/types";
import { type AuthGatewayActivity, AuthGatewayActivityRequest } from "./activity";
import { type AuthGatewayClientScope, hashAuthGatewayToken } from "./clients";
import {
	type AuthGatewayRouteOptions,
	type GatewayResolvedApiKey,
	buildGatewayApiKeyResolver,
	recordGatewayUsage,
	resolveGatewayApiKey,
	resolvePinnedGatewayApiKey,
} from "./dispatch";
import { resolveClientIdentity } from "./http";
import type { AuthGatewaySpendLedger } from "./spend";
import type { GatewayTrackedVideo, GatewayVideoBinding } from "./video-store";

const POLL_INTERVAL_MS = 5_000;
const VIDEO_REQUEST_TIMEOUT_MS = 30_000;
const VIDEO_SHUTDOWN_GRACE_MS = 2_000;
const BACKGROUND_ROUTE = "/v1/videos/:id (settlement)";

export function videoSessionId(model: Model<Api>): string {
	return deterministicUuid(`video\0${model.provider}/${model.id}`);
}

/** Capture the previously admitted credential, not whatever a later lookup would select. */
export function bindVideoCredential(
	opts: AuthGatewayRouteOptions,
	model: Model<Api>,
	key: GatewayResolvedApiKey,
): GatewayVideoBinding | undefined {
	if (key.credentialPin) return { credentialId: key.credentialPin.id, fingerprint: key.credentialPin.fingerprint };
	if (key.credentialId === undefined) {
		return { credentialId: null, fingerprint: hashAuthGatewayToken(key.apiKey) };
	}
	const row = opts.storage.credentials.list(model.provider).find(row => row.id === key.credentialId);
	if (!row || (row.credential.type === "oauth" && row.credential.access !== (key.oauthAccess ?? key.apiKey)))
		return undefined;
	const fingerprint = fingerprintCredential(row, key.apiKey);
	return fingerprint === undefined ? undefined : { credentialId: key.credentialId, fingerprint };
}

/** Submit and poll without rotating away from the job's bound upstream account. */
export function videoCallOptions(
	opts: AuthGatewayRouteOptions,
	model: Model<Api>,
	key: GatewayResolvedApiKey,
	signal: AbortSignal,
	peer: string,
) {
	return {
		apiKey: key.credentialPin
			? buildGatewayApiKeyResolver(opts, model, videoSessionId(model), key, signal, "video", peer)
			: key.apiKey,
		fetch: opts.fetch,
		signal,
	};
}

/** Reconstruct poll transport from the accepted submission, not current admission policy. */
function recordedVideoModel(job: GatewayTrackedVideo): Model<Api> {
	return {
		...buildModel({
			api: "openrouter-video",
			provider: job.provider,
			id: job.modelId,
			name: job.modelId,
			baseUrl: job.baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		}),
		baseUrl: job.baseUrl,
	};
}

function isTerminalVideo(job: VideoJob): boolean {
	return (
		job.status === "completed" || job.status === "failed" || job.status === "cancelled" || job.status === "expired"
	);
}

export class AuthGatewayVideoTracker {
	readonly #controller = new AbortController();
	readonly #submissions = new Set<Promise<VideoJob>>();
	#acceptingSubmissions = true;
	readonly #settling = new Map<string, Promise<void>>();
	readonly #meterWork = new Map<string, () => void>();
	#activeMembers: ReadonlySet<string> | undefined;
	#timer: NodeJS.Timeout | undefined;
	readonly #unstagedFinalBills = new Map<
		string,
		{ billedUsd: number; observedAt: number; trace: AuthGatewayActivityRequest }
	>();
	#sweep: Promise<void> | undefined;

	constructor(
		readonly host: AuthGatewayRouteOptions,
		readonly activity: AuthGatewayActivity,
		readonly ledger: AuthGatewaySpendLedger,
		readonly interval = POLL_INTERVAL_MS,
	) {}

	requestSignal(caller?: AbortSignal): AbortSignal {
		const timeout = AbortSignal.timeout(VIDEO_REQUEST_TIMEOUT_MS);
		return AbortSignal.any(caller ? [this.#controller.signal, timeout, caller] : [this.#controller.signal, timeout]);
	}

	get jobs() {
		return this.activity.videoJobs;
	}

	get stopped(): boolean {
		return this.#controller.signal.aborted;
	}

	submit(run: (signal: AbortSignal) => Promise<VideoJob>): Promise<VideoJob> | undefined {
		if (!this.#acceptingSubmissions) return undefined;
		const signal = this.requestSignal();
		const task = raceWithSignal(run(signal), signal);
		this.#submissions.add(task);
		const remove = () => this.#submissions.delete(task);
		void task.then(remove, remove);
		return task;
	}

	async drainSubmissions(): Promise<void> {
		this.#acceptingSubmissions = false;
		if (!this.#submissions.size) return;
		const deadline = AbortSignal.timeout(this.host.videoShutdownGraceMs ?? VIDEO_SHUTDOWN_GRACE_MS);
		await raceWithSignal(Promise.allSettled(this.#submissions), deadline).catch(() => {});
	}

	start(track?: (task: Promise<void>) => void): void {
		this.jobs.recoverSubmissions();
		if (this.host.drain?.trackTurn) {
			for (const { id, provider, at } of this.jobs.pendingMeterWork()) this.beginMetering(id, provider, at);
		}
		this.#timer = setInterval(() => {
			if (this.#sweep) return;
			const sweep = this.#run()
				.catch(() => logger.warn("auth-gateway video reconciliation could not complete"))
				.finally(() => {
					this.#sweep = undefined;
				});
			this.#sweep = sweep;
			track?.(sweep);
		}, this.interval);
		this.#timer.unref();
	}

	stop(): Promise<void> | undefined {
		if (this.stopped) return this.#sweep;
		clearInterval(this.#timer);
		this.#acceptingSubmissions = false;
		this.#controller.abort();
		for (const release of this.#meterWork.values()) release();
		this.#meterWork.clear();
		// No continuation may change these rows after stopping, even on direct router close.
		try {
			this.jobs.recoverSubmissions();
		} catch {
			// Keep the dispatched rows for startup recovery if the archive is unavailable.
			logger.warn("auth-gateway video acknowledgments require startup recovery");
		}
		return this.#sweep;
	}

	beginMetering(id: string, provider: string, since?: number): void {
		if (this.#meterWork.has(id)) return;
		const release = this.host.drain?.trackTurn?.(provider, "unbound", since);
		if (release) this.#meterWork.set(id, release);
	}

	endMetering(id: string): void {
		this.#meterWork.get(id)?.();
		this.#meterWork.delete(id);
	}

	setActiveMembers(members: ReadonlySet<string>): void {
		this.#activeMembers = members;
		this.#pruneMemberSpend();
	}

	resolveModel(job: GatewayTrackedVideo, resolve = this.host.resolveModel): Model<Api> | undefined {
		const model = resolve(`${job.provider}/${job.modelId}`);
		return model?.api === "openrouter-video" &&
			model.provider === job.provider &&
			model.id === job.modelId &&
			model.baseUrl === job.baseUrl
			? model
			: undefined;
	}

	async credential(
		job: GatewayTrackedVideo,
		model: Model<Api>,
		signal: AbortSignal,
		client?: AuthGatewayClientScope,
	): Promise<GatewayResolvedApiKey | undefined> {
		if (job.credentialId !== null) {
			await raceWithSignal(this.host.storage.credentials.revalidate(), signal);
			signal.throwIfAborted();
			if (
				client &&
				!client.allowsCredential(
					model.provider,
					this.host.storage.credentials.list(model.provider).find(row => row.id === job.credentialId),
				)
			)
				return undefined;
			return resolvePinnedGatewayApiKey(this.host.storage, model, videoSessionId(model), signal, {
				id: job.credentialId,
				fingerprint: job.fingerprint,
			});
		}
		if (client && !client.allowsCredential(model.provider, undefined)) return undefined;
		const key = await resolveGatewayApiKey(this.host, model, videoSessionId(model), signal, "video-reconciliation");
		return "status" in key || key.credentialId !== undefined || hashAuthGatewayToken(key.apiKey) !== job.fingerprint
			? undefined
			: key;
	}

	/** Persist billing evidence without waiting for the spend snapshot; the worker can replay it. */
	stageOutcome(
		job: GatewayTrackedVideo,
		result: VideoJob,
		submitTrace?: AuthGatewayActivityRequest,
		httpStatus = 202,
	): GatewayTrackedVideo | undefined {
		if (this.stopped || job.state !== "polling" || !isTerminalVideo(result)) return;
		const billedUsd = result.usage?.billedUsd;
		if (billedUsd !== undefined) {
			const observedAt = Date.now();
			const outcome = submitTrace?.videoSubmitOutcome(httpStatus, billedUsd) ?? null;
			const debit = this.#stageBill(job, billedUsd, observedAt, outcome);
			if (debit) submitTrace?.bill(billedUsd);
			return debit;
		} else if (this.jobs.finish(job.id, "polling")) {
			this.endMetering(job.id);
			this.#pruneMemberSpend();
		}
	}

	#stageBill(job: GatewayTrackedVideo, billedUsd: number, observedAt: number, submitOutcome: string | null) {
		if (!this.jobs.stage(job.id, billedUsd, observedAt, submitOutcome)) return;
		return { ...job, state: "debit" as const, billedUsd, observedAt, submitOutcome };
	}

	async observe(
		job: GatewayTrackedVideo,
		result: VideoJob,
		model: Model<Api>,
		trace?: AuthGatewayActivityRequest,
	): Promise<void> {
		const debit = this.stageOutcome(job, result);
		if (debit) await this.#reconcile(debit, model, trace);
	}

	async #run(): Promise<void> {
		const now = Date.now();
		this.jobs.expire(now);
		this.ledger.expireDelayed(now, this.jobs.pendingDebits());
		for (const job of this.jobs.ready(now)) {
			if (this.#controller.signal.aborted) return;
			const lastPoll = this.jobs.pollingExpired(job, now);
			let finalBill = this.#unstagedFinalBills.get(job.id);
			this.jobs.postpone(job.id, Date.now() + this.interval);
			try {
				const model = recordedVideoModel(job);
				if (job.state === "debit") {
					this.#unstagedFinalBills.delete(job.id);
					await this.#reconcile(job, model);
					continue;
				}
				if (!finalBill) {
					const signal = this.requestSignal();
					const key = this.host.excludeProviders?.has(job.provider)
						? undefined
						: await raceWithSignal(this.credential(job, model, signal), signal);
					if (this.stopped) break;
					if (!key) {
						this.jobs.pollIssue(job, "credential_unavailable", Date.now());
						continue;
					}
					const trace = this.#trace(job);
					const options = videoCallOptions(this.host, model, key, signal, "video-reconciliation");
					options.fetch = trace.wrapFetch(options.fetch ?? fetch);
					const result = await raceWithSignal(pollVideo(model, job.upstreamId, options), signal);
					signal.throwIfAborted();
					const billedUsd = result.usage?.billedUsd;
					if (!lastPoll || !isTerminalVideo(result) || billedUsd === undefined) {
						this.jobs.pollIssue(job, null, Date.now());
						if (!lastPoll) await this.observe(job, result, model, trace);
						continue;
					}
					finalBill = { billedUsd, observedAt: Date.now(), trace };
					this.#unstagedFinalBills.set(job.id, finalBill);
				}
				const debit = this.#stageBill(job, finalBill.billedUsd, finalBill.observedAt, null);
				this.#unstagedFinalBills.delete(job.id);
				if (debit) await this.#reconcile(debit, model, finalBill.trace);
			} catch {
				if (!this.#controller.signal.aborted) {
					this.jobs.pollIssue(job, "poll_failed", Date.now());
					logger.warn("auth-gateway video settlement remains pending");
				}
			} finally {
				// Never archive a bill that could not be staged. Retry the exact evidence on the next sweep.
				if (lastPoll && !finalBill && !this.stopped && this.jobs.archiveAfterLastPoll(job.id))
					this.endMetering(job.id);
			}
		}
		if (!this.#controller.signal.aborted) this.#pruneMemberSpend();
	}

	#trace(job: GatewayTrackedVideo): AuthGatewayActivityRequest {
		const trace = new AuthGatewayActivityRequest(this.activity, BACKGROUND_ROUTE, job.memberId, job.keyName);
		trace.selectRecordedModel(job.provider, job.listedModel, job.priceDisposition);
		return trace;
	}

	async #reconcile(
		job: GatewayTrackedVideo,
		model: Model<Api>,
		requestTrace?: AuthGatewayActivityRequest,
	): Promise<void> {
		const existing = this.#settling.get(job.id);
		if (existing) return existing;
		const billedUsd = job.billedUsd;
		const at = job.observedAt;
		if (billedUsd === null || at === null) throw new Error("Invalid staged video settlement");
		const charge = { estimatedInputUsd: 0, estimatedOutputUsd: 0, billedUsd };
		const pending = (async () => {
			await raceWithSignal(
				this.ledger.settleDelayed(job, job.capName ?? undefined, job.memberId ?? undefined, charge, at),
				this.#controller.signal,
			);
			if (this.#controller.signal.aborted) return;
			if (job.submitOutcome !== null) this.activity.restoreVideoSubmit(job);
			if (!this.jobs.finish(job.id, "debit")) return;
			this.endMetering(job.id);
			const usage: Usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				billedUsd,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: billedUsd },
			};
			if (job.submitOutcome === null) {
				const trace = requestTrace ?? this.#trace(job);
				trace.bill(billedUsd);
				if (trace.route === BACKGROUND_ROUTE) trace.finish(200);
			}
			recordGatewayUsage({ storage: this.host.storage }, model, resolveClientIdentity(new Headers()), usage, { at });
			this.#pruneMemberSpend();
		})().finally(() => this.#settling.delete(job.id));
		this.#settling.set(job.id, pending);
		return pending;
	}

	#pruneMemberSpend(): void {
		if (this.#activeMembers)
			this.ledger.trackMembers(new Set([...this.#activeMembers, ...this.jobs.pendingMembers()]));
	}
}
