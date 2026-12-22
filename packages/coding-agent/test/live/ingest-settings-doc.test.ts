import { describe, expect, test } from "bun:test";
import {
	LIVE_INGEST_DEFAULTS,
	LiveIngestSettingsSource,
	normalizeLiveIngestSettings,
	resolveLiveIngestSettings,
} from "@oh-my-pi/pi-coding-agent/live/ingest-settings";
import { createLivePersonaFeature, livePersonaLayer } from "@oh-my-pi/pi-coding-agent/live/personas";
import { loadPersonaConfigDoc, savePersonaConfigDoc } from "@oh-my-pi/pi-coding-agent/neopi/persona-config";
import type { PersonaHost } from "@oh-my-pi/pi-coding-agent/neopi/persona";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "@oh-my-pi/pi-coding-agent/live/settings";

const FIELD_KEYS = [
	"ircPrimary",
	"ircPeers",
	"subagents",
	"subagentMaxDepth",
	"voicedSlotsByDepth.0",
	"voicedSlotsByDepth.1",
	"voicedSlotsByDepth.2",
	"subagentClassifier",
	"classifierQuietMs",
	"rescoreIntervalMs",
	"startAnnounceQuietMs",
	"voicedChangeCue",
	"effortAlerts",
	"advisorNotes.nit",
	"advisorNotes.concern",
	"advisorNotes.blocker",
	"advisorThinking",
	"relayReasoning",
	"relayProgress",
	"relayFinalAnswers",
	"includeVoiceNote",
	"seedHistory",
	"seedHistoryTokens",
];

function changed(overrides: Record<string, unknown>) {
	return normalizeLiveIngestSettings({ ...LIVE_INGEST_DEFAULTS, ...overrides });
}

describe("live ingest persona documents", () => {
	test("loads every live entry with ordered, resolved source fields", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{
				defaultIngest: changed({ relayProgress: false }),
				personas: {
					short: { instructions: "short", ingest: changed({ voicedSlotsByDepth: [8], subagentMaxDepth: 4 }) },
					long: { instructions: "long", ingest: changed({ voicedSlotsByDepth: [8, 4, 2, 1, 32] }) },
					legacy: { instructions: "legacy" },
				},
			},
			"session",
		);
		settings.writeScopeValue(cfgLivePersona, "short", "session");
		const doc = await loadPersonaConfigDoc("live", "unused", { settings, scope: "session" });
		const builtin = doc.entries.find(entry => entry.builtin);
		const short = doc.entries.find(entry => entry.name === "short");
		const long = doc.entries.find(entry => entry.name === "long");
		const legacy = doc.entries.find(entry => entry.name === "legacy");
		expect(builtin?.sources).toHaveLength(23);
		expect(short?.sources).toHaveLength(21);
		expect(long?.sources).toHaveLength(25);
		expect(legacy?.sources).toHaveLength(23);
		expect(builtin?.sources?.map(field => field.key)).toEqual(FIELD_KEYS);
		expect(short?.sources?.map(field => field.key)).toEqual([...FIELD_KEYS.slice(0, 5), ...FIELD_KEYS.slice(7)]);
		expect(builtin?.sources?.find(field => field.key === "relayProgress")?.value).toBe(false);
		expect(legacy?.sources?.find(field => field.key === "relayProgress")?.value).toBe(true);
		const depth = short?.sources?.find(field => field.key === "subagentMaxDepth");
		expect(depth?.value).toBe("4");
		if (depth?.kind !== "choice") throw new Error("depth was not a choice");
		expect(depth.options[0]).toEqual({ value: "4", label: "Custom (4)" });
	});

	test("saves only edited fields while retaining depth tails and built-in settings", async () => {
		const alpha = changed({ voicedSlotsByDepth: [8, 4, 2, 1, 32], relayProgress: false });
		const beta = changed({ voicedSlotsByDepth: [8] });
		const settings = Settings.isolated();
		const target = { settings, scope: "project" } as const;
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{
				defaultIngest: changed({ advisorThinking: true }),
				personas: {
					alpha: { instructions: "alpha", ingest: alpha },
					beta: { instructions: "beta", ingest: beta },
				},
			},
			target.scope,
		);
		settings.writeScopeValue(cfgLivePersona, "alpha", target.scope);
		const doc = await loadPersonaConfigDoc("live", "unused", target);
		const alphaEntry = doc.entries.find(entry => entry.name === "alpha");
		const builtin = doc.entries.find(entry => entry.builtin);
		const irc = alphaEntry?.sources?.find(field => field.key === "ircPeers");
		const depth2 = alphaEntry?.sources?.find(field => field.key === "voicedSlotsByDepth.1");
		const defaultRelay = builtin?.sources?.find(field => field.key === "relayFinalAnswers");
		const seed = alphaEntry?.sources?.find(field => field.key === "seedHistory");
		const seedBudget = alphaEntry?.sources?.find(field => field.key === "seedHistoryTokens");
		if (seed?.kind !== "boolean" || seedBudget?.kind !== "choice") throw new Error("missing seed fields");
		seed.value = true;
		seedBudget.value = "4000";
		if (irc?.kind !== "boolean" || depth2?.kind !== "choice" || defaultRelay?.kind !== "boolean") {
			throw new Error("missing editable fields");
		}
		irc.value = false;
		depth2.value = "16";
		defaultRelay.value = false;
		await savePersonaConfigDoc("live", doc, {} as PersonaHost, target);

		const state = livePersonaLayer(settings, target.scope);
		expect(state.personas.alpha?.ingest).toEqual({
			...alpha,
			ircPeers: false,
			voicedSlotsByDepth: [8, 16, 2, 1, 32],
			seedHistory: true,
			seedHistoryTokens: 4000,
		});
		expect(state.personas.beta?.ingest).toEqual(beta);
		expect(state.defaultIngest?.advisorThinking).toBe(true);
		expect(state.defaultIngest?.relayFinalAnswers).toBe(false);
		expect(state.defaultIngest?.seedHistory).toBe(false);
		expect(state.defaultIngest?.seedHistoryTokens).toBe(8000);
		expect(state.personas.default).toBeUndefined();
	});

	test("does not add live source fields to ordinary persona documents", async () => {
		const doc = await loadPersonaConfigDoc("persona", "settings-doc-test");
		expect(doc.entries.every(entry => entry.sources === undefined && entry.sourcesRaw === undefined)).toBe(true);
	});
});

