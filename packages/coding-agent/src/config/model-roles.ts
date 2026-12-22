/**
 * Built-in model roles and role metadata helpers.
 */

import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	KIND_ROLE_IDS,
	MODEL_ROLE_IDS,
	type ModelBrowserRegistry,
	type ModelRole,
} from "../modes/view-model/overlays/model-browser";
import type { ModelRegistry } from "./model-registry";
import type { Settings } from "./settings";
import { cfgCycleOrder, cfgModelTags, type ModelTagsSettings } from "./model-settings";
import { isForegroundKey } from "@oh-my-pi/pi-tui/theme/schema";
import type { ModelBrowserRoleInfo } from "../modes/view-model/overlays/model-browser";
import { t } from "@oh-my-pi/pi-utils/i18n";

/** Canonical prefix for a configured model role selector. */
export const MODEL_ROLE_ALIAS_PREFIX = "@";

/** Legacy prefix accepted for backwards-compatible role selectors. */
export const LEGACY_MODEL_ROLE_ALIAS_PREFIX = "pi/";

/** Shorthand selector for the default model role. */
export const DEFAULT_MODEL_ROLE_ALIAS = "*";

/** Format a model role as its canonical selector. */
export function formatModelRoleAlias(role: string): string {
	return `${MODEL_ROLE_ALIAS_PREFIX}${role}`;
}

/** Consumer-owned role namespace; registration uses the ordinary role catalog/settings. */
export function modelRoleNamespace(role: string): "deck" | undefined {
	return role.startsWith("deck-") ? "deck" : undefined;
}

export type { ModelRole } from "../modes/view-model/overlays/model-browser";
export { CHAT_MODEL_ROLE_IDS, KIND_ROLE_IDS, MODEL_ROLE_IDS } from "../modes/view-model/overlays/model-browser";

export type ModelRoleInfo = ModelBrowserRoleInfo;

function acceptsChat(model: Model): boolean {
	return modelKind(model) === "chat";
}

function acceptsTinyOrChat(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "tiny" || kind === "chat";
}

function acceptsWeb(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "search" || (kind === "chat" && model.webSearch !== undefined);
}

function acceptsEffort(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "judge" || kind === "chat";
}

function acceptsJudge(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "judge" || kind === "tiny" || kind === "chat";
}

export const MODEL_ROLES: Record<ModelRole, ModelRoleInfo> = {
	default: { tag: "DEFAULT", name: "Default", color: "success", section: "chat", accepts: acceptsChat },
	smol: { tag: "SMOL", name: "Fast", color: "warning", section: "chat", accepts: acceptsChat },
	slow: { tag: "SLOW", name: "Thinking", color: "accent", section: "chat", accepts: acceptsChat },
	vision: { tag: "VISION", name: "Vision", color: "error", section: "chat", accepts: acceptsChat },
	plan: { tag: "PLAN", name: "Architect", color: "muted", section: "chat", accepts: acceptsChat },
	"agent-author": { tag: "AUTHOR", name: "Agent author", color: "muted", section: "chat", accepts: acceptsChat },
	compaction: { tag: "COMPACT", name: "Compaction", color: "muted", section: "chat", accepts: acceptsChat },
	commit: { tag: "COMMIT", name: "Commit", color: "dim", section: "chat", accepts: acceptsChat },
	tiny: { tag: "TINY", name: "Tiny", color: "dim", section: "chat", accepts: acceptsTinyOrChat },
	title: { tag: "TITLE", name: "Session titles", color: "dim", section: "chat", accepts: acceptsTinyOrChat },
	memory: { tag: "MEMORY", name: "Memory", color: "dim", section: "chat", accepts: acceptsTinyOrChat },
	task: { tag: "TASK", name: "Subtask", color: "muted", section: "chat", accepts: acceptsChat },
	advisor: { tag: "ADVISOR", name: "Advisor", color: "accent", section: "chat", accepts: acceptsChat },
	chronicler: { tag: "CHRON", name: "Chronicler", color: "dim", section: "chat", accepts: acceptsChat },
	"chronicler-summary": {
		tag: "CHRONSUM",
		name: "Chronicle summaries",
		color: "dim",
		section: "chat",
		accepts: acceptsChat,
	},
	"chronicler-recall": {
		tag: "CHRONREC",
		name: "Chronicle recall",
		color: "dim",
		section: "chat",
		accepts: acceptsChat,
	},
	effort: { tag: "EFFORT", name: "Effort classifier", color: "accent", section: "chat", accepts: acceptsEffort },
	prose: { tag: "PROSE", name: "Prose", color: "warning", section: "chat", accepts: acceptsChat },
	issues: { tag: "ISSUES", name: "Issue filing", color: "muted", section: "chat", accepts: acceptsChat },
	// NeoDeck classifies inbox items and chooses where they go.
	"deck-inbox": { tag: "INBOX", name: "Deck inbox", color: "muted", section: "chat", accepts: acceptsChat },
	widget: { tag: "WIDGET", name: "Job widgets", color: "dim", section: "chat", accepts: acceptsChat },
	image: {
		tag: "IMAGE",
		name: "Image generation",
		color: "accent",
		section: "kind",
		accepts: model => modelKind(model) === "image",
	},
	web: { tag: "WEB", name: "Web search", color: "success", section: "kind", accepts: acceptsWeb },
	speech: {
		tag: "SPEECH",
		name: "Speech",
		color: "warning",
		section: "kind",
		accepts: model => modelKind(model) === "tts",
	},
	dictation: {
		tag: "DICTATION",
		name: "Dictation",
		color: "warning",
		section: "kind",
		accepts: model => modelKind(model) === "stt",
	},
	judge: { tag: "JUDGE", name: "Judge", color: "muted", section: "kind", accepts: acceptsJudge },
};

