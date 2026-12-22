/**
 * RPC mode: Headless operation with JSON stdin/stdout protocol.
 *
 * Used for embedding the agent in other applications.
 * Receives commands as JSON on stdin, outputs events and responses as JSON on stdout.
 *
 * Protocol:
 * - Commands: JSON objects with `type` field, optional `id` for correlation
 * - Responses: JSON objects with `type: "response"`, `command`, `success`, and optional `data`/`error`
 * - Events: AgentSessionEvent objects streamed as they occur (message frames stamped with `messageId`)
 * - Prompt completion: one `prompt_result` per accepted prompt, correlated by the command `id`
 * - Extension UI: Extension UI requests are emitted, client responds with extension_ui_response
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, MessageOrigin, Model } from "@oh-my-pi/pi-ai";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import {
	$env,
	getAgentDir,
	isRecord,
	logger,
	postmortem,
	Snowflake,
	stringifyJsonLine,
	toError,
} from "@oh-my-pi/pi-utils";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	type ExtensionAskDialogQuestion,
	type ExtensionAskDialogResult,
	type ExtensionAskDialogSubmitResult,
	type ExtensionFormDialogResult,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	type ExtensionUISelectItem,
	type ExtensionWidgetOptions,
	getExtensionUISelectOptionLabel,
	timedOutAskDialogResult,
} from "../../extensibility/extensions";
import {
	type BuiltSkillPromptMessage,
	loadSkillPrompt,
	parseSkillInvocation,
	type Skill,
	type SkillPromptInput,
	type SkillRediscoverySource,
} from "../../extensibility/skills";
import {
	choiceValue,
	defaultFormData,
	type HtmlFormData,
	type HtmlFormValue,
	isArrayChoice,
	textValue,
} from "../../tools/html-form/data";
import { type ChoiceField, type HtmlForm, parseHtmlForm, type TextField } from "../../tools/html-form/parse";
import { sendOperatorMessage } from "../../registry/agent-chat";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import {
	type WordCompletionEngine,
	type WordCompletionMethod,
	type WordCompletionQuery,
	wordCompletionQuery,
} from "../view-model/prompt/word-completion";
import { requestTextPrediction, textPredictionBackend } from "../../predict/client";
import { type AgentSession, type NavigateTreeResult, SessionBusyError } from "../../session/agent-session";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { agentMesh } from "../../irc/mesh";
import { disposeLocalMcpHost } from "../../mcp/host/local";
import type { MCPManager } from "../../mcp/manager";
import { reconnectMcpManagerServer } from "../../mcp/oauth-reauth";
import type { RestoredQueuedMessage } from "../../session/agent-session-types";
import { CACHE_WARMING_MODES } from "../../session/cache-warmer";
import { saveLocalHandoff } from "../../session/compaction/local-handoff";
import type { NewSessionOptions } from "../../session/session-entries";
import {
	assertSessionIdFormat,
	findMostRecentNonEmptySession,
	findRecentSessionContinuation,
	resolveResumeTarget,
} from "../../session/session-listing";
import { probeSessionLeases } from "../../session/session-storage";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { createSkillPromptMessage } from "../skill-command";
import { executeAcpBuiltinSlashCommand, lookupTuiOnlyBuiltin } from "../../slash-commands/acp-builtins";
import { buildAvailableSlashCommands } from "../../slash-commands/available-commands";
import { cfgSttEnabled } from "../../stt/settings";
import { defaultLoadModeForToolName } from "../../tools/essential-tools";
import type { EventBus } from "../../utils/event-bus";
import { selectRpcEntries } from "./rpc-compat";
import { calculateTokensPerSecond } from "../../utils/token-rate";
import {
	formatPersistenceDurabilityFailure,
	formatPersistenceFailure,
	formatPersistenceNotice,
	writeStderrLineFlushed,
} from "../persistence-failure";
import { initializeExtensions } from "../runtime-init";
import { cfgBtwInject, cfgSpellingAutocomplete } from "../settings";
import { isRpcHostToolResult, isRpcHostToolUpdate, RpcHostToolBridge } from "./host-tools";
import { isRpcHostUriResult, RpcHostUriBridge } from "./host-uris";
import { stdioCapabilities } from "./rpc-capabilities";
import { MAX_RPC_FRAME_BYTES, MAX_RPC_REASSEMBLED_BYTES, RpcFrameEncoder } from "./rpc-frame";
import { claimRpcInput, readRpcInputFrames } from "./rpc-input";
import { pageRpcMessages, RPC_MESSAGES_PAGE_BUSY_ERROR, RpcMessagesPageError } from "./rpc-messages";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { EXIT_WITH_PARENT_EXIT_CODE, EXIT_WITH_PARENT_TEARDOWN_MS, tearDownExitTarget } from "../../exit-with-parent";
import { discoverMixtures, mixturesConfigFilePath } from "../../moa/config";
import { checkMixture, readMixtureDefinitionFile, saveMixtureDefinition } from "../../moa/registration";
import { runSubagentFastCommand, setSubagentFast, setSubagentThinkingLevel } from "../../registry/subagent-controls";
import { readLiveJournalPage, RpcJournalError } from "./rpc-journal";
import { controlHostFor } from "../../control/host";
import { controlActorForOrigin, runAsControlCommand } from "../../control/actor";
import { navigateRpcTree, resumeRpcTree, type RpcNavigateTreeResult } from "./rpc-tree";
import { TreeNavigationError } from "../../session/tree-navigation";
import { isRpcPlanProposalResponse, RpcPlanModeController, RpcSetModeError } from "./rpc-plan-mode";
import { sessionLeaseErrorCode } from "./rpc-session-lease";
import { buildRpcSessionState } from "./rpc-session-state";
import { RpcModelsCommands } from "./rpc-models-commands";
import { getBuiltinCommandCompletions } from "../../slash-commands/builtin-registry";
import { cancelRpcJob, listRpcJobs, readRpcJobOutput, RpcJobEvents } from "./rpc-jobs";
import { RpcRoles } from "./rpc-roles";
import { getRpcModelSelector } from "./rpc-model-selector";
import { setRpcChatMode } from "./rpc-chat-mode";
import { getRpcUsage, RpcUsageUnavailableError } from "./rpc-usage";
import { getThemePalette, getThemesConfiguration, updateTheme, RpcThemeConflict } from "./rpc-themes-configuration";
import { isRpcApprovalHandler, isRpcToolApprovalResponse, RpcToolApprovalBridge } from "./rpc-tool-approval";
import { RpcBtwController } from "./rpc-btw";
import { RpcGoalController } from "./rpc-goal";
import { RpcPlanController } from "./rpc-plan";
import { DEFAULT_MODEL_PICKER_LIMIT, RpcModelPicker } from "./rpc-model-picker";
import { RpcDictationBridge, type RpcDictationControl, type RpcDictationControllerFactory } from "./rpc-dictation";
import {
	LIVE_ENGINES,
	RpcLiveBridge,
	type RpcLiveControl,
	type RpcLiveSessionFactory,
	type RpcLiveStartOptions,
	type RpcNeoLiveSessionFactory,
} from "./rpc-live";
import { RpcOutputWriter, streamDeltaOf } from "./rpc-output";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	watchAndReportPromptResult,
} from "./rpc-prompt-results";
import { RpcSessionEventForwarder } from "./rpc-session-events";
import { RpcSessionSettleWatcher, watchedScheduledTurnProbe } from "./rpc-session-settle";
import {
	RpcSubagentRegistry,
	type RpcSubagentBus,
	handleRpcSetSubagentModel,
	listRpcSubagentHistory,
	readRpcSubagentTranscript,
	resolveOwnedLiveSubagent,
	resolveOwnedRunningSubagent,
} from "./rpc-subagents";
import type {
	RpcAbortAndRestoreQueueResult,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcExtensionUISelectOptionDetail,
	RpcHostToolCallRequest,
	RpcHostToolCancelRequest,
	RpcHostToolDefinition,
	RpcHostToolResult,
	RpcHostToolUpdate,
	RpcHostUriCancelRequest,
	RpcHostUriRequest,
	RpcHostUriResult,
	RpcOpenSessionResult,
	RpcPlanProposalResponse,
	RpcRemoveQueuedMessageResult,
	RpcResponse,
	RpcToolApprovalResponse,
	RpcSubagentSubscriptionLevel,
} from "./rpc-types";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ExtensionTheme } from "../../extensibility/extensions/render-types";
import { extensionTheme } from "../../ui/extensions/render-output";

const INVALID_TEXT_CURSOR_ERROR = "cursor must be an integer UTF-16 offset within text";

function isTextCursor(text: unknown, cursor: unknown): text is string {
	return (
		typeof text === "string" &&
		typeof cursor === "number" &&
		Number.isInteger(cursor) &&
		cursor >= 0 &&
		cursor <= text.length
	);
}

/**
 * Composer ghost-text query at a UTF-16 cursor offset, gated like the TUI
 * editor's: only at the end of a line, and only for a prose word.
 */
function wordQueryAt(text: string, cursor: number): WordCompletionQuery | undefined {
	if (cursor < text.length && text[cursor] !== "\n") return undefined;
	const lines = text.split("\n");
	let cursorLine = 0;
	let lineStart = 0;
	while (lineStart + lines[cursorLine]!.length < cursor) lineStart += lines[cursorLine++]!.length + 1;
	return wordCompletionQuery(lines, cursorLine, cursor - lineStart);
}

interface QueuedWordPrediction {
	engine: WordCompletionEngine;
	query: WordCompletionQuery;
	resolve(suffix: string | null): void;
	reject(error: unknown): void;
}

/**
 * `predict_word` answers for one RPC session, with the TUI provider's flow
 * control: one engine request in flight, and a newer request replaces the one
 * waiting behind it (the replaced request answers `null`), so a burst of
 * typing costs the shared daemon at most two inferences.
 */
export class RpcWordPredictor {
	#busy = false;
	#queued: QueuedWordPrediction | undefined;
	readonly #request: typeof requestTextPrediction;

	/** `request` is a test seam. */
	constructor(request: typeof requestTextPrediction = requestTextPrediction) {
		this.#request = request;
	}

	/**
	 * Ghost-text suffix for the word ending at `cursor`, or `null` when the
	 * engine is off, nothing applies, or a newer request superseded this one.
	 * Rejects when the prediction daemon cannot answer.
	 */
	predict(method: WordCompletionMethod, text: string, cursor: number): Promise<string | null> {
		if (method === "off") return Promise.resolve(null);
		const query = wordQueryAt(text, cursor);
		if (!query) return Promise.resolve(null);
		if (!this.#busy) return this.#run(method, query);
		this.#queued?.resolve(null);
		const { promise, resolve, reject } = Promise.withResolvers<string | null>();
		this.#queued = { engine: method, query, resolve, reject };
		return promise;
	}

	async #run(engine: WordCompletionEngine, query: WordCompletionQuery): Promise<string | null> {
		this.#busy = true;
		try {
			const { suggestion } = await this.#request(engine, query.before, query.prefix);
			return suggestion?.suffix || null;
		} finally {
			this.#busy = false;
			const next = this.#queued;
			this.#queued = undefined;
			if (next) void this.#run(next.engine, next.query).then(next.resolve, next.reject);
		}
	}
}

// Re-export types for consumers
export type * from "./rpc-types";

export type PendingExtensionRequest = {
	resolve: (response: RpcExtensionUIResponse) => void;
	reject: (error: Error) => void;
};

/** Pending extension UI request map that can fail closed when the RPC client disconnects. */
export class RpcPendingExtensionRequests extends Map<string, PendingExtensionRequest> {
	#closedError: Error | undefined;

