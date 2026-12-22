import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import * as advisorConfig from "../src/advisor/config";
import {
	advisorConfigFilePath,
	advisorRosterForRuntime,
	type DiscoveredAdvisors,
	discoverAdvisorConfigs,
	loadWatchdogConfigFile,
	resolveAdvisorConfigEditPath,
	saveWatchdogConfigFile,
} from "../src/advisor/config";
import { watchAdvisorConfigs } from "../src/advisor/config-watcher";

describe("WATCHDOG.toml sibling", () => {
	let root = "";
	let project = "";
	let agentDir = "";

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "watchdog-"));
		project = path.join(root, "project");
		agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(root, { recursive: true, force: true });
	});

	it.each(["WATCHDOG.toml", "WATCHDOG.yml"])(
		"keeps parked IDs available until explicit activation clears the marker in %s",
		async filename => {
			const file = path.join(project, filename);
			await Bun.write(path.join(agentDir, "WATCHDOG.yml"), "enabled: false\n");
			await Bun.write(file, "");
			const doc = await loadWatchdogConfigFile(file);
			doc.advisors.push({ name: "default (copy)", enabled: false, parkedCopy: true });
			await saveWatchdogConfigFile(file, doc);
			const runtime = async () => advisorRosterForRuntime(await discoverAdvisorConfigs(project, agentDir));
			expect(await runtime()).toMatchObject([{ id: doc.advisors[0]!.id, enabled: false, parkedCopy: true }]);
			expect((await runtime())?.[0]?.suppressImplicitDefault).not.toBe(true);
			const renamed = await loadWatchdogConfigFile(file);
			renamed.advisors[0]!.name = "Reviewer";
			await saveWatchdogConfigFile(file, renamed);
			expect(await runtime()).toMatchObject([
				{ name: "Reviewer", id: doc.advisors[0]!.id, enabled: false, parkedCopy: true },
			]);
			const active = await loadWatchdogConfigFile(file);
			delete active.advisors[0]!.enabled;
			await saveWatchdogConfigFile(file, active, { advisorField: "enabled" });
			expect(await runtime()).toMatchObject([{ name: "Reviewer" }]);
			expect(await Bun.file(file).text()).not.toContain("parkedCopy");
			const disabled = await loadWatchdogConfigFile(file);
			disabled.advisors[0]!.enabled = false;
			await saveWatchdogConfigFile(file, disabled);
			expect(await runtime()).toMatchObject([{ name: "Reviewer", enabled: false }]);
		},
	);

	it("replaces both YAML rosters in the same directory", async () => {
		await Bun.write(path.join(project, "WATCHDOG.yml"), "advisors:\n  - name: FromYml\n");
		await Bun.write(path.join(project, "WATCHDOG.yaml"), "advisors:\n  - name: FromYaml\n");
		const tomlFile = path.join(project, "WATCHDOG.toml");
		await Bun.write(tomlFile, 'instructions = "Shared."\n\n[[advisors]]\nname = "FromToml"\nreviewInterval = 2\n');

		const result = await discoverAdvisorConfigs(project, agentDir);

		expect(result.advisors.map(advisor => advisor.name)).toEqual(["FromToml"]);
		expect(result.advisors[0]!.reviewInterval).toBe(2);
		expect(result.sharedInstructions).toBe("Shared.");
		expect(result.files).toEqual([{ path: tomlFile, scope: "project" }]);
		expect(result.unsafeToReconcile).toBe(false);
	});

	it("never opens YAML candidates shadowed by a TOML roster", async () => {
		// A directory named WATCHDOG.yaml would be rejected as not a regular file if it were opened.
		await fs.mkdir(path.join(project, "WATCHDOG.yaml"));
		await Bun.write(path.join(project, "WATCHDOG.toml"), '[[advisors]]\nname = "Toml"\n');

		const result = await discoverAdvisorConfigs(project, agentDir);

		expect(result.advisors.map(advisor => advisor.name)).toEqual(["Toml"]);
		expect(result.unsafeToReconcile).toBe(false);
	});

	it("loads a TOML-only directory and keeps user → ancestor → leaf precedence", async () => {
		const cwd = path.join(project, "leaf");
		await fs.mkdir(cwd, { recursive: true });
		await Bun.write(path.join(agentDir, "WATCHDOG.yml"), "advisors:\n  - name: Shared\n    model: user/m\n");
		await Bun.write(path.join(project, "WATCHDOG.toml"), '[[advisors]]\nname = "Shared"\nmodel = "root/m"\n');
		await Bun.write(path.join(cwd, "WATCHDOG.toml"), '[[advisors]]\nname = "Leaf"\n');

		const result = await discoverAdvisorConfigs(cwd, agentDir);

		expect(result.advisors.map(advisor => [advisor.name, advisor.model])).toEqual([
			["Shared", "root/m"],
			["Leaf", undefined],
		]);
		expect(result.sources.get("shared")).toEqual({ path: path.join(project, "WATCHDOG.toml"), scope: "project" });
	});

	it("uses the session directory's TOML roster instead of its YAML", async () => {
		const sessionDir = path.join(root, "session");
		await Bun.write(path.join(sessionDir, "WATCHDOG.yml"), "advisors:\n  - name: SessionYaml\n");
		await Bun.write(path.join(sessionDir, "WATCHDOG.toml"), '[[advisors]]\nname = "SessionToml"\n');

		const result = await discoverAdvisorConfigs(project, agentDir, sessionDir);

		expect(result.advisors.map(advisor => [advisor.name, advisor.sourceScope])).toEqual([["SessionToml", "session"]]);
	});

	it("skips invalid TOML with a warning and never falls back to the YAML beside it", async () => {
		const sessionDir = path.join(root, "session");
		await Bun.write(path.join(project, "WATCHDOG.yml"), "advisors:\n  - name: ProjectYaml\n");
		// Bun's TOML reader tolerates an unclosed `[[table]`; an unterminated array is a hard parse error.
		await Bun.write(path.join(project, "WATCHDOG.toml"), 'advisors = [{ name = "Broken" },\n');
		await Bun.write(path.join(sessionDir, "WATCHDOG.yml"), "advisors:\n  - name: SessionYaml\n");
		await Bun.write(path.join(sessionDir, "WATCHDOG.toml"), "advisors = [\n");

		const result = await discoverAdvisorConfigs(project, agentDir, sessionDir);

		expect(result.advisors).toEqual([]);
		expect(result.unsafeToReconcile).toBe(true);
		expect(result.warnings).toHaveLength(2);
		expect(result.warnings[0]).toContain(`${path.join(project, "WATCHDOG.toml")}: failed to parse TOML`);
		expect(result.warnings[1]).toContain(`${path.join(sessionDir, "WATCHDOG.toml")}: failed to parse TOML`);
	});

	it("resolves the edit path to the TOML file only when that scope has one", async () => {
		const dirs = { projectDir: project, agentDir };
		expect(await resolveAdvisorConfigEditPath("project", dirs)).toBe(path.join(project, "WATCHDOG.yml"));
		expect(advisorConfigFilePath("project", dirs)).toBe(path.join(project, "WATCHDOG.yml"));
		await Bun.write(path.join(project, "WATCHDOG.yaml"), "advisors: []\n");
		await Bun.write(path.join(project, "WATCHDOG.toml"), "");
		expect(await resolveAdvisorConfigEditPath("project", dirs)).toBe(path.join(project, "WATCHDOG.toml"));
		expect(advisorConfigFilePath("project", dirs)).toBe(path.join(project, "WATCHDOG.toml"));
		expect(advisorConfigFilePath("user", dirs)).toBe(path.join(agentDir, "WATCHDOG.yml"));
	});

	it("saves editor changes to TOML, keeping unknown keys and leaving the YAML bytes untouched", async () => {
		const yamlFile = path.join(project, "WATCHDOG.yml");
		const yamlBytes = "advisors:\n  - name: Ignored\n";
		await Bun.write(yamlFile, yamlBytes);
		const tomlFile = path.join(project, "WATCHDOG.toml");
		await Bun.write(
			tomlFile,
			[
				"# operator notes stay",
				'future = "keep me"',
				"",
				"[[advisors]]",
				'name = "Reviewer"',
				'id = "11111111-1111-4111-8111-111111111111"',
				'futureField = { mode = "strict" }',
				"",
			].join("\n"),
		);
		const filePath = await resolveAdvisorConfigEditPath("project", { projectDir: project, agentDir });
		const doc = await loadWatchdogConfigFile(filePath);
		expect(doc.advisors.map(advisor => advisor.name)).toEqual(["Reviewer"]);

		doc.advisors[0]!.model = "openai/gpt-5";
		doc.advisors.push({ name: "Second", instructions: "Line one.\nLine two.\n" });
		doc.instructions = "Shared baseline.";
		await saveWatchdogConfigFile(filePath, doc);

		const written = await Bun.file(tomlFile).text();
		// Changed top-level keys are re-emitted first; the untouched comment and key keep their bytes.
		expect(written).toContain('# operator notes stay\nfuture = "keep me"\n');
		const parsed = parseSettingsToml(written);
		expect(parsed.future).toBe("keep me");
		expect(parsed.instructions).toBe("Shared baseline.");
		const advisors = parsed.advisors as Record<string, unknown>[];
		expect(advisors[0]).toMatchObject({
			name: "Reviewer",
			id: "11111111-1111-4111-8111-111111111111",
			model: "openai/gpt-5",
			futureField: { mode: "strict" },
		});
		expect(advisors[1]).toMatchObject({ name: "Second", instructions: "Line one.\nLine two.\n" });
		expect(await Bun.file(yamlFile).text()).toBe(yamlBytes);

		const reloaded = await discoverAdvisorConfigs(project, agentDir);
		expect(reloaded.advisors.map(advisor => [advisor.name, advisor.model])).toEqual([
			["Reviewer", "openai/gpt-5"],
			["Second", undefined],
		]);
	});

	it("rejects a stale advisor-field save against a TOML file changed on disk", async () => {
		const tomlFile = path.join(project, "WATCHDOG.toml");
		await Bun.write(tomlFile, '[[advisors]]\nname = "Reviewer"\nid = "a"\nenabled = true\n');
		const doc = await loadWatchdogConfigFile(tomlFile);
		await Bun.write(tomlFile, '[[advisors]]\nname = "Reviewer"\nid = "a"\nenabled = false\n');
		const before = await Bun.file(tomlFile).text();

		doc.advisors[0]!.enabled = false;
		await expect(saveWatchdogConfigFile(tomlFile, doc, { advisorField: "enabled" })).rejects.toThrow(
			"reload before changing advisor fields",
		);
		expect(await Bun.file(tomlFile).text()).toBe(before);
	});

	it("refuses to recreate a TOML roster deleted after the editor opened it", async () => {
		const tomlFile = path.join(project, "WATCHDOG.toml");
		await Bun.write(tomlFile, '[[advisors]]\nname = "Only"\nid = "a"\n');
		const doc = await loadWatchdogConfigFile(tomlFile);
		await fs.rm(tomlFile);

		doc.advisors[0]!.model = "openai/gpt-5";
		await expect(saveWatchdogConfigFile(tomlFile, doc)).rejects.toThrow("no longer exists");
		expect(await Bun.file(tomlFile).exists()).toBe(false);
	});

	it("removes an emptied TOML roster without touching the YAML beside it", async () => {
		const yamlFile = path.join(project, "WATCHDOG.yml");
		const yamlBytes = "advisors:\n  - name: Ignored\n";
		await Bun.write(yamlFile, yamlBytes);
		const tomlFile = path.join(project, "WATCHDOG.toml");
		await Bun.write(tomlFile, '[[advisors]]\nname = "Only"\nid = "a"\n');
		const doc = await loadWatchdogConfigFile(tomlFile);

		doc.advisors = [];
		await saveWatchdogConfigFile(tomlFile, doc);

		expect(await Bun.file(tomlFile).exists()).toBe(false);
		expect(await Bun.file(yamlFile).text()).toBe(yamlBytes);
	});

	it("keeps YAML-only load and save unchanged and creates no TOML file", async () => {
		const yamlFile = path.join(project, "WATCHDOG.yml");
		await Bun.write(yamlFile, "# keep\nadvisors:\n  - name: Plain\n    id: a\n");
		const filePath = await resolveAdvisorConfigEditPath("project", { projectDir: project, agentDir });
		expect(filePath).toBe(yamlFile);
		const doc = await loadWatchdogConfigFile(filePath);
		doc.advisors[0]!.model = "openai/gpt-5";
		await saveWatchdogConfigFile(filePath, doc);

		expect(await Bun.file(yamlFile).text()).toBe(
			"# keep\nadvisors:\n  - name: Plain\n    id: a\n    model: openai/gpt-5\n",
		);
		expect(await Bun.file(path.join(project, "WATCHDOG.toml")).exists()).toBe(false);
	});

	it("reloads the live roster when WATCHDOG.toml appears", async () => {
		await Bun.write(path.join(project, "WATCHDOG.yml"), "advisors:\n  - name: Yaml\n");
		const applied: DiscoveredAdvisors[] = [];
		const stop = watchAdvisorConfigs(project, agentDir, discovered => applied.push(discovered));
		try {
			await Bun.write(path.join(project, "WATCHDOG.toml"), '[[advisors]]\nname = "Toml"\n');
			// fs.watch events arrive on the platform clock, so fake timers cannot drive them; poll the apply signal.
			const deadline = Date.now() + 5000;
			while (!applied.some(entry => entry.advisors.some(advisor => advisor.name === "Toml"))) {
				if (Date.now() >= deadline) throw new Error("Watcher did not reload on WATCHDOG.toml");
				await Bun.sleep(20);
			}
			expect(applied.at(-1)!.advisors.map(advisor => advisor.name)).toEqual(["Toml"]);
		} finally {
			stop();
		}
	});

	it("drops a discovery that predates a coalesced atomic replacement and applies the replacement", async () => {
		// Some platforms report an atomic replacement only by its temporary source name; drive those events directly.
		const listeners = new Map<string, (event: string, name: string | null) => void>();
		vi.spyOn(nodeFs, "watch").mockImplementation(((
			directory: string,
			_options: unknown,
			listener: (event: string, name: string | null) => void,
		) => {
			listeners.set(directory, listener);
			const watcher = { on: () => watcher, close: () => listeners.delete(directory) };
			return watcher;
		}) as unknown as typeof nodeFs.watch);
		const discover = advisorConfig.discoverAdvisorConfigs;
		const pending: PromiseWithResolvers<DiscoveredAdvisors>[] = [];
		vi.spyOn(advisorConfig, "discoverAdvisorConfigs").mockImplementation(() => {
			const discovery = Promise.withResolvers<DiscoveredAdvisors>();
			pending.push(discovery);
			return discovery.promise;
		});
		const roster = path.join(project, "WATCHDOG.yml");
		await Bun.write(roster, "advisors:\n  - name: Old\n");
		const stale = await discover(project, agentDir);
		const applied: DiscoveredAdvisors[] = [];
		vi.useFakeTimers();
		const stop = watchAdvisorConfigs(project, agentDir, discovered => applied.push(discovered));
		try {
			listeners.get(project)!("change", "WATCHDOG.yml");
			vi.advanceTimersByTime(100);
			expect(pending).toHaveLength(1);

			const temporary = path.join(project, "WATCHDOG.yml.tmp");
			await Bun.write(temporary, "advisors:\n  - name: Replacement\n");
			await fs.rename(temporary, roster);
			const replacement = await discover(project, agentDir);
			listeners.get(project)!("rename", "WATCHDOG.yml.tmp");
			pending[0]!.resolve(stale);
			await pending[0]!.promise;
			expect(applied).toEqual([]);

			vi.advanceTimersByTime(100);
			expect(pending).toHaveLength(2);
			pending[1]!.resolve(replacement);
			await pending[1]!.promise;
			expect(applied.map(entry => entry.advisors.map(advisor => advisor.name))).toEqual([["Replacement"]]);
		} finally {
			stop();
			vi.useRealTimers();
		}
	});
});
