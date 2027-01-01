import { defaultUpdateChannel } from "../cli/update-config";
import { combine, effect, register, type Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import { MOTION_MODES, MOTION_PRESETS } from "../config/motion-presets";
import { getLocaleNames, LOCALES, setLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { formatKeyHint, formatKeyHints } from "@oh-my-pi/pi-tui/app-keybindings";
import { cfgReadToolResultPreview } from "../tools/settings";
import { MAGIC_KEYWORDS, type MagicKeywordId } from "./magic-keywords";
import { TREE_FILTER_MODES } from "@oh-my-pi/pi-tui/overlays/tree-selector";
import {
	CONTEXT_LINE_MODE_VALUES,
	CUSTOM_STATUS_LINE_DEFAULTS,
	parseUsageBarSegmentId,
	STATUS_LINE_PRESET_VALUES,
	STATUS_LINE_SEGMENT_IDS,
	STATUS_LINE_SEPARATOR_VALUES,
	type StatusLineSegmentId,
} from "@oh-my-pi/pi-tui/status-line/schema";
import { setChatTranscriptDisplayPreferences } from "@oh-my-pi/pi-tui/chat/display-preferences";
import { setEditorGapComposerShape } from "@oh-my-pi/pi-tui/prompt/editor-top-gap";
import { setEmojiAutocompleteEnabled } from "@oh-my-pi/pi-tui/prompt/prompt-action-autocomplete";
import { WORD_COMPLETION_METHODS } from "@oh-my-pi/pi-tui/prompt/word-completion";
import { applyHyperlinkSetting } from "@oh-my-pi/pi-tui/render/hyperlink";
import { setShortModelSlugsEnabled } from "@oh-my-pi/pi-tui/render/model-slug";
import { setInlineImageMaxColumns, setInlineImageMaxRows } from "@oh-my-pi/pi-tui/render/render-utils";
import { setShimmerMode } from "@oh-my-pi/pi-tui/theme/shimmer";
import {
	setTerminalImageProtocolSetting,
	TERMINAL_IMAGE_PROTOCOL_SETTINGS,
} from "@oh-my-pi/pi-tui/terminal-capabilities";
import {
	setAutoThemeMapping,
	setBrandGlyph,
	setColorBlindMode,
	setEffortGlyphs,
	setSymbolPreset,
} from "@oh-my-pi/pi-tui/theme/theme";
import { DEFAULT_MAX_FPS, parseMaxFps, setMaxFps } from "@oh-my-pi/pi-tui/frame-rate";
import { setMotionEffects } from "@oh-my-pi/pi-tui/motion-effects";
import { parseSpinnerInterval, setSpinnerInterval } from "@oh-my-pi/pi-tui/spinner-clock";

const EMPTY_UNKNOWN_RECORD: Record<string, unknown> = {};

// ────────────────────────────────────────────────────────────────────────
// General settings (no UI)
// ────────────────────────────────────────────────────────────────────────
export const cfgSetupVersion = register({ id: "setupVersion", type: "number", default: 0 });
export const cfgLanguage = register({
	id: "language",
	type: "enum",
	values: LOCALES,
	default: "en",
	ui: {
		tab: "interaction",
		group: "Language",
		label: "Language",
		description: "Language used for translated interface text",
		options: LOCALES.map(value => ({ value, label: getLocaleNames(value).name })),
	},
});
effect(cfgLanguage, setLocale);

export const cfgSettingsDefaultScope = register({
	id: "settings.defaultScope",
	type: "enum",
	values: ["global", "project", "session"] as const,
	default: "session",
	ui: {
		tab: "interaction",
		group: "Settings",
		label: "Default Settings Scope",
		description:
			"Choose where Settings starts editing when you open it without specifying a scope. This changes the starting view, not which settings apply.",
	},
});

export const cfgAutoResume = register({
	id: "autoResume",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Auto Resume",
		description:
			"Resume the last local session unless you choose one explicitly, use --new-session, set a startup goal, or use a protocol mode. On model restore failure, the TUI warns and starts fresh.",
	},
});

export const cfgGitEnabled = register({
	id: "git.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Git",
		label: "Enable Git Integration",
		description: "Show git branch, status, and PR information in the TUI and watch repository metadata.",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Appearance
// ────────────────────────────────────────────────────────────────────────

// Theme
export const cfgThemeDark = register({
	id: "theme.dark",
	type: "string",
	default: "titanium",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Dark Theme",
		description: "Theme used when the terminal has a dark background",
		options: "runtime",
	},
});
effect(cfgThemeDark, name => setAutoThemeMapping("dark", name));

export const cfgThemeLight = register({
	id: "theme.light",
	type: "string",
	default: "light",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Light Theme",
		description: "Theme used when the terminal has a light background",
		options: "runtime",
	},
});
effect(cfgThemeLight, name => setAutoThemeMapping("light", name));

export const cfgSymbolPreset = register({
	id: "symbolPreset",
	type: "enum",
	values: ["unicode", "nerd", "ascii"] as const,
	default: "unicode",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Symbol Preset",
		description: "Glyph set for icons and symbols (Unicode, Nerd Font, or ASCII)",
		options: [
			{ value: "unicode", label: "Unicode", description: "Standard symbols (default)" },
			{
				value: "nerd",
				label: "Nerd Font",
				description: "Requires a Nerd Font, or a Glyph Protocol terminal (icons ship in-band)",
			},
			{ value: "ascii", label: "ASCII", description: "Maximum compatibility" },
		],
	},
});
effect(cfgSymbolPreset, setSymbolPreset);

// Temporary glyph cyclers (#32), superseded by named glyph sets (#37).
export const cfgSymbolBrandGlyph = register({
	id: "symbolBrandGlyph",
	type: "enum",
	values: ["theme", "pi", "fae-pi", "md-axis-z", "diamond"] as const,
	default: "theme",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Brand Glyph",
		description: "Change the idle brand glyph in the ANSI status line. Theme uses the theme and symbol preset.",
		options: [
			{ value: "theme", label: "Theme", description: "Use the theme and symbol preset (default)" },
			{ value: "pi", label: "π", description: "Plain Unicode pi" },
			{ value: "fae-pi", label: "fae-pi", description: "Nerd Font U+E22C" },
			{ value: "md-axis-z", label: "U+F0D57", description: "Nerd Font glyph the brand used before #32" },
			{ value: "diamond", label: "◇", description: "Diamond" },
		],
	},
});
effect(cfgSymbolBrandGlyph, setBrandGlyph);

