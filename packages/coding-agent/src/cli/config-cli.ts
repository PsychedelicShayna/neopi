/**
 * Config CLI command handlers.
 *
 * Handles `npi config <command>` subcommands for managing settings.
 * The settings registry (`config/registry.ts`) is the source of truth for available settings.
 */

import { APP_NAME, getAgentDir, isRecord, logger } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { orderedSettings } from "../config/all-settings";
import { type AnySetting, lookup } from "../config/registry";
import { Settings, settings } from "../config/settings";
import { initXdg } from "./commands/init-xdg";
import { dumpSettingsToml } from "../config/settings-toml";
import {
	convertAllFamiliesToToml,
	convertMainSettingsToToml,
	type SettingsTomlConversionResult,
} from "../config/settings-to-toml";
import { releaseRollbackHold } from "./neopi-updater";
import { defaultUpdateChannel } from "./update-config";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

// =============================================================================
// Types
// =============================================================================

export type ConfigAction = "list" | "get" | "set" | "reset" | "path" | "init-xdg" | "dump-toml" | "to-toml";

/** Layer `list --scope` reads as written: the agent dir's `config.yml`, or the project's settings files. */
export type ConfigScope = "global" | "project";

export interface ConfigCommandArgs {
	action: ConfigAction;
	key?: string;
	value?: string;
	flags: {
		json?: boolean;
		force?: boolean;
		/** `to-toml` converts every recognized family in the user and project agent directories. */
		all?: boolean;
		help?: boolean;
		/** `list` shows only the keys this layer sets, with the values as written. */
		scope?: ConfigScope;
	};
}
// =============================================================================
// Setting Filtering
// =============================================================================

type CliSettingDef = {
	setting: AnySetting;
	path: string;
	type: string;
	description: string;
	tab: string;
};

/** Printed instead of a credential value in human output only. */
const REDACTED = "********";

function toSettingDef(setting: AnySetting): CliSettingDef {
	const ui = setting.ui;
	return {
		setting,
		path: setting.id,
		type: setting.type,
		description: ui?.description ?? "",
		tab: ui?.tab ?? "internal",
	};
}

/** Find setting definition by path */
function findSettingDef(path: string): CliSettingDef | undefined {
	const setting = lookup(path);
	return setting ? toSettingDef(setting) : undefined;
}

// =============================================================================
// Argument Parser
// =============================================================================

const VALID_ACTIONS: ConfigAction[] = ["list", "get", "set", "reset", "path", "init-xdg", "dump-toml", "to-toml"];

/**
 * Parse config subcommand arguments.
 * Returns undefined if not a config command.
 */
export function parseConfigArgs(args: string[]): ConfigCommandArgs | undefined {
	if (args.length === 0 || args[0] !== "config") {
		return undefined;
	}

	if (args.length < 2 || args[1] === "--help" || args[1] === "-h") {
		return { action: "list", flags: {} };
	}

	const action = args[1];
	if (!VALID_ACTIONS.includes(action as ConfigAction)) {
		console.error(chalk.red(t("cli.commands.config.unknownCommand", { command: action })));
		console.error(t("cli.commands.config.validCommands", { commands: VALID_ACTIONS.join(", ") }));
		process.exit(1);
	}

	const result: ConfigCommandArgs = {
		action: action as ConfigAction,
		flags: {},
	};

	const positionalArgs: string[] = [];
	for (let i = 2; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--json") {
			result.flags.json = true;
		} else if (arg === "--force" && action === "to-toml") {
			result.flags.force = true;
		} else if (arg === "--all" && action === "to-toml") {
			result.flags.all = true;
		} else if ((arg === "--help" || arg === "-h") && action === "to-toml") {
			result.flags.help = true;
		} else if (!arg.startsWith("-")) {
			positionalArgs.push(arg);
		}
	}

	if (action === "to-toml" && (positionalArgs.length > 1 || (result.flags.all && positionalArgs.length > 0))) {
		throw new Error(t("cli.commands.config.usageToToml"));
	}
	if (positionalArgs.length > 0) {
		result.key = positionalArgs[0];
	}
	if (positionalArgs.length > 1) {
		result.value = positionalArgs.slice(1).join(" ");
	}

	return result;
}

// =============================================================================
// Value Formatting
// =============================================================================

function formatValue(value: unknown): string {
	if (value === undefined || value === null) {
		return chalk.dim(t("cli.commands.config.notSet"));
	}
	if (typeof value === "boolean") {
		return value ? chalk.green("true") : chalk.red("false");
	}
	if (typeof value === "number") {
		return chalk.cyan(String(value));
	}
	if (typeof value === "string") {
		return chalk.yellow(value);
	}
	if (Array.isArray(value) || typeof value === "object") {
		try {
			return chalk.yellow(JSON.stringify(value));
		} catch {
			return chalk.yellow(String(value));
		}
	}
	return chalk.yellow(String(value));
}

