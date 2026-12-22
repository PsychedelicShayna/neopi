import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "yaml";
import Config from "../src/commands/config";
import { parseSettingsToml } from "../src/config/settings-toml";
import {
	convertAllFamiliesToToml,
	convertFrontmatterToToml,
	convertSecretsYamlToToml,
	convertSettingsFileToToml,
} from "../src/config/settings-to-toml";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

// `--all` resolves the sessions directory, which the suite storage guard confines to os.tmpdir().
const SCRATCH = os.tmpdir();

let root = "";
let agentDir: string;
let cwd: string;
let projectDir: string;
let state: SettingsTestState | undefined;
beforeEach(async () => {
	state = beginSettingsTest();
	root = await fs.mkdtemp(path.join(SCRATCH, "families-"));
	agentDir = path.join(root, "agent");
	cwd = path.join(root, "project");
	projectDir = path.join(cwd, ".omp");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(projectDir, { recursive: true });
});
afterEach(async () => {
	restoreSettingsTestState(state);
	if (root) await fs.rm(root, { recursive: true, force: true });
});

const FAMILY_SOURCES: [string, string][] = [
	[
		"models.yml",
		"providers:\n  custom:\n    baseUrl: http://localhost:1234\n    apiKey: null\n    future-field: {nested: [1, two, null]}\n    models:\n      - id: m1\n        contextWindow: null\n",
	],
	[
		"WATCHDOG.yaml",
		"advisors:\n  - name: watcher\n    model: null\n    unknown-option: {deep: true}\ncadence: turn\n",
	],
	["keybindings.yml", "app.interrupt: ctrl+c\napp.clear: null\ncustom.unknown: [alt+x, ctrl+y]\n"],
	["lsp.yml", "servers:\n  rust-analyzer:\n    command: rust-analyzer\n    initOptions: null\n    future-key: 3\n"],
	[".dap.yaml", "adapters:\n  lldb:\n    command: lldb-dap\n    env: null\n"],
	["settings.yml", "session-only:\n  value: null\ntheme: dark\n"],
	["overlay.yaml", "custom: {x: null, y: [1, 2]}\n"],
];

