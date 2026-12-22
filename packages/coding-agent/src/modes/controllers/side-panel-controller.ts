import { createRoot, effect, type KeyEvent, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import { measureSideDock, type SideDock } from "@oh-my-pi/pi-tui/side-dock";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { KeybindingsManager } from "../../config/keybindings/keybindings";
import { MenuKeyReader } from "../../ui/keys/menu-navigation";
import { menuHelpLines } from "../../ui/keys/menu-hints";
import { mountNode, type OverlayHandle, type Shell, type ViewEntry } from "../../ui/shell";
import { panelView } from "../side-panel/panel";
import type { PanelContent, PanelSelectionTarget } from "../side-panel/section";
import { logger } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { Settings } from "../../config/settings";
import {
	cfgSidebarEnabled,
	cfgSidebarSide,
	cfgSidebarSplitAt,
	cfgSidebarView,
	cfgSidebarWidthColumns,
	cfgSidebarWidthMax,
	cfgSidebarWidthMin,
	cfgSidebarWidthRatio,
} from "../settings";

/** What the panel shows: one view at a time. */
export type SidePanelView = "todo" | "agents" | "irc";

/** Tab / Shift+Tab and right-click cycle order. */
const VIEW_ORDER: readonly SidePanelView[] = ["todo", "agents", "irc"];
const DIGIT_KEYS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
const CHORD_TIMEOUT_MS = 2000;

/** The two-digit percentage jump: the first digit waits briefly for the second. */
class PercentChord {
	#expires = 0;
	#first: number | undefined;

	start(first: number): void {
		this.#first = first;
		this.#expires = Date.now() + CHORD_TIMEOUT_MS;
	}

	take(): number | undefined {
		const first = Date.now() < this.#expires ? this.#first : undefined;
		this.clear();
		return first;
	}

	clear(): void {
		this.#first = undefined;
	}
}

/** A single printable key a view offers on its selected row, shown in the panel's key line. */
export interface SidePanelViewAction {
	readonly key: string;
	readonly label: string;
	run(): void;
}

interface SidePanelViewPopup {
	renderPopup(rowBudget: number): { title: string; rows: readonly string[]; firstRow: number };
	activatePopupRow(row: number): void;
}

/**
 * A view's section plus its keyboard surface. Views without a selection let
 * Up/Down scroll the panel instead.
 */
export interface SidePanelViewSection {
	readonly id: SidePanelView;
	readonly title: string;
	readonly content: PanelContent | ((width: number) => readonly string[]);
	readonly footer?: PanelContent;
	collapsed?: boolean;
	selectionTarget?(): PanelSelectionTarget | undefined;
	followTarget?(): { row: number; edge: "start" | "end"; revision: string } | undefined;
	itemIdAtRow?(row: number): string | undefined;
	/** A click on panel space no row claims. */
	clickEmpty?(): void;
	/** Move the keyboard selection; false when the view has nothing to select. */
	moveSelection?(delta: number): boolean;
	/** Select the first or last row; false when the view has nothing to select. */
	selectEdge?(edge: "first" | "last"): boolean;
	clearSelection?(): void;
	/** Right / `l` / Enter: open the selected row in its dedicated viewer. */
	expand?(): void;
	/** The view's own keys; listed in the key line while the panel has focus. */
	actions?(): readonly SidePanelViewAction[];
	/** A view-owned mode (such as filter editing) that reads keys before panel navigation; true when consumed. */
	handleModeInput?(data: KeyEvent, keys: MenuKeyReader, popupFits: boolean): boolean;
	/** Leave any view-owned mode. */
	resetMode?(): void;
	/** The view's floating popup; undefined while closed. */
	readonly popup?: SidePanelViewPopup | undefined;
}

/** What the controller needs from its interactive host. */
export interface SidePanelHost {
	readonly shell: Shell;
	readonly settings: Settings;
	readonly keybindings: KeybindingsManager;
}

type SidePanelDock = Omit<SideDock, "node">;
const layoutSize = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);
/** Content width reserved for the chat column while docked. */
const CHAT_MIN_WIDTH = 60;
/** Columns the composer's ` │ ` divider occupies. */
const DIVIDER_WIDTH = 3;
const RATIO_BOUNDS = { min: 0.1, max: 0.6 } as const;
/** Narrowest width a divider drag leaves the panel. */
const DRAG_MIN_WIDTH = 20;

