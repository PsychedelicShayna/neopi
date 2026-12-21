import type { SlashCommand } from "@oh-my-pi/pi-tui";
import { COMMAND_TOKEN_CATALOGS, foldCommandToken, getLocale, LOCALES, t } from "@oh-my-pi/pi-utils/i18n";
import { entryProvenance } from "../config/entry-provenance";
import type { Settings } from "../config/settings";
import { type ControlActor, runAsControlCommand } from "../control/actor";
import { clearSubmittedText, restoreDetachedDraft } from "./helpers/draft";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { COLLAB_GUEST_ALLOWED_COMMANDS } from "../collab/guest";
import type { AgentSession } from "../session/agent-session";
import type { AgentViewSession } from "../session/agent-session-handle";
import { dispatchFocusedAgentCommand } from "./focused-agent-command";
import { BUILTIN_COLLABORATION_SLASH_COMMANDS } from "./builtin-collaboration";
import { BUILTIN_COMMIT_SLASH_COMMANDS } from "./builtin-commit";
import { CHRONICLER_SLASH_COMMAND } from "./builtin-chronicler";
import {
	buildArgumentCompletions,
	buildDirectoryArgumentCompletions,
	buildEffortArgumentCompletions,
	buildEffortInlineHint,
	buildLocalFileArgumentCompletions,
	buildSubcommandInlineHint,
} from "./builtin-completions";
import { BUILTIN_CONTROL_SLASH_COMMANDS } from "./builtin-control";
import { LANGUAGE_SLASH_COMMAND } from "./builtin-language";
import { BUILTIN_LIFECYCLE_SLASH_COMMANDS } from "./builtin-lifecycle";
import { BUILTIN_MARKETPLACE_SLASH_COMMANDS, reloadTuiPluginState } from "./builtin-marketplace";
import { BUILTIN_MODE_SLASH_COMMANDS } from "./builtin-modes";
import { BUILTIN_NEOPI_SLASH_COMMANDS } from "./builtin-neopi";
import { SPAWN_COMMAND } from "./builtin-agent-launcher";
import { BUILTIN_SESSION_SLASH_COMMANDS } from "./builtin-session";
import { BUILTIN_SKILLS_SLASH_COMMANDS } from "./builtin-skills";
import { parseSlashCommand } from "./helpers/parse";
import type {
	AcpBuiltinSlashCommandResult,
	BuiltinSlashCommand,
	ParsedSlashCommand,
	SlashCommandResult,
	SlashCommandRuntime,
	SlashCommandSpec,
	TuiSlashCommandRuntime,
} from "./types";

export type { BuiltinSlashCommand, SubcommandDef } from "./types";

/** TUI-specific runtime accepted by `executeBuiltinSlashCommand`. */
export type BuiltinSlashCommandRuntime = TuiSlashCommandRuntime;

export interface TuiBuiltinSlashCommand extends BuiltinSlashCommand {
	displayName?: SlashCommand["displayName"];
	getArgumentCompletions?: (
		prefix: string,
		session?: AgentSession,
	) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	getInlineHint?: (argumentText: string) => string | null;
	getAutocompleteDescription?: () => string | undefined;
}

const BUILTIN_SLASH_COMMAND_REGISTRY: ReadonlyArray<SlashCommandSpec> = [
	...BUILTIN_MODE_SLASH_COMMANDS,
	...BUILTIN_COLLABORATION_SLASH_COMMANDS,
	...BUILTIN_SESSION_SLASH_COMMANDS,
	...BUILTIN_COMMIT_SLASH_COMMANDS,
	...BUILTIN_LIFECYCLE_SLASH_COMMANDS,
	...BUILTIN_MARKETPLACE_SLASH_COMMANDS,
	...BUILTIN_SKILLS_SLASH_COMMANDS,
	...BUILTIN_CONTROL_SLASH_COMMANDS,
	...BUILTIN_NEOPI_SLASH_COMMANDS,
	CHRONICLER_SLASH_COMMAND,
	LANGUAGE_SLASH_COMMAND,
	SPAWN_COMMAND,
];

const BUILTIN_SLASH_COMMAND_LOOKUP = new Map<string, SlashCommandSpec>();
for (const command of BUILTIN_SLASH_COMMAND_REGISTRY) {
	BUILTIN_SLASH_COMMAND_LOOKUP.set(command.name, command);
	for (const alias of [...(command.aliases ?? []), ...(command.hiddenAliases ?? [])]) {
		BUILTIN_SLASH_COMMAND_LOOKUP.set(alias, command);
	}
}

export const BUILTIN_SLASH_COMMAND_RESERVED_NAMES: ReadonlySet<string> = new Set(BUILTIN_SLASH_COMMAND_LOOKUP.keys());

