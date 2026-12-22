/**
 * Agent discovery from filesystem.
 *
 * Discovers agent definitions from NeoPi-native task-agent roots:
 *   - ~/.omp/agent/agents/*.md (user-level)
 *   - .omp/agents/*.md (project-level)
 *   - <ext>/agents/*.md for every NeoPi extension package wired through
 *     `listOmpExtensionRoots` (CLI `--extension` roots, `extensions:` in
 *     settings, and enabled npm/link plugins under `<plugins>/node_modules/`).
 *     Mirrors the same sub-discovery convention applied to `skills/`,
 *     `hooks/`, `tools/`, etc. by `discovery/omp-plugins.ts`.
 *
 * Claude Code marketplace plugin agents are discovered separately via the
 * claude-plugins provider. Direct cross-harness roots such as .claude/agents
 * are intentionally skipped because their frontmatter schema is not the NeoPi
 * task-agent contract.
 *
 * Agent files use markdown with YAML frontmatter.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, getTaskAgentsCachePath, isEnoent, isEnotdir, logger } from "@oh-my-pi/pi-utils";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { isProviderEnabled } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import { findAllNearestProjectConfigDirs } from "../config";
import { pluginUsesClaudeModelDialect } from "../discovery/agent-plugin-format";
import { listClaudePluginRoots } from "../discovery/helpers";
import { listOmpExtensionRoots } from "../discovery/omp-extension-roots";
import {
	agentDefinitionPaths,
	createSessionPathGuard,
	readSessionDefinitionDirectory,
	realTarget,
	type SessionPathGuard,
} from "../session/definition-artifacts";
import { substitutePluginRoot } from "../discovery/substitute-plugin-root";
import { normalizeClaudeCodeToolName, normalizeToolNames } from "../tools/builtin-names";
import { loadBundledAgents } from "./agents";
import { type AgentFileCache, createAgentFileCache } from "./discovery-cache";
import type { AgentSource } from "./task-details";
import type { AgentDefinition } from "./types";

const enum PluginAgentSources {
	None = 0,
	OmpPackages = 1,
	ClaudeMarketplace = 2,
}

/** Snapshot the provider switches that affect the task agent roster. */
export function getAgentDiscoverySources(): PluginAgentSources {
	return (
		(isProviderEnabled("omp-plugins") ? PluginAgentSources.OmpPackages : PluginAgentSources.None) |
		(isProviderEnabled("claude-plugins") ? PluginAgentSources.ClaudeMarketplace : PluginAgentSources.None)
	);
}

/** Result of agent discovery */
export interface DiscoveryResult {
	/** Effective definitions: the first locally enabled definition of each name in precedence order. */
	agents: AgentDefinition[];
	/** Every loaded file definition in precedence order, including ones hidden by an earlier same-named definition. */
	candidates?: AgentDefinition[];
	projectAgentsDir: string | null;
	/** The user scope's NeoPi agents directory, whether or not it exists yet. */
	userAgentsDir?: string | null;
	/** The session scope's agents directory, when the session has an artifact directory. */
	sessionAgentsDir?: string | null;
	/** Agent directories searched, in precedence order (for "unknown agent" diagnostics). */
	searchedDirs?: string[];
}

export interface DiscoverAgentsOptions {
	/** Session artifact directory; its `agents/` subdirectory is the session scope. */
	sessionDir?: string;
}

/** Session-scoped agent definitions live beside the session's other artifacts. */
export function sessionAgentsDir(sessionDir: string): string {
	return path.join(path.resolve(sessionDir), "agents");
}

interface AgentDirectory {
	readDir?: string;
	foreignSessionPath?: SessionPathGuard;
	dir: string;
	source: AgentSource;
	/**
	 * Plugin install path supplying these agents. `${CLAUDE_PLUGIN_ROOT}` /
	 * `${OMP_PLUGIN_ROOT}` in the agent Markdown body are substituted with it
	 * when the definition is loaded, not in bash (#20165).
	 */
	pluginRoot?: string;
	/**
	 * Root of the OMP extension package supplying these agents. Their fields keep
	 * the OMP dialect, except that a package whose manifest declares the Claude
	 * format drops Claude Code's `skills`, as a Claude plugin root does.
	 */
	packageRoot?: string;
}

/**
 * Load agents from a directory.
 */
async function loadAgentsFromDir(
	{ dir, readDir = dir, source, pluginRoot, packageRoot, foreignSessionPath }: AgentDirectory,
	cache: AgentFileCache,
): Promise<{ dir: string; agents: AgentDefinition[] }> {
	const entries = await fs.readdir(readDir, { withFileTypes: true }).catch(() => []);
	const files = entries
		.filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (files.length === 0) return { dir, agents: [] };

	// The manifest, not the registry, determines the dialect. Agents of a Claude
	// plugin root get the model, tools and skills handling below; those of an
	// extension package keep OMP models and tools and drop only `skills`.
	// Do not wait for another plugin's manifest (or probe roots with no agents).
	const manifestRoot = pluginRoot ?? packageRoot;
	const [claudeDialect, loaded] = await Promise.all([
		manifestRoot === undefined ? false : pluginUsesClaudeModelDialect(manifestRoot),
		Promise.all(
			files.map(async file => {
				const filePath = path.join(dir, file.name);
				const readPath = readDir === dir ? filePath : path.join(readDir, file.name);
				try {
					let real = readPath;
					if (foreignSessionPath) {
						for (const target of agentDefinitionPaths(readPath)) {
							try {
								const candidate = await fs.realpath(target);
								if (await foreignSessionPath(candidate)) return null;
								if (target === readPath) real = candidate;
							} catch (error) {
								if (target === readPath || (!isEnoent(error) && !isEnotdir(error))) throw error;
							}
						}
					}
					const agent = await cache.load(real, source);
					return agent && real !== filePath ? { ...agent, filePath } : agent;
				} catch (error) {
					logger.warn("Failed to read agent file", { filePath, error });
					return null;
				}
			}),
		),
	]);
	const agents: AgentDefinition[] = [];
	for (const parsed of loaded) {
		if (!parsed) continue;
		// Claude Code's `skills` preloads the skills it names (OMP's `autoloadSkills`) and limits none.
		const fields = claudeDialect && parsed.skills !== undefined ? { ...parsed, skills: undefined } : parsed;
		if (pluginRoot === undefined) {
			agents.push(fields.source === source ? fields : { ...fields, source });
			continue;
		}
		// The cache is independent of plugin context; don't mutate the parsed entry.
		const agent = { ...fields, source, systemPrompt: substitutePluginRoot(fields.systemPrompt, pluginRoot) };
		if (claudeDialect) {
			agent.model = undefined;
			if (agent.tools) agent.tools = normalizeToolNames(agent.tools.map(normalizeClaudeCodeToolName));
			// `parseAgent` inferred spawns before `Agent` was translated to `task`.
			if (agent.spawns === undefined && agent.tools?.includes("task")) agent.spawns = "*";
		}
		agents.push(agent);
	}
	return { dir, agents };
}