export class SidePanelController {
	readonly #host: SidePanelHost;
	readonly #panel: ViewEntry;
	readonly #views = new Map<SidePanelView, SidePanelViewSection>();
	readonly #keys: MenuKeyReader;
	readonly #percentChord = new PercentChord();
	readonly #revision = signal(0);
	readonly #unsubscribe: () => void;
	#mounted: SidePanelViewSection | undefined;
	#fullscreen: OverlayHandle | undefined;
	#previousFocus: UiNode | null = null;
	#drag: { width: number; moved: boolean } | undefined;
	#help = false;
	#helpTop = 0;
	#helpMax = 0;
	#helpHeight = 0;
	#popupWidth = 0;
	#top = 0;
	#height = 0;
	#max = 0;
	#lastReveal: string | undefined;
	#followOffset: number | undefined;
	#followRevision: string | undefined;
	#bodyLength = 0;
	#contentWidth = 0;
	#popupStart = 0;
	#popupRows = 0;
	#footerTop = 0;
	#controlsTop = 0;
	#visibleItems = 0;

	constructor(host: SidePanelHost) {
		this.#host = host;
		this.#keys = new MenuKeyReader(host.keybindings);
		this.#panel = mountNode(() => panelView(this, false), "Side panel");
		this.#unsubscribe = createRoot(dispose => {
			const off = host.shell.interceptInput(event => event.type === "mouse" && this.routeInlineMouse(event.mouse));
			effect(() => {
				const docked = this.docked;
				if (!docked && host.shell.focused() === this.#panel.node) untrack(() => this.#releaseDockFocus());
			});
			return () => {
				off();
				dispose();
			};
		});
	}

	get view(): SidePanelView {
		return cfgSidebarView.get(this.#host.settings);
	}
	get dockedView(): SidePanelView | undefined {
		this.#revision();
		return this.docked ? this.view : undefined;
	}
	get docked(): boolean {
		const { shell } = this.#host;
		const dock = shell.sideDock();
		return !!dock && !shell.native() && !!measureSideDock(dock, shell.size().columns);
	}
	get visible(): boolean {
		return this.fullscreenOpen || this.docked;
	}
	get active(): boolean {
		return this.fullscreenActive || this.#host.shell.focused() === this.#panel.node;
	}
	get fullscreenOpen(): boolean {
		return !!this.#fullscreen;
	}
	get fullscreenActive(): boolean {
		return !!this.#fullscreen && this.#host.shell.overlays.top() === this.#fullscreen;
	}

	#shouldDock(): boolean {
		const { shell } = this.#host;
		return !shell.native() && !!measureSideDock(this.#resolveDock(), shell.size().columns);
	}

	applySettings(): void {
		this.#mountActiveView();
		const { shell, settings } = this.#host;
		shell.sideDock.set(
			cfgSidebarEnabled.get(settings) && !this.fullscreenOpen
				? { ...this.#resolveDock(), node: this.#panel.node }
				: undefined,
		);
		this.invalidate();
	}

	invalidate(): void {
		this.#revision.set(this.#revision.peek() + 1);
	}

	registerView(view: SidePanelView, section: SidePanelViewSection): void {
		const previous = this.#views.get(view);
		if (previous && previous !== section && typeof previous.content !== "function") previous.content.dispose?.();
		this.#views.set(view, section);
		this.#mountActiveView();
	}

	#mountActiveView(): void {
		const next = this.#views.get(this.view);
		if (next === this.#mounted) return;
		this.#resetNavigation();
		this.#mounted = next;
		this.#top = 0;
		this.invalidate();
	}

	#resetNavigation(): void {
		this.#keys.reset();
		this.#percentChord.clear();
		this.#help = false;
		this.#lastReveal = undefined;
		this.#followRevision = undefined;
		this.#followOffset = undefined;
		this.#mounted?.resetMode?.();
		this.#mounted?.clearSelection?.();
		const content = this.#mounted?.content;
		if (typeof content !== "function") content?.pointerLeave?.();
	}

	toggleFocus(): void {
		if (this.active) return this.focusTranscript();
		if (this.fullscreenOpen) return;
		if (!this.#shouldDock()) return this.#openFullscreen();
		if (!this.docked) {
			cfgSidebarEnabled.set(this.#host.settings, true);
			this.applySettings();
		}
		this.#focusDock();
	}

	#focusDock(): void {
		const { shell } = this.#host;
		if (shell.focused() === this.#panel.node) return;
		this.#previousFocus = shell.focused();
		shell.focus(this.#panel.node);
		this.invalidate();
	}

	#releaseDockFocus(): void {
		const { shell } = this.#host;
		if (shell.focused() !== this.#panel.node) return;
		shell.focus(this.#previousFocus?.disposed ? null : this.#previousFocus);
		this.#previousFocus = null;
		this.#resetNavigation();
		this.invalidate();
	}

	focusTranscript(): void {
		if (this.fullscreenActive) this.closeFullscreen();
		else this.#releaseDockFocus();
	}

	#openFullscreen(): void {
		if (this.fullscreenOpen) return;
		this.#releaseDockFocus();
		this.#fullscreen = this.#host.shell.overlays.show(() => panelView(this, true), {
			mouse: "any",
			onClose: () => {
				this.#fullscreen = undefined;
				this.#resetNavigation();
				this.applySettings();
			},
		});
		this.applySettings();
	}

	closeFullscreen(): void {
		this.#fullscreen?.close();
	}

	/** `q`: close the panel (dock or fullscreen form) and return focus to the transcript. */
	close(): void {
		if (this.fullscreenOpen) {
			this.closeFullscreen();
			return;
		}
		this.#releaseDockFocus();
		if (!cfgSidebarEnabled.get(this.#host.settings)) return;
		cfgSidebarEnabled.set(this.#host.settings, false);
		this.applySettings();
	}

	toggle(): void {
		if (this.fullscreenOpen) {
			this.closeFullscreen();
			return;
		}
		const { settings } = this.#host;
		if (this.#shouldDock()) {
			cfgSidebarEnabled.set(settings, !cfgSidebarEnabled.get(settings));
			this.applySettings();
			return;
		}
		this.#openFullscreen();
	}

	/** Show `view`, opening the panel (docked when wide, fullscreen when narrow) if it is hidden. */
	showView(view: SidePanelView): void {
		this.#selectView(view);
		if (this.fullscreenOpen) return;
		if (!this.#shouldDock()) {
			this.#openFullscreen();
			return;
		}
		if (cfgSidebarEnabled.get(this.#host.settings)) return;
		cfgSidebarEnabled.set(this.#host.settings, true);
		this.applySettings();
	}

	/** Tab / Shift+Tab or right-click: the next or previous view in Todo → Agents → IRC order. */
	cycleView(delta: number): void {
		const index = VIEW_ORDER.indexOf(this.view);
		const count = VIEW_ORDER.length;
		this.#selectView(VIEW_ORDER[(index + delta + count) % count]!);
	}

	#selectView(view: SidePanelView): void {
		if (view === this.view) return;
		cfgSidebarView.set(this.#host.settings, view);
		this.#mountActiveView();
	}

	scrollBy(delta: number): void {
		this.#top = Math.max(0, Math.min(this.#max, this.#top + delta));
		this.invalidate();
	}

	handleKey(data: KeyEvent): boolean {
		if (data.kind === "release") return true;
		if (this.#host.keybindings.matches(data, "app.sidebar.toggle")) {
			if (data.kind === "press") this.focusTranscript();
			return true;
		}
		const view = this.#mounted;
		if (this.#help || data.text === "?" || data.id === "?") {
			const nav = this.#keys.read(data);
			if (
				data.text === "?" ||
				data.id === "?" ||
				(nav && nav !== "pending" && (nav.kind === "cancel" || nav.kind === "confirm"))
			) {
				this.#help = !this.#help;
				this.#helpTop = 0;
			} else if (nav && nav !== "pending") {
				if (nav.kind === "boundary") this.#helpTop = nav.edge === "first" ? 0 : this.#helpMax;
				if (nav.kind === "move" || nav.kind === "scroll") this.#helpTop += nav.delta;
				if (nav.kind === "page" || nav.kind === "halfPage")
					this.#helpTop += nav.delta * Math.max(1, Math.floor(this.#helpHeight / (nav.kind === "page" ? 1 : 2)));
			}
			this.invalidate();
			return true;
		}
		if (view?.handleModeInput?.(data, this.#keys, this.#popupRows > 0)) return true;
		const first = this.#percentChord.take();
		const digit = DIGIT_KEYS.findIndex(key => data.id === key);
		if (digit >= 0) {
			this.#keys.reset();
			if (first === undefined) this.#percentChord.start(digit);
			else {
				view?.clearSelection?.();
				this.#top = Math.round((this.#max * (first * 10 + digit)) / 100);
				this.invalidate();
			}
			return true;
		}
		if (data.id === "q") {
			this.close();
			return true;
		}
		const action = view?.actions?.().find(candidate => candidate.key === data.id);
		if (action) {
			this.#keys.reset();
			action.run();
			return true;
		}
		const nav = this.#keys.read(data);
		if (!nav || nav === "pending") return true;
		switch (nav.kind) {
			case "cancel":
				this.focusTranscript();
				break;
			case "move":
				if (!view?.moveSelection?.(nav.delta)) this.scrollBy(nav.delta);
				break;
			case "boundary":
				if (!view?.selectEdge?.(nav.edge)) this.scrollBy(nav.edge === "first" ? -this.#max : this.#max);
				break;
			case "scroll":
				this.scrollBy(nav.delta);
				break;
			case "page":
			case "halfPage": {
				const divisor = nav.kind === "page" ? 1 : 2;
				const items = Math.max(1, Math.floor(this.#visibleItems / divisor));
				if (!view?.moveSelection?.(nav.delta * items))
					this.scrollBy(nav.delta * Math.max(1, Math.floor(this.#height / divisor)));
				break;
			}
			case "horizontal":
				if (nav.delta < 0) this.focusTranscript();
				else view?.expand?.();
				break;
			case "confirm":
				view?.expand?.();
				break;
			case "context":
				this.cycleView(nav.delta);
				break;
		}
		return true;
	}

	render(width: number): readonly string[] {
		this.#revision();
		const height = this.#host.shell.size().rows;
		const section = this.#mounted;
		if (!section || height < 1) return [];
		const theme = currentTheme();
		const fit = (row: string) => truncate(row, width, "");
		const title = (label: string) => fit(theme.style("accent strong", label));
		if ((this.#help || section.popup) && height >= 3 && width >= 8) {
			const inner = width - 4;
			const budget = height - 2;
			const popup = this.#help ? undefined : section.popup?.renderPopup(budget);
			this.#popupStart = popup?.firstRow ?? 0;
			this.#popupRows = popup?.rows.length ?? 0;
			this.#popupWidth = width;
			const lines =
				popup?.rows ??
				menuHelpLines(undefined, t("overlays.side_panel.help")).flatMap(line => (line ? wrap(line, inner) : [""]));
			this.#helpHeight = budget;
			this.#helpMax = Math.max(0, lines.length - budget);
			this.#helpTop = Math.max(0, Math.min(this.#helpMax, this.#helpTop));
			const label = truncate(" " + (popup?.title ?? t("overlays.side_panel.action.help")) + " ", width - 2);
			const border = (text: string) => theme.fg("border", text);
			return [
				border("┌" + label + "─".repeat(Math.max(0, width - 2 - visibleWidth(label))) + "┐"),
				...lines
					.slice(this.#helpTop, this.#helpTop + budget)
					.map(line => border("│ ") + truncate(line, inner, "…", true) + border(" │")),
				border("└" + "─".repeat(width - 2) + "┘"),
			];
		}
		this.#popupRows = 0;
		this.#contentWidth = width = Math.max(0, width - 1);
		const footer = section.collapsed ? [] : [...(section.footer?.render(width) ?? [])];
		this.#controlsTop = height - footer.length;
		if (this.active) {
			const hints = section.actions?.().map(action => action.key + " " + action.label) ?? [];
			hints.push("? " + t("overlays.side_panel.action.help"));
			footer.unshift(theme.fg("dim", hints.join(" · ")));
		}
		this.#footerTop = Math.max(0, height - footer.length);
		this.#height = this.#footerTop;
		const content = section.content;
		const body = section.collapsed ? [] : typeof content === "function" ? content(width) : content.render(width);
		this.#bodyLength = body.length;
		const populated = section.collapsed || body.length > 0;
		const length = 1 + body.length + (populated && !section.footer ? 1 : 0);
		this.#max = Math.max(0, length - this.#height);
		const selection = section.collapsed ? undefined : section.selectionTarget?.();
		const follow = section.collapsed ? undefined : section.followTarget?.();
		if (selection) {
			if (selection.revision !== this.#lastReveal) {
				const start = selection.start + 1;
				this.#top = Math.min(start, Math.max(this.#top, selection.end + 1 - this.#height));
			}
			this.#followOffset = undefined;
		} else if (follow) {
			const desired = follow.row + 1 - (follow.edge === "start" ? 0 : this.#height - 1);
			const offset = Math.min(this.#max, Math.max(0, desired));
			if (this.#followRevision !== follow.revision || this.#top === this.#followOffset) this.#top = offset;
			this.#followOffset = offset;
		} else this.#followOffset = undefined;
		this.#lastReveal = selection?.revision;
		this.#followRevision = follow?.revision;
		this.#top = Math.max(0, Math.min(this.#max, this.#top));
		const header = populated ? title(section.title) : theme.fg("dim", "nothing to show");
		const rows: string[] = [];
		const ids = new Set<string>();
		const thumb = this.#max ? Math.max(1, Math.round(this.#height ** 2 / length)) : 0;
		const start = this.#max ? Math.round((this.#top / this.#max) * (this.#height - thumb)) : 0;
		for (let i = 0; i < this.#height; i++) {
			const index = this.#top + i - 1;
			const id = index >= 0 && index < body.length ? section.itemIdAtRow?.(index) : undefined;
			if (id !== undefined) ids.add(id);
			const line = index < 0 ? header : (body[index] ?? "");
			const gutter = i >= start && i < start + thumb ? theme.fg("border", "┃") : " ";
			rows.push(truncate(line, width, "", true) + gutter);
		}
		this.#visibleItems = ids.size;
		return [...rows, ...footer.slice(Math.max(0, footer.length - height)).map(fit)];
	}

	routeInlineMouse(event: MouseEvent): boolean {
		const { shell, settings } = this.#host;
		const view = this.#mounted;
		if (shell.overlays.open() && !this.fullscreenActive) return false;
		const { columns, rows } = shell.size();
		const dock = shell.sideDock();
		const geometry = this.docked && dock ? measureSideDock(dock, columns) : undefined;
		if (!geometry && !this.fullscreenActive) {
			this.#drag = undefined;
			return false;
		}
		const driver = shell.host?.driver;
		const row = !this.fullscreenActive && driver?.viewportRow ? driver.viewportRow(event.row) : event.row;
		if (row === null || row < 0 || row >= rows) return false;
		const leftClick = event.action === "press" && event.button === "left";
		const rightClick = event.action === "press" && event.button === "right";
		const motion = event.action === "move" || event.action === "drag";
		const content = typeof view?.content === "function" ? undefined : view?.content;
		let col = event.col;
		if (geometry && dock) {
			if (this.#drag) {
				if (event.action === "drag" && event.button === "left") {
					const wanted = dock.side === "right" ? columns - col - 2 : col - 1;
					const width = Math.max(DRAG_MIN_WIDTH, Math.min(columns - CHAT_MIN_WIDTH - DIVIDER_WIDTH, wanted));
					if (width !== this.#drag.width) {
						this.#drag = { moved: true, width };
						this.applySettings();
					}
					return true;
				}
				const drag = this.#drag;
				this.#drag = undefined;
				if (drag.moved) {
					cfgSidebarWidthColumns.set(settings, drag.width);
					this.applySettings();
				}
				if (event.action === "release") return true;
			}
			if (col >= geometry.divider && col < geometry.divider + DIVIDER_WIDTH) {
				if (leftClick) this.#drag = { width: geometry.panelWidth, moved: false };
				if (rightClick) {
					cfgSidebarWidthColumns.set(settings, 0);
					this.applySettings();
				}
				content?.pointerLeave?.();
				return true;
			}
			col -= geometry.panelLeft;
			if (col < 0 || col >= geometry.panelWidth) {
				content?.pointerLeave?.();
				if (leftClick) this.#releaseDockFocus();
				return false;
			}
			if (leftClick) this.#focusDock();
		}
		if (!view || this.#help) return true;
		if (view.popup) {
			if (leftClick && col > 0 && col < this.#popupWidth - 1 && row > 0 && row <= this.#popupRows)
				view.popup.activatePopupRow(this.#popupStart + row - 1);
			return true;
		}
		if (rightClick) this.cycleView(1);
		else if (event.button === "wheel-up" || event.button === "wheel-down")
			this.scrollBy(event.button === "wheel-up" ? -3 : 3);
		else if (col >= this.#contentWidth) content?.pointerLeave?.();
		else if (row >= this.#footerTop) {
			content?.pointerLeave?.();
			if (row >= this.#controlsTop) view.footer?.routeMouse?.({ leftClick, motion }, row - this.#controlsTop, col);
			else if (leftClick) view.clickEmpty?.();
		} else {
			const index = this.#top + row - 1;
			if (index === -1 && (this.#bodyLength || view.collapsed)) {
				content?.pointerLeave?.();
				if (leftClick) {
					view.collapsed = !view.collapsed;
					this.invalidate();
				}
			} else if (index < 0 || index >= this.#bodyLength) {
				content?.pointerLeave?.();
				if (leftClick) view.clickEmpty?.();
			} else content?.routeMouse?.({ leftClick, motion }, index, col);
		}
		return true;
	}

	dispose(): void {
		this.#unsubscribe();
		this.closeFullscreen();
		this.#releaseDockFocus();
		this.#host.shell.sideDock.set(undefined);
		for (const view of this.#views.values()) if (typeof view.content !== "function") view.content.dispose?.();
		this.#panel.dispose();
	}

	/** Dock options from settings, with out-of-range values warned once and replaced by defaults. */
	#resolveDock(): SidePanelDock {
		const settings = this.#host.settings;
		const dragged = this.#drag?.moved ? this.#drag.width : layoutSize(cfgSidebarWidthColumns.get(settings));
		let ratio = cfgSidebarWidthRatio.get(settings);
		if (ratio < RATIO_BOUNDS.min || ratio > RATIO_BOUNDS.max) {
			this.#warnInvalid(cfgSidebarWidthRatio.id, ratio, `outside [${RATIO_BOUNDS.min}, ${RATIO_BOUNDS.max}]`);
			ratio = cfgSidebarWidthRatio.default;
		}
		// Whole columns, normalized once with the helper SplitPane itself uses,
		// so the toggle's wide/narrow decision and the split's own eligibility
		// read the same numbers (60.9 must not demand 124 columns here while the
		// split docks at 123).
		let min = layoutSize(cfgSidebarWidthMin.get(settings));
		let max = layoutSize(cfgSidebarWidthMax.get(settings));
		// Each bound must be a positive column count on its own: SplitPane
		// normalizes a non-positive one to 0, which passes min <= max yet leaves
		// the panel nothing but its divider.
		if (min < 1 || max < 1) {
			this.#warnInvalid(
				cfgSidebarWidthMin.id,
				{ min, max },
				"sidebar.width.min and sidebar.width.max must be positive",
			);
			min = cfgSidebarWidthMin.default;
			max = cfgSidebarWidthMax.default;
		} else if (min > max) {
			this.#warnInvalid(cfgSidebarWidthMin.id, { min, max }, "sidebar.width.min exceeds sidebar.width.max");
			min = cfgSidebarWidthMin.default;
			max = cfgSidebarWidthMax.default;
		}
		let splitAt = layoutSize(cfgSidebarSplitAt.get(settings));
		const smallest = min + CHAT_MIN_WIDTH + DIVIDER_WIDTH;
		if (splitAt < smallest) {
			this.#warnInvalid(cfgSidebarSplitAt.id, splitAt, `below the ${smallest} columns a dock needs`);
			// The default may be too small for custom minimums as well; the
			// threshold must admit both panes, or a wide toggle would enable a
			// dock the split can never show and never offer the fullscreen form.
			splitAt = Math.max(cfgSidebarSplitAt.default, smallest);
		}
		// A dragged width replaces the ratio and bounds; the split still leaves the chat its minimum.
		const width =
			dragged > 0 ? { fixed: Math.max(DRAG_MIN_WIDTH, dragged), min: DRAG_MIN_WIDTH } : { ratio, min, max };
		return {
			side: cfgSidebarSide.get(settings),
			width,
			splitAt,
			chatMinWidth: CHAT_MIN_WIDTH,
		};
	}

	/** Warn once per offending value, through the settings instance's warn-once diagnostics. */
	#warnInvalid(id: string, value: unknown, reason: string): void {
		const warned = this.#host.settings.warnState.invalid;
		if (warned.has(id) && Bun.deepEquals(warned.get(id), value)) return;
		warned.set(id, value);
		logger.warn("Settings: ignoring out-of-range value, using the default", { setting: id, value, reason });
	}
}
