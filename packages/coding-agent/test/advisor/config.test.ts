import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { YAML } from "bun";
import {
	advisorConfigFilePath,
	type AdvisorSyncBacklog,
	discoverAdvisorConfigs,
	getOrCreateAdvisorProviderSessionId,
	loadWatchdogConfigFile,
	resolveAdvisorConfigEditPath,
	saveWatchdogConfigFile,
	serializeWatchdogConfig,
	slugifyAdvisorName,
} from "../../src/advisor/config";
import type { WatchdogConfigDoc } from "@oh-my-pi/pi-coding-agent/advisor/advisor-config-types";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { AdvisorConfigOverlay } from "../../src/ui/overlays/advisor-config/advisor-config";

describe("discoverAdvisorConfigs", () => {
	let tmp: string;
	let agentDir: string;

	beforeEach(async () => {
		tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-config-"));
		await fsp.mkdir(path.join(tmp, ".git"));
		// Empty agent dir so the user-level search path can't pick up a real ~/.omp/WATCHDOG.yml.
		agentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-agentdir-"));
	});

	afterEach(async () => {
		await fsp.rm(tmp, { recursive: true, force: true });
		vi.restoreAllMocks();
		await fsp.rm(agentDir, { recursive: true, force: true });
	});

	it("reports winning source files without hiding user, ancestor, native, or disabled advisors", async () => {
		const cwd = path.join(tmp, "nested", "leaf");
		const userFile = path.join(agentDir, "WATCHDOG.yaml");
		const rootFile = path.join(tmp, "WATCHDOG.yml");
		const nativeFile = path.join(tmp, ".omp", "WATCHDOG.yml");
		const leafFile = path.join(cwd, "WATCHDOG.yaml");
		await Bun.write(userFile, "advisors:\n  - name: User\n    enabled: false\n  - name: Shared\n");
		await Bun.write(rootFile, "advisors:\n  - name: Ancestor\n  - name: Shared\n");
		await Bun.write(nativeFile, "advisors:\n  - name: Native\n");
		await Bun.write(leafFile, "advisors:\n  - name: Shared\n    enabled: false\n");

		const result = await discoverAdvisorConfigs(cwd, agentDir);
		expect(result.advisors.map(advisor => advisor.name)).toEqual(["User", "Shared", "Native", "Ancestor"]);
		expect(result.advisors.find(advisor => advisor.name === "Shared")?.enabled).toBe(false);
		expect([...result.sources]).toEqual([
			["user", { path: userFile, scope: "user" }],
			["shared", { path: leafFile, scope: "project" }],
			["native", { path: nativeFile, scope: "project-omp" }],
			["ancestor", { path: rootFile, scope: "project" }],
		]);
	});

	it("keeps the source of each effective advisor when distinct IDs share a display name", async () => {
		const user = path.join(agentDir, "WATCHDOG.yml");
		const project = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(user, "advisors:\n  - name: Reader\n    id: user-reader\n");
		await Bun.write(project, "advisors:\n  - name: Reader\n    id: project-reader\n    enabled: false\n");
		const result = await discoverAdvisorConfigs(tmp, agentDir);
		expect(result.effectiveRoster).toEqual([
			{ name: "Reader", sourceFile: user, scope: "user" },
			{ name: "Reader", sourceFile: project, scope: "project", enabled: false },
		]);
	});

	it("keeps a home ancestor file in project scope outside repositories", async () => {
		await fsp.rm(path.join(tmp, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(tmp);
		const cwd = path.join(tmp, "nested");
		await fsp.mkdir(cwd);
		const homeFile = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(homeFile, "advisors:\n  - name: Velvet\n");

		const result = await discoverAdvisorConfigs(cwd, agentDir);
		expect(result.advisors.map(advisor => advisor.name)).toEqual(["Velvet"]);
		expect(result.sources.get("velvet")).toEqual({ path: homeFile, scope: "project" });
	});

	it("parses advisors, the model thinking suffix, cadence, tool filtering, and shared instructions", async () => {
		const yaml = [
			"instructions: Shared baseline for all advisors.",
			"advisors:",
			"  - name: Architecture",
			"    model: x-ai/grok-code-fast:high",
			"    reviewMode: agent-end",
			"    reviewInterval: 3",
			"    instructions: Watch module boundaries.",
			"  - name: Security Reviewer",
			"    tools: [read, definitely-not-a-tool]",
		].join("\n");
		await Bun.write(path.join(tmp, "WATCHDOG.yml"), yaml);

		const { advisors, sharedInstructions } = await discoverAdvisorConfigs(tmp, agentDir);
		expect(advisors).toHaveLength(2);
		const [arch, sec] = advisors;
		expect(arch.name).toBe("Architecture");
		// The model selector (incl. the `:high` thinking suffix) is stored verbatim;
		// resolution happens later in the session, not here.
		expect(arch.model).toBe("x-ai/grok-code-fast:high");
		expect(arch.reviewMode).toBe("agent-end");
		expect(arch.reviewInterval).toBe(3);
		expect(arch.instructions).toBe("Watch module boundaries.");
		expect(sec.name).toBe("Security Reviewer");
		expect(sec.model).toBeUndefined();
		expect(sec.reviewMode).toBeUndefined();
		expect(sec.reviewInterval).toBeUndefined();
		// The unknown/non-read-only tool is dropped; only `read` survives.
		expect(sec.tools).toEqual(["read"]);
		expect(sharedInstructions).toBe("Shared baseline for all advisors.");
	});

	it("distinguishes omitted tools, explicit no-tools, and invalid-only lists", async () => {
		const yaml = [
			"advisors:",
			"  - name: No Tools",
			"    tools: []",
			"  - name: Default Tools",
			"  - name: Invalid Only",
			"    tools: [reed]",
		].join("\n");
		await Bun.write(path.join(tmp, "WATCHDOG.yml"), yaml);

		const { advisors } = await discoverAdvisorConfigs(tmp, agentDir);
		const noTools = advisors.find(a => a.name === "No Tools");
		const defaultTools = advisors.find(a => a.name === "Default Tools");
		const invalidOnly = advisors.find(a => a.name === "Invalid Only");

		expect(noTools?.tools).toEqual([]);
		expect(defaultTools?.tools).toBeUndefined();
		expect(invalidOnly?.tools).toBeUndefined();
	});

	it("ignores a malformed YAML file without throwing", async () => {
		await Bun.write(path.join(tmp, "WATCHDOG.yml"), "advisors: [unclosed bracket");
		const result = await discoverAdvisorConfigs(tmp, agentDir);
		expect(result.advisors).toEqual([]);
		expect(result.sharedInstructions).toBeUndefined();
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("failed to parse YAML");
		// Editor reports the same problem class instead of blanking silently.
		const doc = await loadWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"));
		expect(doc.advisors).toEqual([]);
		expect(doc.warnings).toHaveLength(1);
		expect(doc.warnings?.[0]).toContain("failed to parse YAML");
		doc.advisors.push({ name: "Repaired", enabled: false });
		await saveWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"), doc);
		expect(await loadWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"))).toEqual({
			advisors: [{ id: expect.any(String), name: "Repaired", enabled: false }],
		});
	});

	it("skips a file whose shape fails the schema (advisors must be a list)", async () => {
		await Bun.write(path.join(tmp, "WATCHDOG.yml"), "advisors: not-an-array");
		const result = await discoverAdvisorConfigs(tmp, agentDir);
		expect(result.advisors).toEqual([]);
		expect(result.warnings).toHaveLength(1);
		expect(result.warnings[0]).toContain("advisors must be a list");
		const doc = await loadWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"));
		expect(doc.advisors).toEqual([]);
		expect(doc.warnings).toHaveLength(1);
		expect(doc.warnings?.[0]).toContain("advisors must be a list");
	});

	it("drops only the malformed entry and reports one warning per problem", async () => {
		await Bun.write(
			path.join(tmp, "WATCHDOG.yml"),
			[
				"advisors:",
				"  - name: Good",
				"    reviewMode: agent-end",
				"  - name: Bad",
				"    reviewMode: every-step",
				"  - name: Also Bad",
				"    reviewInterval: 0",
			].join("\n"),
		);
		const result = await discoverAdvisorConfigs(tmp, agentDir);
		expect(result.advisors.map(a => a.name)).toEqual(["Good"]);
		expect(result.warnings).toHaveLength(2);
		expect(result.warnings[0]).toContain('"Bad"');
		expect(result.warnings[1]).toContain('"Also Bad"');
	});

	it("rejects malformed review intervals consistently during discovery and editing", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		for (const interval of ["0", "-1", "1.5", "'3'", ".nan", ".inf", "9007199254740992"]) {
			await Bun.write(file, `advisors:\n  - name: Invalid\n    reviewInterval: ${interval}\n`);
			const doc = await loadWatchdogConfigFile(file);
			expect(doc.advisors).toEqual([]);
			expect(doc.warnings).toHaveLength(1);
			expect(doc.warnings?.[0]).toContain('"Invalid"');
			expect((await discoverAdvisorConfigs(tmp, agentDir)).advisors).toEqual([]);
		}
	});

	it("editor load drops only the malformed entry, like discovery", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Good\n  - name: Bad\n    reviewMode: bogus\n");
		const doc = await loadWatchdogConfigFile(file);
		expect(doc.advisors.map(a => a.name)).toEqual(["Good"]);
		expect(doc.warnings).toHaveLength(1);
		expect(doc.warnings?.[0]).toContain('"Bad"');
	});

	it("returns an empty roster when no config file exists", async () => {
		const result = await discoverAdvisorConfigs(tmp, agentDir);
		expect(result.advisors).toEqual([]);
		expect(result.sharedInstructions).toBeUndefined();
	});
});

