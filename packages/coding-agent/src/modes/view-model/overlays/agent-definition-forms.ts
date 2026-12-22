/** Structured field pages shared by classic and Tern. Edits operate only on the unsaved definition. */
import { t } from "@oh-my-pi/pi-utils/i18n";
import type { AdvisorConfig } from "../../../advisor/advisor-config-types";
import type {
	AgentDefinitionDraft,
	AgentDefinitionField,
	AgentEditorDeps,
	InlineAgentAdvisor,
} from "./agent-definition-fields";

interface FormRow {
	id: string;
	label: string;
	value?: string;
	activate: () => void;
	field?: AgentDefinitionField;
}
interface FormPage {
	title: string;
	rows: () => FormRow[];
	selected?: string;
}
type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : {};
}
function displayValue(value: unknown): string {
	if (value === undefined) return t("settings.option.statusLine.preset.default.label");
	if (typeof value === "string") return value || t("overlays.agent_definition_editor.not_set_value");
	if (Array.isArray(value)) return value.join(", ") || t("settings.option.statusLine.separator.none.label");
	if (typeof value === "object") return t("overlays.agent_definition_editor.configured_value");
	return value
		? t("overlays.agent_definition_editor.on_value")
		: t("settings.option.paste.largeMenuThreshold.0.label");
}

export class AgentDefinitionForms {
	readonly #draft: AgentDefinitionDraft;
	readonly #deps: Pick<AgentEditorDeps, "tools" | "outputSchemaDialect">;
	readonly #pages: FormPage[] = [];
	readonly #prompt: (title: string, value: string, apply: (value: string) => void) => void;
	#notice = "";
	#back?: () => void;

	constructor(
		draft: AgentDefinitionDraft,
		deps: Pick<AgentEditorDeps, "tools" | "outputSchemaDialect">,
		prompt: (title: string, value: string, apply: (value: string) => void) => void,
	) {
		this.#draft = draft;
		this.#deps = deps;
		this.#prompt = prompt;
	}

	get page(): FormPage | undefined {
		return this.#pages.at(-1);
	}
	get notice(): string {
		return this.#notice;
	}
	back(): void {
		this.#pop();
	}

