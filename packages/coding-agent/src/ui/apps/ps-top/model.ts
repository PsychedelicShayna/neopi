/**
 * State of the `omp ps` monitor: the board (units grouped by scope, refreshed
 * by a poll and by daemon unit events), the selected unit, the open view
 * (table, info, logs), the transient status line and the pointer kill
 * confirmation. Keys and native events run through here.
 */
import { type Accessor, batch, computed, type KeyEvent, type Signal, signal, type TextEdit } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TspScrollBy } from "@oh-my-pi/pi-wire";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import { applyEdit } from "../../overlays/panels/common";
import type { UnitScope, UnitSnapshot } from "../../../daemon/daemon-types";
import {
	type PsBoard,
	type PsScopeReport,
	type PsTarget,
	tableCells,
	unitLabel,
	unitName,
} from "../../../cli/ps-model";
import type { PsTopHost, PsUnitInfo } from "../../../modes/view-model/apps/ps-top";

/** Fallback poll; unit events from the daemon refresh sooner. */
const REFRESH_MS = 2_000;
/** Coalesces bursts of unit events into one refresh. */
const EVENT_REFRESH_MS = 100;
const LOGS_POLL_MS = 1_000;
const ACTION_MESSAGES = {
	stop: {
		pending: "cli.commands.ps.action.stop.pending",
		success: "cli.commands.ps.action.stop.success",
		failed: "cli.commands.ps.action.stop.failed",
	},
	kill: {
		pending: "cli.commands.ps.action.kill.pending",
		success: "cli.commands.ps.action.kill.success",
		failed: "cli.commands.ps.action.kill.failed",
	},
	restart: {
		pending: "cli.commands.ps.action.restart.pending",
		success: "cli.commands.ps.action.restart.success",
		failed: "cli.commands.ps.action.restart.failed",
	},
} as const;

/** How long a status message stays up. */
export const STATUS_TTL_MS = 5_000;

export type PsView = "table" | "info" | "logs";
export type PsStatusTone = "success" | "warning" | "error" | "muted";

/** A unit with the scope it is listed under. */
export interface PsRow {
	readonly scope: UnitScope;
	readonly unit: UnitSnapshot;
}

export interface PsStatus {
	readonly text: string;
	readonly tone: PsStatusTone;
	readonly at: number;
}

export interface PsTopOptions extends PsTarget {
	/** Start with every scope instead of the current project and global. */
	readonly all: boolean;
	/** Screen rows (logs fetch about a screenful). */
	readonly rows: Accessor<number>;
	/** Quit the monitor. */
	onQuit(): void;
}

