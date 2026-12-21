/**
 * User-run commands and cells (`tool` nodes with role `omp.bash` /
 * `omp.eval`): between two full-width rules in the run's mode color (dim
 * when excluded from context), the bold `$ command` or `>>> code` prompt,
 * a blank row and the output's tail (20 rows collapsed), image
 * placeholders, then once settled the hidden-row count and notices. While
 * running, the bottom rule carries the spinner and the cancel hint;
 * settled, the exit code or `cancelled`.
 *
 * Reads the node's status, exit, collapsed and {@link ExecRunTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { paintImage, paintPicture } from "@oh-my-pi/pi-tui/term/painters/image";
import { terminalCapabilities } from "@oh-my-pi/pi-tui/driver/session";
import { SPINNER_INTERVAL_MS } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeStatusText } from "../../../modes/view-model/chrome/shared";
import type { ExecRunTerm } from "../../transcript/exec-run";
import { imageBlob } from "../../transcript/messages/image";
import { imageSize } from "../../transcript/tool-block";
import { imageLink } from "../tools/file-common";
import { actionKey } from "../../keys/hints";
import { toolProps } from "../tools/look";
import { outputRows } from "../output-rows";

/** Output rows a collapsed run shows. */
const PREVIEW_ROWS = 20;

/** A full-width rule with an optional label after three rule cells. */
function rule(theme: Theme, color: string, width: number, label?: string): string {
	const line = theme.symbols.box.horizontal;
	const lead = line.repeat(3);
	const room = width - visibleWidth(lead) - 3;
	if (!label || room < 1) return theme.fg(color, line.repeat(Math.max(1, width)));
	const fitted = ` ${truncate(label, room)} `;
	return `${theme.fg(color, lead)}${fitted}${theme.fg(color, line.repeat(Math.max(0, width - visibleWidth(lead) - visibleWidth(fitted))))}`;
}

/** Text with one cell of padding on each side, wrapped. */
function padded(text: string, width: number): string[] {
	return wrap(text, Math.max(1, width - 2)).map(row => ` ${row}`);
}

function paintExecRun(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as ExecRunTerm;
	const theme = cx.theme;
	const width = cx.width;
	const color = term.color;
	const expanded = props.collapsed === false;
	const running = props.status === "running";
	const rows = [rule(theme, color, width)];
	const source = props.command ?? "";
	if (term.kind === "bash") rows.push(...padded(theme.fg(color, `\x1b[1m$ ${source}\x1b[22m`), width));
	else {
		const marker = `[${sanitizeStatusText(term.selector ?? term.lang ?? "python")}] >>>`;
		const prompt = theme.fg(color, `\x1b[1m${marker}\x1b[22m`);
		const indent = " ".repeat(visibleWidth(marker) + 1);
		const code = highlightCode(source, term.lang, theme);
		rows.push(
			...padded(code.map((line, i) => (i === 0 ? `${prompt} ${line}` : `${indent}${line}`)).join("\n"), width),
		);
	}
	const style = term.styled ? undefined : (line: string) => theme.fg("muted", line);
	const inner = Math.max(1, width - 2);
	let hidden = 0;
	if (term.recovered.length && cx.images?.textOnly) {
		rows.push("");
		let next = 0;
		for (const [row, line] of term.lines.entries()) {
			let start = 0;
			let text = "";
			while (term.recovered[next]?.row === row) {
				const { column } = term.recovered[next++]!;
				if (!line.startsWith("[SIXEL image]", column)) continue;
				text += line.slice(start, column) + "[image omitted while docked]";
				start = column + "[SIXEL image]".length;
			}
			rows.push(...padded(theme.fg("muted", text + line.slice(start)), width));
		}
	} else if (term.recovered.length && cx.images && terminalCapabilities().images === "sixel") {
		// Keep each decoded picture where its frame occurred. Never match a label
		// printed by the command, or shift a later picture over a rejected frame.
		rows.push("");
		let next = 0;
		for (const [row, line] of term.lines.entries()) {
			let start = 0;
			while (term.recovered[next]?.row === row) {
				const image = term.recovered[next++]!;
				if (!line.startsWith("[SIXEL image]", image.column)) continue;
				if (image.column > start) rows.push(...padded(theme.fg("muted", line.slice(start, image.column)), width));
				const picture = { blob: imageBlob(image), ...imageSize(image.data) };
				rows.push(...paintPicture(picture, cx, theme.fg("muted", "[image omitted while docked]")).rows);
				start = image.column + "[SIXEL image]".length;
			}
			if (!start || start < line.length) rows.push(...padded(theme.fg("muted", line.slice(start)), width));
		}
	} else {
		const output = outputRows(term.lines, inner, expanded ? Infinity : PREVIEW_ROWS, "tail", style, true);
		hidden = output.hiddenCount;
		if (output.lines.length) rows.push("", ...output.lines.map(row => ` ${row}`));
	}
	if (term.images.length > 0) {
		const pictures = cx.images ? node.children().filter(child => child.kind === "image") : [];
		term.images.forEach((image, index) => {
			const picture = pictures[index];
			const label = theme.fg("muted", image);
			if (picture) rows.push(...paintImage(picture, cx, label).rows);
			else rows.push(...padded(imageLink(cx, label, term.imageBlobs?.[index]), width));
		});
	}
	if (!running) {
		const parts: string[] = [];
		if (hidden > 0) {
			const expandKeyHint = actionKey("app.tools.expand");
			const hiddenLineCount = String(hidden);
			const hint = expandKeyHint
				? t("overlays.execution_shared.hidden_lines", { hiddenLineCount, expandKeyHint })
				: t("overlays.execution_shared.hidden_unbound", { hiddenLineCount });
			parts.push(theme.fg("dim", hint));
		}
		for (const notice of term.notices) parts.push(theme.fg(notice.color, notice.text));
		if (parts.length > 0) rows.push(...padded(`\n${parts.join("\n")}`, width));
	}
	let label: string | undefined;
	if (running) {
		const frames = theme.symbols.spinnerFrames;
		const frame = cx.reduceMotion ? frames[0]! : frames[Math.floor(cx.now() / SPINNER_INTERVAL_MS) % frames.length]!;
		const interruptKey = actionKey("app.interrupt");
		const status = interruptKey
			? t("overlays.execution_shared.running_cancel", { interruptKey })
			: t("overlays.execution_shared.running");
		label = `${theme.fg(color, frame)} ${theme.fg("muted", status)}`;
	} else if (props.status === "cancelled") label = theme.fg("warning", t("overlays.execution_shared.cancelled"));
	else if (props.status === "error")
		label = theme.fg("error", t("overlays.execution_shared.exit_code", { exitCode: String(props.exit) }));
	rows.push(rule(theme, color, width, label));
	return { rows };
}

defineRolePainter("tool", "omp.bash", paintExecRun);
defineRolePainter("tool", "omp.eval", paintExecRun);
