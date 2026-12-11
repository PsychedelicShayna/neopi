import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { beforeAll, afterAll, describe, expect, it, beforeEach, afterEach, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getInstalledPluginsRegistryPath,
	MarketplaceManager,
	readInstalledPluginsRegistry,
	writeInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/model-browser-source";
import { cfgSettingsDefaultScope } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AdvisorScopeOverlayComponent, type AdvisorConfigFile } from "@oh-my-pi/pi-tui/overlays/advisor-scopes";
import {
	SelectorController,
	type MenuHost,
	type MenuKind,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { SettingsList, type SettingsListTheme } from "@oh-my-pi/pi-tui/components/settings-list";
import type { Component, OverlayHandle, OverlayOptions, TUI } from "@oh-my-pi/pi-tui";
import type { DescribeContext, NativeUiEvent } from "@oh-my-pi/pi-tui/native/node";
import { AgentsHubComponent } from "@oh-my-pi/pi-tui/overlays/agents-hub";
import { ModelHubComponent, type ModelHubSource } from "@oh-my-pi/pi-tui/overlays/model-hub";
import { PersonaConfigOverlayComponent } from "@oh-my-pi/pi-tui/overlays/persona-config";
import { PluginSelectorComponent } from "@oh-my-pi/pi-tui/overlays/plugin-selector";
import { SettingsSelectorComponent } from "@oh-my-pi/pi-tui/overlays/settings-selector";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import * as piUtils from "@oh-my-pi/pi-utils";
import * as personaGeneration from "@oh-my-pi/pi-coding-agent/live/persona-generation";
import { BUILTIN_PERSONALITIES } from "@oh-my-pi/pi-coding-agent/neopi/personalities";
import { PersonaStore } from "@oh-my-pi/pi-coding-agent/neopi/persona";
import { PERSONA_STATE_FILE } from "@oh-my-pi/pi-coding-agent/session/definition-artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { listCustomPersonalitiesForScope } from "@oh-my-pi/pi-coding-agent/neopi/personality-settings";
import { cfgCustomPersonalities } from "@oh-my-pi/pi-coding-agent/session/settings";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { AuthorOverrideMemory, type AuthorGenerationDeps } from "@oh-my-pi/pi-tui/overlays/author-generation";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { createInteractiveModeContext, type SessionOverrides } from "./helpers/interactive-mode-context";

const theme: SettingsListTheme = {
	label: text => text,
	value: text => text,
	description: text => text,
	cursor: ">",
	hint: text => text,
};

function harness(session?: SessionOverrides, sessionManager?: SessionManager, settings?: Settings) {
	const overlayStack: TUI["overlayStack"] = [];
	let focused: Component | null = null;
	const status: string[] = [];
	const inputListeners: Parameters<TUI["addInputListener"]>[0][] = [];
	const shown: Component[] = [];
	let onMount: ((component: Component) => void) | undefined;
	const nextMount = () => {
		const mounted = Promise.withResolvers<Component>();
		onMount = mounted.resolve;
		return mounted.promise;
	};
	const showOverlay = (component: Component, options?: OverlayOptions): OverlayHandle => {
		const entry = { component, options, preFocus: focused, hidden: false, released: false };
		overlayStack.push(entry);
		shown.push(component);
		focused = component;
		onMount?.(component);
		onMount = undefined;
		return {
			hide: () => {
				const at = overlayStack.indexOf(entry);
				if (at >= 0) overlayStack.splice(at, 1);
				focused = entry.preFocus;
			},
			setHidden: hidden => {
				entry.hidden = hidden;
			},
			isHidden: () => entry.hidden,
		};
	};
	const ctx = createInteractiveModeContext({
		session,
		sessionManager,
		settings,
		statusLine: { updateSettings: () => {} },
		ui: {
			overlayStack,
			showOverlay,
			getFocused: () => focused,
			hasOverlay: () => overlayStack.some(entry => !entry.hidden),
			setFocus: component => {
				focused = component;
			},
			addInputListener: listener => {
				inputListeners.push(listener);
				return () => {};
			},
			addStartListener: () => () => {},
		},
		showStatus: message => {
			status.push(message);
		},
	});
	const controller = new SelectorController(ctx);
	const menus = new Map<MenuKind, SettingsList>();
	const closes = new Map<MenuKind, () => void>();
	const open = (kind: MenuKind) => {
		const host = controller.openMenu(kind, () => open(kind));
		if (!host) return;
		let handle: OverlayHandle;
		const close = () => {
			host.close();
			handle.hide();
			controller.focusActiveEditorArea();
		};
		const list = new SettingsList(
			[
				{ id: "first", label: "First", currentValue: "off", values: ["off", "on"] },
				{
					id: "nested",
					label: "Nested",
					currentValue: "",
					submenu: (_value, done) =>
						new SettingsList(
							[
								{ id: "a", label: "Alpha", currentValue: "off", values: ["off", "on"] },
								{ id: "b", label: "Beta", currentValue: "off", values: ["off", "on"] },
							],
							4,
							theme,
							() => {},
							() => done(),
						),
				},
			],
			4,
			theme,
			() => {},
			close,
		);
		menus.set(kind, list);
		closes.set(kind, close);
		host.mount(list, () => {
			handle = showOverlay(list);
			return handle;
		});
	};
	return {
		controller,
		ctx,
		open,
		menus,
		closes,
		shown,
		status,
		overlayStack,
		showOverlay,
		inputListeners,
		focused: () => focused,
		nextMount,
	};
}

beforeAll(async () => {
	await Settings.init({ inMemory: true });
	await initTheme(false);
});

afterAll(() => {
	resetSettingsForTest();
});

it("blocks Ctrl+O, Alt+O and native Close during Settings Apply, even with composer focus", async () => {
	const h = harness({ getAvailableThinkingLevels: () => [], getAvailableModels: () => [] });
	Object.assign(h.ctx.editor, {
		setActionKeys: () => {},
		clearCustomKeyHandlers: () => {},
		setCustomKeyHandler: () => {},
		spaceHold: {},
	});
	h.ctx.dictationSpaceHold = () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} });
	h.ctx.navigateMenuHistory = direction => h.controller.navigateMenuHistory(direction);
	new InputController(h.ctx).setupKeyHandlers();
	const press = (data: string) => {
		for (const listener of h.inputListeners) if (listener(data)?.consume) return;
		h.focused()?.handleInput?.(data);
	};
	const back = "\x0f";
	const forward = "\x1bo";
	h.open("model-hub");
	const host = h.controller.openMenu("settings", () => {});
	if (!host) throw new Error("expected Settings host");
	const write = Promise.withResolvers<string>();
	const settled = Promise.withResolvers<void>();
	const apply = vi.fn(() => write.promise);
	let handle: OverlayHandle;
	const settings = new SettingsSelectorComponent(
		{
			settings: createSettingsHost(h.ctx.settings, "session"),
			plugins: createPluginSettingsHost(h.ctx.sessionManager.getCwd()),
			availableThinkingLevels: [],
			thinkingLevel: undefined,
			availableThemes: [],
			providers: [],
			requestRender: () => {
				if (screen().includes("Apply complete")) settled.resolve();
			},
		},
		{
			onApply: apply,
			onChange: () => {},
			onCancel: () => {
				host.close();
				handle.hide();
			},
		},
	);
	const screen = () => Bun.stripANSI(settings.render(138).join("\n"));
	host.mount(settings, () => (handle = h.showOverlay(settings)));
	settings.handleNativeEvent({ type: "action", key: "", act: "page", value: "files", mods: [] });
	settings.handleNativeEvent({ type: "activate", key: "", item: "edit.mode" });
	expect(settings.navigationSnapshot()).toMatchObject({ tab: "files", list: { submenuId: "edit.mode" } });
	press(back); // Now Settings has Models before it and the popup after it.
	expect(settings.navigationSnapshot()).toMatchObject({ tab: "files", list: { submenuId: null } });
	try {
		settings.handleInput("\x1b[17~"); // F6 in Settings.
		expect(settings.menuHistoryBlockedReason(undefined)).toBe("Applying…");
		expect(apply).toHaveBeenCalledWith("session");
		h.ctx.ui.setFocus(h.ctx.editor);
		for (const key of [back, forward]) {
			press(key);
			expect(h.status.at(-1)).toBe("Applying…");
			expect(h.overlayStack.some(entry => entry.component === settings)).toBe(true);
			expect(settings.navigationSnapshot()).toMatchObject({ tab: "files", list: { submenuId: null } });
		}
		settings.handleNativeEvent({ type: "action", key: "", act: "close", mods: [] });
		expect(h.overlayStack.some(entry => entry.component === settings)).toBe(true);
		expect(screen()).toContain("Applying…");
		write.resolve("Apply complete");
		await settled.promise;
		press(forward);
		expect(settings.navigationSnapshot()).toMatchObject({ tab: "files", list: { submenuId: "edit.mode" } });
	} finally {
		write.resolve("Apply complete");
		settings.dispose();
	}
});

