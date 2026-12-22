import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../src/ui/theme/service";
import {
	extractImagePastePathsFromText,
	extractImagePathFromText,
	extractPastePathsFromText,
} from "../src/modes/view-model/prompt/custom-editor";
import { Settings } from "../src/config/settings";
import { InputController } from "../src/modes/controllers/input-controller";
import { getDefaultPasteImageKeys } from "../src/config/keybindings/app-keybindings";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";
const previous = currentTheme();
beforeAll(() => initTheme());
afterAll(() => setCurrentTheme(previous));
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const dispose of cleanups.splice(0)) dispose();
	vi.restoreAllMocks();
});
function pasteText(text: string) {
	const events = decodeInput("\x1b[200~" + text + "\x1b[201~");
	expect(events).toHaveLength(1);
	const event = events[0]!;
	if (event.type !== "paste") throw Error("not a bracketed paste");
	return event.paste.text;
}
function setup(threshold = 100) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({ "paste.largeMenuThreshold": threshold }),
		session: { prewarmModelConnection() {} },
		keybindings: KeybindingsManager.inMemory({ "app.clipboard.pasteImage": getDefaultPasteImageKeys("darwin") }),
	});
	const controller = new InputController(ctx);
	controller.setupKeyHandlers();
	const term = attachTerminal(ctx);
	cleanups.push(() => term.dispose());
	const attached: string[] = [];
	vi.spyOn(controller, "handleImagePathPaste").mockImplementation(async path => {
		attached.push(path);
	});
	return { ctx, controller, attached, paste: (text: string) => term.paste(pasteText(text)) };
}
describe("extractImagePathFromText (issue #3506)", () => {
	it("returns the path when the text is a single image or video file path", () => {
		expect(extractImagePathFromText("/tmp/screenshot.png")).toBe("/tmp/screenshot.png");
		expect(extractImagePathFromText("/Users/me/Pictures/photo.jpeg")).toBe("/Users/me/Pictures/photo.jpeg");
		expect(extractImagePathFromText("C:\\Users\\me\\img.gif")).toBe("C:\\Users\\me\\img.gif");
		expect(extractImagePathFromText("/Users/me/Movies/launch.mp4")).toBe("/Users/me/Movies/launch.mp4");
	});

	it("ignores surrounding whitespace from a clipboard read", () => {
		expect(extractImagePathFromText("  /tmp/photo.webp\n")).toBe("/tmp/photo.webp");
	});

	it("returns undefined for a bare filename (no explicit directory)", () => {
		// Mirrors the bracketed-paste contract: a bare `.png` filename is
		// almost always a project-relative reference the user wants as text,
		// not a clipboard-anchored attachment.
		expect(extractImagePathFromText("icon.png")).toBeUndefined();
	});

	it("returns undefined for non-image extensions", () => {
		expect(extractImagePathFromText("/tmp/report.csv")).toBeUndefined();
		expect(extractImagePathFromText("/tmp/notes.txt")).toBeUndefined();
	});

	it("returns undefined when the text contains anything beyond a single path", () => {
		expect(extractImagePathFromText("see /tmp/screenshot.png")).toBeUndefined();
		expect(extractImagePathFromText("/tmp/a.png /tmp/b.png")).toBeUndefined();
	});

	it("returns undefined for empty/whitespace-only input", () => {
		expect(extractImagePathFromText("")).toBeUndefined();
		expect(extractImagePathFromText("   ")).toBeUndefined();
	});

	it("decodes a `file://` URL to its filesystem path", () => {
		expect(extractImagePathFromText("file:///Users/me/Pictures/photo.png")).toBe("/Users/me/Pictures/photo.png");
	});

	it("recovers a single anchored image path containing unescaped spaces (macOS screenshot name)", () => {
		const macScreenshot = "/Users/me/Desktop/Screenshot 2026-06-25 at 1.23.45 PM.png";
		expect(extractImagePathFromText(macScreenshot)).toBe(macScreenshot);
		expect(extractImagePathFromText("~/Pictures/Cleanshot 2026-06-25 at 12.00.png")).toBe(
			"~/Pictures/Cleanshot 2026-06-25 at 12.00.png",
		);
		expect(extractImagePathFromText("C:\\Users\\me\\My Pictures\\img with space.jpg")).toBe(
			"C:\\Users\\me\\My Pictures\\img with space.jpg",
		);
	});

	it("returns undefined for two spaced paths the splitter could not separate", () => {
		// Only the whole-text pass survives the splitter here, and it must not
		// fuse the pair into one path the loader can never resolve.
		expect(extractImagePathFromText("/tmp/a.png /tmp/b shot.png")).toBeUndefined();
	});

	it("does not hijack prose that happens to contain a path-shaped fragment", () => {
		// The whole-text branch is gated on ABSOLUTE_PATH_PREFIX_REGEX, so a
		// non-anchored prefix ("see ...") never triggers it.
		expect(extractImagePathFromText("see /Users/me/Desktop/Screenshot 1.png")).toBeUndefined();
	});
});

