import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Model, ServiceTier } from "@oh-my-pi/pi-ai";
import type { AgentsHubDeps } from "@oh-my-pi/pi-tui/overlays/agents-hub";
import type { AuthorGenerationDeps } from "@oh-my-pi/pi-tui/overlays/author-generation";
import type {
	AgentDefinitionDraft,
	AgentDefinitionScope,
	NamedAgentAdvisor,
} from "@oh-my-pi/pi-tui/overlays/agent-definition-fields";
import { agentDefinitionFieldSchema } from "@oh-my-pi/pi-tui/overlays/agent-definition-fields";
import { shortenPath } from "@oh-my-pi/pi-tui/render/render-utils";
import { frontmatterSidecarPath, getAgentDir, getSessionsDir, isEnoent, saveFrontmatterFile } from "@oh-my-pi/pi-utils";
import { listNamedAdvisors } from "../advisor/config";
import type { EffectiveExtensionRoots } from "../capability/types";
import { getConfigDirs } from "../config";
import { getKnownRoleIds, getRoleInfo } from "../config/model-roles";
import type { ModelRegistry } from "../config/model-registry";
import {
	resolveAgentAdvisorSelection,
	resolveAgentModelPatterns,
	resolveAgentPrewalkPattern,
	resolveModelOverride,
} from "../config/model-resolver";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import type { PersonaLocation } from "../neopi/persona";
import { readSessionHeaderId } from "../session/session-loader";
import { refreshAgentDiscovery } from "../task";
import { createAgentFieldGenerator } from "../task/agent-generation";
import { listAgentGenerationSources } from "../task/agent-generation-sources";
import {
	agentDefinitionMetadata,
	parseAgentDefinitionDocument,
	serializeAgentDefinitionDocument,
} from "../task/agent-definition-document";
import { inspectAgentDefinition } from "../task/agent-definition-inspection";
import { loadBundledAgents } from "../task/agents";
import { type DiscoveryResult, discoverAgents, sessionAgentsDir } from "../task/discovery";
import { resolveAgentPrewalkDefault } from "../task/prewalk";
import { READ_ONLY_TOOL_NAMES } from "../task/read-only-policy";
import { listAgentDefinitionTools } from "../tools/tool-catalog";
import {
	cfgTaskAgentAdvisor,
	cfgTaskAgentModelOverrides,
	cfgTaskAgentPrewalk,
	cfgTaskDisabledAgents,
	cfgTaskMaxRecursionDepth,
	cfgTaskPrewalk,
} from "../task/settings";
import { createModelBrowserSource } from "./model-browser-source";
import { isJTDSchema } from "../tools/jtd-to-json-schema";

/**
 * Resolve a path through symlinks. A missing path resolves its nearest existing parent; a dangling link resolves
 * to where a write through it would land, never to the link's own name.
 */
async function realTarget(target: string, hops = 0): Promise<string> {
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
		} catch (readError) {
			// ENOENT: nothing there yet; EINVAL: an entry that is not a link.
			if (!isEnoent(readError) && (readError as NodeJS.ErrnoException).code !== "EINVAL") throw readError;
		}
		if (link === undefined) return path.join(realParent, path.basename(target));
		if (hops >= 40) throw new Error(`Too many symbolic links resolving ${shortenPath(target)}`);
		return realTarget(path.resolve(realParent, link), hops + 1);
	}
}

