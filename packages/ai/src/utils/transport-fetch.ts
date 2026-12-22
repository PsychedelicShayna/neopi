import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { getCodexAccountId, OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";
import { hasProviderTlsTrust, resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import { ACCOUNT_SELECTING_HEADER } from "../auth/account-headers";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import { withInferenceUserAgent } from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	const fn = await coworkFetchPromise;
	return fn(input, init);
};
import type { Api, FetchImpl, Model } from "../types";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";
import { AsyncLocalStorage } from "node:async_hooks";
import {
	providerSendScope,
	providerTransportAttemptScope,
	providerProbeResponseScope,
	providerWirePinScope,
} from "./request-receipt";

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) {
			tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
			tunneled = (await tunnelFetchPromise)(direct, target);
		}
		return tunneled(input, init);
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	return fetch;
}

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

type TransportFetch = FetchImpl & { [TRANSPORT_FETCH]?: true };

type OnTransportResponse = (response: Pick<Response, "headers" | "status" | "redirected">, capturedAt: number) => void;

type TransportResponseObserver = (
	input: string | URL | Request,
	init: RequestInit | undefined,
) => OnTransportResponse | undefined;

/** Request-local response tap. It cannot choose the transport or consume the body. */
export const providerTransportResponseScope = new AsyncLocalStorage<TransportResponseObserver | undefined>();

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls `fetchImpl` (or the model's default fetch) exactly once.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	if (given?.[TRANSPORT_FETCH]) return given;
	const direct =
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = deltaTunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		deltaTunnel && tunnelUrl ? lazyTunnelFetch(direct, { url: tunnelUrl, sessionId: deltaTunnel.sessionId }) : direct;

	const fetch: TransportFetch = async (input, init) => {
		// A wrapper above the transport (body compression) can still be preparing
		// when the caller aborts; a fetch that ignores the signal would send anyway.
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		beforeDispatch?.();
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		if (!hasProviderTlsTrust(init)) {
			const extraCa = resolveExtraCa();
			if (extraCa) init = withExtraCaInit(init, extraCa);
		}
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		const pin = providerWirePinScope.getStore();
		if (pin) {
			const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
			const bearer = pin.bearer;
			if (!bearer) return pin.refuse();
			const account = model.api === "openai-codex-responses" ? getCodexAccountId(bearer) : undefined;
			if (headers.get(OPENAI_HEADERS.ACCOUNT_ID) !== (account ?? null)) pin.refuse();
			let credentials = 0;
			for (const [name, value] of headers) {
				if (!ACCOUNT_SELECTING_HEADER.test(name) || name === OPENAI_HEADERS.ACCOUNT_ID) continue;
				const expected =
					name === "authorization"
						? `Bearer ${bearer}`
						: name === "api-key" || name === "x-api-key"
							? bearer
							: null;
				if (value !== expected) pin.refuse();
				credentials++;
			}
			if (credentials !== 1) pin.refuse();
			init = { ...init, credentials: "omit", redirect: "manual" };
		}
		const dispatch = () => {
			const receipt = providerSendScope.getStore();
			const post = (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST";
			if (post && !(init?.signal ?? (input instanceof Request ? input.signal : undefined))?.aborted) {
				providerTransportAttemptScope.getStore()?.(
					init?.headers ?? (input instanceof Request ? input.headers : undefined),
				);
			}
			if (receipt && post) {
				receipt.sent = true;
				try {
					const actual = new URL(input instanceof Request ? input.url : input);
					const expected = new URL(model.baseUrl);
					const prefix = expected.pathname.replace(/\/+$/, "");
					if (
						actual.origin !== expected.origin ||
						(actual.pathname !== prefix && !actual.pathname.startsWith(`${prefix}/`))
					) {
						receipt.unattributable = true;
					}
				} catch {
					receipt.unattributable = true;
				}
			}
			const observeMeter = providerTransportResponseScope.getStore();
			const observeProbe = post ? providerProbeResponseScope.getStore() : undefined;
			let onMeterResponse: OnTransportResponse | undefined;
			try {
				onMeterResponse = observeMeter?.(input, init);
			} catch {
				// Collecting a measurement must not interfere with the dispatch.
			}
			const response = onMeterResponse
				? providerTransportResponseScope.exit(() => base(input, init))
				: base(input, init);
			if (!onMeterResponse && !observeProbe) return response;
			return response.then(result => {
				observeProbe?.(result.status);
				try {
					onMeterResponse?.(result, Date.now());
				} catch {
					// Deliver the original response even if the meter fails.
				}
				return result;
			});
		};
		if (!isRequestDebugEnabled()) return dispatch();
		const session = await createFetchRequestDebugSession(input, init);
		const response = await dispatch();
		// Request metadata already redacts Authorization. A gateway can echo
		// its bearer in arbitrary response headers or stream bytes, though.
		const authenticatedGateway =
			model.transport === "pi-native" &&
			new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).has("authorization");
		return authenticatedGateway ? response : session.wrapResponse(response);
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = true;
	return fetch;
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string }>(
	model: Model<Api>,
	options: T,
): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
	);
	return fetch === options.fetch ? options : { ...options, fetch };
}
