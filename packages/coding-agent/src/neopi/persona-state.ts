import * as path from "node:path";
import { isRecord, isStringRecord } from "./json-state";

export const PERSONA_STATE_FILE = "neopi-persona.json";
export const LEGACY_PERSONA_STATE_FILE = "omomp-persona.json";

// The schema is shared by Persona reads/writes and Session cleanup.
export type PersonaMode = "replace" | "prepend" | "append" | "literal-substitute";
export const PERSONA_MODES: readonly PersonaMode[] = ["replace", "prepend", "append", "literal-substitute"];
export type PersonaSource =
	| { kind: "inline"; content: string }
	| {
			kind: "file";
			path: string;
			/** Original lookup root of a file imported from a shared legacy store. */
			legacyRoot?: string;
	  };

export function personaFileDraftPath(source: Extract<PersonaSource, { kind: "file" }>): string {
	return source.legacyRoot ? path.resolve(source.legacyRoot, source.path) : source.path;
}
export interface PersonaDefinition {
	mode: PersonaMode;
	source: PersonaSource;
	literal?: string;
	inheritToTasks?: boolean;
}
export interface PersonaState {
	schemaVersion: 1;
	personas: Record<string, PersonaDefinition>;
	sessionPersonas: Record<string, string>;
	/** Where each session's selection resolved when it last chose, settled or applied it. */
	sessionSources?: Record<string, PersonaSelectionSource>;
	/**
	 * Per other session: User and Project renames (`to` is the new name) and
	 * deletions (`to` is null) of the persona it selected as `from`, judged when
	 * that session next applies its persona at its live location.
	 */
	redirects?: Record<string, PersonaRedirect[]>;
}

export interface PersonaRedirect {
	from: string;
	to: string | null;
	/** Scope the definition was renamed or deleted in. */
	scope: "global" | "project";
	/** Project config directory of a Project rename or deletion. */
	project?: string;
	/**
	 * Project deletion: `to` resolves to its User definition only, never to a
	 * later Project or Session definition of that name.
	 */
	belowProject?: true;
}

/** Scope a selection resolved to; User and Project sources name the project config directory. */
export interface PersonaSelectionSource {
	scope: PersonaDefinitionScope;
	project?: string;
	/** A User selection a Project deletion left: in `project` it resolves to User only. */
	pinned?: true;
}

/** Where a persona definition is stored; the same names as settings scopes. */
export type PersonaDefinitionScope = "global" | "project" | "session";
/** Lowest to highest precedence. */
export const PERSONA_DEFINITION_SCOPES: readonly PersonaDefinitionScope[] = ["global", "project", "session"];
export const emptyPersonaState = (): PersonaState => ({ schemaVersion: 1, personas: {}, sessionPersonas: {} });

const isPersona = (v: unknown): v is PersonaDefinition =>
	isRecord(v) &&
	PERSONA_MODES.includes(v.mode as PersonaMode) &&
	isRecord(v.source) &&
	((v.source.kind === "inline" && typeof v.source.content === "string") ||
		(v.source.kind === "file" &&
			typeof v.source.path === "string" &&
			(v.source.legacyRoot === undefined ||
				(typeof v.source.legacyRoot === "string" && path.isAbsolute(v.source.legacyRoot))))) &&
	(v.literal === undefined || typeof v.literal === "string") &&
	(v.inheritToTasks === undefined || typeof v.inheritToTasks === "boolean");

export function validatePersonaState(v: unknown): PersonaState {
	if (
		!isRecord(v) ||
		v.schemaVersion !== 1 ||
		!isRecord(v.personas) ||
		!Object.values(v.personas).every(isPersona) ||
		!isStringRecord(v.sessionPersonas) ||
		(v.sessionSources !== undefined &&
			!(
				isRecord(v.sessionSources) &&
				Object.values(v.sessionSources).every(
					s =>
						isRecord(s) &&
						PERSONA_DEFINITION_SCOPES.includes(s.scope as PersonaDefinitionScope) &&
						(s.project === undefined || typeof s.project === "string") &&
						(s.pinned === undefined || (s.pinned === true && s.scope === "global")),
				)
			)) ||
		(v.redirects !== undefined &&
			!(
				isRecord(v.redirects) &&
				Object.values(v.redirects).every(
					list =>
						Array.isArray(list) &&
						list.every(
							r =>
								isRecord(r) &&
								typeof r.from === "string" &&
								(r.to === null || typeof r.to === "string") &&
								(r.scope === "global"
									? r.project === undefined
									: r.scope === "project" && typeof r.project === "string") &&
								(r.belowProject === undefined || (r.belowProject === true && r.scope === "project")),
						),
				)
			))
	)
		throw new Error("Invalid schema-v1 neopi-persona.json");
	return v as unknown as PersonaState;
}