export const cfgStartupBranding = register({
	id: "startupBranding",
	type: "enum",
	values: ["new", "classic"] as const,
	default: "new",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Startup Branding",
		description: "Choose the startup banner's brand layout",
		options: [
			{ value: "new", label: "New", description: "Centered NPI logo and wordmark (default)" },
			{ value: "classic", label: "Classic", description: "Original boxed NeoPi banner with the Pi tower" },
		],
	},
});

export const cfgSymbolEffortGlyphs = register({
	id: "symbolEffortGlyphs",
	type: "enum",
	values: ["theme", "poimandres", "nerd"] as const,
	default: "theme",
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Effort Glyphs",
		description:
			"Change the theme’s reasoning-level glyphs in ANSI views. Theme uses the theme and symbol preset. Tern draws its native effort icons separately.",
		options: [
			{ value: "theme", label: "Theme", description: "Use the theme and symbol preset (default)" },
			{ value: "poimandres", label: "Poimandres", description: "∘ ◌ ◍ ◎ ◉ ●" },
			{ value: "nerd", label: "Nerd circle slices", description: "Nerd Font circle slices, fire for max" },
		],
	},
});
effect(cfgSymbolEffortGlyphs, setEffortGlyphs);

export const cfgColorBlindMode = register({
	id: "colorBlindMode",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Theme",
		label: "Color-Blind Mode",
		description: "Use blue instead of green for diff additions",
	},
});
effect(cfgColorBlindMode, setColorBlindMode);

// Composer
export const cfgComposerShape = register({
	id: "composer.shape",
	type: "string",
	default: "band",
	ui: {
		tab: "appearance",
		group: "Composer",
		label: "Composer Shape",
		description: "Visual layout of the input editor and status line",
		options: "runtime",
	},
});
effect(cfgComposerShape, setEditorGapComposerShape);

export const cfgComposerTokenRate = register({
	id: "composer.tokenRate",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Composer",
		label: "Generation Rate",
		description:
			"Show estimated output tokens per second, including reasoning and tool-call arguments. A positive final count from the provider corrects the estimate.",
	},
});

// Status line
export const cfgStatusLinePreset = register({
	id: "statusLine.preset",
	type: "enum",
	values: STATUS_LINE_PRESET_VALUES,
	default: "default",
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Status Line Preset",
		description: "Pre-built status line configurations",
		options: [
			{ value: "default", label: "Default", description: "Model, path, git, context, tokens, cost" },
			{ value: "minimal", label: "Minimal", description: "Path and git only" },
			{ value: "compact", label: "Compact", description: "Model, git, cost, context" },
			{ value: "full", label: "Full", description: "All segments including time" },
			{ value: "nerd", label: "Nerd", description: "Maximum info with Nerd Font icons" },
			{ value: "ascii", label: "ASCII", description: "No special characters" },
			{ value: "custom", label: "Custom", description: "User-defined segments" },
		],
	},
});

export const cfgStatusLineSeparator = register({
	id: "statusLine.separator",
	type: "enum",
	values: STATUS_LINE_SEPARATOR_VALUES,
	default: "powerline-thin",
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Status Line Separator",
		description: "Style of separators between segments",
		options: [
			{ value: "powerline", label: "Powerline", description: "Solid arrows (Nerd Font)" },
			{ value: "powerline-thin", label: "Thin chevron", description: "Thin arrows (Nerd Font)" },
			{ value: "slash", label: "Slash", description: "Forward slashes" },
			{ value: "pipe", label: "Pipe", description: "Vertical pipes" },
			{ value: "block", label: "Block", description: "Solid blocks" },
			{ value: "none", label: "None", description: "Space only" },
			{ value: "ascii", label: "ASCII", description: "Greater-than signs" },
		],
	},
});

export const cfgStatusLineContextLine = register({
	id: "statusLine.contextLine",
	type: "enum",
	values: CONTEXT_LINE_MODE_VALUES,
	default: "embedded",
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Context-Reactive Line",
		description: "How the line between the left and right segments reflects context usage (box composer only)",
		options: [
			{ value: "off", label: "Off", description: "Solid accent line, no context feedback" },
			{
				value: "percentage",
				label: "Percentage",
				description: "Used portion in accent color, remainder dimmed",
			},
			{
				value: "annotated",
				label: "Annotated",
				description: "Percentage plus ticks at the speculative and auto-compaction boundaries",
			},
			{
				value: "embedded",
				label: "Embedded",
				description: "Annotated line with the context percentage and window embedded in the gauge",
			},
		],
	},
});

export const cfgStatusLineSessionAccent = register({
	id: "statusLine.sessionAccent",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Session Accent",
		description: "Use the session name color for the editor border and status line gap",
	},
});

export const cfgStatusLineTransparent = register({
	id: "statusLine.transparent",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Transparent Status Line",
		description:
			"Use the terminal’s background for the status line. Decorative end caps disappear because they need a contrasting background.",
	},
});

export const cfgStatusLineCompactThinkingLevel = register({
	id: "statusLine.compactThinkingLevel",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Compact Thinking Level",
		description:
			"Replace the reasoning-level label with an icon beside the model name when supported. In Tern, click that icon to cycle levels.",
	},
});

export const cfgStatusLineShowHookStatus = register({
	id: "statusLine.showHookStatus",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Status Line",
		label: "Show Hook Status",
		description: "Display hook status messages below the status line",
	},
});

// Array settings infer their value type from the default, not the accepted-item
// predicate. Preserve the full builtin-or-provider-widget vocabulary here.
const DEFAULT_LEFT_SEGMENTS: StatusLineSegmentId[] = CUSTOM_STATUS_LINE_DEFAULTS.left;
const DEFAULT_RIGHT_SEGMENTS: StatusLineSegmentId[] = CUSTOM_STATUS_LINE_DEFAULTS.right;