	#enterForm(_field: AgentDefinitionField, title: string, rows: () => FormRow[], back?: () => void): void {
		this.#pages.length = 0;
		this.#notice = "";
		this.#back = back;
		this.#push(title, rows);
	}

	#push(title: string, rows: () => FormRow[]): void {
		this.#pages.push({ title, rows });
	}
	#pop(): void {
		this.#pages.pop();
		if (!this.#pages.length) this.#back?.();
	}

	inlineAdvisor(back: () => void): void {
		if (typeof this.#draft.advisor !== "object" || !("inline" in this.#draft.advisor))
			this.#draft.advisor = { inline: { name: `${this.#draft.name || "agent"} advisor` } };
		const get = (): InlineAgentAdvisor => (this.#draft.advisor as { inline: InlineAgentAdvisor }).inline;
		const fields: {
			key: keyof AdvisorConfig;
			label: string;
			kind: "text" | "boolean" | "number";
			choices?: string[];
		}[] = [
			{ key: "name", label: t("overlays.agent_definition_editor.name"), kind: "text" },
			{ key: "model", label: t("overlays.agent_definition_editor.model_role"), kind: "text" },
			{ key: "instructions", label: t("overlays.agent_definition_editor.instructions"), kind: "text" },
			{ key: "systemPrompt", label: t("overlays.agent_definition_editor.system_prompt_override"), kind: "text" },
			{ key: "enabled", label: t("overlays.agent_definition_editor.enabled"), kind: "boolean" },
			{ key: "includeThinking", label: t("overlays.agent_definition_editor.include_thinking"), kind: "boolean" },
			{ key: "maxNotesPerUpdate", label: t("overlays.agent_definition_editor.max_notes"), kind: "number" },
			{
				key: "reviewMode",
				label: t("overlays.agent_definition_editor.review_mode"),
				kind: "text",
				choices: ["turn", "agent-end"],
			},
			{ key: "reviewInterval", label: t("overlays.agent_definition_editor.review_interval"), kind: "number" },
			{
				key: "syncBacklog",
				label: t("overlays.agent_definition_editor.sync_backlog"),
				kind: "text",
				choices: ["off", "1", "3", "5", "strict"],
			},
			{
				key: "scope",
				label: t("overlays.agent_definition_editor.session_kinds"),
				kind: "text",
				choices: ["main", "subagent", "all"],
			},
		];
		this.#enterForm(
			"advisor",
			t("overlays.agent_definition_editor.private_advisor_form"),
			() => [
				...fields.map(field => ({
					id: field.key,
					label: field.label,
					value: displayValue(get()[field.key]),
					field: "advisor" as const,
					activate: () => {
						const set = (value: unknown): void => {
							if (value === undefined) delete get()[field.key];
							else Object.assign(get(), { [field.key]: value });
						};
						if (field.kind === "boolean") {
							set(get()[field.key] === undefined ? true : get()[field.key] === true ? false : undefined);
							return;
						}
						if (field.choices) {
							this.#push(field.label, () =>
								[undefined, ...field.choices!].map(value => ({
									id: value ?? "default",
									label: value ?? t("settings.option.statusLine.preset.default.label"),
									value: get()[field.key] === value ? "✓" : "",
									field: "advisor",
									activate: () => {
										set(value);
										this.#pop();
									},
								})),
							);
							return;
						}
						this.#prompt(field.label, get()[field.key] === undefined ? "" : String(get()[field.key]), value => {
							if (field.kind === "number") {
								if (!value.trim()) set(undefined);
								else {
									const number = Number(value);
									if (!Number.isSafeInteger(number) || number < 1)
										throw new Error("Enter a positive whole number");
									set(number);
								}
							} else if (field.key === "name" && !value.trim())
								throw new Error("A private advisor needs a name");
							else set(value || undefined);
						});
					},
				})),
				...(["nit", "concern", "blocker"] as const).map(severity => ({
					id: `delivery:${severity}`,
					label: t("overlays.agent_definition_editor.delivery_label", { severity: `${severity}` }),
					value: get().delivery?.[severity] ?? t("settings.option.statusLine.preset.default.label"),
					field: "advisor" as const,
					activate: () =>
						this.#push(t("overlays.agent_definition_editor.delivery_title", { severity: `${severity}` }), () =>
							[undefined, "on-yield", "next-tool-call"].map(value => ({
								id: value ?? "default",
								label: value ?? t("settings.option.statusLine.preset.default.label"),
								field: "advisor",
								activate: () => {
									const delivery = { ...get().delivery };
									if (value === undefined) delete delivery[severity];
									else delivery[severity] = value as "on-yield" | "next-tool-call";
									get().delivery = delivery;
									this.#pop();
								},
							})),
						),
				})),
				{
					id: "tools",
					label: t("overlays.agent_definition_editor.tools"),
					value: displayValue(get().tools),
					field: "advisor",
					activate: () =>
						this.#push(t("overlays.agent_definition_editor.private_advisor_tools"), () => [
							{
								id: "default",
								label: t("overlays.agent_definition_editor.default_tools"),
								field: "advisor",
								value: get().tools === undefined ? "[x]" : "[ ]",
								activate: () => {
									get().tools = get().tools === undefined ? [] : undefined;
								},
							},
							...this.#deps.tools.map(tool => ({
								id: tool.name,
								label: tool.name,
								field: "advisor" as const,
								value: get().tools?.includes(tool.name) ? "[x]" : "[ ]",
								activate: () => {
									const selected = get().tools ?? [];
									get().tools = selected.includes(tool.name)
										? selected.filter(name => name !== tool.name)
										: [...selected, tool.name];
								},
							})),
						]),
				},
			],
			back,
		);
	}

	output(): void {
		if (typeof this.#draft.output === "string") {
			try {
				this.#draft.output = JSON.parse(this.#draft.output);
			} catch {
				this.#notice = t("overlays.agent_definition_editor.invalid_schema_notice");
			}
		}
		let jtd = this.#deps.outputSchemaDialect?.(this.#draft.output) === "jtd";
		const variants = new Map<boolean, unknown>();
		const blank = (): unknown =>
			jtd ? { properties: {}, optionalProperties: {} } : { type: "object", properties: {}, required: [] };
		const enabled = (): boolean =>
			this.#draft.output !== undefined && this.#draft.output !== null && this.#draft.output !== false;
		this.#enterForm("output", t("overlays.agent_definition_editor.structured_output"), () => [
			{
				id: "enable",
				label: t("overlays.agent_definition_editor.enable_structured_output"),
				value: enabled() ? "[x]" : "[ ]",
				field: "output",
				activate: () => {
					this.#draft.output = enabled() ? undefined : blank();
				},
			},
			{
				id: "format",
				label: t("overlays.agent_definition_editor.schema_format"),
				value: jtd ? "JSON Type Definition" : "JSON Schema",
				field: "output",
				activate: () => {
					variants.set(jtd, this.#draft.output);
					jtd = !jtd;
					this.#draft.output = variants.get(jtd) ?? blank();
				},
			},
			{
				id: "json",
				label: t("overlays.agent_definition_editor.edit_schema_json"),
				field: "output",
				activate: () =>
					this.#prompt(
						t("overlays.agent_definition_editor.output_schema_json"),
						this.#draft.output === undefined ? "" : JSON.stringify(this.#draft.output, null, 2),
						value => {
							if (!value.trim()) {
								delete this.#draft.output;
								return;
							}
							const parsed: unknown = JSON.parse(value);
							if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
								throw new Error("The schema must be a JSON object.");
							this.#draft.output = parsed;
							jtd = this.#deps.outputSchemaDialect?.(parsed) === "jtd";
						},
					),
			},
			...(!enabled()
				? []
				: this.#schemaRows(
						() => this.#draft.output,
						value => {
							this.#draft.output = value;
						},
						jtd,
					)),
		]);
	}

	#schemaRows(get: () => unknown, set: (value: unknown) => void, jtd = false): FormRow[] {
		const schema = record(get());
		const properties = { ...record(schema.properties), ...(jtd ? record(schema.optionalProperties) : {}) };
		const update = (key: string, value: unknown): void => {
			const next = { ...record(get()) };
			if (value === undefined) delete next[key];
			else next[key] = value;
			set(next);
		};
		const description = jtd ? record(schema.metadata).description : schema.description;
		const types = jtd
			? [
					"object",
					"array",
					"string",
					"boolean",
					"timestamp",
					"float32",
					"float64",
					"int8",
					"uint8",
					"int16",
					"uint16",
					"int32",
					"uint32",
				]
			: ["object", "array", "string", "number", "integer", "boolean", "null"];
		const schemaType =
			schema.type ??
			(schema.elements ? "array" : schema.properties || schema.optionalProperties ? "object" : undefined);
		return [
			{
				id: "type",
				label: t("overlays.agent_definition_editor.type"),
				value: displayValue(schemaType),
				field: "output",
				activate: () =>
					this.#push(t("overlays.agent_definition_editor.output_type"), () =>
						types.map(type => ({
							id: type,
							label: type,
							value: type === schemaType ? "✓" : "",
							field: "output",
							activate: () => {
								if (!jtd) update("type", type);
								else {
									const next = { ...record(get()) };
									for (const key of [
										"type",
										"elements",
										"values",
										"enum",
										"ref",
										"discriminator",
										"mapping",
										"properties",
										"optionalProperties",
									])
										delete next[key];
									if (type === "object")
										Object.assign(next, {
											properties: schema.properties ?? {},
											optionalProperties: schema.optionalProperties ?? {},
										});
									else if (type === "array") next.elements = schema.elements ?? {};
									else next.type = type;
									set(next);
								}
								this.#pop();
							},
						})),
					),
			},
			{
				id: "description",
				label: t("overlays.agent_definition_editor.description"),
				value: displayValue(description),
				field: "output",
				activate: () =>
					this.#prompt(
						t("overlays.agent_definition_editor.field_description"),
						typeof description === "string" ? description : "",
						value => {
							if (jtd) {
								const metadata = { ...record(record(get()).metadata) };
								if (value) metadata.description = value;
								else delete metadata.description;
								update("metadata", metadata);
							} else update("description", value || undefined);
						},
					),
			},
			...Object.keys(properties).map(name => ({
				id: `property:${name}`,
				label: name,
				value: `${displayValue(record(properties[name]).type)}${jtd ? (Object.hasOwn(record(schema.properties), name) ? t("overlays.agent_definition_editor.required_suffix_jtd") : t("overlays.agent_definition_editor.optional_suffix_jtd")) : Array.isArray(schema.required) && schema.required.includes(name) ? t("overlays.agent_definition_editor.required_suffix_json") : t("overlays.agent_definition_editor.optional_suffix_json")}`,
				field: "output" as const,
				activate: () => this.#schemaProperty(get, set, name, jtd),
			})),
			{
				id: "add-field",
				label: t("overlays.agent_definition_editor.new_output_field"),
				field: "output",
				activate: () =>
					this.#prompt(t("overlays.agent_definition_editor.new_field_name"), "", name => {
						if (!name.trim()) throw new Error("Field name is required");
						const next = { ...record(get()) };
						if (
							Object.hasOwn(record(next.properties), name) ||
							(jtd && Object.hasOwn(record(next.optionalProperties), name))
						)
							throw new Error("That field already exists");
						const bucket = jtd ? "optionalProperties" : "properties";
						if (jtd)
							for (const key of ["type", "elements", "values", "enum", "ref", "discriminator", "mapping"])
								delete next[key];
						else next.type ??= "object";
						next[bucket] = { ...record(next[bucket]), [name]: { type: "string" } };
						set(next);
					}),
			},
			{
				id: "items",
				label: t("overlays.agent_definition_editor.array_item_schema"),
				value: displayValue(jtd ? schema.elements : schema.items),
				field: "output",
				activate: () =>
					this.#push(t("overlays.agent_definition_editor.array_items"), () =>
						this.#schemaRows(
							() => record(get())[jtd ? "elements" : "items"],
							value => update(jtd ? "elements" : "items", value),
							jtd,
						),
					),
			},
			{
				id: "keywords",
				label: jtd
					? t("overlays.agent_definition_editor.jtd_keywords")
					: t("overlays.agent_definition_editor.schema_constraints"),
				field: "output",
				activate: () => this.#jsonObject(t("overlays.agent_definition_editor.schema_keywords"), get, set),
			},
		];
	}

	#schemaProperty(get: () => unknown, set: (value: unknown) => void, initialName: string, jtd = false): void {
		let name = initialName;
		const bucket = (): string =>
			jtd && Object.hasOwn(record(record(get()).optionalProperties), name) ? "optionalProperties" : "properties";
		const childGet = (): unknown => record(record(get())[bucket()])[name];
		const childSet = (value: unknown): void => {
			const root = record(get());
			const key = bucket();
			set({ ...root, [key]: { ...record(root[key]), [name]: value } });
		};
		this.#push(t("overlays.agent_definition_editor.output_field_title", { name: `${name}` }), () => [
			{
				id: "name",
				label: t("overlays.agent_definition_editor.field_name_label"),
				value: name,
				field: "output",
				activate: () =>
					this.#prompt(t("overlays.agent_definition_editor.field_name_prompt"), name, nextName => {
						if (!nextName.trim()) throw new Error("Field name is required");
						const root = record(get());
						const key = bucket();
						const props = { ...record(root[key]) };
						if (
							nextName !== name &&
							(Object.hasOwn(record(root.properties), nextName) ||
								(jtd && Object.hasOwn(record(root.optionalProperties), nextName)))
						)
							throw new Error("That field already exists");
						const value = props[name];
						delete props[name];
						props[nextName] = value;
						set({
							...root,
							[key]: props,
							...(!jtd && Array.isArray(root.required)
								? { required: root.required.map(item => (item === name ? nextName : item)) }
								: {}),
						});
						name = nextName;
					}),
			},
			{
				id: "required",
				label: t("overlays.agent_definition_editor.required"),
				value: jtd
					? bucket() === "properties"
						? "[x]"
						: "[ ]"
					: Array.isArray(record(get()).required) && (record(get()).required as unknown[]).includes(name)
						? "[x]"
						: "[ ]",
				field: "output",
				activate: () => {
					const root = record(get());
					if (jtd) {
						const from = bucket();
						const to = from === "properties" ? "optionalProperties" : "properties";
						const properties = { ...record(root[from]) };
						const value = properties[name];
						delete properties[name];
						set({ ...root, [from]: properties, [to]: { ...record(root[to]), [name]: value } });
					} else {
						const required = Array.isArray(root.required) ? root.required : [];
						set({
							...root,
							required: required.includes(name) ? required.filter(item => item !== name) : [...required, name],
						});
					}
				},
			},
			...this.#schemaRows(childGet, childSet, jtd),
			{
				id: "delete",
				label: t("overlays.agent_definition_editor.remove_field"),
				activate: () => {
					const root = record(get());
					const key = bucket();
					const props = { ...record(root[key]) };
					delete props[name];
					set({
						...root,
						[key]: props,
						...(!jtd && Array.isArray(root.required)
							? { required: root.required.filter(item => item !== name) }
							: {}),
					});
					this.#pop();
				},
			},
		]);
	}

	/** Recursive typed data editor keeps every JSON Schema keyword expressible without YAML. */
	#jsonObject(title: string, get: () => unknown, set: (value: unknown) => void): void {
		this.#push(title, () => [
			...Object.entries(record(get())).map(([key, value]) => ({
				id: key,
				label: key,
				value: displayValue(value),
				field: "output" as const,
				activate: () =>
					this.#jsonValue(
						key,
						() => record(get())[key],
						next => {
							const root = { ...record(get()) };
							if (next === undefined) delete root[key];
							else root[key] = next;
							set(root);
						},
					),
			})),
			{
				id: "add",
				label: t("overlays.agent_definition_editor.new_keyword"),
				field: "output",
				activate: () =>
					this.#prompt(t("overlays.agent_definition_editor.keyword_prompt"), "", key => {
						if (!key.trim()) throw new Error("Keyword is required");
						set({ ...record(get()), [key]: null });
					}),
			},
		]);
	}

	#jsonValue(title: string, get: () => unknown, set: (value: unknown) => void): void {
		this.#push(title, () => [
			{
				id: "text",
				label: t("settings.option.tui.vimModeDisplay.text.label"),
				field: "output",
				value: typeof get() === "string" ? String(get()) : "",
				activate: () => this.#prompt(title, typeof get() === "string" ? String(get()) : "", set),
			},
			{
				id: "number",
				label: t("overlays.agent_definition_editor.number_type"),
				field: "output",
				value: typeof get() === "number" ? String(get()) : "",
				activate: () =>
					this.#prompt(title, typeof get() === "number" ? String(get()) : "", value => {
						const number = Number(value);
						if (!Number.isFinite(number)) throw new Error("Enter a finite number");
						set(number);
					}),
			},
			{
				id: "boolean",
				label: t("overlays.agent_definition_editor.boolean_type"),
				field: "output",
				value: typeof get() === "boolean" ? String(get()) : "",
				activate: () => set(get() !== true),
			},
			{
				id: "null",
				label: t("overlays.agent_definition_editor.null_type"),
				field: "output",
				value: get() === null ? "✓" : "",
				activate: () => set(null),
			},
			{
				id: "object",
				label: t("overlays.agent_definition_editor.object_type"),
				field: "output",
				value:
					get() && typeof get() === "object" && !Array.isArray(get())
						? t("overlays.agent_definition_editor.configured")
						: "",
				activate: () => {
					if (!get() || typeof get() !== "object" || Array.isArray(get())) set({});
					this.#jsonObject(title, get, set);
				},
			},
			{
				id: "array",
				label: t("overlays.agent_definition_editor.array_type"),
				field: "output",
				value: Array.isArray(get())
					? t("overlays.agent_definition_editor.item_count", { length: `${(get() as unknown[]).length}` })
					: "",
				activate: () => {
					if (!Array.isArray(get())) set([]);
					this.#jsonArray(title, get, set);
				},
			},
			{
				id: "delete",
				label: t("overlays.agent_definition_editor.remove_keyword"),
				field: "output",
				activate: () => {
					set(undefined);
					this.#pop();
				},
			},
		]);
	}

	#jsonArray(title: string, get: () => unknown, set: (value: unknown) => void): void {
		const items = (): unknown[] => (Array.isArray(get()) ? (get() as unknown[]) : []);
		this.#push(t("overlays.agent_definition_editor.items_title", { title: `${title}` }), () => [
			...items().map((value, index) => ({
				id: String(index),
				label: `${index + 1}`,
				value: displayValue(value),
				field: "output" as const,
				activate: () =>
					this.#jsonValue(
						`${title}[${index}]`,
						() => items()[index],
						next => {
							const array = [...items()];
							if (next === undefined) array.splice(index, 1);
							else array[index] = next;
							set(array);
						},
					),
			})),
			{
				id: "add",
				label: t("overlays.agent_definition_editor.new_item"),
				field: "output",
				activate: () => set([...items(), null]),
			},
		]);
	}
}
