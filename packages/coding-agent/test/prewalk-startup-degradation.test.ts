import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgPrewalkEnabled, cfgPrewalkExecution } from "@oh-my-pi/pi-coding-agent/session/settings";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

describe("prewalk startup degradation (#6064)", () => {
	const smol = "anthropic/claude-sonnet-4-5";
	const alternate = "openai/gpt-4o";
	const candidates = `${smol},${alternate}`;
	let tempDir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;

	beforeAll(async () => {
		tempDir = await TempDir.create("omp-prewalk-");
		auth = await AuthStorage.create(tempDir.join("auth.db"));
		registry = new ModelRegistry(auth, tempDir.join("models.yml"));
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("openai", "test-key");
	});

	afterAll(async () => {
		auth.close();
		await tempDir.remove();
	});
	afterEach(() => vi.restoreAllMocks());

	function startup(settings: Settings, argv: string[] = []) {
		return buildSessionOptions(parseArgs(argv), [], SessionManager.inMemory(), registry, settings);
	}

	test("missing auth leaves prewalk unarmed instead of aborting startup", async () => {
		const settings = Settings.isolated();
		cfgPrewalkEnabled.set(settings, true);
		settings.setModelRole("smol", smol);
		// A real runner may have an API key in its .env.
		vi.spyOn(registry, "hasConfiguredAuth").mockReturnValue(false);
		expect((await startup(settings)).prewalk).toBeUndefined();
	});

	test.each([
		["default smol role", smol, undefined, [], false, "anthropic", "claude-sonnet-4-5"],
		["explicit prewalk.execution", smol, alternate, [], false, "openai", "gpt-4o"],
		["CLI fallback candidates", smol, undefined, ["--prewalk-into", candidates], true, "openai", "gpt-4o"],
		["configured fallback role", candidates, undefined, [], true, "openai", "gpt-4o"],
		[
			"explicit prewalk on resume",
			smol,
			undefined,
			["--continue", "--prewalk"],
			false,
			"anthropic",
			"claude-sonnet-4-5",
		],
	] as const)("arms prewalk for %s", async (_name, role, into, argv, disableSmol, provider, id) => {
		const settings = Settings.isolated(disableSmol ? { disabledProviders: ["anthropic"] } : {});
		cfgPrewalkEnabled.set(settings, argv[0] !== "--prewalk-into");
		settings.setModelRole("smol", role);
		if (into) cfgPrewalkExecution.set(settings, into);
		expect((await startup(settings, [...argv])).prewalk?.target).toMatchObject({ provider, id });
	});

	test.each(["--continue", "--resume=session.jsonl"])("does not implicitly re-arm prewalk on %s", async flag => {
		const settings = Settings.isolated();
		cfgPrewalkEnabled.set(settings, true);
		settings.setModelRole("smol", smol);
		expect((await startup(settings, [flag])).prewalk).toBeUndefined();
	});

	test("resolves independent crews and discloses them before the first prompt", async () => {
		const planner = getBundledModel("anthropic", "claude-opus-4-6");
		const execution = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!planner || !execution) throw new Error("expected bundled crew models");
		const settings = Settings.isolated({
			"prewalk.enabled": true,
			"prewalk.planner": "anthropic/not-a-model",
			"prewalk.plannerFallbacks": ["@slow:high"],
			"prewalk.execution": "anthropic/not-a-model",
			"prewalk.executionFallbacks": [`${execution.provider}/${execution.id}:low`],
		});
		settings.setModelRole("slow", `${planner.provider}/${planner.id}`);
		const options = await buildSessionOptions(
			parseArgs([]),
			[],
			SessionManager.inMemory(tempDir.path()),
			registry,
			settings,
		);
		const notices: string[] = [];
		const { session } = await createAgentSession({
			...options,
			agentId: `Prewalk-${Snowflake.next()}`,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			model: execution,
			settings,
			authStorage: auth,
			modelRegistry: registry,
			disableExtensionDiscovery: true,
			bindProcessState: false,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			onPrewalkCrew: message => notices.push(message),
		});
		try {
			expect(session.model?.id).toBe(planner.id);
			expect(session.configuredThinkingLevel()).toBe(Effort.High);
			expect(session.getPrewalkState()?.target.id).toBe(execution.id);
			expect(session.getPrewalkState()?.thinkingLevel).toBe(Effort.Low);
			expect(notices).toEqual([
				`Prewalk crew: plan anthropic/${planner.id}:high → execute anthropic/${execution.id}:low.`,
			]);
		} finally {
			await session.dispose();
		}
	});

	test("--prewalk-into overrides execution without changing planner settings or global roles", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("expected bundled model");
		const settings = Settings.isolated({
			"prewalk.planner": "anthropic/claude-opus-4-6:high",
			"prewalk.execution": "anthropic/not-a-model",
		});
		const before = settings.getModelRoles();
		const options = await buildSessionOptions(
			parseArgs(["--prewalk-into", `${model.provider}/${model.id}:low`]),
			[],
			SessionManager.inMemory(tempDir.path()),
			registry,
			settings,
		);
		expect(options.prewalk?.target.id).toBe(model.id);
		expect(options.prewalk?.thinkingLevel).toBe(Effort.Low);
		expect(options.prewalkPlannerPatterns).toEqual(["anthropic/claude-opus-4-6:high"]);
		expect(cfgPrewalkExecution.get(settings)).toBe("anthropic/not-a-model");
		expect(settings.getModelRoles()).toEqual(before);
	});

	test("configured crews remain inactive by default and under --no-prewalk", async () => {
		const settings = Settings.isolated({
			"prewalk.planner": "anthropic/claude-opus-4-6:high",
			"prewalk.execution": "anthropic/claude-sonnet-4-5:low",
		});
		for (const args of [[], ["--no-prewalk"]]) {
			const options = await buildSessionOptions(
				parseArgs(args),
				[],
				SessionManager.inMemory(tempDir.path()),
				registry,
				settings,
			);
			expect(options.prewalk).toBeUndefined();
			expect(options.prewalkPlannerPatterns).toBeUndefined();
		}
	});
});