export const cfgStatusLineLeftSegments = register({
	id: "statusLine.leftSegments",
	type: "array",
	default: DEFAULT_LEFT_SEGMENTS,
	items: {
		values: STATUS_LINE_SEGMENT_IDS,
		accepts: value => parseUsageBarSegmentId(value) !== undefined,
		label: "status line segment",
	},
});

export const cfgStatusLineRightSegments = register({
	id: "statusLine.rightSegments",
	type: "array",
	default: DEFAULT_RIGHT_SEGMENTS,
	items: {
		values: STATUS_LINE_SEGMENT_IDS,
		accepts: value => parseUsageBarSegmentId(value) !== undefined,
		label: "status line segment",
	},
});

export const cfgStatusLineSegmentOptions = register({
	id: "statusLine.segmentOptions",
	type: "record",
	default: EMPTY_UNKNOWN_RECORD,
});

// Images and terminal
export const cfgTerminalImageProtocol = register({
	id: "terminal.imageProtocol",
	type: "enum",
	values: TERMINAL_IMAGE_PROTOCOL_SETTINGS,
	default: "auto",
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Terminal Image Protocol",
		description: "Switch image rendering now; Auto uses PI_FORCE_IMAGE_PROTOCOL or terminal detection",
	},
});
effect(cfgTerminalImageProtocol, setTerminalImageProtocolSetting);

export const cfgTerminalShowImages = register({
	id: "terminal.showImages",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Show Inline Images",
		description: "Render images inline in the terminal",
		condition: "hasImageProtocol",
	},
});

export const cfgImagesAutoResize = register({
	id: "images.autoResize",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Auto-Resize Images",
		description: "Resize large images to 2000x2000 max for better model compatibility",
	},
});

export const cfgImagesBlockImages = register({
	id: "images.blockImages",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Images",
		label: "Block Images",
		description: "Prevent images from being sent to LLM providers",
	},
});

export const cfgTuiMaxInlineImageColumns = register({
	id: "tui.maxInlineImageColumns",
	type: "number",
	default: 100,
	description:
		"Maximum width in terminal columns for inline images (default 100). Set to 0 for unlimited (bounded only by terminal width).",
});
effect(cfgTuiMaxInlineImageColumns, setInlineImageMaxColumns);

export const cfgTuiMaxInlineImageRows = register({
	id: "tui.maxInlineImageRows",
	type: "number",
	default: 20,
	description:
		"Maximum height in terminal rows for inline images (default 20). Set to 0 to use only the viewport-based limit (60% of terminal height).",
});
effect(cfgTuiMaxInlineImageRows, setInlineImageMaxRows);

export const cfgTuiMaxInlineImages = register({
	id: "tui.maxInlineImages",
	type: "number",
	default: 8,
	description:
		"Maximum number of inline images kept as live terminal graphics (default 8). Older images fall back to a text placeholder via a full redraw once the limit is exceeded. Set to 0 to keep every image (no limit).",
});

export const cfgTuiResizeScrollback = register({
	id: "tui.resizeScrollback",
	type: "enum",
	values: ["append", "rebuild", "preserve"] as const,
	default: "rebuild",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Resize Scrollback",
		description:
			"Append adds rewrapped history; Preserve keeps it. Rebuild can erase all terminal scrollback, even on some height-only shrinks. Some resizes only repaint the viewport.",
		options: [
			{
				value: "append",
				label: "Append",
				description: "When replay runs, add the rewrapped transcript below the retained history.",
			},
			{
				value: "rebuild",
				label: "Rebuild",
				description: "When replay runs, erase all terminal scrollback and redraw the transcript.",
			},
			{
				value: "preserve",
				label: "Preserve",
				description: "Repaint only the viewport and keep history wrapped at its old width",
			},
		],
	},
});

export const cfgTerminalShowProgress = register({
	id: "terminal.showProgress",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Native Terminal Progress",
		description:
			"Show a working indicator in compatible terminals while the agent works or shortens its context. Tern shows it regardless.",
	},
});

export const cfgTerminalProgramStatus = register({
	id: "terminal.programStatus",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Program Status (OSC 7501)",
		description:
			"Send run status and short blocker or error messages to the terminal. Supporting terminals use them for tab or inbox indicators.",
	},
});

export const cfgTuiTextSizing = register({
	id: "tui.textSizing",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Large Headings (Kitty)",
		description:
			"On Kitty, double the size of top-level Markdown headings when they fit and have no extension links.",
	},
});

export const cfgTuiColorfulMarkdown = register({
	id: "tui.colorfulMarkdown",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Colorful Markdown",
		description:
			"Color headings by level, bold and italic text, inline code, and table headers from the theme's ANSI palette. Off uses one heading color and plain bold/italic.",
	},
});

export const cfgTuiRenderMermaid = register({
	id: "tui.renderMermaid",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Render Mermaid Diagrams",
		description: "Render Mermaid fenced code blocks as ASCII diagrams",
	},
});

export const cfgTuiRenderSvg = register({
	id: "tui.renderSvg",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Render SVG Figures",
		description:
			"Invite the agent to draw diagrams and charts as SVG, rendered inline as images on terminals that show graphics",
	},
});

export const cfgTuiRenderEmbeds = register({
	id: "tui.renderEmbeds",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Render Embedded Images and Pages",
		description:
			"Invite the agent to show pictures with <img> and web pages with <iframe>, loading them (remote addresses included) to draw inline on terminals that show graphics",
	},
});

export const cfgTuiAutoGraph = register({
	id: "tui.autoGraph",
	type: "enum",
	values: ["auto", "smart", "always", "off"] as const,
	default: "auto",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Auto-Graph Tables",
		description:
			"Draw a chart under numeric tables in the agent's answers, in your theme's colors, on terminals that show graphics",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Smart when the judge role resolves to a native TypeSafe jev model, else Always",
			},
			{
				value: "smart",
				label: "Smart",
				description:
					"The judge model refines each chart: kind, columns, row names and grouping, scales, which way is better, and its title",
			},
			{
				value: "always",
				label: "Always",
				description: "Chart every table that reads as numeric, using the built-in best guess",
			},
			{ value: "off", label: "Off", description: "Leave tables as tables" },
		],
	},
});

export const cfgTuiReactions = register({
	id: "tui.reactions",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Agent Reactions",
		description: "Invite the agent to react to your message with an emoji badge on its bubble",
	},
});

