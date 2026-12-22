/** Live voice definitions and selection are independent settings, each scoped to the caller. */
import { SETTINGS_FILE_SCOPES } from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { resolvePromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import type { Settings, SettingsScope } from "../config/settings";
import { codexLiveIngest, type LiveIngestPersonaSettings, normalizeLiveIngestSettings } from "./ingest-settings";
import codexInstructionsTemplate from "./prompts/codex-backend.md" with { type: "text" };
import liveInstructionsTemplate from "./prompts/live-instructions.md" with { type: "text" };
import { DEFAULT_LIVE_MODEL } from "./protocol";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "./settings";

export const DEFAULT_LIVE_PERSONA = "default";
export const CODEX_LIVE_PERSONA = "Codex";
export const defaultLiveInstructions: string = liveInstructionsTemplate;
const codexDefaults: LivePersonaDefinition = {
	instructions: codexInstructionsTemplate.trimEnd(),
	model: DEFAULT_LIVE_MODEL,
	voice: "maple",
};

export interface LivePersonaDefinition {
	/** Raw live-model instructions; may reference {{firstName}}/{{username}} for prompt.render. */
	instructions: string;
	ingest?: LiveIngestPersonaSettings;
	model?: string;
	voice?: string;
}

export type LivePersonaState = {
	personas: Record<string, LivePersonaDefinition>;
	/** The bundled default's instruction text is immutable; only its ingest can be customized. */
	defaultIngest?: LiveIngestPersonaSettings;
	codex?: LivePersonaDefinition;
};

function assertMutable(name: string): void {
	if (name.toLowerCase() === DEFAULT_LIVE_PERSONA)
		throw new Error("The default live persona is immutable. Clone it instead.");
}

export function validateCustomName(name: string): void {
	assertMutable(name);
	if (name === CODEX_LIVE_PERSONA) throw new Error("Codex is a reserved live persona");
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(?: \((?:migrated|copy)\)(?: [0-9]+)?)*$/.test(name)) {
		throw new Error(
			"Live persona names allow letters, numbers, '.', '_' or '-' and generated copy/migration suffixes",
		);
	}
}

function validateIngest(value: unknown, field: string): void {
	if (value === undefined) return;
	try {
		normalizeLiveIngestSettings(value);
	} catch (error) {
		throw new Error(`${field} ${error instanceof Error ? error.message : String(error)}`);
	}
}

function validateDefinition(value: unknown, field: string): void {
	if (
		!isRecord(value) ||
		typeof value.instructions !== "string" ||
		(value.model !== undefined && typeof value.model !== "string") ||
		(value.voice !== undefined && typeof value.voice !== "string")
	)
		throw new Error(`Invalid live persona: ${field}`);
	validateIngest(value.ingest, `${field}.ingest`);
}

export function validateLivePersonaState(value: unknown): LivePersonaState {
	if (!isRecord(value) || !isRecord(value.personas)) throw new Error("Invalid live persona definitions");
	for (const [name, definition] of Object.entries(value.personas)) {
		validateCustomName(name);
		validateDefinition(definition, `personas.${name}`);
	}
	if (value.codex !== undefined) validateDefinition(value.codex, "codex");
	validateIngest(value.defaultIngest, "defaultIngest");
	return value as LivePersonaState;
}

export function livePersonaLayer(settings: Settings, scope: SettingsScope): LivePersonaState {
	const value = settings.readScopeValue(cfgLivePersonaDefinitions, scope);
	return value === undefined ? { personas: {} } : validateLivePersonaState(value);
}

/** A narrower definition replaces the entire wider definition, including any optional fields. */
export function resolveLivePersonaState(settings: Settings, through?: SettingsScope): LivePersonaState {
	const state: LivePersonaState = { personas: {} };
	for (const scope of SETTINGS_FILE_SCOPES) {
		const layer = livePersonaLayer(settings, scope);
		Object.assign(state.personas, layer.personas);
		if (layer.codex) state.codex = layer.codex;
		if (layer.defaultIngest) state.defaultIngest = layer.defaultIngest;
		if (scope === through) break;
	}
	return state;
}

