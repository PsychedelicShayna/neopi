import { expect, spyOn, test } from "bun:test";
import { promises as atomicFs } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getSessionsDir, withFileLock } from "@oh-my-pi/pi-utils";
import { DEFINITION_LAYOUT, definitionLayoutFloor } from "../src/cli/definition-layout";
import { claimDefinitionLayout } from "../src/cli/update-install";
import { Settings } from "../src/config/settings";
import { normalizeLiveIngestSettings } from "../src/live/ingest-settings";
import { createLivePersonaFeature, defaultLiveInstructions, resolveSelectedLivePersona } from "../src/live/personas";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "../src/live/settings";
import { migrateDefinitions } from "../src/neopi/definition-migration";
import { createPersonaFeature, type PersonaDefinition, PersonaStore } from "../src/neopi/persona";
import { listCustomPersonalitiesForScope } from "../src/neopi/personality-settings";
import { hasSessionDefinitions } from "../src/session/definition-artifacts";
import { SessionManager } from "../src/session/session-manager";

const inline = (content: string) => ({ mode: "replace", source: { kind: "inline", content } });
const store = (content: string) =>
	JSON.stringify({ schemaVersion: 1, personas: { guide: inline(content) }, sessionPersonas: { s: "guide" } });

async function fixture(root: string) {
	const cwd = path.join(root, "project");
	const agentDir = path.join(root, "agent");
	await fs.mkdir(cwd);
	await Bun.write(path.join(agentDir, "config.yml"), "customPersonalities:\n  local: Custom prompt\n");
	const settings = await Settings.loadIsolated({ agentDir, cwd });
	const feature = createPersonaFeature(new PersonaStore(path.join(agentDir, "neopi-persona.json")), () => agentDir);
	return { cwd, agentDir, settings, feature };
}

test("unselected session definitions keep otherwise empty sessions available, respecting TOML clears", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-sidecar-"));
	const { cwd, agentDir } = await fixture(tmp.path);
	const manager = SessionManager.create(cwd, path.join(getSessionsDir(agentDir), "project"));
	try {
		await manager.ensureDefinitionTranscript();
		const file = manager.getSessionFile()!;
		const root = manager.getArtifactsDir()!;
		await Bun.write(path.join(root, "settings.yml"), "customPersonalities:\n  local: Prompt\n");
		expect(hasSessionDefinitions(file)).toBe(true);
		await Bun.write(path.join(root, "settings.toml"), "customPersonalities = {}\n");
		expect(hasSessionDefinitions(file)).toBe(false);
		await Bun.write(
			path.join(root, "settings.toml"),
			'[live.personaDefinitions.personas.voice]\ninstructions = "session only"\n',
		);
		expect(hasSessionDefinitions(file)).toBe(true);
	} finally {
		await manager.close();
	}
});

test("startup reports a bad chain sibling once and imports usable sources without resurrecting them", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-chains-"));
	const { cwd, agentDir, settings } = await fixture(tmp.path);
	const malformed = path.join(agentDir, "CHAINS.yml");
	const target = path.join(agentDir, "CHAINS.toml");
	await Bun.write(malformed, "chains: [");
	const valid = "chains: [{ name: Other, steps: [{name: s, prompt: good}] }]\n";
	await Bun.write(path.join(agentDir, "CHAINS.yaml"), valid);
	await Bun.write(path.join(cwd, "CHAINS.yml"), valid);
	const notice = await migrateDefinitions(settings, cwd);
	expect(notice?.match(/Prompt chain import failed/g)).toHaveLength(1);
	expect(notice).toContain(malformed);
	expect(await Bun.file(malformed).text()).toBe("chains: [");
	expect(await Bun.file(target).text()).toContain("good");
	expect(await Bun.file(path.join(cwd, "CHAINS.toml")).text()).toContain("good");
	expect(await Bun.file(`${target}.imported`).text()).toContain("pending");
	await fs.unlink(target);
	await Bun.write(malformed, valid.replace("Other", "Repaired"));
	await migrateDefinitions(settings, cwd);
	expect(await Bun.file(target).text()).toContain("Repaired");
	expect(await Bun.file(target).text()).not.toContain("Other");
	expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
});

