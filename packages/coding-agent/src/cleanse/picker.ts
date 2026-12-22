/**
 * One-shot standalone prompts for `npi cleanse`: resolved on select/submit/
 * cancel so the command keeps writing plain stdout afterwards.
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { CleanseTargetChoice } from "../modes/view-model/apps/cleanse-picker";
import { promptStandaloneText, type StandaloneItem, selectStandaloneItem } from "../ui/apps/standalone-picker";

/** Checker metadata presented by the target picker. */
export interface CleanseCheckerChoice {
	id: string;
	label: string;
	language: string;
	command: string;
}

/** Pick between running every discovered checker, one specific checker, or a free-form request. */
export async function pickCleanseTarget(checkers: readonly CleanseCheckerChoice[]): Promise<CleanseTargetChoice> {
	const items: StandaloneItem[] = [
		{
			value: "all",
			label: t(checkers.length === 1 ? "cli.commands.cleanse.run_all.one" : "cli.commands.cleanse.run_all.many", {
				count: checkers.length,
			}),
		},
		...checkers.map(checker => ({
			value: `checker:${checker.id}`,
			label: checker.label,
			description: `${checker.language} — ${checker.command}`,
		})),
		{
			value: "request",
			label: t("cli.commands.cleanse.describe_fix"),
			description: t("cli.commands.cleanse.discovery"),
		},
	];
	const selection = await selectStandaloneItem(t("cli.commands.cleanse.select"), items, {
		maxVisible: 12,
		noun: t("cli.commands.cleanse.checkers"),
	});
	if (selection === null) return { kind: "cancel" };
	if (selection === "all") return { kind: "all" };
	if (selection === "request") {
		const request = await promptCleanseRequest();
		return request === null ? { kind: "cancel" } : { kind: "request", request };
	}
	return { kind: "checker", id: selection.slice("checker:".length) };
}

/** One-shot text prompt for a free-form cleanse request; `null` when cancelled or left empty. */
export function promptCleanseRequest(): Promise<string | null> {
	return promptStandaloneText(t("cli.commands.cleanse.describe_request"));
}
