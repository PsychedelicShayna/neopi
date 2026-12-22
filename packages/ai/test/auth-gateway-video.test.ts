import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AUTH_GATEWAY_SELECTION_PATH,
	AuthGatewayActivity,
	type AuthGatewayBootOptions,
	type AuthGatewayClient,
	type AuthGatewayOutcome,
	AuthGatewaySpendFileStore,
	AuthGatewaySpendLedger,
	hashAuthGatewayToken,
	startAuthGateway,
} from "@oh-my-pi/pi-ai/auth-gateway";
import type { AuthGatewayServerHandle } from "@oh-my-pi/pi-ai/auth-gateway/types";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { bindMeterCredential } from "@oh-my-pi/pi-ai/auth/meter-observation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { raceWithSignal } from "../src/utils/abort";
import { mediaMeterFixture } from "./helpers/media-meter";

const VIDEO_BYTES = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);

interface UpstreamRequest {
	url: string;
	method: string;
	authorization: string | null;
	body?: unknown;
}

interface Harness {
	url: string;
	storage: AuthStorage;
	upstream: UpstreamRequest[];
	handle: AuthGatewayServerHandle;
	dir: string;
}

function model(id: string, api: Api = "openrouter-video", kind: "video" | undefined = "video"): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...(kind !== undefined && { kind }),
	} satisfies ModelSpec<Api>);
}

interface HarnessOptions extends Pick<
	AuthGatewayBootOptions,
	"activity" | "clients" | "drain" | "selection" | "spendLedger" | "videoPollIntervalMs" | "videoShutdownGraceMs"
> {
	bearerTokens?: AuthGatewayBootOptions["bearerTokens"];
	beforeSubmit?: (signal: AbortSignal) => Promise<void>;
	submitResponse?: (signal: AbortSignal) => Promise<Response>;
	beforePoll?: () => Response | undefined;
	serveVideo?: boolean;
	upstreamKey?: string;
}

async function boot({
	beforeSubmit,
	submitResponse,
	beforePoll,
	serveVideo = true,
	upstreamKey = "openrouter-secret",
	bearerTokens = ["gw-token"],
	...options
}: HarnessOptions = {}): Promise<Harness> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-"));
	const storage = await AuthStorage.create(path.join(dir, "auth.db"));
	await storage.credentials.set("openrouter", [{ type: "api_key", source: "login", key: upstreamKey }]);
	const video = model("google/veo-3.1");
	const wrongApi = model("openrouter/auto", "openrouter", undefined);
	const upstream: UpstreamRequest[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		upstream.push({
			url,
			method,
			authorization: new Headers(init?.headers).get("authorization"),
			...(body !== undefined && { body }),
		});
		if (url.endsWith("/videos") && method === "POST") {
			if (submitResponse && init?.signal) return submitResponse(init.signal);
			if (beforeSubmit && init?.signal) await raceWithSignal(beforeSubmit(init.signal), init.signal);
			init?.signal?.throwIfAborted();
			return Response.json(
				{
					id: "job-upstream-123",
					polling_url: "https://openrouter.ai/api/v1/videos/job-upstream-123",
					status: "pending",
				},
				{ status: 202 },
			);
		}
		if (url.endsWith("/videos/job-upstream-123") && method === "GET") {
			const override = beforePoll?.();
			if (override) return override;
			return Response.json({
				id: "job-upstream-123",
				generation_id: "generation-456",
				polling_url: "https://openrouter.ai/api/v1/videos/job-upstream-123",
				status: "completed",
				unsigned_urls: ["https://openrouter.ai/api/v1/videos/job-upstream-123/content?index=0"],
				usage: { cost: 0.4, is_byok: false },
			});
		}
		if (url.endsWith("/videos/job-upstream-123/content") && method === "GET") {
			return new Response(VIDEO_BYTES, {
				headers: { "Content-Type": "video/mp4", "Content-Length": String(VIDEO_BYTES.byteLength) },
			});
		}
		return Response.json({ error: { message: "unexpected upstream request" } }, { status: 500 });
	};
	const handle = startAuthGateway({
		...options,
		bind: "127.0.0.1:0",
		bearerTokens,
		storage,
		listModels: () => (serveVideo ? [video, wrongApi] : [wrongApi]),
		resolveModel: id => {
			if (serveVideo && (id === video.id || id === `openrouter/${video.id}`)) return video;
			if (id === wrongApi.id || id === `openrouter/${wrongApi.id}`) return wrongApi;
			return undefined;
		},
		version: "test",
		fetch: fetchImpl,
	});
	return { url: handle.url, storage, upstream, handle, dir };
}

async function close(harness: Harness | undefined): Promise<void> {
	if (!harness) return;
	await harness.handle.close();
	harness.storage.close();
	await fs.rm(harness.dir, { recursive: true, force: true });
}

function gatewayHeaders(): Record<string, string> {
	return { Authorization: "Bearer gw-token", "Content-Type": "application/json" };
}

