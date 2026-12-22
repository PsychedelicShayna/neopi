/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

// Post-processing chains
export const cfgChainingAuto = register({
	id: "chaining.auto",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Chaining",
		label: "Chain Every Prompt",
		description:
			"Run plain prompts through chain models, which can see chat excerpts and add cost. No chains: keep the draft. None active: choose a chain or send unchanged.",
	},
});

export const cfgChainingActive = register({ id: "chaining.active", type: "string", default: "" });