describe("slugifyAdvisorName", () => {
	it("lowercases and collapses non-alphanumeric runs to single hyphens", () => {
		expect(slugifyAdvisorName("Security Reviewer")).toBe("security-reviewer");
		expect(slugifyAdvisorName("  Arch/Boundaries!  ")).toBe("arch-boundaries");
	});

	it("falls back to 'advisor' when nothing alphanumeric survives", () => {
		expect(slugifyAdvisorName("!!!")).toBe("advisor");
	});
});

describe("getOrCreateAdvisorProviderSessionId", () => {
	const primarySessionA = "018f8f5d-75b0-7cc6-8a6f-2f1c0b8e4c9d";
	const primarySessionB = "018f8f5d-75b1-7cc6-8a6f-2f1c0b8e4c9d";

	it("returns the generated UUIDv7 instead of a local advisor label", () => {
		const generated = "0193c8f2-7b1a-7c4d-9e2f-123456789abc";

		const providerSessionId = getOrCreateAdvisorProviderSessionId(
			new Map<string, string>(),
			primarySessionA,
			"security-advisor",
			() => generated,
		);

		expect(providerSessionId).toBe(generated);
		expect(providerSessionId).not.toContain("-advisor");
	});

	it("reuses the same generated UUIDv7 for repeated calls with the same primary session and slug", () => {
		const generatedIds = ["0193c8f2-7b1a-7c4d-9e2f-123456789abc", "0193c8f2-7b1b-7c4d-9e2f-123456789abc"];
		let nextGeneratedIdIndex = 0;
		const ids = new Map<string, string>();

		const first = getOrCreateAdvisorProviderSessionId(ids, primarySessionA, "architecture", () => {
			const generated = generatedIds[nextGeneratedIdIndex];
			if (!generated) throw new Error("unexpected generator call");
			nextGeneratedIdIndex += 1;
			return generated;
		});
		const second = getOrCreateAdvisorProviderSessionId(ids, primarySessionA, "architecture", () => {
			const generated = generatedIds[nextGeneratedIdIndex];
			if (!generated) throw new Error("unexpected generator call");
			nextGeneratedIdIndex += 1;
			return generated;
		});

		expect(first).toBe(generatedIds[0]);
		expect(second).toBe(generatedIds[0]);
		expect(nextGeneratedIdIndex).toBe(1);
	});

	it("creates distinct UUIDv7 values for different advisor slugs or primary sessions", () => {
		const generatedIds = [
			"0193c8f2-7b1a-7c4d-9e2f-123456789abc",
			"0193c8f2-7b1b-7c4d-9e2f-123456789abc",
			"0193c8f2-7b1c-7c4d-9e2f-123456789abc",
		];
		let nextGeneratedIdIndex = 0;
		const ids = new Map<string, string>();
		const nextGeneratedId = () => {
			const generated = generatedIds[nextGeneratedIdIndex];
			if (!generated) throw new Error("unexpected generator call");
			nextGeneratedIdIndex += 1;
			return generated;
		};

		const architecture = getOrCreateAdvisorProviderSessionId(ids, primarySessionA, "architecture", nextGeneratedId);
		const security = getOrCreateAdvisorProviderSessionId(ids, primarySessionA, "security", nextGeneratedId);
		const architectureForOtherSession = getOrCreateAdvisorProviderSessionId(
			ids,
			primarySessionB,
			"architecture",
			nextGeneratedId,
		);

		expect(architecture).toBe(generatedIds[0]);
		expect(security).toBe(generatedIds[1]);
		expect(architectureForOtherSession).toBe(generatedIds[2]);
		expect(new Set([architecture, security, architectureForOtherSession]).size).toBe(3);
	});

	it("rejects generated values that are not UUIDv7", () => {
		expect(() =>
			getOrCreateAdvisorProviderSessionId(
				new Map<string, string>(),
				primarySessionA,
				"architecture",
				() => "550e8400-e29b-41d4-a716-446655440000",
			),
		).toThrow("non-UUIDv7");
	});
});

