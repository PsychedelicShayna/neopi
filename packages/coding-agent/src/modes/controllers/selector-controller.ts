import {IrcClientComponent} from "../components/irc-client";
import type {IrcClientOpenRequest,OperatorIrcClient} from "../../irc/operator";
import {cfgIrcViewerEnabled} from "../../irc/settings";
import { type AgentMessage, type AgentToolResult, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { trackMountedDialog } from "../../control/dialogs";
import { cfgControlSecretInput } from "../../control/settings";
import * as fs from "node:fs";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { SpawnScreen } from "../spawn-screen";
import { createAgentLauncher, type AgentLauncher, type SpawnDraft } from "../../neopi/agent-launcher";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { MenuHistory } from "../menu-history";
import { type AuthorGenerationDeps, AuthorOverrideMemory } from "../view-model/overlays/author-generation";
import { getAuthorModels, previewAuthorTarget } from "../../config/author-target";
import type { AgentViewSession } from "../../session/agent-session-handle";
import type { TreeNavigationExpected } from "../../session/tree-navigation";
import { inspectSessionLease, SessionInUseError } from "../../session/session-lease";
import { sessionPersonaLocation } from "../../neopi/persona";
import type { CompactionOutcome } from "@oh-my-pi/pi-agent-core/compaction";
import type { ImageContent, Model, UsageReport } from "@oh-my-pi/pi-ai";
import type { OAuthProvider } from "@oh-my-pi/pi-ai/oauth/types";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { type JSXNode, type KeyEvent, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { actionKey, formatKeyHint } from "../../ui/keys/hints";
import { getAgentDir, getProjectDir, logger, normalizePathForComparison, sanitizeText } from "@oh-my-pi/pi-utils";
import {
	advisorRosterForRuntime,
	resolveAdvisorMaxNotesPerUpdate,
	ADVISOR_DEFAULT_TOOL_NAMES,
	discoverAdvisorConfigs,
	loadWatchdogConfigFile,
	resolveAdvisorConfigEditPath,
	saveWatchdogConfigFile,
} from "../../advisor";
import { reset as resetCapabilities } from "../../capability";
import type { AdvisorConfigScope } from "../../advisor/advisor-config-types";
import { showGitOverlay } from "../../cli/git-tui";
import { formatLoginIdentity } from "../../cli/oauth-terminal";
import {
	acquireModelRoleMutation,
	applyModelPreset,
	formatModelPresetSwitch,
	isCleanModelPresetSwitch,
	modelPresetSavedMessage,
	roleModelCandidates,
	saveModelPreset,
} from "../../config/model-presets";
import {
	formatModelStringWithRouting,
	resolveAdvisorRoleSelection,
	resolveModelRoleValue,
} from "../../config/model-resolver";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { formatModelSelectorValue } from "../../config/model-selector";
import { getRoleInfo, setRoleDescription } from "../../config/model-roles";
import { settings, type SettingsScope } from "../../config/settings";
import { createSettingsHost } from "../../config/settings-ui";
import { reportPanelView, reportSheetView, reportTextView } from "./command-views";
import { settingsToolEntries } from "../../config/tool-settings";
import { lookup } from "../../config/registry";
import { broadcastSettingsReload } from "../../control/settings-reload";
import { createPluginSettingsHost } from "../../extensibility/plugins/settings-host";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
	parsePluginId,
} from "../../extensibility/plugins/marketplace";
import type { AgentHubOpenOptions, InteractiveModeContext, ResumeSessionOptions } from "../../modes/types";
import type { ResetCreditRedeemOutcome } from "../../session/auth-storage";
import { credentialStoreLabel } from "../../session/auth-broker-config";
import {
	createForeignSessionStore,
	foreignSessionInfoToSessionInfo,
	foreignSessionSourceName,
	persistForeignSession,
} from "../../session/foreign-session-import";
import type { ForeignSessionInfo, ForeignSessionSource } from "../../session/foreign-session-store";
import { previewModelCompactionPoint, setModelCompactionPoint } from "../../session/model-compaction-threshold";
import { isTranscriptEntry, type TranscriptEntry } from "../../session/session-context";
import { isUserRequestEntry } from "../../session/transcript/transcript-entry";
import type { TurnAct, TurnMessage } from "../../session/transcript/transcript-actions";
import type { SessionEntry, SessionTreeNode } from "../../session/session-entries";
import { findSessionContinuation, readSessionInfo, type SessionInfo } from "../../session/session-listing";
import { artifactsDirectoryFor, SessionManager } from "../../session/session-manager";
import { loadPinnedSessionIds, setSessionPinned } from "../../session/session-pins";
import { FileSessionStorage } from "../../session/session-storage";
import { listLogoutAccounts, logoutCredential } from "../../slash-commands/helpers/logout";
import type { LogoutAccount } from "../view-model/overlays/logout-account-selector";
import { describeRedeemOutcome, toResetUsageAccounts } from "../../slash-commands/helpers/reset-usage";
import { toSessionPinAccounts } from "../../slash-commands/helpers/session-pin";
import {
	accountIdentityLabel,
	collectStoredAccounts,
	collectUnreportedAccounts,
	selectReportableAccounts,
} from "../../slash-commands/helpers/usage-accounts";
import { loadDailyActivity } from "../../stats/activity-client";
import { AUTO_THINKING, concreteThinkingLevel, parseConfiguredThinkingLevel } from "../../thinking/levels";
import { type ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { ToolSession } from "../../tools";
import { AskTool, type AskToolInput } from "../../tools/ask";
import { cfgTodoBackend, NATIVE_TODO_BACKEND } from "../../tools/settings";
import { type AskToolDetails } from "../../tools/details/ask";
import { sanitizeDisplayWarnings, shortenPath } from "../../utils/render-utils";
import { ToolAbortError } from "../../tools/tool-errors";
import { captureBrowserSession } from "../../utils/browser-session";
import { copyToClipboard } from "../../utils/clipboard";
import { openPath } from "../../utils/open";
import { setSessionTerminalTitle } from "../../utils/title-generator";
import { createAgentsHubDeps } from "../agents-hub-deps";
import { getEditorCommand, openInEditor, openEditorOnPath } from "../../utils/external-editor";
import { resolveConfigViewFile } from "../../config/config-view-file";
import { collapseSharedUsageReports } from "../../session/usage-display";
import { limitMatchesActiveAccount } from "../../slash-commands/helpers/active-oauth-account";
import { customFace } from "../interactive/messages";
import { createAgentHubRuntime } from "../agent-hub-runtime";
import { AgentRegistry, type AgentRef } from "../../registry/agent-registry";
import { isHubRosterRef } from "../../registry/agent-hub-types";
import { listLiveToolRecords, liveToolRecordFromSession } from "../../extensibility/inventory/live-tool-session";
import { createExtensionDashboardRuntime } from "../components/extensions/dashboard-runtime";
import { type ModelRoleSelectionScope } from "../view-model/overlays/model-hub";
import { createModelBrowserSource } from "../model-browser-source";
import { cfgModelFactsEnabled, cfgModelFactsSources, cfgModelFactsOverrides } from "../../config/model-facts";
import { ModelFactEditorComponent } from "../components/model-fact-editor";
import { ModelFactEditor } from "../../ui/overlays/panels/model-fact-editor";
import { sessionModelAvailability } from "../../config/model-availability";
import { formatSessionContinuationNotice } from "../persistence-failure";
import { type ResetUsageAccount } from "../view-model/overlays/reset-usage-selector";
import { type BranchVariantPath } from "../view-model/overlays/rewind-selector";
import type { SubmenuOption } from "../../config/settings-defs";
import { renderUsageReports } from "./command-controller";
import type { SessionObserverRegistry } from "../../task/session-observer-registry";
import type { AdvisorConfigDeps } from "../../ui/overlays/advisor-config/model";
import type { AdvisorScopeCallbacks } from "../view-model/overlays/advisor-scopes";
import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import advisorSystemPrompt from "../../prompts/advisor/system.md" with { type: "text" };
import { renderChatAdvisorPrompt } from "../../chat/chat-system-prompt";
import { createAdvisorGenerator } from "../../advisor/generate";
import { createAdvisorActivationSetSource } from "../../advisor/activation-config";
import { presentShellInspector } from "../../ui/apps/shell-visualizer";
import { AdvisorScopes, type AdvisorScopeState } from "../../ui/overlays/advisor-config/scopes";
import { AgentTranscriptViewer } from "../../ui/overlays/panels/agent-transcript-viewer";
import {
	AgentTranscriptViewerModel,
	type ViewerTranscriptActions,
} from "../../ui/overlays/panels/agent-transcript-viewer-model";
import { ExtensionDashboard } from "../../ui/overlays/panels/extensions-dashboard";
import { ExtensionDashboardModel } from "../../ui/overlays/panels/extensions-dashboard-model";
import { LoginDialog, LoginDialogState } from "../../ui/overlays/panels/login-dialog";
import { UsageDashboard } from "../../ui/overlays/panels/usage-dashboard";
import { UsageDashboardModel } from "../../ui/overlays/panels/usage-dashboard-model";
import { AgentHub, type AgentHubHandle, type AgentHubProps, type HubNavigation } from "../../ui/overlays/pickers/agent-hub";
import { AgentsHub, type AgentsHandle, type AgentsPosition } from "../../ui/overlays/pickers/agents-hub";
import { agentMenu } from "../view-model/overlays/agent-menu";
import { type CopyPosition, CopySelector } from "../../ui/overlays/pickers/copy-selector";
import { type HistoryNavigation, HistorySearch } from "../../ui/overlays/pickers/history-search";
import { LogoutAccountSelector, type LogoutNavigation } from "../../ui/overlays/pickers/logout-account-selector";
import { ModelHub, type ModelHubProps } from "../../ui/overlays/pickers/model-hub";
import type { ModelHubState } from "../../ui/overlays/pickers/model-hub-state";
import { ModelPicker, type ModelPickerProps } from "../../ui/overlays/pickers/model-picker";
import { eligibleOAuthProviders, type OAuthAuthState, type OAuthNavigation, OAuthSelector } from "../../ui/overlays/pickers/oauth-selector";
import { type ResetNavigation, ResetUsageSelector } from "../../ui/overlays/pickers/reset-usage-selector";
import { RewindSelector, rewindTargets } from "../../ui/overlays/pickers/rewind-selector";
import { SessionAccountSelector } from "../../ui/overlays/pickers/session-account-selector";
import { SessionSelector, type SessionSelectorProps } from "../../ui/overlays/pickers/session-selector";
import { ThinkingSelector } from "../../ui/overlays/pickers/thinking-selector";
import { TreeSelector } from "../../ui/overlays/pickers/tree-selector";
import { type PluginCatalogue, type PluginItem, type PluginNavigation, PluginSelector } from "../../ui/overlays/plugins/selector";
import { createPluginSettingsPage } from "../../ui/overlays/plugins/settings";
import { type SettingsNavigation, SettingsWindow, type StatusLinePreview } from "../../ui/overlays/settings/settings";
import type { OverlayHandle, OverlayOptions } from "../../ui/shell/overlays";
import { StatusBarPreview } from "../../ui/status/composer-facts";
import type { StatusLineSettings } from "../view-model/status-line/types";
import {
	bottomSheetView,
	firstOfKind,
	isWithin,
	fullscreenMenuView,
	layerContent,
	layerDock,
	outcomeLinesView,
	REWIND_PAGE,
	successText,
	usageDashboardView,
} from "./selector-views";

import { cfgAdvisorMaxNotesPerUpdate, cfgAdvisorSyncBacklog } from "../../advisor/settings";
import { cfgBranchSummaryEnabled, cfgCompactionThresholdTokens } from "../../session/context-settings";
import { cfgCycleOrder, cfgDisabledProviders, cfgModelsDefaultScope, cfgSessionModelPicker } from "../../config/model-settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgSessionWorktreeScope } from "../../session/settings";
import { cfgDisplayAdvisorCollapsedLines, cfgDisplayHideToolActivity, cfgTerminalShowImages, cfgSettingsDefaultScope, cfgTreeFilterMode, cfgTuiVimMode } from "../settings";
import { cfgTaskAgentModelOverrides } from "../../task/settings";
import { previewTheme } from "../../ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { listThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { cfgRoleSettings, type RoleSettings } from "../../config/role-settings";
import { cfgEffortRules } from "../../config/effort-policy";
import { cfgContextRules } from "../../config/context-policy";
import { parseCompactionPointInput } from "../../config/compaction-threshold";

function selectorScopeLabel(scope: SettingsScope | "user"): string {
	return t(`overlaysModel.controller.scope.${scope}`);
}

/** First-use boundary for the provider auth catalog. */
async function loadProviderAuthUi() {
	const [{ PASTE_CODE_LOGIN_PROVIDERS }, oauth] = await Promise.all([
		import("@oh-my-pi/pi-ai"),
		import("@oh-my-pi/pi-ai/oauth"),
	]);
	return {
		PASTE_CODE_LOGIN_PROVIDERS,
		getOAuthProviders: oauth.getOAuthProviders,
		getOAuthCredentialProvider: oauth.getOAuthCredentialProvider,
	};
}

/** The settings screen's status line preview as status line settings. */
function statusLinePreview(preview: StatusLinePreview): Partial<StatusLineSettings> {
	return preview as Partial<StatusLineSettings>;
}

/** Keys of a select sheet go to its `picker`. */
const pickerFocus = (root: UiNode): UiNode => firstOfKind(root, "picker");

/** Menus that open at most once: a repeat request focuses the open one. */
export type MenuKind =
	| "settings"
	| "status-line-config"
	| "model-picker"
	| "model-picker-select"
	| "model-hub"
	| "session-model-hub"
	| "model-facts"
	| "agents-dashboard"
	| "agent-hub"
	| "spawn"
	| "agent-menu"
	| "irc-viewer"
	| "usage-dashboard"
	| "advisor-config"
	| "chain-config"
	| "mixture-config"
	| "persona-config"
	| "personality-config"
	| "extensions-dashboard"
	| "history-search"
	| "plugin-selector"
	| "plugin-uninstall-selector"
	| "rewind-selector"
	| "copy-selector"
	| "tree-selector"
	| "session-selector"
	| "oauth-selector"
	| "oauth-logout-selector"
	| "logout-account-selector"
	| "session-account-selector"
	| "reset-usage-selector"
	| "thinking-selector"
	| "debug-selector"
	| "log-viewer"
	| "raw-sse"
	| "session-info"
	| "jobs-panel"
	| "report-panel"
	| "btw-history"
	| "git"
	| "move"
	| "hotkeys";

export interface MenuHost {
	attach(handle: OverlayHandle): void;
	close(): boolean;
}

/** An open menu: registered when the request runs, given its overlay once the screen mounts. */
interface HubPosition {
	roster: HubNavigation;
	transcript?: {
		owner: WeakRef<AgentRef>;
		id: string;
		draft: AgentTranscriptViewerModel["draft"];
		editing: boolean;
		scroll: number;
		follow: boolean;
		expanded: boolean;
	};
}

interface OpenMenu {
	readonly reopen: () => void;
	handle?: OverlayHandle;
	blocksHistory?: () => boolean;
	/** The node holding the menu's keys. */
	focus?: UiNode;
}

/**
 * Return input to the current editor-slot owner: the composer, or a dialog
 * shown in its place (an approval prompt that fired while a fullscreen
 * overlay was up, issue #3349).
 */
export function focusActiveEditorArea(ctx: InteractiveModeContext): void {
	ctx.shell.focus(null);
}

export class SelectorController {
	/**
	 * Each single-instance menu from the moment it is requested until it closes,
	 * so a repeat request (typed or clicked while the first is still loading,
	 * or from a composer that stays reachable, as in Tern's native view)
	 * focuses it instead of stacking another menu on top.
	 */
	#openMenus = new Map<MenuKind, OpenMenu>();
	readonly #menuHistory = new MenuHistory<MenuKind | `agents-dashboard:${string}` | `agent-hub:${string}` | `advisor-config:${string}` | `settings:${string}` | `tree-selector:${string}` | "copy-blocks" | "conversation", { reopen: () => void }>("conversation");
	#navigatingHistory = false;
	#authorMemory?: { sessionId: string; overrides: AuthorOverrideMemory };
	/** The open agent hub's handle (deep links into the open hub). */
	#agentHub: AgentHubHandle | undefined;
	#leaveHubTranscript?: () => void;
	#hubRequest = 0;

	constructor(private ctx: InteractiveModeContext) {}

	#authorGenerationDeps(structured: boolean): AuthorGenerationDeps {
		const session = this.ctx.session;
		const settings = this.ctx.settings;
		const sessionId = this.ctx.sessionManager.getSessionId();
		if (this.#authorMemory?.sessionId !== sessionId) {
			this.#authorMemory = { sessionId, overrides: new AuthorOverrideMemory() };
		}
		const assertTarget = this.#capturePersonaTarget();
		const { modelRegistry } = session;
		return {
			browserSource: createModelBrowserSource(settings, model => session.effectiveServiceTier(model)),
			models: () => getAuthorModels(modelRegistry, settings, structured, session.model?.provider),
			preview: target =>
				previewAuthorTarget(
					{ settings, modelRegistry, structured, sessionProvider: session.model?.provider },
					target,
				),
			formatSelector: formatModelStringWithRouting,
			memory: this.#authorMemory.overrides,
			isCurrent: () => {
				try {
					assertTarget();
					return true;
				} catch {
					return false;
				}
			},
		};
	}

	/** Refuse to redirect configuration writes after a project or session change. */
	#capturePersonaTarget(): () => void {
		const settings = this.ctx.settings;
		const manager = this.ctx.sessionManager;
		const target = this.#definitionHistoryTarget();
		return () => {
			if (
				this.ctx.settings !== settings ||
				this.ctx.sessionManager !== manager ||
				this.#definitionHistoryTarget() !== target
			) {
				throw new Error(t("overlaysModel.personaConfig.targetChanged"));
			}
		};
	}

	#definitionHistoryTarget(): string {
		const manager = this.ctx.sessionManager;
		return JSON.stringify([
			manager.getCwd(),
			manager.getSessionId(),
			manager.getSessionFile(),
			this.ctx.settings.sessionSettingsFile,
		]);
	}

	/**
	 * Mount `menu`'s screen as a primary fullscreen menu (the one modal path
	 * shared by Settings, Model Hub, Agent Hub and the dashboards). `focus`
	 * picks the node holding the keys (default: the screen); `onKey` takes keys
	 * on the layer itself, for screens that rebuild their root. The menu is
	 * released however it closes.
	 */
	#showFullscreenMenu(
		kind: MenuKind,
		menu: OpenMenu,
		view: () => JSXNode,
		options: { focus?: (screen: UiNode) => UiNode; onKey?: (key: KeyEvent) => boolean; onClose?: () => void } = {},
	): OverlayHandle {
		// Tern docks a prefs sheet beside the session when it is a direct layer child.
		const sheet = kind === "settings" && this.ctx.shell.host?.feature("aside");
		const handle = this.ctx.shell.overlays.show(
			sheet ? view : () => fullscreenMenuView(kind, view(), options.onKey,kind==="irc-viewer"?{role:"omp.irc"}:undefined),
			{
				focus: root => {
					const screen = sheet ? root : layerContent(root);
					menu.focus = options.onKey ? root : (options.focus?.(screen) ?? screen);
					return menu.focus;
				},
				onClose: () => {
					this.#releaseMenu(kind, menu);
					options.onClose?.();
				},
			},
		);
		menu.handle = handle;
		return handle;
	}

	/**
	 * Bring the open `kind` menu forward; true when one was open (or is still
	 * loading) and the request is handled. A menu another overlay covers is
	 * raised over it with its state intact.
	 */
	#focusOpenMenu(kind: MenuKind): boolean {
		const open = this.#openMenus.get(kind);
		if (!open) return false;
		if (!this.#navigatingHistory) this.#menuHistory.visit(kind, { reopen: open.reopen });
		if (open.handle && !open.handle.closed) {
			this.ctx.shell.overlays.raise(open.handle);
			this.ctx.shell.focus(open.focus ?? open.handle.node);
		}
		return true;
	}

	openMenu(kind: MenuKind, reopen: () => void): MenuHost | undefined {
		if (this.#focusOpenMenu(kind)) return undefined;
		const menu = this.#claimMenu(kind, reopen);
		return {
			attach: handle => {
				if (this.#openMenus.get(kind) !== menu) { handle.close(); return; }
				menu.handle = handle;
			},
			close: () => {
				if (this.#openMenus.get(kind) !== menu) return false;
				this.#releaseMenu(kind, menu);
				return true;
			},
		};
	}

	#claimMenu(kind: MenuKind, reopen: () => void): OpenMenu {
		const menu: OpenMenu = { reopen };
		for (const [other, pending] of this.#openMenus) if (!pending.handle) this.#openMenus.delete(other);
		this.#openMenus.set(kind, menu);
		if (!this.#navigatingHistory) this.#menuHistory.visit(kind, { reopen });
		return menu;
	}

	#releaseMenu(kind: MenuKind, menu: OpenMenu): void {
		if (this.#openMenus.get(kind) !== menu) return;
		this.#openMenus.delete(kind);
		if (this.#navigatingHistory) return;
		queueMicrotask(() => {
			if (!this.#navigatingHistory && !this.#openMenus.size) this.#menuHistory.visit("conversation");
		});
	}

	navigateMenuHistory(direction: -1 | 1): boolean {
		if (this.ctx.shell.focused() === this.ctx.composer.field && this.ctx.composer.completing()) return true;
		const top = this.ctx.shell.overlays.top();
		if ([...this.#openMenus.values()].some(menu => menu.blocksHistory?.()) ||
			(top && ![...this.#openMenus.values()].some(menu => menu.handle === top))) {
			this.ctx.showStatus(t("overlaysModel.controller.menu.finish_prompt"));
			return true;
		}
		const target = this.#menuHistory.peek(direction);
		if (!target) return false;
		this.#navigatingHistory = true;
		try {
			if (direction < 0) this.#menuHistory.back();
			else this.#menuHistory.forward();
			const open = [...this.#openMenus.values()];
			this.#openMenus.clear();
			for (const menu of open.reverse()) menu.handle?.close();
			if (target.state) target.state.reopen();
			else this.focusActiveEditorArea();
		} finally {
			this.#navigatingHistory = false;
		}
		return true;
	}

	/** Close `kind`'s menu and give the keys back to the editor area. */
	#closeMenu(menu: OpenMenu): void {
		menu.handle?.close();
		this.focusActiveEditorArea();
	}

	/**
	 * Serialize default-role mutations with `/modelpreset switch`, which holds the
	 * same shared tail in `config/model-presets.ts` for its whole apply.
	 */
	async #acquireDefaultRoleMutation(): Promise<() => void> {
		return acquireModelRoleMutation();
	}

	/**
	 * Restore keyboard focus to whatever currently owns the editor slot: the
	 * composer, or a hook selector/input/editor `ExtensionUiController` showed
	 * in its place — e.g. an approval prompt that fired while a fullscreen
	 * overlay was up, where the overlay's own focus restore would land on the
	 * covered composer (issue #3349).
	 */
	focusActiveEditorArea(): void {
		focusActiveEditorArea(this.ctx);
	}

	/**
	 * Show a picker in the composer's place until it calls `done`; the composer
	 * and its focus come back then. Keys go to the screen's first picker.
	 */
	#showInEditorArea(build: (done: () => void) => JSXNode, focus: OverlayOptions["focus"] = pickerFocus): void {
		const done = (): void => handle.close();
		const handle = this.ctx.showEditorAreaDialog(() => build(done), { focus });
	}

	showSettingsSelector(initialScope?: SettingsScope): void {
		this.#openSettings(initialScope);
	}

	#openSettings(initialScope?: SettingsScope, initial?: SettingsNavigation): void {
		if (this.#focusOpenMenu("settings")) return;
		let saved = initial;
		const menu = this.#claimMenu("settings", () => this.#openSettings(saved?.scope ?? initialScope, saved));
		let pluginWrites = 0;
		let blocked: (() => boolean) | undefined;
		menu.blocksHistory = () => pluginWrites > 0 || !!blocked?.();
		// Startup-deferred extensions bind first, so the todo backend row lists their backends.
		const themes = this.ctx.session.hasPendingDeferredExtensions
			? Promise.all([listThemes(), this.ctx.session.loadDeferredExtensions()]).then(([names]) => names)
			: listThemes();
		themes
			.then(async availableThemes => {
				await this.ctx.settings.recheckSettingsFiles();
				if (this.#openMenus.get("settings") !== menu) return;
				// Fullscreen settings editor on the alternate screen: the transcript stays untouched underneath.
				const done = () => this.#closeMenu(menu);
				this.#showFullscreenMenu(
					"settings",
					menu,
					() =>
						SettingsWindow({
							context: {
								availableThinkingLevels: [...this.ctx.session.getAvailableThinkingLevels()],
								tools: () => settingsToolEntries(this.ctx.session.getToolInventory()),
								availableThemes,
								runtimeOptions: new Map([[cfgTodoBackend.id, this.#todoBackendOptions()]]),
								providers: [
									...new Set(this.ctx.session.getAvailableModels().map(model => model.provider)),
								].sort((a, b) => a.localeCompare(b)),
								settings: createSettingsHost(this.ctx.settings, initialScope ?? cfgSettingsDefaultScope.get(this.ctx.settings)),
								vim: cfgTuiVimMode.get(this.ctx.settings),
								terminalRows: () => this.ctx.shell.size().rows,
								plugins: createPluginSettingsHost(getProjectDir()),
								composerPreviewStatus: {
									settings: this.ctx.statusLine.settings,
									facts: this.ctx.statusLine.facts,
								},
								model: this.ctx.session.model,
								graphics: this.ctx.shell.host?.driver.capabilities.images != null,
							},
							pluginsPage: createPluginSettingsPage,
							navigation: initial,
							callbacks: {
								onChange: (id, value) => {
									this.handleSettingChange(id, lookup(id)?.get(this.ctx.settings) ?? value);
									// A backend offered here is registered, so it gets the current list at once. An approved
									// `cfg://` write can name one whose extension is still loading, like a config reload:
									// those get the list with the next change. The effective value decides: a project or
									// runtime layer can keep another backend selected over the global one written here.
									if (id === cfgTodoBackend.id) {
										const backend = cfgTodoBackend.get(this.ctx.session.settings);
										if (backend !== NATIVE_TODO_BACKEND) {
											this.ctx.session.extensionRunner?.syncTodoBackend(
												backend,
												this.ctx.session.getTodoPhases(),
											);
										}
									}
								},
								onThemePreview: async themeName => {
									await previewTheme(themeName);
								},
								onStatusLinePreview: preview => this.ctx.statusLine.previewSettings(statusLinePreview(preview)),
								getStatusLinePreview: () => this.#statusLinePreviewSpans(),
								describeStatusLinePreview: () => this.#statusLinePreviewView(),
								onPendingPluginWrite: delta => { pluginWrites += delta; },
								onHistoryGuard: guard => { blocked = guard; },
								onDetails: (title, content) => {
									const sheet = this.ctx.shell.overlays.show(() => reportSheetView(reportPanelView({
										title, body: reportTextView(content), closeKey: actionKey("tui.select.cancel"),
										maxRows: () => this.ctx.shell.size().rows, onClose: () => sheet.close(),
									}), { page: !this.ctx.shell.native(), head: title, onKey: key => {
										if (key.id !== "f2" || key.kind !== "press") return false;
										sheet.close(); return true;
									} }), {
										focus: root => firstOfKind(root, "col"),
										onClose: () => {
											if (this.#openMenus.get("settings") === menu && menu.focus) this.ctx.shell.focus(menu.focus);
										},
									});
								},
								onLeave: state => { saved = state; },
								onVisit: (previous, page) => {
									if (this.#openMenus.get("settings") !== menu) return;
									this.#menuHistory.current.state = { reopen: () => this.#openSettings(previous.scope, previous) };
									this.#menuHistory.visit(page ? `settings:${page}` : "settings", { reopen: menu.reopen });
								},
								onApply: async selectedScope => {
									await this.ctx.settings.flush();
									if (selectedScope === "session") return t("overlaysModel.controller.settings.local_session_scope");
									await this.ctx.settings.applySettingsReload();
									const result = await broadcastSettingsReload(selectedScope, this.ctx.sessionManager.getCwd());
									const { notified, unsupported, failed } = result;
									if (unsupported && failed) {
										return t("overlaysModel.controller.settings.applied_restart_and_failed", {
											notified,
											unsupported,
											failed,
										});
									}
									if (unsupported) {
										return t("overlaysModel.controller.settings.applied_restart", { notified, unsupported });
									}
									if (failed) {
										return t("overlaysModel.controller.settings.applied_failed", { notified, failed });
									}
									return t("overlaysModel.controller.settings.applied", { notified });
								},
								onOpenConfigFile: async scope => {
									const env = this.ctx.session.environment.snapshot();
									const command = getEditorCommand(env);
									if (!command) throw new Error("Set VISUAL or EDITOR to open this file.");
									await this.ctx.settings.flush();
									if (scope === "session") await this.ctx.settings.saveSessionSettings();
									const file = await resolveConfigViewFile({ kind: "settings", scope }, {
										settings: this.ctx.settings, models: this.ctx.session.modelRegistry,
									});
									if (!file) throw new Error(t(scope === "session" ? "overlaysModel.controller.settings.no_session_file" : "overlaysModel.controller.settings.no_builtin_file"));
									if (this.#openMenus.get("settings") !== menu) return;
									await fs.promises.mkdir(path.dirname(file), { recursive: true });
									if (this.#openMenus.get("settings") !== menu) return;
									const code = await this.ctx.suspend(() => openEditorOnPath(command, file, env));
									if (scope === "session") await this.ctx.settings.reloadSessionSettings();
									else await this.ctx.settings.reloadFromDisk();
									if (code !== 0) this.ctx.showWarning(t("overlaysModel.controller.settings.editor_exit", { code }));
								},
								onPluginsChanged: async () => {
									const projectPath = await resolveActiveProjectRegistryPath(this.ctx.sessionManager.getCwd());
									clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
									await this.ctx.refreshSkillState();
									await this.ctx.refreshSlashCommandState();
									resetCapabilities();
								},
								onCancel: done,
							},
						}),
					{
						focus: screen => firstOfKind(screen, "prefs"),
						// Restore the status line to the saved settings.
						onClose: () => this.ctx.statusLine.previewSettings(undefined),
					},
				);
			})
			.catch((error: unknown) => {
				// A menu that never opened must not block the next `/settings`.
				this.#releaseMenu("settings", menu);
				throw error;
			});
	}

	/** The status line as the settings preview shows it in the terminal: the composer shape's status row. */
	#statusLinePreviewSpans(): readonly TspSpan[] {
		const row = this.ctx.statusLinePreviewRow(untrack(this.ctx.shell.size).columns);
		return row ? [{ t: row }] : [];
	}

	/** The status line with the preview settings, as a bar of its own. */
	#statusLinePreviewView(): JSXNode {
		return StatusBarPreview({ settings: this.ctx.statusLine.settings, facts: this.ctx.statusLine.facts });
	}

	/**
	 * Fullscreen `/usage` dashboard on the alternate screen (the /settings
	 * idiom): compact subscriptions grid + daily activity heatmap, with the
	 * classic full report one keypress away. Takes no transcript space.
	 */
	showUsageDashboard(reports: UsageReport[]): void {
		this.#openUsageDashboard(reports);
	}

	#openUsageDashboard(reports: UsageReport[], navigation?: ReturnType<UsageDashboardModel["navigation"]>): void {
		// Checked here, not before the fetch: a repeat `/usage` whose fetch lands
		// while the first dashboard is open focuses it instead of stacking a copy.
		const kind = "usage-dashboard";
		if (this.#focusOpenMenu(kind)) return;
		const authStorage = this.ctx.session.modelRegistry.authStorage;
		const accounts = selectReportableAccounts(
			collectStoredAccounts(authStorage),
			provider => authStorage.usage.providerFor(provider) !== undefined,
		);
		if (reports.length === 0 && accounts.length === 0) {
			this.ctx.showWarning("No usage data available.");
			return;
		}
		const unavailableAccounts = collectUnreportedAccounts(reports, accounts).map(account => ({
			provider: account.provider,
			label: accountIdentityLabel(account),
		}));
		const currentProvider = this.ctx.session.model?.provider;
		const activeAccount = currentProvider
			? this.ctx.session.modelRegistry.authStorage.oauth.identity(currentProvider, this.ctx.session.sessionId)
			: undefined;
		const usageModelSelectors = this.ctx.session.getUsageReportingModelSelectors(reports);
		const menu = this.#claimMenu(kind, () => this.#openUsageDashboard(dashboard.reports, dashboard.navigation()));
		const size = this.ctx.shell.size;
		const dashboard = new UsageDashboardModel({
			navigation,
			reports,
			unavailableAccounts,
			renderDetail: (width, current) =>
				renderUsageReports(
					current,
					currentTheme(),
					Date.now(),
					width,
					provider => (provider === currentProvider ? activeAccount : undefined),
					usageModelSelectors,
					unavailableAccounts,
				),
			// A rejection leaves the dashboard up with "History unavailable" in place of the heatmap.
			loadActivity: async (push, signal) => {
				try {
					await loadDailyActivity(push, signal);
				} catch (error) {
					logger.warn("Usage activity history unavailable", {
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				}
			},
			refresh: () => this.ctx.session.fetchUsageReports(),
			terminalRows: () => size().rows,
			onClose: () => this.#closeMenu(menu),
		});
		// Keep focus on the stable layer when the dashboard rebuilds its body.
		menu.handle = this.ctx.shell.overlays.show(
			() =>
				usageDashboardView(this.ctx.shell.native(), UsageDashboard({ model: dashboard }), key =>
					dashboard.key(key),
				),
			{
				onClose: () => {
					this.#releaseMenu(kind, menu);
					dashboard.close();
				},
			},
		);
	}

	showAgentMenu(shutdown: () => void, restart: () => void, forceShutdown: () => void): void {
		const kind = "agent-menu";
		if (this.#focusOpenMenu(kind)) return;
		const menu = this.#claimMenu(kind, () => this.showAgentMenu(shutdown, restart, forceShutdown));
		const close = (): boolean => {
			if (this.#openMenus.get(kind) !== menu || !menu.handle || menu.handle.closed) return false;
			this.#closeMenu(menu);
			return true;
		};
		menu.handle = this.ctx.shell.overlays.show(() => agentMenu({ shutdown, restart, forceShutdown, close }), {
			focus: pickerFocus,
			onClose: () => this.#releaseMenu(kind, menu),
		});
	}

	showAdvisorConfigure(): void {
		this.#openAdvisorConfigure();
	}

	#openAdvisorConfigure(initial?: AdvisorScopeState): void {
		if (this.#focusOpenMenu("advisor-config")) return;
		const target = this.#definitionHistoryTarget();
		let saved = initial;
		const reopen = (state?: AdvisorScopeState) => {
			if (this.#definitionHistoryTarget() === target) this.#openAdvisorConfigure(state);
			else this.ctx.showWarning(t("overlaysModel.personaConfig.targetChanged"));
		};
		const menu = this.#claimMenu("advisor-config", () => reopen(saved));
		const cwd = this.ctx.sessionManager.getCwd();
		const assertTarget = this.#capturePersonaTarget();
		const agentDir = getAgentDir() ?? getProjectDir();
		void (async () => {
			// "Project" scope edits the repo-root WATCHDOG.yml (the project-level file
			// discovery walks), not the launch subdir — `getProjectDir()` is only cwd.
			let projectDir = cwd;
			try {
				projectDir = vcs.repo(cwd)?.root() ?? cwd;
			} catch {
				projectDir = cwd;
			}
			const sessionDir = this.ctx.sessionManager.getArtifactsDir() ?? undefined;
			const discovered = await discoverAdvisorConfigs(cwd, agentDir, sessionDir);
			const effectiveRoster = signal(discovered.effectiveRoster);
			const candidates = [...discovered.files];
			const scopes: AdvisorConfigScope[] = [
				"user",
				"project",
				"project-omp",
				...(sessionDir ? ["session" as const] : []),
			];
			for (const scope of scopes) {
				const filePath = await resolveAdvisorConfigEditPath(scope, { projectDir, agentDir, sessionDir });
				if (!candidates.some(file => file.path === filePath)) candidates.push({ path: filePath, scope });
			}
			const files = await Promise.all(
				candidates.map(async file => ({
					...file,
					doc: await loadWatchdogConfigFile(file.path),
				})),
			);
			if (this.#openMenus.get("advisor-config") !== menu) return;
			assertTarget();
			const generator = createAdvisorGenerator({
				settings: this.ctx.settings,
				modelRegistry: this.ctx.session.modelRegistry,
				sessionProvider: () => this.ctx.session.model?.provider,
				cwd,
				availableToolNames: this.ctx.session.getAdvisorAvailableToolNames(),
			});
			// Label the seeded implicit-default row with the actual advisor-role model
			// (NOT the first live advisor, which may be a named advisor from another scope).
			const advisorRoleSel = resolveAdvisorRoleSelection(
				this.ctx.settings,
				this.ctx.session.modelRegistry.getAvailable(),
			);
			const defaultAdvisorModel = advisorRoleSel?.model;
			const deps: AdvisorConfigDeps = {
				effectiveRoster,
				getDefaultSystemPrompt: (advisor, doc) => {
					const maxNotesPerUpdate = resolveAdvisorMaxNotesPerUpdate(
						advisor.maxNotesPerUpdate,
						doc.maxNotesPerUpdate,
						cfgAdvisorMaxNotesPerUpdate.get(this.ctx.settings),
					);
					const chatMode = this.ctx.session.chatMode;
					return chatMode
						? renderChatAdvisorPrompt(chatMode.mode, maxNotesPerUpdate, this.ctx.sessionManager.getCwd())
						: renderPromptAsset(
								"advisor/system.md",
								advisorSystemPrompt,
								{
									max_notes_per_update: maxNotesPerUpdate,
									include_thinking: advisor.includeThinking !== false,
								},
								{ cwd: this.ctx.sessionManager.getCwd() },
							);
				},
				getAvailableModels: () => this.ctx.session.modelRegistry.getAvailable(),
				mruOrder: createModelBrowserSource(this.ctx.settings).mruOrder,
				defaultToolNames: ADVISOR_DEFAULT_TOOL_NAMES,
				externalEditor: text => {
					const env = this.ctx.session.environment.snapshot();
					const command = getEditorCommand(env);
					return command ? this.ctx.suspend(() => openInEditor(command, text, { env })) : Promise.resolve(null);
				},
				scopedModels: this.ctx.session.scopedModels,
				availableToolNames: this.ctx.session.getAdvisorAvailableToolNames(),
				syncBacklog: cfgAdvisorSyncBacklog.get(this.ctx.settings),
				defaultModelLabel: defaultAdvisorModel
					? `${defaultAdvisorModel.provider}/${defaultAdvisorModel.id}`
					: undefined,
			};
			const callbacks: AdvisorScopeCallbacks = {
				refreshRoster: async () => {
					const next = await discoverAdvisorConfigs(cwd, agentDir, sessionDir);
					assertTarget(); effectiveRoster.set(next.effectiveRoster);
				},
				assertTarget,
				author: this.#authorGenerationDeps(true),
				activationSets: createAdvisorActivationSetSource(this.ctx.settings, { cwd, agentDir, sessionDir }),
				copyPrompt: copyToClipboard,
				generateAdvisor: (bases, comment, signal, target) => generator.generate(bases, comment, signal, target),
				openFile: async filePath => {
					assertTarget();
					const env = this.ctx.session.environment.snapshot();
					const command = getEditorCommand(env);
					if (!command) throw new Error("Set VISUAL or EDITOR to open this file.");
					await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
					assertTarget();
					const code = await this.ctx.suspend(() => openEditorOnPath(command, filePath, env));
					if (code !== 0) throw new Error(t("overlaysModel.controller.settings.editor_exit", { code }));
				},
				loadFile: loadWatchdogConfigFile,
				saveFile: async (filePath, doc, options) => {
					assertTarget();
					await saveWatchdogConfigFile(filePath, doc, options);
					this.ctx.showStatus(t("overlaysModel.controller.advisor.saved", { path: shortenPath(filePath) }));
				},
				apply: async () => {
					// Re-discover the merged roster (project + user) so the live advisors
					// reflect cross-level precedence, not just the edited file. Only
					// advisors whose effective configuration changed restart.
					const discovered = await discoverAdvisorConfigs(cwd, agentDir, sessionDir);
					assertTarget();
					effectiveRoster.set(discovered.effectiveRoster);
					const count = this.ctx.session.applyAdvisorConfigs(
						advisorRosterForRuntime(discovered),
						discovered.sharedInstructions,
						discovered.sharedMaxNotesPerUpdate,
					);
					this.ctx.statusLine.refresh();
					if (discovered.warnings.length > 0) {
						this.ctx.showWarning(`WATCHDOG.yml: ${sanitizeDisplayWarnings(discovered.warnings).join("; ")}`);
					}
					this.ctx.showStatus(
						count === 1
							? t("overlaysModel.controller.advisor.applied_one", { count })
							: count > 0
								? t("overlaysModel.controller.advisor.applied_many", { count })
								: t("overlaysModel.controller.advisor.applied_inactive"),
					);
					},
				close: () => this.#closeMenu(menu),
				notify: message => this.ctx.showStatus(message),
				warn: message => this.ctx.showWarning(message),
				stats: () => this.ctx.session.getAdvisorStats().advisors,
				getUsageReports: async () => {
					const reports = await this.ctx.session.fetchUsageReports?.();
					return reports ? collapseSharedUsageReports(reports) : null;
				},
				getQuotaLimitFilter: (provider, sessionId) => {
					const identity = this.ctx.session.modelRegistry.authStorage.oauth.identity(
						provider,
						sessionId ?? this.ctx.session.sessionId,
					);
					return identity ? (report, limit) => limitMatchesActiveAccount(report, limit, identity) : undefined;
				},
			};
			this.#showFullscreenMenu("advisor-config", menu, () => AdvisorScopes({
				deps, files, callbacks, initial, aside: () => this.ctx.shell.host?.feature("aside") ?? false,
				bindBlocked: blocked => { menu.blocksHistory = blocked; },
				onLeave: current => { saved = current; },
				onVisit: (previous, page) => {
					if (this.#openMenus.get("advisor-config") !== menu) return;
					this.#menuHistory.current.state = { reopen: () => reopen(previous) };
					this.#menuHistory.visit(`advisor-config:${page}`, { reopen: menu.reopen });
				},
				focus: () => {
					if (!menu.handle || menu.handle.closed || this.ctx.shell.overlays.top() !== menu.handle) return;
					menu.focus = firstOfKind(menu.handle.node, "picker", "prefs");
					this.ctx.shell.focus(menu.focus);
				},
			}), { focus: pickerFocus, onClose: () => generator.dispose() });
		})().catch(error => {
			if (this.#openMenus.get("advisor-config") !== menu) return;
			this.#releaseMenu("advisor-config", menu);
			this.ctx.showWarning(String(error));
		});
	}

	showHistorySearch(): void {
		this.#openHistorySearch();
	}

	#openHistorySearch(initial?: HistoryNavigation): void {
		const open = this.#openMenus.get("history-search");
		if (open?.handle && !open.handle.closed) {
			this.ctx.shell.focus(open.focus ?? open.handle.node);
			return;
		}
		const session = this.ctx.session;
		let saved = initial;
		const historyStorage = this.ctx.historyStorage;
		if (!historyStorage) return;
		// Ctrl+R also opens over hook/ask prompts that replace the composer in the
		// editor slot; the pick belongs to that prompt, not the hidden composer.
		const prompt = this.ctx.promptPasteTarget;
		const focused = this.ctx.shell.focused();
		const target =
			prompt && focused && (focused === prompt.node || isWithin(focused, prompt.node)) ? prompt : this.ctx.composer;
		const build = (done: () => void) =>
			HistorySearch({
				source: historyStorage,
				initial,
				onLeave: state => { saved = state; },
				vim: cfgTuiVimMode.get(this.ctx.settings),
				schedule(run, ms) {
					const timer = setTimeout(run, ms);
					return () => clearTimeout(timer);
				},
				onSelect: text => {
					done();
					if (target === prompt && this.ctx.promptPasteTarget !== prompt) return;
					if (this.ctx.session !== session || this.ctx.historyStorage !== historyStorage) return;
					target.setText(text);
				},
				onCancel: done,
			});
		if (!focused || focused === this.ctx.composer.field) {
			const menu = this.#claimMenu("history-search", () => {
				if (this.ctx.historyStorage === historyStorage && this.ctx.session === session && !this.ctx.promptPasteTarget) {
					this.#openHistorySearch(saved);
				}
			});
			const handle = this.ctx.showEditorAreaDialog(() => build(() => handle.close()), {
				focus: root => (menu.focus = pickerFocus(root)),
				onClose: () => this.#releaseMenu("history-search", menu),
			});
			menu.handle = handle;
			return;
		}
		// A new editor-area dialog would dispose the prompt we must return to.
		const overlay = this.ctx.shell.overlays.show(() => {
			const picker = build(() => overlay.close());
			return this.ctx.shell.native() ? picker : bottomSheetView("history", picker);
		}, { focus: pickerFocus });
	}

	/**
	 * Show the Extension Control Center dashboard.
	 * Replaces /status with a unified view of all providers and extensions.
	 */
	async showExtensionsDashboard(): Promise<void> {
		if (this.#focusOpenMenu("extensions-dashboard")) return;
		let saved: ReturnType<ExtensionDashboardModel["navigationSnapshot"]> | undefined;
		const session = this.ctx.session;
		const reopen = () => {
			void this.#openExtensionsDashboard(reopen, this.ctx.session === session ? saved : undefined, state => { saved = state; })
				.catch(error => this.ctx.showError(String(error)));
		};
		await this.#openExtensionsDashboard(reopen, undefined, state => { saved = state; });
	}

	async #openExtensionsDashboard(
		reopen: () => void,
		saved: ReturnType<ExtensionDashboardModel["navigationSnapshot"]> | undefined,
		remember: (state: ReturnType<ExtensionDashboardModel["navigationSnapshot"]>) => void,
	): Promise<void> {
		const menu = this.#claimMenu("extensions-dashboard", reopen);
		const dashboard = await ExtensionDashboardModel.create({
			runtime: createExtensionDashboardRuntime({
				cwd: getProjectDir(),
				settings: this.ctx.settings,
				extensionRoots: () => this.ctx.session.effectiveExtensionRoots,
				mcpManager: this.ctx.mcpManager,
				eventBus: this.ctx.eventBus,
				onMcpToolsChanged: tools => this.ctx.session.refreshMCPTools(tools),
				onRulesChanged: () => this.ctx.session.refreshRules(),
				browserMcpFilterEnabled: () =>
					this.ctx.session.getEvalPreludes().some(definition => definition.name === "browser"),
			}),
			terminal: { theme: currentTheme, size: this.ctx.shell.size },
			toolSource: {
				getLiveTool: name => liveToolRecordFromSession(this.ctx.session, name),
				listLiveTools: () => listLiveToolRecords(this.ctx.session),
				subscribe: changed => this.ctx.session.subscribeCommandMetadataChanged(changed),
			},
			expandKey: this.ctx.keybindings.keysFor("app.tools.expand")[0],
			onClose: () => {
				menu.handle?.close();
				this.focusActiveEditorArea();
			},
		}).catch(error => {
			this.#releaseMenu("extensions-dashboard", menu);
			throw error;
		});
		if (this.#openMenus.get("extensions-dashboard") !== menu) {
			dashboard.dispose();
			return;
		}
		if (saved) dashboard.restoreNavigation(saved);
		menu.blocksHistory = () => dashboard.blocksMenuHistory;
		this.#showFullscreenMenu("extensions-dashboard", menu, () => ExtensionDashboard({ model: dashboard }), {
			onClose: () => {
				remember(dashboard.navigationSnapshot());
				dashboard.dispose();
			},
		});
	}

	/**
	 * Fullscreen git UI on the alternate screen (the /models idiom): split
	 * diff viewer, staging sidebar, and commit composer. Resolves focus back
	 * to the editor when the user closes it.
	 */
	async showGitTui(revision?: string): Promise<void> {
		try {
			await showGitOverlay(this.ctx.shell, {
				cwd: getProjectDir(),
				revision,
				usageLedger: this.ctx.sessionManager,
			});
		} catch (error) {
			this.ctx.showStatus(error instanceof Error ? error.message : String(error));
		}
		this.focusActiveEditorArea();
	}

	/**
	 * Fullscreen agents hub on the alternate screen (the /models idiom): scope
	 * sidebar, agent rows, and chip strips that dive into the model browser.
	 */
	async showAgentsDashboard(): Promise<void> {
		return this.#openAgentsDashboard();
	}

	async #openAgentsDashboard(initial?: AgentsPosition): Promise<void> {
		if (this.#focusOpenMenu("agents-dashboard")) return;
		let saved = initial;
		const target = this.#definitionHistoryTarget();
		const reopen = (state?: AgentsPosition) => {
   if (this.#definitionHistoryTarget() === target) void this.#openAgentsDashboard(state);
   else this.ctx.showWarning(t("overlaysModel.personaConfig.targetChanged"));
  };
  const menu = this.#claimMenu("agents-dashboard", () => reopen(saved));
		if (this.#navigatingHistory) this.#menuHistory.current.state = { reopen: menu.reopen };
		const activeModel = this.ctx.session.model;
		const activeModelPattern = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
		const defaultModelPattern = this.ctx.settings.getModelRole("default");
		const assertTarget = this.#capturePersonaTarget();
			const personaLocation = () => sessionPersonaLocation(this.ctx.session.sessionManager);
			const deps = createAgentsHubDeps(
				this.ctx.sessionManager.getCwd(),
				this.ctx.settings,
				this.ctx.session.modelRegistry,
				() => this.ctx.session.effectiveExtensionRoots,
				activeModelPattern,
				defaultModelPattern,
				model => this.ctx.session.effectiveServiceTier(model),
				{
					author: this.#authorGenerationDeps(true),
     assertTarget: () => {
      assertTarget();
      if (this.#openMenus.get("agents-dashboard") !== menu || menu.handle?.closed) throw new Error("The agents dashboard closed. Reopen /agents.");
     },
					sessionProvider: () => this.ctx.session.model?.provider,
					tools: () => this.ctx.session.getAllToolInfos(),
					skills: () => this.ctx.session.skills,
					promptTemplates: () => this.ctx.session.promptTemplates,
					sessionDir: () => this.ctx.session.getSessionDefinitionsDir(),
					// Only materialize this manager's own transcript. A different owner must already be on disk.
					ensureSessionTranscript: async () => {
						const manager = this.ctx.session.sessionManager;
						const dir = this.ctx.session.getSessionDefinitionsDir();
						if (dir !== undefined && dir === artifactsDirectoryFor(manager.getSessionFile()))
							await manager.ensureDefinitionTranscript();
					},
					personaLocation,
					externalEditor: text => {
						const env = this.ctx.session.environment.snapshot();
						const command = getEditorCommand(env);
						return command ? openInEditor(command, text, { env }) : Promise.resolve(null);
					},
				},
			);
		const size = this.ctx.shell.size;
		let dashboard: AgentsHandle | undefined;
		menu.blocksHistory = () => dashboard?.blocksHistory() ?? false;
		const handle = this.#showFullscreenMenu("agents-dashboard", menu, () =>
			AgentsHub({
    initial,
    visit: page => {
     if (!dashboard || this.#openMenus.get("agents-dashboard") !== menu) return;
     const previous = dashboard.position();
     this.#menuHistory.current.state = { reopen: () => reopen(previous) };
     this.#menuHistory.visit(page ? `agents-dashboard:${page}` : "agents-dashboard", { reopen: menu.reopen });
    },
    deps: {
     ...deps,
     historyTarget: target,
     openDefinitionFile: async (filePath, destinations) => {
      await deps.assertDefinitionWritable(filePath, destinations);
      const env = this.ctx.session.environment.snapshot();
      const command = getEditorCommand(env);
      if (!command) throw new Error("Set VISUAL or EDITOR to open this file.");
      const code = await this.ctx.suspend(() => openEditorOnPath(command, filePath, env));
      if (code !== 0) throw new Error(t("overlaysModel.controller.settings.editor_exit", { code }));
     },
    },
				rows: () => size().rows,
				onCancel: () => this.#closeMenu(menu),
				focusPage: () => {
					if (!menu.handle || menu.handle.closed || this.ctx.shell.overlays.top() !== menu.handle) return;
					menu.focus = firstOfKind(menu.handle.node, "prefs", "picker", "card");
					this.ctx.shell.focus(menu.focus);
				},
				ref: hub => {
					dashboard = hub;
				},
			}),
			{ focus: root => firstOfKind(root, "prefs", "picker", "card"), onClose: () => {
				saved = dashboard?.position();
				dashboard = undefined;
				deps.dispose?.();
			} },
		);
		try {
			await dashboard?.reload();
		} catch (error) {
			// A dashboard that never loaded must not block the next `/agents`.
			handle.close();
			throw error;
		}
	}

	/** `todo.backend` choices: `Native`, then every backend an enabled extension registered. */
	#todoBackendOptions(): SubmenuOption[] {
		const options: SubmenuOption[] = [
			{ value: NATIVE_TODO_BACKEND, label: "Native", description: "Keep the todo list in the session only" },
		];
		for (const [id, { definition }] of this.ctx.session.extensionRunner?.getTodoBackends() ?? []) {
			options.push({ value: id, label: definition.label ?? id, description: definition.description });
		}
		return options;
	}

	/**
	 * Apply the side effects of a setting change the user made in this process
	 * (settings selector, approved `cfg://` writes); the value is already stored.
	 * Only `defaultThinkingLevel` needs this: it also switches the live session,
	 * which config reloads and parent-session writes must not do. Every other
	 * setting applies through handle listeners owned by the session and InteractiveMode.
	 */
	handleSettingChange(id: string, value: unknown): void {
		if (id !== cfgDefaultThinkingLevel.id || typeof value !== "string") return;
		const level = parseConfiguredThinkingLevel(value);
		if (level === undefined || level === this.ctx.session.configuredThinkingLevel()) return;
		this.ctx.session.setThinkingLevel(level);
	}

	/**
	 * A focused agent gets its own session picker unless an explicit outer role scope was requested.
	 */
	showModelSelector(options?: { temporaryOnly?: boolean; sessionOnly?: boolean; scope?: SettingsScope }): void {
		if (
			(this.ctx.focusedAgentId && options?.scope !== "project" && options?.scope !== "global") ||
			(options?.temporaryOnly && cfgSessionModelPicker.get(this.ctx.settings) === "small")
		) {
			this.#showModelPicker();
			return;
		}
		this.#showModelHub({
			sessionOnly: options?.sessionOnly || options?.temporaryOnly,
			scope: options?.scope,
		});
	}

	/**
	 * Session-only model switch (`/switch <selector>`) for the viewed session:
	 * applies the resolved model without persisting it. Compacts first when the
	 * transcript exceeds the target's context window, mirroring an over-context
	 * pick in the alt+p picker. Failures surface as status errors.
	 */
	async switchSessionModel(model: Model, thinkingLevel?: ConfiguredThinkingLevel): Promise<void> {
		const contextTokens = this.ctx.viewSession.getContextUsage()?.tokens ?? 0;
		const contextWindow = model.contextWindow ?? 0;
		const overContext = contextWindow > 0 && contextTokens > contextWindow;
		try {
			await this.#applySessionModel(model, `${model.provider}/${model.id}`, thinkingLevel, overContext);
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * Apply a session-only model to the viewed session: update agent state but
	 * never persist to settings. `compactFirst` runs compaction with the current
	 * model before switching (the target cannot fit the transcript); the switch
	 * runs in the before-flush hook so any prompt queued during compaction
	 * executes on the target model, and the idempotent post-return call covers
	 * the early "nothing to compact" return that skips the hook. A cancelled or
	 * failed compaction keeps the current model. A focused subagent switches
	 * directly: `/compact` drives the main session, and the agent's own context
	 * maintenance recovers an oversized transcript on its next turn.
	 */
	async #applySessionModel(
		model: Model,
		selector: string,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		compactFirst: boolean,
	): Promise<void> {
		const target = this.ctx.viewSession;
		const focusedAgentId = this.ctx.focusedAgentId;
		const apply = async () => {
			// The viewed session owns effort carry-over and target validation.
			await target.setModelTemporary(model, thinkingLevel);
			this.ctx.statusLine.refresh();
			this.ctx.updateEditorBorderColor();
			if (focusedAgentId) {
				this.ctx.showStatus(`Agent ${focusedAgentId} model: ${selector}`);
				return;
			}
			const roleSelectorHint = actionKey("app.model.select", this.ctx.keybindings) || formatKeyHint("alt+m");
			this.ctx.showStatus(`Session-only model: ${selector}. Use ${roleSelectorHint} or /model for roles.`);
		};
		if (!compactFirst || focusedAgentId) {
			await apply();
			return;
		}
		let switched = false;
		const switchAfterCompaction = async (outcome: CompactionOutcome) => {
			if (switched || outcome !== "ok") return;
			switched = true;
			await apply();
		};
		// The target reads what this pass writes: no provider-native method it cannot replay.
		const outcome = await this.ctx.handleCompactCommand(undefined, undefined, switchAfterCompaction, {
			readerModel: model,
		});
		await switchAfterCompaction(outcome);
	}

	/**
	 * Compact session-only model picker (alt+p / `/switch`): a floating
	 * bottom-anchored overlay over the transcript. The current model is
	 * highlighted and preselected; a leading `@` searches ctrl+p quick roles.
	 */
	#showModelPicker(): void {
		const menuKind = "model-picker";
		if (this.#focusOpenMenu(menuKind)) return;
		const viewed = this.ctx.viewSession;
		const currentContextTokens = viewed.getContextUsage()?.tokens ?? 0;
		const current = viewed.model;
		const quickRoleOrder = cfgCycleOrder.get(this.ctx.settings);
		const quickRoleCycle = viewed.getRoleModelCycle(quickRoleOrder);
		const currentSelector = current ? `${current.provider}/${current.id}` : undefined;
		// Preselect the effective Task model in task mode: the configured override,
		// else the session model (the bundled task agent inherits it by default).
		const taskOverride = cfgTaskAgentModelOverrides.get(this.ctx.settings).task;
		const taskSelector = (Array.isArray(taskOverride) ? taskOverride[0] : taskOverride) ?? currentSelector;
		const menu = this.#claimMenu(menuKind, () => this.#showModelPicker());
		const done = () => {
			if (this.#openMenus.get(menuKind) !== menu) return;
			this.#closeMenu(menu);
		};
		const isCurrent = () => this.#openMenus.get(menuKind) === menu;
		// One pick per target: an Enter repeated while that pick applies is dropped, but a
		// pick of a different model or role made meanwhile queues behind it, so a slower
		// earlier apply can never resolve after and overwrite a newer pick; a queued pick
		// that a newer one supersedes is dropped before it applies.
		let pickInFlightKey: string | null = null;
		let latestPickId = 0;
		let pickQueue: Promise<void> = Promise.resolve();
		const source = createModelBrowserSource(
			this.ctx.settings, model => viewed.effectiveServiceTier(model), undefined, undefined, sessionModelAvailability(viewed),
		);
		const size = this.ctx.shell.size;
		const callbacks: ModelPickerProps["callbacks"] = {
			onPick: async (model, selector, { overContext, thinkingLevel }) => {
				const key = `model:${selector}:${thinkingLevel ?? ""}`;
				if (!isCurrent() || pickInFlightKey === key) return;
				pickInFlightKey = key;
				const pickId = ++latestPickId;
				const prev = pickQueue;
				let release!: () => void;
				pickQueue = new Promise<void>(resolve => {
					release = resolve;
				});
				try {
					await prev;
					// A closed picker never applies, and a newer pick supersedes this one.
					if (!isCurrent() || pickId !== latestPickId) return;
					// Over-context pick: close the picker first so the compaction
					// loader is visible.
					if (overContext) done();
					await this.#applySessionModel(model, selector, thinkingLevel, overContext);
					if (!overContext && pickId === latestPickId) done();
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					if (pickId === latestPickId) pickInFlightKey = null;
					release();
				}
			},
			onPickRole: async entry => {
				const key = `role:${entry.role}`;
				if (!isCurrent() || pickInFlightKey === key) return;
				pickInFlightKey = key;
				const pickId = ++latestPickId;
				const prev = pickQueue;
				let release!: () => void;
				pickQueue = new Promise<void>(resolve => {
					release = resolve;
				});
				try {
					await prev;
					if (!isCurrent() || pickId !== latestPickId) return;
					await this.ctx.viewSession.applyRoleModel(entry);
					this.ctx.statusLine.refresh();
					this.ctx.updateEditorBorderColor();
					this.ctx.showModelCycleTrack(
						quickRoleOrder.map(role => ({ label: role })),
						quickRoleOrder.indexOf(entry.role),
					);
					if (pickId === latestPickId) done();
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					if (pickId === latestPickId) pickInFlightKey = null;
					release();
				}
			},
			onPickTask: (_model, selector) => {
				if (!isCurrent()) return;
				this.#applyTaskModel(selector);
				done();
			},
			onKeepThinking: level => {
				if (!isCurrent() || level === viewed.configuredThinkingLevel()) return;
				viewed.setThinkingLevel(level);
				this.ctx.statusLine.refresh();
				this.ctx.updateEditorBorderColor();
			},
			onCatalogRefreshed: async () => {
				await this.ctx.session.refreshScopedModels();
				return this.ctx.session.scopedModels;
			},
			onCancel: done,
		};
		const options: ModelPickerProps["options"] = {
			currentContextTokens,
			currentSelector,
			taskModeKeys: this.ctx.keybindings.keysFor("app.model.selectTemporary"),
			taskSelector,
			quickRoles: quickRoleCycle?.models,
			quickRoleOrder,
			currentQuickRole: quickRoleCycle?.models[quickRoleCycle.currentIndex]?.role,
			// The level the session runs at, auto's resolved effort once a turn settles it (as the
			// status line shows); an untouched slider still carries the selection, auto included.
			thinkingLevelFor: () => viewed.autoResolvedThinkingLevel() ?? viewed.configuredThinkingLevel(),
		};
		menu.handle = this.ctx.shell.overlays.show(
			() => {
				const picker = ModelPicker({
					source,
					registry: this.ctx.session.modelRegistry,
					scopedModels: this.ctx.session.scopedModels,
					callbacks,
					options,
					terminalRows: () => size().rows,
				});
				// Tern's picker is the sheet: its composer anchor is measured from the layer.
				// Only the terminal renderer needs a bottom overlay to place the rows.
				return this.ctx.shell.native() ? picker : bottomSheetView(menuKind, picker);
			},
			{
				focus: root => {
					menu.focus = firstOfKind(root, "picker");
					return menu.focus;
				},
				onClose: () => this.#releaseMenu(menuKind, menu),
			},
		);
	}

	/** Both picker sizes apply the same runtime-only Task override. */
	#applyTaskModel(selector: string): void {
		cfgTaskAgentModelOverrides.override(this.ctx.settings, {
			...cfgTaskAgentModelOverrides.get(this.ctx.settings),
			task: selector,
		});
		this.ctx.showStatus(t("overlaysModel.controller.model.task_session_only", { selector }));
	}

	/**
	 * Fullscreen model hub on the alternate screen (the /settings idiom): the
	 * overlay enables mouse tracking for its lifetime and the transcript stays
	 * untouched underneath. `initialProviderId` preselects a provider's sidebar
	 * entry — used when reopening the hub after a /login round-trip.
	 */
	#showModelHub(hubOptions: { initialProviderId?: string; sessionOnly?: boolean; scope?: SettingsScope }): void {
		const menuKind = hubOptions.sessionOnly ? "session-model-hub" : "model-hub";
		if (this.#focusOpenMenu(menuKind)) return;
		const menu = this.#claimMenu(menuKind, () => this.#showModelHub(hubOptions));
		let closed = false;
		const done = () => {
			// Re-entrant guard: cancel paths (Esc, login forward) may race;
			// the overlay must close exactly once.
			if (closed) return;
			closed = true;
			this.#closeMenu(menu);
		};
		let hub: ModelHubState | undefined;
		menu.blocksHistory = () => hub?.blocksMenuHistory ?? false;
		const initialScope = hubOptions.scope ?? cfgModelsDefaultScope.get(this.ctx.settings);
		const source = createModelBrowserSource(
			this.ctx.settings,
			model => this.ctx.session.effectiveServiceTier(model),
			hubOptions.sessionOnly ? undefined : initialScope,
			hubOptions.sessionOnly ? undefined : this.ctx.session.modelRegistry,
			sessionModelAvailability(this.ctx.session),
		);
		const callbacks: ModelHubProps["callbacks"] = {
			onPick: async (model, selector) => {
				const tokens = this.ctx.session.getContextUsage()?.tokens ?? 0;
				const contextWindow = model.contextWindow ?? 0;
				const overContext = contextWindow > 0 && tokens > contextWindow;
				try {
					if (overContext) done();
					await this.#applySessionModel(model, selector, undefined, overContext);
					if (!overContext) done();
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},
			onPickTask: hubOptions.sessionOnly
				? (_model, selector) => {
						if (closed) return;
						this.#applyTaskModel(selector);
						done();
					}
				: undefined,
			onAssign: async (
				model,
				role,
				thinkingLevel,
				selector,
				scope: ModelRoleSelectionScope | undefined,
				selection,
			) => {
				const targetScope = scope ?? source.editingScope ?? initialScope;
				const releaseDefaultMutation = role === "default" ? await this.#acquireDefaultRoleMutation() : undefined;
				const selectorValue = selector ?? `${model.provider}/${model.id}`;
				try {
					if (role === "default") {
						// `auto` on the default role configures the active session. Other roles
						// persist an explicit `:auto` suffix and must not mutate the current model.
						const isAuto = thinkingLevel === AUTO_THINKING;
						const concreteThinking = isAuto || thinkingLevel === undefined ? undefined : thinkingLevel;
						const shadowed = this.ctx.settings.getModelRoleScopeDetails("default", targetScope).shadowed;
						const savedValue = formatModelSelectorValue(selectorValue, concreteThinking);
						this.ctx.settings.validateRoleModelAndEffort("default", savedValue, selection, targetScope);
						if (shadowed) {
							this.ctx.settings.setRoleModelAndEffort("default", savedValue, selection, targetScope);
						} else {
							const { switched } = await this.ctx.session.setModel(model, role, {
								selector,
								thinkingLevel: isAuto ? ThinkingLevel.Inherit : concreteThinking,
								persist: false,
								effortSelection: selection,
							});
							if (!switched) return false;
							this.ctx.settings.setRoleModelAndEffort("default", savedValue, selection, targetScope);
							if (!selection) {
								if (isAuto) this.ctx.session.setThinkingLevel(AUTO_THINKING, true);
								else if (concreteThinking && concreteThinking !== ThinkingLevel.Inherit) {
									this.ctx.session.setThinkingLevel(concreteThinking);
								}
							}
							this.ctx.statusLine.refresh();
							this.ctx.updateEditorBorderColor();
						}
						this.ctx.showStatus(
							t("overlaysModel.controller.model.default_scope", {
								scope: selectorScopeLabel(targetScope),
								model: selector ?? model.id,
							}),
						);
					} else {
						// Other roles (smol, slow, custom): update settings, not the current model.
						const modelRoleValue = formatModelSelectorValue(selectorValue, thinkingLevel);
						this.ctx.settings.setRoleModelAndEffort(role, modelRoleValue, selection, targetScope);
						const roleInfo = getRoleInfo(role, settings);
						this.ctx.showStatus(
							t("overlaysModel.controller.model.role_scope", {
								scope: selectorScopeLabel(targetScope),
								role: roleInfo?.tag ?? roleInfo?.name ?? role,
								model: selector ?? model.id,
							}),
						);
					}
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				} finally {
					releaseDefaultMutation?.();
					hub?.refreshAfterExternalMutation();
				}
			},
			onEffortRulesChange: rules => {
				try {
					cfgEffortRules.set(this.ctx.settings, rules);
					this.ctx.showStatus(t("overlaysModel.controller.model.effort_rules", { count: rules.length }));
					hub?.refreshAfterExternalMutation();
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},
			onContextRulesChange: rules => {
				try {
					cfgContextRules.set(
						this.ctx.settings,
						rules.map(rule => ({
							selector: rule.selector,
							limit: typeof rule.limit === "number" ? rule.limit : parseCompactionPointInput(rule.limit)!,
						})),
					);
					this.ctx.showStatus(t("overlaysModel.controller.model.context_rules", { count: rules.length }));
					hub?.refreshAfterExternalMutation();
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},
			onUnassign: async (role, scope?: ModelRoleSelectionScope) => {
				const targetScope = scope ?? source.editingScope ?? initialScope;
				const releaseDefaultMutation = role === "default" ? await this.#acquireDefaultRoleMutation() : undefined;
				try {
					const previousEffectiveRoleValue =
						role === "default" ? this.ctx.settings.getModelRole("default") : undefined;
					this.ctx.settings.setRoleModelAndEffort(role, undefined, undefined, targetScope);
					const roleInfo = getRoleInfo(role, settings);
					this.ctx.showStatus(
						t("overlaysModel.controller.model.role_cleared", {
							scope: selectorScopeLabel(targetScope),
							role: roleInfo?.tag ?? roleInfo?.name ?? role,
						}),
					);
					// Resolve the layer exposed by clearing the selected scope. Switch
					// the live default only when its effective persisted selection
					// changes or differs from an earlier session-only pick; never
					// write the fallback back into another scope. Overlay and runtime
					// provenance remain authoritative and session-neutral.
					if (role === "default") {
						const fallbackRoleValue = this.ctx.settings.getModelRole("default");
						const fallbackProvenance = this.ctx.settings.getModelRoleProvenance("default");
						const exposesPersistedFallback =
							fallbackProvenance === "session" ||
							fallbackProvenance === "project" ||
							fallbackProvenance === "global";
						if (fallbackRoleValue && exposesPersistedFallback) {
							const session = this.ctx.session;
							const resolved = resolveModelRoleValue(fallbackRoleValue, roleModelCandidates(session), {
								settings: this.ctx.settings,
							});
							const liveDiffers = !routedModelsAreEqual(session.model, resolved.model);
							if (resolved.model && (fallbackRoleValue !== previousEffectiveRoleValue || liveDiffers)) {
								const fallbackModel = resolved.model;
								const isAuto = resolved.thinkingLevel === AUTO_THINKING;
								let concreteThinking = concreteThinkingLevel(resolved.thinkingLevel);
								let isAutoFromDefault = false;
								if (!resolved.explicitThinkingLevel && !concreteThinking) {
									const defaultLevel = parseConfiguredThinkingLevel(
										cfgDefaultThinkingLevel.get(this.ctx.settings),
									);
									if (defaultLevel === AUTO_THINKING) {
										isAutoFromDefault = true;
									} else if (defaultLevel) {
										concreteThinking = defaultLevel;
									}
								}
								const effectiveIsAuto = isAuto || isAutoFromDefault;
								const { switched } = await this.ctx.session.setModel(fallbackModel, "default", {
									persist: false,
									thinkingLevel: effectiveIsAuto
										? ThinkingLevel.Inherit
										: (concreteThinking ?? ThinkingLevel.Inherit),
								});
								if (!switched) return;
								if (effectiveIsAuto) {
									this.ctx.session.setThinkingLevel(AUTO_THINKING, true);
								} else if (concreteThinking && concreteThinking !== ThinkingLevel.Inherit) {
									this.ctx.session.setThinkingLevel(concreteThinking);
								}
								this.ctx.statusLine.refresh();
								this.ctx.updateEditorBorderColor();
								this.ctx.showStatus(
									t("overlaysModel.controller.model.default", {
										provider: fallbackModel.provider,
										model: fallbackModel.id,
									}),
								);
							}
						}
					}
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					releaseDefaultMutation?.();
					hub?.refreshAfterExternalMutation();
				}
			},
			onFallbackChainChange: (role, chain, effort, copiedSelections) => {
				try {
					const selections = { ...this.ctx.settings.getGlobalFallbackEffortSelections(role) };
					for (const selector of Object.keys(selections))
						if (!chain.includes(selector)) delete selections[selector];
					if (effort) selections[effort.selector] = effort.selection;
					if (copiedSelections) {
						for (const [selector, selection] of Object.entries(copiedSelections)) {
							if (chain.includes(selector) && !(selector in selections)) selections[selector] = selection;
						}
					}
					this.ctx.settings.setFallbackChainAndEfforts(role, chain, selections);
					const roleInfo = getRoleInfo(role, settings);
					this.ctx.showStatus(
						chain.length > 0
							? t("overlaysModel.controller.model.fallbacks", {
									role: roleInfo?.tag ?? roleInfo?.name ?? role,
									chain: chain.join(" → "),
								})
							: t("overlaysModel.controller.model.fallbacks_cleared", {
									role: roleInfo?.tag ?? roleInfo?.name ?? role,
								}),
					);
					hub?.refreshAfterExternalMutation();
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},
			onFallbackChainKeyChange: (previousKey, key) => {
				try {
					const chain = cfgRetryFallbackChains.get(this.ctx.settings)[previousKey];
					if (!chain) return false;
					this.ctx.settings.setFallbackChainAndEfforts(
						key,
						chain,
						this.ctx.settings.getGlobalFallbackEffortSelections(previousKey) ?? {},
						previousKey,
					);
					hub?.refreshAfterExternalMutation();
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},
			onRoleTokenBudgetChange: (role, value) => {
				try {
					const editingScope = source.editingScope ?? initialScope;
					if (value !== undefined) cfgCompactionThresholdTokens.assertRoleWritable(value);
					const entries = (this.ctx.settings.readScopeValue(cfgRoleSettings, editingScope) ??
						{}) as RoleSettings;
					this.ctx.settings.writeScopeValue(
						cfgRoleSettings,
						{
							...entries,
							[role]: { ...entries[role], [cfgCompactionThresholdTokens.id]: value ?? null },
						},
						editingScope,
					);
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},
			onRoleDescriptionChange: (role, description) => {
				try {
					setRoleDescription(role, description, this.ctx.settings);
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				}
			},

			onOpenConfigFile: hubOptions.sessionOnly ? undefined : async (section, scope) => {
				if (closed || scope === "session") return;
				const env = this.ctx.session.environment.snapshot();
				const command = getEditorCommand(env);
				if (!command) throw new Error("Set VISUAL or EDITOR to open this file.");
				await this.ctx.settings.flush();
				const file = await resolveConfigViewFile({ kind: "models", section, scope }, {
					settings: this.ctx.settings, models: this.ctx.session.modelRegistry,
				});
				if (!file || closed) return;
				await fs.promises.mkdir(path.dirname(file), { recursive: true });
				if (closed) return;
				const code = await this.ctx.suspend(() => openEditorOnPath(command, file, env));
				if (closed) return;
				await this.ctx.settings.reloadFromDisk();
				await this.ctx.session.modelRegistry.refresh("offline");
				if (code !== 0) this.ctx.showWarning(t("overlaysModel.controller.settings.editor_exit", { code }));
			},
			onEditFacts: hubOptions.sessionOnly ? undefined : (provider, model) => {
				if (closed) return;
				done();
				this.#showModelFacts(provider, model?.id, source.editingScope ?? initialScope);
			},
			onDefineMixture: hubOptions.sessionOnly ? undefined : name => {
				done();
				this.ctx.showMixtureConfigure(name);
			},
			onLoginRequest: providerId => {
				done();
				void this.#loginThenReopenModelHub(providerId, { ...hubOptions, scope: source.editingScope ?? initialScope });
			},
			onCatalogRefreshed: async () => {
				await this.ctx.session.refreshScopedModels();
				return this.ctx.session.scopedModels;
			},
			onCycleOrderChange: order => {
				try {
					cfgCycleOrder.set(this.ctx.settings, order);
					this.ctx.showStatus(
						order.length > 0 ? `Quick-switch cycle: ${order.join(" → ")}` : "Quick-switch cycle cleared",
					);
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
			},
			onCompactionPointChange: (model, input, confirmed) => {
				try {
					const update = setModelCompactionPoint(this.ctx.settings, model, input, {
						tiers: this.ctx.session.modelRegistry.contextWindowTiers(model),
						confirmed,
					});
					if (update.kind === "confirm") return update;
					const { described, summary } = update;
					this.ctx.showStatus(
						`Compaction limit for ${model.provider}/${model.id}: ${described}${summary ? ` · ${summary}` : ""}`,
					);
					this.ctx.statusLine.refresh();
					// The entry can move the model between window tiers; the open hub's
					// rows are a pre-rebuild snapshot until the catalog rebuild settles.
					// The settings listener's own reapply coalesces onto this one.
					void this.ctx.session.modelRegistry
						.reapplyModelPolicies()
						.then(() => {
							if (!closed) hub?.refreshAfterExternalMutation();
						})
						.catch(error =>
							logger.warn("model hub refresh after compaction point failed", { error: String(error) }),
						);
					return undefined;
				} catch (error) {
					return { kind: "error", message: error instanceof Error ? error.message : String(error) };
				}
			},
			previewCompactionPoint: (model, input) =>
				previewModelCompactionPoint(
					this.ctx.settings,
					model,
					input,
					this.ctx.session.modelRegistry.contextWindowTiers(model),
				),
			onSavePreset: name => {
				try {
					saveModelPreset(this.ctx.settings, name);
					this.ctx.showStatus(modelPresetSavedMessage(this.ctx.settings, name));
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
			},
			onSwitchPreset: async name => {
				try {
					const result = await applyModelPreset(this.ctx.settings, this.ctx.session, name);
					const message = formatModelPresetSwitch(name, result);
					if (result.kind === "switched") {
						this.ctx.statusLine.refresh();
						this.ctx.updateEditorBorderColor();
					}
					if (isCleanModelPresetSwitch(result)) this.ctx.showStatus(message);
					else this.ctx.showWarning(message);
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					hub?.refreshAfterExternalMutation();
				}
			},
			onCancel: () => done(),
		};
		const size = this.ctx.shell.size;
		this.#showFullscreenMenu(
			menuKind,
			menu,
			() =>
				ModelHub({
					source,
					registry: this.ctx.session.modelRegistry,
					scopedModels: this.ctx.session.scopedModels,
					callbacks,
					options: {
						sessionOnly: hubOptions.sessionOnly,
						pinnedProviders: hubOptions.sessionOnly ? [] : [{
							id: "mixture",
							get label() { return t("overlaysModel.controller.mixture.title"); },
							action: {
								get label() { return t("overlaysModel.controller.mixture.define"); },
								onSelect: () => { done(); this.ctx.showMixtureConfigure(); },
							},
						}],
						vim: cfgTuiVimMode.get(this.ctx.settings),
						taskModeKeys: this.ctx.keybindings.keysFor("app.model.selectTemporary"),
						taskSelector: (() => {
							const override = cfgTaskAgentModelOverrides.get(this.ctx.settings).task;
							return (
								(Array.isArray(override) ? override[0] : override) ??
								(this.ctx.session.model
									? `${this.ctx.session.model.provider}/${this.ctx.session.model.id}`
									: undefined)
							);
						})(),
						initialProviderId: hubOptions.initialProviderId,
						currentSelector: this.ctx.session.model
							? `${this.ctx.session.model.provider}/${this.ctx.session.model.id}`
							: undefined,
					},
					terminalRows: () => size().rows,
					terminalColumns: () => size().columns,
					onState: state => {
						hub = state;
					},
				}),
			{ onClose: () => (closed = true) },
		);
	}

	#showModelFacts(provider?: string, modelId?: string, scope?: SettingsScope): void {
		if (this.#focusOpenMenu("model-facts")) return;
		const registry = this.ctx.session.modelRegistry;
		const providers = new Map<string, Model[]>();
		for (const id of registry.getDiscoverableProviders()) providers.set(id, []);
		for (const model of registry.getAll()) {
			const models = providers.get(model.provider) ?? [];
			models.push(model);
			providers.set(model.provider, models);
		}
		const menu = this.#claimMenu("model-facts", () => this.#showModelFacts(provider, modelId, scope));
		const done = () => {
			if (this.#openMenus.get("model-facts") !== menu) return;
			this.#closeMenu(menu);
			this.#showModelHub({ initialProviderId: provider, scope });
		};
		const editor = new ModelFactEditorComponent({
			providers: [...providers].map(([id, models]) => ({ id, models })),
			config: registry.getModelFactConfig(),
			provider,
			modelId,
			rows: this.ctx.shell.size().rows,
			preview: async (draft, targetProvider, targetId) => {
				const preview = await registry.previewModelFacts(targetProvider, targetId, {
					...draft,
					overrides: {
						...draft.overrides,
						[`${targetProvider}/${targetId}`]: draft.overrides[`${targetProvider}/${targetId}`] ?? {},
					},
				});
				if (!preview) throw new Error(t("overlaysModel.controller.model.preview_unlisted_provider"));
				return preview;
			},
			onSave: async config => {
				cfgModelFactsSources.set(this.ctx.settings, [...config.sources]);
				cfgModelFactsOverrides.set(this.ctx.settings, config.overrides);
				cfgModelFactsEnabled.set(this.ctx.settings, config.enabled);
				await this.ctx.settings.flush();
				await this.ctx.session.refreshModelFacts();
				this.ctx.showStatus(t("overlaysModel.controller.model.facts_saved"));
			},
			onClose: done,
		});
		menu.blocksHistory = () => editor.blocksMenuHistory;
		this.#showFullscreenMenu("model-facts", menu, () => ModelFactEditor({ model: editor }), {
			onClose: () => editor.dispose(),
		});
	}

	/** /login round-trip for a locked provider; reopen the hub on that provider only after a successful login. */
	async #loginThenReopenModelHub(providerId: string, options: { sessionOnly?: boolean; scope?: SettingsScope }): Promise<void> {
		const succeeded = await this.#handleOAuthLogin(providerId);
		if (succeeded) {
			this.#showModelHub({ ...options, initialProviderId: providerId });
		}
	}

	async showPluginSelector(mode: "install" | "uninstall" = "install"): Promise<void> {
		await this.#openPluginSelector(mode);
	}

	async #openPluginSelector(mode: "install" | "uninstall", initial?: PluginNavigation): Promise<void> {
		const kind = mode === "install" ? "plugin-selector" : "plugin-uninstall-selector";
		if (this.#focusOpenMenu(kind)) return;
		const session = this.ctx.session;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => {
			if (this.ctx.session === session) void this.#openPluginSelector(mode, saved);
		});
		const current = () => this.#openMenus.get(kind) === menu && this.ctx.session === session;
		const catalogue = signal<PluginCatalogue | Error | undefined>(undefined);
		let manager: MarketplaceManager | undefined;
		let installedIds = new Set<string>();
		const handle = this.ctx.showEditorAreaDialog(() => PluginSelector({
			mode, catalogue, initial,
			onLeave: state => { saved = state; },
			callbacks: {
				onSelect: async (name, marketplace, scope) => {
					if (!manager || !current()) return;
					handle.close();
					const pluginId = `${name}@${marketplace}`;
					this.ctx.showStatus(
						mode === "uninstall"
							? t("overlaysModel.controller.plugin.uninstalling", { plugin: pluginId })
							: t("overlaysModel.controller.plugin.installing", { name, marketplace }),
					);
					try {
						if (mode === "uninstall") {
							await manager.uninstallPlugin(pluginId, scope);
							this.ctx.showStatus(t("overlaysModel.controller.plugin.uninstalled", { plugin: pluginId }));
						} else {
							await manager.installPlugin(name, marketplace, { force: installedIds.has(pluginId) });
							this.ctx.showStatus(t("overlaysModel.controller.plugin.installed", { name, marketplace }));
						}
					} catch (err) {
						this.ctx.showStatus(
							t(
								mode === "uninstall"
									? "overlaysModel.controller.plugin.uninstall_failed"
									: "overlaysModel.controller.plugin.install_failed",
								{ error: String(err) },
							),
						);
					}
				},
				onCancel: () => handle.close(),
			},
		}), { focus: root => (menu.focus = pickerFocus(root)), onClose: () => this.#releaseMenu(kind, menu) });
		menu.handle = handle;
		try {
			const projectRegistryPath = (await resolveActiveProjectRegistryPath(getProjectDir())) ?? undefined;
			const installedRegistryPath = getInstalledPluginsRegistryPath();
			const readOptions = { strict: true };
			manager = new MarketplaceManager({
				marketplacesRegistryPath: getMarketplacesRegistryPath(),
				installedRegistryPath,
				projectInstalledRegistryPath: projectRegistryPath,
				marketplacesCacheDir: getMarketplacesCacheDir(),
				pluginsCacheDir: getPluginsCacheDir(),
				clearPluginRootsCache: clearPluginRootsAndCaches,
			});
			const installed = await manager.listInstalledPlugins(readOptions);
			if (!current()) return;
			if (mode === "uninstall") {
				const items: PluginItem[] = installed.map(plugin => {
					const identity = parsePluginId(plugin.id);
					if (!identity) {
						const path =
							plugin.scope === "project"
								? (projectRegistryPath ?? installedRegistryPath)
								: installedRegistryPath;
						throw new Error(t("overlaysModel.controller.plugin.invalid_installed_registry", { path }));
					}
					return {
						plugin: {
							name: identity.name,
							version: plugin.entries[0]?.version,
						},
						marketplace: identity.marketplace,
						scope: plugin.scope,
					};
				});
				catalogue.set({ marketplaceCount: 0, plugins: items, installedIds, projectRegistryPath });
			} else {
				installedIds = new Set(installed.map(plugin => plugin.id));
				const marketplaces = await manager.listMarketplaces(readOptions);
				const items: PluginItem[] = [];
				for (const marketplace of marketplaces) {
					if (!current()) return;
					const plugins = await manager.listAvailablePlugins(marketplace.name, readOptions);
					for (const plugin of plugins) items.push({ plugin, marketplace: marketplace.name });
				}
				if (!current()) return;
				catalogue.set({ marketplaceCount: marketplaces.length, plugins: items, installedIds });
			}
		} catch (err) {
			if (!current()) return;
			catalogue.set(err instanceof Error ? err : new Error(String(err)));
		}
	}

	/** The rewind selector (Esc Esc), its outline on the latest turn, or on entry `startAt` (a turn's Rewind to here…). */
	showUserMessageSelector(startAt?: string, target?: AgentViewSession): void {
		this.#openRewind(startAt, target);
	}

	#openRewind(startAt?: string, target?: AgentViewSession, initial?: Parameters<typeof RewindSelector>[0]["navigation"]): void {
		const session = target ?? this.ctx.session;
		if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
		const manager = target?.sessionManager ?? this.ctx.sessionManager;
		const expected = target && this.#treeExpected(target);
		const kind = "rewind-selector";
		if (this.#focusOpenMenu(kind)) return;
		const entries = manager.getBranch().filter(isTranscriptEntry);
		if (!rewindTargets(entries).length) {
			this.ctx.showStatus(t("overlaysModel.controller.session.no_branch_messages"));
			return;
		}
		const sessionId = manager.getSessionId();
		const current = () => (this.ctx.viewSession ?? this.ctx.session) === session &&
			(target?.sessionManager ?? this.ctx.sessionManager) === manager && manager.getSessionId() === sessionId;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => {
			if (current()) this.#openRewind(startAt, target, saved);
		});
		let navigating = false;
		const done = () => {
			if (this.#openMenus.get(kind) !== menu) return;
			overlay?.close();
			this.focusActiveEditorArea();
		};
		// Fullscreen alternate-screen overlay: the replica draws over the live
		// transcript, and the normal screen stays untouched until the rewind
		// itself rewrites it.
		const native = this.ctx.shell.native();
		const overlay = this.ctx.shell.overlays.show(
			() =>
				fullscreenMenuView(
					"rewind",
					RewindSelector({
						entries,
						navigation: initial,
						onLeave: state => { saved = state; },
						siblingPaths: entryId => this.#siblingBranchPaths(entryId, manager),
						startAt,
						terminalRows: () => this.ctx.shell.size().rows,
						...(native ? { replica: turns => this.ctx.createTranscriptReplica(turns) } : {}),
						onSelect: entryId => {
							if (navigating || this.#openMenus.get(kind) !== menu) return;
							if (!current() || !manager.getEntry(entryId)) {
								done();
								this.ctx.showStatus(t("overlaysModel.controller.session.navigation_cancelled"));
								return;
							}
							navigating = true;
							void this.#rewindFromTranscript(entryId, done, false, target, expected);
						},
						onCancel: done,
					}),
					undefined,
					REWIND_PAGE,
				),
			{ focus: root => (menu.focus = layerDock(root)), onClose: () => this.#releaseMenu(kind, menu) },
		);
		menu.handle = overlay;
	}

	/**
	 * Alternate branches of `entryId`'s turn for the rewind selector's strip:
	 * every other child of its parent, each unrolled along its most-recent
	 * descendants (children are timestamp-ordered, so the last child chain is
	 * the branch's latest continuation) and filtered to message entries.
	 */
	#siblingBranchPaths(entryId: string, manager: AgentViewSession["sessionManager"]): BranchVariantPath[] {
		const entry = manager.getEntry(entryId);
		if (!entry) return [];
		const forest = manager.getTree();
		const byId = new Map<string, SessionTreeNode>();
		const stack = [...forest];
		while (stack.length > 0) {
			const node = stack.pop()!;
			byId.set(node.entry.id, node);
			stack.push(...node.children);
		}
		const siblings =
			entry.parentId === null
				? forest.filter(node => node.entry.id !== entryId)
				: (byId.get(entry.parentId)?.children ?? []).filter(node => node.entry.id !== entryId);
		const paths: BranchVariantPath[] = [];
		for (const sibling of siblings) {
			const entries: TranscriptEntry[] = [];
			let node: SessionTreeNode | undefined = sibling;
			while (node) {
				if (isTranscriptEntry(node.entry)) entries.push(node.entry);
				node = node.children.at(-1);
			}
			if (entries.length > 0) paths.push({ rootId: sibling.entry.id, entries });
		}
		return paths;
	}

	/**
	 * Complete an esc-esc rewind in place via `navigateTree`: the session tree
	 * keeps the old path as a sibling branch instead of forking a child
	 * session. A user-request target (plain prompt, user-invoked skill/collab
	 * prompt) rewinds PAST itself (leaf moves to its parent) and its draft
	 * replaces the editor text, so it is a real move even when it is the
	 * current leaf; every other target lands the leaf on the entry. `done`
	 * closes the fullscreen selector after the transcript is rebuilt so the
	 * alternate screen never flashes a stale transcript. `resend` sends a user
	 * target's prompt again at once (a turn's Retry) instead of leaving it in
	 * the editor; otherwise the status toast offers Undo ({@link #undoRewind}).
	 */
	async #rewindFromTranscript(
		entryId: string,
		done: () => void,
		resend = false,
		target?: AgentViewSession,
		expected?: TreeNavigationExpected,
	): Promise<void> {
		const session = target ?? this.ctx.session;
		if ((this.ctx.viewSession ?? this.ctx.session) !== session) {
			done();
			return;
		}
		const manager = target?.sessionManager ?? this.ctx.sessionManager;
		const entry = manager.getEntry(entryId);
		if (!entry || !isTranscriptEntry(entry)) {
			done();
			return;
		}

		const isUserTarget = isUserRequestEntry(entry);
		const realLeafId = manager.getLeafId();
		if (entryId === realLeafId && !isUserTarget) {
			done();
			this.ctx.showStatus(t("overlaysModel.controller.session.already_at_point"));
			return;
		}
		const branch = manager.getBranch();
		const at = branch.findIndex(e => e.id === entryId);
		const dropped = at < 0 ? 0 : branch.slice(isUserTarget ? at : at + 1).filter(e => isUserRequestEntry(e)).length;
		const draft = isUserTarget
			? { text: this.ctx.composer.expandedText(), images: [...this.ctx.composer.pendingImages] }
			: undefined;
		try {
			const outcome = await this.rewindToEntry(entryId, { prefillDraft: "auto" }, target, expected);
			done();
			if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
			if (outcome.status !== "rewound") {
				if (outcome.status === "unchanged")
					this.ctx.showStatus(t("overlaysModel.controller.session.already_at_point"));
				else if (outcome.status === "cancelled")
					this.ctx.showStatus(t("overlaysModel.controller.session.navigation_cancelled"));
				return;
			}
			if (resend) {
				if (isUserTarget) this.ctx.composer.submit();
				this.ctx.showStatus(t("overlaysModel.controller.session.retrying_turn"));
				return;
			}
			const undoExpected = target && this.#treeExpected(target);
			this.ctx.showStatus(
				dropped === 1
					? t("overlaysModel.controller.session.rewound_one", { count: dropped })
					: dropped > 0
						? t("overlaysModel.controller.session.rewound_many", { count: dropped })
						: t("overlaysModel.controller.session.rewound_to_point"),
				{
					action: {
						act: "undo",
						label: t("overlaysModel.controller.session.undo"),
						run: () => void this.#undoRewind(realLeafId, draft, target, undoExpected),
					},
				},
			);
		} catch (error) {
			done();
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * Rewind in place to `entryId` and rebuild the transcript. `prefillDraft`
	 * `"auto"` is the keyboard rule (a user target, or an empty editor, takes
	 * the target's text); a boolean is the control socket's explicit choice.
	 */
	async rewindToEntry(
		entryId: string,
		options: { prefillDraft: boolean | "auto" },
		target?: AgentViewSession,
		expected?: TreeNavigationExpected,
	): Promise<{ status: "rewound" | "unchanged" | "cancelled" | "invalid"; error?: string }> {
		if (target && this.ctx.viewSession !== target) return { status: "cancelled" };
		const manager = target?.sessionManager ?? this.ctx.sessionManager;
		const entry = manager.getEntry(entryId);
		if (!entry || !isTranscriptEntry(entry)) return { status: "invalid", error: `no transcript entry ${entryId}` };
		const isUserTarget = isUserRequestEntry(entry);
		const realLeafId = manager.getLeafId();
		if (entryId === realLeafId && !isUserTarget) return { status: "unchanged" };
		const treeRewind = target ? undefined : this.#treeRewindBoundary(entryId, realLeafId);
		const result = await (target ?? this.ctx.session).navigateTree(entryId, {
			summarize: false,
			...(expected ? { expected } : {}),
		});
		if (result.cancelled) return { status: "cancelled" };
		const fastRewind =
			treeRewind !== undefined &&
			this.ctx.sessionManager.getLeafId() === treeRewind.expectedLeafId &&
			this.ctx.truncateTranscriptFromMessage(treeRewind.message);
		if (target) {
			if (!(await this.#replayFocusedNavigation(target))) return { status: "cancelled" };
		} else {
			if (!fastRewind) await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
			await this.ctx.reloadTodos();
		}
		const prefill =
			options.prefillDraft === "auto" ? isUserTarget || !this.ctx.composer.text().trim() : options.prefillDraft;
		if (prefill && (result.editorText !== undefined || result.editorImages?.length)) {
			this.ctx.composer.setDraft(result.editorText ?? "", result.editorImages);
		}
		return { status: "rewound" };
	}

	/**
	 * Undo of a transcript rewind: the leaf goes back to `leafId`, where it was (the rewind kept that path as a
	 * branch), and `draft`, what the editor held before the rewind put a prompt there, comes back.
	 */
	async #undoRewind(
		leafId: string | null,
		draft: { text: string; images: ImageContent[] } | undefined,
		target?: AgentViewSession,
		expected?: TreeNavigationExpected,
	): Promise<void> {
		const session = target ?? this.ctx.session;
		if (!leafId || (this.ctx.viewSession ?? this.ctx.session) !== session) return;
		try {
			const result = await session.navigateTree(leafId, {
				summarize: false,
				...(expected ? { expected } : {}),
			});
			if (result.cancelled) {
				this.ctx.showStatus(t("overlaysModel.controller.session.navigation_cancelled"));
				return;
			}
			if (target) {
				if (!(await this.#replayFocusedNavigation(target))) return;
			} else {
				await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
			}
			if (draft) this.ctx.composer.setDraft(draft.text, draft.images);
			this.ctx.showStatus(t("overlaysModel.controller.session.rewind_undone"));
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * A transcript turn's hold-menu action on `message`, found on the current branch by role and timestamp:
	 * `rewind` opens the rewind selector on it; `edit` rewinds past the turn's prompt and puts it in the editor,
	 * as Esc Esc does; `retry` rewinds past the prompt and sends it again; `fork` moves onto a new session
	 * holding the conversation up to the message, the old one kept on disk.
	 */
	async runTurnAction(turn: TurnAct, message: TurnMessage): Promise<void> {
		const branch = this.ctx.sessionManager.getBranch();
		const index = branch.findLastIndex(
			e => e.type === "message" && e.message.role === message.role && e.message.timestamp === message.at,
		);
		const entry = branch[index];
		if (!entry) {
			this.ctx.showStatus(t("overlaysModel.controller.session.message_not_on_branch"));
			return;
		}
		if (turn === "rewind") {
			this.showUserMessageSelector(entry.id);
			return;
		}
		if (turn === "fork") {
			await this.#forkAt(entry.id);
			return;
		}
		// The turn's prompt: the message itself, or the last one asked before the answer.
		const prompt = message.role === "user" ? entry : branch.slice(0, index).findLast(e => isUserRequestEntry(e));
		if (!prompt) {
			this.ctx.showStatus(t("overlaysModel.controller.session.no_prompt_before_answer"));
			return;
		}
		// Retry sends the prompt through the editor, which holds the user's unsent draft.
		if (turn === "retry" && (this.ctx.composer.text().trim() || this.ctx.composer.pendingImages.length > 0)) {
			this.ctx.showStatus(t("overlaysModel.controller.session.clear_draft_to_retry"));
			return;
		}
		await this.#rewindFromTranscript(prompt.id, () => this.focusActiveEditorArea(), turn === "retry");
	}

	/** Fork from here: the session moves onto a new file holding the conversation up to `entryId`. */
	async #forkAt(entryId: string): Promise<void> {
		// An entry fork requires an idle session; stop the running turn first.
		if (this.ctx.session.isStreaming) await this.ctx.session.abort();
		const previous = this.ctx.sessionManager.isSessionOnDisk() ? this.ctx.sessionManager.getSessionId() : undefined;
		try {
			if (!(await this.ctx.session.fork(entryId))) {
				this.ctx.showError("Fork failed (session not persisted or cancelled)");
				return;
			}
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		this.ctx.statusLine.refresh();
		this.ctx.showStatus(
			previous ? `Forked into a new session · /resume ${previous} returns` : "Forked into a new session",
		);
	}

	showCopySelector(): void {
		this.#openCopySelector();
	}

	#openCopySelector(initial?: CopyPosition): void {
		if (this.#focusOpenMenu("copy-selector")) return;
		// The session on screen: a focused subagent's transcript, else the main one.
		const session = this.ctx.viewSession;
		const entries = session.sessionManager.getBranch().filter(isTranscriptEntry);
		if (entries.length === 0) {
			this.ctx.showStatus("Nothing to copy yet.");
			return;
		}

		const restore = (position?: CopyPosition) => () => {
			this.#openCopySelector(this.ctx.viewSession === session ? position : undefined);
		};
		const menu = this.#claimMenu("copy-selector", restore(initial));
		const done = () => {
			menu.handle?.close();
			this.focusActiveEditorArea();
		};
		this.#showFullscreenMenu("copy-selector", menu, () =>
			CopySelector({
				entries,
				initial,
				onVisit: (previous, current) => {
					this.#menuHistory.current.state = { reopen: restore(previous) };
					this.#menuHistory.visit(current.block === undefined ? "copy-selector" : "copy-blocks", { reopen: restore(current) });
				},
				onPosition: position => {
					if (this.#openMenus.get("copy-selector") === menu) this.#menuHistory.current.state = { reopen: restore(position) };
				},
				onPick: (content, label) => {
					done();
					if (!content.trim()) {
						this.ctx.showStatus("Nothing to copy in that item");
						return;
					}
					void copyToClipboard(content).then(
						() => this.ctx.showStatus(`Copied ${label} to clipboard`),
						error => this.ctx.showError(String(error)),
					);
				},
				onOpen: (href, label) => {
					done();
					openPath(href);
					this.ctx.showStatus(`Opening ${label}: ${href}`);
				},
				onCancel: done,
				terminalRows: () => this.ctx.shell.size().rows,
			}),
		);
	}

	#treeExpected(target: AgentViewSession): TreeNavigationExpected {
		const manager = target.sessionManager;
		return {
			expectedSessionId: manager.getSessionId(),
			expectedSessionFile: manager.getSessionFile() ?? null,
			expectedLeafId: manager.getLeafId(),
		};
	}

	/** Rebuild only the view which made the request, ordered with its streaming events. */
	async #replayFocusedNavigation(target: AgentViewSession): Promise<boolean> {
		if (this.ctx.viewSession !== target) return false;
		await this.ctx.eventController.runSerialized(async () => {
			if (this.ctx.viewSession !== target) return;
			this.ctx.eventController.resetTranscriptAnchors();
			await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
			if (this.ctx.viewSession === target) await this.ctx.reloadTodos(target);
		});
		return this.ctx.viewSession === target;
	}

	showTreeSelector(target?: AgentViewSession): void {
		this.#openTreeSelector(target);
	}

	#openTreeSelector(target?: AgentViewSession, initial?: Parameters<typeof TreeSelector>[0]["navigation"]): void {
		const kind = "tree-selector";
		if (this.#focusOpenMenu(kind)) return;
		const session = target ?? this.ctx.session;
		if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
		const manager = target?.sessionManager ?? this.ctx.sessionManager;
		const tree = manager.getTree();
		const realLeafId = manager.getLeafId();
		const expected = target && this.#treeExpected(target);
		let labeling: Promise<void> | undefined;

		const sessionId = session.sessionId;
		const current = () => (this.ctx.viewSession ?? this.ctx.session) === session && session.sessionId === sessionId;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => { if (current()) this.#openTreeSelector(target, saved); });
		const done = () => menu.handle?.close();
		const owns = () => this.#openMenus.get(kind) === menu && current();
		menu.handle = this.ctx.showEditorAreaDialog(() => TreeSelector({
				navigation: initial,
				onLeave: state => { saved = state; },
				onVisit: (previous, page) => {
					if (!owns()) return;
					this.#menuHistory.current.state = { reopen: () => { if (current()) this.#openTreeSelector(target, previous); } };
					this.#menuHistory.visit(page ? `tree-selector:${page}` : kind, { reopen: menu.reopen });
				},
				vim: cfgTuiVimMode.get(this.ctx.settings),
				roots: tree,
				currentLeafId: realLeafId,
				terminalHeight: untrack(this.ctx.shell.size).rows,
				onToolAction: id => this.ctx.runAppAction(id),
				onSelect: async (entryId, options) => {
						if (!owns() || !manager.getEntry(entryId)) {
							done();
							return;
						}
						// Selecting the current leaf is normally a no-op (already there) —
						// unless it's an `ask` toolResult, in which case the re-answer flow
						// must still be allowed to reopen the picker even though the leaf
						// doesn't move (chatgpt-codex review on #5895).
						if (entryId === realLeafId) {
							const currentEntry = manager.getEntry(entryId);
							const currentIsAskResult =
								currentEntry?.type === "message" &&
								currentEntry.message.role === "toolResult" &&
								currentEntry.message.toolName === "ask";
							if (!currentIsAskResult) {
								done();
								this.ctx.showStatus(t("overlaysModel.controller.session.already_at_point"));
								return;
							}
						}

						// Ask about summarization
						done(); // Close selector first

						// Pure-rewind probe (before navigation mutates the leaf): when the
						// target sits on the current leaf's path and no summary is added,
						// the post-navigation transcript is a strict prefix of the rendered
						// one and the tail can be dropped in place.
						const treeRewind = target ? undefined : this.#treeRewindBoundary(entryId, realLeafId);

						// Loop until user makes a complete choice or cancels to tree.
						// Shift+Enter in the tree selector pre-answers "Summarize" and
						// skips the prompt entirely.
						let wantsSummary = options.summarize;
						let customInstructions: string | undefined;

						const branchSummariesEnabled = cfgBranchSummaryEnabled.get(target?.settings ?? settings);

						while (!wantsSummary && branchSummariesEnabled) {
							const noSummary = t("overlaysModel.controller.session.no_summary");
							const summarize = t("overlaysModel.controller.session.summarize");
							const custom = t("overlaysModel.controller.session.summarize_custom");
							const summaryChoice = await this.ctx.showHookSelector(
								t("overlaysModel.controller.session.confirm_summary"),
								[noSummary, summarize, custom],
							);

							if (summaryChoice === undefined) {
								// User pressed escape - re-show tree selector
								this.showTreeSelector(target);
								return;
							}

							if (summaryChoice === custom) {
								customInstructions = await this.ctx.showHookEditor(
									t("overlaysModel.controller.session.summary_instructions"),
								);
								if (customInstructions === undefined) {
									// User cancelled - loop back to summary selector
									continue;
								}
							}
							wantsSummary = summaryChoice === summarize || summaryChoice === custom;

							// User made a complete choice
							break;
						}
						if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
					// While summarizing, the interrupt key aborts the summary and the status row says so.
					let removeEscape: (() => void) | undefined;
					if (wantsSummary) {
						removeEscape = this.ctx.composer.addKeyHandler(key => {
							if (!this.ctx.keybindings.matches(key, "app.interrupt")) return false;
							session.abortBranchSummary();
							return true;
						});
						this.ctx.showWorking("maintenance", {
							label: "Summarizing branch…",
							startedAt: Date.now(),
							interruptKey: this.ctx.maintenanceInterruptKey(),
						});
					}
						try {
							if (labeling) await labeling;
							if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
							let result = await session.navigateTree(entryId, {
								summarize: wantsSummary,
								customInstructions,
								allowAskReopen: true,
								...(expected ? { expected } : {}),
							});

							// Selecting an `ask` toolResult doesn't land the leaf directly —
							// re-open the picker with the original questions first, then
							// complete the navigation as a new sibling branch (issue #5642).
							if (result.reopenAsk) {
								if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
								const reanswer = await this.#reanswerAsk(result.reopenAsk.questions, target);
								if (!reanswer) {
									this.ctx.showStatus(t("overlaysModel.controller.session.reanswer_cancelled"));
									return;
								}
								if ((this.ctx.viewSession ?? this.ctx.session) !== session) return;
								result = await session.navigateTree(entryId, {
									summarize: wantsSummary,
									customInstructions,
									allowAskReopen: true,
									reanswerAskResult: reanswer,
									...(expected ? { expected } : {}),
								});
							}

							if (result.aborted) {
								// Summarization aborted - re-show tree selector
								this.ctx.showStatus(t("overlaysModel.controller.session.summary_cancelled"));
								this.showTreeSelector(target);
								return;
							}
							if (result.cancelled) {
								this.ctx.showStatus(t("overlaysModel.controller.session.navigation_cancelled"));
								return;
							}

							// Replay only the conversation that initiated this selection.
							let stillViewing = (this.ctx.viewSession ?? this.ctx.session) === session;
							if (stillViewing && target) stillViewing = await this.#replayFocusedNavigation(target);
							else if (stillViewing) {
								const fastRewind =
									treeRewind !== undefined &&
									!wantsSummary &&
									!result.summaryEntry &&
									!result.askReanswerCommitted &&
									manager.getLeafId() === treeRewind.expectedLeafId &&
									this.ctx.truncateTranscriptFromMessage(treeRewind.message);
								if (!fastRewind) await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
								stillViewing = (this.ctx.viewSession ?? this.ctx.session) === session;
								if (stillViewing) await this.ctx.reloadTodos();
							}
							if (stillViewing && (this.ctx.viewSession ?? this.ctx.session) === session) {
								if (result.editorText && !this.ctx.composer.text().trim()) {
									this.ctx.composer.setDraft(result.editorText, result.editorImages);
								}
								this.ctx.showStatus(t("overlaysModel.controller.session.navigated"));
							}

							// Re-answering a past `ask` commits a new sibling answer but,
							// unlike a live `ask`, leaves the agent idle. Resume it now —
							// after the transcript rebuild above — so the model consumes the
							// new answer without the resumed turn rendering against the stale
							// pre-rebuild UI (issue #6483).
							if (result.askReanswerCommitted) {
								const state = result.navigationState;
								await session.resumeAfterAskReanswer(
									expected && state && result.resumeToken
										? {
												expected: {
													expectedSessionId: state.sessionId,
													expectedSessionFile: state.sessionFile ?? null,
													expectedLeafId: state.leafId,
												},
												resumeToken: result.resumeToken,
											}
										: undefined,
								);
							}
						} catch (error) {
							this.ctx.showError(error instanceof Error ? error.message : String(error));
						} finally {
						if (wantsSummary) this.ctx.clearWorking("maintenance");
						removeEscape?.();
					}
				},
				onCancel: done,
					onLabelChange: (entryId, label) => {
						if (!owns() || !manager.getEntry(entryId)) return;
						if (!expected || !target) {
							this.ctx.sessionManager.appendLabelChange(entryId, label);
							return;
						}
						labeling = (labeling ?? Promise.resolve())
							.then(async () => {
								// A label is itself a journal entry. Track the new leaf so a move
								// after our own label does not trip the stale-menu guard.
								if (!current()) return;
								expected.expectedLeafId = await manager.appendLabelChange(entryId, label, expected);
							})
							.catch(error => this.ctx.showError(error instanceof Error ? error.message : String(error)));
					},
				initialFilterMode: cfgTreeFilterMode.get(target?.settings ?? settings),
				sessionName: manager.getSessionName(),
			}), { focus: root => (menu.focus = pickerFocus(root)), onClose: () => this.#releaseMenu(kind, menu) });
	}

	/**
	 * First rendered message a pure tree rewind drops, plus the leaf id the
	 * navigation is expected to land on. `targetId` must sit on the current
	 * leaf's path; a user-request target rewinds PAST itself (navigateTree
	 * moves the leaf to its parent and hands the draft back to the editor),
	 * every other target keeps the target as the new leaf. Returns undefined
	 * when the navigation is not a pure rewind or the boundary entry cannot
	 * anchor an in-place truncation (non-message boundary; custom messages
	 * render unkeyed components, so a skill/collab target takes the replay).
	 */
	#treeRewindBoundary(
		targetId: string,
		leafId: string | null,
	): { message: AgentMessage; expectedLeafId: string } | undefined {
		if (!leafId) return undefined;
		const target = this.ctx.sessionManager.getEntry(targetId);
		if (!target) return undefined;
		const rewindsPastTarget = isUserRequestEntry(target);
		if (!rewindsPastTarget && target.type === "custom_message") return undefined;
		// Walk leaf → root: proves the target is on the current path and finds
		// the first entry the rewind drops.
		let firstDropped: SessionEntry | undefined;
		let cursor = this.ctx.sessionManager.getEntry(leafId);
		while (cursor && cursor.id !== targetId) {
			firstDropped = cursor;
			cursor = cursor.parentId ? this.ctx.sessionManager.getEntry(cursor.parentId) : undefined;
		}
		if (!cursor) return undefined;
		const boundary = rewindsPastTarget ? target : firstDropped;
		if (boundary?.type !== "message") return undefined;
		// A root rewind (expected leaf null) empties the transcript but may leave
		// components rendered before the first message stale — take the
		// destructive replay instead.
		const expectedLeafId = rewindsPastTarget ? target.parentId : targetId;
		if (expectedLeafId === null) return undefined;
		return {
			message: boundary.message,
			expectedLeafId,
		};
	}

	/**
	 * Re-open the `ask` form with the original `html` (issue #5642):
	 * runs a standalone `AskTool.execute()` outside a normal agent turn,
	 * reusing the same dialog primitives a live `ask` tool call gets.
	 * Returns `undefined` when the user cancels — mirrors `navigateTree`'s
	 * cancellation contract instead of throwing.
	 */
	async #reanswerAsk(
		questions: AskToolInput["questions"],
		target?: AgentViewSession,
	): Promise<AgentToolResult<AskToolDetails> | undefined> {
		const uiContext = this.ctx.getToolUIContext();
		if (!uiContext) {
			this.ctx.showError(t("overlaysModel.controller.session.ask_not_ready"));
			return undefined;
		}
		const manager = target?.sessionManager ?? this.ctx.sessionManager;
		const toolSession: ToolSession = {
			cwd: manager.getCwd(),
			hasUI: true,
			settings: target?.settings ?? this.ctx.settings,
			getSessionFile: () => manager.getSessionFile() ?? null,
			getSessionSpawns: () => null,
			getPlanModeState: target ? undefined : () => this.ctx.session.getPlanModeState(),
		};
		const askTool = new AskTool(toolSession);
		// This standalone picker does not own a worker turn to abort.
		const context = target
			? { ui: uiContext, hasUI: true, abort() {} }
			: this.ctx.session.buildAskReanswerContext(uiContext);
		let result: AgentToolResult<AskToolDetails>;
		try {
			result = await askTool.execute("tree-reanswer", { questions }, undefined, undefined, context);
		} catch (error) {
			if (error instanceof ToolAbortError) return undefined;
			throw error;
		}
		// A standalone re-answer has no live agent turn to consume a Chat redirect.
		// Do not commit a sibling answer that silently discards the user's intent.
		if (result.details?.chatRedirect) {
			this.ctx.showError(t("overlaysModel.controller.session.ask_chat_unavailable"));
			return undefined;
		}
		return result;
	}

	async showSessionSelector(source?: ForeignSessionSource): Promise<void> {
		await this.#openSessionSelector(source);
	}

	async #openSessionSelector(source?: ForeignSessionSource, initial?: SessionSelectorProps["navigation"]): Promise<void> {
		const kind = "session-selector";
		if (this.#focusOpenMenu(kind)) return;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => void this.#openSessionSelector(source, saved));
		try {
			await this.#mountSessionSelector(source, menu, initial, state => { saved = state; });
		} finally {
			if (!menu.handle) this.#releaseMenu(kind, menu);
		}
	}

	async #mountSessionSelector(source: ForeignSessionSource | undefined, menu: OpenMenu,
		initial: SessionSelectorProps["navigation"], onLeave: NonNullable<SessionSelectorProps["onLeave"]>): Promise<void> {
		const kind = "session-selector";
		const active = () => this.#openMenus.get(kind) === menu;
		let sessions: SessionInfo[];
		let onSelectSession: (session: SessionInfo) => Promise<boolean>;
		let selectorOptions: Omit<SessionSelectorProps, "sessions" | "onSelect" | "onCancel" | "onExit">;

		if (source) {
			const sourceName = foreignSessionSourceName(source);
			const store = createForeignSessionStore(source);
			let foreignSessions: ForeignSessionInfo[];
			try {
				foreignSessions = await store.list();
				if (!active()) return;
			} catch (error) {
				if (!active()) return;
				this.ctx.showError(
					`Failed to list ${sourceName} sessions: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
			if (foreignSessions.length === 0) {
				this.ctx.showWarning(`No ${sourceName} sessions found`);
				return;
			}
			const foreignByPath = new Map(foreignSessions.map(session => [session.path, session]));
			sessions = foreignSessions.map(foreignSessionInfoToSessionInfo);
			onSelectSession = async session => {
				try {
					await this.ctx.settings.flush();
				} catch (error) {
					this.ctx.showError(
						`Failed to save pending settings: ${error instanceof Error ? error.message : String(error)}`,
					);
					return false;
				}
				const foreignSession = foreignByPath.get(session.path);
				if (!foreignSession) throw new Error(`Selected ${sourceName} session is no longer available`);
				const imported = await persistForeignSession(store, foreignSession, {
					fallbackCwd: this.ctx.sessionManager.getCwd(),
					suppressBreadcrumb: true,
				});
				const sessionFile = imported.getSessionFile();
				if (!sessionFile) throw new Error(`Failed to persist ${sourceName} session`);
				await imported.close();
				return await this.handleResumeSession(sessionFile, { settingsFlushed: true });
			};
			selectorOptions = {
				title: `Import ${sourceName} Session`,
				showCwd: true,
			};
		} else {
			const [listing, pinnedIds] = await Promise.all([
				SessionManager.listForPicker(
					this.ctx.sessionManager.getCwd(),
					this.ctx.sessionManager.getSessionDir(),
					undefined,
					cfgSessionWorktreeScope.get(this.ctx.settings),
					this.ctx.settings,
				),
				loadPinnedSessionIds(),
			]);
			if (!active()) return;
			sessions = listing.sessions;
			const historyStorage = this.ctx.historyStorage;
			const historyMatcher = historyStorage
				? (query: string) => historyStorage.matchingSessionIds(query)
				: undefined;
			onSelectSession = session => this.handleResumeSession(session.path, { followContinuation: true });
			selectorOptions = {
				onDelete: async session => {
					if (!(await this.#detachActiveSessionBeforeDeletion(session.path))) {
						return false;
					}
					const storage = new FileSessionStorage();
					try {
						await storage.deleteSessionWithArtifacts(session.path);
						return true;
					} catch (error) {
						throw new Error(
							`Failed to delete session: ${error instanceof Error ? error.message : String(error)}`,
							{ cause: error },
						);
					}
				},
				onRename: async (session, title): Promise<string | undefined> => {
					if (this.ctx.sessionManager.getSessionFile() === session.path) {
						// A session that has only been read does not hold
						// its ownership lease, so another omp process can
						// claim it; the live rename would then fork onto
						// a sibling and still report success, leaving the
						// row here pointing at the old path. Claim the
						// lease up front and refuse while it is held by
						// someone else.
						const claim = new FileSessionStorage().claimSession(session.id, session.path);
						if (!claim) {
							throw new Error("Failed to rename session: it is currently in use by another omp process");
						}
						try {
							const renamed = await this.ctx.sessionManager.setSessionName(title, "user");
							return renamed ? this.ctx.sessionManager.getSessionName() : undefined;
						} finally {
							claim();
						}
					}
					const renamed = await SessionManager.renameSessionTitle(session.path, title, {
						cwd: session.cwd,
					});
					// The picker renders the failure itself; throwing
					// hands it the reason so it can show one message
					// instead of two.
					if (!renamed) {
						throw new Error("Failed to rename session: it is currently in use or no longer available");
					}
					return renamed;
				},
				onSetPinned: async (session, pinned) => {
					await setSessionPinned(session.id, pinned);
					this.ctx.applySessionPin(session.id, pinned);
				},
				historyMatcher,
				projectName: path.basename(getProjectDir()),
				completeSessions: listing.complete,
				folderReadError: listing.readError,
				loadAllSessions: () => SessionManager.listAllForPicker(),
				pinnedIds,
				// Tolerant of partial contexts and in-memory sessions (undefined file means no marker).
				currentSessionPath: () => this.ctx.sessionManager.getSessionFile?.() ?? undefined,
			};
		}

		// Keep the fullscreen picker on the alternate buffer while a selected
		// session is loaded and its transcript is rebuilt.
		const done = () => {
			if (!active()) return;
			overlay?.close();
			this.focusActiveEditorArea();
		};
		const locked = signal(false);
		let writing = false;
		menu.blocksHistory = () => locked.peek() || writing;
		const overlay = this.ctx.shell.overlays.show(
			() =>
				fullscreenMenuView(
					"sessions",
					SessionSelector({
						vim: cfgTuiVimMode.get(this.ctx.settings),
						...selectorOptions,
						navigation: initial, onLeave, onWriting: value => { writing = value; },
						sessions,
						locked: () => !active() || locked(),
						terminalRows: () => this.ctx.shell.size().rows,
						fillHeight: true,
						onSelect: session => {
							if (locked.peek()) return;
							locked.set(true);
							void (async () => {
								let keepOpen = false;
								try {
									keepOpen = !(await onSelectSession(session as SessionInfo));
								} catch (error) {
									this.ctx.showError(error instanceof Error ? error.message : String(error));
								} finally {
									if (keepOpen) locked.set(false);
									else done();
								}
							})();
						},
						onCancel: done,
					}),
				),
			{ focus: root => (menu.focus = layerContent(root)), onClose: () => this.#releaseMenu(kind, menu) },
		);
		menu.handle = overlay;
	}

	#refreshSessionTerminalTitle(): void {
		const sessionManager = this.ctx.sessionManager as {
			getSessionName?: () => string | undefined;
			getCwd: () => string;
			titleSource?: "auto" | "user" | undefined;
		};
		setSessionTerminalTitle(sessionManager.getSessionName?.(), sessionManager.getCwd());
	}

	async #detachActiveSessionBeforeDeletion(sessionPath: string): Promise<boolean> {
		const currentSessionFile = this.ctx.sessionManager.getSessionFile();
		if (currentSessionFile !== sessionPath) {
			return true;
		}

		await this.ctx.prepareSessionSwitch();
		const detached = await this.ctx.session.newSession();
		if (!detached) {
			return false;
		}
		this.ctx.resetObserverRegistry();
		this.#refreshSessionTerminalTitle();

		this.ctx.clearTransientSessionUi();
		this.ctx.statusLine.refresh();
		this.ctx.statusLine.resetActiveTime();
		this.ctx.updateEditorBorderColor();
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		return true;
	}

	async handleResumeSession(
		sessionPath: string,
		options?: ResumeSessionOptions & { settingsFlushed?: boolean },
	): Promise<boolean> {
		const holder = inspectSessionLease(sessionPath);
		if (holder) {
			return this.#resumeInUseSession(
				sessionPath,
				new SessionInUseError(sessionPath, holder.pid, holder.since),
				options,
			);
		}
		const previousCwd = this.ctx.sessionManager.getCwd();
		// Flush pending settings writes before switching sessions so a save
		// failure leaves the session, process project dir, and Settings in the
		// source scope.
		if (!options?.settingsFlushed) {
			try {
				await this.ctx.settings.flush();
			} catch (err) {
				this.ctx.showError(
					t("overlaysModel.controller.settings.save_pending_failed", {
						error: err instanceof Error ? err.message : String(err),
					}),
				);
				return false;
			}
		}
		// The conversation may have gone on in a sibling file while another process held this one.
		const continuation =
			options?.continuation ??
			(options?.followContinuation ? await findSessionContinuation(sessionPath) : undefined);
		const target = await this.#relocateStranded(continuation?.session.path ?? sessionPath);
		await this.ctx.prepareSessionSwitch();
		this.ctx.resetObserverRegistry();
		// AgentSession owns the transaction. It restores the complete source state
		// if applying the target project's cwd fails, including in-memory sessions.
		let modelFallbackWarning: string | undefined;
		if (
			(await this.ctx.session.switchSession(target.sessionPath, {
				onCwdChange: async (newCwd, sourceCwd) => {
					if (normalizePathForComparison(newCwd) === normalizePathForComparison(sourceCwd)) return true;
					return this.ctx.applyCwdChange(newCwd, { deferMixtureCommit: true });
				},
				onModelFallback: warning => {
					modelFallbackWarning = warning;
				},
			})) === false
		) {
			return false;
		}
		this.ctx.clearTransientSessionUi();
		const newCwd = this.ctx.sessionManager.getCwd();
		const movedProject = normalizePathForComparison(newCwd) !== normalizePathForComparison(previousCwd);
		const recordedCwd = this.ctx.sessionManager.getRecordedCwd();
		const directoryUnavailable =
			recordedCwd !== undefined && normalizePathForComparison(recordedCwd) !== normalizePathForComparison(newCwd);
		this.#refreshSessionTerminalTitle();
		this.ctx.updateEditorBorderColor();

		// Clear and re-render the chat
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		this.ctx.showStatus(
			target.movedFrom
				? t("overlaysModel.controller.session.resumed_moved", { path: shortenPath(target.movedFrom) })
				: movedProject
					? t("overlaysModel.controller.session.resumed_in", { path: shortenPath(newCwd) })
					: t("overlaysModel.controller.session.resumed"),
		);
		if (directoryUnavailable) {
			this.ctx.showWarning(
				t("overlaysModel.controller.session.cwd_unavailable", {
					original: shortenPath(recordedCwd),
					current: shortenPath(newCwd),
				}),
			);
		}
		if (continuation) this.ctx.showWarning(formatSessionContinuationNotice(continuation));
		if (modelFallbackWarning) this.ctx.showWarning(modelFallbackWarning);
		return true;
	}

	/**
	 * Another NeoPi process owns `sessionPath`, so switching to it would fail.
	 * Offer to fork it (a new file with `parentSession` set) and resume the fork.
	 * Opening it read-only is a startup-only choice: the running session cannot
	 * swap to an unsaved in-memory transcript.
	 */
	async #resumeInUseSession(
		sessionPath: string,
		error: SessionInUseError,
		options: { settingsFlushed?: boolean } | undefined,
	): Promise<boolean> {
		const holder =
			error.pid > 0
				? t("overlaysModel.controller.session.other_process_pid", { pid: error.pid })
				: t("overlaysModel.controller.session.other_process");
		const forkLabel = t("overlaysModel.controller.session.fork_option");
		const choice = await this.ctx.showHookSelector(t("overlaysModel.controller.session.in_use", { holder }), [
			forkLabel,
			t("overlaysModel.controller.menu.cancel"),
		]);
		if (choice !== forkLabel) {
			this.ctx.showStatus(t("overlaysModel.controller.session.resume_cancelled"));
			return false;
		}
		const recordedCwd = (await SessionManager.peekSessionInit(sessionPath))?.cwd;
		const forkCwd = recordedCwd && fs.existsSync(recordedCwd) ? recordedCwd : this.ctx.sessionManager.getCwd();
		let forkFile: string | undefined;
		try {
			const forked = await SessionManager.forkFrom(sessionPath, forkCwd);
			forkFile = forked.getSessionFile();
			// Release the fork's lease so this session can take it over.
			await forked.close();
		} catch (forkError) {
			this.ctx.showError(
				t("overlaysModel.controller.session.fork_error", {
					error: forkError instanceof Error ? forkError.message : String(forkError),
				}),
			);
			return false;
		}
		if (!forkFile) return false;
		return this.handleResumeSession(forkFile, options);
	}

	/**
	 * Move a session stranded under the current folder (see
	 * {@link SessionManager.isStrandedIn}) into it before resuming: its recorded
	 * directory is gone and cannot be entered.
	 * Returns the session file to switch to.
	 * @throws when the move fails, e.g. another omp process writes the session.
	 */
	async #relocateStranded(sessionPath: string): Promise<{ sessionPath: string; movedFrom?: string }> {
		const sessionManager = this.ctx.sessionManager;
		// Never move the live session out from under its own writer.
		if (sessionManager.getSessionFile() === sessionPath) return { sessionPath };
		const cwd = sessionManager.getCwd();
		const sessionDir = sessionManager.getSessionDir();
		const info = await readSessionInfo(sessionPath);
		if (!info || !(await SessionManager.isStrandedIn(info, cwd, sessionDir, this.ctx.settings)))
			return { sessionPath };
		try {
			const relocated = await SessionManager.openRelocated(sessionPath, info.cwd, cwd, sessionDir);
			const movedPath = relocated.getSessionFile() ?? sessionPath;
			await relocated.close();
			return { sessionPath: movedPath, movedFrom: info.cwd };
		} catch (error) {
			throw new Error(
				`Could not move the session here from missing ${shortenPath(info.cwd)}: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}

	async handleSessionDeleteCommand(): Promise<void> {
		const sessionFile = this.ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			this.ctx.showError("No session file to delete (in-memory session)");
			return;
		}

		// Check if session file exists (may not exist for brand new sessions)
		const storage = new FileSessionStorage();
		const fileExists = await storage.exists(sessionFile);
		if (!fileExists) {
			this.ctx.showError("Session has not been saved yet");
			return;
		}

		const confirmed = await this.ctx.showHookConfirm(
			"Delete Session",
			"This will permanently delete the current session.\nYou will be returned to the session selector.",
		);

		if (!confirmed) {
			this.ctx.showStatus("Delete cancelled");
			return;
		}

		if (!(await this.#detachActiveSessionBeforeDeletion(sessionFile))) {
			this.ctx.showStatus("Delete cancelled");
			return;
		}

		// Delete the session file and artifacts directory
		await storage.deleteSessionWithArtifacts(sessionFile);

		// Show session selector
		this.ctx.showStatus("Session deleted");
		await this.showSessionSelector();
	}

	/**
	 * Run the OAuth login flow for `providerId` inside a cancellable login
	 * dialog in the composer’s place. Interrupt aborts: the dialog’s abort signal
	 * reaches the provider flow, any pending prompt rejects, and the composer
	 * comes back at once. Returns true when credentials were stored.
	 */
	async #handleOAuthLogin(providerId: string): Promise<boolean> {
		this.ctx.showStatus(t("overlaysModel.controller.account.logging_in", { provider: providerId }));
		const { getOAuthCredentialProvider, PASTE_CODE_LOGIN_PROVIDERS } = await loadProviderAuthUi();
		const useManualInput = PASTE_CODE_LOGIN_PROVIDERS.has(providerId);
		let releaseLogin: (() => void) | undefined;
		const restoreEditor = () => { releaseLogin?.(); releaseLogin = undefined; handle.close(); };
		const dialog = new LoginDialogState(
			providerId,
			(_success, message) => {
				// Interrupt unblocks the composer immediately; the aborted flow’s
				// rejection settles the awaited login below.
				restoreEditor();
				if (message) this.ctx.showStatus(message);
			},
			openPath,
			copyToClipboard,
		);
		const handle = this.ctx.showEditorAreaDialog(() => LoginDialog({ state: dialog }));
		releaseLogin = trackMountedDialog({
			family: "login",
			kind: "login",
			title: providerId,
			answer: value => {
				const code =
					typeof value === "string"
						? value
						: typeof value === "object" && value && "code" in value
							? String((value as { code: unknown }).code)
							: undefined;
				if (code === undefined) return false;
				const field = dialog.activeField();
				if (!field || (field.secret && cfgControlSecretInput.get(this.ctx.session.settings) !== true)) return false;
				return dialog.submit(code);
			},
			cancel: () => dialog.cancel(),
		});
		try {
			const identity = await this.ctx.session.modelRegistry.authStorage.oauth.login(providerId as OAuthProvider, {
				signal: dialog.signal,
				onBrowserSession: captureBrowserSession,
				onAuth: (info: { url: string; launchUrl?: string; instructions?: string }) => {
					// The dialog shows the full URL (SSH-safe copy target) and
					// opens the browser best-effort.
					dialog.showAuth(info.url, info.instructions, info.launchUrl);
				},
				onPrompt: prompt => dialog.showPrompt(prompt),
				onProgress: (message: string) => {
					dialog.showProgress(message);
				},
				// Paste-code providers (e.g. Codex) may need the user to paste the
				// fallback redirect URL when the loopback callback can't complete
				// (headless/remote/Windows). The dialog's focused field takes the
				// paste the OAuth flow consumes — the hidden composer's `/login <url>`
				// path is unreachable while the dialog holds focus (#5339).
				onManualCodeInput: useManualInput
					? signal =>
							dialog.showManualInput(
								`Paste the authorization code (or full redirect URL), then press ${formatKeyHint("enter")}:`,
								signal,
							)
					: undefined,
			});
			// Scope the post-login refresh to the just-authenticated provider with an
			// `online` strategy: the default all-provider `online-if-uncached` reuses
			// a fresh authoritative cache row (e.g. an empty result fetched before
			// login), so newly persisted credentials would never re-run discovery and
			// models would stay unavailable in-session (#5780). Unrelated providers
			// are left untouched. `refreshProvider` swallows discovery failures, so
			// awaiting cannot reject the login.
			await this.ctx.session.modelRegistry.refreshProvider(getOAuthCredentialProvider(providerId), "online");
			await this.ctx.session.refreshScopedModels();
			// Name the account (and Anthropic organization) that was stored so a
			// login that lands on an unintended account/subscription is visible
			// immediately instead of silently replacing an existing registration.
			const who = formatLoginIdentity(identity);
			const destination = await credentialStoreLabel(getOAuthCredentialProvider(providerId));
			this.ctx.present(() =>
				outcomeLinesView([
					["success", successText(`Successfully logged in to ${providerId}${who ? ` as ${who}` : ""}`)],
					["dim", `Credentials saved to ${destination}`],
				]),
			);
			return true;
		} catch (error: unknown) {
			if (dialog.signal.aborted) {
				// User-cancelled: the dialog already restored the composer and
				// surfaced "Login cancelled".
				return false;
			}
			this.ctx.showError(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		} finally {
			restoreEditor();
		}
	}

	async #handleCredentialLogout(providerId: string, account: LogoutAccount): Promise<void> {
		const session = this.ctx.session;
		try {
			// Before the logout: removing a broker-unserved provider's last local login hands it back to the broker.
			const source = await credentialStoreLabel(providerId);
			if (this.ctx.session !== session) return;
			const { removed, remainingSource } = await logoutCredential(
				session,
				providerId,
				account.credentialId,
			);
			if (!removed) {
				this.ctx.showError(`Logout skipped: ${account.label} is no longer stored for ${providerId}.`);
				return;
			}

			const lines: [string, string][] = [
				["success", successText(`Successfully logged out ${account.label} from ${providerId}`)],
				["dim", `Credential removed from ${source}`],
			];
			if (remainingSource) lines.push(["warning", `${providerId} is still authenticated via ${remainingSource}`]);
			this.ctx.present(() => outcomeLinesView(lines));
		} catch (error: unknown) {
			this.ctx.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #showOAuthLogoutAccountSelector(providerId: string, initial?: LogoutNavigation): Promise<void> {
		const kind = "logout-account-selector";
		if (this.#focusOpenMenu(kind)) return;
		const session = this.ctx.session;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => {
			if (this.ctx.session === session) void this.#showOAuthLogoutAccountSelector(providerId, saved);
		});
		const authStorage = session.modelRegistry.authStorage;
		try {
			const accounts = await listLogoutAccounts(authStorage, providerId, session.sessionId);
			const { getOAuthProviders } = await loadProviderAuthUi();
			if (this.#openMenus.get(kind) !== menu) return;
			if (this.ctx.session !== session) return this.#releaseMenu(kind, menu);
			const provider = getOAuthProviders().find(candidate => candidate.id === providerId);
			if (!accounts.length) {
				this.#releaseMenu(kind, menu);
				const source = authStorage.keys.describe(provider?.storeCredentialsAs ?? providerId, session.sessionId);
				this.ctx.showError(source
					? t("overlaysModel.controller.account.logout_no_stored_source", { provider: providerId, source })
					: t("overlaysModel.controller.account.logout_no_stored", { provider: providerId }));
				return;
			}
			const handle = this.ctx.showEditorAreaDialog(() => LogoutAccountSelector({
				provider: provider?.name ?? providerId, accounts, initial,
				onLeave: state => { saved = state; },
				onSelect: account => {
					if (this.#openMenus.get(kind) !== menu) return;
					handle.close();
					if (this.ctx.session === session) void this.#handleCredentialLogout(providerId, account);
				},
				onCancel: () => handle.close(),
			}), { focus: root => (menu.focus = pickerFocus(root)), onClose: () => this.#releaseMenu(kind, menu) });
			menu.handle = handle;
		} catch (error) {
			if (this.#openMenus.get(kind) !== menu) return;
			this.#releaseMenu(kind, menu);
			if (this.ctx.session === session) this.ctx.showError(t("overlaysModel.controller.account.credentials_load_failed", {
				error: error instanceof Error ? error.message : String(error),
			}));
		}
	}

	async showOAuthSelector(mode: "login" | "logout", providerId?: string): Promise<void> {
		if (providerId) {
			if (mode === "login") {
				await this.#handleOAuthLogin(providerId);
			} else {
				await this.#showOAuthLogoutAccountSelector(providerId);
			}
			return;
		}

		await this.#openOAuthSelector(mode);
	}

	async #openOAuthSelector(mode: "login" | "logout", initial?: OAuthNavigation): Promise<void> {
		const kind = mode === "login" ? "oauth-selector" : "oauth-logout-selector";
		if (this.#focusOpenMenu(kind)) return;
		const session = this.ctx.session;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => {
			if (this.ctx.session === session) void this.#openOAuthSelector(mode, saved);
		});
		const current = () => this.#openMenus.get(kind) === menu && this.ctx.session === session;
		const auth = session.modelRegistry.authStorage;
		try {
			const { getOAuthProviders } = await loadProviderAuthUi();
			if (mode === "logout" && current()) await auth.credentials.revalidate();
			if (!current()) { this.#releaseMenu(kind, menu); return; }
			const catalogue = getOAuthProviders();
			const disabledProviders = cfgDisabledProviders.get(this.ctx.settings);
			const providers = eligibleOAuthProviders(catalogue, mode, auth, disabledProviders);
			if (mode === "logout" && !providers.length) {
				this.#releaseMenu(kind, menu);
				this.ctx.showStatus("No stored provider credentials to log out. Remove env or config auth at its source.");
				return;
			}
			const authState = signal<ReadonlyMap<string, OAuthAuthState>>(new Map());
			for (const provider of providers) {
				if (mode === "login" && !auth.keys.source(provider.id)) continue;
				authState.set(new Map([...authState.peek(), [provider.id, "checking"]]));
				void session.modelRegistry.getApiKeyForProvider(provider.id, session.sessionId)
					.then(apiKey => !!apiKey, () => false)
					.then(valid => {
						if (current()) authState.set(new Map([...authState.peek(), [provider.id, valid ? "valid" : "invalid"]]));
					});
			}
			const handle = this.ctx.showEditorAreaDialog(() => OAuthSelector({
				mode, auth, authState, initial, providers: catalogue, disabledProviders,
				onLeave: state => { saved = state; },
				onSelect: id => {
					if (!current()) return;
					handle.close();
					if (mode === "login") void this.#handleOAuthLogin(id);
					else void this.#showOAuthLogoutAccountSelector(id);
				},
				onCancel: () => handle.close(),
			}), { focus: root => (menu.focus = pickerFocus(root)), onClose: () => this.#releaseMenu(kind, menu) });
			menu.handle = handle;
		} catch (error) {
			if (current()) this.ctx.showError(t("overlaysModel.controller.account.credentials_load_failed", { error: error instanceof Error ? error.message : String(error) }));
			this.#releaseMenu(kind, menu);
		}
	}

	async showSessionPinSelector(): Promise<void> {
		await this.#openSessionPin();
	}

	async #openSessionPin(initial?: Parameters<typeof SessionAccountSelector>[0]["navigation"]): Promise<void> {
		const kind = "session-account-selector";
		const session = this.ctx.viewSession ?? this.ctx.session;
		if (this.#focusOpenMenu(kind)) return;
		const sessionId = session.sessionId;
		const providerId = session.model?.provider;
		const current = () => (this.ctx.viewSession ?? this.ctx.session) === session && session.sessionId === sessionId && session.model?.provider === providerId;
		if (session.isStreaming) {
			this.ctx.showStatus(t("overlaysModel.controller.account.pin_while_streaming"));
			return;
		}
		let saved = initial;
		const menu = this.#claimMenu(kind, () => { if (current()) void this.#openSessionPin(saved); });
		const owns = () => this.#openMenus.get(kind) === menu && current();
		this.ctx.showStatus(t("overlaysModel.controller.account.loading"), { dim: true });
		try {
			const list = await session.listCurrentProviderOAuthAccounts();
			if (!owns()) return;
			if (!list || !providerId) {
				this.ctx.showStatus(t("overlaysModel.controller.account.select_model_first"));
				return;
			}
			const { getOAuthProviders } = await loadProviderAuthUi();
			if (!owns() || list.provider !== providerId) return;
			const provider = getOAuthProviders().find(candidate => candidate.id === providerId)?.name ?? providerId;
			const accounts = toSessionPinAccounts(list.accounts);
			if (!accounts.length) {
				const source = session.modelRegistry.authStorage.keys.describe(providerId, sessionId);
				this.ctx.showStatus(source ? t("overlaysModel.controller.account.no_oauth_with_source", { provider, source })
					: t("overlaysModel.controller.account.no_oauth", { provider }));
				return;
			}
			const handle = this.ctx.showEditorAreaDialog(() => SessionAccountSelector({
				provider, accounts, navigation: initial, onLeave: state => { saved = state; },
				onSelect: async account => {
					if (!owns()) { handle.close(); return; }
					handle.close();
					if (!current()) return;
					if (session.isStreaming) { this.ctx.showStatus(t("overlaysModel.controller.account.pin_while_streaming")); return; }
					try {
						const pinned = await session.pinProviderOAuthAccount(providerId, account.credentialId);
						if (!current()) return;
						if (!pinned) { this.ctx.showWarning(t("overlaysModel.controller.account.pin_unavailable", { account: account.label })); return; }
						this.ctx.showStatus(t("overlaysModel.controller.account.pinned", { account: account.label, provider }));
						this.ctx.statusLine.refresh();
					} catch (error) {
						if (current()) this.ctx.showError(error instanceof Error ? error.message : String(error));
					}
				},
				onCancel: () => handle.close(),
			}), { focus: root => (menu.focus = pickerFocus(root)), onClose: () => this.#releaseMenu(kind, menu) });
			menu.handle = handle;
		} catch (error) {
			if (owns()) this.ctx.showError(t("overlaysModel.controller.account.load_failed", { error: error instanceof Error ? error.message : String(error) }));
		} finally {
			if (!menu.handle) this.#releaseMenu(kind, menu);
		}
	}

	async showResetUsageSelector(): Promise<void> {
		await this.#openResetUsageSelector();
	}

	async #openResetUsageSelector(initial?: ResetNavigation): Promise<void> {
		const kind = "reset-usage-selector";
		if (this.#focusOpenMenu(kind)) return;
		const session = this.ctx.session;
		let saved = initial;
		const menu = this.#claimMenu(kind, () => {
			if (this.ctx.session === session) void this.#openResetUsageSelector(saved);
		});
		const controller = new AbortController();
		const current = () => this.#openMenus.get(kind) === menu && this.ctx.session === session;
		const accounts = signal<readonly ResetUsageAccount[] | Error | undefined>(undefined);
		const handle = this.ctx.showEditorAreaDialog(() => ResetUsageSelector({
			accounts, initial,
			onLeave: state => { saved = state; },
			onSelect: account => {
				if (!current()) return;
				handle.close();
				if (this.ctx.session === session) void this.#redeemReset(account);
			},
			onCancel: () => handle.close(),
		}), {
			focus: root => (menu.focus = pickerFocus(root)),
			onClose: () => { controller.abort(); this.#releaseMenu(kind, menu); },
		});
		menu.handle = handle;
		try {
			const statuses = await session.listResetCredits(controller.signal);
			if (current()) accounts.set(toResetUsageAccounts(statuses));
		} catch (error) {
			if (current()) accounts.set(new Error(t("overlaysModel.controller.account.load_resets_failed", {
				error: error instanceof Error ? error.message : String(error),
			})));
		}
	}

	async #redeemReset(account: ResetUsageAccount): Promise<void> {
		this.ctx.showStatus(
			`Spending 1 saved reset for ${sanitizeText(account.label.replace(/[\r\n\t]+/g, " "))} (${account.providerLabel})…`,
			{ dim: true },
		);
		let outcome: ResetCreditRedeemOutcome;
		try {
			outcome = await this.ctx.session.redeemResetCredit(account.target);
		} catch (error) {
			this.ctx.showError(
				sanitizeText(
					`Reset failed for ${account.label}: ${error instanceof Error ? error.message : String(error)}`.replace(
						/[\r\n\t]+/g,
						" ",
					),
				),
			);
			return;
		}
		const message = sanitizeText(describeRedeemOutcome(outcome, account.label).replace(/[\r\n\t]+/g, " "));
		if (outcome.ok) {
			this.ctx.showStatus(message);
			// Refresh the status-line usage so the freshly-reset window shows.
			this.ctx.statusLine.refresh();
		} else {
			this.ctx.showWarning(message);
		}
	}

	async showDebugSelector(): Promise<void> {
		const { DebugSelector } = await import("../../debug");
		this.#showInEditorArea(
			done => DebugSelector({ host: this.ctx, onDone: done }),
			root => firstOfKind(root, "list"),
		);
	}

	/** Open the `/effort` picker for the viewed session (the focused subagent's, else main). */
	showThinkingSelector(): void {
		this.#openThinkingSelector();
	}

	#openThinkingSelector(initial?: Parameters<typeof ThinkingSelector>[0]["navigation"]): void {
		const kind = "thinking-selector";
		if (this.#focusOpenMenu(kind)) return;
		const viewed = this.ctx.viewSession;
		const sessionId = viewed.sessionId;
		const current = () => this.ctx.viewSession === viewed && viewed.sessionId === sessionId;
		const configured = viewed.configuredThinkingLevel();
		let saved = initial;
		const menu = this.#claimMenu(kind, () => { if (current()) this.#openThinkingSelector(saved); });
		const handle = this.ctx.showEditorAreaDialog(() => ThinkingSelector({
			current: configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured,
			levels: viewed.getAvailableEffortSelectors(),
			navigation: initial,
			onLeave: state => { saved = state; },
			onSelect: level => {
				const owns = this.#openMenus.get(kind) === menu;
				handle.close();
				if (owns && current() && viewed.getAvailableEffortSelectors().includes(level)) viewed.setThinkingLevel(level);
			},
			onCancel: () => handle.close(),
		}), { focus: root => (menu.focus = pickerFocus(root)), onClose: () => this.#releaseMenu(kind, menu) });
		menu.handle = handle;
	}

	#ircViewer?: {owner:OperatorIrcClient; client:IrcClientComponent};

 refreshIrcViewer():void {this.#ircViewer?.client.refresh()}

 disposeIrcViewer():void {
 const held=this.#ircViewer;if(!held)return;
 this.#openMenus.get("irc-viewer")?.handle?.close();
 held.client.dispose();this.#ircViewer=undefined;
 }

 showIrcViewer(request?:IrcClientOpenRequest):void {
 if(!cfgIrcViewerEnabled.get(this.ctx.settings)){this.ctx.showStatus(t("overlaysModel.controller.irc.viewer_disabled"));return}
 const owner=this.ctx.ircClient;
 if(!owner){this.ctx.showStatus(t("overlays.irc_client.session_unavailable"));return}
 const target=typeof request==="object"?owner.resolveTarget(request):undefined;
 if(typeof request==="object"&&!target){this.ctx.showStatus(t("overlays.irc_client.target_unavailable"));return}
 const shell=this.ctx.shell;
 if(this.#ircViewer?.owner!==owner){
 this.disposeIrcViewer();const keys=this.ctx.keybindings;
 const client=new IrcClientComponent({model:owner.model,host:owner.host,
 native:()=>shell.native(),columns:()=>shell.size().columns,maxRows:()=>shell.size().rows,
 focused:()=>{const menu=this.#openMenus.get("irc-viewer");return !!menu&&menu.focus===shell.focused()&&menu.handle===shell.overlays.top()},
 viewerKeys:keys.keysFor("app.irc.viewer"),trafficKeys:keys.keysFor("app.irc.traffic"),quickReplyKeys:keys.keysFor("app.irc.quickReply"),
 onClose:()=>{const menu=this.#openMenus.get("irc-viewer");if(menu&&this.#ircViewer?.owner===owner)this.#closeMenu(menu)},
 editDraft:async editor=>{const env=this.ctx.session.environment.snapshot();const command=getEditorCommand(env);if(!command)return;const draft=await this.ctx.suspend(()=>openInEditor(command,editor.expandedText(),{extension:".md",env}));if(draft!==null&&this.ctx.ircClient===owner)editor.setText(draft)}
 });this.#ircViewer={owner,client};
 }
 const {client}=this.#ircViewer;const mode=typeof request==="string"?request:"resume";
 const open=this.#openMenus.get("irc-viewer");if(open){if(!request&&open.focus===shell.focused())this.#closeMenu(open);else if(this.#focusOpenMenu("irc-viewer")&&request)client.open(mode,target);return}
 const menu=this.#claimMenu("irc-viewer",()=>{if(this.ctx.ircClient===owner)this.showIrcViewer()});
 client.open(mode,target);
 this.#showFullscreenMenu("irc-viewer",menu,()=>client.view(),{onClose:()=>{client.close();owner.setActive(false)}});
 owner.setActive(true);client.refresh();
 }

 showSpawn(launcher: AgentLauncher, initial?: unknown): Promise<SpawnDraft | undefined> {
		if (this.#focusOpenMenu("spawn")) return Promise.resolve(undefined);
		const owner = this.ctx.session;
		const target = this.#definitionHistoryTarget();
		const current = () => this.ctx.session === owner && this.#definitionHistoryTarget() === target;
		const { promise, resolve } = Promise.withResolvers<SpawnDraft | undefined>();
		let saved = initial;
		const screen = new SpawnScreen({
			launcher,
			getAvailableModels: () => owner.modelRegistry.getAvailable(),
			browserSource: createModelBrowserSource(this.ctx.settings, model => owner.effectiveServiceTier(model)),
			workspace: t("overlaysModel.controller.agent.workspace", {
				path: sanitizeDisplaySingleLine(shortenPath(this.ctx.sessionManager.getCwd())),
			}),
			vim: () => this.ctx.dialogVim(),
			externalEditor: text => {
				const env = owner.environment.snapshot();
				const command = getEditorCommand(env);
				return command ? this.ctx.suspend(() => openInEditor(command, text, { env })) : Promise.resolve(null);
			},
			focus: () => {
				if (!menu.handle || menu.handle.closed || this.ctx.shell.overlays.top() !== menu.handle) return;
				menu.focus = firstOfKind(menu.handle.node, "editor", "picker");
				this.ctx.shell.focus(menu.focus);
			},
			done: draft => {
				if (this.#openMenus.get("spawn") !== menu) return;
				resolve(current() ? draft : undefined);
				this.#closeMenu(menu);
			},
		});
		const menu = this.#claimMenu("spawn", () => {
			if (!current()) return;
			const entry = this.#menuHistory.current;
			void createAgentLauncher(owner).then(async fresh => {
				if (!current() || this.#menuHistory.current !== entry || this.#openMenus.size) return;
				const draft = await this.showSpawn(fresh, saved);
				if (!draft || !current()) return;
				const status = await fresh.launch(draft);
				if (current()) this.ctx.showStatus(sanitizeDisplaySingleLine(status));
			}).catch((error: unknown) => {
				if (current()) this.ctx.showError(sanitizeDisplaySingleLine(error instanceof Error ? error.message : String(error)));
			});
		});
		if (initial) screen.restoreNavigation(initial);
		menu.blocksHistory = () => screen.blocksMenuHistory;
		this.#showFullscreenMenu("spawn", menu, () => screen.view(), {
			focus: pickerFocus,
			onClose: () => {
				saved = screen.navigationSnapshot();
				screen.leaveMenu();
				// History clears ownership before closing. Never strand the original slash command.
				resolve(undefined);
			},
		});
		return promise;
	}

	showAgentHub(
		observers: SessionObserverRegistry,
		options?: AgentHubOpenOptions,
		transcriptActions?: ViewerTranscriptActions,
	): void {
		this.#openAgentHub(observers, options, transcriptActions);
	}

	#openAgentHub(observers: SessionObserverRegistry, options?: AgentHubOpenOptions, transcriptActions?: ViewerTranscriptActions, initial?: HubPosition): void {
		const request = ++this.#hubRequest;
		const transcriptId = initial ? undefined : options?.initialTranscript;
  const visitTranscript = (hub: AgentHubHandle | undefined): void => {
   if (!hub || !transcriptId || request !== this.#hubRequest || hub.openChat(transcriptId)) return;
   void hub.persistedReady.then(() => {
    if (request !== this.#hubRequest || this.#agentHub !== hub) return;
    if (!hub.openChat(transcriptId)) hub.showNotice(t("overlaysModel.controller.agent.no_transcript", {agent: sanitizeText(transcriptId.replace(/[\r\n\t]+/g," "))}));
   });
  };
  // A repeat request reuses the open hub, still honoring its deep link (`/hub` → activity).
		const reuseOpenHub = (): boolean => {
			if (!this.#focusOpenMenu("agent-hub")) return false;
			if (options?.initialSection) { this.#leaveHubTranscript?.(); this.#agentHub?.showSection(options.initialSection); }
			visitTranscript(this.#agentHub);
			return true;
		};
		if (reuseOpenHub()) return;
		const hubKeys = [
			...this.ctx.keybindings.keysFor("app.agents.hub"),
			...this.ctx.keybindings.keysFor("app.session.observe"),
		];
		const remote = this.ctx.collabGuest?.hubRemote;
		const sessionFile = this.ctx.sessionManager.getSessionFile() ?? null;
		const runtime = createAgentHubRuntime({
			settings: this.ctx.settings,
				root: this.ctx.collabGuest ? undefined : () => AgentRegistry.global().rootForSession(this.ctx.session),
			registry: this.ctx.collabGuest?.agentRegistry,
			remote,
			sessionFile,
		});
		const size = this.ctx.shell.size;
		let cancelled = false;

		const show = (): void => {
			// Another open mounted while discovery was pending: keep that one.
			if (cancelled || request !== this.#hubRequest || reuseOpenHub()) return;
			const sessionOwner = new WeakRef(this.ctx.session);
			let saved = initial;
			const reopen = (position?: HubPosition) => {
				if (this.ctx.session === sessionOwner.deref() && (this.ctx.sessionManager.getSessionFile() ?? null) === sessionFile)
					this.#openAgentHub(observers, options, transcriptActions, position);
			};
			const menu = this.#claimMenu("agent-hub", () => reopen(saved));
			// Rebind a restored visit to this mount so the next trip saves subsequent edits.
			if (this.#navigatingHistory) this.#menuHistory.current.state = { reopen: menu.reopen };
			let viewer: AgentTranscriptViewerModel | undefined;
			const content = signal<JSXNode>(null);
			let roster: JSXNode;
			const position = (): HubPosition => {
				const state: HubPosition = { roster: this.#agentHub!.navigationSnapshot() };
				const owner = viewer?.ref();
				if (viewer && owner) state.transcript = {
					owner: new WeakRef(owner as AgentRef), id: viewer.deps.agentId,
					draft: { ...viewer.draft }, editing: viewer.editing, scroll: viewer.scroll,
					follow: viewer.followTail, expanded: viewer.expanded.peek(),
				};
				return state;
			};
			const visit = (id?: string) => {
				const previous = position();
				this.#menuHistory.current.state = { reopen: () => reopen(previous) };
				this.#menuHistory.visit(id ? `agent-hub:${id}` : "agent-hub", { reopen: menu.reopen });
			};
			const focus = () => {
				if (!menu.handle || menu.handle.closed || this.ctx.shell.overlays.top() !== menu.handle) return;
				menu.focus = firstOfKind(layerContent(menu.handle.node), ...(viewer ? ["editor"] : ["picker", "list"]));
				this.ctx.shell.focus(menu.focus);
			};
			const leave = () => {
				if (!viewer) return;
				visit(); viewer.dispose(); viewer = undefined; content.set(roster); focus();
			};
			this.#leaveHubTranscript = leave;
			const done = () => this.#closeMenu(menu);
			const openTranscript = (agentId: string, entryId?: string, restored?: HubPosition["transcript"]): void => {
				const owner = runtime.registry.get(agentId);
				if (!owner || !isHubRosterRef(owner) || runtime.inSession?.(owner) === false) return;
				const session = this.ctx.session;
				const current = () => this.ctx.session === session && runtime.registry.get(agentId) === owner &&
					isHubRosterRef(owner) && runtime.inSession?.(owner) !== false;
				if (restored && restored.owner.deref() !== owner) return;
				if (!restored) visit(agentId);
				viewer?.dispose();
				const model = new AgentTranscriptViewerModel({
					agentId,
					transcript: runtime.transcript,
					showImages: () => cfgTerminalShowImages.get(this.ctx.settings),
					activityVisible: () => !cfgDisplayHideToolActivity.get(this.ctx.settings),
					renderCustom: (message, expanded) => customFace(message, {
						expanded,
						activityVisible: () => !cfgDisplayHideToolActivity.get(this.ctx.settings),
						advisorCollapsedLines: () => cfgDisplayAdvisorCollapsedLines.get(this.ctx.settings),
						ircOperatorId: () => this.ctx.ircOperatorId,
					})?.face() ?? null,
					registry: { get: id => id === agentId && current() ? owner : undefined },
					onSlashCommand: remote ? undefined : async text => {
						await this.ctx.focusAgentSession(agentId);
						if (!model.sendable || this.ctx.focusedAgentId !== agentId) {
							throw new Error(t("overlays.input_controller.focused_unavailable"));
						}
						const composer = this.ctx.composer;
						if (this.ctx.approvalOwnsComposer || composer.text() || composer.pendingImages.length) {
							throw new Error(t("overlays.input_controller.focused_composer_busy"));
						}
						done();
						composer.setDraft(text);
						composer.submit();
					},
					remote,
					observers,
					lifecycle: runtime.lifecycle,
					terminalRows: () => size().rows,
					expandKeys: this.ctx.keybindings.keysFor("app.tools.expand"),
					hubKeys,
					onClose: leave,
					onHubClose: done,
					initialEntryId: entryId,
					actions: transcriptActions,
					hour12: this.ctx.shell.hour12,
					inspectShell: source => presentShellInspector(this.ctx.shell, source),
				});
				if (restored) {
					if (model.sendable) { model.draft = { ...restored.draft }; model.editing = restored.editing; }
					model.scroll = restored.scroll; model.followTail = restored.follow; model.expanded.set(restored.expanded);
				}
				viewer = model;
				content.set(() => AgentTranscriptViewer({ model }));
				focus();
			};
			this.#showFullscreenMenu(
				"agent-hub",
				menu,
				() => {
					roster = AgentHub({
						...runtime,
						initial: initial?.roster,
						observers,
						hubKeys,
						initialSection: options?.initialSection,
						rows: () => size().rows,
						focusAgent: id => this.ctx.focusAgentSession(id),
						openTranscript,
						remote,
						sessionFile,
						onDone: done,
						ref: hub => {
							this.#agentHub = hub;
							// The editor's double-← gesture that opened the hub consumed the first tap:
							// the next single ← dismisses it.
							if (!initial && options?.armCloseTap) hub.armCloseTap();
						},
					});
					content.set(roster);
					return content;
				},
				{
					focus: screen => firstOfKind(screen, "picker", "list"),
					onClose: () => {
						saved = position();
						this.#agentHub = undefined;
						this.#leaveHubTranscript = undefined;
						viewer?.dispose();
					},
				},
			);
			if (initial?.transcript) openTranscript(initial.transcript.id, undefined, initial.transcript);
			else visitTranscript(this.#agentHub);
		};

		// The double-← gesture stays inert when neither live nor saved subagents
		// exist, so the gate waits for the saved-agent scan before deciding.
		if (!options?.requireContent || this.#hubHasAgents(runtime)) {
			show();
			return;
		}
		void runtime
			.loadPersisted(() => !cancelled)
			.catch((error: unknown) => logger.warn("Failed to register persisted subagents", { error }))
			.then(() => {
				if (this.#hubHasAgents(runtime)) show();
				else cancelled = true;
			});
	}

	/** Whether the hub would list any agent of this session (live or saved). */
	#hubHasAgents(runtime: Pick<AgentHubProps<AgentRef>, "registry" | "inSession">): boolean {
		return runtime.registry.list().some(ref => isHubRosterRef(ref) && (runtime.inSession?.(ref) ?? true));
	}
}
