/** @jsxImportSource @oh-my-pi/pi-tui */
import {
	computed,
	getOwner,
	type JSXNode,
	type KeyEvent,
	onCleanup,
	runWithOwner,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { defineRolePainter, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { sliceColumns, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TranscriptReplica } from "../../../modes/interactive/transcript-replica";
import {
	type CopyBlock,
	type CopyBlockKind,
	type CopyModeMode,
	CopyModeState,
} from "../../../session/transcript/copy-mode";
import { recentTranscriptEntries, type TranscriptEntryLike } from "../../../session/transcript/transcript-entry";
import { replaceTabs } from "../../../utils/text-width";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import type { TranscriptBlock } from "../../shell/transcript";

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

/** Repaint cells `[start, end)` of a styled row with `paint`, padding past the row's end. */
function paintCells(row: string, start: number, end: number, paint: (text: string) => string): string {
	const width = visibleWidth(row);
	const before = start <= width ? sliceColumns(row, 0, start) : row + " ".repeat(start - width);
	const covered = Bun.stripANSI(sliceColumns(row, start, end));
	const pad = Math.max(0, end - start - visibleWidth(covered));
	const after = end < width ? sliceColumns(row, end, width) : "";
	return `${before}${paint(covered + " ".repeat(pad))}${after}`;
}

interface CopyProps {
	provenance?: string;
	entries: readonly TranscriptEntryLike[];
	replay(entries: readonly TranscriptEntryLike[]): Pick<TranscriptReplica, "blocks" | "dispose">;
	kind(block: TranscriptBlock): CopyBlockKind;
	size(): { columns: number; rows: number };
	onYank(text: string): void;
	onClose(): void;
}

/** A frozen replay, independent of the active turn, composer and /copy picker. */
export function TranscriptCopyMode(props: CopyProps): JSXNode {
	const owner = getOwner();
	const recent = recentTranscriptEntries(props.entries);
	let truncated = recent.length < props.entries.length;
	let replica = props.replay(recent);
	onCleanup(() => replica.dispose());
	const state = new CopyModeState([], []);
	const revision = signal(0);
	let width = 0;
	let styled: string[] = [];
	const layout = (prepend = false) => {
		const size = props.size();
		const columns = Math.max(1, size.columns - 1);
		const height = Math.max(1, size.rows - CHROME_ROWS);
		if (width !== columns || prepend) {
			const env = staticEnvironment(currentTheme());
			const blocks: CopyBlock[] = [];
			const before = styled.length;
			styled = [];
			for (const block of replica.blocks()) {
				const start = styled.length;
				for (const row of paintNode(env, block.node, columns).rows) styled.push(replaceTabs(row));
				if (styled.length > start) blocks.push({ start, end: styled.length, kind: props.kind(block) });
			}
			state.setBuffer(
				styled.map(row => Bun.stripANSI(row).trimEnd()),
				blocks,
				prepend ? styled.length - before : 0,
			);
			if (!width) state.toBottom();
			width = columns;
		}
		state.setViewportHeight(height);
		return height;
	};
	const moved = () => {
		if (truncated && state.top === 0) {
			const old = replica;
			replica = runWithOwner(owner, () => untrack(() => props.replay(props.entries)));
			old.dispose();
			truncated = false;
			layout(true);
		}
		revision.set(revision.peek() + 1);
	};
	const onKey = (key: KeyEvent) => {
		if (key.kind === "release") return false;
		layout();
		const keys = key.text ? Array.from(segmentGraphemes(key.text), part => part.segment) : [key.id];
		for (const id of keys) {
			const result = state.handleKey(id);
			if (result.yank !== undefined) props.onYank(result.yank);
			if (result.close) {
				props.onClose();
				return true;
			}
		}
		moved();
		return true;
	};
	const frame = computed(() => {
		revision();
		const height = layout();
		const theme = currentTheme();
		const rows: string[] = [];
		for (let line = state.top; line < state.top + height; line++) {
			let row = styled[line] ?? "";
			if (line < state.lineCount) {
				const d = state.decorations(line);
				if (d.selection)
					row = paintCells(row, d.selection[0], Math.min(width, d.selection[1]), text =>
						theme.style("selected", text),
					);
				for (const [a, b] of d.matches) row = paintCells(row, a, b, text => inverse(theme.style("warning", text)));
				if (d.currentMatch) row = paintCells(row, ...d.currentMatch, text => inverse(theme.style("accent", text)));
				if (d.cursor) row = paintCells(row, ...d.cursor, inverse);
			}
			rows.push(row);
		}
		const mode = t(`overlays.copy_mode.${MODE_LABELS[state.mode]}`);
		const prompt = state.prompt;
		const notice = state.notice;
		const parts = [mode];
		if (prompt) {
			parts.push((prompt.forward ? "/" : "?") + prompt.text + inverse(" "));
			if (prompt.error) parts.push(t("overlays.copy_mode.pattern_error", { error: prompt.error }));
		} else {
			if (state.pendingText) parts.push(state.pendingText);
			if (notice) parts.push(t(`overlays.copy_mode.${notice.key}`, notice.values));
		}
		const progress = state.searchProgress();
		const position = `${progress?.total ? `[${progress.index}/${progress.total}]  ` : ""}${state.cursor.line + 1}:${state.cursorCell + 1}/${state.lineCount}`;
		const left = parts.join("  ");
		const gap = width - visibleWidth(left) - visibleWidth(position);
		return { rows, footer: gap >= 2 ? left + " ".repeat(gap) + position : left };
	});
	const title = () => t("overlays.copy_mode.title") + (props.provenance ?? "");
	return (
		<card
			role="omp.overlay.transcriptCopy"
			head={title}
			term={frame}
			onKey={onKey}
			onAction={(act, event) => {
				layout();
				if (act === "scroll") state.scrollLines(Number(event.value));
				else if (act === "cursor") {
					const [row, col] = String(event.value).split(":").map(Number);
					if (Number.isInteger(row) && Number.isInteger(col)) state.moveToCell(state.top + row!, col!);
				}
				moved();
			}}
		>
			{() => frame().rows.map((row, i) => <text key={String(i)} spans={[{ t: Bun.stripANSI(row) }]} />)}
			<text key="status" spans={() => [{ t: Bun.stripANSI(frame().footer) }]} />
		</card>
	);
}

defineRolePainter("card", "omp.overlay.transcriptCopy", (node, cx) => {
	const { head, term } = node.props() as { head: string; term: { rows: string[]; footer: string } };
	const rule = cx.theme.style("border", "─".repeat(cx.width));
	const rows = [rule, head + " · " + t("overlays.copy_mode.controls"), rule, ...term.rows, term.footer, rule];
	return {
		rows: rows.map(row => truncate(row, cx.width, "")),
		hits: [{ node, row: 0, col: 0, width: cx.width, height: rows.length }],
	};
});

defineRoleWidget("card", "omp.overlay.transcriptCopy", {
	mouse(_node, mouse, at, cx, hit) {
		if (mouse.action !== "press") return true;
		if (mouse.button === "wheel-up" || mouse.button === "wheel-down") {
			cx.emit({
				type: "action",
				key: cx.keypath,
				act: "scroll",
				value: mouse.button === "wheel-up" ? "-3" : "3",
				mods: [],
			});
		} else if (mouse.button === "left" && at.row >= 3 && at.row < hit.height - 2) {
			cx.emit({ type: "action", key: cx.keypath, act: "cursor", value: `${at.row - 3}:${at.col}`, mods: [] });
		}
		return true;
	},
});
