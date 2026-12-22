import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ModelBrowserSource } from "./model-browser";
import type { ChainConfigScope, ChainsConfigDoc } from "./chain-types";

/** Host callbacks: all disk + live-runtime effects flow through these. */
export interface ChainConfigCallbacks {
	/** A new definition must never become active just by taking a selected name. */
	activeName?: () => string;
	historyTarget?: string;
	/** Load a scope's `CHAINS.toml` into an editable doc (empty when absent). */
	loadDoc: (scope: ChainConfigScope) => Promise<ChainsConfigDoc>;
	/** Persist the doc to the scope's file and refresh the live chains. */
	save: (scope: ChainConfigScope, doc: ChainsConfigDoc) => Promise<void>;
	/** Tear down the overlay and restore the editor. */
	close: () => void;
	requestRender: () => void;
	/** Surface a transient status/warning line to the user. */
	notify: (message: string) => void;
	/**
	 * Surface a sticky warning (e.g. malformed entries in the file just made
	 * active by a scope switch). Falls back to `notify` when omitted.
	 */
	warn?: (message: string) => void;
}

export interface ChainConfigDeps {
	getAvailableModels: () => Model[];
	browserSource: ModelBrowserSource;
	externalEditor?: (text: string) => Promise<string | null>;
	scopedModels: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	availableToolNames: string[];
	/** Formatted @prose role model, shown for steps with no model (e.g. "github-copilot/grok-4.7"). */
	defaultModelLabel?: string;
	/** Bundled default shown when a step has no system-prompt override. */
	defaultSystemPrompt: string;
}
