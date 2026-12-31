/**
 * Client half of the pi-native auth-gateway protocol.
 *
 * Dispatches a {@link streamSimple}-shaped request to a NeoPi auth-gateway
 * via `POST /v1/pi/stream`, reads the SSE event stream back, and pushes the
 * parsed events into a local {@link AssistantMessageEventStream} — the same
 * stream type every other provider client produces. Callers downstream of
 * `streamSimple` cannot tell whether the events came from a real provider
 * SDK or from a gateway hop; they consume `AssistantMessageEvent`s either
 * way.
 *
 * Activated when a {@link Model} has `transport: "pi-native"` set; the
 * dispatch hook lives in `streamSimple()` (see `../stream.ts`). Used by
 * containerized NeoPi deployments (such as robomp slots) that
 * route every LLM call through a credential-holding sidecar so the slot
 * itself stays credential-free.
 */
import * as os from "node:os";
import { getAppName, getInstallId, isRecord, readSseJson } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream as AssistantMessageEventStreamType,
	Context,
	Model,
	SimpleStreamOptions,
} from "../types";
import { getHeaderCaseInsensitive } from "../utils";
import { createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream } from "../utils/event-stream";
import {
	armPreResponseTimeout,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import { normalizeProviderResponse } from "../utils/provider-response";
import { getRetryAfterMsFromHeaders } from "../utils/retry-after";
import { withoutUnsupportedAudio } from "./vision-guard";

/**
 * Fields that must not cross the wire — either non-serializable (functions,
 * `AbortSignal`, the provider-session `Map`) or server-controlled
 * (`apiKey`, which the gateway injects from its own credential store; the
 * client's `apiKey` is the gateway *bearer*, sent in the `Authorization`
 * header rather than the request body).
 */
const NON_WIRE_KEYS = new Set<keyof SimpleStreamOptions>([
	"signal",
	"apiKey",
	"fetch",
	"onPayload",
	"onResponse",
	"onSseEvent",
	"execHandlers",
	"cursorExecHandlers",
	"cursorOnToolResult",
	"providerSessionState",
]);
const PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR = "pi-native stream stalled while waiting for the next event";
const PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR = "pi-native stream timed out while waiting for the first event";

function isPiNativeProgressEvent(event: unknown): boolean {
	if (typeof event !== "object" || event === null || !("type" in event)) return true;
	return event.type !== "start";
}

function buildWireOptions(options: SimpleStreamOptions | undefined): Record<string, unknown> {
	if (!options) return {};
	const wire: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(options)) {
		if (v === undefined) continue;
		if (NON_WIRE_KEYS.has(k as keyof SimpleStreamOptions)) continue;
		wire[k] = v;
	}
	return wire;
}

function redactGatewayBearer(value: string, bearer: string | undefined): string {
	return bearer ? value.replaceAll(bearer, "[redacted]") : value;
}

function safeGatewayHeaders(headers: Headers, bearer: string | undefined): Headers {
	if (!bearer) return headers;
	let redacted: Headers | undefined;
	const lowerBearer = bearer.toLowerCase();
	for (const [name, value] of headers) {
		if (name.includes(lowerBearer)) {
			redacted ??= new Headers(headers);
			redacted.delete(name);
		} else if (value.includes(bearer)) {
			redacted ??= new Headers(headers);
			redacted.set(name, redactGatewayBearer(value, bearer));
		}
	}
	return redacted ?? headers;
}

async function decodeGatewayError(
	response: Response,
	headers: Headers,
	bearer: string | undefined,
): Promise<AIError.AuthGatewayError> {
	const { status } = response;
	const text = await response.text().catch(() => "");
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		// A reverse proxy may return a plain-text or HTML error.
	}
	if (isRecord(body) && isRecord(body.error)) {
		const { message, type } = body.error;
		return new AIError.AuthGatewayError(
			typeof message === "string" ? redactGatewayBearer(message, bearer) : `auth-gateway ${status}`,
			status,
			headers,
			typeof type === "string" ? redactGatewayBearer(type, bearer) : undefined,
		);
	}
	// An intermediary's unstructured error can reflect the bearer in an
	// encoded form that literal redaction cannot safely recognize.
	if (bearer) {
		const delay = getRetryAfterMsFromHeaders(headers);
		// Retain retry policy without attaching any of the original header text.
		const timing =
			delay === undefined || !Number.isFinite(delay) ? undefined : new Headers({ "retry-after-ms": String(delay) });
		return new AIError.AuthGatewayError(`auth-gateway ${status}`, status, timing);
	}
	return new AIError.AuthGatewayError(`auth-gateway ${status}: ${text || response.statusText}`, status, headers);
}