test("startup imports each owner once, even when two launches race; current names and scoped personalities survive", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-layout-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const old = path.join(agentDir, "omomp-persona.json");
	await Bun.write(old, store("old"));
	await Bun.write(
		path.join(agentDir, "neopi-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: inline("current"), "guide (migrated)": inline("reserved") },
			sessionPersonas: {},
		}),
	);
	await Bun.write(path.join(cwd, ".omp", "omomp-persona.json"), store("project"));
	await Bun.write(
		path.join(agentDir, "neopi-live-personas.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { voice: { instructions: "new" }, Codex: { instructions: "custom" } },
			active: "voice",
		}),
	);
	await Bun.write(
		path.join(agentDir, "omomp-live-personas.json"),
		JSON.stringify({ schemaVersion: 1, personas: { voice: { instructions: "old" } } }),
	);
	const manager = SessionManager.create(cwd, path.join(getSessionsDir(agentDir), "project"));
	try {
		await manager.ensureOnDisk();
		const sessionDir = manager.getArtifactsDir()!;
		await Bun.write(path.join(sessionDir, "omomp-persona.json"), store("session"));
		const second = await Settings.loadIsolated({ cwd, agentDir });
		const notices = await Promise.all([migrateDefinitions(settings, cwd), migrateDefinitions(second, cwd)]);
		for (const caller of [settings, second]) {
			expect(resolveSelectedLivePersona(caller)).toMatchObject({
				active: "voice",
				state: { personas: { voice: { instructions: "new" }, "voice (migrated)": { instructions: "old" } } },
			});
		}
		expect(notices.filter(Boolean)).toHaveLength(1);
		expect(notices.find(Boolean)).toContain("Session personas");
		expect(await definitionLayoutFloor(agentDir)).toBe(DEFINITION_LAYOUT);
		expect(await feature.instructions("guide", { cwd, sessionDir })).toBe("session");
		expect(await feature.instructions("guide", { cwd })).toBe("project");
		expect(await feature.instructions("guide", { cwd: tmp.path })).toBe("current");
		expect(await feature.instructions("guide (migrated) 2", { cwd })).toBe("old");
		expect((await feature.data("s", { cwd })).active).toBe("guide (migrated) 2");
		const reloaded = await Settings.loadReadOnly({ agentDir, cwd });
		expect(resolveSelectedLivePersona(reloaded)).toMatchObject({
			active: "voice",
			state: {
				codex: { instructions: "custom" },
				personas: { voice: { instructions: "new" }, "voice (migrated)": { instructions: "old" } },
			},
		});
		expect(listCustomPersonalitiesForScope(reloaded, "global")).toEqual([
			{ name: "local", prompt: "Custom prompt", scope: "global" },
		]);
		await Bun.write(old, "not JSON");
		await Bun.write(path.join(agentDir, "neopi-live-personas.json"), "not JSON");
		expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
		const other = path.join(tmp.path, "later");
		await Bun.write(path.join(other, ".omp", "omomp-persona.json"), store("later"));
		expect(await migrateDefinitions(settings, other)).toContain("Project");
		expect(await feature.instructions("guide", { cwd: other })).toBe("later");
	} finally {
		await manager.close();
	}
});

test("different profiles share Project and custom Session receipts even after deleting imports", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-owners-"));
	const { cwd, settings } = await fixture(tmp.path);
	const manager = SessionManager.create(cwd, path.join(tmp.path, "shared"));
	await manager.ensureOnDisk();
	const session = manager.getArtifactsDir()!;
	await manager.close();
	const roots = [path.join(cwd, ".omp"), session];
	for (const root of roots) await Bun.write(path.join(root, "omomp-persona.json"), store("old"));
	const another = (name: string) => Settings.loadIsolated({ cwd, agentDir: path.join(tmp.path, name, "agent") });
	const second = await another("second");
	await Promise.all([settings, second].map(profile => migrateDefinitions(profile, cwd, session)));
	for (const root of roots) {
		const destination = path.join(root, "neopi-persona.json");
		expect((await Bun.file(destination).json()).personas).toEqual({ guide: inline("old") });
		await fs.unlink(destination);
	}
	await migrateDefinitions(await another("third"), cwd, session);
	for (const root of roots) expect(await Bun.file(path.join(root, "neopi-persona.json")).exists()).toBe(false);
});

