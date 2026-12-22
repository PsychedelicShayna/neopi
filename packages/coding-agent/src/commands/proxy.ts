import { isIP } from "node:net";
import { AUTH_GATEWAY_SPEND_PERIODS, DEFAULT_AUTH_GATEWAY_BIND } from "@oh-my-pi/pi-ai/auth-gateway";
import { parseBind } from "@oh-my-pi/pi-ai/utils/parse-bind";
import { APP_NAME, getConfigRootDir } from "@oh-my-pi/pi-utils";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { serveAuthGateway } from "../cli/auth-gateway-cli";
import { AUTH_GATEWAY_KEY_VERBS, type AuthGatewayKeyFlags, parseAuthGatewayKeyChange } from "../cli/auth-gateway-keys";
import {
	checkGatewayBroker,
	findLiveGateway,
	GATEWAY_KEYS_PATH,
	type GatewayControlRequest,
	gatewayLocalUrl,
	requireLiveGateway,
	startDetachedGateway,
	stopLiveGateway,
} from "../cli/auth-gateway-runtime";
import { proxyHelp } from "../cli/command-help";

const ACTIONS = ["start", "stop", "status", "admin", "key"] as const;

interface KeyView {
	name: string;
	models: string[] | null;
}

interface KeyReply {
	keys?: KeyView[];
	key?: KeyView;
	token?: string;
	revoked?: string;
	error?: string;
}

async function runKey(verb: string | undefined, name: string | undefined, flags: AuthGatewayKeyFlags): Promise<void> {
	if (verb !== "list" && verb !== "create" && verb !== "set" && verb !== "revoke") {
		throw new CliUsageError(`Usage: ${APP_NAME} proxy key <list|create|set|revoke> [name]`);
	}
	if (verb === "list" ? name !== undefined : !name?.trim() || name === "." || name === "..") {
		throw new CliUsageError(
			verb === "list" ? "Key list takes no name." : "Supply a key name other than '.' or '..'.",
		);
	}
	const live = requireLiveGateway(await findLiveGateway());
	if (live.runtime.auth !== "token") throw new Error("This gateway has no owner authentication or admin API.");
	let target = GATEWAY_KEYS_PATH;
	let init: GatewayControlRequest;
	if (verb === "list") init = { method: "GET" };
	else if (verb === "revoke") {
		target += `/${encodeURIComponent(name!)}`;
		init = { method: "DELETE" };
	} else {
		const { models, limitUsd, inputLimitUsd, outputLimitUsd, period, clearCap } = parseAuthGatewayKeyChange(
			verb,
			flags,
		);
		const setsCap = limitUsd !== undefined || inputLimitUsd !== undefined || outputLimitUsd !== undefined;
		if (period !== undefined && !setsCap) throw new CliUsageError("--period requires at least one spend limit.");
		const spend = clearCap
			? null
			: setsCap
				? { period: period ?? "month", limitUsd, inputLimitUsd, outputLimitUsd }
				: undefined;
		const body =
			verb === "create"
				? { name, models: models === undefined ? [] : models, spend }
				: { models, spend, rotate: flags.rotate || undefined };
		if (verb === "set") target += `/${encodeURIComponent(name!)}`;
		init = { method: verb === "create" ? "POST" : "PATCH", body: JSON.stringify(body) };
	}
	const response = await live.request(target, init);
	const result = (await response.json()) as KeyReply;
	if (!response.ok) throw new Error(result.error ?? `Proxy key action failed (HTTP ${response.status}).`);
	if (flags.json) process.stdout.write(`${JSON.stringify(result)}\n`);
	else if (result.token !== undefined) process.stdout.write(`${result.token}\n`);
	else if (result.keys) {
		const lines = result.keys.map(
			key => `${key.name}\t${key.models?.join(", ") || (key.models ? "no models" : "all models")}`,
		);
		process.stdout.write(`${lines.length > 0 ? lines.join("\n") : "No scoped keys."}\n`);
	} else
		process.stdout.write(
			`${result.revoked === undefined ? `Updated key ${name}.` : `Revoked key ${result.revoked}.`}\n`,
		);
}

