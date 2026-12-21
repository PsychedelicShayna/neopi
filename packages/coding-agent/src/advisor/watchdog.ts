import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getAgentDir, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { tomlSiblingPath } from "@oh-my-pi/pi-utils/settings-toml";
import { expandAtImports } from "../discovery/at-imports";
import activeRepoWatchdogTemplate from "../prompts/advisor/active-repo-watchdog.md" with { type: "text" };
import contextFilesTemplate from "../prompts/advisor/context-files.md" with { type: "text" };
import memoryContextTemplate from "../prompts/advisor/memory-context.md" with { type: "text" };
import type { ActiveRepoContext } from "../modes/view-model/status-line/host";
import { normalizePromptPath } from "../utils/prompt-path";

export function formatActiveRepoWatchdogPrompt(activeRepoContext: ActiveRepoContext): string {
	return renderPromptAsset("advisor/active-repo-watchdog.md", activeRepoWatchdogTemplate, {
		relativeRepoRoot: normalizePromptPath(activeRepoContext.relativeRepoRoot),
	}).trim();
}

/**
 * Render the project context files (AGENTS.md and the like) into a block for the
 * advisor's system prompt, mirroring how the primary agent receives them. Gives
 * the read-only reviewer the user's standing project instructions so it can hold
 * the driving agent to them instead of advising against project conventions it
 * cannot otherwise see. Returns undefined when there are no context files.
 */
export function formatAdvisorContextPrompt(
	contextFiles: ReadonlyArray<{ path: string; content: string }>,
): string | undefined {
	if (contextFiles.length === 0) return undefined;
	return renderPromptAsset("advisor/context-files.md", contextFilesTemplate, { contextFiles }).trim() || undefined;
}

/**
 * Wrap the active memory backend's developer instructions (the same block the
 * primary agent gets appended to its system prompt) for an advisor's system
 * prompt. The wrapper marks the block as shared background knowledge and warns
 * that memory tools mentioned inside may be absent from the advisor's own tool
 * list. Returns undefined when the backend injected nothing.
 */
export function formatAdvisorMemoryPrompt(memoryInstructions: string | undefined): string | undefined {
	if (!memoryInstructions?.trim()) return undefined;
	return (
		renderPromptAsset("advisor/memory-context.md", memoryContextTemplate, {
			memoryInstructions: memoryInstructions.trim(),
		}).trim() || undefined
	);
}

/**
 * A readable config candidate discovered on the watchdog/advisor search path,
 * with raw (un-expanded) content and its position metadata.
 */
export interface ConfigCandidate {
	path: string;
	content: string;
	level: "user" | "project";
	depth: number;
}

/**
 * The watchdog/advisor config search path for the given filenames: the user
 * agent dir, then every directory from `cwd` up to the repo root (or home),
 * probing both `<F>` and `.omp/<F>`. Paths only, readable or not, in probe order.
 */
