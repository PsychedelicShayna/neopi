import type { AgentAdvisor, AgentInheritance } from "../modes/view-model/overlays/agent-definition-fields";
import type { AgentSource } from "./task-details";
export { TASK_SUBAGENT_PROGRESS_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "./session-observer-registry";
export type { SubagentProgressPayload, SubagentLifecyclePayload, SubagentRunEnd } from "./session-observer-registry";
import { type BaseType, type FluentType, type } from "@oh-my-pi/omptype";
import { $env, isRecord } from "@oh-my-pi/pi-utils";

import type { ServiceTierInheritSettingValue } from "../config/service-tier";
import type { AgentSessionEvent } from "../session/agent-session";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";

const parseNumber = (value: string | undefined, defaultValue: number): number => {
	if (value) {
		try {
			const number = Number.parseInt(value, 10);
			if (!Number.isNaN(number) && number > 0) {
				return number;
			}
		} catch {}
	}
	return defaultValue;
};

/** Maximum output bytes per agent */
export const MAX_OUTPUT_BYTES = parseNumber($env.PI_TASK_MAX_OUTPUT_BYTES, 500_000);

/** Maximum output lines per agent */
export const MAX_OUTPUT_LINES = parseNumber($env.PI_TASK_MAX_OUTPUT_LINES, 5000);

/** EventBus channel for raw subagent events */
export const TASK_SUBAGENT_EVENT_CHANNEL = "task:subagent:event";

/** Payload emitted on TASK_SUBAGENT_EVENT_CHANNEL */
export interface SubagentEventPayload {
	id: string;
	runToken: string;
	owned: boolean;
	event: AgentSessionEvent;
}

const instruction = type(/\S/);
const contextField = instruction.describe("Nonblank shared goal and constraints for every worker in this batch.");
const taskField = instruction.describe(
	"Nonblank, self-contained instructions and acceptance criteria for this worker.",
);
const stepsField = instruction
	.array()
	.atLeastLength(1)
	.describe("One or more nonblank instructions, sent in order to the same worker.");
const agentField = type("string").describe(
	"Worker selector: registered agent, provider/model or @role, optionally :effort. Omit for the default.",
);
const commonFields = {
	"name?": type("string").describe(
		"Worker name for addressing and IRC. Unique within the call, ignoring case; generated if omitted.",
	),
	"solutionSpace?": type("string").describe(
		"Optional hint about open causes or designs, not work volume. Auto uses the task text if omitted or blank.",
	),
} as const;
const structuredFields = {
	// An explicit union avoids a boolean subschema for `unknown`, rejected by llama.cpp grammars.
	"outputSchema?": type("object | boolean | string | null").describe(
		"JSON Schema for this worker's result; overrides agent and session schemas.",
	),
	"schemaMode?": type('"permissive" | "strict"').describe(
		"After result validation retries, permissive warns (default); strict fails.",
	),
} as const;
const toolsField = type("string[]").describe("Names of eval tools defined in the parent kernel, where calls run.");
const isolationField = type("boolean").describe("Run this worker in an isolated workspace and capture its changes.");
const modelField = type("string").describe(
	"Override an agent's model with one approved provider/model-id[@upstream][:level]. Omit for direct model selectors.",
);
const legacyEffortField = type('"lo" | "med" | "hi"').describe(
	"Model-relative reasoning hint, capped by task.maxEffort.",
);
const effortField = type('"minimal" | "low" | "medium" | "high" | "xhigh" | "max"').describe(
	"Explicit reasoning level for this worker; unsupported levels fail.",
);

/**
 * Validation re-attaches only root keys. Preserve undeclared item controls
 * and conflicting work keys for preflight instead of silently dropping them.
 * Other stale item keys are still deleted.
 */
function keepPreflightKeys<T, I>(item: FluentType<T, I>): FluentType<unknown, I> {
	return item.onUndeclaredKey("ignore").pipe((input: unknown): unknown => {
		const out: unknown = item(input);
		if (out instanceof type.errors || !isRecord(out) || !isRecord(input)) return out;
		for (const key of ["model", "isolated", "tools", "task", "steps"]) {
			if (Object.hasOwn(input, key) && !Object.hasOwn(out, key)) out[key] = input[key];
		}
		return out;
	});
}

const defaultFields = {
	...commonFields,
	agent: agentField.default("task"),
	task: taskField,
	...structuredFields,
	"tools?": toolsField,
	"wake?": '"each" | "all"',
	"+": "delete",
} as const;
export const taskItemSchema = type(defaultFields);
export const taskSchema = type({ ...defaultFields, "isolated?": isolationField });

function guardBatchAgent(schema: BaseType): BaseType {
	// Inspect the input before undeclared-key deletion can erase the requested agent.
	return schema.in
		.narrow((params, ctx) => {
			if (params !== null && typeof params === "object" && Object.hasOwn(params, "agent")) {
				return ctx.reject("a batch with `agent` specified in `tasks[].agent`, not at the top level");
			}
			return true;
		})
		.pipe(schema);
}

function batchSchema<T, I>(item: FluentType<T, I>): BaseType {
	return guardBatchAgent(
		type.raw({
			context: contextField,
			"wake?": '"each" | "all"',
			tasks: keepPreflightKeys(item)
				.array()
				.atLeastLength(1)
				.describe("One object per worker, at least one. Put each selector and all worker options inside its item."),
			"+": "delete",
		}),
	);
}
const taskSchemaBatch = batchSchema(taskSchema);
const taskSchemaBatchNoIsolation = batchSchema(taskItemSchema);
const ALL_TASK_SCHEMAS = [taskSchema, taskItemSchema, taskSchemaBatch, taskSchemaBatchNoIsolation] as const;

type DynamicTaskSchema = (typeof ALL_TASK_SCHEMAS)[number];
export type TaskSchema = typeof taskSchema;
/** Active task tool parameter schema for the current isolation / batch flags */
export type TaskToolSchemaInstance = DynamicTaskSchema | BaseType;

const taskSchemaCache = new Map<string, BaseType>();

function createTaskSchema(options: {
	isolationEnabled: boolean;
	batchEnabled: boolean;
	defaultAgent: string;
	effortEnabled: boolean;
	effortMode: "replacement" | "legacy";
	evalToolsEnabled: boolean;
	structured: boolean;
	steps: boolean;
	perCallModel: boolean;
}): BaseType {
	const defaultAgent = options.defaultAgent.trim();
	const item = type.raw({
		...commonFields,
		agent: agentField.default(defaultAgent),
		...(options.steps ? { steps: stepsField } : { task: taskField }),
		...(options.effortEnabled
			? { "effort?": options.effortMode === "legacy" ? legacyEffortField : effortField }
			: {}),
		...(options.structured ? structuredFields : {}),
		...(options.evalToolsEnabled ? { "tools?": toolsField } : {}),
		...(options.perCallModel ? { "model?": modelField } : {}),
		...(options.isolationEnabled ? { "isolated?": isolationField } : {}),
		...(options.batchEnabled ? { "wake?": '"each" | "all"' } : {}),
		"+": "delete",
	});
	return options.batchEnabled ? batchSchema(item) : item;
}

/** Build the task wire schema for the current settings and spawn policy. */
export function getTaskSchema(options: {
	isolationEnabled: boolean;
	batchEnabled: boolean;
	effortEnabled?: boolean;
	effortMode?: "replacement" | "legacy";
	/** Advertise the `tools` field for eval-defined tools (`eval.tools.enabled`, default on). */
	evalToolsEnabled?: boolean;
	/** Advertise `outputSchema`/`schemaMode` (`task.structured`); default on. */
	structured?: boolean;
	/** Advertise `steps` instead of `task` (`task.steps`); default off. */
	steps?: boolean;
	defaultAgent?: string;
	/** Advertise the per-call `model` field (`task.perCallModel` allows task calls); default off. */
	perCallModel?: boolean;
}): TaskToolSchemaInstance {
	const defaultAgent = options.defaultAgent ?? "task";
	const effortEnabled = options.effortEnabled ?? false;
	const effortMode = options.effortMode ?? "replacement";
	const evalToolsEnabled = options.evalToolsEnabled ?? true;
	const structured = options.structured ?? true;
	const steps = options.steps ?? false;
	const perCallModel = options.perCallModel ?? false;
	if (defaultAgent === "task" && !effortEnabled && evalToolsEnabled && structured && !steps && !perCallModel) {
		if (options.batchEnabled) return options.isolationEnabled ? taskSchemaBatch : taskSchemaBatchNoIsolation;
		return options.isolationEnabled ? taskSchema : taskItemSchema;
	}
	const key = `${options.isolationEnabled ? "iso" : "flat"}:${options.batchEnabled ? "batch" : "single"}:${effortEnabled ? effortMode : "default"}:${evalToolsEnabled ? "tools" : "notools"}:${structured ? "structured" : "prose"}:${steps ? "steps" : "task"}:${perCallModel ? "model" : "nomodel"}:${defaultAgent}`;
	const cached = taskSchemaCache.get(key);
	if (cached) return cached;
	const schema = createTaskSchema({
		...options,
		steps,
		effortEnabled,
		effortMode,
		evalToolsEnabled,
		structured,
		defaultAgent,
		perCallModel,
	});
	taskSchemaCache.set(key, schema);
	return schema;
}

/**
 * Whether an agent at `taskDepth` may still spawn children — i.e. it currently
 * holds the `task` tool. Mirrors the task-tool availability gate;
 * `maxRecursionDepth < 0` disables the cap entirely.
 */
export function canSpawnAtDepth(maxRecursionDepth: number, taskDepth: number): boolean {
	return maxRecursionDepth < 0 || taskDepth < maxRecursionDepth;
}

/** Immutable metadata copied when a future child session is created. */
export interface ParentSessionMetadata {
	readonly parentSessionId: string;
	readonly inheritedExtensionState: Readonly<Record<string, unknown>>;
}

/** Agent definition (bundled or discovered) */
export interface AgentDefinition {
	name: string;
	/** File-local activation for scoped definitions; task.disabledAgents still applies by name. */
	scopeEnabled?: boolean;
	description: string;
	systemPrompt: string;
	/** Runtime harness selected for this agent; omitted frontmatter normalizes to `omp`. */
	harness?: "omp" | "claude" | "codex";
	/** Prompt inheritance for a spawned NeoPi session. Omitted means `all`. */
	inherit?: AgentInheritance;
	tools?: string[];
	spawns?: string[] | "*";
	/**
	 * MCP servers (names as configured) whose tools, instructions and resources spawned sessions see,
	 * narrowed by the spawner's own. Absent = every server the spawner sees; empty = none.
	 */
	mcp?: string[];
	model?: string[];
	thinkingLevel?: ConfiguredThinkingLevel;
	/** Service tier the user tagged on a model mention (`^model:fast`); outranks `task.agentServiceTierOverrides`. */
	serviceTier?: ServiceTierInheritSettingValue;
	output?: unknown;
	blocking?: boolean;
	/** `true` = task spawns keep this agent's `output` schema, and with it the `yield` tool, even when `task.structured` is off. */
	structured?: boolean;
	autoloadSkills?: string[];
	/**
	 * Allowlist of parent skills this agent's subagents receive: exact names or `Bun.Glob` patterns, matched like
	 * `skills.includeSkills`. Absent = every parent skill; empty = none. `autoloadSkills` load regardless, unlisted.
	 */
	skills?: string[];
	/** When `false`, the agent's `read` tool returns verbatim file content instead of structural summaries. */
	readSummarize?: boolean;
	/** When `false`, spawned sessions get no memory recall, memory tools, or autolearn, so they neither read nor write the memory bank. */
	memory?: boolean;
	/** Prewalk hand-off for the spawned session: `true` = switch to the default prewalk target at the first edit/write, string = custom target model pattern. */
	prewalk?: boolean | string;
	/** Advisor role/model, named catalog reference, or private inline definition. */
	advisor?: AgentAdvisor;
	source: AgentSource;
	filePath?: string;
}