it("Ctrl+O / Alt+O cannot move a dirty Advisor draft to a roster or another scope", async () => {
	const h = harness();
	Object.assign(h.ctx.editor, {
		setActionKeys: () => {},
		clearCustomKeyHandlers: () => {},
		setCustomKeyHandler: () => {},
		spaceHold: {},
	});
	h.ctx.dictationSpaceHold = () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} });
	h.ctx.navigateMenuHistory = direction => h.controller.navigateMenuHistory(direction);
	new InputController(h.ctx).setupKeyHandlers();
	const host = h.controller.openMenu("advisor-config", () => {});
	if (!host) throw new Error("expected Advisor history host");
	const file: AdvisorConfigFile = {
		path: "/config/WATCHDOG.yml",
		scope: "user",
		doc: { advisors: [{ name: "Review" }] },
	};
	let rendered: (() => void) | undefined;
	let saves = 0;
	const overlay = new AdvisorScopeOverlayComponent(
		h.ctx.ui,
		{
			getDefaultSystemPrompt: () => "Baseline",
			getAvailableModels: () => [],
			browserSource: createModelBrowserSource(h.ctx.settings),
			defaultToolNames: new Set(),
			scopedModels: [],
			availableToolNames: [],
		},
		[file],
		{
			loadFile: async () => structuredClone(file.doc),
			saveFile: async (_path, doc) => {
				file.doc = structuredClone(doc);
				saves++;
			},
			activationSets: {
				getRoles: () => [{ id: "default", label: "Default" }],
				getActiveRole: () => "default",
				getActiveScope: () => "user",
				load: async () => ({ ids: null, inherited: false, source: "User", globalEnabled: true, entries: [] }),
				save: async () => [],
				getOverrideNote: () => undefined,
			},
			apply: async () => {},
			close: () => {
				host.close();
			},
			notify: () => {},
			requestRender: () => {
				if (!overlay.blocksMenuHistory) rendered?.();
			},
		},
	);
	host.mount(overlay, () => h.showOverlay(overlay));
	const press = (data: string) => {
		for (const listener of h.inputListeners) if (listener(data)?.consume) return;
		h.focused()?.handleInput?.(data);
	};
	const pressAndRender = async (data: string | NativeUiEvent) => {
		const next = Promise.withResolvers<void>();
		const expectedSaves = saves + (data === "s" ? 1 : 0);
		rendered = () => {
			if (saves === expectedSaves) next.resolve();
		};
		if (typeof data === "string") press(data);
		else overlay.handleNativeEvent(data);
		await next.promise;
		rendered = undefined;
	};
	const screen = () =>
		overlay
			.render(180)
			.join("\n")
			.replace(/\x1b\[[0-9;]*m/g, "");
	const back = "\x0f"; // Ctrl+O.
	const forward = "\x1bo"; // Alt+O.
	const native: DescribeContext = {
		cols: 120,
		dark: true,
		reduceMotion: false,
		feature: () => false,
		supports: () => true,
	};
	const fallback: DescribeContext = { ...native, supports: kind => kind !== "prefs" && kind !== "picker" };
	const dirtyReason = "Save or discard advisor changes first.";

	await pressAndRender("\r");
	expect(screen()).toContain(file.path);
	press("\r");
	expect(screen()).toMatch(/Name +Review/);
	press(back);
	expect(screen()).not.toMatch(/Name +Review/);
	press(forward);
	expect(screen()).toMatch(/Name +Review/);
	press(back);

	press(" ");
	expect(overlay.nativeSheet(native)).toBe(false); // No `aside`: only the fullscreen editor is visible.
	const beforeVeto = overlay.describe(native);
	if (beforeVeto.k !== "prefs") throw new Error("expected the fullscreen native file editor");
	expect(beforeVeto.p?.lead).not.toBe(dirtyReason);
	expect(overlay.describe(fallback).k).toBe("card");
	press(back);
	expect(screen()).toContain(file.path);
	expect(screen()).not.toContain("Scope:");
	expect(screen()).toContain("Save or discard");
	expect(overlay.describe(native)).toMatchObject({ k: "prefs", p: { lead: dirtyReason } });
	expect(overlay.describe(fallback).c).toContainEqual(
		expect.objectContaining({ k: "text", p: expect.objectContaining({ spans: [{ t: dirtyReason, s: "warning" }] }) }),
	);
	await pressAndRender("s");
	const afterSave = overlay.describe(native);
	expect(afterSave.k === "prefs" && afterSave.p?.lead).toBe(beforeVeto.p?.lead);
	press(back);
	expect(screen()).toContain("[ User ]");
	press("\x13"); // Ctrl+S: Project on the unlocked roster.
	expect(screen()).toContain("[ Project ]");
	press(forward);
	expect(screen()).toContain(file.path);
	press(" ");
	press(back);
	expect(screen()).not.toContain("Scope:");
	expect(screen()).toContain("unsaved");
	expect(screen()).toContain("Save or discard");
	await pressAndRender("s");
	press(back);
	expect(screen()).not.toContain("Scope:");
	expect(screen()).toContain("Return to the roster before changing scope");
	press("\x1b"); // Explicitly unwind the file editor to its own scope.
	expect(screen()).toContain("[ User ]");

	await pressAndRender({ type: "activate", key: "", item: "role:default" });
	expect(overlay.nativeSheet(fallback)).toBe(false);
	const noticesBeforeBack = h.status.length;
	press(back);
	expect(h.status).toHaveLength(noticesBeforeBack + 1);
	const roleReason = h.status.at(-1)!;
	expect(overlay.describe(fallback)).toMatchObject({ k: "card", p: { role: "omp.overlay.advisor-activation-set" } });
	expect(overlay.describe(fallback).c).toContainEqual(
		expect.objectContaining({ k: "text", p: expect.objectContaining({ spans: [{ t: roleReason, s: "warning" }] }) }),
	);
	expect(overlay.describe(native).c).toContainEqual(
		expect.objectContaining({ k: "picker", p: expect.objectContaining({ subtitle: roleReason }) }),
	);
});

