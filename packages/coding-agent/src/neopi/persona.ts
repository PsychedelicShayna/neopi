/**
 * Session-selected system-prompt personas (`/persona`).
 *
 * Definitions live in three scopes, resolved session > project > global:
 * - global: `<agentDir>/neopi-persona.json` (legacy `omomp-persona.json` is
 *   read until the first write), which also holds every session's selection;
 * - project: `<cwd>/.omp/neopi-persona.json`;
 * - session: `neopi-persona.json` in the session's artifact directory, or
 *   process memory for a session without a transcript file. Session file
 *   sources live in that artifact directory; a session without one has none.
 * Renaming or deleting a User or Project persona leaves other sessions
 * selecting it a redirect tagged with that origin. Each session judges its
 * redirects when it next applies its persona, at its live location: a Project
 * redirect counts only in its own project and is matched before a User one;
 * another project's redirects wait until the session is there again.
 * A name a higher scope defines there is left alone, unless the session's
 * recorded selection source shows it chose the lower definition in this same
 * project (a same-named definition added since is not its selection).
 * Otherwise the selection follows the rename or is cleared; the session editing
 * User definitions judges its own selection by the same rule. Deleting a Project
 * persona moves sessions that used it, including through a pending rename to
 * it, to the User persona of that name, pinned below that project so a later
 * Project or Session definition of the name is not adopted there; without a
 * User persona of that name the selection is cleared. Such a fallback, pending
 * or pinned, follows later User renames and deletions of that definition.
 * Edits made in another project leave a session's pins and pending redirects
 * for other projects in place while its selection keeps that name.
 * The session applies its selection in {@link PersonaFeature.apply} while
 * preparing each agent turn, before extension `before_agent_start` handlers
 * see the prompt.
 */
import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { getAgentDir, getProjectAgentDir, getProjectDir, withFileLock } from "@oh-my-pi/pi-utils";
import type { AgentSessionManagerHandle } from "../session/agent-session-handle";
import {
	artifactsDirectoryFor,
	PERSONA_STATE_FILE,
	readSessionDefinitionDirectory,
	writeSessionDefinition,
} from "../session/definition-artifacts";
import type { SessionManager } from "../session/session-manager";
import { isRecord, isStringRecord, JsonStateStore } from "./json-state";

export type PersonaMode = "replace" | "prepend" | "append" | "literal-substitute";
export const PERSONA_MODES: readonly PersonaMode[] = ["replace", "prepend", "append", "literal-substitute"];
export type PersonaSource = { kind: "inline"; content: string } | { kind: "file"; path: string };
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

/** Locates a session's project and session definitions. */
export interface PersonaLocation {
	/** Keys the in-memory session scope when `sessionDir` is absent. */
	sessionId?: string;
	/** Project root; defaults to the process project directory. */
	cwd?: string;
	/** Session artifact directory; absent for a session without a transcript file. */
	sessionDir?: string;
	/** For a lazy on-disk destination, materialize the owning transcript before writing. */
	ensureSessionTranscript?(): Promise<void>;
}

export type SessionPersonaLocation = PersonaLocation & { sessionId: string };

/** Locate a session's persona scopes from its manager. */
export function sessionPersonaLocation(
	manager: AgentSessionManagerHandle & Partial<Pick<SessionManager, "ensureDefinitionTranscript">>,
): SessionPersonaLocation {
	const sessionId = manager.getSessionId();
	const sessionFile = manager.getSessionFile();
	// Tasks may borrow their parent's artifact manager, not its private definitions.
	const sessionDir = artifactsDirectoryFor(sessionFile) ?? undefined;
	return {
		sessionId,
		cwd: manager.getCwd(),
		sessionDir,
		ensureSessionTranscript: sessionDir
			? async () => {
					const assertTarget = () => {
						if (manager.getSessionId() !== sessionId || manager.getSessionFile() !== sessionFile)
							throw new Error("The Persona session changed; reopen /persona before saving.");
					};
					assertTarget();
					await manager.ensureDefinitionTranscript?.();
					assertTarget();
				}
			: undefined,
	};
}

export interface PersonaScopeOptions extends PersonaLocation {
	/** Restrict to one scope; omitted means the effective merge (or global for writes). */
	scope?: PersonaDefinitionScope;
}

export const emptyPersonaState = (): PersonaState => ({ schemaVersion: 1, personas: {}, sessionPersonas: {} });

const isPersona = (v: unknown): v is PersonaDefinition =>
	isRecord(v) &&
	PERSONA_MODES.includes(v.mode as PersonaMode) &&
	isRecord(v.source) &&
	((v.source.kind === "inline" && typeof v.source.content === "string") ||
		(v.source.kind === "file" && typeof v.source.path === "string")) &&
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

export const defaultPersonaStatePath = (): string => nodePath.join(getAgentDir(), PERSONA_STATE_FILE);

export class PersonaStore extends JsonStateStore<PersonaState> {
	constructor(path: string | (() => string) = defaultPersonaStatePath) {
		super(path, "omomp-persona.json", validatePersonaState, emptyPersonaState);
	}
}

/** Footer/widget key shared by every persona surface. */
export const PERSONA_STATUS_KEY = "neopi-persona";

