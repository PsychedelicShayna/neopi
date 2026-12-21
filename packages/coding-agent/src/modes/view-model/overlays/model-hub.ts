import type { CredentialsApi, KeysApi, Model } from "@oh-my-pi/pi-ai";
import { type ConfiguredThinkingLevel } from "../../../utils/render-utils";
import type { ModelBrowserRegistry, ModelBrowserSource } from "./model-browser";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ThinkingEffort } from "@oh-my-pi/pi-catalog/effort";
import type { KeyId } from "../../../config/keybindings/key-id";
import type { ModelFolderRules } from "./model-folder-rules";
import type { ModelOverridesHost } from "./model-overrides";

export type HubEffortSelection =
	| { mode: "inherit" }
	| { mode: "fixed"; level: ThinkingLevel }
	| { mode: "auto"; allowed?: ThinkingEffort[]; selector?: string };
export interface HubEffortRule {
	selector: string;
	allowed: ThinkingEffort[];
}

export interface HubContextRule {
	selector: string;
	limit: number | string;
}

export interface HubModelFolder {
	readonly name: string;
	readonly models: readonly string[];
	readonly rules?: ModelFolderRules;
}

export interface HubModelVariantDraft {
	/** Omitted on creation; the host assigns the stable ID. */
	readonly id?: string;
	readonly name: string;
	readonly baseModel: string;
	readonly overrides: Readonly<Record<string, unknown>>;
}

export interface HubModelVariant extends HubModelVariantDraft {
	readonly id: string;
}

interface HubModelVariantNumberBounds {
	readonly min?: number;
	readonly max?: number;
	readonly integer?: boolean;
}

export type HubModelVariantField = {
	readonly key: string;
	readonly label: string;
	readonly validate?: (value: unknown) => string | undefined;
} & (
	| ({ readonly kind: "number" } & HubModelVariantNumberBounds)
	| ({ readonly kind: "number-list" } & HubModelVariantNumberBounds)
	| { readonly kind: "string" }
	| { readonly kind: "boolean" }
	| { readonly kind: "string-list" }
	| { readonly kind: "choice"; readonly choices: readonly string[] }
);

/** Live preferences and selector operations supplied by the host. */
export interface ModelHubSource extends ModelBrowserSource {
	readonly disabledProviders: readonly string[];
	/** Maximum age of a discovered model list before entering its provider refreshes it. */
	readonly providerRefreshStalenessMs?: number;
	readonly fallbackChains: Record<string, string[]>;
	/** Where role edits go: `session` while the session is on a model preset, else the configured storage. */
	readonly modelRoleStorage: "global" | "project" | "session";
	/** Current role-authoring scope; absent retains the embedding host's scope picker. */
	readonly editingScope?: ModelRoleSelectionScope;
	cycleScope?(): void;
	getSessionModelRole?(role: string): string | undefined;
	getRoleScopeNote?(role: string): string | undefined;
	readonly cycleOrder: readonly string[];
	getProjectModelRole(role: string): string | undefined;
	getGlobalModelRole(role: string): string | undefined;
	getModelRoleSource(role: string): "global" | "project" | "default";
	readonly effortRules: readonly HubEffortRule[];
	readonly contextRules?: readonly HubContextRule[];
	readonly modelVariants?: readonly HubModelVariant[];
	readonly modelVariantFields?: readonly HubModelVariantField[];
	readonly onSaveModelVariant?: (variant: HubModelVariantDraft) => void | Promise<void>;
	readonly onDeleteModelVariant?: (id: string) => void | Promise<void>;
	/** Saved browsing collections; independent of the role assignment being edited. */
	readonly modelFolders?: {
		readonly entries: readonly HubModelFolder[];
		save(folders: readonly HubModelFolder[]): void;
	};
	readonly newModelTierDays?: number;
	/** The policy resolver supplies actual supported levels intersected with the winning global rule. */
	permittedEfforts(model: Model): readonly ThinkingEffort[];
	getProjectRoleEffortSelection(role: string): HubEffortSelection | undefined;
	getGlobalRoleEffortSelection(role: string): HubEffortSelection | undefined;
	getRoleEffortSelection(role: string): HubEffortSelection | undefined;
	/** Explicit role context budget; undefined inherits the ordinary context limit. */
	getRoleTokenBudget?(role: string): number | undefined;
	getFallbackEffortSelection(role: string, selector: string): HubEffortSelection | undefined;
	/** Serialize a resolved role model, retaining any host-specific upstream route. */
	formatModelSelector(model: Model): string;
	/**
	 * Saved model presets (in switch order) and the one the current role setup
	 * matches, if any. Absent hosts have no presets to switch between.
	 */
	getModelPresets?(): { names: readonly string[]; active: string | undefined };
}