/**
 * Resolve the `/v1/pi/stream` endpoint URL from the model's `baseUrl`.
 * Trims a trailing slash so concatenation can't double-slash; throws when
 * the baseUrl is missing (transport=pi-native without a gateway target is
 * a configuration error, not a runtime recoverable one).
 */
function resolveStreamUrl(model: Model<Api>): string {
	if (!model.baseUrl) {
		throw new AIError.ConfigurationError(
			`pi-native transport requires \`baseUrl\` on model ${model.id} (set it on the provider config in models.yml)`,
		);
	}
	const baseUrl = model.baseUrl.replace(/\/+$/, "");
	return model.gatewayModelId ? `${baseUrl}/pi/stream` : `${baseUrl}/v1/pi/stream`;
}

function buildHeaders(model: Model<Api>, apiKey: string | undefined): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "text/event-stream",
		// Usage-attribution identity: the gateway reports this request's token
		// burn to the broker under the ORIGINATING client, not the gateway host.
		// Attribution-only — the gateway never forwards x-omp-* upstream. Header
		// values must stay ISO-8859-1-safe, hence the hostname scrub.
		"x-omp-install-id": getInstallId(),
		"x-omp-hostname": os.hostname().replace(/[^\x20-\x7e]/g, "?"),
		"x-omp-app": getAppName(),
		...model.headers,
	};
	if (apiKey && !getHeaderCaseInsensitive(headers, "Authorization")) {
		headers.Authorization = `Bearer ${apiKey}`;
	}
	return headers;
}

/**
 * Stream a turn through a NeoPi auth-gateway over the pi-native protocol.
 *
 * The returned {@link AssistantMessageEventStream} receives each parsed
 * `AssistantMessageEvent` verbatim from the gateway; the terminal `done` /
 * `error` event resolves `.result()` automatically via the base class's
 * completion check. Non-streaming consumers just call `.result()` and pay
 * for SSE framing they don't use — that overhead is dominated by provider
 * latency, so we always stream rather than maintaining a parallel
 * non-streaming path.
 */
