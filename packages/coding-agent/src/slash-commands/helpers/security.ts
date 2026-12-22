import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { AutocompleteItem } from "../../autocomplete/autocomplete";
import { PRODUCT_NAME, sanitizeText } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import { parseInternalUrl } from "../../internal-urls/parse";
import { SecurityProtocolHandler } from "../../internal-urls/security-protocol";
import validationRequestPrompt from "../../prompts/security/validate-request.md" with { type: "text" };
import { selectSecurityOAuthAccount } from "../../security/auth";
import {
	type CodexSecurityCloudConfiguration,
	CodexSecurityCloudClient,
	pullCodexSecurityCloudResults,
} from "../../security/cloud";
import type { SecurityDispositionStatus } from "../../security/contracts";
import type { SecurityCoordinator, SecurityPreflightInput } from "../../security/coordinator";
import { importCodexSecurityBundle, importSarifFile } from "../../security/importers";
import type { SecurityTargetRequest } from "../../security/preflight";
import { SecurityStore, writeSecurityFileAtomic } from "../../security/store";
import { shortenPath } from "../../utils/render-utils";
import { parseCommandArgs } from "../../utils/command-args";
import type { ParsedSlashCommand, SlashCommandResult, SlashCommandRuntime } from "../types";
import { commandConsumed, parseSubcommand, usage } from "./parse";

import { cfgSecurityEnabled } from "../../tools/settings";

const EXPORT_FORMATS = ["bundle", "sarif", "report"] as const;
const CLOUD_PROVIDER = "openai-codex";
// Only explicit cloud commands populate suggestions. Typing never contacts the provider.
const CLOUD_OPTIONS = new WeakMap<SlashCommandRuntime["session"], Map<number, CodexSecurityCloudConfiguration[]>>();

const DISPOSITIONS: ReadonlySet<SecurityDispositionStatus> = new Set([
	"open",
	"false_positive",
	"accepted_risk",
	"fixed",
	"wont_fix",
]);

async function coordinatorFor(runtime: SlashCommandRuntime): Promise<SecurityCoordinator> {
	// Keep the scanner out of normal slash-command startup and result-only actions.
	const { getSecurityCoordinator } = await import("../../security/coordinator");
	return getSecurityCoordinator({
		cwd: runtime.cwd,
		settings: runtime.settings,
		authStorage: runtime.session.modelRegistry.authStorage,
		modelRegistry: runtime.session.modelRegistry,
		activeModel: runtime.session.model,
		sessionId: runtime.session.sessionId,
		rootSessionId: runtime.session.getSpawnRootSessionId(),
		agentId: runtime.session.getAgentId(),
		asyncJobManager: runtime.session.asyncJobManager,
	});
}

function requireToken(tokens: readonly string[], index: number, flag: string): string {
	const value = tokens[index];
	if (!value || value.startsWith("--")) throw new Error(t("commands.security.flagNeedsValue", { flag }));
	return value;
}

function parsePositiveCredential(value: string): number {
	const credentialId = Number(value);
	if (!Number.isSafeInteger(credentialId) || credentialId < 1)
		throw new Error(t("commands.security.invalidCredential", { id: value }));
	return credentialId;
}

function parsePlanOptions(rest: string): SecurityPreflightInput {
	const tokens = parseCommandArgs(rest);
	const includePaths: string[] = [];
	const excludePaths: string[] = [];
	const knowledgeBasePaths: string[] = [];
	let kind: SecurityTargetRequest["kind"] = "repository";
	let baseRevision: string | undefined;
	let headRevision: string | undefined;
	let outputRoot: string | undefined;
	let archiveExisting = false;
	let credentialId: number | undefined;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		switch (token) {
			case "--path":
				includePaths.push(requireToken(tokens, ++index, token));
				// `--path` scopes the target; it never overrides an explicit --diff/--working-tree selection.
				if (kind === "repository") kind = "scoped_path";
				break;
			case "--exclude":
				excludePaths.push(requireToken(tokens, ++index, token));
				break;
			case "--working-tree":
				kind = "working_tree";
				break;
			case "--diff":
				kind = "ref_diff";
				baseRevision = requireToken(tokens, ++index, token);
				headRevision = requireToken(tokens, ++index, token);
				break;
			case "--knowledge-base":
				knowledgeBasePaths.push(requireToken(tokens, ++index, token));
				break;
			case "--output":
				outputRoot = requireToken(tokens, ++index, token);
				break;
			case "--archive-existing":
				archiveExisting = true;
				break;
			case "--credential":
				credentialId = parsePositiveCredential(requireToken(tokens, ++index, token));
				break;
			default:
				throw new Error(t("commands.security.unknownPlanOption", { option: token }));
		}
	}
	const target: SecurityTargetRequest =
		kind === "ref_diff"
			? { kind, baseRevision: baseRevision ?? "", headRevision: headRevision ?? "", includePaths, excludePaths }
			: { kind, includePaths, excludePaths };
	return { target, knowledgeBasePaths, outputRoot, archiveExisting, credentialId };
}

