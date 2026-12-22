/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The selector sheet (thinking level, queue mode, theme, accounts, plugins, …): a `picker` keyed
 * {@link PICKER_KEY} in a column. It owns the selection: `select` moves it (previewed through `onHighlight`),
 * `activate` or the `confirm` action picks, `close`/`cancel` cancels; other keypaths' events are not its own.
 */
import { type JSXNode, read, type Reactive, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { PickerTerm } from "@oh-my-pi/pi-tui/term/painters/picker";
import type { TspPickerAction, TspPickerColumn, TspPickerItem, TspPickerProps } from "@oh-my-pi/pi-wire";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { displayLocale } from "../../locale";
import { cancelKbd, confirmKbd } from "../../keys/hints";
import { MenuSearchField } from "../../keys/menu-search-field";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { computed } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { onCleanup } from "@oh-my-pi/pi-tui";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { menuMove } from "./menu";
import { menuCoerce } from "./menu";
import { pickerListState } from "@oh-my-pi/pi-tui/components/list-state";
import { resolveListState } from "@oh-my-pi/pi-tui/components/list-state";

/** Key of the picker child; its events arrive at this keypath. */
export const PICKER_KEY = "picker";

/** Keycaps as a picker action carries them: Escape is the wire's `esc` keycap. */
export function pickerKeys(keys: readonly string[]): string[] {
	return keys.map(key => (key === "escape" ? "esc" : key));
}

/** A picker action button. */
export function pickerAction(
	id: string,
	label: string,
	key: string | readonly string[] | undefined,
	extra?: Omit<TspPickerAction, "id" | "label" | "keys">,
): TspPickerAction {
	const keys = key === undefined ? undefined : pickerKeys(typeof key === "string" ? [key] : key);
	return { id, label, ...(keys ? { keys } : {}), ...extra };
}

/** The `Close` action every sheet ends its bar with, on the selector cancel key (`tui.select.cancel`). */
export function closeAction(label = "Close"): TspPickerAction {
	return pickerAction("close", label, cancelKbd(), { end: true });
}

/** What a select sheet shows. */
export interface SelectSheetProps {
	readonly searchable?: boolean;
	readonly navigation?: SheetNavigation;
	onLeave?(state: SheetNavigation): void;
	readonly title: Reactive<string>;
	readonly subtitle?: Reactive<TspPickerProps["subtitle"]>;
	readonly icon?: string;
	readonly noun?: Reactive<string>;
	readonly layout?: TspPickerProps["layout"];
	readonly items: Reactive<readonly TspPickerItem[]>;
	readonly empty?: string;
	/** Items in use; the first is selected at open (default: the first item). */
	readonly initial?: string;
	readonly current?: Reactive<readonly string[]>;
	/** An action on the whole draft, unavailable while editing the filter. */
	readonly extraAction?: { button: TspPickerAction; run(): void };
	/** The selection, when the host reads it too. */
	readonly selected?: Signal<string | null>;
	readonly columns?: readonly TspPickerColumn[];
	/** The primary action's label (default `Select`). */
	readonly confirmLabel?: string;
	/** The action bar (default: confirm and close); acts besides confirm/close/cancel go to `onAction`. */
	readonly actions?: Reactive<readonly TspPickerAction[]>;
	/** The search text (omp's filter); absent: no search field. */
	readonly query?: Reactive<string>;
	/** The search caret (UTF-16 offset). */
	readonly cursor?: Reactive<number>;
	readonly term?: Reactive<PickerTerm>;
	onPick(id: string): void;
	/** Treat the legacy `cancel` action as `close` (default: true). */
	readonly acceptCancelAction?: boolean;
	onCancel(): void;
	onKey?(key: KeyEvent, selected: string | null, filtering: boolean): boolean;
	onHighlight?(id: string): void;
	onAction?(act: string): void;
}

export interface SheetNavigation {
	readonly search: ReturnType<MenuSearchField["navigationSnapshot"]>;
	readonly selected: string | null;
}

/** Explicit search for the small settings pickers. Filtering never commits a setting. */
function sheetSearch(props: SelectSheetProps, selected: ReturnType<typeof signal<string | null>>) {
	const field = new MenuSearchField();
	const keys = new MenuKeyReader();
	field.restoreNavigation(props.navigation?.search);
	const state = signal(field.navigationSnapshot());
	let preview = field.query;
	const items = computed(() => {
		const all = read(props.items);
		if (compileMenuRegex(state().value)?.error) return [];
		const query = field.query.trim();
		if (!query) return all;
		const text = (item: TspPickerItem) => [item.id, item.label, item.detail].join(" ");
		const regex = compileMenuRegex(query)?.regex;
		return regex ? all.filter(item => regex.test(text(item))) : fuzzyFilter([...all], query, text);
	});
	const sync = () => {
		keys.reset();
		state.set(field.navigationSnapshot());
		if (preview !== field.query || !items().some(item => item.id === selected.peek())) {
			preview = field.query;
			selected.set(items().find(item => !item.disabled)?.id ?? null);
		}
	};
	onCleanup(() => props.onLeave?.({ search: field.navigationSnapshot(), selected: selected.peek() }));
	const blocked = () => field.focused || !!compileMenuRegex(field.value)?.error;
	const key = (event: KeyEvent) => {
		if (event.kind === "release") return true;
		if (field.handle(event)) {
			sync();
			return true;
		}
		const action = keys.read(event);
		if (!action || action === "pending") return false;
		if (action.kind === "search") {
			field.focus();
			sync();
			return true;
		}
		if (action.kind !== "move" && action.kind !== "boundary") return false;
		const list = items();
		const index = list.findIndex(item => item.id === selected.peek());
		const disabled = (i: number) => !!list[i]?.disabled;
		const at =
			action.kind === "move"
				? menuMove(list.length, index, action.delta, disabled, true)
				: action.edge === "first"
					? menuCoerce(list.length, 0, 1, disabled)
					: menuCoerce(list.length, list.length - 1, -1, disabled);
		const item = list[at];
		if (item && !item.disabled) {
			selected.set(item.id);
			props.onHighlight?.(item.id);
		}
		return true;
	};
	const status = computed(() => {
		displayLocale();
		const { value } = state();
		return pickerListState(
			resolveListState({
				sourceCount: read(props.items).length,
				visibleCount: items().length,
				filtered: !!value.trim(),
				filterError: compileMenuRegex(value)?.error,
			}),
		);
	});
	const confirm = () => {
		if (!field.focused) return false;
		if (!compileMenuRegex(field.value)?.error) {
			field.acceptPreview();
			sync();
		}
		return true;
	};
	return {
		items,
		state,
		status,
		key,
		blocked,
		confirm,
		back: () => {
			if (!field.back()) return false;
			sync();
			return true;
		},
	};
}

/** A select sheet (see the module docs). */
export function SelectSheet(props: SelectSheetProps): JSXNode {
	const selected = props.selected ?? signal<string | null>(null);
	const search = props.searchable ? sheetSearch(props, selected) : undefined;
	const items = search?.items ?? (() => read(props.items));
	const enabled = (id: string): boolean => items().some(item => item.id === id && !item.disabled);
	const initial = props.navigation ? props.navigation.selected : (props.initial ?? read(props.current)?.[0]);
	if (!props.selected)
		selected.set(
			initial === undefined
				? (items().find(item => !item.disabled)?.id ?? null)
				: initial !== null && enabled(initial)
					? initial
					: null,
		);
	// A refresh may remove the target while a confirmation is queued. Never substitute another row.
	const current = (): string | null => {
		const id = selected();
		return id !== null && items().some(item => item.id === id) ? id : null;
	};
	const actions =
		props.actions ??
		(() => {
			displayLocale();
			const id = current();
			const close = closeAction(t("tui.picker.close"));
			const actions =
				id !== null && enabled(id)
					? [
							pickerAction("confirm", props.confirmLabel ?? t("tui.picker.select"), confirmKbd(), {
								primary: true,
							}),
						]
					: [];
			if (props.extraAction && !search?.state().focused) actions.push(props.extraAction.button);
			return [...actions, close];
		});
	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={props.title}
				subtitle={() => read(props.subtitle)}
				icon={props.icon}
				noun={() => {
					displayLocale();
					return read(props.noun) ?? t("tui.picker.options");
				}}
				size="md"
				layout={props.layout ?? "rows"}
				preview="none"
				onKey={key => props.onKey?.(key, current(), !!search?.state().focused) || !!search?.key(key)}
				query={() =>
					search
						? search.state().focused || search.state().value
							? search.state().value
							: null
						: props.query === undefined
							? null
							: read(props.query)
				}
				cursor={() =>
					search ? search.state().cursor : props.query === undefined ? undefined : (read(props.cursor) ?? 0)
				}
				items={items}
				selected={current}
				current={() => read(props.current)}
				state={() => search?.status().state}
				message={() => search?.status().message}
				empty={() => props.empty ?? search?.status().empty}
				columns={props.columns}
				actions={() => read(actions)}
				confirm={null}
				term={() => read(props.term)}
				onSelect={id => {
					if (search?.blocked()) return;
					const item = items().find(item => item.id === id);
					if (!item) return;
					// The widget navigates through disabled rows; allow focus but not preview or activation.
					selected.set(id);
					if (!item.disabled) props.onHighlight?.(id);
				}}
				onActivate={id => {
					if (search?.blocked() || !enabled(id)) return;
					selected.set(id);
					props.onPick(id);
				}}
				onAction={act => {
					if (act === "close" || (act === "cancel" && props.acceptCancelAction !== false)) {
						if (!search?.back()) props.onCancel();
					} else if (act === "confirm") {
						if (search?.confirm() || search?.blocked()) return;
						const id = current();
						if (id !== null && enabled(id)) props.onPick(id);
					} else if (props.extraAction && act === props.extraAction.button.id) {
						if (!search?.blocked()) props.extraAction.run();
					} else if (!search?.blocked()) props.onAction?.(act);
				}}
			/>
		</col>
	);
}
