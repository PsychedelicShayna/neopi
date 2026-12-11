import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, withFileLock } from "@oh-my-pi/pi-utils";
import { readSessionHeaderId } from "./session-loader";

export const PERSONA_STATE_FILE = "neopi-persona.json";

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
		if (!(await isSessionTranscript(transcript)))
			throw new Error(
				`Session definitions need this conversation's transcript on disk: ${transcript} is missing or invalid.`,
			);
		await write();
	});
}