async function preflight(runtime: SlashCommandRuntime, rest: string, coordinator?: SecurityCoordinator) {
	const input = { ...parsePlanOptions(rest), model: runtime.session.model };
	return (coordinator ?? (await coordinatorFor(runtime))).preflight(input);
}

function scanIdFromInput(value: string): string {
	const trimmed = value.trim();
	const match = trimmed.match(/^security:\/\/scans\/([^/]+)/);
	return match?.[1] ?? trimmed;
}

function findingTarget(value: string): { uri: string; scanId: string; findingId: string } {
	const trimmed = value.trim();
	const uriMatch = trimmed.match(/^security:\/\/scans\/([^/]+)\/findings\/([^/]+)$/);
	if (uriMatch) return { uri: trimmed, scanId: uriMatch[1]!, findingId: uriMatch[2]! };
	const [scanId, findingId] = parseCommandArgs(trimmed);
	if (!scanId || !findingId) throw new Error(t("commands.security.validateUsage"));
	return { uri: `security://scans/${scanId}/findings/${findingId}`, scanId, findingId };
}

async function showResource(runtime: SlashCommandRuntime, rest: string): Promise<undefined> {
	const raw = rest.trim();
	if (!raw) throw new Error(t("commands.security.showUsage"));
	const uri = raw.startsWith("security://") ? raw : `security://scans/${scanIdFromInput(raw)}`;
	const handler = new SecurityProtocolHandler(undefined, () => true);
	const resource = await handler.resolve(parseInternalUrl(uri), { cwd: runtime.cwd });
	await runtime.output(resource.content);
}

async function importResults(runtime: SlashCommandRuntime, rest: string): Promise<undefined> {
	const [source] = parseCommandArgs(rest);
	if (!source) throw new Error(t("commands.security.importUsage"));
	const store = await SecurityStore.openForCwd(runtime.cwd);
	const absolute = path.resolve(runtime.cwd, source);
	const stats = await fs.stat(absolute);
	const bundle = stats.isDirectory()
		? await importCodexSecurityBundle(absolute, { repositoryRoot: store.repositoryRoot })
		: await importSarifFile(absolute, { repositoryRoot: store.repositoryRoot });
	await store.putBundle(bundle);
	await runtime.output(t("commands.security.imported", { count: bundle.findings.length, id: bundle.scan.id }));
}

async function exportResults(runtime: SlashCommandRuntime, rest: string): Promise<undefined> {
	const tokens = parseCommandArgs(rest);
	const scanId = tokens[0];
	if (!scanId) throw new Error(t("commands.security.exportUsage"));
	let outputPath: string | undefined;
	let format: (typeof EXPORT_FORMATS)[number] = "bundle";
	for (let index = 1; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token === "--output") outputPath = requireToken(tokens, ++index, token);
		else if (token === "--format") {
			const value = requireToken(tokens, ++index, token);
			const selected = EXPORT_FORMATS.find(candidate => candidate === value);
			if (!selected) throw new Error(t("commands.security.unknownExportFormat", { format: value }));
			format = selected;
		} else throw new Error(t("commands.security.unknownExportOption", { option: token }));
	}
	if (!outputPath) throw new Error(t("commands.security.outputRequired"));
	const store = await SecurityStore.openForCwd(runtime.cwd);
	const bundle = await store.getBundle(scanIdFromInput(scanId));
	if (!bundle) throw new Error(t("commands.security.unknownScan", { id: scanId }));
	let content: string;
	if (format === "sarif") {
		if (!bundle.sarif) throw new Error(t("commands.security.sarifUnavailable", { id: scanId }));
		content = `${JSON.stringify(bundle.sarif, null, 2)}\n`;
	} else if (format === "report") {
		if (bundle.report === undefined) throw new Error(t("commands.security.reportUnavailable", { id: scanId }));
		content = bundle.report;
	} else {
		content = `${JSON.stringify(bundle, null, 2)}\n`;
	}
	const absolute = path.resolve(runtime.cwd, outputPath);
	await writeSecurityFileAtomic(absolute, content, { hardenParent: false });
	await runtime.output(t("commands.security.exported", { id: scanId, path: shortenPath(absolute) }));
}

