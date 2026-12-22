import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import {
	chainEditorFiles,
	chainProjectDirectory,
	chainsConfigFilePath,
	discoverChains,
	loadChainsConfigFile,
	migrateChains,
	saveChainsConfigFile,
} from "../src/chains/config";
import { hasSessionDefinitions } from "../src/session/definition-artifacts";

describe("CHAINS.toml sibling", () => {
	let root = "";
	let project = "";
	let agentDir = "";

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "chains-"));
		project = path.join(root, "project");
		agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		await fs.mkdir(agentDir, { recursive: true });
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	it("replaces CHAINS.yml in the same directory", async () => {
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains:\n  - name: yaml\n    steps:\n      - name: s\n        prompt: p\n",
		);
		await Bun.write(
			path.join(project, "CHAINS.toml"),
			'[[chains]]\nname = "toml"\n\n[[chains.steps]]\nname = "s"\nprompt = "from toml"\n',
		);

		const { chains, warnings } = await discoverChains(project, agentDir);

		expect(warnings).toEqual([]);
		expect(chains).toEqual([{ name: "toml", steps: [{ name: "s", prompt: "from toml" }] }]);
	});

	it("loads a TOML-only directory and lets a project chain shadow a user chain", async () => {
		await Bun.write(
			path.join(agentDir, "CHAINS.toml"),
			'[[chains]]\nname = "polish"\nsteps = [{ name = "user", prompt = "u" }]\n[[chains]]\nname = "solo"\nsteps = [{ name = "x", prompt = "x" }]\n',
		);
		await Bun.write(
			path.join(project, "CHAINS.toml"),
			'[[chains]]\nname = "polish"\nsteps = [{ name = "project", prompt = "p" }]\n',
		);

		const { chains } = await discoverChains(project, agentDir);

		expect(chains.map(chain => [chain.name, chain.steps[0]!.name])).toEqual([
			["polish", "project"],
			["solo", "x"],
		]);
	});

	it.each(["symlink", "link"] as const)("follows a User TOML %s in discovery and the editor", async kind => {
		const target = path.join(root, "dotfile");
		const file = path.join(agentDir, "CHAINS.toml");
		await Bun.write(target, '[[chains]]\nname="Linked"\nsteps=[{name="s",prompt="mine"}]\n');
		await fs[kind](target, file);
		const editor = chainEditorFiles(
			{ agentDir, projectDir: project },
			() => {},
			async () => {},
			() => "",
		);
		expect((await discoverChains(project, agentDir)).chains[0]?.name).toBe("Linked");
		const doc = await editor.loadDoc("user");
		expect(doc.chains[0]?.name).toBe("Linked");
		doc.chains[0]!.name = "Edited";
		await editor.save("user", doc);
		expect((await loadChainsConfigFile(file)).chains[0]?.name).toBe("Edited");
		if (kind === "symlink") {
			expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
			expect(await Bun.file(target).text()).toContain("Edited");
		}
	});

	it.each(["delete", "copy"])("protects an unopened User owner against Project link %s", async action => {
		const user = path.join(agentDir, "CHAINS.toml");
		const linked = path.join(project, "CHAINS.toml");
		const sessionDir = path.join(root, "one");
		const source = '[[chains]]\nname="User"\nsteps=[{name="s",prompt="mine"}]\n';
		await Bun.write(user, source);
		await fs.symlink(user, linked);
		const editor = chainEditorFiles(
			{ agentDir, projectDir: project, sessionDir },
			() => {},
			async () => {},
			() => "",
		);
		const doc = await editor.loadDoc("project");
		if (action === "delete") {
			doc.chains = [];
			await editor.save("project", doc);
			expect(await fs.lstat(linked).catch(() => undefined)).toBeUndefined();
		} else {
			await Bun.write(`${sessionDir}.jsonl`, '{"type":"session","id":"one"}\n');
			await Bun.write(path.join(sessionDir, "CHAINS.toml"), source.replace("User", "Session"));
			const session = await editor.loadDoc("session");
			doc.chains.push({ ...session.chains[0]!, name: "Session (copy)" });
			await expect(editor.save("project", doc)).rejects.toThrow("same chain file");
		}
		expect(await Bun.file(user).text()).toBe(source);
	});

	it("skips invalid TOML with a warning and never falls back to the YAML beside it", async () => {
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains:\n  - name: yaml\n    steps:\n      - name: s\n        prompt: p\n",
		);
		// Bun's TOML reader tolerates an unclosed `[[table]`; an unterminated array is a hard parse error.
		await Bun.write(path.join(project, "CHAINS.toml"), "chains = [\n");

		const { chains, warnings } = await discoverChains(project, agentDir);

		expect(chains).toEqual([]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(`${path.join(project, "CHAINS.toml")}: failed to parse TOML`);
	});

	it("saves to TOML when it exists, keeping unknown top-level keys and leaving the YAML bytes untouched", async () => {
		const yamlFile = path.join(project, "CHAINS.yml");
		const yamlBytes = "chains:\n  - name: ignored\n    steps:\n      - name: s\n        prompt: p\n";
		await Bun.write(yamlFile, yamlBytes);
		const tomlFile = path.join(project, "CHAINS.toml");
		await Bun.write(
			tomlFile,
			'# notes\nfuture = 1\n\n[[chains]]\nname = "old"\nsteps = [{ name = "s", prompt = "p" }]\n',
		);

		const filePath = chainsConfigFilePath("project", { projectDir: project, agentDir });
		expect(filePath).toBe(tomlFile);
		const doc = await loadChainsConfigFile(filePath);
		expect(doc.chains.map(chain => chain.name)).toEqual(["old"]);

		const next = {
			chains: [
				{
					name: "new",
					description: "Rewritten",
					steps: [
						{ name: "one", enabled: false, model: "x/y", tools: ["bash"], prompt: "Multi\nline\n" },
						{ name: "two", context: true, systemPrompt: "", prompt: "second" },
					],
				},
			],
		};
		await saveChainsConfigFile(filePath, next);

		const written = await Bun.file(tomlFile).text();
		expect(written).toStartWith("# notes\nfuture = 1\n");
		expect(parseSettingsToml(written).future).toBe(1);
		expect(await loadChainsConfigFile(filePath)).toEqual(next);
		expect(await Bun.file(yamlFile).text()).toBe(yamlBytes);
	});

	it("refuses to recreate a TOML file deleted after the editor resolved it", async () => {
		const tomlFile = path.join(project, "CHAINS.toml");
		await Bun.write(tomlFile, '[[chains]]\nname = "old"\nsteps = [{ name = "s", prompt = "p" }]\n');
		const editor = chainEditorFiles(
			{ projectDir: project, agentDir },
			() => {},
			async () => {},
			() => "",
		);
		await editor.loadDoc("project");
		await fs.rm(tomlFile);

		await expect(
			editor.save("project", { chains: [{ name: "c", steps: [{ name: "s", prompt: "p" }] }] }),
		).rejects.toThrow("changed");
		expect(await Bun.file(tomlFile).exists()).toBe(false);
	});

	it("removes an emptied TOML file without touching the YAML beside it", async () => {
		const yamlFile = path.join(project, "CHAINS.yml");
		const yamlBytes = "chains:\n  - name: ignored\n    steps:\n      - name: s\n        prompt: p\n";
		await Bun.write(yamlFile, yamlBytes);
		const tomlFile = path.join(project, "CHAINS.toml");
		await Bun.write(tomlFile, '[[chains]]\nname = "old"\nsteps = [{ name = "s", prompt = "p" }]\n');

		await saveChainsConfigFile(tomlFile, { chains: [] });

		expect(await Bun.file(tomlFile).exists()).toBe(false);
		expect(await Bun.file(yamlFile).text()).toBe(yamlBytes);
	});

	it("creates only TOML on the first User save", async () => {
		const filePath = chainsConfigFilePath("user", { projectDir: project, agentDir });
		expect(filePath).toBe(path.join(agentDir, "CHAINS.toml"));
		await saveChainsConfigFile(filePath, { chains: [{ name: "c", steps: [{ name: "s", prompt: "p" }] }] });

		expect(await Bun.file(path.join(agentDir, "CHAINS.yml")).exists()).toBe(false);
		expect(await loadChainsConfigFile(filePath)).toEqual({
			chains: [{ name: "c", steps: [{ name: "s", prompt: "p" }] }],
		});
	});

	it("retires both YAML siblings next to authoritative TOML even after deleting the last chain", async () => {
		const file = path.join(agentDir, "CHAINS.toml");
		await Bun.write(
			file,
			'# own\nfuture = 4\n[[chains]]\nname = "A"\nsteps = [{ name = "s", prompt = "canonical" }]\n',
		);
		const yaml = "chains:\n  - name: A\n    steps: [{ name: s, prompt: legacy, enabled: false, systemPrompt: '' }]\n";
		await Bun.write(path.join(agentDir, "CHAINS.yml"), yaml);
		await Bun.write(
			path.join(agentDir, "CHAINS.yaml"),
			`${yaml}  - name: A\n    steps: [{ name: s, prompt: third }]\n`,
		);
		const nested = path.join(project, "lib", ".omp");
		await Bun.write(
			path.join(nested, "CHAINS.yml"),
			"chains:\n  - name: A\n    steps: [{ name: s, prompt: project }]\n",
		);
		const cwd = path.dirname(nested);
		const notices = await Promise.all([migrateChains(cwd, agentDir), migrateChains(cwd, agentDir)]);
		expect(notices.join(" ")).not.toContain("migrated");
		expect(await chainProjectDirectory(cwd, agentDir, project)).toBe(nested);
		const data = await Bun.file(file).text();
		expect(data).toStartWith("# own\nfuture = 4");
		const owner = await loadChainsConfigFile(file);
		expect(owner.chains.map(chain => chain.name)).toEqual(["A"]);
		expect((await discoverChains(cwd, agentDir)).chains[0]?.steps[0]?.prompt).toBe("project");
		expect((await discoverChains(project, agentDir)).chains[0]?.steps[0]?.prompt).toBe("canonical");
		// Simulate interruption between publishing and completion.
		await fs.unlink(`${file}.imported`);
		await migrateChains(cwd, agentDir);
		expect(await Bun.file(file).text()).toBe(data);
		await fs.unlink(file);
		await Bun.write(path.join(agentDir, "CHAINS.yml"), "invalid: [");
		expect(await migrateChains(cwd, agentDir)).toBeUndefined();
		expect(await Bun.file(file).exists()).toBe(false);
		expect((await discoverChains(project, agentDir)).chains).toEqual([]);
	});

	it("continues other owners without replacing broken TOML or dropping a malformed chain", async () => {
		const yaml = "chains:\n  - name: a\n    steps: [{ name: s, prompt: ok }]\n";
		await Bun.write(path.join(agentDir, "CHAINS.yml"), yaml);
		await Bun.write(path.join(project, "CHAINS.yml"), "chains: [{name: broken}]");
		expect(await migrateChains(project, agentDir)).toContain("no valid steps");
		expect(await Bun.file(path.join(agentDir, "CHAINS.toml")).exists()).toBe(true);
		expect(await Bun.file(path.join(project, "CHAINS.toml.imported")).exists()).toBe(false);
		await Bun.write(path.join(project, "CHAINS.yml"), yaml);
		const file = path.join(project, "CHAINS.toml");
		await Bun.write(file, "chains = [\n");
		expect(await migrateChains(project, agentDir)).toBeUndefined();
		await expect(saveChainsConfigFile(file, { chains: [] })).rejects.toThrow();
		expect(await Bun.file(file).text()).toBe("chains = [\n");
		expect(await Bun.file(`${file}.imported`).exists()).toBe(true);
	});

	it("keeps the last legacy definition selected and preserves the shadowed steps", async () => {
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains:\n  - name: Polish\n    steps: [{name: s, prompt: old}]\n  - name: Polish\n    steps: [{name: s, prompt: active}]\n",
		);
		await Bun.write(
			path.join(project, "CHAINS.yaml"),
			"chains: [{ name: Polish, steps: [{ name: s, prompt: sibling }] }]\n",
		);
		await migrateChains(project, agentDir);
		const { chains } = await discoverChains(project, agentDir);
		expect(chains.find(c => c.name === "Polish")?.steps[0]?.prompt).toBe("active");
		expect(chains.find(c => c.name === "Polish (migrated)")?.steps[0]?.prompt).toBe("old");
		expect(chains.find(c => c.name === "Polish (migrated) 2")?.steps[0]?.prompt).toBe("sibling");
	});

	it.each([false, true])(
		"reserves active .yml names during sibling fallback and restores the selected chain on repair (linked: %s)",
		async linked => {
			const preferred = path.join(project, "CHAINS.yml");
			await Bun.write(
				path.join(agentDir, "CHAINS.toml"),
				'[[chains]]\nname="Polish"\nsteps=[{name="s",prompt="wrong owner"}]\n',
			);
			const good =
				"chains:\n  - name: Polish\n    steps: [{name: s, prompt: active}]\n  - name: Polish (migrated)\n    steps: [{name: s, prompt: reserved}]\n";
			const broken = good + "  - name: Broken\n";
			const source = linked ? path.join(root, "legacy") : preferred;
			await Bun.write(source, broken);
			if (linked) await fs.symlink(source, preferred);
			await Bun.write(
				path.join(project, "CHAINS.yaml"),
				"chains:\n  - name: Polish\n    steps: [{name: s, prompt: sibling}]\n  - name: Other\n    steps: [{name: s, prompt: usable}]\n",
			);
			const notice = await migrateChains(project, agentDir);
			expect(notice).toContain("no valid steps");
			expect(notice).toContain("Polish (migrated) 2");
			expect(await Bun.file(preferred).text()).toBe(broken);
			expect(await Bun.file(`${preferred}.imported`).exists()).toBe(false);
			const selected = "Polish";
			const partial = await discoverChains(project, agentDir);
			expect(partial.chains.find(chain => chain.name === selected)).toBeUndefined();
			expect(partial.chains.find(chain => chain.name === "Other")?.steps[0]?.prompt).toBe("usable");
			expect(await migrateChains(project, agentDir)).toContain("no valid steps");
			expect(
				(await discoverChains(project, agentDir)).chains.find(chain => chain.name === selected),
			).toBeUndefined();
			expect(
				(await discoverChains(root, agentDir)).chains.find(chain => chain.name === selected)?.steps[0]?.prompt,
			).toBe("wrong owner");
			await Bun.write(source, good);
			await migrateChains(project, agentDir);
			const repaired = await discoverChains(project, agentDir);
			expect(repaired.chains.find(chain => chain.name === selected)?.steps[0]?.prompt).toBe("active");
			expect(repaired.chains.find(chain => chain.name === "Polish (migrated)")?.steps[0]?.prompt).toBe("reserved");
			expect(repaired.chains.find(chain => chain.name === "Polish (migrated) 2")?.steps[0]?.prompt).toBe("sibling");
			expect(await migrateChains(project, agentDir)).toBeUndefined();
		},
	);

	it.each(["deleted", "completed"] as const)(
		"releases a %s preferred mask on restart without another import",
		async disposition => {
			const legacy = path.join(project, "CHAINS.yml");
			const marker = path.join(project, "CHAINS.toml.imported");
			await Bun.write(
				path.join(agentDir, "CHAINS.toml"),
				'[[chains]]\nname="Polish"\nsteps=[{name="s",prompt="user"}]\n',
			);
			await Bun.write(
				legacy,
				"chains:\n  - name: Polish\n    steps: [{name: s, prompt: active}]\n  - name: Broken\n",
			);
			expect(await migrateChains(project, agentDir)).toContain("no valid steps");
			expect((await discoverChains(project, agentDir)).chains).toEqual([]);
			const pending = await Bun.file(marker).text();
			if (disposition === "deleted") {
				await fs.unlink(legacy);
				// An unreadable source is not an absent one, even across repeated launches.
				await fs.mkdir(legacy);
				expect(await migrateChains(project, agentDir)).toContain("import failed");
				expect(await Bun.file(marker).text()).toBe(pending);
				expect((await discoverChains(project, agentDir)).chains).toEqual([]);
				await fs.rmdir(legacy);
			} else {
				// Interrupt a successful per-source migration before its owner mask is released.
				await Bun.write(`${legacy}.imported`, "chains-v1\n");
			}
			expect(await migrateChains(project, agentDir)).toBeUndefined();
			expect((await discoverChains(project, agentDir)).chains[0]?.steps[0]?.prompt).toBe("user");
			expect(await Bun.file(path.join(project, "CHAINS.toml")).exists()).toBe(false);
			const released = await fs.stat(marker);
			expect(await migrateChains(project, agentDir)).toBeUndefined();
			expect((await fs.stat(marker)).ino).toBe(released.ino);
			expect((await discoverChains(project, agentDir)).chains[0]?.steps[0]?.prompt).toBe("user");
		},
	);

	it.each([false, true])(
		"keeps canonical edits on preferred recovery (broken secondary: %s)",
		async brokenSecondary => {
			const file = path.join(project, "CHAINS.toml");
			const legacy = path.join(project, "CHAINS.yml");
			await Bun.write(
				path.join(agentDir, "CHAINS.toml"),
				'[[chains]]\nname="Polish"\nsteps=[{name="s",prompt="wrong owner"}]\n',
			);
			const good = "chains:\n  - name: Polish\n    steps: [{name: s, prompt: preferred}]\n";
			await Bun.write(legacy, good + "  - name: Broken\n");
			expect(await migrateChains(project, agentDir)).toContain("no valid steps");
			expect((await discoverChains(project, agentDir)).chains).toEqual([]);
			expect(await Bun.file(file).exists()).toBe(false);
			await saveChainsConfigFile(file, { chains: [{ name: "Polish", steps: [{ name: "s", prompt: "edited" }] }] });
			expect((await discoverChains(project, agentDir)).chains[0]?.steps[0]?.prompt).toBe("edited");
			const secondary = path.join(project, "CHAINS.yaml");
			if (brokenSecondary) await Bun.write(secondary, "chains: [");
			await Bun.write(legacy, good);
			await migrateChains(project, agentDir);
			const recovered = await discoverChains(project, agentDir);
			expect(recovered.chains.map(c => [c.name, c.steps[0]?.prompt])).toEqual([
				["Polish", "edited"],
				["Polish (migrated)", "preferred"],
			]);
			if (brokenSecondary) expect(await migrateChains(project, agentDir)).toContain("import failed");
			else expect(await migrateChains(project, agentDir)).toBeUndefined();
			await saveChainsConfigFile(file, { chains: [] });
			expect((await discoverChains(project, agentDir)).chains[0]?.steps[0]?.prompt).toBe("wrong owner");
			if (brokenSecondary) {
				await Bun.write(secondary, "chains: [{name: Other, steps: [{name: s, prompt: fixed}]}]\n");
				await migrateChains(project, agentDir);
				expect(await migrateChains(project, agentDir)).toBeUndefined();
				expect((await discoverChains(project, agentDir)).chains.map(c => c.name)).toEqual(["Polish", "Other"]);
			}
		},
	);

	it("imports unknown legacy tools losslessly when no TOML exists", async () => {
		const file = path.join(project, "CHAINS.toml");
		await Bun.write(
			path.join(project, "CHAINS.yml"),
			"chains: [{name: Legacy, steps: [{name: s, prompt: keep, tools: [read, stale]}]}]\n",
		);
		expect(await migrateChains(project, agentDir)).toContain("1 imported");
		const runtime = await discoverChains(project, agentDir);
		expect(runtime.chains.find(c => c.name === "Legacy")?.steps[0]?.tools).toEqual(["read"]);
		expect(runtime.warnings.join(" ")).toContain("stale");
		const doc = await loadChainsConfigFile(file);
		expect(doc.chains.find(c => c.name === "Legacy")?.steps[0]?.tools).toEqual(["read", "stale"]);
		for (const chain of doc.chains) chain.steps[0]!.tools = ["read"];
		await saveChainsConfigFile(file, doc);
		expect((await discoverChains(project, agentDir)).warnings).toEqual([]);
		expect(await migrateChains(project, agentDir)).toBeUndefined();
	});

	it("saves a repaired tool list or removed chain but never drops invisible rows", async () => {
		const file = path.join(project, "CHAINS.toml");
		const source =
			'future = 1\n[[chains]]\nname = "Fix"\nsteps = [{ name = "s", prompt = "p", tools = ["read", "unknown"] }]\n[[chains]]\nname = "Keep"\nsteps = [{name = "k", prompt = "keep", extra = 7}]\n';
		await Bun.write(file, source);
		const editor = chainEditorFiles(
			{ agentDir, projectDir: project },
			() => {},
			async () => {},
			() => "",
		);
		const draft = await editor.loadDoc("project");
		expect(draft.warnings?.[0]).toContain("unknown tool");
		await expect(editor.save("project", draft)).rejects.toThrow("unknown tool");
		expect(await Bun.file(file).text()).toBe(source);
		draft.chains[0]!.steps[0]!.tools = ["read"];
		await editor.save("project", draft);
		expect(draft.warnings).toBeUndefined();
		await Bun.write(file, source);
		const removed = await editor.loadDoc("project");
		removed.chains.shift();
		await editor.save("project", removed);
		expect(parseSettingsToml(await Bun.file(file).text())).toMatchObject({
			future: 1,
			chains: [{ name: "Keep", steps: [{ extra: 7 }] }],
		});
		const hidden = source + '[[chains]]\nname="broken"\n';
		await Bun.write(file, hidden);
		const unsafe = await editor.loadDoc("project");
		unsafe.chains.shift();
		await expect(editor.save("project", unsafe)).rejects.toThrow("no valid steps");
		expect(await Bun.file(file).text()).toBe(hidden);
	});

	it("materializes the owned transcript and resolves the latest Session roster after a move", async () => {
		const sessionDir = path.join(root, "session");
		const transcript = `${sessionDir}.jsonl`;
		const dirs = { agentDir, projectDir: project, sessionDir };
		const editor = chainEditorFiles(
			dirs,
			() => {},
			async () => {
				await Bun.write(transcript, '{"type":"session","id":"a"}\n');
			},
			() => "",
		);
		const doc = await editor.loadDoc("session");
		expect(await Bun.file(transcript).exists()).toBe(false);
		doc.chains.push({ name: "one", steps: [{ name: "first", prompt: "session" }] });
		await editor.save("session", doc);
		expect(hasSessionDefinitions(transcript)).toBe(true);
		await saveChainsConfigFile(chainsConfigFilePath("project", dirs), {
			chains: [{ name: "one", steps: [{ name: "first", prompt: "project" }] }],
		});
		expect((await discoverChains(project, agentDir, sessionDir)).chains).toEqual(doc.chains);
		const moved = path.join(root, "moved");
		await fs.rename(transcript, `${moved}.jsonl`);
		await fs.rename(sessionDir, moved);
		expect((await discoverChains(project, agentDir, moved)).chains).toEqual(doc.chains);
		expect((await discoverChains(project, agentDir, sessionDir)).chains[0]?.steps[0]?.prompt).toBe("project");
		await fs.symlink(moved, sessionDir, "dir");
		await expect(editor.loadDoc("session")).rejects.toThrow();
		await expect(editor.save("session", { chains: [] })).rejects.toThrow();
		expect((await discoverChains(project, agentDir, sessionDir)).chains[0]?.steps[0]?.prompt).toBe("project");
		expect((await discoverChains(project, agentDir, moved)).chains).toEqual(doc.chains);
	});

	it("refuses unavailable Session, stale, selected-name and redirected writes", async () => {
		const editor = chainEditorFiles(
			{ projectDir: project, agentDir },
			() => {},
			async () => {},
			() => "active",
		);
		await expect(editor.loadDoc("session")).rejects.toThrow("session");
		const doc = await editor.loadDoc("project");
		doc.chains.push({ name: "active", steps: [{ name: "step", prompt: "reserved" }] });
		await expect(editor.save("project", doc)).rejects.toThrow("active");
		const file = path.join(project, "CHAINS.toml");
		expect(await Bun.file(file).exists()).toBe(false);
		await Bun.write(file, "future = 1\n");
		await expect(editor.save("project", doc)).rejects.toThrow("changed");
		await fs.symlink(file, path.join(agentDir, "CHAINS.toml"));
		await expect(editor.loadDoc("user")).rejects.toThrow();
		expect(await Bun.file(file).text()).toBe("future = 1\n");
	});
});
