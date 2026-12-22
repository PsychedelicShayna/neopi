/**
 * Scoped auth-gateway clients.
 *
 * A holder of the gateway token may call every served model, and recovery may
 * serve it from any broker credential. A scoped client authenticates with its
 * own bearer, configured only as a SHA-256 digest, and is limited to:
 *
 * - `models`: the served models it may call, as exact `provider/id` grants or
 *   `provider/*`. Absent allows every served model; `[]` allows none. A route
 *   that names no model (`/v1/spotlight`) needs the whole provider: `models`
 *   absent or granting `provider/*`.
 * - `accounts`: per provider, the broker OAuth accounts (identity keys, as in
 *   account pools) its requests may use. A listed provider never falls back to
 *   a sibling account or an API key; an empty list allows no account. When
 *   present, it is also a provider allow-list: a provider it omits is refused,
 *   so a binding can never be bypassed through another provider's accounts.
 * - `spend`: `{ period, limitUsd?, inputLimitUsd?, outputLimitUsd? }`, a cap
 *   on the client's spend in US dollars within a UTC calendar window (`day`,
 *   `week` from Monday 00:00, `month`) or for good (`total`): on the total,
 *   the input side (input and cache tokens), the output side, or any of them
 *   at once. Absent means uncapped. A capped client may only call models with
 *   catalog prices, since an unpriced model's spend could not be counted. The
 *   cap is part of the client's version like its grants, so a reload that
 *   changes it admits a new version; spend itself is accounted per client name.
 *
 * Chat routes drop a client's attribution, billing and transport options,
 * upstream headers included (the `gateway` tier in `caller-options.ts`). The
 * unscoped gateway token keeps them.
 *
 * Account binding reuses `AuthStorage.sessions.restrict`. Each admitted
 * version of a client (its token, models and accounts) resolves a bound
 * provider's credentials under a session id of its own, restricted before the
 * token is admitted. A reload that changes any of them admits a new version
 * under a new session; requests the old version admitted keep resolving under
 * the old restriction until they finish, and only then is it lifted. A
 * version's requests share that session's account pin.
 */
import { getEffectiveTokenCost, getModelPricingStatus, hasSpeechUnitCost } from "@oh-my-pi/pi-catalog/models";
import { isRecord } from "@oh-my-pi/pi-utils";
import { resolveCredentialIdentityKey } from "../auth/sqlite-credential-store";
import {
	oauthAccountKey,
	type SessionRestrictionLease,
	type SessionsApi,
	type StoredAuthCredential,
} from "../auth/types";
import type { GatewayErrorClassification } from "../error/gateway";
import type { Api, Model } from "../types";

/**
 * A money cap on one scoped client: within `period`, spend may not pass any
 * limit it sets. At least one limit is set; each is finite and greater than zero.
 */
export interface AuthGatewaySpendCap {
	/** UTC calendar window the spend resets on; `total` never resets. */
	period: "day" | "week" | "month" | "total";
	/** Limit on input and output spend together, in US dollars. */
	limitUsd?: number;
	/** Limit on input spend (input, cache-read and cache-write tokens), in US dollars. */
	inputLimitUsd?: number;
	/** Limit on output spend, in US dollars. */
	outputLimitUsd?: number;
}

/** One scoped client. */
export interface AuthGatewayClient {
	/** Operator-chosen name, logged with the client's requests. */
	name: string;
	/** Hex SHA-256 digest of the client's bearer token. */
	tokenSha256: string;
	/** `provider/id` or `provider/*` grants; absent allows every served model, `[]` none. */
	models?: readonly string[];
	/** Provider id → OAuth identity keys the client's requests to that provider may use. */
	accounts?: Readonly<Record<string, readonly string[]>>;
	/** Money cap on the client's estimated spend; absent means uncapped. */
	spend?: AuthGatewaySpendCap;
}

