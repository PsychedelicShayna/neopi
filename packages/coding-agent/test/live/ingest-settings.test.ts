import { describe, expect, it } from "bun:test";
import {
	LIVE_INGEST_DEFAULTS,
	LiveIngestSettingsSource,
	normalizeLiveIngestSettings,
	resolveLiveIngestSettings,
} from "../../src/live/ingest-settings";
import { createLivePersonaFeature, validateLivePersonaState } from "../../src/live/personas";
import { Settings } from "../../src/config/settings";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "../../src/live/settings";

describe("live ingest persona settings", () => {
	it("merges defaults deeply without retaining unknown keys or aliases", () => {
		const resolved = normalizeLiveIngestSettings({
			advisorNotes: { blocker: false },
			voicedSlotsByDepth: [1, -1],
			relayFinalAnswers: false,
			extra: true,
		});
		expect(resolved.advisorNotes).toEqual({ nit: true, concern: true, blocker: false });
		expect(resolved.voicedSlotsByDepth).toEqual([1, -1]);
		expect(resolved.relayFinalAnswers).toBe(false);
		expect("extra" in resolved).toBe(false);
		expect(normalizeLiveIngestSettings({})).toEqual(LIVE_INGEST_DEFAULTS);
	});
	it("rejects invalid ingest records with field context", () => {
		const state = {
			personas: { mira: { instructions: "voice", ingest: { voicedSlotsByDepth: [0] } } },
		};
		expect(() => validateLivePersonaState(state)).toThrow(
			/personas\.mira\.ingest voicedSlotsByDepth: must be a non-empty array/,
		);
		expect(() => normalizeLiveIngestSettings({ subagentMaxDepth: 0 })).toThrow(
			/subagentMaxDepth: must be a positive integer/,
		);
		expect(() => normalizeLiveIngestSettings({ classifierQuietMs: 600001 })).toThrow(
			/classifierQuietMs: must be an integer/,
		);
		expect(() => normalizeLiveIngestSettings({ rescoreIntervalMs: 30000 })).toThrow(
			/rescoreIntervalMs: must be 0 or/,
		);
		expect(() => normalizeLiveIngestSettings({ seedHistory: "yes" })).toThrow(/seedHistory: must be a boolean/);
		for (const seedHistoryTokens of [0, 127, 64_001, 1.5, Number.NaN]) {
			expect(() => normalizeLiveIngestSettings({ seedHistoryTokens })).toThrow(/seedHistoryTokens:/);
		}
	});
	it("resolves the active persona and persists the built-in settings independently of instructions", async () => {
		const settings = Settings.isolated();
		const feature = createLivePersonaFeature(settings);
		await feature.saveAll("global", {
			personas: { mira: { instructions: "Mira", ingest: normalizeLiveIngestSettings({ ircPeers: false }) } },
			defaultIngest: normalizeLiveIngestSettings({ advisorThinking: true }),
		});
		await feature.use("mira");
		expect((await resolveLiveIngestSettings(settings)).ircPeers).toBe(false);
		await feature.use("default");
		expect((await resolveLiveIngestSettings(settings)).advisorThinking).toBe(true);
		await feature.clone("default", "clone");
		expect((await feature.data()).items.find(item => item.name === "clone")?.ingest.advisorThinking).toBe(true);
		await feature.edit("clone", "Updated");
		expect((await feature.data()).items.find(item => item.name === "clone")?.ingest.advisorThinking).toBe(true);
	});
	it("uses the effective built-in settings for dangling selections", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgLivePersona, "gone", "session");
		expect(await resolveLiveIngestSettings(settings)).toEqual(LIVE_INGEST_DEFAULTS);
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: {}, defaultIngest: { effortAlerts: false } },
			"project",
		);
		expect((await resolveLiveIngestSettings(settings)).effortAlerts).toBe(false);
	});
	it("does not orphan earlier refresh waiters when a newer read races or detach invalidates the wave", async () => {
		const source = new LiveIngestSettingsSource(normalizeLiveIngestSettings(undefined), Settings.isolated());
		const first = source.refresh();
		const second = source.refresh();
		await Promise.all([first, second]);
		const detach = source.attach();
		const pending = source.refresh();
		detach();
		await pending;
		expect(source.get().ircPrimary).toBe(true);
	});
	it("holds every wave waiter when a listener synchronously requests a newer refresh", async () => {
		const settings = Settings.isolated();
		const source = new LiveIngestSettingsSource(normalizeLiveIngestSettings(undefined), settings);
		const events: boolean[] = [];
		source.listen(next => {
			events.push(next.relayReasoning);
			if (!next.relayReasoning) {
				settings.writeScopeValue(cfgLivePersonaDefinitions, undefined, "session");
				void source.refresh();
			}
		});
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: {}, defaultIngest: { relayReasoning: false } },
			"session",
		);
		await source.refresh();
		expect(events).toEqual([false, true]);
		expect(source.get().relayReasoning).toBe(true);
	});
	it("refreshes when the same instructions shadow a wider definition's ingest override", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: { voice: { instructions: "same", ingest: { relayReasoning: false } } } },
			"global",
		);
		settings.writeScopeValue(cfgLivePersona, "voice", "global");
		const source = new LiveIngestSettingsSource(await resolveLiveIngestSettings(settings), settings);
		const detach = source.attach();
		try {
			expect(source.get().relayReasoning).toBe(false);
			const changed = Promise.withResolvers<void>();
			source.listen(() => changed.resolve());
			settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{ personas: { voice: { instructions: "same" } } },
				"session",
			);
			await changed.promise;
			expect(source.get().relayReasoning).toBe(true);
		} finally {
			detach();
		}
	});
	it("notifies only for changed normalized records", async () => {
		const settings = Settings.isolated();
		const source = new LiveIngestSettingsSource(normalizeLiveIngestSettings(undefined), settings);
		const events: Array<[boolean, boolean]> = [];
		source.listen((next, previous) => events.push([previous.advisorNotes.blocker, next.advisorNotes.blocker]));
		await source.refresh();
		expect(events).toEqual([]);
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: {}, defaultIngest: { advisorNotes: { blocker: false } } },
			"project",
		);
		await source.refresh();
		expect(events).toEqual([[true, false]]);
		await source.refresh();
		expect(events).toEqual([[true, false]]);
	});
});
