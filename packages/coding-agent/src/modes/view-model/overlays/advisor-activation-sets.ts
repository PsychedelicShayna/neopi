import type { AdvisorConfig, AdvisorConfigScope } from "../../../advisor/advisor-config-types";

/** Role settings use user/project .omp config.yml or session settings.yml, never root WATCHDOG. */
export type AdvisorActivationSetScope = "user" | "project-omp" | "session";
export interface AdvisorActivationSetEntry {
	key: string;
	advisor: AdvisorConfig;
	path: string;
	scope: AdvisorConfigScope;
	index: number;
	visible: boolean;
	fileEnabled: boolean;
	unavailableReason?: string;
}
export interface AdvisorActivationSetState {
	ids: readonly string[] | null;
	inherited: boolean;
	source: string;
	effectiveNote?: string;
	globalEnabled: boolean;
	entries: readonly AdvisorActivationSetEntry[];
}
export interface AdvisorActivationSetSelection {
	ids: readonly string[] | null;
	/** Legacy rows get persistent identities only when the operator saves. */
	legacy: readonly AdvisorActivationSetEntry[];
}
export interface AdvisorActivationIdentity {
	path: string;
	index: number;
	id: string;
	before: AdvisorConfig;
}
export interface AdvisorActivationSetSource {
	getRoles: () => readonly { id: string; label: string }[];
	getActiveRole: () => string | undefined;
	getActiveScope: () => AdvisorActivationSetScope;
	load: (role: string, scope: AdvisorActivationSetScope) => Promise<AdvisorActivationSetState>;
	save: (
		role: string,
		scope: AdvisorActivationSetScope,
		selection: AdvisorActivationSetSelection,
	) => Promise<readonly AdvisorActivationIdentity[]>;
	getOverrideNote: (advisor: AdvisorConfig) => string | undefined;
}
