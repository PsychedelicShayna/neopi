/** @jsxImportSource @oh-my-pi/pi-tui */
/** The show-images selector: images inline in the terminal, or text placeholders. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { SelectSheet, type SheetNavigation } from "./select-sheet";

export interface ShowImagesSelectorProps {
	readonly navigation?: SheetNavigation;
	onLeave?(state: SheetNavigation): void;
	readonly current: boolean;
	onSelect(show: boolean): void;
	onCancel(): void;
}

export function ShowImagesSelector(props: ShowImagesSelectorProps): JSXNode {
	const current = props.current ? "yes" : "no";
	return (
		<SelectSheet
			searchable navigation={props.navigation} onLeave={props.onLeave}
			title={t("overlays.show_images_selector.show_images_title_2")}
			icon="image"
			items={[
				{ id: "yes", label: t("overlays.show_images_selector.yes"), detail: t("overlays.show_images_selector.show_inline_description") },
				{ id: "no", label: t("overlays.show_images_selector.no"), detail: t("overlays.show_images_selector.text_placeholder_description") },
			]}
			initial={current}
			current={[current]}
			term={{ title: t("overlays.show_images_selector.show_images_title"), hint: null }}
			onPick={id => props.onSelect(id === "yes")}
			onCancel={props.onCancel}
		/>
	);
}