export const cfgTuiCodexResetFireworks = register({
	id: "tui.codexResetFireworks",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Codex Reset Fireworks",
		get description() {
			return t("settings.dynamic.tui.codexResetFireworks", { escape: formatKeyHint("escape") });
		},
	},
});

export const cfgTuiTitleState = register({
	id: "tui.titleState",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Title Run State",
		description:
			"Show in the terminal title when the agent is working, when it is waiting for you, or when it is your turn.",
	},
});

export const cfgTuiTitleSpinner = register({
	id: "tui.titleSpinner",
	type: "enum",
	values: ["braille", "pulse", "dots", "line"] as const,
	default: "braille",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Title Spinner",
		description:
			"Glyph set for the working-state spinner in the terminal title — braille sweep, filling moon, single-dot cycle, or ASCII-safe line",
		options: [
			{ value: "braille", label: "Braille", description: "Classic ⠋⠙⠹ sweep (default)" },
			{ value: "pulse", label: "Pulse", description: "Moon filling ○◑● then emptying" },
			{ value: "dots", label: "Dots", description: "Single braille dots cycling" },
			{ value: "line", label: "Line", description: "ASCII - \\ | / for fonts without braille coverage" },
		],
	},
});

export const cfgTuiSpinnerInterval = register({
	id: "tui.spinnerInterval",
	type: "number",
	// Unset follows `tui.motion`; any value set (file, flag, env) wins over the preset.
	default: undefined,
	env: "PI_SPINNER_INTERVAL",
	validate: raw => {
		if (raw !== undefined && raw !== null) parseSpinnerInterval(raw);
	},
	normalize: parseSpinnerInterval,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Spinner Interval (ms)",
		description:
			"Milliseconds between frames of every spinner, the terminal title included; 0 shows static glyphs. Unset follows Motion",
		options: [
			{ value: "0", label: "Static", description: "No animation" },
			{ value: "80", label: "80 ms", description: "12.5 frames/s" },
			{ value: "250", label: "250 ms", description: "4 frames/s" },
			{ value: "1000", label: "1 s", description: "1 frame/s" },
		],
	},
});

export const cfgTuiMaxFps = register({
	id: "tui.maxFps",
	type: "number",
	default: DEFAULT_MAX_FPS,
	env: "PI_MAX_FPS",
	validate: raw => {
		if (raw !== undefined && raw !== null) parseMaxFps(raw);
	},
	normalize: parseMaxFps,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Max Frames Per Second",
		description:
			"Ceiling on how often the TUI repaints, streaming text included. Keystroke echo keeps 30 fps, so the pane you type in stays responsive",
		options: [
			{ value: "30", label: "30 fps", description: "Default" },
			{ value: "15", label: "15 fps" },
			{ value: "4", label: "4 fps", description: "Quiet, for many panes" },
			{ value: "1", label: "1 fps", description: "Minimum" },
		],
	},
});
effect(cfgTuiMaxFps, setMaxFps);

export const cfgTuiHyperlinks = register({
	id: "tui.hyperlinks",
	type: "enum",
	values: ["off", "auto", "always"] as const,
	default: "auto",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Terminal Hyperlinks",
		description:
			"Make file paths and web addresses clickable. Auto detects terminal support; Always sends links regardless; Off never sends them.",
	},
});
// Also re-applied when a project-scoped reload (`/move`, cross-project resume, rollback) changes the
// effective value, so pi-tui renderers gating on the shared flag track it the same instant path links do.
effect(cfgTuiHyperlinks, applyHyperlinkSetting);

export const cfgTuiMouse = register({
	id: "tui.mouse",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Mouse Click-to-Focus",
		get description() {
			return t("settings.dynamic.tui.mouse", { shift: formatKeyHint("shift") });
		},
	},
});

export const cfgTuiTight = register({
	id: "tui.tight",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Tight Layout",
		description: "Remove the 1-character horizontal padding from the left and right of the terminal output",
	},
});

export const cfgDisplayShimmer = register({
	id: "display.shimmer",
	type: "enum",
	values: ["classic", "kitt", "disabled"] as const,
	default: "classic",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Shimmer",
		description: "Animation style for working/loading messages; off under reduced or no Motion",
		options: [
			{ value: "classic", label: "Classic", description: "Soft cosine wave sweeping across the text" },
			{ value: "kitt", label: "KITT Scanner", description: "Knight Rider 1982 red light bouncing left-right" },
			{ value: "disabled", label: "Disabled", description: "No animation; static muted text" },
		],
	},
});

export const cfgTuiMotion = register({
	id: "tui.motion",
	type: "enum",
	values: MOTION_MODES,
	default: "full",
	env: "PI_MOTION",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Motion",
		description:
			"One switch over spinners, shimmer, and decorative blink/fade. Streaming text is unaffected (see Max Frames Per Second). A spinner interval you set still wins",
		options: [
			{ value: "full", label: "Full", description: "Every animation at its own setting (default)" },
			{ value: "reduced", label: "Reduced", description: "Spinners at 250 ms, no shimmer, no blink/fade" },
			{ value: "none", label: "None", description: "Static spinners and title, no shimmer, no blink/fade" },
		],
	},
});

/** Effective animation settings: `tui.motion`'s preset under the user's own spinner interval and shimmer. */
export const cfgMotionResolved = combine(
	{ mode: cfgTuiMotion, spinnerInterval: cfgTuiSpinnerInterval, shimmer: cfgDisplayShimmer },
	({ mode, spinnerInterval, shimmer }) => {
		const preset = MOTION_PRESETS[mode];
		return {
			spinnerInterval: spinnerInterval ?? preset.spinnerInterval,
			shimmer: preset.effects ? shimmer : ("disabled" as const),
			effects: preset.effects,
		};
	},
);
effect(cfgMotionResolved, motion => {
	setSpinnerInterval(motion.spinnerInterval);
	setShimmerMode(motion.shimmer);
	setMotionEffects(motion.effects);
});

