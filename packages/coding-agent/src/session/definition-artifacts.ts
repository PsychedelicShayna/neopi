import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isEnotdir, isRecord, withFileLock } from "@oh-my-pi/pi-utils";
import { readSessionHeaderId } from "./session-loader";

export const PERSONA_STATE_FILE = "neopi-persona.json";

export function artifactsDirectoryFor(sessionFile: string | undefined): string | null {
	return sessionFile?.endsWith(".jsonl") ? sessionFile.slice(0, -".jsonl".length) : null;
}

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

/** Explicit definitions count as content for both draft cleanup and resume. */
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
	const agents = path.join(root, "agents");
	try {
		if (
			syncFs
				.readdirSync(agents, { withFileTypes: true })
				.some(
					entry =>
						entry.name.endsWith(".md") &&
						(entry.isFile() ||
							(entry.isSymbolicLink() &&
								syncFs.statSync(path.join(agents, entry.name), { throwIfNoEntry: false })?.isFile())),
				)
		)
			return true;
	} catch (error) {
		if (!isAbsent(error)) throw error;
	}
	const persona = path.join(root, PERSONA_STATE_FILE);
	if (!syncFs.statSync(persona, { throwIfNoEntry: false })?.isFile()) return false;
	try {
		const state: unknown = JSON.parse(syncFs.readFileSync(persona, "utf8"));
		if (isRecord(state) && Object.keys(state).length === 0) return false;
		if (!isRecord(state) || !isRecord(state.personas)) throw new Error(`Invalid Session persona state: ${persona}`);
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
	write: () => Promise<void>,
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
		if (!(await ownedArtifacts(artifactsDir, transcript, true)))
			throw new Error(
				"Session definitions require the artifact directory belonging to this conversation's transcript.",
			);
		await write();
	});
}
