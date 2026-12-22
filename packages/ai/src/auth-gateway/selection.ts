import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import {
	NO_AUTH_SENTINEL,
	providerCredentialBinding,
	providerCredentialBindingScope,
	type ResolvedApiKey,
} from "../auth-retry";
import type { GatewayPoolDecision, GatewayPoolOptions, GatewayResetPlan } from "../auth/rank";
import type { StoredAuthCredential } from "../auth/types";
import type { Api, Model } from "../types";
import { hashAuthGatewayToken } from "./clients";
import type { AuthGatewayDrainForecast } from "./drain";

/** The host owns consent and the account-scoped executor. No request can supply either. */
export interface AuthGatewaySelectionPolicy {
	planReset?: (
		model: Model<Api>,
		...args: Parameters<NonNullable<GatewayPoolOptions["planReset"]>>
	) => GatewayResetPlan | undefined;
	redeemReset?: (
		model: Model<Api>,
		row: StoredAuthCredential,
		plan: GatewayResetPlan,
		signal: AbortSignal,
	) => Promise<"redeemed" | "not_redeemed">;
}

export interface AuthGatewaySelection extends GatewayPoolDecision {
	forecasts: {
		credentialId: number;
		limitId: string;
		observedAt: number | null;
		forecast: AuthGatewayDrainForecast;
	}[];
	resetAttempt?: { credentialId: number; outcome: "redeemed" | "not_redeemed" };
}

export interface AuthGatewaySelectionAttempt {
	number: number;
	at: number;
	/** Null if authentication could not be verified or the owner detail was too large. */
	selection: AuthGatewaySelection | null;
	detailOmitted?: true;
}

export interface AuthGatewaySelectionReceipt {
	requestId: string;
	model: string;
	outcome: "pending" | "succeeded" | "refused" | "error" | "aborted";
	attempts: AuthGatewaySelectionAttempt[];
	resetAttempt?: AuthGatewaySelection["resetAttempt"];
}

interface OwnerReceipt {
	owner: AuthGatewaySelectionReceipt;
	ownerJson: string;
}

interface MemberReceipt {
	model: string;
	capacityClass: number | null;
	outcome: AuthGatewaySelectionReceipt["outcome"];
	reason: string;
}

const MAX_ATTEMPTS = 16;
const MAX_DECISION_BYTES = 32 * 1024;

/** Recent, bounded owner attempt history; a member projection never reads an account comparison. */
export class AuthGatewaySelectionHistory {
	readonly #owners = new LRUCache<string, OwnerReceipt>({
		max: 512,
		maxSize: 4 * 1024 * 1024,
		sizeCalculation: entry => 2 * Buffer.byteLength(entry.ownerJson) + 256,
	});
	// Owner detail must not affect creation or eviction of a member receipt.
	readonly #members = new LRUCache<string, { memberId: string; receipt: MemberReceipt }>({
		max: 512,
		maxSize: 512 * 1024,
		sizeCalculation: ({ memberId, receipt }) => 2 * (memberId.length + receipt.model.length) + 256,
	});

	update(id: string, model: string, apply: (receipt: AuthGatewaySelectionReceipt) => void, create = true): void {
		const previous = this.#owners.peek(id);
		if (!previous && !create) return;
		const owner = previous?.owner ?? { requestId: id, model, outcome: "pending", attempts: [] };
		apply(owner);
		this.#owners.set(id, { owner, ownerJson: JSON.stringify(owner) });
	}

	forOwner(id: string): string | undefined {
		return this.#owners.get(id)?.ownerJson;
	}

	memberAttempt(id: string, memberId: string, model: string, capacityClass: number | null, attributed: boolean): void {
		this.#members.set(id, {
			memberId,
			receipt: {
				model,
				capacityClass,
				outcome: this.#members.peek(id)?.receipt.outcome ?? "pending",
				reason: attributed ? "Request routed to an account" : "No account could be attributed",
			},
		});
	}

	finishMember(id: string, outcome: MemberReceipt["outcome"]): void {
		const entry = this.#members.peek(id);
		if (entry) entry.receipt.outcome = outcome;
	}

	forMember(id: string, memberId: string): MemberReceipt | undefined {
		const entry = this.#members.peek(id);
		return entry?.memberId === memberId ? entry.receipt : undefined;
	}
}

interface StagedDecision {
	readonly bearerHash: string;
	readonly accountId: string | undefined;
	readonly orgId: string | undefined;
	readonly credentialId: number | undefined;
	readonly capacityClass: number | null;
	readonly detail: AuthGatewaySelection | null;
}