export const cfgDisplayPinnedAgents = register({
	id: "display.pinnedAgents",
	type: "enum",
	values: ["off", "collapsed", "full"] as const,
	default: "collapsed",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Pinned Agents",
		description:
			"Pinned live-agent jump list above the editor (off hides it; collapsed shows a few rows with an expander; full lists all)",
		options: [
			{ value: "off", label: "Off", description: "Hide the pinned jump list" },
			{ value: "collapsed", label: "Collapsed", description: "Show a few rows with an expander" },
			{ value: "full", label: "Full", description: "Always list every live agent" },
		],
	},
});

export const cfgSidebarEnabled = register({
	id: "sidebar.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Side Panel",
		description: "Dock a panel beside the chat showing the todo list, the agent roster, or IRC traffic",
	},
});

export const cfgSidebarView = register({
	id: "sidebar.view",
	type: "enum",
	values: ["todo", "agents", "irc"] as const,
	default: "agents",
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "View",
		description:
			"Choose what to show in the side panel: to-do list, agent roster or IRC traffic. Press Tab while the panel is focused to switch views.",
		options: [
			{ value: "todo", label: "Todo", description: "The todo list" },
			{ value: "agents", label: "Agents", description: "This session's subagents and advisors" },
			{ value: "irc", label: "IRC", description: "This session’s IRC traffic, including operator messages" },
		],
	},
});

const SIDEBAR_AGENT_FILTERS = ["running", "idle", "parked", "advisors", "aborted"] as const;
const DEFAULT_SIDEBAR_AGENT_FILTERS: (typeof SIDEBAR_AGENT_FILTERS)[number][] = ["running", "advisors"];

export const cfgSidebarAgentFilters = register({
	id: "sidebar.agents.filters",
	type: "array",
	default: DEFAULT_SIDEBAR_AGENT_FILTERS,
	items: { values: SIDEBAR_AGENT_FILTERS, label: "agent filter" },
});

export const cfgSidebarAgentAutoscroll = register({
	id: "sidebar.agents.autoscroll",
	type: "boolean",
	default: true,
});

export const cfgSidebarAgentOrder = register({
	id: "sidebar.agents.order",
	type: "enum",
	values: ["newest-at-bottom", "newest-at-top"] as const,
	default: "newest-at-bottom",
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Agent order",
		description: "Where the latest agent state changes appear in the Agents view",
		options: [
			{ value: "newest-at-bottom", label: "Newest at bottom", description: "Latest agents below older ones" },
			{ value: "newest-at-top", label: "Newest at top", description: "Latest agents above older ones" },
		],
	},
});

export const cfgSidebarSide = register({
	id: "sidebar.side",
	type: "enum",
	values: ["right", "left"] as const,
	default: "right",
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Side",
		description: "Which edge the panel docks to",
		options: [
			{ value: "right", label: "Right" },
			{ value: "left", label: "Left" },
		],
	},
});

export const cfgSidebarWidthRatio = register({
	id: "sidebar.width.ratio",
	type: "number",
	default: 0.3,
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Width Ratio",
		description:
			"Share of terminal width for the docked panel before its limits apply. A width set in columns takes precedence.",
		options: [
			{ value: "0.2", label: "20%" },
			{ value: "0.25", label: "25%" },
			{ value: "0.3", label: "30%" },
			{ value: "0.35", label: "35%" },
			{ value: "0.4", label: "40%" },
			{ value: "0.5", label: "50%" },
		],
	},
});

export const cfgSidebarWidthMin = register({
	id: "sidebar.width.min",
	type: "number",
	default: 32,
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Minimum Width (columns)",
		description: "Narrowest the docked panel may be",
		options: [
			{ value: "24", label: "24" },
			{ value: "28", label: "28" },
			{ value: "32", label: "32" },
			{ value: "36", label: "36" },
			{ value: "40", label: "40" },
		],
	},
});

export const cfgSidebarWidthMax = register({
	id: "sidebar.width.max",
	type: "number",
	default: 48,
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Maximum Width (columns)",
		description: "Widest the docked panel may be",
		options: [
			{ value: "40", label: "40" },
			{ value: "48", label: "48" },
			{ value: "56", label: "56" },
			{ value: "64", label: "64" },
		],
	},
});

/** Docked width in columns from dragging the divider; 0 sizes the panel by the ratio and bounds above. */
export const cfgSidebarWidthColumns = register({
	id: "sidebar.width.columns",
	type: "number",
	default: 0,
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Dragged Width (columns)",
		description: "Set by dragging the divider; Auto uses the ratio and bounds",
		options: [
			{ value: "0", label: "Auto" },
			{ value: "32", label: "32" },
			{ value: "48", label: "48" },
			{ value: "64", label: "64" },
			{ value: "80", label: "80" },
		],
	},
});

export const cfgSidebarSplitAt = register({
	id: "sidebar.splitAt",
	type: "number",
	default: 110,
	ui: {
		tab: "appearance",
		group: "Side Panel",
		label: "Dock Threshold",
		description: "Terminals narrower than this hide the dock; the toggle opens the panel fullscreen instead",
		options: [
			{ value: "100", label: "100 columns" },
			{ value: "110", label: "110 columns" },
			{ value: "120", label: "120 columns" },
			{ value: "140", label: "140 columns" },
			{ value: "160", label: "160 columns" },
		],
	},
});

export const cfgDisplaySubagentLivePreview = register({
	id: "display.subagentLivePreview",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Subagent Live Preview",
		description: "Show each pinned subagent's current (or most recent) tool call beneath its row",
	},
});
export const cfgDisplayShortModelSlugs = register({
	id: "display.shortModelSlugs",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Short Model Slugs",
		description:
			"Show models in agent lists without their provider and the prefix every chat model of that provider shares. Typed or copied selectors stay in full",
	},
});
effect(cfgDisplayShortModelSlugs, setShortModelSlugsEnabled);

export const cfgDisplaySmoothStreaming = register({
	id: "display.smoothStreaming",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Smooth Streaming",
		description:
			"Reveal assistant text and streamed tool input smoothly while chunks arrive (Tern types assistant text out itself)",
	},
});

export const cfgDisplayHideToolActivity = register({
	id: "display.hideToolActivity",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Hide Tool Activity",
		description: "Hide model-initiated tool calls and results from the transcript",
	},
});

export const cfgDisplayShowTokenUsage = register({
	id: "display.showTokenUsage",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Show Token Usage",
		description: "Show per-turn token usage on assistant messages",
	},
});