describe("extractPastePathsFromText", () => {
	it("delegates to the same logic the bracketed variant uses for path detection", () => {
		expect(extractPastePathsFromText("/tmp/a.png /tmp/b.png")).toEqual(["/tmp/a.png", "/tmp/b.png"]);
		expect(extractPastePathsFromText("just text")).toBeUndefined();
	});
});

describe("extractImagePastePathsFromText (issue #6578)", () => {
	const MAC_SCREENSHOT =
		"/var/folders/xx/T/TemporaryItems/NSIRD_screencaptureui_ab/Screenshot 2026-07-24 at 1.55.12 PM.png";
	const WINDOWS_SPACED = "C:\\Users\\me\\My Pictures\\shot 1.png";

	// Every case must resolve identically on the stripped-marker route
	// (assembled pastes) and the bracketed route, since the latter now
	// delegates to the former.
	const cases: { name: string; text: string; expected: string[] | undefined }[] = [
		{ name: "a macOS screenshot path with unescaped spaces", text: MAC_SCREENSHOT, expected: [MAC_SCREENSHOT] },
		{ name: "a Windows drive path with unescaped spaces", text: WINDOWS_SPACED, expected: [WINDOWS_SPACED] },
		{
			name: "a home-anchored path with unescaped spaces",
			text: "~/Pictures/Cleanshot 2026-07-24 at 12.00.png",
			expected: ["~/Pictures/Cleanshot 2026-07-24 at 12.00.png"],
		},
		{
			name: "a shell-escaped spaced path",
			text: "/tmp/My\\ Photos/shot\\ 1.png",
			expected: ["/tmp/My Photos/shot 1.png"],
		},
		{
			name: "a double-quoted spaced path",
			text: '"/tmp/My Photos/shot 1.png"',
			expected: ["/tmp/My Photos/shot 1.png"],
		},
		{ name: "a spaced path with a non-image extension", text: "/tmp/my report 2026.csv", expected: undefined },
		{
			// Ends in a real image extension, so only the absolute-prefix
			// anchor keeps the whole-text fallback from swallowing the prose.
			name: "prose ending in a path-shaped fragment",
			text: "see /Users/me/Desktop/Screen Shot 1.png",
			expected: undefined,
		},
		{
			name: "two spaced image paths on separate lines",
			text: "/tmp/a shot.png\n/tmp/b shot.png",
			expected: undefined,
		},
		{
			name: "a bare spaced filename with no leading separator",
			text: "Screenshot 2026-07-24 at 1.55.12 PM.png",
			expected: undefined,
		},
		{
			name: "two POSIX paths dragged together when one has unescaped spaces",
			text: "/tmp/a.png /tmp/b shot.png",
			expected: undefined,
		},
		{
			name: "two macOS screenshots dragged together",
			text: `${MAC_SCREENSHOT} /var/folders/xx/T/TemporaryItems/NSIRD_screencaptureui_ab/Screenshot 2026-07-24 at 1.56.00 PM.png`,
			expected: undefined,
		},
		{
			name: "two home-anchored paths with unescaped spaces",
			text: "~/a.png ~/Pictures/b shot.png",
			expected: undefined,
		},
		{
			name: "two Windows drive paths with unescaped spaces",
			text: `C:\\Users\\me\\a.png ${WINDOWS_SPACED}`,
			expected: undefined,
		},
		{
			name: "two `file://` URLs with unescaped spaces",
			text: "file:///tmp/a.png file:///tmp/b shot.png",
			expected: undefined,
		},
		{
			name: "two UNC paths with unescaped spaces",
			text: "\\\\srv\\share\\a.png \\\\srv\\share\\b shot.png",
			expected: undefined,
		},
		{
			name: "a tab-separated pair of dragged paths",
			text: "/tmp/a.png\t/tmp/b shot.png",
			expected: undefined,
		},
		{
			name: "an absolute path followed by a dot-relative path with unescaped spaces",
			text: "/tmp/a.png ./b shot.png",
			expected: undefined,
		},
		{
			name: "an absolute path followed by a parent-relative path with unescaped spaces",
			text: "/tmp/a.png ../pics/b shot.png",
			expected: undefined,
		},
		{
			name: "a Windows drive path followed by a dot-relative path with unescaped spaces",
			text: "C:\\Users\\me\\a.png .\\b shot.png",
			expected: undefined,
		},
		{
			// The interior `Photos/shot` token after an unescaped space is the
			// shape of a spaced directory name, not of a second dragged path —
			// this is why bare relatives are not multi-path anchors.
			name: "a single path with an unescaped spaced directory name",
			text: "/Users/me/My Photos/shot 1.png",
			expected: ["/Users/me/My Photos/shot 1.png"],
		},
		{
			// The escape asserts the space belongs to the path, so the `/sub`
			// that follows is a component rather than a second drag payload.
			name: "a path whose escaped space precedes a slash-led component",
			text: "/tmp/odd dir\\ /sub/a b.png",
			expected: ["/tmp/odd dir /sub/a b.png"],
		},
		{
			// Splitter-success path: both segments are explicit, so the
			// whole-text pass never runs and the pair still attaches as two.
			name: "two explicit image paths the splitter can separate",
			text: "/tmp/a.png /tmp/b.png",
			expected: ["/tmp/a.png", "/tmp/b.png"],
		},
	];

	for (const { name, text, expected } of cases) {
		it(`${expected ? "recovers" : "rejects"} ${name} on both paste routes`, () => {
			expect(extractImagePastePathsFromText(text)).toEqual(expected);
			expect(extractImagePastePathsFromText(pasteText(text))).toEqual(expected);
		});
	}
});

