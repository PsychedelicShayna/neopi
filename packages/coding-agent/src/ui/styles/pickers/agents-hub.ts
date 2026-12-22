/**
 * The agents hub in the terminal: the fullscreen hub frame (`hub-frame.ts`)
 * with horizontal scope tabs, a status row over the body (the agent list with
 * the selected agent’s summary pinned under it or the model browser) and the footer (key hints, a chip strip or the pattern
 * input). Drawn the same whether the hub is natively a picker (look
 * `omp.agents`) or a card (role `omp.hub.agents`).
 *
 * Row hits name list rows (`row:<id>`), sidebar entries (`scope:<id>`) and
 * footer chips (`chip:<index>`); the hub's widget turns pointer input into
 * the events the hub handles natively.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { definePickerLook, PICKER_HOVER, type PickerTerm } from "@oh-my-pi/pi-tui/term/painters/picker";
import { defineRoleWidget, nodeState, type Widget } from "@oh-my-pi/pi-tui/term/widgets";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { ModelBrowserState } from "../../overlays/pickers/model-browser-state";
import { keyGlyph } from "../panels/common";
import { hubChipRow, hubChipWindowStart } from "./hub-frame";
import { modelBrowserRows } from "./model-browser";
import { padTo } from "@oh-my-pi/pi-tui/text/width";

export interface AgentsSidebarEntry {
	readonly id: string;
	readonly label: string;
}

/** One list row: an agent, or the trailing New agent row (`id` "new" alone). */
export interface AgentsListRow {
	readonly id: string;
	readonly name?: string;
	readonly disabled?: boolean;
	/** Lowercase source tag. */
	readonly source?: string;
	readonly override?: string;
	readonly prewalk?: string;
	readonly advisor?: string;
}

/** What the body shows. */
export type AgentsHubBody =
	| {
			readonly kind: "list";
			readonly search: { readonly text: string; readonly cursor: number };
			readonly rows: readonly AgentsListRow[];
			readonly selected: number;
			readonly scroll: number;
			/** The list holds the keyboard (its cursor shows). */
			readonly focused: boolean;
			readonly fields?: readonly { id: string; label: string; detail?: string; disabled?: string }[];
			readonly selectedField?: string;
			readonly invitation?: string;
			/** The selected agent's summary. */
			readonly detail?: {
				readonly description: string;
				/** Effective model patterns, comma-joined ("" for the session model). */
				readonly patterns: string;
				readonly resolved?: string;
				readonly prewalk?: string;
				readonly advisor?: string;
				readonly path?: string;
			};
	  }
	| { readonly kind: "browser"; readonly browser: ModelBrowserState };

/** What the footer shows. */
export type AgentsHubFooter =
	| { readonly kind: "hints"; readonly hints: readonly { readonly keys: readonly string[]; readonly label: string }[] }
	| {
			readonly kind: "chips";
			readonly prefix: readonly TspSpan[];
			readonly chips: readonly (readonly TspSpan[])[];
			readonly index: number;
	  }
	| { readonly kind: "pattern"; readonly label: string; readonly text: string; readonly cursor: number };

/** The hub's term facts. */
export type AgentsHubTerm = PickerTerm & {
	readonly look: "omp.agents";
	readonly role: "omp.agents";
	/** Terminal rows (at least 16). */
	readonly height: number;
	readonly sidebar: readonly AgentsSidebarEntry[];
	readonly activeEntryId: string;
	readonly status: readonly TspSpan[];
	readonly body: AgentsHubBody;
	readonly footer: AgentsHubFooter;
	/** A strip, the browser or the create flow covers the list: the pointer only reaches footer chips. */
	readonly inert: boolean;
};

/** Summary rows pinned under the list (rule and three lines). */
const DETAIL_ROWS = 4;
/** Body rows before the list: the search row and a blank. */
const LIST_TOP = 2;

function styled(theme: Theme, spans: readonly TspSpan[]): string {
	let out = "";
	for (const span of spans) out += theme.style(span.s, span.t);
	return out;
}

/** A field's text with its caret cell in reverse video. */
function caretText(text: string, cursor: number): string {
	const at = text.slice(cursor, cursor + 1) || " ";
	return `${text.slice(0, cursor)}\x1b[7m${at}\x1b[27m${text.slice(cursor + 1)}`;
}

