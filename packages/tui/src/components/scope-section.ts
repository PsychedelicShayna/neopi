import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TspPickerAction, TspPickerProps } from "@oh-my-pi/pi-wire";
import { matchesKey } from "../keys";
import { text } from "../native/describe";
import type { NativeNode, NativeUiEvent } from "../native/node";
import { pickerAction, pickerEvent } from "../native/picker";
import {
	type ChipRange,
	describeHubChips,
	renderHubChips,
	type StripChip,
	type StripState,
} from "../overlays/hub-frame";
import { SETTINGS_FILE_SCOPES, type SettingsFileScope } from "../overlays/settings-defs";
import { visibleWidth } from "../utils";
import type { MenuNavAction } from "./menu-navigation";

/** The host owns the selected scope and guards every change in requestScope. */
export interface ScopeView {
	readonly scope: SettingsFileScope;
	readonly isLocked: boolean;
	readonly lockReason: string | undefined;
	requestScope(scope: SettingsFileScope): void;
	cycleScope(delta: -1 | 1): void;
}

const SCOPE_KEY = "scope";
const NEXT_ACTION = "scope-next";
const PREVIOUS_ACTION = "scope-previous";
const NEXT_KEY = "ctrl+s";
const PREVIOUS_KEY = "ctrl+shift+s";
const LABELS = {
	global: "tui.scope.user",
	project: "tui.scope.project",
	session: "tui.scope.session",
} as const satisfies Record<SettingsFileScope, string>;

export function scopeLabel(scope: SettingsFileScope): string {
	return t(LABELS[scope]);
}

export function adjacentScope(scope: SettingsFileScope, delta: -1 | 1): SettingsFileScope {
	const index = SETTINGS_FILE_SCOPES.indexOf(scope);
	return SETTINGS_FILE_SCOPES[(index + delta + SETTINGS_FILE_SCOPES.length) % SETTINGS_FILE_SCOPES.length]!;
}

/** Navigation chrome only: no file discovery, persistence, or draft lifecycle. */
export class ScopeSection {
	readonly #strip: StripState<StripChip<SettingsFileScope>> = {
		chips: SETTINGS_FILE_SCOPES.map(action => ({
			action,
			get label() {
				return scopeLabel(action);
			},
			get styled() {
				return scopeLabel(action);
			},
		})),
		index: 0,
	};
	readonly #ranges: ChipRange[] = [];
	#contentEnd = 0;

	constructor(readonly view: ScopeView) {}

	/** Content of the framed ANSI row (its left padding takes two columns). */
	render(width: number, focused: boolean): string {
		const strip = this.#strip;
		strip.index = SETTINGS_FILE_SCOPES.indexOf(this.view.scope);
		this.#contentEnd = width + 2;
		const focus = focused ? "›" : " ";
		const prefix = t("tui.scope.prefix", { focus });
		const line = renderHubChips(width, prefix, strip, this.#ranges);
		const active = this.#ranges[strip.index]!;
		if (active.end <= this.#contentEnd) return line;
		const compactPrefix = visibleWidth(prefix) + active.end - active.start <= width ? prefix : `${focus} `;
		return renderHubChips(width, compactPrefix, strip, this.#ranges, 0, true);
	}

	/** For hosts using native composition instead of a picker sheet. */
	describe(): NativeNode {
		const label = t("tui.scope.label");
		if (this.view.isLocked) return text(`${label}: ${scopeLabel(this.view.scope)}`);
		this.#strip.index = SETTINGS_FILE_SCOPES.indexOf(this.view.scope);
		return describeHubChips(this.#strip, chip => chip.action, label, SCOPE_KEY);
	}

	/** A picker's horizontal tabs keep the scope above the list, not in the title. */
	pickerTabs(): Pick<TspPickerProps, "tabs" | "tab"> {
		const tab = this.view.scope;
		const scopes = this.view.isLocked ? [tab] : SETTINGS_FILE_SCOPES;
		return { tab, tabs: scopes.map(id => ({ id, label: scopeLabel(id) })) };
	}

	pickerActions(): TspPickerAction[] {
		if (this.view.isLocked) return [];
		return [
			pickerAction(NEXT_ACTION, t("tui.scope.next"), NEXT_KEY),
			pickerAction(PREVIOUS_ACTION, t("tui.scope.previous"), PREVIOUS_KEY),
		];
	}

	/** Call after routing to any focused child editor or filter. */
	handleInput(data: string): boolean {
		// A legacy terminal may report both chords as Ctrl+S. Treat those bytes as
		// forward only; a focused row's arrows still provide unambiguous reversal.
		if (matchesKey(data, PREVIOUS_KEY)) this.view.cycleScope(-1);
		else if (matchesKey(data, NEXT_KEY)) this.view.cycleScope(1);
		else return false;
		return true;
	}

	handleNavigation(action: MenuNavAction | undefined, focused: boolean): boolean {
		if (!focused || action?.kind !== "horizontal") return false;
		this.view.cycleScope(action.delta);
		return true;
	}

	handleClick(col: number): void {
		if (col >= this.#contentEnd) return;
		const hit = this.#ranges.find(range => col >= range.start && col < range.end);
		if (hit) this.view.requestScope(this.#strip.chips[hit.index]!.action);
	}

	/** Pass the picker's local key when it is hosted below the overlay root. */
	handleNativeEvent(event: NativeUiEvent, pickerKey = ""): boolean {
		if (event.type === "select" && event.key === `${SCOPE_KEY}/tabs`) {
			this.#requestById(event.item);
			return true;
		}
		const intent = pickerEvent(event, pickerKey);
		if (intent?.kind !== "action") return false;
		if (intent.act === NEXT_ACTION) this.view.cycleScope(1);
		else if (intent.act === PREVIOUS_ACTION) this.view.cycleScope(-1);
		else if (intent.act === "tab") return this.#requestById(intent.value);
		else return false;
		return true;
	}

	#requestById(id: string | undefined): boolean {
		const scope = SETTINGS_FILE_SCOPES.find(scope => scope === id);
		if (scope === undefined) return false;
		this.view.requestScope(scope);
		return true;
	}
}
