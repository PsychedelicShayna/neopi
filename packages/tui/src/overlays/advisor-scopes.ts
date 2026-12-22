import { t } from "@oh-my-pi/pi-utils/i18n";
import type { Component, TUI } from "../tui";
import { SelectList, type SelectItem, type SelectListNavigationState } from "../components/select-list";
import { SplitPane } from "../components/layout/split-pane";
import { MenuHelp, menuHintLines } from "../components/menu-hints";
import {
	MenuKeyReader,
	MenuViewport,
	type MenuNavAction,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import { adjacentScope, ScopeSection, type ScopeView, scopeLabel } from "../components/scope-section";
import { bottomBorder, divider, row, topBorder } from "../chrome/overlay-box";
import { routeSgrMouseInput } from "../mouse";
import { matchesKey } from "../keys";
import { getSelectListTheme, theme } from "../theme";
import { uiProvenanceSuffix } from "../theme/provenance";
import { node, text } from "../native/describe";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { overlayCard } from "../native/overlay";
import {
	CLOSE_ACTION,
	picker,
	pickerAction,
	pickerEvent,
	routeSelectListPicker,
	selectListPicker,
} from "../native/picker";
import { sanitizeDisplayLine } from "./extensions/display-text";
import { sanitizeDisplayWarnings, shortenPath } from "../render/render-utils";
import { visibleWidth } from "../utils";
import {
	AdvisorConfigOverlayComponent,
	cloneAdvisorConfig,
	fileViewScope,
	type AdvisorConfigCallbacks,
	type AdvisorConfigDeps,
	type AdvisorConfig,
	type AdvisorConfigScope,
	type WatchdogConfigDoc,
} from "./advisor-config";
import type { SettingsFileScope } from "./settings-defs";
import {
	AdvisorActivationSetOverlayComponent,
	type AdvisorActivationSetScope,
	type AdvisorActivationSetSource,
} from "./advisor-activation-sets";

function fileScopeLabel(scope: AdvisorConfigScope): string {
	if (scope === "project") return t("overlaysModel.advisorScopes.scope.project");
	if (scope === "project-omp") return t("overlaysModel.advisorScopes.scope.project-omp");
	return scopeLabel(scope === "user" ? "global" : scope);
}

function activationSetScope(scope: SettingsFileScope): AdvisorActivationSetScope {
	if (scope === "global") return "user";
	return scope === "project" ? "project-omp" : scope;
}

export interface AdvisorConfigFile {
	path: string;
	scope: AdvisorConfigScope;
	doc: WatchdogConfigDoc;
}

export interface AdvisorScopeCallbacks extends Omit<AdvisorConfigCallbacks, "loadDoc" | "save" | "openConfigFile"> {
	loadFile: (path: string) => Promise<WatchdogConfigDoc>;
	saveFile: (path: string, doc: WatchdogConfigDoc, options?: { advisorField: "enabled" | "id" }) => Promise<void>;
	/** Edit the exact discovered file, not a scope's default path. */
	openFile?: (path: string) => Promise<void>;
	activationSets?: AdvisorActivationSetSource;
}

interface ScopeNavigationSnapshot {
	list: SelectListNavigationState;
	previewTop?: MenuViewportPosition;
	previewFocused: boolean;
	scope: SettingsFileScope;
	scopeFocused: boolean;
	editor?: AdvisorConfigOverlayComponent;
	content?: unknown;
	activationEditor?: AdvisorActivationSetOverlayComponent;
	activationContent?: unknown;
	editorEntries?: { path: string; entries: readonly { ref: AdvisorConfig; base: AdvisorConfig }[] };
}

/** Select an exact discovered file before opening the existing per-advisor editor. */
export class AdvisorScopeOverlayComponent implements Component, ScopeView {
	readonly #tui: TUI;
	readonly #deps: AdvisorConfigDeps;
	readonly #files: AdvisorConfigFile[];
	readonly #cb: AdvisorScopeCallbacks;
	readonly #keys = new MenuKeyReader();
	readonly #help = new MenuHelp();
	readonly #previewViewport = new MenuViewport();
	#previewFocused = false;
	#scope: SettingsFileScope = "global";
	#scopeFocused = false;
	readonly #scopeSection = new ScopeSection(this);
	#list: SelectList;
	#editor: AdvisorConfigOverlayComponent | undefined;
	#activationEditor: AdvisorActivationSetOverlayComponent | undefined;
	#editorEntries: ScopeNavigationSnapshot["editorEntries"];
	#activationLoad = 0;
	#busy = false;
	#pendingApply = false;
	#historyNotice: string | undefined;
	#rows = 30;
	onNavigationVisit?: (page: string, previousSnapshot: unknown) => void;
	readonly #split = new SplitPane({
		left: (width, height) => {
			this.#list.setMaxVisible(Math.max(1, (height ?? this.#rows) - 1));
			return this.#list.render(width);
		},
		right: (width, height) => {
			const lines = this.#preview().flatMap(line => Bun.wrapAnsi(line, width, { hard: true }).split("\n"));
			const window = this.#previewViewport.layout(
				lines.map(() => 1),
				-1,
				height ?? this.#rows,
			);
			return lines.slice(window.startIndex, window.endIndex);
		},
		leftSize: { ratio: 0.65, min: 35 },
		prefix: () => `${theme.fg("border", theme.boxRound.vertical)} `,
		divider: () => ` ${theme.fg("border", theme.boxRound.vertical)} `,
		suffix: () => ` ${theme.fg("border", theme.boxRound.vertical)}`,
	});

	constructor(tui: TUI, deps: AdvisorConfigDeps, files: AdvisorConfigFile[], callbacks: AdvisorScopeCallbacks) {
		this.#tui = tui;
		this.#deps = deps;
		this.#files = files;
		this.#cb = callbacks;
		this.#list = this.#buildList();
	}

	get scope(): SettingsFileScope {
		return this.#scope;
	}

	get isLocked(): boolean {
		return (
			this.#busy ||
			this.#editor !== undefined ||
			this.#activationEditor !== undefined ||
			this.#list.filterFocused ||
			this.#help.open
		);
	}

	get lockReason(): string | undefined {
		if (this.#busy) return t("overlaysModel.advisorScopes.scopeBusy");
		if (this.#editor || this.#activationEditor) return t("overlaysModel.advisorScopes.scopeEditing");
		if (this.#list.filterFocused) return t("overlaysModel.advisorScopes.scopeFiltering");
		if (this.#help.open) return t("overlaysModel.advisorScopes.scopeHelp");
		return undefined;
	}

	requestScope(scope: SettingsFileScope): void {
		if (this.isLocked || scope === this.#scope) return;
		this.#scope = scope;
		this.#keys.reset();
		this.#previewFocused = false;
		this.#previewViewport.setTop(0);
		this.#list = this.#buildList();
		this.#cb.requestRender();
	}

	cycleScope(delta: -1 | 1): void {
		this.requestScope(adjacentScope(this.#scope, delta));
	}

	#selectedFile(): AdvisorConfigFile | undefined {
		return this.#files.find(file => file.path === this.#list.getSelectedItem()?.value);
	}

	#buildList(state?: SelectListNavigationState): SelectList {
		const items: SelectItem[] = this.#files
			.filter(file => fileViewScope(file.scope) === this.#scope)
			.map(file => ({
				value: file.path,
				label: `${file.doc.enabled === false ? "○" : "●"} ${fileScopeLabel(file.scope)}`,
				description: sanitizeDisplayLine(shortenPath(file.path)),
			}));
		const sourceColumnWidth = items.reduce((width, item) => Math.max(width, visibleWidth(item.label) + 2), 10);
		const hasFiles = items.length > 0;
		if (hasFiles) {
			items.push(
				{ value: "divider", label: "────────────────", disabled: true },
				{ value: "disable", label: t("overlaysModel.advisorScopes.disableAll") },
				{ value: "enable", label: t("overlaysModel.advisorScopes.enableAll") },
				{ value: "invert", label: t("overlaysModel.advisorScopes.invert") },
			);
		} else if (this.#scope === "session") {
			items.push({
				value: "no-session-files",
				label: t("overlaysModel.advisorScopes.noSessionFiles"),
				disabled: true,
			});
		}
		items.push(
			{ value: "apply", label: t("overlaysModel.advisorScopes.applySaved") },
			{ value: "close", label: t("overlaysModel.advisorScopes.close") },
		);
		if (this.#cb.activationSets) {
			items.push({
				value: "roles-heading",
				label: t("overlaysModel.advisorScopes.roleSets", {
					file:
						this.#scope === "session"
							? !hasFiles
								? t("overlaysModel.advisorScopes.volatileSessionSettings")
								: "settings.yml"
							: this.#scope === "project"
								? ".omp/config.yml"
								: "config.yml",
				}),
				disabled: true,
			});
			for (const role of this.#cb.activationSets.getRoles()) {
				items.push({
					value: `role:${role.id}`,
					label: t("overlaysModel.advisorScopes.roleLabel", {
						id: sanitizeDisplayLine(role.id),
						label: sanitizeDisplayLine(role.label),
					}),
				});
			}
		}
		const list = new SelectList(items, this.#rows, getSelectListTheme(), {
			search: "always",
			activateOnSpace: false,
			wrapDescription: true,
			minPrimaryColumnWidth: sourceColumnWidth,
		});
		if (state) list.restoreNavigation(state);
		list.onSelectionChange = () => {
			this.#previewViewport.setTop(0);
			this.#cb.requestRender();
		};
		list.onSelect = item => this.#run(() => this.#select(item.value));
		list.onCancel = () => this.#cb.close();
		return list;
	}

	#preview(): string[] {
		const value = this.#list.getSelectedItem()?.value;
		if (value?.startsWith("role:"))
			return [
				t("overlaysModel.advisorScopes.roleScope", {
					role: sanitizeDisplayLine(value.slice(5)),
					scope: scopeLabel(this.#scope),
				}),
				t("overlaysModel.advisorScopes.editRoleHint"),
				t("overlaysModel.advisorScopes.setHint"),
				t("overlaysModel.advisorScopes.persistenceHint"),
			];
		const file = this.#selectedFile();
		if (this.#scope === "session" && !this.#files.some(file => file.scope === "session"))
			return [t("overlaysModel.advisorScopes.noSessionFiles")];
		if (!file)
			return [
				t("overlaysModel.advisorScopes.bulkScope", { scope: scopeLabel(this.#scope) }),
				t("overlaysModel.advisorScopes.fileSwitchesUnchanged"),
				t("overlaysModel.advisorScopes.previewHint"),
				t("overlaysModel.advisorScopes.fileControlsHint"),
			];
		return [
			sanitizeDisplayLine(shortenPath(file.path)),
			file.doc.enabled === false
				? t("overlaysModel.advisorScopes.fileDisabled")
				: t("overlaysModel.advisorScopes.fileEnabled"),
			"",
			...file.doc.advisors.map(
				advisor =>
					`${advisor.enabled === false ? t("overlaysModel.advisorScopes.advisorDisabled") : t("overlaysModel.advisorScopes.advisorEnabled")} ${sanitizeDisplayLine(advisor.name)}`,
			),
			...(file.doc.advisors.length === 0 ? [t("overlaysModel.advisorScopes.noExplicitAdvisors")] : []),
			...(file.doc.warnings ?? []).map(sanitizeDisplayLine),
		];
	}

	#run(operation: () => Promise<void>): void {
		if (this.#busy) return;
		this.#busy = true;
		void operation()
			.catch(error => {
				this.#cb.notify(
					t("overlaysModel.advisorScopes.error", {
						error: error instanceof Error ? error.message : String(error),
					}),
				);
			})
			.finally(() => {
				this.#busy = false;
				if (!this.#editor) this.#list = this.#buildList(this.#list.navigationState());
				this.#cb.requestRender();
			});
	}

	async #write(file: AdvisorConfigFile, doc: WatchdogConfigDoc, advisorEnabledOnly = false): Promise<void> {
		await this.#cb.saveFile(file.path, doc, advisorEnabledOnly ? { advisorField: "enabled" } : undefined);
		file.doc = await this.#cb.loadFile(file.path);
		this.#pendingApply = true;
	}

	async #toggle(): Promise<void> {
		const file = this.#selectedFile();
		if (!file) return;
		const doc = await this.#cb.loadFile(file.path);
		doc.enabled = doc.enabled === false ? undefined : false;
		await this.#write(file, doc);
		this.#list = this.#buildList(this.#list.navigationState());
		this.#cb.notify(t("overlaysModel.advisorScopes.savedFileState"));
	}

	async #openSelectedFile(): Promise<void> {
		const file = this.#selectedFile();
		if (!file || !this.#cb.openFile) return;
		await this.#cb.openFile(file.path);
		file.doc = await this.#cb.loadFile(file.path);
		this.#pendingApply = true;
	}

	async #select(value: string): Promise<void> {
		if (value === "close") {
			this.#cb.close();
			return;
		}
		if (value === "apply") {
			await this.#cb.apply();
			this.#pendingApply = false;
			return;
		}
		if (value.startsWith("role:")) {
			await this.#openActivationSet(value.slice(5), activationSetScope(this.#scope));
			return;
		}
		if (["enable", "disable", "invert"].includes(value)) {
			const scope = this.#scope;
			let changed = 0;
			for (const file of this.#files) {
				if (fileViewScope(file.scope) !== scope) continue;
				const doc = await this.#cb.loadFile(file.path);
				let fileChanges = 0;
				for (const advisor of doc.advisors) {
					const enabled = value === "disable" ? false : value === "enable" || advisor.enabled === false;
					if ((advisor.enabled !== false) === enabled) continue;
					advisor.enabled = enabled ? undefined : false;
					delete advisor.parkedCopy;
					fileChanges++;
				}
				if (fileChanges === 0) continue;
				await this.#write(file, doc, true);
				changed += fileChanges;
			}
			this.#list = this.#buildList(this.#list.navigationState());
			this.#cb.notify(
				changed > 0
					? t("overlaysModel.advisorScopes.savedBulk", { count: changed, scope: scopeLabel(scope) })
					: t("overlaysModel.advisorScopes.noBulkChanges", { scope: scopeLabel(scope) }),
			);
			return;
		}
		const file = this.#files.find(
			candidate => candidate.path === value && fileViewScope(candidate.scope) === this.#scope,
		);
		if (!file) return;
		const doc = await this.#cb.loadFile(file.path);
		this.#openFile(file, doc);
	}

	#openFile(file: AdvisorConfigFile, doc: WatchdogConfigDoc): void {
		const previous = this.navigationSnapshot();
		this.#editorEntries = {
			path: file.path,
			entries: doc.advisors.map(ref => ({ ref, base: structuredClone(ref) })),
		};
		if (doc.warnings?.length)
			(this.#cb.warn ?? this.#cb.notify)(`WATCHDOG.yml: ${sanitizeDisplayWarnings(doc.warnings).join("; ")}`);
		const editor = new AdvisorConfigOverlayComponent(
			this.#tui,
			{
				...this.#deps,
				effectiveRoster: [],
				filePath: file.path,
				getActivationNote: advisor => {
					const note = this.#cb.activationSets?.getOverrideNote({ ...advisor, sourceScope: file.scope });
					return note === undefined ? undefined : sanitizeDisplayLine(note);
				},
			},
			file.scope,
			doc,
			{
				...this.#cb,
				editActivationSet: this.#cb.activationSets
					? async () => {
							const source = this.#cb.activationSets!;
							await this.#openActivationSet(source.getActiveRole() ?? "default", source.getActiveScope());
						}
					: undefined,
				getSources: async () =>
					Promise.all(
						this.#files.map(async source => ({
							...source,
							doc: await this.#cb.loadFile(source.path),
						})),
					),
				copyAdvisor: async (advisor, targetPath) => {
					const target = this.#files.find(source => source.path === targetPath);
					if (!target || fileViewScope(target.scope) === fileViewScope(file.scope))
						throw new Error(t("overlaysModel.advisorScopes.copyDestinationMissing"));
					const doc = await this.#cb.loadFile(targetPath);
					const copy = cloneAdvisorConfig(advisor, doc.advisors);
					copy.enabled = false;
					copy.parkedCopy = true;
					doc.advisors.push(copy);
					await this.#write(target, doc);
					const draft = await this.#cb.loadFile(targetPath);
					const index = draft.advisors.findIndex(entry => entry.id === copy.id);
					if (index < 0) throw new Error(t("overlaysModel.advisorScopes.copyDestinationMissing"));
					return () => {
						this.#editor?.leaveMenu();
						this.#scope = fileViewScope(target.scope);
						this.#list = this.#buildList();
						this.#list.setSelectedValue(target.path);
						this.#openFile(target, draft);
						this.#editor?.renameCopy(index);
					};
				},
				openConfigFile: this.#cb.openFile
					? async () => {
							await this.#cb.openFile?.(file.path);
							this.#pendingApply = true;
						}
					: undefined,
				loadDoc: async () => {
					file.doc = await this.#cb.loadFile(file.path);
					return file.doc;
				},
				save: async (_scope, next) => {
					await this.#write(file, next);
				},
				apply: async () => {
					await this.#cb.apply();
					this.#pendingApply = false;
				},
				close: () => {
					const snapshot = this.navigationSnapshot();
					this.#editor?.leaveMenu();
					this.#editor = undefined;
					this.#list = this.#buildList(this.#list.navigationState());
					this.onNavigationVisit?.("advisor-scopes", snapshot);
					this.#cb.requestRender();
				},
			},
		);
		editor.onNavigationVisit = (page, snapshot) =>
			this.onNavigationVisit?.(page, {
				...this.navigationSnapshot(),
				editor,
				content: snapshot,
			} satisfies ScopeNavigationSnapshot);
		this.#editor = editor;
		this.onNavigationVisit?.(`advisor-file:${file.path}`, previous);
	}

	async #openActivationSet(role: string, scope: AdvisorActivationSetScope): Promise<void> {
		const source = this.#cb.activationSets;
		if (!source) return;
		const revision = ++this.#activationLoad;
		const parentEditor = this.#editor;
		const previous = this.navigationSnapshot();
		const state = await source.load(role, scope);
		if (revision !== this.#activationLoad || parentEditor !== this.#editor) return;
		this.#activationEditor = new AdvisorActivationSetOverlayComponent(role, scope, state, source, {
			notify: this.#cb.notify,
			requestRender: this.#cb.requestRender,
			saved: async assigned => {
				for (const identity of assigned) {
					if (identity.path !== this.#editorEntries?.path) continue;
					const original = this.#editorEntries.entries[identity.index];
					if (original && Bun.deepEquals(original.base, identity.before)) {
						original.ref.id = identity.id;
						original.base.id = identity.id;
					}
				}
				for (const file of this.#files) file.doc = await this.#cb.loadFile(file.path);
				if (assigned.length > 0) this.#pendingApply = true;
				this.#editor?.refreshActivationNotes(assigned.length > 0);
			},
			close: () => {
				const snapshot = this.navigationSnapshot();
				this.#activationEditor = undefined;
				this.#editor?.refreshActivationNotes();
				this.#list = this.#buildList(this.#list.navigationState());
				this.onNavigationVisit?.(this.#editor ? "advisor-file" : "advisor-scopes", snapshot);
				this.#cb.requestRender();
			},
		});
		this.onNavigationVisit?.(`advisor-role:${scope}:${role}`, previous);
		this.#cb.requestRender();
	}

	#title(colored = false): string {
		return (
			t("overlaysModel.advisorScopes.title", {
				state: this.#busy
					? t("overlaysModel.advisorScopes.savingSuffix")
					: this.#pendingApply
						? t("overlaysModel.advisorScopes.pendingApplySuffix")
						: "",
			}) + uiProvenanceSuffix("features", "advisor-scope-section", colored)
		);
	}

	render(width: number): readonly string[] {
		const child = this.#activationEditor ?? this.#editor;
		if (child) {
			const lines = child.render(width);
			if (!this.#historyNotice) return lines;
			// Both child frames end in footer then border. Replace the footer
			// without moving hit targets or covering the draft.
			const shown = lines.slice();
			shown[shown.length - 2] = row(theme.fg("warning", this.#historyNotice), width);
			return shown;
		}
		const hints = menuHintLines(
			t("overlaysModel.advisorScopes.terminalHint", {
				scope: this.#historyNotice ?? this.lockReason ?? t("overlaysModel.advisorScopes.scopeShortcuts"),
				editFile: this.#cb.openFile ? t("overlaysModel.advisorScopes.editFileSuffix") : "",
			}),
			Math.max(1, width - 4),
		);
		this.#rows = Math.max(10, (process.stdout.rows || 40) - 5 - hints.length);
		this.#split.setHeight(this.#rows);
		this.#split.setNarrowPane(this.#previewFocused ? "right" : "left");
		return this.#help.render(
			[
				topBorder(width, this.#title(true)),
				row(this.#scopeSection.render(width - 4, this.#scopeFocused), width),
				divider(width),
				...this.#split.render(width),
				divider(width),
				...hints.map(line => row(theme.fg("dim", line), width)),
				bottomBorder(width),
			],
			width,
		);
	}

	nativeSheet(cx: DescribeContext): boolean {
		if (this.#activationEditor) return this.#activationEditor.nativeSheet(cx);
		return this.#editor ? this.#editor.nativeSheet(cx) : cx.supports("picker");
	}

	describe(cx: DescribeContext): NativeNode {
		if (this.#activationEditor) return this.#activationEditor.describe(cx, this.#historyNotice);
		if (this.#editor) return this.#editor.describe(cx, this.#historyNotice);
		if (this.#help.open) return this.#help.describe();
		const preview = this.#preview().map(line => text(line, { wrap: "word" }));
		if (cx.supports("picker")) {
			const file = this.#selectedFile();
			return picker(
				{
					...selectListPicker(this.#list, { title: this.#title(), searchable: true }),
					...this.#scopeSection.pickerTabs(),
					subtitle: this.#historyNotice ?? this.lockReason,
					preview: "side",
					actions: [
						pickerAction("confirm", t("overlaysModel.advisorScopes.edit"), "enter", { primary: true }),
						...this.#scopeSection.pickerActions(),
						...(file ? [pickerAction("toggle", t("overlaysModel.advisorScopes.toggleFile"), "space")] : []),
						pickerAction("apply", t("overlaysModel.advisorScopes.apply"), "a"),
						...(file && this.#cb.openFile
							? [pickerAction("edit-file", t("overlaysModel.advisorScopes.editFile"), "ctrl+g")]
							: []),
						{ ...CLOSE_ACTION, label: t("overlaysModel.advisorScopes.close") },
					],
				},
				preview,
			);
		}
		return overlayCard("omp.overlay.advisor-scopes", this.#title(), [
			this.#scopeSection.describe(),
			node("rule"),
			node("row", { gap: "md" }, [this.#list, node("col", undefined, preview)]),
		]);
	}

	handleInput(data: string): void {
		if (this.#historyNotice && !data.startsWith("\x1b[<")) this.onMenuHistoryBlocked(undefined);
		if (this.#activationEditor) {
			this.#activationEditor.handleInput(data);
			return;
		}
		if (this.#editor) {
			this.#editor.handleInput(data);
			return;
		}
		if (this.#busy) return;
		if (matchesKey(data, "escape") && !this.#list.filterFocused && !this.#help.open) {
			this.#cb.close();
			return;
		}
		if (data.startsWith("\x1b[<") && !this.#help.open) {
			routeSgrMouseInput(data, event => {
				if (event.row === 1 && event.leftClick) {
					this.#scopeSection.handleClick(event.col);
					return;
				}
				const local = this.#split.locate(event.row - 3, event.col);
				if (local?.pane === "right") {
					if (event.wheel !== null) this.#previewViewport.scroll(event.wheel);
					this.#cb.requestRender();
					return;
				}
				if (!local) return;
				this.#scopeFocused = false;
				const index = this.#list.hitTest(local.line);
				if (index !== undefined && event.motion) {
					const item = this.#list.pickerView().items[index];
					if (item && !item.disabled && item.value !== this.#list.getSelectedItem()?.value) {
						this.#list.setSelectedValue(item.value);
						this.#previewViewport.setTop(0);
					}
				}
				this.#list.routeMouse(event, local.line, local.col);
				this.#cb.requestRender();
			});
			return;
		}
		if (this.#list.filterFocused) {
			this.#keys.reset();
			this.#list.handleInput(data);
			return;
		}
		if (this.#help.handleInput(data)) {
			this.#keys.reset();
			this.#cb.requestRender();
			return;
		}
		if (this.#scopeSection.handleInput(data)) return;
		const action = this.#keys.read(data);
		if (action === "pending") return;
		if (action?.kind === "cancel") {
			this.#cb.close();
			return;
		}
		if (this.#scopeFocused) {
			if (this.#scopeSection.handleNavigation(action, this.#scopeFocused)) return;
			if (
				(action?.kind === "move" && action.delta > 0) ||
				action?.kind === "confirm" ||
				action?.kind === "context"
			) {
				this.#scopeFocused = false;
				this.#cb.requestRender();
			} else if (action?.kind === "search") {
				this.#scopeFocused = false;
				this.#list.handleNavigation(action);
			}
			return;
		}
		if (
			!this.#previewFocused &&
			action?.kind === "move" &&
			action.delta < 0 &&
			this.#list.getSelectedItem()?.value === this.#list.pickerView().items.find(item => !item.disabled)?.value
		) {
			this.#scopeFocused = true;
			this.#cb.requestRender();
			return;
		}
		if (!action && this.#cb.openFile && matchesKey(data, "ctrl+g")) {
			this.#run(() => this.#openSelectedFile());
			return;
		}
		if (action?.kind === "horizontal" || action?.kind === "context") {
			this.#previewFocused = action.kind === "horizontal" ? action.delta > 0 : !this.#previewFocused;
			this.#cb.requestRender();
			return;
		}
		if (action?.kind === "search") this.#previewFocused = false;
		if (this.#previewFocused && action && this.#scrollPreview(action)) return;
		if (action?.kind === "toggle") this.#run(() => this.#toggle());
		else if (data === "a") this.#run(() => this.#select("apply"));
		else if (action) this.#list.handleNavigation(action);
		else this.#list.handleInput(data);
	}

	#scrollPreview(action: MenuNavAction): boolean {
		switch (action.kind) {
			case "move":
			case "scroll":
				this.#previewViewport.scroll(action.delta);
				break;
			case "halfPage":
				this.#previewViewport.scroll(action.delta * Math.max(1, Math.floor(this.#rows / 2)));
				break;
			case "page":
				this.#previewViewport.scroll(action.delta * this.#rows);
				break;
			case "boundary":
				this.#previewViewport.setTop(action.edge === "first" ? 0 : Number.MAX_SAFE_INTEGER);
				break;
			default:
				return false;
		}
		this.#cb.requestRender();
		return true;
	}

	handleNativeEvent(event: NativeUiEvent): void {
		this.onMenuHistoryBlocked(undefined);
		if (this.#scopeSection.handleNativeEvent(event)) return;
		if (this.#activationEditor) {
			this.#activationEditor.handleNativeEvent(event);
			return;
		}
		if (this.#editor) {
			this.#editor.handleNativeEvent(event);
			return;
		}
		if (this.#busy || this.#help.open) return;
		const picked = pickerEvent(event);
		if (picked) this.#scopeFocused = false;
		if (picked?.kind === "action") {
			if (picked.act === "toggle") this.#run(() => this.#toggle());
			else if (picked.act === "apply") this.#run(() => this.#select("apply"));
			else if (picked.act === "edit-file" && this.#cb.openFile) this.#run(() => this.#openSelectedFile());
			else routeSelectListPicker(this.#list, event);
		} else if (picked) routeSelectListPicker(this.#list, event);
		else this.#list.handleNativeEvent(event);
		this.#cb.requestRender();
	}

	menuHistoryBlockedReason(snapshot: unknown): string | undefined {
		if (!this.isLocked) return undefined;
		if (this.#busy) return this.lockReason;
		if (this.#activationEditor) return t("overlaysModel.advisorScopes.historyFinishEditor");
		if (!this.#editor) return this.lockReason;
		const state =
			typeof snapshot === "object" && snapshot !== null && "list" in snapshot
				? (snapshot as ScopeNavigationSnapshot)
				: undefined;
		const sameFile = state?.editor === this.#editor && !state.activationEditor;
		const reason = this.#editor.menuHistoryBlockedReason(sameFile ? state.content : undefined);
		if (reason) return reason;
		if (state?.scope !== this.#scope) return t("overlaysModel.advisorScopes.historyScope");
		if (!sameFile && (state.editor || state.activationEditor))
			return t("overlaysModel.advisorScopes.historyFinishEditor");
		return undefined;
	}

	onMenuHistoryBlocked(reason: string | undefined): void {
		if (this.#historyNotice === reason) return;
		this.#historyNotice = reason;
		this.#cb.requestRender();
	}

	get blocksMenuHistory(): boolean {
		return (
			this.#busy || this.#activationEditor?.blocksMenuHistory === true || this.#editor?.blocksMenuHistory === true
		);
	}
	leaveMenu(): void {
		this.#historyNotice = undefined;
		this.#keys.reset();
		this.#activationLoad++;
		this.#editor?.leaveMenu();
		this.#activationEditor?.leaveMenu();
	}
	navigationSnapshot(): ScopeNavigationSnapshot {
		return {
			list: this.#list.navigationState(),
			previewTop: this.#previewViewport.top,
			scope: this.#scope,
			scopeFocused: this.#scopeFocused,
			previewFocused: this.#previewFocused,
			editor: this.#editor,
			content: this.#editor?.navigationSnapshot(),
			activationEditor: this.#activationEditor,
			activationContent: this.#activationEditor?.navigationSnapshot(),
			editorEntries: this.#editorEntries,
		};
	}
	restoreNavigation(snapshot: unknown): void {
		if (!snapshot || typeof snapshot !== "object" || !("list" in snapshot)) return;
		this.#historyNotice = undefined;
		const state = snapshot as ScopeNavigationSnapshot;
		this.#scope = state.scope;
		this.#scopeFocused = state.scopeFocused;
		this.#list = this.#buildList(state.list);
		this.#previewViewport.setTop(state.previewTop);
		this.#previewFocused = state.previewFocused;
		this.#editor = state.editor;
		if (this.#editor) this.#editor.restoreNavigation(state.content);
		this.#activationEditor = state.activationEditor;
		if (this.#activationEditor) this.#activationEditor.restoreNavigation(state.activationContent);
		this.#editorEntries = state.editorEntries;
		this.#keys.reset();
	}

	dispose(): void {
		this.#activationLoad++;
		this.#editor?.dispose();
	}
}