/** An admitted scoped client, as the gateway's routes see it. */
export interface AuthGatewayClientScope {
	readonly name: string;
	/** Private accounting identity, bound to the verified bearer generation and key name. */
	readonly memberId: string;
	/** Configured selectors; account restrictions can narrow the resulting catalog further. */
	readonly modelGrants: readonly string[] | null;
	/** False when the client may call every served model. */
	readonly limitsModels: boolean;
	/** The client's money cap, if any; enforced by the spend ledger keyed on `name`. */
	readonly spend?: AuthGatewaySpendCap;
	/** Whether the client may call `model`. */
	allows(model: Model<Api>, listCredentials?: (provider: string) => readonly StoredAuthCredential[]): boolean;
	/** Whether an already-pinned credential still satisfies the current account grant. */
	allowsCredential(provider: string, row: StoredAuthCredential | undefined): boolean;
	/**
	 * The 403 a capped client gets for a model without an enforceable USD rate;
	 * `undefined` for a priced or explicitly free model, or an uncapped key.
	 */
	unpricedRefusal(model: Model<Api>): GatewayErrorClassification | undefined;
	/**
	 * Whether the client may use `provider` through a route that names no model:
	 * every model of the provider is granted (`models` absent or `provider/*`)
	 * and, when `accounts` is given, the provider is bound.
	 */
	allowsProvider(provider: string): boolean;
	/**
	 * Session id the client's credential lookups for `provider` resolve under:
	 * its own restricted session when `accounts` lists the provider, otherwise
	 * the request's `sessionId`. Throws for a provider `accounts` omits, and for
	 * a bound provider once the restriction is lifted, so a lookup can never
	 * resolve unrestricted on the client's behalf.
	 */
	credentialSessionId(provider: string, sessionId: string): string;
	/**
	 * Hold the client's account restriction while a request uses it; call the
	 * returned release once the request can no longer resolve a credential. A
	 * reload that retires the client lifts the restriction only after every
	 * hold is released. Take the first hold in the same tick as
	 * `authenticate`, before a reload can retire the client.
	 */
	retain(): () => void;
}

const CLIENT_FIELDS: Record<string, true> = { tokenSha256: true, models: true, accounts: true, spend: true };
/** A cap's limit fields, in the order a clients file writes them. */
const SPEND_LIMIT_FIELDS = [
	"limitUsd",
	"inputLimitUsd",
	"outputLimitUsd",
] as const satisfies readonly (keyof AuthGatewaySpendCap)[];
const SPEND_FIELDS: Record<string, true> = { period: true, limitUsd: true, inputLimitUsd: true, outputLimitUsd: true };
/** Every `AuthGatewaySpendCap.period`, in the order help text lists them. */
export const AUTH_GATEWAY_SPEND_PERIODS: readonly AuthGatewaySpendCap["period"][] = ["day", "week", "month", "total"];
const SHA256_HEX = /^[0-9a-f]{64}$/i;
// C0 controls and DEL: a name is logged verbatim.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

function invalid(where: string, problem: string): Error {
	return new Error(`Invalid auth-gateway clients: ${where}: ${problem}`);
}

/** Whether `value` names an `AuthGatewaySpendCap.period`. */
export function isAuthGatewaySpendPeriod(value: unknown): value is AuthGatewaySpendCap["period"] {
	return AUTH_GATEWAY_SPEND_PERIODS.some(period => period === value);
}

/**
 * Validate a client's `spend` and copy it to exactly its fields, period first
 * and limits in a fixed order. An unknown sub-field is refused like an unknown
 * entry field: a misspelled `limitUsd` would otherwise leave the client
 * uncapped. So is a cap without any limit.
 */
