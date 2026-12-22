import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { tomlSiblingPath } from "@oh-my-pi/pi-utils/settings-toml";
import { getConfigDirPaths } from "../config";
import { type ClaudePluginRoot, getPreloadedPluginRoots } from "../discovery/helpers";

/** Turns raw file content (from `filePath`) into a config, or `null` to skip the file. */
export type ConfigFileAdapter<T> = (content: string, filePath: string) => T | null;

/** One entry of a config stack; `read` yields `null` for unreadable or rejected files. */
export interface ConfigFileSource<T> {
	read(): T | null;
}

/**
 * Only a missing TOML file leaves the YAML candidates eligible. Read the
 * content once when selecting the source, but adapt it in stack order.
 */
function tomlConfigSource<T>(filePath: string, adapt: ConfigFileAdapter<T>): ConfigFileSource<T> | undefined {
	let content: string;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		logger.warn("Failed to read TOML config", { path: filePath, error: String(error) });
		return { read: () => null };
	}
	return {
		read: () => {
			try {
				return adapt(content, filePath);
			} catch (error) {
				logger.warn("Invalid TOML config", { path: filePath, error: String(error) });
				return null;
			}
		},
	};
}

/**
 * Read an individual config file through `adapt`, preferring its TOML sibling
 * when the requested path is YAML. Unreadable or malformed files are skipped.
 */
export function readConfigFile<T>(filePath: string, adapt: ConfigFileAdapter<T>): T | null {
	const siblingPath = tomlSiblingPath(filePath);
	if (siblingPath !== filePath || path.extname(filePath).toLowerCase() === ".toml") {
		const source = tomlConfigSource(siblingPath, adapt);
		if (source) return source.read();
		if (siblingPath === filePath) return null;
	}
	return readLegacyConfigFile(filePath, adapt);
}

function readLegacyConfigFile<T>(filePath: string, adapt: ConfigFileAdapter<T>): T | null {
	try {
		const content = fs.readFileSync(filePath, "utf-8");
		return adapt(content, filePath);
	} catch {
		return null;
	}
}

export interface ConfigFileSourcesOptions<T> {
	/** Extra source emitted right after each plugin root's config files (e.g. its marketplace catalog). */
	pluginRootSource?: (root: ClaudePluginRoot) => ConfigFileSource<T>;
	/** Include project sources: cwd files, project config dirs and project-scoped plugin roots. Default true. */
	project?: boolean;
}

/**
 * Config sources in priority order: cwd, project config dirs, user config
 * dirs, plugin roots (plus {@link ConfigFileSourcesOptions.pluginRootSource}
 * per root), then home. Within each directory, JSON comes first, then YAML
 * (`.yaml` before `.yml`, plain before dotted for each extension). A TOML
 * sibling occupies the `.yaml` slot and replaces both matching YAML sources.
 */
export function configFileSources<T>(
	base: string,
	cwd: string,
	adapt: ConfigFileAdapter<T>,
	options: ConfigFileSourcesOptions<T> = {},
): ConfigFileSource<T>[] {
	const dottedBase = `.${base}`;
	const sources: ConfigFileSource<T>[] = [];
	const addDir = (dir: string): void => {
		const addLegacy = (filename: string): void => {
			const filePath = path.join(dir, filename);
			sources.push({ read: () => readLegacyConfigFile(filePath, adapt) });
		};
		addLegacy(`${base}.json`);
		addLegacy(`${dottedBase}.json`);

		const plainToml = tomlConfigSource(tomlSiblingPath(path.join(dir, `${base}.yaml`)), adapt);
		const dottedToml = tomlConfigSource(tomlSiblingPath(path.join(dir, `${dottedBase}.yaml`)), adapt);
		if (plainToml) sources.push(plainToml);
		else addLegacy(`${base}.yaml`);
		if (dottedToml) sources.push(dottedToml);
		else addLegacy(`${dottedBase}.yaml`);
		if (!plainToml) addLegacy(`${base}.yml`);
		if (!dottedToml) addLegacy(`${dottedBase}.yml`);
	};

	const project = options.project ?? true;
	if (project) {
		addDir(cwd);
		for (const dir of getConfigDirPaths("", { user: false, project: true, cwd })) addDir(dir);
	}

	for (const dir of getConfigDirPaths("", { user: true, project: false })) addDir(dir);

	for (const root of getPreloadedPluginRoots()) {
		if (!project && root.scope === "project") continue;
		addDir(root.path);
		const extra = options.pluginRootSource?.(root);
		if (extra) sources.push(extra);
	}

	addDir(os.homedir());

	return sources;
}
