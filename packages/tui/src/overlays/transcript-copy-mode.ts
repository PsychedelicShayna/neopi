/**
 * Copy mode: the whole session transcript replayed fullscreen on the alternate screen as a
 * read-only buffer, with a Vim-style cursor, Visual selections, search and transcript jumps, so
 * text that scrolled into a terminal without scrollback (Tern) can be read and copied again.
 *
 * The keys are {@link CopyModeState}'s. This component replays the transcript the way the link
 * browser does (the recent part first, the rest once the cursor reaches the top), paints the
 * cursor, selection and search matches over the styled rows, and reports yanks to the host, which
 * puts them on the clipboard. Like the link browser, it shows a snapshot taken when it opens.
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageComponent } from "../chat/assistant-message";
import { BashExecutionComponent } from "../chat/bash-execution";
import { ChatTranscriptBuilder } from "../chat/chat-transcript-builder";
import { type CopyBlock, type CopyBlockKind, type CopyModeMode, CopyModeState } from "../chat/copy-mode";
import { EvalExecutionComponent } from "../chat/eval-execution";
import type { AssistantTextRenderer, MessageRenderer } from "../chat/extension-types";
import { ReadToolGroupComponent } from "../chat/read-tool-group";
import { ToolExecutionComponent } from "../chat/tool-execution";
import { TranscriptBrowser, type TranscriptBrowserFrame } from "../chat/transcript-browser";
import { recentTranscriptEntries, type TranscriptEntryLike as TranscriptEntry } from "../chat/transcript-entry";
import { composeOutlineColumn } from "../chat/transcript-outline";
import { UserMessageComponent } from "../chat/user-message";
import { extractPrintableText, isKeyRelease, parseKey } from "../keys";
import { routeSgrMouseInput } from "../mouse";
import { uiProvenanceSuffix } from "../theme/provenance";
import { theme } from "../theme/theme";
import type { Component, TUI } from "../tui";
import { getSegmenter, replaceTabs, sliceByColumn, visibleWidth } from "../utils";

export interface TranscriptCopyModeDeps {
	ui: TUI;
	getTool?: (name: string) => AgentTool | undefined;
	isBuiltInTool?: (name: string) => boolean;
	getMessageRenderer?: (customType: string) => MessageRenderer | undefined;
	cwd: string;
	hideThinkingBlock?: () => boolean;
	proseOnlyThinking?: () => boolean;
	expandThinkingBlocks?: () => boolean;
	linkTargets?: ReadonlyMap<string, string>;
	textRenderers: readonly AssistantTextRenderer[];
	requestRender: () => void;
	/** Text the user yanked, for the clipboard. */
	onYank: (text: string) => void;
	onClose: () => void;
}

/**
 * Reverse video, written out as the editor's software cursor writes it: the cursor and matches
 * must show even where the theme's stylers emit no attributes.
 */
function inverse(text: string): string {
	return `\x1b[7m${text}\x1b[27m`;
}

/** Frame rows that are not transcript: header, footer and the three borders. */
const CHROME_ROWS = 5;

const MODE_LABELS: Record<CopyModeMode, string> = {
	normal: "mode_normal",
	visual: "mode_visual",
	"visual-line": "mode_visual_line",
	"visual-block": "mode_visual_block",
};

function blockKind(component: Component): CopyBlockKind {
	if (component instanceof UserMessageComponent) return "user";
	if (component instanceof AssistantMessageComponent) return "assistant";
	if (
		component instanceof ToolExecutionComponent ||
		component instanceof BashExecutionComponent ||
		component instanceof EvalExecutionComponent ||
		component instanceof ReadToolGroupComponent
	)
		return "tool";
	return "other";
}

/** Repaint cells `[start, end)` of a styled row with `paint`, padding past the row's end. */
function paintCells(row: string, start: number, end: number, paint: (text: string) => string): string {
	const width = visibleWidth(row);
	const before = start <= width ? sliceByColumn(row, 0, start) : row + " ".repeat(start - width);
	const covered = Bun.stripANSI(sliceByColumn(row, start, end - start));
	const pad = Math.max(0, end - start - visibleWidth(covered));
	const after = end < width ? sliceByColumn(row, end, width - end) : "";
	return `${before}${paint(covered + " ".repeat(pad))}${after}`;
}

