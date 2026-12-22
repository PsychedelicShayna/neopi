import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ResetCreditAccountStatus, ResetCreditTarget, UsageReport } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { createAcpExtensionUiContext } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CodexAutoRedeemCoordinator,
	createCodexAutoRedeemCoordinator,
} from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getProjectAgentDir, logger, TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection, CreateElicitationRequest, CreateElicitationResponse } from "@oh-my-pi/pi-utils/acp";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { getTestModel } from "./helpers/model-fixtures";

const EMAIL = "user@example.com";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CODEX_USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';

interface CodexAccount {
	accountId: string;
	credentialId: number;
	weeklyUsed: number;
	limitReached: boolean;
	creditExpiresInMs: number;
}

function codexReport(account: CodexAccount): UsageReport {
	const now = Date.now();
	const scope = { provider: "openai-codex", accountId: account.accountId };
	return {
		provider: "openai-codex",
		fetchedAt: now,
		limits: [
			{
				id: "openai-codex:primary",
				label: "5 Hour",
				scope,
				window: { id: "5h", label: "5 Hour", resetsAt: now + 2 * HOUR },
				amount: { usedFraction: 0.1, unit: "percent" },
			},
			{
				id: "openai-codex:secondary",
				label: "Weekly",
				scope,
				window: { id: "7d", label: "Weekly", resetsAt: now + 3 * 24 * HOUR },
				amount: { usedFraction: account.weeklyUsed, unit: "percent" },
			},
		],
		metadata: { accountId: account.accountId, email: EMAIL, limitReached: account.limitReached },
	};
}

function liveCreditStatus(account: CodexAccount, active: boolean): ResetCreditAccountStatus {
	return {
		provider: "openai-codex",
		credentialId: account.credentialId,
		accountId: account.accountId,
		email: EMAIL,
		active,
		availableCount: 1,
		credits: [
			{
				id: `credit-${account.credentialId}`,
				status: "available",
				expiresAt: new Date(Date.now() + account.creditExpiresInMs).toISOString(),
			},
		],
	};
}

