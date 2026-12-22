import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { ConfigError, ConfigFile } from "@oh-my-pi/pi-coding-agent/config/config-file";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ModelsConfigFile } from "@oh-my-pi/pi-coding-agent/config/models-config";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

const yaml = "# keep YAML unchanged\nproviders:\n  yaml-only:\n    baseUrl: https://yaml.example.test/v1\n";
const toml = '# keep this TOML comment\n\n[providers.toml-only]\nbaseUrl = "https://toml.example.test/v1"\n';

let directory: string;
let ymlPath: string;
let yamlPath: string;
let tomlPath: string;

beforeEach(async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "models-"));
	ymlPath = path.join(directory, "models.yml");
	yamlPath = path.join(directory, "models.yaml");
	tomlPath = path.join(directory, "models.toml");
});

afterEach(async () => {
	await fs.rm(directory, { recursive: true, force: true });
});

describe("models TOML sibling", () => {
	test("replaces both YAML extensions without merging them", async () => {
		await Bun.write(ymlPath, yaml);
		await Bun.write(yamlPath, yaml);
		await Bun.write(tomlPath, toml);

		for (const basePath of [ymlPath, yamlPath]) {
			const config = ModelsConfigFile.relocate(basePath);
			expect(config.path()).toBe(tomlPath);
			expect(config.load()?.providers).toEqual({ "toml-only": { baseUrl: "https://toml.example.test/v1" } });
		}
	});

	test("loads TOML only and decodes explicit nulls", async () => {
		await Bun.write(tomlPath, toml);
		expect(ModelsConfigFile.relocate(ymlPath).tryLoad().status).toBe("ok");
		expect(await Bun.file(ymlPath).exists()).toBe(false);

		const config = new ConfigFile<{ field: string | null }>("models", type({ field: "string | null" }), ymlPath);
		await Bun.write(tomlPath, '[__npi]\nversion = 1\nnull_paths = ["/field"]\n');
		expect(config.load()).toEqual({ field: null });
	});

	test("rejects invalid TOML on load and save instead of using YAML", async () => {
		await Bun.write(ymlPath, yaml);
		const invalid = "broken = [";
		await Bun.write(tomlPath, invalid);

		const config = ModelsConfigFile.relocate(ymlPath);
		const result = config.tryLoad();
		expect(result.status).toBe("error");
		expect(result.error).toBeInstanceOf(ConfigError);
		expect(String(result.error)).toContain(tomlPath);
		expect(config.load()).toBeNull();
		await expect(config.save({}, null)).rejects.toBeInstanceOf(ConfigError);
		expect(await Bun.file(tomlPath).text()).toBe(invalid);
		expect(await Bun.file(ymlPath).text()).toBe(yaml);
	});

	test("reports the mtime of the selected file as TOML appears, changes, and disappears", async () => {
		await Bun.write(ymlPath, yaml);
		const config = ModelsConfigFile.relocate(ymlPath);
		const yamlMtime = config.getMtimeMs();
		expect(yamlMtime).toBe((await fs.stat(ymlPath)).mtimeMs);

		await Bun.write(tomlPath, toml);
		await fs.utimes(tomlPath, 1_700_000_000, 1_700_000_000);
		expect(config.getMtimeMs()).toBe(1_700_000_000_000);
		await Bun.write(tomlPath, `${toml}# external edit\n`);
		await fs.utimes(tomlPath, 1_700_000_001, 1_700_000_001);
		expect(config.getMtimeMs()).toBe(1_700_000_001_000);

		await fs.unlink(tomlPath);
		expect(config.path()).toBe(ymlPath);
		expect(config.getMtimeMs()).toBe(yamlMtime);
	});

	test("patches TOML under the disk merge, leaving YAML and TOML comments intact", async () => {
		await Bun.write(ymlPath, yaml);
		await Bun.write(tomlPath, toml);
		const config = ModelsConfigFile.relocate(ymlPath);
		const expected = config.tryLoad(true).value ?? null;
		await Bun.write(tomlPath, `${toml}headers = { "X-External" = "keep" }\n`);
		await config.save({ providers: { "toml-only": { baseUrl: "https://edited.example.test/v1" } } }, expected);

		expect(config.load()?.providers).toEqual({
			"toml-only": { baseUrl: "https://edited.example.test/v1", headers: { "X-External": "keep" } },
		});
		expect(await Bun.file(tomlPath).text()).toContain("# keep this TOML comment\n");
		expect(await Bun.file(ymlPath).text()).toBe(yaml);
	});

	test("still loads and saves the YAML fallback without creating TOML", async () => {
		await Bun.write(yamlPath, yaml);
		const config = ModelsConfigFile.relocate(ymlPath);
		const expected = config.tryLoad(true).value ?? null;
		expect(config.path()).toBe(yamlPath);
		expect(expected?.providers).toEqual({ "yaml-only": { baseUrl: "https://yaml.example.test/v1" } });

		await config.save({ providers: { "yaml-only": { baseUrl: "https://edited.example.test/v1" } } }, expected);
		expect(await Bun.file(yamlPath).text()).toContain("baseUrl: https://edited.example.test/v1");
		expect(await Bun.file(ymlPath).exists()).toBe(false);
		expect(await Bun.file(tomlPath).exists()).toBe(false);
	});

	test("does not migrate legacy JSON beside TOML or change direct JSON reads and writes", async () => {
		const jsonPath = path.join(directory, "models.json");
		await Bun.write(jsonPath, '{"providers":{"json-only":{"auth":"none"}}}');
		await Bun.write(tomlPath, toml);
		const config = ModelsConfigFile.relocate(ymlPath);
		expect(config.load()?.providers).toEqual({ "toml-only": { baseUrl: "https://toml.example.test/v1" } });
		expect(await Bun.file(ymlPath).exists()).toBe(false);
		expect(await Bun.file(yamlPath).exists()).toBe(false);

		const json = ModelsConfigFile.relocate(jsonPath);
		const expected = json.tryLoad(true).value ?? null;
		expect(expected?.providers).toEqual({ "json-only": { auth: "none" } });
		await json.save({ providers: { "json-only": { baseUrl: "https://edited.example.test/v1" } } }, expected);
		expect(await Bun.file(jsonPath).json()).toEqual({
			providers: { "json-only": { baseUrl: "https://edited.example.test/v1" } },
		});
		expect(await Bun.file(tomlPath).text()).toBe(toml);
	});

	test("refreshes registry models when equal-mtime TOML replaces YAML and when YAML returns", async () => {
		await Bun.write(
			ymlPath,
			[
				"providers:",
				"  fixture:",
				"    api: openai-completions",
				"    baseUrl: https://example.test/v1",
				"    auth: none",
				"    models:",
				"      - id: example",
				"        name: From YAML",
			].join("\n"),
		);
		const timestamp = 1_700_000_000;
		await fs.utimes(ymlPath, timestamp, timestamp);
		const auth = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(auth, ymlPath, { settings: Settings.isolated() });
			expect(registry.find("fixture", "example")?.name).toBe("From YAML");
			expect(await registry.refreshIfStale()).toBe(false);

			await Bun.write(
				tomlPath,
				[
					"[providers.fixture]",
					'api = "openai-completions"',
					'baseUrl = "https://example.test/v1"',
					'auth = "none"',
					'models = [{ id = "example", name = "From TOML" }]',
				].join("\n"),
			);
			await fs.utimes(tomlPath, timestamp, timestamp);
			expect(await registry.refreshIfStale()).toBe(true);
			expect(registry.find("fixture", "example")?.name).toBe("From TOML");

			await fs.unlink(tomlPath);
			expect(await registry.refreshIfStale()).toBe(true);
			expect(registry.find("fixture", "example")?.name).toBe("From YAML");
			expect(await registry.refreshIfStale()).toBe(false);
		} finally {
			auth.close();
		}
	});
});
