/**
 * Session-selected system-prompt personas (`/persona`).
 *
 * Definitions live in three scopes, resolved session > project > global:
 * - global: `<agentDir>/neopi-persona.json`, which also holds every session's selection;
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
import { getAgentDir, getProjectAgentDir, getProjectDir, isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import type { AgentSessionManagerHandle } from "../session/agent-session-handle";
import {
	createSessionPathGuard,
	isWithin,
	readSessionDefinitionDirectory,
	realTarget,
	sessionPersonaFiles,
	writeSessionDefinition,
} from "../session/definition-artifacts";
import type { SessionManager } from "../session/session-manager";
import { artifactsDirectoryFor } from "../session/session-paths";
import { JsonStateStore } from "./json-state";
import {
	emptyPersonaState,
	PERSONA_MODES,
	PERSONA_DEFINITION_SCOPES,
	PERSONA_REPAIR_PREFIX,
	PERSONA_STATE_FILE,
	type PersonaDefinition,
	type PersonaDefinitionScope,
	type PersonaMode,
	type PersonaRedirect,
	type PersonaSelectionSource,
	type PersonaState,
	validatePersonaState,
} from "./persona-state";

export * from "./persona-state";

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

export const defaultPersonaStatePath = (): string => nodePath.join(getAgentDir(), PERSONA_STATE_FILE);

export class PersonaStore extends JsonStateStore<PersonaState> {
	constructor(path: string | (() => string) = defaultPersonaStatePath) {
		super(path, undefined, validatePersonaState, emptyPersonaState);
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
	/** Shared names a newly copied definition must not shadow. */
	reservedSelections?: string[];
	warning?: string;
	/** Canonical store for a scoped draft; null means the store couldn't be authorized. */
	storeDestination?: string | null;
}

