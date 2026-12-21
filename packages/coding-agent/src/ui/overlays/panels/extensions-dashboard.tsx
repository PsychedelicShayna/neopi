/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The extension control center as a `picker` sheet: provider scopes, the
 * inventory as rows grouped by kind (a kind column once filtered or scoped
 * to a provider), the inspector as the side preview, and Toggle / Expand /
 * Close actions. The terminal draws it as a box (role look
 * `omp.extensions`); the list and the inspector also draw alone.
 */
import * as os from "node:os";
import { computed, nativeRendering, nativeSupports, type JSXNode, type UiNode } from "@oh-my-pi/pi-tui";
import type { TspPickerAction, TspPickerScope, TspSpan, TspText } from "@oh-my-pi/pi-wire";
import {
	sanitizeDisplayField,
	sanitizeDisplayLine,
	sanitizeDisplayLineField,
	sanitizeDisplayText,
} from "../../../extensibility/inventory/display-text";
import type { MCPConnectionHealth, MCPRuntimeCatalogItem } from "../../../extensibility/inventory/mcp-runtime";
import { snapshotMcpRuntime } from "../../../extensibility/inventory/mcp-runtime";
import { type Extension, isShadowedExtension } from "../../../extensibility/inventory/types";
import { shortenPath } from "../../../utils/render-utils";
import "../../styles/panels/extensions";
import { stableKey } from "../pickers/format";
import type { ExtensionInspectorModel } from "./extension-inspector-model";
import { type ExtensionListModel, rowId } from "./extension-list-model";
import type { ExtensionDashboardModel, InspectorScrollRequest } from "./extensions-dashboard-model";
import {
	CATALOG_ITEMS,
	catalogWindow,
	commandData,
	contentData,
	DESCRIPTION_LINES,
	enablementLabel,
	hookData,
	INLINE_ARGS,
	isDiscoveredMcpServer,
	LIST_ITEMS,
	liveToolsFor,
	mcpHealthLabel,
	PREVIEW_LINES,
	ruleData,
	skillData,
	snapshotTools,
	type ToolParam,
	toolData,
	toolParams,
} from "./extensions-data";
import { ActionButton } from "./common";
import { pickerAction } from "../pickers/select-sheet";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { menuHelpLines } from "../../keys/menu-hints";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";

const MCP_HEALTH_STYLE: Record<MCPConnectionHealth, string> = {
	connected: "success",
	connecting: "muted",
	disconnected: "dim",
	inactive: "warning",
};
const MCP_HEALTH_GLYPH: Record<MCPConnectionHealth, string> = {
	connected: "status.enabled",
	connecting: "status.running",
	disconnected: "status.shadowed",
	inactive: "status.disabled",
};

type Pair = readonly [string, TspText | undefined];

/** A `kv` of label/value pairs with muted labels (empty values skipped); nothing when none is left. */
function Facts(props: { readonly pairs: readonly Pair[]; readonly nodeKey?: string }): JSXNode {
	const items = props.pairs
		.filter((pair): pair is readonly [string, TspText] => pair[1] !== undefined)
		.map(([label, value]) => ({ k: [{ s: "muted", t: label }], v: value }));
	return items.length > 0 ? <kv key={props.nodeKey} items={items} /> : undefined;
}

function hasFacts(pairs: readonly Pair[]): boolean {
	return pairs.some(pair => pair[1] !== undefined);
}

function Section(props: { readonly head: string; readonly children?: JSXNode }): JSXNode {
	return (
		<section key={stableKey(`section:${props.head}`)} head={[{ s: "muted", t: props.head }]}>
			{props.children}
		</section>
	);
}

