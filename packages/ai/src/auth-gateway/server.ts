/**
 * NeoPi auth-gateway router and HTTP server.
 *
 * Accepts any provider-format request (OpenAI chat-completions, Anthropic
 * messages, OpenAI Responses) and dispatches through pi-ai's `streamSimple()`
 * — which handles credential injection, anthropic-beta headers, codex
 * websocket transport, and all the per-provider intricacies. The gateway is
 * pure protocol translation: foreign wire → NeoPi Context → pi-ai stream() →
 * NeoPi events → foreign wire.
 *
 * Endpoints:
 *   GET  /healthz                          → unauth; identity, auth mode, ok + version
 *   GET  /v1/usage                         → aggregated provider usage (5-min per-credential cache via AuthStorage)
 *   GET  /v1/credentials/check             → per-credential auth probe (diagnose 401s in a multi-account pool)
 *   GET  /v1/models                        → list known models from the registry
 *   POST /v1/models/refresh                → force live discovery, optional `{ "provider" }` (gateway bearer only)
 *   GET  /v1/pi/models                     → the same catalog as pi-native model specs (pi-native clients' rosters)
 *   POST /v1/chat/completions              → OpenAI chat-completions in/out
 *   POST /v1/messages                      → Anthropic messages in/out
 *   POST /v1/responses                     → OpenAI Responses in/out
 *   POST /v1/pi/stream                     → native pi-ai stream in/out
 *   POST /v1/systemone | /alpha/decisions  → TypeSafe System One judgments (routes/systemone)
 *   POST /v1/images[/generations|/edits]   → image generation, OpenAI/OpenRouter wire (routes/images)
 *   POST /v1/audio/speech                  → text-to-speech, raw audio out (routes/speech)
 *   POST /v1/audio/transcriptions          → speech-to-text, multipart or JSON base64 in (routes/transcriptions)
 *
 * Chat routes live in this file; every other modality is a `routes/*` module
 * built on the shared plumbing in `dispatch.ts`. {@link createAuthGatewayRouter}
 * answers the `/v1/*` routes for any transport: {@link startAuthGateway}
 * serves them over HTTP behind bearer auth, `stdio.ts` over JSON lines.
 */

import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { type PiNativeModelsResponse, toPiNativeModelSpec } from "@oh-my-pi/pi-catalog/discovery/pi-native";
import { type ModelKind, modelKind } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { STENCIL_SPEED_HEADER } from "@oh-my-pi/pi-wire";
import * as AIError from "../error";
import { classifyGatewayError } from "../error/gateway";
import * as anthropicMessages from "../providers/anthropic-messages-server";
import * as openaiChat from "../providers/openai-chat-server";
import * as openaiResponses from "../providers/openai-responses-server";
import * as piNative from "../providers/pi-native-server";
import { completeSimple, streamSimple } from "../stream";
import type { ResolvedApiKey } from "../auth-retry";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Model,
	SimpleStreamOptions,
	Usage,
} from "../types";
import type { ClientUsageIdentity } from "../usage";
import { deterministicUuid } from "../utils/deterministic-id";
import { parseBind } from "../utils/parse-bind";
import {
	providerProbeResponseScope,
	providerTransportAttemptScope,
	providerWirePinScope,
} from "../utils/request-receipt";
import { resolvePeer } from "../utils/resolve-peer";
import { TUNNEL_SUBPROTOCOL } from "../providers/delta-tunnel-frame";
import { applyCallerTrust } from "./caller-options";
import { AUTH_GATEWAY_CATALOG_VERSION, type AuthGatewayCatalogRow, authGatewayCatalogRow } from "./catalog";
import {
	type AuthGatewayClient,
	type AuthGatewayClientScope,
	AuthGatewayClientTable,
	authGatewayPriceDisposition,
	hashAuthGatewayToken,
} from "./clients";
import {
	type AuthGatewayBootOptions,
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	gatewayCredentialAllowsModel,
	gatewayMeterAttempts,
	gatewayRequestLogFields,
	normalizeClientSessionKey,
	recordGatewayUsage,
	resolveGatewayAccount,
	resolveGatewayApiKey,
} from "./dispatch";
import {
	beginGatewayJsonRequest,
	corsHeaders,
	gatewayResponseHeaders,
	hasMisplacedBearer,
	isAuthorized,
	json,
	noStoreErrorResponse,
	privateJson,
	readBearerToken,
	resolveClientIdentity,
	withCors,
} from "./http";
import { type AuthGatewayProbe, AuthGatewayProbeObservations, AuthGatewayProbeTrace } from "./probe";
import { AuthGatewayRefusalLog, recordModelRefusals } from "./refusals";
import { GatewayReplayProvenance } from "./replay-provenance";
import { handleEmbeddings } from "./routes/embeddings";
import { handleImageEdits, handleImageGenerations } from "./routes/images";
import { handleRerank } from "./routes/rerank";
import { handleSpeech } from "./routes/speech";
import { handleSpotlight } from "./routes/spotlight";
import { handleSystemOne } from "./routes/systemone";
import { handleTranscriptions } from "./routes/transcriptions";
import { AuthGatewayTunnel, AuthGatewayTunnelSocket } from "./tunnel";
import { handleVideoContent, handleVideoPoll, handleVideoSubmit } from "./routes/video";
import { type AuthGatewaySessionStateLease, AuthGatewaySessionStateStore } from "./session-state";
import type {
	AuthGatewayAccount,
	AuthGatewayAccountWindow,
	AuthGatewayServerHandle,
	AuthGatewayFormatModule as FormatModule,
	AuthGatewayParsedRequest as ParsedFormatRequest,
	AuthGatewayStreamControl,
} from "./types";
import { AUTH_GATEWAY_HEALTH_SERVICE, DEFAULT_AUTH_GATEWAY_BIND, NEOPROXY_CREDENTIAL_HEADER } from "./types";
import { getCustomApi } from "../api-registry";
import { readStoredCredentialHealth } from "../auth/health";
import { hasAnthropicProbeAmbientAuth } from "../providers/anthropic";
import { usageReportForWire } from "../auth/usage-report";
import { isRecord } from "@oh-my-pi/pi-utils";
import { raceWithSignal } from "../utils/abort";
import { USAGE_REPORT_TTL_MS } from "../auth/sqlite-credential-store";
import { resolveUsedFraction } from "../usage";
import { isUsageLimitExhausted } from "../auth/usage-report";
import type { AuthGatewaySpendReservation } from "./spend";
import type { StoredAuthCredential } from "../auth/types";
import { codedErrorResponse } from "./http";
import { AuthGatewaySpendLedger } from "./spend";
import { AuthGatewayActivity } from "./activity";
import { AuthGatewayVideoTracker } from "./video-tracker";
import { AuthGatewayActivityRequest } from "./activity";
import { CredentialScopeError } from "@oh-my-pi/pi-utils";
import { AUTH_GATEWAY_ACTIVITY_PATH } from "./admin";
import { handleAuthGatewayActivity } from "./admin";
import { isAuthGatewayDiagnosticsPath } from "./admin";
import { handleAuthGatewayDiagnostics } from "./admin";
import { isAuthGatewayAdminPath } from "./admin";
import { handleAuthGatewayAdmin } from "./admin";
import { AUTH_GATEWAY_SELECTION_PATH } from "./admin";
import { handleAuthGatewaySelection } from "./admin";
import { providerTransportResponseScope } from "../utils/transport-fetch";
import { AuthGatewaySelectionHistory } from "./selection";
import type { AuthGatewayAdminContext, AuthGatewayDiagnosticsContext } from "./admin";

// `parseBind` lives in ../utils/parse-bind so the gateway and broker can't
// drift on accepted inputs (e.g. empty hostname, IPv6 brackets).

/** A foreign chat wire the gateway translates: its codec, log label, and the pi-ai api it speaks natively. */
interface FormatRoute {
	module: FormatModule;
	label: string;
	api: Api;
}

const FORMAT_ROUTES: Record<string, FormatRoute> = {
	"/v1/chat/completions": { module: openaiChat, label: "openai-chat", api: "openai-completions" },
	"/v1/messages": { module: anthropicMessages, label: "anthropic-messages", api: "anthropic-messages" },
	"/v1/responses": { module: openaiResponses, label: "openai-responses", api: "openai-responses" },
};

// (passthrough fast-path removed — it bypassed pi-ai provider logic, in
// particular the Anthropic Claude-Code OAuth system-prompt prefix injection.
// Every request now takes the translate path so credential-specific request
// shaping always applies.)

// Options the caller's wire format may carry but the resolved provider can't
// honour are dropped silently in `buildStreamOptions`. We used to 400 here
// (`Unsupported option: temperature for openai-codex-responses`), but every
// realistic client (llm-git, openai SDK, anthropic SDK) bakes some of these
// defaults in without knowing which model they'll resolve to. Failing loudly
// just turned that into per-call config hell. Silent strip is what the
// upstream provider would do anyway when it ignores extra fields.

/**
 * Derive a stable cache identity from the parts of the request that don't
 * change turn-to-turn within a logical conversation: model id, system prompt,
 * tool definitions, and the first message (the conversation seed). Codex-class
 * backends only cache prefixes when an explicit `prompt_cache_key` is set;
 * without one, two requests with the same prefix but different trailing
 * messages don't coalesce. This bridges Anthropic-style clients (which signal
 * caching via `cache_control` markers rather than an opaque key) to Codex's
 * keyed model so cross-protocol caching "just works".
 *
 * Including the first message scopes the key to one logical conversation:
 * two different chats with the same system prompt no longer share a cache
 * bucket and can't trample each other's prefix-tree entries.
 *
 * Anthropic-backed requests ignore `sessionId`; the key is harmless there.
 *
 * The derivation MUST stay byte-stable: AuthStorage persists credential pins
 * under this id, so changing it re-routes every in-flight conversation.
 * `toolsJson` lets the caller share one `JSON.stringify(context.tools)` with
 * {@link AuthGatewaySessionStateStore.acquire}.
 */
function deriveSessionId(modelId: string, context: Context, toolsJson = serializeTools(context)): string {
	const parts: string[] = [modelId];
	if (context.systemPrompt && context.systemPrompt.length > 0) {
		parts.push(context.systemPrompt.join("\n\n"));
	}
	if (toolsJson !== undefined) {
		parts.push(toolsJson);
	}
	const first = context.messages?.[0];
	if (first) {
		// Strip timestamp / provider metadata so the hash is stable across turns
		// of the same conversation (NeoPi re-stamps every parsed Message). role +
		// content is what's actually on the wire.
		parts.push(JSON.stringify({ role: first.role, content: first.content }));
	}
	const seed = parts.join("\u0000");
	// The 36-char UUID flows through unchanged:
	// `normalizeOpenAIPromptCacheKey` accepts ≤64 chars verbatim.
	return deterministicUuid(seed);
}

