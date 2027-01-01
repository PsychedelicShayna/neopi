import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { provenanceColor, uiProvenance, uiProvenanceSuffix } from "../theme/provenance";
/**
 * Frameless, reusable model browser: a fuzzy search row, a windowed model
 * list with role chips and metadata columns, and a selection detail block.
 *
 * Hosts own the surrounding chrome and the data scope — the fullscreen
 * /models hub ({@link ./model-hub}) feeds it scope-filtered items plus role
 * state, while the advisor config overlay embeds it as a plain "pick one
 * model" list.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	getEffectiveTokenCost,
	getFactoryDroidCreditRate,
	getModelPricingStatus,
	hasSpeechUnitCost,
	modelsAreEqual,
} from "@oh-my-pi/pi-catalog/models";
import { modelKind, type ModelKind, type ModelPricingStatus } from "@oh-my-pi/pi-catalog/types";
import type { Component } from "../tui";
import { FuzzyCorpus, FuzzyQuery, FuzzyText, fuzzyRank } from "../fuzzy";
import { compileMenuRegex } from "../menu-search";
import { ScrollView } from "../components/scroll-view";
import { type ListSourceState, type ListState, pickerListState, resolveListState } from "../components/list-state";
import type { SgrMouseEvent } from "../mouse";
import { replaceTabs, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils";
import { formatNumber, sanitizeText } from "@oh-my-pi/pi-utils";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	getConfiguredThinkingLevelMetadata,
	parseConfiguredThinkingLevel,
} from "../thinking";
import { thinkingLevelGlyph } from "../render/render-utils";
import { type Theme, type ThemeColor, theme } from "../theme/theme";
import { MenuSelection, type MenuWindow } from "../components/menu-selection";
import {
	applyMenuMotion,
	MenuKeyReader,
	type MenuNavAction,
	MenuSearchField,
	MenuViewport,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import type {
	TspPickerColumn,
	TspPickerGroup,
	TspPickerItem,
	TspPickerMark,
	TspPickerProps,
	TspSpan,
	TspText,
} from "@oh-my-pi/pi-wire";
import { col, md, node, row, span, text } from "../native/describe";
import { pickerFuzzyHits } from "../native/picker";
import type { NativeChild, NativeNode, NativeUiEvent } from "../native/node";
import { sameItems } from "../native/memo";
import { plainText } from "../native/spans";
import { type MeasuredPerf, ModelPerformanceLookup } from "./model-performance";

/** Canonical display ordering of built-in model roles. */
export type ModelRole =
	| "default"
	| "smol"
	| "slow"
	| "vision"
	| "plan"
	| "agent-author"
	| "compaction"
	| "commit"
	| "tiny"
	| "title"
	| "memory"
	| "task"
	| "advisor"
	| "chronicler"
	| "chronicler-summary"
	| "chronicler-recall"
	| "effort"
	| "prose"
	| "issues"
	| "deck-inbox"
	| "widget"
	| "image"
	| "web"
	| "speech"
	| "dictation"
	| "judge";
export const MODEL_ROLE_IDS: ModelRole[] = [
	"default",
	"smol",
	"slow",
	"vision",
	"plan",
	"agent-author",
	"compaction",
	"commit",
	"tiny",
	"title",
	"memory",
	"task",
	"advisor",
	"chronicler",
	"chronicler-summary",
	"chronicler-recall",
	"effort",
	"prose",
	"issues",
	"deck-inbox",
	"widget",
	"image",
	"web",
	"speech",
	"dictation",
	"judge",
];
export const CHAT_MODEL_ROLE_IDS: ModelRole[] = [
	"default",
	"smol",
	"slow",
	"vision",
	"plan",
	"agent-author",
	"compaction",
	"commit",
	"tiny",
	"title",
	"memory",
	"task",
	"advisor",
	"chronicler",
	"chronicler-summary",
	"chronicler-recall",
	"effort",
	"prose",
	"issues",
	"deck-inbox",
	"widget",
];
export const KIND_ROLE_IDS: ModelRole[] = ["image", "web", "speech", "dictation", "judge"];

/** Measured model performance shown in browser rows. */
export interface ModelBrowserPerf {
	samples: number;
	tps: number;
	ttftMs: number | null;
}

/** Role metadata shown in model selectors. */
export interface ModelBrowserRoleInfo {
	tag?: string;
	name: string;
	description?: string;
	color?: ThemeColor;
	hidden?: boolean;
	section: "chat" | "kind";
	accepts(model: Model): boolean;
}

/** Role lookup used for scoped model resolution. */
export interface ModelRoleLookup {
	getModelRole(role: string): string | undefined;
}

/** Resolved selector metadata required by model overlays. */
export interface ResolvedModelRoleValue {
	model: Model | undefined;
	thinkingLevel?: ConfiguredThinkingLevel;
	explicitThinkingLevel: boolean;
	warning?: string;
}

/** Where auto-compaction triggers, as shown in the model row's preview. */
export interface ModelCompactionPoint {
	/** Context tokens that trigger auto-compaction; undefined when auto-compaction is off or the window is unknown. */
	tokens: number | undefined;
	/** Why it triggers there, in a few words: `fixed`, `85% of 400K base`, `80% of window`. */
	basis?: string;
	/** What sets it: the matching `compaction.modelThresholds` key, `global`, or `default`. */
	source: string;
	/** The model's own exact entry as editable text (`90k`, `80%`); absent when it has none. */
	draft?: string;
	/** Configured per-model limit, independent of temporary overrides or whether it is enabled. */
	limit?: string;
}

/** Informational picker annotation. It never disables selection. */
export interface ModelAvailability {
	readonly source: "catalog" | "credential" | "observed";
	readonly reason: string;
}

/** Replace the snapshot when its evidence changes. */
export interface ModelAvailabilitySnapshot {
	availabilityFor(model: Model): ModelAvailability | undefined;
}

/** Host-provided preferences and model-role resolution for the browser. */
export interface ModelBrowserSource extends ModelRoleLookup {
	/**
	 * Changes whenever any preference this source reads or resolves against changes,
	 * except the storage-backed `mruOrder` and `modelPerf`. Keys derived-scope caches.
	 */
	readonly revision: number;
	readonly defaultThinkingLevel: string;
	readonly modelProviderOrder: readonly string[];
	readonly knownRoleIds: readonly string[];
	readonly mruOrder: readonly string[];
	readonly modelPerf: ReadonlyMap<string, ModelBrowserPerf>;
	/**
	 * Service tier the host would send for `model`, when it runs one. Rows with a
	 * measured tier aggregate (`selector@tier`) then display that tier's numbers
	 * instead of the standard aggregate.
	 */
	serviceTierFor?(model: Model): string | undefined;
	getRoleInfo(role: string): ModelBrowserRoleInfo;
	defaultRoleChain(role: string): string[];
	resolveRoleValue(value: string | undefined, models: Model[], roleLookup?: ModelRoleLookup): ResolvedModelRoleValue;
	/** Auto-compaction point for `model`; absent hosts show no compaction row in the preview. */
	compactionPointFor?(model: Model): ModelCompactionPoint | undefined;
	/** Resolved maintenance budget; the catalog capability stays available in the preview. */
	effectiveContextWindowFor?(model: Model): number;
	readonly modelAvailability?: ModelAvailabilitySnapshot;
}

/** Read-only catalog surface consumed by model browsers. */
export interface ModelBrowserRegistry {
	getError(): unknown;
	getAvailable(kind?: ModelKind | "all"): Model[];
	getAll(kind?: ModelKind | "all"): Model[];
}

/** One selectable row. `selector` is a canonical model key or host-specific virtual key. */
export interface ModelBrowserItem {
	provider: string;
	id: string;
	model: Model;
	selector: string;
	/** Optional foreground color for the row label. */
	labelColor?: ThemeColor;
	discovery?: { timestamp: number; date: string; color: ThemeColor; unavailable: boolean };
}

/** Resolved role assignment as displayed by the browser and the hub. */
export interface RoleAssignment {
	model: Model;
	thinkingLevel: ConfiguredThinkingLevel;
	/** True when the role has no configured value and fell back to auto-selection. */
	autoSelected: boolean;
}

/** Map of role id to its resolved assignment (absent roles are unresolved). */
export type RoleAssignments = Record<string, RoleAssignment | undefined>;

/**
 * Resolve every known role to its display assignment: configured role values
 * resolve against `allModels`; unconfigured roles fall back to auto-selection
 * over `autoCandidates` (skipped when empty). Shared by the /models hub and
 * the alt+p session picker.
 */
export function resolveRoleAssignments(
	settings: ModelBrowserSource,
	allModels: ReadonlyArray<Model>,
	autoCandidates: ReadonlyArray<Model>,
): RoleAssignments {
	const resolvedThinkingLevel = (
		role: string,
		resolved: { explicitThinkingLevel: boolean; thinkingLevel?: ConfiguredThinkingLevel },
	): ConfiguredThinkingLevel => {
		if (resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined) {
			return resolved.thinkingLevel;
		}
		if (role === "default") {
			return parseConfiguredThinkingLevel(settings.defaultThinkingLevel) ?? ThinkingLevel.Inherit;
		}
		return ThinkingLevel.Inherit;
	};

	// Roles sharing an `accepts` predicate share one filtered array, so the
	// resolver's array-keyed indexes are built once per pool, not once per role.
	const eligible = (
		pool: ReadonlyArray<Model>,
		byAccepts: Map<ModelBrowserRoleInfo["accepts"], Model[]>,
		role: string,
	): Model[] => {
		const accepts = settings.getRoleInfo(role).accepts;
		let models = byAccepts.get(accepts);
		if (!models) {
			models = pool.filter(accepts);
			byAccepts.set(accepts, models);
		}
		return models;
	};

	const roles: RoleAssignments = {};
	const knownRoles = settings.knownRoleIds;
	const configuredRoles = new Set<string>();
	const catalogByAccepts = new Map<ModelBrowserRoleInfo["accepts"], Model[]>();

	for (const role of knownRoles) {
		const roleValue = settings.getModelRole(role);
		if (!roleValue) continue;
		configuredRoles.add(role);
		const resolved = settings.resolveRoleValue(roleValue, eligible(allModels, catalogByAccepts, role));
		if (resolved.model) {
			roles[role] = {
				model: resolved.model,
				thinkingLevel: resolvedThinkingLevel(role, resolved),
				autoSelected: false,
			};
		}
	}

	if (autoCandidates.length > 0) {
		const candidatesByAccepts = new Map<ModelBrowserRoleInfo["accepts"], Model[]>();
		for (const role of knownRoles) {
			if (configuredRoles.has(role)) continue;
			const resolved = settings.resolveRoleValue(`pi/${role}`, eligible(autoCandidates, candidatesByAccepts, role));
			if (!resolved.model) continue;
			roles[role] = {
				model: resolved.model,
				thinkingLevel: resolvedThinkingLevel(role, resolved),
				autoSelected: true,
			};
		}
	}

	return roles;
}

/**
 * Role-resolution pool for a `--models`/`enabledModels` scope: the scoped
 * models plus every available non-chat runner (judge, search, image, …). The
 * scope only filters chat models (it feeds Ctrl+P cycling) and runtime role
 * resolution ignores it for other kinds, so displayed role assignments must too.
 * Shared by the /models hub and the session picker.
 */
export function scopedRolePool(scoped: ReadonlyArray<Model>, registry: ModelBrowserRegistry): Model[] {
	const pool = [...scoped];
	for (const model of registry.getAvailable("all")) {
		if (modelKind(model) === "chat" || scoped.some(entry => modelsAreEqual(entry, model))) continue;
		pool.push(model);
	}
	return pool;
}

/** Wrap raw models into browser items. */
export function buildBrowserItems(models: ReadonlyArray<Model>): ModelBrowserItem[] {
	return models.map(model => ({
		provider: model.provider,
		id: model.id,
		model,
		selector: `${model.provider}/${model.id}`,
	}));
}

/** Extract the first version number from a model ID (e.g. "gemini-2.5-pro" → 2.5, "claude-sonnet-4-6" → 4.6). */
function extractVersionNumber(id: string): number {
	// Dot-separated version: "gemini-2.5-pro" → 2.5
	const dotMatch = id.match(/(?:^|[-_])(\d+\.\d+)/);
	if (dotMatch) return Number.parseFloat(dotMatch[1]);
	// Dash-separated short segments: "claude-sonnet-4-6" → 4.6, "llama-3-1-8b" → 3.1
	const dashMatch = id.match(/(?:^|[-_])(\d{1,2})-(\d{1,2})(?=-|$)/);
	if (dashMatch) return Number.parseFloat(`${dashMatch[1]}.${dashMatch[2]}`);
	// Single number after separator: "gpt-4o" → 4
	const singleMatch = id.match(/(?:^|[-_])(\d+)/);
	if (singleMatch) return Number.parseFloat(singleMatch[1]);
	return 0;
}

/** Rank a model by the first built-in role it is assigned to (lower = earlier role). */
function computeModelRank(model: Model, roles: RoleAssignments): number {
	let i = 0;
	while (i < MODEL_ROLE_IDS.length) {
		const assigned = roles[MODEL_ROLE_IDS[i]];
		if (assigned && modelsAreEqual(assigned.model, model)) {
			break;
		}
		i++;
	}
	return i;
}

/** A role's chip text: its tag, else its name, lowercased. Also RPC `get_model_picker`'s role labels. */
export function roleChipLabel(role: string, settings: Pick<ModelBrowserSource, "getRoleInfo">): string {
	const info = settings.getRoleInfo(role);
	return (info.tag ?? info.name ?? role).toLowerCase();
}

/** A role a model holds, as picker rows chip it. */
export interface HeldRole {
	role: string;
	assignment: RoleAssignment;
}

/** Visible roles `model` holds, built-in order first: picker row chips, here and in RPC `get_model_picker`. */
export function heldRoles(
	model: Model,
	roles: RoleAssignments,
	settings: Pick<ModelBrowserSource, "getRoleInfo">,
): HeldRole[] {
	const held: HeldRole[] = [];
	const seen = new Set<string>();
	const push = (role: string) => {
		if (seen.has(role)) return;
		seen.add(role);
		const assignment = roles[role];
		if (!assignment || !modelsAreEqual(assignment.model, model)) return;
		if (settings.getRoleInfo(role).hidden) return;
		held.push({ role, assignment });
	};
	for (const role of MODEL_ROLE_IDS) push(role);
	for (const role in roles) push(role);
	return held;
}

function isRecentOrRole(item: ModelBrowserItem, roles: RoleAssignments, mruOrder: ReadonlyArray<string>): boolean {
	if (mruOrder.includes(item.selector)) return true;
	for (const role in roles) {
		const assignment = roles[role];
		if (assignment && modelsAreEqual(assignment.model, item.model)) return true;
	}
	return false;
}

/**
 * Rows of the Recent block heading `items`: the leading run of recently used or role-held models; 0 when that run is
 * empty or spans every item, which leaves no separator. The picker's "Recent" group, here and in RPC `get_model_picker`.
 */
export function recentBlockLength(
	items: readonly ModelBrowserItem[],
	roles: RoleAssignments,
	mruOrder: ReadonlyArray<string>,
): number {
	const end = items.findIndex(item => !isRecentOrRole(item, roles, mruOrder));
	return end > 0 ? end : 0;
}