describe("to-toml for every YAML family", () => {
	it.each(FAMILY_SOURCES)("converts %s with unknown keys and explicit nulls preserved", async (filename, source) => {
		const sourcePath = path.join(agentDir, filename);
		await Bun.write(sourcePath, source);
		const result = await convertSettingsFileToToml(sourcePath);
		const expectedTarget = path.join(agentDir, `${filename.replace(/\.ya?ml$/, "")}.toml`);
		expect(result.targetPath).toBe(expectedTarget);
		expect(parseSettingsToml(await Bun.file(expectedTarget).text())).toEqual(parse(source));
		expect(result.diagnostics.some(entry => entry.message.includes("Explicit null"))).toBe(true);
		expect(await Bun.file(sourcePath).text()).toBe(source);
		expect((await fs.stat(expectedTarget)).mode & 0o777).toBe(0o600);
	});

	it("wraps the secrets root array under `secrets` and round-trips it", async () => {
		const source =
			"- type: plain\n  content: private-token-value\n  friendlyName: token\n- type: regex\n  content: 'sk-[a-z]+'\n  mode: null\n";
		const sourcePath = path.join(projectDir, "secrets.yml");
		await Bun.write(sourcePath, source);
		const result = await convertSettingsFileToToml(sourcePath);
		expect(result.targetPath).toBe(path.join(projectDir, "secrets.toml"));
		const content = await Bun.file(result.targetPath).text();
		expect(content).toMatch(/^\[\["?secrets"?\]\]$/m);
		expect(parseSettingsToml(content)).toEqual({ secrets: parse(source) });
		expect(JSON.stringify(result.diagnostics)).not.toContain("private-token-value");
		expect(parseSettingsToml(convertSecretsYamlToToml("").content)).toEqual({ secrets: [] });
		expect(() => convertSecretsYamlToToml("key: private-token-value\n")).toThrow("array");
	});

	it("writes markdown frontmatter to a sidecar with raw keys and leaves the markdown untouched", async () => {
		const source =
			"---\nname: reviewer\nallowed-tools: [read, grep]\nthinking-level: null\nnested:\n  kebab-key: 1\n---\n\n# Body\n\nkey: not-frontmatter\n";
		const sourcePath = path.join(agentDir, "agents", "reviewer.md");
		await Bun.write(sourcePath, source);
		const result = await convertSettingsFileToToml(sourcePath);
		expect(result.targetPath).toBe(path.join(agentDir, "agents", "reviewer.toml"));
		expect(parseSettingsToml(await Bun.file(result.targetPath).text())).toEqual({
			name: "reviewer",
			"allowed-tools": ["read", "grep"],
			"thinking-level": null,
			nested: { "kebab-key": 1 },
		});
		expect(await Bun.file(sourcePath).text()).toBe(source);

		const rule = path.join(agentDir, "rules", "style.mdc");
		await Bun.write(rule, "---\r\nglobs: '*.ts'\r\n---\r\nUse tabs.\r\n");
		const ruleResult = await convertSettingsFileToToml(rule);
		expect(ruleResult.targetPath).toBe(path.join(agentDir, "rules", "style.toml"));
		expect(parseSettingsToml(await Bun.file(ruleResult.targetPath).text())).toEqual({ globs: "*.ts" });
	});

	it("rejects markdown without frontmatter and unsupported extensions without writing", async () => {
		const plain = path.join(agentDir, "notes.md");
		await Bun.write(plain, "# Just a document\n");
		await expect(convertSettingsFileToToml(plain)).rejects.toThrow("no YAML frontmatter");
		expect(await Bun.file(path.join(agentDir, "notes.toml")).exists()).toBe(false);
		expect(() => convertFrontmatterToToml("---\nunterminated: true\n")).toThrow("no YAML frontmatter");
		expect(() => convertFrontmatterToToml("----\nname: heading\n----\nbody\n")).toThrow("no YAML frontmatter");
		expect(parseSettingsToml(convertFrontmatterToToml("---\n---\nbody\n").content)).toEqual({});
		const leak = convertFrontmatterToToml("---\n---\nprivate: from-markdown-body\n---\nend\n").content;
		expect(parseSettingsToml(leak)).toEqual({});
		expect(leak).not.toContain("from-markdown-body");
		const json = path.join(agentDir, "models.json");
		await Bun.write(json, "{}");
		await expect(convertSettingsFileToToml(json)).rejects.toThrow(".yml or .yaml");
	});

	it("refuses an existing target without --force and replaces it with --force", async () => {
		const source = path.join(agentDir, "models.yml");
		const target = path.join(agentDir, "models.toml");
		await Bun.write(source, "providers: {}\n");
		await Bun.write(target, "keep = true\n");
		await expect(convertSettingsFileToToml(source)).rejects.toThrow("--force");
		expect(await Bun.file(target).text()).toBe("keep = true\n");
		await convertSettingsFileToToml(source, { force: true });
		expect(parseSettingsToml(await Bun.file(target).text())).toEqual({ providers: {} });

		const md = path.join(agentDir, "skill.md");
		const sidecar = path.join(agentDir, "skill.toml");
		await Bun.write(md, "---\nname: skill\n---\nbody\n");
		await Bun.write(sidecar, "name = 'kept'\n");
		await expect(convertSettingsFileToToml(md)).rejects.toThrow("--force");
		expect(await Bun.file(sidecar).text()).toBe("name = 'kept'\n");
	});

	it("reports comments and aliases by path without printing values", async () => {
		const source = path.join(agentDir, "keybindings.yml");
		await Bun.write(source, "# private comment\nbase: &keys [private-key-value]\ncopy: *keys\n");
		const result = await convertSettingsFileToToml(source);
		expect(result.diagnostics).toContainEqual({ path: "/base", message: "YAML anchor syntax is not carried over" });
		expect(result.diagnostics.some(entry => entry.path === "/copy" && entry.message.includes("alias expanded"))).toBe(
			true,
		);
		expect(result.diagnostics.some(entry => entry.message.includes("comments"))).toBe(true);
		expect(JSON.stringify(result.diagnostics)).not.toContain("private-key-value");
	});

	it("refuses frontmatter when an X.md and X.mdc twin would share X.toml, even with --force", async () => {
		const md = path.join(agentDir, "rules", "style.md");
		await Bun.write(md, "---\nglobs: '*.ts'\n---\nbody\n");
		await Bun.write(path.join(agentDir, "rules", "style.mdc"), "plain twin\n");
		await expect(convertSettingsFileToToml(md, { force: true })).rejects.toThrow("style.mdc also exists");
		expect(await Bun.file(path.join(agentDir, "rules", "style.toml")).exists()).toBe(false);
	});

	it("refuses a target that resolves to its own source, even with --force", async () => {
		const source = path.join(agentDir, "agents", "loop.md");
		const bytes = "---\nname: loop\n---\nbody\n";
		await Bun.write(source, bytes);
		await fs.symlink(source, path.join(agentDir, "agents", "loop.toml"));
		await expect(convertSettingsFileToToml(source, { force: true })).rejects.toThrow("resolves to the source");
		expect(await Bun.file(source).text()).toBe(bytes);
	});
});

