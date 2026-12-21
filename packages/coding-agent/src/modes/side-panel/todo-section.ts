import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TodoPhase } from "../../tools/details/todo";
import { todoWindow } from "../../ui/dock/todo";
import { todoHudRows } from "../../ui/styles/dock/todo";
import type { SidePanelViewSection } from "../controllers/side-panel-controller";

/** Todo state the section renders, forwarded by `InteractiveMode#renderTodoList`. */
export interface TodoSectionState {
	readonly phases: readonly TodoPhase[];
	readonly activeDescs: readonly string[];
	/** The shared HUD dismissal: a dismissed list renders nothing in either form. */
	readonly hidden: boolean;
}

/**
 * The todo list as a side-panel section. Always expanded — the panel's
 * document scroll reaches every row — and empty (so the panel shows its
 * placeholder, not a bare title) when hidden or when no phase has tasks.
 * Like the HUD it mirrors, it requests no render of its own: every caller of
 * `InteractiveMode#renderTodoList` already requests one, so a burst of
 * updates costs one frame request, not one per rebuild.
 */
export class TodoSection implements SidePanelViewSection {
	readonly id = "todo";
	readonly title = "TODO";
	readonly order = 10;
	collapsed?: boolean;
	#state: TodoSectionState = { phases: [], activeDescs: [], hidden: false };

	readonly content = (width: number): readonly string[] => {
		const state = this.#state;
		if (state.hidden) return [];
		const view = todoWindow(state.phases, true, state.activeDescs);
		return view ? todoHudRows(currentTheme(), view, width, false) : [];
	};

	/** Store the state the next frame renders; the caller requests that frame. */
	update(state: TodoSectionState): void {
		this.#state = state;
	}
}
