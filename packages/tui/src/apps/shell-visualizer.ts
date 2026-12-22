import { t } from "@oh-my-pi/pi-utils/i18n";
import type { ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { matchesKey } from "../keys";
import { col, node, span, text } from "../native/describe";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { formatDuration } from "../render/render-utils";
import { provenanceColor, uiProvenance, uiProvenanceSuffix } from "../theme/provenance";
import { theme } from "../theme/theme";
import type { Component } from "../tui";
import { truncateToWidth, wrapTextWithAnsi } from "../utils";
import { SHELL_VIZ_LAYERS, SHELL_VIZ_VIEWS, shellVizEventAction } from "../tools/shell-trace";
import { renderShellVisualization, shellVizText } from "../tools/shell-viz-render";

/** Focused inspector host; state and replay timers remain owned by the transcript tool call. */
export interface ShellVisualizerHost {
	presentation(): ShellVizPresentation | undefined;
	replayEpoch(): number;
	liveOrigin(): boolean;
	action(value: string): void;
	close(): void;
	requestRender(): void;
	height(): number;
}

/** Keyboard and native inspector for the exact presentation shown in the transcript. */
export class ShellVisualizer implements Component {
	#scroll = 0;
	#detailScroll = 0;
	constructor(readonly host: ShellVisualizerHost) {}
	invalidate(): void {}
	handleInput(data: string): void {
		const presentation = this.host.presentation();
		if (matchesKey(data, "escape") || data === "q") {
			this.host.close();
			return;
		}
		if (!presentation) return;
		const prefs = presentation.preferences;
		const view = Number(data) - 1;
		if (data === "v") {
			this.#scroll = 0;
			this.host.action(`view:${prefs.view === "raw" ? "pseudo" : "raw"}`);
		} else if (/^[1-2]$/.test(data) && SHELL_VIZ_VIEWS[view]) {
			this.#scroll = 0;
			this.host.action(`view:${SHELL_VIZ_VIEWS[view]}`);
		} else if (data === "c") this.host.action("layer:color");
		else if (data === "i") this.host.action("layer:inline");
		else if (data === "d") this.host.action("layer:idioms");
		else if (data === "e") this.host.action("layer:effects");
		else if (data === "u") this.host.action("layer:unwrap");
		else if (data === "s") this.host.action("split");
		else if (data === " ") this.host.action(prefs.playing ? "pause" : "play");
		else if (data === "." || matchesKey(data, "right")) this.host.action("step");
		else if (matchesKey(data, "left")) this.host.action(`seek:${Math.max(0, presentation.timeline.cursor - 1)}`);
		else if (data === "r") this.host.action("reset");
		else if (data === "l") this.host.action("live");
		else if (data === "+" || data === "=") this.host.action(`speed:${prefs.speed < 1 ? 1 : prefs.speed < 2 ? 2 : 4}`);
		else if (data === "-") this.host.action(`speed:${prefs.speed > 2 ? 2 : prefs.speed > 1 ? 1 : 0.5}`);
		else if (matchesKey(data, "home")) this.host.action("seek:0");
		else if (matchesKey(data, "end")) this.host.action(`seek:${presentation.timeline.length}`);
		else if (data === "[") this.#detailScroll = Math.max(0, this.#detailScroll - 1);
		else if (data === "]") this.#detailScroll++;
		else if (matchesKey(data, "pageDown")) this.#scroll += Math.max(1, this.host.height() - 8);
		else if (matchesKey(data, "pageUp"))
			this.#scroll = Math.max(0, this.#scroll - Math.max(1, this.host.height() - 8));
		else if (
			matchesKey(data, "up") ||
			data === "k" ||
			matchesKey(data, "down") ||
			data === "j" ||
			matchesKey(data, "tab")
		) {
			const nodes = [
				...new Set(
					presentation.rows.flatMap(row => [
						...(row.node === undefined ? [] : [row.node]),
						...row.segments.flatMap(segment => (segment.node === undefined ? [] : [segment.node])),
					]),
				),
			];
			const index = nodes.findIndex(node => node === prefs.selectedNode);
			const direction = matchesKey(data, "up") || data === "k" ? -1 : 1;
			const selected = nodes[(index + direction + nodes.length) % nodes.length];
			if (selected !== undefined) {
				this.#detailScroll = 0;
				this.host.action(`select:${selected}`);
			}
		} else if (matchesKey(data, "enter") && prefs.selectedNode !== undefined) {
			this.#detailScroll = 0;
			this.host.action(`expand:${prefs.selectedNode}`);
		}
		this.host.requestRender();
	}
	handleNativeEvent(event: NativeUiEvent): void {
		if (event.type === "action" && event.act === "close") {
			this.host.close();
			return;
		}
		const presentation = this.host.presentation();
		const action = presentation && shellVizEventAction(event, presentation.preferences);
		if (action) this.host.action(action);
	}
	describe(cx: DescribeContext): NativeNode {
		const presentation = this.host.presentation();
		if (presentation && cx.supports("shell")) {
			const close = t("cli.commands.shell_visualizer.close");
			return col([
				text([
					span(t("cli.commands.shell_visualizer.title", { close }), "strong"),
					span(
						uiProvenanceSuffix("features", "shell-visualizer"),
						provenanceColor(uiProvenance("features", "shell-visualizer")),
					),
				]),
				node("shell", {
					presentation,
					lang: "bash",
					inspector: true,
					replayEpoch: this.host.replayEpoch(),
					liveOrigin: this.host.liveOrigin(),
				}),
			]);
		}
		return node("rows", { cols: cx.cols, lines: this.render(cx.cols) });
	}
	render(width: number): string[] {
		const presentation = this.host.presentation();
		const close = t("cli.commands.shell_visualizer.close");
		if (!presentation) return [t("cli.commands.shell_visualizer.unavailable"), close];
		const prefs = presentation.preferences;
		const raw = t("cli.commands.shell_visualizer.raw");
		const pseudo = t("cli.commands.shell_visualizer.pseudo");
		const headings = `v  ${raw} ↔ ${pseudo}  ·  ${prefs.view === "pseudo" ? pseudo : raw}`;
		const on = t("cli.commands.shell_visualizer.on");
		const off = t("cli.commands.shell_visualizer.off");
		const layers = SHELL_VIZ_LAYERS.map(
			layer => `${t(`cli.commands.shell_visualizer.layer.${layer}`)}:${prefs.layers[layer] ? on : off}`,
		).join("  ");
		const header = [
			theme.bold(t("cli.commands.shell_visualizer.title", { close })) +
				uiProvenanceSuffix("features", "shell-visualizer", true),
			headings,
			layers,
			t("cli.commands.shell_visualizer.controls", { split: prefs.split ? on : off }),
			t("cli.commands.shell_visualizer.playback", {
				action: t(prefs.playing ? "cli.commands.shell_visualizer.pause" : "cli.commands.shell_visualizer.play"),
				speed: prefs.speed,
				elapsed: formatDuration(presentation.timeline.elapsedNs / 1_000_000),
				duration: formatDuration(presentation.timeline.durationNs / 1_000_000),
			}),
		];
		const body = renderShellVisualization(presentation, theme, width);
		const selected = presentation.rows.find(
			row => row.node === prefs.selectedNode || row.segments.some(segment => segment.node === prefs.selectedNode),
		);
		const detail: string[] = [];
		if (selected) {
			if (selected.detail) detail.push(shellVizText(selected.detail));
			for (const segment of selected.segments) {
				if (segment.tip) detail.push(shellVizText(segment.tip));
				const node = segment.node ?? selected.node;
				if (segment.expanded && node !== undefined && prefs.expandedNodes.includes(node))
					detail.push(...segment.expanded.split("\n").map(shellVizText));
			}
			for (const variable of selected.annotations ?? []) {
				const scope = variable.scope ? ` (${shellVizText(variable.scope)})` : "";
				const truncated =
					variable.fullLength !== undefined && variable.fullLength > Buffer.byteLength(variable.value, "utf8")
						? t("cli.commands.shell_visualizer.truncated_value", { bytes: variable.fullLength })
						: "";
				detail.push(
					`${shellVizText(variable.name)} = ${shellVizText(JSON.stringify(variable.value))}${scope}${truncated}`,
				);
			}
			for (const effect of selected.effects)
				detail.push(`${shellVizText(effect.label)}: ${shellVizText(effect.why)}`);
		}
		const height = Math.max(8, this.host.height());
		const wrappedDetail = detail.flatMap(line => wrapTextWithAnsi(line, Math.max(1, width)));
		const detailHeight = Math.min(wrappedDetail.length, Math.floor(height / 3));
		this.#detailScroll = Math.max(0, Math.min(this.#detailScroll, wrappedDetail.length - detailHeight));
		const available = Math.max(1, height - header.length - detailHeight - (detailHeight ? 1 : 0));
		this.#scroll = Math.max(0, Math.min(this.#scroll, body.length - available));
		return [
			...header,
			...body.slice(this.#scroll, this.#scroll + available),
			...(detailHeight
				? [
						theme.fg(
							"dim",
							t("cli.commands.shell_visualizer.details", {
								start: this.#detailScroll + 1,
								end: this.#detailScroll + detailHeight,
								total: wrappedDetail.length,
							}),
						),
						...wrappedDetail.slice(this.#detailScroll, this.#detailScroll + detailHeight),
					]
				: []),
		].map(line => truncateToWidth(line, width));
	}
}
