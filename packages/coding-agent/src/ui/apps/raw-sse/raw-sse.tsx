/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/debug raw-sse`: the raw provider stream. The page is the capture counters
 * over the SSE wire text (one `ansi` block that follows its tail until the
 * user scrolls away); the docked bar carries the copy status and the Copy
 * raw / Close buttons.
 *
 * The terminal shows the whole viewer in the bar's place: a framed,
 * scrolling stream with the counters above and the key hints below (the
 * `omp.debug.bar` look).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { menuHelpLines } from "../../keys/menu-hints";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { formatRawSseIsoTime, type RawSseSource } from "../../../debug/raw-sse-buffer";
import { copyToClipboard } from "../../../utils/clipboard";
import { formatTooltipKey } from "../../keys/hints";
import "../../styles/apps/raw-sse/look";
import { type FullscreenShell, presentFullscreen } from "../fullscreen";
import { RawSseViewerModel } from "./model";
import { ActionButton } from "../../overlays/panels/common";

/** The docked bar (see the module docs). */
export function RawSseViewer(props: { readonly model: RawSseViewerModel }): JSXNode {
	const model = props.model;
	return (
		<col
			role="omp.debug.bar"
			gap="sm"
			term={{ viewer: model }}
			onKey={key => model.key(key)}
			onAction={act => {
				if (act === "copy-raw") model.copy();
				else if (act === "close") model.close();
			}}
		>
			{() => {
				const status = model.status();
				return (
					status && (
						<text
							key="status"
							spans={[{ s: status.failed ? "error" : "success", t: status.text }]}
							wrap="word"
							role="omp.app.status"
						/>
					)
				);
			}}
			<row key="actions" role="omp.actions" gap="sm" align="center">
				<ActionButton
					id="copy-raw"
					label="Copy raw"
					title={`Copy raw  ${formatTooltipKey("ctrl+c")}`}
					tone="accent"
					keys={["ctrl", "c"]}
				/>
				<spacer grow={1} />
				<ActionButton
					id="close"
					label={t("tui.picker.close")}
					title={`${t("tui.picker.close")}  esc`}
					keys={["escape"]}
				/>
			</row>
		</col>
	);
}

/** The stream page: the counters, then the wire text or what fills it. */
export function RawSseMain(props: { readonly model: RawSseViewerModel }): JSXNode {
	const model = props.model;
	const head = (): JSXNode => {
		const snapshot = model.snapshot();
		const stats: TspSpan[] = [
			{ s: "num", t: t("cli.commands.debug.raw_sse.event_count", { count: snapshot.totalEvents }) },
			{ s: "dim", t: " · " },
			{ s: "num", t: t("cli.commands.debug.raw_sse.record_count", { count: snapshot.records.length }) },
		];
		if (snapshot.droppedRecords > 0) {
			stats.push(
				{ s: "dim", t: " · " },
				{ s: "warning", t: t("cli.commands.debug.raw_sse.dropped_count", { count: snapshot.droppedRecords }) },
			);
		}
		stats.push(
			{ s: "dim", t: " · " },
			snapshot.lastUpdatedAt
				? {
						s: "muted",
						t: t("cli.commands.debug.raw_sse.last_time", { time: formatRawSseIsoTime(snapshot.lastUpdatedAt) }),
					}
				: { s: "muted", t: t("cli.commands.debug.raw_sse.waiting") },
		);
		return (
			<row key="head" role="omp.app.head" gap="sm" align="center">
				<text text={t("cli.commands.debug.raw_sse.native_title")} role="omp.app.title" />
				<text spans={stats} truncate="end" />
			</row>
		);
	};
	const body = (): JSXNode => {
		const snapshot = model.snapshot();
		if (snapshot.records.length === 0) {
			return (
				<col key="empty" role="omp.app.empty" gap="xs" align="center">
					<text text={t("cli.commands.debug.raw_sse.empty_title")} role="omp.app.empty-title" />
					<text spans={[{ s: "muted", t: t("cli.commands.debug.raw_sse.empty_detail") }]} />
				</col>
			);
		}
		const theme = currentTheme();
		let text = "";
		for (const record of snapshot.records) {
			for (const line of model.recordLines(record)) text += `${line}\n`;
			if (record.kind === "event" && record.truncated) {
				text += `${theme.fg("warning", `: omp-debug-event-truncated originalChars=${record.originalChars}`)}\n`;
			}
			text += "\n";
		}
		return <ansi key="stream" text={text} follow role="omp.debug.stream" max={{ h: 1 }} scroll={model.scroll} />;
	};
	return () =>
		model.help() ? (
			<col role="omp.menu.vim-help">
				{menuHelpLines("jk gg/G C-u d e y PgUp/PgDn").map(line => (
					<text text={line} />
				))}
			</col>
		) : (
			[head, body]
		);
}

/**
 * Show `buffer`'s capture full screen until the user closes it (the debug
 * menu's Raw SSE entry, a connection line's Open raw stream).
 */
export async function presentRawSseViewer(
	shell: FullscreenShell,
	buffer: RawSseSource,
	onStatus: (message: string) => void,
): Promise<void> {
	await presentFullscreen(shell, screen => {
		const done = Promise.withResolvers<void>();
		const model = new RawSseViewerModel({
			buffer,
			terminalRows: screen.rows,
			copyToClipboard,
			onExit: () => done.resolve(),
			onStatus,
		});
		// Natively the stream is a page of its own (the counters over the wire text) with the bar docked
		// under it; the terminal draws the whole viewer in the bar.
		return {
			view: () =>
				shell.native() ? (
					[<RawSseMain model={model} />, <RawSseViewer model={model} />]
				) : (
					<RawSseViewer model={model} />
				),
			page: { role: "omp.debug", dock: 1 },
			focus: root => root.children().at(-1) ?? root,
			done: done.promise,
			dispose: () => model.dispose(),
		};
	});
}
