/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The text prompts extensions and tools open: {@link HookInput} (one line,
 * optionally secret and timed) and {@link HookEditor} (multi-line, prompt
 * style for the ask tool's custom answers, an external editor).
 *
 * The title's first line heads the dialog; the rest is its detail. Both edit
 * their text through the field's `edit` events (the terminal's field widget
 * sends the same). With `tui.vimMode` the hook editor's box is a Vim box:
 * Escape first leaves Insert mode, and only a quiet Normal mode cancels.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	type Accessor,
	type JSXNode,
	type KeyEvent,
	onCleanup,
	type Signal,
	signal,
	type TextEdit,
	type UiNode,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { EditorTerm } from "@oh-my-pi/pi-tui/term/painters/editor";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { isSingleGrapheme } from "@oh-my-pi/pi-utils/graphemes";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizePaste } from "../../composer/draft-text";
import type { HookEditorOptions } from "../../../modes/view-model/overlays/hook-editor";
import {
	compactImageMarkers,
	formatVisionMarker,
	visionMarkerRanges,
} from "../../../modes/view-model/prompt/composer-attachments";
import { extractImagePastePathsFromText } from "../../../modes/view-model/prompt/custom-editor";
import { extractAtFilePrefix } from "../../../autocomplete/tokens";
import type { AutocompleteItem } from "../../composer/autocomplete";
import { CompletionPopup } from "../../composer/completion-popup";
import "../../styles/forms";
import "../../styles/panels/hook-dialogs";
import {
	ActionButton,
	applyEdit,
	applyMaskedEdit,
	feedField,
	maskSecret,
	maskedCursor,
	type LineValue,
} from "./common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import {
	appExternalEditorKeys,
	appFollowUpKeys,
	appInterruptKeys,
	matchesAnyKey,
	matchesAppInterrupt,
} from "../../../config/keybindings/matchers";
import { kbdOf } from "../../keys/hints";
import { type DialogVim, UndoHistory, VimEditor } from "../../composer/vim-editor";
import { keyTitle } from "../../styles/panels/common";

/** A title split into its heading line and the detail under it. */
function splitTitle(title: string): { head: string; detail?: string } {
	const newline = title.indexOf("\n");
	if (newline === -1) return { head: title };
	const detail = title.slice(newline + 1).trim();
	return { head: title.slice(0, newline), ...(detail ? { detail } : {}) };
}

/** The title as the terminal frame shows it: one line, whitespace runs collapsed. */
function frameTitle(title: string): string {
	return replaceTabs(title).replace(/\s+/g, " ").trim();
}

/** The cancel button, on the interrupt key (`app.interrupt`). */
function CancelButton(): JSXNode {
	const key = appInterruptKeys()[0] ?? "ctrl+c";
	const label = t("tui.components.loader.cancel");
	return <ActionButton id="cancel" label={label} title={`${label}  ${keyTitle(key)}`} keys={kbdOf(key)} />;
}

// ─── Hook input ─────────────────────────────────────────────────────────────

export interface HookInputOptions {
	/** Mask the typed text. */
	readonly secret?: boolean;
	/** Cancel after this many ms without typing. */
	readonly timeout?: number;
	/** The countdown ran out; the input cancels right after. */
	onTimeout?(): void;
}

export interface HookInputProps {
	readonly title: string;
	readonly placeholder?: string;
	readonly options?: HookInputOptions;
	onSubmit(value: string): void;
	onCancel(): void;
}

/** Mask of a secret value, one bullet per character. */
const mask = (text: string) => {
	let length = 0;
	for (const _ of text) length++;
	return "•".repeat(length);
};

