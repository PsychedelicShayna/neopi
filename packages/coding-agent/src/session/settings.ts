import * as path from "node:path";
import type { CacheRetention } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { CACHE_RETENTION_SETTING_VALUES } from "../config/cache-retention";
import { combine, effect, register, type ScopeLike, type Setting, type SettingValueOf } from "../config/registry";
import { compileSelectorRegex, isRegexSelectorPattern } from "../config/selector-pattern";
import { BUILTIN_PERSONALITIES, validatePersonalityDefinition } from "../neopi/personalities";
import {
	buildServiceTierByFamily,
	SERVICE_TIER_ANTHROPIC_OPTIONS,
	SERVICE_TIER_ANTHROPIC_VALUES,
	SERVICE_TIER_DEVIN_OPTIONS,
	SERVICE_TIER_DEVIN_VALUES,
	SERVICE_TIER_GOOGLE_OPTIONS,
	SERVICE_TIER_GOOGLE_VALUES,
	SERVICE_TIER_INHERIT_SETTING_VALUES,
	SERVICE_TIER_OPENAI_OPTIONS,
	SERVICE_TIER_OPENAI_VALUES,
	SERVICE_TIER_SUBAGENT_OPTIONS,
} from "../config/service-tier";
import { installDaemonProviderSlotBroker } from "../daemon/modules/provider-slots";
import {
	TINY_MODEL_DEVICE_DEFAULT,
	TINY_MODEL_DEVICE_SETTING_OPTIONS,
	TINY_MODEL_DEVICE_SETTING_VALUES,
} from "../tiny/device";
import {
	TINY_MODEL_DTYPE_DEFAULT,
	TINY_MODEL_DTYPE_SETTING_OPTIONS,
	TINY_MODEL_DTYPE_SETTING_VALUES,
} from "../tiny/dtype";
import { DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS, MAX_WEB_SEARCH_TIMEOUT_SECONDS } from "../web/search/types";
import { compileModelPatterns } from "../utils/model-patterns";
import { DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import { configureAgyConversationSweep } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { configureProviderStoreResponses } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { configureCodexAccessPrograms } from "@oh-my-pi/pi-ai/providers/openai-codex/access-programs";
import { configureProviderMaxInFlightRequests } from "@oh-my-pi/pi-ai/stream";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata, getThinkingLevelMetadata } from "../thinking/levels";
import { SERVICE_TIER_ADVISOR_OPTIONS } from "../config/service-tier";

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_NUMBER_RECORD: Record<string, number> = {};
const EMPTY_STRING_ARRAYS_RECORD: Record<string, string[]> = {};
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_TOOL_CALL_LOOP_EXEMPT_TOOLS: string[] = ["wait", "vibe_wait"];

/** Scope of the resume picker's current-folder list. */
export const cfgSessionWorktreeScope = register({
	id: "session.worktreeScope",
	type: "enum",
	values: ["directory", "repo"] as const,
	default: "repo",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Resume Worktree Scope",
		description:
			"Choose whether the resume picker's current folder includes sessions from other repository worktrees",
		options: [
			{ value: "directory", label: "This Directory", description: "Only sessions saved for this directory" },
			{ value: "repo", label: "Repository Worktrees", description: "Also include sessions from sibling worktrees" },
		],
	},
});

// Power assertions: macOS IOKit, Linux login1/ScreenSaver, Windows execution state.
export const cfgPowerSleepPrevention = register({
	id: "power.sleepPrevention",
	type: "enum",
	values: ["off", "idle", "display", "system"] as const,
	default: "idle",
	ui: {
		tab: "interaction",
		group: "Power",
		label: "Sleep Prevention",
		description:
			"Request sleep prevention while the agent runs. Support varies by system; stronger levels add protection where supported. Waiting idle for jobs does not keep it awake.",
		options: [
			{
				value: "off",
				label: "Off",
				description: "Do not prevent any sleep",
			},
			{
				value: "idle",
				label: "Prevent Idle Sleep",
				description: "Request prevention of idle system sleep.",
			},
			{
				value: "display",
				label: "Prevent Display Sleep",
				description: "Also request display sleep prevention where available.",
			},
			{
				value: "system",
				label: "Prevent System Sleep",
				description:
					"Also request system sleep prevention where available; on macOS, AC only, with a user-active signal.",
			},
		],
	},
});

export const cfgPrewalkEnabled = register({
	id: "prewalk.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Enable Prewalk",
		description:
			"Hand off after a qualifying edit or write. If todo is active, it must succeed first or in the same round. --prewalk and --no-prewalk override startup.",
	},
});

export const cfgPrewalkPlanner = register({
	id: "prewalk.planner",
	modelSelectors: "value",
	type: "string",
	default: "",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Prewalk planning model",
		description:
			"Model or role (default '@default') to plan on: /prewalk restart returns to it, and Auto Prewalk's Escalate mode moves a front-loaded task to it before planning.",
	},
});

export const cfgPrewalkExecution = register({
	id: "prewalk.execution",
	modelSelectors: "value",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Execution Selector",
		description:
			"Execution model or role for configured Prewalk and /prewalk. --prewalk-into can override it at launch. Auto Prewalk uses its own target.",
	},
});

export const cfgPrewalkPlannerFallbacks = register({
	id: "prewalk.plannerFallbacks",
	modelSelectors: "list",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Planning Fallbacks",
		description:
			"If the planning selector is unavailable, try these role aliases or provider/model:effort selectors in order.",
		editor: "json",
		ordered: true,
	},
});

export const cfgPrewalkExecutionFallbacks = register({
	id: "prewalk.executionFallbacks",
	modelSelectors: "list",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Execution Fallbacks",
		description:
			"If the execution selector is unavailable, try these role aliases or provider/model:effort selectors in order.",
		editor: "json",
		ordered: true,
	},
});

export const cfgPrewalkAuto = register({
	id: "prewalk.auto",
	type: "enum",
	values: ["off", "suggest", "on", "escalate"] as const,
	default: "off",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Auto Prewalk",
		description:
			"Send eligible tasks and recent context to a native judge when available. Suggest reports; On may arm a handoff. Skipped in Plan Mode or if already armed.",
		options: [
			{ value: "off", label: "Off", description: "Never classify prompts for prewalk" },
			{
				value: "suggest",
				label: "Suggest",
				description:
					"Classify each task and report the decision, and whether Escalate would plan on another model, without arming prewalk",
			},
			{
				value: "on",
				label: "On",
				description:
					"Arm confident handoffs; restore the planner for the next task unless a later selection takes over.",
			},
			{
				value: "escalate",
				label: "Escalate",
				description:
					"Like On, but plan on the Prewalk planning model (prewalk.from) first: a confidently front-loaded task moves there before setup and hands off from it; the next task starts back where this one started. When the planning model is already active, this is On, except that '@initial' then has nothing to hand back to",
			},
		],
	},
});

export const cfgPrewalkAutoTarget = register({
	id: "prewalk.autoTarget",
	modelSelectors: "value",
	type: "string",
	default: "@smol",
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Auto-prewalk target",
		description:
			"Model or role (default '@smol') auto-prewalk hands off to at the first edit/write. '@initial' (Escalate only) hands back to the model and thinking level the task started on.",
	},
});

/** `escalate` judge budget: every routed task waits for the judge before setup (measured p50 194 ms, p95 240 ms). */
export const cfgPrewalkEscalateTimeoutMs = register({
	id: "prewalk.escalateTimeoutMs",
	type: "number",
	default: 1_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("prewalk.escalateTimeoutMs must be a positive safe integer");
		}
	},
	ui: {
		tab: "model",
		group: "Prewalk",
		label: "Escalate judge timeout",
		description:
			"Milliseconds (default 1000) Auto Prewalk's Escalate mode waits for the judge before setup; a slower answer leaves the task on the active model. Raise it for a judge that routinely answers in more than a second.",
	},
});

