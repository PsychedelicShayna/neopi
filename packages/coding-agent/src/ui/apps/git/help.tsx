/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The git app's keyboard-shortcuts sheet (`?`): one `section` per group with
 * a two-column hotkeys `table` (key cells carry the `key` span token so a Tern
 * terminal draws keycaps), then a `Close esc` action. The terminal draws it
 * as a titled list of `keys  description` rows (`omp.app.git.help` look).
 */
import { type Accessor, type JSXNode, type KeyEvent, nativeRendering, signal, type Signal } from "@oh-my-pi/pi-tui";
import type { TspScrollBy, TspSpan } from "@oh-my-pi/pi-wire";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { getMenuSearchVimMode, MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import "../../styles/apps/git/help";
import "../../styles/overlays/bare-sheet";
import { formatKey } from "../../keys/format";
import { ActionButton } from "../../overlays/panels/common";
import { formatKeyHint } from "../../keys/hints";
import type { SheetAttributes } from "../../overlays/sheet";

/** One shortcut: its keys (`alt+down`) and what it does. */
export interface GitShortcut {
	readonly keys: readonly string[];
	readonly label: string;
}

/** A titled group of shortcuts. */
export interface GitShortcutGroup {
	readonly title: string;
	readonly rows: readonly GitShortcut[];
}

/** Every shortcut of the git app, grouped as the sheet lists them. */
const GROUPS: readonly GitShortcutGroup[] = [
	{
		title: "cli.commands.git.help.move",
		rows: [
			{ keys: ["up", "down"], label: "cli.commands.git.help.row" },
			{ keys: ["left", "right"], label: "cli.commands.git.help.choosePane" },
			{ keys: ["enter"], label: "cli.commands.git.help.openFile" },
			{ keys: ["tab"], label: "cli.commands.git.help.switchPane" },
			{ keys: ["]", "["], label: "cli.commands.git.help.file" },
			{ keys: ["alt+down", "alt+up"], label: "cli.commands.git.help.change" },
			{ keys: ["home", "end"], label: "cli.commands.git.help.firstLast" },
			{ keys: ["pageUp", "pageDown"], label: "cli.commands.git.help.page" },
			{ keys: ["alt+left", "alt+right"], label: "cli.commands.git.help.foldPan" },
			{ keys: ["/"], label: "cli.commands.git.help.search" },
		],
	},
	{
		title: "cli.commands.git.help.stage",
		rows: [
			{ keys: ["space"], label: "cli.commands.git.help.stageRow" },
			{ keys: ["s", "u"], label: "cli.commands.git.help.stageChanges" },
			{ keys: ["shift+up", "shift+down"], label: "cli.commands.git.help.selectLines" },
			{ keys: ["x"], label: "cli.commands.git.help.discardChanges" },
			{ keys: ["delete"], label: "cli.commands.git.help.discardFile" },
		],
	},
	{
		title: "cli.commands.git.help.view",
		rows: [
			{ keys: ["v"], label: "cli.commands.git.help.cycleView" },
			{ keys: ["1", "2", "3", "4"], label: "cli.commands.git.help.chooseView" },
			{ keys: ["w"], label: "cli.commands.git.help.wrap" },
			{ keys: ["b"], label: "cli.commands.git.help.whitespace" },
			{ keys: ["t"], label: "cli.commands.git.help.paths" },
			{ keys: ["r"], label: "cli.commands.git.help.refresh" },
		],
	},
	{
		title: "cli.commands.git.help.commit",
		rows: [
			{ keys: ["c"], label: "cli.commands.git.help.writeCommit" },
			{ keys: ["escape"], label: "cli.commands.git.help.leaveField" },
			{ keys: ["q"], label: "cli.commands.git.help.quit" },
		],
	},
];

const VIM_GROUPS: typeof GROUPS = [
	...GROUPS,
	{
		title: "cli.commands.git.help.vim",
		rows: [
			{ keys: ["j", "k"], label: "cli.commands.git.help.row" },
			{ keys: ["h", "l"], label: "cli.commands.git.help.choosePane" },
			{ keys: ["g", "shift+g"], label: "cli.commands.git.help.vimFirstLast" },
			{ keys: ["ctrl+u", "ctrl+d"], label: "cli.commands.git.help.halfPage" },
			{ keys: ["ctrl+y", "ctrl+e"], label: "cli.commands.git.help.scroll" },
		],
	},
];

function shortcutGroups(): typeof GROUPS {
	return getMenuSearchVimMode() ? VIM_GROUPS : GROUPS;
}

/** Keys that close the sheet. */
const CLOSE_KEYS: Readonly<Record<string, true>> = { "ctrl+c": true, left: true, "?": true, "shift+/": true, escape: true, q: true };

/** Whether `key` closes the help sheet (`?`, escape, `q`). */
export function closesGitHelp(key: KeyEvent): boolean {
	return key.kind !== "release" && (CLOSE_KEYS[key.id] === true || key.text === "?" || (getMenuSearchVimMode() && key.id === "h"));
}

/**
 * The sheet's `overlay` attributes: Tern's large titled sheet, or in terminal
 * rows the bare help text over four fifths of the `columns`.
 */
export function gitHelpSheet(native: boolean, columns: Accessor<number>): SheetAttributes {
	return native
		? { anchor: "center", size: "lg", modal: true, role: "omp.overlay.hotkeys", head: t("cli.commands.git.shortcuts") }
		: {
				anchor: "center",
				modal: true,
				role: "omp.sheet.bare",
				term: () => ({ width: Math.floor(columns() * 0.8) }),
			};
}

/** Props of {@link GitHelp}. */
export interface GitHelpProps {
	readonly offset?: Signal<number>;
	onClose(): void;
}

/**
 * Keycap glyphs of `keys` (`⌥↓` on macOS, `Alt+↓` elsewhere): unicode keycaps
 * in terminal rows, the theme's own glyphs where Tern draws the sheet.
 */
const keySpans = (keys: readonly string[], native: boolean): TspSpan[] =>
	keys.map(key => ({
		s: "key",
		t: native ? formatKeyHint(key) : formatKey(key, { preset: "unicode", platform: process.platform }),
	}));

/** The shortcuts sheet (see the module docs). */
export function GitHelp(props: GitHelpProps): JSXNode {
	const native = nativeRendering();
	const offset = props.offset ?? signal(0);
	const keys = new MenuKeyReader();
	const scroll = signal<{ by: TspScrollBy; n: number } | undefined>(undefined);
	let page = 1;
	let limit = 0;
	const viewport = (total: number, height: number) => {
		page = Math.max(1, height);
		limit = Math.max(0, total - page);
		return Math.min(offset(), limit);
	};
	return (
		<col
			role="omp.app.git.help"
			gap="lg"
			scroll={scroll}
			term={() => ({ title: t("cli.commands.git.shortcuts"), hint: t("cli.commands.git.help.back", { key: formatKeyHint("escape") }), viewport })}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
			onKey={key => {
				if (key.kind === "release") return false;
				const action = keys.read(key);
				if (action === "pending") return true;
				if (closesGitHelp(key) || action?.kind === "cancel" || (action?.kind === "horizontal" && action.delta < 0)) {
					props.onClose();
					return true;
				}
				const by = action && menuScrollBy(action);
				if (by) scroll.update(previous => ({ by, n: (previous?.n ?? 0) + 1 }));
				if (action?.kind === "boundary") offset.set(action.edge === "first" ? 0 : limit);
				else if (action?.kind === "move" || action?.kind === "scroll" || action?.kind === "page" || action?.kind === "halfPage") {
					const step = action.kind === "page" ? page : action.kind === "halfPage" ? Math.max(1, Math.floor(page / 2)) : 1;
					offset.update(top => Math.max(0, Math.min(limit, Math.min(limit, top) + action.delta * step)));
				}
				return true;
			}}
		>
			{() => shortcutGroups().map(group => (
				<section key={group.title} head={t(group.title)} role="omp.hotkeys.group">
					<table
						role="omp.hotkeys.table"
						cols={[
							{ id: "keys", head: t("cli.commands.git.help.keys") },
							{ id: "does", head: t("cli.commands.git.help.action"), grow: 1 },
						]}
						rows={group.rows.map((row, index) => ({
							id: String(index),
							cells: { keys: keySpans(row.keys, native), does: t(row.label) },
						}))}
					/>
				</section>
			))}
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton id="close" label={t("cli.commands.git.close")} title={t("cli.commands.git.tooltip.close", { key: formatKeyHint("escape") })} keys={["escape"]} />
			</row>
		</col>
	);
}
