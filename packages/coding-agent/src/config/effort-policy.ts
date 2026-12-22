import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort, THINKING_CHOICES, type ThinkingEffort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedThinkingLevels, requireSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { logger } from "@oh-my-pi/pi-utils";
import { register } from "./registry";
import {
	assertValidSelectorPattern,
	isRegexSelectorPattern,
	matchesSelectorPattern,
	matchValidatedModelSelectorRule,
	validateConfiguredModelRules,
} from "./selector-pattern";
import { cfgProvidersAutoThinkingMaxEffort } from "../session/settings";
import { modelVariantSetting } from "./model-variant-settings";
import type { Settings } from "./settings";

/** Only choices without a deliberate caller/manual override are subject to these rules. */
export interface EffortRule {
	selector: string;
	allowed: ThinkingEffort[];
}

export type EffortSelection =
	| { mode: "fixed"; level: ThinkingLevel }
	| { mode: "auto"; allowed?: ThinkingEffort[]; selector?: string }
	| { mode: "inherit" };

export type EffortOrigin = "caller" | "manual" | "role" | "fallback" | "inherited" | "default";

function assertEfforts(raw: unknown, label: string): asserts raw is ThinkingEffort[] {
	if (!Array.isArray(raw) || raw.length === 0 || raw.some(value => !THINKING_CHOICES.includes(value))) {
		throw new Error(`${label} must contain one or more supported thinking effort names`);
	}
	if (new Set(raw).size !== raw.length) throw new Error(`${label} cannot contain duplicate efforts`);
}

export function validateEffortSelection(raw: unknown): asserts raw is EffortSelection {
	if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("mode" in raw)) {
		throw new Error("Effort selection must specify fixed, auto, or inherit mode");
	}
	if (raw.mode === "inherit") return;
	if (raw.mode === "fixed") {
		if (!("level" in raw) || !Object.values(ThinkingLevel).includes(raw.level as ThinkingLevel)) {
			throw new Error("Fixed effort selection must specify a thinking level");
		}
		return;
	}
	if (raw.mode === "auto") {
		if ("allowed" in raw && raw.allowed !== undefined) assertEfforts(raw.allowed, "Auto allowed efforts");
		if (
			"selector" in raw &&
			raw.selector !== undefined &&
			(typeof raw.selector !== "string" || !raw.selector.trim())
		) {
			throw new Error("Auto effort selector must name its model");
		}
		return;
	}
	throw new Error("Unknown effort selection mode");
}

function validateLoadedEffortSelection(raw: unknown): void {
	if (raw && typeof raw === "object" && "mode" in raw && raw.mode === "auto") {
		validateEffortSelection({ ...raw, allowed: undefined });
	} else {
		validateEffortSelection(raw);
	}
}

export const cfgEffortPolicyMode = register({
	id: "effort.mode",
	type: "enum",
	values: ["replacement", "legacy"] as const,
	default: "replacement",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Effort Policy",
		description:
			"Configurable Effort uses model and role rules for implicit effort. Legacy Hints uses lo/med/hi for subagents and the legacy ceiling.",
		options: [
			{
				value: "replacement",
				label: "Configurable Effort",
				description: "Choose permitted implicit efforts for models and roles",
			},
			{
				value: "legacy",
				label: "Legacy Hints",
				description: "Use lo/med/hi for subagents. The legacy ceiling also applies to per-call models.",
			},
		],
	},
});

export const cfgEffortRules = register({
	id: "effort.rules",
	type: "array",
	default: [] as EffortRule[],
	validateConfigured: validateConfiguredModelRules,
	validate(raw) {
		if (raw === undefined) return;
		if (!Array.isArray(raw)) throw new Error("Effort rules must be an ordered list");
		const seen = new Set<string>();
		for (const rule of raw) {
			if (
				!rule ||
				typeof rule !== "object" ||
				Array.isArray(rule) ||
				typeof rule.selector !== "string" ||
				!rule.selector.trim()
			) {
				throw new Error("Each effort rule must name a model selector");
			}
			if (!isRegexSelectorPattern(rule.selector)) {
				const slash = rule.selector.indexOf("/");
				if (slash < 1 || slash === rule.selector.length - 1) {
					throw new Error(`Effort rule ${rule.selector} must use a provider/model selector`);
				}
			}
			if (seen.has(rule.selector.toLowerCase())) throw new Error(`Duplicate effort rule ${rule.selector}`);
			seen.add(rule.selector.toLowerCase());
			assertEfforts(rule.allowed, `Effort rule ${rule.selector}`);
			assertValidSelectorPattern(rule.selector);
		}
	},
});

export const cfgRoleEffortSelections = register({
	id: "roleEffortSelections",
	type: "record",
	default: {} as Record<string, EffortSelection>,
	validateConfigured(raw) {
		if (raw === undefined) return;
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new Error("Role effort selections must be a record");
		for (const [role, selection] of Object.entries(raw)) {
			if (!role.trim()) throw new Error("Role effort selection must name a role");
			validateLoadedEffortSelection(selection);
		}
	},
	validate(raw) {
		if (raw === undefined) return;
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new Error("Role effort selections must be a record");
		for (const [role, value] of Object.entries(raw)) {
			if (!role.trim()) throw new Error("Role effort selection must name a role");
			validateEffortSelection(value);
		}
	},
});