const commandNamesById = new Map<string, Set<string>>();
for (const catalog of Object.values(COMMAND_TOKEN_CATALOGS)) {
	for (const [id, name] of Object.entries(catalog?.commandNames ?? {})) {
		const names = commandNamesById.get(id) ?? new Set();
		names.add(name);
		commandNamesById.set(id, names);
	}
}

const BUILTIN_TUI_TOKENS = new Map(
	LOCALES.map(locale => {
		const catalog = COMMAND_TOKEN_CATALOGS[locale];
		const presentations = new Map<string, Pick<SlashCommand, "displayName" | "tags">>();
		const localized = new Map<string, SlashCommandSpec>();
		const reserved = new Set(BUILTIN_SLASH_COMMAND_RESERVED_NAMES);
		const catalogTags = new Map<string, string>();
		for (const command of BUILTIN_SLASH_COMMAND_REGISTRY) {
			const name = catalog?.commandNames?.[command.name] ?? command.name;
			const authoredTags = catalog?.commandTags?.[command.name];
			const otherNames = commandNamesById.get(command.name);
			if (!authoredTags && !otherNames) continue;
			let displayName: string | undefined;
			if (name !== command.name) {
				const owner = BUILTIN_SLASH_COMMAND_LOOKUP.get(name) ?? localized.get(name);
				if (owner && owner !== command) {
					throw new Error(`Slash command ${command.name} has a conflicting name in ${locale}: ${name}`);
				}
				displayName = name;
				localized.set(name, command);
				reserved.add(name);
			}
			const searchNames = new Set(authoredTags);
			for (const otherName of otherNames ?? []) {
				if (otherName !== name) searchNames.add(otherName);
			}
			for (const tag of searchNames) {
				const folded = foldCommandToken(tag);
				if (folded && !catalogTags.has(folded)) catalogTags.set(folded, name);
			}
			const tags = new Set(command.tags);
			for (const tag of searchNames) tags.add(tag);
			if (tags.size > 0 || displayName) {
				presentations.set(command.name, { displayName, tags: [...tags] });
			}
		}
		return [locale, { presentations, localized, reserved, catalogTags }] as const;
	}),
);

/** Accepted TUI tokens: canonical names, real aliases, and the active locale's names. */
export function getTuiBuiltinReservedNames(): ReadonlySet<string> {
	return BUILTIN_TUI_TOKENS.get(getLocale())!.reserved;
}

/** Local spelling for TUI help and diagnostics; the ID itself remains runnable. */
export function getTuiBuiltinDisplayName(id: string): string {
	return BUILTIN_TUI_TOKENS.get(getLocale())!.presentations.get(id)?.displayName ?? id;
}

/** Resolve an invocable TUI token, without admitting search tags into dispatch. */
export function resolveTuiBuiltinName(name: string): SlashCommandSpec | undefined {
	return lookupBuiltinSlashCommand(name) ?? BUILTIN_TUI_TOKENS.get(getLocale())!.localized.get(name);
}

/** Exact, case-folded catalog tag lookup for diagnostics only. */
export function getTuiBuiltinTagSuggestion(tag: string): string | undefined {
	return BUILTIN_TUI_TOKENS.get(getLocale())!.catalogTags.get(foldCommandToken(tag));
}

function lookupBuiltinAliasProvenance(alias: string) {
	return entryProvenance("commands", alias);
}

/** Builtin command metadata used for slash-command autocomplete and help text. */
export const BUILTIN_SLASH_COMMAND_DEFS: ReadonlyArray<BuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_REGISTRY.map(
	command => ({
		name: command.name,
		aliases: command.aliases,
		hiddenAliases: command.hiddenAliases,
		tags: command.tags,
		allowArgs: command.allowArgs === true,
		// Getter: some descriptions name keys, formatted at read time (theme/preset may change).
		get description() {
			return command.description;
		},
		icon: command.icon,
		provenance: entryProvenance("commands", command.name),
		getAliasProvenance: command.aliases || command.hiddenAliases ? lookupBuiltinAliasProvenance : undefined,
		subcommands: command.subcommands,
		subcommandOptional: command.subcommandOptional,
		get inlineHint() {
			return command.inlineHint;
		},
		getTuiAutocompleteDescription: command.getTuiAutocompleteDescription,
		getTuiArgumentCompletions: command.getTuiArgumentCompletions,
		getTuiInlineHint: command.getTuiInlineHint,
	}),
);

