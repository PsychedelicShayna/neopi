import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { EffortSelection } from "@oh-my-pi/pi-coding-agent/config/effort-policy";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { cfgModelsDefaultScope, cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { type RawSettings, Settings, type SettingsScope } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { cfgRoleSettings } from "@oh-my-pi/pi-coding-agent/config/role-settings";
import { cfgCompactionThresholdTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import * as factEditorModule from "@oh-my-pi/pi-coding-agent/modes/components/model-fact-editor";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Component } from "@oh-my-pi/pi-tui";
import * as modelHubModule from "@oh-my-pi/pi-tui/overlays/model-hub";
import * as modelPickerModule from "@oh-my-pi/pi-tui/overlays/model-picker";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { AUTO_THINKING } from "@oh-my-pi/pi-tui/thinking";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../../helpers/settings-test-state";

const model = (id: string) => getBundledModel("anthropic", id) as Model;

// Writes made through the model hub and the session-only picker, driven through the controller's real callbacks.
describe("SelectorController model selector writes", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let state: SettingsTestState | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-selector-model-writes-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
		state = undefined;
		await session?.dispose();
		session = undefined;
		authStorage.close();
		AgentStorage.close();
		// SQLite keeps agent.db open until GC finalizes its statements; Windows cannot delete an open file.
		Bun.gc(true);
		tempDir.removeSync();
	});

	function start(
		settings: Settings,
		initial: Model,
		scope?: Pick<AgentSessionConfig, "scopedModels" | "scopedModelsFromSettings">,
	) {
		let overlay: Component | undefined;
		const live = new AgentSession({
			agent: new Agent({ initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(authStorage, undefined, { settings }),
			obfuscator: new SecretObfuscator([]),
			...scope,
		});
		session = live;
		const showError = vi.fn();
		const controller = new SelectorController(
			createInteractiveModeContext({
				session: live,
				settings,
				ui: {
					showOverlay: component => {
						overlay = component;
						return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
					},
				},
				keybindings: { getKeys: () => [], getDisplayString: () => "" },
				showError,
			}),
		);
		return { controller, showError, getOverlay: () => overlay };
	}

	function openModelHub(controller: SelectorController, scope?: SettingsScope): modelHubModule.ModelHubCallbacks {
		let callbacks: modelHubModule.ModelHubCallbacks | undefined;
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			return { refreshAfterExternalMutation: () => {}, dispose: () => {} };
		} as never);
		controller.showModelSelector({ scope });
		if (!callbacks) throw new Error("model hub was not opened");
		return callbacks;
	}

	it.each(["global", "project", "session"] as const)(
		"keeps %s default assignments below higher scopes",
		async scope => {
			const settings = Settings.isolated();
			for (const layer of ["global", "project", "session"] as const) {
				settings.setRoleModelAndEffort("default", "anthropic/claude-opus-4-5", undefined, layer);
			}
			const { controller, showError } = start(settings, model("claude-opus-4-5"));
			const hub = openModelHub(controller, scope);
			expect(
				await hub.onAssign(model("claude-sonnet-4-5"), "default", undefined, "anthropic/claude-sonnet-4-5", scope),
			).toBe(true);
			expect(showError).not.toHaveBeenCalled();
			expect(settings.getModelRoleScopeDetails("default", scope)[scope]).toBe("anthropic/claude-sonnet-4-5");
			expect(settings.getModelRoleProvenance("default")).toBe("session");
			expect(session?.model?.id).toBe(scope === "session" ? "claude-sonnet-4-5" : "claude-opus-4-5");
		},
	);

	it.each(["global", "project", "session"] as const)("edits and clears only the %s role token budget", scope => {
		const settings = Settings.isolated();
		for (const layer of ["global", "project", "session"] as const) {
			settings.writeScopeValue(cfgRoleSettings, { default: { "compaction.thresholdTokens": 120000 } }, layer);
		}
		const { controller, showError } = start(settings, model("claude-opus-4-5"));
		const hub = openModelHub(controller, scope);
		expect(hub.onRoleTokenBudgetChange?.("default", 64000)).toBe(true);
		for (const layer of ["global", "project", "session"] as const) {
			expect(settings.readScopeValue(cfgRoleSettings, layer)).toEqual({
				default: { "compaction.thresholdTokens": layer === scope ? 64000 : 120000 },
			});
		}
		expect(settings.getRoleSetting("default", cfgCompactionThresholdTokens)).toBe(
			scope === "session" ? 64000 : 120000,
		);
		expect(hub.onRoleTokenBudgetChange?.("default", undefined)).toBe(true);
		expect(settings.readScopeValue(cfgRoleSettings, scope)).toEqual({
			default: { "compaction.thresholdTokens": null },
		});
		expect(showError).not.toHaveBeenCalled();
	});

	it("cycles /roles through all scopes and writes to the selected layer", async () => {
		await initTheme(false);
		const settings = await Settings.init({ inMemory: true });
		for (const [scope, budget] of [
			["global", 96000],
			["project", 120000],
			["session", 144000],
		] as const) {
			settings.writeScopeValue(cfgRoleSettings, { default: { "compaction.thresholdTokens": budget } }, scope);
		}
		settings.setRoleModelAndEffort("smol", "anthropic/claude-opus-4-5", undefined, "global");
		settings.setRoleModelAndEffort("smol", "anthropic/claude-sonnet-4-5", undefined, "project");
		settings.setRoleModelAndEffort("smol", "anthropic/claude-opus-4-5", undefined, "session");
		const { controller, showError, getOverlay } = start(settings, model("claude-opus-4-5"));
		controller.showModelSelector({ scope: "global" });
		const hub = getOverlay();
		if (!(hub instanceof modelHubModule.ModelHubComponent)) throw new Error("model hub was not opened");
		try {
			const render = () => Bun.stripANSI(hub.render(220).join("\n"));
			for (const key of ["\x1b[A", "\r"]) hub.handleInput(key);
			expect(render()).toContain("Ctrl+S cycle scope");
			expect(render()).toContain("budget 96,000");

			hub.handleInput("\x13");
			expect(render()).toContain("budget 120,000");
			expect(render()).toMatch(/Smol[^\n]*anthropic\/claude-sonnet-4-5/i);
			hub.handleInput("b");
			hub.handleInput("\x13");
			expect(render()).toContain("Models · project");
			for (const key of ["\x01", "\x0b", ..."64000", "\r"]) hub.handleInput(key);
			expect(render()).toContain("budget 64,000");
			for (const key of ["\x1b[B", "x"]) hub.handleInput(key);
			expect(settings.getGlobalModelRole("smol")).toBe("anthropic/claude-opus-4-5");
			expect(settings.getProjectModelRole("smol")).toBeUndefined();
			expect(settings.getSessionModelRole("smol")).toBe("anthropic/claude-opus-4-5");

			hub.handleInput("\x13");
			expect(render()).toContain("budget 144,000");
			hub.handleNativeEvent({ type: "action", key: "", act: "cycleScope", mods: [] });
			expect(render()).toContain("budget 96,000");
			expect(settings.readScopeValue(cfgRoleSettings, "global")).toEqual({
				default: { "compaction.thresholdTokens": 96000 },
			});
			expect(settings.readScopeValue(cfgRoleSettings, "project")).toEqual({
				default: { "compaction.thresholdTokens": 64000 },
			});
			expect(settings.readScopeValue(cfgRoleSettings, "session")).toEqual({
				default: { "compaction.thresholdTokens": 144000 },
			});
			expect(showError).not.toHaveBeenCalled();
		} finally {
			hub.dispose();
		}
	});

	it("default session picker changes the live model without changing saved defaults or roles", async () => {
		const agentDir = tempDir.join("agent");
		const configPath = path.join(agentDir, "config.yml");
		const original = YAML.stringify({
			modelRoles: { default: "anthropic/claude-opus-4-5", smol: "anthropic/claude-sonnet-4-5" },
		});
		await Bun.write(configPath, original);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-opus-4-5"));
		let callbacks: modelHubModule.ModelHubCallbacks | undefined;
		let options: modelHubModule.ModelHubOptions | undefined;
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			options = args[5] as modelHubModule.ModelHubOptions;
			return { refreshAfterExternalMutation: () => {}, dispose: () => {} };
		} as never);
		controller.showModelSelector({ temporaryOnly: true });
		expect(options?.sessionOnly).toBe(true);
		expect(options?.pinnedProviders).toEqual([]);
		expect(callbacks?.onEditFacts).toBeUndefined();
		expect(await callbacks?.onPick?.(model("claude-sonnet-4-5"), "anthropic/claude-sonnet-4-5")).toBe(true);
		await settings.flush();
		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe("claude-sonnet-4-5");
		expect(settings.getModelRole("default")).toBe("anthropic/claude-opus-4-5");
		expect(settings.getModelRole("smol")).toBe("anthropic/claude-sonnet-4-5");
		expect(await Bun.file(configPath).text()).toBe(original);
	});

	it("opens the fact editor from full models and saves facts without changing role assignments", async () => {
		const agentDir = tempDir.join("agent");
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const initial = model("claude-sonnet-4-5");
		settings.setModelRole("default", `anthropic/${initial.id}`);
		const { controller } = start(settings, initial);
		let options: factEditorModule.ModelFactEditorOptions | undefined;
		vi.spyOn(factEditorModule, "ModelFactEditorComponent").mockImplementation(function (
			value: factEditorModule.ModelFactEditorOptions,
		) {
			options = value;
			return { dispose: () => {} };
		} as never);
		if (!session) throw new Error("session missing");
		const refresh = vi.spyOn(session, "refreshModelFacts").mockResolvedValue();
		openModelHub(controller).onEditFacts?.("anthropic", initial);
		if (!options) throw new Error("fact editor was not opened");
		expect(options.provider).toBe("anthropic");
		expect(options.modelId).toBe(initial.id);
		await options.onSave({
			enabled: true,
			sources: ["extension-only"],
			overrides: { [`anthropic/${initial.id}`]: { contextWindow: 96_000 } },
		});
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(settings.getModelRole("default")).toBe(`anthropic/${initial.id}`);
		const saved = YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text()) as RawSettings;
		expect(saved.modelFacts).toEqual({
			enabled: true,
			sources: ["extension-only"],
			overrides: { [`anthropic/${initial.id}`]: { contextWindow: 96_000 } },
		});
		options.onClose();
	});

	/** Opens the alt+p picker: the fork's session `/model` opens it only with `models.sessionPicker: small` (default: the hub). */
	function openModelPicker(controller: SelectorController): {
		callbacks: modelPickerModule.ModelPickerCallbacks;
		options: modelPickerModule.ModelPickerOptions;
	} {
		let opened:
			| { callbacks: modelPickerModule.ModelPickerCallbacks; options: modelPickerModule.ModelPickerOptions }
			| undefined;
		vi.spyOn(modelPickerModule, "ModelPickerComponent").mockImplementation(function (...args: unknown[]) {
			opened = {
				callbacks: args[4] as modelPickerModule.ModelPickerCallbacks,
				options: args[5] as modelPickerModule.ModelPickerOptions,
			};
			return { dispose: () => {} };
		} as never);
		controller.showModelSelector({ temporaryOnly: true });
		if (!opened) throw new Error("model picker was not opened");
		return opened;
	}

	it("shows and keeps the session's own level on its current model, not its role's", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const settings = Settings.isolated({
			modelRoles: { default: "anthropic/claude-sonnet-4-5:high" },
			"models.sessionPicker": "small",
		});
		const { controller, showError } = start(settings, sonnet);
		session!.setThinkingLevel(Effort.Low);
		const first = openModelPicker(controller);

		// The slider opens on the level the session runs at.
		expect(first.options.thinkingLevelFor?.(sonnet)).toBe(Effort.Low);
		// Esc after moving the slider on the current model keeps the moved level.
		first.callbacks.onKeepThinking?.(Effort.Medium);
		first.callbacks.onCancel();
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);

		// Picking the current model again with the slider untouched keeps it.
		const second = openModelPicker(controller);
		await second.callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", { overContext: false });
		expect(session!.configuredThinkingLevel()).toBe(Effort.Medium);
		expect(showError).not.toHaveBeenCalled();
	});

	it("shows auto's resolved level once a turn settles it, and an untouched pick keeps auto", async () => {
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated({ "models.sessionPicker": "small" }), sonnet);
		vi.spyOn(session!.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
		session!.setThinkingLevel(AUTO_THINKING);

		// Unresolved auto shows as auto.
		const pending = openModelPicker(controller);
		expect(pending.options.thinkingLevelFor?.(sonnet)).toBe(AUTO_THINKING);
		pending.callbacks.onCancel();

		await session!.prompt("Implement a focused parser fix");
		const { callbacks, options } = openModelPicker(controller);
		expect(options.thinkingLevelFor?.(sonnet)).toBe(Effort.High);

		await callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", { overContext: false });
		expect(session!.configuredThinkingLevel()).toBe(AUTO_THINKING);
		expect(showError).not.toHaveBeenCalled();
	});

	it("carries the session's manual level to a picked model over a role's level for it, refusing one its ladder lacks", async () => {
		const settings = Settings.isolated({
			modelRoles: { smol: "anthropic/claude-opus-4-5:low" },
			"models.sessionPicker": "small",
		});
		const { controller, showError } = start(settings, model("claude-opus-4-7"));
		session!.setThinkingLevel(Effort.Max);

		// The fork validates a manual level against the target (effort replacement mode): Opus 4.5 tops
		// out at xhigh, so a max session is refused rather than silently clamped.
		const refused = openModelPicker(controller);
		await refused.callbacks.onPick(model("claude-opus-4-5"), "anthropic/claude-opus-4-5", { overContext: false });
		expect(session!.model?.id).toBe("claude-opus-4-7");
		expect(session!.configuredThinkingLevel()).toBe(Effort.Max);
		expect(showError).toHaveBeenCalledWith(
			"Thinking effort max is not supported by anthropic/claude-opus-4-5. Supported efforts: minimal, low, medium, high, xhigh",
		);
		refused.callbacks.onCancel();

		// A level on its ladder carries over, not the smol role's low.
		session!.setThinkingLevel(Effort.XHigh);
		const { callbacks } = openModelPicker(controller);
		await callbacks.onPick(model("claude-opus-4-5"), "anthropic/claude-opus-4-5", { overContext: false });
		expect(session!.model?.id).toBe("claude-opus-4-5");
		expect(session!.configuredThinkingLevel()).toBe(Effort.XHigh);
		expect(showError).toHaveBeenCalledTimes(1);
	});

	it("applies a session-only pick once when Enter repeats before the first apply settles", async () => {
		const opus = model("claude-opus-4-5");
		const { controller, showError } = start(Settings.isolated(), model("claude-sonnet-4-5"));
		const { callbacks } = openModelPicker(controller);

		// Two Enters land while the first apply is still awaiting the model switch; the picker stays on screen.
		const first = callbacks.onPick(opus, "anthropic/claude-opus-4-5", { overContext: false });
		const second = callbacks.onPick(opus, "anthropic/claude-opus-4-5", { overContext: false });
		await Promise.all([first, second]);

		// One pick is one session model change in the transcript, not one per Enter.
		const switches = session!.sessionManager.getBranch().filter(entry => entry.type === "model_change");
		expect(switches).toHaveLength(1);
		expect(session!.model?.id).toBe("claude-opus-4-5");
		expect(showError).not.toHaveBeenCalled();
	});

	it("applies a pick of a different model made while the first apply is in flight", async () => {
		const opus = model("claude-opus-4-5");
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(Settings.isolated(), model("claude-sonnet-4-5"));
		const { callbacks } = openModelPicker(controller);

		// A deliberate pick of another model lands while the first apply is still awaiting
		// the model switch; only a repeat of the same pick is dropped. The first apply is
		// the slower one: it must not land after and overwrite the newer pick.
		const realSetModelTemporary = session!.setModelTemporary.bind(session!);
		vi.spyOn(session!, "setModelTemporary").mockImplementation(async (picked, level) => {
			if (picked.id === "claude-opus-4-5") await new Promise(resolve => setTimeout(resolve, 50));
			return realSetModelTemporary(picked, level);
		});
		const first = callbacks.onPick(opus, "anthropic/claude-opus-4-5", { overContext: false });
		const second = callbacks.onPick(sonnet, "anthropic/claude-sonnet-4-5", { overContext: false });
		await Promise.all([first, second]);

		// The second pick applied despite the first being in flight and slower: the session
		// ends on it, with one model_change recorded for the final choice.
		const switches = session!.sessionManager.getBranch().filter(entry => entry.type === "model_change");
		expect(switches).toHaveLength(1);
		expect(session!.model?.id).toBe("claude-sonnet-4-5");
		expect(showError).not.toHaveBeenCalled();
	});

	it("applies a quick-role pick once when Enter repeats before the first apply settles", async () => {
		const settings = Settings.isolated({ modelRoles: { smol: "anthropic/claude-opus-4-5" }, cycleOrder: ["smol"] });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const { callbacks, options } = openModelPicker(controller);
		const smol = options.quickRoles?.find(entry => entry.role === "smol");
		if (!smol) throw new Error("the smol quick role was not offered");

		// Two Enters land on the quick role while its first apply is still awaiting the model switch.
		const first = callbacks.onPickRole?.(smol);
		const second = callbacks.onPickRole?.(smol);
		await Promise.all([first, second]);

		const switches = session!.sessionManager.getBranch().filter(entry => entry.type === "model_change");
		expect(switches).toHaveLength(1);
		expect(session!.model?.id).toBe("claude-opus-4-5");
		expect(showError).not.toHaveBeenCalled();
	});

	it("saves only the edited fallback chain, never the chains a --config overlay supplies", async () => {
		const agentDir = tempDir.join("agent");
		const overlayPath = tempDir.join("overlay.yml");
		await Bun.write(
			overlayPath,
			YAML.stringify({
				retry: {
					fallbackChains: { smol: ["overlay/cheap"] },
					fallbackEffortSelections: {
						smol: { "overlay/cheap": { mode: "inherit" } },
						slow: { "user/slow-fallback": { mode: "inherit" } },
					},
				},
			}),
		);
		// The global instance, as in the app: the hub's status text reads the global settings.
		const settings = await Settings.init({ agentDir, cwd: tempDir.path(), configFiles: [overlayPath] });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		openModelHub(controller).onFallbackChainChange?.("slow", ["user/slow-fallback"]);
		await settings.flush();

		expect(showError).not.toHaveBeenCalled();
		const saved = YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text()) as RawSettings;
		expect(saved).toEqual({ retry: { fallbackChains: { slow: ["user/slow-fallback"] } } });
	});

	it("preserves other persisted chains and drops emptied effort selections when editing a chain", async () => {
		const agentDir = tempDir.join("agent");
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				retry: {
					fallbackChains: { default: ["user/default"], slow: ["user/old"] },
					fallbackEffortSelections: {
						default: { "user/default": { mode: "inherit" } },
						slow: { "user/old": { mode: "inherit" } },
					},
				},
			}),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		const hub = openModelHub(controller);
		hub.onFallbackChainChange?.("slow", ["user/new"]);
		await settings.flush();

		expect(showError).not.toHaveBeenCalled();
		const saved = YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text()) as RawSettings;
		expect(saved).toEqual({
			retry: {
				fallbackChains: { default: ["user/default"], slow: ["user/new"] },
				fallbackEffortSelections: { default: { "user/default": { mode: "inherit" } } },
			},
		});

		// The hub is still open (the mock never closes it); a second showModelSelector
		// refocuses the registered menu instead of mounting a new one.
		hub.onFallbackChainChange?.("slow", []);
		await settings.flush();
		expect(YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text())).toEqual({
			retry: {
				fallbackChains: { default: ["user/default"] },
				fallbackEffortSelections: { default: { "user/default": { mode: "inherit" } } },
			},
		});
	});

	it("renames a pattern chain and persists its effort metadata without changing other chains", async () => {
		const agentDir = tempDir.join("agent");
		const oldKey = "re:primary";
		const key = "anthropic/*";
		const fallback = "anthropic/claude-sonnet-4-5";
		const policy: EffortSelection = { mode: "auto", allowed: [Effort.Low, Effort.High] };
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				retry: {
					fallbackChains: { [oldKey]: [fallback], default: ["anthropic/claude-opus-4-5"] },
					fallbackEffortSelections: { [oldKey]: { [fallback]: policy } },
				},
			}),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const hub = openModelHub(controller);
		expect(hub.onFallbackChainKeyChange?.(oldKey, key)).toBe(true);
		await settings.flush();
		expect(showError).not.toHaveBeenCalled();
		expect(YAML.parse(await Bun.file(path.join(agentDir, "config.yml")).text())).toEqual({
			retry: {
				fallbackChains: { [key]: [fallback], default: ["anthropic/claude-opus-4-5"] },
				fallbackEffortSelections: { [key]: { [fallback]: policy } },
			},
		});
		expect(hub.onFallbackChainKeyChange?.(key, "default")).toBe(false);
		await settings.flush();
		expect(showError).toHaveBeenCalledWith("Fallback chain already exists: default");
		expect(settings.getGlobalFallbackEffortSelections(key)).toEqual({ [fallback]: policy });
	});

	it("initializes real settings when no fallback chains are configured", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		expect(openModelHub(controller).onFallbackChainKeyChange?.("re:missing", "anthropic/*")).toBe(false);
		expect(showError).not.toHaveBeenCalled();
	});

	it("does not copy an overlay-only chain when its defining key cannot be renamed", async () => {
		const agentDir = tempDir.join("agent");
		const overlayPath = tempDir.join("overlay.yml");
		await Bun.write(overlayPath, YAML.stringify({ retry: { fallbackChains: { "re:primary": ["user/backup"] } } }));
		const settings = await Settings.init({ agentDir, cwd: tempDir.path(), configFiles: [overlayPath] });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		expect(openModelHub(controller).onFallbackChainKeyChange?.("re:primary", "anthropic/*")).toBe(false);
		await settings.flush();
		expect(showError).toHaveBeenCalledWith("Rename this fallback chain in the config file that defines it");
		expect(await Bun.file(path.join(agentDir, "config.yml")).exists()).toBe(false);
	});

	it.each([
		["default", "built-in"],
		["smol", "built-in"],
		["default", "configured global"],
		["smol", "configured global"],
	] as const)(
		"saves an unscoped %s assignment using the %s default scope without touching project roles",
		async (role, scenario) => {
			const agentDir = tempDir.join("agent");
			const globalPath = path.join(agentDir, "config.yml");
			const projectPath = tempDir.join(".omp", "config.yml");
			const project = { modelRoles: { [role]: "anthropic/claude-opus-4-5" } };
			await Bun.write(projectPath, YAML.stringify(project));
			const global: RawSettings = {
				modelRoleStorage: "project",
				...(scenario === "configured global" && { models: { defaultScope: "global" } }),
			};
			await Bun.write(globalPath, YAML.stringify(global));
			const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
			const scope = cfgModelsDefaultScope.get(settings);
			const { controller, showError } = start(settings, model("claude-opus-4-5"));

			await openModelHub(controller).onAssign(
				model("claude-sonnet-4-5"),
				role,
				undefined,
				"anthropic/claude-sonnet-4-5",
			);
			await settings.flush();

			expect(showError).not.toHaveBeenCalled();
			const assignedRoles = { [role]: "anthropic/claude-sonnet-4-5" };
			expect(settings.readScopeValue(cfgModelRoles, scope)).toEqual(assignedRoles);
			const saved = YAML.parse(await Bun.file(globalPath).text()) as RawSettings;
			expect(saved).toEqual(scope === "global" ? { ...global, modelRoles: assignedRoles } : global);
			expect(YAML.parse(await Bun.file(projectPath).text())).toEqual(project);
			expect(session?.model?.id).toBe(
				role === "default" && scope === "session" ? "claude-sonnet-4-5" : "claude-opus-4-5",
			);
		},
	);

	it("writes an explicitly project-scoped assignment only to the project layer", async () => {
		const agentDir = tempDir.join("agent");
		const globalPath = path.join(agentDir, "config.yml");
		const global = { modelRoleStorage: "project", modelRoles: { smol: "anthropic/claude-opus-4-5" } };
		await Bun.write(globalPath, YAML.stringify(global));
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-opus-4-5"));

		await openModelHub(controller).onAssign(
			model("claude-sonnet-4-5"),
			"smol",
			undefined,
			"anthropic/claude-sonnet-4-5",
			"project",
		);
		await settings.flush();

		expect(showError).not.toHaveBeenCalled();
		expect(YAML.parse(await Bun.file(globalPath).text())).toEqual(global);
		const project = YAML.parse(await Bun.file(tempDir.join(".omp", "config.yml")).text()) as RawSettings;
		expect(project).toEqual({ modelRoles: { smol: "anthropic/claude-sonnet-4-5" } });
	});

	it("switches the session to the project default when its already-assigned chip is picked", async () => {
		const agentDir = tempDir.join("agent");
		await Bun.write(
			tempDir.join(".omp", "config.yml"),
			YAML.stringify({ modelRoles: { default: "anthropic/claude-opus-4-5" } }),
		);
		const settings = await Settings.init({ agentDir, cwd: tempDir.path() });
		// The session moved off the configured default earlier (an in-session pick).
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));

		// The hub shows the project default as assigned, so picking it sends unassign.
		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe("claude-opus-4-5");
	});

	it("ignores a stale settings-derived scope when falling back to the persisted default", async () => {
		await Bun.write(
			tempDir.join(".omp", "config.yml"),
			YAML.stringify({ modelRoles: { default: "anthropic/claude-opus-4-5" } }),
		);
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const sonnet = model("claude-sonnet-4-5");
		const { controller, showError } = start(settings, sonnet, {
			scopedModels: [{ model: sonnet }],
			scopedModelsFromSettings: true,
		});

		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe("claude-opus-4-5");
	});

	it.each(["explicit", "settings"] as const)("keeps the live model on a disallowed %s-scope default", async scope => {
		authStorage.keys.setRuntime("openrouter", "test-key");
		const base = "openrouter/z-ai/glm-4.7";
		const allowed = `${base}@cerebras`;
		await Bun.write(
			tempDir.join(".omp", "config.yml"),
			YAML.stringify({
				modelRoles: { default: `${base}@sambanova` },
				enabledModels: scope === "settings" ? [allowed] : [],
			}),
		);
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const initial = model("claude-sonnet-4-5");
		const { controller, showError } = start(settings, initial);
		if (scope === "explicit") {
			const routed = parseModelPattern(allowed, [getBundledModel("openrouter", "z-ai/glm-4.7") as Model]).model;
			if (!routed) throw new Error(`Missing fixture model ${allowed}`);
			session?.setScopedModels([{ model: routed }]);
		}

		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model?.id).toBe(initial.id);
	});

	it("switches to the persisted default when only its route differs from the live model", async () => {
		authStorage.keys.setRuntime("openrouter", "test-key");
		const base = "openrouter/z-ai/glm-4.7";
		const fallback = `${base}@sambanova`;
		await Bun.write(tempDir.join(".omp", "config.yml"), YAML.stringify({ modelRoles: { default: fallback } }));
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { model: initial } = parseModelPattern(`${base}@cerebras`, [
			getBundledModel("openrouter", "z-ai/glm-4.7") as Model,
		]);
		if (!initial) throw new Error("Missing live route fixture");
		const { controller, showError } = start(settings, initial);

		await openModelHub(controller).onUnassign("default");

		expect(showError).not.toHaveBeenCalled();
		expect(session?.model && formatModelStringWithRouting(session.model)).toBe(fallback);
	});

	it("refreshes the open hub once a confirmed compaction point has moved the model to its extended window", async () => {
		const settings = await Settings.init({ agentDir: tempDir.join("agent"), cwd: tempDir.path() });
		const { controller, showError } = start(settings, model("claude-sonnet-4-5"));
		const registry = session!.modelRegistry;
		const terra = registry.find("openai", "gpt-5.6-terra");
		if (!terra) throw new Error("Expected bundled gpt-5.6-terra");
		const refreshed = Promise.withResolvers<number | null | undefined>();
		vi.spyOn(modelHubModule, "ModelHubComponent").mockImplementation(function (...args: unknown[]) {
			const callbacks = args[4] as modelHubModule.ModelHubCallbacks;
			queueMicrotask(() => {
				expect(callbacks.onCompactionPointChange?.(terra, "400k", true)).toBeUndefined();
			});
			return {
				// The window the hub would re-read when it refreshes.
				refreshAfterExternalMutation: () =>
					refreshed.resolve(registry.find("openai", "gpt-5.6-terra")?.contextWindow),
				dispose: () => {},
			};
		} as never);
		controller.showModelSelector();

		expect(await refreshed.promise).toBe(1_050_000);
		expect(showError).not.toHaveBeenCalled();
	});
});
