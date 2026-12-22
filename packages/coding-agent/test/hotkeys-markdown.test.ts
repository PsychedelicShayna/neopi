import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { KEYBINDINGS } from "../src/config/keybindings/app-keybindings";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import { buildHotkeysMarkdown } from "../src/ui/keys/hotkeys";
import { formatKeyHint } from "../src/ui/keys/hints";
import { setKeyHintPlatform } from "../src/ui/keys/format";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import { HotkeysSheet } from "../src/ui/overlays/panels/hotkeys-sheet";
import { CommandController } from "../src/modes/controllers/command-controller";
import type { InteractiveModeContext } from "../src/modes/types";
import { createModeTerminal } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";
let previous = false;
beforeEach(() => {
	previous = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
	setKeyHintPlatform("linux");
});
afterEach(() => {
	setMenuSearchVimMode(previous);
	setKeyHintPlatform(undefined);
});
describe("buildHotkeysMarkdown", () => {
	it("emits flush-left markdown and uses the configured temporary selector hint", () => {
		const bindings = KeybindingsManager.inMemory({
			"app.clipboard.copyPrompt": "ctrl+shift+p",
			"app.model.selectTemporary": "ctrl+shift+l",
			"app.model.select": "alt+m",
			"app.display.reset": "alt+l",
			"app.live.toggle": "ctrl+l",
			"app.retry": "ctrl+alt+r",
			"app.irc.quickReply": "alt+r",
			"app.plan.toggle": "alt+shift+p",
			"app.tools.toggleVisibility": "ctrl+shift+o",
			"app.interrupt": "ctrl+c",
			"app.navigation.dismiss": "escape",
			"app.agent.menu": "ctrl+d",
		});
		const markdown = buildHotkeysMarkdown(bindings);
		const lines = markdown.split("\n");
		expect(lines[0]).toBe("**Navigation**");
		for (const [key, label] of [
			["ctrl+shift+p", "Copy whole prompt |"],
			["ctrl+shift+l", "Select model (temporary) |"],
			["alt+m", "Select model (set roles) |"],
			["alt+l", "Reset terminal display |"],
			["ctrl+l", "Start/stop live voice mode (/live) |"],
			["ctrl+alt+r", "Retry last failed assistant turn |"],
			["alt+r", `Quick reply to an IRC message ${currentTheme().symbols.symbol("provenance.moon")} |`],
			["alt+shift+p", "Toggle plan mode |"],
			["ctrl+shift+o", "Toggle tool activity visibility |"],
			["ctrl+c", "Cancel active work without clearing the draft or quitting |"],
			["escape", "Leave the current view / dismiss autocomplete "],
			["ctrl+d", "Open the Agent Menu (Ctrl+D: empty composer only) / force exit during teardown "],
		] as const)
			expect(markdown).toContain("| `" + formatKeyHint(key) + "` | " + label);
		expect(markdown).toContain("| `#<number>` | GitHub issue/PR reference");
		expect(markdown).toContain("| `#` / `#<text>` | Prompt actions");
		for (const line of lines) {
			if (!line) continue;
			expect(line.startsWith(" ")).toBe(false);
			expect(line.startsWith("\t")).toBe(false);
		}
	});
	it("advertises both Vim redo chords and distinguishes prompt search from Backspace", () => {
		const md = buildHotkeysMarkdown(KeybindingsManager.inMemory());
		expect(md).toContain("| `Ctrl+R/Alt+U` | Redo (Vim normal mode)");
		expect(md).toContain("| `Ctrl+H` | Search prompt history (remap if Ctrl+H sends Backspace) |");
	});
	it("renders the temporary selector row as disabled when no display string is configured", () => {
		const md = buildHotkeysMarkdown(
			KeybindingsManager.inMemory({ "app.model.selectTemporary": [], "app.model.select": "alt+m" }),
		);
		expect(md).toContain("| `Disabled` | Select model (temporary) |");
		expect(md).toContain("| `Alt+M` | Select model (set roles) |");
	});
	it("drops Option/Cmd static navigation labels off darwin", () => {
		const md = buildHotkeysMarkdown(KeybindingsManager.inMemory());
		expect(md).not.toContain("Option+");
		expect(md).not.toContain("Cmd+");
	});
});
async function open() {
	const ui = await nativeShell(undefined, { features: ["aside", "settle", "scroll"] });
	const close = vi.fn();
	ui.shell.overlays.show(() => HotkeysSheet({ keybindings: KeybindingsManager.inMemory(), onClose: close }));
	return { ...ui, close, document: () => JSON.stringify(ui.tree(ui.surface().layer[0]!.id)) };
}
it("refreshes an open native hotkeys sheet when Vim mode changes", async () => {
	await using ui = await open();
	expect(ui.document()).toContain("jk gg/G");
	setMenuSearchVimMode(false);
	expect(ui.document()).toContain("Forward in the menu history");
	expect(ui.document()).not.toContain("jk gg/G");
	setMenuSearchVimMode(true);
	expect(ui.document()).toContain("jk gg/G");
});
describe("hotkeys sheet navigation", () => {
	it("renders unlisted keybinding provenance in ANSI and in native spans", async () => {
		const bindings = KeybindingsManager.inMemory();
		const description = KEYBINDINGS["tui.select.scrollDown"].description;
		const theme = currentTheme(),
			glyph = theme.symbols.symbol("provenance.moon");
		expect(buildHotkeysMarkdown(bindings)).toContain(`${description} ${glyph}`);
		expect(buildHotkeysMarkdown(bindings, true)).toContain(`${description} ${theme.fg("success", glyph)}`);
		await using ui = await open();
		expect(ui.document()).toContain(JSON.stringify([{ t: description }, { t: ` ${glyph}`, s: "success" }]));
		expect(ui.document()).not.toContain("\\u001b");
	});
	it("scrolls the ANSI viewer, restores its viewport, and forwards supported native motions", async () => {
		const term = createModeTerminal({ columns: 80, rows: 14 });
		const shell = term.frame.shell;
		let reopen: () => void = () => {
			throw Error("no history");
		};
		const close = vi.fn();
		const controller = new CommandController({
			shell,
			keybindings: KeybindingsManager.inMemory(),
			commandReportRows: () => 10,
			openMenu: (_kind: string, show: () => void) => {
				reopen = show;
				return { close, attach: () => {} };
			},
		} as unknown as InteractiveModeContext);
		try {
			await term.start();
			controller.handleHotkeysCommand();
			await term.waitFor(rows => rows.some(s => s.includes("Navigation")));
			const initial = term.screen();
			term.press("j");
			await term.settle();
			const moved = term.screen();
			const body = (rows: string[]) => rows.slice(2, 11).map(row => row.slice(0, 77));
			expect(body(moved).slice(0, -1)).toEqual(body(initial).slice(1));
			term.press("ctrl+d");
			await term.settle();
			const saved = term.screen();
			expect(body(saved).slice(0, 5)).toEqual(body(moved).slice(4));
			term.press("escape");
			await term.settle();
			expect(close).toHaveBeenCalledTimes(1);
			reopen();
			await term.settle();
			expect(term.screen()).toEqual(saved);
			term.type("gg");
			await term.settle();
			expect(term.screen()).toEqual(initial);
			term.press("end");
			await term.settle();
			const theme = currentTheme();
			expect(term.memory.output.join("")).toContain(
				theme.fg("success", theme.symbols.symbol("provenance.moon")).split("\x1b[39m")[0]!,
			);
		} finally {
			controller.clearCommandReport();
			await shell.stop();
			term.dispose();
		}
		await using ui = await open();
		expect(ui.document()).toContain("Navigation");
		ui.type("j");
		expect(ui.scrolls().map(([, by]) => by)).toEqual(["line-down"]);
		ui.type("\x04");
		expect(ui.scrolls().map(([, by]) => by)).toEqual(["line-down"]);
		ui.type("\x1b[27u");
		expect(ui.close).toHaveBeenCalledTimes(1);
	});
});
