import { t } from "@oh-my-pi/pi-utils/i18n";
import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import { clearSubmittedText, runWithDetachedDraft } from "./helpers/draft";
import { feedback } from "../modes/view-model/chrome/status-notice";
import { stripDraftPrefix } from "../modes/view-model/prompt/queue-input";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { AgentBusyError } from "@oh-my-pi/pi-agent-core";
import { errorMessage, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import { replaceTabs } from "../utils/text-width";
import {
	formatModelString,
	getModelMatchPreferences,
	type ResolveCliModelResult,
	resolveCliModel,
	splitCliModelSpeed,
} from "../config/model-resolver";
import {
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	modelSpeedError,
	realizesServiceTierSetting,
} from "../config/service-tier";
import type { Settings } from "../config/settings";
import { cfgModelsDefaultScope } from "../config/model-settings";
import {
	applyModelPreset,
	deleteModelPreset,
	findActiveModelPreset,
	formatModelPresetSwitch,
	getModelPresetNames,
	isValidModelPresetName,
	type ModelPresetSession,
	saveSessionModelPreset,
} from "../config/model-presets";
import { focusedSessionModes } from "../modes/focused-session-modes";
import { describeLoopCondition } from "../modes/loop-condition";
import {
	describeLoopLimitRuntime,
	LOOP_CONDITION_FLAGS,
	LOOP_DURATION_UNITS,
	parseLoopArgs,
} from "../modes/loop-limit";
import type { InteractiveModeContext } from "../modes/types";
import ratchetKickoffPrompt from "../prompts/ratchet-kickoff.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { modelMentionSelector } from "../session/model-mention-syntax";
import type { SamplingParameter } from "../session/session-entries";
import { CLI_THINKING_LEVELS } from "../thinking/cli-levels";
import { getConfiguredThinkingLevelMetadata } from "../thinking/levels";
import { noThinkingMessage, resolveThinkingArgument } from "./helpers/effort";
import { parseSubcommand, usage } from "./helpers/parse";
import { handleSecurityCommand } from "./helpers/security";
import { inlineChoice, replyHandlers, subcommands, thenClear, toggleTarget } from "./helpers/spec-handlers";
import {
	argumentValues,
	buildArgumentCompletions,
	buildEffortArgumentCompletions,
	buildVerbCompletions,
} from "./builtin-completions";
import type {
	ArgumentValueProvider,
	SubcommandDef,
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";
import { cfgComputerEnabled, cfgRatchetEnabled } from "../tools/settings";
import { COMPUTER_PRELUDE, switchPrelude } from "../eval/mentionable-preludes";
import { cfgPrewalkPlanner, cfgPrewalkExecution, cfgSkillful } from "../session/settings";
import { formatSlowModeResetClock } from "../session/anthropic-slow-mode";
import { cfgExtendedContext } from "../session/context-settings";
import { cfgGoalEnabled } from "../goals/settings";
import { cfgPlanEnabled } from "../plan-mode/settings";
import { formatKeyHint } from "../ui/keys/hints";
import {
	CHAT_INCLUDES,
	CHAT_MODES,
	type ChatModeChangeRequest,
	type ChatModeConfig,
	parseChatCommandArgs,
} from "../chat/chat-mode";
import { PRODUCT_NAME } from "@oh-my-pi/pi-utils";
import { completeCurrentArgument } from "./builtin-completions";
import { commandConsumed } from "./helpers/parse";

async function focusedGoal(command: ParsedSlashCommand, runtime: SlashCommandRuntime): Promise<SlashCommandResult> {
	const owner = focusedSessionModes(runtime.session);
	return owner.run(async () => {
		const { verb, rest } = parseSubcommand(command.args);
		const { goal, state } = await owner.goal.handle({ op: "get" });
		switch (verb) {
			case "":
			case "show":
				await runtime.output(
					goal
						? `${goal.status}: ${goal.objective}\nTokens used: ${goal.tokensUsed}${goal.tokenBudget === undefined ? " (unlimited)" : ` / ${goal.tokenBudget}`}; elapsed: ${goal.timeUsedSeconds}s.`
						: "No goal set. Use /goal set <objective> or /guided-goal.",
				);
				return;
			case "pause":
			case "resume":
			case "drop": {
				if (verb === "resume") await owner.assertGoalAvailable();
				const result = await owner.goal.handle({ op: verb });
				await runtime.output(result.goal ? `Goal ${result.goal.status}: ${result.goal.objective}` : "No goal set.");
				return;
			}
			case "budget": {
				const budget = rest.toLowerCase() === "off" ? undefined : Number(rest);
				if (budget !== undefined && (!/^\d+$/.test(rest) || !Number.isSafeInteger(budget) || budget <= 0)) {
					return usage("Usage: /goal budget <positive integer|off>", runtime);
				}
				await owner.goal.setBudget(budget);
				await runtime.output(
					budget === undefined ? "Goal budget cleared." : `Goal budget set to ${budget} tokens.`,
				);
				return;
			}
			default: {
				const objective = verb === "set" ? rest : command.args.trim();
				if (!objective) return usage("Usage: /goal set <objective>", runtime);
				await owner.setGoal(objective, verb === "set" && state?.enabled === true, runtime.focusedInput?.images);
				await runtime.output(`Goal set: ${objective}`);
				return commandConsumed({ agentInvoked: true });
			}
		}
	});
}

async function focusedPlanReview(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const owner = focusedSessionModes(runtime.session);
	return owner.run(async () => {
		const { verb, rest } = parseSubcommand(command.args);
		if (!verb) {
			const pending = [...owner.pendingPlans()];
			if (pending.length === 0) {
				await runtime.output("This agent has no plan awaiting review.");
				return;
			}
			for (const { id, title, planFilePath, planMarkdown } of pending) {
				await runtime.output(
					`${sanitizeText(title)} (${sanitizeText(planFilePath)})\n${replaceTabs(sanitizeText(planMarkdown))}\n/plan-review approve ${id} · /plan-review refine ${id} [feedback]`,
				);
			}
			return;
		}
		if (verb === "approve" || verb === "refine") {
			const id = rest.split(/\s+/, 1)[0];
			const detail = rest.slice(id.length).trim();
			if (id && (verb === "refine" || !detail)) {
				if (!owner.answerPlan(id, verb, detail || undefined)) {
					return usage("That plan is no longer awaiting review on this agent.", runtime);
				}
				await runtime.output(verb === "approve" ? "Plan approval submitted." : "Plan refinement submitted.");
				return;
			}
		}
		return usage("Usage: /plan-review [approve <id>|refine <id> [feedback]]", runtime);
	});
}

function formatChatModeStatus(config: ChatModeConfig | undefined): string {
	if (!config) return "off";
	return config.include.length > 0
		? t("commands.modes.chatInclude", { mode: config.mode, paths: config.include.join(", ") })
		: config.mode;
}

const loopFlags = argumentValues(...LOOP_CONDITION_FLAGS);
const loopUnits = argumentValues(...LOOP_DURATION_UNITS);

const loopArguments: ArgumentValueProvider = (prefix, _runtime, previous) => {
	if (previous.length === 0) {
		const compact = /^((?:\d+[a-z]+)*\d+)([a-z]*)$/i.exec(prefix);
		if (!compact) return loopFlags(prefix);
		return (
			loopUnits(compact[2]!)?.flatMap(item => {
				const value = compact[1] + item.value;
				return typeof parseLoopArgs(value) === "string"
					? []
					: [{ value, label: value.trimEnd(), preserveInputOnSubmit: /^\d+$/.test(prefix) }];
			}) ?? null
		);
	}
	const parsed = parseLoopArgs(previous.join(" "));
	if (typeof parsed === "string" || !parsed.limit || parsed.prompt || parsed.condition) return null;
	const flags = loopFlags(prefix);
	const units = parsed.limit.kind === "iterations" && !prefix.startsWith("-") ? loopUnits(prefix) : null;
	return flags && units ? [...flags, ...units] : (flags ?? units);
};

const CHAT_INCLUDE_OPTION = "--include";
const CHAT_SUBCOMMANDS: SubcommandDef[] = [
	{
		name: "chat",
		get description() {
			return t("commands.modes.chatDescription");
		},
		usage: "[--include <categories>]",
	},
	{
		name: "erp",
		get description() {
			return t("commands.modes.roleplayDescription");
		},
		usage: "[--include <categories>]",
	},
	{
		name: "raw",
		get description() {
			return t("commands.modes.noSystemPrompt");
		},
		usage: "[--include <categories>]",
	},
	{
		name: "off",
		get description() {
			return t("commands.modes.codingMode");
		},
	},
];
const chatModeCompletions = buildArgumentCompletions(CHAT_SUBCOMMANDS, { optional: true });
const chatActiveModes = argumentValues(...CHAT_MODES);

function chatIncludeCompletions(prefix: string, attached: string) {
	const parts = prefix.split(",");
	const query = parts.pop()!.toLowerCase();
	const existing = new Set(parts.map(part => part.toLowerCase()));
	const preceding = parts.length > 0 ? `${parts.join(",")},` : "";
	return CHAT_INCLUDES.filter(name => name.toLowerCase().startsWith(query) && !existing.has(name.toLowerCase())).map(
		name => ({
			label: name,
			value: `${attached}${preceding}${name} `,
		}),
	);
}

const chatArguments: ArgumentValueProvider = async (prefix, _runtime, previous) => {
	const expectingInclude = previous.at(-1) === CHAT_INCLUDE_OPTION;
	const consumed = expectingInclude ? previous.slice(0, -1) : previous;
	let request: ChatModeChangeRequest;
	try {
		request = parseChatCommandArgs(consumed.join(" "));
	} catch {
		return null;
	}
	if (request.mode === "off") return null;
	if (expectingInclude) return request.include === undefined ? chatIncludeCompletions(prefix, "") : null;
	if (request.include !== undefined) {
		return request.mode ? null : chatActiveModes(prefix);
	}
	const attached = `${CHAT_INCLUDE_OPTION}=`;
	if (prefix.startsWith(attached)) return chatIncludeCompletions(prefix.slice(attached.length), attached);
	const flag = CHAT_INCLUDE_OPTION.startsWith(prefix)
		? [{ label: CHAT_INCLUDE_OPTION, value: `${CHAT_INCLUDE_OPTION} ` }]
		: [];
	const modes = request.mode ? null : await chatModeCompletions(prefix);
	return [...(modes ?? []), ...flag];
};
export function refreshStatusLine(ctx: InteractiveModeContext): void {
	ctx.statusLine.refresh();
}

/**
 * Resolve a `/model` / `/switch` / `/prewalk` selector the way `omp bench` and
 * `--model` do: exact `provider/id`, fuzzy ids (`opus`), role aliases (`@smol`,
 * `smol`), and `:level` thinking suffixes. A leading `^` (the composer's model
 * mention completion) is accepted. Unqualified selectors prefer the session's
 * `--models` scope, else the authenticated set, before the full catalog.
 */
function resolveSessionModelSelector(
	selector: string,
	session: AgentSession,
	settings: Settings,
): ResolveCliModelResult {
	const scoped = session.scopedModels.map(entry => entry.model);
	return resolveCliModel({
		cliModel: modelMentionSelector(selector),
		modelRegistry: session.modelRegistry,
		availableModels: scoped.length > 0 ? scoped : undefined,
		settings,
		preferences: getModelMatchPreferences(settings),
	});
}

/** A `/model` or `/switch` selection: the resolved model plus its `:<speed>` suffix, if any. */
type ModelSwitch = ResolveCliModelResult & { speed?: ModelSpeed };

/** Resolve a `/model` / `/switch` selector, splitting a `:<speed>` suffix off it as `--model` does (`opus:high:fast`). */
function resolveModelSwitch(selector: string, session: AgentSession, settings: Settings): ModelSwitch {
	const { base, speed } = splitCliModelSpeed(modelMentionSelector(selector), session.modelRegistry.getAll());
	return { ...resolveSessionModelSelector(base, session, settings), speed };
}

/** TUI `/model <selector>` and `/switch <selector>`: a session-only switch, like a pick in either picker. */
async function switchModelTui(selector: string, ctx: InteractiveModeContext): Promise<void> {
	const { model, thinkingLevel, speed, warning } = resolveModelSwitch(selector, ctx.session, ctx.settings);
	if (!model) {
		ctx.showError(`Unknown model: ${selector}`);
		return;
	}
	const speedError = speed && modelSpeedError(model, speed);
	if (speedError) {
		ctx.showError(speedError);
		return;
	}
	if (warning) ctx.showStatus(warning);
	await ctx.switchSessionModel(model, thinkingLevel, speed);
}

type ResolvedModel = { model: Model<Api>; thinkingLevel: ResolveCliModelResult["thinkingLevel"] };

/** Resolve a `/prewalk` selector to a model with configured auth, or the reason it cannot be used. */
function resolveAuthedModel(selector: string, runtime: SlashCommandRuntime): ResolvedModel | string {
	const { model, thinkingLevel, error } = resolveSessionModelSelector(selector, runtime.session, runtime.settings);
	if (error || !model) return error ?? `Model "${selector}" not found`;
	if (!runtime.session.modelRegistry.hasConfiguredAuth(model)) return `No API key for ${model.provider}/${model.id}`;
	return { model, thinkingLevel };
}

async function outputCurrentModel(runtime: SlashCommandRuntime): Promise<void> {
	const model = runtime.session.model;
	await runtime.output(model ? `Current model: ${model.provider}/${model.id}` : "No model is currently selected.");
}

/** Apply a model change, report it, and notify the host; failures are reported as `<failure>: <error>`. */
async function changeModel(
	runtime: SlashCommandRuntime,
	failure: string,
	apply: () => Promise<string>,
): Promise<SlashCommandResult> {
	try {
		await runtime.output(await apply());
		await runtime.notifyTitleChanged?.();
		await runtime.notifyConfigChanged?.();
	} catch (err) {
		return usage(`${failure}: ${errorMessage(err)}`, runtime);
	}
}

function modelAutocompleteDescription(runtime: TuiSlashCommandRuntime): string {
	const model = runtime.ctx.viewSession.model;
	return model ? `Model: ${model.provider}/${model.id}` : "Model: none selected";
}

const PLAN_YOLO_REFUSAL = "Plan mode is unavailable in a --plan-yolo session.";

/**
 * Why a text-mode host cannot enter plan mode now, or `undefined` when it can.
 *
 * @param session the session that would enter plan mode
 * @returns the refusal shown to the user, if any
 */
function planModeRefusal(
	session: Pick<AgentSession, "settings" | "restrictToolNames" | "getGoalModeState" | "planYoloConfigured">,
): string | undefined {
	if (!cfgPlanEnabled.get(session.settings)) return "Plan mode is disabled. Enable it in settings (plan.enabled).";
	// `--plan-yolo` approves its own plan; explicit plan mode would lose its approval to it.
	if (session.planYoloConfigured) return PLAN_YOLO_REFUSAL;
	// Plan mode ends with `propose`, which a --no-tools session does not register.
	if (session.restrictToolNames) return "Plan mode is unavailable in a --no-tools session.";
	if (session.getGoalModeState()) return "Exit goal mode first.";
	return undefined;
}

/** TUI handler for a mode command that takes its whole draft as the mode's prompt. */
function draftModeHandler(
	run: (
		ctx: InteractiveModeContext,
		prompt: string | undefined,
		input: TuiSlashCommandRuntime["input"],
	) => Promise<boolean>,
): SlashCommandSpec["handleTui"] {
	return (command, runtime) =>
		runWithDetachedDraft(command, runtime, () => {
			const input = runtime.input;
			const richText = stripDraftPrefix(input?.richText, command.text.length - command.args.length);
			return run(runtime.ctx, command.args || undefined, input && { ...input, richText });
		});
}

/** Whether the session runs on the Ultrafast tier (`ultra`) or on Fast without Ultrafast, as `/fast` and `/ultrafast` report it. */
function speedTierEnabled(
	session: { isUltrafastModeEnabled(): boolean; isFastModeEnabled(): boolean },
	ultra: boolean,
): boolean {
	return ultra ? session.isUltrafastModeEnabled() : !session.isUltrafastModeEnabled() && session.isFastModeEnabled();
}

const completeToggle = buildVerbCompletions(subcommands({ on: "Enable this mode", off: "Disable this mode" }));

/** Fast and Ultrafast toggle their own tier; the legacy `/fast ultra` always enables Ultrafast. */
function speedToggle(name: "fast" | "ultrafast", description: string): SlashCommandSpec {
	const label = name === "ultrafast" ? "Ultrafast" : "Fast";
	return {
		name,
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: name === "ultrafast" ? "rocket" : "fast",
		description,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const session = runtime.ctx.viewSession;
			if (session.model && !realizesServiceTierSetting(MODEL_SPEED_TIERS[name], session.model)) {
				return `${label}: unavailable for ${session.model.id}`;
			}
			if (!isLocalAgentSession(session)) return description;
			return `${label}: ${speedTierEnabled(session, name === "ultrafast") ? "on" : "off"}`;
		},
		...replyHandlers(
			`Usage: /${name} [on|off]\nCheck status with /session info.`,
			(args, session) => {
				const arg = args.toLowerCase();
				const legacyUltra = name === "fast" && arg === "ultra";
				const ultra = name === "ultrafast" || legacyUltra;
				const tier = legacyUltra ? "Ultrafast" : label;
				const model = session.model;
				const enabled = speedTierEnabled(session, ultra);
				const enable = toggleTarget(legacyUltra ? "on" : arg, enabled);
				if (enable === undefined) return undefined;
				const applied = ultra
					? (!enable && (!model || serviceTierFamily(model) !== "openai")) || session.setUltrafastMode(enable)
					: session.setFastMode(enable);
				if (!applied) {
					let error = `${tier} is unavailable for ${model?.id ?? "the current model"}.`;
					if (ultra && model && realizesServiceTierSetting("priority", model)) {
						error += session.isFastModeActive() ? " Fast is already on." : " Use /fast on.";
					}
					return { error };
				}
				if (ultra && enable && model && session.effectiveServiceTier(model) === "priority") {
					return { result: `Ultrafast is unavailable on ${model.id}; fell back to Fast.` };
				}
				return `${tier} mode ${enable ? "enabled" : "disabled"}.`;
			},
			feedback.state,
		),
	};
}

/**
 * `/slow [on|off]` for the active model: the `flex` service tier on
 * OpenAI/Google, subscription low priority (`providers.anthropic.slowMode`
 * `auto`/`off`) on Anthropic. Bare invocation toggles.
 */
function runSlowCommand(args: string, session: AgentSession): string | undefined {
	const enable = toggleTarget(args.toLowerCase(), session.isSlowModeEnabled());
	if (enable === undefined) return undefined;
	const anthropic = session.model?.provider === "anthropic";
	if (!session.setSlowMode(enable)) {
		return "The current model has no slow mode: /slow uses the flex tier on OpenAI/Google models and low priority on Anthropic subscriptions.";
	}
	if (!session.isSlowModeEnabled()) {
		return anthropic ? t("commands.modes.slowOffClaude") : t("commands.modes.slowDisabled");
	}
	if (!anthropic) return t("commands.modes.slowEnabledFlex");
	const resetsAtSec = session.getAnthropicSlowModeLane()?.activeResetsAtSec();
	return resetsAtSec !== undefined
		? t("commands.modes.slowUntilReset", { time: formatSlowModeResetClock(resetsAtSec) })
		: t("commands.modes.slowAtLimit");
}

/** Tools the ratchet loop needs: the eval kernel hosts `ratchet()`, `task` runs its analyzer. */
const RATCHET_REQUIRED_TOOLS = ["eval", "task"] as const;

/**
 * Arm `/ratchet`: enable the ratchet prelude for this session (override, never persisted) and
 * render the kickoff prompt carrying the user's request as data.
 */
function prepareRatchet(session: AgentSession, request: string): { kickoff: string } | { error: string } {
	const tools = session.getEnabledToolNames();
	const missing = RATCHET_REQUIRED_TOOLS.filter(tool => !tools.includes(tool));
	if (missing.length > 0) return { error: t("commands.modes.ratchetMissingTool", { tools: missing.join(" and ") }) };
	const previous = cfgRatchetEnabled.get(session.settings);
	if (!previous) cfgRatchetEnabled.override(session.settings, true);
	if (!session.getEvalPreludes().some(definition => definition.name === "ratchet")) {
		if (!previous) cfgRatchetEnabled.override(session.settings, previous);
		return { error: t("commands.modes.ratchetUnavailable") };
	}
	const kickoff = renderPromptAsset("ratchet-kickoff.md", ratchetKickoffPrompt, {
		request: request.trim() || undefined,
		tools,
	}).trim();
	return { kickoff };
}

function shortDetail(value: string, limit = 48): string {
	const singleLine = value.replace(/\s+/g, " ").trim();
	return singleLine.length <= limit ? singleLine : `${singleLine.slice(0, limit - 1)}…`;
}

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const SAMPLING_PARAMETERS = [
	{
		name: "temperature",
		key: "temperature",
		description: "a finite non-negative number",
		accepts: value => Number.isFinite(value) && value >= 0,
	},
	{ name: "top_p", key: "topP", description: "a number from 0 to 1", accepts: value => value >= 0 && value <= 1 },
	{
		name: "top_k",
		key: "topK",
		description: "a non-negative integer",
		accepts: value => Number.isSafeInteger(value) && value >= 0,
	},
] satisfies ReadonlyArray<{
	name: string;
	key: SamplingParameter;
	description: string;
	accepts: (value: number) => boolean;
}>;

export const BUILTIN_MODE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "security",
		icon: "shield",
		get description() {
			return t("commands.modes.scanDescription", { product: PRODUCT_NAME });
		},
		allowArgs: true,
		acpInputHint: "<plan|scan|status|cancel|scans|show|import|export|validate|compare|disposition>",
		subcommands: subcommands({
			plan: "Create an immutable security scan plan",
			scan: "Start a planned or newly planned native scan",
			status: "Show native scan operation status",
			cancel: "Cancel a running native scan",
			scans: "List stored project security scans",
			show: "Render a scan or security:// resource",
			import: "Import SARIF or a Codex Security bundle",
			export: "Export a canonical bundle, SARIF, or report",
			validate: "Validate one finding with OMP-native tools",
			compare: "Compare finding lineage across two scans",
			disposition: "Set a finding disposition with rationale",
		}),
		handle: handleSecurityCommand,
	},
	{
		name: "settings",
		inline: true,
		icon: "settings",
		description: "Open settings menu",
		handleTui: thenClear(ctx => ctx.showSettingsSelector()),
	},
	{
		name: "setup",
		aliases: ["providers"],
		icon: "gear",
		get description() {
			return t("commands.modes.setupDescription");
		},
		allowArgs: true,
		subcommands: subcommands({
			providers: "Configure sign-in and web search providers",
		}),
		handleTui: thenClear(async (ctx, command) => {
			const args = command.args.trim().toLowerCase();
			if (args === "" || args === "providers") await ctx.showProviderSetup();
			else ctx.showWarning(`Usage: /${command.name} [providers]`);
		}),
	},
	{
		name: "plan",
		icon: "plan",
		get description() {
			return t("commands.modes.planDescription");
		},
		inlineHint: "[prompt]",
		acpInputHint: "[on|off|prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.focusedAgentId) return t("commands.modes.planDescription");
			if (!cfgPlanEnabled.get(runtime.ctx.settings)) return t("commands.modes.planDisabled");
			if (runtime.ctx.planModeEnabled) {
				const planFile = runtime.ctx.planModePlanFilePath;
				return t("commands.modes.planOn", { file: planFile ? ` (${path.basename(planFile)})` : "" });
			}
			if (runtime.ctx.vibeModeEnabled) return "Plan: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Plan: blocked by precise mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Plan: blocked by goal mode";
			return "Plan: off";
		},
		handle: async (command, runtime) => {
			const { session, setPlanMode } = runtime;
			if (!setPlanMode) return usage("Plan mode is not available in this mode.", runtime);

			// `on` and `off` set the mode, so a repeated request never flips it back; a bare `/plan` toggles.
			const args = command.args.trim();
			const verb = args.toLowerCase();
			const planning = session.getPlanModeState()?.enabled === true;
			let enable = true;
			if (verb === "off") enable = false;
			else if (args === "") enable = !planning;

			// Entering checks what the TUI checks; leaving works unless `--plan-yolo` owns the plan mode.
			if (enable && !planning) {
				const refusal = planModeRefusal(session);
				if (refusal) return usage(refusal, runtime);
				await setPlanMode(true);
			} else if (!enable && planning) {
				// `--plan-yolo` leaves plan mode on its own approval and restores the tools it saved.
				if (session.planYoloConfigured) return usage(PLAN_YOLO_REFUSAL, runtime);
				await setPlanMode(false);
			}

			// `/plan <task>` plans that task once plan mode is on.
			if (args !== "" && verb !== "on" && verb !== "off") return { prompt: args };
			await runtime.output(enable ? "Plan mode on." : "Plan mode off.");
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePlanModeCommand(prompt, input)),
	},
	{
		name: "plan-review",
		icon: "plan",
		get description() {
			return t("commands.modes.planReviewDescription");
		},
		allowArgs: true,
		inlineHint: "[approve <id>|refine <id> [feedback]]",
		handleFocused: focusedPlanReview,
		getTuiAutocompleteDescription: runtime =>
			runtime.ctx.planModeEnabled ? "Plan review: available" : "Plan review: plan mode inactive",
		handleTui: thenClear(ctx => ctx.openPlanReview()),
	},
	{
		name: "vibe",
		icon: "wave",
		get description() {
			return t("commands.modes.vibeDescription");
		},
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.vibeModeEnabled) return "Vibe: on";
			if (runtime.ctx.planModeEnabled) return "Vibe: blocked by plan mode";
			if (runtime.ctx.preciseModeEnabled) return "Vibe: blocked by precise mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Vibe: blocked by goal mode";
			return "Vibe: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleVibeModeCommand(prompt, input)),
	},
	{
		name: "precise",
		icon: "precise",
		description: "Toggle precise mode (auto-continues when Jev detects cut corners)",
		inlineHint: "[prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.preciseModeEnabled) return "Precise: on";
			if (runtime.ctx.planModeEnabled) return "Precise: blocked by plan mode";
			if (runtime.ctx.vibeModeEnabled) return "Precise: blocked by vibe mode";
			if (runtime.ctx.goalModeEnabled || runtime.ctx.goalModePaused) return "Precise: blocked by goal mode";
			return "Precise: off";
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handlePreciseModeCommand(prompt, input)),
	},
	{
		name: "goal",
		icon: "goal",
		description: "Toggle goal mode (persistent autonomous objective for this session)",
		subcommands: subcommands({
			set: ["Set or replace the goal", "<objective>"],
			show: "Show current goal details",
			pause: "Pause the current goal",
			resume: "Resume a paused goal",
			drop: "Drop the current goal",
			budget: ["Adjust the token budget", "<N|off>"],
		}),
		inlineHint: "[objective]",
		allowArgs: true,
		handleFocused: focusedGoal,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgGoalEnabled.get(runtime.ctx.settings)) return "Goal: disabled in settings";
			if (runtime.ctx.planModeEnabled) return "Goal: blocked by plan mode";
			if (runtime.ctx.vibeModeEnabled) return "Goal: blocked by vibe mode";
			if (runtime.ctx.preciseModeEnabled) return "Goal: blocked by precise mode";
			const state = runtime.ctx.session.getGoalModeState();
			return state
				? t("commands.modes.goalStatus", {
						status: state.goal.status,
						objective: shortDetail(state.goal.objective),
					})
				: t("commands.modes.goalOff");
		},
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleGoalModeCommand(prompt, input)),
	},
	{
		name: "guided-goal",
		icon: "compass",
		get description() {
			return t("commands.modes.goalSetupDescription");
		},
		get inlineHint() {
			return t("commands.modes.goalSetupHint");
		},
		allowArgs: true,
		handleTui: draftModeHandler((ctx, prompt, input) => ctx.handleGuidedGoalCommand(prompt, input)),
	},
	{
		name: "loop",
		icon: "loop",
		get description() {
			return `Toggle loop mode. While enabled, the next prompt you send re-submits after every yield. Bound it with a count/duration, or gate it with \`--until '<cmd>'\` / \`--while '<cmd>'\` — the command's exit status decides whether the next iteration runs. ${formatKeyHint("escape")} suspends the ongoing loop. While a loop runs, typed messages steer it once; /loop <prompt> replaces its prompt and a bare /loop disables it.`;
		},
		inlineHint: "[count|duration] [--while|--until '<cmd>'] [prompt]",
		allowArgs: true,
		getTuiArgumentCompletions: (prefix, runtime) => completeCurrentArgument(prefix, runtime, loopArguments),
		getTuiAutocompleteDescription: runtime => {
			if (!runtime.ctx.loopModeEnabled) return t("commands.modes.loopOff");
			if (runtime.ctx.loopModePaused) return t("commands.modes.loopPaused");
			const bounds = [
				runtime.ctx.loopLimit ? describeLoopLimitRuntime(runtime.ctx.loopLimit) : undefined,
				runtime.ctx.loopCondition ? describeLoopCondition(runtime.ctx.loopCondition) : undefined,
			].filter((part): part is string => part !== undefined);
			if (bounds.length > 0) return t("commands.modes.loopBounds", { bounds: bounds.join(", ") });
			if (runtime.ctx.loopPrompt) return t("commands.modes.loopRepeating");
			return t("commands.modes.loopWaiting");
		},
		handleTui: async (command, runtime) => {
			const prompt = await runtime.ctx.handleLoopCommand(command.args);
			clearSubmittedText(runtime);
			// Surface any inline prompt so the dispatcher returns it and the normal
			// submit flow runs the first loop iteration (recording it as the loop prompt).
			if (prompt) return { prompt };
		},
	},
	{
		name: "queue",
		icon: "inbox",
		get description() {
			return t("commands.modes.queueDescription");
		},
		inlineHint: "<message>",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleQueueCommand(
				command.args,
				runtime.draftDetached ? { ...runtime.input, text: command.text } : undefined,
			);
		},
	},
	{
		name: "model",
		inline: true,
		aliases: ["models"],
		icon: "model",
		description: "Switch model for this session",
		acpDescription: "Show current model selection",
		inlineHint: "[model]",
		allowArgs: true,
		modelArgument: true,
		getTuiAutocompleteDescription: modelAutocompleteDescription,
		handle: async (command, runtime) => {
			if (!command.args) {
				await outputCurrentModel(runtime);
				return;
			}
			const selector = command.args.trim();
			const { model: match, thinkingLevel, speed } = resolveModelSwitch(selector, runtime.session, runtime.settings);
			if (!match) {
				return usage(
					`Unknown model: ${selector}. Use ACP \`session/setModel\` for picker-driven selection or list available models with /model.`,
					runtime,
				);
			}
			const speedError = speed && modelSpeedError(match, speed);
			if (speedError) return usage(speedError, runtime);
			return changeModel(runtime, "Failed to set model", async () => {
				await runtime.session.setModel(match);
				if (thinkingLevel !== undefined) runtime.session.setThinkingLevel(thinkingLevel);
				if (speed) runtime.session.setModelSpeed(speed);
				return `Model set to ${match.provider}/${match.id}.`;
			});
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (selector) await switchModelTui(selector, runtime.ctx);
			else runtime.ctx.showModelSelector();
		},
	},
	{
		name: "switch",
		inline: true,
		icon: "swap",
		get description() {
			return `Switch model for this session (same as ${formatKeyHint("alt+p")}); accepts fuzzy ids, provider/id, @role, :level, :speed`;
		},
		acpInputHint: "[model]",
		inlineHint: "[model]",
		allowArgs: true,
		modelArgument: true,
		getTuiAutocompleteDescription: modelAutocompleteDescription,
		handle: async (command, runtime) => {
			const selector = command.args.trim();
			if (!selector) {
				await outputCurrentModel(runtime);
				return;
			}
			const { model, thinkingLevel, speed } = resolveModelSwitch(selector, runtime.session, runtime.settings);
			if (!model) return usage(`Unknown model: ${selector}`, runtime);
			const speedError = speed && modelSpeedError(model, speed);
			if (speedError) return usage(speedError, runtime);
			return changeModel(runtime, "Failed to switch model", async () => {
				await runtime.session.setModelTemporary(model, thinkingLevel);
				if (speed) runtime.session.setModelSpeed(speed);
				return `Session-only model: ${formatModelString(model)}.`;
			});
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const selector = command.args.trim();
			if (selector) await switchModelTui(selector, runtime.ctx);
			else runtime.ctx.showModelSelector({ temporaryOnly: true });
		},
	},
	speedToggle("fast", "Toggle fast service (priority tier)"),
	speedToggle("ultrafast", "Toggle Ultrafast service on supported OpenAI-family models"),
	{
		name: "slow",
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: "fast",
		description:
			"Toggle slow mode: flex tier on OpenAI/Google; on Anthropic, continue at low priority after the Claude session limit",
		allowArgs: true,
		...replyHandlers("Usage: /slow [on|off]\nCheck status with /session info.", runSlowCommand),
	},
	{
		name: "skillful",
		inline: true,
		icon: "compass",
		get description() {
			return t("commands.modes.skillfulDescription");
		},
		get acpDescription() {
			return t("commands.modes.skillfulAcpDescription");
		},
		acpInputHint: "[on|off|status]",
		subcommands: subcommands({
			on: inlineChoice("List skills in the prompt for this session"),
			off: inlineChoice("Omit the skills listing for this session"),
			status: inlineChoice("Show skill listing status"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Skill listing: ${cfgSkillful.get(runtime.ctx.viewSession.settings) ? "on" : "off"}`,
		...replyHandlers("Usage: /skillful [on|off|status]", async (args, session, _settings, tui) => {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				const state = cfgSkillful.get(session.settings) ? "on" : "off";
				return `Skill listing: ${state}${tui ? "." : " (session override; default from the skillful setting)."}`;
			}
			let enabled: boolean;
			if (arg === "on" || arg === "off") enabled = await session.setSkillful(arg === "on");
			else if (!arg || arg === "toggle") enabled = await session.toggleSkillful();
			else return undefined;
			return `Skill listing ${enabled ? "enabled" : "disabled"} for this session.`;
		}),
	},
	{
		name: "chat",
		icon: "prompt",
		get description() {
			return t("commands.modes.chatModeDescription");
		},
		get acpDescription() {
			return t("commands.modes.chatModeAcpDescription");
		},
		acpInputHint: "[chat|erp|raw|off] [--include <categories>]",
		subcommands: CHAT_SUBCOMMANDS,
		subcommandOptional: true,
		getTuiArgumentCompletions: (prefix, runtime) => completeCurrentArgument(prefix, runtime, chatArguments),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			t("commands.modes.chatModeStatus", { mode: formatChatModeStatus(runtime.ctx.session.chatMode) }),
		handle: async (command, runtime) => {
			try {
				const next = await runtime.session.setChatMode(parseChatCommandArgs(command.args));
				await runtime.output(t("commands.modes.chatModeChanged", { mode: formatChatModeStatus(next) }));
			} catch (err) {
				await runtime.output(errorMessage(err));
			}
			return commandConsumed();
		},
	},
	{
		name: "extended-context",
		inline: true,
		icon: "expand",
		get description() {
			return t("commands.modes.extendedDescription");
		},
		get acpDescription() {
			return t("commands.modes.extendedToggleDescription");
		},
		acpInputHint: "[on|off|status]",
		subcommands: subcommands({
			on: inlineChoice("Enable larger context windows"),
			off: inlineChoice("Use default or standard-pricing context windows"),
			status: inlineChoice("Show extended context status"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Extended context: ${cfgExtendedContext.get(runtime.ctx.viewSession.settings) ? "on" : "off"}`,
		...replyHandlers("Usage: /extended-context [on|off|status]", (args, _session, settings) => {
			const arg = args.trim().toLowerCase();
			const current = cfgExtendedContext.get(settings);
			if (arg === "status") return `Extended context is ${current ? "on" : "off"}.`;
			const enabled = toggleTarget(arg === "toggle" ? "" : arg, current);
			if (enabled === undefined) return undefined;
			cfgExtendedContext.set(settings, enabled);
			return `Extended context ${enabled ? "enabled" : "disabled"}.`;
		}),
	},
	{
		name: "computer",
		inline: true,
		inlineArgumentCompleter: () => completeToggle,
		icon: "computer",
		description: "Toggle computer use for this session",
		allowArgs: true,
		// Session-scoped override, never persisted; the session's setting listener reconciles
		// the prompt without a mid-session cache-busting rebuild.
		handle: replyHandlers("Usage: /computer [on|off]\nCheck status with /session info.", (args, session) => {
			const enable = toggleTarget(args.toLowerCase(), cfgComputerEnabled.get(session.settings));
			if (enable === undefined) return undefined;
			if (!switchPrelude(session, COMPUTER_PRELUDE, enable)) return "Computer use is unavailable in this session.";
			return `Computer use ${enable ? "enabled" : "disabled"} for this session.`;
		}).handle,
	},
	{
		name: "ratchet",
		icon: "loop",
		get description() {
			return t("commands.modes.ratchetDescription");
		},
		get inlineHint() {
			return t("commands.modes.ratchetHint");
		},
		allowArgs: true,
		handle: (command, runtime) => {
			const armed = prepareRatchet(runtime.session, command.args);
			if ("error" in armed) return usage(armed.error, runtime);
			return { prompt: armed.kickoff };
		},
		handleTui: async (command, runtime) => {
			const { session } = runtime.ctx;
			const armed = prepareRatchet(session, command.args);
			clearSubmittedText(runtime);
			if ("error" in armed) {
				runtime.ctx.showWarning(armed.error);
				return;
			}
			// Same delivery as /guided-goal: the kickoff is a hidden developer message queued behind
			// any in-flight run; the agent's batched `ask` is the first thing the user sees.
			const images = runtime.input?.images?.length ? runtime.input.images : undefined;
			if (session.isStreaming) {
				await session.followUp(armed.kickoff, images, { synthetic: true });
				return;
			}
			try {
				await session.prompt(armed.kickoff, images ? { synthetic: true, images } : { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await session.followUp(armed.kickoff, images, { synthetic: true });
			}
		},
	},
	{
		name: "prewalk",
		icon: "prewalk",
		get description() {
			return t("commands.modes.prewalkDescription");
		},
		allowArgs: true,
		get acpDescription() {
			return t("commands.modes.prewalkAcpDescription");
		},
		acpInputHint: "[into] | restart [from] [into] | off",
		subcommands: subcommands({
			restart: [
				"Return to the planning model and re-arm the handoff (default prewalk.from → prewalk.into)",
				"[from] [into]",
			],
			off: "Cancel this session's handoff without changing the active model",
		}),
		handle: async (command, runtime) => {
			const [verb, ...rest] = command.args.trim().split(/\s+/).filter(Boolean);
			const keyword = verb?.toLowerCase();
			const restart = keyword === "restart";
			const off = keyword === "off";
			const args = restart || off ? rest : verb ? [verb, ...rest] : [];
			if (args.length > (restart ? 2 : off ? 0 : 1)) {
				return usage("Usage: /prewalk [into] | restart [from] [into] | off", runtime);
			}
			const { session } = runtime;
			if (off) {
				const armed = session.getPrewalkState() !== undefined;
				session.disarmPrewalk();
				await runtime.output(
					armed
						? "Prewalk off: canceled this session's pending handoff; keeping the active model."
						: "Prewalk already off for this session; keeping the active model.",
				);
				return;
			}
			const into = (restart ? args[1] : args[0]) ?? cfgPrewalkExecution.get(runtime.settings);
			const target = resolveAuthedModel(into, runtime);
			if (typeof target === "string") return usage(target, runtime);
			if (!restart) {
				if (session.armPrewalk(target.model, target.thinkingLevel)) {
					await runtime.output(
						`Prewalk on: switching to ${target.model.provider}/${target.model.id} at the next edit/write (todo-gated).`,
					);
				}
				return;
			}
			const from = args[0] ?? cfgPrewalkPlanner.get(runtime.settings);
			const source = resolveAuthedModel(from, runtime);
			if (typeof source === "string") return usage(source, runtime);
			const result = await session.restartPrewalk(
				source.model,
				source.thinkingLevel,
				target.model,
				target.thinkingLevel,
			);
			if (result === "rejected") return;
			const sourceLabel = `${from} (${source.model.provider}/${source.model.id})`;
			const targetLabel = `${into} (${target.model.provider}/${target.model.id})`;
			await runtime.output(
				result === "armed"
					? `Prewalk restarted: using ${sourceLabel} for planning, then switching to ${targetLabel} at the next edit/write (todo-gated).`
					: `Prewalk reset: using ${sourceLabel}; ${into} resolves to the same model and thinking level, so no handoff was armed.`,
			);
		},
	},
	{
		name: "modelpreset",
		icon: "model",
		description: "Save and switch model presets (role models + thinking level)",
		acpDescription: "Manage model presets",
		acpInputHint: "[list|save|switch|clear|delete] [name]",
		inlineHint: "[save|switch|clear|delete|list] [name]",
		subcommands: subcommands({
			list: "List saved presets",
			save: ["Save the current role models and thinking level", "<name>"],
			switch: ["Apply a saved preset", "<name>"],
			clear: "Leave the current preset for the configured role models",
			delete: ["Delete a saved preset", "<name>"],
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = getModelPresetNames(runtime.ctx.settings).length;
			return count > 0 ? t("commands.modes.presetsSaved", { count }) : t("commands.modes.noPresets");
		},
		handle: async (command, runtime) => {
			const outcome = await runPresetsCommand(command.args, runtime.settings, runtime.session);
			if (outcome.usage) return usage(outcome.message, runtime);
			await runtime.output(outcome.message);
			if (outcome.switched) await runtime.notifyTitleChanged?.();
			if (outcome.changedConfig) await runtime.notifyConfigChanged?.();
		},
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			let args = command.args;
			if (!args.trim()) {
				const names = getModelPresetNames(ctx.settings);
				if (names.length === 0) {
					ctx.showStatus(NO_PRESETS_MESSAGE);
					return;
				}
				const active = findActiveModelPreset(ctx.settings);
				// Preset names never hold spaces or parentheses, so this entry cannot collide with one.
				const options = ctx.settings.sessionModelPreset ? [...names, NO_PRESET_OPTION] : names;
				// Opens on the preset in use; typing filters, as in the other pickers.
				const picked = await ctx.showHookSelector(
					"Switch to model preset",
					options,
					{
						initialIndex: active === undefined ? undefined : Math.max(0, names.indexOf(active)),
						searchable: true,
					},
					{ kind: "user" },
				);
				if (picked === undefined) return;
				args = picked === NO_PRESET_OPTION ? "clear" : `switch ${picked}`;
			}
			const outcome = await runPresetsCommand(args, ctx.settings, ctx.session);
			if (outcome.switched) {
				ctx.statusLine.refresh();
				ctx.updateEditorBorderColor();
			}
			if (outcome.failed || outcome.usage || outcome.shadowed) ctx.showWarning(outcome.message);
			else ctx.showStatus(outcome.message, outcome.changedConfig ? feedback.state : undefined);
		},
	},
	{
		name: "sampling",
		inline: true,
		icon: "gauge",
		description: "Show or set sampling overrides for this session (provider support varies)",
		inlineHint: "[parameter] [value|default]",
		allowArgs: true,
		subcommandOptional: true,
		subcommands: SAMPLING_PARAMETERS.map(({ name, description }) => ({
			name,
			description,
			usage: "[value|default]",
			inline: true,
		})),
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const { session } = runtime;
			if (!verb) {
				await runtime.output(
					SAMPLING_PARAMETERS.map(({ name, key }) => formatSamplingParameter(name, session.agent[key])).join(", "),
				);
				return;
			}
			const parameter = SAMPLING_PARAMETERS.find(({ name }) => name === verb);
			if (!parameter) return usage("Usage: /sampling [temperature|top_p|top_k] [value|default]", runtime);

			if (rest) {
				if (rest.toLowerCase() === "default") {
					await session.setSamplingOverride(parameter.key, undefined);
				} else {
					const value = Number(rest);
					if (!DECIMAL.test(rest) || !parameter.accepts(value)) {
						return usage(`${parameter.name} expects ${parameter.description}, or default.`, runtime);
					}
					await session.setSamplingOverride(parameter.key, value);
				}
			}
			await runtime.output(formatSamplingParameter(parameter.name, session.agent[parameter.key]));
		},
	},
	{
		name: "effort",
		inline: true,
		inlineArgumentCompleter: buildEffortArgumentCompletions,
		icon: "gauge",
		get description() {
			return t("commands.modes.effortDescription", { key: formatKeyHint("shift+tab") });
		},
		get acpDescription() {
			return t("commands.modes.effortAcpDescription");
		},
		acpInputHint: "[level]",
		inlineHint: "[level]",
		allowArgs: true,
		subcommands: CLI_THINKING_LEVELS.map(level => ({
			name: level,
			description: getConfiguredThinkingLevelMetadata(level).description,
		})),
		getTuiAutocompleteDescription: runtime =>
			t("commands.modes.effortCurrent", {
				level: runtime.ctx.viewSession.configuredThinkingLevel() ?? t("commands.modes.effortDefault"),
			}),
		handle: async (command, runtime) => {
			const session = runtime.session;
			if (!command.args.trim()) {
				await runtime.output(
					session.model?.reasoning
						? t("commands.modes.effortAvailable", {
								level: session.configuredThinkingLevel() ?? t("commands.modes.effortDefault"),
								levels: session.getAvailableEffortSelectors().join(", "),
							})
						: noThinkingMessage(session),
				);
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) return usage(resolved.error, runtime);
			session.setThinkingLevel(resolved.level);
			await runtime.output(t("commands.modes.effortChanged", { level: resolved.level }));
			// `setThinkingLevel` emits `thinking_level_changed`, which hosts with a
			// session-lifetime subscription (ACP) already turn into a config push.
			await runtime.notifyConfigChanged?.({ handledBySessionEvent: true });
		},
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			const session = ctx.viewSession;
			if (!command.args.trim()) {
				if (session.model?.reasoning) ctx.showThinkingSelector();
				else ctx.showStatus(noThinkingMessage(session));
				return;
			}
			const resolved = resolveThinkingArgument(session, command.args);
			if ("error" in resolved) {
				ctx.showError(resolved.error);
				return;
			}
			// thinking_level_changed refreshes the status line and editor border.
			session.setThinkingLevel(resolved.level);
			ctx.showStatus(`Thinking set to ${resolved.level}.`, feedback.state);
		},
	},
];

function formatSamplingParameter(name: string, value: number | undefined): string {
	return `${name}: ${value ?? "provider default"}`;
}

const NO_PRESETS_MESSAGE = "No model presets saved. Use /modelpreset save <name> to create one.";
const NO_PRESET_OPTION = "(no preset: configured role models)";

interface PresetsCommandOutcome {
	message: string;
	shadowed?: boolean;
	usage?: boolean;
	failed?: boolean;
	switched?: boolean;
	changedConfig?: boolean;
}

/** Shared by the ACP and TUI handlers of `/modelpreset`; `args` is everything after the command name. */
async function runPresetsCommand(
	args: string,
	settings: Settings,
	session: ModelPresetSession,
): Promise<PresetsCommandOutcome> {
	const [sub = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const name = rest.join(" ");
	if (sub === "list") {
		const names = getModelPresetNames(settings);
		return { message: names.length > 0 ? `Model presets: ${names.join(", ")}` : NO_PRESETS_MESSAGE };
	}
	if (sub === "clear") {
		if (name) return { message: "Usage: /modelpreset clear", usage: true };
		const result = await applyModelPreset(settings, session, undefined);
		return {
			message: formatModelPresetSwitch(undefined, result),
			failed: result.kind !== "switched",
			switched: result.kind === "switched",
			changedConfig: result.kind === "switched" || result.kind === "failed",
		};
	}
	if (sub !== "save" && sub !== "switch" && sub !== "delete") {
		return {
			message: "Usage: /modelpreset [list | save <name> | switch <name> | clear | delete <name>]",
			usage: true,
		};
	}
	if (!name) return { message: `Usage: /modelpreset ${sub} <name>`, usage: true };
	if (sub === "save") {
		if (!isValidModelPresetName(name)) {
			return { message: `Invalid preset name "${name}": use a letter, then letters, digits, - or _`, usage: true };
		}
		return { ...saveSessionModelPreset(settings, session, name), changedConfig: true };
	}
	if (sub === "switch") {
		const result = await applyModelPreset(settings, session, name);
		return {
			message: formatModelPresetSwitch(name, result),
			failed: result.kind !== "switched",
			switched: result.kind === "switched",
			changedConfig: result.kind === "switched" || result.kind === "failed",
		};
	}
	const result = deleteModelPreset(settings, name);
	if (result === "deleted") return { message: `Deleted model preset "${name}"`, changedConfig: true };
	if (result === "project") {
		return { message: `Preset "${name}" is defined by a project or --config file; remove it there`, failed: true };
	}
	return { message: `Preset not found: ${name}`, failed: true };
}