interface CloudCliOptions {
	credentialId?: number;
	configurationId?: string;
	repositoryId?: string;
	repositoryUrl?: string;
	environmentId?: string;
	lookbackDays?: number | "all";
}

function parseCloudOptions(rest: string, subcommand: string): CloudCliOptions {
	const tokens = parseCommandArgs(rest);
	const options: CloudCliOptions = {};
	let positionalConsumed = false;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		switch (token) {
			case "--credential":
				options.credentialId = parsePositiveCredential(requireToken(tokens, ++index, token));
				break;
			case "--repo-id":
				options.repositoryId = requireToken(tokens, ++index, token);
				break;
			case "--repo-url":
				options.repositoryUrl = requireToken(tokens, ++index, token);
				break;
			case "--environment":
				options.environmentId = requireToken(tokens, ++index, token);
				break;
			case "--lookback": {
				const value = requireToken(tokens, ++index, token);
				if (value === "all") {
					options.lookbackDays = value;
					break;
				}
				const days = Number(value);
				if (!Number.isSafeInteger(days) || days < 1)
					throw new Error(t("commands.security.invalidLookback", { value }));
				options.lookbackDays = days;
				break;
			}
			default:
				if (!token.startsWith("--") && !positionalConsumed && (subcommand === "status" || subcommand === "pull")) {
					options.configurationId = token;
					positionalConsumed = true;
					break;
				}
				throw new Error(t("commands.security.unknownCloudOption", { option: token }));
		}
	}
	return options;
}

function cloudConfigurationsFor(session: SlashCommandRuntime["session"]) {
	let configurations = CLOUD_OPTIONS.get(session);
	if (!configurations) {
		configurations = new Map();
		CLOUD_OPTIONS.set(session, configurations);
	}
	return configurations;
}

async function handleCloudCommand(runtime: SlashCommandRuntime, rest: string): Promise<undefined> {
	const { verb, rest: optionsText } = parseSubcommand(rest);
	const subcommand = verb || "scans";
	const options = parseCloudOptions(optionsText, subcommand);
	const authStorage = runtime.session.modelRegistry.authStorage;
	const account = selectSecurityOAuthAccount(
		authStorage,
		CLOUD_PROVIDER,
		options.credentialId,
		runtime.session.sessionId,
	);
	const client = new CodexSecurityCloudClient({ authStorage, account });
	switch (subcommand) {
		case "scans": {
			const configurations = await client.listAllConfigurations();
			cloudConfigurationsFor(runtime.session).set(account.credentialId, configurations);
			await runtime.output(
				configurations.length === 0
					? t("commands.security.noCloudScans")
					: configurations
							.map(item =>
								[
									item.id,
									item.state ?? t("commands.security.unknown"),
									item.currentStep ?? t("commands.security.unknown"),
									`repo=${item.repositoryId}`,
									`environment=${item.environmentId}`,
									item.repositoryUrl,
									item.remainingScans === undefined
										? ""
										: t("commands.security.scansRemaining", { count: item.remainingScans }),
								]
									.filter(Boolean)
									.join(" "),
							)
							.join("\n"),
			);
			return;
		}
		case "start": {
			if (!options.repositoryId || !options.repositoryUrl || !options.environmentId) {
				throw new Error(t("commands.security.cloudStartUsage"));
			}
			const configuration = await client.startScan({
				repositoryId: options.repositoryId,
				repositoryUrl: options.repositoryUrl,
				environmentId: options.environmentId,
				lookbackDays: options.lookbackDays,
			});
			const cache = cloudConfigurationsFor(runtime.session);
			const existing = cache.get(account.credentialId) ?? [];
			cache.set(account.credentialId, [configuration, ...existing.filter(item => item.id !== configuration.id)]);
			await runtime.output(
				t("commands.security.cloudStarted", { id: configuration.id, repository: configuration.repositoryUrl }),
			);
			return;
		}
		case "status": {
			if (!options.configurationId) throw new Error(t("commands.security.cloudStatusUsage"));
			await runtime.output(JSON.stringify(await client.getStats(options.configurationId), null, 2));
			return;
		}
		case "pull": {
			if (!options.configurationId) throw new Error(t("commands.security.cloudPullUsage"));
			const store = await SecurityStore.openForCwd(runtime.cwd);
			const bundle = await pullCodexSecurityCloudResults({
				client,
				configurationId: options.configurationId,
				store,
			});
			await runtime.output(
				t("commands.security.cloudImported", { count: bundle.findings.length, id: bundle.scan.id }),
			);
			return;
		}
		default:
			throw new Error(t("commands.security.cloudUsage"));
	}
}

