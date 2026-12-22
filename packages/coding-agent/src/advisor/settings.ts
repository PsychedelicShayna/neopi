/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { ADVISOR_SEVERITIES } from "@oh-my-pi/pi-tui/chat/messages";
import { ADVISOR_REVIEW_MODES, ADVISOR_SYNC_BACKLOG_MODES } from "@oh-my-pi/pi-tui/overlays/advisor-config";
import { Derived, register, type AnySetting } from "../config/registry";
import { cfgRoleSettings } from "../config/role-settings";
import type { Settings } from "../config/settings";
import { ADVISOR_DEFAULT_BUDGET_PER_UPDATE } from "./emission-guard";
import type { AdvisorConfigScope } from "@oh-my-pi/pi-tui/overlays/advisor-config";

export const ADVISOR_DELIVERY_TIMINGS = ["on-yield", "next-tool-call"] as const;
export type AdvisorDeliveryTiming = (typeof ADVISOR_DELIVERY_TIMINGS)[number];

function deliverySetting(severity: "nit" | "concern" | "blocker", defaultTiming: AdvisorDeliveryTiming) {
	const id = `advisor.delivery.${severity}`;
	return register({
		id,
		protocolDefault: ["rpc", "acp"],
		type: "enum",
		values: ADVISOR_DELIVERY_TIMINGS,
		default: defaultTiming,
		validate: raw => {
			if (raw === undefined) return;
			if (raw === "interrupt") {
				throw new Error(
					`${id}: interrupt is unsupported: advisors receive completed primary updates, not streaming output. Use on-yield or next-tool-call; neither cancels live tools or generation.`,
				);
			}
			if (!(ADVISOR_DELIVERY_TIMINGS as readonly unknown[]).includes(raw)) {
				throw new Error(`${id} must be on-yield or next-tool-call`);
			}
		},
		ui: {
			tab: "model",
			group: "Advisor",
			label: `Advisor ${severity.charAt(0).toUpperCase()}${severity.slice(1)} Delivery`,
			description:
				"On yield waits for the run to end. Next tool call delivers at a safe boundary without cancelling work, even if there is no tool call.",
			options: [
				{ value: "on-yield", label: "On yield" },
				{ value: "next-tool-call", label: "Next tool call" },
			],
			condition: "advisorEnabled",
		},
	});
}

export const cfgAdvisorDeliveryNit = deliverySetting("nit", "on-yield");
export const cfgAdvisorDeliveryConcern = deliverySetting("concern", "next-tool-call");
export const cfgAdvisorDeliveryBlocker = deliverySetting("blocker", "next-tool-call");

export function advisorDeliveryTiming(
	settings: Settings,
	severity: "nit" | "concern" | "blocker" = "nit",
): AdvisorDeliveryTiming {
	switch (severity) {
		case "nit":
			return cfgAdvisorDeliveryNit.get(settings);
		case "concern":
			return cfgAdvisorDeliveryConcern.get(settings);
		case "blocker":
			return cfgAdvisorDeliveryBlocker.get(settings);
	}
}

// Advisor is interactive-session assistance: protocol hosts opt in explicitly instead of inheriting the
// user's local preference, and get the default tuning rather than the user's local tuning.
export const cfgAdvisorEnabled = register({
	id: "advisor.enabled",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Enable Advisor",
		description:
			"Pair a second model (assigned to the 'advisor' role) that passively reviews each turn and injects notes.",
	},
});

export const cfgAdvisorActivationSet = register({
	id: "advisor.activationSet",
	roleScoped: true,
	type: "array",
	default: null as string[] | null,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (!Array.isArray(raw) || raw.some(id => typeof id !== "string" || !id.trim())) {
			throw new Error("advisor.activationSet must be null or a list of advisor IDs");
		}
	},
});

export interface AdvisorActivation {
	ids: string[] | null;
	role: string | undefined;
	scope: "user" | "project" | "session";
}

/** User sets cannot select project/session definitions; narrower sets see the full roster. */
export function advisorVisibleToActivationSet(
	scope: AdvisorActivation["scope"],
	sourceScope: AdvisorConfigScope | undefined,
): boolean {
	return scope !== "user" || sourceScope === "user";
}

/** Scope is part of activation even when two roles list the same IDs. */
class AdvisorActivationSetting extends Derived<AdvisorActivation> {
	get sources(): readonly AnySetting[] {
		return [cfgAdvisorActivationSet, cfgRoleSettings];
	}

