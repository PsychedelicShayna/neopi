/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The marketplace plugin selector: every plugin the configured marketplaces
 * offer (version, install state and scope as badges), picking one installs
 * it. A Tern terminal draws the picker sheet; the terminal draws the
 * `plugins` look.
 */
import { computed, type JSXNode, type KeyEvent, onCleanup, signal, type Accessor } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import { PLUGIN_SELECTOR_ROWS } from "../../styles/settings/plugin-selector";
import { closeAction, pickerAction } from "../pickers/select-sheet";
import { confirmKbd } from "../../keys/hints";

/** A plugin a marketplace offers. */
export interface PluginItem {
	readonly plugin: { readonly name: string; readonly version?: string; readonly description?: string };
	readonly marketplace: string;
	/** The install scope this entry stands for (appended to its label, passed to `onSelect`). */
	readonly scope?: "user" | "project";
}

export interface PluginSelectorCallbacks {
	onSelect(pluginName: string, marketplace: string, scope?: "user" | "project"): void;
	onCancel(): void;
}

export interface PluginCatalogue {
	marketplaceCount: number;
	plugins: readonly PluginItem[];
	installedIds: ReadonlySet<string>;
	projectRegistryPath?: string;
}

export interface PluginNavigation {
	search: ReturnType<MenuSearchField["navigationSnapshot"]>;
	selected: string | null;
	projectRegistryPath?: string;
}

