/**
 * Recent scoped-client refusals, for the admin page.
 *
 * A bounded in-memory ring: the gateway records every refusal it answers a
 * scoped client (an unknown or ungranted model, a spent budget, a
 * gateway-wide route) and the owner reads the most recent ones back with the
 * exact reason. Nothing is persisted; a restart starts an empty log.
 */
import type { Api, Model } from "../types";
import type { ModelResolveOptions, ModelResolver } from "./dispatch";

/** One refusal the gateway answered a scoped client. */
export interface AuthGatewayRefusal {
	/** Epoch ms the refusal was answered. */
	at: number;
	/** The scoped client's name. */
	client: string;
	/** Verified catalog id, if available. Never the model string from the request. */
	model?: string;
	/** Route path, or `<unrouted>` for a path that may carry secrets. */
	route: string;
	status: number;
	type: string;
	/** Why the request was refused; may say more than the client was told. */
	message: string;
}

/** Refusals the ring keeps by default. */
const DEFAULT_CAPACITY = 200;
/** Longest catalog id the log keeps verbatim. */
const MODEL_ID_LIMIT = 200;

/** Bounded log of the most recent scoped-client refusals. */
export class AuthGatewayRefusalLog {
	readonly #capacity: number;
	readonly #now: () => number;
	readonly #ring: AuthGatewayRefusal[] = [];
	/** Index the next record overwrites once the ring is full. */
	#next = 0;

	constructor(options: { capacity?: number; now?: () => number } = {}) {
		this.#capacity = Math.max(1, Math.floor(options.capacity ?? DEFAULT_CAPACITY));
		this.#now = options.now ?? Date.now;
	}

	/** Record one refusal, dropping the oldest once the ring is full. */
	record(refusal: Omit<AuthGatewayRefusal, "at">): void {
		const entry: AuthGatewayRefusal = { at: this.#now(), ...refusal };
		if (entry.model !== undefined && entry.model.length > MODEL_ID_LIMIT) {
			entry.model = `${entry.model.slice(0, MODEL_ID_LIMIT)}…`;
		}
		if (this.#ring.length < this.#capacity) {
			this.#ring.push(entry);
			return;
		}
		this.#ring[this.#next] = entry;
		this.#next = (this.#next + 1) % this.#capacity;
	}

	/** The recorded refusals, newest first. */
	recent(): AuthGatewayRefusal[] {
		const ordered = [...this.#ring.slice(this.#next), ...this.#ring.slice(0, this.#next)];
		return ordered.reverse().map(entry => ({ ...entry }));
	}
}

/**
 * Wrap a scoped client's model resolver so a model it cannot use is logged:
 * as ungranted when `unscoped` (the gateway's own resolver) would serve it,
 * as unknown otherwise. The client is still told only `Unknown model`.
 */
export function recordModelRefusals(
	scoped: ModelResolver,
	unscoped: ModelResolver,
	isListed: (model: Model<Api>) => boolean,
	record: (model: string | undefined, message: string) => void,
): ModelResolver {
	return (id: string, options?: ModelResolveOptions): Model<Api> | undefined => {
		const model = scoped(id, options);
		if (model) return model;
		const served = unscoped(id, options);
		const known = served && isListed(served) ? `${served.provider}/${served.id}` : undefined;
		record(
			known,
			known ? `Unknown model: ${known} (${known} is served but not granted to this key)` : "Unknown model",
		);
		return undefined;
	};
}
