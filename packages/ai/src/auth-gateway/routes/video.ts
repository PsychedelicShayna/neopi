import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { withProviderCredentialBinding } from "../../auth-retry";
import { classifyGatewayError, type GatewayErrorClassification } from "../../error/gateway";
import * as videoServer from "../../providers/video-server";
import { raceWithSignal } from "../../utils/abort";
import { downloadVideo, pollVideo, submitVideo, VideoApiError } from "../../video";
import { authGatewayPriceDisposition } from "../clients";
import {
	type AuthGatewayRouteOptions,
	type GatewayResolvedApiKey,
	gatewayRequestLogFields,
	resolveGatewayApiKey,
} from "../dispatch";
import { codedErrorResponse, gatewayResponseHeaders, json } from "../http";
import type { GatewayTrackedVideo } from "../video-store";
import { type AuthGatewayVideoTracker, bindVideoCredential, videoCallOptions, videoSessionId } from "../video-tracker";

interface ResolvedVideoRequest {
	tracker: AuthGatewayVideoTracker;
	job: GatewayTrackedVideo;
	model: Model<Api>;
	apiKey: GatewayResolvedApiKey;
	signal: AbortSignal;
}

function aborted(): Response {
	return codedErrorResponse(499, "request_aborted", "client closed request");
}

function videoPrincipal(opts: AuthGatewayRouteOptions): string {
	return opts.client ? `member:${opts.client.memberId}` : (opts.ownerVideoPrincipal ?? "anonymous");
}

async function resolveVideoJob(
	opts: AuthGatewayRouteOptions,
	req: Request,
	id: string,
): Promise<ResolvedVideoRequest | Response> {
	if (req.signal.aborted) return aborted();
	const tracker = opts.videoTracker;
	if (!tracker) return codedErrorResponse(503, "api_error", "Video job tracking is unavailable");
	const signal = tracker.requestSignal(req.signal);
	if (signal.aborted) return aborted();
	const job = tracker.jobs.lookup(id, videoPrincipal(opts), Date.now());
	if (!job) return codedErrorResponse(404, "invalid_request_error", "Video job is not available to this key");
	const model = tracker.resolveModel(job, opts.resolveModel);
	if (!model)
		return codedErrorResponse(404, "invalid_request_error", "Video model is no longer available to this key");
	const apiKey = await raceWithSignal(tracker.credential(job, model, signal, opts.client), signal);
	if (!apiKey)
		return codedErrorResponse(403, "permission_error", "The credential that submitted this job is unavailable");
	return { tracker, job, model, apiKey, signal };
}

function videoError(error: unknown, operation: "submit" | "poll" | "content", peer: string): Response {
	const { status, type, message } = classifyGatewayError(error);
	logger.warn("auth-gateway video failed", { operation, status, peer });
	return codedErrorResponse(status, type, message);
}

