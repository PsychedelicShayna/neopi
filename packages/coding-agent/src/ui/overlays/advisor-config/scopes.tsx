/** @jsxImportSource @oh-my-pi/pi-tui */
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	computed,
	createRoot,
	getOwner,
	runWithOwner,
	type JSXNode,
	type KeyEvent,
	nativeSupports,
	onCleanup,
	signal,
} from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { type AdvisorConfig, fileViewScope, type WatchdogConfigDoc } from "../../../advisor/advisor-config-types";
import { SETTINGS_FILE_SCOPES, type SettingsFileScope } from "../../../config/settings-defs";
import { sanitizeDisplaySingleLine as clean } from "../../../extensibility/inventory/display-text";
import type { AdvisorActivationSetScope } from "../../../modes/view-model/overlays/advisor-activation-sets";
import type { AdvisorConfigFile, AdvisorScopeCallbacks } from "../../../modes/view-model/overlays/advisor-scopes";
import type { AuthorTarget } from "../../../modes/view-model/overlays/author-generation";
import { parseThinkingLevel } from "../../../thinking/levels";
import { shortenPath } from "../../../utils/render-utils";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { MenuSearchField } from "../../keys/menu-search-field";
import { menuMove } from "../pickers/menu";
import { closeAction, pickerAction } from "../pickers/select-sheet";
import { AdvisorConfigOverlay, type AdvisorDraftState, type AdvisorNavigation } from "./advisor-config";
import type { AdvisorConfigDeps } from "./model";
import { ActivationDraft, AdvisorWorkspace, trackAdvisorIdentities } from "./workspace";

export interface AdvisorScopeState {
	scope: SettingsFileScope;
	selected?: string;
	filter: ReturnType<MenuSearchField["navigationSnapshot"]>;
	offset: number;
	pane: "list" | "tabs" | "preview";
	pendingApply: boolean;
	editor?: { path: string; draft: AdvisorDraftState };
}
interface Props {
	aside?(): boolean;
	initial?: AdvisorScopeState;
	onVisit?(previous: AdvisorScopeState, page: string): void;
	onLeave?(current: AdvisorScopeState): void;
	bindBlocked?(blocked: () => boolean): void;
	deps: AdvisorConfigDeps;
	files: AdvisorConfigFile[];
	callbacks: AdvisorScopeCallbacks;
	focus(): void;
}

type Row = TspPickerItem & { label: string; detail?: string };
const tabs = SETTINGS_FILE_SCOPES.map(id => ({
	id,
	label: id === "global" ? "User" : id === "project" ? "Project" : "Session",
}));
const fileRow = (file: AdvisorConfigFile): Row => ({
	id: file.path,
	label: (file.doc.enabled === false ? "○ " : "● ") + file.scope,
	detail: clean(shortenPath(file.path)),
});

