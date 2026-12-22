import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { createRoot, effect, type KeyEvent, type PasteEvent, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import { emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getAgentDir, isEnoent, logger, postmortem, sanitizeText } from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichText, type RichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import {
	compactAudioAtoms,
	compactImageAtoms,
	decodeRichTextJson,
	encodeRichTextClipboard,
	legacyTextToRichText,
	numberedChipLabel,
	obfuscateRichText,
	richTextToLlmText,
	richTextToPlainCopy,
	shiftAudioAtoms,
	shiftImageAtoms,
} from "../../atoms";
import { type DetectedSecretSpan, detectPastedSecrets, isUnsafeSecretName, secretEnds } from "../../secrets/detect";
import { generateEphemeralSecretId, normalizeSecretId } from "../../secrets/id";
import { cfgSecretsEnabled, isSecretsPasteEnabled } from "../../secrets/settings";
import type { AutocompleteProvider, SlashCommand } from "../../autocomplete/autocomplete";
import { expandEmoticons } from "../../autocomplete/emoji";
import { createModelMentionSource } from "../../autocomplete/model-mention";
import { createPromptActionAutocompleteProvider } from "../../autocomplete/prompt-actions";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import { t, t as translate } from "@oh-my-pi/pi-utils/i18n";
import { currentDetachedDraft, runWithoutDetachedDraft } from "@oh-my-pi/pi-tui/draft-scope";
import { isDeferredSubmissionActive, waitForDeferredInput } from "../../neopi/defer";
import { KeySequenceReader } from "../../config/keybindings/keybindings";
import { isReservedKey } from "../../config/keybindings/app-keybindings";
import { SPACE_HOLD_RELEASE_MS } from "../../config/keybindings/space-hold";
import { sanitizeStatusText } from "../view-model/chrome/shared";
import type { ChainConfig } from "../view-model/overlays/chain-types";
import { discoverChains } from "../../chains/config";
import { ChainControl, enabledChainSteps, runChain } from "../../chains/runner";
import type { ChainProgress } from "../../ui/dock/progress";
import { cfgChainingActive, cfgChainingAuto } from "../../chains/settings";
import { resolveModelRoleValue } from "../../config/model-resolver";
import { formatModelRoleAlias, roleCandidatePool } from "../../config/model-roles";
import { cfgCycleOrder } from "../../config/model-settings";
import { isSettingsInitialized, settings } from "../../config/settings";
import { mentionedAgents } from "../view-model/prompt/agent-mention-syntax";
import { controlOperationActor, currentControlActor } from "../../control/actor";
import { sendOperatorDms } from "../../slash-commands/helpers/irc";
import { parseFileSlashInvocation, renderFileSlashCommand } from "../../extensibility/slash-commands";
import { InternalUrlRouter, resolveLocalRoot } from "../../internal-urls";
import { agentMesh } from "../../irc/mesh";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "../../modes/skill-command";
import type { InteractiveModeContext, SubmittedUserInput } from "../../modes/types";
import type { DequeuedMessage, PromptFollowUp, RestoredQueuedMessage } from "../../session/agent-session-types";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { cfgHideThinkingBlock } from "../../session/settings";
import {
	executeBuiltinSlashCommand,
	executeInlineBuiltinSlashCommand,
	lookupBuiltinSlashCommand,
} from "../../slash-commands/builtin-registry";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import { parseConfiguredThinkingLevel } from "../../thinking/levels";
import { isTinyLocalModelKey } from "../../tiny/models";
import { tinyTitleClient } from "../../tiny/title-client";
import { resolveReadPath } from "../../tools/path-utils";
import { vocalizer } from "../../tts/vocalizer";
import { type AttachmentLoad, collapsesPaste } from "../../ui/composer/attachments";
import { enabledMagicKeywords, magicKeywordDecorator } from "../../ui/composer/magic-keywords";
import { attachQueueShorthand } from "../../ui/composer/queue-shorthand";
import { draftAddress } from "../../ui/composer/address";
import { CANCEL_COMPACTION_ACTION, FOCUS_ACTION } from "../../ui/composer/composer";
import { getSkillSlashCommandName } from "../../extensibility/skills";
import { attachSpelling } from "../../ui/composer/spelling";
import { feedback } from "../view-model/chrome/status-notice";
import { MacOSSpellingProvider } from "../view-model/prompt/macos-spelling";
import { actionKey, actionKeys, formatDoubleTap } from "../../ui/keys/hints";
import {
	copyToClipboard,
	isClipboardTerminalLocal,
	readImageFromClipboard,
	readMacFileUrlsFromClipboard,
	readTextFromClipboard,
} from "../../utils/clipboard";
import { EnhancedPasteController } from "../../utils/enhanced-paste";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";
import { htmlToPaste, withoutBlankImages } from "../../utils/html-paste";
import { blobExtensionForImageMimeType } from "../../utils/image-format";
import { ensureSupportedImageInput, ImageInputTooLargeError } from "../../utils/image-input";
import { loadImageInput } from "../../utils/image-loading";
import { resizeImage } from "../../utils/image-resize";
import { type ImageAttachmentSource, tagImageAttachmentSource } from "../../utils/image-source";
import { shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { resendProgramStatus } from "../../utils/run-status";
import { resendProgramResume } from "../../utils/program-resume";
import { truncateToWidth } from "../../utils/text-width";
import { commandUsage, hintUsage } from "../../utils/usage-counter";
import { buildVideoContactSheetPng, probeVideo, VideoError } from "../../utils/video";
import { AudioError, prepareAudioContent } from "../../utils/audio";
import { audioMimeForPath, isAudioPath } from "../../utils/audio-preview";
import { persistSessionMediaFile } from "../../utils/media-file";
import { isVideoPath } from "../../utils/video-preview";
import { openLocalFileInEditor } from "../local-file-editor";
import { createModelBrowserSource } from "../model-browser-source";
import { findUnknownSlashCommand, type UnknownSlashCommand } from "../utils/unknown-slash-command";
import { isReplBypass } from "../../neopi/repl";
import { parseReplEvalInput } from "./repl-input";
import {
	cfgBareExitOnEmptySession,
	cfgBareSlashCommands,
	cfgConfirmClear,
	cfgConfirmExit,
	cfgConfirmInterrupt,
	cfgDisplayToolActivity,
	cfgDoubleEscapeAction,
	cfgEmojiAutocomplete,
	cfgImagesNoAutoResize,
	cfgMotionResolved,
	cfgPasteAutoFileThreshold,
	cfgPasteLargeMenuThreshold,
	cfgSpellingAutocorrect,
	cfgSpellingTypoDetection,
	cfgSteeringTarget,
	isContinueShortcut,
	TOOL_ACTIVITY_MODES,
} from "../settings";
import { type ConversationPosition, continuesConversation, conversationPosition } from "../utils/conversation-position";
import { materializeImageChipLinks } from "../utils/ui-helpers";
import {
	extractImagePastePathsFromText,
	extractImagePathFromText,
	extractPastePathsFromText,
} from "../view-model/prompt/custom-editor";
import {
	formatQueuedRichText,
	parseQueueShorthand,
	splitQueuedMessages,
	splitQueuedRichText,
	stripDraftPrefix,
} from "../view-model/prompt/queue-input";
import { resolveTuiBuiltinName } from "../../slash-commands/builtin-registry";
import { type FocusedCommandEffect, focusedCommandRoute } from "../../slash-commands/focused-command-effects";
import { isSubagentCommand } from "../../slash-commands/subagent-commands";
import { cycleSubagentThinkingLevel } from "../../registry/subagent-controls";
const FOCUSED_COMMAND_EFFECT_MESSAGES = {
	transcript: "overlays.input_controller.focused_effect_transcript",
	dispatch: "overlays.input_controller.focused_effect_dispatch",
	jobs: "overlays.input_controller.focused_effect_jobs",
	tool: "overlays.input_controller.focused_effect_tool",
	account: "overlays.input_controller.focused_effect_account",
	kernel: "overlays.input_controller.focused_effect_kernel",
	mode: "overlays.input_controller.focused_effect_mode",
	profile: "overlays.input_controller.focused_effect_profile",
	session: "overlays.input_controller.focused_effect_session",
	settings: "overlays.input_controller.focused_effect_settings",
	external: "overlays.input_controller.focused_effect_external",
	files: "overlays.input_controller.focused_effect_files",
	process: "overlays.input_controller.focused_effect_process",
	unknown: "overlays.input_controller.focused_effect_unknown",
} as const satisfies Record<FocusedCommandEffect, string>;

/** Bare words that quit (as `/<word>`) when typed alone into a session with no messages. */
const BARE_EXIT_WORDS: Record<string, true> = { exit: true, quit: true, q: true };

const APPLE_UNIVERSAL_CLIPBOARD_STAGING_ROOT = `${path.join(
	os.homedir(),
	"Library",
	"Group Containers",
	"group.com.apple.coreservices.useractivityd",
)}${path.sep}`;

const REMOTE_CLIPBOARD_STATUS =
	"Clipboard here belongs to the SSH host — use your terminal's paste shortcut to paste from your machine";

/**
 * Slash commands that may carry secrets in their arguments should never be
 * persisted to history.
 *
 * - /login accepts three callback forms (redirect URL, query string, raw auth
 *   code) — all can contain OAuth code=/state= params.
 * - /join <link> carries a 32-byte room key and optional write token.
 * - /mcp add --token <token> carries a bearer token.
 *
 * The command name is extracted the same way as parseSlashCommand() — splitting
 * on the earliest whitespace or colon — so /login:?code=... is correctly matched.
 */
export function shouldSkipHistory(slashText: string): boolean {
	if (!slashText.startsWith("/")) return false;
	const body = slashText.slice(1);
	// Match parseSlashCommand: split on earliest whitespace or colon.
	const firstWs = body.search(/\s/);
	const firstColon = body.indexOf(":");
	const sep = firstWs === -1 ? firstColon : firstColon === -1 ? firstWs : Math.min(firstWs, firstColon);
	const name = sep === -1 ? body : body.slice(0, sep);
	const hasArgs = sep !== -1;
	// /login <anything> — parseCallbackInput() accepts redirect URLs, query
	// strings (?code=...), and raw auth codes, all of which carry secrets.
	if (name === "login" && hasArgs) return true;
	// /join <link> — the link carries the 32-byte room key and write token.
	if (name === "join" && hasArgs) return true;
	if (name === "secrets" && hasArgs) return true;
	if (name === "mcp") {
		const args = body.slice(sep + 1).trim();
		return args.startsWith("add") && /--token\s/.test(args);
	}
	return false;
}

/** An image-accepting prompt in the composer's place (see `InteractiveModeContext.promptPasteTarget`). */
type PromptPasteTarget = NonNullable<InteractiveModeContext["promptPasteTarget"]>;

/** Where a pasted image lands: the main editor's attachments, or a prompt that opted into images. */
interface ImagePasteSink {
	/**
	 * Attach `image`, or the image a read still in progress yields (`null`: none came). Resolves once
	 * it is attached; false when it is not (unsupported, unreadable).
	 */
	attach(
		image: ImageContent | Promise<ImageContent | null>,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean>;
	pasteText(text: string): void;
	/** Aborted when the user cancels the paste (Esc or Ctrl+C while it holds input). */
	readonly signal?: AbortSignal;
	/** Main editor only; without it a video path lands as text. */
	attachVideo?(path: string): Promise<void>;
	/** Main editor only; without it an audio path lands as text. */
	attachAudio?(path: string): Promise<void>;
}

/** An image paste's hold on later input, until the paste is in the draft (`InputController#trackImagePaste`). */
interface PasteHold {
	/** Let input through before the paste settles: its chip is in the draft. */
	release(): void;
	/** Aborted when the user cancels the paste; the hold is released then too. */
	readonly signal: AbortSignal;
}

/** A hold kept until the paste settles: loading chips do not release it, cancelling the paste does. */
function holdUntilSettled(hold: PasteHold): PasteHold {
	return { release: () => {}, signal: hold.signal };
}

/** Longest a pasted video's probe and preview may take before its path lands as text instead. */
const VIDEO_PASTE_TIMEOUT_MS = 30_000;

/** One paste into an image-accepting prompt; `finish` delivers what it collected, in order. */
interface PromptImagePaste {
	sink: ImagePasteSink;
	finish(): void;
}

const SHELL_PROMPT_COMMAND_RE =
	/^(?:\.{0,2}\/|~\/|cd(?:\s|$)|sudo(?:\s|$)|git(?:\s|$)|bun(?:\s|$)|npm(?:\s|$)|pnpm(?:\s|$)|yarn(?:\s|$)|node(?:\s|$)|python\d*(?:\s|$)|cargo(?:\s|$)|go(?:\s|$)|make(?:\s|$)|docker(?:\s|$)|kubectl(?:\s|$))/;
const SHELL_PROMPT_OPERATOR_RE = /(?:^|\s)(?:&&|\|\||\||2>&1|[<>]{1,2})(?:\s|$)/;
const OMP_STATUS_LINE_RE = /^\s*in:\s+\d+\s+out:\s+\d+(?:\s+cache\s+\S+)?\s+t:\s+\S+\s+tok\/s:\s+\S+/m;

/** Commands whose handler owns the submitted draft, images included: Enter takes it out of the editor first. */
const DETACHED_DRAFT_COMMANDS = new Set([
	"plan",
	"vibe",
	"precise",
	"goal",
	"guided-goal",
	"tan",
	"btw",
	"omfg",
	"handoff",
	"cleanse",
]);

function looksLikePastedShellPrompt(code: string): boolean {
	const firstLine = code.split("\n", 1)[0]?.trimStart() ?? "";
	return (
		SHELL_PROMPT_COMMAND_RE.test(firstLine) ||
		SHELL_PROMPT_OPERATOR_RE.test(firstLine) ||
		OMP_STATUS_LINE_RE.test(code)
	);
}

/**
 * Length of the `$`/`$$` Python sigil, or 0 when the draft is not Python. The sigil
 * counts only once whitespace follows it: a bare `$` may still become prose such as
 * `$HOME` (#2944), so claiming Python mode before the next key would flip back.
 */
function pythonCommandPrefixLength(trimmedText: string): 0 | 1 | 2 {
	if (trimmedText.charCodeAt(0) !== 36 /* $ */) return 0;
	const prefixLength = trimmedText.charCodeAt(1) === 36 /* $ */ ? 2 : 1;
	const next = trimmedText.charCodeAt(prefixLength);
	return next === 32 || next === 9 || next === 10 || next === 13 ? prefixLength : 0;
}

/** The side question after a single leading `?`, or undefined when the draft has no such sigil. */
function parseBtwShortcutInput(text: string): string | undefined {
	const trimmed = text.trimStart();
	return trimmed[0] === "?" && trimmed[1] !== "?" ? trimmed.slice(1).trim() : undefined;
}

/** Whether the draft leads with `!!` or `$$`: a shell run kept from the model. */
function excludedShellRun(text: string): boolean {
	const trimmed = text.trimStart();
	return trimmed.startsWith("!!") || trimmed.startsWith("$$");
}

function parsePythonCommandInput(text: string): { code: string; isExcluded: boolean } | undefined {
	const trimmed = text.trimStart();
	const prefixLength = pythonCommandPrefixLength(trimmed);
	if (prefixLength === 0) return undefined;
	const code = trimmed.slice(prefixLength).trim();
	if (prefixLength === 1 && looksLikePastedShellPrompt(code)) return undefined;
	return { code, isExcluded: prefixLength === 2 };
}

/**
 * Whether the draft opens with a collapsed paste. Its submitted text then starts with the
 * paste's content, so a leading `!` or `$ ` (Markdown's `![alt](url)`) was pasted, not typed:
 * the composer showed no shell or Python mode for it.
 */
function opensWithPaste(richText: RichText | undefined): boolean {
	if (richText === undefined) return false;
	for (const part of flattenRichText(richText)) {
		if (typeof part === "string" || part.type === "md") {
			if ((typeof part === "string" ? part : part.data).trim()) return false;
			continue;
		}
		return part.type === "paste";
	}
	return false;
}

/** Whether a submitted draft runs as a `!` shell or `$` Python command rather than going out as a message. */
function isCommandDraft(text: string, richText: RichText | undefined): boolean {
	return (text.startsWith("!") || parsePythonCommandInput(text) !== undefined) && !opensWithPaste(richText);
}

/** Run a teardown abort that must never throw (Esc / Ctrl+C path). A thrown
 *  error is logged at debug instead of silently swallowed, so a failing abort
 *  stays diagnosable without disturbing teardown ordering. */
function safeAbort(label: string, fn: () => void): void {
	try {
		fn();
	} catch (err) {
		logger.debug(`Failed to abort ${label}`, { error: err instanceof Error ? err.message : String(err) });
	}
}

// Double-tap ← on an empty editor opens the Agent Hub (and, in a focused
// subagent view, ←← returns to the main session). The second tap must land
// inside this window. The lower bound rejects terminal-synthesized arrow-key
// bursts: "click to move cursor" / pointer features in iTerm2, WezTerm, kitty,
// and tmux emit several arrow keys in a single stdin read (sub-millisecond
// apart) on a stray click, which used to pop the hub with no key ever pressed.
// Three or more rapid taps are likewise treated as a burst, not a gesture. A
// deliberate human double-tap is always tens of milliseconds apart.
/** Chain step outputs longer than this show as a collapsed paste chip while the lock holds them. */
const CHAIN_DISPLAY_COLLAPSE_CHARS = 8_000;
/** Picker entry that sends the prompt unchanged. */
const SEND_WITHOUT_CHAIN = "Send without a chain";

const LEFT_DOUBLE_TAP_MIN_GAP_MS = 40;
const LEFT_DOUBLE_TAP_MAX_GAP_MS = 500;
const ESCAPE_GESTURE_MS = 500;

/** Whether `node` is `root` or lies below it. */
function containsNode(root: UiNode, node: UiNode): boolean {
	if (root === node) return true;
	for (const child of root.children()) if (containsNode(child, node)) return true;
	return false;
}

/** Clipboard reads an {@link InputController} pastes from. */
interface ClipboardReads {
	readImage: typeof readImageFromClipboard;
	readText: typeof readTextFromClipboard;
	readMacFileUrls?: typeof readMacFileUrlsFromClipboard;
	/** False when the readable clipboard is not the terminal's (SSH); omitted means local. */
	isTerminalLocal?: typeof isClipboardTerminalLocal;
}

export class InputController {
	/** Replace the composer's pending images (and their chip links, `undefined` each when omitted). */
	#setPendingImages(images: readonly ImageContent[], links?: readonly (string | undefined)[]): void {
		const composer = this.ctx.composer;
		composer.pendingImages.splice(0, composer.pendingImages.length, ...images);
		composer.pendingImageLinks.splice(
			0,
			composer.pendingImageLinks.length,
			...(links ?? images.map(() => undefined)),
		);
		composer.relinkImages();
	}

	constructor(
		private ctx: InteractiveModeContext,
		/** Injectable clipboard reads so tests can drive paste flows without a real clipboard. */
		private clipboard: ClipboardReads = {
			readImage: readImageFromClipboard,
			readText: readTextFromClipboard,
			readMacFileUrls: readMacFileUrlsFromClipboard,
			isTerminalLocal: isClipboardTerminalLocal,
		},
	) {}

	/** Set by the chain keybinding: the next submit runs through the active chain. */
	#chainNextSubmit = false;
	/** Set by `app.repl.execute` so the next submit runs in the REPL kernel. */
	#replNextSubmit = false;

	/** Resolve the title role at use time so project/session reloads cannot leave a stale model. */
	#resolveTitleLocalModelKey(): string | undefined {
		const model = resolveModelRoleValue(
			formatModelRoleAlias("title"),
			roleCandidatePool("title", this.ctx.settings, this.ctx.session.modelRegistry),
			{ settings: this.ctx.settings },
		).model;
		return model?.api === "local-inference" && isTinyLocalModelKey(model.id) ? model.id : undefined;
	}

	/** Prewarm only the local worker selected by the current title role. */
	prewarmTinyTitleModel(): void {
		const modelKey = this.#resolveTitleLocalModelKey();
		if (modelKey) tinyTitleClient.prewarm(modelKey);
	}

	#enhancedPaste?: EnhancedPasteController;
	/** Apple's spelling service behind the composer's typo marks, autocorrect and suggestions. */
	#spelling?: MacOSSpellingProvider;
	#draftText: string | undefined;
	/** Removals of the key, input and draft hooks {@link setupKeyHandlers} installed. */
	#keyHooks: (() => void)[] = [];
	/** Extension shortcuts by canonical key id; the composer consults them after the app bindings. */
	#extensionShortcuts = new Map<string, () => void>();
	#unknownSlashWarned: string | undefined;
	readonly #copyModeSequence = new KeySequenceReader();
	#speechSpaceAt: number | undefined;
	#chainSpeechDraft = "";
	#chainSpeechSubmit = false;
	#chainLock: { onSkip(): void; onCancel(): void } | undefined;

	insertComposerSpeech(text: string): void {
		if (this.ctx.composer.chainLocked) this.#chainSpeechDraft += text;
		else this.ctx.composer.insertText(text);
	}

	submitComposerSpeech(): void {
		if (this.ctx.composer.chainLocked) this.#chainSpeechSubmit = true;
		else this.ctx.composer.submit();
	}

	#releaseChainComposer(): void {
		this.ctx.composer.chainLocked = false;
		const draft = this.#chainSpeechDraft;
		const submit = this.#chainSpeechSubmit;
		this.#chainSpeechDraft = "";
		this.#chainSpeechSubmit = false;
		if (!draft) return;
		this.ctx.composer.clearDraft();
		this.ctx.composer.setDraft(draft);
		if (submit) queueMicrotask(() => this.ctx.composer.submit());
	}

	/**
	 * Settles when the latest submission (Enter or the follow-up key) has passed its input hooks.
	 * Each submission awaits the previous one's, so queue placement follows submission order.
	 */
	#submissionHookOrder: Promise<void> = Promise.resolve();
	/** Submissions (Enter or the follow-up key) the session has not admitted yet and that still dispatch locally. */
	readonly #submissionDispatches = new Set<Promise<void>>();

	/** Return the last full editor snapshot delivered by its change contract. */
	getDraftText(): string {
		return this.#draftText ?? this.ctx.composer.text();
	}

	// Tap counter for the double-← gesture; reset whenever a quiet gap
	// (>= LEFT_DOUBLE_TAP_MAX_GAP_MS) starts a fresh sequence. See
	// #detectLeftDoubleTap.
	#leftTapCount = 0;
	/** Arms the `input.confirmExit: double` gate; the tap window matches the Ctrl+C double-press. */
	#lastExitTapTime = 0;
	/** Arms the `input.confirmClear: double` gate on a non-empty draft; same window as the exit double-press. */
	#lastClearTapTime = 0;
	// Sequential index for `local://paste-N.md` references created by the large-paste
	// flow. Seeded from 0 and bumped past existing paste files.
	#pasteCounter = 0;
	// Bare command word held for a confirming second Enter (`input.bareSlashCommands`
	// outside an empty session), bound to the session it was armed in. Any other
	// submission disarms it; a session switch invalidates it, so a word armed in
	// one session can never run on a single Enter in another.
	#armedBareCommand: { text: string; sessionId: string } | undefined;
	/** Image pastes not yet in the draft (clipboard reads, path loads); input meanwhile waits in {@link #heldInput}. */
	#imagePastes = 0;
	/** Cancels each image paste still in flight; Esc or Ctrl+C held behind one aborts them all. */
	readonly #imagePasteAborts = new Set<AbortController>();
	#secretPastes = 0;
	#copiedRichText:
		| { text: string; richText: readonly RichTextPart[]; images?: readonly (ImageContent | undefined)[] }
		| undefined;
	#invalidateSecretsAutocomplete: (() => void) | undefined;
	/**
	 * Keys and pastes that arrived while an image paste was not yet in the draft, or while a
	 * submission waits for the draft's attachments, replayed in order once they are. A completed
	 * enhanced (OSC 5522) paste waits here as its handover, in arrival order with the keys.
	 */
	readonly #heldInput: (InputEvent | (() => void))[] = [];
	/** Held input typed while an approval already owned the keys. */
	readonly #heldAtApproval = new WeakSet<InputEvent>();
	/** An image paste behind the held input failed or was cancelled: its submit keys may no longer answer anything. */
	#heldPaste: "ok" | "cancelled" | "failed" = "ok";
	/** Queued enhanced-paste handovers holding the composer's submissions until they run ({@link #afterHeldInput}). */
	readonly #handoverReservations = new Map<() => void, () => void>();
	/**
	 * A large paste whose menu waits for the rest of its stdin read: a submit key sent with the
	 * paste stages it instead (nobody could answer the menu before that submit).
	 */
	#pendingLargePaste: { readonly text: string; readonly lineCount: number } | undefined;
	/**
	 * Main-editor destination of one paste: a loading chip can release the hold on later input
	 * unless more parts of the same paste still need to take their places in the draft.
	 */
	#editorImageSink(hold?: PasteHold): ImagePasteSink {
		return {
			attach: (image, unsupportedMessage, sourcePath) => {
				const load = this.#beginComposerAttachment("image");
				hold?.release();
				return this.#loadPastedImage(load, image, unsupportedMessage, sourcePath);
			},
			pasteText: text => this.#pasteIntoComposer(text),
			signal: hold?.signal,
			attachVideo: path => this.#attachPastedVideo(path, hold),
			attachAudio: path => this.#attachPastedAudio(path, hold),
		};
	}

	/**
	 * Whether typed input becomes the loop prompt: only while an enabled loop has none (fresh, or
	 * paused, which clears it). Once captured, the prompt belongs to the loop; typed input steers
	 * once and `/loop <prompt>` replaces it (#7348).
	 */
	#capturesLoopPrompt(): boolean {
		return this.ctx.loopModeEnabled && !this.ctx.loopPrompt;
	}

	#abortStreamingTurn(): void {
		void this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
	}

	/**
	 * The opt-in `input.confirmInterrupt` gate in front of a main-turn stop: runs `stop` at once
	 * when the setting is off or the press came from the stop control (`confirmed`), else only
	 * after the dialog answers yes. The dialog belongs to the turn that opened it: that turn's
	 * `agent_end` dismisses it, so a late yes can never stop a turn started after it (loop mode).
	 */
	#confirmTurnStop(confirmed: boolean, stop: () => void): void {
		if (confirmed || !cfgConfirmInterrupt.get(this.ctx.settings)) {
			stop();
			return;
		}
		const session = this.ctx.session;
		const turnEnded = new AbortController();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_end") turnEnded.abort();
		});
		this.ctx
			.showHookConfirm(
				"Stop current turn?",
				"This interrupts the agent's running turn.",
				{ signal: turnEnded.signal },
				{ kind: "user" },
			)
			.then(
				yes => {
					if (yes && !turnEnded.signal.aborted && this.ctx.session === session) stop();
				},
				error => logger.warn("Stop confirmation failed; the turn keeps running", { error: String(error) }),
			)
			.finally(unsubscribe);
	}

	/** Paste `text` read from the clipboard into the composer: one big enough to collapse goes through the large-paste flow. */
	#pasteIntoComposer(text: string): void {
		if (!this.#handleComposerTextPaste(text)) this.ctx.composer.insertText(text.replace(/\r\n?/g, "\n"));
	}

	#handleComposerTextPaste(raw: string, inBand = false): boolean {
		const text = raw.replace(/\r\n?/g, "\n");
		const cached = this.#clipboardDocument(text);
		if (cached) {
			void this.#pasteClipboardDocument(cached.richText, cached.images);
			return true;
		}
		const spans = isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings)) ? detectPastedSecrets(text) : [];
		if (spans.length > 0) {
			void this.#duringProtectedPaste(async () => {
				const sessionId = this.ctx.session.sessionId;
				const rich = await this.#namePastedSecrets(text, spans);
				if (this.ctx.session.sessionId !== sessionId) return;
				if (collapsesPaste(text)) {
					const lineCount = text.split("\n").length;
					await this.#resolveLargePaste(rich, lineCount);
				} else {
					this.ctx.composer.insertRichText(rich);
				}
			});
			return true;
		}
		if (!collapsesPaste(text)) return false;
		const lineCount = text.split("\n").length;
		if (!inBand) {
			this.handleLargePaste(text, lineCount);
			return true;
		}
		if (!this.#savesLargePasteToFile(text, lineCount) && !this.#largePasteOpensMenu(lineCount)) return false;
		const pending = { text, lineCount };
		this.#pendingLargePaste = pending;
		queueMicrotask(() => {
			if (this.#pendingLargePaste !== pending) return;
			this.#pendingLargePaste = undefined;
			void this.#resolveLargePaste(text, lineCount);
		});
		return true;
	}

	async #duringProtectedPaste<T>(operation: () => Promise<T>): Promise<T | undefined> {
		this.#secretPastes++;
		try {
			return await operation();
		} catch {
			this.ctx.showWarning("The paste could not be protected and was not inserted");
			return undefined;
		} finally {
			if (--this.#secretPastes === 0) this.#replayHeldInput();
		}
	}

	async #namePastedSecrets(text: string, spans: readonly DetectedSecretSpan[]): Promise<readonly RichTextPart[]> {
		const session = this.ctx.session;
		const sessionId = session.sessionId;
		const store = await session.userSecretStore.catch(() => undefined);
		const lock = currentTheme().symbols.symbol("chip.secret");
		// Each distinct value's atom, or `undefined` once the user said it is not a secret.
		const decided = new Map<string, Extract<RichTextAtom, { type: "secret" }> | undefined>();
		const activeIds = new Set(session.obfuscator?.getNamedSecrets().map(entry => entry.id));
		const total = new Set(spans.map(span => span.value)).size;
		const parts: RichTextPart[] = [];
		let end = 0;
		for (const span of spans) {
			if (session.sessionId !== sessionId) return [];
			let atom = decided.get(span.value);
			if (!decided.has(span.value)) {
				const activeId = session.obfuscator?.findNamedSecretIdByValue(span.value);
				const existingId = activeId ?? store?.findIdByValue(span.value);
				if (existingId) {
					const info = session.obfuscator?.describeNamedSecret(existingId);
					if (!info) await session.registerNamedSecret(existingId, span.value);
					atom = { type: "secret", id: existingId, n: info?.n, ephemeral: info?.ephemeral };
					this.ctx.showStatus(
						`Reused secret ${numberedChipLabel(lock, info?.ephemeral ? (info.n ?? 1) : existingId)}`,
					);
				} else {
					const progress = total > 1 ? ` (${decided.size + 1}/${total})` : "";
					const answer = await this.ctx.showSecretPastePrompt({
						title: `Secret detected${progress}`,
						secret: { kind: span.label, length: span.value.length, ...secretEnds(span.value) },
						validate: name => {
							if (!store) return "Can't save here; clear the name";
							if (!normalizeSecretId(name)) return "Letters, digits, . - _";
							if (isUnsafeSecretName(name, span.value)) return "Name gives the secret away";
							return undefined;
						},
					});
					if (session.sessionId !== sessionId) return [];
					if (answer?.kind === "plain") {
						decided.set(span.value, undefined);
						continue;
					}
					let id = answer?.name ? normalizeSecretId(answer.name) : undefined;
					if (id && store?.has(id) && store.get(id) !== span.value) {
						const overwrite = await this.ctx.showHookConfirm(
							"Overwrite secret?",
							`Secret "@s:${id}" already exists. Replace its stored value?`,
							undefined,
							{ kind: "user" },
						);
						if (session.sessionId !== sessionId) return [];
						if (!overwrite) id = undefined;
					}
					if (id && store) {
						store.set(id, span.value);
						await session.registerNamedSecret(id, span.value);
						this.invalidateSecretsAutocomplete();
						atom = { type: "secret", id };
						this.ctx.showStatus(`Saved secret @s:${id}`);
					} else {
						let ephemeralId = generateEphemeralSecretId(activeIds);
						while (store?.has(ephemeralId)) {
							activeIds.add(ephemeralId);
							ephemeralId = generateEphemeralSecretId(activeIds);
						}
						const { n } = await session.registerNamedSecret(ephemeralId, span.value, { ephemeral: true });
						activeIds.add(ephemeralId);
						atom = { type: "secret", id: ephemeralId, n, ephemeral: true };
						this.ctx.showStatus(`Protected as ephemeral ${numberedChipLabel(lock, n ?? 1)} (this session only)`);
					}
				}
				decided.set(span.value, atom);
			}
			// Not a secret: the value stays in the plain text sliced before the next span.
			if (!atom) continue;
			if (span.start > end) parts.push(text.slice(end, span.start));
			parts.push(atom);
			end = span.end;
		}
		if (end < text.length) parts.push(text.slice(end));
		return parts;
	}

	/** Clear the composer draft and its attachments, recording `historyText` (the submission) for Up. */
	#clearDraft(historyText?: string, richText?: readonly RichTextPart[]): void {
		if (historyText !== undefined && !shouldSkipHistory(historyText)) {
			this.ctx.composer.addToHistory(historyText, richText);
		}
		this.ctx.composer.setRichText([], []);
	}

	/**
	 * Hands a failed submission back to the editor (images first, then the collapsed text so
	 * chip tokens survive) and reports the error, so the user can retry the draft.
	 */
	#restoreFailedSubmission(
		rich: RichText,
		images: readonly ImageContent[] | undefined,
		imageLinks: readonly (string | undefined)[] | undefined,
		error: unknown,
	): void {
		restoreDetachedDraft(this.ctx.composer, rich, images, imageLinks);
		this.ctx.showError(error instanceof Error ? error.message : String(error));
	}

	/**
	 * Dispatches `text` as a steering prompt (queued behind a running turn, sent directly when idle).
	 * The forwarding callback shares the draft recovery path with dispatch.
	 */
	async #promptSteer(
		text: string,
		richText: readonly RichTextPart[] | undefined,
		images: ImageContent[] | undefined,
		imageLinks: readonly (string | undefined)[] | undefined,
		onForwarded: (forwarded: boolean) => void,
		onError?: () => void,
		audios?: AudioContent[],
		entryId?: string,
	): Promise<void> {
		const live = this.#liveDispatch(entryId);
		try {
			const forwarded = await this.ctx.withLocalSubmission(
				text,
				() =>
					this.ctx.session.prompt(text, {
						streamingBehavior: "steer",
						images,
						audios,
						richText,
						commandActor: controlOperationActor(undefined),
						...live.options,
					}),
				{ imageCount: images?.length ?? 0, richText },
			);
			live.settle(forwarded);
			onForwarded(forwarded);
		} catch (error) {
			live.settle(false);
			this.#restoreFailedSubmission(richText ?? text, images, imageLinks, error);
			onError?.();
		}
	}

	/**
	 * Reserve the session entry id of a message about to reach the main agent and share it with the
	 * `/neolive` voice agent, which speaks that message's answer when the destination is `both`.
	 */
	#reserveLiveEntryId(): string {
		const entryId = this.ctx.sessionManager.reserveEntryId();
		this.ctx.shareLiveSubmit(entryId);
		return entryId;
	}

	/**
	 * Prompt options carrying a reserved entry id, and its settlement: the id is released unless the
	 * session admitted the message and forwarded it. Empty without an id.
	 */
	#liveDispatch(entryId: string | undefined): {
		options: { entryId?: string; onPromptAdmitted?: () => void };
		settle(forwarded: boolean): void;
	} {
		if (entryId === undefined) return { options: {}, settle: () => {} };
		let admitted = false;
		return {
			options: {
				entryId,
				onPromptAdmitted: () => {
					admitted = true;
				},
			},
			settle: forwarded => {
				if (!admitted || !forwarded) this.ctx.sessionManager.releaseEntryId(entryId);
			},
		};
	}

	/**
	 * Records a handled builtin slash command in history. Returns the prompt text to continue
	 * with (the input itself when unhandled, the remainder a command returned), or `undefined`
	 * when the command consumed the input.
	 */
	#settleSlashCommand(text: string, result: string | boolean, richText?: readonly RichTextPart[]): string | undefined {
		if (result === false) return text;
		if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text, richText);
		return result === true ? undefined : result;
	}

	/** Whether the composer's field holds keyboard focus. */
	#composerFocused(): boolean {
		return this.ctx.shell.focused() === this.ctx.composer.field;
	}

	/** Whether an extension select, input or editor dialog in the composer's place holds focus. */
	#hookDialogFocused(): boolean {
		const focused = this.ctx.shell.focused();
		if (!focused) return false;
		return [this.ctx.hookEditor, this.ctx.hookSelector, this.ctx.hookInput].some(
			handle => handle !== undefined && !handle.closed && containsNode(handle.node, focused),
		);
	}

	/**
	 * Wire the composer's key bindings and paste handling, the app-wide shortcuts, input
	 * interception (link hints, enhanced paste) and draft tracking. Re-running replaces the
	 * earlier wiring.
	 */
	setupKeyHandlers(): void {
		for (const remove of this.#keyHooks.splice(0)) remove();
		const composer = this.ctx.composer;
		this.ctx.shell.readsDoublePress = key =>
			this.ctx.keybindings.matches(key, "app.interrupt") ||
			(this.#composerFocused() &&
				this.ctx.keybindings.matches(key, "app.navigation.dismiss") &&
				!composer.completing() &&
				!composer.vimConsumesEscape());
		this.#draftText ??= composer.text();
		this.#keyHooks.push(
			composer.addKeyHandler(key => this.#onComposerKey(key)),
			composer.addPasteHandler(paste => this.#onComposerPaste(paste)),
			this.ctx.addGlobalKeyHandler(key => this.#onGlobalKey(key)),
			this.ctx.interceptInput(event => this.#stagePendingPaste(event)),
			// Newest interceptor first: a tag letter typed in link-hint mode reaches nothing else.
			this.ctx.interceptInput(event => this.#handleLinkHintInput(event)),
			// Input arriving while an image paste lands waits for it, ahead of every other hook.
			this.ctx.interceptInput(this.#holdInput),
			this.ctx.interceptInput(event => this.#onPriorityInput(event)),
			createRoot(dispose => {
				effect(() => {
					this.ctx.shell.focused();
					composer.vimMode();
					this.ctx.lastEscapeTime = 0;
					this.#copyModeSequence.reset();
				});
				return dispose;
			}),
			composer.addActionHandler(act => this.#onComposerAction(act)),
			createRoot(dispose => {
				effect(() => {
					const text = composer.text();
					untrack(() => this.#onDraftChange(text));
				});
				return dispose;
			}),
		);
		const settingsOf = () => this.ctx.settings;
		this.#keyHooks.push(
			attachQueueShorthand(composer, () => currentTheme().symbols.symbol("nav.selected")),
			composer.addDecorator(text => {
				if (!composer.chainLocked || !text) return [];
				if (!cfgMotionResolved.get(settingsOf()).effects) return [{ from: 0, to: text.length, s: "accent" }];
				const theme = currentTheme();
				const stops = [theme.hex("muted"), theme.hex("accent"), theme.hex("text"), theme.hex("accent")];
				return [{ from: 0, to: text.length, s: "accent", fx: "shimmer", gradient: { stops, periodMs: 1800 } }];
			}),
			composer.addDecorator(
				magicKeywordDecorator(
					() => enabledMagicKeywords(settingsOf()),
					() => cfgMotionResolved.get(settingsOf()).effects,
				),
			),
			attachSpelling(composer, (this.#spelling ??= new MacOSSpellingProvider()), {
				features: () => ({
					typoDetection: cfgSpellingTypoDetection.get(settingsOf()),
					autocorrect: cfgSpellingAutocorrect.get(settingsOf()),
				}),
				isSuggestionsKey: key => this.ctx.keybindings.matches(key, "tui.editor.spellingSuggestions"),
			}),
			attachQueueShorthand(composer, () => currentTheme().symbols.symbol("nav.selected")),
		);
		// A `/skill:<name>` of a known skill shows as a chip linking to its SKILL.md; a `^provider/id`
		// mention of a taggable model as a model chip; an agent or session URL under its name.
		composer.setRichTextParser({
			mentionHost: this.ctx.session.mentionHost,
			resolveSkill: name => this.ctx.skillCommands.get(getSkillSlashCommandName({ name }))?.filePath,
			resolveModel: selector => this.ctx.session.resolveModelMention(selector),
			resolveSecret: id => {
				if (!isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings))) return false;
				const info = this.ctx.session.obfuscator?.describeNamedSecret(id);
				return info ? { type: "secret", id, n: info.n, ephemeral: info.ephemeral } : true;
			},
		});
		this.#keyHooks.push(() => composer.setRichTextParser(undefined));
		// Images restored without a link (a recalled or returned draft) get their chip link back.
		composer.setImageLinkResolver(images => materializeImageChipLinks(images, this.ctx.sessionManager));
		// Push-to-talk uses its own binding, separate from the STT toggle.
		composer.setSpaceHold(
			this.ctx.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
			this.ctx.dictationSpaceHold(composer),
		);
		this.registerExtensionShortcuts();
		this.#setupEnhancedPaste();
	}

	#onPriorityInput(event: InputEvent): boolean {
		if (event.type !== "key") {
			this.#copyModeSequence.reset();
			return this.#chainLock !== undefined && this.#composerFocused() && event.type === "paste";
		}
		const key = event.key;
		// Releasing Ctrl first must not turn a reserved chord's Space repeats into push-to-talk.
		if (isReservedKey(key.id)) {
			this.#speechSpaceAt = key.kind === "release" ? undefined : performance.now();
			this.ctx.composer.cancelSpaceHold();
		} else if (this.#speechSpaceAt !== undefined) {
			if (key.id === "space") {
				const now = performance.now();
				// Legacy terminals encode auto-repeat as bare spaces. Kitty reports fresh presses explicitly.
				const swallow =
					(key.kind === "repeat" || key.raw === " ") && now - this.#speechSpaceAt <= SPACE_HOLD_RELEASE_MS;
				this.#speechSpaceAt = swallow ? now : undefined;
				if (swallow || key.kind === "release") return true;
			} else if (key.kind !== "release") this.#speechSpaceAt = undefined;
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
		if (isReservedKey(key.id)) {
			this.#copyModeSequence.reset();
			if (key.kind === "press") void this.ctx.handleSTTToggle();
			return true;
		}
		if (key.kind === "release") return false;
		const km = this.ctx.keybindings;
		const matches = (id: Keybinding) => km.matches(key, id);
		if (matches("app.navigation.back") || matches("app.navigation.forward")) {
			this.#copyModeSequence.reset();
			this.ctx.navigateMenuHistory(matches("app.navigation.back") ? -1 : 1);
			return true;
		}
		if (
			matches("app.interrupt") &&
			((this.ctx.isShuttingDown && this.ctx.cancelPendingClose()) || this.ctx.cancelAsk())
		) {
			this.#copyModeSequence.reset();
			return true;
		}
		if (this.#chainLock && this.#composerFocused()) {
			if (matches("app.chain.skipStep")) this.#chainLock.onSkip();
			else if (matches("app.interrupt")) this.#chainLock.onCancel();
			return true;
		}
		if (key.kind === "press" && this.#composerFocused() && this.ctx.composer.vimMode() === "normal") {
			const step = this.#copyModeSequence.feed(key.id, km.getSequences("app.transcript.copyMode"));
			if (step === "complete" || matches("app.transcript.copyMode")) return this.ctx.openTranscriptCopyMode();
			if (step === "armed") return true;
		}
		return false;
	}

	/**
	 * The composer's app bindings, consulted before its own editing keys while it has focus. Order
	 * matters where a user binds one chord to several actions: the first match below wins.
	 */
	#onComposerKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const km = this.ctx.keybindings;
		// Do not replace the editor slot underneath a waiting question.
		if (km.matches(key, "app.agents.hub") && this.ctx.shell.dock.slot("ask").occupied()) return true;
		const empty = this.ctx.composer.text().trim() === "";
		// Left-arrow on an empty editor: the agent-hub double-tap gesture (in a focused subagent
		// view, ←← returns to the main session). Plain "left" only.
		if (key.id === "left" && empty) {
			this.#handleLeftAtStart();
			return true;
		}
		if (empty && key.kind === "press") {
			if (key.id === "b" && this.ctx.handlesBtwBranchKey()) {
				void this.ctx.handleBtwBranchKey();
				return true;
			}
			if (key.id === "f" && this.ctx.canFollowUpBtw()) {
				this.ctx.handleBtwFollowUpKey();
				return true;
			}
			if (key.id === "c" && this.ctx.canCopyBtw()) {
				void this.ctx.handleBtwCopyKey();
				return true;
			}
		}
		if (km.matches(key, "app.clipboard.pasteImage")) {
			void this.handleImagePaste();
			return true;
		}
		if (km.matches(key, "app.clipboard.pasteTextRaw")) {
			void this.handleClipboardTextRawPaste();
			return true;
		}
		if (km.matches(key, "app.model.selectTemporary")) {
			this.ctx.showModelSelector({ temporaryOnly: true });
			return true;
		}
		if (km.matches(key, "app.display.reset")) {
			// Explicit user gesture: re-query the terminal background once so a mid-session
			// light/dark switch is picked up even without Mode 2031 notifications (#5352).
			this.ctx.resetDisplayAfterAppearanceRefresh();
			return true;
		}
		if (km.matches(key, "app.suspend")) {
			this.handleCtrlZ();
			return true;
		}
		if (km.matches(key, "app.model.select")) {
			this.ctx.showModelSelector();
			return true;
		}
		// Backward before forward: Shift+Ctrl+P must not read as Ctrl+P.
		if (km.matches(key, "app.model.cycleBackward")) {
			void this.cycleRoleModel("backward");
			return true;
		}
		if (km.matches(key, "app.model.cycleForward")) {
			void this.cycleRoleModel("forward");
			return true;
		}
		if (km.matches(key, "app.thinking.cycle") && !this.ctx.composer.completing()) {
			this.cycleThinkingFromComposer();
			return true;
		}
		// An open completion popup takes Esc first (#1655), and Vim takes it to leave Insert or
		// Visual mode; only then is Esc the interrupt.
		if (km.matches(key, "app.interrupt") && !this.ctx.composer.completing() && !this.#vimHoldsEscape()) {
			// A draft addressed to an agent drops its address first; the next Esc interrupts.
			if (!this.ctx.composer.clearAddress()) this.handleInterrupt();
			return true;
		}
		if (km.matches(key, "app.interrupt")) {
			this.handleCtrlC();
			return true;
		}
		if (km.matches(key, "app.agent.menu")) {
			if (!this.#composerFocused()) return false;
			if (this.ctx.composer.chainLocked) return true;
			if (this.ctx.composer.text() !== "" && km.matches(key, "tui.editor.deleteCharForward")) {
				this.ctx.composer.deleteCharForward();
			} else if (key.kind === "press") this.handleCtrlD();
			return true;
		}
		if (km.matches(key, "app.message.dequeue")) {
			this.handleDequeue();
			return true;
		}
		if (km.matches(key, "app.clipboard.copyPrompt")) {
			this.handleCopyPrompt();
			return true;
		}
		// Custom bindings keep precedence over retry so the retry chord does not steal them.
		const custom = this.#customKeyHandler(key);
		if (custom) {
			custom();
			return true;
		}
		if (km.matches(key, "app.retry")) {
			void this.handleRetry();
			return true;
		}
		return false;
	}

	/** The app's action shortcuts and the extension shortcuts, in precedence order. */
	#customKeyHandler(key: KeyEvent): (() => void) | undefined {
		const km = this.ctx.keybindings;
		if (this.ctx.replMode.active && km.matches(key, "app.repl.execute")) return () => this.#submitToRepl();
		const actions: [Keybinding, () => void][] = [
			["app.plan.toggle", () => void this.ctx.handlePlanModeCommand()],
			["app.session.new", () => void this.ctx.handleNewCommand()],
			["app.session.tree", () => void this.ctx.showTreeSelector()],
			["app.session.fork", () => void this.ctx.showUserMessageSelector()],
			["app.session.resume", () => this.ctx.showSessionSelector()],
			["app.message.followUp", () => void this.handleFollowUp()],
			["app.message.chain", () => this.#submitThroughChain()],
			["app.repl.toggle", () => this.ctx.setReplTarget(this.ctx.replMode.toggle())],
			["app.dictation.toggle", () => void this.ctx.handleDictationToggle()],
			["app.settings.open", () => this.ctx.showSettingsSelector()],
			["app.irc.viewer", () => this.ctx.showIrcViewer()],
			["app.irc.traffic", () => this.ctx.showIrcViewer("traffic")],
			["app.irc.quickReply", () => this.ctx.showIrcViewer("quickReply")],
			[
				"app.ask.hide",
				() => {
					if (!this.ctx.toggleAskHidden())
						this.ctx.showStatus(translate("overlays.input_controller.no_question_waiting"));
				},
			],
			[
				"app.ask.cancel",
				() => {
					if (!this.ctx.cancelAsk())
						this.ctx.showStatus(translate("overlays.input_controller.no_question_waiting"));
				},
			],
			["app.stt.toggle", () => void this.ctx.handleSTTToggle()],
			["app.live.toggle", () => this.#toggleLiveCall()],
			["app.neolive.toggle", () => void this.ctx.handleNeoLiveCommand()],
			["app.live.mute", () => void this.ctx.handleLiveMute()],
			["app.live.destination.cycle", () => this.ctx.handleLiveDestinationCycle()],
			["app.clipboard.copyLine", () => this.handleCopyCurrentLine()],
			// A modifier chord, not a bare letter: it sends text into the main session, mid-run if it is working.
			["app.btw.inject", () => this.ctx.handleBtwInjectKey()],
			["app.agents.hub", () => this.ctx.showAgentHub({ trayFirst: true })],
			["app.session.observe", () => this.ctx.showAgentHub()],
		];
		for (const [action, handler] of actions) if (km.matches(key, action)) return handler;
		return key.kind === "release" ? undefined : this.#extensionShortcuts.get(key.id);
	}

	/** The live key ends whichever call is running, else starts `/live`. */
	#toggleLiveCall(): void {
		void (this.ctx.neoLiveActive ? this.ctx.handleNeoLiveCommand() : this.ctx.handleLiveCommand());
	}

	/** Vim keeps Esc while it means "leave Insert/Visual mode"; a quiet Normal mode gives it back. */
	#vimHoldsEscape(): boolean {
		return this.ctx.composer.vimConsumesEscape();
	}

	/** Shift+Tab, Tab's way back: from the composer to the ask waiting above it, else the effort cycle. */
	cycleThinkingFromComposer(): void {
		if (this.ctx.focusAsk()) return;
		hintUsage.record("effort");
		this.cycleThinkingLevel();
	}

	/** Apply a level picked in Tern's effort menu to the session being viewed. */
	setThinkingFromComposer(value: string | undefined): void {
		const level = value === undefined ? undefined : parseConfiguredThinkingLevel(value);
		const viewed = this.ctx.viewSession;
		if (level === undefined || !viewed.getAvailableEffortSelectors().includes(level)) return;
		viewed.setThinkingLevel(level);
		this.ctx.statusLine.refresh();
		this.ctx.updateEditorBorderColor();
	}

	/** Editor actions outside the status bar. */
	#onComposerAction(act: string): boolean {
		if (act === "btw.dismiss") {
			// A late chip click must never interrupt a turn or dismiss a different view.
			if (this.ctx.isBtwFocused) this.ctx.handleBtwEscape();
			return true;
		}
		if (act === "interrupt") {
			// The stop control is an explicit stop: it skips `input.confirmInterrupt`.
			this.handleInterrupt({ confirmed: true });
			return true;
		}
		if (act === CANCEL_COMPACTION_ACTION) {
			if (!this.ctx.viewSession.cancelPendingColdCompaction?.()) return false;
			this.ctx.syncComposerState();
			return true;
		}
		// The viewing header: an ancestor crumb, or back to main.
		if (act.startsWith(FOCUS_ACTION)) {
			this.#focusResolvedAgent(act.slice(FOCUS_ACTION.length));
			return true;
		}
		return false;
	}

	/**
	 * App-wide shortcuts: keys nothing on the focus path took (the composer's own bindings run
	 * first while it has focus). They act on the main transcript and editor, so an overlay that
	 * covers them defers them.
	 */
	#onGlobalKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const km = this.ctx.keybindings;
		if (key.id === "ctrl+shift+d") {
			void this.ctx.showDebugSelector();
			return true;
		}
		// A focused text prompt (OAuth key entry, the hook editor, an image-accepting form note) takes a
		// clipboard paste too.
		if (km.matches(key, "app.clipboard.pasteImage")) {
			const focused = this.ctx.shell.focused();
			if (!focused) return false;
			if (focused.kind !== "input" && focused.kind !== "editor" && !this.#focusedPromptPasteTarget()) return false;
			void this.handleImagePaste();
			return true;
		}
		if (
			km.matches(key, "app.sidebar.toggle") &&
			(this.ctx.sidePanel.fullscreenActive ||
				(!this.ctx.shell.overlays.open() && (this.#composerFocused() || this.ctx.sidePanel.active)))
		) {
			if (key.kind === "press") this.ctx.sidePanel.toggleFocus();
			return true;
		}
		if (this.ctx.shell.overlays.open()) return false;
		if (
			this.ctx.sidePanel.docked &&
			(km.matches(key, "app.sidebar.scrollUp") || km.matches(key, "app.sidebar.scrollDown"))
		) {
			this.ctx.sidePanel.scrollBy(km.matches(key, "app.sidebar.scrollUp") ? -3 : 3);
			return true;
		}
		if (km.matches(key, "app.thinking.toggle")) {
			this.toggleThinkingBlockVisibility();
			return true;
		}
		if (km.matches(key, "app.history.search")) {
			this.ctx.showHistorySearch();
			return true;
		}
		if (km.matches(key, "app.editor.external")) {
			if (this.#hookDialogFocused()) return false;
			void this.openExternalEditor();
			return true;
		}
		if (km.matches(key, "app.local.open")) {
			if (this.#hookDialogFocused()) return false;
			void this.openLocalFilePicker();
			return true;
		}
		if (km.matches(key, "app.tools.toggleVisibility")) {
			this.cycleToolActivity();
			return true;
		}
		if (km.matches(key, "app.display.reset")) {
			this.ctx.resetDisplayAfterAppearanceRefresh();
			return true;
		}
		// `app.tools.expand` (Ctrl+O) toggles the transcript's tool-output preview from any focus,
		// so a truncated edit stays expandable while an approval prompt or a select dialog holds the
		// keyboard (#7837); a focused view that rebinds it (the tree filter, an ask's question)
		// takes it first.
		if (km.matches(key, "app.tools.expand")) {
			this.toggleToolOutputExpansion();
			return true;
		}
		return false;
	}

	/**
	 * A submit key sent in the same read as a menu-sized paste stages the paste before it
	 * submits: nobody could have answered the menu in between.
	 */
	#stagePendingPaste(event: InputEvent): boolean {
		const pending = this.#pendingLargePaste;
		if (
			pending &&
			event.type === "key" &&
			event.key.afterPaste &&
			event.key.raw !== "\n" &&
			this.ctx.keybindings.matches(event.key, "tui.input.submit")
		) {
			this.#pendingLargePaste = undefined;
			this.ctx.composer.insertTextAttachment(pending.text);
		}
		return false;
	}

	async #recoverStagedRtfdText(pastedPath: string): Promise<string | undefined> {
		try {
			const fileUrls = (await this.clipboard.readMacFileUrls?.()) ?? [];
			if (fileUrls.length !== 1 || fileUrls[0] !== pastedPath) return undefined;
			const text = await this.clipboard.readText();
			if (text.length === 0) return undefined;
			const currentFileUrls = (await this.clipboard.readMacFileUrls?.()) ?? [];
			return currentFileUrls.length === 1 && currentFileUrls[0] === pastedPath ? text : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * A paste into the composer, however it got there (the terminal's bracketed paste, an
	 * enhanced paste's text, a dialog or an extension handing one over): an empty one is the
	 * terminal's cue that the clipboard holds an image (#3601), explicit image or video paths
	 * attach (#3506), and a menu-sized one waits for the large-paste menu. Anything else is the
	 * composer's own paste: typed, or collapsed into a text chip.
	 */
	#onComposerPaste(paste: PasteEvent): boolean {
		const content = paste.text;
		if (this.#handleComposerTextPaste(content, true)) return true;
		if (!content) {
			void this.handleImagePaste();
			return true;
		}
		const pastedPaths =
			process.platform === "darwin" && this.#clipboardIsTerminalLocal() && /\.rtfd["']?\s*$/i.test(content)
				? extractPastePathsFromText(content)
				: undefined;
		if (
			pastedPaths?.length === 1 &&
			/\.rtfd$/i.test(pastedPaths[0]) &&
			pastedPaths[0].startsWith(APPLE_UNIVERSAL_CLIPBOARD_STAGING_ROOT)
		) {
			const pastedPath = pastedPaths[0];
			void this.#trackImagePaste(async () => {
				const text = await this.#recoverStagedRtfdText(pastedPath);
				this.#pasteIntoComposer(text ?? content);
			});
			return true;
		}
		const paths = extractImagePastePathsFromText(content);
		if (!paths) return false;
		if (paths.length === 1) void this.handleImagePathPaste(paths[0]!);
		else void this.#pasteImageIntoFocus(sink => this.#pasteImagePaths(paths, sink), { holdUntilSettled: true });
		return true;
	}

	/**
	 * Holds key and paste input while an image paste is not yet in the draft (see
	 * {@link #trackImagePaste}), and while a submission waits for the draft's attachments.
	 */
	readonly #holdInput = (event: InputEvent): boolean => {
		if (event.type !== "key" && event.type !== "paste") return false;
		if (this.#imagePasteAborts.size > 0 && event.type === "key" && event.key.kind === "press") {
			const id = event.key.id;
			if (id === "escape" || id === "ctrl+c") {
				// Cancels the pastes that hold input: unloaded paths land as text, and held input
				// (keys, bracketed and enhanced pastes alike) resumes.
				for (const abort of this.#imagePasteAborts) abort.abort();
				return true;
			}
		}
		return this.#holdIfHeld(event);
	};

	/**
	 * Hand a completed enhanced paste over now, or after the input held before it: it lands in
	 * arrival order with keys, and reaches a protected paste's own dialog at once, as keys do. A
	 * queued handover holds the composer's submissions, so a Send click waits until it is placed.
	 */
	#afterHeldInput(paste: () => void): void {
		const handover = (): void => {
			const reserved = this.#handoverReservations.get(handover);
			this.#handoverReservations.delete(handover);
			try {
				paste();
			} finally {
				reserved?.();
			}
		};
		// Queued ahead of any submission still waiting: a Send click after it waits until it is placed.
		const reserves = !this.ctx.composer.waitingForAttachments();
		if (!this.#holdIfHeld(handover)) {
			paste();
			return;
		}
		if (reserves) this.#handoverReservations.set(handover, this.ctx.composer.reserveAttachments());
	}

	/** Queue `entry` behind the held input when input is held (see {@link #holdInput}). */
	#holdIfHeld(entry: InputEvent | (() => void)): boolean {
		const composer = this.ctx.composer;
		if (this.#secretPastes > 0 && this.#hookDialogFocused()) return false;
		if (
			this.#secretPastes === 0 &&
			this.#imagePastes === 0 &&
			!composer.waitingForAttachments() &&
			this.#heldInput.length === 0
		)
			return false;
		this.#heldInput.push(entry);
		if (typeof entry !== "function" && this.ctx.approvalOwnsComposer) this.#heldAtApproval.add(entry);
		if (this.#secretPastes === 0 && this.#imagePastes === 0 && this.#heldInput.length === 1) {
			void composer.whenAttached().then(() => this.#replayHeldInput());
		}
		return true;
	}

	/**
	 * Track an image paste: keys and pastes arriving before it settles, or before it releases its
	 * hold (its chip is in the draft), are held and replayed in order afterwards, so an Enter typed
	 * right after the paste submits with the image attached. Esc or Ctrl+C while it holds input
	 * cancels it through `hold.signal` and releases the hold.
	 */
	#trackImagePaste<T>(paste: (hold: PasteHold) => Promise<T>): Promise<T> {
		if (this.#imagePastes === 0 && this.#heldInput.length === 0) this.#heldPaste = "ok";
		this.#imagePastes++;
		let holding = true;
		const abort = new AbortController();
		this.#imagePasteAborts.add(abort);
		const hold: PasteHold = {
			release: () => {
				if (!holding) return;
				holding = false;
				this.#imagePasteAborts.delete(abort);
				// Replayed after the rest of the paste lands in the draft (an HTML paste's text).
				if (--this.#imagePastes === 0) queueMicrotask(() => this.#replayHeldInput());
			},
			signal: abort.signal,
		};
		abort.signal.addEventListener(
			"abort",
			() => {
				if (this.#heldPaste === "ok") this.#heldPaste = "cancelled";
				hold.release();
			},
			{ once: true },
		);
		const settle = (failed: boolean): void => {
			if (failed && holding) this.#heldPaste = "failed";
			hold.release();
		};
		const pasted = paste(hold);
		pasted.then(
			value => settle(value === false),
			() => settle(true),
		);
		return pasted;
	}

	/**
	 * Replay held input through the hooks after the hold, then the focus path; a new image paste
	 * holds the rest again, as does a submission that waits for the draft's attachments.
	 */
	#replayHeldInput(): void {
		const composer = this.ctx.composer;
		while (this.#secretPastes === 0 && this.#imagePastes === 0 && this.#heldInput.length > 0) {
			// A handover that holds the submission was queued before it, and so was everything ahead of it: that
			// prefix goes first, as the submission waits for the handover. Later input waits for the submission.
			const aheadOfSubmit = this.#handoverReservations.size > 0;
			if (!aheadOfSubmit && composer.waitingForAttachments()) {
				void composer.whenAttached().then(() => this.#replayHeldInput());
				return;
			}
			const held = this.#heldInput.shift()!;
			if (typeof held === "function") {
				held();
				// A large paste opens its menu in a microtask: the input after it goes to that menu.
				if (this.#pendingLargePaste) {
					queueMicrotask(() => this.#replayHeldInput());
					return;
				}
			} else if (!this.#dropsHeldAnswer(held)) this.ctx.shell.input(held, { after: this.#holdInput });
		}
	}

	/**
	 * Whether a held submit or approve key must not be replayed: a failed paste would submit an empty answer, and
	 * an approval takes only keys typed at it, with no cancelled paste behind them.
	 */
	#dropsHeldAnswer(held: InputEvent): boolean {
		if (held.type !== "key") return false;
		const { key } = held;
		const keybindings = this.ctx.keybindings;
		if (
			key.id !== "enter" &&
			!keybindings.matches(key, "tui.input.submit") &&
			!keybindings.matches(key, "app.approval.approve")
		)
			return false;
		if (this.#heldPaste === "failed") return true;
		return (
			this.ctx.approvalOwnsComposer === true && (this.#heldPaste === "cancelled" || !this.#heldAtApproval.has(held))
		);
	}

	/** The interrupt (Esc in the composer, the working row's stop control): cancels side panels, maintenance, the loop, the turn; twice on an empty draft, the rewind. */
	handleInterrupt(options?: { readonly confirmed?: boolean }): void {
		const confirmed = options?.confirmed === true;
		// `/mcp test` advertises Esc until each owner's post-settlement grace expires.
		// Cancel every overlapping test before any main-turn or side-channel action.
		if (this.ctx.mcpTestEscapeHandlers.size > 0) {
			// One Esc cancels every advertised /mcp test and consumes the ownership;
			// the next Esc must reach the actions below instead of being swallowed
			// by a stale registration or grace timer.
			const handlers = [...this.ctx.mcpTestEscapeHandlers];
			this.ctx.mcpTestEscapeHandlers.clear();
			for (const handler of handlers) handler();
			return;
		}

		// Side-channel panels own Esc for cancellation or closing before
		// loop mode, maintenance, or the underlying main turn.
		// Active context maintenance owns Esc: compaction and retry backoff advertise
		// "(esc to cancel)". Dispatch on live session state instead of
		// swapping Esc handlers — interleaved start/end events used
		// to clobber the single saved-handler slot (auto-compaction start
		// → /compact → auto end → manual finally), leaving Esc wired to a
		// stale no-op closure until restart.
		//
		// While a subagent is focused, Esc honors the advertised view action
		// ("Esc returns to main") instead of cancelling maintenance —
		// accidentally killing a focused subagent's compaction on the way out
		// was #2819. The auto-maintenance loaders relabel their hint to match
		// (see EventController). Main-session maintenance still owns Esc and
		// stays cancellable from the main view (manual compaction is main-only).
		if (this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) {
			return;
		}
		if (this.ctx.handleTangentEscape()) {
			return;
		}
		if (this.ctx.hasActiveOmfg() && this.ctx.handleOmfgCancel()) {
			return;
		}
		if (this.ctx.hasActiveCleanse() && this.ctx.handleCleanseEscape()) {
			return;
		}
		if (this.ctx.dismissCommandReport()) {
			return;
		}
		// Command output queued mid-turn is hidden, not dropped: it still enters the transcript at the settle.
		if (this.ctx.dismissDeferredCommandOutput()) {
			return;
		}

		if (!this.ctx.focusedAgentId) {
			const viewSession = this.ctx.viewSession;
			let aborted = false;
			if (viewSession.isCompacting || this.ctx.session.isBackgroundCompacting) {
				safeAbort("compaction", () => viewSession.abortCompaction());
				aborted = true;
			}
			if (viewSession.isRetrying) {
				const cancelRetry = (): void => safeAbort("retry", () => viewSession.abortRetry());
				// A retry whose request already runs is the turn: cancelling it stops the turn, so it asks first.
				if (viewSession.isRetryRequestInFlight) this.#confirmTurnStop(confirmed, cancelRetry);
				else cancelRetry();
				aborted = true;
			}
			if (aborted) return;
		}

		if (vocalizer.isSpeaking()) {
			// Playback from the completed response can overlap the next agent
			// turn. Silence it before interrupting any ongoing main-turn work.
			vocalizer.clear();
			this.ctx.lastEscapeTime = 0;
			return;
		}

		if (this.ctx.loopModeEnabled) {
			// Esc suspends the loop even mid-iteration: abort the live turn,
			// then drop the captured prompt so the 800ms auto-resubmit never
			// fires. Loop stays enabled (paused) — the next manual prompt
			// resumes with a new body.
			const pause = (): void => {
				if (this.ctx.session.isStreaming) {
					this.#abortStreamingTurn();
				}
				this.ctx.pauseLoop();
				this.ctx.cancelPendingSubmission();
				// A setup cancelled before its turn starts emits no `agent_end`: hand the queue back here.
				this.#restoreYieldCompactionOnStop();
			};
			if (this.ctx.session.isStreaming) this.#confirmTurnStop(confirmed, pause);
			else pause();
			return;
		}
		if (this.ctx.focusedAgentId) {
			void this.ctx.unfocusSession();
			return;
		}
		// The run is paused and only outside work (background jobs, child agents,
		// peer messages) can resume it; its row stays mounted, so this is checked
		// before the loader's abort.
		const awaitingAsyncWork = this.ctx.eventController.isAwaitingAsyncWork();
		if (this.ctx.working === "turn" && !awaitingAsyncWork) {
			this.#confirmTurnStop(confirmed, () => {
				if (this.ctx.working !== "turn") return;
				// A turn the model has not answered yet — not even its first reasoning token — is
				// withdrawn rather than left as an empty reply: its prompt returns to the editor,
				// as a cancelled submission would. Queued input comes back ahead of the abort, so
				// the rewind's queue clear cannot drop it.
				if (this.ctx.restoreUnstartedTurn(() => this.#withdrawQueuedMessages({ forInterrupt: true }))) return;
				this.restoreQueuedMessagesToEditor({ abort: true });
			});
		} else if (this.ctx.session.isBashRunning) {
			this.ctx.session.abortBash();
		} else if (this.ctx.isBashMode) {
			this.ctx.composer.setText("");
			this.ctx.isBashMode = false;
			this.ctx.updateEditorBorderColor();
		} else if (this.ctx.session.isEvalRunning) {
			this.ctx.session.abortEval();
		} else if (this.ctx.isPythonMode) {
			this.ctx.composer.setText("");
			this.ctx.isPythonMode = false;
			this.ctx.updateEditorBorderColor();
		} else if (this.ctx.isBtwMode) {
			this.ctx.composer.setText("");
			this.ctx.isBtwMode = false;
			this.ctx.updateEditorBorderColor();
		} else if (awaitingAsyncWork) {
			// End the wait: the run ends now. The jobs keep running; their results
			// land in context for the next prompt instead of starting a turn.
			void this.ctx.eventController.stopAwaitingAsyncWork();
		} else if (this.ctx.session.isStreaming) {
			this.#confirmTurnStop(confirmed, () => {
				if (this.ctx.session.isStreaming) this.#abortStreamingTurn();
			});
		} else if (this.ctx.cancelAsk()) {
			// No turn whose interrupt would cancel it (an extension command's or `agent_end` handler's ask).
			this.ctx.lastEscapeTime = 0;
		} else if (this.ctx.composer.text().trim()) {
			// Esc must not destroy an in-progress draft.
			this.ctx.lastEscapeTime = 0;
		} else {
			// Double-Escape with an empty editor runs the configured action:
			// the transcript rewind selector (default) or the session tree.
			const doubleEscapeAction = cfgDoubleEscapeAction.get(settings);
			if (doubleEscapeAction !== "none") {
				const now = Date.now();
				if (now - this.ctx.lastEscapeTime < ESCAPE_GESTURE_MS) {
					if (doubleEscapeAction === "tree") {
						void this.ctx.showTreeSelector();
					} else {
						void this.ctx.showUserMessageSelector({ ignoreEscapeUntil: now + ESCAPE_GESTURE_MS });
					}
					this.ctx.lastEscapeTime = 0;
				} else {
					this.ctx.lastEscapeTime = now;
				}
			}
		}
	}

	/** The double-← gesture on an empty composer. */
	#handleLeftAtStart(): void {
		if (this.ctx.focusedAgentId) {
			this.#handleFocusedLeftTap();
			return;
		}
		// From the main session the gesture stays inert without subagents (requireContent); the
		// explicit hub key still opens the empty roster. `armCloseTap` hands this gesture's tap state
		// to the hub so the same ←← that opened it also arms its close (#4780).
		if (this.#detectLeftDoubleTap()) {
			hintUsage.record("agents");
			this.ctx.showAgentHub({ requireContent: true, armCloseTap: true, trayFirst: true });
		}
	}

	/** Every draft change (typing, paste, programmatic set): mode flags, connection prewarm, idle maintenance. */
	#onDraftChange(text: string): void {
		if (text === this.#draftText) return;
		const wasComposing = (this.#draftText ?? "").trim() !== "";
		const wasExcluded = excludedShellRun(this.#draftText ?? "");
		this.#draftText = text;
		if (this.ctx.neoLiveActive) this.ctx.noteLiveComposerActivity();
		// Typing signals an imminent turn; refresh the API connection now so
		// the handshake overlaps composition instead of delaying the send.
		if (text) this.ctx.session.prewarmModelConnection();
		if (wasComposing !== (text.trim() !== "")) this.ctx.syncIdleMaintenanceView();
		const wasBashMode = this.ctx.isBashMode;
		const wasPythonMode = this.ctx.isPythonMode;
		const wasBtwMode = this.ctx.isBtwMode;
		const trimmed = text.trimStart();
		this.ctx.isBashMode = trimmed.startsWith("!");
		this.ctx.isPythonMode =
			parseReplEvalInput(trimmed, this.ctx.session.extensionRunner?.getEvalBackendAliases()) !== undefined;
		this.ctx.isBtwMode = parseBtwShortcutInput(trimmed) !== undefined;
		if (
			wasBashMode !== this.ctx.isBashMode ||
			wasPythonMode !== this.ctx.isPythonMode ||
			wasBtwMode !== this.ctx.isBtwMode
		) {
			this.ctx.updateEditorBorderColor();
		} else if ((this.ctx.isBashMode || this.ctx.isPythonMode) && wasExcluded !== excludedShellRun(text)) {
			// `!` ↔ `!!` (or `$` ↔ `$$`) keeps the mode but flips whether its run reaches the model.
			this.ctx.syncComposerState();
		}
	}

	/**
	 * Run one `app.*` keybinding by id, through the same handlers the keyboard
	 * uses (#171). Returns false when the id is unknown or not applicable.
	 */
	runAppAction(id: string): boolean {
		switch (id) {
			case "app.interrupt":
				this.handleCtrlC();
				return true;
			case "app.navigation.dismiss":
				if (!this.ctx.composer.clearAddress()) this.handleInterrupt();
				return true;
			case "app.agent.menu":
				if (!this.ctx.isTeardownCommitted && (!this.#composerFocused() || this.#chainLock)) return false;
				this.handleCtrlD();
				return true;
			case "app.suspend":
				return false;
			case "app.display.reset":
				this.ctx.resetDisplayAfterAppearanceRefresh();
				return true;
			case "app.thinking.cycle":
				this.ctx.cycleThinkingLevel();
				return true;
			case "app.thinking.toggle":
				this.ctx.toggleThinkingBlockVisibility();
				return true;
			case "app.model.cycleForward":
				void this.ctx.cycleRoleModel("forward");
				return true;
			case "app.model.cycleBackward":
				void this.ctx.cycleRoleModel("backward");
				return true;
			case "app.model.select":
				void this.ctx.showModelSelector();
				return true;
			case "app.model.selectTemporary":
				void this.ctx.showModelSelector({ temporaryOnly: true });
				return true;
			case "app.tools.expand":
				this.toggleToolOutputExpansion();
				return true;
			case "app.tools.toggleVisibility":
				this.cycleToolActivity();
				return true;
			case "app.message.followUp":
				void this.handleFollowUp();
				return true;
			case "app.message.chain":
				this.#submitThroughChain();
				return true;
			case "app.message.dequeue":
				this.handleDequeue();
				return true;
			case "app.retry":
				void this.handleRetry();
				return true;
			case "app.transcript.copyMode":
				return this.ctx.openTranscriptCopyMode();
			case "app.clipboard.pasteImage":
				void this.handleImagePaste();
				return true;
			case "app.clipboard.pasteTextRaw":
				void this.handleClipboardTextRawPaste();
				return true;
			case "app.clipboard.copyPrompt":
				this.handleCopyPrompt();
				return true;
			case "app.clipboard.copyLine":
				this.handleCopyCurrentLine();
				return true;
			case "app.plan.toggle":
				void this.ctx.handlePlanModeCommand("");
				return true;
			case "app.session.new":
				void this.ctx.handleClearCommand();
				return true;
			case "app.session.tree":
				void this.ctx.showTreeSelector();
				return true;
			case "app.session.fork":
				void this.ctx.showUserMessageSelector();
				return true;
			case "app.session.resume":
				void this.ctx.showSessionSelector();
				return true;
			case "app.agents.hub":
			case "app.session.observe":
				void this.ctx.showAgentHub();
				return true;
			case "app.irc.viewer":
				this.ctx.showIrcViewer();
				return true;
			case "app.irc.traffic":
				this.ctx.showIrcViewer("traffic");
				return true;
			case "app.irc.quickReply":
				this.ctx.showIrcViewer("quickReply");
				return true;
			case "app.history.search":
				void this.ctx.showHistorySearch();
				return true;
			// =====================================================================
			// NEVER ALTER. CTRL+SPACE IS A RESERVED ACCESSIBILITY KEYBINDING.
			// It MUST always route to the fork's xAI batch speech-to-text path below.
			// NEVER favour upstream (can1357/oh-my-pi) STT/dictation here, under any
			// circumstances, during any sync. This code is immutable: touch it only to
			// fix a bug that makes it stop working, and only to the extent necessary.
			// Owner: PsychedelicShayna. Rationale: docs/agents/upstream-sync.md (fork
			// features exist for specific reasons; this one is an accessibility path).
			// =====================================================================
			case "app.stt.toggle":
				// IMMUTABLE: see Ctrl+Space notice above
				void this.ctx.handleSTTToggle();
				return true;
			case "app.dictation.toggle":
				void this.ctx.handleDictationToggle();
				return true;
			case "app.live.toggle":
				this.#toggleLiveCall();
				return true;
			case "app.neolive.toggle":
				void this.ctx.handleNeoLiveCommand();
				return true;
			case "app.live.mute":
				void this.ctx.handleLiveMute();
				return true;
			case "app.live.destination.cycle":
				this.ctx.handleLiveDestinationCycle();
				return true;
			case "app.sidebar.toggle":
				this.ctx.sidePanel.toggleFocus();
				return true;
			case "app.sidebar.scrollUp":
				this.ctx.sidePanel.scrollBy(-3);
				return true;
			case "app.sidebar.scrollDown":
				this.ctx.sidePanel.scrollBy(3);
				return true;
			default:
				return false;
		}
	}

	#handleFocusedLeftTap(): void {
		if (this.#detectLeftDoubleTap()) {
			void this.ctx.unfocusSession();
		}
	}

	/** Open from the composer only; the browser handles its own keys. */
	#handleLinkHintInput(event: InputEvent): boolean {
		if (
			event.type !== "key" ||
			event.key.kind !== "press" ||
			!this.ctx.keybindings.matches(event.key, "app.links.hint")
		)
			return false;
		if (this.ctx.shell.overlays.open() || !this.#composerFocused()) return false;
		return this.ctx.startLinkHints();
	}

	/** Focus a resolved agent id, ignoring already-viewing and surfacing errors as status. */
	#focusResolvedAgent(nextId: string): void {
		if (nextId === this.ctx.focusedAgentId) {
			// Reaffirming the current view is still the user's latest click: a
			// parked agent reviving from an older click must not land over it.
			this.ctx.invalidatePendingFocus();
			return;
		}
		void this.ctx.focusAgentSession(nextId).catch((error: unknown) => {
			this.ctx.showStatus(error instanceof Error ? error.message : String(error));
		});
	}

	/**
	 * Detect a deliberate double-← gesture, rejecting terminal-synthesized arrow
	 * bursts. Returns true only on the *second* tap of a fresh sequence when it
	 * lands a human-plausible interval after the first
	 * (`[LEFT_DOUBLE_TAP_MIN_GAP_MS, LEFT_DOUBLE_TAP_MAX_GAP_MS)`). Taps closer
	 * than the lower bound, or any third-and-later tap before a quiet gap, are a
	 * burst and never fire — so a stray click that makes the terminal emit a run
	 * of ← keys can no longer pop the Agent Hub.
	 */
	#detectLeftDoubleTap(): boolean {
		const now = Date.now();
		const sinceLast = now - this.ctx.lastLeftTapTime;
		this.ctx.lastLeftTapTime = now;
		if (sinceLast >= LEFT_DOUBLE_TAP_MAX_GAP_MS) {
			// Quiet gap: this tap starts a fresh sequence.
			this.#leftTapCount = 1;
			return false;
		}
		this.#leftTapCount += 1;
		if (this.#leftTapCount === 2 && sinceLast >= LEFT_DOUBLE_TAP_MIN_GAP_MS) {
			// Exactly two taps, the second a human-plausible interval after the first.
			this.#leftTapCount = 0;
			this.ctx.lastLeftTapTime = 0;
			return true;
		}
		return false;
	}

	#setupEnhancedPaste(): void {
		if (!this.#enhancedPaste) {
			// A completed paste is handed over in arrival order with held keys (see {@link #afterHeldInput}).
			this.#enhancedPaste = new EnhancedPasteController({
				write: data => this.ctx.shell.host?.driver.writeRaw(data),
				pasteText: text => this.#afterHeldInput(() => this.#pasteTextIntoFocus(text)),
				pasteImage: (image, mimeType) =>
					this.#afterHeldInput(
						() =>
							void this.#pasteImageIntoFocus(sink =>
								sink.attach(image, `Unsupported pasted image format: ${mimeType}`),
							),
					),
				// Styled text goes where images do: the composer, or a prompt that takes them.
				acceptsHtml: () => this.#composerTakesPaste() || this.#focusedPromptPasteTarget() !== undefined,
				pasteHtml: html => this.#afterHeldInput(() => void this.#pasteHtml(html)),
				acceptsRichText: () => this.#composerTakesPaste(),
				pasteRichText: json =>
					this.#afterHeldInput(() => {
						if (!this.#composerTakesPaste()) return;
						const rich = decodeRichTextJson(json);
						if (rich !== undefined) void this.#pasteClipboardDocument(rich);
					}),
				showStatus: message => this.ctx.showStatus(message),
				pasteNative: () => {
					if (!this.#clipboardIsTerminalLocal()) return false;
					// Read the clipboard now: a copy made before the queued placement runs must not replace it.
					const clipboard = this.#snapshotClipboard();
					// A Send click waits until the read content is placed, not only until the handover runs.
					const composer = this.ctx.composer;
					const reserved =
						this.#composerTakesPaste() && !composer.waitingForAttachments()
							? composer.reserveAttachments()
							: undefined;
					this.#afterHeldInput(
						() => void this.#trackImagePaste(hold => this.#pasteClipboard(hold, clipboard)).finally(reserved),
					);
					return true;
				},
			});
		}
		const enhancedPaste = this.#enhancedPaste;
		this.#keyHooks.push(
			this.ctx.interceptInput(event => event.type === "osc" && enhancedPaste.handleInput(event.raw)),
		);
		// A terminal already started (the startup frame) takes the mode now; one started later gets it then.
		enhancedPaste.enable();
	}

	/**
	 * Ask the terminal for enhanced paste (mode 5522: images and styled text arrive as paste
	 * packets). Runs each time the terminal is taken after the keys were wired: when the shell
	 * starts, and back from a suspend or an external program, whose handoff turned the mode off.
	 */
	enableEnhancedPaste(): void {
		this.#enhancedPaste?.enable();
	}

	/** Capture a draft and densely index only the images kept in its document. */
	#captureDraft(text: string, richText?: readonly RichTextPart[], literal = false) {
		const { pendingImages, pendingImageLinks, pendingAudios, pendingAudioLinks } = this.ctx.composer;
		const obfuscator = this.ctx.session.obfuscator;
		if (obfuscator?.obfuscates()) {
			richText = obfuscateRichText(richText ?? text, obfuscator);
			text = literal ? richTextToLlmText(richText).trimStart() : richTextToLlmText(richText).trim();
		}
		const compacted = richText ? compactImageAtoms(richText, pendingImages.length) : null;
		if (compacted) {
			richText = compacted.richText;
			text = literal ? richTextToLlmText(richText).trimStart() : richTextToLlmText(richText).trim();
		}
		const compactedAudios = richText ? compactAudioAtoms(richText, pendingAudios.length) : null;
		if (compactedAudios) {
			richText = compactedAudios.richText;
			text = literal ? richTextToLlmText(richText).trimStart() : richTextToLlmText(richText).trim();
		}
		const images = compacted ? compacted.keep.map(i => pendingImages[i]!) : [...pendingImages];
		const imageLinks = compacted ? compacted.keep.map(i => pendingImageLinks[i]) : [...pendingImageLinks];
		const audios = compactedAudios ? compactedAudios.keep.map(i => pendingAudios[i]!) : [...pendingAudios];
		const audioLinks = compactedAudios ? compactedAudios.keep.map(i => pendingAudioLinks[i]) : [...pendingAudioLinks];
		return {
			text,
			richText,
			images: images.length ? images : undefined,
			imageLinks: imageLinks.length ? imageLinks : undefined,
			audios: audios.length ? audios : undefined,
			audioLinks: audioLinks.length ? audioLinks : undefined,
		};
	}

	#dropSubmittedPending(images: ImageContent[] | undefined, audios?: AudioContent[]): void {
		const composer = this.ctx.composer;
		if (images?.length && images.every((image, index) => composer.pendingImages[index] === image)) {
			composer.setRichText(
				shiftImageAtoms(composer.richText(), -images.length),
				composer.pendingImages.slice(images.length),
				composer.pendingImageLinks.slice(images.length),
			);
		}
		if (audios?.length && audios.every((audio, index) => composer.pendingAudios[index] === audio)) {
			composer.pendingAudios.splice(0, audios.length);
			composer.pendingAudioLinks.splice(0, audios.length);
			const shifted = shiftAudioAtoms(composer.richText(), -audios.length);
			composer.setRichText(shifted);
		}
	}

	async #runInputHandlers(
		text: string,
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
		richText?: readonly RichTextPart[],
	): Promise<
		| {
				text: string;
				images?: ImageContent[];
				imageLinks?: (string | undefined)[];
				richText?: readonly RichTextPart[];
		  }
		| undefined
	> {
		const session = this.ctx.session;
		const sessionManager = this.ctx.sessionManager;
		const isCurrent = session.captureSubmissionGuard();
		const masked = this.ctx.session.obfuscator?.obfuscate(text) ?? text;
		const result = await this.ctx.session.extensionRunner?.emitInput(masked, images, "interactive");
		if (
			this.ctx.session !== session ||
			this.ctx.sessionManager !== sessionManager ||
			!isCurrent() ||
			!isDeferredSubmissionActive()
		)
			return undefined;
		if (result?.handled) return undefined;
		if (result?.text !== undefined && result.text !== masked) {
			text = result.text.trim();
			// Extension input hooks still exchange provider-style media references.
			richText = images?.length ? flattenRichText(legacyTextToRichText(text)) : undefined;
		}
		if (result?.images !== undefined) {
			images = result.images;
			imageLinks = await materializeImageChipLinks(images, sessionManager);
			if (
				this.ctx.session !== session ||
				this.ctx.sessionManager !== sessionManager ||
				!isCurrent() ||
				!isDeferredSubmissionActive()
			)
				return undefined;
		}
		if (!text && !images?.length && !richText?.length) return undefined;
		return { text, images, imageLinks, richText };
	}

	/**
	 * Run one REPL cell in the selected kernel. The code keeps its indentation;
	 * local execution stays host-only in collab.
	 */
	async #runReplCell(code: string): Promise<void> {
		const target = this.ctx.replMode.target;
		if (target === "agent") return;
		const restore = () => this.ctx.composer.setText(code);
		if (this.ctx.collabGuest) {
			this.ctx.showStatus(translate("overlays.input_controller.execution_host_only"));
			restore();
			return;
		}
		if (target === "bash") {
			if (this.ctx.session.isBashRunning) {
				this.ctx.showWarning(
					translate("overlays.input_controller.bash_running", {
						appKey: `${actionKey("app.interrupt", this.ctx.keybindings)}`,
					}),
				);
				restore();
				return;
			}
			this.ctx.composer.addToHistory(code);
			this.#clearDraft();
			await this.ctx.handleBashCommand(code);
			return;
		}
		if (this.ctx.session.isEvalLanguageRunning(target)) {
			this.ctx.showWarning(
				translate("overlays.input_controller.kernel_busy_2", {
					target: `${target}`,
					appKey: `${actionKey("app.interrupt", this.ctx.keybindings)}`,
				}),
			);
			restore();
			return;
		}
		this.ctx.composer.addToHistory(code);
		this.#clearDraft();
		await this.ctx.handleEvalCommand(target, code, false, this.ctx.replMode.takeReset(target), target);
	}

	#submitToRepl(): void {
		if (!this.ctx.composer.text().trim()) return;
		this.#replNextSubmit = true;
		this.ctx.composer.submit();
	}

	#submitThroughChain(): void {
		if (!this.ctx.composer.text().trim()) return;
		this.#chainNextSubmit = true;
		this.ctx.composer.submit();
	}

	/**
	 * Rewrite `text` with the active chain, asking which chain to use when none
	 * is active (the pick becomes active). `send: false` puts `text` back in the
	 * composer instead of sending: no chain, a cancelled pick, an abort (the typed
	 * draft), or a failed step (the last completed output).
	 *
	 * While the chain rewrites the locked composer, each chain-control press skips the
	 * current step and passes its input on; the interrupt binding aborts the chain.
	 */
	async #applyPostProcessingChain(text: string): Promise<{ text: string; send: boolean }> {
		const control = new ChainControl();
		let lastOutput = text;
		let progress: ChainProgress | undefined;
		let skipped: string | undefined;
		// Lock before resolving the chain: submit already emptied the buffer, and anything typed
		// while CHAINS.toml loads or the picker is open would be overwritten. Text typed while
		// input hooks ran is kept in local history rather than lost. The draft goes back as
		// displayed so the lock has something to shimmer.
		if (this.ctx.composer.text().trim()) {
			this.ctx.composer.clearDraft();
			this.ctx.showStatus(translate("overlays.input_controller.submit_text_saved"));
		}
		this.ctx.composer.setText(text);
		this.#copyModeSequence.reset();
		this.#chainLock = {
			onSkip: () => {
				control.skipStep();
				if (progress && !control.signal.aborted) this.ctx.setChainProgress({ ...progress, skipping: true });
			},
			onCancel: () => {
				control.abort();
				this.ctx.setChainProgress(undefined);
			},
		};
		let resolved: ChainConfig | typeof SEND_WITHOUT_CHAIN | undefined;
		try {
			resolved = await this.#resolveActiveChain();
		} catch (error) {
			this.#chainLock = undefined;
			throw error;
		}
		if (resolved === SEND_WITHOUT_CHAIN || !resolved || control.signal.aborted) {
			this.#chainLock = undefined;
			const send = resolved === SEND_WITHOUT_CHAIN && !control.signal.aborted;
			// Sending: the composer held the draft only for the lock, restored pastes included.
			if (send) {
				this.ctx.composer.setText("");
			}
			return { text, send };
		}
		const chain = resolved;
		const startedAt = performance.now();
		try {
			const result = await runChain(chain, text, {
				settings: this.ctx.settings,
				modelRegistry: this.ctx.session.modelRegistry,
				sessionManager: this.ctx.sessionManager,
				onEffortNotice: (message: string) => this.ctx.session.emitNotice("warning", message, "effort-policy"),
				tools: this.ctx.session.agent.state.tools,
				messages: this.ctx.session.agent.state.messages,
				obfuscator: this.ctx.session.obfuscator,
				cwd: this.ctx.sessionManager.getCwd(),
				control,
				onStep: (step, index, total) => {
					progress = { chain: chain.name, step: step.name, number: index + 1, total, startedAt, skipped };
					skipped = undefined;
					this.ctx.setChainProgress(progress);
				},
				onStepDone: (_step, _index, output) => {
					lastOutput = output;
					// A large rewrite shows collapsed: the lock re-renders the composer every frame.
					// Drop the previous preview's paste payload; the submitted-draft snapshot stays.
					this.ctx.composer.setText("");
					if (output.length > CHAIN_DISPLAY_COLLAPSE_CHARS) this.ctx.composer.insertTextAttachment(output);
					else this.ctx.composer.setText(output);
				},
				onStepSkipped: step => {
					skipped = step.name;
				},
			});
			// Sending: the composer showed the rewrite only while the lock held it.
			this.ctx.composer.setText("");
			return { text: result, send: true };
		} catch (error) {
			if (control.signal.aborted) {
				this.ctx.showStatus(translate("overlays.input_controller.chain_aborted"));
				return { text, send: false };
			}
			const failedStep = sanitizeStatusText(progress?.step ?? enabledChainSteps(chain)[0]?.name ?? "");
			// Not showError: it clears the loading state of a primary turn that may be streaming.
			this.ctx.showWarning(
				translate("overlays.input_controller.chain_failed", {
					name: `${sanitizeStatusText(chain.name)}`,
					failedStep: `${failedStep}`,
					message: `${error instanceof Error ? error.message : String(error)}`,
				}),
			);
			return { text: lastOutput, send: false };
		} finally {
			this.ctx.setChainProgress(undefined);
			// Preview pastes belong to the lock; the caller restores or replaces the draft next.
			this.ctx.composer.setText("");
			this.#chainLock = undefined;
		}
	}

	async #resolveActiveChain(): Promise<ChainConfig | typeof SEND_WITHOUT_CHAIN | undefined> {
		const cwd = this.ctx.sessionManager.getCwd();
		const sessionDir = this.ctx.session.getSessionDefinitionsDir();
		const current = this.ctx.session.captureSubmissionGuard();
		const { chains, warnings } = await discoverChains(cwd, getAgentDir(), sessionDir);
		if (
			!current() ||
			cwd !== this.ctx.sessionManager.getCwd() ||
			sessionDir !== this.ctx.session.getSessionDefinitionsDir()
		)
			return undefined;
		if (warnings.length > 0) this.ctx.showWarning(`CHAINS.toml: ${warnings.join("; ")}`);
		if (chains.length === 0) {
			this.ctx.showWarning(translate("overlays.input_controller.no_chains"));
			return undefined;
		}
		const activeName = cfgChainingActive.get(settings);
		const active = chains.find(chain => chain.name === activeName);
		if (active) return active;
		const choice = await this.ctx.showHookSelector(translate("overlays.input_controller.chain_selector"), [
			...chains.map(chain => ({ value: `chain:${chain.name}`, label: chain.name })),
			{ value: "without-chain", label: translate("overlays.input_controller.send_without_chain") },
		]);
		if (
			choice === undefined ||
			!current() ||
			cwd !== this.ctx.sessionManager.getCwd() ||
			sessionDir !== this.ctx.session.getSessionDefinitionsDir()
		)
			return undefined;
		if (choice === "without-chain") return SEND_WITHOUT_CHAIN;
		const picked = chains.find(chain => `chain:${chain.name}` === choice);
		if (picked) cfgChainingActive.set(settings, picked.name);
		return picked;
	}

	#showUnknownSlashWarning(command: UnknownSlashCommand, confirmKey?: string): void {
		const hint = command.suggestion
			? translate("overlays.input_controller.command_suggestion", { suggestion: command.suggestion })
			: "";
		this.ctx.showWarning(
			translate(
				confirmKey
					? "overlays.input_controller.unknown_command_confirm"
					: "overlays.input_controller.unknown_command_draft",
				{ name: command.name, hint, key: confirmKey ?? "" },
			),
		);
	}

	/**
	 * DM a plain prompt, as typed, to every distinct Agent Hub agent it `@`-mentions, waking
	 * each; `except` (the agent the prompt itself goes to) gets none. Runs beside the
	 * dispatch and reports each delivery like `/irc`. Eval/REPL input and remote-control
	 * submissions (not typed by the operator, so not hers to send) never fan out.
	 */
	#mentionDispatch(
		typed: string,
		except?: string,
	): { onPromptDispatched: () => void; excludeFileMentions: string[] } | undefined {
		const source = this.ctx.agentMentions;
		if (!source || !typed.includes("@") || currentControlActor()) return undefined;
		if (parseReplEvalInput(typed.trim(), this.ctx.session.extensionRunner?.getEvalBackendAliases()) !== undefined) {
			return undefined;
		}
		const recognized = mentionedAgents(typed, name => source.mentionable(name));
		if (recognized.length === 0) return undefined;
		const peers = recognized.filter(name => name !== except);
		let sent = false;
		return {
			excludeFileMentions: recognized,
			onPromptDispatched: () => {
				if (sent) return;
				sent = true;
				if (peers.length > 0) void sendOperatorDms(this.ctx, peers, typed.trim());
			},
		};
	}

	setupEditorSubmitHandler(): void {
		const submit = async (raw: string, document: readonly RichTextPart[]) => {
			const detached = currentDetachedDraft() !== undefined;
			if (!isDeferredSubmissionActive()) return;
			// A deferred or control submission owns no physical Enter gesture.
			const forceChain = !detached && this.#chainNextSubmit;
			const toRepl = !detached && this.#replNextSubmit;
			if (!detached) {
				this.#chainNextSubmit = false;
				this.#replNextSubmit = false;
			}
			const submittedText = raw;
			const submittedImages = [...this.ctx.composer.pendingImages];
			const submittedAudios = [...this.ctx.composer.pendingAudios];
			// Notices and deferred input stay literal until their own submission is interpreted.
			const commandName = parseSlashCommand(raw.trimStart())?.name;
			const literalInput = commandName === "notice" || commandName === "defer";
			const captured = this.#captureDraft(literalInput ? raw.trimStart() : raw.trim(), document, literalInput);
			let { text, richText, images: inputImages, imageLinks: inputImageLinks } = captured;
			if (toRepl && this.ctx.replMode.active && !isReplBypass(text) && text.trim()) {
				await this.#runReplCell(text);
				return;
			}
			const inputAudios = captured.audios;
			const audioLinks = [...this.ctx.composer.pendingAudioLinks];
			this.#dropSubmittedPending(submittedImages, submittedAudios);
			// Sending the draft is the user's own handoff of the speech in it. A voice handoff that took
			// that speech at this very moment holds the submit, or the request would go out twice.
			const neoLive = !detached && this.ctx.neoLiveActive;
			const holdDraft = () => {
				const composer = this.ctx.composer;
				if (!composer.restoreSubmittedDraft())
					restoreDetachedDraft(composer, captured.richText ?? captured.text, submittedImages, captured.imageLinks);
				composer.pendingAudios.push(...submittedAudios);
				composer.pendingAudioLinks.push(...audioLinks);
				this.ctx.showStatus(translate("overlays.input_controller.voice_handoff_hold"));
			};
			const claimSpeech = (): boolean => {
				if (!neoLive || this.ctx.discardLiveSpeech()) return true;
				holdDraft();
				return false;
			};
			// The composer resets its text before calling onSubmit, so this is normally empty;
			// different editor text after an await below is a newer draft.
			const draftText = this.ctx.composer.text();
			const armed = detached ? undefined : this.#armedBareCommand;
			if (!detached) this.#armedBareCommand = undefined;
			const armedBareCommand =
				armed && armed.sessionId === this.ctx.sessionManager.getSessionId() ? armed.text : undefined;
			const hasPendingImages = Boolean(inputImages?.length || inputAudios?.length);
			// The user is at the keyboard: peers this instance is talking to get a fresh wake budget.
			if (!detached && (text || hasPendingImages || richText?.length)) agentMesh()?.noteUserInput();
			if (
				!literalInput &&
				(!isSettingsInitialized() || cfgEmojiAutocomplete.get(settings)) &&
				text &&
				!richText?.some(part => typeof part !== "string")
			) {
				text = expandEmoticons(text);
				richText = [text];
			}
			const warnedSlashText = detached ? undefined : this.#unknownSlashWarned;
			if (!detached) this.#unknownSlashWarned = undefined;
			// `? <question>` is the `/btw` shortcut: it runs as the slash command it stands for.
			const btwQuestion = literalInput ? undefined : parseBtwShortcutInput(text);
			if (btwQuestion) text = `/btw ${btwQuestion}`;

			// A `/btw` note the composer talks to takes plain drafts as its follow-ups (an empty
			// Enter does nothing); commands and shell drafts run as usual.
			if (this.ctx.isBtwFocused && !text.startsWith("/") && !isCommandDraft(text, richText)) {
				if (!claimSpeech()) return;
				if (text || richText?.length)
					await this.#submitBtwFollowUp(
						richTextToLlmText(richText ?? text, { obfuscator: this.ctx.session.obfuscator }),
						richText,
						inputImages,
						inputImageLinks,
					);
				return;
			}

			// A tangent the composer talks to takes plain drafts as the user's messages to it (an empty
			// Enter does nothing); commands and shell drafts run as usual.
			if (this.ctx.tangentFocus !== undefined && !text.startsWith("/") && !isCommandDraft(text, richText)) {
				if (!text && !hasPendingImages && !richText?.length) return;
				if (!claimSpeech()) return;
				this.#clearDraft(text, richText);
				try {
					await this.ctx.submitTangentMessage(text, inputImages, richText);
				} catch (error) {
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}

			// A draft that starts with an agent's mention goes to that agent as the user's message,
			// without moving the view (a parked agent revives).
			const address = draftAddress(text);
			if (address && !this.ctx.approvalOwnsComposer && this.ctx.isAddressable(address.id)) {
				const body = text.slice(address.bodyFrom).trim();
				// A bare address sends nothing: keep it for the message to come.
				if (!body && !hasPendingImages) {
					this.ctx.composer.addressTo(address.id);
					return;
				}
				if (!claimSpeech()) return;
				this.#clearDraft(text, richText);
				try {
					const first = richText?.[0];
					const bodyRichText =
						typeof first === "string"
							? stripDraftPrefix(richText, address.bodyFrom)
							: richText && flattenRichText(richText.slice(1));
					await this.ctx.sendToAgent(address.id, body, inputImages, bodyRichText);
				} catch (error) {
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}

			// Focused subagent session: the editor is a plain chat box for it.
			// Everything below (slash/bash/python, loop,
			// compaction queueing) is main-session-only. A tool-approval dialog
			// owning the composer is the main session's, so its draft steers main.
			if (this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer) {
				if (!claimSpeech()) return;
				await this.#submitToFocusedSession(text, "steer", richText, inputImages, inputImageLinks);
				return;
			}

			// Empty submit while streaming with queued (or live-steered) messages:
			// abort the active turn and let the post-unwind drain deliver the
			// agent-core queue.
			if (!text && !hasPendingImages && !richText?.length && this.ctx.session.isStreaming) {
				if (this.ctx.session.hasInterruptibleInput) {
					const aborting = this.ctx.session.abort({
						reason: USER_INTERRUPT_LABEL,
						deliverQueuedMessages: true,
						detachTools: true,
					});
					await aborting;
					this.ctx.updatePendingMessagesDisplay();
				}
				return;
			}

			if (!text && !hasPendingImages && !richText?.length) return;

			// Continue shortcuts resume the agent without a visible user message,
			// interrupting a running turn (see AgentSession.resume).
			if (isContinueShortcut(this.ctx.settings, text, this.ctx.isGuidedGoalInterviewActive())) {
				if (this.ctx.onInputCallback) {
					this.#clearDraft();
					this.ctx.onInputCallback({ text, cancelled: false, started: true, resume: true });
				} else if (this.ctx.session.isStreaming) {
					// The input loop is parked on the running turn's prompt; resume here.
					this.#clearDraft();
					try {
						await this.ctx.session.resume();
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					}
				}
				return;
			}

			// A `/neolive` call: Enter may address the voice agent instead of, or alongside, the main agent.
			// Commands stay with the harness, and attachments always reach the main agent.
			if (neoLive) {
				if (text.startsWith("/") || isCommandDraft(text, richText)) {
					if (!claimSpeech()) return;
				} else {
					const route = this.ctx.routeLiveSubmit(text, { hasImages: hasPendingImages });
					if (route === "held") {
						holdDraft();
						return;
					}
					if (route === "voice") {
						this.#clearDraft(text, richText);
						return;
					}
				}
			}

			const runner = this.ctx.session.extensionRunner;
			let hasInputImages = Boolean(inputImages?.length);

			// Input hooks pass in submission order with the follow-up key's (see `#submissionHookOrder`):
			// `/queue` placement behind a queued `/compact` must follow the order the user sent them.
			const earlier = this.#submissionHookOrder;
			const hooksDone = Promise.withResolvers<void>();
			this.#submissionHookOrder = hooksDone.promise;
			try {
				await earlier;
				// A startup-deferred extension's input hook must see the first submission.
				if (this.ctx.session.hasPendingDeferredExtensions) await this.ctx.session.loadDeferredExtensions();
				if (!literalInput && runner?.hasHandlers("input")) {
					// A hook may consume the draft before any command is dispatched.
					// Only the command itself can open a dialog for the submitting client.
					const runHooks = () => this.#runInputHandlers(text, inputImages, inputImageLinks, richText);
					const input = await (detached ? this.ctx.session.agent.runWithUnattributedTurn(runHooks) : runHooks());
					if (!input) {
						// The handler consumed the submission. The editor text was reset
						// before this callback ran, so anything in it now is a newer draft;
						// only the submitted attachments are dropped, and only while they
						// are still the live prefix.
						return;
					}
					({ text, richText, images: inputImages, imageLinks: inputImageLinks } = input);
					hasInputImages = (inputImages?.length ?? 0) > 0;
				}
			} finally {
				hooksDone.resolve();
			}
			const submittedMode = parseSlashCommand(text)?.name;
			const draftDetached = submittedMode !== undefined && DETACHED_DRAFT_COMMANDS.has(submittedMode);

			if (!text && !hasInputImages && !richText?.length) return;

			const queueBody = parseQueueShorthand(text);
			if (queueBody !== undefined) {
				await this.#queueForYield(queueBody, {
					historyText: text,
					original: { text, richText },
					richText: stripDraftPrefix(richText, 2),
					images: inputImages,
					imageLinks: inputImageLinks,
				});
				return;
			}

			const bareSlashCommand = this.#resolveBareSlashCommand(text, submittedText, hasInputImages, armedBareCommand);
			if (bareSlashCommand?.confirm) {
				if (!detached) this.#armedBareCommand = { text, sessionId: this.ctx.sessionManager.getSessionId() };
				this.ctx.composer.setText(text);
				this.ctx.showStatus(
					`Press Enter again to run ${bareSlashCommand.command}; add a leading space to send "${text}" as a message`,
					feedback.hint,
				);
				if (forceChain) this.#chainNextSubmit = true;
				return;
			}
			if (bareSlashCommand) text = bareSlashCommand.command;

			// Check the submitted top-level command before a built-in can rewrite its prompt.
			// Confirmation is valid for only the next submission, even when it returns early.
			const unknownSlash =
				text !== warnedSlashText &&
				!this.ctx.collabGuest &&
				text.startsWith("/") &&
				!this.ctx.isKnownSlashCommand(text) &&
				!isKnownSkillCommand(this.ctx, text)
					? findUnknownSlashCommand(text, this.ctx.slashCommandNames)
					: undefined;
			if (unknownSlash) {
				if (!detached) this.#unknownSlashWarned = text;
				const newerDraft = Boolean(this.ctx.composer.text());
				this.#showUnknownSlashWarning(unknownSlash, newerDraft ? undefined : "Enter");
				if (newerDraft) {
					// An input hook may have awaited while the operator started a new draft.
					this.ctx.composer.addToHistory(text, richText);
				} else {
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
				}
				if (forceChain) this.#chainNextSubmit = true;
				return;
			}
			// Handle built-in slash commands
			if (text) {
				this.#recordSlashCommandUsage(text);
				const input = { richText, images: inputImages, imageLinks: inputImageLinks };
				let slashResult: string | boolean;
				try {
					slashResult = await executeBuiltinSlashCommand(text, { ctx: this.ctx, input, draftDetached });
				} catch (error) {
					if (!isDeferredSubmissionActive()) return;
					// Detached mode commands (plan/vibe/goal/guided-goal) rethrow so
					// this caller — the one that took the draft's images out of the
					// editor before dispatch — restores the submission and reports
					// the error, mirroring `handleFollowUp`'s Ctrl+Enter path.
					if (!draftDetached) throw error;
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return;
				}
				// A returned string is the remaining prompt; history keeps the original
				// slash command so Up Arrow recalls "/loop 10 fix bug", not "fix bug".
				const remaining = this.#settleSlashCommand(text, slashResult, richText);
				if (remaining === undefined) return;
				if (remaining !== text) {
					richText = text.endsWith(remaining)
						? stripDraftPrefix(richText, text.length - remaining.length)
						: undefined;
					text = remaining;
				}
			}

			// Collab guest: prompts execute on the host; local slash/skill/bash/
			// python execution is host-only (builtins are gated inside
			// executeBuiltinSlashCommand, which already consumed allowed ones).
			if (this.ctx.collabGuest) {
				if (text.startsWith("/")) {
					this.ctx.showStatus(
						translate("overlays.input_controller.command_host_only", { value: `${text.split(/\s+/, 1)[0]}` }),
					);
					this.ctx.composer.setText(detached ? text : "");
					return;
				}
				if (isCommandDraft(text, richText)) {
					this.ctx.showStatus("Local execution is host-only during a collab session");
					this.ctx.composer.setText("");
					return;
				}
				if (this.ctx.collabGuest.readOnly) {
					// Keep the typed text: the prompt was not consumed.
					this.ctx.showStatus(translate("overlays.input_controller.collab_read_only"));
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
					return;
				}
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				this.#clearDraft(text, richText);
				// No local render: the prompt comes back from the host as a
				// collab-prompt event/entry and renders with the author badge.
				this.ctx.collabGuest.sendPrompt(text, images);
				return;
			}

			// `side: true` file commands answer as a /btw side question: off the
			// transcript and runnable mid-turn, so they never steer the running work.
			// The side question carries text only, so the submitted attachments drop.
			if (
				await this.#runSideFileCommand(text, {
					detach: () => this.#detachSideSubmission(draftText, submittedImages),
					restore: () =>
						restoreDetachedDraft(this.ctx.composer, richText ?? submittedText, inputImages, inputImageLinks),
				})
			) {
				return;
			}

			// Handle skill commands (/skill:name [args]). Enter ⇒ steer (matches the
			// free-text Enter semantics below); Ctrl+Enter routes through `handleFollowUp`.
			// During compaction, queue immediately so bash/python/loop-mode branches do
			// not consume the skill before the compaction-resume path re-parses it.
			if (isKnownSkillCommand(this.ctx, text, richText)) {
				// Capture here too: this branch's own early returns below would
				// otherwise skip the non-skill capture further down.
				if (this.#capturesLoopPrompt()) {
					this.ctx.setLoopPrompt(text);
				}
				if (this.ctx.session.isCompacting) {
					const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
					this.ctx.queueCompactionMessage(text, "steer", images, { richText });
					return;
				}
				if (
					await this.#invokeSkillCommand(text, "steer", inputImages, inputImageLinks, {
						richText,
						entryId: neoLive ? this.#reserveLiveEntryId() : undefined,
					})
				) {
					// The dispatch above ran the turn inline without resolving the input
					// callback, so nothing re-enters `getUserInput` to arm the next
					// iteration. Arm it here, now that the turn has settled.
					if (this.ctx.loopModeEnabled) {
						this.ctx.armLoopAutoSubmit();
					}
					return;
				}
			}

			// Handle bash command (! for normal, !! for excluded from context)
			const pastedSigil = opensWithPaste(richText);
			if (text.startsWith("!") && !pastedSigil) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					if (this.ctx.session.isBashRunning) {
						this.ctx.showWarning(
							translate("overlays.input_controller.bash_running", {
								appKey: `${actionKey("app.interrupt", this.ctx.keybindings)}`,
							}),
						);
						this.ctx.composer.setText(text);
						return;
					}
					this.ctx.composer.addToHistory(text);
					await this.ctx.handleBashCommand(command, isExcluded);
					this.ctx.isBashMode = false;
					this.ctx.updateEditorBorderColor();
					return;
				}
			}

			// Handle python command (`$ <code>` for normal, `$$ <code>` for excluded from context).
			// Shell-style variables such as `$HOME` are normal prose unless a space follows the sigil.
			const pythonCommand = pastedSigil ? undefined : parsePythonCommandInput(text);
			if (pythonCommand) {
				const { code, isExcluded } = pythonCommand;
				if (code) {
					if (this.ctx.session.isEvalRunning) {
						this.ctx.showWarning(
							`A Python execution is already running. Press ${actionKey("app.interrupt", this.ctx.keybindings)} to cancel it first.`,
						);
						this.ctx.composer.setText(text);
						return;
					}
					this.ctx.composer.addToHistory(text);
					await this.ctx.handlePythonCommand(code, isExcluded);
					this.ctx.isPythonMode = false;
					this.ctx.updateEditorBorderColor();
					return;
				}
			}

			// Queue input during compaction
			if (this.ctx.session.isCompacting) {
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				this.ctx.queueCompactionMessage(text, "steer", images, { richText });
				// An inline `/loop` body queued here arms the loop only when it is
				// an actual model prompt. Skill/bash/python bodies never reach this
				// branch, but an extension-command body would otherwise be retained
				// as loopPrompt while the drain executes it locally — and idle
				// submissions never arm commands.
				if (submittedMode === "loop" && !this.#isLocalExtensionCommand(text)) this.ctx.setLoopPrompt(text);
				return;
			}

			// Extension commands are local actions. Execute them before the normal
			// submission path creates an optimistic user message; otherwise a
			// consumed command remains rendered like a prompt sent to the model.
			if (this.#isLocalExtensionCommand(text)) {
				this.#clearDraft(text, richText);
				try {
					await this.ctx.session.prompt(text, {
						images: inputImages,
						audios: inputAudios,
						richText,
						commandActor: controlOperationActor(undefined),
					});
				} catch (error) {
					this.#restoreFailedSubmission(richText ?? text, inputImages, inputImageLinks, error);
				}
				return;
			}

			// Post-processing chain: only plain prompts reach here. The typed text
			// stays in history so Up recalls what was written, not the rewrite.
			const typedText = text;
			const typedRichText = richText;
			if (forceChain || (isSettingsInitialized() && cfgChainingAuto.get(settings))) {
				this.ctx.composer.chainLocked = true;
				try {
					const outcome = await this.#applyPostProcessingChain(text);
					if (!isDeferredSubmissionActive()) return;
					if (!outcome.send) {
						if (inputImages && inputImages.length > 0) {
							this.#setPendingImages(inputImages, inputImageLinks);
						}
						if (outcome.text === typedText) {
							this.ctx.composer.setRichText(richText ?? typedText, inputImages ?? [], inputImageLinks);
						} else {
							// A later step failed: Up still recalls what was typed, and a large rewrite
							// shows collapsed.
							this.ctx.composer.addToHistory(typedText);
							if (outcome.text.length > CHAIN_DISPLAY_COLLAPSE_CHARS) {
								this.ctx.composer.setText("");
								this.ctx.composer.insertTextAttachment(outcome.text);
							} else {
								this.ctx.composer.setText(outcome.text);
							}
						}
						return;
					}
					if (outcome.text !== typedText) {
						text = outcome.text;
						// The typed document would win over the rewrite; chains exchange provider-style media references.
						richText = inputImages?.length ? flattenRichText(legacyTextToRichText(text)) : undefined;
					}
				} finally {
					runWithoutDetachedDraft(() => this.#releaseChainComposer());
				}
			}
			// If streaming, use prompt() with steer behavior
			// This handles extension commands (execute immediately), prompt template expansion, and queueing
			if (this.ctx.session.isStreaming) {
				this.ctx.composer.addToHistory(typedText, typedRichText);
				// Enter already cleared the editor synchronously. A later clear here
				// can erase the tail of an unbracketed paste arriving after Enter.
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				// `steeringTarget: aside`: a plain message goes to the run's /btw side conversation, which
				// answers without interrupting and steers the agent only with what it must act on.
				// Commands, `/loop` bodies, audio (a side turn cannot hear it), and a message no side
				// turn took steer as usual.
				if (
					cfgSteeringTarget.get(this.ctx.settings) === "aside" &&
					submittedMode !== "loop" &&
					!inputAudios?.length &&
					!text.startsWith("/") &&
					!isCommandDraft(text, richText) &&
					(await this.ctx.askBtwWhileWorking({
						question: richTextToLlmText(richText ?? text, { obfuscator: this.ctx.session.obfuscator }),
						images,
						draft: { text, richText, imageLinks: inputImageLinks },
					}))
				)
					return;
				// Record the signature so the queued message's eventual delivery
				// (a user-role `message_start` event) leaves any draft the user has
				// typed since queuing intact. Same protection as #783, applied to
				// the streaming/queue path.
				await this.#promptSteer(
					text,
					richText,
					images,
					inputImageLinks,
					forwarded => {
						if (submittedMode === "loop" && forwarded) this.ctx.setLoopPrompt(text);
					},
					undefined,
					inputAudios,
					neoLive ? this.#reserveLiveEntryId() : undefined,
				);
				this.ctx.updatePendingMessagesDisplay();
				return;
			}
			// Normal message submission
			// While loop mode is on without a captured prompt (fresh or paused), an idle
			// user-typed prompt becomes the loop prompt that auto-resubmits after each yield. This arms synchronously,
			// before any await: arming after a turn-length dispatch would race the
			// reschedule timer and strand the waiter. Non-forward outcomes (local
			// consume, rejection) park the loop at their own dispatch sites, so a
			// failed body degrades to idle instead of looping errors.
			if (this.#capturesLoopPrompt()) {
				this.ctx.setLoopPrompt(text);
			}
			// First, move any pending bash components to chat
			this.ctx.flushPendingExecRuns();

			if (this.ctx.onInputCallback) {
				// Include any pending images from clipboard paste
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				// Render user message immediately, then let session events catch up.
				// Tag the submission as "steer": this is a normal Enter the controller
				// believed was idle, but a background turn can start in the gap before
				// `submitInteractiveInput` dispatches it. Steering matches the
				// streaming-branch Enter (above) and keeps the message from throwing
				// AgentBusyError on that race.
				const submission = this.ctx.startPendingSubmission(
					{
						text,
						richText,
						images,
						imageLinks: inputImageLinks,
						audios: inputAudios,
						streamingBehavior: "steer",
						entryId: neoLive ? this.#reserveLiveEntryId() : undefined,
					},
					{ clearEditor: false },
				);
				submission.commandActor = controlOperationActor(undefined);
				const consumed = waitForDeferredInput(submission);
				this.ctx.onInputCallback(submission);
				await consumed;
			} else {
				// No input waiter: the main loop is between turns (post-turn
				// epilogue, retry backoff, or a scheduled continue) with the agent
				// momentarily idle. The editor already cleared itself on Enter, so
				// falling through here would silently swallow the message. Submit a
				// real prompt directly; if a background turn starts in the gap,
				// `streamingBehavior: "steer"` preserves the typed-message queueing
				// semantics instead of throwing AgentBusyError.
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				const parkLoop = () => {
					if (this.ctx.loopPrompt === text) this.ctx.pauseLoop();
				};
				await this.#promptSteer(
					text,
					richText,
					images,
					inputImageLinks,
					forwarded => {
						if (!forwarded) parkLoop();
					},
					parkLoop,
					inputAudios,
					neoLive ? this.#reserveLiveEntryId() : undefined,
				);
				this.ctx.updatePendingMessagesDisplay();
			}
			this.ctx.composer.addToHistory(typedText, typedRichText);
		};
		// A queued `/compact` waits for Enter input taken before it to reach the session (skill
		// expansion, `/queue`, mode commands), the same as for the follow-up key. The returned promise
		// settles when this submission's dispatch ends.
		this.ctx.composer.onSubmit = (text, richText) => this.#trackSubmission(text, richText, submit);
	}

	/**
	 * Map a bare command word (no leading `/`) to its slash form, or return
	 * `undefined` to leave the submission as a prompt. The whole submitted input
	 * must be the word — no surrounding whitespace, arguments, attachments, or
	 * extension rewrite — so ordinary prose never changes meaning.
	 *
	 * An "empty session" has no messages and nothing in flight: a first prompt
	 * still pending, in preflight, or streaming has not reached `messages` yet.
	 *
	 * - `input.bareExitOnEmptySession` (default on): `exit`/`quit`/`q` in any
	 *   case run immediately in an empty session. Nobody opens a fresh session
	 *   to send that word to the model.
	 * - `input.bareSlashCommands` (opt-in): any known command name or alias
	 *   (exact spelling first, then case-folded), in any session state. Once a
	 *   conversation exists the word may be a genuine reply, so the first Enter
	 *   returns `confirm` and only a repeat of the same word (`armed`) runs it.
	 *
	 * Collab-guest gating applies unchanged in the slash dispatch that follows.
	 */
	#resolveBareSlashCommand(
		text: string,
		submittedText: string,
		hasImages: boolean,
		armed: string | undefined,
	): { command: string; confirm: boolean } | undefined {
		if (text !== submittedText || hasImages || !text || text.startsWith("/") || /\s/.test(text)) return undefined;
		const emptySession =
			!this.ctx.session.isStreaming &&
			this.ctx.locallySubmittedUserSignatures.size === 0 &&
			this.ctx.session.messages.length === 0;
		const folded = text.toLowerCase();
		if (
			emptySession &&
			Object.hasOwn(BARE_EXIT_WORDS, folded) &&
			(!isSettingsInitialized() || cfgBareExitOnEmptySession.get(settings))
		) {
			return { command: `/${folded}`, confirm: false };
		}
		if (!isSettingsInitialized() || !cfgBareSlashCommands.get(settings)) return undefined;
		for (const token of folded === text ? [text] : [text, folded]) {
			if (resolveTuiBuiltinName(token) || this.#isKnownNonBuiltinSlashCommandToken(token)) {
				return { command: `/${token}`, confirm: !emptySession && armed !== text };
			}
		}
		return undefined;
	}

	/** Whether `token` names a skill, file, extension, custom, or prompt-template command. */
	#isKnownNonBuiltinSlashCommandToken(token: string): boolean {
		const session = this.ctx.session;
		return (
			this.ctx.skillCommands.has(token) ||
			this.ctx.fileSlashCommands.has(token) ||
			session.extensionRunner?.getCommand(token) !== undefined ||
			session.customCommands.some(loaded => loaded.command.name === token) ||
			session.promptTemplates.some(template => template.name === token)
		);
	}

	/**
	 * Answer `text` as a /btw side question when it invokes a `side: true` file command.
	 * Extension, custom and skill commands keep precedence over a file command of the same name.
	 * `draft.detach` releases the submission's remaining editor state before the side question
	 * runs; `draft.restore` hands the submission back when its template fails to render.
	 */
	async #runSideFileCommand(text: string, draft: { detach?: () => void; restore: () => void }): Promise<boolean> {
		const invocation = parseFileSlashInvocation(text);
		if (!invocation || !this.ctx.fileSlashCommands.has(invocation.name)) return false;
		const session = this.ctx.session;
		if (session.extensionRunner?.getCommand(invocation.name) !== undefined) return false;
		if (session.customCommands.some(loaded => loaded.command.name === invocation.name)) return false;
		if (isKnownSkillCommand(this.ctx, text)) return false;
		const command = session.slashCommands.find(cmd => cmd.name === invocation.name);
		if (!command?.side) return false;
		let question: string;
		try {
			question = renderFileSlashCommand(command, invocation.args);
		} catch (error) {
			draft.restore();
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return true;
		}
		this.ctx.composer.addToHistory(text);
		draft.detach?.();
		const args = invocation.args.trim();
		await this.ctx.handleBtwCommand(question, undefined, args ? `/${command.name} ${args}` : `/${command.name}`);
		return true;
	}

	/** Sends a draft (and its attachments) to the focused `/btw` note's topic; gives it back when none started. */
	async #submitBtwFollowUp(
		text: string,
		richText?: readonly RichTextPart[],
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
	): Promise<void> {
		this.#clearDraft();
		if (await this.ctx.submitBtwFollowUp(text, images)) return;
		restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
	}

	/** Put back a submission the editor reset on Enter, unless a newer draft took its place. */
	#restoreResetSubmission(rich: RichText): void {
		if (!this.ctx.composer.text()) this.ctx.composer.setRichText(rich);
	}

	/**
	 * Detach a side command's submission without erasing input that arrived while it
	 * awaited dispatch: the whole draft clears only while the editor still holds
	 * `draftText`; otherwise only the submitted attachments drop, and only while they
	 * are still the live prefix.
	 */
	#detachSideSubmission(draftText: string, images: ImageContent[] | undefined): void {
		if (this.ctx.composer.text() === draftText) this.#clearDraft();
		else this.#dropSubmittedPending(images);
	}

	/** Whether `text` dispatches to a builtin, matching executeBuiltinSlashCommand(). */
	#matchesBuiltinSlashCommand(text: string): boolean {
		const parsed = parseSlashCommand(text);
		if (!parsed) return false;
		const builtin = resolveTuiBuiltinName(parsed.name);
		return builtin !== undefined && (builtin.allowArgs === true || !parsed.args);
	}

	/** Whether `text` invokes a registered extension command, which runs locally instead of prompting the model. */
	#isLocalExtensionCommand(text: string): boolean {
		const extensionCommandSpace = text.indexOf(" ");
		return (
			text.startsWith("/") &&
			this.ctx.session.extensionRunner?.getCommand(
				extensionCommandSpace === -1 ? text.slice(1) : text.slice(1, extensionCommandSpace),
			) !== undefined
		);
	}

	#showMainSessionRequired(): void {
		this.ctx.showStatus(
			`That command runs in the main session — press ${formatDoubleTap("left")} to return first`,
			feedback.hint,
		);
	}

	/** Invoke just the picked command, with no draft ownership or prompt fallback. */
	async runInlineBuiltin(name: string, argument = ""): Promise<void> {
		const focused = this.ctx.approvalOwnsComposer ? undefined : this.ctx.focusedAgentId;
		try {
			if (focused && isSubagentCommand(name, argument)) {
				const { effect } = focusedCommandRoute(name, argument);
				if (effect) {
					const target = this.ctx.viewSession;
					const main = this.ctx.session;
					if (!(await this.#confirmFocusedCommand(name, effect))) return;
					if (this.ctx.focusedAgentId !== focused || this.ctx.viewSession !== target || this.ctx.session !== main)
						return;
				}
			}
			const result = await executeInlineBuiltinSlashCommand(name, argument, this.ctx, focused ? "focused" : "main");
			if (result === true) commandUsage.record(name);
			else if (focused) this.#showMainSessionRequired();
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/** Submit editor text to the focused subagent session (chat and continue shortcuts only). */
	async #submitToFocusedSession(
		text: string,
		streamingBehavior: "steer" | "followUp",
		richText?: readonly RichTextPart[],
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
	): Promise<void> {
		const target = this.ctx.viewSession;
		const focusedId = this.ctx.focusedAgentId;
		const main = this.ctx.session;
		let promptTarget = target;
		let commandPrompt = false;
		let draftDetached = false;
		const draftText = this.ctx.composer.text();
		if (!text && !images?.length && !richText?.length) {
			if (target.isStreaming && target.hasInterruptibleInput) {
				const aborting = target.abort({
					reason: USER_INTERRUPT_LABEL,
					deliverQueuedMessages: true,
					detachTools: true,
				});
				await aborting;
				this.ctx.updatePendingMessagesDisplay();
			}
			return;
		}
		if (text?.startsWith("/")) {
			const parsed = parseSlashCommand(text);
			const builtin = parsed && resolveTuiBuiltinName(parsed.name);
			if (parsed && builtin && (builtin.allowArgs || !parsed.args) && isSubagentCommand(builtin.name, parsed.args)) {
				const { effect } = focusedCommandRoute(builtin.name, parsed.args);
				if (effect) {
					const confirmed = await this.#confirmFocusedCommand(parsed.name, effect);
					if (
						this.ctx.focusedAgentId !== focusedId ||
						this.ctx.viewSession !== target ||
						this.ctx.session !== main
					)
						return;
					if (!confirmed) {
						if (!this.ctx.composer.text())
							restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
						return;
					}
				}
			}
			const input = { richText, images, imageLinks };
			const result = await executeBuiltinSlashCommand(text, { ctx: this.ctx, input }, "focused");
			if (result !== false) {
				this.#recordSlashCommandUsage(text);
				if (result === true) {
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text, richText);
					return;
				}
				// A residual prompt (a command that expands to one) steers the focused agent.
				if (typeof result === "string") {
					richText = text.endsWith(result) ? stripDraftPrefix(richText, text.length - result.length) : undefined;
					text = result;
				}
			}
		}
		// Builtins keep precedence over side file commands.
		if (
			text &&
			!commandPrompt &&
			!this.#matchesBuiltinSlashCommand(text) &&
			(await this.#runSideFileCommand(text, {
				detach: () => this.#detachSideSubmission(draftText, images),
				restore: () => restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks),
			}))
		) {
			return;
		}
		if (text && (text.startsWith("/") || isCommandDraft(text, richText))) {
			this.#showMainSessionRequired();
			// Enter took the draft; give it back so the user can return to main and send it there.
			restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
			return;
		}
		const resume = streamingBehavior === "steer" && !images && isContinueShortcut(this.ctx.settings, text, false);
		this.#clearDraft(text, richText);
		try {
			if (resume) {
				await target.resume();
			} else {
				await this.ctx.withLocalSubmission(
					text,
					() =>
						target.prompt(text, {
							streamingBehavior,
							images,
							richText,
							commandActor: controlOperationActor(undefined),
						}),
					{
						imageCount: images?.length ?? 0,
						richText,
					},
				);
			}
		} catch (error) {
			this.#restoreFailedSubmission(richText ?? text, images, imageLinks, error);
		}
		this.ctx.updatePendingMessagesDisplay();
	}

	async #confirmFocusedCommand(name: string, effect: FocusedCommandEffect, mainSession?: string): Promise<boolean> {
		const command = sanitizeText(name).replace(/[\r\n\t]/g, " ");
		const description = translate(FOCUSED_COMMAND_EFFECT_MESSAGES[effect]);
		const title = mainSession
			? translate("overlays.input_controller.focused_confirm_main", {
					command,
					session: sanitizeText(mainSession).replace(/[\r\n\t]/g, " ") || "Main",
					description,
				})
			: translate("overlays.input_controller.focused_confirm", { command, description });
		return (
			(await this.ctx.showHookSelector(title, [
				{ value: "cancel", label: translate("overlays.input_controller.focused_cancel") },
				{ value: "run", label: translate("overlays.input_controller.focused_run") },
			])) === "run"
		);
	}

	#flushBeforeClose(): void {
		try {
			this.ctx.sessionManager.flushSync();
		} catch (err) {
			logger.warn("session-manager sync flush before close failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	#forceShutdown(): void {
		if (!this.ctx.isTeardownCommitted) {
			if (this.ctx.teardownFailed) {
				// Dispose already failed and is memoized. Use the host-owned escape hatch.
				void this.ctx.shutdown();
				return;
			}
			this.#flushBeforeClose();
		}
		emergencyTerminalRestore();
		postmortem.exitProcess(130);
	}

	captureExitInput(): (() => void) | undefined {
		return this.ctx.shell.host?.driver.captureExitInput(event => {
			if (
				event.type === "key" &&
				event.key.kind === "press" &&
				this.ctx.keybindings.matches(event.key, "app.agent.menu")
			) {
				this.#forceShutdown();
			}
		});
	}

	handleCtrlC(): void {
		// Sync-flush the session JSONL so in-flight writes survive a hard exit.
		// The terminal driver consumes Ctrl+C as a key event in raw mode, so postmortem's
		// process-level SIGINT handler never fires. shutdown() awaits its own
		// async flush — this sync pass is a superset that also covers the
		// first-press case and the hard-abort path below.
		try {
			this.ctx.sessionManager.flushSync();
		} catch (err) {
			logger.warn("session-manager sync flush on Ctrl+C failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}

		// Hard-abort: a Ctrl+C arriving while shutdown() is already running
		// means the user has waited long enough for whatever teardown step is
		// stuck (typically an extension's session_shutdown handler hanging on
		// IPC). The 2s session_shutdown cap (see runner.ts) already bounds the
		// common case; this is the defense-in-depth ladder for everything
		// else. See issue #2600.
		if (this.ctx.isShuttingDown) {
			// Route through postmortem: this hard-abort can fire while an
			// extension-load guard window is open, where raw process.exit is a
			// throwing ExtensionExitError stub (#11789). exitProcess skips the
			// postmortem cleanups, so hand the terminal back first: shutdown() has
			// not stopped the terminal driver yet, and a kitty keyboard frame left pushed
			// makes the parent shell receive Ctrl+C as `CSI 99;5u` (prints `9;5u`).
			emergencyTerminalRestore();
			postmortem.exitProcess(130); // 128 + SIGINT
		}

		// A graceful close already failed at the memoized dispose stage (#12238),
		// so re-running it can only re-fail. The user was told one more Ctrl+C
		// exits; honour that with a single press — skip the double-tap gate below
		// and let shutdown() take its force-quit escape hatch.
		if (this.ctx.teardownFailed) {
			void this.ctx.shutdown();
			return;
		}

		const now = Date.now();
		if (now - this.ctx.lastSigintTime < 500) {
			void this.ctx.shutdown();
			return;
		}
		if (this.#gateClear(now)) return;
		this.ctx.clearEditor();
		this.ctx.lastSigintTime = now;
	}

	/**
	 * The opt-in `input.confirmClear` gate for clearing a non-empty draft. `double` hints on the
	 * first press and clears on a second inside the 500ms window; `confirm` clears only on an
	 * explicit yes. A gated clear never arms the double-press exit, so a burst of presses on a
	 * full draft cannot clear it and quit in one go. An empty draft keeps the plain
	 * clear-then-exit ladder.
	 */
	#gateClear(now: number): boolean {
		const mode = cfgConfirmClear.get(this.ctx.settings);
		if (mode === "off") return false;
		const composer = this.ctx.composer;
		if (!composer.text().trim() && composer.pendingImages.length === 0) return false;
		if (mode === "double") {
			if (now - this.#lastClearTapTime < 500) {
				this.#lastClearTapTime = 0;
				this.ctx.clearEditor();
			} else {
				this.#lastClearTapTime = now;
				this.ctx.showStatus(
					`Press ${actionKey("app.interrupt", this.ctx.keybindings)} again to clear the prompt`,
					feedback.hint,
				);
			}
			return true;
		}
		this.ctx
			.showHookConfirm("Clear the prompt?", "This discards the current draft.", undefined, { kind: "user" })
			.then(
				yes => {
					if (yes) this.ctx.clearEditor();
				},
				error => logger.warn("Clear confirmation failed; keeping the draft", { error: String(error) }),
			);
		return true;
	}

	handleCtrlD(): void {
		// Editor text (if any) is snapshotted at the start of shutdown() and
		// persisted as a draft for the next resume. Empty text is also fine —
		// shutdown clears any stale sidecar in that case.
		if (this.#gateExit()) return;
		void this.ctx.shutdown();
	}

	/**
	 * The opt-in `input.confirmExit` gate for the exit chord on an empty editor.
	 * `double` reuses the Ctrl+C double-press pattern (a hint on the first press,
	 * quit on a second one inside the 500ms window); `confirm` asks before
	 * quitting and any answer but an explicit yes keeps the session. Both are
	 * skipped once shutdown is already running or teardown has failed — the same
	 * force-quit ladder as Ctrl+C must stay reachable (#12238).
	 */
	#gateExit(): boolean {
		if (this.ctx.isShuttingDown || this.ctx.teardownFailed) return false;
		const mode = cfgConfirmExit.get(this.ctx.settings);
		if (mode === "off") return false;
		if (mode === "double") {
			const now = Date.now();
			if (now - this.#lastExitTapTime < 500) {
				this.#lastExitTapTime = 0;
				return false;
			}
			this.#lastExitTapTime = now;
			this.ctx.showStatus(`Press ${actionKey("app.agent.menu", this.ctx.keybindings)} again to exit`, feedback.hint);
			return true;
		}
		this.ctx
			.showHookConfirm("Exit NeoPi?", "This ends the session and its running work.", undefined, { kind: "user" })
			.then(
				confirmed => {
					if (confirmed) void this.ctx.shutdown();
				},
				error => logger.warn("Exit confirmation failed; staying in the session", { error: String(error) }),
			);
		return true;
	}

	handleCtrlZ(): void {
		// Job-control suspend is POSIX-only: on Windows `process.kill(_, "SIGSTOP")`
		// throws `TypeError: Unknown signal: SIGSTOP` and takes the whole agent down
		// via an uncaught exception (issue #2036, originally for SIGTSTP — same
		// shape for SIGSTOP). No-op on platforms that cannot suspend.
		if (process.platform === "win32") {
			this.ctx.showStatus(
				translate("overlays.input_controller.suspend_unsupported", {
					appKey: `${actionKey("app.suspend", this.ctx.keybindings)}`,
				}),
			);
			return;
		}

		// Stopping the terminal driver pauses stdin, which leaves Bun with no referenced handles
		// while the session waits on an unresolved Promise. Keep the event loop alive across
		// SIGSTOP so it can deliver SIGCONT; without this handle Bun exits successfully
		// immediately after `fg` instead of resuming (issue #8585).
		const suspendKeepalive = setInterval(() => {}, 2 ** 30);
		// `suspend` hands the terminal back (normal mode) before the signal so the parent shell
		// sees a sane terminal state, and takes it back once the process continues.
		void this.ctx
			.suspend(async () => {
				const resumed = Promise.withResolvers<void>();
				// Detached again if the signal never fires, so a failed suspend leaves no stale
				// SIGCONT handler for the next unrelated continue.
				const onResume = (): void => resumed.resolve();
				process.once("SIGCONT", onResume);
				try {
					// SIGSTOP — not SIGTSTP — to the foreground process group (pid=0).
					//
					// SIGTSTP can be caught: any in-process listener (a tokio
					// `signal(SIGTSTP)` registration permanently replaces the
					// kernel-default handler for the lifetime of the process) swallows
					// it, and the TUI ends up torn down while the process keeps running
					// with no live terminal (issue [#3461], hit when the previous
					// embedded shell registered such a listener on its first command).
					// SIGSTOP cannot be caught, blocked, or ignored, so the kernel stops
					// the process regardless of installed handlers.
					//
					// pid=0 (foreground process group, not just our PID): omp is not
					// always the shell's direct child. Package-manager launchers (`npx`,
					// `pnpm exec`, `bunx`, …) wait on the real CLI from a parent shim
					// that shares omp's process group, and a `omp … | tee log` style
					// pipeline puts a sibling foreground job member in the same group
					// too. The shell sees the job as stopped only when its direct
					// child / pipeline leader is stopped, so suspending only our PID
					// leaves wrappers and pipeline peers running and the terminal
					// hung — exactly the failure shape we're fixing. Stopping the whole
					// group keeps the shell's job-control view consistent. Long-lived
					// children that must survive the suspend (Linux/other POSIX MCP stdio
					// servers via the platform-specific `detached: true` spawn in
					// `mcp/host/stdio-upstream.ts`, every external the embedded bash engine
					// runs via `Sessions::Detach` in `crates/shell/src/host.rs`, which
					// `setsid`s the child in `crates/shell/src/sys/spawn/unix.rs`) are
					// their own sessions, so pgid=0 does not reach them.
					process.kill(0, "SIGSTOP");
				} catch (err) {
					// The runtime refused the signal (e.g. a seccomp filter blocks SIGSTOP delivery
					// to the process group): the terminal comes back so the user is not stranded.
					process.removeListener("SIGCONT", onResume);
					throw err;
				}
				await resumed.promise;
			})
			.then(
				() => {
					resendProgramStatus();
					resendProgramResume();
				},
				(err: unknown) => {
					const reason = err instanceof Error ? err.message : String(err);
					this.ctx.showError(translate("overlays.input_controller.suspend_failed", { reason }));
				},
			)
			.finally(() => clearInterval(suspendKeepalive));
	}

	handleDequeue(): void {
		const popped = this.#popLastQueuedMessage();
		if (!popped) {
			this.ctx.showStatus(translate("overlays.input_controller.no_queued_messages"));
			return;
		}
		// Drop only the popped message's local-submission signature; the messages
		// left in the queue keep theirs so their delivery echo is still recognized
		// as local and does not blank the editor the dequeue just restored to.
		this.ctx.locallySubmittedUserSignatures.delete(`${popped.text}\u0000${popped.images?.length ?? 0}`);
		this.#restoreEntriesToEditor([popped], { queued: this.#restoresAsQueued(popped) });
		this.ctx.showStatus("Restored last queued message to editor", feedback.state);
	}

	/**
	 * Whether a dequeued entry returns as `=>` queue shorthand, so Enter queues it behind the turn
	 * again instead of steering it in. Only the main composer parses the shorthand, and it queues
	 * text verbatim: a skill invocation or builtin command (a queued `/compact`) returns as typed.
	 */
	#restoresAsQueued(popped: DequeuedMessage): boolean {
		return (
			popped.queue === "followUp" &&
			!this.ctx.focusedAgentId &&
			!this.#matchesBuiltinSlashCommand(popped.text) &&
			!isKnownSkillCommand(
				this.ctx,
				popped.text,
				popped.richText === undefined ? undefined : flattenRichText(popped.richText),
			)
		);
	}

	/**
	 * Pop the last restorable message from the viewed session's agent queues.
	 * Only the main session owns the separate compaction queue; focused views
	 * must not restore its messages into a subagent's composer.
	 */
	#popLastQueuedMessage(): DequeuedMessage | undefined {
		const yieldCompaction = this.ctx.focusedAgentId ? undefined : this.ctx.yieldCompaction;
		// Steering pops first, as in `AgentSession.popLastQueuedMessage`. Behind a yield compaction,
		// the session's follow-ups are older than it: the follow-ups it holds go next, then the request.
		const queued = yieldCompaction ? this.ctx.viewSession.getQueuedMessages() : undefined;
		if (!queued || queued.steering.length > queued.liveSteered) {
			const fromQueue = this.ctx.viewSession.popLastQueuedMessage();
			if (fromQueue) return fromQueue;
			if (this.ctx.focusedAgentId) return undefined;
		}
		const compaction = this.ctx.compactionQueuedMessages;
		if (compaction.length > 0) {
			const last = compaction[compaction.length - 1];
			this.ctx.compactionQueuedMessages = compaction.slice(0, -1);
			return {
				text: last.text,
				richText: last.richText,
				images: last.images,
				queue: last.mode === "steer" ? "steering" : "followUp",
			};
		}
		if (yieldCompaction) {
			this.ctx.yieldCompaction = undefined;
			return {
				text: yieldCompaction.text,
				richText: yieldCompaction.richText,
				images: yieldCompaction.images,
				queue: "followUp",
			};
		}
		return undefined;
	}

	/**
	 * Dispatch a `/skill:<name> [args]` invocation through `promptCustomMessage`
	 * using the supplied `streamingBehavior`. Returns false when the text is not
	 * a registered skill command and leaves the editor state untouched. Registered
	 * skills consume the full composer draft (text plus pending images) before
	 * dispatch; if dispatch rejects, the draft is restored so the user can retry.
	 */
	async #invokeSkillCommand(
		text: string,
		streamingBehavior: "steer" | "followUp",
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
		options?: { richText?: readonly RichTextPart[]; preserveDraft?: boolean; entryId?: string },
	): Promise<boolean> {
		const richText = options?.richText;
		const preserveDraft = options?.preserveDraft;
		const live = this.#liveDispatch(options?.entryId);
		if (!isKnownSkillCommand(this.ctx, text, richText)) {
			live.settle(false);
			return false;
		}
		const draftImages = images && images.length > 0 ? [...images] : undefined;
		const draftImageLinks = draftImages && imageLinks && imageLinks.length > 0 ? [...imageLinks] : undefined;
		const restoreDraft = () => {
			if (preserveDraft) {
				restoreDetachedDraft(this.ctx.composer, richText ?? text, draftImages, draftImageLinks);
			} else {
				this.ctx.composer.setRichText(richText ?? text, draftImages ?? [], draftImageLinks);
			}
		};

		if (preserveDraft) this.ctx.composer.addToHistory(text, richText);
		else this.#clearDraft(text, richText);
		try {
			const dispatched = await invokeSkillCommandFromText(this.ctx, text, streamingBehavior, {
				images: draftImages,
				imageLinks: draftImageLinks,
				richText,
				optimistic: true,
				propagateErrors: true,
				...live.options,
			});
			live.settle(dispatched);
			if (!dispatched) restoreDraft();
			return dispatched;
		} catch (error) {
			live.settle(false);
			restoreDraft();
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return true;
		} finally {
			if (this.ctx.session.isStreaming) {
				this.ctx.updatePendingMessagesDisplay();
			}
		}
	}

	async handleRetry(): Promise<void> {
		if (this.ctx.collabGuest) {
			this.ctx.showStatus(translate("overlays.input_controller.retry_host_only"));
			return;
		}
		// Mid-request there is no failed turn yet: F5 abandons the request in flight instead.
		if (this.ctx.viewSession.requests.live) {
			this.restartRequest();
			return;
		}
		const didRetry = await this.ctx.viewSession.retry();
		// Composer text is an unsent draft, not the request retry() resends.
		if (!didRetry) {
			this.ctx.showStatus(translate("overlays.input_controller.nothing_to_retry"));
		}
	}

	/**
	 * Fail the viewed session's provider request in flight as a stream stall, so the
	 * session's automatic retry sends it again (F5 mid-request, the connection
	 * line's Abort & retry).
	 */
	restartRequest(): void {
		if (this.ctx.collabGuest) {
			this.ctx.showStatus("Restarting a request is host-only during a collab session");
			return;
		}
		const live = this.ctx.viewSession.requests?.live;
		if (!live) this.ctx.showStatus("No request in flight");
		else if (!live.restart()) this.ctx.showStatus("The request is already being aborted");
	}

	/**
	 * Queue `/queue` input behind an active turn, or start it immediately when idle.
	 * `detached` is a submission whose draft already left the editor: its
	 * attachments are queued and its text is restored if queueing fails. Without
	 * it, the live editor draft is the submission.
	 */
	async handleQueueCommand(
		text: string,
		detached?: Pick<SubmittedUserInput, "text" | "richText" | "images" | "imageLinks">,
	): Promise<void> {
		const composer = this.ctx.composer;
		const original = detached?.richText ?? (detached ? undefined : composer.richText());
		const source = detached ?? { images: [...composer.pendingImages], imageLinks: [...composer.pendingImageLinks] };
		const textPrefix = detached
			? detached.text.length - text.length
			: composer.expandedText().trim().length - text.length;
		await this.#queueForYield(text, {
			richText: stripDraftPrefix(original, Math.max(0, textPrefix)),
			images: source.images?.length ? source.images : undefined,
			imageLinks: source.imageLinks?.length ? source.imageLinks : undefined,
			original: detached ? { text: detached.text, richText: original } : undefined,
		});
	}

	async #queueForYield(
		text: string,
		options: {
			historyText?: string;
			richText?: readonly RichTextPart[];
			images?: ImageContent[];
			imageLinks?: (string | undefined)[];
			original?: { text: string; richText?: readonly RichTextPart[] };
		},
	): Promise<void> {
		const composer = this.ctx.composer;
		const original = options.original ?? { text: options.historyText ?? text, richText: options.richText };
		if (this.ctx.collabGuest) {
			this.ctx.showStatus("/queue is host-only during a collab session");
			restoreDetachedDraft(composer, original.richText ?? original.text, options.images, options.imageLinks);
			return;
		}

		const messages: { text: string; richText?: readonly RichTextPart[]; images?: ImageContent[] }[] = [];
		const hasAtoms = options.richText?.some(part => typeof part !== "string");
		if (hasAtoms && options.richText) {
			for (const rich of splitQueuedRichText(options.richText)) {
				const compacted = options.images ? compactImageAtoms(rich, options.images) : undefined;
				const richText = compacted?.richText ?? rich;
				const imageList = compacted?.keep.map(index => options.images![index]!) ?? options.images;
				messages.push({
					text: richTextToLlmText(richText),
					richText,
					images: imageList?.length ? imageList : undefined,
				});
			}
		} else {
			const split = splitQueuedMessages(text);
			if (split.length === 0 && options.images?.length) split.push("");
			for (const [index, item] of split.entries())
				messages.push({ text: item, images: index === 0 ? options.images : undefined });
		}
		if (messages.length === 0) {
			if (!options.original) this.#clearDraft();
			this.ctx.showWarning("Usage: /queue <message> (or start a prompt with -> / =>)");
			return;
		}
		if (options.historyText !== undefined && !shouldSkipHistory(options.historyText)) {
			composer.addToHistory(options.historyText, original.richText);
		}
		if (!options.original) this.#clearDraft();

		this.releaseStaleYieldCompaction();
		if (this.ctx.session.isCompacting || this.ctx.yieldCompaction) {
			for (const message of messages) {
				this.ctx.compactionQueuedMessages.push({ ...message, mode: "followUp", literalPayload: true });
			}
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showStatus(
				messages.length === 1
					? "Queued message for after compaction"
					: `Queued ${messages.length} messages for after compaction`,
				feedback.state,
			);
			return;
		}

		const startImmediately = !this.ctx.session.isStreaming && this.ctx.session.queuedMessageCount === 0;
		let queuedCount = 0;
		try {
			if (startImmediately) {
				const [first, ...rest] = messages;
				const followUps: PromptFollowUp[] | undefined = rest.length
					? rest.map(item =>
							item.richText ? { text: item.text, richText: item.richText, images: item.images } : item.text,
						)
					: undefined;
				const disposeRest = rest.map(message =>
					this.ctx.recordLocalSubmission(message.text, message.images?.length ?? 0, message.richText),
				);
				const imageLinks = first!.images?.map(image => options.imageLinks?.[options.images?.indexOf(image) ?? -1]);
				if (this.ctx.onInputCallback) {
					this.ctx.onInputCallback(
						this.ctx.startPendingSubmission({
							...first!,
							imageLinks,
							streamingBehavior: "followUp",
							followUps,
						}),
					);
				} else {
					try {
						await this.ctx.withLocalSubmission(
							first!.text,
							() =>
								this.ctx.session.prompt(first!.text, {
									images: first!.images,
									richText: first!.richText,
									streamingBehavior: "followUp",
									followUps,
								}),
							{ imageCount: first!.images?.length ?? 0, richText: first!.richText },
						);
					} catch (error) {
						for (const dispose of disposeRest) dispose();
						if (!followUps) throw error;
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return;
					}
				}
				queuedCount = messages.length;
			}
			while (queuedCount < messages.length) {
				const item = messages[queuedCount]!;
				await this.ctx.withLocalSubmission(
					item.text,
					() => this.ctx.session.followUp(item.text, item.images, { richText: item.richText }),
					{
						imageCount: item.images?.length ?? 0,
						richText: item.richText,
					},
				);
				queuedCount++;
			}
		} catch (error) {
			if (queuedCount === 0) {
				restoreDetachedDraft(composer, original.richText ?? original.text, options.images, options.imageLinks);
			} else {
				this.#restoreEntriesToEditor(messages.slice(queuedCount), { queued: true, keepQueuePrefix: true });
			}
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}

		this.ctx.updatePendingMessagesDisplay();
		// A message sent right away shows in the transcript; only the ones left waiting need a status.
		const waiting = startImmediately ? queuedCount - 1 : queuedCount;
		if (queuedCount === messages.length && waiting > 0) {
			this.ctx.showStatus(
				startImmediately
					? `Sent first message; queued ${waiting} for later yields`
					: waiting === 1
						? "Queued message for when the agent yields"
						: `Queued ${waiting} messages for when the agent yields`,
				feedback.state,
			);
		}
	}

	/** Send editor text as a follow-up message (queued behind current stream). */
	async handleFollowUp(): Promise<void> {
		// Sent with its attachments: one still loading holds the follow-up until it is in.
		if (this.ctx.composer.afterAttachments(() => void this.handleFollowUp())) return;
		const composer = this.ctx.composer;
		const captured = this.#captureDraft(composer.expandedText().trim(), composer.richText());
		let { text, richText, images, imageLinks } = captured;
		const audios = captured.audios;
		if (!text && !images && !audios && !richText?.length) return;
		// The draft is still in the composer here, so holding it needs only the notice.
		if (this.ctx.neoLiveActive && !this.ctx.discardLiveSpeech()) {
			this.ctx.showStatus(translate("overlays.input_controller.voice_handoff_hold"));
			return;
		}

		// Focused Enter and Ctrl+Enter share command dispatch and confirmation.
		if (this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer) {
			await this.#submitToFocusedSession(text, "followUp", richText, images, imageLinks);
			return;
		}

		const warnedSlashText = this.#unknownSlashWarned;
		this.#unknownSlashWarned = undefined;
		const submitted = { text, images, imageLinks };

		// Detach before the first await: another Ctrl+Enter cannot submit the
		// same draft, and later typing belongs to the next submission.
		this.#clearDraft();
		// The conversation this was sent in; a queued `/compact` must not land in another one.
		const origin = conversationPosition(this.ctx.sessionManager);
		// Until this submission reaches the session (`prompt()` admits it synchronously) or finishes
		// locally, the session cannot see it; a queued `/compact` waits for it (`waitForSubmissionDispatches`).
		const dispatch = Promise.withResolvers<void>();
		this.#submissionDispatches.add(dispatch.promise);
		const admitted = () => {
			if (this.#submissionDispatches.delete(dispatch.promise)) dispatch.resolve();
		};
		try {
			// Input hooks pass in submission order (shared with Enter, see `#submissionHookOrder`), so a
			// slow hook on a queued `/compact` cannot let later input reach the queues first. Dispatch past
			// this point decides queue placement synchronously.
			const session = this.ctx.session;
			const isCurrent = session.captureSubmissionGuard();
			const earlier = this.#submissionHookOrder;
			const hooksDone = Promise.withResolvers<void>();
			this.#submissionHookOrder = hooksDone.promise;
			try {
				await earlier;
				if (this.ctx.session !== session || !isCurrent() || !isDeferredSubmissionActive()) return;
				if (session.hasPendingDeferredExtensions) {
					await session.loadDeferredExtensions();
					if (this.ctx.session !== session || !isCurrent() || !isDeferredSubmissionActive()) return;
				}
				if (this.ctx.session.extensionRunner?.hasHandlers("input")) {
					try {
						const input = await this.#runInputHandlers(text, images, imageLinks, richText);
						if (!input) return;
						({ text, richText, images, imageLinks } = input);
					} catch (error) {
						restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return;
					}
				}
			} finally {
				hooksDone.resolve();
			}
			await this.#dispatchFollowUp(text, richText, images, imageLinks, origin, admitted, audios);
		} finally {
			admitted();
		}
	}

	/** Dispatch a follow-up-key submission that passed its input hooks. `admitted` fires once the session holds it. */
	async #dispatchFollowUp(
		text: string,
		richText: readonly RichTextPart[] | undefined,
		images: ImageContent[] | undefined,
		imageLinks: (string | undefined)[] | undefined,
		origin: ConversationPosition,
		admitted: () => void,
		audios?: AudioContent[],
	): Promise<void> {
		// Ctrl+Enter detached the draft before the first await, so a side command
		// has no editor state left to release; a render failure hands it back.
		const restoreSideDraft = {
			restore: () => restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks),
		};

		// Compaction first: while compacting, free text gets queued via
		// `queueCompactionMessage`, and `/skill:*` rides the same queue so a
		// skill typed during compaction is not lost or short-circuited through
		// `promptCustomMessage`. The compaction-resume path re-parses the
		// queued text into a user-attributed skill invocation before delivery.
		// Side commands answer now instead: the queue would deliver them as a
		// main-turn prompt. Builtins keep precedence, as in the dispatch below.
		// A compaction queued for the next yield holds later follow-ups the same
		// way, so they run after it.
		this.releaseStaleYieldCompaction();
		if (
			(this.ctx.session.isCompacting || this.ctx.yieldCompaction) &&
			!shouldSkipHistory(text) &&
			parseSlashCommand(text)?.name !== "secrets"
		) {
			if (
				text &&
				!this.#matchesBuiltinSlashCommand(text) &&
				(await this.#runSideFileCommand(text, restoreSideDraft))
			) {
				return;
			}
			const slash = parseSlashCommand(text);
			if (slash?.name === "queue" && slash.args) {
				await this.#queueForYield(slash.args, {
					historyText: text,
					original: { text, richText },
					richText: stripDraftPrefix(richText, text.length - slash.args.length),
					images,
					imageLinks,
				});
				return;
			}
			this.ctx.queueCompactionMessage(text, "followUp", images, { preserveDraft: true, richText });
			return;
		}

		if (text) {
			try {
				const input = { richText, images, imageLinks };
				const slashResult = await executeBuiltinSlashCommand(text, {
					ctx: this.ctx,
					input,
					draftDetached: true,
					followUp: origin,
				});
				const remaining = this.#settleSlashCommand(text, slashResult, richText);
				if (remaining === undefined) return;
				if (remaining !== text) {
					richText = text.endsWith(remaining)
						? stripDraftPrefix(richText, text.length - remaining.length)
						: undefined;
					text = remaining;
				}
			} catch (error) {
				restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
				this.ctx.showError(error instanceof Error ? error.message : String(error));
				return;
			}
		}

		if (text && (await this.#runSideFileCommand(text, restoreSideDraft))) return;

		// Skill commands invoke through the custom-message path regardless of
		// which keybinding submitted them. Enter routes them as `steer`;
		// Ctrl+Enter (this handler) routes them as `followUp`.
		if (await this.#invokeSkillCommand(text, "followUp", images, imageLinks, { richText, preserveDraft: true })) {
			return;
		}

		// Hand the message back on dispatch failure (model/API-key validation,
		// queue rejection): restore both text AND pending images so an image-only
		// or text+image draft can be retried, mirroring the main submit error path.
		const restoreOnError = (error: unknown) => {
			restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		};

		if (this.ctx.session.isStreaming) {
			this.ctx.composer.addToHistory(text, richText);
			try {
				await this.ctx.withLocalSubmission(
					text,
					() => {
						const pending = this.ctx.session.prompt(text, {
							streamingBehavior: "followUp",
							images,
							audios,
							richText,
						});
						admitted();
						return pending;
					},
					{ imageCount: images?.length ?? 0, richText },
				);
			} catch (error) {
				restoreOnError(error);
			}
			this.ctx.updatePendingMessagesDisplay();
			return;
		}

		// Not streaming — just submit normally
		this.ctx.composer.addToHistory(text, richText);
		try {
			await this.ctx.withLocalSubmission(
				text,
				() => {
					const pending = this.ctx.session.prompt(text, { images, audios, richText });
					admitted();
					return pending;
				},
				{ imageCount: images?.length ?? 0, richText },
			);
		} catch (error) {
			restoreOnError(error);
		}
	}

	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		const queued = this.#withdrawQueuedMessages({
			forInterrupt: options?.abort,
			currentText: options?.currentText,
		});
		if (options?.abort) {
			void this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL, detachTools: queued > 0 });
		}
		return queued;
	}

	/**
	 * Hand every queued message back to the editor without stopping the run; the caller decides
	 * whether the run ends. `forInterrupt` records extension/agent messages in the transcript so a
	 * post-abort drain cannot auto-resume on them. Returns the number of restored entries.
	 */
	#withdrawQueuedMessages(options?: { forInterrupt?: boolean; currentText?: string }): number {
		this.ctx.locallySubmittedUserSignatures.clear();
		const { steering, followUp } = this.ctx.session.clearQueue({ forInterrupt: options?.forInterrupt });
		// Messages typed while compacting live in `compactionQueuedMessages`, not the
		// agent queue `clearQueue()` drains — but the pending bar shows the same
		// "Alt+Up to edit" hint for them (ui-helpers `updatePendingMessagesDisplay`).
		// Drain them here too so the restore recovers every message the hint
		// advertises; otherwise a skill/text queued during compaction is stranded.
		const compactionQueued = this.ctx.compactionQueuedMessages;
		this.ctx.compactionQueuedMessages = [];
		const yieldCompaction = this.ctx.yieldCompaction;
		this.ctx.yieldCompaction = undefined;
		const allQueued = [
			...steering,
			...compactionQueued.filter(e => e.mode === "steer"),
			...followUp,
			...(yieldCompaction ? [yieldCompaction] : []),
			...compactionQueued.filter(e => e.mode === "followUp"),
		];
		this.#restoreEntriesToEditor(allQueued, { currentText: options?.currentText });
		return allQueued.length;
	}

	/**
	 * Hand a queued `/compact` and the input waiting in the compaction queue (follow-ups held behind
	 * the request, or input typed while a compaction runs) back to the editor: the conversation it was
	 * queued for is no longer the one that will receive it.
	 */
	restoreCompactionQueueToEditor(status = translate("overlays.input_controller.conversation_changed_queue")): void {
		const request = this.ctx.yieldCompaction;
		const held = this.ctx.compactionQueuedMessages;
		this.ctx.compactionQueueOrigin = undefined;
		if (!request && held.length === 0) return;
		this.ctx.yieldCompaction = undefined;
		this.ctx.compactionQueuedMessages = [];
		this.#restoreEntriesToEditor([...(request ? [request] : []), ...held]);
		this.ctx.showStatus(status);
	}

	/** A queued `/compact` whose conversation is gone (switch, tree move) goes back to the editor. */
	releaseStaleYieldCompaction(): void {
		const request = this.ctx.yieldCompaction;
		if (!request || this.ctx.session.isSessionTransitioning) return;
		if (!continuesConversation(this.ctx.sessionManager, request)) this.restoreCompactionQueueToEditor();
	}

	/** Esc stopped the run: a queued `/compact` and the follow-ups behind it go back to the editor. */
	#restoreYieldCompactionOnStop(): void {
		if (this.ctx.yieldCompaction) {
			this.restoreCompactionQueueToEditor(translate("overlays.input_controller.stopped_compaction_queue"));
		}
	}

	/**
	 * Resolves once every submission (Enter or the follow-up key) reached the session (prompt or
	 * custom-message admission, or the pending-submission hand-off) or finished dispatching locally.
	 */
	async waitForSubmissionDispatches(): Promise<void> {
		while (this.#submissionDispatches.size > 0) await Promise.all(this.#submissionDispatches);
	}

	/** Track an Enter submission from the moment it is taken until its dispatch ends. */
	async #trackSubmission(
		text: string,
		richText: readonly RichTextPart[],
		dispatch: (text: string, richText: readonly RichTextPart[]) => Promise<void>,
	): Promise<void> {
		const done = Promise.withResolvers<void>();
		this.#submissionDispatches.add(done.promise);
		try {
			await dispatch(text, richText);
		} catch (error) {
			// Enter has already cleared the field. Keep the session usable, without erasing newer typing.
			logger.error("Interactive submission failed", { err: error });
			this.#restoreResetSubmission(richText ?? text);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		} finally {
			this.#submissionDispatches.delete(done.promise);
			done.resolve();
		}
	}

	/**
	 * Merge queued entries (oldest→newest) ahead of the current draft, folding
	 * their images back into the pending-image buffer and refreshing the pending
	 * bar. Shared by the Alt+Up dequeue (one entry) and the Esc restore-all path.
	 * `queued` restores the entries as one `=>` queue message: ahead of an empty
	 * draft, or as the first item of a draft already in that form; any other draft
	 * keeps the plain merge. Returns the number of entries restored.
	 */
	#restoreEntriesToEditor(
		entries: RestoredQueuedMessage[],
		options?: { currentText?: string; queued?: boolean; keepQueuePrefix?: boolean },
	): number {
		if (entries.length === 0) {
			this.ctx.updatePendingMessagesDisplay();
			return 0;
		}
		const composer = this.ctx.composer;
		const images = [...composer.pendingImages];
		const links = [...composer.pendingImageLinks];
		const restored: RichText[] = [];
		for (const entry of entries) {
			const rich = entry.richText ?? legacyTextToRichText(entry.text);
			restored.push(shiftImageAtoms(rich, images.length, entry.images?.length ?? 0));
			if (entry.images) {
				images.push(...entry.images);
				links.push(...entry.images.map(() => undefined));
			}
		}
		const current = options?.currentText;
		const draft =
			current === undefined || current === composer.text() ? composer.richText() : legacyTextToRichText(current);
		const queuedDraft = options?.queued && parseQueueShorthand(richTextToLlmText(draft).trim()) !== undefined;
		const combined: RichText =
			options?.queued && (queuedDraft || !flattenRichText(draft).length)
				? formatQueuedRichText(
						queuedDraft
							? [...restored, ...splitQueuedRichText(stripDraftPrefix(flattenRichText(draft), 2) ?? [])]
							: restored,
					)
				: [
						...(options?.keepQueuePrefix
							? [formatQueuedRichText(restored)]
							: restored.flatMap((rich, index) => (index ? ["\n\n", rich] : [rich]))),
						...(flattenRichText(draft).length ? ["\n\n", draft] : []),
					];
		composer.setRichText(combined, images, links);
		this.ctx.updatePendingMessagesDisplay();
		return entries.length;
	}

	/**
	 * Insert the chip of an image or video attachment still loading, numbered after the draft's
	 * images. The buffer holds the compact chip token; the atom table expands it to the bracketed
	 * marker (the wire/transcript format) on submit, its pixel size stated once it lands.
	 */
	#beginComposerAttachment(kind: "image" | "video"): AttachmentLoad {
		return this.ctx.composer.beginAttachment(kind);
	}

	/**
	 * Load a pasted image (or the image a read in progress yields) into chip `load`: normalized,
	 * auto-resized and committed as {@link #preparePastedImage} does, then landed. False, the chip
	 * gone, when there is no supported image.
	 */
	async #loadPastedImage(
		load: AttachmentLoad,
		pending: ImageContent | Promise<ImageContent | null>,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean> {
		try {
			const image = await pending;
			if (!image) {
				load.fail();
				return false;
			}
			load.progress(0.1);
			const prepared = await this.#preparePastedImage(image, unsupportedMessage, sourcePath, fraction =>
				load.progress(fraction),
			);
			if (!prepared) {
				load.fail();
				return false;
			}
			await this.#landAttachment(load, prepared.image, prepared.source);
			return true;
		} catch (error) {
			load.fail();
			throw error;
		}
	}

	/** Land `imageData` in chip `load`, tagged with its `source` file, with its chip link and pixel size. */
	async #landAttachment(load: AttachmentLoad, imageData: ImageContent, source?: ImageAttachmentSource): Promise<void> {
		const image: ImageContent = source
			? tagImageAttachmentSource(imageData, source.path, source.kind, {
					keptPath: source.keptPath,
					videoId: source.videoId,
				})
			: { type: "image", data: imageData.data, mimeType: imageData.mimeType };
		// The source URL stays on the image for the model; the chip opens the file itself,
		// or a stable blob copy of the original bytes behind an internal URL (else the payload).
		const [imageLink] = await materializeImageChipLinks([image], this.ctx.sessionManager);
		load.progress(0.95);
		const dims = await this.#imageDimensions(imageData);
		load.land(image, dims && { w: dims.width, h: dims.height }, imageLink);
	}

	/** Probe pixel dimensions for the marker label (`[Image #N, WxH]`). Returns undefined when the
	 *  header can't be decoded, so the caller falls back to a bare `[Image #N]`. */
	async #imageDimensions(image: ImageContent): Promise<{ width: number; height: number } | undefined> {
		try {
			const { width, height } = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
			if (width && height) return { width, height };
		} catch {
			// Unknown/corrupt header — fall back to a bare label.
		}
		return undefined;
	}

	/**
	 * Attach a pasted image to an image-accepting prompt, prepared like a main-editor attachment.
	 * False when the image is unsupported or focus moved meanwhile.
	 */
	async #attachPromptImage(
		target: PromptPasteTarget,
		image: ImageContent,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean> {
		const prepared = await this.#preparePastedImage(image, unsupportedMessage, sourcePath);
		if (!prepared) return false;
		const dims = await this.#imageDimensions(prepared.image);
		if (!target.attachImage || this.#focusedPromptPasteTarget() !== target) return false;
		target.attachImage(
			prepared.source
				? tagImageAttachmentSource(prepared.image, prepared.source.path, prepared.source.kind)
				: prepared.image,
			dims,
		);
		return true;
	}

	/** Convert `image` to a supported format and auto-resize it; `progress` hears each step done (0–1). */
	async #normalizePastedImage(
		image: ImageContent,
		unsupportedMessage: string,
		progress?: (fraction: number) => void,
	): Promise<ImageContent | null> {
		let imageData = await ensureSupportedImageInput(image);
		if (!imageData) {
			this.ctx.showStatus(unsupportedMessage);
			return null;
		}
		progress?.(0.3);
		if (!cfgImagesNoAutoResize.get(settings)) {
			try {
				const resized = await resizeImage({ type: "image", data: imageData.data, mimeType: imageData.mimeType });
				imageData = { type: "image", data: resized.data, mimeType: resized.mimeType };
			} catch {
				// Keep the normalized image when resize fails.
			}
		}
		progress?.(0.75);
		return imageData;
	}

	/**
	 * Normalize a pasted image. Every attachment gets a file so tools can read, copy, or upload it:
	 * file-pasted images keep their original path; clipboard bitmaps are committed to the session
	 * and referenced by a relocation-safe `local://` URL. The reference reaches the model via the
	 * attachment source notice (see `renderAttachmentSourceNotice`).
	 */
	async #preparePastedImage(
		image: ImageContent,
		unsupportedMessage: string,
		sourcePath?: string,
		progress?: (fraction: number) => void,
	): Promise<{
		image: ImageContent;
		source: ImageAttachmentSource | undefined;
	} | null> {
		const normalized = await this.#normalizePastedImage(image, unsupportedMessage, progress);
		if (!normalized) return null;
		const path = sourcePath ?? (await this.#persistPastedImage(image));
		progress?.(0.85);
		return {
			image: normalized,
			source: path ? { path, kind: "image" } : undefined,
		};
	}

	/**
	 * Commit clipboard image bytes to the session's `local://` root (inside the session
	 * artifact directory), as pasted: full resolution, before model auto-resize. Named by
	 * content hash so re-pasting the same screenshot reuses one file. Returns the
	 * `local://` URL rather than an absolute path: `/move` relocates the artifact
	 * directory, and the URL resolves against the session's current root. Returns
	 * undefined when the write fails; the image still attaches, just without a reference.
	 */
	async #persistPastedImage(image: ImageContent): Promise<string | undefined> {
		const bytes = Buffer.from(image.data, "base64");
		const extension = blobExtensionForImageMimeType(image.mimeType) ?? "png";
		const url = `local://pasted-image-${Bun.hash(bytes).toString(16)}.${extension}`;
		try {
			const filePath = InternalUrlRouter.instance().locateSync(url, {
				localProtocolOptions: {
					getArtifactsDir: () => this.ctx.sessionManager.getArtifactsDir(),
					getSessionId: () => this.ctx.sessionManager.getSessionId(),
				},
			});
			if (filePath === undefined) throw new Error(`No local file backs ${url}`);
			await Bun.write(filePath, bytes);
			return url;
		} catch (error) {
			logger.warn("failed to persist pasted image", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/**
	 * Win+Shift+S on Windows 11 leaves the screenshot bitmap on the clipboard
	 * while the terminal pastes a transient packaged-app TempState path
	 * (…\MicrosoftWindows.Client.Core_*\TempState\…) that is already gone — or
	 * never materialized — by the time we read it. Whenever a pasted image path
	 * can't be turned into an image locally, those clipboard bytes are the real
	 * payload, so prefer them before degrading to a text paste.
	 *
	 * Skipped over SSH: the clipboard read would hit the remote host, not the
	 * terminal that holds the screenshot. Returns true when the clipboard owned
	 * the outcome (image attached, or an unsupported-format status surfaced), so
	 * the caller stops without emitting its own degraded diagnostic.
	 */
	/**
	 * Attach a pasted video path as a contact-sheet preview grid through the
	 * image pipeline: its chip shows (ending the paste's `hold`) once the path
	 * resolves, loading while the sheet is built. A missing ffmpeg (or probe
	 * failure) degrades to a text paste with an actionable status; ENOENT
	 * propagates to the caller's clipboard-fallback handling.
	 */
	async #attachPastedVideo(pastedPath: string, hold?: PasteHold): Promise<void> {
		const absolutePath = await resolveReadPath(pastedPath, this.ctx.sessionManager.getCwd());
		const load = this.#beginComposerAttachment("video");
		hold?.release();
		const timeout = AbortSignal.timeout(VIDEO_PASTE_TIMEOUT_MS);
		const signal = hold ? AbortSignal.any([hold.signal, timeout]) : timeout;
		try {
			const meta = await probeVideo(absolutePath, signal);
			if (!meta.videoCodec && meta.audioCodec) {
				// Audio-only WebM container: drop the video chip and attach through the audio pipeline.
				load.fail();
				await this.#attachPastedAudio(pastedPath, hold, audioMimeForPath(absolutePath));
				return;
			}
			load.progress(0.2);
			const [sheet, kept] = await Promise.all([
				buildVideoContactSheetPng(absolutePath, meta, signal),
				persistSessionMediaFile(absolutePath, "video", this.ctx.sessionManager),
			]);
			load.progress(0.6);
			const preview = await this.#normalizePastedImage(
				{ type: "image", data: sheet.png.data, mimeType: sheet.png.mimeType },
				translate("overlays.input_controller.unsupported_video_preview"),
			);
			if (!preview) {
				load.fail();
				return;
			}
			await this.#landAttachment(load, preview, { path: absolutePath, kind: "video", keptPath: kept?.url });
		} catch (error) {
			if (error instanceof VideoError) {
				this.ctx.composer.insertText(pastedPath);
				// Failing the last load can synchronously submit this draft.
				load.fail();
				this.ctx.showStatus(error.message);
				return;
			}
			load.fail();
			throw error;
		}
	}

	async #attachPastedAudio(pastedPath: string, hold?: PasteHold, mimeOverride?: string): Promise<void> {
		const absolutePath = await resolveReadPath(pastedPath, this.ctx.sessionManager.getCwd());
		const load = this.ctx.composer.beginAudioAttachment();
		hold?.release();
		const timeout = AbortSignal.timeout(VIDEO_PASTE_TIMEOUT_MS);
		const signal = hold ? AbortSignal.any([hold.signal, timeout]) : timeout;
		try {
			load.progress(0.2);
			const kept = await persistSessionMediaFile(absolutePath, "audio", this.ctx.sessionManager);
			load.progress(0.5);
			const prepared = await prepareAudioContent(absolutePath, {
				signal,
				sourcePath: kept?.url ?? absolutePath,
				mimeType: mimeOverride,
			});
			load.progress(0.95);
			load.land(prepared.audio, prepared.meta.durationSec, absolutePath, prepared.waveform);
		} catch (error) {
			if (error instanceof AudioError) {
				this.ctx.composer.insertText(pastedPath);
				load.fail();
				this.ctx.showStatus(error.message);
				return;
			}
			load.fail();
			throw error;
		}
	}

	/**
	 * Route enhanced-paste text to whatever has focus, as the bracketed paste a terminal without
	 * enhanced paste sends: modal prompts (OAuth API-key entry, Perplexity OTP, GitHub Enterprise
	 * URL, manual redirect URL) and dialogs that keep their field inside take it there, never the
	 * hidden composer (#2127). The composer takes it as a paste too, so a pasted or dropped image
	 * path attaches (#3506) instead of landing as text.
	 */
	#pasteTextIntoFocus(text: string): void {
		if (!this.ctx.shell.paste(text)) this.#pasteIntoComposer(text);
	}

	/**
	 * Paste clipboard HTML as Markdown: text alone as a text paste, else its text and images
	 * in order through the focused image destination, each image attached where it stood. A
	 * page's blank placeholder images are left out, and text that reaches the large-paste menu
	 * gets one decision for the whole paste.
	 */
	async #pasteHtml(html: string): Promise<void> {
		const parsed = htmlToPaste(html);
		if (parsed?.richText !== undefined && this.#composerTakesPaste()) {
			await this.#pasteClipboardDocument(parsed.richText, parsed.images);
			return;
		}
		if (!parsed) {
			this.ctx.showStatus("Clipboard paste was empty");
			return;
		}
		if (parsed.every(part => typeof part === "string")) {
			this.#pasteTextIntoFocus(parsed.join(""));
			return;
		}
		// The paste lands where it started, even if a dialog takes focus while its images are checked.
		const destination = this.#composerTakesPaste() ? "composer" : this.#focusedPromptPasteTarget();
		// A Send click (which no input hold sees) waits for the paste's parts, as for its loading chips.
		const reserved = destination === "composer" ? this.ctx.composer.reserveAttachments() : undefined;
		// Later input waits while the images are checked, as it does for their loading chips.
		await this.#trackImagePaste(async hold => {
			// Only a page's own HTML holds placeholders; an omp or Tern copy's images are attachments.
			const { parts, blank } =
				parsed.richText === undefined ? await withoutBlankImages(parsed) : { parts: parsed, blank: 0 };
			// Esc or Ctrl+C while the images were checked cancels the paste before any of it lands.
			if (hold.signal.aborted) {
				this.ctx.showStatus("Paste cancelled");
				return;
			}
			if (blank > 0) this.ctx.showStatus(`Left out ${blank} blank placeholder image${blank === 1 ? "" : "s"}`);
			const images = parts.filter((part): part is ImageContent => typeof part !== "string");
			if (images.length === 0) {
				const text = parts.join("");
				if (!text.trim()) return;
				if (destination === "composer") {
					if (this.#composerTakesPaste()) this.#pasteTextIntoFocus(text);
					else this.#pasteIntoComposer(text);
				} else if (destination) {
					// The prompt it started in, and only while that prompt still holds focus, as an image paste's text.
					if (this.#focusedPromptPasteTarget() === destination) this.#pasteTextIntoFocus(text);
				} else this.#pasteTextIntoFocus(text);
				return;
			}
			if (destination === "composer") {
				// Numbered as the composer will number their chips, after the draft's own images.
				let n = this.ctx.composer.pendingImages.length;
				const text = parts.map(part => (typeof part === "string" ? part : `[image ${++n}]`)).join("");
				const lineCount = text.split("\n").length;
				if (
					collapsesPaste(text) &&
					(this.#savesLargePasteToFile(text, lineCount) || this.#largePasteOpensMenu(lineCount))
				) {
					await this.#pasteLargeRichText(text, lineCount, images, hold);
					return;
				}
			}
			await this.#routeImagePaste(
				sink => {
					// Every part takes its place at once (an image as its loading chip), in order.
					const attached: Promise<boolean>[] = [];
					for (const part of parts) {
						if (typeof part === "string") sink.pasteText(part);
						else attached.push(sink.attach(part, `Unsupported pasted image format: ${part.mimeType}`));
					}
					return Promise.all(attached);
				},
				hold,
				destination,
			);
		}).finally(reserved);
	}

	/**
	 * A rich paste whose text reaches the large-paste menu: one decision covers all of it, each
	 * image marked `[image N]` where it stood (a saved file keeps the order), and the images follow
	 * in the composer as chips, in that order. Composer input waits until they are in the draft, as
	 * for a protected paste, while the menu (after a pasted secret's prompt) takes keys.
	 */
	async #pasteLargeRichText(
		text: string,
		lineCount: number,
		images: readonly ImageContent[],
		hold: PasteHold,
	): Promise<void> {
		await this.#duringProtectedPaste(async () => {
			hold.release();
			const sessionId = this.ctx.session.sessionId;
			const spans = isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings)) ? detectPastedSecrets(text) : [];
			const content = spans.length > 0 ? await this.#namePastedSecrets(text, spans) : text;
			if (this.ctx.session.sessionId !== sessionId) return;
			await this.#resolveLargePaste(content, lineCount);
			// The composer that took the text, not whatever holds focus once the menu closes.
			await this.#trackImagePaste(chips => {
				const sink = this.#editorImageSink(chips);
				return Promise.all(
					images.map(image => sink.attach(image, `Unsupported pasted image format: ${image.mimeType}`)),
				);
			});
		});
	}

	/** Whether a paste goes to the main composer: nothing or the composer is focused, or the focused dialog is the composer owner and currently owns input. */
	#composerTakesPaste(): boolean {
		const focused = this.ctx.shell.focused();
		if (!focused || focused === this.ctx.composer.field) return true;
		const owner = this.ctx.composerOwner;
		return owner !== undefined && containsNode(owner.node, focused) && owner.owns();
	}

	/** The image-accepting prompt holding focus, if any. */
	#focusedPromptPasteTarget(): InteractiveModeContext["promptPasteTarget"] {
		const target = this.ctx.promptPasteTarget;
		const focused = this.ctx.shell.focused();
		return target?.attachImage && focused && containsNode(target.node, focused) ? target : undefined;
	}

	/** Route an image paste to the focused destination; a dialog that can't take the image refuses it (#6057). */
	#pasteImageIntoFocus(
		paste: (sink: ImagePasteSink) => Promise<unknown>,
		{ holdUntilSettled: untilSettled = false } = {},
	): Promise<void> {
		return this.#trackImagePaste(hold =>
			this.#routeImagePaste(
				paste,
				untilSettled ? holdUntilSettled(hold) : hold,
				this.#composerTakesPaste() ? "composer" : this.#focusedPromptPasteTarget(),
			),
		);
	}

	/** Paste into `destination`, chosen when the paste began: the composer or an image-accepting prompt. */
	async #routeImagePaste(
		paste: (sink: ImagePasteSink) => Promise<unknown>,
		hold: PasteHold,
		destination: "composer" | PromptPasteTarget | undefined,
	): Promise<void> {
		if (destination === "composer") {
			await paste(this.#editorImageSink(hold));
			return;
		}
		if (!destination) {
			this.ctx.showStatus("Image paste is not supported in this prompt");
			return;
		}
		const promptPaste = this.#beginPromptImagePaste(destination);
		try {
			await paste(promptPaste.sink);
		} finally {
			promptPaste.finish();
		}
	}

	/** Start one paste into an image-accepting prompt; `finish` delivers the collected text once. */
	#beginPromptImagePaste(target: PromptPasteTarget): PromptImagePaste {
		const pasted: string[] = [];
		// Images attach one after another, in the order the paste hands them over.
		let attaching: Promise<unknown> = Promise.resolve();
		return {
			sink: {
				attach: (pending, unsupportedMessage, sourcePath) => {
					const attached = attaching.then(async () => {
						const image = await pending;
						return image ? this.#attachPromptImage(target, image, unsupportedMessage, sourcePath) : false;
					});
					attaching = attached.catch(() => {});
					return attached;
				},
				pasteText: text => {
					pasted.push(text);
				},
			},
			finish: () => {
				const text = pasted.join(" ");
				// Typed, not pasted again: the prompt would take a refused path for a path paste, forever.
				if (text && this.#focusedPromptPasteTarget() === target) target.insertText(text);
			},
		};
	}

	/**
	 * Over SSH the readable clipboard is the remote host's, not the one the user copied into, so a
	 * paste key the terminal forwarded instead of pasting must not read it.
	 */
	#clipboardIsTerminalLocal(): boolean {
		return this.clipboard.isTerminalLocal?.() ?? true;
	}

	async #tryPasteClipboardImage(sink: ImagePasteSink, clipboard: ClipboardReads = this.clipboard): Promise<boolean> {
		if (!this.#clipboardIsTerminalLocal()) return false;
		try {
			const image = await clipboard.readImage();
			if (!image) return false;
			await sink.attach(
				{ type: "image", data: image.data.toBase64(), mimeType: image.mimeType },
				translate("overlays.input_controller.unsupported_clipboard_image", { mimeType: `${image.mimeType}` }),
			);
			return true;
		} catch {
			return false;
		}
	}

	handleImagePathPaste(path: string): Promise<void> {
		return this.#pasteImageIntoFocus(sink => this.#pasteImagePath(path, sink));
	}

	async #pasteImagePaths(
		paths: readonly string[],
		sink: ImagePasteSink,
		clipboard: ClipboardReads = this.clipboard,
	): Promise<void> {
		// The fallback for one path (a clipboard image or literal text) must land before the next path.
		for (const [index, path] of paths.entries()) {
			if (sink.signal?.aborted) {
				// A cancelled paste keeps the paths it has not loaded, as text.
				sink.pasteText(paths.slice(index).join(" "));
				return;
			}
			await this.#pasteImagePath(path, sink, clipboard);
		}
	}

	/** `clipboard`: where an unreadable path falls back to the copied image ({@link #snapshotClipboard}). */
	async #pasteImagePath(
		path: string,
		sink: ImagePasteSink,
		clipboard: ClipboardReads = this.clipboard,
	): Promise<void> {
		try {
			if (isAudioPath(path)) {
				if (sink.attachAudio) {
					await sink.attachAudio(path);
					return;
				}
				sink.pasteText(path);
				this.ctx.showStatus("Audio paste is not supported in this prompt");
				return;
			}
			if (isVideoPath(path)) {
				if (sink.attachVideo) {
					await sink.attachVideo(path);
					return;
				}
				// Image-only prompts keep the path as text, like other unattachable pastes.
				sink.pasteText(path);
				this.ctx.showStatus(translate("overlays.input_controller.video_paste_unsupported"));
				return;
			}
			const image = await loadImageInput({ path, cwd: this.ctx.sessionManager.getCwd(), autoResize: false });
			if (!image) {
				// Path resolved but is not a readable image (e.g. a zero-byte or
				// locked transient screenshot file). Prefer the clipboard bytes.
				if (await this.#tryPasteClipboardImage(sink, clipboard)) return;
				sink.pasteText(path);
				this.ctx.showStatus(translate("overlays.input_controller.pasted_path_not_image"));
				return;
			}
			await sink.attach(
				{ type: "image", data: image.data, mimeType: image.mimeType },
				translate("overlays.input_controller.unsupported_pasted_image", { mimeType: `${image.mimeType}` }),
				image.resolvedPath,
			);
		} catch (error) {
			if (error instanceof ImageInputTooLargeError) {
				sink.pasteText(path);
				this.ctx.showStatus(error.message);
				return;
			}
			if (isEnoent(error)) {
				// #2375: the bracketed paste forwarded by a local terminal carries a
				// path on the *local* filesystem. The bytes may still be on the
				// clipboard (Win+Shift+S), so try those before giving up.
				if (await this.#tryPasteClipboardImage(sink, clipboard)) return;
				// Over SSH the clipboard lives on the remote host, so the path is
				// genuinely unreachable; pasting it as text would look like the
				// image was attached when nothing was sent. Surface an SSH-aware
				// diagnostic instead. The pasted path is untrusted terminal input —
				// strip control/ANSI/newlines, collapse home to `~`, and bound the
				// displayed length before splicing it into the status string.
				const env = process.env;
				const overSsh = Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
				const displayPath = truncateToWidth(
					shortenPath(
						sanitizeText(path)
							.replace(/[\r\n\t]+/g, " ")
							.trim(),
					),
					TRUNCATE_LENGTHS.CONTENT,
				);
				this.ctx.showStatus(
					overSsh
						? translate("overlays.input_controller.image_not_found_ssh", { displayPath: `${displayPath}` })
						: translate("overlays.input_controller.image_not_found", { displayPath: `${displayPath}` }),
				);
				return;
			}
			if (await this.#tryPasteClipboardImage(sink, clipboard)) return;
			sink.pasteText(path);
			this.ctx.showStatus(translate("overlays.input_controller.pasted_image_path_failed"));
		}
	}

	/**
	 * Paste the clipboard's image (or its text) into the focused destination; later input waits
	 * for it to be in the draft (an image's chip, loading). Settles once it is attached.
	 */
	handleImagePaste(): Promise<boolean> {
		return this.#trackImagePaste(hold => this.#pasteClipboard(hold));
	}

	/** The clipboard's contents read now, for a paste placed later ({@link #pasteClipboard}). */
	#snapshotClipboard(): ClipboardReads {
		const image = this.clipboard.readImage();
		const text = this.clipboard.readText();
		const fileUrls = this.clipboard.readMacFileUrls?.();
		// The paste may skip a read (a text-only prompt skips the image): none surfaces as an unhandled rejection.
		for (const read of [image, text, fileUrls]) read?.catch(() => {});
		return {
			readImage: () => image,
			readText: () => text,
			readMacFileUrls: fileUrls && (() => fileUrls),
			isTerminalLocal: this.clipboard.isTerminalLocal,
		};
	}

	async #pasteClipboard(hold: PasteHold, clipboard: ClipboardReads = this.clipboard): Promise<boolean> {
		if (!this.#clipboardIsTerminalLocal()) {
			this.ctx.showStatus(translate("overlays.input_controller.remote_clipboard"));
			return false;
		}
		let promptPaste: PromptImagePaste | undefined;
		try {
			// When a modal paste-capable prompt (login/API-key input) or another dialog owns focus,
			// only clipboard text may land there. Image payloads must not mutate the hidden main
			// editor — mirror the enhanced-paste `pasteImage` behavior and surface the
			// unsupported-status instead (#6057). A prompt that opted into images gets the main
			// editor's full image flow instead.
			const modalFocus = this.#composerTakesPaste() ? null : this.ctx.shell.focused();
			const promptTarget = modalFocus ? this.#focusedPromptPasteTarget() : undefined;
			if (promptTarget) promptPaste = this.#beginPromptImagePaste(promptTarget);
			const textOnlyFocus = modalFocus !== null && promptPaste === undefined;
			// #8769: On macOS, Finder `Cmd+C` on an image file puts BOTH a
			// `public.file-url` representation and a generated 1024x1024
			// file-icon bitmap on the pasteboard. `arboard::get_image()`
			// succeeds with the icon, so probing the image representation first
			// would attach the generic Finder icon instead of the copied
			// screenshot — a vision model then sees a white `PNG` document
			// icon. Probe the file URLs before the bitmap and let any that
			// resolve to a supported image file win over the icon: the
			// authoritative file bytes are what the user copied.
			//
			// #3506: this branch also recovers file-url-only pasteboards
			// (Finder selections, certain screenshot tools) where
			// `arboard::get_image()` returns `ContentNotAvailable` and
			// `pbpaste` is empty. Every image-shaped path routes through
			// {@link #pasteImagePath}, matching the bracketed-paste
			// paste interceptor (`#onComposerPaste`); multi-image Finder
			// selections must not silently drop after the first attach.
			// `readMacFileUrls` returns an empty list off Darwin, so on every
			// other platform this is a no-op and the bitmap read below still
			// runs first.
			const paths: string[] = [];
			if (!textOnlyFocus) {
				for (const url of (await clipboard.readMacFileUrls?.()) ?? []) {
					const candidate = extractImagePathFromText(url);
					if (candidate) paths.push(candidate);
				}
			}
			const sink = promptPaste?.sink ?? this.#editorImageSink(paths.length > 1 ? holdUntilSettled(hold) : hold);
			if (paths.length > 0) {
				await this.#pasteImagePaths(paths, sink, clipboard);
				return true;
			}
			// No usable image-file URL (pure bitmap pasteboard: screenshots,
			// browser copies, or a non-image Finder selection). Fall to the
			// image representation. The text bridge starts alongside the image
			// bridge: either can shell out (WSL's powershell.exe, wl-paste, xclip),
			// so serial awaits stall an empty clipboard by their sum before
			// "Clipboard is empty" can surface. Image precedence is preserved —
			// a resolved text payload is discarded unused when an image is present.
			const textPromise = clipboard.readText();
			// Settle-mark the shared promise so a later image throw (which skips
			// the text await below) can never surface as an unhandled rejection.
			textPromise.then(
				() => {},
				() => {},
			);
			if (!modalFocus && this.#copiedRichText) {
				const copied = this.#clipboardDocument((await textPromise).replace(/\r\n?/g, "\n"));
				if (copied) {
					hold.release();
					await this.#pasteClipboardDocument(copied.richText, copied.images);
					return true;
				}
			}
			const image = await clipboard.readImage();
			if (image) {
				if (textOnlyFocus) {
					this.ctx.showStatus(translate("overlays.input_controller.image_paste_unsupported"));
					return false;
				}
				return await sink.attach(
					{
						type: "image",
						data: image.data.toBase64(),
						mimeType: image.mimeType,
					},
					translate("overlays.input_controller.unsupported_clipboard_image", { mimeType: `${image.mimeType}` }),
				);
			}
			// Smart paste (#1628): no image on the clipboard — fall back to
			// pasting its text so the same chord covers both payload kinds.
			// Hosts that pre-empt the terminal's own paste (VS Code's
			// integrated terminal, Win+V clipboard history) deliver only
			// this keypress, so a miss here must not dead-end.
			const text = await textPromise;
			if (!text) {
				this.ctx.showStatus(translate("overlays.input_controller.clipboard_empty"));
				return false;
			}
			// #3506: when the clipboard text is an explicit image file path,
			// route through {@link #pasteImagePath} so the image is
			// loaded and attached instead of pasting the path as literal
			// text. Covers terminals that paste the Finder file path as
			// plain text rather than as a `public.file-url` (most macOS
			// terminals do this for image clipboards).
			const imagePath = textOnlyFocus ? null : extractImagePathFromText(text);
			if (imagePath) {
				await this.#pasteImagePath(imagePath, sink, clipboard);
				return true;
			}
			// Keep the initiating prompt as the only possible modal destination.
			if (modalFocus && this.ctx.shell.focused() !== modalFocus) return false;
			if (textOnlyFocus) return this.ctx.shell.paste(text);
			sink.pasteText(text);
			return true;
		} catch {
			this.ctx.showStatus(translate("overlays.input_controller.clipboard_read_failed"));
			return false;
		} finally {
			promptPaste?.finish();
		}
	}

	async handleClipboardTextRawPaste(): Promise<void> {
		if (!this.#clipboardIsTerminalLocal()) {
			this.ctx.showStatus(translate("overlays.input_controller.remote_clipboard"));
			return;
		}
		try {
			const text = await this.clipboard.readText();
			if (text) {
				this.ctx.composer.insertText(text);
			} else {
				this.ctx.showStatus(translate("overlays.input_controller.no_raw_clipboard_text"));
			}
		} catch {
			this.ctx.showStatus(translate("overlays.input_controller.raw_paste_failed"));
		}
	}

	/**
	 * A paste big enough to collapse, read from the clipboard into the composer: pastes over
	 * `paste.autoFileThreshold` lines save straight to a `local://` file, pastes reaching
	 * `paste.largeMenuThreshold` open the large-paste menu (fired and forgotten), and the rest
	 * collapse to a text chip.
	 */
	handleLargePaste(text: string, lineCount: number): void {
		if (this.#savesLargePasteToFile(text, lineCount) || this.#largePasteOpensMenu(lineCount))
			void this.#resolveLargePaste(text, lineCount);
		else this.ctx.composer.insertTextAttachment(text);
	}

	/** Whether a paste of `lineCount` lines reaches the large-paste menu (`paste.largeMenuThreshold`). */
	#largePasteOpensMenu(lineCount: number): boolean {
		const threshold = cfgPasteLargeMenuThreshold.get(this.ctx.settings);
		return threshold > 0 && lineCount >= threshold;
	}

	/**
	 * Whether a paste skips the large-paste menu and saves straight to a `local://` file
	 * (`paste.autoFileThreshold`; 0 disables auto-saving).
	 */
	#savesLargePasteToFile(content: RichText, lineCount: number): content is string {
		const threshold = cfgPasteAutoFileThreshold.get(this.ctx.settings);
		return threshold > 0 && lineCount > threshold && typeof content === "string";
	}

	/**
	 * Apply the large-paste decision: over `paste.autoFileThreshold` lines save straight to
	 * `local://`, at the menu threshold present the menu, otherwise collapse to a text chip. Saves
	 * hold later input until the file and its reference are in the draft.
	 */
	async #resolveLargePaste(content: RichText, lineCount: number): Promise<void> {
		if (this.#savesLargePasteToFile(content, lineCount)) {
			await this.#duringProtectedPaste(() => this.#attachPasteAsFile(content, lineCount));
		} else if (this.#largePasteOpensMenu(lineCount)) {
			await this.presentLargePasteMenu(content, lineCount);
		} else {
			this.ctx.composer.insertTextAttachment(content);
		}
	}

	/**
	 * Present the large-paste menu and apply the chosen action: wrap in `<attachment>` tags (a text
	 * chip that expands to the wrapped block on submit), save the text to a file and reference its
	 * path so the agent can `read` it on demand, paste inline (a text chip), or insert the raw text
	 * into the editor as ordinary editable text (useful when the clipboard lives on a remote client
	 * and the host-clipboard raw-paste shortcut cannot reach it). Cancelling (Esc) falls back to the
	 * inline chip, so the pasted content is never lost.
	 */
	async presentLargePasteMenu(content: RichText, lineCount: number): Promise<void> {
		const WRAPPED_BLOCK = "Attach as a wrapped block";
		const LOCAL_FILE = "Attach as local file";
		const INLINE = "Paste inline";
		const EDITABLE_TEXT = "Insert as editable text";

		let choice: string | undefined;
		try {
			choice = await this.ctx.showHookSelector(
				translate("overlays.input_controller.pasted_lines", { lineCount: `${lineCount}` }),
				[
					{
						label: WRAPPED_BLOCK,
						description: "Wrap the text in <attachment> tags, collapsed to a chip",
						icon: "code",
					},
					...(typeof content === "string"
						? [{ label: LOCAL_FILE, description: "Save the text to a local://paste file", icon: "file" }]
						: []),
					{ label: INLINE, description: "Collapse the text to an inline chip", icon: "tag" },
					{ label: EDITABLE_TEXT, description: "Insert the raw text into the editor, uncollapsed", icon: "pen" },
				],
				{
					helpText: translate("overlays.input_controller.paste_inline_help", {
						editorKey: `${actionKey("tui.select.cancel", this.ctx.keybindings)}`,
					}),
				},
				{ kind: "user" },
			);
		} catch (error) {
			logger.warn("large-paste menu failed", { error: error instanceof Error ? error.message : String(error) });
			choice = undefined;
		}

		switch (choice) {
			case WRAPPED_BLOCK:
				this.ctx.composer.insertTextAttachment(content, { wrapped: true });
				break;
			case LOCAL_FILE:
				if (typeof content === "string") await this.#attachPasteAsFile(content, lineCount);
				break;
			case EDITABLE_TEXT:
				this.ctx.composer.insertRichText(content);
				break;
			case INLINE:
			default:
				this.ctx.composer.insertTextAttachment(content);
				break;
		}
	}

	/**
	 * Save a large paste to the session's `local://` store and insert a clean `local://paste-N.md`
	 * reference into the editor so the agent can `read` it on demand — instead of inlining the text or
	 * leaking a raw temp path. Falls back to an inline text chip when the write fails, so the
	 * content is never lost.
	 */
	async #attachPasteAsFile(text: string, lineCount: number): Promise<void> {
		try {
			// Mirror the exact mapping the read tool's local:// resolver uses so a later
			// `read local://paste-N.md` lands on the file written here.
			const localRoot = resolveLocalRoot({
				getArtifactsDir: () => this.ctx.sessionManager.getArtifactsDir(),
				getSessionId: () => this.ctx.sessionManager.getSessionId(),
			});
			let name: string;
			let filePath: string;
			do {
				this.#pasteCounter++;
				name = `paste-${this.#pasteCounter}.md`;
				filePath = path.join(localRoot, name);
			} while (await Bun.file(filePath).exists());
			await Bun.write(filePath, text);
			this.ctx.composer.insertText(`local://${name} `);
			this.ctx.showStatus(
				translate("overlays.input_controller.paste_saved", { lineCount: `${lineCount}`, name: `${name}` }),
			);
		} catch (error) {
			logger.warn("failed to save large paste to file", {
				error: error instanceof Error ? error.message : String(error),
			});
			this.ctx.composer.insertTextAttachment(text);
			this.ctx.showError(translate("overlays.input_controller.paste_save_failed"));
		}
	}

	/**
	 * Record a usage hit for a submitted known slash command so autocomplete
	 * can rank frequently and recently used commands first. Builtin aliases canonicalize to the
	 * primary name; skill/custom/file/template commands record their full
	 * first token (which may contain `:`).
	 */
	#recordSlashCommandUsage(text: string): void {
		if (!text.startsWith("/")) return;
		const token = text.slice(1).split(/\s+/, 1)[0] ?? "";
		if (!token) return;
		const parsed = parseSlashCommand(text);
		const builtin = parsed && resolveTuiBuiltinName(parsed.name);
		if (
			parsed &&
			builtin &&
			(builtin.allowArgs || !parsed.args) &&
			(parsed.name === token || !this.#isKnownNonBuiltinSlashCommandToken(token))
		) {
			commandUsage.record(builtin.name);
		} else if (this.#isKnownNonBuiltinSlashCommandToken(token)) {
			commandUsage.record(token);
		}
	}

	createAutocompleteProvider(commands: SlashCommand[], basePath: string): AutocompleteProvider {
		void commandUsage.load();
		const modelHost = {
			source: createModelBrowserSource(this.ctx.settings, model => this.ctx.session.effectiveServiceTier(model)),
			registry: this.ctx.session.modelRegistry,
			scopedModels: () => this.ctx.session.scopedModels.map(s => s.model),
		};
		const provider = createPromptActionAutocompleteProvider({
			commands,
			basePath,
			commandUsage: name => commandUsage.frecency(name),
			emojiAutocomplete: () => cfgEmojiAutocomplete.get(this.ctx.settings),
			modelMentions: createModelMentionSource(modelHost),
			mentionModels: modelHost,
			secrets: {
				isEnabled: () => isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings)),
				listPersisted: async () => (await this.ctx.session.userSecretStore).listMeta(),
				listSessionEphemeral: () =>
					this.ctx.session.obfuscator
						?.getNamedSecrets()
						.flatMap(entry => (entry.ephemeral && entry.n !== undefined ? [{ id: entry.id, n: entry.n }] : [])) ??
					[],
			},
			// The interactive host uses the default registry; the receiving session can change with focus.
			internalUrlCaller: () => {
				const { sessionManager: manager, activeRepoRoot } = this.ctx.viewSession;
				return {
					cwd: manager.getCwd(),
					sessionId: manager.getSessionId(),
					sessionFile: manager.getSessionFile(),
					activeRepoRoot,
				};
			},
			keybindings: this.ctx.keybindings,
			copyCurrentLine: () => this.handleCopyCurrentLine(),
			copyPrompt: () => this.handleCopyPrompt(),
			undo: () => this.ctx.composer.undo(),
			moveCursorToMessageEnd: () => this.ctx.composer.setCursor(this.ctx.composer.text().length),
			moveCursorToMessageStart: () => this.ctx.composer.setCursor(0),
			moveCursorToLineStart: () => this.ctx.composer.setCursor(this.#caretLine().start),
			moveCursorToLineEnd: () => this.ctx.composer.setCursor(this.#caretLine().end),
		});
		this.#invalidateSecretsAutocomplete = () => provider.invalidateSecrets();
		return provider;
	}

	/** Refresh saved IDs after a vault mutation, without resolving any secret value. */
	invalidateSecretsAutocomplete(): void {
		this.#invalidateSecretsAutocomplete?.();
	}

	#clipboardDocument(text: string) {
		const copied = this.#copiedRichText;
		return copied?.text === text ? copied : undefined;
	}

	async #protectClipboardParts(rich: RichText): Promise<readonly RichTextPart[]> {
		const parts: RichTextPart[] = [];
		const session = this.ctx.session;
		const enabled = isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings));
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string" || part.type === "md") {
				const text = typeof part === "string" ? part : part.data;
				const spans = enabled ? detectPastedSecrets(text) : [];
				if (spans.length > 0) parts.push(...(await this.#namePastedSecrets(text, spans)));
				else parts.push(part);
			} else if (part.type === "secret" && part.ephemeral) {
				const active =
					enabled && part.id
						? session.obfuscator?.getNamedSecrets().find(entry => entry.ephemeral && entry.id === part.id)
						: undefined;
				if (active) {
					parts.push({ type: "secret", id: active.id, n: active.n ?? part.n, ephemeral: true });
				} else {
					this.ctx.showWarning("Ephemeral secret belongs to another session and was not pasted");
				}
			} else if (part.type === "secret" && part.id && enabled) {
				const atom = await session.activateNamedSecret(part.id);
				parts.push(atom ?? `@s:${part.id}`);
			} else if (part.type === "secret" && !part.id) {
				if (part.ref && session.obfuscator?.describePlaceholder(`$$${part.ref}$$`)) parts.push(part);
			} else if (part.type === "paste") {
				parts.push({ ...part, content: await this.#protectClipboardParts(part.content) });
			} else {
				parts.push(part);
			}
		}
		return session.obfuscator?.obfuscates() ? obfuscateRichText(parts, session.obfuscator) : parts;
	}

	async #pasteClipboardDocument(rich: RichText, images?: readonly (ImageContent | undefined)[]): Promise<void> {
		await this.#duringProtectedPaste(async () => {
			const sessionId = this.ctx.session.sessionId;
			const parts = await this.#protectClipboardParts(rich);
			if (sessionId === this.ctx.session.sessionId) this.ctx.composer.insertRichText(parts, images ?? []);
		});
	}

	/** Read a Vim clipboard paste through the same admission path as a composer paste. */
	async readRichClipboard(): Promise<
		{ richText: readonly RichTextPart[]; images?: readonly (ImageContent | undefined)[] } | undefined
	> {
		if (!this.#clipboardIsTerminalLocal()) return undefined;
		return this.#duringProtectedPaste(async () => {
			const text = (await this.clipboard.readText()).replace(/\r\n?/g, "\n");
			const cached = this.#clipboardDocument(text);
			const richText = await this.#protectClipboardParts(cached?.richText ?? text);
			return { richText, images: cached?.images };
		});
	}

	/** Write a safe external projection and retain the same document for terminal-only round trips. */
	async copyRichText(rich: RichText, images?: readonly (ImageContent | undefined)[]): Promise<void> {
		const obfuscator = this.ctx.session.obfuscator;
		const safe = obfuscator?.obfuscates() ? obfuscateRichText(rich, obfuscator) : flattenRichText(rich);
		if (!safe.some(part => typeof part !== "string")) {
			this.#copiedRichText = undefined;
			await copyToClipboard(richTextToPlainCopy(safe));
			return;
		}
		const compacted = images ? compactImageAtoms(safe, images) : null;
		const richText = compacted?.richText ?? safe;
		const media = images && (compacted ? compacted.keep.map(i => images[i]) : images.slice());
		const encoded = encodeRichTextClipboard(richText, media);
		this.#copiedRichText = { text: encoded.text, richText, images: media };
		await copyToClipboard(encoded.text, { html: encoded.html, richText: encoded.richtextJson });
	}

	/** The composer line holding the caret: its text and its start and end offsets. */
	#caretLine(): { text: string; start: number; end: number } {
		const text = this.ctx.composer.text();
		const cursor = this.ctx.composer.cursor();
		const start = text.lastIndexOf("\n", cursor - 1) + 1;
		const newline = text.indexOf("\n", cursor);
		const end = newline === -1 ? text.length : newline;
		return { text: text.slice(start, end), start, end };
	}

	/** Copy the current editor line to the system clipboard. */
	handleCopyCurrentLine(): void {
		const { start, end } = this.#caretLine();
		void this.#copyWithPreview(this.ctx.composer.sliceRichText(start, end), "Copied line");
	}

	/** Copy current prompt text to system clipboard. */
	handleCopyPrompt(): void {
		void this.#copyWithPreview(this.ctx.composer.richText(), "Copied");
	}

	/** Preview only the plain, masked clipboard projection. */
	async #copyWithPreview(rich: readonly RichTextPart[], label: string): Promise<void> {
		if (rich.length === 0) {
			this.ctx.showStatus("Nothing to copy");
			return;
		}
		try {
			await this.copyRichText(rich, this.ctx.composer.pendingImages);
			const text = sanitizeText(this.#copiedRichText?.text ?? richTextToPlainCopy(rich));
			const preview = text.length > 30 ? `${text.slice(0, 30)}…` : text;
			this.ctx.showStatus(preview ? `${label}: ${preview}` : label, feedback.receipt);
		} catch {
			this.ctx.showWarning(t("interactive.copy.failed"));
		}
	}

	async cycleThinkingLevel(): Promise<void> {
		const target = this.ctx.focusedAgentId ? this.ctx.viewSession : this.ctx.session;
		try {
			const newLevel = this.ctx.focusedAgentId
				? await cycleSubagentThinkingLevel(target)
				: target.cycleThinkingLevel();
			if (newLevel === undefined) {
				this.ctx.showStatus(translate("overlays.input_controller.thinking_unsupported"));
			} else {
				this.ctx.statusLine.refresh();
				this.ctx.updateEditorBorderColor();
			}
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	async cycleRoleModel(direction: "forward" | "backward" = "forward"): Promise<void> {
		try {
			const cycleOrder = cfgCycleOrder.get(settings);
			const result = await this.ctx.viewSession.cycleRoleModels(cycleOrder, direction);
			if (!result) {
				this.ctx.showStatus(translate("overlays.input_controller.one_role_model"));
				return;
			}

			this.ctx.statusLine.refresh();
			this.ctx.updateEditorBorderColor();
			// The status line already reports the resolved model + thinking level, so
			// the cycle status is just a status-line-style chip track (active role
			// filled), matching the plan-approval model slider. It renders into its
			// own anchored container above the editor (cleared+rebuilt each cycle),
			// so it updates in place instead of stacking duplicates in the scrollback.
			this.ctx.showModelCycleTrack(
				cycleOrder.map(role => ({ label: role })),
				cycleOrder.indexOf(result.role),
			);
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	toggleToolOutputExpansion(): void {
		if (this.ctx.toolActivity === "hidden") {
			const visibilityKey = actionKey("app.tools.toggleVisibility", this.ctx.keybindings);
			const visibilityHint = visibilityKey
				? translate("overlays.input_controller.visibility_hint", { visibilityKey: `${visibilityKey}` })
				: "/settings";
			this.ctx.showStatus(
				translate("overlays.input_controller.tool_activity_hidden", { visibilityHint: `${visibilityHint}` }),
			);
			return;
		}
		this.setToolsExpanded(!this.ctx.toolOutputExpanded);
		this.ctx.showStatus(
			`Tool output expansion: ${this.ctx.toolOutputExpanded ? "enabled" : "disabled"}`,
			feedback.state,
		);
	}

	/** `app.tools.toggleVisibility`: tool activity detailed → concise → hidden → detailed. */
	cycleToolActivity(): void {
		const next =
			TOOL_ACTIVITY_MODES[(TOOL_ACTIVITY_MODES.indexOf(this.ctx.toolActivity) + 1) % TOOL_ACTIVITY_MODES.length]!;
		this.ctx.toolActivity = next;
		cfgDisplayToolActivity.set(this.ctx.settings, next);
		// A new mode starts folded: Ctrl+O left on would draw every concise row as its full card.
		this.ctx.toolOutputExpanded = false;
		// Live blocks follow the mode; tool rows already retired to terminal history change only
		// when the scrollback is rebuilt.
		this.ctx.shell.host?.replayHistory();
		this.ctx.showStatus(`Tool activity: ${next}`, feedback.state);
	}

	setToolsExpanded(expanded: boolean): void {
		// Every live block (and the `!`/`$` runs queued while the agent streams) follows the flag;
		// blocks already committed to terminal history keep their committed presentation.
		this.ctx.toolOutputExpanded = expanded;
	}

	toggleThinkingBlockVisibility(): void {
		// When thinking is "off" and the session has not produced reasoning
		// content, thinking blocks stay auto-hidden; the toggle would only corrupt
		// the persisted preference. OpenAI-compatible servers can stream reasoning
		// without advertising model support, so observed thinking content unlocks
		// the display toggle.
		const thinkingOff =
			((this.ctx.viewSession ?? this.ctx.session)?.thinkingLevel ?? ThinkingLevel.Off) === ThinkingLevel.Off;
		if (thinkingOff && !this.ctx.hasDisplayableThinkingContent) {
			this.ctx.showStatus(translate("overlays.input_controller.thinking_off"));
			return;
		}
		this.ctx.hideThinkingBlock = !this.ctx.hideThinkingBlock;
		cfgHideThinkingBlock.set(this.ctx.settings, this.ctx.hideThinkingBlock);
		// An explicit display gesture: rebuild terminal history so the change also applies to rows
		// already retired from the viewport (#10177).
		this.ctx.shell.host?.replayHistory();
		this.ctx.showStatus(`Thinking blocks: ${this.ctx.hideThinkingBlock ? "hidden" : "visible"}`, feedback.state);
	}

	async openExternalEditor(): Promise<void> {
		const env = this.ctx.session.environment.snapshot();
		const editorCmd = getEditorCommand(env);
		if (!editorCmd) {
			this.ctx.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.ctx.composer.expandedText();
		try {
			const result = await this.ctx.suspend(() =>
				openInEditor(editorCmd, currentText, { extension: ".omp.md", env }),
			);
			if (result !== null) this.ctx.composer.setText(result);
		} catch (error) {
			this.ctx.showWarning(
				`Failed to open external editor: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/** Alt+G: the `/local` picker. `openLocalFileInEditor` refuses collab guests itself. */
	openLocalFilePicker(): Promise<void> {
		return openLocalFileInEditor(this.ctx);
	}

	/** Bind the extension shortcuts (again after an extension reload), replacing the earlier set. */
	registerExtensionShortcuts(): void {
		this.#extensionShortcuts.clear();
		const runner = this.ctx.session.extensionRunner;
		if (!runner) return;

		for (const [keyId, shortcut] of runner.getShortcuts()) {
			if (isReservedKey(keyId)) {
				runner.emitError({
					extensionPath: shortcut.extensionPath,
					event: "shortcut",
					error: `${keyId} is reserved for xAI speech input and cannot be bound by extensions`,
				});
				continue;
			}
			const id = canonicalKeyId(keyId);
			// The first registration of a chord wins.
			if (this.#extensionShortcuts.has(id)) continue;
			this.#extensionShortcuts.set(id, () => {
				// Bound once at startup; a live `disabledExtensions` edit may have suspended the owner since.
				if (!runner.isExtensionActive(shortcut.extensionPath)) return;
				const ctx = runner.createCommandContext(shortcut.extensionPath);
				void Promise.try(() => runner.runScoped(() => shortcut.handler(ctx))).catch(err => {
					runner.emitError({
						extensionPath: shortcut.extensionPath,
						event: "shortcut",
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				});
			});
		}
	}
}