function validateSpendCap(name: string, spend: unknown): AuthGatewaySpendCap {
	if (!isRecord(spend))
		throw invalid(`${name}.spend`, "expected an object with period and limitUsd, inputLimitUsd or outputLimitUsd");
	for (const field of Object.keys(spend)) {
		if (!Object.hasOwn(SPEND_FIELDS, field)) throw invalid(`${name}.spend`, `unknown field "${field}"`);
	}
	const { period } = spend;
	if (!isAuthGatewaySpendPeriod(period)) {
		throw invalid(`${name}.spend.period`, `expected one of ${AUTH_GATEWAY_SPEND_PERIODS.join(", ")}`);
	}
	const cap: AuthGatewaySpendCap = { period };
	for (const field of SPEND_LIMIT_FIELDS) {
		const limit = spend[field];
		if (limit === undefined) continue;
		if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
			throw invalid(`${name}.spend.${field}`, "expected a finite number of US dollars greater than zero");
		}
		cap[field] = limit;
	}
	if (SPEND_LIMIT_FIELDS.every(field => cap[field] === undefined)) {
		throw invalid(`${name}.spend`, "expected at least one of limitUsd, inputLimitUsd or outputLimitUsd");
	}
	return cap;
}

export type AuthGatewayPriceDisposition = "priced" | "free" | "unknown";

/** Dollar-cap semantics, not subscription entitlements or a provider bill. */
export function authGatewayPriceDisposition(model: Model<Api>): AuthGatewayPriceDisposition {
	const { input, output, cacheRead, cacheWrite } = getEffectiveTokenCost(model.cost);
	const rates = [input, output, cacheRead, cacheWrite];
	if (rates.some(rate => !Number.isFinite(rate) || rate < 0)) return "unknown";
	if (rates.some(rate => rate > 0)) return "priced";
	if (hasSpeechUnitCost(model.cost)) return "priced";
	return getModelPricingStatus(model) === "free" ? "free" : "unknown";
}

/** Whether the catalog gives this model a positive dollar rate. */
export function isAuthGatewayPricedModel(model: Model<Api>): boolean {
	return authGatewayPriceDisposition(model) === "priced";
}

/**
 * Parse a clients file: a JSON object mapping each client name to
 * `{ tokenSha256, models?, accounts?, spend? }`. Any malformed entry or unknown
 * field rejects the whole file, since a misspelled `models` would otherwise
 * allow every model. Errors name the offending field, never its value.
 */
export function parseAuthGatewayClients(text: string): AuthGatewayClient[] {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error("Invalid auth-gateway clients: not valid JSON");
	}
	if (!isRecord(value)) {
		throw new Error("Invalid auth-gateway clients: expected an object mapping each client name to its entry");
	}
	const clients: AuthGatewayClient[] = [];
	for (const [name, entry] of Object.entries(value)) {
		if (!isRecord(entry)) throw invalid(name, "expected an object");
		for (const field of Object.keys(entry)) {
			if (!Object.hasOwn(CLIENT_FIELDS, field)) throw invalid(name, `unknown field "${field}"`);
		}
		const { tokenSha256, models, accounts, spend } = entry;
		if (typeof tokenSha256 !== "string") throw invalid(`${name}.tokenSha256`, "expected a hex SHA-256 digest");
		const client: AuthGatewayClient = { name, tokenSha256 };
		if (models !== undefined) {
			if (!Array.isArray(models) || !models.every((grant): grant is string => typeof grant === "string")) {
				throw invalid(`${name}.models`, 'expected a list of "provider/id" or "provider/*" grants');
			}
			client.models = models;
		}
		if (accounts !== undefined) {
			if (!isRecord(accounts))
				throw invalid(`${name}.accounts`, "expected an object mapping provider to identity keys");
			// Null prototype: a provider named `__proto__` stays an own entry.
			const pools: Record<string, readonly string[]> = Object.create(null);
			for (const [provider, keys] of Object.entries(accounts)) {
				if (!Array.isArray(keys) || !keys.every((key): key is string => typeof key === "string")) {
					throw invalid(`${name}.accounts.${provider}`, "expected a list of OAuth identity keys");
				}
				pools[provider] = keys;
			}
			client.accounts = pools;
		}
		if (spend !== undefined) client.spend = validateSpendCap(name, spend);
		clients.push(client);
	}
	// Validate every entry here too, so a bad file fails where it is read.
	compileClients(clients);
	return clients;
}