export function streamPiNative<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStreamType {
	const stream = new AssistantMessageEventStream();

	void (async () => {
		const callerSignal = options?.signal;
		const abortTracker = createAbortSourceTracker(callerSignal);
		// Abort propagation: cancel the response body when the caller's signal
		// fires. Mirror `streamProxy`'s shape — explicit listener + finally
		// cleanup — so we don't leak listeners on the long-running case.
		let response: Response | null = null;
		const onAbort = (): void => {
			const body = response?.body;
			if (body) body.cancel("Request aborted by caller").catch(() => {});
		};
		if (callerSignal) {
			if (callerSignal.aborted) {
				stream.fail(
					callerSignal.reason instanceof Error
						? callerSignal.reason
						: new Error(String(callerSignal.reason ?? "aborted")),
				);
				return;
			}
			callerSignal.addEventListener("abort", onAbort, { once: true });
		}
		let bearer: string | undefined;

		try {
			const url = resolveStreamUrl(model as Model<Api>);
			const fetchImpl = options?.fetch ?? globalThis.fetch;
			const headers = buildHeaders(
				model as Model<Api>,
				typeof options?.apiKey === "string" ? options.apiKey : undefined,
			);
			bearer = /^Bearer\s+(.+)$/i.exec(getHeaderCaseInsensitive(headers, "Authorization") ?? "")?.[1];
			const body = JSON.stringify({
				modelId: model.gatewayModelId ?? `${model.provider}/${model.id}`,
				context: { ...context, messages: withoutUnsupportedAudio(context.messages, model) },
				options: buildWireOptions(options),
				stream: true,
			});

			const idleTimeoutMs = options?.streamIdleTimeoutMs ?? getStreamIdleTimeoutMs();
			const firstEventTimeoutMs = options?.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
			// Bun's native fetch ceiling (~300 s of silence) is disabled so the
			// configurable first-event watchdog governs slow-prefill turns: a gateway
			// may legitimately hold headers while the upstream model thinks
			// (issue #17363). The pre-response guard bounds time-to-headers and stays
			// armed across the error-body read.
			const watchdog = armPreResponseTimeout(abortTracker.requestSignal, firstEventTimeoutMs);
			// `timeout` is a Bun fetch extension absent from the DOM `RequestInit`.
			const init: RequestInit & { timeout: false } = {
				method: "POST",
				headers,
				body,
				signal: watchdog.signal,
				timeout: false,
				...(model.gatewayModelId && { redirect: "error", credentials: "omit" }),
			};
			let replyHeaders: Headers;
			try {
				response = await fetchImpl(url, init);
				replyHeaders = safeGatewayHeaders(response.headers, bearer);
				if (!response.ok) {
					stream.fail(await decodeGatewayError(response, replyHeaders, bearer));
					return;
				}
			} finally {
				watchdog.clear();
			}
			// Callers can truthfully inspect the gateway HTTP response, but its
			// request body is opaque here; callbacks themselves never cross the wire.
			if (options?.onResponse) {
				const metadata = normalizeProviderResponse(
					{ status: response.status, headers: replyHeaders },
					replyHeaders.get("x-request-id") ?? replyHeaders.get("request-id"),
				);
				await options.onResponse(metadata, model);
			}
			if (!response.body) {
				stream.fail(
					new AIError.AuthGatewayError("auth-gateway returned empty body", response.status, replyHeaders),
				);
				return;
			}

			const source = readSseJson<PiNativeWireEvent>(
				response.body as ReadableStream<Uint8Array>,
				abortTracker.requestSignal,
			);
			const watchedSource = iterateWithIdleTimeout(source, {
				idleTimeoutMs,
				firstItemTimeoutMs: firstEventTimeoutMs,
				errorMessage: PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR,
				firstItemErrorMessage: PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR,
				onIdle: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(PI_NATIVE_STREAM_IDLE_TIMEOUT_ERROR)),
				onFirstItemTimeout: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(PI_NATIVE_STREAM_FIRST_EVENT_TIMEOUT_ERROR)),
				isProgressItem: isPiNativeProgressEvent,
			});
			let sawTerminal = false;
			for await (const frame of watchedSource) {
				const event = isGatewayFailureFrame(frame) ? gatewayFailureEvent(model as Model<Api>, frame) : frame;
				const message = "partial" in event ? event.partial : event.type === "error" ? event.error : event.message;
				if (message.errorMessage) message.errorMessage = redactGatewayBearer(message.errorMessage, bearer);
				if (event.type === "done" || event.type === "error") sawTerminal = true;
				stream.push(event);
				// `stream.push` resolves `.result()` on `done`/`error`; subsequent
				// pushes are silently dropped by the base class. We still iterate
				// to drain any trailing bytes from the wire so the underlying TCP
				// stream closes cleanly.
			}

			if (!sawTerminal) {
				const aborted = abortTracker.wasCallerAbort();
				const partial = makeSyntheticAssistant(model as Model<Api>);
				if (aborted) {
					partial.stopReason = "aborted";
					partial.errorMessage = "stream closed without terminal event";
					stream.push({ type: "error", reason: "aborted", error: partial });
				} else {
					stream.fail(
						new AIError.ProviderResponseError(
							"pi-native stream read error: stream closed before a terminal response event",
							{
								provider: model.provider,
								kind: "incomplete-stream",
							},
						),
					);
					return;
				}
			}
			stream.end();
		} catch (err) {
			if (bearer && err instanceof Error && err.message.includes(bearer)) {
				stream.fail(new Error(redactGatewayBearer(err.message, bearer)));
			} else {
				stream.fail(err);
			}
		} finally {
			if (callerSignal) callerSignal.removeEventListener("abort", onAbort);
		}
	})();

	return stream;
}

/**
 * `encodeStream`'s transport-failure envelope (`pi-native-server.ts`): an
 * `error` event carrying only `errorMessage`, because the gateway had no
 * `AssistantMessage` to attach when the upstream iterator threw.
 */
interface GatewayFailureFrame {
	type: "error";
	reason: "error";
	errorMessage?: string;
	error?: undefined;
}

/** Frames a gateway can put on the `/v1/pi/stream` wire. */
type PiNativeWireEvent = AssistantMessageEvent | GatewayFailureFrame;

function isGatewayFailureFrame(frame: PiNativeWireEvent): frame is GatewayFailureFrame {
	return frame.type === "error" && frame.error === undefined;
}

/** Canonical `error` event for a {@link GatewayFailureFrame}, attributed to the requested model. */
function gatewayFailureEvent(model: Model<Api>, frame: GatewayFailureFrame): AssistantMessageEvent {
	const error = makeSyntheticAssistant(model);
	error.stopReason = "error";
	error.errorMessage = frame.errorMessage || "auth-gateway stream failed";
	return { type: "error", reason: "error", error };
}

function makeSyntheticAssistant(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}
