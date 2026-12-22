import type { AgentAdvisor, InlineAgentAdvisor } from "../modes/view-model/overlays/agent-definition-fields";
import { listNamedAdvisors } from "../advisor/config";
import {
	type AgentAdvisorSelection,
	resolveAgentAdvisorRolePattern,
	resolveAgentAdvisorSelection,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";

/** Explicit definitions replace catalog discovery for this spawn only; no catalog is written. */
export async function resolveSpawnAdvisorConfig(
	selection: AgentAdvisorSelection | undefined,
	cwd: string,
	agentDir?: string,
	sessionDir?: string,
): Promise<InlineAgentAdvisor[] | undefined> {
	const definition = selection?.definition;
	if (!definition) return undefined;
	if ("inline" in definition) return [structuredClone(definition.inline)];
	const advisors = await listNamedAdvisors(cwd, agentDir, sessionDir);
	const match = advisors.findLast(
		advisor => advisor.name === definition.ref && (!definition.scope || advisor.scope === definition.scope),
	);
	if (!match)
		throw new Error(`Unknown advisor '${definition.ref}'${definition.scope ? ` in ${definition.scope}` : ""}`);
	const config = structuredClone(match.config);
	// Naming an advisor is the opt-in: a catalog entry disabled for ordinary
	// sessions still runs for the agent that references it (an active role's
	// advisor set still decides, as it does for every roster entry).
	return [{ ...config, scope: "all", enabled: true }];
}

export function agentAdvisorDeliveryOverrides(
	configs: readonly InlineAgentAdvisor[] | undefined,
): Record<string, "on-yield" | "next-tool-call"> {
	return Object.fromEntries(
		Object.entries(configs?.[0]?.delivery ?? {}).map(([severity, timing]) => [
			`advisor.delivery.${severity}`,
			timing,
		]),
	);
}

export interface AgentAdvisorSpawnConfig {
	advisorConfigs?: readonly InlineAgentAdvisor[];
	settingsOverrides: Readonly<Record<string, unknown>>;
	/** Expanded selection retained by both warm and cold revival. */
	persistedAdvisor?: string;
}

/** Persisted `advisor` value for a child advised only through its roles' advisor sets. */
export const ROLE_SELECTED_ADVISOR = "role";

/** Build the advisor portion of a child launch, without creating or registering a session. */
export async function buildAgentAdvisorSpawnConfig(options: {
	advisor?: AgentAdvisor;
	settingsOverride?: string;
	settings: Settings;
	cwd: string;
	agentDir?: string;
	sessionDir?: string;
	/** One of the child's model roles assigns a non-empty `advisor.activationSet`. */
	roleActivation?: boolean;
}): Promise<AgentAdvisorSpawnConfig> {
	const selection = resolveAgentAdvisorSelection({
		agentAdvisor: options.advisor,
		settingsOverride: options.settingsOverride,
	});
	if (!selection) {
		// An explicit "off" (`task.agentAdvisor`, or the definition's `advisor: false`) vetoes role-assigned advisors too.
		const override = options.settingsOverride?.trim().toLowerCase();
		const vetoed = override === "off" || override === "false" || (!override && options.advisor === false);
		if (!options.roleActivation || vetoed) return { settingsOverrides: {} };
		// The discovered roster stays authoritative; the child's active role selects from it.
		return { persistedAdvisor: ROLE_SELECTED_ADVISOR, settingsOverrides: { "advisor.enabled": true } };
	}
	const rolePattern = selection.model ? resolveAgentAdvisorRolePattern(selection.model, options.settings) : undefined;
	const advisorConfigs = await resolveSpawnAdvisorConfig(selection, options.cwd, options.agentDir, options.sessionDir);
	return {
		advisorConfigs,
		persistedAdvisor: rolePattern ?? "on",
		settingsOverrides: {
			"advisor.enabled": true,
			...agentAdvisorDeliveryOverrides(advisorConfigs),
			...(rolePattern ? { modelRoles: { ...options.settings.getModelRoles(), advisor: rolePattern } } : {}),
		},
	};
}
