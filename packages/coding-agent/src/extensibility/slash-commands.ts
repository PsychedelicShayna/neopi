import { FrontmatterSidecarError, parseFrontmatter, parseFrontmatterFile, prompt } from "@oh-my-pi/pi-utils";
import { slashCommandCapability } from "../capability/slash-command";
import { slashCommandFrontmatterDisplay } from "@oh-my-pi/pi-tui/overlays/extensions/inspector-model";
import type { EffectiveExtensionRoots } from "../capability/types";
import { appendInlineArgsFallback, templateUsesInlineArgPlaceholders } from "../config/prompt-templates";
import type { SlashCommand } from "../discovery";
import { loadCapability } from "../discovery";
import { getEmbeddedCommandTemplates } from "../task/commands";
import { readSlashCommandTags } from "../slash-commands/helpers/parse";
import { parseCommandArgs, substituteArgs } from "../utils/command-args";

export type SlashCommandSource = "extension" | "prompt" | "skill";

export type SlashCommandLocation = "user" | "project" | "path";

export interface SlashCommandInfo {
	name: string;
	description?: string;
	source: SlashCommandSource;
	location?: SlashCommandLocation;
	path?: string;
}

export type { BuiltinSlashCommand, SubcommandDef } from "../slash-commands/types";

/**
 * Represents a custom slash command loaded from a file
 */
export interface FileSlashCommand {
	name: string;
	description: string;
	tags?: readonly string[];
	/** Argument hint from `argument-hint`/`argumentHint` frontmatter, shown as inline ghost text. */
	argumentHint?: string;
	/** Explicit `argument-completions` frontmatter; independent of the display hint. */
	argumentCompletions?: "deck-active-tasks";
	content: string;
	/**
	 * `side: true` frontmatter: the interactive TUI answers the expanded command as a `/btw`
	 * side question (off the transcript, runnable mid-turn). Other modes expand it as a prompt.
	 */
	side?: boolean;
	source: string; // e.g., "via Claude Code (User)"
	/** Source metadata for display */
	_source?: { providerName: string; level: "user" | "project" | "native" };
}

interface ParsedCommandTemplate {
	description: string;
	tags?: readonly string[];
	body: string;
	argumentHint?: string;
	argumentCompletions?: FileSlashCommand["argumentCompletions"];
	side: boolean;
}

function parseCommandTemplate(
	content: string,
	options: { source: string; level?: "off" | "warn" | "fatal"; filePath?: string },
): ParsedCommandTemplate {
	const { filePath, ...parseOptions } = options;
	const { frontmatter, body } = filePath
		? parseFrontmatterFile(filePath, content, parseOptions)
		: parseFrontmatter(content, parseOptions);
	const { description: frontmatterDesc, argumentHint } = slashCommandFrontmatterDisplay(frontmatter);

	// Get description from frontmatter or first non-empty line
	let description = frontmatterDesc ?? "";
	if (!description) {
		const firstLine = body.split("\n").find(line => line.trim());
		if (firstLine) {
			description = firstLine.slice(0, 60);
			if (firstLine.length > 60) description += "...";
		}
	}

	const argumentCompletions =
		frontmatter.argumentCompletions === "deck-active-tasks" ? "deck-active-tasks" : undefined;
	return {
		description,
		tags: readSlashCommandTags(frontmatter),
		body,
		argumentHint,
		argumentCompletions,
		side: frontmatter.side === true,
	};
}

export interface LoadSlashCommandsOptions {
	/** Working directory for project-local commands. Default: getProjectDir() */
	cwd?: string;
	/** Session-local extension roots for post-startup reloads (explicit + mode + configured). */
	extensionRoots?: EffectiveExtensionRoots;
}

/**
 * Load all custom slash commands using the capability API.
 * Loads from all registered providers (builtin, user, project).
 */
export async function loadSlashCommands(options: LoadSlashCommandsOptions = {}): Promise<FileSlashCommand[]> {
	const result = await loadCapability<SlashCommand>(slashCommandCapability.id, {
		cwd: options.cwd,
		extensionRoots: options.extensionRoots,
	});

	const fileCommands: FileSlashCommand[] = [];
	for (const cmd of result.items) {
		const level = cmd.level === "native" ? "fatal" : "warn";
		let parsed: ParsedCommandTemplate;
		try {
			parsed = parseCommandTemplate(cmd.content, {
				source: cmd.path ?? `slash-command:${cmd.name}`,
				level,
				filePath: cmd.path,
			});
		} catch (error) {
			// An unusable TOML sidecar skips its command (already logged); it never falls back to YAML.
			if (error instanceof FrontmatterSidecarError && level !== "fatal") continue;
			throw error;
		}
		const { description, tags, body, argumentHint, argumentCompletions, side } = parsed;

		// Format source label: "via ProviderName Level"
		const capitalizedLevel = cmd.level.charAt(0).toUpperCase() + cmd.level.slice(1);
		const sourceStr = `via ${cmd._source.providerName} ${capitalizedLevel}`;

		fileCommands.push({
			name: cmd.name,
			description,
			tags,
			argumentHint: cmd.argumentHint ?? argumentHint,
			...(argumentCompletions ? { argumentCompletions } : {}),
			content: body,
			source: sourceStr,
			...(side || cmd.side === true ? { side: true } : {}),
			_source: { providerName: cmd._source.providerName, level: cmd.level },
		});
	}

	const seenNames = new Set(fileCommands.map(cmd => cmd.name));
	for (const cmd of getEmbeddedCommandTemplates(options.cwd)) {
		const name = cmd.name.replace(/\.md$/, "");
		if (seenNames.has(name)) continue;

		const { description, tags, body, argumentHint, argumentCompletions, side } = parseCommandTemplate(cmd.content, {
			source: `embedded:${cmd.name}`,
			level: "fatal",
		});
		fileCommands.push({
			name,
			description,
			tags,
			argumentHint,
			...(argumentCompletions ? { argumentCompletions } : {}),
			content: body,
			...(side ? { side } : {}),
			source: "bundled",
		});
		seenNames.add(name);
	}

	return fileCommands;
}

/**
 * Split a `/name args` invocation into the file-command name (the whole first token,
 * so namespaced `/plugin:cmd` stays intact) and its raw argument string.
 */
export function parseFileSlashInvocation(text: string): { name: string; args: string } | undefined {
	if (!text.startsWith("/")) return undefined;
	const spaceIndex = text.indexOf(" ");
	if (spaceIndex === -1) return { name: text.slice(1), args: "" };
	return { name: text.slice(1, spaceIndex), args: text.slice(spaceIndex + 1) };
}

/** Render a file command's template with `argsString`. Throws on a malformed template. */
export function renderFileSlashCommand(command: FileSlashCommand, argsString: string): string {
	const args = parseCommandArgs(argsString);
	const argsText = args.join(" ");
	const usesInlineArgPlaceholders = templateUsesInlineArgPlaceholders(command.content);
	const substituted = substituteArgs(command.content, args);
	const rendered = prompt.render(substituted, { args, ARGUMENTS: argsText, arguments: argsText });
	return appendInlineArgsFallback(rendered, argsText, usesInlineArgPlaceholders);
}

/**
 * Expand a slash command if it matches a file-based command.
 * Returns the expanded content or the original text if not a slash command.
 */
export function expandSlashCommand(text: string, fileCommands: readonly FileSlashCommand[]): string {
	const invocation = parseFileSlashInvocation(text);
	if (!invocation) return text;
	const command = fileCommands.find(cmd => cmd.name === invocation.name);
	return command ? renderFileSlashCommand(command, invocation.args) : text;
}