	override set(id: string, request: PendingExtensionRequest): this {
		if (this.#closedError) {
			request.reject(this.#closedError);
			return this;
		}
		return super.set(id, request);
	}

	/** Reject every active and future extension UI request. */
	rejectAll(message: string): void {
		if (!this.#closedError) this.#closedError = new Error(message);
		const requests = Array.from(this.values());
		this.clear();
		for (const request of requests) {
			request.reject(this.#closedError);
		}
	}
}

type RpcOutput = (
	obj:
		| RpcResponse
		| RpcExtensionUIRequest
		| RpcHostToolCallRequest
		| RpcHostToolCancelRequest
		| RpcHostUriRequest
		| RpcHostUriCancelRequest
		| object,
) => void;

/** A session-changing command, with `switch_session` resolved to the file it opens. */
export type RpcSessionChangeCommand =
	| Extract<RpcCommand, { type: "new_session" } | { type: "branch" } | { type: "fork" }>
	| (Extract<RpcCommand, { type: "switch_session" }> & { sessionPath: string });

export type RpcQueueModeCommand = Extract<
	RpcCommand,
	{ type: "set_steering_mode" } | { type: "set_follow_up_mode" } | { type: "set_interrupt_mode" }
>;

export type RpcSessionChangeResult =
	| { type: "new_session"; data: { cancelled: boolean } }
	| { type: "switch_session"; data: { cancelled: boolean } }
	| { type: "branch"; data: { text: string; cancelled: boolean } }
	| { type: "fork"; data: { cancelled: boolean } };

export type RpcSessionChangeSession = Pick<AgentSession, "newSession" | "switchSession" | "branch" | "fork">;

export type RpcSkillCommandSession = Pick<
	AgentSession,
	"buildUserSkillPrompt" | "renderUserSkillPrompt" | "promptCustomMessage" | "skills" | "skillsSettings"
> &
	SkillRediscoverySource;
export type RpcSkillCommandResult = { agentInvoked: true; userEntryId?: string };

export interface RpcSkillInvocation extends SkillPromptInput {
	skill: Skill;
}

/**
 * Fast in-memory pre-check for a skill invocation: settings gate, text shape,
 * and skill lookup. Returns null when the message is not a runnable skill
 * command. Performs no I/O — safe to run on the RPC serial queue.
 */
export function resolveRpcSkillInvocation(session: RpcSkillCommandSession, text: string): RpcSkillInvocation | null {
	if (!session.skillsSettings?.enableSkillCommands) return null;
	const parsed = parseSkillInvocation(text, [text]);
	if (!parsed) return null;
	const { name, ...input } = parsed;
	const skill = session.skills.find(candidate => candidate.name === name);
	return skill ? { skill, ...input } : null;
}

/**
 * Slow half of a skill invocation: builds the skill prompt message (file I/O)
 * and dispatches it through the full prompt pipeline (usage preflight,
 * compaction checks, provider calls). Resolves once the turn is scheduled.
 * Must not run on the RPC serial queue's response path — register it with
 * watchAndReportPromptResult and answer the command once it is admitted.
 */
export async function runRpcSkillCommand(
	session: RpcSkillCommandSession,
	invocation: RpcSkillInvocation,
	streamingBehavior: "steer" | "followUp" = "steer",
	prebuilt?: BuiltSkillPromptMessage,
	onPromptAdmitted?: () => void,
	images?: ImageContent[],
	onPromptQueued?: (queued: readonly AgentMessage[]) => void,
	entryId?: string,
	runOwner?: string,
): Promise<boolean> {
	const built = prebuilt ?? (await session.buildUserSkillPrompt(invocation.skill, invocation));
	return session.promptCustomMessage(createSkillPromptMessage(built, images), {
		streamingBehavior,
		entryId,
		runOwner,
		queueChipText: built.details.prompt,
		onPromptAdmitted,
		onPromptQueued,
		throwOnDrop: true,
	});
}

/**
 * Skill branch of the `prompt` command: resolves the invocation cheaply, then
 * registers the slow dispatch with watchAndReportPromptResult and awaits
 * admission (or completion, for a message that settles without ever being
 * admitted) before answering. The caller still does not wait for the full
 * dispatch pipeline — building the skill prompt and running it (usage
 * preflight, compaction, provider calls) can outlast any client's prompt
 * timeout under provider stress; only queue admission gates the response.
 *
 * @returns `null` for a non-skill message, `"cancelled"` when `isCurrent`
 *   reports the submission was invalidated while the skill file was read.
 */
export async function dispatchRpcSkillPrompt(input: {
	ticket: RpcPromptTicket;
	session: RpcSkillCommandSession;
	message: string;
	streamingBehavior: "steer" | "followUp" | undefined;
	reserveEntryId?: () => string;
	releaseEntryId?: (id: string) => void;
	ownPrompt?: (ticket: RpcPromptTicket) => string;
	results: RpcPromptResults;
	onError: (error: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
	images?: ImageContent[];
	isCurrent?: () => boolean | Promise<boolean>;
}): Promise<RpcSkillCommandResult | "cancelled" | null> {
	const invocation = resolveRpcSkillInvocation(input.session, input.message);
	if (!invocation) return null;
	// Read the skill before acknowledging the command so a missing SKILL.md
	// still fails immediately (a stale one is read from its rediscovered
	// replacement first). Rendering (and authorizing model tags) happens
	// only after the in-flight submission survives the currentness check.
	const loaded = await loadSkillPrompt(invocation.skill, input.session);
	if (input.isCurrent && !(await input.isCurrent())) return "cancelled";
	const built = await input.session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body);
	if (input.isCurrent && !(await input.isCurrent())) return "cancelled";
	const userEntryId = input.reserveEntryId?.();
	if (userEntryId) input.results.bindEntry(input.ticket, userEntryId);
	const runOwner = input.ownPrompt?.(input.ticket);
	// A drop or failure before admission still resolves this wait: the watcher
	// reports it separately as a prompt_result.
	await watchAndReportPromptResult({
		ticket: input.ticket,
		startPrompt: onPromptAdmitted =>
			runRpcSkillCommand(
				input.session,
				invocation,
				input.streamingBehavior ?? "steer",
				built,
				onPromptAdmitted,
				input.images,
				queued => input.results.queued(input.ticket, queued),
				userEntryId,
				runOwner,
			),
		results: input.results,
		releaseReservation: userEntryId ? () => input.releaseEntryId?.(userEntryId) : undefined,
		onError: input.onError,
		extensionUserMessageTracker: input.extensionUserMessageTracker,
	});
	return userEntryId ? { agentInvoked: true, userEntryId } : { agentInvoked: true };
}

export async function tryRunRpcSkillCommand(
	session: RpcSkillCommandSession,
	text: string,
	streamingBehavior: "steer" | "followUp" = "steer",
	images?: ImageContent[],
): Promise<RpcSkillCommandResult | false> {
	const invocation = resolveRpcSkillInvocation(session, text);
	if (!invocation) return false;
	await runRpcSkillCommand(session, invocation, streamingBehavior, undefined, undefined, images);
	return { agentInvoked: true };
}

/**
 * Dependencies for {@link dispatchRpcInputFrame}. Provided by the RPC mode
 * entrypoint; broken out so tests can drive the input loop with stubs.
 */
export interface RpcInputFrameDeps {
	handleCommand: (command: RpcCommand) => Promise<RpcResponse>;
	output: RpcOutput;
	errorResponse: (id: string | undefined, command: string, message: string) => RpcResponse;
	trackBackgroundTask?: (task: Promise<void>) => void;
	pendingExtensionRequests: Map<string, PendingExtensionRequest>;
	onHostToolResult: (frame: RpcHostToolResult) => void;
	onHostToolUpdate: (frame: RpcHostToolUpdate) => void;
	onToolApprovalResponse: (frame: RpcToolApprovalResponse) => void;
	onPlanProposalResponse?: (frame: RpcPlanProposalResponse) => void;
	onHostUriResult: (frame: RpcHostUriResult) => void;
}

/**
 * Structural guard for a well-formed extension UI response frame. Mirrors the
 * shape declared in {@link RpcExtensionUIResponse} — a truthy record with
 * `type === "extension_ui_response"` and a string `id`. Payload variants (value,
 * confirmed, cancelled) are validated at the read site.
 */
function isRpcExtensionUIResponse(value: unknown): value is RpcExtensionUIResponse {
	if (!isRecord(value)) return false;
	return value.type === "extension_ui_response" && typeof value.id === "string";
}

/** Dispatch side-channel frames that must overtake the serialized command queue. */
export function dispatchRpcControlFrame(parsed: unknown, deps: RpcInputFrameDeps): boolean {
	if (isRpcExtensionUIResponse(parsed)) {
		const pending = deps.pendingExtensionRequests.get(parsed.id);
		if (pending) pending.resolve(parsed);
		return true;
	}

	if (isRpcHostToolResult(parsed)) {
		deps.onHostToolResult(parsed);
		return true;
	}

	if (isRpcHostToolUpdate(parsed)) {
		deps.onHostToolUpdate(parsed);
		return true;
	}

	if (isRpcToolApprovalResponse(parsed)) {
		deps.onToolApprovalResponse(parsed);
		return true;
	}

	if (deps.onPlanProposalResponse && isRpcPlanProposalResponse(parsed)) {
		deps.onPlanProposalResponse(parsed);
		return true;
	}

	if (isRpcHostUriResult(parsed)) {
		deps.onHostUriResult(parsed);
		return true;
	}

	return false;
}

/** Answer `negotiate_protocol`. Transport-level: it needs no session, so it can run before startup completes. */
export function answerRpcProtocolNegotiation(
	command: Extract<RpcCommand, { type: "negotiate_protocol" }>,
): RpcResponse {
	if (command.protocolVersion !== 2) {
		return {
			id: command.id,
			type: "response",
			command: "negotiate_protocol",
			success: false,
			error: `Unsupported RPC protocol version: ${command.protocolVersion}`,
		};
	}
	return {
		id: command.id,
		type: "response",
		command: "negotiate_protocol",
		success: true,
		data: { protocolVersion: 2 },
	};
}

/**
 * Commands that skip the serial queue entirely; see {@link dispatchRpcInputFrame}.
 * (`prompt`, `steer_subagent`, and `handoff` also run in the background, but start through
 * the serial tail.) `btw_cancel` is synchronous and must overtake a `btw` still
 * starting or a long serial command; `abort_branch_summary` likewise overtakes
 * the `navigate_tree` whose summary it stops.
 * A Set, not a Record: `type` is untrusted input and must not hit prototype keys.
 */
const BACKGROUND_COMMANDS: ReadonlySet<string> = new Set<RpcCommand["type"]>([
	"bash",
	"get_usage",
	"predict_word",
	"live_start",
	"live_connect",
	"neolive_start",
	"neolive_connect",
	"btw_cancel",
	"abort_branch_summary",
]);

/**
 * Dispatch a single parsed frame from the RPC input stream.
 *
 * `bash`, `predict_word`, `prompt`, `steer_subagent`, and `handoff` are dispatched in the
 * background so the caller can keep reading subsequent frames while one is
 * still settling: a `bash` command can run for a long time, and a `prompt`
 * command's response is held until the message is admitted, which can span
 * real wall-clock time (image normalization, a vision-model description call).
 * `steer_subagent` likewise holds its response until the subagent accepts the
 * message, which for a subagent between turns includes its whole
 * pre-`agent_start` setup. Backgrounding them lets a client send `abort_bash`
 * while a shell command runs, or `abort` (and `steer`/`follow_up`/`get_state`)
 * while a `prompt` or `steer_subagent` is still admitting. `predict_word` is
 * backgrounded too, so a cold prediction engine never stalls the command queue
 * behind a keystroke. `live_start`, `live_connect` and `dictation_start` respond only once
 * connected or recording, so they are backgrounded and their stop commands can cancel them.
 * `handoff` leaves the queue free for steering and `abort` while its compaction is preparing.
 * `resume` and `abort_and_deliver_queue` wait behind earlier user input, so they run in the background like `prompt`.
 * Response correlation is preserved via each command's `id`; ordering across
 * concurrent commands is not guaranteed and clients MUST match on `id`.
 *
 * @returns `undefined` when the frame was routed to a side-channel handler
 *   (extension UI response, host tool/URI frames) or dispatched in the
 *   background. Otherwise a promise that
 *   resolves once the response for the command has been emitted via `output`.
 *   Errors from `handleCommand` on a command dispatched inline propagate; the
 *   caller is expected to wrap them.
 */
export function dispatchRpcInputFrame(parsed: unknown, deps: RpcInputFrameDeps): Promise<void> | undefined {
	if (dispatchRpcControlFrame(parsed, deps)) return undefined;
	// Regular RPC command. The transport contract states each remaining frame
	// is an {@link RpcCommand}; `handleCommand`'s `default` arm surfaces
	// unknown discriminants as an error response, so we do not shape-check
	// the union here.
	const command = parsed as RpcCommand;

	// `bash` can run for a long time, and `prompt`'s response is held until
	// admission (see PromptOptions.onPromptAdmitted), which can likewise span
	// real wall-clock time; `steer_subagent` waits for the subagent to accept.
	// Dispatch them in the background so a subsequent frame — `abort_bash` for
	// a running `bash`, or `abort`/`steer`/`follow_up`/`get_state` for an
	// admitting `prompt` — can be read and handled without waiting for the
	// earlier command to finish on its own. `predict_word` is backgrounded so a
	// cold prediction engine never stalls the command queue behind a keystroke.
	// The response is emitted when `handleCommand` resolves; clients correlate
	// via `command.id`.
	if (
		BACKGROUND_COMMANDS.has(command.type) ||
		command.type === "prompt" ||
		command.type === "steer" ||
		command.type === "resume" ||
		command.type === "abort_and_deliver_queue" ||
		command.type === "dictation_start" ||
		command.type === "follow_up" ||
		command.type === "steer_subagent" ||
		command.type === "handoff"
	) {
		const task = (async () => {
			try {
				deps.output(await deps.handleCommand(command));
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err);
				deps.output(deps.errorResponse(command.id, command.type, message));
			}
		})();
		deps.trackBackgroundTask?.(task);
		return undefined;
	}

	return (async () => {
		deps.output(await deps.handleCommand(command));
	})();
}

const USER_INPUT_TYPES: Record<string, true> = {
	prompt: true,
	steer: true,
	follow_up: true,
	abort_and_prompt: true,
	abort_and_deliver_queue: true,
	resume: true,
};

const SESSION_CHANGE_TYPES: Record<string, true> = {
	clear_context: true,
	new_session: true,
	switch_session: true,
	branch: true,
	fork: true,
	open_session: true,
};

/**
 * Orders user input and decides whether an accepted frame is still wanted.
 *
 * Every user-input, abort and session-change frame gets a sequence number when it
 * is accepted (read from stdin), not when its handler runs. An abort invalidates
 * input accepted before it immediately. A session change invalidates input accepted
 * before the change frame, and only once the change succeeds: a vetoed change keeps
 * that input, and input pipelined after the change still runs in the new session.
 */
export class RpcUserInputGate {
	#tail: Promise<void> = Promise.resolve();
	#sequence = 0;
	#validFrom = 0;
	#acceptedAt = new WeakMap<object, number>();

	/** Call from {@link RpcInputDispatcher.dispatch} before the handler is queued. */
	accept(command: RpcCommand): void {
		const isAbort =
			command.type === "abort" || command.type === "abort_and_prompt" || command.type === "abort_and_restore_queue";
		if (
			!isAbort &&
			!Object.hasOwn(USER_INPUT_TYPES, command.type) &&
			!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)
		) {
			return;
		}
		const sequence = ++this.#sequence;
		this.#acceptedAt.set(command, sequence);
		if (isAbort) this.#validFrom = sequence;
	}

	/** A session change succeeded: invalidate input accepted before its frame. */
	commitSessionChange(command: RpcCommand): void {
		const sequence = this.#acceptedAt.get(command);
		if (sequence !== undefined && sequence > this.#validFrom) this.#validFrom = sequence;
	}

	/** False when an abort, or a successful session change, accepted after this frame invalidated it. */
	isCurrent(command: RpcCommand): boolean {
		const sequence = this.#acceptedAt.get(command);
		return sequence !== undefined && sequence >= this.#validFrom;
	}

	/** Run user-input work in accept order. The tail releases when `work` settles, not when a model turn ends. */
	enqueue<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#tail.then(work, work);
		this.#tail = run.then(
			() => {},
			() => {},
		);
		return run;
	}
}

/** Starts prompts, steers, follow-ups, `steer_subagent` and `handoff` after earlier ordinary commands, without
 * awaiting admission. Control frames, `bash` and `predict_word` dispatch immediately (see
 * dispatchRpcInputFrame). `acceptInput` runs synchronously in {@link dispatch}, before the
 * handler is queued, so an abort can invalidate a frame that has not started yet. */
export class RpcInputDispatcher {
	#tail: Promise<void> = Promise.resolve();
	#tasks = new Set<Promise<void>>();
	#gate: Promise<void> | undefined;
	readonly #deps: RpcInputFrameDeps;
	readonly #afterSerialCommand: (() => Promise<void>) | undefined;
	readonly #acceptInput: ((command: RpcCommand) => void) | undefined;

	constructor(options: {
		deps: RpcInputFrameDeps;
		afterSerialCommand?: () => Promise<void>;
		ready?: Promise<void>;
		acceptInput?: (command: RpcCommand) => void;
	}) {
		this.#deps = options.deps;
		this.#afterSerialCommand = options.afterSerialCommand;
		if (options.ready) {
			const gate = options.ready.then(
				() => {
					this.#gate = undefined;
				},
				() => {
					this.#gate = undefined;
				},
			);
			this.#gate = gate;
			this.#tail = gate;
		}
		this.#acceptInput = options.acceptInput;
	}

	/** Accept a parsed input frame without blocking the stdin reader. */
	dispatch(parsed: unknown): void {
		try {
			if (dispatchRpcControlFrame(parsed, this.#deps)) return;
			const command = parsed as RpcCommand;
			// Session-free negotiation must remain answerable during a startup dialog.
			if (command.type === "negotiate_protocol" && this.#gate) {
				this.#deps.output(answerRpcProtocolNegotiation(command));
				return;
			}
			this.#acceptInput?.(command);
			// Bash and predict_word retain their immediate side channel. Prompts,
			// steers, follow-ups and steer_subagent start through the serial tail, but
			// dispatchRpcInputFrame backgrounds their admission.
			if (BACKGROUND_COMMANDS.has(command.type)) {
				const gate = this.#gate;
				if (gate) {
					this.#track(
						gate.then(() => {
							dispatchRpcInputFrame(command, this.#deps);
						}),
					);
				} else {
					dispatchRpcInputFrame(command, this.#deps);
				}
				return;
			}

			const task = this.#tail.then(
				() => this.#dispatchSerialCommand(command),
				() => this.#dispatchSerialCommand(command),
			);
			this.#tail = task.catch(() => {});
			this.#track(task);
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(undefined, "parse", `Failed to parse command: ${message}`));
		}
	}

	#track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.finally(() => {
			this.#tasks.delete(task);
		});
	}

	/** Await every accepted serial command, including commands queued before EOF. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	async #dispatchSerialCommand(command: RpcCommand): Promise<void> {
		try {
			const awaited = dispatchRpcInputFrame(command, this.#deps);
			if (awaited) await awaited;
		} catch (err: unknown) {
			const message = err instanceof Error ? err.message : String(err);
			this.#deps.output(this.#deps.errorResponse(command.id, command.type, message));
		} finally {
			await this.#afterSerialCommand?.();
		}
	}
}

/**
 * Coordinates deferred shutdown with in-flight background input tasks.
 *
 * `pi.shutdown()` from an extension only *requests* shutdown; the process must
 * not exit while a background-dispatched command (`bash`, `predict_word`,
 * `prompt` or `steer_subagent`, see
 * {@link dispatchRpcInputFrame}) still owes the client a response frame. The
 * coordinator tracks those tasks, re-checks the shutdown request whenever one
 * settles (covering a shutdown requested mid-command with no follow-up client
 * frame), and drains every tracked task before invoking `performShutdown`.
 * The shutdown sequence is latched so concurrent triggers (input loop and
 * settling tasks) run it exactly once.
 */
export class RpcShutdownCoordinator {
	#tasks = new Set<Promise<void>>();
	#shutdown: Promise<void> | undefined;
	readonly #isShutdownRequested: () => boolean;
	readonly #performShutdown: () => Promise<void>;

	constructor(options: { isShutdownRequested: () => boolean; performShutdown: () => Promise<void> }) {
		this.#isShutdownRequested = options.isShutdownRequested;
		this.#performShutdown = options.performShutdown;
	}

	/**
	 * Track a background input task. When it settles it is untracked and the
	 * shutdown request is re-checked, so a deferred shutdown fires even when
	 * no further client frames arrive.
	 */
	track(task: Promise<void>): void {
		this.#tasks.add(task);
		void task.finally(() => {
			this.#tasks.delete(task);
			// Fire-and-forget: performShutdown ends the process. Rejections are
			// not expected — hook errors are caught inside extensionRunner.emit,
			// and background tasks catch their own dispatch errors.
			void this.checkShutdownRequested();
		});
	}

	/** Await every tracked task, including tasks tracked while draining. */
	async drain(): Promise<void> {
		while (this.#tasks.size > 0) {
			await Promise.allSettled(Array.from(this.#tasks));
		}
	}

	/**
	 * If shutdown was requested, drain background tasks (so every owed
	 * response frame is written) before running the shutdown sequence.
	 */
	checkShutdownRequested(): Promise<void> {
		if (!this.#shutdown) {
			if (!this.#isShutdownRequested()) return Promise.resolve();
			this.#shutdown = this.drain().then(() => this.#performShutdown());
		}
		return this.#shutdown;
	}
}

/** UTF-8 JSON-line size of `value`, as compared against `RpcFrameEncoder.maxIntactFrameBytes`. */
function encodedBytes(value: unknown): number {
	return Buffer.byteLength(stringifyJsonLine(value));
}

/**
 * Build the `remove_queued_message` response within `maxBytes`. The message is already removed,
 * so an oversized response must not become a transport-limit error that loses it: its images are
 * omitted instead (`imagesDropped`).
 */
export function fitRemoveQueuedMessageResponse(
	id: string | undefined,
	removed: RestoredQueuedMessage | undefined,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcRemoveQueuedMessageResult): RpcResponse => ({
		id,
		type: "response",
		command: "remove_queued_message",
		success: true,
		data,
	});
	if (!removed?.images) return response({ removed: removed !== undefined });
	const full = response({ removed: true, images: removed.images });
	return encodedBytes(full) <= maxBytes ? full : response({ removed: true, imagesDropped: true });
}

/**
 * Build the `abort_and_restore_queue` response within `maxBytes`. The queue is already withdrawn,
 * so an oversized response must not become a transport-limit error that loses it: images go first
 * (`imagesDropped`, keeping every text), then the newest entries (`truncated`, keeping an
 * oldest-first prefix of steering then follow-ups).
 */
export function fitAbortAndRestoreQueueResponse(
	id: string | undefined,
	restored: RpcAbortAndRestoreQueueResult,
	maxBytes: number,
): RpcResponse {
	const response = (data: RpcAbortAndRestoreQueueResult): RpcResponse => ({
		id,
		type: "response",
		command: "abort_and_restore_queue",
		success: true,
		data,
	});
	const full = response(restored);
	if (encodedBytes(full) <= maxBytes) return full;
	const imagesDropped = [...restored.steering, ...restored.followUp].some(entry => entry.images?.length);
	const flags = imagesDropped ? { imagesDropped: true as const } : {};
	const textOnly = {
		steering: restored.steering.map(({ text }) => ({ text })),
		followUp: restored.followUp.map(({ text }) => ({ text })),
	};
	if (imagesDropped) {
		const withoutImages = response({ ...textOnly, ...flags });
		if (encodedBytes(withoutImages) <= maxBytes) return withoutImages;
	}
	const fitted: RpcAbortAndRestoreQueueResult = { steering: [], followUp: [], ...flags, truncated: true };
	// Exact: each entry adds its own JSON plus a comma after the first in its array.
	let remaining = maxBytes - encodedBytes(response(fitted));
	for (const queue of ["steering", "followUp"] as const) {
		for (const entry of textOnly[queue]) {
			const cost = encodedBytes(entry) + (fitted[queue].length > 0 ? 1 : 0);
			if (cost > remaining) return response(fitted);
			fitted[queue].push(entry);
			remaining -= cost;
		}
	}
	return response(fitted);
}

export type RpcSubagentResetRegistry = Pick<RpcSubagentRegistry, "clear">;

/**
 * Handle RPC `cancel_subagent`: hard-kill one of this session's running
 * subagents through the same path as the Agent Hub / collab `kill` command.
 * Aborting the live turn and releasing the registry ref as an `aborted`
 * tombstone settles the owning `task` call (foreground or background) with an
 * aborted result, and disposing the session cancels its nested children.
 *
 * Only ids this session reported as running are reachable (see
 * {@link resolveOwnedLiveSubagent}). Returns `false` (a no-op) for unknown,
 * finished, or already-cancelled subagents so hosts can treat cancelling a
 * vanished subagent as success. Rejects when the tombstone cannot be persisted
 * or the abort fails; the subagent is still detached and disposed.
 */
export async function handleRpcCancelSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
): Promise<boolean> {
	// A running agent without a local session (an extension runs it elsewhere) is stopped by the release alone:
	// its `aborted` tombstone cancels the job that runs it.
	const ref = resolveOwnedRunningSubagent(subagentRegistry, subagentId);
	if (!ref) return false;
	// Captured first: the release detaches it from the ref synchronously.
	const session = ref.session;
	// Start the release first: it publishes the `aborted` tombstone synchronously,
	// so the executor cannot accept the run's result (flipping the ref to idle)
	// while the abort below is still settling. Settle both together so a failed
	// tombstone write is reported here instead of escaping as an unhandled
	// rejection while the abort is pending.
	const [released, aborted] = await Promise.allSettled([
		AgentLifecycleManager.global().release(subagentId, ref, { tombstone: true }),
		session?.abort({ reason: USER_INTERRUPT_LABEL }),
	]);
	if (released.status === "rejected") throw released.reason;
	if (aborted.status === "rejected") throw aborted.reason;
	return released.value;
}

/**
 * Handle RPC `steer_subagent`: send the host's message to a running subagent
 * as its user, the same way Agent Hub chat does: `AgentLifecycleManager.ensureLive`,
 * then `prompt(message, { streamingBehavior: "steer" })` on the subagent's own
 * session. A mid-turn subagent is steered at its next step boundary; one
 * between turns starts its next turn. Because this is `prompt()`, extension,
 * custom and file slash commands run and prompt templates expand as in Agent
 * Hub chat (unlike RPC `steer`, which rejects extension commands). The message
 * is recorded in the subagent's transcript, never attributed to the parent.
 *
 * Only running subagents this session lists in `get_subagents` are reachable
 * (see {@link resolveOwnedRunningSubagent}); one whose result the parent already
 * accepted, or that is idle between turns, is refused. A running local ref holds
 * a live session, so `ensureLive` never revives here; it only cancels an
 * in-flight idle park. A running agent an extension runs elsewhere has no
 * session: the message goes to its extension's `onMessage`, and its refusal is
 * returned as the error.
 *
 * Resolves once the message is accepted: queued into a running turn, or the
 * subagent's new turn started (`agent_start`). A refusal before that —
 * including a prompt dropped by an abort, disposal or usage preflight — is
 * returned as the error; the rest of the turn is not awaited and later
 * failures are logged. Returns an error message, or `undefined` once accepted.
 */
export async function handleRpcSteerSubagent(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
	message: string,
): Promise<string | undefined> {
	const notRunning = `Subagent not running: ${subagentId}`;
	// An agent an extension runs elsewhere takes the message through its bus receiver, as Agent Hub chat does.
	if (resolveOwnedRunningSubagent(subagentRegistry, subagentId)?.runsElsewhere) {
		try {
			await sendOperatorMessage(subagentId, message, { lifecycle: AgentLifecycleManager.global() });
			return undefined;
		} catch (err) {
			return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
		}
	}
	const owned = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (!owned) return notRunning;
	let session: AgentSessionHandle;
	try {
		session = await AgentLifecycleManager.global().ensureLive(subagentId);
	} catch {
		return notRunning;
	}
	// ensureLive awaits; the id may now belong to a different (same-name) agent,
	// or the subagent may have finished in the meantime.
	const current = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (current?.ref !== owned.ref || current.session !== session) return notRunning;

	const accepted = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type === "agent_start") accepted.resolve();
	});
	session.prompt(message, { streamingBehavior: "steer", throwOnDrop: true }).then(
		() => accepted.resolve(),
		err => {
			accepted.reject(err);
			logger.warn("steer_subagent message failed", { subagentId, error: String(err) });
		},
	);
	try {
		await accepted.promise;
		return undefined;
	} catch (err) {
		return `Subagent refused the message: ${err instanceof Error ? err.message : String(err)}`;
	} finally {
		unsubscribe();
	}
}