export function validatedLivePersonaName(name: string, state: LivePersonaState | undefined): string {
	return state &&
		(name === DEFAULT_LIVE_PERSONA || name === CODEX_LIVE_PERSONA || state.personas[name]?.instructions?.trim())
		? name
		: DEFAULT_LIVE_PERSONA;
}

export function resolveSelectedLivePersona(
	settings: Settings,
	scope?: SettingsScope,
): { state: LivePersonaState; active: string } {
	const state = resolveLivePersonaState(settings, scope);
	const name = scope
		? String(settings.resolveFileScopeValue(cfgLivePersona, scope).value)
		: cfgLivePersona.get(settings);
	const active = validatedLivePersonaName(name, state);
	if (active !== name)
		logger.warn("Selected live persona missing or empty; using the default live persona", { persona: name });
	return { state, active };
}

function codexDefinition(state: LivePersonaState): LivePersonaDefinition {
	const override = state.codex;
	return {
		instructions: override?.instructions.trim() ? override.instructions : codexDefaults.instructions,
		model: override?.model?.trim() || codexDefaults.model,
		voice: override?.voice?.trim() || codexDefaults.voice,
		...(override?.ingest === undefined ? {} : { ingest: override.ingest }),
	};
}

function definition(state: LivePersonaState, name: string): LivePersonaDefinition {
	if (name === DEFAULT_LIVE_PERSONA)
		return { instructions: defaultLiveInstructions, ...(state.defaultIngest && { ingest: state.defaultIngest }) };
	if (name === CODEX_LIVE_PERSONA) return codexDefinition(state);
	if (!Object.hasOwn(state.personas, name)) throw new Error(`Unknown live persona: ${name}`);
	return state.personas[name]!;
}

export interface LivePersonaItem extends LivePersonaDefinition {
	name: string;
	active: boolean;
	builtin: boolean;
	editableBuiltin?: boolean;
	ingest: LiveIngestPersonaSettings;
}

export interface LivePersonaData {
	items: LivePersonaItem[];
	active: string;
}

export interface LivePersonaFeature {
	/** No scope: the effective roster. Scoped editor: local customs plus the two built-ins. */
	data(scope?: SettingsScope): Promise<LivePersonaData>;
	use(name: string, scope?: SettingsScope, beforeWrite?: () => void): Promise<string>;
	inherit(scope: SettingsScope, beforeWrite?: () => void): Promise<string>;
	clone(source: string, name: string, scope?: SettingsScope): Promise<string>;
	edit(name: string, instructions: string, scope?: SettingsScope): Promise<string>;
	delete(name: string, scope?: SettingsScope): Promise<string>;
	/** Replace only the requested layer's definitions. Never activate a new definition. */
	saveAll(scope: SettingsScope, state: LivePersonaState): Promise<string>;
}