it("Ctrl-O/Ctrl-I revisit a saved preset's name field without applying presets", () => {
	const h = harness();
	const saved: string[] = [];
	const switched: string[] = [];
	let revision = 0;
	const source: ModelHubSource = {
		get revision() {
			return revision;
		},
		disabledProviders: [],
		fallbackChains: {},
		modelRoleStorage: "global",
		cycleOrder: [],
		getProjectModelRole: () => undefined,
		getGlobalModelRole: () => undefined,
		getModelRoleSource: () => "default",
		effortRules: [],
		permittedEfforts: () => [],
		getProjectRoleEffortSelection: () => undefined,
		getGlobalRoleEffortSelection: () => undefined,
		getRoleEffortSelection: () => undefined,
		getFallbackEffortSelection: () => undefined,
		formatModelSelector: model => `${model.provider}/${model.id}`,
		defaultThinkingLevel: "high",
		modelProviderOrder: [],
		knownRoleIds: ["default"],
		mruOrder: [],
		modelPerf: new Map(),
		getModelRole: () => undefined,
		getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
		defaultRoleChain: () => [],
		resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
		getModelPresets: () => ({ names: ["saved"], active: undefined }),
	};
	const hub = new ModelHubComponent(
		h.ctx.ui,
		source,
		{
			getError: () => undefined,
			getAvailable: () => [],
			getAll: () => [],
			authStorage: { keys: { source: () => undefined } },
			getDiscoverableProviders: () => [],
			getProviderDiscoveryState: () => undefined,
			find: () => undefined,
			refresh: async () => {},
			refreshProvider: async () => {},
		},
		[],
		{
			onAssign: () => true,
			onUnassign: () => {},
			onCancel: () => {},
			onSavePreset: name => {
				saved.push(name);
				revision++;
			},
			onSwitchPreset: name => {
				switched.push(name);
				revision++;
			},
		},
	);
	const host = h.controller.openMenu("model-hub", () => {});
	if (!host) throw new Error("expected model hub host");
	host.mount(hub, () => h.showOverlay(hub));
	hub.handleNativeEvent({ type: "select", key: "scopes", item: "roles" });
	hub.handleInput("s");
	hub.handleInput("saved");
	hub.handleInput("\r");
	expect(saved).toEqual(["saved"]);
	expect(h.controller.navigateMenuHistory(-1)).toBe(true);
	const strip = hub.navigationSnapshot().strip;
	if (strip?.kind !== "name") throw new Error("expected preset-name field");
	expect(strip.input.getValue()).toBe("saved");
	hub.handleInput("\x1b[1;5D");
	hub.handleInput("\x1b[1;5C");
	expect(switched).toEqual([]);
	expect(saved).toEqual(["saved"]);
	expect(h.controller.navigateMenuHistory(1)).toBe(true);
	expect(hub.navigationSnapshot().strip).toBeNull();
	expect(switched).toEqual([]);
	hub.dispose();
});

