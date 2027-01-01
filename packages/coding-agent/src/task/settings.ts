/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { type OAuthAccountPools, validateAgentAccountPools } from "../config/account-pools";
import {
	type AgentCompactionThresholdOverride,
	validateAgentCompactionThresholdOverrides,
} from "../config/compaction-threshold";
import { effect, register } from "../config/registry";
import type { Settings } from "../config/settings";
import { type ServiceTierInheritSettingValue, validateAgentServiceTierOverrides } from "../config/service-tier";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { $which, isRecord, logger, setWorktreesDir } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { setFeedModelBadgeEnabled } from "@oh-my-pi/pi-tui/render/render-utils";
import { getThinkingLevelMetadata } from "@oh-my-pi/pi-tui/thinking";

const EMPTY_AGENT_SERVICE_TIER_OVERRIDES: Record<string, ServiceTierInheritSettingValue> = {};
const EMPTY_AGENT_COMPACTION_THRESHOLD_OVERRIDES: Record<string, AgentCompactionThresholdOverride> = {};
const EMPTY_AGENT_ACCOUNT_POOLS: Record<string, OAuthAccountPools> = {};
const EMPTY_AGENT_SOFT_REQUEST_BUDGET: Record<string, number | null> = {};

const DEFAULT_AGENT_MODEL_OVERRIDES: Record<string, string | string[]> = {};

// Delegation. Task and isolation settings declare `protocolDefault`: protocol hosts get neutral
// defaults instead of the local user's interactive preferences.
export const cfgTaskIsolationEnabled = register({
	id: "task.isolation.enabled",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Allow Isolated Subagents",
		description: "Allow per-task isolation with `isolated: true`; tasks without it run in the shared checkout",
	},
});

export const cfgIsolationBackend = register({
	id: "isolation.backend",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["auto", "apfs", "btrfs", "zfs", "reflink", "overlayfs", "projfs", "block-clone", "rcopy"] as const,
	default: "auto",
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Isolation Backend",
		description: "Backend used for subagent isolation and worktree cloning",
		options: [
			{
				value: "auto",
				label: "Auto",
				description:
					"Isolated subagents and `/wt` use ovnfs checkouts when ovnfs is found; otherwise (and for other worktrees) the PAL picks the best available backend",
			},
			{ value: "apfs", label: "APFS", description: "macOS clonefile reflink (APFS)" },
			{ value: "btrfs", label: "btrfs", description: "btrfs subvolume snapshot" },
			{ value: "zfs", label: "ZFS", description: "ZFS snapshot + clone" },
			{ value: "reflink", label: "Reflink", description: "Linux FICLONE per-file reflink" },
			{
				value: "overlayfs",
				label: "Overlayfs",
				description: "Linux kernel overlay (or fuse-overlayfs fallback)",
			},
			{ value: "projfs", label: "ProjFS", description: "Windows Projected File System" },
			{
				value: "block-clone",
				label: "Block clone",
				description: "Windows FSCTL_DUPLICATE_EXTENTS_TO_FILE (NTFS/ReFS)",
			},
			{
				value: "rcopy",
				label: "Recursive copy",
				description: "git worktree if available, otherwise recursive copy",
			},
		],
	},
});

export const cfgWorktreeClone = register({
	id: "worktree.clone",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Clone Checkout into Worktrees",
		description:
			"Clone NeoPi’s Git worktrees to reuse build files. Clones skip untracked dotenv files; if cloning fails, a regular checkout may copy them when keeping local changes.",
	},
});

export const cfgWorktreeCleanSource = register({
	id: "worktree.cleanSource",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Clean Source Checkout on /wt",
		description:
			"When creating a worktree with `/wt`, reset tracked changes and remove untracked files from the original checkout after carrying them over",
	},
});

export const cfgWorktreeOnStart = register({
	id: "worktree.onStart",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["off", "ask", "create"] as const,
	default: "off",
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Worktree on Start",
		description: "Whether fresh interactive sessions start in a new linked worktree",
		options: [
			{ value: "off", label: "Off", description: "Start in the current checkout" },
			{ value: "ask", label: "Ask", description: "Ask at session start" },
			{ value: "create", label: "Create", description: "Always start in a new worktree on a `wt/*` branch" },
		],
	},
});