describe("to-toml --all", () => {
	it("converts present families, nested frontmatter and session sidecars, and skips absent ones", async () => {
		await Bun.write(path.join(agentDir, "config.yaml"), "theme: dark\n");
		await Bun.write(path.join(agentDir, "models.yml"), "providers: {a: {apiKey: null}}\n");
		await Bun.write(path.join(agentDir, "keybindings.yml"), "app.clear: null\n");
		await Bun.write(path.join(agentDir, "secrets.yml"), "- {type: plain, content: private-token-value}\n");
		await Bun.write(path.join(agentDir, "agents", "reviewer.md"), "---\nallowed-tools: [read]\n---\nbody\n");
		await Bun.write(path.join(agentDir, "skills", "deploy", "SKILL.md"), "---\nname: deploy\n---\nsteps\n");
		await Bun.write(path.join(agentDir, "agents", "notes.md"), "# no frontmatter\n");
		await Bun.write(path.join(agentDir, "skills", "deploy", "reference.md"), "---\nname: not-a-skill-file\n---\n");
		await Bun.write(path.join(agentDir, "agents", "ruled.md"), "----\nname: heading\n----\nbody\n");
		const session = path.join(agentDir, "sessions", "-proj", "2026-12-05_abc", "settings.yml");
		await Bun.write(`${path.dirname(session)}.jsonl`, "");
		const artifact = path.join(path.dirname(session), "local", "settings.yml");
		await Bun.write(artifact, "not: settings\n");
		await Bun.write(session, "theme: light\ncustom: null\n");
		await Bun.write(path.join(projectDir, "WATCHDOG.yml"), "advisors: []\n");
		await Bun.write(path.join(projectDir, "CHAINS.yml"), "chains: {}\n");
		await Bun.write(path.join(projectDir, ".lsp.yaml"), "servers: {}\n");
		await Bun.write(path.join(projectDir, "rules", "style.mdc"), "---\nglobs: '*.ts'\n---\nUse tabs.\n");
		const report = await convertAllFamiliesToToml({ agentDir, cwd });
		expect(report.failures).toEqual([]);
		expect(report.converted.map(result => result.targetPath).sort()).toEqual(
			[
				path.join(agentDir, "config.toml"),
				path.join(agentDir, "models.toml"),
				path.join(agentDir, "keybindings.toml"),
				path.join(agentDir, "secrets.toml"),
				path.join(agentDir, "agents", "reviewer.toml"),
				path.join(agentDir, "skills", "deploy", "SKILL.toml"),
				path.join(path.dirname(session), "settings.toml"),
				path.join(projectDir, "WATCHDOG.toml"),
				path.join(projectDir, ".lsp.toml"),
				path.join(projectDir, "rules", "style.toml"),
			].sort(),
		);
		for (const result of report.converted) expect((await fs.stat(result.targetPath)).mode & 0o777).toBe(0o600);
		expect(parseSettingsToml(await Bun.file(path.join(agentDir, "secrets.toml")).text())).toEqual({
			secrets: [{ type: "plain", content: "private-token-value" }],
		});
		expect(parseSettingsToml(await Bun.file(path.join(agentDir, "agents", "reviewer.toml")).text())).toEqual({
			"allowed-tools": ["read"],
		});
		expect(parseSettingsToml(await Bun.file(path.join(path.dirname(session), "settings.toml")).text())).toEqual({
			theme: "light",
			custom: null,
		});
		expect(await Bun.file(path.join(agentDir, "agents", "notes.toml")).exists()).toBe(false);
		expect(await Bun.file(path.join(agentDir, "agents", "ruled.toml")).exists()).toBe(false);
		expect(await Bun.file(path.join(agentDir, "skills", "deploy", "reference.toml")).exists()).toBe(false);
		expect(await Bun.file(path.join(path.dirname(artifact), "settings.toml")).exists()).toBe(false);
		expect(await Bun.file(path.join(agentDir, "lsp.toml")).exists()).toBe(false);
	});

	it("refuses cross-family collisions on one target, even with --force", async () => {
		await Bun.write(path.join(agentDir, "models.yml"), "providers: {}\n");
		await Bun.write(path.join(agentDir, "models.md"), "---\nnot: models\n---\n");
		const report = await convertAllFamiliesToToml({ agentDir, cwd, force: true });
		expect(report.converted).toEqual([]);
		expect(report.failures).toHaveLength(1);
		expect(report.failures[0].message).toContain("models.yml and models.md both exist");
		expect(await Bun.file(path.join(agentDir, "models.toml")).exists()).toBe(false);
	});

	it("keeps converting after a refusal, never overwrites without --force, and rejects ambiguous stems", async () => {
		await Bun.write(path.join(agentDir, "models.yml"), "providers: {}\n");
		await Bun.write(path.join(agentDir, "models.toml"), "keep = true\n");
		await Bun.write(path.join(agentDir, "lsp.yml"), "servers: {}\n");
		await Bun.write(path.join(agentDir, "lsp.yaml"), "servers: {other: {}}\n");
		await Bun.write(path.join(projectDir, "dap.yml"), "adapters: {}\n");
		const report = await convertAllFamiliesToToml({ agentDir, cwd });
		expect(report.converted.map(result => result.targetPath)).toEqual([path.join(projectDir, "dap.toml")]);
		expect(report.failures.map(failure => path.basename(failure.sourcePath)).sort()).toEqual([
			"lsp.yml",
			"models.yml",
		]);
		expect(report.failures.find(failure => failure.sourcePath.endsWith("models.yml"))?.message).toContain("--force");
		expect(report.failures.find(failure => failure.sourcePath.endsWith("lsp.yml"))?.message).toContain("both exist");
		expect(await Bun.file(path.join(agentDir, "models.toml")).text()).toBe("keep = true\n");
		expect(await Bun.file(path.join(agentDir, "lsp.toml")).exists()).toBe(false);

		const forced = await convertAllFamiliesToToml({ agentDir, cwd, force: true });
		expect(forced.converted.map(result => path.basename(result.targetPath)).sort()).toEqual([
			"dap.toml",
			"models.toml",
		]);
		expect(parseSettingsToml(await Bun.file(path.join(agentDir, "models.toml")).text())).toEqual({ providers: {} });
	});

	it("parses --all, rejects --all with a file, and converts an explicit family file through the CLI", async () => {
		const command = (...args: string[]) =>
			new Config(["to-toml", ...args], { bin: "npi", version: "test", commands: new Map() });
		const parsed = await command("--all", "--force").parse(Config);
		expect(parsed.flags).toMatchObject({ all: true, force: true });
		const previousExitCode = process.exitCode;

		const source = path.join(agentDir, "secrets.yml");
		await Bun.write(source, "# private comment\n- {type: plain, content: private-token-value}\n");
		const log = spyOn(console, "log").mockImplementation(() => {});
		const error = spyOn(console, "error").mockImplementation(() => {});
		try {
			await command("--all", "models.yml").run();
			expect(process.exitCode).toBe(1);
			expect(error.mock.calls.flat().join(" ")).toContain("--all");
			error.mockClear();
			await command(source).run();
			expect(log.mock.calls.flat().join(" ")).toContain("secrets.toml");
			expect(error.mock.calls.flat().join(" ")).toContain("comments");
			expect([...log.mock.calls, ...error.mock.calls].flat().join(" ")).not.toContain("private-token-value");
		} finally {
			process.exitCode = previousExitCode;
			log.mockRestore();
			error.mockRestore();
		}
	});
});