export function createLivePersonaFeature(settings: Settings): LivePersonaFeature {
	async function persist(scope: SettingsScope, mutate: () => void): Promise<void> {
		if (scope === "session") {
			mutate();
			await settings.saveSessionSettings();
			return;
		}
		const receipt = await settings.persistWithReceipt(mutate);
		if (receipt.status === "conflict")
			throw new Error("Live persona settings changed; reopen the editor before saving");
	}

	async function saveAll(scope: SettingsScope, state: LivePersonaState): Promise<string> {
		const names = Object.keys(state.personas);
		for (const name of names) {
			if (!state.personas[name]!.instructions.trim())
				throw new Error(`${name}: live persona instructions are empty`);
		}
		if (state.codex && !state.codex.instructions.trim()) throw new Error("Codex live persona instructions are empty");
		const value = names.length || state.codex || state.defaultIngest ? state : undefined;
		if (!Bun.deepEquals(settings.readScopeValue(cfgLivePersonaDefinitions, scope), value)) {
			await persist(scope, () => settings.writeScopeValue(cfgLivePersonaDefinitions, value, scope));
		}
		return `Saved ${names.length} live persona${names.length === 1 ? "" : "s"}.`;
	}
	return {
		saveAll,
		async data(scope) {
			const { state, active } = resolveSelectedLivePersona(settings, scope);
			const owned = scope ? livePersonaLayer(settings, scope) : state;
			const codex = codexDefinition(state);
			const customs = Object.entries(owned.personas)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([name, item]) => ({
					...item,
					name,
					active: name === active,
					builtin: false,
					ingest: normalizeLiveIngestSettings(item.ingest),
				}));
			return {
				active,
				items: [
					{
						name: DEFAULT_LIVE_PERSONA,
						instructions: defaultLiveInstructions,
						active: active === DEFAULT_LIVE_PERSONA,
						builtin: true,
						ingest: normalizeLiveIngestSettings(state.defaultIngest),
					},
					{
						...codex,
						name: CODEX_LIVE_PERSONA,
						active: active === CODEX_LIVE_PERSONA,
						builtin: true,
						editableBuiltin: true,
						ingest: codexLiveIngest(codex.ingest),
					},
					...customs,
				],
			};
		},
		async use(name, scope = "global", beforeWrite) {
			definition(resolveLivePersonaState(settings, scope), name);
			beforeWrite?.();
			await persist(scope, () =>
				settings.writeScopeValue(
					cfgLivePersona,
					name === DEFAULT_LIVE_PERSONA && scope === "global" ? undefined : name,
					scope,
				),
			);
			return `Live persona '${name}' selected in ${scope === "global" ? "user" : scope} scope.`;
		},
		async inherit(scope, beforeWrite) {
			beforeWrite?.();
			await persist(scope, () => settings.writeScopeValue(cfgLivePersona, undefined, scope));
			return resolveSelectedLivePersona(settings, scope).active;
		},
		async clone(source, name, scope = "global") {
			validateCustomName(name);
			const layer = livePersonaLayer(settings, scope);
			if (Object.hasOwn(layer.personas, name)) throw new Error(`Live persona already exists: ${name}`);
			const item = definition(resolveLivePersonaState(settings, scope), source);
			if (source === CODEX_LIVE_PERSONA) item.ingest = codexLiveIngest(item.ingest);
			layer.personas[name] = item;
			await saveAll(scope, layer);
			return `Cloned live persona '${source}' into '${name}'.`;
		},
		async edit(name, instructions, scope = "global") {
			assertMutable(name);
			const layer = livePersonaLayer(settings, scope);
			if (name === CODEX_LIVE_PERSONA)
				layer.codex = { ...codexDefinition(resolveLivePersonaState(settings, scope)), instructions };
			else layer.personas[name] = { ...definition(layer, name), instructions };
			await saveAll(scope, layer);
			return `Updated live persona '${name}'.`;
		},
		async delete(name, scope = "global") {
			if (name === CODEX_LIVE_PERSONA) throw new Error("Codex is a permanent live persona");
			assertMutable(name);
			const layer = livePersonaLayer(settings, scope);
			if (!Object.hasOwn(layer.personas, name)) throw new Error(`Unknown live persona: ${name}`);
			delete layer.personas[name];
			await saveAll(scope, layer);
			return `Deleted live persona '${name}'.`;
		},
	};
}

/** Profile metadata for the next call. Only the Codex built-in bypasses the client protocol wrapper. */
export function resolveLiveProfilePersona(
	settings: Settings,
): { name: string; definition: LivePersonaDefinition } | undefined {
	try {
		const { state, active } = resolveSelectedLivePersona(settings);
		return active === DEFAULT_LIVE_PERSONA ? undefined : { name: active, definition: definition(state, active) };
	} catch (error) {
		logger.warn("Live persona state unreadable; using default live instructions", { error: String(error) });
		return undefined;
	}
}

/** Preserve template variables for the controller's prompt.render call. */
export async function resolveLiveInstructions(settings: Settings, cwd?: string): Promise<string> {
	return (
		resolveLiveProfilePersona(settings)?.definition.instructions ??
		resolvePromptAsset("live/live-instructions.md", liveInstructionsTemplate, { cwd }).text
	);
}