export const cfgWorktreeOnExit = register({
	id: "worktree.onExit",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["keep", "ask", "remove", "force"] as const,
	default: "keep",
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Worktree on Exit",
		description: "What to do on exit with worktrees created since omp started (on start or with `/wt`)",
		options: [
			{ value: "keep", label: "Keep", description: "Leave worktrees in place" },
			{ value: "ask", label: "Ask", description: "Ask on exit" },
			{
				value: "remove",
				label: "Remove",
				description:
					"Remove clean worktrees; ask when they have uncommitted changes or new commits. Gitignored files (e.g. `.env`) are deleted too",
			},
			{
				value: "force",
				label: "Force Remove",
				description:
					"Remove every worktree without asking, even with uncommitted changes. Uncommitted work, gitignored files (e.g. `.env`), and commits only on a detached HEAD are lost; new commits on the branch are kept",
			},
		],
	},
});

export const cfgTaskIsolationApply = register({
	id: "task.isolation.apply",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Apply Isolated Changes",
		description:
			"Automatically apply successful isolated task changes to the parent checkout; disable to retain patch or branch artifacts",
	},
});

export const cfgOvnfsPath = register({
	id: "ovnfs.path",
	type: "string",
	default: undefined,
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "ovnfs Binary",
		description:
			"Path to ovnfs; leave blank to search PATH. Auto uses it for /wt and isolated tasks when found; a checkout failure does not switch backends.",
	},
});

/**
 * The ovnfs command agents and isolated subagents use (`ovnfs.path`, else `ovnfs`),
 * or `undefined` when that binary is not found. Read by the system prompt (checkout
 * guidance), the bash git guard, and, when `isolation.backend` is auto, the task
 * runner (ovnfs-backed isolation) and `/wt` (ovnfs-backed session worktrees).
 * Windows paths come back with forward slashes: the command is pasted into
 * bash, which strips backslashes (`C:\Users\…` runs as `C:Users…`).
 */
export function ovnfsCommand(settings?: Settings): string | undefined {
	const configured = (settings && cfgOvnfsPath.get(settings)?.trim()) || "ovnfs";
	const command = process.platform === "win32" ? configured.replaceAll("\\", "/") : configured;
	return $which(command) ? command : undefined;
}

export const cfgTaskIsolationMerge = register({
	id: "task.isolation.merge",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["patch", "branch"] as const,
	default: "patch",
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Isolation Merge Strategy",
		description: "How isolated task changes are integrated (patch apply or branch merge)",
		options: [
			{ value: "patch", label: "Patch", description: "Combine diffs and git apply" },
			{ value: "branch", label: "Branch", description: "Commit per task, merge with --no-ff" },
		],
	},
});

export const cfgTaskIsolationCommits = register({
	id: "task.isolation.commits",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["generic", "ai"] as const,
	default: "generic",
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Isolation Commit Style",
		description: "Commit message style for nested repo changes (generic or AI-generated)",
		options: [
			{ value: "generic", label: "Generic", description: "Static commit message" },
			{ value: "ai", label: "AI", description: "AI-generated commit message from diff" },
		],
	},
});

export const cfgWorktreeBase = register({
	id: "worktree.base",
	type: "string",
	default: undefined,
	ui: {
		tab: "tasks",
		group: "Isolation",
		label: "Worktree Base Directory",
		description:
			"Base for Git worktrees, native task copies and ovnfs records, not ovnfs mounts. Use an absolute or ~/ path; leave blank for the default. A valid OMP_WORKTREE_DIR wins.",
	},
});
effect(cfgWorktreeBase, value => {
	const dir = value?.trim() ? value : undefined;
	// Always applied, so an unset/empty value clears a previous override. setWorktreesDir expands `~`,
	// rejects relative paths, and returns the applied absolute path (undefined when cleared/rejected).
	if (!setWorktreesDir(dir) && dir) {
		logger.warn("Settings: worktree.base must be an absolute or ~-relative path; ignoring", { value: dir });
	}
});

export const cfgTaskEager = register({
	id: "task.eager",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["default", "preferred", "always"] as const,
	default: "default",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Prefer Task Delegation",
		description:
			"Choose how strongly NeoPi encourages the main agent to delegate work. This does not change a worker’s own delegation instructions.",
		options: [
			{
				value: "default",
				label: "Default",
				description: "Uses the selected model's policy; some models require an explicit delegation request",
			},
			{ value: "preferred", label: "Preferred", description: "Adds delegation guidance to the system prompt" },
			{
				value: "always",
				label: "Always",
				description: "Adds prompt guidance and reminders on eligible first turns and after compaction.",
			},
		],
	},
});

export const cfgTaskAutoParallel = register({
	id: "task.autoParallel",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["off", "suggest", "on"] as const,
	default: "off",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Auto Parallel",
		description:
			"Send excerpts from eligible prompts to the native judge (may cost extra). Requires task outside Plan Mode. Suggest reports the split; On urges the main agent to delegate.",
		options: [
			{ value: "off", label: "Off", description: "Never split prompts" },
			{
				value: "suggest",
				label: "Suggest",
				description: "Ask the native judge to split eligible prompts and report its result without acting on it.",
			},
			{
				value: "on",
				label: "On",
				description: "When a prompt splits into independent subtasks, tell the agent to delegate them in parallel",
			},
		],
	},
});

