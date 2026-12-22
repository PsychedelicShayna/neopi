import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { t } from "@oh-my-pi/pi-utils/i18n";
import {
	assertValidSelectorPattern,
	isGlobSelectorPattern,
	isRegexSelectorPattern,
	matchesSelectorPattern,
} from "../../../config/selector-pattern";
import { EffortToggle } from "../../../modes/view-model/overlays/effort-toggle";
import type { ModelBrowserItem } from "../../../modes/view-model/overlays/model-browser";
import type {
	HubContextRule,
	HubEffortRule,
	ModelHubCallbacks,
	ModelHubSource,
} from "../../../modes/view-model/overlays/model-hub";
import { fuzzyRank } from "../../../utils/fuzzy";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import { editLine, type LineState } from "../settings/line-edit";

type Rule = HubContextRule | HubEffortRule;
type Draft =
	| { kind: "pattern" | "limit"; selector: string; line: LineState }
	| { kind: "levels"; selector: string; levels: EffortToggle; index: number }
	| { kind: "exact"; index: number; search: MenuSearchField };

function kind(selector: string) {
	return isRegexSelectorPattern(selector) ? "regex" : isGlobSelectorPattern(selector) ? "glob" : "exact";
}

/** Both policy sections share the ordered selector list, never their draft or write callback. */
export class ModelRuleEditor {
	readonly #keys = new MenuKeyReader();
	readonly #search = new MenuSearchField();
	#selected = 0;
	#draft?: Draft;
	#error?: string;
	constructor(
		readonly section: "effort" | "context",
		readonly source: ModelHubSource,
		readonly callbacks: ModelHubCallbacks,
		readonly models: () => readonly ModelBrowserItem[],
	) {}

	get rules(): readonly Rule[] {
		return this.section === "context" ? (this.source.contextRules ?? []) : this.source.effortRules;
	}
	get editing(): boolean {
		return !!this.#draft || this.search.focused;
	}
	get search(): MenuSearchField {
		return this.#draft?.kind === "exact" ? this.#draft.search : this.#search;
	}
	get error(): string | undefined {
		return this.#error ?? compileMenuRegex(this.search.value)?.error;
	}
	get field(): LineState | undefined {
		return this.#draft && "line" in this.#draft ? this.#draft.line : undefined;
	}
	get hint(): string {
		const draft = this.#draft;
		if (!draft) return "/ search · Enter edit · x delete · [/] reorder";
		if (draft.kind === "levels")
			return (
				draft.selector +
				" · " +
				draft.levels.options
					.map(
						(level, i) =>
							(i === draft.index ? ">" : "") + (draft.levels.selected.has(level) ? "[x] " : "[ ] ") + level,
					)
					.join("  ")
			);
		if (draft.kind === "exact") return "Pick a model · / search · Esc back";
		return (draft.kind === "pattern" ? kind(draft.line.text) : draft.selector + " limit") + " · " + draft.line.text;
	}

	terminalHint(symbols: SymbolSet): string {
		const draft = this.#draft;
		if (draft?.kind !== "levels") return this.hint;
		return (
			draft.selector +
			" · " +
			draft.levels.options
				.map((level, index) => {
					const marker = symbols.symbol(draft.levels.selected.has(level) ? "status.enabled" : "status.disabled");
					return (index === draft.index ? ">" : "") + marker + " " + level;
				})
				.join("  ")
		);
	}

	get rows() {
		const draft = this.#draft;
		if (draft?.kind === "levels")
			return draft.levels.options.map(level => ({
				id: "level:" + level,
				label: (draft.levels.selected.has(level) ? "[x] " : "[ ] ") + level,
			}));
		const rows =
			draft?.kind === "exact"
				? this.models().map(item => ({ id: "model:" + item.selector, label: item.selector }))
				: this.#ruleRows();
		const query = this.search.query;
		const pattern = compileMenuRegex(query);
		if (pattern) return rows.filter(row => pattern.regex?.test(row.label));
		return query ? fuzzyRank(rows, query, row => row.label).map(match => match.item) : rows;
	}