	inputs(settings: Settings): readonly unknown[] {
		const role = settings.activeRole;
		const provenance = cfgAdvisorActivationSet.provenance(settings);
		const scope =
			(provenance === "role" && role !== undefined
				? settings.getRoleSettingSourceScope(role, cfgAdvisorActivationSet)
				: undefined) ?? (provenance === "project" || provenance === "session" ? provenance : "user");
		return [cfgAdvisorActivationSet.get(settings), role, scope];
	}

	compute(inputs: readonly unknown[]): AdvisorActivation {
		return {
			ids: inputs[0] as string[] | null,
			role: inputs[1] as string | undefined,
			scope: inputs[2] as AdvisorActivation["scope"],
		};
	}
}

export const cfgAdvisorActivation = new AdvisorActivationSetting();

export const cfgAdvisorSyncBacklog = register({
	id: "advisor.syncBacklog",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ADVISOR_SYNC_BACKLOG_MODES,
	default: "off",
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Sync Backlog",
		description:
			"For advisors scheduled now, wait for backlog to fall below the chosen number (up to 30 seconds). Strict waits for an empty backlog with no timeout. Advisors can override this default.",
		condition: "advisorEnabled",
	},
});

export const cfgAdvisorImmuneTurns = register({
	id: "advisor.immuneTurns",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 3,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Immune Turns",
		description:
			"After advice redirects the main agent, keep non-blocking notes as asides for this many turns, or save them if the agent is idle. 0 disables the cooldown.",
		options: [
			{ value: "0", label: "0 turns", description: "No cooldown." },
			{ value: "1", label: "1 turn" },
			{ value: "2", label: "2 turns" },
			{ value: "3", label: "3 turns", description: "Default." },
			{ value: "4", label: "4 turns" },
			{ value: "5", label: "5 turns" },
		],
		condition: "advisorEnabled",
	},
});

export const cfgAdvisorContinueSeverity = register({
	id: "advisor.continueSeverity",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ADVISOR_SEVERITIES,
	default: "concern",
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Continue Severity",
		description:
			"Minimum severity for advice to wake a finished agent if wake is allowed. Lower-severity notes stay in the transcript and reach the agent with your next message.",
		options: [
			{ value: "nit", label: "Nit", description: "Any severity can wake the agent." },
			{ value: "concern", label: "Concern", description: "Concerns and blockers can wake the agent. Default." },
			{ value: "blocker", label: "Blocker", description: "Only blockers can wake the agent." },
		],
		condition: "advisorEnabled",
	},
});

export const cfgAdvisorReviewMode = register({
	id: "advisor.reviewMode",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ADVISOR_REVIEW_MODES,
	default: "turn",
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Review Mode",
		description: "Choose the default review cadence; an advisor’s own mode can override it.",
		options: [
			{ value: "turn", label: "Every turn", description: "Review every primary update (tool-call round)." },
			{ value: "agent-end", label: "Agent end", description: "Review only at final yields (once per run)." },
		],
		condition: "advisorEnabled",
	},
});

export const cfgAdvisorReviewInterval = register({
	id: "advisor.reviewInterval",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 1,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Review Interval",
		description:
			"Review every Nth eligible update unless the advisor specifies its own interval. Skipped updates are batched.",
		options: [
			{ value: "1", label: "Every eligible update", description: "Default." },
			{ value: "2", label: "Every 2nd" },
			{ value: "3", label: "Every 3rd" },
			{ value: "5", label: "Every 5th" },
			{ value: "10", label: "Every 10th" },
		],
		condition: "advisorEnabled",
	},
});
export const cfgAdvisorMaxNotesPerUpdate = register({
	id: "advisor.maxNotesPerUpdate",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: ADVISOR_DEFAULT_BUDGET_PER_UPDATE,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Max Notes Per Update",
		description:
			"Maximum non-blocker advice notes accepted per advisor prompt update (1–32; UI offers 1–5 quick picks). Blockers are exempt.",
		options: [
			{ value: "1", label: "1 note", description: "Anti-flood (strict)." },
			{ value: "2", label: "2 notes" },
			{ value: "3", label: "3 notes" },
			{ value: "4", label: "4 notes", description: "Frontier reasoning models. Default." },
			{ value: "5", label: "5 notes" },
		],
		condition: "advisorEnabled",
	},
});

export const cfgAdvisorEvictStaleResults = register({
	id: "advisor.evictStaleResults",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "Advisor Evict Stale Results",
		description:
			"Shrink advisor context by replacing some older read, grep and glob results when savings justify it. The last review’s tool results are kept.",
		condition: "advisorEnabled",
	},
});