const ROLE_DESCRIPTIONS: Record<ModelRole, string> = {
	default: "The main model for conversations and coding.",
	smol: "Fast model for quick tasks and small background jobs.",
	slow: "Reasoning model for thorough analysis.",
	vision: "Reads images when the active model cannot.",
	plan: "Writes and reviews plans in plan mode.",
	"agent-author":
		"Writes generated personas, personalities, agents and advisors. Uses its own saved effort; a single run can choose another model and effort.",
	compaction: "Summarizes session history during soft compaction.",
	commit: "Writes commit messages.",
	tiny: "Small model for lightweight background jobs.",
	title: "Generates session titles and /rename suggestions; fork mode uses the foreground model instead.",
	memory: "Extracts and consolidates persistent memories.",
	task: "Default model for delegated agent tasks.",
	advisor: "Reviews the active agent's work and offers a second opinion.",
	chronicler: "Captures session events for the Chronicler.",
	"chronicler-summary":
		"Summarizes Chronicler index nodes when an index is requested with /chron index or the chronicle index command; nothing indexes automatically.",
	"chronicler-recall": "Ranks Chronicler recall results while you wait.",
	effort: "Chooses reasoning effort for adaptive effort selection.",
	prose: "Default model for prose chains.",
	issues: "Drafts and files issues through /issue.",
	"deck-inbox": "Classifies NeoDeck inbox items and chooses their destination.",
	widget: "Creates live progress widgets for background jobs.",
	image: "Generates and edits images.",
	web: "Searches the web.",
	speech: "Reads text aloud.",
	dictation: "Transcribes speech to text.",
	judge: "Evaluates answers against criteria, ranks live subagents, and checks deployment authorization.",
};

for (const role of MODEL_ROLE_IDS) MODEL_ROLES[role].description = ROLE_DESCRIPTIONS[role];

export type RoleInfo = ModelRoleInfo;

/** Whether a role belongs to the non-chat model-kind section. */
export function isKindRole(role: string): boolean {
	return KIND_ROLE_IDS.some(id => id === role);
}

function isModelRole(role: string): role is ModelRole {
	return MODEL_ROLE_IDS.some(id => id === role);
}

/** Available models eligible for a role, including keyless runner models. */
export function roleCandidatePool(role: string, settings: Settings, registry: ModelBrowserRegistry): Model[] {
	return registry.getAvailable("all").filter(getRoleInfo(role, settings).accepts);
}

