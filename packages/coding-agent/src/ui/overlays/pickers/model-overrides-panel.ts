import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import type { ModelConfigRow } from "../../../modes/view-model/overlays/model-config-fields";
import { sanitizeDisplayWarning } from "../../../utils/render-utils";
import { editLine, type LineState } from "../settings/line-edit";
import { ModelConfigList, type ModelConfigPanel } from "./model-config-list";
import { ModelConfigFields } from "../../../modes/view-model/overlays/model-config-fields";
import type { HubModelConfigEntry, ModelOverridesHost } from "../../../modes/view-model/overlays/model-overrides";
function shown(value: unknown): string {
	return sanitizeDisplayWarning(String(value));
}

/** A schema-driven config editor embedded in /models, not a second serializer. */
export class ModelOverridesPanel implements ModelConfigPanel {
	readonly list = new ModelConfigList(
		value => this.#activate(value),
		() => this.#back(),
	);
	#labelsLocale = getLocale();
	#entries: HubModelConfigEntry[] = [];
	#draft?: HubModelConfigEntry;
	#original?: HubModelConfigEntry;
	#fields?: ModelConfigFields;
	#identity?: { key: "provider" | "id"; input: LineState };
	#pending = false;
	#deleting?: HubModelConfigEntry;
	#error?: string;

	constructor(readonly host: ModelOverridesHost) {
		this.reload();
	}
	#back(): void {
		if (this.#deleting) {
			this.#deleting = undefined;
			this.#rebuild();
		} else if (this.#fields?.back()) this.#rebuild();
		else if (this.#draft) {
			this.#draft = undefined;
			this.#original = undefined;
			this.#fields = undefined;
			this.reload();
		} else this.host.back();
	}
	get editing(): boolean {
		return !!this.#identity || !!this.#fields?.input || this.list.search.focused;
	}
	get hint(): string {
		if (this.#pending) return t("overlaysModel.overrides.saving");
		if (this.#identity || this.#fields?.input) return t("overlaysModel.overrides.hintInput");
		return this.#draft ? t("overlaysModel.overrides.hintEdit") : t("overlaysModel.overrides.hintList");
	}

	reload(): void {
		if (this.#draft || this.#pending) return;
		try {
			this.#entries = this.host.list();
			this.#error = undefined;
		} catch (error) {
			this.#error = shown(error instanceof Error ? error.message : error);
			this.#entries = [];
		}
		this.#rebuild();
	}

	#rebuild(): void {
		this.#labelsLocale = getLocale();
		const draft = this.#draft;
		let items: ModelConfigRow[];
		if (this.#deleting)
			items = [
				{ value: "keep", label: t("overlaysModel.overrides.keep") },
				{
					value: "delete",
					label: t("overlaysModel.overrides.delete", {
						provider: this.#deleting.provider,
						model: this.#deleting.id,
					}),
					confirmation: t("overlaysModel.overrides.confirmDelete"),
				},
			];
		else if (!draft) {
			items = this.#entries.map((entry, index) => ({
				value: String(index),
				label: `${entry.provider}/${entry.id}`,
				description:
					entry.kind === "custom"
						? t("overlaysModel.overrides.customKind")
						: t("overlaysModel.overrides.overrideKind"),
			}));
			items.push(
				{ value: "new:override", label: t("overlaysModel.overrides.newOverride") },
				{ value: "new:custom", label: t("overlaysModel.overrides.newCustom") },
			);
		} else {
			items = this.#fields?.items() ?? [];
			if (this.#fields?.atRoot) {
				items.unshift(
					{
						value: "meta:provider",
						label: t("overlaysModel.overrides.provider"),
						description: this.#original
							? t("overlaysModel.overrides.readOnly", {
									value: draft.provider || t("overlaysModel.overrides.required"),
								})
							: draft.provider || t("overlaysModel.overrides.required"),
					},
					{
						value: "meta:id",
						label: t("overlaysModel.overrides.modelId"),
						description: draft.id || t("overlaysModel.overrides.required"),
					},
					{
						value: "meta:kind",
						label: t("overlaysModel.overrides.entryType"),
						description: t("overlaysModel.overrides.readOnly", {
							value:
								draft.kind === "custom"
									? t("overlaysModel.overrides.customKind")
									: t("overlaysModel.overrides.overrideKind"),
						}),
					},
				);
				items.push({ value: "save", label: t("overlaysModel.overrides.save") });
			}
		}
		this.list.setItems(items);
	}

