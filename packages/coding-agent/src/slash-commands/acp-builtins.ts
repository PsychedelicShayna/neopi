import { ACP_BUILTIN_RESERVED_NAMES, lookupBuiltinSlashCommand } from "./builtin-registry";
import { parseSlashCommand } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";

export type { AcpBuiltinSlashCommandResult } from "./types";
export { executeAcpBuiltinSlashCommand } from "./builtin-registry";

/**
 * Whether an extension command named `name` would be captured by ACP builtin
 * dispatch before reaching the extension handler. Beyond exact name/alias
 * collisions, `parseSlashCommand` treats `:` as a name/args separator, so a
 * colon-namespaced name whose prefix is a handled builtin (e.g. `model:foo`)
 * executes the `/model` builtin with `foo` as args. Such names must not be
 * advertised to ACP clients.
 */
export function isAcpBuiltinShadowedName(name: string): boolean {
	if (ACP_BUILTIN_RESERVED_NAMES.has(name)) return true;
	const colon = name.indexOf(":");
	return colon !== -1 && ACP_BUILTIN_RESERVED_NAMES.has(name.slice(0, colon));
}

/**
 * Dispatch a slash command in ACP/text mode. Returns:
 * - `false` when no builtin matched (or matched a TUI-only entry); the caller
 *   should forward the input as a prompt.
 * - `{ consumed: true }` when the command handled the input entirely.
 * - `{ prompt }` when the command was handled but a residual prompt should be
 *   sent to the model.
 */
export function lookupTuiOnlyBuiltin(text: string): SlashCommandSpec | undefined {
	const parsed = parseSlashCommand(text);
	if (!parsed) return undefined;
	const command = lookupBuiltinSlashCommand(parsed.name);
	return command && !command.handle ? command : undefined;
}