/** UI surface a persona operation may update; absent in headless modes. */
export interface PersonaUi {
	setStatus(key: string, text: string | undefined): void;
	setWidget(key: string, lines: string[]): void;
}

/** Session capabilities a persona command needs. */
export interface PersonaHost extends PersonaLocation {
	sessionId: string;
	ui?: PersonaUi;
	invalidatePromptCache(): void;
	appendEntry(customType: string, data: unknown): void;
}

export interface PersonaData {
	items: Array<{ name: string; definition: PersonaDefinition; active: boolean; scope: PersonaDefinitionScope }>;
	/** The session's selected name, wherever it resolves. */
	active?: string;
	/** Scope the selection resolves to; absent when it resolves nowhere. */
	activeScope?: PersonaDefinitionScope;
	warning?: string;
}

export interface PersonaSaveOptions {
	/** Scope whose definitions are replaced; default global. */
	scope?: PersonaDefinitionScope;
	/** Leave this session's selection as it is instead of applying `active`. */
	keepSelection?: boolean;
}

export interface PersonaFeature {
	/** Effective definitions, or one scope's definitions with `options.scope`. */
	data(sessionId: string, options?: PersonaScopeOptions): Promise<PersonaData>;
	list(sessionId: string, location?: PersonaLocation): Promise<string>;
	show(name: string, location?: PersonaLocation): Promise<string>;
	status(sessionId: string, location?: PersonaLocation): Promise<string>;
	/** Resolve a persona's effective instructions, including scope-contained files. */
	instructions(name: string, location?: PersonaLocation): Promise<string>;
	/**
	 * Read a file source contained in its scope's root: the profile agent dir
	 * (User), the project config dir (Project) or the session's artifact dir
	 * (Session). Throws for a Session source when the session has no transcript.
	 */
	fileInstructions(filePath: string, scope: PersonaDefinitionScope, location?: PersonaLocation): Promise<string>;
	use(name: string, host: PersonaHost): Promise<string>;
	off(host: PersonaHost): Promise<string>;
	/** Delete from `scope`, or from the scope the name resolves to. */
	delete(name: string, host: PersonaHost, scope?: PersonaDefinitionScope): Promise<string>;
	create(name: string, definition: PersonaDefinition, options?: PersonaScopeOptions): Promise<string>;
	edit(name: string, definition: PersonaDefinition, options?: PersonaScopeOptions): Promise<string>;
	/** Copy the effective `source` into the scope it resolves from. */
	clone(source: string, name: string, location?: PersonaLocation): Promise<string>;
	/**
	 * Replace definitions in one scope. Apply `active` to this session only,
	 * or keep its current selection (following a rename in its owned scope).
	 */
	saveAll(
		personas: Record<string, PersonaDefinition>,
		renames: ReadonlyMap<string, string>,
		active: string | undefined,
		host: PersonaHost,
		options?: PersonaSaveOptions,
	): Promise<string>;
	/**
	 * Return the persona-adjusted system prompt for this session's next turn, or
	 * `undefined` when no persona is selected or it cannot be applied (the
	 * failure is recorded as a warning and the base prompt stays in effect).
	 */
	apply(systemPrompt: string[], host: PersonaHost): Promise<string[] | undefined>;
}

function ordered(state: Record<string, PersonaDefinition>) {
	return Object.entries(state).sort(([a], [b]) => a.localeCompare(b));
}

function setUi(ui: PersonaUi | undefined, active?: string, warning?: string) {
	ui?.setStatus(PERSONA_STATUS_KEY, active ? `persona: ${active}${warning ? " (warning)" : ""}` : undefined);
	ui?.setWidget(PERSONA_STATUS_KEY, warning ? [`Persona warning: ${warning}`] : []);
}

function validName(name: string) {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name))
		throw new Error("Persona name must contain only letters, numbers, '.', '_' or '-'");
}

interface Resolved {
	scope: PersonaDefinitionScope;
	definition: PersonaDefinition;
}

/** One scope's pending definitions, standing in for its stored ones. */
interface Override {
	scope: PersonaDefinitionScope;
	personas: Record<string, PersonaDefinition>;
}

const sameResolution = (a: Resolved | undefined, b: Resolved | undefined) =>
	a?.scope === b?.scope && JSON.stringify(a?.definition) === JSON.stringify(b?.definition);

