import { resolvePromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
/**
 * Session factory for `npi compress`.
 *
 * Deliberately minimal: two custom tools, no extensions, no MCP, no IRC, no LSP,
 * no file or shell access. Everything the agent needs arrives in the conversation,
 * so nothing outside the source text can influence the output.
 */
import { getProjectDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { formatModelString, resolveCliModel } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { createAgentSession, discoverAuthStorage } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import systemPrompt from "./prompts/system.md" with { type: "text" };
import type { CompressProtocol } from "./protocol";

import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { AuthStorage } from "../session/auth-storage";

/** Pre-initialized services shared across files in a batch compress run. */
export interface SharedCompressServices {
	settings: Settings;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	resolvedModel?: Model<Api>;
}

/** Initialize settings, auth, model registry, and CLI model resolution once for a compress batch. */
export async function createSharedCompressServices(options: {
	cwd?: string;
	model?: string;
}): Promise<SharedCompressServices> {
	const cwd = options.cwd ?? getProjectDir();
	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const modelRegistry = new ModelRegistry(authStorage);
	await modelRegistry.refresh();
	const resolved = options.model ? resolveCliModel({ cliModel: options.model, modelRegistry, settings }) : undefined;
	if (resolved && (resolved.error || !resolved.model)) {
		throw new Error(resolved.error ?? `Model "${options.model}" not found`);
	}
	return { settings, authStorage, modelRegistry, resolvedModel: resolved?.model };
}

/** A live compress session plus the resolved model label used in reporting. */
export interface CompressSession {
	session: AgentSession;
	model: string;
}

/** Resolve the requested model and open a session restricted to the two protocol tools. */
export async function createCompressSession(options: {
	cwd?: string;
	model?: string;
	protocol: CompressProtocol;
	/** Distinct per concurrent session; agent ids must be unique within a process. */
	agentId?: string;
	shared?: SharedCompressServices;
}): Promise<CompressSession> {
	const cwd = options.cwd ?? getProjectDir();
	const services =
		options.shared ??
		(await createSharedCompressServices({
			cwd,
			model: options.model,
		}));
	const { settings, authStorage, modelRegistry, resolvedModel } = services;
	const { session } = await createAgentSession({
		cwd,
		settings,
		authStorage,
		modelRegistry,
		cacheWarming: "off",
		...(resolvedModel ? { model: resolvedModel } : {}),
		customTools: [options.protocol.rewriteTool(), options.protocol.approveTool()],
		toolNames: ["rewrite", "approve"],
		restrictToolNames: true,
		allowRestrictedCustomTools: true,
		// Replace the default blocks outright: a compressor needs its own contract, not
		// the coding-agent workflow. Every discovery source below defaults to ON when
		// omitted, and each one would inject instruction-shaped project text into a
		// session whose only legitimate input is the source document.
		systemPrompt: [resolvePromptAsset("compress/system.md", systemPrompt, { cwd: cwd }).text.trim()],
		skills: [],
		rules: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableIrc: false,
		enableLsp: false,
		hasUI: false,
		autoApprove: true,
		agentId: options.agentId ?? "Compress",
		agentDisplayName: "compress",
	});
	const active = resolvedModel ?? session.model;
	return { session, model: active ? formatModelString(active) : "session default" };
}