describe("WATCHDOG.yml file round-trip", () => {
	let tmp: string;
	beforeEach(async () => {
		tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-file-"));
		await fsp.mkdir(path.join(tmp, ".git"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await fsp.rm(tmp, { recursive: true, force: true });
	});

	const doc: WatchdogConfigDoc = {
		instructions: 'Shared baseline.\n\nSecond line with: a colon and "quotes".',
		advisors: [
			{
				name: "Architecture",
				model: "x-ai/grok-code-fast:high",
				reviewMode: "agent-end",
				reviewInterval: 3,
				instructions: "Watch module boundaries.\nReport coupling.",
			},
			{ name: "Security", tools: ["read", "grep"], reviewInterval: 2 },
		],
	};

	it("saves and reloads a doc byte-equivalently (incl. multiline and special chars)", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);
		const loaded = await loadWatchdogConfigFile(file);
		expect(loaded).toEqual(doc);
	});

	it("assigns distinct IDs to identical legacy advisors on first save and preserves them on rename", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Review\n  - name: Review\n");
		const loaded = await loadWatchdogConfigFile(file);
		expect(loaded.advisors.every(advisor => advisor.id === undefined)).toBe(true);
		await saveWatchdogConfigFile(file, loaded);
		const [first, second] = loaded.advisors;
		expect(first.id).toBeTruthy();
		expect(second.id).toBeTruthy();
		expect(first.id).not.toBe(second.id);
		first.name = "Renamed";
		await saveWatchdogConfigFile(file, loaded);
		const reloaded = await loadWatchdogConfigFile(file);
		expect(reloaded.advisors.map(advisor => advisor.id)).toEqual([first.id, second.id]);
		expect((await discoverAdvisorConfigs(tmp, tmp)).advisors.map(advisor => advisor.id)).toEqual([
			first.id,
			second.id,
		]);
	});

	it("bulk state saves preserve legacy identities, malformed entries, file gates, and unrelated data", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const source =
			"# Keep this roster\nfuture: retained\nenabled: false\nadvisors:\n  - name: Review\n    future: yes\n  - broken: keep\n  - name: Review\n    future: yes\n  - name: Review\n    future: yes\n";
		await Bun.write(file, source);
		const loaded = await loadWatchdogConfigFile(file);
		for (const advisor of loaded.advisors) advisor.enabled = false;
		await saveWatchdogConfigFile(file, loaded, { advisorField: "enabled" });
		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			future: "retained",
			enabled: false,
			advisors: [
				{ name: "Review", future: "yes", enabled: false },
				{ broken: "keep" },
				{ name: "Review", future: "yes", enabled: false },
				{ name: "Review", future: "yes", enabled: false },
			],
		});
		expect(saved).toContain("# Keep this roster");
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual([
			{ name: "Review", enabled: false },
			{ name: "Review", enabled: false },
			{ name: "Review", enabled: false },
		]);
	});

	it("bulk state saves detach aliased advisors without changing their shared source", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			"template: &review\n  name: Review\n  enabled: true\nadvisors:\n  - *review\n  - *review\n",
		);
		const loaded = await loadWatchdogConfigFile(file);
		for (const advisor of loaded.advisors) advisor.enabled = false;
		await saveWatchdogConfigFile(file, loaded, { advisorField: "enabled" });
		expect(YAML.parse(await Bun.file(file).text())).toEqual({
			template: { name: "Review", enabled: true },
			advisors: [
				{ name: "Review", enabled: false },
				{ name: "Review", enabled: false },
			],
		});
	});

	it("bulk state saves reject stale targets without partially writing earlier entries", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - id: a\n    name: First\n  - id: b\n    name: Second\n");
		const loaded = await loadWatchdogConfigFile(file);
		for (const advisor of loaded.advisors) advisor.enabled = false;
		const changed = "advisors:\n  - id: a\n    name: First\n  - id: b\n    name: Second\n    enabled: true\n";
		await Bun.write(file, changed);
		await expect(saveWatchdogConfigFile(file, loaded, { advisorField: "enabled" })).rejects.toThrow("reload");
		expect(await Bun.file(file).text()).toBe(changed);
	});

	it("matches persisted IDs after a concurrent rename without dropping a disjoint edit", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, { advisors: [{ name: "Review" }] });
		const winner = await loadWatchdogConfigFile(file);
		const stale = await loadWatchdogConfigFile(file);
		winner.advisors[0].name = "Renamed";
		await saveWatchdogConfigFile(file, winner);
		stale.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, stale);
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual([
			{ id: winner.advisors[0].id, name: "Renamed", enabled: false },
		]);
	});

	it("repairs a copied ID on save instead of collapsing identical advisors", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const copied: WatchdogConfigDoc = {
			advisors: [
				{ id: "copied", name: "Review" },
				{ id: "copied", name: "Review" },
			],
		};
		await saveWatchdogConfigFile(file, copied);
		expect(copied.advisors[0].id).toBe("copied");
		expect(copied.advisors[1].id).not.toBe("copied");
		expect((await discoverAdvisorConfigs(tmp, tmp)).advisors).toHaveLength(2);
	});

	for (const secondName of ["Second", "First"]) {
		it(`repairs on-disk duplicate IDs without redirecting edits with second name ${secondName}`, async () => {
			const file = path.join(tmp, "WATCHDOG.yml");
			await Bun.write(
				file,
				`advisors:\n  - id: dup\n    name: First\n    enabled: true\n    futureId: first\n  - id: dup\n    name: ${secondName}\n    enabled: false\n    futureId: second\n`,
			);
			const discovered = await discoverAdvisorConfigs(tmp, tmp);
			expect(discovered.advisors).toHaveLength(2);
			expect(discovered.warnings).toHaveLength(1);
			expect(discovered.warnings[0]).toContain('duplicate id "dup"');

			const loaded = await loadWatchdogConfigFile(file);
			expect(loaded.warnings?.[0]).toContain('duplicate id "dup"');
			await saveWatchdogConfigFile(file, loaded);
			const repaired = await loadWatchdogConfigFile(file);
			expect(repaired.advisors).toEqual(loaded.advisors);
			expect(repaired.advisors[0].id).toBe("dup");
			expect(repaired.advisors[1].id).not.toBe("dup");
			expect(repaired.warnings).toBeUndefined();

			loaded.advisors[0].enabled = false;
			await saveWatchdogConfigFile(file, loaded);
			const reloaded = await loadWatchdogConfigFile(file);
			expect(reloaded.advisors).toEqual([
				{ id: loaded.advisors[0].id, name: "First", enabled: false },
				{ id: loaded.advisors[1].id, name: secondName, enabled: false },
			]);
			expect(YAML.parse(await Bun.file(file).text())).toEqual({
				advisors: [
					{ ...reloaded.advisors[0], futureId: "first" },
					{ ...reloaded.advisors[1], futureId: "second" },
				],
			});
		});
	}

	it("repairs duplicate IDs on indistinguishable rows by their unchanged occurrence order", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - id: dup\n    name: Review\n  - id: dup\n    name: Review\n");
		const loaded = await loadWatchdogConfigFile(file);
		await saveWatchdogConfigFile(file, loaded);
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual(loaded.advisors);
		expect(loaded.advisors[0].id).toBe("dup");
		expect(loaded.advisors[1].id).not.toBe("dup");
		loaded.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, loaded);
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual([
			{ id: "dup", name: "Review", enabled: false },
			{ id: loaded.advisors[1].id, name: "Review" },
		]);
	});

	it("keeps all advisors after cloning a name whose copy slug is already occupied", async () => {
		const original: WatchdogConfigDoc = {
			advisors: [{ id: "original-review", name: "Review" }, { name: "Review-copy" }],
		};
		createRoot(dispose => {
			try {
				const overlay = AdvisorConfigOverlay({
					scope: "project",
					doc: original,
					deps: { getAvailableModels: () => [], mruOrder: [], defaultToolNames: new Set(), scopedModels: [], availableToolNames: [] },
					callbacks: { save: async () => {}, close: () => {}, notify: () => {} },
				});
				if (!isUiNode(overlay)) throw new Error("Expected an advisor roster");
				expect(bubbleKey([overlay], { id: "c", raw: "c", kind: "press" })).toBe(true);
			} finally {
				dispose();
			}
		});
		expect(original.advisors[1].id).toBeTruthy();
		expect(original.advisors[1].id).not.toBe(original.advisors[0].id);
		await saveWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"), original);
		const discovered = await discoverAdvisorConfigs(tmp, tmp);
		expect(discovered.advisors.map(advisor => advisor.name)).toEqual(["Review", "Review (copy) 2", "Review-copy"]);
	});
	it("persists each advisor's thinking preference through discovery and editor saves", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const original: WatchdogConfigDoc = {
			advisors: [
				{ name: "Reasoning", includeThinking: true },
				{ name: "Output only", includeThinking: false },
				{ name: "Default" },
			],
		};
		await saveWatchdogConfigFile(file, original);
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual(original.advisors);
		const discovered = await discoverAdvisorConfigs(tmp, tmp);
		expect(discovered.advisors.map(advisor => advisor.includeThinking)).toEqual([true, false, undefined]);

		const edited = await loadWatchdogConfigFile(file);
		edited.advisors[2]!.includeThinking = false;
		await saveWatchdogConfigFile(file, edited);
		expect((await loadWatchdogConfigFile(file)).advisors.map(advisor => advisor.includeThinking)).toEqual([
			true,
			false,
			false,
		]);
	});

	it("keeps the previous complete WATCHDOG file visible until the replacement is published", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const original = "instructions: Existing\n";
		await Bun.write(file, original);
		const target = await fsp.realpath(file);
		const staged = Promise.withResolvers<void>();
		const publish = Promise.withResolvers<void>();
		const rename = fs.promises.rename.bind(fs.promises);
		vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (to === target) {
				staged.resolve();
				await publish.promise;
			}
			return rename(from, to);
		});

		const save = saveWatchdogConfigFile(file, { instructions: "Replacement", advisors: [] });
		try {
			const ready = await Promise.race([staged.promise.then(() => true), save.then(() => false)]);
			expect(ready).toBe(true);
			expect(await Bun.file(file).text()).toBe(original);
		} finally {
			publish.resolve();
			await save;
		}
		expect(await Bun.file(file).text()).toContain("instructions: Replacement");
	});

	it("creates an absent project configuration directory for a new WATCHDOG file", async () => {
		const file = path.join(tmp, ".omp", "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, { advisors: [{ name: "New" }] });
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual([{ id: expect.any(String), name: "New" }]);
	});

	it("updates the target of a WATCHDOG symlink without replacing the link", async () => {
		const target = path.join(tmp, "shared.yml");
		const link = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(target, "instructions: Existing\n");
		await fsp.symlink("shared.yml", link);
		await saveWatchdogConfigFile(link, { instructions: "Replacement", advisors: [] });
		expect(await fsp.readlink(link)).toBe("shared.yml");
		expect(await Bun.file(target).text()).toContain("instructions: Replacement");
	});

	it("round-trips positive safe-integer interval boundaries through editing and discovery", async () => {
		const boundaryDoc: WatchdogConfigDoc = {
			advisors: [
				{ name: "Minimum", reviewInterval: 1 },
				{ name: "Maximum", reviewInterval: Number.MAX_SAFE_INTEGER },
			],
		};
		await saveWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"), boundaryDoc);
		expect(await loadWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"))).toEqual(boundaryDoc);
		const { advisors } = await discoverAdvisorConfigs(tmp, tmp);
		expect(advisors.map(advisor => advisor.reviewInterval)).toEqual([1, Number.MAX_SAFE_INTEGER]);
	});

	it("rejects invalid intervals on save without replacing the existing roster", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);
		for (const interval of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
			await expect(
				saveWatchdogConfigFile(file, { advisors: [{ name: "Invalid", reviewInterval: interval }] }),
			).rejects.toThrow();
			expect(await loadWatchdogConfigFile(file)).toEqual(doc);
		}
	});

	it("serializes block-style YAML that the discovery path also parses", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);
		const text = await Bun.file(file).text();
		// Block style (not the flow `{...}` form), so it stays hand-editable.
		expect(text).toContain("advisors:");
		expect(text).not.toMatch(/^\{/);
		expect(text).toContain("reviewMode: agent-end");
		expect(text).toContain("reviewInterval: 3");
		expect(text).toContain('instructions: |2-\n  Shared baseline.\n  \n  Second line with: a colon and "quotes".');
		expect(text).toContain("    instructions: |2-\n      Watch module boundaries.\n      Report coupling.");
		expect(text).not.toContain("\\n");
		const { advisors, sharedInstructions } = await discoverAdvisorConfigs(tmp, tmp);
		expect(advisors.map(a => a.name)).toEqual(["Architecture", "Security"]);
		expect(sharedInstructions).toContain("Shared baseline.");
	});

	it("preserves significant leading whitespace and trailing newlines in block scalars", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const whitespaceDoc: WatchdogConfigDoc = {
			instructions: "  indented first line\nplain second line\n\n",
			advisors: [{ name: "Whitespace", instructions: "\n  indented after blank\nplain" }],
		};

		await saveWatchdogConfigFile(file, whitespaceDoc);
		expect(await loadWatchdogConfigFile(file)).toEqual(whitespaceDoc);
	});

	it("round-trips an explicit empty tools list without collapsing it into the default", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const explicitNoToolsDoc: WatchdogConfigDoc = {
			advisors: [{ name: "No Tools", tools: [] }, { name: "Default Tools" }],
		};

		await saveWatchdogConfigFile(file, explicitNoToolsDoc);
		const serializedDoc = await loadWatchdogConfigFile(file);
		expect(serializedDoc).toEqual(explicitNoToolsDoc);

		const { advisors } = await discoverAdvisorConfigs(tmp, tmp);
		expect(advisors.find(a => a.name === "No Tools")?.tools).toEqual([]);
		expect(advisors.find(a => a.name === "Default Tools")?.tools).toBeUndefined();
	});

	it("round-trips primary reasoning visibility and preserves the omitted default across edits", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			"advisors:\n  - name: Legacy\n  - name: Private\n    includeThinking: false\n  - name: Explicit\n    includeThinking: true\n",
		);
		const loaded = await loadWatchdogConfigFile(file);
		expect(loaded.advisors).toEqual([
			{ name: "Legacy" },
			{ name: "Private", includeThinking: false },
			{ name: "Explicit", includeThinking: true },
		]);
		loaded.advisors[1].instructions = "Review without primary reasoning.";
		await saveWatchdogConfigFile(file, loaded);
		expect((await discoverAdvisorConfigs(tmp, tmp)).advisors.map(a => a.includeThinking)).toEqual([
			undefined,
			false,
			true,
		]);
		expect(await loadWatchdogConfigFile(file)).toEqual(loaded);
		expect(serializeWatchdogConfig(loaded)).toContain("    includeThinking: false");
		expect(serializeWatchdogConfig(loaded)).toContain("    includeThinking: true");

		loaded.advisors[1].includeThinking = true;
		await saveWatchdogConfigFile(file, loaded);
		expect((await discoverAdvisorConfigs(tmp, tmp)).advisors.map(a => a.includeThinking)).toEqual([
			undefined,
			true,
			true,
		]);
	});

	it("preserves custom and empty base prompts through save, discovery, and reset", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		const custom = '  Literal base: "quoted"\n\nDo not expand @missing.md\n\n';
		const promptDoc: WatchdogConfigDoc = {
			advisors: [
				{ name: "Custom", systemPrompt: custom, instructions: "Append specialization" },
				{ name: "Empty", systemPrompt: "" },
				{ name: "Default" },
			],
		};
		await saveWatchdogConfigFile(file, promptDoc);
		const loaded = await loadWatchdogConfigFile(file);
		expect(loaded).toEqual(promptDoc);
		expect((await discoverAdvisorConfigs(tmp, tmp)).advisors.map(advisor => advisor.systemPrompt)).toEqual([
			custom,
			"",
			undefined,
		]);

		delete loaded.advisors[0].systemPrompt;
		delete loaded.advisors[1].systemPrompt;
		await saveWatchdogConfigFile(file, loaded);
		expect(await Bun.file(file).text()).not.toContain("systemPrompt:");
		expect((await loadWatchdogConfigFile(file)).advisors).toEqual([
			{ id: expect.any(String), name: "Custom", instructions: "Append specialization" },
			{ id: expect.any(String), name: "Empty" },
			{ id: expect.any(String), name: "Default" },
		]);
		expect((await discoverAdvisorConfigs(tmp, tmp)).advisors.map(advisor => advisor.systemPrompt)).toEqual([
			undefined,
			undefined,
			undefined,
		]);
	});

	it("preserves comments and unknown fields when saving an edited document", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			[
				"# roster owner: Captain",
				"instructions: Keep the baseline. # shared note",
				"futureTopLevel:",
				"  policy: strict # future note",
				"advisors:",
				"  - name: Architecture # advisor identity",
				"    model: x-ai/grok-code-fast:high",
				"    futureAdvisorField: retain-me # advisor future note",
				"",
			].join("\n"),
		);
		const loaded = await loadWatchdogConfigFile(file);
		await Bun.write(file, `${await Bun.file(file).text()}externalAfterLoad: survive # external edit\n`);
		loaded.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, loaded);

		const saved = await Bun.file(file).text();
		expect(saved).toContain("# roster owner: Captain");
		expect(saved).toContain("# shared note");
		expect(saved).toContain("# future note");
		expect(saved).toContain("# advisor identity");
		expect(saved).toContain("# advisor future note");
		expect(saved).toContain("futureTopLevel:");
		expect(saved).toContain("futureAdvisorField: retain-me");
		expect(saved).toContain("instructions: Keep the baseline. # shared note");
		expect(saved).toContain("futureTopLevel:\n  policy: strict # future note");
		expect(saved).toContain("externalAfterLoad: survive # external edit");
		expect(YAML.parse(saved)).toMatchObject({
			futureTopLevel: { policy: "strict" },
			externalAfterLoad: "survive",
			advisors: [{ name: "Architecture", enabled: false, futureAdvisorField: "retain-me" }],
		});
	});

	it("keeps the surviving duplicate advisor node when deleting the first duplicate", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			[
				"advisors:",
				"  - name: Reviewer",
				"    futureId: first # first duplicate",
				"  - name: Reviewer",
				"    futureId: second # second duplicate",
				"",
			].join("\n"),
		);
		const loaded = await loadWatchdogConfigFile(file);
		loaded.advisors.splice(0, 1);
		loaded.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, loaded);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			advisors: [{ id: expect.any(String), name: "Reviewer", futureId: "second", enabled: false }],
		});
		expect(saved).toContain("# second duplicate");
		expect(saved).not.toContain("# first duplicate");
	});

	it("matches cloned loaded advisors back to their existing YAML nodes", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Reviewer\n    model: test/old\n    futureId: keep # cloned\n");
		const loaded = await loadWatchdogConfigFile(file);
		loaded.advisors = loaded.advisors.map(advisor => structuredClone(advisor));
		loaded.advisors[0].model = "test/new";
		await saveWatchdogConfigFile(file, loaded);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			advisors: [{ id: expect.any(String), name: "Reviewer", model: "test/new", futureId: "keep" }],
		});
		expect(saved).toContain("# cloned");
	});

	it("materializes an aliased advisor row before applying edits", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			[
				"template: &reviewer",
				"  name: Reviewer",
				"  model: test/old",
				"  futureId: keep # anchored template",
				"advisors:",
				"  - *reviewer # aliased row",
				"",
			].join("\n"),
		);
		const loaded = await loadWatchdogConfigFile(file);
		loaded.advisors[0].model = "test/new";
		await saveWatchdogConfigFile(file, loaded);

		const saved = await Bun.file(file).text();
		expect(saved).toContain("# anchored template");
		expect(saved).toContain("# aliased row");
		expect(YAML.parse(saved)).toEqual({
			template: { name: "Reviewer", model: "test/old", futureId: "keep" },
			advisors: [{ id: expect.any(String), name: "Reviewer", model: "test/new", futureId: "keep" }],
		});
	});

	it("keeps untouched scalar-alias advisors when saving another advisor's cadence", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			[
				"advisors:",
				"  - name: Reviewer",
				"    model: &reviewModel test/shared",
				"    reviewMode: turn",
				"    reviewInterval: 1",
				"    syncBacklog: 3",
				"    includeThinking: false",
				"  - name: Untouched",
				"    model: *reviewModel",
				"    enabled: false",
				"",
			].join("\n"),
		);
		const loaded = await loadWatchdogConfigFile(file);
		Object.assign(loaded.advisors[0], { reviewMode: "agent-end", reviewInterval: 4, syncBacklog: "5" });
		await saveWatchdogConfigFile(file, loaded);

		expect((await loadWatchdogConfigFile(file)).advisors).toEqual([
			{
				id: expect.any(String),
				name: "Reviewer",
				model: "test/shared",
				reviewMode: "agent-end",
				reviewInterval: 4,
				syncBacklog: "5",
				includeThinking: false,
			},
			{ id: expect.any(String), name: "Untouched", model: "test/shared", enabled: false },
		]);
		expect(await Bun.file(file).text()).toContain("*reviewModel");
	});

	it("materializes an aliased advisor sequence before applying edits", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			[
				"sharedRoster: &sharedRoster",
				"  - name: Reviewer",
				"    model: test/old",
				"    futureId: keep # shared roster",
				"advisors: *sharedRoster # roster alias",
				"",
			].join("\n"),
		);
		const loaded = await loadWatchdogConfigFile(file);
		loaded.advisors[0].model = "test/new";
		await saveWatchdogConfigFile(file, loaded);

		const saved = await Bun.file(file).text();
		expect(saved).toContain("# shared roster");
		expect(saved).toContain("# roster alias");
		expect(YAML.parse(saved)).toEqual({
			sharedRoster: [{ name: "Reviewer", model: "test/old", futureId: "keep" }],
			advisors: [{ id: expect.any(String), name: "Reviewer", model: "test/new", futureId: "keep" }],
		});
	});

	it("removes malformed advisor rows while preserving valid row comments and unknown fields", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			[
				"advisors:",
				"  - name: Valid",
				"    futureId: keep # valid future field",
				"  - name: Broken",
				'    enabled: "sometimes" # malformed row',
				"",
			].join("\n"),
		);
		const loaded = await loadWatchdogConfigFile(file);
		expect(loaded.advisors).toEqual([{ name: "Valid" }]);
		expect(loaded.warnings).toHaveLength(1);
		loaded.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, loaded);

		const normalized = await Bun.file(file).text();
		expect(normalized).toContain("# valid future field");
		expect(normalized).not.toContain("Broken");
		expect(YAML.parse(normalized)).toEqual({
			advisors: [{ id: expect.any(String), name: "Valid", futureId: "keep", enabled: false }],
		});
		expect((await loadWatchdogConfigFile(file)).warnings).toBeUndefined();

		loaded.advisors.splice(0);
		await saveWatchdogConfigFile(file, loaded);
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("merges later saves after repairing a malformed document", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors: [broken");
		const repaired = await loadWatchdogConfigFile(file);
		repaired.advisors.push({ name: "Repaired" });
		await saveWatchdogConfigFile(file, repaired);

		const concurrent = await loadWatchdogConfigFile(file);
		concurrent.advisors.push({ name: "Concurrent", model: "test/external" });
		await saveWatchdogConfigFile(file, concurrent);
		repaired.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, repaired);

		expect(YAML.parse(await Bun.file(file).text())).toEqual({
			advisors: [
				{ id: expect.any(String), name: "Repaired", enabled: false },
				{ id: expect.any(String), name: "Concurrent", model: "test/external" },
			],
		});
	});

	it("matches a stale edit to the original row after a duplicate is inserted ahead of it", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Reviewer\n    futureId: original # original row\n");
		const stale = await loadWatchdogConfigFile(file);
		await Bun.write(
			file,
			[
				"advisors:",
				"  - name: Reviewer",
				"    futureId: inserted # inserted row",
				"  - name: Reviewer",
				"    futureId: original # original row",
				"",
			].join("\n"),
		);
		stale.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, stale);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			advisors: [
				{ name: "Reviewer", futureId: "inserted" },
				{ id: expect.any(String), name: "Reviewer", futureId: "original", enabled: false },
			],
		});
		expect(saved).toContain("# inserted row");
		expect(saved).toContain("# original row");
	});

	it("keeps the newer value when two editors change the same advisor field", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Reviewer\n    model: test/original # model owner\n");
		const stale = await loadWatchdogConfigFile(file);
		const winner = await loadWatchdogConfigFile(file);
		winner.advisors[0].model = "test/winner";
		await saveWatchdogConfigFile(file, winner);
		stale.advisors[0].model = "test/stale";
		stale.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, stale);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			advisors: [{ id: expect.any(String), name: "Reviewer", model: "test/winner", enabled: false }],
		});
		expect(saved).toContain("# model owner");
	});

	it("keeps newer shared fields when a stale editor changes the same fields", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(
			file,
			"instructions: original # shared owner\nmaxNotesPerUpdate: 3\nadvisors:\n  - name: Reviewer\n",
		);
		const stale = await loadWatchdogConfigFile(file);
		const winner = await loadWatchdogConfigFile(file);
		winner.instructions = "winner";
		winner.maxNotesPerUpdate = 7;
		await saveWatchdogConfigFile(file, winner);
		stale.instructions = "stale";
		stale.maxNotesPerUpdate = 9;
		await saveWatchdogConfigFile(file, stale);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			instructions: "winner",
			maxNotesPerUpdate: 7,
			advisors: [{ id: expect.any(String), name: "Reviewer" }],
		});
		expect(saved).toContain("# shared owner");
	});

	it("preserves a concurrently changed advisor when a stale editor removes it", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Reviewer\n    model: test/original # row owner\n");
		const stale = await loadWatchdogConfigFile(file);
		const winner = await loadWatchdogConfigFile(file);
		winner.advisors[0].model = "test/winner";
		await saveWatchdogConfigFile(file, winner);
		stale.advisors.splice(0, 1);
		await saveWatchdogConfigFile(file, stale);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			advisors: [{ id: expect.any(String), name: "Reviewer", model: "test/winner" }],
		});
		expect(saved).toContain("# row owner");
	});

	it("preserves a concurrently changed future field when a stale editor removes its advisor", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Reviewer\n    futureId: original # future owner\n");
		const stale = await loadWatchdogConfigFile(file);
		await Bun.write(file, "advisors:\n  - name: Reviewer\n    futureId: concurrent # future owner\n");
		stale.advisors.splice(0, 1);
		await saveWatchdogConfigFile(file, stale);

		const saved = await Bun.file(file).text();
		expect(YAML.parse(saved)).toEqual({
			advisors: [{ name: "Reviewer", futureId: "concurrent" }],
		});
		expect(saved).toContain("# future owner");
	});

	it("does not resurrect an advisor renamed or deleted by a newer editor", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "advisors:\n  - name: Original\n    futureId: keep\n");
		const renameWinner = await loadWatchdogConfigFile(file);
		const staleAfterRename = await loadWatchdogConfigFile(file);
		renameWinner.advisors[0].name = "Renamed";
		await saveWatchdogConfigFile(file, renameWinner);
		staleAfterRename.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, staleAfterRename);
		expect(YAML.parse(await Bun.file(file).text())).toEqual({
			advisors: [{ id: expect.any(String), name: "Renamed", futureId: "keep" }],
		});

		const deleteWinner = await loadWatchdogConfigFile(file);
		const staleAfterDelete = await loadWatchdogConfigFile(file);
		deleteWinner.advisors.splice(0, 1);
		await saveWatchdogConfigFile(file, deleteWinner);
		staleAfterDelete.advisors[0].enabled = false;
		await saveWatchdogConfigFile(file, staleAfterDelete);
		expect(await Bun.file(file).exists()).toBe(false);
	});

	it("removes the file when the doc is empty so legacy discovery resumes", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);
		await saveWatchdogConfigFile(file, { advisors: [] });
		expect(await Bun.file(file).exists()).toBe(false);
		// Loading a missing file yields an empty doc, never throws.
		expect(await loadWatchdogConfigFile(file)).toEqual({ advisors: [] });
	});

	it("returns an empty serialization for an empty doc", () => {
		expect(serializeWatchdogConfig({ advisors: [] })).toBe("");
	});

	it("resolves project and user scope paths", () => {
		expect(advisorConfigFilePath("project", { projectDir: "/repo", agentDir: "/home/.omp" })).toBe(
			path.join("/repo", "WATCHDOG.yml"),
		);
		expect(advisorConfigFilePath("user", { projectDir: "/repo", agentDir: "/home/.omp" })).toBe(
			path.join("/home/.omp", "WATCHDOG.yml"),
		);
	});
});