/** One exact-file editor stays mounted in its own reactive root while a nested selection is open. */
export function AdvisorScopes({
	deps,
	files,
	callbacks: host,
	focus,
	initial,
	onVisit,
	onLeave,
	bindBlocked,
	aside,
}: Props): JSXNode {
	const owner = getOwner();
	const workspace = new AdvisorWorkspace(files, host);
	const source = host.activationSets;
	const revision = signal(0);
	const touch = () => revision.update(n => n + 1);
	const keys = new MenuKeyReader();
	let filter = new MenuSearchField();
	let scope: SettingsFileScope = "global";
	let pane: "list" | "tabs" | "preview" = "list";
	let selected: string | undefined;
	let offset = 0;
	let help = false;
	let busy = false;
	let disposed = false;
	let editor:
		| {
				node: JSXNode;
				dispose(): void;
				file: AdvisorConfigFile;
				draft: WatchdogConfigDoc;
				patch: ReturnType<typeof trackAdvisorIdentities>;
		  }
		| undefined;
	let navigation: AdvisorNavigation | undefined;
	const snapshot = (draft = navigation?.snapshot()): AdvisorScopeState => ({
		scope,
		selected,
		filter: filter.navigationSnapshot(),
		offset,
		pane,
		pendingApply: workspace.pendingApply,
		editor: editor && draft ? { path: editor.file.path, draft } : undefined,
	});
	let role: { name: string; scope: AdvisorActivationSetScope; draft: ActivationDraft } | undefined;
	let copying: AdvisorConfig | undefined;
	let author:
		| {
				bases: { path: string; config: AdvisorConfig }[];
				picked: Set<number>;
				target: AuthorTarget;
				comment: string;
				accept(advisor: AdvisorConfig): void;
				controller?: AbortController;
		  }
		| undefined;
	let returnTo: { selected?: string; filter: MenuSearchField; offset: number } | undefined;
	const nested = () => !!(role || copying || author);
	const reset = () => {
		keys.reset();
		filter = new MenuSearchField();
		selected = undefined;
		offset = 0;
		pane = "list";
		help = false;
	};
	const enter = () => {
		returnTo = { selected, filter, offset };
		reset();
		touch();
		queueMicrotask(focus);
	};
	const leave = () => {
		role = undefined;
		copying = undefined;
		author = undefined;
		reset();
		if (returnTo) ({ selected, filter, offset } = returnTo);
		returnTo = undefined;
		touch();
		queueMicrotask(focus);
	};
	bindBlocked?.(() => busy || nested() || !!navigation?.blocked());
	onCleanup(() => {
		onLeave?.(snapshot());
		disposed = true;
		author?.controller?.abort();
		editor?.dispose();
	});
	const check = () => {
		if (disposed) throw new Error("Advisor menu closed");
		host.assertTarget();
	};
	const run = (operation: () => Promise<void>) => {
		if (busy || disposed) return;
		busy = true;
		touch();
		void Promise.resolve()
			.then(() => {
				check();
				return operation();
			})
			.catch(error => {
				if (!disposed && !author?.controller?.signal.aborted) (host.warn ?? host.notify)(String(error));
			})
			.finally(() => {
				busy = false;
				if (!disposed) touch();
			});
	};
	const refresh = async () => {
		const docs = await Promise.all(files.map(file => host.loadFile(file.path)));
		check();
		files.forEach((file, index) => {
			file.doc = docs[index]!;
		});
		touch();
	};
	const apply = async () => {
		check();
		await workspace.apply();
		await refresh();
	};
	const openRole = async (name: string, layer: AdvisorActivationSetScope) => {
		if (!source) return;
		const state = await source.load(name, layer);
		check();
		role = { name, scope: layer, draft: new ActivationDraft(state) };
		enter();
	};
	const closeEditor = () => {
		editor?.dispose();
		editor = undefined;
		navigation = undefined;
		touch();
		queueMicrotask(focus);
	};
	const openEditor = (
		file: AdvisorConfigFile,
		draft: WatchdogConfigDoc,
		renameIndex?: number,
		saved?: AdvisorDraftState,
	) => {
		check();
		editor?.dispose();

		editor = runWithOwner(owner, () =>
			createRoot(dispose => ({
				dispose,
				file,
				draft,
				node: AdvisorConfigOverlay({
					initial: saved,
					bindNavigation: nav => {
						navigation = nav;
					},
					onVisit: (previous, page) => onVisit?.(snapshot(previous), file.path + ":" + page),
					deps: {
						...deps,
						getActivationNote: advisor => source?.getOverrideNote({ ...advisor, sourceScope: file.scope }),
					},
					scope: file.scope,
					filePath: clean(shortenPath(file.path)),
					doc: draft,
					renameIndex,
					callbacks: {
						...host,
						close: closeEditor,
						hasPendingApply: () => workspace.pendingApply,
						apply: async () => {
							if (!workspace.pendingApply) return host.notify(t("overlaysModel.advisorConfig.nothingToApply"));
							await apply();
						},
						save: async (_, doc) => {
							check();
							try {
								await workspace.persist(file, doc);
							} catch (error) {
								if (!disposed) closeEditor();
								throw error;
							}
							check();
							await host.refreshRoster?.();
							check();
						},
						openConfigFile:
							host.openFile &&
							(async () => {
								check();
								await host.openFile!(file.path);
								await Promise.all([refresh(), host.refreshRoster?.()]);
								workspace.pendingApply = true;
								openEditor(file, await host.loadFile(file.path));
							}),
						copyAdvisor: advisor => {
							copying = advisor;
							enter();
						},
						editActivationSet:
							source &&
							(() => run(() => openRole(source.getActiveRole() ?? "default", source.getActiveScope()))),
						generate: accept =>
							run(async () => {
								await refresh();
								const bases = files.flatMap(item =>
									(item === file ? draft : item.doc).advisors.map(config => ({ path: item.path, config })),
								);
								author = { bases, picked: new Set(), target: { kind: "role" }, comment: "", accept };
								enter();
							}),
					},
				}),
				patch: trackAdvisorIdentities(file.path, draft),
			})),
		);
		touch();
		queueMicrotask(focus);
	};
	if (initial) {
		({ scope, selected, offset, pane } = initial);
		filter.restoreNavigation(initial.filter);
		workspace.pendingApply = initial.pendingApply;
		const saved = initial.editor;
		const file = saved && workspace.inScope(scope).find(item => item.path === saved.path);
		if (saved && file) openEditor(file, saved.draft.docOwner, undefined, saved.draft);
	}
	const rows = computed((): Row[] => {
		revision();
		let items: Row[] = [];
		if (copying) items = files.filter(file => fileViewScope(file.scope) !== scope).map(fileRow);
		else if (role) {
			const { draft } = role;
			const represented = new Set<string>();
			for (const entry of draft.state.entries) {
				const marked = draft.selected(entry);
				if (!marked && !entry.visible) continue;
				if (entry.advisor.id) represented.add(entry.advisor.id);
				const flags = [
					entry.scope,
					!entry.visible && "outside scope",
					!entry.fileEnabled && "file disabled",
					entry.unavailableReason,
					!entry.advisor.id && "ID assigned on save",
					(draft.ids === null ? "file flag: " : "overrides flag: ") +
						(entry.advisor.enabled === false ? "off" : "on"),
				];
				items.push({
					id: "entry:" + entry.key,
					label: (marked ? "[x] " : "[ ] ") + clean(entry.advisor.name),
					detail: clean(flags.filter(Boolean).join(" · ")),
					disabled: (!marked && !!entry.unavailableReason) || undefined,
				});
			}
			for (const id of draft.ids ?? [])
				if (!represented.has(id))
					items.push({ id: "missing:" + id, label: "Remove missing advisor: " + clean(id) });
			items.push(
				{ id: "create", label: "Create empty set" },
				{ id: "clear", label: "Clear override" },
				{ id: "save", label: "Save role set", disabled: draft.dirty ? undefined : true },
				{ id: "back", label: "Back" },
			);
		} else if (author) {
			const panel = author;
			items = panel.bases.map(({ path, config }, i) => ({
				id: "base:" + i,
				label: (panel.picked.has(i) ? "[x] " : "[ ] ") + clean(config.name),
				detail: clean(shortenPath(path)),
			}));
			items.push(
				{ id: "comment", label: "Edit instructions", detail: clean(panel.comment) },
				{ id: "role", label: "Use Author role" },
			);
			if (host.author.memory.get("advisor")) items.push({ id: "last", label: "Reuse last one-run override" });
			items.push({
				id: "run",
				label: "Generate draft",
				disabled: panel.picked.size ? undefined : "Select a reference",
			});
			for (const model of host.author.models()) {
				const selector = host.author.formatSelector?.(model) ?? model.provider + "/" + model.id;
				for (const effort of ["auto", ...getSupportedEfforts(model)])
					items.push({ id: "once:" + effort + ":" + selector, label: selector, detail: effort });
			}
		} else {
			items = workspace.inScope(scope).map(fileRow);
			if (items.length)
				items.push(
					{ id: "disable", label: t("overlaysModel.advisorScopes.disableAll") },
					{ id: "enable", label: t("overlaysModel.advisorScopes.enableAll") },
					{ id: "invert", label: t("overlaysModel.advisorScopes.invert") },
				);
			else items.push({ id: "unavailable", label: t("overlaysModel.advisorScopes.noSessionFiles"), disabled: true });
			items.push(
				{ id: "apply", label: t("overlaysModel.advisorScopes.applySaved") },
				{ id: "close", label: t("overlaysModel.advisorScopes.close") },
			);
			for (const item of source?.getRoles() ?? [])
				items.push({
					id: "role:" + item.id,
					label: clean(item.label),
					detail:
						clean(item.id) +
						" · " +
						(scope === "project"
							? ".omp"
							: scope === "session" && !workspace.inScope(scope).length
								? "volatile session"
								: scope),
				});
		}
		const query = filter.query;
		if (!query) return items;
		const regex = compileMenuRegex(query)?.regex;
		return items.filter(item => {
			const text = item.label + " " + (item.detail ?? "");
			return regex ? regex.test(text) : text.toLowerCase().includes(query.toLowerCase());
		});
	});
	const current = () => rows().find(row => row.id === selected && !row.disabled) ?? rows().find(row => !row.disabled);
	const select = (id: string) => {
		if (busy || !rows().some(row => row.id === id && !row.disabled)) return;
		if (selected !== id) offset = 0;
		selected = id;
		touch();
	};
	const back = () => {
		if (help) help = false;
		else if (filter.back()) keys.reset();
		else if (role?.draft.dirty && !role.draft.discardArmed) role.draft.discardArmed = true;
		else if (nested()) leave();
		else host.close();
		touch();
	};
	const pick = (id: string) => {
		if (busy || help || !rows().some(row => row.id === id && !row.disabled)) return;
		select(id);
		filter.acceptPreview();
		if (id === "back" || id === "close") return back();
		if (role && source) {
			const active = role;
			if (id !== "save") {
				active.draft.change(id);
				touch();
				return;
			}
			run(async () => {
				const assigned = await source.save(active.name, active.scope, active.draft.selection());
				check();
				editor?.patch(assigned);
				workspace.pendingApply = true;
				await refresh();
				const state = await source.load(active.name, active.scope);
				check();
				active.draft = new ActivationDraft(state);
				host.notify("Saved role set: " + active.name);
			});
		} else if (copying && editor) {
			const from = editor.file,
				advisor = copying;
			run(async () => {
				const { file, draft, index } = await workspace.copy(from, advisor, id);
				check();
				leave();
				reset();
				scope = fileViewScope(file.scope);
				selected = file.path;
				openEditor(file, draft, index);
			});
		} else if (author) {
			const panel = author;
			if (id.startsWith("base:")) {
				const index = Number(id.slice(5));
				if (!panel.picked.delete(index)) panel.picked.add(index);
			} else if (id === "role") panel.target = { kind: "role" };
			else if (id === "last") panel.target = host.author.memory.get("advisor") ?? { kind: "role" };
			else if (id.startsWith("once:")) {
				const end = id.indexOf(":", 5);
				const effort = id.slice(5, end);
				panel.target = { kind: "once", selector: id.slice(end + 1), effort: parseThinkingLevel(effort) ?? "auto" };
			} else if (id === "comment")
				run(async () => {
					const text = await deps.externalEditor?.(panel.comment);
					if (text == null) return host.notify("Set VISUAL or EDITOR to edit instructions.");
					panel.comment = text;
				});
			else if (id === "run")
				run(async () => {
					const controller = new AbortController();
					panel.controller = controller;
					const bases = panel.bases.filter((_, index) => panel.picked.has(index)).map(item => item.config);
					const result = await host.generateAdvisor(bases, panel.comment, controller.signal, panel.target);
					if (controller.signal.aborted) return;
					check();
					if (panel.target.kind === "once") host.author.memory.remember("advisor", panel.target);
					leave();
					panel.accept(result);
				});
			touch();
		} else if (id === "apply") run(apply);
		else if (id.startsWith("role:"))
			run(() =>
				openRole(id.slice(5), scope === "global" ? "user" : scope === "project" ? "project-omp" : "session"),
			);
		else if (id === "enable" || id === "disable" || id === "invert")
			run(async () => {
				const count = await workspace.bulk(scope, id);
				host.notify("Changed " + count + " advisor flags in " + scope);
			});
		else {
			const file = workspace.inScope(scope).find(item => item.path === id);
			if (file)
				run(async () => {
					const draft = await host.loadFile(file.path);
					check();
					onVisit?.(snapshot(), file.path + ":list");
					openEditor(file, draft);
				});
		}
	};
	const preview = (): string[] => {
		revision();
		if (help)
			return [
				"Ctrl+S / Ctrl+Shift+S: change scope",
				"Tab: list or preview",
				"Space: toggle file",
				"Ctrl+G: open exact file",
				"/: filter",
				"a: apply saved files",
				"Esc: back",
			];
		const id = current()?.id;
		if (role) {
			const { draft, name, scope: layer } = role;
			const entry = draft.state.entries.find(item => "entry:" + item.key === id);
			return [
				layer + " · " + name,
				draft.ids === null ? "No role set" : "Role set replaces enabled flags",
				draft.state.inherited ? "Inherited: " + draft.state.source : draft.state.source,
				draft.state.globalEnabled ? "Advisors enabled" : "Advisors disabled globally",
				draft.state.effectiveNote ?? "",
				entry?.path ?? "",
				entry?.advisor.id ?? "",
				draft.discardArmed ? "Esc again to discard changes" : draft.dirty ? "Unsaved changes" : "",
			];
		}
		if (author) {
			const route = host.author.preview(author.target);
			return [
				editor?.file.path ?? "",
				route ? route.selector + " · " + route.effort : "No available author route",
				author.comment,
				"Ctrl+C cancels generation. The result stays a draft until Save.",
			];
		}
		const file = files.find(item => item.path === id);
		if (!file) return [current()?.label ?? "", t("overlaysModel.advisorScopes.fileSwitchesUnchanged")];
		return [
			file.path,
			file.doc.enabled === false ? "File disabled" : "File enabled",
			...file.doc.advisors.map(item => (item.enabled === false ? "○ " : "● ") + item.name),
			...(file.doc.warnings ?? []),
		];
	};
	const changeScope = (next: string | undefined) => {
		if (busy || help || nested() || editor || filter.focused) return;
		const tab = tabs.find(item => item.id === next);
		if (!tab || tab.id === scope) return;
		const tabsFocused = pane === "tabs";
		scope = tab.id;
		reset();
		if (tabsFocused) pane = "tabs";
		touch();
	};
	const cycle = (delta: number) =>
		changeScope(tabs[(SETTINGS_FILE_SCOPES.indexOf(scope) + delta + tabs.length) % tabs.length]?.id);
	const fileAction = (open: boolean) => {
		if (nested() || help || filter.focused) return;
		const file = workspace.inScope(scope).find(item => item.path === current()?.id);
		if (!file) return;
		run(async () => {
			if (!open) return workspace.toggle(file);
			if (!host.openFile) return;
			await host.openFile(file.path);
			await Promise.all([refresh(), host.refreshRoster?.()]);
			workspace.pendingApply = true;
		});
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (busy) {
			if (key.id === "ctrl+c") author?.controller?.abort();
			return true;
		}
		if (filter.handle(key)) {
			keys.reset();
			touch();
			return true;
		}
		if (key.id === "?" || help) {
			if (key.id === "?" || key.id === "escape") help = !help;
			touch();
			return true;
		}
		if (key.id === "ctrl+s" || key.id === "ctrl+shift+s") {
			cycle(key.id === "ctrl+s" ? 1 : -1);
			return true;
		}
		if (key.id === "ctrl+g") {
			fileAction(true);
			return true;
		}
		if (key.id === "a" && !nested()) {
			run(apply);
			return true;
		}
		const action = keys.read(key);
		if (!action) return false;
		if (action === "pending") return true;
		const list = rows(),
			id = current()?.id,
			at = list.findIndex(row => row.id === id);
		if (action.kind === "cancel") back();
		else if (action.kind === "search") {
			pane = "list";
			filter.focus();
		} else if (action.kind === "context") pane = pane === "list" ? "preview" : "list";
		else if (action.kind === "horizontal") {
			if (pane === "tabs") cycle(action.delta);
			else pane = action.delta > 0 ? "preview" : "list";
		} else if (action.kind === "confirm" || action.kind === "toggle") {
			if (pane === "tabs") pane = "list";
			else if (id && (action.kind === "confirm" || nested())) pick(id);
			else fileAction(false);
		} else {
			const count = pane === "preview" ? preview().length : list.length;
			const delta =
				action.kind === "boundary"
					? action.edge === "first"
						? -count
						: count
					: action.delta * (action.kind === "page" ? 10 : action.kind === "halfPage" ? 5 : 1);
			if (pane === "preview") offset = Math.max(0, Math.min(count - 1, offset + delta));
			else if (pane === "tabs") pane = "list";
			else if (!nested() && at === 0 && delta === -1) pane = "tabs";
			else {
				const next = list[menuMove(count, at, delta, i => !!list[i]?.disabled)];
				if (next) select(next.id);
			}
		}
		touch();
		return true;
	};
	const picker = (
		<picker
			title={() => {
				revision();
				return role
					? "Advisor role · " + clean(role.name)
					: author
						? "Generate advisor"
						: copying
							? "Copy to another scope"
							: "Advisors · " + scope;
			}}
			subtitle={() => {
				revision();
				return busy ? "Working…" : workspace.pendingApply ? "Saved changes pending Apply" : "";
			}}
			size="screen"
			layout="rows"
			preview="side"
			tabs={() => {
				revision();
				return nested() ? undefined : tabs;
			}}
			tab={() => {
				revision();
				return nested() ? undefined : scope;
			}}
			focus={() => {
				revision();
				return pane;
			}}
			query={() => {
				revision();
				return filter.focused || filter.value ? filter.value : null;
			}}
			cursor={() => {
				revision();
				return filter.cursor;
			}}
			items={rows}
			selected={() => current()?.id ?? null}
			onKey={onKey}
			actions={() => {
				revision();
				return [
					pickerAction("confirm", "Select", "enter"),
					...(!nested()
						? [
								pickerAction("nextScope", "Scope", "ctrl+s"),
								pickerAction("toggle", "Toggle", "space"),
								pickerAction("apply", "Apply", "a"),
							]
						: []),
					closeAction("Back"),
				];
			}}
			onSelect={select}
			onActivate={pick}
			onAction={(act, event) => {
				if (busy) return;
				if (act === "close" || act === "cancel") back();
				else if (act === "tab") changeScope(event.value);
				else if (act === "nextScope") cycle(1);
				else if (act === "prevScope") cycle(-1);
				else if (act === "toggle") fileAction(false);
				else if (act === "save" && role) pick("save");
				else if (act === "apply" && !nested()) pick("apply");
				else if (act === "confirm") {
					const id = current()?.id;
					if (id) pick(id);
				}
			}}
		>
			{() =>
				preview()
					.slice(offset)
					.map((line, i) => <text key={String(i)} text={clean(line)} wrap="word" />)
			}
		</picker>
	);
	// A lone prefs child is projected into Tern's session layer. Keep the page wrapper
	// on terminals without aside; the roster picker always owns the whole screen.
	const content = () => {
		revision();
		return editor && !nested() ? editor.node : picker;
	};
	const page = <col grow={1}>{content}</col>;
	return () => (aside?.() && nativeSupports("prefs") ? content() : page);
}