/**
 * Render `clients` as a clients file `parseAuthGatewayClients` reads back to
 * the same entries: tab-indented JSON, one key per client in the given order,
 * fields in a fixed order, ending in a newline. Validates the table first, so
 * text it returns is never a file `serve` would reject.
 */
export function serializeAuthGatewayClients(clients: readonly AuthGatewayClient[]): string {
	compileClients(clients);
	// Null prototype: a client named `__proto__` stays an own key.
	const file: Record<string, Omit<AuthGatewayClient, "name">> = Object.create(null);
	for (const client of clients) {
		const entry: Omit<AuthGatewayClient, "name"> = { tokenSha256: client.tokenSha256 };
		if (client.models !== undefined) entry.models = client.models;
		if (client.accounts !== undefined) entry.accounts = client.accounts;
		if (client.spend !== undefined) entry.spend = validateSpendCap(client.name, client.spend);
		file[client.name] = entry;
	}
	return `${JSON.stringify(file, null, "\t")}\n`;
}

/** Hex SHA-256 digest of a bearer token, as `tokenSha256` records it. */
export function hashAuthGatewayToken(token: string): string {
	return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

type RestrictionSessions = Pick<SessionsApi, "restrict" | "unrestrict">;

/** A validated client: its model grants compiled, its accounts restricted while it is admitted or still serving. */
class ClientScope implements AuthGatewayClientScope {
	readonly name: string;
	readonly tokenSha256: string;
	readonly memberId: string;
	readonly modelGrants: readonly string[] | null;
	readonly limitsModels: boolean;
	readonly spend: AuthGatewaySpendCap | undefined;
	/** Equal for the same entry read again, so a reload that leaves it unchanged keeps the scope and its pin. */
	readonly policy: string;
	/** Exact `provider/id` grants. */
	readonly #models = new Set<string>();
	/** Providers granted with `provider/*`. */
	readonly #providers = new Set<string>();
	readonly #accounts = new Map<string, ReadonlySet<string>>();
	/** Whether `models` was given; absent allows every served model `accounts` permits. */
	readonly #grantsModels: boolean;
	/** Whether `accounts` was given, which makes it a provider allow-list too. */
	readonly #bindsAccounts: boolean;
	readonly #sessionId = crypto.randomUUID();
	#leases: Array<[provider: string, lease: SessionRestrictionLease]> = [];
	#sessions: RestrictionSessions | undefined;
	#holds = 0;
	#retired = false;
	#released = false;

	constructor(client: AuthGatewayClient) {
		const { name } = client;
		if (typeof name !== "string" || name.length === 0 || CONTROL_CHARACTER.test(name)) {
			throw new Error("Invalid auth-gateway clients: a client name must be non-empty text");
		}
		if (!SHA256_HEX.test(client.tokenSha256)) throw invalid(`${name}.tokenSha256`, "expected 64 hex digits");
		this.name = name;
		this.tokenSha256 = client.tokenSha256.toLowerCase();
		this.memberId = hashAuthGatewayToken(`neopi-proxy-member\0${name}\0${this.tokenSha256}`);
		this.modelGrants = client.models === undefined ? null : [...client.models];
		// Validated here too, so `AuthGatewayClientTable.set` refuses a bad programmatic cap.
		this.spend = client.spend === undefined ? undefined : validateSpendCap(name, client.spend);
		this.#grantsModels = client.models !== undefined;
		this.#bindsAccounts = client.accounts !== undefined;
		this.limitsModels = this.#grantsModels || this.#bindsAccounts;
		for (const grant of client.models ?? []) {
			const slash = grant.indexOf("/");
			const provider = grant.slice(0, slash);
			const id = grant.slice(slash + 1);
			if (
				slash <= 0 ||
				id.length === 0 ||
				provider.trim() !== provider ||
				id.trim() !== id ||
				(id.includes("*") && id !== "*")
			) {
				throw invalid(`${name}.models`, 'each grant must be "provider/id" or "provider/*"');
			}
			if (id === "*") this.#providers.add(provider);
			else this.#models.add(grant);
		}
		for (const [provider, keys] of Object.entries(client.accounts ?? {})) {
			// A provider id that matches no request would leave that provider unbound, so it must be exact.
			if (provider.length === 0 || provider.trim() !== provider) {
				throw invalid(`${name}.accounts`, "a provider id must be non-empty with no surrounding whitespace");
			}
			if (!keys.every(key => key.length > 0 && key.trim() === key)) {
				throw invalid(`${name}.accounts`, 'expected identity keys such as "email:you@example.com|org:<org-id>"');
			}
			this.#accounts.set(provider, new Set(keys));
		}
		if (this.#bindsAccounts) {
			// A grant `accounts` cannot serve is a typo or a misunderstanding; refusing it at load beats a silent 404.
			const granted = [...this.#providers, ...Array.from(this.#models, grant => grant.slice(0, grant.indexOf("/")))];
			const unbound = granted.find(provider => !this.#accounts.has(provider));
			if (unbound !== undefined) {
				throw invalid(`${name}.models`, `grants provider "${unbound}", which "accounts" does not list`);
			}
		}
		this.policy = JSON.stringify([
			name,
			this.tokenSha256,
			client.models ?? null,
			client.accounts ?? null,
			this.spend ?? null,
		]);
	}

	allows(model: Model<Api>, listCredentials?: (provider: string) => readonly StoredAuthCredential[]): boolean {
		const accounts = this.#accounts.get(model.provider);
		if (this.#bindsAccounts && !accounts?.size) return false;
		if (
			this.#grantsModels &&
			!this.#providers.has(model.provider) &&
			!this.#models.has(`${model.provider}/${model.id}`)
		)
			return false;
		const { accountAccess } = model;
		if (!accounts || accountAccess === undefined) return true;
		// Model discovery keys and credential restriction keys are not the
		// same namespace (e.g. "abc" vs "account:abc"); join via actual rows.
		return (
			listCredentials?.(model.provider).some(({ credential, disabledCause }) => {
				if (disabledCause !== null || credential.type !== "oauth") return false;
				const account = oauthAccountKey(credential);
				if (account === undefined || !Object.hasOwn(accountAccess, account)) return false;
				const identity = resolveCredentialIdentityKey(model.provider, credential);
				return identity !== null && accounts.has(identity);
			}) ?? false
		);
	}

	allowsCredential(provider: string, row: StoredAuthCredential | undefined): boolean {
		if (!this.#bindsAccounts) return true;
		if (row?.provider !== provider || row.disabledCause !== null || row.credential.type !== "oauth") return false;
		const identity = resolveCredentialIdentityKey(provider, row.credential);
		return identity !== null && (this.#accounts.get(provider)?.has(identity) ?? false);
	}

	unpricedRefusal(model: Model<Api>): GatewayErrorClassification | undefined {
		if (this.spend === undefined || authGatewayPriceDisposition(model) !== "unknown") return undefined;
		return {
			status: 403,
			type: "permission_error",
			message: `Model ${model.provider}/${model.id} has no price data, so a key with a spend cap cannot use it`,
		};
	}

	allowsProvider(provider: string): boolean {
		if (this.#bindsAccounts && !this.#accounts.has(provider)) return false;
		return !this.#grantsModels || this.#providers.has(provider);
	}

	credentialSessionId(provider: string, sessionId: string): string {
		if (!this.#bindsAccounts) return sessionId;
		if (!this.#accounts.has(provider)) {
			throw new Error(`auth-gateway client ${this.name} is not bound to provider ${provider}`);
		}
		if (this.#released) throw new Error(`auth-gateway client ${this.name} was retired`);
		return this.#sessionId;
	}

	retain(): () => void {
		this.#holds++;
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#holds--;
			this.#releaseIfDone();
		};
	}

	/** Restrict this scope's session to its accounts. */
	restrict(sessions: RestrictionSessions): void {
		this.#sessions = sessions;
		for (const [provider, keys] of this.#accounts) {
			this.#leases.push([provider, sessions.restrict(provider, this.#sessionId, [...keys])]);
		}
	}

	/** No longer admitted: lift the restriction once the last request holding it is done. */
	retire(): void {
		this.#retired = true;
		this.#releaseIfDone();
	}

	#releaseIfDone(): void {
		if (!this.#retired || this.#holds > 0) return;
		this.#released = true;
		for (const [provider, lease] of this.#leases) this.#sessions?.unrestrict(provider, this.#sessionId, lease);
		this.#leases = [];
	}
}

/** Validate `clients` as one table and compile it, keyed by token digest. */
function compileClients(clients: readonly AuthGatewayClient[]): Map<string, ClientScope> {
	const compiled = new Map<string, ClientScope>();
	const names = new Set<string>();
	for (const client of clients) {
		const scope = new ClientScope(client);
		if (names.has(scope.name)) throw invalid(scope.name, "duplicate client name");
		if (compiled.has(scope.tokenSha256)) throw invalid(scope.name, "another client has the same tokenSha256");
		names.add(scope.name);
		compiled.set(scope.tokenSha256, scope);
	}
	return compiled;
}

/**
 * The scoped clients one gateway admits, looked up by the digest of the
 * presented bearer.
 */
export class AuthGatewayClientTable {
	readonly #sessions: RestrictionSessions;
	/** Digests of the gateway's own tokens, which no client may claim. */
	readonly #reserved: ReadonlySet<string>;
	#byDigest = new Map<string, ClientScope>();
	#closed = false;

	constructor(sessions: RestrictionSessions, gatewayTokens: Iterable<string>) {
		this.#sessions = sessions;
		this.#reserved = new Set(Array.from(gatewayTokens, hashAuthGatewayToken));
	}

	/**
	 * Replace the admitted clients. An invalid table throws and changes
	 * nothing. An unchanged client keeps its scope; a new or changed one is
	 * restricted before its token is admitted; the scopes left out are retired.
	 * Ignored once the table is closed.
	 */
	set(clients: readonly AuthGatewayClient[]): void {
		if (this.#closed) return;
		const next = compileClients(clients);
		for (const scope of next.values()) {
			if (this.#reserved.has(scope.tokenSha256)) {
				throw invalid(scope.name, "tokenSha256 is the gateway token's digest; give the client its own token");
			}
		}
		for (const [digest, scope] of next) {
			const current = this.#byDigest.get(digest);
			if (current?.policy === scope.policy) next.set(digest, current);
			else scope.restrict(this.#sessions);
		}
		const previous = this.#byDigest;
		this.#byDigest = next;
		for (const [digest, scope] of previous) {
			if (next.get(digest) !== scope) scope.retire();
		}
	}

	/** The client `token` authenticates, if any. */
	authenticate(token: string): AuthGatewayClientScope | undefined {
		return this.#byDigest.get(hashAuthGatewayToken(token));
	}

	/** The bearer generations currently admitted, never a caller-supplied identity. */
	memberIds(): ReadonlySet<string> {
		return new Set(Array.from(this.#byDigest.values(), scope => scope.memberId));
	}

	/** The admitted scopes, for safe owner projections of the current roster. */
	scopes(): Iterable<AuthGatewayClientScope> {
		return this.#byDigest.values();
	}

	/** The admitted client named `name`, if any. */
	byName(name: string): AuthGatewayClientScope | undefined {
		for (const scope of this.#byDigest.values()) {
			if (scope.name === name) return scope;
		}
		return undefined;
	}

	/** Admit no more clients and retire every scope. */
	close(): void {
		this.#closed = true;
		for (const scope of this.#byDigest.values()) scope.retire();
		this.#byDigest = new Map();
	}
}