/** `prewalk.autoTarget` value that hands an `escalate` task back to the model and effort it started on. */
export const PREWALK_INITIAL_TARGET = "@initial";

function isPositiveLimit(limit: unknown): limit is number {
	return typeof limit === "number" && Number.isFinite(limit) && limit > 0;
}

/** Per-provider request limits floored to whole numbers ≥ 1; non-positive or non-numeric entries are dropped. */
export function normalizeProviderMaxInFlightRequests(value: unknown): Record<string, number> {
	const normalized: Record<string, number> = {};
	if (!isRecord(value)) return normalized;
	for (const provider in value) {
		const limit = value[provider];
		if (isPositiveLimit(limit)) normalized[provider] = Math.max(1, Math.floor(limit));
	}
	return normalized;
}

/**
 * Per-provider request limits floored to whole numbers ≥ 1.
 *
 * @throws Error naming every provider whose limit is not a positive number.
 */
export function validateProviderMaxInFlightRequests(value: unknown): Record<string, number> {
	if (isRecord(value)) {
		const invalidProviders: string[] = [];
		for (const provider in value) if (!isPositiveLimit(value[provider])) invalidProviders.push(provider);
		if (invalidProviders.length > 0) {
			throw new Error(`Provider request limits must be positive numbers: ${invalidProviders.join(", ")}`);
		}
	}
	return normalizeProviderMaxInFlightRequests(value);
}

export const cfgProvidersMaxInFlightRequests = register({
	id: "providers.maxInFlightRequests",
	type: "record",
	default: EMPTY_NUMBER_RECORD,
	validate: validateProviderMaxInFlightRequests,
	normalize: validateProviderMaxInFlightRequests,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Max In-Flight Requests",
		description:
			'Maximum concurrent LLM requests per provider id (for example "openai" or "anthropic"), shared across local OMP processes with this config root. Omitted providers use their auth rule\'s cap, if any, and are otherwise unlimited; an entry may lower that cap but never raise it.',
	},
});
effect(cfgProvidersMaxInFlightRequests, limits =>
	configureProviderMaxInFlightRequests(normalizeProviderMaxInFlightRequests(limits)),
);
// The limits bind every omp process of this config root, through the daemon.
// Subprocess entrypoints install explicitly; this covers hosts embedded
// through the session/settings graph.
installDaemonProviderSlotBroker();

export const cfgImagesDescribeForTextModels = register({
	id: "images.describeForTextModels",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Vision",
		label: "Describe Images for Text Models",
		description:
			"When an image is attached to a model without vision support, save it under local:// and inject a description from a vision-capable model instead of dropping it",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Model
// ────────────────────────────────────────────────────────────────────────

// Reasoning and prompts
export const cfgDefaultThinkingLevel = register({
	id: "defaultThinkingLevel",
	type: "enum",
	values: [...THINKING_EFFORTS, AUTO_THINKING],
	default: "high",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Thinking Level",
		description: "Reasoning depth or mode for thinking-capable models",
		options: [getConfiguredThinkingLevelMetadata(AUTO_THINKING), ...THINKING_EFFORTS.map(getThinkingLevelMetadata)],
	},
});

export const cfgHideThinkingBlock = register({
	id: "hideThinkingBlock",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Hide Thinking Blocks",
		description: "Hide thinking blocks in assistant responses",
	},
});

export const cfgExpandThinkingBlocks = register({
	id: "expandThinkingBlocks",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Expand Thinking Blocks",
		description: "Keep finished thinking blocks expanded instead of collapsing them when the turn ends",
		condition: "nativeRendering",
	},
});

export const cfgProseOnlyThinking = register({
	id: "proseOnlyThinking",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Prose Only Thinking",
		description: "Omit code blocks from thinking summaries and replace them with an ellipsis",
	},
});

export const cfgOmitThinking = register({
	id: "omitThinking",
	roleScoped: true,
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Omit Thinking summaries",
		description: "Instruct upstream providers to completely omit thinking summaries from responses (where supported)",
	},
});

export const cfgThinkingProgressUpdates = register({
	id: "thinkingProgressUpdates",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Progress updates instead of summaries",
		description:
			"Show the short progress notes a model writes between tool calls instead of thinking summaries (Claude Fable 5, Mythos 5.1+, Opus 5.5, Sonnet 5.5)",
	},
});

export const cfgExternalThinking = register({
	id: "externalThinking",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "External Thinking",
		description: "`think` replaces reasoning. Its notes can appear in chat and be saved.",
		warning: "At your own risk: providers have flagged this request shape as abuse, up to account-level enforcement",
	},
});

export const cfgModelLoopGuardEnabled = register({
	id: "model.loopGuard.enabled",
	type: "boolean",
	default: true,
	// Kill switch shared with pi-ai's stream-level guard (`utils/thinking-loop.ts`); only `1` disables.
	env: { name: "PI_NO_THINKING_LOOP_GUARD", parse: raw => (raw === "1" ? false : undefined) },
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard",
		description:
			"Stop reasoning loops in supported streams. Retries need budget. Scan Prose also checks visible text.",
	},
});

export const cfgModelLoopGuardCheckAssistantContent = register({
	id: "model.loopGuard.checkAssistantContent",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard Scan Prose",
		description: "With Loop Guard on, scan visible text for loops until the model starts a tool call.",
	},
});

export const cfgModelLoopGuardToolCallReminder = register({
	id: "model.loopGuard.toolCallReminder",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Loop Guard Tool-Call Reminder",
		description:
			"When a Gemini reasoning stream emits many consecutive planning headers without calling a tool, cut the reasoning and continue with a reminder to issue a tool call (requires Loop Guard)",
	},
});

export const cfgModelToolCallLoopGuardEnabled = register({
	id: "model.toolCallLoopGuard.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Guard",
		description: "Detect repeated tool-call patterns across turns and inject a corrective steer",
	},
});

export const cfgModelToolCallLoopGuardThreshold = register({
	id: "model.toolCallLoopGuard.threshold",
	type: "number",
	default: 5,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Threshold",
		description: "Consecutive repeated tool-call patterns required before the corrective steer is injected",
	},
});

export const cfgModelToolCallLoopGuardExemptTools = register({
	id: "model.toolCallLoopGuard.exemptTools",
	type: "array",
	default: DEFAULT_TOOL_CALL_LOOP_EXEMPT_TOOLS,
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Tool-Call Loop Exempt Tools",
		description:
			"Turns using only these tools do not trigger reminders. Use tool or mounted command names. Advisors share the list.",
	},
});

export const cfgInlineToolDescriptors = register({
	id: "inlineToolDescriptors",
	type: "enum",
	values: ["auto", "on", "off"] as const,
	default: "auto",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Inline Tool Descriptors",
		description: "Move tool descriptions from schemas to the system prompt. Auto does this only for Gemini models.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Inline descriptors for Gemini models; keep them in tool schemas otherwise",
			},
			{ value: "on", label: "On", description: "Always inline descriptors in the system prompt" },
			{ value: "off", label: "Off", description: "Keep descriptors in provider tool schemas only" },
		],
	},
});

export const cfgIncludeModelInPrompt = register({
	id: "includeModelInPrompt",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Include Model in Prompt",
		description: "Surface the active model identifier in the system prompt so the agent knows which model it is",
	},
});

/** Template paths must not depend on the session cwd: absolute, or under the user's home via `~`. */
function isUserTemplatePath(templatePath: unknown): templatePath is string {
	if (typeof templatePath !== "string") return false;
	return templatePath.startsWith("~/") || templatePath.startsWith("~\\") || path.isAbsolute(templatePath);
}