	#ruleRows() {
		const rows = this.rules.map((rule, index) => {
			const type = kind(rule.selector);
			const value = "limit" in rule ? rule.limit : rule.allowed.join(", ");
			return {
				id: "rule:" + rule.selector,
				label: (type === "exact" ? "" : index + 1 + ". ") + type + "  " + rule.selector + "  [" + value + "]",
			};
		});
		rows.push(
			{ id: "newExact", label: t("overlaysModel.hub.rule.addExact") },
			{ id: "newPattern", label: t("overlaysModel.hub.rule.addPattern") },
		);
		return rows;
	}

	get index(): number {
		return this.#draft && "index" in this.#draft ? this.#draft.index : this.#selected;
	}
	#setIndex(index: number): void {
		if (this.#draft && "index" in this.#draft) this.#draft.index = index;
		else this.#selected = index;
	}

	#edit(selector: string): void {
		this.#error = undefined;
		if (this.section === "context") {
			const text = String(this.source.contextRules?.find(row => row.selector === selector)?.limit ?? "");
			this.#draft = { kind: "limit", selector, line: { text, cursor: text.length } };
			return;
		}
		const models = this.models().filter(item => matchesSelectorPattern(selector, item.selector));
		const options =
			kind(selector) === "exact"
				? THINKING_EFFORTS.filter(level => models.some(item => getSupportedEfforts(item.model).includes(level)))
				: THINKING_EFFORTS;
		const saved = this.source.effortRules.find(rule => rule.selector === selector);
		this.#draft = { kind: "levels", selector, levels: new EffortToggle(options, saved?.allowed), index: 0 };
	}

	#write(rules: Rule[], index: number): void {
		const saved =
			this.section === "context"
				? this.callbacks.onContextRulesChange?.(rules.filter((rule): rule is HubContextRule => "limit" in rule))
				: this.callbacks.onEffortRulesChange?.(rules.filter((rule): rule is HubEffortRule => "allowed" in rule));
		if (saved === false) {
			this.#error = "Rule not saved";
			return;
		}
		this.#draft = undefined;
		this.#error = undefined;
		const id = rules[index] ? "rule:" + rules[index]!.selector : "newExact";
		this.#selected = Math.max(
			0,
			this.rows.findIndex(row => row.id === id),
		);
	}

	confirm(): void {
		const draft = this.#draft;
		if (!draft || draft.kind === "exact") {
			const row = this.rows[this.index];
			if (row) this.pick(row.id, true);
			return;
		}
		if (draft.kind === "pattern") {
			const selector = draft.line.text.trim();
			try {
				if (isRegexSelectorPattern(selector)) {
					if (selector.length === 3) throw new Error(t("overlaysModel.hub.error.regex"));
					new RegExp(selector.slice(3));
				} else if (!selector.includes("/") || selector.startsWith("/") || selector.endsWith("/"))
					throw new Error(t("overlaysModel.hub.error.selector"));
				assertValidSelectorPattern(selector);
				this.#edit(selector);
			} catch (error) {
				this.#error = error instanceof Error ? error.message : String(error);
			}
			return;
		}
		const selector = draft.selector;
		const rules = [...this.rules];
		let index = rules.findIndex(rule => rule.selector === selector);
		if (index < 0) index = rules.length;
		if (draft.kind === "levels") {
			const allowed = draft.levels.confirm();
			if (!allowed) {
				this.#error = t("overlaysModel.hub.error.chooseEffort");
				return;
			}
			rules[index] = { selector, allowed };
		} else {
			const limit = draft.line.text.trim();
			if (limit) rules[index] = { selector, limit };
			else rules.splice(index, 1);
		}
		this.#write(rules, index);
	}

	pick(id: string, activate: boolean): void {
		if (this.field || compileMenuRegex(this.search.value)?.error) return;
		const index = this.rows.findIndex(row => row.id === id);
		if (index < 0) return;
		this.#setIndex(index);
		if (!activate) return;
		this.search.acceptPreview();
		if (this.#draft?.kind === "levels") {
			const level = this.#draft.levels.options[index];
			if (level) this.#draft.levels.toggle(level);
		} else if (id === "newExact") this.#draft = { kind: "exact", index: 0, search: new MenuSearchField() };
		else if (id === "newPattern") this.#draft = { kind: "pattern", selector: "", line: { text: "", cursor: 0 } };
		else this.#edit(id.slice(id.indexOf(":") + 1));
	}

	back(): boolean {
		this.#keys.reset();
		this.#error = undefined;
		if ((!this.#draft || this.#draft.kind === "exact") && this.search.back()) {
			this.#setIndex(0);
			return true;
		}
		if (!this.#draft) return false;
		this.#draft = undefined;
		return true;
	}

	mutate(delta: -1 | 0 | 1): void {
		if (this.editing) return;
		const id = this.rows[this.index]?.id;
		const rules = [...this.rules];
		const index = rules.findIndex(rule => "rule:" + rule.selector === id);
		if (index < 0) return;
		if (!delta) {
			rules.splice(index, 1);
			this.#write(rules, index);
			return;
		}
		const type = kind(rules[index]!.selector);
		if (type === "exact") return;
		let next = index + delta;
		while (rules[next] && kind(rules[next]!.selector) !== type) next += delta;
		if (!rules[next]) return;
		[rules[index], rules[next]] = [rules[next]!, rules[index]!];
		this.#write(rules, next);
	}

	key(key: KeyEvent, height: number): boolean {
		const draft = this.#draft;
		if (draft && "line" in draft) {
			if (key.id === "escape" || key.id === "ctrl+c") this.back();
			else if (key.id === "enter") this.confirm();
			else {
				draft.line = editLine(draft.line, key) ?? draft.line;
				this.#error = undefined;
			}
			return true;
		}
		if ((!draft || draft.kind === "exact") && this.search.handle(key)) {
			this.#keys.reset();
			this.#setIndex(0);
			return true;
		}
		const action = this.#keys.read(key);
		if (action === "pending") return true;
		if (action?.kind === "cancel") return this.back();
		if (action?.kind === "search" && (!draft || draft.kind === "exact")) this.search.focus();
		else if (action?.kind === "confirm") this.confirm();
		else if (action?.kind === "toggle" && draft?.kind === "levels") {
			const row = this.rows[this.index];
			if (row) this.pick(row.id, true);
		} else if (action?.kind === "boundary")
			this.#setIndex(action.edge === "first" ? 0 : Math.max(0, this.rows.length - 1));
		else if (action?.kind === "move" || action?.kind === "page" || action?.kind === "halfPage") {
			const step =
				action.kind === "move" ? 1 : action.kind === "page" ? height : Math.max(1, Math.floor(height / 2));
			this.#setIndex(Math.max(0, Math.min(this.rows.length - 1, this.index + action.delta * step)));
		} else if (["delete", "backspace", "x"].includes(key.id)) this.mutate(0);
		else if (["[", "shift+up"].includes(key.id)) this.mutate(-1);
		else if (["]", "shift+down"].includes(key.id)) this.mutate(1);
		else return !!draft;
		return true;
	}
}