/** Local to one admitted request. Selection is staged, not recorded, until a concrete transport send. */
export class AuthGatewayRequestSelection {
	readonly #staged = new WeakMap<object, StagedDecision>();
	#hasStaged = false;

	constructor(
		readonly history: AuthGatewaySelectionHistory,
		readonly id: string,
		readonly memberId: string | null,
	) {}

	stage<T extends ResolvedApiKey>(resolved: T, decision: AuthGatewaySelection, accountId?: string): T {
		return this.#bind(
			resolved,
			{
				credentialId: decision.selected?.credentialId,
				capacityClass: decision.selected?.capacityClass ?? null,
				detail: Buffer.byteLength(JSON.stringify(decision)) <= MAX_DECISION_BYTES ? decision : null,
			},
			accountId,
		);
	}

	inherit<T extends ResolvedApiKey>(next: T, source?: ResolvedApiKey): T {
		const binding =
			source === undefined ? providerCredentialBindingScope.getStore() : source[providerCredentialBinding];
		const previous = binding && this.#staged.get(binding);
		return previous && previous.credentialId === next.credentialId
			? this.#bind(next, previous, next.oauthIdentity?.accountId ?? previous.accountId)
			: next;
	}

	#bind<T extends ResolvedApiKey>(
		resolved: T,
		{ credentialId, capacityClass, detail }: Pick<StagedDecision, "credentialId" | "capacityClass" | "detail">,
		accountId = resolved.oauthIdentity?.accountId,
	): T {
		const binding = {};
		this.#staged.set(binding, {
			bearerHash: hashAuthGatewayToken(resolved.oauthAccess ?? resolved.apiKey),
			accountId,
			orgId: resolved.oauthIdentity?.orgId,
			credentialId,
			capacityClass,
			detail,
		});
		this.#hasStaged = true;
		return { ...resolved, [providerCredentialBinding]: binding };
	}

	#accepted(): StagedDecision | undefined {
		const binding = providerCredentialBindingScope.getStore();
		return binding && this.#staged.get(binding);
	}

	attempt(number: number, wire: RequestInit["headers"], listedModel: string | undefined): void {
		if (!this.#hasStaged) return;
		const model = listedModel ?? "unlisted";
		const accepted = this.#accepted();
		const selected = accepted && wire && this.#matches(wire, accepted) ? accepted : undefined;
		if (this.memberId !== null)
			this.history.memberAttempt(
				this.id,
				this.memberId,
				model,
				selected?.capacityClass ?? null,
				selected?.credentialId !== undefined,
			);
		const selection = selected?.detail ? { ...selected.detail, model } : null;
		this.history.update(this.id, model, receipt => {
			// Retain the first actual attempt and the most recent tail, including on concurrent sends.
			if (receipt.attempts.length === MAX_ATTEMPTS) receipt.attempts.splice(1, 1);
			receipt.attempts.push(
				selected?.detail === null
					? { number, at: Date.now(), selection, detailOmitted: true }
					: { number, at: Date.now(), selection },
			);
		});
	}

	reset(attempt: NonNullable<AuthGatewaySelection["resetAttempt"]>, listedModel: string | undefined): void {
		this.history.update(this.id, listedModel ?? "unlisted", receipt => {
			receipt.resetAttempt = attempt;
		});
	}

	finish(outcome: AuthGatewaySelectionReceipt["outcome"], listedModel: string | undefined): void {
		if (this.memberId !== null) this.history.finishMember(this.id, outcome);
		this.history.update(
			this.id,
			listedModel ?? "unlisted",
			receipt => {
				receipt.outcome = outcome;
			},
			false,
		);
	}

	#matches(wire: NonNullable<RequestInit["headers"]>, staged: StagedDecision): boolean {
		const headers = new Headers(wire);
		if (
			headers.has("cookie") ||
			headers.has("proxy-authorization") ||
			headers.has("anthropic-user-profile-id") ||
			headers.has("openai-organization") ||
			headers.has("openai-project")
		)
			return false;
		const keys = ["x-api-key", "api-key", "x-goog-api-key"].flatMap(name => headers.get(name) ?? []);
		const authorization = headers.get("authorization");
		if (keys.length > 1 || (keys.length && authorization !== null)) return false;
		const material =
			authorization === null ? (keys[0] ?? NO_AUTH_SENTINEL) : /^Bearer ([^\s,]+)$/i.exec(authorization)?.[1];
		if (!material || material.includes(",") || hashAuthGatewayToken(material) !== staged.bearerHash) return false;
		const accountId = headers.get("chatgpt-account-id");
		const orgId = headers.get("anthropic-organization-id");
		return (accountId === null || accountId === staged.accountId) && (orgId === null || orgId === staged.orgId);
	}
}
