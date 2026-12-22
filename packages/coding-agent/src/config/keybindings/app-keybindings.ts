import { type KeybindingDefinitions, TUI_KEYBINDINGS } from "./tui-keybindings";
import { canonicalKeyId, type KeyId } from "./key-id";

/**
 * Application-level keybindings (coding agent specific).
 * Values are always `true` — used for declaration merging.
 */
interface AppKeybindings {
	"app.interrupt": true;
	"app.suspend": true;
	"app.display.reset": true;
	"app.thinking.cycle": true;
	"app.thinking.toggle": true;
	"app.model.cycleForward": true;
	"app.model.cycleBackward": true;
	"app.model.select": true;
	"app.model.selectTemporary": true;
	"app.tools.expand": true;
	"app.tools.toggleVisibility": true;
	"app.ask.hide": true;
	"app.ask.note": true;
	"app.approval.approve": true;
	"app.editor.external": true;
	"app.local.open": true;
	"app.message.followUp": true;
	"app.retry": true;
	"app.message.dequeue": true;
	"app.btw.inject": true;
	"app.clipboard.pasteImage": true;
	"app.clipboard.pasteTextRaw": true;
	"app.clipboard.copyLine": true;
	"app.clipboard.copyPrompt": true;
	"app.transcript.pageUp": true;
	"app.transcript.pageDown": true;
	"app.transcript.halfPageUp": true;
	"app.transcript.halfPageDown": true;
	"app.transcript.previousPrompt": true;
	"app.transcript.nextPrompt": true;
	"app.transcript.search": true;
	"app.transcript.selectLeft": true;
	"app.transcript.selectRight": true;
	"app.transcript.selectUp": true;
	"app.transcript.selectDown": true;
	"app.transcript.selectLineStart": true;
	"app.transcript.selectLineEnd": true;
	"app.transcript.clearSelection": true;
	"app.transcript.copySelection": true;
	"app.transcript.lineUp": true;
	"app.transcript.lineDown": true;
	"app.transcript.top": true;
	"app.transcript.bottom": true;
	"app.agents.hub": true;
	"app.agents.revive": true;
	"app.session.new": true;
	"app.session.tree": true;
	"app.session.fork": true;
	"app.session.resume": true;
	"app.session.observe": true;
	"app.session.togglePath": true;
	"app.session.toggleSort": true;
	"app.session.rename": true;
	"app.session.delete": true;
	"app.session.deleteNoninvasive": true;
	"app.session.pin": true;
	"app.session.unpin": true;
	"app.session.family": true;
	"app.tree.previousBranch": true;
	"app.tree.nextBranch": true;
	"app.tree.graph": true;
	"app.plan.toggle": true;
	"app.history.search": true;
	"app.links.hint": true;
	"app.stt.pushToTalk": true;
	"app.stt.toggle": true;
	"app.live.toggle": true;
	"app.neolive.toggle": true;
	"app.navigation.dismiss": true;
	"app.agent.menu": true;
	"app.settings.open": true;
	"app.ask.cancel": true;
	"app.chain.skipStep": true;
	"app.message.chain": true;
	"app.repl.toggle": true;
	"app.repl.execute": true;
	"app.irc.viewer": true;
	"app.irc.traffic": true;
	"app.irc.quickReply": true;
	"app.navigation.back": true;
	"app.transcript.copyMode": true;
	"app.navigation.forward": true;
	"app.dictation.toggle": true;
	"app.live.mute": true;
	"app.live.destination.cycle": true;
	"app.sidebar.toggle": true;
	"app.sidebar.scrollUp": true;
	"app.sidebar.scrollDown": true;
}

/** Application action identifier registered alongside the base TUI keybindings. */
export type AppKeybinding = keyof AppKeybindings;

/**
 * Resolve default image-paste shortcuts for the current terminal platform.
 */
export function getDefaultPasteImageKeys(platform: NodeJS.Platform = process.platform): KeyId[] {
	if (platform === "win32") return ["ctrl+v", "alt+v"];
	if (platform === "darwin") return ["ctrl+v", "super+v"];
	return ["ctrl+v"];
}

/**
 * All keybindings definitions: TUI + app-specific.
 */