export function configCandidatePaths(
	cwd: string,
	agentDir: string | undefined,
	filenames: string[],
): { candidates: string[]; userPaths: ReadonlySet<string> } {
	const home = os.homedir();
	const resolvedAgentDir = agentDir ?? getAgentDir();
	const userPaths = new Set<string>();
	let repoRoot: string | null = null;
	try {
		repoRoot = vcs.repo(cwd)?.root() ?? null;
	} catch (err) {
		logger.debug("Failed to resolve VCS root for config discovery", { err: String(err) });
	}

	const candidates = new Set<string>();

	// 1. User level: ~/.omp/<F> (or active profile agent dir)
	if (resolvedAgentDir) {
		for (const filename of filenames) {
			const userPath = path.resolve(resolvedAgentDir, filename);
			candidates.add(userPath);
			userPaths.add(userPath);
		}
	}

	// 2. Project levels (both standalone and native config .omp/): walk up from cwd to repoRoot / home
	let current = cwd;
	while (true) {
		for (const filename of filenames) {
			candidates.add(path.resolve(current, ".omp", filename));
			candidates.add(path.resolve(current, filename));
		}
		if (current === (repoRoot ?? home)) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return { candidates: [...candidates], userPaths };
}

/** Ordered owner paths, including absent files. Editors and importers must not infer ownership from merged data. */
export function orderedConfigCandidatePaths(cwd: string, agentDir: string | undefined, filenames: string[]) {
	const { candidates, userPaths } = configCandidatePaths(cwd, agentDir, filenames);
	const paths: Omit<ConfigCandidate, "content">[] = [];
	for (const candidate of candidates) {
		const parent = path.dirname(candidate);
		const baseName = path.basename(parent);
		const isUser = userPaths.has(candidate);
		const ownerDir = baseName === ".omp" ? path.dirname(parent) : parent;
		if (!isUser && path.basename(ownerDir).startsWith(".") && baseName !== ".omp") continue;
		const relative = path.relative(cwd, ownerDir);
		const depth = relative === "" ? 0 : relative.split(path.sep).filter(Boolean).length;
		paths.push({ path: candidate, level: isUser ? "user" : "project", depth });
	}
	return paths.sort((a, b) => {
		if (a.level !== b.level) return a.level === "user" ? -1 : 1;
		return b.depth - a.depth;
	});
}

/** Why a config candidate was skipped unread. */
export type ConfigRejection = { kind: "too_large"; bytes: number } | { kind: "not_regular" };

export type BoundedText = { content: string } | { rejected: ConfigRejection };

const utf8 = new TextDecoder();
/** Opening a FIFO must not wait for a writer before the handle's stat can refuse it. */
const OPEN_FLAGS = nodeFs.constants.O_RDONLY | (nodeFs.constants.O_NONBLOCK ?? 0);

/**
 * Read a config file through one handle. Anything but a regular file (a device such as
 * `/dev/zero` behind a symlink, a FIFO, a socket) is refused by the handle's stat before
 * any read. With `maxBytes`, at most `maxBytes + 1` bytes are ever read, so a file that
 * lies about its size or grows after the stat is still bounded. Missing files reject.
 */
export async function readBoundedText(filePath: string, maxBytes: number | undefined): Promise<BoundedText> {
	const handle = await fs.open(filePath, OPEN_FLAGS);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return { rejected: { kind: "not_regular" } };
		if (maxBytes === undefined) return { content: utf8.decode(await handle.readFile()) };
		if (stat.size > maxBytes) return { rejected: { kind: "too_large", bytes: stat.size } };
		const limit = maxBytes + 1;
		const chunks: Buffer[] = [];
		let total = 0;
		while (total < limit) {
			// Sized for the whole file in one read; the stat is a hint, the limit is the bound.
			const chunk = Buffer.allocUnsafe(Math.min(Math.max(stat.size + 1, 4096), limit - total));
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
			total += bytesRead;
		}
		if (total > maxBytes) return { rejected: { kind: "too_large", bytes: total } };
		return { content: utf8.decode(Buffer.concat(chunks, total)) };
	} finally {
		await handle.close();
	}
}

export interface CollectConfigOptions {
	/** Candidates larger than this are skipped, never read past the bound, and reported through `onRejected`. */
	maxBytes?: number;
	/** A candidate skipped unread; without it a rejection is logged. */
	onRejected?(filePath: string, rejection: ConfigRejection): void;
	/** An existing candidate could not be read; live reloads must retain the previous roster. */
	onReadError?(filePath: string, error: unknown): void;
	/** A candidate this returns true for is never opened or reported. */
	skip?(filePath: string): boolean;
}

/**
 * Walk the config search path ({@link configCandidatePaths}) and return the
 * readable candidates with their raw content, sorted user-first then project
 * ancestor→leaf (depth descending, so the leaf directory is most
 * specific/last). Shared by {@link discoverWatchdogFiles} and
 * `discoverAdvisorConfigs`. Content is returned verbatim (no `@import`
 * expansion); callers expand what they need.
 */
