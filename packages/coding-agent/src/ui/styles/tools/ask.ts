/**
 * `ask`: answered questions in a muted frame headed `? Ask` (`⚠ Ask` when
 * the deadline answered), tinted by outcome. Each question in text color,
 * its answer after a check (3 rows collapsed, 10 expanded), option notes in
 * muted italics. Without answers: a plain `⚠ Ask` head over the dim
 * fallback text. Typed calls also preview the offered options and descriptions.
 *
 * Reads {@link AskTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { AskQuestionView, AskTerm, AskTermAnswer } from "../../tools/ask";
import { capMoreLines, frameInner, frameRows, hangingWrap, outcomeBg, statusIcon, statusLine } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Answer and note rows shown collapsed / expanded. */
const COLLAPSED_ROWS = 3;
const EXPANDED_ROWS = 10;

function answerRows(theme: Theme, answer: AskTermAnswer, width: number, expanded: boolean): string[] {
	const limit = expanded ? EXPANDED_ROWS : COLLAPSED_ROWS;
	const rows = hangingWrap(" ", " ", theme.fg("text", answer.question), width);
	if (answer.shown === "") rows.push(`   ${theme.fg("dim", "(no answer)")}`);
	else {
		const prefix = ` ${theme.fg("success", theme.symbols.symbol("status.success"))} `;
		const indent = "   ";
		const lines = answer.shown
			.split("\n")
			.flatMap((line, index) =>
				hangingWrap(index === 0 ? prefix : indent, indent, theme.fg("toolOutput", line), width),
			);
		rows.push(...capMoreLines(theme, lines, limit, indent));
	}
	const notes: string[] = [];
	for (const note of answer.notes)
		notes.push(...hangingWrap("   ", "   ", `\x1b[3m${theme.fg("muted", note)}\x1b[23m`, width));
	rows.push(...capMoreLines(theme, notes, limit, "   "));
	return rows;
}

function questionRows(theme: Theme, question: AskQuestionView, width: number): string[] {
	const lines: string[] = [];
	const prose = (prefix: string, text: string, style: string) => {
		const indent = " ".repeat(visibleWidth(prefix));
		const rows = renderMarkdown(text, Math.max(1, width - indent.length), { theme, textStyle: style });
		for (const [index, row] of rows.entries()) lines.push((index ? indent : prefix) + row.trimEnd());
	};
	const answer = (prefix: string, text: string) => {
		const indent = " ".repeat(visibleWidth(prefix));
		for (const [index, line] of text.split("\n").entries()) {
			lines.push(...hangingWrap(index ? indent : prefix, indent, theme.fg("toolOutput", line), width));
		}
	};
	const note = (text: string) => answer(theme.fg("dim", " Note: "), text);
	prose(" ", question.question, "text");
	if (question.cancelled)
		lines.push(theme.fg("warning", ` ${theme.symbols.symbol("status.warning")} ${t("tools.ask.cancelled")}`));
	else {
		for (const choice of question.choices) {
			const key = question.multi
				? choice.selected
					? "checkbox.checked"
					: "checkbox.unchecked"
				: choice.selected
					? "radio.selected"
					: "radio.unselected";
			const marker = theme.fg(choice.selected ? "success" : "dim", theme.symbols.symbol(key));
			prose(` ${marker} `, choice.label, choice.selected ? "toolOutput" : "muted");
			if (choice.description) prose(theme.fg("dim", "   ↳ "), choice.description, "dim");
			for (const text of choice.notes) note(text);
		}
		if (question.custom !== undefined)
			answer(` ${theme.fg("success", theme.symbols.symbol("status.success"))} `, question.custom);
		else if (question.otherNotes.length) lines.push(theme.fg("muted", ` ${t("tools.ask.other")}`));
		for (const text of question.otherNotes) note(text);
	}
	if (question.timedOut) lines.push(...hangingWrap(" ", " ", theme.fg("dim", t("tools.ask.auto_selected")), width));
	return lines;
}

function paintAsk(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as Partial<AskTerm> | undefined;
	const theme = cx.theme;
	if (term?.questions || term?.redirect) {
		const width = frameInner(cx.width);
		const warning =
			!term.redirect &&
			(!term.questions?.length ||
				term.questions.every(row => row.cancelled) ||
				term.questions.some(row => row.timedOut));
		const glyph = term.redirect
			? statusIcon(cx, "info")
			: warning
				? statusIcon(cx, "warning")
				: theme.fg("accent", theme.symbols.symbol("tool.ask"));
		const sections = term.redirect
			? term.redirect.map(text => ({ lines: [...renderMarkdown(text, width, { theme })] }))
			: term.questions?.length
				? term.questions.map(row => ({
						label: row.id === undefined ? undefined : `[${row.id}]`,
						lines: questionRows(theme, row, width),
					}))
				: [{ lines: [theme.fg("error", t("tools.ask.no_question"))] }];
		return {
			rows: frameRows(theme, cx.width, {
				head: statusLine(theme, {
					glyph,
					title: "Ask",
					meta: term.redirect ? [t("tools.ask.chat_redirect")] : undefined,
				}),
				sections,
				border: "borderMuted",
				bg: outcomeBg(warning || term.redirect ? "warning" : term.pending ? "pending" : "success"),
			}),
		};
	}
	if (term?.fallback !== undefined) {
		const head = statusLine(theme, { glyph: statusIcon(cx, "warning"), title: "Ask" });
		const text = term.fallback ? `${head}\n${theme.fg("dim", term.fallback)}` : head;
		return { rows: wrap(text, cx.width) };
	}
	if (!term?.answers) return EMPTY_BLOCK;
	const width = cx.width;
	const inner = frameInner(width);
	const expanded = isExpanded(props);
	const content = term.answers.flatMap(answer => answerRows(theme, answer, inner, expanded));
	if (term.timedOut)
		content.push(...hangingWrap(" ", " ", theme.fg("dim", "auto-selected after timeout — not a user choice"), inner));
	const glyph = term.timedOut ? statusIcon(cx, "warning") : theme.fg("accent", theme.symbols.symbol("tool.ask"));
	return {
		rows: frameRows(theme, width, {
			head: statusLine(theme, { glyph, title: "Ask" }),
			sections: content.length > 0 ? [{ lines: content }] : [],
			border: "borderMuted",
			bg: outcomeBg(term.timedOut ? "warning" : "success"),
		}),
	};
}

defineToolLook("ask", { paint: paintAsk, margin: true });
