import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Model, ServiceTier } from "@oh-my-pi/pi-ai";
import { scopeCopyName } from "../config/settings-defs";
import type { AgentDefinitionDestinations, AgentsHubDeps } from "../ui/overlays/pickers/agents-hub";
import type { AuthorGenerationDeps } from "./view-model/overlays/author-generation";
import type {
	AgentDefinitionDraft,
	AgentDefinitionScope,
	NamedAgentAdvisor,
} from "./view-model/overlays/agent-definition-fields";
import { agentDefinitionFieldSchema } from "./view-model/overlays/agent-definition-fields";
import { shortenPath } from "../utils/render-utils";
import {
	frontmatterSidecarPath,
	getAgentDir,
	isEnoent,
	parseFrontmatterFile,
	saveFrontmatterFile,
} from "@oh-my-pi/pi-utils";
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
import { parseYamlMappingDocument, yamlDocumentRoot } from "../config/yaml-document";
import type { PersonaLocation } from "../neopi/persona";
import { createSessionPathGuard, isWithin, realTarget, writeSessionDefinition } from "../session/definition-artifacts";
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

const SCOPES: readonly AgentDefinitionScope[] = ["user", "project", "session"];

const reachable = (dir: string) => realTarget(dir).catch(() => undefined);
const unavailablePin = (scope: AgentDefinitionScope) =>
	new Error(`The ${scope} agents directory was unavailable when this draft started; reopen /agents and try again.`);

