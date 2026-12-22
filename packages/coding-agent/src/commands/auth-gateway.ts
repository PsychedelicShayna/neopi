/**
 * `npi auth-gateway` — run a forward proxy that injects auth from the broker,
 * and manage the scoped client keys it serves.
 */

import { AUTH_GATEWAY_SPEND_PERIODS } from "@oh-my-pi/pi-ai/auth-gateway";
import { APP_NAME } from "@oh-my-pi/pi-utils";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { t } from "@oh-my-pi/pi-utils/i18n";
import {
	AUTH_GATEWAY_ACTIONS,
	type AuthGatewayAction,
	type AuthGatewayCommandArgs,
	runAuthGatewayCommand,
} from "../cli/auth-gateway-cli";
import { AUTH_GATEWAY_KEY_VERBS } from "../cli/auth-gateway-keys";
import { authGatewayHelp as commandHelp } from "../cli/command-help";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

export default class AuthGateway extends Command {
	static description = commandHelp.description;
	static args = {
		action: Args.string({
			description: "Sub-command",
			required: false,
			options: [...AUTH_GATEWAY_ACTIONS],
		}),
		verb: Args.string({
			description: "For `key`: what to do with a scoped client key",
			required: false,
			suggestions: [...AUTH_GATEWAY_KEY_VERBS],
		}),
		key: Args.string({ description: "For `key`: the key's name", required: false }),
	};

	static flags = {
		json: Flags.boolean({ description: "Output JSON (token/status/check/link/key)" }),
		bind: Flags.string({
			description: "Bind address for `serve` (host:port); for `link`, the gateway to describe",
			char: "b",
		}),
		host: Flags.string({
			description:
				"For `link`: address other machines use to reach the gateway (default: the bind host, or this machine's LAN address when bound to 0.0.0.0)",
		}),
		name: Flags.string({ description: "For `link`: gateway label carried in the link (default: hostname)" }),
		regenerate: Flags.boolean({ description: "Regenerate the gateway bearer token (token)" }),
		"no-auth": Flags.boolean({
			description:
				"Disable inbound bearer-token auth (serve). Useful when bound to loopback — any caller is allowed.",
		}),
		"trust-proxy-headers": Flags.boolean({
			description: "Trust forwarded peer IP headers from a reverse proxy (serve); off by default.",
		}),
		clients: Flags.string({
			description:
				"JSON file of scoped client tokens (serve, key), each limited to its own models and broker accounts; re-read while serving (default for key, and for serve when it exists: <config-dir>/auth-gateway.clients.json)",
		}),
		models: Flags.string({
			description:
				"For `key create|set`: comma-separated model grants, `provider/id` or `provider/*` (empty grants none; omitted on create allows every served model)",
		}),
		"all-models": Flags.boolean({ description: "For `key set`: drop the model grants and allow every served model" }),
		"cap-usd": Flags.string({
			description: "For `key create|set`: spend cap on input and output together, in US dollars",
		}),
		"input-cap-usd": Flags.string({
			description: "For `key create|set`: spend cap on input (input and cache tokens), in US dollars",
		}),
		"output-cap-usd": Flags.string({ description: "For `key create|set`: spend cap on output, in US dollars" }),
		period: Flags.string({
			description: "For `key create|set`: window the spend caps reset on (UTC; default month)",
			options: [...AUTH_GATEWAY_SPEND_PERIODS],
		}),
		"no-cap": Flags.boolean({ description: "For `key set`: remove every spend cap" }),
		rotate: Flags.boolean({ description: "For `key set`: issue a new token, printed once" }),
		strict: Flags.boolean({
			description:
				"For `check`: additionally probe each credential against its provider's chat-completion endpoint. Slower; consumes a tiny amount of quota per credential.",
		}),
	};

