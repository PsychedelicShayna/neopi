import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import { Settings } from "../src/config/settings";
import { cfgAutoResume, cfgColorBlindMode } from "../src/modes/settings";

let root: string;
let sidecarDir: string;
let yamlPath: string;
let tomlPath: string;
beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "settings-session-"));
	sidecarDir = path.join(root, "sessions", "conversation");
	yamlPath = path.join(sidecarDir, "settings.yml");
	tomlPath = path.join(sidecarDir, "settings.toml");
	await fs.mkdir(sidecarDir, { recursive: true });
});
afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

async function sessionSettings(): Promise<Settings> {
	const cwd = path.join(root, "project");
	await fs.mkdir(cwd, { recursive: true });
	const settings = await Settings.loadReadOnly({ cwd, agentDir: path.join(root, "profile") });
	await settings.attachSessionFile(path.join(root, "sessions", "conversation.jsonl"));
	return settings;
}

async function overlaySettings(...configFiles: string[]): Promise<Settings> {
	const cwd = path.join(root, "project");
	await fs.mkdir(cwd, { recursive: true });
	return Settings.loadIsolated({ cwd, agentDir: path.join(root, "profile"), configFiles });
}

describe("session settings TOML sidecar", () => {
	it("overlays settings.yml per top-level key, including explicit TOML clears", async () => {
		await Bun.write(yamlPath, "autoResume: true\ncolorBlindMode: false\n");
		await Bun.write(tomlPath, "colorBlindMode = true\n");
		const settings = await sessionSettings();
		expect(settings.readScopeValue(cfgColorBlindMode, "session")).toBe(true);
		expect(settings.readScopeValue(cfgAutoResume, "session")).toBe(true);

		await Bun.write(tomlPath, 'colorBlindMode = true\n__npi = { version = 1, null_paths = ["/autoResume"] }\n');
		await settings.reloadSessionSettings();
		expect(settings.readScopeValue(cfgAutoResume, "session")).toBeUndefined();
	});

	it("loads a TOML-only sidecar and picks up external TOML edits on recheck", async () => {
		await Bun.write(tomlPath, "colorBlindMode = true\n");
		const settings = await sessionSettings();
		expect(settings.readScopeValue(cfgColorBlindMode, "session")).toBe(true);

		await Bun.write(tomlPath, "colorBlindMode = false\n");
		await settings.recheckSettingsFiles("session");
		expect(settings.readScopeValue(cfgColorBlindMode, "session")).toBe(false);
		expect(await Bun.file(yamlPath).exists()).toBe(false);
	});

	it("saves to settings.toml when it exists, leaving settings.yml bytes untouched", async () => {
		const yaml = "# keep\nautoResume: true\ncolorBlindMode: false\n";
		await Bun.write(yamlPath, yaml);
		await Bun.write(tomlPath, "# toml comment\ncolorBlindMode = true\n");
		const settings = await sessionSettings();

		settings.writeScopeValue(cfgColorBlindMode, false, "session");
		settings.writeScopeValue(cfgAutoResume, undefined, "session");
		await settings.saveSessionSettings();

		expect(await Bun.file(yamlPath).text()).toBe(yaml);
		const saved = await Bun.file(tomlPath).text();
		expect(saved).toContain("# toml comment\n");
		expect(parseSettingsToml(saved)).toEqual({ colorBlindMode: false, autoResume: null });
		expect(settings.hasUnsavedSessionSettings).toBe(false);

		const resumed = await sessionSettings();
		expect(resumed.readScopeValue(cfgColorBlindMode, "session")).toBe(false);
		expect(resumed.readScopeValue(cfgAutoResume, "session")).toBeUndefined();
	});

	it("cleans retired Classifier references on save even with a TOML sibling", async () => {
		await Bun.write(
			yamlPath,
			"# keep\nautoResume: true\nmodelRoles:\n  classifier: example/old\n  reviewer: '@classifier'\n",
		);
		await Bun.write(tomlPath, "colorBlindMode = true\n");
		const settings = await sessionSettings();
		expect(settings.getModelRole("reviewer")).toBe("example/old");
		expect(settings.startupWarnings).toContainEqual(expect.stringContaining("Removed Classifier"));
		settings.writeScopeValue(cfgColorBlindMode, false, "session");
		await settings.saveSessionSettings();

		const saved = await Bun.file(yamlPath).text();
		expect(saved).toContain("# keep\nautoResume: true\n");
		expect(saved).not.toContain("@classifier");
		const resumed = await sessionSettings();
		expect(resumed.getModelRole("reviewer")).toBe("example/old");
		expect(resumed.startupWarnings).not.toContainEqual(expect.stringContaining("Removed Classifier"));
		expect(resumed.readScopeValue(cfgColorBlindMode, "session")).toBe(false);
	});

	it("fails closed on invalid TOML instead of falling back to settings.yml", async () => {
		await Bun.write(yamlPath, "colorBlindMode: true\n");
		await Bun.write(tomlPath, "colorBlindMode = [broken\n");
		await expect(sessionSettings()).rejects.toThrow(tomlPath);
	});

	it("keeps YAML validation when an empty TOML sibling masks nothing", async () => {
		await Bun.write(yamlPath, "colorBlindMode: 3\n");
		await Bun.write(tomlPath, "");
		await expect(sessionSettings()).rejects.toThrow("colorBlindMode");
		await Bun.write(tomlPath, "colorBlindMode = true\n");
		expect((await sessionSettings()).readScopeValue(cfgColorBlindMode, "session")).toBe(true);
	});

	it("YAML-only sidecars save to YAML and never create TOML", async () => {
		await Bun.write(yamlPath, "colorBlindMode: false\n");
		const settings = await sessionSettings();
		settings.writeScopeValue(cfgColorBlindMode, true, "session");
		await settings.saveSessionSettings();
		// Unchanged YAML writer: stringifyYamlConfig emits no trailing newline.
		expect(await Bun.file(yamlPath).text()).toBe("colorBlindMode: true");
		expect(await Bun.file(tomlPath).exists()).toBe(false);
	});
});