/**
 * `systemPromptTemplates` entries, unchanged.
 *
 * @throws Error naming every blank model pattern (use SYSTEM.md / APPEND_SYSTEM.md for all models)
 * and every pattern whose template path is not absolute or `~/`-relative.
 */
export function validateSystemPromptTemplates(value: unknown): Record<string, string> {
	if (!isRecord(value)) return EMPTY_STRING_RECORD;
	const blankPatterns: string[] = [];
	const invalidPaths: string[] = [];
	for (const pattern in value) {
		if (!pattern.trim()) blankPatterns.push(JSON.stringify(pattern));
		else if (!isUserTemplatePath(value[pattern])) invalidPaths.push(pattern);
	}
	const problems: string[] = [];
	if (blankPatterns.length > 0) {
		problems.push(
			`model patterns must not be blank (use SYSTEM.md or APPEND_SYSTEM.md for every model): ${blankPatterns.join(", ")}`,
		);
	}
	if (invalidPaths.length > 0) {
		problems.push(`template paths must be absolute or start with ~/: ${invalidPaths.join(", ")}`);
	}
	if (problems.length > 0) throw new Error(`systemPromptTemplates ${problems.join("; ")}`);
	return value as Record<string, string>;
}

/**
 * Per-model system prompt: model-selector substring (case-insensitive) → template path. Config-file only.
 * Templates should be copies of the bundled `src/prompts/system/system-prompt.md`; see docs/system-prompt-customization.md.
 */
export const cfgSystemPromptTemplates = register({
	id: "systemPromptTemplates",
	type: "record",
	default: EMPTY_STRING_RECORD,
	validate: validateSystemPromptTemplates,
	normalize: validateSystemPromptTemplates,
});

/** {@link cfgSystemPromptTemplates} compiled for `matchModelPattern`. */
export const systemPromptTemplatePatterns = cfgSystemPromptTemplates.map(templates =>
	compileModelPatterns(templates, (templatePath: string) => templatePath),
);

export const cfgIncludeWorkspaceTree = register({
	id: "includeWorkspaceTree",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Include Workspace Tree",
		description:
			"Render the workspace directory tree in the system prompt. WARNING: This can bust prompt caching across sessions when files are modified.",
	},
});

export const cfgSkillful = register({
	id: "skillful",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "List Skills in Prompt",
		description:
			"List available skills in the system prompt; disable to save context and toggle per-session with /skillful",
	},
});

/** Personality preset. */
export type Personality = (typeof BUILTIN_PERSONALITIES)[number];

/** Named personality definitions merge across global, project and session settings. */
export const cfgCustomPersonalities = register({
	id: "customPersonalities",
	type: "record",
	default: {} as Record<string, string>,
	validate(value) {
		if (value === undefined) return;
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("Personalities must be a record");
		for (const [name, prompt] of Object.entries(value)) {
			if (typeof prompt !== "string") throw new Error(`Personality prompt must be text: ${name}`);
			const error = validatePersonalityDefinition({ name, prompt });
			if (error) throw new Error(`${error}: ${name}`);
		}
	},
});

export const cfgPersonality = register({
	id: "personality",
	type: "string",
	default: "default",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Personality",
		description: "Communication style rendered into the system prompt's personality block",
		options: [
			{
				value: "default",
				label: "Default",
				description: "Terse, evidence-first engineer; dense, action-oriented replies",
			},
			{
				value: "friendly",
				label: "Friendly",
				description: "Warm, encouraging collaborator focused on momentum and morale",
			},
			{
				value: "pragmatic",
				label: "Pragmatic",
				description: "Direct, efficient engineer focused on clarity and rigor",
			},
			{ value: "none", label: "None", description: "Omit the personality block entirely" },
		],
	},
});

// Sampling
export const cfgTemperature = register({
	id: "temperature",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Temperature",
		description:
			"Lower values favor more predictable wording; higher values allow more variety. -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0", label: "0", description: "Lowest sampling temperature." },
			{ value: "0.2", label: "0.2", description: "Focused" },
			{ value: "0.5", label: "0.5", description: "Balanced" },
			{ value: "0.7", label: "0.7", description: "Creative" },
			{ value: "1", label: "1", description: "Higher variety." },
		],
	},
});

export const cfgTopP = register({
	id: "topP",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Top P",
		description:
			"On supported models, keep the most likely tokens until their combined probability reaches this value. Lower values narrow the choice; -1 uses the provider default.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.1", label: "0.1", description: "Very focused" },
			{ value: "0.3", label: "0.3", description: "Focused" },
			{ value: "0.5", label: "0.5", description: "Balanced" },
			{ value: "0.9", label: "0.9", description: "Broad" },
			{ value: "1", label: "1", description: "No nucleus filtering" },
		],
	},
});

export const cfgTopK = register({
	id: "topK",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Top K",
		description:
			"Limit each next choice to the K most likely tokens (pieces of words). Smaller values allow less variety; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "1", label: "1", description: "Greedy top token" },
			{ value: "20", label: "20", description: "Focused" },
			{ value: "40", label: "40", description: "Balanced" },
			{ value: "100", label: "100", description: "Broad" },
		],
	},
});

export const cfgMinP = register({
	id: "minP",
	type: "number",
	roleScoped: true,
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Min P",
		description:
			"Filter out unlikely next tokens using a threshold from 0 to 1. Higher values narrow the choices; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.01", label: "0.01", description: "Very permissive" },
			{ value: "0.05", label: "0.05", description: "Balanced" },
			{ value: "0.1", label: "0.1", description: "Strict" },
		],
	},
});

export const cfgPresencePenalty = register({
	id: "presencePenalty",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Presence Penalty",
		description:
			"On supported models, higher values discourage reused tokens. 0 adds no penalty; -1 uses the provider default.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0", label: "0", description: "No penalty" },
			{ value: "0.5", label: "0.5", description: "Mild novelty" },
			{ value: "1", label: "1", description: "Encourage novelty" },
			{ value: "2", label: "2", description: "Strong novelty" },
		],
	},
});

export const cfgRepetitionPenalty = register({
	id: "repetitionPenalty",
	roleScoped: true,
	type: "number",
	default: -1,
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Repetition Penalty",
		description:
			"Above 1 discourages repetition; below 1 allows more of it. At 1 there is no penalty; -1 uses the provider default. Support depends on the model.",
		options: [
			{ value: "-1", label: "Default", description: "Use provider default" },
			{ value: "0.8", label: "0.8", description: "Allow repetition" },
			{ value: "1", label: "1", description: "No penalty" },
			{ value: "1.1", label: "1.1", description: "Mild penalty" },
			{ value: "1.2", label: "1.2", description: "Balanced" },
			{ value: "1.5", label: "1.5", description: "Strong penalty" },
		],
	},
});

const providerDefaultWhenNegative = (value: number): number | undefined => (value >= 0 ? value : undefined);

/** Agent sampling options; a negative sampling setting means "provider default" (`undefined`). */
export const cfgSampling = combine(
	{
		temperature: cfgTemperature,
		topP: cfgTopP,
		topK: cfgTopK,
		minP: cfgMinP,
		presencePenalty: cfgPresencePenalty,
		repetitionPenalty: cfgRepetitionPenalty,
		hideThinkingSummary: cfgOmitThinking,
	},
	values => ({
		temperature: providerDefaultWhenNegative(values.temperature),
		topP: providerDefaultWhenNegative(values.topP),
		topK: providerDefaultWhenNegative(values.topK),
		minP: providerDefaultWhenNegative(values.minP),
		presencePenalty: providerDefaultWhenNegative(values.presencePenalty),
		repetitionPenalty: providerDefaultWhenNegative(values.repetitionPenalty),
		hideThinkingSummary: values.hideThinkingSummary,
	}),
);