	static get examples(): string[] {
		return [
			`# ${t("cli.commands.auth-gateway.example.serve")}\n  ${APP_NAME} auth-gateway serve`,
			`# ${t("cli.commands.auth-gateway.example.stdio")}\n  echo '{"id":1,"path":"/v1/chat/completions","body":{"model":"@smol","messages":[{"role":"user","content":"hi"}]}}' | ${APP_NAME} auth-gateway stdio`,
			`# ${t("cli.commands.auth-gateway.example.port")}\n  ${APP_NAME} auth-gateway serve --bind=127.0.0.1:4000`,
			`# ${t("cli.commands.auth-gateway.example.trust_proxy")}\n  ${APP_NAME} auth-gateway serve --trust-proxy-headers`,
			`# ${t("cli.commands.auth-gateway.example.token")}\n  ${APP_NAME} auth-gateway token`,
			`# ${t("cli.commands.auth-gateway.example.rotate_token")}\n  ${APP_NAME} auth-gateway token --regenerate`,
			`# ${t("cli.commands.auth-gateway.example.no_auth")}\n  ${APP_NAME} auth-gateway serve --no-auth`,
			`# ${t("cli.commands.auth-gateway.example.clients")}\n  ${APP_NAME} auth-gateway serve --clients=/etc/omp/gateway-clients.json`,
			`# ${t("cli.commands.auth-gateway.example.link")}\n  ${APP_NAME} auth-gateway link`,
			`# ${t("cli.commands.auth-gateway.example.link_host")}\n  ${APP_NAME} auth-gateway link --host=192.168.1.31`,
			`# ${t("cli.commands.auth-gateway.example.status")}\n  ${APP_NAME} auth-gateway status`,
			`# ${t("cli.commands.auth-gateway.example.check")}\n  ${APP_NAME} auth-gateway check`,
			`# ${t("cli.commands.auth-gateway.example.check_json")}\n  ${APP_NAME} auth-gateway check --json`,
			`# ${t("cli.commands.auth-gateway.example.check_strict")}\n  ${APP_NAME} auth-gateway check --strict`,
			`# ${t("cli.commands.auth-gateway.example.key_create")}\n  ${APP_NAME} auth-gateway key create ci --models=anthropic/* --cap-usd=20 --period=week`,
			`# ${t("cli.commands.auth-gateway.example.key_list")}\n  ${APP_NAME} auth-gateway key list`,
			`# ${t("cli.commands.auth-gateway.example.key_set")}\n  ${APP_NAME} auth-gateway key set ci --cap-usd=50`,
			`# ${t("cli.commands.auth-gateway.example.key_sides")}\n  ${APP_NAME} auth-gateway key set ci --input-cap-usd=10 --output-cap-usd=40`,
			`# ${t("cli.commands.auth-gateway.example.key_rotate")}\n  ${APP_NAME} auth-gateway key set ci --rotate`,
			`# ${t("cli.commands.auth-gateway.example.key_revoke")}\n  ${APP_NAME} auth-gateway key revoke ci`,
		];
	}

	async run(): Promise<void> {
		const { args, flags } = await this.parse(AuthGateway);
		if (!args.action) {
			await this.showHelp("auth-gateway", AuthGateway);
			return;
		}
		const cmd: AuthGatewayCommandArgs = {
			action: args.action as AuthGatewayAction,
			keyArgs: { verb: args.verb, name: args.key },
			flags: {
				json: flags.json,
				bind: flags.bind,
				regenerate: flags.regenerate,
				noAuth: flags["no-auth"],
				trustProxyHeaders: flags["trust-proxy-headers"],
				strict: flags.strict,
				clients: flags.clients,
				host: flags.host,
				name: flags.name,
				models: flags.models,
				allModels: flags["all-models"],
				capUsd: flags["cap-usd"],
				inputCapUsd: flags["input-cap-usd"],
				outputCapUsd: flags["output-cap-usd"],
				period: flags.period,
				noCap: flags["no-cap"],
				rotate: flags.rotate,
			},
		};
		await initTheme();
		await runAuthGatewayCommand(cmd);
	}
}