export const cfgFallbackEffortSelections = register({
	id: "retry.fallbackEffortSelections",
	type: "record",
	default: {} as Record<string, Record<string, EffortSelection>>,
	validateConfigured(raw) {
		if (raw === undefined) return;
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new Error("Fallback effort selections must be a record");
		for (const [chain, entries] of Object.entries(raw)) {
			if (!chain.trim() || !entries || typeof entries !== "object" || Array.isArray(entries))
				throw new Error("Fallback effort chain must name a selector");
			for (const [selector, selection] of Object.entries(entries)) {
				if (!selector.trim()) throw new Error("Fallback effort entry must name a selector");
				validateLoadedEffortSelection(selection);
			}
		}
	},
	validate(raw) {
		if (raw === undefined) return;
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new Error("Fallback effort selections must be a record");
		for (const [chain, entries] of Object.entries(raw)) {
			if (!chain.trim() || !entries || typeof entries !== "object" || Array.isArray(entries))
				throw new Error("Fallback effort chain must name a selector");
			for (const [selector, selection] of Object.entries(entries)) {
				if (!selector.trim()) throw new Error("Fallback effort entry must name a selector");
				validateEffortSelection(selection);
			}
		}
	},
});

export class EffortPolicyError extends Error {
	readonly model: string;
	readonly supported: readonly ThinkingEffort[];
	readonly permitted: readonly ThinkingEffort[];
	readonly selector: string | undefined;
	readonly alternatives: readonly string[];
	readonly requested?: string;
	readonly origin?: EffortOrigin;
	constructor(
		model: Model,
		supported: readonly ThinkingEffort[],
		permitted: readonly ThinkingEffort[],
		selector?: string,
		alternatives: readonly string[] = [],
		requested?: string,
		origin?: EffortOrigin,
	) {
		const identity = `${model.provider}/${model.id}`;
		super(
			`No permitted effort for ${identity}${requested ? ` requested as ${requested}` : ""}${selector ? ` (rule ${selector})` : ""}. Supported: ${supported.join(", ") || "none"}; permitted: ${permitted.join(", ") || "none"}${alternatives.length ? `; alternatives: ${alternatives.join(", ")}` : "; retry with an explicit supported effort or change the model's permitted set"}`,
		);
		this.name = "EffortPolicyError";
		this.model = identity;
		this.supported = supported;
		this.permitted = permitted;
		this.selector = selector;
		this.alternatives = alternatives;
		this.requested = requested;
		this.origin = origin;
	}
}

/** Exact provider/model identifiers beat regex rules, then globs; patterns retain declaration order within a tier. */
export function matchEffortRule(settings: Settings, model: Model): EffortRule | undefined {
	const authored = model.variant?.settings["effort.allowed"] as ThinkingEffort[] | undefined;
	if (authored) return { selector: `${model.provider}/${model.id}`, allowed: authored };
	return matchValidatedModelSelectorRule(cfgEffortRules.get(settings), model, loadEffortRule);
}

const loadedEffortRules = new WeakMap<EffortRule, EffortRule>();

function loadEffortRule(rule: EffortRule): EffortRule {
	const cached = loadedEffortRules.get(rule);
	if (cached) return cached;
	const allowed = loadAllowedEfforts(rule.allowed, `Effort rule ${rule.selector}`);
	const loaded = { ...rule, allowed };
	cfgEffortRules.definition.validate?.([loaded]);
	loadedEffortRules.set(rule, loaded);
	return loaded;
}

const warnedEffortLists = new WeakSet<object>();

function loadAllowedEfforts(raw: unknown, label: string): ThinkingEffort[] {
	if (!Array.isArray(raw) || raw.some(value => typeof value !== "string")) {
		assertEfforts(raw, label);
	}
	const allowed = raw.filter((value): value is ThinkingEffort => THINKING_CHOICES.includes(value));
	if (allowed.length !== raw.length && !warnedEffortLists.has(raw)) {
		warnedEffortLists.add(raw);
		logger.warn(`${label}: dropped unknown thinking effort names`, {
			unknown: raw.filter(value => !THINKING_CHOICES.includes(value)),
		});
	}
	assertEfforts(allowed, label);
	return allowed;
}

export interface EffortDecision {
	level: ThinkingLevel | undefined;
	candidates: ThinkingEffort[];
	disclosure?: string;
	rule?: EffortRule;
	origin: EffortOrigin;
}