function termOf(node: UiNode): AgentsHubTerm | undefined {
	return (node.props() as { term?: AgentsHubTerm }).term;
}

function hovered(node: UiNode) {
	return nodeState<string | null>(node, PICKER_HOVER, () => null);
}

function listRows(
	theme: Theme,
	body: Extract<AgentsHubBody, { kind: "list" }>,
	hover: string | null,
	width: number,
	rows: number,
): string[] {
	const lines: string[] = [];
	const query = body.search.text;
	const searchText = query
		? theme.style("accent", caretText(query, body.search.cursor))
		: theme.style("dim", "/ to filter");
	lines.push(truncate(` ${theme.style("muted", "search:")} ${searchText}`, width), "");
	const visible = Math.max(3, rows - LIST_TOP - DETAIL_ROWS);
	const scroll = Math.max(0, Math.min(body.scroll, Math.max(0, body.rows.length - visible)));
	let nameWidth = 0;
	for (const row of body.rows) if (row.name !== undefined) nameWidth = Math.max(nameWidth, visibleWidth(row.name));
	const cursorGlyph = theme.style("accent", theme.symbols.symbol("nav.cursor"));
	for (let i = scroll; i < Math.min(body.rows.length, scroll + visible); i++) {
		const row = body.rows[i]!;
		const selected = i === body.selected;
		const cursor = selected && body.focused ? cursorGlyph : " ";
		if (row.name === undefined) {
			let line = ` ${cursor} ${theme.style(selected ? "accent" : "dim", "+ New agent…")}`;
			if (row.id === hover) line = theme.bg("selectedBg", line);
			lines.push(truncate(line, width));
			continue;
		}
		const dot = row.disabled
			? theme.style("dim", theme.symbols.symbol("status.disabled"))
			: theme.style("success", theme.symbols.symbol("status.enabled"));
		const name = replaceTabs(row.name).padEnd(nameWidth);
		const label = row.disabled ? theme.style("dim", name) : selected ? theme.style("strong accent", name) : name;
		const badges: string[] = [];
		if (row.override) badges.push(theme.style("warning", row.override));
		if (row.prewalk) badges.push(theme.style("dim", `pre:${row.prewalk}`));
		if (row.advisor) badges.push(theme.style("dim", `adv:${row.advisor}`));
		let line = ` ${cursor} ${dot} ${label}  ${theme.style("dim", row.source ?? "")}`;
		const right = badges.join("  ");
		const rightWidth = visibleWidth(right);
		const lineWidth = visibleWidth(line);
		if (rightWidth > 0 && lineWidth + rightWidth + 2 <= width)
			line = `${line}${" ".repeat(width - lineWidth - rightWidth - 1)}${right}`;
		line = truncate(line, width);
		if (row.id === hover) line = theme.bg("selectedBg", line + " ".repeat(Math.max(0, width - visibleWidth(line))));
		lines.push(line);
	}
	if (body.invitation) {
		const invitation = wrap(body.invitation, Math.max(1, width - 2));
		for (const line of invitation) {
			if (lines.length >= rows - DETAIL_ROWS) break;
			lines.push(theme.style("dim", " " + line));
		}
	}
	while (lines.length < rows - DETAIL_ROWS) lines.push("");
	lines.push(theme.style("border", "─".repeat(Math.max(1, width))));
	const detail = body.detail;
	if (!detail) lines.push(theme.style("dim", " Select an agent to inspect"), "", "");
	else {
		lines.push(truncate(` ${theme.style("dim", replaceTabs(detail.description))}`, width));
		const model = detail.patterns ? replaceTabs(detail.patterns) : theme.style("dim", "(session model)");
		const resolved = detail.resolved ? ` ${theme.style("dim", "→")} ${theme.style("success", detail.resolved)}` : "";
		lines.push(truncate(` ${theme.style("muted", "model:")} ${model}${resolved}`, width));
		const flag = (label: string, value: string | undefined): string =>
			`${theme.style("muted", `${label}:`)} ${value ? theme.style("success", value) : theme.style("dim", "off")}`;
		const flags = [flag("prewalk", detail.prewalk), flag("advisor", detail.advisor)];
		if (detail.path) flags.push(theme.style("dim", detail.path));
		lines.push(truncate(` ${flags.join("   ")}`, width));
	}
	return lines.slice(0, rows);
}