describe("bracketed path paste through the shell", () => {
	for (const [text, expected] of [
		["icon-photo-default.png", undefined],
		["api/file/icon/867d45144217eec6d3c5805fd5a2d548.png", undefined],
		["/tmp/report.csv", undefined],
		["/tmp/icon-photo-default.png", "/tmp/icon-photo-default.png"],
		["C:\\Users\\me\\icon-photo-default.png", "C:\\Users\\me\\icon-photo-default.png"],
		["./images/icon-photo-default.png", "./images/icon-photo-default.png"],
		["\\~/Pictures/image.png", "~/Pictures/image.png"],
		["C:\\~\\capture.png", "C:\\~\\capture.png"],
		["/Users/me/Movies/launch cut.mp4", "/Users/me/Movies/launch cut.mp4"],
		["file:///Users/me/Pictures/photo.png", "/Users/me/Pictures/photo.png"],
		["file:///Users/me/My%20Pictures/photo.png", "/Users/me/My Pictures/photo.png"],
		[
			"/Users/me/Desktop/Screenshot 2026-07-24 at 1.55.12 PM.png",
			"/Users/me/Desktop/Screenshot 2026-07-24 at 1.55.12 PM.png",
		],
		[
			"/Users/me/Desktop/Screenshot 2026-07-24 at 1.55.12 PM.png /Users/me/Desktop/Screenshot 2026-07-24 at 1.56.00 PM.png",
			undefined,
		],
	] as const) {
		it((expected ? "attaches " : "keeps literal ") + text, () => {
			const h = setup();
			h.paste(text);
			expect(h.attached).toEqual(expected ? [expected] : []);
			expect(h.ctx.composer.text()).toBe(expected ? "" : text);
			expect(extractImagePathFromText(text)).toBe(expected);
		});
	}
	it("distinguishes a non-image path from a media attachment", () => {
		expect(extractPastePathsFromText(pasteText("/tmp/report.csv"))).toEqual(["/tmp/report.csv"]);
		expect(extractImagePastePathsFromText(pasteText("/tmp/report.csv"))).toBeUndefined();
	});
	it("routes Ghostty Cmd+V through the macOS paste default", () => {
		const { ctx, controller } = setup();
		const paste = vi.spyOn(controller, "handleImagePaste").mockResolvedValue(true);
		for (const event of decodeInput("\x1b[118;9u", { kitty: true })) ctx.shell.input(event);
		expect(paste).toHaveBeenCalledTimes(1);
		expect(ctx.composer.text()).toBe("");
	});
});

