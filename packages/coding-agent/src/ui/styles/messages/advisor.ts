/**
 * Advisor notes (`card` role `omp.advisor`) in a rounded outline.
 * The worst severity sets the outline, icon and title colour.
 * - Each note on a rail tinted by its severity (`error` blocker, `warning`
 *   concern, `muted` otherwise): `⟦severity⟧`, `T-n` and `[advisor]` lead its
 *   first row; paragraphs use the full remaining width.
 * - Collapsed: the first three notes and a dim `… +N more notes` row, cut
 *   to `collapsedLines` rows when that is set (`display.advisorCollapsedLines`).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { AdvisorNote } from "../../../session/transcript/messages";
import { COLLAPSED_ADVISOR_NOTES, noteSource } from "../../transcript/messages/advisor-message";
import { termOf } from "./fill";

function severityColor(severity: AdvisorNote["severity"]): string {
	return severity === "blocker" ? "error" : severity === "concern" ? "warning" : "muted";
}

/** `text` wrapped at `first` cells for its first row and `rest` after. */
function wrapVarying(text: string, first: number, rest: number): string[] {
	const head = wrap(text, first);
	if (head.length <= 1) return head;
	const line = head[0]!;
	const at = text.indexOf(line);
	if (at === -1) return wrap(text, rest);
	return [line, ...wrap(text.slice(at + line.length).trimStart(), rest)];
}

function noteRows(theme: Theme, note: AdvisorNote, width: number): string[] {
	const symbols = theme.symbols;
	const color = severityColor(note.severity);
	const badge = note.severity
		? `${theme.fg(color, `${symbols.symbol("format.bracketLeft")}${note.severity}${symbols.symbol("format.bracketRight")}`)} `
		: "";
	const source = noteSource(note);
	const who = source ? `${theme.fg("dim", `[${replaceTabs(source)}]`)} ` : "";
	const age = note.turnsAgo !== undefined ? `${theme.fg("dim", `T-${note.turnsAgo}`)} ` : "";
	const railGlyph = symbols.symbol("advisor.rail");
	const rail = theme.fg(color, railGlyph);
	const quote = visibleWidth(`${railGlyph} `);
	const room = width;
	const first = Math.max(10, room - quote - visibleWidth(badge) - visibleWidth(age) - visibleWidth(who));
	const rest = Math.max(10, room - quote);
	const lines: string[] = [];
	note.note
		.split("\n")
		.filter(paragraph => paragraph.trim())
		.forEach((paragraph, index) =>
			lines.push(...(index === 0 ? wrapVarying(paragraph, first, rest) : wrap(paragraph, rest))),
		);
	return lines.map(
		(line, index) =>
			`${rail} ${index === 0 ? `${badge}${age}${who}` : ""}${theme.fg("customMessageText", replaceTabs(line))}`,
	);
}

function paintAdvisor(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = termOf<{ notes: readonly AdvisorNote[]; expanded: boolean; collapsedLines?: number }>(node);
	const notes = term.notes ?? [];
	const inner = Math.max(1, cx.width - 2);
	const blockers = notes.filter(note => note.severity === "blocker").length;
	const meta = [`${notes.length} ${notes.length === 1 ? "note" : "notes"}`];
	if (blockers > 0) meta.push(theme.fg("error", t("overlays.advisor_message.blocker_count", { blockers, plural: blockers === 1 ? "" : "s" })));
	const color = severityColor(blockers > 0 ? "blocker" : notes.some(note => note.severity === "concern") ? "concern" : undefined);
	const info = theme.symbols.symbol(color === "error" ? "status.error" : color === "warning" ? "status.warning" : "status.info");
	const tag = theme.fg(color, theme.style("strong", t("overlays.advisor_message.advisor_tag", { info })));
	const rows = [truncate(`${tag} ${theme.fg("dim", meta.join(" · "))}`, inner)];
	const shown = term.expanded ? notes : notes.slice(0, COLLAPSED_ADVISOR_NOTES);
	const body: string[] = [];
	for (const note of shown) body.push(...noteRows(theme, note, inner));
	const hidden = notes.length - shown.length;
	if (hidden > 0) {
		const rail = theme.fg("dim", theme.symbols.symbol("advisor.rail"));
		const more = t("overlays.advisor_message.hidden_notes", { hidden, value: hidden === 1 ? "note" : "notes" });
		body.push(`${rail} ${theme.fg("dim", more)}`);
	}
	const cap = term.expanded ? 0 : Math.max(0, Math.floor(term.collapsedLines ?? 0));
	if (cap > 0) body.length = Math.min(body.length, cap);
	rows.push(...body.map(line => truncate(line, inner)));
	if (cx.width < 3) return { rows: rows.map(row => truncate(row, cx.width)) };
	const box = theme.symbols.box;
	const rail = theme.fg(color, box.vertical);
	const rule = box.horizontal.repeat(inner);
	return { rows: [
		theme.fg(color, box.topLeft + rule + box.topRight),
		...rows.map(row => rail + padTo(row, inner) + rail),
		theme.fg(color, box.bottomLeft + rule + box.bottomRight),
	] };
}

defineRolePainter("card", "omp.advisor", paintAdvisor);
