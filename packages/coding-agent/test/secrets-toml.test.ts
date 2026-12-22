import { afterEach, beforeEach, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { loadSecrets } from "../src/secrets";

let root: string;
let cwd: string;
let agent: string;
let project: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "secrets-"));
	cwd = path.join(root, "project");
	agent = path.join(root, "agent");
	project = path.join(cwd, ".omp");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await fs.rm(root, { recursive: true, force: true });
});

function yamlRule(content: string): string {
	return `- type: plain\n  content: ${content}\n`;
}

function tomlRule(content: string): string {
	return `[[secrets]]\ntype = "plain"\ncontent = "${content}"\n`;
}

test("secrets TOML replaces YAML wholesale at each location", async () => {
	await Bun.write(path.join(agent, "secrets.yml"), yamlRule("global-yaml"));
	await Bun.write(path.join(agent, "secrets.toml"), tomlRule("global-toml"));
	await Bun.write(path.join(project, "secrets.yml"), yamlRule("project-yaml"));
	await Bun.write(path.join(project, "secrets.toml"), tomlRule("project-toml"));

	expect((await loadSecrets(cwd, agent)).map(entry => entry.content)).toEqual(["global-toml", "project-toml"]);
});

test("TOML-only secrets load and project rules still replace matching global rules", async () => {
	await Bun.write(path.join(agent, "secrets.toml"), `${tomlRule("shared-rule")}mode = "obfuscate"\n`);
	await Bun.write(path.join(project, "secrets.toml"), `${tomlRule("shared-rule")}mode = "replace"\n`);

	expect(await loadSecrets(cwd, agent)).toEqual([
		expect.objectContaining({ content: "shared-rule", mode: "replace" }),
	]);
});

test("syntax errors in secrets TOML warn without reading YAML at that location", async () => {
	const filePath = path.join(project, "secrets.toml");
	const warn = spyOn(logger, "warn").mockImplementation(() => {});
	await Bun.write(path.join(agent, "secrets.yml"), yamlRule("global-yaml"));
	await Bun.write(path.join(project, "secrets.yml"), yamlRule("project-yaml"));
	await Bun.write(filePath, "secrets = [");

	expect((await loadSecrets(cwd, agent)).map(entry => entry.content)).toEqual(["global-yaml"]);
	expect(warn).toHaveBeenCalledWith("Failed to load secrets.toml", { path: filePath });
});

test.each(["unrelated = []", 'secrets = "not an array"'])(
	"secrets TOML without an array warns and contributes no rules (%s)",
	async content => {
		const filePath = path.join(agent, "secrets.toml");
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		await Bun.write(path.join(agent, "secrets.yml"), yamlRule("global-yaml"));
		await Bun.write(filePath, content);

		expect(await loadSecrets(cwd, agent)).toEqual([]);
		expect(warn).toHaveBeenCalledWith("secrets.toml must contain a secrets array", { path: filePath });
	},
);

test("secrets YAML remains supported when no TOML exists", async () => {
	await Bun.write(path.join(agent, "secrets.yml"), `${yamlRule("shared-rule")}${yamlRule("global-yaml")}`);
	await Bun.write(path.join(project, "secrets.yml"), `${yamlRule("shared-rule")}  mode: replace\n`);

	expect((await loadSecrets(cwd, agent)).map(({ content, mode }) => [content, mode])).toEqual([
		["global-yaml", "obfuscate"],
		["shared-rule", "replace"],
	]);
});