/** The inspector's preview nodes: identity, facts, prose, kind sections, contents, config. */
export function inspectorPreview(
	inspector: ExtensionInspectorModel,
	expandGlyph: string,
	glyph: (key: string) => string,
	scroll?: InspectorScrollRequest,
	tools = snapshotTools(inspector.toolSource),
): JSXNode[] {
	const ext = inspector.extension;
	if (!ext)
		return [<text wrap="word" scroll={scroll} spans={[{ s: "muted", t: t("overlays.inspector_panel.select_extension_details") }]} />];
	const expanded = inspector.expanded;
	const more = (hidden: number, noun: string) => (
		<text spans={[{ s: "dim", t: t("overlays.inspector_panel.more_items_expand", { hidden: String(hidden), noun, expandKeyHint: expandGlyph }) }]} />
	);
	const shortText = (value: string | undefined, key: string) => {
		const cleaned = sanitizeDisplayField(value);
		return cleaned ? (
			<text
				key={key}
				text={sanitizeDisplayText(cleaned)}
				wrap="word"
				lines={expanded ? undefined : DESCRIPTION_LINES}
			/>
		) : undefined;
	};
	const paramsNode = (list: ToolParam[]) =>
		list.length === 0 ? (
			<text spans={[{ s: "dim", t: t("overlays.inspector_panel.no_arguments") }]} />
		) : (
			<kv
				items={list.map(param => ({
					k: [{ s: "accent mono", t: param.name }],
					v: [
						{ s: "muted", t: param.type },
						{ s: param.required ? "warning" : "dim", t: `  ${param.flag}` },
						...(param.description ? [{ t: `  ${sanitizeDisplayLine(param.description)}` }] : []),
					],
				}))}
			/>
		);
	const catalogEntry = (
		name: string,
		title: string | undefined,
		description: string | undefined,
		parameters: unknown,
	) => {
		const list = toolParams(parameters);
		const spans: TspSpan[] = [{ s: "accent mono", t: sanitizeDisplayLine(name) }];
		if (title && title !== name) spans.push({ s: "muted", t: `  ${sanitizeDisplayLine(title)}` });
		return (
			<col gap="xs">
				<text spans={spans} />
				{description && <text text={sanitizeDisplayText(description)} wrap="word" />}
				{expanded || list.length <= INLINE_ARGS ? (
					paramsNode(list)
				) : (
					<text spans={[{ s: "dim", t: t("overlays.inspector_panel.args_expand", { length: String(list.length), expandKeyHint: expandGlyph }) }]} />
				)}
			</col>
		);
	};
	const nameList = (head: string, entries: MCPRuntimeCatalogItem[]) => {
		const { shown, hidden } = catalogWindow(entries, expanded ? entries.length : CATALOG_ITEMS);
		return (
			<Section head={head}>
				{shown.map(entry => (
					<text spans={[{ s: "accent mono", t: entry.name }]} />
				))}
				{hidden > 0 && more(hidden, "")}
			</Section>
		);
	};
	const list = (items: string[] | undefined): TspSpan[] | undefined => {
		if (!items?.length) return undefined;
		const shown = items.slice(0, expanded ? items.length : LIST_ITEMS).map(item => sanitizeDisplayText(item));
		const spans: TspSpan[] = [{ s: "accent", t: shown.join("\n") }];
		if (items.length > shown.length)
			spans.push({ s: "dim", t: t("overlays.inspector_panel.more_expand_newline", { hidden: String(items.length - shown.length), expandKeyHint: expandGlyph }) });
		return spans;
	};

	// The kind's view: runtime facts, description, guidance, sections, contents, config.
	let title: string | undefined;
	let description: string | undefined = ext.description;
	let guidance: string | undefined;
	let runtime: Pair[] = [];
	let health = false;
	let sections: JSXNode[] = [];
	let preview: { heading: string; text: string } | undefined;
	let config: Pair[] = [];
	switch (ext.kind) {
		case "mcp": {
			description = undefined;
			if (isShadowedExtension(ext)) {
				const command =
					isDiscoveredMcpServer(ext.raw) && ext.raw.command
						? shortenPath(sanitizeDisplayText(ext.raw.command), os.homedir())
						: undefined;
				config = [[t("overlays.inspector_panel.command"), command ? [{ s: "mono", t: command }] : undefined]];
				break;
			}
			const snap = isDiscoveredMcpServer(ext.raw)
				? snapshotMcpRuntime(ext.raw, inspector.mcpSource, { enabled: ext.state !== "disabled" })
				: undefined;
			const state: MCPConnectionHealth = snap?.health ?? "disconnected";
			runtime = [
				[
					t("overlays.inspector_panel.health"),
					[
						{ s: MCP_HEALTH_STYLE[state], t: `${glyph(MCP_HEALTH_GLYPH[state])} ${mcpHealthLabel(state)}` },
						{ s: "muted", t: `  ${snap?.transport ?? "stdio"}` },
					],
				],
			];
			if (snap?.implementationName) {
				runtime.push([
					t("overlays.inspector_panel.server"),
					[
						{
							s: "dim",
							t: `${snap.implementationName}${snap.implementationVersion ? ` ${snap.implementationVersion}` : ""}`,
						},
					],
				]);
				if (snap.websiteUrl) runtime.push([t("overlays.inspector_panel.website"), [{ s: "dim", t: snap.websiteUrl, href: snap.websiteUrl }]]);
			}
			health = true;
			title = snap?.title;
			description = snap?.description;
			guidance = snap?.instructions;
			if (snap && snap.tools.length > 0) {
				const { shown, hidden } = catalogWindow(snap.tools, expanded ? snap.tools.length : CATALOG_ITEMS);
				sections.push(
					<Section head={t("settings.tab.tools.label")}>
						{shown.map(tool => catalogEntry(tool.name, tool.title, tool.description, tool.parameters))}
						{hidden > 0 && more(hidden, "tools")}
					</Section>,
				);
			}
			if (snap && snap.resources.length > 0) sections.push(nameList(t("overlays.inspector_panel.resources"), snap.resources));
			if (snap && snap.prompts.length > 0) sections.push(nameList(t("overlays.inspector_panel.prompts"), snap.prompts));
			config = [
				[t("overlays.inspector_panel.command"), snap?.command ? [{ s: "mono", t: shortenPath(snap.command, os.homedir()) }] : undefined],
				["URL", snap?.url ? [{ s: "mono", t: snap.url, href: snap.url }] : undefined],
				[t("tools.common.args"), snap?.args?.length ? [{ s: "mono dim", t: snap.args.join(" ") }] : undefined],
				[t("overlays.inspector_panel.env_vars"), snap && snap.envCount > 0 ? [{ s: "dim", t: t("overlays.inspector_panel.defined_count", { envCount: String(snap.envCount) }) }] : undefined],
			];
			break;
		}
		case "tool": {
			const lives = liveToolsFor(ext, tools);
			const data = toolData(ext, lives, inspector.source);
			description = data.description;
			if (data.factory.length > 1) {
				sections = [
					<Section head={t("settings.tab.tools.label")}>
						{data.factory.map(tool => catalogEntry(tool.name, tool.label, tool.description, tool.parameters))}
					</Section>,
				];
			} else if (lives.length > 0 || data.params.length > 0) {
				title = data.label;
				sections = [<Section head={t("overlays.inspector_panel.arguments")}>{paramsNode(data.params)}</Section>];
			}
			break;
		}
		case "rule": {
			const data = ruleData(ext, inspector.source);
			description = data.description;
			const applies: Pair[] = [
				["always", data.alwaysApply ? [{ s: "accent", t: t("overlays.inspector_panel.always") }] : undefined],
				["globs", data.globs?.join(", ")],
				["condition", list(data.condition)],
				["ast", list(data.astCondition)],
				["scope", list(data.scope)],
				[t("tools.count.agent.many"), list(data.agents)],
				["interrupt", data.interruptMode ? [{ s: "dim", t: data.interruptMode }] : undefined],
			];
			sections = [
				<Section head={t("overlays.inspector_panel.applies")}>
					{hasFacts(applies) ? (
						<Facts pairs={applies} />
					) : (
						<text spans={[{ s: "dim", t: t("overlays.inspector_panel.no_apply_conditions") }]} />
					)}
				</Section>,
			];
			preview = { heading: t("overlays.inspector_panel.rule"), text: data.content };
			break;
		}
		case "skill": {
			const data = skillData(ext);
			description = data.description;
			if (data.hidden)
				runtime = [
					[t("overlays.inspector_panel.visibility"), [{ s: "warning", t: "hidden" }, { t: t("overlays.inspector_panel.omitted_skill_list") }]],
				];
			const surface: Pair[] = [
				["apply", data.alwaysApply ? [{ s: "accent", t: t("overlays.inspector_panel.always_apply") }] : undefined],
				["globs", data.globs?.join(", ")],
			];
			if (hasFacts(surface)) sections = [<Facts nodeKey="surface" pairs={surface} />];
			preview = { heading: t("overlays.inspector_panel.instruction"), text: data.content };
			break;
		}
		case "slash-command": {
			const data = commandData(ext);
			description = data.description;
			const hint: Pair[] = [
				["hint", data.argumentHint ? [{ s: "dim", t: sanitizeDisplayText(data.argumentHint) }] : undefined],
			];
			sections = [
				<Section head={t("overlays.inspector_panel.invocation")}>
					<text spans={[{ s: "accent mono", t: `/${sanitizeDisplayText(ext.name)}` }]} />
					{hasFacts(hint) && <Facts pairs={hint} />}
					{data.usesArguments && <text spans={[{ s: "dim", t: t("overlays.inspector_panel.accepts_arguments") }]} />}
				</Section>,
			];
			preview = { heading: t("overlays.inspector_panel.template"), text: data.body };
			break;
		}
		case "hook": {
			const data = hookData(ext);
			const facts: Pair[] = [
				["when", data.hookType],
				["tool", data.tool],
			];
			sections = [<Section head={t("overlays.inspector_panel.hook")}>{hasFacts(facts) && <Facts pairs={facts} />}</Section>];
			break;
		}
		case "prompt":
		case "context-file":
			preview = { heading: ext.kind === "prompt" ? t("settings.option.loop.mode.prompt.label") : t("overlays.inspector_panel.preview"), text: contentData(ext).content };
			break;
		case "instruction": {
			const data = contentData(ext);
			if (data.applyTo)
				sections = [
					<Section head={t("overlays.inspector_panel.applies")}>
						<Facts pairs={[["files", data.applyTo]]} />
					</Section>,
				];
			preview = { heading: t("overlays.inspector_panel.instruction"), text: data.content };
			break;
		}
		default:
			if (ext.trigger)
				sections = [
					<Section head={t("overlays.inspector_panel.trigger")}>
						<text spans={[{ s: "accent mono", t: sanitizeDisplayText(ext.trigger) }]} />
					</Section>,
				];
	}

	const name = sanitizeDisplayLine(ext.displayName);
	const subtitle = sanitizeDisplayLineField(title);
	const level = ext.source.level === "user" ? t("overlays.inspector_panel.source_user") : ext.source.level === "project" ? t("overlays.inspector_panel.source_project") : t("overlays.inspector_panel.source_native");
	const filePath = sanitizeDisplayText(ext.path);
	const facts: Pair[] = [
		...runtime,
		[t("overlays.inspector_panel.status"), health && ext.state === "active" ? undefined : status(ext, glyph)],
		[t("overlays.inspector_panel.origin"), t("overlays.inspector_panel.origin_provider", { providerName: sanitizeDisplayLine(ext.source.providerName), levelLabel: level })],
		[
			t("overlays.inspector_panel.path"),
			[
				{
					s: "path dim",
					t: sanitizeDisplayText(shortenPath(ext.path, os.homedir())),
					...(filePath.startsWith("/") ? { href: `file://${filePath}` } : {}),
				},
			],
		],
	];
	const out: JSXNode[] = [
		<text key="title" text={name} role="omp.picker.title" scroll={scroll} />,
		subtitle && subtitle !== name && <text key="subtitle" spans={[{ s: "muted", t: subtitle }]} />,
		<Facts nodeKey="facts" pairs={facts} />,
		shortText(description, "description"),
		shortText(guidance, "guidance"),
		...sections,
	];
	if (preview) {
		if (!preview.text)
			out.push(<Section head={preview.heading}>{<text spans={[{ s: "dim", t: "(empty)" }]} />}</Section>);
		else {
			const lines = sanitizeDisplayText(preview.text).split("\n");
			const cut = !expanded && lines.length > PREVIEW_LINES;
			const shown = cut ? lines.slice(0, PREVIEW_LINES - 1) : lines;
			out.push(
				<Section head={preview.heading}>
					<code text={shown.join("\n")} lang="md" wrap />
					{cut && more(lines.length - shown.length, "lines")}
				</Section>,
			);
		}
	}
	out.push(<Facts nodeKey="config" pairs={config} />);
	return out.filter(Boolean);
}