export function HookInput(props: HookInputProps): JSXNode {
	const { head, detail } = splitTitle(props.title);
	const timeout = props.options?.timeout;
	const secret = props.options?.secret === true;
	const line = signal<LineValue>({ text: "", cursor: 0 });
	const remaining = signal(0);
	const generation = signal(0);
	const error = signal("");
	const history = new UndoHistory();
	let wordEnd = -1;
	let timer: Timer | undefined;
	let ticker: Timer | undefined;
	const stop = () => {
		clearTimeout(timer);
		clearInterval(ticker);
	};
	const restart = () => {
		if (timeout === undefined || timeout <= 0) return;
		stop();
		generation.set(untrack(generation) + 1);
		const deadline = Date.now() + timeout;
		const tick = () => remaining.set(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
		tick();
		ticker = setInterval(tick, 1000);
		ticker.unref?.();
		timer = setTimeout(() => {
			stop();
			props.options?.onTimeout?.();
			props.onCancel();
		}, timeout);
		timer.unref?.();
	};
	restart();
	onCleanup(stop);
	const undo = () => {
		wordEnd = -1;
		const before = history.undo(untrack(line));
		if (before) {
			line.set(before);
			error.set("");
			restart();
		}
	};
	let input: UiNode;
	const change = (edit: TextEdit) => {
		const current = untrack(line);
		const next = secret ? applyMaskedEdit(current, edit) : applyEdit(current, edit);
		if (!next) return;
		const word = !edit.paste && typedWord(edit);
		if (next.text !== current.text && !(word && edit.from === wordEnd)) history.push(current);
		wordEnd = word ? (secret ? maskedCursor(next.text, next.cursor) : next.cursor) : -1;
		line.set(next);
		error.set("");
		restart();
	};
	const submit = () => {
		const value = untrack(line).text;
		if (secret) line.set({ text: "", cursor: 0 });
		try {
			props.onSubmit(value);
		} catch (reason) {
			// A validator may quote its input. Never echo a secret back to either surface.
			error.set(
				secret ? t("status.chrome.error") : stripEscapes(reason instanceof Error ? reason.message : String(reason)),
			);
			restart();
		}
	};
	const submitKey = getKeybindings().keysFor("tui.input.submit")[0] ?? "enter";
	const placeholder = props.placeholder?.trim() ? props.placeholder : undefined;
	return (
		<col
			role="omp.overlay.hook-input"
			term={() => ({
				error: error(),
				title: frameTitle(`${props.title}${timeout !== undefined && timeout > 0 ? ` (${remaining()}s)` : ""}`),
			})}
			onKey={key => {
				if (key.kind === "release" || key.text) return false;
				if (key.id === "escape" || matchesAppInterrupt(key) || getKeybindings().matches(key, "tui.select.cancel"))
					props.onCancel();
				else if (getKeybindings().matches(key, "tui.editor.undo")) undo();
				else if (key.id === "enter" || getKeybindings().matches(key, "tui.input.submit")) submit();
				else return false;
				return true;
			}}
			onAction={act => {
				if (act === "submit") submit();
				else if (act === "cancel") props.onCancel();
			}}
		>
			<col key="head" role="omp.hook-input.head" gap="xs">
				<row key="line" align="baseline" gap="md">
					<text key="title" role="omp.hook-input.title" grow={1} wrap="word" spans={[{ t: head }]} />
					{timeout !== undefined && timeout > 0 && (
						<row key="timer" role="omp.hook-input.timer" title={t("overlays.hook_input.hook_input_timer_tip")}>
							{() => <elapsed key={String(generation())} format="short" age={-timeout} />}
						</row>
					)}
				</row>
				{detail && <text key="detail" role="omp.hook-input.detail" wrap="word" spans={[{ t: detail }]} />}
			</col>
			<col key="field" role="omp.hook-input.field" tone={() => (error() ? "error" : undefined)}>
				<col role="omp.form" gap="md">
					<col role="omp.form.field" gap="sm">
						<input
							prompt="> "
							placeholder={placeholder}
							sendable={false}
							text={() => (secret ? maskSecret(line().text) : line().text)}
							cursor={() => (secret ? maskedCursor(line().text, line().cursor) : line().cursor)}
							onUndo={undo}
							ref={node => {
								input = node;
							}}
							onPaste={paste => {
								// Wrapped keys must not acquire spaces at the line breaks.
								if (!/[\r\n]/.test(paste.text)) return false;
								feedField(input, { paste: { ...paste, text: paste.text.replace(/[\r\n]/g, "") } }, change);
								return true;
							}}
							onEdit={change}
						/>
						{() => (error() ? <text key="error" wrap="word" spans={[{ s: "error", t: error() }]} /> : null)}
					</col>
				</col>
			</col>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<CancelButton />
				<ActionButton
					id="submit"
					label={t("tui.ask.submit")}
					title={`${t("tui.ask.submit")}  ${keyTitle(submitKey)}`}
					tone="accent"
					keys={kbdOf(submitKey)}
				/>
			</row>
		</col>
	);
}

// ─── Hook editor ────────────────────────────────────────────────────────────

/** A Vim layer over the box's `line`, in the start mode. */
function vimBox(line: Signal<LineValue>, dialog: DialogVim, history: UndoHistory): VimEditor {
	const vim = new VimEditor({
		text: () => line().text,
		cursor: () => line().cursor,
		set: (text, cursor) => line.set({ text, cursor }),
		history,
		recordsUndo: true,
		...dialog,
	});
	vim.begin();
	return vim;
}

/** The native field's mode label: Tern forwards the keys of a Vim command mode instead of typing them. */
function vimLabel(vim: VimEditor | undefined): string | undefined {
	switch (vim?.mode()) {
		case "normal":
			return "NORMAL";
		case "visual":
		case "visual-line":
			return "VISUAL";
		case "replace":
			return "REPLACE";
		default:
			return undefined;
	}
}

/** The terminal look of a Vim box: an underline caret in Insert, a block in Normal, the Visual selection. */
function vimTerm(vim: VimEditor): EditorTerm {
	const typing = vim.mode() === "insert" || vim.mode() === "replace";
	return {
		caret: typing ? "underline" : "block",
		caretEnd: typing ? "bar" : "block",
		selection: vim.selection(),
	};
}

/** Editor rows when the caller sets no height. */
const DEFAULT_MAX_LINES = 18;
function typedWord(field: TextEdit): boolean {
	return (
		field.from === field.to &&
		field.cursor === field.from + field.text.length &&
		/^\S/u.test(field.text) &&
		isSingleGrapheme(field.text)
	);
}

/** `edit` with a deletion that reaches into an attached image's marker widened to the whole marker. */
function widenOverMarkers(edit: TextEdit, text: string, images: number): TextEdit {
	if (edit.text !== "" || edit.from >= edit.to) return edit;
	let { from, to } = edit;
	for (const range of visionMarkerRanges(text, images)) {
		if (range.from < to && range.to > from) {
			from = Math.min(from, range.from);
			to = Math.max(to, range.to);
		}
	}
	return from === edit.from && to === edit.to ? edit : { ...edit, from, to, cursor: from };
}

export interface HookEditorProps {
	readonly title: string;
	readonly prefill?: string;
	readonly options?: HookEditorOptions;
	/** The terminal draws its own caret (no caret glyph in the text). */
	readonly terminalCursor?: Accessor<boolean>;
	/** Vim editing in the box (`tui.vimMode`): the start mode and the clipboard registers. */
	readonly vim?: DialogVim;
	onSubmit(value: string, images?: readonly ImageContent[]): void;
	onCancel(draft: string, images?: readonly ImageContent[]): void;
	/** A nested editor may cancel its entire parent draft on app.interrupt. */
	onInterrupt?(): void;
}

/** Attach images (clipboard pastes) and replace the text from outside. */
export interface HookEditorHandle {
	setText(text: string): void;
	/** Insert `text` at the caret. */
	paste(text: string): void;
	/**
	 * Attach `image`; returns its `[Image #N, WxH]` marker for the caller to deliver (see {@link paste}),
	 * or undefined when the prompt did not opt into images (`acceptImages`) or has closed.
	 */
	attachImage(image: ImageContent, dims?: { readonly width: number; readonly height: number }): string | undefined;
}

export function HookEditor(props: HookEditorProps & { readonly ref?: (handle: HookEditorHandle) => void }): JSXNode {
	const options = props.options ?? {};
	const prompt = options.promptStyle === true;
	const saveOnEscape = prompt && options.saveOnEscape === true;
	let jump: "forward" | "backward" | undefined;
	const question = options.question;
	const { head, detail } = splitTitle(props.title);
	const initial = replaceTabs(props.prefill ?? "");
	const line = signal<LineValue>({ text: initial, cursor: initial.length });
	const images = signal<readonly ImageContent[]>(options.images ?? []);
	const history = new UndoHistory();
	const vim = props.vim && vimBox(line, props.vim, history);
	let wordEnd = -1;
	/** Group consecutive typed word characters; replacements, caret moves and Vim break the run. */
	const edit = (next: LineValue, field?: TextEdit) => {
		const before = untrack(line);
		const word = !vim && field && typedWord(field);
		if (next.text !== before.text && !(word && field.from === wordEnd)) history.push(before);
		wordEnd = word ? next.cursor : -1;
		line.set(next);
		vim?.edited(before);
	};
	let open = true;
	onCleanup(() => {
		open = false;
	});
	let editingExternal = false;
	const insertPaste = (value: string) => {
		if (!open) return;
		value = sanitizePaste(value);
		const { text, cursor } = untrack(line);
		edit({ text: text.slice(0, cursor) + value + text.slice(cursor), cursor: cursor + value.length });
	};
	props.ref?.({
		setText: text => {
			if (!open) return;
			const value = replaceTabs(text);
			edit({ text: value, cursor: value.length });
		},
		paste: insertPaste,
		attachImage: (image, dims) => {
			if (!options.acceptImages || !open) return undefined;
			const next = [...untrack(images), image];
			images.set(next);
			return formatVisionMarker("image", next.length, dims);
		},
	});
	/** The text and the images its markers still reference, renumbered by appearance (path pastes land out of order). */
	const value = (): { text: string; images: readonly ImageContent[] } => {
		const text = untrack(line).text;
		const attached = untrack(images);
		const compacted = compactImageMarkers(text, attached.length, { byAppearance: true });
		return compacted
			? { text: compacted.text, images: compacted.keep.map(i => attached[i]!) }
			: { text, images: attached };
	};
	const submit = () => {
		const { text, images } = value();
		if (options.requireText && !text.trim()) return;
		props.onSubmit(text, images);
	};
	const cancel = () => {
		const { text, images } = value();
		props.onCancel(text, images);
	};
	/** With `acceptImages`: an empty paste (image-only clipboard) and a paste of image paths attach images. */
	const pasteImages = (text: string): boolean => {
		if (!options.acceptImages) return false;
		if (text === "") {
			void options.onPasteImage?.();
			return options.onPasteImage !== undefined;
		}
		const paths = extractImagePastePathsFromText(text);
		if (!paths || !options.onPasteImagePath) return false;
		for (const path of paths) void options.onPasteImagePath(path);
		return true;
	};
	// `@` paths, from the composer's completion source: a popup under the caret, the selected path's rest as ghost text.
	const provider = options.autocomplete;
	const completion = signal<{
		readonly items: readonly AutocompleteItem[];
		readonly prefix: string;
		readonly selected: number;
		readonly at: LineValue;
	} | null>(null);
	let request: AbortController | undefined;
	const closeCompletion = () => {
		request?.abort();
		request = undefined;
		if (untrack(completion)) completion.set(null);
	};
	const position = ({ text, cursor }: LineValue) => {
		const above = text.slice(0, cursor).split("\n");
		return { lines: text.split("\n"), line: above.length - 1, col: above.at(-1)!.length, before: above.at(-1)! };
	};
	const complete = async () => {
		closeCompletion();
		const at = untrack(line);
		const { lines, line: row, col, before } = position(at);
		if (!provider || (vim && vim.mode() !== "insert") || extractAtFilePrefix(before) === null) return;
		const controller = new AbortController();
		request = controller;
		const show = (result: { readonly items: readonly AutocompleteItem[]; readonly prefix: string } | null) => {
			if (request !== controller || untrack(line) !== at) return;
			const selected = untrack(completion)?.selected ?? 0;
			completion.set(
				result?.items.length
					? {
							items: result.items,
							prefix: result.prefix,
							selected: Math.min(selected, result.items.length - 1),
							at,
						}
					: null,
			);
		};
		show(await provider.getSuggestions(lines, row, col, controller.signal, show));
	};
	const acceptCompletion = (index: number) => {
		const open = untrack(completion);
		const item = open?.items[index];
		closeCompletion();
		if (!provider || !open || !item || untrack(line) !== open.at) return;
		const { lines, line: row, col } = position(open.at);
		const result = provider.applyCompletion(lines, row, col, item, open.prefix);
		let cursor = result.cursorCol;
		for (let i = 0; i < result.cursorLine; i++) cursor += result.lines[i]!.length + 1;
		edit({ text: result.lines.join("\n"), cursor });
		result.onApplied?.();
		// A directory keeps completing into itself; a file's trailing space ends the token and closes it.
		void complete();
	};
	const completionKey = (key: KeyEvent): boolean => {
		const open = untrack(completion);
		if (!open || key.kind === "release") return false;
		const bindings = getKeybindings();
		const count = open.items.length;
		if (bindings.matches(key, "tui.select.cancel")) closeCompletion();
		else if (bindings.matches(key, "tui.select.up"))
			completion.set({ ...open, selected: (open.selected + count - 1) % count });
		else if (bindings.matches(key, "tui.select.down"))
			completion.set({ ...open, selected: (open.selected + 1) % count });
		else if (bindings.matches(key, "tui.input.tab") || bindings.matches(key, "tui.input.submit"))
			acceptCompletion(open.selected);
		else return false;
		return true;
	};
	const ghost = (): string | undefined => {
		const open = completion();
		const item = open?.items[open.selected];
		const { text, cursor } = line();
		if (!item || (cursor < text.length && text[cursor] !== "\n") || !item.value.startsWith(open.prefix))
			return undefined;
		return item.value.slice(open.prefix.length) || undefined;
	};
	const external = async () => {
		if (!open || editingExternal || !options.externalEditor) return;
		const before = untrack(line);
		editingExternal = true;
		try {
			const edited = await options.externalEditor(before.text);
			if (open && edited !== null && untrack(line).text === before.text)
				edit({ text: edited, cursor: edited.length });
		} finally {
			editingExternal = false;
		}
	};
	const placeholder = () =>
		t(
			prompt
				? "overlays.hook_editor.hook_editor_answer_placeholder"
				: "overlays.hook_editor.hook_editor_placeholder",
		);
	const externalKey = appExternalEditorKeys()[0] ?? "ctrl+g";
	// Ctrl+Q leads: Ctrl+Enter does not reach every terminal (#1903).
	const followUpKeys = appFollowUpKeys();
	const followUpKey = followUpKeys.includes("ctrl+q") ? "ctrl+q" : (followUpKeys[0] ?? "ctrl+q");
	const flatQuestion = question === undefined ? undefined : replaceTabs(question.replace(/\r\n?/g, "\n"));
	return (
		<col
			role="omp.overlay.hook-editor"
			term={() => ({
				title: frameTitle(flatQuestion !== undefined ? `${props.title}: ${flatQuestion}` : head),
				detail: flatQuestion === undefined ? detail : undefined,
				prompt,
				saveOnEscape,
				escapeBack: options.escapeBack,
				caret: !(props.terminalCursor?.() ?? false),
			})}
			onKey={key => {
				if (key.kind === "release" || key.text) return false;
				if (key.id === "escape" && saveOnEscape) submit();
				else if (key.id === "escape" || matchesAppInterrupt(key)) cancel();
				else if (matchesAnyKey(key, appFollowUpKeys()) || (prompt && key.id === "enter")) submit();
				else if (matchesAnyKey(key, appExternalEditorKeys())) void external();
				else if (key.id === "enter" && !prompt) {
					const { text, cursor } = untrack(line);
					edit({ text: `${text.slice(0, cursor)}\n${text.slice(cursor)}`, cursor: cursor + 1 });
				} else return false;
				return true;
			}}
			onAction={act => {
				if (act === "submit") submit();
				else if (act === "cancel") cancel();
				else if (act === "external") void external();
			}}
		>
			<col key="head" role="omp.hook-editor.head" gap="xs">
				{flatQuestion !== undefined
					? [
							<text
								key="eyebrow"
								role="omp.hook-editor.eyebrow"
								wrap="none"
								truncate="end"
								spans={[{ t: head }]}
							/>,
							<md key="question" role="omp.ask.question" text={flatQuestion} />,
						]
					: [
							<text key="title" role="omp.hook-editor.title" wrap="word" spans={[{ t: head }]} />,
							detail && <text key="detail" role="omp.hook-editor.detail" wrap="word" spans={[{ t: detail }]} />,
						]}
			</col>
			<col role={prompt ? "omp.hook-editor.line" : "omp.hook-editor.field"}>
				<editor
					key="input"
					text={() => line().text}
					cursor={() => line().cursor}
					sendable={false}
					maxLines={options.maxHeight ?? DEFAULT_MAX_LINES}
					onPaste={paste => pasteImages(paste.text)}
					placeholder={() => (line().text === "" ? [{ t: placeholder() }] : undefined)}
					onEdit={event => {
						const current = untrack(line);
						const text = event.paste ? sanitizePaste(event.text) : event.text;
						const change = text === event.text ? event : { ...event, text, cursor: event.from + text.length };
						const next = applyEdit(current, widenOverMarkers(change, current.text, untrack(images).length));
						if (!next) return;
						edit(next, event);
						void complete();
					}}
					// An open completion takes its keys first, then Vim: Escape closes the popup, then
					// leaves Insert mode, before the dialog cancels on it.
					onKey={key => {
						if (key.kind === "release") return false;
						if (props.onInterrupt && !key.text && matchesAppInterrupt(key)) {
							props.onInterrupt();
							return true;
						}
						if (completionKey(key)) return true;
						const handled = vim?.handle(key) ?? false;
						if (vim && vim.mode() !== "insert") closeCompletion();
						if (handled) return true;
						const direction = jump;
						jump = undefined;
						if (direction && key.text) {
							const { text, cursor } = untrack(line);
							const at =
								direction === "forward"
									? text.indexOf(key.text, cursor + 1)
									: cursor > 0
										? text.lastIndexOf(key.text, cursor - 1)
										: -1;
							if (at >= 0) edit({ text, cursor: at });
							return true;
						}
						if (key.text) return false;
						const bindings = getKeybindings();
						if (bindings.matches(key, "tui.editor.jumpForward")) jump = "forward";
						else if (bindings.matches(key, "tui.editor.jumpBackward")) jump = "backward";
						return jump !== undefined;
					}}
					ghost={ghost}
					onUndo={() => {
						wordEnd = -1;
						if (vim) vim.undo();
						else {
							const before = history.undo(untrack(line));
							if (before) line.set(before);
						}
					}}
					mode={() => vimLabel(vim)}
					anchor={() => vim?.anchorOffset() ?? undefined}
					term={() => (vim ? vimTerm(vim) : undefined)}
				/>
				{() => {
					const open = completion();
					if (!open) return null;
					// The typed part of the token's last path segment, lowercased: marked on the rows.
					const typed = open.prefix.replace(/^@"?/, "");
					return (
						<CompletionPopup
							items={open.items}
							selected={open.selected}
							mark={typed.slice(typed.lastIndexOf("/") + 1).toLowerCase()}
							caret="input"
							maxLines={10}
							term={{ columns: [32, 32] }}
							onPick={acceptCompletion}
						/>
					);
				}}
			</col>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				{options.externalEditor && (
					<ActionButton
						id="external"
						label={t("overlays.hook_editor.hook_editor_open_editor")}
						title={`${t("overlays.hook_editor.hook_editor_external_tip")}  ${keyTitle(externalKey)}`}
						keys={kbdOf(externalKey)}
					/>
				)}
				<spacer grow={1} />
				{options.escapeBack ? (
					<ActionButton id="cancel" label={t("overlays.hook_editor.hook_editor_back")} keys={["escape"]} />
				) : (
					<ActionButton
						id="cancel"
						label={t("tui.components.loader.cancel")}
						keys={kbdOf(prompt && !saveOnEscape ? "escape" : (appInterruptKeys()[0] ?? "ctrl+c"))}
					/>
				)}
				<ActionButton
					id="submit"
					label={saveOnEscape ? t("overlays.hook_editor.note_save") : t("tui.ask.submit")}
					title={
						saveOnEscape
							? t("overlays.hook_editor.note_save")
							: prompt
								? `${t("tui.ask.submit")}  ${keyTitle("enter")} · ${t("overlays.hook_editor.hook_editor_new_line")}  ${keyTitle("shift+enter")}`
								: `${t("tui.ask.submit")}  ${keyTitle(followUpKey)} · ${t("overlays.hook_editor.hook_editor_new_line")}  ${keyTitle("enter")}`
					}
					tone="accent"
					keys={kbdOf(saveOnEscape ? "escape" : prompt ? "enter" : followUpKey)}
				/>
			</row>
		</col>
	);
}
