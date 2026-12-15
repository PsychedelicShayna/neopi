import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	createPersonaFeature,
	type PersonaDefinition,
	type PersonaHost,
	PersonaStore,
	personaFeature,
	sessionPersonaLocation,
} from "@oh-my-pi/pi-coding-agent/neopi/persona";
import {
	loadPersonaConfigDoc,
	runPersonaCommand,
	savePersonaConfigDoc,
} from "@oh-my-pi/pi-coding-agent/neopi/persona-config";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TUI } from "@oh-my-pi/pi-tui";
import { PersonaConfigOverlayComponent } from "@oh-my-pi/pi-tui/overlays/persona-config";
import { getThemeByName, setThemeInstance } from "@oh-my-pi/pi-tui/theme";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

const BASE = ["BASE-PROMPT with {{slot}}"];
const inline = (content: string, mode: PersonaDefinition["mode"] = "replace", literal?: string): PersonaDefinition => ({
	mode,
	source: { kind: "inline", content },
	...(literal ? { literal } : {}),
});

describe("NeoPi personas", () => {
	let dir: string;
	let previousAgentDir: string;
	const status = new Map<string, string | undefined>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	let invalidations = 0;
	const host = (sessionId: string): PersonaHost => ({
		sessionId,
		ui: { setStatus: (key, text) => status.set(key, text), setWidget: () => {} },
		invalidatePromptCache: () => {
			invalidations++;
		},
		appendEntry: (customType, data) => entries.push({ customType, data }),
	});

	beforeEach(async () => {
		previousAgentDir = getAgentDir();
		dir = path.join(previousAgentDir, `persona-test-${Bun.randomUUIDv7()}`);
		await fs.mkdir(dir, { recursive: true });
		setAgentDir(dir);
		status.clear();
		entries.length = 0;
		invalidations = 0;
	});

	afterEach(async () => {
		setAgentDir(previousAgentDir);
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("shapes the system prompt per mode for the selected session only", async () => {
		const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
		await personas.create("r", inline("R"));
		await personas.create("p", inline("P", "prepend"));
		await personas.create("a", inline("A", "append"));
		await personas.create("s", inline("S", "literal-substitute", "{{slot}}"));

		expect(await personas.apply(BASE, host("s1"))).toBeUndefined();
		await personas.use("r", host("s1"));
		expect(await personas.apply(BASE, host("s1"))).toEqual(["R"]);
		expect(await personas.apply(BASE, host("other"))).toBeUndefined();
		await personas.use("p", host("s1"));
		expect(await personas.apply(BASE, host("s1"))).toEqual(["P", ...BASE]);
		await personas.use("a", host("s1"));
		expect(await personas.apply(BASE, host("s1"))).toEqual([...BASE, "A"]);
		await personas.use("s", host("s1"));
		expect(await personas.apply(BASE, host("s1"))).toEqual(["BASE-PROMPT with S"]);
		expect(status.get("neopi-persona")).toBe("persona: s");
	});

	it("keeps the base prompt and reports a warning when a persona cannot apply", async () => {
		const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
		await personas.create("s", inline("S", "literal-substitute", "{{missing}}"));
		await personas.use("s", host("s1"));
		expect(await personas.apply(BASE, host("s1"))).toBeUndefined();
		expect(await personas.status("s1")).toContain("literal not found");
		expect(status.get("neopi-persona")).toBe("persona: s (warning)");
		expect(entries.filter(e => e.customType === "neopi_persona_warning")).toHaveLength(1);
	});

	it("refuses file sources that escape the agent directory", async () => {
		const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
		await expect(
			personas.create("escape", { mode: "replace", source: { kind: "file", path: "../../etc/hostname" } }),
		).rejects.toThrow();
	});

	it("saveAll defers other sessions' User renames until each judges its own scopes", async () => {
		const statePath = path.join(dir, "neopi-persona.json");
		const personas = createPersonaFeature(new PersonaStore(statePath), () => dir);
		await personas.create("old", inline("OLD"));
		await personas.create("gone", inline("GONE"));
		await personas.use("old", host("s1"));
		await personas.use("gone", host("s2"));
		const s1 = { ...host("s1"), cwd: path.join(dir, "repo") };
		await personas.create("old", inline("PROJECT"), { ...s1, scope: "project" });
		invalidations = 0;

		await personas.saveAll({ new: inline("OLD") }, new Map([["old", "new"]]), "new", host("s3"));

		const state = await new PersonaStore(statePath).read();
		expect(state.sessionPersonas).toEqual({ s1: "old", s2: "gone", s3: "new" });
		// s3 went from no persona to one, so its cached prompt is stale.
		expect(invalidations).toBe(1);
		expect(await personas.apply(BASE, s1)).toEqual(["PROJECT"]);
		// s2 never had a shadowing definition, so the User deletion clears it once it applies.
		expect(await personas.apply(BASE, host("s2"))).toBeUndefined();
		expect((await new PersonaStore(statePath).read()).sessionPersonas).toEqual({ s1: "old", s3: "new" });
	});

	it("reads the pre-rename omomp-persona.json state", async () => {
		await Bun.write(
			path.join(dir, "omomp-persona.json"),
			JSON.stringify({
				schemaVersion: 1,
				personas: { legacy: inline("LEGACY") },
				sessionPersonas: { s1: "legacy" },
			}),
		);
		const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
		expect(await personas.apply(BASE, host("s1"))).toEqual(["LEGACY"]);
	});

	describe("scoped definitions", () => {
		const scoped = (sessionId: string, extra: { cwd: string; sessionDir?: string }): PersonaHost => ({
			...host(sessionId),
			...extra,
		});
		const savedScope = async (sessionId: string, cwd: string): Promise<PersonaHost & { sessionDir: string }> => {
			const sessionDir = path.join(dir, "sessions", sessionId);
			await Bun.write(`${sessionDir}.jsonl`, `${JSON.stringify({ type: "session", id: sessionId })}\n`);
			return { ...host(sessionId), cwd, sessionDir };
		};

		it("stores each scope in its own file and resolves session > project > global", async () => {
			const statePath = path.join(dir, "neopi-persona.json");
			const cwd = path.join(dir, "repo");
			const h = await savedScope("s1", cwd);
			const personas = createPersonaFeature(new PersonaStore(statePath), () => dir);
			await personas.create("p", inline("USER"), h);
			await personas.create("p", inline("PROJECT"), { ...h, scope: "project" });
			await personas.use("p", h);
			expect(await personas.apply(BASE, h)).toEqual(["PROJECT"]);
			await personas.create("p", inline("SESSION"), { ...h, scope: "session" });
			expect(await personas.apply(BASE, h)).toEqual(["SESSION"]);

			expect((await new PersonaStore(path.join(cwd, ".omp", "neopi-persona.json")).read()).personas).toEqual({
				p: inline("PROJECT"),
			});
			expect((await new PersonaStore(path.join(h.sessionDir, "neopi-persona.json")).read()).personas).toEqual({
				p: inline("SESSION"),
			});
			const user = await new PersonaStore(statePath).read();
			expect(user.personas).toEqual({ p: inline("USER") });
			expect(user.sessionPersonas).toEqual({ s1: "p" });

			const projectOnly = await personas.data("s1", { ...h, scope: "project" });
			expect(projectOnly.items.map(i => [i.name, i.scope, i.active])).toEqual([["p", "project", false]]);
			expect(projectOnly.activeScope).toBe("session");

			await personas.delete("p", h, "session");
			expect(await personas.apply(BASE, h)).toEqual(["PROJECT"]);
		});

		it.each([
			["session", "project"],
			["project", "session"],
			["global", "session"],
		] as const)("refuses the %s persona alias but preserves the owning %s store", async (scope, owner) => {
			const cwd = path.join(dir, "repo");
			const h = await savedScope("owner", cwd);
			const user = path.join(dir, "neopi-persona.json");
			const project = path.join(cwd, ".omp", "neopi-persona.json");
			const foreign = await savedScope("foreign", path.join(dir, "elsewhere"));
			const target = owner === "session" ? path.join(foreign.sessionDir, "neopi-persona.json") : project;
			await new PersonaStore(target).write({
				schemaVersion: 1,
				personas: { private: inline("Private") },
				sessionPersonas: {},
			});
			if (scope === "project" && owner === "session") {
				await fs.mkdir(cwd);
				await fs.symlink(foreign.sessionDir, path.dirname(project));
			} else {
				const link =
					scope === "global"
						? user
						: scope === "project"
							? project
							: path.join(h.sessionDir, "neopi-persona.json");
				await fs.mkdir(path.dirname(link), { recursive: true });
				await fs.symlink(target, link);
			}
			const personas = createPersonaFeature(new PersonaStore(user), () => dir);
			expect((await personas.data(h.sessionId, { ...h, scope })).items).toEqual([]);
			await expect(personas.create("edit", inline("New"), { ...h, scope })).rejects.toThrow(
				/another session|User or Project persona store/,
			);
			expect((await new PersonaStore(target).peek()).personas).toEqual({ private: inline("Private") });
			const ownerLocation = owner === "session" ? foreign : h;
			expect(
				(await personas.data(ownerLocation.sessionId, { ...ownerLocation, scope: owner })).items.map(
					item => item.name,
				),
			).toEqual(["private"]);
			await personas.edit("private", inline("Owner edit"), { ...ownerLocation, scope: owner });
			expect((await new PersonaStore(target).peek()).personas).toEqual({ private: inline("Owner edit") });
		});

		it("refuses a Project editor draft when its store is repointed to User before save", async () => {
			const cwd = path.join(dir, "repo");
			const h = scoped("editor", { cwd });
			const project = path.join(cwd, ".omp", "neopi-persona.json");
			const user = path.join(dir, "neopi-persona.json");
			const original = path.join(dir, "dotfiles", "project.json");
			await personaFeature().create("user", inline("User"), h);
			await new PersonaStore(original).write({
				schemaVersion: 1,
				personas: { review: inline("Project") },
				sessionPersonas: {},
			});
			await fs.mkdir(path.dirname(project), { recursive: true });
			await fs.symlink(original, project);
			const doc = await loadPersonaConfigDoc("persona", h.sessionId, undefined, { ...h, scope: "project" });
			expect(doc.entries.map(entry => entry.name)).toEqual(["review"]);
			doc.entries[0]!.content = "Unsaved";
			const before = await Promise.all([Bun.file(user).text(), Bun.file(original).text()]);
			await fs.unlink(project);
			await fs.symlink(user, project);
			await expect(savePersonaConfigDoc("persona", doc, h, undefined, undefined, "project")).rejects.toThrow(
				/The Persona store changed/,
			);
			expect(await Promise.all([Bun.file(user).text(), Bun.file(original).text()])).toEqual(before);
		});

		it.each(["User", "Project", "both"])(
			"adopts the %s legacy definitions of a shared store on write",
			async origin => {
				const cwd = path.join(dir, "repo");
				const h = scoped("editor", { cwd });
				const projectRoot = path.join(cwd, ".omp");
				const destination = path.join(dir, "shared", "personas.json");
				await fs.mkdir(path.dirname(destination), { recursive: true });
				for (const base of [dir, projectRoot]) {
					await fs.mkdir(base, { recursive: true });
					await fs.symlink(destination, path.join(base, "neopi-persona.json"));
				}
				const roots = origin === "both" ? [dir, projectRoot] : [origin === "User" ? dir : projectRoot];
				for (const root of roots) {
					await new PersonaStore(path.join(root, "omomp-persona.json")).write({
						schemaVersion: 1,
						personas: { [root === dir ? "user" : "project"]: inline("Legacy content") },
						sessionPersonas: {},
					});
				}
				const doc = await loadPersonaConfigDoc("persona", h.sessionId, undefined, { ...h, scope: "project" });
				const names = roots.map(root => (root === dir ? "user" : "project")).sort();
				expect(doc.entries.map(entry => entry.name)).toEqual(names);
				expect(await Bun.file(destination).exists()).toBe(false);
				for (const root of roots) expect(await Bun.file(path.join(root, "omomp-persona.json")).exists()).toBe(true);
				await savePersonaConfigDoc("persona", doc, h, undefined, undefined, "project");
				expect(Object.keys((await new PersonaStore(destination).peek()).personas).sort()).toEqual(names);
				for (const root of roots)
					expect(await Bun.file(path.join(root, "omomp-persona.json")).exists()).toBe(false);
			},
		);

		it("preserves conflicting shared legacy stores byte for byte and reports their archive on /persona off", async () => {
			const cwd = path.join(dir, "repo");
			const h = scoped("editor", { cwd });
			const project = path.join(cwd, ".omp");
			const primary = path.join(dir, "neopi-persona.json");
			const userLegacy = path.join(dir, "omomp-persona.json");
			const projectLegacy = path.join(project, "omomp-persona.json");
			const userRaw = `${JSON.stringify({ schemaVersion: 1, personas: { review: inline("User review") }, sessionPersonas: { editor: "review" } }, null, 4)}\n`;
			const projectRaw = `${JSON.stringify({ schemaVersion: 1, personas: { review: inline("Project review") }, sessionPersonas: {} })}\n\n`;
			await Bun.write(userLegacy, userRaw);
			await Bun.write(projectLegacy, projectRaw);
			await fs.symlink(primary, path.join(project, "neopi-persona.json"));
			await Bun.write(`${projectLegacy}.migrated`, "previous archive, leave untouched");
			const archivedProject = `${projectLegacy}.migrated.1`;

			const notice = await runPersonaCommand({ verb: "off", args: [] }, h);
			expect(notice).toContain("Persona off.");
			expect(notice).toContain("'review'");
			expect(notice).toContain(archivedProject);
			expect(await Bun.file(`${userLegacy}.migrated`).text()).toBe(userRaw);
			expect(await Bun.file(archivedProject).text()).toBe(projectRaw);
			expect(await Bun.file(`${projectLegacy}.migrated`).text()).toBe("previous archive, leave untouched");
			expect(await Bun.file(userLegacy).exists()).toBe(false);
			expect(await Bun.file(projectLegacy).exists()).toBe(false);
			expect(await new PersonaStore(primary).peek()).toEqual({
				schemaVersion: 1,
				personas: { review: inline("User review") },
				sessionPersonas: {},
			});
		});

		it("keeps a recoverable archive when one legacy store links to the other", async () => {
			const cwd = path.join(dir, "repo");
			const h = scoped("editor", { cwd });
			const project = path.join(cwd, ".omp");
			const primary = path.join(dir, "neopi-persona.json");
			const userLegacy = path.join(dir, "omomp-persona.json");
			const projectLegacy = path.join(project, "omomp-persona.json");
			const raw = `${JSON.stringify({ schemaVersion: 1, personas: { review: inline("Shared review") }, sessionPersonas: {} })}\n`;
			await Bun.write(userLegacy, raw);
			await fs.mkdir(project, { recursive: true });
			await fs.symlink(userLegacy, projectLegacy);
			await fs.symlink(primary, path.join(project, "neopi-persona.json"));

			expect(await runPersonaCommand({ verb: "off", args: [] }, h)).toBe("Persona off.");
			expect(await Bun.file(`${userLegacy}.migrated`).text()).toBe(raw);
			expect(await Bun.file(`${projectLegacy}.migrated`).text()).toBe(raw);
			expect(await new PersonaStore(primary).peek()).toMatchObject({
				personas: { review: inline("Shared review") },
			});
		});

		it.each(["global", "project"] as const)(
			"pins a shared %s legacy file source to the original file",
			async legacyScope => {
				await using workspace = await fs.mkdtempDisposable(path.join(os.tmpdir(), "persona-legacy-project-"));
				const cwd = workspace.path;
				const h = scoped("editor", { cwd });
				const project = path.join(cwd, ".omp");
				const user = path.join(dir, "neopi-persona.json");
				const primary = path.join(legacyScope === "global" ? project : dir, "neopi-persona.json");
				const legacyRoot = legacyScope === "global" ? dir : project;
				const original = path.join(legacyRoot, "review.md");
				await Bun.write(path.join(dir, "review.md"), "Profile instructions");
				await Bun.write(path.join(project, "review.md"), "Project instructions");
				const expectedText = await Bun.file(original).text();
				await fs.symlink(primary, path.join(legacyScope === "global" ? dir : project, "neopi-persona.json"));
				await new PersonaStore(path.join(legacyRoot, "omomp-persona.json")).write({
					schemaVersion: 1,
					personas: { review: { mode: "replace", source: { kind: "file", path: "review.md" } } },
					sessionPersonas: {},
				});

				expect(await personaFeature().instructions("review", h)).toBe(expectedText);
				const doc = await loadPersonaConfigDoc("persona", h.sessionId, undefined, { ...h, scope: "project" });
				expect(doc.entries[0]?.path).toBe(original);
				await savePersonaConfigDoc("persona", doc, h, undefined, undefined, "project");
				expect((await new PersonaStore(user).peek()).personas.review?.source).toMatchObject({
					kind: "file",
					path: original,
				});
				await runPersonaCommand({ verb: "set", args: ["review"] }, h);
				expect(await personaFeature().apply(BASE, h)).toEqual([expectedText]);
				const elsewhere = { ...h, cwd: path.join(dir, "different-project") };
				expect(await personaFeature().apply(BASE, elsewhere)).toEqual([expectedText]);
				if (legacyScope === "project") {
					const unrelated = path.join(project, "unrelated.md");
					await Bun.write(unrelated, "Not imported");
					await expect(personaFeature().fileInstructions(unrelated, "global", elsewhere)).rejects.toThrow(
						/escapes profile agent root/,
					);
				}
			},
		);

		it.each(["set", "clone", "delete"] as const)(
			"includes archive conflicts in the non-TUI /persona %s result",
			async verb => {
				const cwd = path.join(dir, "repo");
				const h = { ...scoped("editor", { cwd }), ui: undefined };
				const project = path.join(cwd, ".omp");
				const primary = path.join(dir, "neopi-persona.json");
				for (const root of [dir, project]) {
					await new PersonaStore(path.join(root, "omomp-persona.json")).write({
						schemaVersion: 1,
						personas: {
							review: inline(`Review from ${root}`),
							audit: inline(`Audit from ${root}`),
							work: inline("Work"),
						},
						sessionPersonas: {},
					});
				}
				await fs.symlink(primary, path.join(project, "neopi-persona.json"));
				const result = await runPersonaCommand({ verb, args: verb === "clone" ? ["work", "copy"] : ["work"] }, h);
				expect(result).toContain(
					{ set: "active for this session", clone: "Cloned persona", delete: "Deleted persona" }[verb],
				);
				expect(result).toContain("'audit'");
				expect(result).toContain("'review'");
				expect(result).toContain(path.join(project, "omomp-persona.json.migrated"));
			},
		);

		it("marks a shared Project row active and Space turns the persona off", async () => {
			const cwd = path.join(dir, "repo");
			const h = scoped("editor", { cwd });
			const project = path.join(cwd, ".omp", "neopi-persona.json");
			await personaFeature().create("review", inline("Shared"), h);
			await personaFeature().use("review", h);
			await fs.mkdir(path.dirname(project), { recursive: true });
			await fs.symlink(path.join(dir, "neopi-persona.json"), project);
			const doc = await loadPersonaConfigDoc("persona", h.sessionId, undefined, { ...h, scope: "project" });
			const loaded = await getThemeByName("dark");
			if (!loaded) throw new Error("Missing dark theme");
			setThemeInstance(loaded);
			const done = Promise.withResolvers<string>();
			const overlay = new PersonaConfigOverlayComponent({} as TUI, { variant: "persona" }, doc, {
				save: async draft => {
					const saving = savePersonaConfigDoc("persona", draft, h, undefined, undefined, "project");
					void saving.then(done.resolve, done.reject);
					return saving;
				},
				editingScope: () => "project",
				close: () => {},
				requestRender: () => {},
			});
			expect(doc.active).toBe("review");
			expect(doc.inheritSelection).toBeUndefined();
			overlay.handleInput(" ");
			overlay.handleInput("s");
			expect(await done.promise).toContain("active: off");
			expect(await personaFeature().apply(BASE, h)).toBeUndefined();
		});

		it.each(["shared dotfile", "same path"] as const)("treats the User and Project %s as one store", async kind => {
			const cwd = path.join(dir, "repo");
			const project = path.join(cwd, ".omp", "neopi-persona.json");
			const user = kind === "same path" ? project : path.join(dir, "neopi-persona.json");
			const target = kind === "same path" ? project : path.join(dir, "dotfiles", "personas.json");
			await new PersonaStore(target).write({
				schemaVersion: 1,
				personas: { review: inline("Shared") },
				sessionPersonas: {},
			});
			if (kind === "shared dotfile") {
				await fs.mkdir(path.dirname(project), { recursive: true });
				await fs.symlink(target, project);
				await fs.symlink(target, user);
			} else {
				setAgentDir(path.dirname(project));
			}
			const personas = createPersonaFeature(new PersonaStore(user), () => path.dirname(user));
			const h = scoped("shared", { cwd });
			const peeks = vi.spyOn(PersonaStore.prototype, "peek");
			try {
				expect((await personas.data(h.sessionId, { ...h, scope: "global" })).items.map(item => item.name)).toEqual([
					"review",
				]);
				expect(peeks).toHaveBeenCalledTimes(1);
			} finally {
				peeks.mockRestore();
			}
			await personas.use("review", h);
			expect(await personas.apply(BASE, h)).toEqual(["Shared"]);
			await personas.saveAll({ review: inline("Edited") }, new Map(), undefined, h, {
				scope: "project",
				keepSelection: true,
			});
			expect(await personas.apply(BASE, h)).toEqual(["Edited"]);
			await personas.off(h);
			expect(await personas.apply(BASE, h)).toBeUndefined();
			expect((await new PersonaStore(target).peek()).sessionPersonas).toEqual({});
			if (kind === "shared dotfile") {
				await Bun.write(path.join(dir, "prompt.md"), "User source");
				await Bun.write(path.join(cwd, ".omp", "prompt.md"), "Project source");
				await personas.create(
					"file",
					{ mode: "replace", source: { kind: "file", path: "prompt.md" } },
					{ ...h, scope: "project" },
				);
				await personas.use("file", h);
				expect(await personas.apply(BASE, h)).toEqual(["User source"]);
			}
		});

		it("uses a User link to another project's store from the current project", async () => {
			const user = path.join(dir, "neopi-persona.json");
			const x = path.join(dir, "x", ".omp", "neopi-persona.json");
			await new PersonaStore(x).write({
				schemaVersion: 1,
				personas: { review: inline("From X") },
				sessionPersonas: {},
			});
			await fs.symlink(x, user);
			const h = scoped("in-y", { cwd: path.join(dir, "y") });
			const personas = createPersonaFeature(new PersonaStore(user), () => dir);
			await personas.use("review", h);
			expect(await personas.apply(BASE, h)).toEqual(["From X"]);
			expect((await personas.data(h.sessionId, h)).activeScope).toBe("global");
			await personas.off(h);
			expect(await personas.apply(BASE, h)).toBeUndefined();
		});

		it.each(["project", "global"] as const)(
			"refuses a %s file source in a custom .omp/sessions directory",
			async scope => {
				const cwd = path.join(dir, "repo");
				const project = path.join(cwd, ".omp");
				const other = SessionManager.create(cwd, path.join(project, "sessions"));
				try {
					await other.ensureOnDisk();
					const markdown = path.join(other.getArtifactsDir()!, "private.md");
					await Bun.write(markdown, "Other session only");
					const h = scoped("reader", { cwd });
					const user = new PersonaStore(path.join(dir, "neopi-persona.json"));
					const personas = createPersonaFeature(user, () => dir);
					const source = path.relative(scope === "project" ? project : dir, markdown);
					await expect(personas.fileInstructions(source, scope, h)).rejects.toThrow(/another session's storage/);
					const definitions = { guarded: { mode: "replace", source: { kind: "file", path: source } } } as const;
					if (scope === "project")
						await new PersonaStore(path.join(project, "neopi-persona.json")).write({
							schemaVersion: 1,
							personas: definitions,
							sessionPersonas: {},
						});
					await user.write({
						schemaVersion: 1,
						personas: scope === "global" ? definitions : {},
						sessionPersonas: { reader: "guarded" },
					});
					expect(await personas.apply(BASE, h)).toBeUndefined();
				} finally {
					await other.close();
				}
			},
		);

		it("browses User Persona without migrating a legacy Project store until a write", async () => {
			const cwd = path.join(dir, "repo");
			const project = path.join(cwd, ".omp", "neopi-persona.json");
			const legacy = path.join(cwd, ".omp", "omomp-persona.json");
			const content = JSON.stringify({ schemaVersion: 1, personas: { old: inline("Legacy") }, sessionPersonas: {} });
			await Bun.write(legacy, content);
			const doc = await loadPersonaConfigDoc("persona", "s1", undefined, { cwd, scope: "global" });
			expect(doc.entries).toEqual([]);
			expect(await Bun.file(legacy).text()).toBe(content);
			expect(await Bun.file(project).exists()).toBe(false);
			await personaFeature().edit("old", inline("Edited"), { cwd, scope: "project" });
			expect(await Bun.file(legacy).exists()).toBe(false);
			expect((await new PersonaStore(project).peek()).personas.old).toEqual(inline("Edited"));
		});

		it("creates, lists and edits transcript-less Session definitions without leaking across scopes", async () => {
			const cwd = path.join(dir, "repo");
			const manager = SessionManager.inMemory(cwd);
			const location = sessionPersonaLocation(manager);
			const h = { ...host(location.sessionId), ...location };
			const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
			expect(manager.getSessionFile()).toBeUndefined();
			const other = SessionManager.create(cwd, path.join(dir, "sessions"));
			try {
				manager.adoptArtifactManager(other.getArtifactManager());
				expect(manager.getArtifactsDir()).toBe(other.getArtifactsDir());
				expect(sessionPersonaLocation(manager)).toEqual(location);
			} finally {
				await other.close();
			}
			expect(location.sessionDir).toBeUndefined();
			const sessionScope = { ...location, scope: "session" } as const;
			expect((await personas.data(location.sessionId, sessionScope)).items).toEqual([]);
			await personas.create("memory", inline("Original"), sessionScope);
			await personas.edit("memory", inline("Edited"), sessionScope);
			expect((await personas.data(location.sessionId, sessionScope)).items).toMatchObject([
				{ name: "memory", definition: inline("Edited") },
			]);
			for (const scope of ["global", "project"] as const) {
				expect((await personas.data(location.sessionId, { ...location, scope })).items).toEqual([]);
			}
			expect((await personas.data("another-session", sessionScope)).items).toEqual([]);
			await personas.use("memory", h);
			expect(await personas.apply(BASE, h)).toEqual(["Edited"]);
			expect(await personas.apply(BASE, scoped("another-session", { cwd }))).toBeUndefined();
		});

		it("a project-only save without a selection change leaves the user file absent", async () => {
			const statePath = path.join(dir, "neopi-persona.json");
			const h = scoped("s1", { cwd: path.join(dir, "repo") });
			const personas = createPersonaFeature(new PersonaStore(statePath), () => dir);
			await personas.saveAll({ q: inline("Q") }, new Map(), undefined, h, { scope: "project" });
			expect(await Bun.file(statePath).exists()).toBe(false);
		});

		it("a global save keeps another session's project-scoped selection", async () => {
			const statePath = path.join(dir, "neopi-persona.json");
			const cwd = path.join(dir, "repo");
			const personas = createPersonaFeature(new PersonaStore(statePath), () => dir);
			await personas.create("proj", inline("PROJ"), { ...scoped("b", { cwd }), scope: "project" });
			await personas.use("proj", scoped("b", { cwd }));
			await personas.saveAll({ u: inline("U") }, new Map(), "u", scoped("a", { cwd }));
			expect((await new PersonaStore(statePath).read()).sessionPersonas).toEqual({ a: "u", b: "proj" });
			expect(await personas.apply(BASE, scoped("b", { cwd }))).toEqual(["PROJ"]);
		});

		describe("another session's User rename or deletion", () => {
			const statePath = () => path.join(dir, "neopi-persona.json");
			const stored = async () => new PersonaStore(statePath()).read();
			/** Another process sharing the profile: it has never seen these sessions' locations. */
			const otherProcess = () => createPersonaFeature(new PersonaStore(statePath()), () => dir);

			it("follows a rename and clears a deletion when the selection resolves to User", async () => {
				const cwd = path.join(dir, "repo");
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("OLD"));
				await personas.create("gone", inline("GONE"));
				await personas.use("old", scoped("b", { cwd }));
				await personas.use("gone", scoped("c", { cwd }));

				await personas.saveAll(
					{ new: inline("OLD"), gone: inline("GONE") },
					new Map([["old", "new"]]),
					undefined,
					scoped("a", { cwd }),
				);
				await personas.delete("gone", scoped("a", { cwd }), "global");

				expect((await personas.data("b", { cwd })).active).toBe("new");
				expect(await personas.apply(BASE, scoped("b", { cwd }))).toEqual(["OLD"]);
				expect(await personas.apply(BASE, scoped("c", { cwd }))).toBeUndefined();
				const state = await stored();
				expect(state.sessionPersonas).toEqual({ b: "new" });
				expect(state.redirects).toBeUndefined();
			});

			it("leaves selections a Project or Session definition shadows when another process renames or deletes", async () => {
				const cwd = path.join(dir, "repo");
				const project = scoped("p", { cwd });
				const session = await savedScope("s", path.join(dir, "elsewhere"));
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.create("old", inline("PROJECT"), { ...project, scope: "project" });
				await personas.create("old", inline("SESSION"), { ...session, scope: "session" });
				await personas.use("old", project);
				await personas.use("old", session);

				await otherProcess().saveAll({ new: inline("USER") }, new Map([["old", "new"]]), undefined, host("a"));
				expect(await personas.apply(BASE, project)).toEqual(["PROJECT"]);
				expect(await personas.apply(BASE, session)).toEqual(["SESSION"]);

				await personas.create("old", inline("USER AGAIN"));
				await otherProcess().delete("old", host("a"), "global");
				expect((await stored()).redirects).toEqual({
					p: [{ from: "old", to: null, scope: "global" }],
					s: [{ from: "old", to: null, scope: "global" }],
				});
				expect(await personas.apply(BASE, project)).toEqual(["PROJECT"]);
				expect(await personas.apply(BASE, session)).toEqual(["SESSION"]);
				expect((await stored()).sessionPersonas).toEqual({ p: "old", s: "old" });
			});

			it("judges a pending deletion by the source the session chose, not a sibling's later Project edit", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const c = scoped("c", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.use("old", b);
				await personas.delete("old", host("a"), "global");
				// Nothing is judged at the deletion; b settles at its live location when it next applies.
				expect((await stored()).sessionPersonas).toEqual({ b: "old" });

				// c shares b's project; its new Project `old` must not activate for b.
				await personas.create("old", inline("PROJECT"), { ...c, scope: "project" });
				expect(await personas.apply(BASE, b)).toBeUndefined();
			});

			it("settles a known sibling's external deletion before another session's Project save", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const c = scoped("c", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.use("old", b);
				await otherProcess().delete("old", host("a"), "global");

				await personas.saveAll({ old: inline("PROJECT") }, new Map(), undefined, c, {
					scope: "project",
					keepSelection: true,
				});
				expect(await personas.apply(BASE, b)).toBeUndefined();
				expect((await stored()).sessionPersonas).toEqual({});
			});

			it("settles before the session's own scoped edit can shadow a pending deletion", async () => {
				const b = scoped("b", { cwd: path.join(dir, "repo") });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.use("old", b);
				await otherProcess().delete("old", host("a"), "global");

				await personas.create("old", inline("PROJECT"), { ...b, scope: "project" });
				expect(await personas.apply(BASE, b)).toBeUndefined();
				expect((await stored()).sessionPersonas).toEqual({});
			});

			it("commits a cleared selection so a later same-named Project definition does not revive it", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.use("old", b);
				await otherProcess().delete("old", host("a"), "global");
				expect(await personas.apply(BASE, b)).toBeUndefined();

				await otherProcess().create("old", inline("PROJECT"), { cwd, scope: "project" });
				expect(await personas.apply(BASE, b)).toBeUndefined();
				expect((await personas.data("b", b)).active).toBeUndefined();
			});

			it("follows the rename, not a new User definition reusing the old name, from the editor and a turn", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("ORIGINAL"));
				await personas.use("old", b);
				await otherProcess().saveAll(
					{ new: inline("ORIGINAL"), old: inline("REPLACEMENT") },
					new Map([["old", "new"]]),
					undefined,
					host("a"),
				);

				// The editor previews the redirect, so saving its unchanged doc keeps it.
				const view = await personas.data("b", { ...b, scope: "global" });
				expect(view.active).toBe("new");
				await personas.saveAll(
					Object.fromEntries(view.items.map(item => [item.name, item.definition])),
					new Map(),
					view.active,
					b,
				);
				expect(await personas.apply(BASE, b)).toEqual(["ORIGINAL"]);
				expect((await stored()).sessionPersonas.b).toBe("new");
			});

			it("follows chained renames and yields to an explicit selection of the old name", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const c = scoped("c", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("ORIGINAL"));
				await personas.use("old", b);
				await personas.use("old", c);
				const other = otherProcess();
				await other.saveAll({ mid: inline("ORIGINAL") }, new Map([["old", "mid"]]), undefined, host("a"));
				await other.saveAll(
					{ new: inline("ORIGINAL"), old: inline("REPLACEMENT") },
					new Map([["mid", "new"]]),
					undefined,
					host("a"),
				);

				await personas.use("old", c);
				expect(await personas.apply(BASE, b)).toEqual(["ORIGINAL"]);
				expect(await personas.apply(BASE, c)).toEqual(["REPLACEMENT"]);
				expect((await stored()).sessionPersonas).toEqual({ b: "new", c: "old" });
			});

			it("settles at the session's live location, not where it was last seen (X then Y)", async () => {
				const x = path.join(dir, "repo-x");
				const y = path.join(dir, "repo-y");
				const z = path.join(dir, "repo-z");
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.create("old", inline("Y PROJECT"), { cwd: y, scope: "project" });
				await personas.use("old", scoped("b", { cwd: x }));
				await personas.use("old", scoped("c", { cwd: x }));

				// The same process renames after seeing b and c at X.
				await personas.saveAll({ new: inline("USER") }, new Map([["old", "new"]]), undefined, host("a"));
				expect((await stored()).sessionPersonas).toEqual({ b: "old", c: "old" });

				// b moved to Y, whose Project defines the same name; c moved to Z, which does not.
				expect(await personas.apply(BASE, scoped("b", { cwd: y }))).toEqual(["Y PROJECT"]);
				expect(await personas.apply(BASE, scoped("c", { cwd: z }))).toEqual(["USER"]);
				expect((await stored()).sessionPersonas).toEqual({ b: "old", c: "new" });
			});

			it("redirects another session in the same project after a Project rename, leaving Session and other projects", async () => {
				const cwd = path.join(dir, "repo");
				const elsewhere = path.join(dir, "elsewhere");
				const b = scoped("b", { cwd });
				const s = await savedScope("s", cwd);
				const d = scoped("d", { cwd: elsewhere });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("PROJECT"), { cwd, scope: "project" });
				await personas.create("old", inline("SESSION"), { ...s, scope: "session" });
				await personas.create("old", inline("OTHER"), { cwd: elsewhere, scope: "project" });
				await personas.use("old", b);
				await personas.use("old", s);
				await personas.use("old", d);

				await otherProcess().saveAll(
					{ new: inline("PROJECT") },
					new Map([["old", "new"]]),
					undefined,
					scoped("a", { cwd }),
					{ scope: "project", keepSelection: true },
				);

				expect(await personas.apply(BASE, b)).toEqual(["PROJECT"]);
				expect(await personas.apply(BASE, s)).toEqual(["SESSION"]);
				expect(await personas.apply(BASE, d)).toEqual(["OTHER"]);
				expect((await stored()).sessionPersonas).toEqual({ b: "new", s: "old", d: "old" });
			});

			it("keeps concurrent renames of one name in two projects and User apart", async () => {
				const repoA = path.join(dir, "repo-a");
				const repoB = path.join(dir, "repo-b");
				const repoC = path.join(dir, "repo-c");
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.create("old", inline("A"), { cwd: repoA, scope: "project" });
				await personas.create("old", inline("B"), { cwd: repoB, scope: "project" });
				await personas.use("old", scoped("a1", { cwd: repoA }));
				await personas.use("old", scoped("b1", { cwd: repoB }));
				await personas.use("old", scoped("u1", { cwd: repoC }));

				const other = otherProcess();
				const projectSave = { scope: "project", keepSelection: true } as const;
				await other.saveAll(
					{ pa: inline("A") },
					new Map([["old", "pa"]]),
					undefined,
					scoped("x", { cwd: repoA }),
					projectSave,
				);
				await other.saveAll(
					{ pb: inline("B") },
					new Map([["old", "pb"]]),
					undefined,
					scoped("y", { cwd: repoB }),
					projectSave,
				);
				await other.saveAll({ pu: inline("USER") }, new Map([["old", "pu"]]), undefined, host("z"));

				expect(await personas.apply(BASE, scoped("a1", { cwd: repoA }))).toEqual(["A"]);
				expect(await personas.apply(BASE, scoped("b1", { cwd: repoB }))).toEqual(["B"]);
				expect(await personas.apply(BASE, scoped("u1", { cwd: repoC }))).toEqual(["USER"]);
				expect((await stored()).sessionPersonas).toEqual({ a1: "pa", b1: "pb", u1: "pu" });
				expect((await stored()).redirects).toBeUndefined();
			});

			it("clears a Project rename a Session definition shadows instead of following an unrelated User rename", async () => {
				const cwd = path.join(dir, "repo");
				const b = await savedScope("b", cwd);
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.create("old", inline("PROJECT"), { cwd, scope: "project" });
				await personas.use("old", b);
				await personas.create("p", inline("SESSION P"), { ...b, scope: "session" });

				const other = otherProcess();
				await other.saveAll({ p: inline("PROJECT") }, new Map([["old", "p"]]), undefined, scoped("a", { cwd }), {
					scope: "project",
					keepSelection: true,
				});
				await other.saveAll({ u: inline("USER") }, new Map([["old", "u"]]), undefined, host("a"));

				expect(await personas.apply(BASE, b)).toBeUndefined();
				expect((await stored()).sessionPersonas).toEqual({});
			});

			it("clears the editing session's selected Project rename when Session shadows its new name", async () => {
				const cwd = path.join(dir, "repo");
				const h = await savedScope("editor", cwd);
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("PROJECT"), { ...h, scope: "project" });
				await personas.use("old", h);
				await personas.create("p", inline("SESSION P"), { ...h, scope: "session" });
				await personas.saveAll({ p: inline("PROJECT") }, new Map([["old", "p"]]), undefined, h, {
					scope: "project",
					keepSelection: true,
				});
				expect(await personas.apply(BASE, h)).toBeUndefined();
				expect((await stored()).sessionPersonas).toEqual({});
			});

			it("keeps a Session definition the session added after choosing the User persona", async () => {
				const cwd = path.join(dir, "repo");
				const b = await savedScope("b", cwd);
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.use("old", b);
				await personas.create("old", inline("SESSION"), { ...b, scope: "session" });
				await otherProcess().saveAll({ new: inline("USER") }, new Map([["old", "new"]]), undefined, host("a"));

				expect(await personas.apply(BASE, b)).toEqual(["SESSION"]);
				expect((await stored()).sessionPersonas).toEqual({ b: "old" });
			});

			it("falls from a deleted Project rename target to User and never adopts a replacement Project definition", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const a = scoped("a", { cwd });
				const shadow = await savedScope("shadow", cwd);
				const projectSave = { scope: "project", keepSelection: true } as const;
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("new", inline("USER NEW"));
				await personas.create("old", inline("PROJECT OLD"), { cwd, scope: "project" });
				await personas.create("old", inline("SESSION OLD"), { ...shadow, scope: "session" });
				await personas.use("old", b);
				await personas.use("old", shadow);

				const other = otherProcess();
				await other.saveAll({ new: inline("PROJECT OLD") }, new Map([["old", "new"]]), undefined, a, projectSave);
				await other.delete("new", a, "project");
				// A replacement made, renamed and remade before b applies moves nothing.
				await other.create("new", inline("REPLACEMENT"), { cwd, scope: "project" });
				await other.saveAll({ m: inline("REPLACEMENT") }, new Map([["new", "m"]]), undefined, a, projectSave);
				await other.create("new", inline("REPLACEMENT"), { cwd, scope: "project" });

				expect(await personas.apply(BASE, b)).toEqual(["USER NEW"]);
				expect(await personas.apply(BASE, shadow)).toEqual(["SESSION OLD"]);
				expect((await stored()).sessionPersonas.b).toBe("new");
				expect((await stored()).sessionSources?.b).toEqual({
					scope: "global",
					project: path.join(cwd, ".omp"),
					pinned: true,
				});

				await other.saveAll({}, new Map(), undefined, a, projectSave);
				await other.create("new", inline("LATER"), { cwd, scope: "project" });
				expect(await personas.apply(BASE, b)).toEqual(["USER NEW"]);
				expect(await personas.apply(BASE, b)).toEqual(["USER NEW"]);
				expect((await personas.data("b", b)).activeScope).toBe("global");
				await personas.saveAll(
					{ new: inline("LATER"), extra: inline("EXTRA") },
					new Map(),
					undefined,
					b,
					projectSave,
				);
				await personas.delete("extra", b, "project");
				expect(await personas.apply(BASE, b)).toEqual(["USER NEW"]);
			});

			it("silently clears a direct Project deletion without a User fallback, across turns", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("solo", inline("PROJECT"), { cwd, scope: "project" });
				await personas.use("solo", b);
				await otherProcess().delete("solo", scoped("a", { cwd }), "project");

				for (let turn = 0; turn < 3; turn++) expect(await personas.apply(BASE, b)).toBeUndefined();
				await otherProcess().create("solo", inline("REPLACEMENT"), { cwd, scope: "project" });
				expect(await personas.apply(BASE, b)).toBeUndefined();
				expect(await personas.status("b", b)).toBe("Persona: off");
				expect(status.get("neopi-persona")).toBeUndefined();
				expect(entries.filter(e => e.customType === "neopi_persona_warning")).toEqual([]);
				expect((await stored()).sessionPersonas).toEqual({});
				expect((await stored()).redirects).toBeUndefined();
			});

			it("keeps one project's pending rename while the session applies in another project, then returns", async () => {
				const p1 = path.join(dir, "repo-1");
				const p2 = path.join(dir, "repo-2");
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.create("old", inline("P1"), { cwd: p1, scope: "project" });
				await personas.use("old", scoped("b", { cwd: p1 }));
				await otherProcess().saveAll(
					{ renamed: inline("P1") },
					new Map([["old", "renamed"]]),
					undefined,
					scoped("a", { cwd: p1 }),
					{ scope: "project", keepSelection: true },
				);

				expect(await personas.apply(BASE, scoped("b", { cwd: p2 }))).toEqual(["USER"]);
				expect((await stored()).redirects?.b).toEqual([
					{ from: "old", to: "renamed", scope: "project", project: path.join(p1, ".omp") },
				]);
				expect(await personas.apply(BASE, scoped("b", { cwd: p1 }))).toEqual(["P1"]);
				expect((await stored()).sessionPersonas.b).toBe("renamed");
				expect((await stored()).redirects).toBeUndefined();
			});

			it("carries a dormant below-Project fallback along a later User rename", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("review", inline("USER"));
				await personas.create("review", inline("PROJECT"), { cwd, scope: "project" });
				await personas.use("review", b);

				const other = otherProcess();
				await other.delete("review", scoped("a", { cwd }), "project");
				await other.saveAll({ audit: inline("USER") }, new Map([["review", "audit"]]), undefined, host("z"));

				expect(await personas.apply(BASE, b)).toEqual(["USER"]);
				expect((await stored()).sessionPersonas.b).toBe("audit");
				expect((await stored()).sessionSources?.b).toEqual({
					scope: "global",
					project: path.join(cwd, ".omp"),
					pinned: true,
				});
			});

			it.each(["apply", "save", "delete"] as const)(
				"keeps X's settled User pin when Y settles its rename via %s",
				async action => {
					const x = path.join(dir, "repo-x");
					const y = path.join(dir, "repo-y");
					const bx = scoped("b", { cwd: x });
					const by = scoped("b", { cwd: y });
					const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
					const other = otherProcess();
					await personas.create("old", inline("USER"));
					await personas.create("old", inline("PROJECT OLD"), { cwd: x, scope: "project" });
					await personas.use("old", bx);
					await other.delete("old", scoped("a", { cwd: x }), "project");
					expect(await personas.apply(BASE, bx)).toEqual(["USER"]);

					await other.saveAll(
						{ new: inline("USER"), extra: inline("EXTRA") },
						new Map([["old", "new"]]),
						undefined,
						host("a"),
					);
					await other.create("new", inline("PROJECT NEW"), { cwd: x, scope: "project" });
					if (action === "save")
						await personas.saveAll({ new: inline("USER"), extra: inline("EDITED") }, new Map(), undefined, by, {
							keepSelection: true,
						});
					else if (action === "delete") await personas.delete("extra", by, "global");
					expect(await personas.apply(BASE, by)).toEqual(["USER"]);
					expect(await personas.apply(BASE, bx)).toEqual(["USER"]);
					expect((await stored()).sessionSources?.b).toEqual({
						scope: "global",
						project: path.join(x, ".omp"),
						pinned: true,
					});
				},
			);

			it("keeps X's settled User pin when that session renames the User persona in Y", async () => {
				const x = path.join(dir, "repo-x");
				const y = path.join(dir, "repo-y");
				const bx = scoped("b", { cwd: x });
				const by = scoped("b", { cwd: y });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				const other = otherProcess();
				await personas.create("old", inline("USER"));
				await personas.create("old", inline("PROJECT OLD"), { cwd: x, scope: "project" });
				await personas.use("old", bx);
				await other.delete("old", scoped("a", { cwd: x }), "project");
				expect(await personas.apply(BASE, bx)).toEqual(["USER"]);
				await other.create("new", inline("PROJECT NEW"), { cwd: x, scope: "project" });

				await personas.saveAll({ new: inline("USER") }, new Map([["old", "new"]]), undefined, by, {
					keepSelection: true,
				});
				expect(await personas.apply(BASE, bx)).toEqual(["USER"]);
				expect((await stored()).sessionPersonas.b).toBe("new");
				expect((await stored()).sessionSources?.b).toEqual({
					scope: "global",
					project: path.join(x, ".omp"),
					pinned: true,
				});
			});

			it("keeps a User pin when the session saves or deletes unrelated User personas", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("work", inline("USER"));
				await personas.create("work", inline("PROJECT"), { cwd, scope: "project" });
				await personas.use("work", b);
				await otherProcess().delete("work", scoped("a", { cwd }), "project");
				expect(await personas.apply(BASE, b)).toEqual(["USER"]);
				await otherProcess().create("work", inline("PROJECT AGAIN"), { cwd, scope: "project" });

				await personas.saveAll({ work: inline("USER"), extra: inline("EXTRA") }, new Map(), undefined, b, {
					keepSelection: true,
				});
				await personas.delete("extra", b, "global");

				expect(await personas.apply(BASE, b)).toEqual(["USER"]);
				expect((await stored()).sessionSources?.b?.pinned).toBe(true);
			});

			it("keeps another project's pending rename through the session's unrelated User delete", async () => {
				const x = path.join(dir, "repo-x");
				const y = path.join(dir, "repo-y");
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("junk", inline("JUNK"));
				await personas.create("old", inline("X OLD"), { cwd: x, scope: "project" });
				await personas.use("old", scoped("b", { cwd: x }));
				await otherProcess().saveAll(
					{ new: inline("X NEW") },
					new Map([["old", "new"]]),
					undefined,
					scoped("a", { cwd: x }),
					{ scope: "project", keepSelection: true },
				);

				await personas.delete("junk", scoped("b", { cwd: y }), "global");

				expect(await personas.apply(BASE, scoped("b", { cwd: x }))).toEqual(["X NEW"]);
				expect((await stored()).sessionPersonas.b).toBe("new");
			});

			it("judges the session's own User deletion by the source it chose", async () => {
				const cwd = path.join(dir, "repo");
				const b = scoped("b", { cwd });
				const c = scoped("c", { cwd });
				const personas = createPersonaFeature(new PersonaStore(statePath()), () => dir);
				await personas.create("old", inline("USER"));
				await personas.use("old", b);
				await otherProcess().create("old", inline("PROJECT"), { cwd, scope: "project" });
				await personas.use("old", c);

				await personas.delete("old", b, "global");
				expect(await personas.apply(BASE, b)).toBeUndefined();

				await personas.create("old", inline("USER AGAIN"));
				await personas.delete("old", c, "global");
				expect(await personas.apply(BASE, c)).toEqual(["PROJECT"]);
			});
		});

		describe("Session file sources", () => {
			const fileDefinition = (filePath: string): PersonaDefinition => ({
				mode: "replace",
				source: { kind: "file", path: filePath },
			});

			it("resolve relative to the session's transcript artifacts, contained there", async () => {
				const cwd = path.join(dir, "repo");
				const h = await savedScope("s1", cwd);
				await Bun.write(path.join(h.sessionDir, "p.md"), "SESSION FILE");
				await Bun.write(path.join(dir, "p.md"), "USER FILE");
				await Bun.write(path.join(dir, "sessions", "outside.md"), "OUTSIDE");
				const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);

				await personas.create("f", fileDefinition("p.md"), { ...h, scope: "session" });
				await personas.use("f", h);
				expect(await personas.apply(BASE, h)).toEqual(["SESSION FILE"]);
				expect(await personas.fileInstructions("p.md", "session", h)).toBe("SESSION FILE");
				expect(await personas.fileInstructions("p.md", "global", h)).toBe("USER FILE");
				await expect(personas.fileInstructions("../outside.md", "session", h)).rejects.toThrow(
					"escapes the session artifact directory",
				);
			});

			it("does not create Session artifacts when the companion transcript is invalid", async () => {
				const sessionDir = path.join(dir, "sessions", "broken");
				await Bun.write(`${sessionDir}.jsonl`, "not a session\n");
				const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
				await expect(
					personas.create("p", inline("PRIVATE"), { sessionDir, sessionId: "b", scope: "session" }),
				).rejects.toThrow("is missing or invalid");
				await expect(fs.stat(sessionDir)).rejects.toHaveProperty("code", "ENOENT");
			});

			it("are refused for a session without a transcript", async () => {
				const cwd = path.join(dir, "repo");
				await Bun.write(path.join(dir, "p.md"), "USER FILE");
				const location = sessionPersonaLocation(SessionManager.inMemory(cwd));
				expect(location.sessionDir).toBeUndefined();
				const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);

				await expect(
					personas.create("f", fileDefinition("p.md"), { ...location, scope: "session" }),
				).rejects.toThrow("need a saved transcript");
				await expect(personas.fileInstructions("p.md", "session", location)).rejects.toThrow(
					"need a saved transcript",
				);
				await expect(
					personas.saveAll(
						{ f: fileDefinition("p.md") },
						new Map(),
						undefined,
						{ ...host(location.sessionId), ...location },
						{
							scope: "session",
						},
					),
				).rejects.toThrow("need a saved transcript");
			});
		});

		it("the editor keeps a same-scope loaded selection unless the doc marks an explicit change", async () => {
			const cwd = path.join(dir, "repo");
			const statePath = path.join(dir, "neopi-persona.json");
			const b = scoped("b", { cwd });
			const personas = personaFeature();
			await personas.create("work", inline("USER"));
			await personas.create("work", inline("PROJECT"), { cwd, scope: "project" });
			await personas.use("work", b);
			await createPersonaFeature(new PersonaStore(statePath), () => dir).delete(
				"work",
				scoped("a", { cwd }),
				"project",
			);
			expect(await personas.apply(BASE, b)).toEqual(["USER"]);
			await personas.create("work", inline("PROJECT AGAIN"), { cwd, scope: "project" });

			const doc = await loadPersonaConfigDoc("persona", "b", undefined, { cwd, scope: "global" });
			expect(doc.active).toBe("work");
			expect(doc.inheritSelection).toBeUndefined();
			await savePersonaConfigDoc("persona", doc, b);
			expect(await personas.apply(BASE, b)).toEqual(["USER"]);
			expect((await new PersonaStore(statePath).read()).sessionSources?.b?.pinned).toBe(true);

			await savePersonaConfigDoc("persona", { ...doc, active: undefined, selectionChanged: true }, b);
			expect(await personas.apply(BASE, b)).toBeUndefined();
			// A stale preview of the selection does not revive it once the session is off.
			await savePersonaConfigDoc("persona", doc, b);
			expect(await personas.apply(BASE, b)).toBeUndefined();
		});

		it("an inherited selection survives saving another scope", async () => {
			const cwd = path.join(dir, "repo");
			const h = scoped("s1", { cwd });
			const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
			await personas.create("u", inline("U"), h);
			await personas.use("u", h);
			await personas.saveAll({ q: inline("Q") }, new Map(), "q", h, { scope: "project", keepSelection: true });
			expect(await personas.apply(BASE, h)).toEqual(["U"]);
		});

		it("keeps the selected name only when removing its owning definition reveals a fallback", async () => {
			const h = scoped("s1", { cwd: path.join(dir, "repo") });
			const statePath = path.join(dir, "neopi-persona.json");
			const personas = createPersonaFeature(new PersonaStore(statePath), () => dir);
			await personas.create("work", inline("USER"), h);
			await personas.create("work", inline("PROJECT"), { ...h, scope: "project" });
			await personas.use("work", h);
			await personas.saveAll({}, new Map(), undefined, h, { scope: "project", keepSelection: true });
			expect(await personas.apply(BASE, h)).toEqual(["USER"]);
			await personas.saveAll({}, new Map(), undefined, h, { scope: "global", keepSelection: true });
			expect(await personas.apply(BASE, h)).toBeUndefined();
			expect((await new PersonaStore(statePath).read()).sessionPersonas).toEqual({});
		});

		it("resolves prototype-named user personas beneath empty scopes", async () => {
			const h = scoped("s1", { cwd: path.join(dir, "repo") });
			const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
			await personas.create("constructor", inline("CTOR"), h);
			await personas.use("constructor", h);
			expect(await personas.apply(BASE, h)).toEqual(["CTOR"]);
		});

		it("contains project file sources in the project config directory", async () => {
			const cwd = path.join(dir, "repo");
			await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
			await Bun.write(path.join(cwd, ".omp", "p.md"), "FROM FILE");
			await Bun.write(path.join(dir, "p.md"), "USER FILE");
			await Bun.write(path.join(cwd, "outside.md"), "OUTSIDE");
			const h = scoped("s1", { cwd });
			const personas = createPersonaFeature(new PersonaStore(path.join(dir, "neopi-persona.json")), () => dir);
			await personas.create(
				"f",
				{ mode: "replace", source: { kind: "file", path: "p.md" } },
				{ ...h, scope: "project" },
			);
			expect(await personas.instructions("f", h)).toBe("FROM FILE");
			expect(await personas.fileInstructions("p.md", "project", h)).toBe("FROM FILE");
			expect(await personas.fileInstructions("p.md", "global", h)).toBe("USER FILE");
			await expect(
				personas.create(
					"g",
					{ mode: "replace", source: { kind: "file", path: "../outside.md" } },
					{ ...h, scope: "project" },
				),
			).rejects.toThrow("escapes the project config directory");
		});
	});

	it.each(["ordinary", "loop", "escape", "missing"] as const)(
		"starts the provider prompt with ordinary or legacy Persona stores (%s)",
		async kind => {
			const model: Model<"openai-responses"> = buildModel({
				id: "mock",
				name: "mock",
				api: "openai-responses",
				provider: "openai",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 2048,
			});
			const mock = createMockModel({ handler: { content: ["Done"] } });
			const sent: string[][] = [];
			const seenByExtension: string[][] = [];
			const agent = new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: BASE, tools: [], messages: [] },
				convertToLlm,
				streamFn: (m, context, options) => {
					sent.push([...(context.systemPrompt ?? [])]);
					return mock.stream(m, context, options);
				},
			});
			await fs.mkdir(path.join(dir, "project"), { recursive: true });
			const sessionManager = SessionManager.inMemory(path.join(dir, "project"));
			const session = new AgentSession({
				agent,
				sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
				modelRegistry: { getApiKey: async () => "test-key", getAvailable: () => [model] } as never,
				extensionRunner: {
					emitBeforeAgentStart: async (_prompt: string, _images: unknown, systemPrompt: string[]) => {
						seenByExtension.push(systemPrompt);
						return undefined;
					},
					emit: async () => undefined,
					getUIContext: () => ({ setStatus: () => {}, setWidget: () => {} }),
				} as unknown as ExtensionRunner,
				rebuildSystemPrompt: async () => ({ systemPrompt: BASE }),
			});
			try {
				// The session reads the default store in the active agent dir.
				const personas = createPersonaFeature(new PersonaStore(), () => dir);
				// Defined only in the session's project scope; the runtime host must locate it.
				const location = { cwd: sessionManager.getCwd() };
				if (kind !== "ordinary") {
					const h = { ...host(sessionManager.getSessionId()), ...location };
					const project = path.join(location.cwd, ".omp");
					const primary = path.join(dir, "neopi-persona.json");
					const userLegacy = path.join(dir, "omomp-persona.json");
					const projectLegacy = path.join(project, "omomp-persona.json");
					await fs.mkdir(project, { recursive: true });
					await fs.symlink(primary, path.join(project, "neopi-persona.json"));
					const bad = path.join(project, "bad.md");
					// A same-named valid profile file must never replace a bad original Project source.
					await Bun.write(path.join(dir, "bad.md"), "Wrong profile instructions");
					if (kind === "loop") await fs.symlink(bad, bad);
					if (kind === "escape") await fs.symlink(path.join(dir, "bad.md"), bad);
					const raw = `${JSON.stringify({
						schemaVersion: 1,
						personas: { bad: { mode: "replace", source: { kind: "file", path: "bad.md" } } },
						sessionPersonas: {},
					})}\n`;
					await Bun.write(projectLegacy, raw);

					await session.prompt("personas off");
					await session.waitForIdle();
					expect(sent.at(-1)).toEqual(BASE);
					await new PersonaStore(userLegacy).write({
						schemaVersion: 1,
						personas: { healthy: inline("Healthy instructions") },
						sessionPersonas: { [h.sessionId]: "healthy" },
					});
					await session.prompt("an unrelated persona is selected");
					await session.waitForIdle();
					expect(sent.at(-1)).toEqual(["Healthy instructions"]);
					expect(await Bun.file(primary).exists()).toBe(false);
					expect(
						(await loadPersonaConfigDoc("persona", h.sessionId, undefined, h)).entries.map(entry => entry.name),
					).toEqual(["bad", "healthy"]);
					const previous = new PersonaStore(userLegacy);
					const selectedLegacy = await previous.peek();
					selectedLegacy.sessionPersonas[h.sessionId] = "bad";
					await previous.write(selectedLegacy);
					await session.prompt("selected legacy persona falls back before adoption");
					await session.waitForIdle();
					expect(sent.at(-1)).toEqual(BASE);
					expect((await personaFeature().data(h.sessionId, h)).warning).toBeTruthy();
					expect(await Bun.file(primary).exists()).toBe(false);
					expect(await runPersonaCommand({ verb: "off", args: [] }, h)).toContain(
						"could not anchor legacy Persona files for 'bad'",
					);
					expect(await Bun.file(`${projectLegacy}.migrated`).text()).toBe(raw);
					expect((await new PersonaStore(primary).peek()).personas.bad?.source).toMatchObject({
						kind: "file",
						path: "bad.md",
					});
					expect(await runPersonaCommand({ verb: "set", args: ["bad"] }, h)).toContain("active for this session");
					await session.prompt("broken persona falls back");
					await session.waitForIdle();
					expect(sent.at(-1)).toEqual(BASE);
					expect((await personaFeature().data(h.sessionId, h)).warning).toBeTruthy();

					const doc = await loadPersonaConfigDoc("persona", h.sessionId, undefined, h);
					await savePersonaConfigDoc("persona", doc, h); // unchanged bad paths don't prevent other edits
					doc.entries = doc.entries.filter(entry => entry.name !== "bad");
					await savePersonaConfigDoc("persona", doc, h);
					expect((await personaFeature().data(h.sessionId, h)).items.map(entry => entry.name)).toEqual([
						"healthy",
					]);
					return;
				}
				await personas.create("pirate", inline("Talk like a pirate.", "append"), { ...location, scope: "project" });
				await personas.use("pirate", { ...host(sessionManager.getSessionId()), ...location });

				await session.prompt("hello");
				await session.waitForIdle();

				expect(seenByExtension).toEqual([[...BASE, "Talk like a pirate."]]);
				expect(sent).toEqual([[...BASE, "Talk like a pirate."]]);
			} finally {
				await session.dispose();
			}
		},
	);
});