export default class Proxy extends Command {
	static description = proxyHelp.description;
	static args = {
		action: Args.string({ description: "Sub-command", required: false, options: [...ACTIONS] }),
		verb: Args.string({
			description: "For `key`: list, create, set, or revoke",
			required: false,
			suggestions: [...AUTH_GATEWAY_KEY_VERBS],
		}),
		name: Args.string({ description: "Scoped key name", required: false }),
	};
	static flags = {
		json: Flags.boolean({ description: "Print machine-readable output (except foreground start)" }),
		foreground: Flags.boolean({
			description: "Keep `start` attached for use in a shell or external service supervisor",
		}),
		bind: Flags.string({
			description: `Start on a numeric loopback address (default: ${DEFAULT_AUTH_GATEWAY_BIND})`,
			char: "b",
		}),
		clients: Flags.string({
			description: "Scoped clients file for `start` (default: the profile's auth-gateway.clients.json)",
		}),
		models: Flags.string({
			description: "Comma-separated grants for `key create|set` (create defaults to no models)",
		}),
		"all-models": Flags.boolean({ description: "Explicitly grant all served models" }),
		"cap-usd": Flags.string({ description: "Set or replace the cap: combined input and output dollars" }),
		"input-cap-usd": Flags.string({ description: "Set or replace the cap: input and cache dollars" }),
		"output-cap-usd": Flags.string({ description: "Set or replace the cap: output dollars" }),
		period: Flags.string({
			description: "New cap window (default: month)",
			options: [...AUTH_GATEWAY_SPEND_PERIODS],
		}),
		"no-cap": Flags.boolean({ description: "Remove the spend cap with `key set`" }),
		rotate: Flags.boolean({ description: "Issue a replacement token with `key set`" }),
	};
	static examples = [
		`${APP_NAME} proxy start`,
		`${APP_NAME} proxy start --foreground --bind=127.0.0.1:4001`,
		`${APP_NAME} proxy status --json`,
		`${APP_NAME} proxy admin`,
		`${APP_NAME} proxy key create ci --models=anthropic/* --cap-usd=20`,
		`${APP_NAME} proxy stop`,
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Proxy);
		const { action, verb, name } = args;
		if (!action) return await this.showHelp("proxy", Proxy);
		const write = (value: object, text: string) =>
			process.stdout.write(`${flags.json ? JSON.stringify(value) : text}\n`);
		if (action === "key") {
			if (flags.clients !== undefined) throw new CliUsageError("Proxy keys use the running service's clients file.");
			return await runKey(verb, name, {
				json: flags.json,
				models: flags.models,
				allModels: flags["all-models"],
				capUsd: flags["cap-usd"],
				inputCapUsd: flags["input-cap-usd"],
				outputCapUsd: flags["output-cap-usd"],
				period: flags.period,
				noCap: flags["no-cap"],
				rotate: flags.rotate,
			});
		}
		if (name !== undefined || (verb !== undefined && (action !== "admin" || verb !== "link"))) {
			throw new CliUsageError(`Unexpected argument to ${APP_NAME} proxy ${action}.`);
		}
		if (action === "start") {
			const { hostname } = parseBind(flags.bind ?? DEFAULT_AUTH_GATEWAY_BIND);
			if (!(hostname === "[::1]" || hostname === "::1" || (isIP(hostname) === 4 && hostname.startsWith("127.")))) {
				throw new CliUsageError(
					"Proxy must listen on a numeric loopback address. Use Tailscale Serve for tailnet access.",
				);
			}
			if (flags.foreground) {
				return await serveAuthGateway({ bind: flags.bind, clients: flags.clients }, "required");
			}
			const listener = await startDetachedGateway(flags.bind, flags.clients);
			const url = gatewayLocalUrl(listener);
			write({ running: true, url, ...listener }, `Proxy listening at ${url} (PID ${listener.pid}).`);
		} else if (action === "stop") {
			const stopped = await stopLiveGateway();
			write({ stopped }, stopped ? "Proxy stopped." : "Proxy is not running in this profile.");
		} else if (action === "status") {
			const profilePath = getConfigRootDir();
			const live = await findLiveGateway();
			if (!live) {
				write(
					{ running: false, ready: false, profilePath, listener: null, broker: null, catalogSize: null },
					"Proxy is not running in this profile.",
				);
				process.exitCode = 1;
				return;
			}
			const broker = await checkGatewayBroker(live);
			const url = gatewayLocalUrl(live.runtime);
			const listener = { url, ...live.runtime };
			write(
				{ running: true, ready: broker.ready, profilePath, listener, broker, catalogSize: live.catalogSize },
				`Proxy listening at ${url} (bound ${listener.hostname}:${listener.port}, PID ${listener.pid}); broker ${broker.ready ? "ready" : "unavailable"}.`,
			);
			if (!broker.ready) process.exitCode = 1;
		} else if (action === "admin") {
			const { runtime } = requireLiveGateway(await findLiveGateway());
			if (runtime.auth !== "token") throw new Error("This gateway has no owner authentication or admin page.");
			const url = `${gatewayLocalUrl(runtime)}/admin`;
			write({ url }, url);
		}
	}
}
