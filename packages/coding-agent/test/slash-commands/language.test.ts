import { beforeAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { cfgLanguage } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { findUnknownSlashCommand } from "@oh-my-pi/pi-coding-agent/modes/utils/unknown-slash-command";
import {
	buildTuiBuiltinSlashCommands,
	executeBuiltinSlashCommand,
	getTuiBuiltinReservedNames,
	lookupBuiltinSlashCommand,
	type TuiSlashCommandRuntime,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { ensureTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";

beforeAll(ensureTheme);

function setup(settings: Settings) {
	const previousLocale = getLocale();
	const release = bindEffects(settings);
	const statuses: string[] = [];
	const errors: string[] = [];
	const runtime = {
		draftDetached: true,
		ctx: {
			settings,
			showStatus: (message: string) => statuses.push(message),
			showError: (message: string) => errors.push(message),
		},
	} as unknown as TuiSlashCommandRuntime;
	const provider = () => new CombinedAutocompleteProvider([...buildTuiBuiltinSlashCommands(runtime)], process.cwd());
	return {
		statuses,
		errors,
		provider,
		run: (text: string) => executeBuiltinSlashCommand(text, runtime),
		suggest: (text: string) => provider().getSuggestions([text], 0, text.length),
		dispose() {
			release();
			setLocale(previousLocale);
		},
	};
}

describe("/language and /idioma", () => {
	it("lists only the current spelling and executes the selected completion", async () => {
		const harness = setup(Settings.isolated());
		try {
			for (const [locale, visible, search] of [
				["en", "language", ["idioma", "sprache"]],
				["es", "idioma", ["language", "SprACHe"]],
			] as const) {
				setLocale(locale);
				const provider = harness.provider();
				const names = (await provider.getSuggestions(["/"], 0, 1))?.items.map(item => item.value);
				expect(names?.filter(name => ["language", "idioma", "sprache"].includes(name))).toEqual([visible]);
				for (const tag of search) {
					const input = `/${tag}`;
					const result = await provider.getSuggestions([input], 0, input.length);
					expect(provider.trySyncSlashCompletion(input)?.items.map(item => item.value)).toEqual(
						result?.items.map(item => item.value),
					);
					const item = result?.items[0];
					expect(item?.value).toBe(visible);
					expect(Bun.stripANSI(item?.label ?? "").split(" ")[0]).toBe(visible);
					expect(item?.descriptionMatch).toBeUndefined();
					const completion = provider.applyCompletion([input], 0, input.length, item!, result!.prefix);
					expect(completion.lines).toEqual([`/${visible} `]);
					expect(await harness.run(completion.lines[0]!)).toBe(true);
					expect(harness.statuses.at(-1)).toStartWith(
						locale === "en" ? "Current language: English" : "Idioma actual: Español",
					);
				}
			}
		} finally {
			harness.dispose();
		}
	});

	it("completes arguments for the canonical ID and the currently invocable local spelling", async () => {
		const harness = setup(Settings.isolated());
		try {
			for (const locale of ["en", "es"] as const) {
				setLocale(locale);
				for (const alias of locale === "en" ? ["language"] : ["language", "idioma"]) {
					const available = await harness.suggest(`/${alias} `);
					expect(available?.items.map(item => [item.value, item.label])).toEqual([
						["en", "English"],
						["es", "Español"],
					]);
					expect((await harness.suggest(`/${alias} INGLE`))?.items.map(item => item.value)).toEqual(["en"]);
					expect((await harness.suggest(`/${alias} espAñ`))?.items.map(item => item.value)).toEqual(["es"]);
				}
			}
		} finally {
			harness.dispose();
		}
	});

	it("keeps tags out of dispatch, reserved names and headless lookup", async () => {
		const harness = setup(Settings.isolated());
		try {
			expect(await harness.run("/idioma es")).toBe(false);
			expect(await harness.run("/Sprache es")).toBe(false);
			expect(await harness.suggest("/idioma esp")).toBeNull();
			expect(getTuiBuiltinReservedNames().has("idioma")).toBe(false);
			expect(findUnknownSlashCommand("/idioma", getTuiBuiltinReservedNames())?.name).toBe("idioma");
			expect(await harness.run("/language eSPaNoL")).toBe(true);
			expect(getLocale()).toBe("es");
			expect(getTuiBuiltinReservedNames().has("idioma")).toBe(true);
			expect(getTuiBuiltinReservedNames().has("IDIOMA")).toBe(false);
			expect(await harness.run("/IDIOMA INGLÉS")).toBe(false);
			expect(lookupBuiltinSlashCommand("idioma")).toBeUndefined();
			expect(lookupBuiltinSlashCommand("language")?.name).toBe("language");
			expect(findUnknownSlashCommand("/languag", getTuiBuiltinReservedNames())?.suggestion).toBe("idioma");
			expect(await harness.run("/idioma INGLÉS")).toBe(true);
			expect(getLocale()).toBe("en");
		} finally {
			harness.dispose();
		}
	});

	it("uses the same persisted language setting as Settings", async () => {
		using temp = TempDir.createSync("@npi-language-");
		const options = { cwd: temp.path(), agentDir: temp.join("agent") };
		const harness = setup(await Settings.loadIsolated(options));
		try {
			await harness.run("/language es");
			expect(getLocale()).toBe("es");
			expect(cfgLanguage.get(await Settings.loadReadOnly(options))).toBe("es");
			await harness.run("/language English");
			expect(getLocale()).toBe("en");
			expect(cfgLanguage.get(await Settings.loadReadOnly(options))).toBe("en");
		} finally {
			harness.dispose();
		}
	});

	it("persists a session override instead of rewriting a project's language", async () => {
		using temp = TempDir.createSync("@npi-language-");
		const options = { cwd: temp.path(), agentDir: temp.join("agent") };
		const settings = await Settings.loadIsolated(options);
		settings.writeScopeValue(cfgLanguage, "es", "project");
		await settings.flush();
		const sessionFile = temp.join("session.jsonl");
		await settings.attachSessionFile(sessionFile);
		const harness = setup(settings);
		try {
			expect(getLocale()).toBe("es");
			await harness.run("/language en");
			expect(getLocale()).toBe("en");
			const reloaded = await Settings.loadIsolated(options);
			expect(cfgLanguage.get(reloaded)).toBe("es");
			await reloaded.attachSessionFile(sessionFile);
			expect(cfgLanguage.get(reloaded)).toBe("en");
		} finally {
			harness.dispose();
		}
	});
	it("reports the current language or an unknown language with the valid choices without writing", async () => {
		const settings = Settings.isolated();
		const harness = setup(settings);
		try {
			expect(await harness.run("/language")).toBe(true);
			expect(harness.statuses).toEqual([
				"Current language: English. Choices: English / Inglés (en), Español / Spanish (es).",
			]);
			expect(await harness.run("/language Klingon")).toBe(true);
			expect(harness.errors).toEqual([
				"Unknown language: Klingon. Choose from: English / Inglés (en), Español / Spanish (es).",
			]);
			expect(cfgLanguage.provenance(settings)).toBe("default");
			expect(getLocale()).toBe("en");
		} finally {
			harness.dispose();
		}
	});
});
