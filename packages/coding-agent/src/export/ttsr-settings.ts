/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { combine, register, type SettingValueOf } from "../config/registry";

// TTSR
export const cfgTtsrEnabled = register({
	id: "ttsr.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR",
		description:
			"Check streaming output and tool arguments. Matches can interrupt, block calls, or warn. When ttsr.judge allows it, a judge can see eligible output and add cost.",
	},
});

export const cfgTtsrJudge = register({
	id: "ttsr.judge",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "Judged Rules",
		description:
			"Question rules send eligible reply text, reasoning, or tool arguments to the judge. Auto requires a native judge; violations warn without interrupting.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Enable only when the judge role first resolves to a usable native backend.",
			},
			{ value: "on", label: "On", description: "Always judge, whichever model the judge role resolves to" },
			{ value: "off", label: "Off", description: "Never judge; question rules stay inactive" },
		],
	},
});

export const cfgTtsrContextMode = register({
	id: "ttsr.contextMode",
	type: "enum",
	values: ["discard", "keep"] as const,
	default: "discard",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Context Mode",
		description:
			"Keep the interrupted reply or drop active context from that reply onward before retrying. Does not delete entries from the session log.",
	},
});

export const cfgTtsrInterruptMode = register({
	id: "ttsr.interruptMode",
	type: "enum",
	values: ["never", "prose-only", "tool-only", "always"] as const,
	default: "always",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Interrupt Mode",
		description:
			"Choose the default interruption scope: text and reasoning, tool calls, both, or neither. Individual rules can override it; matches can still add warnings.",
		options: [
			{
				value: "always",
				label: "always",
				description: "Interrupt on streaming text, reasoning, or tool arguments by default.",
			},
			{ value: "prose-only", label: "prose-only", description: "Interrupt only on reply/thinking matches" },
			{ value: "tool-only", label: "tool-only", description: "Interrupt only on tool-call argument matches" },
			{
				value: "never",
				label: "never",
				description:
					"Do not interrupt by default. A notice can follow a reply or accompany a tool result; individual rules can override.",
			},
		],
	},
});

export const cfgTtsrRepeatMode = register({
	id: "ttsr.repeatMode",
	type: "enum",
	values: ["once", "after-gap"] as const,
	default: "once",
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Repeat Mode",
		description: "How rules can repeat: once per session or after a message gap",
	},
});

export const cfgTtsrRepeatGap = register({
	id: "ttsr.repeatGap",
	type: "number",
	default: 10,
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "TTSR Repeat Gap",
		description:
			"For rules that repeat after a gap, count this many model turns after the warning lands before the same rule can fire again.",
		options: [
			{ value: "5", label: "5 turns" },
			{ value: "10", label: "10 turns" },
			{ value: "15", label: "15 turns" },
			{ value: "20", label: "20 turns" },
			{ value: "30", label: "30 turns" },
		],
	},
});

export const cfgTtsrBuiltinRules = register({
	id: "ttsr.builtinRules",
	type: "boolean",
	default: true,
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "Built-in Rules",
		description: "Load the default rules shipped with the agent (override individually with ttsr.disabledRules)",
	},
});

export const cfgTtsrDisabledRules = register({
	id: "ttsr.disabledRules",
	type: "array",
	default: [] as string[],
	ui: {
		tab: "context",
		group: "Rules (TTSR)",
		label: "Disabled Rules",
		description:
			"When rules load, exclude these exact names from checks, permanent instructions and the rulebook, including rule://. Rule files remain on disk.",
	},
});

/** Time-traveling stream rules configuration (`ttsr.*`). */
export const cfgTtsr = combine({
	enabled: cfgTtsrEnabled,
	judge: cfgTtsrJudge,
	contextMode: cfgTtsrContextMode,
	interruptMode: cfgTtsrInterruptMode,
	repeatMode: cfgTtsrRepeatMode,
	repeatGap: cfgTtsrRepeatGap,
	builtinRules: cfgTtsrBuiltinRules,
	disabledRules: cfgTtsrDisabledRules,
});

/** Time-traveling stream rules configuration ({@link cfgTtsr}). */
export type TtsrSettings = SettingValueOf<typeof cfgTtsr>;