function footerRow(theme: Theme, footer: AgentsHubFooter, width: number): { row: string; chips: Hit[] } {
	if (footer.kind === "hints") {
		const text = footer.hints
			.map(hint => (hint.keys.length > 0 ? `${hint.keys.map(keyGlyph).join("/")} ${hint.label}` : hint.label))
			.join(" · ");
		return { row: truncate(theme.style("dim", text), width), chips: [] };
	}
	if (footer.kind === "pattern") {
		const label = theme.style("accent", footer.label);
		const fieldWidth = Math.max(8, Math.min(40, width - visibleWidth(footer.label) - 4));
		const field = truncate(`> ${caretText(footer.text, footer.cursor)}`, fieldWidth);
		return { row: truncate(`${label} ${field}`, width), chips: [] };
	}
	const chips = hubChipRow(
		theme,
		width,
		`${styled(theme, footer.prefix)} `,
		footer.chips.map(chip => styled(theme, chip)),
		footer.index,
		0,
	);
	return {
		row: chips.row,
		chips: chips.ranges.map(
			range =>
				({
					row: 0,
					col: range.start,
					width: range.end - range.start,
					height: 1,
					item: `chip:${range.index}`,
				}) as Hit,
		),
	};
}

function paintAgentsHub(node: UiNode, cx: PaintContext): Block {
	const term = termOf(node);
	const width = cx.width;
	if (!term || width < 8) return { rows: [] };
	const theme = cx.theme;
	const contentRows = Math.max(10, term.height - 4);
	const bodyWidth = width - 4;
	const active = Math.max(
		0,
		term.sidebar.findIndex(entry => entry.id === term.activeEntryId),
	);
	const labels = term.sidebar.map(entry => entry.label);
	const start = hubChipWindowStart(
		labels.map(label => visibleWidth(label) + 2),
		active,
		bodyWidth,
	);
	const tabs = hubChipRow(theme, bodyWidth, "", labels, active, start);
	const status = term.status.map((span, index) => (index === 0 ? { ...span, t: ` ${span.t}` } : span));
	const body = [tabs.row, truncate(styled(theme, status), bodyWidth)];
	const bodyRows = contentRows - 2;
	const hover = hovered(node)();
	const hits: Hit[] = [];
	const bodyCol = 2;
	const view = term.body;
	if (view.kind === "list") {
		const fields = view.fields;
		const split = fields && fields.length > 0 && bodyWidth >= 60;
		const showFields = fields && fields.length > 0 && (split || !view.focused);
		const widest = view.rows.reduce((max, row) => Math.max(max, visibleWidth(row.name ?? "")), 0);
		const left = split
			? Math.min(bodyWidth - 36, Math.max(Math.floor(bodyWidth * 0.4), widest + 8))
			: showFields
				? 0
				: bodyWidth;
		const roster = left ? listRows(theme, view, hover, left, bodyRows) : [];
		if (!showFields) body.push(...roster);
		else {
			const offset = left ? left + 3 : 0;
			const right = bodyWidth - offset;
			const selected = fields.findIndex(field => field.id === view.selectedField);
			const first = Math.max(0, selected - bodyRows + 2);
			const name = view.rows[view.selected]?.name;
			const labelWidth = Math.min(18, Math.floor(right * 0.46));
			for (let y = 0; y < bodyRows; y++) {
				const field = y > 0 ? fields[first + y - 1] : undefined;
				let line = y === 0 ? theme.style("strong", name ? "Edit " + name : "New agent") : "";
				if (field) {
					const label = padTo(truncate(field.label, labelWidth), labelWidth);
					line =
						theme.style(field.id === view.selectedField ? "accent strong" : "muted", label) +
						" " +
						(field.detail ?? "");
					hits.push({
						row: 3 + y,
						col: bodyCol + offset,
						width: right,
						height: 1,
						node,
						item: "field:" + field.id,
					});
				}
				const prefix = left ? padTo(truncate(roster[y] ?? "", left), left) + theme.style("border", " │ ") : "";
				body.push(prefix + truncate(line, right));
			}
		}
		const visible = Math.max(3, bodyRows - LIST_TOP - DETAIL_ROWS);
		const scrollTop = Math.max(0, Math.min(view.scroll, Math.max(0, view.rows.length - visible)));
		for (let i = scrollTop; left && i < Math.min(view.rows.length, scrollTop + visible); i++)
			hits.push({
				row: 3 + LIST_TOP + i - scrollTop,
				col: bodyCol,
				width: left,
				height: 1,
				node,
				item: `row:${view.rows[i]!.id}`,
			});
	} else if (view.kind === "browser") {
		body.push(
			...modelBrowserRows(
				theme,
				view.browser.view(key => theme.symbols.symbol(key)),
				bodyWidth,
			),
		);
	}
	while (body.length < contentRows) body.push("");
	for (const range of tabs.ranges) {
		const end = Math.min(range.end, width - 2);
		if (end > range.start)
			hits.push({
				row: 1,
				col: range.start,
				width: end - range.start,
				height: 1,
				node,
				item: "scope:" + term.sidebar[range.index]!.id,
			});
	}
	const footer = footerRow(theme, term.footer, width - 4);
	for (const chip of footer.chips) hits.push({ ...chip, row: contentRows + 2, node });
	const box = theme.symbols.box;
	const border = (s: string) => theme.style("border", s);
	const side = border(box.vertical);
	const framed = (line: string) => side + " " + padTo(truncate(line, bodyWidth), bodyWidth) + " " + side;
	const title = truncate(" Agents ", width - 2);
	const rule = box.horizontal.repeat(width - 2);
	const rows = [
		border(box.topLeft + title + box.horizontal.repeat(width - 2 - visibleWidth(title)) + box.topRight),
		...body.slice(0, contentRows).map(framed),
		border(box.teeRight + rule + box.teeLeft),
		framed(footer.row),
		border(box.bottomLeft + rule + box.bottomRight),
	];
	return { rows, hits: [{ row: 0, col: 0, width, height: rows.length, node }, ...hits] };
}

