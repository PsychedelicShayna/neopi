import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
	KEYBINDINGS,
	KeybindingsManager as AppKeybindingsManager,
	setKeyHintPlatform,
} from "@oh-my-pi/pi-tui/app-keybindings";
import { buildHotkeysMarkdown, HotkeysSheetComponent } from "@oh-my-pi/pi-tui/hotkeys-markdown";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@oh-my-pi/pi-tui/keybindings";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme/theme";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/components/menu-navigation";
import { activeThemeSymbol } from "../src/theme/active-symbols";

let previousVimMode = false;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => setMenuSearchVimMode(previousVimMode));

/** Stub bindings for tests that only exercise display strings. */
const noForwardDelete = { getKeys: () => [], getBindingKeys: () => [], matchesCanonical: () => false };

function scrollOffset(sheet: HotkeysSheetComponent): number {
	const snapshot = sheet.navigationSnapshot();
	if (
		typeof snapshot !== "object" ||
		snapshot === null ||
		!("scrollOffset" in snapshot) ||
		typeof snapshot.scrollOffset !== "number"
	) {
		throw new Error("hotkeys sheet snapshot has no numeric scroll offset");
	}
	return snapshot.scrollOffset;
}

describe("buildHotkeysMarkdown", () => {
	afterEach(() => setKeyHintPlatform(undefined));

	it("emits flush-left markdown and uses the configured temporary selector hint", () => {
		const displayStrings: Record<string, string> = {
			"app.clipboard.copyLine": "Alt+Shift+L",
			"app.clipboard.copyPrompt": "Ctrl+Shift+P",
			"app.plan.toggle": "Alt+Shift+P",
			"app.tools.expand": "Ctrl+O",
			"app.tools.toggleVisibility": "Ctrl+Shift+O",
			"app.display.reset": "Alt+L",
			"app.interrupt": "Ctrl+C",
			"app.navigation.dismiss": "Esc",
			"app.agent.menu": "Ctrl+D",
			"app.suspend": "Ctrl+Z",
			"app.thinking.cycle": "Shift+Tab",
			"app.model.cycleForward": "Ctrl+P",
			"app.model.cycleBackward": "Shift+Ctrl+P",
			"app.model.selectTemporary": "Ctrl+Shift+L",
			"app.model.select": "Alt+M",
			"app.history.search": "Ctrl+H",
			"app.thinking.toggle": "Ctrl+T",
			"app.editor.external": "Ctrl+G",
			"app.retry": "Ctrl+Alt+R",
			"app.irc.quickReply": "Alt+R",
			"app.clipboard.pasteImage": "Ctrl+V",
			"app.stt.toggle": "Alt+H",
			"app.live.toggle": "Ctrl+L",
		};
		const markdown = buildHotkeysMarkdown({
			keybindings: {
				...noForwardDelete,
				getDisplayString(action) {
					return displayStrings[action] ?? "Disabled";
				},
			},
		});

		const lines = markdown.split("\n");
		expect(lines[0]).toBe("**Navigation**");
		expect(markdown).toContain("| `Ctrl+Shift+P` | Copy whole prompt |");
		expect(markdown).toContain("| `Ctrl+Shift+L` | Select model (temporary) |");
		expect(markdown).toContain("| `Alt+M` | Select model (set roles) |");
		expect(markdown).toContain("| `Alt+L` | Reset terminal display |");
		expect(markdown).toContain("| `Ctrl+L` | Start/stop live voice mode (/live) |");
		expect(markdown).toContain("| `Ctrl+Alt+R` | Retry last failed assistant turn |");
		expect(markdown).toContain(
			`| \`Alt+R\` | Quick reply to an IRC message ${activeThemeSymbol("provenance.moon")} |`,
		);
		expect(markdown).toContain("| `Alt+Shift+P` | Toggle plan mode |");
		expect(markdown).toContain("| `Ctrl+Shift+O` | Toggle tool activity visibility |");
		expect(markdown).toContain("| `Ctrl+C` | Cancel active work without clearing the draft or quitting |");
		expect(markdown).toContain("| `Esc` | Leave the current view / dismiss autocomplete ");
		expect(markdown).toContain(
			"| `Ctrl+D` | Open the Agent Menu (Ctrl+D: empty composer only) / force exit during teardown ",
		);
		expect(markdown).toContain("| `#<number>` | GitHub issue/PR reference");
		expect(markdown).toContain("| `#` / `#<text>` | Prompt actions");
		for (const line of lines) {
			if (line.length === 0) continue;
			expect(line.startsWith(" ")).toBe(false);
			expect(line.startsWith("\t")).toBe(false);
		}
	});

	it("advertises both Vim redo chords and distinguishes prompt search from Backspace", () => {
		setKeyHintPlatform("linux");
		const markdown = buildHotkeysMarkdown({ keybindings: AppKeybindingsManager.inMemory() });

		expect(markdown).toContain("| `Ctrl+R/Alt+U` | Redo (Vim normal mode)");
		expect(markdown).toContain("| `Ctrl+H` | Search prompt history (remap if Ctrl+H sends Backspace) |");
	});

	it("renders the temporary selector row as disabled when no display string is configured", () => {
		const markdown = buildHotkeysMarkdown({
			keybindings: {
				...noForwardDelete,
				getDisplayString(action) {
					if (action === "app.model.selectTemporary") {
						return "";
					}
					if (action === "app.model.select") {
						return "Alt+M";
					}
					if (action === "app.display.reset") {
						return "Alt+L";
					}
					return "Ctrl+K";
				},
			},
		});

		expect(markdown).toContain("| `Disabled` | Select model (temporary) |");
		expect(markdown).toContain("| `Alt+M` | Select model (set roles) |");
	});

	it("drops Option/Cmd static navigation labels off darwin", () => {
		setKeyHintPlatform("linux");
		const markdown = buildHotkeysMarkdown({
			keybindings: { ...noForwardDelete, getDisplayString: () => "Disabled" },
		});

		expect(markdown).not.toContain("Option+");
		expect(markdown).not.toContain("Cmd+");
	});
});

