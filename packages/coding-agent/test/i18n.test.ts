import { afterEach, describe, expect, test, vi } from "bun:test";
import { cfgLiveDelegationTiming } from "../src/live/settings";
import * as i18n from "@oh-my-pi/pi-utils/i18n";
import { getCatalog, getLocale, setLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeErrorLine } from "@oh-my-pi/pi-tui/chrome/error-block";
import { divider, row } from "@oh-my-pi/pi-tui/chrome/overlay-box";
import { isNativeRendering, setNativeRendering } from "@oh-my-pi/pi-tui/native/state";
import {
	getAllSettingDefs,
	getSettingDef,
	localizeSettingOption,
	type SettingsDisplayEntry,
} from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { getSettingsListTheme, initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { provenanceGlyph } from "@oh-my-pi/pi-tui/theme/provenance";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { ImageProtocol, setTerminalImageProtocol, TERMINAL } from "@oh-my-pi/pi-tui/terminal-capabilities";
import { replaceTabs, visibleWidth, wrapTextWithAnsi } from "@oh-my-pi/pi-tui/utils";
import { cfgAdvisorEnabled } from "../src/advisor/settings";
import { cfgAutolearnEnabled } from "../src/autolearn/settings";
import { cfgEffortPolicyMode } from "../src/config/effort-policy";
import { lookup } from "../src/config/registry";
import { createSettingsHost } from "../src/config/settings-ui";
import { Settings } from "../src/config/settings";
import { createPluginSettingsHost } from "../src/extensibility/plugins/settings-host";
import { cfgMemoryBackend } from "../src/memory-backend/settings";
import { cfgComposerPredictions, cfgLanguage, cfgTuiVimMode } from "../src/modes/settings";
import { cfgPlanAutosave, cfgPlanEnabled } from "../src/plan-mode/settings";
import { cfgDefaultThinkingLevel, cfgRetryUsageAwareFallback } from "../src/session/settings";

afterEach(() => {
	vi.restoreAllMocks();
	setLocale("en");
});

// Real overrides and fallbacks exercise the localized environment notes too.
const DESCRIPTION_ENV = {
	HINDSIGHT_API_TOKEN: "test-token",
	HINDSIGHT_API_URL: "http://localhost:8888",
	HINDSIGHT_AUTO_RECALL: "true",
	HINDSIGHT_AUTO_RETAIN: "true",
	HINDSIGHT_BANK_ID: "test-bank",
	HINDSIGHT_RETAIN_MODE: "full-session",
	HINDSIGHT_SCOPING: "global",
	MNEMOPI_EMBEDDING_INPUT_TYPE: "true",
	MNEMOPI_EMBEDDING_MODEL: "test-model",
	PI_AUTO_QA: "true",
	PI_EDIT_FUZZY: "true",
	PI_EDIT_FUZZY_THRESHOLD: "0.9",
	PI_EDIT_VARIANT: "patch",
	PI_INTENT_TRACING: "true",
	PI_JS: "true",
	PI_MAX_FPS: "30",
	PI_MOTION: "reduced",
	PI_MUSE_STORE_RESPONSES: "true",
	PI_NO_THINKING_LOOP_GUARD: "1",
	PI_PY: "true",
	PI_SPINNER_INTERVAL: "100",
	PI_SPOTLIGHT_EXPERIMENT: "true",
	PI_TINY_DEVICE: "cpu",
	PI_TINY_DTYPE: "q4",
	SEARXNG_ENDPOINT: "http://localhost:8889",
};

function withDescriptionEnv(run: () => void): void {
	const saved = Object.entries(DESCRIPTION_ENV).map(([key, value]) => {
		const original = process.env[key];
		process.env[key] = value;
		return { key, original };
	});
	try {
		run();
	} finally {
		for (const { key, original } of saved) {
			if (original === undefined) delete process.env[key];
			else process.env[key] = original;
		}
	}
}

function expectedHelp(description: string, warning?: string): string[] {
	const width = 80 - 4 - 4; // Frame and help insets.
	return [
		...(warning ? wrapTextWithAnsi(replaceTabs(`${theme.symbol("status.warning")} ${warning}`), width) : []),
		...(description ? wrapTextWithAnsi(replaceTabs(description), width) : []),
	].map(line => Bun.stripANSI(line).trimEnd());
}

function expectEnvironmentNote(entry: SettingsDisplayEntry, description: string): void {
	const setting = lookup(entry.path);
	if (setting?.envName && !setting.definition.globalOnly) {
		const note = entry.descriptionSuffix?.() ?? "";
		expect(DESCRIPTION_ENV, entry.path).toHaveProperty(setting.envName);
		expect(note, entry.path).toContain(setting.envName);
		expect(description, entry.path).toEndWith(note);
	}
}

function settingsWithVisibleGates(backend: "hindsight" | "mnemopi"): Settings {
	const settings = Settings.isolated();
	cfgMemoryBackend.set(settings, backend);
	cfgAdvisorEnabled.set(settings, true);
	cfgAutolearnEnabled.set(settings, true);
	cfgComposerPredictions.set(settings, true);
	cfgTuiVimMode.set(settings, true);
	cfgDefaultThinkingLevel.set(settings, "auto");
	cfgEffortPolicyMode.set(settings, "legacy");
	cfgRetryUsageAwareFallback.set(settings, true);
	cfgPlanEnabled.set(settings, true);
	cfgPlanAutosave.set(settings, true);
	cfgLiveDelegationTiming.set(settings, "after-speech");
	return settings;
}

describe("localization catalogs", () => {
	test("defaults to English and resolves bundled catalogs", () => {
		expect(getLocale()).toBe("en");
		expect(cfgLanguage.default).toBe("en");
		expect(cfgLanguage.enumValues).toEqual(["en", "es"]);
		expect(t("composer.placeholder")).toBe("Write a message…");
		expect(t("es", "composer.placeholder")).toBe("Escribe un mensaje…");
	});

	test("falls back to English and preserves unknown keys", () => {
		expect(getCatalog("es")["composer.placeholder"]).toBe("Escribe un mensaje…");
		expect(t("es", "settings.language.description")).toBe("Language used for translated interface text");
		expect(t("es", "composer.missing")).toBe("composer.missing");
	});

	test("interpolates provided values and leaves missing placeholders intact", () => {
		expect(t("unknown {name} {missing}", { name: "Ada" })).toBe("unknown Ada {missing}");
	});

	test("changes the active catalog for interface consumers", () => {
		setLocale("es");
		expect(getLocale()).toBe("es");
		expect(t("composer.placeholder")).toBe("Escribe un mensaje…");
	});

	test("updates cached setting labels when the language changes without changing the setting path", () => {
		const entries: SettingsDisplayEntry[] = [
			{
				path: "language",
				type: "enum",
				defaultValue: "en",
				ui: { tab: "interaction", label: "Language", description: "Language used for translated interface text" },
			},
		];
		expect(getSettingDef(entries, "language")?.label).toBe("Language");
		setLocale("es");
		expect(getSettingDef(entries, "language")?.label).toBe("Idioma");
		setLocale("en");
		expect(getSettingDef(entries, "language")?.label).toBe("Language");
	});

	test("preserves the host's current English copy when a setting has no Spanish translation", () => {
		const entries: SettingsDisplayEntry[] = [
			{
				path: "git.enabled",
				type: "boolean",
				defaultValue: true,
				ui: { tab: "interaction", label: "Git integration", description: "Current host description" },
			},
		];
		setLocale("es");
		const spanish = i18n.getCatalogOverrides("es");
		const {
			"settings.setting.git.enabled.label": _label,
			"settings.setting.git.enabled.description": _description,
			...withoutGit
		} = spanish;
		vi.spyOn(i18n, "getCatalogOverrides").mockReturnValue(withoutGit);
		expect(getSettingDef(entries, "git.enabled")).toMatchObject({
			label: "Git integration",
			description: "Current host description",
		});
	});

	test("explains early file reads in English and Spanish without changing the switch", () => {
		const path = "tools.speculativeExecution.enabled";
		const { entries } = createSettingsHost();
		const english = getSettingDef(entries, path);
		expect(english?.description).toContain(
			"An auto-approved read of a local text file like notes.txt can start while the call streams",
		);
		expect(english?.description).toContain("Code outlines may download grammars");

		setLocale("es");
		const spanish = getSettingDef(entries, path);
		expect(spanish?.description).toContain("Leer un texto local (p. ej. notes.txt) con aprobación automática");
		expect(spanish?.description).toContain("Cancelar puede desperdiciar trabajo");
		expect(spanish?.description).toContain("Un esquema puede descargar una gramática");
		expect(spanish).toMatchObject({ path, type: "boolean", defaultValue: false });
	});

	test("translates the hard mixture budget without making it editable", () => {
		const path = "moa.hard_budget_usd";
		setLocale("es");
		const { entries } = createSettingsHost();
		expect(entries.some(entry => entry.path === path)).toBe(true);
		expect(i18n.getCatalogOverrides()[`settings.setting.${path}.description`]).toContain("gasto");
		expect(getSettingDef(entries, path)).toBeUndefined();
	});

	test("explains that disabling cache requests does not prevent providers from caching", () => {
		const path = "providers.cacheRetention";
		const { entries } = createSettingsHost();
		const english = getSettingDef(entries, path);
		expect(
			english?.type === "submenu" && english.options.find(option => option.value === "none")?.description,
		).toContain("Providers may still cache automatically");

		setLocale("es");
		const spanish = getSettingDef(entries, path);
		expect(
			spanish?.type === "submenu" && spanish.options.find(option => option.value === "none")?.description,
		).toContain("Los proveedores aún pueden usar caché automáticamente");
	});

	test("fits visible Settings help and warnings at 80×24 and guards flat-row copy in both locales", async () => {
		await initTheme(false);
		// Flat row geometry didn't change with the help panel; these measured
		// Spanish label/value exceptions must not grow at 80 columns.
		const inheritedFlatRowCells: Record<string, number> = {
			"es: advisor.delivery.nit": 80,
			"es: chronicler.capture.drainMs": 84,
			"es: chronicler.capture.readPageSize": 78,
			"es: chronicler.capture.sleepPollMs": 76,
			"es: chronicler.capture.streamStallMs": 88,
			"es: chronicler.capture.unseenFlushChars": 79,
			"es: chronicler.index.overviewHopShare": 83,
			"es: chronicler.index.slugChars": 77,
			"es: chronicler.index.summaryResponseMultiplier": 81,
			"es: chronicler.recall.adjacentShare": 80,
			"es: chronicler.recall.labelShare": 80,
			"es: chronicler.recall.responseTokensPerCandidate": 77,
			"es: claudeResets.autoRedeem5h": 83,
			"es: claudeResets.autoRedeemFable": 76,
			"es: claudeResets.autoRedeemWeekly": 87,
			"es: codexResets.autoRedeemWeekly": 78,
			"es: model.loopGuard.toolCallReminder": 83,
			"es: models.catalogProviderStalenessMinutes": 82,
			"es: models.catalogRefreshCycleMinutes": 79,
			"es: snapcompact.shape": 80,
			"es: speech.voice": 81,
			"es: stt.wake.speechSensitivity": 80,
		};
		const overflow: string[] = [];
		const rowWidth = 80 - 4 - 1; // Frame and list scrollbar.
		const { cursor, warningMark } = getSettingsListTheme();
		const terminalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		const imageProtocol = TERMINAL.imageProtocol;
		const native = isNativeRendering();
		try {
			Object.defineProperty(process.stdout, "rows", { configurable: true, value: 24 });
			// These capabilities gate display; the fixture still makes ANSI captures.
			Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
			setTerminalImageProtocol(ImageProtocol.Sixel);
			setNativeRendering(true);
			withDescriptionEnv(() => {
				for (const locale of i18n.LOCALES) {
					setLocale(locale);
					const tested = new Set<string>();
					const projected = new Set<string>();
					for (const backend of ["hindsight", "mnemopi"] as const) {
						const host = createSettingsHost(settingsWithVisibleGates(backend));
						const selector = new SettingsSelectorComponent(
							{
								settings: host,
								plugins: createPluginSettingsHost(process.cwd()),
								availableThinkingLevels: [],
								thinkingLevel: undefined,
								availableThemes: ["dark", "light"],
								providers: [],
							},
							{ onChange: () => {}, onCancel: () => {} },
						);
						const defs = new Map(getAllSettingDefs(host.entries).map(def => [def.path, def]));
						const rule = Bun.stripANSI(divider(80));
						const spacer = Bun.stripANSI(row("", 80));
						const preview = Bun.stripANSI(row(t("settings.selector.preview"), 80));
						try {
							for (const entry of host.entries) {
								const def = defs.get(entry.path);
								if (!def) continue;
								projected.add(def.path);
								if (tested.has(def.path) || def.condition?.() === false) continue;
								tested.add(def.path);
								const { warning, description } = def;
								const rowId = `${locale}: ${def.path}`;
								expectEnvironmentNote(entry, description);
								const help = expectedHelp(description, warning);
								selector.handleNativeEvent({ type: "action", key: "", act: "page", value: def.tab, mods: [] });
								selector.handleNativeEvent({ type: "select", key: "", item: def.path });
								expect(selector.navigationSnapshot(), rowId).toMatchObject({ list: { selectedId: def.path } });
								const screen = selector.render(80).map(Bun.stripANSI);
								const footer = screen.lastIndexOf(rule);
								const end = screen[footer - 2] === preview ? footer - 3 : footer;
								// Five live help rows at this size, preceded by a blank separator.
								// Compare the exact band, including order, duplicates and padding.
								const rows = 5;
								expect(screen[end - rows - 1], rowId).toBe(spacer);
								const border = theme.boxRound.vertical.length;
								const rendered = screen
									.slice(end - rows, end)
									.map(line => line.slice(border + 3, -border - 1).trimEnd());
								expect(rendered, rowId).toEqual([...help, ...Array(Math.max(0, rows - help.length)).fill("")]);

								// Free text and multi-select summaries have no bounded longest value.
								let values: readonly string[];
								if (def.type === "boolean") {
									values =
										locale === "en"
											? ["true", "false"]
											: [t("settings.selector.boolean.true"), t("settings.selector.boolean.false")];
								} else if (def.type === "enum") {
									values = def.values.map(
										value => localizeSettingOption(def.path, { value, label: value }).label,
									);
								} else if (def.type === "submenu") {
									values = def.options.map(option => (locale === "en" ? option.value : option.label));
								} else {
									continue;
								}
								const mark = warning && warningMark ? ` ${warningMark}` : "";
								const provenance = def.provenance ? ` ${provenanceGlyph(def.provenance, "unicode")}` : "";
								const cells =
									visibleWidth(cursor + def.label + provenance + mark + "  ") +
									Math.max(0, ...values.map(visibleWidth));
								if (cells > (inheritedFlatRowCells[rowId] ?? rowWidth))
									overflow.push(`${rowId} (${cells} flat-row cells)`);
							}
						} finally {
							selector.dispose();
						}
					}
					expect(
						[...projected].filter(path => !tested.has(path)),
						`${locale}: unexercised conditions`,
					).toEqual([]);
				}
			});
		} finally {
			setNativeRendering(native);
			setTerminalImageProtocol(imageProtocol);
			Object.defineProperty(process, "platform", platform);
			if (terminalRows) Object.defineProperty(process.stdout, "rows", terminalRows);
			else Reflect.deleteProperty(process.stdout, "rows");
		}
		expect(overflow).toEqual([]);
	});

	test("keeps copy-only Settings definitions within the 80-column prose budget", async () => {
		await initTheme(false);
		withDescriptionEnv(() => {
			for (const locale of i18n.LOCALES) {
				setLocale(locale);
				const { entries } = createSettingsHost(Settings.isolated());
				const projected = new Set(getAllSettingDefs(entries).map(def => def.path));
				const overrides = i18n.getCatalogOverrides(locale);
				for (const entry of entries) {
					if (!entry.ui || projected.has(entry.path)) continue;
					const key = `settings.setting.${entry.path}.description`;
					const description =
						(locale !== "en" && overrides[key] ? t(key, entry.descriptionValues) : entry.ui.description) +
						(entry.descriptionSuffix?.() ?? "");
					const warning = overrides[`settings.setting.${entry.path}.warning`] ?? entry.ui.warning;
					expectEnvironmentNote(entry, description);
					expect(expectedHelp(description, warning).length, `${locale}: ${entry.path}`).toBeLessThanOrEqual(3);
				}
			}
		});
	});

	test("localizes the empty error fallback without translating provider error text", () => {
		setLocale("es");
		expect(sanitizeErrorLine("  ")).toBe("Error desconocido");
		expect(sanitizeErrorLine("Provider timeout 42")).toBe("Provider timeout 42");
	});
});
