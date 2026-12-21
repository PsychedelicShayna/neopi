import { afterAll, afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { parseSettingsToml } from "@oh-my-pi/pi-coding-agent/config/settings-toml";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { SettingsWindow } from "../../src/ui/overlays/settings/settings";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

import { cfgTaskPerCallModelAllow } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgSearxngEndpoint } from "@oh-my-pi/pi-coding-agent/web/settings";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

let state: SettingsTestState | undefined;
let tempDir: TempDir;
let agentDir: string;
let projectDir: string;

beforeEach(() => {
	state = beginSettingsTest();
	tempDir = TempDir.createSync("@pi-settings-panel-clear-");
	agentDir = tempDir.join("agent");
	projectDir = tempDir.join("project");
	for (const dir of [agentDir, projectDir]) fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => {
	restoreSettingsTestState(state);
	state = undefined;
	AgentStorage.close();
	tempDir.removeSync();
});

it.each(["yaml", "toml"])(
	"clearing a settings-panel text field persists in %s so its env fallback applies again",
	async format => {
		Bun.env.SEARXNG_ENDPOINT = "https://env.example";
		Bun.env.HINDSIGHT_API_TOKEN = "env-secret";
		const configPath = path.join(agentDir, "config.yml");
		await Bun.write(configPath, YAML.stringify({ searxng: { endpoint: "https://cfg.example" }, temperature: 0.4 }));
		const yaml = await Bun.file(configPath).text();
		const tomlPath = path.join(agentDir, "config.toml");
		if (format === "toml") await Bun.write(tomlPath, "# user preferences\n");
		await Settings.init({ cwd: projectDir, agentDir });
		const host = createSettingsHost();
		// The panel edits the configured layers: env values are never shown or pre-filled.
		expect(host.get("hindsight.apiToken")).toBeUndefined();

		const term = createTestTerminal(
			() => ({
				layer: SettingsWindow({
					context: {
						availableThinkingLevels: [],
						availableThemes: ["dark"],
						providers: [],
						settings: host,
						plugins: createPluginSettingsHost(projectDir),
					},
					callbacks: { onChange: () => {}, onCancel: () => {} },
				}),
			}),
			{ columns: 120, rows: 40 },
		);
		try {
			term.focus(term.surface.layer()[0] ?? null);
			term.type("searxng endpoint");
			term.press("enter"); // open the text field
			term.press("ctrl+u"); // clear it
			term.press("enter"); // submit
		} finally {
			term.dispose();
		}

		expect(cfgSearxngEndpoint.get(settings)).toBe("https://env.example");
		await settings.flush();
		if (format === "yaml") expect(YAML.parse(await Bun.file(configPath).text())).toEqual({ temperature: 0.4 });
		else {
			expect(await Bun.file(configPath).text()).toBe(yaml);
			expect(parseSettingsToml(await Bun.file(tomlPath).text()).searxng).toBeNull();
		}
		await settings.reloadFromDisk();
		expect(cfgSearxngEndpoint.get(settings)).toBe("https://env.example");
	},
);

it("hides a scoped project's per-call allowlist editor even when the global singleton belongs to another project", async () => {
	const projectConfig = path.join(getProjectAgentDir(projectDir), "settings.json");
	fs.mkdirSync(path.dirname(projectConfig), { recursive: true });
	await Bun.write(projectConfig, JSON.stringify({ task: { perCallModelAllow: ["mock/target"] } }));
	await Settings.init({ cwd: tempDir.join("other-project"), agentDir });
	const scope = await Settings.loadReadOnly({ cwd: projectDir, agentDir });
	expect(cfgTaskPerCallModelAllow.provenance(scope)).toBe("project");
	expect(cfgTaskPerCallModelAllow.provenance(Settings.instance)).not.toBe("project");
	const entry = createSettingsHost(scope).entries.find(candidate => candidate.path === "task.perCallModelAllow");
	expect(entry?.condition?.()).toBe(false);
});

it("keeps the per-call allowlist editor when only the global layer supplies it", async () => {
	await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ task: { perCallModelAllow: ["mock/target"] } }));
	const scope = await Settings.init({ cwd: projectDir, agentDir });
	const entry = createSettingsHost(scope).entries.find(candidate => candidate.path === "task.perCallModelAllow");
	expect(entry?.condition?.()).toBe(true);
});