/** `JSON.stringify(context.tools)`, or `undefined` when the request declares none. */
function serializeTools(context: Context): string | undefined {
	return context.tools && context.tools.length > 0 ? JSON.stringify(context.tools) : undefined;
}

/**
 * Fit a client-requested effort to the resolved model. Clients speak their own
 * effort vocabulary: omp's `lowest-effort` reasoning-off sends `minimal` to a
 * generic OpenAI-compatible endpoint, and Claude ladders have no `minimal`.
 * `streamSimple` throws on an effort the model cannot serve, so clamp it to the
 * nearest supported tier as in-process callers do. Efforts the model maps onto
 * its wire values, and models without an effort ladder, pass through unchanged.
 * Carry the requested tier's budget with a clamp unless the destination tier
 * already has an explicit budget (including zero).
 */
function normalizeGatewayThinking(model: Model<Api>, options: SimpleStreamOptions): void {
	const requested = options.reasoning;
	if (requested === undefined) return;
	const efforts = getSupportedEfforts(model);
	if (efforts.length === 0 || efforts.includes(requested)) return;
	if (model.thinking?.effortMap?.[requested] !== undefined) return;
	if (
		model.compat &&
		"reasoningEffortMap" in model.compat &&
		model.compat.reasoningEffortMap[requested] !== undefined
	) {
		return;
	}
	const reasoning = clampThinkingLevelForModel(model, requested) ?? requested;
	options.reasoning = reasoning;
	const budgets = options.thinkingBudgets;
	if (reasoning !== requested && budgets?.[requested] !== undefined && budgets[reasoning] === undefined) {
		options.thinkingBudgets = { ...budgets, [reasoning]: budgets[requested] };
	}
}

/**
 * The client's `response_format` when it asks for structured output
 * (`json_object` / `json_schema`), or `undefined` when absent or `{type:"text"}`
 * (the default every API already serves).
 */
function structuredResponseFormat(responseFormat: unknown): unknown {
	if (responseFormat === undefined) return undefined;
	if (typeof responseFormat === "object" && responseFormat !== null && "type" in responseFormat) {
		if (responseFormat.type === "text") return undefined;
	}
	return responseFormat;
}

/**
 * Structured output is forwarded only to Chat Completions upstreams, which take
 * `response_format` verbatim. Any other wire would return unconstrained text as
 * a 200, so the request is rejected and the caller can fall back on purpose.
 */
function responseFormatUnsupported(model: Model<Api>): string {
	return `response_format (structured output) is not supported by ${model.provider}/${model.id} (${model.api}); put the schema in the prompt or force a tool call instead`;
}

function buildStreamOptions(parsed: ParsedFormatRequest, model: Model<Api>, signal: AbortSignal): SimpleStreamOptions {
	const opts: SimpleStreamOptions = { signal, cursorExternalToolExecutor: true };
	const { options } = parsed;
	// Backends that reject sampling controls (Codex: `Unsupported parameter: …`, #3117)
	// get the full set stripped; everything else is harmless to forward —
	// `streamSimple` ignores what the underlying provider doesn't honour.
	const sampling = !(
		model.compat &&
		"supportsSamplingParams" in model.compat &&
		model.compat.supportsSamplingParams === false
	);
	if (options.maxOutputTokens !== undefined) opts.maxTokens = options.maxOutputTokens;
	if (options.temperature !== undefined && sampling) opts.temperature = options.temperature;
	if (options.topP !== undefined && sampling) opts.topP = options.topP;
	if (options.topK !== undefined && sampling) opts.topK = options.topK;
	if (options.minP !== undefined && sampling) opts.minP = options.minP;
	// Claude can accept a stop string independently of temperature/top_p.
	if (options.stopSequences !== undefined && (sampling || model.api === "anthropic-messages")) {
		opts.stopSequences = options.stopSequences;
	}
	if (options.presencePenalty !== undefined && sampling) opts.presencePenalty = options.presencePenalty;
	if (options.frequencyPenalty !== undefined && sampling) opts.frequencyPenalty = options.frequencyPenalty;
	if (options.repetitionPenalty !== undefined && sampling) opts.repetitionPenalty = options.repetitionPenalty;
	if (options.parallelToolCalls !== undefined) opts.parallelToolCalls = options.parallelToolCalls;
	if (options.metadata !== undefined) opts.metadata = options.metadata;
	if (options.userProfileId !== undefined) opts.userProfileId = options.userProfileId;
	if (options.headers !== undefined) opts.headers = { ...opts.headers, ...options.headers };
	if (options.toolChoice !== undefined) {
		opts.toolChoice =
			typeof options.toolChoice !== "object"
				? options.toolChoice
				: "type" in options.toolChoice
					? options.toolChoice
					: { type: "tool", name: options.toolChoice.name };
	}
	if (options.reasoning !== undefined) opts.reasoning = options.reasoning;
	if (options.disableReasoning !== undefined) opts.disableReasoning = options.disableReasoning;
	if (options.forceReasoningOff !== undefined) {
		opts.disableReasoning = options.forceReasoningOff;
		opts.forceReasoningOff = options.forceReasoningOff;
	}
	if (options.hideThinkingSummary !== undefined) opts.hideThinkingSummary = options.hideThinkingSummary;
	if (options.reasoningSummary !== undefined) opts.reasoningSummary = options.reasoningSummary;
	if (options.taskBudget !== undefined) opts.taskBudget = options.taskBudget;
	if (options.anthropicPrefixMismatchBehavior !== undefined) {
		opts.anthropicPrefixMismatchBehavior = options.anthropicPrefixMismatchBehavior;
	}
	if (options.serviceTier !== undefined) opts.serviceTier = options.serviceTier;
	if (options.cacheRetention !== undefined) opts.cacheRetention = options.cacheRetention;
	if (options.include !== undefined) opts.include = options.include;
	// Client-supplied `prompt_cache_key` wins; otherwise derive a stable
	// key from the model + system + tools so prefix caching engages on
	// Codex-class backends across turns of the same logical conversation.
	const promptCacheKey =
		normalizeClientSessionKey(options.promptCacheKey) ?? deriveSessionId(parsed.modelId, parsed.context);
	opts.promptCacheKey = promptCacheKey;
	opts.sessionId = promptCacheKey;
	if (options.thinkingBudgets) {
		opts.thinkingBudgets = { ...opts.thinkingBudgets, ...options.thinkingBudgets };
	}
	normalizeGatewayThinking(model, opts);
	if (options.explicitThinkingBudgetTokens !== undefined && opts.reasoning !== Effort.Persistent) {
		// Mirror Rust's `resolve_thinking_budget`: explicit budget pins onto
		// whichever effort the client requested (or High when unspecified) and
		// ALSO sets the effort so providers that gate on `reasoning` actually
		// surface the budget.
		const effort = opts.reasoning ?? Effort.High;
		opts.thinkingBudgets = {
			...opts.thinkingBudgets,
			[effort]: options.explicitThinkingBudgetTokens,
		};
		opts.reasoning ??= effort;
	}
	const responseFormat = structuredResponseFormat(options.responseFormat);
	if (responseFormat !== undefined) {
		// The route already rejected non-Chat-Completions models; a provider
		// shim can still re-route the wire (Kimi / Cloudflare to Anthropic), so
		// check the model the payload is actually built for.
		opts.onPayload = (payload, payloadModel = model) => {
			if (payloadModel.api !== "openai-completions") {
				throw new AIError.ValidationError(responseFormatUnsupported(payloadModel));
			}
			return { ...(payload as Record<string, unknown>), response_format: responseFormat };
		};
	}
	// Fields that don't yet have a matching pi-ai `SimpleStreamOptions` slot.
	// Surfaced once in debug logs so they show up when wiring a new provider,
	// but NEVER widened into `options.extra` — every consumer would have to
	// re-implement the typed parse to read them back out.
	// TODO(pi-ai): land first-class fields and replace these blocks.
	if (options.seed !== undefined || options.logitBias !== undefined || options.user !== undefined) {
		logger.debug("auth-gateway dropped unsupported typed options", {
			api: model.api,
			seed: options.seed,
			hasLogitBias: options.logitBias !== undefined,
			user: options.user,
		});
	}
	if (opts.headers) {
		for (const name of Object.keys(opts.headers)) {
			if (name.toLowerCase() === NEOPROXY_CREDENTIAL_HEADER) delete opts.headers[name];
		}
	}
	return opts;
}

function clientClosedResponse(route: { module: FormatModule }): Response {
	return route.module.formatError(499, "request_aborted", "client closed request");
}

/** Route that serves each non-chat catalog kind the gateway advertises. */
const KIND_ROUTES: Partial<Record<ModelKind, string>> = {
	judge: "POST /v1/systemone",
	image: "POST /v1/images/generations",
	tts: "POST /v1/audio/speech",
	stt: "POST /v1/audio/transcriptions",
	embedding: "POST /v1/embeddings",
	rerank: "POST /v1/rerank",
	video: "POST /v1/videos",
};

/** Chat routes cannot drive a non-chat model; name the route that does, or `undefined` for chat models. */
function chatRouteRejection(model: Model<Api>): string | undefined {
	const kind = modelKind(model);
	const route = KIND_ROUTES[kind];
	return route && `Model ${model.provider}/${model.id} is a ${kind} model; use ${route}`;
}

/** Audited pairs only: these adapters send the resolved token without a provider-side mint. */
const PROBE_ADAPTERS: ReadonlyMap<string, readonly Api[]> = new Map([
	["anthropic", ["anthropic-messages", "openai-completions"]],
	["azure", ["azure-openai-responses"]],
	["openai", ["openai-completions", "openai-responses"]],
	["openai-codex", ["openai-codex-responses"]],
]);

function rejectsProbeModel(model: Model<Api>, probe: AuthGatewayProbeTrace | undefined): boolean {
	if (!probe) return false;
	const compat = model.compat;
	if (
		PROBE_ADAPTERS.get(model.provider)?.includes(model.api) &&
		!model.transport &&
		!getCustomApi(model.api) &&
		!model.resolveHeaders &&
		!Object.keys(model.headers ?? {}).length &&
		!(model.api === "anthropic-messages" && hasAnthropicProbeAmbientAuth(model as Model<"anthropic-messages">)) &&
		!(compat && "sessionHeader" in compat && compat.sessionHeader) &&
		!(compat && "promptCacheSessionHeader" in compat && compat.promptCacheSessionHeader)
	) {
		return false;
	}
	probe.fail("model_resolution", "unsupported_adapter", 400);
	return true;
}