export interface PersonaSaveOptions {
	/** Scope whose definitions are replaced; default global. */
	scope?: PersonaDefinitionScope;
	/** Leave this session's selection as it is instead of applying `active`. */
	keepSelection?: boolean;
	/** Refuse to write if this draft's canonical destination has changed. */
	storeDestination?: string | null;
	/** Compare the roster loaded by the editor inside the same lock as the replacement. */
	expectedDefinitions?: unknown;
	/** New copies must remain inactive, unlike a deliberate same-name override. */
	copyNames?: ReadonlySet<string>;
	beforeWrite?: () => void;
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
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(?: \((?:migrated|copy)\)(?: [0-9]+)?)*$/.test(name))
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

	function scopePath(scope: PersonaDefinitionScope, location?: PersonaLocation): string | undefined {
		if (scope === "global") return store.path;
		if (scope === "project") return nodePath.join(projectRoot(location), PERSONA_STATE_FILE);
		return location?.sessionDir ? nodePath.join(location.sessionDir, PERSONA_STATE_FILE) : undefined;
	}

	interface PersonaFiles {
		destination: string;
	}

	interface PersistentFiles {
		global?: PersonaFiles;
		project?: PersonaFiles;
		sharedProject: boolean;
	}

	interface LoadedUserState extends PersistentFiles {
		state: PersonaState;
	}

	async function scopeFiles(
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
		ownSession?: string,
		writing = false,
	): Promise<PersonaFiles | undefined> {
		const requested = scopePath(scope, location);
		if (!requested) return;
		if (scope === "session") return ownSession ? sessionPersonaFiles(ownSession) : undefined;
		const target = nodePath.resolve(requested);
		const authorized = await createSessionPathGuard();
		const destination = await realTarget(target);
		if (await authorized(destination)) return;
		if (writing && (await authorized(await realTarget(`${destination}.bak`)))) return;
		return { destination };
	}

	const peekState = (files?: PersonaFiles): Promise<PersonaState> =>
		files ? new PersonaStore(files.destination).peek() : Promise.resolve(emptyPersonaState());

	async function saveState(files: PersonaFiles, state: PersonaState) {
		await new PersonaStore(files.destination).write(state);
	}

	const invalidStore = (scope: PersonaDefinitionScope) =>
		new Error(
			scope === "session"
				? "The Session persona store must use regular files in this conversation's own artifact directory, not links to another session or any other store."
				: `The ${scope === "global" ? "User" : "Project"} persona store resolves into another session's storage.`,
		);

	async function persistentFiles(location?: PersonaLocation, writingUser = false): Promise<PersistentFiles> {
		const [user, project] = await Promise.all([
			scopeFiles("global", location, undefined, writingUser),
			scopeFiles("project", location),
		]);
		const sharedProject = user !== undefined && user.destination === project?.destination;
		return { global: user, project, sharedProject };
	}

	async function loadUserState(location?: PersonaLocation): Promise<LoadedUserState> {
		const files = await persistentFiles(location);
		return { ...files, state: await peekState(files.global) };
	}

	const readUserState = async (location?: PersonaLocation) => (await loadUserState(location)).state;

	async function storeScope(
		scope: PersonaDefinitionScope,
		location?: PersonaLocation,
	): Promise<PersonaDefinitionScope> {
		if (scope !== "project") return scope;
		return (await persistentFiles(location)).sharedProject ? "global" : scope;
	}

	async function readScope(
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
	): Promise<Record<string, PersonaDefinition>> {
		if (scope === "global") return (await readUserState(location)).personas;
		if (scope === "project") return (await peekState(await scopeFiles(scope, location))).personas;
		if (location?.sessionDir) {
			const own = await readSessionDefinitionDirectory(location.sessionDir);
			return (await peekState(await scopeFiles(scope, location, own))).personas;
		}
		return { ...(memory.get(location?.sessionId ?? "") ?? {}) };
	}

	/** Replace a project or session scope's definitions; global writes go through `store`. */
	async function writeScope(
		scope: "project" | "session",
		personas: Record<string, PersonaDefinition>,
		location: PersonaLocation | undefined,
		storeDestination?: string | null,
	): Promise<void> {
		const write = async (root?: string) => {
			const files = await scopeFiles(scope, location, root, true);
			if (!files) throw invalidStore(scope);
			assertDraftDestination(storeDestination, files.destination);
			const state = await peekState(files);
			state.personas = personas;
			await saveState(files, state);
		};
		if (scope === "project") await write();
		else if (location?.sessionDir)
			await writeSessionDefinition(location.sessionDir, write, location.ensureSessionTranscript);
		else {
			memory.set(location?.sessionId ?? "", personas);
		}
	}

	async function layers(location: PersonaLocation | undefined, override?: Override, user?: LoadedUserState) {
		const [global, session] = await Promise.all([
			user ?? loadUserState(location),
			override?.scope === "session" ? override.personas : readScope("session", location),
		]);
		const { project, sharedProject } = global;
		const ownedProject = sharedProject
			? {}
			: override?.scope === "project"
				? override.personas
				: (await peekState(project)).personas;
		const order = [
			{ scope: "global", personas: override?.scope === "global" ? override.personas : global.state.personas },
			{ scope: "project", personas: ownedProject },
			{ scope: "session", personas: session },
		] satisfies Override[];
		return { order, sharedProject };
	}

	/** A first save can create the Session directory, but must never follow a new link. */
	async function sessionDraft(location: PersonaLocation): Promise<{
		destination?: string | null;
		files?: PersonaFiles;
	}> {
		const dir = location.sessionDir;
		if (!dir) return {};
		const own = await readSessionDefinitionDirectory(dir);
		if (own) {
			const files = sessionPersonaFiles(own);
			return { destination: files?.destination ?? null, files };
		}
		const artifact = await fs.lstat(dir).catch(error => {
			if (!isEnoent(error)) throw error;
			return undefined;
		});
		if (artifact && !artifact.isDirectory()) return { destination: null };
		const prospective = nodePath.join(await realTarget(nodePath.dirname(dir)), nodePath.basename(dir));
		return { destination: sessionPersonaFiles(prospective)?.destination ?? null };
	}

	function assertDraftDestination(expected: string | null | undefined, current: string | null | undefined) {
		if (expected !== undefined && (expected === null || expected !== current)) {
			throw new Error("The Persona store changed; reopen /persona before saving.");
		}
	}

	async function resolve(
		name: string | undefined,
		location: PersonaLocation | undefined,
		override?: Override,
	): Promise<Resolved | undefined> {
		if (!name) return undefined;
		for (const { scope, personas } of (await layers(location, override)).order.reverse()) {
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

	async function resolveFileSource(
		filePath: string,
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
	) {
		const scopeRoot = fileRoot(scope, location);
		const root = scope === "session" ? await readSessionDefinitionDirectory(scopeRoot) : await fs.realpath(scopeRoot);
		if (!root) throw new Error("Session persona files need their own saved transcript and artifact directory");
		const requested = nodePath.resolve(root, filePath);
		const candidate = await fs.realpath(requested);
		// An out-of-scope link cannot authorize a retained broken Markdown
		// reference just because it now points back into the new scope.
		if (
			candidate === root ||
			!isWithin(candidate, root) ||
			(!isWithin(requested, root) && !isWithin(requested, scopeRoot))
		)
			throw new Error(
				scope === "project"
					? "persona file escapes the project config directory"
					: scope === "session"
						? "persona file escapes the session artifact directory"
						: "persona file escapes profile agent root",
			);
		if (await (await createSessionPathGuard(scope === "session" ? root : undefined))(candidate))
			throw new Error("The persona file resolves into another session's storage.");
		if (!(await fs.stat(candidate)).isFile()) throw new Error("Persona source is not a regular file");
		return { candidate, root };
	}

	async function fileInstructions(
		filePath: string,
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
	): Promise<string> {
		if (filePath.startsWith(PERSONA_REPAIR_PREFIX))
			throw new Error("This Persona source needs repair. Replace its file path in /persona before use.");
		const { candidate } = await resolveFileSource(filePath, scope, location);
		const content = await Bun.file(candidate).text();
		if (!content.trim()) throw new Error("persona file is empty");
		return content;
	}

	async function data(id: string, options?: PersonaScopeOptions): Promise<PersonaData> {
		const location = { ...options, sessionId: id };
		const [user, draft] = await Promise.all([
			loadUserState(location),
			options?.scope === "session" && location.sessionDir ? sessionDraft(location) : undefined,
		]);
		const { state } = user;
		const only = options?.scope;
		const storeDestination =
			only === "session"
				? draft?.destination
				: only
					? ((only === "project" ? user.project : user.global)?.destination ?? null)
					: undefined;
		const session = draft
			? { scope: "session" as const, personas: (await peekState(draft.files)).personas }
			: undefined;
		const { order: all, sharedProject } = await layers(location, session, user);
		const { name: active } = await selected(state, location, layerDefiner(all));
		const effective = new Map<string, Resolved>();
		for (const { scope, personas } of all) {
			for (const [name, definition] of Object.entries(personas)) effective.set(name, { scope, definition });
		}
		const pinned =
			belowProjectRedirect(state, location) !== undefined || pinnedAt(state.sessionSources?.[id], location);
		const activeScope = active
			? pinned
				? Object.hasOwn(state.personas, active)
					? "global"
					: undefined
				: effective.get(active)?.scope
			: undefined;
		const items = only
			? ordered(
					all.find(layer => layer.scope === (only === "project" && sharedProject ? "global" : only))?.personas ??
						{},
				).map(([name, definition]) => ({
					name,
					definition,
					scope: only,
				}))
			: [...effective.entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([name, { scope, definition }]) => ({ name, definition, scope }));

		return {
			items: items.map(item => ({
				...item,
				active:
					item.name === active &&
					(item.scope === activeScope || (sharedProject && item.scope === "project" && activeScope === "global")),
			})),
			active,
			activeScope,
			reservedSelections: only
				? reservedSelections(state, location, only === "project" && sharedProject ? "global" : only, all)
				: undefined,
			storeDestination,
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
	async function withUserState<T>(
		location: PersonaLocation | PersonaHost | undefined,
		fn: (state: PersonaState, save: () => Promise<void>) => Promise<T>,
		storeDestination?: string | null,
	): Promise<T> {
		const { global: initial } = await persistentFiles(location, true);
		if (!initial) throw invalidStore("global");
		assertDraftDestination(storeDestination, initial.destination);
		await fs.mkdir(nodePath.dirname(initial.destination), { recursive: true });
		return withFileLock(initial.destination, async () => {
			const stores = await persistentFiles(location, true);
			const files = stores.global;
			assertDraftDestination(storeDestination, files?.destination);
			if (!files || files.destination !== initial.destination) throw invalidStore("global");
			const state = await peekState(files);
			return fn(state, () => saveState(files, state));
		});
	}

	async function updateScope(
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
		update: (personas: Record<string, PersonaDefinition>) => void,
	): Promise<void> {
		if (scope === "global") {
			return withUserState(location, async (state, save) => {
				update(state.personas);
				await save();
			});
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

	/** A copy must not bind this conversation’s raw selection or pending redirects, even after a move. */
	function reservedSelections(
		state: PersonaState,
		location: SessionPersonaLocation,
		scope: PersonaDefinitionScope,
		layers: readonly Override[],
		includeCurrent = true,
	): string[] {
		const names = new Set<string>();
		const project = projectRoot(location);
		for (const [id, name] of Object.entries(state.sessionPersonas)) {
			if (!includeCurrent && id === location.sessionId) continue;
			if (scope === "session" && id !== location.sessionId) continue;
			// sessionSources records the last resolution, not the current cwd after a move.
			// An unresolved selection can bind again if the copy recreates its recorded owner.
			const source = state.sessionSources?.[id];
			const sameOwner =
				source?.scope === scope && (scope === "global" || (scope === "project" && source.project === project));
			const reserve = (candidate: string) => {
				if (
					id === location.sessionId ||
					sameOwner ||
					layers.some(layer => Object.hasOwn(layer.personas, candidate))
				)
					names.add(candidate);
			};
			reserve(name);
			for (const redirect of state.redirects?.[id] ?? []) {
				if (
					redirect.to &&
					(id === location.sessionId || redirect.scope === "global" || redirect.project === project)
				)
					reserve(redirect.to);
			}
		}
		return [...names];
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
		save: () => Promise<void>,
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
		await save();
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
		definesInLayer?: (scope: PersonaDefinitionScope, name: string) => boolean,
	): Promise<{ name: string | undefined; followedUserRename?: true }> {
		const name = state.sessionPersonas[location.sessionId];
		const pending = pendingHere(state, location);
		if (name === undefined || pending.length === 0) return { name };
		const defines = definesInLayer ?? (await definer(location));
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
		return layerDefiner((await layers(location, override)).order);
	}

	function layerDefiner(all: readonly Override[]) {
		return (scope: PersonaDefinitionScope, name: string) =>
			Object.hasOwn(all.find(layer => layer.scope === scope)?.personas ?? {}, name);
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
		return withUserState(location, async (current, save) => {
			const pinned =
				belowProjectRedirect(current, location) !== undefined ||
				pinnedAt(current.sessionSources?.[location.sessionId], location);
			const { name, followedUserRename } = await selected(current, location);
			await persistSelection(save, current, location, name, pinned, followedUserRename);
			return name;
		});
	}

	/** Before definitions change, settle the editing session's own redirects against the layers before the edit. */
	async function settleBeforeEdit(location: PersonaLocation | undefined): Promise<void> {
		const sessionId = location?.sessionId;
		if (!sessionId) return;
		const state = await readUserState(location);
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
		async fileInstructions(filePath, scope, location) {
			const effective = await storeScope(scope, location);
			return fileInstructions(filePath, effective, location);
		},
		async show(name, location) {
			return JSON.stringify((await required(name, location)).definition, null, 2);
		},
		async status(id, location) {
			const d = await data(id, location);
			return d.active ? `Persona: ${d.active}${d.warning ? ` (warning: ${d.warning})` : ""}` : "Persona: off";
		},
		async use(name, host) {
			const id = host.sessionId;
			const definition = await withUserState(host, async (state, save) => {
				const resolved = await required(name, host);
				await source(resolved.definition, resolved.scope, host);
				select(state, id, name, sourceOf(resolved, host));
				await save();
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
			await withUserState(host, async (state, save) => {
				select(state, id, undefined, undefined);
				await save();
			});
			warnings.delete(id);
			host.invalidatePromptCache();
			setUi(host.ui);
			return "Persona off.";
		},
		async delete(name, host, explicitScope) {
			const currentId = host.sessionId;
			const { selection, before, after } = await withUserState(host, async (state, save) => {
				const scope = await storeScope(explicitScope ?? (await required(name, host)).scope, host);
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
					await save();
				} else {
					await writeScope(scope, remaining, host);
					if (
						scope === "project" &&
						redirectProjectDeletions(state, currentId, new Set([name]), projectRoot(host))
					)
						await save();
					await persistSelection(save, state, host, selection, pinned, carryPin);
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
			const scope = await storeScope(options?.scope ?? "global", options);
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
			const scope = await storeScope(options?.scope ?? "global", options);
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
			const requested = options?.scope ?? "global";
			const pinnedDestination = options?.storeDestination;
			const locate = async () => {
				if (requested === "session") {
					if (pinnedDestination !== undefined)
						assertDraftDestination(pinnedDestination, (await sessionDraft(host)).destination);
					return requested;
				}
				const { global, project, sharedProject } = await persistentFiles(host);
				assertDraftDestination(pinnedDestination, (requested === "project" ? project : global)?.destination);
				return requested === "project" && sharedProject ? "global" : requested;
			};
			const scope = await locate();
			const keepSelection = options?.keepSelection === true;
			for (const name of Object.keys(personas)) validName(name);
			if (!keepSelection && active !== undefined && !Object.hasOwn(personas, active))
				throw new Error(`Unknown persona: ${active}`);
			const id = host.sessionId;
			const { selection, previous, next } = await withUserState(
				host,
				async (state, save) => {
					const { name: previousName, followedUserRename } = await selected(state, host);
					const wasPinned =
						pinnedAt(state.sessionSources?.[id], host) || belowProjectRedirect(state, host) !== undefined;
					const previous = await resolveSelection(previousName, host, wasPinned);
					const before = scope === "global" ? state.personas : await readScope(scope, host);
					if (options?.expectedDefinitions !== undefined) {
						if (!Bun.deepEquals(before, options.expectedDefinitions))
							throw new Error("Persona definitions changed; reopen /persona before saving.");
						if (options.copyNames?.size || renames.size) {
							const protectedNames = new Set([...(options.copyNames ?? []), ...renames.values()]);
							const { order } = await layers(host, { scope, personas: before });
							for (const name of reservedSelections(state, host, scope, order, keepSelection)) {
								if (!Object.hasOwn(before, name) && protectedNames.has(name))
									throw new Error(`Persona '${name}' is already selected; choose another name.`);
							}
						}
					}
					for (const [name, definition] of Object.entries(personas)) {
						const stored = before[name];
						// Keep an unchanged broken file editable, but never accept a new
						// invalid row, edit or selection on the strength of an old path.
						if (
							definition.source.kind === "file" &&
							(keepSelection || active !== name) &&
							stored?.mode === definition.mode &&
							(stored.literal ?? "") === (definition.literal ?? "") &&
							(stored.inheritToTasks ?? false) === (definition.inheritToTasks ?? false) &&
							Bun.deepEquals(stored.source, definition.source)
						)
							continue;
						try {
							await source(definition, scope, host, true);
						} catch (error) {
							throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
						}
					}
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
					const resolvedNext = await resolveSelection(selection, host, fallback, override);
					const next =
						keepSelection &&
						scope === "project" &&
						previous?.scope === "project" &&
						selection !== previousName &&
						resolvedNext?.scope === "session"
							? undefined
							: resolvedNext;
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
					if (pinnedDestination !== undefined && (await locate()) !== scope)
						throw new Error("The Persona store changed; reopen /persona before saving.");
					options?.beforeWrite?.();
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
						await save();
					} else {
						await writeScope(scope, personas, host, pinnedDestination);
						if (scope === "project") {
							const project = projectRoot(host);
							const renamed = new Map([...removed].filter(([, to]) => to !== null));
							const deleted = new Set([...removed].filter(([, to]) => to === null).map(([from]) => from));
							redirectSelections(state, id, renamed, { scope: "project", project });
							const below = redirectProjectDeletions(state, id, deleted, project);
							if ((renamed.size > 0 && state.redirects) || below) await save();
						}
						await persistSelection(save, state, host, selection, pinned, carryPin);
					}
					return { selection, previous, next };
				},
				scope === "global" ? pinnedDestination : undefined,
			);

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
			const state = await readUserState(host);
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
				const recorded = (settling ? await readUserState(host) : state).sessionSources?.[id];
				const pinned = pinnedAt(recorded, host);
				const resolved = await resolveSelection(name, host, pinned);
				if (!resolved) throw new Error("selected persona no longer exists");
				// A pin made in another project stays until the session is back there.
				const keepPin = recorded?.pinned === true && !pinned;
				if (!keepPin && !sameSource(sourceOf(resolved, host, pinned), recorded))
					// Record where the selection resolves now, so later redirects know what this session used.
					await withUserState(host, async (current, save) => {
						if (current.sessionPersonas[id] === name && pendingHere(current, host).length === 0)
							await persistSelection(save, current, host, name, pinnedAt(current.sessionSources?.[id], host));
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
