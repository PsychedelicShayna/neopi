/**
 * Backend adapter manifest: every NeoPi SDK value the deck reads, as
 * `{module, export}` grouped into capability features with a tier.
 *
 * - `required`: the deck cannot run without it. A backend missing any of these
 *   is rejected with a diagnostic naming each missing module/export.
 * - `optional-feature`: a missing export disables only that feature, and the
 *   feature reports which exports are missing. Consumers go through
 *   `feature(name)` in runtime.ts, which throws that diagnostic.
 *
 * Modules are package specifiers, resolved against the backend tree's own
 * `node_modules` (so subpaths such as `pi-coding-agent/internal-urls` are
 * allowed, per plan C2). Module types come from the in-tree workspace packages via
 * `typeof import(...)`; `op()` rejects an export name the module doesn't have
 * at compile time. `files` lists tree-relative files a feature needs that are
 * not imported (the CLI a routine agent step spawns).
 *
 * This file and runtime.ts are the only places allowed to reach SDK values;
 * scripts/check-sdk-imports.ts enforces it.
 */

export type ModuleTypes = {
	"@oh-my-pi/pi-utils": typeof import("@oh-my-pi/pi-utils");
	"@oh-my-pi/pi-ai": typeof import("@oh-my-pi/pi-ai");
	"@oh-my-pi/pi-coding-agent": typeof import("@oh-my-pi/pi-coding-agent");
	"@oh-my-pi/pi-coding-agent/advisor/config": typeof import("@oh-my-pi/pi-coding-agent/advisor/config");
	"@oh-my-pi/pi-coding-agent/advisor/settings": typeof import("@oh-my-pi/pi-coding-agent/advisor/settings");
	"@oh-my-pi/pi-coding-agent/advisor/watchdog": typeof import("@oh-my-pi/pi-coding-agent/advisor/watchdog");
	"@oh-my-pi/pi-coding-agent/capability": typeof import("@oh-my-pi/pi-coding-agent/capability");
	"@oh-my-pi/pi-coding-agent/capability/skill": typeof import("@oh-my-pi/pi-coding-agent/capability/skill");
	"@oh-my-pi/pi-coding-agent/config/model-settings": typeof import("@oh-my-pi/pi-coding-agent/config/model-settings");
	"@oh-my-pi/pi-coding-agent/config/model-roles": typeof import("@oh-my-pi/pi-coding-agent/config/model-roles");
	"@oh-my-pi/pi-coding-agent/config/model-resolver": typeof import("@oh-my-pi/pi-coding-agent/config/model-resolver");
	"@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-selector": typeof import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-selector");
	"@oh-my-pi/pi-coding-agent/modes/model-browser-source": typeof import("@oh-my-pi/pi-coding-agent/modes/model-browser-source");
	"@oh-my-pi/pi-coding-agent/modes/rpc/rpc-roles": typeof import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-roles");
	"@oh-my-pi/pi-tui/thinking": typeof import("@oh-my-pi/pi-tui/thinking");
	"@oh-my-pi/pi-coding-agent/config/models-config": typeof import("@oh-my-pi/pi-coding-agent/config/models-config");
	"@oh-my-pi/pi-coding-agent/config/all-settings": typeof import("@oh-my-pi/pi-coding-agent/config/all-settings");
	"@oh-my-pi/pi-coding-agent/config/registry": typeof import("@oh-my-pi/pi-coding-agent/config/registry");
	"@oh-my-pi/pi-coding-agent/session/settings": typeof import("@oh-my-pi/pi-coding-agent/session/settings");
	"@oh-my-pi/pi-coding-agent/session/retry-fallback-chains": typeof import("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains");
	"@oh-my-pi/pi-coding-agent/extensibility/extensions/compact-handler": typeof import("@oh-my-pi/pi-coding-agent/extensibility/extensions/compact-handler");
	"@oh-my-pi/pi-coding-agent/extensibility/extensions/get-commands-handler": typeof import("@oh-my-pi/pi-coding-agent/extensibility/extensions/get-commands-handler");
	"@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace": typeof import("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace");
	"@oh-my-pi/pi-coding-agent/internal-urls": typeof import("@oh-my-pi/pi-coding-agent/internal-urls");
	"@oh-my-pi/pi-coding-agent/mcp/config": typeof import("@oh-my-pi/pi-coding-agent/mcp/config");
	// #90 reads and writes MCP server definitions; grouped here so the sorted
	// list above keeps one insertion point per workstream.
	"@oh-my-pi/pi-coding-agent/mcp/config-writer": typeof import("@oh-my-pi/pi-coding-agent/mcp/config-writer");
	"@oh-my-pi/pi-coding-agent/mcp/settings": typeof import("@oh-my-pi/pi-coding-agent/mcp/settings");
	"@oh-my-pi/pi-coding-agent/capability/mcp": typeof import("@oh-my-pi/pi-coding-agent/capability/mcp");
	// #26 routine `mcp` steps and the Integrations page call tools without a chat.
	"@oh-my-pi/pi-coding-agent/mcp/client": typeof import("@oh-my-pi/pi-coding-agent/mcp/client");
	"@oh-my-pi/pi-coding-agent/mcp/manager": typeof import("@oh-my-pi/pi-coding-agent/mcp/manager");
	"@oh-my-pi/pi-coding-agent/capability/fs": typeof import("@oh-my-pi/pi-coding-agent/capability/fs");
	// #32 authors user skills with NeoPi's own frontmatter parser and skill validator.
	"@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format": typeof import("@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format");
	"@oh-my-pi/pi-coding-agent/discovery": typeof import("@oh-my-pi/pi-coding-agent/discovery");
	"@oh-my-pi/pi-coding-agent/discovery/helpers": typeof import("@oh-my-pi/pi-coding-agent/discovery/helpers");
	"@oh-my-pi/pi-coding-agent/extensibility/settings": typeof import("@oh-my-pi/pi-coding-agent/extensibility/settings");
	"@oh-my-pi/pi-coding-agent/modes/components/extensions/mcp-runtime": typeof import("@oh-my-pi/pi-coding-agent/modes/components/extensions/mcp-runtime");
	"@oh-my-pi/pi-utils/file-lock": typeof import("@oh-my-pi/pi-utils/file-lock");
	"@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents": typeof import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents");
	"@oh-my-pi/pi-coding-agent/moa/authoring": typeof import("@oh-my-pi/pi-coding-agent/moa/authoring");
	"@oh-my-pi/pi-coding-agent/moa/authoring-files": typeof import("@oh-my-pi/pi-coding-agent/moa/authoring-files");
	"@oh-my-pi/pi-coding-agent/moa/config": typeof import("@oh-my-pi/pi-coding-agent/moa/config");
	"@oh-my-pi/pi-coding-agent/moa/registration": typeof import("@oh-my-pi/pi-coding-agent/moa/registration");
	"@oh-my-pi/pi-coding-agent/moa/resolve": typeof import("@oh-my-pi/pi-coding-agent/moa/resolve");
	"@oh-my-pi/pi-coding-agent/moa/toml": typeof import("@oh-my-pi/pi-coding-agent/moa/toml");
	"@oh-my-pi/pi-coding-agent/moa/validate": typeof import("@oh-my-pi/pi-coding-agent/moa/validate");
	"@oh-my-pi/pi-coding-agent/moa/web-server": typeof import("@oh-my-pi/pi-coding-agent/moa/web-server");
	"@oh-my-pi/pi-coding-agent/plan-mode/approved-plan": typeof import("@oh-my-pi/pi-coding-agent/plan-mode/approved-plan");
	"@oh-my-pi/pi-coding-agent/registry/agent-lifecycle": typeof import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle");
	"@oh-my-pi/pi-coding-agent/registry/agent-registry": typeof import("@oh-my-pi/pi-coding-agent/registry/agent-registry");
	"@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins": typeof import("@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins");
	"@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry": typeof import("@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry");
	"@oh-my-pi/pi-coding-agent/tools/resolve": typeof import("@oh-my-pi/pi-coding-agent/tools/resolve");
	"@oh-my-pi/pi-tui/overlays/settings-defs": typeof import("@oh-my-pi/pi-tui/overlays/settings-defs");
	"@oh-my-pi/pi-tui/theme/theme": typeof import("@oh-my-pi/pi-tui/theme/theme");
	"@oh-my-pi/pi-tui/tools/tool-errors": typeof import("@oh-my-pi/pi-tui/tools/tool-errors");
};

