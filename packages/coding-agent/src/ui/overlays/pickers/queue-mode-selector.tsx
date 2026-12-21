/** @jsxImportSource @oh-my-pi/pi-tui */
/** The queue mode selector: whether messages sent while omp works go one per turn or together. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { SelectSheet, type SheetNavigation } from "./select-sheet";

export type QueueMode = "all" | "one-at-a-time";

export interface QueueModeSelectorProps {
	readonly current: QueueMode;
	readonly navigation?: SheetNavigation;
	onLeave?(state: SheetNavigation): void;
	onSelect(mode: QueueMode): void;
	onCancel(): void;
}

export function QueueModeSelector(props: QueueModeSelectorProps): JSXNode {
	return (
		<SelectSheet
			searchable navigation={props.navigation} onLeave={props.onLeave}
			title={t("overlays.queue_mode_selector.queue_mode_2")}
			subtitle={t("overlays.queue_mode_selector.queue_subtitle")}
			icon="list"
			noun="modes"
			items={[
				{
					id: "one-at-a-time",
					label: t("overlays.queue_mode_selector.one_at_a_time"),
					detail: t("overlays.queue_mode_selector.one_detail"),
					badges: [{ text: "recommended" }],
				},
				{ id: "all", label: t("overlays.queue_mode_selector.all_at_once"), detail: t("overlays.queue_mode_selector.all_detail") },
			]}
			initial={props.current}
			current={[props.current]}
			// The terminal list shows the setting's values; the sheet names them for people.
			term={{
				title: t("overlays.queue_mode_selector.queue_mode"),
				hint: null,
				labels: {
					"one-at-a-time": {
						label: "one-at-a-time",
						detail: t("overlays.queue_mode_selector.one_description"),
					},
					all: { label: t("overlays.queue_mode_selector.all_label"), detail: t("overlays.queue_mode_selector.all_description") },
				},
			}}
			onPick={id => props.onSelect(id as QueueMode)}
			onCancel={props.onCancel}
		/>
	);
}
