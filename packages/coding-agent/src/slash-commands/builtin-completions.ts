import { t } from "@oh-my-pi/pi-utils/i18n";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { provenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { getMCPConfigPath, getProjectDir, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import { readMCPConfigFile } from "../mcp/config-writer";
import { collectMcpServerNames } from "../modes/controllers/mcp-command-controller";
import { InternalUrlRouter } from "../internal-urls";
import { reloadTargetHoldsChange } from "./helpers/reload-state";
import { replaceTabs } from "../utils/text-width";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { encodeLocalPath } from "../modes/local-file-editor";
import { getConfiguredThinkingLevelMetadata } from "../thinking/levels";
import type { AgentSession } from "../session/agent-session";
import { expandTilde } from "../tools/path-utils";
import { splitCommandCompletionArgs } from "../utils/command-args";
import type { ArgumentValueProvider, SubcommandDef, TuiSlashCommandRuntime } from "./types";
import { cfgCycleOrder } from "../config/model-settings";
import { getKnownRoleIds } from "../config/model-roles";
import { formatModelRoleAlias } from "../config/model-roles";

/** Options shared by the declarative subcommand completers. */
interface SubcommandCompletionOptions {
	/** Mirrors `BuiltinSlashCommand.subcommandOptional`. */
	optional?: boolean;
	runtime?: TuiSlashCommandRuntime;
}

/** Ghost text completing `prefix` to `sub`: its remaining name characters, then its usage. */
function subcommandRemainderHint(sub: SubcommandDef, prefix: string): string | undefined {
	const hint = sub.name.slice(prefix.length) + (sub.usage ? ` ${sub.usage}` : "");
	return hint || undefined;
}

/** A provider for fixed parser vocabulary. */
export function argumentValues(...values: string[]): (prefix: string) => AutocompleteItem[] | null {
	return prefix => {
		const lower = prefix.toLowerCase();
		const matches = values
			.filter(value => value.toLowerCase().startsWith(lower))
			.map(value => ({ value: `${value} `, label: value }));
		return matches.length > 0 ? matches : null;
	};
}

/** Completes one positional argument while retaining the preceding text verbatim. */
export function completeArguments(
	prefix: string,
	runtime: TuiSlashCommandRuntime | undefined,
	...providers: readonly (ArgumentValueProvider | null)[]
): AutocompleteItem[] | null | Promise<AutocompleteItem[] | null> {
	return completeCurrentArgument(
		prefix,
		runtime,
		(active, context, previous) => providers[previous.length]?.(active, context, previous) ?? null,
		providers.length - 1,
	);
}

/** Complete a raw tail using a provider that chooses from earlier tokens (e.g. flags). */
export function completeCurrentArgument(
	prefix: string,
	runtime: TuiSlashCommandRuntime | undefined,
	provider: ArgumentValueProvider,
	terminalIndex = -1,
): AutocompleteItem[] | null | Promise<AutocompleteItem[] | null> {
	const { previous, start } = splitCommandCompletionArgs(prefix);
	const preceding = prefix.slice(0, start);
	const active = prefix.slice(start);
	const apply = (items: AutocompleteItem[] | null): AutocompleteItem[] | null =>
		items?.length
			? items.map(item => ({
					...item,
					value: preceding + item.value,
					submitsCommand: item.submitsCommand ?? previous.length === terminalIndex,
					// A keypress on an untouched empty slot must not run a guessed target.
					preserveInputOnSubmit: item.preserveInputOnSubmit ?? active.length === 0,
				}))
			: null;
	const items = provider(active, runtime, previous);
	return items instanceof Promise ? items.then(apply) : apply(items);
}

/** Inline actions only complete reviewed verb names, never an asynchronous argument provider. */
export function buildVerbCompletions(
	subcommands: readonly SubcommandDef[],
	options: SubcommandCompletionOptions = {},
): (prefix: string) => AutocompleteItem[] | null {
	return argumentPrefix => {
		const trimmed = argumentPrefix.trimStart();
		const leading = argumentPrefix.slice(0, argumentPrefix.length - trimmed.length);
		const lower = trimmed.toLowerCase().replace(/[ \t]+/g, " ");
		const matches = subcommands
			.filter(sub => sub.name.startsWith(lower))
			.map(sub => ({
				value: `${leading}${sub.name} `,
				label: sub.name + (options.runtime ? provenanceSuffix(sub.provenance) : ""),
				description: sub.description,
				hint: subcommandRemainderHint(sub, lower),
				submitsCommand: sub.usage === undefined,
				preserveInputOnSubmit: options.optional === true && lower.length === 0,
			}));
		return matches.length > 0 ? matches : null;
	};
}

/** Complete a verb (including multiword verbs), then dispatch its active argument slot. */
export function buildArgumentCompletions(
	subcommands: readonly SubcommandDef[],
	options: SubcommandCompletionOptions = {},
): (prefix: string, session?: AgentSession) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null> {
	const completeVerb = buildVerbCompletions(subcommands, options);
	// Match the longest complete verb before looking at the argument tail.
	// Nested verbs must win over a shorter verb sharing the same first word.
	const byLength = [...subcommands]
		.sort((a, b) => b.name.length - a.name.length)
		.map(sub => ({
			sub,
			verb: new RegExp(`^${sub.name.split(" ").map(RegExp.escape).join("[ \\t]+")}[ \\t]+`, "i"),
		}));
	return (argumentPrefix, session) => {
		const trimmed = argumentPrefix.trimStart();
		const leading = argumentPrefix.slice(0, argumentPrefix.length - trimmed.length);
		for (const { sub, verb } of byLength) {
			const match = verb.exec(trimmed);
			if (!match) continue;
			if (!sub.arguments && !sub.getArgumentCompletions) break;
			const tail = trimmed.slice(match[0].length);
			const insertedPrefix = leading + match[0];
			const insert = (items: AutocompleteItem[] | null): AutocompleteItem[] | null =>
				items?.length
					? items.map(item => ({
							...item,
							value: insertedPrefix + item.value,
							preserveInputOnSubmit: item.preserveInputOnSubmit ?? tail.length === 0,
						}))
					: null;
			const items = sub.getArgumentCompletions
				? sub.getArgumentCompletions(tail, options.runtime, options.runtime?.ctx.session ?? session)
				: completeArguments(tail, options.runtime, ...(sub.arguments ?? []));
			return items instanceof Promise ? items.then(insert) : insert(items);
		}
		return completeVerb(argumentPrefix);
	};
}

/** Ghost text after the cursor: the untyped rest of a completion, then any usage. */
export function ghostHint(rest: string, usage?: string): string | undefined {
	const hint = usage ? `${rest} ${usage}` : rest;
	return hint.length > 0 ? hint : undefined;
}

/**
 * getArgumentCompletions for `/effort <level>`: only the tiers the viewed session's model exposes
 * (the static `subcommands` list is the full ACP vocabulary), so a completion is never rejected.
 */
export function buildEffortArgumentCompletions(
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return (argumentPrefix: string) => {
		if (argumentPrefix.includes(" ")) return null;
		const lower = argumentPrefix.toLowerCase();
		const session = runtime.ctx.viewSession;
		const current = session.configuredThinkingLevel();
		const matches = session
			.getAvailableEffortSelectors()
			.filter(level => level.startsWith(lower))
			.map(level => {
				const { description } = getConfiguredThinkingLevelMetadata(level);
				return {
					value: `${level} `,
					label: level,
					description: level === current ? t("commands.completion.current", { description }) : description,
				};
			});
		return matches.length > 0 ? matches : null;
	};
}

/** getInlineHint for `/effort <level>` from the same live list as the dropdown. */
export function buildEffortInlineHint(runtime: TuiSlashCommandRuntime): (argumentText: string) => string | null {
	return argumentText =>
		buildSubcommandInlineHint(
			runtime.ctx.viewSession.getAvailableEffortSelectors().map(name => ({ name, description: "" })),
		)(argumentText);
}

/** `/compact` modes to offer: `spotlight` only once Spotlight is known to serve the session's Stencil account. */
function offeredCompactModes(modes: SubcommandDef[], runtime: TuiSlashCommandRuntime): SubcommandDef[] {
	return runtime.ctx.session.offersSpotlightCompaction() ? modes : modes.filter(mode => mode.name !== "spotlight");
}

/** getArgumentCompletions for `/compact <mode>`: the {@link offeredCompactModes}. */
export function buildCompactArgumentCompletions(
	modes: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return argumentPrefix => buildVerbCompletions(offeredCompactModes(modes, runtime))(argumentPrefix);
}

/** getInlineHint for `/compact <mode>` from the same modes as the dropdown. */
export function buildCompactInlineHint(
	modes: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentText: string) => string | null {
	return argumentText => buildSubcommandInlineHint(offeredCompactModes(modes, runtime))(argumentText);
}

/**
 * getArgumentCompletions for `/reload` options, each noting whether context changes are held for the
 * warm prompt cache, so the dropdown shows whether a plain `/reload` would fold anything now.
 */
export function buildReloadArgumentCompletions(
	options: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return argumentPrefix => {
		const note = reloadTargetHoldsChange(runtime) ? "changes held to fold" : "nothing held to fold";
		return buildVerbCompletions(
			options.map(option => ({ ...option, description: `${option.description} (${note})` })),
		)(argumentPrefix);
	};
}

/**
 * /mcp subcommands whose argument is a server name, and which disabled servers they accept:
 * `disabledOnly` names found only in `userConfig.disabledServers`, `disabledConfig` configured
 * servers whose `enabled` flag is false (`unauth` clears credentials without connecting; test,
 * reconnect, and reauth require an enabled server).
 */
const MCP_SERVER_NAME_SUBCOMMANDS = {
	enable: { disabledOnly: true, disabledConfig: true },
	disable: { disabledOnly: true, disabledConfig: true },
	unauth: { disabledOnly: false, disabledConfig: true },
	test: { disabledOnly: false, disabledConfig: false },
	remove: { disabledOnly: false, disabledConfig: false },
	reconnect: { disabledOnly: false, disabledConfig: false },
	reauth: { disabledOnly: false, disabledConfig: false },
} as const;

export function mcpServerArgumentValues(subcommand: keyof typeof MCP_SERVER_NAME_SUBCOMMANDS): ArgumentValueProvider {
	return async (prefix, runtime) => {
		if (!runtime) return null;
		const namePrefix = prefix.toLowerCase();
		if (subcommand === "remove") return buildMcpRemoveCompletions(namePrefix);
		const { disabledOnly, disabledConfig } = MCP_SERVER_NAME_SUBCOMMANDS[subcommand];
		let serverNames: string[];
		try {
			serverNames = await collectMcpServerNames(runtime.ctx, undefined, disabledOnly, disabledConfig);
		} catch (error) {
			logger.warn("MCP server-name autocomplete failed to read config", { error });
			return null;
		}
		const matches: AutocompleteItem[] = serverNames
			.filter(name => name.toLowerCase().startsWith(namePrefix))
			.map(name => ({ value: `${name} `, label: name, submitsCommand: true }));
		return matches.length > 0 ? matches : null;
	};
}

/**
 * Build `/mcp remove <name>` completions. Removal only succeeds against a config-file entry in the
 * target scope (project by default), so only config-file names complete; a user-only name gets
 * `--scope user` appended so the inserted command runs as-is.
 */
async function buildMcpRemoveCompletions(namePrefix: string): Promise<AutocompleteItem[] | null> {
	const cwd = getProjectDir();
	let projectNames: string[];
	let userNames: string[];
	try {
		const [projectConfig, userConfig] = await Promise.all([
			readMCPConfigFile(getMCPConfigPath("project", cwd)),
			readMCPConfigFile(getMCPConfigPath("user", cwd)),
		]);
		projectNames = Object.keys(projectConfig.mcpServers ?? {});
		userNames = Object.keys(userConfig.mcpServers ?? {});
	} catch (error) {
		logger.warn("MCP remove autocomplete failed to read config", { error });
		return null;
	}

	const projectNameSet = new Set(projectNames);
	const allNames = new Set([...projectNames, ...userNames]);
	const matches: AutocompleteItem[] = [...allNames]
		.filter(name => name.toLowerCase().startsWith(namePrefix))
		.map(name =>
			projectNameSet.has(name)
				? { value: `${name} `, label: name, submitsCommand: true }
				: {
						value: `${name} --scope user `,
						label: t("commands.completion.user", { server: name }),
						submitsCommand: true,
					},
		)
		.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
	return matches.length > 0 ? matches : null;
}

/**
 * Build getInlineHint from declarative subcommand definitions: the remaining name and usage as
 * ghost text; an optional subcommand lists its choices before anything is typed.
 */
export function buildSubcommandInlineHint(
	subcommands: readonly SubcommandDef[],
	options: SubcommandCompletionOptions = {},
): (argumentText: string) => string | null {
	return (argumentText: string) => {
		const trimmed = argumentText.trimStart();
		const spaceIndex = trimmed.indexOf(" ");

		if (spaceIndex === -1) {
			const prefix = trimmed.toLowerCase();
			if (prefix.length === 0) {
				return options.optional ? `[${subcommands.map(s => s.name).join("|")}]` : null;
			}
			const match = subcommands.find(s => s.name.startsWith(prefix));
			return match ? (subcommandRemainderHint(match, prefix) ?? null) : null;
		}

		const subName = trimmed.slice(0, spaceIndex).toLowerCase();
		const afterSub = trimmed.slice(spaceIndex + 1);
		const sub = subcommands.find(s => s.name === subName);
		if (!sub?.usage) return null;

		if (afterSub.length === 0) return sub.usage;
		const remaining = sub.usage.split(" ").slice(afterSub.trim().split(/\s+/).length);
		return remaining.length > 0 ? remaining.join(" ") : null;
	};
}

/** getInlineHint for a static hint string, shown only until arguments are typed. */
export function buildStaticInlineHint(hint: string): (argumentText: string) => string | null {
	return (argumentText: string) => (argumentText.trim().length === 0 ? hint : null);
}

/**
 * getArgumentCompletions for a model-selector argument (`/model`, `/switch`) that starts with `@`:
 * configured role aliases, ctrl+p cycle roles first in cycle order, keeping any typed `:suffix`.
 * Other arguments are completed by the model mention palette; listing roles here also keeps `@smol`
 * from falling through to `@`-file mention completion.
 */
export function buildModelRoleCompletions(
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return (argumentPrefix: string) => {
		if (!argumentPrefix.startsWith("@") || argumentPrefix.includes(" ")) return null;
		const suffixIndex = argumentPrefix.indexOf(":");
		const suffix = suffixIndex === -1 ? "" : argumentPrefix.slice(suffixIndex);
		const lower = (suffixIndex === -1 ? argumentPrefix : argumentPrefix.slice(0, suffixIndex)).toLowerCase();
		const { settings } = runtime.ctx;
		const matches: AutocompleteItem[] = [];
		for (const role of new Set([...cfgCycleOrder.get(settings), ...getKnownRoleIds(settings)])) {
			const configured = settings.getModelRole(role);
			if (!configured) continue;
			const alias = formatModelRoleAlias(role);
			if (!alias.toLowerCase().includes(lower)) continue;
			matches.push({ value: `${alias}${suffix} `, label: alias, description: configured });
		}
		return matches.length > 0 ? matches : null;
	};
}

/** Trailing path separator: `/` everywhere, `\` too on Windows. */
const TRAILING_SEPARATOR = process.platform === "win32" ? /[\\/]$/ : /\/$/;
/** A path whose last segment is `.` or `..` (or a bare `~`) names a directory without listing it. */
const UNTERMINATED_DIRECTORY = process.platform === "win32" ? /(?:^|[\\/])\.{1,2}$|^~$/ : /(?:^|\/)\.{1,2}$|^~$/;

/**
 * getArgumentCompletions suggesting directories relative to the project directory (`/move`).
 * Tab accepts the highlighted suggestion, so only a prefix ending in a separator lists children;
 * `..`, `~`, `foo/.` complete the separator first instead of jumping into the first child.
 */
export function buildDirectoryArgumentCompletions(
	options: { cwd?: string; includeFiles?: boolean } = {},
): (prefix: string) => Promise<AutocompleteItem[] | null> {
	return async (argumentPrefix: string) => {
		const prefix = argumentPrefix.trim();
		if (UNTERMINATED_DIRECTORY.test(prefix)) return [{ value: `${prefix}/`, label: `${prefix}/` }];

		const cwd = options.cwd ?? getProjectDir();
		const expandedPrefix = expandTilde(prefix);
		const isAbsolute = path.isAbsolute(expandedPrefix);
		const resolvedPrefix = isAbsolute ? expandedPrefix : path.join(cwd, expandedPrefix);

		const listsChildren = prefix === "" || TRAILING_SEPARATOR.test(prefix);
		const searchDir = listsChildren ? resolvedPrefix : path.dirname(resolvedPrefix);
		const searchPrefix = listsChildren ? "" : path.basename(resolvedPrefix).toLowerCase();

		try {
			const entries = await fs.readdir(searchDir, { withFileTypes: true });
			const suggestions: AutocompleteItem[] = [];
			const matchPrefix = searchPrefix.toLowerCase();
			for (const entry of entries) {
				if (!entry.name.toLowerCase().startsWith(searchPrefix) || entry.name === ".git") continue;

				let isDirectory = entry.isDirectory();
				if (!isDirectory && entry.isSymbolicLink()) {
					try {
						isDirectory = (await fs.stat(path.join(searchDir, entry.name))).isDirectory();
					} catch {
						continue;
					}
				}
				if (!isDirectory) continue;

				const value = directoryCompletionValue(prefix, isAbsolute, path.join(searchDir, entry.name), cwd);
				suggestions.push({ value, label: `${entry.name}/` });
			}
			suggestions.sort((a, b) => a.label.localeCompare(b.label));
			return suggestions.length > 0 ? suggestions : null;
		} catch {
			return null;
		}
	};
}

/** `/local` argument: session local:// file names (accepts a `local://` / `local:/` prefix). */
export function buildLocalFileArgumentCompletions(
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => Promise<AutocompleteItem[] | null> {
	return async (argumentPrefix: string) => {
		const query = argumentPrefix
			.trim()
			.replace(/^local:\/{0,2}/i, "")
			.toLowerCase();
		try {
			const files = await InternalUrlRouter.instance().complete("local", query, {
				localProtocolOptions: sessionLocalProtocolOptions(
					(runtime.focusedSession ?? runtime.ctx.viewSession)?.sessionManager ?? runtime.ctx.sessionManager,
				),
			});
			const matches = (files ?? [])
				.filter(file => file.value.toLowerCase().startsWith(query))
				// `value` is the inserted argument: encode it as a `local://` URL so names
				// with whitespace or URL metacharacters survive `parseSlashCommand`
				// trimming unchanged. `label` is display-only; sanitize it so artifact
				// names with ANSI/C0 bytes cannot escape into the completion popup.
				.map(file => ({
					value: `local://${encodeLocalPath(file.value)}`,
					label: replaceTabs(sanitizeText(file.value)),
				}));
			return matches.length > 0 ? matches : null;
		} catch {
			return null;
		}
	};
}

/** The user's prefix style (`~/`, absolute, `./`, relative), always resolvable by /move without escaping. */
function directoryCompletionValue(prefix: string, isAbsolute: boolean, absoluteValue: string, cwd: string): string {
	const normalized = path.normalize(absoluteValue);
	if (prefix === "~" || prefix.startsWith("~/")) {
		return `~/${path.relative(os.homedir(), normalized).replaceAll("\\", "/")}/`;
	}
	// Absolute stays absolute, including Windows drive paths (`C:/…`, `C:\…`).
	if (isAbsolute) return `${normalized.replaceAll("\\", "/")}/`;
	const relative = path.relative(cwd, normalized).replaceAll("\\", "/");
	// The project directory itself: `""` would render as `/`, the filesystem root.
	if (relative === "") return "./";
	return prefix.startsWith("./") ? `./${relative}/` : `${relative}/`;
}
