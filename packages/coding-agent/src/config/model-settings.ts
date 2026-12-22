/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, effect, operatorValue, type ScopeLike, type SettingValueOf } from "./registry";
import type { AuthAccountPolicies } from "@oh-my-pi/pi-ai/auth-storage";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { authProviders, providerDisabledReason } from "@oh-my-pi/pi-catalog/compat/auth";
import type { cfgDefaultThinkingLevel } from "../session/settings";
import type { HubModelFolder } from "../modes/view-model/overlays/model-hub";
import { validateModelFolderRules } from "../modes/view-model/overlays/model-folder-rules";

/** Display metadata for one model tag. */
export interface ModelTagDef {
	name: string;
	description?: string;
	color?: string;
	/** If true, the role is functional but not shown in the model selector UI. */
	hidden?: boolean;
}

/** Model tags keyed by tag id (`modelTags`). */
export type ModelTagsSettings = Record<string, ModelTagDef>;

/**
 * One saved model preset (`modelPresets.<name>`): the role assignments and default thinking level
 * captured by `/modelpreset save` or the model hub. A session on it takes these over `modelRoles`;
 * a `null` role is unset even where config assigns it, and roles the preset leaves out come from config.
 */
export interface ModelPreset {
	modelRoles: Record<string, string | null>;
	/** `defaultThinkingLevel` at save time; absent in hand-written presets that leave it alone. */
	defaultThinkingLevel?: SettingValueOf<typeof cfgDefaultThinkingLevel>;
}

/**
 * The model preset a session is on, recorded in its session file: `modelPresets.<preset>` as it is
 * now, under the session's own edits not yet saved back with `/modelpreset save`: `roles` (`null`
 * unsets a role) and `defaultThinkingLevel`.
 */
export interface SessionModelPreset {
	preset: string;
	roles?: Record<string, string | null>;
	defaultThinkingLevel?: SettingValueOf<typeof cfgDefaultThinkingLevel>;
}

/** Whether the session holds edits of its own over its preset (see {@link SessionModelPreset}). */
export function hasSessionModelPresetEdits(preset: SessionModelPreset): boolean {
	return preset.roles !== undefined || preset.defaultThinkingLevel !== undefined;
}

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_CYCLE_ORDER: string[] = ["smol", "default", "slow"];
const EMPTY_MODEL_TAGS_RECORD: ModelTagsSettings = {};
const EMPTY_MODEL_PRESETS_RECORD: Record<string, ModelPreset> = {};
const EMPTY_AUTH_ACCOUNT_POLICIES: AuthAccountPolicies = [];

// Auth broker — credentials proxied through a remote `npi auth-broker serve`
// host. Hidden from the UI; populate via env vars or hand-edited config.yml. Env takes
// precedence so per-machine overrides remain trivial. The connection itself is resolved by
// `@oh-my-pi/pi-ai/auth-broker/discover` from env + global config.yml only (project layers
// never redirect credentials); these definitions own validation, CLI, and `cfg://` display.
export const cfgAuthBrokerUrl = register({
	id: "auth.broker.url",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_URL",
});

export const cfgAuthBrokerToken = register({
	id: "auth.broker.token",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_TOKEN",
	credential: true,
});

/**
 * Force sealing new credentials in this machine's agent.db under a master key kept in the OS
 * credential vault on or off. Unset, a store keeps its mode: encrypted stays encrypted, plaintext
 * stays plaintext, and a fresh store encrypts when the vault answers without prompting (never on
 * headless hosts). Like the broker connection, read by `@oh-my-pi/pi-ai/auth-broker/discover` from
 * env + global config.yml only; this definition owns validation, CLI, and `cfg://` display.
 */
export const cfgAuthEncrypt = register({
	id: "auth.encrypt",
	type: "boolean",
	default: undefined,
	env: "OMP_AUTH_ENCRYPT",
});

export const cfgAuthAccountPolicies = register({
	id: "auth.accountPolicies",
	type: "array",
	default: EMPTY_AUTH_ACCOUNT_POLICIES,
});
export const cfgOperatorAuthAccountPolicies = operatorValue(cfgAuthAccountPolicies);