/**
 * Watches a session change for the end of the run that was open when it began. A switch that fails after it cancelled
 * the session's jobs has closed that run without an `agent_end` (the run goes idle), even if a `session_switch` hook
 * started another turn that still streams when the change throws.
 */
function watchRunEnd(session: Pick<AgentSession, "subscribeRunState">): { readonly ended: boolean } & Disposable {
	let ended = false;
	const unsubscribe = session.subscribeRunState(state => {
		if (state === "idle") ended = true;
	});
	return {
		get ended() {
			return ended;
		},
		[Symbol.dispose]: unsubscribe,
	};
}

/** Change only the owned running subagent; AgentSession persists the next-request selection. */
export async function handleRpcSetSubagentThinkingLevel(
	subagentRegistry: Pick<RpcSubagentRegistry, "getSubagents">,
	subagentId: string,
	level: ThinkingLevel,
): Promise<string | undefined> {
	const owned = resolveOwnedLiveSubagent(subagentRegistry, subagentId);
	if (!owned) return `Subagent not running: ${subagentId}`;
	return setSubagentThinkingLevel(owned.session, level);
}

export async function handleRpcSessionChange(
	session: RpcSessionChangeSession,
	command: RpcSessionChangeCommand,
	subagentRegistry?: RpcSubagentResetRegistry,
	requestedModel?: Model,
): Promise<RpcSessionChangeResult> {
	switch (command.type) {
		case "new_session": {
			const options = { parentSession: command.parentSession || undefined, sessionId: command.sessionId };
			const cancelled = !(await session.newSession(options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "new_session", data: { cancelled } };
		}

		case "switch_session": {
			const options = requestedModel ? { model: requestedModel } : undefined;
			const cancelled = !(await session.switchSession(command.sessionPath, options));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "switch_session", data: { cancelled } };
		}

		case "branch": {
			const result = await session.branch(command.entryId);
			if (!result.cancelled) subagentRegistry?.clear();
			return { type: "branch", data: { text: result.selectedText, cancelled: result.cancelled } };
		}

		case "fork": {
			// RPC forks are snapshots: refuse while work could still write into the transcript.
			// fork() rechecks after its awaits; interactive /fork keeps carrying running bash across.
			const cancelled = !(await session.fork(command.entryId, { requireIdle: true }));
			if (!cancelled) subagentRegistry?.clear();
			return { type: "fork", data: { cancelled } };
		}
	}
	throw new Error("Unsupported RPC session change command");
}

type RpcSessionLookup = Pick<AgentSession["sessionManager"], "getCwd" | "getSessionDir">;

export type RpcOpenSessionSession = Pick<
	AgentSession,
	"newSession" | "switchSession" | "sessionFile" | "messages" | "model" | "setModel"
> & {
	sessionManager: RpcSessionLookup & Pick<AgentSession["sessionManager"], "getSessionId" | "assertSessionIdAvailable">;
};

/** Where `open_session` lands, decided by {@link findRpcOpenSessionTarget} before anything changes. */
export interface RpcOpenSessionTarget {
	/** The saved session to continue; `null` starts `fresh`. */
	resume: string | null;
	/** The active session already is the one to continue or start: opening changes nothing. */
	alreadyOpen: boolean;
	/** The fresh session to start when `resume` is null. */
	fresh?: NewSessionOptions;
}

/**
 * What `open_session` opens, checked before any session change.
 *
 * - `sessionDir` alone: the newest non-empty session there, or a fresh one there — the runtime equivalent of
 *   `--session-dir <dir> --continue`, so a host can bind a pre-spawned process to a conversation it keys by
 *   directory. Like `--continue`, it opens the copy the conversation went on in when that session moved off its
 *   file (see {@link findRecentSessionContinuation}).
 * - `sessionId`: the session with that id, found as `switch_session` finds it (only in `sessionDir` when given),
 *   or a fresh session under that id, in `sessionDir` when given — so a host can key conversations by its own ids.
 *
 * The active session is already open when it is the target, or for `sessionDir` alone, a still-empty fresh session
 * in that directory.
 *
 * @throws Error when the process runs without session persistence (`--no-session`), or neither is given.
 * @throws SessionIdError when `sessionId` is not a lowercase UUID, or no session found carries it but one elsewhere
 *   does (so it cannot be started).
 */
export async function findRpcOpenSessionTarget(
	session: RpcOpenSessionSession,
	params: { sessionDir?: string; sessionId?: string },
): Promise<RpcOpenSessionTarget> {
	if (!session.sessionFile) throw new Error("open_session requires session persistence (omit --no-session)");
	const { sessionId } = params;
	const dir = params.sessionDir === undefined ? undefined : path.resolve(params.sessionDir);
	const current = path.resolve(session.sessionFile);
	if (sessionId === undefined) {
		if (dir === undefined) throw new Error("sessionDir or sessionId is required");
		const recent = await findMostRecentNonEmptySession(dir);
		const resume = recent ? ((await findRecentSessionContinuation(recent))?.session.path ?? recent) : null;
		const alreadyOpen = resume
			? current === path.resolve(resume)
			: path.dirname(current) === dir && session.messages.length === 0;
		return { resume, alreadyOpen, fresh: { sessionDir: dir } };
	}
	assertSessionIdFormat(sessionId);
	const manager = session.sessionManager;
	const resume = (await findSessionFileById(manager, sessionId, dir)) ?? null;
	if (resume) return { resume, alreadyOpen: current === path.resolve(resume) };
	// A session started under this id has no file to find until its first write.
	if (manager.getSessionId() === sessionId) return { resume: null, alreadyOpen: true };
	await manager.assertSessionIdAvailable(sessionId, dir);
	return { resume: null, alreadyOpen: false, fresh: { sessionDir: dir, sessionId } };
}

/**
 * Open the session `target` names (see {@link findRpcOpenSessionTarget}). Reopening the session that is already
 * active is a no-op and does not abort a run.
 *
 * With `model`, the session uses that model instead of its saved one, like an
 * explicit `--model`; otherwise a saved model that cannot be restored fails the
 * switch (see {@link AgentSession.switchSession}).
 */
export async function openRpcSession(
	session: RpcOpenSessionSession,
	target: RpcOpenSessionTarget,
	subagentRegistry?: RpcSubagentResetRegistry,
	model?: Model,
): Promise<RpcOpenSessionResult> {
	const { resume, alreadyOpen } = target;
	let cancelled = false;
	if (!alreadyOpen) {
		cancelled = resume
			? !(await session.switchSession(resume, model ? { model } : undefined))
			: !(await session.newSession(target.fresh));
		if (!cancelled) subagentRegistry?.clear();
	}
	// A resumed session is bound to the model by the switch; an already-open or
	// fresh one selects it as `set_model` would.
	if (!cancelled && model && !routedModelsAreEqual(session.model, model)) await session.setModel(model);
	return {
		cancelled,
		resumed: !cancelled && resume !== null,
		sessionId: session.sessionManager.getSessionId(),
		sessionFile: session.sessionFile,
	};
}

type RpcModelLookupSession = Pick<AgentSession, "getAvailableModels" | "modelRegistry">;

/**
 * The available model with exactly this provider and id. Models missing from
 * the current catalog wait for in-flight background discovery first: on cold
 * start, discovery-backed providers (proxy / ollama / etc.) populate seconds
 * after session ready. Catalog hits skip the wait, so the RPC queue is not
 * stalled behind unrelated discovery.
 */
async function findRpcModel(session: RpcModelLookupSession, provider: string, modelId: string) {
	const find = () => session.getAvailableModels().find(m => m.provider === provider && m.id === modelId);
	const model = find();
	if (model) return model;
	await session.modelRegistry.awaitBackgroundRefresh();
	return find();
}

/**
 * The session file `switch_session` opens: `sessionPath` as given, or the session `sessionId` names, resolved as
 * `--resume <id>` resolves it — in this session's directory first, then every project's — and followed to the copy
 * its conversation went on in.
 * @throws Error unless exactly one of `sessionPath` and `sessionId` is given, or when no session matches `sessionId`.
 */
async function resolveRpcSessionPath(
	sessionManager: RpcSessionLookup,
	command: { sessionPath?: string; sessionId?: string },
): Promise<string> {
	const { sessionPath, sessionId } = command;
	if (sessionPath !== undefined) {
		if (sessionId !== undefined) throw new Error("Give sessionPath or sessionId, not both");
		return sessionPath;
	}
	if (sessionId === undefined) throw new Error("sessionPath or sessionId is required");
	const found = await findSessionFileById(sessionManager, sessionId);
	if (!found) throw new Error(`Session ${JSON.stringify(sessionId)} not found`);
	return found;
}

/**
 * The file of the session `sessionId` names, resolved as `--resume <id>` resolves it and followed to the copy its
 * conversation went on in: only in `sessionDir` when given, else in this session's directory, then every project's.
 */
async function findSessionFileById(
	sessionManager: RpcSessionLookup,
	sessionId: string,
	sessionDir?: string,
): Promise<string | undefined> {
	const target = await resolveResumeTarget(
		sessionId,
		sessionManager.getCwd(),
		sessionDir ?? (sessionManager.getSessionDir() || undefined),
		{ allowGlobalFallback: sessionDir === undefined },
	);
	return target?.session.path;
}

/** The optional `provider`/`modelId` pair of `open_session` or `switch_session`, validated like `set_model`. */
async function resolveRequestedRpcModel(
	session: RpcModelLookupSession,
	command: { provider?: string; modelId?: string },
): Promise<Model | undefined> {
	const { provider, modelId } = command;
	if (provider === undefined && modelId === undefined) return undefined;
	if (provider === undefined || modelId === undefined) throw new Error("provider and modelId must be given together");
	const model = await findRpcModel(session, provider, modelId);
	if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
	return model;
}

function normalizeHostToolDefinitions(tools: RpcHostToolDefinition[]): RpcHostToolDefinition[] {
	return tools.map((tool, index) => {
		const name = typeof tool.name === "string" ? tool.name.trim() : "";
		if (!name) {
			throw new Error(`Host tool at index ${index} must provide a non-empty name`);
		}
		const description = typeof tool.description === "string" ? tool.description.trim() : "";
		if (!description) {
			throw new Error(`Host tool "${name}" must provide a non-empty description`);
		}
		if (!tool.parameters || typeof tool.parameters !== "object" || Array.isArray(tool.parameters)) {
			throw new Error(`Host tool "${name}" must provide a JSON Schema object`);
		}
		const label = typeof tool.label === "string" && tool.label.trim() ? tool.label.trim() : name;
		return {
			name,
			label,
			description,
			parameters: tool.parameters,
			hidden: tool.hidden === true,
			loadMode: defaultLoadModeForToolName(name, tool.loadMode),
			readsSkillUris: tool.readsSkillUris,
		};
	});
}

function parseValueDialogResponse(
	response: RpcExtensionUIResponse,
	dialogOptions: ExtensionUIDialogOptions | undefined,
): string | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions?.onTimeout?.();
		return undefined;
	}
	if ("value" in response) return response.value;
	return undefined;
}