/** {@link roleCandidatePool} over one provider's catalog, without reading the others. */
export function providerRoleCandidatePool(
	role: string,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAvailableForProviders">,
	provider: string,
): Model[] {
	return registry.getAvailableForProviders(new Set([provider]), "all").filter(getRoleInfo(role, settings).accepts);
}

/**
 * Return the canonical set of known roles for selector/carousel UI.
 *
 * Built-ins always come first. Configured cycle order, model assignments, and
 * tag metadata can introduce additional custom roles without requiring duplicate
 * entries across settings.
 */
export function getKnownRoleIds(settings: Settings): string[] {
	const roles: string[] = [...MODEL_ROLE_IDS];
	const seen = new Set<string>(roles);
	const addRole = (role: string) => {
		if (seen.has(role)) return;
		seen.add(role);
		roles.push(role);
	};

	for (const role of cfgCycleOrder.get(settings)) addRole(role);
	for (const role in settings.getModelRoles()) addRole(role);
	for (const role in cfgModelTags.get(settings)) addRole(role);

	return roles;
}

/**
 * Get role info for a role name (built-in or custom).
 * Configured metadata overrides built-in defaults when present.
 */
export function getRoleInfo(role: string, settings: Settings): RoleInfo {
	const stored = isModelRole(role) ? MODEL_ROLES[role] : undefined;
	// Translated per read so a language change applies without restarting.
	const builtIn =
		stored && role === "agent-author"
			? { ...stored, name: t("overlaysModel.author.role"), description: t("overlaysModel.author.roleDescription") }
			: stored && role === "judge"
				? { ...stored, name: t("overlaysModel.judge.role"), description: t("overlaysModel.judge.roleDescription") }
				: stored;
	const configuredTags = cfgModelTags.get(settings);
	const configured = Object.hasOwn(configuredTags, role) ? configuredTags[role] : undefined;

	if (configured) {
		return {
			tag: builtIn?.tag,
			name: configured.name || builtIn?.name || role,
			color: configured.color && isForegroundKey(configured.color) ? configured.color : builtIn?.color,
			hidden: configured.hidden,
			accepts: builtIn?.accepts ?? acceptsChat,
			section: builtIn?.section ?? "chat",
		};
	}

	if (builtIn) return builtIn;

	return { name: role, color: "muted", accepts: acceptsChat, section: "chat" };
}

/** Save a description without replacing the role's name, color, or visibility metadata. */
export function setRoleDescription(role: string, description: string, settings: Settings): void {
	const tags = cfgModelTags.get(settings);
	const metadata = Object.hasOwn(tags, role) ? tags[role] : undefined;
	cfgModelTags.setEntry(settings, role, {
		...metadata,
		name: metadata?.name ?? getRoleInfo(role, settings).name,
		description,
	});
}

/** Remove one custom role's definition in the selected layer; inherited definitions remain intact. */
export function deleteCustomRole(role: string, scope: "global" | "project", settings: Settings): void {
	if (isModelRole(role)) throw new Error(`Cannot delete built-in model role: ${role}`);
	if (!getKnownRoleIds(settings).includes(role)) throw new Error(`Unknown model role: ${role}`);
	const layer = scope === "global" ? settings.getGlobalSettings() : settings.getProjectSettings();
	settings.setRoleModelAndEffort(role, undefined, undefined, scope);
	if (scope === "global") {
		cfgModelTags.setEntry(settings, role, undefined);
		if (Array.isArray(layer.cycleOrder) && layer.cycleOrder.includes(role))
			cfgCycleOrder.setMember(settings, role, { member: false });
		settings.setFallbackChainAndEfforts(role, [], {});
	} else {
		const tags = layer.modelTags as ModelTagsSettings | undefined;
		if (tags && Object.hasOwn(tags, role)) {
			const next = { ...tags };
			delete next[role];
			settings.writeProjectValue(cfgModelTags, next);
		}
		if (Array.isArray(layer.cycleOrder) && layer.cycleOrder.includes(role))
			settings.writeProjectValue(
				cfgCycleOrder,
				layer.cycleOrder.filter(item => item !== role),
			);
	}
}
