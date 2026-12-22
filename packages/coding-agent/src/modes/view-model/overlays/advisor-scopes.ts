import type { AdvisorConfig, AdvisorConfigScope, WatchdogConfigDoc } from "../../../advisor/advisor-config-types";
import type { AuthorGenerationDeps, AuthorTarget } from "./author-generation";
import type { AdvisorConfigCallbacks } from "../../../ui/overlays/advisor-config/model";
import type { AdvisorActivationSetSource } from "./advisor-activation-sets";

export interface AdvisorConfigFile {
	path: string;
	scope: AdvisorConfigScope;
	doc: WatchdogConfigDoc;
}

export interface AdvisorScopeCallbacks extends Omit<
	AdvisorConfigCallbacks,
	"save" | "generate" | "copyAdvisor" | "editActivationSet" | "openConfigFile"
> {
	assertTarget(): void;
	refreshRoster?(): Promise<void>;
	author: Pick<AuthorGenerationDeps, "models" | "preview" | "memory" | "formatSelector">;
	generateAdvisor(
		bases: readonly AdvisorConfig[],
		comment: string,
		signal: AbortSignal,
		target: AuthorTarget,
	): Promise<AdvisorConfig>;
	apply(): Promise<void>;
	loadFile: (path: string) => Promise<WatchdogConfigDoc>;
	saveFile: (path: string, doc: WatchdogConfigDoc, options?: { advisorField: "enabled" | "id" }) => Promise<void>;
	/** Edit the exact discovered file, not a scope's default path. */
	openFile?: (path: string) => Promise<void>;
	activationSets?: AdvisorActivationSetSource;
}