/** Catalog capabilities required by the model hub. */
export interface ModelHubRegistry extends ModelBrowserRegistry {
	readonly authStorage: { readonly keys: Pick<KeysApi, "source">; readonly credentials: Pick<CredentialsApi, "list"> };
	readonly modelConfig?: Pick<ModelOverridesHost, "list" | "schema" | "save" | "remove">;
	getModelSightings?(newerThan: number): ReadonlyMap<string, number>;
	getDiscoverableProviders(): string[];
	getProviderDiscoveryState(provider: string):
		| {
				optional: boolean;
				status: "idle" | "ok" | "empty" | "cached" | "unavailable" | "unauthenticated";
				fetchedAt?: number;
				error?: string;
		  }
		| undefined;
	find(provider: string, id: string): Model | undefined;
	refreshIfStale(): Promise<boolean>;
	refresh(strategy: "online" | "offline", options?: { refreshCommandCredentials?: boolean }): Promise<void>;
	refreshProvider(
		provider: string,
		strategy: "online",
		options?: { refreshCommandCredentials?: boolean },
	): Promise<void>;
	refreshDiscoverableProviders?(providerIds: string[], strategy: "online"): Promise<void>;
	refreshCatalogProvider?(providerId: string): Promise<void>;
	subscribeCatalogChanges?(listener: () => void): () => void;
}

/** A `--models` scope entry (mirrors the session's scoped model list). */
export interface ScopedModelItem {
	model: Model;
	thinkingLevel?: string;
}

export type ModelRoleSelectionScope = "global" | "project" | "session";

