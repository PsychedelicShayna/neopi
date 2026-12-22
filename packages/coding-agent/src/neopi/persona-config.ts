/**
 * `/persona` command surface shared by the TUI and text (ACP/RPC) modes, plus
 * the doc conversion for the fullscreen persona editor, which also edits live
 * voice personas for `/live configure`.
 */
import type { PersonaConfigDoc, PersonaConfigEntry } from "@oh-my-pi/pi-tui/overlays/persona-config";
import { SETTINGS_FILE_SCOPES } from "@oh-my-pi/pi-tui/overlays/settings-defs";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { cfgPersonality } from "../session/settings";
import type { Settings, SettingsScope } from "../config/settings";
import { liveIngestSettingsFromFields, liveIngestSourceFields } from "../live/ingest-settings";
import {
	CODEX_LIVE_PERSONA,
	createLivePersonaFeature,
	DEFAULT_LIVE_PERSONA,
	defaultLiveInstructions,
	type LivePersonaDefinition,
	livePersonaLayer,
	type LivePersonaData,
} from "../live/personas";
import { cfgLivePersona } from "../live/settings";
import type { AgentSession } from "../session/agent-session";
import {
	type PersonaDefinition,
	type PersonaDefinitionScope,
	type PersonaHost,
	type PersonaLocation,
	type PersonaScopeOptions,
	type PersonaUi,
	parsePersonaDefinition,
	personaFeature,
	sessionPersonaLocation,
} from "./persona";

/** Editor variant: system-prompt personas, or live voice personas (`/live configure`). */
export type PersonaScope = "persona" | "live";

/** Pinned settings owner for both live definitions and the independent selection. */
export interface LivePersonaSelectionScope {
	settings: Settings;
	scope: SettingsScope;
}

export const PERSONA_USAGE =
	"Usage: /persona [set <name>|off|list|show <name>|status|clone <source> <name>|delete <name>]";

export const PERSONA_SUBCOMMANDS = [
	{ name: "set", description: "Switch to a persona", usage: "<name>" },
	{ name: "off", description: "Stop using a persona" },
	{ name: "list", description: "List personas; * marks the active one" },
	{ name: "show", description: "Print a persona's definition", usage: "<name>" },
	{ name: "status", description: "Show the active persona" },
	{ name: "clone", description: "Copy a persona under a new name", usage: "<source> <name>" },
	{ name: "delete", description: "Delete a persona", usage: "<name>" },
] as const;

/** A persona name offered by autocomplete. */
export interface PersonaNameItem {
	name: string;
	description: string;
	active: boolean;
}