	#activate(value: string): void {
		if (this.#pending) return;
		if (this.#deleting) {
			const entry = this.#deleting;
			this.#deleting = undefined;
			if (value === "delete") void this.#persist(entry);
			else this.#rebuild();
			return;
		}
		if (!this.#draft) {
			this.#original = value.startsWith("new:") ? undefined : this.#entries[Number(value)];
			this.#draft = this.#original
				? structuredClone(this.#original)
				: { provider: "", id: "", kind: value === "new:custom" ? "custom" : "override", fields: {} };
			this.#fields = new ModelConfigFields(this.#draft.fields, this.host.schema(this.#draft.kind));
			this.#error = undefined;
			this.#rebuild();
			this.list.select(this.#original ? "field:name" : "meta:provider");
			return;
		}
		if (value === "save") {
			void this.#persist();
			return;
		}
		if (value.startsWith("meta:")) {
			if ((this.#original && value === "meta:provider") || value === "meta:kind") return;
			const key = value === "meta:id" ? "id" : "provider";
			const text = this.#draft[key];
			const input = { text, cursor: text.length };
			this.#identity = { key, input };
		} else {
			this.#fields?.activate(value);
			this.#rebuild();
		}
	}

	async #persist(remove?: HubModelConfigEntry): Promise<void> {
		if (this.#pending) return;
		this.#pending = true;
		this.#error = undefined;
		try {
			if (remove) await this.host.remove(remove);
			else if (this.#draft) await this.host.save(this.#draft, this.#original);
			this.#draft = undefined;
			this.#original = undefined;
			this.#fields = undefined;
		} catch (error) {
			this.#error = shown(error instanceof Error ? error.message : error);
		} finally {
			this.#pending = false;
			const error = this.#error;
			if (!this.#draft) this.reload();
			this.#error = error;
			this.host.changed();
		}
	}

	key(key: KeyEvent, height: number): void {
		if (this.#pending) return;
		const input = this.#identity?.input ?? this.#fields?.input?.input;
		if (input) {
			if (key.id === "escape") {
				this.#identity = undefined;
				if (this.#fields) this.#fields.input = undefined;
				return;
			}
			if (key.id === "enter") {
				try {
					if (this.#identity && this.#draft) {
						this.#draft[this.#identity.key] = input.text.trim();
						this.#identity = undefined;
					} else this.#fields?.acceptInput();
					this.#error = undefined;
					this.#rebuild();
				} catch (error) {
					this.#error = shown(error instanceof Error ? error.message : error);
				}
			} else Object.assign(input, editLine(input, key) ?? input);
			return;
		}
		if (!this.list.search.focused && !this.#deleting) {
			const value = this.list.selected ?? "";
			if (key.id === "s" && this.#draft) {
				void this.#persist();
				return;
			}
			if (key.id === "t" && this.#draft) {
				this.#fields?.changeType(value);
				this.#rebuild();
				return;
			}
			if (key.id === "x") {
				if (this.#draft) this.#fields?.remove(value);
				else if (value) this.#deleting = this.#entries[Number(value)];
				this.#rebuild();
				if (this.#deleting) this.list.select("keep");
				return;
			}
		}
		this.list.key(key, height);
	}
	get busy() {
		return !!this.#draft || !!this.#deleting || this.#pending;
	}
	get pending() {
		return this.#pending;
	}
	get field() {
		return this.#identity?.input ?? this.#fields?.input?.input;
	}
	get heading() {
		if (this.#labelsLocale !== getLocale()) this.#rebuild();
		if (this.#identity)
			return t(
				this.#identity.key === "provider"
					? "overlaysModel.overrides.providerField"
					: "overlaysModel.overrides.idField",
			);
		return this.#fields?.input?.label ?? this.#fields?.heading ?? t("overlaysModel.overrides.description");
	}
	get error() {
		return this.#error ?? this.list.error;
	}
}