export type ModuleSpecifier = keyof ModuleTypes;
export type Tier = "required" | "optional-feature";

export interface ExportRef<M extends ModuleSpecifier = ModuleSpecifier, E extends string = string> {
	readonly module: M;
	readonly export: E;
}

export interface FeatureSpec {
	readonly tier: Tier;
	/** Workstream or deck file that consumes the feature. */
	readonly consumers: readonly string[];
	readonly exports: Readonly<Record<string, ExportRef>>;
	/** Tree-relative files the feature needs on disk (not imported). */
	readonly files?: readonly string[];
}

function op<M extends ModuleSpecifier, E extends keyof ModuleTypes[M] & string>(module: M, name: E): ExportRef<M, E> {
	return { module, export: name };
}

const CODING_AGENT = "@oh-my-pi/pi-coding-agent";

export const MANIFEST = {
	/** Sessions, auth, commands, skills, marketplace, internal URLs, theme: the deck's baseline. */
	core: {
		tier: "required",
		consumers: [
			"bridge/in-process.ts",
			"auth-singleton.ts",
			"routes-auth-oauth.ts",
			"routes-slash-commands.ts",
			"skills-service.ts",
			"skills-watcher.ts",
			"marketplace-service.ts",
			"index.ts",
		],
		exports: {
			createAgentSession: op(CODING_AGENT, "createAgentSession"),
			SessionManager: op(CODING_AGENT, "SessionManager"),
			ModelRegistry: op(CODING_AGENT, "ModelRegistry"),
			discoverAuthStorage: op(CODING_AGENT, "discoverAuthStorage"),
			settings: op(CODING_AGENT, "settings"),
			Settings: op(CODING_AGENT, "Settings"),
			getAgentDir: op(CODING_AGENT, "getAgentDir"),
			VERSION: op(CODING_AGENT, "VERSION"),
			cfgModelRoles: op("@oh-my-pi/pi-coding-agent/config/model-settings", "cfgModelRoles"),
			cfgRetryEnabled: op("@oh-my-pi/pi-coding-agent/session/settings", "cfgRetryEnabled"),
			cfgRetryModelFallback: op("@oh-my-pi/pi-coding-agent/session/settings", "cfgRetryModelFallback"),
			cfgRetryFallbackChains: op("@oh-my-pi/pi-coding-agent/session/settings", "cfgRetryFallbackChains"),
			getEnvApiKey: op("@oh-my-pi/pi-ai", "getEnvApiKey"),
			getOAuthProviders: op("@oh-my-pi/pi-ai", "getOAuthProviders"),
			runExtensionCompact: op("@oh-my-pi/pi-coding-agent/extensibility/extensions/compact-handler", "runExtensionCompact"),
			runExtensionSetModel: op("@oh-my-pi/pi-coding-agent/extensibility/extensions/compact-handler", "runExtensionSetModel"),
			getSessionSlashCommands: op(
				"@oh-my-pi/pi-coding-agent/extensibility/extensions/get-commands-handler",
				"getSessionSlashCommands",
			),
			executeAcpBuiltinSlashCommand: op(
				"@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins",
				"executeAcpBuiltinSlashCommand",
			),
			ACP_BUILTIN_SLASH_COMMANDS: op("@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins", "ACP_BUILTIN_SLASH_COMMANDS"),
			BUILTIN_SLASH_COMMAND_DEFS: op(
				"@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry",
				"BUILTIN_SLASH_COMMAND_DEFS",
			),
			InternalUrlRouter: op("@oh-my-pi/pi-coding-agent/internal-urls", "InternalUrlRouter"),
			loadCapability: op("@oh-my-pi/pi-coding-agent/capability", "loadCapability"),
			skillCapability: op("@oh-my-pi/pi-coding-agent/capability/skill", "skillCapability"),
			MarketplaceManager: op("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace", "MarketplaceManager"),
			getInstalledPluginsRegistryPath: op(
				"@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace",
				"getInstalledPluginsRegistryPath",
			),
			getMarketplacesCacheDir: op("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace", "getMarketplacesCacheDir"),
			getMarketplacesRegistryPath: op(
				"@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace",
				"getMarketplacesRegistryPath",
			),
			getPluginsCacheDir: op("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace", "getPluginsCacheDir"),
			parsePluginId: op("@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace", "parsePluginId"),
			// After a plugin install/upgrade/uninstall NeoPi's skill discovery keeps the old
			// plugin roots (an upgrade deletes them) until this invalidates its caches.
			clearPluginRootsAndCaches: op("@oh-my-pi/pi-coding-agent/discovery/helpers", "clearPluginRootsAndCaches"),
			// The ask tool reads pi-tui's module-level `theme`; the deck must set it at boot.
			getThemeByName: op("@oh-my-pi/pi-tui/theme/theme", "getThemeByName"),
			setThemeInstance: op("@oh-my-pi/pi-tui/theme/theme", "setThemeInstance"),
		},
	},
	/** W4: plan proposals through `xd://propose` + `setPlanProposalHandler`. */
	"plan-mode": {
		tier: "optional-feature",
		consumers: ["W4 bridge/plan-mode-bridge.ts"],
		exports: {
			dispatchResolutionDevice: op("@oh-my-pi/pi-coding-agent/tools/resolve", "dispatchResolutionDevice"),
			resolveApprovedPlan: op("@oh-my-pi/pi-coding-agent/plan-mode/approved-plan", "resolveApprovedPlan"),
			planFileUrlForSlug: op("@oh-my-pi/pi-coding-agent/plan-mode/approved-plan", "planFileUrlForSlug"),
			resolveLocalUrlToPath: op("@oh-my-pi/pi-coding-agent/internal-urls", "resolveLocalUrlToPath"),
			ToolError: op("@oh-my-pi/pi-tui/tools/tool-errors", "ToolError"),
		},
	},
	/** W10: subagent tree view, transcript and abort through the global registry. */
	"subagent-tree": {
		tier: "optional-feature",
		consumers: ["W10"],
		exports: {
			AgentRegistry: op("@oh-my-pi/pi-coding-agent/registry/agent-registry", "AgentRegistry"),
			AgentLifecycleManager: op("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle", "AgentLifecycleManager"),
			readRpcSubagentTranscript: op("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents", "readRpcSubagentTranscript"),
		},
	},
	/** W11: WATCHDOG.yml editing, rediscovery and hot apply (`applyAdvisorConfigs` is a session method). */
	advisors: {
		tier: "optional-feature",
		consumers: ["W11"],
		exports: {
			discoverAdvisorConfigs: op("@oh-my-pi/pi-coding-agent/advisor/config", "discoverAdvisorConfigs"),
			resolveAdvisorConfigEditPath: op("@oh-my-pi/pi-coding-agent/advisor/config", "resolveAdvisorConfigEditPath"),
			loadWatchdogConfigFile: op("@oh-my-pi/pi-coding-agent/advisor/config", "loadWatchdogConfigFile"),
			saveWatchdogConfigFile: op("@oh-my-pi/pi-coding-agent/advisor/config", "saveWatchdogConfigFile"),
			slugifyAdvisorName: op("@oh-my-pi/pi-coding-agent/advisor/config", "slugifyAdvisorName"),
			collectConfigCandidates: op("@oh-my-pi/pi-coding-agent/advisor/watchdog", "collectConfigCandidates"),
			cfgAdvisorEnabled: op("@oh-my-pi/pi-coding-agent/advisor/settings", "cfgAdvisorEnabled"),
			cfgAdvisorSyncBacklog: op("@oh-my-pi/pi-coding-agent/advisor/settings", "cfgAdvisorSyncBacklog"),
			cfgAdvisorMaxNotesPerUpdate: op("@oh-my-pi/pi-coding-agent/advisor/settings", "cfgAdvisorMaxNotesPerUpdate"),
			cfgAdvisorEvictStaleResults: op("@oh-my-pi/pi-coding-agent/advisor/settings", "cfgAdvisorEvictStaleResults"),
		},
	},
	/** W3/#84: per-workspace mixture-of-agents models (`mixture/<name>`) listed in the model picker without a live session. */
	mixtures: {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts"],
		exports: {
			MixtureWorkspace: op("@oh-my-pi/pi-coding-agent/moa/registration", "MixtureWorkspace"),
		},
	},
	/** Mixture discovery and validation, also used when opening a chat on an older backend. */
	"mixture-config": {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts (roster refresh, run-settings check)", "backend/contract.ts"],
		exports: {
			configCandidatePaths: op("@oh-my-pi/pi-coding-agent/advisor/watchdog", "configCandidatePaths"),
			parseMixturesDoc: op("@oh-my-pi/pi-coding-agent/moa/config", "parseMixturesDoc"),
			serializeMixturesConfig: op("@oh-my-pi/pi-coding-agent/moa/toml", "serializeMixturesConfig"),
			MAX_FILE_BYTES: op("@oh-my-pi/pi-coding-agent/moa/validate", "MAX_FILE_BYTES"),
			resolveMixture: op("@oh-my-pi/pi-coding-agent/moa/resolve", "resolveMixture"),
			validateMixture: op("@oh-my-pi/pi-coding-agent/moa/validate", "validateMixture"),
			discoverRegistrableMixtures: op("@oh-my-pi/pi-coding-agent/moa/registration", "discoverRegistrableMixtures"),
			withFileLock: op("@oh-my-pi/pi-utils", "withFileLock"),
		},
	},
	/** Shared MIXTURES.toml editor contract, available on backends that export it. */
	"mixture-authoring": {
		tier: "optional-feature",
		consumers: ["mixtures-service.ts"],
		exports: {
			MixtureAuthoringError: op("@oh-my-pi/pi-coding-agent/moa/authoring", "MixtureAuthoringError"),
			draftMixtureSource: op("@oh-my-pi/pi-coding-agent/moa/authoring", "draftMixtureSource"),
			loadMixtureSource: op("@oh-my-pi/pi-coding-agent/moa/authoring", "loadMixtureSource"),
			parseMixturesDoc: op("@oh-my-pi/pi-coding-agent/moa/config", "parseMixturesDoc"),
			saveMixtureSources: op("@oh-my-pi/pi-coding-agent/moa/authoring", "saveMixtureSources"),
			validateMixtureDraft: op("@oh-my-pi/pi-coding-agent/moa/authoring", "validateMixtureDraft"),
			mixtureSources: op("@oh-my-pi/pi-coding-agent/moa/authoring-files", "mixtureSources"),
			sourceId: op("@oh-my-pi/pi-coding-agent/moa/authoring-files", "sourceId"),
		},
	},
	/** #91: validate models.yml with NeoPi's own schema and provider checks before the deck writes it. */
	"models-config": {
		tier: "optional-feature",
		consumers: ["routes-models-config.ts"],
		exports: {
			ModelsConfigFile: op("@oh-my-pi/pi-coding-agent/config/models-config", "ModelsConfigFile"),
		},
	},
	/**
	 * #31: the model picker shows and edits the retry fallback chain of the
	 * chat's active model. NeoPi's own key resolution decides which chain covers
	 * the model, and its selector parser decides which configured keys name it.
	 */
	"fallback-chains": {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts", "routes-fallback-chain.ts"],
		exports: {
			getRetryFallbackChains: op("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains", "getRetryFallbackChains"),
			resolveRetryFallbackChainKey: op("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains", "resolveRetryFallbackChainKey"),
			parseRetryFallbackSelector: op("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains", "parseRetryFallbackSelector"),
			formatRetryFallbackSelector: op("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains", "formatRetryFallbackSelector"),
			isRetryFallbackModelKey: op("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains", "isRetryFallbackModelKey"),
			isRetryFallbackWildcardKey: op("@oh-my-pi/pi-coding-agent/session/retry-fallback-chains", "isRetryFallbackWildcardKey"),
		},
	},
	/** #86: enumerate, validate and write every registered NeoPi setting from the Settings view. */
	"npi-config": {
		tier: "optional-feature",
		consumers: ["routes-npi-config.ts"],
		exports: {
			orderedSettings: op("@oh-my-pi/pi-coding-agent/config/all-settings", "orderedSettings"),
			allSettings: op("@oh-my-pi/pi-coding-agent/config/registry", "all"),
			SETTING_TABS: op("@oh-my-pi/pi-tui/overlays/settings-defs", "SETTING_TABS"),
			TAB_METADATA: op("@oh-my-pi/pi-tui/overlays/settings-defs", "TAB_METADATA"),
			TAB_GROUPS: op("@oh-my-pi/pi-tui/overlays/settings-defs", "TAB_GROUPS"),
			MAIN_CONFIG_FILENAMES: op("@oh-my-pi/pi-utils", "MAIN_CONFIG_FILENAMES"),
		},
	},
	/**
	 * #59: the Model roles editor. NeoPi's RPC role catalog (built-in and custom
	 * roles with their effective chains and resolved models) and the per-role
	 * model filter; writes go through the npi-config path.
	 */
	"model-roles": {
		tier: "optional-feature",
		consumers: ["routes-npi-config.ts"],
		exports: {
			RpcRoles: op("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-roles", "RpcRoles"),
			getRoleInfo: op("@oh-my-pi/pi-coding-agent/config/model-roles", "getRoleInfo"),
			CLI_THINKING_LEVELS: op("@oh-my-pi/pi-tui/thinking", "CLI_THINKING_LEVELS"),
		},
	},
	"model-selection": {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts"],
		exports: {
			resolveCliModel: op("@oh-my-pi/pi-coding-agent/config/model-resolver", "resolveCliModel"),
		},
	},
	"model-selector": {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts"],
		exports: {
			getRpcModelSelector: op("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-selector", "getRpcModelSelector"),
			queryModelSelector: op("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-selector", "queryModelSelector"),
			createModelBrowserSource: op("@oh-my-pi/pi-coding-agent/modes/model-browser-source", "createModelBrowserSource"),
		},
	},
	/** #90: list, edit and toggle MCP server definitions in the user and project mcp.json files. */
	"mcp-servers": {
		tier: "optional-feature",
		consumers: ["routes-mcp-servers.ts", "bridge/in-process.ts"],
		exports: {
			getMCPConfigPath: op("@oh-my-pi/pi-utils", "getMCPConfigPath"),
			mcpCapability: op("@oh-my-pi/pi-coding-agent/capability/mcp", "mcpCapability"),
			clearFsCache: op("@oh-my-pi/pi-coding-agent/capability/fs", "clearCache"),
			isProviderEnabled: op("@oh-my-pi/pi-coding-agent/discovery", "isProviderEnabled"),
			isUserSourceEnabled: op("@oh-my-pi/pi-coding-agent/discovery", "isUserSourceEnabled"),
			cfgDisabledExtensions: op("@oh-my-pi/pi-coding-agent/extensibility/settings", "cfgDisabledExtensions"),
			cfgMcpEnableProjectConfig: op("@oh-my-pi/pi-coding-agent/mcp/settings", "cfgMcpEnableProjectConfig"),
			readMCPConfigFile: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "readMCPConfigFile"),
			writeMCPConfigFile: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "writeMCPConfigFile"),
			withFileLock: op("@oh-my-pi/pi-utils/file-lock", "withFileLock"),
			getMCPServer: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "getMCPServer"),
			addMCPServer: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "addMCPServer"),
			setServerDisabled: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "setServerDisabled"),
			setServerForceEnabled: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "setServerForceEnabled"),
			readDisabledServers: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "readDisabledServers"),
			readEnabledServers: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "readEnabledServers"),
			validateServerName: op("@oh-my-pi/pi-coding-agent/mcp/config-writer", "validateServerName"),
			validateServerConfig: op("@oh-my-pi/pi-coding-agent/mcp/config", "validateServerConfig"),
			applyMcpToggleRuntime: op(
				"@oh-my-pi/pi-coding-agent/modes/components/extensions/mcp-runtime",
				"applyMcpToggleRuntime",
			),
		},
	},
	/**
	 * #26: call one MCP tool without a chat, for routine `mcp` steps and the
	 * Integrations page. NeoPi's discovery picks the servers a chat in the same
	 * workspace would start; its MCP manager resolves `!command` values and
	 * stored OAuth tokens; its client connects, lists and calls.
	 */
	"mcp-calls": {
		tier: "optional-feature",
		consumers: ["mcp-headless.ts"],
		exports: {
			MCPManager: op("@oh-my-pi/pi-coding-agent/mcp/manager", "MCPManager"),
			connectToServer: op("@oh-my-pi/pi-coding-agent/mcp/client", "connectToServer"),
			listTools: op("@oh-my-pi/pi-coding-agent/mcp/client", "listTools"),
			callTool: op("@oh-my-pi/pi-coding-agent/mcp/client", "callTool"),
			disconnectServer: op("@oh-my-pi/pi-coding-agent/mcp/client", "disconnectServer"),
			loadAllMCPConfigs: op("@oh-my-pi/pi-coding-agent/mcp/config", "loadAllMCPConfigs"),
			validateServerConfig: op("@oh-my-pi/pi-coding-agent/mcp/config", "validateServerConfig"),
			cfgMcpEnableProjectConfig: op("@oh-my-pi/pi-coding-agent/mcp/settings", "cfgMcpEnableProjectConfig"),
			clearFsCache: op("@oh-my-pi/pi-coding-agent/capability/fs", "clearCache"),
		},
	},
	/**
	 * #32: author OMP user skills from the Skills view. NeoPi's Agent Skills
	 * validator checks the name and description the deck writes, NeoPi's
	 * frontmatter parser proves the written SKILL.md reads back as written,
	 * and the capability read cache is dropped so listings see the change.
	 */
	"skill-authoring": {
		tier: "optional-feature",
		consumers: ["skill-authoring.ts", "skills-service.ts", "skills-watcher.ts"],
		exports: {
			validateAgentSkillFrontmatter: op("@oh-my-pi/pi-coding-agent/discovery/agent-plugin-format", "validateAgentSkillFrontmatter"),
			parseFrontmatter: op("@oh-my-pi/pi-utils", "parseFrontmatter"),
			clearFsCache: op("@oh-my-pi/pi-coding-agent/capability/fs", "clearCache"),
		},
	},
	/** neopi#122: runtime-snapshotted source identity; git remains the fallback for older trees. */
	"build-identity": {
		tier: "optional-feature",
		consumers: ["backend/probe.ts", "backend/contract.ts"],
		exports: { BUILD_INFO: op(CODING_AGENT, "BUILD_INFO") },
	},
	/** neopi#120: per-session MCP filtering and typed unknown-server errors. */
	"mcp-allowlist": {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts", "routines/steps/agent.ts"],
		exports: {
			cfgMcpIncludeServers: op(CODING_AGENT, "cfgMcpIncludeServers"),
			MCPUnknownServerError: op(CODING_AGENT, "MCPUnknownServerError"),
			loadAllMCPConfigs: op("@oh-my-pi/pi-coding-agent/mcp/config", "loadAllMCPConfigs"),
		},
	},
	/** neopi#121: independent async-job domains and collision-safe root identities. */
	"multi-root": {
		tier: "optional-feature",
		consumers: ["bridge/in-process.ts"],
		exports: {
			AgentIdConflictError: op(CODING_AGENT, "AgentIdConflictError"),
		},
	},
	/** W7c: routine agent steps spawn the tree's CLI in `--mode json`. */
	"routine-agent-step": {
		tier: "optional-feature",
		consumers: ["W7c routines/steps/agent.ts"],
		exports: {},
		files: ["packages/coding-agent/src/cli.ts"],
	},
} as const satisfies Record<string, FeatureSpec>;

export type Manifest = typeof MANIFEST;
export type FeatureName = keyof Manifest;
export type OptionalFeatureName = {
	[F in FeatureName]: Manifest[F]["tier"] extends "optional-feature" ? F : never;
}[FeatureName];

type ExportValue<R> = R extends ExportRef<infer M, infer E> ? (E extends keyof ModuleTypes[M] ? ModuleTypes[M][E] : never) : never;

/** The loaded values of one feature, typed from the in-tree workspace. */
export type FeatureExports<F extends FeatureName> = {
	-readonly [K in keyof Manifest[F]["exports"]]: ExportValue<Manifest[F]["exports"][K]>;
};

/** One flat row per manifest export, for probes, diagnostics and the contract fixture. */
export interface ManifestRow {
	feature: FeatureName;
	tier: Tier;
	key: string;
	module: ModuleSpecifier;
	export: string;
}

export function manifestRows(): ManifestRow[] {
	const rows: ManifestRow[] = [];
	for (const [feature, spec] of Object.entries(MANIFEST) as [FeatureName, FeatureSpec][]) {
		for (const [key, ref] of Object.entries(spec.exports)) {
			rows.push({ feature, tier: spec.tier, key, module: ref.module, export: ref.export });
		}
	}
	return rows;
}
