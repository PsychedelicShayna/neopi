import type { SettingsFileScope } from "../../../config/settings-defs";
import type { AuthorGenerationDeps, AuthorGenerationRequest, AuthorReference } from "./author-generation";

export type PersonaConfigVariant = "persona" | "live" | "personality";
export type PersonaConfigMode = "replace" | "prepend" | "append" | "literal-substitute";
export const PERSONA_CONFIG_MODES: readonly PersonaConfigMode[] = [
	"replace",
	"prepend",
	"append",
	"literal-substitute",
];

export type PersonaSourceField = {
	key: string;
	label: string;
	description?: string;
	enabledBy?: string;
} & (
	| { kind: "boolean"; value: boolean }
	| {
			kind: "choice";
			value: string;
			options: ReadonlyArray<{ value: string; label: string; description?: string }>;
	  }
);

export interface PersonaConfigEntry {
	name: string;
	/** Name the entry has on disk; undefined for entries created in this overlay. */
	originalName?: string;
	/** Copy transactions reserve selected names; explicit new definitions may shadow wider layers. */
	scopedCopy?: true;
	definitionScope?: string;
	/** Immutable bundled entry (the live `default`); may be cloned, never edited. */
	builtin?: boolean;
	/** Personality preset text, retained when a scope overrides the preset. */
	builtinContent?: string;
	/** A bundled entry whose identity is permanent but whose fields can be edited. */
	editableBuiltin?: boolean;
	liveModel?: string;
	liveVoice?: string;
	/** `persona` variant only. */
	mode: PersonaConfigMode;
	/** `persona` variant only; live personas are always inline. */
	sourceKind: "inline" | "file";
	/** Inline persona text, or the live persona's instructions. */
	content: string;
	/** Path relative to the agent directory for file-backed personas. */
	path: string;
	literal: string;
	inheritToTasks: boolean;
	/** `live` variant only: editable context-ingest controls. */
	sources?: PersonaSourceField[];
	/** Lossless normalized settings carrier; the TUI does not inspect it. */
	sourcesRaw?: unknown;
}

export interface PersonaConfigDoc {
	entries: PersonaConfigEntry[];
	/** Name of the active entry; undefined means none (live: the built-in default). */
	active?: string;
	/** The active value previews inheritance; do not write it back when saving definitions. */
	inheritSelection?: true;
	/** Only an explicit selection is persisted when saving definitions. */
	selectionChanged?: true;
	/** Loaded definitions, checked by the host before replacing a scoped roster. */
	definitionSnapshot?: unknown;
	reservedSelections?: readonly string[];
	/** Opaque snapshot of live definitions for stale-draft detection. */
	liveDefinitionSnapshot?: unknown;
	/** Canonical destination loaded by the ordinary Persona editor; kept with draft history. */
	storeDestination?: string | null;
}

export interface PersonaConfigCallbacks {
	apply?: (doc: PersonaConfigDoc) => Promise<string>;
	/** Clear only the scoped selection, leaving unsaved definition edits in the draft. */
	inherit?: () => Promise<{ active?: string; message: string }>;
	preview?: (entry: PersonaConfigEntry) => Promise<string>;
	name?: (initial: string) => Promise<string | undefined>;
	editingScope?: () => SettingsFileScope;
	loadScope?: (scope: SettingsFileScope) => Promise<PersonaConfigDoc>;
	/** Unlike loadScope, staging a copy never changes the editor's write scope. */
	copyScope?: {
		load(scope: SettingsFileScope): Promise<PersonaConfigDoc>;
		/** Signal durability before the host refreshes its definition baseline. */
		save(doc: PersonaConfigDoc, scope: SettingsFileScope, written: () => void): Promise<string>;
		commit(scope: SettingsFileScope): void;
		reservedNames?(): readonly string[];
	};
	readFileSource?: (path: string, scope: SettingsFileScope) => Promise<string>;
	/** Identity of the project and session whose data was loaded. */
	historyTarget?: string;
	/** Ordinary personas in a transcript-less Session exist only in memory. */
	temporarySession?: boolean;
	/** This child closes back to Settings instead of to the composer. */
	returnToSettings?: boolean;
	/**
	 * Persist the doc and apply the active selection. Resolves to a confirmation
	 * shown in the footer; throw to report a failure there instead.
	 */
	save: (doc: PersonaConfigDoc) => Promise<string>;
	close: () => void;
	requestRender: () => void;
}

export interface PersonaGenerationRequest extends AuthorGenerationRequest {
	/** Snapshot of the unsaved draft, so references can include entries not yet on disk. */
	doc: PersonaConfigDoc;
}

/** Live and personality generation adapt selected references; ordinary personas may start from a brief alone. */
export interface PersonaGenerationDeps {
	author: AuthorGenerationDeps;
	references: (doc: PersonaConfigDoc) => Promise<readonly AuthorReference[]>;
	generate: (request: PersonaGenerationRequest) => Promise<string>;
}

export interface PersonaConfigDeps {
	variant: PersonaConfigVariant;
	externalEditor?: (text: string) => Promise<string | null>;
	/** Instructions a new entry starts from (live: the built-in default). */
	newEntryContent?: string;
	/** `live` variant only: client protocol text appended on operator request. */
	protocolLinesText?: string;
	protocolMarker?: string;
	/** `live` variant only: defaults for a newly created entry. */
	newEntrySources?: () => { fields: PersonaSourceField[]; raw: unknown };
	/** Optional authoring; no generation runs until explicitly submitted. */
	generation?: PersonaGenerationDeps;
}
