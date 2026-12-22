import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getManagedSkillsDir, writeManagedSkill } from "@oh-my-pi/pi-coding-agent/autolearn/managed-skills";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import type { LoadContext } from "@oh-my-pi/pi-coding-agent/capability/types";
import { scanSkillsFromDir } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";

describe("frontmatter TOML sidecars through discovery and writers", () => {
	let home: string;
	let project: string;
	let originalAgentDir: string;

	beforeEach(async () => {
		// The test agent-dir guard only accepts directories under os.tmpdir().
		home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-frontmatter-sidecar-"));
		project = path.join(home, "project");
		await fs.mkdir(project, { recursive: true });
		originalAgentDir = getAgentDir();
		spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		clearFsCache();
	});

	afterEach(async () => {
		spyOn(os, "homedir").mockRestore();
		spyOn(logger, "warn").mockRestore();
		setAgentDir(originalAgentDir);
		clearFsCache();
		await removeWithRetries(home);
	});

	async function writeAgent(name: string, toml?: string): Promise<void> {
		const agentsDir = path.join(project, ".omp", "agents");
		await fs.mkdir(agentsDir, { recursive: true });
		await fs.writeFile(
			path.join(agentsDir, `${name}.md`),
			`---\nname: ${name}\ndescription: YAML description\n---\n\nYou are ${name}.\n`,
		);
		if (toml !== undefined) await fs.writeFile(path.join(agentsDir, `${name}.toml`), toml);
	}

	test("agent sidecar replaces the YAML frontmatter; body loses the fence", async () => {
		await writeAgent(
			"sidecar-agent",
			'name = "toml-agent"\ndescription = "TOML description"\nthinking-level = "low"\n',
		);
		const { agents } = await discoverAgents(project, home);
		const agent = agents.find(a => a.name === "toml-agent");
		expect(agent).toBeDefined();
		expect(agent?.description).toBe("TOML description");
		expect(agent?.systemPrompt).toBe("\nYou are sidecar-agent.\n");
		expect(agents.some(a => a.name === "sidecar-agent")).toBe(false);
	});

	test("invalid agent sidecar fails closed instead of using YAML", async () => {
		spyOn(logger, "warn").mockImplementation(() => {});
		await writeAgent("broken-agent", "name = \n");
		await writeAgent("plain-agent");
		const { agents } = await discoverAgents(project, home);
		expect(agents.some(a => a.name === "broken-agent")).toBe(false);
		expect(agents.find(a => a.name === "plain-agent")?.description).toBe("YAML description");
	});

	test("skill sidecar replaces the frontmatter through the skill scan", async () => {
		const skillsDir = path.join(project, ".omp", "skills");
		const withToml = path.join(skillsDir, "toml-skill");
		const plain = path.join(skillsDir, "plain-skill");
		const broken = path.join(skillsDir, "broken-skill");
		for (const dir of [withToml, plain, broken]) await fs.mkdir(dir, { recursive: true });
		await fs.writeFile(path.join(withToml, "SKILL.md"), "---\nname: toml-skill\nenabled: false\n---\n# Body\n");
		await fs.writeFile(path.join(withToml, "SKILL.toml"), 'description = "From TOML"\n');
		await fs.writeFile(path.join(plain, "SKILL.md"), "---\ndescription: From YAML\n---\n# Plain\n");
		await fs.writeFile(path.join(broken, "SKILL.md"), "---\ndescription: From YAML\n---\n# Broken\n");
		await fs.writeFile(path.join(broken, "SKILL.toml"), "description = [\n");
		spyOn(logger, "warn").mockImplementation(() => {});

		const ctx: LoadContext = { cwd: project, home, repoRoot: project };
		const { items, warnings } = await scanSkillsFromDir(ctx, {
			dir: skillsDir,
			providerId: "native",
			level: "project",
			requireDescription: true,
		});
		const byName = new Map(items.map(skill => [skill.name, skill]));
		expect(byName.get("toml-skill")?.frontmatter?.description).toBe("From TOML");
		expect(byName.get("toml-skill")?.content).toBe("# Body\n");
		expect(byName.get("plain-skill")?.frontmatter?.description).toBe("From YAML");
		expect(byName.has("broken-skill")).toBe(false);
		expect(warnings?.some(w => w.includes("broken-skill"))).toBe(true);
	});

	test("managed skill update writes the sidecar and leaves the YAML fence untouched", async () => {
		await writeManagedSkill({
			origin: { generator: "manage_skill" },
			action: "create",
			name: "demo",
			description: "Old.",
			body: "Old body",
		});
		const dir = path.join(getManagedSkillsDir(), "demo");
		const md = path.join(dir, "SKILL.md");
		const toml = path.join(dir, "SKILL.toml");
		const fence = (await Bun.file(md).text()).split("\n\n")[0];
		await fs.writeFile(toml, '# operator\nname = "demo"\ndescription = "Old."\nextra = 1\n');

		await writeManagedSkill({
			origin: { generator: "manage_skill" },
			action: "update",
			name: "demo",
			description: "New.",
			body: "New body",
		});

		const markdown = await Bun.file(md).text();
		expect(markdown.startsWith(fence)).toBe(true);
		expect(markdown).toContain("description: Old.");
		expect(markdown).toContain("New body");
		expect(markdown).not.toContain("Old body");
		const sidecar = await Bun.file(toml).text();
		expect(sidecar).toContain("# operator");
		expect(Bun.TOML.parse(sidecar)).toEqual({ name: "demo", description: "New.", extra: 1 });
	});

	test("managed skill without a sidecar is written as YAML and gains no TOML", async () => {
		await writeManagedSkill({
			origin: { generator: "manage_skill" },
			action: "create",
			name: "plain",
			description: "D.",
			body: "Body",
		});
		await writeManagedSkill({
			origin: { generator: "manage_skill" },
			action: "update",
			name: "plain",
			description: "E.",
			body: "Body 2",
		});
		const dir = path.join(getManagedSkillsDir(), "plain");
		expect(await Bun.file(path.join(dir, "SKILL.md")).text()).toContain("description: E.");
		expect(await Bun.file(path.join(dir, "SKILL.toml")).exists()).toBe(false);
	});
});
