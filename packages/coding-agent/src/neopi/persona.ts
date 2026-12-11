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
 * Renaming or deleting a User persona leaves other sessions selecting it a
 * redirect. Each session judges its redirect when it next applies its persona,
 * against its own current Project and Session definitions: a name still
 * defined there is left alone, otherwise the selection follows the rename or
 * is cleared.
 * The session applies its selection in {@link PersonaFeature.apply} while
 * preparing each agent turn, before extension `before_agent_start` handlers
 * see the prompt.
 */
import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { getAgentDir, getProjectAgentDir, getProjectDir, withFileLock } from "@oh-my-pi/pi-utils";
import type { AgentSessionManagerHandle } from "../session/agent-session-handle";
import { artifactsDirectoryFor } from "../session/session-manager";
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
	/**
	 * Per other session: a User rename (`to` is the new name) or deletion
	 * (`to` is null) of the persona it selected as `from`, judged when that
	 * session next applies its persona.
	 */
	userRedirects?: Record<string, PersonaRedirect>;
}

export interface PersonaRedirect {
	from: string;
	to: string | null;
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
}

export type SessionPersonaLocation = PersonaLocation & { sessionId: string };

/** Locate a session's persona scopes from its manager. */
export function sessionPersonaLocation(manager: AgentSessionManagerHandle): SessionPersonaLocation {
	return {
		sessionId: manager.getSessionId(),
		cwd: manager.getCwd(),
		// Tasks may borrow their parent's artifact manager, not its private definitions.
		sessionDir: artifactsDirectoryFor(manager.getSessionFile()) ?? undefined,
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
		(v.userRedirects !== undefined &&
			!(
				isRecord(v.userRedirects) &&
				Object.values(v.userRedirects).every(
					r => isRecord(r) && typeof r.from === "string" && (r.to === null || typeof r.to === "string"),
				)
			))
	)
		throw new Error("Invalid schema-v1 neopi-persona.json");
	return v as unknown as PersonaState;
}

