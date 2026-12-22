/**
 * `omp.app.shell` (`term.role` of the inspector's `shell` or notice `canvas`
 * node): the bash visualizer inspector in the terminal (`term.inspector`).
 * Five header rows (title, view, layer states, key help, playback with the
 * replay clock), the presentation rows scrolled into the space left, then —
 * when a node is selected — a dim `Selected details a–b/n` line over a
 * scrolling pane at most a third of the screen tall. Every row is cut at the
 * width. Without a presentation: the notice.
 */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { SHELL_VIZ_LAYERS, type ShellVisualizerModel } from "../../../apps/shell-visualizer/model";
import { shellVizRows, shellVizText } from "../../tools/shell-viz";

/** Terminal role of the inspector node. */
export const INSPECTOR_ROLE = "omp.app.shell";

/** What the inspector shows without a presentation. */
export function unavailableRows(): string[] {
	return [t("cli.commands.shell_visualizer.unavailable"), t("cli.commands.shell_visualizer.close")];
}

export function inspectorTitle(): string {
	return t("cli.commands.shell_visualizer.title", { close: t("cli.commands.shell_visualizer.close") });
}

/** The selected node's detail lines: row detail, segment tips and expansions, variables, effects. */
function detailLines(presentation: ShellVizPresentation): string[] {
	const prefs = presentation.preferences;
	const selected = presentation.rows.find(
		row => row.node === prefs.selectedNode || row.segments.some(segment => segment.node === prefs.selectedNode),
	);
	if (!selected) return [];
	const lines: string[] = [];
	if (selected.detail) lines.push(shellVizText(selected.detail));
	for (const segment of selected.segments) {
		if (segment.tip) lines.push(shellVizText(segment.tip));
		const node = segment.node ?? selected.node;
		if (segment.expanded && node !== undefined && prefs.expandedNodes.includes(node)) {
			lines.push(...segment.expanded.split("\n").map(shellVizText));
		}
	}
	for (const variable of selected.annotations ?? []) {
		const truncated =
			variable.fullLength !== undefined && variable.fullLength > Buffer.byteLength(variable.value, "utf8")
				? t("cli.commands.shell_visualizer.truncated_value", { bytes: variable.fullLength })
				: "";
		lines.push(
			`${shellVizText(variable.name)} = ${shellVizText(JSON.stringify(variable.value))}${variable.scope ? ` (${shellVizText(variable.scope)})` : ""}${truncated}`,
		);
	}
	for (const effect of selected.effects) lines.push(`${shellVizText(effect.label)}: ${shellVizText(effect.why)}`);
	return lines;
}

/** The inspector's rows at `width` (clamps the model's scroll positions). */
export function inspectorRows(model: ShellVisualizerModel, theme: Theme, width: number): string[] {
	const presentation = model.presentation();
	if (!presentation) return unavailableRows().map(line => truncate(line, width));
	const prefs = presentation.preferences;
	const timeline = presentation.timeline;
	const raw = t("cli.commands.shell_visualizer.raw");
	const pseudo = t("cli.commands.shell_visualizer.pseudo");
	const on = t("cli.commands.shell_visualizer.on");
	const off = t("cli.commands.shell_visualizer.off");
	const header = [
		theme.style("strong", inspectorTitle()) + uiProvenanceSuffix("features", "shell-visualizer", true),
		`v  ${raw} ↔ ${pseudo}  ·  ${prefs.view === "pseudo" ? pseudo : raw}`,
		SHELL_VIZ_LAYERS.map(
			layer => t(`cli.commands.shell_visualizer.layer.${layer}`) + ":" + (prefs.layers[layer] ? on : off),
		).join("  "),
		t("cli.commands.shell_visualizer.controls", { split: prefs.split ? on : off }),
		t("cli.commands.shell_visualizer.playback", {
			action: t(prefs.playing ? "cli.commands.shell_visualizer.pause" : "cli.commands.shell_visualizer.play"),
			speed: prefs.speed,
			elapsed: formatDuration(timeline.elapsedNs / 1_000_000),
			duration: formatDuration(timeline.durationNs / 1_000_000),
		}),
	];
	const body = shellVizRows(presentation, theme, width);
	const detail = detailLines(presentation).flatMap(line => wrap(line, Math.max(1, width)));
	const height = Math.max(8, model.host.height());
	const detailHeight = Math.min(detail.length, Math.floor(height / 3));
	model.detailScroll = Math.max(0, Math.min(model.detailScroll, detail.length - detailHeight));
	const available = Math.max(1, height - header.length - detailHeight - (detailHeight ? 1 : 0));
	model.scroll = Math.max(0, Math.min(model.scroll, body.length - available));
	const rows = [...header, ...body.slice(model.scroll, model.scroll + available)];
	if (detailHeight > 0) {
		const from = model.detailScroll;
		rows.push(
			theme.fg(
				"dim",
				t("cli.commands.shell_visualizer.details", {
					start: from + 1,
					end: from + detailHeight,
					total: detail.length,
				}),
			),
			...detail.slice(from, from + detailHeight),
		);
	}
	return rows.map(line => truncate(line, width));
}

function paintInspector(node: { props(): unknown }, cx: { theme: Theme; width: number }): Block {
	const model = (node.props() as { term?: { inspector?: ShellVisualizerModel } }).term?.inspector;
	return { rows: model ? inspectorRows(model, cx.theme, cx.width) : [] };
}

defineRolePainter("shell", INSPECTOR_ROLE, paintInspector);
defineRolePainter("canvas", INSPECTOR_ROLE, paintInspector);