function getTypeDisplay(def: CliSettingDef): string {
	const values = def.setting.enumValues;
	if (values && values.length > 0) {
		return `(${values.join("|")})`;
	}
	switch (def.type) {
		case "boolean":
			return def.setting.allowsAsk ? '(boolean|"ask")' : "(boolean)";
		case "number":
			return "(number)";
		case "array":
			return "(array)";
		case "record":
			return "(record)";
		default:
			return "(string)";
	}
}

// =============================================================================
// Command Handlers
// =============================================================================

export async function runConfigCommand(cmd: ConfigCommandArgs): Promise<void> {
	if (cmd.action === "dump-toml") {
		await writeStdout(dumpSettingsToml());
		return;
	}
	if (cmd.action === "to-toml") {
		if (cmd.flags.help) {
			printConfigHelp();
			return;
		}
		const printResult = (result: SettingsTomlConversionResult): void => {
			console.log(t("cli.commands.config.converted", { source: result.sourcePath, target: result.targetPath }));
			for (const diagnostic of result.diagnostics) {
				console.error(`${result.sourcePath} ${diagnostic.path}: ${diagnostic.message}`);
			}
		};
		try {
			if (cmd.flags.all) {
				if (cmd.key) throw new Error(t("cli.commands.config.usageToToml"));
				const report = await convertAllFamiliesToToml({ force: cmd.flags.force });
				report.converted.forEach(printResult);
				for (const failure of report.failures) console.error(`${failure.sourcePath}: ${failure.message}`);
				if (!report.converted.length && !report.failures.length) {
					console.error(t("cli.commands.config.nothingToConvert"));
				}
				if (report.failures.length || !report.converted.length) process.exitCode = 1;
				return;
			}
			(await convertMainSettingsToToml({ file: cmd.key, force: cmd.flags.force })).forEach(printResult);
		} catch (error) {
			console.error(error instanceof Error ? error.message : t("cli.commands.config.conversionFailed"));
			process.exitCode = 1;
		}
		return;
	}
	if (cmd.flags.scope !== undefined && cmd.action !== "list") {
		console.error(chalk.red(t("cli.commands.config.scopeOnlyList")));
		process.exit(1);
	}
	await Settings.init();

	switch (cmd.action) {
		case "list":
			if (cmd.flags.scope === undefined) await handleList(cmd.flags);
			else await handleListLayer(cmd.flags.scope, cmd.flags);
			break;
		case "get":
			handleGet(cmd.key, cmd.flags);
			break;
		case "set":
			await handleSet(cmd.key, cmd.value, cmd.flags);
			break;
		case "reset":
			await handleReset(cmd.key, cmd.flags);
			break;
		case "path":
			handlePath();
			break;
		case "init-xdg":
			await initXdg();
			break;
	}
}

async function writeStdout(text: string): Promise<void> {
	const pending = Promise.withResolvers<void>();
	process.stdout.write(text, error => {
		if (error) {
			pending.reject(error);
			return;
		}
		pending.resolve();
	});
	await pending.promise;
}