function applyProbeOptions(options: SimpleStreamOptions, probe: AuthGatewayProbeTrace | undefined): void {
	if (!probe) return;
	options.preferWebsockets = false;
	options.sessionId = probe.id;
	options.promptCacheKey = probe.id;
}

// (handlePassthrough removed — see note above.)

function supportsResponsesWire(api: Api): boolean {
	return api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses";
}

/** Auth recovery can return an earlier failed result after trying a sibling. Its usage has already settled. */
function chatUsageSettler(
	bootOpts: AuthGatewayRouteOptions,
	model: Model<Api>,
	client: ClientUsageIdentity,
	options: SimpleStreamOptions,
	trackSettlement?: (task: Promise<void>) => void,
) {
	const { drain } = bootOpts;
	const meter = gatewayMeterAttempts(bootOpts, model, options, trackSettlement);
	const meterStartedAt = drain ? Date.now() : undefined;
	let sentAt: number | undefined;
	const retainIncomplete = (): void => {
		const since = sentAt;
		sentAt = undefined;
		if (since === undefined) return;
		try {
			drain?.trackTurn?.(model.provider, "unbound", since)?.();
		} catch {
			// Passive measurement must not affect transport, retry, or settlement.
		}
	};
	const run = <T>(dispatch: () => T): T => {
		const withResponseTap = () => providerTransportResponseScope.run(meter?.onRequest, dispatch);
		if (!drain?.trackTurn) return withResponseTap();
		const countAttempt = providerTransportAttemptScope.getStore();
		return providerTransportAttemptScope.run(headers => {
			const dispatchedAt = Date.now();
			countAttempt?.(headers);
			// Low-level retries may never call onRetriedUsage. A new dispatch
			// must not allow its report to account for the previous exchange.
			retainIncomplete();
			sentAt = dispatchedAt;
		}, withResponseTap);
	};
	let discarded: WeakSet<Usage> | undefined;
	const settle = (usage: Usage, timestamp: number, credentialId?: number): void => {
		if (discarded?.has(usage)) return;
		const covered = recordGatewayUsage(bootOpts, model, client, usage, {
			at: timestamp || undefined,
			meterStartedAt,
			binding: meter?.bindingFor(credentialId),
		});
		if (covered) sentAt = undefined;
		else retainIncomplete();
	};
	return {
		remember: meter?.remember,
		run,
		retainIncomplete,
		settle,
		retry: (usage: Usage, timestamp: number, credentialId?: number): void => {
			settle(usage, timestamp, credentialId);
			(discarded ??= new WeakSet()).add(usage);
		},
	};
}

/** How a chat route speaks its wire: log label, error envelope, and the non-streaming and SSE encoders. */
interface GatewayTurnWire {
	label: string;
	errorResponse: (status: number, type: string, message: string) => Response;
	encodeResponse: (message: AssistantMessage) => unknown;
	encodeStream: (events: AssistantMessageEventStream, control: AuthGatewayStreamControl) => ReadableStream<Uint8Array>;
}

/** A resolved chat turn: credential, provider-state lease and stream options already in place. */
interface GatewayTurn {
	bootOpts: AuthGatewayRouteOptions;
	model: Model<Api>;
	usage: {
		run<T>(dispatch: () => T): T;
		settle(usage: Usage, timestamp: number, credentialId?: number): void;
		retainIncomplete(): void;
	};
	replay: { record(message: AssistantMessage): void };
	trackSettlement?: (task: Promise<void>) => void;
	context: Context;
	streamOpts: SimpleStreamOptions;
	stream: boolean;
	modelId: string;
	apiKey: ResolvedApiKey;
	lease: AuthGatewaySessionStateLease;
	controller: AbortController;
	requestId: string;
	startedAt: number;
	peer: string;
	wire: GatewayTurnWire;
}

/**
 * Runs a chat turn for a gateway route and answers in its wire: one completion for a non-streaming
 * request, otherwise an SSE stream that takes over the provider-state lease (and a scoped client's
 * hold) until the turn settles. Records observed usage either way.
 */
async function runGatewayTurn(turn: GatewayTurn): Promise<Response> {
	const {
		bootOpts,
		model,
		usage,
		replay,
		trackSettlement,
		context,
		streamOpts,
		lease,
		controller,
		requestId,
		startedAt,
		peer,
		wire,
	} = turn;
	const aborted = (): Response => wire.errorResponse(499, "request_aborted", "client closed request");

	const releaseMeter = bootOpts.drain?.trackTurn?.(model.provider);
	if (!turn.stream) {
		try {
			if (controller.signal.aborted) return aborted();
			const message = await usage.run(() => completeSimple(model, context, streamOpts));
			replay.record(message);
			usage.settle(message.usage, message.timestamp, message.credentialId);
			if (message.stopReason === "aborted" || message.stopReason === "error") {
				const errorMessage =
					message.errorMessage ??
					(message.stopReason === "aborted" ? "Request was aborted" : "Upstream request failed");
				logger.warn("auth-gateway non-streaming failed", {
					format: wire.label,
					reason: message.stopReason,
					error: errorMessage,
					peer,
				});
				if (message.stopReason === "aborted") {
					return wire.errorResponse(499, "request_aborted", errorMessage);
				}
				const classified = classifyGatewayError(message.errorClassificationMessage ?? errorMessage);
				return wire.errorResponse(classified.status, classified.type, errorMessage);
			}
			return json(
				200,
				wire.encodeResponse(message),
				gatewayResponseHeaders(model, { requestId, costUsd: message.usage.cost.total, startedAt }),
			);
		} catch (error) {
			if (controller.signal.aborted) return aborted();
			const classified = classifyGatewayError(error);
			logger.warn("auth-gateway non-streaming aborted", { format: wire.label, error: classified.message, peer });
			return wire.errorResponse(classified.status, classified.type, classified.message);
		} finally {
			// Every non-streaming outcome — answered, upstream error, thrown,
			// client gone — is done with the provider state here.
			lease.release();
			usage.retainIncomplete();
			releaseMeter?.();
		}
	}

	// A streamed turn outlives this function, so the lease, and a scoped
	// client's hold on its account restriction, travel with the event stream and
	// are released when the turn settles. Until that handoff happens, the
	// `finally` below owns them.
	const clientHold = bootOpts.client?.retain();
	const spendHold = bootOpts.spendReservation?.retain();
	const settle = (): void => {
		lease.release();
		usage.retainIncomplete();
		releaseMeter?.();
		clientHold?.();
		spendHold?.();
	};
	let streamOwnsLease = false;
	try {
		let events: AssistantMessageEventStream;
		try {
			if (controller.signal.aborted) return aborted();
			events = usage.run(() => streamSimple(model, context, streamOpts));
		} catch (error) {
			const classified = classifyGatewayError(error);
			logger.warn("auth-gateway streamSimple threw", { format: wire.label, error: classified.message, peer });
			return wire.errorResponse(classified.status, classified.type, classified.message);
		}
		bootOpts.activityRequest?.defer();
		const settlement = events
			.result()
			.then(message => {
				replay.record(message);
				usage.settle(message.usage, message.timestamp, message.credentialId);
				bootOpts.activityRequest?.complete(message, controller.signal.aborted);
			})
			.catch(error => {
				bootOpts.activityRequest?.finish(controller.signal.aborted ? 499 : classifyGatewayError(error).status);
			})
			.finally(settle);
		trackSettlement?.(settlement);
		streamOwnsLease = true;
		if (controller.signal.aborted) return aborted();

		const sseStream = wire.encodeStream(events, {
			signal: controller.signal,
			onCancel: reason => {
				if (!controller.signal.aborted) {
					controller.abort(reason instanceof Error ? reason : new Error("client closed request"));
				}
			},
		});
		return new Response(sseStream, {
			status: 200,
			headers: {
				...gatewayResponseHeaders(model, { requestId }),
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache",
				Connection: "keep-alive",
				// Disable proxy buffering (nginx and ingress controllers honor this).
				// Without it the SSE stream gets held until the buffer flushes, which
				// stalls the long-thinking-budget calls we exist to support.
				"X-Accel-Buffering": "no",
			},
		});
	} finally {
		if (!streamOwnsLease) settle();
	}
}