describe("controller menu timeline", () => {
	it("restores a nested page in place and preserves both parent and child selection", () => {
		const h = harness();
		h.open("settings");
		const menu = h.menus.get("settings")!;
		menu.handleInput("j");
		menu.handleInput("\r");
		menu.handleInput("j");
		expect(menu.navigationSnapshot().submenuId).toBe("nested");
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.shown).toHaveLength(1);
		expect(menu.navigationSnapshot().submenuId).toBeNull();
		expect(menu.getSelectedItem()?.id).toBe("nested");
		expect(h.controller.navigateMenuHistory(1)).toBe(true);
		expect(h.shown).toHaveLength(1);
		expect(menu.navigationSnapshot().submenuId).toBe("nested");
		const child = menu.openSubmenu?.component;
		expect(child).toBeInstanceOf(SettingsList);
		expect((child as SettingsList).getSelectedItem()?.id).toBe("b");
	});

	it("records a nested close as conversation and reopens that nested page", async () => {
		const h = harness();
		h.open("settings");
		const original = h.menus.get("settings")!;
		original.handleInput("j");
		original.handleInput("\r");
		original.handleInput("j");
		h.closes.get("settings")!();
		await Promise.resolve();
		expect(h.overlayStack).toHaveLength(0);
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		const reopened = h.menus.get("settings")!;
		expect(reopened).not.toBe(original);
		expect(reopened.navigationSnapshot().submenuId).toBe("nested");
		expect((reopened.openSubmenu?.component as SettingsList).getSelectedItem()?.id).toBe("b");
		expect(h.controller.navigateMenuHistory(1)).toBe(true);
		expect(h.overlayStack).toHaveLength(0);
		expect(h.focused()).toBe(h.ctx.editorContainer.children[0] ?? h.ctx.editor);
	});

	it("preserves forward visits when C is opened from the older A visit", () => {
		const h = harness();
		h.open("settings"); // A
		h.menus.get("settings")!.handleInput("j");
		h.open("advisor-config"); // B
		expect(h.controller.navigateMenuHistory(-1)).toBe(true); // A
		h.open("chain-config"); // C, appended after B
		expect(h.controller.navigateMenuHistory(-1)).toBe(true); // origin A
		expect(h.focused()).toBe(h.menus.get("settings")!);
		expect(h.menus.get("settings")!.getSelectedItem()?.id).toBe("nested");
		expect(h.controller.navigateMenuHistory(1)).toBe(true); // B retained
		expect(h.focused()).toBe(h.menus.get("advisor-config")!);
		expect(h.controller.navigateMenuHistory(1)).toBe(true); // C
		expect(h.focused()).toBe(h.menus.get("chain-config")!);
	});

	it("records Escape to a parent page without closing the registered menu", () => {
		const h = harness();
		h.open("settings");
		const menu = h.menus.get("settings")!;
		menu.handleInput("j");
		menu.handleInput("\r");
		menu.handleInput("j");
		menu.handleInput("\x1b");
		expect(menu.navigationSnapshot().submenuId).toBeNull();
		expect(h.overlayStack).toHaveLength(1);
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(menu.navigationSnapshot().submenuId).toBe("nested");
		expect((menu.openSubmenu?.component as SettingsList).getSelectedItem()?.id).toBe("b");
	});

	it("does not let delayed external-menu cleanup steal history focus", () => {
		const h = harness();
		h.open("settings");
		const host = h.controller.openMenu("git", () => {});
		expect(host).toBeDefined();
		let leaves = 0;
		const external = {
			render: () => [],
			invalidate: () => {},
			navigationSnapshot: () => ({ draft: "safe unsent text" }),
			restoreNavigation: () => {},
			leaveMenu: () => {
				leaves++;
			},
		};
		host!.mount(external, () => h.showOverlay(external));
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(leaves).toBe(1);
		expect(host!.close()).toBe(false);
		expect(h.focused()).toBe(h.menus.get("settings")!);
		expect(h.overlayStack).toHaveLength(1);
	});

	it("keeps an external host registered when its covered handle is raised", () => {
		const h = harness();
		const closed: boolean[] = [];
		const external: Component = { render: () => [] };
		const open = () => {
			const host = h.controller.openMenu("jobs-panel", open);
			if (!host) return;
			host.mount(external, () => {
				const handle = h.showOverlay(external);
				const hide = handle.hide.bind(handle);
				handle.hide = () => {
					closed.push(host.close());
					hide();
				};
				return handle;
			});
		};
		open();
		h.open("settings");
		open();
		open();
		expect(closed).toEqual([false]);
		expect(h.shown).toHaveLength(3);
		expect(h.overlayStack).toHaveLength(2);
		expect(h.focused()).toBe(external);
		expect(h.controller.openMenu("jobs-panel", open)).toBeUndefined();
	});

	it("discards a delayed menu mount after another menu was visited", () => {
		const h = harness();
		const pending = h.controller.openMenu("git", () => {});
		h.open("settings");
		let disposed = 0;
		let mounted = false;
		const delayed: Component = {
			render: () => [],
			dispose: () => {
				disposed++;
			},
		};
		pending!.mount(delayed, () => {
			mounted = true;
			return h.showOverlay(delayed);
		});
		expect(mounted).toBe(false);
		expect(disposed).toBe(1);
		expect(pending!.close()).toBe(false);
		expect(h.focused()).toBe(h.menus.get("settings")!);
	});

	it("claims an inline account picker before loading and discards its late result", async () => {
		const lookup = Promise.withResolvers<undefined>();
		const h = harness({ listCurrentProviderOAuthAccounts: () => lookup.promise });
		h.open("settings");
		const loading = h.controller.showSessionPinSelector();
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		lookup.resolve(undefined);
		await loading;
		expect(h.focused()).toBe(h.menus.get("settings")!);
		expect(h.overlayStack).toHaveLength(1);
		expect(h.status).not.toContain("Select a model before pinning a provider account.");
	});

	it("releases failed inline opens so the next request can load again", async () => {
		let attempts = 0;
		const h = harness({
			listCurrentProviderOAuthAccounts: async () => {
				attempts++;
				throw new Error("account listing failed");
			},
		});
		await h.controller.showSessionPinSelector();
		await h.controller.showSessionPinSelector();
		expect(attempts).toBe(2);
	});

	it("records conversation when the visible menu closes while an older load is pending", async () => {
		const h = harness();
		const pending = h.controller.openMenu("git", () => {});
		h.open("settings");
		h.closes.get("settings")!();
		await Promise.resolve();
		expect(pending!.close()).toBe(false);
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.focused()).toBe(h.menus.get("settings")!);
	});

	it("preserves a pending restore across another back and forward before mounting", () => {
		const h = harness();
		let pending: MenuHost | undefined;
		const reopen = () => {
			pending = h.controller.openMenu("git", reopen);
		};
		const saved = { query: "retained", selected: "stable-key" };
		const original = { render: () => [], navigationSnapshot: () => saved, restoreNavigation: () => {} };
		reopen();
		pending!.mount(original, () => h.showOverlay(original));
		h.open("settings");
		h.controller.navigateMenuHistory(-1);
		const abandoned = pending!;
		h.controller.navigateMenuHistory(1);
		h.controller.navigateMenuHistory(-1);
		let restored: unknown;
		const latest = {
			render: () => [],
			navigationSnapshot: () => restored,
			restoreNavigation: (snapshot: unknown) => {
				restored = snapshot;
			},
		};
		pending!.mount(latest, () => h.showOverlay(latest));
		expect(restored).toEqual(saved);
		expect(abandoned.close()).toBe(false);
		expect(h.focused()).toBe(latest);
	});

	it("keeps an editor-slot prompt mounted and focuses it on return to conversation", () => {
		const h = harness();
		const prompt: Component = { render: () => ["Pending credential wizard"] };
		h.ctx.editorContainer.addChild(prompt);
		h.ctx.ui.setFocus(prompt);
		h.open("settings");
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.status).toEqual([]);
		expect(h.overlayStack).toHaveLength(0);
		expect(h.ctx.editorContainer.children).toEqual([prompt]);
		expect(h.focused()).toBe(prompt);
		expect(h.controller.navigateMenuHistory(1)).toBe(true);
		expect(h.focused()).toBe(h.menus.get("settings")!);
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.focused()).toBe(prompt);
		expect(h.ctx.editorContainer.children).toEqual([prompt]);
	});

	it("ignores history silently while the composer completion popup is active", async () => {
		const h = harness();
		h.open("settings");
		h.closes.get("settings")!();
		await Promise.resolve();
		h.ctx.editor.isAutocompleteActive = () => true;
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.overlayStack).toHaveLength(0);
		expect(h.status).toEqual([]);
		h.ctx.editor.isAutocompleteActive = () => false;
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.overlayStack).toHaveLength(1);
	});

	it("keeps a focused custom view alive and names the view rather than a prompt", () => {
		const h = harness();
		h.open("settings");
		const view = new SettingsList(
			[],
			4,
			theme,
			() => {},
			() => {},
		);
		h.ctx.hookCustomComponents.add(view);
		h.showOverlay(view);
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.focused()).toBe(view);
		expect(h.overlayStack).toHaveLength(2);
		expect(h.status).toEqual(["Close this view first (Esc)"]);
	});

	it.each([
		["model", "personality", "/personality"],
		["providers", "live.persona", "/live configure"],
	])(
		"keeps %s persona editor under the Settings history owner, while %s can open standalone",
		async (tab, row, command) => {
			const h = harness({ getAvailableThinkingLevels: () => [], getAvailableModels: () => [] });
			h.ctx.showPersonalityManager = () => h.controller.showPersonalityManager();
			h.ctx.showPersonaConfigure = variant => h.controller.showPersonaConfigure(variant);
			const settingsMount = h.nextMount();
			h.controller.showSettingsSelector("project");
			const settings = await settingsMount;
			if (!(settings instanceof SettingsSelectorComponent)) throw new Error("Settings did not mount");
			const action = (act: string, value: string) =>
				settings.handleNativeEvent({ type: "action", key: "", act, value, mods: [] });
			action("page", tab);
			const ready = Promise.withResolvers<void>();
			const cx = { cols: 110, dark: true, reduceMotion: true, supports: () => true, feature: () => false };
			h.ctx.ui.requestRender = () => {
				if (settings.describe(cx).c?.some(child => child instanceof PersonaConfigOverlayComponent)) ready.resolve();
			};
			action("edit", row);
			await ready.promise;
			expect(h.controller.navigateMenuHistory(-1)).toBe(true);
			expect(h.status).toEqual(["Finish or cancel the prompt first"]);
			expect(h.focused()).toBe(settings);
			expect(h.overlayStack.map(entry => entry.component)).toEqual([settings]);
			settings.handleInput("\x1b");
			expect(h.focused()).toBe(settings);
			expect(h.controller.navigateMenuHistory(-1)).toBe(true);
			expect(h.overlayStack).toHaveLength(0);
			expect(h.focused()).toBe(h.ctx.editor);
			const restore = h.nextMount();
			expect(h.controller.navigateMenuHistory(1)).toBe(true);
			const restored = await restore;
			if (!(restored instanceof SettingsSelectorComponent)) throw new Error("History did not restore Settings");
			const prefs = restored.describe(cx);
			expect(prefs.k === "prefs" && prefs.p?.page).toBe(tab);
			restored.handleInput("\x1b");
			expect(h.overlayStack).toHaveLength(0);

			const standalone = h.nextMount();
			await executeBuiltinSlashCommand(command, { ctx: h.ctx });
			const editor = await standalone;
			expect(editor).toBeInstanceOf(PersonaConfigOverlayComponent);
			editor.handleInput?.("\x1b");
			expect(h.overlayStack).toHaveLength(0);
			expect(h.focused()).toBe(h.ctx.editor);
		},
	);

	it.each(["persona", "personality"] as const)(
		"Ctrl+O retires a saved %s snapshot when the concrete destination changes",
		async variant => {
			using temp = piUtils.TempDir.createSync("@pi-scoped-menu-history-");
			const projectA = temp.join("project-a");
			const projectB = temp.join("project-b");
			await fs.mkdir(projectA);
			await fs.mkdir(projectB);
			const manager = SessionManager.create(projectA, temp.join("sessions"));
			const settings = await Settings.loadIsolated({ cwd: projectA, agentDir: temp.join("agent") });
			const h = harness(undefined, manager, settings);
			h.ctx.refreshSlashCommandState = async () => {};
			const errors = Promise.withResolvers<never>();
			h.ctx.showError = message => errors.reject(new Error(message));
			const scope = variant === "persona" ? "session" : "project";
			const personaStore = () => {
				const artifacts = manager.getArtifactsDir();
				if (!artifacts) throw new Error("Expected a saved session");
				return new PersonaStore(path.join(artifacts, PERSONA_STATE_FILE));
			};
			try {
				const projectAStore = variant === "persona" ? personaStore() : undefined;
				if (variant === "persona") {
					settings.writeScopeValue(cfgSettingsDefaultScope, "session", "global");
					await manager.ensureOnDisk();
					await projectAStore!.write({
						schemaVersion: 1,
						personas: { alpha: { mode: "append", source: { kind: "inline", content: "A only" } } },
						sessionPersonas: {},
					});
				} else settings.writeScopeValue(cfgCustomPersonalities, { alpha: "A only" }, "project");
				const mounted = h.nextMount();
				if (variant === "persona") h.controller.showPersonaConfigure("persona");
				else h.controller.showPersonalityManager();
				const first = await Promise.race([mounted, errors.promise]);
				if (!(first instanceof PersonaConfigOverlayComponent)) throw new Error("Editor did not mount");
				const save = async (editor: PersonaConfigOverlayComponent) => {
					const settled = Promise.withResolvers<void>();
					h.ctx.ui.requestRender = () => {
						if (!editor.blocksMenuHistory) settled.resolve();
					};
					editor.handleInput("s");
					await settled.promise;
					h.ctx.ui.requestRender = () => {};
				};
				expect(first.navigationSnapshot().scope).toBe(scope);
				await save(first);
				if (variant === "persona") await manager.newSession();
				else {
					await manager.moveTo(projectB, temp.join("project-b-sessions"));
					await settings.reloadForCwd(projectB);
					settings.writeScopeValue(cfgCustomPersonalities, { beta: "B only" }, "project");
				}
				h.open("settings");
				const returning = h.nextMount();
				expect(h.controller.navigateMenuHistory(-1)).toBe(true);
				const restored = await Promise.race([returning, errors.promise]);
				if (!(restored instanceof PersonaConfigOverlayComponent))
					throw new Error("History did not reopen the editor");
				expect(restored.navigationSnapshot().doc.entries.map(entry => entry.name)).not.toContain("alpha");
				await save(restored);
				if (variant === "persona") {
					expect((await personaStore().read()).personas).toEqual({});
					expect(Object.keys((await projectAStore!.read()).personas)).toEqual(["alpha"]);
				} else {
					expect(settings.readScopeValue(cfgCustomPersonalities, "project")).toEqual({ beta: "B only" });
					await settings.reloadForCwd(projectA);
					expect(settings.readScopeValue(cfgCustomPersonalities, "project")).toEqual({ alpha: "A only" });
				}
			} finally {
				await manager.close();
				await settings.flush();
			}
		},
	);

	it("does not reopen or save a private Session agent from the previous conversation after /new", async () => {
		using temp = piUtils.TempDir.createSync("@pi-agent-menu-history-");
		const manager = SessionManager.create(temp.path(), temp.join("sessions"));
		await manager.ensureOnDisk();
		const h = harness({ getAllToolInfos: () => [] }, manager, Settings.isolated());
		const oldDir = manager.getArtifactsDir();
		if (!oldDir) throw new Error("Expected a persisted session");
		const privateFile = path.join(oldDir, "agents", "history-private.md");
		const source = "---\nname: history-private\ndescription: Private history agent.\n---\nPrivate instructions.";
		await Bun.write(privateFile, source);
		try {
			const firstMount = h.nextMount();
			await h.controller.showAgentsDashboard();
			const first = await firstMount;
			if (!(first instanceof AgentsHubComponent)) throw new Error("Agents did not mount");
			first.handleInput("\x13");
			first.handleNativeEvent({ type: "select", key: "", item: "agent:session:history-private" });
			first.handleNativeEvent({ type: "action", key: "", act: "edit-definition", mods: [] });
			expect(first.navigationSnapshot().create?.original?.name).toBe("history-private");

			await manager.newSession();
			h.open("settings");
			const nextMount = h.nextMount();
			expect(h.controller.navigateMenuHistory(-1)).toBe(true);
			const reopened = await nextMount;
			if (!(reopened instanceof AgentsHubComponent)) throw new Error("Agents history did not reopen");
			expect(reopened.navigationSnapshot()).toMatchObject({ scope: "session", create: undefined });
			expect(Bun.stripANSI(reopened.render(138).join("\n"))).not.toContain("history-private");
			reopened.handleNativeEvent({ type: "action", key: "", act: "edit", value: "save", mods: [] });
			const newDir = manager.getArtifactsDir();
			if (!newDir) throw new Error("Expected a new persisted session");
			expect(await Bun.file(path.join(newDir, "agents", "history-private.md")).exists()).toBe(false);
			expect(await Bun.file(privateFile).text()).toBe(source);
		} finally {
			await manager.close();
		}
	});

	it("keeps an unregistered blocking overlay mounted without changing history", () => {
		const h = harness();
		h.open("settings");
		const prompt = new SettingsList(
			[],
			4,
			theme,
			() => {},
			() => {},
		);
		h.showOverlay(prompt);
		expect(h.controller.navigateMenuHistory(-1)).toBe(true);
		expect(h.focused()).toBe(prompt);
		expect(h.overlayStack).toHaveLength(2);
		expect(h.status).toEqual(["Finish or cancel the prompt first"]);
	});
});

