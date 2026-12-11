/**
 * Session-selected system-prompt personas (`/persona`).
 *
 * Definitions live in three scopes, resolved session > project > global:
 * - global: `<agentDir>/neopi-persona.json` (legacy `omomp-persona.json` is
 *   read until the first write), which also holds every session's selection;
 * - project: `<cwd>/.omp/neopi-persona.json`;
 * - session: `neopi-persona.json` in the session's artifact directory, or
 *   process memory for a session without a transcript file.
 * The session applies its selection in {@link PersonaFeature.apply} while
 * preparing each agent turn, before extension `before_agent_start` handlers
 * see the prompt.
 */
import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { getAgentDir, getProjectAgentDir, getProjectDir } from "@oh-my-pi/pi-utils";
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
	/** Scope each selection resolved to when chosen; absent means global (pre-scope state). */
	sessionPersonaScopes?: Record<string, PersonaDefinitionScope>;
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

/** Locate a session's persona scopes from its manager. */
export function sessionPersonaLocation(manager: AgentSessionManagerHandle): PersonaLocation {
	return {
		sessionId: manager.getSessionId(),
		cwd: manager.getCwd(),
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
		(v.sessionPersonaScopes !== undefined &&
			!(
				isRecord(v.sessionPersonaScopes) &&
				Object.values(v.sessionPersonaScopes).every(scope =>
					PERSONA_DEFINITION_SCOPES.includes(scope as PersonaDefinitionScope),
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
	 * Replace every persona definition of one scope at once (the configuration
	 * menu's save). For the global scope, `renames` maps on-disk names to their
	 * new names so other sessions keep their selection, and other sessions'
	 * selections of removed personas are dropped. `active` becomes this
	 * session's selection unless `options.keepSelection`.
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

	async function fileInstructions(
		filePath: string,
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
	): Promise<string> {
		const root = await fs.realpath(scope === "project" ? projectRoot(location) : agentRoot());
		const candidate = await fs.realpath(nodePath.resolve(root, filePath));
		const rel = nodePath.relative(root, candidate);
		if (rel === "" || rel.startsWith("..") || nodePath.isAbsolute(rel))
			throw new Error(
				scope === "project"
					? "persona file escapes the project config directory"
					: "persona file escapes profile agent root",
			);
		const content = await Bun.file(candidate).text();
		if (!content.trim()) throw new Error("persona file is empty");
		return content;
	}

	async function data(id: string, options?: PersonaScopeOptions): Promise<PersonaData> {
		const location = { ...options, sessionId: id };
		const active = (await store.read()).sessionPersonas[id];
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

	async function updateScope(
		scope: PersonaDefinitionScope,
		location: PersonaLocation | undefined,
		update: (personas: Record<string, PersonaDefinition>) => void,
	): Promise<void> {
		if (scope === "global") {
			const state = await store.read();
			update(state.personas);
			await store.write(state);
			return;
		}
		const personas = await readScope(scope, location);
		update(personas);
		await writeScope(scope, personas, location);
	}

	function clearAnnotations(id: string) {
		for (const key of annotated) if (key.startsWith(`${id}\0`)) annotated.delete(key);
	}

	function select(state: PersonaState, id: string, selection?: { name: string; scope: PersonaDefinitionScope }) {
		if (selection) {
			state.sessionPersonas[id] = selection.name;
			state.sessionPersonaScopes = { ...state.sessionPersonaScopes, [id]: selection.scope };
			return;
		}
		delete state.sessionPersonas[id];
		if (state.sessionPersonaScopes) delete state.sessionPersonaScopes[id];
	}

	/** Record this session's selection unless it is already stored as given. */
	async function persistSelection(id: string, selection: { name: string; scope: PersonaDefinitionScope } | undefined) {
		const state = await store.read();
		const name = state.sessionPersonas[id];
		const scope = name ? (state.sessionPersonaScopes?.[id] ?? "global") : undefined;
		if (name === selection?.name && scope === selection?.scope) return;
		select(state, id, selection);
		await store.write(state);
	}

	/**
	 * Carry other sessions' global selections across a global save or delete.
	 * Their project and session scopes are unknown here, so selections made
	 * from those scopes are left alone.
	 */
	function reconcileGlobalSelections(
		state: PersonaState,
		currentId: string,
		renames: ReadonlyMap<string, string>,
		personas: Record<string, PersonaDefinition>,
	) {
		for (const [id, selected] of Object.entries(state.sessionPersonas)) {
			if (id === currentId || (state.sessionPersonaScopes?.[id] ?? "global") !== "global") continue;
			const renamed = renames.get(selected) ?? selected;
			if (Object.hasOwn(personas, renamed)) state.sessionPersonas[id] = renamed;
			else select(state, id);
		}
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
			const { scope, definition } = await required(name, host);
			await source(definition, scope, host);
			const state = await store.read();
			select(state, id, { name, scope });
			await store.write(state);
			warnings.delete(id);
			clearAnnotations(id);
			announce(host, name, definition);
			host.invalidatePromptCache();
			setUi(host.ui, name);
			return `Persona '${name}' active for this session.`;
		},
		async off(host) {
			const id = host.sessionId;
			const state = await store.read();
			select(state, id);
			await store.write(state);
			warnings.delete(id);
			host.invalidatePromptCache();
			setUi(host.ui);
			return "Persona off.";
		},
		async delete(name, host, explicitScope) {
			const currentId = host.sessionId;
			const scope = explicitScope ?? (await required(name, host)).scope;
			const remaining = await readScope(scope, host);
			if (!Object.hasOwn(remaining, name)) throw new Error(`Unknown persona: ${name}`);
			delete remaining[name];
			const state = await store.read();
			const currentSelection = state.sessionPersonas[currentId];
			const before = await resolve(currentSelection, host);
			const after = await resolve(currentSelection, host, { scope, personas: remaining });
			const selection = currentSelection && after ? { name: currentSelection, scope: after.scope } : undefined;
			if (scope === "global") {
				state.personas = remaining;
				reconcileGlobalSelections(state, currentId, new Map(), remaining);
				select(state, currentId, selection);
				await store.write(state);
			} else {
				await writeScope(scope, remaining, host);
				await persistSelection(currentId, selection);
			}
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
			const scope = options?.scope ?? "global";
			if (Object.hasOwn(await readScope(scope, options), name)) throw new Error(`Persona already exists: ${name}`);
			await source(definition, scope, options);
			await updateScope(scope, options, personas => {
				personas[name] = definition;
			});
			return `Created persona '${name}'.`;
		},
		async edit(name, definition, options) {
			validName(name);
			const scope = options?.scope ?? "global";
			if (!Object.hasOwn(await readScope(scope, options), name)) throw new Error(`Unknown persona: ${name}`);
			await source(definition, scope, options);
			await updateScope(scope, options, personas => {
				personas[name] = definition;
			});
			return `Updated persona '${name}'.`;
		},
		async clone(from, name, location) {
			validName(name);
			const { scope, definition } = await required(from, location);
			if (Object.hasOwn(await readScope(scope, location), name)) throw new Error(`Persona already exists: ${name}`);
			await updateScope(scope, location, personas => {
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
			const state = await store.read();
			const previousName = state.sessionPersonas[id];
			const previous = await resolve(previousName, host);
			let selection = active;
			if (keepSelection)
				selection =
					previousName && previous?.scope === scope ? (renames.get(previousName) ?? previousName) : previousName;
			const next = await resolve(selection, host, { scope, personas });
			if (!next) selection = undefined;

			const nextSelection = selection && next ? { name: selection, scope: next.scope } : undefined;
			if (scope === "global") {
				state.personas = personas;
				reconcileGlobalSelections(state, id, renames, personas);
				select(state, id, nextSelection);
				await store.write(state);
			} else {
				await writeScope(scope, personas, host);
				await persistSelection(id, nextSelection);
			}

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
			const name = state.sessionPersonas[id];
			if (!name) return undefined;
			try {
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
