/**
 * A bordered preview can compose Unicode placeholder cells, never cursor-moving placements.
 */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { TspImageProps, TspTextProps } from "@oh-my-pi/pi-wire";
import { paintPicture } from "@oh-my-pi/pi-tui/term/painters/image";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { plainText, propsOf, termOf } from "./common";

defineRolePainter("col", "omp.preview.snapcompact-shape", (node, cx): Block => {
	const theme = cx.theme;
	const term = termOf<{ graphics: boolean; state: string }>(node);
	const caption = node.children()[0];
	const text = caption ? plainText(propsOf<TspTextProps>(caption).spans) : "";
	const image = node.children().find(child => child.kind === "image");
	const notice = !term.graphics ? t("overlays.snapcompact_shape_preview.kitty_terminal_required")
		: term.state === "rendering" ? t("overlays.snapcompact_shape_preview.rendering_sample_indented")
		: term.state === "failed" ? t("overlays.snapcompact_shape_preview.sample_render_failed_indented")
		: t("overlays.snapcompact_shape_preview.kitty_placeholder_required");
	const fallback = theme.fg("dim", truncate(notice, cx.width, theme.symbols.ellipsis));
	const sample = image && term.graphics && term.state === "ready"
		? paintPicture({ ...(image.props() as TspImageProps), placeholdersOnly: true }, cx, fallback).rows : [fallback];
	return {
		rows: [
			theme.fg("muted", truncate(`  ${text}`, cx.width, theme.symbols.ellipsis)),
			"",
			...sample,
		],
	};
});
