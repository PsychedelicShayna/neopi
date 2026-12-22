import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { MenuKeyReader } from "../../ui/keys/menu-navigation";
import type { PanelPointer, PanelSelectionTarget } from "./section";
import { agentOperation, liveAgentProgress } from "../view-model/overlays/agent-hub-renderer";
import {
	hubModel,
	type ShortModelSlugs,
	shortModelSlugsFor,
	STATUS_COLOR,
	STATUS_SYMBOL,
} from "../../ui/overlays/pickers/agent-hub-model";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { AgentRecordLike, AgentStatus } from "../../registry/agent-hub-types";
import { agentColored } from "../../ui/tools/agent-identity";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import type { ObservableSession } from "../../task/session-observer-registry";
import { truncateToWidth } from "../../utils/text-width";
import { uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { Settings } from "../../config/settings";
import type { SidePanelViewAction, SidePanelViewSection } from "../controllers/side-panel-controller";
import { cfgSidebarAgentAutoscroll, cfgSidebarAgentFilters, cfgSidebarAgentOrder } from "../settings";
import { RowSelection, selectedRow } from "./row-selection";

/** What the agents section needs from its host. */
export interface AgentsSectionHost {
	settings: Settings;
	/** This UI's roster, already scoped to its root (the Agent Hub's list). */
	agents(): readonly AgentRecordLike[];
	observed(id: string): ObservableSession | undefined;
	/** A live repaint tick is needed only while this section is on screen. */
	visible(): boolean;
	/** The agent whose transcript the main area shows, or undefined for the primary session. */
	focusedAgentId(): string | undefined;
	/** Show `id`'s transcript in the main area; the host surfaces focus failures. */
	focus(id: string): void | Promise<void>;
	/** Return the main area to the primary session. */
	returnToPrimary(): void;
	/** Open `id`'s transcript, as the Agent Hub's Enter does. */
	openTranscript(id: string): void;
	/** Open the IRC viewer to message `id`. */
	message(id: string): void;
	/** The Agent Hub's explicit revive and kill. */
	revive(id: string): void;
	kill(id: string): void;
	requestRender(): void;
	/** Roster lifecycle and observed progress changes; returns the unsubscribe. */
	onChange(listener: (event?: AgentRosterChange) => void): () => void;
}

const FILTER_CONTROLS = ["running", "idle", "parked", "advisors", "aborted", "auto"] as const;
type AgentControlId = (typeof FILTER_CONTROLS)[number];

interface StatusChange {
	status: AgentStatus;
	createdAt: number;
	at: number;
	sequence: number;
}

interface AgentRosterChange {
	type: "registered" | "status_changed" | "metadata_changed" | "removed";
	ref: AgentRecordLike;
}

type AgentFollowTarget = { row: number; edge: "start" | "end"; revision: string };

function isListed(ref: AgentRecordLike): boolean {
	return ref.kind === "sub" || ref.kind === "advisor";
}

function compareChanges(a: StatusChange, b: StatusChange): number {
	return a.at - b.at || a.sequence - b.sequence;
}

function elapsedClock(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const tail = String(seconds % 60).padStart(2, "0");
	if (minutes < 60) return `${minutes}:${tail}`;
	return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${tail}`;
}

/** Rows of the `f` popup: every filter control, then the sort direction. */
const POPUP_ROWS = [...FILTER_CONTROLS, "order"] as const;
type AgentPopupRow = (typeof POPUP_ROWS)[number];

/**
 * The filter row stays fixed below the document, even when no agent matches:
 * it shows what is filtered and a click toggles one control. `f` opens the
 * popup where the keyboard toggles filters, autoscroll and the sort direction.
 */
class AgentControls {
	readonly #host: AgentsSectionHost;
	#popupStart = 0;
	/** Popup cursor while the `f` popup is open; undefined otherwise. */
	#selected: number | undefined;
	#hits: { line: number; start: number; end: number; id: AgentControlId }[] = [];

	constructor(host: AgentsSectionHost) {
		this.#host = host;
	}

	get popupOpen(): boolean {
		return this.#selected !== undefined;
	}

	render(width: number): readonly string[] {
		const theme = currentTheme();
		const rows: string[] = [];
		this.#hits = [];
		let line = "";
		let used = 0;
		for (const id of FILTER_CONTROLS) {
			const on = this.#isOn(id);
			const text = truncateToWidth(`${on ? "+" : "-"}${t(`overlays.side_panel.filter.${id}`)}`, width, "");
			const size = visibleWidth(text);
			if (used > 0 && used + size + 1 > width) {
				rows.push(line);
				line = "";
				used = 0;
			}
			if (used > 0) {
				line += " ";
				used++;
			}
			this.#hits.push({ line: rows.length, start: used, end: used + size, id });
			used += size;
			line += on ? theme.style("strong", theme.fg("accent", text)) : theme.fg("muted", text);
		}
		rows.push(line);
		return rows;
	}

	routeMouse(event: PanelPointer, line: number, col: number): void {
		if (!event.leftClick) return;
		const hit = this.#hits.find(cell => cell.line === line && col >= cell.start && col < cell.end);
		if (hit) this.#toggle(hit.id);
	}

	/** `f`: open the popup on its first row. */
	openPopup(): void {
		this.#selected = 0;
		this.#host.requestRender();
	}

	closePopup(): void {
		if (this.#selected === undefined) return;
		this.#selected = undefined;
		this.#host.requestRender();
	}

	renderPopup(rowBudget: number): { title: string; rows: string[]; firstRow: number } {
		const theme = currentTheme();
		const count = Math.max(0, rowBudget);
		const startIndex = (this.#popupStart = Math.max(
			0,
			Math.min(this.#selected!, POPUP_ROWS.length - count, Math.max(this.#popupStart, this.#selected! - count + 1)),
		));
		const endIndex = Math.min(POPUP_ROWS.length, startIndex + count);
		const rows: string[] = [];
		for (let index = startIndex; index < endIndex; index++) {
			const id = POPUP_ROWS[index]!;
			const label =
				id === "order"
					? t(`overlays.side_panel.order.${cfgSidebarAgentOrder.get(this.#host.settings)}`)
					: `${this.#isOn(id) ? "[x]" : "[ ]"} ${t(`overlays.side_panel.filter_long.${id}`)}`;
			const selected = index === this.#selected;
			const text = `${selected ? theme.symbols.symbol("nav.selected") : " "} ${label}`;
			rows.push(selected ? theme.style("strong", theme.fg("accent", text)) : text);
		}
		return {
			title: t("overlays.side_panel.filters_title") + uiProvenanceSuffix("features", "side-panel-filters", true),
			rows,
			firstRow: startIndex,
		};
	}

	activatePopupRow(row: number): void {
		const id = POPUP_ROWS[row];
		if (!id || !this.popupOpen) return;
		this.#selected = row;
		this.#toggle(id);
	}

	/** While the popup is open it reads every key: arrows (hjkl with Vim navigation) move, Space or Enter toggles, Esc, `f` or `q` close. */
	handlePopupInput(data: KeyEvent, keys: MenuKeyReader, popupFits: boolean): boolean {
		if (this.#selected === undefined) return false;
		if (data.id === "f" || data.id === "q") {
			keys.reset();
			this.closePopup();
			return true;
		}
		const action = keys.read(data);
		if (action === "pending") return true;
		const count = POPUP_ROWS.length;
		switch (action?.kind) {
			case "move":
			case "context":
				this.#selected = (this.#selected + action.delta + count) % count;
				this.#host.requestRender();
				break;
			case "boundary":
				this.#selected = action.edge === "first" ? 0 : count - 1;
				this.#host.requestRender();
				break;
			case "toggle":
			case "confirm":
			case "horizontal":
				if (popupFits) this.activatePopupRow(this.#selected);
				break;
			case "cancel":
				this.closePopup();
				break;
		}
		return true;
	}

	invalidate(): void {}

	#isOn(id: AgentControlId): boolean {
		const settings = this.#host.settings;
		return id === "auto"
			? cfgSidebarAgentAutoscroll.get(settings)
			: cfgSidebarAgentFilters.get(settings).includes(id);
	}

	#toggle(id: AgentPopupRow): void {
		const settings = this.#host.settings;
		if (id === "order") {
			const top = cfgSidebarAgentOrder.get(settings) === "newest-at-top";
			cfgSidebarAgentOrder.set(settings, top ? "newest-at-bottom" : "newest-at-top");
		} else if (id === "auto") cfgSidebarAgentAutoscroll.set(settings, !cfgSidebarAgentAutoscroll.get(settings));
		else {
			const current = cfgSidebarAgentFilters.get(settings);
			cfgSidebarAgentFilters.set(
				settings,
				current.includes(id) ? current.filter(filter => filter !== id) : [...current, id],
			);
		}
		this.#host.requestRender();
	}
}

class AgentsContent {
	readonly #host: AgentsSectionHost;
	readonly #unsubscribe: () => void;
	readonly #changes = new Map<string, StatusChange>();
	#sequence = 0;
	#tick: NodeJS.Timeout | undefined;
	#target: AgentFollowTarget | undefined;
	/** Agent id per rendered body row, from the last render. */
	#rowIds: readonly string[] = [];
	#hovered: string | undefined;
	#pendingFocus: { id: string } | undefined;
	readonly selection: RowSelection;

	itemIdAtRow(row: number): string | undefined {
		return this.#rowIds[row];
	}

	constructor(host: AgentsSectionHost) {
		this.#host = host;
		this.selection = new RowSelection(() => host.requestRender());
		this.#unsubscribe = host.onChange(event => {
			if (event?.type === "removed") this.#changes.delete(event.ref.id);
			else if (event && isListed(event.ref) && event.type !== "metadata_changed") {
				this.#observe(event.ref, event.type);
			}
			if (host.visible()) host.requestRender();
		});
	}

	#observe(ref: AgentRecordLike, event?: "registered" | "status_changed"): StatusChange {
		const previous = event === "registered" ? undefined : this.#changes.get(ref.id);
		if (previous?.status === ref.status && previous.createdAt === ref.createdAt) return previous;
		const at = !previous && event !== "status_changed" && ref.status === "running" ? ref.createdAt : ref.lastActivity;
		const change = { status: ref.status, createdAt: ref.createdAt, at, sequence: this.#sequence++ };
		this.#changes.set(ref.id, change);
		return change;
	}

	render(width: number): readonly string[] {
		const settings = this.#host.settings;
		const filters = cfgSidebarAgentFilters.get(settings);
		const newestAtTop = cfgSidebarAgentOrder.get(settings) === "newest-at-top";
		const follow = cfgSidebarAgentAutoscroll.get(settings);
		const agents = [];
		for (const ref of this.#host.agents()) {
			if (!isListed(ref)) continue;
			const change = this.#observe(ref);
			if (filters.includes(ref.kind === "advisor" ? "advisors" : ref.status)) agents.push({ ref, change });
		}
		agents.sort((a, b) => {
			const parked = Number(b.ref.status === "parked") - Number(a.ref.status === "parked");
			if (parked) return newestAtTop ? -parked : parked;
			const chronology = compareChanges(a.change, b.change);
			return newestAtTop || a.ref.status === "parked" ? -chronology : chronology;
		});
		this.#target = undefined;
		const ids: string[] = [];
		this.#rowIds = ids;
		this.selection.begin();
		if (agents.length === 0) {
			this.#hovered = undefined;
			this.selection.finish();
			return [currentTheme().fg("muted", truncateToWidth(t("overlays.side_panel.no_agents_match"), width))];
		}
		const focused = this.#host.focusedAgentId();
		const short = shortModelSlugsFor(agents.map(({ ref }) => ({ ref, observed: this.#host.observed(ref.id) })));
		const now = Date.now();
		const lines: string[] = [];
		let newest: StatusChange | undefined;
		let live = false;
		for (const { ref, change } of agents) {
			const top = lines.length;
			const running = ref.status === "running";
			live ||= running;
			this.#appendAgent(lines, ref, change, now, width, ref.id === focused, short);
			for (let row = top; row < lines.length; row++) ids.push(ref.id);
			if (this.selection.add(ref.id, top, lines.length)) {
				for (let row = top; row < lines.length; row++) lines[row] = selectedRow(lines[row]!, width);
			}
			// Follow running work first; a parking transition must not pull it out of view.
			if (
				follow &&
				(!newest || (running === (newest.status === "running") ? compareChanges(change, newest) > 0 : running))
			) {
				newest = change;
				this.#target = {
					row: newestAtTop ? top : lines.length - 1,
					edge: newestAtTop ? "start" : "end",
					revision: `${newestAtTop}:${filters.join(",")}:${change.sequence}`,
				};
			}
		}
		if (this.#hovered !== undefined && !ids.includes(this.#hovered)) this.#hovered = undefined;
		this.selection.finish();
		if (live && !this.#tick) {
			this.#tick = setTimeout(
				() => {
					this.#tick = undefined;
					if (this.#host.visible()) this.#host.requestRender();
				},
				1000 - (now % 1000),
			);
			this.#tick.unref?.();
		}
		return lines;
	}

	#appendAgent(
		lines: string[],
		ref: AgentRecordLike,
		change: StatusChange,
		now: number,
		width: number,
		focused: boolean,
		short: ShortModelSlugs,
	): void {
		const observed = this.#host.observed(ref.id);
		const progress = observed?.progress;
		const running = ref.status === "running";
		const currentProgress = liveAgentProgress(ref, observed);
		const current = currentProgress?.currentTool;
		const waitAt = current === "wait" ? currentProgress?.currentToolStartMs : undefined;
		const duration = running
			? currentProgress && observed?.progressAt !== undefined
				? currentProgress.durationMs + Math.max(0, now - observed.progressAt)
				: now - change.at
			: (progress?.durationMs ?? ref.history?.metrics?.durationMs ?? change.at - ref.createdAt);
		const name = agentColored(currentTheme(), ref.id, sanitizeDisplaySingleLine(ref.id));
		const theme = currentTheme();
		const slug = hubModel(ref, observed, short)?.text;
		const gutter = focused ? theme.fg("accent", "▍") : " ";
		const model = slug ? theme.fg("muted", ` ${slug}`) : "";
		const advisor =
			ref.kind === "advisor" ? theme.fg("warning", ` ${t("overlays.agent_hub.read_only_badge_native")}`) : "";
		const header = `${gutter}${currentTheme().fg(STATUS_COLOR[ref.status], currentTheme().symbols.symbol(STATUS_SYMBOL[ref.status]))} ${focused ? theme.style("strong", name) : name}${model}${advisor}`;
		const assignment =
			progress?.assignment ?? observed?.description ?? progress?.task ?? (!running ? ref.activity : undefined);
		const operation = agentOperation(ref, currentProgress);
		const branch = theme.fg("dim", " ├ ");
		const leaf = theme.fg("dim", " └ ");
		const clock = theme.fg("muted", elapsedClock(duration));
		const hovered = ref.id === this.#hovered;
		const start = lines.length;
		lines.push(
			header,
			`${branch}${clock}${assignment ? ` ${sanitizeDisplaySingleLine(assignment)}` : ""}`,
			`${waitAt === undefined ? leaf : branch}${sanitizeDisplaySingleLine(operation)}`,
		);
		if (waitAt !== undefined) {
			lines.push(
				`${leaf}${theme.fg("warning", t("overlays.side_panel.wait", { duration: formatDuration(now - waitAt) }))}`,
			);
		}
		for (let row = start; row < lines.length; row++) {
			const fitted = truncateToWidth(lines[row]!, width);
			lines[row] = hovered ? selectedRow(fitted, width) : fitted;
		}
	}

	followTarget(): AgentFollowTarget | undefined {
		return this.#target;
	}

	routeMouse(event: PanelPointer, line: number): void {
		const id = this.#rowIds[line];
		if (event.motion) {
			this.#setHovered(id);
			return;
		}
		if (!event.leftClick) return;
		if (id === undefined) {
			this.clickEmpty();
			return;
		}
		if (id === this.#host.focusedAgentId() || id === this.#pendingFocus?.id) {
			this.#pendingFocus = undefined;
			this.#host.returnToPrimary();
			return;
		}
		const completion = this.#host.focus(id);
		if (completion) {
			const pending = { id };
			this.#pendingFocus = pending;
			const settled = () => {
				if (this.#pendingFocus === pending) this.#pendingFocus = undefined;
			};
			void completion.then(settled, settled);
		} else {
			this.#pendingFocus = undefined;
		}
	}

	/** A click on panel space with no agent row returns to the primary session. */
	clickEmpty(): void {
		if (this.#host.focusedAgentId() === undefined && this.#pendingFocus === undefined) return;
		this.#pendingFocus = undefined;
		this.#host.returnToPrimary();
	}

	pointerLeave(): void {
		this.#setHovered(undefined);
	}

	invalidate(): void {}

	dispose(): void {
		this.#unsubscribe();
		clearTimeout(this.#tick);
	}

	#setHovered(id: string | undefined): void {
		if (id === this.#hovered) return;
		this.#hovered = id;
		this.#host.requestRender();
	}
}

/**
 * An Agent Hub jump list with its own live task tree and fixed filter row.
 * Keyboard: Up/Down select an agent, Right/Enter opens its transcript, `i`
 * messages it, `r`/`x` revive or kill it, `f` opens the filter popup.
 */
export class AgentsSection implements SidePanelViewSection {
	readonly id = "agents";
	get title(): string {
		return t("overlays.side_panel.agents_title");
	}
	readonly order = 10;
	collapsed?: boolean;
	readonly content: AgentsContent;
	readonly footer: AgentControls;
	readonly #host: AgentsSectionHost;

	constructor(host: AgentsSectionHost) {
		this.#host = host;
		this.content = new AgentsContent(host);
		this.footer = new AgentControls(host);
	}

	followTarget(): AgentFollowTarget | undefined {
		return this.content.followTarget();
	}

	selectionTarget(): PanelSelectionTarget | undefined {
		return this.content.selection.target();
	}

	itemIdAtRow(row: number): string | undefined {
		return this.content.itemIdAtRow(row);
	}

	moveSelection(delta: number): boolean {
		return this.content.selection.move(delta);
	}

	selectEdge(edge: "first" | "last"): boolean {
		return this.content.selection.edge(edge);
	}

	clearSelection(): void {
		this.content.selection.clear();
	}

	expand(): void {
		const id = this.content.selection.id;
		if (id !== undefined) this.#host.openTranscript(id);
	}

	actions(): readonly SidePanelViewAction[] {
		// The open popup reads every key itself and explains them in place.
		if (this.footer.popupOpen) return [];
		const filters = {
			key: "f",
			label: t("overlays.side_panel.action.filters"),
			run: () => this.footer.openPopup(),
		};
		const id = this.content.selection.id;
		if (id === undefined) return [filters];
		return [
			{ key: "i", label: t("overlays.side_panel.action.dm"), run: () => this.#host.message(id) },
			{ key: "r", label: t("overlays.native_hint.revive"), run: () => this.#host.revive(id) },
			{ key: "x", label: t("overlays.native_hint.kill"), run: () => this.#host.kill(id) },
			filters,
		];
	}

	handleModeInput(data: KeyEvent, keys: MenuKeyReader, popupFits: boolean): boolean {
		return this.footer.handlePopupInput(data, keys, popupFits);
	}

	resetMode(): void {
		this.footer.closePopup();
	}

	get popup(): AgentControls | undefined {
		return this.footer.popupOpen ? this.footer : undefined;
	}

	clickEmpty(): void {
		this.content.clickEmpty();
	}
}
