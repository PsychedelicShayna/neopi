/**
 * `npi auth-gateway key <create|list|set|revoke>` — manage the gateway's scoped
 * client keys in its clients file.
 *
 * A key is a scoped client (`AuthGatewayClient`): the file stores only the
 * SHA-256 digest of its token, its model grants, its broker account binding
 * and its spend cap. `create` and `set --rotate` print the token once; nothing
 * else ever prints it or its digest.
 *
 * Every edit is parsed from the current file text and serialized back through
 * `serializeAuthGatewayClients`, then re-validated by `parseAuthGatewayClients`
 * before an atomic replace, so this command never writes a file `serve` would
 * reject, and never overwrites a file it cannot read as a clients file.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	AUTH_GATEWAY_SPEND_PERIODS,
	type AuthGatewayClient,
	type AuthGatewaySpendCap,
	hashAuthGatewayToken,
	isAuthGatewaySpendPeriod,
	parseAuthGatewayClients,
	serializeAuthGatewayClients,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { APP_NAME, getConfigRootDir, isEnoent } from "@oh-my-pi/pi-utils";
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { generateToken } from "./token-file";

export const AUTH_GATEWAY_KEY_VERBS = ["create", "list", "set", "revoke"] as const;

/** Each cap limit, the flag that sets it, and the label `list` shows it under (none for the combined limit). */
const SPEND_LIMITS = [
	{ field: "limitUsd", flag: "capUsd", option: "cap-usd", label: undefined },
	{
		field: "inputLimitUsd",
		flag: "inputCapUsd",
		option: "input-cap-usd",
		label: "cli.commands.auth-gateway.keys.capInput",
	},
	{
		field: "outputLimitUsd",
		flag: "outputCapUsd",
		option: "output-cap-usd",
		label: "cli.commands.auth-gateway.keys.capOutput",
	},
] as const satisfies readonly {
	field: "limitUsd" | "inputLimitUsd" | "outputLimitUsd";
	flag: "capUsd" | "inputCapUsd" | "outputCapUsd";
	option: string;
	label: string | undefined;
}[];
export type AuthGatewayKeyVerb = (typeof AUTH_GATEWAY_KEY_VERBS)[number];

/** Window a cap uses when a limit is given without `--period` and the key has no cap yet. */
const DEFAULT_SPEND_PERIOD: AuthGatewaySpendCap["period"] = "month";

/** Where `key` edits and `serve` (without `--clients`) reads scoped clients. */
export function getAuthGatewayClientsPath(): string {
	return path.join(getConfigRootDir(), "auth-gateway.clients.json");
}

/** What `create` sets or `set` changes on a key; an absent field is left as it is. */
export interface AuthGatewayKeyChange {
	/** New model grants; `null` allows every served model again. */
	models?: readonly string[] | null;
	/** New limit on input and output spend together, in US dollars; other limits and the period stay. */
	limitUsd?: number;
	/** New limit on input spend (input and cache tokens), in US dollars. */
	inputLimitUsd?: number;
	/** New limit on output spend, in US dollars. */
	outputLimitUsd?: number;
	/** New cap window; needs a limit unless the key already has a cap. A new cap without one is `month`. */
	period?: AuthGatewaySpendCap["period"];
	/** Remove the cap. */
	clearCap?: boolean;
	/** The given limits are the whole cap: a limit left out is removed instead of kept. */
	replaceCap?: boolean;
	/** Digest of a rotated token. */
	tokenSha256?: string;
}

export type AuthGatewayKeyEdit =
	| { kind: "create"; name: string; tokenSha256: string; change: AuthGatewayKeyChange }
	| { kind: "set"; name: string; change: AuthGatewayKeyChange }
	| { kind: "revoke"; name: string };

/** The keys in a clients file's text; `null` (no file) is an empty table. */
export function readAuthGatewayKeys(text: string | null, file: string): AuthGatewayClient[] {
	if (text === null) return [];
	try {
		return parseAuthGatewayClients(text);
	} catch (error) {
		throw new Error(
			t("cli.commands.auth-gateway.keys.invalidFile", {
				path: file,
				error: error instanceof Error ? error.message : String(error),
			}),
		);
	}
}