export const cfgDisplayShowTurnTime = register({
	id: "display.showTurnTime",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Show Turn Time",
		description: "Show the total prompt-to-yield time (including tool calls) on assistant message usage rows",
	},
});

export const cfgDisplayCacheMissMarker = register({
	id: "display.cacheMissMarker",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Cache Miss Marker",
		description: "Show a divider after an assistant turn whose request lost (missed) the prompt cache",
	},
});

export const cfgDisplayShellVisualization = register({
	id: "display.shellVisualization",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Shell Visualization",
		description: "Show bash commands as an interactive execution visualization instead of plain shell commands",
	},
});

export const cfgDisplayAdvisorCollapsedLines = register({
	id: "display.advisorCollapsedLines",
	type: "number",
	default: 0,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Advisor Collapsed Lines",
		description:
			"Maximum note lines a collapsed advisor card shows below its header (0 keeps the full preview; expand with the tool-output toggle)",
		options: [
			{ value: "0", label: "No limit", description: "Default." },
			{ value: "1", label: "1 line" },
			{ value: "2", label: "2 lines" },
			{ value: "3", label: "3 lines" },
			{ value: "5", label: "5 lines" },
		],
	},
});
effect(
	combine({
		hideToolActivity: cfgDisplayHideToolActivity,
		shellVisualization: cfgDisplayShellVisualization,
		readToolResultPreview: cfgReadToolResultPreview,
		showImages: cfgTerminalShowImages,
		cacheMissMarker: cfgDisplayCacheMissMarker,
		showTokenUsage: cfgDisplayShowTokenUsage,
		showTurnTime: cfgDisplayShowTurnTime,
		advisorCollapsedLines: cfgDisplayAdvisorCollapsedLines,
	}),
	setChatTranscriptDisplayPreferences,
);

export const cfgDisplayCollapseCompacted = register({
	id: "display.collapseCompacted",
	type: "boolean",
	default: true,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Collapse Compacted History",
		description:
			"Collapse pre-compaction history behind the summary divider on the live transcript; disable to keep the full transcript inline with dividers at each compaction point",
	},
});

export const cfgShowHardwareCursor = register({
	id: "showHardwareCursor",
	type: "boolean",
	default: true, // will be computed based on platform if undefined
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Show Hardware Cursor",
		description: "Show the terminal’s text cursor. Use this if an input method needs it to position suggestions.",
	},
});

export const cfgTuiImeSafeCursor = register({
	id: "tui.imeSafeCursor",
	type: "boolean",
	default: false,
	ui: {
		tab: "appearance",
		group: "Display",
		label: "IME-Safe Prompt Layout",
		description:
			"At the end of a bordered prompt, leave room after the terminal cursor for input methods such as macOS IME. The boxed style can move its bottom border to a new line.",
	},
});

// ────────────────────────────────────────────────────────────────────────
// Interaction
// ────────────────────────────────────────────────────────────────────────

// Conversation flow
export const cfgSteeringMode = register({
	id: "steeringMode",
	type: "enum",
	values: ["all", "one-at-a-time"] as const,
	default: "one-at-a-time",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Steering Mode",
		description: "When several steering messages are waiting mid-task, give the agent one at a time or all together.",
	},
});

export const cfgFollowUpMode = register({
	id: "followUpMode",
	type: "enum",
	values: ["all", "one-at-a-time"] as const,
	default: "one-at-a-time",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Follow-Up Mode",
		description:
			"Deliver queued follow-ups one at a time or all together once the agent is ready to stop or is already idle.",
	},
});

export const cfgInterruptMode = register({
	id: "interruptMode",
	type: "enum",
	values: ["immediate", "wait"] as const,
	default: "immediate",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Interrupt Mode",
		description:
			"Wait lets tools finish after a steer. Immediate cuts short interruptible waits and lets other tools detach if they support it; it does not force them to stop.",
	},
});

export const cfgBtwInject = register({
	id: "btw.inject",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "/btw Steering Inject",
		description:
			"Let /btw draft a highlighted message while viewing the main agent (not as a guest). The shortcut sends it as a steer during a run or starts a turn when idle.",
	},
});

export const cfgTuiVimMode = register({
	id: "tui.vimMode",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Navigation and Editing",
		get description() {
			return t("settings.dynamic.tui.vimMode", { escape: formatKeyHint("escape") });
		},
	},
});

export const cfgTuiVimModeDisplay = register({
	id: "tui.vimModeDisplay",
	type: "enum",
	values: ["text", "icon", "none"] as const,
	default: "text",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Mode Indicator",
		description: "How the current Vim mode appears in the status line",
		condition: "vimModeEnabled",
		options: [
			{ value: "text", label: "Text", description: "Full mode name — NORMAL, INSERT, VISUAL, V-LINE, REPLACE" },
			{ value: "icon", label: "Icon", description: "Single compact glyph per mode" },
			{
				value: "none",
				label: "Hidden",
				description: "Do not show the mode; a command being typed still shows with Vim Show Command",
			},
		],
	},
});

export const cfgTuiVimShowCommand = register({
	id: "tui.vimShowCommand",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Show Command",
		description:
			"Show the command being typed in the status line, like Vim's showcmd: 15d before its last d. Shows even when the mode indicator is hidden",
		condition: "vimModeEnabled",
	},
});

export const cfgTuiVimYankToClipboard = register({
	id: "tui.vimYankToClipboard",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Yanks Copy to Clipboard",
		description:
			'Every Vim yank also copies to the system clipboard, as in Vim with clipboard=unnamed. Off: only "+y and "*y do',
		condition: "vimModeEnabled",
	},
});

export const cfgTuiVimStartMode = register({
	id: "tui.vimStartMode",
	type: "enum",
	values: ["insert", "normal"] as const,
	default: "insert",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Vim Start Mode",
		description: "Mode each new prompt starts in: at startup, after each message you send, and in dialog text boxes",
		condition: "vimModeEnabled",
		options: [
			{ value: "insert", label: "Insert", description: "Type right away; Escape for Normal mode" },
			{ value: "normal", label: "Normal", description: "Start on Vim commands; i, a, o and the like to type" },
		],
	},
});

