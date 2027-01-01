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
import { isEnoent, isEnotdir, logger } from "@oh-my-pi/pi-utils";
import { isProviderEnabled, isUserSourceEnabled } from "../capability";
import type { EffectiveExtensionRoots } from "../capability/types";
import { findAllNearestProjectConfigDirs, getConfigDirs } from "../config";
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
import { loadBundledAgents, parseAgent } from "./agents";
import type { AgentSource } from "@oh-my-pi/pi-tui/tools/task";
import type { AgentDefinition } from "./types";

const TASK_AGENT_CONFIG_SOURCE = ".omp";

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
	dir: string;
	source: AgentSource;
	/** Frontmatter is the Claude Code dialect: drop `model:` and translate `tools:`. */
	claudeDialect?: boolean;
	/**
	 * Plugin install path supplying these agents. `${CLAUDE_PLUGIN_ROOT}` /
	 * `${OMP_PLUGIN_ROOT}` in the agent Markdown body are substituted with it
	 * when the definition is loaded, not in bash (#20165).
	 */
	pluginRoot?: string;
	foreignSessionPath?: SessionPathGuard;
}

/**
 * Load agents from a directory.
 */
async function loadAgentsFromDir({
	dir,
	readDir = dir,
	source,
	claudeDialect,
	pluginRoot,
	foreignSessionPath,
}: AgentDirectory): Promise<AgentDefinition[]> {
	const entries = await fs.readdir(readDir, { withFileTypes: true }).catch(() => []);
	const files = entries
		.filter(entry => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(async file => {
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
				const agent = parseAgent(readPath, await fs.readFile(real, "utf-8"), source, "warn");
				agent.filePath = filePath;
				// Claude Code parity (#20165): plugin agents resolve
				// ${CLAUDE_PLUGIN_ROOT} / ${OMP_PLUGIN_ROOT} in the Markdown
				// body when the definition is loaded, not in bash.
				if (pluginRoot !== undefined) agent.systemPrompt = substitutePluginRoot(agent.systemPrompt, pluginRoot);
				if (claudeDialect) {
					// Claude-format frontmatter: `model:` is a Claude alias, not an
					// NeoPi selector, and `tools:` uses Claude names (#7966).
					agent.model = undefined;
					if (agent.tools) agent.tools = normalizeToolNames(agent.tools.map(normalizeClaudeCodeToolName));
					// `parseAgent` inferred spawns from the untranslated names, so `Agent`
					// (→ task) missed it; re-apply the same rule to the result.
					if (agent.spawns === undefined && agent.tools?.includes("task")) agent.spawns = "*";
				}
				return agent;
			} catch (error) {
				logger.warn("Failed to read agent file", { filePath, error });
				return null;
			}
		});

	return (await Promise.all(files)).filter(Boolean) as AgentDefinition[];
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
 * @param options - Session artifact directory for session-scoped definitions
 */
export async function discoverAgents(
	cwd: string,
	home: string = os.homedir(),
	extensionRoots?: EffectiveExtensionRoots,
	options: DiscoverAgentsOptions = {},
): Promise<DiscoveryResult> {
	const resolvedCwd = path.resolve(cwd);

	const userDirs = getConfigDirs("agents", { project: false })
		.filter(entry => entry.source === TASK_AGENT_CONFIG_SOURCE)
		.map(entry => ({
			...entry,
			path: path.resolve(entry.path),
		}));

	const projectDirs = findAllNearestProjectConfigDirs("agents", resolvedCwd)
		.filter(entry => entry.source === TASK_AGENT_CONFIG_SOURCE)
		.map(entry => ({
			...entry,
			path: path.resolve(entry.path),
		}));

	const orderedDirs: AgentDirectory[] = [];
	const sessionDir = options.sessionDir ? sessionAgentsDir(options.sessionDir) : null;
	const owned = options.sessionDir ? await readSessionDefinitionDirectory(options.sessionDir) : undefined;
	const foreign = await createSessionPathGuard();
	async function addScope(dir: string, source: "session" | "project" | "user", ownAgents?: string) {
		try {
			const readDir = await realTarget(ownAgents ?? dir);
			const foreignSessionPath = ownAgents ? await createSessionPathGuard(ownAgents) : foreign;
			if (!(await foreignSessionPath(readDir, true))) orderedDirs.push({ dir, readDir, source, foreignSessionPath });
		} catch (error) {
			logger.warn("Skipping unavailable agent directory", { dir, error });
		}
	}
	if (sessionDir && owned) await addScope(sessionDir, "session", sessionAgentsDir(owned));
	const project = projectDirs[0];
	if (project) await addScope(project.path, "project");
	const user = userDirs[0];
	if (user) await addScope(user.path, "user");

	// Extension-package agents use the same effective root set as sibling
	// skills/hooks/tools, threaded whole so explicit roots and mode survive.
	const packageRoots = isProviderEnabled("omp-plugins")
		? await listOmpExtensionRoots({ cwd: resolvedCwd, home, repoRoot: null, extensionRoots })
		: [];
	for (const root of packageRoots) {
		orderedDirs.push({ dir: path.join(root.path, "agents"), source: root.level });
	}

	// Load agents from Claude Code marketplace plugins (respects disabledProviders and opt-in).
	// User-scope roots whose origin is not the foreign ~/.claude/plugins tree (NeoPi's own
	// installs and `--plugin-dir` roots) survive the claude-plugins opt-in gate, mirroring
	// isSourceEnabled in extensibility/skills.ts (#10743). Without this, `--plugin-dir` and
	// NeoPi-installed agents are dropped at user scope whenever the Claude source is disabled.
	const claudePluginsUserEnabled = isUserSourceEnabled("claude-plugins") || isUserSourceEnabled("claude");
	const { roots: pluginRoots } = isProviderEnabled("claude-plugins")
		? await listClaudePluginRoots(home, resolvedCwd)
		: { roots: [] };
	const filteredPluginRoots = pluginRoots.filter(
		r => r.scope === "project" || claudePluginsUserEnabled || r.origin !== "claude",
	);
	const sortedPluginRoots = [...filteredPluginRoots].sort((a, b) => {
		if (a.scope === b.scope) return 0;
		return a.scope === "project" ? -1 : 1;
	});
	const pluginClaudeDialect = await Promise.all(
		// The manifest, not the installing registry, determines how to read model and tool names.
		// Native and Agent-Plugins-standard agents retain their own selectors (#7966, #12028).
		sortedPluginRoots.map(
			async plugin => plugin.origin === "claude" || (await pluginUsesClaudeModelDialect(plugin.path)),
		),
	);
	sortedPluginRoots.forEach((plugin, index) => {
		orderedDirs.push({
			dir: path.join(plugin.path, "agents"),
			source: plugin.scope === "project" ? "project" : "user",
			claudeDialect: pluginClaudeDialect[index],
			pluginRoot: plugin.path,
		});
	});

	const candidates = (await Promise.all(orderedDirs.map(loadAgentsFromDir))).flat();
	const seen = new Set<string>();
	const loadedAgents = candidates.filter(agent => {
		// A parked copy remains editable in /agents but must not mask a live namesake in another scope.
		if (agent.scopeEnabled === false) return false;
		if (seen.has(agent.name)) return false;
		seen.add(agent.name);
		return true;
	});

	const bundledAgents = loadBundledAgents().filter(agent => {
		if (seen.has(agent.name)) return false;
		seen.add(agent.name);
		return true;
	});

	const projectAgentsDir = projectDirs.length > 0 ? projectDirs[0].path : null;

	return {
		agents: [...loadedAgents, ...bundledAgents],
		candidates,
		projectAgentsDir,
		userAgentsDir: user?.path ?? null,
		sessionAgentsDir: sessionDir,
		searchedDirs: orderedDirs.map(entry => entry.dir),
	};
}

/**
 * Get an agent by name from discovered agents.
 */
export function getAgent(agents: AgentDefinition[], name: string): AgentDefinition | undefined {
	return agents.find(a => a.name === name);
}