function status(ext: Extension, glyph: (key: string) => string): TspSpan[] {
	switch (ext.state) {
		case "active":
			return [{ s: "success", t: `${glyph("status.enabled")} ${enablementLabel(ext.state)}` }];
		case "disabled":
			return [{ s: "dim", t: `${glyph("status.disabled")} ${enablementLabel(ext.state, ext.disabledReason)}` }];
		case "shadowed":
			return [
				{
					s: "warning",
					t: `${glyph("status.shadowed")} ${enablementLabel(ext.state, ext.disabledReason, ext.shadowedBy)}`,
				},
			];
	}
}

/** Up to two initials of a provider label, for its scope mark. */
function initials(label: string): string {
	return label
		.split(/[\s()_-]+/)
		.filter(word => word.length > 0)
		.slice(0, 2)
		.map(word => word[0]?.toUpperCase() ?? "")
		.join("");
}

export function ExtensionDashboard(props: { readonly model: ExtensionDashboardModel }): JSXNode {
	const model = props.model;
	const rev = model.rev;
	const view = computed(() => (rev(), model.list.rev(), model.inspector.rev(), model.list.pickerView(model.tools())));
	const preview = () => {
		rev();
		if (model.help) return menuHelpLines(undefined, t("overlays.extension_dashboard.navigation_help")).map(line => <text text={line} />);
		model.inspector.rev();
		return inspectorPreview(model.inspector, model.expandGlyph, key => model.terminal.theme().symbols.symbol(key), model.nativeScroll, model.tools());
	};
	if (nativeRendering() && !nativeSupports("picker")) {
		return <col grow={1} gap="md" onKey={key => {
			if (key.kind === "release") return false;
			model.key(key);
			return true;
		}} onAction={act => {
			if (act.startsWith("scope:")) model.event("action", act.slice(6), "scope");
			else model.event("action", undefined, act);
		}}>
			<text text={() => {
				rev();
				const total = String(model.tabFiltered.length);
				const count = model.searchQuery ? t("overlays.extension_dashboard.filtered_count", { shown: String(model.searchFiltered.length), total })
					: t("overlays.extension_dashboard.extension_count", { total });
				return t("overlays.extension_dashboard.dashboard_title") + " · " + count;
			}} />
			<row gap="sm">{() => {
				rev();
				return model.tabViews().map((tab, i) => <ActionButton id={"scope:" + tab.id} label={tab.label}
					tone={i === model.activeTab ? "accent" : undefined} disabled={tab.muted ? tab.label : undefined} />);
			}}</row>
			<text key="search" text={() => {
				rev();
				const query = model.list.field.value;
				const error = compileMenuRegex(query)?.error;
				const hint = error ? t("overlays.extension_dashboard.search_invalid_regex", {error})
					: t(model.list.editingSearch ? "tui.components.search.prefix" : "overlays.extension_dashboard.search_hint");
				return hint + query;
			}} />
			<row gap="md" grow={1}>
				<list key="extensions" grow={1} virtual empty={t("overlays.extension_list.no_extensions")} selected={() => {
					model.list.rev();
					const row = model.list.selectedRow();
					return row ? rowId(row) : null;
				}} onSelect={id => model.event("select", id)} onActivate={id => model.event("activate", id)}>
					{() => {
						const { items, order } = view();
						let index = 0;
						return order.map(entry => {
							if (typeof entry !== "string") return <item key={entry.group} label={entry.label} value={String(entry.count)} />;
							const item = items[index++]!;
							const status = item.dot === "success" ? "enabled" : item.dot === "warning" ? "shadowed" : item.dot === "pending" ? "running" : "disabled";
							const label: TspSpan[] = [{ s: item.dot ?? "dim", t: model.terminal.theme().symbols.symbol("status." + status) + " " }];
							if (typeof item.label === "string") label.push({ s: item.tone === "muted" ? "dim" : "strong", t: item.label });
							else label.push(...item.label);
							for (const badge of item.badges ?? []) label.push({ s: badge.tone ?? "muted", t: "  " + badge.text });
							return <item key={item.id} disabled={item.disabled ? true : undefined} label={label} detail={item.detail} />;
						});
					}}
				</list>
				<col key="inspector" grow={1} basis={0}>{preview}</col>
			</row>
			<row gap="sm">{() => {
				rev();
				const selected = model.list.selectedSwitch();
				return [
					<ActionButton id="toggle" label={t(!selected ? "overlays.extension_dashboard.toggle_button" : selected.on ? "overlays.extension_dashboard.disable_button" : "overlays.extension_dashboard.enable_button")}
						keys={model.pane === "list" && !model.list.editingSearch ? ["space"] : undefined}
						disabled={selected ? selected.blocked : t("overlays.extension_dashboard.select_extension_tooltip")} />,
					<ActionButton id="expand" label={t(model.inspector.expanded ? "overlays.extension_dashboard.collapse_button" : "overlays.btw_controller.expand")} keys={model.expandKey.split("+")} />,
					model.list.field.value ? <ActionButton id="clear" label={t("tui.picker.clear_search")} /> : null,
					<spacer grow={1} />,
					<ActionButton id="close" label={t(model.list.editingSearch ? "tui.picker.back_to_list" : "tui.picker.close")} keys={["escape"]} />,
				];
			}}</row>
		</col>;
	}
	const root = (
		<picker
			term={() => ({ role: "omp.extensions", dashboard: model, rev: rev() })}
			title={() => t("overlays.extension_dashboard.dashboard_title")}
			icon="extension"
			noun="extensions"
			size="lg"
			layout="rows"
			preview="side"
			query={() => (rev(), model.list.rev(), model.list.search.text)}
			cursor={() => (rev(), model.list.rev(), model.list.search.cursor)}
			placeholder={() => t("overlays.extension_dashboard.search_placeholder")}
			subtitle={() => {
				rev();
				const error = compileMenuRegex(model.list.field.value)?.error;
				return error ? t("overlays.extension_dashboard.invalid_regex", { error }) : model.footerText();
			}}
			scopes={() => {
				rev();
				return model.tabs.map((tab): TspPickerScope => {
					if (tab.id === "all") return { id: tab.id, label: t("overlays.extension_dashboard.all_tab"), icon: "extension", count: tab.count };
					const emptyEnabled = tab.count === 0 && tab.enabled;
					return {
						id: tab.id,
						label: tab.label,
						mark: { text: initials(tab.label), seed: tab.id },
						count: tab.count,
						group: t("settings.tab.providers.label"),
						dot: !tab.enabled ? "muted" : emptyEnabled ? "warning" : "success",
						disabled: emptyEnabled ? t("overlays.extension_dashboard.no_extensions") : undefined,
					};
				});
			}}
			scope={() => (rev(), model.tabs[model.activeTab]?.id ?? "all")}
			columns={() => (view().grouped ? undefined : [{ id: "kind", format: "dim", priority: 1 }])}
			items={() => view().items}
			order={() => view().order}
			hits={() => view().hits}
			selected={() => view().selected}
			total={() => (rev(), model.tabFiltered.length)}
			empty={() => t("overlays.extension_dashboard.provider_empty")}
			actions={() => {
				rev();
				model.list.rev();
				model.inspector.rev();
				const selected = model.list.selectedSwitch();
				const expanded = model.inspector.expanded;
				return [
					{
						id: "toggle",
						label: t("overlays.extension_dashboard.toggle_action"),
						keys: model.pane === "list" && !model.list.editingSearch ? ["space"] : undefined,
						primary: true,
						on: selected?.on,
						disabled: selected ? selected.blocked : t("overlays.extension_dashboard.select_extension"),
					},
					{
						id: "expand",
						label: expanded ? t("overlays.extension_dashboard.collapse_action") : t("overlays.btw_controller.expand"),
						keys: model.expandKey.split("+"),
						on: expanded,
					},
					pickerAction("close", t(model.list.editingSearch ? "tui.picker.back_to_list" : "tui.picker.close"), "escape", { end: true }),
				] satisfies TspPickerAction[];
			}}
			focus={() => (rev(), model.help || model.pane === "inspector" ? "preview" : "list")}
			onKey={key => {
				if (key.kind === "release") return false;
				model.key(key);
				return true;
			}}
			onEvent={event => {
				if (event.type === "select" || event.type === "activate") model.event(event.type, event.item);
				else if (event.type === "action") model.event("action", event.value, event.act);
			}}
		>
			{preview}
		</picker>
	) as UiNode;
	return root;
}

/** The inventory list drawn alone (its terminal face). */
export function ExtensionListView(props: { readonly list: ExtensionListModel }): JSXNode {
	return (
		<col
			term={() => ({ role: "omp.extensions.list", list: props.list, rev: props.list.rev() })}
			onKey={key => {
				if (key.kind === "release") return false;
				props.list.key(key.id, key.text);
				return true;
			}}
		/>
	);
}

/** The inspector drawn alone (its terminal face). */
export function ExtensionInspectorView(props: { readonly inspector: ExtensionInspectorModel }): JSXNode {
	return (
		<col
			term={() => ({ role: "omp.extensions.inspector", inspector: props.inspector, rev: props.inspector.rev() })}
		/>
	);
}