describe("explicit config overlays with TOML", () => {
	it("accepts a .toml overlay directly", async () => {
		const overlay = path.join(root, "overlay.toml");
		await Bun.write(overlay, "colorBlindMode = true\n");
		expect(cfgColorBlindMode.get(await overlaySettings(overlay))).toBe(true);
	});

	it("lets the X.toml sibling replace its X.yml overlay per top-level key", async () => {
		const overlay = path.join(root, "overlay.yml");
		await Bun.write(overlay, "colorBlindMode: false\nautoResume: true\n");
		await Bun.write(path.join(root, "overlay.toml"), "colorBlindMode = true\n");
		const settings = await overlaySettings(overlay);
		expect(cfgColorBlindMode.get(settings)).toBe(true);
		expect(cfgAutoResume.get(settings)).toBe(true);
	});

	it("rejects missing .toml overlays and invalid siblings", async () => {
		await expect(overlaySettings(path.join(root, "missing.toml"))).rejects.toThrow("Config overlay not found");
		const overlay = path.join(root, "overlay.yaml");
		await Bun.write(overlay, "colorBlindMode: true\n");
		await Bun.write(path.join(root, "overlay.toml"), "colorBlindMode = [broken\n");
		await expect(overlaySettings(overlay)).rejects.toThrow("Failed to parse config overlay");
	});

	it("keeps YAML-only and extensionless overlays unchanged", async () => {
		const yaml = path.join(root, "plain.yml");
		await Bun.write(yaml, "colorBlindMode: true\n");
		expect(cfgColorBlindMode.get(await overlaySettings(yaml))).toBe(true);
		const extensionless = path.join(root, "overlay");
		await Bun.write(extensionless, "colorBlindMode: true\n");
		expect(cfgColorBlindMode.get(await overlaySettings(extensionless))).toBe(true);
	});
});