export type ScopedAgentsHubDeps = Omit<AgentsHubDeps, "saveDefinition"> & {
	/** The real scope directories of the last roster load, for a draft to pin when it starts. */
	definitionDestinations: () => AgentDefinitionDestinations;
	/** `destinations` defaults to the last roster load's directories. */
	saveDefinition: (
		scope: AgentDefinitionScope,
		definition: AgentDefinitionDraft,
		original?: Parameters<AgentsHubDeps["saveDefinition"]>[2],
		destinations?: AgentDefinitionDestinations,
		operation?: Parameters<AgentsHubDeps["saveDefinition"]>[4],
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

// A history remount creates new dependencies, but a retained draft still owns its opening revision.
const loadedDocuments = new WeakMap<
	AgentDefinitionDraft,
	{ definition: AgentDefinitionDraft; text: string; sidecar?: string }
>();
async function readDocument(source: string) {
	const sidecar = frontmatterSidecarPath(source);
	const [text, metadata] = await Promise.all([
		Bun.file(source).text(),
		sidecar
			? Bun.file(sidecar)
					.text()
					.catch(error => {
						if (!isEnoent(error)) throw error;
						return undefined;
					})
			: undefined,
	]);
	return { text, sidecar: metadata, definition: parseAgentDefinitionDocument(text, source) };
}
async function unchangedDocument(agent: AgentDefinitionDraft, source: string) {
	const loaded = loadedDocuments.get(agent);
	const current = await readDocument(source);
	if (
		!loaded ||
		loaded.text !== current.text ||
		loaded.sidecar !== current.sidecar ||
		!isDeepStrictEqual(loaded.definition, current.definition)
	)
		throw new Error(
			`Agent changed since it was loaded: ${shortenPath(source)}. Current: ${current.definition.name} — ${current.definition.description}. Reopen /agents.`,
		);
	return current;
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
		if (destinations[scope] === null) throw unavailablePin(scope);
		const ownRoot = await realTarget(ownDir);
		const pinned = destinations[scope];
		if (pinned !== undefined && pinned !== ownRoot)
			throw new Error(
				`The ${scope} agents directory changed since ${name ? `${name} was loaded` : "this draft started"}; reopen /agents and try again.`,
			);
		// Foreign roots are chosen by their listed path, before canonicalizing: a scope directory that is itself
		// a link to another scope's directory must still count as that other scope.
		const foreignRoots = new Set<string>();
		for (const dir of [...(discovery.searchedDirs ?? []), ...SCOPES.map(candidate => dirs[candidate])]) {
			if (!dir || path.resolve(dir) === ownDir) continue;
			const root = await reachable(dir);
			if (root) foreignRoots.add(root);
		}
		// The active conversation owns its artifact directory's `agents` by name, never by where links there lead:
		// an artifact or agents directory linked into another conversation grants no authority over that one.
		const artifacts = dirs.session ? path.dirname(path.resolve(dirs.session)) : undefined;
		const container = artifacts ? await reachable(path.dirname(artifacts)) : undefined;
		const activeSessionAgents =
			container && artifacts && dirs.session
				? path.join(container, path.basename(artifacts), path.basename(dirs.session))
				: undefined;
		const otherSession = await createSessionPathGuard(activeSessionAgents);
		if (await otherSession(ownRoot, true))
			throw new Error(
				`Refusing to write outside the ${scope} agents directory: ${shortenPath(ownDir)} resolves into another session's storage.`,
			);
		const shared = new Set<string>();
		for (const agent of discovery.candidates ?? discovery.agents) {
			if (!agent.filePath || !path.isAbsolute(agent.filePath) || path.resolve(agent.filePath) === resolved) continue;
			for (const target of [agent.filePath, frontmatterSidecarPath(agent.filePath)]) {
				const real = target ? await reachable(target) : undefined;
				if (real) shared.add(real);
			}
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
			editorContext?.assertTarget?.();
			const discovery = await discover();
			lastDirs = scopeDirs(discovery);
			lastRealDirs = Object.fromEntries(
				await Promise.all(
					SCOPES.map(async scope => {
						const dir = lastDirs[scope];
						return [scope, dir ? ((await reachable(dir)) ?? null) : null] as const;
					}),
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
					const document =
						agent.source !== "bundled" && agent.filePath ? await readDocument(agent.filePath) : undefined;
					const definition = document?.definition ?? agent;
					const winner = effective.get(agent.name);
					const scope = agent.source === "bundled" ? undefined : ownedScope(agent.filePath);
					const winnerScope = winner && winner.source !== "bundled" ? ownedScope(winner.filePath) : undefined;
					const row = {
						...agent,
						...definition,
						scope,
						plugin: agent.source !== "bundled" && scope === undefined,
						overriddenBy:
							winner && winner !== agent
								? (winnerScope ?? (winner.source === "bundled" ? ("bundled" as const) : ("plugin" as const)))
								: undefined,
						disabled: agent.scopeEnabled === false || disabled.has(agent.name),
						globallyDisabled: disabled.has(agent.name),
						overrideModel: (Array.isArray(override) ? override.join(",") : override)?.trim() || undefined,
						prewalkOverride: prewalkOverrides[agent.name]?.trim() || undefined,
						advisorOverride: advisorOverrides[agent.name]?.trim() || undefined,
					};
					if (document) loadedDocuments.set(row, document);
					return row;
				}),
			);
			editorContext?.assertTarget?.();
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
			await unchangedDocument(agent, agent.filePath);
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
		saveDefinition: async (scope, definition, original, destinations = lastRealDirs, operation) => {
			const copying = operation === "copy";
			if (copying && (!original || original.scope === scope)) throw new Error("Choose another scope to copy into.");
			if (operation === "enable" || operation === "disable") {
				const loaded = original && loadedDocuments.get(original)?.definition;
				if (!loaded || original?.scope !== scope) throw new Error("Reopen /agents before changing activation.");
				if (operation === "enable" && cfgTaskDisabledAgents.get(settings).includes(loaded.name))
					throw new Error(
						`"${loaded.name}" is globally disabled by task.disabledAgents. Press b on its /agents row to clear the global ban.`,
					);
				// A toggle must not persist derived defaults or incidental changes to the editor draft.
				definition = loaded;
			}
			if (destinations[scope] === null) throw unavailablePin(scope);
			if (/[\\/\0]/.test(definition.name))
				throw new Error("Agent names cannot contain path separators or NUL characters.");
			if (operation && (!definition.name.trim() || definition.name !== definition.name.trim()))
				throw new Error("An agent name is required and cannot start or end with whitespace.");
			if (scope === "session") {
				// Materialize before authorizing: the checks below then see the transcript's final layout.
				editorContext?.assertTarget?.();
				await editorContext?.ensureSessionTranscript?.();
				editorContext?.assertTarget?.();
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
			let filePath = existing ?? path.join(targetDir, `${definition.name}.md`);
			const write = async () => {
				if (copying) {
					const occupied = new Set([
						...(discovery.candidates ?? discovery.agents).map(agent => agent.name),
						...loadBundledAgents().map(agent => agent.name),
						...cfgTaskDisabledAgents.get(settings),
					]);
					const base = definition.name;
					// A rename leaves its original file name occupied. Skip those files and orphan sidecars
					// without reading a potentially redirected directory before the write guard runs.
					for (;;) {
						const name = scopeCopyName(base, occupied);
						filePath = path.join(targetDir, `${name}.md`);
						await writableScope(filePath, discovery, destinations);
						const sidecar = frontmatterSidecarPath(filePath);
						if (!(await exists(filePath)) && !(sidecar && (await exists(sidecar)))) {
							definition = { ...definition, name };
							break;
						}
						occupied.add(name);
					}
				} else {
					await writableScope(filePath, discovery, destinations, existing ? original?.name : undefined);
				}
				// The first write includes the inactive flag. Renaming never touches a name-based setting
				// shared by other scopes, and a raw draft cannot accidentally reactivate a parked copy.
				const scopeEnabled = operation ? operation === "enable" : original?.scopeEnabled;
				if (scopeEnabled !== undefined) definition = Object.assign({}, definition, { scopeEnabled });
				if (original?.filePath && original.source !== "bundled" && operation) {
					const source = original.filePath;
					if (!(discovery.candidates ?? discovery.agents).some(agent => agent.filePath === source))
						throw new Error("Agent changed since it was loaded. Reopen /agents.");
					const { text, definition: current } = await unchangedDocument(original, source);
					if (operation === "enable" || operation === "disable") {
						// Space edits only activation. Keep comments, keys, body bytes and sidecar ownership intact.
						const { frontmatter, body, sidecarPath } = parseFrontmatterFile(source, text, { rawKeys: true });
						const key = Object.hasOwn(frontmatter, "scope-enabled") ? "scope-enabled" : "scopeEnabled";
						const enabled = operation === "enable";
						let document = text;
						if (!sidecarPath) {
							const fence = /^(?:\uFEFF)?---[ \t]*(\r?\n)([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
							if (!fence) throw new Error(`Cannot safely edit activation in ${shortenPath(source)}.`);
							const yaml = parseYamlMappingDocument(fence[2]!);
							const mapping = yamlDocumentRoot(yaml);
							const insert = !mapping.has(key);
							mapping.set(key, enabled);
							if (insert && !mapping.flow) mapping.items.unshift(mapping.items.pop()!);
							const content = yaml.toString({ lineWidth: 0 }).replaceAll("\n", fence[1]!);
							const start = fence.index + fence[0].indexOf(fence[1]!) + fence[1]!.length;
							document = text.slice(0, start) + content + text.slice(start + fence[2]!.length);
							if (
								!isDeepStrictEqual(parseAgentDefinitionDocument(document), {
									...current,
									scopeEnabled: enabled,
								})
							)
								throw new Error(`Cannot safely edit activation in ${shortenPath(source)}.`);
						}
						editorContext?.assertTarget?.();
						await saveFrontmatterFile(source, {
							frontmatter: { ...frontmatter, [key]: enabled },
							body,
							document,
						});
						return;
					}
				}
				const raw = serializeAgentDefinitionDocument(definition);
				parseAgentDefinitionDocument(raw);
				if (!existing && !copying) {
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
				if (existing && original) await unchangedDocument(original, existing);
				editorContext?.assertTarget?.();
				if (copying) {
					// Never truncate another writer's newly created copy, even after the checks above.
					await fs.writeFile(filePath, raw, { flag: "wx" });
					return;
				}
				// A TOML sidecar beside an existing file receives the metadata; the Markdown keeps its fence.
				await saveFrontmatterFile(filePath, {
					frontmatter: agentDefinitionMetadata(definition),
					body: definition.systemPrompt,
					document: raw,
				});
			};
			if (scope === "session") await writeSessionDefinition(path.dirname(targetDir), write);
			else await write();
			await refresh();
			editorContext?.assertTarget?.();
			return filePath;
		},
	};
}