async function handleFormatEndpoint(
	route: FormatRoute,
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	sessionStates: AuthGatewaySessionStateStore,
	replayProvenance: GatewayReplayProvenance,
	trackSettlement?: (task: Promise<void>) => void,
): Promise<Response> {
	const begun = await beginGatewayJsonRequest(req, route.module.formatError);
	if (begun instanceof Response) return begun;
	const { startedAt, requestId, controller, body } = begun;

	// All three supported wire formats put the model id on a top-level `model`
	// field. Read it without running the full strict schema so the route can
	// produce a coherent error envelope when the model id is missing.
	const modelId =
		typeof body === "object" && body !== null && typeof (body as { model?: unknown }).model === "string"
			? (body as { model: string }).model
			: undefined;
	if (!modelId) {
		return route.module.formatError(400, "invalid_request_error", "Missing top-level `model` field");
	}

	const model = bootOpts.resolveModel(modelId, { api: route.api });
	if (!model) {
		bootOpts.probe?.fail("model_resolution", "model_not_found", 404);
		return route.module.formatError(404, "invalid_request_error", `Unknown model: ${modelId}`);
	}
	const kindRejection = chatRouteRejection(model);
	if (kindRejection || rejectsProbeModel(model, bootOpts.probe)) {
		bootOpts.probe?.fail("model_resolution", "unsupported_model", 400);
		return route.module.formatError(400, "invalid_request_error", kindRejection ?? "Unsupported probe model");
	}
	const client = resolveClientIdentity(req.headers);

	// Parse the wire-format request BEFORE resolving the credential so we
	// have a stable per-conversation `sessionId` to thread into AuthStorage.
	// Sticky-credential tracking and `markUsageLimitReached` both key off
	// this id; without it `getApiKey` would re-roundrobin every request
	// and `markUsageLimitReached` would no-op (it can only mark the
	// credential it last handed out to that session).
	let parsed: ParsedFormatRequest;
	try {
		parsed = route.module.parseRequest(body, req.headers);
		if (route.module === openaiChat) openaiChat.adoptReplayedGeminiSignatures(parsed.context, model);
	} catch (error) {
		if (controller.signal.aborted) return clientClosedResponse(route);
		const message = error instanceof Error ? error.message : String(error);
		return route.module.formatError(400, "invalid_request_error", message);
	}
	if (controller.signal.aborted) return clientClosedResponse(route);
	if (model.provider === "stencil") {
		// Native body fields never opt a caller into a paid Cloud route. Like a pi-native
		// serviceTier option, only an unscoped gateway credential can select it.
		const speed = req.headers.get(STENCIL_SPEED_HEADER);
		const tier = speed === "fast" ? "priority" : speed === "ultrafast" ? "ultrafast" : undefined;
		if (speed !== null && bootOpts.client !== undefined) {
			return route.module.formatError(403, "permission_error", "This client cannot select a Stencil speed");
		}
		if (speed !== null && (!tier || !model.serviceTiers?.includes(tier))) {
			return route.module.formatError(400, "invalid_request_error", "Unsupported Stencil speed for this model");
		}
		parsed.options.serviceTier = tier;
	}
	if (model.api !== "openai-completions" && structuredResponseFormat(parsed.options.responseFormat) !== undefined) {
		return route.module.formatError(400, "invalid_request_error", responseFormatUnsupported(model));
	}

	const supportsOpenAIImageFileReferences = supportsResponsesWire(model.api);
	if (
		route.label === "openai-responses" &&
		!supportsOpenAIImageFileReferences &&
		parsed.context.messages.some(
			message =>
				message.role === "toolResult" &&
				message.content.some(
					block => block.type === "image" && block.providerFile?.provider === "openai" && block.providerFile.id,
				),
		)
	) {
		return route.module.formatError(
			400,
			"invalid_request_error",
			"OpenAI image file IDs in tool outputs require a Responses-compatible upstream model",
		);
	}

	// Sticky credential id: honour the client's `prompt_cache_key` when
	// supplied (so external session ids align), otherwise derive from
	// modelId + system + tools + first message. Mirrored into
	// streamOpts.sessionId / promptCacheKey by `buildStreamOptions`.
	const clientKey = bootOpts.probe?.id ?? normalizeClientSessionKey(parsed.options.promptCacheKey);
	const toolsJson = clientKey === undefined ? serializeTools(parsed.context) : undefined;
	const sessionId = clientKey ?? deriveSessionId(parsed.modelId, parsed.context, toolsJson);
	parsed.options.promptCacheKey = sessionId;

	// pi-ai's stream() does NOT consult AuthStorage — the caller (us) is
	// expected to resolve the credential and pass it as `options.apiKey`.
	// For OAuth providers this returns the access token (refreshed via the
	// broker override on AuthStorage when needed).
	const apiKey = await resolveGatewayApiKey(
		bootOpts,
		model,
		sessionId,
		controller.signal,
		peer,
		parsed.options.serviceTier,
	);
	if (controller.signal.aborted) return clientClosedResponse(route);
	if ("status" in apiKey) return route.module.formatError(apiKey.status, apiKey.type, apiKey.message);

	const streamOpts = buildStreamOptions(parsed, model, controller.signal);
	// Only the upstream-bound options: `encodeStream` reads the caller's parsed
	// request, and the Anthropic encoder answers its `anthropic-beta`.
	applyCallerTrust(streamOpts, req, bootOpts.client !== undefined || bootOpts.probe !== undefined);
	applyProbeOptions(streamOpts, bootOpts.probe);
	if (bootOpts.fetch) streamOpts.fetch = bootOpts.fetch;
	const replay = replayProvenance.bind(streamOpts, bootOpts, route.module === openaiResponses);
	// Per-session provider learning (sticky strict-tools / fast-mode / thinking
	// fallbacks, Codex transport sessions). Owned by this gateway instance: the
	// map is non-serializable, so no client can supply it and every turn would
	// otherwise re-learn each lesson from a fresh upstream rejection. The lease
	// keeps the entry out of reach of eviction until this request is done with
	// it, so it MUST be released on every exit path.
	const lease = sessionStates.acquire({
		clientKey,
		model,
		context: parsed.context,
		toolsJson,
		account: resolveGatewayAccount(apiKey),
		client: bootOpts.client?.name,
	});
	streamOpts.providerSessionState = lease.states;
	const usage = chatUsageSettler(bootOpts, model, client, streamOpts, trackSettlement);
	usage.remember?.(apiKey);
	streamOpts.apiKey = replay.wrap(
		buildGatewayApiKeyResolver(bootOpts, model, sessionId, apiKey, controller.signal, route.label, peer, resolved => {
			lease.updateAccount(resolveGatewayAccount(resolved));
			usage.remember?.(resolved);
		}),
	);
	streamOpts.onRetriedUsage = usage.retry;

	if (!bootOpts.probe)
		logger.info("auth-gateway request", {
			requestId,
			format: route.label,
			model: parsed.modelId,
			resolvedProvider: model.provider,
			resolvedModel: model.id,
			stream: parsed.stream,
			peer,
			...gatewayRequestLogFields(bootOpts, apiKey),
		});

	return runGatewayTurn({
		bootOpts,
		model,
		usage,
		replay,
		trackSettlement,
		context: parsed.context,
		streamOpts,
		stream: parsed.stream,
		modelId: parsed.modelId,
		apiKey,
		lease,
		controller,
		requestId,
		startedAt,
		peer,
		wire: {
			label: route.label,
			errorResponse: route.module.formatError,
			encodeResponse: message => route.module.encodeResponse(message, parsed.modelId),
			encodeStream: (events, control) => route.module.encodeStream(events, parsed.modelId, parsed.options, control),
		},
	});
}

/**
 * Pi-native fast path: `POST /v1/pi/stream`. Accepts the canonical pi-ai
 * `Context` directly (no wire-format round-trip) and emits a bandwidth-shrunk
 * event stream matching `pi-agent`'s `streamProxy`. Skips the OpenAI /
 * Anthropic / Responses translation layers — those exist to bridge foreign
 * SDKs (llm-git, anthropic-sdk, openai-sdk), and bridging back to pi-native
 * just to bridge forward again is wasted work.
 *
 * Every other gateway concern (bearer auth, model resolve, credential fetch,
 * abort mirroring, codex temperature/topP strip, prefix-cache key derivation,
 * Claude-Code OAuth shaping inside `streamSimple`) still applies — only
 * `parseRequest`/`encodeResponse`/`encodeStream` differ from the format-endpoint
 * path.
 */
async function handlePiNative(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	sessionStates: AuthGatewaySessionStateStore,
	replayProvenance: GatewayReplayProvenance,
	trackSettlement?: (task: Promise<void>) => void,
): Promise<Response> {
	const begun = await beginGatewayJsonRequest(req, noStoreErrorResponse);
	if (begun instanceof Response) return begun;
	const { startedAt, requestId, controller, aborted } = begun;

	let parsed: piNative.PiNativeParsedRequest;
	try {
		parsed = piNative.parseRequest(begun.body, req.headers);
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		const message = error instanceof Error ? error.message : String(error);
		return noStoreErrorResponse(400, "invalid_request_error", message);
	}
	bootOpts.probe?.ok("ingress");

	const model = bootOpts.resolveModel(parsed.modelId);
	if (!model) {
		bootOpts.probe?.fail("model_resolution", "model_not_found", 404);
		return noStoreErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	}
	const kindRejection = chatRouteRejection(model);
	if (kindRejection || rejectsProbeModel(model, bootOpts.probe)) {
		bootOpts.probe?.fail("model_resolution", "unsupported_model", 400);
		return noStoreErrorResponse(400, "invalid_request_error", kindRejection ?? "Unsupported probe model");
	}
	const client = resolveClientIdentity(req.headers);
	// Pi-native already parsed `streamOpts.sessionId` (when set by the
	// client); fall back to the derived key so credential-stickiness lines
	// up with cache-prefix stickiness — same identity used for both means
	// the next turn of this conversation reuses the same credential until
	// it hits a usage cap, then markUsageLimitReached can hand off.
	const clientKey = bootOpts.probe?.id ?? normalizeClientSessionKey(parsed.options.sessionId);
	const toolsJson = clientKey === undefined ? serializeTools(parsed.context) : undefined;
	const sessionId = clientKey ?? deriveSessionId(parsed.modelId, parsed.context, toolsJson);
	parsed.options.sessionId = sessionId;

	const apiKey = await resolveGatewayApiKey(
		bootOpts,
		model,
		sessionId,
		controller.signal,
		peer,
		parsed.options.serviceTier,
	);
	if (controller.signal.aborted) return aborted();
	if ("status" in apiKey) return noStoreErrorResponse(apiKey.status, apiKey.type, apiKey.message);

	// Per-session provider learning, owned by this gateway instance. The map is
	// non-serializable, so `parseRequest` cannot accept one from the wire and
	// every turn would otherwise re-learn each lesson from a fresh upstream
	// rejection. The lease keeps the entry out of reach of eviction until this
	// request is done with it, so it MUST be released on every exit path.
	const lease = sessionStates.acquire({
		clientKey,
		model,
		context: parsed.context,
		toolsJson,
		account: resolveGatewayAccount(apiKey),
		client: bootOpts.client?.name,
	});
	// Build the SimpleStreamOptions actually handed to `streamSimple`, then
	// normalize thinking against the resolved model. The sampling strip mirrors
	// `buildStreamOptions` — backends with `supportsSamplingParams: false` 400 on them (#3117).
	const streamOpts: SimpleStreamOptions = {
		...parsed.options,
		signal: controller.signal,
		cursorExternalToolExecutor: true,
		providerSessionState: lease.states,
	};
	normalizeGatewayThinking(model, streamOpts);
	if (bootOpts.fetch) streamOpts.fetch = bootOpts.fetch;
	const replay = replayProvenance.bind(streamOpts, bootOpts);
	if (model.compat && "supportsSamplingParams" in model.compat && model.compat.supportsSamplingParams === false) {
		delete streamOpts.temperature;
		delete streamOpts.topP;
		delete streamOpts.topK;
		delete streamOpts.minP;
		if (model.api !== "anthropic-messages") delete streamOpts.stopSequences;
		delete streamOpts.presencePenalty;
		delete streamOpts.frequencyPenalty;
		delete streamOpts.repetitionPenalty;
	}
	applyCallerTrust(streamOpts, req, bootOpts.client !== undefined || bootOpts.probe !== undefined);
	applyProbeOptions(streamOpts, bootOpts.probe);
	if (streamOpts.headers) {
		for (const name of Object.keys(streamOpts.headers)) {
			if (name.toLowerCase() === NEOPROXY_CREDENTIAL_HEADER) delete streamOpts.headers[name];
		}
	}
	const usage = chatUsageSettler(bootOpts, model, client, streamOpts, trackSettlement);
	usage.remember?.(apiKey);
	streamOpts.apiKey = replay.wrap(
		buildGatewayApiKeyResolver(bootOpts, model, sessionId, apiKey, controller.signal, "pi-native", peer, resolved => {
			lease.updateAccount(resolveGatewayAccount(resolved));
			usage.remember?.(resolved);
		}),
	);
	streamOpts.sessionId = sessionId;
	streamOpts.onRetriedUsage = usage.retry;

	if (!bootOpts.probe)
		logger.info("auth-gateway request", {
			requestId,
			format: "pi-native",
			model: parsed.modelId,
			resolvedProvider: model.provider,
			resolvedModel: model.id,
			stream: parsed.stream,
			peer,
			...gatewayRequestLogFields(bootOpts, apiKey),
		});

	return runGatewayTurn({
		bootOpts,
		model,
		usage,
		replay,
		trackSettlement,
		context: parsed.context,
		streamOpts,
		stream: parsed.stream,
		modelId: parsed.modelId,
		apiKey,
		lease,
		controller,
		requestId,
		startedAt,
		peer,
		wire: {
			label: "pi-native",
			errorResponse: noStoreErrorResponse,
			encodeResponse: message => ({ message }),
			encodeStream: (events, control) => piNative.encodeStream(events, parsed.modelId, parsed.options, control),
		},
	});
}

