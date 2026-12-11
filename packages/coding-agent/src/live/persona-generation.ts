import { completeSimple } from "@oh-my-pi/pi-ai";
import type { AuthorGenerationDeps } from "@oh-my-pi/pi-tui/overlays/author-generation";
import type {
	PersonaConfigDoc,
	PersonaConfigVariant,
	PersonaGenerationDeps,
} from "@oh-my-pi/pi-tui/overlays/persona-config";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { compilePromptAsset, renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import { resolveAuthorTarget } from "../config/author-target";
import type { ModelRegistry } from "../config/model-registry";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import {
	personaFeature,
	type PersonaDefinitionScope,
	type PersonaFeature,
	type PersonaScopeOptions,
} from "../neopi/persona";
import generationSystem from "./prompts/generate-persona.md" with { type: "text" };
import personalityGenerationSystem from "../neopi/prompts/generate-personality.md" with { type: "text" };
import sessionPersonaGenerationSystem from "../neopi/prompts/generate-session-persona.md" with { type: "text" };
import generationUser from "./prompts/generate-persona-user.md" with { type: "text" };

/** Each variant authors with its own static instructions; the request asset is shared. */
const SYSTEM_PROMPTS: Record<PersonaConfigVariant, { id: string; text: string }> = {
	persona: { id: "neopi/generate-session-persona.md", text: sessionPersonaGenerationSystem },
	live: { id: "live/generate-persona.md", text: generationSystem },
	personality: { id: "neopi/generate-personality.md", text: personalityGenerationSystem },
};

interface Reference {
	id: string;
	label: string;
	instructions: () => Promise<string>;
}

function draftLabel(variant: PersonaConfigVariant, entry: PersonaConfigDoc["entries"][number]): string {
	if (variant === "personality")
		return t("overlaysModel.personaConfig.referenceLabel.personality", { name: entry.name });
	if (variant === "persona") return t("overlaysModel.personaConfig.referenceLabel.persona", { name: entry.name });
	return entry.builtin
		? t("overlaysModel.personaConfig.referenceLabel.liveDefault")
		: t("overlaysModel.personaConfig.referenceLabel.livePersona", { name: entry.name });
}

/**
 * A file-backed ordinary persona row carries no content; the store resolves it by saved name.
 * Unsaved source changes would silently send the old file, so they must be saved first.
 */
async function savedFileInstructions(
	personas: PersonaFeature,
	entry: PersonaConfigDoc["entries"][number],
	location: PersonaScopeOptions,
): Promise<string> {
	const name = entry.originalName;
	const saved = name
		? (await personas.data(location.sessionId ?? "", location)).items.find(item => item.name === name)?.definition
				.source
		: undefined;
	if (!name || saved?.kind !== "file" || saved.path !== entry.path)
		throw new Error(t("overlaysModel.personaConfig.generationError.saveFileFirst", { name: entry.name }));
	return personas.fileInstructions(entry.path, location.scope ?? "global", location);
}

/** Keep file-backed instructions lazy: only explicitly selected references are read. */
async function catalogue(
	doc: PersonaConfigDoc,
	variant: PersonaConfigVariant,
	personas: PersonaFeature,
	templates: readonly PromptTemplate[],
	location: PersonaScopeOptions,
): Promise<Reference[]> {
	const drafts = doc.entries.map((entry, index) => ({
		id: `${variant === "persona" ? "persona" : "live"}:${index}`,
		label: draftLabel(variant, entry),
		instructions:
			variant === "persona" && entry.sourceKind === "file"
				? () => savedFileInstructions(personas, entry, location)
				: async () => entry.content,
	}));
	const ordinary =
		variant === "persona"
			? []
			: (await personas.data(location.sessionId ?? "", location)).items.map(item => ({
					id: `persona:${item.name}`,
					label: t("overlaysModel.personaConfig.referenceLabel.persona", { name: item.name }),
					instructions: () => personas.instructions(item.name, location),
				}));
	return [
		...drafts,
		...ordinary,
		...templates.map((template, index) => ({
			id: `prompt:${index}`,
			label: t("overlaysModel.personaConfig.referenceLabel.prompt", {
				name: template.name,
				source: template.source,
			}),
			instructions: async () => template.content,
		})),
	];
}

/**
 * Text authoring for all three persona editor variants, routed through the Agent author role
 * (or a one-off model and effort). Generation never mutates the active session or persists a
 * definition before operator review.
 */
export function createLivePersonaGeneration(options: {
	registry: ModelRegistry;
	settings: Settings;
	author: AuthorGenerationDeps;
	templates: readonly PromptTemplate[];
	sessionId: string;
	personas?: PersonaFeature;
	cwd?: string;
	sessionDir?: string;
	definitionScope?: () => PersonaDefinitionScope;
	variant: PersonaConfigVariant;
	/** The foreground session's provider; offline, the only provider the author may use. */
	sessionProvider?: () => string | undefined;
}): PersonaGenerationDeps {
	const personas = options.personas ?? personaFeature();
	const { variant } = options;
	const location = (): PersonaScopeOptions => ({
		sessionId: options.sessionId,
		cwd: options.cwd,
		sessionDir: options.sessionDir,
		scope: variant === "persona" ? (options.definitionScope?.() ?? "global") : undefined,
	});
	return {
		author: options.author,
		references: async doc =>
			(await catalogue(doc, variant, personas, options.templates, location())).map(({ id, label }) => ({
				id,
				label,
			})),
		async generate({ target, references: selected, description, doc, signal }) {
			if (variant === "persona" ? !selected.length && !description.trim() : !selected.length)
				throw new Error(
					t(
						variant === "persona"
							? "overlaysModel.personaConfig.generationError.inputRequired"
							: "overlaysModel.personaConfig.generationError.referenceRequired",
					),
				);
			const available = await catalogue(doc, variant, personas, options.templates, location());
			const references = await Promise.all(
				selected.map(async id => {
					const reference = available.find(item => item.id === id);
					if (!reference)
						throw new Error(t("overlaysModel.personaConfig.generationError.missingReference", { id }));
					return { label: reference.label, instructions: await reference.instructions() };
				}),
			);
			signal.throwIfAborted();
			const route = await resolveAuthorTarget(
				{
					settings: options.settings,
					modelRegistry: options.registry,
					structured: false,
					sessionProvider: options.sessionProvider?.(),
				},
				target,
				description,
				signal,
			);
			const system = SYSTEM_PROMPTS[variant];
			const message = await completeSimple(
				route.model,
				{
					systemPrompt: [compilePromptAsset(system.id, system.text, { cwd: options.cwd })({})],
					messages: [
						{
							role: "user",
							content: renderPromptAsset(
								"live/generate-persona-user.md",
								generationUser,
								{ description, references },
								{ cwd: options.cwd },
							),
							timestamp: Date.now(),
						},
					],
				},
				{
					apiKey: options.registry.resolver(route.model),
					sessionId: options.sessionId,
					signal,
					maxTokens: 8192,
					reasoning: route.reasoning,
					disableReasoning: route.disableReasoning,
				},
			);
			if (message.stopReason === "error" || message.stopReason === "aborted")
				throw new Error(message.errorMessage ?? t("overlaysModel.personaConfig.generationError.failed"));
			if (message.stopReason === "length")
				throw new Error(t("overlaysModel.personaConfig.generationError.outputLimit"));
			const text = message.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n")
				.trim();
			if (!text) throw new Error(t("overlaysModel.personaConfig.emptyGenerator"));
			return text;
		},
	};
}