/** OpenRouter-compatible `POST /v1/videos` asynchronous video submit handler. */
export async function handleVideoSubmit(opts: AuthGatewayRouteOptions, req: Request, peer: string): Promise<Response> {
	const startedAt = performance.now();
	const requestId = opts.activityRequest?.id ?? crypto.randomUUID();
	if (req.signal.aborted) return aborted();
	const tracker = opts.videoTracker;
	if (!tracker) return codedErrorResponse(503, "api_error", "Video job tracking is unavailable");
	const signal = tracker.requestSignal(req.signal);
	if (signal.aborted) return aborted();
	let parsed: videoServer.VideoParsedRequest;
	try {
		parsed = videoServer.parseRequest(await raceWithSignal(req.json(), signal));
	} catch (error) {
		if (signal.aborted) return aborted();
		return codedErrorResponse(400, "invalid_request_error", error instanceof Error ? error.message : String(error));
	}
	const model = opts.resolveModel(parsed.modelId);
	if (!model) return codedErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	if (model.api !== "openrouter-video") {
		return codedErrorResponse(
			400,
			"invalid_request_error",
			`Model ${parsed.modelId} does not support video generation`,
		);
	}
	let apiKey: GatewayResolvedApiKey | GatewayErrorClassification;
	try {
		apiKey = await raceWithSignal(resolveGatewayApiKey(opts, model, videoSessionId(model), signal, peer), signal);
	} catch {
		return aborted();
	}
	if (signal.aborted) return aborted();
	if ("status" in apiKey) return codedErrorResponse(apiKey.status, apiKey.type, apiKey.message);
	const binding = bindVideoCredential(opts, model, apiKey);
	if (!binding)
		return codedErrorResponse(
			403,
			"permission_error",
			"The selected credential could not be bound to this video job",
		);
	const baseUrl = URL.parse(model.baseUrl);
	if (
		!baseUrl ||
		!["http:", "https:"].includes(baseUrl.protocol) ||
		baseUrl.username ||
		baseUrl.password ||
		baseUrl.search ||
		baseUrl.hash
	) {
		return codedErrorResponse(503, "api_error", "Video transport cannot be retained safely");
	}
	const principal = videoPrincipal(opts);
	const memberId = opts.client?.memberId ?? null;
	const now = Date.now();
	tracker.jobs.expire(now);
	const ref = tracker.jobs.reserve(
		{
			...binding,
			principal,
			memberId,
			keyName: opts.client?.name ?? null,
			capName: opts.client?.spend ? opts.client.name : null,
			requestId,
			provider: model.provider,
			modelId: model.id,
			listedModel: opts.activityRequest?.listedModel ?? null,
			priceDisposition: authGatewayPriceDisposition(model),
			baseUrl: model.baseUrl,
		},
		now,
	);
	if (!ref) return codedErrorResponse(429, "rate_limit_error", "The gateway's retained video job queue is full");
	logger.info("auth-gateway request", {
		requestId,
		format: "video-submit",
		resolvedProvider: model.provider,
		resolvedModel: model.id,
		stream: false,
		peer,
		...gatewayRequestLogFields(opts, apiKey),
	});
	let acknowledged = false;
	let confirmedRejected = false;
	try {
		if (signal.aborted) return aborted();
		// Persist the acknowledgment independently of the caller's connection.
		const pinned =
			binding.credentialId === null
				? apiKey
				: {
						...apiKey,
						credentialPin: { id: binding.credentialId, fingerprint: binding.fingerprint },
					};
		const submission = tracker.submit(async signal => {
			const options = videoCallOptions(opts, model, pinned, signal, peer);
			const send = options.fetch ?? fetch;
			let dispatched = false;
			options.fetch = (input, init) => {
				signal.throwIfAborted();
				if (!dispatched) {
					tracker.jobs.dispatch(ref);
					tracker.beginMetering(ref, model.provider);
					dispatched = true;
				}
				return send(input, init);
			};
			return withProviderCredentialBinding(pinned, () => submitVideo(model, parsed.request, options));
		});
		if (!submission) return codedErrorResponse(503, "api_error", "Video submission is shutting down");
		const job = await submission;
		if (tracker.stopped) return aborted();
		tracker.jobs.accept(ref, job.id, Date.now() + tracker.interval);
		acknowledged = true;
		const response = req.signal.aborted
			? aborted()
			: json(
					202,
					videoServer.encodeSubmitResponse(job, req, ref),
					gatewayResponseHeaders(model, { requestId, startedAt }),
				);
		const tracked = tracker.jobs.lookup(ref, principal, Date.now());
		if (tracked) tracker.stageOutcome(tracked, job, opts.activityRequest, response.status);
		return response;
	} catch (error) {
		// An explicit provider denial proves rejection; a timeout, reset or
		// undecodable response after dispatch does not prove no job was created.
		confirmedRejected = error instanceof VideoApiError && [400, 401, 403, 404, 422].includes(error.status);
		return req.signal.aborted ? aborted() : videoError(error, "submit", peer);
	} finally {
		if (!acknowledged && !tracker.stopped) {
			tracker.jobs.endSubmission(ref, confirmedRejected);
			tracker.endMetering(ref);
		}
	}
}

/** OpenRouter-compatible `GET /v1/videos/:id` asynchronous video poll handler. */
export async function handleVideoPoll(
	opts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	ref: string,
): Promise<Response> {
	const startedAt = performance.now();
	const requestId = opts.activityRequest?.id ?? crypto.randomUUID();
	try {
		const resolved = await resolveVideoJob(opts, req, ref);
		if (resolved instanceof Response) return resolved;
		const { tracker, job, model, apiKey, signal } = resolved;
		const result = await raceWithSignal(
			pollVideo(model, job.upstreamId, videoCallOptions(opts, model, apiKey, signal, peer)),
			signal,
		);
		await tracker.observe(job, result, model, opts.activityRequest);
		return json(
			200,
			videoServer.encodePollResponse(result, req, ref),
			gatewayResponseHeaders(model, {
				requestId,
				startedAt,
				...(result.usage?.billedUsd !== undefined && { costUsd: result.usage.billedUsd }),
			}),
		);
	} catch (error) {
		return req.signal.aborted ? aborted() : videoError(error, "poll", peer);
	}
}

/** OpenRouter-compatible `GET /v1/videos/:id/content` streaming video content handler. */
export async function handleVideoContent(
	opts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	ref: string,
): Promise<Response> {
	const startedAt = performance.now();
	const requestId = opts.activityRequest?.id ?? crypto.randomUUID();
	try {
		const resolved = await resolveVideoJob(opts, req, ref);
		if (resolved instanceof Response) return resolved;
		const { job, model, apiKey, signal } = resolved;
		const content = await raceWithSignal(
			downloadVideo(model, job.upstreamId, videoCallOptions(opts, model, apiKey, signal, peer)),
			signal,
		);
		const headers = new Headers(gatewayResponseHeaders(model, { requestId, startedAt }));
		headers.set("Content-Type", content.contentType);
		headers.set("X-Content-Type-Options", "nosniff");
		if (content.contentLength !== undefined) headers.set("Content-Length", String(content.contentLength));
		return new Response(content.body, { status: 200, headers });
	} catch (error) {
		return req.signal.aborted ? aborted() : videoError(error, "content", peer);
	}
}
