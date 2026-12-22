import type { ModelConfigFieldSchema } from "./model-config-fields";

export interface HubModelConfigEntry {
	provider: string;
	id: string;
	kind: "override" | "custom";
	/** Array index distinguishes duplicate IDs in a hand-written custom-model list. */
	index?: number;
	fields: Record<string, unknown>;
}

export interface ModelOverridesHost {
	list(): HubModelConfigEntry[];
	schema(kind: HubModelConfigEntry["kind"]): ModelConfigFieldSchema;
	save(entry: HubModelConfigEntry, original?: HubModelConfigEntry): Promise<void>;
	remove(entry: HubModelConfigEntry): Promise<void>;
	changed(): void;
	back(): void;
}

export const MODEL_OVERRIDES_DESCRIPTION =
	"Explicit model overrides beat custom definitions, discovery and the catalog. Custom entries replace matching catalog/discovered models. Unknown fields are read-only and preserved.";