describe("Codex saved-reset consent", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessions: AgentSession[];
	let managers: SessionManager[];
	let tempDir: TempDir;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	});

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		sessions = [];
		managers = [];
		tempDir = TempDir.createSync("@pi-codex-reset-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0).reverse()) {
			await session.dispose();
		}
		for (const manager of managers.splice(0).reverse()) {
			await manager.close();
		}
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
	});

	function buildSession(options: {
		accounts: CodexAccount[];
		streamErrorFirst?: boolean;
		settings?: Settings;
		/** Builds the session the way ACP does for a client with or without form elicitation. */
		acpForm?: boolean;
	}): {
		session: AgentSession;
		coordinator: CodexAutoRedeemCoordinator;
		targets: ResetCreditTarget[];
		notices: string[];
	} {
		const model = getTestModel("openai-codex", candidate => !candidate.id.includes("-spark"));
		const [active] = options.accounts;
		authStorage.keys.setRuntime("openai-codex", "test-key");
		vi.spyOn(authStorage.oauth, "identity").mockReturnValue({ accountId: active.accountId, email: EMAIL });
		vi.spyOn(authStorage.usage, "reports").mockImplementation(async () => options.accounts.map(codexReport));
		vi.spyOn(authStorage.resets, "list").mockImplementation(async () =>
			options.accounts.map(account => liveCreditStatus(account, account === active)),
		);
		const targets: ResetCreditTarget[] = [];
		vi.spyOn(authStorage.resets, "redeem").mockImplementation(async request => {
			targets.push(request.target);
			return { ok: true, code: "reset", provider: "openai-codex", email: EMAIL, creditId: "credit" };
		});

		const mock = createMockModel();
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (requestedModel, context, streamOptions) => {
				calls++;
				if (options.streamErrorFirst && calls === 1) mock.push({ throw: CODEX_USAGE_LIMIT_ERROR });
				else mock.push({ content: ["recovered after reset redemption"], stopReason: "stop" });
				return mock.stream(requestedModel, context, streamOptions);
			},
		});
		const settings =
			options.settings ??
			Settings.isolated({
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
			});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const sessionManager = SessionManager.inMemory();
		managers.push(sessionManager);
		const coordinator = createCodexAutoRedeemCoordinator();
		coordinator.resetLockPath = `${tempDir.path()}/agent.db`;
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			codexResetCoordinator: coordinator,
			extensionRunner:
				options.acpForm === undefined
					? undefined
					: new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry),
			interactivePrompts: options.acpForm,
		});
		sessions.push(session);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		return { session, coordinator, targets, notices };
	}

	/** Initializes extensions with ACP's elicitation-bridged UI context, installed whether or not the client can show forms. */
	async function attachAcpClient(session: AgentSession, form: boolean, answer?: "Yes"): Promise<string[]> {
		const elicitations: string[] = [];
		const connection = {
			unstable_createElicitation: async (request: CreateElicitationRequest): Promise<CreateElicitationResponse> => {
				elicitations.push(request.message);
				return answer ? { action: "accept", content: { value: answer } } : { action: "decline" };
			},
		} as unknown as AgentSideConnection;
		await initializeExtensions(session, {
			mode: "rpc",
			reportSendError: () => {},
			reportRuntimeError: () => {},
			uiContext: createAcpExtensionUiContext(
				connection,
				() => session.sessionId,
				form ? { elicitation: { form: {} } } : {},
			),
		});
		return elicitations;
	}

	describe.each(["blocked account", "expiry sweep"] as const)("%s", trigger => {
		it.each([
			{ consent: "project only", project: "yes", global: undefined, answer: undefined, spends: 0 },
			{ consent: "global", project: "no", global: "yes", answer: undefined, spends: 1 },
			{ consent: "interactive", project: "yes", global: undefined, answer: "Yes" as const, spends: 1 },
		])("honours $consent consent at the correct scope", async ({ project, global, answer, spends }) => {
			const cwd = tempDir.join("project");
			const agentDir = tempDir.join("profile");
			await Bun.write(`${getProjectAgentDir(cwd)}/config.yml`, `codexResets:\n  autoRedeemWeekly: ${project}\n`);
			if (global) await Bun.write(`${agentDir}/config.yml`, `codexResets:\n  autoRedeemWeekly: ${global}\n`);
			const warnings = vi.spyOn(logger, "warn");
			const settings = await Settings.loadReadOnly({
				cwd,
				agentDir,
				overrides: {
					"compaction.enabled": false,
					"retry.baseDelayMs": 5,
					"retry.maxDelayMs": 100,
					"retry.maxRetries": 1,
				},
			});
			const blocked = trigger === "blocked account";
			const { session, coordinator, targets, notices } = buildSession({
				accounts: [
					{
						accountId: "acct-a",
						credentialId: 1,
						weeklyUsed: blocked ? 1 : 0.8,
						limitReached: blocked,
						creditExpiresInMs: blocked ? 24 * HOUR : 4 * MINUTE,
					},
				],
				settings,
				streamErrorFirst: blocked,
				acpForm: answer ? true : undefined,
			});
			const elicitations = answer ? await attachAcpClient(session, true, answer) : [];

			if (blocked) {
				mockSchedulerWaitWithClock();
				await session.prompt("trigger a codex usage limit");
				await session.waitForIdle();
			} else {
				await session.fetchUsageReports();
				expect(coordinator.sweepPromise).toBeDefined();
				await coordinator.sweepPromise;
			}

			expect(targets).toHaveLength(spends);
			if (answer) {
				expect(elicitations).toEqual([expect.stringContaining("Spend a saved Codex rate-limit reset?")]);
				expect(settings.getGlobalSettings()).toMatchObject({ codexResets: { autoRedeemWeekly: "yes" } });
			} else if (!global) {
				expect(notices).toContainEqual(
					expect.stringContaining("auto-redeem is unset and no prompt UI is available"),
				);
			}
			expect(
				warnings.mock.calls.filter(
					([message]) => message === "Settings: ignoring global-only keys in project settings",
				),
			).toHaveLength(1);
		});
	});

	it.each([4 * MINUTE, 6 * HOUR])(
		"never spends a reset expiring in %i ms without a prompt UI while auto-redeem is unset",
		async creditExpiresInMs => {
			const account = { accountId: "acct-a", credentialId: 1, weeklyUsed: 1, limitReached: true, creditExpiresInMs };
			const { session, targets, notices } = buildSession({ accounts: [account], streamErrorFirst: true });
			mockSchedulerWaitWithClock();

			await session.prompt("trigger a codex usage limit");
			await session.waitForIdle();

			expect(targets).toEqual([]);
			expect(notices).toContainEqual(expect.stringContaining("auto-redeem is unset and no prompt UI is available"));
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		},
	);

	it("never spends for an ACP client without form elicitation while auto-redeem is unset", async () => {
		const account = {
			accountId: "acct-a",
			credentialId: 1,
			weeklyUsed: 1,
			limitReached: true,
			creditExpiresInMs: 4 * MINUTE,
		};
		const { session, targets, notices } = buildSession({
			accounts: [account],
			streamErrorFirst: true,
			acpForm: false,
		});
		const elicitations = await attachAcpClient(session, false);
		mockSchedulerWaitWithClock();

		await session.prompt("trigger a codex usage limit");
		await session.waitForIdle();

		// Extensions keep ACP's UI context; only the consent prompt knows it cannot reach anyone.
		expect(session.extensionRunner?.hasUI()).toBe(true);
		expect(elicitations).toEqual([]);
		expect(targets).toEqual([]);
		expect(notices).toContainEqual(expect.stringContaining("auto-redeem is unset and no prompt UI is available"));
	});

	it("still asks an ACP client with form elicitation about a reset about to expire", async () => {
		const account = {
			accountId: "acct-a",
			credentialId: 1,
			weeklyUsed: 1,
			limitReached: true,
			creditExpiresInMs: 4 * MINUTE,
		};
		const { session, targets } = buildSession({ accounts: [account], streamErrorFirst: true, acpForm: true });
		const elicitations = await attachAcpClient(session, true);
		mockSchedulerWaitWithClock();

		await session.prompt("trigger a codex usage limit");
		await session.waitForIdle();

		expect(elicitations).toEqual([expect.stringContaining("Spend a saved Codex rate-limit reset?")]);
		expect(targets).toEqual([]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});
});