/**
 * Snapshot of `GET /v1/usage` — `fetchUsageReports` already caches reports at
 * a 5-minute per-credential TTL (with jitter, plus last-good fallback on
 * failure) inside `AuthStorage`, so this handler is a thin wrapper that
 * surfaces the same data to HTTP callers (notably the macOS usage widget).
 */
async function handleUsage(opts: AuthGatewayRouteOptions, signal: AbortSignal): Promise<Response> {
	const reports = (await opts.storage.usage.reports?.({ signal })) ?? [];
	// Drop the heavy provider-specific `raw` payload — UI consumers only need
	// `limits` + `metadata`. Match the broker's `/v1/usage` shape so a single
	// client struct (Swift widget, llm-git, ...) works against either endpoint.
	const trimmed = reports
		.filter(report => !opts.excludeProviders?.has(report.provider))
		.map(report => usageReportForWire(report));
	return json(200, { generatedAt: Date.now(), reports: trimmed });
}

/**
 * Per-credential health probe surfaced on `GET /v1/credentials/check`. Tells
 * the caller exactly which row in their broker is producing 401s — the
 * aggregate `/v1/usage` endpoint silently drops failed credentials, which is
 * the wrong shape when you're diagnosing auth.
 *
 * The probe is sequential (one credential at a time) to avoid synchronized
 * N-account fan-out tripping per-IP rate limits on provider `/usage`
 * endpoints. For multi-account pools that's the difference between getting
 * a clean diagnosis and getting a 429 storm.
 */
async function handleCredentialsCheck(opts: AuthGatewayRouteOptions, signal: AbortSignal): Promise<Response> {
	const credentials = await opts.storage.health.check({ signal, excludeProviders: opts.excludeProviders });
	return json(200, { generatedAt: Date.now(), credentials });
}

/**
 * Row shape for `GET /v1/models`. Beyond the OpenAI-standard `id`/`object`/
 * `owned_by`, rows advertise the catalog metadata OpenAI-compatible clients
 * (omp's own proxy discovery, Zed's openai_compatible provider, ...) read to
 * size and capability-gate discovered models: `context_length`,
 * `max_output_tokens`, `input_modalities`, and `supports_tools` (only emitted
 * when the catalog explicitly reports `false`; absent means usable). `kind` is
 * emitted for non-chat rows (`judge`, `image`, `tts`, `stt`, `embedding`,
 * `rerank`, `video`) so clients can keep them off chat routes; absent means chat.
 */
interface ModelListRow {
	id: string;
	object: "model";
	owned_by: string;
	api: Api;
	kind?: ModelKind;
	display_name: string;
	context_length?: number;
	max_output_tokens?: number;
	input_modalities: ("text" | "image" | "audio")[];
	supports_tools?: boolean;
}

/** Every served model once, keyed by `provider/id`; the first listing of a key wins. */
function* uniqueListedModels(opts: AuthGatewayRouteOptions): Generator<Model<Api>> {
	const seen = new Set<string>();
	for (const model of opts.listModels?.() ?? []) {
		const id = `${model.provider}/${model.id}`;
		if (seen.has(id)) continue;
		seen.add(id);
		yield model;
	}
}

/** OpenAI-compatible list with versioned NeoPi extensions for native discovery. */
function handleModelsList(opts: AuthGatewayRouteOptions): Response {
	const data: AuthGatewayCatalogRow[] = [];
	for (const model of uniqueListedModels(opts)) {
		data.push(authGatewayCatalogRow(model));
	}
	return json(
		200,
		{ object: "list", pi_catalog: AUTH_GATEWAY_CATALOG_VERSION, data },
		{ "Cache-Control": "no-store" },
	);
}

/** Why a scoped client cannot force `/v1/models/refresh`: discovery runs for the whole gateway. */
const GATEWAY_REFRESH_ROUTE = "client tokens cannot force gateway-wide model discovery";

/**
 * `POST /v1/models/refresh`: force the host's live discovery for the provider
 * named in an optional `{ "provider": "<id>" }` body, or for every served
 * provider, and answer what it rediscovered.
 */
async function handleModelsRefresh(
	opts: AuthGatewayRouteOptions,
	req: Request,
	shutdownSignal?: AbortSignal,
): Promise<Response> {
	const { refreshModels } = opts;
	if (!refreshModels) return json(404, { error: "This gateway does not support model refresh" });
	const text = await req.text();
	let provider: string | undefined;
	if (text.trim() !== "") {
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch (error) {
			return json(400, { error: `Invalid request body: ${String(error)}` });
		}
		if (!isRecord(body)) return json(400, { error: "Request body must be a JSON object" });
		const value = body.provider;
		if (value !== undefined && (typeof value !== "string" || value === "")) {
			return json(400, { error: '"provider" must be a non-empty string' });
		}
		provider = value;
	}
	try {
		shutdownSignal?.throwIfAborted();
		const refreshed = await raceWithSignal(refreshModels(provider), shutdownSignal);
		if (!refreshed) return json(404, { error: `Unknown provider: ${provider}` });
		return json(200, refreshed, { "Cache-Control": "no-store" });
	} catch (error) {
		if (shutdownSignal?.aborted) return json(503, { error: "Gateway is shutting down" });
		throw error;
	}
}

/** A secret-free, per-row account catalogue for authenticated NeoProxy sources. */
async function handleNeoProxyAccounts(opts: AuthGatewayRouteOptions, signal: AbortSignal): Promise<Response> {
	await opts.storage.credentials.revalidate();
	const models = [...(opts.listModels?.() ?? [])];
	const data: AuthGatewayAccount[] = [];
	for (const row of opts.storage.credentials.list()) {
		if (signal.aborted) return json(499, { error: "request aborted" });
		if (opts.excludeProviders?.has(row.provider) || row.disabledCause !== null) continue;
		const accountModels = [
			...new Set(
				models
					.filter(model => gatewayCredentialAllowsModel(row, model))
					.map(model => `${model.provider}/${model.id}`),
			),
		];
		if (accountModels.length === 0) continue;
		const fingerprint = await opts.storage.keys.fingerprintPinned(row.id, row.provider);
		if (fingerprint === undefined) continue;
		// The normal per-credential report path preserves broker-owned OAuth
		// usage and cache behavior. Aggregate reports cannot safely attribute a
		// nameless API-key quota to one row in a multi-account pool.
		const report = await opts.storage.usage.report(row.provider, row.credential, { signal }).catch(error => {
			if (signal.aborted) throw error;
			return null;
		});
		const now = Date.now();
		const fresh =
			report !== null &&
			Number.isFinite(report.fetchedAt) &&
			report.fetchedAt <= now &&
			now - report.fetchedAt <= USAGE_REPORT_TTL_MS;
		const windows: AuthGatewayAccountWindow[] = [];
		for (const limit of report?.limits ?? []) {
			const resetsAt = limit.window?.resetsAt;
			const current = fresh && (resetsAt === undefined || resetsAt > now || (report?.fetchedAt ?? 0) >= resetsAt);
			const used = current ? resolveUsedFraction(limit) : undefined;
			const known = used !== undefined && Number.isFinite(used);
			windows.push({
				kind: limit.id,
				known,
				...(known ? { used: Math.max(0, Math.min(1, used)) } : {}),
				...(resetsAt !== undefined && Number.isFinite(resetsAt) ? { resetsAt } : {}),
			});
		}
		const blocked =
			opts.storage.blocks.list([row.id]).some(block => block.blockedUntilMs > now && !block.blockScope) ||
			(fresh &&
				report.limits.some(
					limit =>
						limit.scope.shared === true &&
						!limit.scope.modelId &&
						!limit.scope.tier &&
						(limit.window?.resetsAt === undefined || limit.window.resetsAt > now) &&
						isUsageLimitExhausted(limit),
				));
		data.push({
			id: String(row.id),
			provider: row.provider,
			// Stored labels and provider metadata can contain credentials. Do
			// not copy any of them into this deliberately narrow wire contract.
			label: `${row.provider} account ${row.id}`,
			models: accountModels,
			state: blocked ? "blocked" : "healthy",
			windows,
		});
	}
	// Reports can refresh, disable or remove rows. Revalidate before replying
	// so an account revoked during the asynchronous probes disappears too.
	await opts.storage.credentials.revalidate();
	const active = new Set(opts.storage.credentials.list().map(row => String(row.id)));
	return json(200, { object: "list", data: data.filter(row => active.has(row.id)) }, { "Cache-Control": "no-store" });
}

/** `GET /v1/pi/models`: the `/v1/models` catalog as specs, from which pi-native clients build their rosters. */
function handlePiNativeModelsList(opts: AuthGatewayRouteOptions): Response {
	const body: PiNativeModelsResponse = { models: Array.from(uniqueListedModels(opts), toPiNativeModelSpec) };
	return json(200, body, { "Cache-Control": "no-store" });
}

/** `GET /v1/videos/:id` (poll) and `GET /v1/videos/:id/content` (download); group 1 = id, group 2 = `/content`. */
const VIDEO_JOB_PATH = /^\/v1\/videos\/([^/]+)(\/content)?$/;

// Only exact static routes are safe to include in unauthorized request logs.
// Dynamic video IDs and unknown paths may carry credentials.
const LOGGABLE_PATHS: Record<string, true> = {
	"/v1/tunnel": true,
	"/v1/usage": true,
	"/v1/credentials/check": true,
	"/v1/pi/stream": true,
	"/v1/systemone": true,
	"/alpha/decisions": true,
	"/v1/images/generations": true,
	"/v1/images": true,
	"/v1/images/edits": true,
	"/v1/audio/speech": true,
	"/v1/audio/transcriptions": true,
	"/v1/embeddings": true,
	"/v1/rerank": true,
	"/v1/spotlight": true,
	"/v1/videos": true,
	"/v1/models": true,
	"/v1/me": true,
	"/v1/models/refresh": true,
	"/v1/neoproxy/accounts": true,
	"/v1/pi/models": true,
};