function applyChange(client: AuthGatewayClient, change: AuthGatewayKeyChange): AuthGatewayClient {
	const next: AuthGatewayClient = { name: client.name, tokenSha256: change.tokenSha256 ?? client.tokenSha256 };
	const models = change.models === undefined ? client.models : (change.models ?? undefined);
	if (models !== undefined) next.models = models;
	if (client.accounts !== undefined) next.accounts = client.accounts;
	if (change.clearCap) return next;
	if (!SPEND_LIMITS.some(({ field }) => change[field] !== undefined) && change.period === undefined) {
		if (client.spend !== undefined) next.spend = client.spend;
		return next;
	}
	const spend: AuthGatewaySpendCap = { period: change.period ?? client.spend?.period ?? DEFAULT_SPEND_PERIOD };
	for (const { field } of SPEND_LIMITS) {
		const limit = change[field] ?? (change.replaceCap ? undefined : client.spend?.[field]);
		if (limit !== undefined) spend[field] = limit;
	}
	if (!SPEND_LIMITS.some(({ field }) => spend[field] !== undefined)) {
		throw new CliUsageError(t("cli.commands.auth-gateway.keys.periodNeedsCap"));
	}
	next.spend = spend;
	return next;
}

/**
 * Apply one key edit to a clients file's text and return the new text.
 * `text` is `null` when the file does not exist yet; `file` only labels
 * errors. Throws, changing nothing, when the current text is not a valid
 * clients file or the result would not be one.
 */
export function applyAuthGatewayKeyEdit(text: string | null, edit: AuthGatewayKeyEdit, file: string): string {
	const clients = readAuthGatewayKeys(text, file);
	const index = clients.findIndex(client => client.name === edit.name);
	if (edit.kind === "create") {
		if (index !== -1) {
			throw new Error(t("cli.commands.auth-gateway.keys.duplicate", { name: edit.name, app: APP_NAME }));
		}
		clients.push(applyChange({ name: edit.name, tokenSha256: edit.tokenSha256 }, edit.change));
	} else {
		if (index === -1) throw new Error(t("cli.commands.auth-gateway.keys.unknown", { name: edit.name, path: file }));
		if (edit.kind === "set") clients[index] = applyChange(clients[index], edit.change);
		else clients.splice(index, 1);
	}
	return serializeAuthGatewayClients(clients);
}

