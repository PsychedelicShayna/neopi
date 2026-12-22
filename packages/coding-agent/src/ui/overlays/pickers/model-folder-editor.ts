import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { HubModelFolder } from "../../../modes/view-model/overlays/model-hub";
import { editLine, type LineState } from "../settings/line-edit";
import { ModelConfigList, type ModelConfigPanel } from "./model-config-list";

const RESERVED_NEW_MODELS_NAME = "New models";
export const FOLDER_ACTIONS = [
	{
		id: "folderNew",
		key: "ctrl+alt+n",
		get label() {
			return t("overlaysModel.hub.folder.new");
		},
	},
	{
		id: "folderMembership",
		key: "ctrl+alt+a",
		get label() {
			return t("overlaysModel.hub.folder.membership");
		},
	},
	{
		id: "folderRemove",
		key: "backspace",
		get label() {
			return t("overlaysModel.hub.folder.removeModel");
		},
	},
	{
		id: "folderRename",
		key: "ctrl+alt+r",
		get label() {
			return t("overlaysModel.hub.folder.rename");
		},
	},
	{
		id: "folderClear",
		key: "ctrl+alt+x",
		get label() {
			return t("overlaysModel.hub.folder.clear");
		},
	},
	{
		id: "folderDelete",
		key: "delete",
		get label() {
			return t("overlaysModel.hub.folder.delete");
		},
	},
	{
		id: "folderRules",
		key: "ctrl+alt+i",
		get label() {
			return t("overlaysModel.hub.folder.rules");
		},
	},
] as const;
export type FolderAction = (typeof FOLDER_ACTIONS)[number]["id"];

type FolderNameStrip = {
	action: Exclude<FolderAction, "folderMembership" | "folderRemove" | "folderRules">;
	name?: string;
};
function folderPrompt(strip: FolderNameStrip): string {
	switch (strip.action) {
		case "folderNew":
			return t("overlaysModel.hub.folder.newName");
		case "folderRename":
			return t("overlaysModel.hub.folder.renamePrompt");
		case "folderClear":
			return t("overlaysModel.hub.folder.clearPrompt", { name: String(strip.name) });
		case "folderDelete":
			return t("overlaysModel.hub.folder.deletePrompt", { name: String(strip.name) });
	}
}

export class ModelFolderEditor implements ModelConfigPanel {
	readonly busy = true;
	readonly pending = false;
	readonly list = new ModelConfigList(
		value => this.#submit(value),
		() => this.close(),
	);
	field: LineState | undefined;
	error: string | undefined;
	constructor(
		readonly action: Exclude<FolderAction, "folderRemove" | "folderRules">,
		readonly name: string | undefined,
		readonly selector: string | undefined,
		readonly folders: () => readonly HubModelFolder[],
		readonly save: (folders: readonly HubModelFolder[], select?: string) => void,
		readonly close: () => void,
	) {
		if (action !== "folderMembership") {
			const text = action === "folderRename" ? (name ?? "") : "";
			this.field = { text, cursor: text.length };
		}
		this.reload();
	}
	get heading() {
		return this.action === "folderMembership"
			? t("overlaysModel.hub.folder.membership")
			: folderPrompt({ action: this.action, name: this.name });
	}
	get hint() {
		return this.heading;
	}
	get editing() {
		return !!this.field || this.list.search.focused;
	}
	reload() {
		if (!this.field && this.selector)
			this.list.setItems(
				this.folders().map(folder => ({
					value: folder.name,
					label: (folder.models.includes(this.selector!) ? "− " : "+ ") + folder.name,
				})),
			);
	}
	key(key: KeyEvent, height: number) {
		if (!this.field) {
			this.list.key(key, height);
			return;
		}
		if (key.id === "escape" || key.id === "ctrl+c") this.close();
		else if (key.id === "enter") this.#submit(this.field.text);
		else {
			this.field = editLine(this.field, key) ?? this.field;
			this.error = undefined;
		}
	}
	#submit(value: string) {
		try {
			const folders = this.folders();
			if (this.action === "folderMembership") {
				const selector = this.selector;
				const folder = folders.find(item => item.name === value);
				if (!folder || !selector) return;
				const models = folder.models.includes(selector)
					? folder.models.filter(id => id !== selector)
					: [...folder.models, selector];
				this.save(folders.map(item => (item === folder ? { ...item, models } : item)));
				return;
			}
			const name = value.trim();
			if (this.action === "folderDelete" || this.action === "folderClear") {
				if (value !== this.name) {
					this.error = t("overlaysModel.hub.folder.confirmExact");
					return;
				}
				this.save(
					this.action === "folderDelete"
						? folders.filter(folder => folder.name !== name)
						: folders.map(folder => (folder.name === name ? { ...folder, models: [] } : folder)),
				);
				return;
			}
			if (!name || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) {
				this.error = t("overlaysModel.hub.folder.nonempty");
				return;
			}
			const previous = this.action === "folderRename" ? this.name : undefined;
			if (
				(name === RESERVED_NEW_MODELS_NAME && name !== previous) ||
				folders.some(folder => folder.name === name && folder.name !== previous)
			) {
				this.error = t("overlaysModel.hub.folder.duplicate");
				return;
			}
			this.save(
				previous === undefined
					? [...folders, { name, models: [] }]
					: folders.map(folder => (folder.name === previous ? { ...folder, name } : folder)),
				previous !== undefined ? name : undefined,
			);
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		}
	}
}