/**
 * Upgrade headers a tunnel socket's virtual requests carry, as the caller's HTTP requests would;
 * `x-omp-*` keeps a pi-native client's usage attribution (`resolveClientIdentity` in `http.ts`).
 */
const TUNNEL_CALLER_HEADERS = [
	"authorization",
	"x-api-key",
	"user-agent",
	"x-stencil-client",
	"x-omp-install-id",
	"x-omp-hostname",
	"x-omp-app",
];

/** Only static routes reach logs verbatim; dynamic or unknown paths may carry caller-supplied secrets. */
function loggablePath(pathname: string): string {
	return Object.hasOwn(FORMAT_ROUTES, pathname) || Object.hasOwn(LOGGABLE_PATHS, pathname) ? pathname : "<unrouted>";
}

/** The gateway's `/v1/*` routes, for a transport that has already admitted the caller. */
export interface AuthGatewayRouter {
	/**
	 * Answers one request; `peer` names the caller in logs, `client` is the
	 * scoped client the transport admitted, if any. Never rejects: a crashed
	 * route answers 500.
	 */
	route(req: Request, peer: string, client?: AuthGatewayClientScope, ownerVideoPrincipal?: string): Promise<Response>;
	runProbe(probe: AuthGatewayProbe, signal: AbortSignal, fingerprint?: string): Promise<AuthGatewayProbeTrace>;
	/** Replace active members; retired generations no longer retain private histories or idle spend rows. */
	setActiveMembers(members: ReadonlySet<string>): void;
	/** Stop accepting video submissions and wait for dispatched acknowledgments to be tracked. */
	drainVideoSubmissions(): Promise<void>;
	/**
	 * Closes the retained provider session state (Codex WebSockets, GitLab Duo
	 * workflows), whose sockets and timers would otherwise keep the process alive.
	 */
	close(): void;
}

/** Why a scoped client cannot read `/v1/usage` or `/v1/credentials/check`: both cover every account the gateway holds. */
const GATEWAY_WIDE_ROUTE = "client tokens cannot read gateway-wide usage or credential health";

/**
 * Route options for a request from scoped `client`. Its models narrow
 * `resolveModel` and `listModels`, so every route refuses a model outside them
 * as unknown before any credential lookup; `client` itself binds the
 * request's credential lookups (see `dispatch.ts`), and `spendReservation`,
 * the request's admission under the client's money cap, is what its usage
 * settles against.
 */
function scopeRouteOptions(
	opts: AuthGatewayRouteOptions,
	client: AuthGatewayClientScope,
	spendReservation: AuthGatewaySpendReservation | undefined,
): AuthGatewayRouteOptions {
	if (!client.limitsModels) return { ...opts, client, spendReservation };
	const { resolveModel, listModels } = opts;
	let credentialsByProvider: Map<string, StoredAuthCredential[]> | undefined;
	const listCredentials = (provider: string): StoredAuthCredential[] => {
		credentialsByProvider ??= new Map();
		let result = credentialsByProvider.get(provider);
		if (result === undefined) {
			result = opts.storage.credentials.list(provider);
			credentialsByProvider.set(provider, result);
		}
		return result;
	};
	return {
		...opts,
		client,
		spendReservation,
		resolveModel: (id, options) => {
			const accepts = (model: Model<Api>): boolean =>
				client.allows(model, listCredentials) && (options?.accepts?.(model) ?? true);
			const model = resolveModel(id, { ...options, accepts });
			// Checked again so a resolver that ignores `accepts` still never serves a refused model.
			return model && accepts(model) ? model : undefined;
		},
		listModels: listModels && (() => [...listModels()].filter(model => client.allows(model, listCredentials))),
	};
}

/** Encodes an error in one route's own envelope. */
type RouteErrorEncoder = (status: number, type: string, message: string) => Response;

/**
 * The error envelope of a route that spends money upstream, or `undefined` for
 * one that does not (catalog, health, video polls whose job was paid for at
 * submit). Only these routes admit a capped client against its spend cap.
 */
function spendingRouteErrorEncoder(method: string, pathname: string): RouteErrorEncoder | undefined {
	if (method !== "POST") return undefined;
	const formatRoute = FORMAT_ROUTES[pathname];
	if (formatRoute) return formatRoute.module.formatError;
	switch (pathname) {
		case "/v1/pi/stream":
		case "/v1/systemone":
		case "/alpha/decisions":
			return noStoreErrorResponse;
		case "/v1/images/generations":
		case "/v1/images":
		case "/v1/images/edits":
		case "/v1/audio/speech":
		case "/v1/audio/transcriptions":
		case "/v1/embeddings":
		case "/v1/rerank":
		case "/v1/videos":
			return codedErrorResponse;
		default:
			return undefined;
	}
}

function handleMemberUsage(
	client: AuthGatewayClientScope,
	opts: AuthGatewayRouteOptions,
	ledger: AuthGatewaySpendLedger,
	activity: AuthGatewayActivity,
): Response {
	let recent;
	try {
		recent = activity.forMember(client.memberId);
	} catch {
		return privateJson(503, { error: "activity unavailable" });
	}
	const windows = ledger.failure ? null : ledger.memberWindows(client.memberId);
	const cap = client.spend;
	const amounts = cap && windows?.[cap.period];
	const caps = cap
		? [
				{ side: "total", limitUsd: cap.limitUsd, spentUsd: amounts?.enforcedTotalUsd ?? null },
				{ side: "input", limitUsd: cap.inputLimitUsd, spentUsd: amounts?.enforcedInputUsd ?? null },
				{ side: "output", limitUsd: cap.outputLimitUsd, spentUsd: amounts?.enforcedOutputUsd ?? null },
			]
				.filter(({ limitUsd }) => limitUsd !== undefined)
				.map(side => ({ period: cap.period, ...side }))
		: [];
	const models = Array.from(opts.listModels?.() ?? [], model => ({
		id: `${model.provider}/${model.id}`,
		priceDisposition: authGatewayPriceDisposition(model),
	}));
	return privateJson(200, {
		key: client.name,
		modelGrants: client.modelGrants,
		models,
		spend: { caps, windows },
		activity: recent,
	});
}

/**
 * The gateway's routes over `hostOpts`, owning their per-session provider state:
 * two routers in one process never share (or tear down) each other's. Without
 * a `spendLedger` the router keeps an in-memory one, so a capped client is
 * capped on every transport.
 */
