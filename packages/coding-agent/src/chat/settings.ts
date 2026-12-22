/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import { CHAT_INCLUDES, CHAT_MODE_SETTING_VALUES } from "./chat-mode";

const EMPTY_STRING_ARRAY: string[] = [];

export const cfgChatMode = register({
	id: "chat.mode",
	type: "enum",
	values: CHAT_MODE_SETTING_VALUES,
	default: "off",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Chat Mode",
		description:
			"Choose how new sessions start. Chat modes omit default coding tools, not all tools. --chat overrides this; otherwise a resumed session keeps its recorded mode.",
		options: [
			{ value: "off", label: "Off", description: "Ordinary coding-agent session" },
			{ value: "chat", label: "Chat", description: "Conversation-first system prompt" },
			{ value: "erp", label: "ERP", description: "Explicit erotic roleplay system prompt" },
			{
				value: "raw",
				label: "Raw",
				description: "No built-in system prompt; explicitly included context, prompts and tools still apply.",
			},
		],
	},
});

export const cfgChatInclude = register({
	id: "chat.include",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Chat Mode Includes",
		description: `Add chat context: ${CHAT_INCLUDES.join(", ")}. Chat and ERP keep project context files by default. --chat-include or saved includes can override this list.`,
	},
});