test("a retry after publication reuses each imported assignment despite unrelated edits", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-published-"));
	const { cwd, settings } = await fixture(tmp.path);
	const project = path.join(cwd, ".omp");
	const destination = path.join(project, "neopi-persona.json");
	await Bun.write(destination, store("current"));
	await Bun.write(
		path.join(project, "omomp-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: inline("old"), extra: inline("more") },
			sessionPersonas: { other: "guide" },
		}),
	);
	const rename = atomicFs.rename;
	const interrupt = spyOn(atomicFs, "rename").mockImplementation(async (from, to) => {
		await rename(from, to);
		if (to === destination) throw new Error("interrupted after publication");
	});
	try {
		await expect(migrateDefinitions(settings, cwd)).rejects.toThrow("interrupted after publication");
	} finally {
		interrupt.mockRestore();
	}
	const edited = await Bun.file(destination).json();
	edited.personas.unrelated = inline("new");
	await Bun.write(destination, JSON.stringify(edited));
	await migrateDefinitions(await Settings.loadIsolated({ agentDir: path.join(tmp.path, "other"), cwd }), cwd);
	expect(await Bun.file(destination).json()).toMatchObject({ sessionPersonas: { other: "guide (migrated)" } });
	expect((await Bun.file(destination).json()).personas).toEqual({
		guide: inline("current"),
		"guide (migrated)": inline("old"),
		extra: inline("more"),
		unrelated: inline("new"),
	});
});

test("a completed Project receipt needs no destination lock on a later launch", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-completed-"));
	const { cwd, settings } = await fixture(tmp.path);
	const project = path.join(cwd, ".omp");
	await Bun.write(path.join(project, "omomp-persona.json"), store("first"));
	await migrateDefinitions(settings, cwd);
	await withFileLock(path.join(project, "neopi-persona.json"), async () => {
		expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
	});
});

test.each(["my friend", "Codex", "default", "unrelated"])(
	"rebinds only an exact invalid legacy Live selection: %s",
	async choice => {
		await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-live-selection-"));
		const { cwd, settings, agentDir } = await fixture(tmp.path);
		await Bun.write(
			path.join(agentDir, "omomp-live-personas.json"),
			JSON.stringify({
				schemaVersion: 1,
				active: "other",
				personas: { "my friend": { instructions: "imported" }, other: { instructions: "other" } },
			}),
		);
		settings.writeScopeValue(cfgLivePersona, choice, "global");
		await settings.flush();
		await migrateDefinitions(settings, cwd);
		const durable = await Settings.loadReadOnly({ cwd, agentDir });
		if (choice === "my friend") {
			const { active, state } = resolveSelectedLivePersona(durable);
			expect(state.personas[active]?.instructions).toBe("imported");
		} else expect(durable.readScopeValue(cfgLivePersona, "global")).toBe(choice);
	},
);

test("a legacy Live default selection keeps the built-in active and the renamed custom available", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-live-default-"));
	const { cwd, settings, agentDir } = await fixture(tmp.path);
	await Bun.write(
		path.join(agentDir, "omomp-live-personas.json"),
		JSON.stringify({ schemaVersion: 1, active: "default", personas: { default: { instructions: "custom" } } }),
	);
	await migrateDefinitions(settings, cwd);
	const { active, state } = resolveSelectedLivePersona(await Settings.loadReadOnly({ cwd, agentDir }));
	expect(active).toBe("default");
	expect(state.personas).toEqual({ "Legacy (migrated)": { instructions: "custom" } });
});