export function createAuthGatewayRouter(
	hostOpts: AuthGatewayRouteOptions,
	trackSettlement?: (task: Promise<void>) => void,
	shutdownSignal?: AbortSignal,
): AuthGatewayRouter {
	const sessionStates = new AuthGatewaySessionStateStore();
	const replayProvenance = new GatewayReplayProvenance();
	const spendLedger = hostOpts.spendLedger ?? new AuthGatewaySpendLedger();
	const ownsActivity = hostOpts.activity === undefined;
	const activity = hostOpts.activity ?? new AuthGatewayActivity();
	const videoTracker = new AuthGatewayVideoTracker(hostOpts, activity, spendLedger, hostOpts.videoPollIntervalMs);
	videoTracker.start(trackSettlement);
	const baseOpts: AuthGatewayRouteOptions = { ...hostOpts, spendLedger, activity, videoTracker };
	const listed = new WeakMap<Model<Api>, boolean>();
	const isListedModel =
		hostOpts.isListedModel ??
		((model: Model<Api>): boolean => {
			const cached = listed.get(model);
			if (cached !== undefined) return cached;
			let found = false;
			for (const entry of hostOpts.listModels?.() ?? []) {
				if (entry.provider === model.provider && entry.id === model.id) {
					found = true;
					break;
				}
			}
			listed.set(model, found);
			return found;
		});
	const dispatch = async (
		req: Request,
		peer: string,
		pathname: string,
		encodeError: RouteErrorEncoder | undefined,
		client: AuthGatewayClientScope | undefined,
		trace: AuthGatewayActivityRequest | undefined,
		ownerVideoPrincipal?: string,
		probe?: AuthGatewayProbeTrace,
	): Promise<Response> => {
		const credentialId = req.headers.get(NEOPROXY_CREDENTIAL_HEADER);
		const refuse = (status: number, type: string, message: string, model?: string): void => {
			if (!client) return;
			baseOpts.refusals?.record({
				client: client.name,
				model,
				route: loggablePath(pathname),
				status,
				type,
				message,
			});
		};
		if (client && (pathname === "/v1/neoproxy/accounts" || credentialId !== null)) {
			trace?.refuse("forbidden");
			refuse(403, "permission_error", "NeoProxy account sharing requires the gateway bearer");
			return json(403, { error: "NeoProxy account sharing requires the gateway bearer" });
		}
		// Admission: synchronous, before the route reads the body, resolves a
		// model or credential, or calls upstream. The reservation is released in
		// the `finally` below on every exit; a streamed turn holds its own.
		let spendReservation: AuthGatewaySpendReservation | undefined;
		if (client?.spend && encodeError) {
			const pendingDebit = activity.videoJobs.blocksCap(client.name);
			const admitted = spendLedger.admit(client.name, client.spend, client.memberId, pendingDebit);
			if ("status" in admitted) {
				trace?.refuse(admitted.status === 429 ? "spend_cap" : "spend_unavailable");
				logger.info("auth-gateway spend cap refused", {
					client: client.name,
					path: loggablePath(pathname),
					peer,
					status: admitted.status,
				});
				const ownerRefusal = spendLedger.check(client.name, client.spend, pendingDebit) ?? admitted;
				refuse(ownerRefusal.status, ownerRefusal.type, ownerRefusal.message);
				return encodeError(admitted.status, admitted.type, admitted.message);
			}
			spendReservation = admitted;
		}
		const scoped = client ? scopeRouteOptions(baseOpts, client, spendReservation) : baseOpts;
		const scopedOpts: AuthGatewayRouteOptions =
			client && baseOpts.refusals
				? {
						...scoped,
						resolveModel: recordModelRefusals(
							scoped.resolveModel,
							baseOpts.resolveModel,
							isListedModel,
							(model, message) => {
								trace?.modelRefused(model);
								refuse(404, "invalid_request_error", message, model);
							},
						),
					}
				: scoped;
		const resolvedOpts: AuthGatewayRouteOptions =
			credentialId === null
				? scopedOpts
				: {
						...scopedOpts,
						credentialId,
						resolveModel: (id, options) => {
							const accepts = (model: Model<Api>): boolean =>
								!scopedOpts.excludeProviders?.has(model.provider) && (options?.accepts?.(model) ?? true);
							const model = scopedOpts.resolveModel(id, { ...options, accepts });
							return model && accepts(model) ? model : undefined;
						},
					};
		const opts: AuthGatewayRouteOptions = trace
			? {
					...resolvedOpts,
					activityRequest: trace,
					probe,
					ownerVideoPrincipal,
					fetch:
						Object.hasOwn(FORMAT_ROUTES, pathname) || pathname === "/v1/pi/stream"
							? resolvedOpts.fetch
							: trace.wrapFetch(resolvedOpts.fetch ?? fetch),
					resolveModel: (id, options) => {
						const model = resolvedOpts.resolveModel(id, options);
						if (model) {
							const listed = isListedModel(model);
							trace.selectModel(model, listed);
							probe?.selectModel(model, listed);
						}
						// A probe must observe the response to its own send, not a shared or ambient WebSocket session.
						return probe && model && model.preferWebsockets !== false
							? { ...model, preferWebsockets: false }
							: model;
					},
				}
			: resolvedOpts;
		try {
			if (req.method === "GET" && pathname === "/v1/me") {
				return client
					? handleMemberUsage(client, opts, spendLedger, activity)
					: privateJson(403, { error: "a scoped key is required" });
			}
			if (req.method === "GET" && pathname === "/v1/neoproxy/accounts") {
				return await handleNeoProxyAccounts(opts, req.signal);
			}
			// Aggregated usage — backed by AuthStorage's 5-min per-credential cache.
			// Same shape as the broker's `/v1/usage`, so widget/llm-git speak to either with the
			// same client struct.
			if (req.method === "GET" && pathname === "/v1/usage") {
				if (client) {
					refuse(403, "permission_error", GATEWAY_WIDE_ROUTE);
					return json(403, { error: GATEWAY_WIDE_ROUTE });
				}
				return await handleUsage(opts, req.signal);
			}

			// Per-credential auth probe — diagnoses which row in a multi-account
			// pool is producing 401s. Aggregated `/v1/usage` silently drops failed
			// credentials, so we need a separate endpoint that captures errors.
			if (req.method === "GET" && pathname === "/v1/credentials/check") {
				if (client) {
					refuse(403, "permission_error", GATEWAY_WIDE_ROUTE);
					return json(403, { error: GATEWAY_WIDE_ROUTE });
				}
				return await handleCredentialsCheck(opts, req.signal);
			}

			// Provider-format dispatch.
			const formatRoute = FORMAT_ROUTES[pathname];
			if (formatRoute && req.method === "POST") {
				return await handleFormatEndpoint(
					formatRoute,
					opts,
					req,
					peer,
					sessionStates,
					replayProvenance,
					trackSettlement,
				);
			}

			// Pi-native fast path. Same auth + provider plumbing as the
			// foreign-wire routes, just without the wire-format translation.
			if (req.method === "POST" && pathname === "/v1/pi/stream") {
				return await handlePiNative(opts, req, peer, sessionStates, replayProvenance, trackSettlement);
			}

			// TypeSafe System One judgments (jev). TypeSafe SDKs and NeoPi's own
			// judge point `TYPESAFE_BASE_URL` at the gateway; OpenRouter SDKs
			// reach the same handler through their Decisions path.
			if (req.method === "POST" && (pathname === "/v1/systemone" || pathname === "/alpha/decisions")) {
				return await handleSystemOne(opts, req, peer);
			}

			// Image generation: OpenAI `/v1/images/generations` + OpenRouter `/v1/images`
			// (JSON), and OpenAI multipart / OpenRouter JSON edits.
			if (req.method === "POST" && (pathname === "/v1/images/generations" || pathname === "/v1/images")) {
				return await handleImageGenerations(opts, req, peer);
			}
			if (req.method === "POST" && pathname === "/v1/images/edits") {
				return await handleImageEdits(opts, req, peer);
			}

			// Text-to-speech, OpenAI/OpenRouter wire; answers raw audio bytes.
			if (req.method === "POST" && pathname === "/v1/audio/speech") {
				return await handleSpeech(opts, req, peer);
			}

			// Speech-to-text, OpenAI multipart or OpenRouter JSON base64 wire.
			if (req.method === "POST" && pathname === "/v1/audio/transcriptions") {
				return await handleTranscriptions(opts, req, peer);
			}

			// Embeddings, OpenAI wire (OpenRouter is compatible).
			if (req.method === "POST" && pathname === "/v1/embeddings") {
				return await handleEmbeddings(opts, req, peer);
			}

			// Rerank, OpenRouter wire.
			if (req.method === "POST" && pathname === "/v1/rerank") {
				return await handleRerank(opts, req, peer);
			}

			// Spotlight ranking and access checks use the gateway's Stencil Cloud credential.
			if (pathname === "/v1/spotlight" && (req.method === "POST" || req.method === "GET")) {
				return await handleSpotlight(opts, req, peer);
			}

			// Video generation, OpenRouter's asynchronous wire: submit, then poll
			// and download by the gateway-issued job id (stateless — the id
			// encodes provider, model, and upstream job).
			if (req.method === "POST" && pathname === "/v1/videos") {
				return await handleVideoSubmit(opts, req, peer);
			}
			const videoJob = req.method === "GET" ? VIDEO_JOB_PATH.exec(pathname) : null;
			if (videoJob) {
				const gatewayId = videoJob[1];
				const handler = videoJob[2] ? handleVideoContent : handleVideoPoll;
				return await handler(opts, req, peer, gatewayId);
			}

			// Model catalog.
			if (req.method === "GET" && pathname === "/v1/models") {
				return handleModelsList(opts);
			}
			if (req.method === "POST" && pathname === "/v1/models/refresh") {
				if (client) {
					refuse(403, "permission_error", GATEWAY_REFRESH_ROUTE);
					return json(403, { error: GATEWAY_REFRESH_ROUTE });
				}
				return await handleModelsRefresh(opts, req, shutdownSignal);
			}
			if (req.method === "GET" && pathname === "/v1/pi/models") {
				return handlePiNativeModelsList(opts);
			}

			// Route-table miss: no format module to defer to, so we emit a
			// plain JSON 404 rather than guessing at a protocol-specific envelope.
			return json(404, { error: `No route: ${req.method} ${pathname}` });
		} catch (error) {
			trace?.refuse("internal_error");
			if (!probe)
				logger.error("auth-gateway handler crashed", {
					method: req.method,
					path: loggablePath(pathname),
					peer,
					error: String(error),
				});
			return json(500, { error: "internal error" });
		} finally {
			spendReservation?.release();
		}
	};
	const route = async (
		req: Request,
		peer: string,
		client?: AuthGatewayClientScope,
		ownerVideoPrincipal?: string,
	): Promise<Response> => {
		const pathname = new URL(req.url).pathname;
		const encodeError = spendingRouteErrorEncoder(req.method, pathname);
		const reportsActivity = encodeError || (req.method === "GET" && VIDEO_JOB_PATH.test(pathname));
		const trace = reportsActivity
			? new AuthGatewayActivityRequest(
					activity,
					encodeError ? pathname : "/v1/videos/:id",
					client?.memberId ?? null,
					client?.name ?? null,
					undefined,
					undefined,
					baseOpts.selectionHistory,
				)
			: undefined;
		const response =
			trace && (Object.hasOwn(FORMAT_ROUTES, pathname) || pathname === "/v1/pi/stream")
				? await providerTransportAttemptScope.run(
						headers => trace.attempt(headers),
						() => dispatch(req, peer, pathname, encodeError, client, trace),
					)
				: await dispatch(req, peer, pathname, encodeError, client, trace, ownerVideoPrincipal);
		return trace ? trace.respond(response) : response;
	};
	const runProbe = async (
		probe: AuthGatewayProbe,
		signal: AbortSignal,
		fingerprint?: string,
	): Promise<AuthGatewayProbeTrace> => {
		const done = Promise.withResolvers<{ status: number; refused: boolean }>();
		const journal = new AuthGatewayActivityRequest(
			activity,
			probe.endpoint,
			null,
			null,
			(status, refused) => {
				done.resolve({ status, refused });
			},
			"owner_probe",
			baseOpts.selectionHistory,
		);
		const diagnostics = new AuthGatewayProbeTrace(journal.id, probe, fingerprint);
		diagnostics.ok("auth");
		const deadline = AbortSignal.any([
			signal,
			AbortSignal.timeout(60_000),
			...(shutdownSignal ? [shutdownSignal] : []),
		]);
		const modelField = probe.endpoint === "/v1/pi/stream" ? "modelId" : "model";
		const req = new Request(`http://proxy.invalid${probe.endpoint}`, {
			method: "POST",
			headers: { "content-type": "application/json", [NEOPROXY_CREDENTIAL_HEADER]: String(probe.credentialId) },
			body: JSON.stringify({ ...probe.payload, [modelField]: probe.model }),
			signal: deadline,
		});
		const response = await logger.withoutDiagnostics(() =>
			providerWirePinScope.run(
				{
					refuse: reason => {
						diagnostics.fail("upstream_request", reason ?? "credential_override", reason ? 400 : 403);
						throw new CredentialScopeError(
							reason
								? "The probe adapter or credential does not have a verifiable wire authentication shape."
								: "The outbound credential or account selectors do not match the pinned row.",
						);
					},
				},
				() =>
					providerProbeResponseScope.run(
						status => diagnostics.receive(status),
						() =>
							providerTransportAttemptScope.run(
								headers => {
									journal.attempt(headers);
									diagnostics.attempt();
								},
								() =>
									dispatch(
										req,
										"owner-probe",
										probe.endpoint,
										undefined,
										undefined,
										journal,
										undefined,
										diagnostics,
									),
							),
					),
			),
		);
		journal.respond(response);
		try {
			// Flush the actual wire encoder for streamed requests without keeping or returning its bytes.
			if (response.body?.locked === false) {
				if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
					for await (const _chunk of response.body) {
						/* discard */
					}
				} else {
					await response.body.cancel();
				}
			}
			const { status, refused } = await raceWithSignal(done.promise, deadline);
			diagnostics.finish(status, refused);
		} catch {
			diagnostics.finish(deadline.aborted ? 499 : 502, false);
		}
		return diagnostics;
	};
	return {
		route,
		runProbe,
		setActiveMembers: members => {
			activity.setActiveMembers(members);
			videoTracker.setActiveMembers(members);
		},
		drainVideoSubmissions: () => videoTracker.drainSubmissions(),
		close: () => {
			sessionStates.close();
			const pending = videoTracker.stop();
			if (ownsActivity) {
				if (pending) void pending.finally(() => activity.close());
				else activity.close();
			}
		},
	};
}