export const PERSONA_STATE_FILE = "neopi-persona.json";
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
	/**
	 * Latest explicit location of each session seen by this process, refreshed
	 * by every operation that names one. A session last seen without a cwd is
	 * forgotten: judging it against the process cwd would be a guess.
	 */
	const known = new Map<string, PersonaLocation & { sessionId: string }>();
	function remember(location: PersonaLocation & { sessionId: string }) {
		if (location.cwd === undefined) known.delete(location.sessionId);
		else
			known.set(location.sessionId, {
				sessionId: location.sessionId,
				cwd: location.cwd,
				sessionDir: location.sessionDir,
			});
	}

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
		const state = await scoped.read();
		state.personas = personas;
		await scoped.write(state);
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
	): Promise<string> {
		if (definition.source.kind === "inline") {
			if (!definition.source.content.trim()) throw new Error("persona content is empty");
			return definition.source.content;
		}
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
		const root = await fs.realpath(fileRoot(scope, location));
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
		const active = await selected(await store.read(), location);
		const all = await layers(location);
		const effective = new Map<string, Resolved>();
		for (const { scope, personas } of all) {
			for (const [name, definition] of Object.entries(personas)) effective.set(name, { scope, definition });
		}
		const activeScope = active ? effective.get(active)?.scope : undefined;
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

	function dropRedirect(state: PersonaState, id: string) {
		if (!state.userRedirects || !Object.hasOwn(state.userRedirects, id)) return;
		delete state.userRedirects[id];
		if (Object.keys(state.userRedirects).length === 0) delete state.userRedirects;
	}

	function select(state: PersonaState, id: string, name?: string) {
		if (name === undefined) delete state.sessionPersonas[id];
		else state.sessionPersonas[id] = name;
		dropRedirect(state, id);
	}

	/** Record this session's selection unless it is already stored as given with nothing pending. */
	async function persistSelection(state: PersonaState, id: string, selection: string | undefined) {
		if (state.sessionPersonas[id] === selection && !state.userRedirects?.[id]) return;
		select(state, id, selection);
		await store.write(state);
	}

	/**
	 * User names a global save or delete removed, each mapped to its new name or
	 * null. A rename counts even when another definition reuses the old name.
	 */
	function removedUserNames(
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
	 * Leave other sessions selecting a removed User name a redirect, and carry
	 * pending redirects along a further rename or deletion. Sessions this
	 * process has seen are judged now against their known layers and the new
	 * User `personas`; the rest keep the redirect until {@link settleSelection}.
	 */
	async function redirectUserSelections(
		state: PersonaState,
		currentId: string,
		removed: ReadonlyMap<string, string | null>,
		personas: Record<string, PersonaDefinition>,
	) {
		if (removed.size === 0) return;
		const redirects = { ...state.userRedirects };
		for (const [id, redirect] of Object.entries(redirects)) {
			if (redirect.to !== null && removed.has(redirect.to))
				redirects[id] = { from: redirect.from, to: removed.get(redirect.to) ?? null };
		}
		for (const [id, selected] of Object.entries(state.sessionPersonas)) {
			if (id === currentId || Object.hasOwn(redirects, id) || !removed.has(selected)) continue;
			redirects[id] = { from: selected, to: removed.get(selected) ?? null };
		}
		if (Object.keys(redirects).length > 0) state.userRedirects = redirects;
		for (const [id, redirect] of Object.entries(redirects)) {
			const location = known.get(id);
			if (!location || id === currentId || state.sessionPersonas[id] !== redirect.from) continue;
			select(state, id, judgeRedirect(redirect, await layers(location, { scope: "global", personas })));
		}
	}

	/**
	 * The selection a pending User redirect leaves, judged against one session's
	 * current layers. A `from` its Project or Session defines was never the User
	 * persona for it and stays selected. Otherwise the selection follows a
	 * rename whose new name resolves to User there, or is cleared.
	 */
	function judgeRedirect(
		redirect: PersonaRedirect,
		all: ReadonlyArray<{ scope: PersonaDefinitionScope; personas: Record<string, PersonaDefinition> }>,
	): string | undefined {
		const defines = (scope: PersonaDefinitionScope, name: string) =>
			Object.hasOwn(all.find(layer => layer.scope === scope)?.personas ?? {}, name);
		const shadowed = (name: string) => defines("project", name) || defines("session", name);
		if (shadowed(redirect.from)) return redirect.from;
		const to = redirect.to;
		return to !== null && !shadowed(to) && defines("global", to) ? to : undefined;
	}

	/** This session's selection with its pending redirect judged, without writing. */
	async function selected(state: PersonaState, location: PersonaLocation & { sessionId: string }) {
		const name = state.sessionPersonas[location.sessionId];
		const redirect = state.userRedirects?.[location.sessionId];
		return redirect && redirect.from === name ? judgeRedirect(redirect, await layers(location)) : name;
	}

	/**
	 * Commit this session's pending redirect once, judged against its own
	 * current layers, and return its selection. Committing matters: a selection
	 * the redirect cleared must not revive when a same-named Project or Session
	 * definition appears later.
	 */
	async function settleSelection(
		state: PersonaState,
		location: PersonaLocation & { sessionId: string },
	): Promise<string | undefined> {
		if (!state.userRedirects?.[location.sessionId]) return state.sessionPersonas[location.sessionId];
		return withUserState(async current => {
			const name = await selected(current, location);
			await persistSelection(current, location.sessionId, name);
			return name;
		});
	}

	/**
	 * Judge every pending redirect of a session this process knows, against its
	 * current layers, so a Project or Session write cannot shadow it afterwards.
	 * Returns whether `state` changed; the caller writes it.
	 */
	async function settleKnown(state: PersonaState): Promise<boolean> {
		let changed = false;
		for (const [id, redirect] of Object.entries(state.userRedirects ?? {})) {
			const location = known.get(id);
			if (!location) continue;
			if (state.sessionPersonas[id] === redirect.from)
				select(state, id, judgeRedirect(redirect, await layers(location)));
			else dropRedirect(state, id);
			changed = true;
		}
		return changed;
	}

	/**
	 * Before definitions change, record the editor's location and settle every
	 * known session's pending redirect, so judgments see the layers before the edit.
	 */
	async function settleBeforeEdit(location: PersonaLocation | undefined): Promise<void> {
		const sessionId = location?.sessionId;
		if (sessionId) remember({ ...location, sessionId });
		if (!Object.keys((await store.read()).userRedirects ?? {}).some(id => known.has(id))) return;
		await withUserState(async state => {
			if (await settleKnown(state)) await store.write(state);
		});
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
			remember(host);
			const definition = await withUserState(async state => {
				const { scope, definition } = await required(name, host);
				await source(definition, scope, host);
				select(state, id, name);
				await store.write(state);
				return definition;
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
				select(state, id);
				await store.write(state);
			});
			warnings.delete(id);
			host.invalidatePromptCache();
			setUi(host.ui);
			return "Persona off.";
		},
		async delete(name, host, explicitScope) {
			const currentId = host.sessionId;
			remember(host);
			const { currentSelection, before, after } = await withUserState(async state => {
				const scope = explicitScope ?? (await required(name, host)).scope;
				const remaining = scope === "global" ? { ...state.personas } : await readScope(scope, host);
				if (!Object.hasOwn(remaining, name)) throw new Error(`Unknown persona: ${name}`);
				delete remaining[name];
				const currentSelection = await selected(state, host);
				const before = await resolve(currentSelection, host);
				const after = await resolve(currentSelection, host, { scope, personas: remaining });
				const selection = after ? currentSelection : undefined;
				if (scope === "global") {
					await redirectUserSelections(state, currentId, new Map([[name, null]]), remaining);
					state.personas = remaining;
					select(state, currentId, selection);
					await store.write(state);
				} else {
					if (await settleKnown(state)) await store.write(state);
					await writeScope(scope, remaining, host);
					await persistSelection(state, currentId, selection);
				}
				return { currentSelection, before, after };
			});
			if (!sameResolution(before, after)) {
				warnings.delete(currentId);
				clearAnnotations(currentId);
				host.invalidatePromptCache();
				setUi(host.ui, after ? currentSelection : undefined);
			} else {
				setUi(host.ui, currentSelection, warnings.get(currentId));
			}
			return `Deleted persona '${name}'.`;
		},
		async create(name, definition, options) {
			validName(name);
			await settleBeforeEdit(options);
			const scope = options?.scope ?? "global";
			await source(definition, scope, options);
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
			await source(definition, scope, options);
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
					await source(definition, scope, host);
				} catch (error) {
					throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			if (!keepSelection && active !== undefined && !Object.hasOwn(personas, active))
				throw new Error(`Unknown persona: ${active}`);
			const id = host.sessionId;
			remember(host);
			const { selection, previous, next } = await withUserState(async state => {
				const previousName = await selected(state, host);
				const previous = await resolve(previousName, host);
				let selection = active;
				if (keepSelection)
					selection =
						previousName && previous?.scope === scope
							? (renames.get(previousName) ?? previousName)
							: previousName;
				const next = await resolve(selection, host, { scope, personas });
				if (!next) selection = undefined;

				if (scope === "global") {
					await redirectUserSelections(state, id, removedUserNames(state.personas, personas, renames), personas);
					state.personas = personas;
					select(state, id, selection);
					await store.write(state);
				} else {
					if (await settleKnown(state)) await store.write(state);
					await writeScope(scope, personas, host);
					await persistSelection(state, id, selection);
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
			remember(host);
			const state = await store.read();
			const stored = state.sessionPersonas[id];
			if (!stored) return undefined;
			let name = stored;
			try {
				const settled = await settleSelection(state, host);
				if (!settled) {
					// A User deletion or unreachable rename cleared this session's selection.
					warnings.delete(id);
					setUi(host.ui);
					return undefined;
				}
				name = settled;
				const resolved = await resolve(name, host);
				if (!resolved) throw new Error("selected persona no longer exists");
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