function materializeTuiBuiltinSlashCommand(
	cmd: BuiltinSlashCommand,
	runtime?: TuiSlashCommandRuntime,
): TuiBuiltinSlashCommand {
	const materialized: TuiBuiltinSlashCommand = {
		...cmd,
		get description() {
			return cmd.description;
		},
		get inlineHint() {
			return cmd.inlineHint;
		},
	};
	const inlineHint = cmd.inlineHint ? (text: string) => (text.trim() ? null : (cmd.inlineHint ?? null)) : undefined;
	const customCompletions = cmd.getTuiArgumentCompletions;
	if (customCompletions) {
		materialized.getArgumentCompletions = prefix => customCompletions(prefix, runtime);
		materialized.getInlineHint =
			cmd.getTuiInlineHint ??
			(cmd.subcommands
				? buildSubcommandInlineHint(cmd.subcommands, { optional: cmd.subcommandOptional })
				: inlineHint);
	} else if (cmd.subcommands) {
		const subcommands = cmd.subcommands;
		// `/effort` narrows its declarative list to the viewed session.
		if (runtime && cmd.name === "effort") {
			materialized.getArgumentCompletions = buildEffortArgumentCompletions(runtime);
			materialized.getInlineHint = buildEffortInlineHint(runtime);
		} else {
			const options = { optional: cmd.subcommandOptional, runtime };
			materialized.getArgumentCompletions = buildArgumentCompletions(subcommands, options);
			materialized.getInlineHint = buildSubcommandInlineHint(subcommands, options);
		}
	} else if (cmd.name === "move") {
		materialized.getArgumentCompletions = buildDirectoryArgumentCompletions();
		if (inlineHint) materialized.getInlineHint = inlineHint;
	} else if (cmd.name === "local" && runtime) {
		materialized.getArgumentCompletions = buildLocalFileArgumentCompletions(runtime);
		if (inlineHint) materialized.getInlineHint = inlineHint;
	} else if (inlineHint) {
		materialized.getInlineHint = inlineHint;
	}
	if (runtime && cmd.getTuiAutocompleteDescription) {
		materialized.getAutocompleteDescription = () => cmd.getTuiAutocompleteDescription?.(runtime);
	}
	return materialized;
}

/**
 * Materialized builtin slash commands with completion functions derived from
 * declarative subcommand/hint definitions.
 */
export const BUILTIN_SLASH_COMMANDS: ReadonlyArray<TuiBuiltinSlashCommand> = BUILTIN_SLASH_COMMAND_DEFS.map(cmd =>
	materializeTuiBuiltinSlashCommand(cmd),
);

export function buildTuiBuiltinSlashCommands(runtime?: TuiSlashCommandRuntime): ReadonlyArray<TuiBuiltinSlashCommand> {
	const { presentations } = BUILTIN_TUI_TOKENS.get(getLocale())!;
	return BUILTIN_SLASH_COMMAND_DEFS.map(cmd => {
		const command = materializeTuiBuiltinSlashCommand(cmd, runtime);
		return Object.assign(command, presentations.get(cmd.name));
	});
}

/**
 * Unified registry exposed for cross-mode tooling. Each spec carries at least
 * one of `handle` / `handleTui`. The TUI dispatcher prefers `handleTui`; the
 * ACP dispatcher requires `handle` and skips TUI-only entries.
 */
export const BUILTIN_SLASH_COMMANDS_INTERNAL: ReadonlyArray<SlashCommandSpec> = BUILTIN_SLASH_COMMAND_REGISTRY;
/**
 * Dispatch a slash command in ACP/text mode. Returns:
 * - `false` when no builtin matched (or matched a TUI-only entry); the caller
 *   should forward the input as a prompt.
 * - `{ consumed: true }` when the command handled the input entirely.
 * - `{ prompt }` when the command was handled but a residual prompt should be
 *   sent to the model.
 */
export async function executeAcpBuiltinSlashCommand(
	text: string,
	runtime: SlashCommandRuntime,
): Promise<AcpBuiltinSlashCommandResult> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;
	const command = lookupBuiltinSlashCommand(parsed.name);
	const handle = runtime.focusedInput ? (command?.handleFocused ?? command?.handle) : command?.handle;
	if (!handle) return false;
	const result = await handle(parsed, runtime);
	if (result === undefined) return { consumed: true };
	return result;
}

/**
 * Execute a builtin slash command in the interactive TUI.
 *
 * Returns `false` when no builtin matched. Returns `true` when a command
 * consumed the input entirely. Returns a `string` when the command was handled
 * but remaining text should be sent as a prompt.
 */
