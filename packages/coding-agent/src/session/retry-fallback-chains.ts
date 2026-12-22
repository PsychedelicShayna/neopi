import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import { cfgFallbackEffortSelections, type EffortOrigin, type EffortSelection } from "../config/effort-policy";
import { cfgModelRoles } from "../config/model-settings";
import { formatModelSelectorValue, parseModelString } from "../config/model-selector";
import { formatModelString, formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { AUTO_THINKING, concreteThinkingLevel, resolveThinkingLevelForModel } from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import {
	resolveConfiguredModelPatterns,
	resolveModelRoleValue,
	resolveRoutedModelSelector,
	revisionSpellingKey,
} from "../config/model-resolver";
import { getRoleInfo, isKindRole } from "../config/model-roles";
import { compileSelectorRegex, isRegexSelectorPattern, matchesSelectorPattern } from "../config/selector-pattern";

import { cfgRetryFallbackChains, cfgRetryFallbackRevertPolicy, type RetrySettings } from "./settings";

/** Configured fallback chains keyed by role or model selector. */
export type RetryFallbackChains = Record<string, string[]>;

/** Policy controlling restoration of a fallback chain's primary model. */
export type RetryFallbackRevertPolicy = "never" | "cooldown-expiry";

/**
 * Parsed model selector used by retry fallback resolution. `thinkingLevel`
 * keeps the configured `auto` sentinel; `undefined` means the selector carried
 * no suffix, so the session's configured level applies.
 */
export interface RetryFallbackSelector {
	raw: string;
	provider: string;
	id: string;
	thinkingLevel: ConfiguredThinkingLevel | undefined;
}

/** Minimal model lookup needed by fallback-chain resolution. */
export interface RetryFallbackModelLookup {
	find(provider: string, id: string): Model | undefined;
	hasProvider(provider: string): boolean;
	getAll(kind: "all"): Model[];
}

/**
 * Inputs shared by startup (sdk) and runtime (turn-recovery) fallback-chain
 * resolution. `chains` is pre-expanded so callers can apply the default chain
 * to roles beyond the configured model roles (e.g. a subagent fallback role).
 */
export interface RetryFallbackResolutionContext {
	chains: RetryFallbackChains;
	getModelRole(role: string): string | undefined;
	modelLookup: RetryFallbackModelLookup;
}

/** Active retry fallback state retained until the primary can be restored. */
export interface ActiveRetryFallbackState {
	/** Chain key that produced this fallback: a model-role name or a model-selector key. */
	role: string;
	originalSelector: string;
	originalThinkingLevel: ConfiguredThinkingLevel | undefined;
	originalEffortOrigin?: EffortOrigin;
	originalAutoSelection?: EffortSelection;
	lastAppliedFallbackThinkingLevel: ConfiguredThinkingLevel | undefined;
	/** Origin applied by this fallback arm; guards against a later manual selection of the same level. */
	lastAppliedFallbackEffortOrigin?: EffortOrigin;
	/** Selection revision applied by the fallback; later deliberate choices take precedence even at the same level. */
	lastAppliedFallbackRevision?: number;
	/** A manual change since the first fallback must not be undone after subsequent fallback hops. */
	manualSelectionObserved?: boolean;
	manualThinkingLevel?: ConfiguredThinkingLevel;
	manualEffortOrigin?: EffortOrigin;
	manualAutoSelection?: EffortSelection;
	pinned: boolean;
	/**
	 * Set once a turn on the fallback target settles successfully. Until then the
	 * switch is only a routing decision — nothing has been produced by the new
	 * model, so no observer may report the run as having used it.
	 */
	served?: boolean;
}

/** Model a session's produced work is attributed to. */
export interface ServingModel {
	/** Full selector including routing and thinking level. */
	selector: string;
	/** Provider/id including routing, with no added thinking suffix. */
	modelIdentity?: string;
	/** Concrete thinking level captured with the attributed model. */
	thinkingLevel?: ThinkingLevel;
	/** Whether fallback routing, rather than the configured primary, owns it. */
	isFallback: boolean;
	/**
	 * Context window of the attributed model, carried verbatim from
	 * {@link Model.contextWindow} (`null` when the model declares none), so
	 * observers size context usage against the model that produced the turn
	 * instead of the one the run started on.
	 */
	contextWindow?: number | null;
	/**
	 * A model explicitly picked since (model selector, `/switch`, `agent://<id>/model`) that has
	 * not answered a turn yet. The fields above keep naming the model that served the last turn,
	 * so observers show the pick without crediting it with that model's work.
	 */
	picked?: PickedModel;
}

/** An explicit model pick awaiting its first turn; see {@link ServingModel.picked}. */
export interface PickedModel {
	/** Full selector including routing and thinking level. */
	selector: string;
	/** Provider/id including routing, with no added thinking suffix. */
	modelIdentity: string;
	/** Thinking level the session runs the pick at. */
	thinkingLevel?: ThinkingLevel;
}

const RETRY_BACKOFF_MAX_DELAY_MS = 8_000;
const RETRY_BACKOFF_JITTER_RATIO = 0.25;

/** Calculates capped exponential retry delay with downward jitter. */
export function calculateRetryBackoffDelayMs(baseDelayMs: number, attempt: number): number {
	const cappedDelayMs = Math.min(Math.max(0, baseDelayMs) * 2 ** Math.max(0, attempt - 1), RETRY_BACKOFF_MAX_DELAY_MS);
	const jitter = 1 - Math.random() * RETRY_BACKOFF_JITTER_RATIO;
	return cappedDelayMs * jitter;
}

/** Parses a configured retry fallback selector. */
export function parseRetryFallbackSelector(
	selector: string,
	modelLookup?: Pick<RetryFallbackModelLookup, "find">,
): RetryFallbackSelector | undefined {
	const trimmed = selector.trim();
	if (!trimmed) return undefined;
	const parsed = parseModelString(trimmed, {
		allowMaxSuffix: true,
		allowAutoAlias: true,
		isLiteralModelId: (provider, id) => modelLookup?.find(provider, id) !== undefined,
	});
	if (!parsed) return undefined;
	// Adopt the catalog id for a dotted revision spelling (`claude-sonnet-5.5` for
	// `claude-sonnet-5-5`): the lookup that validated the key accepts it, so the
	// key must match the live model too. Other lookup aliases (effort-tier
	// variants, wire-route ids) carry an effort the parsed level lacks, so they
	// keep their own id.
	const found = modelLookup?.find(parsed.provider, parsed.id);
	const id =
		found && found.id !== parsed.id && revisionSpellingKey(found.id) === revisionSpellingKey(parsed.id)
			? found.id
			: parsed.id;
	return {
		raw: trimmed,
		provider: parsed.provider,
		id,
		thinkingLevel: parsed.thinkingLevel,
	};
}

/** Whether a fallback-chain key is a model selector rather than a role. */
export function isRetryFallbackModelKey(key: string): boolean {
	return key.includes("/") || isRegexSelectorPattern(key);
}

/** Whether a fallback-chain key or entry is a provider wildcard. */
export function isRetryFallbackWildcardKey(key: string): boolean {
	return key.endsWith("/*");
}

/** Splits a wildcard selector into provider and optional model-id prefix. */
export function parseRetryFallbackWildcard(
	key: string,
	isKnownProvider: (provider: string) => boolean,
): { provider: string; idPrefix: string | undefined } {
	const template = key.slice(0, -2);
	const slash = template.indexOf("/");
	if (slash < 0 || isKnownProvider(template)) return { provider: template, idPrefix: undefined };
	return { provider: template.slice(0, slash), idPrefix: template.slice(slash + 1) };
}

/** Formats a concrete model and thinking level as a fallback selector. */
export function formatRetryFallbackSelector(model: Model, thinkingLevel: ThinkingLevel | undefined): string {
	return formatModelSelectorValue(formatModelStringWithRouting(model), thinkingLevel);
}

/** Formats the model-only portion of a parsed fallback selector (`provider/id`, no thinking level). */
export function formatRetryFallbackBaseSelector(selector: RetryFallbackSelector): string {
	return `${selector.provider}/${selector.id}`;
}

/** Whether a provider is registered or configured for discovery. */
export function isKnownProvider(
	modelRegistry: Pick<RetryFallbackModelLookup, "hasProvider">,
	provider: string,
): boolean {
	return modelRegistry.hasProvider(provider);
}

/** Apply the configured default chain to roles without their own chain. */
export function expandDefaultRetryFallbackChains(
	configuredChains: RetryFallbackChains,
	roleNames: readonly string[],
): RetryFallbackChains {
	const chains: RetryFallbackChains = { ...configuredChains };
	const defaultChain = chains.default;
	if (!Array.isArray(defaultChain)) return chains;
	for (const role of roleNames) {
		if (role !== "default" && !isKindRole(role) && chains[role] === undefined) chains[role] = defaultChain;
	}
	return chains;
}

/** Resolves configured fallback chains, applying the default chain to named roles. */
export function getRetryFallbackChains(settings: Settings): RetryFallbackChains {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	if (!configuredChains || typeof configuredChains !== "object") return {};
	return expandDefaultRetryFallbackChains(configuredChains, Object.keys(settings.getModelRoles()));
}

/** Preserve configured entry metadata even when a provider wildcard expands to a concrete model. */
export function getFallbackEffortSelection(
	settings: Settings,
	chainKey: string,
	candidate: RetryFallbackSelector,
): EffortSelection | undefined {
	const selections =
		cfgFallbackEffortSelections.get(settings)[chainKey] ??
		(cfgRetryFallbackChains.get(settings)[chainKey] === undefined
			? cfgFallbackEffortSelections.get(settings).default
			: undefined);
	if (!selections) return undefined;
	if (Object.hasOwn(selections, candidate.raw)) return selections[candidate.raw];
	for (const entry of cfgRetryFallbackChains.get(settings)[chainKey] ??
		cfgRetryFallbackChains.get(settings).default ??
		[]) {
		if (
			(entry.endsWith("/*") && candidate.raw.startsWith(entry.slice(0, -1))) ||
			matchesSelectorPattern(entry, candidate.raw)
		) {
			if (Object.hasOwn(selections, entry)) return selections[entry];
		}
	}
	return undefined;
}

/**
 * A dynamic role pinned to one model selector with its own fallback chain.
 * Subagents own one under `subagent:<id>`; `session_init` persists it so cold
 * revival restores the same routing the spawn installed.
 */
export interface RetryFallbackRole {
	/** Selector the role is assigned (the chain's primary). */
	primary: string;
	/** Fallback selectors walked after the primary; empty explicitly disables fallbacks. */
	chain: string[];
}

/** Reads the primary and chain installed for `role`, including an explicitly empty chain. */
export function getRetryFallbackRole(settings: Settings, role: string): RetryFallbackRole | undefined {
	const primary = settings.getModelRole(role);
	const chain = cfgRetryFallbackChains.get(settings)[role];
	if (!primary || !Array.isArray(chain)) return undefined;
	return { primary, chain };
}

/**
 * Assigns `role` its primary and installs its chain ahead of every configured
 * chain, so another role assigned the same model cannot capture its routing.
 * Overrides are session-scoped: nothing is written to the user's config.
 */
export function installRetryFallbackRole(
	settings: Settings,
	role: string,
	{ primary, chain }: RetryFallbackRole,
): void {
	const modelRoles: Record<string, string> = {};
	const existingRoles = settings.getModelRoles();
	for (const key in existingRoles) {
		const selector = existingRoles[key];
		if (selector) modelRoles[key] = selector;
	}
	modelRoles[role] = primary;
	cfgModelRoles.override(settings, modelRoles);
	const fallbackChains: RetryFallbackChains = { [role]: chain };
	const existingChains = cfgRetryFallbackChains.get(settings);
	for (const key in existingChains) {
		if (key !== role) fallbackChains[key] = existingChains[key];
	}
	cfgRetryFallbackChains.override(settings, fallbackChains);
}

/**
 * Catalog slice covering every provider a selector's patterns name, or
 * `undefined` when a pattern is provider-less and needs the whole catalog.
 */
function providerScopedPool(
	modelRegistry: Pick<ModelRegistry, "find" | "getProviderModels">,
	patterns: readonly string[],
): Model[] | undefined {
	const providers = new Set<string>();
	for (const pattern of patterns) {
		const parsed = parseRetryFallbackSelector(pattern, modelRegistry);
		if (!parsed) return undefined;
		providers.add(parsed.provider);
	}
	const pool: Model[] = [];
	for (const provider of providers) pool.push(...modelRegistry.getProviderModels(provider));
	return pool;
}

/**
 * Validates configured fallback chains and reports each warning via `warn`.
 *
 * `options.isDiscoveryPending` suppresses "unknown model" warnings for
 * selectors whose provider discovery has not settled yet: a cold discovery
 * cache after `npi update` bumps the cache namespace (#10048), or a startup
 * cache replay the pending online refresh may still extend. Such selectors
 * are re-checked once background discovery settles. Logging is the caller's
 * responsibility so a post-discovery re-run does not double-log persistent
 * warnings.
 */
export function validateRetryFallbackChains(
	settings: Settings,
	modelRegistry: Pick<ModelRegistry, "getAll" | "find" | "hasProvider" | "getProviderModels">,
	warn: (message: string) => void,
	options: { isDiscoveryPending?: (provider: string) => boolean } = {},
): void {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	if (configuredChains === undefined) return;
	const report = warn;
	const isDiscoveryPending = options.isDiscoveryPending ?? (() => false);
	if (!configuredChains || typeof configuredChains !== "object" || Array.isArray(configuredChains)) {
		report("retry.fallbackChains must be a mapping of role names or model selectors to selector arrays.");
		return;
	}

	for (const key in configuredChains) {
		const chain = configuredChains[key];
		const keyKind = isRetryFallbackModelKey(key) ? "model" : "role";
		if (isRegexSelectorPattern(key)) {
			if (!compileSelectorRegex(key)) report(`Invalid regex key in retry.fallbackChains: ${key}`);
		} else if (keyKind === "model") {
			if (isRetryFallbackWildcardKey(key)) {
				const { provider } = parseRetryFallbackWildcard(key, candidate =>
					isKnownProvider(modelRegistry, candidate),
				);
				if (!isKnownProvider(modelRegistry, provider)) {
					report(`retry.fallbackChains wildcard key references unknown provider: ${key}`);
				}
			} else {
				const parsedKey = parseRetryFallbackSelector(key, modelRegistry);
				if (!parsedKey) {
					report(`Invalid model selector key in retry.fallbackChains: ${key}`);
				} else if (
					!resolveRoutedModelSelector(modelRegistry, parsedKey.raw) &&
					!isDiscoveryPending(parsedKey.provider)
				) {
					report(`retry.fallbackChains key references unknown model: ${key}`);
				}
			}
		}
		if (!Array.isArray(chain)) {
			report(`Fallback chain for ${keyKind} '${key}' must be an array of selector strings.`);
			continue;
		}
		// Compatibility is a catalog property, independent of credentials and enabled providers.
		const kindRole = keyKind === "role" && isKindRole(key) ? getRoleInfo(key, settings) : undefined;
		// Provider-qualified selectors are checked against their providers' slices
		// first; the full catalog (expensive to compose) only backs a failed check,
		// so warnings are unchanged while the happy path stays cheap.
		let kindRoleCatalog: Model[] | undefined;
		const resolvesForKindRole = (selectorStr: string, pool: Model[] | undefined): boolean =>
			pool !== undefined &&
			kindRole !== undefined &&
			resolveModelRoleValue(selectorStr, pool.filter(kindRole.accepts), { settings }).model !== undefined;
		for (const selectorStr of chain) {
			if (typeof selectorStr !== "string") {
				report(`Fallback chain for ${keyKind} '${key}' contains a non-string selector.`);
				continue;
			}
			if (isRegexSelectorPattern(selectorStr)) {
				if (!compileSelectorRegex(selectorStr)) {
					report(`Invalid regex fallback entry in retry.fallbackChains for '${key}': ${selectorStr}`);
				} else {
					const catalog = modelRegistry.getAll("all");
					if (
						!resolveModelRoleValue(selectorStr, kindRole ? catalog.filter(kindRole.accepts) : catalog, {
							settings,
						}).model
					) {
						report(`Fallback chain for ${keyKind} '${key}' references unknown model: ${selectorStr}`);
					}
				}
				continue;
			}
			if (kindRole) {
				const patterns = resolveConfiguredModelPatterns(selectorStr, settings);
				if (resolvesForKindRole(selectorStr, providerScopedPool(modelRegistry, patterns))) continue;
				kindRoleCatalog ??= modelRegistry.getAll("all");
				if (resolvesForKindRole(selectorStr, kindRoleCatalog)) continue;

				const pending =
					patterns.length > 0 &&
					patterns.every(pattern => {
						const parsed = parseRetryFallbackSelector(pattern, modelRegistry);
						return parsed ? isDiscoveryPending(parsed.provider) : false;
					});
				if (!pending) {
					report(`Fallback chain for role '${key}' does not resolve to a compatible model: ${selectorStr}`);
				}
				continue;
			}
			if (isRetryFallbackWildcardKey(selectorStr)) {
				const { provider } = parseRetryFallbackWildcard(selectorStr, candidate =>
					isKnownProvider(modelRegistry, candidate),
				);
				if (!isKnownProvider(modelRegistry, provider)) {
					report(`Fallback chain for ${keyKind} '${key}' references unknown provider: ${selectorStr}`);
				}
				continue;
			}
			const parsed = parseRetryFallbackSelector(selectorStr, modelRegistry);
			if (!parsed) {
				report(`Invalid fallback selector format in ${keyKind} '${key}': ${selectorStr}`);
				continue;
			}
			if (
				/[*?[\]{}]/.test(selectorStr) &&
				resolveModelRoleValue(selectorStr, modelRegistry.getAll("all"), { settings }).model
			)
				continue;
			if (!resolveRoutedModelSelector(modelRegistry, parsed.raw) && !isDiscoveryPending(parsed.provider)) {
				report(`Fallback chain for ${keyKind} '${key}' references unknown model: ${selectorStr}`);
			}
		}
	}
}

/** Returns the configured fallback-primary restoration policy. */
export function getRetryFallbackRevertPolicy(settings: Settings): RetryFallbackRevertPolicy {
	return cfgRetryFallbackRevertPolicy.get(settings) === "never" ? "never" : "cooldown-expiry";
}

/** Whether `retry.fallbackOn` lets a failure walk the fallback chain. */
export function retryFallbackAdmits(fallbackOn: RetrySettings["fallbackOn"], usageLimit: boolean): boolean {
	switch (fallbackOn) {
		case "any":
			return true;
		case "usage-limit":
			return usageLimit;
		case "except-usage-limit":
			return !usageLimit;
	}
}

/** Resolves the primary selector represented by a fallback-chain key. */
function getRetryFallbackPrimarySelector(
	context: RetryFallbackResolutionContext,
	chainKey: string,
): RetryFallbackSelector | undefined {
	if (isRetryFallbackWildcardKey(chainKey) || isRegexSelectorPattern(chainKey)) return undefined;
	if (isRetryFallbackModelKey(chainKey)) return parseRetryFallbackSelector(chainKey, context.modelLookup);
	const configuredSelector = context.getModelRole(chainKey);
	return configuredSelector ? parseRetryFallbackSelector(configuredSelector, context.modelLookup) : undefined;
}

/** How a chain key's primary selector matches the current selector. */
type SelectorMatchKind = "exact" | "normalized" | "base" | "effort" | "none";

/**
 * Classify how a chain key's primary selector matches the current selector.
 * Comparisons use parsed model + thinking-level values, so effort aliases
 * (`hi`/`med`/`min`) match their canonical forms (`high`/`medium`/`minimal`).
 *
 * - `exact` — same provider/model and parsed effort.
 * - `normalized` — same provider/model and both efforts clamp to the same
 *   level supported by the active model (`max` and `high` on a high-capped
 *   model).
 * - `base` — a suffixless key naming the same provider/model, so it applies
 *   to that model at any effort.
 * - `effort` — same provider/model at an explicit effort that stays distinct
 *   after model normalization. Model-selector keys treat this as no match;
 *   role keys accept it as their weakest tier, since a role's chain follows
 *   its assigned model across runtime effort changes.
 * - `none` — a different model, or no primary.
 */
function selectorMatchKind(
	primary: RetryFallbackSelector | undefined,
	current: RetryFallbackSelector,
	currentPlain: RetryFallbackSelector | undefined,
	currentModel: Model | null | undefined,
): SelectorMatchKind {
	if (!primary) return "none";
	const provider = primary.provider;
	const id = primary.id;
	const level = primary.thinkingLevel;
	let matchedCurrent: RetryFallbackSelector | undefined;
	if (provider === current.provider && id === current.id) {
		matchedCurrent = current;
	} else if (currentPlain !== undefined && provider === currentPlain.provider && id === currentPlain.id) {
		matchedCurrent = currentPlain;
	}
	if (!matchedCurrent) return "none";
	if (level === matchedCurrent.thinkingLevel) return "exact";
	// `auto` fixes no effort, so as a key it applies at any effort, like a suffixless key.
	if (level === undefined || level === AUTO_THINKING) return "base";
	if (
		currentModel &&
		resolveThinkingLevelForModel(currentModel, level) ===
			resolveThinkingLevelForModel(currentModel, concreteThinkingLevel(matchedCurrent.thinkingLevel))
	) {
		return "normalized";
	}
	return "effort";
}

/**
 * Resolve the chain key by specificity: exact model, first matching regex,
 * longest matching wildcard, hinted role, matching role, then default.
 */
export function resolveRetryFallbackChainKey(
	context: RetryFallbackResolutionContext,
	currentSelector: string,
	currentModel?: Model | null,
	roleHint?: string,
): string | undefined {
	const parsedConfigured = parseRetryFallbackSelector(currentSelector, context.modelLookup);
	const currentPlainSelector = currentModel
		? formatModelSelectorValue(formatModelString(currentModel), parsedConfigured?.thinkingLevel)
		: undefined;
	const parsedCurrent =
		parsedConfigured ??
		(currentPlainSelector ? parseRetryFallbackSelector(currentPlainSelector, context.modelLookup) : undefined);
	// Native decision models in the classifier chain cannot serve foreground chat.
	const hintedChain =
		roleHint && roleHint !== "effort" && Array.isArray(context.chains[roleHint]) ? roleHint : undefined;
	if (!parsedCurrent) return hintedChain;
	const parsedPlainCurrent =
		currentPlainSelector && currentPlainSelector !== currentSelector
			? (parseRetryFallbackSelector(currentPlainSelector, context.modelLookup) ?? parsedCurrent)
			: undefined;

	// 1. Model-selector keys — most specific. Parsed exact effort beats
	//    model-normalized effort, which beats a suffixless (any-effort) key,
	//    regardless of object/YAML order. Efforts that remain distinct after
	//    normalization never match.
	let normalizedModelKey: string | undefined;
	let baseModelKey: string | undefined;
	for (const key in context.chains) {
		if (!isRetryFallbackModelKey(key) || isRetryFallbackWildcardKey(key) || isRegexSelectorPattern(key)) continue;
		const kind = selectorMatchKind(
			getRetryFallbackPrimarySelector(context, key),
			parsedCurrent,
			parsedPlainCurrent,
			currentModel,
		);
		if (kind === "exact") return key;
		if (kind === "normalized") normalizedModelKey ??= key;
		if (kind === "base") baseModelKey ??= key;
	}
	if (normalizedModelKey) return normalizedModelKey;
	if (baseModelKey) return baseModelKey;
	// 2. Regex keys match the entire configured selector (including effort).
	//    On routed models, also allow the plain catalog selector.
	for (const key in context.chains) {
		if (!isRegexSelectorPattern(key) || !Array.isArray(context.chains[key])) continue;
		const regex = compileSelectorRegex(key);
		if (regex && (regex.test(currentSelector) || (currentPlainSelector && regex.test(currentPlainSelector)))) {
			return key;
		}
	}

	// 3. Provider wildcards — an id-prefixed key (`openrouter/google/*`)
	//    beats the plain `provider/*` key for ids under its prefix.
	let wildcardMatch: string | undefined;
	let wildcardPrefixLength = -1;
	for (const key in context.chains) {
		if (!isRetryFallbackWildcardKey(key) || !Array.isArray(context.chains[key])) continue;
		const { provider, idPrefix } = parseRetryFallbackWildcard(key, provider =>
			context.modelLookup.hasProvider(provider),
		);
		if (provider !== parsedCurrent.provider) continue;
		if (idPrefix !== undefined && !parsedCurrent.id.startsWith(`${idPrefix}/`)) continue;
		const prefixLength = idPrefix?.length ?? 0;
		if (prefixLength > wildcardPrefixLength) {
			wildcardMatch = key;
			wildcardPrefixLength = prefixLength;
		}
	}
	if (wildcardMatch) return wildcardMatch;

	// 4. The hinted role, then role keys matched by their assigned model.
	// A shared assignment (default and vision both the same model) must not
	// let yaml insertion order steal the live role's chain. Prefer the hint,
	// then `default` when it also matches. A role assigned the live model at a
	// different explicit effort (spawn `effort`, `/thinking`) still owns it,
	// but only after every role whose effort matches. Model-kind chains require an explicit hint.
	if (hintedChain) return hintedChain;
	let matchedRole: string | undefined;
	let effortRole: string | undefined;
	for (const key in context.chains) {
		if (isRetryFallbackModelKey(key) || isKindRole(key) || key === "effort") continue;
		const kind = selectorMatchKind(
			getRetryFallbackPrimarySelector(context, key),
			parsedCurrent,
			parsedPlainCurrent,
			currentModel,
		);
		if (kind === "none") continue;
		if (kind === "effort") {
			if (key === "default" || effortRole === undefined) effortRole = key;
			continue;
		}
		if (key === "default") return "default";
		matchedRole ??= key;
	}
	if (matchedRole) return matchedRole;
	if (effortRole) return effortRole;

	// 5. The default chain. Use it even when `default` has an explicit role
	//    primary that is a *different* model than the live one (#12421): a
	//    /model switch or a mid-chain hop onto Fable/Astra must still reach
	//    glm/grok/… instead of resolving no key and aborting on wait > maxDelayMs.
	const defaultChain = context.chains.default;
	if (Array.isArray(defaultChain) && defaultChain.length > 0) {
		return "default";
	}
	return undefined;
}

/**
 * Parse one configured chain entry. A `provider/*` entry keeps the failing
 * model's id and swaps the provider (openrouter/x → google/x); an
 * id-prefixed `provider/prefix/*` entry re-prefixes the failing model's
 * bare id instead (openrouter/google/* : google-vertex/x →
 * openrouter/google/x). Ids the target provider lacks are skipped by the
 * candidate loop's registry lookup.
 */
function parseRetryFallbackChainEntry(
	context: RetryFallbackResolutionContext,
	entry: string,
	current: RetryFallbackSelector | undefined,
): RetryFallbackSelector | undefined {
	if (isRegexSelectorPattern(entry)) {
		if (!compileSelectorRegex(entry)) return undefined;
		const resolved = resolveModelRoleValue(entry, context.modelLookup.getAll("all"));
		return resolved.model
			? parseRetryFallbackSelector(
					formatRetryFallbackSelector(resolved.model, concreteThinkingLevel(resolved.thinkingLevel)),
					context.modelLookup,
				)
			: undefined;
	}
	if (!isRetryFallbackWildcardKey(entry)) return parseRetryFallbackSelector(entry, context.modelLookup);
	if (!current) return undefined;
	const { provider, idPrefix } = parseRetryFallbackWildcard(entry, candidate =>
		context.modelLookup.hasProvider(candidate),
	);
	const bareId = current.id.slice(current.id.lastIndexOf("/") + 1);
	let id: string;
	if (idPrefix !== undefined) {
		id = `${idPrefix}/${bareId}`;
	} else if (
		bareId !== current.id &&
		!context.modelLookup.find(provider, current.id) &&
		context.modelLookup.find(provider, bareId)
	) {
		// Aggregator → direct: the failing id carries a vendor prefix the
		// target provider does not use (openrouter/google/x → google-vertex/x).
		id = bareId;
	} else {
		id = current.id;
	}
	return { raw: `${provider}/${id}`, provider, id, thinkingLevel: undefined };
}

/** Builds a fallback chain beginning with its effective primary selector. */
function getRetryFallbackEffectiveChain(
	context: RetryFallbackResolutionContext,
	chainKey: string,
	currentSelector: string,
	currentModel: Model | null | undefined,
	allowMissingPrimary: boolean,
): RetryFallbackSelector[] {
	const parsedConfigured = parseRetryFallbackSelector(currentSelector, context.modelLookup);
	const parsedCurrent =
		parsedConfigured ??
		(currentModel
			? parseRetryFallbackSelector(
					formatModelSelectorValue(formatModelString(currentModel), undefined),
					context.modelLookup,
				)
			: undefined);
	// Keyed by catalog identity, so a respelled entry for a model already in the chain is dropped.
	const seen = new Set<string>();
	const identity = (selector: RetryFallbackSelector) =>
		`${formatRetryFallbackBaseSelector(selector)}:${selector.thinkingLevel ?? ""}`;
	const chain: RetryFallbackSelector[] = [];
	if (isRetryFallbackWildcardKey(chainKey) || isRegexSelectorPattern(chainKey)) {
		// A pattern key has no fixed primary: the active model leads the chain.
		if (parsedCurrent) {
			chain.push(parsedCurrent);
			seen.add(identity(parsedCurrent));
		}
	} else {
		const primarySelector = getRetryFallbackPrimarySelector(context, chainKey);
		if (primarySelector) {
			chain.push(primarySelector);
			seen.add(identity(primarySelector));
		} else if ((chainKey === "default" || allowMissingPrimary) && parsedCurrent) {
			chain.push(parsedCurrent);
			seen.add(identity(parsedCurrent));
		} else if (!allowMissingPrimary) {
			return [];
		}
	}
	for (const selector of context.chains[chainKey] ?? []) {
		const parsed = parseRetryFallbackChainEntry(context, selector, parsedCurrent);
		if (!parsed || seen.has(identity(parsed))) continue;
		seen.add(identity(parsed));
		chain.push(parsed);
	}
	return chain;
}

/**
 * Return candidates after the current selector in an effective chain.
 * `wrapAround` additionally appends entries before the current selector,
 * without returning the current selector itself.
 */
export function findRetryFallbackCandidates(
	context: RetryFallbackResolutionContext,
	chainKey: string,
	currentSelector: string,
	currentModel?: Model | null,
	options?: { allowMissingPrimary?: boolean; wrapAround?: boolean },
): RetryFallbackSelector[] {
	const chain = getRetryFallbackEffectiveChain(
		context,
		chainKey,
		currentSelector,
		currentModel,
		options?.allowMissingPrimary === true,
	);
	const parsedConfigured = parseRetryFallbackSelector(currentSelector, context.modelLookup);
	const currentPlainSelector = currentModel
		? formatModelSelectorValue(formatModelString(currentModel), parsedConfigured?.thinkingLevel)
		: undefined;
	const parsedCurrent =
		parsedConfigured ??
		(currentPlainSelector ? parseRetryFallbackSelector(currentPlainSelector, context.modelLookup) : undefined);
	if (!parsedCurrent) return chain;
	if (chain.length <= 1) return [];
	const currentBaseSelector = formatRetryFallbackBaseSelector(parsedCurrent);
	const currentPlainBaseSelector =
		parsedCurrent && currentPlainSelector && currentPlainSelector !== currentSelector
			? formatRetryFallbackBaseSelector(parseRetryFallbackSelector(currentPlainSelector) ?? parsedCurrent)
			: undefined;
	const exactIndex = chain.findIndex(
		selector => selector.raw === currentSelector || selector.raw === currentPlainSelector,
	);
	if (exactIndex >= 0) {
		const candidatesAfter = chain.slice(exactIndex + 1);
		return options?.wrapAround ? [...candidatesAfter, ...chain.slice(0, exactIndex)] : candidatesAfter;
	}
	const baseIndex = currentBaseSelector
		? chain.findIndex(selector => {
				const selectorBase = formatRetryFallbackBaseSelector(selector);
				return selectorBase === currentBaseSelector || selectorBase === currentPlainBaseSelector;
			})
		: -1;
	if (baseIndex >= 0) {
		const candidatesAfter = chain.slice(baseIndex + 1);
		return options?.wrapAround ? [...candidatesAfter, ...chain.slice(0, baseIndex)] : candidatesAfter;
	}
	return chain;
}
