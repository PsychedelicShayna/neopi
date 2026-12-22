import { parseFrontmatterFile } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import {
	AGENT_DEFINITION_FIELDS,
	type AgentDefinitionDraft,
} from "../modes/view-model/overlays/agent-definition-fields";
import { parseAgent } from "./agents";

/**
 * Preserve unrecognized metadata from raw edits; rich edits only replace their own fields.
 * `filePath` names the saved file, so its TOML sidecar (when present) supplies the metadata.
 */
export function parseAgentDefinitionDocument(raw: string, filePath = "draft.md"): AgentDefinitionDraft {
	const { frontmatter } = parseFrontmatterFile(filePath, raw);
	const parsed = parseAgent(filePath, raw, "project");
	const draft: Record<string, unknown> = {
		...frontmatter,
		name: parsed.name,
		description: parsed.description,
		systemPrompt: parsed.systemPrompt,
	};
	for (const field of AGENT_DEFINITION_FIELDS) {
		if (field.key === "systemPrompt" || !Object.hasOwn(frontmatter, field.key)) continue;
		draft[field.key] = parsed[field.key];
	}
	if (Object.hasOwn(frontmatter, "thinking")) {
		draft.thinkingLevel = parsed.thinkingLevel;
		delete draft.thinking;
	}
	return draft as unknown as AgentDefinitionDraft;
}

/** Frontmatter a saved definition carries; runtime-only fields are dropped. */
export function agentDefinitionMetadata(definition: AgentDefinitionDraft): Record<string, unknown> {
	const { systemPrompt: _systemPrompt, ...values } = definition;
	return Object.fromEntries(
		Object.entries(values).filter(
			([key, value]) =>
				value !== undefined &&
				![
					"source",
					"filePath",
					"scope",
					"plugin",
					"overriddenBy",
					"disabled",
					"overrideModel",
					"prewalkOverride",
					"advisorOverride",
				].includes(key),
		),
	);
}

export function serializeAgentDefinitionDocument(definition: AgentDefinitionDraft): string {
	// Block style keeps saved definitions readable and diffable; Bun pads keys that open a block with a space.
	const frontMatter = YAML.stringify(agentDefinitionMetadata(definition), null, 2).replace(/ +$/gm, "").trimEnd();
	return `---\n${frontMatter}\n---\n\n${definition.systemPrompt.trim()}\n`;
}
