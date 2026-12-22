import type { UsageReport } from "../usage";
import { fingerprintCredential } from "./credential-binding";
import type { CredentialBinding, StoredAuthCredential } from "./types";

/** A single observation from the credential authority. An omitted report means the binding was rejected. */
export interface MeterObservation {
	binding: CredentialBinding;
	source: "headers" | "report";
	at: number;
	/** Gateway-only bound on clock alignment error; absent for exact local timestamps. */
	timeUncertaintyMs?: number;
	report?: UsageReport;
}

/**
 * Fence the exact bearer, not just the stable account identity used by dispatch pins.
 * There is no reliable way to prove continuity through a token rotation for identity-less
 * accounts, so a changed bearer starts a new measurement series even on the same row.
 */
export function bindMeterCredential(row: StoredAuthCredential, sentKey?: string): CredentialBinding | undefined {
	const { credential } = row;
	const material = credential.type === "oauth" ? credential.access : credential.key;
	if (!material || (sentKey !== undefined && sentKey !== material)) return undefined;
	const identity = fingerprintCredential(row, material);
	if (identity === undefined) return undefined;
	const fingerprint = new Bun.CryptoHasher("sha256").update(JSON.stringify([identity, material])).digest("hex");
	return { provider: row.provider, credentialId: row.id, fingerprint };
}

// Only numeric inputs consumed by the two native rate-limit readers travel to the broker.
const METER_HEADERS = [
	"anthropic-ratelimit-unified-5h-utilization",
	"anthropic-ratelimit-unified-5h-reset",
	"anthropic-ratelimit-unified-7d-utilization",
	"anthropic-ratelimit-unified-7d-reset",
	"anthropic-ratelimit-unified-7d_oi-utilization",
	"anthropic-ratelimit-unified-7d_oi-reset",
	"x-codex-primary-used-percent",
	"x-codex-primary-window-minutes",
	"x-codex-primary-reset-at",
	"x-codex-secondary-used-percent",
	"x-codex-secondary-window-minutes",
	"x-codex-secondary-reset-at",
];

/** Wire maps are lowercase; HTTP Headers itself handles case folding. */
export function pickMeterHeaders(headers: Headers | Record<string, string>): Record<string, string> | undefined {
	let selected: Record<string, string> | undefined;
	for (const name of METER_HEADERS) {
		const value =
			headers instanceof Headers ? headers.get(name) : Object.hasOwn(headers, name) ? headers[name] : undefined;
		if (
			value &&
			value.length <= 32 &&
			/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) &&
			Number.isFinite(Number(value))
		) {
			(selected ??= {})[name] = value;
		}
	}
	return selected;
}
