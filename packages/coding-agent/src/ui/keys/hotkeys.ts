/**
 * The `/hotkeys` reference uses effective bindings for both terminal presentations.
 */
import { type KeyEvent, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { type EntryProvenance, uiProvenance, uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { KEYBINDINGS, type Keybinding } from "../../config/keybindings/app-keybindings";
import type { KeybindingsManager } from "../../config/keybindings/keybindings";
import { keyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import { formatKeyHint, formatKeyHints } from "./hints";
import { menuHelpLines } from "./menu-hints";
import { MenuKeyReader, menuScrollBy } from "./menu-navigation";

/** Both transports consume the same decoded actions. Tern has no half-page request. */
export function hotkeyNavigation(bindings: KeybindingsManager, close: () => void) {
	const reader = new MenuKeyReader(bindings);
	const help = signal(false);
	return {
		help,
		lines: () => menuHelpLines("jk gg/G C-u d e y PgUp/PgDn"),
		key(key: KeyEvent, scroll: (by: ScrollRequest["by"]) => void, halfPage?: (delta: number) => void): boolean {
			if (key.kind === "release") return false;
			if (help.peek() || key.text === "?") {
				reader.reset();
				if (key.text === "?") help.set(!help.peek());
				else if (bindings.matches(key, "tui.select.cancel") || bindings.matches(key, "tui.select.confirm"))
					help.set(false);
				return true;
			}
			const action = reader.read(key);
			if (!action) return false;
			if (action === "pending") return true;
			if (action.kind === "cancel") close();
			else if (action.kind === "halfPage") halfPage?.(action.delta);
			else {
				const by = menuScrollBy(action);
				if (!by) return false;
				scroll(by);
			}
			return true;
		},
	};
}
/** One piece of a shortcut cell: key alternatives (ids like `ctrl+r`; none: unbound), a typed token (`#<number>`), or prose. */
export type HotkeyPart =
	| { readonly keys: readonly string[]; readonly action?: Keybinding }
	| { readonly token: string }
	| { readonly text: string };

/** One shortcut: its cell parts and what it does (backticks mark code). */
export interface HotkeyRow {
	readonly keys: readonly HotkeyPart[];
	readonly action: string;
}

/** A titled group of shortcuts. */
export interface HotkeyGroup {
	readonly title: string;
	readonly rows: readonly HotkeyRow[];
}

function cell(part: HotkeyPart): string {
	if ("text" in part) return part.text;
	if ("token" in part) return `\`${part.token}\``;
	return `\`${part.keys.length > 0 ? formatKeyHints(part.keys) : "Disabled"}\``;
}

/** The shortcut groups (Navigation, Editing, Other), built from the effective bindings. */
export function hotkeyGroups(keybindings: KeybindingsManager): HotkeyGroup[] {
	const act = (action: Keybinding): HotkeyPart => ({ keys: keybindings.keysFor(action), action });
	const keys = (...ids: string[]): HotkeyPart => ({ keys: ids });
	const pushToTalk = keybindings.keysFor("app.stt.pushToTalk").length > 0;
	const groups: HotkeyGroup[] = [
		{
			title: "Navigation",
			rows: [
				{ keys: [act("tui.editor.cursorUp")], action: KEYBINDINGS["tui.editor.cursorUp"].description },
				{ keys: [act("tui.editor.cursorDown")], action: KEYBINDINGS["tui.editor.cursorDown"].description },
				{ keys: [act("tui.editor.cursorLeft")], action: KEYBINDINGS["tui.editor.cursorLeft"].description },
				{ keys: [act("tui.editor.cursorRight")], action: KEYBINDINGS["tui.editor.cursorRight"].description },
				{ keys: [act("tui.editor.cursorWordLeft")], action: KEYBINDINGS["tui.editor.cursorWordLeft"].description },
				{
					keys: [act("tui.editor.cursorWordRight")],
					action: KEYBINDINGS["tui.editor.cursorWordRight"].description,
				},
				{
					keys: [act("tui.editor.cursorLineStart")],
					action: KEYBINDINGS["tui.editor.cursorLineStart"].description,
				},
				{ keys: [act("tui.editor.cursorLineEnd")], action: KEYBINDINGS["tui.editor.cursorLineEnd"].description },
			],
		},
		{
			title: "Editing",
			rows: [
				{ keys: [act("tui.input.submit")], action: KEYBINDINGS["tui.input.submit"].description },
				{ keys: [act("tui.input.newLine")], action: KEYBINDINGS["tui.input.newLine"].description },
				{
					keys: [act("tui.editor.deleteWordBackward")],
					action: KEYBINDINGS["tui.editor.deleteWordBackward"].description,
				},
				{
					keys: [act("tui.editor.deleteToLineStart")],
					action: KEYBINDINGS["tui.editor.deleteToLineStart"].description,
				},
				{
					keys: [act("tui.editor.deleteToLineEnd")],
					action: KEYBINDINGS["tui.editor.deleteToLineEnd"].description,
				},
				{
					keys: [act("tui.editor.deleteCharForward")],
					action: KEYBINDINGS["tui.editor.deleteCharForward"].description,
				},
				{ keys: [act("app.clipboard.copyLine")], action: "Copy current line" },
				{ keys: [act("app.clipboard.copyPrompt")], action: "Copy whole prompt" },
			],
		},
		{
			title: "Other",
			rows: [
				{ keys: [act("tui.input.tab")], action: "Path completion / accept autocomplete" },
				{ keys: [act("app.navigation.dismiss")], action: "Leave the current view / dismiss autocomplete" },
				{ keys: [act("app.interrupt")], action: "Cancel active work without clearing the draft or quitting" },
				{
					keys: [act("app.agent.menu")],
					action: "Open the Agent Menu (Ctrl+D: empty composer only) / force exit during teardown",
				},
				{
					keys: [act("app.transcript.copyMode")],
					action: "Copy mode over the whole transcript (composer in Vim Normal mode; `q` leaves)",
				},
				{ keys: [act("app.suspend")], action: "Suspend to background" },
				{ keys: [act("app.display.reset")], action: "Reset terminal display" },
				{
					keys: [act("app.transcript.pageUp"), { text: " / " }, act("app.transcript.pageDown")],
					action: "Scroll the transcript a page (fullscreen screen)",
				},
				{
					keys: [act("app.transcript.top"), { text: " / " }, act("app.transcript.bottom")],
					action: "Transcript start / end and follow (fullscreen screen)",
				},
				{ keys: [act("app.transcript.search")], action: "Find text in the fullscreen transcript" },
				{ keys: [act("app.transcript.copySelection")], action: "Copy selected fullscreen transcript text" },
				{ keys: [act("app.thinking.cycle")], action: "Cycle thinking level" },
				{ keys: [act("app.model.cycleForward")], action: "Cycle role models (slow/default/smol)" },
				{ keys: [act("app.model.cycleBackward")], action: "Cycle role models (backward)" },
				{ keys: [act("app.model.selectTemporary")], action: "Select model (temporary)" },
				{ keys: [act("app.model.select")], action: "Select model (set roles)" },
				{ keys: [act("app.plan.toggle")], action: "Toggle plan mode" },
				{ keys: [act("app.history.search")], action: "Search prompt history (remap if Ctrl+H sends Backspace)" },
				{ keys: [act("app.navigation.back")], action: "Back to the previous menu or the conversation" },
				{ keys: [act("app.navigation.forward")], action: "Forward in the menu history" },
				{ keys: [act("app.tools.expand")], action: "Toggle tool output expansion" },
				{ keys: [act("app.tools.toggleVisibility")], action: "Cycle tool activity (detailed, concise, hidden)" },
				{
					keys: [act("app.links.hint")],
					action: "Pick an extension link on screen by its tag; press again to browse the whole transcript",
				},
				{ keys: [act("app.ask.hide")], action: "Hide/show a pending ask question" },
				{ keys: [act("app.ask.note")], action: "Add or edit a note on an ask option" },
				{ keys: [act("app.approval.approve")], action: "Approve a pending tool call" },
				{ keys: [act("app.thinking.toggle")], action: "Toggle thinking block visibility" },
				{ keys: [act("app.editor.external")], action: "Edit message in external editor" },
				{ keys: [act("app.local.open")], action: "Open a local:// file in external editor" },
				{ keys: [act("app.retry")], action: "Retry last failed turn, or abort and retry the request in flight" },
				{ keys: [act("app.clipboard.pasteImage")], action: "Paste image or text from clipboard" },
				{
					keys: pushToTalk ? [{ text: "Hold " }, act("app.stt.pushToTalk")] : [act("app.stt.pushToTalk")],
					action: pushToTalk
						? "Speech-to-text (push-to-talk): hold to record, release to transcribe"
						: "Speech-to-text (push-to-talk) (disabled)",
				},
				{ keys: [act("app.stt.toggle")], action: "Record, then transcribe with xAI (reserved)" },
				{ keys: [act("app.dictation.toggle")], action: "Toggle configured dictation" },
				{ keys: [act("app.live.toggle")], action: "Start/stop live voice mode (/live)" },
				{
					keys: [
						act("app.agents.hub"),
						{ text: " / " },
						act("app.session.observe"),
						{ text: " / double-tap " },
						keys("left"),
						{ text: " (empty editor)" },
					],
					action: "Open the agent hub",
				},
				{ keys: [{ token: "#<number>" }], action: "GitHub issue/PR reference (e.g. `#3164` → `pr://`/`issue://`)" },
				{
					keys: [{ token: "#" }, { text: " / " }, { token: "#<text>" }],
					action: "Prompt actions (copy / undo / move cursor)",
				},
				{ keys: [{ token: "/" }], action: "Slash commands" },
				{ keys: [{ token: "!" }], action: "Run bash command" },
				{ keys: [{ token: "!!" }], action: "Run bash command (excluded from context)" },
				{ keys: [{ token: "$" }], action: "Run Python in shared kernel" },
				{ keys: [{ token: "$$" }], action: "Run Python (excluded from context)" },
			],
		},
	];
	const listed = new Set<Keybinding>();
	for (const group of groups) {
		for (const row of group.rows) {
			for (const part of row.keys) if ("action" in part && part.action) listed.add(part.action);
		}
	}
	groups.push({
		title: "Other registered bindings",
		rows: (Object.keys(KEYBINDINGS) as Keybinding[])
			.filter(action => !listed.has(action))
			.map(action => ({ keys: [act(action)], action: KEYBINDINGS[action].description })),
	});
	return groups;
}

/** A compound shortcut gets at most one marker for each provenance tier. */
export function hotkeyMarks(parts: readonly HotkeyPart[]): Map<EntryProvenance, Keybinding> {
	const marks = new Map<EntryProvenance, Keybinding>();
	for (const part of parts) {
		if (!("action" in part) || !part.action) continue;
		const tier = uiProvenance("keybindings", part.action);
		if (tier) marks.set(tier, part.action);
	}
	return marks;
}

/** The hotkey reference as markdown tables, platform- and binding-aware. */
export function buildHotkeysMarkdown(keybindings: KeybindingsManager, colored = false): string {
	const lines: string[] = [];
	for (const [index, group] of hotkeyGroups(keybindings).entries()) {
		if (index > 0) lines.push("");
		lines.push(`**${group.title}**`, "| Key | Action |", "|-----|--------|");
		for (const row of group.rows) {
			const marks = [...hotkeyMarks(row.keys).values()]
				.map(id => uiProvenanceSuffix("keybindings", id, colored))
				.join("");
			lines.push(`| ${row.keys.map(cell).join("")} | ${row.action}${marks} |`);
		}
	}
	return lines.join("\n");
}