export async function collectConfigCandidates(
	cwd: string,
	agentDir: string | undefined,
	filenames: string[],
	options: CollectConfigOptions = {},
): Promise<ConfigCandidate[]> {
	const items: ConfigCandidate[] = [];
	for (const { path: candidate, level, depth } of orderedConfigCandidatePaths(cwd, agentDir, filenames)) {
		if (options.skip?.(candidate)) continue;
		try {
			const read = await readBoundedText(candidate, options.maxBytes);
			if ("rejected" in read) {
				if (options.onRejected) options.onRejected(candidate, read.rejected);
				else logger.warn("Skipped config candidate", { path: candidate, ...read.rejected });
				continue;
			}
			items.push({ path: candidate, content: read.content, level, depth });
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to read config candidate", { path: candidate, error: String(err) });
				options.onReadError?.(candidate, err);
			}
		}
	}

	return items;
}

/** Whether a roster path names the TOML sibling rather than a YAML file. */
export function isTomlConfigPath(filePath: string): boolean {
	return path.extname(filePath).toLowerCase() === ".toml";
}

/**
 * {@link collectConfigCandidates} for a YAML roster with an optional TOML
 * sibling. At each directory `<stem>.toml` replaces every YAML file and takes
 * the first YAML filename's place in load order, so cross-directory precedence
 * is unchanged. A TOML file that exists but cannot be read still hides its
 * directory's YAML: it is reported through the callbacks, never bypassed.
 */
export async function collectRosterCandidates(
	cwd: string,
	agentDir: string | undefined,
	yamlFilenames: string[],
	options: CollectConfigOptions = {},
): Promise<ConfigCandidate[]> {
	const tomlFilename = tomlSiblingPath(yamlFilenames[0]);
	// Any present TOML file, readable or not, shadows its directory's YAML, which is then never opened.
	const tomlDirectories = new Set<string>();
	const tomlItems = await collectConfigCandidates(cwd, agentDir, [tomlFilename], {
		maxBytes: options.maxBytes,
		onRejected: (filePath, rejection) => {
			tomlDirectories.add(path.dirname(filePath));
			if (options.onRejected) options.onRejected(filePath, rejection);
			else logger.warn("Skipped config candidate", { path: filePath, ...rejection });
		},
		onReadError: (filePath, error) => {
			tomlDirectories.add(path.dirname(filePath));
			options.onReadError?.(filePath, error);
		},
	});
	for (const item of tomlItems) tomlDirectories.add(path.dirname(item.path));
	const yamlItems = await collectConfigCandidates(cwd, agentDir, yamlFilenames, {
		...options,
		skip: filePath => tomlDirectories.has(path.dirname(filePath)),
	});
	// Within one depth the YAML order is `.omp/<F>` then `<F>`, filename by filename.
	const slot = (item: ConfigCandidate): number => {
		const filename = path.basename(item.path);
		const filenameRank = filename === tomlFilename ? 0 : yamlFilenames.indexOf(filename);
		return filenameRank * 2 + (path.basename(path.dirname(item.path)) === ".omp" ? 0 : 1);
	};
	return [...tomlItems, ...yamlItems].sort((a, b) => {
		if (a.level !== b.level) return a.level === "user" ? -1 : 1;
		return b.depth - a.depth || slot(a) - slot(b);
	});
}

/**
 * Discover and load WATCHDOG.md files walking up from cwd, project .omp folder, and user agent dir.
 * Returns formatted watchdog file blocks ready to be appended to the advisor system prompt.
 */
export async function discoverWatchdogFiles(cwd: string, agentDir?: string): Promise<string[]> {
	const items = await collectConfigCandidates(cwd, agentDir, ["WATCHDOG.md"]);
	const blocks: string[] = [];
	for (const item of items) {
		const expanded = await expandAtImports(item.content, item.path);
		blocks.push(`Especially pay attention to:\n<attention>\n${expanded}\n</attention>`);
	}
	return blocks;
}
