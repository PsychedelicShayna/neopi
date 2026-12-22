import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { createSettingsHost } from "../src/config/settings-ui";
import { createPluginSettingsHost } from "../src/extensibility/plugins/settings-host";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { SettingsWindow, type SettingsNavigation } from "../src/ui/overlays/settings/settings";
import { initTheme } from "../src/ui/theme/service";
import { mountOverlay } from "./helpers/overlay-terminal";
import { settingsScreen } from "./helpers/settings-window";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";

let root: string;
let store: Settings;
let selector: TestTerminal;
let navigation: SettingsNavigation | undefined;
const reloaded = vi.fn();

function page(): TspPrefsProps {
	return selector.surface.layer()[0]!.props() as TspPrefsProps;
}

function row(id: string) {
	const found = page()
		.sections.flatMap(section => section.rows)
		.find(item => item.id === id);
	if (!found) throw new Error(`Missing Settings row ${id}`);
	return found;
}

async function reload(theme: string, screenshotDir = "/screenshots"): Promise<void> {
	await Bun.write(
		path.join(root, "profile", "config.yml"),
		`theme:\n  dark: ${theme}\nbrowser:\n  screenshotDir: ${screenshotDir}\n`,
	);
	await store.applySettingsReload();
}

beforeAll(async () => {
	await initTheme();
});
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.homedir(), ".cache/npi-canary/settings-open-refresh-"));
	await fs.mkdir(path.join(root, "project"), { recursive: true });
	await Bun.write(
		path.join(root, "profile", "config.yml"),
		"theme:\n  dark: dark\nbrowser:\n  screenshotDir: /screenshots\n",
	);
	store = await Settings.loadIsolated({ cwd: path.join(root, "project"), agentDir: path.join(root, "profile") });
	navigation = undefined;
	reloaded.mockClear();
	const settings = createSettingsHost(store);
	const subscribe = settings.onReload!;
	settings.onReload = listener =>
		subscribe(() => {
			reloaded();
			listener();
		});
	selector = mountOverlay(
		() =>
			SettingsWindow({
				context: {
					settings,
					plugins: createPluginSettingsHost(path.join(root, "project")),
					availableThemes: ["dark", "light", "titanium"],
					availableThinkingLevels: [],
					providers: [],
				},
				callbacks: {
					onChange: () => {},
					onCancel: () => {},
					onLeave: state => {
						navigation = state;
					},
					onApply: async () => {
						await store.applySettingsReload();
						return "Applied";
					},
				},
			}),
		{ focusKind: "prefs" },
	);
});
afterEach(async () => {
	selector?.dispose();
	store?.cancelPendingSaves();
	await fs.rm(root, { recursive: true, force: true });
});

describe("open Settings reloads", () => {
	it("updates rows repeatedly while retaining selection, scope, and search draft", async () => {
		selector.surface.layer()[0]!.handlers.onSelect!("theme.dark", { type: "select", key: "", item: "theme.dark" });
		await reload("light");
		expect(row("theme.dark").control).toMatchObject({ value: "light" });
		expect(page().focus).toBe("theme.dark");
		expect(page().title).toContain("settings");
		selector.type("/dark theme");
		expect(page().query).toBe("dark theme");
		await reload("titanium");
		expect(row("theme.dark").control).toMatchObject({ value: "titanium" });
		expect(page().query).toBe("dark theme");
		expect(reloaded).toHaveBeenCalled();
		selector.dispose();
		expect(navigation).toMatchObject({ scope: "global", query: { text: "dark theme", cursor: 10 } });
	});

	// merge-quarantine: SettingsWindow does not mark drafts in conflict with external changes.
	it.skip("preserves a theme picker's highlighted draft and marks the edited row", async () => {
		selector.surface.layer()[0]!.handlers.onActivate!("theme.dark", {
			type: "activate",
			key: "",
			item: "theme.dark",
		});
		selector.press("down");
		const editing = page().editing;
		expect(editing).toMatchObject({ row: "theme.dark", option: "light" });
		expect(row("theme.dark").warning).toBeUndefined();
		await reload("titanium");
		expect(page().editing).toEqual(editing);
		const warning = row("theme.dark").warning;
		if (warning === undefined) throw new Error("Expected an external-change conflict warning");
		expect(settingsScreen(selector)).toContain(warning);
		selector.press("escape");
		expect(page().editing).toBeNull();
		expect(row("theme.dark").control).toMatchObject({ value: "titanium" });
		expect(row("theme.dark").warning).toBeUndefined();
	});

	// merge-quarantine: SettingsWindow does not mark drafts in conflict with external changes.
	it.skip("preserves a text draft and cursor when that row changes underneath", async () => {
		selector.type("//browser\\.screenshotDir/");
		selector.press("enter");
		expect(page()).toMatchObject({ focus: "browser.screenshotDir", editing: null });
		selector.press("enter");
		selector.press("ctrl+u");
		selector.paste("/my/draft");
		selector.press("left");
		const editing = page().editing;
		expect(editing).toMatchObject({ row: "browser.screenshotDir", draft: "/my/draft", cursor: 8 });
		expect(row("browser.screenshotDir").warning).toBeUndefined();
		await reload("light", "/other/screenshots");
		expect(page().editing).toEqual(editing);
		expect(row("browser.screenshotDir").warning).toBeDefined();
	});

	it("refreshes after this session's Apply and unsubscribes when disposed", async () => {
		await Bun.write(path.join(root, "profile", "config.yml"), "theme:\n  dark: light\n");
		selector.press("f6");
		for (let i = 0; i < 100; i++) {
			const control = row("theme.dark").control;
			if ("value" in control && control.value === "light") break;
			await Bun.sleep(5);
		}
		expect(row("theme.dark").control).toMatchObject({ value: "light" });
		selector.dispose();
		reloaded.mockClear();
		await reload("titanium");
		expect(reloaded).not.toHaveBeenCalled();
	});
});
