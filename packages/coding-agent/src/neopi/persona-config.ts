/**
 * `/persona` command surface shared by the TUI and text (ACP/RPC) modes, plus
 * the doc conversion for the fullscreen persona editor, which also edits live
 * voice personas for `/live configure`.
 */
import type { PersonaConfigDoc, PersonaConfigEntry } from "@oh-my-pi/pi-tui/overlays/persona-config";
import type { Settings, SettingsScope } from "../config/settings";
import {
	liveIngestSettingsFromFields,
	liveIngestSourceFields,
	type LiveIngestPersonaSettings,
} from "../live/ingest-settings";
import {
	CODEX_LIVE_PERSONA,
	createLivePersonaFeature,
	DEFAULT_LIVE_PERSONA,
	defaultLiveInstructions,
	type LivePersonaDefinition,
} from "../live/personas";
import type { AgentSession } from "../session/agent-session";
import {
	type PersonaDefinition,
	type PersonaDefinitionScope,
	type PersonaHost,
	type PersonaLocation,
	type PersonaScopeOptions,
	type PersonaUi,
	parsePersonaDefinition,
	personaFileDraftPath,
	personaFeature,
	sessionPersonaLocation,
} from "./persona";

/** Editor variant: system-prompt personas, or live voice personas (`/live configure`). */
export type PersonaScope = "persona" | "live";

/** Where the live editor reads and writes the `live.persona` selection. */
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
	const [verb = "", ...args] = input.trim().split(/\s+/).filter(Boolean);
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
		const data = await createLivePersonaFeature(undefined, selection?.settings).data(selection?.scope);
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
				path: definition.source.kind === "file" ? personaFileDraftPath(definition.source) : "",
				literal: definition.literal ?? "",
				inheritToTasks: definition.inheritToTasks === true,
			});
		}),
		active: data.active,
		...(data.active && !data.items.some(item => item.active) ? { inheritSelection: true as const } : {}),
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
		const personas: Record<string, { instructions: string; ingest: LiveIngestPersonaSettings }> = {};
		let defaultIngest: LiveIngestPersonaSettings | undefined;
		let codex: LivePersonaDefinition | undefined;
		for (const item of doc.entries) {
			const ingest = liveIngestSettingsFromFields(item.sources, item.sourcesRaw);
			if (item.name === CODEX_LIVE_PERSONA && item.editableBuiltin) {
				codex = { instructions: item.content, ingest };
				if (item.liveModel?.trim()) codex.model = item.liveModel.trim();
				if (item.liveVoice?.trim()) codex.voice = item.liveVoice.trim();
			} else if (item.builtin) defaultIngest = ingest;
			else personas[item.name] = { instructions: item.content, ingest };
		}
		const live = createLivePersonaFeature(undefined, selection?.settings);
		const saved = await live.saveAll(personas, defaultIngest, codex);
		if (!selection || doc.inheritSelection) return saved;
		const next = doc.active ?? DEFAULT_LIVE_PERSONA;
		if ((await live.data(selection.scope)).active === next) return saved;
		return `${saved} ${await live.use(next, selection.scope, beforeSelectionWrite)}`;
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
	return personaFeature().saveAll(personas, renames, doc.active, host, {
		scope: definitionScope,
		keepSelection: doc.selectionChanged !== true,
		storeDestination: doc.storeDestination,
	});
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
