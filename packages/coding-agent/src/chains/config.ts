/** User → enclosing projects → owned Session. YAML is only an input to the startup importer. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import type {
	ChainConfig,
	ChainConfigScope,
	ChainStep,
	ChainsConfigDoc,
} from "../modes/view-model/overlays/chain-types";
import { patchRosterToml } from "../advisor/config";
import { orderedConfigCandidatePaths, readBoundedText } from "../advisor/watchdog";
import { convertSettingsYamlToToml } from "../config/settings-to-toml";
import {
	createSessionPathGuard,
	readSessionDefinitionDirectory,
	realTarget,
	writeSessionDefinition,
} from "../session/definition-artifacts";
import { BUILTIN_TOOL_NAMES, normalizeToolNames } from "../tools/builtin-names";
import { writeFileAtomically } from "../utils/atomic-file";

const CHAINS_FILE_NAME = "CHAINS.toml";

const KNOWN_TOOL_NAMES = new Set<string>(BUILTIN_TOOL_NAMES);

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

type ParseMode = "runtime" | "editor" | "preflight";

function parseTools(value: unknown, where: string, warnings: string[], mode: ParseMode): string[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) {
		warnings.push(`${where}: tools must be a list — ignored`);
		return undefined;
	}
	if (value.some(item => typeof item !== "string")) warnings.push(`${where}: tools must be names`);
	const names = normalizeToolNames(value.filter((item): item is string => typeof item === "string"));
	const known = names.filter(name => {
		if (KNOWN_TOOL_NAMES.has(name)) return true;
		// Unknown names survive editor load. Only the proposed roster must resolve them.
		if (mode !== "preflight")
			warnings.push(`${where}: unknown tool "${name}"${mode === "runtime" ? " — dropped" : ""}`);
		return false;
	});
	const tools = mode === "editor" ? names : known;
	return tools.length > 0 ? tools : undefined;
}

function parseStep(raw: unknown, where: string, warnings: string[], mode: ParseMode): ChainStep | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		warnings.push(`${where}: expected a mapping — step dropped`);
		return undefined;
	}
	const entry = raw as Record<string, unknown>;
	const name = stringField(entry.name)?.trim();
	const prompt = stringField(entry.prompt);
	if (!name || !prompt) {
		warnings.push(`${where}: a step needs a name and a prompt — step dropped`);
		return undefined;
	}
	// Carry unrecognized metadata with its step through reordering, copy and save.
	const { enabled, model: rawModel, tools: rawTools, context, systemPrompt, ...fields } = entry;
	if (
		(enabled != null && typeof enabled !== "boolean") ||
		(context != null && typeof context !== "boolean") ||
		(rawModel != null && typeof rawModel !== "string") ||
		(systemPrompt != null && typeof systemPrompt !== "string")
	)
		warnings.push(`${where}: invalid step options`);
	const step: ChainStep = { ...fields, name, prompt };
	// Only an explicit `false` disables: steps written before the key existed stay enabled.
	if (enabled === false) step.enabled = false;
	const model = stringField(rawModel)?.trim();
	if (model) step.model = model;
	const tools = parseTools(rawTools, `${where} (${name})`, warnings, mode);
	if (tools) step.tools = tools;
	if (context === true) step.context = true;
	// Presence, not content: an explicitly empty override replaces the bundled prompt with none.
	if (typeof systemPrompt === "string") step.systemPrompt = systemPrompt;
	return step;
}

/** Validate one mapping entry by entry, keeping every valid chain for runtime discovery. */
function parseChainsDoc(doc: Record<string, unknown>, filePath: string, mode: ParseMode = "runtime"): ChainsConfigDoc {
	const warnings: string[] = [];
	const chains: ChainConfig[] = [];
	const rawChains = doc.chains ?? [];
	if (!Array.isArray(rawChains)) {
		return { chains, warnings: [`${filePath}: chains must be a list — file skipped`] };
	}
	rawChains.forEach((raw, index) => {
		const where = `${filePath}: chains[${index}]`;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			warnings.push(`${where}: expected a mapping — chain dropped`);
			return;
		}
		const entry = raw as Record<string, unknown>;
		const name = stringField(entry.name)?.trim();
		if (!name) {
			warnings.push(`${where}: a chain needs a name — chain dropped`);
			return;
		}
		const rawSteps = Array.isArray(entry.steps) ? entry.steps : [];
		const steps = rawSteps
			.map((step, stepIndex) => parseStep(step, `${where}.steps[${stepIndex}]`, warnings, mode))
			.filter((step): step is ChainStep => step !== undefined);
		if (steps.length === 0) {
			warnings.push(`${where} (${name}): no valid steps — chain dropped`);
			return;
		}
		const { description: rawDescription, ...fields } = entry;
		if (rawDescription != null && typeof rawDescription !== "string") warnings.push(`${where}: invalid description`);
		const chain: ChainConfig = { ...fields, name, steps };
		const description = stringField(rawDescription)?.trim();
		if (description) chain.description = description;
		chains.push(chain);
	});
	return warnings.length > 0 ? { chains, warnings } : { chains };
}

