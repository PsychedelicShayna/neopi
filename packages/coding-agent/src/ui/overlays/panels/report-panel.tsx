/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A titled report (changelog, stats, diagnostics): a scrolling body and Close. Scroll keys move the body (natively
 * forwarded to its scroller); natively the surrounding sheet frames it and carries the title, so no role is sent.
 */
import {
	type Accessor,
	type JSXNode,
	type KeyEvent,
	nativeRendering,
	type ScrollRequest,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import "../../styles/panels/report-panel";
import type { ReportGeometry } from "../../styles/panels/report-panel";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { actionKeyId, cancelKbd } from "../../keys/hints";
import { hotkeyNavigation } from "../../keys/hotkeys";
import { bindingGlyph, keyTitle } from "../../styles/panels/common";
import { ActionButton } from "./common";
import { t } from "@oh-my-pi/pi-utils/i18n";

export interface ReportPanelProps {
	readonly title: string;
	readonly body: JSXNode;
	/** The close key as the hint names it (`Esc`, `Ctrl+C`). */
	readonly closeKey: string;
	readonly viewport?: { offset: number };
	/** Most rows the panel may take; absent: as tall as its body. */
	readonly maxRows?: Accessor<number | undefined>;
	/** The panel holds keyboard focus (hints then show key glyphs). */
	readonly focused?: Accessor<boolean>;
	onClose(): void;
}

/** Rows of the panel's chrome around its body (borders, blank rows, the hint). */
const REPORT_CHROME_ROWS = 5;

export function reportNavigation(
	props: Pick<ReportPanelProps, "viewport" | "maxRows" | "focused" | "onClose">,
	chrome: number,
) {
	const request = signal<ScrollRequest | undefined>(undefined);
	/** First body row shown (the terminal clamps it to the body). */
	const navigation = hotkeyNavigation(getKeybindings(), props.onClose);
	const offset = signal(props.viewport?.offset ?? 0);
	const geometry: ReportGeometry = { maxOffset: Number.POSITIVE_INFINITY };
	const viewport = () => Math.max(1, (props.maxRows?.() ?? Number.POSITIVE_INFINITY) - chrome);
	const scroll = (by: ScrollRequest["by"]) => {
		const page = Math.max(1, untrack(viewport) - 1);
		const at = Math.min(offset.peek(), geometry.maxOffset);
		const moves: Record<ScrollRequest["by"], number> = {
			"page-down": at + page,
			"page-up": at - page,
			"line-down": at + 1,
			"line-up": at - 1,
			end: Number.MAX_SAFE_INTEGER,
			start: 0,
		};
		offset.set(Math.max(0, Math.min(geometry.maxOffset, moves[by])));
		if (props.viewport && props.focused?.() !== false) props.viewport.offset = offset.peek();
		request.set({ by, n: (untrack(request)?.n ?? 0) + 1 });
	};
	return {
		navigation,
		request,
		position: () => ({
			offset: navigation.help() ? 0 : offset(),
			geometry,
		}),
		key: (key: KeyEvent) =>
			navigation.key(key, scroll, delta => {
				const rows = untrack(viewport);
				if (Number.isFinite(rows))
					offset.set(
						Math.max(0, Math.min(offset.peek(), geometry.maxOffset) + delta * Math.max(1, Math.floor(rows / 2))),
					);
			}),
	};
}

export function ReportPanel(props: ReportPanelProps): JSXNode {
	const { navigation, request, position, key } = reportNavigation(props, REPORT_CHROME_ROWS);
	return (
		<col
			role={() => (nativeRendering() ? undefined : "omp.report")}
			gap="md"
			term={() => ({
				title: props.title,
				closeKey: props.focused?.() ? bindingGlyph("tui.select.cancel", "escape") : props.closeKey,
				...position(),
				maxRows: props.maxRows?.(),
			})}
			onKey={key}
			onAction={act => {
				if (act !== "close") return;
				if (navigation.help.peek()) navigation.help.set(false);
				else props.onClose();
			}}
		>
			<col key="body" role="omp.report.body" scroll={request}>
				{() => (navigation.help() ? <text text={navigation.lines().join("\n")} wrap="word" /> : props.body)}
			</col>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton
					id="close"
					label={t("tui.picker.close")}
					title={`${t("tui.picker.close")}  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					keys={cancelKbd()}
				/>
			</row>
		</col>
	);
}