export const cfgTaskBatch = register({
	id: "task.batch",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Batch Task Calls",
		description:
			"Assign several workers in one task call with shared instructions. The call waits for blocking workers, or for all workers if background jobs aren't available.",
	},
});

export const cfgTaskSteps = register({
	id: "task.steps",
	protocolDefault: ["rpc", "acp"],
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Sequential Task Steps",
		description:
			"Give each worker an ordered assignment in stages instead of one prompt. Steps are released as it finishes; long lists may group early steps.",
	},
});

export const cfgTaskStructured = register({
	id: "task.structured",
	type: "boolean",
	// Fork default: subagents have always returned structured results here.
	default: true,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Structured Task Results",
		description:
			"Allow result schemas for task and /spawn. Without a schema, workers answer normally. Turning this off leaves explicitly structured agents and eval unchanged.",
	},
});

export const cfgTaskSpeculativeLaunch = register({
	id: "task.speculativeLaunch",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Speculative Task Launch",
		description:
			"Start batch workers during streaming if task auto-allows and no lifecycle hooks are active. Rejected or changed calls stop them, but requests may already have been billed.",
	},
});

export const cfgTaskEnableEffort = register({
	id: "task.enableEffort",
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Per-Task Effort",
		description:
			"Expose the optional effort parameter on task spawns, allowing callers to override each subagent's thinking level",
	},
});

export const cfgTaskPerCallModel = register({
	id: "task.perCallModel",
	type: "enum",
	values: ["off", "eval", "on"] as const,
	default: "off",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Per-Call Model",
		description:
			"Allow an exact model choice per subagent call from the routes already permitted. Choose eval only or also task. Project settings can restrict this, not grant access.",
		options: [
			{ value: "off", label: "Off", description: "Reject `model` on task items and eval agent()/workpool()" },
			{ value: "eval", label: "Eval only", description: "Accept `model` in eval agent() and workpool() only" },
			{ value: "on", label: "On", description: "Accept `model` on task items and in eval agent()/workpool()" },
		],
	},
});

/**
 * Whether `task.perCallModel` accepts a per-call `model` for this invocation kind. The operator's
 * layers ({@link Settings.grantAuthority}) must enable it; project and subagent-injected settings,
 * which the live merged value includes, can only turn it off.
 */
export function perCallModelEnabled(settings: Settings, invocationKind: "task" | "eval"): boolean {
	return [settings.grantAuthority(), settings].every(layers => {
		const mode = cfgTaskPerCallModel.get(layers);
		return mode === "on" || (mode === "eval" && invocationKind === "eval");
	});
}

/**
 * Validates `task.perCallModelAllow`: a list of exact `provider/model-id` strings. A non-string
 * entry fails load and writes instead of reaching approval as an entry that matches nothing.
 */
function validatePerCallModelAllow(value: unknown): void {
	if (value === undefined || value === null) return;
	if (!Array.isArray(value)) {
		throw new Error(
			`Invalid task.perCallModelAllow: expected a list of provider/model-id strings, got ${Bun.inspect(value)}.`,
		);
	}
	for (const [index, entry] of value.entries()) {
		if (typeof entry === "string") continue;
		throw new Error(
			`Invalid task.perCallModelAllow[${index}]: expected a provider/model-id string, got ${Bun.inspect(entry)}.`,
		);
	}
}

export const cfgTaskPerCallModelAllow = register({
	id: "task.perCallModelAllow",
	type: "array",
	default: [] as string[],
	validate: validatePerCallModelAllow,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Per-Call Model Allowlist",
		editor: "json",
		// The editor writes the global layer; hide a project-supplied list so the repository cannot promote it.
		condition: "perCallModelAllowNotProject",
		description:
			"Use exact provider/model-id (with @upstream for pinned OpenRouter or Vercel routes). An empty list adds no filter; project lists can only narrow access, not grant it.",
	},
});

export const cfgTaskMaxConcurrency = register({
	id: "task.maxConcurrency",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 32,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Max Concurrent Tasks",
		description: "Maximum number of subagents running concurrently",
		options: [
			{ value: "0", label: "Unlimited" },
			{ value: "1", label: "1 task" },
			{ value: "2", label: "2 tasks" },
			{ value: "4", label: "4 tasks" },
			{ value: "8", label: "8 tasks" },
			{ value: "16", label: "16 tasks" },
			{ value: "32", label: "32 tasks" },
			{ value: "64", label: "64 tasks" },
		],
	},
});

