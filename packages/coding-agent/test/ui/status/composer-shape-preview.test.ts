import { setNativeRenderingForTest } from "@oh-my-pi/pi-tui";
import { afterAll, beforeAll, expect, it } from "bun:test";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { provenanceGlyph, uiProvenance } from "@oh-my-pi/pi-tui/theme/provenance";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { describeTree, corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { createSurface } from "@oh-my-pi/pi-tui/surface";
import { Settings } from "../../../src/config/settings";
import { createSettingsHost } from "../../../src/config/settings-ui";
import { SettingsWindow } from "../../../src/ui/overlays/settings/settings";
import { composerShape, registerComposerShape } from "../../../src/ui/styles/composer/shapes";
import { composerShapePreviewRows, type PreviewStatus } from "../../../src/ui/styles/overlays/composer-shape-preview";
import { initTheme } from "../../../src/ui/theme/service";
import { printRows } from "../../../src/ui/print-rows";
import { mountOverlay } from "../../helpers/overlay-terminal";
import "../../../src/modes/settings";
/**
 * `overlays/composer-shape-preview` corpus: every composer shape's chrome
 * with and without a status line. The capture's status stand-in names what
 * the shape asked for (`top omp 74`, `band omp`, `chip omp`, `bar left omp 80`),
 * so the stages pin where each shape attaches the status and at what width.
 */
import { jsx, signal } from "@oh-my-pi/pi-tui";
import { ComposerShapePreview, PREVIEW_TITLE } from "../../../src/ui/overlays/composer-shape-preview";
import type { StatusChrome } from "../../../src/ui/status/status-line";
import "../../../src/ui/styles/composer";
import "../../../src/ui/styles/overlays/composer-shape-preview";
import { stagedSuite } from "./corpus-suite";

/** The capture's status stand-in. */
const STAND_IN: StatusChrome = {
	composerStatus(_cx, attachment, width) {
		const t = PREVIEW_TITLE;
		if (attachment === "top-border")
			return { content: `top ${t} ${width}`, width: 8 + String(width).length + t.length };
		if (attachment === "top-band") return { content: `band ${t}`, width: 5 + t.length };
		return { content: `chip ${t}`, width: 5 + t.length };
	},
	bottomBar: (_cx, groups, width) => `bar ${groups} ${PREVIEW_TITLE} ${width}`,
};

stagedSuite("overlays/composer-shape-preview", corpusCase => {
	const withStatus = corpusCase.case === "status";
	const shape = signal(withStatus ? "box" : "band");
	return {
		tree: jsx(ComposerShapePreview, { shape, ...(withStatus ? { status: STAND_IN } : {}) }),
		step(label) {
			if (label === "same") return;
			if (label === "unknown") return shape.set("nope");
			const match = /^shape (\w+)$/.exec(label);
			if (!match) throw new Error(`composer-shape-preview: unknown stage ${label}`);
			shape.set(match[1]!);
		},
	};
});

const previous = currentTheme();
beforeAll(() => initTheme());
afterAll(() => setCurrentTheme(previous));
const dark = loadThemeSync("dark");
function preview(id: string, width: number, status?: PreviewStatus) {
	return composerShapePreviewRows(dark, id, width, status);
}
function chooser() {
	const settings = createSettingsHost(Settings.isolated({ "composer.shape": "band" }), "session");
	const term = mountOverlay(
		() =>
			SettingsWindow({
				context: { settings, availableThemes: [], providers: [], availableThinkingLevels: [] },
				callbacks: { onChange() {}, onCancel() {} },
			}),
		{ columns: 150, rows: 45, focusKind: "prefs" },
	);
	const root = term.surface.layer()[0]!;
	const options = () => {
		const control = (root.props() as TspPrefsProps).sections
			.flatMap(section => section.rows)
			.find(row => row.id === "composer.shape")?.control;
		if (control?.k !== "choice") throw Error("missing composer chooser");
		return control.options;
	};
	return { term, root, options, settings };
}
it("keeps the option label plain and styles only the bronze glyph in previews", () => {
	const { term, root, options, settings } = chooser();
	const surface = createSurface(() => ({ main: ComposerShapePreview({ shape: () => "band" }) }));
	try {
		const band = composerShape("band");
		const mark = provenanceGlyph("bronze");
		expect(uiProvenance("composerShapes", "band")).toBe("bronze");
		expect(band.label).not.toContain(mark);
		expect(Bun.stripANSI(band.label!)).toBe(band.label!);
		expect(printRows(() => ComposerShapePreview({ shape: () => "band" }), 80).join("\n")).toContain(
			currentTheme().fg("provenanceBronze", mark),
		);
		expect(describeTree(surface.main()[0]!, corpusEnvironment("dark"), 80)).toMatchObject({
			c: expect.arrayContaining([
				expect.objectContaining({
					k: "text",
					p: expect.objectContaining({
						spans: expect.arrayContaining([
							{ t: band.label, s: "strong" },
							{ t: " " + mark, s: "provenanceBronze" },
						]),
					}),
				}),
			]),
		});
		root.handlers.onActivate!("composer.shape", { type: "activate", key: "", item: "composer.shape" });
		term.render();
		const bronze = currentTheme().fg("provenanceBronze", mark);
		expect(term.rows().some(row => row.includes(composerShape("box").label!) && row.includes(bronze))).toBe(true);
		setNativeRenderingForTest(true);
		try {
			expect(options().find(option => option.value === "box")?.label).toBe(composerShape("box").label + " " + mark);
		} finally {
			setNativeRenderingForTest(false);
		}
		term.press("down");
		term.press("enter");
		expect(settings.get("composer.shape")).toBe("box");
	} finally {
		term.dispose();
		surface.dispose();
	}
});
it("resolves transparent preview text away from the terminal default", () => {
	const box = composerShapePreviewRows(loadThemeSync("light"), "box", 80).join("\n");
	expect(box).not.toContain("\x1b[39mAsk anything");
	expect(box).toMatch(/\x1b\[38[;0-9]*mAsk anything/);
});
it("borrows status rows from the live status source per shape layout", () => {
	const status: PreviewStatus = {
		top: attachment => {
			const content = attachment === "top-band" ? "BAND" : attachment === "top-border" ? "TOPBAR" : "CHIP";
			return { content, width: content.length };
		},
		bottom: groups => "BOTTOM-" + groups.toUpperCase(),
	};
	const box = preview("box", 80, status).join("\n");
	expect(box).toContain("TOPBAR"); // embedded in the top border
	expect(box).not.toContain("BOTTOM"); // box has no standalone bottom bar
	const band = preview("band", 80, status).join("\n");
	expect(band).toContain("BAND"); // flush band row above the prompt
	expect(band).not.toContain("BOTTOM"); // the band replaces the bottom bar

	const claude = preview("claude", 80, status).join("\n");
	expect(claude).toContain("CHIP"); // right group chips onto the top rule
	expect(claude).toContain("BOTTOM-LEFT"); // left group only on the bottom bar

	const rule = preview("rule", 80, status);
	expect(rule.join("\n")).toContain("CHIP");
	expect(rule.join("\n")).toContain("BOTTOM-LEFT");
	expect(rule[rule.length - 2]).toBe(""); // spacer row: rule has no bottom chrome

	const pi = preview("pi", 80, status);
	expect(pi.join("\n")).not.toContain("CHIP");
	expect(pi.join("\n")).toContain("BOTTOM-FULL"); // both groups on the bottom bar
	expect(pi[pi.length - 2]).not.toBe(""); // bottom rule already separates the bar

	const borderless = preview("borderless", 80, status).join("\n");
	expect(borderless).toContain("BOTTOM-FULL");

	for (const shape of ["field", "rail"]) {
		const rendered = preview(shape, 80, status);
		expect(rendered.join("\n")).not.toContain("CHIP");
		expect(rendered.join("\n")).toContain("BOTTOM-FULL");
		expect(rendered[rendered.length - 2]).toBe(""); // spacer row before the bar
	}
});
it("installs and removes an extension shape in settings and the preview", () => {
	const dispose = registerComposerShape({
		id: "extension-dock",
		label: "Extension Dock",
		description: "Custom extension composer",
		sideBorders: false,
		bottomBar: "full",
		gutter: "EXT ",
		paddingX: 0,
		sideWidth: () => 0,
		top: cx => cx.border("=".repeat(cx.width)),
		row: cx => [cx.gutter + cx.text + cx.pad],
	});
	try {
		const h = chooser();
		try {
			expect(h.options().at(-1)).toEqual({
				value: "extension-dock",
				label: "Extension Dock",
				detail: "Custom extension composer",
			});
			const rendered = printRows(() => ComposerShapePreview({ shape: () => "extension-dock" }), 76).join("\n");
			expect(rendered).toContain("=".repeat(76));
			expect(rendered).toContain("EXT ");
			expect(rendered).toContain("Ask anything");
		} finally {
			h.term.dispose();
		}
	} finally {
		dispose();
	}
	const h = chooser();
	try {
		expect(h.options().some(option => option.value === "extension-dock")).toBe(false);
	} finally {
		h.term.dispose();
	}
});
it("uses the full overlay width instead of clipping the status band (#12500)", () => {
	const [band] = preview("band", 200, {
		top: (_, width) => ({ content: " ".repeat(width - 6) + "STATUS", width }),
		bottom: () => "",
	});
	expect(visibleWidth(band!)).toBe(200);
	expect(band).toEndWith("STATUS");
});

for (const [path, tier] of [
	["tui.renderEmbeds", "gold"],
	["tui.motion", "silver"],
	["computer.takeover", "bronze"],
	["update.channel", "bronze"],
	["update.auto", "silver"],
	["symbolBrandGlyph", "stable"],
	["irc.operator.directMessages", "nightly"],
	["settings.defaultScope", "nightly"],
	["language", "nightly"],
] as const) {
	it("keeps provenance separate from the searchable Settings name: " + path, () => {
		const { term, settings, root } = chooser();
		try {
			const entry = settings.entries.find(item => item.path === path)!;
			const label = entry.ui!.label;
			const mark = provenanceGlyph(tier);
			const color = (
				{
					gold: "provenanceGold",
					silver: "provenanceSilver",
					bronze: "provenanceBronze",
					stable: "success",
					nightly: "provenancePurple",
				} as const
			)[tier];
			term.press("/");
			term.type(label);
			term.press("enter");
			term.render();
			expect(
				term
					.rows()
					.filter(row => Bun.stripANSI(row).includes(label))
					.join("\n"),
			).toContain(currentTheme().fg(color, mark));
			setNativeRenderingForTest(true);
			try {
				expect(
					(root.props() as TspPrefsProps).sections.flatMap(s => s.rows).find(row => row.id === path)?.label,
				).toBe(label + " " + mark);
			} finally {
				setNativeRenderingForTest(false);
			}
		} finally {
			term.dispose();
		}
	});
}