function firstLine(text: string): string {
	const line = text.trim().split("\n", 1)[0] ?? "";
	return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

/** Effective system-prompt personas for completion; `location` marks the session's active persona. */
export async function personaNameItems(location: PersonaLocation | undefined): Promise<PersonaNameItem[]> {
	const data = await personaFeature().data(location?.sessionId ?? "", location);
	return data.items.map(item => ({
		name: item.name,
		description: `${item.definition.mode} · ${item.definition.source.kind === "file" ? item.definition.source.path : firstLine(item.definition.source.content)}`,
		active: item.active,
	}));
}

export interface ParsedPersonaCommand {
	verb: string;
	args: string[];
}

export function parsePersonaCommand(input: string): ParsedPersonaCommand {
	const [verb = "", ...args] = input.trim().match(/\S+(?: \((?:copy|migrated)\)(?: [0-9]+(?=\s|$))?)*/g) ?? [];
	// Quoting a numeric clone target distinguishes it from a suffix on the source.
	if (verb.toLowerCase() === "clone" && args[1]) args[1] = args[1].replace(/^"(\d+)"$/, "$1");
	return { verb: verb.toLowerCase(), args };
}

/**
 * Run a non-menu persona subcommand. Returns the message to show, or
 * `undefined` when the verb/arguments do not form a command (caller shows usage).
 */
export async function runPersonaCommand(command: ParsedPersonaCommand, host: PersonaHost): Promise<string | undefined> {
	const { verb, args } = command;
	const [first, second] = args;
	const personas = personaFeature();
	switch (verb) {
		case "set":
			return first ? personas.use(first, host) : undefined;
		case "off":
			return personas.off(host);
		case "list":
			return personas.list(host.sessionId, host);
		case "show":
			return first ? personas.show(first, host) : undefined;
		case "":
		case "status":
			return personas.status(host.sessionId, host);
		case "clone":
			return first && second ? personas.clone(first, second, host) : undefined;
		case "delete":
			return first ? personas.delete(first, host) : undefined;
		default:
			return undefined;
	}
}

function entry(fields: Partial<PersonaConfigEntry> & { name: string }): PersonaConfigEntry {
	return {
		mode: "replace",
		sourceKind: "inline",
		content: "",
		path: "",
		literal: "",
		inheritToTasks: false,
		...fields,
	};
}

/** Even an unresolved selection can become active when a copy binds its name. */
export function reservedPersonaSelections(settings: Settings, variant: "live" | "personality"): string[] {
	const setting = variant === "live" ? cfgLivePersona : cfgPersonality;
	const names = [setting.get(settings)];
	for (const scope of SETTINGS_FILE_SCOPES) {
		const name = settings.readScopeValue(setting, scope);
		if (typeof name === "string") names.push(name);
	}
	return names;
}

function liveDefinitionSnapshot(data: LivePersonaData) {
	return data.items.map(({ active: _active, ...definition }) => definition);
}

/**
 * Build the editor's doc. System-prompt personas list only `definitions.scope`
 * (default global); a selection resolving to another scope is previewed with
 * `inheritSelection`, so saving this scope leaves it alone.
 */
export async function loadPersonaConfigDoc(
	scope: PersonaScope,
	sessionId: string,
	selection?: LivePersonaSelectionScope,
	definitions?: PersonaScopeOptions,
): Promise<PersonaConfigDoc> {
	if (scope === "live") {
		if (!selection) throw new Error("Live persona editor requires a settings scope");
		const { settings, scope: target } = selection;
		const data = await createLivePersonaFeature(settings).data(target);
		return {
			entries: data.items.map(item =>
				entry({
					name: item.name,
					originalName: item.builtin ? undefined : item.name,
					builtin: item.builtin || undefined,
					editableBuiltin: item.editableBuiltin,
					liveModel: item.model,
					liveVoice: item.voice,
					content: item.instructions,
					sources: liveIngestSourceFields(item.ingest),
					sourcesRaw: structuredClone(item.ingest),
				}),
			),
			active: data.active === DEFAULT_LIVE_PERSONA ? undefined : data.active,
			liveDefinitionSnapshot: liveDefinitionSnapshot(data),
			inheritSelection: settings.readScopeValue(cfgLivePersona, target) === undefined ? true : undefined,
		};
	}
	const definitionScope = definitions?.scope ?? "global";
	const data = await personaFeature().data(sessionId, { ...definitions, scope: definitionScope });
	return {
		entries: data.items.map(item => {
			const { definition } = item;
			return entry({
				name: item.name,
				originalName: item.name,
				mode: definition.mode,
				sourceKind: definition.source.kind,
				content: definition.source.kind === "inline" ? definition.source.content : "",
				path: definition.source.kind === "file" ? definition.source.path : "",
				literal: definition.literal ?? "",
				inheritToTasks: definition.inheritToTasks === true,
			});
		}),
		active: data.activeScope ? data.active : undefined,
		reservedSelections: data.reservedSelections,
		...(data.active && !data.items.some(item => item.active) ? { inheritSelection: true as const } : {}),
		definitionSnapshot: Object.fromEntries(data.items.map(item => [item.name, item.definition])),
		storeDestination: data.storeDestination,
	};
}

/**
 * Persist the editor's doc. For live personas, definitions are saved and, with a
 * `selection`, a changed active entry is written to `live.persona` in that scope;
 * an unchanged selection writes nothing, so saving never pins an inherited value.
 * System-prompt personas replace `definitionScope`'s definitions (default
 * global). The session's selection is kept, following renames and deletions
 * of its definition, unless the doc marks an explicit selection change.
 */
export async function savePersonaConfigDoc(
	scope: PersonaScope,
	doc: PersonaConfigDoc,
	host: PersonaHost,
	selection?: LivePersonaSelectionScope,
	beforeSelectionWrite?: () => void,
	definitionScope: PersonaDefinitionScope = "global",
): Promise<string> {
	if (scope === "live") {
		if (!selection) throw new Error("Live persona editor requires a settings scope");
		const { settings, scope: target } = selection;
		const live = createLivePersonaFeature(settings);
		// A selection-only save has no definition write to detect a stale roster.
		if (target !== "session" && doc.liveDefinitionSnapshot) await settings.recheckSettingsFiles();
		const current = await live.data(target);
		beforeSelectionWrite?.();
		if (doc.liveDefinitionSnapshot && !Bun.deepEquals(doc.liveDefinitionSnapshot, liveDefinitionSnapshot(current))) {
			throw new Error("Live persona definitions changed; reopen the editor before saving");
		}
		const layer = livePersonaLayer(settings, target);
		const personas: Record<string, LivePersonaDefinition> = {};
		const originals = new Map(current.items.map(item => [item.name, item]));
		const selected = reservedPersonaSelections(settings, "live");
		for (const item of doc.entries) {
			if ((item.scopedCopy || item.originalName) && !originals.has(item.name) && selected.includes(item.name)) {
				throw new Error(t("overlaysModel.personaConfig.selectionConflict"));
			}
			if (Object.hasOwn(personas, item.name)) throw new Error(`Duplicate live persona: ${item.name}`);
			const ingest = liveIngestSettingsFromFields(item.sources, item.sourcesRaw);
			// Keep the raw form of untouched entries. In particular, never pin inherited built-ins.
			const previous = originals.get(item.name);
			if (
				previous &&
				previous.instructions === item.content &&
				previous.model === item.liveModel &&
				previous.voice === item.liveVoice &&
				Bun.deepEquals(previous.ingest, ingest)
			) {
				if (item.builtin) continue;
				personas[item.name] = layer.personas[item.name]!;
				continue;
			}
			const definition: LivePersonaDefinition = { instructions: item.content, ingest };
			if (item.liveModel?.trim()) definition.model = item.liveModel.trim();
			if (item.liveVoice?.trim()) definition.voice = item.liveVoice.trim();
			if (item.name === CODEX_LIVE_PERSONA && item.editableBuiltin) layer.codex = definition;
			else if (item.builtin) layer.defaultIngest = ingest;
			else {
				personas[item.name] = definition;
			}
		}
		layer.personas = personas;
		const saved = await live.saveAll(target, layer);
		beforeSelectionWrite?.();
		if (!doc.selectionChanged || doc.inheritSelection) return saved;
		return `${saved} ${await live.use(doc.active ?? DEFAULT_LIVE_PERSONA, target, beforeSelectionWrite)}`;
	}
	const personas: Record<string, PersonaDefinition> = {};
	const renames = new Map<string, string>();
	for (const item of doc.entries) {
		personas[item.name] = parsePersonaDefinition(
			item.mode,
			item.sourceKind,
			item.sourceKind === "inline" ? item.content : item.path,
			item.mode === "literal-substitute" ? item.literal : undefined,
			item.inheritToTasks,
		);
		if (item.originalName && item.originalName !== item.name) renames.set(item.originalName, item.name);
	}
	const saved = await personaFeature().saveAll(personas, renames, doc.active, host, {
		scope: definitionScope,
		keepSelection: doc.selectionChanged !== true,
		storeDestination: doc.storeDestination,
		expectedDefinitions: doc.definitionSnapshot,
		copyNames: new Set(doc.entries.filter(item => item.scopedCopy && !item.originalName).map(item => item.name)),
		beforeWrite: beforeSelectionWrite,
	});
	doc.definitionSnapshot = personas;
	return saved;
}

/** Content a new entry starts from in the editor. */
export function newPersonaContent(scope: PersonaScope): string {
	return scope === "live" ? defaultLiveInstructions : "";
}

/** Persona capabilities of a live session; `ui` is present only in the TUI. */
export function sessionPersonaHost(session: AgentSession, ui?: PersonaUi): PersonaHost {
	return {
		...sessionPersonaLocation(session.sessionManager),
		ui,
		invalidatePromptCache: () => session.invalidatePromptCache(),
		appendEntry: (customType, data) => {
			session.sessionManager.appendCustomEntry(customType, data);
		},
	};
}