export const KEYBINDINGS = {
	...TUI_KEYBINDINGS,
	"app.interrupt": {
		defaultKeys: "ctrl+c",
		description: "Cancel active work",
	},
	"app.suspend": {
		defaultKeys: "ctrl+z",
		description: "Suspend application",
	},
	"app.display.reset": {
		defaultKeys: "alt+l",
		description: "Reset terminal display",
	},
	"app.thinking.cycle": {
		defaultKeys: "shift+tab",
		description: "Cycle thinking level",
	},
	"app.thinking.toggle": {
		defaultKeys: "ctrl+t",
		description: "Toggle thinking mode",
	},
	"app.model.cycleForward": {
		defaultKeys: "ctrl+p",
		description: "Cycle to next model",
	},
	"app.model.cycleBackward": {
		defaultKeys: "shift+ctrl+p",
		description: "Cycle to previous model",
	},
	"app.model.select": {
		defaultKeys: "alt+m",
		description: "Select model",
	},
	"app.model.selectTemporary": {
		defaultKeys: "alt+p",
		description: "Select temporary model for current session",
	},
	"app.tools.expand": {
		// Ctrl+O is menu-history back (app.navigation.back), Vim's jumplist key.
		defaultKeys: "alt+e",
		description: "Expand tools",
	},
	"app.tools.toggleVisibility": {
		defaultKeys: "ctrl+shift+o",
		description: "Cycle tool activity: detailed, concise, hidden",
	},
	"app.ask.hide": {
		defaultKeys: "alt+h",
		description: "Hide or show a pending ask dialog",
	},
	"app.ask.note": {
		// Dropdowns keep printable keys for type-ahead, so they take the first non-printable key.
		defaultKeys: ["n", "alt+n"],
		description: "Add or edit a note on the highlighted ask option",
	},
	"app.approval.approve": {
		// A chord, not Enter: an Enter typed for the composer as the prompt appears must not approve.
		// Ctrl+Q backs up Ctrl+Enter, which Windows Terminal cannot deliver (#1903).
		defaultKeys: ["ctrl+enter", "ctrl+q"],
		description: "Approve a pending tool call",
	},
	"app.editor.external": {
		defaultKeys: "ctrl+g",
		description: "Open external editor",
	},
	"app.local.open": {
		defaultKeys: "alt+g",
		description: "Open a local:// file in external editor",
	},
	"app.message.followUp": {
		// Ctrl+Enter is preserved for terminals that deliver it (Kitty/iTerm2/WezTerm/Ghostty),
		// but Windows Terminal does not emit a distinct event for Ctrl+Enter — Ctrl+Q is listed
		// first so the default binding works there without remapping (#1903).
		defaultKeys: ["ctrl+q", "ctrl+enter"],
		description: "Send follow-up message",
	},
	"app.retry": {
		// F5 leads: it is delivered verbatim by every terminal, unlike modified
		// Enter chords (Ctrl/Alt/Cmd+Enter), which various terminals swallow or
		// fold into plain Enter. The idle "F5 to Retry" status row advertises it.
		defaultKeys: ["f5", "alt+r"],
		description: "Retry last failed assistant turn, or abort and retry the request in flight",
	},
	"app.message.dequeue": {
		// Shift+Up is listed alongside Alt+Up because macOS Terminal.app consumes Option
		// for character composition, leaving Alt+Up unreachable there.
		defaultKeys: ["alt+up", "shift+up"],
		description: "Dequeue message",
	},
	"app.btw.inject": {
		defaultKeys: "alt+i",
		description: "Send a /btw answer's steering prompt to the main session",
	},
	"app.clipboard.pasteImage": {
		defaultKeys: getDefaultPasteImageKeys(),
		description: "Paste image or text from clipboard",
	},
	"app.clipboard.pasteTextRaw": {
		defaultKeys: ["ctrl+shift+v", "alt+shift+v"],
		description: "Paste text from clipboard as raw text (no collapse)",
	},
	"app.clipboard.copyLine": {
		defaultKeys: "alt+shift+l",
		description: "Copy current line",
	},
	"app.clipboard.copyPrompt": {
		defaultKeys: "alt+shift+c",
		description: "Copy prompt",
	},
	// Fullscreen screen mode only (`tui.screen`); inline, these keys reach the editor.
	"app.transcript.pageUp": {
		defaultKeys: "pageUp",
		description: "Scroll the fullscreen transcript up a page",
	},
	"app.transcript.pageDown": {
		defaultKeys: "pageDown",
		description: "Scroll the fullscreen transcript down a page",
	},
	"app.transcript.halfPageUp": {
		defaultKeys: [],
		description: "Scroll the fullscreen transcript up half a page",
	},
	"app.transcript.halfPageDown": {
		defaultKeys: [],
		description: "Scroll the fullscreen transcript down half a page",
	},
	"app.transcript.previousPrompt": {
		defaultKeys: "alt+pageUp",
		description: "Scroll to the previous user prompt",
	},
	"app.transcript.nextPrompt": {
		defaultKeys: "alt+pageDown",
		description: "Scroll to the next user prompt",
	},
	"app.transcript.search": {
		defaultKeys: "alt+/",
		description: "Find text in the fullscreen transcript",
	},
	"app.transcript.selectLeft": {
		defaultKeys: [],
		description: "Extend the fullscreen selection left",
	},
	"app.transcript.selectRight": {
		defaultKeys: [],
		description: "Extend the fullscreen selection right",
	},
	"app.transcript.selectUp": {
		defaultKeys: [],
		description: "Extend the fullscreen selection up",
	},
	"app.transcript.selectDown": {
		defaultKeys: [],
		description: "Extend the fullscreen selection down",
	},
	"app.transcript.selectLineStart": {
		defaultKeys: [],
		description: "Extend the fullscreen selection to line start",
	},
	"app.transcript.selectLineEnd": {
		defaultKeys: [],
		description: "Extend the fullscreen selection to line end",
	},
	"app.transcript.clearSelection": {
		defaultKeys: [],
		description: "Clear the fullscreen selection",
	},
	"app.transcript.copySelection": {
		defaultKeys: ["alt+c", "ctrl+shift+c", "super+c"],
		description: "Copy selected fullscreen transcript text",
	},
	"app.transcript.lineUp": {
		defaultKeys: ["ctrl+shift+up", "ctrl+up"],
		description: "Scroll the fullscreen transcript up one line",
	},
	"app.transcript.lineDown": {
		defaultKeys: ["ctrl+shift+down", "ctrl+down"],
		description: "Scroll the fullscreen transcript down one line",
	},
	"app.transcript.top": {
		defaultKeys: "ctrl+home",
		description: "Scroll the fullscreen transcript to its start",
	},
	"app.transcript.bottom": {
		defaultKeys: "ctrl+end",
		description: "Scroll the fullscreen transcript to its end and follow new output",
	},
	"app.session.new": {
		defaultKeys: [],
		description: "Create new session",
	},
	"app.session.tree": {
		defaultKeys: [],
		description: "Show session tree",
	},
	"app.session.fork": {
		defaultKeys: [],
		description: "Fork session",
	},
	"app.session.resume": {
		defaultKeys: [],
		description: "Resume session",
	},
	"app.agents.hub": {
		defaultKeys: "alt+a",
		description: "Open the agent hub",
	},
	"app.agents.revive": {
		defaultKeys: "r",
		description: "Revive the selected agent in the agent hub",
	},
	"app.session.observe": {
		defaultKeys: "ctrl+s",
		description: "Open the agent hub",
	},
	"app.session.togglePath": {
		defaultKeys: "ctrl+p",
		description: "Toggle session path display",
	},
	"app.session.toggleSort": {
		defaultKeys: "ctrl+s",
		description: "Toggle session sort order",
	},
	"app.session.rename": {
		defaultKeys: "ctrl+r",
		description: "Rename session",
	},
	"app.session.delete": {
		defaultKeys: "ctrl+d",
		description: "Delete session",
	},
	"app.session.deleteNoninvasive": {
		defaultKeys: "ctrl+backspace",
		description: "Delete session (non-invasive)",
	},
	"app.session.pin": {
		defaultKeys: "alt+k",
		description: "Pin the selected session in the resume picker",
	},
	"app.session.unpin": {
		defaultKeys: "alt+shift+k",
		description: "Unpin the selected session in the resume picker",
	},
	"app.session.family": {
		defaultKeys: "alt+e",
		description:
			"Show or fold the sessions rewinds, edits and retries forked from the selected one in the resume picker",
	},
	"app.tree.previousBranch": {
		defaultKeys: [],
		description: "Jump to the previous branch in /tree",
	},
	"app.tree.nextBranch": {
		defaultKeys: [],
		description: "Jump to the next branch in /tree",
	},
	"app.tree.graph": {
		defaultKeys: "alt+b",
		description: "Swap /tree between its branch graph and its entry list",
	},
	"app.plan.toggle": {
		defaultKeys: "alt+shift+p",
		description: "Toggle plan mode",
	},
	"app.history.search": {
		defaultKeys: "ctrl+h",
		description: "Search history",
	},
	"app.links.hint": {
		defaultKeys: [],
		description: "Pick an extension link on screen by its hint tag",
	},
	"app.stt.pushToTalk": {
		defaultKeys: "space",
		description: "Hold to record speech-to-text",
	},
	// =====================================================================
	// NEVER ALTER. CTRL+SPACE IS A RESERVED ACCESSIBILITY KEYBINDING.
	// It MUST always route to the fork's xAI batch speech-to-text path below.
	// NEVER favour upstream (can1357/oh-my-pi) STT/dictation here, under any
	// circumstances, during any sync. This code is immutable: touch it only to
	// fix a bug that makes it stop working, and only to the extent necessary.
	// Owner: PsychedelicShayna. Rationale: docs/agents/upstream-sync.md (fork
	// features exist for specific reasons; this one is an accessibility path).
	// =====================================================================
	"app.stt.toggle": {
		defaultKeys: "ctrl+space",
		description: "Record complete audio for xAI transcription (Ctrl+Space, reserved; not remappable)",
	},
	"app.live.toggle": {
		defaultKeys: "ctrl+l",
		description: "End the running live call, or start live voice mode (/live)",
	},
	"app.neolive.toggle": {
		defaultKeys: [],
		description: "Start or stop NeoPi live voice mode (/neolive)",
	},
	"app.navigation.dismiss": {
		defaultKeys: "escape",
		description: "Leave the current view",
	},
	"app.agent.menu": {
		defaultKeys: "ctrl+d",
		description: "Open the agent menu from the main composer (force exit during teardown)",
	},
	"app.settings.open": {
		defaultKeys: "alt+s",
		description: "Open Settings without changing the draft",
	},
	"app.ask.cancel": {
		defaultKeys: "alt+x",
		description: "Cancel a pending ask dialog",
	},
	"app.chain.skipStep": {
		defaultKeys: "ctrl+alt+s",
		description: "Skip the current preprocessing step",
	},
	"app.message.chain": {
		// Not an Enter chord: legacy terminals and tmux send Alt+Enter as ESC CR,
		// the same bytes many terminals map Shift+Enter (newline) to.
		defaultKeys: "ctrl+alt+c",
		description: "Send through the active post-processing chain",
	},
	"app.repl.toggle": {
		defaultKeys: "alt+shift+r",
		description: "Toggle REPL mode between the agent and the last kernel",
	},
	"app.repl.execute": {
		// Shares the follow-up chords on purpose: in REPL mode Enter inserts a
		// newline and there is no follow-up to send, so the "send" keys run the
		// buffer instead. Ctrl+Q leads for terminals that cannot deliver Ctrl+Enter.
		defaultKeys: ["ctrl+q", "ctrl+enter"],
		description: "Run the composer in the REPL kernel (REPL mode only)",
	},
	"app.irc.viewer": {
		defaultKeys: "alt+i",
		description: "Open or close the IRC client",
	},
	"app.irc.traffic": {
		defaultKeys: "alt+shift+i",
		description: "Open IRC Traffic at the newest message",
	},
	"app.irc.quickReply": {
		defaultKeys: "alt+r",
		description: "Quick reply to an IRC message",
	},
	"app.navigation.back": {
		defaultKeys: "ctrl+o",
		description: "Go back to the previously visited menu or the conversation",
	},
	"app.transcript.copyMode": {
		// Neovim's terminal escape, pressed in the composer's Vim Normal mode: an ordered sequence,
		// so neither key alone does anything. Ctrl+B is Tern's tmux prefix; Alt+C chains.
		defaultKeys: "ctrl+\\ ctrl+n",
		description: "Open copy mode over the whole transcript (composer in Vim Normal mode)",
	},
	"app.navigation.forward": {
		// Ctrl+I is distinct from Tab only under the Kitty keyboard protocol or
		// xterm modifyOtherKeys; elsewhere both arrive as 0x09 and Tab keeps its
		// meaning (context switch, autocomplete). Alt+O works on every terminal.
		defaultKeys: ["ctrl+i", "alt+o"],
		description: "Go forward in the menu history",
	},
	"app.dictation.toggle": {
		defaultKeys: "ctrl+alt+space",
		description: "Toggle configured dictation (separate from xAI whole-recording input)",
	},
	"app.live.mute": {
		defaultKeys: "alt+shift+m",
		description: "Mute or unmute the microphone during live voice mode",
	},
	"app.live.destination.cycle": {
		defaultKeys: "ctrl+alt+l",
		description: "Cycle where Enter sends composer text during live voice mode (primary / voice / both)",
	},
	"app.sidebar.toggle": {
		defaultKeys: "alt+t",
		description: "Open the side panel, or move focus between it and the transcript",
	},
	"app.sidebar.scrollUp": {
		defaultKeys: "alt+shift+up",
		description: "Scroll the side panel up",
	},
	"app.sidebar.scrollDown": {
		defaultKeys: "alt+shift+down",
		description: "Scroll the side panel down",
	},
} as const satisfies KeybindingDefinitions;

/** Any keybinding action id: the base `tui.*` editing/selection actions and the `app.*` actions. */
export type Keybinding = keyof typeof KEYBINDINGS;

/**
 * System-reserved keys. Each belongs to exactly one binding: user configuration can neither remap
 * that binding nor claim the key for another one, and extension shortcuts on it are refused.
 * Ctrl+Space is the xAI whole-recording escape hatch and must always reach it.
 */
export const RESERVED_KEYS = {
	// IMMUTABLE: see Ctrl+Space notice above
	"ctrl+space": "app.stt.toggle",
} as const satisfies Record<string, Keybinding>;

export function isReservedKey(key: string): boolean {
	return Object.hasOwn(RESERVED_KEYS, canonicalKeyId(key));
}
