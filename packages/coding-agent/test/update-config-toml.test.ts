import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import { persistUpdateChannel, readUpdatePreferences } from "../src/cli/update-config";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function profile(files: Record<string, string>): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "update-config-"));
	roots.push(root);
	await Promise.all(Object.entries(files).map(([name, content]) => fs.writeFile(path.join(root, name), content)));
	return root;
}
const buildDefault = process.env.PI_UPDATE_CHANNEL === "stable" ? "stable" : "nightly";
const staleYaml = "# keep YAML unchanged\nupdate:\n  channel: nightly\n  auto: auto\n  future: inherited\n";

for (const tomlName of ["config.toml", "settings.toml"]) {
	for (const yamlName of [undefined, "config.yml", "config.yaml"]) {
		for (const [channel, auto, expectedChannel, expectedMode] of [
			['"stable"', '"off"', "stable", "off"],
			['"stable"', '"auto"', "stable", "auto"],
			['"nightly"', "true", "nightly", "notify"],
			['"canary"', "false", buildDefault, "off"],
		] as const) {
			test(`${tomlName} overrides ${yamlName ?? "absent YAML"}: ${channel}/${auto}`, async () => {
				const root = await profile({
					...(yamlName ? { [yamlName]: staleYaml } : {}),
					[tomlName]: `[update]\nchannel = ${channel}\nauto = ${auto}\n`,
				});
				expect(await readUpdatePreferences(root)).toEqual({ channel: expectedChannel, mode: expectedMode });
			});
		}
	}
}

test("TOML update table replaces YAML wholesale; unrelated TOML keeps the YAML table and migrates legacy values", async () => {
	const root = await profile({ "config.yml": staleYaml, "config.toml": '[update]\nchannel = "stable"\n' });
	expect(await readUpdatePreferences(root)).toEqual({ channel: "stable", mode: "notify" });
	await fs.writeFile(path.join(root, "config.toml"), "[startup]\nquiet = true\n");
	expect(await readUpdatePreferences(root)).toEqual({ channel: "nightly", mode: "auto" });
	await fs.writeFile(path.join(root, "config.yml"), "update:\n  channel: canary\n  auto: true\n");
	expect(await readUpdatePreferences(root)).toEqual({ channel: "nightly", mode: "auto" });
	await fs.writeFile(path.join(root, "config.toml"), '__npi = { version = 1, null_paths = ["/update"] }\n');
	expect(await readUpdatePreferences(root)).toEqual({ channel: buildDefault, mode: "notify" });
});

for (const problem of ["malformed", "both-toml"] as const) {
	test(`invalid TOML fails closed without stale YAML preferences: ${problem}`, async () => {
		const root = await profile({ "config.yml": "update:\n  channel: stable\n  auto: auto\n" });
		if (problem === "malformed") await fs.writeFile(path.join(root, "config.toml"), "update = [broken\n");
		else {
			await fs.writeFile(path.join(root, "config.toml"), '[update]\nauto = "auto"\n');
			await fs.writeFile(path.join(root, "settings.toml"), "");
		}
		const preferences = await readUpdatePreferences(root);
		expect(preferences.warning).toContain("Cannot read update preferences");
		expect({ channel: preferences.channel, mode: preferences.mode }).toEqual({
			channel: buildDefault,
			mode: "notify",
		});
		await expect(persistUpdateChannel("stable", root)).rejects.toThrow();
		expect(await fs.readFile(path.join(root, "config.yml"), "utf8")).toBe(
			"update:\n  channel: stable\n  auto: auto\n",
		);
	});
}

for (const tomlName of ["config.toml", "settings.toml"]) {
	test(`channel save edits ${tomlName} only, preserving statements, mode and YAML bytes`, async () => {
		const original =
			'# unrelated comment\n[startup]\nquiet = true # retained\n[update]\nchannel = "stable"\nauto = "off"\n';
		const root = await profile({ "config.yml": staleYaml, [tomlName]: original });
		await fs.chmod(path.join(root, tomlName), 0o640);
		await persistUpdateChannel("nightly", root);
		const saved = await fs.readFile(path.join(root, tomlName), "utf8");
		expect(parseSettingsToml(saved)).toEqual({
			startup: { quiet: true },
			update: { channel: "nightly", auto: "off" },
		});
		expect(saved).toContain("# unrelated comment\n[startup]\nquiet = true # retained\n");
		expect((await fs.stat(path.join(root, tomlName))).mode & 0o777).toBe(0o640);
		expect(await fs.readFile(path.join(root, "config.yml"), "utf8")).toBe(staleYaml);
		expect((await fs.readdir(root)).sort()).toEqual(["config.yml", tomlName].sort());
		expect(await readUpdatePreferences(root)).toEqual({ channel: "nightly", mode: "off" });
	});
}

test("first TOML update write copies the inherited YAML table so the mode is unchanged", async () => {
	const root = await profile({
		"config.yml": "update:\n  channel: nightly\n  auto: off\n  future: inherited\n",
		"config.toml": "# retained\nstartup = { quiet = true }\n",
	});
	await persistUpdateChannel("stable", root);
	const saved = await fs.readFile(path.join(root, "config.toml"), "utf8");
	expect(saved).toContain("# retained\nstartup = { quiet = true }\n");
	expect(parseSettingsToml(saved)).toEqual({
		startup: { quiet: true },
		update: { channel: "stable", auto: "off", future: "inherited" },
	});
	expect(await readUpdatePreferences(root)).toEqual({ channel: "stable", mode: "off" });
});

for (const linked of [false, true]) {
	test(`failed state commit restores exact TOML bytes (symlink=${linked})`, async () => {
		const original = '# exact bytes\n[update]\nchannel="nightly"\nauto="off"\n';
		const root = await profile(linked ? { physical: original } : { "config.toml": original });
		const logical = path.join(root, "config.toml");
		const physical = linked ? path.join(root, "physical") : logical;
		if (linked) await fs.symlink(physical, logical);
		await expect(
			persistUpdateChannel("stable", root, async () => {
				throw new Error("state disk full");
			}),
		).rejects.toThrow("state disk full");
		expect(await fs.readFile(physical, "utf8")).toBe(original);
		expect((await fs.lstat(logical)).isSymbolicLink()).toBe(linked);
	});
}

test("a TOML symlink aliasing the YAML file is rejected without writing", async () => {
	const root = await profile({ "config.yml": "# only a comment\n" });
	await fs.symlink(path.join(root, "config.yml"), path.join(root, "config.toml"));
	await expect(persistUpdateChannel("stable", root)).rejects.toThrow("must be distinct files");
	expect(await fs.readFile(path.join(root, "config.yml"), "utf8")).toBe("# only a comment\n");
});

test("YAML-only profiles read and save exactly as before", async () => {
	const root = await profile({ "config.yml": "# comment\nupdate:\n  channel: canary\n  auto: true\n" });
	expect(await readUpdatePreferences(root)).toEqual({ channel: "nightly", mode: "auto" });
	await persistUpdateChannel("stable", root);
	expect(await fs.readFile(path.join(root, "config.yml"), "utf8")).toBe(
		"# comment\nupdate:\n  channel: stable\n  auto: true\n",
	);
	expect(await fs.readdir(root)).toEqual(["config.yml"]);
	const empty = await profile({});
	await expect(
		persistUpdateChannel("stable", empty, async () => {
			throw new Error("state disk full");
		}),
	).rejects.toThrow("state disk full");
	expect(await fs.readdir(empty)).toEqual([]);
});
