import { t } from "@oh-my-pi/pi-utils/i18n";
import {
	type AdvisorConfig,
	fileViewScope,
	slugifyAdvisorName,
	type WatchdogConfigDoc,
} from "../../../advisor/advisor-config-types";
import { scopeCopyName, type SettingsFileScope } from "../../../config/settings-defs";
import type {
	AdvisorActivationIdentity,
	AdvisorActivationSetEntry,
	AdvisorActivationSetState,
} from "../../../modes/view-model/overlays/advisor-activation-sets";
import type { AdvisorConfigFile, AdvisorScopeCallbacks } from "../../../modes/view-model/overlays/advisor-scopes";

/** A duplicate owns its tools, persistent identity and transcript name. */
export function cloneAdvisorConfig(advisor: AdvisorConfig, existing: readonly AdvisorConfig[]): AdvisorConfig {
	const copy = structuredClone(advisor);
	copy.id = crypto.randomUUID();
	delete copy.sourceScope;
	delete copy.suppressImplicitDefault;
	copy.name = scopeCopyName(
		copy.name,
		existing.map(entry => entry.name),
		slugifyAdvisorName,
	);
	return copy;
}

/** Loaded documents carry the storage layer's optimistic-write baseline by object identity.
 * Never edit the saved preview or spread a draft into a new object before saving it. */
export class AdvisorWorkspace {
	pendingApply = false;
	constructor(
		readonly files: readonly AdvisorConfigFile[],
		readonly host: Pick<AdvisorScopeCallbacks, "loadFile" | "saveFile" | "apply">,
	) {}

	inScope(scope: SettingsFileScope) {
		return this.files.filter(file => fileViewScope(file.scope) === scope);
	}

	async persist(file: AdvisorConfigFile, doc: WatchdogConfigDoc, enabledOnly = false): Promise<void> {
		if (!this.files.includes(file)) throw new Error(t("overlaysModel.advisorScopes.copyDestinationMissing"));
		try {
			await this.host.saveFile(file.path, doc, enabledOnly ? { advisorField: "enabled" } : undefined);
			this.pendingApply = true;
		} finally {
			file.doc = await this.host.loadFile(file.path);
		}
	}

	async toggle(file: AdvisorConfigFile): Promise<void> {
		const doc = await this.host.loadFile(file.path);
		doc.enabled = doc.enabled === false ? undefined : false;
		await this.persist(file, doc);
	}

	async bulk(scope: SettingsFileScope, action: "enable" | "disable" | "invert"): Promise<number> {
		let count = 0;
		for (const file of this.inScope(scope)) {
			const doc = await this.host.loadFile(file.path);
			let changed = false;
			for (const advisor of doc.advisors) {
				const enabled = action === "enable" || (action === "invert" && advisor.enabled === false);
				if ((advisor.enabled !== false) === enabled) continue;
				advisor.enabled = enabled ? undefined : false;
				delete advisor.parkedCopy;
				changed = true;
				count++;
			}
			if (changed) await this.persist(file, doc, true);
		}
		return count;
	}

	async copy(from: AdvisorConfigFile, advisor: AdvisorConfig, path: string) {
		const file = this.files.find(candidate => candidate.path === path);
		if (!file || fileViewScope(file.scope) === fileViewScope(from.scope))
			throw new Error(t("overlaysModel.advisorScopes.copyDestinationMissing"));
		const doc = await this.host.loadFile(path);
		const copy = cloneAdvisorConfig(advisor, doc.advisors);
		copy.enabled = false;
		copy.parkedCopy = true;
		doc.advisors.push(copy);
		await this.persist(file, doc);
		const draft = await this.host.loadFile(path);
		const index = draft.advisors.findIndex(entry => entry.id === copy.id);
		if (index < 0) throw new Error(t("overlaysModel.advisorScopes.copyDestinationMissing"));
		return { file, draft, index };
	}

	async apply(): Promise<void> {
		await this.host.apply();
		this.pendingApply = false;
	}
}

/** Keep edits to a draft when a nested role-set save gives its original rows persistent IDs. */
export function trackAdvisorIdentities(path: string, doc: WatchdogConfigDoc) {
	const entries = doc.advisors.map(ref => ({ ref, base: structuredClone(ref) }));
	return (assigned: readonly AdvisorActivationIdentity[]) => {
		for (const identity of assigned) {
			const entry = entries[identity.index];
			if (identity.path !== path || !entry || !Bun.deepEquals(entry.base, identity.before)) continue;
			entry.ref.id = entry.base.id = identity.id;
		}
	};
}

/** Null inherits file flags; an empty set explicitly runs none. Legacy IDs are assigned only on Save. */
export class ActivationDraft {
	ids: Set<string> | null;
	readonly legacy = new Set<string>();
	dirty = false;
	discardArmed = false;
	constructor(readonly state: AdvisorActivationSetState) {
		this.ids = state.ids === null ? null : new Set(state.ids);
	}
	selected(entry: AdvisorActivationSetEntry): boolean {
		return entry.advisor.id ? this.ids?.has(entry.advisor.id) === true : this.legacy.has(entry.key);
	}
	change(value: string): void {
		if (value === "create" || value === "clear") {
			this.ids = value === "create" ? new Set() : null;
			this.legacy.clear();
		} else if (value.startsWith("missing:")) {
			if (!this.ids?.delete(value.slice(8))) return;
		} else if (value.startsWith("entry:")) {
			const entry = this.state.entries.find(item => item.key === value.slice(6));
			if (!entry) return;
			const id = entry.advisor.id;
			if (!entry.visible || entry.unavailableReason) {
				if (!id || !this.ids?.delete(id)) return;
			} else {
				this.ids ??= new Set();
				const selected = id ? this.ids : this.legacy;
				const key = id ?? entry.key;
				if (!selected.delete(key)) selected.add(key);
			}
		} else return;
		this.dirty = true;
		this.discardArmed = false;
	}
	selection() {
		return {
			ids: this.ids === null ? null : [...this.ids],
			legacy: this.state.entries.filter(entry => this.legacy.has(entry.key)),
		};
	}
}