it("cleans the staged large paste before the controller attaches it and the composer submits it", () => {
	const { ctx, paste } = setup();
	const sent: string[] = [];
	ctx.composer.onSubmit = text => {
		sent.push(text);
	};
	const prefix = Array.from({ length: 11 }, (_, i) => `row ${i}`).join("\n");
	paste(`${prefix}\x07\x00\x1b[106;5u${"화면".normalize("NFD")}`);
	expect(ctx.composer.chips().map(chip => chip.data.type)).toEqual(["paste"]);
	expect(ctx.composer.expandedText()).toBe(`${prefix}\n화면 `);
	ctx.composer.submit();
	expect(sent).toEqual([`${prefix}\n화면 `]);
});

describe("controller paste gate", () => {
	const payload = Array.from({ length: 1200 }, (_, i) => `line ${i + 1}`).join("\n");
	it("lets a paste handler intercept a marker-sized paste, suppressing the default marker", () => {
		const { ctx, paste } = setup(0);
		const gate = vi.fn((_text: string) => true);
		ctx.composer.addPasteHandler(event => gate(event.text));
		paste(payload);
		expect(gate).toHaveBeenCalledWith(payload);
		expect(ctx.composer.text()).toBe("");
	});
	it("falls back to the default marker when a paste handler declines", () => {
		const { ctx, paste } = setup(0);
		const gate = vi.fn((_text: string) => false);
		ctx.composer.addPasteHandler(event => gate(event.text));
		paste(payload);
		expect(gate).toHaveBeenCalledWith(payload);
		expect(ctx.composer.text()).toBe("[Paste #1, +1200 lines]");
		expect(ctx.composer.expandedText()).toBe(payload);
	});
	it("does not call onLargePaste for a sub-marker paste", () => {
		const { ctx, controller, paste } = setup(0);
		const gate = vi.spyOn(controller, "handleLargePaste");
		paste("just a short paste");
		expect(gate).not.toHaveBeenCalled();
		expect(ctx.composer.text()).toBe("just a short paste");
	});
});
it("moves cursor to message boundaries", async () => {
	const { ctx, controller } = setup();
	const source = controller.createAutocompleteProvider([], process.cwd());
	const draft = "first line\nsecond line\nthird";
	ctx.composer.setText(draft);
	const result = await source.getSuggestions(["#"], 0, 1);
	if (!result) throw Error("no prompt actions");
	for (const [action, offset] of [
		["start", 0],
		["end", draft.length],
	] as const) {
		const item = result.items.find(x => "actionId" in x && x.actionId === `cursor-message-${action}`);
		if (!item) throw Error(action);
		source.applyCompletion(["#"], 0, 1, item, "#").onApplied?.();
		expect(ctx.composer.cursor()).toBe(offset);
		expect(ctx.composer.text()).toBe(draft);
	}
});
