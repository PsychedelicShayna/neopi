import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { ProviderHttpError } from "../error";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { isRecord } from "../utils";
import { buildUsageAmount, usageStatus } from "./shared";

const NANOGPT_PROVIDER = "nanogpt";
const DEFAULT_ENDPOINT = "https://nano-gpt.com/api";
const USAGE_PATH = "/subscription/v1/usage";

/**
 * `GET /api/subscription/v1/usage` quota windows (documented at
 * https://docs.nano-gpt.com/api-reference/endpoint/subscription-usage).
 *
 * Each window is a `{ used, remaining, percentUsed, resetAt, degraded? }`
 * object or `null`. Counters and limits are numbers or `null`: a null quota
 * or limit is not configured, and an unavailable lookup reports null counters
 * with `degraded: true` — both stay unknown here, never zero. `percentUsed`
 * is a fraction and may exceed 1; `resetAt` is epoch milliseconds. Windows
 * carry no `durationMs`: the returned reset is authoritative and the docs
 * warn against hardcoding window spans.
 */
const SUBSCRIPTION_WINDOWS = [
	{
		key: "dailyInputTokens",
		limitId: "daily-input-tokens",
		windowId: "1d",
		windowLabel: "Daily",
		label: "Daily Input Tokens",
		unit: "tokens",
	},
	{
		key: "weeklyInputTokens",
		limitId: "weekly-input-tokens",
		windowId: "7d",
		windowLabel: "Weekly",
		label: "Weekly Input Tokens",
		unit: "tokens",
	},
	{
		key: "dailyImages",
		limitId: "daily-images",
		windowId: "1d",
		windowLabel: "Daily",
		label: "Daily Images",
		unit: "images",
	},
] as const;

function usageEndpoint(baseUrl?: string): string | undefined {
	if (!baseUrl?.trim()) return `${DEFAULT_ENDPOINT}${USAGE_PATH}`;
	const base = URL.parse(baseUrl);
	if (
		!base ||
		base.protocol !== "https:" ||
		(base.origin !== "https://nano-gpt.com" && base.origin !== "https://api.nano-gpt.com") ||
		base.username ||
		base.password
	) {
		return undefined;
	}
	return `${base.origin}/api${USAGE_PATH}`;
}