export const cfgTextVerbosity = register({
	id: "textVerbosity",
	roleScoped: true,
	type: "enum",
	values: ["low", "medium", "high"] as const,
	default: "low",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Text Verbosity",
		description: "OpenAI Responses and Codex response verbosity (low, medium, or high)",
		options: [
			{ value: "low", label: "Low", description: "Prefer concise responses (default)" },
			{ value: "medium", label: "Medium", description: "Balance brevity and detail" },
			{ value: "high", label: "High", description: "Prefer detailed responses" },
		],
	},
});

export const cfgTierOpenai = register({
	id: "tier.openai",
	roleScoped: true,
	type: "enum",
	values: SERVICE_TIER_OPENAI_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — OpenAI",
		description:
			"Priority can cost more. Choose a tier for supported OpenAI-family routes, including Codex and OpenRouter. None leaves it unset unless a Codex variant pins a tier.",
		options: SERVICE_TIER_OPENAI_OPTIONS,
	},
});

export const cfgTierAnthropic = register({
	id: "tier.anthropic",
	roleScoped: true,
	type: "enum",
	values: SERVICE_TIER_ANTHROPIC_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Anthropic",
		description:
			"Priority requests paid fast mode on supported direct Claude models. It has no effect on Bedrock, Vertex or OpenRouter.",
		options: SERVICE_TIER_ANTHROPIC_OPTIONS,
	},
});

export const cfgTierGoogle = register({
	id: "tier.google",
	roleScoped: true,
	type: "enum",
	values: SERVICE_TIER_GOOGLE_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Google",
		description:
			"Request a tier for supported Gemini routes, including OpenRouter. On Vertex, only Priority has an effect. None leaves the choice to the provider.",
		options: SERVICE_TIER_GOOGLE_OPTIONS,
	},
});

export const cfgTierDevin = register({
	id: "tier.devin",
	type: "enum",
	values: SERVICE_TIER_DEVIN_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Devin",
		description:
			"Processing tier for Devin requests. `priority` sends a model's fast lane (`-fast`, `-priority`, `-lightning` wire ids) where it has one; the same switch as `/fast` on a Devin model.",
		options: SERVICE_TIER_DEVIN_OPTIONS,
	},
});

/** Per-family service tiers configured by the `tier.<family>` settings; the starting `/fast` state of a fresh session. */
export const cfgTiers = combine(
	{ openai: cfgTierOpenai, anthropic: cfgTierAnthropic, google: cfgTierGoogle, devin: cfgTierDevin },
	buildServiceTierByFamily,
);

export const cfgTierSubagent = register({
	id: "tier.subagent",
	type: "enum",
	values: SERVICE_TIER_INHERIT_SETTING_VALUES,
	default: "inherit",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Subagent",
		description:
			"Choose the default tier for task and eval workers. Inherit copies the parent’s tiers at spawn. Named workers can override this.",
		options: SERVICE_TIER_SUBAGENT_OPTIONS,
	},
});

export const cfgTierAdvisor = register({
	id: "tier.advisor",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: SERVICE_TIER_INHERIT_SETTING_VALUES,
	default: "none",
	ui: {
		tab: "model",
		group: "Sampling",
		label: "Service Tier — Advisor",
		description:
			"Choose the advisors’ tier. Inherit uses the main agent’s current tier for each request; None leaves the tier unset unless the model variant pins one.",
		options: SERVICE_TIER_ADVISOR_OPTIONS,
		condition: "advisorEnabled",
	},
});

// Retries
export const cfgRetryEnabled = register({ id: "retry.enabled", type: "boolean", default: true });

export const cfgRetryMaxRetries = register({
	id: "retry.maxRetries",
	type: "number",
	default: 10,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Attempts",
		description: "Maximum retry attempts on API errors",
		options: [
			{ value: "1", label: "1 retry" },
			{ value: "2", label: "2 retries" },
			{ value: "3", label: "3 retries" },
			{ value: "5", label: "5 retries" },
			{ value: "10", label: "10 retries" },
		],
	},
});

export const cfgRetryBaseDelayMs = register({ id: "retry.baseDelayMs", type: "number", default: 500 });

export const cfgRetryMaxDelayMs = register({
	id: "retry.maxDelayMs",
	type: "number",
	default: 5 * 60 * 1000,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Max Retry Delay",
		description:
			"Cap session retry waits in milliseconds; try an eligible fallback or report the error if exceeded. 0 removes the cap. Wait For Usage Reset can bypass the session cap.",
	},
});

export const cfgRetryWaitForUsageReset = register({
	id: "retry.waitForUsageReset",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Wait For Usage Reset",
		description:
			"Allow waits past retry.maxDelayMs for provider-reported quota resets, including for subagents. In the main session, interrupting cancels the wait.",
	},
});

export const cfgRetryModelFallback = register({
	id: "retry.modelFallback",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Model Fallback",
		description:
			"Allow retry recovery to switch to models in retry.fallbackChains after provider errors. Independent of Auto-Promote Context",
	},
});

export const cfgRetryFallbackOn = register({
	id: "retry.fallbackOn",
	type: "enum",
	values: ["any", "usage-limit", "except-usage-limit"] as const,
	default: "any",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Fallback Trigger",
		description: "Which failed requests may switch to a configured fallback model",
		options: [
			{ value: "any", label: "Any error", description: "Every provider error may switch models" },
			{
				value: "usage-limit",
				label: "Usage limits only",
				description: "Switch only on a usage limit; retry other errors on the same model, then surface them",
			},
			{
				value: "except-usage-limit",
				label: "All but usage limits",
				description: "Wait out or surface a usage limit; switch on other errors",
			},
		],
	},
});

export const cfgRetryRateLimitWalksChain = register({
	id: "retry.rateLimitWalksChain",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Rate Limit Walks Chain",
		description:
			"On a rate limit, don’t defer eligible same-provider Claude fallbacks because the current model signed the reasoning. Off keeps this deferral while that model can retry.",
	},
});

export const cfgRetryUsageAwareFallback = register({
	id: "retry.usageAwareFallback",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Usage-Aware Fallback",
		description:
			"Check quota for supported managed accounts and prefer a healthy account on the same provider. In reserve or depleted, apply the Reserve Policy; switching needs an eligible fallback.",
	},
});

export const cfgRetryUsageReservePct = register({
	id: "retry.usageReservePct",
	type: "number",
	default: DEFAULT_USAGE_RESERVE_PCT,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Reserve Margin",
		description:
			"Treat a coding-plan model as near its limit below this remaining percentage. Unknown or unmapped usage keeps the primary model.",
		condition: "usageAwareFallbackEnabled",
		options: [
			{ value: "5", label: "5%", description: "Act only when nearly exhausted" },
			{ value: "10", label: "10%", description: "Balanced safety margin" },
			{ value: "15", label: "15%", description: "Conservative" },
			{ value: "20", label: "20%", description: "Early protection" },
			{ value: "25", label: "25%", description: "Very conservative" },
		],
	},
});

export const cfgRetryUsageReservePolicy = register({
	id: "retry.usageReservePolicy",
	type: "enum",
	values: ["confirm", "auto", "fail-closed"] as const,
	default: "confirm",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Reserve Policy",
		description: "What to do when every same-provider coding-plan account is inside the reserve margin.",
		condition: "usageAwareFallbackEnabled",
		options: [
			{
				value: "confirm",
				label: "Confirm interactively",
				description: "Keep interactive sessions on the primary until confirmed; background agents auto-fallback",
			},
			{
				value: "auto",
				label: "Auto-fallback",
				description: "Always select the next eligible configured fallback",
			},
			{
				value: "fail-closed",
				label: "Fail closed",
				description: "Do not spend reserve quota or select a fallback",
			},
		],
	},
});

