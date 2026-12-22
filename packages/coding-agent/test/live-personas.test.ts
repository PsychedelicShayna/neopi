import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	createLivePersonaFeature,
	defaultLiveInstructions,
	type LivePersonaFeature,
	resolveLiveInstructions,
} from "@oh-my-pi/pi-coding-agent/live/personas";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "@oh-my-pi/pi-coding-agent/live/settings";
import { resolveLiveCallProfile } from "../src/live/call-profile";
import { resolveLiveIngestSettings, normalizeLiveIngestSettings } from "../src/live/ingest-settings";
import { loadPersonaConfigDoc, savePersonaConfigDoc } from "../src/neopi/persona-config";

describe("live personas", () => {
	let dir: string;
	let settings: Settings;
	let personas: LivePersonaFeature;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "live-personas-"));
		settings = Settings.isolated();
		personas = createLivePersonaFeature(settings);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(dir, { recursive: true, force: true });
	});

	const resolve = () => resolveLiveInstructions(settings);

	test("keeps a permanent editable Codex profile that drives the call only when selected", async () => {
		const baseline = (await personas.data()).items.find(item => item.name === "Codex")!;
		expect(baseline.instructions).toContain("You are Codex");
		expect(baseline.model).toBe("gpt-live-1.1-codex");
		expect((await personas.data()).active).toBe("default");
		expect((await resolveLiveCallProfile(settings)).codex).toBeUndefined();
		await personas.clone("default", "iris");
		await personas.use("iris");
		const data = await personas.data();
		expect(data.items.find(item => item.name === "Codex")?.editableBuiltin).toBe(true);
		await personas.saveAll("global", {
			personas: { iris: { instructions: "Regular live prompt" } },
			codex: {
				instructions: "Edited Codex prompt",
				model: "gpt-live-1-codex",
				voice: "sol",
			},
		});
		expect(await resolve()).toBe("Regular live prompt");
		const codex = { instructions: "Edited Codex prompt", model: "gpt-live-1-codex", voice: "sol" };
		expect((await personas.data()).items.find(item => item.name === "Codex")).toMatchObject(codex);
		await personas.use("Codex");
		expect((await resolveLiveCallProfile(settings)).codex).toEqual(codex);
		expect(await resolve()).toBe("Edited Codex prompt");
		await expect(personas.delete("Codex")).rejects.toThrow(/permanent/);
	});

	test("selection precedence is session over project over user", async () => {
		for (const name of ["user", "proj", "sess"]) {
			await personas.clone("default", name);
			await personas.edit(name, `${name} instructions`);
		}
		await personas.use("user", "global");
		expect(await resolve()).toBe("user instructions");
		await personas.use("proj", "project");
		expect(await resolve()).toBe("proj instructions");
		await personas.use("sess", "session");
		expect(await resolve()).toBe("sess instructions");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("user");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBe("proj");
		// Each scope's view of the selection, as the configuration editor shows it.
		expect((await personas.data("global")).active).toBe("user");
		expect((await personas.data("project")).active).toBe("proj");
		expect((await personas.data("session")).active).toBe("sess");
		// Selecting the default in a narrower scope overrides a wider custom selection.
		await personas.use("default", "session");
		expect(await resolve()).toBe(defaultLiveInstructions);
		settings.writeScopeValue(cfgLivePersona, undefined, "session");
		expect(await resolve()).toBe("proj instructions");
	});

	test("resolves whole definitions independently from inherited selection and reveals wider layers on delete", async () => {
		await personas.saveAll("global", {
			personas: { iris: { instructions: "user", model: "user-model" }, other: { instructions: "other" } },
		});
		await personas.use("iris");
		await personas.saveAll("project", { personas: { iris: { instructions: "project", voice: "maple" } } });
		await personas.saveAll("session", {
			personas: { iris: { instructions: "session", ingest: normalizeLiveIngestSettings({ ircPeers: false }) } },
		});
		expect((await personas.data("project")).items.map(item => item.name)).toEqual(["default", "Codex", "iris"]);
		expect((await personas.data()).items.map(item => item.name)).toContain("other");
		expect(await resolve()).toBe("session");
		expect((await resolveLiveIngestSettings(settings)).ircPeers).toBe(false);
		expect((await resolveLiveCallProfile(settings)).model).not.toBe("user-model");
		await personas.delete("iris", "session");
		expect(await resolve()).toBe("project");
		expect((await resolveLiveCallProfile(settings)).voice).toBe("maple");
		await personas.delete("iris", "project");
		expect(await resolve()).toBe("user");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("iris");
		expect(settings.readScopeValue(cfgLivePersona, "session")).toBeUndefined();
	});

	test.each(["global", "project"] as const)(
		"a stale %s editor refuses a skipped write before selection",
		async scope => {
			const options = { cwd: dir, agentDir: path.join(dir, "agent") };
			const first = await Settings.loadIsolated(options);
			await createLivePersonaFeature(first).saveAll(scope, { personas: { iris: { instructions: "original" } } });
			const other = await Settings.loadIsolated(options);
			const selection = { settings: first, scope };
			const host = { sessionId: "s", invalidatePromptCache() {}, appendEntry() {} };
			const doc = await loadPersonaConfigDoc("live", host.sessionId, selection);
			const baseline = structuredClone(doc.liveDefinitionSnapshot);
			doc.entries.find(entry => entry.name === "iris")!.content = "draft";
			doc.active = "iris";
			doc.selectionChanged = true;
			doc.inheritSelection = undefined;
			// Race after the in-memory snapshot check but before taking the YAML write lock.
			const persist = first.persistWithReceipt.bind(first);
			first.persistWithReceipt = async mutate => {
				await createLivePersonaFeature(other).edit("iris", "winner", scope);
				return persist(mutate);
			};
			await expect(savePersonaConfigDoc("live", doc, host, selection)).rejects.toThrow(/changed.*reopen/);
			expect(doc.liveDefinitionSnapshot).toEqual(baseline);
			const durable = await Settings.loadReadOnly(options);
			expect(durable.readScopeValue(cfgLivePersonaDefinitions, scope)).toMatchObject({
				personas: { iris: { instructions: "winner" } },
			});
			expect(durable.readScopeValue(cfgLivePersona, scope)).toBeUndefined();
		},
	);

	test("reloads generated names in the owning project and transcript only", async () => {
		const agentDir = path.join(dir, "agent");
		const open = async (project: string, session: string) => {
			const cwd = path.join(dir, project);
			await fs.mkdir(cwd, { recursive: true });
			const local = await Settings.loadIsolated({ agentDir, cwd });
			await local.attachSessionFile(path.join(dir, session + ".jsonl"));
			return local;
		};
		const local = await open("a", "first");
		const feature = createLivePersonaFeature(local);
		const name = "iris.test (migrated) (copy) 2";
		await feature.saveAll("global", { personas: { [name]: { instructions: "user" } } });
		await feature.use(name);
		await feature.saveAll("project", { personas: { [name]: { instructions: "project" } } });
		await feature.saveAll("session", { personas: { [name]: { instructions: "session" } } });
		expect(await resolveLiveInstructions(await open("a", "first"))).toBe("session");
		expect(await resolveLiveInstructions(await open("a", "second"))).toBe("project");
		expect(await resolveLiveInstructions(await open("b", "third"))).toBe("user");
	});

	test("Project Inherit clears only the requested selection", async () => {
		settings.writeScopeValue(cfgLivePersona, "Codex", "project");
		settings.writeScopeValue(cfgLivePersona, "Codex", "session");
		expect(await personas.inherit("project")).toBe("default");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "session")).toBe("Codex");
	});

	test("default is immutable: edit, delete, and clone-over are rejected loudly", async () => {
		await expect(personas.edit("default", "hijacked")).rejects.toThrow(/immutable/);
		await expect(personas.delete("default")).rejects.toThrow(/immutable/);
		await personas.clone("default", "iris");
		await expect(personas.clone("iris", "default")).rejects.toThrow(/immutable/);
		// Case-variant shadowing of the reserved name is also refused.
		await expect(personas.clone("iris", "Default")).rejects.toThrow(/immutable/);
		expect(await resolve()).toBe(defaultLiveInstructions);
	});

	test("clone copies instruction text from the bundled default and from custom personas", async () => {
		const instructionsOf = async (name: string) =>
			(await personas.data()).items.find(item => item.name === name)?.instructions;
		await personas.clone("default", "iris");
		expect(await instructionsOf("iris")).toBe(defaultLiveInstructions);
		await personas.edit("iris", "You are Iris but sassy, {{firstName}}.");
		await personas.clone("iris", "iris2");
		expect(await instructionsOf("iris2")).toBe("You are Iris but sassy, {{firstName}}.");
		await expect(personas.clone("default", "iris")).rejects.toThrow(/already exists/);
		await expect(personas.clone("ghost", "copy")).rejects.toThrow(/Unknown live persona/);
		await expect(personas.clone("default", "bad name")).rejects.toThrow(/letters, numbers/);
	});

	test("selection keeps template variables intact and rejects unknown names", async () => {
		await personas.clone("default", "iris");
		await personas.edit("iris", "Custom instructions for {{firstName}} ({{username}}).");
		await personas.use("iris");
		expect(await resolve()).toBe("Custom instructions for {{firstName}} ({{username}}).");
		await personas.use("default");
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBeUndefined();
		expect(await resolve()).toBe(defaultLiveInstructions);
		await expect(personas.use("ghost")).rejects.toThrow(/Unknown live persona/);
	});

	test("deleting a definition does not clear a selection owned by another scope", async () => {
		await personas.clone("default", "iris");
		await personas.edit("iris", "Short-lived instructions.");
		await personas.use("iris", "project");
		expect(await resolve()).toBe("Short-lived instructions.");
		await personas.delete("iris");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBe("iris");
		expect(await resolve()).toBe(defaultLiveInstructions);
	});

	test("rejects invalid definitions and degrades dangling selections to the bundled template", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(await resolve()).toBe(defaultLiveInstructions);
		expect(() => settings.writeScopeValue(cfgLivePersonaDefinitions, { personas: 99 }, "session")).toThrow();
		settings.writeScopeValue(cfgLivePersona, "ghost", "session");
		warn.mockClear();
		expect(await resolve()).toBe(defaultLiveInstructions);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("missing or empty"), { persona: "ghost" });
	});
});