export interface ModelHubCallbacks {
	/** Select a model without authoring a role or changing saved preferences. */
	onPick?: (model: Model, selector: string) => void | boolean | Promise<void | boolean>;
	/** Select a temporary Task-subagent model without changing saved role preferences. */
	onPickTask?: (model: Model, selector: string) => void;
	/** Open fact sources and per-field overrides in the full model configuration UI. */
	onEditFacts?: (provider?: string, model?: Model) => void;
	/** Persist a role assignment. */
	onAssign: (
		model: Model,
		role: string,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		selector: string,
		scope?: ModelRoleSelectionScope,
		selection?: HubEffortSelection,
	) => void | boolean | Promise<void | boolean>;
	/** Return false to retain the draft if persistence fails. */
	onEffortRulesChange?: (rules: HubEffortRule[]) => boolean | void;
	/** Validate and normalize typed limits before persisting; false keeps the draft open. */
	onContextRulesChange?: (rules: HubContextRule[]) => boolean | void;
	/** Clear a configured role back to auto-selection. */
	onUnassign: (role: string, scope?: ModelRoleSelectionScope) => void;
	/** Persist the selected role's description. Return false to retain its draft. */
	onRoleDescriptionChange?: (role: string, description: string) => boolean | void;
	/** Edit the existing roleSettings.<role>["compaction.thresholdTokens"] value. */
	onRoleTokenBudgetChange?: (role: string, value: number | undefined) => boolean | void;
	/** Persist a chain and its per-entry effort selections as one mutation. */
	onFallbackChainChange?: (
		role: string,
		chain: string[],
		effort?: { selector: string; selection: HubEffortSelection },
		copiedSelections?: Readonly<Record<string, HubEffortSelection>>,
	) => boolean | void;
	/** Rename a chain and its per-entry effort selections atomically. False retains the draft. */
	onFallbackChainKeyChange?: (previousKey: string, key: string) => boolean | void;
	/** Locked provider activation: forward to the /login flow. */
	onLoginRequest?: (providerId: string) => void;
	onDefineMixture?: (name?: string) => void;
	/** Open a provider's `manage-url`, where the user turns its access on or off at the host. */
	onManageAccess?: (url: string) => void;
	/** Pick the mark a provider shows in Tern's pickers (`providerIcons.<id>` in models.yml). */
	onPickProviderIcon?: (providerId: string) => void;
	/** Returns the rebuilt `--models` scope for the hub to list; `undefined` keeps the current one. */
	onCatalogRefreshed?: (
		providerId?: string,
	) => ReadonlyArray<ScopedModelItem> | undefined | Promise<ReadonlyArray<ScopedModelItem> | undefined>;
	/** Save the current role assignments and default thinking level as a named model preset. */
	onSavePreset?: (name: string) => void;
	/**
	 * Apply a saved model preset (ctrl+←/→ or p/⇧P in the Roles view) and report
	 * the outcome itself. A switch that writes nothing (a refused preset) still
	 * advances the hub's preset cursor, so the next press moves past it.
	 */
	onSwitchPreset?: (name: string) => void | Promise<void>;
	/** Persist a new quick-switch cycle order (the ctrl+p role cycle). */
	onCycleOrderChange?: (order: string[]) => void;
	/**
	 * Persist typed text as `model`'s own compaction limit: a token base the
	 * policy scales (`400k`), a fixed trigger (`f400k`), a percentage (`80%`), or
	 * empty to reset. Rejected input returns `{ kind: "error" }`; input that
	 * needs acknowledgement (one that opens the extended window) returns
	 * `{ kind: "confirm" }` until called again with the same text and
	 * `confirmed`. Either keeps the field open.
	 */
	onCompactionPointChange?: (
		model: Model,
		input: string,
		confirmed: boolean,
	) => CompactionPointChangeResult | undefined;
	/**
	 * One short line on where `model` would compact with the typed limit
	 * (`compacts at 340K · 85% of 400K base`), shown beside the field while
	 * typing; undefined for input that does not parse or fit.
	 */
	previewCompactionPoint?: (model: Model, input: string) => string | undefined;
	onCancel: () => void;
	/** Edit the file backing the active config view and reload it before resolving. */
	onOpenConfigFile?: (
		section: "roles" | "effort" | "context" | "overrides",
		scope?: ModelRoleSelectionScope,
	) => Promise<void>;
}

/** Why {@link ModelHubCallbacks.onCompactionPointChange} kept the field open. */
export type CompactionPointChangeResult = { kind: "error"; message: string } | { kind: "confirm"; message: string };

export interface ModelHubOptions {
	/** Browse recent models and providers without any role or policy editing. */
	sessionOnly?: boolean;
	vim?: boolean;
	/** Preselect this provider's sidebar entry (e.g. when reopening after /login). */
	initialProviderId?: string;
	/** `provider/id` of the session's model, marked current in the native picker. */
	currentSelector?: string;
	/** The session picker shortcut, repeated to toggle the temporary Task target. */
	taskModeKeys?: readonly KeyId[];
	/** Effective Task override, or the session model when Task inherits it. */
	taskSelector?: string;
	/** Provider entries available even before their first model exists. */
	pinnedProviders?: ReadonlyArray<{ id: string; label: string; action: { label: string; onSelect: () => void } }>;
}