/** Options for {@link sortModelItems}. */
export interface SortModelItemsOptions {
	roles?: RoleAssignments;
	mruOrder?: ReadonlyArray<string>;
	/**
	 * When a search query is narrowing the list, role assignments should NOT
	 * promote a weakly-matching default model above a perfect text match —
	 * defer to MRU/version instead so user affinity drives the order.
	 */
	skipRoleRank?: boolean;
}

interface DecoratedModelItem {
	item: ModelBrowserItem;
	rank: number;
	mru: number;
	priority: number;
	version: number;
	isLatest: boolean;
	date: string;
	hasRecency: boolean;
}

const MODEL_DATE_RE = /-(\d{8})$/;
const MODEL_LATEST_RE = /-latest$/;

function decorateModelItems(
	items: ReadonlyArray<ModelBrowserItem>,
	options: SortModelItemsOptions,
): DecoratedModelItem[] {
	const { roles = {}, mruOrder = [], skipRoleRank = false } = options;
	const mruIndex = new Map<string, number>();
	for (let i = 0; i < mruOrder.length; i++) mruIndex.set(mruOrder[i]!, i);
	return items.map(item => {
		const isLatest = MODEL_LATEST_RE.test(item.id);
		const date = item.id.match(MODEL_DATE_RE)?.[1] ?? "";
		return {
			item,
			rank: skipRoleRank ? 0 : computeModelRank(item.model, roles),
			mru: mruIndex.get(item.selector) ?? Number.MAX_SAFE_INTEGER,
			priority: item.model.priority ?? Number.MAX_SAFE_INTEGER,
			version: extractVersionNumber(item.id),
			isLatest,
			date,
			hasRecency: isLatest || date !== "",
		};
	});
}

function compareDecoratedModelItems(a: DecoratedModelItem, b: DecoratedModelItem): number {
	if (a.rank !== b.rank) return a.rank - b.rank;
	if (a.mru !== b.mru) return a.mru - b.mru;
	const providerCmp = a.item.provider.localeCompare(b.item.provider);
	if (providerCmp !== 0) return providerCmp;
	if (a.priority !== b.priority) return a.priority - b.priority;
	if (a.version !== b.version) return b.version - a.version;
	if (a.hasRecency !== b.hasRecency) return a.hasRecency ? -1 : 1;
	if (!a.hasRecency) return a.item.id.localeCompare(b.item.id);
	if (a.isLatest !== b.isLatest) return a.isLatest ? -1 : 1;
	if (a.date && b.date) return b.date.localeCompare(a.date);
	return a.item.id.localeCompare(b.item.id);
}

/**
 * Order models for display: role-assigned first, then most-recently-used,
 * then per provider by priority, version, and recency.
 */
export function sortModelItems(items: ModelBrowserItem[], options: SortModelItemsOptions = {}): void {
	if (items.length <= 1) return;
	const decorated = decorateModelItems(items, options);
	decorated.sort(compareDecoratedModelItems);
	for (let i = 0; i < decorated.length; i++) {
		items[i] = decorated[i]!.item;
	}
}

/** Picker candidates and ordering inputs shared with composer model mentions. */
export interface SessionModelScope {
	items: ModelBrowserItem[];
	roles: RoleAssignments;
	mruOrder: ReadonlyArray<string>;
	error: string | undefined;
	/** Whether the registry knows of chat models, even when none are selectable. */
	hasChatCatalog: boolean;
}

/** Catalog inputs a {@link SessionModelScope} is derived from. */
interface SessionModelScopeInputs {
	/** Chat models listed as picker rows. */
	models: ReadonlyArray<Model>;
	/** Catalog that configured role values resolve against. */
	allModels: ReadonlyArray<Model>;
	/**
	 * Available models of every kind that unconfigured roles auto-select from,
	 * as at runtime; a chat-only pool would pin `judge` on a chat model while
	 * the session judges with an available native judge.
	 */
	roleModels: ReadonlyArray<Model>;
	error: string | undefined;
}

function readSessionModelScopeInputs(
	registry: ModelBrowserRegistry,
	scopedModels: ReadonlyArray<Model>,
): SessionModelScopeInputs {
	if (scopedModels.length > 0) {
		let roleModels: ReadonlyArray<Model>;
		let error: string | undefined;
		try {
			roleModels = scopedRolePool(scopedModels, registry);
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
			roleModels = scopedModels;
		}
		return { models: scopedModels, allModels: roleModels, roleModels, error };
	}
	const loadError = registry.getError();
	let error = loadError ? String(loadError) : undefined;
	let roleModels: ReadonlyArray<Model>;
	try {
		roleModels = registry.getAvailable("all");
	} catch (cause) {
		error = cause instanceof Error ? cause.message : String(cause);
		roleModels = [];
	}
	const models = roleModels.filter(model => modelKind(model) === "chat");
	let allModels: ReadonlyArray<Model>;
	try {
		allModels = registry.getAll("all");
	} catch (cause) {
		error ??= cause instanceof Error ? cause.message : String(cause);
		allModels = roleModels;
	}
	return { models, allModels, roleModels, error };
}

function scopeFromInputs(settings: ModelBrowserSource, inputs: SessionModelScopeInputs): SessionModelScope {
	const roles = resolveRoleAssignments(settings, inputs.allModels, inputs.roleModels);
	const mruOrder = settings.mruOrder;
	const items = buildBrowserItems(inputs.models);
	sortModelItems(items, { roles, mruOrder });
	return {
		items,
		roles,
		mruOrder,
		error: inputs.error,
		hasChatCatalog: items.length > 0 || inputs.allModels.some(model => modelKind(model) === "chat"),
	};
}

/** Build the session picker's current scope without creating an interactive browser. */
export function buildSessionModelScope(
	settings: ModelBrowserSource,
	registry: ModelBrowserRegistry,
	scopedModels: ReadonlyArray<Model>,
): SessionModelScope {
	return scopeFromInputs(settings, readSessionModelScopeInputs(registry, scopedModels));
}

/**
 * {@link buildSessionModelScope} for per-keystroke callers: returns the same
 * scope until the source revision, MRU order, scoped models, or the registry's
 * available models, catalog, or load error change.
 */
export class SessionModelScopeCache {
	#settings: ModelBrowserSource;
	#registry: ModelBrowserRegistry;
	#revision = 0;
	#inputs: SessionModelScopeInputs | undefined;
	#scope: SessionModelScope | undefined;

	constructor(settings: ModelBrowserSource, registry: ModelBrowserRegistry) {
		this.#settings = settings;
		this.#registry = registry;
	}

	get(scopedModels: ReadonlyArray<Model>): SessionModelScope {
		const revision = this.#settings.revision;
		const inputs = readSessionModelScopeInputs(this.#registry, scopedModels);
		const cachedInputs = this.#inputs;
		const cached = this.#scope;
		if (
			cached &&
			cachedInputs &&
			revision === this.#revision &&
			inputs.error === cachedInputs.error &&
			sameItems(inputs.models, cachedInputs.models) &&
			sameItems(inputs.allModels, cachedInputs.allModels) &&
			sameItems(inputs.roleModels, cachedInputs.roleModels) &&
			sameItems(this.#settings.mruOrder, cached.mruOrder)
		) {
			return cached;
		}
		const scope = scopeFromInputs(this.#settings, inputs);
		this.#revision = revision;
		this.#inputs = inputs;
		this.#scope = scope;
		return scope;
	}
}

interface RoleProviderStats {
	count: number;
	firstRole: number;
}

/** User affinity used to order search matches within one relevance tier. */
export interface SearchAffinity {
	/** `provider/id` (lowercased) → rank; configured-role models first, then MRU. */
	models: Map<string, number>;
	/** provider (lowercased) → rank; explicit order, then role providers, then MRU providers. */
	providers: Map<string, number>;
}

/**
 * Build model and provider affinity from explicit configuration, configured
 * role assignments, and recent model use. Auto-selected roles are catalog
 * policy, not evidence of user preference.
 */
export function buildSearchAffinity(
	providerOrder: ReadonlyArray<string>,
	roles: RoleAssignments,
	mruOrder: ReadonlyArray<string>,
): SearchAffinity {
	const models: string[] = [];
	const seenModels = new Set<string>();
	const addModel = (selector: string) => {
		const key = selector.toLowerCase();
		if (seenModels.has(key)) return;
		seenModels.add(key);
		models.push(key);
	};

	const providers: string[] = [];
	const seenProviders = new Set<string>();
	const addProvider = (provider: string) => {
		const key = provider.trim().toLowerCase();
		if (!key || seenProviders.has(key)) return;
		seenProviders.add(key);
		providers.push(key);
	};

	for (const provider of providerOrder) addProvider(provider);

	const roleStats = new Map<string, RoleProviderStats>();
	const seenRoles = new Set<string>();
	let roleIndex = 0;
	const recordRole = (role: string) => {
		if (seenRoles.has(role)) return;
		seenRoles.add(role);
		const assignment = roles[role];
		if (assignment && !assignment.autoSelected) {
			addModel(`${assignment.model.provider}/${assignment.model.id}`);
			const provider = assignment.model.provider.toLowerCase();
			const current = roleStats.get(provider);
			if (current) {
				current.count++;
			} else {
				roleStats.set(provider, { count: 1, firstRole: roleIndex });
			}
		}
		roleIndex++;
	};
	for (const role of MODEL_ROLE_IDS) recordRole(role);
	for (const role in roles) recordRole(role);
	for (const selector of mruOrder) addModel(selector);

	const preferredByRole = [...roleStats.entries()].sort(
		([, a], [, b]) => b.count - a.count || a.firstRole - b.firstRole,
	);
	for (const [provider] of preferredByRole) addProvider(provider);

	for (const selector of mruOrder) {
		const slash = selector.indexOf("/");
		if (slash > 0) addProvider(selector.slice(0, slash));
	}

	return {
		models: new Map(models.map((selector, index) => [selector, index])),
		providers: new Map(providers.map((provider, index) => [provider, index])),
	};
}

/** Collapse punctuation so exact and contiguous model-name matches form stable relevance tiers. */
function compactModelSearchText(value: string): string {
	return value.toLowerCase().replace(/[^\p{Letter}\p{Mark}\p{Number}]+/gu, "");
}

/**
 * A `provider/model` search: the text before the first `/` prefixes a
 * provider id, the rest searches that provider's model ids.
 */
interface ProviderScopedQuery {
	/** Typed provider prefix (trimmed, as typed). */
	provider: string;
	/** {@link provider} lowercased without punctuation, compared against compact provider ids. */
	providerKey: string;
	/** Model query after the slash; blank lists every model of the matched providers. */
	model: string;
}

/** Split a `provider/model` query; undefined when the text before the first `/` is blank or spans words. */
function parseProviderScopedQuery(query: string): ProviderScopedQuery | undefined {
	const trimmed = query.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0) return undefined;
	const provider = trimmed.slice(0, slash);
	const providerKey = compactModelSearchText(provider);
	if (/\s/.test(provider) || !providerKey) return undefined;
	return { provider, providerKey, model: trimmed.slice(slash + 1) };
}

/** Provider rank under a scoped query: an exact provider, then a provider prefix, then rows outside the scope. */
const enum ProviderScope {
	Exact = 0,
	Prefix = 1,
	None = 2,
}

/** How `compactProvider` relates to the compact typed provider prefix. */
function providerScope(compactPrefix: string, compactProvider: string): ProviderScope {
	if (compactProvider === compactPrefix) return ProviderScope.Exact;
	return compactProvider.startsWith(compactPrefix) ? ProviderScope.Prefix : ProviderScope.None;
}

/** Exact id/selector → contiguous literal → fuzzy-only, against precomputed compact forms. */
function modelSearchTier(query: string, id: string, selector: string): number {
	if (!query) return 2;
	if (query === id || query === selector) return 0;
	if (id.includes(query) || selector.includes(query)) return 1;
	return 2;
}

/** Inputs to {@link rankModelItems} / {@link ModelItemRanker}. */
export interface ModelRankOptions {
	roles: RoleAssignments;
	mruOrder: ReadonlyArray<string>;
	affinity: SearchAffinity;
}

/** Query-independent sort keys of one candidate, computed once per ranker. */
interface ModelRankKeys {
	compactId: string;
	compactSelector: string;
	compactProvider: string;
	modelAffinity: number;
	providerAffinity: number;
	/** Position class in the MRU/version order; comparator-equal items share it. */
	orderGroup: number;
}

/**
 * {@link rankModelItems} prepared for one candidate list: the fuzzy index, the
 * MRU/version order, and the affinity ranks depend only on the items and options,
 * so per-keystroke callers (composer mentions, `/switch` arguments, the picker)
 * hold one ranker and pay only the per-query fuzzy scan.
 */
export class ModelItemRanker {
	readonly items: ReadonlyArray<ModelBrowserItem>;
	readonly options: ModelRankOptions;
	readonly #corpus: FuzzyCorpus<ModelBrowserItem>;
	readonly #keys = new Map<ModelBrowserItem, ModelRankKeys>();
	/** Id-only haystacks for provider-scoped queries, built on first use per item. */
	readonly #idTexts = new Map<ModelBrowserItem, FuzzyText>();

	constructor(items: ReadonlyArray<ModelBrowserItem>, options: ModelRankOptions) {
		this.items = items;
		this.options = options;
		this.#corpus = new FuzzyCorpus(items, modelSearchText);
		const ordered = decorateModelItems(items, {
			roles: options.roles,
			mruOrder: options.mruOrder,
			skipRoleRank: true,
		});
		ordered.sort(compareDecoratedModelItems);
		let group = 0;
		for (let i = 0; i < ordered.length; i++) {
			const entry = ordered[i]!;
			const item = entry.item;
			if (i > 0 && compareDecoratedModelItems(ordered[i - 1]!, entry) !== 0) group++;
			this.#keys.set(item, {
				compactId: compactModelSearchText(item.id),
				compactSelector: compactModelSearchText(item.selector),
				compactProvider: compactModelSearchText(item.provider),
				modelAffinity: options.affinity.models.get(item.selector.toLowerCase()) ?? Number.MAX_SAFE_INTEGER,
				providerAffinity: options.affinity.providers.get(item.provider.toLowerCase()) ?? Number.MAX_SAFE_INTEGER,
				orderGroup: group,
			});
		}
	}

