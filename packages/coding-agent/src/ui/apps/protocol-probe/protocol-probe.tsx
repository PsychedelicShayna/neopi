/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/debug protocols`: one sample of every special terminal protocol (SGR
 * styling, OSC 8 links, OSC 66 text sizing, inline graphics, the desktop
 * notification) with whether the terminal supports it.
 *
 * The terminal frames the panel between two rules and draws the underline
 * and 24-bit sweep of the styling sample (see the `omp.app.probe` look).
 */
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { textSized } from "@oh-my-pi/pi-tui/text/osc";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { SampleImage } from "../../../modes/view-model/apps/debug/protocol-probe";
import "../../styles/apps/protocol-probe/look";
import { imageLinkTarget } from "../../transcript/image-links";
import { openableImage } from "../../transcript/messages/image";

/** Cells of the truecolor sweep in the styling sample. */
export const TRUECOLOR_CELLS = 32;

const REPO_URL = "https://github.com/can1357/oh-my-pi";
const SIZED_SAMPLE = "Aa Bb 123";

/** What the terminal supports, as the driver probed it. */
export interface ProbeCapabilities {
	readonly hyperlinks: boolean;
	readonly textSizing: boolean;
	readonly trueColor: boolean;
	/** Inline image protocol, or null when images fall back to text. */
	readonly images: "kitty" | "iterm2" | "sixel" | null;
	/** How desktop notifications are delivered. */
	readonly notify?: "osc99" | "osc9" | "bel";
}

export interface ProtocolProbeProps {
	readonly image: SampleImage;
	readonly capabilities: ProbeCapabilities;
	/** The notification was not sent (`PI_NOTIFICATIONS=off`). */
	readonly notificationSuppressed: boolean;
	/** Tern opens a blob copy of the sample image from its menu (the hyperlink policy is not `off`). */
	readonly linkImage?: boolean;
}

function imageLabel(protocol: ProbeCapabilities["images"]): string {
	switch (protocol) {
		case "kitty":
			return t("cli.commands.debug.terminal.kitty_graphics");
		case "iterm2":
			return t("cli.commands.debug.terminal.iterm2_images");
		case "sixel":
			return "Sixel";
		default:
			return t("cli.commands.debug.terminal.graphics_fallback");
	}
}
const NOTIFY_LABELS = { osc99: "OSC 99 (kitty)", osc9: "OSC 9 (iTerm2/WezTerm)", bel: "BEL" } as const;

const support = (on: boolean): TspSpan =>
	on
		? { s: "success", t: t("cli.commands.debug.protocol_probe.supported") }
		: { s: "muted", t: t("cli.commands.debug.protocol_probe.unsupported") };

/** The OSC 66 samples, each followed by the blank rows its scaled glyphs cover. */
function sizedSamples(): string {
	const theme = currentTheme();
	const lines: string[] = [];
	for (const scale of [2, 3] as const) {
		lines.push(`  ${theme.fg("accent", textSized(`${SIZED_SAMPLE} (${scale}x)`, { scale }))}`);
		for (let blank = 1; blank < scale; blank++) lines.push("");
	}
	return lines.join("\n");
}

export function ProtocolProbe(props: ProtocolProbeProps): JSXNode {
	const caps = props.capabilities;
	const image = props.image;
	const blob = registerBlob(Buffer.from(image.base64, "base64"), image.mimeType);
	const alt = `[Image: [${image.mimeType}] ${image.dimensions.widthPx}x${image.dimensions.heightPx}]`;
	const link = (): { href?: string; actions?: { menu: string[] } } =>
		props.linkImage && nativeRendering() ? openableImage(imageLinkTarget(blob)) : {};
	const status = t("cli.commands.debug.protocol_probe.truecolor_status", {
		state: caps.trueColor ? t("cli.commands.debug.protocol_probe.on") : t("cli.commands.debug.protocol_probe.off"),
	});
	const [before, after] = t("cli.commands.debug.protocol_probe.truecolor", {
		swatch: " ".repeat(TRUECOLOR_CELLS),
	}).split("{status}");
	const styling: TspSpan[] = [
		{ s: "muted", t: t("cli.commands.debug.protocol_probe.styling") },
		{ t: "\n  " },
		{ s: "strong", t: t("cli.commands.debug.protocol_probe.bold") },
		{ t: "  " },
		{ s: "em", t: t("cli.commands.debug.protocol_probe.italic") },
		{ t: "  " },
		{ s: "underline", t: t("cli.commands.debug.protocol_probe.underline") },
		{ t: "  " },
		{ s: "del", t: t("cli.commands.debug.protocol_probe.strike") },
		{ t: "  " },
		{ s: "mark", t: t("cli.commands.debug.protocol_probe.inverse") },
		{ t: "  " },
		{ s: "dim", t: t("cli.commands.debug.protocol_probe.dim") },
		{ t: "\n  " },
		{ s: "accent", t: t("cli.commands.debug.protocol_probe.color_accent") },
		{ t: "  " },
		{ s: "success", t: t("cli.commands.debug.protocol_probe.color_success") },
		{ t: "  " },
		{ s: "warning", t: t("cli.commands.debug.protocol_probe.color_warning") },
		{ t: "  " },
		{ s: "error", t: t("cli.commands.debug.protocol_probe.color_error") },
		{ t: `\n${before}` },
		{ s: "muted", t: status },
		{ t: after ?? "" },
	];
	return (
		<col term={{ role: "omp.app.probe" }}>
			<col hidden />
			<text wrap="word" spans={[{ s: "accent strong", t: t("cli.commands.debug.protocol_probe.title") }]} />
			<text wrap="word" spans={styling} term={{ sample: true }} />
			<spacer size="sm" />
			<text
				wrap="word"
				spans={[
					{ s: "muted", t: t("cli.commands.debug.protocol_probe.hyperlinks") },
					{ t: " — " },
					support(caps.hyperlinks),
					{ t: "\n  " },
					{ t: t("cli.commands.debug.protocol_probe.repository"), href: REPO_URL },
				]}
			/>
			<spacer size="sm" />
			<text
				wrap="word"
				spans={[
					{ s: "muted", t: t("cli.commands.debug.protocol_probe.text_sizing") },
					{ t: " — " },
					support(caps.textSizing),
				]}
			/>
			{caps.textSizing ? (
				<ansi text={sizedSamples()} />
			) : (
				<text wrap="word" spans={[{ s: "dim", t: t("cli.commands.debug.protocol_probe.enable_text_sizing") }]} />
			)}
			<spacer size="sm" />
			<text
				wrap="word"
				spans={[
					{ s: "muted", t: t("cli.commands.debug.protocol_probe.graphics") },
					{ t: " — " },
					{ s: "dim", t: imageLabel(caps.images) },
				]}
			/>
			<image
				blob={blob}
				alt={alt}
				w={image.dimensions.widthPx}
				h={image.dimensions.heightPx}
				max={{ w: "20ch", h: "16lines" }}
				href={() => link().href}
				actions={() => link().actions}
			/>
			<spacer size="sm" />
			<text
				wrap="word"
				spans={[
					{ s: "muted", t: t("cli.commands.debug.protocol_probe.notification") },
					{ t: " (" },
					{ s: "dim", t: NOTIFY_LABELS[caps.notify ?? "bel"] },
					{ t: ") — " },
					props.notificationSuppressed
						? { s: "warning", t: t("cli.commands.debug.protocol_probe.notification_suppressed") }
						: { s: "success", t: t("cli.commands.debug.protocol_probe.notification_sent") },
				]}
			/>
			<col hidden />
		</col>
	);
}
