import { afterEach, describe, expect, it } from "bun:test";
import { computed, createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { SYMBOL_PRESET_NAMES } from "@oh-my-pi/pi-tui/theme/schema";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { Composer, ComposerChips, chipLabel } from "../../../src/ui/composer";
import { nativeShell } from "../../helpers/native-shell";
// 2x2 red PNG — real header so the band's dimension probe decodes 2x2.
const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP8z8DwnwEKmBhQAAA9+AQBHYLp7wAAAABJRU5ErkJggg==";

function capabilities(overrides: Partial<TerminalCapabilities> = {}): TerminalCapabilities {
	return {
		truecolor: true,
		colors: 16_777_216,
		synchronizedOutput: true,
		hyperlinks: false,
		images: "kitty",
		kittyKeyboard: true,
		bracketedPaste: true,
		background: null,
		dark: true,
		cell: { w: 10, h: 21 },
		multiplexer: null,
		textSizing: false,
		tsp: false,
		...overrides,
	};
}

const theme = loadThemeSync("dark");
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanups.splice(0)) dispose();
});
function makeBand(placeholders = true) {
	return createRoot(dispose => {
		cleanups.push(dispose);
		const editor = new Composer();
		const node = ComposerChips({ composer: editor });
		if (!isUiNode(node)) throw new Error("expected attachment band");
		const caps = signal(capabilities());
		const images = new TerminalImages({ capabilities: caps, placeholders: () => placeholders });
		const env = staticEnvironment(theme, { images: driverImages(images, caps) });
		const columns = signal(80);
		const paint = computed(() => paintNode(env, node, columns()).rows);
		const band = {
			render(width: number) {
				columns.set(width);
				const rows = paint();
				return images.settle() ? paint() : rows;
			},
		};
		return { editor, band, images };
	});
}
function attach(editor: Composer, kind: "image" | "video" = "image", data = TINY_PNG, mimeType = "image/png") {
	editor.insertAtom(chipLabel(kind, 1), kind === "image" ? "[Image #1]" : "[Video #1]", {
		kind,
		image: { type: "image", data, mimeType },
		link: kind === "video" ? "/tmp/launch.mp4" : "/tmp/picture.png",
	});
}
describe("AttachmentChipsBand", () => {
	it("renders nothing while no attachment is staged", () => {
		const { band } = makeBand();
		expect(band.render(80)).toEqual([]);
	});

	it("renders a 6-row card with the chip token caption and paste line caption", () => {
		const { editor, band } = makeBand();
		editor.insertTextAttachment("line1\nline2\nline3");
		const rows = band.render(80).map(Bun.stripANSI);
		expect(rows).toHaveLength(6);
		expect(rows[0]).toContain(chipLabel("paste", 1));
		expect(rows[5]).toContain("+3 lines");
		// Snippet: leading content rows inside the border rails.
		expect(rows[1]).toContain("line1");
		expect(rows[2]).toContain("line2");
	});

	it("captions a single-line paste with its character count", () => {
		const { editor, band } = makeBand();
		editor.insertTextAttachment("x".repeat(42));
		const rows = band.render(80).map(Bun.stripANSI);
		expect(rows[5]).toContain("42 chars");
	});

	it("hides the card once its inline token is deleted from the buffer", () => {
		const { editor, band } = makeBand();
		editor.insertTextAttachment("line1\nline2");
		expect(band.render(80)).toHaveLength(6);
		editor.setText("no token here");
		expect(band.render(80)).toEqual([]);
	});

	it("captions an image card with probed pixel dimensions and shows both cards side by side", () => {
		const { editor, band } = makeBand();
		attach(editor, "image");
		editor.insertTextAttachment("hello");
		const rows = band.render(80).map(Bun.stripANSI);
		expect(rows).toHaveLength(6);
		expect(rows[0]).toContain(chipLabel("image", 1));
		expect(rows[0]).toContain(chipLabel("paste", 1));
		expect(rows[5]).toContain("2x2");
		expect(rows[5]).toContain("5 chars");
	});

	it("renders a contact-sheet preview under a distinct video chip", () => {
		const { editor, band } = makeBand();
		attach(editor, "video");

		const rows = band.render(80).map(Bun.stripANSI);

		expect(rows.join("")).toContain("\u{10EEEE}");
		expect(rows[0]).toContain(chipLabel("video", 1));
		expect(rows[0]).not.toContain(chipLabel("image", 1));
		expect(rows[5]).toContain("2x2");
	});

	it("omits cards that do not fit the terminal width instead of wrapping", () => {
		const { editor, band } = makeBand();
		editor.insertTextAttachment("first");
		editor.insertTextAttachment("second");
		for (const width of [28, 29]) expect(band.render(width).map(visibleWidth)).toEqual(Array(6).fill(14));
		expect(band.render(30).map(visibleWidth)).toEqual(Array(6).fill(30));
		// 14 cols per card + 2 gap: at width 20 only the first card fits.
		const rows = band.render(20).map(Bun.stripANSI);
		expect(rows[0]).toContain(chipLabel("paste", 1));
		expect(rows[0]).not.toContain(chipLabel("paste", 2));
	});
});