	/**
	 * Rank by text relevance, user affinity, and MRU/version order. A
	 * `provider/model` query ({@link parseProviderScopedQuery}) lists the
	 * prefixed providers' models first, matched on the model part alone; the
	 * whole-text matches follow, so a model id that itself contains `/` stays
	 * reachable.
	 */
	rank(query: string): ModelBrowserItem[] {
		if (!query.trim()) return [...this.items];
		const rows = new Map<ModelBrowserItem, RankRow>();
		const scoped = parseProviderScopedQuery(query);
		if (scoped) this.#rankScoped(scoped, rows);
		const pattern = compileMenuRegex(query);
		if (pattern) return this.items.filter(item => !!pattern.regex && modelMatchesRegex(item, pattern.regex));
		const queryKey = compactModelSearchText(query);
		for (const { item, score } of this.#corpus.rank(query)) {
			if (rows.has(item)) continue;
			const keys = this.#keys.get(item)!;
			const tier = modelSearchTier(queryKey, keys.compactId, keys.compactSelector);
			rows.set(item, { item, keys, scope: ProviderScope.None, tier, score });
		}
		// Scope, then exact and contiguous matches stay ahead of fuzzy-only candidates;
		// affinity breaks ties before fuzzy quality and the normal MRU/version ordering,
		// and fuzzy score settles items that ordering cannot tell apart.
		return [...rows.values()]
			.sort(
				(a, b) =>
					a.scope - b.scope ||
					a.tier - b.tier ||
					a.keys.modelAffinity - b.keys.modelAffinity ||
					a.keys.providerAffinity - b.keys.providerAffinity ||
					Math.round(a.score / 10) - Math.round(b.score / 10) ||
					a.keys.orderGroup - b.keys.orderGroup ||
					a.score - b.score,
			)
			.map(row => row.item);
	}

	/** Add a row for every model of a prefixed provider whose id matches the model part. */
	#rankScoped(scoped: ProviderScopedQuery, rows: Map<ModelBrowserItem, RankRow>): void {
		const modelKey = compactModelSearchText(scoped.model);
		const modelQuery = modelKey ? new FuzzyQuery(scoped.model) : undefined;
		for (const item of this.items) {
			const keys = this.#keys.get(item)!;
			const scope = providerScope(scoped.providerKey, keys.compactProvider);
			if (scope === ProviderScope.None) continue;
			let score = 0;
			if (modelQuery) {
				let text = this.#idTexts.get(item);
				if (!text) {
					text = new FuzzyText(modelIdSearchText(item));
					this.#idTexts.set(item, text);
				}
				const match = text.match(modelQuery);
				if (!match.matches) continue;
				score = match.score;
			}
			rows.set(item, { item, keys, scope, tier: modelSearchTier(modelKey, keys.compactId, keys.compactId), score });
		}
	}
}

/** One candidate's sort keys for a single {@link ModelItemRanker.rank} call. */
interface RankRow {
	item: ModelBrowserItem;
	keys: ModelRankKeys;
	scope: ProviderScope;
	tier: number;
	/** Fuzzy score; lower is better. */
	score: number;
}

/** Rank picker and mention candidates by text relevance, user affinity, and MRU/version order. */
export function rankModelItems(
	query: string,
	items: ReadonlyArray<ModelBrowserItem>,
	options: ModelRankOptions,
): ModelBrowserItem[] {
	return new ModelItemRanker(items, options).rank(query);
}

/**
 * A slim role chip: `● default ◉` — solid dot for configured assignments,
 * hollow for auto-selected fallbacks, thinking glyph attached when set.
 *
 * The space after the status glyph is load-bearing. Under the `nerd` preset
 * these are Nerd Font private-use icons (U+F111 / U+F10C) whose glyphs are
 * drawn two cells wide, while `visibleWidth` counts them as one
 * (`ambiguousIsNarrow: true` in tui/utils.ts — the PUA block is
 * East_Asian_Width=Ambiguous). Without a separator the icon overhangs and
 * eats the label's first character (`● default` renders as `●efault`).
 * Mirrors the spacing already used for `status.success` in model-hub.
 */
export function formatRoleChip(role: string, assignment: RoleAssignment, settings: ModelBrowserSource): string {
	const info = settings.getRoleInfo(role);
	const label = roleChipLabel(role, settings) + uiProvenanceSuffix("roles", role, true);
	const glyph = thinkingLevelGlyph(assignment.thinkingLevel, theme);
	const suffix = glyph ? ` ${theme.fg("dim", glyph)}` : "";
	if (assignment.autoSelected) {
		return theme.fg("dim", `${theme.status.shadowed} ${label}`) + suffix;
	}
	return theme.fg(info.color ?? "muted", `${theme.status.enabled} ${label}`) + suffix;
}

/** {@link formatRoleChip} as styled spans for a described node. */
function roleChipSpans(role: string, assignment: RoleAssignment, settings: ModelBrowserSource): TspSpan[] {
	const info = settings.getRoleInfo(role);
	const label = roleChipLabel(role, settings);
	const glyph = thinkingLevelGlyph(assignment.thinkingLevel, theme);
	const spans = assignment.autoSelected
		? [span(`${theme.status.shadowed} ${label}`, "dim")]
		: [span(`${theme.status.enabled} ${label}`, info.color ?? "muted")];
	if (uiProvenance("roles", role)) {
		spans.push(span(uiProvenanceSuffix("roles", role), provenanceColor(uiProvenance("roles", role))));
	}
	if (glyph) spans.push(span(` ${glyph}`, "dim"));
	return spans;
}

/**
 * The non-rate pricing state a catalog rule declared for a zero-rate row
 * (`pricing-status`), or `undefined` when the row publishes rates or declares
 * nothing. Undeclared zero-rate rows keep the `free` convention below.
 */
function declaredPricingStatus(model: Model): Exclude<ModelPricingStatus, "fixed"> | undefined {
	if (model.pricingStatus === undefined) return undefined;
	const status = getModelPricingStatus(model);
	return status === "fixed" ? undefined : status;
}
/** No token price and no subscription-credit charge (unless a pricing state is declared). */
function isFreeModel(model: Model): boolean {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return declared === "free";
	if (hasSpeechUnitCost(model.cost)) return false;
	const cost = model.cost ? getEffectiveTokenCost(model.cost) : undefined;
	const credits = getFactoryDroidCreditRate(model)?.rate;
	return (!cost || (cost.input === 0 && cost.output === 0)) && (credits === undefined || credits === 0);
}

/** Speech rates in their billed units (`$0.21/h`, `$15/Mchar`, `$0.70/h out`), or `undefined` when token-priced. */
function formatSpeechCost(model: Model): string | undefined {
	if (!hasSpeechUnitCost(model.cost)) return undefined;
	const speech = model.cost.speech!;
	const legs: string[] = [];
	if (speech.audioInputPerHour) legs.push(`$${formatCostLeg(speech.audioInputPerHour)}/h`);
	if (speech.inputCharactersPerMillion) legs.push(`$${formatCostLeg(speech.inputCharactersPerMillion)}/Mchar`);
	if (speech.audioOutputPerHour) legs.push(`$${formatCostLeg(speech.audioOutputPerHour)}/h out`);
	return legs.join(" ");
}

/** One per-million price leg: `3`, `0.25`, `12.5`; `?` when unknown. */
function formatCostLeg(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "?";
	if (n > 0 && n < 0.01) {
		return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
	}
	const s = n >= 100 ? String(Math.round(n)) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
	return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** `2× from 2026-11-22` when a dated Factory Droid credit card changes the rate in force now; undefined otherwise. */
function nextCreditRateNote(model: Model): string | undefined {
	const next = getFactoryDroidCreditRate(model)?.next;
	return next
		? t("overlaysModel.browser.price.creditChange", {
				rate: formatCostLeg(next.rate),
				date: new Date(next.at).toISOString().slice(0, 10),
			})
		: undefined;
}

/**
 * Adds Factory Droid's `N×` Standard Credits rate in force now (its dated
 * `credit-rates` card applied) to a dollar price, replacing the price when the
 * model has no dollar reference. The dollar reference never includes vendor
 * promotions; the preview and detail facts name the next rate (`nextCreditRateNote`).
 */
function withCreditBadge(model: Model, price: string): string {
	const credits = getFactoryDroidCreditRate(model);
	if (credits === undefined) return price;
	const badge = `${formatCostLeg(credits.rate)}×`;
	const cost = getEffectiveTokenCost(model.cost);
	return cost.input !== 0 || cost.output !== 0 ? `${price} ${badge}` : badge;
}

const PRICING_STATUS_LABELS: Record<Exclude<ModelPricingStatus, "fixed">, { short: string; detail: string }> = {
	free: {
		get short() {
			return t("overlaysModel.browser.price.free");
		},
		get detail() {
			return t("overlaysModel.browser.price.free");
		},
	},
	included: {
		get short() {
			return t("overlaysModel.browser.price.included");
		},
		get detail() {
			return t("overlaysModel.browser.price.included");
		},
	},
	variable: {
		get short() {
			return t("overlaysModel.browser.price.varies");
		},
		get detail() {
			return t("overlaysModel.browser.price.variesDetail");
		},
	},
	unknown: {
		get short() {
			return t("overlaysModel.browser.price.unknown");
		},
		get detail() {
			return t("overlaysModel.browser.price.unknownDetail");
		},
	},
};

/** `$in/out` per-million cost pair with any credit badge; `free` when nothing is charged; a declared pricing state otherwise. */
function formatCostPair(model: Model): string {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_STATUS_LABELS[declared].short;
	const speech = formatSpeechCost(model);
	if (speech !== undefined) return speech;
	if (isFreeModel(model)) return t("overlaysModel.browser.price.free");
	const cost = getEffectiveTokenCost(model.cost);
	return withCreditBadge(model, `$${formatCostLeg(cost.input)}/${formatCostLeg(cost.output)}`);
}

/** Detail-pane price fact: `$3/15 per M`, or the declared pricing state in words. */
function formatCostDetail(model: Model): string {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_STATUS_LABELS[declared].detail;
	return formatSpeechCost(model) ?? t("overlaysModel.browser.price.perMillion", { price: formatCostPair(model) });
}

/** Fact columns of a model picker (Stencil `NATIVE_REDESIGN.md` §4.7); the lowest priority hides first. */
export const MODEL_PICKER_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "int", head: "Int", format: "num", priority: 4 },
	{ id: "speed", head: "t/s", format: "num", priority: 3 },
	{
		id: "ctx",
		get head() {
			return t("overlaysModel.browser.column.context");
		},
		format: "num",
		priority: 1,
	},
	{ id: "price", head: "$/M", format: "price", priority: 2 },
];

export const NEW_MODEL_PICKER_COLUMNS: readonly TspPickerColumn[] = [
	...MODEL_PICKER_COLUMNS,
	{
		id: "discovered",
		get head() {
			return t("overlaysModel.browser.column.discovered");
		},
		format: "dim",
		priority: 5,
	},
];

/** `$3·15` price fact of a picker row; `free` at zero cost; a declared pricing state otherwise. */
function pickerPrice(model: Model): string {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_STATUS_LABELS[declared].short;
	const speech = formatSpeechCost(model);
	if (speech !== undefined) return speech;
	if (isFreeModel(model)) return t("overlaysModel.browser.price.free");
	const cost = getEffectiveTokenCost(model.cost);
	return withCreditBadge(model, `$${formatCostLeg(cost.input)}·${formatCostLeg(cost.output)}`);
}

/** `$2 in · $10 out · $0.2 cache` for a model preview. */
function previewPrice(model: Model): string {
	const declared = declaredPricingStatus(model);
	if (declared !== undefined) return PRICING_STATUS_LABELS[declared].detail;
	const cost = getEffectiveTokenCost(model.cost);
	const parts = [
		t("overlaysModel.browser.price.in", { price: formatCostLeg(cost.input) }),
		t("overlaysModel.browser.price.out", { price: formatCostLeg(cost.output) }),
	];
	if (cost.cacheRead > 0) parts.push(t("overlaysModel.browser.price.cache", { price: formatCostLeg(cost.cacheRead) }));
	const priced = withCreditBadge(model, parts.join(" · "));
	const note = nextCreditRateNote(model);
	return note ? `${priced} (${note})` : priced;
}

/**
 * A provider's picker mark: the terminal's logo for it, else its initials
 * (`amazon-bedrock` → `AB`, `anthropic` → `An`) on its own gradient.
 */
export function providerMark(providerId: string): TspPickerMark {
	const words = providerId.split(/[-_\s.]+/).filter(word => word.length > 0);
	const word = words[0] ?? providerId;
	const text =
		words.length >= 2
			? `${words[0]!.charAt(0)}${words[1]!.charAt(0)}`.toUpperCase()
			: `${word.charAt(0).toUpperCase()}${word.charAt(1)}`;
	return { text, seed: providerId, icon: `provider:${providerId}` };
}

/** The omp theme token of a thinking level's dot (`thinkingHigh`); none for inherit and auto. */
export function thinkingDotToken(level: ConfiguredThinkingLevel): string | undefined {
	if (level === ThinkingLevel.Inherit || level === AUTO_THINKING) return undefined;
	return `thinking${level.charAt(0).toUpperCase()}${level.slice(1)}`;
}

/**
 * The fuzzy haystack for a model row: the displayed `provider/id`, plus `free`
 * for zero-cost models so the cost column's own word is searchable even when
 * the id never says it (openrouter suffixes `:free`; nvidia does not).
 *
 * Must stay a pure function of the item — never of the query. `fuzzyRank`
 * caches match indices keyed on this string and stops admitting new entries
 * past its cap, so a query-dependent haystack would thrash that cache.
 */
export function modelSearchText(item: ModelBrowserItem): string {
	return `${item.provider}/${modelIdSearchText(item)}`;
}

/** {@link modelSearchText} without the provider: what the model part of a `provider/model` query searches. */
function modelIdSearchText({ id, model }: ModelBrowserItem): string {
	return isFreeModel(model) ? `${id} free` : id;
}

/** Regex anchors apply to either the model id or the full searchable selector. */
export function modelMatchesRegex(item: ModelBrowserItem, regex: RegExp): boolean {
	return regex.test(item.id) || regex.test(modelSearchText(item));
}

/** Provider-supplied blurb, flattened to a single renderable detail-line cell. */
function formatDescription(description: string): string {
	return replaceTabs(sanitizeText(description))
		.replace(/[\r\n]+/g, " ")
		.trim();
}

/**
 * `400k ◫` context-window column; empty when the model does not report one.
 * The icon trails the number so right-alignment pins it to a fixed column
 * instead of drifting with the number's width. The ascii preset's `ctx:`
 * label is a prefix form — strip the colon for suffix placement.
 */
function formatContext(model: Model, effective = model.contextWindow ?? 0): string {
	if (effective <= 0) return "";
	const changed = effective !== model.contextWindow;
	const label = `${formatNumber(effective).toLowerCase()}${changed ? "*" : ""} ${theme.icon.context.replace(/:$/, "")}`;
	return changed ? theme.fg("accent", label) : label;
}

/** `118t/s` average output speed; one decimal below 10 t/s. */
function formatTps(tps: number): string {
	const value = tps >= 10 ? String(Math.round(tps)) : tps.toFixed(1);
	return `${value}t/s`;
}

/** Brain-icon intelligence score delivered with the model catalog. */
function formatIntelligence(model: Model): string {
	if (model.int == null || !Number.isFinite(model.int)) return "";
	return `${theme.symbol("icon.intelligence")} ${Math.round(model.int)}`;
}

/** `0.9s` average time-to-first-token; whole seconds from 10s up. */
function formatTtft(ms: number): string {
	const seconds = ms / 1000;
	return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
}

/** Pad `text` on the left to `width` terminal columns (ANSI/emoji aware). */
function padLeftVisible(text: string, width: number): string {
	const missing = width - visibleWidth(text);
	return missing > 0 ? " ".repeat(missing) + text : text;
}

