/**
 * Short model slugs (`display.shortModelSlugs`): a model shows as its id without the
 * provider and without the prefix every chat model of that provider shares. The prefix
 * comes from the provider's catalogue at runtime; no model name appears here.
 */
import { signal } from "@oh-my-pi/pi-tui/reactive";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";

/** Longest prefix shared by every chat-model id of `provider`; empty when there is none. */
export type ModelIdPrefixSource = (provider: string) => string;

const SEPARATORS = "-/.:_";

/**
 * Longest prefix shared by every id, cut back to its last separator so no word is split.
 * Empty for fewer than two ids. An id that is itself the shared prefix keeps its last word.
 */
export function commonModelIdPrefix(ids: readonly string[]): string {
	const first = ids[0];
	if (first === undefined || ids.length < 2) return "";
	let length = first.length;
	let shortest = length;
	for (let i = 1; i < ids.length && length > 0; i++) {
		const id = ids[i]!;
		shortest = Math.min(shortest, id.length);
		length = Math.min(length, id.length);
		let shared = 0;
		while (shared < length && id.charCodeAt(shared) === first.charCodeAt(shared)) shared++;
		length = shared;
	}
	if (length > 0 && length === shortest) length--;
	while (length > 0 && !SEPARATORS.includes(first[length - 1]!)) length--;
	return first.slice(0, length);
}

/** {@link commonModelIdPrefix} of one provider's catalogue; image, speech and other non-chat rows do not count. */
export function chatModelIdPrefix(models: readonly Pick<Model, "id" | "kind">[]): string {
	return commonModelIdPrefix(models.filter(model => modelKind(model) === "chat").map(model => model.id));
}

/**
 * Short text for the selectors of one list, keyed by selector. A selector is `provider/id`
 * with any `@upstream` or `:level` suffix, which is kept; one without a provider is unchanged.
 * Selectors of different providers that would read the same keep their provider, and show in
 * full if they still read the same, so each row names one model.
 */
export function shortModelSlugs(
	selectors: Iterable<string | undefined>,
	prefixOf: ModelIdPrefixSource,
): Map<string, string> {
	const short = new Map<string, string>();
	// Per selector with a provider: the provider, then the provider-qualified text.
	const rows = new Map<string, [provider: string, qualified: string]>();
	for (const selector of selectors) {
		if (!selector || short.has(selector)) continue;
		const slash = selector.indexOf("/");
		if (slash <= 0) {
			short.set(selector, selector);
			continue;
		}
		const provider = selector.slice(0, slash);
		const id = selector.slice(slash + 1);
		const prefix = prefixOf(provider);
		const text = prefix && id.length > prefix.length && id.startsWith(prefix) ? id.slice(prefix.length) : id;
		short.set(selector, text);
		rows.set(selector, [provider, `${provider}/${text}`]);
	}
	// Each round lengthens every clashing row one step (short, qualified, full selector); full selectors are distinct.
	for (let changed = true; changed;) {
		changed = false;
		// Text → its one provider, or `null` once a second provider shows the same text.
		const owners = new Map<string, string | null>();
		for (const [selector, [provider]] of rows) {
			const text = short.get(selector)!;
			const owner = owners.get(text);
			if (owner === undefined) owners.set(text, provider);
			else if (owner !== provider) owners.set(text, null);
		}
		for (const [selector, [, qualified]] of rows) {
			const text = short.get(selector)!;
			if (owners.get(text) !== null || text === selector) continue;
			short.set(selector, text === qualified ? selector : qualified);
			changed = true;
		}
	}
	return short;
}

const enabled = signal(false);
let prefixSource: ModelIdPrefixSource | undefined;
/** The prefix shortened rows last read per provider, so {@link shortModelSlugsRevision} notices a catalogue change. */
const readPrefixes = new Map<string, string>();
let revision = 0;

/** Set whether rows that show a model slug shorten it. */
export function setShortModelSlugsEnabled(value: boolean): void {
	if (enabled.peek() !== value) revision++;
	enabled.set(value);
}

/** Install the catalogue lookup shortened rows read; `undefined` removes it. */
export function setModelIdPrefixSource(source: ModelIdPrefixSource | undefined): void {
	if (prefixSource !== source) revision++;
	prefixSource = source;
	readPrefixes.clear();
}

/** The installed source's prefix for `provider`, counting a change since the last read as a new revision. */
function readPrefix(source: ModelIdPrefixSource, provider: string): string {
	const prefix = source(provider);
	const last = readPrefixes.get(provider);
	if (last !== prefix) {
		readPrefixes.set(provider, prefix);
		// A provider read for the first time has no row drawn from it yet.
		if (last !== undefined) revision++;
	}
	return prefix;
}

/**
 * A number that changes whenever a shortened row could read differently: the setting, the
 * source, or the prefix of a provider some row was drawn from. Memoized renders key on it.
 */
export function shortModelSlugsRevision(): number {
	if (enabled() && prefixSource) {
		for (const provider of readPrefixes.keys()) readPrefix(prefixSource, provider);
	}
	return revision;
}

/** `selector`'s text in one list's {@link shortModelSlugs}; the selector itself while that list is not shortened. */
export function shortModelSlugOf(
	short: ReadonlyMap<string, string> | undefined,
	selector: string | undefined,
): string | undefined {
	return (selector !== undefined ? short?.get(selector) : undefined) ?? selector;
}

/** {@link shortModelSlugs} for one list of rows; `undefined` while short slugs are off, so rows keep today's text. */
export function activeShortModelSlugs(selectors: Iterable<string | undefined>): Map<string, string> | undefined {
	const source = prefixSource;
	return enabled() && source ? shortModelSlugs(selectors, provider => readPrefix(source, provider)) : undefined;
}