it.each(["Back and Forward before Save", "Ctrl+O immediately after detail Save"] as const)(
	"keeps generated personality history in Session: %s",
	async scenario => {
		const h = harness({ getAvailableThinkingLevels: () => [], getAvailableModels: () => [] });
		h.ctx.refreshSlashCommandState = async () => {};
		Object.assign(h.ctx.editor, {
			setActionKeys: () => {},
			clearCustomKeyHandlers: () => {},
			setCustomKeyHandler: () => {},
			spaceHold: {},
		});
		h.ctx.dictationSpaceHold = () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} });
		h.ctx.navigateMenuHistory = direction => h.controller.navigateMenuHistory(direction);
		new InputController(h.ctx).setupKeyHandlers();
		const pressKey = (data: string) => {
			for (const listener of h.inputListeners) if (listener(data)?.consume) return;
			h.focused()?.handleInput?.(data);
		};
		const settings = h.ctx.settings;
		const before = {
			project: settings.readScopeValue(cfgCustomPersonalities, "project"),
			session: settings.readScopeValue(cfgCustomPersonalities, "session"),
		};
		const author: AuthorGenerationDeps = {
			browserSource: createModelBrowserSource(settings),
			models: () => [],
			preview: () => ({ selector: "test/author", effort: ThinkingLevel.High }),
			memory: new AuthorOverrideMemory(),
		};
		const generation = vi.spyOn(personaGeneration, "createLivePersonaGeneration").mockReturnValue({
			author,
			references: async () => [{ id: "calm", label: "Calm template" }],
			generate: async () => "Generated session personality.",
		});
		try {
			const failed = Promise.withResolvers<never>();
			h.ctx.showError = message => failed.reject(new Error(message));
			const mounted = h.nextMount();
			h.controller.showPersonalityManager();
			const editor = await Promise.race([mounted, failed.promise]);
			if (!(editor instanceof PersonaConfigOverlayComponent)) throw new Error("Personality editor did not mount");
			const until = (done: () => boolean) => {
				const reached = Promise.withResolvers<void>();
				h.ctx.ui.requestRender = () => {
					if (done()) reached.resolve();
				};
				if (done()) reached.resolve();
				return reached.promise;
			};
			const press = (...keys: string[]) => {
				for (const key of keys) editor.handleInput(key);
			};
			expect(editor.navigationSnapshot().scope).toBe("project");
			const session = until(() => !editor.blocksMenuHistory && editor.navigationSnapshot().scope === "session");
			press("\x13");
			await session;
			const rows = BUILTIN_PERSONALITIES.length + listCustomPersonalitiesForScope(settings, "session").length;
			press(...Array<string>(rows + 1).fill("\x1b[B"), "\r");
			expect(editor.render(120).join("\n")).toContain(t("overlaysModel.author.generateRole"));
			const loaded = until(() => editor.render(120).join("\n").includes("Calm template"));
			press("\x1b[H", "\x1b[B", "\r");
			await loaded;
			press("\x1b[H", "\x1b[B", " ", "\x1b");
			press("\x1b[H", "\r", "A calm pilot", "\x11");
			const generated = until(() => editor.navigationSnapshot().context.screen === "detail");
			press("\r");
			await generated;

			expect(editor.navigationSnapshot().scope).toBe("session");
			let active = editor;
			if (scenario === "Back and Forward before Save") {
				expect(h.controller.navigateMenuHistory(-1)).toBe(true);
				expect(h.controller.navigateMenuHistory(-1)).toBe(true);
				const reopened = h.nextMount();
				h.controller.navigateMenuHistory(1);
				const restored = h.focused() === editor ? editor : await reopened;
				if (!(restored instanceof PersonaConfigOverlayComponent))
					throw new Error("Personality editor did not restore");
				active = restored;
			} else {
				expect(active.navigationSnapshot().context.screen).toBe("detail");
			}
			expect(active.navigationSnapshot().dirty).toBe(true);
			const saved = until(() => !active.navigationSnapshot().dirty);
			active.handleInput("s");
			await saved;
			const written = (scope: "project" | "session") =>
				settings.readScopeValue(cfgCustomPersonalities, scope) as Record<string, string> | undefined;
			expect(written("project")).toEqual(before.project as Record<string, string> | undefined);
			expect(written("session")?.["generated-persona"]).toBe("Generated session personality.");
			if (scenario === "Back and Forward before Save") {
				expect(h.status).toContain(t("overlaysModel.personaConfig.historyGeneratedDraft"));
			} else {
				expect(active.navigationSnapshot().context.screen).toBe("detail");
				pressKey("\x0f");
				const roster = active.navigationSnapshot();
				expect(roster.context.screen).toBe("list");
				expect(roster.generatedDraft).toBeUndefined();
				expect(roster.dirty).toBe(false);
				expect(roster.doc.entries.find(entry => entry.name === "generated-persona")).toMatchObject({
					content: "Generated session personality.",
					originalName: "generated-persona",
				});
				pressKey("\x0f");
				expect(h.focused()).not.toBe(active);
			}
		} finally {
			generation.mockRestore();
			settings.writeScopeValue(cfgCustomPersonalities, before.project, "project");
			settings.writeScopeValue(cfgCustomPersonalities, before.session, "session");
			await settings.flush();
		}
	},
);

