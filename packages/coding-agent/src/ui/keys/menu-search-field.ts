import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { UndoHistory, VimEditor } from "../composer/vim-editor";
import { editLine, type LineState, snapLineCursor } from "../overlays/settings/line-edit";
import { getMenuSearchVimMode } from "./menu-navigation";

/** A draft previews only valid patterns. Enter commits it; leaving discards edits. */
export class MenuSearchField {
	#line: LineState = { text: "", cursor: 0 };
	#confirmed = "";
	#preview = "";
	#focused = false;
	#vim?: VimEditor;

	get value(): string {
		return this.#line.text;
	}
	get cursor(): number {
		return this.#line.cursor;
	}
	get focused(): boolean {
		return this.#focused;
	}
	get vimMode() {
		return this.#vim?.mode() ?? "insert";
	}
	#draftHistory?: UndoHistory;
	undoDraft(): void {
		if (!this.#focused) return;
		if (this.#vim) {
			this.#vim.undo();
			return;
		}
		const prior = this.#draftHistory?.undo(this.#line);
		if (prior) this.#edit(prior.text, prior.cursor);
	}
	get query(): string {
		return this.#preview;
	}

	#edit(text: string, cursor: number): void {
		const value = text.replace(/[\r\n]/g, "");
		this.#line = { text: value, cursor: Math.max(0, Math.min(cursor, value.length)) };
		if (!compileMenuRegex(value)?.error) this.#preview = value;
	}

	/** Apply a native edit or paste to the focused transaction without committing it. */
	replaceDraft(line: LineState, recordUndo = false): void {
		if (!this.#focused) return;
		const before = this.#line;
		this.#edit(line.text, snapLineCursor(line.text, line.cursor));
		if (this.#vim) this.#vim.edited(before);
		else if (recordUndo && before.text !== this.value) (this.#draftHistory ??= new UndoHistory()).push(before);
	}

	focus(): void {
		this.#draftHistory = undefined;
		this.#focused = true;
		this.#vim = undefined;
	}

	/** A pointer selection accepts the visible preview; Back cancels the current layer. */
	acceptPreview(): void {
		this.#confirmed = this.#preview;
		this.#leave();
	}

	back(): boolean {
		if (!this.#focused && !this.#confirmed) return false;
		if (!this.#focused) this.#confirmed = "";
		this.#leave();
		return true;
	}

	#leave(): void {
		this.#focused = false;
		this.#vim = undefined;
		this.#edit(this.#confirmed, this.#confirmed.length);
	}

	/** Modeless filters edit immediately without taking arrows or application chords from the list. */
	handleDirect(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (key.id === "escape") {
			if (!this.value) return false;
			this.#confirmed = "";
			this.#leave();
			return true;
		}
		if (key.text && !/[\x00-\x1f\x7f]/.test(key.text)) {
			this.#edit(
				this.value.slice(0, this.cursor) + key.text + this.value.slice(this.cursor),
				this.cursor + key.text.length,
			);
		} else if (key.id === "backspace" || key.id === "ctrl+w" || key.id === "ctrl+u") {
			const next = editLine(this.#line, key);
			if (!next) return false;
			this.#edit(next.text, next.cursor);
		} else return false;
		this.#confirmed = this.#preview;
		return true;
	}

	/** Offer keys before menu motions. Printable remaps remain literal in Insert. */
	handle(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const bindings = getKeybindings();
		const cancel = key.id === "escape" || (!key.text && bindings.matches(key, "tui.select.cancel"));
		if (!this.#focused) {
			if (!cancel || !this.#confirmed) return false;
			this.#confirmed = "";
			this.#leave();
			return true;
		}
		if (!getMenuSearchVimMode()) this.#vim = undefined;
		else if (!this.#vim) {
			this.#vim = new VimEditor({
				text: () => this.value,
				cursor: () => this.cursor,
				set: (text, cursor) => this.#edit(text, cursor),
				history: (this.#draftHistory ??= new UndoHistory()),
			});
			this.#vim.begin();
		}
		if (key.id === "ctrl+c") {
			this.#confirmed = "";
			this.#leave();
		} else if (key.id === "enter" || (!key.text && bindings.matches(key, "tui.select.confirm"))) {
			if (!compileMenuRegex(this.value)?.error) {
				this.#confirmed = this.value;
				this.#leave();
			}
		} else if (cancel && (!this.#vim || this.#vim.mode() === "normal")) this.#leave();
		else if (!this.#vim?.handle(key)) {
			const before = this.#line;
			const next =
				key.text && !/[\x00-\x1f\x7f]/.test(key.text)
					? {
							text: this.value.slice(0, this.cursor) + key.text + this.value.slice(this.cursor),
							cursor: this.cursor + key.text.length,
						}
					: editLine(before, key);
			if (next) {
				this.#edit(next.text, next.cursor);
				this.#vim?.edited(before);
			}
		}
		return true;
	}

	navigationSnapshot() {
		return { value: this.value, query: this.#confirmed, focused: this.focused, cursor: this.cursor };
	}

	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as Partial<ReturnType<MenuSearchField["navigationSnapshot"]>>;
		if (typeof state.value !== "string" || typeof state.query !== "string") return;
		this.#confirmed = state.query;
		this.#leave();
		if (state.focused) {
			this.focus();
			this.#edit(state.value, snapLineCursor(state.value, state.cursor ?? state.value.length));
		}
	}
}
