/** @jsxImportSource @oh-my-pi/pi-tui */
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { computed, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { sanitizeDisplaySingleLine as clean } from "../../../extensibility/inventory/display-text";
import {
	AGENT_DEFINITION_FIELDS,
	AGENT_DEFINITION_SCOPES,
	type AgentDefinitionDraft,
	type AgentDefinitionField,
	type AgentDefinitionScope,
	type AgentGenerationSource,
} from "../../../modes/view-model/overlays/agent-definition-fields";
import { AgentDefinitionForms } from "../../../modes/view-model/overlays/agent-definition-forms";
import type { AuthorTarget } from "../../../modes/view-model/overlays/author-generation";
import { parseThinkingLevel } from "../../../thinking/levels";
import { editLine } from "../settings/line-edit";
import { MenuSearchField } from "../../keys/menu-search-field";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { closeAction, pickerAction } from "./select-sheet";
import type { AgentsHubDeps, AgentDefinitionDestinations, HubAgent } from "./agents-hub";

export function definitionDraft(agent: HubAgent): AgentDefinitionDraft {
	const {
		source: _source,
		filePath: _filePath,
		scope: _scope,
		plugin: _plugin,
		overriddenBy: _overriddenBy,
		disabled: _disabled,
		globallyDisabled: _globallyDisabled,
		scopeEnabled: _scopeEnabled,
		overrideModel: _overrideModel,
		prewalkOverride: _prewalkOverride,
		advisorOverride: _advisorOverride,
		...draft
	} = agent;
	return draft;
}

export interface DefinitionPosition {
	openedAs?: HubAgent;
	original?: HubAgent;
	scope: AgentDefinitionScope;
	pins?: AgentDefinitionDestinations;
	draft: AgentDefinitionDraft;
	starting: string;
	selected?: string;
	filter: ReturnType<MenuSearchField["navigationSnapshot"]>;
	conversationId?: string;
}

export interface DefinitionSummary {
	id: string;
	label: string;
	detail?: string;
	disabled?: string;
}

export function definitionFields(draft: AgentDefinitionDraft): DefinitionSummary[] {
	return AGENT_DEFINITION_FIELDS.map(field => {
		const value = draft[field.key];
		const detail =
			value === undefined
				? field.key === "inherit"
					? "all (default)"
					: "Default"
				: typeof value === "string"
					? value
					: JSON.stringify(value);
		return { id: field.key, label: field.label, detail: clean(detail) };
	});
}

export interface DefinitionHandle {
	fields(): readonly DefinitionSummary[] | undefined;
	selected(): string | undefined;
	pick(id: string): void;
	onKey(key: KeyEvent): boolean;
	position(): DefinitionPosition;
	pinned(): boolean;
	blocksHistory(): boolean;
	back(): void;
}

interface Props {
	initial?: DefinitionPosition;
	ref(handle: DefinitionHandle): void;
	toRoster(): void;
	create(): void;
	deps: AgentsHubDeps;
	all: HubAgent[];
	original?: HubAgent;
	scope: AgentDefinitionScope;
	copy?: boolean;
	rename?: boolean;
	name?: string;
	close(): void;
	missing(name: string): void;
	saved(scope: AgentDefinitionScope, path?: string, copy?: boolean): Promise<void>;
}
interface Row {
	id: string;
	label: string;
	detail?: string;
	disabled?: string;
	run(): void | Promise<void>;
}
interface Page {
	title: string;
	rows(): Row[];
	selected?: string;
	buttons?: boolean;
}
interface Input {
	title: string;
	text: string;
	cursor: number;
	apply(text: string): void;
}

export function AgentDefinitionEditor(props: Props): JSXNode {
	const { deps, original } = props;
	const openedAs = props.initial?.openedAs ?? original;
	const editor = deps.editor;
	const pins = props.initial ? props.initial.pins : deps.definitionDestinations?.();
	const draft: AgentDefinitionDraft = props.initial
		? structuredClone(props.initial.draft)
		: original
			? structuredClone(definitionDraft(original))
			: { name: props.name ?? "", description: "", systemPrompt: "" };
	const starting = props.initial?.starting ?? editor.serialize(draft);
	const dirty = () => starting !== editor.serialize(draft);
	let scope = props.initial?.scope ?? original?.scope ?? props.scope;
	const filter = new MenuSearchField();
	filter.restoreNavigation(props.initial?.filter);
	const unavailable = (s: AgentDefinitionScope) =>
		pins?.[s] === null ||
		(s === "session" && (deps.sessionScopeAvailable?.() === false || (!!pins && !pins.session)));
	const revision = signal(0);
	const touch = () => revision.update(n => n + 1);
	const keys = new MenuKeyReader();
	const pages: Page[] = [];
	let input: Input | undefined;
	let notice = "";
	let busy = false;
	let generated = false;
	let disposed = false;
	let generation: AbortController | undefined;
	let conversationId = props.initial?.conversationId;
	onCleanup(() => {
		disposed = true;
		generation?.abort();
	});
	const prompt = (title: string, text: string, apply: Input["apply"]) => {
		input = { title, text, cursor: text.length, apply };
	};
	const forms = new AgentDefinitionForms(draft, editor, prompt);
	const page = () => forms.page ?? pages.at(-1)!;
	const push = (title: string, rows: Page["rows"], buttons = false): void => {
		pages.push({ title, rows, buttons });
	};
	const pop = () => {
		if (forms.page) forms.back();
		else if (pages.length > 1) pages.pop();
	};
	const row = (id: string, label: string, run: Row["run"], detail?: string, disabled?: string): Row => ({
		id,
		label,
		run,
		detail,
		disabled,
	});
	const choose = (title: string, entries: readonly string[], pick: (value: string) => void) => {
		push(title, () =>
			entries.map(value =>
				row(value || "default", value || "Default", () => {
					pop();
					pick(value);
				}),
			),
		);
	};
	const confirm = (title: string, label: string, run: Row["run"]) => {
		push(title, () => [row("back", "Cancel", pop), row("confirm", label, run)]);
	};
	const back = () => {
		if (generation) {
			operation++;
			generation.abort();
			generation = undefined;
			busy = false;
		} else if (busy) return;
		else if (input) input = undefined;
		else if (forms.page || pages.length > 1) pop();
		else if (filter.back()) keys.reset();
		else if (dirty())
			push("Unsaved changes", () => [
				row("back", "Keep editing", pop),
				row("save", "Save and close", () => save()),
				row("discard", "Discard changes", props.close),
			]);
		else props.close();
		touch();
	};
	const save = async (destination = scope, copy = false, clone?: string) => {
		if (unavailable(destination))
			throw new Error(
				(destination === "session" && editor.sessionUnavailableReason?.()) ||
					"This scope has no writable directory. Reopen /agents.",
			);
		const value = clone ? { ...draft, name: clone } : copy && original ? definitionDraft(original) : draft;
		const path = await deps.saveDefinition(
			destination,
			structuredClone(value),
			clone ? undefined : openedAs,
			pins,
			copy ? "copy" : undefined,
		);
		if (!disposed) await props.saved(destination, path, copy);
	};
	const copyScope = () =>
		push("Copy persisted definition · starts disabled", () =>
			AGENT_DEFINITION_SCOPES.filter(s => s !== original?.scope).map(s =>
				row(
					s,
					s,
					() => save(s, true),
					pins?.[s] ?? undefined,
					unavailable(s) ? "Directory unavailable" : undefined,
				),
			),
		);
	const clone = () => {
		const names = new Set(props.all.filter(a => a.scope === scope).map(a => a.name));
		let name = draft.name + "-copy";
		for (let i = 2; names.has(name); i++) name = draft.name + "-copy-" + i;
		prompt("Save as copy", name, value => {
			if (!value.trim() || names.has(value.trim())) throw new Error("Choose an unused name in this scope.");
			confirm("Save " + value.trim() + " in " + scope + "?", "Save copy", () => save(scope, false, value.trim()));
		});
	};
	const set = (field: AgentDefinitionField, value: unknown) => {
		if (value === undefined) delete draft[field];
		else Object.assign(draft, { [field]: value });
	};
	const checklist = (field: "tools" | "spawns" | "autoloadSkills") => {
		const entries =
			field === "tools"
				? editor.tools
				: field === "spawns"
					? props.all.filter(a => a.name !== draft.name)
					: (editor.skills ?? []);
		const catalog = new Map(entries.map(item => [item.name, item.description]));
		const selected = () => {
			const value = draft[field];
			return Array.isArray(value) ? value : [];
		};
		const update = (values: string[]) => set(field, values.length || field === "tools" ? values : undefined);
		const add = (name: string) => {
			if (!name || selected().includes(name)) return;
			update([...selected(), name]);
		};
		push(field, () => {
			const list = selected();
			const rows = [row("default", field === "tools" ? "Use defaults" : "None", () => set(field, undefined))];
			if (field === "tools") {
				rows.push(row("none", "No tools", () => set(field, [])));
				if (editor.readOnlyTools?.length)
					rows.push(
						row("readonly", "Read-only tools", () =>
							update(editor.readOnlyTools!.filter(name => catalog.has(name))),
						),
					);
			}
			if (field === "spawns") rows.push(row("any", "Any agent", () => set(field, "*")));
			rows.push(row("custom", "Add by name…", () => prompt(field, "", name => add(name.trim()))));
			for (const name of new Set([...catalog.keys(), ...list])) {
				const at = list.indexOf(name);
				rows.push(
					row(
						"item:" + name,
						(at < 0 ? "○ " : field === "spawns" ? `[${at + 1}] ` : "● ") + name,
						() => (at < 0 ? add(name) : update(list.filter(n => n !== name))),
						catalog.get(name),
					),
				);
			}
			rows.push(row("done", "Done", pop));
			return rows;
		});
	};
	const modelRows = (pick: (selector: string) => void): Row[] => [
		row("pattern", "Model pattern…", () =>
			prompt("Model selector", "", value => {
				if (value.trim()) pick(value.trim());
			}),
		),
		...(editor.roles ?? []).map(role =>
			row("role:" + role.id, role.label, () => pick("@" + role.id), role.description),
		),
		...deps.getAvailableModels().map(model => {
			const selector = model.provider + "/" + model.id;
			return row("model:" + selector, selector, () =>
				choose("Reasoning effort", ["", ...getSupportedEfforts(model)], effort =>
					pick(selector + (effort ? ":" + effort : "")),
				),
			);
		}),
	];
	const models = () =>
		push("Model fallbacks", () => [
			...(draft.model ?? []).map((name, i) =>
				row("fallback:" + i, i + 1 + ". " + name, () => {
					const change = (delta: number) => {
						const list = [...draft.model!];
						list.splice(i, 1);
						if (delta) list.splice(Math.max(0, i + delta), 0, name);
						set("model", list.length ? list : undefined);
						pop();
					};
					push(name, () => [
						row("up", "Move earlier", () => change(-1)),
						row("down", "Move later", () => change(1)),
						row("remove", "Remove", () => change(0)),
					]);
				}),
			),
			...modelRows(selector => {
				draft.model = [...(draft.model ?? []), selector];
			}),
		]);
	const edit = (field: AgentDefinitionField): void => {
		const meta = AGENT_DEFINITION_FIELDS.find(item => item.key === field)!;
		const value = draft[field];
		if (meta.kind === "boolean") return set(field, value === undefined ? true : value ? false : undefined);
		if (field === "inherit" && meta.choices) {
			choose(meta.label, meta.choices, v => set(field, v));
			page().selected = draft.inherit ?? "all";
			return;
		}
		if (meta.choices) return choose(meta.label, ["", ...meta.choices], v => set(field, v || undefined));
		switch (field) {
			case "tools":
			case "spawns":
			case "autoloadSkills":
				return checklist(field);
			case "model":
				models();
				return;
			case "output":
				forms.output();
				return;
			case "prewalk":
			case "advisor": {
				const pick = (next: unknown) => {
					set(field, next);
					pop();
				};
				push(meta.label, () => [
					row("default", "Default", () => pick(undefined)),
					row("on", "On", () => pick(true)),
					row("off", "Off", () => pick(false)),
					...(field === "advisor"
						? [
								row("private", "Private advisor", () => forms.inlineAdvisor(() => {})),
								row("named", "Named advisor", async () => {
									const advisors = await editor.listAdvisors();
									push("Named advisor", () =>
										advisors.map(a =>
											row(
												a.scope + ":" + a.name,
												a.name,
												() => {
													pop();
													pick({ ref: a.name, scope: a.scope });
												},
												[a.scope, a.config.model].filter(Boolean).join(" · "),
											),
										),
									);
								}),
							]
						: []),
					...modelRows(pick),
				]);
				return;
			}
			default:
				prompt(meta.label, String(value ?? ""), text => {
					if (field === "name" && !text.trim()) throw new Error("A name is required.");
					set(field, field === "systemPrompt" ? text : text.trim());
				});
		}
	};
	const author = (target: AgentDefinitionField | "all", quick = false) => {
		const host = editor.author;
		if (!host) return;
		let route: AuthorTarget = { kind: "role" };
		let brief = "";
		let sources: readonly AgentGenerationSource[] | undefined;
		const picked = new Set<AgentGenerationSource>();
		const bases = new Set<HubAgent>();
		const run = async () => {
			const controller = new AbortController();
			generation = controller;
			try {
				const result = await editor.generate({
					definition: structuredClone(draft),
					target,
					comment: brief.trim() || undefined,
					baseDefinitions: bases.size ? [...bases].map(definitionDraft) : undefined,
					sources: picked.size ? [...picked] : undefined,
					conversationId,
					authorTarget: route,
					signal: controller.signal,
				});
				if (controller.signal.aborted || disposed || host.isCurrent?.() === false) return;
				if (route.kind === "once") host.memory.remember("agent", route);
				Object.assign(draft, result.fields);
				conversationId = result.conversationId;
				pages.length = 1;
				generated = true;
				notice = t("overlays.agent_definition_editor.generated_notice");
			} finally {
				if (generation === controller) generation = undefined;
			}
		};
		push(
			"Generate with Author · " + target,
			() => {
				const preview = host.preview(route);
				const last = host.memory.get("agent");
				return [
					row(
						"brief",
						"Instructions",
						() =>
							prompt("Instructions", brief, value => {
								brief = value;
								page().selected = "run";
							}),
						brief,
					),
					row(
						"sources",
						"Reference definitions and sources",
						async () => {
							sources ??= (await editor.listGenerationSources?.()) ?? [];
							const known = new Set(sources.filter(s => s.kind === "agent").map(s => s.name));
							push("References", () => [
								...props.all
									.filter(a => !known.has(a.name))
									.map((a, i) =>
										row(
											"base:" + i,
											(bases.has(a) ? "● " : "○ ") + "agent: " + a.name,
											() => {
												if (!bases.delete(a)) bases.add(a);
											},
											a.scope,
										),
									),
								...sources!.map((s, i) =>
									row(
										"source:" + i,
										(picked.has(s) ? "● " : "○ ") + s.kind + ": " + s.name,
										() => {
											if (!picked.delete(s)) picked.add(s);
										},
										s.kind,
									),
								),
							]);
						},
						String(picked.size + bases.size),
					),
					row("role", "Use Author role", () => {
						route = { kind: "role" };
					}),
					...(last
						? [
								row(
									"last",
									"Reuse last one-run override",
									() => {
										route = last;
									},
									last.selector,
								),
							]
						: []),
					row("once", "One-run override", () =>
						push("Model and effort", () =>
							host.models().map(model => {
								const selector = host.formatSelector?.(model) ?? model.provider + "/" + model.id;
								return row(selector, selector, () =>
									choose("Effort", ["auto", ...getSupportedEfforts(model)], value => {
										route = { kind: "once", selector, effort: parseThinkingLevel(value) ?? "auto" };
										pop();
									}),
								);
							}),
						),
					),
					row("run", "Generate draft", run, preview ? preview.selector + " · " + preview.effort : "Author"),
				];
			},
			true,
		);
		if (quick) void invoke(run);
	};
	const raw = () =>
		prompt("Definition document", editor.serialize(draft), text => {
			const next = editor.parse(text);
			for (const { key } of AGENT_DEFINITION_FIELDS) set(key, next[key]);
		});
	const inspect = () => deps.inspectDefinition?.(draft, original);
	push(original?.name ?? "New agent", () => {
		const findings = inspect()?.findings ?? [];
		const rows = definitionFields(draft).map(({ id, label, detail }) => {
			const warning = findings.some(f => f.field === id && f.level === "warn");
			return row(id, (warning ? "⚠ " : "") + label, () => edit(id as AgentDefinitionField), detail);
		});
		if (Array.isArray(draft.spawns))
			for (const name of draft.spawns) {
				if (!props.all.some(agent => agent.name === name))
					rows.push(
						row(
							"missing:" + name,
							"Create missing agent: " + name,
							() => props.missing(name),
							undefined,
							dirty() ? "Save or discard draft changes before creating a child." : undefined,
						),
					);
			}
		if (!original)
			rows.push(
				row(
					"scope",
					"Save scope",
					() => {
						const at = AGENT_DEFINITION_SCOPES.indexOf(scope);
						for (let i = 1; i < AGENT_DEFINITION_SCOPES.length; i++) {
							const next = AGENT_DEFINITION_SCOPES[(at + i) % AGENT_DEFINITION_SCOPES.length]!;
							if (!unavailable(next)) {
								scope = next;
								break;
							}
						}
					},
					scope,
					dirty() ? "Save or discard changes first" : undefined,
				),
			);
		rows.push(row("raw", "Edit document", raw));
		if (editor.author) rows.push(row("generate", "Generate with Author", () => author("all")));
		rows.push(
			row(
				"save",
				"Save definition · " + scope,
				() => save(),
				original?.scope ? original.filePath : (pins?.[scope] ?? undefined),
				unavailable(scope) ? "Directory unavailable" : undefined,
			),
		);
		rows.push(
			row("clone", "Save as copy", clone, undefined, unavailable(scope) ? "Directory unavailable" : undefined),
		);
		if (original?.scope && original.filePath && deps.openDefinitionFile)
			rows.push(
				row(
					"open-file",
					"Ctrl+G open file",
					external,
					original.filePath,
					dirty() ? "Save or discard draft changes before opening the backing file." : undefined,
				),
			);
		if (original)
			rows.push(
				row(
					"copy",
					"Copy to scope",
					() => {
						copyScope();
					},
					undefined,
					dirty() ? "Save or discard changes first" : undefined,
				),
			);
		if (original?.scope && deps.deleteDefinition)
			rows.push(
				row("delete", "Delete definition", () =>
					confirm("Delete " + original.name + "?", "Delete", async () => {
						await deps.deleteDefinition!(openedAs!, pins);
						if (!disposed) await props.saved(scope);
					}),
				),
			);
		return rows;
	});
	pages[0]!.selected = props.initial?.selected;
	const root = () => pages.length === 1 && !forms.page && !input;
	props.ref({
		fields: () => {
			revision();
			return root() && !filter.focused ? rows() : undefined;
		},
		selected: () => {
			revision();
			return current()?.id;
		},
		pick: id => pick(id),
		onKey: key => onKey(key),
		position: () => ({
			original,
			openedAs,
			scope,
			pins,
			draft: structuredClone(draft),
			starting,
			selected: pages[0]!.selected,
			filter: filter.navigationSnapshot(),
			conversationId,
		}),
		pinned: () => !original || dirty(),
		blocksHistory: () => busy || !root() || (generated && dirty()),
		back,
	});
	if (props.copy) copyScope();
	if (props.rename) edit("name");
	let operation = 0;
	const invoke = async (run: Row["run"]) => {
		if (busy || disposed) return;
		const token = ++operation;
		notice = "";
		try {
			const result = run();
			if (result) {
				busy = true;
				touch();
				await result;
			}
		} catch (error) {
			if (token === operation && !disposed) notice = error instanceof Error ? error.message : String(error);
		} finally {
			if (token === operation && !disposed) {
				busy = false;
				touch();
			}
		}
	};
	const rows = computed((): Row[] => {
		revision();
		if (input)
			return [
				row("apply", "Apply to draft", () => {
					const current = input!;
					current.apply(current.text);
					if (input === current) input = undefined;
				}),
			];
		if (forms.page) return forms.page.rows().map(r => row(r.id, r.label, r.activate, r.value));
		const list = pages.at(-1)!.rows();
		const query = filter.query.trim().toLowerCase();
		return root() && query ? list.filter(item => item.label.toLowerCase().includes(query)) : list;
	});
	const current = () => rows().find(r => r.id === page().selected) ?? rows()[0];
	const select = (id: string) => {
		if (busy || disposed || input || filter.focused || !rows().some(r => r.id === id)) return;
		page().selected = id;
		touch();
	};
	const pick = (id: string) => {
		const item = rows().find(r => r.id === id);
		if (!item || busy || disposed || filter.focused) return;
		if (item.disabled) {
			notice = item.disabled;
			touch();
			return;
		}
		if (!input) page().selected = id;
		void invoke(item.run);
	};
	async function external() {
		if (input) {
			const result = await editor.externalEditor?.(input.text);
			if (result != null && !disposed) {
				input.text = result;
				input.cursor = result.length;
			}
		} else if (root() && original?.scope && original.filePath && deps.openDefinitionFile) {
			if (dirty()) throw new Error("Save or discard draft changes before opening the backing file.");
			await deps.openDefinitionFile(original.filePath, pins);
			if (!disposed) await props.saved(scope, original.filePath);
		}
	}
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release" || disposed) return false;
		if (!busy && root() && filter.handle(key)) {
			keys.reset();
			touch();
			return true;
		}
		if (key.id === "escape" || (key.id === "ctrl+c" && (input || generation))) {
			back();
			return true;
		}
		if (busy) return true;
		if (key.id === "ctrl+g") {
			if (root()) pick("open-file");
			else if (input) void invoke(external);
			return true;
		}
		if (input) {
			if (key.id === "enter" || key.id === "ctrl+q") pick("apply");
			else {
				const { text, cursor } = input;
				const next =
					key.id === "shift+enter"
						? { text: text.slice(0, cursor) + "\n" + text.slice(cursor), cursor: cursor + 1 }
						: editLine(input, key);
				if (next) Object.assign(input, next);
				touch();
			}
			return true;
		}
		const list = rows();
		const item = current();
		if (pages.length === 1 && !forms.page) {
			if (key.id === "n" && original && !dirty()) {
				props.create();
				return true;
			}
			if (key.id === "delete") {
				pick("delete");
				return true;
			}
			if (key.id === "s") {
				pick("save");
				return true;
			}
			if (key.id === "c") {
				pick("copy");
				return true;
			}
		}
		if (
			editor.author &&
			(key.id === "r" || key.id === "shift+r" || key.id === "ctrl+r") &&
			!pages.some(page => page.buttons)
		) {
			const field = AGENT_DEFINITION_FIELDS.find(f => f.key === (root() ? item?.id : pages[0]!.selected));
			while (forms.page) forms.back();
			author(field?.key ?? "all", key.id === "r");
			touch();
			return true;
		}
		const action = keys.read(key);
		if (!action || action === "pending") return true;
		switch (action.kind) {
			case "cancel":
				back();
				break;
			case "horizontal":
				if (action.delta < 0) back();
				else if (item) pick(item.id);
				break;
			case "confirm":
			case "toggle":
				if (item) pick(item.id);
				break;
			case "boundary":
				if (list.length) select(list[action.edge === "first" ? 0 : list.length - 1]!.id);
				break;
			case "search":
				if (root()) {
					filter.focus();
					touch();
				}
				break;
			case "context":
				if (root()) props.toRoster();
				break;
			default: {
				const n = action.kind === "page" ? 10 : action.kind === "halfPage" ? 5 : 1;
				if (item) select(list[Math.max(0, Math.min(list.length - 1, list.indexOf(item) + n * action.delta))]!.id);
			}
		}
		return true;
	};
	const preview = () => {
		revision();
		if (input) return <code text={input.text.slice(0, input.cursor) + "▏" + input.text.slice(input.cursor)} wrap />;
		const facts = inspect();
		const field = AGENT_DEFINITION_FIELDS.find(f => f.key === current()?.id);
		return (
			<col gap="sm">
				{field && <text text={field.description} wrap="word" />}
				{facts && <text text="What the harness will do" />}
				{facts?.findings.map(f => (
					<text text={clean(f.text)} tone={f.level === "warn" ? "warning" : "muted"} wrap="word" />
				))}
				{facts?.facts.map(f => (
					<text text={clean(f.k + ": " + f.v)} wrap="word" />
				))}
				<code text={editor.serialize(draft)} wrap />
			</col>
		);
	};
	const subtitle = () => {
		revision();
		return busy
			? "Working…"
			: clean(
					notice ||
						forms.notice ||
						(input
							? "Enter applies · Shift+Enter newline · Ctrl+G external editor"
							: unavailable("session")
								? (editor.sessionUnavailableReason?.() ?? t("overlays.agents_hub.no_session_dir"))
								: ""),
				);
	};
	return (
		<picker
			title={() => {
				revision();
				return (input?.title ?? page().title) + " · " + scope + (dirty() ? " *" : "");
			}}
			subtitle={subtitle}
			size="screen"
			layout="rows"
			preview="side"
			focus="list"
			onKey={onKey}
			onPaste={({ text }) => {
				if (!input || busy || disposed) return false;
				input.text = input.text.slice(0, input.cursor) + text + input.text.slice(input.cursor);
				input.cursor += text.length;
				touch();
				return true;
			}}
			term={() => {
				revision();
				const status = subtitle();
				return {
					head: status
						? [status]
						: root() && original?.scope && deps.openDefinitionFile
							? ["Ctrl+G open file"]
							: undefined,
					activateOnPress: !input && !forms.page && pages.at(-1)?.buttons,
				};
			}}
			query={() => {
				revision();
				return input?.text ?? (root() && (filter.focused || filter.value) ? filter.value : null);
			}}
			cursor={() => {
				revision();
				return input?.cursor ?? filter.cursor;
			}}
			items={() =>
				rows().map(r => ({
					id: r.id,
					label: clean(r.label),
					detail: r.detail && clean(r.detail),
					disabled: r.disabled,
				}))
			}
			selected={() => current()?.id ?? null}
			onSelect={select}
			onActivate={pick}
			actions={() => {
				revision();
				if (root() && filter.focused)
					return [pickerAction("confirm", "Keep filter", "enter"), closeAction("Back to list")];
				return [
					pickerAction("confirm", "Select", "enter"),
					...(root()
						? [
								pickerAction("switch-pane", "Roster", "tab"),
								...(editor.author ? [pickerAction("generate", "Generate", "r")] : []),
							]
						: []),
					closeAction("Back"),
				];
			}}
			onAction={act => {
				if (act === "close" || act === "cancel") back();
				else if (busy || disposed) return;
				else if (root() && filter.focused) {
					if (act === "confirm") {
						filter.acceptPreview();
						touch();
					}
				} else if (act === "confirm") pick(current()?.id ?? "");
				else if (root() && act === "open-file") pick("open-file");
				else if (root() && act === "switch-pane") props.toRoster();
				else if (root() && act === "generate") {
					author("all");
					touch();
				}
			}}
		>
			{preview}
		</picker>
	);
}