async function submit(
	harness: Harness,
	token = "gw-token",
	signal?: AbortSignal,
): Promise<{ response: Response; body: Record<string, unknown> }> {
	const response = await fetch(`${harness.url}/v1/videos`, {
		method: "POST",
		signal,
		headers: { ...gatewayHeaders(), Authorization: `Bearer ${token}` },
		body: JSON.stringify({
			model: "openrouter/google/veo-3.1",
			prompt: "A lighthouse in a storm",
			duration: 8,
			resolution: "1080p",
			aspect_ratio: "16:9",
			frame_images: [
				{
					type: "image_url",
					image_url: { url: "https://example.com/first.png" },
					frame_type: "first_frame",
				},
			],
			generate_audio: true,
			seed: 42,
		}),
	});
	return { response, body: (await response.json()) as Record<string, unknown> };
}

describe("auth-gateway asynchronous video generation", () => {
	let harness: Harness | undefined;
	afterEach(async () => {
		await close(harness);
		harness = undefined;
		vi.restoreAllMocks();
	});

	it("covers an accepted video until terminal no-bill settlement and then releases its unbound span", async () => {
		const measurement = mediaMeterFixture();
		harness = await boot({
			drain: measurement.meter,
			videoPollIntervalMs: 60_000,
			beforePoll: () => Response.json({ id: "job-upstream-123", status: "completed" }),
		});
		const binding = bindMeterCredential(harness.storage.credentials.list("openrouter")[0]);
		if (!binding) throw new Error("missing fixture credential");
		measurement.read(binding, 0.1);
		measurement.tick();
		const { response, body } = await submit(harness);
		expect(response.status).toBe(202);
		measurement.tick();
		expect(measurement.read(binding, 0.2)?.observations.at(-1)).toMatchObject({
			state: "stale",
			reason: "unbound-traffic",
		});
		measurement.tick();
		const poll = await fetch(`${harness.url}/v1/videos/${body.id}`, { headers: gatewayHeaders() });
		expect(await poll.json()).toMatchObject({ status: "completed" });
		measurement.tick();
		expect(measurement.read(binding, 0.3)?.observations.at(-1)).toMatchObject({
			state: "stale",
			reason: "unbound-traffic",
		});
		measurement.tick();
		expect(measurement.read(binding, 0.4)?.observations.at(-1)).toMatchObject({ state: "external" });
	});

	it("keeps a pre-restart cached meter reading unbound after the recovered job settles", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-meter-recovery-"));
		const activityPath = path.join(dir, "activity.sqlite");
		const meterPath = path.join(dir, "drain.json");
		let activity = await AuthGatewayActivity.open(activityPath);
		try {
			const original = mediaMeterFixture(Date.now() - 20_000, { path: meterPath });
			harness = await boot({ activity, drain: original.meter, videoPollIntervalMs: 60_000 });
			const binding = bindMeterCredential(harness.storage.credentials.list("openrouter")[0]);
			if (!binding) throw new Error("missing fixture credential");
			original.read(binding, 0.1);
			// This is the checkpoint a crash would leave. In-memory coverage for the
			// accepted job has not yet reached the drain file.
			await original.meter.close();
			const checkpoint = await Bun.file(meterPath).text();
			const { response, body } = await submit(harness);
			expect(response.status).toBe(202);
			const job = activity.videoJobs.pendingMeterWork().find(job => job.id === body.id);
			if (!job) throw new Error("missing persisted accepted job");
			const cachedAt = job.at + 5_000;
			const beforeRestart = harness;
			harness = undefined;
			await close(beforeRestart);
			activity.close();

			const resumed = mediaMeterFixture(job.at + 10_000, { persisted: checkpoint });
			activity = await AuthGatewayActivity.open(activityPath);
			harness = await boot({
				activity,
				drain: resumed.meter,
				videoPollIntervalMs: 60_000,
				beforePoll: () => Response.json({ id: "job-upstream-123", status: "completed" }),
			});
			const poll = await fetch(`${harness.url}/v1/videos/${body.id}`, { headers: gatewayHeaders() });
			expect(await poll.json()).toMatchObject({ status: "completed" });
			expect(activity.videoJobs.pendingMeterWork()).toEqual([]);
			const window = resumed.read(binding, 0.25, cachedAt);
			expect(window?.observations.at(-1)).toMatchObject({ state: "stale", reason: "unbound-traffic" });
			expect(window?.externalPct).toBe(0);
		} finally {
			const current = harness;
			harness = undefined;
			await close(current);
			activity.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("submits with the selected broker credential and reports the unpinned decision", async () => {
		harness = await boot({ selection: {} });
		const { response, body } = await submit(harness);
		expect(response.status).toBe(202);
		const gatewayId = body.id;
		expect(typeof gatewayId).toBe("string");
		expect(gatewayId).toMatch(/^[0-9a-f-]{36}$/);
		expect(JSON.stringify(body)).not.toContain("job-upstream-123");
		expect(body).toMatchObject({
			status: "pending",
			polling_url: `${harness.url}/v1/videos/${gatewayId}`,
		});
		expect(harness.upstream).toEqual([
			{
				url: "https://openrouter.ai/api/v1/videos",
				method: "POST",
				authorization: "Bearer openrouter-secret",
				body: {
					model: "google/veo-3.1",
					prompt: "A lighthouse in a storm",
					duration: 8,
					resolution: "1080p",
					aspect_ratio: "16:9",
					frame_images: [
						{
							type: "image_url",
							image_url: { url: "https://example.com/first.png" },
							frame_type: "first_frame",
						},
					],
					generate_audio: true,
					seed: 42,
				},
			},
		]);
		const requestId = response.headers.get("x-request-id");
		const receipt = await fetch(`${harness.url}${AUTH_GATEWAY_SELECTION_PATH}?requestId=${requestId}`, {
			headers: gatewayHeaders(),
		});
		expect(receipt.status).toBe(200);
		expect(await receipt.json()).toMatchObject({
			requestId,
			outcome: "succeeded",
			attempts: [
				{
					number: 1,
					selection: {
						reason: "native_policy",
						selected: { credentialId: harness.storage.credentials.list("openrouter")[0]!.id },
					},
				},
			],
		});
	});

	it("polls upstream, rewrites content URLs, and records reported completion cost", async () => {
		harness = await boot();
		const observed: Array<{ provider: string; model: string; costUsd?: number }> = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		const submitted = await submit(harness);
		const gatewayId = submitted.body.id as string;
		const response = await fetch(`${harness.url}/v1/videos/${gatewayId}`, {
			headers: { Authorization: "Bearer gw-token", "x-omp-app": "video-client" },
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id: gatewayId,
			status: "completed",
			polling_url: `${harness.url}/v1/videos/${gatewayId}`,
			generation_id: "generation-456",
			unsigned_urls: [`${harness.url}/v1/videos/${gatewayId}/content`],
			usage: { cost: 0.4 },
		});
		expect(harness.upstream.at(-1)).toMatchObject({
			url: "https://openrouter.ai/api/v1/videos/job-upstream-123",
			method: "GET",
			authorization: "Bearer openrouter-secret",
		});
		expect(observed).toEqual([
			expect.objectContaining({ provider: "openrouter", model: "google/veo-3.1", costUsd: 0.4 }),
		]);
	});

	it("streams content bytes and the upstream media type", async () => {
		harness = await boot();
		const submitted = await submit(harness);
		const gatewayId = submitted.body.id as string;
		const response = await fetch(`${harness.url}/v1/videos/${gatewayId}/content`, {
			headers: { Authorization: "Bearer gw-token" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		expect(response.headers.get("content-length")).toBe(String(VIDEO_BYTES.byteLength));
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(VIDEO_BYTES);
		expect(harness.upstream.at(-1)).toMatchObject({
			url: "https://openrouter.ai/api/v1/videos/job-upstream-123/content",
			authorization: "Bearer openrouter-secret",
		});
	});

	it("refuses a second bearer or altered job reference without sending upstream", async () => {
		const clients = [
			{ name: "submitter", tokenSha256: hashAuthGatewayToken("video-submitter") },
			{ name: "other", tokenSha256: hashAuthGatewayToken("video-other") },
		];
		const activity = new AuthGatewayActivity();
		const ledger = new AuthGatewaySpendLedger();
		const gateway = await boot({ activity, clients, spendLedger: ledger, videoPollIntervalMs: 60_000 });
		try {
			const { body, response } = await submit(gateway, "video-submitter");
			expect(response.status).toBe(202);
			const ref = String(body.id);
			const requested = (id: string, key: string) =>
				fetch(`${gateway.url}/v1/videos/${id}`, {
					headers: { Authorization: `Bearer ${key}`, "x-omp-install-id": "submitter" },
				});
			for (const id of [ref, `${ref}.other`]) {
				expect((await requested(id, "video-other")).status).toBe(404);
			}
			expect(gateway.upstream).toHaveLength(1);
			expect((await requested(ref, "video-submitter")).status).toBe(200);
			expect((await requested(ref, "video-submitter")).status).toBe(200);
			const billed = activity.query({ key: "submitter" }).filter(outcome => outcome.billedUsd !== null);
			expect(billed.map(outcome => outcome.billedUsd)).toEqual([0.4]);
			const afterLifetime = Date.now() + 86_400_001;
			activity.videoJobs.expire(afterLifetime);
			ledger.expireDelayed(afterLifetime, activity.videoJobs.pendingDebits());
			expect((await requested(ref, "video-submitter")).status).toBe(404);
			expect(gateway.upstream).toHaveLength(3);
		} finally {
			await close(gateway);
			activity.close();
		}
	});

	it("binds a reference to the verified owner bearer, including after restarting without auth", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-owner-"));
		const activityPath = path.join(dir, "activity.sqlite");
		const activity = await AuthGatewayActivity.open(activityPath);
		const first = await boot({ activity, bearerTokens: ["gw-token", "owner-two"] });
		let ref: string;
		try {
			const { response, body } = await submit(first);
			expect(response.status).toBe(202);
			ref = String(body.id);
			for (const suffix of ["", "/content"]) {
				const endpoint = `${first.url}/v1/videos/${ref}${suffix}`;
				expect((await fetch(endpoint, { headers: { Authorization: "Bearer owner-two" } })).status).toBe(404);
			}
			expect(first.upstream).toHaveLength(1);
			expect((await fetch(`${first.url}/v1/videos/${ref}`, { headers: gatewayHeaders() })).status).toBe(200);
		} finally {
			await close(first);
			activity.close();
		}
		const reopened = await AuthGatewayActivity.open(activityPath);
		const anonymous = await boot({ activity: reopened, bearerTokens: [] });
		try {
			for (const suffix of ["", "/content"]) {
				expect((await fetch(`${anonymous.url}/v1/videos/${ref}${suffix}`)).status).toBe(404);
			}
			expect(anonymous.upstream).toEqual([]);
		} finally {
			await close(anonymous);
			reopened.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("drains a sent POST on shutdown, then reconciles using the recorded transport after catalog removal", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-drain-"));
		const activityPath = path.join(dir, "activity.sqlite");
		const activity = await AuthGatewayActivity.open(activityPath);
		const entered = Promise.withResolvers<AbortSignal>();
		const acknowledge = Promise.withResolvers<void>();
		const member = {
			name: "member",
			tokenSha256: hashAuthGatewayToken("member-token"),
			spend: { period: "total", limitUsd: 0.3 },
		} as const;
		const first = await boot({
			activity,
			clients: [member],
			videoPollIntervalMs: 100,
			beforeSubmit: async signal => {
				entered.resolve(signal);
				await acknowledge.promise;
			},
		});
		try {
			const caller = new AbortController();
			const pending = submit(first, "member-token", caller.signal).catch(() => undefined);
			const upstreamSignal = await entered.promise;
			caller.abort();
			const closing = first.handle.close();
			expect(upstreamSignal.aborted).toBe(false);
			acknowledge.resolve();
			await closing;
			await pending;
			expect(first.upstream.map(request => request.method)).toEqual(["POST"]);
		} finally {
			acknowledge.resolve();
			await close(first);
			activity.close();
		}
		const reopened = await AuthGatewayActivity.open(activityPath);
		const ledger = new AuthGatewaySpendLedger();
		const second = await boot({
			activity: reopened,
			clients: [member],
			spendLedger: ledger,
			serveVideo: false,
			videoPollIntervalMs: 10,
		});
		const settled = Promise.withResolvers<void>();
		vi.spyOn(second.storage.usage, "observe").mockImplementation(() => settled.resolve());
		try {
			await settled.promise;
			expect(second.upstream.map(request => request.url)).toEqual([
				"https://openrouter.ai/api/v1/videos/job-upstream-123",
			]);
			expect(ledger.status("member").windows.total.enforcedTotalUsd).toBe(0.4);
			const report = await fetch(`${second.url}/admin/api/activity?model=openrouter%2Fgoogle%2Fveo-3.1&key=member`, {
				headers: gatewayHeaders(),
			});
			expect(await report.json()).toMatchObject({
				activity: expect.arrayContaining([expect.objectContaining({ billedUsd: 0.4, attempts: 1 })]),
				unreconciledVideo: [],
			});
		} finally {
			await close(second);
			await ledger.close();
			reopened.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("keeps an ambiguous acknowledgment owner-visible across restart without resubmitting", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-ambiguous-"));
		const activityPath = path.join(dir, "activity.sqlite");
		const activity = await AuthGatewayActivity.open(activityPath);
		const first = await boot({
			activity,
			beforeSubmit: async () => {
				throw new DOMException("private upstream details", "TimeoutError");
			},
		});
		let requestId: string;
		try {
			const { response } = await submit(first);
			expect(response.status).toBeGreaterThanOrEqual(400);
			requestId = response.headers.get("x-request-id") ?? "";
			expect(requestId).not.toBe("");
			expect(first.upstream).toHaveLength(1);
		} finally {
			await close(first);
			activity.close();
		}
		const reopened = await AuthGatewayActivity.open(activityPath);
		const second = await boot({ activity: reopened, videoPollIntervalMs: 10 });
		try {
			const report = await fetch(`${second.url}/admin/api/activity?requestId=${requestId}`, {
				headers: gatewayHeaders(),
			});
			const payload = await report.json();
			expect(payload).toMatchObject({
				unreconciledVideo: [{ requestId, model: "openrouter/google/veo-3.1", reason: "acknowledgment_unknown" }],
			});
			expect(JSON.stringify(payload)).not.toContain("private upstream details");
			expect(second.upstream).toEqual([]);
		} finally {
			await close(second);
			reopened.close();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("ignores an acknowledgment that arrives after the shutdown deadline and database close", async () => {
		const activity = new AuthGatewayActivity();
		const entered = Promise.withResolvers<void>();
		const acknowledgment = Promise.withResolvers<Response>();
		const accept = vi.spyOn(activity.videoJobs, "accept");
		const first = await boot({
			activity,
			videoShutdownGraceMs: 20,
			videoPollIntervalMs: 60_000,
			submitResponse: () => {
				entered.resolve();
				return acknowledgment.promise;
			},
		});
		const request = submit(first).catch(() => undefined);
		let closed = false;
		try {
			await entered.promise;
			await raceWithSignal(first.handle.close(), AbortSignal.timeout(1_000));
			await request;
			expect(activity.videoJobs.unreconciled({})).toMatchObject([{ reason: "acknowledgment_unknown" }]);
			activity.close();
			closed = true;
			acknowledgment.resolve(Response.json({ id: "late-id", status: "pending" }, { status: 202 }));
			// Let the deliberately late fetch/body continuation finish its microtasks.
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(accept).not.toHaveBeenCalled();
		} finally {
			acknowledgment.resolve(Response.json({ id: "late-id", status: "pending" }, { status: 202 }));
			await close(first);
			if (!closed) activity.close();
		}
	});

	it("does not count archived ambiguous submissions against the issuing bearer's queue", async () => {
		const activity = new AuthGatewayActivity();
		let ambiguous = true;
		const gateway = await boot({
			activity,
			beforeSubmit: async () => {
				if (ambiguous) throw new DOMException("fixture lost the acknowledgment", "TimeoutError");
			},
		});
		try {
			const earliest = (await submit(gateway)).response.headers.get("x-request-id") ?? "";
			for (let i = 1; i <= 64; i++) expect((await submit(gateway)).response.status).not.toBe(429);
			ambiguous = false;
			expect((await submit(gateway)).response.status).toBe(202);
			expect(gateway.upstream).toHaveLength(66);
			const report = await fetch(`${gateway.url}/admin/api/activity?requestId=${earliest}`, {
				headers: gatewayHeaders(),
			});
			expect(await report.json()).toMatchObject({
				unreconciledVideo: [{ requestId: earliest, reason: "acknowledgment_unknown" }],
			});
		} finally {
			await close(gateway);
			activity.close();
		}
	});

	it("settles a late completion once after a transient poll failure beyond the old grace deadline", async () => {
		const activity = new AuthGatewayActivity();
		const ledger = new AuthGatewaySpendLedger();
		const client = {
			name: "late",
			tokenSha256: hashAuthGatewayToken("late-token"),
			spend: { period: "total", limitUsd: 0.3 },
		} as const;
		const first = await boot({ activity, clients: [client], spendLedger: ledger, videoPollIntervalMs: 60_000 });
		let ref: string;
		try {
			const { response, body } = await submit(first, "late-token");
			expect(response.status).toBe(202);
			ref = String(body.id);
		} finally {
			await close(first);
		}
		const day = 86_400_000;
		const now = Date.now();
		// Age this persisted job without faking timers for other suites.
		activity.videoJobs.db
			.query("UPDATE gateway_video_jobs SET at = ?, expiresAt = ?, dueAt = ? WHERE id = ?")
			.run(now - 3 * day, now - 2 * day, now, ref);
		let failures = 0;
		const second = await boot({
			activity,
			clients: [client],
			spendLedger: ledger,
			videoPollIntervalMs: 10,
			beforePoll: () => (failures++ === 0 ? new Response(null, { status: 503 }) : undefined),
		});
		const backedOff = Promise.withResolvers<number>();
		const settled = Promise.withResolvers<void>();
		const issue = activity.videoJobs.pollIssue.bind(activity.videoJobs);
		vi.spyOn(activity.videoJobs, "pollIssue").mockImplementation((job, reason, at) => {
			issue(job, reason, at);
			if (reason === "poll_failed") backedOff.resolve(at);
		});
		vi.spyOn(second.storage.usage, "observe").mockImplementation(() => settled.resolve());
		try {
			const failedAt = await backedOff.promise;
			const row = activity.videoJobs.db
				.query<{ state: string; dueAt: number }, [string]>(
					"SELECT state, dueAt FROM gateway_video_jobs WHERE id = ?",
				)
				.get(ref);
			expect(row).toEqual({ state: "polling", dueAt: failedAt + 60_000 });
			activity.videoJobs.postpone(ref, Date.now());
			await settled.promise;
			expect(second.upstream).toHaveLength(2);
			expect(ledger.status("late").windows.total.enforcedTotalUsd).toBe(0.4);
			expect(activity.videoJobs.unreconciled({ key: "late" })).toEqual([]);
			expect(activity.query({ key: "late" }).filter(outcome => outcome.billedUsd !== null)).toHaveLength(1);
		} finally {
			await close(second);
			await ledger.close();
			activity.close();
		}
	});

	it.each(["completed with a bill", "completed without a bill", "retry after staging fails"])(
		"makes one final poll beyond the cutoff for a job %s",
		async result => {
			const activity = new AuthGatewayActivity();
			const client: AuthGatewayClient = {
				name: "ceiling",
				tokenSha256: hashAuthGatewayToken("ceiling-token"),
				spend: { period: "total", limitUsd: 1 },
			};
			const first = await boot({ activity, clients: [client], videoPollIntervalMs: 60_000 });
			let ref: string;
			let requestId: string;
			try {
				const { body, response } = await submit(first, "ceiling-token");
				expect(response.status).toBe(202);
				ref = String(body.id);
				requestId = response.headers.get("x-request-id") ?? "";
			} finally {
				await close(first);
			}

			const now = Date.now();
			const day = 86_400_000;
			activity.videoJobs.db
				.query("UPDATE gateway_video_jobs SET at = ?, expiresAt = ? WHERE id = ?")
				.run(now - 8 * day, now - 7 * day, ref);
			expect(activity.videoJobs.ready(now).map(job => job.id)).toEqual([ref]);
			const ledger = new AuthGatewaySpendLedger();
			const bill = result !== "completed without a bill";
			const failStage = result === "retry after staging fails";
			const gateway = await boot({
				activity,
				clients: [client],
				spendLedger: ledger,
				videoPollIntervalMs: 10,
				beforePoll: () => (bill ? undefined : Response.json({ id: "job-upstream-123", status: "completed" })),
			});
			const terminal = Promise.withResolvers<void>();
			if (bill) {
				vi.spyOn(gateway.storage.usage, "observe").mockImplementation(() => terminal.resolve());
			} else {
				const archive = activity.videoJobs.archiveAfterLastPoll.bind(activity.videoJobs);
				vi.spyOn(activity.videoJobs, "archiveAfterLastPoll").mockImplementation(id => {
					const archived = archive(id);
					terminal.resolve();
					return archived;
				});
			}
			const stagingFailed = Promise.withResolvers<void>();
			if (failStage) {
				activity.videoJobs.db
					.run(`CREATE TEMP TRIGGER block_video_staging BEFORE UPDATE OF state ON gateway_video_jobs
					WHEN NEW.state = 'debit' BEGIN SELECT RAISE(ABORT, 'fixture blocked debit staging'); END`);
				const stage = activity.videoJobs.stage.bind(activity.videoJobs);
				vi.spyOn(activity.videoJobs, "stage").mockImplementationOnce((...args) => {
					try {
						return stage(...args);
					} finally {
						activity.videoJobs.db.run("DROP TRIGGER block_video_staging");
						stagingFailed.resolve();
					}
				});
			}
			try {
				if (failStage) {
					await stagingFailed.promise;
					expect(activity.videoJobs.ready(Date.now())).toMatchObject([{ id: ref, state: "polling" }]);
					expect(
						activity.videoJobs.db.query("SELECT 1 FROM gateway_video_archive WHERE id = ?").get(ref),
					).toBeNull();
				}
				await terminal.promise;
				expect(gateway.upstream.map(request => request.method)).toEqual(["GET"]);
				expect(activity.videoJobs.ready(Date.now())).toEqual([]);
				const archived = activity.videoJobs.db
					.query(
						"SELECT upstreamId, provider, modelId, baseUrl, credentialId, capName FROM gateway_video_archive WHERE requestId = ?",
					)
					.get(requestId);
				const owner = await fetch(`${gateway.url}/admin/api/activity?requestId=${requestId}`, {
					headers: gatewayHeaders(),
				});
				const payload = await owner.json();
				if (bill) {
					expect(archived).toBeNull();
					expect(ledger.status("ceiling").windows.total.enforcedTotalUsd).toBe(0.4);
					expect(activity.query({ key: "ceiling" }).filter(outcome => outcome.billedUsd !== null)).toHaveLength(1);
					expect(payload).toMatchObject({ unreconciledVideo: [] });
				} else {
					expect(archived).toEqual({
						upstreamId: "job-upstream-123",
						provider: "openrouter",
						modelId: "google/veo-3.1",
						baseUrl: "https://openrouter.ai/api/v1",
						credentialId: 1,
						capName: "ceiling",
					});
					expect(payload).toMatchObject({ unreconciledVideo: [{ requestId, reason: "polling_deadline" }] });
					expect(JSON.stringify(payload)).not.toContain("job-upstream-123");
					expect(JSON.stringify(payload)).not.toContain("https://openrouter.ai/api/v1");
				}
			} finally {
				await close(gateway);
				await ledger.close();
				activity.close();
			}
		},
	);

	it.each([false, true])(
		"reports an immediate POST bill exactly once after restart (interrupt activity: %s)",
		async interrupt => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-submit-bill-"));
			const file = path.join(dir, "activity.sqlite");
			const activity = await AuthGatewayActivity.open(file);
			const client: AuthGatewayClient = {
				name: "submitter",
				tokenSha256: hashAuthGatewayToken("immediate-bill"),
				spend: { period: "total", limitUsd: 1 },
			};
			if (interrupt) {
				// The journal insert fails independently of the staged evidence, and the fault ends with this connection.
				activity.videoJobs.db.run(`CREATE TEMP TRIGGER block_submit_outcome BEFORE INSERT ON gateway_outcomes
				BEGIN SELECT RAISE(ABORT, 'fixture blocked submit activity'); END`);
			}
			const first = await boot({
				activity,
				clients: [client],
				videoPollIntervalMs: 60_000,
				submitResponse: async () =>
					Response.json(
						{
							id: "job-upstream-123",
							status: "completed",
							usage: { cost: 0.4 },
						},
						{ status: 202 },
					),
			});
			const report = async (gateway: Harness, requestId: string) =>
				(
					await fetch(`${gateway.url}/admin/api/activity?requestId=${requestId}`, { headers: gatewayHeaders() })
				).json();
			let ref: string;
			let requestId: string;
			try {
				const { body, response } = await submit(first, "immediate-bill");
				expect(response.status).toBe(202);
				ref = String(body.id);
				requestId = response.headers.get("x-request-id") ?? "";
				expect(await report(first, requestId)).toMatchObject({
					activity: interrupt ? [] : [{ requestId, key: "submitter", billedUsd: 0.4, attempts: 1 }],
				});
				expect(activity.videoJobs.pendingDebits().has(ref)).toBe(true);
			} finally {
				await close(first);
				activity.close();
			}

			const reopened = await AuthGatewayActivity.open(file);
			reopened.videoJobs.postpone(ref, Date.now());
			const ledger = new AuthGatewaySpendLedger();
			const second = await boot({
				activity: reopened,
				clients: [client],
				spendLedger: ledger,
				videoPollIntervalMs: 10,
			});
			const settled = Promise.withResolvers<void>();
			vi.spyOn(second.storage.usage, "observe").mockImplementation(() => settled.resolve());
			try {
				await settled.promise;
				expect(second.upstream).toEqual([]);
				expect(ledger.status("submitter").windows.total.enforcedTotalUsd).toBe(0.4);
				expect(await report(second, requestId)).toMatchObject({
					activity: [{ requestId, key: "submitter", billedUsd: 0.4, attempts: 1 }],
				});
				expect(reopened.query({ key: "submitter" }).filter(outcome => outcome.billedUsd !== null)).toHaveLength(1);
			} finally {
				await close(second);
				await ledger.close();
				reopened.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it("surfaces background credential loss to the owner without dispatching under another account", async () => {
		const activity = new AuthGatewayActivity();
		const first = await boot({ activity, videoPollIntervalMs: 100 });
		let requestId: string;
		try {
			const { response } = await submit(first);
			expect(response.status).toBe(202);
			requestId = response.headers.get("x-request-id") ?? "";
		} finally {
			await close(first);
		}
		const second = await boot({ activity, upstreamKey: "different-account", videoPollIntervalMs: 10 });
		const unavailable = Promise.withResolvers<void>();
		const pollIssue = activity.videoJobs.pollIssue.bind(activity.videoJobs);
		vi.spyOn(activity.videoJobs, "pollIssue").mockImplementation((job, issue, at) => {
			pollIssue(job, issue, at);
			if (issue === "credential_unavailable") unavailable.resolve();
		});
		try {
			await unavailable.promise;
			const report = await fetch(`${second.url}/admin/api/activity?requestId=${requestId}`, {
				headers: gatewayHeaders(),
			});
			expect(await report.json()).toMatchObject({
				unreconciledVideo: [{ requestId, reason: "credential_unavailable" }],
			});
			expect(second.upstream).toEqual([]);
		} finally {
			await close(second);
			activity.close();
		}
	});

	for (const interruption of ["before-debit-write", "after-debit-write"] as const) {
		it(`settles a disconnected, rotated bearer independently and replays ${interruption} exactly once`, async () => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-video-accounting-"));
			const activityPath = path.join(dir, "activity.sqlite");
			const spendPath = path.join(dir, "spend.json");
			const tempSnapshot = `${spendPath}.${process.pid}.tmp`;
			const original = "video-submitter";
			const rotated = "video-submitter-rotated";
			const capped = (bearer: string): AuthGatewayClient => ({
				name: "submitter",
				tokenSha256: hashAuthGatewayToken(bearer),
				spend: { period: "total", limitUsd: 0.3 },
			});
			const firstActivity = await AuthGatewayActivity.open(activityPath);
			const store = await AuthGatewaySpendFileStore.open(spendPath);
			const firstLedger = new AuthGatewaySpendLedger({ store });
			const entered = Promise.withResolvers<void>();
			const acknowledge = Promise.withResolvers<void>();
			const interrupted = Promise.withResolvers<void>();
			if (interruption === "before-debit-write") {
				// Make the real snapshot writer fail after SQLite stages the debit.
				await fs.mkdir(tempSnapshot);
				const flush = store.flush.bind(store);
				vi.spyOn(store, "flush").mockImplementation(async () => {
					try {
						await flush();
					} catch (error) {
						interrupted.resolve();
						throw error;
					}
				});
			} else {
				// Stop at the other crash boundary: the debit and its receipt are already on disk.
				vi.spyOn(firstActivity.videoJobs, "finish").mockImplementation(() => {
					interrupted.resolve();
					throw new Error("fixture interrupted after the spend snapshot");
				});
			}
			const first = await boot({
				activity: firstActivity,
				clients: [capped(original)],
				spendLedger: firstLedger,
				videoPollIntervalMs: 10,
				beforeSubmit: async () => {
					entered.resolve();
					await acknowledge.promise;
				},
			});
			let ref: string;
			try {
				const caller = new AbortController();
				const pending = submit(first, original, caller.signal);
				await entered.promise;
				caller.abort();
				await expect(pending).rejects.toThrow();
				first.handle.setClients([capped(rotated)]);
				acknowledge.resolve();
				await interrupted.promise;
				const pendingIds = firstActivity.videoJobs.pendingDebits();
				expect(pendingIds.size).toBe(1);
				ref = [...pendingIds][0];
				expect(first.upstream.some(request => request.method === "GET")).toBe(true);
				expect(
					(
						await fetch(`${first.url}/v1/videos/${ref}`, {
							headers: { Authorization: `Bearer ${rotated}` },
						})
					).status,
				).toBe(404);
				const upstreamRequests = first.upstream.length;
				expect((await submit(first, rotated)).response.status).toBe(503);
				expect(first.upstream).toHaveLength(upstreamRequests);
			} finally {
				acknowledge.resolve();
				await close(first);
				await firstLedger.close().catch(() => {});
				firstActivity.close();
			}

			const activity = await AuthGatewayActivity.open(activityPath);
			const ledger = new AuthGatewaySpendLedger({ store: await AuthGatewaySpendFileStore.open(spendPath) });
			expect(activity.videoJobs.pendingDebits().has(ref)).toBe(true);
			expect(ledger.status("submitter").windows.total.enforcedTotalUsd).toBe(
				interruption === "before-debit-write" ? 0 : 0.4,
			);
			if (interruption === "before-debit-write") await fs.rmdir(tempSnapshot);
			const settled = Promise.withResolvers<void>();
			const second = await boot({
				activity,
				clients: [capped(rotated)],
				spendLedger: ledger,
				videoPollIntervalMs: 10,
			});
			vi.spyOn(second.storage.usage, "observe").mockImplementation(() => settled.resolve());
			try {
				await settled.promise;
				expect(ledger.status("submitter").windows.total.enforcedTotalUsd).toBe(0.4);
				expect(activity.videoJobs.pendingDebits().has(ref)).toBe(false);
				expect(second.upstream).toEqual([]);
				expect((await submit(second, rotated)).response.status).toBe(429);
				expect(second.upstream).toEqual([]);
				const response = await fetch(`${second.url}/v1/me`, { headers: { Authorization: `Bearer ${rotated}` } });
				const report = (await response.json()) as { activity: AuthGatewayOutcome[] };
				expect(report.activity.every(row => row.billedUsd === null)).toBe(true);
				const expires = Date.now() + 86_400_001;
				activity.videoJobs.expire(expires);
				ledger.expireDelayed(expires, activity.videoJobs.pendingDebits());
				await ledger.flush();
				const snapshot = (await Bun.file(spendPath).json()) as { windows: { client: string }[]; delayed?: unknown };
				expect(snapshot.windows.map(row => row.client)).toEqual(Array(4).fill("submitter"));
				expect(snapshot.delayed).toBeUndefined();
			} finally {
				await close(second);
				await ledger.close();
				activity.close();
				await fs.rm(dir, { recursive: true, force: true });
			}
		});
	}

	it("rejects unknown references and unsupported routes before upstream dispatch", async () => {
		harness = await boot();
		for (const id of ["not-a-job!", crypto.randomUUID()]) {
			const unknown = await fetch(`${harness.url}/v1/videos/${id}`, { headers: gatewayHeaders() });
			expect(unknown.status).toBe(404);
		}
		const wrongApi = await fetch(`${harness.url}/v1/videos`, {
			method: "POST",
			headers: gatewayHeaders(),
			body: JSON.stringify({ model: "openrouter/openrouter/auto", prompt: "A lighthouse" }),
		});
		expect(wrongApi.status).toBe(400);
		expect(await wrongApi.json()).toMatchObject({
			error: { message: expect.stringContaining("does not support video") },
		});
		expect(harness.upstream).toHaveLength(0);
	});
});
