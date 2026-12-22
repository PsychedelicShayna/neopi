import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	frontmatterSidecarPath,
	getSessionsDir,
	isEnoent,
	isEnotdir,
	isRecord,
	resolveEquivalentPath,
	withFileLock,
} from "@oh-my-pi/pi-utils";
import { overlaySettingsToml, parseSettingsToml } from "@oh-my-pi/pi-utils/settings-toml";
import { YAML } from "bun";
import { PERSONA_STATE_FILE, validatePersonaState } from "../neopi/persona-state";
import { readSessionHeaderIdSync } from "./session-header-id";
import { readSessionHeaderId } from "./session-loader";
import { artifactsDirectoryFor } from "./session-paths";

function matchesOwner(
	transcript: string,
	realContainer: string,
	realTranscript: string,
	realArtifacts: string,
): boolean {
	return (
		realTranscript === path.join(realContainer, path.basename(transcript)) &&
		realArtifacts === artifactsDirectoryFor(realTranscript)
	);
}

function isAbsent(error: unknown): boolean {
	return isEnoent(error) || isEnotdir(error);
}

/** Resolve a missing destination through its parent and through dangling links. */
export async function realTarget(target: string, hops = 0): Promise<string> {
	try {
		return await fs.realpath(target);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		const parent = path.dirname(target);
		if (parent === target) return target;
		const realParent = await realTarget(parent, hops);
		let link: string | undefined;
		try {
			link = await fs.readlink(target);
		} catch (error) {
			if (!isEnoent(error) && (error as NodeJS.ErrnoException).code !== "EINVAL") throw error;
		}
		if (link === undefined) return path.join(realParent, path.basename(target));
		if (hops >= 40) throw new Error(`Too many symbolic links resolving ${target}`);
		return realTarget(path.resolve(realParent, link), hops + 1);
	}
}