/**
 * The pointer: motion hovers a list row, the wheel over the list moves the
 * selection, a click on a row selects it (on the selected one, opens it), a
 * click on a scope switches to it, a click on a footer chip runs it. While
 * a strip, the browser or the create flow covers the list only chips act.
 */
const widget: Widget = {
	mouse(node, mouse, _at, cx, hit) {
		const term = termOf(node);
		if (!term) return false;
		const item = hit.item ?? "";
		if (mouse.action === "press" && mouse.button === "left" && item.startsWith("chip:")) {
			cx.emit({ type: "activate", key: "footer/strip", item: item.slice(5) });
			return true;
		}
		if (term.inert) return true;
		const list = term.body.kind === "list" ? term.body : undefined;
		if (mouse.action === "move") {
			hovered(node).set(item.startsWith("row:") ? item.slice(4) : null);
			return true;
		}
		if (mouse.action !== "press") return true;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			// The wheel over the body moves the selection; the sidebar shows every scope.
			if (!list || item.startsWith("scope:")) return true;
			const next =
				list.rows[
					Math.max(0, Math.min(list.rows.length - 1, list.selected + (mouse.button === "wheel-up" ? -1 : 1)))
				];
			if (next) cx.emit({ type: "select", key: "split/body/agents", item: next.id });
			return true;
		}
		if (mouse.button !== "left") return true;
		if (item.startsWith("field:"))
			cx.emit({ type: "action", key: "split/fields", act: "edit", value: item.slice(6), mods: [] });
		else if (item.startsWith("scope:")) cx.emit({ type: "select", key: "split/scopes", item: item.slice(6) });
		else if (item.startsWith("row:") && list) {
			const id = item.slice(4);
			const selected = list.rows[list.selected]?.id === id;
			cx.emit({ type: selected ? "activate" : "select", key: "split/body/agents", item: id });
		}
		return true;
	},
};

definePickerLook("omp.agents", paintAgentsHub);
defineRolePainter("card", "omp.hub.agents", paintAgentsHub);
defineRoleWidget("picker", "omp.agents", widget);
defineRoleWidget("card", "omp.hub.agents", widget);