/** Whether `child` is `root` or lies beneath it; both are already real paths. */
function isWithin(child: string, root: string): boolean {
	const relative = path.relative(root, child);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

const SCOPES: readonly AgentDefinitionScope[] = ["user", "project", "session"];

/** Real scope directories captured when a draft starts; Save refuses once the destination's has moved. */
export type AgentDefinitionDestinations = Readonly<Partial<Record<AgentDefinitionScope, string>>>;

export type ScopedAgentsHubDeps = Omit<AgentsHubDeps, "saveDefinition"> & {
	/** The real scope directories of the last roster load, for a draft to pin when it starts. */
	definitionDestinations: () => AgentDefinitionDestinations;
	/** `destinations` defaults to the last roster load's directories. */
	saveDefinition: (
		scope: AgentDefinitionScope,
		definition: AgentDefinitionDraft,
		original?: Parameters<AgentsHubDeps["saveDefinition"]>[2],
		destinations?: AgentDefinitionDestinations,
	) => Promise<string>;
	/** Throw unless Save and Delete could change `filePath`; call before opening it in an external editor. */
	assertDefinitionWritable: (filePath: string, destinations?: AgentDefinitionDestinations) => Promise<void>;
};

async function exists(target: string): Promise<boolean> {
	try {
		await fs.lstat(target);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

async function isSessionTranscript(filePath: string): Promise<boolean> {
	try {
		if (!(await fs.stat(filePath)).isFile()) return false;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	return (await readSessionHeaderId(filePath)) !== undefined;
}

export function createAgentsHubDeps(
	cwd: string,
	settings: Settings,
	modelRegistry: ModelRegistry,
	extensionRoots: () => EffectiveExtensionRoots,
	activeModelPattern?: string,
	defaultModelPattern?: string,
	sessionServiceTier?: (model: Model) => ServiceTier | undefined,
	editorContext?: {
		tools: () => readonly { name: string; description: string }[];
		sessionDir: () => string | undefined;
		skills?: () => readonly { name: string; description?: string; filePath?: string; containRoot?: string }[];
		promptTemplates?: () => readonly PromptTemplate[];
		externalEditor?: (text: string) => Promise<string | null>;
		author?: AuthorGenerationDeps;
		assertTarget?: () => void;
		sessionProvider?: () => string | undefined;
		/**
		 * Write the transcript that owns `sessionDir()` to disk. A Session save calls it after validation, then
		 * requires that transcript, so other sessions' guards recognize the new definitions as this session's.
		 */
		ensureSessionTranscript?: () => Promise<void>;
		/** The foreground session's persona scopes from `sessionPersonaLocation`; absent means no Session personas. */
		personaLocation?: () => PersonaLocation;
	},
): ScopedAgentsHubDeps {
	const tools = () => listAgentDefinitionTools(editorContext?.tools() ?? []);
	const skills = () => editorContext?.skills?.() ?? [];
	const roles = () =>
		getKnownRoleIds(settings).flatMap(id => {
			const info = getRoleInfo(id, settings);
			return info.hidden ? [] : [{ id, label: info.name, description: info.description }];
		});
	const sessionDir = () => editorContext?.sessionDir() ?? undefined;
	const discover = () => discoverAgents(cwd, undefined, extensionRoots(), { sessionDir: sessionDir() });
	const refresh = () => refreshAgentDiscovery(cwd, extensionRoots(), sessionDir());
	/** The directory each scope writes to: discovery's nearest project directory wins over the cwd's. */
	const scopeDirs = (discovery?: DiscoveryResult): Record<AgentDefinitionScope, string | undefined> => {
		const omp = (options: { user: boolean; project: boolean }) =>
			getConfigDirs("agents", { ...options, cwd }).find(dir => dir.source === ".omp")?.path;
		const session = sessionDir();
		return {
			user: discovery?.userAgentsDir ?? omp({ user: true, project: false }),
			project: discovery?.projectAgentsDir ?? omp({ user: false, project: true }),
			session: session ? sessionAgentsDir(session) : undefined,
		};
	};
	let lastDirs = scopeDirs();
	/** Real scope directories of the last roster load: the destinations a draft started then pins. */
	let lastRealDirs: AgentDefinitionDestinations = {};
	/**
	 * The one write rule shared by Save, Delete and the external editor. Only a definition that a user, project
	 * or session directory lists can change. Its Markdown and its TOML sidecar must each resolve into that
	 * directory, or to an exterior file (a dotfiles link) that no other agents directory or definition reaches.
	 * Nothing beneath the sessions root is exterior: there only the active conversation's own agents directory
	 * is writable, so no link reaches another conversation's definitions or transcripts.
	 * Discovery follows symlinked entries, so this stops a scoped link from changing another scope's, a plugin's
	 * or an extension's definition.
	 */
	const writableScope = async (
		filePath: string,
		discovery: DiscoveryResult,
		destinations = lastRealDirs,
		name?: string,
	): Promise<void> => {
		const dirs = scopeDirs(discovery);
		const resolved = path.resolve(filePath);
		const scope = SCOPES.find(
			candidate => dirs[candidate] !== undefined && path.resolve(dirs[candidate]!) === path.dirname(resolved),
		);
		if (!scope)
			throw new Error(
				`Plugin, extension and bundled definitions are read-only; save a copy in a scope instead: ${shortenPath(filePath)}`,
			);
		const ownDir = path.resolve(dirs[scope]!);
		const ownRoot = await realTarget(ownDir);
		const pinned = destinations[scope];
		if (pinned !== undefined && pinned !== ownRoot)
			throw new Error(
				`The ${scope} agents directory changed since ${name ? `${name} was loaded` : "this draft started"}; reopen /agents and try again.`,
			);
		// Foreign roots are chosen by their listed path, before canonicalizing: a scope directory that is itself
		// a link to another scope's directory must still count as that other scope.
		const foreignRoots = new Set<string>();
		for (const dir of [...(discovery.searchedDirs ?? []), ...SCOPES.map(candidate => dirs[candidate])])
			if (dir && path.resolve(dir) !== ownDir) foreignRoots.add(await realTarget(dir));
		const sessionsRoot = await realTarget(getSessionsDir());
		// The active conversation owns its artifact directory's `agents` by name, never by where links there lead:
		// an artifact or agents directory linked into another conversation grants no authority over that one.
		const artifacts = dirs.session ? path.dirname(path.resolve(dirs.session)) : undefined;
		const container = artifacts ? await realTarget(path.dirname(artifacts)) : undefined;
		const activeSessionAgents =
			container && artifacts && dirs.session
				? path.join(container, path.basename(artifacts), path.basename(dirs.session))
				: undefined;
		const probes = new Map<string, Promise<boolean>>();
		const transcript = (file: string): Promise<boolean> => {
			let pending = probes.get(file);
			if (!pending) {
				pending = isSessionTranscript(file);
				probes.set(file, pending);
			}
			return pending;
		};
		// An inactive conversation can live under any custom --session-dir. Walk the real
		// ancestors rather than trusting a spelling or the active session's container.
		const otherSession = async (real: string, directory = false): Promise<boolean> => {
			const withinActive = activeSessionAgents !== undefined && isWithin(real, activeSessionAgents);
			if (!withinActive && isWithin(real, sessionsRoot)) return true;
			if (!directory && real.endsWith(".jsonl") && (await transcript(real))) return true;
			for (let dir = directory ? real : path.dirname(real); ; dir = path.dirname(dir)) {
				if (withinActive && dir === activeSessionAgents) return false;
				if (path.dirname(dir) === dir) return false;
				if (await transcript(`${dir}.jsonl`)) return true;
			}
		};
		if (await otherSession(ownRoot, true))
			throw new Error(
				`Refusing to write outside the ${scope} agents directory: ${shortenPath(ownDir)} resolves into another session's storage.`,
			);
		const shared = new Set<string>();
		for (const agent of discovery.candidates ?? discovery.agents) {
			if (!agent.filePath || !path.isAbsolute(agent.filePath) || path.resolve(agent.filePath) === resolved) continue;
			for (const target of [agent.filePath, frontmatterSidecarPath(agent.filePath)])
				if (target) shared.add(await realTarget(target));
		}
		for (const target of [resolved, frontmatterSidecarPath(resolved)]) {
			if (!target) continue;
			const real = await realTarget(target);
			if ([...foreignRoots].some(root => isWithin(real, root)))
				throw new Error(
					`Refusing to write outside the ${scope} agents directory: ${shortenPath(target)} links into another agents directory.`,
				);
			if (await otherSession(real))
				throw new Error(
					`Refusing to write outside the ${scope} agents directory: ${shortenPath(target)} resolves into another session's storage.`,
				);
			if (path.dirname(real) === ownRoot) continue;
			if (shared.has(real))
				throw new Error(
					`Refusing to write ${shortenPath(target)}: another agent definition links to the same file.`,
				);
		}
	};
	const ownedScope = (filePath: string | undefined): AgentDefinitionScope | undefined => {
		if (!filePath || !path.isAbsolute(filePath)) return undefined;
		const dir = path.dirname(path.resolve(filePath));
		return (Object.keys(lastDirs) as AgentDefinitionScope[]).find(
			scope => lastDirs[scope] !== undefined && path.resolve(lastDirs[scope]!) === dir,
		);
	};
	// Inspection runs on every keystroke; it reads the last discovery and advisor catalog instead of rescanning.
	let knownAgents: readonly (AgentDefinitionDraft & { source: string })[] = [];
	let advisorCache: readonly NamedAgentAdvisor[] | undefined;
	const listAdvisors = async () => {
		const advisors = await listNamedAdvisors(cwd, getAgentDir(), editorContext?.sessionDir());
		advisorCache = advisors;
		return advisors;
	};
	void listAdvisors().catch(() => undefined);
	const modelPatterns = (name: string, model: string[] | undefined) => {
		const override = cfgTaskAgentModelOverrides.get(settings)[name];
		return resolveAgentModelPatterns({
			settingsOverride: (Array.isArray(override) ? override.join(",") : override)?.trim() || undefined,
			agentModel: model,
			settings,
			activeModelPattern,
			fallbackModelPattern: defaultModelPattern,
		});
	};
	const resolvePatterns = (patterns: string[]): string | undefined => {
		if (!patterns.length) return undefined;
		const { model, thinkingLevel, explicitThinkingLevel } = resolveModelOverride(patterns, modelRegistry, settings);
		return model
			? `${model.provider}/${model.id}${explicitThinkingLevel && thinkingLevel ? `:${thinkingLevel}` : ""}`
			: undefined;
	};
	const advisorLabel = (advisor: AgentDefinitionDraft["advisor"], override: string | undefined) => {
		const selection = resolveAgentAdvisorSelection({ settingsOverride: override, agentAdvisor: advisor });
		return selection?.definition
			? "ref" in selection.definition
				? selection.definition.ref
				: selection.definition.inline.name
			: selection
				? (selection.model ?? "@advisor")
				: undefined;
	};
	const generator = createAgentFieldGenerator({
		settings,
		modelRegistry,
		sessionProvider: editorContext?.sessionProvider,
		cwd,
		schema: () => agentDefinitionFieldSchema,
		tools,
		advisors: listAdvisors,
		agents: () => knownAgents,
		skills,
		roles,
		readOnlyTools: READ_ONLY_TOOL_NAMES,
		maxRecursionDepth: () => cfgTaskMaxRecursionDepth.get(settings),
	});
	return {
		browserSource: createModelBrowserSource(settings, sessionServiceTier),
		sessionScopeAvailable: () => sessionDir() !== undefined,
		loadAgents: async () => {
			const discovery = await discover();
			lastDirs = scopeDirs(discovery);
			lastRealDirs = Object.fromEntries(
				await Promise.all(
					SCOPES.flatMap(scope =>
						lastDirs[scope] ? [realTarget(lastDirs[scope]!).then(real => [scope, real] as const)] : [],
					),
				),
			);
			const effective = new Map(discovery.agents.map(agent => [agent.name, agent]));
			// Every candidate in precedence order, then bundled definitions, so a hidden definition stays editable.
			const agents = [...(discovery.candidates ?? discovery.agents), ...loadBundledAgents()].filter(
				(agent, index, all) => all.indexOf(agent) === index,
			);
			const disabled = new Set(cfgTaskDisabledAgents.get(settings));
			const overrides = cfgTaskAgentModelOverrides.get(settings);
			const prewalkOverrides = cfgTaskAgentPrewalk.get(settings);
			const advisorOverrides = cfgTaskAgentAdvisor.get(settings);
			const loaded = await Promise.all(
				agents.map(async agent => {
					const override = overrides[agent.name];
					const definition =
						agent.source !== "bundled" && agent.filePath
							? parseAgentDefinitionDocument(await Bun.file(agent.filePath).text(), agent.filePath)
							: agent;
					const winner = effective.get(agent.name);
					const scope = agent.source === "bundled" ? undefined : ownedScope(agent.filePath);
					const winnerScope = winner && winner.source !== "bundled" ? ownedScope(winner.filePath) : undefined;
					return {
						...agent,
						...definition,
						scope,
						plugin: agent.source !== "bundled" && scope === undefined,
						overriddenBy:
							winner && winner !== agent
								? (winnerScope ?? (winner.source === "bundled" ? ("bundled" as const) : ("plugin" as const)))
								: undefined,
						disabled: disabled.has(agent.name),
						overrideModel: (Array.isArray(override) ? override.join(",") : override)?.trim() || undefined,
						prewalkOverride: prewalkOverrides[agent.name]?.trim() || undefined,
						advisorOverride: advisorOverrides[agent.name]?.trim() || undefined,
					};
				}),
			);
			knownAgents = loaded;
			return loaded;
		},
		getAvailableModels: () => modelRegistry.getAvailable(),
		effectiveModelPatterns: agent => modelPatterns(agent.name, agent.model),
		resolvePatterns,
		effectivePrewalkPattern: agent =>
			resolveAgentPrewalkPattern({
				settingsOverride: agent.prewalkOverride,
				agentPrewalk: resolveAgentPrewalkDefault(agent, cfgTaskPrewalk.get(settings)),
			}),
		effectiveAdvisorPattern: agent => advisorLabel(agent.advisor, agent.advisorOverride),
		setAgentDisabled: (name, { disabled }) => cfgTaskDisabledAgents.setMember(settings, name, { member: disabled }),
		setAgentOverride: (property, name, value) => {
			const setting =
				property === "model"
					? cfgTaskAgentModelOverrides
					: property === "prewalk"
						? cfgTaskAgentPrewalk
						: cfgTaskAgentAdvisor;
			if (property !== "model") {
				setting.setEntry(settings, name, value);
				return;
			}
			const active = cfgTaskAgentModelOverrides.get(settings);
			cfgTaskAgentModelOverrides.setEntry(settings, name, value);
			cfgTaskAgentModelOverrides.clearOverride(settings);
			const persisted = cfgTaskAgentModelOverrides.get(settings);
			const picks = Object.entries(active).filter(
				([agent, pick]) => agent !== name && JSON.stringify(pick) !== JSON.stringify(persisted[agent]),
			);
			if (picks.length)
				cfgTaskAgentModelOverrides.override(settings, { ...persisted, ...Object.fromEntries(picks) });
		},
		editor: {
			get tools() {
				return tools();
			},
			readOnlyTools: [...READ_ONLY_TOOL_NAMES],
			get roles() {
				return roles();
			},
			get skills() {
				return skills();
			},
			listAdvisors,
			listGenerationSources: () =>
				listAgentGenerationSources({
					cwd,
					settings,
					extensionRoots: extensionRoots(),
					personaLocation: editorContext?.personaLocation?.() ?? { cwd },
					agents: async () => (await discover()).agents,
					advisors: listAdvisors,
					promptTemplates: editorContext?.promptTemplates?.() ?? [],
					skills: skills(),
				}),
			parse: parseAgentDefinitionDocument,
			serialize: serializeAgentDefinitionDocument,
			author: editorContext?.author,
			generate: request => generator.generateAgentFields(request),
			externalEditor: editorContext?.externalEditor,
			outputSchemaDialect: schema => (isJTDSchema(schema) ? "jtd" : "json-schema"),
		},
		inspectDefinition: (definition, original) => {
			const prewalkOverrides = cfgTaskAgentPrewalk.get(settings);
			const advisorOverrides = cfgTaskAgentAdvisor.get(settings);
			const modelOverride = cfgTaskAgentModelOverrides.get(settings)[definition.name];
			const toolNames = new Set(tools().map(tool => tool.name));
			const skillNames = editorContext?.skills ? new Set(skills().map(skill => skill.name)) : undefined;
			return inspectAgentDefinition(definition, {
				known: knownAgents,
				originalName: original?.name,
				toolNames,
				skillNames,
				advisors: advisorCache,
				modelPatterns: draft => modelPatterns(draft.name, draft.model),
				resolveModel: resolvePatterns,
				prewalkTarget: draft =>
					resolveAgentPrewalkPattern({
						settingsOverride: prewalkOverrides[draft.name]?.trim() || undefined,
						agentPrewalk: resolveAgentPrewalkDefault(
							{ ...draft, source: original?.source ?? "project" },
							cfgTaskPrewalk.get(settings),
						),
					}),
				advisorSummary: draft => advisorLabel(draft.advisor, advisorOverrides[draft.name]?.trim() || undefined),
				overrides: name => ({
					model: (Array.isArray(modelOverride) ? modelOverride.join(",") : modelOverride)?.trim() || undefined,
					prewalk: prewalkOverrides[name]?.trim() || undefined,
					advisor: advisorOverrides[name]?.trim() || undefined,
				}),
				maxRecursionDepth: cfgTaskMaxRecursionDepth.get(settings),
			});
		},
		deleteDefinition: async (agent, destinations) => {
			if (agent.source === "bundled" || !agent.filePath)
				throw new Error("Only user, project and session definitions can be deleted.");
			await writableScope(agent.filePath, await discover(), destinations, agent.name);
			// The sidecar goes with its Markdown; an orphan would resurrect old fields on recreate.
			const sidecar = frontmatterSidecarPath(agent.filePath);
			editorContext?.assertTarget?.();
			await fs.rm(agent.filePath);
			if (sidecar) await fs.rm(sidecar, { force: true });
			await refresh();
		},
		definitionDestinations: () => lastRealDirs,
		assertDefinitionWritable: async (filePath, destinations) => {
			await writableScope(filePath, await discover(), destinations);
			editorContext?.assertTarget?.();
		},
		dispose: () => generator.dispose(),
		saveDefinition: async (scope, definition, original, destinations = lastRealDirs) => {
			if (/[\\/\0]/.test(definition.name))
				throw new Error("Agent names cannot contain path separators or NUL characters.");
			const raw = serializeAgentDefinitionDocument(definition);
			parseAgentDefinitionDocument(raw);
			if (scope === "session") {
				// Materialize before authorizing: the checks below then see the transcript's final layout.
				editorContext?.assertTarget?.();
				await editorContext?.ensureSessionTranscript?.();
				editorContext?.assertTarget?.();
				// Another session's guard recognizes this directory only by its companion transcript.
				const artifacts = sessionDir();
				const transcript = artifacts ? `${path.resolve(artifacts)}.jsonl` : undefined;
				if (transcript && !(await isSessionTranscript(transcript)))
					throw new Error(
						`Session definitions need this conversation's transcript on disk: ${shortenPath(transcript)} is missing.`,
					);
			}
			const discovery = await discover();
			lastDirs = scopeDirs(discovery);
			const targetDir = lastDirs[scope];
			if (!targetDir)
				throw new Error(
					scope === "session"
						? "This session has no artifact directory for session definitions."
						: `Cannot resolve ${scope} agents directory.`,
				);
			// An in-place save rewrites the file it loaded, never a fresh path: if that file's scope directory
			// moved (e.g. a nearer project `.omp/agents` appeared), refuse rather than create a second definition.
			const existing =
				original && original.source !== "bundled" && original.scope === scope ? original.filePath : undefined;
			if (
				original?.scope === scope &&
				(!existing || path.dirname(path.resolve(existing)) !== path.resolve(targetDir))
			)
				throw new Error(
					`The ${scope} agents directory changed since ${original.name} was loaded; reopen /agents before saving.`,
				);
			const filePath = existing ?? path.join(targetDir, `${definition.name}.md`);
			await writableScope(filePath, discovery, destinations, existing ? original?.name : undefined);
			if (!existing) {
				const sidecar = frontmatterSidecarPath(filePath);
				for (const target of [filePath, sidecar]) {
					if (target && (await exists(target)))
						throw new Error(`Agent file already exists: ${shortenPath(target)}`);
				}
			}
			// Names come from frontmatter, not file names: only a definition the destination scope already owns
			// collides, including one another scope shadows. The source of a copy lives elsewhere and never does.
			const duplicate = (discovery.candidates ?? discovery.agents).find(
				agent =>
					agent.name === definition.name &&
					agent.filePath !== undefined &&
					path.isAbsolute(agent.filePath) &&
					path.dirname(path.resolve(agent.filePath)) === path.resolve(targetDir) &&
					path.resolve(agent.filePath) !== path.resolve(filePath),
			);
			if (duplicate?.filePath)
				throw new Error(
					`A ${scope} agent named ${definition.name} already exists: ${shortenPath(duplicate.filePath)}`,
				);
			editorContext?.assertTarget?.();
			await fs.mkdir(targetDir, { recursive: true });
			// A TOML sidecar beside an existing file receives the metadata; the Markdown keeps its fence.
			await saveFrontmatterFile(filePath, {
				frontmatter: agentDefinitionMetadata(definition),
				body: definition.systemPrompt,
				document: raw,
			});
			await refresh();
			return filePath;
		},
	};
}