export const cfgRetryFallbackChains = register({
	id: "retry.fallbackChains",
	type: "record",
	default: EMPTY_STRING_ARRAYS_RECORD,
	validate(raw) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		for (const [key, entries] of Object.entries(raw)) {
			if (isRegexSelectorPattern(key)) compileSelectorRegex(key);
			if (!Array.isArray(entries)) continue;
			for (const entry of entries) {
				if (typeof entry === "string" && isRegexSelectorPattern(entry)) compileSelectorRegex(entry);
			}
		}
	},
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Retry Fallback Chains",
		description:
			'JSON object mapping model roles, model selectors ("provider/model-id"), or provider wildcards ("provider/*") to ordered fallback selectors, e.g. {"default":["openai/gpt-4o-mini"],"google/*":["google-vertex/*"]}. Model-oriented keys apply whenever that model/provider is active, regardless of role; a "provider/*" entry keeps the failing model\'s id and swaps the provider. An id-prefixed wildcard ("openrouter/google/*") re-prefixes the failing model\'s bare id (google/gemini-x -> openrouter/google/gemini-x) and, used as a key, matches only that provider\'s ids under the prefix. A fallback entry may carry an explicit thinking suffix ("provider/model:low", ":high", ":max", ":off"); a bare entry inherits the failing turn\'s effort, and "provider/*" entries always inherit.',
	},
});

export const cfgRetryFallbackRevertPolicy = register({
	id: "retry.fallbackRevertPolicy",
	type: "enum",
	values: ["cooldown-expiry", "never"] as const,
	default: "cooldown-expiry",
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Fallback Revert Policy",
		description: "When to return to the primary model after a fallback",
		options: [
			{
				value: "cooldown-expiry",
				label: "Cooldown expiry",
				description: "Return to the primary model after its suppression window ends",
			},
			{ value: "never", label: "Never", description: "Stay on the fallback model until manually changed" },
		],
	},
});

/** Retry/backoff and usage-aware fallback policy (`retry.*` except fallback chains/revert policy). */
export const cfgRetry = combine({
	enabled: cfgRetryEnabled,
	maxRetries: cfgRetryMaxRetries,
	baseDelayMs: cfgRetryBaseDelayMs,
	maxDelayMs: cfgRetryMaxDelayMs,
	waitForUsageReset: cfgRetryWaitForUsageReset,
	modelFallback: cfgRetryModelFallback,
	fallbackOn: cfgRetryFallbackOn,
	rateLimitWalksChain: cfgRetryRateLimitWalksChain,
	usageAwareFallback: cfgRetryUsageAwareFallback,
	usageReservePct: cfgRetryUsageReservePct,
	usageReservePolicy: cfgRetryUsageReservePolicy,
});

/** Retry/backoff policy ({@link cfgRetry}). */
export type RetrySettings = SettingValueOf<typeof cfgRetry>;

export const cfgProvidersAnthropicServerSideFallback = register({
	id: "providers.anthropic.serverSideFallback",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Anthropic Server-Side Fallback (Fable / Mythos)",
		description:
			"Request an Anthropic-side retry on Opus 5 for eligible Fable or Mythos safety refusals. This is separate from NeoPi’s retry fallback chains.",
	},
});

export const cfgProvidersAnthropicDumpRefusals = register({
	id: "providers.anthropic.dumpRefusals",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Save Refused Requests",
		description:
			"When Claude refuses a request, save the request and the reply streamed before the refusal to ~/.omp/logs/http-400-requests/ (kept 7 days, 64 MB total); the error names the file",
	},
});

export const cfgProvidersAnthropicCacheKeepalive = register({
	id: "providers.anthropic.cacheKeepalive",
	type: "boolean",
	default: true,
	ui: {
		tab: "model",
		group: "Retry & Fallback",
		label: "Anthropic Cache Keepalive",
		description:
			"Keep a Claude subscription session's 1-hour prompt cache warm while you are active, renewing it every 30 seconds (Anthropic `cache-keepalive-2026-09-03` beta, when your account offers it). While renewed, the cache expires about 5 minutes after the last renewal instead of 1 hour after the last request.",
	},
});

/**
 * Anthropic subscription slow mode (`off` | `auto`). Deliberately has no
 * `/settings` UI: `/slow on|off` on an Anthropic model is the only switch.
 * `auto` switches to low priority automatically when a Claude subscription
 * hits its 5-hour limit and Anthropic offers it. Wrap-up allowance tracking
 * runs either way; this only gates the low-priority lane.
 */
export const cfgProvidersAnthropicSlowMode = register({
	id: "providers.anthropic.slowMode",
	type: "enum",
	values: ["off", "auto"] as const,
	default: "off" as const,
});

// Provider selection
export const cfgProvidersOllamaCloudMaxConcurrency = register({
	id: "providers.ollama-cloud.maxConcurrency",
	type: "number",
	default: 3,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Ollama Cloud Max Concurrency",
		description:
			"Limit parallel Ollama Cloud model requests from sessions on the same thread. Other worker threads have their own limit. 0 removes this cap.",
	},
});

export const cfgProvidersWebSearchTimeoutSeconds = register({
	id: "providers.webSearchTimeoutSeconds",
	type: "number",
	default: DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Web Search Timeout",
		description: `Hard timeout for each provider's search transport before web_search advances to the next fallback, in seconds (maximum ${MAX_WEB_SEARCH_TIMEOUT_SECONDS})`,
		options: [
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "180", label: "3 minutes" },
			{ value: "300", label: "5 minutes" },
		],
	},
});

/**
 * Whether OpenAI API web search may fetch live pages. Off sends
 * `external_web_access: false`, so search reads only OpenAI's cached index;
 * healthcare configurations then search only their clinical index.
 */
export const cfgProvidersOpenaiExternalWebAccess = register({
	id: "providers.openaiExternalWebAccess",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "OpenAI Live Web Search",
		description:
			"Let OpenAI API web search fetch live pages. Off, it searches only OpenAI's cached index; healthcare models search only their clinical index.",
	},
});

export const cfgProvidersFireworksTier = register({
	id: "providers.fireworksTier",
	type: "enum",
	values: ["standard", "priority"] as const,
	default: "standard",
	ui: {
		tab: "providers",
		group: "Fireworks",
		label: "Fireworks Tier",
		description:
			"Choose Standard or Priority for Fireworks. Priority can improve reliability at higher per-token prices. Fast (`-fast`) models use a separate route.",
		options: [
			{ value: "standard", label: "Standard", description: "Omit the tier unless the model variant specifies one." },
			{
				value: "priority",
				label: "Priority",
				description: "Request the premium route for eligible models; it can cost more.",
			},
		],
	},
});

export const cfgProvidersTinyModelDevice = register({
	id: "providers.tinyModelDevice",
	type: "enum",
	values: TINY_MODEL_DEVICE_SETTING_VALUES,
	default: TINY_MODEL_DEVICE_DEFAULT,
	env: {
		name: "PI_TINY_DEVICE",
		parse: raw => TINY_MODEL_DEVICE_SETTING_VALUES.find(value => value === raw.trim().toLowerCase()),
	},
	ui: {
		tab: "providers",
		group: "Tiny Model",
		label: "Tiny Model Device",
		description: "Choose the device for local tiny models and Whisper recognition. Sherpa recognition stays on CPU.",
		options: TINY_MODEL_DEVICE_SETTING_OPTIONS,
	},
});

export const cfgProvidersTinyModelDtype = register({
	id: "providers.tinyModelDtype",
	type: "enum",
	values: TINY_MODEL_DTYPE_SETTING_VALUES,
	default: TINY_MODEL_DTYPE_DEFAULT,
	env: {
		name: "PI_TINY_DTYPE",
		parse: raw => TINY_MODEL_DTYPE_SETTING_VALUES.find(value => value === raw.trim().toLowerCase()),
	},
	ui: {
		tab: "providers",
		group: "Tiny Model",
		label: "Tiny Model Precision",
		description:
			"Choose ONNX precision for local tiny models and supported speech recognition. Default uses the model’s precision; MLX ignores it. `PI_TINY_DTYPE` overrides this.",
		options: TINY_MODEL_DTYPE_SETTING_OPTIONS,
	},
});

