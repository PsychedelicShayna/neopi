/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The theme selector: every installed theme with a swatch mark seeded by its
 * name; moving the selection previews the theme.
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { SelectSheet, type SheetNavigation } from "./select-sheet";

export interface ThemeSelectorProps {
	readonly current: string;
	readonly navigation?: SheetNavigation;
	onLeave?(state: SheetNavigation): void;
	readonly themes: readonly string[];
	onSelect(theme: string): void;
	onCancel(): void;
	/** The selection moved: preview `theme`. */
	onPreview(theme: string): void;
}

/** A theme as a picker row: its name and a swatch mark (the native sheet checks the current theme). */
export function themeItem(name: string): TspPickerItem {
	return { id: name, label: name, detail: "", mark: { text: name.slice(0, 2), seed: name } };
}

export function ThemeSelector(props: ThemeSelectorProps): JSXNode {
	let previewed = false;
	let applied = false;
	return (
		<SelectSheet
			searchable
			navigation={props.navigation}
			onLeave={state => {
				if (previewed && !applied) props.onPreview(props.current);
				props.onLeave?.(state);
			}}
			title={t("tui.theme.title")}
			icon="ink"
			noun={t("tui.theme.noun")}
			items={props.themes.map(themeItem)}
			initial={props.current}
			current={[props.current]}
			confirmLabel={t("tui.theme.apply")}
			// The terminal list marks the current theme in its detail column.
			term={{
				title: t("tui.theme.title"),
				hint: null,
				labels: { [props.current]: { label: props.current, detail: t("tui.theme.current") } },
			}}
			onPick={id => { applied = true; props.onSelect(id); }}
			onCancel={props.onCancel}
			onHighlight={id => { previewed = true; props.onPreview(id); }}
		/>
	);
}