export const cfgLoopMode = register({
	id: "loop.mode",
	type: "enum",
	values: ["prompt", "compact", "reset"] as const,
	default: "prompt",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Loop Mode",
		description: "What happens between /loop iterations before re-submitting the prompt",
		options: [
			{
				value: "prompt",
				label: "Prompt",
				description: "Re-submit the prompt as a follow-up message (current behavior)",
			},
			{
				value: "compact",
				label: "Compact",
				description: "Compact the session context, then re-submit the prompt",
			},
			{ value: "reset", label: "Reset", description: "Start a new session, then re-submit the prompt" },
		],
	},
});

export const cfgLoopConditionTimeoutMs = register({
	id: "loop.conditionTimeoutMs",
	type: "number",
	default: 30_000,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Loop Condition Timeout (ms)",
		description:
			"Max wait for a `/loop --while` / `--until` condition command before treating it as broken and stopping the loop. Set to 0 to wait indefinitely",
		options: [
			{ value: "0", label: "Unlimited" },
			{ value: "10000", label: "10 seconds" },
			{ value: "30000", label: "30 seconds" },
			{ value: "120000", label: "2 minutes" },
		],
	},
});

// Input and startup
export const cfgComposerRecallClearedDrafts = register({
	id: "composer.recallClearedDrafts",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Recall Cleared Drafts",
		get description() {
			return t("settings.dynamic.composer.recallClearedDrafts", {
				clear: formatKeyHint("ctrl+c"),
				history: formatKeyHints(["up", "down"]),
			});
		},
	},
});

export const cfgDoubleEscapeAction = register({
	id: "doubleEscapeAction",
	type: "enum",
	values: ["rewind", "tree", "none"] as const,
	default: "rewind",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Double-Escape Action",
		get description() {
			return t("settings.dynamic.doubleEscapeAction", { escape: formatKeyHint("escape") });
		},
	},
});

export const cfgBareExitOnEmptySession = register({
	id: "input.bareExitOnEmptySession",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Bare Exit on Empty Session",
		description:
			"Submitting exactly `exit`, `quit`, or `q` (any case) before the first message quits instead of prompting the model",
	},
});

export const cfgBareSlashCommands = register({
	id: "input.bareSlashCommands",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Bare Slash Commands",
		description:
			"Run a command when you submit just its name, such as model or compact, without a slash. In a session that is not empty, submit it again to confirm.",
	},
});

export const cfgTreeFilterMode = register({
	id: "treeFilterMode",
	type: "enum",
	values: TREE_FILTER_MODES,
	default: "default",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Session Tree Filter",
		description: "Default filter mode when opening the session tree",
	},
});

export const cfgAutocompleteMaxVisible = register({
	id: "autocompleteMaxVisible",
	type: "number",
	default: 10,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Autocomplete Items",
		description: "Max visible items in autocomplete dropdown (3-20)",
		options: [
			{ value: "3", label: "3 items" },
			{ value: "5", label: "5 items" },
			{ value: "7", label: "7 items" },
			{ value: "10", label: "10 items" },
			{ value: "15", label: "15 items" },
			{ value: "20", label: "20 items" },
		],
	},
});

export const cfgSpellingTypoDetection = register({
	id: "spelling.typoDetection",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Typo Detection (macOS)",
		description: "Mark misspelled prompt words with the active macOS dictionaries",
		condition: "macOS",
	},
});

export const cfgSpellingAutocomplete = register({
	id: "spelling.autocomplete",
	type: "enum",
	values: WORD_COMPLETION_METHODS,
	default: "auto",
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Word Autocomplete",
		get description() {
			return t("settings.dynamic.spelling.autocomplete", {
				tab: formatKeyHint("tab"),
				right: formatKeyHint("right"),
			});
		},
		options: [
			{ value: "off", label: "Off", description: "No word completion" },
			{
				value: "auto",
				label: "Auto",
				description: "N-gram (nothing to download)",
			},
			{ value: "ngram", label: "N-gram", description: "Learns your vocabulary from prompt history" },
			{
				value: "smollm",
				label: "SmolLM",
				description: "Small on-device language model blended with N-gram (downloads weights on first use)",
			},
			...(process.platform === "darwin"
				? [{ value: "apple" as const, label: "Apple", description: "macOS dictionary completions" }]
				: []),
		],
	},
});

export const cfgComposerPredictions = register({
	id: "composer.predictions",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Composer Predictions",
		get description() {
			return t("settings.dynamic.composer.predictions", {
				tab: formatKeyHint("tab"),
				right: formatKeyHint("right"),
			});
		},
	},
});

export const cfgComposerPredictionAlternatives = register({
	id: "composer.predictionAlternatives",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Prediction Alternatives",
		get description() {
			return t("settings.dynamic.composer.predictionAlternatives", { tab: formatKeyHint("tab") });
		},
		condition: "composerPredictionsEnabled",
	},
});

export const cfgSpellingAutocorrect = register({
	id: "spelling.autocorrect",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Autocorrect (macOS)",
		description: "Apply confident macOS spelling corrections after completed words",
		condition: "macOS",
	},
});

export const cfgEmojiAutocomplete = register({
	id: "emojiAutocomplete",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Emoji Autocomplete",
		description: "Suggest emojis from `:name:` shortcodes and expand text emoticons like `:D` or `:-)`",
	},
});
effect(cfgEmojiAutocomplete, setEmojiAutocompleteEnabled);

export const cfgPasteLargeMenuThreshold = register({
	id: "paste.largeMenuThreshold",
	type: "number",
	default: 100,
	ui: {
		tab: "interaction",
		group: "Input",
		label: "Large Paste Menu",
		description:
			"For a paste over 10 lines or 1,000 characters, offer paste options once it reaches this many lines. Zero skips the menu, not attachment staging for large pastes.",
		options: [
			{ value: "0", label: "Off" },
			{ value: "100", label: "100 lines" },
			{ value: "250", label: "250 lines" },
			{ value: "500", label: "500 lines" },
			{ value: "1000", label: "1000 lines" },
		],
	},
});

export const cfgStartupQuiet = register({
	id: "startup.quiet",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Quiet Startup",
		description: "Skip welcome screen and startup status messages",
	},
});

export const cfgStartupShowSplash = register({
	id: "startup.showSplash",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Show Startup Splash",
		description:
			"Show the full animated setup splash on normal interactive startup without rerunning setup. Quiet Startup still suppresses it.",
	},
});