export const cfgProvidersAutoThinkingMaxEffort = register({
	id: "providers.autoThinkingMaxEffort",
	type: "enum",
	values: ["xhigh", "max"] as const,
	default: "xhigh",
	ui: {
		tab: "model",
		group: "Thinking",
		label: "Auto Thinking Ceiling",
		description:
			"Cap Auto at xhigh or max. In Configurable Effort, this only applies if you set a ceiling and Auto has no saved effort list. An enabled ultrathink bypasses it.",
		condition: "autoThinkingActive",
		options: [
			{
				value: "xhigh",
				label: "xhigh",
				description: "Cap at xhigh when this ceiling applies. Default in Legacy Hints.",
			},
			{
				value: "max",
				label: "max",
				description: "Allow max when this ceiling applies and the model and effort rules permit it.",
			},
		],
	},
});

export const cfgFeaturesUnexpectedStopDetection = register({
	id: "features.unexpectedStopDetection",
	type: "enum",
	values: ["none", "mechanical", "smart"] as const,
	default: "mechanical",
	ui: {
		tab: "interaction",
		group: "Agent",
		label: "Unexpected Stops",
		description:
			"Retry signed reasoning-only stops. Smart can send a text reply and part of your request to a judge for a billed check. Empty-response retries are separate.",
		options: [
			{ value: "none", label: "None", description: "Disabled" },
			{
				value: "mechanical",
				label: "Mechanical",
				description: "Retry signed reasoning-only stops.",
			},
			{
				value: "smart",
				label: "Smart",
				description: "Also use the configured judge on eligible text-only replies.",
			},
		],
	},
});

export const cfgProvidersKimiApiFormat = register({
	id: "providers.kimiApiFormat",
	type: "enum",
	values: ["auto", "openai", "anthropic"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Kimi API Format",
		description: "API format for Kimi Code provider (auto follows live model metadata)",
		options: [
			{ value: "auto", label: "Auto", description: "Use the model's server-declared protocol" },
			{ value: "openai", label: "OpenAI", description: "api.kimi.com" },
			{ value: "anthropic", label: "Anthropic", description: "api.moonshot.ai" },
		],
	},
});

export const cfgProvidersOpenaiWebsockets = register({
	id: "providers.openaiWebsockets",
	type: "enum",
	values: ["auto", "off", "on"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Codex WebSockets",
		description:
			"Set the WebSocket preference for OpenAI Codex only. The model or session can block it, and `PI_CODEX_WEBSOCKET` can override this preference.",
		options: [
			{ value: "auto", label: "Auto", description: "Use Codex model defaults" },
			{ value: "off", label: "Prefer HTTP", description: "Prefer HTTP." },
			{ value: "on", label: "Prefer WebSockets", description: "Prefer WebSockets when allowed." },
		],
	},
});

export const cfgProvidersOpenaiResponsesWebsockets = register({
	id: "providers.openaiResponsesWebsockets",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Responses WebSockets",
		description:
			"Allow catalog-supported standard Responses models to use WebSockets. A model or request that disables WebSockets still takes precedence.",
	},
});

/**
 * Whether omp pass (`stencil` provider) and auth-gateway (`transport: pi-native`) session turns go
 * through the WebSocket delta tunnel; a refused upgrade falls back to HTTP.
 */
export const cfgProvidersDeltaTunnel = register({
	id: "providers.deltaTunnel",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Delta Tunnel",
		description:
			"Send omp pass and auth-gateway requests over one WebSocket per session, uploading only what changed since the previous request; falls back to HTTP when the server refuses it",
	},
});

export const cfgProvidersOpenaiLiveSteering = register({
	id: "providers.openaiLiveSteering",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenAI Live Steering",
		description:
			"Deliver messages typed while a GPT-6 response streams into that response over the Codex WebSocket, instead of waiting for the next tool boundary",
	},
});

export const cfgProvidersGeminiStreamToolArguments = register({
	id: "providers.geminiStreamToolArguments",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Gemini Streamed Tool Arguments",
		description:
			"Stream Gemini 3+ tool-call arguments as they are generated (Vertex AI, Google AI Ultra). Long calls show progress instead of a silent stream, but fail as malformed far more often",
	},
});

export const cfgProvidersMuseCodeStoreResponses = register({
	id: "providers.muse-code.storeResponses",
	type: "boolean",
	default: false,
	env: "PI_MUSE_STORE_RESPONSES",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Muse Code Stored Responses",
		description:
			"Store Muse Code results on Meta's servers so a turn whose connection drops is recovered instead of re-run. Stored runs keep prompts and outputs on Meta's side.",
	},
});
// Process-wide too, so side requests that call `completeSimple`/`streamSimple`
// directly (titles, commit messages, memories) follow the setting.
effect(cfgProvidersMuseCodeStoreResponses, enabled => configureProviderStoreResponses({ "muse-code": enabled }));

/** Config-file only: daily deletion of agy conversations untouched for 14 days. */
export const cfgProvidersAntigravityCliConversationSweep = register({
	id: "providers.antigravity-cli.conversationSweep",
	type: "boolean",
	default: true,
});
effect(cfgProvidersAntigravityCliConversationSweep, enabled => configureAgyConversationSweep(enabled));

export const cfgProvidersOpenaiCodexDaybreak = register({
	id: "providers.openai-codex.daybreak",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Codex Daybreak Blue",
		description:
			"OpenAI may use Daybreak Blue session content to improve its models. Request the program automatically for eligible ChatGPT accounts; turning it off does not block dedicated models.",
	},
});
// Sessions pass their own value per request; this process-wide default covers
// callers without a session stream function (titles, commit messages, memories).
effect(cfgProvidersOpenaiCodexDaybreak, enabled => configureCodexAccessPrograms(enabled));

export const cfgProvidersCacheRetention = register({
	id: "providers.cacheRetention",
	type: "enum",
	values: CACHE_RETENTION_SETTING_VALUES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Prompt Cache Retention",
		description:
			"Set default prompt cache retention. Off omits cache requests and affinity; providers may still cache. Auto honors PI_CACHE_RETENTION. Individual requests can override this setting.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Use provider defaults unless PI_CACHE_RETENTION is set. Supported Anthropic subscriber routes default to 1h.",
			},
			{
				value: "short",
				label: "Short",
				description: "Request shorter retention where supported.",
			},
			{
				value: "long",
				label: "Long",
				description:
					"Request longer retention where supported. Actual lifetimes depend on the model and provider, and cache writes may cost more.",
			},
			{
				value: "none",
				label: "Off",
				description: "Do not request caching or cache-affinity routing. Providers may still cache automatically.",
			},
		],
	},
});

/**
 * `providers.cacheRetention` as a request's `cacheRetention`. `auto` leaves it
 * unset so provider defaults and the `PI_CACHE_RETENTION` override keep working.
 */
export function configuredCacheRetention(scope: ScopeLike): CacheRetention | undefined {
	const retention = cfgProvidersCacheRetention.get(scope);
	return retention === "auto" ? undefined : retention;
}

export const cfgProvidersCacheWarming = register({
	id: "providers.cacheWarming",
	type: "enum",
	values: ["off", "streaming", "idle"] as const,
	default: "idle",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Warming",
		description:
			"Refresh the last request's prompt-cache entry shortly before it expires (Anthropic max_tokens 0 pre-warm, else a capped replay)",
		options: [
			{ value: "off", label: "Off", description: "Disable cache warming" },
			{
				value: "streaming",
				label: "Streaming",
				description: "Protect expensive prefixes during long tool executions; stops when the agent settles",
			},
			{
				value: "idle",
				label: "Idle",
				description:
					"Also refresh eligible caches for up to 30 min after non-subagent runs. Expected savings guide the default decision.",
			},
		],
	},
});

