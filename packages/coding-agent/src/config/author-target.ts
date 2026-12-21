/**
 * Resolution of the generator ("author") model and reasoning effort.
 *
 * Every attended generator that writes prompt-like Markdown resolves its model
 * here: the Agent author role by default, or an explicit one-off model and
 * effort chosen for a single run. The artifact's own runtime model/effort and
 * its destination are unrelated choices and never pass through this module.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedThinkingLevels } from "@oh-my-pi/pi-catalog/model-thinking";
import type { AuthorRoute, AuthorTarget } from "../modes/view-model/overlays/author-generation";
import {
	AUTO_THINKING,
	shouldDisableReasoning,
	toReasoningEffort,
} from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { classifyDifficulty } from "../auto-thinking/classifier";
import { isMixtureModel } from "../moa/provider";
import { cfgOffline } from "./auxiliary-model-policy";
import { type EffortDecision, type EffortOrigin, type EffortSelection, resolveImplicitEffort } from "./effort-policy";
import type { ModelRegistry } from "./model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	formatModelStringWithRouting,
	pickDefaultAvailableModel,
	resolveExactModelIdentity,
	resolveModelRoleValue,
} from "./model-resolver";
import {
	DEFAULT_MODEL_ROLE_ALIAS,
	formatModelRoleAlias,
	getRoleInfo,
	LEGACY_MODEL_ROLE_ALIAS_PREFIX,
} from "./model-roles";
import { cfgEnabledModels } from "./model-settings";
import type { Settings } from "./settings";

/** The role every generator authors with unless a run overrides it. */
export const AUTHOR_ROLE = "agent-author";

export interface AuthorTargetOptions {
	settings: Settings;
	modelRegistry: ModelRegistry;
	/** Structured authoring requires native tool calls. */
	structured: boolean;
	/** The foreground session's provider; in offline mode, the only provider an author may use. */
	sessionProvider?: string;
}

export interface ResolvedAuthorTarget {
	model: Model<Api>;
	reasoning?: Effort;
	disableReasoning: boolean;
	/** The selected effort before Auto classification, as a preview shows it; stable across briefs. */
	effort: ConfiguredThinkingLevel;
}

interface AuthorPlan {
	model: Model<Api>;
	selection: EffortSelection | undefined;
	origin: EffortOrigin;
}

function enabledChatModels(registry: Pick<ModelRegistry, "getAvailable">, settings: Settings): Model<Api>[] {
	const available = registry.getAvailable();
	const patterns = cfgEnabledModels.get(settings);
	return patterns.length ? filterAvailableModelsByEnabledPatterns(available, patterns, settings) : available;
}

function eligibleAuthorModels(enabled: Model<Api>[], settings: Settings, sessionProvider?: string): Model<Api>[] {
	const offline = cfgOffline.get(settings);
	if (offline && !sessionProvider) return [];
	const accepts = getRoleInfo(AUTHOR_ROLE, settings).accepts;
	return enabled.filter(
		model => accepts(model) && !isMixtureModel(model) && (!offline || model.provider === sessionProvider),
	);
}

/**
 * Models eligible to author: enabled, available chat models the role accepts, never mixtures,
 * tool-capable when structured. Offline, only the session's own provider (none when unknown).
 */
export function getAuthorModels(
	registry: Pick<ModelRegistry, "getAvailable">,
	settings: Settings,
	structured: boolean,
	sessionProvider?: string,
): Model<Api>[] {
	const eligible = eligibleAuthorModels(enabledChatModels(registry, settings), settings, sessionProvider);
	return structured ? eligible.filter(model => model.supportsTools !== false) : eligible;
}

function selectionFromLevel(level: ConfiguredThinkingLevel | undefined): EffortSelection | undefined {
	if (level === AUTO_THINKING) return { mode: "auto" };
	return level === undefined ? undefined : { mode: "fixed", level };
}

