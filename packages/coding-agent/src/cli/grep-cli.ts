/**
 * Grep CLI command handlers.
 *
 * Handles `npi grep` subcommand for testing grep tool on Windows.
 */
import * as path from "node:path";
import { GrepOutputMode, grep } from "@oh-my-pi/pi-natives";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { expandPath } from "../tools/path-utils";

export interface GrepCommandArgs {
	pattern: string;
	path: string;
	glob?: string;
	limit: number;
	context: number;
	mode: GrepOutputMode;
	gitignore: boolean;
}

export async function runGrepCommand(cmd: GrepCommandArgs): Promise<void> {
	if (!cmd.pattern) {
		console.error(chalk.red(t("cli.commands.grep.missingPattern")));
		process.exit(1);
	}

	const searchPath = path.resolve(expandPath(cmd.path));
	console.log(chalk.dim(t("cli.commands.grep.searching", { path: searchPath })));
	console.log(chalk.dim(t("cli.commands.grep.pattern", { pattern: cmd.pattern })));
	console.log(
		chalk.dim(
			t("cli.commands.grep.parameters", {
				mode: cmd.mode,
				limit: cmd.limit,
				context: cmd.context,
				gitignore: String(cmd.gitignore),
			}),
		),
	);

	console.log("");

	try {
		const result = await grep({
			pattern: cmd.pattern,
			path: searchPath,
			glob: cmd.glob,
			mode: cmd.mode,
			maxCount: cmd.limit,
			context: cmd.mode === GrepOutputMode.Content ? cmd.context : undefined,
			hidden: true,
			gitignore: cmd.gitignore,
		});

		console.log(chalk.green(t("cli.commands.grep.totalMatches", { count: result.totalMatches })));
		console.log(chalk.green(t("cli.commands.grep.filesWithMatches", { count: result.filesWithMatches })));
		console.log(chalk.green(t("cli.commands.grep.filesSearched", { count: result.filesSearched })));
		if (result.limitReached) {
			console.log(chalk.yellow(t("cli.commands.grep.limitReached")));
		}
		console.log("");

		for (const match of result.matches) {
			const displayPath = match.path.replace(/\\/g, "/");

			if (cmd.mode === GrepOutputMode.Content) {
				if (match.contextBefore) {
					for (const ctx of match.contextBefore) {
						console.log(chalk.dim(`${displayPath}-${ctx.lineNumber}- ${ctx.line}`));
					}
				}
				console.log(`${chalk.cyan(displayPath)}:${chalk.yellow(String(match.lineNumber))}: ${match.line}`);
				if (match.contextAfter) {
					for (const ctx of match.contextAfter) {
						console.log(chalk.dim(`${displayPath}-${ctx.lineNumber}- ${ctx.line}`));
					}
				}
				console.log("");
			} else if (cmd.mode === GrepOutputMode.Count) {
				console.log(`${chalk.cyan(displayPath)}: ${match.matchCount ?? 0} matches`);
			} else {
				console.log(chalk.cyan(displayPath));
			}
		}
	} catch (err) {
		console.error(
			chalk.red(t("cli.commands.grep.error", { error: err instanceof Error ? err.message : String(err) })),
		);
		process.exit(1);
	}
}