export function PluginSelector(props: {
	mode: "install" | "uninstall";
	catalogue: Accessor<PluginCatalogue | Error | undefined>;
	initial?: PluginNavigation;
	onLeave?(state: PluginNavigation): void;
	callbacks: PluginSelectorCallbacks;
}): JSXNode {
	const uninstall = props.mode === "uninstall";
	const field = new MenuSearchField();
	field.restoreNavigation(props.initial?.search);
	const keys = new MenuKeyReader();
	const search = signal({ text: field.value, query: field.query, cursor: field.cursor, focused: field.focused });
	const target = signal(props.initial);
	const rows = computed(() => {
		const source = props.catalogue();
		if (!source || source instanceof Error) return [];
		return source.plugins.map(entry => {
			const { plugin, marketplace, scope } = entry;
			const base = plugin.name + "@" + marketplace;
			const id = scope ? base + "#" + scope : base;
			const installed = source.installedIds.has(base);
			const item: TspPickerItem = {
				id, label: plugin.name, detail: plugin.description, facts: { marketplace },
				badges: [
					...(plugin.version ? [{ text: plugin.version }] : []),
					...(installed ? [{ text: t("overlays.plugin_selector.installed_badge"), tone: "success" as const }] : []),
					...(scope ? [{ text: scope, tone: "accent" as const }] : []),
				],
			};
			const label = plugin.name + (plugin.version ? "@" + plugin.version : "") + (installed ? t("overlays.plugin_selector.installed_tag") : "") + (scope ? " [" + scope + "]" : "");
			return { entry, item, label, registry: scope === "project" ? source.projectRegistryPath : undefined };
		});
	});
	const visible = computed(() => {
		const query = search().query.trim();
		if (!query) return rows();
		const text = (row: ReturnType<typeof rows>[number]) => [row.label, row.entry.marketplace, row.entry.plugin.description].join(" ");
		const regex = compileMenuRegex(query)?.regex;
		return regex ? rows().filter(row => regex.test(text(row))) : fuzzyFilter(rows(), query, text);
	});
	const selected = computed(() => {
		const wanted = target();
		const list = visible();
		if (!wanted) return list[0];
		const row = list.find(row => row.item.id === wanted.selected);
		if (!uninstall) return row ?? list[0];
		if (row?.entry.scope === "project" && (!wanted.projectRegistryPath || row.registry !== wanted.projectRegistryPath)) return undefined;
		return row;
	});
	const snapshot = () => ({ search: field.navigationSnapshot(), selected: selected()?.item.id ?? target()?.selected ?? null,
		projectRegistryPath: selected() ? selected()?.registry : target()?.projectRegistryPath });
	let settled = false;
	onCleanup(() => { settled = true; props.onLeave?.(snapshot()); });
	const actionId = () => uninstall ? "uninstall:" + selected()?.item.id : "confirm";
	const publish = () => {
		keys.reset();
		const changed = field.query !== search.peek().query;
		const missing = uninstall && target() && !selected();
		search.set({ text: field.value, query: field.query, cursor: field.cursor, focused: field.focused });
		if (changed && !missing) target.set(undefined);
	};
	const invalid = () => compileMenuRegex(search().text)?.error;
	const confirm = () => {
		if (settled || invalid()) return;
		if (field.focused) { field.acceptPreview(); publish(); return; }
		const entry = selected()?.entry;
		if (!entry || (uninstall && !entry.scope)) return;
		settled = true;
		props.callbacks.onSelect(entry.plugin.name, entry.marketplace, entry.scope);
	};
	const pick = (id: string, activate: boolean) => {
		const row = visible().find(row => row.item.id === id);
		if (!row || invalid()) return;
		if (field.focused) { if (activate) confirm(); return; }
		target.set({ selected: id, projectRegistryPath: row.registry, search: field.navigationSnapshot() });
		if (activate) confirm();
	};
	const onKey = (key: KeyEvent) => {
		if (key.kind === "release") return true;
		if (field.handle(key)) { publish(); return true; }
		if (key.id === "space") { keys.reset(); if (!uninstall && key.kind !== "repeat") confirm(); return true; }
		const action = keys.read(key);
		if (!action || action === "pending") return true;
		const list = visible();
		const index = list.indexOf(selected()!);
		switch (action.kind) {
			case "search": field.focus(); publish(); break;
			case "cancel": props.callbacks.onCancel(); break;
			case "confirm": if (key.kind !== "repeat") confirm(); break;
			case "move": case "page": case "halfPage": case "boundary": {
				if (!list.length) break;
				const last = list.length - 1;
				const at = action.kind === "boundary" ? (action.edge === "first" ? 0 : last)
					: index < 0 ? (action.delta > 0 ? 0 : last)
					: action.kind === "move" ? (index + action.delta + list.length) % list.length
					: Math.max(0, Math.min(last, index + action.delta * (action.kind === "page" ? PLUGIN_SELECTOR_ROWS : PLUGIN_SELECTOR_ROWS / 2)));
				pick(list[at]!.item.id, false);
			}
		}
		return true;
	};
	const message = () => {
		const source = props.catalogue();
		if (!source) return t("overlays.plugin_selector.loading");
		if (source instanceof Error) return "Error: " + source.message;
		if (invalid()) return invalid();
		if (visible().length) return undefined;
		if (rows().length) return "No matches. Press Esc to clear the search.";
		if (uninstall) return t("overlays.plugin_selector.none_installed");
		return source.marketplaceCount ? t("overlays.plugin_selector.marketplaces_empty") : "Unavailable: " + t("overlays.plugin_selector.add_marketplace");
	};
	return (
		<col>
			<picker key="picker" title={t("settings.selector.plugins")} icon="plus" noun="plugins" size="md" layout="rows" preview="none"
				query={() => search().focused || search().text ? search().text : null} cursor={() => search().cursor}
				selected={() => selected()?.item.id ?? null} confirm={null} items={() => visible().map(row => row.item)}
				state={() => !props.catalogue() ? "loading" : props.catalogue() instanceof Error ? "error" : undefined}
				empty={message} message={message} columns={[{ id: "marketplace", format: "dim" }]}
				actions={() => selected() && !search().focused && !invalid() ? [pickerAction(actionId(), uninstall ? t("overlays.plugin_selector.uninstall") : t("overlays.plugin_selector.install"), confirmKbd(), { primary: true, danger: uninstall }), closeAction()] : [closeAction()]}
				term={() => ({ look: "plugins", labels: Object.fromEntries(visible().map(row => [row.item.id, { label: row.label, detail: row.entry.plugin.description }])) })}
				onKey={onKey} onSelect={id => pick(id, false)} onActivate={id => pick(id, true)}
				onAction={act => {
					if (act === actionId()) confirm();
					else if (act === "close" || act === "cancel") { if (field.back()) publish(); else props.callbacks.onCancel(); }
				}}
			/>
		</col>
	);
}
