import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { frontmatterSidecarPath, getAgentDir, getSessionsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { createAgentsHubDeps } from "../src/modes/agents-hub-deps";
import { findMostRecentNonEmptySession, listSessionsForPicker } from "../src/session/session-listing";
import { SessionManager } from "../src/session/session-manager";
import { FileSessionStorage } from "../src/session/session-storage";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";
import { personaFeature, sessionPersonaLocation } from "../src/neopi/persona";
import { discoverAgents } from "../src/task/discovery";
import { cfgTaskDisabledAgents } from "../src/task/settings";

let state: SettingsTestState | undefined;
const cleanup: string[] = [];
const owners: SessionManager[] = [];

beforeEach(() => {
	state = beginSettingsTest();
});

afterEach(async () => {
	for (const owner of owners.splice(0)) await owner.close();
	for (const dir of cleanup.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	restoreSettingsTestState(state);
});

const definition = (name: string, prompt = "Do the work.") =>
	`---\nname: ${name}\ndescription: ${name} agent\ntools: read\n---\n${prompt}\n`;

/** True for a dangling link too: deletion must remove the scope entry itself. */
const exists = (target: string) =>
	fs.lstat(target).then(
		() => true,
		() => false,
	);

async function fixture(
	options: {
		session?: boolean;
		assertTarget?: () => void;
		cwd?: string;
		personaLocation?: boolean;
		extension?: boolean;
		/**
		 * Where the active conversation's lazy transcript lives: beneath the sessions root, where real sessions
		 * live, or a custom directory. "separate custom" writes it to disk before the test starts.
		 */
		sessionStorage?: boolean | "separate custom";
		/** Custom session directory for the lazy transcript; defaults to one inside the fixture root. */
		sessionsDir?: string;
		root?: string;
		owner?: SessionManager;
	} = {},
) {
	// Project discovery stops at HOME; keep the fixture beneath it.
	const root = options.root ?? (await fs.mkdtemp(path.join(os.homedir(), ".agents-hub-deps-")));
	if (!options.root) cleanup.push(root);
	const project = path.join(root, "project");
	let artifacts: string;
	let ensureSessionTranscript: (() => Promise<void>) | undefined;
	let owner: SessionManager | undefined;
	if (options.sessionStorage === "separate custom") {
		const active = SessionManager.create(root, path.join(root, "sessions-a"));
		try {
			await active.ensureOnDisk();
			artifacts = active.getArtifactsDir()!;
		} finally {
			await active.close();
		}
	} else {
		// The Session directory belongs to a conversation with no turns yet; Save materializes it.
		const sessionsDir =
			options.sessionStorage === true
				? path.join(getSessionsDir(), "-project-", path.basename(root))
				: (options.sessionsDir ?? path.join(root, "sessions"));
		if (options.sessionStorage === true) cleanup.push(sessionsDir);
		const manager = options.owner ?? SessionManager.create(root, sessionsDir);
		owner = manager;
		owners.push(manager);
		artifacts = manager.getArtifactsDir()!;
		ensureSessionTranscript = () => manager.ensureDefinitionTranscript();
	}
	// An explicit extension root stands in for every borrowed plugin or extension agents directory.
	const extension = path.join(root, "extension");
	if (options.extension) await fs.mkdir(path.join(extension, "agents"), { recursive: true });
	await fs.mkdir(path.join(project, ".omp", "agents"), { recursive: true });
	const settings = Settings.isolated({});
	const models = new ModelRegistry(await createInMemoryAuthStorage());
	vi.spyOn(models, "getAvailable").mockReturnValue([]);
	const cwd = options.cwd ? path.join(project, options.cwd) : project;
	await fs.mkdir(cwd, { recursive: true });
	const deps = createAgentsHubDeps(
		cwd,
		settings,
		models,
		() => ({
			explicit: options.extension ? [extension] : [],
			configured: [],
			configuredLevel: "user",
			mode: "explicit-only",
		}),
		undefined,
		undefined,
		undefined,
		{
			tools: () => [],
			sessionDir: () => (options.session === false ? undefined : artifacts),
			assertTarget: options.assertTarget,
			ensureSessionTranscript,
			personaLocation: options.personaLocation ? () => ({ cwd, sessionDir: artifacts }) : undefined,
		},
	);
	return {
		deps,
		settings,
		projectAgents: path.join(project, ".omp", "agents"),
		sessionAgents: path.join(artifacts, "agents"),
		artifacts,
		owner,
		extensionAgents: path.join(extension, "agents"),
		cwd,
		root,
	};
}

describe("agents hub scoped definitions", () => {
	it("keeps a disabled User vault entry off when its Session namesake is enabled, without lifting global bans", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-vault-"));
		cleanup.push(root);
		setAgentDir(path.join(root, "profile"));
		const f = await fixture({ root });
		const sourceFile = path.join(getAgentDir(), "agents", "review.md");
		const vault = definition("review").replace("tools: read", "# Keep this note\ntools: read");
		await Bun.write(sourceFile, vault);
		const initial = (await f.deps.loadAgents()).find(agent => agent.filePath === sourceFile)!;
		await f.deps.saveDefinition("user", initial, initial, undefined, "disable");
		const parkedBody = await Bun.file(sourceFile).text();
		expect(parkedBody).toBe(vault.replace("---\n", "---\nscopeEnabled: false\n"));
		const parked = (await f.deps.loadAgents()).find(agent => agent.filePath === sourceFile)!;
		expect(parked.disabled).toBe(true);
		expect(cfgTaskDisabledAgents.get(f.settings)).toEqual([]);
		const target = await f.deps.saveDefinition("session", parked, parked, undefined, "copy");
		const copy = (await f.deps.loadAgents()).find(agent => agent.filePath === target)!;
		await f.deps.saveDefinition("session", { ...copy, name: "review" }, copy);
		const renamed = (await f.deps.loadAgents()).find(agent => agent.filePath === target)!;
		expect(renamed.disabled).toBe(true);
		cfgTaskDisabledAgents.set(f.settings, ["review"]);
		await expect(f.deps.saveDefinition("session", renamed, renamed, undefined, "enable")).rejects.toThrow(
			/globally disabled.*Press b/,
		);
		expect(cfgTaskDisabledAgents.get(f.settings)).toEqual(["review"]);
		expect((await f.deps.loadAgents()).find(agent => agent.filePath === target)?.globallyDisabled).toBe(true);
		f.deps.setAgentDisabled("review", { disabled: false });
		await f.deps.saveDefinition("session", renamed, renamed, undefined, "enable");
		const rows = (await f.deps.loadAgents()).filter(agent => agent.name === "review");
		expect(rows.map(agent => [agent.scope, agent.disabled])).toEqual([
			["session", false],
			["user", true],
		]);
		expect(await Bun.file(sourceFile).text()).toBe(parkedBody);
		const active = await discoverAgents(f.cwd, undefined, undefined, undefined, { sessionDir: f.artifacts });
		expect(active.agents.find(agent => agent.name === "review")?.filePath).toBe(target);
		f.deps.dispose?.();
	});

	it("toggles a flow mapping twice without rewriting the Markdown body", async () => {
		const f = await fixture();
		const file = path.join(f.projectAgents, "flow.md");
		const body = "Review changes.\n---\nscopeEnabled: false\n";
		await Bun.write(file, "---\n{name: flow, description: Review changes}\n---\n" + body);
		for (const operation of ["disable", "enable"] as const) {
			const agent = (await f.deps.loadAgents()).find(item => item.filePath === file)!;
			await f.deps.saveDefinition("project", agent, agent, undefined, operation);
			expect(await Bun.file(file).text()).toEndWith("---\n" + body);
			expect((await f.deps.loadAgents()).find(item => item.filePath === file)?.disabled).toBe(
				operation === "disable",
			);
		}
		f.deps.dispose?.();
	});

	it("toggles a sidecar-backed definition without changing its Markdown or other metadata", async () => {
		const f = await fixture();
		const file = path.join(f.projectAgents, "vault.md");
		const sidecar = frontmatterSidecarPath(file)!;
		const markdown = "Use the local conventions.\n";
		const metadata = '# Retain comments\nname = "vault"\ndescription = "Vault agent"\ntools = ["read"]\n';
		await Bun.write(file, markdown);
		await Bun.write(sidecar, metadata);
		const agent = (await f.deps.loadAgents()).find(item => item.filePath === file)!;
		await f.deps.saveDefinition("project", agent, agent, undefined, "disable");
		expect(await Bun.file(file).text()).toBe(markdown);
		expect(await Bun.file(sidecar).text()).toContain(metadata);
		const parked = (await f.deps.loadAgents()).find(item => item.filePath === file)!;
		expect(parked.disabled).toBe(true);
		await f.deps.saveDefinition("project", parked, parked, undefined, "enable");
		expect((await f.deps.loadAgents()).find(item => item.filePath === file)?.disabled).toBe(false);
		expect(await Bun.file(file).text()).toBe(markdown);
		const current = (await f.deps.loadAgents()).find(item => item.filePath === file)!;
		const changed = `# External note\n${await Bun.file(sidecar).text()}`;
		await Bun.write(sidecar, changed);
		await expect(f.deps.saveDefinition("project", current, current)).rejects.toThrow(/changed since/);
		await expect(f.deps.deleteDefinition!(current)).rejects.toThrow(/changed since/);
		expect(await Bun.file(sidecar).text()).toBe(changed);
		expect(await Bun.file(file).text()).toBe(markdown);
		f.deps.dispose?.();
	});

	it("parks copies independently, preserves activation through rename and only shadows on explicit enable", async () => {
		const f = await fixture();
		const file = path.join(f.projectAgents, "source.md");
		const body = definition("review", "Original instructions.");
		await Bun.write(file, body);
		await f.owner!.ensureOnDisk();
		await Bun.write(path.join(f.sessionAgents, "alias.md"), definition("review (copy)"));
		await Bun.write(path.join(f.sessionAgents, "review (copy) 2.toml"), "name = 'orphan'\n");
		const loaded = await f.deps.loadAgents();
		const source = loaded.find(agent => agent.filePath === file)!;
		const target = await f.deps.saveDefinition("session", source, source, undefined, "copy");
		expect(target).toBe(path.join(f.sessionAgents, "review (copy) 3.md"));
		const findCopy = async () => (await f.deps.loadAgents()).find(agent => agent.filePath === target)!;
		const effective = async () =>
			(await discoverAgents(f.cwd, undefined, undefined, undefined, { sessionDir: f.artifacts })).agents;
		const copy = await findCopy();
		expect(copy).toMatchObject({ name: "review (copy) 3", disabled: true, scopeEnabled: false, tools: ["read"] });
		expect((await effective()).some(agent => agent.filePath === target)).toBe(false);
		await expect(f.deps.saveDefinition("session", { ...copy, name: "review (copy)" }, copy)).rejects.toThrow(
			/already exists/,
		);
		const renamed = { ...copy, name: "review", systemPrompt: "Independent instructions." };
		expect(await f.deps.saveDefinition("session", renamed, copy)).toBe(target);
		const parked = await findCopy();
		expect(parked).toMatchObject({ name: "review", disabled: true });
		expect((await effective()).find(agent => agent.name === "review")?.filePath).toBe(file);
		await f.deps.saveDefinition("session", parked, parked, undefined, "enable");
		expect((await effective()).find(agent => agent.name === "review")?.filePath).toBe(target);
		const enabled = await findCopy();
		await f.deps.saveDefinition("session", enabled, enabled, undefined, "disable");
		expect((await effective()).find(agent => agent.name === "review")?.filePath).toBe(file);
		expect(await Bun.file(file).text()).toBe(body);
		expect(source.disabled).toBe(false);
		f.deps.dispose?.();
	});

	it("refuses a changed source or stale copied file without replacing either", async () => {
		const f = await fixture();
		const file = path.join(f.projectAgents, "source.md");
		await Bun.write(file, definition("review"));
		const source = (await f.deps.loadAgents()).find(agent => agent.filePath === file)!;
		const target = await f.deps.saveDefinition("session", source, source, undefined, "copy");
		const copy = (await f.deps.loadAgents()).find(agent => agent.filePath === target)!;
		const changed = definition("review", "Changed outside the editor.");
		await Bun.write(file, changed);
		await Bun.write(target, changed);
		await expect(f.deps.saveDefinition("project", { ...source, description: "dirty" }, source)).rejects.toThrow(
			/changed since/,
		);
		await expect(f.deps.deleteDefinition!(source)).rejects.toThrow(/changed since/);
		await expect(f.deps.saveDefinition("session", source, source, undefined, "copy")).rejects.toThrow(
			/changed since/,
		);
		await expect(f.deps.saveDefinition("session", { ...copy, name: "renamed" }, copy)).rejects.toThrow(
			/changed since/,
		);
		expect(await Bun.file(file).text()).toBe(changed);
		expect(await Bun.file(target).text()).toBe(changed);
		f.deps.dispose?.();
	});

	it("marks session definitions as winning over project ones and keeps the hidden one editable", async () => {
		const f = await fixture();
		await f.owner!.ensureOnDisk();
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
		await f.owner!.ensureOnDisk();
		await Bun.write(path.join(f.sessionAgents, "dev.md"), definition("dev"));
		const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		stale = true;
		await expect(f.deps.deleteDefinition!(dev)).rejects.toThrow("session changed");
		expect(await Bun.file(path.join(f.sessionAgents, "dev.md")).exists()).toBe(true);
		f.deps.dispose?.();
	});

	it("refuses Save, Delete and external edit through a Markdown entry linked into another scope", async () => {
		const f = await fixture();
		await f.owner!.ensureOnDisk();
		const projectFile = path.join(f.projectAgents, "source.md");
		await Bun.write(projectFile, definition("linked"));
		await fs.mkdir(f.sessionAgents, { recursive: true });
		const link = path.join(f.sessionAgents, "linked.md");
		await fs.symlink(projectFile, link);
		const linked = (await f.deps.loadAgents()).find(agent => agent.filePath === link)!;
		expect(linked.scope).toBe("session");
		await expect(f.deps.saveDefinition("session", { ...linked, systemPrompt: "Changed." }, linked)).rejects.toThrow(
			/outside the session agents directory/,
		);
		await expect(f.deps.deleteDefinition!(linked)).rejects.toThrow(/outside the session agents directory/);
		await expect(f.deps.assertDefinitionWritable(link)).rejects.toThrow(/outside the session agents directory/);
		expect(await Bun.file(projectFile).text()).toBe(definition("linked"));
		expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
		f.deps.dispose?.();
	});

	it("refuses every operation when only the TOML sidecar links into another scope", async () => {
		const f = await fixture();
		await fs.mkdir(f.sessionAgents, { recursive: true });
		const sessionToml = path.join(f.sessionAgents, "side.toml");
		const toml = 'name = "side"\ndescription = "side agent"\n';
		await Bun.write(sessionToml, toml);
		const markdown = path.join(f.projectAgents, "side.md");
		await Bun.write(markdown, "Side prompt.\n");
		await fs.symlink(sessionToml, path.join(f.projectAgents, "side.toml"));
		const side = (await f.deps.loadAgents()).find(agent => agent.filePath === markdown)!;
		expect(side.scope).toBe("project");
		await expect(f.deps.saveDefinition("project", { ...side, systemPrompt: "Changed." }, side)).rejects.toThrow(
			/outside the project agents directory/,
		);
		await expect(f.deps.deleteDefinition!(side)).rejects.toThrow(/outside the project agents directory/);
		await expect(f.deps.assertDefinitionWritable(markdown)).rejects.toThrow(/outside the project agents directory/);
		expect(await Bun.file(sessionToml).text()).toBe(toml);
		expect(await Bun.file(markdown).text()).toBe("Side prompt.\n");
		f.deps.dispose?.();
	});

	it("refuses every operation when a scope's whole agents directory links to another scope's", async () => {
		const f = await fixture();
		await f.owner!.ensureOnDisk();
		const projectFile = path.join(f.projectAgents, "dev.md");
		await Bun.write(projectFile, definition("dev"));
		await fs.mkdir(f.artifacts, { recursive: true });
		await fs.symlink(f.projectAgents, f.sessionAgents);
		const viaSession = path.join(f.sessionAgents, "dev.md");
		const dev = (await f.deps.loadAgents()).find(agent => agent.scope === "session" && agent.name === "dev")!;
		await expect(f.deps.saveDefinition("session", { ...dev, systemPrompt: "Changed." }, dev)).rejects.toThrow(
			/outside the session agents directory/,
		);
		await expect(f.deps.deleteDefinition!(dev)).rejects.toThrow(/outside the session agents directory/);
		await expect(f.deps.assertDefinitionWritable(viaSession)).rejects.toThrow(/outside the session agents directory/);
		expect(await Bun.file(projectFile).text()).toBe(definition("dev"));
		f.deps.dispose?.();
	});

	it("allows Save, external edit and Delete through a link to an exterior dotfiles file", async () => {
		const f = await fixture();
		const dotfile = path.join(f.root, "dotfiles", "dot.md");
		await Bun.write(dotfile, definition("dot"));
		const link = path.join(f.projectAgents, "dot.md");
		await fs.symlink(dotfile, link);
		const dot = (await f.deps.loadAgents()).find(agent => agent.name === "dot")!;
		expect(dot.scope).toBe("project");
		await f.deps.assertDefinitionWritable(link);
		expect(await f.deps.saveDefinition("project", { ...dot, systemPrompt: "Edited." }, dot)).toBe(link);
		expect(await Bun.file(dotfile).text()).toContain("Edited.");
		expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
		const edited = (await f.deps.loadAgents()).find(agent => agent.name === "dot")!;
		await f.deps.deleteDefinition!(edited);
		// Delete removes the scope's entry, never the dotfiles file it links to.
		expect(await exists(link)).toBe(false);
		expect(await Bun.file(dotfile).exists()).toBe(true);
		f.deps.dispose?.();
	});

	it.each(["default", "custom sibling", "separate custom"] as const)(
		"refuses edits through a Project link to an inactive agent in %s session storage",
		async storage => {
			const f = await fixture({ sessionStorage: storage === "separate custom" ? storage : storage === "default" });
			// Session B is inactive and its agents directory is never passed to discovery.
			let otherArtifacts = path.join(getSessionsDir(), "-elsewhere-", `${path.basename(f.root)}-b`);
			let originalTranscript: string | undefined;
			if (storage !== "default") {
				const manager = SessionManager.create(
					f.root,
					storage === "separate custom" ? path.join(f.root, "sessions-b") : path.dirname(f.artifacts),
				);
				try {
					await manager.ensureOnDisk();
					otherArtifacts = manager.getArtifactsDir()!;
					originalTranscript = await Bun.file(manager.getSessionFile()!).text();
				} finally {
					await manager.close();
				}
			}
			const otherAgents = path.join(otherArtifacts, "agents");
			cleanup.push(otherArtifacts);
			const theirs = path.join(otherAgents, "dev.md");
			await Bun.write(theirs, definition("dev"));
			const link = path.join(f.projectAgents, "dev.md");
			await Bun.write(link, definition("dev"));
			const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
			await fs.unlink(link);
			await fs.symlink(theirs, link);
			expect((await f.deps.loadAgents()).some(agent => agent.filePath === link)).toBe(false);
			await expect(f.deps.saveDefinition("project", { ...dev, systemPrompt: "Changed." }, dev)).rejects.toThrow(
				/another session's storage/,
			);
			await expect(f.deps.deleteDefinition!(dev)).rejects.toThrow(/another session's storage/);
			await expect(f.deps.assertDefinitionWritable(link)).rejects.toThrow(/another session's storage/);
			expect(await Bun.file(theirs).text()).toBe(definition("dev"));
			expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);

			// A loaded entry relinked to a file B does not have yet must not create it through the link.
			const late = path.join(f.projectAgents, "late.md");
			await Bun.write(late, definition("late"));
			const loaded = (await f.deps.loadAgents()).find(agent => agent.name === "late")!;
			await fs.rm(late);
			await fs.symlink(path.join(otherAgents, "late.md"), late);
			await expect(
				f.deps.saveDefinition("project", { ...loaded, systemPrompt: "Changed." }, loaded),
			).rejects.toThrow(/another session's storage/);
			expect(await exists(path.join(otherAgents, "late.md"))).toBe(false);

			if (originalTranscript !== undefined) {
				const transcript = `${otherArtifacts}.jsonl`;
				await fs.rm(late);
				await fs.symlink(transcript, late);
				await expect(f.deps.saveDefinition("project", loaded, loaded)).rejects.toThrow(/another session's storage/);
				await expect(f.deps.deleteDefinition!(loaded)).rejects.toThrow(/another session's storage/);
				await expect(f.deps.assertDefinitionWritable(late)).rejects.toThrow(/another session's storage/);
				expect(await Bun.file(transcript).text()).toBe(originalTranscript);
			}
			f.deps.dispose?.();
		},
	);

	it("materializes a no-turn session's transcript on Session save so another session's Project link is refused", async () => {
		const a = await fixture();
		// Session B has no turns and a custom session directory; nothing writes its transcript beforehand.
		const b = await fixture({ root: a.root, sessionsDir: path.join(a.root, "sessions-b") });
		expect(await exists(`${b.artifacts}.jsonl`)).toBe(false);
		const saved = await b.deps.saveDefinition("session", {
			name: "dev",
			description: "dev agent",
			systemPrompt: "Session B prompt.",
		});
		expect(saved).toBe(path.join(b.sessionAgents, "dev.md"));
		expect(await exists(`${b.artifacts}.jsonl`)).toBe(true);
		const original = await Bun.file(saved).text();

		const link = path.join(a.projectAgents, "dev.md");
		await Bun.write(link, definition("dev"));
		const dev = (await a.deps.loadAgents()).find(agent => agent.name === "dev")!;
		await fs.unlink(link);
		await fs.symlink(saved, link);
		const userLink = path.join(getAgentDir(), "agents", `foreign-${Bun.randomUUIDv7()}.md`);
		cleanup.push(userLink);
		await fs.mkdir(path.dirname(userLink), { recursive: true });
		await fs.symlink(saved, userLink);
		expect((await a.deps.loadAgents()).some(agent => agent.filePath === link || agent.filePath === userLink)).toBe(
			false,
		);
		await expect(a.deps.saveDefinition("project", { ...dev, systemPrompt: "Changed." }, dev)).rejects.toThrow(
			/another session's storage/,
		);
		await expect(a.deps.deleteDefinition!(dev)).rejects.toThrow(/another session's storage/);
		await expect(a.deps.assertDefinitionWritable(link)).rejects.toThrow(/another session's storage/);
		expect(await exists(`${a.artifacts}.jsonl`)).toBe(false);
		expect(await Bun.file(saved).text()).toBe(original);
		a.deps.dispose?.();
		b.deps.dispose?.();
	});

	it("keeps Project, User and bundled discovery when the Session agents link is broken", async () => {
		const f = await fixture();
		await f.owner!.ensureOnDisk();
		await fs.mkdir(f.artifacts, { recursive: true });
		await fs.symlink(f.sessionAgents, f.sessionAgents);
		const userDir = path.join(getAgentDir(), "agents");
		const userFile = path.join(userDir, `scope-user-${Bun.randomUUIDv7()}.md`);
		cleanup.push(userFile);
		await Bun.write(userFile, definition("scope-user"));
		await Bun.write(path.join(f.projectAgents, "project-only.md"), definition("project-only"));
		const agents = await f.deps.loadAgents();
		expect(agents.some(agent => agent.scope === "session")).toBe(false);
		expect(agents.some(agent => agent.name === "project-only" && agent.scope === "project")).toBe(true);
		expect(agents.some(agent => agent.name === "scope-user" && agent.scope === "user")).toBe(true);
		expect(agents.some(agent => agent.source === "bundled")).toBe(true);
		const project = agents.find(agent => agent.name === "project-only" && agent.scope === "project")!;
		const user = agents.find(agent => agent.name === "scope-user" && agent.scope === "user")!;
		for (const agent of [project, user]) {
			await f.deps.assertDefinitionWritable(agent.filePath!); // Ctrl+G's controller boundary
			await f.deps.saveDefinition(agent.scope!, { ...agent, systemPrompt: "Edited" }, agent);
			expect(await Bun.file(agent.filePath!).text()).toContain("Edited");
			await expect(f.deps.deleteDefinition!(agent)).rejects.toThrow(/changed since/);
			const edited = (await f.deps.loadAgents()).find(row => row.filePath === agent.filePath)!;
			await f.deps.deleteDefinition!(edited);
			expect(await exists(agent.filePath!)).toBe(false);
		}
		await expect(
			f.deps.saveDefinition("session", { name: "broken", description: "private", systemPrompt: "none" }),
		).rejects.toThrow(/unavailable when this draft started/);
		f.deps.dispose?.();
	});

	it("excludes foreign agent sidecars from scoped discovery and definition-only resume", async () => {
		const a = await fixture();
		const b = await fixture({ root: a.root, sessionsDir: path.join(a.root, "sessions-b") });
		const file = a.owner!.getSessionFile()!;
		await a.owner!.ensureOnDisk();
		await b.owner!.ensureOnDisk();
		const foreign = path.join(b.artifacts, "foreign.toml");
		await Bun.write(foreign, 'name = "foreign"\ndescription = "Private"\n');
		const userFile = path.join(getAgentDir(), "agents", `sidecar-${Bun.randomUUIDv7()}.md`);
		const files = [path.join(a.sessionAgents, "sidecar.md"), path.join(a.projectAgents, "sidecar.md"), userFile];
		cleanup.push(userFile, frontmatterSidecarPath(userFile)!);
		for (const target of files) {
			await Bun.write(target, definition("sidecar"));
			await fs.symlink(foreign, frontmatterSidecarPath(target)!);
		}
		expect((await a.deps.loadAgents()).some(agent => agent.filePath && files.includes(agent.filePath))).toBe(false);
		await a.owner!.close();
		expect(await findMostRecentNonEmptySession(path.dirname(file))).toBeNull();
		a.deps.dispose?.();
		b.deps.dispose?.();
	});

	it.each(["existing", "dangling"] as const)(
		"excludes a Session Persona alias to the %s Project store from the picker and continue",
		async kind => {
			const f = await fixture();
			const owner = SessionManager.create(f.cwd, path.join(f.root, "resume-persona-sessions"));
			owners.push(owner);
			await owner.ensureOnDisk();
			const location = sessionPersonaLocation(owner);
			const projectStore = path.join(f.cwd, ".omp", "neopi-persona.json");
			const target = path.join(f.root, "dotfiles", "personas.json");
			await Bun.write(
				target,
				JSON.stringify({
					schemaVersion: 1,
					personas: { public: { mode: "replace", source: { kind: "inline", content: "Project" } } },
					sessionPersonas: {},
				}),
			);
			await fs.symlink(target, projectStore);
			await fs.mkdir(location.sessionDir!, { recursive: true });
			await fs.symlink(target, path.join(location.sessionDir!, "neopi-persona.json"));
			if (kind === "dangling") {
				await fs.unlink(target);
			}
			await owner.close();
			const dir = path.dirname(owner.getSessionFile()!);
			const picker = await listSessionsForPicker(dir, new FileSessionStorage(), new Set());
			expect({
				personas: (await personaFeature().data(location.sessionId, { ...location, scope: "session" })).items,
				picker: (await picker.complete).sessions,
				continued: await findMostRecentNonEmptySession(dir),
			}).toEqual({ personas: [], picker: [], continued: null });
			f.deps.dispose?.();
		},
	);

	it.each(["neopi-persona.json", "neopi-persona.json.bak"])(
		"refuses a Session %s link through another project's store without removing it",
		async fileName => {
			const f = await fixture();
			const owner = f.owner!;
			await owner.ensureDefinitionTranscript();
			const location = sessionPersonaLocation(owner);
			const externalStore = path.join(f.root, "elsewhere", ".omp", "neopi-persona.json");
			const dotfile = path.join(f.root, "dotfiles", "personas.json");
			const raw = JSON.stringify({
				schemaVersion: 1,
				personas: { foreign: { mode: "replace", source: { kind: "inline", content: "Project X" } } },
				sessionPersonas: {},
			});
			await Bun.write(dotfile, raw);
			await fs.mkdir(path.dirname(externalStore), { recursive: true });
			await fs.symlink(dotfile, externalStore);
			await fs.mkdir(location.sessionDir!, { recursive: true });
			if (fileName.endsWith(".bak")) await Bun.write(path.join(location.sessionDir!, "neopi-persona.json"), raw);
			const link = path.join(location.sessionDir!, fileName);
			await fs.symlink(externalStore, link);

			const scope = { ...location, scope: "session" as const };
			expect((await personaFeature().data(location.sessionId, scope)).items).toEqual([]);
			await expect(
				personaFeature().create(
					"new",
					{ mode: "replace", source: { kind: "inline", content: "Project Y" } },
					scope,
				),
			).rejects.toThrow(/must use regular files/);
			const file = owner.getSessionFile()!;
			await owner.close();
			expect(await fs.readlink(link)).toBe(externalStore);
			expect(await fs.readlink(externalStore)).toBe(dotfile);
			expect(await Bun.file(dotfile).text()).toBe(raw);
			expect(await exists(file)).toBe(true);
			const dir = path.dirname(file);
			const picker = await listSessionsForPicker(dir, new FileSessionStorage(), new Set());
			expect((await picker.complete).sessions).toEqual([]);
			expect(await findMostRecentNonEmptySession(dir)).toBeNull();
			f.deps.dispose?.();
		},
	);

	it("keeps a fresh Session persona with its transcript and refuses a Project link into its artifacts", async () => {
		const a = await fixture();
		const b = await fixture({ root: a.root, sessionsDir: path.join(a.root, "sessions-b") });
		const transcript = b.owner!.getSessionFile()!;
		const location = sessionPersonaLocation(b.owner!);
		expect(await exists(transcript)).toBe(false);
		await personaFeature().create(
			"private",
			{ mode: "replace", source: { kind: "inline", content: "Session B" } },
			{
				...location,
				scope: "session",
			},
		);
		await b.owner!.close();
		expect(await exists(transcript)).toBe(true);
		expect((await personaFeature().data(location.sessionId, { ...location, scope: "session" })).items[0]?.name).toBe(
			"private",
		);

		await fs.rmdir(a.projectAgents);
		await fs.symlink(b.artifacts, a.projectAgents);
		await expect(
			a.deps.saveDefinition("project", { name: "dev", description: "dev agent", systemPrompt: "Changed." }),
		).rejects.toThrow(/another session's storage/);
		expect(await exists(path.join(b.artifacts, "dev.md"))).toBe(false);
		a.deps.dispose?.();
		b.deps.dispose?.();
	});

	it.each(["agent", "persona", "both", "both via symlinked container"] as const)(
		"keeps a resumed draft-only transcript and its Session definitions on empty exit (%s)",
		async type => {
			let location: { root: string; sessionsDir: string } | undefined;
			if (type === "both via symlinked container") {
				const root = await fs.mkdtemp(path.join(os.homedir(), ".agents-hub-deps-"));
				cleanup.push(root);
				const container = path.join(root, "sessions-real");
				const sessionsDir = path.join(root, "sessions-link");
				await fs.mkdir(container);
				await fs.symlink(container, sessionsDir);
				location = { root, sessionsDir };
			}
			const first = await fixture(location);
			await first.owner!.saveDraft("resume me");
			const transcript = first.owner!.getSessionFile()!;
			const resumed = SessionManager.create(first.cwd, path.dirname(transcript));
			await resumed.setSessionFile(transcript);
			const b = await fixture({ root: first.root, owner: resumed });
			expect(await resumed.consumeDraft()).toBe("resume me");
			await resumed.saveDraft("");
			if (type !== "persona")
				await b.deps.saveDefinition("session", { name: "dev", description: "dev agent", systemPrompt: "Private" });
			if (type !== "agent")
				await personaFeature().create(
					"private",
					{ mode: "replace", source: { kind: "inline", content: "Private" } },
					{ ...sessionPersonaLocation(resumed), scope: "session" },
				);

			// The first manager still has the draft-only view; closing it must not erase B's definitions.
			await first.owner!.close();
			await resumed.close();
			expect(await exists(transcript)).toBe(true);
			if (type !== "persona")
				expect(await Bun.file(path.join(b.sessionAgents, "dev.md")).text()).toContain("Private");
			if (type !== "agent")
				expect(await Bun.file(path.join(b.artifacts, "neopi-persona.json")).text()).toContain("Private");
			first.deps.dispose?.();
			b.deps.dispose?.();
		},
	);

	it("refuses to publish a Session persona when draft cleanup removes its transcript before publication", async () => {
		const first = await fixture();
		await first.owner!.saveDraft("resume me");
		const transcript = first.owner!.getSessionFile()!;
		const resumed = SessionManager.create(first.cwd, path.dirname(transcript));
		await resumed.setSessionFile(transcript);
		owners.push(resumed);
		expect(await resumed.consumeDraft()).toBe("resume me");
		const location = sessionPersonaLocation(resumed);

		await expect(
			personaFeature().create(
				"private",
				{ mode: "replace", source: { kind: "inline", content: "Private" } },
				{
					...location,
					scope: "session",
					ensureSessionTranscript: async () => {
						await location.ensureSessionTranscript?.();
						await first.owner!.close();
					},
				},
			),
		).rejects.toThrow(/transcript on disk/);
		expect(await exists(transcript)).toBe(false);
		expect(await exists(location.sessionDir!)).toBe(false);
		first.deps.dispose?.();
	});

	it("refuses both Session definition writers when the artifacts directory points into another session", async () => {
		const b = await fixture();
		const c = await fixture({ root: b.root, sessionsDir: path.join(b.root, "sessions-c") });
		await fs.mkdir(c.artifacts, { recursive: true });
		await fs.symlink(c.artifacts, b.artifacts);
		const message = /artifact directory.*transcript/;
		const definition = { name: "dev", description: "dev agent", systemPrompt: "Private" };
		const results = await Promise.allSettled([
			b.deps.saveDefinition("session", definition),
			personaFeature().create(
				"private",
				{ mode: "replace", source: { kind: "inline", content: "Private" } },
				{ ...sessionPersonaLocation(b.owner!), scope: "session" },
			),
		]);
		expect(results.map(result => (result.status === "rejected" ? String(result.reason) : "saved"))).toEqual([
			expect.stringMatching(message),
			expect.stringMatching(message),
		]);
		expect(await fs.readdir(c.artifacts)).toEqual([]);
		b.deps.dispose?.();
		c.deps.dispose?.();
	});

	it("does not discover another session's agents or persona through a linked artifact root", async () => {
		const b = await fixture();
		const c = await fixture({ root: b.root, sessionsDir: path.join(b.root, "sessions-c") });
		await b.owner!.ensureOnDisk();
		const personas = personaFeature();
		const host = {
			...sessionPersonaLocation(b.owner!),
			invalidatePromptCache: () => {},
			appendEntry: () => {},
		};
		const inline = (content: string) => ({ mode: "replace" as const, source: { kind: "inline" as const, content } });
		await personas.create("review", inline("Project"), { ...host, scope: "project" });
		await personas.use("review", host);
		await c.deps.saveDefinition("session", { name: "review", description: "Private", systemPrompt: "Session C" });
		await personas.create("review", inline("Session C"), { ...sessionPersonaLocation(c.owner!), scope: "session" });
		await Bun.write(path.join(c.artifacts, "private.md"), "Session C file");
		await fs.symlink(c.artifacts, b.artifacts);
		expect({
			agents: (await b.deps.loadAgents()).filter(agent => agent.scope === "session").map(agent => agent.name),
			personas: (await personas.data(host.sessionId, { ...host, scope: "session" })).items.map(item => item.name),
			prompt: await personas.apply(["Base"], host),
		}).toEqual({ agents: [], personas: [], prompt: ["Project"] });
		await expect(personas.fileInstructions("private.md", "session", host)).rejects.toThrow(/own saved transcript/);
		expect((await c.deps.loadAgents()).find(agent => agent.name === "review")?.scope).toBe("session");
		b.deps.dispose?.();
		c.deps.dispose?.();
	});

	it.each(["agent", "persona", "resumed persona"] as const)(
		"cleans up a no-turn session after deleting its last definition and does not continue it (%s)",
		async type => {
			const f = await fixture();
			const profile = path.join(getAgentDir(), `definition-delete-${Bun.randomUUIDv7()}`);
			cleanup.push(profile);
			setAgentDir(profile);
			let owner = f.owner!;
			const file = owner.getSessionFile()!;
			const sessionDir = path.dirname(file);
			if (type === "agent") {
				await f.deps.saveDefinition("session", { name: "dev", description: "dev agent", systemPrompt: "Private" });
				const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev" && agent.scope === "session")!;
				await f.deps.deleteDefinition!(dev);
			} else {
				let location = sessionPersonaLocation(owner);
				const personas = personaFeature();
				await personas.create(
					"private",
					{ mode: "replace", source: { kind: "inline", content: "Private" } },
					{ ...location, scope: "session" },
				);
				if (type === "resumed persona") {
					await owner.close();
					owner = SessionManager.create(owner.getCwd(), sessionDir);
					owners.push(owner);
					await owner.setSessionFile(file);
					location = sessionPersonaLocation(owner);
				}
				await personas.delete(
					"private",
					{ ...location, invalidatePromptCache: () => {}, appendEntry: () => {} },
					"session",
				);
			}
			const picker = await listSessionsForPicker(sessionDir, new FileSessionStorage(), new Set());
			await owner.close();
			const continued = await SessionManager.continueRecent(owner.getCwd(), sessionDir);
			owners.push(continued);
			expect({
				picker: (await picker.complete).sessions.map(session => session.path),
				transcript: await exists(file),
				artifacts: await exists(f.artifacts),
				continued: continued.getSessionFile() === file,
			}).toEqual({ picker: [], transcript: false, artifacts: false, continued: false });
			f.deps.dispose?.();
		},
	);

	it.each([
		["malformed JSON", "{malformed"],
		[
			"invalid schema",
			JSON.stringify({ schemaVersion: 1, persona: { private: "Recoverable" }, sessionPersonas: {} }),
		],
		[
			"unsupported schema with an empty roster",
			JSON.stringify({ schemaVersion: 2, personas: {}, sessionPersonas: {} }),
		],
		["invalid fields with an empty roster", JSON.stringify({ schemaVersion: 1, personas: {}, sessionPersonas: [] })],
	])("keeps a definition-only transcript with %s rather than treating it as empty", async (_kind, content) => {
		const f = await fixture();
		const owner = f.owner!;
		const file = owner.getSessionFile()!;
		await personaFeature().create(
			"private",
			{ mode: "replace", source: { kind: "inline", content: "Private" } },
			{ ...sessionPersonaLocation(owner), scope: "session" },
		);
		const state = path.join(f.artifacts, "neopi-persona.json");
		await Bun.write(state, content);
		await owner.close();
		expect(await exists(file)).toBe(true);
		expect(await Bun.file(state).text()).toBe(content);
		f.deps.dispose?.();
	});

	it.each(["agent", "persona"] as const)("keeps user files after deleting the last Session %s", async kind => {
		const f = await fixture();
		const owner = f.owner!;
		const file = owner.getSessionFile()!;
		const userFile = kind === "agent" ? path.join(f.sessionAgents, "notes.txt") : path.join(f.artifacts, "prompt.md");
		await Bun.write(userFile, "My work");
		if (kind === "agent") {
			await f.deps.saveDefinition("session", { name: "review", description: "Private", systemPrompt: "Review" });
			const review = (await f.deps.loadAgents()).find(
				agent => agent.scope === "session" && agent.name === "review",
			)!;
			await f.deps.deleteDefinition!(review);
		} else {
			const personas = personaFeature();
			const location = sessionPersonaLocation(owner);
			await personas.create(
				"review",
				{ mode: "replace", source: { kind: "file", path: "prompt.md" } },
				{
					...location,
					scope: "session",
				},
			);
			await personas.delete(
				"review",
				{ ...location, invalidatePromptCache: () => {}, appendEntry: () => {} },
				"session",
			);
		}
		await owner.close();
		expect(await exists(file)).toBe(true);
		expect(await Bun.file(userFile).text()).toBe("My work");
		f.deps.dispose?.();
	});

	it.each(["agent", "persona"] as const)(
		"offers a definition-only session to /resume and --continue (%s)",
		async type => {
			const f = await fixture();
			const profile = path.join(getAgentDir(), `definition-resume-${Bun.randomUUIDv7()}`);
			cleanup.push(profile);
			setAgentDir(profile);
			const sessionDir = path.join(f.root, "resume-sessions");
			const fresh = SessionManager.inMemory(f.cwd);
			owners.push(fresh);
			// No terminal breadcrumb: --continue must choose from the same real files seen by /resume.
			const saved = await fresh.persistCopy({ sessionDir, suppressBreadcrumb: true });
			const b = await fixture({ root: f.root, owner: saved });
			const file = saved.getSessionFile()!;
			if (type === "agent")
				await b.deps.saveDefinition("session", { name: "dev", description: "dev agent", systemPrompt: "Private" });
			else
				await personaFeature().create(
					"private",
					{ mode: "replace", source: { kind: "inline", content: "Private" } },
					{ ...sessionPersonaLocation(saved), scope: "session" },
				);
			await saved.close();
			const empty = await fresh.persistCopy({ sessionDir, suppressBreadcrumb: true });
			owners.push(empty);
			await empty.close();
			await fs.utimes(file, 1, 1);
			await fs.utimes(empty.getSessionFile()!, 2, 2);
			const picked = await listSessionsForPicker(sessionDir, new FileSessionStorage(), new Set());
			const resumed = await SessionManager.continueRecent(f.cwd, sessionDir);
			owners.push(resumed);
			expect({
				picker: (await picked.complete).sessions.map(session => session.path),
				continued: resumed.getSessionFile(),
			}).toEqual({ picker: [file], continued: file });
			f.deps.dispose?.();
			b.deps.dispose?.();
		},
	);

	it("keeps the active session's own agents writable beneath the sessions root", async () => {
		const f = await fixture({ sessionStorage: true });
		await f.owner!.ensureOnDisk();
		await Bun.write(path.join(f.sessionAgents, "dev.md"), definition("dev"));
		const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		expect(dev.scope).toBe("session");
		await f.deps.assertDefinitionWritable(dev.filePath!);
		expect(await f.deps.saveDefinition("session", { ...dev, systemPrompt: "Edited." }, dev)).toBe(dev.filePath!);
		expect(await Bun.file(dev.filePath!).text()).toContain("Edited.");
		const fresh = { name: "fresh", description: "Fresh agent", systemPrompt: "x" };
		expect(await f.deps.saveDefinition("session", fresh)).toBe(path.join(f.sessionAgents, "fresh.md"));
		f.deps.dispose?.();
	});

	it("refuses the active session's agents directory when it links into another session", async () => {
		const f = await fixture({ sessionStorage: true });
		await f.owner!.ensureOnDisk();
		const otherAgents = path.join(getSessionsDir(), "-elsewhere-", `${path.basename(f.root)}-b`, "agents");
		cleanup.push(path.dirname(otherAgents));
		const theirs = path.join(otherAgents, "dev.md");
		await Bun.write(theirs, definition("dev"));
		await fs.mkdir(f.artifacts, { recursive: true });
		await fs.symlink(otherAgents, f.sessionAgents);
		expect((await f.deps.loadAgents()).filter(agent => agent.scope === "session")).toEqual([]);
		await expect(
			f.deps.saveDefinition("session", { name: "dev", description: "dev agent", systemPrompt: "Changed." }),
		).rejects.toThrow(/another session's storage/);
		await expect(f.deps.assertDefinitionWritable(path.join(f.sessionAgents, "dev.md"))).rejects.toThrow(
			/another session's storage/,
		);
		expect(await Bun.file(theirs).text()).toBe(definition("dev"));
		f.deps.dispose?.();
	});

	it.each(["agent", "persona"] as const)(
		"rejects a Session %s file linked to a custom foreign session",
		async kind => {
			const a = await fixture();
			const b = await fixture({ root: a.root, sessionsDir: path.join(a.root, "sessions-b") });
			await a.owner!.ensureOnDisk();
			const personas = personaFeature();
			const loc = sessionPersonaLocation(a.owner!);
			const inline = (content: string) => ({
				mode: "replace" as const,
				source: { kind: "inline" as const, content },
			});
			const review = { name: "review", description: "Private", systemPrompt: "B only" };
			if (kind === "agent") {
				const target = await b.deps.saveDefinition("session", review);
				await fs.mkdir(a.sessionAgents, { recursive: true });
				const link = path.join(a.sessionAgents, "review.md");
				await fs.symlink(target, link);
				expect((await a.deps.loadAgents()).filter(agent => agent.scope === "session")).toEqual([]);
				await expect(a.deps.assertDefinitionWritable(link)).rejects.toThrow(/another session's storage/);
				expect(await Bun.file(target).text()).toContain("B only");
			} else {
				await personas.create("review", inline("B only"), {
					...sessionPersonaLocation(b.owner!),
					scope: "session",
				});
				const target = path.join(b.artifacts, "neopi-persona.json");
				const link = path.join(a.artifacts, "neopi-persona.json");
				await fs.mkdir(a.artifacts, { recursive: true });
				await fs.symlink(target, link);
				expect((await personas.data(loc.sessionId, { ...loc, scope: "session" })).items).toEqual([]);
				await expect(personas.create("edit", inline("A only"), { ...loc, scope: "session" })).rejects.toThrow(
					/must use regular files/,
				);
				expect(await Bun.file(target).text()).toContain("B only");
				expect(await fs.readlink(link)).toBe(target);
			}
			a.deps.dispose?.();
			b.deps.dispose?.();
		},
	);

	it("allows external Session agent dotfiles but refuses external Session Persona stores", async () => {
		const f = await fixture();
		const owner = f.owner!;
		await owner.ensureOnDisk();
		const dotfiles = path.join(f.root, "dotfiles");
		const agentFile = path.join(dotfiles, "review.md");
		const personaFile = path.join(dotfiles, "personas.json");
		await Bun.write(agentFile, definition("review", "Dotfile prompt"));
		await Bun.write(personaFile, JSON.stringify({ schemaVersion: 1, personas: {}, sessionPersonas: {} }));
		await fs.mkdir(f.sessionAgents, { recursive: true });
		const agentLink = path.join(f.sessionAgents, "review.md");
		const personaLink = path.join(f.artifacts, "neopi-persona.json");
		await fs.symlink(agentFile, agentLink);
		await fs.symlink(personaFile, personaLink);

		const review = (await f.deps.loadAgents()).find(agent => agent.name === "review" && agent.scope === "session")!;
		expect(review.systemPrompt).toBe("Dotfile prompt");
		await f.deps.saveDefinition("session", { ...review, systemPrompt: "Edited" }, review);
		expect(await Bun.file(agentFile).text()).toContain("Edited");
		const personas = personaFeature();
		const loc = sessionPersonaLocation(owner);
		expect((await personas.data(loc.sessionId, { ...loc, scope: "session" })).items).toEqual([]);
		await expect(
			personas.create(
				"review",
				{ mode: "replace", source: { kind: "inline", content: "Dotfile persona" } },
				{ ...loc, scope: "session" },
			),
		).rejects.toThrow(/must use regular files/);
		expect(await fs.readlink(personaLink)).toBe(personaFile);
		expect(JSON.parse(await Bun.file(personaFile).text()).personas).toEqual({});
		f.deps.dispose?.();
	});

	it("refuses Delete when the project directory resolves into another session, even for dotfiles links", async () => {
		const f = await fixture({ sessionStorage: true });
		const otherAgents = path.join(getSessionsDir(), "-elsewhere-", `${path.basename(f.root)}-b`, "agents");
		cleanup.push(path.dirname(otherAgents));
		const dotfile = path.join(f.root, "dotfiles", "dot.md");
		await Bun.write(dotfile, definition("dot"));
		await fs.mkdir(otherAgents, { recursive: true });
		await fs.symlink(dotfile, path.join(otherAgents, "dot.md"));
		await fs.rm(f.projectAgents, { recursive: true });
		await fs.symlink(otherAgents, f.projectAgents);
		expect((await f.deps.loadAgents()).some(agent => agent.name === "dot")).toBe(false);
		await expect(f.deps.assertDefinitionWritable(path.join(f.projectAgents, "dot.md"))).rejects.toThrow(
			/another session's storage/,
		);
		expect(await exists(path.join(otherAgents, "dot.md"))).toBe(true);
		f.deps.dispose?.();
	});

	it("refuses Save, Delete and an external open once a symlinked project directory is repointed", async () => {
		const f = await fixture();
		const first = path.join(f.root, "agents-a");
		const second = path.join(f.root, "agents-b");
		await Bun.write(path.join(first, "dev.md"), definition("dev"));
		await Bun.write(path.join(second, "dev.md"), definition("dev"));
		await fs.rm(f.projectAgents, { recursive: true });
		await fs.symlink(first, f.projectAgents);
		const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		expect(dev.scope).toBe("project");
		const pinned = f.deps.definitionDestinations();
		// Unmoved, the linked directory saves in place.
		expect(await f.deps.saveDefinition("project", { ...dev, systemPrompt: "Edited." }, dev)).toBe(dev.filePath!);
		expect(await Bun.file(path.join(first, "dev.md")).text()).toContain("Edited.");
		await fs.rm(f.projectAgents);
		await fs.symlink(second, f.projectAgents);
		await expect(f.deps.saveDefinition("project", { ...dev, systemPrompt: "Again." }, dev)).rejects.toThrow(
			/changed since dev was loaded/,
		);
		await expect(f.deps.deleteDefinition!(dev)).rejects.toThrow(/directory changed/);
		await expect(f.deps.assertDefinitionWritable(dev.filePath!)).rejects.toThrow(/directory changed/);
		await f.deps.loadAgents();
		await expect(f.deps.deleteDefinition!(dev, pinned)).rejects.toThrow(/directory changed/);
		await expect(f.deps.assertDefinitionWritable(dev.filePath!, pinned)).rejects.toThrow(/directory changed/);
		expect(await Bun.file(path.join(second, "dev.md")).text()).toBe(definition("dev"));
		expect(await Bun.file(path.join(first, "dev.md")).text()).toContain("Edited.");
		f.deps.dispose?.();
	});

	it.each(["project", "user"] as const)("refuses a draft whose %s root only resolves after it starts", async scope => {
		// Outside HOME so a looping project path cannot fall back to the owner's real .omp/agents.
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-pin-project-"));
		cleanup.push(root);
		const f = await fixture({ root });
		const profile = path.join(getAgentDir(), `agent-pin-${Bun.randomUUIDv7()}`);
		cleanup.push(profile);
		setAgentDir(profile);
		const dir = scope === "project" ? f.projectAgents : path.join(profile, "agents");
		if (scope === "project") await fs.rmdir(dir);
		else await fs.mkdir(profile);
		await fs.symlink(dir, dir);
		await f.deps.loadAgents();
		const pinned = f.deps.definitionDestinations();
		await fs.unlink(dir);
		const replacement = path.join(f.root, "new-agents");
		await Bun.write(path.join(replacement, "review.md"), definition("review"));
		await fs.symlink(replacement, dir);
		const agent = (await f.deps.loadAgents()).find(agent => agent.name === "review" && agent.scope === scope)!;
		const error = /unavailable when this draft started/;
		await expect(
			f.deps.saveDefinition(scope, { ...agent, systemPrompt: "Wrong target" }, agent, pinned),
		).rejects.toThrow(error);
		await expect(f.deps.deleteDefinition!(agent, pinned)).rejects.toThrow(error);
		await expect(f.deps.assertDefinitionWritable(agent.filePath!, pinned)).rejects.toThrow(error);
		expect(await Bun.file(path.join(replacement, "review.md")).text()).toBe(definition("review"));
		f.deps.dispose?.();
	});

	it("keeps extension definitions read-only and refuses an exterior file an extension also links", async () => {
		const f = await fixture({ extension: true });
		const plugin = path.join(f.extensionAgents, "plug.md");
		await Bun.write(plugin, definition("plug"));
		const exterior = path.join(f.root, "shared.md");
		await Bun.write(exterior, definition("shared"));
		await fs.symlink(exterior, path.join(f.extensionAgents, "shared.md"));
		const scopedLink = path.join(f.projectAgents, "shared.md");
		await fs.symlink(exterior, scopedLink);
		const agents = await f.deps.loadAgents();
		const plug = agents.find(agent => agent.name === "plug")!;
		expect(plug.plugin).toBe(true);
		await expect(f.deps.assertDefinitionWritable(plugin)).rejects.toThrow(/read-only/);
		await expect(f.deps.deleteDefinition!(plug)).rejects.toThrow(/read-only/);
		// Saving a borrowed definition writes an override in the scope; the extension file stays untouched.
		expect(await f.deps.saveDefinition("project", { ...plug, systemPrompt: "Override." }, plug)).toBe(
			path.join(f.projectAgents, "plug.md"),
		);
		expect(await Bun.file(plugin).text()).toBe(definition("plug"));

		const shared = agents.find(agent => agent.filePath === scopedLink)!;
		expect(shared.scope).toBe("project");
		await expect(f.deps.assertDefinitionWritable(scopedLink)).rejects.toThrow(/same file/);
		await expect(f.deps.saveDefinition("project", { ...shared, systemPrompt: "Changed." }, shared)).rejects.toThrow(
			/same file/,
		);
		await expect(f.deps.deleteDefinition!(shared)).rejects.toThrow(/same file/);
		expect(await Bun.file(exterior).text()).toBe(definition("shared"));
		expect(await exists(scopedLink)).toBe(true);
		f.deps.dispose?.();
	});

	it("refuses a new definition once its pinned project directory moved", async () => {
		const f = await fixture({ cwd: "nested" });
		await f.deps.loadAgents();
		const pinned = f.deps.definitionDestinations();
		expect(pinned.project).toBe(await fs.realpath(f.projectAgents));
		const nearer = path.join(f.cwd, ".omp", "agents");
		await fs.mkdir(nearer, { recursive: true });
		const fresh = { name: "fresh", description: "Fresh agent", systemPrompt: "x" };
		await expect(f.deps.saveDefinition("project", fresh, undefined, pinned)).rejects.toThrow(
			/changed since this draft started/,
		);
		// Without an explicit pin the last roster load's directories still hold.
		await expect(f.deps.saveDefinition("project", fresh)).rejects.toThrow(/changed since this draft started/);
		expect(await exists(path.join(nearer, "fresh.md"))).toBe(false);
		expect(await exists(path.join(f.projectAgents, "fresh.md"))).toBe(false);
		f.deps.dispose?.();
	});

	it("checks a copy's name against the destination scope only, by declared name", async () => {
		const f = await fixture();
		await Bun.write(path.join(f.projectAgents, "reviewer.md"), definition("reviewer"));
		await Bun.write(path.join(f.projectAgents, "auditor.md"), definition("auditor"));
		// A file name that differs from its declared name still owns that name in the session scope.
		await Bun.write(path.join(f.sessionAgents, "alias.md"), definition("auditor"));
		const agents = await f.deps.loadAgents();
		const reviewer = agents.find(agent => agent.name === "reviewer")!;
		expect(await f.deps.saveDefinition("session", { ...reviewer })).toBe(path.join(f.sessionAgents, "reviewer.md"));
		const auditor = agents.find(agent => agent.name === "auditor" && agent.scope === "project")!;
		await expect(f.deps.saveDefinition("session", { ...auditor })).rejects.toThrow(
			/session agent named auditor already exists/,
		);
		expect(await exists(path.join(f.sessionAgents, "auditor.md"))).toBe(false);
		f.deps.dispose?.();
	});

	it("refuses an in-place save after a nearer project directory appears, and keeps refusing", async () => {
		const f = await fixture({ cwd: "nested" });
		await Bun.write(path.join(f.projectAgents, "dev.md"), definition("dev"));
		const dev = (await f.deps.loadAgents()).find(agent => agent.name === "dev")!;
		expect(dev.scope).toBe("project");
		const nearer = path.join(f.cwd, ".omp", "agents");
		await fs.mkdir(nearer, { recursive: true });
		// The second attempt runs after the first refreshed the scope directories; it must not create a file either.
		for (let attempt = 0; attempt < 2; attempt++)
			await expect(f.deps.saveDefinition("project", { ...dev, systemPrompt: "Edited." }, dev)).rejects.toThrow(
				/changed since dev was loaded/,
			);
		expect(await Bun.file(path.join(nearer, "dev.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(f.projectAgents, "dev.md")).text()).toBe(definition("dev"));
		f.deps.dispose?.();
	});

	it("offers the foreground session's persona over a same-named project persona", async () => {
		const f = await fixture({ personaLocation: true });
		const personas = personaFeature();
		const inline = (content: string) => ({ mode: "append" as const, source: { kind: "inline" as const, content } });
		await personas.create("p", inline("PROJECT"), { cwd: f.cwd, scope: "project" });
		await personas.create("p", inline("SESSION"), { ...sessionPersonaLocation(f.owner!), scope: "session" });
		const sources = (await f.deps.editor.listGenerationSources!()).filter(
			source => source.kind === "persona" && source.name === "p",
		);
		expect(sources.map(source => [source.description, source.content])).toEqual([
			["session persona · append", "SESSION"],
		]);
		f.deps.dispose?.();
	});
});