test("invalid hand-edited legacy Live names keep both definitions and follow the renamed selection", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-live-name-"));
	const { cwd, settings, agentDir } = await fixture(tmp.path);
	const file = path.join(agentDir, "omomp-live-personas.json");
	await Bun.write(
		file,
		JSON.stringify({
			schemaVersion: 1,
			active: "my friend",
			personas: {
				"my friend": { instructions: "imported" },
				"Legacy (migrated)": { instructions: "reserved" },
			},
		}),
	);
	const message = await migrateDefinitions(settings, cwd);
	expect(message).toContain(file);
	expect(message).toContain("my friend");
	const { active, state } = resolveSelectedLivePersona(await Settings.loadReadOnly({ cwd, agentDir }));
	expect(state.personas["Legacy (migrated)"]?.instructions).toBe("reserved");
	expect(state.personas[active]?.instructions).toBe("imported");
	expect(Object.keys(state.personas)).toHaveLength(2);
	expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
});

test("a malformed source is neither discarded nor marked imported; retry preserves anchored Markdown", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-retry-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const source = path.join(agentDir, "omomp-persona.json");
	await Bun.write(source, "{");
	await expect(migrateDefinitions(settings, cwd)).rejects.toThrow();
	expect(await Bun.file(source).text()).toBe("{");
	await Bun.write(path.join(cwd, "guide.md"), "correct source");
	await Bun.write(
		source,
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: { mode: "replace", source: { kind: "file", path: "guide.md", legacyRoot: cwd } } },
			sessionPersonas: {},
		}),
	);
	await migrateDefinitions(settings, cwd);
	expect(await feature.instructions("guide", { cwd })).toBe("correct source");
	await fs.unlink(path.join(agentDir, "neopi-persona.json"));
	expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
	expect((await feature.data("s", { cwd })).items).toEqual([]);
});

test("missing anchored Markdown remains editable without binding to a same-named User file", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-markdown-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	await Bun.write(path.join(agentDir, "guide.md"), "wrong source");
	await Bun.write(
		path.join(agentDir, "neopi-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: {
				broken: { mode: "replace", source: { kind: "file", path: "guide.md", legacyRoot: cwd } },
				healthy: inline("still available"),
			},
			sessionPersonas: {},
		}),
	);
	expect(await migrateDefinitions(settings, cwd)).toContain("broken");
	expect(await feature.instructions("healthy", { cwd })).toBe("still available");
	expect(JSON.parse(await feature.show("broken", { cwd })).source).toEqual({
		kind: "file",
		path: `repair required: ${path.join(cwd, "guide.md")}`,
	});
	await expect(feature.instructions("broken", { cwd })).rejects.toThrow();
	expect(await migrateDefinitions(settings, cwd)).toBeUndefined();
});

test("a rejected absolute file inside the new scope stays inert through preview, copy and unrelated saves until explicitly repaired", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-repair-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const file = path.join(agentDir, "user.md");
	await Bun.write(file, "only after explicit repair");
	await Bun.write(
		path.join(agentDir, "omomp-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { broken: { mode: "replace", source: { kind: "file", path: file, legacyRoot: cwd } } },
			sessionPersonas: { s: "broken" },
		}),
	);
	expect(await migrateDefinitions(settings, cwd)).toContain("repair");
	const host = { cwd, sessionId: "s", invalidatePromptCache() {}, appendEntry() {} };
	const broken = (await feature.data("s", { cwd })).items[0]!.definition;
	if (broken.source.kind !== "file") throw new Error("Expected editable file metadata");
	expect(broken.source.path).toContain(file);
	await expect(feature.fileInstructions(broken.source.path, "global", host)).rejects.toThrow("repair");
	await expect(feature.use("broken", host)).rejects.toThrow("repair");
	const healthy: PersonaDefinition = { mode: "replace", source: { kind: "inline", content: "other" } };
	await feature.saveAll({ broken, healthy }, new Map(), undefined, host, { keepSelection: true });
	await expect(feature.instructions("broken", host)).rejects.toThrow("repair");
	await feature.saveAll(
		{ broken: { ...broken, source: { kind: "file", path: file } }, healthy },
		new Map(),
		"broken",
		host,
	);
	expect(await feature.instructions("broken", host)).toBe("only after explicit repair");
});