/** Only the user's profile settings may authorize spending saved credits on proxy traffic. */
export const cfgProxyRedeemCodexResetCredits = register({
	id: "auth.proxy.redeemCodexResetCredits",
	globalOnly: true,
	type: "boolean",
	default: false,
});

/** Providers the auth rules pause (`disabled "<reason>"`) as of startup, offered as opt-back-in choices. */
const PAUSED_PROVIDER_CHOICES = authProviders().flatMap(provider => {
	const reason = providerDisabledReason(provider.id);
	return reason === undefined ? [] : [{ value: provider.id, label: provider.name, description: reason }];
});

/**
 * Paused providers the user turns back on, accepting the risk their pause reason names. Read
 * through {@link cfgOperatorUnpausedProviders}: a project layer never turns a paused provider on.
 */
export const cfgAuthUnpausedProviders = register({
	id: "auth.unpausedProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Unpaused Providers",
		description:
			"Project settings cannot unpause providers. Read the pause reason and account risk before re-enabling sign-in, credential refresh and requests.",
		options: PAUSED_PROVIDER_CHOICES,
		// The editor writes the global layer; hide it while a project layer supplies a (disregarded) list.
		condition: "unpausedProvidersNotProject",
	},
});

/** `auth.unpausedProviders` from operator layers only; the value the process applies. */
export const cfgOperatorUnpausedProviders = operatorValue(cfgAuthUnpausedProviders);
effect(cfgOperatorUnpausedProviders, setUnpausedProviders);

export const cfgUsageRefreshInterval = register({
	id: "usage.refreshInterval",
	type: "enum",
	values: ["30s", "1m", "5m", "off"] as const,
	default: "5m",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Usage Refresh",
		description:
			"How often omp polls provider usage endpoints for the status-line quota and account ranking. Off: no background polls; usage comes from response headers, /usage and resets. An auth broker polls on its own schedule",
		options: [
			{ value: "30s", label: "30 seconds" },
			{ value: "1m", label: "1 minute" },
			{ value: "5m", label: "5 minutes" },
			{ value: "off", label: "Off", description: "Never poll usage endpoints in the background" },
		],
	},
});

const USAGE_REFRESH_INTERVAL_MS = { "30s": 30_000, "1m": 60_000, "5m": 300_000, off: null } as const;

/** `usage.refreshInterval` in milliseconds; `null` when polling is off. */
export function usageRefreshIntervalMs(settings: ScopeLike): number | null {
	return USAGE_REFRESH_INTERVAL_MS[cfgUsageRefreshInterval.get(settings)];
}

export const cfgEnabledModels = register({
	id: "enabledModels",
	modelSelectors: "list",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "models" },
});

export const cfgDisabledProviders = register({
	id: "disabledProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "providers" },
});

export const cfgModelRoleStorage = register({
	id: "modelRoleStorage",
	type: "enum",
	values: ["global", "project"] as const,
	default: "global",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Model Role Storage",
		description: "Where model selector role assignments are saved",
		options: [
			{
				value: "global",
				label: "Global",
				description: "Save role models in the active profile config (current behavior)",
			},
			{
				value: "project",
				label: "Per-project",
				description: "Save project role models in .omp/config.yml; missing project roles use global defaults",
			},
		],
	},
});

export const cfgModelsDefaultScope = register({
	id: "models.defaultScope",
	type: "enum",
	values: ["session", "project", "global"] as const,
	default: "session",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Roles default scope",
		description: "Scope edited by /roles without an explicit session, project, or global argument",
		options: [
			{ value: "session", label: "Session", description: "Only this conversation" },
			{ value: "project", label: "Project", description: "This project's configuration" },
			{ value: "global", label: "Global", description: "The active profile's defaults" },
		],
	},
});

export const cfgSessionModelPicker = register({
	id: "models.sessionPicker",
	type: "enum",
	values: ["big", "small"] as const,
	default: "big",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Session model picker",
		description:
			"Choose the main session’s picker when opening /model without arguments. When another agent is focused, opening the model picker uses Small picker.",
		options: [
			{ value: "big", label: "Big Pickle", description: "Fullscreen provider-sidebar model browser" },
			{ value: "small", label: "Small picker", description: "Compact picker over the transcript" },
		],
	},
});

