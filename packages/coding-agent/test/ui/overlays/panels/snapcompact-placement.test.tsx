/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it, test } from "bun:test";
import { createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { SnapcompactSamples, SnapcompactShapePreview } from "../../../../src/ui/overlays/panels/snapcompact-shape-preview";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import type { TspImageProps, TspTextProps } from "@oh-my-pi/pi-wire";
import type { ShapeTarget } from "@oh-my-pi/snapcompact";

function capabilities(overrides: Partial<TerminalCapabilities> = {}): TerminalCapabilities {
	return {
		truecolor: true,
		colors: 16_777_216,
		emoji: CONSERVATIVE_EMOJI,
		styledUnderlines: false,
		italics: true,
		synchronizedOutput: true,
		hyperlinks: false,
		images: "kitty",
		kittyKeyboard: true,
		bracketedPaste: true,
		background: null,
		dark: true,
		cell: { w: 10, h: 20 },
		cellAspect: null,
		glyphs: false,
		multiplexer: null,
		textSizing: false,
		tsp: false,
		...overrides,
	};
}
test("a real sample paints placeholder cells only when supported", async () => {
	const samples = new SnapcompactSamples();
	const caps = signal(capabilities());
	const placeholders = signal(false);
	const images = new TerminalImages({ capabilities: caps, placeholders });
	const env = staticEnvironment(loadThemeSync("dark"), { images: driverImages(images, caps) });
	const { node, dispose } = createRoot(dispose => ({ dispose, node: <SnapcompactShapePreview samples={samples} value={() => "5x8-bw"} graphics /> }));
	try {
		if (!isUiNode(node)) throw new Error("expected preview");
		const paint = () => createRoot(end => { try { return paintNode(env, node, 80).rows.join("\n"); } finally { end(); } });
		paint(); await samples.settled();
		expect(paint()).toContain("Kitty");
		placeholders.set(true);
		expect(paint()).toContain("\u{10EEEE}");
	} finally { dispose(); }
});

/** Cursor fits Claude images into 1024×1024, so every variant's frame is capped there. */
const CURSOR_CLAUDE: ShapeTarget = { provider: "cursor", api: "cursor-agent", id: "claude-opus-5-high" };

function preview(model: ShapeTarget) {
	return { model, samples: new SnapcompactSamples() };
}

async function show({ model, samples }: ReturnType<typeof preview>, value: string) {
	const { node, dispose } = createRoot(dispose => ({
		dispose,
		node: <SnapcompactShapePreview model={model} samples={samples} value={() => value} graphics />,
	}));
	try {
		if (!isUiNode(node)) throw new Error("expected preview");
		node.children();
		await samples.settled();
		const [caption, image] = node.children();
		if (!caption || image?.kind !== "image") throw new Error(`no ${value} sample`);
		const { blob } = image.props() as TspImageProps;
		const png = blob && getBlob(blob)?.bytes;
		if (!png) throw new Error(`no ${value} sample bytes`);
		return { caption: (caption.props() as TspTextProps).spans?.map(span => span.t).join(""), png };
	} finally { dispose(); }
}

describe("snapcompact shape preview", () => {
	it("names each variant, not the frame edge, when the host caps frames", async () => {
		const cursor = preview(CURSOR_CLAUDE);
		const auto = await show(cursor, "auto");
		// 11on16 at Cursor's 1024px edge: 1024/11 × 1024/16 cells, (1024/28)² tokens.
		expect(auto.caption).toContain("· auto → 11on16-bw · full frame 93×64 cells");
		expect(auto.caption).toContain("≈ 1.4k tokens");
		for (const variant of ["11on16-bw", "silver16-bw", "8on22-bw", "5x8-bw", "doc-8on16-bw"]) {
			expect((await show(cursor, variant)).caption).toContain(`· ${variant} · full frame`);
		}
		expect((await show(cursor, "silver16-bw")).caption).toContain("full frame 64×64 cells");
	});

	it("names auto's geometry on a model line that widens the frame", async () => {
		const opus = preview({ provider: "anthropic", api: "anthropic-messages", id: "claude-opus-5" });
		expect((await show(opus, "auto")).caption).toContain("· auto → 11on16-bw · full frame 175×120 cells");
	});

	it("renders a separate sample for each variant", async () => {
		const cursor = preview(CURSOR_CLAUDE);
		const tracked = await show(cursor, "11on16-bw");
		const silver = await show(cursor, "silver16-bw");
		expect(Buffer.from(silver.png).equals(Buffer.from(tracked.png))).toBe(false);
		// auto resolves to 11on16-bw here, so it shares that sample.
		expect(Buffer.from((await show(cursor, "auto")).png).equals(Buffer.from(tracked.png))).toBe(true);
	});
});
