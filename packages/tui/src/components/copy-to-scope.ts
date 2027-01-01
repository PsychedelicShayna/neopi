import { t } from "@oh-my-pi/pi-utils/i18n";
import { SETTINGS_FILE_SCOPES, type SettingsFileScope } from "../overlays/settings-defs";
import { getSelectListTheme } from "../theme";
import { uiProvenance, uiProvenanceSuffix } from "../theme/provenance";
import { scopeLabel } from "./scope-section";
import { SelectList, type SelectItem } from "./select-list";

export const COPY_SCOPE_KEY = "c";
const COPY_SCOPE_FEATURE = "copy-to-scope";
export const copyScopeProvenance = () => uiProvenance("features", COPY_SCOPE_FEATURE);
/** Lists and spans take the raw label and provenance separately; string-only displays request a suffix. */
export const copyScopeLabel = (format?: "ansi" | "plain") =>
	t("overlaysModel.advisorConfig.copyToScope") +
	(format ? uiProvenanceSuffix("features", COPY_SCOPE_FEATURE, format === "ansi") : "");
export const copyScopeHint = () => t("overlaysModel.advisorConfig.copyHint");

export function copyScopeTargets(source?: SettingsFileScope): SelectItem[] {
	return SETTINGS_FILE_SCOPES.filter(scope => scope !== source).map(value => ({ value, label: scopeLabel(value) }));
}

/** Compare destination identities, including names reserved by active selections. */
export function scopeCopyName(
	name: string,
	occupied: Iterable<string>,
	identity: (name: string) => string = value => value,
): string {
	const taken = new Set(Array.from(occupied, identity));
	const base = `${name} (copy)`;
	let candidate = base;
	for (let number = 2; taken.has(identity(candidate)); number++) candidate = `${base} ${number}`;
	return candidate;
}

export interface CopyScopeOptions<T> {
	targets: readonly SelectItem[];
	/** Re-read the exact target, allocate a fresh identity and persist an inactive copy. */
	save(target: string): Promise<T>;
	/** Only a successful write may transfer focus to the destination's name field. */
	rename(copy: T, target: string): void;
	cancel(): void;
	error(error: unknown): void;
	requestRender(): void;
}

/** A transient destination picker, not a second configuration scope strip. */
export class CopyScopePicker<T> extends SelectList {
	#saving = false;
	get saving(): boolean {
		return this.#saving;
	}
	constructor(options: CopyScopeOptions<T>) {
		super(options.targets, options.targets.length, getSelectListTheme(), { search: "always" });
		this.onCancel = () => {
			if (!this.#saving) options.cancel();
		};
		this.onSelect = ({ value }) => {
			if (this.#saving) return;
			this.#saving = true;
			void Promise.try(options.save, value)
				.then(copy => options.rename(copy, value))
				.catch(options.error)
				.finally(() => {
					this.#saving = false;
					options.requestRender();
				});
		};
	}
}
