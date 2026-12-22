import * as fs from "node:fs/promises";
import * as path from "node:path";

// Nightlies can share a package version. Probe the candidate's reader, never its semver.
export const DEFINITION_LAYOUT = 2;
export const DEFINITION_LAYOUT_FILE = "definition-layout-version";
export const DEFINITION_JOURNAL = "definition-migration.json";
export const LIVE_MIGRATION_OWNER = "User live personas";
export const LIVE_MIGRATION_FILES = ["neopi-live-personas.json", "omomp-live-personas.json"] as const;

export async function definitionLayoutFloor(agentDir: string): Promise<number> {
	const file = path.join(agentDir, DEFINITION_LAYOUT_FILE);
	let entry;
	try {
		entry = await fs.lstat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}
	const text = entry.isFile() ? (await fs.readFile(file, "utf8")).trim() : "";
	if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(Number(text)))
		throw new Error(`Invalid definition layout marker: ${file}. Restore it from backup before updating.`);
	return Number(text);
}
