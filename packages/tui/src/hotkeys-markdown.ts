import { type EntryProvenance, provenanceColor, uiProvenance, uiProvenanceSuffix } from "./theme/provenance";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatKeyHint, KEYBINDINGS, type KeybindingsManager, keyHintPlatform } from "./app-keybindings";
import { Markdown } from "./components/markdown";
import { getMenuSearchVimMode, MenuKeyReader, menuScrollBy } from "./components/menu-navigation";
import { MenuHelp, menuHintLines } from "./components/menu-hints";
import { ScrollView } from "./components/scroll-view";
import { matchesSelectCancel } from "./keybinding-matchers";
import type { KeyName } from "./key-hint-format";
import type { Keybinding } from "./keybindings";
import { col, node, span, text } from "./native/describe";
import type { NativeNode, NativeScroll, NativeUiEvent } from "./native/node";
import { actionBar, actionButton } from "./native/overlay";
import { getMarkdownTheme } from "./theme/theme";
import type { Component } from "./tui";

/** Effective keybinding operations used to render the hotkey reference. */
export interface HotkeysMarkdownBindings {
	keybindings: Pick<KeybindingsManager, "getDisplayString" | "getKeys" | "getBindingKeys" | "matchesCanonical">;
}

/**
 * One piece of a shortcut cell: formatted key hints (alternatives, one keycap
 * each), a literal typed token (`#<number>`, `!!`), or connecting prose.
 */
type HotkeyPart =
	| {
			/** Formatted for the markdown table (`⌃R`); `Disabled` when unbound. */
			keys: readonly string[];
			/** Key ids (`ctrl+r`) for native keycaps, which the terminal draws with platform glyphs. */
			ids: readonly KeyName[];
			action?: Keybinding;
	  }
	| { token: string }
	| { text: string };

interface HotkeyRow {
	readonly keys: readonly HotkeyPart[];
	readonly action: string;
}

interface HotkeyGroup {
	readonly title: string;
	readonly rows: readonly HotkeyRow[];
}

/** Formatted hints for key ids. */
function hints(keys: readonly KeyName[]): HotkeyPart {
	return { keys: keys.map(formatKeyHint), ids: keys };
}

/** The markdown cell text of a part; key alternatives join with `/` as `formatKeyHints` does. */
function markdownPart(bindings: HotkeysMarkdownBindings, part: HotkeyPart): string {
	if ("text" in part) return part.text;
	if ("token" in part) return `\`${part.token}\``;
	const label = part.action ? bindings.keybindings.getDisplayString(part.action) || "Disabled" : part.keys.join("/");
	return `\`${label}\``;
}