function parseChainsText(text: string, filePath: string, mode: ParseMode = "runtime"): ChainsConfigDoc {
	try {
		return parseChainsDoc(parseSettingsToml(text), filePath, mode);
	} catch (err) {
		return { chains: [], warnings: [`${filePath}: failed to parse TOML (${String(err)})`] };
	}
}

export interface DiscoveredChains {
	/** Merged by exact name, later owners shadowing earlier ones in declaration order. */
	chains: ChainConfig[];
	warnings: string[];
}

/** Session leaves and migration records must not alias another file. */
async function readFile(file: string, checkConfigOwner = false, allowLinks = false): Promise<string | undefined> {
	try {
		const stat = allowLinks ? await fs.stat(file) : await fs.lstat(file);
		if (!stat.isFile() || (!allowLinks && stat.nlink !== 1))
			throw new Error(`${file}: expected an unaliased regular file`);
		if (checkConfigOwner) {
			await checkOwner(file);
			if (allowLinks && (await (await createSessionPathGuard())(await realTarget(file))))
				throw new Error(`Not a User or Project chain file: ${file}`);
		}
		const read = await readBoundedText(file, undefined);
		if ("rejected" in read) throw new Error(`${file}: ${read.rejected.kind}`);
		return read.content;
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

async function checkOwner(file: string, sessionRoot?: string): Promise<string> {
	const parent = path.dirname(file);
	const owner = await realTarget(parent);
	if (sessionRoot !== undefined) {
		if (owner !== sessionRoot) throw new Error(`Session chain directory changed: ${parent}`);
	} else {
		if (path.basename(parent) === ".omp" && owner !== path.join(await realTarget(path.dirname(parent)), ".omp"))
			throw new Error(`Cannot use a redirected project chain directory: ${parent}`);
		const foreign = await createSessionPathGuard();
		if (await foreign(owner, true)) throw new Error(`Not a User or Project chain directory: ${parent}`);
	}
	return path.join(owner, path.basename(file));
}

/** Read fresh owner paths on every use, including after a session switch or move. */
export async function discoverChains(cwd: string, agentDir?: string, sessionDir?: string): Promise<DiscoveredChains> {
	const paths = orderedConfigCandidatePaths(cwd, agentDir, [CHAINS_FILE_NAME]).map(item => item.path);
	const sessionRoot = sessionDir && (await readSessionDefinitionDirectory(sessionDir));
	const sessionFile = sessionRoot ? path.join(sessionRoot, CHAINS_FILE_NAME) : undefined;
	if (sessionFile) paths.push(sessionFile);
	const chains = new Map<string, ChainConfig>();
	const warnings: string[] = [];
	for (const file of paths) {
		// Only canonical migration metadata participates in discovery. A pending Project
		// selection must not fall through to a lower owner while its source awaits repair.
		if (file !== sessionFile) {
			try {
				const marker = await readFile(`${file}.imported`, true);
				if (marker && marker !== IMPORTED) {
					for (const name of pendingImportNames(marker, file)) chains.delete(name);
				}
			} catch (error) {
				warnings.push(`${file}.imported: ${String(error)}`);
			}
		}
		let doc: ChainsConfigDoc;
		try {
			const source = await readFile(file, file !== sessionFile, file !== sessionFile);
			if (source === undefined) continue;
			doc = parseChainsText(source, file);
		} catch (error) {
			warnings.push(`${file}: ${String(error)}`);
			continue;
		}
		for (const message of doc.warnings ?? []) {
			warnings.push(message);
			logger.warn("Chain config", { path: file, error: message });
		}
		for (const chain of doc.chains) chains.set(chain.name, chain);
	}
	return { chains: [...chains.values()], warnings };
}

interface ChainDirectories {
	projectDir: string;
	agentDir: string;
	sessionDir?: string;
}

export function chainsConfigFilePath(scope: ChainConfigScope, dirs: ChainDirectories): string {
	const dir = scope === "user" ? dirs.agentDir : scope === "session" ? dirs.sessionDir : dirs.projectDir;
	if (!dir) throw new Error(`No ${scope} directory is available for prompt chains.`);
	return path.join(dir, CHAINS_FILE_NAME);
}

/** Keep an existing nested Project file local; a new Project file belongs at the repository root. */
export async function chainProjectDirectory(cwd: string, agentDir: string, fallback: string): Promise<string> {
	const paths = orderedConfigCandidatePaths(cwd, agentDir, [CHAINS_FILE_NAME]);
	for (const candidate of paths.reverse()) {
		if (candidate.level !== "project") continue;
		try {
			await fs.lstat(candidate.path);
			return path.dirname(candidate.path);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}
	return fallback;
}

/** Load a single unmerged editor document. Only absence is an empty file. */
export async function loadChainsConfigFile(file: string): Promise<ChainsConfigDoc> {
	if (path.basename(file) !== CHAINS_FILE_NAME) throw new Error(`Expected ${CHAINS_FILE_NAME}: ${file}`);
	const source = await readFile(file, false, true);
	return source === undefined ? { chains: [] } : parseChainsText(source, file, "editor");
}

function chainsTomlValue(doc: ChainsConfigDoc): Record<string, unknown>[] {
	return doc.chains.map(({ description, steps, ...chain }) => ({
		...chain,
		...(description?.trim() ? { description } : {}),
		steps: steps.map(({ enabled, model, context, tools, systemPrompt, ...step }) => ({
			...step,
			...(enabled === false ? { enabled: false } : {}),
			...(model?.trim() ? { model } : {}),
			...(context ? { context: true } : {}),
			...(tools?.length ? { tools } : {}),
			...(systemPrompt !== undefined ? { systemPrompt } : {}),
		})),
	}));
}

interface ChainRevision {
	file: string;
	source: string | undefined;
	scope: ChainConfigScope;
	dirs: ChainDirectories;
}

/** Check every owner, including unvisited scopes, under the target lock. */
async function chainWriteDestination({ file, scope, dirs }: ChainRevision, empty: boolean): Promise<string> {
	const logical = chainsConfigFilePath(scope, dirs);
	const leaf = path.join(await realTarget(path.dirname(logical)), CHAINS_FILE_NAME);
	if ((await realTarget(leaf)) !== file) throw new Error(`Chain file redirected: ${logical}`);
	// An empty linked owner drops its own reference, never the shared target.
	const removeLink = empty && leaf !== file && scope !== "session";
	for (const other of ["user", "project", "session"] as const) {
		if (other === scope || (other === "session" && !dirs.sessionDir)) continue;
		const sibling = chainsConfigFilePath(other, dirs);
		const otherLeaf = path.join(await realTarget(path.dirname(sibling)), CHAINS_FILE_NAME);
		if (leaf === otherLeaf || (!removeLink && file === (await realTarget(otherLeaf))))
			throw new Error(
				`${scope} and ${other} refer to the same chain file. Check the links at ${logical} and ${sibling}.`,
			);
	}
	return removeLink ? leaf : file;
}

/** Guard the read/modify/write, including a first creation or removal while the editor was open. */
export async function saveChainsConfigFile(
	file: string,
	doc: ChainsConfigDoc,
	revision?: ChainRevision,
	assertTarget?: () => void,
): Promise<void> {
	if (!revision && path.basename(file) !== CHAINS_FILE_NAME) throw new Error(`Expected ${CHAINS_FILE_NAME}: ${file}`);
	await fs.mkdir(path.dirname(file), { recursive: true });
	await withFileLock(file, async () => {
		if (revision && (await realTarget(file)) !== revision.file) throw new Error(`Chain file redirected: ${file}`);
		const source = await readFile(file, false, revision !== undefined && revision.scope !== "session");
		if (revision && (file !== revision.file || source !== revision.source))
			throw new Error(`${file} changed; reopen /chain configure before saving.`);
		const current = source === undefined ? {} : parseSettingsToml(source);
		// Never replace data the editor could not display. Unknown tool names, however,
		// remain visible in the editable step and are validated against the proposed roster below.
		const problems = parseChainsDoc(current, file, "preflight").warnings;
		if (problems?.length) throw new Error(problems.join("; "));
		const next = Object.fromEntries(Object.entries(current).filter(([key]) => key !== "chains"));
		if (doc.chains.length) {
			next.chains = chainsTomlValue(doc);
			const validated = parseChainsDoc(next, file);
			if (validated.warnings?.length) throw new Error(validated.warnings.join("; "));
			if (new Set(validated.chains.map(chain => chain.name)).size !== doc.chains.length)
				throw new Error(`${file}: duplicate chain name`);
		}
		const destination = revision ? await chainWriteDestination(revision, !doc.chains.length) : file;
		const output =
			destination === file && Object.keys(next).length ? patchRosterToml(source ?? "", next, "chains") : undefined;
		assertTarget?.();
		if (output === undefined) {
			if (source !== undefined || destination !== file) await fs.unlink(destination);
		} else await writeFileAtomically(file, output, { noReplace: source === undefined });
		if (revision) {
			revision.file = destination;
			revision.source = output;
		}
		delete doc.warnings;
	});
}

async function editorDestination(file: string, sessionRoot?: string): Promise<string> {
	const owner = await checkOwner(file, sessionRoot);
	if (sessionRoot !== undefined) return owner;
	const target = await realTarget(owner);
	if (await (await createSessionPathGuard())(target)) throw new Error(`Not a User or Project chain file: ${file}`);
	return target;
}

/** A menu owns its destinations and revisions. Never retarget a dirty draft to a new session or alias. */
export function chainEditorFiles(
	dirs: ChainDirectories,
	assertTarget: () => void,
	ensureTranscript: () => Promise<void>,
	activeName: () => string,
) {
	const revisions = new Map<ChainConfigScope, ChainRevision>();
	const pin = (scope: ChainConfigScope, file: string, source: string | undefined) => {
		assertTarget();
		for (const [other, revision] of revisions) {
			if (other !== scope && revision.file === file)
				throw new Error(
					`${scope} and ${other} refer to the same chain file. Check the links at ${chainsConfigFilePath(scope, dirs)} and ${chainsConfigFilePath(other, dirs)}.`,
				);
		}
		revisions.set(scope, { file, source, scope, dirs });
	};
	return {
		activeName,
		async loadDoc(scope: ChainConfigScope): Promise<ChainsConfigDoc> {
			assertTarget();
			const file = chainsConfigFilePath(scope, dirs);
			let root: string | undefined;
			if (scope === "session") {
				const directory = path.dirname(file);
				root = await readSessionDefinitionDirectory(directory);
				if (!root) {
					// Prospective owner: the first write must still materialize and authorize the transcript.
					root = path.join(await realTarget(path.dirname(directory)), path.basename(directory));
					if ((await realTarget(directory)) !== root)
						throw new Error("Session chain directory is not owned by this transcript.");
					// A prospective path confers no read authority, even if a file appears during the load.
					pin(scope, path.join(root, CHAINS_FILE_NAME), undefined);
					return { chains: [] };
				}
			}
			const target = await editorDestination(file, root);
			const source = await readFile(target, false, scope !== "session");
			pin(scope, target, source);
			return source === undefined ? { chains: [] } : parseChainsText(source, target, "editor");
		},
		async save(scope: ChainConfigScope, doc: ChainsConfigDoc): Promise<void> {
			assertTarget();
			const revision = revisions.get(scope);
			if (!revision) throw new Error("Load this scope before saving chains.");
			const file = chainsConfigFilePath(scope, dirs);
			const write = async (root?: string) => {
				const target = await editorDestination(file, root);
				if (target !== revision.file) throw new Error(`Chain directory changed: ${file}`);
				const original = revision.source === undefined ? [] : parseChainsText(revision.source, file).chains;
				await saveChainsConfigFile(target, doc, revision, () => {
					assertTarget();
					const active = activeName();
					if (
						active &&
						!original.some(chain => chain.name === active) &&
						doc.chains.some(chain => chain.name === active)
					)
						throw new Error("A new chain would replace the active selection. Choose a different name.");
				});
			};
			if (scope === "session") await writeSessionDefinition(path.dirname(file), write, ensureTranscript);
			else await write();
		},
	};
}

interface ChainImport {
	file: string;
	source: string | undefined;
	content: string;
	count: number;
	renamed: string[];
}

const IMPORTED = "chains-v1\n";
const PENDING = "chains-v1-pending\n";

function pendingImportNames(marker: string, file: string): string[] {
	if (marker.startsWith(PENDING)) {
		const names: unknown = JSON.parse(marker.slice(PENDING.length));
		if (Array.isArray(names) && names.every(name => typeof name === "string")) return names;
	}
	throw new Error(`Unexpected chain import record: ${file}.imported`);
}

/** A rejected .yml may still have supplied running chains. Protect those names until repair,
 * without importing a lossy projection or treating the failed source as complete. */
async function pendingPreferredNames(directory: string): Promise<Set<string>> {
	const file = path.join(directory, "CHAINS.yml");
	const names = new Set<string>();
	try {
		if ((await readFile(`${file}.imported`, true)) === IMPORTED) return names;
		const yaml = await readFile(file, true, true);
		if (yaml === undefined) return names;
		const doc: unknown = Bun.YAML.parse(yaml);
		if (doc && typeof doc === "object" && !Array.isArray(doc)) {
			for (const chain of parseChainsDoc(doc as Record<string, unknown>, file, "preflight").chains)
				names.add(chain.name);
		}
	} catch {
		// The preferred source's own import reports unreadable or malformed YAML.
	}
	return names;
}

/** Publish a retryable mask, not a completion record. Canonical rows at this owner
 * and narrower owners still win. Never overwrite a completed or unrecognized record. */
async function maskPendingPreferred(file: string): Promise<void> {
	const target = await checkOwner(file);
	await withFileLock(target, async () => {
		if ((await checkOwner(file)) !== target) throw new Error(`Chain import directory changed: ${file}`);
		const markerFile = `${target}.imported`;
		const marker = await readFile(markerFile, true);
		if (marker === IMPORTED) return;
		if (marker !== undefined) pendingImportNames(marker, target);
		// Before migration, even a malformed TOML owner already shadowed its YAML.
		// Only an existing pending record proves that TOML was created during fallback.
		if (marker === undefined && (await readFile(target)) !== undefined) return;
		const names = await pendingPreferredNames(path.dirname(target));
		if (!names.size) return;
		const content = PENDING + JSON.stringify([...names]);
		if (marker !== content) await writeFileAtomically(markerFile, content, { noReplace: marker === undefined });
	});
}

/** A pending mask is retry state, not a permanent override. Recheck the source under
 * the owner lock: only a completed import or a missing leaf releases its names. */
async function releaseRetiredMask(file: string): Promise<void> {
	const target = await checkOwner(file);
	await withFileLock(target, async () => {
		if ((await checkOwner(file)) !== target) throw new Error(`Chain import directory changed: ${file}`);
		const record = `${target}.imported`;
		const marker = await readFile(record, true);
		if (marker === undefined || marker === IMPORTED || !pendingImportNames(marker, target).length) return;
		const preferred = path.join(path.dirname(target), "CHAINS.yml");
		const completed = await readFile(`${preferred}.imported`, true);
		if (completed !== IMPORTED) {
			if (completed !== undefined) throw new Error(`Unexpected chain import record: ${preferred}.imported`);
			try {
				await fs.lstat(preferred);
				return;
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
		}
		await writeFileAtomically(record, PENDING + "[]");
	});
}

async function exists(file: string): Promise<boolean> {
	try {
		await fs.lstat(file);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** A completion record survives intentional deletion of the last chain or the entire TOML file. */
async function planImport(
	file: string,
	filenames: readonly string[],
	locked = false,
): Promise<ChainImport | undefined> {
	const marker = await readFile(`${file}.imported`, true);
	if (marker === IMPORTED) return;
	// The base reader ignored both YAML siblings beside TOML. Only a recorded
	// interrupted migration may merge into an existing TOML roster.
	if (marker === undefined && (await exists(file))) {
		const dir = path.dirname(file);
		if (!(await exists(path.join(dir, "CHAINS.yml"))) && !(await exists(path.join(dir, "CHAINS.yaml")))) return;
		if (!locked) {
			const target = await checkOwner(file);
			await withFileLock(target, async () => {
				if ((await checkOwner(file)) !== target) throw new Error(`Chain import directory changed: ${file}`);
				if ((await exists(file)) && !(await exists(`${file}.imported`)))
					await writeFileAtomically(`${file}.imported`, IMPORTED, { noReplace: true });
			});
		}
		return;
	}
	if (marker !== undefined && pendingImportNames(marker, file).length && !locked && filenames.length > 1)
		await releaseRetiredMask(file);
	const directory = path.dirname(file);
	const inputs: Record<string, unknown>[] = [];
	for (const filename of filenames) {
		const legacy = path.join(directory, filename);
		const completed = await readFile(`${legacy}.imported`, true);
		if (completed === IMPORTED) continue;
		if (completed !== undefined) throw new Error(`Unexpected chain import record: ${legacy}.imported`);
		const yaml = await readFile(legacy, true, true);
		if (yaml === undefined) continue;
		try {
			// Convert the original document, not the runtime projection: unknown fields survive.
			inputs.push(parseSettingsToml(convertSettingsYamlToToml(yaml).content));
		} catch (error) {
			throw new Error(`${legacy}: ${String(error)}`, { cause: error });
		}
	}
	if (!inputs.length) return;
	const target = await checkOwner(file);
	const source = await readFile(target);
	const current = source === undefined ? {} : parseSettingsToml(source, target);
	const reserved = new Set<string>();
	const pending =
		filenames.length === 1 && filenames[0] === "CHAINS.yaml" ? await pendingPreferredNames(directory) : undefined;
	const lists = [current, ...inputs].map(doc => {
		const parsed = parseChainsDoc(doc, file, "preflight");
		if (parsed.warnings?.length) throw new Error(parsed.warnings.join("; "));
		for (const chain of parsed.chains) reserved.add(chain.name);
		return (doc.chains ?? []) as Record<string, unknown>[];
	});
	const rows = [...lists[0]!];
	const byName = new Map(rows.map(row => [String(row.name).trim(), row]));
	const renamed: string[] = [];
	const next = { ...current };
	// Legacy discovery read .yml, not .yaml. Within the winning sibling the last declaration wins.
	const winners = new Map<string, Record<string, unknown>>();
	for (let index = lists.length - 1; index > 0; index--) {
		for (const entry of lists[index]!) winners.set(String(entry.name).trim(), entry);
	}
	const ordered: Record<string, unknown>[] = [];
	const deferred: Record<string, unknown>[] = [];
	for (const [index, input] of inputs.entries()) {
		for (const [key, value] of Object.entries(input)) {
			if (key === "chains") continue;
			if (!Object.hasOwn(next, key)) Object.defineProperty(next, key, { value, enumerable: true, writable: true });
			else if (!isDeepStrictEqual(next[key], value)) throw new Error(`${file}: conflicting top-level key ${key}`);
		}
		for (const entry of lists[index + 1]!) {
			const name = String(entry.name).trim();
			if (!byName.has(name) && winners.get(name) !== entry) deferred.push(entry);
			else ordered.push(entry);
		}
	}
	for (const entry of [...ordered, ...deferred]) {
		const name = String(entry.name).trim();
		let candidate = name;
		let number = 1;
		// Replay after publication but before completion finds the identical entry in its assigned slot.
		while (byName.has(candidate) || pending?.has(candidate) || (candidate !== name && reserved.has(candidate))) {
			const existing = byName.get(candidate);
			if (existing && isDeepStrictEqual(existing, { ...entry, name: candidate })) break;
			candidate = `${name} (migrated)${number === 1 ? "" : ` ${number}`}`;
			number++;
		}
		if (byName.has(candidate)) continue;
		if (candidate !== name) renamed.push(candidate);
		const row = { ...entry, name: candidate };
		rows.push(row);
		byName.set(candidate, row);
	}
	if (rows.length) next.chains = rows;
	const content = patchRosterToml(source ?? "", next, "chains");
	if (!isDeepStrictEqual(parseSettingsToml(content), next)) throw new Error(`${file}: conversion lost chain data`);
	return { file: target, source, content, count: rows.length - lists[0]!.length, renamed };
}

/** Startup only. Each owner serializes with editor writes. A bad sibling cannot strand other imports. */
export async function migrateChains(cwd: string, agentDir: string): Promise<string | undefined> {
	const notices: string[] = [];
	const failures: string[] = [];
	const siblings = ["CHAINS.yml", "CHAINS.yaml"];
	async function publish(file: string, filenames: string[], plan: ChainImport) {
		const { file: target, source, content, count, renamed } = plan;
		await withFileLock(target, async () => {
			if ((await checkOwner(file)) !== target) throw new Error(`Chain import directory changed: ${file}`);
			const current = await planImport(file, filenames, true);
			if (!current) return;
			if (current.source !== source || current.content !== content)
				throw new Error(`${file} changed during chain migration. Restart to retry.`);
			// Write retry intent before publishing even when the failed sibling had no parseable names.
			if (filenames.length === 1 && !(await exists(`${target}.imported`)))
				await writeFileAtomically(`${target}.imported`, PENDING + "[]", { noReplace: true });
			if (content !== source) await writeFileAtomically(target, content, { noReplace: source === undefined });
			const marker = filenames.length === 1 ? path.join(path.dirname(target), filenames[0]!) : target;
			const record = `${marker}.imported`;
			const previous = await readFile(record, true);
			if (previous !== undefined) {
				if (marker !== target) throw new Error(`Unexpected chain import record: ${record}`);
				pendingImportNames(previous, target);
			}
			await writeFileAtomically(record, IMPORTED, { noReplace: previous === undefined });
			if (filenames.length === 1 && filenames[0] === "CHAINS.yml") {
				// The preferred file recovered while the other sibling is still broken.
				// Release its mask without marking the whole directory complete.
				const ownerRecord = `${target}.imported`;
				const pending = await readFile(ownerRecord, true);
				if (pending !== undefined && pendingImportNames(pending, target).length) {
					await writeFileAtomically(ownerRecord, PENDING + "[]");
				}
			}
			notices.push(`${target}: ${count} imported${renamed.length ? ` (renamed: ${renamed.join(", ")})` : ""}`);
		});
	}
	for (const { path: file } of orderedConfigCandidatePaths(cwd, agentDir, [CHAINS_FILE_NAME])) {
		let plan: ChainImport | undefined;
		try {
			plan = await planImport(file, siblings);
		} catch {
			// Isolate a malformed source. Record only siblings actually published, even if the TOML is later deleted.
			for (const filename of siblings) {
				try {
					const single = await planImport(file, [filename]);
					if (single) await publish(file, [filename], single);
				} catch (error) {
					failures.push(`${path.join(path.dirname(file), filename)}: ${String(error)}`);
					if (filename === "CHAINS.yml") {
						try {
							await maskPendingPreferred(file);
						} catch (maskError) {
							failures.push(`${file}: ${String(maskError)}`);
						}
					}
				}
			}
			continue;
		}
		if (!plan) continue;
		try {
			await publish(file, siblings, plan);
		} catch (error) {
			failures.push(`${file}: ${String(error)}`);
		}
	}
	if (failures.length)
		notices.push(`Prompt chain import failed; repair the source and restart: ${failures.join("; ")}`);
	return notices.length ? `Prompt chains: ${notices.join("; ")}` : undefined;
}