export const cfgProvidersCacheWarmingStrategy = register({
	id: "providers.cacheWarmingStrategy",
	type: "enum",
	values: ["auto", "keepalive", "compact"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Warming Strategy",
		description:
			"During a long tool call, Auto refreshes while worthwhile, then may compact. Keep Alive never compacts. Compact can compact at the first decision if eligible.",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Refresh while the refresh spend stays within the cheaper buy-out, then compact large prompts or let the entry expire",
			},
			{ value: "keepalive", label: "Keep Alive", description: "Never compact; refresh until it stops paying" },
			{
				value: "compact",
				label: "Compact",
				description: "Compact at the first eligible decision.",
			},
		],
	},
});

export const cfgProvidersCacheWarmingCompactPercent = register({
	id: "providers.cacheWarmingCompactPercent",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Bridge Compaction Percent",
		description:
			"Prompt-size threshold for bridge compaction during a run. Use the lower of this share of the model’s context and the token threshold. If context size is unknown, use tokens.",
		options: [
			{ value: "40", label: "40%" },
			{ value: "50", label: "50%" },
			{ value: "60", label: "60%" },
			{ value: "70", label: "70%" },
			{ value: "80", label: "80%" },
		],
	},
});

export const cfgProvidersCacheWarmingCompactTokens = register({
	id: "providers.cacheWarmingCompactTokens",
	type: "number",
	default: 150_000,
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "Cache Bridge Compaction Tokens",
		description:
			"Prompt tokens needed to consider bridge compaction during a run. The lower of this and the percentage threshold applies; use this alone if context size is unknown.",
		options: [
			{ value: "50000", label: "50K tokens" },
			{ value: "100000", label: "100K tokens" },
			{ value: "150000", label: "150K tokens" },
			{ value: "200000", label: "200K tokens" },
			{ value: "300000", label: "300K tokens" },
		],
	},
});

export const cfgProvidersStreamFirstEventTimeoutSeconds = register({
	id: "providers.streamFirstEventTimeoutSeconds",
	type: "number",
	default: -1,
	ui: {
		tab: "providers",
		group: "Timeouts",
		label: "Stream First Event Timeout",
		description:
			"Seconds to wait for the first model stream event; -1 uses provider/env defaults, 0 disables the watchdog",
		options: [
			{ value: "-1", label: "Auto", description: "Use provider defaults and PI_* timeout env vars" },
			{ value: "0", label: "Off", description: "Disable first-event timeout" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgProvidersStreamIdleTimeoutSeconds = register({
	id: "providers.streamIdleTimeoutSeconds",
	type: "number",
	default: -1,
	ui: {
		tab: "providers",
		group: "Timeouts",
		label: "Stream Idle Timeout",
		description:
			"Seconds a model stream may stay silent between events; -1 uses provider/env defaults, 0 disables the watchdog",
		options: [
			{ value: "-1", label: "Auto", description: "Use provider defaults and PI_* timeout env vars" },
			{ value: "0", label: "Off", description: "Disable idle timeout" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
			{ value: "1800", label: "30 minutes" },
		],
	},
});

export const cfgProvidersOpenrouterVariant = register({
	id: "providers.openrouterVariant",
	type: "enum",
	values: ["default", "nitro", "floor", "online", "exacto"] as const,
	default: "default",
	ui: {
		tab: "providers",
		group: "Protocol",
		label: "OpenRouter Routing",
		description:
			"Default routing-variant suffix appended to OpenRouter model IDs (overridden when the selector already names a variant)",
		options: [
			{ value: "default", label: "Default", description: "No suffix; use OpenRouter's default routing" },
			{ value: "nitro", label: ":nitro", description: "Prioritize throughput / lowest latency" },
			{ value: "floor", label: ":floor", description: "Prioritize cheapest available provider" },
			{ value: "online", label: ":online", description: "Enable OpenRouter's web-search plugin" },
			{
				value: "exacto",
				label: ":exacto",
				description: "Cherry-picked high-quality providers (only defined for select models)",
			},
		],
	},
});

export const cfgProvidersFetch = register({
	id: "providers.fetch",
	type: "enum",
	values: ["auto", "local", "parallel", "firecrawl", "jina"] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Fetch Provider",
		description: "Reader backend priority for the fetch/read URL tool",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Priority: local > parallel > firecrawl > jina",
			},
			{ value: "local", label: "Local", description: "In-process reader engine (always available)" },
			{ value: "parallel", label: "Parallel", description: "Requires PARALLEL_API_KEY" },
			{ value: "firecrawl", label: "Firecrawl", description: "Requires FIRECRAWL_API_KEY" },
			{ value: "jina", label: "Jina", description: "Uses r.jina.ai reader (JINA_API_KEY optional)" },
		],
	},
});

/**
 * Whether `web_search` offers the model a per-request `provider` argument. Its
 * choices are the search families of the configured `web` chain; a named family
 * runs only its own chain entries and never falls back to another engine.
 */
export const cfgProvidersWebSearchProviderChoice = register({
	id: "providers.webSearchProviderChoice",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Model Picks Search Engine",
		description:
			"Let the model pick one engine from your web search chain per request. A picked engine does not fall back to the rest of the chain.",
	},
});

/**
 * Whether `web_search` and the URL reader may use third-party services the user
 * holds no credential for. Off, they stick to configured services; a per-request
 * `omp q --model` selector still runs.
 */
export const cfgProvidersWebKeyless = register({
	id: "providers.webKeyless",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Keyless Web Services",
		description:
			"Allow search providers and URL readers to receive queries or URLs without your credentials. Turning this off skips keyless services, except for explicit search model requests.",
	},
});

/** A saved-reset window with its own auto-redeem consent. */
export type ResetWindow = "5h" | "weekly" | "fable";

function resetWindowSetting<const Id extends string>(id: Id, label: string, description: string) {
	return register({
		id,
		globalOnly: true,
		type: "enum",
		values: ["unset", "yes", "no"] as const,
		default: "unset" as const,
		ui: {
			tab: "providers",
			group: "Services",
			label,
			description,
			options: [
				{
					value: "unset",
					label: "Unset",
					description: "Ask before automatically spending. If no confirmation dialog is available, do not spend.",
				},
				{ value: "yes", label: "Yes", description: "Spend eligible saved resets without asking." },
				{ value: "no", label: "No", description: "Never spend saved resets for this window." },
			],
		},
	});
}

// Codex saved rate-limit resets (auto-redeem)
export const cfgCodexResetsAutoRedeem5h = resetWindowSetting(
	"codexResets.autoRedeem5h",
	"Codex Auto-Redeem Saved Resets (5h)",
	"5h-only blocks or expiring resets when 5h use is highest. Unknown window: the stricter choice wins. Global only. Yes spends; No blocks; Unset asks and saves your choice.",
);

export const cfgCodexResetsAutoRedeemWeekly = resetWindowSetting(
	"codexResets.autoRedeemWeekly",
	"Codex Auto-Redeem Saved Resets (Weekly)",
	"Weekly blocks or expiring resets when weekly use is highest or tied. Unknown window: the stricter choice wins. Global only. Unset asks and saves your choice.",
);

export const cfgCodexResetsMinBlockedMinutes = register({
	id: "codexResets.minBlockedMinutes",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Auto-Redeem Min Block",
		description:
			"Only consider spending a Codex reset to clear a block if normal access is at least this many minutes away. This does not limit spending expiring credits.",
	},
});

export const cfgCodexResetsKeepCredits = register({
	id: "codexResets.keepCredits",
	type: "number",
	default: 0,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Auto-Redeem Reserve",
		description:
			"Keep this many Codex resets per account when clearing a block. 0 lets NeoPi spend the last eligible credit. The reserve does not apply to expiring credits.",
	},
});

