import { afterAll, describe, expect, it } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { cfgHindsightApiToken } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { settingsScreen, setupSettingsWindow } from "../../helpers/settings-window";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const mountSettingsWindow = setupSettingsWindow();

function createSelector(onCancel: () => void = () => {}, columns = 120): TestTerminal {
	return mountSettingsWindow({ context: { vim: true }, callbacks: { onCancel } }, { columns });
}

function settingRows(term: TestTerminal): string[] {
	const props = term.surface.layer()[0]!.props() as TspPrefsProps;
	return props.sections.flatMap(section => section.rows.map(row => row.id));
}

/** Switch to the memory page (after appearance/model/interaction/context). */
function focusMemoryTab(term: TestTerminal): void {
	for (let i = 0; i < 4; i++) term.press("right");
}

/** The `N match(es)` search banner row. */
function banner(term: TestTerminal): string {
	return (
		settingsScreen(term)
			.split("\n")
			.find(line => /\d+ match/.test(line)) ?? ""
	);
}

describe("settings memory page and search", () => {
	it("reveals and hides condition-gated Hindsight rows the moment memory.backend changes via the submenu", () => {
		cfgMemoryBackend.set(settings, "off");
		const comp = createSelector();
		focusMemoryTab(comp);
		const hindsightRows = ["Hindsight API URL", "Hindsight API Token", "Hindsight Auto Recall"];
		const before = settingsScreen(comp);
		expect(settingRows(comp)).toContain("memory.backend");
		expect(settingRows(comp)).not.toContain("hindsight.apiUrl");
		expect(settingRows(comp)).not.toContain("hindsight.apiToken");
		expect(before).toContain("Memory Backend");
		for (const row of hindsightRows) expect(before).not.toContain(row);

		// Memory Backend is the only visible row, so it is selected; its menu opens on the
		// current value, two steps from "hindsight".
		for (const key of ["enter", "down", "down", "enter"]) comp.press(key);
		expect(cfgMemoryBackend.get(settings)).toBe("hindsight");
		const after = settingsScreen(comp);
		for (const row of ["Memory Backend", ...hindsightRows]) expect(after).toContain(row);

		// Back to "off" without leaving the tab.
		for (const key of ["enter", "up", "up", "enter"]) comp.press(key);
		expect(cfgMemoryBackend.get(settings)).toBe("off");
		const off = settingsScreen(comp);
		expect(off).toContain("Memory Backend");
		for (const row of hindsightRows) expect(off).not.toContain(row);
	});

	it("saves a pasted Hindsight API token from its settings row", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		cfgHindsightApiToken.set(settings, "saved-secret-token");
		const comp = createSelector();

		comp.type("/hindsight api token");
		comp.press("enter");
		const row = settingsScreen(comp);
		expect(row).toContain("Hindsight API Token");
		expect(row).toContain("••••••••");
		expect(row).not.toContain("saved-secret-token");

		comp.press("enter");
		expect(settingsScreen(comp)).not.toContain("saved-secret-token");
		comp.press("enter");
		expect(cfgHindsightApiToken.get(settings)).toBe("saved-secret-token");
		expect(settingsScreen(comp)).not.toContain("saved-secret-token");

		comp.press("enter");
		comp.press("ctrl+u");
		comp.paste("test-token-123");
		expect(settingsScreen(comp)).not.toContain("test-token-123");
		comp.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("test-token-123");
		expect(loadHindsightConfig(settings).hindsightApiToken).toBe("test-token-123");
		expect(settingsScreen(comp)).not.toContain("test-token-123");
	});

	it("leaves the global settings search field on Escape before closing the selector", () => {
		let cancelCount = 0;
		const comp = createSelector(() => {
			cancelCount++;
		});

		comp.type("/b");
		expect(banner(comp)).toContain(" b ");

		comp.press("escape");
		expect(cancelCount).toBe(0);
		expect(banner(comp)).toContain(" b ");
		comp.press("escape");
		expect(cancelCount).toBe(0);
		expect(settingsScreen(comp)).not.toMatch(/\d+ match/);

		comp.press("escape");
		expect(cancelCount).toBe(1);
	});

	it("puts the exact global settings search hit before incidental matches", () => {
		const comp = createSelector();
		comp.type("/fetch provider");
		comp.press("enter");

		const rendered = settingsScreen(comp);
		const providersIndex = rendered.indexOf("Providers");
		const appearanceIndex = rendered.indexOf("Appearance");

		expect(rendered).toContain("Fetch Provider");
		expect(rendered).not.toContain("Include Model in Prompt");
		expect(rendered).not.toContain("Service Tier");
		expect(providersIndex).toBeGreaterThanOrEqual(0);
		if (appearanceIndex >= 0) {
			expect(appearanceIndex).toBeGreaterThan(providersIndex);
		}
	});

	it("supports editor hotkeys in the global search bar", () => {
		const comp = createSelector();

		// alt+backspace deletes the trailing word from the query.
		comp.type("/image provider");
		comp.press("alt+backspace");
		expect(banner(comp)).toContain("image");
		expect(banner(comp)).not.toContain("provider");

		// Arrow keys move the cursor; typing inserts mid-query instead of appending.
		comp.press("ctrl+u"); // clears the query before the cursor
		comp.type("model");
		for (let i = 0; i < 5; i++) comp.press("left");
		comp.type("x");
		expect(banner(comp)).toContain("xmodel");
	});

	it("delegates Escape to an open settings submenu before closing the selector", () => {
		let cancelCount = 0;
		cfgMemoryBackend.set(settings, "off");
		const comp = createSelector(() => {
			cancelCount++;
		});
		focusMemoryTab(comp);

		comp.press("enter");
		comp.press("escape");
		expect(cancelCount).toBe(0);
		expect(settingsScreen(comp)).toContain("Memory Backend");

		comp.press("escape");
		expect(cancelCount).toBe(1);
	});
});