/** Resolve at the final model boundary; never promote saved defaults to caller overrides. */
export function resolveImplicitEffort(
	settings: Settings,
	model: Model,
	selection?: EffortSelection,
	origin: EffortOrigin = "default",
	options?: { alternatives?: readonly string[] },
): EffortDecision {
	const variantLevel = model.variant?.request.thinkingLevel;
	if (variantLevel !== undefined && (origin === "default" || origin === "inherited")) {
		selection = variantLevel === "auto" ? { mode: "auto" } : { mode: "fixed", level: variantLevel };
	}
	const modelLevels = getSupportedThinkingLevels(model);
	const supported = THINKING_CHOICES.filter(effort => modelLevels.includes(effort));
	const rule = cfgEffortPolicyMode.get(settings) === "replacement" ? matchEffortRule(settings, model) : undefined;
	const explicitFixed =
		selection?.mode === "fixed" &&
		selection.level !== ThinkingLevel.Inherit &&
		(origin === "caller" || origin === "manual");
	const permitted = supported.filter(effort => explicitFixed || !rule || rule.allowed.includes(effort));
	const staleAuto =
		selection?.mode === "auto" &&
		selection.selector &&
		!(isRegexSelectorPattern(selection.selector)
			? matchesSelectorPattern(selection.selector, `${model.provider}/${model.id}`)
			: matchesSelectorPattern(selection.selector.toLowerCase(), `${model.provider}/${model.id}`.toLowerCase()));
	const activeSelection = staleAuto ? { mode: "auto" as const } : selection;
	if (activeSelection?.mode === "fixed" && activeSelection.level === ThinkingLevel.Off && explicitFixed) {
		return { level: ThinkingLevel.Off, candidates: permitted, rule, origin };
	}
	// An implicit selection on a model without a controllable effort surface has
	// no effort to request. A caller's concrete effort still needs capability validation.
	if (supported.length === 0 && !explicitFixed) {
		return { level: undefined, candidates: [], rule, origin };
	}
	if (
		activeSelection?.mode === "inherit" ||
		(activeSelection?.mode === "fixed" && activeSelection.level === ThinkingLevel.Inherit)
	) {
		if (permitted.length === 0) {
			throw new EffortPolicyError(
				model,
				supported,
				permitted,
				rule?.selector,
				options?.alternatives,
				undefined,
				origin,
			);
		}
		return {
			level: permitted.length === 1 && permitted[0] === ThinkingLevel.Off ? ThinkingLevel.Off : undefined,
			candidates: permitted,
			rule,
			origin,
		};
	}
	if (activeSelection?.mode === "fixed" && (origin === "caller" || origin === "manual")) {
		if (activeSelection.level !== ThinkingLevel.Inherit)
			requireSupportedEffort(model, activeSelection.level as Effort);
		return { level: activeSelection.level, candidates: [...supported], origin };
	}
	const savedAuto =
		activeSelection?.mode === "auto" && activeSelection.allowed !== undefined
			? loadAllowedEfforts(
					activeSelection.allowed,
					`Auto effort selection for ${activeSelection.selector ?? `${model.provider}/${model.id}`}`,
				)
			: undefined;
	const authoredLegacyAutoCeiling =
		activeSelection?.mode === "auto" &&
		savedAuto === undefined &&
		(model.variant?.settings[cfgProvidersAutoThinkingMaxEffort.id] !== undefined ||
			settings.getProvenance(cfgProvidersAutoThinkingMaxEffort) !== "default")
			? modelVariantSetting(model, cfgProvidersAutoThinkingMaxEffort, settings)
			: undefined;
	const candidates =
		activeSelection?.mode === "auto"
			? permitted.filter(effort =>
					savedAuto
						? savedAuto.includes(effort)
						: authoredLegacyAutoCeiling
							? authoredLegacyAutoCeiling === "max" ||
								THINKING_CHOICES.indexOf(effort) <= THINKING_CHOICES.indexOf(Effort.XHigh)
							: true,
				)
			: permitted;
	if (candidates.length === 0)
		throw new EffortPolicyError(
			model,
			supported,
			candidates,
			rule?.selector,
			options?.alternatives,
			undefined,
			origin,
		);
	if (activeSelection?.mode === "auto")
		return {
			level: undefined,
			candidates,
			rule,
			origin,
			disclosure:
				staleAuto && selection?.mode === "auto"
					? `Saved Auto efforts for ${selection.selector} were not applied to ${model.provider}/${model.id}; edit this model's Auto set to save new choices.`
					: undefined,
		};
	const requested = activeSelection?.mode === "fixed" ? (activeSelection.level as ThinkingEffort) : undefined;
	if (!requested) return { level: undefined, candidates, rule, origin };
	const index = THINKING_CHOICES.indexOf(requested);
	const level = [...candidates].reverse().find(effort => THINKING_CHOICES.indexOf(effort) <= index) ?? candidates[0];
	return {
		level,
		candidates,
		rule,
		origin,
		disclosure:
			level === requested
				? undefined
				: `Implicit effort ${requested} adjusted to ${level} for ${model.provider}/${model.id}${rule ? ` by rule ${rule.selector}` : " (model capability)"}.`,
	};
}
