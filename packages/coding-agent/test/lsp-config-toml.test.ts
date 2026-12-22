import { afterEach, beforeEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import * as config from "../src/config";
import { getAdapterConfigs } from "../src/dap/config";
import * as discovery from "../src/discovery/helpers";
import { loadConfig, parseConfigContent } from "../src/lsp/config";
import { configFileSources } from "../src/utils/config-file-sources";

let root: string;
let cwd: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "lsp-"));
	cwd = path.join(root, "project");
	const getConfigDirPaths = config.getConfigDirPaths;
	spyOn(config, "getConfigDirPaths").mockImplementation((subpath, options) =>
		options?.user ? [path.join(root, "agent", subpath)] : getConfigDirPaths(subpath, options),
	);
	spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	spyOn(discovery, "getPreloadedPluginRoots").mockReturnValue([]);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(root, { recursive: true, force: true });
});

function yamlServer(name: string, command: string): string {
	return `${name}:\n  command: ${JSON.stringify(command)}\n  fileTypes: [".toml-test"]\n  rootMarkers: ["."]\n`;
}

function tomlServer(name: string, command: string): string {
	return `[servers.${name}]\ncommand = ${JSON.stringify(command)}\nfileTypes = [".toml-test"]\nrootMarkers = ["."]\n`;
}

test("plain LSP TOML replaces both YAML extensions once per location, without replacing JSON or dotted YAML", async () => {
	const project = path.join(cwd, ".omp");
	await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ idleTimeoutMs: 700 }));
	await Bun.write(path.join(cwd, "lsp.yaml"), yamlServer("yaml-only", "yaml-cmd"));
	await Bun.write(path.join(cwd, "lsp.yml"), yamlServer("yml-only", "yml-cmd"));
	await Bun.write(path.join(cwd, ".lsp.yml"), yamlServer("dotted-only", "dotted-cmd"));
	await Bun.write(path.join(cwd, "lsp.toml"), tomlServer("toml-probe", process.execPath));
	await Bun.write(path.join(project, "lsp.toml"), tomlServer("toml-probe", "lower-priority"));

	const parsedPaths = configFileSources("lsp", cwd, (content, filePath) => {
		parseConfigContent(content, filePath);
		return filePath;
	}).flatMap(source => source.read() ?? []);
	const lsp = loadConfig(cwd);

	expect(parsedPaths).toEqual([
		path.join(cwd, "lsp.json"),
		path.join(cwd, "lsp.toml"),
		path.join(cwd, ".lsp.yml"),
		path.join(project, "lsp.toml"),
	]);
	expect(lsp.servers["toml-probe"]?.command).toBe(process.execPath);
	expect(lsp.unresolved?.["yaml-only"]).toBeUndefined();
	expect(lsp.unresolved?.["yml-only"]).toBeUndefined();
	expect(lsp.idleTimeoutMs).toBe(700);
});

test("a dotted LSP TOML-only config loads and overrides lower-priority settings", async () => {
	await Bun.write(path.join(root, "agent", "lsp.yaml"), "idleTimeoutMs: 100\n");
	await Bun.write(path.join(cwd, ".omp", ".lsp.toml"), "idleTimeoutMs = 200\n");

	expect(loadConfig(cwd).idleTimeoutMs).toBe(200);
});

test("invalid LSP TOML warns once and never falls back to its YAML files", async () => {
	const filePath = path.join(cwd, "lsp.toml");
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	await Bun.write(path.join(cwd, ".omp", "lsp.yml"), "idleTimeoutMs: 100\n");
	await Bun.write(path.join(cwd, "lsp.yaml"), "idleTimeoutMs: 200\n");
	await Bun.write(path.join(cwd, "lsp.yml"), "idleTimeoutMs: 300\n");
	await Bun.write(filePath, "idleTimeoutMs = [");

	expect(loadConfig(cwd).idleTimeoutMs).toBe(100);
	expect(warn.mock.calls.filter(([, fields]) => fields?.path === filePath)).toHaveLength(1);
});

test("no LSP TOML preserves both YAML extensions and their precedence", async () => {
	await Bun.write(path.join(cwd, "lsp.yaml"), `idleTimeoutMs: 100\n${yamlServer("from-yaml", "from-yaml")}`);
	await Bun.write(path.join(cwd, "lsp.yml"), `idleTimeoutMs: 200\n${yamlServer("from-yml", "from-yml")}`);

	const lsp = loadConfig(cwd);
	expect(lsp.idleTimeoutMs).toBe(100);
	expect(lsp.unresolved?.["from-yaml"]?.command).toBe("from-yaml");
	expect(lsp.unresolved?.["from-yml"]?.command).toBe("from-yml");
});

test("a marketplace plugin's referenced YAML path honors its TOML sibling", async () => {
	const plugin = path.join(root, "market", "plugins", "fixture");
	spyOn(discovery, "getPreloadedPluginRoots").mockReturnValue([
		{
			id: "fixture@market",
			marketplace: "market",
			plugin: "fixture",
			version: "1",
			path: plugin,
			scope: "project",
			origin: "claude",
		},
	]);
	await Bun.write(
		path.join(root, "market", "marketplace.json"),
		JSON.stringify({ plugins: [{ name: "fixture", lspServers: "custom.yaml" }] }),
	);
	await Bun.write(path.join(plugin, "custom.yaml"), `idleTimeoutMs: 100\n${yamlServer("yaml-plugin", "yaml-cmd")}`);
	await Bun.write(path.join(plugin, "custom.toml"), "idleTimeoutMs = 200\n");
	await fs.mkdir(cwd);

	const lsp = loadConfig(cwd);
	expect(lsp.idleTimeoutMs).toBe(200);
	expect(lsp.unresolved?.["yaml-plugin"]).toBeUndefined();

	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	await Bun.write(path.join(plugin, "custom.toml"), "idleTimeoutMs = [");
	expect(loadConfig(cwd).idleTimeoutMs).toBeUndefined();
	expect(warn.mock.calls.filter(([, fields]) => fields?.path === path.join(plugin, "custom.toml"))).toHaveLength(1);
});

test("a dotted DAP TOML sibling replaces dotted YAML with the same rule", async () => {
	await Bun.write(path.join(cwd, ".dap.yml"), "dap-probe:\n  command: yaml-cmd\n  args: [yaml-arg]\n");
	await Bun.write(path.join(cwd, ".dap.toml"), '[adapters.dap-probe]\ncommand = "toml-cmd"\n');

	expect(getAdapterConfigs(cwd)["dap-probe"]).toMatchObject({ command: "toml-cmd", args: [] });
});
