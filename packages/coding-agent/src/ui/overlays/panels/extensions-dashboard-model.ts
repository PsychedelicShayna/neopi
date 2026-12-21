/**
 * The extension control center: provider tabs over the inventory list and
 * the inspector of the selected extension. Toggling an item, a provider
 * (its master switch) or a provider's `~/` opt-in goes through the runtime,
 * then the inventory reloads.
 *
 * Keys: Tab/Shift+Tab or ←/→ switch provider, ↑/↓ move, Space/Enter toggle,
 * PgUp/PgDn page the inspector (when it overflows), the expand key expands
 * it, typing searches, Esc clears the search then closes, Ctrl+C closes.
 */
import type { Accessor, KeyEvent } from "@oh-my-pi/pi-tui";
import type { TspScrollBy } from "@oh-my-pi/pi-wire";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { signal } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { logger } from "@oh-my-pi/pi-utils";
import type { ExtensionDashboardRuntime } from "../../../extensibility/inventory/extension-dashboard";
import { applyFilter } from "../../../extensibility/inventory/state-manager";
import { type Extension, isShadowedExtension } from "../../../extensibility/inventory/types";
import { type DashboardLayout, dashboardLayout } from "../../styles/panels/extensions";
import { keyGlyph } from "../../styles/panels/common";
import { ExtensionInspectorModel } from "./extension-inspector-model";
import { ExtensionListModel } from "./extension-list-model";
import {
	filterByProvider,
	type ProviderTab,
	providerTabs,
	snapshotTools,
	type ToolRuntimeSource,
	withDisabledIds,
} from "./extensions-data";
import { MenuKeyReader, type MenuNavAction, menuScrollBy } from "../../keys/menu-navigation";
import { appToolsExpandKeys } from "../../../config/keybindings/matchers";

export type { ExtensionDashboardRuntime };

/** A provider tab as the tab bar draws it. */
export interface ProviderTabView {
	readonly id: string;
	readonly label: string;
	/** The label without its count (when the bar is too narrow). */
	readonly short: string;
	/** An empty enabled provider: skipped and inert. */
	readonly muted: boolean;
}

export interface ExtensionDashboardOptions {
	readonly runtime: ExtensionDashboardRuntime;
	readonly terminal: {
		readonly theme: Accessor<Theme>;
		readonly size: Accessor<{ readonly columns: number; readonly rows: number }>;
	};
	readonly toolSource?: ToolRuntimeSource;
	/** Effective inspector expansion binding. */
	readonly expandKey?: string;
	onClose?(): void;
}

/** Forwarded inspector paging for the native preview (bumped per page key). */
export interface InspectorScrollRequest {
	readonly by: TspScrollBy;
	readonly n: number;
}

export class ExtensionDashboardModel {
	readonly rev = signal(0);
	readonly list: ExtensionListModel;
	readonly inspector: ExtensionInspectorModel;
	tabs: ProviderTab[];
	/** The tab bar's tab (the provider in view). */
	activeTab = 0;
	hoverTab: string | null = null;
	extensions: Extension[];
	tabFiltered: Extension[];
	searchFiltered: Extension[];
	searchQuery = "";
	selected: Extension | null;
	/** The inspector's terminal scroll. */
	inspectorScroll = 0;
	nativeScroll: InspectorScrollRequest | undefined;
	readonly expandKey: string;
	readonly expandGlyph: string;
	pane: "list" | "inspector" = "list";
	help = false;
	readonly #keys = new MenuKeyReader();
	#pending = 0;
	#refresh = 0;
	#unsubscribers: (() => void)[] = [];
	#rev = 0;

