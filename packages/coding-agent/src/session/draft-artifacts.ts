import * as fs from "node:fs";
import * as path from "node:path";
import { hasFsCode, isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { PERSONA_STATE_FILE, validatePersonaState } from "../neopi/persona-state";

export const DRAFT_ONLY_SESSION_MARKER = ".draft-only-session";

const PERSONA_BACKUP_FILE = `${PERSONA_STATE_FILE}.bak`;

function isDisposablePersonaStore(file: string, backup: boolean): boolean {
	try {
		const state = validatePersonaState(JSON.parse(fs.readFileSync(file, "utf8")));
		return (
			(backup || Object.keys(state.personas).length === 0) &&
			Object.keys(state.sessionPersonas).length === 0 &&
			state.sessionSources === undefined &&
			state.redirects === undefined &&
			Object.keys(state).length === 3
		);
	} catch {
		return false;
	}
}

/** Called under the transcript lock. Unrecognized content is never removed. */
export function removeDisposableDraftArtifacts(artifactsDir: string): boolean {
	const root = fs.lstatSync(artifactsDir, { throwIfNoEntry: false });
	if (!root) return true;
	if (!root.isDirectory()) return false;
	const entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
	for (const entry of entries) {
		const target = path.join(artifactsDir, entry.name);
		if (entry.name === "agents" && entry.isDirectory() && fs.readdirSync(target).length === 0) continue;
		if (!entry.isFile()) return false;
		if (entry.name === DRAFT_ONLY_SESSION_MARKER && fs.lstatSync(target).size === 0) continue;
		// Settings writes an empty YAML mapping when the last session override is cleared.
		if (
			entry.name === "settings.yml" &&
			fs.lstatSync(target).nlink === 1 &&
			fs.readFileSync(target, "utf8").trim() === "{}"
		)
			continue;
		if (entry.name === PERSONA_STATE_FILE && isDisposablePersonaStore(target, false)) continue;
		if (
			entry.name === PERSONA_BACKUP_FILE &&
			entries.some(other => other.name === PERSONA_STATE_FILE) &&
			isDisposablePersonaStore(target, true)
		)
			continue;
		return false;
	}
	try {
		for (const entry of entries) {
			const target = path.join(artifactsDir, entry.name);
			if (entry.isDirectory()) fs.rmdirSync(target);
			else fs.unlinkSync(target);
		}
		// Non-recursive even if a file appeared since the initial inspection.
		fs.rmdirSync(artifactsDir);
		return true;
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTEMPTY") || hasFsCode(error, "EEXIST")) return false;
		throw error;
	}
}