/** Both arguments are already real paths. */
export function isWithin(child: string, root: string): boolean {
	const relative = path.relative(root, child);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** A valid companion transcript can protect an artifact root even outside the default sessions directory. */
function* possibleForeignTranscripts(real: string, ownRoot: string | undefined, directory: boolean): Iterable<string> {
	if (!directory && real.endsWith(".jsonl")) yield real;
	for (
		let dir = directory ? real : path.dirname(real);
		dir !== ownRoot && path.dirname(dir) !== dir;
		dir = path.dirname(dir)
	)
		yield `${dir}.jsonl`;
}

export type SessionPathGuard = (real: string, directory?: boolean) => Promise<boolean>;

/** Identify foreign storage using the same rule for definition readers and writers. */
export async function createSessionPathGuard(ownRoot?: string): Promise<SessionPathGuard> {
	const sessionsRoot = await realTarget(getSessionsDir());
	const probes = new Map<string, Promise<boolean>>();
	return async (real, directory = false) => {
		if ((!ownRoot || !isWithin(real, ownRoot)) && isWithin(real, sessionsRoot)) return true;
		for (const file of possibleForeignTranscripts(real, ownRoot, directory)) {
			let probe = probes.get(file);
			if (!probe) {
				probe = isSessionTranscript(file);
				probes.set(file, probe);
			}
			if (await probe) return true;
		}
		return false;
	};
}

function isForeignSessionPathSync(real: string, ownRoot: string, sessionsRoot: string, directory = false): boolean {
	if (!isWithin(real, ownRoot) && isWithin(real, sessionsRoot)) return true;
	for (const file of possibleForeignTranscripts(real, ownRoot, directory)) {
		if (syncFs.statSync(file, { throwIfNoEntry: false })?.isFile() && readSessionHeaderIdSync(file) !== undefined)
			return true;
	}
	return false;
}

/** Files whose contents can contribute to one agent definition. */
export function* agentDefinitionPaths(file: string): Iterable<string> {
	yield file;
	const sidecar = frontmatterSidecarPath(file);
	if (sidecar) yield sidecar;
}

function isOwnedAgentDefinition(file: string, ownRoot: string, sessionsRoot: string): boolean {
	for (const target of agentDefinitionPaths(file)) {
		try {
			const real = syncFs.realpathSync(target);
			if (isForeignSessionPathSync(real, ownRoot, sessionsRoot)) return false;
			if (target === file && !syncFs.statSync(real).isFile()) return false;
		} catch (error) {
			if (target === file || !isAbsent(error)) return false;
		}
	}
	return true;
}

/** The root is the canonical, owned artifact directory (or its verified prospective path). */
export function sessionPersonaFiles(root: string) {
	const destination = path.join(root, PERSONA_STATE_FILE);
	for (const file of [destination, `${destination}.bak`]) {
		const stat = syncFs.lstatSync(file, { throwIfNoEntry: false });
		if (stat && !stat.isFile()) return undefined;
	}
	return { destination };
}

/** Layer-owned definitions count even when no selection is active. Ignore foreign sidecar links. */
function hasSettingsDefinitions(root: string): boolean {
	const read = (name: string) => {
		const file = path.join(root, name);
		return syncFs.lstatSync(file, { throwIfNoEntry: false })?.isFile()
			? syncFs.readFileSync(file, "utf8")
			: undefined;
	};
	const yaml = read("settings.yml");
	const toml = read("settings.toml");
	if (yaml === undefined && toml === undefined) return false;
	const parsed: unknown = yaml === undefined ? {} : YAML.parse(yaml);
	const settings = overlaySettingsToml(
		isRecord(parsed) ? parsed : {},
		toml === undefined ? {} : parseSettingsToml(toml),
	);
	if (isRecord(settings.customPersonalities) && Object.keys(settings.customPersonalities).length) return true;
	const live = isRecord(settings.live) && settings.live.personaDefinitions;
	return (
		isRecord(live) &&
		(live.codex !== undefined ||
			live.defaultIngest !== undefined ||
			(isRecord(live.personas) && Object.keys(live.personas).length > 0))
	);
}

/** Explicit definitions count as content for resume. */
export function hasSessionDefinitions(sessionFile: string): boolean {
	const artifacts = artifactsDirectoryFor(sessionFile);
	if (!artifacts) return false;
	let root: string;
	try {
		root = syncFs.realpathSync(artifacts);
		if (
			!matchesOwner(
				sessionFile,
				syncFs.realpathSync(path.dirname(sessionFile)),
				syncFs.realpathSync(sessionFile),
				root,
			)
		)
			return false;
	} catch (error) {
		if (isAbsent(error)) return false;
		throw error;
	}
	const chainsFile = path.join(root, "CHAINS.toml");
	const chainsStat = syncFs.lstatSync(chainsFile, { throwIfNoEntry: false });
	if (chainsStat?.isFile() && chainsStat.nlink === 1) {
		try {
			const { chains } = parseSettingsToml(syncFs.readFileSync(chainsFile, "utf8"));
			if (Array.isArray(chains) && chains.length > 0) return true;
		} catch {
			// A broken chain file must not hide other definitions or allow cleanup to discard it.
			return true;
		}
	}
	const sessionsRoot = resolveEquivalentPath(getSessionsDir(), { throughMissing: true });
	try {
		const ownAgents = path.join(root, "agents");
		const agents = syncFs.realpathSync(ownAgents);
		if (
			!isForeignSessionPathSync(agents, ownAgents, sessionsRoot, true) &&
			syncFs
				.readdirSync(agents, { withFileTypes: true })
				.some(
					entry =>
						entry.name.endsWith(".md") &&
						(entry.isFile() || entry.isSymbolicLink()) &&
						isOwnedAgentDefinition(path.join(agents, entry.name), ownAgents, sessionsRoot),
				)
		)
			return true;
	} catch (error) {
		if (!isAbsent(error) && (error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
	}
	if (hasSettingsDefinitions(root)) return true;
	const files = sessionPersonaFiles(root);
	if (!files) return false;
	try {
		const state = validatePersonaState(JSON.parse(syncFs.readFileSync(files.destination, "utf8")));
		return Object.keys(state.personas).length > 0;
	} catch (error) {
		if (isAbsent(error)) return false;
		throw error;
	}
}

export async function isSessionTranscript(filePath: string): Promise<boolean> {
	try {
		if (!(await fs.stat(filePath)).isFile()) return false;
	} catch (error) {
		if (isAbsent(error)) return false;
		throw error;
	}
	return (await readSessionHeaderId(filePath)) !== undefined;
}

/** Resolve an artifact root without granting authority to a symlink into a different conversation. */
async function ownedArtifacts(
	artifactsDir: string,
	transcript: string,
	allowMissingArtifacts: boolean,
): Promise<string | undefined> {
	const container = await fs.realpath(path.dirname(transcript));
	let actual: string;
	try {
		actual = await fs.realpath(artifactsDir);
	} catch (error) {
		if (!allowMissingArtifacts || !isEnoent(error)) throw error;
		// A first write can create the directory, but not through a dangling link.
		try {
			await fs.lstat(artifactsDir);
			return;
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
		actual = path.join(container, path.basename(artifactsDir));
	}
	return matchesOwner(transcript, container, await fs.realpath(transcript), actual) ? actual : undefined;
}

/** A reader can use Session definitions only when their artifact root belongs to a real transcript. */
export async function readSessionDefinitionDirectory(artifactsDir: string): Promise<string | undefined> {
	const transcript = `${path.resolve(artifactsDir)}.jsonl`;
	try {
		const root = await ownedArtifacts(artifactsDir, transcript, false);
		return root && (await isSessionTranscript(transcript)) ? root : undefined;
	} catch {
		// No path authorization when the transcript or its artifact root can't be verified.
		return undefined;
	}
}

export async function writeSessionDefinition(
	artifactsDir: string,
	write: (root: string) => Promise<void>,
	materialize?: () => Promise<void>,
): Promise<void> {
	await materialize?.();
	const transcript = `${path.resolve(artifactsDir)}.jsonl`;
	// Draft-only cleanup takes this same lock. Do not publish an artifact after it has removed the transcript.
	await withFileLock(transcript, async () => {
		if (!(await isSessionTranscript(transcript)))
			throw new Error(
				`Session definitions need this conversation's transcript on disk: ${transcript} is missing or invalid.`,
			);
		const root = await ownedArtifacts(artifactsDir, transcript, true);
		if (!root)
			throw new Error(
				"Session definitions require the artifact directory belonging to this conversation's transcript.",
			);
		await write(root);
	});
}
