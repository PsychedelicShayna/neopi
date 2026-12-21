import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createRoot, effect, type KeyEvent, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import { emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getAgentDir, isEnoent, logger, postmortem, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AutocompleteProvider, SlashCommand } from "../../autocomplete/autocomplete";
import { expandEmoticons } from "../../autocomplete/emoji";
import { createModelMentionSource } from "../../autocomplete/model-mention";
import { createPromptActionAutocompleteProvider } from "../../autocomplete/prompt-actions";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import { t, t as translate } from "@oh-my-pi/pi-utils/i18n";
import { currentDeferredDraft, runWithoutDetachedDraft } from "@oh-my-pi/pi-tui/draft-scope";
import { KeySequenceReader } from "../../config/keybindings/keybindings";
import { isReservedKey } from "../../config/keybindings/app-keybindings";
import { SPACE_HOLD_RELEASE_MS } from "../../config/keybindings/space-hold";
import { sanitizeStatusText } from "../view-model/chrome/shared";
import type { ChainConfig } from "../view-model/overlays/chain-types";
import { discoverChains } from "../../chains/config";
import { ChainControl, enabledChainSteps, runChain } from "../../chains/runner";
import type { ChainProgress } from "../../ui/dock/progress";
import { resolveModelRoleValue } from "../../config/model-resolver";
import { formatModelRoleAlias, roleCandidatePool } from "../../config/model-roles";
import { cfgCycleOrder } from "../../config/model-settings";
import { isSettingsInitialized, settings } from "../../config/settings";
import { mentionedAgents } from "../view-model/prompt/agent-mention-syntax";
import { type ControlActor, currentControlActor } from "../../control/actor";
import { parseFileSlashInvocation, renderFileSlashCommand } from "../../extensibility/slash-commands";
import { InternalUrlRouter, resolveLocalRoot } from "../../internal-urls";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "../../modes/skill-command";
import type { InteractiveModeContext, SubmittedUserInput } from "../../modes/types";
import { isDeferredSubmissionActive, waitForDeferredInput } from "../../neopi/defer";
import type { LiveSubmitRoute } from "./live-command-controller";
import { cycleSubagentThinkingLevel, runSubagentFastCommand } from "../../registry/subagent-controls";
import { PromptDroppedError } from "../../session/agent-session";
import type { DequeuedMessage, RestoredQueuedMessage } from "../../session/agent-session-types";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { executeBuiltinSlashCommand, resolveTuiBuiltinName } from "../../slash-commands/builtin-registry";
import { focusedCommandRoute, type FocusedCommandEffect } from "../../slash-commands/focused-command-effects";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import { sendOperatorDms } from "../../slash-commands/helpers/irc";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import { parseConfiguredThinkingLevel } from "../../thinking/levels";
import { isTinyLocalModelKey } from "../../tiny/models";
import { tinyTitleClient } from "../../tiny/title-client";
import { resolveReadPath } from "../../tools/path-utils";
import { vocalizer } from "../../tts/vocalizer";
import { sanitizePaste } from "../../ui/composer/draft-text";
import { chipLabel, collapsesPaste } from "../../ui/composer/attachments";
import { attachQueueShorthand } from "../../ui/composer/queue-shorthand";
import { enabledMagicKeywords, magicKeywordDecorator } from "../../ui/composer/magic-keywords";
import { combineAtomizers } from "../../ui/composer/composer";
import { modelMentionAtomizer } from "../../ui/composer/model-mention-chips";
import { agentMentionAtomizer } from "../../ui/composer/agent-mention-chips";
import { skillAtomizer } from "../../ui/composer/skill-chips";
import { getSkillSlashCommandName } from "../../extensibility/skills";
import { attachSpelling } from "../../ui/composer/spelling";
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
import { getEditorCommand, openInEditor, extractExternalEditorMessage, formatExternalEditorDraft } from "../../utils/external-editor";
import { htmlToPaste } from "../../utils/html-paste";
import { blobExtensionForImageMimeType } from "../../utils/image-format";
import { ensureSupportedImageInput, ImageInputTooLargeError } from "../../utils/image-input";
import { loadImageInput } from "../../utils/image-loading";
import { resizeImage } from "../../utils/image-resize";
import { type ImageAttachmentSource, tagImageAttachmentSource } from "../../utils/image-source";
import { shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { resendProgramStatus } from "../../utils/run-status";
import { truncateToWidth } from "../../utils/text-width";
import { commandUsage, hintUsage } from "../../utils/usage-counter";
import { buildVideoContactSheetPng, probeVideo, VideoError } from "../../utils/video";
import { isVideoPath } from "../../utils/video-preview";
import { openLocalFileInEditor } from "../local-file-editor";
import { createModelBrowserSource } from "../model-browser-source";
import { findUnknownSlashCommand, type UnknownSlashCommand } from "../utils/unknown-slash-command";
import { isReplBypass } from "../../neopi/repl";
import { parseReplEvalInput } from "./repl-input";
import {
	cfgBareExitOnEmptySession,
	cfgBareSlashCommands,
	cfgDisplayHideToolActivity,
	cfgDoubleEscapeAction,
	cfgEmojiAutocomplete,
	cfgImagesAutoResize,
	cfgMotionResolved,
	cfgPasteLargeMenuThreshold,
	cfgSpellingAutocorrect,
	cfgSpellingTypoDetection,
} from "../settings";
import { type ConversationPosition, continuesConversation, conversationPosition } from "../utils/conversation-position";
import { materializeImageChipLinks } from "../utils/ui-helpers";
import { compactImageMarkers, formatVisionMarker, shiftImageMarkers } from "../view-model/prompt/composer-attachments";
import { extractImagePastePathsFromText, extractImagePathFromText } from "../view-model/prompt/custom-editor";
import { formatQueueShorthand, parseQueueShorthand, splitQueuedMessages } from "../view-model/prompt/queue-input";
import { cfgHideThinkingBlock } from "../../session/settings";
import { cfgChainingActive, cfgChainingAuto } from "../../chains/settings";

/** Bare words that quit (as `/<word>`) when typed alone into a session with no messages. */
const BARE_EXIT_WORDS: Record<string, true> = { exit: true, quit: true, q: true };

function cancelsDeferredInput(command: ReturnType<typeof parseSlashCommand>): boolean {
	return command?.name === "defer" && /^cancel(?:\s|$)/.test(command.args);
}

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
	attach(image: ImageContent, unsupportedMessage: string, sourcePath?: string): Promise<boolean>;
	pasteText(text: string): void;
	/** Main editor only; without it a video path lands as text. */
	attachVideo?(path: string): Promise<void>;
}

/** One paste into an image-accepting prompt; `finish` delivers what it collected, in order. */
interface PromptImagePaste {
	sink: ImagePasteSink;
	finish(): void;
}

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

/** Commands whose handler owns the submitted draft, images included: Enter takes it out of the editor first. */
const DETACHED_DRAFT_COMMANDS = new Set([
	"plan",
	"vibe",
	"goal",
	"guided-goal",
	"tan",
	"btw",
	"omfg",
	"handoff",
	"cleanse",
]);

/** A single leading `?` starts a side question. `??` remains ordinary input. */
function parseBtwShortcutInput(text: string): string | undefined {
	const trimmed = text.trimStart();
	return trimmed[0] === "?" && trimmed[1] !== "?" ? trimmed.slice(1).trim() : undefined;
}