/** A model browser's visible rows as picker `order` plus the query's hit ranges. */
export interface ModelPickerOrder {
	readonly order: readonly (string | TspPickerGroup)[];
	readonly hits: Readonly<Record<string, readonly (readonly [number, number])[]>> | undefined;
	/** Selectable rows in `order`. */
	readonly count: number;
}

/**
 * A model picker's catalogue props: `items` as last sent whole, plus the
 * rows changed or added since (`itemsAdd`) and the ids gone (`itemsDel`), so
 * a discovery refresh that touches a few rows does not resend a thousand.
 */
export interface ModelPickerCatalogue {
	readonly items: readonly TspPickerItem[];
	readonly itemsAdd?: readonly TspPickerItem[];
	readonly itemsDel?: readonly string[];
}

/** Search, status, fact-column and row props for a model `picker` sheet ({@link ModelBrowser.pickerRows}). */
export type ModelPickerRows = Pick<
	TspPickerProps,
	| "query"
	| "cursor"
	| "columns"
	| "items"
	| "itemsAdd"
	| "itemsDel"
	| "order"
	| "hits"
	| "selected"
	| "current"
	| "total"
	| "state"
	| "message"
	| "empty"
>;

/** How {@link ModelBrowser.pickerOrder} heads its rows. */
export interface ModelPickerGrouping {
	/** One group per provider after the Recent block (the unfiltered All models view). */
	readonly providers: boolean;
	/** Label of the rows after the Recent block when they are not split by provider; null drops every head. */
	readonly rest: string | null;
}

/** Behavior switches for {@link ModelBrowser}. */
export interface ModelBrowserOptions {
	/** Render the dim `provider/` prefix before model ids. Default true. */
	showProvider?: boolean;
	/** Session token count used to flag models whose context window is exceeded. */
	currentContextTokens?: number;
	/** When true, over-context rows render grayed; picking one compacts first (session-switch mode). */
	markOverContext?: boolean;
	/** Host copy for a genuinely empty scope, never for filtered-out models. */
	emptyText?: () => string | undefined;
	listSource?: () => ListSourceState | undefined;
	noMatchesText?: () => string | undefined;
}

export interface ModelBrowserNavigation {
	query: string;
	value: string;
	cursor: number;
	filterFocused: boolean;
	selected: string | undefined;
	top: MenuViewportPosition | undefined;
}

/** Rendered rows before the list window: search row + blank. */
const LIST_ROW_START = 2;
/** Rendered rows after the list window: blank + two detail rows. */
const DETAIL_ROWS = 3;
const NO_MODEL_ROWS: readonly ModelBrowserItem[] = [];
/** Row width from which the measured-perf column appears (TPS only). */
const PERF_TPS_MIN_WIDTH = 76;
/** Row width from which the perf column also includes TTFT. */
const PERF_FULL_MIN_WIDTH = 96;
/** Narrowest model-name cell retained before cost and context are dropped. */
const MIN_NAME_WIDTH = 16;

/** Total width of present metadata columns, joined by two-space gaps. */
function metaColumnsWidth(widths: readonly number[]): number {
	let total = 0;
	let count = 0;
	for (const width of widths) {
		if (width <= 0) continue;
		total += width;
		count++;
	}
	return count > 0 ? total + 2 * (count - 1) : 0;
}

/** What the per-row perf column shows at the current width. */
type PerfMode = "off" | "tps" | "full";

/** Plain catalog metric cells of one row and their terminal widths, valid for one model and theme. */
interface MetricCells {
	model: Model;
	theme: Theme;
	intelligence: string;
	intelligenceWidth: number;
	ctx: string;
	ctxWidth: number;
	cost: string;
	costWidth: number;
}

/**
 * The reusable browser component. Renders a fixed-height block
 * (`maxVisible + LIST_ROW_START + DETAIL_ROWS` rows) so host mouse geometry
 * stays stable across renders.
 */
export class ModelBrowser implements Component {
	#availability: ModelAvailabilitySnapshot | undefined;
	#availabilityReasons = new WeakMap<ModelBrowserItem, string | undefined>();
	#baseItems: ModelBrowserItem[] = [];
	/** `#baseItems` with recent/role and availability separators; cleared whenever any of those inputs change. */
	#separatedBase: ModelBrowserItem[] | undefined;

