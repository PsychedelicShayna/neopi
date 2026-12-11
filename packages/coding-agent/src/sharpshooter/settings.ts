/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

export const cfgSharpshooterModel = register({
	id: "sharpshooter.model",
	modelSelectors: "value",
	type: "string",
	default: undefined,
	ui: {
		tab: "memory",
		group: "Sharpshooter",
		label: "Sharpshooter Model",
		description:
			"Choose a model for project decisions. Extraction sends prompt context; consolidation can send project docs. An unset or unknown model falls back to smol if available.",
	},
});

export const cfgSharpshooterMinPromptLength = register({
	id: "sharpshooter.minPromptLength",
	type: "number",
	default: 16,
});

export const cfgSharpshooterIntervalMinutes = register({
	id: "sharpshooter.intervalMinutes",
	type: "number",
	default: 5,
});

export const cfgSharpshooterInjectionTokenLimit = register({
	id: "sharpshooter.injectionTokenLimit",
	type: "number",
	default: 15000,
});