export async function executeBuiltinSlashCommand(
	text: string,
	runtime: BuiltinSlashCommandRuntime,
	commandActor?: ControlActor,
	focusedTarget?: AgentViewSession,
): Promise<string | boolean> {
	const parsed = parseSlashCommand(text);
	if (!parsed) return false;

	const command = resolveTuiBuiltinName(parsed.name);
	if (!command) return false;
	if (parsed.args.length > 0 && !command.allowArgs) {
		return false;
	}
	// Collab guests run a read-mostly replica: session-mutating builtins are
	// host-only; the allowlist covers purely local/read-only commands.
	if (runtime.ctx.collabGuest && !COLLAB_GUEST_ALLOWED_COMMANDS[command.name]) {
		runtime.ctx.showStatus(t("commands.registry.hostOnly", { command: command.name }));
		// A detached draft already left the editor: give it back, images included.
		if (runtime.draftDetached) {
			restoreDetachedDraft(runtime.ctx.composer, parsed.text, runtime.input?.images, runtime.input?.imageLinks);
		} else {
			clearSubmittedText(runtime);
		}
		return true;
	}
	if (focusedTarget) {
		const restoreInput = () => {
			if (runtime.draftDetached && runtime.ctx.viewSession === focusedTarget) {
				restoreDetachedDraft(runtime.ctx.composer, text, runtime.input?.images, runtime.input?.imageLinks);
			}
		};
		const execution = await dispatchFocusedAgentCommand(focusedTarget, text, commandActor, runtime.input?.images);
		if (!execution?.result) {
			restoreInput();
			runtime.ctx.showError(t("overlays.input_controller.focused_unavailable"));
			return true;
		}
		const { result, output } = execution;
		if ("consumed" in result && result.failed) {
			restoreInput();
			runtime.ctx.showError(output.join("\n") || t("overlays.input_controller.focused_unavailable"));
			return true;
		}
		clearSubmittedText(runtime);
		for (const line of output) runtime.ctx.showStatus(line);
		return "prompt" in result ? result.prompt : true;
	}
	const { handleTui, handle } = command;
	if (handleTui) {
		const result = commandActor
			? await runAsControlCommand(commandActor, async () => handleTui(parsed, runtime))
			: await handleTui(parsed, runtime);
		if (result && typeof result === "object" && "prompt" in result) return result.prompt;
		return true;
	}
	if (handle) {
		// No TUI-specific override → adapt the ACP/text-mode `handle` to the
		// TUI by routing `runtime.output` through `ctx.showStatus`, clearing
		// the editor after the call, and reusing the active session's plugin
		// reload pipeline. Spec authors get a single body usable from either
		// dispatcher without forcing every TUI test to construct the full
		// `SlashCommandRuntime` shape.
		const ctx = runtime.ctx;
		const adapted: SlashCommandRuntime = {
			session: ctx.session,
			sessionManager: ctx.sessionManager,
			settings: ctx.settings,
			cwd: ctx.sessionManager.getCwd(),
			output: (text: string) => {
				ctx.showStatus(text);
			},
			refreshCommands: () => ctx.refreshSlashCommandState(),
			reloadPlugins: () => reloadTuiPluginState(ctx),
			notifySessionPinChanged: (sessionId: string, pinned: boolean) => ctx.applySessionPin(sessionId, pinned),
		};
		const result = commandActor
			? await runAsControlCommand(commandActor, async () => handle(parsed, adapted))
			: await handle(parsed, adapted);
		clearSubmittedText(runtime);
		if (result && typeof result === "object" && "prompt" in result) return result.prompt;
		return true;
	}
	return false;
}

/** One argument completion offered to a host without a terminal. */
export interface SlashCommandCompletion {
	/** Replaces the argument text the host typed. */
	value: string;
	label: string;
	description?: string;
	hint?: string;
	/** Accepting it leaves a complete command: the host may submit at once. */
	submitsCommand?: boolean;
}

/**
 * Argument completions of a builtin for hosts without a terminal (RPC `get_command_completions`),
 * the ones the TUI offers where they need no terminal state: custom headless or static completion,
 * then declarative subcommands. Empty for an unknown command or one with none.
 */
export async function getBuiltinCommandCompletions(
	commandName: string,
	argumentPrefix: string,
	runtime: { settings: Settings; session?: AgentSession },
): Promise<SlashCommandCompletion[]> {
	const spec = BUILTIN_SLASH_COMMAND_LOOKUP.get(commandName);
	if (!spec) return [];
	const items = spec.getHeadlessCompletions
		? await spec.getHeadlessCompletions(argumentPrefix, runtime)
		: await BUILTIN_SLASH_COMMANDS.find(command => command.name === spec.name)?.getArgumentCompletions?.(
				argumentPrefix,
				runtime.session,
			);
	return (items ?? []).map(item => ({
		value: item.value,
		label: item.label,
		...(item.description !== undefined ? { description: item.description } : {}),
		...(item.hint !== undefined ? { hint: item.hint } : {}),
		...(item.submitsCommand ? { submitsCommand: true } : {}),
	}));
}

/** Look up a unified spec by name or alias. Used by the ACP dispatcher. */
export function lookupBuiltinSlashCommand(name: string): SlashCommandSpec | undefined {
	return BUILTIN_SLASH_COMMAND_LOOKUP.get(name);
}

export type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime };
