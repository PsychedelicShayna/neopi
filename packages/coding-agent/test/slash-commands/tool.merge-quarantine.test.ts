// merge-quarantine: from tool.test.ts; the legacy native settings selector was removed in the JSX migration.
import { describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { settingsToolEntries } from "@oh-my-pi/pi-coding-agent/config/tool-settings";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { SettingsList } from "@oh-my-pi/pi-tui/components/settings-list";
import type { DescribeContext } from "@oh-my-pi/pi-tui/native/node";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { ensureThemeSync } from "@oh-my-pi/pi-tui/theme/theme";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import { harness, disposals } from "../helpers/tool-slash";

describe("Settings Tools catalogue", () => {
	const cx: DescribeContext = {
		cols: 120,
		dark: true,
		reduceMotion: false,
		supports: () => true,
		feature: () => true,
	};

	function settingsPanel(prepareRegistry?: (registry: ReadonlyMap<string, Tool>) => void) {
		ensureThemeSync();
		const fixture = harness(true);
		prepareRegistry?.(fixture.registry);
		const host = createSettingsHost(fixture.session.settings, "session");
		const onChange = vi.fn();
		const selector = new SettingsSelectorComponent(
			{
				settings: host,
				tools: () => settingsToolEntries(fixture.session.getToolInventory()),
				plugins: createPluginSettingsHost(os.tmpdir()),
				availableThinkingLevels: [],
				thinkingLevel: undefined,
				availableThemes: [],
				providers: [],
			},
			{ onChange, onCancel: () => {} },
		);
		disposals.push(async () => selector.dispose());
		const prefs = (): TspPrefsProps => {
			const page = selector.describe(cx);
			if (page.k !== "prefs" || !page.p) throw new Error("Expected native preferences");
			return page.p;
		};
		selector.handleNativeEvent({ type: "action", act: "page", value: "tools", key: "", mods: [] });
		return { ...fixture, selector, prefs, host, onChange };
	}

	it("renders each builtin once and groups available tools by the live canonical catalogue", () => {
		const { prefs, session, host, device, execute } = settingsPanel();
		const [available, other] = prefs().sections.filter(section => section.rows.length > 0);
		expect(available?.id).toBe("in-this-session");
		expect(other?.id).toBe("other-tools");
		const enabled = session
			.getToolCatalogEntries()
			.map(tool => tool.name)
			.sort();
		expect(available?.rows.map(row => row.label).sort()).toEqual(enabled);
		expect(other?.rows.find(row => row.label === "edit")?.hint).toContain("Called as apply_patch");
		const allNames = [...available!.rows, ...other!.rows].map(row => row.label).sort();
		expect(allNames).toEqual(
			[...BUILTIN_TOOL_NAMES, ...HIDDEN_TOOL_NAMES, device.name, "mcp__fixture_eval", "inactive"].sort(),
		);
		for (const [name, status] of [
			["read", "Direct"],
			[device.name, "Via command"],
			["mcp__fixture_eval", "Via eval"],
		]) {
			expect(available?.rows.find(row => row.label === name)?.control).toEqual({
				k: "action",
				label: status,
				act: "tool-settings",
			});
		}
		for (const row of settingsToolEntries(session.getToolInventory())) {
			expect(host.entries.filter(entry => entry.path === row.setting)).toHaveLength(1);
		}
		expect(execute).not.toHaveBeenCalled();
	});

	it("uses a supported text hint in Preferences and a muted span in the generic native card", () => {
		const { prefs, selector } = settingsPanel();
		const preferencesRow = prefs()
			.sections.find(section => section.id === "other-tools")
			?.rows.find(row => row.label === "irc");
		expect(preferencesRow?.hint).toMatch(/^Unavailable · Not loaded for this session/);
		expect(preferencesRow?.control).toEqual({ k: "action", label: "Open setting", act: "tool-settings" });
		expect(preferencesRow?.disabled).toBeUndefined();
		expect(preferencesRow).not.toHaveProperty("muted");

		const fallbackContext: DescribeContext = { ...cx, supports: kind => kind !== "prefs" };
		const card = selector.describe(fallbackContext);
		const list = card.c?.find(child => child instanceof SettingsList);
		const listNode = list?.describe(fallbackContext).c?.find(child => "k" in child && child.k === "list");
		if (!list || !listNode || !("k" in listNode)) throw new Error("Expected generic native settings list");
		const row = listNode.c?.find(child => "k" in child && child.key === "__tool:irc");
		expect(row).toMatchObject({ k: "item", p: { label: [{ t: "irc", s: "muted" }] } });
		list.handleNativeEvent({ type: "activate", item: "__tool:irc", key: "list" });
		expect(prefs().focus).toBe("task.crossInstance");
	});

	it("does not read a registered tool's description even when it has no summary", () => {
		const describeTool = vi.fn(() => "/private/workspace/profile.txt");
		const { prefs } = settingsPanel(registry => {
			const tool = registry.get("inactive")!;
			expect(tool.summary).toBeUndefined();
			Object.defineProperty(tool, "description", { get: describeTool });
		});
		expect(JSON.stringify(prefs().sections)).not.toContain("/private/workspace");
		expect(describeTool).not.toHaveBeenCalled();
	});

	it("keeps registered tool summaries out of Settings", () => {
		const { prefs, device } = settingsPanel();
		expect(device.summary).toBe("Summary for mcp:Server/Query");
		const row = prefs()
			.sections.find(section => section.id === "in-this-session")
			?.rows.find(entry => entry.label === device.name);
		expect(row?.hint).toContain("Registered tool");
		expect(row?.hint).not.toContain(device.summary!);
	});

	it("updates a mounted tool arriving in an open panel without leaking a removed registration", () => {
		const { prefs, source, registry, device } = settingsPanel();
		const mounts = source.toolCommands!.mountedNames;
		const name = "mcp__late_tool";
		prefs();
		registry.set(name, { ...device, name });
		mounts.add(name);
		expect(
			prefs()
				.sections.find(section => section.id === "in-this-session")
				?.rows.find(row => row.label === name)?.control,
		).toMatchObject({ label: "Via command" });
		mounts.delete(name);
		expect(
			prefs()
				.sections.find(section => section.id === "other-tools")
				?.rows.find(row => row.label === name)?.hint,
		).toContain("Unavailable · Loaded but not enabled");
		registry.delete(name);
		expect(
			prefs()
				.sections.flatMap(section => section.rows)
				.some(row => row.label === name),
		).toBe(false);
	});

	it("links IRC and Chronicler recall to their existing settings without changing scope or values", () => {
		const { prefs, host, selector, onChange, session } = settingsPanel();
		for (const [tool, page, setting] of [
			["irc", "tasks", "task.crossInstance"],
			["chronicle_recall", "chronicler", "chronicler.recall.enabled"],
		]) {
			prefs();
			selector.handleNativeEvent({ type: "select", item: `__tool:${tool}`, key: "" });
			selector.handleInput(" ");
			selector.handleInput("\x7f");
			expect(prefs().page).toBe("tools");
			if (tool === "irc") selector.handleInput("\r");
			else
				selector.handleNativeEvent({
					type: "action",
					act: "tool-settings",
					value: `__tool:${tool}`,
					key: "",
					mods: [],
				});
			const opened = prefs();
			expect(opened.page).toBe(page);
			expect(opened.focus).toBe(setting);
			expect(opened.sections.flatMap(section => section.rows).filter(row => row.id === setting)).toHaveLength(1);
			expect(host.scope).toBe("session");
			expect(host.own?.(setting)).toBeUndefined();
			selector.handleNativeEvent({ type: "action", act: "page", value: "tools", key: "", mods: [] });
		}
		expect(onChange).not.toHaveBeenCalled();
		expect(session.getToolCatalogEntries().some(tool => tool.name === "irc")).toBe(false);
	});
});