test("an escaping Markdown link survives unrelated edits, but cannot be activated or changed to another invalid source", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-link-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	// A target inside User is still outside the original Project boundary.
	const outside = path.join(agentDir, "outside.md");
	await Bun.write(outside, "must not be imported");
	await fs.symlink(outside, path.join(cwd, "guide.md"));
	await Bun.write(
		path.join(agentDir, "omomp-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: {
				broken: {
					mode: "replace",
					inheritToTasks: false,
					source: { kind: "file", path: "guide.md", legacyRoot: cwd },
				},
			},
			sessionPersonas: {},
		}),
	);
	expect(await migrateDefinitions(settings, cwd)).toContain("repair");
	const host = { cwd, sessionId: "s", invalidatePromptCache() {}, appendEntry() {} };
	// The editor omits false/default optional fields on save.
	const { mode, source } = (await feature.data("s", { cwd })).items[0]!.definition;
	const broken = { mode, source };
	expect(broken.source).toEqual({ kind: "file", path: `repair required: ${path.join(cwd, "guide.md")}` });
	const healthy: PersonaDefinition = { mode: "replace", source: { kind: "inline", content: "new" } };
	await feature.saveAll({ broken, healthy }, new Map(), undefined, host, { keepSelection: true });
	expect(await feature.instructions("healthy", { cwd })).toBe("new");
	await expect(feature.instructions("broken", { cwd })).rejects.toThrow();
	await expect(feature.saveAll({ broken, healthy }, new Map(), "broken", host)).rejects.toThrow("broken");
	await expect(
		feature.saveAll(
			{ broken: { ...broken, source: { kind: "file", path: "missing.md" } }, healthy },
			new Map(),
			undefined,
			host,
		),
	).rejects.toThrow("broken");
	await feature.saveAll({ broken: healthy, healthy }, new Map(), "broken", host);
	expect(await feature.instructions("broken", { cwd })).toBe("new");
});

test("RAM copies recognize migrated User and Session receipts without rebasing external owners", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-ram-"));
	const { cwd, agentDir, settings } = await fixture(tmp.path);
	const project = path.join(cwd, ".omp", "omomp-persona.json");
	await Bun.write(project, store("project"));
	await Bun.write(path.join(agentDir, "omomp-persona.json"), store("user"));
	const manager = SessionManager.create(cwd, path.join(getSessionsDir(agentDir), "project"));
	await manager.ensureOnDisk();
	const artifacts = manager.getArtifactsDir()!;
	await manager.close();
	await Bun.write(path.join(artifacts, "omomp-persona.json"), store("session"));
	await migrateDefinitions(settings, cwd);
	await Bun.write(project, "never reopen the external input");
	const ram = path.join(tmp.path, "ram", "agent");
	await fs.cp(agentDir, ram, { recursive: true });
	const copied = path.join(ram, path.relative(agentDir, artifacts));
	const session = await Settings.loadIsolated({ agentDir: ram, cwd });
	expect(await migrateDefinitions(session, cwd, copied)).toBeUndefined();
	for (const dir of [ram, copied]) {
		const current = await Bun.file(path.join(dir, "neopi-persona.json")).json();
		expect(Object.keys(current.personas)).toEqual(["guide"]);
	}
});