export class PsTopModel {
	readonly view = signal<PsView>("table");
	readonly all: Signal<boolean>;
	readonly board = signal<PsBoard | undefined>(undefined, { equals: false });
	/** When the board was last read (0: never). */
	readonly lastRefresh = signal(0);
	readonly selected = signal(0);
	readonly info = signal<PsUnitInfo | undefined>(undefined);
	readonly logsLines = signal<readonly string[]>([]);
	readonly logsState = signal("");
	readonly logsError = signal<string | undefined>(undefined);
	readonly status = signal<PsStatus | undefined>(undefined);
	/** Whether the status is still within its time to live. */
	readonly statusVisible = signal(false);
	/** A prompt authorizes only the captured generation, never the next occupant of a row. */
	readonly killConfirm = signal<{ unit: UnitSnapshot; confirm: string; cancel: string } | undefined>(undefined);
	#prompt = 0;
	#request = 0;
	#action = 0;
	readonly #keys = new MenuKeyReader();
	readonly #field = new MenuSearchField();
	readonly search = signal(this.#field.navigationSnapshot());
	readonly query = signal("");
	readonly searchError = computed(() => compileMenuRegex(this.search().value)?.error);
	readonly help = signal(false);
	readonly scroll = signal<{ by: TspScrollBy; n: number } | undefined>(undefined);
	readonly follow = signal(true);
	readonly scrollRevision = signal(0);
	logsTop = 0;
	followSelection = true;
	#refreshAgain = false;
	readonly target: PsTarget;
	/** First table body row the terminal shows (resolved while painting). */
	tableTop = 0;
	/** First info body row the terminal shows. */
	infoTop = 0;
	readonly #host: PsTopHost;
	readonly #options: PsTopOptions;
	/** Unit id of the selection, kept across refreshes. */
	#selectedKey: string | undefined;
	#refreshing = false;
	#disposed = false;
	#timers: { refresh?: Timer; event?: Timer; logs?: Timer; status?: Timer } = {};
	#unwatch: (() => void) | undefined;

	constructor(host: PsTopHost, options: PsTopOptions) {
		this.#host = host;
		this.#options = options;
		this.all = signal(options.all);
		this.target = { dir: options.dir };
	}

	/** Screen rows the monitor fills. */
	readonly screenRows: Accessor<number> = () => this.#options.rows();

	/** Units in board order. */
	readonly reports = computed(
		(): readonly PsScopeReport[] => {
			const reports = this.board()?.reports ?? [];
			const query = this.query();
			return query.trim()
				? reports.map(report => ({
						...report,
						units: fuzzyFilter(report.units, query, unit => tableCells(unit).join(" ")),
					}))
				: reports;
		},
		{ equals: false },
	);
	readonly rows = computed((): PsRow[] =>
		this.reports().flatMap(report => report.units.map(unit => ({ scope: report.scope, unit }))),
	);

	/** The selected unit's row. */
	readonly current: Accessor<PsRow | undefined> = () => this.rows()[this.selected()];

	/** Start polling and following daemon events. */
	run(): void {
		if (this.#disposed || this.#unwatch) return;
		void this.refresh();
		this.#timers.refresh = setInterval(() => void this.refresh(), REFRESH_MS);
		this.#unwatch = this.#host.watch(() => {
			if (this.#timers.event) return;
			this.#timers.event = setTimeout(() => {
				this.#timers.event = undefined;
				void this.refresh();
			}, EVENT_REFRESH_MS);
		});
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		clearInterval(this.#timers.refresh);
		clearTimeout(this.#timers.event);
		clearInterval(this.#timers.logs);
		clearTimeout(this.#timers.status);
		this.#unwatch?.();
		this.#host.close();
	}

	async refresh(): Promise<void> {
		if (this.#disposed) return;
		if (this.#refreshing) {
			this.#refreshAgain = true;
			return;
		}
		this.#refreshing = true;
		try {
			const all = this.all.peek();
			const board = await this.#host.collectBoard(all, this.target);
			if (this.#disposed || all !== this.all.peek()) return;
			const previous = this.current()?.unit;
			batch(() => {
				this.board.set(board);
				this.lastRefresh.set(Date.now());
				this.#restoreSelection();
				if (previous && !this.#matches(previous)) {
					this.closeView();
					this.#setStatus("warning", t("cli.commands.ps.generationChanged", { unit: unitName(previous) }));
				}
			});
		} catch (error) {
			this.#setStatus("error", error instanceof Error ? error.message : String(error));
		} finally {
			this.#refreshing = false;
			if (this.#refreshAgain) {
				this.#refreshAgain = false;
				void this.refresh();
			}
		}
	}

	#restoreSelection(): void {
		const rows = this.rows();
		const kept = this.#selectedKey === undefined ? -1 : rows.findIndex(row => row.unit.id === this.#selectedKey);
		if (kept >= 0) {
			this.selected.set(kept);
			return;
		}
		const index = Math.max(0, Math.min(this.selected.peek(), rows.length - 1));
		this.selected.set(index);
		this.#selectedKey = rows[index]?.unit.id;
	}

	#setStatus(tone: PsStatusTone, text: string): void {
		if (this.#disposed) return;
		batch(() => {
			this.status.set({ text, tone, at: Date.now() });
			this.statusVisible.set(true);
		});
		clearTimeout(this.#timers.status);
		this.#timers.status = setTimeout(() => this.statusVisible.set(false), STATUS_TTL_MS);
	}

	#select(index: number): void {
		const rows = this.rows();
		if (rows.length === 0) return;
		const next = Math.max(0, Math.min(rows.length - 1, index));
		this.followSelection = true;
		if (next !== this.selected.peek()) {
			this.killConfirm.set(undefined);
			this.#action++;
		}
		this.selected.set(next);
		this.#selectedKey = rows[next]!.unit.id;
	}

	#matches(unit: UnitSnapshot): boolean {
		const current = this.current()?.unit;
		return !this.#disposed && current?.id === unit.id && current.generation === unit.generation;
	}

	async act(verb: "stop" | "kill" | "restart", unit = this.current()?.unit): Promise<void> {
		if (!unit || !this.#matches(unit) || this.view.peek() !== "table" || this.help.peek()) return;
		this.killConfirm.set(undefined);
		const action = ++this.#action;
		const name = unitName(unit);
		const messages = ACTION_MESSAGES[verb];
		this.#setStatus("warning", t(messages.pending, { name }));
		try {
			const result = await this.#host.act(unit, verb);
			if (action !== this.#action || !this.#matches(unit)) return;
			this.#setStatus("success", t(messages.success, { unit: unitLabel(result) }));
			void this.refresh();
		} catch (error) {
			if (action === this.#action && this.#matches(unit))
				this.#setStatus(
					"error",
					t(messages.failed, { name, error: error instanceof Error ? error.message : String(error) }),
				);
		}
	}

	async openInfo(): Promise<void> {
		const unit = this.current()?.unit;
		if (!unit || this.#disposed) return;
		this.closeView();
		const request = this.#request;
		this.infoTop = 0;
		this.view.set("info");
		try {
			const info = await this.#host.describe(unit);
			if (request === this.#request && this.#matches(info.unit)) this.info.set(info);
		} catch (error) {
			if (request === this.#request && this.#matches(unit))
				this.#setStatus("error", error instanceof Error ? error.message : String(error));
		}
	}

	openLogs(): void {
		const unit = this.current()?.unit;
		if (!unit || this.#disposed) return;
		this.closeView();
		const request = this.#request;
		this.follow.set(true);
		this.logsTop = 0;
		batch(() => {
			this.view.set("logs");
			this.logsLines.set([]);
			this.logsState.set("");
			this.logsError.set(undefined);
		});
		let polling = false;
		const poll = async (): Promise<void> => {
			if (polling || request !== this.#request || !this.#matches(unit)) return;
			polling = true;
			try {
				const result = await this.#host.logs(unit, Math.max(10, this.#options.rows() - 4));
				if (request !== this.#request || !this.#matches(unit)) return;
				batch(() => {
					this.logsLines.set((result.terminalOutput || result.text).replace(/\n$/, "").split("\n"));
					this.logsState.set(result.state);
					this.logsError.set(undefined);
				});
			} catch (error) {
				if (request !== this.#request || !this.#matches(unit)) return;
				const message = error instanceof Error ? error.message : String(error);
				batch(() => {
					this.logsError.set(message);
					this.logsLines.set([message]);
				});
			} finally {
				polling = false;
			}
		};
		void poll();
		this.#timers.logs = setInterval(() => void poll(), LOGS_POLL_MS);
	}

	closeView(): void {
		this.#request++;
		if (this.#field.focused) {
			this.#field.acceptPreview();
			this.#syncSearch();
		}
		this.#keys.reset();
		this.killConfirm.set(undefined);
		this.scroll.set(undefined);
		clearInterval(this.#timers.logs);
		this.#timers.logs = undefined;
		batch(() => {
			this.view.set("table");
			this.info.set(undefined);
		});
	}

	toggleAll(): void {
		const all = !this.all.peek();
		this.killConfirm.set(undefined);
		this.all.set(all);
		this.#setStatus("muted", all ? t("cli.commands.ps.scope.showAll") : t("cli.commands.ps.scope.showCurrent"));
		void this.refresh();
	}

	#syncSearch(): void {
		batch(() => {
			this.search.set(this.#field.navigationSnapshot());
			if (this.query.peek() !== this.#field.query) {
				this.query.set(this.#field.query);
				this.#restoreSelection();
				this.followSelection = true;
			}
			this.killConfirm.set(undefined);
		});
	}

	editSearch(edit: TextEdit): boolean {
		if (this.#disposed || this.view.peek() !== "table" || this.help.peek()) return false;
		const next = applyEdit({ text: this.#field.value, cursor: this.#field.cursor }, edit);
		if (!next) return false;
		if (!this.#field.focused) this.#field.focus();
		this.#field.replaceDraft(next);
		this.#syncSearch();
		return true;
	}

	key(key: KeyEvent): boolean {
		if (this.#disposed || key.kind === "release") return false;
		const { id } = key;
		if (this.help.peek() || (!this.#field.focused && key.text === "?")) {
			this.#keys.reset();
			this.killConfirm.set(undefined);
			this.help.update(open => !open);
			return true;
		}
		const view = this.view.peek();
		if (view === "table" && this.#field.handle(key)) {
			this.#syncSearch();
			return true;
		}
		if (id === "ctrl+c") return (this.#options.onQuit(), true);
		const prefixed = this.#keys.pending;
		const action = this.#keys.read(key);
		if (action === "pending") return true;
		if (prefixed && (id === "x" || id === "s" || id === "r")) return true;
		if (action?.kind === "search") {
			this.closeView();
			this.#field.focus();
			this.#syncSearch();
		} else if (action?.kind === "cancel" || id === "q") {
			if (this.killConfirm.peek()) this.killConfirm.set(undefined);
			else if (view !== "table") this.closeView();
			else this.#options.onQuit();
		} else if (action?.kind === "context" || action?.kind === "horizontal") {
			const views = ["table", "info", "logs"];
			const next = views[(views.indexOf(view) + action.delta + views.length) % views.length];
			if (next === "info") void this.openInfo();
			else if (next === "logs") this.openLogs();
			else this.closeView();
		} else if (
			action &&
			(action.kind === "move" ||
				action.kind === "boundary" ||
				action.kind === "page" ||
				action.kind === "halfPage" ||
				action.kind === "scroll")
		) {
			const by = menuScrollBy(action);
			if (by) this.scroll.update(previous => ({ by, n: (previous?.n ?? 0) + 1 }));
			const page = Math.max(1, this.screenRows() - 5);
			const step =
				action.kind === "page" ? page : action.kind === "halfPage" ? Math.max(1, Math.floor(page / 2)) : 1;
			const advance = (top: number) =>
				action.kind === "boundary"
					? action.edge === "first"
						? 0
						: Number.MAX_SAFE_INTEGER
					: Math.max(0, top + action.delta * step);
			if (view === "table" && action.kind !== "scroll") this.#select(advance(this.selected.peek()));
			else {
				if (view === "table") {
					this.followSelection = false;
					this.tableTop = advance(this.tableTop);
				} else if (view === "info") this.infoTop = advance(this.infoTop);
				else {
					this.logsTop = advance(this.logsTop);
					this.follow.set(action.kind === "boundary" && action.edge === "last");
				}
				this.scrollRevision.update(n => n + 1);
			}
		} else if (view !== "table") return true;
		else if (action?.kind === "confirm" || action?.kind === "toggle" || id === "i") void this.openInfo();
		else if (id === "a") this.toggleAll();
		else if (id === "o") this.openLogs();
		else if (id === "s") void this.act("stop");
		else if (id === "x") void this.act("kill");
		else if (id === "r") void this.act("restart");
		else return false;
		return true;
	}

	/** A list row (by item key), or the scope control (`current`/`all`). */
	select(item: string, activate: boolean, keyOf: (row: PsRow) => string): void {
		if (this.#disposed || this.help.peek()) return;
		this.#keys.reset();
		if (item === "current" || item === "all") {
			if ((item === "all") !== this.all.peek()) this.toggleAll();
			return;
		}
		if (this.view.peek() !== "table") return;
		const index = this.rows().findIndex(row => keyOf(row) === item);
		if (index < 0) return;
		batch(() => {
			if (this.#field.focused) {
				this.#field.acceptPreview();
				this.#syncSearch();
			}
			this.#select(index);
			this.killConfirm.set(undefined);
		});
		if (activate) void this.openInfo();
	}

	/** The action bar: the keys' code, except that a pointer `Kill` asks first. */
	action(act: string): void {
		if (this.#disposed || this.help.peek()) return;
		if ((act === "quit" || act === "back") && this.view.peek() === "table" && this.#field.back()) {
			this.#syncSearch();
			return;
		}
		const pending = this.killConfirm.peek();
		if (pending && (act === pending.confirm || act === pending.cancel)) {
			this.killConfirm.set(undefined);
			if (act === pending.confirm && this.#matches(pending.unit)) void this.act("kill", pending.unit);
			return;
		}
		switch (act) {
			case "info":
				void this.openInfo();
				return;
			case "logs":
				this.openLogs();
				return;
			case "stop":
			case "restart":
				void this.act(act);
				return;
			case "kill": {
				const unit = this.current()?.unit;
				if (!unit || pending || this.view.peek() !== "table") return;
				const id = ++this.#prompt;
				this.killConfirm.set({ unit: { ...unit }, confirm: `kill-confirm:${id}`, cancel: `kill-cancel:${id}` });
				return;
			}
			case "back":
				this.closeView();
				return;
			case "quit":
				this.#options.onQuit();
				return;
		}
	}
}