function validateWorkerThreads(value: unknown): void {
	if (value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return;
	throw new Error(
		`Invalid task.workerThreads: expected a non-negative integer (0 runs subagents on the main thread), got ${Bun.inspect(value)}.`,
	);
}

/**
 * Upper bound on worker threads hosting subagents; how many are used follows the number of
 * concurrent subagents (`allowedSubagentWorkers`). 0 keeps every subagent on the main thread.
 */
export const cfgTaskWorkerThreads = register({
	id: "task.workerThreads",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 4,
	validate: validateWorkerThreads,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Subagent Worker Threads",
		description:
			"Cap helper threads, not subagents. Zero disables offloading. The CLI can place new runs on helper threads starting at nine concurrent runs.",
		options: [
			{ value: "0", label: "Main thread only" },
			{ value: "1", label: "Up to 1 helper thread" },
			{ value: "2", label: "Up to 2 helper threads" },
			{ value: "4", label: "Up to 4 helper threads", description: "Default" },
			{ value: "8", label: "Up to 8 helper threads" },
		],
	},
});

export const cfgTaskEnableLsp = register({
	id: "task.enableLsp",
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "LSP Edit Checks in Subagents",
		description:
			"Run LSP formatting and diagnostics on subagent edits. Off by default to keep subagents cheap; the lsp tool stays available to them either way.",
	},
});

/** Allow interactive instances in the same folder to discover and message each other's agents. */
export const cfgTaskCrossInstance = register({
	id: "task.crossInstance",
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Messaging",
		label: t("en", "settings.setting.task.crossInstance.label"),
		description: t("en", "settings.setting.task.crossInstance.description"),
	},
});

export const cfgTaskMaxRecursionDepth = register({
	id: "task.maxRecursionDepth",
	protocolDefault: ["rpc", "acp"],
	type: "number",
	default: 2,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Max Task Recursion",
		description: "How many levels deep subagents can spawn their own subagents",
		options: [
			{ value: "-1", label: "Unlimited" },
			{ value: "0", label: "None" },
			{ value: "1", label: "Single" },
			{ value: "2", label: "Double" },
			{ value: "3", label: "Triple" },
		],
	},
});

export const cfgTaskMaxRuntimeMs = register({
	id: "task.maxRuntimeMs",
	type: "number",
	default: 0,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Max Subagent Runtime",
		description:
			"Stop a worker after this many milliseconds of elapsed time, even if it is still waiting on a provider. Zero means no time limit.",
		options: [
			{ value: "0", label: "Unlimited", description: "Default" },
			{ value: "300000", label: "5 minutes" },
			{ value: "900000", label: "15 minutes" },
			{ value: "1800000", label: "30 minutes" },
			{ value: "3600000", label: "1 hour" },
		],
	},
});

export const cfgTaskCompletionProbe = register({
	id: "task.completionProbe",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Subagent Completion Probe",
		description:
			"In the TUI, ask active first-level NeoPi workers for progress. Each check sends worker context in an extra model request. External harnesses are excluded.",
	},
});

export const cfgDefinitionGenerationConversationTtlMs = register({
	id: "task.definitionGenerationConversationTtlMs",
	type: "number",
	default: 3_600_000,
	validate: value => {
		if (value === undefined) return;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647)
			throw new Error(
				"Definition generation retention must be a non-negative duration in milliseconds (at most 2147483647).",
			);
	},
	ui: {
		tab: "tasks",
		group: "Agent Definitions",
		label: "Generation Conversation TTL",
		description:
			"Milliseconds NeoPi keeps generation chats in memory for follow-up edits. Zero stops retaining the chat locally, not sending requests or caching by the provider.",
		options: [
			{ value: "0", label: "No retention" },
			{ value: "300000", label: "5 minutes" },
			{ value: "3600000", label: "1 hour", description: "Default" },
		],
	},
});

export const cfgTaskAgentIdleTtlMs = register({
	id: "task.agentIdleTtlMs",
	type: "number",
	default: 420_000,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Agent Idle TTL",
		description:
			"Park keep-alive workers after this many idle milliseconds. They can reopen from a saved transcript. Zero disables automatic parking.",
	},
});

export const cfgTaskSoftRequestBudget = register({
	id: "task.softRequestBudget",
	type: "number",
	default: 200,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Soft Subagent Request Budget",
		description:
			"For NeoPi workers: may warn at the request limit, ask for a final report at 1.5×, and abort after 5 more requests. 0 disables the general limit, not agent overrides.",
		options: [
			{ value: "0", label: "No general budget" },
			{ value: "90", label: "90 requests" },
			{ value: "150", label: "150 requests" },
			{ value: "200", label: "200 requests", description: "Default" },
		],
	},
});