function planRole(options: AuthorTargetOptions, pool: Model<Api>[], startupModels: Model<Api>[]): AuthorPlan {
	const { settings } = options;
	const configured = settings.getModelRole(AUTHOR_ROLE)?.trim();
	// A bare Default alias inherits Default whole; a suffixed alias states its own effort.
	const inheritsDefault =
		!configured ||
		[DEFAULT_MODEL_ROLE_ALIAS, formatModelRoleAlias("default"), `${LEGACY_MODEL_ROLE_ALIAS_PREFIX}default`].includes(
			configured,
		);
	const disabled = disabledProviderIds(settings);
	const resolved = resolveModelRoleValue(formatModelRoleAlias(AUTHOR_ROLE), pool, {
		settings,
		matchPreferences: {
			isKnownProvider: provider => disabled.has(provider) || options.modelRegistry.hasProvider(provider),
		},
		providerCatalog: provider => options.modelRegistry.getProviderModels(provider),
	});
	const configuredDefault = inheritsDefault ? settings.getModelRole("default")?.trim() : undefined;
	if (!resolved.model) {
		if (!inheritsDefault && configured) {
			throw new Error(t("authorGeneration.errors.authorRoleUnavailable", { selector: configured }));
		}
		if (configuredDefault) {
			throw new Error(t("authorGeneration.errors.defaultRoleUnavailable", { selector: configuredDefault }));
		}
	}
	// An unconfigured Default role uses the same baseline as startup.
	const model =
		resolved.model ??
		pickDefaultAvailableModel(startupModels, provider => options.modelRegistry.hasConcreteAuth(provider));
	if (!model) throw new Error(t("authorGeneration.errors.noModel"));
	if (!resolved.model && !pool.includes(model)) {
		throw new Error(t("authorGeneration.errors.modelUnavailable", { selector: formatModelStringWithRouting(model) }));
	}
	const saved = settings.getRoleEffortSelection(AUTHOR_ROLE);
	if (saved && saved.mode !== "inherit") return { model, selection: saved, origin: "role" };
	if (inheritsDefault) {
		// The author model is Default's, so its effort is too, never the composer's current override.
		const inherited = settings.getRoleEffortSelection("default");
		if (inherited?.mode === "inherit") return { model, selection: undefined, origin: "inherited" };
		if (inherited) return { model, selection: inherited, origin: "inherited" };
	} else if (saved?.mode === "inherit") {
		// Explicit Inherit on a distinct author model means normal policy, not its selector suffix.
		return { model, selection: undefined, origin: "role" };
	}
	return { model, selection: selectionFromLevel(resolved.thinkingLevel), origin: "role" };
}

function planOnce(pool: Model<Api>[], selector: string, effort: ConfiguredThinkingLevel): AuthorPlan {
	const model = resolveExactModelIdentity(selector, { getAvailable: () => pool });
	if (!model) throw new Error(t("authorGeneration.errors.modelUnavailable", { selector }));
	if (effort === ThinkingLevel.Off && !getSupportedThinkingLevels(model).includes(ThinkingLevel.Off)) {
		throw new Error(t("authorGeneration.errors.offUnavailable", { selector }));
	}
	return { model, selection: selectionFromLevel(effort), origin: "caller" };
}

/** The model plus the policy-checked effort decision; preview and execution share it so a stale pair never previews as runnable. */
function decide(
	options: AuthorTargetOptions,
	target: AuthorTarget | undefined,
): AuthorPlan & { decision: EffortDecision } {
	const enabled = enabledChatModels(options.modelRegistry, options.settings);
	const pool = eligibleAuthorModels(enabled, options.settings, options.sessionProvider);
	const planned =
		target?.kind === "once" ? planOnce(pool, target.selector, target.effort) : planRole(options, pool, enabled);
	if (options.structured && planned.model.supportsTools === false) {
		throw new Error(
			t("authorGeneration.errors.toolsUnavailable", { selector: formatModelStringWithRouting(planned.model) }),
		);
	}
	return {
		...planned,
		decision: resolveImplicitEffort(options.settings, planned.model, planned.selection, planned.origin),
	};
}

function selectedEffort(selection: EffortSelection | undefined, decision: EffortDecision): ConfiguredThinkingLevel {
	return selection?.mode === "auto" ? AUTO_THINKING : (decision.level ?? ThinkingLevel.Inherit);
}

/** The route a run would use right now, for display; undefined when it cannot run. Never starts inference. */
export function previewAuthorTarget(options: AuthorTargetOptions, target?: AuthorTarget): AuthorRoute | undefined {
	try {
		const { model, selection, decision } = decide(options, target);
		return { selector: formatModelStringWithRouting(model), effort: selectedEffort(selection, decision), model };
	} catch {
		return undefined;
	}
}

/**
 * Resolve the model and wire effort for one generation. A one-off target's effort is
 * caller-explicit and must be supported; Auto is classified from `brief`.
 * @throws when the target cannot run, or an explicit effort is unsupported.
 */
export async function resolveAuthorTarget(
	options: AuthorTargetOptions,
	target: AuthorTarget | undefined,
	brief: string,
	signal?: AbortSignal,
): Promise<ResolvedAuthorTarget> {
	const { model, selection, decision } = decide(options, target);
	let level: ThinkingLevel | undefined = decision.level;
	if (selection?.mode === "auto" && decision.candidates.length > 0) {
		try {
			const classified = await classifyDifficulty(
				{ request: brief },
				{
					settings: options.settings,
					registry: options.modelRegistry,
					model,
					signal,
					allowedEfforts: decision.candidates,
					allowedProvider: cfgOffline.get(options.settings) ? options.sessionProvider : undefined,
				},
			);
			level = classified && decision.candidates.includes(classified) ? classified : decision.candidates[0];
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof Error && error.name === "AbortError") throw error;
			// Same recovery as other side requests: the lowest permitted effort, not an unrequested default.
			level = decision.candidates[0];
		}
	}
	signal?.throwIfAborted();
	return {
		model,
		reasoning: toReasoningEffort(level),
		disableReasoning: shouldDisableReasoning(level),
		effort: selectedEffort(selection, decision),
	};
}