	private constructor(
		readonly runtime: ExtensionDashboardRuntime,
		readonly terminal: ExtensionDashboardOptions["terminal"],
		readonly toolSource: ToolRuntimeSource | undefined,
		readonly options: ExtensionDashboardOptions,
		extensions: Extension[],
	) {
		this.expandKey = options.expandKey ?? appToolsExpandKeys()[0]!;
		this.expandGlyph = keyGlyph(this.expandKey);
		this.extensions = extensions;
		this.tabs = providerTabs(extensions, runtime.getProviders());
		this.tabFiltered = extensions;
		this.searchFiltered = extensions;
		this.selected = extensions[0] ?? null;
		this.inspector = new ExtensionInspectorModel(runtime.inspectorSource);
		this.inspector.setMcpSource(runtime.mcpSource);
		this.inspector.setToolSource(toolSource);
		this.list = new ExtensionListModel(
			this.searchFiltered,
			{
				getProviders: () => this.runtime.getProviders(),
				onSelectionChange: ext => {
					this.selected = ext;
					this.inspector.setExtension(ext);
					this.inspectorScroll = 0;
				},
				onToggle: (id, enabled) => void this.#run(this.#toggleExtension(id, enabled)),
				onMasterToggle: id => this.#toggleProvider(id),
				onUserSourceToggle: id => this.#toggleUserSource(id),
				masterSwitchProvider: null,
				mcpSource: runtime.mcpSource,
				toolSource,
			},
			Math.max(3, terminal.size().rows - 9),
		);
		this.list.setFocused(true);
		if (this.selected) this.inspector.setExtension(this.selected);
		this.#unsubscribers.push(...runtime.subscribeMcpChanges(() => this.touch()));
		if (toolSource?.subscribe) this.#unsubscribers.push(toolSource.subscribe(() => this.touch()));
	}

	static async create(options: ExtensionDashboardOptions): Promise<ExtensionDashboardModel> {
		const runtime = options.runtime;
		const extensions = await runtime.loadExtensions(runtime.getDisabledExtensions());
		return new ExtensionDashboardModel(runtime, options.terminal, options.toolSource, options, extensions);
	}

	#tools?: ToolRuntimeSource;
	#toolsRevision = -1;

	/** The list, inspector and native properties describe the same inventory revision. */
	tools(): ToolRuntimeSource | undefined {
		const revision = this.rev();
		if (this.#toolsRevision !== revision) {
			this.#toolsRevision = revision;
			this.#tools = snapshotTools(this.toolSource);
		}
		return this.#tools;
	}

	touch(): void {
		this.rev.set(++this.#rev);
	}

	dispose(): void {
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers = [];
	}

	// ─── Tabs ───────────────────────────────────────────────────────────────

	tabViews(): ProviderTabView[] {
		const disabled = this.terminal.theme().symbols.symbol("status.disabled");
		return this.tabs.map(tab => {
			const all = tab.id === "all";
			let label = tab.count > 0 ? `${tab.label} (${tab.count})` : tab.label;
			if (!tab.enabled && !all) label = `${disabled} ${label}`;
			return { id: tab.id, label, short: tab.label, muted: tab.count === 0 && tab.enabled && !all };
		});
	}

	activeProviderId(): string | null {
		const tab = this.tabs[this.activeTab];
		return tab && tab.id !== "all" ? tab.id : null;
	}

	#setActiveTab(index: number): void {
		const next = Math.max(0, Math.min(index, this.tabs.length - 1));
		if (next === this.activeTab) return;
		this.activeTab = next;
		this.#selectProvider(this.tabs[next]!.id);
	}

	/** Activate tab `id` (muted tabs are inert). */
	selectTab(id: string): void {
		const index = this.tabs.findIndex(tab => tab.id === id);
		if (index < 0 || this.tabViews()[index]?.muted) return;
		this.#setActiveTab(index);
	}