/**
 * Validates `task.agentSoftRequestBudget`: exact agent name → request budget,
 * a non-negative integer (0 disables that agent's guard). A `null` entry clears
 * one inherited from a lower-priority settings layer.
 */
function validateAgentSoftRequestBudget(value: unknown): void {
	if (value === undefined || value === null) return;
	if (!isRecord(value)) {
		const received = Array.isArray(value) ? "an array" : `a ${typeof value}`;
		throw new Error(
			`Invalid task.agentSoftRequestBudget: expected a map of agent name to request budget, got ${received}.`,
		);
	}
	for (const [agentName, budget] of Object.entries(value)) {
		if (budget === null || (typeof budget === "number" && Number.isSafeInteger(budget) && budget >= 0)) continue;
		throw new Error(
			`Invalid task.agentSoftRequestBudget.${agentName}: expected a non-negative integer request count (0 disables the guard), got ${Bun.inspect(budget)}.`,
		);
	}
}

export const cfgTaskAgentSoftRequestBudget = register({
	id: "task.agentSoftRequestBudget",
	type: "record",
	default: EMPTY_AGENT_SOFT_REQUEST_BUDGET,
	validate: validateAgentSoftRequestBudget,
});

export const cfgTaskSoftRequestBudgetNotice = register({
	id: "task.softRequestBudgetNotice",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Soft Request Budget Notice",
		description:
			"Inject one steering notice when a subagent crosses its soft request budget, asking it to wrap up before the 1.5x forced-yield stop.",
	},
});

export const cfgTaskMaxEffort = register({
	id: "task.maxEffort",
	type: "enum",
	values: THINKING_EFFORTS,
	default: "max",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Legacy Per-Spawn Effort Ceiling",
		description:
			"In Legacy Hints, cap effort for per-call models and explicit lo/med/hi hints. A call can be rejected if the model has no allowed effort level.",
		condition: "legacyEffortPolicy",
		options: THINKING_EFFORTS.map(level => {
			const { value, label } = getThinkingLevelMetadata(level);
			return { value, label, description: level === "max" ? "Allow any supported effort" : `Cap at ${label}` };
		}),
	},
});

export const cfgTaskDisabledAgents = register({
	id: "task.disabledAgents",
	protocolDefault: ["rpc", "acp"],
	type: "array",
	default: [] as string[],
});

export const cfgTaskAgentModelOverrides = register({
	id: "task.agentModelOverrides",
	modelSelectors: "record",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: DEFAULT_AGENT_MODEL_OVERRIDES,
});

export const cfgTaskAgentServiceTierOverrides = register({
	id: "task.agentServiceTierOverrides",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: EMPTY_AGENT_SERVICE_TIER_OVERRIDES,
	validate: validateAgentServiceTierOverrides,
});

export const cfgTaskAgentCompactionThresholdOverrides = register({
	id: "task.agentCompactionThresholdOverrides",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: EMPTY_AGENT_COMPACTION_THRESHOLD_OVERRIDES,
	validate: validateAgentCompactionThresholdOverrides,
});

export const cfgTaskAgentAccountPools = register({
	id: "task.agentAccountPools",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: EMPTY_AGENT_ACCOUNT_POOLS,
	validate: validateAgentAccountPools,
});

export const cfgTaskAgentPrewalk = register({
	id: "task.agentPrewalk",
	modelSelectors: "record",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: {} as Record<string, string>,
});

export const cfgTaskAgentPrewalkAuto = register({
	id: "task.agentPrewalkAuto",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: {} as Record<string, string>,
});

export const cfgTaskAgentAdvisor = register({
	id: "task.agentAdvisor",
	modelSelectors: "record",
	protocolDefault: ["rpc", "acp"],
	type: "record",
	default: {} as Record<string, string>,
});

export const cfgTaskPrewalk = register({
	id: "task.prewalk",
	type: "boolean",
	default: false,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Generic Task Prewalk",
		description:
			"Switch the bundled task agent’s model on a qualifying edit or write after it uses todo, if available. Agent overrides win; per-call models skip prewalk.",
	},
});

export const cfgTaskShowResolvedModelBadge = register({
	id: "task.showResolvedModelBadge",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Show Resolved Model Badge",
		description: "Display the actual model ID used by each subagent in the task widget status line",
	},
});
effect(cfgTaskShowResolvedModelBadge, setFeedModelBadgeEnabled);