export function createPersonaFeature(
	store: PersonaStore = new PersonaStore(),
	agentRoot: () => string = getAgentDir,
): PersonaFeature {
	const warnings = new Map<string, string>();
	const annotated = new Set<string>();
	/** Session-scope definitions of sessions without an artifact directory. */
	const memory = new Map<string, Record<string, PersonaDefinition>>();

	const projectRoot = (location: PersonaLocation | undefined) => getProjectAgentDir(location?.cwd ?? getProjectDir());

	function scopeStore(scope: "project" | "session", location: PersonaLocation | undefined): PersonaStore | undefined {
		if (scope === "project") return new PersonaStore(nodePath.join(projectRoot(location), PERSONA_STATE_FILE));
		return location?.sessionDir
			? new PersonaStore(nodePath.join(location.sessionDir, PERSONA_STATE_FILE))
			: undefined;
	}

	async function readScope(
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
	): Promise<Record<string, PersonaDefinition>> {
		if (scope === "global") return (await store.read()).personas;
		if (scope === "session" && location?.sessionDir) {
			const owned = await readSessionDefinitionDirectory(location.sessionDir);
			return owned ? (await new PersonaStore(nodePath.join(owned, PERSONA_STATE_FILE)).read()).personas : {};
		}
		const scoped = scopeStore(scope, location);
		if (scoped) return (await scoped.read()).personas;
		return { ...(memory.get(location?.sessionId ?? "") ?? {}) };
	}

	/** Replace a project or session scope's definitions; global writes go through `store`. */
	async function writeScope(
		scope: "project" | "session",
		personas: Record<string, PersonaDefinition>,
		location: PersonaLocation | undefined,
	): Promise<void> {
		const scoped = scopeStore(scope, location);
		if (!scoped) {
			memory.set(location?.sessionId ?? "", personas);
			return;
		}
		const write = async () => {
			const state = await scoped.read();
			state.personas = personas;
			await scoped.write(state);
		};
		if (scope === "session" && location?.sessionDir)
			await writeSessionDefinition(location.sessionDir, write, location.ensureSessionTranscript);
		else await write();
	}

	async function layers(location: PersonaLocation | undefined, override?: Override) {
		return Promise.all(
			PERSONA_DEFINITION_SCOPES.map(async scope => ({
				scope,
				personas: override?.scope === scope ? override.personas : await readScope(scope, location),
			})),
		);
	}

	async function resolve(
		name: string | undefined,
		location: PersonaLocation | undefined,
		override?: Override,
	): Promise<Resolved | undefined> {
		if (!name) return undefined;
		for (const { scope, personas } of (await layers(location, override)).reverse()) {
			const definition = Object.hasOwn(personas, name) ? personas[name] : undefined;
			if (definition) return { scope, definition };
		}
		return undefined;
	}

	async function source(
		definition: PersonaDefinition,
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
		forWrite = false,
	): Promise<string> {
		if (definition.source.kind === "inline") {
			if (!definition.source.content.trim()) throw new Error("persona content is empty");
			return definition.source.content;
		}
		if (forWrite && scope === "session") await location?.ensureSessionTranscript?.();
		return fileInstructions(definition.source.path, scope, location);
	}

	/** Directory a scope's file sources are contained in. */
	function fileRoot(scope: PersonaDefinitionScope, location: PersonaLocation | undefined): string {
		if (scope === "global") return agentRoot();
		if (scope === "project") return projectRoot(location);
		if (!location?.sessionDir)
			throw new Error("Session persona files need a saved transcript; this session has none");
		return location.sessionDir;
	}

	async function fileInstructions(
		filePath: string,
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
	): Promise<string> {
		const scopeRoot = fileRoot(scope, location);
		const root = scope === "session" ? await readSessionDefinitionDirectory(scopeRoot) : await fs.realpath(scopeRoot);
		if (!root) throw new Error("Session persona files need their own saved transcript and artifact directory");
		const candidate = await fs.realpath(nodePath.resolve(root, filePath));
		const rel = nodePath.relative(root, candidate);
		if (rel === "" || rel.startsWith("..") || nodePath.isAbsolute(rel))
			throw new Error(
				scope === "project"
					? "persona file escapes the project config directory"
					: scope === "session"
						? "persona file escapes the session artifact directory"
						: "persona file escapes profile agent root",
			);
		const content = await Bun.file(candidate).text();
		if (!content.trim()) throw new Error("persona file is empty");
		return content;
	}

	async function data(id: string, options?: PersonaScopeOptions): Promise<PersonaData> {
		const location = { ...options, sessionId: id };
		const state = await store.read();
		const { name: active } = await selected(state, location);
		const all = await layers(location);
		const effective = new Map<string, Resolved>();
		for (const { scope, personas } of all) {
			for (const [name, definition] of Object.entries(personas)) effective.set(name, { scope, definition });
		}
		const pinned =
			belowProjectRedirect(state, location) !== undefined || pinnedAt(state.sessionSources?.[id], location);
		const activeScope = active
			? pinned
				? (await resolveSelection(active, location, true))?.scope
				: effective.get(active)?.scope
			: undefined;
		const only = options?.scope;
		const items = only
			? ordered(all.find(layer => layer.scope === only)?.personas ?? {}).map(([name, definition]) => ({
					name,
					definition,
					scope: only,
				}))
			: [...effective.entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([name, { scope, definition }]) => ({ name, definition, scope }));
		return {
			items: items.map(item => ({ ...item, active: item.name === active && item.scope === activeScope })),
			active,
			activeScope,
			warning: warnings.get(id),
		};
	}

	async function required(name: string, location: PersonaLocation | undefined): Promise<Resolved> {
		const resolved = await resolve(name, location);
		if (!resolved) throw new Error(`Unknown persona: ${name}`);
		return resolved;
	}

	/**
	 * Read-modify-write the User state file under its lock, so a session
	 * settling its redirect never overwrites another session's selection or
	 * definitions. Not reentrant: `fn` must not take it again.
	 */
	async function withUserState<T>(fn: (state: PersonaState) => Promise<T>): Promise<T> {
		await fs.mkdir(nodePath.dirname(store.path), { recursive: true });
		return withFileLock(store.path, async () => fn(await store.read()));
	}

	async function updateScope(
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
		update: (personas: Record<string, PersonaDefinition>) => void,
	): Promise<void> {
		if (scope === "global") {
			await withUserState(async state => {
				update(state.personas);
				await store.write(state);
			});
			return;
		}
		const personas = await readScope(scope, location);
		update(personas);
		await writeScope(scope, personas, location);
	}

	function clearAnnotations(id: string) {
		for (const key of annotated) if (key.startsWith(`${id}\0`)) annotated.delete(key);
	}

	/**
	 * Where `resolved` was found for a session at `location`; User and Project
	 * name its project. `pinned` marks a User selection a Project deletion left.
	 */
	function sourceOf(
		resolved: Resolved | undefined,
		location: PersonaLocation | undefined,
		pinned = false,
	): PersonaSelectionSource | undefined {
		if (!resolved) return undefined;
		if (resolved.scope === "session") return { scope: "session" };
		const source: PersonaSelectionSource = { scope: resolved.scope, project: projectRoot(location) };
		if (pinned && resolved.scope === "global") source.pinned = true;
		return source;
	}

	const sameSource = (left: PersonaSelectionSource | undefined, right: PersonaSelectionSource | undefined) =>
		left?.scope === right?.scope && left?.project === right?.project && left?.pinned === right?.pinned;

	/** Whether `source` pins the selection to User at `location`. */
	const pinnedAt = (source: PersonaSelectionSource | undefined, location: PersonaLocation | undefined) =>
		source?.pinned === true && source.project === projectRoot(location);

	/** Resolve a selection, from User only when `pinned`. */
	async function resolveSelection(
		name: string | undefined,
		location: PersonaLocation | undefined,
		pinned: boolean,
		override?: Override,
	): Promise<Resolved | undefined> {
		if (!pinned) return resolve(name, location, override);
		if (!name) return undefined;
		const personas = override?.scope === "global" ? override.personas : await readScope("global", location);
		return Object.hasOwn(personas, name) ? { scope: "global", definition: personas[name] } : undefined;
	}

	/** This session's redirects judged at `location`: User ones and its live project's. */
	function pendingHere(state: PersonaState, location: SessionPersonaLocation): PersonaRedirect[] {
		const name = state.sessionPersonas[location.sessionId];
		const live = projectRoot(location);
		return (
			state.redirects?.[location.sessionId]?.filter(
				r => r.from === name && (r.scope === "global" || r.project === live),
			) ?? []
		);
	}

	/**
	 * Set or clear one session's selection and its source, dropping its pending
	 * redirects. With `elsewhere` (the live project), another project's Project
	 * redirects of a kept name stay pending until the session is there again.
	 */
	function select(
		state: PersonaState,
		id: string,
		name: string | undefined,
		source: PersonaSelectionSource | undefined,
		elsewhere?: string,
	) {
		if (name === undefined) delete state.sessionPersonas[id];
		else state.sessionPersonas[id] = name;
		const sources = { ...state.sessionSources };
		if (name === undefined || !source) delete sources[id];
		else sources[id] = source;
		if (Object.keys(sources).length > 0) state.sessionSources = sources;
		else delete state.sessionSources;
		if (state.redirects && Object.hasOwn(state.redirects, id)) {
			// A below-Project fallback a User rename carried to this name stays with it.
			const kept =
				elsewhere === undefined || name === undefined
					? []
					: state.redirects[id]
							.filter(
								r =>
									r.scope === "project" &&
									r.project !== elsewhere &&
									(r.from === name || (r.belowProject === true && r.to === name)),
							)
							.map(r => (r.from === name ? r : { ...r, from: name }));
			if (kept.length > 0) state.redirects[id] = kept;
			else delete state.redirects[id];
			if (Object.keys(state.redirects).length === 0) delete state.redirects;
		}
	}

	/**
	 * Source to record for this session's `name` after an edit or settlement at
	 * `location`. A pin made in another project stays while its User definition
	 * exists, including after a followed User rename. An ordinary source recorded
	 * in another project stays while the same name resolves nowhere here.
	 * A new pin here replaces either.
	 */
	function sourceAt(
		state: PersonaState,
		location: SessionPersonaLocation,
		name: string | undefined,
		resolved: Resolved | undefined,
		pinned: boolean,
		followedUserRename = false,
	): PersonaSelectionSource | undefined {
		const recorded = state.sessionSources?.[location.sessionId];
		if (
			!pinned &&
			name !== undefined &&
			recorded?.project !== undefined &&
			recorded.project !== projectRoot(location) &&
			(recorded.pinned
				? (followedUserRename || name === state.sessionPersonas[location.sessionId]) &&
					Object.hasOwn(state.personas, name)
				: name === state.sessionPersonas[location.sessionId] && !resolved)
		)
			return recorded;
		return sourceOf(resolved, location, pinned);
	}

	/**
	 * Record this session's selection and where it resolves at `location`,
	 * unless already stored with nothing pending there. `pinned` resolves it
	 * from User only, below a deleted Project definition.
	 */
	async function persistSelection(
		state: PersonaState,
		location: SessionPersonaLocation,
		selection: string | undefined,
		pinned = false,
		followedUserRename = false,
	) {
		const id = location.sessionId;
		const source = sourceAt(
			state,
			location,
			selection,
			await resolveSelection(selection, location, pinned),
			pinned,
			followedUserRename,
		);
		if (
			state.sessionPersonas[id] === selection &&
			pendingHere(state, location).length === 0 &&
			sameSource(state.sessionSources?.[id], source)
		)
			return;
		select(state, id, selection, source, projectRoot(location));
		await store.write(state);
	}

	/**
	 * Names a save or delete removed from one scope, each mapped to its new name
	 * or null. A rename counts even when another definition reuses the old name.
	 */
	function removedNames(
		before: Record<string, PersonaDefinition>,
		after: Record<string, PersonaDefinition>,
		renames: ReadonlyMap<string, string>,
	): Map<string, string | null> {
		const removed = new Map<string, string | null>();
		for (const [from, to] of renames) {
			if (from !== to && Object.hasOwn(before, from) && Object.hasOwn(after, to)) removed.set(from, to);
		}
		for (const name of Object.keys(before)) {
			if (!Object.hasOwn(after, name) && !removed.has(name)) removed.set(name, null);
		}
		return removed;
	}

	/**
	 * Leave other sessions selecting a removed name a redirect tagged with its
	 * origin, and carry that origin's pending redirects along a further rename
	 * or deletion. Nothing is judged here: each session judges its redirects at
	 * its live location in {@link settleSelection}.
	 */
	function redirectSelections(
		state: PersonaState,
		currentId: string,
		removed: ReadonlyMap<string, string | null>,
		origin: { scope: "global" } | { scope: "project"; project: string },
	) {
		if (removed.size === 0) return;
		const project = origin.scope === "project" ? origin.project : undefined;
		const redirects: Record<string, PersonaRedirect[]> = {};
		for (const [id, list] of Object.entries(state.redirects ?? {})) {
			redirects[id] = list.map(r =>
				r.to !== null &&
				removed.has(r.to) &&
				// A Project deletion's fallback names the User definition: it follows User renames and deletions only.
				(r.belowProject ? origin.scope === "global" : r.scope === origin.scope && r.project === project)
					? { ...r, to: removed.get(r.to) ?? null }
					: r,
			);
		}
		for (const [id, selected] of Object.entries(state.sessionPersonas)) {
			if (id === currentId || !removed.has(selected)) continue;
			const list = redirects[id] ?? [];
			if (list.some(r => r.from === selected && r.scope === origin.scope && r.project === project)) continue;
			redirects[id] = [...list, { from: selected, to: removed.get(selected) ?? null, ...origin }];
		}
		if (Object.keys(redirects).length > 0) state.redirects = redirects;
	}

	/**
	 * After deleting `names` from `project`'s Project scope, move other sessions
	 * that used them there below that scope: pending Project renames to a
	 * deleted name, and selections recorded as that Project definition. Each then settles to the User
	 * definition of the name or clears, never to a later Project definition.
	 * Returns whether any redirect changed.
	 */
	function redirectProjectDeletions(
		state: PersonaState,
		currentId: string,
		names: ReadonlySet<string>,
		project: string,
	): boolean {
		if (names.size === 0) return false;
		let changed = false;
		const redirects: Record<string, PersonaRedirect[]> = {};
		for (const [id, list] of Object.entries(state.redirects ?? {})) {
			redirects[id] = list.map(r => {
				if (r.scope !== "project" || r.project !== project || r.to === null || !names.has(r.to) || r.belowProject)
					return r;
				changed = true;
				return { ...r, belowProject: true };
			});
		}
		for (const [id, selected] of Object.entries(state.sessionPersonas)) {
			if (id === currentId || !names.has(selected)) continue;
			const source = state.sessionSources?.[id];
			if (source?.scope !== "project" || source.project !== project) continue;
			const list = redirects[id] ?? [];
			if (list.some(r => r.from === selected && r.scope === "project" && r.project === project)) continue;
			redirects[id] = [...list, { from: selected, to: selected, scope: "project", project, belowProject: true }];
			changed = true;
		}
		if (changed) state.redirects = redirects;
		return changed;
	}

	/** The live project's pending Project deletion this session settles below, if it applies. */
	function belowProjectRedirect(state: PersonaState, location: SessionPersonaLocation): PersonaRedirect | undefined {
		const live = projectRoot(location);
		const source = state.sessionSources?.[location.sessionId];
		if (source?.scope === "session" || (source?.scope === "global" && source.project === live)) return undefined;
		return pendingHere(state, location).find(r => r.scope === "project" && r.belowProject);
	}

	/**
	 * The selection this session's pending redirects leave, judged at its live
	 * location; another project's redirects wait. A Project deletion in the live
	 * project comes first, unless the session chose the User persona here: it
	 * settles to the User definition of the name, ignoring Project and Session
	 * ones, or clears. Otherwise a name its Session defines stays selected. A
	 * Project rename in the live project is matched next, unless the session
	 * chose the User persona in this project; it follows the new name or clears.
	 * Then a User redirect: a name the Project defines stays selected, unless the
	 * recorded source shows the session chose the User persona in this project;
	 * otherwise the selection follows a rename whose new name resolves to User,
	 * or is cleared. A selection without a recorded source (state written before
	 * sources existed) counts any same-named Project definition as its own.
	 */
	async function selected(
		state: PersonaState,
		location: SessionPersonaLocation,
	): Promise<{ name: string | undefined; followedUserRename?: true }> {
		const name = state.sessionPersonas[location.sessionId];
		const pending = pendingHere(state, location);
		if (name === undefined || pending.length === 0) return { name };
		const defines = await definer(location);
		const source = state.sessionSources?.[location.sessionId];

		const below = belowProjectRedirect(state, location);
		if (below) return { name: below.to !== null && defines("global", below.to) ? below.to : undefined };
		const user = pending.find(r => r.scope === "global");
		// A pin here resolves from User only, so only User renames and deletions move it.
		if (pinnedAt(source, location))
			return { name: !user ? name : user.to !== null && defines("global", user.to) ? user.to : undefined };
		const choseUser = source?.scope === "global" && source.project === projectRoot(location);
		const project = pending.find(r => r.scope === "project" && !r.belowProject);
		if (defines("session", name)) return { name };
		if (project?.to && !choseUser)
			return { name: defines("project", project.to) && !defines("session", project.to) ? project.to : undefined };
		if (!user) return { name };
		const to = followUser(name, user.to, defines, choseUser);
		return to !== undefined && to !== name ? { name: to, followedUserRename: true } : { name: to };
	}

	/** Which scopes define a name at `location`, with `override` standing in for one scope. */
	async function definer(location: PersonaLocation | undefined, override?: Override) {
		const all = await layers(location, override);
		return (scope: PersonaDefinitionScope, n: string) =>
			Object.hasOwn(all.find(layer => layer.scope === scope)?.personas ?? {}, n);
	}

	/**
	 * Where a User rename (`to`) or deletion (null) of selected `name` leaves a
	 * selection no Session definition of `name` holds: a Project definition of
	 * `name` keeps it unless the session chose the User persona in this project;
	 * otherwise it follows a new name resolving to User, or clears.
	 */
	function followUser(
		name: string,
		to: string | null,
		defines: (scope: PersonaDefinitionScope, n: string) => boolean,
		choseUser: boolean,
	): string | undefined {
		if (!choseUser && defines("project", name)) return name;
		return to !== null && !defines("project", to) && !defines("session", to) && defines("global", to)
			? to
			: undefined;
	}

	/** Where this session's own User rename or deletion of its selection leaves it, judged as {@link selected} judges another session. */
	async function ownUserRemoval(
		state: PersonaState,
		location: SessionPersonaLocation,
		name: string,
		to: string | null,
		override: Override,
	): Promise<string | undefined> {
		const defines = await definer(location, override);
		if (defines("session", name)) return name;
		const source = state.sessionSources?.[location.sessionId];
		return followUser(name, to, defines, source?.scope === "global" && source.project === projectRoot(location));
	}

	/**
	 * Commit this session's pending redirects once, judged at its live location,
	 * and return its selection. Committing matters: a selection the redirect
	 * cleared must not revive when a same-named definition appears later.
	 */
	async function settleSelection(state: PersonaState, location: SessionPersonaLocation): Promise<string | undefined> {
		if (pendingHere(state, location).length === 0) return state.sessionPersonas[location.sessionId];
		return withUserState(async current => {
			const pinned =
				belowProjectRedirect(current, location) !== undefined ||
				pinnedAt(current.sessionSources?.[location.sessionId], location);
			const { name, followedUserRename } = await selected(current, location);
			await persistSelection(current, location, name, pinned, followedUserRename);
			return name;
		});
	}

	/** Before definitions change, settle the editing session's own redirects against the layers before the edit. */
	async function settleBeforeEdit(location: PersonaLocation | undefined): Promise<void> {
		const sessionId = location?.sessionId;
		if (!sessionId) return;
		const state = await store.read();
		if (pendingHere(state, { ...location, sessionId }).length === 0) return;
		await settleSelection(state, { ...location, sessionId });
	}

	function announce(host: PersonaHost, name: string, definition: PersonaDefinition) {
		host.appendEntry("neopi_persona", {
			name,
			sessionId: host.sessionId,
			metadata: definition.inheritToTasks ? { inheritToTasks: true } : {},
		});
	}

	return {
		data,
		async list(id, location) {
			const d = await data(id, location);
			return d.items.length
				? d.items
						.map(x => `${x.active ? "*" : "-"} ${x.name}${x.scope === "global" ? "" : ` (${x.scope})`}`)
						.join("\n")
				: "No personas.";
		},
		async instructions(name, location) {
			const { scope, definition } = await required(name, location);
			return source(definition, scope, location);
		},
		fileInstructions,
		async show(name, location) {
			return JSON.stringify((await required(name, location)).definition, null, 2);
		},
		async status(id, location) {
			const d = await data(id, location);
			return d.active ? `Persona: ${d.active}${d.warning ? ` (warning: ${d.warning})` : ""}` : "Persona: off";
		},
		async use(name, host) {
			const id = host.sessionId;
			const definition = await withUserState(async state => {
				const resolved = await required(name, host);
				await source(resolved.definition, resolved.scope, host);
				select(state, id, name, sourceOf(resolved, host));
				await store.write(state);
				return resolved.definition;
			});
			warnings.delete(id);
			clearAnnotations(id);
			announce(host, name, definition);
			host.invalidatePromptCache();
			setUi(host.ui, name);
			return `Persona '${name}' active for this session.`;
		},
		async off(host) {
			const id = host.sessionId;
			await withUserState(async state => {
				select(state, id, undefined, undefined);
				await store.write(state);
			});
			warnings.delete(id);
			host.invalidatePromptCache();
			setUi(host.ui);
			return "Persona off.";
		},
		async delete(name, host, explicitScope) {
			const currentId = host.sessionId;
			const { selection, before, after } = await withUserState(async state => {
				const scope = explicitScope ?? (await required(name, host)).scope;
				const remaining = scope === "global" ? { ...state.personas } : await readScope(scope, host);
				if (!Object.hasOwn(remaining, name)) throw new Error(`Unknown persona: ${name}`);
				delete remaining[name];
				const override: Override = { scope, personas: remaining };
				const { name: currentSelection, followedUserRename } = await selected(state, host);
				const wasPinned =
					pinnedAt(state.sessionSources?.[currentId], host) || belowProjectRedirect(state, host) !== undefined;
				const before = await resolveSelection(currentSelection, host, wasPinned);
				const kept =
					scope === "global" && !wasPinned && currentSelection === name
						? await ownUserRemoval(state, host, name, null, override)
						: currentSelection;
				const fallback =
					wasPinned || (scope === "project" && before?.scope === "project" && currentSelection === name);
				const after = await resolveSelection(kept, host, fallback, override);
				// A selection that resolved nowhere here was not this deletion's to clear.
				const selection = after || !before ? kept : undefined;
				const pinned = fallback && after?.scope === "global";
				const carryPin = followedUserRename && selection === currentSelection;
				if (scope === "global") {
					redirectSelections(state, currentId, new Map([[name, null]]), { scope: "global" });
					state.personas = remaining;
					select(
						state,
						currentId,
						selection,
						sourceAt(state, host, selection, after, pinned, carryPin),
						projectRoot(host),
					);
					await store.write(state);
				} else {
					await writeScope(scope, remaining, host);
					if (
						scope === "project" &&
						redirectProjectDeletions(state, currentId, new Set([name]), projectRoot(host))
					)
						await store.write(state);
					await persistSelection(state, host, selection, pinned, carryPin);
				}
				return { selection, before, after };
			});
			if (!sameResolution(before, after)) {
				warnings.delete(currentId);
				clearAnnotations(currentId);
				host.invalidatePromptCache();
				setUi(host.ui, after ? selection : undefined);
			} else {
				setUi(host.ui, selection, warnings.get(currentId));
			}
			return `Deleted persona '${name}'.`;
		},
		async create(name, definition, options) {
			validName(name);
			await settleBeforeEdit(options);
			const scope = options?.scope ?? "global";
			await source(definition, scope, options, true);
			await updateScope(scope, options, personas => {
				if (Object.hasOwn(personas, name)) throw new Error(`Persona already exists: ${name}`);
				personas[name] = definition;
			});
			return `Created persona '${name}'.`;
		},
		async edit(name, definition, options) {
			validName(name);
			await settleBeforeEdit(options);
			const scope = options?.scope ?? "global";
			await source(definition, scope, options, true);
			await updateScope(scope, options, personas => {
				if (!Object.hasOwn(personas, name)) throw new Error(`Unknown persona: ${name}`);
				personas[name] = definition;
			});
			return `Updated persona '${name}'.`;
		},
		async clone(from, name, location) {
			validName(name);
			await settleBeforeEdit(location);
			const { scope, definition } = await required(from, location);
			await updateScope(scope, location, personas => {
				if (Object.hasOwn(personas, name)) throw new Error(`Persona already exists: ${name}`);
				personas[name] = structuredClone(definition);
			});
			return `Cloned persona '${from}' to '${name}'.`;
		},
		async saveAll(personas, renames, active, host, options) {
			const scope = options?.scope ?? "global";
			const keepSelection = options?.keepSelection === true;
			for (const [name, definition] of Object.entries(personas)) {
				validName(name);
				try {
					await source(definition, scope, host, true);
				} catch (error) {
					throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (!keepSelection && active !== undefined && !Object.hasOwn(personas, active))
				throw new Error(`Unknown persona: ${active}`);
			const id = host.sessionId;
			const { selection, previous, next } = await withUserState(async state => {
				const { name: previousName, followedUserRename } = await selected(state, host);
				const wasPinned =
					pinnedAt(state.sessionSources?.[id], host) || belowProjectRedirect(state, host) !== undefined;
				const previous = await resolveSelection(previousName, host, wasPinned);
				const before = scope === "global" ? state.personas : await readScope(scope, host);
				const removed = removedNames(before, personas, renames);
				const override: Override = { scope, personas };
				let selection = keepSelection ? previousName : active;
				if (keepSelection && previousName !== undefined) {
					selection =
						scope === "global" && !wasPinned && removed.has(previousName)
							? await ownUserRemoval(state, host, previousName, removed.get(previousName) ?? null, override)
							: previous?.scope === scope
								? (renames.get(previousName) ?? previousName)
								: previousName;
				}
				// A User pin follows its definition's rename; a removed Project definition falls to User.
				const fallback =
					keepSelection &&
					selection !== undefined &&
					(wasPinned ||
						(scope === "project" &&
							previous?.scope === "project" &&
							selection === previousName &&
							!Object.hasOwn(personas, selection)));
				const next = await resolveSelection(selection, host, fallback, override);
				// A kept selection that resolved nowhere here was not this save's to clear.
				if (!next && !(keepSelection && !previous && selection === previousName)) selection = undefined;

				const pinned = fallback && next?.scope === "global";
				const ownUserRename =
					scope === "global" &&
					previous?.scope === "global" &&
					previousName !== undefined &&
					selection !== undefined &&
					selection !== previousName &&
					selection === renames.get(previousName);
				const carryPin = keepSelection && (ownUserRename || (followedUserRename && selection === previousName));
				if (scope === "global") {
					redirectSelections(state, id, removed, { scope: "global" });
					state.personas = personas;
					select(
						state,
						id,
						selection,
						sourceAt(state, host, selection, next, pinned, carryPin),
						projectRoot(host),
					);
					await store.write(state);
				} else {
					await writeScope(scope, personas, host);
					if (scope === "project") {
						const project = projectRoot(host);
						const renamed = new Map([...removed].filter(([, to]) => to !== null));
						const deleted = new Set([...removed].filter(([, to]) => to === null).map(([from]) => from));
						redirectSelections(state, id, renamed, { scope: "project", project });
						const below = redirectProjectDeletions(state, id, deleted, project);
						if ((renamed.size > 0 && state.redirects) || below) await store.write(state);
					}
					await persistSelection(state, host, selection, pinned, carryPin);
				}
				return { selection, previous, next };
			});

			const promptChanged = !sameResolution(previous, next);
			if (promptChanged) {
				warnings.delete(id);
				clearAnnotations(id);
				host.invalidatePromptCache();
				if (selection && next) announce(host, selection, next.definition);
			}
			setUi(host.ui, selection, promptChanged ? undefined : warnings.get(id));
			const count = Object.keys(personas).length;
			return `Saved ${count} persona${count === 1 ? "" : "s"} · active: ${selection ?? "off"}.`;
		},
		async apply(systemPrompt, host) {
			const id = host.sessionId;
			const state = await store.read();
			const stored = state.sessionPersonas[id];
			if (!stored) return undefined;
			let name = stored;
			try {
				const settling = pendingHere(state, host).length > 0;
				const settled = await settleSelection(state, host);
				if (!settled) {
					// A deletion or unreachable rename cleared this session's selection.
					warnings.delete(id);
					setUi(host.ui);
					return undefined;
				}
				name = settled;
				const recorded = (settling ? await store.read() : state).sessionSources?.[id];
				const pinned = pinnedAt(recorded, host);
				const resolved = await resolveSelection(name, host, pinned);
				if (!resolved) throw new Error("selected persona no longer exists");
				// A pin made in another project stays until the session is back there.
				const keepPin = recorded?.pinned === true && !pinned;
				if (!keepPin && !sameSource(sourceOf(resolved, host, pinned), recorded))
					// Record where the selection resolves now, so later redirects know what this session used.
					await withUserState(async current => {
						if (current.sessionPersonas[id] === name && pendingHere(current, host).length === 0)
							await persistSelection(current, host, name, pinnedAt(current.sessionSources?.[id], host));
					});
				const { definition } = resolved;
				const text = await source(definition, resolved.scope, host);
				let result: string[];
				switch (definition.mode) {
					case "replace":
						result = [text];
						break;
					case "prepend":
						result = [text, ...systemPrompt];
						break;
					case "append":
						result = [...systemPrompt, text];
						break;
					case "literal-substitute": {
						const literal = definition.literal;
						if (!literal) throw new Error("literal substitute requires a non-empty literal");
						if (!systemPrompt.some(segment => segment.includes(literal)))
							throw new Error("literal not found in system prompt");
						result = systemPrompt.map(segment => segment.replaceAll(literal, text));
						break;
					}
				}
				warnings.delete(id);
				setUi(host.ui, name);
				return result;
			} catch (error) {
				const warning = error instanceof Error ? error.message : String(error);
				warnings.set(id, warning);
				setUi(host.ui, name, warning);
				const key = `${id}\0${name}\0${warning}`;
				if (!annotated.has(key)) {
					annotated.add(key);
					host.appendEntry("neopi_persona_warning", { command: `/persona use ${name}`, name, warning });
				}
				return undefined;
			}
		},
	};
}

export function parsePersonaDefinition(
	mode: string,
	sourceKind: string,
	value: string,
	literal?: string,
	inheritToTasks = false,
): PersonaDefinition {
	if (!PERSONA_MODES.includes(mode as PersonaMode)) throw new Error("Invalid persona mode");
	if (sourceKind !== "inline" && sourceKind !== "file") throw new Error("Invalid persona source kind");
	return {
		mode: mode as PersonaMode,
		source: sourceKind === "inline" ? { kind: "inline", content: value } : { kind: "file", path: value },
		...(literal ? { literal } : {}),
		...(inheritToTasks ? { inheritToTasks: true } : {}),
	};
}

let sharedPersonas: PersonaFeature | undefined;

/** Process-wide persona feature bound to the active profile's agent dir. */
export function personaFeature(): PersonaFeature {
	sharedPersonas ??= createPersonaFeature();
	return sharedPersonas;
}
