/** @jsxImportSource @oh-my-pi/pi-tui */
import { getSupportedThinkingLevels } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Model } from "@oh-my-pi/pi-ai";
import { computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { Checklist, type ChecklistItem } from "@oh-my-pi/pi-tui/components/checklist";
import { kbdOf } from "../ui/keys/hints";
import { getKeybindings } from "../config/keybindings/keybindings";
import { appFollowUpKeys, matchesAnyKey, matchesAppInterrupt } from "../config/keybindings/matchers";
import { sanitizeDisplaySingleLine } from "../extensibility/inventory/display-text";
import { buildBrowserItems, type ModelBrowserSource, sortModelItems } from "./view-model/overlays/model-browser";
import type { DialogVim } from "../ui/composer/vim-editor";
import { HookEditor } from "../ui/overlays/panels/hook-dialogs";
import { ModelBrowserState } from "../ui/overlays/pickers/model-browser-state";
import { modelPreview } from "../ui/overlays/pickers/model-browser";
import { closeAction, pickerAction, SelectSheet, type SheetNavigation } from "../ui/overlays/pickers/select-sheet";
import { uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { isSpawnName, parseSpawnContextCap, type AgentLauncher, type SpawnDraft } from "../neopi/agent-launcher";
import { formatSpawnType } from "../neopi/spawn-spec";

interface SpawnScreenDeps {
	launcher: AgentLauncher;
	getAvailableModels: () => readonly Model[];
	browserSource: ModelBrowserSource;
	workspace: string;
	externalEditor: (text: string) => Promise<string | null>;
	focus: () => void;
	vim: () => DialogVim | undefined;
	done: (draft: SpawnDraft | undefined) => void;
}

function item(value: string, label: string, description?: string): ChecklistItem {
	return {
		value,
		label: sanitizeDisplaySingleLine(label),
		description: description === undefined ? undefined : sanitizeDisplaySingleLine(description),
	};
}

/** One draft and one launch surface. Opening a picker never commits an unrelated field. */

export class SpawnScreen {
	readonly #page = signal<() => JSXNode>(() => this.#root());
	readonly #notice = signal("");
	readonly #revision = signal(0);
	#navigation?: SheetNavigation;
	#editing = false;
	#finished = false;
	#draft: SpawnDraft;
	#defaults: SpawnDraft;
	#tools: Checklist;
	constructor(private readonly deps: SpawnScreenDeps) {
		const first = deps.launcher.presets[0];
		if (!first) throw new Error("No agent types are available.");
		this.#defaults = deps.launcher.resolveSpec(formatSpawnType(first.type));
		this.#draft = { ...this.#defaults };
		this.#tools = this.#buildTools();
	}
	get blocksMenuHistory(): boolean {
		return this.#editing;
	}
	view(): JSXNode {
		return (
			<col grow={1}>
				{() => this.#page()()}
				{() => (this.#notice() ? <text spans={[{ s: "warning", t: this.#notice() }]} /> : null)}
			</col>
		);
	}
	#open(page: () => JSXNode, editing = false): void {
		this.#notice.set("");
		this.#editing = editing;
		this.#page.set(page);
		this.deps.focus();
	}
	#refresh(): void {
		this.#revision.set(this.#revision.peek() + 1);
	}
	#interrupt = (key: KeyEvent): boolean => {
		if (key.text || !matchesAppInterrupt(key)) return false;
		this.#finish();
		return true;
	};
	#attempt(work: () => void): void {
		if (this.#finished) return;
		try {
			this.#notice.set("");
			work();
		} catch (error) {
			this.#notice.set(sanitizeDisplaySingleLine(error instanceof Error ? error.message : String(error)));
		}
	}
	#root(initial?: string): JSXNode {
		return (
			<SelectSheet
				title={`Spawn agent${uiProvenanceSuffix("features", "spawn-screen")}`}
				subtitle={this.deps.workspace}
				term={{ head: [this.deps.workspace], maxRows: 12 }}
				searchable
				navigation={initial ? undefined : this.#navigation}
				initial={initial}
				onLeave={nav => {
					this.#navigation = nav;
				}}
				items={() => {
					this.#revision();
					return this.#items().map(pickerRow);
				}}
				current={() => {
					this.#revision();
					return this.#tools.current;
				}}
				noun="settings and tools"
				extraAction={{
					button: pickerAction("launch", "Launch", kbdOf(appFollowUpKeys()[0]!), { primary: true }),
					run: () => this.#launch(),
				}}
				onKey={(key, id, filtering) => {
					if (this.#interrupt(key)) return true;
					if (filtering || key.kind === "release") return false;
					if (matchesAnyKey(key, appFollowUpKeys())) this.#launch();
					else if (id?.startsWith("item:") && getKeybindings().matches(key, "tui.select.toggle"))
						this.#activate(id);
					else return false;
					return true;
				}}
				onPick={id => this.#attempt(() => this.#activate(id))}
				onCancel={() => this.#finish()}
			/>
		);
	}
	navigationSnapshot() {
		return {
			draft: {
				...this.#draft,
				tools: this.#draft.tools?.slice(),
				delegation: this.#draft.delegation === "*" ? "*" : this.#draft.delegation?.slice(),
			},
			list: this.#navigation,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (typeof snapshot !== "object" || snapshot === null || !("draft" in snapshot)) return;
		const draft = snapshot.draft as SpawnDraft;
		const preset = this.deps.launcher.presets.find(candidate => candidate.type === draft?.type);
		if (!preset || draft.tools?.some(tool => !preset.tools.some(row => row.value === tool && !row.disabled))) {
			this.#notice.set("The saved agent type or tools are no longer available. Review the current defaults.");
			return;
		}
		this.#defaults = this.deps.launcher.resolveSpec(formatSpawnType(draft.type));
		this.#draft = { ...draft };
		this.#tools = this.#buildTools();
		if ("list" in snapshot) this.#navigation = snapshot.list as SheetNavigation;
		this.#back();
	}

	leaveMenu(): void {
		this.#finish();
	}

	#finish(draft?: SpawnDraft): void {
		if (this.#finished) return;
		this.#finished = true;

		this.deps.done(draft);
	}

	#buildTools(): Checklist {
		const available = this.deps.launcher.presets.find(preset => preset.type === this.#draft.type)?.tools ?? [];
		return new Checklist({
			entries: available.map(tool => ({ ...tool, ...item(tool.value, tool.label, tool.description) })),
			selected: this.#draft.tools ?? [],
			fixed: available.filter(tool => tool.disabled).map(tool => tool.value),
		});
	}

	#items(): ChecklistItem[] {
		const { type, name, model, context, prewalk, advisor, assignment, delegation } = this.#draft;
		const advisorSeat = this.deps.launcher.presets.some(preset => preset.type === type && preset.advisorSeat);
		const preview = assignment.trim().split("\n", 1)[0];
		return [
			item("type", "Agent type", type),
			item("model", "Model + effort", model ?? "Choose a model"),
			item("context", "Context cap", context?.toLocaleString() ?? "Model limit"),
			...(!advisorSeat
				? [item("prewalk", "Prewalk", prewalk ?? "Off"), item("advisor", "Advisor", advisor ?? "Off")]
				: []),
			...(this.#tools.selected?.includes("task")
				? [
						item(
							"delegation",
							"Delegation",
							delegation === "*" ? "Any agent type" : delegation?.join(", ") || "None",
						),
					]
				: []),
			item("name", "Name", name),
			item("assignment", "Assignment", preview || "Required · opens multiline editor"),
			item("launch", "Launch", "Start this agent"),
			{
				value: "tools-heading",
				label: "Tools",
				description: `${this.#tools.current.length} enabled`,
				disabled: true,
			},
			...this.#tools.items(),
		];
	}

	#back(): void {
		this.#open(() => this.#root());
	}
	#selectType(type: string): void {
		if (type === this.#draft.type) return;
		const { name, assignment } = this.#draft;
		this.#defaults = this.deps.launcher.resolveSpec(formatSpawnType(type));
		this.#draft = { ...this.#defaults, name, assignment };
		this.#tools = this.#buildTools();
	}

	#activate(value: string): void {
		this.#notice.set("");
		switch (value) {
			case "type":
				this.#choose(
					"Agent type",
					this.deps.launcher.presets.map(preset => item(preset.type, preset.type, preset.description)),
					this.#draft.type,
					type => this.#selectType(type),
				);
				break;
			case "model":
				this.#pickModel("Model + effort", this.#draft.model, model => {
					this.#draft.model = this.deps.launcher.resolveSpec(
						`${formatSpawnType(this.#draft.type)}@${model}`,
					).model;
				});
				break;
			case "context":
				this.#input(
					"Context cap (tokens; empty uses model limit)",
					this.#draft.context?.toString() ?? "",
					value => {
						this.#draft.context = value ? parseSpawnContextCap(value) : undefined;
					},
				);
				break;
			case "prewalk":
			case "advisor":
				this.#pickTarget(value);
				break;
			case "name":
				this.#input("Agent name", this.#draft.name, name => {
					if (!isSpawnName(name))
						throw new Error("Use a letter first, then up to 31 letters, digits, underscores, or hyphens.");
					this.#draft.name = name;
				});
				break;
			case "assignment":
				this.#editAssignment();
				break;
			case "delegation":
				this.#pickDelegation();
				break;
			case "launch":
				this.#launch();
				break;
			default:
				if (!value.startsWith("item:")) break;
				this.#tools.toggle(value);
				this.#draft.tools = this.#tools.selected;
				this.#refresh();
		}
	}

	#launch(): void {
		const assignment = this.#draft.assignment.trim();
		const invalid = !assignment
			? { field: "assignment", message: "Add an assignment before launching." }
			: !this.#draft.model
				? { field: "model", message: "Choose a model before launching." }
				: !isSpawnName(this.#draft.name)
					? { field: "name", message: "Enter a valid agent name before launching." }
					: undefined;
		if (invalid) {
			this.#open(() => this.#root(invalid.field));
			this.#notice.set(invalid.message);
		} else {
			this.#finish({
				...this.#draft,
				assignment,
				delegation: this.#draft.tools?.includes("task") ? this.#draft.delegation : [],
			});
		}
	}

	#input(title: string, value: string, apply: (value: string) => void, back = () => this.#back()): void {
		this.#open(
			() => (
				<HookEditor
					title={title}
					prefill={value}
					options={{ promptStyle: true, escapeBack: true }}
					onInterrupt={() => this.#finish()}
					onCancel={back}
					onSubmit={text =>
						this.#attempt(() => {
							apply(text.trim());
							this.#back();
						})
					}
				/>
			),
			true,
		);
	}
	#editAssignment(): void {
		const save = (value: string) => {
			this.#draft.assignment = value;
			this.#back();
		};
		this.#open(
			() => (
				<HookEditor
					title="Spawn assignment"
					prefill={this.#draft.assignment}
					options={{ escapeBack: true, externalEditor: this.deps.externalEditor }}
					vim={this.deps.vim()}
					onSubmit={save}
					onCancel={save}
					onInterrupt={() => this.#finish()}
				/>
			),
			true,
		);
	}
	#choose(
		title: string,
		items: readonly ChecklistItem[],
		initial: string,
		pick: (value: string) => void,
		back = () => this.#back(),
	): void {
		const page = () => (
			<SelectSheet
				searchable
				title={title}
				items={items.map(pickerRow)}
				initial={initial}
				onKey={this.#interrupt}
				onCancel={back}
				onPick={id =>
					this.#attempt(() => {
						pick(id);
						if (this.#page.peek() === page) this.#back();
					})
				}
			/>
		);
		this.#open(page);
	}
	#pickModel(
		title: string,
		current: string | undefined,
		apply: (selector: string) => void,
		back = () => this.#back(),
	): void {
		const items = buildBrowserItems(this.deps.getAvailableModels());
		const source = this.deps.browserSource;
		sortModelItems(items, { mruOrder: source.mruOrder });
		const browser = new ModelBrowserState(source);
		browser.setMruOrder(source.mruOrder);
		browser.setPerfStats(source.modelPerf);
		browser.setItems(items);
		if (current) {
			const match =
				items.find(entry => current === entry.selector) ??
				items.find(entry => {
					const selector = formatModelStringWithRouting(entry.model);
					return current === selector || current.startsWith(`${selector}:`);
				});
			if (match) browser.selectSelector(match.selector);
		}
		const page = () => {
			const rows = computed(() =>
				browser.pickerRows(
					browser.pickerItems(items),
					{ providers: false, rest: browser.query.trim() ? "Matches" : "All" },
					undefined,
				),
			);
			return (
				<picker
					title={title}
					icon="model"
					noun="models"
					size="lg"
					layout="rows"
					preview="below"
					placeholder="Search models…"
					query={() => rows().query}
					cursor={() => rows().cursor}
					columns={() => rows().columns}
					items={() => rows().items}
					itemsAdd={() => rows().itemsAdd}
					itemsDel={() => rows().itemsDel}
					order={() => rows().order}
					hits={() => rows().hits}
					selected={() => rows().selected}
					total={() => rows().total}
					state={() => rows().state}
					message={() => rows().message}
					empty={() => rows().empty}
					actions={() => [
						...(browser.pickerSelected ? [pickerAction("use", "Use model", "enter", { primary: true })] : []),
						closeAction(browser.filterFocused ? "Back to list" : "Back"),
					]}
					onKey={key => this.#interrupt(key) || browser.handleKey(key)}
					onSelect={id => browser.routePickerItem(id, false)}
					onActivate={id => browser.routePickerItem(id, true)}
					onAction={act => {
						if (act === "close") browser.handleCancel();
						else if (act === "use" && browser.pickerSelected)
							browser.routePickerItem(browser.pickerSelected, true);
					}}
				>
					{() => {
						const row = browser.selected();
						return row ? modelPreview(browser, row, "compact", undefined) : null;
					}}
				</picker>
			);
		};
		browser.onActivate = entry => {
			const selector = formatModelStringWithRouting(entry.model);
			const efforts = getSupportedThinkingLevels(entry.model);
			if (!efforts.length) {
				try {
					apply(selector);
					this.#back();
				} catch (error) {
					this.#notice.set(sanitizeDisplaySingleLine(error instanceof Error ? error.message : String(error)));
				}
				return;
			}
			this.#choose(
				`Effort for ${sanitizeDisplaySingleLine(selector)}`,
				[
					item("", "Default effort"),
					...(efforts.some(effort => effort !== "off") ? [item("auto", "Auto")] : []),
					...efforts.map(effort => item(effort, effort)),
				],
				current?.startsWith(`${selector}:`) ? current.slice(selector.length + 1) : "",
				effort => apply(effort ? `${selector}:${effort}` : selector),
				() => {
					this.#open(page);
				},
			);
		};
		browser.onCancel = back;
		this.#open(page);
	}

	#pickTarget(field: "prewalk" | "advisor"): void {
		const title = field === "prewalk" ? "Prewalk" : "Advisor";
		const current = this.#draft[field];
		const apply = (selector: string | undefined) => {
			this.#draft[field] = selector;
		};
		const target = () => this.#pickTarget(field);
		this.#choose(
			title,
			[
				item("template", "Use type default", this.#defaults[field] ?? "Off"),
				item("off", "Off"),
				item("model", "Pick model + effort"),
				item("selector", "Edit selector", current),
			],
			current === this.#defaults[field] ? "template" : current === "off" ? "off" : "selector",
			action => {
				if (action === "template") apply(this.#defaults[field]);
				else if (action === "off") apply("off");
				else if (action === "model") this.#pickModel(title, current, apply, target);
				else
					this.#input(
						`${title} selector`,
						current ?? "",
						value => {
							if (!value) {
								apply(this.#defaults[field]);
								return;
							}
							if (value.includes(";")) throw new Error("Enter just one selector.");
							const key = field === "prewalk" ? "pre" : "advisor";
							apply(
								this.deps.launcher.resolveSpec(`${formatSpawnType(this.#draft.type)};${key}=${value}`)[field],
							);
						},
						target,
					);
			},
		);
	}

	#pickDelegation(): void {
		const selected = this.#draft.delegation;
		const checklist = new Checklist({
			entries: this.deps.launcher.presets
				.filter(preset => !preset.advisorSeat)
				.map(preset => item(preset.type, preset.type, preset.description)),
			selected: selected === "*" ? [] : (selected ?? []),
			ordered: true,
		});
		const options = () => [item("all", "Any agent type"), item("none", "No delegation"), ...checklist.items()];

		const pick = (id: string) => {
			if (id === "all" || id === "none") {
				this.#draft.delegation = id === "all" ? "*" : [];
				this.#back();
			} else {
				checklist.toggle(id);
				this.#draft.delegation = checklist.selected ?? [];
				revision.set(revision.peek() + 1);
			}
		};
		const revision = signal(0);
		this.#open(() => (
			<SelectSheet
				title="Delegation"
				searchable
				initial={selected === "*" ? "all" : (checklist.current[0] ?? "none")}
				items={() => {
					revision();
					return options().map(pickerRow);
				}}
				onKey={(key, id, filtering) => {
					if (this.#interrupt(key)) return true;
					if (filtering || !id || key.kind === "release" || !getKeybindings().matches(key, "tui.select.toggle"))
						return false;
					pick(id);
					return true;
				}}
				onCancel={() => this.#back()}
				onPick={pick}
			/>
		));
	}
}
function pickerRow(item: ChecklistItem) {
	return {
		id: item.value,
		label: item.label,
		detail: item.description,
		disabled: item.disabled ? (true as const) : undefined,
	};
}
