import { scheduler, setTimeout as delay } from "node:timers/promises";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth, withProviderCredentialBinding } from "../auth-retry";
import * as AIError from "../error";
import { speechUsage } from "../speech/transport";
import { wavDurationSeconds } from "../speech/wav";
import { BilledTranscriptionError, transcriptionResponseError } from "./errors";
import type { TranscriptionOptions } from "./openai-transcriptions";
import type { TranscriptionRequest, TranscriptionResult } from "./types";

const STT_TIMEOUT_MS = 10 * 60_000;
const DELETE_TIMEOUT_MS = 3_000;

export async function transcribeAssemblyAi(
	model: Model<Api>,
	request: TranscriptionRequest,
	options: TranscriptionOptions,
): Promise<TranscriptionResult> {
	const timeout = AbortSignal.timeout(STT_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const fetchImpl = options.fetch ?? fetch;
	const baseUrl = model.baseUrl.replace(/\/+$/, "");
	const label = `${model.provider}/${model.id}`;
	const language = request.language?.trim().toLowerCase().replaceAll("-", "_");
	const languageOption = language && language !== "auto" ? { language_code: language } : { language_detection: true };

	const malformed = (detail: string, cause?: unknown) =>
		new AIError.ProviderResponseError(`${label} transcription response is malformed: ${detail}`, {
			provider: model.provider,
			kind: "envelope",
			cause,
		});
	const send = async (url: string, init: RequestInit, requestSignal = signal) => {
		const response = await fetchImpl(url, { method: "GET", ...init, signal: requestSignal });
		if (!response.ok) throw await transcriptionResponseError(response, model);
		let data: unknown;
		try {
			data = await response.json();
		} catch (cause) {
			requestSignal.throwIfAborted();
			throw malformed("expected JSON", cause);
		}
		if (!data || typeof data !== "object" || Array.isArray(data)) throw malformed("expected an object");
		return data as Record<string, unknown>;
	};

	// Uploads are project-scoped. Replay upload and creation together, but never replay an accepted job.
	const accepted = await withAuth(
		options.apiKey,
		async (key, resolved) => {
			const configuredHeaders = model.resolveHeaders ? await model.resolveHeaders(signal) : model.headers;
			const headers = new Headers(configuredHeaders);
			headers.set("Authorization", key);
			headers.set("Accept", "application/json");
			headers.set("User-Agent", USER_AGENT);

			const uploadHeaders = new Headers(headers);
			uploadHeaders.set("Content-Type", "application/octet-stream");
			const upload = await send(`${baseUrl}/upload`, {
				method: "POST",
				headers: uploadHeaders,
				body: request.audio,
			});
			if (typeof upload.upload_url !== "string" || !upload.upload_url) throw malformed("missing upload_url");

			const jsonHeaders = new Headers(headers);
			jsonHeaders.set("Content-Type", "application/json");
			const job = await send(`${baseUrl}/transcript`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({
					audio_url: upload.upload_url,
					speech_models: [model.requestModelId ?? model.id],
					...languageOption,
				}),
			});
			if (typeof job.id !== "string" || !job.id) throw malformed("missing transcript id");
			return { job, id: job.id, headers, resolved };
		},
		{ signal },
	);
	return withProviderCredentialBinding(accepted.resolved, async () => {
		const { headers } = accepted;
		let job = accepted.job;
		const jobUrl = `${baseUrl}/transcript/${encodeURIComponent(accepted.id)}`;
		const cleanup = async (deferred: boolean) => {
			// Deleting the transcript also deletes its uploaded audio.
			try {
				const cleanupSignal = AbortSignal.timeout(deferred ? STT_TIMEOUT_MS : DELETE_TIMEOUT_MS);
				if (deferred) {
					while (true) {
						const { status } = await send(jobUrl, { headers }, cleanupSignal);
						if (status === "completed" || status === "error") break;
						if (status !== "queued" && status !== "processing") return;
						await delay(2_000, undefined, { signal: cleanupSignal, ref: false });
					}
				}
				const response = await fetchImpl(jobUrl, { method: "DELETE", headers, signal: cleanupSignal });
				await response.body?.cancel();
			} catch {
				// Best effort: do not replace the result or the original error.
			}
		};
		try {
			let pollDelayMs = 1_000;
			while (job.status === "queued" || job.status === "processing") {
				await scheduler.wait(pollDelayMs, { signal });
				job = await send(jobUrl, { headers });
				pollDelayMs = Math.min(pollDelayMs * 1.5, 3_000);
			}
			if (job.status === "error") {
				const detail = typeof job.error === "string" ? job.error : "unknown transcription error";
				throw new AIError.ProviderResponseError(`${label} transcription failed: ${detail}`, {
					provider: model.provider,
					kind: "output",
				});
			}
			if (job.status !== "completed") throw malformed("invalid transcript status");
		} catch (cause) {
			signal.throwIfAborted();
			throw cause;
		} finally {
			if (job.status === "queued" || job.status === "processing") void cleanup(true);
			else if (signal.aborted) void cleanup(false);
			else await cleanup(false);
		}
		const reportedDuration = job.audio_duration;
		const duration =
			typeof reportedDuration === "number" && Number.isFinite(reportedDuration) && reportedDuration >= 0
				? reportedDuration
				: undefined;
		const seconds = duration ?? (await wavDurationSeconds(request.audio));
		const usage = speechUsage(model, { audioInputSeconds: seconds });
		if (typeof job.text !== "string") {
			const cause = malformed("expected a text string");
			throw seconds === undefined ? cause : new BilledTranscriptionError(cause, usage);
		}
		return {
			text: job.text.trim(),
			...(typeof job.language_code === "string" && { language: job.language_code }),
			...(duration !== undefined && { duration }),
			...(seconds !== undefined && { seconds }),
			usage,
		};
	});
}
