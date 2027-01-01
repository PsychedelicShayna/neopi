import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
/**
 * Interactive mode for the coding agent.
 * Handles TUI rendering and user interaction, delegating business logic to AgentSession.
 */
import type { AgentLauncher, SpawnDraft } from "../neopi/agent-launcher";
import type { PersonaScope } from "../neopi/persona-config";
import { REPL_STATUS_KEY, ReplMode, type ReplTarget, replTargetLabel } from "../neopi/repl";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Agent, AgentBusyError, type AgentMessage, agentPauseGate, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, Model, Usage, UsageReport } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { controlHostFor } from "../control/host";
import { attachTuiPresenter } from "../control/tui-presenter";
import { trackMountedDialog } from "../control/dialogs";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { execReplace } from "@oh-my-pi/pi-natives";
import type {
	AutocompleteProvider,
	Component,
	Editor,
	EditorTheme,
	KeyId,
	LoaderMessageColorFn,
	OverlayHandle,
	RenderTimer,
	SlashCommand,
} from "@oh-my-pi/pi-tui";
import {
	Container,
	clearRenderCache,
	getComposerStyle,
	getPaddingX,
	getWidthConfigEpoch,
	Loader,
	Markdown,
	minFrameIntervalMs,
	Spacer,
	setTerminalTextSizing,
	setTuiTight,
	TERMINAL,
	Text,
	type TUI,
	visibleWidth,
	wrapTextWithAnsi,
} from "@oh-my-pi/pi-tui";
import type { TerminalAppearanceRequestToken } from "@oh-my-pi/pi-tui/terminal";
import { setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { runWithoutDetachedDraft } from "@oh-my-pi/pi-tui/draft-scope";
import type { DescribeContext, NativeChild, NativeNode, NativeUiEvent } from "@oh-my-pi/pi-tui/native/node";
import { col, compact, kbd, keyed, node, row, span, text } from "@oh-my-pi/pi-tui/native/describe";
import {
	describeJobWidgetMiniSpark,
	describeJobWidgetsHovercard,
	type JobWidgetEntry,
	type JobWidgetView,
	jobWidgetGlance,
	jobWidgetGlanceSpans,
	jobWidgetSummary,
	latestJobWidget,
} from "@oh-my-pi/pi-tui/tools/job-widget";
import type { AsyncJobManagerApi } from "../async/job-manager";
import { stopAgentRun } from "../async/job-control";
import { IrcBus } from "../irc/bus";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { collectTrayInput, runsInlineAgent, Tray, TrayMainActivity } from "./tray";
import type { JobWidgetRegistry } from "../job-widgets/types";
import { sameItems } from "@oh-my-pi/pi-tui/native/memo";
import { describeSegmentTrack, renderSegmentTrack, type TrackSegment } from "@oh-my-pi/pi-tui/chrome/segment-track";
import type { WorkingRowSpec } from "@oh-my-pi/pi-tui/components/loader";
import { formatDoubleTap } from "@oh-my-pi/pi-tui/key-hint-format";
import { thinkingLevelWord } from "@oh-my-pi/pi-tui/status-line/segments";
import {
	type TspChecklistItem,
	type TspChecklistPhase,
	type TspSpan,
	type TspText,
	type TspTreeNode,
	toolIntentLabel,
} from "@oh-my-pi/pi-wire";
import { isInsideTerminalMultiplexer } from "@oh-my-pi/pi-tui/terminal-capabilities";
import {
	$env,
	adjustHsv,
	APP_NAME,
	formatDuration,
	formatNumber,
	getActiveProfile,
	getProjectDir,
	isEnoent,
	logger,
	postmortem,
	sanitizeText,
	setProjectDir,
} from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { chatModeLabel } from "../chat/chat-mode";
import { cfgChroniclerEnabled } from "../chronicler/settings";
import { pickTableChart } from "../auto-graph/planner";
import { restartArgv } from "../cli/flag-tables";
import type { CollabGuestLink } from "../collab/guest";
import { CollabController } from "../collab/controller";
import type { CollabHost } from "../collab/host";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { appKey, editorKey, rawKeyHint } from "@oh-my-pi/pi-tui/chrome/keybinding-hints";
import {
	formatModelStringWithRouting,
	type ResolvedModelRoleValue,
	resolveExactModelIdentity,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { isSettingsInitialized, Settings, settings, type SettingsScope } from "../config/settings";
import { entryProvenance } from "../config/entry-provenance";
import { SESSION_SETTINGS_QUIT_CHOICES, settleSessionSettingsOnQuit } from "../config/session-settings-quit";
import { t, t as translate } from "@oh-my-pi/pi-utils/i18n";
import type {
	AssistantTextRenderer,
	AutocompleteProviderFactory,
	ContextUsage,
	ExtensionCustomOptions,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
} from "../extensibility/extensions";
import type {
	CompactOptions,
	ExtensionLiveSession,
	ExtensionLiveStartOptions,
	ExtensionSessionModes,
	PlanReviewChoice,
	PlanReviewOption,
	PlanReviewRequestedEvent,
	SessionModeRequest,
	SessionModeResult,
	SessionModeState,
} from "../extensibility/extensions/types";
import { buildFileSlashArgumentCompletions } from "../extensibility/file-command-completions";
import type { Skill } from "../extensibility/skills";
import type { FileSlashCommand } from "../extensibility/slash-commands";
import { loadSlashCommands } from "../extensibility/slash-commands";
import type { GoalModeState } from "../goals/state";
import { rescopeSessionToCwd } from "../session/cwd-rescope";
import { copyLocalArtifacts, resolveLocalRoot } from "../internal-urls";
import { hasNativeJudge } from "../judgment";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "../lsp/startup-events";
import type { MCPManager } from "../mcp";
import {
	formatMCPConnectionStatusMessage,
	isMcpConnectionStatusEvent,
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionFailure,
	type McpConnectionStatusEvent,
} from "../mcp/startup-events";
import { humanizePlanTitle, type PlanApprovalDetails, resolvePlanTitle } from "../plan-mode/approved-plan";
import {
	isJudgmentBatchProgress,
	JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL,
	type JudgmentBatchProgress,
} from "../eval/judgment-batch-events";
import { onDownloadActivity } from "../downloads/activity";
import {
	BackgroundCompactionHud,
	type ChainProgress,
	ChainProgressHud,
	DownloadActivityHud,
	JudgmentBatchProgressHud,
} from "./progress-hud";
import { autosaveApprovedPlan, planSaveFileName } from "../plan-mode/plan-autosave";
import {
	type PlanPreviousModel,
	resolvePlanModelRestore,
	resolvePlanModelTransition,
} from "../plan-mode/model-transition";
import { planModeToolSet } from "../plan-mode/session-plan-mode";
import guidedGoalInterviewPrompt from "../prompts/goals/guided-goal-interview.md" with { type: "text" };
import planFilenamePrompt from "../prompts/system/plan-filename.md" with { type: "text" };
import planModeApprovedPrompt from "../prompts/system/plan-mode-approved.md" with { type: "text" };
import planModeCompactInstructionsPrompt from "../prompts/system/plan-mode-compact-instructions.md" with { type: "text" };
import {
	type AgentHubRegistry,
	type AgentRecordLike,
	canReviveAgent,
	isAgentTranscriptReadOnly,
	isHubRosterRef,
} from "@oh-my-pi/pi-tui/overlays/agent-hub-types";
import { agentColorHex } from "@oh-my-pi/pi-tui/overlays/agent-identity";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import {
	type IrcClientOpenRequest,
	OperatorIrcClient,
	operatorIrcLogSource,
	registerIrcOperator,
} from "../irc/operator";
import { bindIrcUnreadStatus } from "../irc/client-model";
import { cfgIrcOperatorHandle, DEFAULT_IRC_OPERATOR_HANDLE } from "../irc/settings";
import { executeSend } from "../irc/messaging";
import { registerPersistedSubagents } from "../registry/persisted-agents";
import type { AgentCostSnapshot } from "@oh-my-pi/pi-tui/overlays/agent-hub-projection";
import { isInHubSession, sumSubagentTreeCost } from "./agent-hub-runtime";
import { type ComposerAgentMentionSource, createAgentMentionSource } from "../irc/agent-mentions";
import {
	type AgentSession,
	type AgentSessionEvent,
	type DroppedPrompt,
	type ResolvedRoleModel,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "../session/agent-session";
import type { AgentViewSession } from "../session/agent-session-handle";
import type { CompactMode } from "../session/compact-modes";
import type { ForeignSessionSource } from "../session/foreign-session-store";
import { HistoryStorage } from "../session/history-storage";
import { syncTextPrediction, textPredictionBackend } from "../predict/client";
import { setWordPredictionHost } from "@oh-my-pi/pi-tui/prompt/word-completion";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import { resolveMarkdownLinkHrefs } from "../internal-urls/hyperlink-targets";
import type { ResolveContext } from "../internal-urls/index";
import { modelMentionChipLabel, shiftImageMarkers } from "@oh-my-pi/pi-tui/prompt/composer-attachments";
import { formatQueueShorthand } from "@oh-my-pi/pi-tui/prompt/queue-input";
import { isTranscriptEntry, type SessionContext } from "../session/session-context";
import type { SessionManager } from "../session/session-manager";
import { loadPinnedSessionIds } from "../session/session-pins";
import {
	canAutoCreateWorktree,
	planWorktreeExit,
	removeExitWorktrees,
	type WorktreeExitPlan,
} from "../session/session-worktree";
import type { SessionWorktree } from "../worktree/backend";
import type { ShakeMode } from "../session/shake-types";
import { buildTuiBuiltinSlashCommands, getTuiBuiltinReservedNames } from "../slash-commands/builtin-registry";
import { buildStaticInlineHint } from "../slash-commands/builtin-completions";
import { getToolArgumentCompletions, getToolArgumentInlineHint } from "../slash-commands/tool-arguments";
import { formatCoarseDuration } from "@oh-my-pi/pi-tui/chrome/format";
import { type DictationTarget, MicCursor, type SttCallbacks, STTController, type SttState } from "../stt";
import type { SpaceHoldHandler } from "@oh-my-pi/pi-tui/space-hold";
import { transcribeXaiAudio } from "../stt/xai-stt";
import { XaiSTTController } from "../stt/xai-stt-controller";
import { WakeListener } from "../stt/wake-listener";
import { LocalVoiceMode } from "../stt/local-voice";
import { EventAudioObserver } from "../event-audio/observer";
import { preemptEventAudio } from "../event-audio/activity";
import { SpeechEnhancer } from "../tts/speech-enhancer";
import { resolveRestartCmd } from "../subprocess/worker-client";
import { labelEchoesHandle } from "../task/label";
import { agentTypeBadge, formatTaskId } from "@oh-my-pi/pi-tui/tools/task";
import type { ModelRoleLookup } from "@oh-my-pi/pi-tui/overlays/model-browser";
import {
	AUTO_THINKING,
	type ConfiguredThinkingLevel,
	newSessionThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveConfiguredThinkingLevel,
} from "@oh-my-pi/pi-tui/thinking";
import { capturePage } from "../tools/browser/page-shot";
import { isMCPToolName } from "../tools/builtin-names";
import type { LspStartupServerInfo } from "../tools";
import { resolvePlanFilePath } from "../plan-mode/plan-files";
import { resolveToCwd } from "../tools/path-utils";
import { StreamPublisher } from "../stream/publisher";
import { newRecordingPath, SessionRecorder } from "../stream/recording";
import { StreamRedactor } from "../stream/redactor";
import {
	formatMoreItems,
	FEED_MODEL_BADGE_WIDTH,
	formatFeedModelBadge,
	formatStatusIcon,
	isFeedModelBadgeEnabled,
	previewLine,
	PREVIEW_LIMITS,
	replaceTabs,
	shortenEmbeddedPaths,
	shortenToolArgumentPaths,
	shortenPath,
	TRUNCATE_LENGTHS,
	truncateToWidth,
} from "@oh-my-pi/pi-tui/render/render-utils";
import { setAutoQaConsentHandler } from "../tools/report-tool-issue";
import { type CfgApproval, type CfgChangeRequest, setCfgApprovalHost } from "../internal-urls/cfg-protocol";
import {
	createTodoHudStateData,
	getTodoHudVisibility,
	nextActionableTask,
	TODO_HUD_STATE_CUSTOM_TYPE,
	type TodoHudStateEntryData,
} from "../tools/todo";
import {
	formatPhaseDisplayName,
	isClosedTodo,
	selectCollapsedTodos,
	setActiveTodoDescriptionsProvider,
	todoMatchesAnyDescription,
} from "@oh-my-pi/pi-tui/tools/todo";
import { vocalizer } from "../tts/vocalizer";
import { applyFileLinkSetting, applyHyperlinkSetting, fileHyperlink } from "@oh-my-pi/pi-tui/render/hyperlink";
import { activeShortModelSlugs, setModelIdPrefixSource, shortModelSlugOf } from "@oh-my-pi/pi-tui/render/model-slug";
import {
	extensionLinkClicksAvailable,
	extensionLinksRouted,
	extensionLinksVersion,
	setExtensionLinkPicking,
	setExtensionLinks,
} from "@oh-my-pi/pi-tui/render/extension-links";
import { isNativeRendering, onNativeRenderingChange } from "@oh-my-pi/pi-tui/native/state";
import {
	isTranscriptPresentable,
	messageBlock,
	onTranscriptPresentationRedrawn,
	onTranscriptPresentersChanged,
	PresentedBlock,
	setTranscriptPresenters,
} from "@oh-my-pi/pi-tui/chat/transcript-presentation";
import { renderTreeList } from "@oh-my-pi/pi-tui/render/tree-list";
import { WidthAwareText } from "@oh-my-pi/pi-tui/render/width-aware-text";
import {
	activePhase,
	formatTodoLine,
	renderTodoTree,
	TODO_LINE_BUDGET,
	TodoSection,
	wrapTodoTree,
} from "./side-panel/todo-section";
import { AgentsSection } from "./side-panel/agents-section";
import { IrcSection } from "./side-panel/irc-section";
import { SidePanelController } from "./controllers/side-panel-controller";
import { formatStartupChangelogSummary, type StartupChangelogSelection } from "../utils/changelog";
import { copyToClipboard, readTextFromClipboard } from "../utils/clipboard";
import type { EventBus } from "../utils/event-bus";
import { getEditorCommand, openInEditor } from "../utils/external-editor";
import { openPath } from "../utils/open";
import { resumeCommand } from "../utils/resume-command";
import { getSessionAccentAnsi, getSessionAccentHex } from "@oh-my-pi/pi-tui/theme/session-color";
import { messageHasDisplayableThinking } from "@oh-my-pi/pi-tui/chat/thinking-display";
import type { TokenRateMeter } from "../utils/token-rate";
import {
	type BlockedKind,
	disposeProgramStatus,
	holdBlockedStatus,
	initProgramStatus,
	resendProgramStatus,
	setProgramStatusEnabled,
	setProgramStatusSupported,
	settleStartupRun,
} from "../utils/run-status";
import {
	disposeTerminalTitleState,
	initTerminalTitleState,
	popTerminalTitle,
	pushTerminalTitle,
	reportTernSession,
	setSessionTerminalTitle,
	setTerminalSessionSource,
	setTerminalTitlePullRequest,
	setTerminalTitleSpinnerInterval,
	setTerminalTitleSpinnerStyle,
	setTerminalTitleStateEnabled,
} from "../utils/title-generator";
import {
	aggregateVibeWorkerTokensPerSecond,
	type VibeOwnerScope,
	type VibeParentSession,
	VibeSessionRegistry,
} from "../vibe/runtime";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { setEmbedHost } from "@oh-my-pi/pi-tui/chat/embed-host";
import { setSvgFigureRendering } from "@oh-my-pi/pi-tui/chat/svg-figure";
import { setTableCharts } from "@oh-my-pi/pi-tui/chat/table-chart";
import { setTranscriptActionHandler } from "@oh-my-pi/pi-tui/chat/transcript-actions";
import { StatusNotice } from "@oh-my-pi/pi-tui/chrome/status-notice";
import { ReadToolGroupComponent } from "@oh-my-pi/pi-tui/chat/read-tool-group";
import { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { AttachmentChipsBand } from "@oh-my-pi/pi-tui/prompt/attachment-chips";
import type { BashExecutionComponent } from "@oh-my-pi/pi-tui/chat/bash-execution";
import { ChatBlock, type ChatBlockHost } from "@oh-my-pi/pi-tui/chrome/chat-block";
import { CodexResetFireworksController } from "@oh-my-pi/pi-tui/overlays/codex-reset-fireworks";
import { type ComposerNativeState, CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { DynamicBorder } from "@oh-my-pi/pi-tui/chrome/dynamic-border";
import { EditorTopGap } from "@oh-my-pi/pi-tui/prompt/editor-top-gap";
import { ErrorBannerComponent } from "@oh-my-pi/pi-tui/overlays/error-banner";
import type { EvalExecutionComponent } from "@oh-my-pi/pi-tui/chat/eval-execution";
import type { HookEditorComponent, HookEditorOptions } from "@oh-my-pi/pi-tui/overlays/hook-editor";
import type { HookInputComponent } from "@oh-my-pi/pi-tui/overlays/hook-input";
import type {
	HookSelectorComponent,
	HookSelectorOptionInput,
	HookSelectorSlider,
} from "@oh-my-pi/pi-tui/overlays/hook-selector";
import {
	type PlanReviewAnnotationState,
	PlanReviewOverlay,
	type PlanReviewOverlayChoice,
} from "@oh-my-pi/pi-tui/overlays/plan-review-overlay";
import { PlanSaveOverlay, type PlanSaveOverlayResult } from "@oh-my-pi/pi-tui/overlays/plan-save-overlay";
import { ServedModelTracker } from "@oh-my-pi/pi-tui/chat/served-model-marker";
import { SessionInfoOverlay } from "@oh-my-pi/pi-tui/overlays/session-info-overlay";
import { JobsSheet } from "@oh-my-pi/pi-tui/overlays/jobs-panel";
import { hasSpotlightOriginal, SpotlightSheet } from "@oh-my-pi/pi-tui/overlays/spotlight-sheet";
import type { SpotlightDetails } from "@oh-my-pi/pi-tui/chat/spotlight";
import { readArtifactText } from "../spotlight/sink";
import { SkillMessageComponent } from "@oh-my-pi/pi-tui/chat/skill-message";
import { StatusLineComponent } from "@oh-my-pi/pi-tui/status-line";
import { statusLineHost } from "./status-line-host";
import { stopSharedSpinnerTicker, type ToolExecutionHandle } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { Composer, type ComposerPreferences, type ComposerStatusCache } from "@oh-my-pi/pi-tui/prompt/composer";
import { PINNED_HUD_TOGGLE_ID } from "../task/output-manager";
import { isUserRequestEntry, type TranscriptEntryLike } from "@oh-my-pi/pi-tui/chat/transcript-entry";
import { LinkBrowserComponent, type LinkBrowserDeps } from "@oh-my-pi/pi-tui/overlays/link-browser";
import {
	TranscriptCopyModeComponent,
	type TranscriptCopyModeDeps,
} from "@oh-my-pi/pi-tui/overlays/transcript-copy-mode";
import { getAssistantMessageLinkTargets } from "@oh-my-pi/pi-tui/prompt/interactive-context-helpers";
import { setMagicKeywords } from "@oh-my-pi/pi-tui/prompt/magic-keywords";
import { MAGIC_KEYWORDS } from "./magic-keywords";
import { sharedComposerCache } from "@oh-my-pi/pi-tui/prompt/composer-cache";
import { BtwController } from "./controllers/btw-controller";
import { CleanseCommandController } from "./controllers/cleanse-command-controller";
import { CommandController } from "./controllers/command-controller";
import { EventController } from "./controllers/event-controller";
import { ExtensionUiController } from "./controllers/extension-ui-controller";
import { InputController } from "./controllers/input-controller";
import {
	type LiveInputDestination,
	LiveCommandController,
	type LiveSubmitRoute,
} from "./controllers/live-command-controller";
import { MCPCommandController } from "./controllers/mcp-command-controller";
import { OmfgController } from "./controllers/omfg-controller";
import { type MenuHost, type MenuKind, SelectorController } from "./controllers/selector-controller";
import { SessionFocusController } from "./controllers/session-focus-controller";
import { SSHCommandController } from "./controllers/ssh-command-controller";
import { TanCommandController } from "./controllers/tan-command-controller";
import { IssueCommandController } from "./controllers/issue-command-controller";
import { TodoCommandController } from "./controllers/todo-command-controller";
import { imageReferenceHyperlink, setImageBlobWriter } from "@oh-my-pi/pi-tui/prompt/image-references";
import { describeLoopCondition, evaluateLoopCondition, type LoopConditionVerdict } from "./loop-condition";
import {
	consumeLoopLimitIteration,
	createLoopLimitRuntime,
	describeLoopLimit,
	describeLoopLimitRuntime,
	isLoopDurationExpired,
	isLoopLimitExhausted,
	parseLoopArgs,
	type LoopLimitConfig,
} from "./loop-limit";
import type { LoopConditionConfig, LoopLimitRuntime } from "@oh-my-pi/pi-tui/status-line/loop";
import { OAuthManualInputManager } from "./oauth-manual-input";
import { formatPersistenceNotice } from "./persistence-failure";
import { resolveComposerHint } from "@oh-my-pi/pi-tui/prompt/composer-hints";
import { hintUsage } from "../utils/usage-counter";
import {
	getInspectableSubagentCount,
	getRunningSubagentBadgeAgentIds,
	getRunningSubagentBadgeRegistry,
} from "@oh-my-pi/pi-tui/overlays/running-subagent-badge";
import { type ObservableSession, SessionObserverRegistry } from "@oh-my-pi/pi-tui/overlays/session-observer-registry";
import { createSessionTeardown, type SessionTeardown } from "./session-teardown";
import { sanitizeStatusText } from "@oh-my-pi/pi-tui/chrome/shared";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "./skill-command";
import { clearMermaidCache } from "@oh-my-pi/pi-tui/theme/mermaid-cache";
import { type ShimmerPalette, shimmerEnabled, shimmerText } from "@oh-my-pi/pi-tui/theme/shimmer";
import type { Theme } from "@oh-my-pi/pi-tui/theme";
import {
	getEditorTheme,
	getMarkdownTheme,
	onTerminalAppearanceChange,
	onThemeChange,
	setMarkdownColorful,
	setMarkdownMermaidRendering,
	setSymbolPreset,
	startMacOSAppearanceReprobeFallback,
	theme,
	warmHighlighter,
} from "@oh-my-pi/pi-tui/theme";
import { getSlashCommandTypeIcon } from "@oh-my-pi/pi-tui/theme/tui-adapters";
import type {
	AgentHubOpenOptions,
	CompactionQueuedMessage,
	ComposerOwner,
	InteractiveModeContext,
	InteractiveModeInitOptions,
	InteractiveSelectorDialogOptions,
	RenderInitialMessagesOptions,
	RenderSessionContextOptions,
	ResumeSessionOptions,
	ShowStatusOptions,
	SubmittedUserInput,
	YieldCompaction,
} from "./types";
import type { TodoItem, TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import type { ConversationPosition } from "./utils/conversation-position";
import { materializeImageChipLinks, UiHelpers } from "./utils/ui-helpers";

import {
	askTimeoutMs,
	cfgAutocompleteMaxVisible,
	cfgComposerPredictionAlternatives,
	cfgComposerPredictions,
	cfgComposerShape,
	cfgComposerTokenRate,
	cfgDisplayAdvisorCollapsedLines,
	cfgDisplayCacheMissMarker,
	cfgDisplayCollapseCompacted,
	cfgDisplayHideToolActivity,
	cfgDisplayPinnedAgents,
	cfgLanguage,
	cfgSidebarAgentAutoscroll,
	cfgSidebarAgentFilters,
	cfgSidebarAgentOrder,
	cfgSidebarEnabled,
	cfgSidebarSide,
	cfgSidebarSplitAt,
	cfgSidebarView,
	cfgSidebarWidthMax,
	cfgSidebarWidthColumns,
	cfgSidebarWidthMin,
	cfgSidebarWidthRatio,
	cfgDisplayShellVisualization,
	cfgDisplayShowTokenUsage,
	cfgDisplayShowTurnTime,
	cfgDisplayShortModelSlugs,
	cfgDisplaySubagentLivePreview,
	cfgGitEnabled,
	cfgLoopConditionTimeoutMs,
	cfgLoopMode,
	cfgMagicKeywordsEnabled,
	cfgRecapEnabled,
	cfgRecapIdleSeconds,
	cfgShowHardwareCursor,
	cfgSpellingAutocomplete,
	cfgSpellingAutocorrect,
	cfgSpellingTypoDetection,
	cfgStartupBranding,
	cfgStartupChangelogMode,
	cfgStartupQuiet,
	cfgStatusLineCompactThinkingLevel,
	cfgStatusLineContextLine,
	cfgStatusLineLeftSegments,
	cfgStatusLinePreset,
	cfgStatusLineRightSegments,
	cfgStatusLineSegmentOptions,
	cfgStatusLineSeparator,
	cfgStatusLineSessionAccent,
	cfgStatusLineShowHookStatus,
	cfgStatusLineTransparent,
	cfgSymbolPreset,
	cfgTerminalProgramStatus,
	cfgTerminalImageProtocol,
	cfgTerminalShowImages,
	cfgTuiHyperlinks,
	cfgTuiImeSafeCursor,
	cfgTuiMaxInlineImages,
	cfgTuiAutoGraph,
	cfgTuiMouse,
	cfgTuiColorfulMarkdown,
	cfgTuiRenderMermaid,
	cfgTuiRenderEmbeds,
	cfgTuiRenderSvg,
	cfgTuiResizeScrollback,
	cfgTuiTextSizing,
	cfgTuiTight,
	cfgTuiTitleSpinner,
	cfgMotionResolved,
	cfgTuiTitleState,
	cfgTuiVimMode,
	cfgTuiVimModeDisplay,
	cfgTuiVimShowCommand,
	cfgTuiVimStartMode,
	cfgTuiVimYankToClipboard,
} from "./settings";
import { cfgTasksTodoClearDelay } from "../tools/settings";
import { cfgWorktreeOnExit, cfgWorktreeOnStart } from "../task/settings";
import { cfgExpandThinkingBlocks, cfgProseOnlyThinking } from "../session/settings";
import { cfgDefaultThinkingLevel, cfgHideThinkingBlock } from "../session/settings";
import { cfgCycleOrder, cfgModelRoles } from "../config/model-settings";
import { cfgExtensionHandlersModeControl } from "../extensibility/settings";
import { cfgGoalContinuationModes, cfgGoalEnabled } from "../goals/settings";
import { goalContinuationActivity, goalFromModeData } from "../goals/state";
import { cfgPlanDefaultOnStartup, cfgPlanEnabled } from "../plan-mode/settings";
import { cfgStreamRedactPatterns } from "../stream/settings";
import {
	cfgSttEnabled,
	cfgSttLanguage,
	cfgWakeEnabled,
	cfgWakeSilenceMs,
	cfgWakeSpeechSensitivity,
	cfgWakeCancelMs,
	cfgWakeEndWord,
	cfgWakeChirpPath,
	cfgWakeContinueChirpPath,
	cfgWakeEndChirpPath,
	cfgWakePlaybackTailMs,
} from "../stt/settings";
import { combine, type SettingValueOf } from "../config/registry";
import { cfgAdvisorEnabled, cfgAdvisorMaxNotesPerUpdate } from "../advisor/settings";
import { cfgExtensionAssistantTextRenderers, cfgExtensionTranscriptPresenters } from "../extensibility/settings";
import { cfgTierAdvisor } from "../session/settings";
import {
	cfgCompactionEnabled,
	cfgCompactionIdleEnabled,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionIdleTimeoutSeconds,
	cfgCompactionMethodOrder,
} from "../session/context-settings";

/**
 * Settings with live interactive-UI side effects, keyed by id. One coalesced listener applies
 * them (`InteractiveMode.#applyUiSettingChanges`) so a bulk reload rebuilds the transcript once.
 */
const cfgLiveUiSettings = combine({
	language: cfgLanguage,
	showHardwareCursor: cfgShowHardwareCursor,
	startupBranding: cfgStartupBranding,
	"tui.maxInlineImages": cfgTuiMaxInlineImages,
	"tui.resizeScrollback": cfgTuiResizeScrollback,
	"tui.imeSafeCursor": cfgTuiImeSafeCursor,
	autocompleteMaxVisible: cfgAutocompleteMaxVisible,
	"spelling.typoDetection": cfgSpellingTypoDetection,
	"spelling.autocomplete": cfgSpellingAutocomplete,
	"spelling.autocorrect": cfgSpellingAutocorrect,
	"composer.shape": cfgComposerShape,
	"tui.vimMode": cfgTuiVimMode,
	"tui.vimModeDisplay": cfgTuiVimModeDisplay,
	"tui.vimShowCommand": cfgTuiVimShowCommand,
	"tui.vimStartMode": cfgTuiVimStartMode,
	"display.pinnedAgents": cfgDisplayPinnedAgents,
	"sidebar.enabled": cfgSidebarEnabled,
	"sidebar.side": cfgSidebarSide,
	"sidebar.width.ratio": cfgSidebarWidthRatio,
	"sidebar.width.min": cfgSidebarWidthMin,
	"sidebar.width.max": cfgSidebarWidthMax,
	"sidebar.width.columns": cfgSidebarWidthColumns,
	"sidebar.splitAt": cfgSidebarSplitAt,
	"sidebar.view": cfgSidebarView,
	"sidebar.agents.autoscroll": cfgSidebarAgentAutoscroll,
	"sidebar.agents.filters": cfgSidebarAgentFilters,
	"sidebar.agents.order": cfgSidebarAgentOrder,
	"display.subagentLivePreview": cfgDisplaySubagentLivePreview,
	"display.shortModelSlugs": cfgDisplayShortModelSlugs,
	"compaction.idleEnabled": cfgCompactionIdleEnabled,
	"compaction.idleThresholdTokens": cfgCompactionIdleThresholdTokens,
	"compaction.idleTimeoutSeconds": cfgCompactionIdleTimeoutSeconds,
	"recap.enabled": cfgRecapEnabled,
	"recap.idleSeconds": cfgRecapIdleSeconds,
	"composer.predictions": cfgComposerPredictions,
	"composer.predictionAlternatives": cfgComposerPredictionAlternatives,
	"compaction.enabled": cfgCompactionEnabled,
	"compaction.methodOrder": cfgCompactionMethodOrder,
	"display.hideToolActivity": cfgDisplayHideToolActivity,
	"display.shellVisualization": cfgDisplayShellVisualization,
	"terminal.showImages": cfgTerminalShowImages,
	"terminal.imageProtocol": cfgTerminalImageProtocol,
	"terminal.programStatus": cfgTerminalProgramStatus,
	hideThinkingBlock: cfgHideThinkingBlock,
	proseOnlyThinking: cfgProseOnlyThinking,
	expandThinkingBlocks: cfgExpandThinkingBlocks,
	"display.advisorCollapsedLines": cfgDisplayAdvisorCollapsedLines,
	"display.cacheMissMarker": cfgDisplayCacheMissMarker,
	"display.collapseCompacted": cfgDisplayCollapseCompacted,
	"display.showTokenUsage": cfgDisplayShowTokenUsage,
	"display.showTurnTime": cfgDisplayShowTurnTime,
	"tui.colorfulMarkdown": cfgTuiColorfulMarkdown,
	"tui.renderMermaid": cfgTuiRenderMermaid,
	"tui.renderSvg": cfgTuiRenderSvg,
	"tui.renderEmbeds": cfgTuiRenderEmbeds,
	"extensionRenderers.assistantText": cfgExtensionAssistantTextRenderers,
	"extensionRenderers.transcriptPresenters": cfgExtensionTranscriptPresenters,
	"tui.autoGraph": cfgTuiAutoGraph,
	"tui.textSizing": cfgTuiTextSizing,
	"tui.tight": cfgTuiTight,
	"tui.hyperlinks": cfgTuiHyperlinks,
	"tui.titleState": cfgTuiTitleState,
	"tui.titleSpinner": cfgTuiTitleSpinner,
	motion: cfgMotionResolved,
	"statusLine.preset": cfgStatusLinePreset,
	"statusLine.leftSegments": cfgStatusLineLeftSegments,
	"statusLine.rightSegments": cfgStatusLineRightSegments,
	"statusLine.separator": cfgStatusLineSeparator,
	"statusLine.showHookStatus": cfgStatusLineShowHookStatus,
	"statusLine.sessionAccent": cfgStatusLineSessionAccent,
	"statusLine.transparent": cfgStatusLineTransparent,
	"statusLine.segmentOptions": cfgStatusLineSegmentOptions,
	"statusLine.compactThinkingLevel": cfgStatusLineCompactThinkingLevel,
	"statusLine.contextLine": cfgStatusLineContextLine,
	"git.enabled": cfgGitEnabled,
	"advisor.enabled": cfgAdvisorEnabled,
	"advisor.maxNotesPerUpdate": cfgAdvisorMaxNotesPerUpdate,
	"tier.advisor": cfgTierAdvisor,
});
type LiveUiSettings = SettingValueOf<typeof cfgLiveUiSettings>;

const STILL_CLOSING_DELAY_MS = 3_000;
const CLOSE_CANCELLED = Symbol("operator cancelled close");
const JUDGMENT_BATCH_PROGRESS_RETAIN_MS = 1_000;
/** Startup emits several status-bar changes within a second; persist only the settled one. */
const COMPOSER_STATUS_PERSIST_DELAY_MS = 1_000;
/** Status-line slot of the link-hint mode prompt; the `omp:` prefix keeps it apart from extension keys. */
const LINK_HINT_STATUS_KEY = "omp:link-hints";
const DEFAULT_WORKING_MESSAGE = () => translate("overlays.interactive_mode.working");
/** Native working-message shimmer under a session accent: the hue itself is the terminal's `accent`. */
const NATIVE_ACCENT_SHIMMER: ShimmerPalette = { low: "dim", mid: "accent", high: "accent", bold: true };

interface WorkingMessageAccent {
	main: string;
	dim: string;
	/**
	 * Interned shimmer palette for this accent so `compile()` inside
	 * `shimmerText` sees a stable palette object between animation ticks.
	 * A fresh palette literal every frame guaranteed a cache miss on the
	 * Symbol-keyed compiled-ANSI slot and forced `resolveTierAnsi` to walk
	 * every tier open/close for the ~30fps loader redraw (issue #4377).
	 */
	palette?: ShimmerPalette;
}

interface WorkingMessageAccentCacheKey {
	sessionName: string | undefined;
	accentSurfaceLuminance: number | undefined;
	sessionAccentEnabled: boolean;
}

function renderWorkingMessage(message: string, accent?: WorkingMessageAccent): string {
	if (!accent) return shimmerText(message, theme);
	accent.palette ??= {
		low: "dim",
		mid: { ansi: accent.main },
		high: { ansi: accent.main },
		bold: true,
	};
	return shimmerText(message, theme, accent.palette);
}

const EDITOR_MAX_HEIGHT_MIN = 6;
const EDITOR_MAX_HEIGHT_MAX = 18;
const EDITOR_RESERVED_ROWS = 12;
const EDITOR_FALLBACK_ROWS = 24;
const EDITOR_MIN_CHROME_ROWS = 4; // rows reserved for transcript + status on small terms
const EDITOR_MIN_RENDERED_ROWS = 3; // bordered editor floor: top+bottom border + 1 content row

/**
 * Editor max-height cap for a terminal of `terminalRows` rows.
 *
 * Roomy terminals get the comfortable [6, 18] band. Small terminals shrink the
 * cap so the editor leaves at least EDITOR_MIN_CHROME_ROWS rows for the
 * transcript + status line. The editor is bordered, so it never renders fewer
 * than EDITOR_MIN_RENDERED_ROWS rows; once the terminal is too small for both
 * (terminalRows < EDITOR_MIN_RENDERED_ROWS + EDITOR_MIN_CHROME_ROWS) the cap is
 * pinned to that floor — returning a smaller number would not shrink the editor
 * any further, it would only misreport the rows it actually occupies.
 */
export function computeEditorMaxHeight(terminalRows: number): number {
	const rows = Number.isFinite(terminalRows) && terminalRows > 0 ? terminalRows : EDITOR_FALLBACK_ROWS;
	const comfortable = Math.max(EDITOR_MAX_HEIGHT_MIN, Math.min(EDITOR_MAX_HEIGHT_MAX, rows - EDITOR_RESERVED_ROWS));
	return Math.max(EDITOR_MIN_RENDERED_ROWS, Math.min(comfortable, rows - EDITOR_MIN_CHROME_ROWS));
}

const LIVE_DESTINATION_LABELS: Record<LiveInputDestination, string> = {
	get primary() {
		return translate("overlays.interactive_mode.main_agent");
	},
	get voice() {
		return translate("overlays.interactive_mode.voice_agent");
	},
	get both() {
		return translate("overlays.interactive_mode.main_voice_agents");
	},
};

type GoalSubcommand = "set" | "show" | "pause" | "resume" | "drop" | "budget";

const GOAL_SUBCOMMANDS = new Set<GoalSubcommand>(["set", "show", "pause", "resume", "drop", "budget"]);
const PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT = 95;
const PLAN_SAVE_TITLE_LINE_LIMIT = 6;

function planSaveTitleExcerpt(planContent: string): string {
	return planContent
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean)
		.slice(0, PLAN_SAVE_TITLE_LINE_LIMIT)
		.join("\n");
}

function parseGoalSubcommand(args: string): {
	sub: GoalSubcommand | undefined;
	rest: string;
} {
	const trimmed = args.trim();
	if (!trimmed) return { sub: undefined, rest: "" };
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return { sub: undefined, rest: trimmed };
	const first = match[1].toLowerCase();
	if (GOAL_SUBCOMMANDS.has(first as GoalSubcommand)) {
		return { sub: first as GoalSubcommand, rest: match[2]?.trim() ?? "" };
	}
	return { sub: undefined, rest: trimmed };
}

function formatContextTokenCount(value: number): string {
	return formatNumber(Math.max(0, Math.round(value))).toLowerCase();
}

function hasAssistantToolCall(message: AgentMessage): boolean {
	return message.role === "assistant" && message.content.some(block => block.type === "toolCall");
}

/**
 * Reads a tool-name snapshot out of a persisted `mode_change` payload. Session
 * files are user-editable and survive across versions, so anything that is not
 * a plain array of strings is treated as absent rather than trusted.
 */
function readPersistedToolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	if (!value.every(name => typeof name === "string")) return undefined;
	return value as string[];
}

export function shouldEnterPlanModeOnStartup(
	sessionManager: Pick<SessionManager, "buildSessionContext" | "getEntries">,
	sessionSettings: Settings,
): boolean {
	const hasConversationContext = sessionManager.buildSessionContext().messages.length > 0;
	const hasExplicitMode = sessionManager.getEntries().some(entry => entry.type === "mode_change");
	return (
		!hasConversationContext &&
		!hasExplicitMode &&
		cfgPlanDefaultOnStartup.get(sessionSettings) &&
		cfgPlanEnabled.get(sessionSettings)
	);
}

/** Options for creating an InteractiveMode instance (for future API use) */
export interface InteractiveModeOptions {
	/** Providers that were migrated during startup */
	migratedProviders?: string[];
	/** Warning message if model fallback occurred */
	modelFallbackMessage?: string;
	/** Initial message to send */
	initialMessage?: string;
	/** Initial images to include with the message */
	initialImages?: ImageContent[];
	/** Additional initial messages to queue */
	initialMessages?: string[];
}

export const TODO_COMPACT_TERMINAL_ROWS_THRESHOLD = 18;

/** Holds mutable HUD and editor-adjacent chrome outside transcript history. */
class AnchoredLiveContainer extends Container {}

/**
 * The activity line with nothing to show and no tray to seat: the line without its role. It stays a
 * row, as the line is, so the host keeps one element as the line comes and goes; a kind change makes
 * the host drop the element and draw a new one, losing what it drew into it (a tray host's dots).
 */
const EMPTY_STATUS: NativeNode = row([], { align: "center", gap: "sm" });
/** The activity line with nothing in it: on a tray host it stays while the tray has cards, the host's seat for them. */
const EMPTY_ACTIVITY: NativeNode = row([], { role: "omp.hud.activity", align: "center", gap: "sm" });

/** Renders through an ANSI component and describes as a node built alongside it. */
class DescribedComponent implements Component {
	constructor(
		readonly inner: Component,
		readonly native: NativeNode,
	) {}

	render(width: number): readonly string[] {
		return this.inner.render(width);
	}

	describe(): NativeNode {
		return this.native;
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}
}

/** Keep queued operator output from pushing a live voice caption and the primary stream off-screen. */
class PendingLiveOutputContainer extends AnchoredLiveContainer {
	constructor(private readonly mode: InteractiveMode) {
		super();
	}

	override render(width: number): readonly string[] {
		const rows = super.render(width);
		if (this.mode.liveTranscriptContainer.children.length === 0 || rows.length <= PREVIEW_LIMITS.COLLAPSED_LINES) {
			return rows;
		}
		const hidden = rows.length - PREVIEW_LIMITS.COLLAPSED_LINES;
		return [
			theme.fg("dim", translate("overlays.interactive_mode.operator_hidden_rows", { hidden: `${hidden}` })),
			...rows.slice(-PREVIEW_LIMITS.COLLAPSED_LINES),
		];
	}
}
class TodoHudContainer extends AnchoredLiveContainer {
	constructor(private readonly mode: InteractiveMode) {
		super();
	}

	override render(width: number): readonly string[] {
		if (this.mode.isCompactTodoMode()) {
			return [];
		}
		// The docked Todo view shows the list for this frame.
		if (this.mode.sidePanel.dockedView === "todo") return [];
		return super.render(width);
	}
}

/** The pinned subagents list; the docked Agents view replaces it for the frame it shows. */
class SubagentHudContainer extends AnchoredLiveContainer {
	constructor(private readonly mode: InteractiveMode) {
		super();
	}

	override render(width: number): readonly string[] {
		if (this.mode.sidePanel.dockedView === "agents") return [];
		return super.render(width);
	}
}

/**
 * Native-only dock row (§8.1), right-aligned above the activity line, holding
 * the running-work counter: one pill with an agents segment and a
 * background-jobs segment. ANSI renders the pinned agent list in its own
 * container and the agent and job counts in the status line, so this row
 * renders nothing.
 */
class HudPillsRow implements Component {
	constructor(private readonly mode: InteractiveMode) {}

	render(): readonly string[] {
		return [];
	}

	/** A host with the tray shows running work there instead: the row describes nothing. */
	describe(cx: DescribeContext): NativeNode {
		return cx.feature("tray") ? TRAY_HOST_HUD : this.mode.describeHudPills();
	}

	/** A click on the agents segment opens the agent hub; one on the jobs segment, the jobs sheet. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (event.type !== "action") return;
		if (event.act === "agents.open") this.mode.showAgentHub();
		else if (event.act === "jobs.open") this.mode.showJobsSheet();
	}
}

/** The HUD pills row on a host that draws the tray: hidden, as with nothing running. */
const TRAY_HOST_HUD: NativeNode = row([], { role: "omp.hud", justify: "end", hidden: true });

/** A described counter segment with the count it shows, so an unchanged count reuses the node. */
interface RunningSegment {
	readonly running: number;
	readonly node: NativeNode;
}

/** What a counter segment shows and the action a click on it sends to {@link HudPillsRow}. */
interface RunningSegmentSpec {
	/** Sibling key in the counter: the segment keeps its id, and skips its entrance, as the count changes. */
	readonly key: string;
	readonly icon: string;
	readonly tone: "accent" | "warning";
	/** Singular noun the hover label reads with (`1 job running`, `2 jobs running`). */
	readonly noun: string;
	/** Keyboard route to the same sheet, appended to the hover label. */
	readonly shortcut: string;
	readonly act: string;
}

/** The agents segment with the session's inspectable agent count it was described from. */
interface AgentsSegment extends RunningSegment {
	readonly inSession: number;
}

/**
 * The running count while subagents run; once none do, a muted icon while the
 * session still has agents the hub can inspect (finished, parked, killed), so
 * the click into the hub outlives the last running subagent. Undefined when
 * the session has none.
 */
function agentsSegment(
	prev: AgentsSegment | undefined,
	running: number,
	inSession: number,
	spec: RunningSegmentSpec,
): AgentsSegment | undefined {
	if (running > 0) {
		return prev?.running === running ? prev : { running, inSession, node: describeRunningSegment(spec, running) };
	}
	if (inSession === 0) return undefined;
	if (prev?.running === 0 && prev.inSession === inSession) return prev;
	return { running: 0, inSession, node: describeIdleAgentsSegment(spec, inSession) };
}

/** The idle agents segment: a muted icon, no count; the hover label says how many agents the hub holds. */
function describeIdleAgentsSegment(spec: RunningSegmentSpec, inSession: number): NativeNode {
	const label = translate("overlays.interactive_mode.none_running_session", {
		noun: `${spec.noun}`,
		inSession: `${inSession}`,
	});
	return node(
		"row",
		{
			role: "omp.hud.seg",
			gap: "xs",
			align: "center",
			title: `${label}  ${spec.shortcut}`,
			aria: label,
			actions: { click: spec.act },
		},
		[node("icon", { name: spec.icon, tone: "muted" }, undefined, "icon")],
		spec.key,
	);
}

/** The background-jobs segment of the running-work counter. */
const JOBS_SEGMENT: RunningSegmentSpec = {
	key: "jobs",
	icon: "job",
	tone: "warning",
	noun: "job",
	shortcut: "/jobs",
	act: "jobs.open",
};

/** The jobs segment with the widgets it was described from (`id:updatedAt:state` per widget) and their view refs. */
interface JobsSegment extends RunningSegment {
	readonly widgets: string;
	readonly views: readonly JobWidgetView[];
}

/**
 * `prev` while it still shows `running` jobs and the same widget data, else a
 * fresh jobs segment; undefined when nothing runs.
 */
function jobsSegment(
	prev: JobsSegment | undefined,
	running: number,
	entries: readonly JobWidgetEntry[],
): JobsSegment | undefined {
	if (running === 0) return undefined;
	let widgets = "";
	for (const entry of entries) widgets += `${entry.id}:${entry.view.updatedAt}:${entry.view.state};`;
	// A refresh recomputes the view from the wall clock (rate decay) even when no data moved, swapping each
	// `view` for a fresh object; the refs see that, the fields above do not.
	const views = entries.map(entry => entry.view);
	if (prev?.running === running && prev.widgets === widgets && sameItems(prev.views, views)) return prev;
	const described =
		entries.length > 0 ? describeJobsSegment(running, entries) : describeRunningSegment(JOBS_SEGMENT, running);
	return { running, widgets, views, node: described };
}

/**
 * The jobs segment while jobs draw widgets: the count, then the freshest
 * widget's headline and a mini spark of its primary series. The hover label
 * lists every widget on its own line; the hover card stacks their compact
 * widgets.
 */
function describeJobsSegment(running: number, entries: readonly JobWidgetEntry[]): NativeNode {
	const label = translate("overlays.interactive_mode.jobs_running", {
		running: `${running}`,
		noun: `${JOBS_SEGMENT.noun}`,
		plural: `${running === 1 ? "" : "s"}`,
	});
	const latest = latestJobWidget(entries)?.view;
	const glance = latest && jobWidgetGlance(latest);
	const spark = latest && describeJobWidgetMiniSpark(latest);
	const title = [
		`${label}  ${JOBS_SEGMENT.shortcut}`,
		...entries.map(entry => `${entry.id}  ${jobWidgetSummary(entry.view)}`),
	].join("\n");
	const hovercard = describeJobWidgetsHovercard(entries);
	return node(
		"row",
		{
			role: "omp.hud.seg",
			gap: "xs",
			align: "center",
			title,
			aria: label,
			actions: { click: JOBS_SEGMENT.act },
			...(hovercard ? { hovercard } : {}),
		},
		compact([
			node("icon", { name: JOBS_SEGMENT.icon, tone: JOBS_SEGMENT.tone }, undefined, "icon"),
			node("text", { spans: [span(String(running), "num")], wrap: "none" }, undefined, "count"),
			glance &&
				node(
					"text",
					{
						role: "omp.hud.glance",
						spans: jobWidgetGlanceSpans({ text: glance.text, ...(glance.trend ? { trend: glance.trend } : {}) }),
						wrap: "none",
					},
					undefined,
					"glance",
				),
			spark && keyed(spark, "spark"),
		]),
		JOBS_SEGMENT.key,
	);
}

/** One counter segment: a tinted icon and the bare count; the words live in the hover label. */
function describeRunningSegment(spec: RunningSegmentSpec, running: number): NativeNode {
	const label = translate("overlays.interactive_mode.segment_running", {
		running: `${running}`,
		noun: `${spec.noun}`,
		plural: `${running === 1 ? "" : "s"}`,
	});
	return node(
		"row",
		{
			role: "omp.hud.seg",
			gap: "xs",
			align: "center",
			title: `${label}  ${spec.shortcut}`,
			aria: label,
			actions: { click: spec.act },
		},
		[
			node("icon", { name: spec.icon, tone: spec.tone }, undefined, "icon"),
			node("text", { spans: [span(String(running), "num")], wrap: "none" }, undefined, "count"),
		],
		spec.key,
	);
}

/** The ask waiting above the composer; in rows a blank row parts it from the working row under it. */
class AskContainer extends AnchoredLiveContainer {
	override render(width: number): readonly string[] {
		const lines = super.render(width);
		return lines.length > 0 ? [...lines, ""] : lines;
	}
}

class StatusHudContainer extends AnchoredLiveContainer {
	constructor(private readonly mode: InteractiveMode) {
		super();
	}

	override describe(cx: DescribeContext): NativeNode {
		const idle = this.#idle();
		return this.mode.describeStatusHud(idle ? [idle] : this.children, cx);
	}

	override render(width: number): readonly string[] {
		const lines = this.#renderLines(width);
		this.mode.statusRowOccupied = lines.length > 0;
		return lines;
	}

	/** A background compaction's working row, shown in place of nothing: any child of the row outranks it. */
	#idle(): Loader | undefined {
		return this.children.length === 0 ? this.mode.backgroundCompaction.idleRow() : undefined;
	}

	#renderLines(width: number): readonly string[] {
		const idle = this.#idle();
		const childLines = idle ? idle.render(width) : super.render(width);
		if (!this.mode.isCompactTodoMode()) {
			if (childLines.length === 0) {
				const idle = this.mode.renderIdleStatusHud(width);
				if (idle) return idle;
			}
			return childLines;
		}
		return this.mode.renderCompactStatusLine(width, childLines);
	}
}

/**
 * Preview of the command panels queued while the agent streams, rendered above
 * the editor so `/usage` and friends answer immediately mid-turn.
 *
 * Capped in height: the panels are shown in full in the transcript at the next
 * settle, so the preview only has to answer the question, not reproduce the
 * whole report. Rendering is delegated to the real panels at the real width, so
 * the preview cannot drift from what eventually lands in the transcript.
 */
class DeferredCommandPreview implements Component {
	#native: NativeNode | undefined;

	constructor(
		private readonly items: readonly Component[],
		private readonly maxRows: number,
		private readonly commandCount: number,
	) {}

	/** The real panels, clamped to the preview height, then the queued-output note. */
	describe(): NativeNode {
		const queued =
			this.commandCount === 1
				? translate("overlays.interactive_mode.one_command_output")
				: translate("overlays.interactive_mode.command_outputs", { commandCount: `${this.commandCount}` });
		this.#native ??= col(
			[
				col(this.items, { max: { h: `${this.maxRows}lines` } }),
				text([
					span(translate("overlays.interactive_mode.outputs_full_transcript", { queued: `${queued}` }), "dim"),
				]),
			],
			{ role: "omp.hud.deferred" },
		);
		return this.#native;
	}

	render(width: number): readonly string[] {
		const rows: string[] = [];
		for (const item of this.items) rows.push(...item.render(width));
		const queued =
			this.commandCount === 1
				? translate("overlays.interactive_mode.one_command_output_repeat")
				: translate("overlays.interactive_mode.command_outputs_repeat", { commandCount: `${this.commandCount}` });
		if (rows.length <= this.maxRows) {
			rows.push(
				theme.fg(
					"dim",
					translate("overlays.interactive_mode.outputs_repeated_transcript", { queued: `${queued}` }),
				),
			);
			return rows;
		}
		const shown = rows.slice(0, Math.max(1, this.maxRows - 1));
		const hidden = rows.length - shown.length;
		shown.push(
			theme.fg(
				"dim",
				translate("overlays.interactive_mode.more_rows_full", { hidden: `${hidden}`, queued: `${queued}` }),
			),
		);
		return shown;
	}
}

/** Never shrink the queued-output preview below this, even on a short terminal. */
const DEFERRED_PREVIEW_MIN_ROWS = 6;
/** Ceiling for the preview as a share of the viewport, so the prompt stays visible. */
const DEFERRED_PREVIEW_VIEWPORT_FRACTION = 0.4;

/** How long the ctrl+p model-role cycle chip track lingers above the editor
 *  before it auto-clears, mirroring the todo HUD's auto-clear timer. */
const MODEL_CYCLE_TRACK_CLEAR_MS = 4000;

/** Active subagent sessions the anchored HUD jump-lists, sync or detached. Slots follow registry order. */
function isHudSubagent(session: ObservableSession): boolean {
	return session.kind === "subagent" && session.status === "active";
}

/**
 * Anchored subagent HUD block with its visible session order, so click-to-focus
 * can map a rendered row back to its agent. Row 0 is the leading blank, row 1
 * the title; item rows follow in `order`; the overflow summary maps nowhere.
 * The expander row (when `layoutPinnedHud` shows one) resolves to the toggle
 * sentinel, which the click router handles before any registry lookup.
 * Rendering delegates to the same `Text` mount as before, so output bytes are
 * unchanged — only the row map is new. Long rows wrap inside `Text` (content
 * is two cells narrower than the terminal), so the map is built on the first
 * click after rendering at a new width or width configuration: continuation
 * rows belong to the agent (or toggle) whose logical row started them.
 */
export class SubagentHudComponent implements Component {
	readonly #text: Text;
	#lines: readonly string[];
	#order: readonly string[];
	#toggleLine: number | undefined;
	#physicalOwner?: (string | undefined)[];
	#renderedWidth?: number;
	#renderedRows = 0;
	#renderedWidthConfigEpoch?: number;
	constructor(lines: readonly string[], order: readonly string[], toggleRow?: number) {
		this.#text = new Text(lines.join("\n"), 1, 0);
		this.#lines = lines;
		this.#order = order;
		this.#toggleLine = toggleRow;
	}

	/** Repaint in place with a new view; the click map rebuilds lazily. */
	update(lines: readonly string[], order: readonly string[], toggleRow: number | undefined): void {
		this.#order = order;
		this.#toggleLine = toggleRow;
		this.#text.setText(lines.join("\n"));
		this.#lines = lines;
		this.#physicalOwner = undefined;
	}
	render(width: number): readonly string[] {
		const rows = this.#text.render(width);
		const widthConfigEpoch = getWidthConfigEpoch();
		if (
			this.#renderedWidth !== width ||
			this.#renderedRows !== rows.length ||
			this.#renderedWidthConfigEpoch !== widthConfigEpoch
		) {
			this.#physicalOwner = undefined;
		}
		this.#renderedWidth = width;
		this.#renderedRows = rows.length;
		this.#renderedWidthConfigEpoch = widthConfigEpoch;
		return rows;
	}
	getClickAgentAtRow(row: number): string | undefined {
		if (row < 0 || row >= this.#renderedRows || this.#renderedWidth === undefined) return undefined;
		if (!this.#physicalOwner) {
			if (this.#renderedWidthConfigEpoch !== getWidthConfigEpoch()) return undefined;
			this.#rebuildHitMap(this.#renderedWidth, this.#renderedRows);
		}
		return this.#physicalOwner?.[row];
	}
	// Native wrap splits paragraphs independently, so per-line wrapped
	// heights compose exactly to the rendered row count. A length mismatch
	// means the wrap contract drifted: fall back to one row per line (the
	// old mapping) rather than misrouting clicks.
	#rebuildHitMap(width: number, renderedRows: number): void {
		const contentWidth = Math.max(1, width - getPaddingX(1) * 2);
		const owner: (string | undefined)[] = [];
		for (let index = 0; index < this.#lines.length; index++) {
			const height = wrapTextWithAnsi(replaceTabs(this.#lines[index]!), contentWidth).length;
			let id: string | undefined;
			if (this.#toggleLine !== undefined && index === this.#toggleLine) id = PINNED_HUD_TOGGLE_ID;
			else {
				const orderIndex = index - 2;
				id = orderIndex >= 0 && orderIndex < this.#order.length ? this.#order[orderIndex] : undefined;
			}
			for (let row = 0; row < height; row++) owner.push(id);
		}
		if (owner.length !== renderedRows) {
			this.#physicalOwner = this.#lines.map((_line, index) => {
				if (this.#toggleLine !== undefined && index === this.#toggleLine) return PINNED_HUD_TOGGLE_ID;
				const orderIndex = index - 2;
				return orderIndex >= 0 && orderIndex < this.#order.length ? this.#order[orderIndex] : undefined;
			});
			return;
		}
		this.#physicalOwner = owner;
	}
}

const SUBAGENT_OBSERVER_UI_COALESCE_MS = 100;

/** Repaint cadence for live-preview elapsed markers while a subagent tool call runs. */
const SUBAGENT_PREVIEW_TICK_MS = 1000;

/** Item rows a collapsed jump list shows before the expander. */
const SUBAGENT_HUD_COLLAPSED_LIMIT = 3;

/** Pinned jump-list layout: painted item rows plus the expander row. */
export interface PinnedHudLayout {
	/** Item rows painted, in registry order. */
	itemRows: number;
	/** Expander direction, or undefined when the list fits without one. */
	toggle: "expand" | "collapse" | undefined;
	/** Viewport row of the expander within HUD lines (2 header rows + items). */
	toggleRow: number | undefined;
}

/**
 * Pinned jump-list layout for `runningTotal` live agents. Collapsed shows a
 * few rows plus an expander; expanded shows every row plus a collapse row.
 * Single source of truth for the renderer and the click row map, so painted
 * rows and hit-testing can never disagree.
 */
export function layoutPinnedHud(runningTotal: number, expanded: boolean): PinnedHudLayout {
	if (runningTotal <= SUBAGENT_HUD_COLLAPSED_LIMIT) {
		return { itemRows: runningTotal, toggle: undefined, toggleRow: undefined };
	}
	if (!expanded) {
		return {
			itemRows: SUBAGENT_HUD_COLLAPSED_LIMIT,
			toggle: "expand",
			toggleRow: 2 + SUBAGENT_HUD_COLLAPSED_LIMIT,
		};
	}
	return {
		itemRows: runningTotal,
		toggle: "collapse",
		toggleRow: 2 + runningTotal,
	};
}

/** A running tool call earns an elapsed marker in the live preview once it outlasts this. */
const SUBAGENT_PREVIEW_ELAPSED_MIN_MS = 5000;

/** Narrowest detail worth showing after the tool name in the live preview. */
const SUBAGENT_PREVIEW_MIN_DETAIL_WIDTH = 8;

/**
 * Delay until the live preview next needs a repaint with no progress event to
 * trigger it: when the first listed in-flight call crosses the elapsed-marker
 * threshold, then once a second while any marker is showing. Undefined when no
 * listed agent is mid-call, so an idle or thinking agent never arms a timer.
 */
export function nextSubagentPreviewTickMs(sessions: readonly ObservableSession[], now: number): number | undefined {
	let delay: number | undefined;
	for (const session of sessions) {
		const progress = session.progress;
		if (progress?.status !== "running" || !progress.currentTool || progress.currentToolStartMs === undefined)
			continue;
		const untilMarker = progress.currentToolStartMs + SUBAGENT_PREVIEW_ELAPSED_MIN_MS + 1 - now;
		const next = untilMarker > 0 ? untilMarker : SUBAGENT_PREVIEW_TICK_MS;
		delay = delay === undefined ? next : Math.min(delay, next);
	}
	return delay;
}

/**
 * Live-preview row for a running subagent: the call it runs, else the call its
 * model is still writing, else (between calls) its most recent one, with a
 * one-line detail and, once a running call has run a while, an elapsed marker.
 * The detail is that call's own intent, else its args — never an earlier
 * call's intent. Undefined when the agent has not called a tool yet. The row
 * never overflows `width`.
 */
function renderSubagentToolPreview(session: ObservableSession, width: number): string | undefined {
	const progress = session.progress;
	if (progress?.status !== "running") return undefined;
	const running = progress.currentTool;
	const writing = !running && progress.streaming?.kind === "call" ? progress.streaming : undefined;
	const recent = progress.recentTools[0];
	const call = running
		? {
				tool: running,
				intent: progress.currentToolIntent,
				args: progress.currentToolArgs,
				argsKey: progress.currentToolArgsKey,
			}
		: (writing ?? recent);
	if (!call) return undefined;
	const live = running !== undefined || writing !== undefined;
	const { tool, intent, args, argsKey } = call;
	// A model-written intent is prose, so home paths inside it are shortened as they stand. An argument is
	// shortened by its key, so a literal search pattern that names a home path still shows what was searched.
	const detail = intent
		? shortenEmbeddedPaths(replaceTabs(toolIntentLabel(intent)))
		: args
			? shortenToolArgumentPaths(replaceTabs(args), argsKey)
			: undefined;
	const elapsed = running && progress.currentToolStartMs ? Date.now() - progress.currentToolStartMs : 0;
	const elapsedLabel =
		elapsed > SUBAGENT_PREVIEW_ELAPSED_MIN_MS
			? `${theme.sep.dot}${theme.fg("warning", formatDuration(elapsed))}`
			: "";
	const elapsedWidth = visibleWidth(elapsedLabel);
	const hook = `${theme.fg("dim", theme.tree.hook)} `;
	// Between calls the row keeps the last call, marked with how it ended.
	const status = !live && recent ? `${formatStatusIcon(recent.isError ? "error" : "success", theme)} ` : "";
	const prefixWidth = visibleWidth(hook) + visibleWidth(status);
	// Reserve the elapsed marker first, then cap the tool name; the detail gets whatever is left.
	const shortTool = truncateToWidth(replaceTabs(tool), Math.max(0, width - prefixWidth - elapsedWidth), "");
	let line = `${hook}${status}${theme.fg(live ? "muted" : "dim", shortTool)}`;
	const detailBudget = width - prefixWidth - visibleWidth(shortTool) - elapsedWidth - visibleWidth(": ");
	if (detail && detailBudget >= SUBAGENT_PREVIEW_MIN_DETAIL_WIDTH) {
		line += `: ${theme.fg("dim", previewLine(detail, Math.min(TRUNCATE_LENGTHS.SHORT, detailBudget)))}`;
	}
	return truncateToWidth(`${line}${elapsedLabel}`, width, "");
}

/**
 * Build the anchored subagent HUD block: a bold accent "Subagents · N running"
 * header (with the agent-hub key right-aligned when `hubKey` is given) plus
 * a bounded set of running-agent rows in the same `Id ⟨role⟩: description`
 * shape the inline task rows use (muted assignment preview when no
 * description was given). Layout mirrors the Todos HUD exactly: unindented
 * header, then `renderTreeList` rows (dim connectors) shifted right by one space.
 * Every active subagent is listed — detached background spawns and sync task
 * calls alike — so the pinned block doubles as a click jump list.
 * With `livePreview` (`display.subagentLivePreview`), a row that has called a
 * tool carries a second physical row showing that call; both rows share one
 * returned line (joined by a newline) so line N still maps to agent N - 2.
 * Returns an empty array when nothing is running so the container can clear.
 */
export function renderSubagentHudLines(
	sessions: ObservableSession[],
	columns: number,
	expanded = false,
	livePreview = false,
	hubKey?: string,
): string[] {
	const running = sessions.filter(isHudSubagent);
	if (running.length === 0) return [];
	// `SubagentHudComponent` paints through `Text` with horizontal padding, so
	// rows budgeted to the full terminal width would wrap.
	const contentColumns = Math.max(0, columns - getPaddingX(1) * 2);
	const layout = layoutPinnedHud(running.length, expanded);
	const dot = formatStatusIcon("running", theme);
	const items = running.slice(0, layout.itemRows);
	const showModelBadge = isFeedModelBadgeEnabled();
	const modelIdentity = (session: ObservableSession): string | undefined =>
		session.progress?.resolvedModelIdentity ?? session.progress?.resolvedModel;
	const shortSlugs = showModelBadge ? activeShortModelSlugs(items.map(modelIdentity)) : undefined;
	const outerIndent = " ";
	const itemLineCounts = new Map<ObservableSession, number>();
	const rows = renderTreeList(
		{
			items,
			expanded: true,
			renderItem: (session, context) => {
				const rowWidth = Math.max(0, contentColumns - visibleWidth(outerIndent) - (context.prefixWidth ?? 0));
				const role = session.agent ?? session.progress?.agent;
				const displayId = truncateToWidth(
					formatTaskId(session.id),
					Math.max(0, rowWidth - visibleWidth(`${dot} `)),
				);
				const badge = truncateToWidth(
					agentTypeBadge(role, theme),
					Math.max(0, rowWidth - visibleWidth(`${dot} ${displayId}`)),
				);
				const titleBudget = Math.max(0, rowWidth - visibleWidth(`${dot} ${displayId}${badge}`));
				const modelBadge = showModelBadge
					? formatFeedModelBadge(
							shortModelSlugOf(shortSlugs, modelIdentity(session)),
							session.progress?.resolvedThinkingLevel,
							session.progress?.advisor,
							theme,
							Math.min(FEED_MODEL_BADGE_WIDTH, Math.max(0, titleBudget - 1)),
						)
					: "";
				const modelLead = modelBadge ? `${modelBadge} ` : "";
				let line = `${dot} ${modelLead}${theme.fg("accent", theme.bold(displayId))}${badge}`;
				const description = session.description?.trim() || session.progress?.description?.trim();
				const distinctDescription =
					description && !labelEchoesHandle(session.id, description) ? description : undefined;
				if (distinctDescription) {
					const budget = Math.max(0, rowWidth - visibleWidth(line) - visibleWidth(": "));
					const formatted = replaceTabs(distinctDescription).replace(/\s*[\r\n]+\s*/g, " ↵ ");
					if (budget > 0) {
						line += `${theme.fg("accent", ":")} ${theme.fg("accent", truncateToWidth(formatted, budget))}`;
					}
				} else {
					// No spawn description: fall back to a muted preview of the raw
					// assignment — never the rendered prompt, whose fixed template
					// preamble would fill the row instead of the work. Every spawn
					// that renders the template (task tool, structured/eval spawns)
					// also records `assignment`; `task` alone is a raw message
					// (IRC-woken or direct sends), so it is safe to preview as is.
					const preview = (session.progress?.assignment ?? session.progress?.task)?.trim();
					if (preview && !labelEchoesHandle(session.id, preview)) {
						const formatted = shortenEmbeddedPaths(replaceTabs(sanitizeText(preview))).replace(
							/\s*[\r\n]+\s*/g,
							" ↵ ",
						);
						const budget = Math.max(0, rowWidth - visibleWidth(line) - 1);
						if (budget > 0) line += ` ${theme.fg("muted", truncateToWidth(formatted, budget))}`;
					}
				}
				const head = truncateToWidth(line, rowWidth, "");
				const preview = livePreview ? renderSubagentToolPreview(session, rowWidth) : undefined;
				itemLineCounts.set(session, preview ? 2 : 1);
				return preview ? [head, preview] : head;
			},
		},
		theme,
	);
	const toggleRow =
		layout.toggle === undefined
			? []
			: [
					truncateToWidth(
						`${outerIndent}${theme.fg(
							"dim",
							layout.toggle === "expand"
								? translate("overlays.interactive_mode.more_expand", {
										value: `${running.length - layout.itemRows}`,
									})
								: translate("overlays.interactive_mode.show_less"),
						)}`,
						contentColumns,
						"",
					),
				];
	const itemLines: string[] = [];
	let cursor = 0;
	for (const session of items) {
		const count = itemLineCounts.get(session) ?? 1;
		itemLines.push(
			rows
				.slice(cursor, cursor + count)
				.map(row => truncateToWidth(`${outerIndent}${row}`, contentColumns, ""))
				.join("\n"),
		);
		cursor += count;
	}
	const title = theme.bold(theme.fg("accent", translate("settings.group.subagents")));
	const runningLabel = theme.fg(
		"dim",
		translate("overlays.interactive_mode.subagents_running", {
			dot: `${theme.sep.dot}`,
			length: `${running.length}`,
		}),
	);
	const titleText = truncateToWidth(`${title}${runningLabel}`, contentColumns);
	const hint = hubKey ? theme.fg("dim", hubKey) : "";
	const gap = contentColumns - visibleWidth(titleText) - visibleWidth(hint);
	const header = hint && gap >= 2 ? `${titleText}${" ".repeat(gap)}${hint}` : titleText;
	return ["", header, ...itemLines, ...toggleRow];
}

const CTRL_L_APPEARANCE_RESPONSE_DEADLINE_MS = 2000;

/** Repaint cadence of the open jobs sheet: output tails, pids and list ages are polled, not pushed. */
const JOBS_SHEET_REFRESH_MS = 250;
type PlanPreModelState = {
	model?: Model;
	identity?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
};

export class InteractiveMode implements InteractiveModeContext {
	#ownsStartedUi: boolean;
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	keybindings: KeybindingsManager;
	agent: Agent;
	historyStorage?: HistoryStorage;

	/** Canonical composer shared by cold prepaint and the session-aware runtime. */
	readonly composer: Composer;
	ui: TUI;
	chatContainer: TranscriptContainer;
	/** `!`/`$` runs started while the agent streams; {@link flushPendingBashComponents} moves them into the transcript. */
	pendingShellContainer: Container;
	askContainer: Container;
	pendingMessagesContainer: Container;
	/** Judge-batch and automatic-download progress rows above the working line. */
	progressHudContainer: Container;
	statusContainer: Container;
	/** Whether {@link statusContainer} rendered lines in the latest frame; the band composer's editor top gap collapses only then. */
	statusRowOccupied = false;
	todoContainer: Container;
	subagentContainer: Container;
	btwContainer: Container;
	omfgContainer: Container;
	cleanseContainer: Container;
	errorBannerContainer: Container;
	modelCycleContainer: Container;
	deferredCommandContainer: Container;
	liveTranscriptContainer: Container;
	/** The docked `/changelog`-style command report, just above the editor; Esc clears it. */
	reportContainer: Container;
	editor: CustomEditor;
	editorContainer: Container;
	/** Composer attachment band (chip cards) rendered directly above the prompt box. */
	attachmentChipsContainer: Container;
	/** The margin above the editor: its top gap, which tracks the status row, or a spacer over hook widgets. */
	editorTopGapContainer: Container;
	hookWidgetContainerAbove: Container;
	hookWidgetContainerBelow: Container;
	statusLine: StatusLineComponent;

	isInitialized = false;
	initialChatRendered = false;
	isBashMode = false;
	toolOutputExpanded = false;
	hideToolActivity = false;
	todoExpanded = false;
	planModeEnabled = false;
	planModePaused = false;
	goalModeEnabled = false;
	goalModePaused = false;
	vibeModeEnabled = false;
	planModePlanFilePath: string | undefined = undefined;
	loopModeEnabled = false;
	loopModePaused = false;
	loopPrompt: string | undefined = undefined;
	loopLimit: LoopLimitRuntime | undefined = undefined;
	loopCondition: LoopConditionConfig | undefined = undefined;
	/** Last state reported through `mode_changed`; starts inactive so a restored session's modes are reported too. */
	#reportedModeState: SessionModeState = {
		plan: { status: "inactive" },
		vibe: { status: "inactive" },
		goal: { status: "inactive" },
		loop: { status: "inactive" },
	};
	#reportedModeKey = JSON.stringify(this.#reportedModeState);
	/** A `ctx.sessionModes.set()` transition is running: concurrent calls are refused. */
	#modeSetInFlight = false;
	/** Open mode transitions; `mode_changed` waits until the outermost one settles. */
	#modeChangeHolds = 0;
	/** A `mode_changed` report is waiting for the running session switch to settle. */
	#modeChangeAwaitsSessionTransition = false;
	/** False until init() has restored the journaled modes; before that the state is not yet the session's. */
	#modesRestored = false;
	readonly #chroniclerConsent = new Map<string, Promise<boolean>>();
	readonly sessionModes: ExtensionSessionModes = {
		getState: () => this.#getSessionModeState(),
		set: request => this.#setSessionMode(request),
	};
	/**
	 * Aborts the in-flight `--while` / `--until` evaluation. Esc between
	 * iterations lands while the condition command is still running, and
	 * `#cancelLoopAutoSubmit` only clears the pending timer — without this the
	 * child process would outlive the loop it was gating.
	 */
	#loopConditionAbort: AbortController | undefined;
	#loopAutoSubmitTimer: NodeJS.Timeout | undefined;
	#pendingLoopIterations = 0;
	#todoAutoClearTimer: NodeJS.Timeout | undefined;
	#todoAutoClearGeneration = 0;
	#modelCycleClearTimer: NodeJS.Timeout | undefined;
	#editorComponentFactory:
		| ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => CustomEditor)
		| undefined;
	#composerStatusPersistTimer: NodeJS.Timeout | undefined;
	readonly #judgmentBatchProgressHud = new JudgmentBatchProgressHud();
	readonly #downloadActivityHud = new DownloadActivityHud(() => this.ui.requestRender());
	readonly #chainProgressHud = new ChainProgressHud(
		() => this.ui.requestRender(),
		() => this.keybindings,
	);
	readonly backgroundCompaction = new BackgroundCompactionHud(() => this.statusContainer.children.length > 0);
	readonly #judgmentBatchProgressClearTimers = new Map<string, NodeJS.Timeout>();
	#nextAppearanceRequestToken = 1;
	#appearanceRefreshRequest: { token: TerminalAppearanceRequestToken; deadline: number } | undefined;
	todoPhases: TodoPhase[] = [];
	/**
	 * Session that owns the plan currently in {@link todoPhases}. HUD
	 * visibility (dismissal and reveal entries) persists to this session, not
	 * blindly to `viewSession`, which flips to the destination before
	 * `reloadTodos` refreshes during focus attach.
	 */
	#todoPhasesOwner?: AgentViewSession;
	#todoHudHidden = false;
	readonly #todoSection = new TodoSection();
	#sidePanelController!: SidePanelController;
	hideThinkingBlock = false;
	#sessionsWithDisplayableThinkingContent = new WeakSet<AgentViewSession>();
	/** Whether the visible session has produced thinking content the user can reveal. */
	get hasDisplayableThinkingContent(): boolean {
		return this.#sessionsWithDisplayableThinkingContent.has(this.viewSession);
	}
	/** Record received reasoning content so Ctrl+T can reveal it even when model metadata says thinking is off. */
	noteDisplayableThinkingContent(message: AgentMessage): boolean {
		if (this.hasDisplayableThinkingContent || !messageHasDisplayableThinking(message, this.proseOnlyThinking)) {
			return false;
		}
		this.#sessionsWithDisplayableThinkingContent.add(this.viewSession);
		return true;
	}
	/**
	 * Effective thinking-block visibility: hidden when the user's setting is on,
	 * or while thinking is "off" before the session has actually produced
	 * displayable thinking content. Some providers return thinking blocks without
	 * advertising reasoning support, so observed content unlocks the visibility
	 * toggle.
	 */
	get effectiveHideThinkingBlock(): boolean {
		const thinkingOff = (this.viewSession?.thinkingLevel ?? ThinkingLevel.Off) === ThinkingLevel.Off;
		return this.hideThinkingBlock || (thinkingOff && !this.hasDisplayableThinkingContent);
	}
	proseOnlyThinking = true;
	expandThinkingBlocks = false;
	compactionQueuedMessages: CompactionQueuedMessage[] = [];
	yieldCompaction: YieldCompaction | undefined = undefined;
	compactionQueueOrigin: ConversationPosition | undefined = undefined;
	pendingTools = new Map<string, ToolExecutionHandle>();
	transcriptMessageComponents = new WeakMap<AgentMessage, Component>();
	pendingBashComponents: PresentedBlock<BashExecutionComponent>[] = [];
	bashComponent: BashExecutionComponent | undefined = undefined;
	pendingPythonComponents: PresentedBlock<EvalExecutionComponent>[] = [];
	pythonComponent: EvalExecutionComponent | undefined = undefined;
	isPythonMode = false;
	isBtwMode = false;
	readonly replMode = new ReplMode();
	streamingComponent: AssistantMessageComponent | undefined = undefined;
	streamingMessage: AssistantMessage | undefined = undefined;
	lastAssistantUsage: Usage | undefined = undefined;
	servedModelTracker = new ServedModelTracker();
	loadingAnimation: Loader | undefined = undefined;
	autoCompactionLoader: Loader | undefined = undefined;
	retryLoader: Loader | undefined = undefined;
	#pendingWorkingMessage: string | (() => string) | undefined;
	#retryHintRow: DescribedComponent | undefined;
	#workingMessageAccentCacheKey?: WorkingMessageAccentCacheKey;
	#workingMessageAccentCacheValue?: WorkingMessageAccent;
	#workingMessageAccentCacheHasValue = false;
	/** Band composer: the status band hides `session_name`, so the title docks
	 * onto the working row instead — right-aligned, dim, italic. */
	#workingTitleTrailer(): string | undefined {
		if (cfgComposerShape.get(settings) !== "band") return undefined;
		const name = this.sessionManager.getSessionName();
		if (!name) return undefined;
		const pin = this.statusLine.isSessionPinned(this.sessionManager.getSessionId()) && theme.icon.pin;
		const styledTitle = `\x1b[2;3m${sanitizeStatusText(name)}\x1b[23;22m`;
		return pin ? `${theme.fg("accent", pin)} ${styledTitle}` : styledTitle;
	}
	/** Live gen tok/s for the working row: the viewed session's own meter, so a
	 * focused subagent shows its own reading and the main session's survives
	 * focus round-trips. */
	get tokenRate(): TokenRateMeter {
		return this.viewSession.tokenRate;
	}
	/** Generation tok/s: live while streaming, the last reading between
	 * turns, blank until a run has produced enough tokens to measure. */
	#tokenRateLabel(): string | undefined {
		if (!cfgComposerTokenRate.get(settings)) return undefined;
		const rate = this.tokenRate.rate();
		if (rate === null) return undefined;
		return theme.fg("dim", `${theme.icon.throughput} ${rate.toFixed(1)} tok/s`);
	}
	/** Right-docked suffix of the working row: the tok/s readout, then the band-mode title. */
	#workingRowTrailer(): string | undefined {
		const rate = this.#tokenRateLabel();
		const title = this.#workingTitleTrailer();
		if (rate && title) return `${rate}  ${title}`;
		return rate ?? title;
	}
	#resolveModelMentionChip(selector: string): { label: string; selector: string } | undefined {
		const resolved = this.session.resolveModelMention(selector);
		return resolved && { label: modelMentionChipLabel(resolved.name), selector: resolved.selector };
	}

	setChainProgress(progress: ChainProgress | undefined): void {
		this.#chainProgressHud.update(progress);
	}

	/** Idle stand-in for the working row: the last tok/s reading and the
	 * band-mode title stay readable between turns, docked where the loader's
	 * trailer was. */
	renderIdleStatusHud(width: number): readonly string[] | undefined {
		const trailer = this.#workingRowTrailer();
		if (!trailer) return undefined;
		return ["", " ".repeat(Math.max(0, width - visibleWidth(trailer))) + trailer];
	}
	/** Message the working row shows; mirrors what the loader was last given. */
	#workingMessage: string | (() => string) = DEFAULT_WORKING_MESSAGE;
	/**
	 * The native row's `elapsed` origin: the viewed session's run start, so a
	 * loader recreated by a focus switch keeps the real elapsed time.
	 */
	#workingStartedAt = 0;
	#statusHudNative:
		| {
				children: readonly Component[];
				todo: NativeNode | undefined;
				caption: NativeNode | undefined;
				/** The tray had cards: an otherwise empty line stays as their seat. */
				seat: boolean;
				node: NativeNode;
		  }
		| undefined;
	/**
	 * The todo HUD, rebuilt with its ANSI rows; undefined while hidden. A
	 * terminal with `checklist` gets the whole plan as a HUD checklist, others
	 * the same stage window as a tree; both keyed `todo` in the activity line.
	 */
	#todoHudNative: { checklist: NativeNode; fallback: NativeNode } | undefined;
	#hudPillsNative: { children: readonly NativeChild[]; node: NativeNode } | undefined;
	#agentsSegment: AgentsSegment | undefined;
	#jobsSegment: JobsSegment | undefined;
	/** The job widget registry this mode repaints on, and how to stop listening to it. */
	#jobWidgetsListener: { registry: JobWidgetRegistry; unsubscribe: () => void } | undefined;
	/** The job manager whose settled jobs repaint the running counts, and how to stop listening to it. */
	#jobSettleListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	/**
	 * Repaint whenever a shown job widget changes (the HUD jobs segment, the
	 * status line's glance), following the root job manager's current registry.
	 */
	#syncJobWidgetsListener(): void {
		const manager = this.session.asyncJobManager;
		const registry = manager?.widgets;
		if (this.#jobWidgetsListener?.registry !== registry) {
			this.#jobWidgetsListener?.unsubscribe();
			this.#jobWidgetsListener = registry
				? { registry, unsubscribe: registry.subscribe(() => this.ui.requestRender()) }
				: undefined;
		}
		// The HUD's and status line's job counts are read at render: a job that
		// settles without a result delivery (cancelled, a watched task job) would
		// otherwise stay counted as running until something else repaints.
		if (this.#jobSettleListener?.manager !== manager) {
			this.#jobSettleListener?.unsubscribe();
			this.#jobSettleListener = manager
				? { manager, unsubscribe: manager.onJobSettled(() => this.ui.requestRender()) }
				: undefined;
		}
	}
	/** Gen tok/s for the native composer bar, one decimal (a steadier `rate` target): live while running, else the last reading. */
	#nativeTokenRate(): number | undefined {
		if (!cfgComposerTokenRate.get(settings)) return undefined;
		const rate = this.tokenRate.rate();
		return rate === null ? undefined : Math.round(rate * 10) / 10;
	}
	/** The working row's stop key, absent when focused maintenance cannot be cancelled. */
	maintenanceInterruptKey(): KeyId | undefined {
		if (this.focusedAgentId) return undefined;
		return this.keybindings.getKeys("app.interrupt")[0];
	}
	/** The running turn's working row (§8.1): its elapsed time, the intent and the stop control. */
	#workingRowSpec(): WorkingRowSpec {
		const accent = this.#getWorkingMessageAccent() !== undefined;
		return {
			label: typeof this.#workingMessage === "function" ? this.#workingMessage() : this.#workingMessage,
			startedAt: this.#workingStartedAt,
			palette: accent ? NATIVE_ACCENT_SHIMMER : undefined,
			interruptKey: this.keybindings.getKeys("app.interrupt")[0] ?? "ctrl+c",
		};
	}
	/** The stop control's click: the same handler as the interrupt key. */
	interruptFromPointer(): void {
		this.editor.onCancel?.();
	}
	/**
	 * The native HUD pills row: one running-work counter (`omp.hud.pill`) with
	 * an agents segment, then a jobs segment, each present only while its
	 * count is non-zero (the agents segment stays as a muted icon while the
	 * session holds finished subagents); the row is hidden while both are absent.
	 */
	describeHudPills(): NativeNode {
		// Agents count as the status-line badge counts them, from the agent
		// registry: the observer registry only hears task-executor lifecycles,
		// so an agent a peer message woke or revived would run without a segment.
		const showAgents = cfgDisplayPinnedAgents.get(settings) !== "off";
		this.#agentsSegment = agentsSegment(
			this.#agentsSegment,
			showAgents ? this.#runningSubagentCount : 0,
			showAgents ? this.#inspectableSubagentCount : 0,
			{
				key: "agents",
				icon: "users",
				tone: "accent",
				noun: "agent",
				shortcut: formatDoubleTap("left"),
				act: "agents.open",
			},
		);
		this.#syncJobWidgetsListener();
		// Background jobs only: a job that runs an agent is that agent's, so
		// neither it nor its widget counts here; the agents segment has it.
		const background = new Set<string>();
		for (const job of this.session.getAsyncJobSnapshot()?.running ?? []) {
			if (job.agentId === undefined) background.add(job.id);
		}
		const widgets = this.session.getRunningJobWidgets().filter(entry => background.has(entry.id));
		this.#jobsSegment = jobsSegment(this.#jobsSegment, background.size, widgets);
		const segments: NativeChild[] = [];
		if (this.#agentsSegment) segments.push(this.#agentsSegment.node);
		if (this.#jobsSegment) segments.push(this.#jobsSegment.node);
		const memo = this.#hudPillsNative;
		if (memo && sameItems(memo.children, segments)) return memo.node;
		const counter =
			segments.length > 0 ? [node("row", { role: "omp.hud.pill", align: "center" }, segments, "running")] : [];
		const described = row(counter, {
			role: "omp.hud",
			justify: "end",
			hidden: counter.length === 0 || undefined,
		});
		this.#hudPillsNative = { children: segments, node: described };
		return described;
	}
	/**
	 * Native activity line (`omp.hud.activity`): the status rows (the working,
	 * retry and compaction loaders describe themselves as the working row;
	 * other rows describe themselves) in an `omp.hud.status` column, then the
	 * todo HUD, so the todo holds its place as the turn starts and ends.
	 * Nothing to show describes the line without its role ({@link EMPTY_STATUS}),
	 * never another kind of node. On a host with the tray, the
	 * row is the tray's header: while the main agent is idle its caption
	 * stands in for the status rows, and while the tray has cards the line
	 * stays, empty if need be, as the seat the host draws them from.
	 */
	describeStatusHud(children: readonly Component[], cx: DescribeContext): NativeNode {
		const hud = this.#todoHudNative;
		const todo = hud && (cx.supports("checklist") ? hud.checklist : hud.fallback);
		const onTrayHost = cx.feature("tray");
		if (onTrayHost) {
			this.#tray.setOnHost(true);
			this.#syncTrayJobsListener();
		} else if (this.#tray.onHost) {
			this.#releaseTray();
		}
		const caption = this.#tray.caption(children.length === 0);
		const seat = onTrayHost && this.#tray.items.length > 0;
		const memo = this.#statusHudNative;
		if (
			memo &&
			memo.todo === todo &&
			memo.caption === caption &&
			memo.seat === seat &&
			sameItems(memo.children, children)
		)
			return memo.node;
		const parts: NativeChild[] = [];
		if (children.length > 0) parts.push(node("col", { role: "omp.hud.status" }, children.slice(), "status"));
		else if (caption) parts.push(caption);
		if (todo) parts.push(todo);
		const described =
			parts.length > 0
				? row(parts, { role: "omp.hud.activity", align: "center", gap: "sm" })
				: seat
					? EMPTY_ACTIVITY
					: EMPTY_STATUS;
		this.#statusHudNative = { children: children.slice(), todo, caption, seat, node: described };
		return described;
	}
	/**
	 * Repaint the tray when a job starts, reports output, settles, or has its
	 * result consumed, following the root job manager. Only a host with the
	 * tray subscribes.
	 */
	#syncTrayJobsListener(): void {
		this.#syncJobWidgetsListener();
		const manager = this.session.asyncJobManager;
		if (this.#trayJobsListener?.manager === manager) return;
		this.#trayJobsListener?.unsubscribe();
		this.#trayJobsListener = manager
			? { manager, unsubscribe: manager.onJobsChanged(() => this.#scheduleTraySync()) }
			: undefined;
	}
	/** Coalesce tray repaints (as the observer's), repainting only when a card or the closer look changed. */
	#scheduleTraySync(): void {
		if (this.#traySyncTimer) return;
		this.#traySyncTimer = setTimeout(() => {
			this.#traySyncTimer = undefined;
			if (this.#trayShown() && this.#tray.refresh()) this.ui.requestRender();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#traySyncTimer.unref?.();
	}
	/** Whether a native host with the tray is drawing this session. */
	#trayShown(): boolean {
		return this.#tray.onHost && isNativeRendering();
	}
	/** Off a tray host: no job listener, no pending tray repaint. */
	#releaseTray(): void {
		this.#tray.setOnHost(false);
		this.#trayJobsListener?.unsubscribe();
		this.#trayJobsListener = undefined;
		if (this.#traySyncTimer) {
			clearTimeout(this.#traySyncTimer);
			this.#traySyncTimer = undefined;
		}
	}
	/**
	 * Follow the main session's turn and calls for the tray's `main` prop, repainting
	 * a tray host the moment it flips (a `wait` starting or ending, the turn yielding).
	 */
	#followTrayMain(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
			case "agent_pause":
			case "agent_end":
			case "tool_execution_start":
			case "tool_execution_end":
				if (
					this.#trayMain.handle(event, this.session.isRunActive, id =>
						runsInlineAgent(this.#observerRegistry.getSessions(), id),
					) &&
					this.#trayShown() &&
					this.#tray.mainChanged()
				)
					this.ui.requestRender();
		}
	}
	/** Stop agent `id` for good from the tray, as cancelling its task job from the jobs sheet does. */
	#stopTrayAgent(id: string): void {
		const remote = this.collabGuest?.hubRemote;
		if (remote) {
			remote.kill(id);
			return;
		}
		const scope = { agentRegistry: AgentRegistry.global(), agentLifecycle: () => AgentLifecycleManager.global() };
		stopAgentRun(scope, this.session.asyncJobManager, id, USER_INTERRUPT_LABEL).then(
			outcome => {
				if (outcome.status !== "cancelled") this.showWarning(outcome.message);
				this.ui.requestRender();
			},
			(error: unknown) => this.showError(error instanceof Error ? error.message : String(error)),
		);
	}
	unsubscribe?: () => void;
	onInputCallback?: (input: SubmittedUserInput) => void;
	optimisticUserMessageSignature: string | undefined = undefined;
	locallySubmittedUserSignatures: Set<string> = new Set();
	#pendingSubmittedInput: SubmittedUserInput | undefined;
	#pendingSubmissionDispose: (() => void) | undefined;
	#pendingSubmissionPreservesDraft = false;
	/** Unregisters this mode's transcript-image blob writer (a later mode's registration survives). */
	#disposeImageBlobWriter: (() => void) | undefined;
	#optimisticUserMessageComponents: Component[] = [];
	#optimisticSkillMessageComponents: Component[] = [];
	/** True while an optimistically-rendered `/skill:` row awaits its canonical
	 *  `message_start`. Read by the event controller to reconcile the row. */
	optimisticSkillMessagePending = false;
	lastEscapeTime = 0;
	/** Owns cancellation for every `/mcp test` whose cancellation hint may still be visible. */
	mcpTestEscapeHandlers = new Set<() => void>();
	lastLeftTapTime = 0;
	shutdownRequested = false;
	#isShuttingDown = false;
	/**
	 * Cancellation scope of the current `shutdown()`/`restart()` close attempt.
	 * Every prompt the close shows before teardown (the extension
	 * `session_before_shutdown` gate, `worktree.onExit` confirmations) runs
	 * under it; another close request, a signal teardown, or `stop()` aborts it.
	 */
	#closeAttempt: AbortController | undefined;
	/**
	 * Set once a graceful {@link shutdown} teardown threw. The teardown is
	 * promise-memoized (and the session manager latches its disk error), so
	 * re-running it repeats the identical failure — without this flag the user is
	 * trapped in a process that can never close (#12238: a corrupted session file
	 * makes the close-time rewrite refuse to clobber it). The next shutdown is the
	 * escape hatch: exit without writing the session log.
	 */
	#teardownFailed = false;
	/** Whether a previous close failed after starting memoized disposal (#12238). */
	get teardownFailed(): boolean {
		return this.#teardownFailed;
	}
	/** Worktrees this launch created (auto-start or `/wt`), considered on exit per `worktree.onExit`. */
	#ownedWorktrees: SessionWorktree[] = [];
	/** Owned worktrees whose `post-checkout` hook is still running: an exit keeps them rather than remove them under the hook. */
	#worktreesInHook = new Set<SessionWorktree>();
	#isTeardownCommitted = false;
	#releaseExitInput?: () => void;
	#closeCanCancel = false;
	get isTeardownCommitted(): boolean {
		return this.#isTeardownCommitted;
	}

	/** Includes reversible prompts, before teardown is committed. */
	get isShuttingDown(): boolean {
		return this.#isShuttingDown;
	}

	cancelPendingClose(): boolean {
		const attempt = this.#closeAttempt;
		if (!attempt || this.#isTeardownCommitted || !this.#closeCanCancel) return false;
		if (attempt.signal.aborted) return attempt.signal.reason === CLOSE_CANCELLED;
		attempt.abort(CLOSE_CANCELLED);
		return true;
	}
	hookSelector: HookSelectorComponent | undefined = undefined;
	hookInput: HookInputComponent | undefined = undefined;
	hookEditor: HookEditorComponent | undefined = undefined;
	readonly hookCustomComponents = new Set<Component>();
	lastStatus: StatusNotice | undefined = undefined;
	fileSlashCommands: Set<string> = new Set();
	slashCommandNames: ReadonlySet<string> = new Set();
	skillCommands: Map<string, Skill> = new Map();
	oauthManualInput: OAuthManualInputManager = new OAuthManualInputManager();
	/** Owns hosting: manual `/collab`, `collab.autoStart`, and room rotation on session switch. */
	readonly collabController: CollabController;
	/** Owned room; use {@link collabController}.host for current-session reuse and links. */
	collabHost?: CollabHost;
	#collabGuest: CollabGuestLink | undefined;
	/** Set with {@link setCollabGuest}. */
	get collabGuest(): CollabGuestLink | undefined {
		return this.#collabGuest;
	}
	/**
	 * A guest's transcript is the host's and draws stock cards. Joining replays the host's next, so
	 * the local blocks are left as drawn; leaving restored the local transcript while the guest still
	 * held it, so its blocks are asked again.
	 */
	setCollabGuest(guest: CollabGuestLink | undefined): void {
		this.#collabGuest = guest;
		if (this.#applyTranscriptPresenters() && !guest) this.refreshTranscriptPresentation();
	}
	#streamPublisher: StreamPublisher | undefined;
	#recorder: SessionRecorder | undefined;
	#recorderStarting = false;

	#pendingCommandOutput: Component[] = [];
	#pendingCommandPreview: Component[] = [];
	#pendingCommandOutputSessionId: string | undefined;
	/** Commands (not components) queued while streaming, for the deferral hint. */
	#pendingCommandOutputCommands = 0;
	#pendingSlashCommands: SlashCommand[] = [];
	/** Symbol preset the slash-command picker icons were resolved under. */
	#slashIconPreset: string | undefined;
	/** Built-in editor autocomplete provider, before extension wrapping. */
	#baseAutocompleteProvider: AutocompleteProvider | undefined;
	/** Extension-registered provider factories, applied in registration order (#4919). */
	#autocompleteProviderFactories: AutocompleteProviderFactory[] = [];
	#cleanupUnsubscribe?: () => void;
	#signalTeardown?: SessionTeardown;
	readonly #version: string;
	/** Header components below the config warnings + welcome (the startup changelog), retained so a live config-warning change can rebuild the header (#10048). */
	#headerAfter: readonly Component[] = [];
	#planModePreviousToolPresentation: { enabled: string[]; mounted: string[]; registered: string[] } | undefined;
	/** True while goal mode owns the `goal` tool in the live roster; exit strips only that tool. */
	#goalToolAddedByMode = false;
	// True from `/guided-goal` kickoff until the interview ends: a goal record
	// appears, a turn makes tool calls (the interview itself is tool-free, so
	// tool use means it was abandoned for real work), the kickoff fails, or the
	// session switches. While set, short replies like "c" are answers, not
	// continue shortcuts.
	#guidedGoalInterviewActive = false;
	#vibeModePreviousTools: string[] | undefined;
	#vibeModeOwnerScope: VibeOwnerScope | undefined;
	// In-flight #enterVibeMode promise: set before the activateVibeTools await
	// (while vibeModeEnabled is still false) and cleared when entry settles.
	// Loop reset guards treat a pending entry as active, and a concurrent /vibe
	// command awaits it instead of dispatching its prompt on the stale toolset.
	#vibeModeEntry: Promise<void> | undefined;
	// FIFO tail + live count for concurrent /vibe skill dispatches. A skill
	// prompt yields on its file read before the turn reserves, so each skill
	// links behind its predecessor (arrival order) while the count — visible
	// synchronously, unlike a single shared slot — stops later prompts from
	// overtaking any of them. Both settle when the dispatch settles, so a
	// failure unblocks every waiter instead of hanging it.
	#vibeSkillTail: Promise<void> = Promise.resolve();
	#vibeSkillInFlight = 0;
	#vibeScopeSuspendedForSwitch = false;
	#goalContinuationTimer: NodeJS.Timeout | undefined;
	/** Submitted continuation turns awaiting their asynchronously delivered `agent_end`. */
	#pendingGoalContinuationTurns = 0;
	#previousGoalContinuationActivity: string | undefined;
	#goalSuppressNextContinuation = false;
	#planModePreviousModelState: PlanPreModelState | undefined;
	#pendingModelSwitch: { model: Model; thinkingLevel?: ConfiguredThinkingLevel } | undefined;
	/** Whether #pendingModelSwitch was queued by the live plan-role reconciler. */
	#pendingPlanModelSwitch = false;
	#planModeHasEntered = false;
	#planReviewOverlay: PlanReviewOverlay | undefined;
	#planReviewOverlayHandle: OverlayHandle | undefined;
	#sessionInfoOverlayHandle: OverlayHandle | undefined;
	#closePlanDialog: (() => void) | undefined;
	#jobsSheetHandle: OverlayHandle | undefined;
	#spotlightSheetHandle: OverlayHandle | undefined;
	/** Re-renders the open jobs sheet so output tails and pids stay live. */
	#jobsSheetTimer: NodeJS.Timeout | undefined;
	#planReviewOwner: object | undefined;
	#planReviewCancel: (() => void) | undefined;
	#planReviewPick: ((choice: string) => boolean) | undefined;
	/** Runs once when the open review's overlay is hidden; set by `showPlanReview`'s `onClose`. */
	#planReviewOnHide: (() => void) | undefined;
	/** The open review awaiting an answer; cleared as soon as a local or remote pick settles it. */
	#pendingPlanReview:
		| {
				request: PlanReviewRequestedEvent;
				remote?: { choice: PlanReviewChoice; feedback?: string };
				/**
				 * Applies a remote tier pick to the review's slider selection; false when `role` names no tier
				 * or `choice` is disabled on it. Undefined when the slider is hidden.
				 */
				selectTier?: (role: string, choice: PlanReviewChoice) => boolean;
				/** A remote Save: writes the plan to its default file name; the review stays open. */
				save: () => void;
		  }
		| undefined;
	/** Serializable review annotations keyed by the resolved plan file path. */
	#planReviewAnnotationState = new Map<string, PlanReviewAnnotationState>();
	/** Annotation state held until the associated queued refinement actually starts. */
	#planReviewAnnotationStateBySubmission = new WeakMap<SubmittedUserInput, string>();
	readonly lspServers: LspStartupServerInfo[] | undefined = undefined;
	mcpManager?: MCPManager;
	readonly #toolUiContextSetter: (uiContext: ExtensionUIContext, hasUI: boolean) => void;

	readonly #codexResetFireworksController: CodexResetFireworksController;
	readonly #btwController: BtwController;
	readonly #tanCommandController: TanCommandController;
	readonly #issueCommandController: IssueCommandController;
	readonly #omfgController: OmfgController;
	readonly #cleanseController: CleanseCommandController;
	readonly #commandController: CommandController;
	readonly #todoCommandController: TodoCommandController;
	readonly #liveCommandController: LiveCommandController;
	readonly #eventController: EventController;
	get eventController(): EventController {
		return this.#eventController;
	}
	get eventBus(): EventBus | undefined {
		return this.#eventBus;
	}
	readonly #extensionUiController: ExtensionUiController;
	/**
	 * Settles pending `cfg://` approval prompts when the mode stops, so a
	 * prompt armed without a deadline cannot outlive the UI waiting on it.
	 * Stays aborted after a stop: queued approvals behind the approval mutex
	 * then deny instead of prompting onto a torn-down UI. Refreshed by `init`.
	 */
	#dialogLifetime = new AbortController();
	readonly #inputController: InputController;
	readonly #selectorController: SelectorController;
	readonly #focusController: SessionFocusController;
	/** Sessions retain this small activity record, not the terminal and its transcript, after the view leaves. */
	readonly #idleMaintenanceActivity: {
		target: AgentViewSession | undefined;
		ready: boolean;
		isComposing: boolean;
		scheduledTurn: ((target: AgentViewSession) => boolean) | undefined;
		presentRecap: ((recap: string) => void) | undefined;
	} = { target: undefined, ready: false, isComposing: false, scheduledTurn: undefined, presentRecap: undefined };

	syncIdleMaintenanceView(target: AgentViewSession | null = this.viewSession): void {
		const activity = this.#idleMaintenanceActivity;
		const previous = activity.target;
		if (target === null) {
			activity.target = undefined;
			activity.ready = false;
			activity.isComposing = false;
			activity.scheduledTurn = undefined;
			activity.presentRecap = undefined;
			previous?.refreshIdleMaintenance();
			return;
		}
		if (!activity.scheduledTurn) return;
		activity.target = target;
		activity.isComposing = this.editor.getText().trim() !== "";
		target.enableIdleMaintenance({
			isBlocked: () => !activity.ready || activity.target !== target || activity.isComposing,
			scheduledTurn: () => activity.scheduledTurn?.(target) === true,
			// Delivered only while unblocked, so `target` is the session on screen.
			onRecap: recap => activity.presentRecap?.(recap),
		});
		if (previous !== target) previous?.refreshIdleMaintenance();
		target.refreshIdleMaintenance();
	}
	get viewSession(): AgentViewSession {
		return this.#focusController.target ?? this.session;
	}
	get assistantImagesVisible(): boolean {
		return cfgTerminalShowImages.get(this.settings);
	}
	get tableChartsVisible(): boolean {
		return this.#focusController.target === undefined;
	}
	resolveAssistantMessageLinkHrefs(hrefs: readonly string[]): Promise<ReadonlyMap<string, string>> {
		return resolveMarkdownLinkHrefs(hrefs, this.#linkResolveContext());
	}
	#linkResolveContext(): ResolveContext {
		const session = this.viewSession;
		return {
			cwd: session.sessionManager.getCwd(),
			sessionFile: session.sessionFile,
			settings: session.settings,
			localProtocolOptions: {
				getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
				getSessionId: () => session.sessionManager.getSessionId(),
			},
			skills: session.skills,
			rules: session.ttsrManager?.getRules(),
		};
	}
	approvalOwnsComposer = false;
	composerOwner?: ComposerOwner;
	get focusedAgentId(): string | undefined {
		return this.#focusController.focusedAgentId;
	}
	/** The operator's IRC id, or undefined when she is not a registered participant. */
	get ircOperatorId(): string | undefined {
		return this.#ircOperatorId;
	}
	get ircClient(): OperatorIrcClient | undefined {
		return this.#ircClient;
	}
	/**
	 * The Agent Hub's agents for composer `@` mentions, with what the side panel shows
	 * each doing. Empty while the operator is not an IRC participant: a mention DMs.
	 */
	readonly agentMentions: ComposerAgentMentionSource = createAgentMentionSource({
		roster: () => {
			if (!this.#ircOperatorId || this.collabGuest) return [];
			const registry = AgentRegistry.global();
			const root = registry.rootForSession(this.session);
			const file = this.sessionManager.getSessionFile();
			const rootSessionFile = file?.endsWith(".jsonl") ? file : undefined;
			const copied =
				this.#hubCopiedRefs.root === rootSessionFile ? this.#hubCopiedRefs.refs : new Set<AgentRecordLike>();
			return registry
				.list()
				.filter(
					ref =>
						isHubRosterRef(ref) &&
						registry.isInRootTree(ref.id, root) &&
						(!rootSessionFile || isInHubSession(ref, rootSessionFile, copied)),
				)
				.map(ref => ({ ref, observed: this.#observerRegistry.getSession(ref.id) }));
		},
	});
	/** Verified fork copies the persisted scan of `root` found; the Agent Hub lists them too. */
	#hubCopiedRefs: { root: string | undefined; refs: Set<AgentRecordLike> } = { root: undefined, refs: new Set() };
	/**
	 * Send an IRC message as the operator: to a peer id or `all`, optionally as a
	 * reply. Resolves with the delivery summary the hub tool would report.
	 */
	async sendAsIrcOperator(to: string, message: string, replyTo?: string): Promise<{ text: string; isError: boolean }> {
		const operatorId = this.#ircOperatorId;
		if (!operatorId) return { text: translate("overlays.interactive_mode.irc_not_participant"), isError: true };
		const result = await executeSend(
			{
				registry: AgentRegistry.global(),
				senderId: operatorId,
				sessionFileHint: this.sessionManager.getSessionFile(),
			},
			{ to, message, replyTo },
		);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		return { text, isError: result.isError === true };
	}
	get sessionName(): string | undefined {
		return this.session.sessionName;
	}
	focusAgentSession(id: string): Promise<void> {
		// Viewing an agent may revive it, passing its registry status through `running`: the
		// tray must not read that as work (cards would regroup, a quiet tray would wake).
		// Off a tray host, or for an agent already at work, it is simply viewed.
		if (!this.#trayShown() || AgentRegistry.global().get(id)?.status === "running") {
			return this.#focusController.focusAgent(id);
		}
		this.#trayReviving.add(id);
		return this.#focusController.focusAgent(id).finally(() => {
			this.#trayReviving.delete(id);
			if (this.#trayShown()) this.#scheduleTraySync();
		});
	}
	focusParentSession(): Promise<void> {
		return this.#focusController.focusParent();
	}
	unfocusSession(): Promise<void> {
		return this.#focusController.unfocus();
	}
	invalidatePendingFocus(): void {
		this.#focusController.invalidatePendingFocus();
	}

	resolveViewportClickCandidates(index: number): string[] {
		return this.composer.viewportClickCandidates(index);
	}

	/** Flip the pinned jump list between its collapsed few and the full list, overriding the setting. */
	togglePinnedHudExpanded(): void {
		const mode = cfgDisplayPinnedAgents.get(settings);
		const expanded = this.#pinnedHudOverride ?? mode === "full";
		this.#pinnedHudOverride = !expanded;
		this.#renderSubagentList();
		this.ui.requestRender();
	}

	/** Rebuild the pinned jump list for a `display.pinnedAgents` change. */
	applyPinnedAgentsSetting(): void {
		// An explicit settings change wins over click state: without the reset,
		// reselecting the current value would keep showing the old override.
		this.#pinnedHudOverride = undefined;
		this.#renderSubagentList();
		this.ui.requestRender();
	}

	/** The side panel host: views, toggle, scroll, inline mouse. */
	get sidePanel(): SidePanelController {
		return this.#sidePanelController;
	}

	/**
	 * The panel's three views. Agents lists the same root-scoped roster as the
	 * Agent Hub and navigates through the hub's focus path; IRC reads the same
	 * operator history as the IRC viewer.
	 */
	#registerSidePanelViews(): void {
		const panel = this.#sidePanelController;
		const requestRender = () => this.ui.requestRender();
		panel.registerView("todo", this.#todoSection);
		panel.registerView(
			"agents",
			new AgentsSection({
				settings: this.settings,
				observed: id => this.#observerRegistry.getSession(id),
				visible: () => panel.visible && panel.view === "agents",
				agents: () => {
					const guest = this.collabGuest?.agentRegistry;
					if (guest) return guest.list();
					const registry = AgentRegistry.global();
					const root = registry.rootForSession(this.session);
					return registry.list().filter(ref => registry.isInRootTree(ref.id, root));
				},
				focusedAgentId: () => this.focusedAgentId,
				focus: id => this.#focusSidePanelAgent(id),
				returnToPrimary: () => {
					void this.unfocusSession().catch((error: unknown) => {
						this.showStatus(error instanceof Error ? error.message : String(error));
					});
				},
				openTranscript: id => {
					panel.focusTranscript();
					void this.#focusSidePanelAgent(id);
				},
				message: id => this.#messageSidePanelAgent(id),
				revive: id => this.#reviveSidePanelAgent(id),
				kill: id => this.#killSidePanelAgent(id),
				requestRender,
				onChange: listener => {
					const registry = AgentRegistry.global();
					const unsubscribeRegistry = registry.onChange(event => {
						if (
							event.type === "removed" ||
							registry.isInRootTree(event.ref.id, registry.rootForSession(this.session))
						) {
							listener(event);
						}
					});
					const unsubscribeObserver = this.#observerRegistry.onChange(() => listener());
					return () => {
						unsubscribeRegistry();
						unsubscribeObserver();
					};
				},
			}),
		);
		panel.registerView(
			"irc",
			new IrcSection({
				source: operatorIrcLogSource(() => this.session),
				openViewer: messageId => this.showIrcViewer(messageId === undefined ? undefined : { messageId }),
				requestRender,
			}),
		);
	}

	/**
	 * `i` on an Agents-view row. The IRC viewer cannot yet open a DM, so this
	 * starts one in the composer with `/irc <id> `, leaving a draft untouched.
	 */
	#messageSidePanelAgent(id: string): void {
		if (this.editor.getText().trim()) {
			this.showStatus(translate("overlays.side_panel.dm_draft_busy", { id }));
			return;
		}
		this.#sidePanelController.focusTranscript();
		this.editor.setText(`/irc ${id} `);
		this.ui.requestRender();
	}

	/** `r` on an Agents-view row: the Agent Hub's explicit revive. */
	#reviveSidePanelAgent(id: string): void {
		const ref = (this.collabGuest?.agentRegistry ?? AgentRegistry.global()).get(id);
		if (!ref) {
			this.showStatus(translate("overlays.interactive_mode.agent_gone"));
			return;
		}
		if (isAgentTranscriptReadOnly(ref)) {
			this.showStatus(translate("overlays.agent_hub.readonly_revive", { id }));
			return;
		}
		if (!canReviveAgent(ref)) {
			this.showStatus(translate("overlays.agent_hub.revival_requires_agent", { id, status: ref.status }));
			return;
		}
		const remote = this.collabGuest?.hubRemote;
		if (remote) {
			remote.revive(id);
			return;
		}
		AgentLifecycleManager.global()
			.ensureLive(id)
			.catch((error: unknown) => this.showStatus(error instanceof Error ? error.message : String(error)));
	}

	/** `x` on an Agents-view row: the Agent Hub's kill (abort, then release with a tombstone). */
	#killSidePanelAgent(id: string): void {
		const ref = (this.collabGuest?.agentRegistry ?? AgentRegistry.global()).get(id);
		if (!ref) {
			this.showStatus(translate("overlays.interactive_mode.agent_gone"));
			return;
		}
		if (isAgentTranscriptReadOnly(ref)) {
			this.showStatus(translate("overlays.agent_hub.readonly_kill", { id }));
			return;
		}
		const remote = this.collabGuest?.hubRemote;
		if (remote) {
			remote.kill(id);
			return;
		}
		const live = AgentRegistry.global().get(id);
		if (!live) return;
		void (async () => {
			try {
				if (live.status === "running" && live.session) await live.session.abort({ reason: USER_INTERRUPT_LABEL });
				await AgentLifecycleManager.global().release(id, live, { tombstone: true });
			} catch (error) {
				logger.warn("Side panel: kill failed", { id, error: String(error) });
				this.showStatus(error instanceof Error ? error.message : String(error));
			}
		})();
	}

	/**
	 * A click on an Agents-view row: a live or parked subagent opens in the main
	 * area (the hub's focus path, which revives a parked one); advisors and
	 * aborted agents are read-only transcripts, so the hub opens instead.
	 * Resolves when a focus request settles, so a second click can cancel a
	 * revival still in flight.
	 */
	#focusSidePanelAgent(id: string): Promise<void> | undefined {
		const ref = (this.collabGuest?.agentRegistry ?? AgentRegistry.global()).get(id);
		if (!ref) {
			this.showStatus(translate("overlays.interactive_mode.agent_gone"));
			return undefined;
		}
		if (ref.kind !== "sub" || ref.status === "aborted") {
			// Read-only transcripts open in the Agent Hub's transcript view, as its Enter does.
			this.showAgentHub({ initialTranscript: id });
			return undefined;
		}
		// A collab guest cannot focus the host's agents locally; the hub views them through the host.
		if (this.collabGuest) {
			this.showAgentHub();
			return undefined;
		}
		if (id === this.focusedAgentId) {
			this.invalidatePendingFocus();
			return undefined;
		}
		return this.focusAgentSession(id).catch((error: unknown) => {
			this.showStatus(error instanceof Error ? error.message : String(error));
		});
	}

	setClickHoverId(id: string | undefined): void {
		this.composer.setHoveredClickId(id);
	}

	clearTransientSessionUi(options?: { viewOnly?: boolean }): void {
		this.#hideSessionInfo();
		if (this.loadingAnimation) {
			this.loadingAnimation.stop();
			this.loadingAnimation = undefined;
		}
		if (this.autoCompactionLoader) {
			this.autoCompactionLoader.stop();
			this.autoCompactionLoader = undefined;
		}
		if (this.retryLoader) {
			this.retryLoader.stop();
			this.retryLoader = undefined;
		}
		this.statusContainer.disposeChildren();
		this.pendingShellContainer.disposeChildren();
		this.pendingMessagesContainer.disposeChildren();
		this.liveTranscriptContainer.disposeChildren();
		this.#clearJudgmentBatchProgress();
		this.#cancelModelCycleClearTimer();
		this.modelCycleContainer.disposeChildren();
		this.deferredCommandContainer.disposeChildren();
		this.#pendingCommandOutput = [];
		this.#pendingCommandOutputSessionId = undefined;
		this.#pendingCommandPreview = [];
		this.#pendingCommandOutputCommands = 0;
		// A view switch leaves the main session, and the input queued for it, in place. A session reset
		// hands a queued `/compact` and the input in the compaction queue back to the editor.
		if (!options?.viewOnly) this.#inputController.restoreCompactionQueueToEditor();
		this.streamingComponent = undefined;
		this.streamingMessage = undefined;
		this.lastAssistantUsage = undefined;
		this.servedModelTracker = new ServedModelTracker();
		this.pendingTools.clear();
	}
	readonly #uiHelpers: UiHelpers;
	#sttController: STTController | undefined;
	#xaiSttController: XaiSTTController | undefined;
	#wakeListener: WakeListener | undefined;
	#localVoice: LocalVoiceMode | undefined;
	#eventAudio: EventAudioObserver | undefined;
	#syncWakeListener: (() => void) | undefined;
	#dictationStarting = false;
	#micCursor: MicCursor | undefined;
	// Fork: the main-composer destination outlives extension editor replacements.
	readonly #xaiComposerDestination = {
		insertText: (text: string) => runWithoutDetachedDraft(() => this.#inputController.insertComposerSpeech(text)),
		submit: () => runWithoutDetachedDraft(() => this.#inputController.submitComposerSpeech()),
	};
	#xaiComposerMicState: SttState = "idle";
	#resizeHandler?: () => void;
	#observerRegistry: SessionObserverRegistry;
	/** The operator's IRC id while she is registered as a participant (issue #31). */
	#ircOperatorId: string | undefined;
	#releaseIrcOperator: (() => void) | undefined;
	#ircClient: OperatorIrcClient | undefined;
	/** Click override for the pinned jump-list density; undefined follows `display.pinnedAgents`. */
	#pinnedHudOverride: boolean | undefined;
	#eventBus?: EventBus;
	#subagentEventBus?: EventBus;
	#eventBusUnsubscribers: Array<() => void> = [];
	/** Mirror of `tui.mouse`, read by the TUI's per-frame inline mouse tracking probe. */
	#mouseCapture = false;
	/** A link-scheme change awaits its transcript rebuild; any rebuild before it covers it. */
	#extensionLinkRebuildPending = false;
	/** The fullscreen extension link browser while it is shown. */
	#linkBrowser: { component: LinkBrowserComponent; handle: OverlayHandle } | undefined;
	/** Fullscreen copy mode over the transcript while it is shown. */
	#copyMode: { component: TranscriptCopyModeComponent; handle: OverlayHandle } | undefined;
	/**
	 * The start of the viewed branch the link browser last found no extension link in: its first
	 * `checked` entries, the last of them `lastId`. They end where a user turn starts, so no later
	 * entry changes how they draw (as a tool result does its call's card). The next check replays
	 * only the entries after them, until the session, the link schemes, the width or the renderers
	 * change. It holds the session by id and the renderers weakly, so a finished subagent's
	 * session and extensions stay collectable.
	 */
	#linkBrowserMiss:
		| {
				sessionId: string;
				key: string;
				renderers: readonly WeakRef<AssistantTextRenderer>[];
				checked: number;
				lastId: string | undefined;
		  }
		| undefined;
	/** A rebuild of the transcript's terminal scrollback held back until the link browser closes. */
	#scrollbackRebuildPending = false;
	/**
	 * The scrollback replay queued for retired blocks that drew another presentation: one per
	 * frame, however many late results land before it. Any replay in between replaces it.
	 */
	#redrawReplay: RenderTimer | undefined;
	/** A scrollback replay is rendering. */
	#replaying = false;
	#observerUiSyncTimer?: NodeJS.Timeout;
	/** The tray's state and dock component; idle unless a native host advertises `tray`. */
	readonly #tray: Tray = new Tray({
		input: () =>
			collectTrayInput({
				observers: this.#observerRegistry,
				refs: getRunningSubagentBadgeRegistry(this.collabGuest, AgentRegistry.global()).list(),
				manager: this.session.asyncJobManager,
				snapshot: () => this.session.getAsyncJobSnapshot({ recentLimit: Number.POSITIVE_INFINITY }),
				irc: IrcBus.existing(),
				showAgents: cfgDisplayPinnedAgents.get(settings) !== "off",
				canFocus: this.collabGuest === undefined,
				reviving: this.#trayReviving,
			}),
		main: () => this.#trayMain.state(id => runsInlineAgent(this.#observerRegistry.getSessions(), id)),
		focusAgent: id => {
			this.focusAgentSession(id).catch((error: unknown) =>
				this.showError(error instanceof Error ? error.message : String(error)),
			);
		},
		showJobsSheet: selected => this.showJobsSheet(selected),
		stopAgent: id => this.#stopTrayAgent(id),
		cancelJob: id => {
			this.session.cancelAsyncJob(id);
		},
		requestRender: () => this.ui.requestRender(),
	});
	/** Agents being opened for viewing; see `TrayInput.reviving`. */
	readonly #trayReviving = new Set<string>();
	/** What the main agent is doing, as the tray's `main` prop says; follows the main session's events. */
	readonly #trayMain = new TrayMainActivity(false);
	/** The root job manager the tray repaints on, and how to stop listening to it. */
	#trayJobsListener: { manager: AsyncJobManagerApi; unsubscribe: () => void } | undefined;
	#traySyncTimer?: NodeJS.Timeout;
	/** Repaints the subagent HUD so live-preview elapsed markers advance between progress events. */
	#subagentPreviewTickTimer?: NodeJS.Timeout;
	/** Active subagent descriptions the todo HUD last rendered with (joined); see #flushObserverUiSync. */
	#todoHudSubagentKey: string | undefined;
	#runningSubagentCount = 0;
	/** Agents the hub can show, running or not: keeps the HUD agents segment up after the last one finishes. */
	#inspectableSubagentCount = 0;
	#agentRegistryUnsubscribe?: () => void;
	#agentRegistrySubscriptionTarget?: AgentHubRegistry;
	#subagentHudKey = "";
	#subagentSessionCosts = new WeakMap<object, AgentCostSnapshot>();
	#subagentCostHydratedRoot?: string;
	#mcpStatusOrder: string[] = [];
	#mcpPendingServers = new Set<string>();
	#mcpConnectedServers = new Set<string>();
	#mcpFailedServers = new Map<string, { error: string; sourcePath?: string }>();
	readonly #chatHost: ChatBlockHost = {
		requestRender: () => this.ui.requestRender(),
	};

	/** Root-scoped bus carrying this session tree's `task:subagent:*` frames. */
	get subagentEventBus(): EventBus | undefined {
		return this.#subagentEventBus;
	}

	constructor(
		session: AgentSession,
		version: string,
		setToolUIContext: (uiContext: ExtensionUIContext, hasUI: boolean) => void = () => {},
		lspServers: LspStartupServerInfo[] | undefined = undefined,
		mcpManager?: MCPManager,
		eventBus?: EventBus,
		composer?: Composer,
		subagentEventBus?: EventBus,
	) {
		this.session = session;
		this.sessionManager = session.sessionManager;
		this.settings = session.settings;
		const preferences = {
			quiet: cfgStartupQuiet.get(settings),
			composerShape: cfgComposerShape.get(settings),
			...this.#liveComposerPreferences(),
		};
		const wasStarted = composer?.started ?? false;
		setMagicKeywords(MAGIC_KEYWORDS);
		this.composer =
			composer ??
			new Composer({
				preferences,
				welcome: { version },
			});
		this.composer.setPreferences(preferences);
		this.ui = this.composer.ui;
		this.editor = this.composer.editor;
		this.editor.magicKeywordsEnabled = () => cfgMagicKeywordsEnabled.get(this.settings);
		this.editor.placeholder = () => this.#composerHint();
		this.editor.faint = () => this.#extensionUiController.askHoldsKeys();
		this.editor.onUpFromTop = () => this.#extensionUiController.focusAsk();
		this.editor.onUnclaimedTab = this.editor.onUpFromTop;
		this.editor.predictions = () => this.#eventController.composerPrediction.choices;
		this.editor.onPredictionAccepted = index => this.#eventController.composerPrediction.accepted(index);
		this.editor.onPredictionShown = () => this.#eventController.composerPrediction.shown();
		this.editor.composerState = () => this.#composerNativeState();
		this.editor.onToggleDictation = () => void this.#toggleComposerDictation();
		this.editor.imageReferenceHyperlink = imageReferenceHyperlink;
		this.editor.skillFilePath = name => this.skillCommands.get(`skill:${name}`)?.filePath;
		this.editor.resolveModelMention = selector => this.#resolveModelMentionChip(selector);
		this.editor.modelMentionSelector = agent => this.session.modelMentions.find(m => m.agent === agent)?.selector;
		this.editor.agentMentionColor = name =>
			this.agentMentions.mentionable(name) ? agentColorHex(theme, name) : undefined;
		this.editor.fileHyperlink = (filePath, text) => fileHyperlink(filePath, text, { line: 1 });
		this.#ownsStartedUi = wasStarted;
		this.keybindings = KeybindingsManager.inMemory();
		this.agent = session.agent;
		this.#version = version;
		this.#toolUiContextSetter = setToolUIContext;
		this.lspServers = lspServers;
		this.mcpManager = mcpManager;
		// An MCP sign-in can wait for the user mid-turn; like the auto-QA and cfg:// prompts below, it runs as a wait for
		// the user (AgentSession.waitForUser).
		this.mcpManager?.setAuthHandler((serverName, challenge) =>
			this.session.waitForUser(() => new MCPCommandController(this).handleMCPAuthChallenge(serverName, challenge)),
		);
		this.#eventBus = eventBus;
		this.#subagentEventBus = subagentEventBus;
		if (eventBus) {
			this.#eventBusUnsubscribers.push(
				eventBus.on(LSP_STARTUP_EVENT_CHANNEL, data => {
					if (cfgStartupQuiet.get(this.settings)) return;
					this.#handleLspStartupEvent(data as LspStartupEvent);
				}),
			);
			this.#eventBusUnsubscribers.push(
				eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, data => {
					if (!isMcpConnectionStatusEvent(data)) {
						logger.warn("Ignoring malformed mcp:connection-status event", {
							data,
						});
						return;
					}
					this.#handleMcpConnectionStatusEvent(data);
				}),
			);
		}

		setTuiTight(cfgTuiTight.get(settings));
		setMarkdownColorful(cfgTuiColorfulMarkdown.get(settings));
		setMarkdownMermaidRendering(cfgTuiRenderMermaid.get(settings));
		setSvgFigureRendering(cfgTuiRenderSvg.get(settings));
		this.#applyEmbedSetting();
		this.#applyAutoGraphSetting();
		this.#applyTextSizingSetting();
		// Keep generic pi-tui renderers aligned with the coding-agent setting.
		applyFileLinkSetting();
		applyHyperlinkSetting();
		// The TUI polls the provider every frame, so it reads a field kept in sync by
		// subscription rather than resolving the setting per render.
		// Session settings overlay the global layer and forward its changes.
		this.#mouseCapture = cfgTuiMouse.get(this.settings);
		this.#eventBusUnsubscribers.push(
			cfgTuiMouse.listen(this.settings, on => {
				const linksWereAvailable = extensionLinkClicksAvailable();
				this.#mouseCapture = on;
				// With the hint key unbound, the mouse is the only way to activate extension links.
				if (extensionLinkClicksAvailable() !== linksWereAvailable) this.#redrawExtensionLinks();
				// Dropping capture must also drop the band: with reporting off no
				// motion event will ever arrive to clear a mid-hover highlight.
				// The controller cache goes too, or a re-enable plus motion over
				// the same card would look unchanged and skip restoring the band.
				if (!on) {
					this.composer.setHoveredClickId(undefined);
					this.#inputController?.clearHoverHighlight();
				}
				this.ui.requestRender();
			}),
		);
		this.ui.setInlineMouseTrackingProvider(() => this.#mouseCapture);
		setExtensionLinkPicking(this.#linkPickable);
		// Tern's native view routes link clicks itself, so claimed links stop (or start) being
		// pickable here: re-run the renderers reading `getLinkClicksAvailable()`.
		this.#eventBusUnsubscribers.push(
			onNativeRenderingChange(() => {
				if ((this.viewSession.extensionRunner?.getLinkSchemes().length ?? 0) > 0) this.#redrawExtensionLinks();
				// Rows draw no tray: stop the work that feeds it until a tray host describes again.
				if (!isNativeRendering()) this.#releaseTray();
			}),
		);
		this.#eventBusUnsubscribers.push(() => {
			this.#releaseTray();
			this.#tray.dispose();
		});
		this.chatContainer = new TranscriptContainer();
		this.pendingMessagesContainer = new PendingLiveOutputContainer(this);
		this.liveTranscriptContainer = new AnchoredLiveContainer();
		this.pendingShellContainer = new AnchoredLiveContainer();
		this.askContainer = new AskContainer();
		this.progressHudContainer = new AnchoredLiveContainer();
		this.progressHudContainer.addChild(this.#judgmentBatchProgressHud);
		this.progressHudContainer.addChild(this.#downloadActivityHud);
		this.progressHudContainer.addChild(this.#chainProgressHud);
		this.progressHudContainer.addChild(this.backgroundCompaction);
		this.#eventBusUnsubscribers.push(onDownloadActivity(activity => this.#downloadActivityHud.update(activity)));
		this.statusContainer = new StatusHudContainer(this);
		this.todoContainer = new TodoHudContainer(this);
		this.#sidePanelController = new SidePanelController({
			ui: this.ui,
			composer: this.composer,
			settings: this.settings,
			keybindings: this.keybindings,
		});
		this.#observerRegistry = new SessionObserverRegistry();
		this.#registerSidePanelViews();
		this.subagentContainer = new SubagentHudContainer(this);
		this.btwContainer = new AnchoredLiveContainer();
		this.omfgContainer = new AnchoredLiveContainer();
		this.cleanseContainer = new AnchoredLiveContainer();
		this.errorBannerContainer = new AnchoredLiveContainer();
		this.modelCycleContainer = new AnchoredLiveContainer();
		this.deferredCommandContainer = new AnchoredLiveContainer();
		this.reportContainer = new AnchoredLiveContainer();
		if (eventBus) {
			this.#eventBusUnsubscribers.push(
				eventBus.on(JUDGMENT_BATCH_PROGRESS_EVENT_CHANNEL, data => {
					if (!isJudgmentBatchProgress(data)) {
						logger.warn("Ignoring malformed eval:judgment-batch-progress event", { data });
						return;
					}
					this.#handleJudgmentBatchProgress(data);
				}),
			);
		}
		this.#applyVimMode(this.editor);
		this.editor.viewportRowsProvider = () => this.ui.terminal.rows;
		this.editor.onAutocompleteCancel = () => {
			this.ui.requestRender(true);
		};
		this.editor.onAutocompleteUpdate = () => {
			this.ui.requestRender();
		};
		this.editor.setShimmerRepaintHandler(() => this.ui.requestComponentRender(this.editor));
		this.#syncEditorMaxHeight();
		// Sync editor geometry only. TUI owns the alternate-buffer drag paint and
		// settled normal-buffer repaint for each SIGWINCH.
		this.#resizeHandler = () => {
			this.#syncEditorMaxHeight();
		};
		process.stdout.on("resize", this.#resizeHandler);
		setWordPredictionHost(textPredictionBackend);
		try {
			this.historyStorage = HistoryStorage.open();
			this.editor.setHistoryStorage(this.historyStorage);
			this.historyStorage.setSessionResolver(() => this.sessionManager.getSessionId());
			// The prediction daemon learns from history.db; nudge it once each prompt is durable.
			this.historyStorage.setAddListener(syncTextPrediction);
			this.historyStorage.setErrorListener(() => {
				this.showWarning(translate("overlays.interactive_mode.prompt_history_save_failed"));
			});
		} catch (error) {
			logger.warn("History storage unavailable", { error: String(error) });
		}
		this.editorTopGapContainer = new Container();
		this.editorTopGapContainer.addChild(new EditorTopGap(() => this.statusRowOccupied));
		this.hookWidgetContainerAbove = new Container();
		this.hookWidgetContainerBelow = new Container();
		this.attachmentChipsContainer = new Container();
		const attachmentChips = new AttachmentChipsBand(this.editor, this.ui.imageBudget, () => this.ui.requestRender());
		this.attachmentChipsContainer.addChild(attachmentChips);
		this.editor.attachmentChips = attachmentChips;
		// Restored drafts (esc-esc, /tree, branch) re-materialize chip links off the render
		// path so their chip tokens become clickable again instead of degrading to dead text.
		this.editor.draftImageLinkMaterializer = images => materializeImageChipLinks(images, this.sessionManager);
		// Transcript images without a file of their own (pasted, tool-produced, rendered figures)
		// link to a blob copy of their bytes, the same store that backs composer chips.
		this.#disposeImageBlobWriter = setImageBlobWriter((data, options) =>
			this.sessionManager.putBlobSync(data, options),
		);
		this.editorContainer = new Container();
		this.editorContainer.addChild(this.editor);
		this.statusLine = new StatusLineComponent(session, statusLineHost);
		// Native segment clicks open what their slash commands and keys open.
		this.statusLine.onNativeAction = action => {
			switch (action) {
				case "status.model":
					this.showModelSelector({ temporaryOnly: true });
					return;
				case "status.context":
					this.handleContextCommand();
					return;
				case "status.git":
					this.showGitUi();
					return;
				case "status.cost":
				case "status.usage":
					void this.handleUsageCommand();
					return;
				// Only the main session has a cache warmer, so a focused subagent's bar shows no
				// cache marker: this click always comes from the main session's marker.
				case "status.cache":
					void this.handleSessionCommand();
					return;
				case "status.path":
					openPath(this.sessionManager.getCwd());
					return;
				// The tree position shows only for the main session, which `/tree` navigates.
				case "status.tree":
					this.showTreeSelector();
					return;
			}
		};
		// A TSP terminal has no status strip: the tab title carries the PR.
		this.statusLine.onNativePullRequest = pr => setTerminalTitlePullRequest(pr?.number);
		this.statusLine.setAutoCompactEnabled(session.autoCompactionEnabled);
		if (session.chatMode) this.statusLine.setHookStatus("chat-mode", chatModeLabel(session.chatMode.mode));
		this.#codexResetFireworksController = new CodexResetFireworksController(this);
		this.statusLine.setCodexResetFireworksHandler(event => {
			this.#codexResetFireworksController.show(event);
		});
		this.statusLine.setResetExpiryNoticeHandler(notice => this.showWarning(notice));
		// Vibe worker tok/s aggregator — keeps the status-line render layer off
		// the heavy vibe/task dependency graph. The director is often idle while
		// workers stream, so without this the tok/s badge would show a stale
		// value while parallel work is actively generating tokens.
		this.statusLine.setVibeWorkerTokenRateProvider(() =>
			aggregateVibeWorkerTokensPerSecond(this.session.getAgentId() ?? MAIN_AGENT_ID),
		);

		this.hideToolActivity = cfgDisplayHideToolActivity.get(settings);
		this.chatContainer.setToolActivityVisible(!this.hideToolActivity);
		this.hideThinkingBlock = cfgHideThinkingBlock.get(settings);
		this.proseOnlyThinking = cfgProseOnlyThinking.get(settings);
		this.expandThinkingBlocks = cfgExpandThinkingBlocks.get(settings);

		// Store pending commands for init() where file commands are loaded async
		this.#pendingSlashCommands = this.#buildPendingSlashCommands();

		this.#uiHelpers = new UiHelpers(this);
		this.#btwController = new BtwController(this);
		this.#tanCommandController = new TanCommandController(this);
		this.#issueCommandController = new IssueCommandController(this);
		this.#omfgController = new OmfgController(this);
		this.#cleanseController = new CleanseCommandController(this);
		this.#extensionUiController = new ExtensionUiController(this);
		this.#eventController = new EventController(this);
		this.#commandController = new CommandController(this);
		this.#todoCommandController = new TodoCommandController(this);
		this.#liveCommandController = new LiveCommandController(this);
		this.#selectorController = new SelectorController(this);
		this.#focusController = new SessionFocusController(this);
		this.#inputController = new InputController(this);
		this.collabController = new CollabController(this);
		this.session.setPromptDropped?.(prompt => this.restoreDroppedPrompt(prompt));
	}

	#handleJudgmentBatchProgress(progress: JudgmentBatchProgress): void {
		const pendingClear = this.#judgmentBatchProgressClearTimers.get(progress.id);
		if (pendingClear) {
			clearTimeout(pendingClear);
			this.#judgmentBatchProgressClearTimers.delete(progress.id);
		}

		this.#judgmentBatchProgressHud.update(progress);
		if (!progress.running) {
			const timer = setTimeout(() => {
				this.#judgmentBatchProgressClearTimers.delete(progress.id);
				this.#judgmentBatchProgressHud.delete(progress.id);
				this.ui.requestRender();
			}, JUDGMENT_BATCH_PROGRESS_RETAIN_MS);
			timer.unref?.();
			this.#judgmentBatchProgressClearTimers.set(progress.id, timer);
		}
		this.ui.requestRender();
	}

	#clearJudgmentBatchProgress(requestRender = false): void {
		for (const timer of this.#judgmentBatchProgressClearTimers.values()) clearTimeout(timer);
		this.#judgmentBatchProgressClearTimers.clear();
		this.#judgmentBatchProgressHud.clear();
		if (requestRender) this.ui.requestRender();
	}

	#handleMcpConnectionStatusEvent(event: McpConnectionStatusEvent): void {
		if (cfgStartupQuiet.get(this.settings)) return;
		if (event.type === "connecting") {
			this.#mcpStatusOrder = [];
			this.#mcpPendingServers.clear();
			this.#mcpConnectedServers.clear();
			this.#mcpFailedServers.clear();
			for (const serverName of event.serverNames) {
				this.#trackMcpStatusServer(serverName);
				this.#mcpPendingServers.add(serverName);
			}
		} else if (event.type === "reconnecting") {
			this.#trackMcpStatusServer(event.serverName);
			this.#mcpConnectedServers.delete(event.serverName);
			this.#mcpFailedServers.delete(event.serverName);
			this.#mcpPendingServers.add(event.serverName);
		} else if (event.type === "connected") {
			this.#trackMcpStatusServer(event.serverName);
			this.#mcpPendingServers.delete(event.serverName);
			this.#mcpFailedServers.delete(event.serverName);
			this.#mcpConnectedServers.add(event.serverName);
		} else {
			this.#trackMcpStatusServer(event.serverName);
			this.#mcpPendingServers.delete(event.serverName);
			this.#mcpConnectedServers.delete(event.serverName);
			this.#mcpFailedServers.set(event.serverName, {
				error: event.error,
				sourcePath: event.sourcePath,
			});
		}

		const message = formatMCPConnectionStatusMessage({
			pendingServers: this.#orderedMcpStatusServers(this.#mcpPendingServers),
			connectedServers: this.#orderedMcpStatusServers(this.#mcpConnectedServers),
			failedServers: this.#orderedMcpStatusFailures(),
		});
		// Progress of every server connecting or failing: a toast per change
		// is noise on a native terminal (Tern), so it stays in the ANSI transcript.
		// Keyed so the line updates in place across notices shown meanwhile.
		if (message) this.showStatus(message, { toast: false, key: "mcp-status" });
	}

	#trackMcpStatusServer(serverName: string): void {
		if (!this.#mcpStatusOrder.includes(serverName)) {
			this.#mcpStatusOrder.push(serverName);
		}
	}

	#orderedMcpStatusServers(servers: ReadonlySet<string>): string[] {
		return this.#mcpStatusOrder.filter(serverName => servers.has(serverName));
	}

	#orderedMcpStatusFailures(): McpConnectionFailure[] {
		return this.#mcpStatusOrder.flatMap(serverName => {
			const failure = this.#mcpFailedServers.get(serverName);
			return failure === undefined ? [] : [{ serverName, ...failure }];
		});
	}

	playWelcomeIntro(): void {
		this.composer.playWelcomeIntro();
	}

	async #ensureChroniclerSessionConsent(): Promise<void> {
		const sessionId = this.session.sessionId;
		const preference = cfgChroniclerEnabled.get(this.settings);
		let enabled = preference === true;
		if (preference === "ask") {
			let decision = this.#chroniclerConsent.get(sessionId);
			if (!decision) {
				// The runtime treats ask as off until this session-only decision settles.
				decision = this.showHookConfirm(translate("overlays.interactive_mode.enable_chronicler"), "");
				this.#chroniclerConsent.set(sessionId, decision);
			}
			enabled = await decision;
			if (this.session.sessionId !== sessionId) return;
			await this.session.setChroniclerEnabled(enabled);
		}
		if (enabled) await this.session.ensureChroniclerStartupNotice();
	}

	async init(options: InteractiveModeInitOptions = {}): Promise<void> {
		if (this.isInitialized) return;
		this.#idleMaintenanceActivity.scheduledTurn = target =>
			target === this.session &&
			(this.#goalContinuationTimer !== undefined ||
				this.#pendingGoalContinuationTurns > 0 ||
				this.#loopAutoSubmitTimer !== undefined ||
				this.#pendingLoopIterations > 0);
		this.#idleMaintenanceActivity.presentRecap = recap => this.#eventController.presentIdleRecap(recap);
		this.syncIdleMaintenanceView();

		// Fresh dialog lifetime: a previous stop (if this mode is ever
		// re-initialized) left the old controller aborted, and approvals queued
		// behind the approval mutex must prompt on a live signal, not a dead one.
		this.#dialogLifetime.abort();
		this.#dialogLifetime = new AbortController();

		this.keybindings = logger.time("InteractiveMode.init:keybindings", () => KeybindingsManager.create());
		// Before first paint, so hints the user already learned never flash on.
		await logger.time("InteractiveMode.init:hintUsage", () => hintUsage.load());

		// Route SIGINT/SIGTERM/SIGHUP/uncaughtException through the same teardown
		// the TUI Ctrl+C keypress path performs: persist the in-progress editor
		// draft for `--resume`, then dispose the session (which emits the extension
		// `session_shutdown` event, cancels the owned async job manager, disposes
		// eval kernels, releases owned browser tabs, and closes the session
		// manager). Without this callback a real kernel signal would drop the
		// draft, skip the `session_shutdown` contract from `shared-events.ts`,
		// and orphan background bash/task processes (issue #4080). The registered
		// callback and `shutdown()` share one promise-memoized teardown, so a
		// signal arriving mid-shutdown no-ops instead of racing a second dispose.
		this.#signalTeardown = createSessionTeardown({
			getDraftText: () => this.#inputController.getDraftText(),
			beginDispose: () => {
				this.#closeAttempt?.abort();
				this.session.beginDispose();
				this.statusLine.dispose();
			},
			saveDraft: text => this.sessionManager.saveDraft(text),
			disposeSession: async reason => {
				await this.#btwController.dispose();
				await this.session.dispose({
					mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS,
					reason,
				});
			},
		});
		// Forward the postmortem reason (SIGTERM/SIGHUP/uncaughtException/…) so the
		// persisted `session_exit` diagnostic carries the real trigger. Postmortem
		// runs callbacks in REVERSE registration order — this callback (registered
		// after the AgentSession constructor's `agent-session:<id>` recorder) runs
		// FIRST and its dispose() would otherwise persist the generic "dispose".
		this.#cleanupUnsubscribe = postmortem.register("session-teardown", reason => this.#signalTeardown!(reason));

		// Wire the report_tool_issue consent gate to the Yes/No dialog popup.
		// The handler is process-global — subagent tools (which can't reach
		// `showHookSelector` on their own) resolve through this exact closure.
		// `Settings.instance` is the disk-backed singleton; passing it explicitly
		// guarantees the decision persists even when the prompt is triggered
		// from a subagent whose own `Settings` is an in-memory snapshot.
		setAutoQaConsentHandler(() => this.session.waitForUser(() => this.#promptAutoQaConsent()), Settings.instance);
		// Same wiring for cfg:// writes: every settings change the agent makes is
		// confirmed here, and `/save` persists to disk. Subagents and headless
		// sessions are refused by the handler before reaching this host. Changes
		// to this session's settings get the settings panel's in-process side
		// effects (a `defaultThinkingLevel` change also switches the live session).
		setCfgApprovalHost({
			// With `ask.timeout` set the prompt settles on its own and the turn goes on, so it stays agent time,
			// like a timed `ask`.
			approve: (request, options) =>
				askTimeoutMs(this.session.settings) === undefined
					? this.session.waitForUser(() => this.#promptCfgChange(request, options?.signal))
					: this.#promptCfgChange(request, options?.signal),
			applied: change => {
				if (change.settings !== this.session.settings) return;
				this.#selectorController.handleSettingChange(change.path, change.value);
			},
			persistentSettings: Settings.instance,
		});

		await logger.time(
			"InteractiveMode.init:slashCommands",
			this.refreshSlashCommandState.bind(this),
			getProjectDir(),
			this.session.slashCommands,
		);

		const startupQuiet = cfgStartupQuiet.get(settings);
		this.composer.setPreferences({ quiet: startupQuiet });
		this.composer.updateWelcome({ version: this.#version });
		this.#syncHeaderExtras();
		this.statusLine.watchBranch(() => this.ui.requestRender());
		this.composer.setStatusComponent(this.statusLine);

		this.composer.setRuntimeChildren(
			[
				this.chatContainer,
				this.pendingShellContainer,
				this.pendingMessagesContainer,
				this.todoContainer,
				this.subagentContainer,
				this.btwContainer,
				this.reportContainer,
				this.omfgContainer,
				this.cleanseContainer,
				this.errorBannerContainer,
				this.modelCycleContainer,
				this.deferredCommandContainer,
				this.liveTranscriptContainer,
				// Background progress and the running chain are editor-anchored, above the
				// working/throughput/title row, and update independently of transcript output.
				this.progressHudContainer,
				// The ask waiting for answers, over the working row and the composer, a blank row under it
				// (natively it flows at the transcript's end).
				this.askContainer,
				// Working loader / transient status sits below the sticky todo + subagent
				// HUDs, just above the editor's hook-widget top margin — so it reads next to
				// the prompt while keeping the one-line gap above the editor (the band
				// composer collapses that gap so its status band sits flush).
				this.statusContainer,
				this.attachmentChipsContainer,
				this.editorTopGapContainer,
				this.hookWidgetContainerAbove,
				this.editorContainer,
				this.hookWidgetContainerBelow,
			],
			{
				// Natively the HUD pills lead the dock, aboveEditor hook widgets sit
				// over the working row (the tray's header, so nothing comes between
				// the two), queued messages sit between the working row and the
				// composer, and the attachment chips live inside the composer. The
				// terminal spaces the dock itself, so the editor's top margin stays out.
				nativeDock: [
					new HudPillsRow(this),
					this.btwContainer,
					this.omfgContainer,
					this.cleanseContainer,
					this.errorBannerContainer,
					this.modelCycleContainer,
					this.deferredCommandContainer,
					this.progressHudContainer,
					this.hookWidgetContainerAbove,
					this.statusContainer,
					{ component: this.#tray, feature: "tray" },
					this.pendingMessagesContainer,
					this.editorContainer,
					this.hookWidgetContainerBelow,
				],
				// Deferred shell runs are transcript output: natively they flow at its
				// end, where they stay when they move in, not pinned over the composer.
				// An ask waiting for answers follows them, right above the composer.
				nativeTail: [this.pendingShellContainer, this.askContainer],
				// A docked report or a waiting ask covers the transcript while it is
				// open; closing it brings the rows back instead of leaving them in
				// scrollback.
				coveringChrome: [this.reportContainer, this.askContainer],
			},
		);
		this.#sidePanelController.applySettings();
		this.ui.setFocus(this.editor);
		this.syncComposerShape();

		this.#inputController.setupKeyHandlers();
		this.#inputController.setupEditorSubmitHandler();
		// Native transcript controls (user-message toolbar, error-frame actions)
		// run the same commands as their key bindings.
		setTranscriptActionHandler(action => {
			switch (action.act) {
				case "retry":
					void this.#inputController.handleRetry();
					return;
				case "switch-model":
					this.showModelSelector({ temporaryOnly: true });
					return;
				case "rewind":
					this.showUserMessageSelector();
					return;
				case "turn":
					void this.#selectorController.runTurnAction(action.turn, action.message);
					return;
				case "resume":
					this.handleResumeSession(action.path, { followContinuation: true }).catch((error: unknown) =>
						this.showError(error instanceof Error ? error.message : String(error)),
					);
					return;
				case "copy":
					copyToClipboard(action.text).then(
						() => this.showStatus(t("interactive.copy.success")),
						(error: unknown) =>
							this.showWarning(
								t("interactive.copy.error", { error: error instanceof Error ? error.message : String(error) }),
							),
					);
					return;
				case "spotlight":
					void this.#showSpotlightSheet(action.spotlight, action.reduced);
			}
		});

		// Wire observer registry to EventBus
		if (this.#eventBus) {
			this.#observerRegistry.subscribeToEventBus(this.#eventBus, this.#subagentEventBus ?? this.#eventBus);
		}
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
		this.#registerIrcOperator();
		this.syncRunningSubagentBadge();
		this.#observerRegistry.onChange(() => {
			this.#scheduleObserverUiSync();
		});
		// `/pause` stops the live-preview tick (the fullscreen pause screen covers
		// the HUD); resuming repaints so elapsed markers catch up immediately.
		this.#eventBusUnsubscribers.push(
			agentPauseGate.onChange(paused => {
				if (!cfgDisplaySubagentLivePreview.get(settings)) return;
				this.#renderSubagentList();
				if (!paused) this.ui.requestRender();
			}),
		);
		// Let the transient todo tool result light up pending todos executed by a
		// live subagent, matching the sticky HUD's active set (#5873).
		setActiveTodoDescriptionsProvider(() => this.#getActiveSubagentDescriptions());
		setModelIdPrefixSource(provider => this.session.modelRegistry.chatModelIdPrefix(provider));

		// Load initial todos
		await logger.time("InteractiveMode.init:todos", () => this.#loadTodoList());

		if (process.platform === "darwin" && TERMINAL.id === "wezterm" && !isInsideTerminalMultiplexer()) {
			this.#eventBusUnsubscribers.push(startMacOSAppearanceReprobeFallback(this.ui.terminal));
		}

		// A prepaint Composer may already own raw mode and the render loop.
		if (!this.#ownsStartedUi) {
			this.composer.start({
				clearScrollback: options.clearInitialTerminalHistory === true,
				playWelcomeIntro: !options.suppressWelcomeIntro,
			});
			this.#ownsStartedUi = true;
		}
		pushTerminalTitle();
		// Claim the terminal title before any session update: this is the one path
		// that releases the teardown latch, so a late async `setSessionTerminalTitle`
		// after shutdown can never write into the parent shell's tab.
		initTerminalTitleState();
		setTerminalTitleStateEnabled(cfgTuiTitleState.get(this.settings));
		setTerminalTitleSpinnerStyle(cfgTuiTitleSpinner.get(this.settings));
		setTerminalTitleSpinnerInterval(cfgMotionResolved.get(this.settings).spinnerInterval);
		initProgramStatus({ startupRun: options.startupRun });
		setProgramStatusEnabled(cfgTerminalProgramStatus.get(this.settings));
		const unsubscribeProgramStatus = this.ui.terminal.onProgramStatusSupport?.(supported => {
			setProgramStatusSupported(supported);
			this.ui.requestRender();
		});
		if (unsubscribeProgramStatus) this.#eventBusUnsubscribers.push(unsubscribeProgramStatus);
		// OSC 133;A starts a shell prompt and may drop the current status
		// record. Confirmed OSC 7501 receivers omit the mark while working or
		// blocked; only a frame that writes the mark needs a status replacement.
		this.#eventBusUnsubscribers.push(
			this.ui.addFrameWriteListener(frame => {
				if (frame.includes("\x1b]133;A\x07")) resendProgramStatus();
			}),
		);
		setTerminalSessionSource({
			file: () => this.sessionManager.getSessionFile(),
			cwd: () => this.sessionManager.getCwd(),
		});
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		// Seeds the border, the status-line `vim` segment, and the cursor shape in one call.
		// Deliberately here rather than beside #applyVimMode in the constructor: that runs before
		// #focusController exists, which updateEditorBorderColor dereferences.
		this.#syncVimStatus(this.editor);
		void this.#syncSessionPinned();
		// Single side-effect point for title changes: every setSessionName caller
		// (first-input titling, /rename, extension renames, plan seeding, replan
		// refresh) gets the terminal title + accent updates from here. Registered
		// before initHooksAndCustomTools/#reconcileModeFromSession/#enterPlanMode —
		// all of which can reach setSessionName during init.
		this.#eventBusUnsubscribers.push(
			this.sessionManager.onPersistenceError(error => {
				const detail = truncateToWidth(
					replaceTabs(sanitizeText(error.message)).replace(/[\r\n]+/g, " "),
					TRUNCATE_LENGTHS.LINE,
				);
				this.showWarning(
					translate("overlays.interactive_mode.session_persistence_failed", { detail: `${detail}` }),
				);
			}),
			this.sessionManager.onPersistenceNotice(notice => this.showWarning(formatPersistenceNotice(notice))),
			this.sessionManager.onSessionNameChanged(() => {
				setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
				this.#handleSessionAccentInputsChanged();
			}),
			// Fork and branch adopt a new session file without retitling.
			this.session.registerSessionChangeCallback(() => {
				reportTernSession();
				void this.#syncSessionPinned();
			}),
		);
		this.#syncEditorMaxHeight();
		this.isInitialized = true;
		// The startup composer is already visible. Commit the complete runtime
		// tree before session_start hooks/reconciliation continue; renderNow keeps
		// TUI's multiplexer, output-backlog, and image safety gates.
		this.ui.renderNow();

		const streamCwd = this.sessionManager.getCwd();
		this.#streamPublisher =
			(await StreamPublisher.connectLazy({
				cwd: streamCwd,
				sessionId: this.sessionManager.getSessionId(),
				title: path.basename(streamCwd),
				tui: this.ui,
				loadRedactor: () => StreamRedactor.load(streamCwd, cfgStreamRedactPatterns.get(this.settings)),
				onStatus: status => {
					this.statusLine.setStreamStatus(status);
					this.ui.requestRender();
				},
				onChat: message => {
					const chat = truncateToWidth(
						replaceTabs(sanitizeText(`${message.name}: ${message.text}`)).replace(/[\r\n]+/g, " "),
						TRUNCATE_LENGTHS.LINE,
					);
					this.showStatus(chat);
				},
			})) ?? undefined;
		if (this.#streamPublisher) {
			this.ui.renderNow();
			// Live stream redaction follows `stream.redactPatterns` edits; only the
			// newest edit's load applies, however the async loads interleave.
			let redactorLoads = 0;
			this.#eventBusUnsubscribers.push(
				cfgStreamRedactPatterns.listen(this.settings, async patterns => {
					const load = ++redactorLoads;
					const redactor = await StreamRedactor.load(streamCwd, patterns);
					if (load === redactorLoads) this.#streamPublisher?.setRedactor(redactor);
				}),
			);
		}

		// Prewarm the local tiny-title worker off the submit hot path: spawn it
		// now, idle and unref'd, so the first submit reuses a live subprocess
		// instead of paying spawn latency ahead of the first frame (issue #6462).
		// No-ops for the online default and for already-named sessions that will
		// not be titled. Deferred via setImmediate so it runs AFTER the render
		// callback requestRender(true) queued above (immediates are FIFO) — the
		// spawn syscall never lands in the same loop turn ahead of the first paint.
		setImmediate(() => {
			// Resumed sessions paint their restored transcript (code blocks, diffs)
			// right after init; warm the native syntax set (~60ms, ~24 MiB) off-thread
			// so that paint does not build it on the JS thread. Fresh sessions skip it
			// and pay the cost lazily on the first highlight, if any.
			if (this.session.messages.length > 0) void warmHighlighter();
			// Open the model API connection while the user reads the first frame.
			this.session.prewarmModelConnection();
			if (!$env.PI_NO_TITLE && !this.sessionManager.getSessionName()) {
				this.#inputController.prewarmTinyTitleModel();
			}
		});

		// Host the session before extension hooks run: a dialog raised from a
		// `session_start` hook is then retained for the first writer that joins.
		// The relay connection proceeds in the background and never blocks init.
		// The owning caller keeps guest mutations gated through its full outer
		// startup; early dialog answers do not require that readiness signal.
		if (options.autoStartCollab === true) this.collabController.autoStart();
		await this.#ensureChroniclerSessionConsent();

		// Initialize hooks with TUI-based UI context
		await logger.time("InteractiveMode.init:hooks", () => this.initHooksAndCustomTools());
		// A live `disabledExtensions` edit suspends or resumes extensions: drop (or restore) their link
		// schemes and renderers from the transcript.
		const extensionRunner = this.session.extensionRunner;
		if (extensionRunner) {
			this.#eventBusUnsubscribers.push(
				extensionRunner.onSuspensionChange(() => {
					this.#applyExtensionLinks();
					this.#redrawExtensionLinks();
					this.#syncTranscriptPresenters();
				}),
			);
		}
		this.#eventBusUnsubscribers.push(
			// Process-wide: another session's runner (a subagent's) registering a presenter leaves the
			// main set unchanged, and the transcript is not asked again.
			onTranscriptPresentersChanged(() => this.#syncTranscriptPresenters()),
			// A block with rows already in scrollback drew another presentation (a late result while
			// it was partly retired): those rows are stale, so replay once by the next frame.
			onTranscriptPresentationRedrawn(block => {
				// A replay redraws every block from scratch: what it draws is what scrollback now holds.
				// One already owed (queued, or held back until the link browser closes) covers this block.
				if (this.#redrawReplay || this.#scrollbackRebuildPending || this.#replaying || isNativeRendering()) return;
				if (!this.chatContainer.children.includes(block) || this.chatContainer.canRemoveBlock(block)) return;
				this.#queueRedrawReplay();
			}),
			// A replay that came due while the TUI was stopped (an external editor) was skipped.
			this.ui.addStartListener(() => {
				if (this.#redrawReplay) this.#queueRedrawReplay();
			}),
		);
		this.#applyTranscriptPresenters();
		this.#eventBusUnsubscribers.push(() => {
			this.#redrawReplay?.cancel();
			this.#redrawReplay = undefined;
		});

		// Restore mode from session (e.g. plan mode on resume)
		this.session.setSessionBeforeSwitchReconciler?.(async () => {
			await this.#eventAudio?.command("off");
			await this.#liveCommandController.stop();
			await this.#quiesceVibeForSessionSwitch();
		});
		this.session.setSessionSwitchReconciler?.(async () => {
			await this.#ensureChroniclerSessionConsent();
			await this.#reconcileModeFromSession({ preserveActiveGoal: true });
		});
		await logger.time("InteractiveMode.init:reconcileMode", () => this.#reconcileModeFromSession());
		this.#modesRestored = true;

		// Brand-new sessions optionally start in plan mode when the user has made it
		// the startup default. "Brand-new" means the resolved branch carries no
		// conversation context (buildSessionContext().messages — covers messages,
		// custom messages, branch summaries, and compaction summaries) and the user
		// set no explicit `mode_change` (which #reconcileModeFromSession just
		// restored). SDK startup metadata and extension `custom` state entries are
		// ignored. This way `npi --continue` (or auto-resume) that finds no recent
		// session and creates a fresh one still honors the default, while a session
		// with restored context or an explicit mode keeps its reconciled mode. Not
		// part of the switch reconciler above: the plan-approval → execution handoff
		// and loop resets also start sessions through handleClearCommand and must
		// never be dragged back into plan mode; user-initiated /new re-applies the
		// default through handleNewCommand instead.
		await this.#applyPlanModeDefault();

		// Restore unsent editor draft from previous session shutdown (Ctrl+D).
		// One-shot: consumeDraft removes the sidecar after read so the next
		// resume does not re-restore the same text. Text typed while startup
		// ran stays after it, where the caret lands.
		try {
			const draft = await logger.time("InteractiveMode.init:draft", () => this.sessionManager.consumeDraft());
			if (draft) {
				this.editor.setText(draft + this.editor.getText());
				this.updateEditorBorderColor();
				this.ui.requestRender();
			}
		} catch (err) {
			logger.warn("Failed to restore session draft", { error: String(err) });
		}

		// Subscribe to agent events
		this.#subscribeToAgent();
		this.#eventAudio = new EventAudioObserver(this.session, this.#subagentEventBus ?? this.#eventBus, {
			warning: message => this.showWarning(message),
			blocked: () =>
				this.liveCallActive ||
				vocalizer.isSpeaking() ||
				(this.#sttController?.state ?? "idle") !== "idle" ||
				this.#xaiComposerMicState !== "idle" ||
				(this.#wakeListener?.capturing ?? false) ||
				(this.#localVoice?.capturing ?? false),
		});
		this.#localVoice = new LocalVoiceMode({
			settings: this.settings,
			controller: new STTController({
				settings: this.settings,
				registry: this.session.modelRegistry,
				getSessionId: () => this.session.sessionId,
			}),
			request: async text => {
				if (this.liveCallActive) throw new Error("End the live call before using local voice");
				const sessionId = this.session.sessionId;
				const previous = this.session.messages.at(-1);
				await this.session.prompt(text, { throwOnDrop: true, streamingBehavior: "steer" });
				await this.session.waitForIdle();
				if (this.session.sessionId !== sessionId) return;
				const reply = this.session.messages.at(-1);
				if (!reply || reply === previous || reply.role !== "assistant" || reply.stopReason !== "stop") return;
				return reply.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("");
			},
			speak: (text, signal) =>
				vocalizer.speakReply(
					text,
					{
						settings: this.settings,
						registry: this.session.modelRegistry,
						sessionId: this.session.sessionId,
					},
					signal,
				),
			postprocess: (text, instruction, signal) =>
				new SpeechEnhancer({
					settings: this.settings,
					registry: this.session.modelRegistry,
					sessionId: this.session.sessionId,
					metadataResolver: provider => this.session.agent.metadataForProvider(provider),
				}).postprocess(text, instruction, signal),
			isSpeechPlaying: () => vocalizer.isSpeaking(),
			clearSpeech: () => vocalizer.clear(),
			status: text => this.showStatus(text),
			warning: text => this.showWarning(text),
		});
		const syncWakeListener = (): void => {
			this.#wakeListener?.stop();
			this.#wakeListener = undefined;
			if (this.localVoiceActive) return;
			if (!cfgWakeEnabled.get(this.settings)) return;
			this.#wakeListener = new WakeListener({
				settings: this.settings,
				controller: new STTController({
					settings: this.settings,
					registry: this.session.modelRegistry,
					getSessionId: () => this.session.sessionId,
				}),
				submit: async text => {
					this.editor.commitVolatileText(text);
					this.editor.submit();
				},
				status: text => this.showStatus(text),
				warning: text => this.showWarning(text),
			});
			void this.#wakeListener.start();
		};
		this.#eventBusUnsubscribers.push(
			cfgWakeEnabled.listen(this.settings, syncWakeListener),
			cfgWakeSilenceMs.listen(this.settings, syncWakeListener),
			cfgWakeSpeechSensitivity.listen(this.settings, syncWakeListener),
			cfgWakeCancelMs.listen(this.settings, syncWakeListener),
			cfgWakeEndWord.listen(this.settings, syncWakeListener),
			cfgWakeChirpPath.listen(this.settings, syncWakeListener),
			cfgWakeContinueChirpPath.listen(this.settings, syncWakeListener),
			cfgWakeEndChirpPath.listen(this.settings, syncWakeListener),
			cfgWakePlaybackTailMs.listen(this.settings, syncWakeListener),
		);
		syncWakeListener();
		this.#syncWakeListener = syncWakeListener;

		// Job widgets refresh in the background; repaint the HUD and status line glance when one changes.
		this.#syncJobWidgetsListener();
		this.#eventBusUnsubscribers.push(() => {
			this.#jobWidgetsListener?.unsubscribe();
			this.#jobWidgetsListener = undefined;
			this.#jobSettleListener?.unsubscribe();
			this.#jobSettleListener = undefined;
		});

		this.#eventBusUnsubscribers.push(
			this.session.subscribe(event => {
				this.#followTrayMain(event);
				if (event.type === "model_changed") {
					this.#scheduleComposerStatusPersist();
					this.session.prewarmModelConnection();
				}
				if (event.type === "config_warnings_changed") {
					this.#syncHeaderExtras();
				}
				// A terminal provider failure is not a loop yield: resubmitting the
				// captured prompt would append another user turn (and every @file
				// attachment) without making progress. Pauses still belong to the
				// run and must not park the loop.
				if (event.type === "agent_end") {
					const last = event.messages.findLast(message => message.role === "assistant");
					if (last?.stopReason === "error" && this.loopModeEnabled && this.loopPrompt) {
						this.pauseLoop();
					} else if (this.onInputCallback) {
						this.#scheduleLoopAutoSubmit();
					}
				}
				void this.#handleGoalSessionEvent(event);
			}),
			cfgLiveUiSettings.listen(this.settings, (next, previous) => this.#applyUiSettingChanges(next, previous)),
		);
		// Refresh the next launch's status prepaint once startup settles: settings
		// and the model catalog may have changed since the last session wrote it.
		this.#scheduleComposerStatusPersist();
		// Config warnings can change during the same pre-subscription window; the
		// event is not replayed, so rebuild from the live array once here too.
		this.#syncHeaderExtras();
		this.#eventBusUnsubscribers.push(
			cfgModelRoles.listen(this.settings, () => this.#reapplyPlanModeModelOnRoleChange()),
		);
		this.#eventBusUnsubscribers.push(
			this.session.subscribeCommandMetadataChanged(() => {
				// Skills/commands rediscovery (live `skills.*`/`commands.*`/extension edits,
				// `/move`, manage_skill, MCP prompts) lands here; rebuild the picker from session state.
				this.#pendingSlashCommands = this.#buildPendingSlashCommands();
				this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
				this.ui.requestRender();
			}),
		);
		// Set up theme file watcher
		this.#eventBusUnsubscribers.push(
			onThemeChange(event => {
				this.#refreshSlashCommandIcons();
				this.#clearWorkingMessageAccentCache();
				clearRenderCache();
				clearMermaidCache();
				this.statusLine.invalidate();
				this.ui.invalidate();
				this.#sidePanelController.invalidate();
				this.updateEditorBorderColor();
				if (event.ephemeral || isInsideTerminalMultiplexer()) {
					// Theme previews and multiplexer panes use a non-destructive viewport
					// repaint rather than replacing already emitted history.
					this.ui.requestRender();
					return;
				}
				// Rebuild history after a theme swap so a reader scrolled up sees the
				// same palette.
				this.ui.requestRender(true, { clearScrollback: true });
			}),
		);
		// The preset may have switched before this listener existed.
		this.#refreshSlashCommandIcons();
		// A confirmed Glyph Protocol handshake means NeoPi's own icons render in
		// this terminal without a Nerd Font, so the unconfigured `unicode` preset
		// is upgraded to `nerd` for this session. The persisted setting is left
		// alone: it travels to terminals (ssh, tmux) where the upgrade would
		// show tofu. Explicit preset choices are never touched.
		this.ui.terminal.onGlyphProtocolReport?.(supported => {
			if (!supported || cfgSymbolPreset.provenance(settings) !== "default" || theme.getSymbolPreset() !== "unicode")
				return;
			void setSymbolPreset("nerd").then(() => {
				this.statusLine.invalidate();
				this.ui.invalidate();
				this.#sidePanelController.invalidate();
				this.ui.requestRender();
			});
		});

		// Subscribe to terminal dark/light appearance changes.
		// The terminal queries background color via OSC 11 at startup and on
		// Mode 2031 notifications, computing luminance to detect dark/light.
		const unsubscribeAppearanceReport = this.ui.terminal.onAppearanceReport?.((_mode, requestToken) => {
			const request = this.#appearanceRefreshRequest;
			if (request === undefined || requestToken !== request.token) return;
			// ProcessTerminal dispatches report callbacks first, then synchronously
			// dispatches onAppearanceChange when the reported appearance changed.
			// That change callback consumes the request below before this microtask
			// runs; an unchanged matching report has no change callback, so it
			// consumes the one-shot here. Comparing the captured request prevents a
			// newer Ctrl+L request from being cleared by this report's microtask.
			queueMicrotask(() => {
				if (this.#appearanceRefreshRequest === request) {
					this.#appearanceRefreshRequest = undefined;
				}
			});
		});
		if (unsubscribeAppearanceReport) {
			this.#eventBusUnsubscribers.push(unsubscribeAppearanceReport);
		}
		this.ui.terminal.onAppearanceChange((mode, requestToken) => {
			const request = this.#appearanceRefreshRequest;
			const appearanceRefreshWasRequested =
				request !== undefined &&
				Date.now() <= request.deadline &&
				(requestToken === request.token || requestToken === undefined);
			if (request !== undefined && requestToken === request.token) {
				this.#appearanceRefreshRequest = undefined;
			}
			// Ctrl+L already replays immediately below. If either its asynchronous
			// OSC 11 response or an automatic query ahead of it reveals a theme
			// change, commit that change so theme loading performs a second full
			// replay with the newly detected palette.
			onTerminalAppearanceChange(mode, appearanceRefreshWasRequested ? {} : undefined);
		});

		// Tern kept the typing of a startup and draws it in the composer; plain
		// typing that reached omp already went into the draft. The first other
		// key and everything after it were held until hooks ran, the session
		// mode settled, the draft was restored and every subscription above was
		// installed. Tern now sends what it kept, a startup shortcut (Alt+P,
		// Ctrl+G, extension shortcuts) acts on the final mode, editor contents
		// and observed session, and a held Enter still meets the bootstrap
		// submit gate lifted just below.
		this.composer.releaseHeldInput();

		// Everything is wired: subscriptions observe agent events, the session
		// mode is reconciled, and the submit handler is installed. Lift the
		// composer's bootstrap submit gate (`disableSubmit = true` since
		// construction, so an Enter typed before the pipeline existed could not
		// clear the draft into nowhere, and a turn started mid-init could not run
		// unobserved). From here Enter dispatches safely in every state — the
		// initial CLI prompt and a user submission both flow with
		// `streamingBehavior: "steer"`, so whichever lands second queues into the
		// other's turn instead of dying.
		this.editor.disableSubmit = false;
		const controlHost = controlHostFor(this.session);
		if (controlHost) {
			controlHost.liveBridge = this.#liveCommandController;
			attachTuiPresenter(controlHost, {
				session: this.session,
				editor: this.editor,
				ui: this.ui,
				runAction: id => this.#inputController.runAppAction(id),
				rewind: (entryId, prefillDraft) => this.#selectorController.rewindToEntry(entryId, { prefillDraft }),
				notify: text => this.showStatus(text),
				dictationBusy: () => this.#terminalDictationBusy(),
				viewTarget: () => {
					const agentId = this.focusedAgentId;
					return agentId ? { agentId, session: this.viewSession } : undefined;
				},
			});
			if (controlHost.presenter) {
				const bindings = this.keybindings;
				controlHost.presenter.keybindings = {
					get: id => bindings.getKeys(id as never).map(String),
					all: () => bindings.getResolvedBindings() as Record<string, string[]>,
					set: (id, keys) => "setPersisted" in bindings && bindings.setPersisted(id, keys),
					reload: () => bindings.reload(),
				};
			}
		}
		this.#idleMaintenanceActivity.ready = true;
		this.syncIdleMaintenanceView();
		// Publish native send readiness even when no user input triggers another frame.
		this.ui.requestRender();
	}

	/**
	 * Slash-command icons are resolved from the symbol preset when the picker is
	 * built. A preset switch (settings, Glyph Protocol upgrade, native rendering,
	 * which can land before the theme listener exists) rebuilds the picker.
	 */
	#refreshSlashCommandIcons(): void {
		if (theme.getSymbolPreset() === this.#slashIconPreset) return;
		this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
	}

	/** Builtin, extension, custom, and `/skill:<name>` commands derived from live session state. */
	#buildPendingSlashCommands(): SlashCommand[] {
		this.#slashIconPreset = theme.getSymbolPreset();
		const builtinCommands: SlashCommand[] = buildTuiBuiltinSlashCommands({
			ctx: this,
		}).map(cmd => ({
			...cmd,
			icon: getSlashCommandTypeIcon(cmd.icon ?? "action"),
			iconName: cmd.icon ?? "action",
		}));

		const hookCommands: SlashCommand[] = (
			this.session.extensionRunner?.getRegisteredCommands(getTuiBuiltinReservedNames()) ?? []
		).map(cmd => ({
			name: cmd.name,
			tags: cmd.tags,
			description: cmd.description ?? translate("overlays.interactive_mode.hook_command"),
			provenance: cmd.provenance,
			icon: getSlashCommandTypeIcon("extension"),
			iconName: "extension",
			getArgumentCompletions:
				cmd.getArgumentCompletions && (prefix => cmd.getArgumentCompletions!(prefix, this.sessionManager)),
		}));

		// Convert custom commands (TypeScript) to SlashCommand format
		const customCommands: SlashCommand[] = this.session.customCommands.map(loaded => {
			const complete = loaded.command.getArgumentCompletions?.bind(loaded.command);
			const isMcp = loaded.path.startsWith("mcp:");
			return {
				name: loaded.command.name,
				tags: loaded.command.tags,
				description: `${loaded.command.description} (${loaded.source})`,
				provenance:
					loaded.source === "bundled" && !isMcp ? entryProvenance("commands", loaded.command.name) : undefined,
				icon: getSlashCommandTypeIcon(isMcp ? "mcp" : "prompt"),
				iconName: isMcp ? "mcp" : "prompt",
				getArgumentCompletions:
					complete &&
					(prefix => {
						const sessionManager = this.sessionManager;
						return complete(prefix, sessionManager.getCwd(), { sessionManager });
					}),
			};
		});

		const skillCommandList: SlashCommand[] = [];
		this.skillCommands.clear();
		if (this.session.skillsSettings?.enableSkillCommands !== false) {
			const icon = getSlashCommandTypeIcon("skill");
			for (const skill of this.session.skills) {
				const commandName = `skill:${skill.name}`;
				this.skillCommands.set(commandName, skill);
				skillCommandList.push({
					name: commandName,
					tags: skill.tags,
					description: skill.description,
					icon,
					iconName: "skill",
				});
			}
		}

		const toolCommands: SlashCommand[] = [
			{
				name: "tool:",
				description: translate("overlays.interactive_mode.browse_tools"),
				provenance: entryProvenance("commands", "tool"),
			},
			...this.session.getToolCatalogEntries().map(tool => ({
				name: `tool:${tool.name}`,
				tags: tool.tags,
				description: tool.description,
				provenance: entryProvenance("commands", "tool"),
				icon: getSlashCommandTypeIcon("tools"),
				iconName: "tools" as const,
				getArgumentCompletions: (text: string) => {
					const liveTool = this.session.getToolCatalogTool(tool.name);
					return liveTool ? getToolArgumentCompletions(toolWireSchema(liveTool), text) : null;
				},
				getInlineHint: (text: string) => {
					const liveTool = this.session.getToolCatalogTool(tool.name);
					return liveTool ? getToolArgumentInlineHint(toolWireSchema(liveTool), text) : null;
				},
			})),
		];

		return [...builtinCommands, ...hookCommands, ...customCommands, ...skillCommandList, ...toolCommands];
	}

	/** Reload session skills and the `/skill:<name>` command list. */
	async refreshSkillState(): Promise<void> {
		// The session's command-metadata notification rebuilds the picker.
		await this.session.refreshSkills();
	}

	/** Reload slash commands and autocomplete for the provided working directory. */
	async refreshSlashCommandState(cwd?: string, preloaded?: ReadonlyArray<FileSlashCommand>): Promise<void> {
		const basePath = cwd ?? this.sessionManager.getCwd();
		// Session construction already ran slash-command discovery for this cwd;
		// init passes that result through instead of re-walking the providers.
		const fileCommands = preloaded
			? [...preloaded]
			: await loadSlashCommands({
					cwd: basePath,
					extensionRoots: this.session.effectiveExtensionRoots,
				});
		this.session.setSlashCommands(fileCommands);
		this.#rebuildSlashCommandAutocomplete(basePath);
	}

	/**
	 * Rebuild the editor's slash-command autocomplete from the pending command list and
	 * the session's current file-based slash commands and prompt templates.
	 */
	#rebuildSlashCommandAutocomplete(basePath: string): void {
		if (theme.getSymbolPreset() !== this.#slashIconPreset)
			this.#pendingSlashCommands = this.#buildPendingSlashCommands();
		const fileCommands = this.session.slashCommands;
		this.fileSlashCommands = new Set(fileCommands.map(cmd => cmd.name));
		const promptIcon = getSlashCommandTypeIcon("prompt");
		const fileSlashCommands: SlashCommand[] = fileCommands.map(cmd => {
			const argumentHint = cmd.argumentHint ? replaceTabs(cmd.argumentHint).replace(/[\r\n]+/g, " ") : undefined;
			return {
				name: cmd.name,
				tags: cmd.tags,
				description: cmd.description,
				provenance: cmd.source === "bundled" ? entryProvenance("commands", cmd.name) : undefined,
				icon: promptIcon,
				iconName: "prompt",
				argumentHint,
				getArgumentCompletions: buildFileSlashArgumentCompletions(cmd),
				getInlineHint: argumentHint ? buildStaticInlineHint(argumentHint) : undefined,
			};
		});
		// Surface discovered prompt templates in the picker. AgentSession.prompt() expands
		// `expandSlashCommand` before `expandPromptTemplate`, and builtin command
		// execution resolves aliases before template expansion. Mirror that command
		// resolution order by skipping templates whose names already appear in any
		// builtin/hook/custom/skill/file command token.
		const reservedNames = new Set(getTuiBuiltinReservedNames());
		const localizedNames = new Set<string>();
		for (const command of this.#pendingSlashCommands) {
			reservedNames.add(command.name);
			if (command.displayName) localizedNames.add(command.displayName);
			for (const alias of command.aliases ?? []) reservedNames.add(alias);
			for (const alias of command.hiddenAliases ?? []) reservedNames.add(alias);
		}
		for (const command of fileSlashCommands) {
			reservedNames.add(command.name);
			for (const alias of command.aliases ?? []) reservedNames.add(alias);
			for (const alias of command.hiddenAliases ?? []) reservedNames.add(alias);
		}
		const promptTemplateCommands: SlashCommand[] = this.session.promptTemplates
			.filter(template => !reservedNames.has(template.name))
			.map(template => ({
				name: template.name,
				tags: template.tags,
				// `PromptTemplate.description` from `loadTemplatesFromDir` already includes the
				// source suffix (e.g. "Review code (project)"), so pass it through verbatim.
				description: template.description,
				icon: promptIcon,
				iconName: "prompt",
			}));
		const inlinePromptCommands: SlashCommand[] = this.session.promptTemplates.map(template => ({
			name: `prompts:${template.name}`,
			tags: reservedNames.has(template.name) ? template.tags : undefined,
			description: template.description,
			icon: promptIcon,
			iconName: "prompt",
		}));
		const allCommands = [
			...this.#pendingSlashCommands,
			...fileSlashCommands,
			...promptTemplateCommands,
			...inlinePromptCommands,
		].filter(command => !localizedNames.has(command.name) || command.displayName);
		for (const command of allCommands) reservedNames.add(command.name);
		this.slashCommandNames = reservedNames;
		this.#baseAutocompleteProvider = this.#inputController.createAutocompleteProvider(allCommands, basePath);
		this.#applyAutocompleteProvider();
	}

	/**
	 * Rebuild the editor's autocomplete provider: the built-in provider wrapped
	 * by every extension-registered factory, in registration order. A factory
	 * that throws or returns a malformed provider is skipped so one broken
	 * extension cannot take down core autocomplete.
	 */
	#applyAutocompleteProvider(): void {
		const base = this.#baseAutocompleteProvider;
		if (!base) return;
		let provider = base;
		for (const factory of this.#autocompleteProviderFactories) {
			try {
				const wrapped = factory(provider);
				if (
					wrapped &&
					typeof wrapped.getSuggestions === "function" &&
					typeof wrapped.applyCompletion === "function"
				) {
					provider = wrapped;
				} else {
					logger.warn("Extension autocomplete provider factory returned an invalid provider; skipping it");
				}
			} catch (error) {
				logger.warn("Extension autocomplete provider factory threw; skipping it", { error: String(error) });
			}
		}
		this.editor.setAutocompleteProvider(provider);
	}

	/** Stack extension autocomplete behavior on top of the built-in editor provider (#4919). */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void {
		this.#autocompleteProviderFactories.push(factory);
		this.#applyAutocompleteProvider();
	}

	/**
	 * Re-point the process and every cwd-derived cache at `newCwd` after the
	 * active session's working directory changed (`/move` relocation or resuming
	 * a session from another project). The SessionManager's cwd MUST already
	 * reflect `newCwd` before this is called. A resume commits only after the
	 * enclosing session switch succeeds.
	 */
	async applyCwdChange(newCwd: string, options?: { deferMixtureCommit?: boolean }): Promise<boolean> {
		const previousCwd = getProjectDir();
		try {
			setProjectDir(newCwd);
		} catch (error) {
			this.showError(
				translate("overlays.interactive_mode.change_directory_failed", {
					newCwd: `${newCwd}`,
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return false;
		}
		// Everything after chdir is a rescope of cwd-derived state. If any of it
		// fails, undo the chdir so `false` reliably means "nothing committed";
		// callers roll back their own session/manager state on false.
		const scopedSettings = isSettingsInitialized() ? settings : undefined;
		try {
			await rescopeSessionToCwd(this.session, scopedSettings, newCwd);
			// Mixtures follow the workspace, under the settings just reloaded for it.
			await this.session.rebindMixturesForCwd(newCwd, true);
		} catch (error) {
			// Undo the whole transition: the process cwd, Settings scope, and
			// cwd-derived state (memory, plugin roots, agents, extensions, custom
			// tools, MCP servers, skills, slash commands, mixtures) must all return to the
			// source project so a `false` result reliably means nothing was committed.
			this.sessionManager.setCwdWithoutRelocation(previousCwd);
			try {
				setProjectDir(previousCwd);
				await rescopeSessionToCwd(this.session, scopedSettings, previousCwd);
				await this.session.rebindMixturesForCwd(previousCwd, true);
			} catch (restoreError) {
				const actual = this.sessionManager.getCwd();
				try {
					setProjectDir(actual);
					await rescopeSessionToCwd(this.session, scopedSettings, actual);
					await this.session.rebindMixturesForCwd(actual, true);
				} catch {}
				this.showError(
					translate("overlays.interactive_mode.switch_restore_failed", {
						newCwd: `${newCwd}`,
						message: `${error instanceof Error ? error.message : String(error)}`,
						message2: `${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
					}),
				);
				throw new Error(
					`Failed to restore workspace after failed switch to ${newCwd}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)} (workspace may be inconsistent at ${actual})`,
				);
			}
			this.showError(
				translate("overlays.interactive_mode.change_directory_error", {
					newCwd: `${newCwd}`,
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return false;
		}
		setSessionTerminalTitle(this.sessionManager.getSessionName(), this.sessionManager.getCwd());
		this.statusLine.applyCwdChange();
		if (!options?.deferMixtureCommit) this.session.commitMixtureWorkspaceMove();
		return true;
	}

	async getUserInput(): Promise<SubmittedUserInput> {
		if (this.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitGoalMode({ reason: "completed", silent: true });
		}
		const { promise, resolve } = Promise.withResolvers<SubmittedUserInput>();
		this.onInputCallback = input => {
			this.onInputCallback = undefined;
			resolve(input);
		};
		this.#scheduleLoopAutoSubmit();
		this.#scheduleGoalContinuation();

		return await promise;
	}

	#scheduleLoopAutoSubmit(): void {
		this.#cancelLoopAutoSubmit();
		if (!this.loopModeEnabled || !this.loopPrompt || this.#isShuttingDown) return;
		const prompt = this.loopPrompt;
		const loopAction = cfgLoopMode.get(settings);
		this.#deferLoopAutoSubmit(() => {
			void this.#runLoopIteration(loopAction, prompt);
		});
	}

	#deferLoopAutoSubmit(callback: () => void): void {
		// Brief delay so the user has a chance to press Esc between iterations.
		this.#loopAutoSubmitTimer = setTimeout(() => {
			this.#loopAutoSubmitTimer = undefined;
			try {
				if (!this.loopModeEnabled || !this.onInputCallback) return;
				callback();
			} finally {
				this.syncIdleMaintenanceView();
			}
		}, 800);
	}

	#cancelLoopAutoSubmit(): void {
		if (this.#loopAutoSubmitTimer) {
			clearTimeout(this.#loopAutoSubmitTimer);
			this.#loopAutoSubmitTimer = undefined;
			this.syncIdleMaintenanceView();
		}
	}

	#scheduleGoalContinuation(): void {
		this.#cancelGoalContinuation();
		if (this.loopModeEnabled) return;
		if (!this.onInputCallback) return;
		if (!cfgGoalContinuationModes.get(this.session.settings).includes("interactive")) return;
		if (this.planModeEnabled || this.planModePaused) return;
		if (!this.goalModeEnabled || this.goalModePaused) return;
		if (this.#goalSuppressNextContinuation) return;
		if (this.#pendingSubmittedInput) return;
		if (this.editor.getText().trim().length > 0) return;
		if ((this.editor.pendingImages?.length ?? 0) > 0) return;
		const state = this.session.getGoalModeState();
		if (!state?.enabled || state.goal.status !== "active") return;
		const prompt = this.session.goalRuntime.buildContinuationPrompt();
		if (!prompt) return;
		this.#goalContinuationTimer = setTimeout(() => {
			this.#goalContinuationTimer = undefined;
			try {
				if (!this.onInputCallback) return;
				if (!this.goalModeEnabled || this.goalModePaused) return;
				// The 800ms timer can outlive the idle window that scheduled it: a
				// `/goal set` taken via the streaming branch (or any extension/hook
				// path that starts a turn while we wait) leaves the agent busy. Firing
				// the continuation now would route through `submitInteractiveInput` →
				// `promptCustomMessage` with no `streamingBehavior` and resurface
				// `AgentBusyError`. Drop this tick; `#handleGoalSessionEvent` reschedules
				// on the next `agent_end`.
				if (this.#isAutoSubmitBlocked()) return;
				if (this.#pendingSubmittedInput) return;
				if (this.editor.getText().trim().length > 0) return;
				if ((this.editor.pendingImages?.length ?? 0) > 0) return;
				const latestState = this.session.getGoalModeState();
				if (!latestState?.enabled || latestState.goal.status !== "active") return;
				this.#pendingGoalContinuationTurns++;
				this.onInputCallback(
					this.startPendingSubmission({
						text: prompt,
						customType: "goal-continuation",
						display: false,
					}),
				);
			} finally {
				this.syncIdleMaintenanceView();
			}
		}, 800);
	}

	#cancelGoalContinuation(): void {
		if (this.#goalContinuationTimer) {
			clearTimeout(this.#goalContinuationTimer);
			this.#goalContinuationTimer = undefined;
			this.syncIdleMaintenanceView();
		}
	}

	cancelGoalContinuation(): void {
		this.#cancelGoalContinuation();
	}

	disableGoalMode(message = translate("overlays.interactive_mode.goal_disabled")): void {
		const was = this.goalModeEnabled;
		this.goalModeEnabled = false;
		this.goalModePaused = false;
		this.#cancelGoalContinuation();
		this.#updateGoalModeStatus();
		if (was) this.showStatus(message);
	}

	/**
	 * Whether loop iterations and goal continuations must hold off. An open run
	 * counts even while paused on background subagents/jobs: its terminal
	 * `agent_end` re-arms both.
	 */
	#isAutoSubmitBlocked(): boolean {
		return (
			this.session.isStreaming ||
			this.session.isCompacting ||
			this.session.hasPostPromptWork ||
			this.session.isRunActive
		);
	}

	#submitLoopPromptWhenReady(prompt: string): void {
		if (!this.loopModeEnabled || this.loopPrompt !== prompt || !this.onInputCallback) return;
		if (isLoopDurationExpired(this.loopLimit)) {
			this.disableLoopMode(translate("overlays.interactive_mode.loop_time_limit"));
			return;
		}
		if (this.#isAutoSubmitBlocked()) {
			this.#deferLoopAutoSubmit(() => this.#submitLoopPromptWhenReady(prompt));
			return;
		}
		this.onInputCallback(this.startPendingSubmission({ text: prompt }));
	}

	/** One loop iteration; while it runs, idle maintenance treats the loop's next turn as scheduled. */
	async #runLoopIteration(action: "prompt" | "compact" | "reset", prompt: string): Promise<void> {
		this.#pendingLoopIterations++;
		try {
			await this.#loopIteration(action, prompt);
		} finally {
			this.#pendingLoopIterations--;
			this.syncIdleMaintenanceView();
		}
	}

	async #loopIteration(action: "prompt" | "compact" | "reset", prompt: string): Promise<void> {
		if (!this.loopModeEnabled || this.loopPrompt !== prompt || !this.onInputCallback) return;
		if (this.#isAutoSubmitBlocked()) {
			this.#deferLoopAutoSubmit(() => {
				void this.#runLoopIteration(action, prompt);
			});
			return;
		}

		if (action === "reset" && (this.vibeModeEnabled || this.#vibeModeEntry !== undefined)) {
			this.disableLoopMode(translate("overlays.interactive_mode.exit_vibe_reset_loop"));
			return;
		}

		// An exhausted budget ends the loop regardless of the condition, so check
		// it first: the user's command must not run one last time for nothing.
		if (isLoopLimitExhausted(this.loopLimit)) {
			this.disableLoopMode(translate("overlays.interactive_mode.loop_limit_reached"));
			return;
		}

		// The gate sits before the budget consume so a halt never burns an
		// iteration that did not run, and after the blocked-check/defer above so
		// a streaming turn cannot re-run the command on every retry tick.
		if (this.loopCondition && !(await this.#passesLoopCondition(prompt))) return;

		// The gate awaited a child process: a turn may have started meanwhile
		// (async job, idle flush), so re-check before spending budget or
		// compacting/resetting into the now-busy session.
		if (this.#isAutoSubmitBlocked()) {
			this.#deferLoopAutoSubmit(() => {
				void this.#runLoopIteration(action, prompt);
			});
			return;
		}

		// /vibe can be enabled while the gate was awaiting: the pre-gate guard
		// above is stale, and handleClearCommand would only warn and then let
		// the iteration submit without resetting. Check the entering transition
		// too: vibeModeEnabled is still false while activateVibeTools is in
		// flight, but the reset must not run concurrently with the toolset switch.
		if (action === "reset" && (this.vibeModeEnabled || this.#vibeModeEntry !== undefined)) {
			this.disableLoopMode(translate("overlays.interactive_mode.exit_vibe_reset_loop_repeat"));
			return;
		}

		if (!consumeLoopLimitIteration(this.loopLimit)) {
			this.disableLoopMode(translate("overlays.interactive_mode.loop_limit_reached_repeat"));
			return;
		}
		this.#syncLoopModeStatus();

		if (action === "compact") {
			await this.handleCompactCommand();
		} else if (action === "reset") {
			await this.handleClearCommand();
		}
		this.#submitLoopPromptWhenReady(prompt);
	}

	/**
	 * Evaluate the `--while` / `--until` condition for one iteration.
	 *
	 * Returns false when the loop must not continue: either the condition said
	 * to stop (already reported through {@link disableLoopMode}) or the loop was
	 * paused/disabled while the command was still running.
	 */
	async #passesLoopCondition(prompt: string): Promise<boolean> {
		const condition = this.loopCondition;
		if (!condition) return true;

		const controller = new AbortController();
		// A prior evaluation can still be in flight when the next iteration
		// starts (the user submitted mid-command); drop it instead of leaking a
		// child process that Esc can no longer reach.
		this.#abortLoopCondition();
		this.#loopConditionAbort = controller;
		const sessionId = this.sessionManager.getSessionId();
		let verdict: LoopConditionVerdict;
		try {
			verdict = await evaluateLoopCondition(condition, {
				cwd: this.sessionManager.getCwd(),
				timeoutMs: cfgLoopConditionTimeoutMs.get(settings),
				signal: controller.signal,
				sessionId,
				isSessionCurrent: () => this.sessionManager.getSessionId() === sessionId,
			});
		} finally {
			if (this.#loopConditionAbort === controller) this.#loopConditionAbort = undefined;
		}

		// Running the condition is an await point: Esc (pauseLoop) or a second
		// /loop (disableLoopMode) can land mid-command, so re-check the same
		// guards the method entry used before acting on a now-stale verdict.
		if (!this.loopModeEnabled || this.loopPrompt !== prompt || !this.onInputCallback) return false;
		if (verdict.kind === "continue") return true;
		if (verdict.kind === "aborted") return false;
		this.disableLoopMode(verdict.message);
		return false;
	}

	#abortLoopCondition(): void {
		this.#loopConditionAbort?.abort();
		this.#loopConditionAbort = undefined;
	}

	#syncLoopModeStatus(): void {
		const state: "waiting" | "running" | "paused" = this.loopModePaused
			? "paused"
			: this.loopPrompt
				? "running"
				: "waiting";
		this.statusLine.setLoopModeStatus(
			this.loopModeEnabled ? { state, limit: this.loopLimit, condition: this.loopCondition } : undefined,
		);
		this.ui.requestRender();
		this.#notifyModeChanged();
	}

	disableLoopMode(message = translate("overlays.interactive_mode.loop_disabled")): void {
		const wasEnabled = this.loopModeEnabled;
		this.loopModeEnabled = false;
		this.loopModePaused = false;
		this.loopPrompt = undefined;
		this.loopLimit = undefined;
		this.loopCondition = undefined;
		this.#cancelLoopAutoSubmit();
		this.#abortLoopCondition();
		this.#syncLoopModeStatus();
		if (wasEnabled) {
			this.showStatus(message);
		}
	}

	setLoopPrompt(prompt: string): void {
		if (!this.loopModeEnabled) return;
		// Any manual submit supersedes whatever gate is currently pending, even
		// one resubmitting identical text: the gate was checking the *previous*
		// iteration, and that iteration's turn is about to be superseded either
		// way. Abort immediately instead of letting it run for up to the
		// configured timeout in parallel with the turn it can no longer gate.
		this.#abortLoopCondition();
		this.loopPrompt = prompt;
		this.loopModePaused = false;
		this.#syncLoopModeStatus();
	}

	/**
	 * Schedule the next auto-resubmit for a submission that never reached
	 * {@link getUserInput}. A `/skill:` command dispatches inline from the
	 * submit handler, leaving `onInputCallback` unresolved, so the run loop
	 * never re-enters `getUserInput` to arm the following iteration.
	 */
	armLoopAutoSubmit(): void {
		this.#scheduleLoopAutoSubmit();
	}

	/**
	 * Pause the loop without exiting it: drops the captured prompt and any
	 * pending auto-resubmit. Loop mode stays enabled — the next prompt the
	 * user submits becomes the new loop prompt and resumes iteration.
	 */
	pauseLoop(): void {
		this.loopPrompt = undefined;
		this.loopModePaused = true;
		this.#cancelLoopAutoSubmit();
		this.#abortLoopCondition();
		this.#syncLoopModeStatus();
	}

	async handleLoopCommand(args = ""): Promise<string | undefined> {
		if (this.loopModeEnabled) {
			this.disableLoopMode();
			return undefined;
		}
		const parsed = parseLoopArgs(args);
		if (typeof parsed === "string") {
			this.showError(parsed);
			return undefined;
		}
		this.#enableLoopMode(parsed.limit, parsed.condition, Boolean(parsed.prompt));
		// Hand any inline prompt back to the dispatcher so the normal submit flow
		// runs the first iteration — it records the text as the loop prompt and
		// auto-resubmits it after each yield, identical to typing the prompt right
		// after enabling loop mode.
		return parsed.prompt;
	}

	#enableLoopMode(
		limit: LoopLimitConfig | undefined,
		condition: LoopConditionConfig | undefined,
		hasPrompt: boolean,
	): void {
		this.loopModeEnabled = true;
		this.loopModePaused = false;
		this.loopPrompt = undefined;
		this.loopLimit = createLoopLimitRuntime(limit);
		this.loopCondition = condition;
		this.#syncLoopModeStatus();
		const limitSuffix = limit
			? translate("overlays.interactive_mode.loop_limit_suffix", {
					describeLoopLimit: `${describeLoopLimit(limit)}`,
				})
			: "";
		const remainingSuffix = this.loopLimit ? ` ${describeLoopLimitRuntime(this.loopLimit)}.` : "";
		// The condition is a *continuation* signal: the first iteration always
		// runs, and it is re-evaluated before each subsequent one.
		const conditionSuffix = condition
			? translate("overlays.interactive_mode.loop_condition_suffix", {
					describeLoopCondition: `${describeLoopCondition(condition)}`,
				})
			: "";
		const tail = hasPrompt
			? translate("overlays.interactive_mode.loop_repeat_tail")
			: translate("overlays.interactive_mode.loop_next_prompt_tail");
		this.showStatus(
			translate("overlays.interactive_mode.loop_enabled", {
				limitSuffix: `${limitSuffix}`,
				remainingSuffix: `${remainingSuffix}`,
				conditionSuffix: `${conditionSuffix}`,
				tail: `${tail}`,
				appKey: `${appKey(this.keybindings, "app.interrupt")}`,
			}),
		);
	}

	#getSessionModeState(): SessionModeState {
		const goalState = this.session.getGoalModeState();
		// A completed goal keeps its tool until the turn ends; it stays active until #exitGoalMode tears it down.
		const goalActive = this.goalModeEnabled || goalState?.mode === "exiting";
		return {
			plan: this.planModeEnabled
				? { status: "active", planFilePath: this.session.getPlanModeState()?.planFilePath }
				: { status: this.planModePaused ? "paused" : "inactive" },
			vibe: { status: this.vibeModeEnabled ? "active" : "inactive" },
			goal:
				goalActive || this.goalModePaused
					? {
							status: goalActive ? "active" : "paused",
							objective: goalState?.goal.objective,
							tokenBudget: goalState?.goal.tokenBudget,
						}
					: { status: "inactive" },
			loop: { status: !this.loopModeEnabled ? "inactive" : this.loopModePaused ? "paused" : "active" },
		};
	}

	/**
	 * Report a committed mode change. Every mode status refresh calls this, so slash commands, the
	 * goal tool, and session restore report alongside `ctx.sessionModes.set()`. Goal accounting is
	 * not part of the state, so usage ticks never fire it. During a session switch the report waits
	 * until the switch settles, so handlers see the destination's restored modes, never the cleared
	 * intermediate state, and may call `set()` from the handler.
	 */
	#notifyModeChanged(): void {
		if (this.#modeChangeHolds > 0) return;
		if (this.session.isSessionTransitioning) {
			if (this.#modeChangeAwaitsSessionTransition) return;
			this.#modeChangeAwaitsSessionTransition = true;
			void this.session.waitForSessionTransition().then(() => {
				this.#modeChangeAwaitsSessionTransition = false;
				this.#notifyModeChanged();
			});
			return;
		}
		const state = this.#getSessionModeState();
		const key = JSON.stringify(state);
		if (key === this.#reportedModeKey) return;
		const previous = this.#reportedModeState;
		this.#reportedModeState = state;
		this.#reportedModeKey = key;
		void this.session.extensionRunner?.emit({ type: "mode_changed", previous, state: structuredClone(state) });
	}

	/**
	 * Defer `mode_changed` until a multi-step transition settles: goal entry/exit flips mode flags
	 * from `goal_updated` before the goal tool is activated or the prior tools are restored, and
	 * session restore clears every mode before re-entering the saved one.
	 */
	#holdModeChanges(): Disposable {
		this.#modeChangeHolds++;
		return {
			[Symbol.dispose]: () => {
				this.#modeChangeHolds--;
				this.#notifyModeChanged();
			},
		};
	}

	async #setSessionMode(request: SessionModeRequest): Promise<SessionModeResult> {
		const refuse = (code: Extract<SessionModeResult, { ok: false }>["code"], message: string): SessionModeResult => ({
			ok: false,
			code,
			message,
			state: this.#getSessionModeState(),
		});
		if (!cfgExtensionHandlersModeControl.get(this.session.settings)) {
			return refuse("disabled", "Extension mode control is disabled in settings (extensionHandlers.modeControl).");
		}
		// Refuse rather than queue: a call from a handler of this transition's own events would deadlock.
		if (this.#modeSetInFlight || this.#modeChangeHolds > 0) {
			return refuse("busy", "Another mode transition is running; retry after it settles.");
		}
		if (!this.#modesRestored || this.session.isSessionTransitioning) {
			return refuse("busy", "The session's saved modes are still being restored; retry after the switch settles.");
		}
		if (this.session.getGoalModeState()?.mode === "exiting") {
			return refuse("busy", "The completed goal is still being torn down; retry after its `mode_changed`.");
		}
		const transition = this.#planSessionModeTransition(request);
		if (transition === undefined) return { ok: true, changed: false, state: this.#getSessionModeState() };
		if (typeof transition !== "function") return refuse(transition.code, transition.message);
		if (this.session.isBusyForSnapshot) {
			return refuse("busy", "The session is busy with a turn or compaction; retry once it is idle.");
		}
		const before = JSON.stringify(this.#getSessionModeState());
		this.#modeSetInFlight = true;
		const hold = this.#holdModeChanges();
		try {
			await transition();
		} finally {
			this.#modeSetInFlight = false;
			hold[Symbol.dispose]();
		}
		const state = this.#getSessionModeState();
		return { ok: true, changed: JSON.stringify(state) !== before, state };
	}

	/**
	 * Resolve a request against the slash commands' gates: `undefined` when the requested state
	 * already holds, a refusal, or the transition to run. Runs the same enter/exit helpers as the
	 * slash commands, minus their confirmations and prompt submission.
	 */
	#planSessionModeTransition(
		request: SessionModeRequest,
	): { code: "conflict" | "disabled" | "invalid_request"; message: string } | (() => Promise<void>) | undefined {
		const invalid = (message: string) => ({ code: "invalid_request" as const, message });
		const conflict = (mode: string) => ({ code: "conflict" as const, message: `Exit ${mode} mode first.` });
		const planBlocks = this.planModeEnabled || this.planModePaused;
		const goalBlocks = this.goalModeEnabled || this.goalModePaused;
		switch (request?.mode) {
			case "plan":
				if (request.action === "exit") {
					if (this.planModeEnabled) {
						return async () => {
							this.#hidePlanReview();
							await this.#exitPlanMode();
							this.#planModeHasEntered = false;
						};
					}
					return this.planModePaused ? async () => this.#disablePausedPlanMode() : undefined;
				}
				if (request.action !== "enter") break;
				if (this.planModeEnabled) return undefined;
				if (!cfgPlanEnabled.get(this.session.settings)) {
					return { code: "disabled", message: "Plan mode is disabled in settings (plan.enabled)." };
				}
				if (goalBlocks) return conflict("goal");
				if (this.vibeModeEnabled) return conflict("vibe");
				return () => this.#enterPlanMode();
			case "vibe":
				if (request.action === "exit") return this.vibeModeEnabled ? () => this.#exitVibeMode() : undefined;
				if (request.action !== "enter") break;
				if (this.vibeModeEnabled) return undefined;
				if (planBlocks) return conflict("plan");
				if (goalBlocks) return conflict("goal");
				return () => this.#enterVibeMode();
			case "goal":
				switch (request.action) {
					case "enter": {
						const objective = typeof request.objective === "string" ? request.objective.trim() : "";
						if (!objective) return invalid("Goal objective must be a non-empty string.");
						const budget = request.tokenBudget;
						if (budget !== undefined && !(Number.isInteger(budget) && budget > 0)) {
							return invalid("Goal tokenBudget must be a positive integer.");
						}
						if (this.goalModeEnabled) {
							const current = this.session.getGoalModeState()?.goal;
							if (current?.objective === objective && current.tokenBudget === budget) return undefined;
							return invalid("A goal is already active; drop it before setting a new objective.");
						}
						if (this.goalModePaused) return invalid("Resume or drop the paused goal first.");
						if (!cfgGoalEnabled.get(this.session.settings)) {
							return { code: "disabled", message: "Goal mode is disabled in settings (goal.enabled)." };
						}
						if (planBlocks) return conflict("plan");
						if (this.vibeModeEnabled) return conflict("vibe");
						return () => this.#enterGoalMode({ objective, tokenBudget: budget });
					}
					case "pause":
						if (this.goalModeEnabled) return () => this.#pauseGoalAction();
						return this.goalModePaused ? undefined : invalid("There is no active goal to pause.");
					case "resume":
						if (this.goalModeEnabled) return undefined;
						if (!this.#getPausedGoalState()) return invalid("There is no paused goal to resume.");
						if (!cfgGoalEnabled.get(this.session.settings)) {
							return { code: "disabled", message: "Goal mode is disabled in settings (goal.enabled)." };
						}
						return () => this.#enterGoalMode({ resume: true });
					case "drop":
						if (!goalBlocks) return undefined;
						return async () => {
							await this.session.goalRuntime.dropGoal();
							await this.#exitGoalMode({ reason: "dropped" });
						};
				}
				break;
			case "loop": {
				if (request.action === "exit") return this.loopModeEnabled ? async () => this.disableLoopMode() : undefined;
				if (request.action !== "enter") break;
				const { limit, condition } = request;
				const prompt = typeof request.prompt === "string" ? request.prompt.trim() : request.prompt;
				if (prompt !== undefined && (typeof prompt !== "string" || !prompt)) {
					return invalid("Loop prompt must be a non-empty string.");
				}
				const validLimit =
					limit === undefined ||
					(limit?.kind === "iterations" && Number.isSafeInteger(limit.iterations) && limit.iterations > 0) ||
					(limit?.kind === "duration" && Number.isFinite(limit.durationMs) && limit.durationMs > 0);
				if (!validLimit)
					return invalid("Loop limit needs a positive integer `iterations` or positive `durationMs`.");
				if (
					condition !== undefined &&
					(typeof condition?.command !== "string" ||
						!condition.command.trim() ||
						typeof condition.until !== "boolean")
				) {
					return invalid("Loop condition needs a non-empty `command` and a boolean `until`.");
				}
				if (this.loopModeEnabled) {
					if (limit !== undefined || condition !== undefined) {
						return invalid("Loop mode is already active; exit it before changing its bounds.");
					}
					if (prompt !== undefined && (prompt !== this.loopPrompt || this.loopModePaused)) {
						return async () => this.setLoopPrompt(prompt);
					}
					if (!this.loopModePaused) return undefined;
					// A paused loop resumes waiting: the next prompt becomes its body again.
					return async () => {
						this.loopModePaused = false;
						this.#syncLoopModeStatus();
					};
				}
				return async () => {
					this.#enableLoopMode(limit, condition, prompt !== undefined);
					if (prompt !== undefined) this.setLoopPrompt(prompt);
				};
			}
		}
		return invalid("Unknown mode or action.");
	}

	recordLocalSubmission(text: string, imageCount = 0): () => void {
		if (this.isKnownSlashCommand(text)) {
			return () => {};
		}
		const signature = `${text}\u0000${imageCount}`;
		this.locallySubmittedUserSignatures.add(signature);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			this.locallySubmittedUserSignatures.delete(signature);
		};
	}

	async withLocalSubmission<T>(text: string, fn: () => Promise<T>, options?: { imageCount?: number }): Promise<T> {
		const dispose = this.recordLocalSubmission(text, options?.imageCount ?? 0);
		try {
			return await fn();
		} catch (err) {
			dispose();
			throw err;
		}
	}
	#captureAddedChatComponents(render: () => void): Component[] {
		const start = this.chatContainer.children.length;
		render();
		return this.chatContainer.children.slice(start);
	}

	clearOptimisticUserMessage(): void {
		this.optimisticUserMessageSignature = undefined;
		this.#pendingSubmissionDispose?.();
		this.#pendingSubmissionDispose = undefined;
		this.#optimisticUserMessageComponents = [];
	}

	replaceOptimisticUserMessage(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[] },
	): void {
		this.optimisticUserMessageSignature = undefined;
		this.#pendingSubmissionDispose?.();
		this.#pendingSubmissionDispose = undefined;
		for (const component of this.#optimisticUserMessageComponents) {
			this.chatContainer.removeChild(component);
		}
		this.#optimisticUserMessageComponents = [];
		this.addMessageToChat(message, options);
	}

	/**
	 * Optimistically render a user-invoked `/skill:` row before its awaited
	 * dispatch so a slow preflight (memory recall, `before_agent_start` hooks,
	 * auto-thinking classification, pre-prompt compaction) does not leave the
	 * submission invisible — normal prompts paint their row via
	 * {@link startPendingSubmission} the same way (issue #8895). The canonical
	 * skill `message_start` swaps this row in place via
	 * {@link reconcileOptimisticSkillMessage}; a failed or bailed dispatch drops
	 * it via {@link clearOptimisticSkillMessage}.
	 */
	renderOptimisticSkillMessage(
		message: AgentMessage,
		options?: { imageLinks?: readonly (string | undefined)[] },
	): void {
		this.clearOptimisticSkillMessage();
		this.optimisticSkillMessagePending = true;
		this.#optimisticSkillMessageComponents = this.#captureAddedChatComponents(() => {
			this.addMessageToChat(message, options);
		});
		// Hold the row live (unfinalized) so it stays removable until reconcile,
		// instead of settling and retiring into immutable scrollback mid-preflight
		// where reconcile could no longer swap it out (issue #11217).
		for (const component of this.#optimisticSkillMessageComponents) {
			const card = component instanceof PresentedBlock ? component.inner : component;
			if (card instanceof SkillMessageComponent) card.markTranscriptBlockPending();
		}
		this.ensureLoadingAnimation();
		this.ui.requestRender();
	}

	/**
	 * Reconcile the optimistic `/skill:` row against the canonical message emitted
	 * by the session (mirrors {@link replaceOptimisticUserMessage} for skills).
	 *
	 * The row is adopted in place — finalized, with the append skipped — only when
	 * it is still on screen but no longer removable: it retired into native
	 * scrollback before the canonical `message_start` arrived, so appending would
	 * trail it with a second identical card (issue #11217). Otherwise the canonical
	 * message is appended after clearing the tracked row, covering both a still-live
	 * row (clean replace) and a row a transcript rebuild already detached from the
	 * container (e.g. a display-setting toggle calling {@link rebuildChatFromMessages}),
	 * whose card would otherwise vanish.
	 */
	reconcileOptimisticSkillMessage(message: AgentMessage): void {
		this.optimisticSkillMessagePending = false;
		const components = this.#optimisticSkillMessageComponents;
		this.#optimisticSkillMessageComponents = [];
		const present = components.filter(component => this.chatContainer.children.includes(component));
		if (present.length > 0 && present.every(component => !this.chatContainer.canRemoveBlock(component))) {
			for (const component of present) {
				const card = component instanceof PresentedBlock ? component.inner : component;
				if (card instanceof SkillMessageComponent) card.markTranscriptBlockFinalized();
				// Presenters see, and refresh by, the recorded message, as the resumed transcript does.
				if (component instanceof PresentedBlock && message.role === "custom") {
					component.setBlock(messageBlock(message));
				}
			}
			return;
		}
		for (const component of components) this.chatContainer.removeChild(component);
		this.addMessageToChat(message);
	}

	/** Drop the optimistic `/skill:` row when dispatch fails or bails before the
	 *  message reaches the agent (aborted preflight, streaming-race requeue). */
	clearOptimisticSkillMessage(): void {
		this.optimisticSkillMessagePending = false;
		if (this.#optimisticSkillMessageComponents.length === 0) return;
		for (const component of this.#optimisticSkillMessageComponents) {
			this.chatContainer.removeChild(component);
		}
		this.#optimisticSkillMessageComponents = [];
	}

	startPendingSubmission(
		input: {
			text: string;
			images?: ImageContent[];
			imageLinks?: (string | undefined)[];
			customType?: string;
			display?: boolean;
			streamingBehavior?: "steer" | "followUp";
			followUps?: string[];
			entryId?: string;
			followUpEntryIds?: string[];
			onPromptDispatched?: () => void;
			excludeFileMentions?: readonly string[];
			followUpDispatch?: readonly (
				| { onPromptDispatched?: () => void; excludeFileMentions?: readonly string[] }
				| undefined
			)[];
		},
		options?: { preserveDraft?: boolean; clearEditor?: boolean },
	): SubmittedUserInput {
		const submission: SubmittedUserInput = {
			text: input.text,
			images: input.images,
			imageLinks: input.imageLinks,
			customType: input.customType,
			display: input.display,
			streamingBehavior: input.streamingBehavior,
			followUps: input.followUps,
			entryId: input.entryId,
			followUpEntryIds: input.followUpEntryIds,
			onPromptDispatched: input.onPromptDispatched,
			excludeFileMentions: input.excludeFileMentions,
			followUpDispatch: input.followUpDispatch,
			cancelled: false,
			started: false,
		};
		if (submission.customType !== "goal-continuation") {
			this.#pendingGoalContinuationTurns = 0;
			this.syncIdleMaintenanceView();
		}
		this.#pendingSubmittedInput = submission;
		this.#pendingSubmissionPreservesDraft = options?.preserveDraft === true;
		// `submitInteractiveInput` dispatches known `/skill:` text as a custom
		// message, and EventController appends that canonical row on its own. An
		// ordinary optimistic user row would survive as a duplicate, so mirror the
		// dispatch condition here.
		if (!submission.customType && !isKnownSkillCommand(this, submission.text)) {
			this.#resetGoalContinuationSuppression();
			const imageCount = submission.images?.length ?? 0;
			this.optimisticUserMessageSignature = `${submission.text}\u0000${imageCount}`;
			this.#pendingSubmissionDispose = this.recordLocalSubmission(submission.text, imageCount);
			this.#optimisticUserMessageComponents = this.#captureAddedChatComponents(() => {
				this.addMessageToChat(
					{
						role: "user",
						content: [{ type: "text", text: submission.text }, ...(submission.images ?? [])],
						attribution: "user",
						timestamp: Date.now(),
					},
					{ imageLinks: input.imageLinks },
				);
			});
		} else {
			this.clearOptimisticUserMessage();
		}
		if (!options?.preserveDraft && options?.clearEditor !== false) {
			this.editor.setText("");
			this.editor.imageLinks = undefined;
		}
		this.ensureLoadingAnimation();
		if (this.composer.started) this.ui.renderNow();
		else this.ui.requestRender(true);
		return submission;
	}

	cancelPendingSubmission(): boolean {
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.started) {
			return false;
		}
		const preserveDraft = this.#pendingSubmissionPreservesDraft;

		submission.cancelled = true;
		this.#pendingSubmittedInput = undefined;
		this.#pendingSubmissionPreservesDraft = false;
		this.clearOptimisticUserMessage();
		this.#pendingWorkingMessage = undefined;
		if (submission.customType === "goal-continuation") this.#releaseGoalContinuationTurn();
		if (this.loadingAnimation) {
			this.#stopLoadingAnimation(true);
		}
		if (!submission.customType && !preserveDraft) {
			// Enter clears the submitted draft before this cancellation can run.
			// Keep anything typed or attached since then, after the recovered input.
			const laterText = this.editor.getExpandedText();
			const submittedImages = submission.images ?? [];
			const laterImages = this.editor.pendingImages;
			const submittedText = submission.followUps
				? formatQueueShorthand([submission.text, ...submission.followUps])
				: submission.text;
			const recoveredText = laterText
				? `${submittedText}\n${shiftImageMarkers(laterText, submittedImages.length)}`
				: submittedText;
			this.editor.pendingImages = [...submittedImages, ...laterImages];
			this.editor.pendingImageLinks = [
				...(submission.imageLinks ?? submittedImages.map(() => undefined)),
				...this.editor.pendingImageLinks,
			];
			this.editor.imageLinks = this.editor.pendingImageLinks;
			this.rebuildChatFromMessages();
			this.editor.setCollapsedText(recoveredText);
		}
		this.updateEditorBorderColor();
		this.ui.requestRender();
		return true;
	}

	/**
	 * Hands back a prompt the session dropped before dispatch (an Esc abort,
	 * usage preflight denial or the cost cap raced turn setup). The message was
	 * never persisted, so the tree/branch selectors cannot offer it — remove the
	 * optimistic transcript row and put the typed text back in the editor for editing.
	 * A prompt with unsent follow-ups comes back as one `=>` list.
	 */
	restoreDroppedPrompt(prompt: DroppedPrompt): void {
		this.clearOptimisticUserMessage();
		this.#pendingWorkingMessage = undefined;
		if (this.loadingAnimation) {
			this.#stopLoadingAnimation(true);
		}
		this.rebuildChatFromMessages();
		// A /btw inject keeps its own retry (its key re-arms and it reports the reason); handing it
		// to the editor as well would offer a second way to send it.
		if (this.#btwController.reclaimDroppedPrompt(prompt)) {
			this.ui.requestRender();
			return;
		}
		// The rebuild drops transient notices, including the one that refused this prompt.
		if (prompt.reason) this.showError(prompt.reason);
		// The drop arrives asynchronously (after the abort settles); never clobber
		// a draft the user has already started typing in the meantime.
		if (!this.editor.getText().trim()) {
			this.editor.pendingImages = prompt.images ? [...prompt.images] : [];
			this.editor.pendingImageLinks = prompt.images ? prompt.images.map(() => undefined) : [];
			this.editor.imageLinks = this.editor.pendingImageLinks;
			this.editor.setText(prompt.followUps ? formatQueueShorthand([prompt.text, ...prompt.followUps]) : prompt.text);
		}
		this.ui.requestRender();
	}

	markPendingSubmissionStarted(input: SubmittedUserInput): boolean {
		if (this.#pendingSubmittedInput !== input || input.cancelled) {
			return false;
		}
		input.started = true;
		this.#pendingSubmissionPreservesDraft = false;
		const annotationStateKey = this.#planReviewAnnotationStateBySubmission.get(input);
		if (annotationStateKey) {
			this.#planReviewAnnotationStateBySubmission.delete(input);
			this.#planReviewAnnotationState.delete(annotationStateKey);
		}
		return true;
	}

	finishPendingSubmission(input: SubmittedUserInput): void {
		// A started continuation the session refused or dropped gets no `agent_end` to release its reservation.
		if (input.customType === "goal-continuation" && input.started && !input.dispatched) {
			this.#releaseGoalContinuationTurn();
		}
		const wasPendingSubmission = this.#pendingSubmittedInput === input;
		const pendingSubmissionDispose = this.#pendingSubmissionDispose;
		if (wasPendingSubmission) {
			this.#pendingSubmittedInput = undefined;
			this.#pendingSubmissionDispose = undefined;
			this.#pendingSubmissionPreservesDraft = false;
		}

		if (wasPendingSubmission && !this.session.isStreaming && !this.streamingComponent) {
			this.optimisticUserMessageSignature = undefined;
			pendingSubmissionDispose?.();
			this.#optimisticUserMessageComponents = [];
			this.#pendingWorkingMessage = undefined;
			// A run paused on outside work keeps its working row, which names the
			// wait; the next loop or the run's `agent_end` tears it down.
			if (this.loadingAnimation && !this.#eventController.isAwaitingAsyncWork()) {
				this.#stopLoadingAnimation(true);
			}
		}
	}

	/** Drop one pending goal-continuation reservation, so idle maintenance stops waiting for its turn. */
	#releaseGoalContinuationTurn(): void {
		this.#pendingGoalContinuationTurns = Math.max(0, this.#pendingGoalContinuationTurns - 1);
		this.syncIdleMaintenanceView();
	}

	#computeEditorMaxHeight(): number {
		return computeEditorMaxHeight(this.ui.terminal.rows);
	}

	#syncEditorMaxHeight(): void {
		this.editor.setMaxHeight(this.#computeEditorMaxHeight());
	}

	/** Live-setting composer preferences; `quiet` is startup-only and `composerShape` flows through {@link syncComposerShape}. */
	#liveComposerPreferences(): Omit<ComposerPreferences, "quiet" | "composerShape"> {
		return {
			startupBranding: cfgStartupBranding.get(this.settings),
			showHardwareCursor: cfgShowHardwareCursor.get(this.settings),
			maxInlineImages: cfgTuiMaxInlineImages.get(this.settings),
			resizeScrollback: cfgTuiResizeScrollback.get(this.settings),
			imeSafeCursor: cfgTuiImeSafeCursor.get(this.settings),
			autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(this.settings),
			spellingTypoDetection: cfgSpellingTypoDetection.get(this.settings),
			spellingAutocomplete: cfgSpellingAutocomplete.get(this.settings),
			spellingAutocorrect: cfgSpellingAutocorrect.get(this.settings),
		};
	}

	/**
	 * OSC 66 text-sizing is Kitty-only; resolve the setting against the terminal's
	 * capability (`TERMINAL.supportsTextSizing` defaults on for Kitty) so it stays off
	 * unless the user opts in, and never emits raw escapes on other terminals.
	 */
	#applyTextSizingSetting(): void {
		setTerminalTextSizing(cfgTuiTextSizing.get(this.settings) && TERMINAL.supportsTextSizing);
	}

	/**
	 * Charts under assistant tables per `tui.autoGraph`: `smart` picks charts through the session's judge,
	 * `auto` only while the judge role resolves to a native backend (checked per table, so a login or
	 * role change mid-session applies), else the local guess.
	 */
	#applyAutoGraphSetting(): void {
		const mode = cfgTuiAutoGraph.get(this.settings);
		if (mode === "off" || mode === "always") {
			setTableCharts(mode);
			return;
		}
		setTableCharts("smart", request =>
			mode === "auto" && !hasNativeJudge(this.settings, this.session.modelRegistry, this.session.model)
				? undefined
				: pickTableChart(request, this.session.tableChartJudge()),
		);
	}

	/** Lend replies' `<img>` and `<iframe>` tags the session's directory and the headless browser; off, they stay Markdown. */
	#applyEmbedSetting(): void {
		setEmbedHost(
			cfgTuiRenderEmbeds.get(this.settings) ? { cwd: () => this.sessionManager.getCwd(), capturePage } : undefined,
		);
	}

	/**
	 * Apply live UI side effects for settings changed through any path (`/settings`,
	 * `cfg://`, `settings.set()`, on-disk reload). One coalesced {@link cfgLiveUiSettings}
	 * listener, so a bulk reload rebuilds the transcript at most once.
	 */
	#applyUiSettingChanges(next: LiveUiSettings, previous: LiveUiSettings): void {
		const any = (...ids: (keyof LiveUiSettings)[]) => ids.some(id => !Bun.deepEquals(next[id], previous[id]));
		let rebuildChat = false;
		let resetDisplay = false;

		if (any("language")) {
			this.#pendingSlashCommands = this.#buildPendingSlashCommands();
			this.#rebuildSlashCommandAutocomplete(this.sessionManager.getCwd());
			this.ui.invalidate();
			this.ui.requestRender();
		}

		if (
			any(
				"showHardwareCursor",
				"startupBranding",
				"tui.maxInlineImages",
				"tui.resizeScrollback",
				"tui.imeSafeCursor",
				"autocompleteMaxVisible",
				"spelling.typoDetection",
				"spelling.autocomplete",
				"spelling.autocorrect",
			)
		) {
			this.composer.setPreferences(this.#liveComposerPreferences());
			// setPreferences re-themes the editor, which resets its mode-tinted border.
			this.updateEditorBorderColor();
		}
		if (any("composer.shape")) this.syncComposerShape();
		if (any("tui.vimMode", "tui.vimModeDisplay", "tui.vimShowCommand", "tui.vimStartMode")) {
			this.#applyVimModeSetting();
		}
		if (any("display.pinnedAgents")) this.applyPinnedAgentsSetting();
		if (
			any(
				"sidebar.enabled",
				"sidebar.side",
				"sidebar.width.ratio",
				"sidebar.width.min",
				"sidebar.width.max",
				"sidebar.width.columns",
				"sidebar.splitAt",
				"sidebar.view",
			)
		) {
			this.#sidePanelController.applySettings();
		}
		if (any("sidebar.agents.autoscroll", "sidebar.agents.filters", "sidebar.agents.order")) this.ui.requestRender();
		if (any("display.subagentLivePreview", "display.shortModelSlugs")) {
			this.#renderSubagentList();
			if (any("display.shortModelSlugs") && this.#trayShown()) this.#tray.refresh();
			this.ui.requestRender();
		}
		const composerPrediction = this.#eventController.composerPrediction;
		if (
			(any("composer.predictions") && !next["composer.predictions"]) ||
			// Alternatives already offered would keep their list until the next turn.
			(any("composer.predictionAlternatives") &&
				!next["composer.predictionAlternatives"] &&
				(composerPrediction.choices?.length ?? 0) > 1)
		) {
			composerPrediction.cancel();
		}
		if (any("compaction.enabled", "compaction.methodOrder")) {
			this.statusLine.setAutoCompactEnabled(this.session.autoCompactionEnabled);
			this.ui.requestRender();
		}

		// Field comparisons skip effects the keybinding toggles already applied.
		const hideToolActivity = cfgDisplayHideToolActivity.get(this.settings);
		if (any("display.hideToolActivity") && hideToolActivity !== this.hideToolActivity) {
			this.hideToolActivity = hideToolActivity;
			if (!hideToolActivity) this.toolOutputExpanded = false;
			for (const child of this.chatContainer.children) {
				if (
					!hideToolActivity &&
					(child instanceof ToolExecutionComponent || child instanceof ReadToolGroupComponent)
				) {
					child.setExpanded(false);
				} else if (child instanceof AssistantMessageComponent) {
					child.setToolResultImagesVisible(!hideToolActivity);
				}
			}
			this.chatContainer.setToolActivityVisible(!hideToolActivity);
			if (hideToolActivity) this.ui.clearInlineImages();
			// Visibility changes must rebuild retired terminal history.
			resetDisplay = true;
		}
		if (any("terminal.imageProtocol")) {
			this.ui.refreshImageProtocol();
			this.#sidePanelController.invalidate();
		}
		if (any("terminal.showImages")) {
			const visible = cfgTerminalShowImages.get(this.settings);
			for (const child of this.chatContainer.children) {
				if (child instanceof ToolExecutionComponent) {
					child.setShowImages(visible);
				} else if (child instanceof AssistantMessageComponent) {
					child.setImagesVisible(visible);
				}
			}
			if (!visible) this.ui.clearInlineImages();
			this.ui.requestRender(true);
		}
		const hideThinkingBlock = cfgHideThinkingBlock.get(this.settings);
		if (any("hideThinkingBlock") && hideThinkingBlock !== this.hideThinkingBlock) {
			this.hideThinkingBlock = hideThinkingBlock;
			for (const child of this.chatContainer.children) {
				if (child instanceof AssistantMessageComponent) child.setHideThinkingBlock(this.effectiveHideThinkingBlock);
			}
			this.ui.requestRender(true);
		}
		const proseOnlyThinking = cfgProseOnlyThinking.get(this.settings);
		if (any("proseOnlyThinking") && proseOnlyThinking !== this.proseOnlyThinking) {
			this.proseOnlyThinking = proseOnlyThinking;
			for (const child of this.chatContainer.children) {
				if (child instanceof AssistantMessageComponent) child.setProseOnlyThinking(proseOnlyThinking);
			}
			this.ui.requestRender(true);
		}
		const expandThinkingBlocks = cfgExpandThinkingBlocks.get(this.settings);
		if (any("expandThinkingBlocks") && expandThinkingBlocks !== this.expandThinkingBlocks) {
			this.expandThinkingBlocks = expandThinkingBlocks;
			for (const child of this.chatContainer.children) {
				if (child instanceof AssistantMessageComponent) child.setExpandThinkingBlocks(expandThinkingBlocks);
			}
			this.ui.requestRender(true);
		}

		// Usage-row detection, compacted-history collapse, and markdown render
		// options are baked in at build time: rebuild, then retire rows already
		// committed to native scrollback.
		if (
			any(
				"display.advisorCollapsedLines",
				"display.shellVisualization",
				"display.cacheMissMarker",
				"display.collapseCompacted",
				"display.showTokenUsage",
				"display.showTurnTime",
			)
		) {
			rebuildChat = true;
		}
		if (any("tui.colorfulMarkdown")) {
			setMarkdownColorful(cfgTuiColorfulMarkdown.get(this.settings));
			rebuildChat = true;
		}
		if (any("tui.renderMermaid")) {
			setMarkdownMermaidRendering(cfgTuiRenderMermaid.get(this.settings));
			rebuildChat = true;
		}
		if (any("tui.renderSvg")) {
			setSvgFigureRendering(cfgTuiRenderSvg.get(this.settings));
			rebuildChat = true;
		}
		if (any("tui.renderEmbeds")) {
			this.#applyEmbedSetting();
			rebuildChat = true;
		}
		// Components take the extension text renderers when built; the rebuild keeps the streaming
		// reply's components, so hand them the new set directly.
		if (any("extensionRenderers.assistantText")) {
			// The browser replays with the renderers it opened with: close it rather than show them stale.
			this.closeLinkBrowser();
			this.#applyExtensionLinks();
			this.#eventController.applyAssistantTextRenderers();
			rebuildChat = true;
		}
		if (any("extensionRenderers.transcriptPresenters")) this.#syncTranscriptPresenters();
		if (any("tui.autoGraph")) {
			this.#applyAutoGraphSetting();
			rebuildChat = true;
		}
		if (any("tui.textSizing")) {
			this.#applyTextSizingSetting();
			this.ui.invalidate();
			this.#sidePanelController.invalidate();
			resetDisplay = true;
		}
		if (any("tui.tight")) {
			setTuiTight(cfgTuiTight.get(this.settings));
			this.ui.invalidate();
			this.#sidePanelController.invalidate();
			this.ui.requestRender();
		}
		if (any("tui.hyperlinks")) {
			// The tui.hyperlinks effect already re-applied the flag; repaint cached rows.
			this.statusLine.invalidate();
			this.ui.invalidate();
			this.#sidePanelController.invalidate();
			this.ui.requestRender();
		}
		if (any("tui.titleState")) setTerminalTitleStateEnabled(cfgTuiTitleState.get(this.settings));
		if (any("tui.titleSpinner")) setTerminalTitleSpinnerStyle(cfgTuiTitleSpinner.get(this.settings));
		if (any("terminal.programStatus")) setProgramStatusEnabled(cfgTerminalProgramStatus.get(this.settings));
		if (any("motion")) setTerminalTitleSpinnerInterval(next.motion.spinnerInterval);

		if (
			any(
				"statusLine.preset",
				"statusLine.leftSegments",
				"statusLine.rightSegments",
				"statusLine.separator",
				"statusLine.showHookStatus",
				"statusLine.sessionAccent",
				"statusLine.transparent",
				"statusLine.segmentOptions",
				"statusLine.compactThinkingLevel",
				"statusLine.contextLine",
				"git.enabled",
			)
		) {
			this.#syncStatusLineSettings();
			this.ui.requestRender();
		}
		if (any("statusLine.sessionAccent")) this.#handleSessionAccentInputsChanged();
		// Advisor runtime start/stop has no session event; repaint its status segment.
		if (any("advisor.enabled", "advisor.maxNotesPerUpdate", "tier.advisor")) {
			this.statusLine.invalidate();
			this.ui.requestRender();
		}

		if (rebuildChat) this.rebuildChatFromMessages();
		if (rebuildChat || resetDisplay) this.ui.resetDisplay();
	}

	#syncStatusLineSettings(): void {
		this.statusLine.updateSettings({
			preset: cfgStatusLinePreset.get(settings),
			leftSegments: cfgStatusLineLeftSegments.get(settings),
			rightSegments: cfgStatusLineRightSegments.get(settings),
			separator: cfgStatusLineSeparator.get(settings),
			showHookStatus: cfgStatusLineShowHookStatus.get(settings),
			sessionAccent: cfgStatusLineSessionAccent.get(settings),
			transparent: cfgStatusLineTransparent.get(settings),
			segmentOptions: cfgStatusLineSegmentOptions.get(settings),
			compactThinkingLevel: cfgStatusLineCompactThinkingLevel.get(settings),
			contextLine: cfgStatusLineContextLine.get(settings),
		});
	}
	syncComposerShape(previewShape?: string): void {
		const shape = previewShape ?? cfgComposerShape.get(settings);
		const style = getComposerStyle(shape);
		this.composer.setPreferences({ composerShape: shape });
		this.statusLine.attachToEditor(this.editor, style);
		this.updateEditorBorderColor();
		if (previewShape === undefined) this.#scheduleComposerStatusPersist();
		this.ui.requestRender();
	}

	/**
	 * Push the viewed session's extension link schemes to the markdown renderer; returns whether that
	 * changed. A focused subagent's runner draws with what the main runner leaves active.
	 */
	#applyExtensionLinks(): boolean {
		const before = extensionLinksVersion();
		const viewed = this.viewSession.extensionRunner;
		viewed?.followSuspension(this.session.extensionRunner);
		setExtensionLinks(viewed?.getLinkSchemes() ?? []);
		return extensionLinksVersion() !== before;
	}

	/** Whether the user can pick a claimed link: the link-hint key is bound or `tui.mouse` delivers clicks. */
	#linkPickable = (): boolean => this.#mouseCapture || Boolean(appKey(this.keybindings, "app.links.hint"));

	syncExtensionLinks(): void {
		if (!this.#applyExtensionLinks()) return;
		this.#redrawExtensionLinks();
	}

	/**
	 * Redraw the transcript so renderers reading `getLinkClicksAvailable()` switch form now, and close
	 * the link browser, whose copy was drawn with the renderers and links of before.
	 */
	#redrawExtensionLinks(): void {
		this.closeLinkBrowser();
		// The rebuild keeps the live reply's components; re-run their renderers rather than waiting
		// for the next streaming update.
		this.#eventController.applyAssistantTextRenderers();
		// A transcript replay in flight builds its components again before it commits.
		if (this.#uiHelpers.restartTranscriptReplay()) return;
		// Before the first transcript replay commits, that replay draws with the current links; a
		// rebuild now would put the transcript in the chat it re-appends (#1955).
		if (!this.initialChatRendered) return;
		// Coalesced: a settings apply changing another transcript setting in the same pass rebuilds once.
		if (this.#extensionLinkRebuildPending) return;
		this.#extensionLinkRebuildPending = true;
		queueMicrotask(() => {
			// Cleared by any rebuild since; a replay started since draws the current links itself.
			const pending = this.#extensionLinkRebuildPending;
			this.#extensionLinkRebuildPending = false;
			if (!pending || !this.initialChatRendered) return;
			this.rebuildChatFromMessages();
			this.ui.resetDisplay();
		});
	}

	/** Raise `link_activate` for `url` on `runner`, the extension runner of the transcript it was drawn in. */
	#activateLink(url: string, runner: ExtensionRunner | undefined): boolean {
		if (!runner) return false;
		// A focused subagent's runner is headless: hand its handler the UI drawing that transcript.
		runner.emitLinkActivate(url, this.session.extensionRunner?.getUIContext()).catch((error: unknown) => {
			logger.warn("link_activate dispatch failed", { url, error: String(error) });
		});
		return true;
	}

	activateViewportLink(index: number, col: number): boolean {
		const url = this.composer.viewportLinkAt(index, col)?.url;
		return url !== undefined && this.#activateLink(url, this.viewSession.extensionRunner);
	}

	startLinkHints(): boolean {
		if (!extensionLinksRouted()) return false;
		if (this.composer.viewportLinkCount() === 0) {
			// Links may still be drawn in terminal scrollback, out of the tags' reach: browse for them.
			if (!this.openLinkBrowser()) this.showStatus(translate("overlays.interactive_mode.no_extension_links"));
			return true;
		}
		this.composer.startLinkHints(reason => {
			this.statusLine.setHookStatus(LINK_HINT_STATUS_KEY, undefined);
			if (reason === "crowded") {
				// Raised while the composer paints; show the status after this frame.
				queueMicrotask(() => this.showStatus(translate("overlays.interactive_mode.too_many_links")));
			}
			this.ui.requestRender();
		});
		this.statusLine.setHookStatus(LINK_HINT_STATUS_KEY, translate("overlays.interactive_mode.link_tag_hint"));
		this.ui.requestRender();
		return true;
	}

	get linkHintsActive(): boolean {
		return this.composer.linkHintsActive;
	}

	typeLinkHint(letter: string): void {
		const picked = this.composer.typeLinkHint(letter);
		if (typeof picked === "object") this.#activateLink(picked.url, this.viewSession.extensionRunner);
		this.ui.requestRender();
	}

	cancelLinkHints(): void {
		this.composer.cancelLinkHints();
	}

	openLinkBrowser(): boolean {
		this.composer.cancelLinkHints();
		if (this.#linkBrowser || !extensionLinksRouted()) return false;
		const view = this.viewSession;
		const renderers = view.extensionRunner?.getAssistantTextRenderers() ?? [];
		const columns = this.ui.terminal.columns;
		const key = `${extensionLinksVersion()}\0${columns}`;
		const entries: TranscriptEntryLike[] = view.sessionManager.getBranch().filter(isTranscriptEntry);
		const committed = entries.length;
		const sessionId = view.sessionManager.getSessionId();
		const miss = this.#linkBrowserMiss;
		const checked =
			miss?.sessionId === sessionId &&
			miss.key === key &&
			miss.renderers.length === renderers.length &&
			miss.renderers.every((renderer, index) => renderer.deref() === renderers[index]) &&
			entries[miss.checked - 1]?.id === miss.lastId
				? miss.checked
				: 0;
		// A reply still streaming is drawn as far as it has come; the browser keeps that snapshot.
		const streaming = view.isStreaming ? this.streamingMessage : undefined;
		if (streaming) {
			entries.push({
				type: "message",
				id: "omp:link-browser-streaming-reply",
				parentId: null,
				timestamp: new Date(streaming.timestamp).toISOString(),
				message: streaming,
			});
		}
		const deps: LinkBrowserDeps = {
			ui: this.ui,
			getTool: name => view.getToolByName(name),
			isBuiltInTool: name => view.hasBuiltInTool(name),
			getMessageRenderer: type => view.extensionRunner?.getMessageRenderer(type),
			cwd: view.sessionManager.getCwd(),
			hideThinkingBlock: () => this.effectiveHideThinkingBlock,
			proseOnlyThinking: () => this.proseOnlyThinking,
			expandThinkingBlocks: () => this.expandThinkingBlocks,
			linkTargets: getAssistantMessageLinkTargets(this),
			textRenderers: renderers,
			requestRender: () => this.ui.requestRender(),
			// The runner whose transcript the browser draws, even if the view changes while it is open.
			onActivate: url => this.#activateLink(url, view.extensionRunner),
			onClose: () => this.closeLinkBrowser(),
		};
		let component = new LinkBrowserComponent(entries.slice(checked), deps);
		if (!component.hasLinks(columns)) {
			component.dispose();
			// Cache up to the last user turn start; the turn from there may still change.
			let settled = committed - 1;
			while (settled > checked && !isUserRequestEntry(entries[settled]!)) settled--;
			if (settled > checked) {
				this.#linkBrowserMiss = {
					sessionId,
					key,
					renderers: renderers.map(renderer => new WeakRef(renderer)),
					checked: settled,
					lastId: entries[settled - 1]!.id,
				};
			}
			return false;
		}
		if (checked > 0) {
			// The link is in the entries after the cached part: open on the whole branch.
			component.dispose();
			component = new LinkBrowserComponent(entries, deps);
		}
		const handle = this.ui.showOverlay(component, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
			fullscreen: true,
		});
		this.#linkBrowser = { component, handle };
		return true;
	}

	closeLinkBrowser(): void {
		const open = this.#linkBrowser;
		if (!open) return;
		this.#linkBrowser = undefined;
		// Hiding hands focus back to the editor area it was opened from, or leaves it with an
		// overlay a link handler opened on top.
		open.handle.hide();
		open.component.dispose();
		if (this.#scrollbackRebuildPending && !this.#copyMode) this.rebuildTranscriptScrollback();
		this.ui.requestRender();
	}

	rerenderInLinkBrowser(timestamp: number): void {
		// The redrawn reply may now draw a link.
		this.#linkBrowserMiss = undefined;
		this.#linkBrowser?.component.rerenderMessage(timestamp);
	}

	/**
	 * Open copy mode over the viewed transcript: a fullscreen, read-only replay of the whole branch
	 * with a Vim cursor. Yanks go to the clipboard; the draft is untouched. Returns false when it is
	 * already open.
	 */
	openTranscriptCopyMode(): boolean {
		this.composer.cancelLinkHints();
		if (this.#copyMode) return false;
		this.closeLinkBrowser();
		const view = this.viewSession;
		const entries: TranscriptEntryLike[] = view.sessionManager.getBranch().filter(isTranscriptEntry);
		// A reply still streaming is copied as far as it has come, as the link browser shows it.
		const streaming = view.isStreaming ? this.streamingMessage : undefined;
		if (streaming) {
			entries.push({
				type: "message",
				id: "omp:copy-mode-streaming-reply",
				parentId: null,
				timestamp: new Date(streaming.timestamp).toISOString(),
				message: streaming,
			});
		}
		const deps: TranscriptCopyModeDeps = {
			ui: this.ui,
			getTool: name => view.getToolByName(name),
			isBuiltInTool: name => view.hasBuiltInTool(name),
			getMessageRenderer: type => view.extensionRunner?.getMessageRenderer(type),
			cwd: view.sessionManager.getCwd(),
			hideThinkingBlock: () => this.effectiveHideThinkingBlock,
			proseOnlyThinking: () => this.proseOnlyThinking,
			expandThinkingBlocks: () => this.expandThinkingBlocks,
			linkTargets: getAssistantMessageLinkTargets(this),
			textRenderers: view.extensionRunner?.getAssistantTextRenderers() ?? [],
			requestRender: () => this.ui.requestRender(),
			onYank: text => void this.#copyYankToClipboard(text),
			onClose: () => this.closeTranscriptCopyMode(),
		};
		const component = new TranscriptCopyModeComponent(entries, deps);
		const handle = this.ui.showOverlay(component, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
			fullscreen: true,
		});
		this.#copyMode = { component, handle };
		return true;
	}

	closeTranscriptCopyMode(): void {
		const open = this.#copyMode;
		if (!open) return;
		this.#copyMode = undefined;
		open.handle.hide();
		open.component.dispose();
		if (this.#scrollbackRebuildPending) this.rebuildTranscriptScrollback();
		this.ui.requestRender();
	}

	rebuildTranscriptScrollback(): void {
		// This replay (or the one deferred to the link browser's close) covers a queued one.
		this.#redrawReplay?.cancel();
		this.#redrawReplay = undefined;
		// The browser covers the screen: rebuild once, when it closes, rather than under it.
		this.#scrollbackRebuildPending = this.#linkBrowser !== undefined || this.#copyMode !== undefined;
		if (this.#scrollbackRebuildPending) return;
		// The replay renders synchronously; the blocks it redraws report changes it already wrote.
		this.#replaying = true;
		try {
			this.chatContainer.resetStableEmission();
			this.ui.resetDisplay();
		} finally {
			this.#replaying = false;
		}
	}

	/** Replay the scrollback by the next frame: once, however many blocks ask before it. */
	#queueRedrawReplay(): void {
		this.#redrawReplay?.cancel();
		this.#redrawReplay = this.ui.scheduleAfter(minFrameIntervalMs(), () => this.rebuildTranscriptScrollback());
	}

	/**
	 * Install the main session's transcript presenters (what its runner leaves active); true when
	 * they changed. A focused subagent's transcript and a collab guest's draw stock cards instead.
	 */
	#applyTranscriptPresenters(): boolean {
		const runner = this.viewSession === this.session && !this.collabGuest ? this.session.extensionRunner : undefined;
		return setTranscriptPresenters(runner?.getTranscriptPresenters() ?? []);
	}

	#syncTranscriptPresenters(): void {
		if (this.#applyTranscriptPresenters()) this.refreshTranscriptPresentation();
	}

	refreshTranscriptPresentation(ids?: ReadonlySet<string>): void {
		const refresh = (block: Component) => isTranscriptPresentable(block) && block.refreshTranscriptPresentation(ids);
		this.redrawTranscriptBlocks(this.chatContainer.children, refresh);
		// `!`/`$` runs queued while the agent streams wait outside the transcript, always live.
		let pendingChanged = false;
		for (const block of this.pendingShellContainer.children) pendingChanged = refresh(block) || pendingChanged;
		if (pendingChanged) this.ui.requestRender();
	}

	redrawTranscriptBlocks(blocks: readonly Component[], redraw: (block: Component) => boolean): void {
		const native = isNativeRendering();
		let changed = false;
		let retired = false;
		for (const block of blocks) {
			if (!redraw(block)) continue;
			changed = true;
			retired ||= !native && !this.chatContainer.canRemoveBlock(block);
		}
		if (retired) this.rebuildTranscriptScrollback();
		else if (changed) this.ui.requestRender();
	}

	/** Coalesce status-cache writes; `stop()` flushes a pending one synchronously. */
	#scheduleComposerStatusPersist(): void {
		if (this.#composerStatusPersistTimer) return;
		this.#composerStatusPersistTimer = setTimeout(() => {
			this.#composerStatusPersistTimer = undefined;
			this.#persistComposerStatus();
		}, COMPOSER_STATUS_PERSIST_DELAY_MS);
		this.#composerStatusPersistTimer.unref();
	}

	/**
	 * Cache the inputs of a fresh session's status bar (settings, the configured
	 * default model and the thinking level a new session starts it at) so the
	 * next launch renders it at first paint; see `createStartupStatusLine`.
	 */
	#persistComposerStatus(): void {
		if (!this.sessionManager.getSessionFile()) return;
		// Prepaint runs only for launches without model flags, which read the persisted
		// roles alone: `--model`/`--smol` overrides and session-only switches stay out.
		const roles: ModelRoleLookup = {
			getModelRole: role => this.settings.getProjectModelRole(role) ?? this.settings.getGlobalModelRole(role),
		};
		const defaultRole = resolveModelRoleValue(
			roles.getModelRole("default"),
			this.session.modelRegistry.getAvailable(),
			{ settings: this.settings, roleLookup: roles },
		);
		const model = defaultRole.model;
		// Without a resolvable default the next launch picks a fallback; keep the previous speculation.
		if (!model) return;
		const thinking = newSessionThinkingLevel(
			model,
			defaultRole.explicitThinkingLevel ? defaultRole.thinkingLevel : undefined,
			parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(this.settings)),
		);
		// Recover the border's ANSI wrapper by coloring a sentinel and splitting around it.
		const marker = "\0";
		const colored = this.editor.borderColor(marker);
		const markerIndex = colored.indexOf(marker);
		const status: ComposerStatusCache = {
			borderColor:
				markerIndex < 0
					? undefined
					: {
							prefix: colored.slice(0, markerIndex),
							suffix: colored.slice(markerIndex + marker.length),
						},
			statusLine: {
				settings: statusLineHost.getSettings(),
				gitEnabled: statusLineHost.gitEnabled(),
				model,
				thinkingLevel: resolveConfiguredThinkingLevel(model, thinking),
				autoThinking: thinking === AUTO_THINKING,
				// A fresh session derives tiers from settings, not this session's `/fast` toggles.
				fastMode: this.session.isFastModeConfiguredFor(model),
				usingSubscription: this.session.modelRegistry.isUsingSubscription(model),
				autoCompactEnabled: this.session.autoCompactionEnabled,
				compactionBoundaries: model.contextWindow
					? statusLineHost.computeCompactionBoundaries(this.session, model.contextWindow, model)
					: null,
			},
		};
		// A project-scoped default must not become every other folder's first frame.
		sharedComposerCache()?.writeStatus(this.sessionManager.getCwd(), status, {
			shared: this.settings.getProjectModelRole("default") === undefined,
		});
	}

	#handleSessionAccentInputsChanged(): void {
		this.#clearWorkingMessageAccentCache();
		this.statusLine.invalidate();
		this.updateEditorBorderColor();
	}

	updateEditorBorderColor(): void {
		// `vimMode` reads "insert" when modal editing is off, so every Vim branch below must gate on
		// `vimEnabled` — otherwise non-Vim users would lose the session-accent/thinking border.
		const vimMode = this.editor.vimEnabled ? this.editor.vimMode : undefined;
		if (this.isBashMode) {
			this.editor.borderColor = theme.getBashModeBorderColor();
		} else if (this.isPythonMode) {
			this.editor.borderColor = theme.getPythonModeBorderColor();
		} else if (this.isBtwMode) {
			this.editor.borderColor = theme.getBtwModeBorderColor();
		} else if (vimMode === "visual" || vimMode === "visual-line") {
			this.editor.borderColor = (str: string) => theme.fg("warning", str);
		} else if (vimMode === "normal" || vimMode === "replace") {
			this.editor.borderColor = (str: string) => theme.fg("accent", str);
		} else if (vimMode === "insert") {
			// Insert gets its own colour rather than falling through to the session accent: with Normal
			// and Visual both coloured, an uncoloured Insert made the border unreadable as a mode.
			// Matches the `vim` status-line segment, which uses the same three colours.
			this.editor.borderColor = (str: string) => theme.fg("success", str);
		} else {
			const accentEnabled = !isSettingsInitialized() || cfgStatusLineSessionAccent.get(settings) !== false;
			const sessionName = accentEnabled ? this.sessionManager.getSessionName() : undefined;
			const hex = sessionName ? getSessionAccentHex(sessionName, theme.sessionAccentInputs) : undefined;
			const ansi = getSessionAccentAnsi(hex);
			if (ansi) {
				this.editor.borderColor = (str: string) => `${ansi}${str}\x1b[39m`;
			} else {
				const level = this.viewSession.thinkingLevel ?? ThinkingLevel.Off;
				this.editor.borderColor = theme.getThinkingBorderColor(level);
			}
		}
		if (this.focusedAgentId) {
			// Focused subagent view: faint the outline so the borrowed session is
			// visually distinct from the main one.
			const base = this.editor.borderColor;
			this.editor.borderColor = (str: string) => `\x1b[2m${base(str)}\x1b[22m`;
		}
		this.ui.requestRender();
	}

	/**
	 * Refresh the running-subagents status badge from the active local or collab
	 * registry, and the cost segment's subagent-tree spend (local sessions only:
	 * a collab guest's registry mirrors host transcripts outside this root).
	 */
	syncRunningSubagentBadge(options: { requestRender?: boolean } = {}): boolean {
		const registry = getRunningSubagentBadgeRegistry(this.collabGuest, AgentRegistry.global());
		if (this.#agentRegistrySubscriptionTarget !== registry) {
			this.#agentRegistryUnsubscribe?.();
			this.#agentRegistrySubscriptionTarget = registry;
			this.#agentRegistryUnsubscribe = registry.onChange(() => {
				// Restoring a roster emits one event per agent. Rebuild the badge and
				// lists once per burst through the observer scheduler.
				this.#scheduleObserverUiSync();
			});
		}
		const agentIds = getRunningSubagentBadgeAgentIds(registry);
		this.#runningSubagentCount = agentIds.length;
		const inspectable = getInspectableSubagentCount(registry);
		const inspectableChanged = inspectable !== this.#inspectableSubagentCount;
		this.#inspectableSubagentCount = inspectable;
		const agentsChanged = this.statusLine.setRunningSubagents(agentIds);
		let treeCost = 0;
		if (!this.collabGuest) {
			const rootSessionFile = this.sessionManager.getSessionFile() ?? undefined;
			this.#hydratePersistedSubagentCosts(rootSessionFile);
			treeCost = sumSubagentTreeCost({
				refs: AgentRegistry.global().list(),
				observers: this.#observerRegistry,
				rootSessionFile,
				sessionCosts: this.#subagentSessionCosts,
			});
		}
		const costChanged = this.statusLine.setSubagentTreeCost(treeCost);
		const changed = agentsChanged || costChanged || inspectableChanged;
		if (changed && options.requestRender !== false) this.ui.requestRender();
		return changed;
	}

	/**
	 * Register a resumed session's persisted subagent transcripts (with usage
	 * history) so the status line's tree cost matches the Agent Hub without it
	 * being opened first. Once per on-disk root; registry changes re-sync the cost.
	 */
	#hydratePersistedSubagentCosts(rootSessionFile: string | undefined): void {
		if (!rootSessionFile || this.#subagentCostHydratedRoot === rootSessionFile) return;
		if (!this.sessionManager.isSessionOnDisk()) return;
		this.#subagentCostHydratedRoot = rootSessionFile;
		const copied = new Set<AgentRecordLike>();
		this.#hubCopiedRefs = { root: rootSessionFile, refs: copied };
		registerPersistedSubagents(AgentRegistry.global(), rootSessionFile, {
			shouldContinue: () => this.sessionManager.getSessionFile() === rootSessionFile,
			onCopiedRef: ref => copied.add(ref),
		}).catch(error => {
			logger.warn("Persisted subagent cost hydration failed", { rootSessionFile, error: String(error) });
		});
	}

	/**
	 * What the TSP composer shows: the draft's shell mode, the effort chip
	 * (the viewed agent's, like the model chip beside it) or the model chip's
	 * effort icon, the tok/s readout after it, send vs Stop, and the session
	 * title the empty composer's placeholder quotes.
	 */
	#composerNativeState(): ComposerNativeState {
		const draft = this.editor.getText().trimStart();
		const dictation = this.#sttController?.state ?? "idle";
		return {
			shell: this.isBashMode
				? { kind: "bash", excluded: draft.startsWith("!!") }
				: this.isPythonMode
					? { kind: "python", excluded: draft.startsWith("$$") }
					: this.isBtwMode
						? { kind: "btw", excluded: false }
						: undefined,
			thinking: thinkingLevelWord(this.viewSession),
			thinkingInModel: cfgStatusLineCompactThinkingLevel.get(settings),
			rate: this.#nativeTokenRate(),
			running: this.loadingAnimation !== undefined || this.session.isStreaming,
			dictation:
				cfgSttEnabled.get(settings) || this.#dictationStarting || dictation !== "idle"
					? this.#dictationStarting && dictation === "idle"
						? "starting"
						: dictation
					: undefined,
			viewing: this.#viewingLineage(),
			btw: this.#btwController.isFocused(),
			ask: this.#extensionUiController.composerAsk(),
			title: this.sessionManager.getSessionName(),
		};
	}

	/** The focused subagent and its live ancestors below main, outermost first; undefined on the main session. */
	#viewingLineage(): string[] | undefined {
		const id = this.focusedAgentId;
		if (!id) return undefined;
		const registry = AgentRegistry.global();
		const lineage = [id];
		for (
			let parent = registry.get(id)?.parentId;
			parent && parent !== MAIN_AGENT_ID && !lineage.includes(parent) && registry.get(parent);
			parent = registry.get(parent)?.parentId
		) {
			lineage.unshift(parent);
		}
		return lineage;
	}

	/** Placeholder for the empty composer; see `COMPOSER_HINTS` for the registered hints. */
	#composerHint(): string | undefined {
		// An ask above holding the keys: its key hints; the keys here: what typing does.
		const askHint = this.#extensionUiController.askComposerHint();
		if (askHint) return askHint;
		return (
			resolveComposerHint({
				runningAgents: this.#runningSubagentCount,
				focusedOnAgent: this.focusedAgentId !== undefined,
				conversationStarted: this.viewSession.messages.length > 0,
				keybindings: this.keybindings,
				uses: id => hintUsage.get(id),
			}) ?? t("composer.placeholder")
		);
	}
	rebuildChatFromMessages(options: { reuseSettledComponents?: boolean } = {}): void {
		this.#extensionLinkRebuildPending = false;
		// A transcript setting may draw links it did not before.
		this.#linkBrowserMiss = undefined;
		// Mid-stream rebuilds (e.g. `/shake`, theme/setting changes that touch the
		// transcript) replay only committed `state.messages`. The agent's in-flight
		// `streamMessage` and its still-pending tool calls live OUTSIDE
		// `state.messages` until `message_end`, so a plain clear+replay detaches
		// their UI components while keeping the `streamingComponent` / `pendingTools`
		// references — subsequent `message_update`/`message_end` events would then
		// update orphaned components that never re-render and the live LLM output
		// vanishes from the chat (#3656). Snapshot the in-flight components,
		// clear+replay, then re-append them in their original chat-container order
		// and restore the `pendingTools` map so streaming routes back into them.
		const liveComponents: Component[] = [];
		const livePendingTools = new Map<string, ToolExecutionHandle>();
		if (this.viewSession?.isStreaming) {
			const liveSet = new Set<Component>();
			if (this.streamingComponent) liveSet.add(this.streamingComponent);
			// Text after a tool call in the streaming reply is drawn by its own components.
			for (const segment of this.#eventController.liveAssistantSegments()) liveSet.add(segment);
			// So are replies a still-executing call's commands wrote to `out://`.
			for (const reply of this.#eventController.liveToolReplies()) liveSet.add(reply);
			for (const [id, component] of this.pendingTools) {
				livePendingTools.set(id, component);
				liveSet.add(component as unknown as Component);
			}
			if (liveSet.size > 0) {
				for (const child of this.chatContainer.children) {
					if (liveSet.has(child)) liveComponents.push(child);
				}
			}
		}
		this.chatContainer.clear();
		// Live display collapses to the compacted transcript tail unless the
		// user opted into the full inline history; export/resume callers choose
		// their own mode.
		const context = this.viewSession.buildTranscriptSessionContext({
			collapseCompactedHistory: cfgDisplayCollapseCompacted.get(settings),
		});
		const preservedLiveToolCallIds = new Set<string>();
		// A preserved pending-tool component whose result has already landed in
		// the replayed transcript is re-rendered by `renderSessionContext` itself
		// (the toolResult message reconstructs the block with its output). Keeping
		// it in the live set too re-appends a second identical block below the
		// replayed one — the tool call renders twice (#6516). The preservation
		// above assumes every pending-tool component is still dangling (its result
		// lives outside `state.messages`), which stops holding the instant the
		// result is persisted while the component lingers in `pendingTools` (a
		// rebuild racing tool-completion, a background/displaceable snapshot).
		// Drop the already-resolved ones and let the replay own them; only
		// genuinely in-flight (dangling, replay-stripped) calls still need
		// preserving.
		for (const message of context.messages) {
			if (message.role !== "toolResult") continue;
			const resolved = livePendingTools.get(message.toolCallId);
			if (!resolved) continue;
			// A background job call's initial `async.state === "running"` result is
			// persisted while `EventController#handleToolExecutionEnd` deliberately
			// keeps its component in `pendingTools` so a later
			// `tool_execution_update`/`_end` settles it. Such a handle is still
			// live — dropping it would strand those updates on the running snapshot
			// — so keep it and let the live component retain ownership; only
			// terminal results are owned by the replay. (Cast mirrors the async
			// detail reads in tool-execution.ts / event-controller.ts.)
			const details = message.details as { async?: { state?: string } } | undefined;
			if (details?.async?.state === "running") {
				preservedLiveToolCallIds.add(message.toolCallId);
				continue;
			}
			livePendingTools.delete(message.toolCallId);
			// A `ReadToolGroupComponent` is shared by every read id it renders
			// (ui-helpers sets the same group for each collapsed read call). While a
			// sibling read id still points at it the component must stay on screen
			// and preserved — splicing it here would detach the pending read's
			// display and strand its future result on an off-screen component.
			// Splice only once no remaining pending id shares it.
			let stillShared = false;
			for (const other of livePendingTools.values()) {
				if (other === resolved) {
					stillShared = true;
					break;
				}
			}
			if (stillShared) {
				// The shared component still owns this completed member as well as
				// its pending sibling. Suppress the replay copy so the group remains
				// a single on-screen block while future results keep routing to it.
				preservedLiveToolCallIds.add(message.toolCallId);
				continue;
			}
			const index = liveComponents.indexOf(resolved as unknown as Component);
			if (index >= 0) liveComponents.splice(index, 1);
		}
		// Prune the settled-component cache to the messages this rebuild will
		// actually render. Message objects stay strongly reachable through
		// session entries for the whole session, so entries for compacted-away
		// history would otherwise pin their components' rendered layout caches
		// forever — exactly the memory a collapsed compaction used to release.
		const retained = new WeakMap<AgentMessage, Component>();
		for (const message of context.messages) {
			const component = this.transcriptMessageComponents.get(message);
			if (component) retained.set(message, component);
		}
		this.transcriptMessageComponents = retained;
		this.renderSessionContext(context, {
			reuseSettledComponents: options.reuseSettledComponents,
			preservedLiveToolCallIds,
		});
		for (const child of liveComponents) {
			this.chatContainer.addChild(child);
		}
		// `renderSessionContext` clears `pendingTools` at start AND end so the
		// reconstructed historical tool components don't leak into live tracking.
		// Restore the in-flight entries afterwards so the next streamed tool-call
		// delta is routed into the preserved component instead of stacking a
		// duplicate ToolExecutionComponent below it.
		for (const [id, component] of livePendingTools) {
			this.pendingTools.set(id, component);
		}
		this.#eventController.reconcileReadGroupAfterRebuild();
		void this.#btwController.placeNotes();
		// During the pre-streaming window — after `startPendingSubmission` has
		// optimistically rendered the user's message but before the user
		// `message_start` event lands it in `session` entries — any rebuild
		// (e.g. Ctrl+T toggleThinkingBlockVisibility, theme selector) would
		// otherwise erase the user's just-submitted message until the first
		// assistant token arrived (#2372). Once `message_start` fires the
		// signature is cleared by `EventController`, so this replay is a no-op
		// post-streaming and cannot duplicate.
		this.#replayOptimisticUserMessage();
	}

	#replayOptimisticUserMessage(): void {
		if (!this.optimisticUserMessageSignature) return;
		const submission = this.#pendingSubmittedInput;
		if (!submission || submission.cancelled || submission.customType) return;
		this.#optimisticUserMessageComponents = this.#captureAddedChatComponents(() => {
			this.addMessageToChat(
				{
					role: "user",
					content: [{ type: "text", text: submission.text }, ...(submission.images ?? [])],
					attribution: "user",
					timestamp: Date.now(),
				},
				{ imageLinks: submission.imageLinks },
			);
		});
	}

	#getActiveSubagentDescriptions(): string[] {
		const out: string[] = [];
		for (const session of this.#observerRegistry.getSessions()) {
			if (session.kind !== "subagent") continue;
			if (session.status !== "active") continue;
			const candidate =
				session.description?.trim() || session.progress?.description?.trim() || session.label?.trim();
			if (candidate) out.push(candidate);
		}
		return out;
	}

	#cancelTodoAutoClearTimer(): void {
		this.#todoAutoClearGeneration++;
		if (this.#todoAutoClearTimer) {
			clearTimeout(this.#todoAutoClearTimer);
			this.#todoAutoClearTimer = undefined;
		}
	}

	#syncTodoHudState(owner: AgentViewSession): void {
		this.#cancelTodoAutoClearTimer();
		const phases = this.todoPhases;
		const persisted = getTodoHudVisibility(owner.sessionManager.getBranch(), phases);
		this.#todoHudHidden = persisted === "dismissed";
		if (persisted || phases.length === 0) return;
		const tasks = phases.flatMap(phase => phase.tasks);
		if (tasks.length === 0 || tasks.some(task => !isClosedTodo(task))) return;
		const delaySeconds = cfgTasksTodoClearDelay.get(owner.settings);
		if (!Number.isFinite(delaySeconds) || delaySeconds < 0) return;
		const generation = this.#todoAutoClearGeneration;
		const snapshotKey = JSON.stringify(phases);
		const sessionId = owner.sessionManager.getSessionId();
		const sessionFile = owner.sessionManager.getSessionFile();
		const isCurrent = (): boolean =>
			generation === this.#todoAutoClearGeneration &&
			this.#todoPhasesOwner === owner &&
			owner.sessionManager.getSessionId() === sessionId &&
			owner.sessionManager.getSessionFile() === sessionFile &&
			JSON.stringify(this.todoPhases) === snapshotKey;
		const persistAndHide = async (): Promise<void> => {
			this.#todoAutoClearTimer = undefined;
			await owner.settleInFlightMessagePersistence();
			if (!isCurrent()) return;
			const data = createTodoHudStateData(owner.sessionManager.getBranch(), this.todoPhases, "dismissed");
			if (!data) return;
			owner.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
			await owner.sessionManager.flush();
			if (!isCurrent()) return;
			this.#todoHudHidden = true;
			this.#renderTodoList();
			this.ui.requestRender();
		};
		this.#todoAutoClearTimer = setTimeout(() => {
			void persistAndHide().catch(error => {
				logger.warn("Failed to persist TODO HUD dismissal", { error });
			});
		}, delaySeconds * 1000);
		this.#todoAutoClearTimer.unref?.();
	}

	/**
	 * Render the ctrl+p model-role cycle chip track into its own anchored
	 * container (just above the editor), mirroring the todo HUD: the container is
	 * cleared and rebuilt in place on every cycle, so rapid presses or concurrent
	 * chat activity can never stack duplicate tracks into the scrollback.
	 */
	showModelCycleTrack(segments: readonly TrackSegment[], activeIndex: number): void {
		this.#renderModelCycleTrack({ segments, activeIndex });
		this.#syncModelCycleClearTimer();
		this.ui.requestRender();
	}

	#renderModelCycleTrack(track: { segments: readonly TrackSegment[]; activeIndex: number } | null): void {
		this.modelCycleContainer.clear();
		if (!track) return;
		this.modelCycleContainer.addChild(new Spacer(1));
		this.modelCycleContainer.addChild(
			new DescribedComponent(
				new Text(renderSegmentTrack([...track.segments], track.activeIndex), 1, 0),
				describeSegmentTrack(track.segments, track.activeIndex),
			),
		);
	}

	#cancelModelCycleClearTimer(): void {
		if (!this.#modelCycleClearTimer) return;
		clearTimeout(this.#modelCycleClearTimer);
		this.#modelCycleClearTimer = undefined;
	}

	#syncModelCycleClearTimer(): void {
		this.#cancelModelCycleClearTimer();
		this.#modelCycleClearTimer = setTimeout(() => {
			this.#modelCycleClearTimer = undefined;
			this.#renderModelCycleTrack(null);
			this.ui.requestRender();
		}, MODEL_CYCLE_TRACK_CLEAR_MS);
		this.#modelCycleClearTimer.unref?.();
	}

	#scheduleObserverUiSync(): void {
		if (this.#observerUiSyncTimer) return;
		this.#observerUiSyncTimer = setTimeout(() => {
			this.#observerUiSyncTimer = undefined;
			this.#flushObserverUiSync();
		}, SUBAGENT_OBSERVER_UI_COALESCE_MS);
		this.#observerUiSyncTimer.unref?.();
	}

	#flushObserverUiSync(): void {
		const badgeChanged = this.syncRunningSubagentBadge({ requestRender: false });
		// Observer changes never touch the todo phases or their persisted
		// visibility: a finished subagent's description is not a `todo done`, so
		// only the pending-todo highlight reads them. Repaint the HUD and
		// transcript todo cards when the active descriptions change, even if the
		// HUD is hidden; re-syncing HUD state here would re-arm the auto-clear timer.
		const descriptionsChanged = this.#getActiveSubagentDescriptions().join("\n") !== this.#todoHudSubagentKey;
		if (descriptionsChanged) this.#renderTodoList();
		const hudChanged = this.#renderSubagentList();
		const trayChanged = this.#trayShown() && this.#tray.refresh();
		if (badgeChanged || descriptionsChanged || hudChanged || trayChanged) this.ui.requestRender();
	}

	#cancelObserverUiSyncTimer(): void {
		if (this.#observerUiSyncTimer) {
			clearTimeout(this.#observerUiSyncTimer);
			this.#observerUiSyncTimer = undefined;
		}
		this.#cancelSubagentPreviewTick();
	}

	#renderTodoList(): void {
		this.todoContainer.clear();
		this.#todoHudNative = undefined;
		const activeDescs = this.#getActiveSubagentDescriptions();
		this.#todoHudSubagentKey = activeDescs.join("\n");
		const phases = this.todoPhases.filter(phase => phase.tasks.length > 0);
		this.#todoSection.update({ phases: this.todoPhases, activeDescs, hidden: this.#todoHudHidden });
		if (this.#todoHudHidden || phases.length === 0) return;
		const expanded = this.todoExpanded;
		const multiPhase = phases.length > 1;
		const activeIdx = phases.indexOf(activePhase(phases) ?? phases[0]);
		// Fixed budgets keep the HUD bounded regardless of plan size / progress.
		const subsequentStageCap = 4; // stages shown after the active one (a trailing summary row covers the rest)
		const activeTaskCap = 5; // open tasks previewed for the active stage

		// A pending todo "lights up" (accent) when an in-flight subagent is doing
		// its work, matched by normalized content overlap.
		const isMatched = (todo: TodoItem): boolean =>
			activeDescs.length > 0 && todoMatchesAnyDescription(todo.content, activeDescs);

		const tree = renderTodoTree({
			phases: this.todoPhases,
			expanded: this.todoExpanded,
			activeDescs,
			budget: TODO_LINE_BUDGET,
		});
		if (!tree) return;
		const title = theme.bold(theme.fg("accent", translate("overlays.interactive_mode.todo_title")));
		// The formatter outlives a theme switch (`ui.invalidate()` re-runs it without rebuilding the rows),
		// so it keeps the theme the rows were styled with: `wrapTreeLine` finds a connector by its styled bytes.
		const rowTheme = theme;
		this.todoContainer.addChild(
			new WidthAwareText(width => ["", title, ...wrapTodoTree(tree, width, rowTheme)].join("\n"), 1, 0),
		);

		const baseIdx = expanded ? 0 : activeIdx;
		const phaseSlice = expanded ? phases.slice(baseIdx) : phases.slice(baseIdx, baseIdx + 1 + subsequentStageCap);
		const hiddenStages = phases.length - baseIdx - phaseSlice.length;
		const totalTasks = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
		const closedTasks = phases.reduce((sum, phase) => sum + phase.tasks.filter(isClosedTodo).length, 0);

		// Native: the same stage window as a tree, overall progress as a bar.
		const describeTask = (todo: TodoItem, id: string): TspTreeNode => {
			const done = todo.status === "completed";
			const token =
				todo.status === "completed"
					? "success del"
					: todo.status === "abandoned"
						? "error del"
						: todo.status === "in_progress" || isMatched(todo)
							? "accent"
							: "dim";
			const label: TspSpan[] = [span(todo.content, token)];
			const notes = todo.notes?.length ?? 0;
			if (notes > 0) label.push(span(` +${notes}`, "dim em"));
			return { id, label, icon: done ? "check" : "circle" };
		};
		const describeTasks = (phase: TodoPhase, phaseIndex: number): TspTreeNode[] => {
			const index = (todo: TodoItem): string => `${phaseIndex}.${phase.tasks.indexOf(todo)}`;
			if (expanded) return phase.tasks.map(todo => describeTask(todo, index(todo)));
			const selection = selectCollapsedTodos(phase.tasks, isMatched, activeTaskCap);
			const nodes = selection.items.map(todo => describeTask(todo, index(todo)));
			if (selection.summary) nodes.push({ id: `${phaseIndex}.more`, label: [span(selection.summary, "muted")] });
			return nodes;
		};
		const phaseNodes: TspTreeNode[] = phaseSlice.map((phase, offset) => {
			const phaseIndex = baseIdx + offset;
			const isActive = phaseIndex === activeIdx;
			const name = multiPhase ? formatPhaseDisplayName(phase.name, phaseIndex + 1) : phase.name;
			const done = phase.tasks.filter(isClosedTodo).length;
			const open = isActive || expanded;
			return {
				id: `${phaseIndex}`,
				label: [span(name, isActive ? "accent strong" : "muted"), span(` · ${done}/${phase.tasks.length}`, "dim")],
				open,
				children: open ? describeTasks(phase, phaseIndex) : undefined,
			};
		});
		if (hiddenStages > 0) {
			phaseNodes.push({ id: "more", label: [span(formatMoreItems(hiddenStages, "stage"), "muted")] });
		}
		const fallback = node(
			"col",
			{ role: "omp.hud.todo" },
			[
				row(
					[
						text([span(translate("overlays.interactive_mode.todo_panel_title"), "accent strong")]),
						node("progress", { value: closedTasks / totalTasks, label: `${closedTasks}/${totalTasks}` }),
					],
					{ gap: "sm", align: "center" },
				),
				node("tree", { nodes: phaseNodes }),
			],
			"todo",
		);
		// A `checklist` HUD is a pill with the whole plan as its popover.
		const checklistPhases: TspChecklistPhase[] = phases.map((phase, phaseIndex) => ({
			id: `${phaseIndex}`,
			title: multiPhase ? formatPhaseDisplayName(phase.name, phaseIndex + 1) : phase.name,
			collapsed: phase.tasks.every(isClosedTodo) || undefined,
			items: phase.tasks.map((todo, taskIndex): TspChecklistItem => {
				const note = todo.notes?.at(-1);
				return {
					id: `${phaseIndex}.${taskIndex}`,
					text: todo.content,
					status:
						todo.status === "completed"
							? "done"
							: todo.status === "abandoned"
								? "dropped"
								: todo.status === "in_progress" || isMatched(todo)
									? "active"
									: "pending",
					note,
				};
			}),
		}));
		this.#todoHudNative = {
			checklist: node(
				"checklist",
				{ phases: checklistPhases, mode: "hud", role: "omp.hud.todo" },
				undefined,
				"todo",
			),
			fallback,
		};
	}

	isCompactTodoMode(): boolean {
		const rows = this.ui?.terminal?.rows ?? process.stdout.rows ?? 24;
		return rows < TODO_COMPACT_TERMINAL_ROWS_THRESHOLD;
	}

	renderCompactStatusLine(width: number, childLines: readonly string[]): readonly string[] {
		const phases = this.todoPhases.filter(phase => phase.tasks.length > 0);
		if (phases.length === 0) return childLines;

		const activeDescs = this.#getActiveSubagentDescriptions();
		const isMatched = (todo: TodoItem): boolean =>
			activeDescs.length > 0 && todoMatchesAnyDescription(todo.content, activeDescs);

		const totalTasks = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
		const closedTasks = phases.reduce((sum, phase) => sum + phase.tasks.filter(isClosedTodo).length, 0);
		const activeTask = nextActionableTask(phases);

		const header = `${theme.bold(theme.fg("accent", translate("overlays.interactive_mode.todo_header")))} ${theme.fg("dim", `${closedTasks}/${totalTasks}`)}`;
		const taskStr = activeTask
			? formatTodoLine(activeTask, "", isMatched(activeTask))
			: theme.fg(
					"success",
					translate("overlays.interactive_mode.todo_done", { checked: `${theme.checkbox.checked}` }),
				);
		const rightLine = `${header} ${theme.fg("dim", "·")} ${taskStr}`;

		const rightPad = " ";
		const rightWidth = visibleWidth(rightLine) + 1;

		let leftLine = "";
		if (childLines.length > 0) {
			leftLine = childLines[childLines.length - 1] ?? "";
		}

		const leftWidth = visibleWidth(leftLine);
		const minGap = 2;

		let combinedLine: string;
		if (leftWidth === 0) {
			if (rightWidth <= width) {
				const gap = Math.max(0, width - rightWidth);
				combinedLine = " ".repeat(gap) + rightLine + rightPad;
			} else {
				const maxRight = Math.max(4, width - 1);
				const truncatedRight = truncateToWidth(rightLine, maxRight);
				const gap = Math.max(0, width - visibleWidth(truncatedRight) - 1);
				combinedLine = " ".repeat(gap) + truncatedRight + rightPad;
			}
		} else {
			if (leftWidth + minGap + rightWidth <= width) {
				const gap = width - leftWidth - rightWidth;
				combinedLine = leftLine + " ".repeat(gap) + rightLine + rightPad;
			} else {
				const maxRight = Math.min(rightWidth, Math.max(10, Math.floor(width * 0.45)));
				const truncatedRight = truncateToWidth(rightLine, maxRight);
				const truncatedRightWidth = visibleWidth(truncatedRight) + 1;
				const availableLeft = Math.max(4, width - truncatedRightWidth - minGap);
				const truncatedLeft = truncateToWidth(leftLine, availableLeft);
				const gap = Math.max(minGap, width - visibleWidth(truncatedLeft) - truncatedRightWidth);
				combinedLine = truncatedLeft + " ".repeat(gap) + truncatedRight + rightPad;
			}
		}

		const leadingLines = childLines.length > 1 ? childLines.slice(0, -1) : [""];
		return [...leadingLines, combinedLine];
	}

	async #loadTodoList(source: AgentViewSession = this.session): Promise<void> {
		this.todoPhases = source.getTodoPhases();
		this.#todoPhasesOwner = source;
		this.#syncTodoHudState(source);
		this.#renderTodoList();
	}

	async #getPlanFilePath(): Promise<string> {
		return this.session.getPlanReferencePath() || "local://PLAN.md";
	}

	#resolvePlanFilePath(planFilePath: string): string {
		return resolvePlanFilePath(planFilePath, {
			localProtocolOptions: {
				getArtifactsDir: () => this.sessionManager.getArtifactsDir(),
				getSessionId: () => this.sessionManager.getSessionId(),
			},
			cwd: this.sessionManager.getCwd(),
		});
	}

	#updatePlanModeStatus(): void {
		const status =
			this.planModeEnabled || this.planModePaused
				? {
						enabled: this.planModeEnabled,
						paused: this.planModePaused,
					}
				: undefined;
		this.statusLine.setPlanModeStatus(status);
		this.ui.requestRender();
		this.#notifyModeChanged();
	}

	#updateVibeModeStatus(): void {
		this.statusLine.setVibeModeStatus(this.vibeModeEnabled ? { enabled: true } : undefined);
		this.ui.requestRender();
		this.#notifyModeChanged();
	}

	/**
	 * Anchored HUD of in-flight subagents, mirroring the Todos block above the
	 * editor. Driven entirely by observer-registry change events, so rows appear
	 * on spawn and the whole block clears itself once the last subagent leaves
	 * the "active" state. With the live preview on, a tool call running without
	 * progress events (a long quiet bash) still needs its elapsed marker to
	 * appear and advance, so a repaint is armed for when the marker first shows
	 * and then once a second while a listed agent stays mid-call.
	 */
	#renderSubagentList(): boolean {
		this.#cancelSubagentPreviewTick();
		const view = this.#buildSubagentHudView();
		if (!view) {
			const changed = this.subagentContainer.children.length > 0;
			if (changed) this.subagentContainer.clear();
			this.#subagentHudKey = "";
			return changed;
		}
		this.#armSubagentPreviewTick(view.tickMs);
		const key = JSON.stringify([view.lines, view.order, view.toggleRow]);
		if (key === this.#subagentHudKey && this.subagentContainer.children.length > 0) return false;
		this.#subagentHudKey = key;
		const hud = this.subagentContainer.children[0];
		if (hud instanceof SubagentHudComponent) hud.update(view.lines, view.order, view.toggleRow);
		else this.subagentContainer.addChild(new SubagentHudComponent(view.lines, view.order, view.toggleRow));
		return true;
	}

	/** Inputs for one HUD paint; undefined when the HUD is off or nothing is running. */
	#buildSubagentHudView():
		| {
				lines: string[];
				order: string[];
				toggleRow: number | undefined;
				tickMs: number | undefined;
		  }
		| undefined {
		const mode = cfgDisplayPinnedAgents.get(settings);
		if (mode === "off") return undefined;
		const sessions = this.#observerRegistry.getSessions();
		const running = sessions.filter(isHudSubagent);
		const expanded = this.#pinnedHudOverride ?? mode === "full";
		const livePreview = cfgDisplaySubagentLivePreview.get(settings);
		const hubKey = appKey(this.keybindings, "app.agents.hub") || undefined;
		const lines = renderSubagentHudLines(sessions, this.ui.terminal.columns, expanded, livePreview, hubKey);
		if (lines.length === 0) return undefined;
		const layout = layoutPinnedHud(running.length, expanded);
		const tickMs =
			livePreview && !agentPauseGate.paused
				? nextSubagentPreviewTickMs(running.slice(0, layout.itemRows), Date.now())
				: undefined;
		return { lines, order: running.map(session => session.id), toggleRow: layout.toggleRow, tickMs };
	}

	#armSubagentPreviewTick(tickMs: number | undefined): void {
		if (tickMs === undefined) return;
		this.#subagentPreviewTickTimer = setTimeout(() => {
			this.#subagentPreviewTickTimer = undefined;
			this.#renderSubagentList();
			this.ui.requestRender();
		}, tickMs);
		this.#subagentPreviewTickTimer.unref?.();
	}

	#cancelSubagentPreviewTick(): void {
		if (this.#subagentPreviewTickTimer) {
			clearTimeout(this.#subagentPreviewTickTimer);
			this.#subagentPreviewTickTimer = undefined;
		}
	}

	#vibeParentSession(): VibeParentSession {
		return {
			getAgentId: () => this.session.getAgentId() ?? null,
			getSessionId: () => this.sessionManager.getSessionId(),
			getSessionFile: () => this.sessionManager.getSessionFile() ?? null,
			sessionManager: this.sessionManager,
			asyncJobManager: this.session.asyncJobManager,
			settings: this.session.settings,
			// Resolve restored/switched-to workers against this session's active model
			// (same as the spawn-path ToolSession), not the settings default. This is
			// the primary fallback in resolveAgentModelPatterns, so the `good` worker's
			// pi/task inheritance tracks the reopened session's model.
			getActiveModelString: () =>
				this.session.model ? formatModelStringWithRouting(this.session.model) : undefined,
		};
	}

	async #quiesceVibeForSessionSwitch(): Promise<void> {
		const ownerScope = this.#vibeModeOwnerScope;
		if (!this.vibeModeEnabled || !ownerScope) return;
		await VibeSessionRegistry.global().suspendScope(ownerScope, this.session.asyncJobManager);
		this.#vibeScopeSuspendedForSwitch = true;
	}

	#updateGoalModeStatus(): void {
		const status =
			this.goalModeEnabled || this.goalModePaused
				? { enabled: this.goalModeEnabled, paused: this.goalModePaused }
				: undefined;
		this.statusLine.setGoalModeStatus(status);
		this.ui.requestRender();
		this.#notifyModeChanged();
	}

	#resetGoalContinuationSuppression(): void {
		this.#goalSuppressNextContinuation = false;
		this.#previousGoalContinuationActivity = undefined;
	}

	#getPausedGoalState(): GoalModeState | undefined {
		const state = this.session.getGoalModeState();
		if (!state?.goal || state.enabled || state.goal.status !== "paused") {
			return undefined;
		}
		return state;
	}

	async #handleGoalSessionEvent(event: AgentSessionEvent): Promise<void> {
		if (event.type === "agent_start") {
			this.#cancelGoalContinuation();
			return;
		}
		if (event.type === "message_start" && event.message.role === "user" && !event.message.synthetic) {
			this.#resetGoalContinuationSuppression();
			return;
		}
		if (event.type === "goal_updated") {
			if (event.state) this.#guidedGoalInterviewActive = false;
			// Handle drop before clearing goalModeEnabled so #exitGoalMode can
			// still restore the previous tool set while the flag is true.
			if (event.state?.goal?.status === "dropped") {
				await this.#exitGoalMode({ reason: "dropped", silent: true });
				return;
			}
			this.goalModeEnabled = event.state?.enabled === true;
			this.goalModePaused = event.state?.enabled !== true && event.state?.goal?.status === "paused";
			if (!event.state?.enabled) {
				this.#cancelGoalContinuation();
			}
			this.#updateGoalModeStatus();
			return;
		}
		if (event.type !== "agent_end") {
			return;
		}
		if (this.#guidedGoalInterviewActive && event.messages.some(hasAssistantToolCall)) {
			this.#guidedGoalInterviewActive = false;
		}
		if (this.#pendingGoalContinuationTurns > 0) {
			this.#pendingGoalContinuationTurns--;
			const activity = goalContinuationActivity(event.messages);
			this.#goalSuppressNextContinuation =
				activity.length === 0 || activity === this.#previousGoalContinuationActivity;
			this.#previousGoalContinuationActivity = activity;
		} else {
			this.#resetGoalContinuationSuppression();
		}
		if (this.session.getGoalModeState()?.mode === "exiting") {
			await this.#exitGoalMode({ reason: "completed", silent: true });
			return;
		}
		this.#scheduleGoalContinuation();
		this.syncIdleMaintenanceView();
	}

	async #applyPlanModeModel(): Promise<void> {
		const currentModel = this.session.model;
		const resolved = this.session.resolveRoleModelWithThinking("plan");
		if (!resolved.model) return;
		// Only an entry captures this; role changes while planning must not overwrite it.
		this.#planModePreviousModelState = {
			...(currentModel ? { model: currentModel, identity: formatModelStringWithRouting(currentModel) } : {}),
			thinkingLevel: this.session.configuredThinkingLevel(),
		};

		await this.#applyPlanModelTransition(currentModel, resolved);
	}

	/**
	 * Re-resolve the `plan` role and move the active model onto it. Fires when
	 * the plan role is reassigned while plan mode is active: the active model IS
	 * the plan model there, so a settings-only change would otherwise leave the
	 * current turn on the model plan mode was entered with (issue #5657). No-op
	 * outside plan mode — role reassignment for an inactive role only touches
	 * settings.
	 */
	async #reapplyPlanModeModelOnRoleChange(): Promise<void> {
		if (!this.planModeEnabled) return;
		const resolved = this.session.resolveRoleModelWithThinking("plan");
		if (!resolved.model) {
			this.#clearPendingPlanModelSwitch();
			return;
		}
		await this.#applyPlanModelTransition(this.session.model, resolved);
	}

	/**
	 * Drop a stale deferred switch that was queued for a previous plan-role
	 * assignment. Other deferred switches (such as restoring the pre-plan
	 * model) remain intact.
	 */
	#clearPendingPlanModelSwitch(): void {
		if (!this.#pendingPlanModelSwitch) return;
		this.#pendingModelSwitch = undefined;
		this.#pendingPlanModelSwitch = false;
	}

	/** Apply (or defer) the model/thinking change implied by the resolved plan role. */
	async #applyPlanModelTransition(currentModel: Model | undefined, resolved: ResolvedModelRoleValue): Promise<void> {
		const transition = resolvePlanModelTransition(currentModel, resolved, this.session.isStreaming);
		if (transition.kind !== "apply" || !transition.deferred) {
			this.#clearPendingPlanModelSwitch();
		}
		switch (transition.kind) {
			case "none":
				return;
			case "thinking":
				this.session.setThinkingLevel(transition.thinkingLevel);
				return;
			case "apply":
				if (transition.deferred) {
					this.#pendingModelSwitch = {
						model: transition.model,
						thinkingLevel: transition.thinkingLevel,
					};
					this.#pendingPlanModelSwitch = true;
					return;
				}
				try {
					await this.session.setModelTemporary(transition.model, transition.thinkingLevel);
				} catch (error) {
					this.showWarning(
						translate("overlays.interactive_mode.plan_model_switch_failed", {
							message: `${error instanceof Error ? error.message : String(error)}`,
						}),
					);
				}
				return;
		}
	}

	/** Apply any deferred model switch after the current stream ends. */
	async flushPendingModelSwitch(): Promise<void> {
		const pending = this.#pendingModelSwitch;
		this.#pendingModelSwitch = undefined;
		this.#pendingPlanModelSwitch = false;
		if (!pending) return;
		try {
			await this.session.setModelTemporary(pending.model, pending.thinkingLevel);
		} catch (error) {
			this.showWarning(
				translate("overlays.interactive_mode.model_switch_after_stream_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	async #clearTransientModeState(options?: {
		preserveVibe?: boolean;
		vibeScopeAlreadySuspended?: boolean;
		restorePlanModel?: boolean;
	}): Promise<void> {
		if (this.planModeEnabled || this.planModePaused) {
			const previousModel = this.#planModePreviousModelState;
			this.session.setPlanModeState(undefined);
			try {
				const previousPresentation = this.#planModePreviousToolPresentation;
				if (previousPresentation) {
					await this.session.restoreNonMCPToolPresentation(
						previousPresentation.enabled,
						previousPresentation.mounted,
						previousPresentation.registered,
					);
				}
			} finally {
				this.session.setPlanProposalHandler?.(null);
				this.planModeEnabled = false;
				this.planModePaused = false;
				this.planModePlanFilePath = undefined;
				this.#planModePreviousToolPresentation = undefined;
				this.#planModePreviousModelState = undefined;
				this.#pendingModelSwitch = undefined;
				this.#pendingPlanModelSwitch = false;
				this.#planModeHasEntered = false;
				this.#updatePlanModeStatus();
			}
			if (options?.restorePlanModel) {
				await this.#restorePlanPreviousModel(previousModel ?? {});
			}
		}

		if (this.goalModeEnabled || this.goalModePaused) {
			await this.#removeGoalToolPreservingRoster();
			this.session.setGoalModeState(undefined);
			this.goalModeEnabled = false;
			this.goalModePaused = false;
			this.#goalToolAddedByMode = false;
			this.#pendingGoalContinuationTurns = 0;
			this.#previousGoalContinuationActivity = undefined;
			this.#goalSuppressNextContinuation = false;
			this.#cancelGoalContinuation();
			this.syncIdleMaintenanceView();
			this.#updateGoalModeStatus();
		}

		if (this.vibeModeEnabled && !options?.preserveVibe) {
			const ownerScope = this.#vibeModeOwnerScope;
			// This runs only from #reconcileModeFromSession, i.e. after switchSession
			// already loaded and restored the target session's active tools. The
			// #vibeModePreviousTools snapshot belongs to the SOURCE session, so
			// applying it here would clobber the target's tools — strip only the
			// transient vibe tools and keep the target's active set intact.
			await this.session.removeVibeToolsPreservingActive();
			this.session.setVibeModeState(undefined);
			this.vibeModeEnabled = false;
			this.#vibeModePreviousTools = undefined;
			this.#vibeModeOwnerScope = undefined;
			if (ownerScope && !options?.vibeScopeAlreadySuspended) {
				await VibeSessionRegistry.global().suspendScope(ownerScope, this.session.asyncJobManager);
			}
			this.#updateVibeModeStatus();
		}
	}

	/** Reconcile mode state from session entries on resume/switch. */
	async #reconcileModeFromSession(options?: { preserveActiveGoal?: boolean }): Promise<void> {
		this.#localVoice?.disable();
		this.#syncWakeListener?.();
		// Report only the restored result, not the cleared state in between.
		using _hold = this.#holdModeChanges();
		const vibeScopeAlreadySuspended = this.#vibeScopeSuspendedForSwitch;
		this.#vibeScopeSuspendedForSwitch = false;
		this.#guidedGoalInterviewActive = false;
		const sessionContext = this.sessionManager.buildSessionContext();
		const vibeSession = this.#vibeParentSession();
		const targetVibeScope = VibeSessionRegistry.global().ownerScope(vibeSession);
		const preserveVibe =
			this.vibeModeEnabled &&
			sessionContext.mode === "vibe" &&
			this.#vibeModeOwnerScope?.ownerId === targetVibeScope.ownerId &&
			this.#vibeModeOwnerScope.parentSessionId === targetVibeScope.parentSessionId &&
			this.#vibeModeOwnerScope.parentSessionFile === targetVibeScope.parentSessionFile;
		// #clearTransientModeState below keeps the live active set instead of
		// applying a snapshot, so for a vibe -> vibe switch the live toolset is
		// already the reduced vibe set and cannot serve as the pre-vibe snapshot.
		// That is the only case the persisted snapshot is for: a cold resume or a
		// switch in from a non-vibe session built its toolset from the current CLI
		// flags and settings, and that set — not a historical one — is what exiting
		// vibe must restore.
		const vibeToolsetLostToTeardown = this.vibeModeEnabled && !preserveVibe;
		// A session that records no model (a `/new` boundary) keeps the live model,
		// which during plan mode is the transient plan-role model; hand it the
		// pre-plan model instead. A recorded model was already restored by switchSession.
		await this.#clearTransientModeState({
			preserveVibe,
			vibeScopeAlreadySuspended,
			restorePlanModel: Object.keys(sessionContext.models).length === 0,
		});
		await VibeSessionRegistry.global().rehydrate(vibeSession);
		const goalEnabled = cfgGoalEnabled.get(this.session.settings);
		if (!goalEnabled && (sessionContext.mode === "goal" || sessionContext.mode === "goal_paused")) {
			this.session.goalRuntime.clearAccounting();
			this.sessionManager.appendModeChange("none");
			return;
		}
		if (sessionContext.mode === "goal" || sessionContext.mode === "goal_paused") {
			const goal = goalFromModeData(sessionContext.modeData);
			if (!goal) {
				this.sessionManager.appendModeChange("none");
				return;
			}
			this.session.setGoalModeState({
				enabled: sessionContext.mode === "goal",
				mode: "active",
				goal,
			});
			const restored = await this.session.goalRuntime.onThreadResumed({
				preserveActiveGoal: options?.preserveActiveGoal,
			});
			this.goalModeEnabled = restored?.enabled === true;
			this.goalModePaused = restored?.enabled !== true && restored?.goal.status === "paused";
			// sdk.ts excludes "goal" from the initial active tool set unconditionally.
			// Re-add it now so the agent can call resume, complete, or drop on this goal.
			if (restored?.goal) {
				const enabledTools = this.session.getEnabledToolNames();
				if (!enabledTools.includes("goal")) this.#goalToolAddedByMode = true;
				await this.session.setActiveToolsByName([...new Set([...enabledTools, "goal"])]);
			}
			this.#updateGoalModeStatus();
			return;
		}
		this.session.goalRuntime.clearAccounting();
		if (sessionContext.mode === "vibe") {
			if (!preserveVibe) {
				await this.#enterVibeMode({
					persistModeChange: false,
					previousTools: vibeToolsetLostToTeardown
						? readPersistedToolNames(sessionContext.modeData?.previousTools)
						: undefined,
				});
			}
			return;
		}
		if (!cfgPlanEnabled.get(this.session.settings)) {
			// Clear stale plan/plan_paused mode so re-enabling the setting
			// later doesn't unexpectedly restore an old plan session.
			if (sessionContext.mode === "plan" || sessionContext.mode === "plan_paused") {
				this.sessionManager.appendModeChange("none");
			}
			return;
		}
		if (sessionContext.mode === "plan") {
			const planFilePath = sessionContext.modeData?.planFilePath as string | undefined;
			const prePlanModelIdentity = sessionContext.modeData?.prePlanModelIdentity;
			const previousModel =
				typeof prePlanModelIdentity === "string"
					? resolveExactModelIdentity(prePlanModelIdentity, this.session.modelRegistry)
					: undefined;
			const prePlanThinkingLevel = parseConfiguredThinkingLevel(
				typeof sessionContext.modeData?.prePlanThinkingLevel === "string"
					? sessionContext.modeData.prePlanThinkingLevel
					: undefined,
			);
			await this.#enterPlanMode({
				planFilePath,
				preserveRestoredModel: true,
				previousModelState:
					typeof prePlanModelIdentity === "string"
						? {
								...(previousModel ? { model: previousModel } : {}),
								identity: prePlanModelIdentity,
								thinkingLevel: prePlanThinkingLevel,
							}
						: undefined,
			});
		} else if (sessionContext.mode === "plan_paused") {
			this.planModePaused = true;
			this.#planModeHasEntered = true;
			this.#updatePlanModeStatus();
		}
	}

	/**
	 * Enters plan mode when `plan.defaultOnStartup` applies to the current session
	 * (see {@link shouldEnterPlanModeOnStartup}). Called at launch and after `/new`.
	 * #enterPlanMode is idempotent and self-guards against an active plan/goal/vibe
	 * mode; plan.enabled is checked by shouldEnterPlanModeOnStartup.
	 */
	async #applyPlanModeDefault(): Promise<void> {
		if (shouldEnterPlanModeOnStartup(this.sessionManager, this.session.settings)) {
			await this.#enterPlanMode();
		}
	}

	async #enterPlanMode(options?: {
		planFilePath?: string;
		workflow?: "parallel" | "iterative";
		preserveRestoredModel?: boolean;
		previousModelState?: PlanPreModelState;
	}): Promise<void> {
		if (this.planModeEnabled) {
			return;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning(translate("overlays.interactive_mode.exit_goal_first"));
			return;
		}
		if (this.vibeModeEnabled) {
			this.showWarning(translate("overlays.interactive_mode.exit_vibe_first"));
			return;
		}

		this.planModePaused = false;

		const planFilePath = options?.planFilePath ?? (await this.#getPlanFilePath());
		// The shared plan tool set admits only the guarded built-in writer.
		const {
			previous: previousPresentation,
			planTools: uniquePlanTools,
			shadowedWrite,
		} = planModeToolSet(this.session);
		if (shadowedWrite) {
			this.showWarning(translate("overlays.interactive_mode.plan_write_extension"));
		}
		this.#planModePreviousToolPresentation = previousPresentation;
		this.planModePlanFilePath = planFilePath;
		this.planModeEnabled = true;
		// Suppress cache-miss marker on the next turn: plan mode changes the system
		// prompt, which predictably invalidates the cache.
		this.lastAssistantUsage = undefined;

		// Plan mode state must land before the tool partition: the session
		// presents `propose` as a top-level tool while plan mode is on and `bash`
		// does not carry it as a command.
		const previousPlanModeState = this.session.getPlanModeState();
		this.session.setPlanModeState({
			enabled: true,
			planFilePath,
			workflow: options?.workflow ?? "parallel",
			reentry: this.#planModeHasEntered,
		});
		try {
			await this.session.setActiveToolsByName(uniquePlanTools);
		} catch (error) {
			this.session.setPlanModeState(previousPlanModeState);
			this.planModeEnabled = false;
			throw error;
		}
		this.session.setPlanProposalHandler?.(title => this.session.preparePlanForReview(title));
		if (this.session.isStreaming) {
			await this.session.sendPlanModeContext({ deliverAs: "steer" });
		}
		this.#planModeHasEntered = true;
		if (options?.previousModelState) {
			this.#planModePreviousModelState = options.previousModelState;
		}
		// Resume already restored the active plan model; applying the role again
		// would overwrite any execution target restored from the journal.
		if (!options?.preserveRestoredModel) {
			await this.#applyPlanModeModel();
		}
		this.#updatePlanModeStatus();
		this.sessionManager.appendModeChange("plan", this.#planModeJournalData(planFilePath));
		this.showStatus(translate("overlays.interactive_mode.plan_enabled_file", { planFilePath: `${planFilePath}` }));
	}

	#planModeJournalData(planFilePath: string): Record<string, unknown> {
		const previous = this.#planModePreviousModelState;
		const identity =
			previous?.identity ?? (previous?.model ? formatModelStringWithRouting(previous.model) : undefined);
		return {
			planFilePath,
			...(identity
				? {
						prePlanModelIdentity: identity,
						...(previous?.thinkingLevel !== undefined ? { prePlanThinkingLevel: previous.thinkingLevel } : {}),
					}
				: {}),
		};
	}

	async #restorePlanPreviousModel(prev: PlanPreModelState): Promise<void> {
		if (!prev.model) return;
		const restore = resolvePlanModelRestore(this.session.model, prev as PlanPreviousModel, this.session.isStreaming);
		if (restore.kind === "thinking") {
			// Same model — only thinking level may differ. Avoid setModelTemporary()
			// which would reset provider-side sessions and break continuity.
			this.session.setThinkingLevel(restore.thinkingLevel);
		} else if (restore.deferred) {
			this.#pendingModelSwitch = {
				model: restore.model,
				thinkingLevel: restore.thinkingLevel,
			};
			this.#pendingPlanModelSwitch = false;
		} else {
			await this.session.setModelTemporary(restore.model, restore.thinkingLevel);
		}
	}

	/**
	 * Idempotent post-compaction model transition for the plan-approval compact
	 * path. The deferred pre-plan state is consumed on first application, so a
	 * second call (the before-flush hook vs. the short-circuit fallback) is a
	 * no-op. "failed" intentionally stays on the plan model — the context is
	 * intact and we dispatch best-effort.
	 */
	async #applyDeferredPlanModelTransition(
		outcome: CompactionOutcome | undefined,
		executionModel: ResolvedRoleModel | undefined,
	): Promise<void> {
		const deferredPrev = this.#planModePreviousModelState;
		if (deferredPrev === undefined || outcome === "failed") return;
		this.#planModePreviousModelState = undefined;
		if (executionModel) {
			await this.#applyPlanExecutionModel(executionModel);
		} else {
			await this.#restorePlanPreviousModel(deferredPrev);
		}
	}

	async #exitPlanMode(options?: {
		silent?: boolean;
		paused?: boolean;
		deferModelRestore?: boolean;
		interruptActiveTurn?: boolean;
	}): Promise<void> {
		if (!this.planModeEnabled) {
			return;
		}
		// A mid-turn exit must interrupt the currently streaming turn.
		// The plan-mode prompt instructs the model to keep planning until it
		// submits the plan with `propose`, so the live turn must be aborted inside
		// `runModeExitTeardown` to avoid restarting on the stale toolset.
		if (options?.interruptActiveTurn && this.session.isStreaming) {
			await this.session.runModeExitTeardown(async () => {
				await this.session.abort({ reason: USER_INTERRUPT_LABEL });
				await this.#tearDownPlanMode(options);
			});
			return;
		}
		await this.#tearDownPlanMode(options);
	}

	async #tearDownPlanMode(options?: {
		silent?: boolean;
		paused?: boolean;
		deferModelRestore?: boolean;
	}): Promise<void> {
		const planModeState = this.session.getPlanModeState();
		const planModeTools = this.session.getEnabledToolNames();
		const planModeMountedTools = this.session.getMountedToolCommandNames();
		const planModeModelState = this.session.model
			? {
					model: this.session.model,
					thinkingLevel: this.session.configuredThinkingLevel(),
				}
			: undefined;
		this.session.setPlanModeState(undefined);
		try {
			const previousPresentation = this.#planModePreviousToolPresentation;
			if (previousPresentation) {
				await this.session.restoreNonMCPToolPresentation(
					previousPresentation.enabled,
					previousPresentation.mounted,
					previousPresentation.registered,
				);
			}
			if (this.#planModePreviousModelState && !options?.deferModelRestore) {
				await this.#restorePlanPreviousModel(this.#planModePreviousModelState);
			}
			// If #applyPlanModeModel queued a deferred switch to the plan-role model
			// (because the session was streaming on entry), drop it now: we are
			// leaving plan mode, so flushing it on the next agent_end would land the
			// session on the plan-role model after the user has exited plan mode
			// (issue #816). This runs even when deferModelRestore is set
			// (compact-approval path): otherwise the stale plan switch survives and
			// flushPendingModelSwitch() later clobbers the restored/execution model.
			if (this.#planModePreviousModelState) this.#clearPendingPlanModelSwitch();
		} catch (error) {
			this.session.setPlanModeState(planModeState);
			if (
				planModeModelState &&
				(!routedModelsAreEqual(this.session.model, planModeModelState.model) ||
					this.session.configuredThinkingLevel() !== planModeModelState.thinkingLevel)
			) {
				try {
					await this.#restorePlanPreviousModel(planModeModelState);
				} catch (rollbackError) {
					logger.warn("Failed to restore plan model after plan exit failure", {
						error: String(rollbackError),
					});
				}
			}
			const enabledTools = this.session.getEnabledToolNames();
			const mountedTools = this.session.getMountedToolCommandNames();
			if (
				enabledTools.length !== planModeTools.length ||
				enabledTools.some((name, index) => name !== planModeTools[index]) ||
				mountedTools.length !== planModeMountedTools.length ||
				mountedTools.some((name, index) => name !== planModeMountedTools[index])
			) {
				try {
					await this.session.setActiveToolPresentation(planModeTools, planModeMountedTools);
				} catch (rollbackError) {
					logger.warn("Failed to restore plan tools after plan exit failure", {
						error: String(rollbackError),
					});
				}
			}
			throw error;
		}
		this.session.setPlanProposalHandler?.(null);
		this.planModeEnabled = false;
		// Suppress cache-miss marker on the next turn: plan exit changes the system
		// prompt, which predictably invalidates the cache.
		this.lastAssistantUsage = undefined;
		this.planModePaused = options?.paused ?? false;
		this.planModePlanFilePath = undefined;
		this.#planModePreviousToolPresentation = undefined;
		if (!options?.deferModelRestore || !this.#planModePreviousModelState?.model) {
			this.#planModePreviousModelState = undefined;
		}
		this.#updatePlanModeStatus();
		const paused = options?.paused ?? false;
		this.sessionManager.appendModeChange(paused ? "plan_paused" : "none");
		if (!options?.silent) {
			this.showStatus(
				paused
					? translate("overlays.interactive_mode.plan_paused")
					: translate("overlays.interactive_mode.plan_disabled"),
			);
		}
	}

	/**
	 * Warn that a plan session blocks entering goal/vibe mode, distinguishing an
	 * active session from a paused one. A paused session already restored the
	 * tools/model and cleared the `propose` handler, so "Exit plan mode
	 * first." reads as stale right after the user toggled plan mode off (#11692);
	 * point them at the second `/plan` toggle that fully exits instead.
	 */
	#warnPlanModeBlocks(): void {
		this.showWarning(
			this.planModePaused
				? translate("overlays.interactive_mode.plan_paused_exit")
				: translate("overlays.interactive_mode.exit_plan_first"),
		);
	}

	async #enterGoalMode(options: {
		objective?: string;
		tokenBudget?: number;
		resume?: boolean;
		silent?: boolean;
	}): Promise<void> {
		using _hold = this.#holdModeChanges();
		if (this.goalModeEnabled) {
			return;
		}
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return;
		}
		if (this.vibeModeEnabled) {
			this.showWarning(translate("overlays.interactive_mode.exit_vibe_before_goal"));
			return;
		}
		const enabledTools = this.session.getEnabledToolNames();
		const goalTools = [...new Set([...enabledTools, "goal"])];
		const ownedGoalTool = this.#goalToolAddedByMode;
		if (!enabledTools.includes("goal")) this.#goalToolAddedByMode = true;
		let state: GoalModeState | undefined;
		try {
			state = options.resume
				? await this.session.goalRuntime.resumeGoal()
				: await this.session.goalRuntime.createGoal({
						objective: options.objective ?? "",
						tokenBudget: options.tokenBudget,
					});
			await this.session.setActiveToolsByName(goalTools);
		} catch (error) {
			this.#goalToolAddedByMode = ownedGoalTool;
			// The runtime already journaled the goal; without its tool it must not
			// stay active, or every later entry is refused against a stuck goal.
			if (state) {
				const runtime = this.session.goalRuntime;
				await (options.resume ? runtime.pauseGoal() : runtime.dropGoal()).catch((rollbackError: unknown) =>
					logger.warn("Failed to roll back goal after tool activation failed", { error: String(rollbackError) }),
				);
			}
			throw error;
		}
		this.goalModePaused = false;
		this.session.setGoalModeState(state);
		this.goalModeEnabled = true;
		this.#resetGoalContinuationSuppression();
		this.#updateGoalModeStatus();
		if (this.session.isStreaming) {
			await this.session.sendGoalModeContext({ deliverAs: "steer" });
		}
		if (!options.silent) {
			this.showStatus(
				options.resume
					? translate("overlays.interactive_mode.goal_resumed")
					: translate("overlays.interactive_mode.goal_enabled"),
			);
		}
	}

	/** Undo only goal mode's own tool change; tools registered or enabled after entry stay live. */
	async #removeGoalToolPreservingRoster(): Promise<void> {
		if (!this.#goalToolAddedByMode) return;
		const liveTools = this.session.getEnabledToolNames();
		if (liveTools.includes("goal")) {
			await this.session.setActiveToolsByName(liveTools.filter(name => name !== "goal"));
		}
	}

	async #exitGoalMode(options?: {
		silent?: boolean;
		paused?: boolean;
		reason?: "completed" | "paused" | "dropped";
	}): Promise<void> {
		using _hold = this.#holdModeChanges();
		// Not gated on goalModeEnabled: a pause's goal_updated clears that flag
		// before this runs, which used to leave the goal tool active.
		await this.#removeGoalToolPreservingRoster();
		const currentState = this.session.getGoalModeState();
		if (options?.reason === "completed") {
			this.session.setGoalModeState(undefined);
			this.sessionManager.appendModeChange("none");
			this.sessionManager.appendCustomEntry("goal-completed", {
				objective: currentState?.goal?.objective,
				tokensUsed: currentState?.goal?.tokensUsed,
				tokenBudget: currentState?.goal?.tokenBudget,
				timeUsedSeconds: currentState?.goal?.timeUsedSeconds,
			});
		}
		this.goalModeEnabled = false;
		this.goalModePaused = options?.paused ?? false;
		this.#goalToolAddedByMode = false;
		this.#pendingGoalContinuationTurns = 0;
		this.#previousGoalContinuationActivity = undefined;
		this.#goalSuppressNextContinuation = false;
		this.#cancelGoalContinuation();
		this.syncIdleMaintenanceView();
		this.#updateGoalModeStatus();
		if (!options?.silent) {
			if (options?.reason === "completed") {
				this.showStatus(translate("overlays.interactive_mode.goal_completed"));
			} else if (options?.reason === "dropped") {
				this.showStatus(translate("overlays.interactive_mode.goal_dropped"));
			} else if (options?.paused) {
				this.showStatus(translate("overlays.interactive_mode.goal_paused"));
			} else {
				this.showStatus(translate("overlays.interactive_mode.goal_disabled"));
			}
		}
	}

	async #readPlanFile(planFilePath: string): Promise<string | null> {
		const resolvedPath = this.#resolvePlanFilePath(planFilePath);
		try {
			return await Bun.file(resolvedPath).text();
		} catch (error) {
			if (isEnoent(error)) {
				return null;
			}
			throw error;
		}
	}

	async #hasPlanModeDraftContent(planFilePath: string): Promise<boolean> {
		const candidates = new Set<string>([planFilePath, ...(await this.#listLocalPlanFiles())]);
		for (const candidate of candidates) {
			const content = await this.#readPlanFile(candidate);
			if (content !== null && content.trim().length > 0) return true;
		}
		return false;
	}

	/** `local://` URLs of plan files in the session-local root, newest first.
	 *  A fallback for `resolveApprovedPlan` when the agent dropped `extra.title`,
	 *  so the plan it wrote is still found by scanning recent `*-plan.md` files. */
	async #listLocalPlanFiles(): Promise<string[]> {
		const localRoot = this.#resolvePlanFilePath("local://");
		try {
			const entries = await fs.readdir(localRoot, { withFileTypes: true });
			const plans = await Promise.all(
				entries
					.filter(entry => entry.isFile() && /plan\.md$/i.test(entry.name))
					.map(async name => {
						const stat = await fs.stat(path.join(localRoot, name.name)).catch(() => null);
						return { url: `local://${name.name}`, mtime: stat?.mtimeMs ?? 0 };
					}),
			);
			return plans.sort((a, b) => b.mtime - a.mtime).map(plan => plan.url);
		} catch {
			return [];
		}
	}

	/**
	 * Show the plan review; resolves with the picked choice id (an approval choice's,
	 * or `dialogOptions.refine.id`), or undefined when cancelled. Save runs
	 * `dialogOptions.onSave` and leaves the review open.
	 */
	showPlanReview(
		planContent: string,
		title: string,
		options: readonly PlanReviewOverlayChoice[],
		dialogOptions?: {
			helpText?: string;
			/** Refine, offered while the plan has feedback. */
			refine?: { id: string; label: string };
			/** Save with the overlay's current plan text; the review stays open. */
			onSave?: (content: string) => void;
			onExternalEditor?: () => void;
			onPlanEdited?: (content: string) => void;
			onFeedbackChange?: (feedback: string) => void;
			annotationState?: PlanReviewAnnotationState;
			onAnnotationStateChange?: (state: PlanReviewAnnotationState) => void;
			initialIndex?: number;
			/** Called once, with the settled choice, when the review overlay is hidden. */
			onClose?: (choice: string | undefined) => void;
		},
		extra?: { slider?: HookSelectorSlider },
	): Promise<string | undefined> {
		this.#hidePlanReview();
		const pending = this.#pendingPlanReview;
		const owner = pending ?? {};
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let settled = false;
		let picked: string | undefined;
		const finish = (choice: string | undefined): void => {
			if (settled) return;
			settled = true;
			picked = choice;
			if (this.#planReviewOwner === owner) {
				this.#planReviewCancel = undefined;
				this.#planReviewPick = undefined;
			}
			if (pending && this.#pendingPlanReview === pending) this.#pendingPlanReview = undefined;
			resolve(choice);
		};
		this.#planReviewOwner = owner;
		this.#planReviewCancel = () => finish(undefined);
		this.#planReviewPick = choice => overlay.selectOption(choice);
		const onClose = dialogOptions?.onClose;
		this.#planReviewOnHide = onClose ? () => onClose(picked) : undefined;
		const overlay = new PlanReviewOverlay(
			planContent,
			{
				promptTitle: title,
				options,
				refine: dialogOptions?.refine,
				helpText: dialogOptions?.helpText,
				initialIndex: dialogOptions?.initialIndex,
				slider: extra?.slider,
				externalEditorLabel: appKey(this.keybindings, "app.editor.external") || undefined,
				annotationState: dialogOptions?.annotationState,
			},
			{
				onPick: choice => finish(choice),
				onCancel: () => finish(undefined),
				onSave: dialogOptions?.onSave,
				onCopyPlan: content => void this.#copyPlanToClipboard(content),
				onExternalEditor: dialogOptions?.onExternalEditor,
				onAnnotationExternalEditor: (draft, commit) => void this.#openPlanAnnotationInExternalEditor(draft, commit),
				onPlanEdited: dialogOptions?.onPlanEdited,
				onFeedbackChange: dialogOptions?.onFeedbackChange,
				onAnnotationStateChange: dialogOptions?.onAnnotationStateChange,
			},
		);
		this.#planReviewOverlay = overlay;
		this.#planReviewOverlayHandle = this.ui.showOverlay(overlay, {
			anchor: "bottom-center",
			width: "100%",
			maxHeight: "100%",
			margin: 0,
			fullscreen: true,
		});
		this.#closePlanDialog = trackMountedDialog({
			family: "plan_review",
			kind: "plan_review",
			title,
			schema: { options: options.map(option => option.id) },
			canSettle: () => overlay.canDecide,
			answer: value => {
				if (typeof value !== "string" || !options.some(option => option.id === value)) return false;
				finish(value);
				this.#hidePlanReview();
				return true;
			},
			cancel: () => {
				finish(undefined);
				this.#hidePlanReview();
			},
		});
		this.ui.setFocus(overlay);
		this.ui.requestRender();
		return promise;
	}

	#hidePlanReview(owner?: object): void {
		if (owner !== undefined && this.#planReviewOwner !== owner) return;
		this.#closePlanDialog?.();
		this.#closePlanDialog = undefined;
		this.#planReviewCancel?.();
		const onHide = this.#planReviewOnHide;
		this.#planReviewCancel = undefined;
		this.#planReviewPick = undefined;
		this.#planReviewOnHide = undefined;
		this.#planReviewOverlayHandle?.hide();
		this.#planReviewOverlayHandle = undefined;
		this.#planReviewOverlay = undefined;
		this.#planReviewOwner = undefined;
		onHide?.();
	}

	/** The open plan review awaiting an answer, as `plan_review_requested` reported it: backs `ctx.getPendingPlanReview`. */
	getPendingPlanReview(): PlanReviewRequestedEvent | undefined {
		const request = this.#pendingPlanReview?.request;
		return request ? structuredClone(request) : undefined;
	}

	/**
	 * Answers the open plan review as if the operator picked `choice`: backs `ctx.resolvePlanReview`.
	 * Refine feedback is sent verbatim; it only has to be non-blank. `input.role` moves an
	 * approval's execution-tier selection before the pick; it is refused when it names no tier
	 * or accompanies a non-approval choice. `save` writes the plan to its default file name and
	 * leaves the review open. An open annotation editor or chooser blocks these answers.
	 */
	resolvePlanReview(
		reviewId: string,
		choice: PlanReviewChoice,
		input?: { feedback?: string; role?: string },
	): boolean {
		const pending = this.#pendingPlanReview;
		const pick = this.#planReviewPick;
		if (!pending || pending.request.reviewId !== reviewId || !pick || !this.#planReviewOverlay?.canDecide) {
			return false;
		}
		const option = pending.request.options.find(item => item.id === choice);
		if (!option) return false;
		const feedback = input?.feedback;
		if (choice === "refine" && !feedback?.trim()) return false;
		if (input?.role !== undefined) {
			// The tier decides availability (keep-context is measured against its window).
			const approves = choice === "execute" || choice === "compact" || choice === "keep";
			if (!approves || !pending.selectTier?.(input.role, choice)) return false;
		} else if (option.disabled) {
			return false;
		}
		if (choice === "save") {
			pending.save();
			return true;
		}
		pending.remote = { choice, feedback };
		if (pick(choice)) return true;
		pending.remote = undefined;
		return false;
	}

	/**
	 * The keep-context approval as the review reports it and the overlay shows it, measured against
	 * `executionModel`'s context window (the session's when it has none): disabled past
	 * {@link PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT}.
	 */
	#planKeepContextChoice(executionModel: Model | undefined): {
		option: PlanReviewOption;
		choice: PlanReviewOverlayChoice;
	} {
		const contextWindow = executionModel?.contextWindow;
		const usage =
			typeof contextWindow === "number"
				? this.session.getContextUsage({ contextWindow })
				: this.session.getContextUsage();
		// The context carried over (`~378k / 1m`), when known.
		const meta = usage
			? `~${formatContextTokenCount(usage.tokens)} / ${formatContextTokenCount(usage.contextWindow)}`
			: undefined;
		const disabled = usage !== undefined && usage.percent > PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT;
		return {
			option: {
				id: "keep",
				label: meta
					? translate("overlays.interactive_mode.approve_keep_usage", { keepContextUsage: meta })
					: translate("overlays.interactive_mode.approve_keep"),
				disabled,
			},
			choice: {
				id: "keep",
				label: translate("overlays.interactive_mode.approve_keep"),
				meta,
				disabled: disabled
					? translate("overlays.interactive_mode.context_over_threshold", {
							PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT: String(PLAN_KEEP_CONTEXT_DISABLE_THRESHOLD_PERCENT),
						})
					: undefined,
			},
		};
	}

	/** Apply the `tui.vimMode` settings to the composer and route its clipboard registers. */
	#applyVimMode(editor: CustomEditor): void {
		editor.vimStartMode = cfgTuiVimStartMode.get(settings);
		// Only the composer has a slash-command menu for `:` to open.
		editor.vimSlashCommands = true;
		const vim = cfgTuiVimMode.get(settings);
		editor.setVimMode(vim);
		setMenuSearchVimMode(vim);
		this.#wireVimClipboard(editor);
		// Recolor the prompt border on every mode switch: in a modal editor the mode has to be
		// visible at a glance, and the border is where bash/python mode already signal themselves.
		editor.onVimModeChange = () => this.#syncVimStatus(editor);
		// Normal-mode `/` and `?` open the configured prompt-history search.
		editor.onHistorySearch = () => this.showHistorySearch();
	}

	/**
	 * Clipboard routing: a yank reaches the system clipboard when it names `"+`/`"*`, or always under
	 * `tui.vimYankToClipboard`; `"+p`/`"*p` read it back.
	 */
	#wireVimClipboard(editor: Editor): void {
		editor.onYank = (text, register) => {
			if (register === "+" || register === "*" || cfgTuiVimYankToClipboard.get(settings)) {
				void this.#copyYankToClipboard(text);
			}
		};
		editor.readClipboard = readTextFromClipboard;
		editor.requestRender = () => this.ui.requestRender();
	}

	configureDialogEditor(editor: Editor): void {
		this.#wireVimClipboard(editor);
		editor.vimStartMode = cfgTuiVimStartMode.get(settings);
		// Dialogs have no status line of their own; the cursor shape is what shows the mode. Only the
		// editor holding the keys sets it (an editor built for a form the keys are not in must not);
		// gaining focus re-announces the mode, so the shape follows focus.
		editor.onVimModeChange = mode => {
			if (editor.focused) this.ui.terminal.setCursorShape?.(mode === "insert" ? "bar" : "block");
		};
	}

	/**
	 * Re-apply `tui.vimMode` to the live editor. `setVimMode` is idempotent and always lands in
	 * Insert, so toggling the setting mid-session can never strand the editor in a mode where
	 * ordinary typing does nothing.
	 */
	#applyVimModeSetting(): void {
		this.#applyVimMode(this.editor);
		this.#syncVimStatus(this.editor);
		this.ui.requestRender();
	}

	/**
	 * Push an editor's modal state into the three places that surface it: the prompt border, the
	 * status-line `vim` segment, and the hardware cursor shape. Called on every mode/pending change,
	 * so it stays cheap — the terminal dedupes an unchanged DECSCUSR shape. Takes the editor rather
	 * than reading `this.editor`: `setEditorComponent` configures its replacement before swapping it in.
	 */
	#syncVimStatus(editor: CustomEditor): void {
		this.statusLine.setVimStatus(
			editor.vimEnabled
				? {
						mode: editor.vimMode,
						pending: cfgTuiVimShowCommand.get(settings) ? editor.vimPending : "",
						selectedLines: editor.vimSelectedLines,
						display: cfgTuiVimModeDisplay.get(settings),
					}
				: undefined,
		);
		// Insert gets the bar every non-modal editor uses; Normal/Visual rest *on* a grapheme, which
		// is a block. Sent unconditionally: the software cursor carries the same distinction itself
		// (Editor#cursorCell), and when the hardware cursor is hidden this only reshapes something
		// invisible. ProcessTerminal dedupes, so an unchanged shape costs nothing per frame.
		this.ui.terminal.setCursorShape?.(
			editor.vimEnabled && editor.vimMode !== "insert" ? "block" : editor.vimEnabled ? "bar" : "default",
		);
		this.updateEditorBorderColor();
	}

	/** Bumped by every pin-state write so a slower pins-file read can't overwrite a newer update. */
	#pinStateGeneration = 0;

	/** Reload the pinned set from disk: at startup and on session switch, picking up other instances' pins. */
	async #syncSessionPinned(): Promise<void> {
		const generation = ++this.#pinStateGeneration;
		const pinnedIds = await loadPinnedSessionIds();
		if (generation !== this.#pinStateGeneration) return;
		this.statusLine.setPinnedSessionIds(pinnedIds);
		this.ui.requestRender();
	}

	applySessionPin(sessionId: string, pinned: boolean): void {
		this.#pinStateGeneration++;
		this.statusLine.setSessionPinned(sessionId, pinned);
		this.ui.requestRender();
	}

	async #copyYankToClipboard(content: string): Promise<void> {
		try {
			await copyToClipboard(content);
		} catch (error) {
			// Best-effort: the yank already landed in the internal register, so `p` still puts it
			// back. A per-yank warning would spam headless/SSH sessions on every `yy`.
			logger.debug("Vim yank clipboard copy failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async #copyPlanToClipboard(content: string): Promise<void> {
		try {
			await copyToClipboard(content);
			this.showStatus(translate("overlays.interactive_mode.plan_copied"));
		} catch (error) {
			this.showWarning(
				translate("overlays.interactive_mode.plan_copy_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	async #promptPlanSavePath(planContent: string, title: string): Promise<string | undefined> {
		let suggestedPath = planSaveFileName(title);
		let overlay: PlanSaveOverlay | undefined;
		const excerpt = planSaveTitleExcerpt(planContent);
		if (excerpt) {
			void this.session
				.generateTitle(
					excerpt,
					renderPromptAsset(
						"system/plan-filename.md",
						planFilenamePrompt,
						{},
						{ cwd: this.sessionManager.getCwd() },
					),
				)
				.then(generatedTitle => {
					if (!generatedTitle) return;
					suggestedPath = planSaveFileName(generatedTitle);
					overlay?.setSuggestedPath(suggestedPath);
					this.ui.requestRender();
				})
				.catch(error => {
					logger.debug("plan-save: filename generation failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				});
		}
		try {
			const result = await this.showHookCustom<PlanSaveOverlayResult | undefined>(
				(_tui, _theme, _keybindings, done) => {
					overlay = new PlanSaveOverlay(suggestedPath, done);
					return overlay;
				},
				{ overlay: true },
			);
			return result?.path;
		} finally {
			overlay = undefined;
		}
	}

	/**
	 * The plan review's Save: write `planContent` to `presetPath`, or to a path the
	 * operator picks (prefilled), and report it. The review stays open: its focus
	 * comes back after the path prompt.
	 */
	async #savePlan(planContent: string, title: string, presetPath?: string): Promise<void> {
		let selectedPath = presetPath;
		if (selectedPath === undefined) {
			try {
				selectedPath = await this.#promptPlanSavePath(planContent, title);
			} finally {
				if (this.#planReviewOverlay) this.ui.setFocus(this.#planReviewOverlay);
				this.ui.requestRender();
			}
		}
		if (!selectedPath) return;

		let destination: string;
		try {
			destination = resolveToCwd(selectedPath, this.sessionManager.getCwd());
		} catch (error) {
			this.showError(
				translate("overlays.interactive_mode.plan_path_invalid", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return;
		}
		try {
			await Bun.write(destination, planContent);
		} catch (error) {
			this.showError(
				translate("overlays.interactive_mode.plan_save_path_failed", {
					destination: `${shortenPath(destination)}`,
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return;
		}
		this.showStatus(
			translate("overlays.interactive_mode.plan_saved", { destination: `${shortenPath(destination)}` }),
		);
	}

	async #openPlanInExternalEditor(planFilePath: string): Promise<void> {
		const env = this.session.environment.snapshot();
		const editorCmd = getEditorCommand(env);
		if (!editorCmd) {
			this.showWarning(t("interactive.editor.unconfigured"));
			return;
		}

		const resolvedPath = this.#resolvePlanFilePath(planFilePath);
		let currentText: string;
		try {
			currentText = await Bun.file(resolvedPath).text();
		} catch (error) {
			if (isEnoent(error)) {
				this.showError(translate("overlays.interactive_mode.plan_not_found", { planFilePath: `${planFilePath}` }));
				return;
			}
			this.showWarning(
				translate("overlays.interactive_mode.external_editor_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return;
		}

		try {
			this.ui.stop();
			const result = await openInEditor(editorCmd, currentText, {
				extension: path.extname(resolvedPath) || ".md",
				trimTrailingNewline: false,
				env,
			});
			if (result !== null) {
				await Bun.write(resolvedPath, result);
				this.#planReviewOverlay?.setPlanContent(result);
				this.showStatus(translate("overlays.interactive_mode.plan_editor_updated"));
			}
		} catch (error) {
			this.showWarning(
				translate("overlays.interactive_mode.external_editor_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		} finally {
			this.ui.start();
			this.ui.requestRender(true);
		}
	}

	async #openPlanAnnotationInExternalEditor(draft: string, commit: (text: string | null) => void): Promise<void> {
		const env = this.session.environment.snapshot();
		const editorCmd = getEditorCommand(env);
		if (!editorCmd) {
			this.showWarning(t("interactive.editor.unconfigured"));
			return;
		}

		try {
			this.ui.stop();
			const result = await openInEditor(editorCmd, draft, { extension: ".md", env });
			if (result !== null) {
				commit(result);
			}
		} catch (error) {
			this.showWarning(
				translate("overlays.interactive_mode.external_editor_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		} finally {
			this.ui.start();
			this.ui.requestRender(true);
		}
	}

	async #applyPlanExecutionModel(entry: ResolvedRoleModel | undefined): Promise<void> {
		if (!entry) return;
		try {
			await this.session.applyRoleModel(entry);
			this.statusLine.invalidate();
			this.updateEditorBorderColor();
			this.showStatus(
				translate("overlays.interactive_mode.continuing_model", {
					role: `${entry.role}`,
					value: `${entry.model.name || entry.model.id}`,
				}),
			);
		} catch (error) {
			this.showWarning(
				translate("overlays.interactive_mode.model_switch_failed", {
					role: `${entry.role}`,
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	#resolveLocalRoot(): string {
		return path.resolve(
			resolveLocalRoot({
				getArtifactsDir: () => this.sessionManager.getArtifactsDir(),
				getSessionId: () => this.sessionManager.getSessionId(),
			}),
		);
	}

	async #approvePlan(
		planContent: string,
		options: {
			planFilePath: string;
			title: string;
			preserveContext?: boolean;
			compactBeforeExecute?: boolean;
			executionModel?: ResolvedRoleModel;
			reviewOwner: object;
		},
	): Promise<boolean> {
		const previousPresentation = this.#planModePreviousToolPresentation ?? {
			enabled: this.session.getEnabledToolNames().filter(name => !isMCPToolName(name)),
			mounted: this.session.getMountedToolCommandNames().filter(name => !isMCPToolName(name)),
			registered: this.session.getAllToolNames(),
		};

		// Mark the pending abort caused by the plan-mode → compaction transition as
		// silent BEFORE #exitPlanMode raises it. The `finally` below clears the
		// flag on every terminal compaction outcome (ok / cancelled / failed /
		// throw) so a leaked flag cannot silence a later unrelated abort.
		// Branchless mark+clear when !compactBeforeExecute: mark is gated; clear
		// is unconditional and idempotent.
		if (options.compactBeforeExecute) {
			this.session.markPlanInternalAbortPending();
		}
		let compactOutcome: CompactionOutcome | undefined;
		try {
			await this.#exitPlanMode({
				silent: true,
				paused: false,
				deferModelRestore: options.compactBeforeExecute === true,
			});

			if (!options.preserveContext) {
				const oldLocalRoot = this.#resolveLocalRoot();
				await this.handleClearCommand();
				const newLocalRoot = this.#resolveLocalRoot();
				await copyLocalArtifacts(oldLocalRoot, newLocalRoot);
				const newLocalPath = this.#resolvePlanFilePath(options.planFilePath);
				await fs.mkdir(path.dirname(newLocalPath), { recursive: true });
				await fs.writeFile(newLocalPath, planContent);
			} else if (options.compactBeforeExecute) {
				// Distill the plan-mode transcript before the execution turn is queued so
				// the plan-approved synthetic prompt lands as a fresh cache anchor.
				// Outcome is consumed after tool-restoration and plan-reference-path
				// bookkeeping below; `markPlanReferenceSent` is intentionally deferred
				// past the cancel guard — see the comment at the cancel branch.
				// Cancellation skips the synthetic-prompt dispatch (operator's explicit
				// abort is honored); failure proceeds best-effort — approval intent stands.
				const compactionPrompt = renderPromptAsset(
					"system/plan-mode-compact-instructions.md",
					planModeCompactInstructionsPrompt,
					{
						planFilePath: options.planFilePath,
					},
					{ cwd: this.sessionManager.getCwd() },
				);
				// Pin the plan reference path BEFORE compaction so any user messages
				// queued during the compaction await (which `handleCompactCommand`
				// flushes via `flushCompactionQueue` before returning) see the
				// approved plan in `#buildPlanReferenceMessage`. Reassignment after
				// the try/finally is idempotent and kept for the !compactBeforeExecute
				// branch.
				this.session.setPlanReferencePath(options.planFilePath);
				// Ride the plan-mode distillation prompt through as `internalGuidance`
				// so it reaches native summarization without leaking into the public
				// `customInstructions` channel on `session_before_compact` — extensions
				// there treat that field as user focus and would query-bias the
				// summary toward the plan boilerplate (issue #4359). The model the
				// transition below restores reads the summary.
				const readerModel =
					options.executionModel?.model ?? this.#planModePreviousModelState?.model ?? this.session.model;
				compactOutcome = await this.handleCompactCommand(
					undefined,
					undefined,
					outcome => this.#applyDeferredPlanModelTransition(outcome, options.executionModel),
					{ internalGuidance: compactionPrompt, readerModel },
				);
			}
		} finally {
			// Unconditional clear. Idempotent: a no-op when the flag was never set
			// (i.e., the !compactBeforeExecute branch), and a no-op when the flag
			// was already consumed by AgentSession.#handleAgentEvent's aborted
			// message_end stamping. Guarantees the flag is dead at every exit.
			this.session.clearPlanInternalAbortPending();
		}

		// Restore the execution tool set, but force-enable `read` so the durable
		// local:// plan remains available if the inline copy becomes unrecoverable.
		const executionTools = previousPresentation.enabled.includes("read")
			? previousPresentation.enabled
			: [...previousPresentation.enabled, "read"];
		await this.session.restoreNonMCPToolPresentation(
			executionTools,
			previousPresentation.mounted,
			previousPresentation.registered,
		);
		this.session.setPlanReferencePath(options.planFilePath);
		this.sessionManager.appendModeChange("none", { approvedPlanFilePath: options.planFilePath });
		try {
			const autosaved = await autosaveApprovedPlan({
				settings: this.session.settings,
				cwd: this.sessionManager.getCwd(),
				title: options.title,
				planContent,
			});
			if (autosaved) {
				const displayPath = truncateToWidth(replaceTabs(shortenPath(autosaved)), TRUNCATE_LENGTHS.CONTENT);
				this.showStatus(
					translate("overlays.interactive_mode.plan_saved_period", { displayPath: `${displayPath}` }),
				);
			}
		} catch (error) {
			const detail = truncateToWidth(
				shortenEmbeddedPaths(
					replaceTabs(error instanceof Error ? error.message : String(error))
						.replace(/[\r\n]+/g, " ")
						.trim(),
				),
				TRUNCATE_LENGTHS.CONTENT,
			);
			this.showWarning(translate("overlays.interactive_mode.plan_autosave_failed", { detail: `${detail}` }));
		}

		// Resolve the deferred plan-approval model transition. On the compact path
		// the before-flush hook passed to handleCompactCommand already ran this (so
		// any input queued during compaction executed on the post-compaction
		// model); the re-run here is idempotent and covers the short-circuit where
		// compaction never executed. It runs for "cancelled" too — the operator
		// aborted only the compaction, not the approval — so the next turn no longer
		// lands on the plan model. "failed" stays on the plan model (context
		// intact) and dispatches best-effort.
		if (options.compactBeforeExecute) {
			await this.#applyDeferredPlanModelTransition(compactOutcome, options.executionModel);
		} else {
			await this.#applyPlanExecutionModel(options.executionModel);
		}

		if (compactOutcome === "cancelled") {
			// Explicit abort: honor it. `executeCompaction` already surfaced
			// `showError("Compaction cancelled")`; we add the deferred-dispatch
			// warning and exit without dispatching the synthetic plan-approved
			// prompt. `markPlanReferenceSent` stays unset so
			// `AgentSession.#buildPlanReferenceMessage` injects the plan reference
			// on the operator's next `prompt()` call.
			this.showWarning(translate("overlays.interactive_mode.plan_compaction_cancelled"));
			return false;
		}

		// Approved plans land in a fresh (or compacted) session whose first user-visible
		// turn is the synthetic plan-approved prompt — that path bypasses the
		// input-controller's title generation. Seed an auto-name from the plan title
		// so the session is not left unnamed, unless automatic titling is disabled
		// (`--no-title` / PI_NO_TITLE). `setSessionName("auto")` is a no-op when the
		// user has already chosen a name (preserveContext paths).
		const seededName = humanizePlanTitle(options.title);
		if (!$env.PI_NO_TITLE && seededName && !this.sessionManager.getSessionName()) {
			await this.sessionManager.setSessionName(seededName, "auto");
		}

		// markPlanReferenceSent fires only on the dispatch path so the synthetic
		// plan-approved prompt is the source of the reference injection.
		this.session.markPlanReferenceSent();
		const planModePrompt = renderPromptAsset(
			"system/plan-mode-approved.md",
			planModeApprovedPrompt,
			{
				planFilePath: options.planFilePath,
				planContent,
				contextPreserved: options.preserveContext === true,
			},
			{ cwd: this.sessionManager.getCwd() },
		);
		// Close the review overlay only now — after the async title write and plan
		// prompt are prepared, immediately before the execution turn is queued. The
		// synthetic prompt below blocks in `session.prompt` for the whole run, so
		// hiding here (rather than after #approvePlan returns) keeps the operator off
		// the stale plan-review screen (issue #5688) while #5319's stale-buffer guard
		// stays intact. Deferring the hide past the awaited `setSessionName` also
		// prevents restored editor focus from letting operator keystrokes submit a
		// normal turn ahead of the approved execution turn (PR #5689 review).
		// The ownership-bound hide is idempotent, so the caller's trailing
		// `closePlanReview()` — and a stale continuation after a replacement review
		// opened — stay safe no-ops.
		this.#hidePlanReview(options.reviewOwner);
		this.ui.requestRender();
		// A user turn queued during compaction was already fired by
		// `flushCompactionQueue` before we returned from `handleCompactCommand`; the
		// old abort-then-prompt path would have discarded that operator turn AND
		// still surfaced `AgentBusyError` when the queued turn kicked off in the
		// synchronous gap. Preserve the in-flight work and queue the hidden
		// execution directive behind it as a synthetic follow-up. If `isStreaming`
		// flips true between the check and dispatch (the same fire-and-forget race
		// noted below), catch `AgentBusyError` and fall back to the same queue.
		if (this.session.isStreaming) {
			await this.session.followUp(planModePrompt, undefined, {
				synthetic: true,
			});
		} else {
			try {
				await this.session.prompt(planModePrompt, { synthetic: true });
			} catch (error) {
				if (!(error instanceof AgentBusyError)) throw error;
				await this.session.followUp(planModePrompt, undefined, {
					synthetic: true,
				});
			}
		}
		return true;
	}
	async #abortPlanApprovalTurnSilently(): Promise<void> {
		this.session.markPlanInternalAbortPending();
		try {
			await this.session.abort();
		} finally {
			this.session.clearPlanInternalAbortPending();
		}
	}

	/**
	 * Paused plan → off. Tools, model, and plan state were already restored by the
	 * prior #exitPlanMode({ paused: true }); only the paused flag, the reentry
	 * marker, and the session mode entry remain. The draft file is kept.
	 */
	#disablePausedPlanMode(): void {
		this.planModePaused = false;
		this.#planModeHasEntered = false;
		this.#updatePlanModeStatus();
		this.sessionManager.appendModeChange("none");
		this.showStatus(translate("overlays.interactive_mode.plan_disabled"));
	}

	async handlePlanModeCommand(
		initialPrompt?: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning(translate("overlays.interactive_mode.exit_goal_first_2"));
			return false;
		}
		if (this.vibeModeEnabled) {
			this.showWarning(translate("overlays.interactive_mode.exit_vibe_first_2"));
			return false;
		}
		if (this.planModeEnabled) {
			const planFilePath = this.planModePlanFilePath ?? (await this.#getPlanFilePath());
			if (await this.#hasPlanModeDraftContent(planFilePath)) {
				const confirmed = await this.showHookConfirm(
					translate("overlays.interactive_mode.exit_plan_confirm"),
					translate("overlays.interactive_mode.exit_plan_description"),
				);
				if (!confirmed) return false;
			}
			// An open review must not outlive the plan mode it approves: a later pick
			// would autosave and dispatch the plan while plan mode is paused.
			this.#hidePlanReview();
			await this.#exitPlanMode({ paused: true, interruptActiveTurn: true });
			return false;
		}
		if (this.planModePaused && !initialPrompt) {
			// No-arg third toggle. Prompted /plan invocations fall through to
			// #enterPlanMode below so the supplied prompt is still submitted as the
			// first plan-mode turn.
			this.#disablePausedPlanMode();
			return false;
		}
		if (!cfgPlanEnabled.get(this.session.settings)) {
			this.showWarning(translate("overlays.interactive_mode.plan_enable_settings"));
			return false;
		}
		await this.#enterPlanMode();
		if (!initialPrompt) return false;
		if (isKnownSkillCommand(this, initialPrompt)) {
			await invokeSkillCommandFromText(this, initialPrompt, "steer", {
				images: input?.images,
				propagateErrors: true,
			});
			return true;
		}
		if (this.session.isStreaming) {
			const images = input?.images?.length ? input.images : undefined;
			await this.withLocalSubmission(
				initialPrompt,
				() =>
					this.session.prompt(initialPrompt, {
						streamingBehavior: "steer",
						images,
					}),
				{ imageCount: images?.length ?? 0 },
			);
			return true;
		}
		if (this.onInputCallback) {
			this.onInputCallback(this.startPendingSubmission({ text: initialPrompt, ...input }, { preserveDraft: true }));
			return true;
		}
		return false;
	}

	/**
	 * `/vibe` toggle. Entering installs the ephemeral vibe tools, strips the
	 * active toolset down to `read`, optional parent-owned `todo`, plus those
	 * tools, and injects the director context. Exiting unregisters them, restores
	 * the previous toolset, and kills every worker session so workers cannot
	 * outlive the mode that directs them.
	 */
	async handleVibeModeCommand(
		initialPrompt?: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		if (this.vibeModeEnabled) {
			await this.#exitVibeMode();
			return false;
		}
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return false;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning(translate("overlays.interactive_mode.exit_goal_first_2"));
			return false;
		}
		await this.#enterVibeMode();
		if (!initialPrompt) return false;
		if (isKnownSkillCommand(this, initialPrompt)) {
			// Append synchronously: the skill file read below yields before the
			// turn reserves, so a concurrent plain prompt must see this claim
			// before it can take the idle waiter — and a later skill must queue
			// behind this one rather than overwrite a shared slot.
			const prev = this.#vibeSkillTail;
			this.#vibeSkillInFlight++;
			const mine = (async () => {
				try {
					await prev;
					await this.#waitForInFlightSubmission(true);
					await invokeSkillCommandFromText(this, initialPrompt, "steer", {
						images: input?.images,
						propagateErrors: true,
					});
				} finally {
					this.#vibeSkillInFlight--;
				}
			})();
			// Never reject: a failed skill must not break the chain for later ones.
			this.#vibeSkillTail = mine.catch(() => {});
			await mine;
			return true;
		}
		if (this.session.isStreaming) {
			// Same ordering covenant as below: a skill prompt may be reserving
			// ahead of us even though the session looks continuously busy.
			await this.#waitForInFlightSubmission();
			const images = input?.images?.length ? input.images : undefined;
			await this.withLocalSubmission(
				initialPrompt,
				() =>
					this.session.prompt(initialPrompt, {
						streamingBehavior: "steer",
						images,
					}),
				{ imageCount: images?.length ?? 0 },
			);
			return true;
		}
		const dispatchViaWaiter = (): boolean => {
			// A skill prompt reserving ahead of us owns the next turn: leave the
			// waiter armed until it reserves, so the main loop submits in order.
			if (this.#vibeSkillInFlight > 0) return false;
			const onInput = this.onInputCallback;
			if (!onInput) return false;
			onInput(this.startPendingSubmission({ text: initialPrompt, ...input }, { preserveDraft: true }));
			return true;
		};
		if (dispatchViaWaiter()) return true;
		// No input waiter: a concurrent dispatch may have just taken the one-shot
		// waiter — its submission exists but the main loop hasn't handed it to the
		// session yet. Steering now would overtake it and reverse prompt order, so
		// yield until it reserves its turn, then re-check for a fresh waiter.
		await this.#waitForInFlightSubmission();
		if (dispatchViaWaiter()) return true;
		// Still no waiter (the main loop is between turns): steer directly instead
		// of silently swallowing the prompt — the same fallback the normal submit
		// path uses when its waiter is gone.
		const images = input?.images?.length ? input.images : undefined;
		await this.withLocalSubmission(
			initialPrompt,
			() =>
				this.session.prompt(initialPrompt, {
					streamingBehavior: "steer",
					images,
				}),
			{ imageCount: images?.length ?? 0 },
		);
		return true;
	}

	/**
	 * Yield until prior dispatches reserve their turn (streaming, queued, or
	 * dropped) or a fresh waiter arms. Without this, a prompt dispatched right
	 * after a concurrent submit resolved the one-shot input waiter — or while a
	 * skill prompt is still reading its file — would reach
	 * {@link session.prompt} before the main loop submits the earlier input,
	 * reversing their order. No-op when nothing is in flight; bounded so a
	 * stalled loop degrades to immediate dispatch. `ignoreSkills` lets a skill
	 * dispatch wait for earlier plain submissions only: concurrent skills order
	 * themselves through the tail chain, and counting the live total here would
	 * stall an earlier skill behind a later one it must precede.
	 */
	async #waitForInFlightSubmission(ignoreSkills = false): Promise<void> {
		for (let index = 0; index < 200; index++) {
			const skillBlocked = !ignoreSkills && this.#vibeSkillInFlight > 0;
			const awaited = this.#pendingSubmittedInput;
			const pendingBlocked =
				awaited !== undefined &&
				!awaited.cancelled &&
				!this.session.isStreaming &&
				this.session.queuedMessageCount === 0 &&
				!this.onInputCallback;
			if (!skillBlocked && !pendingBlocked) return;
			await Bun.sleep(10);
		}
	}

	async #enterVibeMode(options?: { persistModeChange?: boolean; previousTools?: string[] }): Promise<void> {
		if (this.vibeModeEnabled) {
			return;
		}
		const inFlight = this.#vibeModeEntry;
		if (inFlight) {
			// A second /vibe (possibly with a prompt) submitted while activation
			// is still in flight must not dispatch on the stale toolset: wait for
			// the first entry, then return with vibe active. A failed entry
			// rejects here too, so the prompt is dropped instead of running
			// outside vibe mode.
			await inFlight;
			return;
		}
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return;
		}
		if (this.goalModeEnabled || this.goalModePaused) {
			this.showWarning(translate("overlays.interactive_mode.exit_goal_first_2"));
			return;
		}

		const vibeRegistry = VibeSessionRegistry.global();
		const ownerScope = vibeRegistry.ownerScope(this.#vibeParentSession());
		vibeRegistry.activateScope(ownerScope);
		// When a vibe session switches into another session that is also in vibe
		// mode, the teardown keeps the live active set, which is by then the reduced
		// vibe set, so re-snapshotting it here would make the snapshot useless. That
		// path passes the pre-vibe toolset recorded on the target's own mode_change
		// entry instead.
		const previousTools = options?.previousTools ?? this.session.getEnabledToolNames();
		const vibeBaseTools = ["read"];
		if (this.session.hasBuiltInTool("todo")) vibeBaseTools.push("todo");
		// The entry runs as a stored promise so a concurrent /vibe joins it
		// above instead of dispatching on the stale toolset. The first caller
		// awaits it below, so a failure is always observed (no unhandled
		// rejection) and propagates to every joiner, dropping their prompts.
		const entry = (async () => {
			await this.session.activateVibeTools(vibeBaseTools);
			this.#vibeModePreviousTools = previousTools;
			this.#vibeModeOwnerScope = ownerScope;
			this.vibeModeEnabled = true;
			// Suppress cache-miss marker on the next turn: vibe mode changes the
			// injected context, which predictably invalidates the cache.
			this.lastAssistantUsage = undefined;
			this.session.setVibeModeState({ enabled: true });
			if (this.session.isStreaming) {
				await this.session.sendVibeModeContext({ deliverAs: "steer" });
			}
			this.#updateVibeModeStatus();
			if (options?.persistModeChange !== false) this.sessionManager.appendModeChange("vibe", { previousTools });
			this.showStatus(translate("overlays.interactive_mode.vibe_enabled"));
		})();
		this.#vibeModeEntry = entry;
		try {
			await entry;
		} finally {
			if (this.#vibeModeEntry === entry) this.#vibeModeEntry = undefined;
		}
	}

	async #exitVibeMode(): Promise<void> {
		if (!this.vibeModeEnabled) {
			return;
		}
		// Tear down with the queued-message drain suppressed: aborting the active
		// turn would otherwise let a queued user steer/follow-up restart on the
		// still-live Vibe tools before this teardown removes them (issue #8326).
		let killed = 0;
		await this.session.runModeExitTeardown(async () => {
			if (this.session.isStreaming) {
				await this.session.abort();
			}
			killed = await VibeSessionRegistry.global().killAll(this.#vibeParentSession(), this.#vibeModeOwnerScope);
			await this.session.deactivateVibeTools(this.#vibeModePreviousTools ?? []);
			this.session.setVibeModeState(undefined);
		});
		this.vibeModeEnabled = false;
		this.#vibeModePreviousTools = undefined;
		this.#vibeModeOwnerScope = undefined;
		this.lastAssistantUsage = undefined;
		this.#updateVibeModeStatus();
		this.showStatus(
			killed > 0
				? translate("overlays.interactive_mode.vibe_disabled_workers", {
						killed: `${killed}`,
						plural: `${killed === 1 ? "" : "s"}`,
					})
				: translate("overlays.interactive_mode.vibe_disabled"),
		);
	}

	async #handleGoalBudgetCommand(rawBudget: string): Promise<void> {
		const state = this.session.getGoalModeState();
		if (!this.goalModeEnabled || !state?.enabled) {
			this.showWarning(translate("overlays.interactive_mode.no_active_goal"));
			return;
		}
		if (state.goal.status === "complete") {
			this.showStatus(translate("overlays.interactive_mode.goal_complete"));
			return;
		}
		const trimmed = rawBudget.trim().toLowerCase();
		let nextBudget: number | undefined;
		if (trimmed !== "off") {
			const parsed = Number.parseInt(trimmed, 10);
			if (!Number.isInteger(parsed) || parsed <= 0) {
				this.showError(translate("overlays.interactive_mode.goal_budget_invalid"));
				return;
			}
			nextBudget = parsed;
		}
		await this.session.goalRuntime.onBudgetMutated(nextBudget);
		this.#resetGoalContinuationSuppression();
		this.#scheduleGoalContinuation();
		this.showStatus(
			nextBudget === undefined
				? translate("overlays.interactive_mode.goal_budget_cleared")
				: translate("overlays.interactive_mode.goal_budget_set", { nextBudget: `${nextBudget}` }),
		);
	}

	async handleGoalModeCommand(
		rest?: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		if (this.planModeEnabled || this.planModePaused) {
			this.#warnPlanModeBlocks();
			return false;
		}
		if (this.vibeModeEnabled) {
			this.showWarning(translate("overlays.interactive_mode.exit_vibe_first_2"));
			return false;
		}
		if (!cfgGoalEnabled.get(this.session.settings)) {
			this.showWarning(translate("overlays.interactive_mode.goal_enable_settings"));
			return false;
		}
		const { sub, rest: subRest } = parseGoalSubcommand(rest ?? "");
		if (sub) return await this.#dispatchGoalSubcommand(sub, subRest, input);
		if (this.goalModeEnabled) {
			if (subRest) {
				this.showStatus(translate("overlays.interactive_mode.goal_already_active"));
				return false;
			}
			await this.#openGoalMenu("active");
			return false;
		}
		const pausedState = this.#getPausedGoalState();
		if (pausedState) {
			if (subRest) {
				this.showWarning(translate("overlays.interactive_mode.resume_or_drop_goal"));
				return false;
			}
			await this.#openGoalMenu("paused");
			return false;
		}
		if (subRest) return await this.#startGoalFromObjective(subRest, input);
		const objective = (
			await this.showHookEditor(translate("overlays.interactive_mode.goal_objective"), undefined, undefined, {
				promptStyle: true,
			})
		)?.trim();
		if (!objective) return false;
		return await this.#startGoalFromObjective(objective, input);
	}
	async handleGuidedGoalCommand(
		rest?: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		try {
			if (this.planModeEnabled || this.planModePaused) {
				this.#warnPlanModeBlocks();
				return false;
			}
			if (this.vibeModeEnabled) {
				this.showWarning(translate("overlays.interactive_mode.exit_vibe_first_2"));
				return false;
			}
			if (!cfgGoalEnabled.get(this.session.settings)) {
				this.showWarning(translate("overlays.interactive_mode.goal_enable_settings"));
				return false;
			}
			if (this.goalModeEnabled) {
				this.showStatus(translate("overlays.interactive_mode.goal_already_active"));
				return false;
			}
			if (this.#getPausedGoalState()) {
				this.showWarning(translate("overlays.interactive_mode.resume_or_drop_goal"));
				return false;
			}

			// Expose the goal tool for the interview so the agent can finish by
			// calling `goal create`. Remember that this mode added the tool: the
			// tool-driven create flips goalModeEnabled via `goal_updated`, and the
			// eventual goal exit drops only that tool from the live roster.
			const enabledTools = this.session.getEnabledToolNames();
			if (!enabledTools.includes("goal")) {
				this.#goalToolAddedByMode = true;
				await this.session.setActiveToolsByName([...enabledTools, "goal"]);
			}
			this.#guidedGoalInterviewActive = true;

			// The interview is a normal conversation: the kickoff rides in as a
			// hidden developer message, the agent asks its questions as regular
			// assistant turns, and the user answers in the ordinary editor. Queue
			// behind an in-flight run instead of aborting it.
			const kickoff = renderPromptAsset(
				"goals/guided-goal-interview.md",
				guidedGoalInterviewPrompt,
				{
					initial: rest?.trim() || undefined,
				},
				{ cwd: this.sessionManager.getCwd() },
			);
			const images = input?.images?.length ? input.images : undefined;
			if (this.session.isStreaming) {
				await this.session.followUp(kickoff, images, { synthetic: true });
			} else {
				try {
					await this.session.prompt(kickoff, images ? { synthetic: true, images } : { synthetic: true });
				} catch (error) {
					if (!(error instanceof AgentBusyError)) throw error;
					await this.session.followUp(kickoff, images, { synthetic: true });
				}
			}
			return true;
		} catch (error) {
			this.#guidedGoalInterviewActive = false;
			this.showError(error instanceof Error ? error.message : String(error));
			return false;
		}
	}

	async #dispatchGoalSubcommand(
		sub: GoalSubcommand,
		rest: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		switch (sub) {
			case "set":
				return await this.#handleGoalSetSubcommand(rest, input);
			case "show":
				this.#showGoalDetails();
				return false;
			case "pause":
				await this.#pauseGoalAction();
				return false;
			case "resume":
				await this.#resumeGoalAction();
				return false;
			case "drop":
				await this.#confirmAndDropGoal();
				return false;
			case "budget":
				if (!this.goalModeEnabled) {
					this.showWarning(
						this.#getPausedGoalState()
							? translate("overlays.interactive_mode.resume_goal_for_budget")
							: translate("overlays.interactive_mode.no_active_goal"),
					);
					return false;
				}
				if (!rest) {
					await this.#promptGoalBudgetEdit();
					return false;
				}
				await this.#handleGoalBudgetCommand(rest);
				return false;
		}
	}

	async #openGoalMenu(state: "active" | "paused"): Promise<void> {
		const goal = this.session.getGoalModeState()?.goal;
		if (!goal) return;
		const summary = goal.objective.length > 48 ? `${goal.objective.slice(0, 47)}…` : goal.objective;
		const title =
			state === "active"
				? translate("overlays.interactive_mode.goal_title", { summary: `${summary}`, status: `${goal.status}` })
				: translate("overlays.interactive_mode.goal_paused_title", { summary: `${summary}` });
		const items =
			state === "active"
				? [
						translate("overlays.interactive_mode.show_details"),
						translate("overlays.interactive_mode.adjust_budget"),
						translate("overlays.interactive_mode.pause"),
						translate("overlays.interactive_mode.drop_goal"),
					]
				: [
						translate("overlays.interactive_mode.resume"),
						translate("overlays.interactive_mode.show_details"),
						translate("overlays.interactive_mode.adjust_budget"),
						translate("overlays.interactive_mode.drop_goal"),
					];
		const choice = await this.showHookSelector(title, items);
		if (!choice) return;
		switch (choice) {
			case "Show details":
				this.#showGoalDetails();
				return;
			case "Adjust budget…":
				await this.#promptGoalBudgetEdit();
				return;
			case "Pause":
				await this.#pauseGoalAction();
				return;
			case "Resume":
				await this.#resumeGoalAction();
				return;
			case "Drop":
				await this.#confirmAndDropGoal();
				return;
		}
	}

	#showGoalDetails(): void {
		const state = this.session.getGoalModeState();
		const goal = state?.goal;
		if (!goal) {
			this.showStatus(translate("overlays.interactive_mode.no_goal_set"));
			return;
		}
		const used = goal.tokensUsed.toLocaleString();
		const budgetLine =
			goal.tokenBudget !== undefined
				? translate("overlays.interactive_mode.budget_remaining", {
						used: `${used}`,
						toLocaleString: `${goal.tokenBudget.toLocaleString()}`,
						toLocaleString2: `${Math.max(0, goal.tokenBudget - goal.tokensUsed).toLocaleString()}`,
					})
				: translate("overlays.interactive_mode.budget_unlimited", { used: `${used}` });
		const lines = [
			translate("overlays.interactive_mode.objective_detail", { objective: `${goal.objective}` }),
			translate("overlays.interactive_mode.status_detail", {
				status: `${goal.status}`,
				value: `${state?.enabled ? "" : translate("overlays.interactive_mode.paused_suffix")}`,
			}),
			translate("overlays.interactive_mode.tokens_detail", { budgetLine: `${budgetLine}` }),
			translate("overlays.interactive_mode.time_spent", {
				value: `${formatCoarseDuration(goal.timeUsedSeconds * 1000)}`,
			}),
		];
		this.showStatus(lines.join("\n"));
	}

	async #promptGoalBudgetEdit(): Promise<void> {
		const goal = this.session.getGoalModeState()?.goal;
		const prefill = goal?.tokenBudget !== undefined ? String(goal.tokenBudget) : "";
		const input = (
			await this.showHookEditor(translate("overlays.interactive_mode.goal_budget_prompt"), prefill, undefined, {
				promptStyle: true,
			})
		)?.trim();
		if (!input) return;
		await this.#handleGoalBudgetCommand(input);
	}

	async #pauseGoalAction(): Promise<void> {
		using _hold = this.#holdModeChanges();
		if (!this.goalModeEnabled) {
			this.showWarning(translate("overlays.interactive_mode.no_goal_to_pause"));
			return;
		}
		await this.session.goalRuntime.pauseGoal();
		await this.#exitGoalMode({ paused: true, reason: "paused" });
	}

	async #resumeGoalAction(): Promise<void> {
		if (!this.#getPausedGoalState()) {
			this.showWarning(translate("overlays.interactive_mode.no_goal_to_resume"));
			return;
		}
		await this.#enterGoalMode({ resume: true, silent: true });
		this.showStatus(translate("overlays.interactive_mode.goal_resumed"));
		this.#scheduleGoalContinuation();
	}

	async #confirmAndDropGoal(): Promise<void> {
		if (!this.goalModeEnabled && !this.#getPausedGoalState()) {
			this.showWarning(translate("overlays.interactive_mode.no_goal_to_drop"));
			return;
		}
		const confirmed = await this.showHookConfirm(
			translate("overlays.interactive_mode.drop_goal_confirm"),
			translate("overlays.interactive_mode.drop_goal_description"),
		);
		if (!confirmed) return;
		await this.session.goalRuntime.dropGoal();
		await this.#exitGoalMode({ reason: "dropped" });
	}

	/** Enter through the same goal activation path as `/goal set`, then start its first turn. */
	async startGoalAtStartup(objective: string): Promise<void> {
		await this.#enterGoalMode({ objective, silent: true });
		if (!this.goalModeEnabled) return;
		this.#resetGoalContinuationSuppression();
		await this.session.prompt(objective, { streamingBehavior: "steer" });
	}

	/** End the `working` hold of `init({ startupRun })` once the command-line prompts are dispatched. */
	settleStartupRun(): void {
		settleStartupRun();
	}

	async #startGoalFromObjective(
		objective: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		await this.#enterGoalMode({ objective, silent: true });
		this.#resetGoalContinuationSuppression();
		if (this.session.isStreaming) {
			const images = input?.images?.length ? input.images : undefined;
			await this.withLocalSubmission(
				objective,
				() =>
					this.session.prompt(objective, {
						streamingBehavior: "steer",
						images,
					}),
				{ imageCount: images?.length ?? 0 },
			);
			return true;
		}
		if (this.onInputCallback) {
			this.onInputCallback(this.startPendingSubmission({ text: objective, ...input }, { preserveDraft: true }));
			return true;
		}
		return false;
	}

	async #replaceGoalFromObjective(
		objective: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		const state = await this.session.goalRuntime.replaceGoal({ objective });
		this.session.setGoalModeState(state);
		this.goalModeEnabled = true;
		this.goalModePaused = false;
		this.#resetGoalContinuationSuppression();
		this.#updateGoalModeStatus();
		if (this.session.isStreaming) {
			await this.session.sendGoalModeContext({ deliverAs: "steer" });
			const images = input?.images?.length ? input.images : undefined;
			await this.withLocalSubmission(
				objective,
				() =>
					this.session.prompt(objective, {
						streamingBehavior: "steer",
						images,
					}),
				{ imageCount: images?.length ?? 0 },
			);
			return true;
		}
		if (this.onInputCallback) {
			this.onInputCallback(this.startPendingSubmission({ text: objective, ...input }, { preserveDraft: true }));
			return true;
		}
		return false;
	}

	async #handleGoalSetSubcommand(
		rest: string,
		input?: Pick<SubmittedUserInput, "images" | "imageLinks">,
	): Promise<boolean> {
		if (!this.goalModeEnabled && this.#getPausedGoalState()) {
			this.showWarning(translate("overlays.interactive_mode.resume_or_drop_goal"));
			return false;
		}
		const objective = rest.trim()
			? rest.trim()
			: (
					await this.showHookEditor(translate("overlays.interactive_mode.goal_objective"), undefined, undefined, {
						promptStyle: true,
					})
				)?.trim();
		if (!objective) return false;
		if (this.goalModeEnabled) return await this.#replaceGoalFromObjective(objective, input);
		return await this.#startGoalFromObjective(objective, input);
	}

	/** Manually (re-)open the plan-review overlay — bound to `/plan-review`. Lets
	 *  the operator pull the review back up after dismissing it, or review a plan
	 *  the agent wrote without dispatching approval. There is no fixed plan filename:
	 *  `getPlanReferencePath()` is empty until a plan is actually approved (and does
	 *  not survive a restart), so this drives off the newest `local://<slug>-plan.md`
	 *  the agent wrote — the files persist in the session artifacts dir, so the scan
	 *  works before any review and across restarts.
	 *
	 *  `fromExtension` backs `ctx.openPlanReview`: an extension never interrupts work
	 *  it did not start, so a busy session refuses instead of aborting the turn (an
	 *  extension tool awaiting this would otherwise wait on its own abort), an open
	 *  review is kept rather than replaced, and refusals are silent. Resolves once a
	 *  review is awaiting an answer, not when it is answered. */
	async openPlanReview(options?: { fromExtension?: boolean }): Promise<boolean> {
		const fromExtension = options?.fromExtension === true;
		const warn = (message: string): void => {
			if (!fromExtension) this.showWarning(message);
		};
		if (!this.planModeEnabled) {
			warn(translate("overlays.interactive_mode.plan_not_active"));
			return false;
		}
		if (fromExtension) {
			if (this.#hasAnswerablePlanReview()) return true;
			if (this.session.isStreaming || this.session.isCompacting) return false;
		}
		const noPlan = translate("overlays.interactive_mode.no_plan_to_review");
		const [planFilePath] = await this.#listLocalPlanFiles();
		if (!planFilePath) {
			warn(noPlan);
			return false;
		}
		const planContent = await this.#readPlanFile(planFilePath);
		if (!planContent?.trim()) {
			warn(noPlan);
			return false;
		}
		const { title } = resolvePlanTitle({ planContent, planFilePath });
		const opened = Promise.withResolvers<boolean>();
		let isOpen = false;
		void this.handlePlanApproval(
			{ planFilePath, title, planExists: true },
			{
				abortTurn: !fromExtension,
				onOpened: () => {
					isOpen = true;
					opened.resolve(true);
				},
			},
		).then(
			// Returned without opening: still true when a concurrent open won the race.
			() => opened.resolve(fromExtension && this.#hasAnswerablePlanReview()),
			error => {
				opened.resolve(false);
				const message = error instanceof Error ? error.message : String(error);
				this.showError(
					isOpen
						? translate("overlays.interactive_mode.plan_review_failed", { message: `${message}` })
						: translate("overlays.interactive_mode.plan_review_open_failed", { message: `${message}` }),
				);
			},
		);
		return opened.promise;
	}

	/** A pending plan review is mounted, even while an annotation child owns input. */
	#hasAnswerablePlanReview(): boolean {
		return this.#pendingPlanReview !== undefined && this.#planReviewPick !== undefined;
	}

	/**
	 * `abortTurn: false` skips the turn abort for callers that checked the session is
	 * idle; the review is then refused if a turn started while the plan was read.
	 * `onOpened` runs once the overlay and pending request exist.
	 */
	async handlePlanApproval(
		details: PlanApprovalDetails,
		options?: { abortTurn?: boolean; onOpened?: () => void },
	): Promise<void> {
		if (!this.planModeEnabled) {
			this.showWarning(translate("overlays.interactive_mode.plan_not_active"));
			return;
		}
		const abortTurn = options?.abortTurn !== false;
		const originSessionId = this.sessionManager.getSessionId();

		// Abort the agent to prevent it from continuing (e.g., re-submitting the
		// plan) while the popup is showing. The event listener fires asynchronously
		// (agent's #emit is fire-and-forget), so without this the model sees
		// "Plan ready for approval." and immediately re-dispatches approval in a loop.
		// This abort is an internal UI transition, not operator cancellation.
		if (abortTurn) await this.#abortPlanApprovalTurnSilently();

		const planFilePath = details.planFilePath || this.planModePlanFilePath || (await this.#getPlanFilePath());
		this.planModePlanFilePath = planFilePath;
		const planContent = await this.#readPlanFile(planFilePath);
		if (!planContent) {
			this.showError(translate("overlays.interactive_mode.plan_not_found", { planFilePath: `${planFilePath}` }));
			return;
		}
		// The operator may have left plan mode or switched sessions while the turn was
		// aborted or the plan was read; a stale review must not mount over that.
		if (!this.planModeEnabled || this.sessionManager.getSessionId() !== originSessionId) return;
		// Without the abort barrier, a turn or another review may have started while the
		// plan was read; everything from here to the overlay is synchronous.
		if (!abortTurn && (this.session.isStreaming || this.session.isCompacting || this.#hasAnswerablePlanReview())) {
			return;
		}

		// resolveApprovedPlan may return a newer draft than the path recorded in
		// plan-mode state. `AgentSession.#buildPlanModeMessage()` reads that state,
		// so if the operator refines (or dismisses and keeps planning) the next
		// planning turn must target the plan just reviewed — promote the reviewed
		// path into plan-mode state now, mirroring the print-mode approval handler.
		const planState = this.session.getPlanModeState();
		if (planState?.enabled && planState.planFilePath !== planFilePath) {
			this.session.setPlanModeState({ ...planState, planFilePath });
			this.sessionManager.appendModeChange("plan", this.#planModeJournalData(planFilePath));
			// Reported only once committed: the next planning turn reads this state.
			this.#notifyModeChanged();
		}

		// Model-tier slider: let the operator pick which configured role model
		// (smol/default/slow/…) executes the approved plan. The slider always starts
		// on the `default` tier so execution defaults to the default model no matter
		// which model drove the planning conversation. Left/right move it from there;
		// hidden when fewer than two role models resolve — a lone tier is no choice.
		// `selectedTierIndex` tracks the live slider position.
		const cycle = this.session.getRoleModelCycle(cfgCycleOrder.get(this.session.settings));
		const defaultTierIndex = cycle ? cycle.models.findIndex(entry => entry.role === "default") : -1;
		const startTierIndex = defaultTierIndex >= 0 ? defaultTierIndex : (cycle?.currentIndex ?? 0);
		let selectedTierIndex = startTierIndex;
		const slider: HookSelectorSlider | undefined =
			cycle && cycle.models.length > 1
				? {
						caption: translate("overlays.interactive_mode.continue_with"),
						index: startTierIndex,
						segments: cycle.models.map(entry => ({
							label: entry.role,
							detail: entry.model.name || entry.model.id,
						})),
						onChange: index => {
							selectedTierIndex = index;
							const next = choicesAt(index);
							request.options = next.options;
							this.#planReviewOverlay?.setChoices(next.choices);
						},
					}
				: undefined;
		// Keep-context availability follows the model that executes: the selected tier while the
		// slider shows, else the pre-plan model #exitPlanMode restores. The overlay offers Refine
		// only while the plan has feedback; an extension may always refine with its own feedback,
		// so the reported options keep it.
		const restoredModel = this.#planModePreviousModelState?.model ?? this.session.model;
		const executeLabel = translate("overlays.interactive_mode.approve_execute");
		const compactLabel = translate("overlays.interactive_mode.approve_compact");
		const choicesAt = (tierIndex: number): { options: PlanReviewOption[]; choices: PlanReviewOverlayChoice[] } => {
			const keep = this.#planKeepContextChoice(slider ? cycle!.models[tierIndex]?.model : restoredModel);
			return {
				options: [
					{ id: "execute", label: executeLabel, disabled: false },
					{ id: "compact", label: compactLabel, disabled: false },
					keep.option,
					{ id: "refine", label: translate("overlays.interactive_mode.refine_plan"), disabled: false },
					{ id: "save", label: translate("overlays.interactive_mode.save"), disabled: false },
				],
				choices: [
					{
						id: "execute",
						label: executeLabel,
						detail: translate("overlays.interactive_mode.execute_fresh_detail"),
					},
					{
						id: "compact",
						label: compactLabel,
						detail: translate("overlays.interactive_mode.compact_detail"),
					},
					keep.choice,
				],
			};
		};
		const initialChoices = choicesAt(startTierIndex);
		// The overlay now owns the dynamic, focus-aware help line; the caller only
		// supplies the trailing cancel hint.
		const helpText = translate("overlays.interactive_mode.cancel_hint", {
			editorKey: `${editorKey("tui.select.cancel")}`,
		});
		// In-overlay edits (section deletes/undo) and section annotations. Deletes
		// update `editedContent` (and mirror to disk); annotations build `feedback`
		// that the Refine branch re-prompts the model with.
		let editedContent: string | undefined;
		let feedback = "";
		const annotationStateKey = this.#resolvePlanFilePath(planFilePath);

		const reviewSessionId = this.sessionManager.getSessionId();
		const request: PlanReviewRequestedEvent = {
			type: "plan_review_requested",
			reviewId: crypto.randomUUID(),
			sessionId: reviewSessionId,
			title: details.title,
			planFilePath,
			planContent,
			options: initialChoices.options,
			tiers: slider
				? cycle!.models.map(entry => ({
						role: entry.role,
						provider: entry.model.provider,
						model: entry.model.id,
						...(entry.explicitThinkingLevel && entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
					}))
				: undefined,
		};
		const reviewId = request.reviewId;
		// Save writes the plan as it stands (in-overlay edits, else the file) and leaves the review open.
		const savePlan = async (content: string | undefined, presetPath?: string): Promise<void> => {
			try {
				const latestPlanContent = content ?? editedContent ?? (await this.#readPlanFile(planFilePath));
				if (latestPlanContent === null) {
					this.showError(
						translate("overlays.interactive_mode.plan_not_found", { planFilePath: `${planFilePath}` }),
					);
					return;
				}
				await this.#savePlan(latestPlanContent, details.title, presetPath);
			} catch (error) {
				this.showError(
					translate("overlays.interactive_mode.plan_save_failed", {
						message: `${error instanceof Error ? error.message : String(error)}`,
					}),
				);
			}
		};
		this.#pendingPlanReview = {
			request,
			save: () => void savePlan(undefined, planSaveFileName(details.title)),
			// Mirrors the slider's onChange for remote answers: a pick in `resolvePlanReview`
			// moves the same `selectedTierIndex` the approval branch reads after the choice.
			// Undefined when the slider is hidden — a lone tier is no selection, and pinning
			// it would switch the session back to the plan model.
			selectTier: slider
				? (role, choice) => {
						const index = cycle!.models.findIndex(entry => entry.role === role);
						if (index < 0 || choicesAt(index).options.find(option => option.id === choice)?.disabled)
							return false;
						this.#planReviewOverlay?.setSliderIndex(index);
						return true;
					}
				: undefined,
		};
		const pending = this.#pendingPlanReview;
		const extensionRunner = this.session.extensionRunner;
		// `plan_review_resolved` reports the overlay closing, not the pick: a pick can
		// leave it up (compaction runs behind it), and it only fires once every
		// extension has been handed `plan_review_requested`.
		const requestDelivered = Promise.withResolvers<void>();
		const choicePromise = this.showPlanReview(
			planContent,
			translate("overlays.interactive_mode.plan_next_step"),
			initialChoices.choices,
			{
				helpText,
				refine: { id: "refine", label: translate("overlays.interactive_mode.refine_plan") },
				onSave: content => void savePlan(content),
				onExternalEditor: () => void this.#openPlanInExternalEditor(planFilePath),
				onPlanEdited: content => {
					editedContent = content;
					void Bun.write(this.#resolvePlanFilePath(planFilePath), content);
				},
				onFeedbackChange: value => {
					feedback = value;
				},
				annotationState: this.#planReviewAnnotationState.get(annotationStateKey),
				onAnnotationStateChange: state => {
					if (state.annotations.length > 0) this.#planReviewAnnotationState.set(annotationStateKey, state);
					else this.#planReviewAnnotationState.delete(annotationStateKey);
				},
				onClose: closedWith => {
					if (!extensionRunner) return;
					const resolved = {
						type: "plan_review_resolved",
						reviewId,
						sessionId: reviewSessionId,
						choice: request.options.find(option => option.id === closedWith)?.id,
						by: pending.remote ? "extension" : "local",
					} as const;
					void requestDelivered.promise.then(() => extensionRunner.emit(resolved));
				},
			},
			{ slider },
		);
		options?.onOpened?.();
		// Handlers get their own copy so mutating the event cannot re-enable a refused choice.
		const requestedDelivery = extensionRunner?.emit(structuredClone(request));
		void requestedDelivery?.then(
			() => requestDelivered.resolve(),
			() => requestDelivered.resolve(),
		);
		// The plan waits on the user's approval, after the turn that proposed it has ended.
		const release = holdBlockedStatus({
			state: "blocked",
			kind: "permission",
			msg: translate("overlays.interactive_mode.review_plan_status", { title: `${details.title}` }),
		});
		const choice = await choicePromise.finally(release);
		if (this.#pendingPlanReview === pending) this.#pendingPlanReview = undefined;
		const remote = pending.remote;
		const closePlanReview = (): void => {
			this.#hidePlanReview(pending);
			this.ui.requestRender();
		};

		if (choice === "execute" || choice === "compact" || choice === "keep") {
			try {
				// Prefer in-overlay edits (already in memory) over a disk re-read. The
				// overlay mirrors edits as they happen, and approval awaits one final
				// write so the durable plan file and synthetic prompt carry the same text.
				const latestPlanContent = editedContent ?? (await this.#readPlanFile(planFilePath));
				if (editedContent !== undefined) {
					await Bun.write(this.#resolvePlanFilePath(planFilePath), editedContent);
				}
				if (!latestPlanContent) {
					this.showError(
						translate("overlays.interactive_mode.plan_not_found", { planFilePath: `${planFilePath}` }),
					);
					closePlanReview();
					return;
				}
				// Capture the operator's tier choice and hand it to #approvePlan, which
				// applies it AFTER #exitPlanMode. #exitPlanMode normally restores
				// #planModePreviousModelState (the model from before plan mode), so
				// applying the slider choice any earlier would be silently reverted.
				// Pass executionModel only when the slider was actually shown — a
				// singleton cycle (e.g. only modelRoles.plan is configured, so
				// getRoleModelCycle synthesizes a lone `default` entry from the
				// currently active plan model) hides the slider, the operator made
				// no selection, and the pre-plan model is not in the cycle. Pinning
				// that singleton would silently switch the session back to the plan
				// model after #exitPlanMode restored the pre-plan model.
				// Treat the choice as implicit only when applying the selected role
				// would land on the same end state as the restore — same model AND
				// the same effective thinking level. A role with an explicit thinking
				// suffix that differs from the restored thinking level must still go
				// through applyRoleModel, otherwise approving on the same model with a
				// different configured thinking level silently keeps the pre-plan level.
				const restoredState = this.#planModePreviousModelState;
				const restoredIndex =
					cycle && restoredState?.model
						? cycle.models.findIndex(entry => {
								if (!routedModelsAreEqual(entry.model, restoredState.model)) return false;
								if (!entry.explicitThinkingLevel) return true;
								return entry.thinkingLevel === restoredState.thinkingLevel;
							})
						: -1;
				const executionModel =
					slider && cycle && selectedTierIndex !== restoredIndex ? cycle.models[selectedTierIndex] : undefined;
				const executionDispatched = await this.#approvePlan(latestPlanContent, {
					planFilePath,
					title: details.title,
					preserveContext: choice !== "execute",
					compactBeforeExecute: choice === "compact",
					executionModel,
					reviewOwner: pending,
				});
				if (executionDispatched) this.#planReviewAnnotationState.delete(annotationStateKey);
			} catch (error) {
				this.showError(
					translate("overlays.interactive_mode.plan_finalize_failed", {
						message: `${error instanceof Error ? error.message : String(error)}`,
					}),
				);
			}
			closePlanReview();
			return;
		}

		if (choice === "refine") {
			// Offered locally only with feedback; a remote refine brings its own (non-blank).
			const refinement = remote?.choice === "refine" ? (remote.feedback ?? "") : feedback;
			try {
				if (this.onInputCallback) {
					const input = this.startPendingSubmission({ text: refinement });
					this.#planReviewAnnotationStateBySubmission.set(input, annotationStateKey);
					this.onInputCallback(input);
				} else {
					await this.session.prompt(refinement);
					this.#planReviewAnnotationState.delete(annotationStateKey);
				}
			} catch (error) {
				this.showError(
					translate("overlays.interactive_mode.plan_refine_failed", {
						message: `${error instanceof Error ? error.message : String(error)}`,
					}),
				);
			}
			closePlanReview();
			return;
		}
		closePlanReview();
	}

	/**
	 * Pool of consent-prompt variants. Each entry is `[headline, reassurance]`;
	 * the second line always promises the same scope (tool name + confusion
	 * details, never personal data) so users learn what they're consenting to
	 * even as the top line rotates.
	 *
	 * Kept in-module rather than i18n'd because the whole charm is the tone
	 * — translations would need to preserve it deliberately, not auto-render.
	 */
	static get #AUTOQA_CONSENT_PROMPTS(): ReadonlyArray<readonly [string, string]> {
		return [
			[
				translate("overlays.interactive_mode.report_letter_headline"),
				translate("overlays.interactive_mode.report_letter_body"),
			],
			[
				translate("overlays.interactive_mode.report_suspicious_headline"),
				translate("overlays.interactive_mode.report_suspicious_body"),
			],
			[
				translate("overlays.interactive_mode.report_haunted_headline"),
				translate("overlays.interactive_mode.report_haunted_body"),
			],
			[
				translate("overlays.interactive_mode.report_tea_headline"),
				translate("overlays.interactive_mode.report_tea_body"),
			],
			[
				translate("overlays.interactive_mode.report_duck_headline"),
				translate("overlays.interactive_mode.report_duck_body"),
			],
			[
				translate("overlays.interactive_mode.report_manager_headline"),
				translate("overlays.interactive_mode.report_manager_body"),
			],
			[
				translate("overlays.interactive_mode.report_salty_headline"),
				translate("overlays.interactive_mode.report_salty_body"),
			],
			[
				translate("overlays.interactive_mode.report_bug_headline"),
				translate("overlays.interactive_mode.report_bug_body"),
			],
			[
				translate("overlays.interactive_mode.report_twist_headline"),
				translate("overlays.interactive_mode.report_twist_body"),
			],
			[
				translate("overlays.interactive_mode.report_crash_headline"),
				translate("overlays.interactive_mode.report_crash_body"),
			],
		];
	}

	/**
	 * Show the report_tool_issue consent popup (mirrored to writable `/collab` guests)
	 * and return the user's decision.
	 * Invoked by the process-global consent handler the tool dispatches to;
	 * subagent invocations bubble up here through the shared module state.
	 */
	async #promptAutoQaConsent(): Promise<boolean | null> {
		const pool = InteractiveMode.#AUTOQA_CONSENT_PROMPTS;
		const [headline, body] = pool[Math.floor(Math.random() * pool.length)];
		const yes = translate("overlays.confirm.yes");
		const choice = await this.#extensionUiController.showCollabAwareSelector(
			`${headline}\n${body}`,
			[yes, translate("overlays.confirm.no")],
			undefined,
			{ kind: "permission" },
		);
		return choice === yes;
	}

	/**
	 * Ask the user to approve one `cfg://` settings change; writable `/collab` guests get the
	 * same prompt and the first answer wins. Dismissing the dialog denies it, as does
	 * aborting the calling turn or stopping the mode. The wait honors `ask.timeout`
	 * (seconds, 0 waits indefinitely); while a deadline is armed, any host
	 * keypress restarts the countdown, and an unanswered prompt drops the write as `timeout`.
	 */
	async #promptCfgChange(request: CfgChangeRequest, callerSignal?: AbortSignal): Promise<CfgApproval> {
		const headline = request.save
			? translate("overlays.interactive_mode.config_save_request", { path: `${request.path}` })
			: translate("overlays.interactive_mode.session_change_request", { path: `${request.path}` });
		const warning = request.shadowedBy
			? translate("overlays.interactive_mode.config_shadowed", { shadowedBy: `${request.shadowedBy}` })
			: "";
		let timedOut = false;
		const timeout = askTimeoutMs(this.session.settings);
		// Settle dismissed when the caller's turn aborts (a collab guest
		// interrupting the agent) or when the mode stops, whichever first.
		const signal =
			callerSignal === undefined
				? this.#dialogLifetime.signal
				: AbortSignal.any([callerSignal, this.#dialogLifetime.signal]);
		const approveSession = translate("overlays.interactive_mode.approve_session");
		const approveOnce = translate("overlays.interactive_mode.approve_once");
		const choice = await this.#extensionUiController.showCollabAwareSelector(
			`${headline}\n${request.previous} → ${request.value}${warning}`,
			[approveSession, approveOnce, translate("overlays.interactive_mode.deny")],
			{
				// A reflexive Enter approves this change only, never the whole session.
				initialIndex: 1,
				timeout,
				signal,
				// With a deadline armed the selector auto-picks the highlighted option on
				// expiry; an unanswered prompt approves nothing.
				onTimeout: () => {
					timedOut = true;
				},
			},
			{ kind: "permission" },
		);
		if (timedOut) return "timeout";
		if (choice === approveSession) return "session";
		if (choice === approveOnce) return "once";
		return "deny";
	}

	stop(): void {
		this.#closeAttempt?.abort();
		this.syncIdleMaintenanceView(null);
		this.#hidePlanReview();
		this.#appearanceRefreshRequest = undefined;
		// Settle any pending approval prompt as dismissed (deny). The
		// controller stays aborted: approvals still queued behind the approval
		// mutex deny on arrival instead of prompting a torn-down UI. `init`
		// installs a fresh one.
		this.#dialogLifetime.abort();
		this.#streamPublisher?.dispose();
		this.#streamPublisher = undefined;
		void this.#recorder?.stop();
		this.#recorder = undefined;
		// Last chance to refresh the startup status placeholder for the next launch.
		clearTimeout(this.#composerStatusPersistTimer);
		this.#composerStatusPersistTimer = undefined;
		this.#persistComposerStatus();
		if (this.loadingAnimation) {
			this.#stopLoadingAnimation(false);
		}
		this.#micCursor?.dispose();
		this.#micCursor = undefined;
		// Stop the shared tool-spinner ticker: a live block missed by per-component
		// stopAnimation would otherwise keep an 80ms interval pinning the process.
		stopSharedSpinnerTicker();
		const controlHost = controlHostFor(this.session);
		if (controlHost?.liveBridge === this.#liveCommandController) controlHost.liveBridge = undefined;
		this.#liveCommandController.dispose();
		this.#clearJudgmentBatchProgress();
		this.#downloadActivityHud.dispose();
		this.#chainProgressHud.update(undefined);
		this.backgroundCompaction.dispose();
		this.#cancelTodoAutoClearTimer();
		this.#cancelObserverUiSyncTimer();
		this.#cancelGoalContinuation();
		clearInterval(this.#jobsSheetTimer);
		this.#jobsSheetTimer = undefined;
		this.#eventAudio?.dispose();
		this.#eventAudio = undefined;
		this.#wakeListener?.stop();
		this.#wakeListener = undefined;
		this.#localVoice?.disable();
		this.#localVoice = undefined;
		this.#syncWakeListener = undefined;
		if (this.#sttController) {
			this.#sttController.dispose();
			this.#sttController = undefined;
		}
		this.#xaiSttController?.dispose();
		this.#xaiSttController = undefined;
		this.#extensionUiController.clearExtensionTerminalInputListeners();
		this.#extensionUiController.clearHookWidgets();
		this.#extensionUiController.disposeComposerShapes();
		for (const unsubscribe of this.#eventBusUnsubscribers) {
			unsubscribe();
		}
		this.#eventBusUnsubscribers = [];
		this.#observerRegistry.dispose();
		this.#agentRegistryUnsubscribe?.();
		this.#agentRegistryUnsubscribe = undefined;
		this.#agentRegistrySubscriptionTarget = undefined;
		this.#eventController.dispose();
		this.#codexResetFireworksController.dispose();
		this.statusLine.dispose();
		if (this.#resizeHandler) {
			process.stdout.removeListener("resize", this.#resizeHandler);
			this.#resizeHandler = undefined;
		}
		if (this.unsubscribe) {
			this.unsubscribe();
		}
		if (this.#cleanupUnsubscribe) {
			this.#cleanupUnsubscribe();
		}
		// Clear the process-global consent handler so it doesn't outlive this
		// InteractiveMode instance (e.g. test harnesses, headless re-init).
		setAutoQaConsentHandler(null, null);
		setCfgApprovalHost(null);
		setWordPredictionHost(undefined);
		this.#disposeImageBlobWriter?.();
		this.#disposeImageBlobWriter = undefined;
		this.#hideSessionInfo();
		this.#selectorController.disposeIrcViewer();
		if (this.#ownsStartedUi) {
			this.ui.stop();
			this.#ownsStartedUi = false;
		}
		this.#releaseExitInput?.();
		this.#releaseExitInput = undefined;
		// Undock only after the stop flush: the un-retired tail must reach
		// scrollback at the docked chat width it was painted at, and the undock
		// itself refreshes no history, so a quit leaves scrollback as painted.
		this.#sidePanelController.dispose();
		this.#releaseIrcOperator?.();
		this.#releaseIrcOperator = undefined;
		this.#ircOperatorId = undefined;
		// The markdown renderer's extension-link state and the transcript presenters are process-wide;
		// release this session's only after the TUI's final history flush, which still draws with them.
		setExtensionLinks([]);
		setExtensionLinkPicking(undefined);
		setTranscriptPresenters([]);
		this.isInitialized = false;
	}

	/**
	 * Make the person at this UI an IRC participant under this session's root,
	 * so agents can address her without waiting on the composer's model.
	 */
	#registerIrcOperator(): void {
		if (this.collabGuest || this.#releaseIrcOperator) return;
		const registry = AgentRegistry.global();
		const root = registry.rootForSession(this.session);
		if (!root) return;
		const handle = cfgIrcOperatorHandle.get(this.settings).trim() || DEFAULT_IRC_OPERATOR_HANDLE;
		this.#releaseIrcOperator = registerIrcOperator(registry, handle, root.id);
		this.#ircOperatorId = this.#releaseIrcOperator ? handle : undefined;
		// The visible transcript can belong to a focused child. IRC actions and
		// the operator's state remain bound to the owning primary conversation.
		const session = this.session;
		let releaseUnreadStatus: (() => void) | undefined;
		const resetClient = () => {
			this.#selectorController.disposeIrcViewer();
			releaseUnreadStatus?.();
			this.#ircClient?.dispose();
			this.#ircClient = new OperatorIrcClient(root, session, {
				operatorName: handle,
				operatorId: this.#ircOperatorId,
				requestRender: () => this.ui.requestRender(),
				reconcileOverlay: () => this.#selectorController.reconcileIrcViewer(),
			});
			releaseUnreadStatus = bindIrcUnreadStatus(this.#ircClient.model, this.statusLine, () =>
				this.ui.requestRender(),
			);
		};
		IrcBus.restoreGroupsForRoot(root);
		const releaseOperator = this.#releaseIrcOperator;
		resetClient();
		const unsubscribe = session.registerSessionChangeCallback(() => {
			IrcBus.restoreGroupsForRoot(root);
			resetClient();
		});
		// Focus follows a child's transcript subscription, but an operator
		// notice still belongs to the person at this UI.
		const unsubscribeRelay = session.subscribe(event => {
			if (
				this.focusedAgentId &&
				event.type === "irc_message" &&
				event.message.customType === "irc:relay" &&
				event.message.display
			) {
				return this.#eventController.dispatchSessionEvent(event);
			}
		});
		this.#releaseIrcOperator = () => {
			unsubscribe();
			unsubscribeRelay();
			this.#selectorController.disposeIrcViewer();
			releaseUnreadStatus?.();
			this.#ircClient?.dispose();
			this.#ircClient = undefined;
			releaseOperator?.();
		};
	}

	async #quitHostOwned(code: number, options?: postmortem.QuitOptions): Promise<void> {
		try {
			await postmortem.quit(code, options);
		} catch {
			// Extension loading guards process.exit; cleanup already ran before
			// the guarded exit throws, so host shutdown can use the native exit.
			postmortem.exitProcess(code);
		}
	}

	/**
	 * Close the session and quit. `cancellable: false` is for closes nobody may
	 * refuse (fatal workspace states, `ctx.shutdown()`); operator quits are
	 * cancellable and first ask extensions through `session_before_shutdown`.
	 */
	async shutdown(options?: { cancellable?: boolean }): Promise<void> {
		if (this.#isShuttingDown) {
			// Another close request ends the pending attempt's prompts; that
			// attempt keeps ownership of teardown and can no longer be cancelled.
			this.#closeAttempt?.abort();
			return;
		}
		// The previous graceful teardown failed AT the memoized session.dispose()
		// (the session is already disposing), so it re-rejects identically forever
		// and the process can never close (#12238: a corrupted session file makes
		// the close-time rewrite refuse to clobber it). This second attempt is the
		// escape hatch: quit without writing the session log. 130 = 128 + SIGINT,
		// matching the agent menu's force-abort exit code.
		if (this.#teardownFailed) {
			await this.#quitHostOwned(130);
			return;
		}
		const cancellable = options?.cancellable !== false;
		const signal = this.#beginClose(cancellable);
		// Reversible decisions first: nothing has been stopped yet, so a refusal
		// leaves the session exactly as it was.
		if (cancellable && (!(await this.session.confirmClose(signal)) || signal.reason === CLOSE_CANCELLED)) {
			this.#abandonClose();
			this.showStatus(translate("overlays.interactive_mode.session_close_cancelled"));
			// The refusal covers only this quit, not a pending `ctx.shutdown()`.
			if (this.shutdownRequested) void this.checkShutdownRequested();
			return;
		}
		// A signal teardown or stop() took over while extensions were asked.
		if (this.session.isDisposed || this.#dialogLifetime.signal.aborted) return;
		try {
			const proceed = await settleSessionSettingsOnQuit(
				this.settings,
				async choices => {
					const choice =
						!cancellable || signal.aborted
							? undefined
							: await this.#extensionUiController.showCollabAwareSelector(
									translate("overlays.interactive_mode.session_settings_changed"),
									[...choices],
									{ signal },
								);
					// An abandoned UI must not materialize or settle session settings.
					if (this.session.isDisposed || this.#dialogLifetime.signal.aborted)
						return SESSION_SETTINGS_QUIT_CHOICES[3];
					if (signal.reason === CLOSE_CANCELLED || (choice === undefined && !signal.aborted && cancellable)) {
						return SESSION_SETTINGS_QUIT_CHOICES[3];
					}
					return choice;
				},
				() => this.sessionManager.ensureOnDisk(),
			);
			if (this.session.isDisposed || this.#dialogLifetime.signal.aborted) return;
			if (!proceed) {
				this.#abandonClose();
				this.showStatus(translate("overlays.interactive_mode.session_close_cancelled"));
				if (this.shutdownRequested) void this.checkShutdownRequested();
				return;
			}
		} catch (error) {
			if (this.session.isDisposed || this.#dialogLifetime.signal.aborted) return;
			this.showWarning(
				translate("overlays.interactive_mode.session_settings_save_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
		const worktreePlan = await this.#planOwnedWorktreeExit(signal);
		if (signal.reason === CLOSE_CANCELLED) {
			this.#abandonClose();
			this.showStatus(translate("overlays.interactive_mode.session_close_cancelled"));
			if (this.shutdownRequested) void this.checkShutdownRequested();
			return;
		}
		try {
			await this.#teardown();
		} catch (error) {
			this.#handleTeardownError("close", error);
			return;
		}
		const worktreeWarnings = await removeExitWorktrees(worktreePlan);
		await this.#quitHostOwned(0, {
			beforeExit: async () => {
				await this.#finishTeardown();
				for (const message of worktreeWarnings) {
					process.stderr.write(`${chalk.yellow(message)}\n`);
				}
				// Only print a hint for a session materialized on disk (#8860).
				const sessionId = this.#resumableSessionId();
				if (sessionId) {
					// Put the command on its own line for triple-click selection (#11001).
					process.stderr.write(
						`\n${chalk.dim(translate("overlays.interactive_mode.resume_session_with"))}\n${chalk.dim(resumeCommand(sessionId))}\n`,
					);
				}
			},
		});
	}

	#handleTeardownError(action: "close" | "restart", error: unknown): void {
		this.#abandonClose();
		const detail = error instanceof Error ? error.message : String(error);
		// Arm the escape hatch only once dispose() has begun: its promise is
		// memoized, so a retry can only re-fail. A failure BEFORE dispose (a
		// transient BTW/live-command flush) leaves the session undisposed and
		// the teardown genuinely retryable, so it must not force-quit.
		this.#teardownFailed = this.session.isDisposed;
		this.showError(
			this.#teardownFailed
				? translate("overlays.interactive_mode.session_teardown_force", {
						action: `${action}`,
						detail: `${detail}`,
						appKey: `${appKey(this.keybindings, "app.agent.menu")}`,
					})
				: translate("overlays.interactive_mode.session_teardown_failed", {
						action: `${action}`,
						detail: `${detail}`,
					}),
		);
	}

	/**
	 * Apply `worktree.onExit` to worktrees this launch created and return the ones
	 * to remove after teardown. Stops the agent turn and live commands first so the
	 * prompts describe a worktree nothing is still writing to. Never throws.
	 */
	async #planOwnedWorktreeExit(signal: AbortSignal): Promise<WorktreeExitPlan[]> {
		const policy = cfgWorktreeOnExit.get(this.settings);
		if (policy === "keep") return [];
		const owned: SessionWorktree[] = [];
		for (const worktree of this.#ownedWorktrees) {
			if (this.#worktreesInHook.has(worktree)) {
				this.showWarning(`Kept worktree ${shortenPath(worktree.path)}: its post-checkout hook is still running.`);
			} else {
				owned.push(worktree);
			}
		}
		if (owned.length === 0) return [];
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		try {
			await this.session.abort();
			await this.#liveCommandController.stop();
		} catch (err) {
			this.showWarning(err instanceof Error ? err.message : String(err));
		}
		return planWorktreeExit(
			owned,
			policy,
			(title, message) => this.showHookConfirm(title, message, { signal }),
			message => this.showWarning(message),
		);
	}

	/**
	 * Tear down like {@link shutdown}, then relaunch the CLI with the original
	 * launch argv (session-source flags and positional prompts stripped, see
	 * {@link restartArgv}), restoring this session (`--restore`) when it exists on
	 * disk: subagents the teardown cut off mid-turn go on in the new process.
	 *
	 * On POSIX the relaunch is a true `execvp(3)` image replacement: same PID,
	 * same terminal, no lingering parent. Postmortem cleanups and stdout are
	 * flushed first because nothing in this process runs after a successful
	 * exec. On Windows (no exec semantics) or on exec failure, falls back to
	 * spawning the replacement and lingering only to forward its exit code.
	 */
	async restart(): Promise<void> {
		if (this.#isShuttingDown) return;
		this.#beginClose();
		try {
			await this.#teardown();
		} catch (error) {
			this.#handleTeardownError("restart", error);
			return;
		}

		const sessionFile = this.sessionManager.isSessionOnDisk() ? this.sessionManager.getSessionFile() : undefined;
		// Pass the profile explicitly: native exec does not inherit Bun's process.env updates.
		const activeProfile = getActiveProfile();
		const cmd = [
			...resolveRestartCmd(),
			...restartArgv(
				process.argv.slice(2),
				sessionFile ? path.resolve(sessionFile) : undefined,
				activeProfile ? { "--profile": true } : undefined,
			),
		];
		if (activeProfile) cmd.push("--profile", activeProfile);
		await postmortem.cleanup(async () => {
			try {
				await postmortem.drainStdout();
			} finally {
				await this.#finishTeardown();
			}
		});
		if (process.platform !== "win32") {
			try {
				const env: Record<string, string> = {};
				for (const key in process.env) {
					const value = process.env[key];
					if (value !== undefined) env[key] = value;
				}
				execReplace(cmd[0], cmd, env, []); // never returns on success
			} catch (err) {
				process.stderr.write(
					`${chalk.red(translate("overlays.interactive_mode.restart_exec_failed", { message: `${err instanceof Error ? err.message : err}` }))}\n`,
				);
			}
		}
		try {
			const child = Bun.spawn(cmd, {
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
			});
			await postmortem.quit(await child.exited);
		} catch (err) {
			process.stderr.write(
				`${chalk.red(translate("overlays.interactive_mode.restart_spawn_failed", { message: `${err instanceof Error ? err.message : err}` }))}\n`,
			);
			await postmortem.quit(1);
		}
	}

	/**
	 * Session id when the session was actually materialized to durable storage —
	 * the only case `--resume <id>` can load. Persistence is lazy: a session that
	 * exits before its first assistant message (or dies early to an auth error, a
	 * mid-flight Ctrl+C, or a launch-then-quit) never wrote its JSONL, so the path
	 * is allocated but the file does not exist (issue #8860).
	 */
	#resumableSessionId(): string | undefined {
		const sessionId = this.sessionManager.getSessionId();
		const sessionFile = this.sessionManager.getSessionFile();
		return sessionId && sessionFile && this.sessionManager.isSessionOnDisk() ? sessionId : undefined;
	}

	/**
	 * Claim the one-shot `shutdown()`/`restart()` close and acknowledge it before
	 * any await: worktree exit planning, live commands, and BTW history writes can
	 * all stall, and the user must see a reason for the pause.
	 */
	#beginClose(cancellable = false): AbortSignal {
		this.#isShuttingDown = true;
		this.#closeCanCancel = cancellable;
		this.#closeAttempt = new AbortController();
		this.showStatus(translate("overlays.interactive_mode.closing_session"));
		return this.#closeAttempt.signal;
	}

	/** Return to a usable session after a close attempt was refused or failed. */
	#abandonClose(): void {
		this.#isShuttingDown = false;
		this.#isTeardownCommitted = false;
		this.#releaseExitInput?.();
		this.#releaseExitInput = undefined;
		this.#closeAttempt = undefined;
	}

	/** Shared `shutdown()`/`restart()` teardown, after all reversible prompts. */
	async #teardown(): Promise<void> {
		this.#isTeardownCommitted = true;
		this.#releaseExitInput = this.#inputController.captureExitInput();
		// An in-flight loop condition (or a deferred auto-submit timer) must not
		// outlive session disposal: an unaborted `sleep 30`-style condition can
		// resolve mid-teardown and drive `#passesLoopCondition` into invoking the
		// pending input callback against a session that is already disposing.
		this.#abortLoopCondition();
		this.#cancelLoopAutoSubmit();
		await controlHostFor(this.session)?.close("shutdown");

		// `#beginClose()` already acknowledged the close; escalate only once the
		// teardown itself lingers, so time spent in exit prompts never counts.
		const stillClosingTimer = setTimeout(() => {
			this.showStatus(translate("overlays.interactive_mode.still_closing"));
		}, STILL_CLOSING_DELAY_MS);
		try {
			this.#streamPublisher?.dispose();
			this.#streamPublisher = undefined;
			await this.#recorder?.stop();
			this.#recorder = undefined;
			// Guests get goodbye and the registry entry disappears before the
			// session is disposed, under the same still-closing progress notice.
			await this.collabController.shutdown("host exited");
			await this.#liveCommandController.stop();
			await this.#btwController.dispose();
			this.#omfgController.dispose();
			this.#cleanseController.dispose();
			this.#focusController.dispose();

			// Persist the draft and dispose the session through the shared teardown
			// so a signal that arrives mid-shutdown cannot fire a second dispose.
			// The teardown is a promise-memoized singleton; whichever path calls it
			// first runs the work, the other awaits the same settled promise.
			// The teardown is registered lazily in `init()` — a `/exit` reached
			// before `init()` completed falls back to a direct dispose.
			if (this.#signalTeardown) {
				await this.#signalTeardown();
			} else {
				await this.session.dispose({
					mnemopiConsolidateTimeoutMs: SHUTDOWN_CONSOLIDATE_BUDGET_MS,
				});
			}
		} finally {
			clearTimeout(stillClosingTimer);
		}
	}

	/** Restore the terminal only when the last asynchronous cleanup is done. */
	async #finishTeardown(): Promise<void> {
		// Do not force a final render during teardown: disposed session/UI state can
		// collapse to an empty frame, clearing the viewport and leaving the parent
		// shell prompt at row 0. Stop from the last committed frame so the terminal
		// hands Bash the cursor immediately after visible NeoPi content.
		// Close the TSP surfaces first so the drain below also swallows what the
		// terminal still sends them (acks, events) instead of the shell.
		this.ui.closeNative();
		// Drain any in-flight Kitty key release events before stopping.
		// This prevents escape sequences from leaking to the parent shell over slow SSH.
		await this.ui.terminal.drainInput(1000);
		// Stop the run-state spinner interval BEFORE restoring the shell title, so a
		// pending tick cannot re-emit an OSC title after `popTerminalTitle` hands the
		// terminal back (which would leave the parent shell with a `π ⠋ …` tab).
		disposeTerminalTitleState();
		disposeProgramStatus();
		popTerminalTitle();
		this.stop();
	}

	requestShutdown(): void {
		this.shutdownRequested = true;
		// Background extensions do not submit terminal input. Start the same
		// settled-boundary check without waiting for another user keystroke.
		void this.checkShutdownRequested().catch(error => {
			this.showError(
				translate("overlays.interactive_mode.shutdown_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		});
	}

	/** True while a foreground submission is accepted but not yet handed to the session. */
	hasPendingSubmission(): boolean {
		return this.#pendingSubmittedInput !== undefined;
	}

	async checkShutdownRequested(): Promise<void> {
		if (!this.shutdownRequested || this.isShuttingDown) return;
		// Quiesce in a loop: an admitted submission that settles may have started a turn
		// whose recovery work waitForIdle() must observe again before the final decision.
		for (;;) {
			await this.session.waitForIdle();
			if (!this.session.hasAdmittedSubmission) break;
			await this.session.waitForAdmittedSubmissions();
		}
		// No await between this check and shutdown(): the decision and the start of
		// teardown share one microtask, so nothing can be admitted in between.
		if (
			this.isShuttingDown ||
			this.hasPendingSubmission() ||
			this.session.hasAdmittedSubmission ||
			this.session.isStreaming ||
			this.session.queuedMessageCount > 0 ||
			this.session.isRunActive
		) {
			return;
		}
		await this.shutdown({ cancellable: false });
	}

	// Extension UI integration
	setToolUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#toolUiContextSetter(uiContext, hasUI);
	}

	initializeHookRunner(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#extensionUiController.initializeHookRunner(uiContext, hasUI);
	}

	setEditorComponent(
		factory: ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => CustomEditor) | undefined,
	): void {
		const previousEditor = this.editor;
		if (this.#xaiComposerMicState !== "idle") {
			this.#micCursor?.dispose();
			this.#micCursor = undefined;
		}
		const previousText = previousEditor.getText();
		const nextEditor = factory
			? factory(this.ui, getEditorTheme(), this.keybindings)
			: new CustomEditor(getEditorTheme());
		this.#editorComponentFactory = factory;
		nextEditor.setUseTerminalCursor(this.ui.getShowHardwareCursor());
		nextEditor.setImeSafeCursorLayout(cfgTuiImeSafeCursor.get(this.settings));
		this.#applyVimMode(nextEditor);
		nextEditor.setAutocompleteMaxVisible(cfgAutocompleteMaxVisible.get(this.settings));
		nextEditor.setSpellingFeatures({
			typoDetection: cfgSpellingTypoDetection.get(this.settings),
			autocomplete: cfgSpellingAutocomplete.get(this.settings),
			autocorrect: cfgSpellingAutocorrect.get(this.settings),
		});
		nextEditor.viewportRowsProvider = () => this.ui.terminal.rows;
		nextEditor.magicKeywordsEnabled = () => cfgMagicKeywordsEnabled.get(this.settings);
		nextEditor.placeholder = () => this.#composerHint();
		nextEditor.faint = () => this.#extensionUiController.askHoldsKeys();
		nextEditor.onUpFromTop = () => this.#extensionUiController.focusAsk();
		nextEditor.onUnclaimedTab = nextEditor.onUpFromTop;
		nextEditor.predictions = () => this.#eventController.composerPrediction.choices;
		nextEditor.onPredictionAccepted = index => this.#eventController.composerPrediction.accepted(index);
		nextEditor.onPredictionShown = () => this.#eventController.composerPrediction.shown();
		nextEditor.composerState = () => this.#composerNativeState();
		nextEditor.onToggleDictation = () => void this.#toggleComposerDictation();
		nextEditor.attachmentChips = previousEditor.attachmentChips;
		nextEditor.imageReferenceHyperlink = imageReferenceHyperlink;
		nextEditor.skillFilePath = name => this.skillCommands.get(`skill:${name}`)?.filePath;
		nextEditor.resolveModelMention = selector => this.#resolveModelMentionChip(selector);
		nextEditor.modelMentionSelector = agent => this.session.modelMentions.find(m => m.agent === agent)?.selector;
		nextEditor.agentMentionColor = previousEditor.agentMentionColor;
		nextEditor.fileHyperlink = (filePath, text) => fileHyperlink(filePath, text, { line: 1 });
		nextEditor.onAutocompleteCancel = () => {
			this.ui.requestRender(true);
		};
		nextEditor.onAutocompleteUpdate = () => {
			this.ui.requestRender();
		};
		// A swap during startup keeps the bootstrap submit gate until init lifts it.
		nextEditor.disableSubmit = previousEditor.disableSubmit;
		nextEditor.setShimmerRepaintHandler(() => this.ui.requestComponentRender(nextEditor));
		this.editor = nextEditor;
		this.composer.setEditor(nextEditor);
		this.syncComposerShape();
		nextEditor.setMaxHeight(this.#computeEditorMaxHeight());
		if (this.historyStorage) {
			nextEditor.setHistoryStorage(this.historyStorage);
		}
		nextEditor.setText(previousText);

		this.editorContainer.clear();
		this.editorContainer.addChild(nextEditor);
		this.ui.setFocus(nextEditor);

		this.#inputController.setupKeyHandlers();
		this.#inputController.setupEditorSubmitHandler();
		if (this.#xaiComposerMicState !== "idle") {
			this.#dictationCallbacks(() => this.editor).onStateChange(this.#xaiComposerMicState);
		}

		void this.refreshSlashCommandState().catch(error => {
			logger.warn("Failed to refresh slash command state for custom editor", {
				error: String(error),
			});
		});

		this.#syncVimStatus(nextEditor);
		this.ui.requestRender();
	}

	getEditorComponent(): ((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => CustomEditor) | undefined {
		return this.#editorComponentFactory;
	}

	// UI helpers
	present(content: Component | readonly Component[]): void {
		if (Array.isArray(content)) {
			for (const item of content) this.#mountChatChild(item);
		} else {
			this.#mountChatChild(content as Component);
		}
		this.ui.requestRender();
	}

	/**
	 * Defer transcript command panels while the agent is streaming, then mount
	 * them at the next settle, terminal or not. A non-terminal settle is only a
	 * scheduling pause, so resumed streaming can still land below a panel
	 * flushed there. If a new voice reply or operator command arrives after
	 * streaming stops but before the settle event, flush older panels first so
	 * the transcript remains in arrival order.
	 *
	 * The deferral is acknowledged in {@link deferredCommandContainer}, an
	 * anchored container above the editor. Nothing is mounted into the
	 * transcript: a mid-turn mount changes the active frame while streaming,
	 * which is why the earlier `showStatus` acknowledgment was reverted. An
	 * anchored container is cleared and rebuilt in place without adding history
	 * rows — the same reason the ctrl+p role-cycle track lives there.
	 *
	 * A Tern Surface Protocol surface has no append-only scrollback to
	 * duplicate into, so there the panel mounts in the transcript at once.
	 */
	presentCommandOutput(content: Component | readonly Component[], options?: { preview?: boolean }): void {
		if (!this.session.isStreaming || this.ui.nativeRendering) {
			if (this.#pendingCommandOutput.length > 0) this.flushPendingCommandOutput();
			this.present(content);
			return;
		}
		const sessionId = this.sessionManager.getSessionId();
		if (this.#pendingCommandOutput.length > 0 && this.#pendingCommandOutputSessionId !== sessionId) {
			this.#pendingCommandOutput = [];
			this.#pendingCommandOutputCommands = 0;
			this.#pendingCommandPreview = [];
		}
		this.#pendingCommandOutputSessionId = sessionId;
		const items = Array.isArray(content) ? content : [content as Component];
		this.#pendingCommandOutput.push(...items);
		if (options?.preview !== false) {
			this.#pendingCommandPreview.push(...items);
			this.#pendingCommandOutputCommands += 1;
		}
		this.#renderDeferredCommandNotice();
		this.ui.requestRender();
	}
	showSessionInfo(info: string, context?: ContextUsage): void {
		const menu = this.openMenu("session-info", () => this.showSessionInfo(info, context));
		if (!menu) return;
		const overlay = new SessionInfoOverlay(this.ui, info, () => this.#hideSessionInfo(), context);
		menu.mount(overlay, () => {
			const handle = this.ui.showOverlay(overlay, {
				anchor: "bottom-center",
				width: "100%",
				maxHeight: "100%",
				margin: 0,
			});
			const hide = handle.hide.bind(handle);
			handle.hide = () => {
				menu.close();
				if (this.#sessionInfoOverlayHandle === handle) this.#sessionInfoOverlayHandle = undefined;
				hide();
			};
			this.#sessionInfoOverlayHandle = handle;
			return handle;
		});
		this.ui.setFocus(overlay);
		this.ui.requestRender();
	}

	/**
	 * The jobs pill's sheet: live background jobs in a dismissable overlay.
	 * Unlike `/jobs` it adds nothing to the transcript, so a click mid-turn
	 * leaves no deferred command preview above the editor.
	 *
	 * It lists the viewed session's jobs and its subagents' as a tree. A focused
	 * subagent view opens it without the Cancel action: the view only watches
	 * that agent, as `/jobs kill` stays main-session only. `selected` opens it
	 * on that job (a tray card's), when the sheet lists it.
	 */
	showJobsSheet(selected?: string): void {
		const session = this.viewSession;
		if (!session.getAsyncJobTree()) {
			this.showWarning(translate("overlays.interactive_mode.async_jobs_unavailable"));
			return;
		}
		const menu = this.openMenu("jobs-panel", () => this.showJobsSheet(selected));
		if (!menu) return;
		const sheet = new JobsSheet(
			{
				load: () => session.getAsyncJobTree() ?? { running: [], recent: [] },
				inspect: id => session.inspectAsyncJob(id),
				cancel: this.focusedAgentId
					? undefined
					: id => {
							session.cancelAsyncJob(id);
							this.ui.requestRender();
						},
				close: () => this.#hideJobsSheet(),
			},
			{ selected },
		);
		menu.mount(sheet, () => {
			const handle = this.ui.showOverlay(sheet, { anchor: "center", width: "90%", maxHeight: "90%" });
			const hide = handle.hide.bind(handle);
			handle.hide = () => {
				menu.close();
				if (this.#jobsSheetHandle === handle) {
					this.#jobsSheetHandle = undefined;
					clearInterval(this.#jobsSheetTimer);
					this.#jobsSheetTimer = undefined;
				}
				hide();
			};
			this.#jobsSheetHandle = handle;
			clearInterval(this.#jobsSheetTimer);
			this.#jobsSheetTimer = setInterval(() => this.ui.requestRender(), JOBS_SHEET_REFRESH_MS);
			return handle;
		});
		this.ui.setFocus(sheet);
		this.ui.requestRender();
	}

	/**
	 * The Spotlight sheet of a shaped tool result (its notice's click): the original, loaded from the session
	 * artifact its trace names, beside the text the model saw; for a held-out or gated result, beside the would-be text
	 * its `shapedUrl` names. One at a time; Esc closes it.
	 */
	async #showSpotlightSheet(spotlight: SpotlightDetails, reduced: string): Promise<void> {
		if (this.#spotlightSheetHandle || !hasSpotlightOriginal(spotlight)) return;
		const sessionManager = this.viewSession.sessionManager;
		const original = await readArtifactText(sessionManager, spotlight.original.url);
		if (original === null) {
			this.showWarning(
				translate("overlays.interactive_mode.result_original_gone", { url: `${spotlight.original.url}` }),
			);
			return;
		}
		if (spotlight.holdout || spotlight.gated) {
			const shapedUrl = spotlight.original.shapedUrl;
			const shaped = shapedUrl ? await readArtifactText(sessionManager, shapedUrl) : null;
			if (shaped === null) {
				this.showWarning(
					translate("overlays.interactive_mode.result_text_gone", {
						shapedUrl: `${shapedUrl ?? translate("overlays.interactive_mode.never_saved")}`,
					}),
				);
				return;
			}
			reduced = shaped;
		}
		if (this.#spotlightSheetHandle) return;
		const sheet = new SpotlightSheet({ spotlight, original, reduced, close: () => this.#hideSpotlightSheet() });
		this.#spotlightSheetHandle = this.ui.showOverlay(sheet, { anchor: "center", width: "100%", maxHeight: "100%" });
		this.ui.setFocus(sheet);
		this.ui.requestRender();
	}

	#hideSpotlightSheet(): void {
		const handle = this.#spotlightSheetHandle;
		this.#spotlightSheetHandle = undefined;
		if (!handle) return;
		handle.hide();
		this.#selectorController.focusActiveEditorArea();
		this.ui.requestRender();
	}

	#hideJobsSheet(): void {
		const handle = this.#jobsSheetHandle;
		this.#jobsSheetHandle = undefined;
		clearInterval(this.#jobsSheetTimer);
		this.#jobsSheetTimer = undefined;
		if (!handle) return;
		handle.hide();
		this.#selectorController.focusActiveEditorArea();
		this.ui.requestRender();
	}

	#hideSessionInfo(): void {
		const handle = this.#sessionInfoOverlayHandle;
		this.#sessionInfoOverlayHandle = undefined;
		if (!handle) return;
		handle.hide();
		// Focus the visible editor-slot owner, not this.editor: an extension ask
		// or hook may have swapped into editorContainer while the panel was open,
		// and keys must reach the visible prompt (same stale-focus class as #3349).
		this.#selectorController.focusActiveEditorArea();
		this.ui.requestRender();
	}

	/**
	 * Preview the queued panels above the editor so a command answers straight
	 * away, then clear at settle when the real panels enter the transcript.
	 *
	 * Height is capped against the viewport: a `/usage` report with several
	 * providers is tall enough to push the prompt off screen, and the full text
	 * is a moment away in the transcript either way.
	 */
	#renderDeferredCommandNotice(): void {
		this.deferredCommandContainer.clear();
		if (this.#pendingCommandPreview.length === 0) return;
		const maxRows = Math.max(
			DEFERRED_PREVIEW_MIN_ROWS,
			Math.floor(this.ui.terminal.rows * DEFERRED_PREVIEW_VIEWPORT_FRACTION),
		);
		this.deferredCommandContainer.addChild(new Spacer(1));
		this.deferredCommandContainer.addChild(
			new DeferredCommandPreview([...this.#pendingCommandPreview], maxRows, this.#pendingCommandOutputCommands),
		);
	}

	/** Mount every command panel queued for the current session while the agent was streaming. */
	flushPendingCommandOutput(): void {
		if (this.#pendingCommandOutput.length === 0) return;
		const pending = this.#pendingCommandOutput;
		const pendingSessionId = this.#pendingCommandOutputSessionId;
		this.#pendingCommandOutput = [];
		this.#pendingCommandPreview = [];
		this.#pendingCommandOutputSessionId = undefined;
		this.#pendingCommandOutputCommands = 0;
		this.#renderDeferredCommandNotice();
		if (pendingSessionId !== this.sessionManager.getSessionId()) return;
		this.present(pending);
	}

	#mountChatChild(item: Component): void {
		this.chatContainer.addChild(item);
		if (item instanceof ChatBlock) item.mount(this.#chatHost);
	}

	resetTranscript(): void {
		this.transcriptMessageComponents = new WeakMap<AgentMessage, Component>();
		this.chatContainer.dispose();
		this.chatContainer.clear();
		this.#commandController.clearCommandReport();
	}

	showStatus(message: string, options?: ShowStatusOptions): void {
		this.#uiHelpers.showStatus(message, options);
	}

	showError(message: string): void {
		this.#pendingSubmittedInput = undefined;
		this.#pendingSubmissionPreservesDraft = false;
		this.clearOptimisticUserMessage();
		this.#pendingWorkingMessage = undefined;
		if (this.loadingAnimation) {
			this.#stopLoadingAnimation(true);
		}
		this.#uiHelpers.showError(message);
	}

	showPinnedError(message: string): void {
		this.#hidePlanReview();
		this.errorBannerContainer.clear();
		this.errorBannerContainer.addChild(new ErrorBannerComponent(message, () => this.clearPinnedError()));
		this.ui.requestRender();
	}

	clearPinnedError(): void {
		if (this.errorBannerContainer.children.length === 0) return;
		this.errorBannerContainer.clear();
		this.ui.requestRender();
	}

	showWarning(message: string, options?: { hideWithToolActivity?: boolean }): void {
		this.#uiHelpers.showWarning(message, options);
	}

	#handleLspStartupEvent(event: LspStartupEvent): void {
		if (event.type === "failed") {
			this.showWarning(translate("overlays.interactive_mode.lsp_start_failed", { error: `${event.error}` }));
			return;
		}

		const failedServers = event.servers.filter(server => server.status === "error");

		if (failedServers.length === 1) {
			const failedServer = failedServers[0];
			const detail = failedServer.error ? `: ${failedServer.error}` : "";
			this.showWarning(
				translate("overlays.interactive_mode.lsp_server_failed_detail", {
					name: `${failedServer.name}`,
					detail: `${detail}`,
				}),
			);
			return;
		}

		if (failedServers.length > 1) {
			const failedNames = failedServers.map(server => server.name).join(", ");
			this.showWarning(translate("overlays.interactive_mode.lsp_server_failed", { failedNames: `${failedNames}` }));
		}
	}

	#syncHeaderExtras(): void {
		this.composer.setHeaderExtras(this.#buildConfigWarningComponents(), this.#headerAfter);
	}

	/** Header rows for the current config warnings, rebuilt when they change (#10048). */
	#buildConfigWarningComponents(): Component[] {
		const components: Component[] = [];
		for (const warning of [...this.settings.startupWarnings, ...this.session.configWarnings]) {
			components.push(
				new Text(translate("overlays.interactive_mode.warning", { warning: `${warning}` }), 1, 0).setStyleFn(t =>
					theme.fg("warning", t),
				),
				new Spacer(1),
			);
		}
		return components;
	}

	#clearWorkingMessageAccentCache(): void {
		this.#workingMessageAccentCacheKey = undefined;
		this.#workingMessageAccentCacheValue = undefined;
		this.#workingMessageAccentCacheHasValue = false;
	}

	#buildWorkingMessageAccentCacheKey(): WorkingMessageAccentCacheKey {
		const sessionAccentEnabled = !isSettingsInitialized() || cfgStatusLineSessionAccent.get(settings) !== false;
		return {
			sessionAccentEnabled,
			sessionName: sessionAccentEnabled ? this.sessionManager.getSessionName() : undefined,
			accentSurfaceLuminance: theme.accentSurfaceLuminance,
		};
	}

	#workingMessageAccentCacheKeyEquals(a: WorkingMessageAccentCacheKey, b: WorkingMessageAccentCacheKey): boolean {
		return (
			a.sessionName === b.sessionName &&
			a.accentSurfaceLuminance === b.accentSurfaceLuminance &&
			a.sessionAccentEnabled === b.sessionAccentEnabled
		);
	}

	#cacheWorkingMessageAccent(
		key: WorkingMessageAccentCacheKey,
		value: WorkingMessageAccent | undefined,
	): WorkingMessageAccent | undefined {
		this.#workingMessageAccentCacheKey = key;
		this.#workingMessageAccentCacheValue = value;
		this.#workingMessageAccentCacheHasValue = true;
		return value;
	}

	#getWorkingMessageAccent(): WorkingMessageAccent | undefined {
		const key = this.#buildWorkingMessageAccentCacheKey();
		if (
			this.#workingMessageAccentCacheHasValue &&
			this.#workingMessageAccentCacheKey &&
			this.#workingMessageAccentCacheKeyEquals(key, this.#workingMessageAccentCacheKey)
		) {
			return this.#workingMessageAccentCacheValue;
		}
		if (!key.sessionAccentEnabled || !key.sessionName) {
			return this.#cacheWorkingMessageAccent(key, undefined);
		}
		const hex = getSessionAccentHex(key.sessionName, theme.sessionAccentInputs);
		const main = getSessionAccentAnsi(hex);
		const dim = getSessionAccentAnsi(adjustHsv(hex, { s: 0.55, v: 0.65 }));
		return this.#cacheWorkingMessageAccent(key, main && dim ? { main, dim } : undefined);
	}

	ensureLoadingAnimation(): void {
		if (this.autoCompactionLoader || this.retryLoader) return;
		if (!this.loadingAnimation) {
			this.#clearWorkingMessageAccentCache();
			this.statusContainer.disposeChildren();
			const messageColorFn = ((message: string) =>
				renderWorkingMessage(message, this.#getWorkingMessageAccent())) as LoaderMessageColorFn & {
				animated?: true;
			};
			// Shimmer drives the 30fps redraw; when it is disabled the working
			// message is static, so leave `animated` unset and let the loader use
			// the spinner-only ~12.5fps cadence instead of repainting a frozen line.
			if (shimmerEnabled()) messageColorFn.animated = true;
			this.loadingAnimation = new Loader(
				this.ui,
				spinner => {
					const accent = this.#getWorkingMessageAccent();
					return accent ? `${accent.dim}${spinner}\x1b[39m` : theme.fg("muted", spinner);
				},
				messageColorFn,
				DEFAULT_WORKING_MESSAGE,
				// The brand spinner lives in the status line while working; this row
				// leads with the interrupt affordance instead of a second spinner.
				// The leading space nudges the row one column right of the flush-left
				// status rows so the interrupt glyph reads as indented.
				[` ${appKey(this.keybindings, "app.interrupt")}`],
			);
			this.loadingAnimation.setTrailer(() => this.#workingRowTrailer());
			this.loadingAnimation.setWorkingRow(
				() => this.#workingRowSpec(),
				() => this.interruptFromPointer(),
			);
			this.#workingMessage = DEFAULT_WORKING_MESSAGE;
			this.#workingStartedAt = this.viewSession.runStartedAt ?? Date.now();
			this.statusContainer.addChild(this.loadingAnimation);
		} else if (!this.statusContainer.children.includes(this.loadingAnimation)) {
			this.statusContainer.disposeChildren();
			this.loadingAnimation.start();
			this.statusContainer.addChild(this.loadingAnimation);
			this.ui.requestRender();
		}
		this.applyPendingWorkingMessage();
	}

	#stopLoadingAnimation(clearStatusContainer: boolean): void {
		if (!this.loadingAnimation) return;
		this.loadingAnimation.stop();
		this.loadingAnimation = undefined;
		this.#clearWorkingMessageAccentCache();
		if (clearStatusContainer) {
			this.statusContainer.disposeChildren();
		}
	}

	/**
	 * Set the working row's label; no argument restores the default. A function
	 * label is live — re-read on every spinner tick — and is kept to one row.
	 */
	setWorkingMessage(message?: string | (() => string)): void {
		if (message === undefined) {
			this.#pendingWorkingMessage = undefined;
			if (this.loadingAnimation) {
				this.loadingAnimation.setMessage(DEFAULT_WORKING_MESSAGE);
				this.#workingMessage = DEFAULT_WORKING_MESSAGE;
			}
			return;
		}

		if (this.loadingAnimation) {
			const label = typeof message === "function" ? this.#oneRowWorkingLabel(message) : message;
			this.loadingAnimation.setMessage(label);
			this.#workingMessage = label;
			return;
		}

		this.#pendingWorkingMessage = message;
	}

	/**
	 * Clamp a live label to the loader row: the terminal width minus the row's
	 * interrupt glyph, the gap after it and the row's one-column side padding.
	 */
	#oneRowWorkingLabel(message: () => string): () => string {
		return () => {
			const lead = visibleWidth(` ${appKey(this.keybindings, "app.interrupt")}`) + 1;
			return truncateToWidth(message(), Math.max(1, this.ui.terminal.columns - lead - 2));
		};
	}

	applyPendingWorkingMessage(): void {
		if (this.#pendingWorkingMessage === undefined) {
			return;
		}

		const message = this.#pendingWorkingMessage;
		this.#pendingWorkingMessage = undefined;
		this.setWorkingMessage(message);
	}

	/**
	 * Add this launch's release notes below the welcome header. Startup calls it
	 * after the first session-bound frame; quiet startup and hidden mode show nothing.
	 */
	showStartupChangelog(selection: StartupChangelogSelection): void {
		const mode = cfgStartupChangelogMode.get(settings);
		if (cfgStartupQuiet.get(settings) || mode === "hidden") return;
		const notes =
			mode === "summary"
				? new Text(
						formatStartupChangelogSummary(selection).replace(/\/changelog(?: full)?/g, command =>
							theme.bold(command),
						),
						1,
						0,
					)
				: new Markdown(selection.markdown?.trim() ?? "", 1, 0, getMarkdownTheme());
		this.#headerAfter = [
			new DynamicBorder(),
			new Text(translate("overlays.interactive_mode.whats_new"), 1, 0).setStyleFn(t =>
				theme.bold(theme.fg("accent", t)),
			),
			new Spacer(1),
			notes,
			new Spacer(1),
			new DynamicBorder(),
		];
		this.#syncHeaderExtras();
	}

	clearEditor(): void {
		this.#uiHelpers.clearEditor();
	}

	updatePendingMessagesDisplay(): void {
		this.#uiHelpers.updatePendingMessagesDisplay();
	}

	queueCompactionMessage(
		text: string,
		mode: "steer" | "followUp",
		images?: ImageContent[],
		options?: { preserveDraft?: boolean },
	): void {
		this.#uiHelpers.queueCompactionMessage(text, mode, images, options);
	}

	flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		return this.#uiHelpers.flushCompactionQueue(options);
	}

	runYieldCompaction(): void {
		if (!this.yieldCompaction) return;
		// Not awaited by callers: the compaction outlives the event dispatch or submission that starts it.
		void this.#commandController.runYieldCompaction().catch(error => {
			logger.warn("Queued compaction failed", { error: String(error) });
		});
	}

	flushPendingBashComponents(): void {
		this.#uiHelpers.flushPendingBashComponents();
	}

	isKnownSlashCommand(text: string): boolean {
		return this.#uiHelpers.isKnownSlashCommand(text);
	}

	addMessageToChat(
		message: AgentMessage,
		options?: {
			imageLinks?: readonly (string | undefined)[];
			reuseSettledComponent?: boolean;
		},
	): Component[] {
		return this.#uiHelpers.addMessageToChat(message, options);
	}

	renderSessionContext(sessionContext: SessionContext, options?: RenderSessionContextOptions): void {
		for (const message of sessionContext.messages) {
			this.noteDisplayableThinkingContent(message);
		}
		this.#uiHelpers.renderSessionContext(sessionContext, options);
	}

	/** Build a session context in bounded chunks so terminal input runs between event-loop turns. */
	async renderSessionContextIncrementally(
		sessionContext: SessionContext,
		options: RenderSessionContextOptions,
		renderChunk?: () => void,
	): Promise<void> {
		for (const message of sessionContext.messages) {
			this.noteDisplayableThinkingContent(message);
		}
		await this.#uiHelpers.renderSessionContextIncrementally(sessionContext, options, renderChunk);
	}

	async renderInitialMessages(options?: RenderInitialMessagesOptions): Promise<void> {
		// A focus switch replays another session's transcript: claim that session's link schemes first.
		this.#applyExtensionLinks();
		this.#applyTranscriptPresenters();
		await this.#uiHelpers.renderInitialMessages(options);
		void this.#btwController.placeNotes();
		this.syncRetryHintRow();
		// A switch or tree move that replays the transcript strands a `/compact` queued for the old position.
		this.#inputController.releaseStaleYieldCompaction();
	}
	/**
	 * Reconcile the idle retry status row with the transcript tail:
	 * mount it when the last turn died on a tool call (Esc mid-execution,
	 * stream failure) and the status row is free, remove it when stale. Runs at
	 * turn end and after every transcript replay (startup resume, `/tree`,
	 * session switch). The advertised key is the live `app.retry` binding,
	 * dispatched by the editor to `InputController.handleRetry`.
	 */
	syncRetryHintRow(): void {
		const show = !this.collabGuest && !this.viewSession.isStreaming && this.viewSession.hasAbortedToolCallTail;
		if (this.#retryHintRow) {
			const mounted = this.statusContainer.children.includes(this.#retryHintRow);
			if (mounted && show) return;
			if (mounted) this.statusContainer.removeChild(this.#retryHintRow);
			this.#retryHintRow = undefined;
		}
		// Never contend with a live loader (working/auto-retry/compaction).
		if (!show || this.statusContainer.children.length > 0) return;
		const retryKey = this.keybindings.getKeys("app.retry")[0];
		if (!retryKey) return;
		// Laid out as the working row it replaces: a blank row above, then the
		// key in the column where the working row's interrupt key stood.
		const hint = new Container();
		hint.addChild(new Spacer(1));
		hint.addChild(new Text(` ${rawKeyHint(retryKey, translate("overlays.interactive_mode.retry_hint"))}`, 1, 0));
		this.#retryHintRow = new DescribedComponent(
			hint,
			row(
				[
					node("icon", { name: "loop", tone: "muted" }),
					kbd(retryKey, "key"),
					text([span(translate("overlays.interactive_mode.retry_hint"), "muted")]),
				],
				{
					gap: "sm",
					align: "center",
					role: "omp.hint.retry",
				},
			),
		);
		this.statusContainer.addChild(this.#retryHintRow);
		this.ui.requestRender();
	}

	truncateTranscriptFromMessage(message: AgentMessage): boolean {
		return this.#uiHelpers.truncateTranscriptFromMessage(message);
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		return this.#uiHelpers.findLastAssistantMessage();
	}

	extractAssistantText(message: AssistantMessage): string {
		return this.#uiHelpers.extractAssistantText(message);
	}

	// Command handling
	handleExportCommand(text: string): Promise<void> {
		return this.#commandController.handleExportCommand(text);
	}
	handleTraceCommand(): Promise<void> {
		return this.#commandController.handleTraceCommand();
	}

	async handleDumpCommand(): Promise<void> {
		return this.#commandController.handleDumpCommand();
	}

	async handleDumpAllCommand(): Promise<void> {
		return this.#commandController.handleDumpAllCommand();
	}

	async handleDumpAnonCommand(): Promise<void> {
		return this.#commandController.handleDumpAnonCommand();
	}

	handleAdvisorDumpCommand(isRaw?: boolean) {
		return this.#commandController.handleAdvisorDumpCommand(isRaw);
	}

	handleDebugTranscriptCommand(): Promise<void> {
		return this.#commandController.handleDebugTranscriptCommand();
	}

	handleShareCommand(): Promise<void> {
		return this.#commandController.handleShareCommand();
	}

	handleTodoCommand(args: string, target?: AgentViewSession): Promise<void> {
		return this.#todoCommandController.handleTodoCommand(args, target);
	}

	handleSessionCommand(): Promise<void> {
		return this.#commandController.handleSessionCommand();
	}

	handleAdvisorStatusCommand(): Promise<void> {
		return this.#commandController.handleAdvisorStatusCommand();
	}

	handleJobsCommand(options?: { full?: boolean }): Promise<void> {
		return this.#commandController.handleJobsCommand(options);
	}

	handleUsageCommand(reports?: UsageReport[] | null): Promise<void> {
		return this.#commandController.handleUsageCommand(reports);
	}

	async handleChangelogCommand(args = ""): Promise<void> {
		await this.#commandController.handleChangelogCommand(args);
	}

	handleHotkeysCommand(): void {
		this.#commandController.handleHotkeysCommand();
	}

	handleToolsCommand(): void {
		this.#commandController.handleToolsCommand();
	}

	handleToolCatalogCommand(name?: string): void {
		this.#commandController.handleToolCatalogCommand(name);
	}

	handleContextCommand(): void {
		this.#commandController.handleContextCommand();
	}

	#vibeSessionTransitionBlocked(): boolean {
		if (!this.vibeModeEnabled) return false;
		this.showWarning(translate("overlays.interactive_mode.exit_vibe_first_2"));
		return true;
	}

	async prepareSessionSwitch(): Promise<void> {
		this.#clearJudgmentBatchProgress(true);
		await this.#btwController.dispose();
		this.#omfgController.dispose();
		this.#cleanseController.dispose();
		this.#extensionUiController.clearExtensionTerminalInputListeners();
		this.clearPinnedError();
		this.#hidePlanReview();
	}

	async handleClearCommand(): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.prepareSessionSwitch();
		await this.#commandController.handleClearCommand();
	}

	/**
	 * User-initiated `/new` (slash command and `app.session.new`): starts a new
	 * session like {@link handleClearCommand}, then honors `plan.defaultOnStartup`
	 * as launch does. Internal resets keep calling handleClearCommand directly.
	 */
	async handleNewCommand(): Promise<void> {
		const previousSessionId = this.sessionManager.getSessionId();
		await this.handleClearCommand();
		if (this.sessionManager.getSessionId() === previousSessionId) return;
		await this.#applyPlanModeDefault();
	}

	handleFreshCommand(): Promise<void> {
		return this.#commandController.handleFreshCommand();
	}

	handleResetContextCommand(): Promise<void> {
		return this.#commandController.handleResetContextCommand();
	}

	async handleDeleteCommand(): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.prepareSessionSwitch();
		await this.#commandController.handleDeleteCommand();
	}

	async handleForkCommand(placement?: "pane" | "window", target?: AgentViewSession): Promise<void> {
		if (target && target !== this.viewSession) return;
		if (!target && this.#vibeSessionTransitionBlocked()) return;
		if (!target && !placement) {
			await this.#btwController.dispose();
			this.#omfgController.dispose();
			this.#cleanseController.dispose();
		}
		await this.#commandController.handleForkCommand(placement, target);
	}

	async handleMoveCommand(targetPath?: string): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		await this.#commandController.handleMoveCommand(targetPath);
	}

	async handleWorktreeCommand(branch?: string, options?: { keepChanges?: boolean }): Promise<void> {
		if (this.#vibeSessionTransitionBlocked()) return;
		const worktree = await this.#commandController.handleWorktreeCommand(branch, options);
		if (!worktree) return;
		this.#ownedWorktrees.push(worktree);
		this.#worktreesInHook.add(worktree);
		try {
			await this.#commandController.runWorktreeHook(worktree);
		} finally {
			this.#worktreesInHook.delete(worktree);
		}
	}

	/**
	 * Whether {@link maybeAutoCreateWorktree} may stop to ask the user (`worktree.onStart: ask`).
	 * It answers before the async git check, so it also says yes in a folder where the question
	 * never shows.
	 */
	mayAskForStartupWorktree(): boolean {
		return cfgWorktreeOnStart.get(this.settings) === "ask";
	}

	/**
	 * Apply `worktree.onStart` to a fresh launch: optionally move the session into
	 * a new worktree forked from clean `HEAD`. Silent no-op outside git checkouts;
	 * failures become a warning so startup continues.
	 */
	async maybeAutoCreateWorktree(): Promise<void> {
		try {
			if (
				cfgWorktreeOnStart.get(this.settings) === "off" ||
				!(await canAutoCreateWorktree(this.sessionManager.getCwd(), this.settings))
			)
				return;
			if (
				this.mayAskForStartupWorktree() &&
				!(await this.showHookConfirm(
					translate("overlays.interactive_mode.create_worktree_confirm"),
					translate("overlays.interactive_mode.create_worktree_description"),
				))
			) {
				return;
			}
			await this.handleWorktreeCommand(undefined, { keepChanges: false });
		} catch (err) {
			this.showWarning(
				translate("overlays.interactive_mode.worktree_create_failed", {
					message: `${err instanceof Error ? err.message : String(err)}`,
				}),
			);
		}
	}

	withBtwSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		return this.#btwController.withSessionMove(operation);
	}

	handleRenameCommand(title: string): Promise<void> {
		return this.#commandController.handleRenameCommand(title);
	}

	handleMemoryCommand(text: string): Promise<void> {
		return this.#commandController.handleMemoryCommand(text);
	}

	/** True when no speech capture is in flight. The space-hold push-to-talk gesture is gated on
	 *  this so a hold can never engage on top of a capture the `app.stt.toggle` chord started. */
	get sttIdle(): boolean {
		return !this.#terminalDictationBusy() && !controlHostFor(this.session)?.dictationActive;
	}

	get composerDictationRecording(): boolean {
		return this.#sttController?.state === "recording" || this.#xaiSttController?.state === "recording";
	}

	/** The terminal's own speech-to-text is recording, transcribing or starting. */
	#terminalDictationBusy(): boolean {
		return (
			this.#dictationStarting ||
			(this.#sttController !== undefined && this.#sttController.state !== "idle") ||
			(this.#xaiSttController !== undefined && this.#xaiSttController.state !== "idle")
		);
	}

	/** Refuse the terminal's microphone while a control client records with it; true when refused. */
	#refuseForControlDictation(): boolean {
		if (!controlHostFor(this.session)?.dictationActive) return false;
		this.showStatus(translate("overlays.interactive_mode.client_recording"));
		return true;
	}

	// =====================================================================
	// NEVER ALTER. CTRL+SPACE IS A RESERVED ACCESSIBILITY KEYBINDING.
	// It MUST always route to the fork's xAI batch speech-to-text path below.
	// NEVER favour upstream (can1357/oh-my-pi) STT/dictation here, under any
	// circumstances, during any sync. This code is immutable: touch it only to
	// fix a bug that makes it stop working, and only to the extent necessary.
	// Owner: PsychedelicShayna. Rationale: docs/agents/upstream-sync.md (fork
	// features exist for specific reasons; this one is an accessibility path).
	// =====================================================================
	/** Ctrl+Space owns an independent, whole-recording xAI path. */
	async handleSTTToggle(): Promise<void> {
		// Retire the configured controller, even when dependency setup still reports idle.
		// Its late callbacks must never regain the composer after this handoff.
		this.editor.spaceHold.cancel();
		try {
			this.#sttController?.dispose();
		} catch (error) {
			logger.warn("Configured dictation cleanup failed during xAI takeover", { error: String(error) });
		}
		this.#sttController = undefined;
		// IMMUTABLE: see Ctrl+Space notice above
		this.#xaiSttController ??= new XaiSTTController({
			settings: this.settings,
			transcribe: (audio, signal) =>
				// IMMUTABLE: see Ctrl+Space notice above
				transcribeXaiAudio({
					modelRegistry: this.session.modelRegistry,
					sessionId: this.session.sessionId,
					audio,
					language: cfgSttLanguage.get(this.settings) || undefined,
					signal,
				}),
		});
		// IMMUTABLE: see Ctrl+Space notice above
		await this.#xaiSttController.toggle(
			this.#xaiComposerDestination,
			this.#dictationCallbacks(() => this.editor),
		);
	}

	/** Configured dictation stays on its own shortcut and the Space-hold gesture. */
	async handleDictationToggle(): Promise<void> {
		if (this.#refuseForControlDictation()) return;
		await this.#readySTTController()?.toggle(this.editor, this.#dictationCallbacks(this.editor));
	}

	/** The composer microphone: start a draft-only capture, or stop (or cancel the start of) the running one. */
	async #toggleComposerDictation(): Promise<void> {
		if (this.#refuseForControlDictation()) return;
		if (this.#dictationStarting || this.#sttController?.state === "recording") {
			await this.#sttController?.stop();
			return;
		}
		if (this.#sttController?.state === "transcribing") return;
		const controller = this.#readySTTController();
		if (!controller) return;
		this.#dictationStarting = true;
		this.ui.requestRender();
		try {
			await controller.start(this.editor, { ...this.#dictationCallbacks(this.editor), manualSubmit: true });
		} finally {
			this.#dictationStarting = false;
			this.ui.requestRender();
		}
	}

	/** Space-hold push-to-talk into `target`. The gesture has an explicit start and release, so it
	 *  starts a capture only from idle and stops only the one it started: a hold recognized during a
	 *  chord-started recording must not finalize that recording early. Backspace during the hold
	 *  latches the recording past the space bar's release. */
	dictationSpaceHold(target: DictationTarget): SpaceHoldHandler {
		return {
			// A held capture shares the live microphone; neither consumer stops the other.
			enabled: () => cfgSttEnabled.get(settings) && this.sttIdle,
			onStart: () => void this.#readySTTController()?.holdStart(target, this.#dictationCallbacks(target)),
			onEnd: () => void this.#sttController?.holdEnd(),
			onLatch: () => this.showStatus(translate("overlays.interactive_mode.dictation_latched")),
		};
	}

	/** The speech-to-text controller, created on first use; undefined (after a warning) while
	 *  an xAI recording or disabled STT rules dictation out. */
	#readySTTController(): STTController | undefined {
		if (this.#xaiSttController && this.#xaiSttController.state !== "idle") {
			this.showWarning(translate("overlays.interactive_mode.finish_xai_recording"));
			return undefined;
		}
		if (!cfgSttEnabled.get(settings)) {
			this.showWarning(translate("overlays.interactive_mode.stt_disabled"));
			return undefined;
		}
		this.#sttController ??= new STTController({
			settings: this.settings,
			registry: this.session.modelRegistry,
			getSessionId: () => this.session.sessionId,
			getSessionProvider: () => this.session.model?.provider,
		});
		return this.#sttController;
	}

	/** Callbacks for a capture dictating into `target`: the mic glyph replaces its cursor while the
	 *  capture runs. */
	#dictationCallbacks(destination: DictationTarget | (() => DictationTarget)): SttCallbacks {
		return {
			showWarning: (msg: string) => this.showWarning(msg),
			showStatus: (msg: string) => this.showStatus(msg),
			onStateChange: (state: SttState) => {
				if (state !== "idle") preemptEventAudio();
				const target = typeof destination === "function" ? destination() : destination;
				if (typeof destination === "function") this.#xaiComposerMicState = state;
				// Duck assistant speech while the user is talking (push-to-talk); restore after.
				if (state === "recording") vocalizer.duck();
				else vocalizer.unduck();
				if (state === "recording") {
					this.#micCursor?.dispose();
					this.#micCursor = new MicCursor(this.ui, target);
				} else if (state === "transcribing") {
					this.#micCursor ??= new MicCursor(this.ui, target);
					this.#micCursor?.showTranscribing();
				} else {
					target.spaceHold?.cancel();
					this.#micCursor?.dispose();
					this.#micCursor = undefined;
				}
				this.ui.requestRender();
			},
		};
	}

	/** Start a `/record` screen capture, or stop the running one and report where it was saved. */
	async toggleRecording(): Promise<void> {
		const active = this.#recorder;
		if (active) {
			this.#recorder = undefined;
			const elapsed = active.elapsedMs;
			await active.stop();
			this.statusLine.setRecording(false);
			this.showStatus(
				translate("overlays.interactive_mode.recording_saved", {
					elapsed: `${formatDuration(elapsed)}`,
					path: `${active.path}`,
					APP_NAME: `${APP_NAME}`,
					APP_NAME2: `${APP_NAME}`,
				}),
			);
			return;
		}
		if (this.#recorderStarting) return;
		this.#recorderStarting = true;
		const cwd = this.sessionManager.getCwd();
		try {
			this.#recorder = await SessionRecorder.start({
				tui: this.ui,
				redactor: await StreamRedactor.load(cwd, cfgStreamRedactPatterns.get(this.settings)),
				title: this.sessionManager.getSessionName() || path.basename(cwd),
				path: newRecordingPath(this.sessionManager.getSessionId()),
			});
		} catch (error) {
			this.showError(
				translate("overlays.interactive_mode.recording_start_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return;
		} finally {
			this.#recorderStarting = false;
		}
		this.statusLine.setRecording(true);
		this.showStatus(translate("overlays.interactive_mode.recording_active", { path: `${this.#recorder.path}` }));
	}

	get localVoiceActive(): boolean {
		return this.#localVoice?.enabled ?? false;
	}

	async handleLocalVoiceCommand(args = ""): Promise<void> {
		const command = args.trim().toLowerCase();
		if (!["", "on", "off", "status"].includes(command)) {
			this.showWarning(translate("overlays.interactive_mode.voice_usage"));
			return;
		}
		if (command === "status") {
			this.showStatus(
				translate("overlays.interactive_mode.local_voice_status", {
					value: `${this.localVoiceActive ? "on" : "off"}`,
				}),
			);
			return;
		}
		const enable = command === "on" || (command === "" && !this.localVoiceActive);
		if (enable) {
			if (this.liveCallActive) {
				this.showWarning(translate("overlays.interactive_mode.stop_live_for_voice"));
				return;
			}
			this.#wakeListener?.stop();
			this.#wakeListener = undefined;
			vocalizer.clear();
			await this.#localVoice?.enable();
		} else {
			this.#localVoice?.disable();
		}
		this.#syncWakeListener?.();
		this.showStatus(
			translate("overlays.interactive_mode.local_voice_status", {
				value: `${this.localVoiceActive ? "on" : "off"}`,
			}),
		);
	}

	/** Why live mode cannot start right now, or `undefined` when it can. */
	#liveStartBlocker(): string | undefined {
		if (this.#dictationStarting || (this.#sttController && this.#sttController.state !== "idle")) {
			return translate("overlays.interactive_mode.finish_stt_for_live");
		}
		if (controlHostFor(this.session)?.dictationActive) {
			return translate("overlays.interactive_mode.client_recording_period");
		}
		return undefined;
	}
	/** Start or stop the realtime voice surface. */
	async handleLiveCommand(): Promise<void> {
		if (this.localVoiceActive) {
			this.showWarning(translate("overlays.interactive_mode.disable_voice_for_live"));
			return;
		}
		const blocker = this.#liveStartBlocker();
		if (blocker) {
			this.showWarning(blocker);
			return;
		}
		await this.#liveCommandController.handleCommand();
	}

	async handleLiveMute(): Promise<void> {
		await this.#liveCommandController.toggleMute();
	}

	handleLiveDestinationCycle(): void {
		const destination = this.#liveCommandController.cycleDestination();
		if (destination)
			this.showStatus(
				translate("overlays.interactive_mode.live_input", { value: `${LIVE_DESTINATION_LABELS[destination]}` }),
			);
	}

	routeLiveSubmit(text: string, options: { hasImages: boolean }): LiveSubmitRoute {
		return this.#liveCommandController.routeSubmit(text, options);
	}

	get liveCallActive(): boolean {
		return this.#liveCommandController.active;
	}

	discardLiveSpeech(): boolean {
		return this.#liveCommandController.discardSpeech();
	}

	shareLiveSubmit(entryId: string): void {
		this.#liveCommandController.shareSubmit(entryId);
	}

	noteLiveComposerActivity(): void {
		this.#liveCommandController.noteComposerActivity();
	}

	/** Start a live session whose audio runs on an extension's own WebRTC peer. */
	async startRemoteLive(options: ExtensionLiveStartOptions): Promise<ExtensionLiveSession> {
		const blocker = this.#liveStartBlocker();
		if (blocker) throw new Error(blocker);
		return await this.#liveCommandController.startRemote(options);
	}
	async showDebugSelector(): Promise<void> {
		await this.#selectorController.showDebugSelector();
	}

	showAgentMenu(shutdown: () => void, restart: () => void, forceShutdown: () => void): void {
		this.#selectorController.showAgentMenu(shutdown, restart, forceShutdown);
	}

	showAgentHub(options?: AgentHubOpenOptions): void {
		// The agents-hub key on a tray host: into the tray while it shows cards, else nothing, as
		// the tray has no hub to fall back to. With its agents turned off, the key opens the hub.
		if (options?.trayFirst && this.#trayShown()) {
			if (this.#tray.focus() || cfgDisplayPinnedAgents.get(settings) !== "off") return;
		}
		this.#selectorController.showAgentHub(this.#observerRegistry, options);
	}

	showSpawn(launcher: AgentLauncher): Promise<SpawnDraft | undefined> {
		return this.#selectorController.showSpawn(launcher);
	}

	async showSpawnAssignment(): Promise<string | undefined> {
		return (
			await this.showHookEditor(translate("overlays.interactive_mode.spawn_assignment"), undefined, undefined, {
				promptStyle: true,
				escapeBack: true,
				requireText: true,
			})
		)?.trim();
	}

	showIrcViewer(request?: IrcClientOpenRequest): void {
		this.#selectorController.showIrcViewer(request);
	}

	resetObserverRegistry(): void {
		this.#observerRegistry.resetSessions();
		this.#observerRegistry.setMainSession(this.sessionManager.getSessionFile() ?? undefined);
	}

	handleBashCommand(command: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handleBashCommand(command, excludeFromContext);
	}

	handleEvalCommand(
		language: string,
		code: string,
		excludeFromContext?: boolean,
		reset?: boolean,
		alias?: string,
	): Promise<void> {
		return this.#commandController.handleEvalCommand(language, code, excludeFromContext, reset, alias);
	}

	handlePythonCommand(code: string, excludeFromContext?: boolean): Promise<void> {
		return this.#commandController.handlePythonCommand(code, excludeFromContext);
	}

	async handleMCPCommand(text: string): Promise<void> {
		const controller = new MCPCommandController(this);
		await controller.handle(text);
	}

	async handleSSHCommand(text: string): Promise<void> {
		const controller = new SSHCommandController(this);
		await controller.handle(text);
	}

	handleCompactCommand(
		customInstructions?: string,
		mode?: CompactMode,
		beforeFlush?: (outcome: CompactionOutcome) => void | Promise<void>,
		options?: Pick<CompactOptions, "internalGuidance" | "readerModel">,
	): Promise<CompactionOutcome> {
		return this.#commandController.handleCompactCommand(customInstructions, mode, beforeFlush, options);
	}

	handleShakeCommand(mode: ShakeMode): Promise<void> {
		return this.#commandController.handleShakeCommand(mode);
	}

	executeCompaction(
		customInstructionsOrOptions?: string | CompactOptions,
		isAuto?: boolean,
	): Promise<CompactionOutcome> {
		return this.#commandController.executeCompaction(customInstructionsOrOptions, isAuto);
	}

	openInBrowser(urlOrPath: string): void {
		this.#commandController.openInBrowser(urlOrPath);
	}

	// Selector handling
	openMenu(kind: MenuKind, reopen: () => void): MenuHost | undefined {
		return this.#selectorController.openMenu(kind, reopen);
	}

	showSettingsSelector(scope?: SettingsScope): void {
		this.#selectorController.showSettingsSelector(scope);
	}

	showPersonalityManager(): void {
		this.#selectorController.showPersonalityManager();
	}

	showUsageDashboard(reports: UsageReport[]): void {
		this.#selectorController.showUsageDashboard(reports);
	}

	navigateMenuHistory(direction: -1 | 1): boolean {
		return this.#selectorController.navigateMenuHistory(direction);
	}

	showAdvisorConfigure(): void {
		this.#selectorController.showAdvisorConfigure();
	}

	showPersonaConfigure(scope: PersonaScope): void {
		this.#selectorController.showPersonaConfigure(scope);
	}

	setReplTarget(target: ReplTarget): void {
		this.replMode.set(target);
		this.editor.enterInsertsNewline = this.replMode.active;
		const run = this.keybindings.getKeys("app.repl.execute")[0];
		const toggle = this.keybindings.getKeys("app.repl.toggle")[0];
		this.setHookStatus(
			REPL_STATUS_KEY,
			this.replMode.active
				? translate("overlays.interactive_mode.repl_hint", {
						replTargetLabel: `${replTargetLabel(target)}`,
						run: `${run ?? "app.repl.execute"}`,
						toggle: `${toggle ?? "/repl agent"}`,
					})
				: undefined,
		);
		this.ui.requestRender();
	}

	showChainConfigure(): void {
		this.#selectorController.showChainConfigure();
	}

	showStatusLineConfigure(): void {
		this.#selectorController.showStatusLineConfigure();
	}

	showMixtureConfigure(name?: string): void {
		this.#selectorController.showMixtureConfigure(name);
	}

	showHistorySearch(): void {
		this.#selectorController.showHistorySearch();
	}

	showExtensionsDashboard(): void {
		void this.#selectorController.showExtensionsDashboard();
	}

	showAgentsDashboard(): void {
		void this.#selectorController.showAgentsDashboard();
	}
	showGitUi(revision?: string): void {
		void this.#selectorController.showGitTui(revision);
	}

	showModelSelector(options?: { temporaryOnly?: boolean; sessionOnly?: boolean; scope?: SettingsScope }): void {
		this.#selectorController.showModelSelector(options);
	}

	switchSessionModel(model: Model, thinkingLevel?: ConfiguredThinkingLevel): Promise<void> {
		return this.#selectorController.switchSessionModel(model, thinkingLevel);
	}

	showPluginSelector(mode?: "install" | "uninstall"): Promise<void> {
		return this.#selectorController.showPluginSelector(mode);
	}

	showUserMessageSelector(startAt?: string, target = this.#focusController.target): void {
		this.#selectorController.showUserMessageSelector(startAt, target);
	}

	showCopySelector(): void {
		this.#selectorController.showCopySelector();
	}

	showTreeSelector(target = this.#focusController.target): void {
		this.#selectorController.showTreeSelector(target);
	}

	showThinkingSelector(): void {
		this.#selectorController.showThinkingSelector();
	}

	showSessionSelector(source?: ForeignSessionSource): void {
		void this.#selectorController.showSessionSelector(source);
	}

	async handleResumeSession(sessionPath: string, options?: ResumeSessionOptions): Promise<void> {
		await this.#selectorController.handleResumeSession(sessionPath, options);
	}

	handleSessionDeleteCommand(): Promise<void> {
		return this.#selectorController.handleSessionDeleteCommand();
	}

	showOAuthSelector(mode: "login" | "logout", providerId?: string): Promise<void> {
		return this.#selectorController.showOAuthSelector(mode, providerId);
	}

	showSessionPinSelector(): Promise<void> {
		return this.#selectorController.showSessionPinSelector();
	}

	showResetUsageSelector(): Promise<void> {
		return this.#selectorController.showResetUsageSelector();
	}

	async showProviderSetup(): Promise<void> {
		const { runProviderSetupWizard } = await import("./setup");
		await runProviderSetupWizard(this);
	}

	showHookConfirm(title: string, message: string, dialogOptions?: InteractiveSelectorDialogOptions): Promise<boolean> {
		return this.#extensionUiController.showHookConfirm(title, message, dialogOptions);
	}

	// Input handling
	handleCtrlC(): void {
		this.#inputController.handleCtrlC();
	}

	runAppAction(id: string): boolean {
		return this.#inputController.runAppAction(id);
	}

	handleCtrlD(): void {
		this.#inputController.handleCtrlD();
	}

	handleCtrlZ(): void {
		this.#inputController.handleCtrlZ();
	}

	resetDisplayAfterAppearanceRefresh(): void {
		const refreshAppearance = this.ui.terminal.refreshAppearance;
		if (refreshAppearance) {
			const token = this.#nextAppearanceRequestToken++;
			const request = {
				token,
				deadline: Date.now() + CTRL_L_APPEARANCE_RESPONSE_DEADLINE_MS,
			};
			this.#appearanceRefreshRequest = request;
			const acceptedToken = refreshAppearance.call(this.ui.terminal, token);
			if (acceptedToken !== token && this.#appearanceRefreshRequest === request) {
				this.#appearanceRefreshRequest = undefined;
			}
		} else {
			this.#appearanceRefreshRequest = undefined;
		}
		// Preserve Ctrl+L's immediate full replay when the probe is unsupported,
		// receives no response, or reports an unchanged appearance.
		this.ui.resetDisplay();
	}

	handleDequeue(): void {
		this.#inputController.handleDequeue();
	}

	restoreCompactionQueueToEditor(status?: string): void {
		this.#inputController.restoreCompactionQueueToEditor(status);
	}

	waitForSubmissionDispatches(): Promise<void> {
		return this.#inputController.waitForSubmissionDispatches();
	}

	handleImagePaste(): Promise<boolean> {
		return this.#inputController.handleImagePaste();
	}

	handleImagePathPaste(path: string): Promise<void> {
		return this.#inputController.handleImagePathPaste(path);
	}

	/** Queue slash-command input behind the active turn. */
	handleQueueCommand(
		message: string,
		detached?: Pick<SubmittedUserInput, "text" | "images" | "imageLinks">,
		typedText?: string,
	): Promise<void> {
		return this.#inputController.handleQueueCommand(message, detached, typedText);
	}

	handleBtwCommand(question: string, images?: ImageContent[], title?: string): Promise<boolean> {
		return this.#btwController.start(question, images, title);
	}

	handleTanCommand(work: string, images?: ImageContent[]): Promise<boolean> {
		return this.#tanCommandController.start(work, images);
	}

	handleIssueCommand(prose: string): Promise<void> {
		return this.#issueCommandController.start(prose);
	}

	hasActiveBtw(): boolean {
		return this.#btwController.hasActiveRequest();
	}

	handleBtwEscape(): boolean {
		return this.#btwController.handleEscape();
	}

	handleBtwCancel(): boolean {
		return this.#btwController.hasActiveRequest() && this.#btwController.handleCancel();
	}

	focusAsk(): boolean {
		return this.#extensionUiController.focusAsk();
	}

	toggleAskHidden(): boolean {
		return this.#extensionUiController.toggleAskHidden();
	}

	cancelAsk(): boolean {
		return this.#extensionUiController.cancelAsk();
	}

	get isBtwFocused(): boolean {
		return this.#btwController.isFocused();
	}

	submitBtwFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		return this.#btwController.submitFollowUp(question, images);
	}

	canBranchBtw(): boolean {
		return this.#btwController.canBranch();
	}

	/** Reserves plain `b` only after /btw has a completed branch action to handle. */
	handlesBtwBranchKey(): boolean {
		return this.#btwController.handlesBranchKey();
	}

	handleBtwBranchKey(): Promise<boolean> {
		return this.#btwController.handleBranch();
	}

	canCopyBtw(): boolean {
		return this.#btwController.canCopy();
	}

	isGuidedGoalInterviewActive(): boolean {
		return this.#guidedGoalInterviewActive && !this.goalModeEnabled && !this.goalModePaused;
	}

	handleBtwCopyKey(): Promise<boolean> {
		return this.#btwController.handleCopy();
	}

	canFollowUpBtw(): boolean {
		return this.#btwController.canFollowUp();
	}

	handleBtwFollowUpKey(): boolean {
		return this.#btwController.handleFollowUp();
	}

	handleBtwInjectKey(): boolean {
		return this.#btwController.handleInject();
	}

	async handleBtwBranch(
		question: string,
		assistantMessage: AssistantMessage,
		leafId: string,
		sessionId: string,
		images?: ImageContent[],
	): Promise<void> {
		try {
			const result = await this.session.branchFromBtw(question, assistantMessage, leafId, sessionId, images);
			if (result.cancelled) {
				this.showStatus(translate("overlays.interactive_mode.btw_branch_cancelled"), { dim: true });
				return;
			}
			await this.#btwController.dispose();
			this.#omfgController.dispose();
			this.#cleanseController.dispose();
			await this.renderInitialMessages({ clearTerminalHistory: true });
			this.updateEditorBorderColor();
			this.showStatus(
				result.sessionFile
					? translate("overlays.interactive_mode.btw_branched_to", {
							basename: `${path.basename(result.sessionFile)}`,
						})
					: translate("overlays.interactive_mode.btw_branched"),
			);
		} catch (error) {
			this.showError(
				translate("overlays.interactive_mode.btw_branch_failed", {
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
		}
	}

	handleOmfgCommand(complaint: string): Promise<void> {
		return this.#omfgController.start(complaint);
	}

	hasActiveOmfg(): boolean {
		return this.#omfgController.hasActiveRequest();
	}

	handleOmfgCancel(): boolean {
		return this.#omfgController.handleCancel();
	}

	handleOmfgDismiss(): boolean {
		return this.#omfgController.handleDismiss();
	}

	handleCleanseCommand(args: string, cwd?: string): Promise<void> {
		return this.#cleanseController.start(args, cwd);
	}

	hasActiveCleanse(): boolean {
		return this.#cleanseController.hasActiveRun();
	}

	handleCleanseEscape(): boolean {
		return this.#cleanseController.handleEscape();
	}

	handleCleanseCancel(): boolean {
		return this.#cleanseController.handleCancel();
	}

	showCommandReport(options: { title: string; head?: TspText; body: Component }): void {
		this.#commandController.showCommandReport(options);
	}

	dismissCommandReport(): boolean {
		return this.#commandController.dismissCommandReport();
	}

	commandReportRows(): number | undefined {
		const below = this.composer.rowsBelow(this.reportContainer);
		return below === undefined ? undefined : this.ui.terminal.rows - below;
	}

	cycleThinkingLevel(): void {
		this.#inputController.cycleThinkingLevel();
	}

	cycleRoleModel(direction?: "forward" | "backward"): Promise<void> {
		return this.#inputController.cycleRoleModel(direction);
	}

	toggleToolOutputExpansion(): void {
		this.#inputController.toggleToolOutputExpansion();
	}

	setToolsExpanded(expanded: boolean): void {
		this.#inputController.setToolsExpanded(expanded);
	}

	toggleThinkingBlockVisibility(): void {
		this.#inputController.toggleThinkingBlockVisibility();
	}

	toggleTodoExpansion(): void {
		this.setTodoExpanded(!this.todoExpanded);
	}

	setTodoExpanded(expanded: boolean): void {
		this.todoExpanded = expanded;
		if (expanded) {
			const owner = this.#todoPhasesOwner ?? this.viewSession;
			this.#cancelTodoAutoClearTimer();
			this.#todoHudHidden = false;
			const appendReveal = (data: TodoHudStateEntryData): void => {
				owner.sessionManager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, data);
			};
			const data = createTodoHudStateData(owner.sessionManager.getBranch(), this.todoPhases, "revealed");
			if (data) {
				try {
					appendReveal(data);
				} catch (error) {
					logger.warn("Failed to persist TODO HUD reveal", { error });
				}
			} else {
				const generation = this.#todoAutoClearGeneration;
				const snapshotKey = JSON.stringify(this.todoPhases);
				const sessionId = owner.sessionManager.getSessionId();
				const sessionFile = owner.sessionManager.getSessionFile();
				void owner
					.settleInFlightMessagePersistence()
					.then(() => {
						if (
							generation !== this.#todoAutoClearGeneration ||
							this.#todoPhasesOwner !== owner ||
							owner.sessionManager.getSessionId() !== sessionId ||
							owner.sessionManager.getSessionFile() !== sessionFile ||
							JSON.stringify(this.todoPhases) !== snapshotKey
						)
							return;
						const settledData = createTodoHudStateData(
							owner.sessionManager.getBranch(),
							this.todoPhases,
							"revealed",
						);
						if (settledData) appendReveal(settledData);
					})
					.catch(error => logger.warn("Failed to persist TODO HUD reveal", { error }));
			}
		}
		this.#renderTodoList();
		this.ui.requestRender();
	}

	setTodos(todos: TodoItem[] | TodoPhase[]): void {
		if (todos.length > 0 && "tasks" in todos[0]) {
			this.todoPhases = todos as TodoPhase[];
		} else {
			this.todoPhases = [
				{
					name: "Todos",
					tasks: todos as TodoItem[],
				},
			];
		}
		this.#todoPhasesOwner = this.viewSession;
		this.#syncTodoHudState(this.viewSession);
		this.#renderTodoList();
		this.ui.requestRender();
	}

	async reloadTodos(source: AgentViewSession = this.viewSession): Promise<void> {
		await this.#loadTodoList(source);
		this.ui.requestRender();
	}

	openExternalEditor(): void {
		this.#inputController.openExternalEditor();
	}

	registerExtensionShortcuts(): void {
		this.#inputController.registerExtensionShortcuts();
	}

	// Hook UI methods
	initHooksAndCustomTools(): Promise<void> {
		return this.#extensionUiController.initHooksAndCustomTools();
	}

	getToolUIContext(): ExtensionUIContext | undefined {
		return this.#extensionUiController.getToolUIContext();
	}

	emitCustomToolSessionEvent(
		reason: "start" | "switch" | "branch" | "tree" | "shutdown",
		previousSessionFile?: string,
	): Promise<void> {
		return this.#extensionUiController.emitCustomToolSessionEvent(reason, previousSessionFile);
	}

	setHookWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void {
		this.#extensionUiController.setHookWidget(key, content, options);
	}

	setHookStatus(key: string, text: string | undefined): void {
		this.#extensionUiController.setHookStatus(key, text);
	}

	showHookSelector(
		title: string,
		options: HookSelectorOptionInput[],
		dialogOptions?: InteractiveSelectorDialogOptions,
		extra?: { slider?: HookSelectorSlider; kind?: BlockedKind },
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookSelector(title, options, dialogOptions, extra);
	}

	hideHookSelector(): void {
		this.#extensionUiController.hideHookSelector();
	}

	showHookInput(title: string, placeholder?: string): Promise<string | undefined> {
		return this.#extensionUiController.showHookInput(title, placeholder);
	}

	hideHookInput(): void {
		this.#extensionUiController.hideHookInput();
	}

	showHookEditor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: Pick<HookEditorOptions, "promptStyle" | "escapeBack" | "requireText">,
	): Promise<string | undefined> {
		return this.#extensionUiController.showHookEditor(title, prefill, dialogOptions, editorOptions);
	}

	hideHookEditor(): void {
		this.#extensionUiController.hideHookEditor();
	}

	showHookNotify(message: string, type?: "info" | "warning" | "error"): void {
		this.#extensionUiController.showHookNotify(message, type);
	}

	showHookCustom<T>(
		factory: (
			tui: TUI,
			theme: Theme,
			keybindings: KeybindingsManager,
			done: (result: T) => void,
		) => (Component & { dispose?(): void }) | Promise<Component & { dispose?(): void }>,
		options?: ExtensionCustomOptions,
	): Promise<T> {
		return this.#extensionUiController.showHookCustom(factory, options);
	}

	showExtensionError(extensionPath: string, error: string): void {
		this.#extensionUiController.showExtensionError(extensionPath, error);
	}

	showToolError(toolName: string, error: string): void {
		this.#extensionUiController.showToolError(toolName, error);
	}

	#subscribeToAgent(): void {
		this.#eventController.subscribeToAgent();
	}
}
