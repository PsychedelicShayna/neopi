import {signal,type KeyEvent } from "@oh-my-pi/pi-tui";
import type { TspScrollBy } from "@oh-my-pi/pi-wire";
import { getKeybindings, type KeybindingsManager } from "../../config/keybindings/keybindings";

const menuSearchVimMode = signal(false);

/** Follow the host's shared Vim preference for navigation and editing, including live changes. */
export function setMenuSearchVimMode(enabled: boolean): void {
	menuSearchVimMode.set(enabled);
}

export function getMenuSearchVimMode(): boolean {
	return menuSearchVimMode();
}

/** A normal-navigation intent. Focused text fields receive input before this reader. */
export type MenuNavAction =
	/** `j`/`k`, Down/Up. */
	| { kind: "move"; delta: -1 | 1 }
	/** `h`/`l`, Left/Right: pane switch, collapse/expand, reorder, or value adjust, per surface. */
	| { kind: "horizontal"; delta: -1 | 1 }
	/** `Ctrl-d`/`Ctrl-u`. */
	| { kind: "halfPage"; delta: -1 | 1 }
	/** PageDown/PageUp. */
	| { kind: "page"; delta: -1 | 1 }
	/** `gg`/`G`, Home/End. */
	| { kind: "boundary"; edge: "first" | "last" }
	/** `Ctrl-e`/`Ctrl-y`: the view moves one line, the selection does not. */
	| { kind: "scroll"; delta: -1 | 1 }
	/** Space: checkbox toggle or soft activation. */
	| { kind: "toggle" }
	/** Enter. */
	| { kind: "confirm" }
	/** Esc / Ctrl-c. */
	| { kind: "cancel" }
	/** Tab/Shift-Tab: next/previous tab, section, or focus region. */
	| { kind: "context"; delta: -1 | 1 }
	/** `/`: focus the surface's filter or search field. */
	| { kind: "search" };

/** Native scroll requests supported by the current wire protocol; half pages have no equivalent. */
export function menuScrollBy(action: MenuNavAction): TspScrollBy | undefined {
	switch (action.kind) {
		case "move":
		case "scroll":
			return action.delta < 0 ? "line-up" : "line-down";
		case "page":
			return action.delta < 0 ? "page-up" : "page-down";
		case "boundary":
			return action.edge === "first" ? "start" : "end";
		default:
			return undefined;
	}
}

/**
 * Resolves decoded input into {@link MenuNavAction}s for a surface in normal
 * navigation. Owns the `g` prefix of `gg`: a lone `g` reports `"pending"`, and
 * any key other than a second `g` cancels the prefix and resolves on its own.
 *
 * Hosts MUST route keys to a focused text field (filter, rename, form input)
 * before calling {@link read}, so printable keys type literally there.
 */
export class MenuKeyReader {
	#pendingG = false;
	readonly #keybindings: KeybindingsManager | undefined;

	/** Explicit hosts retain their binding registry; default readers follow the current global registry. */
	constructor(keybindings?: KeybindingsManager) {
		this.#keybindings = keybindings;
	}

	/** True while a `g` waits for its second key. */
	get pending(): boolean {
		return this.#pendingG;
	}

	/** Drop a pending prefix, e.g. when focus moves into a text field. */
	reset(): void {
		this.#pendingG = false;
	}

	read(data: KeyEvent): MenuNavAction | "pending" | undefined {
		if (data.kind === "release") return undefined;
		const prefixed = this.#pendingG;
		this.#pendingG = false;
		const vim = getMenuSearchVimMode();
		if (vim && (data.id === "g")) {
			if (prefixed) return { kind: "boundary", edge: "first" };
			this.#pendingG = true;
			return "pending";
		}
		const kb = this.#keybindings ?? getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) return { kind: "cancel" };
		if (kb.matches(data, "tui.select.confirm")) return { kind: "confirm" };
		if ((vim && (data.id === "shift+g")) || kb.matches(data, "tui.select.last"))
			return { kind: "boundary", edge: "last" };
		if (kb.matches(data, "tui.select.first")) return { kind: "boundary", edge: "first" };
		if (kb.matches(data, "tui.select.up") || (vim && ((data.id === "k") || (data.id === "shift+k"))))
			return { kind: "move", delta: -1 };
		if (kb.matches(data, "tui.select.down") || (vim && ((data.id === "j") || (data.id === "shift+j"))))
			return { kind: "move", delta: 1 };
		if (kb.matches(data, "tui.select.left") || (vim && ((data.id === "h") || (data.id === "shift+h"))))
			return { kind: "horizontal", delta: -1 };
		if (kb.matches(data, "tui.select.right") || (vim && ((data.id === "l") || (data.id === "shift+l"))))
			return { kind: "horizontal", delta: 1 };
		if ((vim || data.id !== "ctrl+u") && kb.matches(data, "tui.select.halfPageUp"))
			return { kind: "halfPage", delta: -1 };
		if ((vim || data.id !== "ctrl+d") && kb.matches(data, "tui.select.halfPageDown"))
			return { kind: "halfPage", delta: 1 };
		if (kb.matches(data, "tui.select.pageUp")) return { kind: "page", delta: -1 };
		if (kb.matches(data, "tui.select.pageDown")) return { kind: "page", delta: 1 };
		if ((vim || data.id !== "ctrl+y") && kb.matches(data, "tui.select.scrollUp"))
			return { kind: "scroll", delta: -1 };
		if ((vim || data.id !== "ctrl+e") && kb.matches(data, "tui.select.scrollDown"))
			return { kind: "scroll", delta: 1 };
		if (kb.matches(data, "tui.select.toggle")) return { kind: "toggle" };
		if (kb.matches(data, "tui.select.prevContext")) return { kind: "context", delta: -1 };
		if (kb.matches(data, "tui.select.nextContext")) return { kind: "context", delta: 1 };
		if (kb.matches(data, "tui.select.search")) return { kind: "search" };
		return undefined;
	}
}
