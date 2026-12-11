import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentsHubDeps } from "../src/modes/agents-hub-deps";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

let state: SettingsTestState | undefined;
const cleanup: string[] = [];

beforeEach(() => {
	state = beginSettingsTest();
});

afterEach(async () => {
	for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	restoreSettingsTestState(state);
});

const definition = (name: string, prompt = "Do the work.") =>
	`---\nname: ${name}\ndescription: ${name} agent\ntools: read\n---\n${prompt}\n`;

async function fixture(options: { session?: boolean; assertTarget?: () => void } = {}) {
	// Project discovery stops at HOME; keep the fixture beneath it.
	const root = await fs.mkdtemp(path.join(os.homedir(), ".agents-hub-deps-"));
	cleanup.push(root);
	const project = path.join(root, "project");
	const artifacts = path.join(root, "artifacts");
	await fs.mkdir(path.join(project, ".omp", "agents"), { recursive: true });
	const settings = Settings.isolated({});
	const models = new ModelRegistry(await createInMemoryAuthStorage());
	vi.spyOn(models, "getAvailable").mockReturnValue([]);
	const deps = createAgentsHubDeps(
		project,
		settings,
		models,
		() => ({ explicit: [], configured: [], configuredLevel: "user", mode: "explicit-only" }),
		undefined,
		undefined,
		undefined,
		{
			tools: () => [],
			sessionDir: () => (options.session === false ? undefined : artifacts),
			assertTarget: options.assertTarget,
		},
	);
	return {
		deps,
		projectAgents: path.join(project, ".omp", "agents"),
		sessionAgents: path.join(artifacts, "agents"),
		root,
	};
}

describe("agents hub scoped definitions", () => {
	it("marks session definitions as winning over project ones and keeps the hidden one editable", async () => {
		const f = await fixture();
		await Bun.write(path.join(f.projectAgents, "dev.md"), definition("dev", "Project prompt."));
		await Bun.write(path.join(f.sessionAgents, "dev.md"), definition("dev", "Session prompt."));
		const agents = (await f.deps.loadAgents()).filter(agent => agent.name === "dev");
		expect(agents.map(agent => [agent.scope, agent.overriddenBy])).toEqual([
			["session", undefined],
			["project", "session"],
		]);
		f.deps.dispose?.();
	});

	it("creates in the chosen scope, rewrites only owned files and copies a borrowed one as an override", async () => {
		const f = await fixture();
		await Bun.write(path.join(f.projectAgents, "dev.md"), definition("dev"));
		const project = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		// Saving the project definition into the session scope writes a new file there, never the project file.
		const written = await f.deps.saveDefinition("session", { ...project, systemPrompt: "Session copy." }, project);
		expect(written).toBe(path.join(f.sessionAgents, "dev.md"));
		expect(await Bun.file(path.join(f.projectAgents, "dev.md")).text()).toBe(definition("dev"));
		const saved = await Bun.file(written).text();
		// Hub provenance never reaches the saved file.
		for (const key of ["scope", "plugin", "overriddenBy", "disabled", "filePath", "source"])
			expect(saved).not.toMatch(new RegExp(`^${key}:`, "m"));
		const session = (await f.deps.loadAgents()).find(agent => agent.scope === "session")!;
		expect(await f.deps.saveDefinition("session", { ...session, systemPrompt: "Edited." }, session)).toBe(written);
		f.deps.dispose?.();
	});

	it("refuses the session scope without an artifact directory", async () => {
		const f = await fixture({ session: false });
		expect(f.deps.sessionScopeAvailable?.()).toBe(false);
		await expect(
			f.deps.saveDefinition("session", { name: "fresh", description: "Fresh agent", systemPrompt: "x" }),
		).rejects.toThrow(/artifact directory/);
		f.deps.dispose?.();
	});

	it("deletes the sidecar with its Markdown and rejects an orphaned sidecar on create", async () => {
		const f = await fixture();
		await Bun.write(path.join(f.projectAgents, "dev.md"), definition("dev"));
		await Bun.write(path.join(f.projectAgents, "dev.toml"), 'name = "dev"\ndescription = "dev agent"\n');
		const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		await f.deps.deleteDefinition!(dev);
		expect(await Bun.file(path.join(f.projectAgents, "dev.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(f.projectAgents, "dev.toml")).exists()).toBe(false);

		await Bun.write(path.join(f.projectAgents, "ghost.toml"), 'description = "stale"\n');
		await expect(
			f.deps.saveDefinition("project", { name: "ghost", description: "Ghost agent", systemPrompt: "x" }),
		).rejects.toThrow(/already exists/);
		f.deps.dispose?.();
	});

	it("leaves files intact when the session target changed before delete", async () => {
		let stale = false;
		const f = await fixture({
			assertTarget: () => {
				if (stale) throw new Error("session changed");
			},
		});
		await Bun.write(path.join(f.sessionAgents, "dev.md"), definition("dev"));
		const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		stale = true;
		await expect(f.deps.deleteDefinition!(dev)).rejects.toThrow("session changed");
		expect(await Bun.file(path.join(f.sessionAgents, "dev.md")).exists()).toBe(true);
		f.deps.dispose?.();
	});

	it("refuses to write through a scope entry linked to another scope", async () => {
		const f = await fixture();
		const outside = path.join(f.root, "elsewhere.md");
		await Bun.write(outside, definition("linked"));
		await fs.mkdir(f.sessionAgents, { recursive: true });
		await fs.symlink(outside, path.join(f.sessionAgents, "linked.md"));
		const linked = (await f.deps.loadAgents()).find(agent => agent.name === "linked")!;
		expect(linked.scope).toBe("session");
		await expect(f.deps.saveDefinition("session", { ...linked, systemPrompt: "Changed." }, linked)).rejects.toThrow(
			/outside the scope/,
		);
		expect(await Bun.file(outside).text()).toBe(definition("linked"));
		f.deps.dispose?.();
	});
});