interface Body {
	width: number;
	styled: string[];
	plain: string[];
	blocks: CopyBlock[];
}

export class TranscriptCopyModeComponent implements Component {
	readonly #deps: TranscriptCopyModeDeps;
	readonly #entries: TranscriptEntry[];
	readonly #browser: TranscriptBrowser;
	readonly #state: CopyModeState;
	#builder: ChatTranscriptBuilder;
	#truncated: boolean;
	#body: Body | undefined;
	#width = 0;

	constructor(entries: TranscriptEntry[], deps: TranscriptCopyModeDeps) {
		this.#deps = deps;
		this.#entries = entries;
		const recent = recentTranscriptEntries(entries);
		this.#truncated = recent.length < entries.length;
		this.#builder = this.#replay(recent);
		this.#browser = new TranscriptBrowser({
			getHeight: () => this.#height(),
			frame: context => this.#compose(context.contentWidth, context.chromeWidth),
		});
		this.#state = new CopyModeState([""], []);
	}

	/** The engine, for tests and the host's status. */
	get state(): CopyModeState {
		return this.#state;
	}

	invalidate(): void {
		this.#builder.container.invalidate();
		this.#body = undefined;
		this.#browser.invalidate();
	}

	dispose(): void {
		this.#builder.dispose();
	}

	handleInput(data: string): void {
		if (data.startsWith("\x1b[<")) {
			routeSgrMouseInput(data, event => {
				if (event.wheel !== null) this.#state.scrollLines(event.wheel * 3);
				else if (event.leftClick) {
					const point = this.#browser.toContentPoint(event.row, event.col);
					if (point) this.#state.moveToCell(point.row, point.col);
				}
				this.#afterMove();
				return true;
			});
			return;
		}
		if (isKeyRelease(data)) return;
		const printable = extractPrintableText(data);
		const keys = printable !== undefined ? [...getSegmenter().segment(printable)].map(seg => seg.segment) : [];
		if (keys.length === 0) {
			const key = parseKey(data);
			if (key === undefined) return;
			keys.push(key);
		}
		this.#state.setViewportHeight(this.#bodyHeight());
		for (const key of keys) {
			const result = this.#state.handleKey(key);
			if (result.yank !== undefined) this.#deps.onYank(result.yank);
			if (result.close) {
				this.#deps.onClose();
				return;
			}
		}
		this.#afterMove();
	}

	render(width: number): readonly string[] {
		this.#width = width;
		this.#ensureBody(Math.max(1, width - 1));
		this.#state.setViewportHeight(this.#bodyHeight());
		return this.#browser.render(width);
	}

	#height(): number {
		return this.#deps.ui.terminal?.rows || process.stdout.rows || 40;
	}

	#bodyHeight(): number {
		return Math.max(3, this.#height() - CHROME_ROWS);
	}

	/** Load the older history once the view reaches the top of what is replayed. */
	#afterMove(): void {
		if (this.#truncated && this.#state.top === 0 && this.#width > 0) {
			const before = this.#body?.plain.length ?? 0;
			const previous = this.#builder;
			this.#builder = this.#replay(this.#entries);
			previous.dispose();
			this.#truncated = false;
			this.#body = undefined;
			this.#ensureBody(Math.max(1, this.#width - 1), before);
		}
		this.#deps.requestRender();
	}

	#replay(entries: TranscriptEntry[]): ChatTranscriptBuilder {
		const builder = new ChatTranscriptBuilder({
			ui: this.#deps.ui,
			getTool: this.#deps.getTool,
			isBuiltInTool: this.#deps.isBuiltInTool,
			getMessageRenderer: this.#deps.getMessageRenderer,
			cwd: this.#deps.cwd,
			hideThinkingBlock: this.#deps.hideThinkingBlock,
			proseOnlyThinking: this.#deps.proseOnlyThinking,
			expandThinkingBlocks: this.#deps.expandThinkingBlocks,
			linkTargets: this.#deps.linkTargets,
			textRenderers: this.#deps.textRenderers,
			requestRender: this.#deps.requestRender,
		});
		builder.rebuild(entries);
		return builder;
	}

	/**
	 * Lay the transcript out at `contentWidth` and hand its plain rows to the engine. `before` is
	 * the row count before older history loaded above: the engine's positions shift by the rows
	 * added. The first layout parks the cursor at the end.
	 */
	#ensureBody(contentWidth: number, before?: number): void {
		const current = this.#body;
		if (current && current.width === contentWidth) return;
		const children = this.#builder.container.children;
		const childRows = this.#browser.renderOutlineRows(children, contentWidth);
		const styled = composeOutlineColumn(childRows, 0, children.length, [], -1, contentWidth, undefined).lines.map(
			row => replaceTabs(row),
		);
		const blocks: CopyBlock[] = [];
		let start = 0;
		for (const [index, rows] of childRows.entries()) {
			if (rows.length > 0) blocks.push({ start, end: start + rows.length, kind: blockKind(children[index]!) });
			start += rows.length;
		}
		// Components pad their rows; trailing spaces are not text to land on or copy.
		const plain = styled.map(row => Bun.stripANSI(row).trimEnd());
		this.#body = { width: contentWidth, styled, plain, blocks };
		if (!current && before === undefined) {
			this.#state.setBuffer(plain, blocks);
			this.#state.setViewportHeight(this.#bodyHeight());
			this.#state.toBottom();
		} else {
			this.#state.setBuffer(plain, blocks, before === undefined ? 0 : plain.length - before);
		}
	}

	#compose(contentWidth: number, chromeWidth: number): TranscriptBrowserFrame {
		this.#ensureBody(contentWidth);
		const body = this.#body!;
		const state = this.#state;
		const top = state.top;
		const lines = body.styled.slice();
		const end = Math.min(lines.length, top + this.#bodyHeight());
		for (let line = top; line < end; line++) {
			const decorations = state.decorations(line);
			let row = lines[line]!;
			if (decorations.selection) {
				const [from, to] = decorations.selection;
				row = paintCells(row, from, Math.min(to, contentWidth), text => theme.bg("selectedBg", text));
			}
			for (const [from, to] of decorations.matches) {
				row = paintCells(row, from, to, text => inverse(theme.fg("warning", text)));
			}
			if (decorations.currentMatch) {
				const [from, to] = decorations.currentMatch;
				row = paintCells(row, from, to, text => inverse(theme.fg("accent", text)));
			}
			if (decorations.cursor) {
				const [from, to] = decorations.cursor;
				row = paintCells(row, from, Math.min(to, contentWidth), inverse);
			}
			lines[line] = row;
		}
		return {
			header: [
				`${theme.bold(t("overlays.copy_mode.title"))}${uiProvenanceSuffix("features", "transcript-copy-mode", true)}${theme.sep.dot}${theme.fg("dim", t("overlays.copy_mode.controls"))}`,
			],
			body: { lines, scrollOffset: top },
			footer: [this.#status(chromeWidth - 1)],
		};
	}

	/** Mode, pending keys or the search prompt, a notice, and the position at the right. */
	#status(width: number): string {
		const state = this.#state;
		const mode = theme.bold(
			theme.fg(state.mode === "normal" ? "accent" : "warning", t(`overlays.copy_mode.${MODE_LABELS[state.mode]}`)),
		);
		const parts = [mode];
		const prompt = state.prompt;
		if (prompt) {
			parts.push(`${prompt.forward ? "/" : "?"}${prompt.text}${inverse(" ")}`);
			if (prompt.error)
				parts.push(theme.fg("warning", t("overlays.copy_mode.pattern_error", { error: prompt.error })));
		} else {
			if (state.pendingText) parts.push(theme.fg("muted", state.pendingText));
			const notice = state.notice;
			if (notice)
				parts.push(
					theme.fg(
						notice.tone === "warning" ? "warning" : "success",
						t(`overlays.copy_mode.${notice.key}`, notice.values),
					),
				);
		}
		const left = parts.join("  ");
		const progress = state.searchProgress();
		const position = `${progress && progress.total > 0 ? `[${progress.index}/${progress.total}]  ` : ""}${state.cursor.line + 1}:${state.cursorCell + 1}/${state.lineCount}`;
		const gap = width - visibleWidth(left) - visibleWidth(position);
		return gap >= 2 ? `${left}${" ".repeat(gap)}${theme.fg("dim", position)}` : left;
	}
}
