/**
 * The log viewer's screen state: the entries (see {@link LogEntries}), the
 * filter field, the status line, whether older history is loading, and the
 * terminal frame the list scrolls in. Every key, pointer and native event
 * runs through here; `version` changes whenever anything shown changes.
 */
import { type KeyEvent, type Accessor, type Reactive, signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { getMenuSearchVimMode, MenuKeyReader } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import { menuHintLines } from "../../keys/menu-hints";
import { ViewerFrameModel } from "../viewer-frame";
import { LOG_CHUNK, LogEntries, logCopyPayload } from "./entries";

/** Wheel notches scroll this many rows. */
const WHEEL_ROWS = 3;

/** Host capabilities: the clipboard and older history. */
export interface LogViewerDeps {
	copyToClipboard(text: string): void;
	hasOlderLogs?(): boolean;
	loadOlderLogs?(): Promise<string>;
}

export interface LogViewerOptions {
	/** Recent log text (JSON lines, oldest first). */
	readonly logs: string;
	readonly deps: LogViewerDeps;
	/** Screen rows the terminal frame fills. */
	readonly terminalRows: Reactive<number>;
	/** When this process started (default: from its uptime). */
	readonly processStartMs?: number;
	readonly processPid?: number;
	onExit(): void;
	onStatus?(message: string): void;
	onError?(message: string): void;
}

/** A log line as display text (controls dropped, tabs expanded). */
export function displayLine(line: string): string {
	return replaceTabs(stripControl(line));
}

export class LogViewerModel {
	readonly entries: LogEntries;
	readonly frame: ViewerFrameModel;
	readonly #options: LogViewerOptions;
	readonly #version = signal(0);
	readonly #search = new MenuSearchField();
	readonly #keys = new MenuKeyReader();
	#help = false;
	#status: string | undefined;
	#loading = false;
	/** Row index of each body line of the last terminal frame. */
	#bodyRows: (number | undefined)[] = [];

	constructor(options: LogViewerOptions) {
		this.#options = options;
		this.entries = new LogEntries(options.logs, {
			processStartMs: options.processStartMs ?? Date.now() - process.uptime() * 1000,
			processPid: options.processPid ?? process.pid,
			hasOlderLogs: options.deps.hasOlderLogs && (() => options.deps.hasOlderLogs!()),
			loadOlderLogs: options.deps.loadOlderLogs && (() => options.deps.loadOlderLogs!()),
		});
		this.frame = new ViewerFrameModel({
			title: () => t("cli.commands.debug.logs.title"),
			height: options.terminalRows,
			headerRows: 2,
			footerRows: 2,
			minimumBodyRows: 3,
			content: context => this.#frameContent(context.contentWidth),
		});
	}

	/** Changes whenever what the viewer shows changes. */
	readonly version: Accessor<number> = () => this.#version();

	get filter(): string {
		this.#version();
		return this.#search.value;
	}

	get status(): string | undefined {
		this.#version();
		return this.#status;
	}

	get loading(): boolean {
		this.#version();
		return this.#loading;
	}

	#changed(): void {
		this.#version.update(n => n + 1);
	}

	/** Run `change`, clearing the status line first. */
	#act(change: () => void): true {
		this.#status = undefined;
		change();
		this.#changed();
		return true;
	}

	navigationSnapshot() {
		return {
			model: this.entries.navigationSnapshot(),
			search: this.#search.navigationSnapshot(),
			viewport: this.frame.navigationSnapshot(),
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object") return;
		const state = snapshot as Partial<ReturnType<LogViewerModel["navigationSnapshot"]>>;
		this.entries.restoreNavigation(state.model);
		this.#search.restoreNavigation(state.search);
		this.frame.restoreNavigation(state.viewport);
		this.#keys.reset();
		this.#help = false;
		this.#changed();
	}

	get filterCursor(): number {
		return this.#search.cursor;
	}

	get help(): boolean {
		this.#version();
		return this.#help;
	}

	key(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const entries = this.entries;
		const id = key.id;
		if (this.#help) {
			if (id === "escape" || id === "enter" || key.text === "?")
				this.#act(() => {
					this.#help = false;
				});
			return true;
		}
		if (!this.#search.focused && id === "ctrl+c") {
			this.copySelected();
			return true;
		}
		const direct = !getMenuSearchVimMode() && !this.#search.focused;
		if (direct ? this.#search.handleDirect(key) : this.#search.handle(key)) {
			this.#keys.reset();
			return this.#act(() => entries.setQuery(this.#search.query));
		}
		if (key.text === "?") {
			this.#keys.reset();
			return this.#act(() => {
				this.#help = true;
			});
		}
		switch (id) {
			case "ctrl+p":
				return this.#act(() => entries.toggleProcessOnly());
			case "ctrl+a":
				return this.#act(() => entries.selectAll());
			case "shift+up":
				return this.#act(() => void this.#moveUp(true));
			case "shift+down":
				return this.#act(() => entries.move(1, true));
		}
		const action = this.#keys.read(key);
		if (action === "pending") return true;
		if (!action) {
			if (id === "o" || id === "ctrl+o") return this.#act(() => void this.loadOlder(this.frame.bodyHeight() + 1));
			return false;
		}
		return this.#act(() => {
			switch (action.kind) {
				case "cancel":
					return this.#options.onExit();
				case "search":
					return this.#search.focus();
				case "move":
					if (action.delta < 0) void this.#moveUp(false);
					else entries.move(1, false);
					return;
				case "page":
				case "halfPage":
					return entries.move(
						action.delta * Math.max(1, Math.floor(this.frame.bodyHeight() / (action.kind === "page" ? 1 : 2))),
						false,
					);
				case "boundary":
					return entries.move((action.edge === "first" ? -1 : 1) * entries.rows.length, false);
				case "scroll":
					return this.frame.scroll(action.delta);
				case "horizontal":
					return action.delta < 0 ? entries.collapseSelected() : entries.expandSelected();
				case "toggle": {
					const index = entries.cursorLogIndex;
					if (index !== undefined)
						entries.isExpanded(index) ? entries.collapseSelected() : entries.expandSelected();
					return;
				}
				case "confirm":
					if (entries.cursorRow?.kind === "load-older") void this.loadOlder();
			}
		});
	}

	/** A pointer event at frame row `row`: the wheel scrolls; a click moves there and toggles the entry (or loads older). */
	mouse(row: number, mouse: MouseEvent): boolean {
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			if (!this.frame.isBodyFrameRow(row)) return false;
			return this.#act(() => this.frame.scroll(mouse.button === "wheel-down" ? WHEEL_ROWS : -WHEEL_ROWS));
		}
		if (mouse.button !== "left" || mouse.action !== "press") return false;
		const line = this.frame.toBodyRow(row);
		const rowIndex = line === undefined ? undefined : this.#bodyRows[line];
		const target = rowIndex === undefined ? undefined : this.entries.rows[rowIndex];
		if (rowIndex === undefined || !target || target.kind === "warning") return false;
		return this.#act(() => {
			this.entries.moveToRow(rowIndex, false);
			if (target.kind === "load-older") void this.loadOlder();
			else if (this.entries.isExpanded(target.logIndex)) this.entries.collapseSelected();
			else this.entries.expandSelected();
		});
	}

	/** A picker row or bar button (native). */
	select(item: string, activate: boolean): void {
		const rowIndex = this.entries.rows.findIndex(row =>
			item === "older" ? row.kind === "load-older" : row.kind === "log" && `l${row.logIndex}` === item,
		);
		this.#status = undefined;
		if (rowIndex < 0 || !this.entries.moveToRow(rowIndex, false)) {
			this.#changed();
			return;
		}
		this.#changed();
		if (!activate) return;
		if (item === "older") void this.loadOlder();
		else this.copySelected();
	}

	action(act: string): void {
		this.#status = undefined;
		this.#changed();
		if (act === "copy") this.copySelected();
		else if (act === "all") this.#act(() => this.entries.selectAll());
		else if (act === "pid") this.#act(() => this.entries.toggleProcessOnly());
		else if (act === "older") void this.loadOlder(this.frame.bodyHeight() + 1);
		else if (act === "close") this.#options.onExit();
	}

	copySelected(): void {
		const payload = logCopyPayload(this.entries.selected().map(index => this.entries.rawLine(index)));
		const count = payload.length === 0 ? 0 : payload.split("\n").length;
		if (count === 0) {
			this.#status = t("cli.commands.debug.logs.no_selection");
			this.#options.onStatus?.(this.#status);
		} else {
			try {
				this.#options.deps.copyToClipboard(payload);
				this.#status =
					count === 1
						? t("cli.commands.debug.logs.copied_one", { count })
						: t("cli.commands.debug.logs.copied_many", { count });
				this.#options.onStatus?.(this.#status);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#status = t("cli.commands.debug.logs.copy_failed", { message });
				this.#options.onError?.(t("cli.commands.debug.logs.copy_error", { message }));
			}
		}
		this.#changed();
	}

	/** Show more older entries (one guard against overlapping loads). */
	async loadOlder(count = LOG_CHUNK): Promise<boolean> {
		if (this.#loading || !this.entries.canLoadOlder()) return false;
		this.#loading = true;
		this.#changed();
		try {
			return await this.entries.loadOlder(count);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#status = t("cli.commands.debug.logs.load_failed", { message });
			this.#options.onError?.(t("cli.commands.debug.logs.load_error", { message }));
			return false;
		} finally {
			this.#loading = false;
			this.#changed();
		}
	}

	/** Up from the first row (or the load-older row) loads older entries first. */
	async #moveUp(extend: boolean): Promise<void> {
		const entries = this.entries;
		if (entries.cursorRow?.kind === "load-older" && (await this.loadOlder())) return;
		if (entries.canLoadOlder() && entries.atFirstStop && (await this.loadOlder())) {
			entries.move(-1, extend);
			this.#changed();
			return;
		}
		entries.move(-1, extend);
		this.#changed();
	}

	#frameContent(width: number) {
		this.#version();
		const theme = currentTheme();
		const entries = this.entries;
		const lines: string[] = [];
		const owners: (number | undefined)[] = [];
		const cursorRow = entries.cursorRowIndex;
		const cursorLog = entries.cursorLogIndex;
		const selected = new Set(entries.selected());
		let anchor: { id: string; start: number; end: number; margin: number } | undefined;
		entries.rows.forEach((row, rowIndex) => {
			const start = lines.length;
			if (row.kind === "warning") {
				lines.push(theme.fg("muted", truncate(t("cli.commands.debug.logs.session_boundary"), width)));
			} else if (row.kind === "load-older") {
				const prefix = `${cursorRow === rowIndex ? theme.fg("accent", "❯") : " "}  `;
				const label = truncate(
					t("cli.commands.debug.logs.load_more_row"),
					Math.max(1, width - visibleWidth(prefix)),
				);
				lines.push(truncate(`${prefix}${theme.fg("muted", label)}`, width));
			} else {
				const isSelected = selected.has(row.logIndex);
				const marker =
					cursorLog === row.logIndex ? theme.fg("accent", "❯") : isSelected ? theme.fg("accent", "•") : " ";
				const expanded = entries.isExpanded(row.logIndex);
				const prefix = `${marker}${expanded ? theme.fg("accent", "▾") : theme.fg("muted", "▸")} `;
				const room = Math.max(1, width - visibleWidth(prefix));
				const text = displayLine(entries.rawLine(row.logIndex));
				const bold = (content: string) => (isSelected ? theme.style("strong", content) : content);
				if (expanded) {
					const segments = text.length === 0 ? [""] : text.split("\n").flatMap(part => wrap(part, room));
					const indent = " ".repeat(visibleWidth(prefix));
					segments.forEach((segment, i) =>
						lines.push(truncate(`${i === 0 ? prefix : indent}${bold(segment)}`, width)),
					);
				} else {
					lines.push(truncate(`${prefix}${bold(truncate(text, room))}`, width));
				}
			}
			while (owners.length < lines.length) owners.push(rowIndex);
			if (rowIndex === cursorRow && row.kind !== "warning") {
				anchor = {
					id: row.kind === "log" ? `log:${row.logIndex}` : "load-older",
					start,
					end: lines.length,
					margin: 1,
				};
			}
		});
		if (lines.length === 0) {
			lines.push(theme.fg("muted", t("cli.commands.debug.logs.no_matches")));
			owners.push(undefined);
		}
		this.#bodyRows = owners;
		const count = selected.size;
		const expandedCount = entries.expandedCount;
		const limit = entries.historyLimitReached
			? `  ${theme.fg("warning", t("cli.commands.debug.logs.history_limit"))}`
			: "";
		const summary = `${theme.fg("muted", t("cli.commands.debug.logs.showing"))} ${theme.fg("accent", `${entries.visibleCount}/${entries.count}`)}  ${theme.fg("muted", t("cli.commands.debug.logs.selected"))} ${theme.fg(count > 0 ? "accent" : "muted", String(count))}  ${theme.fg("muted", t("cli.commands.debug.logs.expanded"))} ${theme.fg(expandedCount > 0 ? "accent" : "muted", String(expandedCount))}${limit}`;
		const field = this.#search;
		const direct = !getMenuSearchVimMode() && !field.focused;
		const caret = field.focused || direct ? theme.style("inverse", " ") : "";
		const query =
			field.value || field.focused
				? theme.fg("accent", field.value.slice(0, field.cursor) + caret + field.value.slice(field.cursor))
				: theme.fg("muted", t(direct ? "cli.commands.debug.logs.filter" : "tui.components.search.placeholder"));
		const pid = entries.processOnly
			? theme.fg("success", t("cli.commands.debug.logs.pid_on"))
			: theme.fg("muted", t("cli.commands.debug.logs.pid_off"));
		const loading = this.#loading ? `  ${theme.fg("warning", t("cli.commands.debug.logs.loading_older"))}` : "";
		const filter = `${query}  ${pid}${loading}`;
		const error = compileMenuRegex(field.value)?.error;
		const status = error
			? theme.fg("error", error)
			: this.#status
				? theme.fg("success", this.#status)
				: theme.fg(
						"dim",
						direct
							? t("cli.commands.debug.logs.direct_status")
							: field.focused
								? t("cli.commands.debug.logs.back_to_list")
								: t("cli.commands.debug.logs.load_when_highlighted"),
					);
		const controls = menuHintLines(
			t(direct ? "cli.commands.debug.logs.direct_controls" : "cli.commands.debug.logs.controls"),
			width,
		).map(line => theme.fg("dim", line));
		return {
			header: [summary, filter],
			body: anchor ? { lines, anchor } : { lines },
			footer: [status, ...controls],
		};
	}
}
