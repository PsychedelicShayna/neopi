import { t } from "@oh-my-pi/pi-utils/i18n";
import * as fs from "node:fs/promises";
import { clearSubmittedText } from "./helpers/draft";
import { APP_NAME, errorMessage, formatAge, getAgentDir } from "@oh-my-pi/pi-utils";
import { formatKeyHint } from "../ui/keys/hints";
import { discoverChains } from "../chains/config";
import { discoverMixtures } from "../moa/config";
import { checkMixture } from "../moa/registration";
import { formatMixtureReset, formatMixtureStatus } from "../moa/status";
import { CollabGuestLink } from "../collab/guest";
import type { CollabHost } from "../collab/host";
import { type CollabHostSnapshot, listCollabHosts } from "../collab/registry";
import { entryProvenance } from "../config/entry-provenance";
import { settings } from "../config/settings";
import { parseExportArgs } from "../export/html/args";
import { shareSession } from "../export/share";
import type { InteractiveModeContext } from "../modes/types";
import { feedback } from "../modes/view-model/chrome/status-notice";
import type { AgentSession } from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { extractLastCodeBlock, extractLastCommand, extractLastLink } from "../modes/view-model/overlays/copy-targets";
import { applyBrowserModeChange } from "../tools/browser";
import { sanitizeDisplayWarnings, shortenPath, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { openPath } from "../utils/open";
import { copyToClipboard } from "../utils/clipboard";
import { CollabQrCode } from "../ui/transcript/figures/collab";
import { parseSubcommand, usage } from "./helpers/parse";
import { clearThen, inlineChoice, subcommands, thenClear } from "./helpers/spec-handlers";
import { formatDumpArchiveReport } from "../session/session-dump-format";
import type { SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";
import type { LiveAdvisor } from "../session/session-advisors";

import { cfgBrowserEnabled, cfgBrowserHeadless } from "../tools/browser/settings";
import { cfgShareRedactSecrets, cfgShareServerUrl, cfgShareStore } from "../commands/settings";
import { cfgChainingActive, cfgChainingAuto } from "../chains/settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { commandConsumed } from "./helpers/parse";
import { refreshStatusLine } from "./builtin-modes";
import {
	argumentValues,
	buildDirectoryArgumentCompletions,
	completeArguments,
	completeCurrentArgument,
} from "./builtin-completions";
import { launchMixtureWebEditor } from "./helpers/moa-web";

/** One-block summary of chaining mode, the active chain, and every discovered chain. */
async function formatChainingStatus(cwd: string, sessionDir?: string): Promise<string> {
	const { chains, warnings } = await discoverChains(cwd, getAgentDir(), sessionDir);
	const active = cfgChainingActive.get(settings);
	const lines = [
		t("commands.collaboration.chainingState", {
			state: cfgChainingAuto.get(settings)
				? t("commands.collaboration.chainingEveryPrompt")
				: t("commands.collaboration.chainingSinglePrompt"),
		}),
		t("commands.collaboration.activeChain", { name: active || t("commands.collaboration.noActiveChain") }),
	];
	if (chains.length === 0) {
		lines.push(t("commands.collaboration.noChains"));
	} else {
		lines.push(t("commands.collaboration.chains"));
		for (const chain of chains) {
			const marker = chain.name === active ? "*" : "-";
			const steps = chain.steps.map(step =>
				step.enabled === false ? t("commands.collaboration.chainDisabled", { name: step.name }) : step.name,
			);
			lines.push(`  ${marker} ${chain.name}: ${steps.join(" → ")}`);
		}
	}
	for (const warning of warnings) lines.push(t("commands.collaboration.warning", { warning }));
	return lines.join("\n");
}

/** Apply a /chain verb that does not need the TUI; returns the message, or undefined for an unknown verb. */
async function applyChainingVerb(
	verb: string,
	rest: string,
	cwd: string,
	sessionDir?: string,
): Promise<string | undefined> {
	if (verb === "on") {
		const { chains } = await discoverChains(cwd, getAgentDir(), sessionDir);
		if (chains.length === 0) return t("commands.collaboration.noChainsSetup");
		cfgChainingAuto.set(settings, true);
		const active = cfgChainingActive.get(settings);
		return chains.some(chain => chain.name === active)
			? t("commands.collaboration.chainingOn", { name: active })
			: t("commands.collaboration.chainingChoose");
	}
	if (verb === "off") {
		cfgChainingAuto.set(settings, false);
		return t("commands.collaboration.chainingOff");
	}
	if (verb === "use") {
		const name = rest.trim();
		if (!name) {
			cfgChainingActive.set(settings, "");
			return t("commands.collaboration.chainCleared");
		}
		const { chains } = await discoverChains(cwd, getAgentDir(), sessionDir);
		if (!chains.some(chain => chain.name === name)) {
			return t("commands.collaboration.chainUnknown", {
				name,
				known: chains.map(chain => chain.name).join(", ") || "(none)",
			});
		}
		cfgChainingActive.set(settings, name);
		return t("commands.collaboration.activeChain", { name });
	}
	if (verb === "status") return formatChainingStatus(cwd, sessionDir);
	return undefined;
}

function chainUsage() {
	return t("commands.collaboration.chainUsage");
}

function mixtureUsage() {
	return t("commands.collaboration.moaUsage");
}

async function chainArgumentValues(tail: string, runtime?: TuiSlashCommandRuntime) {
	if (!runtime) return null;
	const { chains } = await discoverChains(
		runtime.ctx.sessionManager.getCwd(),
		getAgentDir(),
		runtime.ctx.session.getSessionDefinitionsDir(),
	);
	return (
		argumentValues(...chains.map(chain => chain.name))(tail)?.map(item => ({
			...item,
			preserveInputOnSubmit: !tail,
		})) ?? null
	);
}

async function mixtureArgumentValues(tail: string, runtime?: TuiSlashCommandRuntime) {
	if (!runtime) return null;
	const { session, sessionManager } = runtime.ctx;
	const { mixtures } = await discoverMixtures(sessionManager.getCwd(), session.getMixtureAgentDir() ?? getAgentDir());
	const values = mixtures
		.map(item => item.definition.name)
		.filter(name => session.getRegisteredMixture(name) && session.modelRegistry.find("mixture", name));
	return argumentValues(...values)(tail);
}

const exportThemeValues = argumentValues("--themes");

function exportArgumentCompletions(prefix: string, runtime?: TuiSlashCommandRuntime) {
	return completeCurrentArgument(prefix, runtime, async (active, _current, previous) => {
		const hasPath = previous.some(value => value !== "--themes");
		const flags = previous.includes("--themes") ? [] : (exportThemeValues(active) ?? []);
		// Export resolves paths against the process cwd and takes only one
		// whitespace-free output path. Suggest directories, not files to overwrite.
		const dirs =
			hasPath || active.startsWith("-") || active.startsWith("~")
				? null
				: await buildDirectoryArgumentCompletions({ cwd: process.cwd() })(active);
		const matches = [
			...flags.map(item => ({ ...item, preserveInputOnSubmit: !active })),
			...(dirs ?? []).filter(item => !/\s/.test(item.value)).map(item => ({ ...item, preserveInputOnSubmit: true })),
		];
		return matches.length ? matches : null;
	});
}

function optionalArgumentCompletions(...values: string[]) {
	const provider = argumentValues(...values);
	return (prefix: string, runtime?: TuiSlashCommandRuntime) =>
		completeArguments(
			prefix,
			runtime,
			active => provider(active)?.map(item => ({ ...item, preserveInputOnSubmit: !active })) ?? null,
		);
}

async function mixtureList(runtime: Pick<SlashCommandRuntime, "session" | "settings" | "cwd">): Promise<string> {
	const agentDir = runtime.session.getMixtureAgentDir() ?? getAgentDir();
	const found = await discoverMixtures(runtime.cwd, agentDir);
	const names = found.mixtures.map(item => item.definition.name);
	const active = runtime.session.model?.api === "mixture" ? runtime.session.model.id : undefined;
	const lines = [t("commands.collaboration.mixtures")];
	for (const item of found.mixtures) {
		const checked = checkMixture(
			item.definition,
			{
				cwd: runtime.cwd,
				agentDir,
				registry: runtime.session.modelRegistry,
				settings: runtime.settings,
			},
			item.preparedPresets,
			names,
		);
		const state = checked.errors[0]?.code ?? "ready";
		lines.push(
			`  ${active === item.definition.name ? "*" : "-"} ${sanitizeDisplayLine(item.definition.name)} (${state})`,
		);
	}
	if (found.mixtures.length === 0) lines.push(t("commands.collaboration.noMixtures"));
	for (const warning of found.warnings)
		lines.push(t("commands.collaboration.warning", { warning: sanitizeDisplayLine(warning) }));
	return lines.join("\n");
}

async function useMixture(runtime: Pick<SlashCommandRuntime, "session">, name: string): Promise<string> {
	if (!name) return mixtureUsage();
	if (!runtime.session.getRegisteredMixture(name))
		return t("commands.collaboration.mixtureNotRegistered", { name: sanitizeDisplayLine(name) });
	const model = runtime.session.modelRegistry.find("mixture", name);
	if (!model) return t("commands.collaboration.mixtureUnavailable", { name: sanitizeDisplayLine(name) });
	await runtime.session.setModel(model);
	return t("commands.collaboration.mixtureSelected", { name: sanitizeDisplayLine(name) });
}

/** Scheme-less display form of a collab browser deep link, OSC 8 linked to it. */
function collabBrowserLink(webLink: string, label?: string): string {
	const display = currentTheme().fg("accent", `\x1b[4m${label ?? webLink.replace(/^https?:\/\//, "")}\x1b[24m`);
	if (/[\x00-\x1f\x7f]/.test(webLink)) return display;
	return `\x1b]8;;${webLink}\x07${display}\x1b]8;;\x07`;
}

function bullet(): string {
	return currentTheme().fg("accent", currentTheme().symbols.symbol("format.bullet"));
}

/** Show the join hint printed by /collab (compact terminal link + clickable browser deep link) and its QR code. */
function showCollabLink(ctx: InteractiveModeContext, host: CollabHost, heading: string, view: boolean): void {
	const theme = currentTheme();
	const link = view ? host.viewLink : host.link;
	const webLink = view ? host.webViewLink : host.webLink;
	const hint = [
		// Keep the URL on the first row: under transcript pressure the status
		// block is clipped to rendered[0], which used to drop the join link.
		`${collabBrowserLink(webLink, "Join in browser")}  ${theme.fg("success", heading)}`,
		` ${bullet()} ${theme.fg("muted", view ? "Watch from another terminal:" : "Join from another terminal:")} ${APP_NAME} join "${link}"`,
		` ${bullet()} ${theme.fg("muted", "or any web browser:")} ${collabBrowserLink(webLink)}`,
		theme.fg(
			"dim",
			view
				? "Anyone with this link can watch the session but cannot prompt the agent."
				: "Anyone with the link can read the session and prompt the agent. Read-only link: /collab view",
		),
	].join("\n");
	ctx.showStatus(hint, { dim: false });
	try {
		ctx.present(() => CollabQrCode({ url: webLink }));
	} catch (err) {
		ctx.showError(t("commands.collaboration.qrFailed", { error: errorMessage(err) }));
	}
}

/** `/collab list` rows: registry strings come from other processes, so each is sanitized and width-bounded. */
function formatCollabHosts(hosts: CollabHostSnapshot[]): string {
	const theme = currentTheme();
	const lines = [theme.fg("success", `${hosts.length} active local Collab host${hosts.length === 1 ? "" : "s"}`)];
	for (const host of hosts) {
		const name = host.sessionName ? sanitizeDisplayLine(host.sessionName) : "";
		const sessionId = sanitizeDisplayLine(host.sessionId);
		const session = truncateToWidth(name ? `${name} (${sessionId})` : sessionId, TRUNCATE_LENGTHS.LONG);
		const guests = host.participants - 1;
		const room = [
			`gen ${host.generation}`,
			host.model ? sanitizeDisplayLine(`${host.model.provider}/${host.model.id}`) : "no model",
			`started ${formatAge(Math.round((Date.now() - host.startedAt) / 1000)) || "just now"}`,
		].join(", ");
		const detail = [
			`pid ${host.pid}`,
			`${guests} guest${guests === 1 ? "" : "s"}`,
			host.access,
			host.relayConnected ? "relay connected" : "relay reconnecting",
			...(host.inputRequired ? ["input required"] : []),
			...(host.busy === null ? [] : [host.busy ? "working" : "idle"]),
			truncateToWidth(sanitizeDisplayLine(shortenPath(host.cwd)), TRUNCATE_LENGTHS.TITLE),
		].join(", ");
		lines.push(
			truncateToWidth(` ${bullet()} ${session} ${theme.fg("muted", `— ${room}`)}`, TRUNCATE_LENGTHS.LINE),
			truncateToWidth(`   ${theme.fg("muted", detail)}`, TRUNCATE_LENGTHS.LINE),
			`   ${theme.fg("dim", `${APP_NAME} collab link ${host.instanceId}${host.access === "view" ? " --view" : ""}`)}`,
		);
	}
	return lines.join("\n");
}

/** `/advisor`, bare/`toggle`/`on`/`off`: apply the switch and return the reply; `warn` receives config warnings. */
async function toggleAdvisor(
	verb: string,
	session: AgentSession,
	warn: (text: string) => Promise<void> | void,
): Promise<string> {
	if (verb === "off" || (verb !== "on" && session.isAdvisorEnabled())) {
		session.setAdvisorEnabled(false);
		return "Advisor disabled.";
	}
	let active: boolean;
	if (session.isAdvisorEnabled()) {
		active = session.setAdvisorEnabled(true);
	} else {
		const { warnings } = await session.reloadAdvisorConfigs();
		active = session.setAdvisorEnabled(true);
		if (warnings.length > 0) await warn(`WATCHDOG.yml: ${sanitizeDisplayWarnings(warnings).join("; ")}`);
	}
	return active ? "Advisor enabled." : "Advisor setting enabled, but no model is assigned to the 'advisor' role.";
}

const ADVISOR_TOGGLES = ["", "toggle", "on", "off"];
const ADVISOR_USAGE = "Usage: /advisor [on|off|status|dump [raw]|configure]";

/** Next `browser.headless` value for a `/browser` argument, or `undefined` for an unknown one. */
function nextBrowserHeadless(arg: string, current: boolean): boolean | undefined {
	if (!arg) return !current;
	if (arg === "headless" || arg === "hidden") return true;
	if (arg === "visible" || arg === "show" || arg === "headful") return false;
}

/** What `/copy <arg>` copies from the conversation, a "nothing to copy" message, or `undefined` for an unknown target. */
function copyTarget(arg: string, ctx: InteractiveModeContext): { text: string; status: string } | string | undefined {
	const messages = ctx.viewSession.messages;
	switch (arg) {
		case "code": {
			const block = extractLastCodeBlock(messages);
			return block ? { text: block.code, status: "Copied code block to clipboard" } : "No code block to copy.";
		}
		case "cmd":
		case "command": {
			const command = extractLastCommand(messages);
			if (!command) return "No command to copy.";
			return {
				text: command.code,
				status: `Copied ${command.kind === "bash" ? "bash command" : "eval code"} to clipboard`,
			};
		}
		case "link":
		case "url": {
			const link = extractLastLink(messages);
			return link ? { text: link.href, status: "Copied link to clipboard" } : "No link to copy.";
		}
	}
}

export const BUILTIN_COLLABORATION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "advisor",
		inline: true,
		icon: "advisor",
		description: "Toggle the advisor (a second model that reviews each turn and injects notes)",
		acpDescription: "Toggle advisor",
		acpInputHint: "[on|off|status|dump [raw]|configure]",
		subcommands: subcommands({
			on: inlineChoice("Enable the advisor"),
			off: inlineChoice("Disable the advisor"),
			status: inlineChoice("Show advisor status"),
			dump: inlineChoice("Copy the advisor's transcript to clipboard", "[raw]"),
			configure: inlineChoice("Open the advisor configuration editor (TUI)"),
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const session = runtime.ctx.viewSession;
			if (!isLocalAgentSession(session)) return undefined;
			const stats = session.getAdvisorStats();
			if (stats.active && stats.advisors.length > 1) return `Advisor: on (${stats.advisors.length} advisors)`;
			if (stats.active && stats.model) return `Advisor: on (${stats.model.provider}/${stats.model.id})`;
			if (stats.configured) return "Advisor: configured, no model";
			return "Advisor: off";
		},
		handle: async (command, runtime) => {
			const { session } = runtime;
			const { verb, rest } = parseSubcommand(command.args);
			if (ADVISOR_TOGGLES.includes(verb)) {
				await runtime.output(await toggleAdvisor(verb, session, text => runtime.output(text)));
			} else if (verb === "status") await runtime.output(session.formatAdvisorStatus());
			else if (verb === "dump") {
				const text = session.formatAdvisorHistoryAsText({ compact: rest.toLowerCase() !== "raw" });
				await runtime.output(text ?? "Advisor is not active for this session.");
			} else if (verb === "configure") {
				await runtime.output(
					"/advisor configure opens an interactive editor and is only available in the interactive TUI.",
				);
			} else return usage(ADVISOR_USAGE, runtime);
		},
		handleTui: thenClear(async (ctx, command) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (ADVISOR_TOGGLES.includes(verb)) {
				const session = ctx.commandSession();
				if (!session) return;
				ctx.showStatus(await toggleAdvisor(verb, session, text => ctx.showWarning(text)));
				ctx.statusLine.refresh();
			} else if (verb === "status") await ctx.handleAdvisorStatusCommand();
			else if (verb === "dump") await ctx.handleAdvisorDumpCommand(rest.toLowerCase() === "raw");
			else if (verb === "configure") ctx.showAdvisorConfigure();
			else ctx.showStatus(ADVISOR_USAGE);
		}),
	},
	{
		name: "chain",
		icon: "advisor",
		get description() {
			return t("commands.collaboration.chainDescription");
		},
		get acpDescription() {
			return t("commands.collaboration.chainAcpDescription");
		},
		acpInputHint: "[on|off|status|use [name]]",
		subcommands: [
			{
				name: "on",
				get description() {
					return t("commands.collaboration.chainOnDescription");
				},
			},
			{
				name: "off",
				get description() {
					return t("commands.collaboration.chainOffDescription");
				},
			},
			{
				name: "status",
				get description() {
					return t("commands.collaboration.chainStatusDescription");
				},
			},
			{
				name: "use",
				get description() {
					return t("commands.collaboration.chainUseDescription");
				},
				usage: "[name]",
				getArgumentCompletions: chainArgumentValues,
			},
		],
		allowArgs: true,
		getTuiAutocompleteDescription: () => {
			const active = cfgChainingActive.get(settings);
			const mode = cfgChainingAuto.get(settings) ? t("commands.modes.stateOn") : t("commands.modes.stateOff");
			return active
				? t("commands.collaboration.chainingActiveState", { state: mode, name: active })
				: t("commands.collaboration.chainingState", { state: mode });
		},
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			const message = await applyChainingVerb(
				verb || "status",
				rest,
				runtime.sessionManager.getCwd(),
				runtime.session.getSessionDefinitionsDir(),
			);
			return message === undefined
				? usage(chainUsage(), runtime)
				: (await runtime.output(message), commandConsumed());
		},
		handleTui: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			clearSubmittedText(runtime);
			const message = await applyChainingVerb(
				verb || "status",
				rest,
				runtime.ctx.sessionManager.getCwd(),
				runtime.ctx.session.getSessionDefinitionsDir(),
			);
			runtime.ctx.showStatus(message ?? chainUsage());
			refreshStatusLine(runtime.ctx);
		},
	},
	{
		name: "moa",
		icon: "advisor",
		get description() {
			return t("commands.collaboration.moaDescription");
		},
		get acpDescription() {
			return t("commands.collaboration.moaAcpDescription");
		},
		acpInputHint: "[list|use <name>|web [project|user]|reset|status]",
		subcommands: [
			{
				name: "web",
				get description() {
					return t("commands.collaboration.moaWebDescription");
				},
				provenance: entryProvenance("commands", "moa web"),
				usage: "[project|user]",
				arguments: [argumentValues("project", "user")],
			},
			{
				name: "list",
				get description() {
					return t("commands.collaboration.moaListDescription");
				},
			},
			{
				name: "use",
				get description() {
					return t("commands.collaboration.moaUseDescription");
				},
				usage: "<name>",
				getArgumentCompletions: mixtureArgumentValues,
			},
			{
				name: "reset",
				get description() {
					return t("commands.collaboration.moaResetDescription");
				},
			},
			{
				name: "status",
				get description() {
					return t("commands.collaboration.moaStatusDescription");
				},
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "reset") {
				await runtime.output(formatMixtureReset(runtime.session.resetMixtureRuns()));
				return commandConsumed();
			}
			if (verb === "status") {
				await runtime.output(formatMixtureStatus(runtime.session.mixtureRuns(), runtime.settings));
				return commandConsumed();
			}
			if (verb === "web") {
				await runtime.output(t("commands.collaboration.moaTuiOnly", { subcommand: verb }));
				return commandConsumed();
			}
			const message =
				!verb || verb === "list"
					? await mixtureList(runtime)
					: verb === "use"
						? await useMixture(runtime, rest.trim())
						: undefined;
			return message === undefined
				? usage(mixtureUsage(), runtime)
				: (await runtime.output(message), commandConsumed());
		},
		handleTui: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			clearSubmittedText(runtime);
			if (verb === "web") {
				const scope = rest.trim() || "project";
				if (scope !== "project" && scope !== "user") {
					runtime.ctx.showStatus(t("commands.collaboration.moaWebUsage"));
					return;
				}
				try {
					runtime.ctx.showStatus(await launchMixtureWebEditor(runtime.ctx, scope));
				} catch (error) {
					runtime.ctx.showError(t("commands.collaboration.mixtureEditorFailed", { error: errorMessage(error) }));
				}
				return;
			}
			if (verb === "reset") {
				runtime.ctx.showStatus(formatMixtureReset(runtime.ctx.session.resetMixtureRuns()));
				return;
			}
			if (verb === "status") {
				runtime.ctx.showStatus(formatMixtureStatus(runtime.ctx.session.mixtureRuns(), runtime.ctx.settings));
				return;
			}
			const shared = {
				session: runtime.ctx.session,
				settings: runtime.ctx.settings,
				cwd: runtime.ctx.sessionManager.getCwd(),
			};
			const message =
				!verb || verb === "list"
					? await mixtureList(shared)
					: verb === "use"
						? await useMixture(shared, rest.trim())
						: mixtureUsage();
			runtime.ctx.showStatus(message);
			refreshStatusLine(runtime.ctx);
		},
	},
	{
		name: "export",
		icon: "export",
		get description() {
			return t("commands.collaboration.exportDescription");
		},
		inlineHint: "[--themes] [path]",
		allowArgs: true,
		getTuiArgumentCompletions: exportArgumentCompletions,
		handle: async (command, runtime) => {
			try {
				const { outputPath, useUserThemes } = parseExportArgs(command.args);
				if (outputPath === "--copy" || outputPath === "clipboard" || outputPath === "copy") {
					return usage(t("commands.collaboration.copyDumpHint"), runtime);
				}
				const filePath = await runtime.session.exportToHtml(outputPath, useUserThemes);
				await runtime.output(`Session exported to: ${filePath}`);
			} catch (err) {
				return usage(t("commands.collaboration.exportFailed", { error: errorMessage(err) }), runtime);
			}
		},
		handleTui: thenClear((ctx, command) => ctx.handleExportCommand(command.text)),
	},
	{
		name: "trace",
		icon: "stats",
		get description() {
			return t("commands.collaboration.traceDescription");
		},
		handle: async (_command, runtime) => {
			const sessionFile = runtime.session.sessionFile;
			if (!sessionFile) {
				await runtime.output("No session file yet — send a message first.");
				return;
			}
			try {
				// Lazy: the stats dashboard (server + sqlite) loads on demand only,
				// matching src/cli/stats-cli.ts, to keep CLI startup fast.
				const { formatStatsDashboardUrl, startServer } = await import("@oh-my-pi/omp-stats");
				const { hostname, port } = await startServer();
				await runtime.output(
					`${formatStatsDashboardUrl(hostname, port)}/#/traces?s=${encodeURIComponent(sessionFile)}`,
				);
			} catch (err) {
				return usage(t("commands.collaboration.traceFailed", { error: errorMessage(err) }), runtime);
			}
		},
		handleTui: thenClear(ctx => ctx.handleTraceCommand()),
	},
	{
		name: "dump",
		icon: "clipboard",
		get description() {
			return t("commands.collaboration.dumpDescription");
		},
		get acpDescription() {
			return t("commands.collaboration.dumpAcpDescription");
		},
		acpInputHint: "[all|anon]",
		subcommands: subcommands({
			all: "Write a zip with the main transcript, LLM request JSON, and one file per subagent",
			anon: "Write a zip of anonymized session JSONL (contents redacted, metadata kept) plus subagents",
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { session } = runtime;
			const { verb } = parseSubcommand(command.args);
			if (verb === "all" || verb === "anon") {
				const archive =
					verb === "all"
						? await session.dumpSessionArchiveToTmpDir()
						: await session.dumpAnonymizedArchiveToTmpDir();
				await runtime.output(archive ? formatDumpArchiveReport(archive).join("\n") : "No messages to dump yet.");
				return;
			}
			if (verb) return usage("Usage: /dump [all|anon]", runtime);
			const text = session.formatSessionAsText();
			if (!text) {
				await runtime.output("No messages to dump yet.");
				return;
			}
			// The sidecar is best-effort; the transcript is output regardless.
			const sidecarPath = await session.dumpLlmRequestToTmpDir().catch(() => undefined);
			const lines = [text];
			if (sidecarPath) {
				lines.push(
					"",
					t("commands.collaboration.llmRequestJson", { path: sidecarPath }),
					t("commands.collaboration.dumpSecrets"),
				);
			}
			await runtime.output(lines.join("\n"));
		},
		handleTui: thenClear(async (ctx, command) => {
			const { verb } = parseSubcommand(command.args);
			if (verb === "all") await ctx.handleDumpAllCommand();
			else if (verb === "anon") await ctx.handleDumpAnonCommand();
			else if (verb) ctx.showStatus("Usage: /dump [all|anon]");
			else await ctx.handleDumpCommand();
		}),
	},
	{
		name: "share",
		icon: "share",
		get description() {
			return t("commands.collaboration.shareDescription");
		},
		handle: async (_command, runtime) => {
			try {
				const result = await shareSession(runtime.sessionManager, {
					serverUrl: cfgShareServerUrl.get(runtime.settings),
					store: cfgShareStore.get(runtime.settings),
					state: runtime.session.state,
					obfuscator: cfgShareRedactSecrets.get(runtime.settings) ? runtime.session.obfuscator : undefined,
				});
				const lines = [t("commands.collaboration.shareUrl", { url: result.url })];
				if (result.gistUrl) lines.push(t("commands.collaboration.gistUrl", { url: result.gistUrl }));
				if (result.truncated) lines.push(t("commands.collaboration.shareTrimmed"));
				await runtime.output(lines.join("\n"));
			} catch (err) {
				return usage(t("commands.collaboration.shareFailed", { error: errorMessage(err) }), runtime);
			}
		},
		handleTui: thenClear(ctx => ctx.handleShareCommand()),
	},
	{
		name: "collab",
		icon: "broadcast",
		get description() {
			return t("commands.collaboration.collabDescription");
		},
		inlineHint: "[start|view|list|stop|status] [relayUrl]",
		subcommands: subcommands({
			view: "Share a read-only link (guests can watch, not prompt)",
			list: `List active local Collab hosts (no links; use \`${APP_NAME} collab link\`)`,
			status: "Show link + participants",
			stop: "Stop sharing",
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const host = runtime.ctx.collabController.host;
			if (host) return `Collab: hosting (${Math.max(0, host.participants.length - 1)} guests)`;
			if (runtime.ctx.collabGuest?.readOnly) return "Collab: read-only guest";
			if (runtime.ctx.collabGuest) return "Collab: guest";
			return "Collab: off";
		},
		handleTui: clearThen(async (ctx, command) => {
			const args = command.args.trim();
			const { verb, rest } = parseSubcommand(args);
			if (verb === "stop") {
				await ctx.collabController.stop("host stopped");
				ctx.showStatus(t("commands.collaboration.collabStopped"));
				return;
			}
			if (verb === "status") {
				const host = ctx.collabController.host;
				if (host) {
					const names = host.participants.map(p =>
						p.role === "host"
							? t("commands.collaboration.participantHost", { name: p.name })
							: p.readOnly
								? t("commands.collaboration.participantView", { name: p.name })
								: p.name,
					);
					const link = host.access === "view" ? host.webViewLink : host.webLink;
					ctx.showStatus(
						t("commands.collaboration.collabStatus", {
							participants: names.join(", "),
							url: collabBrowserLink(link),
						}),
					);
				} else if (ctx.collabGuest) {
					ctx.showStatus(
						`In a collab session as a ${ctx.collabGuest.readOnly ? "read-only " : ""}guest (/leave to exit)`,
					);
				} else {
					ctx.showStatus(t("commands.collaboration.noCollab"));
				}
				return;
			}
			if (verb === "list") {
				// Same registry as `npi collab list`: metadata only, never a link. A
				// link is a deliberate per-host act (`npi collab link <id> [--view]`),
				// so a listing can be shown or logged without granting anything.
				if (rest.trim()) {
					ctx.showError(t("commands.collaboration.collabListUsage", { app: APP_NAME }));
					return;
				}
				let hosts: CollabHostSnapshot[];
				try {
					hosts = await listCollabHosts();
				} catch (err) {
					const message = sanitizeDisplayLine(`Failed to list collab hosts: ${errorMessage(err)}`);
					ctx.showError(truncateToWidth(message, TRUNCATE_LENGTHS.LINE));
					return;
				}
				if (hosts.length === 0) ctx.showStatus("No active Collab hosts");
				else ctx.showStatus(formatCollabHosts(hosts), { dim: false });
				return;
			}
			if (ctx.collabGuest) {
				ctx.showError(t("commands.collaboration.collabAlreadyGuest"));
				return;
			}
			const view = verb === "view";
			const existing = ctx.collabController.host;
			let host: CollabHost;
			try {
				host = await ctx.collabController.start({
					access: view ? "view" : "control",
					relay: verb === "start" || view ? rest : args,
				});
			} catch (err) {
				ctx.showError(t("commands.collaboration.collabStartFailed", { error: errorMessage(err) }));
				return;
			}
			let heading = existing
				? t("commands.collaboration.collabRestarted")
				: t("commands.collaboration.collabStarted");
			if (host === existing)
				heading = view ? t("commands.collaboration.collabViewActive") : t("commands.collaboration.collabActive");
			showCollabLink(ctx, host, heading, view);
		}),
	},
	{
		name: "join",
		icon: "signIn",
		get description() {
			return t("commands.collaboration.joinDescription");
		},
		inlineHint: "<link>",
		allowArgs: true,
		handleTui: clearThen(async (ctx, command) => {
			const link = command.args.trim();
			if (!link) {
				ctx.showError(t("commands.collaboration.joinUsage"));
				return;
			}
			if (ctx.collabGuest) {
				ctx.showError(t("commands.collaboration.alreadyJoined"));
				return;
			}
			try {
				// Stop stale/ending ownership and cancel pending starts, not a live room.
				if (!ctx.collabController.host) await ctx.collabController.stop("joining another session");
				// Recheck after teardown: a concurrent manual start may have won.
				if (ctx.collabController.host) {
					ctx.showError(t("commands.collaboration.stopHosting"));
					return;
				}
				await new CollabGuestLink(ctx).join(link);
			} catch (err) {
				ctx.showError(t("commands.collaboration.joinFailed", { error: errorMessage(err) }));
			}
		}),
	},
	{
		name: "leave",
		icon: "signOut",
		get description() {
			return t("commands.collaboration.leaveDescription");
		},
		getTuiAutocompleteDescription: runtime => {
			if (runtime.ctx.collabController.host) return t("commands.collaboration.leaveHosting");
			if (runtime.ctx.collabGuest) return t("commands.collaboration.leaveGuest");
			return t("commands.collaboration.leaveOutside");
		},
		handleTui: clearThen(async ctx => {
			if (ctx.collabGuest) {
				await ctx.collabGuest.leave("left");
				return;
			}
			const wasHosting = ctx.collabHost !== undefined;
			await ctx.collabController.stop("host stopped");
			ctx.showStatus(wasHosting ? "Collab stopped" : "Not in a collab session");
		}),
	},
	{
		name: "browser",
		icon: "globe",
		get description() {
			return t("commands.collaboration.browserDescription");
		},
		acpInputHint: "[headless|visible]",
		subcommands: subcommands({
			headless: "Switch to headless mode",
			visible: "Switch to visible mode",
		}),
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgBrowserEnabled.get(runtime.ctx.settings)) return t("commands.collaboration.browserDisabled");
			return cfgBrowserHeadless.get(runtime.ctx.settings)
				? t("commands.collaboration.browserHeadless")
				: t("commands.collaboration.browserVisible");
		},
		handle: async (command, runtime) => {
			if (!cfgBrowserEnabled.get(runtime.settings)) {
				return usage("Browser capability is disabled (enable in settings).", runtime);
			}
			const next = nextBrowserHeadless(command.args.toLowerCase(), cfgBrowserHeadless.get(runtime.settings));
			if (next === undefined) return usage("Usage: /browser [headless|visible]", runtime);
			cfgBrowserHeadless.set(runtime.settings, next);
			try {
				await applyBrowserModeChange(next);
			} catch (err) {
				// Setting was already mutated; surface the failure so the
				// user knows the browser is in an inconsistent state.
				await runtime.output(
					t("commands.collaboration.browserModeApplyFailed", {
						mode: next ? "headless" : "visible",
						error: errorMessage(err),
					}),
				);
				return;
			}
			await runtime.output(`Browser mode: ${next ? "headless" : "visible"}`);
		},
		handleTui: thenClear(async (ctx, command) => {
			if (!cfgBrowserEnabled.get(settings)) {
				ctx.showWarning("Browser capability is disabled (enable in settings)");
				return;
			}
			const next = nextBrowserHeadless(command.args.toLowerCase(), cfgBrowserHeadless.get(settings));
			if (next === undefined) {
				ctx.showStatus("Usage: /browser [headless|visible]");
				return;
			}
			cfgBrowserHeadless.set(settings, next);
			try {
				await applyBrowserModeChange(next);
			} catch (error) {
				ctx.showWarning(`Failed to apply the browser mode: ${errorMessage(error)}`);
				return;
			}
			ctx.showStatus(`Browser mode: ${next ? "headless" : "visible"}`);
		}),
	},
	{
		name: "copy",
		icon: "copy",
		get description() {
			return t("commands.collaboration.copyDescription");
		},
		allowArgs: true,
		getTuiArgumentCompletions: optionalArgumentCompletions("code", "cmd", "command", "link", "url"),
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			const arg = command.args.trim().toLowerCase();
			if (!arg) {
				clearSubmittedText(runtime);
				await ctx.showCopySelector();
				return;
			}
			if (arg === "local") {
				// Created first, so the copied path is one to cd into or drop files in.
				const localRoot = ctx.session.localRoot;
				await fs.mkdir(localRoot, { recursive: true });
				await copyToClipboard(localRoot);
				ctx.showStatus(`Copied ${shortenPath(localRoot)} to clipboard`, feedback.receipt);
			} else {
				const target = copyTarget(arg, ctx);
				if (typeof target === "object") {
					await copyToClipboard(target.text);
					ctx.showStatus(target.status, feedback.receipt);
				} else ctx.showStatus(target ?? "Usage: /copy [code|cmd|link|local]");
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "open",
		icon: "globe",
		get description() {
			return t("commands.collaboration.openDescription");
		},
		allowArgs: true,
		handleTui: thenClear((ctx, command) => {
			const arg = command.args.trim().toLowerCase();
			if (arg && arg !== "link" && arg !== "url") {
				ctx.showStatus(
					`Usage: /open [link]  (pick a specific link: /copy, ${formatKeyHint("right")} blocks, ${formatKeyHint("o")})`,
				);
				return;
			}
			const link = extractLastLink(ctx.session.messages);
			if (!link) {
				ctx.showStatus("No link to open.");
				return;
			}
			openPath(link.href);
			ctx.showStatus(`Opening ${link.href}`);
		}),
	},
];