// The runtime timer limit is a signed 32-bit delay in milliseconds.
const MAX_CATALOG_TIMER_MINUTES = Math.floor(2_147_483_647 / 60_000);

function validateCatalogTimerMinutes(raw: unknown): void {
	if (raw === undefined) return;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_CATALOG_TIMER_MINUTES) {
		throw new Error(`Expected whole minutes from 1 through ${MAX_CATALOG_TIMER_MINUTES}.`);
	}
}

export const cfgCatalogRefreshCycleMinutes = register({
	id: "models.catalogRefreshCycleMinutes",
	type: "number",
	default: 120,
	validate: validateCatalogTimerMinutes,
	ui: {
		tab: "model",
		group: "Model Catalog",
		label: "Catalog refresh cycle (minutes)",
		description: "Time between background model catalog refresh cycles",
		options: [{ value: "120", label: "120 minutes (default)" }],
		customInput: true,
	},
});

export const cfgCatalogProviderStalenessMinutes = register({
	id: "models.catalogProviderStalenessMinutes",
	type: "number",
	default: 240,
	validate: validateCatalogTimerMinutes,
	ui: {
		tab: "model",
		group: "Model Catalog",
		label: "Provider catalog staleness (minutes)",
		description: "Age after which entering a provider triggers a catalog refresh",
		options: [{ value: "240", label: "240 minutes (default)" }],
		customInput: true,
	},
});

export const cfgNewModelTierDays = register({
	id: "models.newModelTierDays",
	type: "number",
	default: 14,
	validate: raw => {
		if (raw !== undefined && (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1)) {
			throw new Error("Expected a positive whole number of days.");
		}
	},
	ui: {
		tab: "model",
		group: "Model Catalog",
		label: "New models tier (days)",
		description: "Days per gold, silver, and bronze discovery tier",
		options: [{ value: "14", label: "14 days (default)" }],
		customInput: true,
	},
});

export const cfgModelRoles = register({ id: "modelRoles", type: "record", default: EMPTY_STRING_RECORD });

/** Total provider budget for one native judge candidate, including setup and retries. */
export const cfgJudgmentAttemptTimeoutMs = register({
	id: "judgment.attemptTimeoutMs",
	type: "number",
	default: 3_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("judgment.attemptTimeoutMs must be a positive safe integer");
		}
	},
});

/** Named model presets; no settings-panel UI — managed by `/modelpreset` and the model hub. */
export const cfgModelPresets = register({
	id: "modelPresets",
	type: "record",
	default: EMPTY_MODEL_PRESETS_RECORD,
});

/** Named browsing collections shared by the fullscreen model picker and Roles. */
export const cfgModelFolders = register({
	id: "modelFolders",
	type: "array",
	default: [] as readonly HubModelFolder[],
	validate(raw) {
		if (raw === undefined) return;
		if (!Array.isArray(raw)) throw new Error("Model folders must be a list");
		const names = new Set<string>();
		for (const folder of raw) {
			if (
				!folder ||
				typeof folder.name !== "string" ||
				!folder.name ||
				folder.name !== folder.name.trim() ||
				/[\p{Cc}\p{Zl}\p{Zp}]/u.test(folder.name) ||
				!Array.isArray(folder.models) ||
				folder.models.some((model: unknown) => typeof model !== "string" || !/^[^/]+\/.+$/u.test(model))
			) {
				throw new Error("Each model folder needs a single-line name and a list of provider/model IDs");
			}
			if (names.has(folder.name)) throw new Error(`Duplicate model folder "${folder.name}"`);
			names.add(folder.name);
			if (folder.rules !== undefined) validateModelFolderRules(folder.rules);
		}
	},
});

/** The preset new sessions start on: the last one `/modelpreset switch` applied. */
export const cfgModelPreset = register({ id: "modelPreset", type: "string", default: undefined });

export const cfgModelTags = register({ id: "modelTags", type: "record", default: EMPTY_MODEL_TAGS_RECORD });

export const cfgModelProviderOrder = register({ id: "modelProviderOrder", type: "array", default: EMPTY_STRING_ARRAY });

export const cfgCycleOrder = register({ id: "cycleOrder", type: "array", default: DEFAULT_CYCLE_ORDER });
