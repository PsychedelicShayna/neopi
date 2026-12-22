import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import type { ModelConfigRow } from "../../../modes/view-model/overlays/model-config-fields";
import { fuzzyRank } from "../../../utils/fuzzy";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import type { LineState } from "../settings/line-edit";

/** Shared by model configuration panels. Confirmation is bound to the current row and list revision. */
export class ModelConfigList {
	readonly search = new MenuSearchField();
	readonly #keys = new MenuKeyReader();
	#items: readonly ModelConfigRow[] = [];
	#selected?: string;
	#armed?: ModelConfigRow;
	constructor(
		readonly activate: (value: string) => void,
		readonly back: () => void,
	) {}

	get rows(): readonly ModelConfigRow[] {
		const query = this.search.query;
		if (!query) return this.#items;
		const pattern = compileMenuRegex(query);
		const text = (row: ModelConfigRow) => row.label + " " + (row.description ?? "");
		return pattern
			? this.#items.filter(row => pattern.regex?.test(text(row)))
			: fuzzyRank(this.#items, query, text).map(result => result.item);
	}
	get selected(): string | undefined {
		return this.#selected;
	}
	get confirmation(): string | undefined {
		return this.#armed?.confirmation;
	}
	get error(): string | undefined {
		return compileMenuRegex(this.search.value)?.error;
	}

	reset(): void {
		this.#keys.reset();
		this.search.restoreNavigation({ query: "", value: "" });
		this.#selected = undefined;
		this.#armed = undefined;
	}
	setItems(items: readonly ModelConfigRow[]): void {
		this.#items = items;
		this.#armed = undefined;
		const rows = this.rows;
		if (!rows.some(row => row.value === this.#selected)) this.#selected = rows[0]?.value;
	}
	select(value: string, activate = false): void {
		const row = this.rows.find(item => item.value === value);
		if (!row || this.error) return;
		if (value !== this.#selected) this.#armed = undefined;
		this.#selected = value;
		if (!activate || row.disabled) return;
		if (row.confirmation && this.#armed !== row) {
			this.#armed = row;
			return;
		}
		this.#armed = undefined;
		this.search.acceptPreview();
		this.activate(value);
	}
	key(key: KeyEvent, height: number): void {
		if (this.search.handle(key)) {
			this.#keys.reset();
			this.#armed = undefined;
			this.#selected = this.rows[0]?.value;
			return;
		}
		const action = this.#keys.read(key);
		if (!action || action === "pending") return;
		if (action.kind === "confirm") {
			if (this.#selected && key.kind !== "repeat") this.select(this.#selected, true);
			return;
		}
		const armed = this.#armed;
		this.#armed = undefined;
		if (action.kind === "cancel") {
			if (!armed) this.back();
			return;
		}
		if (action.kind === "search") {
			this.search.focus();
			return;
		}
		const rows = this.rows;
		const index = rows.findIndex(row => row.value === this.#selected);
		if (action.kind === "boundary") this.#selected = rows.at(action.edge === "first" ? 0 : -1)?.value;
		if (action.kind === "move" || action.kind === "page" || action.kind === "halfPage") {
			const step =
				action.kind === "move" ? 1 : action.kind === "page" ? height : Math.max(1, Math.floor(height / 2));
			this.#selected = rows[Math.max(0, Math.min(rows.length - 1, index + action.delta * step))]?.value;
		}
	}
}

export interface ModelConfigPanel {
	readonly list: ModelConfigList;
	readonly editing: boolean;
	readonly busy: boolean;
	readonly pending: boolean;
	readonly heading: string;
	readonly hint: string;
	readonly notice?: string;
	readonly error: string | undefined;
	readonly field: LineState | undefined;
	key(key: KeyEvent, height: number): void;
	reload(): void;
}