	#stepTab(delta: -1 | 1): void {
		const views = this.tabViews();
		const count = views.length;
		for (let step = 1; step <= count; step++) {
			const index = (((this.activeTab + delta * step) % count) + count) % count;
			if (!views[index]?.muted) {
				this.#setActiveTab(index);
				return;
			}
		}
	}

	#selectProvider(id: string): void {
		this.tabFiltered = filterByProvider(this.extensions, id);
		this.searchFiltered = applyFilter(this.tabFiltered, this.searchQuery);
		this.selected = this.searchFiltered[0] ?? null;
		this.list.setExtensions(this.tabFiltered);
		this.list.setMasterSwitchProvider(this.activeProviderId());
		this.list.resetSelection();
		if (this.selected) this.inspector.setExtension(this.selected);
		this.inspectorScroll = 0;
	}

	// ─── Toggles ────────────────────────────────────────────────────────────

	#toggleProvider(providerId: string): void {
		const enabling = this.tabs.find(tab => tab.id === providerId)?.enabled === false;
		this.runtime.toggleProvider(providerId);
		if (!enabling) void this.#run(this.#disconnectMcp(providerId));
		else void this.#reload();
	}

	#toggleUserSource(providerId: string): void {
		if (!this.runtime.toggleUserSource(providerId)) void this.#run(this.#disconnectMcp(providerId, "user"));
		else void this.#reload();
	}

	/** A disabled provider's MCP servers leave the session (its configs stay as they are). */
	async #disconnectMcp(providerId: string, level?: "user" | "project"): Promise<void> {
		const names = new Set(
			this.extensions
				.filter(
					ext =>
						ext.kind === "mcp" &&
						ext.source.provider === providerId &&
						(level === undefined || ext.source.level === level) &&
						!isShadowedExtension(ext),
				)
				.map(ext => ext.name),
		);
		for (const name of names) {
			try {
				await this.runtime.applyMcpToggle(name, false);
			} catch (error) {
				logger.warn("Failed to disconnect MCP server after provider disable", {
					name,
					providerId,
					error: String(error),
				});
			}
		}
	}

	async #toggleExtension(id: string, enabled: boolean): Promise<void> {
		// MCP servers are switched in mcp.json, the one list `/mcp` and the runtime agree on.
		if (id.startsWith("mcp:")) {
			return this.#toggleMcp(id, enabled);
		}
		const disabled = this.runtime.getDisabledExtensions().slice();
		const at = disabled.indexOf(id);
		if (enabled && at !== -1) {
			disabled.splice(at, 1);
			this.runtime.setDisabledExtensions(disabled);
		} else if (!enabled && at === -1) {
			disabled.push(id);
			this.runtime.setDisabledExtensions(disabled);
		}
		this.#applyDisabled(disabled);
		if (id.startsWith("rule:") && this.runtime.onRulesChanged) {
			try { await this.runtime.onRulesChanged(); }
			catch (error) { logger.warn("Failed to refresh live rules after toggle", { id, enabled, error: String(error) }); }
		}
	}

	async #toggleMcp(id: string, enabled: boolean): Promise<void> {
		const name = id.slice("mcp:".length);
		const owner = this.extensions.find(ext => ext.id === id && !isShadowedExtension(ext));
		const writable =
			owner && (owner.source.provider === "native" || owner.source.provider === "mcp-json") ? owner.path : undefined;
		try {
			await this.runtime.persistMcpToggle(name, enabled, writable);
		} catch (error) {
			logger.warn("Failed to persist MCP toggle", { name, enabled, error: String(error) });
			return;
		}
		try {
			await this.runtime.applyMcpToggle(name, enabled);
		} catch (error) {
			logger.warn("Failed to apply MCP toggle to live manager", { name, enabled, error: String(error) });
		}
		// A legacy `mcp:<name>` disable flag must not outlive a re-enable.
		const stored = this.runtime.getDisabledExtensions().slice();
		const at = stored.indexOf(id);
		if (enabled && at !== -1) {
			stored.splice(at, 1);
			this.runtime.setDisabledExtensions(stored);
			this.#applyDisabled(stored);
		}
	}

	#applyDisabled(ids: string[]): void {
		const disabled = new Set(ids);
		const providers = this.runtime.getProviders();
		const update = (ext: Extension) => withDisabledIds(ext, disabled, providers);
		this.extensions = this.extensions.map(update);
		this.tabFiltered = this.tabFiltered.map(update);
		this.searchFiltered = this.searchFiltered.map(update);
		this.selected = this.selected ? update(this.selected) : null;
		this.list.setExtensions(this.tabFiltered);
		if (this.selected) this.inspector.setExtension(this.selected);
		this.touch();
	}

	async #reload(): Promise<void> {
		const token = ++this.#refresh;
		const extensions = await this.runtime.loadExtensions(this.runtime.getDisabledExtensions());
		if (token !== this.#refresh) return;
		const current = this.tabs[this.activeTab]?.id;
		const providerId = current ?? "all";
		this.tabs = providerTabs(extensions, this.runtime.getProviders());
		this.extensions = extensions;
		this.tabFiltered = filterByProvider(extensions, providerId);
		this.searchFiltered = applyFilter(this.tabFiltered, this.searchQuery);
		const index = this.tabs.findIndex(tab => tab.id === current);
		this.activeTab = index >= 0 ? index : Math.max(0, Math.min(this.activeTab, this.tabs.length - 1));
		this.list.setExtensions(this.tabFiltered);
		this.list.setMasterSwitchProvider(this.activeProviderId());
		this.selected = this.list.selectedExtension();
		this.inspector.setExtension(this.selected);
		this.touch();
	}

	// ─── Input ──────────────────────────────────────────────────────────────

	#close(): void {
		this.dispose();
		this.options.onClose?.();
	}

	clearSearch(): void {
		this.searchQuery = "";
		this.searchFiltered = this.tabFiltered;
		this.list.setExtensions(this.tabFiltered);
		this.list.clearSearch();
		this.touch();
	}

	/** The face at the terminal's size, as keys and the wheel see it. */
	#reference(): DashboardLayout {
		const size = this.terminal.size();
		return dashboardLayout(this, size.columns, size.rows, this.terminal.theme());
	}

	get blocksMenuHistory(): boolean { return this.#pending > 0; }

	async #run(operation: Promise<void>): Promise<void> {
		this.#pending++;
		try { await operation; }
		finally { this.#pending--; this.touch(); }
		// Reloading reads inventory only. History is safe once persistence and live changes finish.
		await this.#reload();
	}

	navigationSnapshot() {
		return { provider: this.tabs[this.activeTab]?.id, pane: this.pane, list: this.list.navigationSnapshot(),
			expanded: this.inspector.expanded, scroll: this.inspectorScroll };
	}

	restoreNavigation(saved: ReturnType<ExtensionDashboardModel["navigationSnapshot"]>): void {
		if (saved.provider) this.selectTab(saved.provider);
		this.list.restoreNavigation(saved.list);
		this.#syncSearch();
		this.#setPane(saved.pane);
		if (this.list.navigationSnapshot().selected === saved.list.selected) {
			if (this.inspector.expanded !== saved.expanded) this.inspector.toggleExpanded();
			this.inspectorScroll = saved.scroll;
		}
		this.nativeScroll = undefined;
		this.touch();
	}

	#setPane(pane: "list" | "inspector"): void {
		this.pane = pane;
		this.list.setFocused(pane === "list");
		this.#keys.reset();
	}

	#navigateInspector(action: MenuNavAction, layout: DashboardLayout): void {
		const max = Math.max(0, layout.inspectorTotal - layout.contentRows);
		let next = Math.min(this.inspectorScroll, max);
		switch (action.kind) {
			case "boundary": next = action.edge === "first" ? 0 : max; break;
			case "move": case "scroll": next += action.delta; break;
			case "page": next += action.delta * Math.max(1, layout.contentRows - 1); break;
			case "halfPage": next += action.delta * Math.max(1, Math.floor(layout.contentRows / 2)); break;
			default: return;
		}
		this.inspectorScroll = Math.max(0, Math.min(max, next));
		const by = menuScrollBy(action);
		if (by) this.nativeScroll = { by, n: (this.nativeScroll?.n ?? 0) + 1 };
	}

	#cancel(): void {
		if (this.list.editingSearch || this.searchQuery) this.clearSearch();
		else this.#close();
	}

	key(key: KeyEvent): void {
		if (key.kind === "release") return;
		if (this.list.handleFilter(key)) {
			this.#syncSearch();
			this.#keys.reset();
			this.touch();
			return;
		}
		if (this.help || key.text === "?") {
			this.help = !this.help;
			this.#keys.reset();
			this.touch();
			return;
		}
		const action = this.#keys.read(key);
		if (action === "pending") return;
		if (action?.kind === "cancel") return this.#cancel();
		if (key.id === this.expandKey) this.inspector.toggleExpanded();
		else if (!action) return;
		else if (action.kind === "horizontal") this.#stepTab(action.delta);
		else if (action.kind === "context") this.#setPane(this.pane === "list" ? "inspector" : "list");
		else if (action.kind === "search") {
			this.#setPane("list");
			this.list.field.focus();
		} else if (this.pane === "list") {
			this.list.setMaxVisible(Math.max(3, this.#reference().contentRows - 2));
			this.list.navigate(action);
		} else this.#navigateInspector(action, this.#reference());
		this.#syncSearch();
		this.touch();
	}

	#syncSearch(): void {
		if (this.list.query !== this.searchQuery) {
			this.searchQuery = this.list.query;
			this.searchFiltered = applyFilter(this.tabFiltered, this.searchQuery);
		}
	}

	/** A pointer event at a cell of the face `layout`. */
	mouse(layout: DashboardLayout, event: MouseEvent, row: number, col: number): void {
		if (this.help) return;
		this.list.setMaxVisible(Math.max(3, layout.contentRows - 2));
		const innerCol = col - 2;
		const tabLine = row - 1;
		const overTabs = tabLine >= 0 && tabLine < layout.tabRows;
		const bodyLine = row - (layout.tabRows + 2);
		const inBody =
			bodyLine >= 0 && bodyLine < layout.contentRows && col >= 2 && col < 2 + layout.left + 3 + layout.right;
		const overList = inBody && innerCol < layout.left;
		const overInspector = inBody && innerCol >= layout.left + 3;
		const tabAt = () => {
			const zone = layout.zones.find(
				entry => entry.line === tabLine && innerCol >= entry.start && innerCol < entry.end,
			);
			return zone ? this.tabViews()[zone.index] : undefined;
		};
		if (event.button === "wheel-up" || event.button === "wheel-down") {
			const delta = event.button === "wheel-down" ? 1 : -1;
			if (overList) this.list.handleWheel(delta);
			else if (overInspector) {
				const max = Math.max(0, layout.inspectorTotal - layout.contentRows);
				this.inspectorScroll = Math.max(0, Math.min(this.inspectorScroll + delta, max));
			}
		} else if (event.action === "move" || event.action === "drag") {
			const tab = overTabs ? tabAt() : undefined;
			this.hoverTab = tab && !tab.muted ? tab.id : null;
			this.list.setHoverIndex(overList ? this.list.hitTest(bodyLine) : null);
		} else if (event.button === "left" && event.action === "press") {
			if (overTabs) {
				const tab = tabAt();
				if (tab) this.selectTab(tab.id);
			} else if (overList) {
				this.#setPane("list");
				if (bodyLine === 0) this.list.field.focus();
				else {
					this.list.handleClick(bodyLine);
					this.#syncSearch();
				}
			} else if (overInspector) this.#setPane("inspector");
		}
		this.touch();
	}

	/** A native pick or action: rows select/toggle, scopes switch provider, toggle/expand/clear/close. */
	event(kind: "select" | "activate" | "action", value: string | undefined, act?: string): void {
		if (this.help) { this.help = false; this.touch(); return; }
		if (kind !== "action") {
			if (value !== undefined) {
				this.#setPane("list");
				this.list.pickNative(value, kind === "activate");
				this.#syncSearch();
			}
			this.touch();
			return;
		}
		switch (act) {
			case "close":
				return this.#cancel();
			case "clear":
				return this.clearSearch();
			case "scope":
				if (value) this.selectTab(value);
				break;
			case "toggle":
				this.list.activateSelected();
				break;
			case "expand":
				this.inspector.toggleExpanded();
				break;
		}
		this.touch();
	}

	footerText(): string {
		if (this.list.editingSearch) return t("overlays.extension_dashboard.search_footer");
		return t("overlays.extension_dashboard.dashboard_footer", {
			value: this.pane === "list" ? t("overlays.extension_dashboard.toggle_footer") : "",
			expandKeyHint: this.expandGlyph,
		});
	}
}
