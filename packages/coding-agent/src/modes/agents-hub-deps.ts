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
import { frontmatterSidecarPath, getAgentDir, isEnoent, saveFrontmatterFile } from "@oh-my-pi/pi-utils";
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

/** Resolve a path through symlinks; a missing path resolves its nearest existing parent. */
async function realTarget(target: string): Promise<string> {
	try {
		return await fs.realpath(target);
	} catch (error) {
		if (!isEnoent(error)) throw error;
		const parent = path.dirname(target);
		return parent === target ? target : path.join(await realTarget(parent), path.basename(target));
	}
}

/**
 * Reject a write or removal whose Markdown or TOML sidecar resolves outside the
 * scope directory: discovery follows symlinked entries, so an in-scope link
 * must not let the hub mutate another scope's or a plugin's definition.
 */
async function assertInScope(filePath: string, dir: string): Promise<void> {
	const root = await realTarget(dir);
	for (const target of [filePath, frontmatterSidecarPath(filePath)]) {
		if (!target) continue;
		if (path.dirname(await realTarget(target)) !== root)
			throw new Error(`Refusing to write outside the scope's agents directory: ${shortenPath(target)}`);
	}
}

async function exists(target: string): Promise<boolean> {
	try {
		await fs.lstat(target);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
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
		/** The foreground session's persona scopes from `sessionPersonaLocation`; absent means no Session personas. */
		personaLocation?: () => PersonaLocation;
	},
): AgentsHubDeps {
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
		deleteDefinition: async agent => {
			const scope = agent.source === "bundled" ? undefined : ownedScope(agent.filePath);
			if (!scope || !agent.filePath) throw new Error("Only user, project and session definitions can be deleted.");
			await assertInScope(agent.filePath, lastDirs[scope]!);
			// The sidecar goes with its Markdown; an orphan would resurrect old fields on recreate.
			const sidecar = frontmatterSidecarPath(agent.filePath);
			editorContext?.assertTarget?.();
			await fs.rm(agent.filePath);
			if (sidecar) await fs.rm(sidecar, { force: true });
			await refresh();
		},
		dispose: () => generator.dispose(),
		saveDefinition: async (scope, definition, original) => {
			if (/[\\/\0]/.test(definition.name))
				throw new Error("Agent names cannot contain path separators or NUL characters.");
			const raw = serializeAgentDefinitionDocument(definition);
			parseAgentDefinitionDocument(raw);
			lastDirs = scopeDirs(await discover());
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
			if (!existing) {
				const sidecar = frontmatterSidecarPath(filePath);
				for (const target of [filePath, sidecar]) {
					if (target && (await exists(target)))
						throw new Error(`Agent file already exists: ${shortenPath(target)}`);
				}
			}
			await assertInScope(filePath, targetDir);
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
