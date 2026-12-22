import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import { YAML } from "bun";

const FORK = "app.session.fork";
const NEW = "app.session.new";

let agentDir: string;
let tomlPath: string;
let yamlPath: string;

beforeEach(async () => {
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "npi-keybindings-toml-"));
	tomlPath = path.join(agentDir, "keybindings.toml");
	yamlPath = path.join(agentDir, "keybindings.yml");
});

afterEach(async () => {
	await fs.rm(agentDir, { recursive: true, force: true });
});

// create() updates the global keybinding manager. Retain the manager it returns
// for each test without leaking the global change to other tests.
function create(inheritedAgentDir = agentDir): KeybindingsManager {
	const previous = getKeybindings();
	try {
		return KeybindingsManager.create(agentDir, { inheritedAgentDir });
	} finally {
		setKeybindings(previous);
	}
}

describe("keybindings.toml", () => {
	it("keeps ordered copy chords separate from alternatives and excludes reserved speech steps", async () => {
		await Bun.write(tomlPath, '"app.transcript.copyMode" = ["alt+a  ctrl+n", "f8", "alt+a ctrl+space"]\n');
		const manager = create();
		expect(manager.getSequences("app.transcript.copyMode")).toEqual([["alt+a", "ctrl+n"]]);
		expect(manager.matchesId("alt+a", "app.transcript.copyMode")).toBe(false);
		expect(manager.matchesId("ctrl+n", "app.transcript.copyMode")).toBe(false);
		expect(manager.matchesId("f8", "app.transcript.copyMode")).toBe(true);
		expect(manager.matchesId("ctrl+space", "app.stt.toggle")).toBe(true);
	});

	it.each(["yml", "yaml"])("replaces the entire %s file, not just overlapping bindings", async extension => {
		await Bun.write(path.join(agentDir, `keybindings.${extension}`), `${FORK}: alt+f\n${NEW}: alt+n\n`);
		await Bun.write(tomlPath, `"${FORK}" = "ctrl+f"\n`);

		const manager = create();
		expect(manager.keysFor(FORK)).toEqual(["ctrl+f"]);
		expect(manager.keysFor(NEW)).toEqual(KeybindingsManager.inMemory().keysFor(NEW));
	});

	it("loads a TOML-only profile without materializing YAML", async () => {
		await Bun.write(tomlPath, `"${FORK}" = ["ctrl+f", "alt+f"]\n`);

		expect(create().keysFor(FORK)).toEqual(["ctrl+f", "alt+f"]);
		expect(await Bun.file(yamlPath).exists()).toBe(false);
	});

	it("does not migrate legacy JSON when TOML exists", async () => {
		await Bun.write(path.join(agentDir, "keybindings.json"), '{"fork":"alt+f"}');
		await Bun.write(tomlPath, `"${FORK}" = "ctrl+f"\n`);

		expect(create().keysFor(FORK)).toEqual(["ctrl+f"]);
		expect(await Bun.file(yamlPath).exists()).toBe(false);
	});

	it("warns and skips a malformed TOML file without reading YAML or overwriting either file", async () => {
		const malformed = `"${FORK}" = [\n`;
		const yaml = `${FORK}: alt+f\n`;
		await Bun.write(tomlPath, malformed);
		await Bun.write(yamlPath, yaml);

		const warn = spyOn(logger, "warn");
		try {
			const manager = create();
			expect(manager.keysFor(FORK)).toEqual(KeybindingsManager.inMemory().keysFor(FORK));
			expect(warn).toHaveBeenCalledWith(
				"Failed to parse keybindings config",
				expect.objectContaining({ path: tomlPath }),
			);
			expect(manager.setPersisted(FORK, ["ctrl+f"])).toBe(false);
		} finally {
			warn.mockRestore();
		}
		expect(await Bun.file(tomlPath).text()).toBe(malformed);
		expect(await Bun.file(yamlPath).text()).toBe(yaml);
	});

	it("does not activate YAML when a TOML directory entry cannot be read", async () => {
		await fs.mkdir(tomlPath);
		await Bun.write(yamlPath, `${FORK}: alt+f\n`);

		expect(create().keysFor(FORK)).toEqual(KeybindingsManager.inMemory().keysFor(FORK));
	});

	it("migrates legacy TOML names without changing YAML or untouched TOML bindings", async () => {
		const untouched = `"${NEW}" = 'alt+n' # keep this comment\n`;
		const yaml = "fork: alt+f\n";
		await Bun.write(tomlPath, `fork = "ctrl+f"\n${untouched}`);
		await Bun.write(yamlPath, yaml);

		expect(create().keysFor(FORK)).toEqual(["ctrl+f"]);
		const saved = await Bun.file(tomlPath).text();
		expect(parseSettingsToml(saved)).toEqual({ [FORK]: "ctrl+f", [NEW]: "alt+n" });
		expect(saved).toContain(untouched);
		expect(await Bun.file(yamlPath).text()).toBe(yaml);
	});

	it("writes just the requested binding to the named profile TOML and leaves inheritance read-only", async () => {
		const defaultAgentDir = path.join(agentDir, "default-agent");
		const inheritedTomlPath = path.join(defaultAgentDir, "keybindings.toml");
		const inheritedToml = 'newSession = "alt+n"\n';
		const untouched = '"app.clipboard.copyLine" = "alt+l" # keep this comment\n';
		const yaml = `${FORK}: alt+f\n`;
		await Bun.write(inheritedTomlPath, inheritedToml);
		await Bun.write(path.join(defaultAgentDir, "keybindings.yml"), `${NEW}: ctrl+n\n`);
		await Bun.write(tomlPath, `"${FORK}" = "ctrl+f"\n${untouched}`);
		await Bun.write(yamlPath, yaml);

		const manager = create(defaultAgentDir);
		expect(manager.keysFor(NEW)).toEqual(["alt+n"]);
		expect(manager.setPersisted(FORK, ["ctrl+shift+f"])).toBe(true);
		expect(manager.keysFor(FORK)).toEqual(["ctrl+shift+f"]);
		expect(manager.keysFor(NEW)).toEqual(["alt+n"]);
		const saved = await Bun.file(tomlPath).text();
		expect(parseSettingsToml(saved)).toEqual({ [FORK]: ["ctrl+shift+f"], "app.clipboard.copyLine": "alt+l" });
		expect(saved).toContain(untouched);
		expect(await Bun.file(inheritedTomlPath).text()).toBe(inheritedToml);
		expect(await Bun.file(yamlPath).text()).toBe(yaml);
	});

	it("retains the system-reserved binding in TOML profiles", async () => {
		await Bun.write(tomlPath, `"app.stt.toggle" = "alt+s"\n"${FORK}" = ["ctrl+space", "ctrl+f"]\n`);

		const manager = create();
		expect(manager.keysFor("app.stt.toggle")).toEqual(KeybindingsManager.inMemory().keysFor("app.stt.toggle"));
		expect(manager.keysFor(FORK)).toEqual(["ctrl+f"]);
	});

	it("still loads and saves YAML when no TOML exists", async () => {
		await Bun.write(yamlPath, `${FORK}: ctrl+f\n`);

		const manager = create();
		expect(manager.keysFor(FORK)).toEqual(["ctrl+f"]);
		expect(manager.setPersisted(NEW, ["alt+n"])).toBe(true);
		expect(YAML.parse(await Bun.file(yamlPath).text())).toEqual({ [FORK]: "ctrl+f", [NEW]: ["alt+n"] });
		expect(await Bun.file(tomlPath).exists()).toBe(false);
	});
});