describe("live ingest settings resolution and notifications", () => {
	test("permits an explicit narrower override of the selected live persona", async () => {
		const settings = Settings.isolated();
		const target = { settings, scope: "project" } as const;
		const feature = createLivePersonaFeature(settings);
		await feature.saveAll("global", { personas: { iris: { instructions: "User" } } });
		await feature.use("iris");
		const doc = await loadPersonaConfigDoc("live", "unused", target);
		doc.entries.push({
			name: "iris",
			content: "Project",
			mode: "replace",
			sourceKind: "inline",
			path: "",
			literal: "",
			inheritToTasks: false,
		});
		await savePersonaConfigDoc("live", doc, {} as PersonaHost, target);
		expect(livePersonaLayer(settings, "project").personas.iris?.instructions).toBe("Project");
	});

	test("does not pin inherited built-ins, custom definitions, or selection when saving an unrelated edit", async () => {
		const settings = Settings.isolated();
		const target = { settings, scope: "session" } as const;
		const feature = createLivePersonaFeature(settings);
		await feature.saveAll("global", {
			personas: { iris: { instructions: "User Iris" } },
			codex: { instructions: "User Codex", voice: "breeze" },
			defaultIngest: changed({ seedHistory: true }),
		});
		await feature.use("iris");
		await feature.saveAll("session", { personas: { local: { instructions: "old" } } });
		const doc = await loadPersonaConfigDoc("live", "unused", target);
		expect(doc.active).toBe("iris");
		expect(doc.entries.map(item => item.name)).toEqual(["default", "Codex", "local"]);
		expect(doc.entries[1]?.content).toBe("User Codex");
		doc.entries[2]!.content = "edited";
		await savePersonaConfigDoc("live", doc, {} as PersonaHost, target);
		const layer = livePersonaLayer(settings, "session");
		expect(Object.keys(layer.personas)).toEqual(["local"]);
		expect(layer.personas.local?.instructions).toBe("edited");
		expect(layer.codex).toBeUndefined();
		expect(layer.defaultIngest).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "session")).toBeUndefined();
		await feature.edit("Codex", "Project Codex", "project");
		expect((await feature.data("session")).items[1]?.instructions).toBe("Project Codex");
	});

	test("rejects a stale live draft instead of erasing a newer definition", async () => {
		const target = { settings: Settings.isolated(), scope: "session" } as const;
		const doc = await loadPersonaConfigDoc("live", "unused", target);
		await createLivePersonaFeature(target.settings).clone("default", "fresh", "session");
		await expect(savePersonaConfigDoc("live", doc, {} as PersonaHost, target)).rejects.toThrow(/definitions changed/);
		expect(livePersonaLayer(target.settings, "session").personas.fresh).toBeDefined();
	});

	test("an attached source tracks scoped definition changes without changing the selected name", async () => {
		const settings = Settings.isolated();
		const source = new LiveIngestSettingsSource(normalizeLiveIngestSettings(undefined), settings);
		const changedTo = Promise.withResolvers<boolean>();
		source.listen(next => changedTo.resolve(next.seedHistory));
		const detach = source.attach();
		try {
			settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{ personas: {}, defaultIngest: changed({ seedHistory: true }) },
				"session",
			);
			expect(await changedTo.promise).toBe(true);
			expect((await resolveLiveIngestSettings(settings)).seedHistory).toBe(true);
		} finally {
			detach();
		}
	});

	test("settings source listeners run only when the resolved record changes", async () => {
		const settings = Settings.isolated();
		const source = new LiveIngestSettingsSource(normalizeLiveIngestSettings(undefined), settings);
		let calls = 0;
		source.listen(() => calls++);
		await source.refresh();
		expect(calls).toBe(0);
		const feature = createLivePersonaFeature(settings);
		await feature.saveAll("global", {
			personas: { iris: { instructions: "iris", ingest: changed({ includeVoiceNote: false }) } },
		});
		await source.refresh();
		expect(calls).toBe(0);
		await feature.use("iris", "session");
		await source.refresh();
		expect(calls).toBe(1);
		await source.refresh();
		expect(calls).toBe(1);
	});
	test("an attached source refreshes when the live.persona setting changes", async () => {
		const settings = Settings.isolated();
		const feature = createLivePersonaFeature(settings);
		await feature.saveAll("global", {
			personas: { iris: { instructions: "iris", ingest: changed({ relayProgress: false }) } },
		});
		const source = new LiveIngestSettingsSource(normalizeLiveIngestSettings(undefined), settings);
		const changedTo = Promise.withResolvers<boolean>();
		source.listen(next => changedTo.resolve(next.relayProgress));
		const detach = source.attach();
		try {
			settings.writeScopeValue(cfgLivePersona, "iris", "project");
			expect(await changedTo.promise).toBe(false);
		} finally {
			detach();
		}
	});
});