test("Default Live ingest collisions preserve each losing variant with the bundled instructions", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-ingest-"));
	const { cwd, agentDir, settings } = await fixture(tmp.path);
	const winner = normalizeLiveIngestSettings({ ircPrimary: false });
	settings.writeScopeValue(cfgLivePersonaDefinitions, { personas: {}, defaultIngest: winner }, "global");
	await settings.flush();
	const variants = [
		normalizeLiveIngestSettings({ ircPeers: false }),
		normalizeLiveIngestSettings({ seedHistory: true }),
	];
	for (const [index, prefix] of ["neopi", "omomp"].entries()) {
		await Bun.write(
			path.join(agentDir, `${prefix}-live-personas.json`),
			JSON.stringify({
				schemaVersion: 1,
				personas: {},
				defaultIngest: variants[index],
			}),
		);
	}
	await migrateDefinitions(settings, cwd);
	const { state } = resolveSelectedLivePersona(await Settings.loadReadOnly({ cwd, agentDir }));
	expect(state.defaultIngest).toEqual(winner);
	expect(state.personas).toEqual({
		"Default (migrated)": { instructions: defaultLiveInstructions, ingest: variants[0] },
		"Default (migrated) 2": { instructions: defaultLiveInstructions, ingest: variants[1] },
	});
});

test("a checked replacement excludes first floor publication even in a newly created named profile", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-publish-"));
	const { cwd, agentDir } = await fixture(tmp.path);
	const named = path.join(tmp.path, "profiles", "new", "agent");
	{
		await using _swap = await claimDefinitionLayout(agentDir, tmp.path);
		await Bun.write(path.join(named, "omomp-persona.json"), store("pending"));
		const settings = await Settings.loadIsolated({ agentDir: named, cwd });
		await expect(migrateDefinitions(settings, cwd)).rejects.toThrow("definition layout");
		expect(await definitionLayoutFloor(named)).toBe(0);
		expect(await Bun.file(path.join(named, "neopi-persona.json")).exists()).toBe(false);
	}
	await migrateDefinitions(await Settings.loadIsolated({ agentDir: named, cwd }), cwd);
	expect(await definitionLayoutFloor(named)).toBe(DEFINITION_LAYOUT);
});

test("shared Project and User paths import a linked legacy store once from the User root", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-shared-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const project = path.join(cwd, ".omp");
	await fs.mkdir(project);
	await Bun.write(path.join(agentDir, "source.md"), "user file");
	await Bun.write(
		path.join(agentDir, "omomp-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: inline("once"), file: { mode: "replace", source: { kind: "file", path: "source.md" } } },
			sessionPersonas: {},
		}),
	);
	for (const file of ["neopi-persona.json", "omomp-persona.json"])
		await fs.symlink(path.join(agentDir, file), path.join(project, file));
	await migrateDefinitions(settings, cwd);
	expect((await feature.data("s", { cwd })).items.map(item => item.name)).toEqual(["file", "guide"]);
	expect(await feature.instructions("file", { cwd })).toBe("user file");
});

test("pending redirects follow imported collision names without changing other layers", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-redirect-"));
	const { cwd, agentDir, settings, feature } = await fixture(tmp.path);
	const project = path.join(cwd, ".omp");
	const destination = path.join(agentDir, "neopi-persona.json");
	await Bun.write(destination, store("current"));
	await Bun.write(
		path.join(agentDir, "omomp-persona.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { guide: inline("imported") },
			sessionPersonas: { renamed: "old", deleted: "guide", other: "guide" },
			sessionSources: { other: { scope: "project", project } },
			redirects: {
				renamed: [{ from: "old", to: "guide", scope: "global" }],
				deleted: [{ from: "guide", to: null, scope: "global" }],
				other: [{ from: "guide", to: "guide", scope: "project", project }],
			},
		}),
	);
	await migrateDefinitions(settings, cwd);
	expect((await feature.data("renamed", { cwd })).active).toBe("guide (migrated)");
	expect(await Bun.file(destination).json()).toMatchObject({
		sessionPersonas: { deleted: "guide (migrated)", other: "guide" },
		redirects: {
			deleted: [{ from: "guide (migrated)", to: null, scope: "global" }],
			other: [{ from: "guide", to: "guide", scope: "project", project }],
		},
	});
});

