import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, logger } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest, Settings, type SettingsScope } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSessionModelPicker } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { Extension, TodoBackendDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { Component, OverlayHandle, OverlayOptions, TUI } from "@oh-my-pi/pi-tui";
import { AgentsHubComponent } from "@oh-my-pi/pi-tui/overlays/agents-hub";
import type { ModelPickerRegistry } from "@oh-my-pi/pi-tui/overlays/model-picker";
import type { DescribeContext } from "@oh-my-pi/pi-tui/native/node";
import { type PersonaConfigDoc, PersonaConfigOverlayComponent } from "@oh-my-pi/pi-tui/overlays/persona-config";
import { cfgLivePersona, cfgLivePersonaDefinitions } from "@oh-my-pi/pi-coding-agent/live/settings";
import { createLivePersonaFeature } from "@oh-my-pi/pi-coding-agent/live/personas";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { TspHarness } from "../../tui/test/native/tsp-harness";
import * as personaConfig from "@oh-my-pi/pi-coding-agent/neopi/persona-config";
import {
	cfgCodexResetsAutoRedeem5h,
	cfgPersonality,
	cfgCustomPersonalities,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import * as activityClient from "@oh-my-pi/pi-coding-agent/stats/activity-client";
import * as settingsReload from "@oh-my-pi/pi-coding-agent/control/settings-reload";
import { SessionEnvironment } from "@oh-my-pi/pi-coding-agent/session/environment";
import type { ToolCatalogEntry } from "@oh-my-pi/pi-coding-agent/tools/tool-catalog";
import * as externalEditor from "@oh-my-pi/pi-coding-agent/utils/external-editor";
import * as settingsSelector from "@oh-my-pi/pi-tui/overlays/settings-selector";
import * as themeModule from "@oh-my-pi/pi-tui/theme";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import {
	cfgAutoResume,
	cfgSettingsDefaultScope,
	cfgColorBlindMode,
	cfgComposerShape,
	cfgStatusLinePreset,
	cfgStatusLineLeftSegments,
	cfgStatusLineRightSegments,
	cfgStatusLineSegmentOptions,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { statusLineDraftPath, StatusLineDraftStore } from "@oh-my-pi/pi-coding-agent/neopi/status-line-draft";
import { createStartupStatusLine } from "@oh-my-pi/pi-tui/status-line/startup";
import type { StatusLineSegmentId } from "@oh-my-pi/pi-tui/status-line/types";
import {
	StatusLineConfigOverlayComponent,
	type StatusLineEditorDraft,
} from "@oh-my-pi/pi-tui/overlays/status-line-config";

const DOWN = "\x1b[B";
const ESC = "\x1b";

function press(component: Component, ...keys: string[]): void {
	for (const key of keys) component.handleInput?.(key);
}

const prefsContext: DescribeContext = {
	cols: 110,
	dark: true,
	reduceMotion: true,
	supports: kind => kind === "prefs",
	feature: feature => feature === "aside",
};

async function openSettingsChildFixture(
	settings = Settings.isolated(),
	scope: SettingsScope = "project",
	inventory: ToolCatalogEntry[] = [],
) {
	const overlays = overlayUi();
	let onRender: (() => void) | undefined;
	const ctx = createInteractiveModeContext({
		settings,
		session: {
			getAvailableThinkingLevels: () => [],
			getAvailableModels: () => [],
			getToolInventory: () => inventory,
		},
		statusLine: { updateSettings: () => {} },
		refreshSlashCommandState: async () => {},
		ui: { ...overlays.ui, requestRender: () => onRender?.() },
	});
	const controller = new SelectorController(ctx);
	controller.showSettingsSelector(scope);
	const component = await overlays.mounted;
	if (!(component instanceof settingsSelector.SettingsSelectorComponent)) throw new Error("Settings did not open");
	const frame = () => Bun.stripANSI(component.render(110).join("\n"));
	const waitForFrame = (text: string | RegExp) => {
		const ready = Promise.withResolvers<string>();
		onRender = () => {
			const current = frame();
			if (typeof text === "string" ? !current.includes(text) : !text.test(current)) return;
			onRender = undefined;
			ready.resolve(current);
		};
		onRender();
		return ready.promise;
	};
	const action = (act: string, value?: string) =>
		component.handleNativeEvent({ type: "action", key: "", act, value, mods: [] });
	const change = (item: string, value: string | null) =>
		component.handleNativeEvent({ type: "change", key: "", item, value });
	return { ...overlays, controller, component, ctx, action, change, frame, waitForFrame };
}

function startupStatusLine(leftSegments: StatusLineSegmentId[], rightSegments: StatusLineSegmentId[]) {
	return createStartupStatusLine({
		settings: { preset: "custom", leftSegments, rightSegments },
		gitEnabled: false,
		autoThinking: false,
		fastMode: false,
		usingSubscription: false,
		autoCompactEnabled: false,
		compactionBoundaries: null,
	});
}

/** Arm before the input burst: the controller coalesces snapshots and writes the last one. */
async function nextDraft(draftPath: string): Promise<StatusLineEditorDraft> {
	const written = Promise.withResolvers<void>();
	const write = StatusLineDraftStore.prototype.write;
	const spy = spyOn(StatusLineDraftStore.prototype, "write").mockImplementation(
		function (this: StatusLineDraftStore, draft) {
			const writing = write.call(this, draft);
			if (this.path === draftPath) written.resolve(writing);
			return writing;
		},
	);
	try {
		await written.promise;
	} finally {
		spy.mockRestore();
	}
	const draft = await new StatusLineDraftStore(draftPath).read();
	if (!draft) throw new Error(`Missing status-line draft after write at ${draftPath}`);
	return draft;
}

/** The overlay members of `ui` the single-instance guard reads and drives. */
interface OverlayUi {
	overlayStack: TUI["overlayStack"];
	setFocus: (component: Component | null) => void;
	getFocused: () => Component | null;
	showOverlay: (component: Component, options?: OverlayOptions) => OverlayHandle;
}

/** A `ui` whose overlays live on `overlayStack` as TUI's do: shown on top, removed on hide. */
function overlayUi(): {
	ui: OverlayUi;
	shown: Component[];
	mounted: Promise<Component>;
	setFocus: OverlayUi["setFocus"];
	overlayStack: TUI["overlayStack"];
} {
	const overlayStack: TUI["overlayStack"] = [];
	const shown: Component[] = [];
	const mounted = Promise.withResolvers<Component>();
	let focused: Component | null = null;
	const setFocus = vi.fn<(component: Component | null) => void>(component => {
		focused = component;
	});
	const showOverlay = (component: Component, options?: OverlayOptions): OverlayHandle => {
		const entry = { component, options, preFocus: null, hidden: false, released: false };
		overlayStack.push(entry);
		shown.push(component);
		mounted.resolve(component);
		return {
			hide: () => {
				const at = overlayStack.indexOf(entry);
				if (at >= 0) overlayStack.splice(at, 1);
			},
			setHidden: hidden => {
				entry.hidden = hidden;
			},
			isHidden: () => entry.hidden,
		};
	};
	return {
		shown,
		mounted: mounted.promise,
		setFocus,
		overlayStack,
		ui: { overlayStack, setFocus, showOverlay, getFocused: () => focused },
	};
}

/** The compact model picker context: the fork's session `/model` opens it only with `models.sessionPicker: small`. */
function pickerContext(ui: OverlayUi, subscribeCatalogChanges?: ModelPickerRegistry["subscribeCatalogChanges"]) {
	const settings = Settings.isolated();
	cfgSessionModelPicker.override(settings, "small");
	return createInteractiveModeContext({
		settings,
		session: {
			model: undefined,
			scopedModels: [],
			getContextUsage: () => undefined,
			effectiveServiceTier: () => undefined,
			getRoleModelCycle: () => undefined,
			modelRegistry: {
				getError: () => undefined,
				getAvailable: () => [],
				getAll: () => [],
				subscribeCatalogChanges,
			},
		},
		ui,
		keybindings: { getKeys: () => [], getDisplayString: () => "" },
	});
}

describe("single-instance menus", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
		await themeModule.initTheme(false);
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		// In-memory Settings share the suite's guarded agent dir; never leak a draft into the next test.
		const draftPath = statusLineDraftPath(getAgentDir());
		await fs.rm(draftPath, { force: true });
		await fs.rm(`${draftPath}.bak`, { force: true });
	});

	it("opens /statusline, applies without closing, and closes on Esc once nothing is pending", async () => {
		const isolated = Settings.isolated();
		cfgComposerShape.set(isolated, "band");
		cfgStatusLinePreset.set(isolated, "custom");
		cfgStatusLineLeftSegments.set(isolated, ["model", "context_bar"]);
		cfgStatusLineRightSegments.set(isolated, ["time"]);
		const statusLine = startupStatusLine(["model", "context_bar"], ["time"]);
		const { ui, shown } = overlayUi();
		const syncComposerShape = vi.fn<(shape?: string) => void>();
		const ctx = createInteractiveModeContext({ settings: isolated, statusLine, ui, syncComposerShape });
		const controller = new SelectorController(ctx);
		ctx.showStatusLineConfigure = () => controller.showStatusLineConfigure();
		try {
			expect(await executeBuiltinSlashCommand("/statusline", { ctx })).toBe(true);
			expect(shown[0]).toBeInstanceOf(StatusLineConfigOverlayComponent);
			controller.showStatusLineConfigure();
			expect(shown).toHaveLength(1);
			const saved = nextDraft(statusLineDraftPath(getAgentDir()));
			press(shown[0]!, "\r", DOWN);
			const beforeMove = await saved;
			expect(beforeMove.selected).toBe("model");
			// Disabled catalog widgets retain positions too; cross the actual left-side boundary.
			press(shown[0]!, ...Array.from({ length: beforeMove.left.length }, () => "\x1b[C"));
			expect(syncComposerShape).toHaveBeenLastCalledWith("box");
			press(shown[0]!, "\x13"); // Ctrl+S
			await Bun.sleep(0);
			expect(cfgStatusLinePreset.get(isolated)).toBe("custom");
			expect(cfgStatusLineLeftSegments.get(isolated)).toEqual(["context_bar"]);
			expect(cfgStatusLineRightSegments.get(isolated)).toEqual(["model", "time"]);
			expect(cfgComposerShape.get(isolated)).toBe("box");
			expect(ui.overlayStack).toHaveLength(1);
			press(shown[0]!, ESC);
			expect(ui.overlayStack).toHaveLength(0);
		} finally {
			statusLine.dispose();
		}
	});

	it.each([true, false])(
		"rolls back a rejected apply and keeps the draft on disk (configured: %s)",
		async configured => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "npi-statusline-rollback-"));
			const isolated = await Settings.loadIsolated({ agentDir: dir, cwd: dir });
			const handles = [
				cfgStatusLineLeftSegments,
				cfgStatusLineRightSegments,
				cfgStatusLinePreset,
				cfgStatusLineSegmentOptions,
				cfgComposerShape,
			] as const;
			if (configured) {
				cfgStatusLineLeftSegments.set(isolated, ["time"]);
				cfgStatusLineRightSegments.set(isolated, ["model"]);
				cfgStatusLinePreset.set(isolated, "minimal");
				cfgStatusLineSegmentOptions.set(isolated, { path: { maxLength: 7 } });
				cfgComposerShape.set(isolated, "rail");
			}
			await isolated.flush();
			const before = handles.map(handle => handle.get(isolated));
			const statusLine = startupStatusLine(["model"], ["time"]);
			const { ui, shown } = overlayUi();
			const failed = Promise.withResolvers<void>();
			const ctx = createInteractiveModeContext({
				settings: isolated,
				statusLine,
				ui,
				syncComposerShape: () => {},
				showStatus: message => {
					if (message.startsWith("Could not apply the status-line layout")) failed.resolve();
				},
			});
			const controller = new SelectorController(ctx);
			const flush = spyOn(isolated, "flush").mockRejectedValueOnce(new Error("save failed"));
			// A second I/O failure must leave only rollback values queued for a later retry.
			if (!configured) flush.mockRejectedValueOnce(new Error("rollback flush failed"));
			const warning = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				controller.showStatusLineConfigure();
				const saved = nextDraft(statusLineDraftPath(dir));
				press(shown[0]!, "\r", DOWN);
				const beforeMove = await saved;
				expect(beforeMove.selected).toBe("model");
				press(shown[0]!, ...Array.from({ length: beforeMove.left.length }, () => "\x1b[C"), "s");
				await failed.promise;
				expect(handles.map(handle => handle.get(isolated))).toEqual(before);
				expect(handles.map(handle => isolated.isConfigured(handle))).toEqual(handles.map(() => configured));
				expect(ui.overlayStack).toHaveLength(1);
				expect(flush).toHaveBeenCalledTimes(2);
				expect(warning).toHaveBeenCalledTimes(configured ? 0 : 1);
				const kept = nextDraft(statusLineDraftPath(dir));
				press(shown[0]!, ESC, "n");
				expect(ui.overlayStack).toHaveLength(0);
				flush.mockRestore();
				await isolated.flush();
				const reloaded = await Settings.loadReadOnly({ agentDir: dir, cwd: dir });
				expect(handles.map(handle => handle.get(reloaded))).toEqual(before);
				expect(handles.map(handle => reloaded.isConfigured(handle))).toEqual(handles.map(() => configured));
				const draft = await kept;
				expect(draft.right.map(row => row.id).slice(0, 2)).toEqual(["model", "time"]);
				expect(draft.composerShape).not.toBe(configured ? "rail" : "band");
			} finally {
				flush.mockRestore();
				statusLine.dispose();
				await isolated.flush();
				await fs.rm(dir, { recursive: true, force: true });
			}
		},
	);

	it("keeps the IRC unread count when applying a widget removal fails", async () => {
		const settings = Settings.isolated();
		cfgStatusLinePreset.set(settings, "custom");
		cfgStatusLineLeftSegments.set(settings, ["irc_unread"]);
		cfgStatusLineRightSegments.set(settings, ["time"]);
		const statusLine = startupStatusLine(["irc_unread"], ["time"]);
		let count = 300;
		statusLine.setIrcUnreadSource({
			track: enabled => {
				if (!enabled) count = 0;
			},
			read: () => ({ count, fresh: count > 0 }),
		});
		const unsubscribe = settings.onEffectiveChange([cfgStatusLineLeftSegments], () => {
			statusLine.updateSettings({
				preset: cfgStatusLinePreset.get(settings),
				leftSegments: cfgStatusLineLeftSegments.get(settings),
				rightSegments: cfgStatusLineRightSegments.get(settings),
			});
		});
		const { ui, shown } = overlayUi();
		const failed = Promise.withResolvers<void>();
		const controller = new SelectorController(
			createInteractiveModeContext({
				settings,
				statusLine,
				ui,
				syncComposerShape: () => {},
				showStatus: message => {
					if (message.startsWith("Could not apply the status-line layout")) failed.resolve();
				},
			}),
		);
		const flush = spyOn(settings, "flush").mockRejectedValueOnce(new Error("save failed"));
		try {
			controller.showStatusLineConfigure();
			press(shown[0]!, DOWN, "\r", "s");
			await failed.promise;
			expect(flush).toHaveBeenCalledTimes(2);
			const kept = nextDraft(statusLineDraftPath(getAgentDir()));
			press(shown[0]!, ESC, "n");
			expect((await kept).left[0]?.enabled).toBe(false);
			expect(Bun.stripANSI(statusLine.getTopBorder(120).content)).toContain("300");
		} finally {
			unsubscribe();
			statusLine.dispose();
		}
	});

	it("declining to apply restores the real status line and composer and keeps the draft", async () => {
		const isolated = Settings.isolated({ "composer.shape": "band" });
		const statusLine = startupStatusLine(["model"], ["time"]);
		const original = statusLine.getEffectiveSettings();
		const { ui, shown } = overlayUi();
		const syncComposerShape = vi.fn<(shape?: string) => void>();
		const ctx = createInteractiveModeContext({ settings: isolated, statusLine, ui, syncComposerShape });
		const controller = new SelectorController(ctx);
		try {
			controller.showStatusLineConfigure();
			press(shown[0]!, "\r", DOWN, " ");
			expect(statusLine.getEffectiveSettings().leftSegments).toEqual([]);
			press(shown[0]!, ESC);
			expect(ui.overlayStack).toHaveLength(1); // the apply prompt is open
			const kept = nextDraft(statusLineDraftPath(getAgentDir()));
			press(shown[0]!, "n");
			expect(ui.overlayStack).toHaveLength(0);
			expect(statusLine.getEffectiveSettings()).toEqual(original);
			expect(syncComposerShape).toHaveBeenLastCalledWith("band");
			expect(cfgComposerShape.get(isolated)).toBe("band");
			expect(cfgStatusLinePreset.get(isolated)).toBe("default");
			const draft = await kept;
			expect(draft.composerShape).toBe("box");
			expect(draft.left).toContainEqual({ id: "model", enabled: false });
		} finally {
			statusLine.dispose();
		}
	});

	it("preserves the status-line draft through backward and forward history navigation", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "npi-statusline-history-"));
		const isolated = await Settings.loadIsolated({ agentDir: dir, cwd: dir });
		cfgComposerShape.set(isolated, "band");
		const statusLine = startupStatusLine(["model"], ["time"]);
		const active = statusLine.getEffectiveSettings();
		const { ui, shown, setFocus } = overlayUi();
		const syncComposerShape = vi.fn<(shape?: string) => void>();
		const ctx = createInteractiveModeContext({ settings: isolated, statusLine, ui, syncComposerShape });
		const controller = new SelectorController(ctx);
		try {
			controller.showStatusLineConfigure();
			const first = shown[0]!;
			press(first, "\r", DOWN, " ", "/", ..."model", "\r");
			expect(first.render(100).join("\n")).toContain('filter "model"');
			expect(controller.navigateMenuHistory(-1)).toBe(true);
			await Promise.resolve();
			expect(ui.overlayStack).toHaveLength(0);
			expect(statusLine.getEffectiveSettings()).toEqual(active);

			expect(controller.navigateMenuHistory(1)).toBe(true);
			const reopened = shown[1]!;
			expect(reopened).toBeInstanceOf(StatusLineConfigOverlayComponent);
			expect(reopened).not.toBe(first);
			// The restore notice owns the footer; the filtered list still reflects the saved query.
			const reopenedText = Bun.stripANSI(reopened.render(100).join("\n"));
			expect(reopenedText).toContain("Restored the unapplied status-line draft");
			expect(reopenedText).toContain("Model · model");
			expect(reopenedText).not.toContain("Time");
			expect(statusLine.getEffectiveSettings().leftSegments).toEqual([]);
			expect(syncComposerShape).toHaveBeenLastCalledWith("box");
			const kept = nextDraft(statusLineDraftPath(dir));
			expect(controller.navigateMenuHistory(-1)).toBe(true);
			expect(ui.overlayStack).toHaveLength(0);
			expect(setFocus).toHaveBeenLastCalledWith(ctx.editorContainer.children[0] ?? ctx.editor);
			expect(statusLine.getEffectiveSettings()).toEqual(active);
			expect(cfgComposerShape.get(isolated)).toBe("band");
			const draft = await kept;
			expect(draft.query).toBe("model");
			expect(draft.left).toContainEqual({ id: "model", enabled: false });
			expect(draft.composerShape).toBe("box");
		} finally {
			statusLine.dispose();
			await isolated.flush();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("restores the draft after a restart and applies usage templates beside other segment options", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "npi-statusline-draft-"));
		const isolated = await Settings.loadIsolated({ agentDir: dir, cwd: dir });
		cfgStatusLinePreset.set(isolated, "custom");
		cfgStatusLineLeftSegments.set(isolated, ["usage:anthropic:5h"]);
		cfgStatusLineRightSegments.set(isolated, ["time"]);
		cfgStatusLineSegmentOptions.set(isolated, { path: { maxLength: 7 } });
		await isolated.flush();
		const firstLine = startupStatusLine(["usage:anthropic:5h"], ["time"]);
		const first = overlayUi();
		const firstCtx = createInteractiveModeContext({
			settings: isolated,
			statusLine: firstLine,
			ui: first.ui,
			syncComposerShape: () => {},
		});
		try {
			new SelectorController(firstCtx).showStatusLineConfigure();
			const typed = "{percent} used".split("");
			const kept = nextDraft(statusLineDraftPath(dir));
			press(first.shown[0]!, DOWN, "\t", ...Array.from({ length: 30 }, () => "\x7f"), ...typed, "\r", ESC, "n");
			expect((await kept).usageTemplates["usage:anthropic:5h"]).toBeDefined();
		} finally {
			firstLine.dispose();
		}

		// A new controller, as after a restart, has no in-memory draft and reads the file.
		const secondLine = startupStatusLine(["usage:anthropic:5h"], ["time"]);
		const second = overlayUi();
		const secondCtx = createInteractiveModeContext({
			settings: isolated,
			statusLine: secondLine,
			ui: second.ui,
			syncComposerShape: () => {},
		});
		try {
			new SelectorController(secondCtx).showStatusLineConfigure();
			expect(secondLine.getEffectiveSettings().segmentOptions.usageBars?.templates).toEqual({
				"usage:anthropic:5h": "{percent} used",
			});
			press(second.shown[0]!, "s");
			await Bun.sleep(0);
			await Bun.sleep(0);
			expect(cfgStatusLineSegmentOptions.get(isolated)).toEqual({
				path: { maxLength: 7 },
				usageBars: { templates: { "usage:anthropic:5h": "{percent} used" } },
			});
			expect(second.ui.overlayStack).toHaveLength(1);
		} finally {
			secondLine.dispose();
			await isolated.flush();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	// Regression: a second /settings (typed while theme discovery was pending, or
	// from Tern's native composer while the menu was open) stacked another
	// fullscreen settings menu on top of the first.
	it("focuses the open menu instead of stacking a second one", async () => {
		const themes = Promise.resolve(["dark"]);
		spyOn(themeModule, "getAvailableThemes").mockReturnValue(themes);
		const overlays: Component[] = [];
		const mounted = Promise.withResolvers<void>();
		const setFocus = vi.fn<(component: Component | null) => void>();
		const ctx = createInteractiveModeContext({
			session: { getAvailableThinkingLevels: () => [], getAvailableModels: () => [] },
			ui: {
				showOverlay: (component: Component, _options?: OverlayOptions): OverlayHandle => {
					overlays.push(component);
					mounted.resolve();
					return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
				},
				setFocus,
			},
		});
		const controller = new SelectorController(ctx);

		controller.showSettingsSelector();
		controller.showSettingsSelector();
		await mounted.promise;
		expect(overlays).toHaveLength(1);
		controller.showSettingsSelector();
		expect(overlays).toHaveLength(1);
		expect(setFocus).toHaveBeenLastCalledWith(overlays[0]);
		overlays[0]?.dispose?.();
	});

	it.each([
		["/settings", "session"],
		["/settings global", "global"],
	])("opens %s at %s scope", async (command, scope) => {
		const themes = Promise.resolve(["dark"]);
		spyOn(themeModule, "getAvailableThemes").mockReturnValue(themes);
		const opened = vi.fn();
		spyOn(settingsSelector, "SettingsSelectorComponent").mockImplementation(function (
			context: settingsSelector.SettingsRuntimeContext,
		) {
			opened(context.settings.scope);
			return { render: () => [], dispose: () => {} };
		} as never);
		const { ui, mounted } = overlayUi();
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated(),
			session: { getAvailableThinkingLevels: () => [], getAvailableModels: () => [] },
			ui,
		});
		const controller = new SelectorController(ctx);
		ctx.showSettingsSelector = scope => controller.showSettingsSelector(scope);

		await executeBuiltinSlashCommand(command, { ctx });
		await mounted;
		expect(opened).toHaveBeenCalledWith(scope);
	});

	it.each(["live", "personality"] as const)(
		"c then Esc leaves dangling %s selections inactive in all scopes",
		async variant => {
			const settings = Settings.isolated();
			cfgSettingsDefaultScope.set(settings, "project");
			const selection = variant === "live" ? cfgLivePersona : cfgPersonality;
			settings.writeScopeValue(selection, "default (copy)", "global");
			settings.writeScopeValue(selection, "default (copy) 2", "project");
			settings.writeScopeValue(selection, "default", "session");
			const { ui, mounted, shown } = overlayUi();
			const renamed = Promise.withResolvers<void>();
			const ctx = createInteractiveModeContext({
				settings,
				refreshSlashCommandState: async () => {},
				ui: {
					...ui,
					requestRender: () => {
						const active = shown.at(-1);
						if (
							active instanceof PersonaConfigOverlayComponent &&
							active.navigationSnapshot().context.screen === "name"
						)
							renamed.resolve();
					},
				},
			});
			const controller = new SelectorController(ctx);
			if (variant === "live") controller.showPersonaConfigure("live");
			else controller.showPersonalityManager("project");
			const editor = await mounted;
			if (!(editor instanceof PersonaConfigOverlayComponent)) throw new Error("Expected definition editor");
			press(editor, "c", "\r");
			await renamed.promise;
			press(editor, ESC);
			expect(editor.navigationSnapshot().context.screen).toBe("detail");
			const names =
				variant === "live"
					? (await createLivePersonaFeature(settings).data("global")).items
							.filter(row => !row.builtin)
							.map(row => row.name)
					: Object.keys(settings.readScopeValue(cfgCustomPersonalities, "global") ?? {});
			expect(names).toEqual(["default (copy) 3"]);
			expect(settings.readScopeValue(selection, "global")).toBe("default (copy)");
			expect(settings.readScopeValue(selection, "project")).toBe("default (copy) 2");
		},
	);

	function copyFixture(settings: Settings, refreshSlashCommandState = async () => {}) {
		const { ui, mounted, shown } = overlayUi();
		const done = Promise.withResolvers<void>();
		const ctx = createInteractiveModeContext({
			settings,
			refreshSlashCommandState,
			ui: {
				...ui,
				requestRender: () => {
					const active = shown.at(-1);
					if (!(active instanceof PersonaConfigOverlayComponent)) return;
					if (
						active.navigationSnapshot().context.screen === "name" ||
						Bun.stripANSI(active.render(130).join("\n")).includes("Not saved")
					)
						done.resolve();
				},
			},
		});
		return { controller: new SelectorController(ctx), mounted, done: done.promise };
	}

	it("reloads the saved Live copy when reconciliation removes an unrelated destination row", async () => {
		await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "live-copy-reconcile-"));
		const options = { agentDir: path.join(tmp.path, "agent"), cwd: tmp.path };
		const settings = await Settings.loadIsolated(options);
		cfgSettingsDefaultScope.override(settings, "project");
		await createLivePersonaFeature(settings).saveAll("global", { personas: { old: { instructions: "Removed" } } });
		const { controller, mounted, done } = copyFixture(settings);
		controller.showPersonaConfigure("live");
		const editor = await mounted;
		if (!(editor instanceof PersonaConfigOverlayComponent)) throw new Error("Expected Live editor");
		try {
			const persist = settings.persistWithReceipt.bind(settings);
			settings.persistWithReceipt = async mutate => {
				const receipt = await persist(mutate);
				const concurrent = await Settings.loadIsolated(options);
				const live = createLivePersonaFeature(concurrent);
				const copy = (await live.data("global")).items.find(item => item.name === "default (copy)");
				if (!copy) throw new Error("Expected persisted copy before reconciliation");
				await live.saveAll("global", { personas: { "default (copy)": { instructions: copy.instructions } } });
				return receipt;
			};
			press(editor, "c", "\r");
			await done;
			const frame = Bun.stripANSI(editor.render(130).join("\n"));
			expect(frame).not.toContain("Not saved");
			expect(frame).toContain("Copy saved");
			expect(editor.navigationSnapshot()).toMatchObject({
				scope: "global",
				context: { screen: "name", entryIndex: 2 },
				content: { value: "default (copy)" },
			});
			press(editor, ESC, ESC);
			expect(Bun.stripANSI(editor.render(130).join("\n"))).not.toContain("○ old");
			const durable = await Settings.loadReadOnly(options);
			expect(
				(await createLivePersonaFeature(durable).data("global")).items
					.filter(item => !item.builtin)
					.map(item => item.name),
			).toEqual(["default (copy)"]);
		} finally {
			editor.dispose();
		}
	});

	it("offers to rename the saved Personality copy even if slash-command refresh fails", async () => {
		await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "personality-copy-refresh-"));
		const options = { agentDir: path.join(tmp.path, "agent"), cwd: tmp.path };
		const settings = await Settings.loadIsolated(options);
		const { controller, mounted, done } = copyFixture(settings, async () => {
			throw new Error("refresh failed");
		});
		controller.showPersonalityManager("project");
		const editor = await mounted;
		if (!(editor instanceof PersonaConfigOverlayComponent)) throw new Error("Expected Personality editor");
		try {
			press(editor, "c", "\r");
			await done;
			const durable = await Settings.loadReadOnly(options);
			expect(Object.keys(durable.readScopeValue(cfgCustomPersonalities, "global") ?? {})).toEqual([
				"default (copy)",
			]);
			expect(Bun.stripANSI(editor.render(130).join("\n"))).toContain("Copy saved");
			expect(editor.navigationSnapshot()).toMatchObject({
				scope: "global",
				context: { screen: "name" },
				content: { value: "default (copy)" },
			});
		} finally {
			editor.dispose();
		}
	});

	it("opens Personality from the Model tab as a link and applies only in the pinned scope", async () => {
		const isolated = Settings.isolated();
		isolated.writeScopeValue(cfgPersonality, "friendly", "project");
		isolated.writeScopeValue(cfgPersonality, "pragmatic", "session");
		const { component, action, change, overlayStack, ui, ctx, frame, waitForFrame } =
			await openSettingsChildFixture(isolated);
		action("page", "model");
		component.handleNativeEvent({ type: "select", key: "", item: "personality" });
		const prefs = component.describe(prefsContext);
		expect(prefs.k).toBe("prefs");
		if (prefs.k !== "prefs") throw new Error("Expected native Settings");
		const link = prefs.p?.sections.flatMap(section => section.rows).find(row => row.id === "personality");
		expect(link?.control).toEqual({
			k: "action",
			act: "edit",
			label: "friendly · In effect: pragmatic (session) →",
		});
		change("personality", "none");
		change("personality", null);
		press(component, "\x7f");
		expect(isolated.readScopeValue(cfgPersonality, "project")).toBe("friendly");
		frame();
		const parent = component.navigationSnapshot();
		action("edit", "personality");
		expect(await waitForFrame("Esc back to Settings")).toContain("[ Project ]");
		expect(component.nativeSheet(prefsContext)).toBe(false);
		press(component, "\x13", "\x1b[115;6u", "a");
		await waitForFrame("remains active from a higher scope");
		expect(isolated.readScopeValue(cfgPersonality, "project")).toBe("default");
		expect(isolated.readScopeValue(cfgPersonality, "session")).toBe("pragmatic");
		press(component, ESC);
		expect(component.navigationSnapshot()).toEqual(parent);
		expect(frame()).toContain("default · In effect: pragmatic (session)");
		expect(ui.getFocused()).toBe(component);
		press(component, ESC);
		expect(overlayStack).toHaveLength(0);
		expect(ui.getFocused()).toBe(ctx.editor);
	});

	it("keeps Live Persona field Escape and discard local and restores the Providers search viewport", async () => {
		const { component, action, change, overlayStack, ui, frame, waitForFrame } = await openSettingsChildFixture();
		action("page", "providers");
		press(component, "/", ..."live persona", "\r");
		const before = frame();
		const parent = component.navigationSnapshot();
		expect(before).toContain("default (default) →");
		press(component, "\r");
		await waitForFrame("Save & apply");
		expect(overlayStack).toHaveLength(1);
		press(component, DOWN, "\r", DOWN, DOWN, "\r");
		expect(frame()).toContain("Blank restores the Codex default");
		press(component, "\x13", "\x1b[115;6u", ESC);
		expect(frame()).toContain("Requested model");
		action("page", "appearance");
		action("scope", "session");
		action("close");
		change("live.persona", "Codex");
		press(component, "\x1b[<0;80;2M", ESC, " ", ESC);
		expect(frame()).toContain("Unsaved changes");
		expect(overlayStack).toHaveLength(1);
		press(component, ESC);
		expect(ui.getFocused()).toBe(component);
		expect(component.navigationSnapshot()).toEqual(parent);
		expect(frame()).toBe(before);
		press(component, ESC, ESC);
		expect(overlayStack).toHaveLength(0);
	});

	it("keeps a failed Live Persona load in Settings without accepting stale inline writes", async () => {
		const isolated = Settings.isolated();
		isolated.writeScopeValue(cfgLivePersona, "Codex", "session");
		const pending = Promise.withResolvers<PersonaConfigDoc>();
		const load = spyOn(personaConfig, "loadPersonaConfigDoc").mockReturnValue(pending.promise);
		const { component, action, change, overlayStack, ui, frame, waitForFrame } =
			await openSettingsChildFixture(isolated);
		action("page", "providers");
		component.handleNativeEvent({ type: "select", key: "", item: "live.persona" });
		frame();
		const parent = component.navigationSnapshot();
		change("live.persona", "Codex");
		expect(load).not.toHaveBeenCalled();
		action("edit", "live.persona");
		expect(load).toHaveBeenCalledWith("live", expect.any(String), { settings: isolated, scope: "project" });
		press(component, "\x13");
		pending.reject(new Error("unreadable persona store"));
		expect(await waitForFrame("Could not open persona editor")).toContain("[ Project ]");
		expect(component.navigationSnapshot()).toEqual(parent);
		expect(overlayStack).toHaveLength(1);
		expect(ui.getFocused()).toBe(component);
		expect(isolated.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
		expect(isolated.readScopeValue(cfgLivePersona, "session")).toBe("Codex");
		press(component, ESC);
	});

	it.each(["before save", "during save"] as const)(
		"refuses a live selection write after the session sidecar is rebound %s",
		async when => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-save-target-"));
			const releaseRead = Promise.withResolvers<void>();
			try {
				const settings = await Settings.loadIsolated({ agentDir: dir, cwd: dir });
				const paused = Promise.withResolvers<void>();
				await settings.attachSessionFile(path.join(dir, "guest.jsonl"));
				const restoredTranscript = path.join(dir, "restored.jsonl");
				const restoredSidecar = path.join(dir, "restored/settings.yml");
				const original = "autoResume: true\n";
				await Bun.write(restoredSidecar, original);
				const { component, action, frame, waitForFrame } = await openSettingsChildFixture(settings, "session");
				action("page", "providers");
				action("edit", "live.persona");
				await waitForFrame("Save & apply");
				press(component, DOWN, " ");
				if (when === "before save") {
					await settings.attachSessionFile(restoredTranscript);
					press(component, "s");
				} else {
					const save = personaConfig.savePersonaConfigDoc;
					spyOn(personaConfig, "savePersonaConfigDoc").mockImplementationOnce(async (...args) => {
						paused.resolve();
						await releaseRead.promise;
						return save(...args);
					});
					press(component, "s");
					await paused.promise;
					await settings.attachSessionFile(restoredTranscript);
					releaseRead.resolve();
				}
				await waitForFrame("The project or session changed");
				expect(await Bun.file(restoredSidecar).text()).toBe(original);
				expect(settings.readScopeValue(cfgLivePersona, "session")).toBeUndefined();
				expect(settings.readScopeValue(cfgLivePersonaDefinitions, "session")).toBeUndefined();
				press(component, ESC, ESC);
				expect(frame()).toContain("[ Session ]");
				press(component, ESC);
			} finally {
				releaseRead.resolve();
				await fs.rm(dir, { force: true, recursive: true });
			}
		},
	);

	it("reclaims a docked Settings link immediately and keeps Esc and history local during native loading", async () => {
		const editor = new CustomEditor(themeModule.getEditorTheme());
		const h = await TspHarness.start(
			ui => {
				ui.addChild(editor);
				ui.setFocus(editor);
			},
			{ features: ["aside"] },
		);
		const load = Promise.withResolvers<PersonaConfigDoc>();
		spyOn(personaConfig, "loadPersonaConfigDoc").mockReturnValue(load.promise);
		try {
			const showStatus = vi.fn<(message: string) => void>();
			const ctx = createInteractiveModeContext({
				editor,
				settings: Settings.isolated(),
				session: { getAvailableThinkingLevels: () => [], getAvailableModels: () => [] },
				statusLine: { updateSettings: () => {}, getPreviewLines: () => [], describePreview: () => ({ k: "text" }) },
				dictationSpaceHold: vi.fn(),
				ui: h.tui,
				showStatus,
			});
			const controller = new SelectorController(ctx);
			ctx.navigateMenuHistory = direction => controller.navigateMenuHistory(direction);
			new InputController(ctx).setupKeyHandlers();
			controller.showSettingsSelector("project");
			await h.until(() => h.tui.getFocused() instanceof settingsSelector.SettingsSelectorComponent);

			// Put Settings between two real history destinations so either shortcut would leave it.
			const next: Component = { render: () => ["Next menu"], handleInput: () => {} };
			controller.openMenu("git", () => {})?.mount(next, () => h.tui.showOverlay(next));
			expect(controller.navigateMenuHistory(-1)).toBe(true);
			await h.until(() => h.tui.getFocused() instanceof settingsSelector.SettingsSelectorComponent);
			const settings = h.tui.getFocused();
			const sf = h.terminal.surface!;
			const editorId = h.find(node => node.k === "editor")!.id;
			const prefsId = h.find(node => node.k === "prefs")!.id;
			const focusComposer = () => h.event({ ev: "focus", sf, id: editorId });
			h.event({ ev: "action", sf, id: prefsId, act: "page", value: "providers" });
			focusComposer();
			expect(h.tui.getFocused()).toBe(editor);
			const openLink = () => h.event({ ev: "action", sf, id: prefsId, act: "edit", value: "live.persona" });
			const expectHistoryHeld = () => {
				showStatus.mockClear();
				h.tui.injectDebugInput("\x0f"); // Ctrl+O
				h.tui.injectDebugInput("\x1bo"); // Alt+O
				expect(showStatus.mock.calls).toEqual([
					["Finish or cancel the prompt first"],
					["Finish or cancel the prompt first"],
				]);
				expect(h.tui.getFocused()).toBe(settings);
			};
			openLink();
			expect(h.tui.getFocused()).toBe(settings);
			expect(h.find(node => node.k === "prefs")).toBeUndefined();
			focusComposer();
			expect(h.tui.getFocused()).toBe(settings);
			expectHistoryHeld();
			h.tui.injectDebugInput(ESC);
			await h.render();
			expect(h.tui.getFocused()).toBe(settings);
			expect(h.find(node => node.k === "prefs")).toBeDefined();

			openLink();
			load.resolve({ entries: [] });
			await h.until(() =>
				h.findAll(node => node.k === "rows").some(node => JSON.stringify(node.p).includes("Save & apply")),
			);
			focusComposer();
			expect(h.tui.getFocused()).toBe(settings);
			expectHistoryHeld();
			h.tui.injectDebugInput(ESC);
			await h.render();
			expect(h.find(node => node.k === "prefs")).toBeDefined();
			expect(h.tui.getFocused()).toBe(settings);
			h.tui.injectDebugInput(ESC);
			await h.render();
		} finally {
			h.stop();
		}
	});

	it.each([
		{
			tab: "providers",
			id: "live.persona",
			setting: cfgLivePersona,
			user: "Codex",
			project: "default",
			session: "Codex",
		},
		{
			tab: "model",
			id: "personality",
			setting: cfgPersonality,
			user: "friendly",
			project: "default",
			session: "pragmatic",
		},
	])("Inherit removes only the Project $id selection, not an explicit default or another layer", async fixture => {
		const settings = Settings.isolated();
		settings.writeScopeValue(fixture.setting, fixture.user, "global");
		settings.writeScopeValue(fixture.setting, fixture.project, "project");
		settings.writeScopeValue(fixture.setting, fixture.session, "session");
		const { component, action, waitForFrame } = await openSettingsChildFixture(settings);
		action("page", fixture.tab);
		action("edit", fixture.id);
		await waitForFrame("Esc back to Settings");
		expect(settings.readScopeValue(fixture.setting, "project")).toBe("default");
		press(component, "\x1b[F", "\x1b[A", "\r"); // End, Up, Enter: Inherit.
		await waitForFrame("This scope now inherits.");
		expect(settings.readScopeValue(fixture.setting, "project")).toBeUndefined();
		expect(settings.readScopeValue(fixture.setting, "global")).toBe(fixture.user);
		expect(settings.readScopeValue(fixture.setting, "session")).toBe(fixture.session);
		expect(settings.resolveFileScopeValue(fixture.setting, "project").value).toBe(fixture.user);
		press(component, ESC, ESC);
	});

	it("preserves a held Live Persona search result alongside a matching tool until the query changes", async () => {
		const name = "xyzzyjqa";
		const settings = Settings.isolated();
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: { [name]: { instructions: "Test instructions." } } },
			"project",
		);
		settings.writeScopeValue(cfgLivePersona, name, "project");
		const tool = `${name}_tool`;
		const { component, action, frame, waitForFrame } = await openSettingsChildFixture(settings, "project", [
			{ name: tool, origin: "extension", route: "direct", registered: true },
		]);
		press(component, "/", ...name, "\r");
		expect(frame()).toContain(`${name} (project) →`);
		expect(frame()).toContain(tool);
		const parent = component.navigationSnapshot();
		action("edit", "live.persona");
		await waitForFrame("Save & apply");
		press(component, DOWN, " ", "s");
		await waitForFrame("Codex' selected in project scope");
		press(component, ESC);
		expect(component.navigationSnapshot()).toEqual(parent);
		expect(frame()).toContain("Codex (project) →");
		expect(frame()).toContain(tool);
		press(component, "/", "z", "\r");
		expect(frame()).not.toContain("Codex (project) →");
		press(component, ESC, ESC);
	});

	it("drops held User-only search matches when Settings switches to Project", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgCodexResetsAutoRedeem5h, "no", "global");
		const { component, action, change, frame, waitForFrame } = await openSettingsChildFixture(settings, "global");
		press(component, "/", "re:Live Persona|Codex Auto-Redeem", "\r");
		expect(frame()).toContain("Codex Auto-Redeem Saved Resets (5h)");
		action("edit", "live.persona");
		await waitForFrame("Esc back to Settings");
		press(component, ESC);
		expect(frame()).toContain("Codex Auto-Redeem Saved Resets (5h)");

		press(component, "\x13");
		expect(frame()).toContain("[ Project ]");
		expect(frame()).not.toContain("Codex Auto-Redeem Saved Resets (5h)");
		expect(frame()).toContain("Live Persona");
		change(cfgCodexResetsAutoRedeem5h.id, "yes");
		expect(settings.readScopeValue(cfgCodexResetsAutoRedeem5h, "project")).toBeUndefined();
		expect(settings.readScopeValue(cfgCodexResetsAutoRedeem5h, "global")).toBe("no");
		press(component, ESC, ESC);
	});

	it("saves a Live Persona draft deletion after Inherit without writing a selection", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: { iris: { instructions: "Project Iris" } } },
			"project",
		);
		settings.writeScopeValue(cfgLivePersona, "iris", "global");
		settings.writeScopeValue(cfgLivePersona, "Codex", "project");
		const { component, action, frame, waitForFrame } = await openSettingsChildFixture(settings);
		action("page", "providers");
		action("edit", "live.persona");
		await waitForFrame("Save & apply");
		press(component, DOWN, DOWN, "\x1b[3~", "\x1b[3~"); // Delete the Project definition in the draft.
		expect(frame()).not.toContain("iris");
		press(component, "\x1b[F", "\x1b[A", "\r"); // End, Up, Enter: Inherit.
		await waitForFrame("This scope now inherits.");
		expect(frame()).not.toContain("● iris"); // The inherited name may appear in the title, never as an owned row.
		press(component, "s");
		await waitForFrame("Saved 0 live personas.");
		expect(settings.readScopeValue(cfgLivePersonaDefinitions, "project")).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("iris");

		press(component, "\x1b[H", DOWN, " ", "s"); // An explicit selection still overrides inheritance.
		await waitForFrame("Codex' selected in project scope");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBe("Codex");
		press(component, ESC, ESC);
	});

	it.each(["selection only", "after definitions"])(
		"rebinds the open Live roster after a concurrent addition (%s)",
		async when => {
			await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "live-rebind-"));
			const options = { agentDir: path.join(tmp.path, "agent"), cwd: tmp.path };
			const settings = await Settings.loadIsolated(options);
			await createLivePersonaFeature(settings).saveAll("project", { personas: { iris: { instructions: "Iris" } } });
			const { component, action, waitForFrame } = await openSettingsChildFixture(settings);
			try {
				action("page", "providers");
				action("edit", "live.persona");
				await waitForFrame("Save & apply");
				press(component, DOWN, DOWN, " ");
				if (when === "after definitions") press(component, "\r", "\r", "\x15", "iris2", "\r", ESC);
				const persist = settings.persistWithReceipt.bind(settings);
				let writes = 0;
				settings.persistWithReceipt = async mutate => {
					if (++writes === (when === "selection only" ? 1 : 2)) {
						const concurrent = await Settings.loadIsolated(options);
						await createLivePersonaFeature(concurrent).clone("default", "bob", "project");
					}
					return persist(mutate);
				};
				press(component, "s");
				const saved = await waitForFrame("selected in project scope");
				expect(saved).toContain("bob");
				// Bob sorts before Iris; the highlight must still be on Iris.
				press(component, "\r", "\r", "\x15", "fern", "\r", ESC, "s");
				await waitForFrame("Saved 2 live personas.");
				const durable = await Settings.loadReadOnly(options);
				expect(durable.readScopeValue(cfgLivePersonaDefinitions, "project")).toMatchObject({
					personas: { fern: { instructions: "Iris" }, bob: { instructions: expect.any(String) } },
				});
			} finally {
				component.dispose();
			}
		},
	);

	it("reports a saved Live edit and keeps editing the same row after a concurrent deletion", async () => {
		await using tmp = await fs.mkdtempDisposable(path.join(os.tmpdir(), "live-delete-rebind-"));
		const options = { agentDir: path.join(tmp.path, "agent"), cwd: tmp.path };
		const settings = await Settings.loadIsolated(options);
		await createLivePersonaFeature(settings).saveAll("project", {
			personas: { bob: { instructions: "Bob" }, iris: { instructions: "Iris" }, zoe: { instructions: "Zoe" } },
		});
		const { component, action, waitForFrame } = await openSettingsChildFixture(settings);
		try {
			action("page", "providers");
			action("edit", "live.persona");
			await waitForFrame("Save & apply");
			press(component, DOWN, DOWN, DOWN, "\r", "\r", "\x15", "fern", "\r");
			const persist = settings.persistWithReceipt.bind(settings);
			settings.persistWithReceipt = async mutate => {
				const receipt = await persist(mutate);
				settings.persistWithReceipt = persist;
				const concurrent = await Settings.loadIsolated(options);
				await createLivePersonaFeature(concurrent).delete("bob", "project");
				return receipt;
			};
			press(component, "s");
			const saved = await waitForFrame(/Saved \d+ live personas|Not saved/);
			expect(saved).toContain("Saved 3 live personas.");
			expect(saved).not.toContain("reopen");
			// The same detail page now refers to the preceding index, not Zoe.
			press(component, "\r", "\x15", "fern2", "\r", ESC, "s");
			await waitForFrame("Saved 2 live personas.");
			const durable = await Settings.loadReadOnly(options);
			const { items } = await createLivePersonaFeature(durable).data("project");
			expect(items.filter(item => !item.builtin).map(item => [item.name, item.instructions])).toEqual([
				["fern2", "Iris"],
				["zoe", "Zoe"],
			]);
		} finally {
			component.dispose();
		}
	});

	it("keeps a renamed inherited Live Persona inactive until explicitly selected", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(
			cfgLivePersonaDefinitions,
			{ personas: { iris: { instructions: "Project Iris" } } },
			"project",
		);
		settings.writeScopeValue(cfgLivePersona, "iris", "global");
		settings.writeScopeValue(cfgLivePersona, "Codex", "project");
		const { component, action, waitForFrame, frame } = await openSettingsChildFixture(settings);
		try {
			action("page", "providers");
			action("edit", "live.persona");
			await waitForFrame("Save & apply");
			press(component, "\x1b[F", "\x1b[A", "\r"); // End, Up, Enter: Inherit.
			expect(await waitForFrame("This scope now inherits.")).toContain("● iris");

			press(component, "\x1b[H", DOWN, DOWN, "\r", "\r"); // Iris → Name.
			press(component, "\x15", "fern", "\r", ESC, "s"); // Ctrl+U replaces the whole name.
			const saved = await waitForFrame("Saved 1 live persona.");
			expect(saved).toContain("● default");
			expect(saved).toContain("○ fern");
			expect(settings.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
			expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("iris");

			press(component, " ");
			expect(frame()).toContain("● fern");
			press(component, "s");
			await waitForFrame("fern' selected in project scope");
			expect(settings.readScopeValue(cfgLivePersona, "project")).toBe("fern");
			expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("iris");
		} finally {
			component.dispose();
		}
	});

	it.each(["escape", "history"] as const)(
		"refreshes the Live Persona link until Settings leaves via %s",
		async via => {
			const settings = Settings.isolated();
			settings.writeScopeValue(
				cfgLivePersonaDefinitions,
				{ personas: { iris: { instructions: "Iris instructions." } } },
				"project",
			);
			settings.writeScopeValue(cfgLivePersona, "iris", "project");
			const { controller, component, action, frame, waitForFrame, overlayStack } =
				await openSettingsChildFixture(settings);
			action("page", "providers");
			component.handleNativeEvent({ type: "select", key: "", item: "live.persona" });
			expect(frame()).toContain("iris (project) →");

			const feature = createLivePersonaFeature(settings);
			await feature.saveAll("project", { personas: {} });
			await waitForFrame("iris (missing, project) → default in effect");
			await feature.saveAll("project", { personas: { iris: { instructions: "Iris is available again." } } });
			await waitForFrame("iris (project) →");

			if (via === "escape") press(component, ESC);
			else expect(controller.navigateMenuHistory(-1)).toBe(true);
			expect(overlayStack).toHaveLength(0);
			const refresh = spyOn(component, "refreshValues");
			await feature.saveAll("project", { personas: {} });
			expect(refresh).not.toHaveBeenCalled();
		},
	);

	it("names a dangling Live Persona setting separately from its actual fallback", async () => {
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgLivePersona, "Codex", "project");
		settings.writeScopeValue(cfgLivePersona, "deleted-name", "session");
		const { component, action } = await openSettingsChildFixture(settings);
		action("page", "providers");
		const prefs = component.describe(prefsContext);
		if (prefs.k !== "prefs") throw new Error("Expected native Settings");
		const link = prefs.p?.sections.flatMap(section => section.rows).find(row => row.id === "live.persona");
		expect(link?.control).toEqual({
			k: "action",
			act: "edit",
			label: "Codex · deleted-name (missing, session) → default in effect →",
		});
		expect(settings.readScopeValue(cfgLivePersona, "session")).toBe("deleted-name");
		press(component, ESC);
	});

	it("flushes and reloads the session settings sidecar with Ctrl+G after switching scope with Ctrl+S", async () => {
		const themes = Promise.resolve(["dark"]);
		spyOn(themeModule, "getAvailableThemes").mockReturnValue(themes);
		let editorInput: string | undefined;
		const openEditor = spyOn(externalEditor, "openEditorOnPath").mockImplementation(async (_command, filePath) => {
			editorInput = await Bun.file(filePath).text();
			await Bun.write(filePath, editorInput.replace("colorBlindMode: false", "colorBlindMode: true"));
			return 0;
		});
		const editorClosed = Promise.withResolvers<void>();
		const agentDir = getAgentDir();
		await fs.mkdir(agentDir, { recursive: true });
		const dir = await fs.mkdtemp(path.join(agentDir, "settings-open-"));
		try {
			const settings = await Settings.loadIsolated({ agentDir: dir, cwd: dir });
			const sidecar = path.join(dir, "session/settings.yml");
			await Bun.write(sidecar, "colorBlindMode: false\n");
			await settings.attachSessionFile(path.join(dir, "session.jsonl"));
			settings.writeScopeValue(cfgAutoResume, true, "session");
			const { ui, mounted } = overlayUi();
			const environment = new SessionEnvironment({ VISUAL: "test-editor" });
			const ctx = createInteractiveModeContext({
				settings,
				session: { environment, getAvailableThinkingLevels: () => [], getAvailableModels: () => [] },
				ui: { ...ui, stop: () => {}, start: () => editorClosed.resolve() },
			});
			new SelectorController(ctx).showSettingsSelector("project");
			const component = await mounted;
			press(component, "\x13", "\x07"); // Ctrl+S, Ctrl+G
			await editorClosed.promise;
			expect(openEditor).toHaveBeenCalledWith("test-editor", sidecar, environment.snapshot());
			expect(editorInput).toContain("autoResume: true");
			expect(settings.resolveFileScopeValue(cfgColorBlindMode, "session")).toEqual({
				value: true,
				source: "session",
			});
			component.dispose?.();
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("distinguishes unsupported settings reload hosts from failed reloads", async () => {
		const themes = Promise.resolve(["dark"]);
		spyOn(themeModule, "getAvailableThemes").mockReturnValue(themes);
		const broadcast = spyOn(settingsReload, "broadcastSettingsReload").mockResolvedValue({
			notified: 2,
			unsupported: 1,
			failed: 1,
		});
		let callbacks: settingsSelector.SettingsCallbacks | undefined;
		spyOn(settingsSelector, "SettingsSelectorComponent").mockImplementation(function (...args: unknown[]) {
			callbacks = args[1] as settingsSelector.SettingsCallbacks;
			return { render: () => [], dispose: () => {} };
		} as never);
		const { ui, mounted } = overlayUi();
		const ctx = createInteractiveModeContext({
			settings: Settings.isolated(),
			session: { getAvailableThinkingLevels: () => [], getAvailableModels: () => [] },
			ui,
		});
		new SelectorController(ctx).showSettingsSelector("global");
		await mounted;
		expect(await callbacks?.onApply?.("session")).toBe("Session scope is local — no broadcast needed");
		expect(broadcast).not.toHaveBeenCalled();
		expect(await callbacks?.onApply?.("global")).toBe("Applied to 2 sessions; 1 need restart/upgrade; 1 failed");
		expect(broadcast).toHaveBeenCalledWith("global", ctx.sessionManager.getCwd());
	});

	it("offers Native, then each todo backend under its label (or its id) with its description, once startup-deferred extensions have bound", async () => {
		spyOn(themeModule, "getAvailableThemes").mockResolvedValue(["dark"]);
		const opened = Promise.withResolvers<Component>();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.registerTodoBackend({ id: "tracker", label: "Tracker", description: "Mirrors todos", replace() {} });
				pi.registerTodoBackend({ id: "plain", replace() {} });
			},
			process.cwd(),
			new EventBus(),
			new ExtensionRuntime(),
		);
		// The extension is startup-deferred: its backends register only when the session binds it.
		const backends = new Map<string, { extension: Extension; definition: TodoBackendDefinition }>();
		let pending = true;
		const ctx = createInteractiveModeContext({
			session: {
				getAvailableThinkingLevels: () => [],
				getAvailableModels: () => [],
				extensionRunner: { getTodoBackends: () => backends },
				get hasPendingDeferredExtensions() {
					return pending;
				},
				loadDeferredExtensions: async () => {
					for (const [id, definition] of extension.todoBackends ?? []) backends.set(id, { extension, definition });
					pending = false;
				},
			},
			ui: {
				showOverlay: (component: Component, _options?: OverlayOptions): OverlayHandle => {
					opened.resolve(component);
					return { hide: () => {}, setHidden: () => {}, isHidden: () => false };
				},
				setFocus: () => {},
			},
		});

		new SelectorController(ctx).showSettingsSelector();
		const settings = await opened.promise;
		if (!(settings instanceof settingsSelector.SettingsSelectorComponent))
			throw new Error("the settings menu did not open");
		settings.handleNativeEvent({ type: "action", key: "", act: "page", value: "tools", mods: [] });
		const page = settings.describe({
			cols: 120,
			reduceMotion: false,
			dark: true,
			supports: () => true,
			feature: () => true,
		});
		if (page.k !== "prefs" || !page.p) throw new Error(`described ${page.k}, not prefs`);
		const control = page.p.sections.flatMap(section => section.rows).find(row => row.id === "todo.backend")?.control;
		if (control?.k !== "choice") throw new Error("todo.backend is not a choice row");

		expect(control.options.slice(1)).toEqual([
			{ value: "tracker", label: "Tracker", detail: "Mirrors todos" },
			{ value: "plain", label: "plain", detail: undefined },
		]);
		expect(control.options[0]?.value).toBe("native");
	});

	// Regression: clicking Tern's composer model chip again while the picker was
	// still opening (or already open) stacked another picker per click.
	it("opens one model picker per close, focusing it on repeat requests", () => {
		const { ui, shown, setFocus } = overlayUi();
		const controller = new SelectorController(pickerContext(ui));

		controller.showModelSelector({ temporaryOnly: true });
		controller.showModelSelector({ temporaryOnly: true });
		expect(shown).toHaveLength(1);
		expect(setFocus).toHaveBeenLastCalledWith(shown[0]);

		shown[0]?.handleInput?.("\x1b");
		controller.showModelSelector({ temporaryOnly: true });
		expect(shown).toHaveLength(2);
	});

	it("unsubscribes the compact picker on cancel and when menu history leaves it", () => {
		const { ui, shown } = overlayUi();
		const unsubscribe = vi.fn();
		const subscribe = vi.fn((_listener: () => void) => unsubscribe);
		const controller = new SelectorController(pickerContext(ui, subscribe));

		controller.showModelSelector({ temporaryOnly: true });
		expect(subscribe).toHaveBeenCalledTimes(1);
		shown[0]?.handleInput?.("\x03");
		expect(unsubscribe).toHaveBeenCalledTimes(1);

		controller.showModelSelector({ temporaryOnly: true });
		expect(subscribe).toHaveBeenCalledTimes(2);
		expect(controller.navigateMenuHistory(-1)).toBe(true);
		expect(unsubscribe).toHaveBeenCalledTimes(2);
	});

	it("raises an open model picker another overlay covers instead of focusing it hidden", () => {
		const { ui, overlayStack } = overlayUi();
		const controller = new SelectorController(pickerContext(ui));
		controller.showModelSelector({ temporaryOnly: true });
		const picker = overlayStack[0]?.component;
		ui.showOverlay({ render: () => [], invalidate: () => {} });

		controller.showModelSelector({ temporaryOnly: true });
		expect(overlayStack).toHaveLength(2);
		expect(overlayStack.at(-1)?.component).toBe(picker);
	});

	it("opens one agents dashboard while it loads, and opens again after a failed load", async () => {
		const { ui, shown } = overlayUi();
		const controller = new SelectorController(createInteractiveModeContext({ ui }));
		const failed = Promise.withResolvers<AgentsHubComponent>();
		const create = spyOn(AgentsHubComponent, "create").mockReturnValue(failed.promise);

		const first = controller.showAgentsDashboard();
		await controller.showAgentsDashboard();
		expect(create).toHaveBeenCalledTimes(1);
		failed.reject(new Error("discovery failed"));
		await expect(first).rejects.toThrow("discovery failed");

		create.mockResolvedValue(Object.create(AgentsHubComponent.prototype));
		await controller.showAgentsDashboard();
		expect(create).toHaveBeenCalledTimes(2);
		expect(shown).toHaveLength(1);
	});

	// Regression: a second /usage (or status-line cost click) while the dashboard
	// was open stacked another fullscreen dashboard on top of the first.
	it("opens one usage dashboard per close, focusing it on repeat requests", () => {
		spyOn(activityClient, "loadDailyActivity").mockResolvedValue(undefined);
		const { ui, shown, setFocus } = overlayUi();
		const controller = new SelectorController(
			createInteractiveModeContext({
				session: {
					model: undefined,
					getUsageReportingModelSelectors: () => [],
					fetchUsageReports: async () => null,
					modelRegistry: {
						authStorage: {
							credentials: { all: () => ({}) },
							usage: { providerFor: () => undefined },
							oauth: { identity: () => undefined },
						},
					},
				},
				ui,
			}),
		);
		const reports = [{ provider: "anthropic", fetchedAt: Date.now(), limits: [] }];

		controller.showUsageDashboard(reports);
		controller.showUsageDashboard(reports);
		expect(shown).toHaveLength(1);
		expect(setFocus).toHaveBeenLastCalledWith(shown[0]);

		shown[0]?.handleInput?.("\x1b");
		controller.showUsageDashboard(reports);
		expect(shown).toHaveLength(2);
	});
});
