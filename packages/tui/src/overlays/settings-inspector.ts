import { t } from "@oh-my-pi/pi-utils/i18n";
import { menuHintLines } from "../components/menu-hints";
import type { SettingItem } from "../components/settings-list";
import { col, span, text } from "../native/describe";
import type { NativeNode } from "../native/node";
import { plainText } from "../native/spans";
import { theme } from "../theme/theme";
import { replaceTabs, visibleWidth, wrapTextWithAnsi } from "../utils";
import { SETTINGS_FILE_SCOPES, type SettingsValueDetail, type SettingsValueDetails } from "./settings-defs";

/** The same fields drive the frame band, native text, and the full read-only details. */
function fields(details: SettingsValueDetails, value: (detail: SettingsValueDetail) => string): string[] {
	return [
		...SETTINGS_FILE_SCOPES.map(scope => t(`settings.inspector.${scope}`, { value: value(details[scope]) })),
		t("settings.inspector.effective", {
			value: value(details.effective),
			winner: details.shadowed ? t("settings.inspector.shadowed", { winner: details.winner }) : details.winner,
		}),
	];
}

export function settingsValuesText(details: SettingsValueDetails, compactWidth?: number): string {
	return fields(details, detail =>
		compactWidth !== undefined && visibleWidth(detail.value) > compactWidth
			? (detail.summary ?? t("settings.inspector.long_value"))
			: detail.value,
	).join(" · ");
}

export function settingsValuesRows(details: SettingsValueDetails | undefined, width: number, full = false): string[] {
	const text = details ? settingsValuesText(details) : "";
	if (full) return menuHintLines(text, width, "");
	// The height belongs to the frame, not the hovered row. This also
	// reserves it when a catalogue row (which has no file values) is selected.
	const height = width >= 72 ? 2 : width >= 64 ? 3 : width >= 36 ? 4 : 8;
	let lines = menuHintLines(text, width, "");
	if (details && lines.length > height) {
		lines = menuHintLines(settingsValuesText(details, Math.max(12, Math.floor(width / 6))), width, "");
		if (lines.length > height) {
			lines = menuHintLines(
				fields(details, detail => (visibleWidth(detail.value) > 8 ? "…" : detail.value)).join(" · "),
				width,
				"",
			);
		}
	}
	lines.length = Math.min(lines.length, height);
	while (lines.length < height) lines.push("");
	return lines;
}

export function settingsHelpRows(item: SettingItem, width: number): string[] {
	const lines: string[] = [];
	if (item.warning) {
		const warning = `${theme.symbol("status.warning")} ${item.warning}`;
		for (const line of wrapTextWithAnsi(replaceTabs(warning), width)) lines.push(theme.fg("warning", line));
	}
	if (item.description) {
		for (const line of wrapTextWithAnsi(replaceTabs(item.description), width)) lines.push(theme.fg("muted", line));
	}
	return lines;
}

export function describeSettingsHelp(item: SettingItem): NativeNode {
	return col(
		[
			...(item.warning ? [text([span(plainText(item.warning), "warning")], { wrap: "word" })] : []),
			...(item.description ? [text([span(plainText(item.description), "muted")], { wrap: "word" })] : []),
		],
		{ role: "omp.settings.help", gap: "xs" },
	);
}