/**
 * Discover agents from filesystem and merge with bundled agents.
 * Precedence (highest wins): session `<artifacts>/agents`, project
 * `.omp/agents`, user `.omp/agents`, NeoPi extension-package agents from the
 * effective `extensions` setting, installed npm/link plugins, Claude
 * marketplace plugin agents (project scope before user), then bundled.
 * @param cwd - Current working directory for project agent discovery
 * @param home - Home directory for user and marketplace discovery
 * @param extensionRoots - Session-local extension roots (explicit + mode + configured)
 * @param sources - Provider switches captured by the caller when keying a shared scan
 */
export async function discoverAgents(
	cwd: string,
	home: string = os.homedir(),
	extensionRoots?: EffectiveExtensionRoots,
	sources = getAgentDiscoverySources(),
	options: DiscoverAgentsOptions = {},
): Promise<DiscoveryResult> {
	const resolvedCwd = path.resolve(cwd);

	const agentDir = getAgentDir();
	const cache = createAgentFileCache(isBunTestRuntime() ? undefined : getTaskAgentsCachePath(agentDir));

	const project = findAllNearestProjectConfigDirs("agents", resolvedCwd)[0];
	const nativeDirs: AgentDirectory[] = [];
	const sessionDir = options.sessionDir ? sessionAgentsDir(options.sessionDir) : null;
	const owned = options.sessionDir ? await readSessionDefinitionDirectory(options.sessionDir) : undefined;
	const foreign = await createSessionPathGuard();
	async function addScope(dir: string, source: "session" | "project" | "user", ownAgents?: string) {
		try {
			const readDir = await realTarget(ownAgents ?? dir);
			const foreignSessionPath = ownAgents ? await createSessionPathGuard(ownAgents) : foreign;
			if (!(await foreignSessionPath(readDir, true))) nativeDirs.push({ dir, readDir, source, foreignSessionPath });
		} catch (error) {
			logger.warn("Skipping unavailable agent directory", { dir, error });
		}
	}
	if (sessionDir && owned) await addScope(sessionDir, "session", sessionAgentsDir(owned));
	if (project) await addScope(project.path, "project");
	const userDir = path.resolve(agentDir, "agents");
	await addScope(userDir, "user");
	const load = (dir: AgentDirectory) => loadAgentsFromDir(dir, cache);

	// Start each lane independently; concatenate their results in precedence order
	// regardless of which provider or directory finishes first.
	const [native, packages, marketplace] = await Promise.all([
		Promise.all(nativeDirs.map(load)),
		sources & PluginAgentSources.OmpPackages
			? listOmpExtensionRoots({ cwd: resolvedCwd, home, repoRoot: null, extensionRoots }).then(roots =>
					Promise.all(
						roots.map(root =>
							load({ dir: path.join(root.path, "agents"), source: root.level, packageRoot: root.path }),
						),
					),
				)
			: [],
		sources & PluginAgentSources.ClaudeMarketplace
			? listClaudePluginRoots(home, resolvedCwd).then(({ roots }) =>
					Promise.all(
						roots
							.toSorted((a, b) => Number(b.scope === "project") - Number(a.scope === "project"))
							.map(plugin =>
								load({
									dir: path.join(plugin.path, "agents"),
									source: plugin.scope === "project" ? "project" : "user",
									pluginRoot: plugin.path,
								}),
							),
					),
				)
			: [],
	]);
	void cache.save();

	const directories = [...native, ...packages, ...marketplace];
	const seen = new Set<string>();
	const loadedAgents: AgentDefinition[] = [];
	for (const { agents } of directories) {
		for (const agent of agents) {
			if (agent.scopeEnabled === false || seen.has(agent.name)) continue;
			seen.add(agent.name);
			loadedAgents.push(agent);
		}
	}

	const bundledAgents = loadBundledAgents().filter(agent => {
		if (seen.has(agent.name)) return false;
		seen.add(agent.name);
		return true;
	});

	return {
		agents: [...loadedAgents, ...bundledAgents],
		projectAgentsDir: project?.path ?? null,
		userAgentsDir: userDir,
		sessionAgentsDir: sessionDir,
		searchedDirs: directories.map(entry => entry.dir),
	};
}

/**
 * Get an agent by name from discovered agents.
 */
export function getAgent(agents: AgentDefinition[], name: string): AgentDefinition | undefined {
	return agents.find(a => a.name === name);
}
