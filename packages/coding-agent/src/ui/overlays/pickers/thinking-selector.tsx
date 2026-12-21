/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The thinking level selector: the configured levels the model offers, each
 * with a depth meter (off empty to the deepest effort full; `auto` has none).
 */
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { AUTO_THINKING } from "../../../thinking/levels";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { displayLocale } from "../../locale";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { SelectSheet, type SheetNavigation } from "./select-sheet";

export interface ThinkingSelectorProps {
	readonly navigation?: SheetNavigation;
	onLeave?(state: SheetNavigation): void;
	readonly current: ConfiguredThinkingLevel | undefined;
	readonly levels: readonly ConfiguredThinkingLevel[];
	onSelect(level: ConfiguredThinkingLevel): void;
	onCancel(): void;
}

export function ThinkingSelector(props: ThinkingSelectorProps): JSXNode {
	const items = () => {
		displayLocale();
		return props.levels.map((level): TspPickerItem => {
			const item = {
				id: level,
				label: t(`overlaysModel.thinkingSelector.level.${level}.label`),
				detail: t(`overlaysModel.thinkingSelector.level.${level}.description`),
			};
			if (level === AUTO_THINKING) return item;
			const effort = THINKING_EFFORTS.indexOf(level as (typeof THINKING_EFFORTS)[number]);
			return { ...item, facts: { depth: (effort + 1) / THINKING_EFFORTS.length } };
		});
	};
	return (
		<SelectSheet
			searchable navigation={props.navigation} onLeave={props.onLeave}
			title={() => { displayLocale(); return t("overlaysModel.thinkingSelector.title.picker"); }}
			icon="brain"
			noun={() => t("overlaysModel.thinkingSelector.noun")}
			items={items}
			initial={props.current}
			current={props.current ? [props.current] : []}
			columns={[{ id: "depth", format: "bar" }]}
			term={() => { displayLocale(); return { title: t("overlaysModel.thinkingSelector.title.terminal"), hint: null }; }}
			onPick={id => props.onSelect(id as ConfiguredThinkingLevel)}
			onCancel={props.onCancel}
		/>
	);
}