/** Read a clients file; `null` when it does not exist. */
export async function readAuthGatewayClientsText(file: string): Promise<string | null> {
	try {
		return await Bun.file(file).text();
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

/**
 * Replace a clients file with `text`, readable only by the current user.
 * Validates `text` first, writes it to a temporary file in the same directory
 * and renames it over the target, so a reader never sees a partial file. A
 * symlinked clients file is written through to its target.
 */
export async function writeAuthGatewayClientsFile(file: string, text: string): Promise<void> {
	parseAuthGatewayClients(text);
	let target = file;
	try {
		target = await fs.realpath(file);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const dir = path.dirname(target);
	await fs.mkdir(dir, { recursive: true, mode: 0o700 });
	const temporary = path.join(dir, `.${path.basename(target)}.${crypto.randomUUID()}.tmp`);
	try {
		await fs.writeFile(temporary, text, { mode: 0o600, flag: "wx" });
		await fs.rename(temporary, target);
	} catch (error) {
		await fs.rm(temporary, { force: true });
		throw error;
	}
}

/** A clients file `serve` admits, as it was read. */
export interface AuthGatewayServeClients {
	path: string;
	text: string;
	clients: AuthGatewayClient[];
}

/**
 * The clients file `serve` starts with: `explicit` (`--clients`) when given,
 * else the default file when it exists and bearer auth is on. `undefined`
 * means no scoped clients. A file that exists but cannot be read or parsed
 * fails, so a bad file never starts a gateway that silently refuses its keys.
 */
export async function loadAuthGatewayServeClients(
	explicit: string | undefined,
	noAuth: boolean,
	defaultPath = getAuthGatewayClientsPath(),
): Promise<AuthGatewayServeClients | undefined> {
	const file = explicit === undefined ? defaultPath : path.resolve(explicit);
	if (explicit === undefined && noAuth) return undefined;
	let text: string;
	try {
		if (explicit !== undefined) {
			text = await Bun.file(file).text();
		} else {
			const found = await readAuthGatewayClientsText(file);
			if (found === null) return undefined;
			text = found;
		}
		return { path: file, text, clients: parseAuthGatewayClients(text) };
	} catch (error) {
		throw new Error(
			t(
				explicit === undefined
					? "cli.commands.auth-gateway.keys.defaultLoadFailed"
					: "cli.commands.auth-gateway.clientLoadFailed",
				{ path: file, app: APP_NAME, error: error instanceof Error ? error.message : String(error) },
			),
		);
	}
}

export interface AuthGatewayKeyFlags {
	/** Clients file; default `<config-dir>/auth-gateway.clients.json`. */
	clients?: string;
	json?: boolean;
	/** Comma-separated `provider/id` or `provider/*` grants; empty grants none. */
	models?: string;
	/** Drop the model grants so every served model is allowed. */
	allModels?: boolean;
	/** Limit on input and output spend together in US dollars, as typed. */
	capUsd?: string;
	/** Limit on input spend in US dollars, as typed. */
	inputCapUsd?: string;
	/** Limit on output spend in US dollars, as typed. */
	outputCapUsd?: string;
	period?: string;
	/** Remove the cap. */
	noCap?: boolean;
	/** Issue a new token. */
	rotate?: boolean;
}

export interface AuthGatewayKeyCommandArgs {
	verb: string | undefined;
	name: string | undefined;
	flags: AuthGatewayKeyFlags;
}

/** Where a key command writes; tests capture it. */
export interface AuthGatewayKeyOutput {
	stdout(text: string): void;
	stderr(text: string): void;
}

const processOutput: AuthGatewayKeyOutput = {
	stdout: text => void process.stdout.write(text),
	stderr: text => void process.stderr.write(text),
};

function isKeyVerb(value: string): value is AuthGatewayKeyVerb {
	return AUTH_GATEWAY_KEY_VERBS.some(verb => verb === value);
}

/** Read the `create`/`set` flags as a change, refusing contradictory or malformed ones. */
export function parseAuthGatewayKeyChange(verb: "create" | "set", flags: AuthGatewayKeyFlags): AuthGatewayKeyChange {
	const change: AuthGatewayKeyChange = {};
	if (verb === "create") {
		const setOnly = flags.noCap ? "no-cap" : flags.rotate ? "rotate" : undefined;
		if (setOnly) throw new CliUsageError(t("cli.commands.auth-gateway.keys.setOnlyFlag", { flag: setOnly }));
	}
	if (flags.allModels && flags.models !== undefined) {
		throw new CliUsageError(t("cli.commands.auth-gateway.keys.modelsConflict"));
	}
	if (flags.noCap && (SPEND_LIMITS.some(({ flag }) => flags[flag] !== undefined) || flags.period !== undefined)) {
		throw new CliUsageError(t("cli.commands.auth-gateway.keys.capConflict"));
	}
	if (flags.allModels) change.models = null;
	if (flags.models !== undefined) {
		change.models = flags.models
			.split(",")
			.map(grant => grant.trim())
			.filter(grant => grant.length > 0);
	}
	for (const { field, flag, option } of SPEND_LIMITS) {
		const typed = flags[flag];
		if (typed === undefined) continue;
		const limit = typed.trim() === "" ? Number.NaN : Number(typed);
		if (!Number.isFinite(limit) || limit <= 0) {
			throw new CliUsageError(t("cli.commands.auth-gateway.keys.badCap", { flag: option }));
		}
		change[field] = limit;
	}
	if (flags.period !== undefined) {
		if (!isAuthGatewaySpendPeriod(flags.period)) {
			throw new CliUsageError(
				t("cli.commands.auth-gateway.keys.badPeriod", { periods: AUTH_GATEWAY_SPEND_PERIODS.join(", ") }),
			);
		}
		if (verb === "create" && !SPEND_LIMITS.some(({ field }) => change[field] !== undefined)) {
			throw new CliUsageError(t("cli.commands.auth-gateway.keys.periodNeedsCap"));
		}
		change.period = flags.period;
	}
	if (flags.noCap) change.clearCap = true;
	return change;
}

function formatModels(client: AuthGatewayClient): string {
	if (client.models === undefined) return t("cli.commands.auth-gateway.keys.modelsAll");
	if (client.models.length === 0) return t("cli.commands.auth-gateway.keys.modelsNone");
	return client.models.join(", ");
}

function formatCap(spend: AuthGatewaySpendCap | undefined): string {
	if (spend === undefined) return t("cli.commands.auth-gateway.keys.uncapped");
	const parts: string[] = [];
	for (const { field, label } of SPEND_LIMITS) {
		const amount = spend[field];
		if (amount === undefined) continue;
		const cap = t(`cli.commands.auth-gateway.keys.cap.${spend.period}`, { amount });
		parts.push(label === undefined ? cap : t(label, { cap }));
	}
	return parts.join(", ");
}

/** A key as `list --json` reports it: never its token or digest. */
function keySummary(client: AuthGatewayClient): {
	name: string;
	models: readonly string[] | null;
	accounts: Readonly<Record<string, readonly string[]>> | null;
	spend: AuthGatewaySpendCap | null;
} {
	return {
		name: client.name,
		models: client.models ?? null,
		accounts: client.accounts ?? null,
		spend: client.spend ?? null,
	};
}

/** Read, edit and atomically replace the clients file; returns the keys it now holds. */
export async function editClientsFile(file: string, edit: AuthGatewayKeyEdit): Promise<AuthGatewayClient[]> {
	const next = applyAuthGatewayKeyEdit(await readAuthGatewayClientsText(file), edit, file);
	await writeAuthGatewayClientsFile(file, next);
	return parseAuthGatewayClients(next);
}

export async function runAuthGatewayKeyCommand(
	args: AuthGatewayKeyCommandArgs,
	output: AuthGatewayKeyOutput = processOutput,
): Promise<void> {
	const { verb, name, flags } = args;
	if (verb === undefined || !isKeyVerb(verb)) {
		throw new CliUsageError(t("cli.commands.auth-gateway.keys.verbRequired", { app: APP_NAME }));
	}
	const file = path.resolve(flags.clients ?? getAuthGatewayClientsPath());
	if (verb === "list") {
		if (name !== undefined) throw new CliUsageError(t("cli.commands.auth-gateway.keys.listTakesNoName"));
		const clients = readAuthGatewayKeys(await readAuthGatewayClientsText(file), file);
		if (flags.json) {
			output.stdout(`${JSON.stringify(clients.map(keySummary))}\n`);
			return;
		}
		if (clients.length === 0) {
			output.stdout(`${t("cli.commands.auth-gateway.keys.listEmpty", { path: file, app: APP_NAME })}\n`);
			return;
		}
		for (const client of clients) {
			const accounts =
				client.accounts === undefined
					? ""
					: t("cli.commands.auth-gateway.keys.listAccounts", {
							providers: Object.keys(client.accounts).join(", "),
						});
			output.stdout(
				`${t("cli.commands.auth-gateway.keys.listRow", {
					name: client.name,
					models: formatModels(client),
					cap: formatCap(client.spend),
					accounts,
				})}\n`,
			);
		}
		return;
	}
	if (name === undefined) throw new CliUsageError(t("cli.commands.auth-gateway.keys.nameRequired", { verb }));

	if (verb === "revoke") {
		await editClientsFile(file, { kind: "revoke", name });
		if (flags.json) output.stdout(`${JSON.stringify({ name, revoked: true, path: file })}\n`);
		else output.stdout(`${t("cli.commands.auth-gateway.keys.revoked", { name, path: file })}\n`);
		return;
	}

	const change = parseAuthGatewayKeyChange(verb, flags);
	const token = verb === "create" || flags.rotate ? generateToken() : undefined;
	const tokenSha256 = token === undefined ? undefined : hashAuthGatewayToken(token);
	let written: AuthGatewayClient[];
	if (verb === "create" && tokenSha256 !== undefined) {
		written = await editClientsFile(file, { kind: "create", name, tokenSha256, change });
	} else {
		if (tokenSha256 !== undefined) change.tokenSha256 = tokenSha256;
		if (Object.keys(change).length === 0) {
			throw new CliUsageError(t("cli.commands.auth-gateway.keys.nothingToChange"));
		}
		written = await editClientsFile(file, { kind: "set", name, change });
	}
	const client = written.find(entry => entry.name === name);

	if (flags.json) {
		const summary = client === undefined ? { name } : keySummary(client);
		output.stdout(`${JSON.stringify({ ...summary, ...(token === undefined ? {} : { token }), path: file })}\n`);
		return;
	}
	if (token !== undefined) output.stdout(`${token}\n`);
	const message =
		verb === "create"
			? t("cli.commands.auth-gateway.keys.created", { name, path: file })
			: token !== undefined
				? t("cli.commands.auth-gateway.keys.rotated", { name, path: file })
				: t("cli.commands.auth-gateway.keys.updated", { name, path: file });
	// With a token on stdout, the notice goes to stderr so `$(…)` captures only the token.
	if (token !== undefined) output.stderr(`${message}\n`);
	else output.stdout(`${message}\n`);
}