it("refreshes an open native hotkeys sheet when Vim mode changes", () => {
	const bindings = { keybindings: { ...noForwardDelete, getDisplayString: () => "Disabled" } };
	const sheet = new HotkeysSheetComponent(bindings, () => {});
	expect(JSON.stringify(sheet.describe())).toContain("jk gg/G");
	setMenuSearchVimMode(false);
	const off = JSON.stringify(sheet.describe());
	expect(off).toContain("Forward in the menu history");
	expect(off).not.toContain("jk gg/G");
	setMenuSearchVimMode(true);
	expect(JSON.stringify(sheet.describe())).toContain("jk gg/G");
});

describe("hotkeys sheet navigation", () => {
	beforeAll(async () => {
		await initTheme();
	});
	beforeEach(() => setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS)));
	afterEach(() => setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS)));

	it("renders unlisted keybinding provenance in ANSI and in native spans", () => {
		const bindings = { keybindings: AppKeybindingsManager.inMemory() };
		const description = KEYBINDINGS["tui.select.scrollDown"].description;
		const glyph = theme.symbol("provenance.moon");
		expect(buildHotkeysMarkdown(bindings)).toContain(`${description} ${glyph}`);
		expect(buildHotkeysMarkdown(bindings, true)).toContain(`${description} ${theme.fg("success", glyph)}`);
		const native = JSON.stringify(new HotkeysSheetComponent(bindings, () => {}).describe());
		expect(native).toContain(JSON.stringify([{ t: description }, { t: ` ${glyph}`, s: "success" }]));
		expect(native).not.toContain("\\u001b");
	});

	it("scrolls the ANSI viewer, restores its viewport, and forwards supported native motions", () => {
		let closed = false;
		const bindings = { keybindings: { ...noForwardDelete, getDisplayString: () => "Disabled" } };
		const sheet = new HotkeysSheetComponent(
			bindings,
			() => {
				closed = true;
			},
			() => 14,
		);
		sheet.render(80);
		sheet.handleInput("j");
		expect(sheet.navigationSnapshot()).toMatchObject({ scrollOffset: 1 });
		expect(sheet.describe().scroll?.by).toBe("line-down");
		const nativeBeforeHalf = sheet.describe().scroll;
		const beforeHalf = scrollOffset(sheet);
		sheet.handleInput("\x04");
		expect(scrollOffset(sheet)).toBeGreaterThan(beforeHalf);
		expect(sheet.describe().scroll).toBe(nativeBeforeHalf);
		const saved = sheet.navigationSnapshot();
		const reopened = new HotkeysSheetComponent(
			bindings,
			() => {},
			() => 14,
		);
		reopened.restoreNavigation(saved);
		reopened.render(80);
		expect(reopened.navigationSnapshot()).toEqual(saved);
		sheet.handleInput("g");
		sheet.handleInput("g");
		expect(sheet.navigationSnapshot()).toMatchObject({ scrollOffset: 0 });
		sheet.handleInput("\x1b");
		expect(closed).toBe(true);
	});
});