describe("resolveAdvisorConfigEditPath", () => {
	let tmp: string;
	beforeEach(async () => {
		tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-resolve-"));
	});
	afterEach(async () => {
		await fsp.rm(tmp, { recursive: true, force: true });
	});

	const dirs = (d: string) => ({ projectDir: d, agentDir: d });

	it("defaults to .yml when neither file exists", async () => {
		expect(await resolveAdvisorConfigEditPath("project", dirs(tmp))).toBe(path.join(tmp, "WATCHDOG.yml"));
	});

	it("edits an existing .yaml in place when only it exists", async () => {
		await Bun.write(path.join(tmp, "WATCHDOG.yaml"), "advisors: []\n");
		expect(await resolveAdvisorConfigEditPath("project", dirs(tmp))).toBe(path.join(tmp, "WATCHDOG.yaml"));
	});

	it("prefers the canonical .yml when both exist", async () => {
		await Bun.write(path.join(tmp, "WATCHDOG.yml"), "advisors: []\n");
		await Bun.write(path.join(tmp, "WATCHDOG.yaml"), "advisors: []\n");
		expect(await resolveAdvisorConfigEditPath("project", dirs(tmp))).toBe(path.join(tmp, "WATCHDOG.yml"));
	});
});

describe("per-advisor enabled field", () => {
	it("preserves explicit true, explicit false, and absence through save and discovery", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-enabled-"));
		await fsp.mkdir(path.join(tmp, ".git"));
		try {
			const doc: WatchdogConfigDoc = {
				advisors: [
					{ name: "Explicit On", model: "test/model-a", enabled: true },
					{ name: "Explicit Off", model: "test/model-b", enabled: false },
					{ name: "Default", model: "test/model-c" },
				],
			};
			const file = path.join(tmp, "WATCHDOG.yml");
			await saveWatchdogConfigFile(file, doc);

			const loaded = await loadWatchdogConfigFile(file);
			expect(loaded.advisors.map(advisor => advisor.enabled)).toEqual([true, false, undefined]);

			const { advisors } = await discoverAdvisorConfigs(tmp, tmp);
			expect(advisors.map(advisor => advisor.enabled)).toEqual([true, false, undefined]);
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("emits explicit boolean values but omits an absent enabled field", () => {
		const text = serializeWatchdogConfig({
			advisors: [
				{ name: "Explicit On", enabled: true },
				{ name: "Explicit Off", enabled: false },
				{ name: "Default" },
			],
		});
		expect(text).toContain("enabled: true");
		expect(text).toContain("enabled: false");
		expect(text.match(/enabled:/g)).toHaveLength(2);
	});
});

describe("maxNotesPerUpdate configuration", () => {
	it("discovers shared and per-advisor maxNotesPerUpdate from WATCHDOG.yml", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-max-notes-"));
		await fsp.mkdir(path.join(tmp, ".git"));
		try {
			const yaml = [
				"maxNotesPerUpdate: 4",
				"advisors:",
				"  - name: High Throughput",
				"    maxNotesPerUpdate: 5",
				"  - name: Default Budget",
			].join("\n");
			await Bun.write(path.join(tmp, "WATCHDOG.yml"), yaml);

			const { advisors, sharedMaxNotesPerUpdate } = await discoverAdvisorConfigs(tmp, tmp);
			expect(sharedMaxNotesPerUpdate).toBe(4);
			expect(advisors).toHaveLength(2);
			expect(advisors.find(a => a.name === "High Throughput")?.maxNotesPerUpdate).toBe(5);
			expect(advisors.find(a => a.name === "Default Budget")?.maxNotesPerUpdate).toBeUndefined();
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});

	it("round-trips maxNotesPerUpdate through save and load", async () => {
		const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-max-notes-roundtrip-"));
		try {
			const doc: WatchdogConfigDoc = {
				maxNotesPerUpdate: 3,
				advisors: [{ name: "High", maxNotesPerUpdate: 5 }, { name: "Default" }],
			};
			const file = path.join(tmp, "WATCHDOG.yml");
			await saveWatchdogConfigFile(file, doc);

			const loaded = await loadWatchdogConfigFile(file);
			expect(loaded.maxNotesPerUpdate).toBe(3);
			expect(loaded.advisors[0]?.maxNotesPerUpdate).toBe(5);
			expect(loaded.advisors[1]?.maxNotesPerUpdate).toBeUndefined();
		} finally {
			await fsp.rm(tmp, { recursive: true, force: true });
		}
	});
});

describe("per-advisor syncBacklog override", () => {
	let tmp: string;
	beforeEach(async () => {
		tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-sync-backlog-"));
		await fsp.mkdir(path.join(tmp, ".git"));
	});
	afterEach(async () => {
		await fsp.rm(tmp, { recursive: true, force: true });
	});

	it("expresses turn-async and final-strict independently; omitted stays unset for inheritance", async () => {
		const yaml = [
			"advisors:",
			"  - name: Turn Reviewer",
			"    reviewMode: turn",
			"    syncBacklog: off",
			"  - name: Final Reviewer",
			"    reviewMode: agent-end",
			"    syncBacklog: strict",
			"  - name: Numeric Threshold",
			"    syncBacklog: 3",
			"  - name: Inheriting",
		].join("\n");
		await Bun.write(path.join(tmp, "WATCHDOG.yml"), yaml);

		const { advisors } = await discoverAdvisorConfigs(tmp, tmp);
		expect(advisors).toHaveLength(4);
		const turn = advisors.find(a => a.name === "Turn Reviewer");
		const final = advisors.find(a => a.name === "Final Reviewer");
		const numeric = advisors.find(a => a.name === "Numeric Threshold");
		const inheriting = advisors.find(a => a.name === "Inheriting");
		// Explicit off is preserved, not collapsed into undefined: the runtime must
		// distinguish "this advisor never waits" from "follow the global setting".
		expect(turn?.reviewMode).toBe("turn");
		expect(turn?.syncBacklog).toBe("off");
		expect(final?.reviewMode).toBe("agent-end");
		expect(final?.syncBacklog).toBe("strict");
		// Unquoted YAML thresholds parse as numbers and normalize to the string enum.
		expect(numeric?.syncBacklog).toBe("3");
		expect(inheriting?.syncBacklog).toBeUndefined();
	});

	it("drops entries with an out-of-set syncBacklog while healthy entries load", async () => {
		await Bun.write(
			path.join(tmp, "WATCHDOG.yml"),
			[
				"advisors:",
				"  - name: Good",
				"    syncBacklog: '3'",
				"  - name: Bad Value",
				"    syncBacklog: sometimes",
				"  - name: Bad Threshold",
				"    syncBacklog: 2",
			].join("\n"),
		);

		const result = await discoverAdvisorConfigs(tmp, tmp);
		expect(result.advisors.map(a => a.name)).toEqual(["Good"]);
		expect(result.advisors[0]?.syncBacklog).toBe("3");
		expect(result.warnings).toHaveLength(2);
		expect(result.warnings[0]).toContain('"Bad Value"');
		expect(result.warnings[1]).toContain('"Bad Threshold"');

		const doc = await loadWatchdogConfigFile(path.join(tmp, "WATCHDOG.yml"));
		expect(doc.advisors.map(a => a.name)).toEqual(["Good"]);
		expect(doc.warnings).toHaveLength(2);
	});

	it("round-trips explicit off and strict through save, load, and discovery", async () => {
		const doc: WatchdogConfigDoc = {
			advisors: [
				{ name: "Never Wait", syncBacklog: "off" },
				{ name: "Gate Final", reviewMode: "agent-end", syncBacklog: "strict" },
				{ name: "Inherit" },
			],
		};
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);

		const text = await Bun.file(file).text();
		expect(text).toContain('syncBacklog: "off"');
		expect(text).toContain("syncBacklog: strict");
		expect(text.match(/syncBacklog:/g)).toHaveLength(2);

		expect(await loadWatchdogConfigFile(file)).toEqual(doc);
		const { advisors } = await discoverAdvisorConfigs(tmp, tmp);
		expect(advisors.map(a => a.syncBacklog)).toEqual(["off", "strict", undefined]);
	});

	it("rejects an invalid syncBacklog on save without replacing the existing roster", async () => {
		const doc: WatchdogConfigDoc = { advisors: [{ name: "Healthy", syncBacklog: "1" }] };
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);
		await expect(
			saveWatchdogConfigFile(file, {
				advisors: [{ name: "Invalid", syncBacklog: "sometimes" as AdvisorSyncBacklog }],
			}),
		).rejects.toThrow();
		expect(await loadWatchdogConfigFile(file)).toEqual(doc);
	});

	it("reports a non-mapping document in the editor just like discovery does", async () => {
		const file = path.join(tmp, "WATCHDOG.yml");
		await Bun.write(file, "- just\n- a\n- list\n");

		const discovered = await discoverAdvisorConfigs(tmp, tmp);
		expect(discovered.advisors).toEqual([]);
		expect(discovered.warnings).toHaveLength(1);
		expect(discovered.warnings[0]).toContain("expected a YAML mapping");

		const doc = await loadWatchdogConfigFile(file);
		expect(doc.advisors).toEqual([]);
		expect(doc.warnings).toHaveLength(1);
		expect(doc.warnings?.[0]).toContain("expected a YAML mapping");
	});

	it("parses, validates, and round-trips scope and includeThinking", async () => {
		const doc: WatchdogConfigDoc = {
			advisors: [
				{ name: "Main Only", scope: "main", includeThinking: true },
				{ name: "Subagent Evidence Only", scope: "subagent", includeThinking: false },
				{ name: "Both Scopes", scope: "all" },
				{ name: "Default Scope" },
			],
		};
		const file = path.join(tmp, "WATCHDOG.yml");
		await saveWatchdogConfigFile(file, doc);

		const text = await Bun.file(file).text();
		expect(text).toContain("scope: main");
		expect(text).toContain("scope: subagent");
		expect(text).toContain("includeThinking: false");
		expect(await loadWatchdogConfigFile(file)).toEqual(doc);

		const { advisors } = await discoverAdvisorConfigs(tmp, tmp);
		expect(advisors.map(a => ({ name: a.name, scope: a.scope, includeThinking: a.includeThinking }))).toEqual([
			{ name: "Main Only", scope: "main", includeThinking: true },
			{ name: "Subagent Evidence Only", scope: "subagent", includeThinking: false },
			{ name: "Both Scopes", scope: "all", includeThinking: undefined },
			{ name: "Default Scope", scope: undefined, includeThinking: undefined },
		]);

		// Saving an edited, loaded document uses the formatting-preserving patch path.
		const edited = await loadWatchdogConfigFile(file);
		edited.advisors[0]!.scope = "subagent";
		delete edited.advisors[1]!.scope;
		await saveWatchdogConfigFile(file, edited);
		expect((await loadWatchdogConfigFile(file)).advisors.map(advisor => advisor.scope)).toEqual([
			"subagent",
			undefined,
			"all",
			undefined,
		]);

		// Each invalid field drops only its own entry, in discovery and the editor.
		await Bun.write(
			file,
			[
				"advisors:",
				"  - name: Valid",
				"    scope: main",
				"    includeThinking: false",
				"  - name: Invalid Scope",
				"    scope: worker-only",
				"  - name: Invalid Thinking",
				"    includeThinking: never",
			].join("\n"),
		);
		const partial = await discoverAdvisorConfigs(tmp, tmp);
		expect(partial.advisors.map(a => a.name)).toEqual(["Valid"]);
		expect(partial.advisors[0]?.includeThinking).toBe(false);
		expect(partial.warnings).toHaveLength(2);
		expect(partial.warnings.join("\n")).toContain('"Invalid Scope"');
		expect(partial.warnings.join("\n")).toContain('"Invalid Thinking"');
		const editable = await loadWatchdogConfigFile(file);
		expect(editable.advisors).toEqual([{ name: "Valid", scope: "main", includeThinking: false }]);
		expect(editable.warnings).toHaveLength(2);
	});
});