export const cfgStartupSetupWizard = register({
	id: "startup.setupWizard",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Setup Wizard",
		description: "Show newly added onboarding steps once per setup version",
	},
});

export const cfgUpdateChannel = register({
	id: "update.channel",
	type: "enum",
	values: ["stable", "nightly"] as const,
	default: defaultUpdateChannel(),
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Update Channel",
		description:
			"Follow stable releases or nightly prereleases. A new saved Global channel or a successful npi update stable or npi update nightly releases a rollback hold.",
		options: [
			{ value: "stable", label: "Stable", description: "Latest stable NeoPi release" },
			{ value: "nightly", label: "Nightly", description: "Latest NeoPi prerelease" },
		],
	},
});

export const cfgUpdateAuto = register({
	id: "update.auto",
	type: "enum",
	values: ["off", "notify", "auto"] as const,
	default: "notify",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "NeoPi Auto-Update",
		description:
			"At interactive startup, skip checks, notify, or install verified updates for the next launch. Uses saved Global settings; compiled builds only, subject to rollback holds and cooldown.",
		options: [
			{ value: "off", label: "Off", description: "Don't check for NeoPi updates" },
			{ value: "notify", label: "Notify", description: "Notify when a NeoPi update is available" },
			{ value: "auto", label: "Auto", description: "Install verified NeoPi updates for the next launch" },
		],
	},
});

export const cfgMarketplaceAutoUpdate = register({
	id: "marketplace.autoUpdate",
	type: "enum",
	values: ["off", "notify", "auto"] as const,
	default: "notify",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Marketplace Auto-Update",
		description:
			"At startup, skip plugin checks, check without installing, or install available updates. Notify currently reports updates only in debug logs.",
		options: [
			{ value: "off", label: "Off", description: "Don't check for plugin updates" },
			{
				value: "notify",
				label: "Notify",
				description: "Check at startup and log available updates at debug level. Do not install them.",
			},
			{ value: "auto", label: "Auto", description: "Check on startup and auto-install updates" },
		],
	},
});

export const cfgStartupChangelogMode = register({
	id: "startup.changelogMode",
	type: "enum",
	values: ["summary", "expanded", "hidden"] as const,
	default: "summary",
	ui: {
		tab: "interaction",
		group: "Startup & Updates",
		label: "Startup Changelog",
		description: "Choose whether update notes start as a summary, full details, or stay hidden",
		options: [
			{
				value: "summary",
				label: "Summary",
				description: "Show release and change counts with a /changelog hint",
			},
			{
				value: "expanded",
				label: "Expanded",
				description: "Show the recent release notes in full",
			},
			{
				value: "hidden",
				label: "Hidden",
				description: "Do not show release notes on startup",
			},
		],
	},
});

export const cfgMagicKeywordsEnabled = register({
	id: "magicKeywords.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Magic Keywords",
		label: "Magic Keywords",
		get description() {
			return t("settings.dynamic.magicKeywords.enabled", {
				keywords: MAGIC_KEYWORDS.map(keyword => keyword.word).join(", "),
			});
		},
	},
});

/** One `magicKeywords.<id>` toggle per registered keyword, keyed by keyword id. */
export const cfgMagicKeyword = Object.fromEntries(
	MAGIC_KEYWORDS.map(keyword => [
		keyword.id,
		register({
			id: `magicKeywords.${keyword.id}`,
			type: "boolean",
			default: true,
			ui: { tab: "interaction", group: "Magic Keywords", label: keyword.label, description: keyword.description },
		}),
	]),
) as Record<MagicKeywordId, Setting<boolean>>;

// Notifications
export const cfgCompletionNotify = register({
	id: "completion.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "on",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Completion Notification",
		description: "Notify when the agent finishes a turn",
	},
});

export const cfgErrorNotify = register({
	id: "error.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "off",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Error Notification",
		description: "Notify when the agent stops with an error",
	},
});

export const cfgAskTimeout = register({
	id: "ask.timeout",
	type: "number",
	default: 0,
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Ask Timeout",
		description:
			"Seconds before ask submits current answers (not in Plan Mode). If a cfg:// approval expires, deny the write; typing resets its timer. Zero disables both timers.",
		options: [
			{ value: "0", label: "Disabled" },
			{ value: "15", label: "15 seconds" },
			{ value: "30", label: "30 seconds" },
			{ value: "60", label: "60 seconds" },
			{ value: "120", label: "120 seconds" },
		],
	},
});

/**
 * `ask.timeout` in the milliseconds dialogs consume, or `undefined` for no
 * deadline. Shared by the ask tool and the `cfg://` approval prompt so the
 * setting means the same thing everywhere it is honored.
 */
export function askTimeoutMs(settings: Settings): number | undefined {
	const timeoutSeconds = cfgAskTimeout.get(settings);
	return timeoutSeconds === 0 ? undefined : timeoutSeconds * 1000;
}

export const cfgAskNotify = register({
	id: "ask.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "on",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Ask Notification",
		description: "Notify when the ask tool is waiting for input",
	},
});

export const cfgPtyNotify = register({
	id: "pty.notify",
	type: "enum",
	values: ["on", "off"] as const,
	default: "on",
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Console Notification",
		description: "Notify when an interactive console (bash `pty`) is waiting on you",
	},
});

export const cfgRecapEnabled = register({
	id: "recap.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Idle Recap",
		description: "Generate a brief LLM recap of where things stand after the terminal has been idle",
	},
});

export const cfgRecapIdleSeconds = register({
	id: "recap.idleSeconds",
	type: "number",
	default: 240,
	ui: {
		tab: "interaction",
		group: "Notifications",
		label: "Idle Recap Delay",
		description: "Seconds to wait while idle before showing the recap",
		options: [
			{ value: "60", label: "1 minute" },
			{ value: "120", label: "2 minutes" },
			{ value: "240", label: "4 minutes" },
			{ value: "300", label: "5 minutes" },
			{ value: "600", label: "10 minutes" },
		],
	},
});

/** Idle recap policy (`recap.*`). */
export const cfgRecap = combine({ enabled: cfgRecapEnabled, idleSeconds: cfgRecapIdleSeconds });