export const cfgCodexResetsSalvageHorizonHours = register({
	id: "codexResets.salvageHorizonHours",
	type: "number",
	default: 12,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Reset Salvage Horizon",
		description:
			"Hours before expiry to consider spending a Codex reset if either chat window is at least 25% used. 0 skips early use, not the last 5 min. Consent still applies.",
	},
});

export const cfgCodexResetsExpirySalvage = register({
	id: "codexResets.expirySalvage",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Codex Reset Expiry Salvage",
		description:
			"Spend saved Codex resets that are about to expire, even when no chat window is exhausted (a full reset forfeits any remaining weekly headroom and restarts the window). Off: auto-redeem only restores an exhausted, blocked account, and expiring credits are left to lapse, including the 5-minute last chance.",
	},
});

/** Codex saved-reset auto-redeem policy (`codexResets.*`). */
export const cfgCodexResets = combine({
	autoRedeem5h: cfgCodexResetsAutoRedeem5h,
	autoRedeemWeekly: cfgCodexResetsAutoRedeemWeekly,
	minBlockedMinutes: cfgCodexResetsMinBlockedMinutes,
	keepCredits: cfgCodexResetsKeepCredits,
	salvageHorizonHours: cfgCodexResetsSalvageHorizonHours,
	expirySalvage: cfgCodexResetsExpirySalvage,
});

/** Whether automatic reset redemption asks first, spends, or remains disabled. */
export type ResetAutoRedeemMode = SettingValueOf<typeof cfgCodexResetsAutoRedeem5h>;

// Claude Cedar/Juniper/Fable rate-limit resets (independent auto-redeem consent)
export const cfgClaudeResetsAutoRedeem5h = resetWindowSetting(
	"claudeResets.autoRedeem5h",
	"Claude Auto-Redeem Saved Resets (5h)",
	"Yes auto-spends; No blocks it. Covers Cedar or Juniper for 5h-only blocks or expiry when 5h use is highest. Global only. Unset asks and saves your choice.",
);

export const cfgClaudeResetsAutoRedeemWeekly = resetWindowSetting(
	"claudeResets.autoRedeemWeekly",
	"Claude Auto-Redeem Saved Resets (Weekly)",
	"Cedar grants for weekly or model limits, including expiry if a covered non-5h limit is fullest. Global only. Yes spends; No blocks; Unset asks and saves your choice.",
);

export const cfgClaudeResetsAutoRedeemFable = resetWindowSetting(
	"claudeResets.autoRedeemFable",
	"Claude Auto-Redeem Fable Resets",
	"Fable launch grants clear Fable weekly usage, not shared weekly usage. They can also clear 5h. Global only. Yes spends; No blocks; Unset asks and saves your choice.",
);

export const cfgClaudeResetsMinBlockedMinutes = register({
	id: "claudeResets.minBlockedMinutes",
	type: "number",
	default: 60,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Auto-Redeem Min Block",
		description:
			"Spend a Claude reset to clear a block only if it covers all blocked limits and normal access is at least this many minutes away. Expiring credits are separate.",
	},
});

export const cfgClaudeResetsKeepCredits = register({
	id: "claudeResets.keepCredits",
	type: "number",
	default: 0,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Auto-Redeem Reserve",
		description:
			"Keep this many Claude resets per account when clearing a block or spending early. Last-chance spending in the final 5 min ignores the reserve. 0 lets you spend the last eligible reset.",
	},
});

export const cfgClaudeResetsSalvageHorizonHours = register({
	id: "claudeResets.salvageHorizonHours",
	type: "number",
	default: 12,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Claude Reset Salvage Horizon",
		description:
			"Hours to consider Cedar at 25% of a covered limit. 0 leaves the final 5 min for Cedar or Juniper; Fable still requires use. Consent and provider rules apply.",
	},
});

/** Claude reset auto-redeem policy (`claudeResets.*`), independent of {@link cfgCodexResets}. */
export const cfgClaudeResets = combine({
	autoRedeem5h: cfgClaudeResetsAutoRedeem5h,
	autoRedeemWeekly: cfgClaudeResetsAutoRedeemWeekly,
	autoRedeemFable: cfgClaudeResetsAutoRedeemFable,
	minBlockedMinutes: cfgClaudeResetsMinBlockedMinutes,
	keepCredits: cfgClaudeResetsKeepCredits,
	salvageHorizonHours: cfgClaudeResetsSalvageHorizonHours,
});

/** Each provider's saved-reset window settings: the only keys a consent answer is saved to. */
export const resetWindowSettings: Record<
	"openai-codex" | "anthropic",
	Partial<Record<ResetWindow, Setting<ResetAutoRedeemMode>>>
> = {
	"openai-codex": { "5h": cfgCodexResetsAutoRedeem5h, weekly: cfgCodexResetsAutoRedeemWeekly },
	anthropic: {
		"5h": cfgClaudeResetsAutoRedeem5h,
		weekly: cfgClaudeResetsAutoRedeemWeekly,
		fable: cfgClaudeResetsAutoRedeemFable,
	},
};

/** Each saved-reset window's consent; a window a provider lacks reads as `no`. */
export type ResetWindowModes = Partial<Record<ResetWindow, ResetAutoRedeemMode>>;

/** The current consent of every saved-reset window `provider` has. */
export function resetWindowModes(provider: "openai-codex" | "anthropic", scope: ScopeLike): ResetWindowModes {
	const modes: ResetWindowModes = {};
	for (const [window, setting] of Object.entries(resetWindowSettings[provider])) {
		modes[window as ResetWindow] = setting.get(scope);
	}
	return modes;
}

export const cfgThinkingBudgetsMinimal = register({ id: "thinkingBudgets.minimal", type: "number", default: 1024 });

export const cfgThinkingBudgetsLow = register({ id: "thinkingBudgets.low", type: "number", default: 2048 });

export const cfgThinkingBudgetsMedium = register({ id: "thinkingBudgets.medium", type: "number", default: 8192 });

export const cfgThinkingBudgetsHigh = register({ id: "thinkingBudgets.high", type: "number", default: 16384 });

export const cfgThinkingBudgetsXhigh = register({ id: "thinkingBudgets.xhigh", type: "number", default: 32768 });

export const cfgThinkingBudgetsMax = register({ id: "thinkingBudgets.max", type: "number", default: 32768 });

/** Token budget per thinking level (`thinkingBudgets.*`) on transports that accept reasoning token budgets. */
export const cfgThinkingBudgets = combine({
	minimal: cfgThinkingBudgetsMinimal,
	low: cfgThinkingBudgetsLow,
	medium: cfgThinkingBudgetsMedium,
	high: cfgThinkingBudgetsHigh,
	xhigh: cfgThinkingBudgetsXhigh,
	max: cfgThinkingBudgetsMax,
});

/** Rejects a cost threshold that is not a positive USD amount. */
function validateCostThreshold(id: string): (raw: unknown) => void {
	return raw => {
		if (raw === undefined || raw === null || (typeof raw === "number" && Number.isFinite(raw) && raw > 0)) return;
		throw new Error(`Invalid ${id}: expected a positive USD amount, got ${Bun.inspect(raw)}.`);
	};
}

/** Session-tree spend (USD) at which omp warns once; `--warn-cost` overrides it for one run. */
export const cfgSessionWarnCost = register({
	id: "session.warnCost",
	type: "number",
	default: undefined,
	validate: validateCostThreshold("session.warnCost"),
});

/** Session-tree spend (USD) at which omp stops sending model requests; `--max-cost` overrides it for one run. */
export const cfgSessionMaxCost = register({
	id: "session.maxCost",
	type: "number",
	default: undefined,
	validate: validateCostThreshold("session.maxCost"),
});