describe("AttachmentChipsBand — Kitty placeholder thumbnails", () => {
	it("keeps every card row exactly card-width so the borders align", () => {
		const { editor, band, images } = makeBand();
		const header = Buffer.from(TINY_PNG, "base64");
		header.writeUInt32BE(560, 16);
		header.writeUInt32BE(502, 20);
		attach(editor, "image", header.toString("base64"));
		const rows = band.render(80);
		expect(rows).toHaveLength(6);
		expect(rows[1]).toContain("\u{10EEEE}");
		expect(images.takeSequences()).toContain("\x1b_Ga=p,U=1");
		for (const row of rows) {
			expect(visibleWidth(row)).toBe(14);
			expect(Bun.stringWidth(Bun.stripANSI(row), { ambiguousIsNarrow: true })).toBe(14);
		}
	});
	it("converts a non-PNG attachment before the Kitty transmit (f=100 accepts only PNG)", async () => {
		const jpeg = await new Bun.Image(Buffer.from(TINY_PNG, "base64")).jpeg().toBase64();
		const { editor, band, images } = makeBand();
		attach(editor, "image", jpeg, "image/jpeg");
		expect(band.render(80)[2]).toContain(theme.symbols.symbol("chip.image"));
		expect(images.takeSequences()).toBe("");
		await images.whenEncoded();
		expect(band.render(80).join("")).toContain("\u{10EEEE}");
		const wire = images.takeSequences();
		expect(wire).toContain("\x1b_Ga=p,U=1");
		expect(wire.match(/a=t,f=100/g)).toHaveLength(1);
		expect(wire).toContain(";iVBOR");
	});
	it("keeps a glyph rather than placing a cursor-moving image inside the border", () => {
		const { editor, band, images } = makeBand(false);
		attach(editor);
		expect(band.render(80)[2]).toContain(theme.symbols.symbol("chip.image"));
		expect(images.takeSequences()).toBe("");
	});
	it("probes a WebP without dimensions in its marker", async () => {
		const data = await new Bun.Image(Buffer.from(TINY_PNG, "base64")).webp().toBase64();
		const { editor, band, images } = makeBand();
		attach(editor, "image", data, "image/webp");
		expect(band.render(80)[5]).toContain("2x2");
		await images.whenEncoded();
		expect(band.render(80).join("")).toContain("\u{10EEEE}");
	});
	it("sends the contact sheet, dimensions and video link to Tern and removes the preview with its token", async () => {
		await using ui = await nativeShell(undefined, { features: ["aside", "settle", "blobs"] });
		const composer = new Composer();
		attach(composer, "video");
		ui.shell.dock.slot("composer").set(() => ComposerChips({ composer }));
		const image = ui.node("image");
		expect(image.p).toMatchObject({ w: 2, h: 2, alt: chipLabel("video", 1), max: { w: "12ch", h: "4lines" } });
		expect(ui.blobs.get(String(image.p.blob))).toEqual(new Uint8Array(Buffer.from(TINY_PNG, "base64")));
		expect(JSON.stringify(ui.tree(ui.node("card").id))).toContain("/tmp/launch.mp4");
		composer.setText("");
		expect(() => ui.node("image")).toThrow("No image");
	});
});
describe("composer token glyphs", () => {
	// Chip glyphs sit inside the editable buffer, so the hardware caret column is computed from
	// their measured width. A text-presentation pictograph (e.g. 🖼 U+1F5BC) measures 1 cell while
	// emoji-rendering terminals draw it 2, leaving the caret one cell behind per chip (#16270).
	it("measure the same width whether or not the terminal renders pictographs as emoji", () => {
		const keys = ["chip.image", "chip.video", "chip.paste", "icon.extensionSkill", "icon.model"] as const;
		for (const preset of SYMBOL_PRESET_NAMES) {
			const symbols = presetSymbols(preset);
			for (const key of keys) {
				const glyph = symbols[key];
				const asEmoji = glyph.replace(/\p{Extended_Pictographic}(?!\uFE0F)/gu, "$&\uFE0F");
				expect({ preset, key, width: visibleWidth(glyph) }).toEqual({
					preset,
					key,
					width: visibleWidth(asEmoji),
				});
			}
		}
	});
});
