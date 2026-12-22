import type { AutocompleteItem } from "../autocomplete/autocomplete";
import type { Settings } from "../config/settings";
import type { SlashCommandIconName } from "../modes/view-model/theme/symbols";
import type { InteractiveModeContext, SubmittedUserInput } from "../modes/types";
import type { ShowStatusOptions } from "../modes/view-model/chrome/status-notice";
import type { ConversationPosition } from "../modes/utils/conversation-position";
import type { MCPManager } from "../mcp/manager";
import type { MCPServerConfig } from "../mcp/types";
import type { AgentSession } from "../session/agent-session";
import type { AgentViewSession } from "../session/agent-session-handle";
import type { SessionManager } from "../session/session-manager";
import type { EntryProvenance } from "@oh-my-pi/pi-tui/theme/provenance";

/** Complete the current argument; earlier arguments belong to `previous`, not to the inserted value. */
export type ArgumentValueProvider = (
	prefix: string,
	runtime: TuiSlashCommandRuntime | undefined,
	previous: readonly string[],
) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;

/** Declarative subcommand definition for commands like /mcp. */
export interface SubcommandDef {
	name: string;
	description: string;
	provenance?: EntryProvenance;
	/** Usage hint shown as dim ghost text, e.g. "<name> [--scope project|user]". */
	usage?: string;
	/** Positional completion sources in usage order; use `null` for an open-text slot. */
	arguments?: readonly (ArgumentValueProvider | null)[];
	/** For non-positional grammar (e.g. repeatable flags), complete the entire tail after this verb. */
	getArgumentCompletions?: (
		tail: string,
		runtime?: TuiSlashCommandRuntime,
		session?: AgentSession,
	) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	/** The exact name, without any further arguments, is a reviewed mid-draft action. */
	inline?: true;
}

/** Declarative builtin slash command metadata used by autocomplete and help UI. */
export interface BuiltinSlashCommand {
	name: string;
	aliases?: string[];
	/** Accepted aliases revealed by a literal prefix once no visible command name or alias shares it. */
	hiddenAliases?: string[];
	/** Optional search spellings, never accepted as aliases. */
	tags?: readonly string[];
	description: string;
	/** Autocomplete type-indicator icon. Defaults to "action" (generic terminal glyph). */
	icon?: SlashCommandIconName;
	provenance?: EntryProvenance;
	getAliasProvenance?: (alias: string) => EntryProvenance | undefined;
	/** Whether the command consumes text after the command name; the dispatcher refuses arguments otherwise. */
	allowArgs?: boolean;
	/** The argument is one model selector (`/model opus:high:fast`), completed by the model mention palette. */
	modelArgument?: boolean;
	/** Subcommands for dropdown completion (e.g. /mcp add, /mcp list). */
	subcommands?: SubcommandDef[];
	/**
	 * The bare command is a complete invocation (`/fork`): subcommand completion waits for a typed
	 * prefix, so Enter on `/name ` submits the bare command instead of accepting the first subcommand.
	 */
	subcommandOptional?: boolean;
	/** Static inline hint when command takes a simple argument (no subcommands). */
	inlineHint?: string;
	/** TUI-only dynamic status text for command-name autocomplete. Static `description` remains canonical for ACP/help. */
	getTuiAutocompleteDescription?: (runtime: TuiSlashCommandRuntime) => string | undefined;
	/**
	 * TUI argument completion replacing the declarative `subcommands` completer,
	 * for commands whose later arguments are names (personas, loadouts, kernels).
	 * `runtime` is absent for the static command list.
	 */
	getTuiArgumentCompletions?: (
		argumentPrefix: string,
		runtime: TuiSlashCommandRuntime | undefined,
	) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
	/** TUI inline hint replacing the declarative `subcommands` hint. */
	getTuiInlineHint?: (argumentText: string) => string | null;
	/**
	 * Argument completion for hosts without a terminal (RPC `get_command_completions`).
	 * It takes precedence over the TUI completer; without it, headless hosts get
	 * the static completer and, failing that, the declarative `subcommands`.
	 */
	getHeadlessCompletions?: (
		argumentPrefix: string,
		runtime: { settings: Settings; session?: AgentSession },
	) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
}

/** Parsed slash-command text after stripping the leading "/". */
export interface ParsedSlashCommand {
	name: string;
	args: string;
	text: string;
}

/**
 * Result returned by a slash-command handler: `undefined` (or a plain `return`) and
 * `{ consumed: true }` mean handled; `{ prompt }` passes `prompt` on as the new user input.
 */
export type SlashCommandResult =
	| undefined
	| { consumed: true; agentInvoked?: boolean; failed?: boolean }
	| { prompt: string };