test("a conflicting Live edit and interruption before selection preserve both definitions exactly once", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-live-retry-"));
	const { cwd, agentDir, settings } = await fixture(tmp.path);
	const concurrent = await Settings.loadIsolated({ cwd, agentDir });
	await Bun.write(
		path.join(agentDir, "neopi-live-personas.json"),
		JSON.stringify({
			schemaVersion: 1,
			personas: { voice: { instructions: "imported" } },
			active: "voice",
		}),
	);
	const persist = settings.persistWithReceipt.bind(settings);
	let attempted = false;
	settings.persistWithReceipt = async mutate => {
		if (!attempted) {
			attempted = true;
			concurrent.writeScopeValue(
				cfgLivePersonaDefinitions,
				{ personas: { voice: { instructions: "concurrent" } } },
				"global",
			);
			await concurrent.flush();
		}
		const result = await persist(mutate);
		if (result.status === "applied") throw new Error("interrupted after publishing definitions");
		return result;
	};
	await expect(migrateDefinitions(settings, cwd)).rejects.toThrow("interrupted after publishing definitions");
	const retry = await Settings.loadIsolated({ cwd, agentDir });
	await migrateDefinitions(retry, cwd);
	const durable = resolveSelectedLivePersona(await Settings.loadReadOnly({ cwd, agentDir }));
	expect(durable.active).toBe("voice (migrated)");
	expect(durable.state.personas).toEqual({
		voice: { instructions: "concurrent" },
		"voice (migrated)": { instructions: "imported" },
	});
	expect(await migrateDefinitions(retry, cwd)).toBeUndefined();
});

for (const custom of [false, true]) {
	for (const orphan of [false, true])
		test(`first-launch picker and continue see a legacy-only session (custom directory: ${custom}, orphan: ${orphan})`, async () => {
			await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-resume-"));
			const { cwd, agentDir, settings } = await fixture(tmp.path);
			const directory = custom ? path.join(tmp.path, "custom") : path.join(getSessionsDir(agentDir), "project");
			const manager = SessionManager.create(cwd, directory);
			await manager.ensureOnDisk();
			const file = manager.getSessionFile()!;
			await Bun.write(path.join(manager.getArtifactsDir()!, "omomp-persona.json"), store("only content"));
			await manager.close();
			if (orphan) await fs.rename(file, `${file}.123.bak`);
			expect(hasSessionDefinitions(file)).toBe(false);
			await migrateDefinitions(settings, cwd, undefined, custom ? directory : undefined);
			const picker = await SessionManager.listForPicker(cwd, directory, undefined, "directory");
			expect((await picker.complete).sessions.map(row => row.path)).toContain(file);
			const continued = await SessionManager.continueRecent(cwd, directory);
			try {
				expect(continued.getSessionFile()).toBe(file);
			} finally {
				await continued.close();
			}
		});
}

test("definition-only cleanup drops only empty, regular Session settings", async () => {
	await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "definition-empty-"));
	const { cwd, agentDir, settings } = await fixture(tmp.path);
	for (const variant of ["empty", "unrelated", "link"]) {
		const manager = SessionManager.create(cwd, path.join(getSessionsDir(agentDir), variant));
		await manager.ensureDefinitionTranscript();
		const file = manager.getSessionFile()!;
		await settings.attachSessionFile(file);
		const live = createLivePersonaFeature(settings);
		await live.saveAll("session", { personas: { voice: { instructions: "temporary" } } });
		expect(hasSessionDefinitions(file)).toBe(true);
		await live.saveAll("session", { personas: {} });
		const sidecar = settings.sessionSettingsFile!;
		await settings.attachSessionFile(undefined);
		if (variant === "unrelated") await Bun.write(sidecar, "other: true\n");
		if (variant === "link") {
			await fs.rename(sidecar, path.join(tmp.path, "linked.yml"));
			await fs.symlink(path.join(tmp.path, "linked.yml"), sidecar);
		}
		await manager.close();
		expect(await Bun.file(file).exists()).toBe(variant !== "empty");
		if (variant === "link") expect((await fs.lstat(sidecar)).isSymbolicLink()).toBe(true);
		if (variant === "unrelated") expect(await Bun.file(sidecar).text()).toBe("other: true\n");
	}
});
