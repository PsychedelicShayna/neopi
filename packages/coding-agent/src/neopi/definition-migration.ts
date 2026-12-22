import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getProjectAgentDir,
	getSessionsDir,
	isEnoent,
	logger,
	stableStringifyJson,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import {
	DEFINITION_JOURNAL,
	DEFINITION_LAYOUT,
	DEFINITION_LAYOUT_FILE,
	definitionLayoutFloor,
	LIVE_MIGRATION_FILES,
	LIVE_MIGRATION_OWNER,
} from "../cli/definition-layout";
import { claimDefinitionPublication } from "../cli/update-install";
import { Settings, settings as globalSettings } from "../config/settings";
import {
	DEFAULT_LIVE_PERSONA,
	defaultLiveInstructions,
	livePersonaLayer,
	type LivePersonaDefinition,
	type LivePersonaState,
	validateCustomName,
	validatedLivePersonaName,
	validateLivePersonaState,
} from "../live/personas";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "../live/settings";
import {
	createSessionPathGuard,
	isWithin,
	readSessionDefinitionDirectory,
	realTarget,
	sessionPersonaFiles,
	writeSessionDefinition,
} from "../session/definition-artifacts";
import { migrateChains } from "../chains/config";
import { recoverOrphanedBackups } from "../session/session-listing";
import { FileSessionStorage } from "../session/session-storage";
import { writeFileAtomically } from "../utils/atomic-file";
import { isRecord, isStringRecord } from "./json-state";
import {
	emptyPersonaState,
	PERSONA_REPAIR_PREFIX,
	PERSONA_STATE_FILE,
	type PersonaState,
	validatePersonaState,
} from "./persona-state";

const OLD_PERSONAS = "omomp-persona.json";

async function readOptional(file: string): Promise<unknown> {
	try {
		return await Bun.file(file).json();
	} catch (error) {
		if (!isEnoent(error)) throw error;
		// A dangling link is not a missing source.
		try {
			await fs.lstat(file);
		} catch (statError) {
			if (isEnoent(statError)) return;
			throw statError;
		}
		throw error;
	}
}

function insert<T>(definitions: Record<string, T>, name: string, value: T, reserved = false): string {
	let target = name;
	for (let i = 1; (reserved && i === 1) || Object.hasOwn(definitions, target); i++)
		target = `${name} (migrated)${i === 1 ? "" : ` ${i}`}`;
	Object.defineProperty(definitions, target, { value, enumerable: true, writable: true, configurable: true });
	return target;
}

// Receipt precedes publication. If a process dies between the two atomic writes,
// distinguish its exact output from a new collision before planning a retry.
interface Receipt {
	done: string[];
	pending?: { owner: string; digest: string; live?: LiveImport };
}

// Only fingerprint the imported subset: a later, unrelated config edit must
// not turn an interrupted selection write into a second definition import.
interface LiveImport {
	names: string[];
	codex: boolean;
	defaultIngest: boolean;
	active?: string;
	renamed?: Record<string, string>;
}

function liveDigest(state: LivePersonaState, plan: LiveImport): string {
	return digest([
		plan.names.map(name => state.personas[name]),
		plan.codex ? state.codex : null,
		plan.defaultIngest ? state.defaultIngest : null,
	]);
}