async function updateDisposition(runtime: SlashCommandRuntime, rest: string): Promise<undefined> {
	const [scanId, findingId, status, ...rationaleParts] = parseCommandArgs(rest);
	if (!scanId || !findingId || !status) {
		throw new Error(t("commands.security.dispositionUsage"));
	}
	if (!DISPOSITIONS.has(status as SecurityDispositionStatus))
		throw new Error(t("commands.security.unknownDisposition", { status }));
	const rationale = rationaleParts.join(" ").trim();
	if (status !== "open" && !rationale) throw new Error(t("commands.security.rationaleRequired", { status }));
	const store = await SecurityStore.openForCwd(runtime.cwd);
	const finding = await store.updateDisposition(scanId, findingId, {
		status: status as SecurityDispositionStatus,
		rationale: rationale || undefined,
		updatedAt: new Date().toISOString(),
		actor: "operator",
	});
	await runtime.output(
		t("commands.security.dispositionChanged", { id: finding.id, status: finding.disposition.status }),
	);
}

/** `/security <subcommand>`; failures are reported as `Security: <error>`. */
async function runSecurityCommand(
	verb: string,
	rest: string,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	const openStore = () => SecurityStore.openForCwd(runtime.cwd);
	switch (verb || "scans") {
		case "plan": {
			const plan = await preflight(runtime, rest);
			await runtime.output(`Security plan ${plan.id} is ready. Fingerprint: ${plan.fingerprint}.`);
			return;
		}
		case "scan": {
			const coordinator = await coordinatorFor(runtime);
			const target = rest.trim();
			const planId = target.startsWith("secplan_") ? target : (await preflight(runtime, rest, coordinator)).id;
			const operation = await coordinator.start({ planId });
			await runtime.output(`Security scan ${operation.scanId} started as ${operation.operationId}.`);
			return;
		}
		case "status": {
			const coordinator = await coordinatorFor(runtime);
			const operationId = rest.trim();
			if (!operationId) {
				await runtime.output(JSON.stringify(await coordinator.listOperations(), null, 2));
				return;
			}
			const operation = await coordinator.status(operationId);
			if (!operation) throw new Error(`Unknown security operation: ${operationId}`);
			await runtime.output(JSON.stringify(operation, null, 2));
			return;
		}
		case "cancel": {
			const operationId = rest.trim();
			if (!operationId) throw new Error("cancel requires an operation id");
			const coordinator = await coordinatorFor(runtime);
			await runtime.output(
				(await coordinator.cancel(operationId))
					? `Cancellation requested for ${operationId}.`
					: `No cancellable security operation ${operationId}.`,
			);
			return;
		}
		case "scans": {
			const scans = await (await openStore()).listScans();
			await runtime.output(
				scans.length === 0
					? "No security scans are stored for this project."
					: scans
							.map(scan => `${scan.id} ${scan.status} ${scan.findingCount} finding(s) ${scan.producer.name}`)
							.join("\n"),
			);
			return;
		}
		case "show":
			return showResource(runtime, rest);
		case "import":
			return importResults(runtime, rest);
		case "export":
			return exportResults(runtime, rest);
		case "validate": {
			const { uri, scanId, findingId } = findingTarget(rest);
			const prompt = renderPromptAsset(
				"security/validate-request.md",
				validationRequestPrompt,
				{ findingUri: uri, scanId, findingId },
				{ cwd: runtime.cwd },
			);
			return { prompt: prompt.trim() };
		}
		case "compare": {
			const [beforeScanId, afterScanId] = parseCommandArgs(rest);
			if (!beforeScanId || !afterScanId) throw new Error("compare requires <before-scan-id> <after-scan-id>");
			await runtime.output(JSON.stringify(await (await openStore()).compare(beforeScanId, afterScanId), null, 2));
			return;
		}
		case "cloud":
			return handleCloudCommand(runtime, rest);
		case "disposition":
			return updateDisposition(runtime, rest);
		default:
			return usage(
				"Usage: /security <plan|scan|status|cancel|scans|cloud|show|import|export|validate|compare|disposition>",
				runtime,
			);
	}
}

export async function handleSecurityCommand(
	command: ParsedSlashCommand,
	runtime: SlashCommandRuntime,
): Promise<SlashCommandResult> {
	if (!cfgSecurityEnabled.get(runtime.settings)) {
		return usage(t("commands.security.disabled"), runtime);
	}
	const { verb, rest } = parseSubcommand(command.args);
	try {
		return (await runSecurityCommand(verb, rest, runtime)) ?? commandConsumed();
	} catch (error) {
		await runtime.output(t("commands.security.error", { error: errorMessage(error) }));
		return commandConsumed();
	}
}
