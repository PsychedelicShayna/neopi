import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import { readSessionHeaderId } from "./session-loader";
import type { SessionStorage } from "./session-storage";

export const PERSONA_STATE_FILE = "neopi-persona.json";

export function artifactsDirectoryFor(sessionFile: string | undefined): string | null {
	return sessionFile?.endsWith(".jsonl") ? sessionFile.slice(0, -".jsonl".length) : null;
}

/** Explicit definitions count as content for both draft cleanup and resume. */
export function hasSessionDefinitions(sessionFile: string, storage?: Pick<SessionStorage, "existsSync">): boolean {
	const artifacts = artifactsDirectoryFor(sessionFile);
	if (!artifacts) return false;
	const agents = path.join(artifacts, "agents");
	const persona = path.join(artifacts, PERSONA_STATE_FILE);
	return storage
		? storage.existsSync(agents) || storage.existsSync(persona)
		: existsSync(agents) || existsSync(persona);
}

export async function isSessionTranscript(filePath: string): Promise<boolean> {
	try {
		if (!(await fs.stat(filePath)).isFile()) return false;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	return (await readSessionHeaderId(filePath)) !== undefined;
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
		const container = await fs.realpath(path.dirname(transcript));
		const ownerTranscript = path.join(container, path.basename(transcript));
		if (!(await isSessionTranscript(transcript)))
			throw new Error(
				`Session definitions need this conversation's transcript on disk: ${transcript} is missing or invalid.`,
			);
		const actual = await fs.realpath(artifactsDir).catch(async error => {
			if (!isEnoent(error)) throw error;
			// The first write can create the directory, but a dangling link is not an owned destination.
			return fs.lstat(artifactsDir).then(
				() => undefined,
				error => {
					if (!isEnoent(error)) throw error;
					return path.join(container, path.basename(artifactsDir));
				},
			);
		});
		const realTranscript = await fs.realpath(transcript);
		if (realTranscript !== ownerTranscript || actual !== artifactsDirectoryFor(realTranscript))
			throw new Error(
				"Session definitions require the artifact directory belonging to this conversation's transcript.",
			);
		await write();
	});
}