/** The shortcut groups, built from the effective bindings. */
function hotkeyGroups(bindings: HotkeysMarkdownBindings): HotkeyGroup[] {
	const isMac = keyHintPlatform() === "darwin";
	// An action's effective keys, one keycap each; `Disabled` when unbound.
	const act = (action: Keybinding): HotkeyPart => {
		const keys = bindings.keybindings.getBindingKeys(action);
		if (keys.length > 0) return { keys: keys.map(formatKeyHint), ids: keys, action };
		return { keys: [bindings.keybindings.getDisplayString(action) || "Disabled"], ids: [], action };
	};
	const groups: HotkeyGroup[] = [
		{
			title: "Navigation",
			rows: [
				{
					keys: [hints(["up", "down", "left", "right"])],
					action: `Move cursor / browse history (${formatKeyHint("up")} when empty)`,
				},
				{ keys: [hints(["alt+left", "alt+right"])], action: "Move by word" },
				{
					keys: [hints(isMac ? ["ctrl+a", "home", "super+left"] : ["ctrl+a", "home"])],
					action: "Start of line",
				},
				{ keys: [hints(isMac ? ["ctrl+e", "end", "super+right"] : ["ctrl+e", "end"])], action: "End of line" },
			],
		},
		{
			title: "Editing",
			rows: [
				{ keys: [hints(["enter"])], action: "Send message" },
				{ keys: [act("app.message.chain")], action: "Send through the active post-processing chain" },
				{ keys: [hints(["shift+enter", "alt+enter"])], action: "New line" },
				{ keys: [hints(["ctrl+w", "alt+backspace"])], action: "Delete word backwards" },
				{ keys: [hints(["ctrl+u"])], action: "Delete to start of line" },
				{ keys: [hints(["ctrl+k"])], action: "Delete to end of line" },
				{ keys: [act("app.clipboard.copyLine")], action: "Copy current line" },
				{ keys: [act("app.clipboard.copyPrompt")], action: "Copy whole prompt" },
			],
		},
		{
			title: "Other",
			rows: [
				{ keys: [hints(["tab"])], action: "Path completion / accept autocomplete" },
				{ keys: [act("app.navigation.dismiss")], action: "Leave the current view / dismiss autocomplete" },
				{ keys: [act("app.interrupt")], action: "Cancel active work without clearing the draft or quitting" },
				{
					keys: [act("app.agent.menu")],
					action: "Open the Agent Menu (Ctrl+D: empty composer only) / force exit during teardown",
				},
				{ keys: [act("tui.editor.deleteCharForward")], action: "Delete char forward" },
				{ keys: [act("tui.editor.redo")], action: "Redo (Vim normal mode)" },
				{ keys: [act("app.chain.skipStep")], action: "Skip the current preprocessing step" },
				{ keys: [act("app.suspend")], action: "Suspend to background" },
				{ keys: [act("app.display.reset")], action: "Reset terminal display" },
				{ keys: [act("app.thinking.cycle")], action: "Cycle thinking level" },
				{ keys: [act("app.model.cycleForward")], action: "Cycle role models (slow/default/smol)" },
				{ keys: [act("app.model.cycleBackward")], action: "Cycle role models (backward)" },
				{ keys: [act("app.model.selectTemporary")], action: "Select model (temporary)" },
				{ keys: [act("app.model.select")], action: "Select model (set roles)" },
				{ keys: [act("app.settings.open")], action: "Open Settings without changing the draft" },
				{ keys: [act("app.plan.toggle")], action: "Toggle plan mode" },
				{ keys: [act("app.history.search")], action: "Search prompt history (remap if Ctrl+H sends Backspace)" },
				{ keys: [act("app.navigation.back")], action: "Back to the previous menu or the conversation" },
				{ keys: [act("app.navigation.forward")], action: "Forward in the menu history" },
				{ keys: [act("app.tools.expand")], action: "Toggle tool output expansion" },
				{ keys: [act("app.tools.toggleVisibility")], action: "Toggle tool activity visibility" },
				{
					keys: [act("app.links.hint")],
					action: "Pick an extension link on screen by its tag; press again to browse the whole transcript",
				},
				{
					keys: [act("app.transcript.copyMode")],
					action: "Copy mode over the whole transcript (composer in Vim Normal mode; `q` leaves)",
				},
				{ keys: [act("app.ask.hide")], action: "Hide/show a pending ask question" },
				{ keys: [act("app.ask.cancel")], action: "Cancel a pending ask question (also Cancel active work)" },
				{ keys: [act("app.ask.note")], action: "Add or edit a note on an ask option" },
				{ keys: [act("app.approval.approve")], action: "Approve a pending tool call" },
				{ keys: [act("app.thinking.toggle")], action: "Toggle thinking block visibility" },
				{ keys: [act("app.editor.external")], action: "Edit message in external editor" },
				{ keys: [act("app.local.open")], action: "Open a local:// file in external editor" },
				{ keys: [act("app.retry")], action: "Retry last failed assistant turn" },
				{ keys: [act("app.clipboard.pasteImage")], action: "Paste image or text from clipboard" },
				{
					keys: [{ text: "Hold " }, hints(["space"])],
					action: "Speech-to-text (push-to-talk): hold to record, release to transcribe",
				},
				{ keys: [act("app.live.toggle")], action: "Start/stop live voice mode (/live)" },
				{ keys: [act("app.live.mute")], action: "Mute/unmute microphone in live voice mode" },
				{ keys: [act("app.live.destination.cycle")], action: "Cycle live Enter target: main / voice / both" },
				{
					keys: [
						act("app.agents.hub"),
						{ text: " / " },
						act("app.session.observe"),
						{ text: " / double-tap " },
						hints(["left"]),
						{ text: " (empty editor)" },
					],
					action: "Open the agent hub",
				},
				{ keys: [act("app.irc.viewer")], action: "Open or close the IRC client" },
				{ keys: [act("app.irc.traffic")], action: "Jump to the newest IRC traffic" },
				{ keys: [act("app.irc.quickReply")], action: "Quick reply to an IRC message" },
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
	const listed = new Set(
		groups.flatMap(group =>
			group.rows.flatMap(row => row.keys.flatMap(part => ("action" in part && part.action ? [part.action] : []))),
		),
	);
	groups.push({
		title: "Other registered bindings",
		rows: (Object.keys(KEYBINDINGS) as Keybinding[])
			.filter(action => !listed.has(action))
			.map(action => ({ keys: [act(action)], action: KEYBINDINGS[action].description })),
	});
	return groups;
}

/** One marker per tier, even when a shortcut row describes more than one action. */
function markedActions(parts: readonly HotkeyPart[]): Map<EntryProvenance, Keybinding> {
	const marked = new Map<EntryProvenance, Keybinding>();
	for (const part of parts) {
		if (!("action" in part) || !part.action) continue;
		const provenance = uiProvenance("keybindings", part.action);
		if (provenance) marked.set(provenance, part.action);
	}
	return marked;
}

/** Build the platform-aware Markdown reference for effective application hotkeys. */
export function buildHotkeysMarkdown(bindings: HotkeysMarkdownBindings, colored = false): string {
	const lines: string[] = [];
	for (const [index, group] of hotkeyGroups(bindings).entries()) {
		if (index > 0) lines.push("");
		lines.push(`**${group.title}**`, "| Key | Action |", "|-----|--------|");
		for (const row of group.rows) {
			const keys = row.keys.map(part => markdownPart(bindings, part)).join("");
			const marks = [...markedActions(row.keys).values()]
				.map(action => uiProvenanceSuffix("keybindings", action, colored))
				.join("");
			lines.push(`| ${keys} | ${row.action}${marks} |`);
		}
	}
	return lines.join("\n");
}

/**
 * A shortcut cell as spans: each key alternative a `key` span holding its key
 * id (`ctrl+r`, drawn as a keycap like `kbd`), literal tokens as code, prose dim.
 */
function keySpans(parts: readonly HotkeyPart[]): TspSpan[] {
	const spans: TspSpan[] = [];
	for (const part of parts) {
		if ("text" in part) spans.push(span(part.text, "dim"));
		else if ("token" in part) spans.push(span(part.token, "code"));
		else if (part.ids.length === 0) spans.push(span(part.keys.join("/"), "dim"));
		else {
			for (const [index, id] of part.ids.entries()) {
				if (index > 0) spans.push(span(" ", "dim"));
				// A sequence (`ctrl+\ ctrl+n`) is its keys one after the other, a keycap each.
				for (const [step, key] of id.split(" ").entries()) {
					if (step > 0) spans.push(span(" ", "dim"));
					spans.push(span(key, "key"));
				}
			}
		}
	}
	return spans;
}

/** Inline markdown (backticks) of an action description as spans: code runs mono, the rest plain. */
function actionSpans(row: HotkeyRow): TspSpan[] {
	const spans = row.action.split(/(`[^`]+`)/).flatMap(piece => {
		if (piece === "") return [];
		return piece.startsWith("`") && piece.endsWith("`") ? [span(piece.slice(1, -1), "code")] : [span(piece)];
	});
	for (const [provenance, action] of markedActions(row.keys)) {
		spans.push(span(uiProvenanceSuffix("keybindings", action), provenanceColor(provenance)));
	}
	return spans;
}

/**
 * `/hotkeys` under a native terminal: a large sheet "Keyboard shortcuts" with
 * one section per group, each a two-column table whose key cells carry `key`
 * spans (Tern draws them as keycaps). Esc (or Close) dismisses it. Terminals
 * without the native surface get the transcript markdown panel instead.
 */
export class HotkeysSheetComponent implements Component {
	readonly nativeOverlay = { role: "omp.overlay.hotkeys", size: "lg", head: "Keyboard shortcuts" } as const;
	readonly #bindings: HotkeysMarkdownBindings;
	readonly #onClose: () => void;
	#native: NativeNode | undefined;
	#markdown: Markdown | undefined;
	#vimMode = getMenuSearchVimMode();
	readonly #keys = new MenuKeyReader();
	readonly #help = new MenuHelp("jk gg/G C-u d e y PgUp/PgDn");
	readonly #viewport = new ScrollView([], { height: 1 });
	#nativeScroll: NativeScroll | undefined;

	constructor(
		bindings: HotkeysMarkdownBindings,
		onClose: () => void,
		private readonly getHeight: () => number = () => 24,
	) {
		this.#bindings = bindings;
		this.#onClose = onClose;
	}

	#syncVimMode(): void {
		const vim = getMenuSearchVimMode();
		if (vim === this.#vimMode) return;
		this.#vimMode = vim;
		this.#native = undefined;
		this.#markdown = undefined;
	}

	describe(): NativeNode {
		this.#syncVimMode();
		if (this.#help.open) return this.#help.describe();
		if (this.#native) return this.#native;
		const sections = hotkeyGroups(this.#bindings).map((group, index) =>
			node(
				"section",
				{ head: group.title, role: "omp.hotkeys.group" },
				[
					node("table", {
						role: "omp.hotkeys.table",
						cols: [
							{ id: "keys", head: "Key" },
							{ id: "action", head: "Action", grow: 1 },
						],
						rows: group.rows.map((row, rowIndex) => ({
							id: String(rowIndex),
							cells: { keys: keySpans(row.keys), action: actionSpans(row) },
						})),
					}),
				],
				`g${index}`,
			),
		);
		const close = actionButton("Close", "close", { keys: "escape" });
		this.#native = {
			...col(
				[
					...sections,
					actionBar([
						close,
						null,
						text([
							span(
								getMenuSearchVimMode()
									? "? help   jk gg/G C-u d e y PgUp/PgDn"
									: "? help   ↑/↓ Home/End PgUp/PgDn",
								"dim",
							),
						]),
					]),
				],
				{ gap: "lg" },
			),
			scroll: this.#nativeScroll,
		};
		return this.#native;
	}

	/** The markdown reference, for a terminal that falls back to rows. */
	render(width: number): readonly string[] {
		this.#syncVimMode();
		this.#markdown ??= new Markdown(buildHotkeysMarkdown(this.#bindings, true), 1, 1, getMarkdownTheme());
		const footer = menuHintLines("Esc close · ? help", width, this.#help.vim);
		this.#viewport.setHeight(Math.max(1, this.getHeight() - 4 - footer.length));
		this.#viewport.setLines(this.#markdown.render(Math.max(1, width - 1)));
		return this.#help.render([...this.#viewport.render(width), ...footer], width);
	}

	navigationSnapshot(): unknown {
		return this.#viewport.navigationSnapshot();
	}

	restoreNavigation(snapshot: unknown): void {
		this.#viewport.restoreNavigation(snapshot);
		this.#keys.reset();
	}

	invalidate(): void {
		this.#native = undefined;
		this.#markdown = undefined;
		this.#viewport.invalidate();
	}

	handleInput(data: string): void {
		if (this.#help.handleInput(data)) {
			this.#keys.reset();
			return;
		}
		if (matchesSelectCancel(data)) {
			this.#onClose();
			return;
		}
		const action = this.#keys.read(data);
		if (!action || action === "pending" || !this.#viewport.handleMenuAction(action)) return;
		const by = menuScrollBy(action);
		if (!by) return;
		this.#nativeScroll = { by, n: (this.#nativeScroll?.n ?? 0) + 1 };
		if (this.#native) this.#native = { ...this.#native, scroll: this.#nativeScroll };
	}

	/** Close runs what Esc runs. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (event.type === "action" && event.act === "close") this.#onClose();
	}
}
