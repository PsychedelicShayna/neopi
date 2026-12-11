import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, logger } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest, Settings, type SettingsScope } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSessionModelPicker } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { Component, OverlayHandle, OverlayOptions, TUI } from "@oh-my-pi/pi-tui";
import { AgentsHubComponent } from "@oh-my-pi/pi-tui/overlays/agents-hub";
import type { ModelPickerRegistry } from "@oh-my-pi/pi-tui/overlays/model-picker";
import type { DescribeContext } from "@oh-my-pi/pi-tui/native/node";
import type { PersonaConfigDoc } from "@oh-my-pi/pi-tui/overlays/persona-config";
import { cfgLivePersona } from "@oh-my-pi/pi-coding-agent/live/settings";
import {
	createLivePersonaFeature,
	LivePersonaStore,
	type LivePersonaState,
} from "@oh-my-pi/pi-coding-agent/live/personas";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { TspHarness } from "../../tui/test/native/tsp-harness";
import * as personaConfig from "@oh-my-pi/pi-coding-agent/neopi/persona-config";
import { cfgCodexResetsAutoRedeem5h, cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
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

/** Isolate definition I/O so these controller tests exercise only their temporary Settings files. */
function stubLivePersonaStore(personas: LivePersonaState["personas"] = {}, afterRead?: () => Promise<void>) {
	let saved: LivePersonaState = { schemaVersion: 1, personas };
	const peek = spyOn(LivePersonaStore.prototype, "peek").mockImplementation(async () => structuredClone(saved));
	spyOn(LivePersonaStore.prototype, "read").mockImplementation(async () => {
		const state = structuredClone(saved);
		await afterRead?.();
		return state;
	});
	spyOn(LivePersonaStore.prototype, "write").mockImplementation(async value => {
		saved = structuredClone(value);
	});
	return { peek, savedPersonas: () => saved.personas };
}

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
	const waitForFrame = (text: string) => {
		const ready = Promise.withResolvers<string>();
		onRender = () => {
			const current = frame();
			if (!current.includes(text)) return;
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

/** The draft file once autosave has written a state matching `ready`. */
async function waitForDraft(
	draftPath: string,
	ready: (draft: StatusLineEditorDraft) => boolean,
): Promise<StatusLineEditorDraft> {
	const store = new StatusLineDraftStore(draftPath);
	for (let attempt = 0; attempt < 200; attempt++) {
		const draft = await store.read();
		if (draft && ready(draft)) return draft;
		await Bun.sleep(5);
	}
	throw new Error(`No matching status-line draft at ${draftPath}`);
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
			press(shown[0]!, "\r", DOWN);
			const beforeMove = await waitForDraft(statusLineDraftPath(getAgentDir()), saved => saved.selected === "model");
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
				press(shown[0]!, "\r", DOWN);
				const beforeMove = await waitForDraft(statusLineDraftPath(dir), saved => saved.selected === "model");
				press(shown[0]!, ...Array.from({ length: beforeMove.left.length }, () => "\x1b[C"), "s");
				await failed.promise;
				expect(handles.map(handle => handle.get(isolated))).toEqual(before);
				expect(handles.map(handle => isolated.isConfigured(handle))).toEqual(handles.map(() => configured));
				expect(ui.overlayStack).toHaveLength(1);
				expect(flush).toHaveBeenCalledTimes(2);
				expect(warning).toHaveBeenCalledTimes(configured ? 0 : 1);
				press(shown[0]!, ESC, "n");
				expect(ui.overlayStack).toHaveLength(0);
				flush.mockRestore();
				await isolated.flush();
				const reloaded = await Settings.loadReadOnly({ agentDir: dir, cwd: dir });
				expect(handles.map(handle => handle.get(reloaded))).toEqual(before);
				expect(handles.map(handle => reloaded.isConfigured(handle))).toEqual(handles.map(() => configured));
				const draft = await waitForDraft(statusLineDraftPath(dir), saved => saved.right[0]?.id === "model");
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
			press(shown[0]!, ESC, "n");
			await waitForDraft(statusLineDraftPath(getAgentDir()), draft => draft.left[0]?.enabled === false);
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
			press(shown[0]!, "n");
			expect(ui.overlayStack).toHaveLength(0);
			expect(statusLine.getEffectiveSettings()).toEqual(original);
			expect(syncComposerShape).toHaveBeenLastCalledWith("band");
			expect(cfgComposerShape.get(isolated)).toBe("band");
			expect(cfgStatusLinePreset.get(isolated)).toBe("default");
			const draft = await waitForDraft(statusLineDraftPath(getAgentDir()), saved => saved.composerShape === "box");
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
			expect(controller.navigateMenuHistory(-1)).toBe(true);
			expect(ui.overlayStack).toHaveLength(0);
			expect(setFocus).toHaveBeenLastCalledWith(ctx.editorContainer.children[0] ?? ctx.editor);
			expect(statusLine.getEffectiveSettings()).toEqual(active);
			expect(cfgComposerShape.get(isolated)).toBe("band");
			const draft = await waitForDraft(statusLineDraftPath(dir), saved => saved.query === "model");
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
			press(first.shown[0]!, DOWN, "\t", ...Array.from({ length: 30 }, () => "\x7f"), ...typed, "\r", ESC, "n");
			await waitForDraft(
				statusLineDraftPath(dir),
				saved => saved.usageTemplates["usage:anthropic:5h"] !== undefined,
			);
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

	it.each(["before save", "during the final read"] as const)(
		"refuses a live selection write after the session sidecar is rebound %s",
		async when => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "persona-save-target-"));
			const releaseRead = Promise.withResolvers<void>();
			try {
				const settings = await Settings.loadIsolated({ agentDir: dir, cwd: dir });
				let saveReads: number | undefined;
				const paused = Promise.withResolvers<void>();
				stubLivePersonaStore({}, async () => {
					if (saveReads !== undefined && ++saveReads === 3) {
						paused.resolve();
						await releaseRead.promise;
					}
				});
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
					saveReads = 0;
					press(component, "s");
					await paused.promise;
					await settings.attachSessionFile(restoredTranscript);
					releaseRead.resolve();
				}
				await waitForFrame("The project or session changed");
				expect(await Bun.file(restoredSidecar).text()).toBe(original);
				expect(settings.readScopeValue(cfgLivePersona, "session")).toBeUndefined();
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
		stubLivePersonaStore({ [name]: { instructions: "Test instructions." } });
		const settings = Settings.isolated();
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
		stubLivePersonaStore();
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
		const store = stubLivePersonaStore({ iris: { instructions: "Iris instructions." } });
		const settings = Settings.isolated();
		settings.writeScopeValue(cfgLivePersona, "iris", "global");
		settings.writeScopeValue(cfgLivePersona, "Codex", "project");
		const { component, action, frame, waitForFrame } = await openSettingsChildFixture(settings);
		action("page", "providers");
		action("edit", "live.persona");
		await waitForFrame("Save & apply");
		press(component, DOWN, DOWN, "\x1b[3~", "\x1b[3~"); // Delete the inherited definition in the draft.
		expect(frame()).not.toContain("iris");
		press(component, "\x1b[F", "\x1b[A", "\r"); // End, Up, Enter: Inherit.
		await waitForFrame("This scope now inherits.");
		expect(frame()).not.toContain("iris");
		press(component, "s");
		await waitForFrame("Saved 0 live personas.");
		expect(store.savedPersonas()).toEqual({});
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBeUndefined();
		expect(settings.readScopeValue(cfgLivePersona, "global")).toBe("iris");

		press(component, "\x1b[H", DOWN, " ", "s"); // An explicit selection still overrides inheritance.
		await waitForFrame("Codex' selected in project scope");
		expect(settings.readScopeValue(cfgLivePersona, "project")).toBe("Codex");
		press(component, ESC, ESC);
	});

	it("keeps a renamed inherited Live Persona inactive until explicitly selected", async () => {
		stubLivePersonaStore({ iris: { instructions: "Iris instructions." } });
		const settings = Settings.isolated();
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
			const store = stubLivePersonaStore({ iris: { instructions: "Iris instructions." } });
			const settings = Settings.isolated();
			settings.writeScopeValue(cfgLivePersona, "iris", "project");
			const { controller, component, action, frame, waitForFrame, overlayStack } =
				await openSettingsChildFixture(settings);
			action("page", "providers");
			component.handleNativeEvent({ type: "select", key: "", item: "live.persona" });
			expect(frame()).toContain("iris (project) →");

			const feature = createLivePersonaFeature(undefined, settings);
			await feature.saveAll({});
			await waitForFrame("iris (missing, project) → default in effect");
			await feature.saveAll({ iris: { instructions: "Iris is available again." } });
			await waitForFrame("iris (project) →");

			if (via === "escape") press(component, ESC);
			else expect(controller.navigateMenuHistory(-1)).toBe(true);
			expect(overlayStack).toHaveLength(0);
			const inspections = store.peek.mock.calls.length;
			await feature.saveAll({});
			expect(store.peek).toHaveBeenCalledTimes(inspections);
		},
	);

	it("names a dangling Live Persona setting separately from its actual fallback", async () => {
		stubLivePersonaStore();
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
