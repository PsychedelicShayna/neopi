import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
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
	sessionPersonaLocation,
} from "@oh-my-pi/pi-coding-agent/neopi/persona";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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

	it("saveAll leaves another session's selection untouched when its current scope is unknown", async () => {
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

		it("stores each scope in its own file and resolves session > project > global", async () => {
			const statePath = path.join(dir, "neopi-persona.json");
			const cwd = path.join(dir, "repo");
			const sessionDir = path.join(dir, "sessions", "s1");
			const h = scoped("s1", { cwd, sessionDir });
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
			expect((await new PersonaStore(path.join(sessionDir, "neopi-persona.json")).read()).personas).toEqual({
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

	it("applies the session persona to the provider prompt before extensions see it", async () => {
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
		const mock = createMockModel({ responses: [{ content: ["Done"] }] });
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
			await personas.create("pirate", inline("Talk like a pirate.", "append"), { ...location, scope: "project" });
			await personas.use("pirate", { ...host(sessionManager.getSessionId()), ...location });

			await session.prompt("hello");
			await session.waitForIdle();

			expect(seenByExtension).toEqual([[...BASE, "Talk like a pirate."]]);
			expect(sent).toEqual([[...BASE, "Talk like a pirate."]]);
		} finally {
			await session.dispose();
		}
	});
});