/** Runtime for text/ACP-mode handlers; implementations MUST NOT depend on TUI-only state. */
export interface SlashCommandRuntime {
	session: AgentSession;
	sessionManager: SessionManager;
	settings: Settings;
	cwd: string;
	/** Cancellation of the host prompt/request, when supported. */
	signal?: AbortSignal;
	/** Present only when a builtin was dispatched from a focused subagent composer. */
	focusedInput?: Pick<SubmittedUserInput, "images">;
	/** Emit text to the operator. Only the TUI uses the status presentation options. */
	output: (text: string, options?: ShowStatusOptions) => Promise<void> | void;
	/** Display a rejected command without a success indicator. Text-only hosts use `output`. */
	warn?: (text: string) => void;
	/** Show a titled read-only listing; absent where the host has no report surface (callers then use `output`). */
	report?: (title: string, text: string) => void;
	/** Re-advertise the available command list (no-op outside ACP). */
	refreshCommands: () => Promise<void> | void;
	/** Reload plugin state (caches, skills, slash commands, project registries) and re-emit available commands. */
	reloadPlugins: () => Promise<void>;
	/**
	 * Keep the host's prompt turn open until the session goes idle. ACP only: its prompt turn owns
	 * the event subscription, so work a command merely schedules (`/retry`) would otherwise stream
	 * into a closed turn. RPC and TUI observe it through their own subscription, and blocking RPC's
	 * serialized queue would keep a client from aborting the turn it waits on.
	 */
	keepTurnOpenUntilIdle?: () => Promise<void>;
	/** Start a command operation without holding the host's prompt response (RPC: its prompt API returns immediately). */
	runCommandInBackground?: (task: () => Promise<void>) => void;
	/**
	 * Reconnect one live-manager MCP server after its credentials changed (`/mcp reauth`) and report
	 * its state; `undefined` when the host keeps no live manager for it. `selected` is the refreshed
	 * definition, matched against the manager entry so a name collision never reconnects another server.
	 */
	reconnectMcpServer?: (
		name: string,
		selected: MCPServerConfig,
	) => Promise<"connected" | "connecting" | "disconnected" | undefined>;
	/** The host's live MCP manager (ACP keeps one for client-declared servers that live in no config file). */
	mcpManager?: MCPManager | undefined;
	notifyTitleChanged?: () => Promise<void> | void;
	notifySessionPinChanged?: (sessionId: string, pinned: boolean) => Promise<void> | void;
	/**
	 * Push the host's view of the session config (model, thinking level, mode).
	 * `handledBySessionEvent` marks changes an `AgentSession` event already reports; ACP skips the
	 * push once subscribed to them, hosts without such a subscription (RPC) always push.
	 */
	notifyConfigChanged?: (options?: { handledBySessionEvent?: boolean }) => Promise<void> | void;
	/** Enter or leave the host's plan mode; absent where the host has no plan mode. */
	setPlanMode?: (enabled: boolean) => Promise<void>;
}

/**
 * Runtime for TUI-only handlers (`handleTui`). The TUI dispatcher synthesizes a
 * `SlashCommandRuntime` from `ctx` when a spec has only `handle`.
 */
export interface TuiSlashCommandRuntime {
	ctx: InteractiveModeContext;
	/** Captured target for a TUI handler that explicitly supports a focused agent. */
	focusedSession?: AgentViewSession;
	/** Post-extension-hook attachments belonging to the submitted slash draft. */
	input?: Pick<SubmittedUserInput, "richText" | "images" | "imageLinks">;
	/** An autocomplete action: no submitted draft, text or attachments to clear or restore. */
	inline?: true;
	/** The editor snapshot was cleared before asynchronous input hooks ran. */
	draftDetached?: boolean;
	/** The submitted draft as typed, before input hooks rewrote it; only it can authorize agent mentions. */
	typedText?: string;
	/** Submitted with the follow-up key from this conversation position: queue behind the active run. */
	followUp?: ConversationPosition;
}

// Handlers are unions of a result-returning and a void-returning function type so a bare
// `return` typechecks under TS 5.x, which does not coerce `() => void` to `() => T | undefined`.
type SlashCommandHandler<Runtime> =
	| ((command: ParsedSlashCommand, runtime: Runtime) => SlashCommandResult | Promise<SlashCommandResult>)
	| ((command: ParsedSlashCommand, runtime: Runtime) => void | Promise<void>);

/** Unified slash-command spec consumed by both TUI and ACP dispatchers. */
export interface SlashCommandSpec extends BuiltinSlashCommand {
	/** Bare invocation is useful within a draft and neither consumes nor replaces it. */
	inline?: true;
	/** Inline choices not supplied by `subcommands[].inline` (e.g. live reasoning levels). */
	inlineArgumentCompleter?: (runtime: TuiSlashCommandRuntime) => (prefix: string) => AutocompleteItem[] | null;
	/** ACP-specific override for `description` in `available_commands_update`. */
	acpDescription?: string;
	/** ACP-specific override for the advertised input hint. */
	acpInputHint?: string;
	/** Text/ACP-mode handler; the TUI adapts it when no `handleTui` is provided. */
	handle?: SlashCommandHandler<SlashCommandRuntime>;
	handleFocused?: SlashCommandHandler<SlashCommandRuntime>;
	/** TUI-only handler that supersedes `handle` (selectors, wizards, dashboards). */
	handleTui?: SlashCommandHandler<TuiSlashCommandRuntime>;
}

/** Result returned by `executeAcpBuiltinSlashCommand`. */
export type AcpBuiltinSlashCommandResult =
	| false
	| { consumed: true; agentInvoked?: boolean; failed?: boolean }
	| { prompt: string };