function mergeLive(
	state: LivePersonaState,
	sources: unknown[],
	agent: string,
	notices: string[],
	interrupted?: LiveImport,
): LiveImport {
	const plan: LiveImport = { names: [], codex: false, defaultIngest: false };
	// A concurrent edit may have changed just one entry after publication.
	// Reuse only intact assignments recorded by the interrupted import.
	const remaining = new Set(interrupted?.names);
	const assign = (name: string, definition: LivePersonaDefinition, reserved = false) => {
		for (const previous of remaining) {
			if ((reserved || previous !== name) && !previous.startsWith(`${name} (migrated)`)) continue;
			if (!Bun.deepEquals(state.personas[previous], definition)) continue;
			remaining.delete(previous);
			plan.names.push(previous);
			return previous;
		}
		const assigned = insert(state.personas, name, definition, reserved);
		remaining.delete(assigned);
		plan.names.push(assigned);
		return assigned;
	};
	for (const [index, source] of sources.entries()) {
		if (source === undefined) continue;
		if (
			!isRecord(source) ||
			source.schemaVersion !== 1 ||
			(source.active !== undefined && typeof source.active !== "string")
		)
			throw new Error("Invalid legacy live persona state");
		if (!isRecord(source.personas)) throw new Error("Invalid legacy live persona definitions");
		const { Codex, ...custom } = source.personas;
		if (Codex !== undefined && source.codex !== undefined) insert(custom, "Codex (migrated)", Codex);
		const renamed = new Map<string, string>();
		for (const [name, definition] of Object.entries(custom)) {
			try {
				validateCustomName(name);
			} catch {
				// Only repair the name. The definition still goes through normal validation.
				delete custom[name];
				renamed.set(insert(custom, "Legacy", definition, true), name);
			}
		}
		const old = validateLivePersonaState({
			personas: custom,
			defaultIngest: source.defaultIngest,
			codex: source.codex ?? Codex,
		});
		if (old.defaultIngest) {
			if (
				!state.defaultIngest ||
				(interrupted?.defaultIngest &&
					!plan.defaultIngest &&
					Bun.deepEquals(state.defaultIngest, old.defaultIngest))
			) {
				state.defaultIngest = old.defaultIngest;
				plan.defaultIngest = true;
			} else {
				assign("Default", { instructions: defaultLiveInstructions, ingest: old.defaultIngest }, true);
			}
		}
		if (old.codex) {
			if (!state.codex || (interrupted?.codex && !plan.codex && Bun.deepEquals(state.codex, old.codex))) {
				state.codex = old.codex;
				plan.codex = true;
			} else assign("Codex (migrated)", old.codex);
		}
		for (const [name, def] of Object.entries(old.personas)) {
			const assigned = assign(name, def);
			const original = renamed.get(name) ?? name;
			if (original !== name) {
				const aliases = (plan.renamed ??= Object.create(null));
				if (!Object.hasOwn(aliases, original)) aliases[original] = assigned;
				const file = path.join(agent, LIVE_MIGRATION_FILES[index]!);
				logger.warn("Renamed invalid legacy live persona", { file, name: original, assigned });
				notices.push(`${file}: renamed live persona ${JSON.stringify(original)} to ${assigned}`);
			}
			if (source.active === original && original !== DEFAULT_LIVE_PERSONA) plan.active ??= assigned;
		}
		plan.active ??= source.active;
	}
	return plan;
}

function digest(value: unknown): string {
	return new Bun.CryptoHasher("sha256").update(stableStringifyJson(value)).digest("hex");
}

async function normalizeSources(
	state: PersonaState,
	root: string,
	kind: "User" | "Project" | "Session",
	shared: boolean,
	notices: string[],
) {
	const session = kind === "Session";
	for (const [name, def] of Object.entries(state.personas)) {
		const source = def.source;
		if (source.kind !== "file") continue;
		const oldRoot = "legacyRoot" in source ? source.legacyRoot : undefined;
		if (oldRoot === undefined && !shared) continue;
		if (oldRoot !== undefined && (typeof oldRoot !== "string" || !path.isAbsolute(oldRoot)))
			throw new Error("Invalid Persona source root");
		const original = path.resolve(oldRoot ?? root, source.path);
		try {
			const origin = await fs.realpath(oldRoot ?? root);
			const foreignRoot = oldRoot !== undefined && kind !== "User" && origin !== (await fs.realpath(root));
			const file = await fs.realpath(original);
			if (
				!foreignRoot &&
				isWithin(file, origin) &&
				(!session || isWithin(file, root)) &&
				!(await (
					await createSessionPathGuard(session ? root : undefined)
				)(file)) &&
				(await fs.stat(file)).isFile()
			) {
				// A former shared store may be opened from a different project tomorrow.
				const content = await Bun.file(file).text();
				if (content.trim()) {
					def.source = { kind: "inline", content };
					continue;
				}
			}
		} catch {
			// A broken prompt is repairable; it must not block importing the roster.
		}
		// Retain the original location, not a symlink target or a same-named User file.
		def.source = { kind: "file", path: `${PERSONA_REPAIR_PREFIX}${original}` };
		notices.push(`${kind} persona ${name}: cannot read ${original}; repair its file in /persona`);
	}
}

const initialized = new WeakSet<Settings>();

/** Migrate only for hosts which opted into the startup cutover, not SDK or in-memory sessions. */
export async function migrateWorkspaceDefinitions(settings: Settings, cwd: string, artifactsDir?: string) {
	if (!initialized.has(settings === globalSettings ? Settings.instance : settings)) return;
	return migrateOwners(settings, cwd, artifactsDir, undefined, false);
}

/** Run before session discovery; never from a picker or a prompt reader. */
export async function migrateDefinitions(
	settings: Settings,
	cwd: string,
	sessionDir?: string,
	sessionSearchDir?: string,
): Promise<string | undefined> {
	const notice = await migrateOwners(settings, cwd, sessionDir, sessionSearchDir, true);
	initialized.add(settings === globalSettings ? Settings.instance : settings);
	return notice;
}

async function migrateOwners(
	settings: Settings,
	cwd: string,
	sessionDir: string | undefined,
	sessionSearchDir: string | undefined,
	startup: boolean,
): Promise<string | undefined> {
	const agent = settings.getAgentDir();
	const marker = path.join(agent, DEFINITION_LAYOUT_FILE);
	const journal = path.join(agent, DEFINITION_JOURNAL);
	await fs.mkdir(agent, { recursive: true });
	return withFileLock(marker, async () => {
		const floor = await definitionLayoutFloor(agent);
		if (floor > DEFINITION_LAYOUT)
			throw new Error(`This profile requires definition layout ${floor}; update NeoPi before opening it.`);
		const raw = await readOptional(journal);
		if (
			raw !== undefined &&
			(!isRecord(raw) ||
				!Array.isArray(raw.done) ||
				!raw.done.every(x => typeof x === "string") ||
				(raw.pending !== undefined &&
					(!isRecord(raw.pending) ||
						typeof raw.pending.owner !== "string" ||
						typeof raw.pending.digest !== "string" ||
						(raw.pending.live !== undefined &&
							(!isRecord(raw.pending.live) ||
								!Array.isArray(raw.pending.live.names) ||
								!raw.pending.live.names.every(name => typeof name === "string") ||
								typeof raw.pending.live.codex !== "boolean" ||
								typeof raw.pending.live.defaultIngest !== "boolean" ||
								(raw.pending.live.renamed !== undefined && !isStringRecord(raw.pending.live.renamed)) ||
								(raw.pending.live.active !== undefined && typeof raw.pending.live.active !== "string"))))))
		)
			throw new Error(`Invalid definition migration record: ${journal}`);
		const receipt: Receipt = raw === undefined ? { done: [] } : (raw as unknown as Receipt);
		const save = () => writeFileAtomically(journal, JSON.stringify(receipt));
		const notices: string[] = [];
		const finish = async (owner: string) => {
			if (receipt.pending?.owner === owner) delete receipt.pending;
			receipt.done.push(owner);
			await save();
		};
		// A crash must never leave data requiring a newer reader without its floor.
		if (floor < DEFINITION_LAYOUT) {
			await using _publication = await claimDefinitionPublication(agent);
			await writeFileAtomically(marker, `${DEFINITION_LAYOUT}\n`);
		}
		// RAM sync copies this journal together with the agent tree. Only owners
		// inside it move; external projects and custom session roots stay absolute.
		const realAgent = await fs.realpath(agent);
		const ownerKey = (file: string) => {
			for (const base of [agent, realAgent]) {
				if (isWithin(file, base)) return `agent:${path.relative(base, file)}`;
			}
			return file;
		};
		const userFile = await realTarget(path.join(agent, PERSONA_STATE_FILE));
		const migratePersonas = async (root: string, kind: "User" | "Project" | "Session") => {
			const legacy = path.join(root, OLD_PERSONAS);
			const session = kind === "Session";
			if (session) {
				const entry = await fs.lstat(legacy).catch(error => {
					if (!isEnoent(error)) throw error;
				});
				if (!sessionPersonaFiles(root) || (entry && !entry.isFile()))
					throw new Error(`Unsafe Session persona store: ${root}`);
			}
			const destination = await realTarget(path.join(root, PERSONA_STATE_FILE));
			const guard = await createSessionPathGuard(session ? root : undefined);
			const source = await realTarget(legacy);
			if ((await guard(destination)) || (await guard(source)))
				throw new Error(`Foreign Session persona store: ${root}`);
			const shared = kind === "Project" && destination === userFile;
			// Don't create an empty project directory just to take its lock.
			if (
				!(await Bun.file(destination).exists()) &&
				!(await fs.lstat(legacy).catch(error => {
					if (!isEnoent(error)) throw error;
				}))
			)
				return;
			// A completed receipt is immutable. Avoid contending with an editor
			// on every startup, but re-read under the owner lock before importing.
			const file = `${destination}.migration.json`;
			const key = path.relative(path.dirname(destination), source);
			const readRecords = async () => {
				const entry = await fs.lstat(file).catch(error => {
					if (!isEnoent(error)) throw error;
				});
				if (entry && !entry.isFile()) throw new Error(`Unsafe Persona migration record: ${file}`);
				const records = entry ? await readOptional(file) : {};
				if (!isRecord(records)) throw new Error(`Invalid Persona migration record: ${file}`);
				return records;
			};
			if ((await readRecords())[key] === true) return;
			const migrate = async () => {
				const records = await readRecords();
				const pending = Object.hasOwn(records, key) ? records[key] : undefined;
				if (pending === true) return;
				if (pending !== undefined && !isStringRecord(pending))
					throw new Error(`Invalid Persona migration record: ${file}`);
				const saveRecord = (assignments: true | Record<string, string>) =>
					writeFileAtomically(file, JSON.stringify({ ...records, [key]: assignments }));
				const previous = await readOptional(legacy);
				const current = await readOptional(destination);
				if (pending && previous === undefined)
					throw new Error(`Missing interrupted Persona migration input: ${legacy}`);
				const original = structuredClone(current);
				const state = current === undefined ? emptyPersonaState() : validatePersonaState(current);
				const names = new Map<string, string>();
				await normalizeSources(state, root, kind, false, notices);
				if (previous !== undefined && source !== destination) {
					const old = validatePersonaState(previous);
					await normalizeSources(old, root, kind, shared, notices);
					for (const [name, def] of Object.entries(old.personas)) {
						const assigned = pending && Object.hasOwn(pending, name) ? pending[name] : undefined;
						names.set(
							name,
							assigned !== undefined && Bun.deepEquals(state.personas[assigned], def)
								? assigned
								: insert(state.personas, name, def),
						);
					}
					for (const [id, name] of Object.entries(old.sessionPersonas))
						if (!Object.hasOwn(state.sessionPersonas, id)) {
							const scope = kind === "User" ? "global" : kind === "Project" ? "project" : "session";
							const selection = old.sessionSources?.[id];
							const local = (layer: string, project?: string) =>
								layer === scope && (scope !== "project" || project === root);
							state.sessionPersonas[id] =
								!selection || local(selection.scope, selection.project) ? (names.get(name) ?? name) : name;
							if (selection) (state.sessionSources ??= {})[id] = selection;
							const redirects = old.redirects?.[id];
							if (redirects)
								(state.redirects ??= {})[id] = redirects.map(r => ({
									...r,
									from: local(r.scope, r.project) ? (names.get(r.from) ?? r.from) : r.from,
									to:
										r.to !== null && (r.belowProject ? scope === "global" : local(r.scope, r.project))
											? (names.get(r.to) ?? r.to)
											: r.to,
								}));
						}
				}
				if (!Bun.deepEquals(state, original ?? emptyPersonaState())) {
					if (previous !== undefined) await saveRecord(Object.fromEntries(names));
					if (!Bun.deepEquals(await readOptional(destination), original))
						throw new Error(`Persona store changed during migration: ${destination}. Retry startup.`);
					await writeFileAtomically(destination, `${JSON.stringify(state, null, 2)}\n`);
					notices.push(`${kind} personas (${Object.keys(state.personas).length})`);
				}
				if (previous !== undefined) await saveRecord(true);
			};
			if (session) await writeSessionDefinition(root, migrate);
			else await withFileLock(destination, migrate);
		};
		const liveOwner = LIVE_MIGRATION_OWNER;
		if (startup && receipt.done.includes(liveOwner)) {
			// Another launch may have committed after this instance loaded Settings.
			await settings.recheckSettingsFiles();
		} else if (startup) {
			const sources = await Promise.all(LIVE_MIGRATION_FILES.map(file => readOptional(path.join(agent, file))));
			if (sources.every(source => source === undefined) && receipt.pending?.owner !== liveOwner)
				await finish(liveOwner);
			else {
				if (receipt.pending && receipt.pending.owner !== liveOwner)
					throw new Error(`Finish the interrupted definition migration in ${receipt.pending.owner} first.`);
				for (;;) {
					await settings.reloadFromDisk();
					const state = structuredClone(livePersonaLayer(settings, "global"));
					const pending = receipt.pending;
					let plan = pending?.live;
					if (!plan || pending?.digest !== liveDigest(state, plan)) {
						if (sources.every(source => source === undefined))
							throw new Error("Missing interrupted live persona migration inputs");
						plan = mergeLive(state, sources, agent, notices, plan);
						receipt.pending = { owner: liveOwner, digest: liveDigest(state, plan), live: plan };
						await save();
						const result = await settings.persistWithReceipt(() =>
							settings.writeScopeValue(cfgLivePersonaDefinitions, state, "global"),
						);
						if (result.status === "conflict") continue;
						await settings.reloadFromDisk();
						if (!Bun.deepEquals(livePersonaLayer(settings, "global"), state))
							throw new Error("Live persona definitions changed during migration. Retry startup.");
					}
					// Selection is a separate setting. Never publish it before the definitions,
					// and never replace a newer explicit selection with the legacy default.
					const selected = settings.readScopeValue(cfgLivePersona, "global");
					const active =
						selected === undefined
							? plan.active
							: typeof selected === "string" &&
								  plan.renamed &&
								  Object.hasOwn(plan.renamed, selected) &&
								  validatedLivePersonaName(selected, state) !== selected
								? plan.renamed[selected]
								: undefined;
					if (active !== undefined) {
						const result = await settings.persistWithReceipt(() =>
							settings.writeScopeValue(cfgLivePersona, active, "global"),
						);
						if (result.status === "conflict") continue;
						await settings.reloadFromDisk();
						if (settings.readScopeValue(cfgLivePersona, "global") !== active)
							throw new Error("Live persona selection changed during migration. Retry startup.");
					}
					if (receipt.pending?.digest !== liveDigest(livePersonaLayer(settings, "global"), plan))
						throw new Error("Live persona definitions changed during migration. Retry startup.");
					await finish(liveOwner);
					notices.push(`User live personas (${Object.keys(state.personas).length})`);
					break;
				}
			}
		}
		if (startup) await migratePersonas(agent, "User");
		const project = getProjectAgentDir(cwd);
		if (project !== agent) await migratePersonas(project, "Project");
		const sessions = getSessionsDir(agent);
		const scanSessions = async (directory: string, recursive: boolean) => {
			const key = ownerKey(directory);
			if (receipt.done.includes(key)) return;
			const recovered = new Set<string>();
			const files = new Bun.Glob(`${recursive ? "**" : "*"}/{${OLD_PERSONAS},${PERSONA_STATE_FILE}}`);
			if (
				await fs.stat(directory).catch(error => {
					if (!isEnoent(error)) throw error;
				})
			) {
				for await (const file of files.scan({ cwd: directory, absolute: true, dot: true, followSymlinks: false })) {
					const artifacts = path.dirname(file);
					const container = path.dirname(artifacts);
					let root = await readSessionDefinitionDirectory(artifacts);
					if (!root && !recovered.has(container)) {
						// Match picker recovery before closing the directory receipt.
						recovered.add(container);
						await recoverOrphanedBackups(container, new FileSessionStorage());
						root = await readSessionDefinitionDirectory(artifacts);
					}
					if (root) await migratePersonas(root, "Session");
				}
			}
			await finish(key);
		};
		if (startup) await scanSessions(sessions, true);
		if (sessionSearchDir && !isWithin(path.resolve(sessionSearchDir), sessions))
			await scanSessions(path.resolve(sessionSearchDir), false);
		if (sessionDir) {
			const root = await readSessionDefinitionDirectory(sessionDir);
			if (root) await migratePersonas(root, "Session");
		}
		// A malformed optional roster must not keep the operator out of NeoPi.
		try {
			const chains = await migrateChains(cwd, agent);
			if (chains) notices.push(chains);
		} catch (error) {
			notices.push(`Prompt chain import failed; repair the source and restart: ${String(error)}`);
		}
		return notices.length ? `Migrated definitions: ${notices.join("; ")}.` : undefined;
	});
}