async function handleList(flags: { json?: boolean }): Promise<void> {
	const defs = orderedSettings().map(toSettingDef);

	if (flags.json) {
		// A redacted entry omits `value` and says so, rather than substituting a
		// placeholder string: a consumer cannot tell a stand-in from a real value
		// and could write it back as the credential.
		//
		// Redaction is driven by the value, not by classification alone. Marking an
		// unset credential as redacted would report every fresh install as having
		// one configured, which leaks the opposite of what redaction is for. A
		// configured "" renders as unset, like in the settings panel (credentials
		// are all strings).
		const result: Record<string, { value?: unknown; redacted?: true; type: string; description: string }> = {};
		for (const def of defs) {
			const value = def.setting.get(settings);
			result[def.path] =
				def.setting.isCredential && value
					? { redacted: true, type: def.type, description: def.description }
					: { value, type: def.type, description: def.description };
		}
		await writeStdout(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}

	console.log(chalk.bold(t("cli.commands.config.settings")));

	const groups: Record<string, CliSettingDef[]> = {};
	for (const def of defs) {
		if (!groups[def.tab]) {
			groups[def.tab] = [];
		}
		groups[def.tab].push(def);
	}

	const sortedGroups = Object.keys(groups).sort((a, b) => {
		if (a === "config") return -1;
		if (b === "config") return 1;
		return a.localeCompare(b);
	});

	for (const group of sortedGroups) {
		console.log(chalk.bold.blue(`[${group}]`));
		for (const def of groups[group]) {
			// `list` dumps every value without anyone asking for a specific
			// credential, so redact here. `get <path>` stays an explicit
			// single-value request and is left alone. An unset or cleared ("")
			// credential keeps its ordinary rendering: masking it would imply one
			// is configured.
			const value = def.setting.get(settings);
			const valueStr = def.setting.isCredential && value ? REDACTED : formatValue(value);
			const typeStr = getTypeDisplay(def);
			console.log(`  ${chalk.white(def.path)} = ${valueStr} ${chalk.dim(typeStr)}`);
		}
		console.log("");
	}
}

/**
 * The keys the `scope` layer sets, with the values as written: path-scoped arrays
 * (`enabledModels`, `enabledProviders`, `disabledProviders`) keep their `{ path, … }` entries
 * unresolved, so a host can edit the layer's own value without dropping them. Defaults, other
 * layers and the environment are not consulted. Credentials are redacted as in `list`.
 */
async function handleListLayer(scope: ConfigScope, flags: { json?: boolean }): Promise<void> {
	const layer = scope === "project" ? settings.getProjectSettings() : settings.getGlobalSettings();
	const entries: [CliSettingDef, unknown][] = [];
	for (const def of orderedSettings().map(toSettingDef)) {
		let value: unknown = layer;
		for (const segment of def.setting.segments) value = isRecord(value) ? value[segment] : undefined;
		if (value !== undefined) entries.push([def, value]);
	}

	if (flags.json) {
		const result: Record<string, { value?: unknown; redacted?: true; type: string; description: string }> = {};
		for (const [def, value] of entries) {
			result[def.path] =
				def.setting.isCredential && value
					? { redacted: true, type: def.type, description: def.description }
					: { value, type: def.type, description: def.description };
		}
		await writeStdout(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}

	console.log(chalk.bold(t("cli.commands.config.layerSettings", { scope })));
	for (const [def, value] of entries) {
		const valueStr = def.setting.isCredential && value ? REDACTED : formatValue(value);
		console.log(`  ${chalk.white(def.path)} = ${valueStr} ${chalk.dim(getTypeDisplay(def))}`);
	}
}

function handleGet(key: string | undefined, flags: { json?: boolean }): void {
	if (!key) {
		console.error(chalk.red(t("cli.commands.config.usageGet", { bin: APP_NAME })));
		console.error(chalk.dim(t("cli.commands.config.listHint", { bin: APP_NAME })));
		process.exit(1);
	}

	const def = findSettingDef(key);
	if (!def) {
		console.error(chalk.red(t("settings.host.unknown_setting", { path: key })));
		console.error(chalk.dim(t("cli.commands.config.listHint", { bin: APP_NAME })));
		process.exit(1);
	}

	const value = def.setting.get(settings);

	if (flags.json) {
		console.log(JSON.stringify({ key: def.path, value, type: def.type, description: def.description }, null, 2));
		return;
	}

	console.log(formatValue(value));
}

async function handleSet(key: string | undefined, value: string | undefined, flags: { json?: boolean }): Promise<void> {
	if (!key || value === undefined) {
		console.error(chalk.red(t("cli.commands.config.usageSet", { bin: APP_NAME })));
		console.error(chalk.dim(t("cli.commands.config.listHint", { bin: APP_NAME })));
		process.exit(1);
	}

	const def = findSettingDef(key);
	if (!def) {
		console.error(chalk.red(t("settings.host.unknown_setting", { path: key })));
		console.error(chalk.dim(t("cli.commands.config.listHint", { bin: APP_NAME })));
		process.exit(1);
	}

	const previousUpdateChannel =
		def.path === "update.channel" ? (globalValue(def.setting) ?? defaultUpdateChannel()) : undefined;
	try {
		def.setting.set(settings, def.setting.parse(value));
		await settings.flush();
	} catch (err) {
		console.error(chalk.red(String(err)));
		process.exit(1);
	}
	await releaseHoldForChannelMutation(def, previousUpdateChannel);

	// Report the value written to config.yml. When another layer or an environment variable still
	// supplies the effective value, say which instead of echoing its value as if it had been set.
	const saved = globalValue(def.setting);
	const shadow = shadowingSource(def.setting);

	if (flags.json) {
		console.log(JSON.stringify({ key: def.path, value: saved, ...shadow?.json }));
		return;
	}
	console.log(
		chalk.green(
			`${currentTheme().symbols.symbol("status.success")} ${t("cli.commands.config.set", { path: def.path, value: formatValue(saved) })}`,
		),
	);
	if (shadow) console.log(chalk.yellow(`${currentTheme().symbols.symbol("status.warning")} ${shadow.message}`));
}

/** Value `setting` holds in the global config layer — what `config set` wrote. */
function globalValue(setting: AnySetting): unknown {
	let value: unknown = settings.getGlobalSettings();
	for (const segment of setting.segments) value = isRecord(value) ? value[segment] : undefined;
	return value;
}

/** Only successful global preference mutations release a destination's rollback hold. */
async function releaseHoldForChannelMutation(def: CliSettingDef, previous: unknown): Promise<void> {
	if (def.path !== "update.channel") return;
	const next = globalValue(def.setting) ?? defaultUpdateChannel();
	if (next === previous || (next !== "stable" && next !== "nightly")) return;
	try {
		await releaseRollbackHold(next);
	} catch (error) {
		logger.warn("NeoPi rollback hold release failed after channel preference change", { error: String(error) });
	}
}

/** Where the effective value comes from when it is not the global config (or the default), if anywhere. */
function shadowingSource(setting: AnySetting): { json: Record<string, string>; message: string } | undefined {
	const provenance = setting.provenance(settings);
	switch (provenance) {
		case "global":
		case "default":
			return undefined;
		case "env": {
			const name = setting.envName;
			if (!name) return undefined;
			return setting.envFallback
				? {
						json: { fallbackEnv: name },
						message: t("cli.commands.config.fallbackEnv", { name }),
					}
				: {
						json: { overriddenBy: name },
						message: t("cli.commands.config.overrideEnv", { name }),
					};
		}
		case "project":
			return {
				json: { overriddenBy: provenance },
				message: t("cli.commands.config.overrideProject"),
			};
		case "overlay":
			return {
				json: { overriddenBy: provenance },
				message: t("cli.commands.config.overrideOverlay"),
			};
		case "runtime":
			return {
				json: { overriddenBy: provenance },
				message: t("cli.commands.config.overrideRuntime"),
			};
	}
}

async function handleReset(key: string | undefined, flags: { json?: boolean }): Promise<void> {
	if (!key) {
		console.error(chalk.red(t("cli.commands.config.usageReset", { bin: APP_NAME })));
		console.error(chalk.dim(t("cli.commands.config.listHint", { bin: APP_NAME })));
		process.exit(1);
	}

	const def = findSettingDef(key);
	if (!def) {
		console.error(chalk.red(t("settings.host.unknown_setting", { path: key })));
		console.error(chalk.dim(t("cli.commands.config.listHint", { bin: APP_NAME })));
		process.exit(1);
	}

	const previousUpdateChannel =
		def.path === "update.channel" ? (globalValue(def.setting) ?? defaultUpdateChannel()) : undefined;
	try {
		// Remove the key rather than writing the default, so later default changes still apply.
		def.setting.unset(settings);
		await settings.flush();
	} catch (err) {
		console.error(chalk.red(String(err)));
		process.exit(1);
	}
	await releaseHoldForChannelMutation(def, previousUpdateChannel);

	// The effective value may now come from another layer or the environment: never echo a credential.
	const value = def.setting.get(settings);
	const redacted = def.setting.isCredential && !!value;
	if (flags.json) {
		console.log(JSON.stringify(redacted ? { key: def.path, redacted: true } : { key: def.path, value }));
	} else {
		console.log(
			chalk.green(
				`${currentTheme().symbols.symbol("status.success")} ${t("cli.commands.config.reset", { path: def.path, value: redacted ? REDACTED : formatValue(value) })}`,
			),
		);
	}
}

function handlePath(): void {
	console.log(getAgentDir());
}

// =============================================================================
// Help
// =============================================================================

export function printConfigHelp(): void {
	console.log(`${chalk.bold(`${APP_NAME} config`)} - ${t("cli.config.help.title")}

${chalk.bold(t("cli.config.help.commands"))}
  list               ${t("cli.config.help.list")}
  get <key>          ${t("cli.config.help.get")}
  set <key> <value>  ${t("cli.config.help.set")}
  reset <key>        ${t("cli.config.help.reset")}
  path               ${t("cli.config.help.path")}
  init-xdg           ${t("cli.config.help.init_xdg")}
  dump-toml          ${t("cli.config.help.dump_toml")}
  to-toml [file]     ${t("cli.commands.config.helpToToml")}

${chalk.bold(t("cli.config.help.options"))}
  --json             ${t("cli.config.help.json")}
  --force            ${t("cli.commands.config.helpForce")}
  --all              ${t("cli.commands.config.helpAll")}
  --scope <scope>    ${t("cli.config.help.scope")}

${chalk.bold(t("cli.config.help.examples"))}
  ${APP_NAME} config list
  ${APP_NAME} config get theme
  ${APP_NAME} config set theme catppuccin-mocha
  ${APP_NAME} config set compaction.enabled false
  ${APP_NAME} config set defaultThinkingLevel medium
  ${APP_NAME} config reset steeringMode
  ${APP_NAME} config list --json
  ${APP_NAME} config list --scope global --json
  ${APP_NAME} config init-xdg

${chalk.bold(t("cli.config.help.booleans"))}
  true, false, yes, no, on, off, 1, 0
`);
}
