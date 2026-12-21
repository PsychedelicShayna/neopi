import { t } from "@oh-my-pi/pi-utils/i18n";
import { replaceTabs, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { getMenuSearchVimMode } from "./menu-navigation";

export const MENU_VIM_HINT = "hjkl gg/G C-u d e y";

/** Harness actions always win the space budget; motions are optional decoration. */
export function menuHintLines(harness: string, width: number, vim = MENU_VIM_HINT): string[] {
	if (width <= 0) return [];
	if (vim && !getMenuSearchVimMode()) vim = "↑↓ ←→ Home/End PgUp/PgDn";
	const actions = replaceTabs(harness);
	const actionWidth = visibleWidth(actions);
	const motionWidth = visibleWidth(vim);
	if (vim && actionWidth + motionWidth + 2 <= width) {
		return [actions + " ".repeat(width - actionWidth - motionWidth) + vim];
	}
	const lines: string[] = [];
	let current = "";
	for (const action of actions.split(" · ")) {
		const combined = current ? `${current} · ${action}` : action;
		if (visibleWidth(combined) <= width) {
			current = combined;
			continue;
		}
		if (current) lines.push(current);
		const wrapped = wrap(action, width);
		lines.push(...wrapped.slice(0, -1));
		current = wrapped.at(-1) ?? "";
	}
	if (current) lines.push(current);
	return lines;
}

export function menuHelpLines(vim = MENU_VIM_HINT, extra = ""): string[] {
	if (!getMenuSearchVimMode()) {
		return [
			t("overlays.menu_hints.navigation_title"),
			"",
			t("overlays.menu_hints.previous_next_row"),
			t("overlays.menu_hints.pane_navigation"),
			t("overlays.menu_hints.first_last_item"),
			t("overlays.menu_hints.page_navigation"),
			t("overlays.menu_hints.context_navigation"),
			t("overlays.menu_hints.search_select_return"),
			...(extra ? [extra] : []),
			"",
			t("tui.components.vim_help.return"),
		];
	}
	const explanations = [t("tui.components.vim_help.title"), ""];
	if (vim.includes("j") || vim.includes("k")) explanations.push(t("tui.components.vim_help.rows"));
	if (vim.includes("h") || vim.includes("l")) explanations.push(t("tui.components.vim_help.horizontal"));
	if (vim.includes("gg")) explanations.push(t("tui.components.vim_help.boundaries"));
	if (vim.includes("u") || vim.includes("d")) explanations.push(t("tui.components.vim_help.half_page"));
	if (vim.includes("e") || vim.includes("y")) explanations.push(t("tui.components.vim_help.scroll"));
	if (vim.includes("Pg") || vim.includes("gg")) explanations.push(t("tui.components.vim_help.page"));
	if (extra) explanations.push(extra);
	explanations.push("", t("tui.components.vim_help.return"));
	return explanations;
}