/** A finite, non-negative JSON number; anything else is unreported, never coerced. */
function counter(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Documented epoch-milliseconds reset, taken literally; no seconds guessing. */
function resetAtMs(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * One quota bucket from its window object and configured ceiling.
 *
 * Explicit `null` on either side means the window is not configured and the
 * bucket is omitted. A bucket with some evidence but no usable counters
 * (degraded lookup, null/malformed counters) stays as an unknown limit so a
 * known ceiling still renders as `unknown / limit` instead of disappearing
 * or reading as zero.
 */
function buildQuotaLimit(args: {
	limitId: string;
	label: string;
	windowId: string;
	windowLabel: string;
	unit: UsageLimit["amount"]["unit"];
	quota: unknown;
	limit: unknown;
	windowlessWithoutReset?: boolean;
}): UsageLimit | undefined {
	if (args.quota === null || args.limit === null) return undefined;
	if (args.quota === undefined && args.limit === undefined) return undefined;

	const limit = counter(args.limit);
	const quota = isRecord(args.quota) ? args.quota : undefined;
	const degraded = quota?.degraded === true;
	// `degraded: true` marks the counters untrustworthy even if a payload
	// still carries numbers beside it; keep only ceiling and reset.
	const used = degraded ? undefined : counter(quota?.used);
	const remaining = degraded ? undefined : counter(quota?.remaining);
	const usedFraction = degraded ? undefined : counter(quota?.percentUsed);
	const resetsAt = resetAtMs(quota?.resetAt);

	const amount = buildUsageAmount({ used, limit, remaining, usedFraction, unit: args.unit });
	const window: UsageWindow | undefined =
		args.windowlessWithoutReset && resetsAt === undefined
			? undefined
			: { id: args.windowId, label: args.windowLabel, ...(resetsAt !== undefined ? { resetsAt } : {}) };
	return {
		id: args.limitId,
		label: args.label,
		scope: {
			provider: NANOGPT_PROVIDER,
			...(window ? { windowId: args.windowId } : {}),
		},
		...(window ? { window } : {}),
		amount,
		status: usageStatus(amount.usedFraction),
	};
}

function buildTrialLimit(payload: Record<string, unknown>): UsageLimit | undefined {
	// Token-based trials report `tokenLimits.total` plus a `tokens` quota
	// object. Either one is evidence; `usageUnits` alone is not.
	const tokenLimits = isRecord(payload.tokenLimits) ? payload.tokenLimits : undefined;
	if (payload.tokens === undefined && tokenLimits?.total === undefined) return undefined;
	return buildQuotaLimit({
		limitId: "trial-tokens",
		label: "Trial Tokens",
		windowId: "trial",
		windowLabel: "Trial",
		unit: "tokens",
		quota: payload.tokens,
		limit: tokenLimits?.total,
		windowlessWithoutReset: true,
	});
}

async function fetchNanoGptUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== NANOGPT_PROVIDER) return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const url = usageEndpoint(params.baseUrl);
	if (!url) return null;
	let payload: unknown;
	try {
		const response = await ctx.fetch(url, {
			headers: {
				accept: "application/json",
				authorization: `Bearer ${credential.apiKey}`,
				"User-Agent": USER_AGENT,
			},
			signal: params.signal,
			redirect: "error",
		});
		if (!response.ok) {
			// 401 is the documented invalid-key response: throw so credential
			// health flags the key. Everything else (429, 500, 503) is
			// transient; with last-good retention off below, a failed fetch
			// yields no report rather than stale usable quota.
			if (response.status === 401) {
				throw new ProviderHttpError(`NanoGPT usage endpoint returned ${response.status}`, response.status);
			}
			ctx.logger?.warn("NanoGPT usage fetch failed", { status: response.status });
			return null;
		}
		payload = (await response.json()) as unknown;
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("NanoGPT usage fetch error");
		return null;
	}

	if (
		!isRecord(payload) ||
		typeof payload.active !== "boolean" ||
		(payload.state !== "active" && payload.state !== "grace" && payload.state !== "inactive") ||
		!isRecord(payload.limits)
	) {
		ctx.logger?.warn("NanoGPT usage response had a malformed envelope");
		return null;
	}

	// Inactive replies can carry historical counters, not usable quota.
	const inactive = payload.active === false || payload.state === "inactive";
	const limits: UsageLimit[] = [];
	if (!inactive) {
		for (const descriptor of SUBSCRIPTION_WINDOWS) {
			const limit = buildQuotaLimit({
				...descriptor,
				quota: payload[descriptor.key],
				limit: payload.limits[descriptor.key],
			});
			if (limit) limits.push(limit);
		}
		const trial = buildTrialLimit(payload);
		if (trial) limits.push(trial);
	}

	const routing = isRecord(payload.routing) ? payload.routing : undefined;
	const period = isRecord(payload.period) ? payload.period : undefined;
	const periodEnd =
		typeof period?.currentPeriodEnd === "string" && Number.isFinite(Date.parse(period.currentPeriodEnd))
			? period.currentPeriodEnd
			: undefined;
	return {
		provider: NANOGPT_PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			endpoint: url,
			subscriptionActive: !inactive,
			subscriptionState: payload.state,
			...(periodEnd !== undefined ? { subscriptionPeriodEnd: periodEnd } : {}),
			// Key-specific paid-spend policy: only the routing boolean is
			// evidence. Account-level fields (e.g. `allowOverage`), quota
			// headroom and the recommended mode never imply it.
			...(typeof routing?.paidSpendPolicyAllowsBalance === "boolean"
				? { paidSpendAllowed: routing.paidSpendPolicyAllowsBalance }
				: {}),
			...(routing?.recommendedMode === "subscription" ||
			routing?.recommendedMode === "paygo" ||
			routing?.recommendedMode === "unavailable"
				? { recommendedBillingMode: routing.recommendedMode }
				: {}),
			...(typeof routing?.subscriptionQuotaAvailable === "boolean"
				? { subscriptionQuotaAvailable: routing.subscriptionQuotaAvailable }
				: {}),
		},
		raw: payload,
	};
}

export const nanogptUsageProvider: UsageProvider = {
	id: NANOGPT_PROVIDER,
	fetchUsage: fetchNanoGptUsage,
	supports: params =>
		params.provider === NANOGPT_PROVIDER &&
		params.credential.type === "api_key" &&
		usageEndpoint(params.baseUrl) !== undefined,
	validatesCredentials: true,
	// A failed refresh must not replay the last good report: the quotas and
	// the paid-spend policy it carries are only meaningful while fresh, and
	// the endpoint distinguishes known-exhausted from temporarily-unknown.
	retainLastGoodOnFailure: false,
};