describe("plugin picker controller", () => {
	let temp: piUtils.TempDir;
	let originalProject: string;
	let projectA: string;
	let projectB: string;
	let marketplacesPath: string;
	const id = "shared@shop";
	const projectRegistry = (cwd: string) =>
		path.join(cwd, piUtils.getConfigDirName(), "plugins", "installed_plugins.json");

	beforeEach(async () => {
		originalProject = piUtils.getProjectDir();
		temp = piUtils.TempDir.createSync("@pi-plugin-picker-");
		projectA = temp.join("project-a");
		projectB = temp.join("project-b");
		marketplacesPath = temp.join("marketplaces.json");
		vi.spyOn(piUtils, "getPluginsDir").mockReturnValue(temp.join("user-plugins"));
		vi.spyOn(piUtils, "getMarketplacesRegistryPath").mockReturnValue(marketplacesPath);
		await fs.mkdir(path.dirname(projectRegistry(projectA)), { recursive: true });
		await fs.mkdir(path.dirname(projectRegistry(projectB)), { recursive: true });
		piUtils.setProjectDir(projectA);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		piUtils.setProjectDir(originalProject);
		temp.removeSync();
	});

	function pluginPicker(ctx: InteractiveModeContext): PluginSelectorComponent {
		const picker = ctx.editorContainer.children[0];
		if (!(picker instanceof PluginSelectorComponent)) throw new Error("Expected mounted plugin picker");
		return picker;
	}

	it.each(["project", "user"] as const)("restores a %s uninstall target safely after /move", async scope => {
		const userRegistry = getInstalledPluginsRegistryPath();
		const install = (registry: string, scope: "user" | "project", version: string) =>
			writeInstalledPluginsRegistry(registry, {
				version: 2,
				plugins: {
					[id]: [
						{
							scope,
							version,
							installPath: temp.join(`install-${version}`),
							installedAt: "2026-01-01T00:00:00Z",
							lastUpdated: "2026-01-01T00:00:00Z",
						},
					],
				},
			});
		await install(projectRegistry(projectA), "project", "1.0.0");
		await install(projectRegistry(projectB), "project", "2.0.0");
		await install(userRegistry, "user", "3.0.0");

		const h = harness();
		const { ctx } = h;
		Object.assign(ctx.editor, {
			addToHistory: () => {},
			setActionKeys: () => {},
			clearCustomKeyHandlers: () => {},
			setCustomKeyHandler: () => {},
			spaceHold: {},
		});
		ctx.dictationSpaceHold = () => ({ enabled: () => false, onStart: () => {}, onEnd: () => {} });
		ctx.navigateMenuHistory = direction => h.controller.navigateMenuHistory(direction);
		new InputController(ctx).setupKeyHandlers();
		const press = (data: string) => {
			for (const listener of h.inputListeners) if (listener(data)?.consume) return;
			h.focused()?.handleInput?.(data);
		};

		// Exercise the real /move dispatch and relocation; isolate its session and workspace effects.
		ctx.sessionManager.setCwdWithoutRelocation(projectA);
		ctx.session.moveSession = async cwd => ctx.sessionManager.setCwdWithoutRelocation(cwd);
		ctx.applyCwdChange = async cwd => {
			piUtils.setProjectDir(cwd);
			return true;
		};
		ctx.withBtwSessionMove = operation => operation();
		const commands = new CommandController(ctx);
		ctx.handleMoveCommand = target => commands.handleMoveCommand(target);

		const open = vi.spyOn(h.controller, "showPluginSelector");
		const uninstall = vi.spyOn(MarketplaceManager.prototype, "uninstallPlugin");
		await h.controller.showPluginSelector("uninstall");
		const initial = pluginPicker(ctx).getSelectList();
		initial.setSelectedValue(`${id}#${scope}`);
		press("\x1b");
		await Promise.resolve();
		expect(ctx.editorContainer.children).toHaveLength(0);
		expect(await executeBuiltinSlashCommand(`/move "${projectB}"`, { ctx })).toBe(true);
		expect(piUtils.getProjectDir()).toBe(projectB);

		const revisit = async () => {
			const previousCount = open.mock.calls.length;
			press("\x0f"); // Ctrl+O
			expect(open).toHaveBeenCalledTimes(previousCount + 1);
			await open.mock.results.at(-1)?.value;
			const list = pluginPicker(ctx).getSelectList();
			expect(list.items.map(item => item.label)).toEqual(["shared@2.0.0 [project]", "shared@3.0.0 [user]"]);
			return list;
		};

		let restored = await revisit();
		if (scope === "project") {
			for (let visit = 0; visit < 2; visit++) {
				press("\r");
				await uninstall.mock.results.at(-1)?.value;
				expect(uninstall).not.toHaveBeenCalled();
				expect(restored.getSelectedItem()).toBeNull();
				if (visit === 0) {
					press("\x1b");
					await Promise.resolve();
					restored = await revisit();
				}
			}
			expect((await readInstalledPluginsRegistry(projectRegistry(projectB))).plugins[id]?.[0]?.version).toBe(
				"2.0.0",
			);
			press("\x1b[B"); // Explicitly select B's project row.
			expect(restored.getSelectedItem()?.label).toBe("shared@2.0.0 [project]");
		} else {
			expect(restored.getSelectedItem()?.label).toBe("shared@3.0.0 [user]");
		}

		press("\r");
		expect(uninstall).toHaveBeenCalledTimes(1);
		await uninstall.mock.results.at(-1)?.value;
		expect((await readInstalledPluginsRegistry(projectRegistry(projectA))).plugins[id]?.[0]?.version).toBe("1.0.0");
		const projectInstall = (await readInstalledPluginsRegistry(projectRegistry(projectB))).plugins[id]?.[0];
		const userInstall = (await readInstalledPluginsRegistry(userRegistry)).plugins[id]?.[0];
		if (scope === "project") {
			expect(projectInstall).toBeUndefined();
			expect(userInstall?.version).toBe("3.0.0");
		} else {
			expect(projectInstall?.version).toBe("2.0.0");
			expect(userInstall).toBeUndefined();
		}
	});

	it.each([
		["user install registry JSON", "uninstall", "user", "{broken", "Invalid installed plugins registry"],
		[
			"project install registry entries",
			"uninstall",
			"project",
			'{"version":2,"plugins":{"shared@shop":[null]}}',
			"Invalid installed plugins registry",
		],
		[
			"marketplace registry schema",
			"install",
			"marketplaces",
			'{"version":1,"marketplaces":{}}',
			"Invalid marketplaces registry",
		],
	] as const)("shows a loader error for malformed %s", async (_label, mode, source, content, reason) => {
		const registry =
			source === "user"
				? getInstalledPluginsRegistryPath()
				: source === "project"
					? projectRegistry(projectA)
					: marketplacesPath;
		await Bun.write(registry, content);
		const h = harness();
		await h.controller.showPluginSelector(mode);
		const picker = pluginPicker(h.ctx);
		const screen = Bun.stripANSI(picker.render(200).join("\n"));
		expect(screen).toContain(`Error: ${reason}`);
		expect(screen).not.toContain("No plugins installed yet");
		expect(screen).not.toContain("Add a marketplace first");
		const native = picker.describe({
			cols: 100,
			dark: true,
			reduceMotion: false,
			supports: () => true,
			feature: () => true,
		});
		expect(native?.c?.[0]).toMatchObject({ p: { state: "error", message: expect.stringContaining(reason) } });
	});

	it.each(["user", "project"] as const)(
		"blocks uninstall when a malformed %s plugin ID could alias a real install",
		async scope => {
			const registry = scope === "user" ? getInstalledPluginsRegistryPath() : projectRegistry(projectA);
			const entry = {
				scope,
				installedAt: "2026-01-01T00:00:00Z",
				lastUpdated: "2026-01-01T00:00:00Z",
			};
			await writeInstalledPluginsRegistry(registry, {
				version: 2,
				plugins: {
					shared: [{ ...entry, version: "1.0.0", installPath: temp.join("malformed") }],
					"shared@unknown": [{ ...entry, version: "2.0.0", installPath: temp.join("real") }],
				},
			});
			const before = await Bun.file(registry).text();
			const uninstall = vi.spyOn(MarketplaceManager.prototype, "uninstallPlugin").mockResolvedValue(undefined);
			const h = harness();
			await h.controller.showPluginSelector("uninstall");
			const picker = pluginPicker(h.ctx);
			const screen = Bun.stripANSI(picker.render(200).join("\n"));
			expect(screen).toContain(`Error: Invalid installed plugins registry: ${registry}`);
			const list = picker.getSelectList();
			expect(list.items).toHaveLength(0);
			list.handleInput("\r");
			expect(uninstall).not.toHaveBeenCalled();
			expect(await Bun.file(registry).text()).toBe(before);
			await expect(readInstalledPluginsRegistry(registry, { strict: true })).rejects.toThrow(
				"Invalid installed plugins registry",
			);
		},
	);

	it.each([
		["uninstall", "No plugins installed yet"],
		["install", "Add a marketplace first"],
	] as const)("shows first-use guidance in %s mode when the registries do not exist", async (mode, guidance) => {
		const h = harness();
		await h.controller.showPluginSelector(mode);
		const screen = Bun.stripANSI(pluginPicker(h.ctx).render(200).join("\n"));
		expect(screen).toContain(guidance);
		expect(screen).not.toContain("Error:");
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