function shouldEmitRpcTitles(): boolean {
	const raw = $env.PI_RPC_EMIT_TITLE;
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isSubagentSubscriptionLevel(value: unknown): value is RpcSubagentSubscriptionLevel {
	return value === "off" || value === "progress" || value === "events";
}

/** Sends an RPC select request while retaining aligned option descriptions. */
export function requestRpcSelect(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	options: ExtensionUISelectItem[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const labels = new Array<string>(options.length);
	let optionDetails: RpcExtensionUISelectOptionDetail[] | undefined;
	for (let index = 0; index < options.length; index++) {
		const option = options[index]!;
		labels[index] = getExtensionUISelectOptionLabel(option);
		if (typeof option === "string") continue;
		const description = option.description?.trim();
		if (!description) continue;
		optionDetails ??= Array.from({ length: options.length }, () => ({}));
		optionDetails[index] = { description };
	}

	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "select",
			title,
			options: labels,
			...(optionDetails ? { optionDetails } : {}),
			initialIndex: dialogOptions?.initialIndex,
			selectionMarker: dialogOptions?.selectionMarker,
			checkedIndices: dialogOptions?.checkedIndices ? [...dialogOptions.checkedIndices] : undefined,
			markableCount: dialogOptions?.markableCount,
			...(dialogOptions?.approval ? { approval: true } : {}),
			...(dialogOptions?.toolCallId !== undefined && { toolCallId: dialogOptions.toolCallId }),
			...(dialogOptions?.parentToolCallId !== undefined && { parentToolCallId: dialogOptions.parentToolCallId }),
			timeout: dialogOptions?.timeout,
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Sends an RPC input request, passing optional secret masking and timeout metadata. */
export function requestRpcInput(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	placeholder?: string,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<string | undefined> {
	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		undefined,
		{
			method: "input",
			title,
			placeholder,
			timeout: dialogOptions?.timeout,
			...(dialogOptions?.secret !== undefined ? { secret: dialogOptions.secret } : {}),
		},
		response => parseValueDialogResponse(response, dialogOptions),
	);
}

/** Confirmation requires the boolean response variant; text input is never consent. */
export function requestRpcConfirm(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	message: string,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<boolean> {
	return requestRpcDialog(
		pendingRequests,
		output,
		dialogOptions,
		false,
		{ method: "confirm", title, message, timeout: dialogOptions?.timeout },
		response => {
			if ("cancelled" in response && response.cancelled) {
				if (response.timedOut) dialogOptions?.onTimeout?.();
				return false;
			}
			return "confirmed" in response && response.confirmed === true;
		},
	);
}

/** Validates `ask` answers against the questions; any mismatch throws instead of guessing. */
function parseAskDialogResponse(
	response: RpcExtensionUIResponse,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionAskDialogSubmitResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const answers: unknown = "answers" in response ? response.answers : undefined;
	if (!Array.isArray(answers) || answers.length !== questions.length) {
		throw new Error(`Ask dialog response must carry ${questions.length} answers in question order`);
	}
	return {
		kind: "submit",
		results: questions.map((question, index) => {
			const answer: unknown = answers[index];
			if (!isRecord(answer) || answer.id !== question.id) {
				throw new Error(`Ask dialog answer ${index} must have id ${JSON.stringify(question.id)}`);
			}
			const labels = question.options.map(option => option.label);
			const multi = question.multi ?? false;
			const { selectedOptions, customInput } = answer;
			if (!Array.isArray(selectedOptions)) {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} must carry a selectedOptions array`);
			}
			const selected: string[] = [];
			for (const label of selectedOptions) {
				if (typeof label !== "string" || !labels.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected unknown option ${JSON.stringify(label)}`,
					);
				}
				if (selected.includes(label)) {
					throw new Error(
						`Ask dialog answer ${JSON.stringify(question.id)} selected ${JSON.stringify(label)} twice`,
					);
				}
				selected.push(label);
			}
			if (customInput !== undefined && typeof customInput !== "string") {
				throw new Error(`Ask dialog answer ${JSON.stringify(question.id)} customInput must be a string`);
			}
			const custom = customInput?.trim() || undefined;
			if (!multi && (selected.length > 1 || (selected.length > 0 && custom !== undefined))) {
				throw new Error(
					`Ask dialog answer ${JSON.stringify(question.id)} is single-select but carries more than one answer`,
				);
			}
			return {
				id: question.id,
				question: question.question,
				options: labels,
				multi,
				selectedOptions: selected,
				customInput: custom,
			};
		}),
	};
}

/** Sends all ask questions as one RPC `ask` dialog; a timeout answers every question with its recommended option. */
export async function requestRpcAskDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	questions: ExtensionAskDialogQuestion[],
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<ExtensionAskDialogResult | undefined> {
	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(
		pendingRequests,
		output,
		opts,
		undefined,
		{ method: "ask", questions, timeout: dialogOptions?.timeout },
		response => parseAskDialogResponse(response, questions, opts),
	);
	return timedOut ? timedOutAskDialogResult(questions) : result;
}

/**
 * Value a choice field's submitted entry gives: each string must be one of the
 * field's enabled option values, except one free-text entry when the field
 * offers "Other". Checkbox groups and multi-selects take an array; every other
 * choice takes one string.
 */
function parseFormChoice(field: ChoiceField, value: unknown): HtmlFormValue | undefined {
	const label = JSON.stringify(field.name);
	// An omitted field means nothing checked: an empty array for array choices, as `choiceValue` gives everywhere else.
	if (value === undefined) return choiceValue(field, new Set());
	const array = isArrayChoice(field);
	const shape = array ? "an array of strings" : "one string, not an array";
	if (array !== Array.isArray(value)) throw new Error(`Form field ${label} must carry ${shape}`);
	const entries: unknown[] = array ? (value as unknown[]) : [value];

	// Map each entry to an option index, keeping at most one unmatched entry as the "Other" text.
	const checked = new Set<number>();
	let other: string | undefined;
	for (const entry of entries) {
		if (typeof entry !== "string") throw new Error(`Form field ${label} must carry ${shape}`);
		// Prefer an enabled option, so a disabled duplicate of the same value earlier in the group cannot shadow it.
		const enabled = field.options.findIndex(option => !option.disabled && option.value === entry);
		const index = enabled >= 0 ? enabled : field.options.findIndex(option => option.value === entry);
		if (index >= 0 && field.options[index]!.disabled) {
			throw new Error(`Form field ${label} carries disabled option ${JSON.stringify(entry)}`);
		}
		if (index >= 0 && !checked.has(index)) {
			checked.add(index);
		} else if (index < 0 && field.other && other === undefined) {
			other = entry;
		} else {
			throw new Error(`Form field ${label} carries unexpected value ${JSON.stringify(entry)}`);
		}
	}
	return choiceValue(field, checked, other);
}

/**
 * Keeps valid selections, treating an echoed same-name hidden value as no selection when it cannot be the answer.
 * A host submitting like a browser sends the hidden value inside an array choice's entries too: there it is dropped
 * up front when no option carries it (it would otherwise pose as the "Other" text), else only when keeping it fails.
 */
function parseChoiceOrHiddenFallback(
	field: ChoiceField,
	value: unknown,
	hiddenValue: string | undefined,
): HtmlFormValue | undefined {
	if (hiddenValue === undefined) return parseFormChoice(field, value);
	const echo = Array.isArray(value) ? value.indexOf(hiddenValue) : value === hiddenValue ? 0 : -1;
	if (echo < 0) return parseFormChoice(field, value);
	const withoutEcho = Array.isArray(value) ? value.toSpliced(echo, 1) : undefined;
	if (Array.isArray(value) && !field.options.some(option => option.value === hiddenValue)) {
		return parseFormChoice(field, withoutEcho);
	}
	try {
		return parseFormChoice(field, value);
	} catch {
		return parseFormChoice(field, withoutEcho);
	}
}

/** Value a text field's submitted entry gives: a string, or a number for `number`/`range` inputs; absent counts as empty. */
function parseFormText(field: TextField, value: unknown): HtmlFormValue {
	if (value === undefined) return textValue(field, "");
	const numeric = field.type === "number" || field.type === "range";
	if (typeof value === "string" || (numeric && typeof value === "number" && Number.isFinite(value))) {
		return textValue(field, String(value));
	}
	throw new Error(`Form field ${JSON.stringify(field.name)} must carry a string${numeric ? " or a number" : ""}`);
}

/** Validates submitted `form` data against the parsed form; any mismatch throws instead of guessing. */
function parseFormDialogResponse(
	response: RpcExtensionUIResponse,
	form: HtmlForm,
	dialogOptions: ExtensionUIDialogOptions,
): ExtensionFormDialogResult | undefined {
	if ("cancelled" in response && response.cancelled) {
		if (response.timedOut) dialogOptions.onTimeout?.();
		return undefined;
	}
	const submitted: unknown = "data" in response ? response.data : undefined;
	if (!isRecord(submitted)) throw new Error("Form dialog response must carry a data object");

	// Reject names the form does not have; hidden inputs may be echoed but keep the form's own values.
	const named = form.fields.filter(field => field.name);
	const names = new Set([
		...named.map(field => field.name),
		...form.hidden.map(([name]) => name),
		...form.cards.map(card => card.name),
	]);
	for (const name of Object.keys(submitted)) {
		if (!names.has(name)) throw new Error(`Form dialog data carries unknown field ${JSON.stringify(name)}`);
	}

	// One entry answers every field of its name, as in HTML form data. Each field that can carry the entry takes it;
	// a same-name field of another shape (a radio group beside a checkbox group, a group without "Other" beside a
	// text input) counts as unanswered, as it would in the TUI where the last field wins. At least one field must
	// carry the entry. Rules such as `required` or `pattern` are not checked: the form dialogs only flag them.
	// A null prototype keeps a control named `__proto__` an ordinary key instead of hitting the inherited setter.
	const data: HtmlFormData = Object.assign(Object.create(null), Object.fromEntries(form.hidden));
	const hidden = new Map(form.hidden);
	const byName = Map.groupBy(named, field => field.name!);
	for (const [name, fields] of byName) {
		const entry = Object.hasOwn(submitted, name) ? submitted[name] : undefined;
		const hiddenValue = hidden.get(name);
		let mismatch: unknown;
		const values = fields.map(field => {
			try {
				const value =
					field.kind === "choice"
						? parseChoiceOrHiddenFallback(field, entry, hiddenValue)
						: parseFormText(field, entry);
				return { field, value, carried: true };
			} catch (error) {
				// Only a field sharing its name may decline the entry; a lone field's mismatch fails the answer.
				if (fields.length === 1) throw error;
				mismatch ??= error;
				const value = field.kind === "choice" ? parseFormChoice(field, undefined) : parseFormText(field, undefined);
				return { field, value, carried: false };
			}
		});
		if (!values.some(({ carried }) => carried)) throw mismatch;
		for (const { value, carried } of values) {
			if (carried && value !== undefined) data[name] = value;
		}
	}
	// A card answers `true` (swiped right) or `false` (left); a skipped card is left out.
	for (const { name } of form.cards) {
		if (!name || !Object.hasOwn(submitted, name)) continue;
		const value = submitted[name];
		if (typeof value !== "boolean") throw new Error(`Form card ${JSON.stringify(name)} must carry true or false`);
		data[name] = value;
	}
	return { data };
}

/**
 * Sends an `ask` tool's HTML form as one RPC `form` dialog; a timeout submits the form's defaults.
 * Fails without sending when the frame exceeds `maxFrameBytes`, the largest frame the negotiated protocol delivers intact.
 */
export async function requestRpcFormDialog(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	maxFrameBytes: number,
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<ExtensionFormDialogResult | undefined> {
	// Protocol v1 shrinks an oversized frame and cuts the HTML, so the host could not answer the controls past the cut.
	const request = { method: "form", html, timeout: dialogOptions?.timeout };
	// A throwaway id measures the frame: Snowflake ids are always 16 characters, so it encodes to the real id's length.
	const bytes = encodedBytes({ type: "extension_ui_request", id: Snowflake.next(), ...request });
	if (bytes > maxFrameBytes) {
		throw new Error(
			`Form is too large for the RPC host (${bytes} bytes, limit ${maxFrameBytes}); use fewer or smaller images, or split the form`,
		);
	}

	const form = parseHtmlForm(html);
	let timedOut = false;
	const opts: ExtensionUIDialogOptions = {
		...dialogOptions,
		onTimeout: () => {
			timedOut = true;
			dialogOptions?.onTimeout?.();
		},
	};
	const result = await requestRpcDialog(pendingRequests, output, opts, undefined, request, response =>
		parseFormDialogResponse(response, form, opts),
	);
	return timedOut ? { data: defaultFormData(form), timedOut: true } : result;
}

export function requestRpcEditor(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	title: string,
	prefill?: string,
	dialogOptions?: ExtensionUIDialogOptions,
	editorOptions?: { promptStyle?: boolean },
): Promise<string | undefined> {
	if (dialogOptions?.signal?.aborted) return Promise.resolve(undefined);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
	let settled = false;

	const cleanup = () => {
		dialogOptions?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	const finish = (value: string | undefined) => {
		if (settled) return;
		settled = true;
		cleanup();
		resolve(value);
	};
	const fail = (error: Error) => {
		if (settled) return;
		settled = true;
		cleanup();
		reject(error);
	};
	const onAbort = () => {
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
		finish(undefined);
	};

	dialogOptions?.signal?.addEventListener("abort", onAbort, { once: true });
	pendingRequests.set(id, {
		resolve: response => {
			if ("cancelled" in response && response.cancelled) {
				finish(undefined);
			} else if ("value" in response) {
				finish(response.value);
			} else {
				finish(undefined);
			}
		},
		reject: fail,
	});
	output({
		type: "extension_ui_request",
		id,
		method: "editor",
		title,
		prefill,
		promptStyle: editorOptions?.promptStyle,
	} as RpcExtensionUIRequest);
	return promise;
}

/** Sends an RPC extension dialog and cancels the remote presentation when its signal aborts. */
export function requestRpcDialog<T>(
	pendingRequests: Map<string, PendingExtensionRequest>,
	output: RpcOutput,
	opts: ExtensionUIDialogOptions | undefined,
	defaultValue: T,
	request: Record<string, unknown>,
	parseResponse: (response: RpcExtensionUIResponse) => T,
): Promise<T> {
	if (opts?.signal?.aborted) return Promise.resolve(defaultValue);

	const id = Snowflake.next() as string;
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	let timeoutId: NodeJS.Timeout | undefined;

	const cleanup = () => {
		clearTimeout(timeoutId);
		opts?.signal?.removeEventListener("abort", onAbort);
		pendingRequests.delete(id);
	};
	// Tells the host to close a dialog omp has already settled, so a late answer
	// cannot look actionable after abort or timeout.
	const cancelHostDialog = () =>
		output({
			type: "extension_ui_request",
			id: Snowflake.next() as string,
			method: "cancel",
			targetId: id,
		} as RpcExtensionUIRequest);
	const onAbort = () => {
		cleanup();
		cancelHostDialog();
		resolve(defaultValue);
	};
	opts?.signal?.addEventListener("abort", onAbort, { once: true });

	if (opts?.timeout !== undefined) {
		timeoutId = setTimeout(() => {
			cleanup();
			cancelHostDialog();
			opts.onTimeout?.();
			resolve(defaultValue);
		}, opts.timeout);
	}

	pendingRequests.set(id, {
		resolve: response => {
			cleanup();
			try {
				resolve(parseResponse(response));
			} catch (err) {
				reject(err);
			}
		},
		reject: error => {
			cleanup();
			reject(error);
		},
	});
	output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
	return promise;
}
/**
 * Applies a queue-mode RPC command to the calling session only. Owns the
 * `persist: false` contract (#11555) in one place so no dispatcher arm can
 * silently restore machine-global writes.
 */
export function applyRpcQueueModeCommand(session: AgentSession, command: RpcQueueModeCommand): void {
	switch (command.type) {
		case "set_steering_mode":
			session.setSteeringMode(command.mode, false);
			break;
		case "set_follow_up_mode":
			session.setFollowUpMode(command.mode, false);
			break;
		case "set_interrupt_mode":
			session.setInterruptMode(command.mode, false);
			break;
	}
}

/**
 * Report a store failure as an error `notice` frame and a session move as a
 * warning one (each with a stderr mirror) — issue #11493. Frames go straight
 * through the mode's `output` rather than `session.emitNotice`: dispose clears
 * the session's event listeners before it closes the store (agent-session.ts
 * `#doDispose`), so a failure latched during `close()` would have no subscriber
 * left to forward it and the client would see a nonzero exit with no notice at
 * all. `onFailure` records the failure for the mode's own teardown
 * attribution: a failure still latched at dispose is what makes
 * `session.dispose()` reject.
 */
export function registerRpcPersistenceSurface(
	session: Pick<AgentSession, "sessionManager">,
	output: (frame: object) => void,
	onFailure?: (error: Error) => void,
): () => void {
	const unsubscribeFailures = session.sessionManager.onPersistenceError(error => {
		onFailure?.(error);
		const message = formatPersistenceFailure(error.message);
		output({ type: "notice", level: "error", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	const unsubscribeNotices = session.sessionManager.onPersistenceNotice(notice => {
		const message = formatPersistenceNotice(notice);
		output({ type: "notice", level: "warning", message, source: "session-persistence" });
		process.stderr.write(`${message}\n`);
	});
	return () => {
		unsubscribeFailures();
		unsubscribeNotices();
	};
}

/** Hard ceiling, after stdin closes in `--exit-with-parent` mode, before the process exits whatever teardown is doing. */
export const RPC_INPUT_CLOSED_TEARDOWN_MS = 10_000;

/** Startup options for {@link runRpcMode}. */
export interface RpcModeOptions {
	/** `--mode rpc-ui`: route tool UI (e.g. ask) over the protocol, independently of headless extensions. */
	setToolUIContext?: (uiContext: ExtensionUIContext, hasUI: boolean) => void;
	/** `--no-ui`: extensions run with `hasUI=false` and no UI frames; tool UI and host-issued login are unaffected. */
	headless?: boolean;
	subagentEventBus?: EventBus;
	input?: ReadableStream<Uint8Array>;
	/**
	 * `--exit-with-parent`: a closed stdin means the host is gone, so abort the turn, stop owned work and
	 * exit within {@link RPC_INPUT_CLOSED_TEARDOWN_MS} instead of draining accepted work (the default, which
	 * scripted `echo prompt | npi --mode rpc` use relies on).
	 */
	exitOnInputClosed?: boolean;
	/** `--model` selector the process launched with (absent with `--provider`); a role selector seeds `activeRole`. */
	launchModel?: string;
	/** Builds `live_start` sessions; defaults to the real {@link LiveSessionController}. */
	createLiveSession?: RpcLiveSessionFactory;
	/** Builds NeoPi-engine sessions; defaults to the real `/neolive` controller. */
	createNeoLiveSession?: RpcNeoLiveSessionFactory;
	/** Builds the native speech controller; tests may substitute the capture boundary. */
	createDictationController?: RpcDictationControllerFactory;
	/** The session's MCP manager, so `/mcp` builtins resolve and reconnect live servers. */
	mcpManager?: MCPManager;
}

/** Shared command switch for stdio and the control socket. */
export interface RpcCommandHandlerContext {
	session: AgentSession;
	output: RpcOutput;
	success: <T extends RpcCommand["type"]>(id: string | undefined, command: T, data?: object | null) => RpcResponse;
	error: (id: string | undefined, command: string, message: string, code?: string) => RpcResponse;
	promptResults: RpcPromptResults;
	ownPrompt: (ticket: RpcPromptTicket) => string;
	reservePromptEntryId: (message: string) => string | undefined;
	executeCustomPromptCommand: (message: string) => Promise<string | null>;
	emitAvailableCommandsUpdate: () => Promise<void>;
	reloadPluginState: () => Promise<void>;
	getAvailableCommands: () => Promise<unknown>;
	/** Set by a control connection so the user entry is attributed. Absent on stdio. */
	origin?: MessageOrigin;
	onPromptError: (id: string | undefined, command: string) => (promptError: Error) => void;
	extensionUserMessageTracker: RpcExtensionUserMessageTracker;
	trackBackground: (task: () => Promise<void>) => void;
	subagentRegistry: RpcSubagentBus | undefined;
	planMode: RpcPlanModeController;
	setPlanMode?: (enabled: boolean) => Promise<void>;
	settleWatcher: RpcSessionSettleWatcher;
	rpcRoles: RpcRoles;
	sessionEvents: RpcSessionEventForwarder;
	hostToolBridge: RpcHostToolBridge;
	hostUriBridge: RpcHostUriBridge;
	toolApprovalBridge: RpcToolApprovalBridge;
	pendingExtensionRequests: Map<string, PendingExtensionRequest>;
	createUiContext: (pending: Map<string, PendingExtensionRequest>, output: RpcOutput) => ExtensionUIContext;
	/** Enables typed Ask for this RPC peer, without changing other UI peers. */
	setAskDialogEnabled?: (enabled: boolean) => void;
	/** Enables typed Form for this RPC peer, independently of Ask. */
	setFormDialogEnabled?: (enabled: boolean) => void;
	inputGate?: RpcUserInputGate;
	isShutdownRequested?: () => boolean;
	/** Goal mode over RPC; absent on transports without goal support (control sockets). */
	goalController?: RpcGoalController;
	/** Probe for a scheduled or held goal turn, feeding `get_state.isSettled`. */
	goalTurnScheduled?: () => boolean;
	/** Side questions (`/btw`) over RPC. */
	btw?: RpcBtwController;
	/** GPT live voice over RPC. */
	liveBridge?: RpcLiveControl;
	dictationBridge?: RpcDictationControl;
	stopDictationForSessionChange?: () => Promise<void>;
	sessionChangesInProgress?: () => boolean;
	mcpManager?: MCPManager;
	builtinCommandAborts?: Set<AbortController>;
	/** Response size cap used to fit restored queue payloads into one frame. */
	maxResponseBytes?: () => number;
}

// Handle a single command
export function createRpcCommandHandler(ctx: RpcCommandHandlerContext): (command: RpcCommand) => Promise<RpcResponse> {
	const {
		session,
		output,
		success,
		error,
		promptResults,
		ownPrompt,
		reservePromptEntryId,
		executeCustomPromptCommand,
		emitAvailableCommandsUpdate,
		reloadPluginState,
		getAvailableCommands,
		onPromptError,
		extensionUserMessageTracker,
		trackBackground,
		subagentRegistry,
		planMode,
		settleWatcher,
		rpcRoles,
		sessionEvents,
		hostToolBridge,
		hostUriBridge,
		toolApprovalBridge,
		pendingExtensionRequests,
		createUiContext,
		goalController,
		goalTurnScheduled,
		btw,
	} = ctx;
	const modelsCommands = new RpcModelsCommands({
		session,
		output,
		pending: pendingExtensionRequests,
		input: (title, placeholder, secret, loginId, signal) =>
			requestRpcDialog(
				pendingExtensionRequests,
				frame => output({ ...frame, loginId }),
				{ signal, timeout: 600_000 },
				undefined,
				{ method: "input", title, placeholder, secret, loginId, timeout: 600_000 },
				response => parseValueDialogResponse(response, undefined),
			),
		confirm: (title, message, loginId, signal) =>
			requestRpcConfirm(pendingExtensionRequests, frame => output({ ...frame, loginId }), title, message, {
				signal,
				timeout: 600_000,
			}),
	});
	// Without a frame encoder (control sockets) no response-size cap applies.
	const maxResponseBytes = (): number => ctx.maxResponseBytes?.() ?? Number.MAX_SAFE_INTEGER;
	const wordPredictor = new RpcWordPredictor();
	const inputGate = ctx.inputGate ?? new RpcUserInputGate();
	const modelPicker = new RpcModelPicker(session);
	const builtinCommandAborts = ctx.builtinCommandAborts ?? new Set<AbortController>();
	const abortBuiltinCommands = (reason: string): void => {
		for (const controller of builtinCommandAborts) controller.abort(reason);
		builtinCommandAborts.clear();
	};
	// A pre-clear hook or queued admission can finish *during* reset (e.g. while session_clear
	// extensions run). Wait for its outcome before admitting that frame or discarding it.
	let clearingContext: Promise<void> | undefined;
	const isCurrentInput = async (command: RpcCommand): Promise<boolean> => {
		if (clearingContext) await clearingContext;
		return inputGate.isCurrent(command);
	};
	type OrderedUserInput = Extract<RpcCommand, { type: "prompt" | "steer" | "follow_up" | "abort_and_prompt" }>;
	type OrderedInputOutcome =
		| { kind: "local" }
		| { kind: "cancelled" }
		| { kind: "builtin-agent" }
		| { kind: "needs-tui"; name: string }
		| { kind: "admitted"; userEntryId?: string };
	const dispatchOrderedUserInput = (
		command: OrderedUserInput,
		ticket: RpcPromptTicket | undefined,
	): Promise<OrderedInputOutcome> =>
		inputGate.enqueue(async () => {
			const sessionId = session.sessionId;
			const origin = ctx.origin;
			const isCurrent = async () =>
				(await isCurrentInput(command)) && !ctx.isShutdownRequested?.() && session.sessionId === sessionId;
			if (!(await isCurrent())) return { kind: "cancelled" };
			let text = command.message;
			let images = command.images;
			const runner = session.extensionRunner;
			if (runner?.hasHandlers("input")) {
				const result = await runner.emitInput(text, images, "rpc");
				if (!(await isCurrent())) return { kind: "cancelled" };
				if (result.handled) return { kind: "local" };
				if (result.text !== undefined) text = result.text;
				if (result.images !== undefined) images = result.images;
			}
			if (!(await isCurrent())) return { kind: "cancelled" };
			if (!text.trim() && !images?.length) return { kind: "local" };
			if (command.type === "steer" || command.type === "follow_up") {
				const userEntryId = session.sessionManager.reserveEntryId();
				try {
					if (command.type === "steer") await session.steer(text, images, { entryId: userEntryId, origin });
					else await session.followUp(text, images, { entryId: userEntryId, origin });
				} catch (cause) {
					session.sessionManager.releaseEntryId(userEntryId);
					throw cause;
				}
				return { kind: "admitted", userEntryId };
			}
			if (!ticket) return { kind: "cancelled" };
			if (command.type === "prompt") {
				const skillResult = await dispatchRpcSkillPrompt({
					ticket,
					session,
					message: text,
					streamingBehavior: command.streamingBehavior,
					reserveEntryId: () => session.sessionManager.reserveEntryId(),
					releaseEntryId: entryId => session.sessionManager.releaseEntryId(entryId),
					results: promptResults,
					onError: onPromptError(command.id, "prompt"),
					extensionUserMessageTracker,
					ownPrompt,
					images,
					isCurrent,
				});
				if (skillResult === "cancelled") return { kind: "cancelled" };
				if (skillResult) return { kind: "admitted", userEntryId: skillResult.userEntryId };
				const builtinAbort = new AbortController();
				builtinCommandAborts.add(builtinAbort);
				let backgroundedBuiltin = false;
				const releaseSettle = settleWatcher.hold();
				try {
					const builtinResult = await runAsControlCommand(controlActorForOrigin(origin), () =>
						executeAcpBuiltinSlashCommand(text, {
							session,
							sessionManager: session.sessionManager,
							settings: session.settings,
							cwd: session.sessionManager.getCwd(),
							output: text => output({ type: "command_output", text }),
							refreshCommands: emitAvailableCommandsUpdate,
							reloadPlugins: reloadPluginState,
							mcpManager: ctx.mcpManager,
							reconnectMcpServer: ctx.mcpManager
								? async (name, selected) => {
										const manager = ctx.mcpManager!;
										const state = await reconnectMcpManagerServer(manager, name, selected);
										if (state) await session.refreshMCPTools(manager.getTools());
										return state;
									}
								: undefined,
							signal: builtinAbort.signal,
							setPlanMode: ctx.setPlanMode,
							runCommandInBackground: task => {
								backgroundedBuiltin = true;
								trackBackground(() => task().finally(() => builtinCommandAborts.delete(builtinAbort)));
							},
							notifyTitleChanged: async () => {
								output({
									type: "session_info_update",
									title: session.sessionName,
									sessionId: session.sessionId,
								});
							},
							notifyConfigChanged: async () => {
								output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel });
							},
						}),
					);
					if (!(await isCurrent())) return { kind: "cancelled" };
					if (builtinResult !== false) {
						if (!("prompt" in builtinResult)) {
							if (builtinResult.agentInvoked === true) {
								void session.waitForIdle().then(
									() => promptResults.settle(ticket),
									(cause: unknown) =>
										promptResults.fail(ticket, cause instanceof Error ? cause.message : String(cause)),
								);
								return { kind: "builtin-agent" };
							}
							return { kind: "local" };
						}
						text = builtinResult.prompt;
					} else {
						// A builtin that needs the terminal UI is refused here, never sent to the model as chat. An
						// extension or custom command of the same name runs instead, as it does in the TUI.
						const tuiOnly = lookupTuiOnlyBuiltin(text);
						if (
							tuiOnly &&
							!session.isExtensionCommand(text) &&
							!session.customCommands.some(loaded => loaded.command.name === tuiOnly.name)
						) {
							return { kind: "needs-tui", name: tuiOnly.name };
						}
					}
				} finally {
					if (!backgroundedBuiltin) builtinCommandAborts.delete(builtinAbort);
					releaseSettle();
				}
			}
			const customCommandResult = await executeCustomPromptCommand(text);
			if (!(await isCurrent())) return { kind: "cancelled" };
			if (customCommandResult === "") return { kind: "local" };
			const userEntryId = reservePromptEntryId(text);
			if (userEntryId) promptResults.bindEntry(ticket, userEntryId);
			const runOwner = ownPrompt(ticket);
			await watchAndReportPromptResult({
				ticket,
				startPrompt: onPromptAdmitted =>
					session.prompt(text, {
						images,
						...(command.type === "prompt" ? { streamingBehavior: command.streamingBehavior } : {}),
						entryId: userEntryId,
						runOwner,
						origin,
						customCommandResult: customCommandResult ?? undefined,
						onPromptAdmitted,
						onPromptQueued: queued => promptResults.queued(ticket, queued),
						throwOnDrop: true,
					}),
				results: promptResults,
				onError: onPromptError(command.id, command.type),
				releaseReservation: () => session.sessionManager.releaseEntryId(userEntryId),
				extensionUserMessageTracker,
			});
			return { kind: "admitted", userEntryId };
		});
	return async (command: RpcCommand): Promise<RpcResponse> => {
		const id = command.id;
		if (!ctx.inputGate) inputGate.accept(command);
		if (modelsCommands.accepts(command)) return modelsCommands.handle(command);

		switch (command.type) {
			case "negotiate_protocol": {
				if (command.protocolVersion !== 2)
					return error(id, "negotiate_protocol", `Unsupported RPC protocol version: ${command.protocolVersion}`);
				return success(id, "negotiate_protocol", { protocolVersion: 2 });
			}

			// =================================================================
			// Prompting
			// =================================================================

			case "prompt": {
				// Taken before any dispatch so a builtin that schedules a turn (e.g. `/retry`)
				// cannot start its run ahead of the prompt's event-stream position.
				const ticket = promptResults.begin(id);
				try {
					const outcome = await dispatchOrderedUserInput(command, ticket);
					if (outcome.kind === "local") {
						promptResults.discard(ticket);
						return success(id, "prompt", { agentInvoked: false });
					}
					if (outcome.kind === "builtin-agent") return success(id, "prompt", { agentInvoked: true });
					if (outcome.kind === "needs-tui") {
						promptResults.discard(ticket);
						return error(id, "prompt", `/${outcome.name} needs the terminal UI`, "command_requires_tui");
					}
					if (outcome.kind === "cancelled") {
						promptResults.dropped(ticket);
						return success(id, "prompt");
					}
					return success(
						id,
						"prompt",
						outcome.userEntryId === undefined ? undefined : { userEntryId: outcome.userEntryId },
					);
				} catch (promptSetupError) {
					// Rejected before acceptance: the error response is the only answer.
					promptResults.discard(ticket);
					throw promptSetupError;
				}
			}

			case "steer":
			case "follow_up": {
				const outcome = await dispatchOrderedUserInput(command, undefined);
				return success(
					id,
					command.type,
					outcome.kind === "admitted" && outcome.userEntryId !== undefined
						? { userEntryId: outcome.userEntryId }
						: undefined,
				);
			}

			case "remove_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "remove_queued_message", "message must be a string");
				}
				if (command.queue !== "steering" && command.queue !== "followUp") {
					return error(id, "remove_queued_message", 'queue must be "steering" or "followUp"');
				}
				return fitRemoveQueuedMessageResponse(
					id,
					promptResults.withdraw(() => session.takeQueuedMessage(command.message, command.queue)),
					maxResponseBytes(),
				);
			}

			case "promote_queued_message": {
				if (typeof command.message !== "string") {
					return error(id, "promote_queued_message", "message must be a string");
				}
				return success(id, "promote_queued_message", { promoted: session.promoteQueuedMessage(command.message) });
			}

			case "abort": {
				goalController?.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				return success(id, "abort");
			}

			case "abort_and_restore_queue": {
				// Mirrors the TUI Esc restore: withdraw queued user input (including input the run
				// dequeued but never recorded) before aborting, so neither the aborted turn nor
				// abort()'s stranded-queue drain can run it.
				const restored = promptResults.withdraw(() => session.clearQueue({ forInterrupt: true }));
				goalController?.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({
					reason: USER_INTERRUPT_LABEL,
					detachTools: restored.steering.length + restored.followUp.length > 0,
				});
				return fitAbortAndRestoreQueueResponse(id, restored, maxResponseBytes());
			}

			case "abort_and_deliver_queue": {
				// The TUI's empty Enter. Ordered behind earlier input, so a message sent just
				// before is queued by the time this runs and is the one the continuation takes.
				const aborted = await inputGate.enqueue(async () => {
					if (!(await isCurrentInput(command)) || !session.isStreaming || !session.hasInterruptibleInput) {
						return false;
					}
					await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true, detachTools: true });
					return true;
				});
				return success(id, "abort_and_deliver_queue", { aborted });
			}

			case "resume": {
				// The TUI's `.`/`c`, ordered behind earlier input like abort_and_deliver_queue.
				// Answer once the continuation is under way; a failure after that is a late error.
				await inputGate.enqueue(async () => {
					if (!(await isCurrentInput(command)) || ctx.isShutdownRequested?.()) return;
					const admitted = Promise.withResolvers<void>();
					const resuming = session.resume({ onAdmitted: admitted.resolve });
					await Promise.race([resuming, admitted.promise]);
					resuming.catch(onPromptError(id, "resume"));
				});
				return success(id, "resume");
			}

			case "abort_and_prompt": {
				goalController?.stopForHostAbort();
				abortBuiltinCommands("RPC command aborted by host");
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				const ticket = promptResults.begin(id);
				void dispatchOrderedUserInput(command, ticket).then(
					outcome => {
						if (outcome.kind === "cancelled") promptResults.dropped(ticket);
						else if (outcome.kind === "local") promptResults.completeLocal(ticket);
					},
					(cause: unknown) => {
						// Already acknowledged: owe the late same-id error and a failed prompt_result.
						const promptError = cause instanceof Error ? cause : new Error(String(cause));
						onPromptError(id, "abort_and_prompt")(promptError);
						promptResults.fail(ticket, promptError.message);
					},
				);
				return success(id, "abort_and_prompt");
			}

			case "clear_context": {
				if (session.isCompacting) {
					session.abortCompaction();
					while (session.isCompacting) await Bun.sleep(10);
				}
				const clear = Promise.withResolvers<void>();
				clearingContext = clear.promise;
				try {
					const result = await session.resetSessionContext();
					if (!result) {
						return error(id, "clear_context", new SessionBusyError("clear the context").message, "session_busy");
					}
					inputGate.commitSessionChange(command);
					// Clearing can close a paused run without an agent_end for its prompts or settle subscribers.
					promptResults.abortOpen();
					void settleWatcher.check();
					return success(id, "clear_context", { droppedCount: result.droppedCount });
				} finally {
					clearingContext = undefined;
					clear.resolve();
				}
			}

			case "new_session":
			case "switch_session":
			case "branch":
			case "fork": {
				// Fast refusal before the goal controller voids a waiting continuation;
				// fork() repeats the check after each of its own awaits.
				if (command.type === "fork" && session.isBusyForSnapshot) {
					return error(id, "fork", new SessionBusyError("fork the session").message, "session_busy");
				}
				const requestedModel =
					command.type === "switch_session" ? await resolveRequestedRpcModel(session, command) : undefined;
				const change: RpcSessionChangeCommand =
					command.type === "switch_session"
						? { ...command, sessionPath: await resolveRpcSessionPath(session.sessionManager, command) }
						: command;
				if (command.type === "new_session" && command.sessionId !== undefined) {
					await session.sessionManager.assertSessionIdAvailable(command.sessionId);
				}
				// Validation first: a refused change must not cancel the running side question.
				await ctx.stopDictationForSessionChange?.();
				await btw?.close();
				await goalController?.beginSessionChange();
				using runEnd = watchRunEnd(session);
				let result: RpcSessionChangeResult | undefined;
				try {
					result = await handleRpcSessionChange(session, change, subagentRegistry, requestedModel);
				} catch (err) {
					// fork() refuses when work started while its transition awaited.
					if (err instanceof SessionBusyError) return error(id, command.type, err.message, "session_busy");
					const code = sessionLeaseErrorCode(err);
					if (!code) throw err;
					return error(id, command.type, err instanceof Error ? err.message : String(err), code);
				} finally {
					// Branch and fork switch files in-process without detaching a run (fork requires idle). A change that
					// throws detached the run if it ended the run that was open when it began (a switch that fails after
					// it cancelled the session's jobs closes that run without an agent_end, even when a session_switch
					// hook has started another turn since), or if no turn streams any more. A refusal (vibe mode, for
					// example) throws before the change stops the turn, so the turn's agent_end still comes.
					const detaches = command.type !== "branch" && command.type !== "fork";
					await goalController?.endSessionChange({
						detachedRun: detaches && (result ? !result.data.cancelled : runEnd.ended || !session.isStreaming),
					});
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController?.settled();
				}
				if (!result.data.cancelled) {
					inputGate.commitSessionChange(command);
					// `branch` leaves a live run streaming to its normal yield; new/switch detach it.
					if (command.type !== "branch" && command.type !== "fork") promptResults.abortOpen();
					// The detached run publishes no agent_end to settle on.
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
					await planMode.settled();
				}
				return success(id, result.type, result.data);
			}

			case "navigate_tree":
			case "resume_tree": {
				try {
					if (command.type === "resume_tree") {
						return success(id, command.type, resumeRpcTree(session, command));
					}
					let lifecycleStarted = false;
					let result: RpcNavigateTreeResult;
					try {
						result = await navigateRpcTree(session, command, async () => {
							// Native admission and target validation precede host lifecycle effects.
							lifecycleStarted = true;
							await goalController?.beginSessionChange();
							await btw?.close();
						});
					} finally {
						if (lifecycleStarted) {
							// Restore held same-session goals on cancellation/refusal as well as success.
							await goalController?.endSessionChange();
							await goalController?.settled();
						}
					}
					if (result.outcome === "navigated") {
						inputGate.commitSessionChange(command);
					}
					return success(id, command.type, result);
				} catch (err) {
					if (!(err instanceof TreeNavigationError)) throw err;
					return error(id, command.type, err.message, err.code);
				}
			}

			case "abort_branch_summary": {
				session.abortBranchSummary();
				return success(id, "abort_branch_summary");
			}

			case "set_label": {
				if (typeof command.entryId !== "string") return error(id, "set_label", "entryId must be a string");
				if (command.label !== undefined && typeof command.label !== "string") {
					return error(id, "set_label", "label must be a string");
				}
				session.sessionManager.appendLabelChange(command.entryId, command.label);
				return success(id, "set_label");
			}

			case "open_session": {
				const requestedModel = await resolveRequestedRpcModel(session, command);
				// Validation first, as for the other session changes.
				const target = await findRpcOpenSessionTarget(session, command);
				await ctx.stopDictationForSessionChange?.();
				const fileBeforeOpen = session.sessionFile;
				await btw?.close();
				await goalController?.beginSessionChange();
				let result: RpcOpenSessionResult | undefined;
				try {
					result = await openRpcSession(session, target, subagentRegistry, requestedModel);
				} catch (err) {
					const code = sessionLeaseErrorCode(err);
					if (!code) throw err;
					return error(id, command.type, err instanceof Error ? err.message : String(err), code);
				} finally {
					// Opening the session that is already open leaves a live run going (see below).
					await goalController?.endSessionChange({ detachedRun: session.sessionFile !== fileBeforeOpen });
					// Respond only once this change's reattach (and any queued ahead of it) has run.
					await goalController?.settled();
				}
				if (!result.cancelled) {
					inputGate.commitSessionChange(command);
					// Opening the session that is already open switches nothing and leaves a live run
					// going. Any real open (switch or new) changes the file, even when an aliased path
					// reopens a transcript with the same id.
					if (session.sessionFile !== fileBeforeOpen) promptResults.abortOpen();
					void settleWatcher.check();
					await emitAvailableCommandsUpdate();
					await planMode.settled();
				}
				return success(id, "open_session", result);
			}

			// =================================================================
			// State
			// =================================================================

			case "get_state": {
				// A goal exit triggered by the last turn restores tools asynchronously; report after it.
				await goalController?.settled();
				const state = buildRpcSessionState(session, {
					activeRole: rpcRoles.activeRole(),
					// A scheduled goal continuation will start a turn: not settled.
					scheduledTurn: goalTurnScheduled,
					includeDump: command.includeDump !== false,
				});
				return success(id, "get_state", state);
			}

			case "set_fast_mode": {
				const supported = session.setFastMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_fast_mode", "Fast mode is unavailable for the current model.");
				}
				return success(id, "set_fast_mode", {
					enabled: session.isFastModeEnabled(),
					active: session.isFastModeActive(),
				});
			}

			case "set_slow_mode": {
				// A truthy non-boolean must not flip a persisted global setting.
				if (typeof command.enabled !== "boolean") {
					return error(id, "set_slow_mode", "set_slow_mode requires boolean enabled");
				}
				const supported = session.setSlowMode(command.enabled);
				if (command.enabled && !supported) {
					return error(id, "set_slow_mode", "Slow mode is unavailable for the current model.");
				}
				return success(id, "set_slow_mode", { enabled: session.isSlowModeEnabled() });
			}

			case "goal": {
				if (!goalController) return error(id, command.type, "Goals are unavailable on this transport");
				try {
					return success(id, "goal", await goalController?.handle(command));
				} catch (goalError) {
					return error(id, "goal", goalError instanceof Error ? goalError.message : String(goalError));
				}
			}

			case "set_ask_dialog": {
				if (!ctx.setAskDialogEnabled) {
					return error(id, "set_ask_dialog", "Ask-dialog negotiation is unavailable on this transport");
				}
				const enabled = command.enabled === true;
				ctx.setAskDialogEnabled(enabled);
				return success(id, "set_ask_dialog", { enabled });
			}

			case "set_form_dialog": {
				if (!ctx.setFormDialogEnabled) {
					return error(id, "set_form_dialog", "Form-dialog negotiation is unavailable on this transport");
				}
				const enabled = command.enabled === true;
				ctx.setFormDialogEnabled(enabled);
				return success(id, "set_form_dialog", { enabled });
			}

			case "set_mode": {
				try {
					return success(id, "set_mode", await planMode.setMode(command.mode, command.planFilePath));
				} catch (err) {
					if (!(err instanceof RpcSetModeError)) throw err;
					return error(id, "set_mode", err.message, err.code);
				}
			}

			case "set_chat_mode": {
				const outcome = await setRpcChatMode(session, command);
				if (!outcome.ok) return error(id, "set_chat_mode", outcome.message, outcome.code);
				return success(id, "set_chat_mode", outcome.state);
			}

			case "get_command_completions": {
				if (typeof command.command !== "string" || typeof command.prefix !== "string") {
					return error(id, command.type, "`command` and `prefix` must be strings.");
				}
				const items = await getBuiltinCommandCompletions(command.command.replace(/^\//, ""), command.prefix, {
					settings: session.settings,
					session,
				});
				return success(id, command.type, { items });
			}

			case "get_usage": {
				try {
					const usage = await getRpcUsage(
						{
							authStorage: session.modelRegistry.authStorage,
							fetchUsageReports: () => session.fetchUsageReports(),
						},
						command,
					);
					return success(id, "get_usage", usage);
				} catch (err: unknown) {
					if (err instanceof RpcUsageUnavailableError) return error(id, "get_usage", err.message, err.code);
					throw err;
				}
			}

			case "get_available_commands": {
				return success(id, "get_available_commands", { commands: await getAvailableCommands() });
			}

			case "get_entries": {
				try {
					return success(
						id,
						"get_entries",
						selectRpcEntries(
							session.sessionManager.getEntries(),
							session.sessionManager.getLeafId(),
							command.since,
						),
					);
				} catch (err) {
					return error(id, "get_entries", err instanceof Error ? err.message : String(err), "unknown_since");
				}
			}

			case "snapshot_session_journal": {
				if (session.isSessionTransitioning)
					return error(
						id,
						"snapshot_session_journal",
						"Native session transition is still applying",
						"session_busy",
					);
				return success(id, "snapshot_session_journal", sessionEvents.snapshotJournal(session));
			}

			case "get_entries_page": {
				if (session.isSessionTransitioning)
					return error(id, "get_entries_page", "Native session transition is still applying", "session_busy");
				try {
					return success(id, "get_entries_page", readLiveJournalPage(session.sessionManager, command));
				} catch (err) {
					return error(
						id,
						"get_entries_page",
						err instanceof Error ? err.message : String(err),
						err instanceof RpcJournalError ? err.code : "session_unavailable",
					);
				}
			}

			case "get_tree": {
				return success(id, "get_tree", {
					tree: session.sessionManager.getTree(),
					leafId: session.sessionManager.getLeafId(),
				});
			}

			case "set_todos": {
				session.commitTodoPhases(command.phases);
				const phases = session.getTodoPhases();
				return success(id, "set_todos", { todoPhases: phases });
			}

			case "set_approval_handler": {
				if (!isRpcApprovalHandler(command.handler)) {
					return error(
						id,
						"set_approval_handler",
						`handler must be "host" or "ui", got ${JSON.stringify(command.handler)}`,
					);
				}
				return success(id, "set_approval_handler", { handler: toolApprovalBridge.setHandler(command.handler) });
			}

			case "set_host_tools": {
				const tools = normalizeHostToolDefinitions(command.tools);
				await hostToolBridge.refreshTools(tools, rpcTools => session.refreshRpcHostTools(rpcTools, hostToolBridge));
				return success(id, "set_host_tools", { toolNames: tools.map(tool => tool.name) });
			}

			case "live_start":
			case "live_connect":
			case "neolive_start":
			case "neolive_connect": {
				const liveBridge = ctx.liveBridge;
				if (!liveBridge) return error(id, command.type, "Live voice is unavailable on this transport");
				const connects = command.type === "live_connect" || command.type === "neolive_connect";
				const sdpOffer = connects ? command.sdpOffer : undefined;
				const { engine, instructions }: RpcLiveStartOptions =
					command.type === "neolive_start" || command.type === "neolive_connect" ? { engine: "neolive" } : command;
				if (engine !== undefined && !LIVE_ENGINES.includes(engine))
					return error(id, command.type, `Unknown live engine; expected one of: ${LIVE_ENGINES.join(", ")}`);
				if (connects && (typeof sdpOffer !== "string" || !sdpOffer.trim()))
					return error(id, command.type, `${command.type} requires a non-empty sdpOffer`);
				if (ctx.dictationBridge?.active) return error(id, command.type, "End dictation before starting live voice");
				if (ctx.sessionChangesInProgress?.() || ctx.isShutdownRequested?.())
					return error(id, command.type, "Session is changing or shutting down");
				try {
					return success(
						id,
						command.type,
						await liveBridge.start({ engine, voice: command.voice, instructions, sdpOffer }),
					);
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "live_stop": {
				await ctx.liveBridge?.stop();
				return success(id, "live_stop");
			}

			case "neolive_stop": {
				if (ctx.liveBridge?.engine === "neolive") await ctx.liveBridge.stop();
				return success(id, "neolive_stop");
			}

			case "live_mute":
			case "neolive_mute": {
				const liveBridge = ctx.liveBridge;
				if (!liveBridge) return error(id, command.type, "Live voice is unavailable on this transport");
				if (command.type === "neolive_mute" && liveBridge.engine !== "neolive")
					return error(id, command.type, "No NeoPi live session is active");
				try {
					return success(id, command.type, liveBridge.setMuted(command.muted));
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "dictation_start": {
				if (!ctx.dictationBridge) return error(id, command.type, "Dictation is unavailable on this transport");
				if (ctx.liveBridge?.active) return error(id, command.type, "End live voice before starting dictation");
				if (ctx.sessionChangesInProgress?.() || ctx.isShutdownRequested?.())
					return error(id, command.type, "Session is changing or shutting down");
				if (!cfgSttEnabled.get(session.settings))
					return error(id, command.type, "Speech-to-text is disabled. Enable it in settings: stt.enabled");
				await ctx.dictationBridge.start(command.captureId);
				return success(id, command.type);
			}
			case "dictation_stop":
				if (!ctx.dictationBridge) return error(id, command.type, "Dictation is unavailable on this transport");
				return success(id, command.type, await ctx.dictationBridge.stop());

			case "set_host_uri_schemes": {
				try {
					const schemes = hostUriBridge.setSchemes(command.schemes);
					return success(id, "set_host_uri_schemes", { schemes });
				} catch (err) {
					return error(id, "set_host_uri_schemes", err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_subscription": {
				if (!subagentRegistry) {
					return error(id, "set_subagent_subscription", "Subagent event bus is unavailable");
				}
				if (!isSubagentSubscriptionLevel(command.level)) {
					return error(
						id,
						"set_subagent_subscription",
						`Invalid subagent subscription level: ${String(command.level)}`,
					);
				}
				subagentRegistry.setSubscriptionLevel(command.level);
				return success(id, "set_subagent_subscription", { level: subagentRegistry.getSubscriptionLevel() });
			}

			case "set_event_filter": {
				const events = command.events;
				if (
					events !== null &&
					(!Array.isArray(events) || !events.every(event => typeof event === "string" && event.length > 0))
				) {
					return error(id, "set_event_filter", "events must be null or an array of non-empty event type strings");
				}
				const messageUpdates = command.messageUpdates === undefined ? "full" : command.messageUpdates;
				if (messageUpdates !== "full" && messageUpdates !== "delta") {
					return error(id, "set_event_filter", 'messageUpdates must be "full" or "delta"');
				}
				return success(id, "set_event_filter", {
					events: sessionEvents.setFilter(events, messageUpdates),
					messageUpdates,
				});
			}

			case "get_subagents": {
				if (!subagentRegistry) {
					return error(id, "get_subagents", "Subagent event bus is unavailable");
				}
				return success(id, "get_subagents", { subagents: subagentRegistry.getSubagents() });
			}

			case "get_subagent_history": {
				if (command.includeAdvisors !== undefined && typeof command.includeAdvisors !== "boolean") {
					return error(id, command.type, "`includeAdvisors` must be a boolean.");
				}
				try {
					return success(
						id,
						command.type,
						await listRpcSubagentHistory(session, subagentRegistry, { includeAdvisors: command.includeAdvisors }),
					);
				} catch (err) {
					return error(id, command.type, err instanceof Error ? err.message : String(err));
				}
			}

			case "set_subagent_thinking_level": {
				if (!subagentRegistry) {
					return error(id, command.type, "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, command.type, "`subagentId` must be a non-empty string.");
				}
				const failure = await handleRpcSetSubagentThinkingLevel(
					subagentRegistry,
					command.subagentId,
					command.level,
				);
				return failure ? error(id, command.type, failure) : success(id, command.type);
			}

			case "set_subagent_priority_tier":
			case "set_subagent_fast": {
				if (!subagentRegistry) {
					return error(id, command.type, "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, command.type, "`subagentId` must be a non-empty string.");
				}
				if (command.type === "set_subagent_fast") {
					if (typeof command.enabled !== "boolean") {
						return error(id, command.type, "`enabled` must be a boolean.");
					}
				} else if (command.tier !== "fast" && command.tier !== "ultra" && command.tier !== "off") {
					return error(id, command.type, "`tier` must be fast, ultra, or off.");
				}
				const owned = resolveOwnedLiveSubagent(subagentRegistry, command.subagentId);
				if (!owned) return error(id, command.type, `Subagent not running: ${command.subagentId}`);
				if (command.type === "set_subagent_priority_tier") {
					try {
						await runSubagentFastCommand(owned.session, command.tier === "fast" ? "on" : command.tier);
					} catch (err) {
						return error(id, command.type, err instanceof Error ? err.message : String(err));
					}
					return success(id, command.type);
				}
				if (!(await setSubagentFast(owned.session, command.enabled))) {
					return error(id, command.type, "Fast mode is unavailable for the subagent's current model.");
				}
				return success(id, command.type, {
					enabled: owned.session.isFastModeEnabled(),
					active: owned.session.isFastModeActive(),
				});
			}

			case "get_jobs": {
				if (command.recentLimit !== undefined && !Number.isFinite(command.recentLimit)) {
					return error(id, command.type, "`recentLimit` must be a finite number.");
				}
				return success(id, command.type, listRpcJobs(session, command.recentLimit));
			}

			case "get_job_output": {
				if (typeof command.jobId !== "string" || command.jobId.length === 0) {
					return error(id, command.type, "`jobId` must be a non-empty string.");
				}
				if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
					return error(id, command.type, "`fromByte` must be a finite number.");
				}
				if (command.revision !== undefined && typeof command.revision !== "string") {
					return error(id, command.type, "`revision` must be a string.");
				}
				const output = readRpcJobOutput(session, command.jobId, command.fromByte, command.revision);
				return output
					? success(id, command.type, output)
					: error(id, command.type, `Job not found: ${command.jobId}`);
			}

			case "cancel_job": {
				if (typeof command.jobId !== "string" || command.jobId.length === 0) {
					return error(id, command.type, "`jobId` must be a non-empty string.");
				}
				return success(id, command.type, { cancelled: cancelRpcJob(session, command.jobId) });
			}

			case "set_subagent_model": {
				if (!subagentRegistry) {
					return error(id, command.type, "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, command.type, "`subagentId` must be a non-empty string.");
				}
				const { selector, provider, modelId } = command;
				if (selector !== undefined) {
					if (
						typeof selector !== "string" ||
						!selector.trim() ||
						provider !== undefined ||
						modelId !== undefined
					) {
						return error(
							id,
							command.type,
							"Give a non-blank `selector`, or `provider` with `modelId`, not both.",
						);
					}
				} else if (typeof provider !== "string" || !provider || typeof modelId !== "string" || !modelId) {
					return error(id, command.type, "Give a non-blank `selector`, or `provider` with `modelId`.");
				}
				const outcome = await handleRpcSetSubagentModel(subagentRegistry, {
					subagentId: command.subagentId,
					selector: selector?.trim(),
					provider,
					modelId,
				});
				return outcome.ok ? success(id, command.type, outcome.data) : error(id, command.type, outcome.message);
			}

			case "get_subagent_messages": {
				if (!subagentRegistry) {
					return error(id, "get_subagent_messages", "Subagent event bus is unavailable");
				}
				try {
					if (command.fromByte !== undefined && !Number.isFinite(command.fromByte)) {
						return error(id, "get_subagent_messages", "fromByte must be a finite number");
					}
					const sessionFile = subagentRegistry.resolveSessionFile(command);
					const transcript = await readRpcSubagentTranscript(sessionFile, command.fromByte);
					return success(id, "get_subagent_messages", transcript);
				} catch (err) {
					return error(id, "get_subagent_messages", err instanceof Error ? err.message : String(err));
				}
			}

			case "cancel_subagent": {
				if (!subagentRegistry) {
					return error(id, "cancel_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "cancel_subagent", "`subagentId` must be a non-empty string.");
				}
				try {
					const cancelled = await handleRpcCancelSubagent(subagentRegistry, command.subagentId);
					return success(id, "cancel_subagent", { cancelled });
				} catch (err) {
					return error(id, "cancel_subagent", err instanceof Error ? err.message : String(err));
				}
			}

			case "steer_subagent": {
				if (!subagentRegistry) {
					return error(id, "steer_subagent", "Subagent event bus is unavailable");
				}
				if (typeof command.subagentId !== "string" || command.subagentId.length === 0) {
					return error(id, "steer_subagent", "`subagentId` must be a non-empty string.");
				}
				if (typeof command.message !== "string" || !command.message.trim()) {
					return error(id, "steer_subagent", "`message` is required for steer_subagent.");
				}
				const failure = await handleRpcSteerSubagent(subagentRegistry, command.subagentId, command.message);
				return failure ? error(id, "steer_subagent", failure) : success(id, "steer_subagent");
			}

			// =================================================================
			// Model
			// =================================================================

			case "list_mixtures": {
				const cwd = session.sessionManager.getCwd();
				const agentDir = session.getMixtureAgentDir() ?? getAgentDir();
				const discovered = await discoverMixtures(cwd, agentDir);
				const names = discovered.mixtures.map(item => item.definition.name);
				const context = { cwd, agentDir, registry: session.modelRegistry, settings: session.settings };
				return success(id, "list_mixtures", {
					mixtures: discovered.mixtures.map(item => ({
						name: item.definition.name,
						path: item.path,
						registered: session.getRegisteredMixture(item.definition.name) !== undefined,
						errors: checkMixture(item.definition, context, item.preparedPresets, names).errors,
					})),
					warnings: discovered.warnings,
				});
			}

			case "create_mixture": {
				if (command.scope !== "project" && command.scope !== "user")
					return error(id, "create_mixture", "scope must be project or user");
				const definition = command.definition;
				if (
					!isRecord(definition) ||
					typeof definition.name !== "string" ||
					!Array.isArray(definition.members) ||
					!Array.isArray(definition.edges)
				)
					return error(id, "create_mixture", "definition needs a name, members, and edges");
				const cwd = session.sessionManager.getCwd();
				const agentDir = session.getMixtureAgentDir() ?? getAgentDir();
				const discovered = await discoverMixtures(cwd, agentDir);
				if (
					discovered.mixtures.some(item => item.definition.name === definition.name) ||
					session.modelRegistry.find("mixture", definition.name)
				)
					return error(id, "create_mixture", `mixture/${definition.name} already exists`);
				let projectDir = cwd;
				try {
					projectDir = vcs.repo(cwd)?.root() ?? cwd;
				} catch {
					// A directory outside a repository is its own project scope.
				}
				const filePath = mixturesConfigFilePath(command.scope, { projectDir, agentDir });
				try {
					const { doc, hash: baseHash } = await readMixtureDefinitionFile(filePath);
					doc.mixtures.push(definition);
					const saved = await saveMixtureDefinition({
						cwd,
						agentDir,
						registry: session.modelRegistry,
						settings: session.settings,
						sourcePath: filePath,
						doc,
						baseHash,
						apply: true,
					});
					if (!saved.registered)
						return error(id, "create_mixture", `mixture/${definition.name} could not register in this workspace`);
					return success(id, "create_mixture", { name: definition.name, path: filePath });
				} catch (err) {
					return error(id, "create_mixture", err instanceof Error ? err.message : String(err));
				}
			}

			case "select_mixture": {
				if (!session.getRegisteredMixture(command.name))
					return error(id, "select_mixture", `mixture/${command.name} is not registered in this workspace`);
				const model = session.modelRegistry.find("mixture", command.name);
				if (!model) return error(id, "select_mixture", `mixture/${command.name} is unavailable`);
				await session.setModel(model);
				return success(id, "select_mixture", model);
			}

			case "get_themes_configuration":
				return success(id, command.type, await getThemesConfiguration(session.settings));
			case "get_theme":
				return success(id, command.type, await getThemePalette(command.name));
			case "update_theme":
				try {
					return success(id, command.type, await updateTheme(session.settings, command));
				} catch (cause) {
					if (cause instanceof RpcThemeConflict) return error(id, command.type, cause.message, "conflict");
					throw cause;
				}

			case "cycle_role": {
				if (
					command.direction !== undefined &&
					command.direction !== "forward" &&
					command.direction !== "backward"
				) {
					return error(id, "cycle_role", '`direction` must be "forward" or "backward".');
				}
				try {
					const result = await rpcRoles.cycle(command.direction ?? "forward");
					if (result)
						output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel });
					return success(id, "cycle_role", result);
				} catch (cause) {
					// Ctrl+P surfaces a failed switch (for example a model without credentials) as an error.
					return error(id, "cycle_role", cause instanceof Error ? cause.message : String(cause));
				}
			}

			case "get_roles": {
				await session.modelRegistry.awaitBackgroundRefresh();
				return success(id, "get_roles", rpcRoles.list());
			}

			case "query_model_selector": {
				if (typeof command.query !== "string") return error(id, command.type, "A string query is required");
				return success(id, command.type, await getRpcModelSelector(session, command.query));
			}

			case "set_role": {
				const result = await rpcRoles.setRole(command.role);
				if (!result.ok) return error(id, "set_role", result.message, result.code);
				output({ type: "config_update", model: session.model, thinkingLevel: session.thinkingLevel });
				return success(id, "set_role", result.data);
			}

			case "set_model": {
				const model = await findRpcModel(session, command.provider, command.modelId);
				if (!model) {
					return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
				}
				await session.setModel(model, command.role);
				if (command.thinkingLevel !== undefined) session.setThinkingLevel(command.thinkingLevel);
				return success(id, "set_model", model);
			}

			case "cycle_model": {
				const result = await session.cycleModel();
				if (!result) {
					return success(id, "cycle_model", null);
				}
				return success(id, "cycle_model", result);
			}

			case "get_available_models": {
				await session.modelRegistry.awaitBackgroundRefresh();
				const models = session.getAvailableModels();
				return success(id, "get_available_models", { models });
			}

			case "get_model_picker": {
				const limit = command.limit ?? DEFAULT_MODEL_PICKER_LIMIT;
				if (!Number.isInteger(limit) || limit < 1) {
					return error(id, "get_model_picker", "`limit` must be a positive integer.");
				}
				await session.modelRegistry.awaitBackgroundRefresh();
				return success(id, "get_model_picker", modelPicker.query(command.query ?? "", limit));
			}

			// =================================================================
			// Thinking
			// =================================================================

			case "set_thinking_level": {
				session.setThinkingLevel(command.level);
				return success(id, "set_thinking_level");
			}

			case "cycle_thinking_level": {
				const level = session.cycleThinkingLevel();
				if (!level) {
					return success(id, "cycle_thinking_level", null);
				}
				return success(id, "cycle_thinking_level", { level });
			}

			case "get_available_thinking_levels": {
				// Pi-compatible discovery: the selectable levels for the live model,
				// including `off` (which `set_thinking_level` accepts but the
				// effort-only helper excludes). OMP-only `auto`/`inherit` are
				// intentionally omitted — that selector stays an OMP dialect.
				return success(id, "get_available_thinking_levels", {
					levels: [ThinkingLevel.Off, ...session.getAvailableThinkingLevels()],
				});
			}

			// =================================================================
			// Queue Modes
			// =================================================================

			case "set_steering_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_follow_up_mode");
			}

			case "set_interrupt_mode": {
				applyRpcQueueModeCommand(session, command);
				return success(id, "set_interrupt_mode");
			}

			// =================================================================
			// Compaction
			// =================================================================

			case "compact": {
				const result = await session.compact(command.customInstructions);
				return success(id, "compact", result);
			}

			case "set_auto_compaction": {
				session.setAutoCompactionEnabled(command.enabled);
				return success(id, "set_auto_compaction");
			}

			// =================================================================
			// Cache warming
			// =================================================================

			case "set_cache_warming": {
				if (!CACHE_WARMING_MODES.includes(command.mode)) {
					return error(id, "set_cache_warming", `Invalid cache warming mode: ${String(command.mode)}`);
				}
				const mode = session.setCacheWarmingMode(command.mode);
				return success(id, "set_cache_warming", { mode });
			}

			// =================================================================
			// Retry
			// =================================================================

			case "set_auto_retry": {
				session.setAutoRetryEnabled(command.enabled);
				return success(id, "set_auto_retry");
			}

			case "abort_retry": {
				session.abortRetry();
				return success(id, "abort_retry");
			}

			// =================================================================
			// Bash
			// =================================================================

			case "bash": {
				// Reject rather than coerce: a falsy non-boolean such as `null` would silently share the output.
				if (command.excludeFromContext !== undefined && typeof command.excludeFromContext !== "boolean") {
					return error(id, "bash", "excludeFromContext must be a boolean");
				}
				const result = await session.executeBash(command.command, undefined, {
					excludeFromContext: command.excludeFromContext,
				});
				return success(id, "bash", result);
			}

			case "abort_bash": {
				session.abortBash();
				return success(id, "abort_bash");
			}

			// =================================================================
			// Session
			// =================================================================

			case "get_session_stats": {
				// A resumed session's persisted subagents count toward its credits from the first call.
				await session.hydratePersistedSubagents();
				const stats = session.getSessionStats();
				return success(id, "get_session_stats", stats);
			}

			case "get_session_lease": {
				const { sessionIds } = command;
				if (!Array.isArray(sessionIds) || !sessionIds.every(sessionId => typeof sessionId === "string")) {
					return error(id, "get_session_lease", "sessionIds must be an array of strings");
				}
				return success(id, "get_session_lease", probeSessionLeases(sessionIds));
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return success(id, "export_html", { path });
			}

			case "get_branch_messages": {
				const messages = session.getUserMessagesForBranching();
				return success(id, "get_branch_messages", { messages });
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return success(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				const applied = await session.setSessionName(name, "user");
				if (!applied) {
					return error(id, "set_session_name", "Session name cannot be empty");
				}
				return success(id, "set_session_name");
			}

			case "handoff": {
				if (command.local) {
					if (command.customInstructions)
						return error(id, "handoff", "Local handoff does not take custom instructions");
					const manager = session.sessionManager;
					const savedPath = await saveLocalHandoff(manager.getBranchView(), manager.getCwd(), manager);
					return success(id, "handoff", savedPath ? { savedPath } : null);
				}
				await session.compact(command.customInstructions, { mode: "handoff" });
				await planMode.settled();
				return success(id, "handoff", {});
			}

			// =================================================================
			// Messages
			// =================================================================

			case "get_messages": {
				return success(id, "get_messages", { messages: session.messages });
			}

			case "get_messages_page": {
				if (session.isStreaming || session.isCompacting)
					return error(id, "get_messages_page", RPC_MESSAGES_PAGE_BUSY_ERROR, "session_busy");
				const messages = session.messages;
				try {
					return success(
						id,
						"get_messages_page",
						pageRpcMessages(
							messages,
							{
								sessionId: session.sessionManager.getSessionId(),
								leafId: session.sessionManager.getLeafId(),
								messageCount: messages.length,
							},
							{ cursor: command.cursor, limit: command.limit },
						),
					);
				} catch (pageError) {
					return error(
						id,
						"get_messages_page",
						pageError instanceof Error ? pageError.message : String(pageError),
						pageError instanceof RpcMessagesPageError ? pageError.code : undefined,
					);
				}
			}

			// =================================================================
			// Side questions (/btw)
			// =================================================================

			case "btw": {
				if (!btw) return error(id, command.type, "Side questions are unavailable on this transport");
				const record = await btw.ask(
					command.question,
					command.recordId,
					typeof command.inject === "boolean" ? command.inject : cfgBtwInject.get(session.settings),
				);
				return success(id, "btw", { record });
			}

			case "btw_cancel":
				if (!btw) return error(id, command.type, "Side questions are unavailable on this transport");
				return success(id, "btw_cancel", { cancelled: btw.cancel(command.recordId) });

			case "get_btw_history":
				if (!btw) return error(id, command.type, "Side questions are unavailable on this transport");
				return success(id, "get_btw_history", { records: await btw.history() });

			// =================================================================
			// Word prediction
			// =================================================================

			case "predict_word": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word", INVALID_TEXT_CURSOR_ERROR);
				}
				try {
					const method = cfgSpellingAutocomplete.get(session.settings);
					const suffix = await wordPredictor.predict(method, command.text, command.cursor);
					return success(id, "predict_word", { suffix });
				} catch (err: unknown) {
					return error(id, "predict_word", err instanceof Error ? err.message : String(err));
				}
			}

			case "predict_word_feedback": {
				if (!isTextCursor(command.text, command.cursor)) {
					return error(id, "predict_word_feedback", INVALID_TEXT_CURSOR_ERROR);
				}
				if (typeof command.suggestion !== "string" || typeof command.accepted !== "boolean") {
					return error(id, "predict_word_feedback", "suggestion must be a string and accepted a boolean");
				}
				const method = cfgSpellingAutocomplete.get(session.settings);
				if (method !== "off") {
					const query = wordQueryAt(command.text, command.cursor);
					if (query) {
						textPredictionBackend(method).feedback(
							query.before,
							query.prefix,
							command.suggestion,
							command.accepted,
						);
					}
				}
				return success(id, "predict_word_feedback");
			}

			default: {
				const unknownCommand = command as { type: string };
				return error(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};
}

/**
 * Run in RPC mode.
 * Listens for JSON commands on stdin, outputs events and responses on stdout.
 */
export async function runRpcMode(session: AgentSession, options: RpcModeOptions = {}): Promise<never> {
	const {
		setToolUIContext,
		headless = false,
		subagentEventBus,
		input = claimRpcInput(),
		launchModel,
		createLiveSession,
		createNeoLiveSession,
		createDictationController,
	} = options;
	// Signal to RPC clients that the server is ready to accept commands
	// Suppress terminal notifications: they write \x07 (BEL) or OSC sequences directly to
	// process.stdout with no newline, which the reader merges with the next JSON line and
	// breaks JSON.parse. In RPC mode stdout is the JSON protocol channel — nothing else
	// may write there.
	process.env.PI_NOTIFICATIONS = "off";

	const frameEncoder = new RpcFrameEncoder();
	// Bun on Windows writes a piped process.stdout with a blocking WriteFile on the
	// JS thread and never reports backpressure, so a client that stops reading
	// stdout froze the whole worker, stdin reader included. An fd write stream
	// writes from the threadpool and reports backpressure, letting the writer spool.
	const stdout = process.platform === "win32" ? fs.createWriteStream("", { fd: 1, autoClose: false }) : process.stdout;
	// The writer can fail before the bridge is constructed.
	let dictationBridge: RpcDictationBridge | undefined = undefined;
	const outputWriter = new RpcOutputWriter(stdout, failure => {
		logger.error("RPC output delivery failed", { error: String(failure) });
		dictationBridge?.dispose();
		void session
			.dispose()
			.finally(() => disposeLocalMcpHost())
			.finally(() => process.exit(1));
	});
	outputWriter.write(
		frameEncoder.encodeFrames({
			type: "ready",
			protocolVersion: 1,
			supportedProtocolVersions: [1, 2],
			maxFrameBytes: MAX_RPC_FRAME_BYTES,
			maxReassembledFrameBytes: MAX_RPC_REASSEMBLED_BYTES,
			capabilities: stdioCapabilities(),
			supportsBashExcludeFromContext: true,
		}),
	);
	const encodeFrames = (frame: object) => frameEncoder.encodeFrames(frame);
	const output = (obj: RpcResponse | RpcExtensionUIRequest | object) => {
		const delta = streamDeltaOf(obj, encodeFrames);
		if (delta) outputWriter.writeDelta(delta);
		else outputWriter.write(frameEncoder.encodeFrames(obj));
		if (isRecord(obj) && obj.type === "response" && obj.command === "negotiate_protocol" && obj.success === true)
			frameEncoder.setProtocolVersion(2);
	};
	const emitRpcTitles = shouldEmitRpcTitles();

	const success = <T extends RpcCommand["type"]>(
		id: string | undefined,
		command: T,
		data?: object | null,
	): RpcResponse => {
		if (data === undefined) {
			return { id, type: "response", command, success: true } as RpcResponse;
		}
		return { id, type: "response", command, success: true, data } as RpcResponse;
	};

	const error = (id: string | undefined, command: string, message: string, code?: string): RpcResponse => {
		return { id, type: "response", command, success: false, error: message, ...(code ? { code } : {}) };
	};

	const extensionUserMessageTracker = new RpcExtensionUserMessageTracker();
	const planMode = new RpcPlanModeController(session, output);
	const btw = new RpcBtwController(session, output);
	// A continuation abandoned while waiting leaves nothing to end the activity stretch: re-check settlement.
	const goalController = new RpcGoalController(session, () => void settleWatcher.check());
	// A scheduled or held goal turn will start a turn: every settle report treats it as busy,
	// and any report of "not settled" for that reason is later closed by `session_settled`.
	const goalTurnScheduled = watchedScheduledTurnProbe(
		() => goalController.continuationPending,
		() => settleWatcher,
	);
	const settleWatcher = new RpcSessionSettleWatcher(session, output, goalTurnScheduled);
	const promptResults = new RpcPromptResults(session, output, goalTurnScheduled, {
		costCapRefusal: () => session.costCapRefusal,
		// A follow-up an IRC wake parks off the queue is put back after the wake turn, which never read it.
		isQueued: message =>
			session.agent.peekSteeringQueue().includes(message) ||
			session.agent.peekFollowUpQueue().includes(message) ||
			session.heldQueuedMessages.has(message),
		sessionSettled: () => settleWatcher.isSettled(),
		settledWithoutRun: () => void settleWatcher.check(),
	});
	const sessionEvents = new RpcSessionEventForwarder(output);

	const pendingExtensionRequests = new RpcPendingExtensionRequests();
	// Plan approvals are approval-flagged selects that name the plan file, so the host can open it.
	const planController = new RpcPlanController(session, (request, signal) =>
		requestRpcDialog(
			pendingExtensionRequests,
			output,
			{ signal },
			undefined,
			{ method: "select", approval: true, ...request },
			response => parseValueDialogResponse(response, undefined),
		),
	);
	const hostToolBridge = new RpcHostToolBridge(output);
	const hostUriBridge = new RpcHostUriBridge(output);
	const toolApprovalBridge = new RpcToolApprovalBridge({
		output,
		runner: session.extensionRunner,
		settings: session.settings,
	});
	// Live frames go straight to `output`, so `set_event_filter` (session events only) never drops them.
	const liveBridge = new RpcLiveBridge(session, output, createLiveSession, undefined, createNeoLiveSession);
	const controlHost = controlHostFor(session);
	if (controlHost) controlHost.liveBridge = liveBridge;
	let lastDictationError: { message: string } | undefined;
	// Job frames go straight to `output`, so `set_event_filter` (session events only) never drops them.
	const jobEvents = new RpcJobEvents(session, output);
	const sessionDictationBridge = new RpcDictationBridge(
		session,
		frame => {
			output(frame);
			if (frame.type === "dictation_end" && frame.error) lastDictationError = { message: frame.error };
		},
		createDictationController,
	);
	dictationBridge = sessionDictationBridge;
	const stopDictationForSessionChange = async (): Promise<void> => {
		const previousError = lastDictationError;
		try {
			await sessionDictationBridge.stop();
		} catch (cause) {
			// Only a reported transcription failure after cleanup may leave the change proceeding.
			if (
				sessionDictationBridge.active ||
				!lastDictationError ||
				lastDictationError === previousError ||
				!(cause instanceof Error) ||
				cause.message !== lastDictationError.message
			)
				throw cause;
			logger.warn("Dictation failed while changing sessions", { error: String(cause) });
		}
	};
	let sessionChangesInProgress = 0;
	const withSessionChange = async <T>(change: () => Promise<T>): Promise<T> => {
		sessionChangesInProgress++;
		// The whole change is one unit of settlement: every prompt_result it causes comes before session_settled.
		const releaseSettle = settleWatcher.hold();
		try {
			return await change();
		} finally {
			sessionChangesInProgress--;
			releaseSettle();
		}
	};
	const subagentRegistry = subagentEventBus ? new RpcSubagentRegistry(subagentEventBus, output) : undefined;

	const rpcRoles = controlHostFor(session)?.roles ?? new RpcRoles(session, launchModel);

	// Shutdown request flag (wrapped in object to allow mutation with const)
	const shutdownState = { requested: false };

	/**
	 * Extension UI context that uses the RPC protocol.
	 */
	class RpcExtensionUIContext implements ExtensionUIContext {
		readonly supportsEditor = true;
		/** Set by `set_ask_dialog`; extension ask dialogs use select/editor until the host opts in. */
		askDialogEnabled = false;
		formDialogEnabled = false;

		constructor(
			private pendingRequests: Map<string, PendingExtensionRequest>,
			private output: (obj: RpcResponse | RpcExtensionUIRequest | object) => void,
		) {}

		get askDialog(): ExtensionUIContext["askDialog"] {
			if (!this.askDialogEnabled) return undefined;
			return (questions, dialogOptions) =>
				requestRpcAskDialog(this.pendingRequests, this.output, questions, dialogOptions);
		}

		get formDialog(): ExtensionUIContext["formDialog"] {
			if (!this.formDialogEnabled) return undefined;
			return (html, dialogOptions) =>
				requestRpcFormDialog(
					this.pendingRequests,
					this.output,
					frameEncoder.maxIntactFrameBytes,
					html,
					dialogOptions,
				);
		}

		select(
			title: string,
			options: ExtensionUISelectItem[],
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcSelect(this.pendingRequests, this.output, title, options, dialogOptions);
		}

		confirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean> {
			return requestRpcDialog(
				this.pendingRequests,
				this.output,
				dialogOptions,
				false,
				{ method: "confirm", title, message, timeout: dialogOptions?.timeout },
				response => {
					if ("cancelled" in response && response.cancelled) {
						if (response.timedOut) dialogOptions?.onTimeout?.();
						return false;
					}
					if ("confirmed" in response) return response.confirmed;
					return false;
				},
			);
		}

		input(
			title: string,
			placeholder?: string,
			dialogOptions?: ExtensionUIDialogOptions,
		): Promise<string | undefined> {
			return requestRpcInput(this.pendingRequests, this.output, title, placeholder, dialogOptions);
		}

		onTerminalInput(): () => void {
			// Raw terminal input not supported in RPC mode
			return () => {};
		}

		rerenderMessage(): void {
			// No transcript is drawn in RPC mode
		}

		refreshTranscript(): void {
			// No transcript is drawn in RPC mode
		}

		getLinkClicksAvailable(): boolean {
			return false;
		}

		notify(message: string, type?: "info" | "warning" | "error"): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "notify",
				message,
				notifyType: type,
			} as RpcExtensionUIRequest);
		}

		setStatus(key: string, text: string | undefined): void {
			// Fire and forget - no response needed
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setStatus",
				statusKey: key,
				statusText: text,
			} as RpcExtensionUIRequest);
		}

		setWorkingMessage(_message?: string): void {
			// Not supported in RPC mode
		}

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			// Only support string arrays in RPC mode - factory functions are ignored
			if (content === undefined || Array.isArray(content)) {
				this.output({
					type: "extension_ui_request",
					id: Snowflake.next() as string,
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[] | undefined,
					widgetPlacement: options?.placement,
				} as RpcExtensionUIRequest);
			}
			// Component factories are not supported in RPC mode - would need TUI access
		}

		setFooter(_factory: unknown): void {
			// Custom footer not supported in RPC mode - requires TUI access
		}

		setHeader(_factory: unknown): void {
			// Custom header not supported in RPC mode - requires TUI access
		}

		setTitle(title: string): void {
			// Title updates are low-value noise for most RPC hosts; opt in via PI_RPC_EMIT_TITLE=1.
			if (!emitRpcTitles) return;
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "setTitle",
				title,
			} as RpcExtensionUIRequest);
		}

		async custom(): Promise<never> {
			// Custom UI not supported in RPC mode
			return undefined as never;
		}

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		}

		setEditorText(text: string): void {
			// Fire and forget - host can implement editor control
			this.output({
				type: "extension_ui_request",
				id: Snowflake.next() as string,
				method: "set_editor_text",
				text,
			} as RpcExtensionUIRequest);
		}

		getEditorText(): string {
			// Synchronous method can't wait for RPC response
			// Host should track editor state locally if needed
			return "";
		}

		async editor(
			title: string,
			prefill?: string,
			dialogOptions?: ExtensionUIDialogOptions,
			editorOptions?: { promptStyle?: boolean },
		): Promise<string | undefined> {
			return requestRpcEditor(this.pendingRequests, this.output, title, prefill, dialogOptions, editorOptions);
		}

		addAutocompleteProvider(): void {
			// Autocomplete provider composition is not supported in RPC mode
		}

		get theme(): ExtensionTheme {
			return extensionTheme(currentTheme());
		}

		getAllThemes(): Promise<{ name: string; path: string | undefined }[]> {
			return Promise.resolve([]);
		}

		getTheme(_name: string): Promise<ExtensionTheme | undefined> {
			return Promise.resolve(undefined);
		}

		setTheme(_theme: string | Theme): Promise<{ success: boolean; error?: string }> {
			// Theme switching not supported in RPC mode
			return Promise.resolve({ success: false, error: "Theme switching not supported in RPC mode" });
		}

		getToolsExpanded() {
			// Tool expansion not supported in RPC mode - no TUI
			return false;
		}

		setToolsExpanded(_expanded: boolean) {
			// Tool expansion not supported in RPC mode - no TUI
		}
	}

	// Wire up UI context for tool execution (ask tool, etc.) and extensions.
	// A single shared instance routes all responses received on stdin to the
	// correct waiting promise regardless of which code path created the request.
	const rpcUiContext = new RpcExtensionUIContext(pendingExtensionRequests, output);
	setToolUIContext?.(rpcUiContext, true);
	const setAskDialog = (command: RpcCommand & { type: "set_ask_dialog" }): RpcResponse => {
		rpcUiContext.askDialogEnabled = command.enabled === true;
		return success(command.id, "set_ask_dialog", { enabled: rpcUiContext.askDialogEnabled });
	};
	const onPromptError = (id: string | undefined, command: string) => (promptError: Error) =>
		output(error(id, command, promptError.message));

	// Read stdin from now on: `session_start` may be waiting on a dialog only the client can answer. Until the
	// command loop below exists, a dialog answer and the ask-dialog opt-in are handled at once and every
	// other frame is held, in arrival order, for that loop.
	let heldFrames: unknown[] | undefined = [];
	const receiveFrame = (parsed: unknown): void => {
		if (!heldFrames) {
			inputDispatcher.dispatch(parsed);
		} else if (isRpcExtensionUIResponse(parsed)) {
			pendingExtensionRequests.get(parsed.id)?.resolve(parsed);
		} else if (isRecord(parsed) && parsed.type === "set_ask_dialog") {
			output(setAskDialog(parsed as RpcCommand & { type: "set_ask_dialog" }));
		} else {
			heldFrames.push(parsed);
		}
	};
	// A transport error during startup must not be an unhandled rejection; the final await below still throws it.
	// Input ending while startup still runs means no client is left to answer a dialog it awaits: reject them.
	const inputRead = readRpcInputFrames(input, receiveFrame, message => output(error(undefined, "parse", message)));
	const rejectStartupDialogs = (): void => {
		if (heldFrames) pendingExtensionRequests.rejectAll("RPC client disconnected during startup");
	};
	inputRead.then(rejectStartupDialogs, rejectStartupDialogs);

	// Set up extensions with RPC-based UI context
	await initializeExtensions(session, {
		mode: "rpc",
		// Extension-initiated session changes get the same goal quiesce/reattach as the commands below.
		wrapSessionChange: <T extends { cancelled: boolean }>(
			change: () => Promise<T>,
			{ detachesRun }: { detachesRun: boolean },
		): Promise<T> =>
			withSessionChange(async () => {
				await stopDictationForSessionChange();
				await btw.close();
				await goalController.beginSessionChange();
				using runEnd = watchRunEnd(session);
				let result: T | undefined;
				try {
					result = await change();
					return result;
				} finally {
					// Reattaches only if the session actually changed, then re-checks settlement. A change that throws
					// detached the run if it ended it or no turn streams any more; a refusal throws while it still streams.
					await goalController.endSessionChange({
						detachedRun: detachesRun && (result ? !result.cancelled : runEnd.ended || !session.isStreaming),
					});
					// A reconcile this change queued behind a running one can outlast every handler's hold:
					// hold settlement until it has run. Never awaited here, since an extension hook inside
					// that running reconcile may be what started this change.
					const releaseTail = settleWatcher.hold();
					void goalController.settled().then(releaseTail, releaseTail);
					if (result && !result.cancelled) {
						// As for the host's new/switch commands: a detached run never yields, so
						// close the prompts it was answering. Branch and navigation leave a live
						// run streaming to its normal yield.
						if (detachesRun) promptResults.abortOpen();
						void settleWatcher.check();
					}
				}
			}),
		reportSendError: (action, err) => {
			output(error(undefined, action, err.message));
		},
		reportRuntimeError: err => {
			output({ type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error });
		},
		onShutdown: () => {
			shutdownState.requested = true;
			dictationBridge.dispose();
		},
		trackAgentInvokingMessage: task => {
			extensionUserMessageTracker.trackAgentMessageTask(task);
		},
		// Headless hosts get the extension runner's no-op UI: hasUI=false, dialogs resolve to defaults.
		uiContext: headless ? undefined : rpcUiContext,
	});

	// Output all agent events as JSON; prompt results follow the frame that settled them.
	session.subscribe(event => {
		sessionEvents.forward(event);
		// Before the prompt-result and settle reports: a goal continuation decided at this
		// agent_end is scheduled (and reported as pending) before either reads settlement.
		goalController.observe(event);
		promptResults.observe(event);
		settleWatcher.observe(event);
		planMode.observe(event);
	});
	sessionEvents.observeJournal(session);
	await goalController.reconcile();
	await goalController.settled();

	// Discriminates a store failure from any other dispose rejection below.
	let persistenceFailure: Error | undefined;
	registerRpcPersistenceSurface(
		session,
		frame => output(frame),
		error => {
			persistenceFailure = error;
		},
	);

	/**
	 * Dispose the session, then end the process. A store failure still latched
	 * at dispose makes `dispose()` reject, and the `notice` frame it emits is
	 * queued on the asynchronous `outputWriter`: drain that writer before exiting
	 * or the client never learns the failure (review 3983906393). The durability
	 * loss is mirrored on stderr and the exit code is nonzero. A dispose
	 * rejection with no latched store failure still surfaces to the caller.
	 */
	const disposeAndExit = async (): Promise<never> => {
		try {
			// The process ends regardless; report an unsaved side answer instead of skipping dispose.
			await btw.close().catch(btwError => {
				const message = toError(btwError).message;
				logger.error(message);
				output({ type: "notice", level: "error", message, source: "btw-history" });
			});
			// Close the realtime call (microphone, socket) before the session it delegates into.
			dictationBridge.dispose();
			await liveBridge.stop();
			await session.dispose();
			// Releasing the session's leases starts private unit shutdown, but
			// process.exit() cannot await the host's registered exit callback.
			await disposeLocalMcpHost();
		} catch (error) {
			if (!persistenceFailure || error !== persistenceFailure) throw error;
			await disposeLocalMcpHost();
			// The notice frame this failure queued must reach the client before the
			// process ends (review 3983906393).
			await outputWriter.close();
			try {
				await writeStderrLineFlushed(formatPersistenceDurabilityFailure(persistenceFailure.message));
			} catch {
				// A mirror that cannot be written must not cost the exit code.
			}
			process.exit(1);
		}
		// A failure that already reported and then recovered still leaves its notice
		// queued here, so the success path drains the same queue before it exits.
		await outputWriter.close();
		process.exit(0);
	};

	const getAvailableCommands = async () => buildAvailableSlashCommands(session);
	const reloadPluginState = async () => {
		const cwd = session.sessionManager.getCwd();
		const projectPath = await resolveActiveProjectRegistryPath(cwd);
		clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
		await session.refreshSkillsAndCommands();
		await emitAvailableCommandsUpdate();
	};
	const emitAvailableCommandsUpdate = async () => {
		output({ type: "available_commands_update", commands: await getAvailableCommands() });
	};
	session.subscribeCommandMetadataChanged(() => {
		void emitAvailableCommandsUpdate();
	});
	await emitAvailableCommandsUpdate();

	const inputGate = new RpcUserInputGate();
	// An extension command runs locally and writes no user entry; a custom
	// TypeScript/MCP command may also consume the prompt without writing one.
	const reservePromptEntryId = (message: string): string | undefined =>
		session.isExtensionCommand(message) ? undefined : session.sessionManager.reserveEntryId();
	// Bind prompt receipts to run ownership instead of counting them.
	let runOwnerSeq = 0;
	const ownPrompt = (ticket: RpcPromptTicket): string => {
		const owner = ticket.requestHandle ?? `rpc-${++runOwnerSeq}`;
		promptResults.bindOwner(ticket, owner);
		return owner;
	};
	const executeCustomPromptCommand = async (message: string): Promise<string | null> => {
		if (!message.startsWith("/") || session.isExtensionCommand(message)) return null;
		const space = message.indexOf(" ");
		const name = message.slice(1, space < 0 ? undefined : space);
		if (!session.customCommands.some(loaded => loaded.command.name === name)) return null;
		return session.executeCustomCommand(message);
	};

	const builtinCommandAborts = new Set<AbortController>();
	const abortBuiltinCommands = (reason: string): void => {
		for (const controller of builtinCommandAborts) controller.abort(reason);
		builtinCommandAborts.clear();
	};
	const handleCommandImpl = createRpcCommandHandler({
		session,
		inputGate,
		isShutdownRequested: () => shutdownState.requested,
		output,
		success,
		error,
		promptResults,
		ownPrompt,
		reservePromptEntryId,
		executeCustomPromptCommand,
		emitAvailableCommandsUpdate,
		reloadPluginState,
		getAvailableCommands,
		onPromptError,
		extensionUserMessageTracker,
		trackBackground: task => shutdownCoordinator.track(task()),
		subagentRegistry,
		planMode,
		setPlanMode: options.headless ? undefined : enabled => planController.setEnabled(enabled),
		settleWatcher,
		rpcRoles,
		sessionEvents,
		hostToolBridge,
		hostUriBridge,
		toolApprovalBridge,
		pendingExtensionRequests,
		createUiContext: (pending, uiOutput) => new RpcExtensionUIContext(pending, uiOutput),
		setAskDialogEnabled: enabled => {
			rpcUiContext.askDialogEnabled = enabled;
		},
		setFormDialogEnabled: enabled => {
			rpcUiContext.formDialogEnabled = enabled;
		},
		goalController,
		goalTurnScheduled,
		btw,
		liveBridge,
		dictationBridge: sessionDictationBridge,
		stopDictationForSessionChange,
		sessionChangesInProgress: () => sessionChangesInProgress > 0,
		mcpManager: options.mcpManager,
		builtinCommandAborts,
		maxResponseBytes: () => frameEncoder.maxIntactFrameBytes,
	});

	const handleCommand = async (command: RpcCommand): Promise<RpcResponse> => {
		if (!Object.hasOwn(SESSION_CHANGE_TYPES, command.type)) return handleCommandImpl(command);
		return withSessionChange(() => handleCommandImpl(command));
	};

	// Deferred shutdown (pi.shutdown() from an extension) must not kill the
	// process while a background-dispatched bash still owes the client its
	// response frame. The coordinator drains tracked tasks before exiting and
	// re-checks the request as each task settles.
	const shutdownCoordinator = new RpcShutdownCoordinator({
		isShutdownRequested: () => shutdownState.requested,
		performShutdown: async () => {
			// Route through the idempotent session.dispose() so the browser
			// reaper (releaseTabsForOwner) and other bounded teardown run before
			// the process exits. dispose() also emits `session_shutdown`, so we
			// must NOT emit it separately here or the event fires twice. Skipping
			// dispose left OMP-owned Chromium alive after RPC shutdown (#5643).
			await disposeAndExit();
		},
	});

	const dispatchFrameDeps: RpcInputFrameDeps = {
		handleCommand,
		output,
		errorResponse: error,
		trackBackgroundTask: task => shutdownCoordinator.track(task),
		pendingExtensionRequests,
		onHostToolResult: frame => hostToolBridge.handleResult(frame),
		onHostToolUpdate: frame => hostToolBridge.handleUpdate(frame),
		onToolApprovalResponse: frame => toolApprovalBridge.handleResponse(frame),
		onPlanProposalResponse: frame => planMode.handleProposalResponse(frame),
		onHostUriResult: frame => hostUriBridge.handleResult(frame),
	};

	const inputDispatcher = new RpcInputDispatcher({
		deps: dispatchFrameDeps,
		afterSerialCommand: () => shutdownCoordinator.checkShutdownRequested(),
		acceptInput: command => inputGate.accept(command),
	});

	/** The host is gone: abort, stop owned work, and exit within the budget even if teardown hangs. */
	const exitAfterInputClosed = async (): Promise<never> => {
		const hardExit = setTimeout(
			() => void postmortem.exitProcess(EXIT_WITH_PARENT_EXIT_CODE),
			RPC_INPUT_CLOSED_TEARDOWN_MS,
		);
		try {
			await tearDownExitTarget(
				{ session, mcpManager: options.mcpManager },
				EXIT_WITH_PARENT_TEARDOWN_MS,
				"RPC host closed its input",
			);
			await liveBridge.stop().catch(() => {});
		} finally {
			clearTimeout(hardExit);
		}
		return disposeAndExit();
	};

	// Startup is over: run the frames held back meanwhile, then every later frame, through the dispatcher.
	// Side-channel frames dispatch immediately, ordinary commands serialize through inputDispatcher, and bash
	// remains background-dispatched so abort_bash can overtake it. readRpcInputFrames reads line-by-line so a
	// single malformed line is reported as an error frame and the loop keeps running instead of throwing out of
	// the reader and killing the whole process (issue #5194).
	const held = heldFrames;
	heldFrames = undefined;
	for (const parsed of held) inputDispatcher.dispatch(parsed);
	await inputRead;

	// stdin closed — RPC client is gone. Fail pending side-channel requests
	// first so active/queued commands can settle, then drain accepted work.
	pendingExtensionRequests.rejectAll("RPC client disconnected before extension UI response completed");
	hostToolBridge.close("RPC client disconnected before host tool execution completed");
	await hostToolBridge.revokeTools("RPC client disconnected", rpcTools =>
		session.refreshRpcHostTools(rpcTools, hostToolBridge),
	);
	hostUriBridge.clear("RPC client disconnected before host URI request completed");
	toolApprovalBridge.close("RPC client disconnected before tool approval response completed");
	if (controlHost?.liveBridge === liveBridge) controlHost.liveBridge = undefined;
	jobEvents.dispose();
	sessionEvents.dispose();
	planMode.close();
	dictationBridge.dispose();
	await liveBridge.stop();
	if (options.exitOnInputClosed) {
		abortBuiltinCommands("RPC client disconnected");
		return exitAfterInputClosed();
	}
	await inputDispatcher.drain();
	// A backgrounded builtin (e.g. a /mcp reauth browser wait) must not park
	// the drain: tear it down now that the client is gone.
	abortBuiltinCommands("RPC client disconnected");
	if (session.isBackgroundCompacting) session.abortCompaction("RPC client disconnected");
	await shutdownCoordinator.drain();
	subagentRegistry?.dispose();
	// Dispose the main session before exiting so the browser reaper and other
	// bounded teardown run on the stdin-EOF path too (#5643). Idempotent: a
	// prior pi.shutdown() through the coordinator makes this await settle
	// immediately. Returned rather than awaited: `runRpcMode` is typed
	// `Promise<never>`, and only returning the `Promise<never>` keeps this end
	// point unreachable for the compiler.
	return disposeAndExit();
}
