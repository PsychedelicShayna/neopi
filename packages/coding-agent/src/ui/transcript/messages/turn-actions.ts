/**
 * A turn's long-press menu (`actions.hold`): what a phone offers on a prompt
 * or an answer. A desktop ignores it and keeps the hover controls.
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TspMenuEntry } from "@oh-my-pi/pi-wire";

/** The hold-menu entries of a turn: its copy entry, Edit & resend (prompts only), Retry, Rewind and Fork. */
export function turnHoldEntries(role: "user" | "assistant", copy: TspMenuEntry): TspMenuEntry[] {
	return [
		copy,
		...(role === "user"
			? [
					{
						id: "edit-turn",
						label: t("overlays.transcript_actions.edit_resend"),
						icon: "edit",
						detail: t("overlays.transcript_actions.to_composer"),
					},
				]
			: []),
		{ id: "retry-turn", label: t("overlays.transcript_actions.retry_turn"), icon: "refresh" },
		{ id: "rewind-turn", label: t("overlays.transcript_actions.rewind_here"), icon: "rewind" },
		{
			id: "fork-turn",
			label: t("overlays.transcript_actions.fork_here"),
			icon: "branch",
			detail: t("overlays.transcript_actions.new_session"),
		},
	];
}