	#separatedBaseItems(): ModelBrowserItem[] {
		this.#separatedBase ??= this.#insertSeparator(this.#baseItems);
		return this.#separatedBase;
	}

	#syncAvailability(): void {
		const snapshot = this.#settings.modelAvailability;
		if (snapshot === this.#availability) return;
		this.#availability = snapshot;
		this.#availabilityReasons = new WeakMap();
		this.#separatedBase = undefined;
		this.#bumpPickerEpoch();
		const key = this.#menu.selectedItem?.selector;
		this.#menu.setItems(this.#separatedBaseItems(), key);
	}

	#availabilityReason(item: ModelBrowserItem): string | undefined {
		if (!this.#availability) return undefined;
		if (!item.provider || item.discovery || this.#isDisabled(item)) return undefined;
		if (this.#availabilityReasons.has(item)) return this.#availabilityReasons.get(item);
		const reason = this.#availability?.availabilityFor(item.model)?.reason;
		const text = reason && formatDescription(reason);
		this.#availabilityReasons.set(item, text || undefined);
		return text || undefined;
	}
	#settings: ModelBrowserSource;
	#search = new MenuSearchField();
	#keys = new MenuKeyReader();
	#viewport = new MenuViewport();
	#rowHeights: { items: readonly ModelBrowserItem[]; rows: number[] } | undefined;
	#menu = new MenuSelection<ModelBrowserItem>([], {
		getKey: item => item.selector,
		getSearchText: modelSearchText,
		isDisabled: item => item.id === "separator",
		filter: (items, query) => this.#filterItems(items, query),
	});
	#roles: RoleAssignments = {};
	#mruOrder: ReadonlyArray<string> = [];
	/** `#mruOrder` as a set, for {@link #isRecentOrRole}. */
	#recentSelectors: ReadonlySet<string> = new Set();
	/** Ids of role-assigned models by provider, for {@link #isRecentOrRole}. */
	#roleModelIds: ReadonlyMap<string, ReadonlySet<string>> = new Map();
	#affinity: SearchAffinity = { models: new Map(), providers: new Map() };
	/** Ranker for the menu's current item array; rebuilt when items or affinity change. */
	#ranker?: { source: readonly ModelBrowserItem[]; ranker: ModelItemRanker };
	#performance = new ModelPerformanceLookup();
	/** Theme-formatted catalog metric cells per item; rebuilt when the item's model or the theme changes. */
	#metricCells = new WeakMap<ModelBrowserItem, MetricCells>();
	/** Earliest dated credit-rate change among models whose rows are memoized; passing it rebuilds them. */
	#nextCreditChange = Number.POSITIVE_INFINITY;
	/** Non-separator items of the last ranked visible list, for {@link queryMatches}. */
	#queryMatches: { visible: readonly ModelBrowserItem[]; matches: readonly ModelBrowserItem[] } | undefined;
	#hoveredIndex: number | null = null;
	#maxVisible = 10;
	#showProvider: boolean;
	/** Native rows name the provider before the model id (off where a logo already says it). */
	#pickerProvider = true;
	#currentContextTokens: number;
	#markOverContext: boolean;
	#emptyText?: () => string | undefined;
	#listSource?: () => ListSourceState | undefined;
	#noMatchesText?: () => string | undefined;
	#filterValue = "";
	#filterError: string | undefined;
	/** Keep role-like virtual rows in their host-defined order during search. */
	#preserveQueryOrder = false;
	/** First visible list row; panned by the wheel, snapped to the selection on keyboard navigation. */
	#windowStart = 0;
	#windowCount = 0;
	/** Whether the host pane owns arrow keys; drives cursor strength and the selected-row band. */
	#focused = true;
	/** `provider/id` of the session's active model; marked in rows and detail. */
	#currentSelector: string | undefined;
	/**
	 * Bumped whenever a per-row or detail input (provider prefix, current mark,
	 * over-context flagging, perf) changes; described nodes rebuild on a new epoch.
	 */
	#nativeEpoch = 0;
	/** Described item nodes by selector, valid for {@link #nativeEpoch} and the same item object. */
	#itemNodes = new Map<string, { item: ModelBrowserItem; node: NativeNode }>();
	#nativeSearch: NativeNode | undefined;
	#nativeList: { items: readonly ModelBrowserItem[]; epoch: number; children: NativeChild[] } | undefined;
	#nativeListNode:
		| { children: NativeChild[]; selected: string | null; filter: string; stateKey: string; node: NativeNode }
		| undefined;
	#nativeDetail:
		| { item: ModelBrowserItem | undefined; epoch: number; roles: RoleAssignments; node: NativeNode }
		| undefined;
	#nativeRoot: { list: NativeNode; detail: NativeNode; node: NativeNode } | undefined;
	/** Bumped when a picker row input other than roles changes (perf, over-context flagging). */
	#pickerEpoch = 0;
	/** Picker rows by selector, reused while the model and the roles it holds are unchanged. */
	#pickerItemCache = new Map<
		string,
		{
			model: Model;
			label: string;
			discovery: ModelBrowserItem["discovery"];
			held: string;
			epoch: number;
			value: TspPickerItem;
		}
	>();
	#pickerItems:
		| {
				catalogue: readonly ModelBrowserItem[];
				epoch: number;
				roles: RoleAssignments;
				value: ModelPickerCatalogue;
		  }
		| undefined;
	/** The rows last sent as a whole `items`; later catalogues patch it. */
	#pickerBase: readonly TspPickerItem[] | undefined;
	/**
	 * Ids patched since {@link #pickerBase} went out. The terminal keeps
	 * applied patches, so a row that returns to its base value is still sent.
	 */
	#pickerPatched = new Set<string>();
	#pickerOrder: { visible: readonly ModelBrowserItem[]; key: string; value: ModelPickerOrder } | undefined;
	#pickerPreview:
		| {
				item: ModelBrowserItem | undefined;
				epoch: number;
				roles: RoleAssignments;
				key: string;
				children: readonly NativeChild[];
		  }
		| undefined;

	/** Enter or click-on-selected. */
	onActivate?: (item: ModelBrowserItem) => void;
	onSelectionChange?: (item: ModelBrowserItem | undefined) => void;
	onQueryChange?: (query: string) => void;
	/** Cancel from list navigation; leaving the filter retains its query. */
	onCancel?: () => void;

	constructor(settings: ModelBrowserSource, options: ModelBrowserOptions = {}) {
		this.#settings = settings;
		this.#showProvider = options.showProvider ?? true;
		const tokens = options.currentContextTokens ?? 0;
		this.#currentContextTokens = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
		this.#markOverContext = options.markOverContext ?? false;
		this.#emptyText = options.emptyText;
		this.#listSource = options.listSource;
		this.#noMatchesText = options.noMatchesText;
		this.#syncAffinity();
	}

	/** Mark `selector` as the session's active model (undefined clears the mark). */
	setCurrentSelector(selector: string | undefined): void {
		if (selector !== this.#currentSelector) this.#bumpNativeEpoch();
		this.#currentSelector = selector;
	}

	/** Replace the scope's base items; the live query re-applies and selection is pinned by selector. */
	setItems(items: ModelBrowserItem[]): void {
		this.#syncAvailability();
		this.#baseItems = items;
		this.#separatedBase = undefined;
		for (const item of items) this.#noteCreditChange(item.model);
		const selectedKey = this.#menu.selectedItem?.selector;
		this.#menu.setItems(this.#separatedBaseItems(), selectedKey);
		this.onSelectionChange?.(this.getSelected());
		if (selectedKey) {
			this.selectSelector(selectedKey);
		}
	}

	setRoles(roles: RoleAssignments): void {
		this.#roles = roles;
		const roleModelIds = new Map<string, Set<string>>();
		for (const role in roles) {
			const model = roles[role]?.model;
			if (!model) continue;
			let ids = roleModelIds.get(model.provider);
			if (!ids) {
				ids = new Set();
				roleModelIds.set(model.provider, ids);
			}
			ids.add(model.id);
		}
		this.#roleModelIds = roleModelIds;
		this.#separatedBase = undefined;
		this.#syncAffinity();
	}

	setMruOrder(order: ReadonlyArray<string>): void {
		this.#mruOrder = order;
		this.#recentSelectors = new Set(order);
		this.#separatedBase = undefined;
		this.#syncAffinity();
	}

	#syncAffinity(): void {
		this.#affinity = buildSearchAffinity(this.#settings.modelProviderOrder, this.#roles, this.#mruOrder);
	}

	/** Measured TPS/TTFT averages keyed by `provider/id` selector (see AgentStorage.getModelPerf). */
	setPerfStats(perf: ReadonlyMap<string, ModelBrowserPerf>): void {
		if (perf === this.#performance.samples) return;
		this.#bumpPickerEpoch();
		this.#performance = new ModelPerformanceLookup(perf);
	}

	/** Raw row performance using the same session-tier fallback as the native preview. */
	measuredPerformance(item: ModelBrowserItem): { perf: ModelBrowserPerf; tier?: string } | undefined {
		return this.#perfFor(item);
	}

	setMaxVisible(rows: number): void {
		// No selection snap here: hosts call this on every render, and it must
		// not undo wheel panning. render() re-clamps the window.
		this.#maxVisible = Math.max(1, rows);
	}

	setShowProvider(show: boolean): void {
		if (show !== this.#showProvider) this.#bumpNativeEpoch();
		this.#showProvider = show;
	}

	/** Whether native rows' labels lead with `provider/` (search hits follow the label). */
	setPickerProvider(show: boolean): void {
		if (show !== this.#pickerProvider) this.#bumpNativeEpoch();
		this.#pickerProvider = show;
	}

	/** A native row's tooltip: its provider when the label leaves it out, and its intelligence. */
	#pickerTitle(item: ModelBrowserItem, int: number | undefined): { title?: string } {
		const parts = [
			...(this.#pickerProvider || item.provider === "" ? [] : [item.provider]),
			...(int !== undefined
				? [t("overlaysModel.browser.preview.intelligenceTooltip", { score: Math.round(int) })]
				: []),
		];
		return parts.length > 0 ? { title: parts.join(" · ") } : {};
	}

	/** A native row's label: the model id, after `provider/` unless {@link setPickerProvider} moved it to the tooltip. */
	#pickerLabel(item: ModelBrowserItem): string {
		return item.provider === "" || !this.#pickerProvider ? item.id : item.selector;
	}
	/** Keep the source order after fuzzy filtering instead of applying model-specific ranking. */
	setPreserveQueryOrder(preserve: boolean): void {
		this.#preserveQueryOrder = preserve;
	}
	/** Allow hosts to toggle context-window flagging between browser modes. */
	setMarkOverContext(mark: boolean): void {
		if (mark !== this.#markOverContext) this.#bumpPickerEpoch();
		this.#markOverContext = mark;
	}
	/** Focused: accent cursor + selected-row background band. Unfocused: dim cursor, no band. */
	setFocused(focused: boolean): void {
		this.#focused = focused;
	}

	/** Total rendered height for the current `maxVisible` (host layout budgeting). */
	get renderedRows(): number {
		return LIST_ROW_START + this.#maxVisible + DETAIL_ROWS;
	}

	/** Confirmed filter, unchanged while its search field is being edited. */
	get query(): string {
		return this.#search.query;
	}

	/** Editable search text, including an unconfirmed draft. */
	get value(): string {
		return this.#search.value;
	}

	/** Caret into {@link value} (UTF-16 offset), for native picker `cursor`. */
	get cursor(): number {
		return this.#search.cursor;
	}

	setQuery(query: string): void {
		this.#search.setValue(query);
		this.#applyQuery("reset-changed-prefix");
	}

	get filterFocused(): boolean {
		return this.#search.focused;
	}

	focusFilter(focused = true): void {
		this.#search.focused = focused;
		this.#keys.reset();
	}

	navigationSnapshot(): ModelBrowserNavigation {
		return {
			query: this.#search.confirmedQuery,
			value: this.value,
			cursor: this.cursor,
			filterFocused: this.#search.focused,
			selected: this.#menu.selectedItem?.selector,
			top: this.#viewport.top ? { ...this.#viewport.top } : undefined,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as Partial<ModelBrowserNavigation>;
		if (typeof state.query !== "string") return;
		this.#search.restoreNavigation({
			value: state.value ?? state.query,
			query: state.query,
			cursor: state.cursor,
			focused: state.filterFocused,
		});
		this.#applyQuery("reset-changed-prefix");
		this.onQueryChange?.(state.query);
		if (typeof state.selected === "string") this.#menu.setSelectedKey(state.selected);
		this.#viewport.setTop(state.top);
		this.#keys.reset();
		// A browser that was never laid out keeps its viewport lazy until the first render.
		if (state.top) this.#layoutWindow();
	}

	getSelected(): ModelBrowserItem | undefined {
		return this.#searchError() ? undefined : this.#menu.selectedItem;
	}

	#searchError(): string | undefined {
		const value = this.value;
		if (value !== this.#filterValue) {
			this.#filterValue = value;
			this.#filterError = compileMenuRegex(value)?.error;
		}
		return this.#filterError;
	}

	/** One status for the browser's ANSI, native list, and picker presentations. */
	get listState(): ListState | undefined {
		const sourceCount = this.#baseItems.length;
		const filterError = this.#searchError();
		const visibleCount = this.#menu.visibleItems.length;
		if (visibleCount > 0 && !filterError) return undefined;
		const filtered = !!this.query.trim();
		const source = sourceCount === 0 && !filterError ? this.#listSource?.() : undefined;
		return resolveListState({
			sourceCount,
			visibleCount,
			filtered,
			filterError,
			source,
			empty:
				sourceCount === 0 && !source && !filterError
					? plainText(this.#emptyText?.() ?? "").trim() || t("overlaysModel.browser.empty.noModels")
					: undefined,
			noMatches:
				sourceCount > 0 && filtered
					? (this.#noMatchesText?.() ?? t("overlaysModel.browser.empty.noMatch"))
					: undefined,
		});
	}

	get visibleCount(): number {
		return this.#menu.visibleItems.length;
	}

	/**
	 * Base items matching the live query, best first, without the separator
	 * row; undefined while the query is blank. Reuses the ranking the list
	 * already ran, so hosts can derive match counts without ranking again.
	 */
	get queryMatches(): readonly ModelBrowserItem[] | undefined {
		if (!this.query.trim()) return undefined;
		const visible = this.#menu.visibleItems;
		let cached = this.#queryMatches;
		if (cached?.visible !== visible) {
			cached = { visible, matches: visible.filter(item => !this.#isDisabled(item)) };
			this.#queryMatches = cached;
		}
		return cached.matches;
	}

	/** Move selection to `selector`; false when it is not in the current view. */
	selectSelector(selector: string): boolean {
		if (!this.#menu.setSelectedKey(selector)) return false;
		this.#ensureSelectedVisible();
		return true;
	}

	#isDisabled(item: ModelBrowserItem): boolean {
		return item.id === "separator";
	}

	/**
	 * Rank base items for the live query and seat the recent/role separator.
	 * Runs inside the menu filter for non-blank queries; the blank-query path
	 * re-seats via {@link #applyQuery} because the menu passes items through
	 * unfiltered when the query is blank.
	 */
	#filterItems(items: readonly ModelBrowserItem[], query: string): readonly ModelBrowserItem[] {
		if (this.#preserveQueryOrder) {
			const pattern = compileMenuRegex(query);
			if (pattern) {
				return this.#insertSeparator(
					items.filter(
						item => !this.#isDisabled(item) && !!pattern.regex && modelMatchesRegex(item, pattern.regex),
					),
				);
			}
			const base = items.filter(item => !this.#isDisabled(item));
			return this.#insertSeparator(
				query.trim() ? fuzzyRank(base, query, modelSearchText).map(result => result.item) : base,
			);
		}
		// The menu hands back the same array until `setItems`, a blank query re-seats the
		// cached separated base, and roles/MRU replace the affinity object, so one ranker
		// serves every keystroke of a search and survives clearing it. Rank the menu's
		// own order so regex matches keep the availability sections' order.
		let cached = this.#ranker;
		if (cached?.source !== items || cached.ranker.options.affinity !== this.#affinity) {
			cached = {
				source: items,
				ranker: new ModelItemRanker(
					items.filter(item => !this.#isDisabled(item)),
					{ roles: this.#roles, mruOrder: this.#mruOrder, affinity: this.#affinity },
				),
			};
			this.#ranker = cached;
		}
		const matches = cached.ranker.rank(query);
		if (items[0]?.discovery) {
			return matches.slice().sort((a, b) => b.discovery!.timestamp - a.discovery!.timestamp);
		}
		return this.#availability ? matches : this.#insertSeparator(matches);
	}

	/** True when `item`'s context window is smaller than the live session token count (grayed row; hosts compact before switching). */
	isOverContext(item: ModelBrowserItem): boolean {
		if (item.id === "separator") return false;
		if (!this.#markOverContext || this.#currentContextTokens <= 0) return false;
		const contextWindow = item.model.contextWindow ?? 0;
		return contextWindow > 0 && this.#currentContextTokens > contextWindow;
	}

	#layoutWindow(): MenuWindow {
		const items = this.#menu.visibleItems;
		if (this.#rowHeights?.items !== items) this.#rowHeights = { items, rows: items.map(() => 1) };
		const window = this.#viewport.layout(this.#rowHeights.rows, this.#menu.selectedIndex, this.#maxVisible);
		this.#windowStart = window.startIndex;
		this.#windowCount = window.endIndex - window.startIndex;
		return window;
	}

	#ensureSelectedVisible(): void {
		this.#viewport.reveal();
		this.#layoutWindow();
	}

	/**
	 * Move the selection by `delta` rows, skipping disabled rows. Single steps
	 * wrap at the ends; `wrap: false` (page/home/end jumps) clamps instead.
	 */
	moveSelection(delta: number, options: { wrap?: boolean } = {}): void {
		if (this.#menu.move(delta, options.wrap ?? true)) {
			this.#ensureSelectedVisible();
			this.onSelectionChange?.(this.getSelected());
		}
	}

	#isRecentOrRole(item: ModelBrowserItem): boolean {
		return (
			this.#recentSelectors.has(item.selector) ||
			this.#roleModelIds.get(item.model.provider)?.has(item.model.id) === true
		);
	}

	#insertSeparator(items: ModelBrowserItem[]): ModelBrowserItem[] {
		if (items[0]?.discovery) return items;
		const filtered = items.filter(item => item.id !== "separator");
		if (this.#availability && filtered[0]?.provider) {
			const recent: ModelBrowserItem[] = [];
			const ordinary: ModelBrowserItem[] = [];
			const restricted: ModelBrowserItem[] = [];
			for (const item of filtered) {
				if (this.#isRecentOrRole(item)) recent.push(item);
				else if (this.#availabilityReason(item)) restricted.push(item);
				else ordinary.push(item);
			}
			const result = recent;
			if (ordinary.length) {
				if (result.length) result.push(this.#separator("models", ordinary[0]!));
				result.push(...ordinary);
			}
			if (restricted.length) {
				if (result.length) result.push(this.#separator("unavailable", restricted[0]!));
				result.push(...restricted);
			}
			return result;
		}
		const firstNonRecentIndex = filtered.findIndex(item => !this.#isRecentOrRole(item));
		if (firstNonRecentIndex > 0 && firstNonRecentIndex < filtered.length) {
			const separator = this.#separator("models", filtered[firstNonRecentIndex]!);
			return [...filtered.slice(0, firstNonRecentIndex), separator, ...filtered.slice(firstNonRecentIndex)];
		}
		return filtered;
	}

	#separator(section: string, next: ModelBrowserItem): ModelBrowserItem {
		return { id: "separator", provider: "", selector: `separator:${section}`, model: next.model };
	}

	/** Whether the new result list keeps every selectable choice through the previous selection unchanged. */
	#hasStableChoicePrefix(previousItems: ReadonlyArray<ModelBrowserItem>, previousSelectedIndex: number): boolean {
		const current = this.#menu.visibleItems;
		let currentIndex = 0;
		for (let previousIndex = 0; previousIndex <= previousSelectedIndex; previousIndex++) {
			const previous = previousItems[previousIndex];
			if (!previous || this.#isDisabled(previous)) continue;

			let found: ModelBrowserItem | undefined;
			while (currentIndex < current.length) {
				const candidate = current[currentIndex++];
				if (candidate && !this.#isDisabled(candidate)) {
					found = candidate;
					break;
				}
			}
			if (found?.selector !== previous.selector) return false;
		}
		return true;
	}

	#applyQuery(selection: "clamp" | "reset-changed-prefix" = "clamp"): void {
		const query = this.#search.query;
		const previousItems = this.#menu.visibleItems;
		const previousSelectedIndex = this.#menu.selectedIndex;
		const previousSelected = previousItems[previousSelectedIndex];
		if (!query.trim()) {
			// The menu passes items through unfiltered on a blank query, so
			// re-seat the cached separated base order here without rebuilding the ranker.
			this.#menu.setQuery("", false);
			this.#menu.setItems(
				this.#separatedBaseItems(),
				selection === "clamp" ? previousSelected?.selector : undefined,
			);
		} else if (selection === "reset-changed-prefix") {
			this.#menu.setQuery(query, false);
		} else {
			this.#menu.setQuery(query, true);
		}
		if (
			selection === "reset-changed-prefix" &&
			previousSelected &&
			this.#hasStableChoicePrefix(previousItems, previousSelectedIndex)
		) {
			this.#menu.setSelectedKey(previousSelected.selector);
		}
		this.#ensureSelectedVisible();
		this.onSelectionChange?.(this.getSelected());
	}

	handleInput(data: string): void {
		if (this.#search.focused) {
			const before = this.query;
			this.#search.handleInput(data);
			if (this.query !== before) {
				this.#applyQuery("reset-changed-prefix");
				this.onQueryChange?.(this.query);
			}
			this.#keys.reset();
			return;
		}
		const action = this.#keys.read(data);
		if (!action || action === "pending") return;
		this.handleNavigation(action);
	}

	/** Hosts with their own pane routing share these intents without translating keys. */
	handleNavigation(action: MenuNavAction): void {
		this.#layoutWindow();
		const motion = applyMenuMotion(action, this.#menu, this.#viewport);
		if (motion.handled) {
			this.#layoutWindow();
			if (motion.selectionChanged) this.onSelectionChange?.(this.getSelected());
			return;
		}
		switch (action.kind) {
			case "search":
				this.focusFilter();
				break;
			case "cancel":
				this.handleCancel();
				break;
			case "confirm":
			case "toggle": {
				if (this.#searchError()) return;
				this.focusFilter(false);
				const selected = this.getSelected();
				if (selected && !this.#isDisabled(selected)) this.onActivate?.(selected);
				break;
			}
		}
	}

	handleCancel(): void {
		if (this.query || this.#search.focused) {
			this.setQuery("");
			this.focusFilter(false);
			this.onQueryChange?.("");
		} else this.onCancel?.();
	}

	/**
	 * Route a mouse event. `line` is relative to the browser's first rendered
	 * row (the search row).
	 */
	routeMouse(event: SgrMouseEvent, line: number): void {
		if (this.#searchError()) return;
		if (event.wheel !== null) {
			// Wheel pans the window; it never moves the selection and never wraps.
			this.#layoutWindow();
			this.#viewport.scroll(event.wheel);
			this.#layoutWindow();
			this.#hoveredIndex = this.#hoverIndexAt(line);
			return;
		}
		if (event.motion) {
			this.#hoveredIndex = this.#hoverIndexAt(line);
			return;
		}
		if (!event.leftClick) return;
		const index = this.#hoverIndexAt(line);
		const item = index !== null ? this.#menu.visibleItems[index] : undefined;
		if (index === null || !item) return;
		// ModelBrowserSource idiom: click selects, click-again activates.
		if (index === this.#menu.selectedIndex) {
			this.onActivate?.(item);
		} else if (this.#menu.setSelectedIndex(index)) {
			this.#ensureSelectedVisible();
			this.onSelectionChange?.(this.getSelected());
		}
	}
	/** Drop the hover band. Hosts call this when the pointer leaves the browser pane. */
	clearHover(): void {
		this.#hoveredIndex = null;
	}

	/** List index under a frame-local row, or null when off-list or on a disabled row. */
	#hoverIndexAt(line: number): number | null {
		const listLine = line - LIST_ROW_START;
		if (listLine < 0 || listLine >= this.#windowCount) return null;
		const index = this.#windowStart + listLine;
		const item = this.#menu.visibleItems[index];
		if (!item || this.#isDisabled(item)) return null;
		return index;
	}

	#perfFor(item: ModelBrowserItem): MeasuredPerf | undefined {
		if (this.#performance.samples.size === 0) return undefined;
		return this.#performance.get(item.selector, this.#settings.serviceTierFor?.(item.model));
	}

	/** Catalog metric cells of a row, formatted once per model and theme. */
	#metricCellsFor(item: ModelBrowserItem): MetricCells {
		const cached = this.#metricCells.get(item);
		if (cached?.model === item.model && cached.theme === theme) return cached;
		this.#noteCreditChange(item.model);
		const intelligence = formatIntelligence(item.model);
		const ctx = formatContext(item.model, this.#settings.effectiveContextWindowFor?.(item.model));
		const cost = formatCostPair(item.model);
		const cells: MetricCells = {
			model: item.model,
			theme,
			intelligence,
			intelligenceWidth: visibleWidth(intelligence),
			ctx,
			ctxWidth: visibleWidth(ctx),
			cost,
			costWidth: visibleWidth(cost),
		};
		this.#metricCells.set(item, cells);
		return cells;
	}

	/** Measured TPS/TTFT, falling back to the catalog TPS as an estimated `~118t/s`. */
	#perfCell(item: ModelBrowserItem, mode: PerfMode): string {
		if (mode === "off") return "";
		const measured = this.#perfFor(item);
		if (measured) {
			const tps = formatTps(measured.perf.tps);
			const tier = measured.tier ? ` ${measured.tier}` : "";
			if (mode === "full" && measured.perf.ttftMs !== null) {
				return `${formatTtft(measured.perf.ttftMs)} ${tps}${tier}`;
			}
			return `${tps}${tier}`;
		}
		const tps = item.model.tps;
		return tps != null && Number.isFinite(tps) && tps > 0 ? `~${formatTps(tps)}` : "";
	}

	#renderRow(
		item: ModelBrowserItem,
		width: number,
		selected: boolean,
		hovered: boolean,
		ctxWidth: number,
		costWidth: number,
		intelligenceWidth: number,
		perfWidth: number,
		discoveryWidth: number,
		metrics: MetricCells | undefined,
		perfCell: string,
	): string {
		if (item.id === "separator") {
			const label = this.#availabilitySectionLabel(item);
			if (label) {
				const title = truncateToWidth(`  ─ ${label} `, width);
				return theme.fg("muted", title + "─".repeat(Math.max(0, width - visibleWidth(title))));
			}
			const dashCount = Math.max(0, width - 4);
			const line = theme.fg("muted", "─".repeat(dashCount));
			return `  ${line}  `;
		}
		if (!metrics) return "";
		const overContext = this.isOverContext(item);
		const prefix = selected && this.#focused ? `${theme.fg("accent", theme.nav.cursor)} ` : "  ";
		const providerPrefix = this.#showProvider ? theme.fg("dim", `${item.provider}/`) : "";
		const name = item.labelColor
			? theme.fg(item.labelColor, item.id)
			: selected
				? theme.fg("accent", item.id)
				: item.id;
		const currentMark =
			item.selector === this.#currentSelector ? ` ${theme.fg("success", theme.status.enabled)}` : "";
		const overLimit = overContext
			? ` ${t("overlaysModel.browser.warning.row", { icon: theme.status.disabled, limit: formatNumber(item.model.contextWindow ?? 0).toLowerCase() })}`
			: "";
		const star = item.discovery ? theme.fg(item.discovery.color, `${theme.symbol("provenance.star")} `) : "";
		const unavailable = item.discovery?.unavailable
			? ` ${theme.fg("muted", t("overlaysModel.browser.unavailable"))}`
			: "";
		let left = `${prefix}${star}${providerPrefix}${name}${currentMark}${overLimit}${unavailable}`;

		// Metric columns collapse when empty or when the row needs room for its name.
		const cols: string[] = [];
		if (intelligenceWidth > 0) cols.push(theme.fg("dim", padLeftVisible(metrics.intelligence, intelligenceWidth)));
		if (perfWidth > 0) cols.push(theme.fg("dim", padLeftVisible(perfCell, perfWidth)));
		if (ctxWidth > 0) cols.push(theme.fg("dim", padLeftVisible(metrics.ctx, ctxWidth)));
		if (costWidth > 0) cols.push(theme.fg("dim", padLeftVisible(metrics.cost, costWidth)));
		if (discoveryWidth > 0) cols.push(theme.fg("dim", padLeftVisible(item.discovery?.date ?? "", discoveryWidth)));
		const metaWidth = metaColumnsWidth([intelligenceWidth, perfWidth, ctxWidth, costWidth, discoveryWidth]);
		const available = Math.max(1, width - metaWidth - (cols.length > 0 ? 1 : 0));
		left = truncateToWidth(left, available);
		const gap = Math.max(0, available - visibleWidth(left));

		const reason = this.#availabilityReason(item);
		const room = gap - 4;
		const clipped = reason && room >= 3 ? truncateToWidth(reason, room) : "";
		if (overContext) {
			// Keep the cursor and availability reason visible while dimming model facts.
			left = `${prefix}${star}${theme.fg("dim", Bun.stripANSI(left).slice(Bun.stripANSI(prefix + star).length))}`;
		}
		const middle = clipped
			? `  ${theme.fg("error", clipped)}${" ".repeat(gap - 2 - visibleWidth(clipped))}`
			: " ".repeat(gap);
		let line = cols.length > 0 ? `${left}${middle} ${cols.join("  ")}` : `${left}${middle}`;
		// The bg band is reserved for the mouse: it marks hover, nothing else.
		// Keyboard selection is the cursor glyph + accent name.
		if (hovered) {
			line = theme.bg("selectedBg", line);
		}
		return line;
	}

	#detailLines(width: number): [string, string] {
		const selected = this.getSelected();
		if (!selected) return ["", ""];
		const model = selected.model;

		const facts: string[] = [model.name];
		// Upstream badges sit next to the name; the provider blurb goes last so
		// width truncation eats prose before context, cost, or perf facts.
		if (model.isNew) facts.push(t("overlaysModel.browser.badge.new"));
		if (model.isBeta) facts.push("beta");
		if (model.isRecommended) facts.push(t("overlaysModel.browser.badge.recommended"));
		if (model.contextWindow)
			facts.push(
				t("overlaysModel.browser.fact.context", { tokens: formatNumber(model.contextWindow).toLowerCase() }),
			);
		if (model.maxTokens)
			facts.push(t("overlaysModel.browser.fact.output", { tokens: formatNumber(model.maxTokens).toLowerCase() }));
		facts.push(formatCostDetail(model));
		if (model.reasoning) facts.push(t("overlaysModel.browser.badge.reasoning"));
		if (model.input.includes("image")) facts.push(t("overlaysModel.browser.badge.vision"));
		const intelligence = formatIntelligence(model);
		if (intelligence) facts.push(intelligence);
		const measured = this.#perfFor(selected);
		if (measured) {
			facts.push(`~${formatTps(measured.perf.tps)}${measured.tier ? ` ${measured.tier}` : ""}`);
			if (measured.perf.ttftMs !== null) facts.push(`${formatTtft(measured.perf.ttftMs)} ttft`);
		} else if (model.tps != null && Number.isFinite(model.tps) && model.tps > 0) {
			facts.push(`~${formatTps(model.tps)}`);
		}
		// Last fact before prose, so narrow widths cut it before capability and perf facts.
		const nextCredits = nextCreditRateNote(model);
		if (nextCredits) facts.push(nextCredits);
		if (model.description) {
			const description = formatDescription(model.description);
			if (description) facts.push(description);
		}
		const line1 = truncateToWidth(theme.fg("muted", `  ${facts.join(" · ")}`), width);

		if (this.isOverContext(selected)) {
			const warning = `  ${t("overlaysModel.browser.warning.detail", { icon: theme.status.disabled, context: formatNumber(this.#currentContextTokens).toLowerCase(), limit: formatNumber(model.contextWindow ?? 0).toLowerCase() })}`;
			return [line1, truncateToWidth(theme.fg("warning", warning), width)];
		}

		const chips: string[] = [];
		if (selected.selector === this.#currentSelector) {
			chips.push(theme.fg("success", t("overlaysModel.browser.currentMark", { icon: theme.status.enabled })));
		}
		const seen = new Set<string>();
		const pushRole = (role: string) => {
			if (seen.has(role)) return;
			seen.add(role);
			const assignment = this.#roles[role];
			if (!assignment || !modelsAreEqual(assignment.model, model)) return;
			if (this.#settings.getRoleInfo(role).hidden) return;
			chips.push(formatRoleChip(role, assignment, this.#settings));
		};
		for (const role of MODEL_ROLE_IDS) pushRole(role);
		for (const role in this.#roles) pushRole(role);
		const line2 = chips.length > 0 ? truncateToWidth(`  ${chips.join(theme.fg("dim", " · "))}`, width) : "";
		return [line1, line2];
	}

	render(width: number): string[] {
		this.#syncAvailability();
		this.#syncLabelsLocale();
		this.#syncContextRevision();
		this.#syncCreditClock();
		const lines: string[] = [];

		lines.push(this.#search.render(width, { muted: value => theme.fg("muted", value), showRegexError: false }));
		const state = this.listState;
		const window = this.#layoutWindow();
		const first = state ? undefined : this.#menu.visibleItems[window.startIndex];
		const firstSection = first?.provider ? this.#availabilitySectionLabel(first) : undefined;
		lines.push(firstSection ? truncateToWidth(theme.fg("muted", `  ${firstSection}`), width) : "");

		const startIndex = this.#windowStart;
		const endIndex = startIndex + this.#windowCount;

		if (state) {
			const indent = width > 2 ? "  " : "";
			const rows = width > 0 ? wrapTextWithAnsi(state.text, width - indent.length) : [];
			const count = Math.min(rows.length, this.#maxVisible);
			const color = state.kind === "error" ? "error" : "muted";
			for (let i = 0; i < count; i++) {
				const suffix = i === count - 1 && count < rows.length ? "…" : "";
				lines.push(theme.fg(color, truncateToWidth(`${indent}${rows[i]}${suffix}`, width)));
			}
			for (let i = count; i < this.#maxVisible; i++) lines.push("");
		} else {
			// Per-window column widths keep the metadata block aligned without
			// scanning the entire catalog on every render.
			let ctxWidth = 0;
			let costWidth = 0;
			const perfMode: PerfMode = width >= PERF_FULL_MIN_WIDTH ? "full" : width >= PERF_TPS_MIN_WIDTH ? "tps" : "off";
			let intelligenceWidth = 0;
			let perfWidth = 0;
			let discoveryWidth = 0;
			const visible = this.#menu.visibleItems;
			const windowMetrics: MetricCells[] = [];
			const windowPerf: string[] = [];
			for (let i = startIndex; i < endIndex; i++) {
				const item = visible[i];
				if (!item) continue;
				if (this.#isDisabled(item)) continue;
				const metrics = this.#metricCellsFor(item);
				const perfCell = this.#perfCell(item, perfMode);
				windowMetrics[i - startIndex] = metrics;
				windowPerf[i - startIndex] = perfCell;
				ctxWidth = Math.max(ctxWidth, metrics.ctxWidth);
				costWidth = Math.max(costWidth, metrics.costWidth);
				if (perfMode !== "off") {
					intelligenceWidth = Math.max(intelligenceWidth, metrics.intelligenceWidth);
				}
				perfWidth = Math.max(perfWidth, visibleWidth(perfCell));
				if (item.discovery) discoveryWidth = Math.max(discoveryWidth, visibleWidth(item.discovery.date));
			}
			// Preserve a readable name and prioritize the discovery date in its dedicated scope.
			const nameRoom = () =>
				width - 2 - metaColumnsWidth([intelligenceWidth, perfWidth, ctxWidth, costWidth, discoveryWidth]);
			if (nameRoom() < MIN_NAME_WIDTH) costWidth = 0;
			if (nameRoom() < MIN_NAME_WIDTH) ctxWidth = 0;
			if (discoveryWidth > 0) {
				if (nameRoom() < MIN_NAME_WIDTH) perfWidth = 0;
				if (nameRoom() < MIN_NAME_WIDTH) intelligenceWidth = 0;
				if (nameRoom() < MIN_NAME_WIDTH) discoveryWidth = 0;
			}

			const rows: string[] = [];
			for (let i = startIndex; i < endIndex; i++) {
				const item = visible[i];
				if (!item) continue;
				rows.push(
					this.#renderRow(
						item,
						width - 1,
						i === this.#menu.selectedIndex,
						i === this.#hoveredIndex,
						ctxWidth,
						costWidth,
						intelligenceWidth,
						perfWidth,
						discoveryWidth,
						windowMetrics[i - startIndex],
						windowPerf[i - startIndex] ?? "",
					),
				);
			}
			const clippedRows =
				window.lineOffset === 0 && rows.length <= this.#maxVisible
					? rows
					: rows.slice(window.lineOffset, window.lineOffset + this.#maxVisible);
			const scrollView = new ScrollView(clippedRows, {
				height: clippedRows.length,
				scrollbar: "auto",
				totalRows: window.totalRows,
				theme: { track: t => theme.fg("muted", t), thumb: t => theme.fg("accent", t) },
			});
			scrollView.setScrollOffset(window.rowOffset);
			lines.push(...scrollView.render(width));
			for (let i = clippedRows.length; i < this.#maxVisible; i++) lines.push("");
		}

		lines.push("");
		const [detail1, detail2] = this.#detailLines(width);
		lines.push(detail1);
		lines.push(detail2);
		return lines;
	}

	invalidate(): void {}

	/** Called for every listed model and before a row is memoized: its credit rate changes at its next dated card. */
	#noteCreditChange(model: Model): void {
		const at = getFactoryDroidCreditRate(model)?.next?.at;
		if (at !== undefined && at < this.#nextCreditChange) this.#nextCreditChange = at;
	}

	/**
	 * A dated credit rate took effect since rows were memoized: rebuild every
	 * memoized row, and re-rank the list, whose `free` search word follows the
	 * rate too.
	 */
	#syncCreditClock(): void {
		if (Date.now() < this.#nextCreditChange) return;
		this.#nextCreditChange = Number.POSITIVE_INFINITY;
		this.#metricCells = new WeakMap();
		this.#pickerPreview = undefined;
		this.#bumpPickerEpoch();
		this.#ranker = undefined;
		this.#menu.setItems(this.#menu.items);
		for (const item of this.#menu.items) {
			if (item.id !== "separator") this.#noteCreditChange(item.model);
		}
	}

	#bumpNativeEpoch(): void {
		this.#nativeEpoch++;
		this.#itemNodes.clear();
	}

	/** Perf and over-context flags feed both the generic rows and the picker rows. */
	#bumpPickerEpoch(): void {
		this.#bumpNativeEpoch();
		// Rows are rebuilt on the next read; equal ones keep their identity (see #pickerItem).
		this.#pickerEpoch++;
	}

	#contextRevision = -1;
	#labelsLocale = getLocale();
	#localizedPickerColumns = MODEL_PICKER_COLUMNS.map(column => ({ ...column }));
	#syncLabelsLocale(): void {
		const locale = getLocale();
		if (locale === this.#labelsLocale) return;
		this.#labelsLocale = locale;
		this.#localizedPickerColumns = MODEL_PICKER_COLUMNS.map(column => ({ ...column }));
		this.#metricCells = new WeakMap();
		this.#pickerOrder = undefined;
		this.#bumpPickerEpoch();
	}

	#syncContextRevision(): void {
		if (this.#contextRevision === this.#settings.revision) return;
		this.#contextRevision = this.#settings.revision;
		this.#metricCells = new WeakMap();
		this.#bumpPickerEpoch();
	}

	/**
	 * `col[search row, list, detail]`: the query field (the embedded `Input`),
	 * every visible model as a keyed `item` (the terminal virtualizes and
	 * scrolls), and the selection's facts and role chips.
	 */
	describe(): NativeNode {
		this.#syncAvailability();
		this.#syncLabelsLocale();
		this.#syncContextRevision();
		this.#syncCreditClock();
		this.#nativeSearch ??= row([text([span(theme.symbol("icon.search"), "muted")]), this.#search.input], {
			gap: "sm",
			align: "center",
		});
		const list = this.#describeList();
		const detail = this.#describeDetail();
		const root = this.#nativeRoot;
		if (root?.list === list && root.detail === detail) return root.node;
		const node = col([this.#nativeSearch, list, detail], { gap: "sm" });
		this.#nativeRoot = { list, detail, node };
		return node;
	}

	/** List `select`/`activate` on a model = highlight it, then Enter. */
	handleNativeEvent(event: NativeUiEvent): void {
		if ((event.type !== "select" && event.type !== "activate") || event.key !== "list") return;
		if (this.#searchError()) return;
		const index = this.#menu.visibleItems.findIndex(item => item.selector === event.item);
		const item = this.#menu.visibleItems[index];
		if (!item || this.#isDisabled(item)) return;
		if (this.#menu.setSelectedIndex(index)) {
			this.#ensureSelectedVisible();
			this.onSelectionChange?.(this.getSelected());
		}
		this.onActivate?.(item);
	}

	#describeList(): NativeNode {
		const items = this.#searchError() ? NO_MODEL_ROWS : this.#menu.visibleItems;
		let cached = this.#nativeList;
		if (cached?.items !== items || cached.epoch !== this.#nativeEpoch) {
			const children = items.map(item => this.#describeItem(item));
			const heading = this.#availabilitySectionLabel(items[0]);
			if (heading) children.unshift(node("text", { spans: [span(heading, "muted")] }, undefined, "section:heading"));
			cached = { items, epoch: this.#nativeEpoch, children };
			this.#nativeList = cached;
		}
		const selected = this.getSelected()?.selector ?? null;
		const filter = this.query.trim();
		const state = this.listState;
		const stateKey = state ? `${state.kind}\0${state.text}` : "";
		const prev = this.#nativeListNode;
		if (
			prev?.children === cached.children &&
			prev.selected === selected &&
			prev.filter === filter &&
			prev.stateKey === stateKey
		) {
			return prev.node;
		}
		const listNode = node(
			"list",
			{
				role: "omp.model-browser.list",
				selected,
				filter: filter || undefined,
				empty: state ? [span(state.text, state.kind === "error" ? "error" : "muted")] : undefined,
				virtual: true,
				grow: 1,
			},
			cached.children,
			"list",
		);
		this.#nativeListNode = { children: cached.children, selected, filter, stateKey, node: listNode };
		return listNode;
	}

	#availabilitySectionLabel(item: ModelBrowserItem | undefined): string | undefined {
		if (!this.#availability || this.query.trim() || !item || item.discovery) return undefined;
		if (this.#isDisabled(item)) {
			return item.selector === "separator:unavailable"
				? t("overlaysModel.browser.unavailableOrRecentlyFailed")
				: t("overlaysModel.browser.models");
		}
		if (!item.provider) return undefined;
		if (this.#isRecentOrRole(item)) return t("overlaysModel.browser.recent");
		return this.#availabilityReason(item)
			? t("overlaysModel.browser.unavailableOrRecentlyFailed")
			: t("overlaysModel.browser.models");
	}

	#describeItem(item: ModelBrowserItem): NativeNode {
		if (item.id === "separator") {
			const label = this.#availabilitySectionLabel(item);
			return node("rule", label ? { label } : undefined, undefined, item.selector);
		}
		const cached = this.#itemNodes.get(item.selector);
		if (cached?.item === item) return cached.node;
		this.#noteCreditChange(item.model);

		const label: TspSpan[] = [];
		if (item.discovery) label.push(span(`${theme.symbol("provenance.star")} `, item.discovery.color));
		if (this.#showProvider) label.push(span(`${item.provider}/`, "dim"));
		label.push(span(item.id, item.labelColor));
		if (item.discovery?.unavailable) label.push(span(t("overlaysModel.browser.unavailableSpaced"), "muted"));
		if (item.selector === this.#currentSelector) label.push(span(` ${theme.status.enabled}`, "success"));
		const metrics = [
			formatIntelligence(item.model),
			this.#perfCell(item, "full"),
			formatContext(item.model, this.#settings.effectiveContextWindowFor?.(item.model)),
			formatCostPair(item.model),
			item.discovery?.date,
		].filter(Boolean);
		const overContext = this.isOverContext(item);
		const reason = this.#availabilityReason(item);
		const itemNode = node(
			"item",
			{
				label,
				value: [span(metrics.join("  "), "dim")],
				detail:
					reason || overContext
						? [
								...(overContext
									? [
											span(
												t("overlaysModel.browser.warning.row", {
													icon: theme.status.disabled,
													limit: formatNumber(item.model.contextWindow ?? 0).toLowerCase(),
												}),
												"warning",
											),
										]
									: []),
								...(reason ? [span(reason, "error")] : []),
							]
						: undefined,
				tone: overContext ? "muted" : undefined,
			},
			undefined,
			item.selector,
		);
		this.#itemNodes.set(item.selector, { item, node: itemNode });
		return itemNode;
	}

	/** Facts, upstream badges, and the over-context warning or role chips for the selection. */
	#describeDetail(): NativeNode {
		const selected = this.getSelected();
		const prev = this.#nativeDetail;
		if (prev && prev.item === selected && prev.epoch === this.#nativeEpoch && prev.roles === this.#roles) {
			return prev.node;
		}

		if (selected) this.#noteCreditChange(selected.model);
		const children: NativeChild[] = [];
		if (selected) {
			const model = selected.model;
			const head: NativeChild[] = [text([span(model.name, "strong")])];
			if (model.isNew) head.push(node("badge", { text: t("overlaysModel.browser.badge.new"), tone: "accent" }));
			if (model.isBeta) head.push(node("badge", { text: "beta", tone: "warning" }));
			if (model.isRecommended)
				head.push(node("badge", { text: t("overlaysModel.browser.badge.recommended"), tone: "success" }));
			children.push(row(head, { gap: "sm", align: "center", wrap: true }));

			const facts: string[] = [];
			if (model.contextWindow)
				facts.push(
					t("overlaysModel.browser.fact.context", { tokens: formatNumber(model.contextWindow).toLowerCase() }),
				);
			if (model.maxTokens)
				facts.push(t("overlaysModel.browser.fact.output", { tokens: formatNumber(model.maxTokens).toLowerCase() }));
			facts.push(formatCostDetail(model));
			if (model.reasoning) facts.push(t("overlaysModel.browser.badge.reasoning"));
			if (model.input.includes("image")) facts.push(t("overlaysModel.browser.badge.vision"));
			const intelligence = formatIntelligence(model);
			if (intelligence) facts.push(intelligence);
			const measured = this.#perfFor(selected);
			if (measured) {
				facts.push(`~${formatTps(measured.perf.tps)}${measured.tier ? ` ${measured.tier}` : ""}`);
				if (measured.perf.ttftMs !== null) facts.push(`${formatTtft(measured.perf.ttftMs)} ttft`);
			} else if (model.tps != null && Number.isFinite(model.tps) && model.tps > 0) {
				facts.push(`~${formatTps(model.tps)}`);
			}
			const nextCredits = nextCreditRateNote(model);
			if (nextCredits) facts.push(nextCredits);
			children.push(text([span(facts.join(" · "), "muted")], { wrap: "word" }));
			const description = model.description ? formatDescription(model.description) : "";
			if (description) children.push(text([span(description, "dim")], { wrap: "word", lines: 2 }));

			if (this.isOverContext(selected)) {
				const warning = t("overlaysModel.browser.warning.detail", {
					icon: theme.status.disabled,
					context: formatNumber(this.#currentContextTokens).toLowerCase(),
					limit: formatNumber(model.contextWindow ?? 0).toLowerCase(),
				});
				children.push(text([span(warning, "warning")], { wrap: "word" }));
			} else {
				const chips: TspSpan[] = [];
				if (selected.selector === this.#currentSelector) {
					chips.push(span(t("overlaysModel.browser.currentMark", { icon: theme.status.enabled }), "success"));
				}
				const seen = new Set<string>();
				const pushRole = (role: string) => {
					if (seen.has(role)) return;
					seen.add(role);
					const assignment = this.#roles[role];
					if (!assignment || !modelsAreEqual(assignment.model, model)) return;
					if (this.#settings.getRoleInfo(role).hidden) return;
					if (chips.length > 0) chips.push(span(" · ", "dim"));
					chips.push(...roleChipSpans(role, assignment, this.#settings));
				};
				for (const role of MODEL_ROLE_IDS) pushRole(role);
				for (const role in this.#roles) pushRole(role);
				if (chips.length > 0) children.push(text(chips, { wrap: "word" }));
			}
		}
		const detailNode = node("col", { role: "omp.model-browser.detail", gap: "none" }, children, "detail");
		this.#nativeDetail = { item: selected, epoch: this.#nativeEpoch, roles: this.#roles, node: detailNode };
		return detailNode;
	}

	// ─── Picker (data-first `picker` kind) ────────────────────────────────

	/** Base rows of the current scope, before the query (the head's "of N"). */
	get baseCount(): number {
		let count = 0;
		for (const item of this.#menu.items) if (!this.#isDisabled(item)) count++;
		return count;
	}

	/** The selected row's selector, null when nothing selectable is selected. */
	get pickerSelected(): string | null {
		const selected = this.getSelected();
		return selected && !this.#isDisabled(selected) ? selected.selector : null;
	}

	/**
	 * A model picker's search field, fact columns and rows: `catalogue` (from
	 * {@link pickerItems}) in `view` order (from {@link pickerOrder}), the
	 * selection, list state, and `current` checked. Memoize hosts on its inputs
	 * plus {@link value}, {@link cursor}, {@link pickerSelected} and the list state's text.
	 */
	pickerRows(catalogue: ModelPickerCatalogue, view: ModelPickerOrder, current: string | undefined): ModelPickerRows {
		return {
			query: this.value,
			cursor: this.cursor,
			columns: this.#localizedPickerColumns,
			...catalogue,
			order: view.order,
			...(view.hits ? { hits: view.hits } : {}),
			selected: this.pickerSelected,
			...(current ? { current: [current] } : {}),
			total: this.baseCount,
			...pickerListState(this.listState),
		};
	}

	/**
	 * Picker rows for `catalogue`: the same object while the catalogue, roles
	 * and row inputs are unchanged, so typing and scope hops never resend it.
	 * A rebuilt catalogue that differs in a few rows (a provider refresh, a
	 * role moving) keeps the last whole `items` and patches it.
	 */
	pickerItems(catalogue: readonly ModelBrowserItem[]): ModelPickerCatalogue {
		this.#syncAvailability();
		this.#syncLabelsLocale();
		this.#syncContextRevision();
		this.#syncCreditClock();
		const memo = this.#pickerItems;
		if (memo?.catalogue === catalogue && memo.epoch === this.#pickerEpoch && memo.roles === this.#roles) {
			return memo.value;
		}
		const rows = catalogue.map(item => this.#pickerItem(item));
		const value = this.#patchCatalogue(rows);
		this.#pickerItems = { catalogue, epoch: this.#pickerEpoch, roles: this.#roles, value };
		return value;
	}

	#patchCatalogue(rows: readonly TspPickerItem[]): ModelPickerCatalogue {
		const base = this.#pickerBase;
		if (base) {
			const baseById = new Map(base.map(row => [row.id, row]));
			const current = new Set(rows.map(row => row.id));
			const add = rows.filter(row => baseById.get(row.id) !== row || this.#pickerPatched.has(row.id));
			const del: string[] = [];
			for (const row of base) if (!current.has(row.id)) del.push(row.id);
			for (const id of this.#pickerPatched) if (!baseById.has(id) && !current.has(id)) del.push(id);
			if (add.length + del.length === 0) return { items: base };
			// Past a quarter of the catalogue a whole resend is cheaper than the patch.
			if ((add.length + del.length) * 4 <= base.length) {
				for (const row of add) this.#pickerPatched.add(row.id);
				for (const id of del) this.#pickerPatched.add(id);
				return {
					items: base,
					...(add.length > 0 ? { itemsAdd: add } : {}),
					...(del.length > 0 ? { itemsDel: del } : {}),
				};
			}
		}
		this.#pickerBase = rows;
		this.#pickerPatched.clear();
		return { items: rows };
	}

	#pickerItem(item: ModelBrowserItem): TspPickerItem {
		const model = item.model;
		const holders = heldRoles(model, this.#roles, this.#settings);
		const held = holders
			.map(({ role, assignment }) => `${role}:${assignment.autoSelected}:${assignment.thinkingLevel}`)
			.join(",");
		const cached = this.#pickerItemCache.get(item.selector);
		if (
			cached?.model === model &&
			cached.label === item.id &&
			cached.discovery === item.discovery &&
			cached.held === held &&
			cached.epoch === this.#pickerEpoch
		) {
			return cached.value;
		}
		this.#noteCreditChange(model);
		const facts: Record<string, TspText | number> = {};
		const int = model.int != null && Number.isFinite(model.int) ? model.int : undefined;
		if (int !== undefined) facts.int = String(Math.round(int));
		const speed = this.#perfCell(item, "tps")
			.replace(/\s*t\/s\s*/, " ")
			.trim();
		if (speed) facts.speed = speed;
		const effectiveContext = this.#settings.effectiveContextWindowFor?.(model) ?? model.contextWindow;
		if (effectiveContext) {
			facts.ctx =
				effectiveContext !== model.contextWindow
					? `${formatNumber(effectiveContext).toLowerCase()}*`
					: effectiveContext;
		}
		facts.price = pickerPrice(model);
		if (item.discovery) facts.discovered = item.discovery.date;
		const badges: { text: string; tone?: "accent" | "warning" | "success"; title?: string }[] = [];
		if (item.discovery?.unavailable) badges.push({ text: t("overlaysModel.browser.unavailable"), tone: "warning" });
		if (this.isOverContext(item)) {
			badges.push({
				text: t("overlaysModel.browser.warning.short", {
					limit: formatNumber(model.contextWindow ?? 0).toLowerCase(),
				}),
				tone: "warning",
				title: t("overlaysModel.browser.warning.tooltip", {
					context: formatNumber(this.#currentContextTokens).toLowerCase(),
				}),
			});
		}
		if (model.isNew) badges.push({ text: t("overlaysModel.browser.badge.new"), tone: "accent" });
		if (model.isBeta) badges.push({ text: "beta", tone: "warning" });
		if (isFreeModel(model)) badges.push({ text: t("overlaysModel.browser.price.free"), tone: "success" });
		const chips = holders.map(({ role, assignment }) => {
			const dot = thinkingDotToken(assignment.thinkingLevel);
			return {
				text: roleChipLabel(role, this.#settings) + uiProvenanceSuffix("roles", role),
				on: !assignment.autoSelected,
				...(assignment.autoSelected ? { auto: true } : {}),
				...(dot ? { dot } : {}),
			};
		});
		// Quick-role rows (`@role`) name the role and trail the model they apply.
		const quickRole = item.provider === "" && item.id.startsWith("@");
		const role = quickRole ? item.id.slice(1) : undefined;
		const provenance = role && uiProvenance("roles", role);
		const label = this.#pickerLabel(item);
		const reason = this.#availabilityReason(item);
		const value: TspPickerItem = {
			id: item.selector,
			label:
				role && provenance
					? [span(label), span(uiProvenanceSuffix("roles", role), provenanceColor(provenance))]
					: item.discovery
						? [span(`${theme.symbol("provenance.star")} `, item.discovery.color), span(label)]
						: label,
			mark: providerMark(item.model.provider),
			mono: true,
			...(quickRole
				? { detail: `${item.model.provider}/${item.model.id}` }
				: reason
					? { detail: [span(reason, "error")] }
					: {}),
			facts,
			...(badges.length > 0 ? { badges: badges.slice(0, 3) } : {}),
			...(chips.length > 0 ? { chips } : {}),
			...this.#pickerTitle(item, int),
		};
		// Discovery re-mints Model objects for unchanged models; an equal row keeps its identity.
		const kept = cached && Bun.deepEquals(cached.value, value) ? cached.value : value;
		this.#pickerItemCache.set(item.selector, {
			model,
			label: item.id,
			discovery: item.discovery,
			held,
			epoch: this.#pickerEpoch,
			value: kept,
		});
		return kept;
	}

	/**
	 * The visible rows as picker `order`: the Recent block (recent and
	 * role-assigned models, the ANSI separator's upper side) under "Recent",
	 * then the rest per provider or under `grouping.rest`. Memoized per
	 * result list and query, so selection moves reuse it.
	 */
	pickerOrder(grouping: ModelPickerGrouping): ModelPickerOrder {
		this.#syncAvailability();
		this.#syncLabelsLocale();
		const visible = this.#searchError() ? NO_MODEL_ROWS : this.#menu.visibleItems;
		const query = this.query.trim();
		const key = `${grouping.providers}\0${grouping.rest}\0${query}`;
		const memo = this.#pickerOrder;
		if (memo?.visible === visible && memo.key === key) return memo.value;

		const split = visible.findIndex(item => this.#isDisabled(item));
		const order: (string | TspPickerGroup)[] = [];
		let count = 0;
		const pushRows = (rows: readonly ModelBrowserItem[]) => {
			for (const item of rows) {
				if (this.#isDisabled(item)) continue;
				order.push(item.selector);
				count++;
			}
		};
		const recent =
			this.#availability && !query && grouping.rest !== null
				? visible.filter(item => !this.#isDisabled(item) && this.#isRecentOrRole(item))
				: split > 0
					? visible.slice(0, split)
					: [];
		const rest =
			this.#availability && !query && grouping.rest !== null
				? visible.filter(
						item => !this.#isDisabled(item) && !this.#isRecentOrRole(item) && !this.#availabilityReason(item),
					)
				: split > 0
					? visible.slice(split + 1)
					: visible;
		const restricted =
			this.#availability && !query && grouping.rest !== null
				? visible.filter(
						item => !this.#isDisabled(item) && !this.#isRecentOrRole(item) && this.#availabilityReason(item),
					)
				: [];
		if (grouping.rest === null) {
			pushRows(visible);
		} else {
			if (recent.length > 0) {
				order.push({ group: "recent", label: t("overlaysModel.browser.recent"), count: recent.length });
				pushRows(recent);
			}
			if (grouping.providers) this.#pushProviderGroups(order, rest, pushRows);
			else {
				if (
					rest.length > 0 &&
					(recent.length > 0 || restricted.length > 0 || grouping.rest === t("overlaysModel.browser.models"))
				) {
					order.push({ group: "rest", label: grouping.rest, count: rest.length });
				}
				pushRows(rest);
			}
			if (restricted.length) {
				order.push({
					group: "unavailable",
					label: t("overlaysModel.browser.unavailableOrRecentlyFailed"),
					count: restricted.length,
				});
				pushRows(restricted);
			}
		}

		let hits: Record<string, [number, number][]> | undefined;
		if (query) {
			hits = {};
			const scoped = parseProviderScopedQuery(query);
			for (const item of visible) {
				if (this.#isDisabled(item)) continue;
				const ranges =
					scoped && providerScope(scoped.providerKey, compactModelSearchText(item.provider)) !== ProviderScope.None
						? this.#scopedPickerHits(item, scoped)
						: pickerFuzzyHits(this.#pickerLabel(item), query);
				if (ranges) {
					const offset = item.discovery ? theme.symbol("provenance.star").length + 1 : 0;
					hits[item.selector] = offset ? ranges.map(([start, end]) => [start + offset, end + offset]) : ranges;
				}
			}
		}
		const value: ModelPickerOrder = { order, hits, count };
		this.#pickerOrder = { visible, key, value };
		return value;
	}

	/** Hit ranges of a provider-scoped row: the provider part on the provider, the model part on the id. */
	#scopedPickerHits(item: ModelBrowserItem, scoped: ProviderScopedQuery): [number, number][] | undefined {
		const idHits = pickerFuzzyHits(item.id, scoped.model) ?? [];
		if (this.#pickerLabel(item) === item.id) return idHits.length > 0 ? idHits : undefined;
		const offset = item.provider.length + 1;
		const ranges = [
			...(pickerFuzzyHits(item.provider, scoped.provider) ?? []),
			...idHits.map(([start, end]): [number, number] => [start + offset, end + offset]),
		];
		return ranges.length > 0 ? ranges : undefined;
	}

	/** One group head per run of same-provider rows (the unfiltered list is provider-sorted past the Recent block). */
	#pushProviderGroups(
		order: (string | TspPickerGroup)[],
		rest: readonly ModelBrowserItem[],
		pushRows: (rows: readonly ModelBrowserItem[]) => void,
	): void {
		let start = 0;
		while (start < rest.length) {
			const provider = rest[start]!.provider;
			let end = start + 1;
			while (end < rest.length && rest[end]!.provider === provider) end++;
			order.push({ group: `provider:${provider}:${start}`, label: provider, count: end - start });
			pushRows(rest.slice(start, end));
			start = end;
		}
	}

	/**
	 * Preview children for the selection. `full` (the model hub's side pane):
	 * title, copyable id, badges, a fact grid, every role the model can fill
	 * (held ones on) and the description. `compact` (the quick picker's strip
	 * below the list): one inline fact line and the held-role chips.
	 */
	pickerPreview(mode: "full" | "compact", current?: string): readonly NativeChild[] {
		this.#syncLabelsLocale();
		this.#syncCreditClock();
		const selected = this.getSelected();
		const item = selected && !this.#isDisabled(selected) ? selected : undefined;
		const key = `${mode}\0${current ?? ""}\0${this.#settings.revision}`;
		const memo = this.#pickerPreview;
		if (
			memo !== undefined &&
			memo.item === item &&
			memo.epoch === this.#pickerEpoch &&
			memo.roles === this.#roles &&
			memo.key === key
		) {
			return memo.children;
		}
		if (item) this.#noteCreditChange(item.model);
		const children = item ? this.modelPreview(item, mode, current) : [];
		this.#pickerPreview = { item, epoch: this.#pickerEpoch, roles: this.#roles, key, children };
		return children;
	}

	/** Preview children for any model row (the hub's Roles view previews assigned models with it); unmemoized. */
	modelPreview(
		item: ModelBrowserItem,
		mode: "full" | "compact",
		current: string | undefined,
		showContextPolicy = true,
	): NativeChild[] {
		const model = item.model;
		const selector = `${model.provider}/${model.id}`;
		const measured = this.#perfFor(item);
		const ctx = model.contextWindow ?? 0;
		const out = model.maxTokens ?? 0;
		const overContext = this.isOverContext(item);
		const warning = overContext
			? text(
					[
						span(
							t("overlaysModel.browser.warning.preview", {
								context: formatNumber(this.#currentContextTokens).toLowerCase(),
								limit: formatNumber(ctx).toLowerCase(),
							}),
							"warning",
						),
					],
					{ wrap: "word" },
				)
			: undefined;
		const held = heldRoles(model, this.#roles, this.#settings);
		const roleBadge = (role: string, assignment: RoleAssignment | undefined): NativeNode => {
			const info = this.#settings.getRoleInfo(role);
			const level =
				assignment && assignment.thinkingLevel !== ThinkingLevel.Inherit
					? getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label
					: undefined;
			return node("badge", {
				text: roleChipLabel(role, this.#settings) + uiProvenanceSuffix("roles", role),
				...(assignment ? { tone: assignment.autoSelected ? "muted" : "accent" } : {}),
				title: assignment
					? `${info.name}${assignment.autoSelected ? t("overlaysModel.browser.role.autoSelected") : ""}${level ? t("overlaysModel.browser.role.thinking", { level }) : ""}`
					: t("overlaysModel.browser.role.notAssigned", { role: info.name }),
			});
		};

		if (mode === "compact") {
			const facts: { k: TspText; v: TspText }[] = [];
			if (ctx > 0)
				facts.push({ k: t("overlaysModel.browser.preview.ctxShort"), v: formatNumber(ctx).toLowerCase() });
			if (out > 0)
				facts.push({ k: t("overlaysModel.browser.preview.outShort"), v: formatNumber(out).toLowerCase() });
			facts.push({
				k: t("overlaysModel.browser.preview.priceShort"),
				v: isFreeModel(model) ? t("overlaysModel.browser.price.free") : formatCostDetail(model),
			});
			const nextCredits = nextCreditRateNote(model);
			if (nextCredits) facts.push({ k: t("overlaysModel.browser.preview.then"), v: nextCredits });
			facts.push({
				k: t("overlaysModel.browser.badge.reasoning"),
				v: model.reasoning ? t("overlaysModel.browser.yes") : t("overlaysModel.browser.no"),
			});
			const children: NativeChild[] = [node("kv", { items: facts, layout: "inline" })];
			const chips: NativeChild[] = [];
			if (item.selector === current)
				chips.push(node("badge", { text: t("overlaysModel.browser.badge.current"), tone: "success" }));
			for (const { role, assignment } of held) chips.push(roleBadge(role, assignment));
			if (chips.length > 0) children.push(row(chips, { gap: "xs", wrap: true }));
			if (warning) children.push(warning);
			return children;
		}

		const children: NativeChild[] = [
			text(model.name, { role: "omp.picker.title" }),
			text([span(selector, "mono")], {
				actions: { click: "copy" },
				title: t("overlaysModel.browser.preview.copyModelId"),
				truncate: "middle",
			}),
		];
		const badges: NativeChild[] = [];
		if (item.selector === current)
			badges.push(node("badge", { text: t("overlaysModel.browser.badge.current"), tone: "success" }));
		if (model.isNew) badges.push(node("badge", { text: t("overlaysModel.browser.badge.new"), tone: "accent" }));
		if (model.isBeta) badges.push(node("badge", { text: "beta", tone: "warning" }));
		if (model.isRecommended)
			badges.push(node("badge", { text: t("overlaysModel.browser.badge.recommended"), tone: "success" }));
		if (model.reasoning) badges.push(node("badge", { text: t("overlaysModel.browser.badge.reasoning") }));
		if (model.input.includes("image")) badges.push(node("badge", { text: t("overlaysModel.browser.badge.vision") }));
		if (badges.length > 0) children.push(row(badges, { gap: "xs", wrap: true }));

		const speed: string[] = [];
		if (measured) {
			speed.push(
				`${formatTps(measured.perf.tps).replace("t/s", " t/s")}${measured.tier ? ` ${measured.tier}` : ""}`,
			);
			if (measured.perf.ttftMs !== null) speed.push(`${formatTtft(measured.perf.ttftMs).replace("s", " s")} TTFT`);
			speed.push(
				measured.perf.samples === 1
					? t("overlaysModel.browser.preview.sample", { count: measured.perf.samples })
					: t("overlaysModel.browser.preview.samples", { count: measured.perf.samples }),
			);
		} else if (model.tps != null && Number.isFinite(model.tps) && model.tps > 0) {
			speed.push(
				t("overlaysModel.browser.preview.catalogSpeed", { speed: formatTps(model.tps).replace("t/s", " t/s") }),
			);
		}
		const facts: { k: TspText; v: TspText }[] = [];
		const fact = (k: string, v: string | undefined) => {
			if (v) facts.push({ k: [span(k, "muted")], v: [span(v, "mono")] });
		};
		fact(t("overlaysModel.browser.preview.context"), ctx > 0 ? ctx.toLocaleString("en-US") : undefined);
		const effectiveContext = showContextPolicy ? this.#settings.effectiveContextWindowFor?.(model) : undefined;
		if (effectiveContext !== undefined && effectiveContext !== ctx)
			fact(
				t("overlaysModel.browser.preview.effectiveContext"),
				t("overlaysModel.browser.preview.budget", { context: effectiveContext.toLocaleString("en-US") }),
			);
		const compaction = showContextPolicy ? this.#settings.compactionPointFor?.(model) : undefined;
		if (compaction) {
			const value =
				compaction.tokens === undefined
					? t("overlaysModel.browser.preview.off")
					: `${compaction.tokens.toLocaleString("en-US")}${compaction.basis !== undefined ? ` · ${compaction.basis}` : ""}`;
			facts.push({
				k: [span(t("overlaysModel.browser.preview.compactsAt"), "muted")],
				v: [span(value, "mono"), span(` · ${compaction.source}`, "dim")],
			});
		}
		fact(t("overlaysModel.browser.preview.maxOutput"), out > 0 ? out.toLocaleString("en-US") : undefined);
		fact(
			t("overlaysModel.browser.preview.price"),
			isFreeModel(model)
				? t("overlaysModel.browser.price.free")
				: (formatSpeechCost(model) ?? t("overlaysModel.browser.price.perMillion", { price: previewPrice(model) })),
		);
		fact(t("overlaysModel.browser.preview.speed"), speed.length > 0 ? speed.join(" · ") : undefined);
		fact(
			t("overlaysModel.browser.preview.intelligence"),
			model.int != null && Number.isFinite(model.int) ? String(Math.round(model.int)) : undefined,
		);
		fact(
			t("overlaysModel.browser.preview.input"),
			model.input
				.map(input =>
					input === "text"
						? t("overlaysModel.browser.modality.text")
						: input === "image"
							? t("overlaysModel.browser.modality.image")
							: input,
				)
				.join(" · "),
		);
		fact(
			t("overlaysModel.browser.preview.reasoning"),
			model.reasoning ? t("overlaysModel.browser.yes") : t("overlaysModel.browser.no"),
		);
		children.push(node("kv", { items: facts }));
		if (warning) children.push(warning);

		const heldBy = new Map(held.map(entry => [entry.role, entry.assignment]));
		const roleBadges: NativeChild[] = [];
		for (const role of this.#settings.knownRoleIds) {
			const info = this.#settings.getRoleInfo(role);
			if (info.hidden || !info.accepts(model)) continue;
			roleBadges.push(roleBadge(role, heldBy.get(role)));
		}
		if (roleBadges.length > 0) {
			children.push(
				node("section", { head: t("overlaysModel.browser.preview.roles") }, [
					row(roleBadges, { gap: "xs", wrap: true }),
				]),
			);
		}
		const description = model.description ? sanitizeText(model.description).trim() : "";
		if (description) children.push(md(description));
		return children;
	}

	/** A picker row click: `select` highlights it, `activate` also runs Enter's path. False when not a visible row. */
	routePickerItem(selector: string, activate: boolean): boolean {
		if (this.#searchError()) return false;
		const index = this.#menu.visibleItems.findIndex(item => item.selector === selector);
		const item = this.#menu.visibleItems[index];
		if (!item || this.#isDisabled(item)) return false;
		if (this.#menu.setSelectedIndex(index)) {
			this.#ensureSelectedVisible();
			this.onSelectionChange?.(this.getSelected());
		}
		if (activate) this.onActivate?.(item);
		return true;
	}
}
