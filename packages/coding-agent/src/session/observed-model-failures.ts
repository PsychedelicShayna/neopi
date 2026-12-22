import { stripVTControlCharacters } from "node:util";
import { apiKeyAccountKey, getEnvApiKey, type AssistantMessage, type Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { SENSITIVE_TOKEN_RE } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { ObservedProviderAttempt } from "@oh-my-pi/pi-ai/utils/request-receipt";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { formatModelStringWithRouting } from "../config/model-resolver";

const TTL_MS = 24 * 60 * 60 * 1_000;
const CAPACITY = 256;

/** In-memory, per-registry observations. Keys contain only route and opaque credential identities. */
export interface ObservedRequestIdentity {
	readonly model: string;
	readonly endpoint: string;
	readonly credential: string;
}

type FixedReason = "usage" | "context" | "rate" | "auth" | "model" | "payload" | "provider" | "failed" | "empty";
type Reason = string | { label: FixedReason; status?: number };

function displayReason(reason: Reason | undefined): string | undefined {
	if (typeof reason === "string" || !reason) return reason;
	const text = t(`overlaysModel.observed.${reason.label}`);
	return reason.status === undefined ? text : `${text} (${reason.status})`;
}

interface Outcome {
	readonly order: number;
	readonly at: number;
	readonly reason?: Reason;
}

export function observedRoute(model: Model): Omit<ObservedRequestIdentity, "credential"> {
	let endpoint: string = model.api;
	try {
		const url = new URL(model.baseUrl);
		endpoint = `${model.api}:${Bun.hash(`${url.origin}${url.pathname}`).toString(36)}`;
	} catch {
		// Unparseable endpoints cannot carry a trusted destination discriminator.
	}
	return { model: formatModelStringWithRouting(model), endpoint };
}

export function observedFailureReason(attempt: ObservedProviderAttempt, empty = false): Reason | undefined {
	const message = attempt.message;
	if (attempt.refusal) return;
	if (["refusal", "sensitive", "content_filter"].includes(message.stopDetails?.type ?? "")) return;
	const id = AIError.classifyMessage(message);
	if (
		AIError.is(id, AIError.Flag.AccountPolicy) ||
		AIError.is(id, AIError.Flag.ContentBlocked) ||
		AIError.is(id, AIError.Flag.Abort) ||
		AIError.is(id, AIError.Flag.CredentialScope) ||
		AIError.is(id, AIError.Flag.UserInterrupt)
	)
		return;
	if (empty && message.stopReason !== "aborted") return { label: "empty" };
	if (message.stopReason !== "error") return;
	const status = message.errorStatus;
	const label: FixedReason | undefined = AIError.is(id, AIError.Flag.UsageLimit)
		? "usage"
		: AIError.is(id, AIError.Flag.ContextOverflow)
			? "context"
			: status === 429
				? "rate"
				: status === 401 || status === 403
					? "auth"
					: status === 404
						? "model"
						: status === 413
							? "payload"
							: status !== undefined && status >= 500
								? "provider"
								: undefined;
	if (label) return { label, status };
	return compactObservedError(message.errorMessage, status) || { label: "failed", status };
}
export const observedAssistantAttempts = new WeakMap<
	AssistantMessage,
	ObservedRequestIdentity & ObservedProviderAttempt & { wireModel: string; store: ObservedModelFailures }
>();

export class ObservedModelFailures {
	readonly #outcomes = new Map<string, Outcome>();
	readonly #bindings = new Map<string, { credential: string; at: number }>();
	#revision = 0;
	#evictedThrough = 0;

	get revision(): number {
		this.#prune();
		return this.#revision;
	}

	bind(sessionId: string, provider: string, credential: string, at: number): void {
		const key = JSON.stringify([sessionId, provider]);
		const prior = this.#bindings.get(key);
		if (prior && prior.at > at) return;
		this.#bindings.delete(key);
		this.#bindings.set(key, { credential, at });
		if (this.#bindings.size > this.capacity) this.#bindings.delete(this.#bindings.keys().next().value!);
		this.#revision++;
	}

	bindingFor(sessionId: string, provider: string): string | undefined {
		const binding = this.#bindings.get(JSON.stringify([sessionId, provider]));
		return binding && this.now() - binding.at < TTL_MS ? binding.credential : undefined;
	}

	constructor(
		private readonly now: () => number = Date.now,
		private readonly capacity = CAPACITY,
	) {}

	#key(identity: ObservedRequestIdentity): string {
		return JSON.stringify([identity.model, identity.endpoint, identity.credential]);
	}

	#prune(): void {
		const cutoff = this.now() - TTL_MS;
		for (const [key, outcome] of this.#outcomes) {
			if (outcome.at <= cutoff) {
				this.#outcomes.delete(key);
				this.#revision++;
			}
		}
		for (const [key, binding] of this.#bindings) {
			if (binding.at <= cutoff) {
				this.#bindings.delete(key);
				this.#revision++;
			}
		}
	}

	settle(identity: ObservedRequestIdentity, outcome: Outcome): void {
		this.#prune();
		const key = this.#key(identity);
		const previous = this.#outcomes.get(key);
		if (
			outcome.order <= this.#evictedThrough ||
			outcome.at <= this.now() - TTL_MS ||
			(previous && previous.order >= outcome.order)
		)
			return;
		this.#outcomes.delete(key);
		this.#outcomes.set(key, outcome);
		if (this.#outcomes.size > this.capacity) {
			const oldest = this.#outcomes.entries().next().value;
			if (oldest) {
				this.#outcomes.delete(oldest[0]);
				this.#evictedThrough = Math.max(this.#evictedThrough, oldest[1].order);
			}
		}
		this.#revision++;
	}

	failedModels(): ReadonlySet<string> {
		const models = new Set<string>();
		for (const [key, outcome] of this.#outcomes) {
			if (outcome.reason) models.add((JSON.parse(key) as [string])[0]);
		}
		return models;
	}

	reasonForModel(
		model: Model,
		sessionId: string,
		eligible: { complete: boolean; identities: readonly (number | string)[] },
		externalIdentity?: string,
		storedIdentity?: (credentialId: number) => string | undefined,
	): string | undefined {
		this.#prune();
		// Header auth replaces the resolver's credential on the wire, so evidence
		// recorded under that credential says nothing about this route now.
		if (model.resolveHeaders || hasCredentialHeader(model.headers)) return;
		const route = observedRoute(model);
		const own = this.bindingFor(sessionId, model.provider);
		const ids = eligible.identities;
		if (!ids.length) {
			// Only a proven keyless route keeps evidence once every credential is gone.
			return own === "keyless"
				? displayReason(this.#outcomes.get(this.#key({ ...route, credential: own }))?.reason)
				: undefined;
		}
		if (ids.length === 1 && typeof ids[0] === "string") {
			if (!own || own.startsWith("stored:") || own === "keyless") return;
			if ((ids[0] === "runtime" || ids[0] === "config") && own !== externalIdentity) return;
			if (ids[0] === "env") {
				const key = getEnvApiKey(model.provider);
				if (!key || own !== apiKeyAccountKey({ key })) return;
			}
			return displayReason(this.#outcomes.get(this.#key({ ...route, credential: own }))?.reason);
		}
		if (!eligible.complete) return;
		let latest: Outcome | undefined;
		for (const id of ids) {
			if (typeof id !== "number") return;
			const credential = storedIdentity?.(id);
			if (!credential) return;
			const outcome = this.#outcomes.get(this.#key({ ...route, credential }));
			if (!outcome?.reason) return;
			if (!latest || outcome.order > latest.order) latest = outcome;
		}
		return displayReason(latest?.reason);
	}

	reasonFor(identity: ObservedRequestIdentity): string | undefined {
		this.#prune();
		return displayReason(this.#outcomes.get(this.#key(identity))?.reason);
	}
}

const CREDENTIAL_HEADER = /^(?:authorization|proxy-authorization|api-key|x-api-key|x-goog-api-key|cookie)$/i;

function hasCredentialHeader(headers: Record<string, string> | undefined): boolean {
	return headers !== undefined && Object.keys(headers).some(name => CREDENTIAL_HEADER.test(name));
}

/** Provider text is scrubbed before compaction; callers remove exact credential echoes first. */
export function compactObservedError(message: string | undefined, status: number | undefined): string {
	const scrubbed = stripVTControlCharacters(message ?? "")
		.replace(SENSITIVE_TOKEN_RE, "[redacted]")
		.replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [redacted]")
		.replace(/\b((?:proxy-)?authorization|(?:set-)?cookie)["']?\s*[:=][^\r\n}]*/gi, "$1=[redacted]")
		.replace(
			/\b(api[-_ ]?key|access[-_ ]?token|secret|password)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
			"$1=[redacted]",
		)
		.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
		.replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>]*/gi, "$1?[redacted]")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!scrubbed) return "";
	const compact = scrubbed.length > 72 ? `${scrubbed.slice(0, 71)}…` : scrubbed;
	return status === undefined || compact === String(status) || compact.startsWith(`${status} `)
		? compact
		: `${compact} (${status})`;
}