export function startAuthGateway(opts: AuthGatewayBootOptions): AuthGatewayServerHandle {
	const bind = parseBind(opts.bind ?? DEFAULT_AUTH_GATEWAY_BIND);
	const tokens = new Set<string>(opts.bearerTokens);
	const clients = new AuthGatewayClientTable(opts.storage.sessions, tokens);
	if (opts.clients) clients.set(opts.clients);
	// A client table, even an empty one, keeps bearer auth on without a gateway token.
	let requireBearer = tokens.size > 0 || opts.clients !== undefined;
	const version = opts.version;
	// Owned here rather than inside the router so the admin page reads the same ledger and log.
	const spendLedger = opts.spendLedger ?? new AuthGatewaySpendLedger();
	const refusals = opts.refusals ?? new AuthGatewayRefusalLog();
	const activity = opts.activity ?? new AuthGatewayActivity();
	const selectionHistory = opts.selection ? new AuthGatewaySelectionHistory() : undefined;
	const routeOpts: AuthGatewayBootOptions = { ...opts, spendLedger, refusals, activity, selectionHistory };
	const active = new Set<Promise<unknown>>();
	const track = <T>(task: Promise<T>): Promise<T> => {
		active.add(task);
		const remove = () => active.delete(task);
		void task.then(remove, remove);
		return task;
	};
	const shutdown = new AbortController();
	const router = createAuthGatewayRouter(routeOpts, track, shutdown.signal);
	router.setActiveMembers(clients.memberIds());
	let scopedAdmission = true;
	const setClients = (list: readonly AuthGatewayClient[] | undefined): void => {
		if (list === undefined) {
			requireBearer = true;
			scopedAdmission = false;
			return;
		}
		clients.set(list);
		router.setActiveMembers(clients.memberIds());
		scopedAdmission = true;
		requireBearer = true;
	};
	const authenticateClient = (token: string) => (scopedAdmission ? clients.authenticate(token) : undefined);
	const ownerAuth = { ownerTokens: tokens, authenticateClient };
	const observations = new AuthGatewayProbeObservations();
	let activeProbes = 0;
	const diagnostics: AuthGatewayDiagnosticsContext = {
		isKnownMemberToken: token => clients.authenticate(token) !== undefined,
		...ownerAuth,
		presets: opts.probePresets,
		brokerBearer: opts.probeBrokerBearer,
		storage: opts.storage,
		health: async signal => {
			const health = await readStoredCredentialHealth(opts.storage, opts.excludeProviders, signal);
			return {
				...health,
				accounts: health.accounts.map(row => {
					const observation = observations.forRow(opts.storage, row.provider, row.id, row.expiresAt);
					const status =
						row.disabled || row.blocks.some(block => block.scope === "account" && block.reason !== "quota")
							? "blocked"
							: row.paused
								? "paused"
								: row.expired
									? "expired"
									: row.blocks.some(block => block.scope === "account")
										? "rate_limited"
										: (observation?.status ?? "unknown");
					return { ...row, status, observation };
				}),
				keys: Array.from(scopedAdmission ? clients.scopes() : [], key => ({
					name: key.name,
					status: "active",
					lastOutcome: activity.lastForMember(key.memberId),
				})),
				keyAdmission: scopedAdmission ? "active" : "suspended",
			};
		},
		run: async (probe, signal, fingerprint) => {
			if (activeProbes >= 4) return undefined;
			activeProbes++;
			try {
				const trace = await router.runProbe(probe, signal, fingerprint);
				observations.record(trace);
				return trace;
			} finally {
				activeProbes--;
			}
		},
	};
	// Admin needs an owner token: with `--no-auth` there is none, so `/admin` is just an unknown route.
	const admin: AuthGatewayAdminContext | undefined =
		opts.admin && tokens.size > 0
			? {
					hook: opts.admin,
					...ownerAuth,
					activity,
					clientScope: name => (scopedAdmission ? clients.byName(name) : undefined),
					applyClients: setClients,
					spendLedger,
					refusals,
					resolveForClient: (client, modelId) =>
						scopeRouteOptions(routeOpts, client, undefined).resolveModel(modelId, {
							api: FORMAT_ROUTES["/v1/chat/completions"].api,
						}),
					rejectModelKind: chatRouteRejection,
					listModels: opts.listModels,
				}
			: undefined;
	const tunnel = new AuthGatewayTunnel(router.route, [...Object.keys(FORMAT_ROUTES), "/v1/pi/stream"], opts.tunnel);

	const server = Bun.serve<AuthGatewayTunnelSocket>({
		hostname: bind.hostname,
		port: bind.port,
		websocket: tunnel.websocket,
		fetch: async (req, server): Promise<Response | undefined> => {
			const url = new URL(req.url);
			const pathname = url.pathname;
			const socketPeer = server.requestIP(req)?.address ?? "unknown";
			// CORS preflight is always answered without auth — browsers send
			// preflights pre-authentication and a 401 here breaks the actual
			// request before the bearer is ever attached.
			if (req.method === "OPTIONS") {
				return new Response(null, { status: 204, headers: corsHeaders(req) });
			}
			if (req.method === "GET" && pathname === "/healthz") {
				const auth = tokens.size > 0 ? "owner-bearer" : requireBearer ? "scoped-bearer" : "none";
				return withCors(
					json(
						200,
						{ ok: true, service: AUTH_GATEWAY_HEALTH_SERVICE, auth, version },
						{ "Cache-Control": "no-store" },
					),
					req,
				);
			}
			if (pathname === AUTH_GATEWAY_ACTIVITY_PATH) {
				if (hasMisplacedBearer(req, url, tokens)) {
					return privateJson(400, { error: "gateway bearer token outside Authorization" });
				}
				return handleAuthGatewayActivity(req, ownerAuth, activity);
			}
			if (isAuthGatewayDiagnosticsPath(pathname)) {
				if (hasMisplacedBearer(req, url, tokens)) {
					return privateJson(400, { error: "gateway bearer token outside Authorization" });
				}
				return await track(handleAuthGatewayDiagnostics(req, pathname, diagnostics));
			}
			if (admin && isAuthGatewayAdminPath(pathname)) {
				if (hasMisplacedBearer(req, url, tokens)) {
					return json(400, { error: "gateway bearer token outside Authorization" });
				}
				return await track(handleAuthGatewayAdmin(req, pathname, admin));
			}
			const requiresAccountAuth =
				pathname === "/v1/neoproxy/accounts" || req.headers.has(NEOPROXY_CREDENTIAL_HEADER);
			if (requiresAccountAuth && tokens.size === 0 && !requireBearer) {
				return withCors(json(401, { error: "unauthorized" }), req);
			}
			let client: AuthGatewayClientScope | undefined;
			let misplaceable: ReadonlySet<string> = tokens;
			const owner = tokens.size > 0 && isAuthorized(req, tokens);
			if (requireBearer && !owner) {
				const bearer = readBearerToken(req);
				client = bearer === undefined ? undefined : authenticateClient(bearer);
				if (bearer === undefined || client === undefined) {
					logger.info("auth-gateway request unauthorized", {
						method: req.method,
						path: loggablePath(pathname),
						peer: socketPeer,
					});
					return withCors(json(401, { error: "unauthorized" }), req);
				}
				// Client tokens are configured as digests; the presented one is the only one held in full.
				misplaceable = new Set([...tokens, bearer]);
			}
			if (hasMisplacedBearer(req, url, misplaceable)) {
				return withCors(json(400, { error: "gateway bearer token outside Authorization" }), req);
			}
			if (pathname === AUTH_GATEWAY_SELECTION_PATH) {
				if (!selectionHistory) return withCors(privateJson(404, { error: "not found" }), req);
				return withCors(
					await track(handleAuthGatewaySelection(req, routeOpts, selectionHistory, owner, client)),
					req,
				);
			}
			const peer = resolvePeer(req, socketPeer, opts.trustProxyHeaders);
			// The delta tunnel: every REQ on the socket is routed below as if it had been POSTed.
			if (req.method === "GET" && pathname === "/v1/tunnel") {
				if (!AuthGatewayTunnel.accepts(req)) {
					return withCors(json(426, { error: `WebSocket upgrade to ${TUNNEL_SUBPROTOCOL} required` }), req);
				}
				const bearer = readBearerToken(req);
				const gatewayToken = tokens.size > 0 && isAuthorized(req, tokens);
				const headers: Record<string, string> = {};
				for (const name of TUNNEL_CALLER_HEADERS) {
					const value = req.headers.get(name);
					if (value !== null) headers[name] = value;
				}
				const socket = new AuthGatewayTunnelSocket({
					peer,
					origin: url.origin,
					headers,
					// Checked again each turn, as each HTTP request is: a client removed mid-socket is refused next turn.
					admit: () => {
						if (!requireBearer || gatewayToken) return { release: () => {} };
						const current = bearer === undefined ? undefined : authenticateClient(bearer);
						return current && { client: current, release: current.retain() };
					},
				});
				const upgraded = server.upgrade(req, {
					data: socket,
					headers: { "Sec-WebSocket-Protocol": TUNNEL_SUBPROTOCOL },
				});
				return upgraded ? undefined : withCors(json(400, { error: "WebSocket upgrade failed" }), req);
			}
			if (!client) {
				const isVideo = pathname === "/v1/videos" || VIDEO_JOB_PATH.test(pathname);
				const bearer = isVideo && owner ? readBearerToken(req) : undefined;
				const principal = bearer === undefined ? undefined : `owner:${hashAuthGatewayToken(bearer)}`;
				return withCors(await track(router.route(req, peer, undefined, principal)), req);
			}
			// Taken in the tick `authenticate` ran, so a reload cannot lift the restriction first.
			const release = client.retain();
			try {
				return withCors(await track(router.route(req, peer, client)), req);
			} finally {
				release();
			}
		},
		// Max-out Bun's idle timeout. Long thinking-budget calls can sit idle
		// for minutes before the first token arrives; the default kills them.
		idleTimeout: 255,
	});

	const boundHost = server.hostname ?? bind.hostname;
	const boundPort = server.port ?? bind.port;
	let closing: Promise<void> | undefined;
	return {
		url: server.url.origin,
		port: boundPort,
		hostname: boundHost,
		close: () =>
			(closing ??= (async () => {
				shutdown.abort();
				tunnel.close();
				const connectionsClosed = server.stop(true);
				// Video POSTs may already have been accepted upstream. Keep the worker
				// alive until their bounded, detached acknowledgments have been recorded.
				await router.drainVideoSubmissions();
				// Close retained provider sockets as the listener cancels inbound requests.
				router.close();
				await connectionsClosed;
				// A disconnected SSE reader can finish before the provider settles usage.
				// Wait for both the handlers and settlements before the host flushes its state.
				while (active.size > 0) await Promise.allSettled(active);
				if (!opts.activity) activity.close();
				clients.close();
			})()),
		setClients,
	};
}