/** Wrap pasted text in `<attachment>` tags so the model treats it as one quoted block. */
function wrapPasteInAttachmentBlock(content: string): string {
	return `<attachment>\n${content}\n</attachment>`;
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
/** Status when a submit holds because a voice handoff of the same speech just landed. */
const LEFT_DOUBLE_TAP_MIN_GAP_MS = 40;
const LEFT_DOUBLE_TAP_MAX_GAP_MS = 500;

/** Chain step outputs longer than this show as a collapsed paste chip while the lock holds them. */
const CHAIN_DISPLAY_COLLAPSE_CHARS = 8_000;
/** Picker entry that sends the prompt unchanged. */
const SEND_WITHOUT_CHAIN = "Send without a chain";

/** Native composer action prefix for the viewing header's agent crumbs. */
const FOCUS_ACTION = "focus:";

/** Whether `node` is `root` or lies below it. */
function containsNode(root: UiNode, node: UiNode): boolean {
	if (root === node) return true;
	for (const child of root.children()) if (containsNode(child, node)) return true;
	return false;
}
export class InputController {
	constructor(
		private ctx: InteractiveModeContext,
		/** Injectable clipboard reads so tests can drive paste flows without a real clipboard. */
		private clipboard: {
			readImage: typeof readImageFromClipboard;
			readText: typeof readTextFromClipboard;
			readMacFileUrls?: typeof readMacFileUrlsFromClipboard;
			/** False when the readable clipboard is not the terminal's (SSH); omitted means local. */
			isTerminalLocal?: typeof isClipboardTerminalLocal;
		} = {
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

	#restoreRejectedPrompt(text: string, images?: ImageContent[], links?: (string | undefined)[]): void {
		const composer = this.ctx.composer;
		if (composer.text() || composer.pendingImages.length) {
			composer.rememberDraft(text, images, links);
			return;
		}
		this.#setPendingImages(images ?? [], links);
		composer.setCollapsedText(text);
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
	// Sequential index for `local://paste-N.md` references created by the large-paste
	// flow. Seeded from 0 and bumped past existing paste files.
	#pasteCounter = 0;
	// Bare command word held for a confirming second Enter (`input.bareSlashCommands`
	// outside an empty session), bound to the session it was armed in. Any other
	// submission disarms it; a session switch invalidates it, so a word armed in
	// one session can never run on a single Enter in another.
	#armedBareCommand: { text: string; sessionId: string } | undefined;
	/** A paste and the input behind it belong to the original focus, never its successor. */
	readonly #pasteQueues = new Map<UiNode | null, { pending: number; failed: boolean; events: InputEvent[] }>();
	/**
	 * A large paste whose menu waits for the rest of its stdin read: a submit key sent with the
	 * paste stages it instead (nobody could answer the menu before that submit).
	 */
	#pendingLargePaste: { readonly text: string; readonly lineCount: number } | undefined;
	/** Main-editor destination: images become pending attachments. */
	readonly #editorImageSink: ImagePasteSink = {
		attach: (image, unsupportedMessage, sourcePath) =>
			this.#normalizeAndInsertPastedImage(image, unsupportedMessage, sourcePath),
		pasteText: text => this.#pasteIntoComposer(text),
		attachVideo: path => this.#insertPendingVideoPreview(path),
	};

	#abortStreamingTurn(): void {
		void this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
	}

	/** Paste `text` into the composer: a marker-sized paste goes through the large-paste flow. */
	#pasteIntoComposer(text: string): void {
		const normalized = sanitizePaste(text);
		if (collapsesPaste(normalized)) this.handleLargePaste(normalized, normalized.split("\n").length);
		else this.ctx.composer.insertText(normalized);
	}

	/** Clear the composer draft and its attachments, recording `historyText` (the submission) for Up. */
	#clearDraft(historyText?: string): void {
		if (historyText !== undefined) this.ctx.composer.addToHistory(historyText);
		this.ctx.composer.setText("");
		this.#setPendingImages([]);
	}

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
	 * Wire the composer's key bindings, the app-wide shortcuts, input interception (link hints,
	 * pastes into the composer, enhanced paste) and draft tracking. Re-running replaces the earlier
	 * wiring.
	 */
	setupKeyHandlers(): void {
		for (const remove of this.#keyHooks.splice(0)) remove();
		const composer = this.ctx.composer;
		this.ctx.shell.readsDoublePress = key =>
			this.ctx.keybindings.matches(key, "app.interrupt") ||
			(this.#composerFocused() && this.ctx.keybindings.matches(key, "app.navigation.dismiss") &&
				!composer.completing() && !composer.vimConsumesEscape());
		this.#draftText ??= composer.text();
		this.#keyHooks.push(
			composer.addKeyHandler(key => this.#onComposerKey(key)),
			this.ctx.addGlobalKeyHandler(key => this.#onGlobalKey(key)),
			this.ctx.interceptInput(event => this.#onComposerInput(event)),
			// The link browser owns tag input once its overlay is open.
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
		);
		// A `/skill:<name>` of a known skill shows as a chip linking to its SKILL.md; a `^provider/id`
		// mention of a taggable model as a model chip.
		composer.setAtomizer(
			combineAtomizers(
				skillAtomizer(
					name => this.ctx.skillCommands.get(getSkillSlashCommandName({ name }))?.filePath,
					() => currentTheme().symbols.symbol("icon.extensionSkill"),
				),
				modelMentionAtomizer({
					resolve: selector => this.ctx.session.resolveModelMention(selector),
					selectorOf: agent => this.ctx.session.modelMentions.find(mention => mention.agent === agent)?.selector,
					icon: () => currentTheme().symbols.symbol("icon.model"),
				}),
				agentMentionAtomizer(name => this.ctx.agentMentions?.mentionable(name) ?? false),
			),
		);
		this.#keyHooks.push(() => composer.setAtomizer(undefined));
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
				const swallow = (key.kind === "repeat" || key.raw === " ") && now - this.#speechSpaceAt <= SPACE_HOLD_RELEASE_MS;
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
		if (matches("app.interrupt") && ((this.ctx.isShuttingDown && this.ctx.cancelPendingClose()) || this.ctx.cancelAsk())) {
			this.#copyModeSequence.reset();
			return true;
		}
		if (matches("app.navigation.back") || matches("app.navigation.forward")) {
			this.#copyModeSequence.reset();
			this.ctx.navigateMenuHistory(matches("app.navigation.back") ? -1 : 1);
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
		if (km.matches(key, "app.thinking.cycle")) {
			this.cycleThinkingFromComposer();
			return true;
		}
		// An open completion popup takes Esc first (#1655), and Vim takes it to leave Insert or
		// Visual mode; only then does Escape dismiss the current view.
		if (km.matches(key, "app.navigation.dismiss") && !this.ctx.composer.completing() && !this.#vimHoldsEscape()) {
			this.handleDismiss();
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
			["app.session.tree", () => this.ctx.showTreeSelector()],
			["app.session.fork", () => this.ctx.showUserMessageSelector()],
			["app.session.resume", () => this.ctx.showSessionSelector()],
			["app.message.followUp", () => void this.handleFollowUp()],
			["app.message.chain", () => this.#submitThroughChain()],
			["app.repl.toggle", () => this.ctx.setReplTarget(this.ctx.replMode.toggle())],
			["app.dictation.toggle", () => void this.ctx.handleDictationToggle()],
			["app.live.mute", () => void this.ctx.handleLiveMute()],
			["app.live.destination.cycle", () => this.ctx.handleLiveDestinationCycle()],
			["app.settings.open", () => this.ctx.showSettingsSelector()],
			["app.irc.viewer", () => this.ctx.showIrcViewer()],
			["app.irc.traffic", () => this.ctx.showIrcViewer("traffic")],
			["app.irc.quickReply", () => this.ctx.showIrcViewer("quickReply")],
			["app.ask.hide", () => { if (!this.ctx.toggleAskHidden()) this.ctx.showStatus(translate("overlays.input_controller.no_question_waiting")); }],
			["app.ask.cancel", () => { if (!this.ctx.cancelAsk()) this.ctx.showStatus(translate("overlays.input_controller.no_question_waiting")); }],
			["app.stt.toggle", () => void this.ctx.handleSTTToggle()],
			["app.live.toggle", () => void this.ctx.handleLiveCommand()],
			["app.clipboard.copyLine", () => this.handleCopyCurrentLine()],
			// A modifier chord, not a bare letter: it sends text into the main session, mid-run if it is working.
			["app.btw.inject", () => this.ctx.handleBtwInjectKey()],
			["app.agents.hub", () => this.ctx.showAgentHub({ trayFirst: true })],
			["app.session.observe", () => this.ctx.showAgentHub()],
		];
		for (const [action, handler] of actions) if (km.matches(key, action)) return handler;
		return key.kind === "release" ? undefined : this.#extensionShortcuts.get(key.id);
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
			this.handleCtrlC();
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
		if (km.matches(key, "app.sidebar.toggle") &&
			(this.ctx.sidePanel.fullscreenActive || (!this.ctx.shell.overlays.open() && (this.#composerFocused() || this.ctx.sidePanel.active)))) {
			if (key.kind === "press") this.ctx.sidePanel.toggleFocus();
			return true;
		}
		if (this.ctx.shell.overlays.open()) return false;
		if (this.ctx.sidePanel.docked && (km.matches(key, "app.sidebar.scrollUp") || km.matches(key, "app.sidebar.scrollDown"))) {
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
			this.toggleToolActivityVisibility();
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
	 * A paste into the composer: an empty bracketed paste is the terminal's cue that the clipboard
	 * holds an image (#3601), explicit image or video paths attach (#3506), and a marker-sized
	 * paste goes through the large-paste flow. Anything else is the composer's own paste. A submit
	 * key sent in the same read as a menu-sized paste stages the paste before it submits.
	 */
	#onComposerInput(event: InputEvent): boolean {
		if (event.type === "key") {
			const pending = this.#pendingLargePaste;
			if (
				pending &&
				event.key.afterPaste &&
				event.key.raw !== "\n" &&
				this.ctx.keybindings.matches(event.key, "tui.input.submit")
			) {
				this.#pendingLargePaste = undefined;
				this.ctx.composer.insertTextAttachment(pending.text);
			}
			return false;
		}
		if (event.type !== "paste") return false;
		if (!this.#composerFocused() && !(this.ctx.approvalOwnsComposer && this.#composerTakesPaste())) return false;
		const content = event.paste.text;
		if (content.length === 0) {
			void this.handleImagePaste();
			return true;
		}
		const paths = extractImagePastePathsFromText(content);
		if (paths) {
			void this.#trackImagePaste(
				(async () => {
					for (const path of paths) await this.handleImagePathPaste(path);
				})(),
			);
			return true;
		}
		const text = sanitizePaste(content);
		if (!collapsesPaste(text)) return false;
		const lineCount = text.split("\n").length;
		if (!this.#largePasteOpensMenu(lineCount)) return this.handleLargePaste(text, lineCount);
		// The menu opens once the rest of this read is in: a submit key sent with the paste takes it.
		const pending = { text, lineCount };
		this.#pendingLargePaste = pending;
		queueMicrotask(() => {
			if (this.#pendingLargePaste !== pending) return;
			this.#pendingLargePaste = undefined;
			void this.presentLargePasteMenu(text, lineCount);
		});
		return true;
	}

	readonly #holdInput = (event: InputEvent): boolean => {
		if (!this.#pasteQueues.size || (event.type !== "key" && event.type !== "paste")) return false;
		const focus = this.ctx.shell.focused();
		const queue = this.#pasteQueues.get(focus);
		if (!queue) return false;
		if (event.type === "key" &&
			(this.ctx.keybindings.matches(event.key, "tui.select.cancel") || this.ctx.keybindings.matches(event.key, "app.interrupt"))) {
			// A cancel must be able to retire a prompt even with a stalled clipboard bridge.
			queue.events.length = 0;
			return false;
		}
		queue.events.push(event);
		return true;
	};

	#trackImagePaste<T>(paste: Promise<T>): Promise<T> {
		const focus = this.ctx.shell.focused();
		const queue = this.#pasteQueues.get(focus) ?? { pending: 0, failed: false, events: [] as InputEvent[] };
		if (queue.pending === 0) this.#pasteQueues.set(focus, queue);
		queue.pending++;
		const settle = (failed: boolean): void => {
			queue.failed ||= failed;
			if (--queue.pending) return;
			this.#pasteQueues.delete(focus);
			for (const event of queue.events) {
				if (this.ctx.shell.focused() !== focus || focus?.disposed) break;
				// A failed clipboard read must not submit an empty answer or approve a tool.
				if (queue.failed && event.type === "key" && (event.key.id === "enter" ||
					this.ctx.keybindings.matches(event.key, "tui.input.submit") ||
					this.ctx.keybindings.matches(event.key, "app.approval.approve"))) continue;
				if (!this.#holdInput(event)) this.ctx.shell.input(event, { after: this.#holdInput });
			}
		};
		paste.then(value => settle(value === false), () => settle(true));
		return paste;
	}

	/** Escape dismisses a view. Only the interrupt binding or an explicit Stop cancels work. */
	handleDismiss(): void {
		if (this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) {
			return;
		}
		if (this.ctx.hasActiveOmfg() && this.ctx.handleOmfgDismiss()) {
			return;
		}
		if (this.ctx.hasActiveCleanse() && this.ctx.handleCleanseEscape()) {
			return;
		}
		if (this.ctx.dismissCommandReport()) {
			return;
		}

		if (this.ctx.focusedAgentId) {
			void this.ctx.unfocusSession();
			return;
		}
		if (
			this.ctx.composer.text().trim() ||
			this.ctx.session.isStreaming ||
			this.ctx.working ||
			this.ctx.session.isBashRunning ||
			this.ctx.session.isEvalRunning
		) {
			this.ctx.lastEscapeTime = 0;
		} else {
			// Double-Escape with an empty editor runs the configured action:
			// the transcript rewind selector (default) or the session tree.
			const doubleEscapeAction = cfgDoubleEscapeAction.get(settings);
			if (doubleEscapeAction !== "none") {
				const now = Date.now();
				if (now - this.ctx.lastEscapeTime < 500) {
					if (doubleEscapeAction === "tree") {
						this.ctx.showTreeSelector();
					} else {
						this.ctx.showUserMessageSelector();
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
		this.#draftText = text;
		this.ctx.noteLiveComposerActivity();
		// Typing signals an imminent turn; refresh the API connection now so
		// the handshake overlaps composition instead of delaying the send.
		if (text) this.ctx.session.prewarmModelConnection();
		if (wasComposing !== (text.trim() !== "")) this.ctx.syncIdleMaintenanceView();
		const wasBashMode = this.ctx.isBashMode;
		const wasPythonMode = this.ctx.isPythonMode;
		const wasBtwMode = this.ctx.isBtwMode;
		const trimmed = text.trimStart();
		this.ctx.isBashMode = trimmed.startsWith("!");
		this.ctx.isPythonMode = parseReplEvalInput(trimmed, this.ctx.session.extensionRunner?.getEvalBackendAliases()) !== undefined;
		this.ctx.isBtwMode = parseBtwShortcutInput(trimmed) !== undefined;
		if (
			wasBashMode !== this.ctx.isBashMode ||
			wasPythonMode !== this.ctx.isPythonMode ||
			wasBtwMode !== this.ctx.isBtwMode
		) {
			this.ctx.updateEditorBorderColor();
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
				this.handleDismiss();
				return true;
			case "app.agent.menu":
				if (!this.ctx.isTeardownCommitted && (!this.#composerFocused() || this.#chainLock))
					return false;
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
				this.toggleToolActivityVisibility();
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
				void this.ctx.handleLiveCommand();
				return true;
			case "app.live.mute":
				void this.ctx.handleLiveMute();
				return true;
			case "app.live.destination.cycle":
				void this.ctx.handleLiveDestinationCycle();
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
		if (event.type !== "key" || event.key.kind !== "press" || !this.ctx.keybindings.matches(event.key, "app.links.hint")) return false;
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
			this.#enhancedPaste = new EnhancedPasteController({
				write: data => this.ctx.shell.host?.driver.writeRaw(data),
				pasteText: text => this.#pasteTextIntoFocus(text),
				pasteImage: image =>
					this.#pasteImageIntoFocus(sink =>
						sink.attach(image, `Unsupported pasted image format: ${image.mimeType}`),
					),
				// Styled text goes where images do: the composer, or a prompt that takes them.
				acceptsHtml: () => this.#composerTakesPaste() || this.#focusedPromptPasteTarget() !== undefined,
				pasteHtml: html => this.#pasteHtml(html),
				showStatus: message => this.ctx.showStatus(message),
				pasteNative: () => {
					if (!this.#clipboardIsTerminalLocal()) return false;
					void this.handleImagePaste();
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

	/** Enforce the deleted-chip contract at submit time: images whose inline token was removed
	 *  from the draft are dropped, and surviving markers are renumbered to the dense 1..K the
	 *  positional `[Image #N] ↔ images[N-1]` mapping requires. Returns the rewritten text. */
	#compactDraftImages(text: string): string {
		const { pendingImages, pendingImageLinks } = this.ctx.composer;
		const compacted = compactImageMarkers(text, pendingImages.length);
		if (!compacted) return text;
		this.#setPendingImages(
			compacted.keep.map(i => pendingImages[i]!),
			compacted.keep.map(i => pendingImageLinks[i]),
		);
		return compacted.text.trim();
	}

	#dropSubmittedPending(images: ImageContent[] | undefined): void {
		if (!images?.length) return;
		const composer = this.ctx.composer;
		// Drop the snapshot only while it is still the live prefix: attachments
		// added while the handler was pending stay in place, renumbered from #1.
		if (!images.every((image, index) => composer.pendingImages[index] === image)) return;
		const newerDraft = composer.expandedText();
		composer.pendingImages.splice(0, images.length);
		composer.pendingImageLinks.splice(0, images.length);
		const renumbered = shiftImageMarkers(newerDraft, -images.length);
		if (renumbered !== newerDraft) composer.setCollapsedText(renumbered);
	}

	async #runInputHandlers(
		text: string,
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
	): Promise<{ text: string; images?: ImageContent[]; imageLinks?: (string | undefined)[] } | undefined> {
		const session = this.ctx.session;
		const sessionManager = this.ctx.sessionManager;
		const isCurrent = session.captureSubmissionGuard();
		const result = await session.extensionRunner?.emitInput(text, images, "interactive");
		if (
			this.ctx.session !== session ||
			this.ctx.sessionManager !== sessionManager ||
			!isCurrent() ||
			!isDeferredSubmissionActive()
		)
			return undefined;
		if (result?.handled) return undefined;
		if (result?.text !== undefined) text = result.text.trim();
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
		if (!text && !images?.length) return undefined;
		return { text, images, imageLinks };
	}

	setupEditorSubmitHandler(): void {
		const submit = async (text: string, commandActor?: ControlActor) => {
			const deferred = currentDeferredDraft() !== undefined;
			if (!isDeferredSubmissionActive()) return;
			// A timer owns no real Enter gesture or live-call speech admission.
			const forceChain = !deferred && this.#chainNextSubmit;
			const toRepl = !deferred && this.#replNextSubmit;
			if (!deferred) {
				this.#chainNextSubmit = false;
				this.#replNextSubmit = false;
			}
			if (toRepl && this.ctx.replMode.active && !isReplBypass(text) && text.trim()) {
				await this.#runReplCell(text);
				return;
			}
			const submittedText = text;
			// Text entered after the submitted draft belongs to the next submission.
			const draftText = this.ctx.composer.text();
			const armed = deferred ? undefined : this.#armedBareCommand;
			if (!deferred) this.#armedBareCommand = undefined;
			const armedBareCommand =
				armed && armed.sessionId === this.ctx.sessionManager.getSessionId() ? armed.text : undefined;
			// Notices and deferred input stay literal until their own submission is interpreted.
			const command = parseSlashCommand(text.trimStart());
			const commandName = command?.name;
			const literalInput = commandName === "notice" || commandName === "defer";
			text = literalInput ? text.trimStart() : this.#compactDraftImages(text.trim());
			const hasPendingImages = this.ctx.composer.pendingImages.length > 0;
			if (!literalInput && (!isSettingsInitialized() || cfgEmojiAutocomplete.get(settings)) && text) {
				text = expandEmoticons(text);
			}
			const warnedSlashText = deferred ? undefined : this.#unknownSlashWarned;
			if (!deferred) this.#unknownSlashWarned = undefined;
			// `? <question>` is the `/btw` shortcut: it runs as the slash command it stands for.
			const btwQuestion = literalInput ? undefined : parseBtwShortcutInput(text);
			if (btwQuestion) text = `/btw ${btwQuestion}`;

			// A `/btw` note the composer talks to takes plain drafts as its follow-ups (an empty
			// Enter does nothing); commands and shell drafts run as usual.
			if (
				this.ctx.isBtwFocused &&
				!text.startsWith("/") &&
				!text.startsWith("!") &&
				parseReplEvalInput(text, this.ctx.session.extensionRunner?.getEvalBackendAliases()) === undefined
			) {
				if (text) await this.#submitBtwFollowUp(text);
				return;
			}

			// Focused chat stays with its agent unless main owns an approval draft.
			if (!deferred && this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer) {
				if (this.ctx.liveCallActive && !this.ctx.discardLiveSpeech()) {
					this.#holdForLiveHandoff(text);
					return;
				}
				await this.#submitToFocusedSession(text, "steer", commandActor);
				return;
			}

			// Empty submit while streaming with queued (or live-steered) messages:
			// abort the active turn and let the post-unwind drain deliver the
			// agent-core queue.
			if (!text && !hasPendingImages && this.ctx.session.isStreaming) {
				if (this.ctx.session.hasInterruptibleInput) {
					const aborting = this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
					await aborting;
					this.ctx.updatePendingMessagesDisplay();
				}
				return;
			}

			if (!text && !hasPendingImages) return;

			// Continue shortcuts: "." or "c" resume the agent without a visible user
			// message, interrupting a running turn (see AgentSession.resume). During a
			// /guided-goal interview "c" is a plausible answer (e.g. option C), so it is
			// sent as a normal reply there.
			if (text === "." || (text === "c" && !this.ctx.isGuidedGoalInterviewActive())) {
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

			// Live call: Enter is the operator's own handoff and may address the voice agent
			// instead of, or alongside, the main agent. Harness commands (`/`, `!`, `$`) stay
			// with the harness, but still consume the speech dictated into them; image drafts
			// always reach the main agent.
			let liveRoute: LiveSubmitRoute = "primary";
			if (!deferred && this.ctx.liveCallActive) {
				// `$` is a harness command only when it parses as REPL input; `$HOME` stays prose.
				const harnessCommand =
					/^[/!]/.test(text) ||
					parseReplEvalInput(text, this.ctx.session.extensionRunner?.getEvalBackendAliases()) !== undefined;
				if (harnessCommand) {
					if (!this.ctx.discardLiveSpeech()) liveRoute = "held";
				} else {
					liveRoute = this.ctx.routeLiveSubmit(text, { hasImages: hasPendingImages });
				}
			}
			if (liveRoute === "held") {
				this.#holdForLiveHandoff(text);
				return;
			}
			if (liveRoute === "voice") {
				this.ctx.composer.addToHistory(text);
				this.#clearDraft();
				return;
			}

			const runner = this.ctx.session.extensionRunner;
			let inputImages =
				this.ctx.composer.pendingImages.length > 0 ? [...this.ctx.composer.pendingImages] : undefined;
			let inputImageLinks =
				this.ctx.composer.pendingImageLinks.length > 0 ? [...this.ctx.composer.pendingImageLinks] : undefined;
			let hasInputImages = (inputImages?.length ?? 0) > 0;
			const submittedImages = inputImages;

			// Cancellation must reach the scheduler while an earlier deferred hook is held.
			// Do not replace its barrier: ordinary Enter/follow-up input still waits for that hook.
			if (!cancelsDeferredInput(command)) {
				// Hooks share submission order with the follow-up key. Keep the fork's
				// admission guard across the wait so cancelled or replaced input stays stale.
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
					if (!literalInput && runner?.hasHandlers("input")) {
						const input = await this.#runInputHandlers(text, inputImages, inputImageLinks);
						if (this.ctx.session !== session || !isCurrent() || !isDeferredSubmissionActive()) return;
						if (!input) {
							// Only submitted attachments are dropped; later typing owns its draft.
							this.#dropSubmittedPending(inputImages);
							return;
						}
						({ text, images: inputImages, imageLinks: inputImageLinks } = input);
						hasInputImages = (inputImages?.length ?? 0) > 0;
					}
				} finally {
					hooksDone.resolve();
				}
			}
			const submittedMode = parseSlashCommand(text)?.name;
			const draftDetached = submittedMode !== undefined && DETACHED_DRAFT_COMMANDS.has(submittedMode);
			if (draftDetached) this.#dropSubmittedPending(submittedImages);

			if (!text && !hasInputImages) return;
			// Input hooks have settled what the main agent receives; share that, not the raw draft.

			const queueBody = parseQueueShorthand(text);
			if (queueBody !== undefined) {
				const accepted = await this.#queueForYield(queueBody, {
					typedText: submittedText,
					historyText: !deferred && this.ctx.liveCallActive ? undefined : text,
					images: inputImages,
					imageLinks: inputImageLinks,
					live: !deferred && this.ctx.liveCallActive,
				});
				if (accepted.length > 0 && !deferred && this.ctx.liveCallActive) {
					this.ctx.composer.addToHistory(accepted.join("\n\n"));
				}
				return;
			}

			const bareSlashCommand = this.#resolveBareSlashCommand(text, submittedText, hasInputImages, armedBareCommand);
			if (bareSlashCommand?.confirm) {
				this.#armedBareCommand = { text, sessionId: this.ctx.sessionManager.getSessionId() };
				this.ctx.composer.setText(text);
				this.ctx.showStatus(
					translate("overlays.input_controller.confirm_command", {
						command: `${bareSlashCommand.command}`,
						text: `${text}`,
					}),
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
				this.#unknownSlashWarned = text;
				const newerDraft = Boolean(this.ctx.composer.text());
				this.#showUnknownSlashWarning(unknownSlash, newerDraft ? undefined : "Enter");
				if (newerDraft) {
					// An input hook may have awaited while the operator started a new draft.
					this.ctx.composer.addToHistory(text);
				} else {
					if (!this.ctx.composer.restoreSubmittedDraft()) this.ctx.composer.setCollapsedText(text);
				}
				if (forceChain) this.#chainNextSubmit = true;
				return;
			}
			// Handle built-in slash commands
			if (text) {
				this.#recordSlashCommandUsage(text);
				const input =
					(inputImages?.length ?? 0) > 0 || (inputImageLinks?.length ?? 0) > 0
						? { images: inputImages, imageLinks: inputImageLinks }
						: undefined;
				let slashResult: string | boolean;
				try {
					slashResult = await executeBuiltinSlashCommand(
						text,
						{ ctx: this.ctx, input, draftDetached, typedText: submittedText },
						commandActor,
					);
				} catch (error) {
					if (!isDeferredSubmissionActive()) return;
					// Detached mode commands (plan/vibe/goal/guided-goal) rethrow so
					// this caller — the one that took the draft's images out of the
					// editor before dispatch — restores the submission and reports
					// the error, mirroring `handleFollowUp`'s Ctrl+Enter path.
					if (!draftDetached) throw error;
					restoreDetachedDraft(this.ctx.composer, text, inputImages, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return;
				}
				if (!isDeferredSubmissionActive()) return;
				if (slashResult === true) {
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text);
					return;
				}
				if (typeof slashResult === "string") {
					// Command handled but returned remaining text to use as prompt.
					// Record the original slash command text so Up Arrow recalls
					// "/loop 10 fix bug" rather than just "fix bug".
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text);
					text = slashResult;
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
					this.ctx.composer.setText(deferred ? text : "");
					return;
				}
				if (
					text.startsWith("!") ||
					parseReplEvalInput(text, this.ctx.session.extensionRunner?.getEvalBackendAliases())
				) {
					this.ctx.showStatus(translate("overlays.input_controller.execution_host_only"));
					this.ctx.composer.setText(deferred ? text : "");
					return;
				}
				if (this.ctx.collabGuest.readOnly) {
					// Keep the typed text: the prompt was not consumed.
					this.ctx.showStatus(translate("overlays.input_controller.collab_read_only"));
					if (deferred) this.ctx.composer.setText(text);
					return;
				}
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				this.#clearDraft(text);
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
					restore: () => this.#restoreResetSubmission(submittedText),
				})
			) {
				return;
			}

			// Handle skill commands (/skill:name [args]). Enter ⇒ steer (matches the
			// free-text Enter semantics below); Ctrl+Enter routes through `handleFollowUp`.
			// During compaction, queue immediately so bash/python/loop-mode branches do
			// not consume the skill before the compaction-resume path re-parses it.
			if (text && isKnownSkillCommand(this.ctx, text)) {
				// Capture here too: this branch's own early returns below would
				// otherwise skip the non-skill capture further down.
				if (this.ctx.loopModeEnabled) {
					this.ctx.setLoopPrompt(text);
				}
				if (this.ctx.session.isCompacting) {
					const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
					this.ctx.queueCompactionMessage(text, "steer", images);
					return;
				}
				const handled = await this.#invokeSkillCommand(
					text,
					"steer",
					inputImages,
					inputImageLinks,
					false,
					deferred ? undefined : this.#reserveLiveEntryId(),
				);
				if (!isDeferredSubmissionActive()) return;
				if (handled) {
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
			if (text.startsWith("!")) {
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

			// Handle generic user eval commands for built-ins and registered aliases.
			const evalCommand = parseReplEvalInput(text, runner?.getEvalBackendAliases());
			if (evalCommand) {
				if (this.ctx.session.isEvalLanguageRunning(evalCommand.language)) {
					this.ctx.showWarning(
						translate("overlays.input_controller.kernel_busy", {
							language: `${evalCommand.language}`,
							appKey: `${actionKey("app.interrupt", this.ctx.keybindings)}`,
						}),
					);
					this.ctx.composer.setText(text);
					return;
				}
				this.ctx.composer.addToHistory(text);
				this.#clearDraft();
				await this.ctx.handleEvalCommand(
					evalCommand.language,
					evalCommand.code,
					evalCommand.excludeFromContext,
					evalCommand.reset,
					evalCommand.alias,
				);
				this.ctx.isPythonMode = false;
				this.ctx.updateEditorBorderColor();
				return;
			}

			// Queue input during compaction
			if (this.ctx.session.isCompacting) {
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				const heldMention = this.#mentionDispatch(submittedText);
				this.ctx.queueCompactionMessage(
					text,
					"steer",
					images,
					heldMention && {
						onDispatched: heldMention.onPromptDispatched,
						excludeFileMentions: heldMention.excludeFileMentions,
					},
				);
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
				this.#clearDraft(text);
				try {
					await this.ctx.session.prompt(text, { images: inputImages, ...(commandActor && { commandActor }) });
				} catch (error) {
					// Restore the snapshot only when nothing newer was attached
					// while the command ran; otherwise the newer draft wins.
					if (inputImages && inputImages.length > 0 && this.ctx.composer.pendingImages.length === 0) {
						this.#setPendingImages(
							[...inputImages],
							inputImageLinks ? [...inputImageLinks] : inputImages.map(() => undefined),
						);
					}
					this.ctx.composer.setCollapsedText(text);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}

			// Post-processing chain: only plain prompts reach here. The typed text
			// stays in history so Up recalls what was written, not the rewrite.
			const typedText = text;
			if (forceChain || (isSettingsInitialized() && cfgChainingAuto.get(settings))) {
				this.ctx.composer.chainLocked = true;
				try {
					const outcome = await this.#applyPostProcessingChain(text);
					if (!isDeferredSubmissionActive()) return;
					if (!outcome.send) {
						if (inputImages && inputImages.length > 0) {
							this.#setPendingImages(inputImages, inputImageLinks);
						}
						if (outcome.text === typedText && this.ctx.composer.restoreSubmittedDraft()) {
							// An untouched draft comes back as displayed, large pastes still collapsed.
						} else {
							// A later step failed: Up still recalls what was typed, and a large rewrite
							// shows collapsed.
							this.ctx.composer.addToHistory(typedText);
							if (outcome.text.length > CHAIN_DISPLAY_COLLAPSE_CHARS) {
								this.ctx.composer.setText("");
								this.ctx.composer.insertTextAttachment(outcome.text);
							} else {
								this.ctx.composer.setCollapsedText(outcome.text);
							}
						}
						return;
					}
					text = outcome.text;
				} finally {
					this.ctx.composer.clearSubmittedDraft();
					runWithoutDetachedDraft(() => this.#releaseChainComposer());
				}
			}
			// The submitted-draft snapshot served the live hold and the chain; it holds paste
			// payloads, so release it once the prompt is on its way.
			this.ctx.composer.clearSubmittedDraft();
			// Only the prompt about to reach the main agent, after hooks and the chain.
			const liveEntryId = deferred ? undefined : this.#reserveLiveEntryId();

			// Recipients come from what she typed: a hook, the chain or a prompt-returning command adds none.
			// They are DMed only once the session actually dispatches this prompt (live or queued).
			const mention = this.#mentionDispatch(submittedText);
			// If streaming, use prompt() with steer behavior
			// This handles extension commands (execute immediately), prompt template expansion, and queueing
			if (this.ctx.session.isStreaming) {
				this.ctx.composer.addToHistory(!deferred && this.ctx.liveCallActive ? text : typedText);
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				this.#setPendingImages([]);
				// Record the signature so the queued message's eventual delivery
				// (a user-role `message_start` event) leaves any draft the user has
				// typed since queuing intact. Same protection as #783, applied to
				// the streaming/queue path.
				const live = this.#liveDispatch(liveEntryId);
				try {
					const forwarded = await this.ctx.withLocalSubmission(
						text,
						() =>
							this.ctx.session.prompt(text, {
								streamingBehavior: "steer",
								images,
								...(commandActor && { commandActor }),
								...(mention && {
									onPromptDispatched: mention.onPromptDispatched,
									excludeFileMentions: mention.excludeFileMentions,
								}),
								...live.options,
							}),
						{ imageCount: images?.length ?? 0 },
					);
					live.settle(forwarded);
					// An inline `/loop` body arms the loop only after dispatch
					// confirms it was forwarded: arming before the await would
					// retain a body whose dispatch rejects, resubmitting a failed
					// prompt after every yield. A rejection leaves prior loop
					// state untouched, so the previous body (if any) survives.
					if (submittedMode === "loop" && forwarded) this.ctx.setLoopPrompt(text);
				} catch (error) {
					live.settle(false);
					this.#restoreRejectedPrompt(text, images, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
				this.ctx.updatePendingMessagesDisplay();
				return;
			}
			// Normal message submission
			// While loop mode is on, an idle user-typed prompt becomes the new loop
			// prompt that auto-resubmits after each yield. This arms synchronously,
			// before any await: arming after a turn-length dispatch would race the
			// reschedule timer and strand the waiter. Non-forward outcomes (local
			// consume, rejection) park the loop at their own dispatch sites, so a
			// failed body degrades to idle instead of looping errors.
			if (this.ctx.loopModeEnabled) {
				this.ctx.setLoopPrompt(text);
			}
			// First, move any pending bash components to chat
			this.ctx.flushPendingExecRuns();

			if (this.ctx.onInputCallback) {
				// Include any pending images from clipboard paste
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				this.#setPendingImages([]);

				// Render user message immediately, then let session events catch up.
				// Tag the submission as "steer": this is a normal Enter the controller
				// believed was idle, but a background turn can start in the gap before
				// `submitInteractiveInput` dispatches it. Steering matches the
				// streaming-branch Enter (above) and keeps the message from throwing
				// AgentBusyError on that race.
				const submission = this.ctx.startPendingSubmission(
					{
						text,
						images,
						imageLinks: inputImageLinks,
						streamingBehavior: "steer",
						entryId: liveEntryId,
						...(mention && {
							onPromptDispatched: mention.onPromptDispatched,
							excludeFileMentions: mention.excludeFileMentions,
						}),
					},
					{ clearEditor: false },
				);
				if (commandActor) submission.commandActor = commandActor;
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
				this.#setPendingImages([]);
				const live = this.#liveDispatch(liveEntryId);
				try {
					const forwarded = await this.ctx.withLocalSubmission(
						text,
						() =>
							this.ctx.session.prompt(text, {
								streamingBehavior: "steer",
								images,
								...(commandActor && { commandActor }),
								...(mention && {
									onPromptDispatched: mention.onPromptDispatched,
									excludeFileMentions: mention.excludeFileMentions,
								}),
								...live.options,
							}),
						{
							imageCount: images?.length ?? 0,
						},
					);
					live.settle(forwarded);
					// The idle block above already armed this body synchronously.
					// A locally-consumed dispatch starts no turn: park the armed
					// loop instead of resubmitting a local action on next idle.
					if (!forwarded && this.ctx.loopPrompt === text) this.ctx.pauseLoop();
				} catch (error) {
					live.settle(false);
					this.#restoreRejectedPrompt(text, images, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					// Dispatch rejected after the body was armed: park it so the
					// failed prompt is not resubmitted on next idle.
					if (this.ctx.loopPrompt === text) this.ctx.pauseLoop();
				}
				this.ctx.updatePendingMessagesDisplay();
			}
			this.ctx.composer.addToHistory(!deferred && this.ctx.liveCallActive ? text : typedText);
		};
		// A queued `/compact` waits for Enter input taken before it to reach the session (skill
		// expansion, `/queue`, mode commands), the same as for the follow-up key.
		this.ctx.composer.onSubmit = (text, commandActor?: ControlActor) =>
			this.#trackSubmission(text, value => submit(value, commandActor));
	}

	/** A voice handoff of the draft's speech landed as the operator submitted: put the draft back
	 *  (submit already emptied the composer) for review instead of sending it twice. */
	#holdForLiveHandoff(text: string): void {
		// The draft as displayed, spoken spans included, so the landing handoff can still remove
		// its speech from it.
		if (!this.ctx.composer.restoreSubmittedDraft()) this.ctx.composer.setCollapsedText(text);
		this.ctx.showStatus(translate("overlays.input_controller.voice_handoff_hold"));
	}

	/** Release a live entry id whose message never reached the session; no-op outside a live call. */
	#releaseLiveEntryId(entryId: string | undefined): void {
		if (entryId !== undefined) this.ctx.sessionManager.releaseEntryId(entryId);
	}

	/**
	 * Prompt options carrying a reserved live entry id, plus its settlement: the id is released
	 * unless the session admitted the message and forwarded it. Empty options outside a live call.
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
				if (!admitted || !forwarded) this.#releaseLiveEntryId(entryId);
			},
		};
	}

	/**
	 * During a live call, reserve the session entry id of a message about to reach the main agent
	 * and share it with the voice agent, which speaks that message's answer when the destination is
	 * `both`. Undefined outside a call. Callers release the id if the message is never admitted.
	 */
	#reserveLiveEntryId(): string | undefined {
		if (!this.ctx.liveCallActive) return undefined;
		const entryId = this.ctx.sessionManager.reserveEntryId();
		this.ctx.shareLiveSubmit(entryId);
		return entryId;
	}

	/** Chain keybinding: submit the composer through the active chain once. */
	/**
	 * Run one REPL cell in the selected kernel. The code keeps its indentation;
	 * local execution stays host-only in collab and consumes dictated speech.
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
		if (this.ctx.liveCallActive && !this.ctx.discardLiveSpeech()) {
			this.#holdForLiveHandoff(code);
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
		if (!this.ctx.composer.restoreSubmittedDraft()) this.ctx.composer.setCollapsedText(text);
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
	async #submitBtwFollowUp(text: string): Promise<void> {
		const composer = this.ctx.composer;
		const images = composer.pendingImages.length > 0 ? [...composer.pendingImages] : undefined;
		const imageLinks = composer.pendingImageLinks.length > 0 ? [...composer.pendingImageLinks] : undefined;
		this.#clearDraft();
		if (await this.ctx.submitBtwFollowUp(text, images)) return;
		restoreDetachedDraft(composer, text, images, imageLinks);
	}

	/** Put back a submission the editor reset on Enter, unless a newer draft took its place. */
	#restoreResetSubmission(submittedText: string): void {
		if (!this.ctx.composer.text()) this.ctx.composer.setText(submittedText);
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

	/** Submit to the focused agent, except for explicitly confirmed host-owned commands. */
	async #submitToFocusedSession(
		text: string,
		streamingBehavior: "steer" | "followUp",
		commandActor?: ControlActor,
	): Promise<void> {
		const target = this.ctx.viewSession;
		const focusedId = this.ctx.focusedAgentId;
		const main = this.ctx.session;
		let promptTarget = target;
		let commandPrompt = false;
		let draftDetached = false;
		const draftText = this.ctx.composer.text();
		const images = this.ctx.composer.pendingImages.length > 0 ? [...this.ctx.composer.pendingImages] : undefined;
		const imageLinks =
			images && this.ctx.composer.pendingImageLinks.length > 0
				? [...this.ctx.composer.pendingImageLinks]
				: undefined;
		if (!text && !images) {
			if (target.isStreaming && target.hasInterruptibleInput) {
				const aborting = target.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
				await aborting;
				this.ctx.updatePendingMessagesDisplay();
			}
			return;
		}
		if (text?.startsWith("/")) {
			const parsed = parseSlashCommand(text);
			if (parsed?.name === "fast") {
				try {
					const message = await runSubagentFastCommand(target, parsed.args);
					this.#recordSlashCommandUsage(text);
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text);
					const editor = this.ctx.composer;
					if (
						editor.text() === draftText &&
						editor.pendingImages.length === (images?.length ?? 0) &&
						(!images || images.every((image, index) => editor.pendingImages[index] === image))
					) {
						this.#clearDraft();
					} else {
						if (editor.text() === draftText) editor.setText("");
						this.#dropSubmittedPending(images);
					}
					this.ctx.statusLine.refresh();
					this.ctx.updateEditorBorderColor();
					this.ctx.showStatus(message);
				} catch (error) {
					if (this.ctx.viewSession === target && this.ctx.session === main && !this.ctx.composer.pendingImages.length) {
						this.#restoreFocusedCommandDraft(text);
					}
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}
			const builtin = parsed && resolveTuiBuiltinName(parsed.name);
			if (parsed && builtin && (builtin.allowArgs || !parsed.args)) {
				const route = focusedCommandRoute(builtin.name, parsed.args);
				if (route.effect) {
					const confirmed = await this.#confirmFocusedCommand(
						parsed.name,
						route.effect,
						route.target === "main" ? this.ctx.sessionManager.getSessionName() || "Main" : undefined,
					);
					if (
						this.ctx.focusedAgentId !== focusedId ||
						this.ctx.viewSession !== target ||
						this.ctx.session !== main
					)
						return;
					if (!confirmed) {
						this.#restoreFocusedCommandDraft(text);
						return;
					}
				}
				try {
					const input = images ? { images, imageLinks } : undefined;
					draftDetached = route.target === "home";
					if (draftDetached) this.#detachSideSubmission(draftText, images);
					const result = await executeBuiltinSlashCommand(
						text,
						{
							ctx: this.ctx,
							input,
							draftDetached,
							typedText: text,
							focusedSession: route.target === "view" ? target : undefined,
						},
						commandActor,
						route.target === "home" ? target : undefined,
					);
					this.#recordSlashCommandUsage(text);
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text);
					if (typeof result !== "string") return;
					text = result;
					commandPrompt = true;
					if (route.target === "main") promptTarget = main;
				} catch (error) {
					if (draftDetached && this.ctx.viewSession === target) {
						restoreDetachedDraft(this.ctx.composer, text, images, imageLinks);
					}
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return;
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
				restore: () => this.#restoreResetSubmission(text),
			}))
		) {
			return;
		}
		if (
			!commandPrompt &&
			(text.startsWith("!") || parseReplEvalInput(text, this.ctx.session.extensionRunner?.getEvalBackendAliases()))
		) {
			this.ctx.showStatus(
				translate("overlays.input_controller.focused_local_execution", { value: formatDoubleTap("left") }),
			);
			this.#restoreFocusedCommandDraft(text);
			return;
		}
		const slash = !commandPrompt && parseSlashCommand(text);
		if (slash) {
			if (this.ctx.collabGuest) {
				this.ctx.showStatus(translate("overlays.input_controller.command_host_only", { value: `/${slash.name}` }));
				return;
			}
			const confirmed = await this.#confirmFocusedCommand(slash.name, "unknown");
			if (this.ctx.focusedAgentId !== focusedId || this.ctx.viewSession !== target || this.ctx.session !== main)
				return;
			if (!confirmed) {
				this.#restoreFocusedCommandDraft(text);
				return;
			}
		}
		const isContinueShortcut = streamingBehavior === "steer" && !images && (text === "." || text === "c");
		if (!draftDetached) {
			this.ctx.composer.addToHistory(text);
			this.#detachSideSubmission(draftText, images);
		}
		try {
			// Continue shortcuts do not request queueing: keep rejecting them while
			// busy instead of scheduling another continuation behind the active turn.
			if (isContinueShortcut && !commandPrompt) {
				await promptTarget.resume();
			} else if (slash) {
				// Let the home session resolve extensions and prompt templates, without
				// optimistically painting a user message for a locally consumed command.
				await target.prompt(text, { streamingBehavior, images, ...(commandActor && { commandActor }) });
			} else {
				// The focused agent receives the prompt itself; anyone else it mentions gets a DM,
				// but only once the target session actually dispatches the prompt.
				const mention = commandPrompt ? undefined : this.#mentionDispatch(text, focusedId);
				await this.ctx.withLocalSubmission(
					text,
					() =>
						promptTarget.prompt(text, {
							streamingBehavior,
							images,
							...(commandActor && { commandActor }),
							...(mention && {
								onPromptDispatched: mention.onPromptDispatched,
								excludeFileMentions: mention.excludeFileMentions,
							}),
						}),
					{ imageCount: images?.length ?? 0 },
				);
			}
		} catch (error) {
			if (this.ctx.viewSession === target) {
				if (draftDetached) restoreDetachedDraft(this.ctx.composer, text, images, imageLinks);
				else this.#restoreRejectedPrompt(text, images, imageLinks);
			}
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
		this.ctx.updatePendingMessagesDisplay();
	}

	#restoreFocusedCommandDraft(text: string): void {
		const editor = this.ctx.composer;
		if (!editor.text() && !editor.restoreSubmittedDraft()) editor.setCollapsedText(text);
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

	handleCtrlC(): void {
		if (this.ctx.isTeardownCommitted || this.ctx.teardownFailed) return;
		if (this.ctx.cancelAsk()) return;
		if (this.ctx.mcpTestEscapeHandlers.size > 0) {
			const handlers = [...this.ctx.mcpTestEscapeHandlers];
			this.ctx.mcpTestEscapeHandlers.clear();
			for (const handler of handlers) handler();
			return;
		}
		if (this.ctx.handleBtwCancel()) return;
		if (this.ctx.hasActiveOmfg() && this.ctx.handleOmfgCancel()) return;
		if (this.ctx.handleCleanseCancel()) return;

		if (!this.ctx.focusedAgentId) {
			const viewSession = this.ctx.viewSession;
			let aborted = false;
			if (viewSession.isCompacting || this.ctx.session.isBackgroundCompacting) {
				safeAbort("compaction", () => viewSession.abortCompaction());
				aborted = true;
			}
			if (viewSession.isRetrying) {
				safeAbort("retry", () => viewSession.abortRetry());
				aborted = true;
			}
			if (aborted) return;
		}
		if (vocalizer.isSpeaking()) {
			vocalizer.clear();
			return;
		}
		if (this.ctx.loopModeEnabled) {
			if (this.ctx.session.isStreaming) this.#abortStreamingTurn();
			this.ctx.pauseLoop();
			this.ctx.cancelPendingSubmission();
			this.#restoreYieldCompactionOnStop();
			return;
		}
		if (this.ctx.focusedAgentId) return;
		if (this.ctx.collabGuest) {
			if (this.ctx.collabGuest.state?.isStreaming || this.ctx.working === "turn") this.ctx.collabGuest.sendAbort();
			return;
		}
		if (this.ctx.working === "turn" && this.ctx.cancelPendingSubmission()) {
			this.#restoreYieldCompactionOnStop();
			return;
		}
		const awaitingAsyncWork = this.ctx.eventController.isAwaitingAsyncWork();
		if (this.ctx.working === "turn" && !awaitingAsyncWork) {
			this.restoreQueuedMessagesToEditor({ abort: true });
		} else if (this.ctx.session.isBashRunning) {
			this.ctx.session.abortBash();
		} else if (this.ctx.session.isEvalRunning) {
			this.ctx.session.abortEval();
		} else if (awaitingAsyncWork) {
			void this.ctx.eventController.stopAwaitingAsyncWork();
		} else if (this.ctx.session.isStreaming) {
			this.#abortStreamingTurn();
		}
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
			if (event.type === "key" && event.key.kind === "press" && this.ctx.keybindings.matches(event.key, "app.agent.menu")) {
				this.#forceShutdown();
			}
		});
	}

	handleCtrlD(): void {
		if (this.ctx.isTeardownCommitted) {
			this.#forceShutdown();
			return;
		}
		this.ctx.showAgentMenu(
			() => {
				this.#flushBeforeClose();
				void this.ctx.shutdown();
			},
			() => void this.ctx.restart(),
			() => this.#forceShutdown(),
		);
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
		this.ctx.showStatus(translate("overlays.input_controller.queued_message_restored"));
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
			!isKnownSkillCommand(this.ctx, popped.text)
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
			return { text: last.text, images: last.images, queue: last.mode === "steer" ? "steering" : "followUp" };
		}
		if (yieldCompaction) {
			this.ctx.yieldCompaction = undefined;
			return { text: yieldCompaction.text, queue: "followUp" };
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
		preserveDraft = false,
		entryId?: string,
	): Promise<boolean> {
		if (!isKnownSkillCommand(this.ctx, text)) {
			this.#releaseLiveEntryId(entryId);
			return false;
		}
		const draftImages = images && images.length > 0 ? [...images] : undefined;
		const draftImageLinks = draftImages && imageLinks && imageLinks.length > 0 ? [...imageLinks] : undefined;
		const restoreDraft = () => {
			if (preserveDraft) {
				restoreDetachedDraft(this.ctx.composer, text, draftImages, draftImageLinks);
			} else {
				this.ctx.composer.setText(text);
				if (draftImages && draftImages.length > 0) {
					this.#setPendingImages(
						[...draftImages],
						draftImageLinks ? [...draftImageLinks] : draftImages.map(() => undefined),
					);
				}
				// Images first: collapsing reads `pendingImages.length` to decide which markers become chips.
				this.ctx.composer.setCollapsedText(text);
			}
		};

		if (preserveDraft) this.ctx.composer.addToHistory(text);
		else this.#clearDraft(text);
		const live = this.#liveDispatch(entryId);
		try {
			const dispatched = await invokeSkillCommandFromText(this.ctx, text, streamingBehavior, {
				images: draftImages,
				imageLinks: draftImageLinks,
				optimistic: true,
				propagateErrors: true,
				...live.options,
			});
			live.settle(true);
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
		const didRetry = await this.ctx.viewSession.retry();
		// Composer text is an unsent draft, not the request retry() resends.
		if (!didRetry) {
			this.ctx.showStatus(translate("overlays.input_controller.nothing_to_retry"));
		}
	}

	/**
	 * Queue `/queue` input behind an active turn, or start it immediately when idle.
	 * `detached` is a submission whose draft already left the editor: its
	 * attachments are queued and its text is restored if queueing fails. Without
	 * it, the live editor draft is the submission.
	 */
	async handleQueueCommand(
		text: string,
		detached?: Pick<SubmittedUserInput, "text" | "images" | "imageLinks">,
		typedText?: string,
	): Promise<void> {
		const source = detached ?? {
			images: this.ctx.composer.pendingImages,
			imageLinks: this.ctx.composer.pendingImageLinks,
		};
		const images = source.images?.length ? [...source.images] : undefined;
		const imageLinks = images && source.imageLinks?.length ? [...source.imageLinks] : undefined;
		await this.#queueForYield(text, {
			typedText,
			images,
			imageLinks,
			detachedText: detached?.text,
			focused: !detached && Boolean(this.ctx.focusedAgentId) && !this.ctx.approvalOwnsComposer,
		});
	}

	/** Queue body of a typed draft: shorthand body, a typed /queue's args, or the draft itself. */
	#typedQueueBody(typedText: string): string {
		const slash = parseSlashCommand(typedText);
		return parseQueueShorthand(typedText) ?? (slash?.name === "queue" ? slash.args : typedText);
	}

	async #queueForYield(
		text: string,
		options: {
			historyText?: string;
			/** The draft as typed, before input hooks: mention intent comes from it, per split item. */
			typedText?: string;
			images?: ImageContent[];
			focused?: boolean;
			imageLinks?: (string | undefined)[];
			/** The submitted draft already left the editor; anything there now is newer. Restored on failure. */
			detachedText?: string;
			/** Live call: reserve and share each message's entry id so the voice agent speaks the answers. */
			live?: boolean;
		},
	): Promise<readonly string[]> {
		// Queue shorthand reaches this helper before the normal guest input gate.
		// Like /queue, it must not submit to the guest's local session.
		if (this.ctx.collabGuest) {
			this.ctx.showStatus(translate("overlays.input_controller.queue_host_only"));
			this.ctx.composer.setText(options.detachedText ?? options.historyText ?? text);
			return [];
		}
		const { focused } = options;
		const main = this.ctx.session;
		const target = focused ? this.ctx.viewSession : main;

		const splitMessages = splitQueuedMessages(text);
		if (splitMessages.length === 0 && !options.images?.length) {
			if (options.detachedText === undefined) this.#clearDraft();
			this.ctx.showWarning(translate("overlays.input_controller.queue_usage"));
			return [];
		}

		const messages = splitMessages.length > 0 ? splitMessages : [""];
		const typedBody = options.typedText !== undefined ? this.#typedQueueBody(options.typedText) : undefined;
		const typedItems = typedBody !== undefined ? splitQueuedMessages(typedBody) : undefined;
		// No trusted typed draft, no mention: rewritten or programmatic queue text never authorizes a DM.
		const mentions = messages.map((_m, i) =>
			typedItems
				? this.#mentionDispatch(typedItems[i] ?? "", focused ? this.ctx.focusedAgentId : undefined)
				: undefined,
		);
		const originalDraft = this.ctx.composer.text();
		const images = options.images?.length ? [...options.images] : undefined;
		const imageLinks = options.imageLinks
			? [...options.imageLinks]
			: images
				? images.map(() => undefined)
				: undefined;
		if (options.detachedText === undefined) this.#clearDraft(options.historyText);

		if (!focused) this.releaseStaleYieldCompaction();
		if (!focused && (this.ctx.session.isCompacting || this.ctx.yieldCompaction)) {
			for (let index = 0; index < messages.length; index++) {
				const held = mentions[index];
				this.ctx.compactionQueuedMessages.push({
					text: messages[index] ?? "",
					literalPayload: true,
					mode: "followUp",
					images: index === 0 ? images : undefined,
					...(held && { onDispatched: held.onPromptDispatched, excludeFileMentions: held.excludeFileMentions }),
				});
			}
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showStatus(
				messages.length === 1
					? translate("overlays.input_controller.queued_after_compaction")
					: translate("overlays.input_controller.queued_after_compaction_count", { length: `${messages.length}` }),
			);
			return messages;
		}

		const queue = focused && !target.isStreaming ? this.ctx.viewSession.getQueuedMessages() : undefined;
		const startImmediately =
			!target.isStreaming &&
			(queue
				? queue.steering.length + queue.followUp.length + queue.liveSteered === 0
				: main.queuedMessageCount === 0);
		// Compaction-queued messages carry no reserved id: they reach the session only after the flush.
		const entryIds = options.live && !focused ? messages.map(() => this.#reserveLiveEntryId()) : [];
		const releaseFrom = (index: number) => {
			for (const id of entryIds.slice(index)) this.#releaseLiveEntryId(id);
		};
		let queuedCount = 0;
		try {
			if (startImmediately) {
				// The session queues the rest when it admits the first, so nothing can run ahead of it,
				// and hands the whole list back if the first never reaches the agent.
				const [first = "", ...rest] = messages;
				const followUps = rest.length > 0 ? rest : undefined;
				const restDispatch = mentions
					.slice(1)
					.map(m => m && { onPromptDispatched: m.onPromptDispatched, excludeFileMentions: m.excludeFileMentions });
				const followUpDispatch = followUps && restDispatch.some(Boolean) ? restDispatch : undefined;
				const [firstEntryId, ...restEntryIds] = entryIds;
				const followUpEntryIds = followUps && restEntryIds.length > 0 ? (restEntryIds as string[]) : undefined;
				const disposeRest = rest.map(message => this.ctx.recordLocalSubmission(message));
				if (!focused && this.ctx.onInputCallback) {
					this.ctx.onInputCallback(
						this.ctx.startPendingSubmission({
							text: first,
							images,
							imageLinks,
							streamingBehavior: "followUp",
							followUps,
							...(mentions[0] && {
								onPromptDispatched: mentions[0].onPromptDispatched,
								excludeFileMentions: mentions[0].excludeFileMentions,
							}),
							...(followUpDispatch && { followUpDispatch }),
							...(firstEntryId !== undefined && { entryId: firstEntryId, followUpEntryIds }),
						}),
					);
				} else {
					let admitted = false;
					try {
						const forwarded = await this.ctx.withLocalSubmission(
							first,
							() =>
								target.prompt(first, {
									images,
									streamingBehavior: "followUp",
									followUps,
									throwOnDrop: true,
									...(mentions[0] && {
										onPromptDispatched: mentions[0].onPromptDispatched,
										excludeFileMentions: mentions[0].excludeFileMentions,
									}),
									...(followUpDispatch && { followUpDispatch }),
									...(firstEntryId !== undefined && {
										entryId: firstEntryId,
										followUpEntryIds,
										onPromptAdmitted: () => {
											admitted = true;
										},
									}),
								}),
							{ imageCount: images?.length ?? 0 },
						);
						// A local command consumed the first item: it writes no entry. The session owns
						// the follow-ups' ids from here (queued, or released on hand-back).
						if (!forwarded) this.#releaseLiveEntryId(firstEntryId);
						else if (!admitted) releaseFrom(0);
					} catch (error) {
						this.#releaseLiveEntryId(firstEntryId);
						if (!admitted) releaseFrom(1);
						for (const dispose of disposeRest) dispose();
						if (!followUps && !(error instanceof PromptDroppedError)) throw error;
						// Session owns dropped-prompt/list handback; do not restore it again in the outer catch.
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return [];
					}
				}
				queuedCount = messages.length;
			}
			while (queuedCount < messages.length) {
				const message = messages[queuedCount] ?? "";
				const queuedImages = queuedCount === 0 ? images : undefined;
				const entryId = entryIds[queuedCount];
				let queued = false;
				await this.ctx.withLocalSubmission(
					message,
					async () => {
						if (focused) {
							const mention = mentions[queuedCount];
							await target.prompt(message, {
								images: queuedImages,
								streamingBehavior: "followUp",
								runCommands: false,
								...(mention && {
									onPromptDispatched: mention.onPromptDispatched,
									excludeFileMentions: mention.excludeFileMentions,
								}),
							});
						} else if (entryId !== undefined) {
							const mention = mentions[queuedCount];
							await main.followUp(message, queuedImages, {
								entryId,
								onPromptQueued: () => {
									queued = true;
								},
								...(mention && {
									onPromptDispatched: mention.onPromptDispatched,
									excludeFileMentions: mention.excludeFileMentions,
								}),
							});
						} else {
							const mention = mentions[queuedCount];
							if (mention) {
								await main.followUp(message, queuedImages, {
									onPromptDispatched: mention.onPromptDispatched,
									excludeFileMentions: mention.excludeFileMentions,
								});
							} else {
								await main.followUp(message, queuedImages);
							}
						}
					},
					{ imageCount: queuedImages?.length ?? 0 },
				);
				if (!queued) this.#releaseLiveEntryId(entryId);
				queuedCount++;
			}
		} catch (error) {
			releaseFrom(queuedCount);
			if (queuedCount === 0) {
				if (options.detachedText !== undefined) {
					restoreDetachedDraft(this.ctx.composer, options.detachedText, images, imageLinks);
				} else {
					this.ctx.composer.setText(originalDraft);
					if (images) {
						this.#setPendingImages(images, imageLinks ?? images.map(() => undefined));
					}
				}
			} else {
				const restored = formatQueueShorthand(messages.slice(queuedCount));
				if (options.detachedText !== undefined) restoreDetachedDraft(this.ctx.composer, restored);
				else this.ctx.composer.setText(restored);
			}
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}

		this.ctx.updatePendingMessagesDisplay();
		if (queuedCount === messages.length) {
			this.ctx.showStatus(
				startImmediately
					? queuedCount === 1
						? translate("overlays.input_controller.sent_queued")
						: translate("overlays.input_controller.sent_first_queued_rest", { value: `${queuedCount - 1}` })
					: queuedCount === 1
						? translate("overlays.input_controller.queued_agent_yield")
						: translate("overlays.input_controller.queued_agent_yield_count", { queuedCount: `${queuedCount}` }),
			);
		}
		return messages.slice(0, queuedCount);
	}

	/** Send editor text as a follow-up message (queued behind current stream). */
	async handleFollowUp(): Promise<void> {
		const draft = this.ctx.composer.expandedText();
		const command = parseSlashCommand(draft.trimStart());
		if (command?.name === "notice" || cancelsDeferredInput(command)) {
			// Notices and cancellation are operator commands, independent of the prose follow-up chord.
			await this.ctx.composer.onSubmit?.(draft);
			return;
		}
		let text = this.#compactDraftImages(draft.trim());
		let images = this.ctx.composer.pendingImages.length > 0 ? [...this.ctx.composer.pendingImages] : undefined;
		let imageLinks =
			images && this.ctx.composer.pendingImageLinks.length > 0
				? [...this.ctx.composer.pendingImageLinks]
				: undefined;
		if (!text && !images) return;
		// Sending the composer is the operator's handoff on this path too. The draft is still in
		// the composer here, so holding only needs the status.
		if (this.ctx.liveCallActive && !this.ctx.discardLiveSpeech()) {
			this.ctx.showStatus(translate("overlays.input_controller.voice_handoff_hold"));
			return;
		}

		// Focused Enter and Ctrl+Enter share command dispatch and confirmation.
		if (this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer) {
			await this.#submitToFocusedSession(text, "followUp");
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
						const input = await this.#runInputHandlers(text, images, imageLinks);
						if (this.ctx.session !== session || !isCurrent() || !isDeferredSubmissionActive()) return;
						if (!input) return;
						({ text, images, imageLinks } = input);
					} catch (error) {
						if (this.ctx.session !== session || !isCurrent() || !isDeferredSubmissionActive()) return;
						restoreDetachedDraft(this.ctx.composer, text, images, imageLinks);
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return;
					}
				}
			} finally {
				hooksDone.resolve();
			}
			// The final command token is known only after deferred extensions and input hooks.
			if (!this.ctx.collabGuest && text !== warnedSlashText) {
				const unknown = findUnknownSlashCommand(text, this.ctx.slashCommandNames, { tagsOnly: true });
				if (unknown && !this.ctx.isKnownSlashCommand(text) && !isKnownSkillCommand(this.ctx, text)) {
					this.#unknownSlashWarned = text;
					restoreDetachedDraft(this.ctx.composer, submitted.text, submitted.images, submitted.imageLinks);
					this.#showUnknownSlashWarning(
						unknown,
						actionKeys("app.message.followUp", this.ctx.keybindings) || "Ctrl+Enter",
					);
					return;
				}
			}
			await this.#dispatchFollowUp(text, images, imageLinks, origin, admitted, draft);
		} finally {
			admitted();
		}
	}

	/** Dispatch a follow-up-key submission that passed its input hooks. `admitted` fires once the session holds it. */
	async #dispatchFollowUp(
		text: string,
		images: ImageContent[] | undefined,
		imageLinks: (string | undefined)[] | undefined,
		origin: ConversationPosition,
		admitted: () => void,
		/** The draft as typed: only its mentions are DMed, never ones a hook or command added. */
		typed: string,
	): Promise<void> {
		// Ctrl+Enter detached the draft before the first await, so a side command
		// has no editor state left to release; a render failure hands it back.
		const restoreSideDraft = { restore: () => restoreDetachedDraft(this.ctx.composer, text, images, imageLinks) };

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
		if (this.ctx.session.isCompacting || this.ctx.yieldCompaction) {
			if (
				text &&
				!this.#matchesBuiltinSlashCommand(text) &&
				(await this.#runSideFileCommand(text, restoreSideDraft))
			) {
				return;
			}
			const postSlash = parseSlashCommand(text);
			if (postSlash?.name === "queue") {
				const deliveryItems = splitQueuedMessages(postSlash.args);
				if (deliveryItems.length > 0) {
					const typedItems = splitQueuedMessages(this.#typedQueueBody(typed));
					deliveryItems.forEach((item, index) => {
						const m = this.#mentionDispatch(typedItems[index] ?? "");
						this.ctx.compactionQueuedMessages.push({
							text: item,
							literalPayload: true,
							mode: "followUp",
							images: index === 0 ? images : undefined,
							...(m && { onDispatched: m.onPromptDispatched, excludeFileMentions: m.excludeFileMentions }),
						});
					});
					this.ctx.composer.addToHistory(text);
					this.ctx.updatePendingMessagesDisplay();
					this.ctx.showStatus(
						deliveryItems.length === 1
							? translate("overlays.input_controller.queued_after_compaction")
							: translate("overlays.input_controller.queued_after_compaction_count", {
									length: `${deliveryItems.length}`,
								}),
					);
					return;
				}
			}
			const heldMention = this.#mentionDispatch(this.#typedQueueBody(typed));
			this.ctx.queueCompactionMessage(text, "followUp", images, {
				preserveDraft: true,
				...(heldMention && {
					onDispatched: heldMention.onPromptDispatched,
					excludeFileMentions: heldMention.excludeFileMentions,
				}),
			});
			return;
		}

		if (text) {
			try {
				const input =
					(images?.length ?? 0) > 0 || (imageLinks?.length ?? 0) > 0 ? { images, imageLinks } : undefined;
				const slashResult = await executeBuiltinSlashCommand(text, {
					ctx: this.ctx,
					input,
					draftDetached: true,
					typedText: typed,
					followUp: origin,
				});
				if (slashResult === true) {
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text);
					return;
				}
				if (typeof slashResult === "string") {
					// Command handled but returned remaining text to use as prompt.
					// Record the original slash command text so Up Arrow recalls it.
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text);
					text = slashResult;
				}
			} catch (error) {
				restoreDetachedDraft(this.ctx.composer, text, images, imageLinks);
				this.ctx.showError(error instanceof Error ? error.message : String(error));
				return;
			}
		}

		if (text && (await this.#runSideFileCommand(text, restoreSideDraft))) return;

		// Skill commands invoke through the custom-message path regardless of
		// which keybinding submitted them. Enter routes them as `steer`;
		// Ctrl+Enter (this handler) routes them as `followUp`.
		if (text && (await this.#invokeSkillCommand(text, "followUp", images, imageLinks, true))) {
			return;
		}

		// Hand the message back on dispatch failure (model/API-key validation,
		// queue rejection): restore both text AND pending images so an image-only
		// or text+image draft can be retried, mirroring the main submit error path.
		const restoreOnError = (error: unknown) => {
			restoreDetachedDraft(this.ctx.composer, text, images, imageLinks);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		};

		const mention = this.#mentionDispatch(typed);
		if (this.ctx.session.isStreaming) {
			this.ctx.composer.addToHistory(text);
			try {
				await this.ctx.withLocalSubmission(
					text,
					() => {
						const pending = this.ctx.session.prompt(text, {
							streamingBehavior: "followUp",
							images,
							...(mention && {
								onPromptDispatched: mention.onPromptDispatched,
								excludeFileMentions: mention.excludeFileMentions,
							}),
						});
						admitted();
						return pending;
					},
					{ imageCount: images?.length ?? 0 },
				);
			} catch (error) {
				restoreOnError(error);
			}
			this.ctx.updatePendingMessagesDisplay();
			return;
		}

		// Not streaming — just submit normally
		this.ctx.composer.addToHistory(text);
		try {
			await this.ctx.withLocalSubmission(
				text,
				() => {
					const pending = this.ctx.session.prompt(text, {
						images,
						...(mention && {
							onPromptDispatched: mention.onPromptDispatched,
							excludeFileMentions: mention.excludeFileMentions,
						}),
					});
					admitted();
					return pending;
				},
				{ imageCount: images?.length ?? 0 },
			);
		} catch (error) {
			restoreOnError(error);
		}
	}

	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		this.ctx.locallySubmittedUserSignatures.clear();
		// On Esc (abort) the abort below records queued extension/agent messages in the
		// transcript without a turn, so the post-abort drain can't auto-resume on them;
		// plain Alt+Up dequeue leaves them queued for the continuing stream.
		const { steering, followUp } = this.ctx.session.clearQueue({ forInterrupt: options?.abort });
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
			...compactionQueued.filter(e => e.mode === "steer").map(e => ({ text: e.text, images: e.images })),
			...followUp,
			...(yieldCompaction ? [{ text: yieldCompaction.text }] : []),
			...compactionQueued.filter(e => e.mode === "followUp").map(e => ({ text: e.text, images: e.images })),
		];
		const restored = this.#restoreEntriesToEditor(allQueued, { currentText: options?.currentText });
		if (options?.abort) {
			void this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
		}
		return restored;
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
		this.#restoreEntriesToEditor([
			...(request ? [{ text: request.text }] : []),
			...held.map(e => ({ text: e.text, images: e.images })),
		]);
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
	async #trackSubmission(text: string, dispatch: (text: string) => Promise<void>): Promise<void> {
		const done = Promise.withResolvers<void>();
		this.#submissionDispatches.add(done.promise);
		try {
			await dispatch(text);
		} catch (error) {
			// Enter has already cleared the field. Keep the session usable, without erasing newer typing.
			logger.error("Interactive submission failed", { err: error });
			this.#restoreResetSubmission(text);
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
		options?: { currentText?: string; queued?: boolean },
	): number {
		if (entries.length === 0) {
			this.ctx.updatePendingMessagesDisplay();
			return 0;
		}
		// Image markers are positional: `[Image #N]` ↔ `pendingImages[N-1]`
		// (legacy drafts may still carry a trailing `attachment://N`). Each queued
		// message numbered its references against its own local image list
		// (1..K). Because we prepend the queued text but append the queued images
		// to `pendingImages`, any existing draft images (M of them) — plus images
		// already pulled in by earlier queued messages — shift the slot index that
		// every reference must point to. Bumping each message's marker and URI
		// indices by the running offset keeps the merged text aligned with the merged
		// `pendingImages` order; draft markers stay valid because draft images
		// keep their original positions.
		const queuedImages = entries.flatMap(e => e.images ?? []);
		let queuedText: string;
		if (queuedImages.length > 0) {
			const parts: string[] = [];
			let imageOffset = this.ctx.composer.pendingImages.length;
			for (const entry of entries) {
				parts.push(shiftImageMarkers(entry.text, imageOffset));
				if (entry.images && entry.images.length > 0) imageOffset += entry.images.length;
			}
			queuedText = parts.join("\n\n");
		} else {
			queuedText = entries.map(e => e.text).join("\n\n");
		}
		const current = options?.currentText ?? this.ctx.composer.text();
		const queuedDraft = options?.queued ? (current.trim() ? parseQueueShorthand(current) : "") : undefined;
		const combinedText =
			queuedDraft === undefined
				? [queuedText, current].filter(t => t.trim()).join("\n\n")
				: formatQueueShorthand([queuedText, ...splitQueuedMessages(queuedDraft)]);
		// Hand queued images back to the pending-image buffer first (links are
		// re-materialized lazily), then set the text: setCollapsedText folds the
		// renumbered `[Image #N, WxH]` references back into chip tokens, and the
		// collapse only recognizes indices within the merged pendingImages range.
		if (queuedImages.length > 0) {
			this.ctx.composer.pendingImages.push(...queuedImages);
			this.ctx.composer.pendingImageLinks.push(...queuedImages.map(() => undefined));
		}
		this.ctx.composer.setCollapsedText(combinedText);
		this.ctx.updatePendingMessagesDisplay();
		return entries.length;
	}

	async #insertPendingImage(imageData: ImageContent, source?: ImageAttachmentSource): Promise<void> {
		// A paste still normalizing when a chain took the composer would attach an image the
		// chain's submission never sends and its dispatch then clears.
		if (this.#chainLock) {
			this.ctx.showStatus(translate("overlays.input_controller.composer_chain_locked"));
			return;
		}
		const image: ImageContent = source
			? tagImageAttachmentSource(imageData, source.path, source.kind)
			: { type: "image", data: imageData.data, mimeType: imageData.mimeType };
		// The source URL stays on the image for the model; the chip opens the file itself,
		// or a stable blob copy of the original bytes behind an internal URL (else the payload).
		const [imageLink] = await materializeImageChipLinks([image], this.ctx.sessionManager);
		const dims = await this.#imageDimensions(imageData);
		const imageNum = this.ctx.composer.pendingImages.length + 1;
		const kind = source?.kind ?? "image";
		// The buffer holds the compact chip token; the atom table expands it to the bracketed
		// marker (the wire/transcript format) on submit.
		this.ctx.composer.insertAtom(chipLabel(kind, imageNum), formatVisionMarker(kind, imageNum, dims), {
			kind,
			image,
			link: imageLink,
		});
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

	async #normalizePastedImage(image: ImageContent, unsupportedMessage: string): Promise<ImageContent | null> {
		let imageData = await ensureSupportedImageInput(image);
		if (!imageData) {
			this.ctx.showStatus(unsupportedMessage);
			return null;
		}
		if (cfgImagesAutoResize.get(settings)) {
			try {
				const resized = await resizeImage({ type: "image", data: imageData.data, mimeType: imageData.mimeType });
				imageData = { type: "image", data: resized.data, mimeType: resized.mimeType };
			} catch {
				// Keep the normalized image when resize fails.
			}
		}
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
	): Promise<{
		image: ImageContent;
		source: ImageAttachmentSource | undefined;
	} | null> {
		const normalized = await this.#normalizePastedImage(image, unsupportedMessage);
		if (!normalized) return null;
		const path = sourcePath ?? (await this.#persistPastedImage(image));
		return {
			image: normalized,
			source: path ? { path, kind: "image" } : undefined,
		};
	}

	async #normalizeAndInsertPastedImage(
		image: ImageContent,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean> {
		const prepared = await this.#preparePastedImage(image, unsupportedMessage, sourcePath);
		if (!prepared) return false;
		await this.#insertPendingImage(prepared.image, prepared.source);
		return true;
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
	 * image pipeline. A missing ffmpeg (or probe failure) degrades to a text
	 * paste with an actionable status; ENOENT propagates to the caller's
	 * clipboard-fallback handling.
	 */
	async #insertPendingVideoPreview(pastedPath: string): Promise<void> {
		try {
			const absolutePath = resolveReadPath(pastedPath, this.ctx.sessionManager.getCwd());
			const meta = await probeVideo(absolutePath);
			const sheet = await buildVideoContactSheetPng(absolutePath, meta);
			const preview = await this.#normalizePastedImage(
				{ type: "image", data: sheet.png.data, mimeType: sheet.png.mimeType },
				translate("overlays.input_controller.unsupported_video_preview"),
			);
			if (preview) await this.#insertPendingImage(preview, { path: absolutePath, kind: "video" });
		} catch (error) {
			if (error instanceof VideoError) {
				this.ctx.composer.insertText(pastedPath);
				this.ctx.showStatus(error.message);
				return;
			}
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
	 * in order through the focused image destination, each image attached where it stood.
	 */
	async #pasteHtml(html: string): Promise<void> {
		const parts = htmlToPaste(html);
		if (!parts) {
			this.ctx.showStatus(translate("overlays.input_controller.paste_empty"));
			return;
		}
		if (parts.every(part => typeof part === "string")) {
			this.#pasteTextIntoFocus(parts.join(""));
			return;
		}
		await this.#pasteImageIntoFocus(async sink => {
			for (const part of parts) {
				if (typeof part === "string") sink.pasteText(part);
				else
					await sink.attach(
						part,
						translate("overlays.input_controller.unsupported_pasted_image", { mimeType: `${part.mimeType}` }),
					);
			}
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
	#pasteImageIntoFocus(paste: (sink: ImagePasteSink) => Promise<unknown>): Promise<void> {
		return this.#trackImagePaste(this.#routeImagePaste(paste));
	}

	async #routeImagePaste(paste: (sink: ImagePasteSink) => Promise<unknown>): Promise<void> {
		if (this.#composerTakesPaste()) {
			await paste(this.#editorImageSink);
			return;
		}
		const target = this.#focusedPromptPasteTarget();
		if (!target) {
			this.ctx.showStatus(translate("overlays.input_controller.image_paste_unsupported"));
			return;
		}
		const promptPaste = this.#beginPromptImagePaste(target);
		try {
			await paste(promptPaste.sink);
		} finally {
			promptPaste.finish();
		}
	}

	/** Start one paste into an image-accepting prompt; `finish` delivers the collected text once. */
	#beginPromptImagePaste(target: PromptPasteTarget): PromptImagePaste {
		const pasted: string[] = [];
		return {
			sink: {
				attach: (image, unsupportedMessage, sourcePath) =>
					this.#attachPromptImage(target, image, unsupportedMessage, sourcePath),
				pasteText: text => {
					pasted.push(text);
				},
			},
			finish: () => {
				const text = pasted.join(" ");
				if (text && this.#focusedPromptPasteTarget() === target) this.ctx.shell.paste(text);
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

	async #tryPasteClipboardImage(sink: ImagePasteSink): Promise<boolean> {
		if (!this.#clipboardIsTerminalLocal()) return false;
		try {
			const image = await this.clipboard.readImage();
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

	async #pasteImagePath(path: string, sink: ImagePasteSink): Promise<void> {
		try {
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
				if (await this.#tryPasteClipboardImage(sink)) return;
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
				if (await this.#tryPasteClipboardImage(sink)) return;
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
			if (await this.#tryPasteClipboardImage(sink)) return;
			sink.pasteText(path);
			this.ctx.showStatus(translate("overlays.input_controller.pasted_image_path_failed"));
		}
	}

	/** Paste the clipboard's image (or its text) into the focused destination; later input waits for it. */
	handleImagePaste(): Promise<boolean> {
		return this.#trackImagePaste(this.#pasteClipboard());
	}

	async #pasteClipboard(): Promise<boolean> {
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
			const sink = promptPaste?.sink ?? this.#editorImageSink;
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
			const fileUrls = textOnlyFocus ? [] : ((await this.clipboard.readMacFileUrls?.()) ?? []);
			let attachedFromFileUrls = false;
			for (const url of fileUrls) {
				const candidate = extractImagePathFromText(url);
				if (!candidate) continue;
				await this.#pasteImagePath(candidate, sink);
				attachedFromFileUrls = true;
			}
			if (attachedFromFileUrls) return true;
			// No usable image-file URL (pure bitmap pasteboard: screenshots,
			// browser copies, or a non-image Finder selection). Fall to the
			// image representation. The text bridge starts alongside the image
			// bridge: either can shell out (WSL's powershell.exe, wl-paste, xclip),
			// so serial awaits stall an empty clipboard by their sum before
			// "Clipboard is empty" can surface. Image precedence is preserved —
			// a resolved text payload is discarded unused when an image is present.
			const textPromise = this.clipboard.readText();
			// Settle-mark the shared promise so a later image throw (which skips
			// the text await below) can never surface as an unhandled rejection.
			textPromise.then(
				() => {},
				() => {},
			);
			const image = await this.clipboard.readImage();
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
				await this.#pasteImagePath(imagePath, sink);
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
	 * A marker-sized paste into the composer: gate it behind the large-paste menu. Returns
	 * `true` to intercept (the editor skips its default `[Paste]` marker) once the paste reaches the
	 * configured `paste.largeMenuThreshold` line count; otherwise `false` for default collapse-to-marker
	 * behavior. The async menu is fired and forgotten — the editor only needs the synchronous verdict.
	 */
	handleLargePaste(text: string, lineCount: number): boolean {
		if (!this.#largePasteOpensMenu(lineCount)) {
			// Below the menu threshold: stage the paste as a text-attachment chip
			// (a compact token in the draft).
			this.ctx.composer.insertTextAttachment(text);
			return true;
		}
		void this.presentLargePasteMenu(text, lineCount);
		return true;
	}

	/** Whether a paste of `lineCount` lines reaches the large-paste menu (`paste.largeMenuThreshold`). */
	#largePasteOpensMenu(lineCount: number): boolean {
		const threshold = cfgPasteLargeMenuThreshold.get(this.ctx.settings);
		return threshold > 0 && lineCount >= threshold;
	}

	/**
	 * Present the large-paste menu and apply the chosen action: wrap in `<attachment>` tags (collapsed
	 * to a `[Paste]` marker that expands on submit), save the text to a file and reference its path so
	 * the agent can `read` it on demand, or paste inline. Cancelling (Esc) falls back to the default
	 * inline paste marker, so the pasted content is never lost.
	 */
	async presentLargePasteMenu(text: string, lineCount: number): Promise<void> {
		let choice: string | undefined;
		try {
			choice = await this.ctx.showHookSelector(
				translate("overlays.input_controller.pasted_lines", { lineCount: `${lineCount}` }),
				[
					{
						value: "wrapped",
						label: translate("overlays.input_controller.attach_wrapped"),
						description: translate("overlays.input_controller.wrapped_description"),
					},
					{
						value: "file",
						label: translate("overlays.input_controller.attach_local_file"),
						description: translate("overlays.input_controller.local_file_description"),
					},
					{
						value: "inline",
						label: translate("overlays.input_controller.paste_inline"),
						description: translate("overlays.input_controller.inline_description"),
					},
				],
				{
					helpText: translate("overlays.input_controller.paste_inline_help", {
						editorKey: `${actionKey("tui.select.cancel", this.ctx.keybindings)}`,
					}),
				},
			);
		} catch (error) {
			logger.warn("large-paste menu failed", { error: error instanceof Error ? error.message : String(error) });
			choice = undefined;
		}

		switch (choice) {
			case "wrapped":
				this.ctx.composer.insertTextAttachment(text, wrapPasteInAttachmentBlock(text));
				break;
			case "file":
				await this.#attachPasteAsFile(text, lineCount);
				break;
			case "inline":
				this.ctx.composer.insertTextAttachment(text);
				break;
			default:
				// Esc / cancel: keep the original behavior — stage as a text-attachment chip.
				this.ctx.composer.insertTextAttachment(text);
				break;
		}
	}

	/**
	 * Save a large paste to the session's `local://` store and insert a clean `local://paste-N.md`
	 * reference into the editor so the agent can `read` it on demand — instead of inlining the text or
	 * leaking a raw temp path. Falls back to an inline paste marker when the write fails, so the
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
	 * can rank frequent commands first. Builtin aliases canonicalize to the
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
		return createPromptActionAutocompleteProvider({
			commands,
			basePath,
			commandUsage: name => commandUsage.get(name),
			emojiAutocomplete: () => cfgEmojiAutocomplete.get(this.ctx.settings),
			modelMentions: createModelMentionSource({
				source: createModelBrowserSource(this.ctx.settings, model => this.ctx.session.effectiveServiceTier(model)),
				registry: this.ctx.session.modelRegistry,
				scopedModels: () => this.ctx.session.scopedModels.map(s => s.model),
			}),
			agentMentions: this.ctx.agentMentions,
			// This TUI host uses the default registry; the receiving session can change with focus.
			internalUrlCaller: () => {
				const manager = this.ctx.viewSession.sessionManager;
				return { cwd: manager.getCwd(), sessionId: manager.getSessionId(), sessionFile: manager.getSessionFile() };
			},
			keybindings: this.ctx.keybindings,
			copyCurrentLine: () => this.handleCopyCurrentLine(),
			copyPrompt: () => this.handleCopyPrompt(),
			undo: prefix => this.ctx.composer.undo(prefix),
			moveCursorToMessageEnd: () => this.ctx.composer.setCursor(this.ctx.composer.text().length),
			moveCursorToMessageStart: () => this.ctx.composer.setCursor(0),
			moveCursorToLineStart: () => this.ctx.composer.setCursor(this.#caretLine().start),
			moveCursorToLineEnd: () => this.ctx.composer.setCursor(this.#caretLine().end),
		});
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
		const { text } = this.#caretLine();
		if (!text) {
			this.ctx.showStatus(t("interactive.copy.empty"));
			return;
		}
		try {
			copyToClipboard(text);
			const sanitized = sanitizeText(text);
			const preview = sanitized.length > 30 ? `${sanitized.slice(0, 30)}...` : sanitized;
			this.ctx.showStatus(t("interactive.copy.line", { preview }));
		} catch {
			this.ctx.showWarning(t("interactive.copy.failed"));
		}
	}

	/** Copy current prompt text to system clipboard. */
	handleCopyPrompt(): void {
		const text = this.ctx.composer.text();
		if (!text) {
			this.ctx.showStatus(t("interactive.copy.empty"));
			return;
		}
		try {
			copyToClipboard(text);
			const sanitized = sanitizeText(text);
			const preview = sanitized.length > 30 ? `${sanitized.slice(0, 30)}...` : sanitized;
			this.ctx.showStatus(t("interactive.copy.preview", { preview }));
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
		if (this.ctx.hideToolActivity) {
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
			translate("overlays.input_controller.tool_output_expansion", {
				value: `${this.ctx.toolOutputExpanded ? translate("overlays.input_controller.enabled") : translate("overlays.input_controller.disabled")}`,
			}),
		);
	}

	toggleToolActivityVisibility(): void {
		this.ctx.hideToolActivity = !this.ctx.hideToolActivity;
		cfgDisplayHideToolActivity.set(this.ctx.settings, this.ctx.hideToolActivity);
		if (!this.ctx.hideToolActivity) this.ctx.toolOutputExpanded = false;
		// Live blocks follow the flag; tool rows already retired to terminal history change only
		// when the scrollback is rebuilt.
		this.ctx.shell.host?.replayHistory();
		this.ctx.showStatus(
			translate("overlays.input_controller.tool_activity", {
				value: `${this.ctx.hideToolActivity ? "hidden" : "visible"}`,
			}),
		);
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
		this.ctx.showStatus(
			translate("overlays.input_controller.thinking_blocks", {
				value: `${this.ctx.hideThinkingBlock ? "hidden" : "visible"}`,
			}),
		);
	}

	async openExternalEditor(): Promise<void> {
		const env = this.ctx.session.environment.snapshot();
		const editorCmd = getEditorCommand(env);
		if (!editorCmd) {
			this.ctx.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const visible = this.ctx.shell.host?.driver.visibleRows() ?? [];
		const currentText = formatExternalEditorDraft(visible, this.ctx.composer.expandedText());
		try {
			const result = await this.ctx.suspend(() => openInEditor(editorCmd, currentText, { extension: ".omp.md", env }));
			if (result !== null) {
				const message = extractExternalEditorMessage(result);
				if (message === null) this.ctx.showWarning(translate("overlays.input_controller.external_editor_marker_removed"));
				else this.ctx.composer.setText(message);
			}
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
				const ctx = runner.createCommandContext();
				try {
					runner.runScoped(() => shortcut.handler(ctx));
				} catch (err) {
					runner.emitError({
						extensionPath: shortcut.extensionPath,
						event: "shortcut",
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				}
			});
		}
	}
}
