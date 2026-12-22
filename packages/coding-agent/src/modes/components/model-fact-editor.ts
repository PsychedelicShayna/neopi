import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { MenuKeyReader } from "../../ui/keys/menu-navigation";
import { MenuSearchField } from "../../ui/keys/menu-search-field";
import { editLine, type LineState } from "../../ui/overlays/settings/line-edit";
import { fuzzyRank } from "../../utils/fuzzy";
import {
	MODEL_FACT_FIELDS,
	type ModelFactConfig,
	type ModelFactField,
	type ModelFactOverride,
	type ModelFactProvenance,
	type ModelFactResolution,
	validateModelFactOverrides,
	validateModelFactSources,
} from "../../config/model-facts";

export interface ModelFactEditorProvider {
	id: string;
	models: readonly { id: string; name?: string }[];
}

/** The host owns settings persistence, catalog loading, and model construction. */
export interface ModelFactEditorOptions {
	providers: readonly ModelFactEditorProvider[];
	config: ModelFactConfig;
	provider?: string;
	modelId?: string;
	preview(
		config: ModelFactConfig,
		provider: string,
		modelId: string,
	): ModelFactResolution | Promise<ModelFactResolution>;
	onSave(config: ModelFactConfig): void | Promise<void>;
	onClose(): void;
	/** Available terminal rows, including editor chrome. */
	rows?: number;
}

interface EditorRow {
	id: string;
	label: string;
	activate(): void;
}

const FIELD_LABELS: Record<ModelFactField, string> = {
	cost: "Price per million tokens",
	contextWindow: "Context window",
	maxTokens: "Output cap",
	input: "Input modalities",
	reasoning: "Reasoning",
	efforts: "Effort levels",
};

const LITERAL_HELP: Record<ModelFactField, string> = {
	cost: 'JSON rates per million tokens, e.g. {"input":1,"output":3,"cacheRead":0,"cacheWrite":0}. Other pricing fields may be included.',
	contextWindow: "Token count, or null to clear the limit.",
	maxTokens: "Token count, or null to clear the limit.",
	input: "Comma-separated modalities, e.g. text, image.",
	reasoning: "true or false.",
	efforts: "Comma-separated levels, e.g. low, medium, high, xhigh. Empty removes the ladder.",
};

function display(value: unknown): string {
	if (value === undefined) return "unknown";
	if (Array.isArray(value)) return value.length ? value.join(", ") : "none";
	return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
}

function origin(value: ModelFactProvenance | undefined): string {
	if (!value) return "unknown source";
	if (value.kind === "override") return "literal override";
	const target = value.provider ? `${value.provider}/${value.model ?? ""}` : value.model;
	return [value.kind, value.source, target].filter(Boolean).join(" · ");
}

type Choice = { value: string; label: string };
type EditorField = { label: string; submit(value: string): void } & (
	| { kind: "text"; line: LineState; description: string }
	| { kind: "choice"; items: readonly Choice[]; search: MenuSearchField; index: number }
);

/** Detached draft. Only an explicit Save writes through the host. */
export class ModelFactEditorComponent {
	readonly revision = signal(0);
	readonly #options: ModelFactEditorOptions;
	readonly #keys = new MenuKeyReader();
	#rows: EditorRow[] = [];
	#index = 0;
	#field?: EditorField;
	#fieldError?: string;
	#config: ModelFactConfig;
	#provider: string;
	#modelId: string;
	#preview: ModelFactResolution | undefined;
	#previewError: string | undefined;
	#previewPending = false;
	#previewVersion = 0;
	#saveError: string | undefined;
	#saving = false;
	#disposed = false;

	constructor(options: ModelFactEditorOptions) {
		this.#options = options;
		this.#config = structuredClone(options.config);
		this.#provider = options.provider ?? options.providers[0]?.id ?? "";
		this.#modelId = options.modelId ?? this.#modelIds(this.#provider)[0] ?? "";
		this.#rebuild();
		this.#refreshPreview();
	}

	get filterFocused(): boolean {
		return this.#field?.kind === "text" || !!this.#field?.search.focused;
	}
	get blocksMenuHistory(): boolean {
		return this.#saving;
	}
	get target(): string {
		return (this.#provider || "Choose provider") + "/" + (this.#modelId || "Choose model");
	}
	get field() {
		return this.#field;
	}
	get error() {
		return this.#field ? this.#fieldError : this.#saveError;
	}
	get preview() {
		return this.#previewLines();
	}
	get rows(): readonly EditorRow[] {
		const field = this.#field;
		if (!field) return this.#rows;
		if (field.kind === "text") return [];
		const query = field.search.query;
		const pattern = compileMenuRegex(query);
		const choices = pattern
			? field.items.filter(item => pattern.regex?.test(item.label))
			: query
				? fuzzyRank(field.items, query, item => item.label).map(result => result.item)
				: field.items;
		return choices.map(item => ({
			id: "choice:" + item.value,
			label: item.label,
			activate: () => field.submit(item.value),
		}));
	}
	get index(): number {
		return this.#field?.kind === "choice" ? this.#field.index : this.#index;
	}
	#select(index: number): void {
		if (this.#field?.kind === "choice") this.#field.index = index;
		else this.#index = index;
	}
	#changed(): void {
		this.revision.update(n => n + 1);
	}

	dispose(): void {
		this.#disposed = true;
		this.#previewVersion++;
	}

	#back(): void {
		this.#field = undefined;
		this.#fieldError = undefined;
		this.#keys.reset();
	}

	#text(label: string, initialValue: string, description: string, submit: (value: string) => void): void {
		this.#back();
		this.#field = {
			kind: "text",
			label,
			description,
			line: { text: initialValue, cursor: initialValue.length },
			submit,
		};
	}

	#choose(
		label: string,
		items: readonly Choice[],
		current: string | undefined,
		submit: (value: string) => void,
	): void {
		this.#back();
		this.#field = {
			kind: "choice",
			label,
			items,
			submit,
			search: new MenuSearchField(),
			index: Math.max(
				0,
				items.findIndex(item => item.value === current),
			),
		};
	}

	edit(line: LineState): void {
		if (this.#disposed || this.#field?.kind !== "text") return;
		this.#field.line = line;
		this.#fieldError = undefined;
		this.#changed();
	}

	pick(id: string, activate: boolean): void {
		if (this.#disposed || this.#saving || this.#fieldError) return;
		const rows = this.rows;
		const index = rows.findIndex(row => row.id === id);
		if (index < 0) return;
		this.#select(index);
		if (activate) rows[index]!.activate();
		this.#changed();
	}

	action(id: string): void {
		if (this.#disposed) return;
		const field = this.#field;
		if (id === "close") {
			if (field) this.#back();
			else this.#options.onClose();
		} else if (id === "submit-field" && field?.kind === "text") {
			try {
				field.submit(field.line.text);
			} catch (error) {
				this.#fieldError = error instanceof Error ? error.message : String(error);
			}
		} else if (!field) return this.pick(id, true);
		this.#changed();
	}

	key(key: KeyEvent): boolean {
		if (this.#disposed || key.kind === "release") return false;
		const field = this.#field;
		if (field?.kind === "text") {
			if (key.id === "escape" || key.id === "ctrl+c") this.action("close");
			else if (key.id === "enter") this.action("submit-field");
			else {
				const next = editLine(field.line, key);
				if (next) this.edit(next);
			}
			return true;
		}
		if (field?.search.handle(key)) {
			this.#keys.reset();
			this.#fieldError = compileMenuRegex(field.search.value)?.error;
			field.index = 0;
			this.#changed();
			return true;
		}
		const action = this.#keys.read(key);
		if (!action || action === "pending") return true;
		if (action.kind === "cancel") this.action("close");
		else if (!this.#saving) {
			const rows = this.rows;
			const last = rows.length - 1;
			if (action.kind === "search") field?.search.focus();
			else if (action.kind === "boundary") this.#select(action.edge === "first" ? 0 : Math.max(0, last));
			else if (action.kind === "move" || action.kind === "page" || action.kind === "halfPage") {
				const page = Math.max(3, (this.#options.rows ?? 32) - 16);
				const step = action.kind === "move" ? 1 : action.kind === "page" ? page : Math.floor(page / 2);
				this.#select(Math.max(0, Math.min(last, this.index + action.delta * step)));
			} else if (action.kind === "confirm" || action.kind === "toggle") rows[this.index]?.activate();
			this.#changed();
		}
		return true;
	}

	#modelIds(provider: string): string[] {
		const prefix = `${provider}/`;
		return [
			...new Set([
				...(this.#options.providers.find(item => item.id === provider)?.models.map(item => item.id) ?? []),
				...Object.keys(this.#config.overrides)
					.filter(key => key.startsWith(prefix))
					.map(key => key.slice(prefix.length)),
			]),
		];
	}

	#pickProvider(onSubmit: (provider: string) => void, current = this.#provider): void {
		const providers = [
			...new Set([
				...this.#options.providers.map(item => item.id),
				...Object.keys(this.#config.overrides).map(key => key.slice(0, key.indexOf("/"))),
				...(current ? [current] : []),
			]),
		];
		this.#choose(
			"Choose provider",
			[...providers.map(value => ({ value, label: value })), { value: "", label: "+ Type provider ID" }],
			current,
			value => {
				if (value) onSubmit(value);
				else
					this.#text("Provider ID", "", "A registered provider or extension provider ID.", text => {
						if (!text.trim() || text.includes("/")) throw new Error("Use a non-empty provider ID without '/'.");
						onSubmit(text.trim());
					});
			},
		);
	}

	#pickModel(provider: string, current: string, onSubmit: (model: string) => void): void {
		this.#choose(
			`Choose ${provider} model`,
			[
				...this.#modelIds(provider).map(value => ({ value, label: value })),
				{ value: "", label: "+ Add unlisted model ID" },
			],
			current || undefined,
			value => {
				if (value) onSubmit(value);
				else
					this.#text("Model ID", "", "Use the exact provider model ID. Slashes are allowed.", text => {
						if (!text.trim()) throw new Error("A model ID is required.");
						onSubmit(text.trim());
					});
			},
		);
	}

	#targetChanged(): void {
		this.#back();
		this.#saveError = undefined;
		this.#rebuild();
		this.#refreshPreview();
	}

	#rebuild(): void {
		const override = this.#config.overrides[`${this.#provider}/${this.#modelId}`] ?? {};
		const items: EditorRow[] = [
			{
				id: "enabled",
				label: `Fallback facts: ${this.#config.enabled ? "enabled" : "disabled"}`,
				activate: () => {
					this.#config.enabled = !this.#config.enabled;
					this.#targetChanged();
				},
			},
			{
				id: "sources",
				label: `Source chain: ${this.#config.sources.join(" → ") || "empty"}`,
				activate: () =>
					this.#text(
						"Source chain",
						this.#config.sources.join(", "),
						"Comma-separated source IDs in priority order. Empty disables fallback sources.",
						value => {
							const sources = value
								.split(",")
								.map(item => item.trim())
								.filter(Boolean);
							validateModelFactSources(sources);
							this.#config.sources = sources;
							this.#targetChanged();
						},
					),
			},
			{
				id: "provider",
				label: `Provider: ${this.#provider || "choose"}`,
				activate: () =>
					this.#pickProvider(provider => {
						this.#provider = provider;
						this.#modelId = this.#modelIds(provider)[0] ?? "";
						this.#targetChanged();
					}),
			},
			{
				id: "model",
				label: `Model: ${this.#modelId || "choose or add"}`,
				activate: () => {
					if (!this.#provider) {
						this.#saveError = "Choose a provider first.";
						return;
					}
					this.#pickModel(this.#provider, this.#modelId, model => {
						this.#modelId = model;
						this.#targetChanged();
					});
				},
			},
			...MODEL_FACT_FIELDS.map(field => {
				const value = override[field];
				return {
					id: field,
					label: `${FIELD_LABELS[field]}: ${value === undefined ? "automatic" : typeof value === "object" && value !== null && "from" in value ? `borrow ${value.from}` : `literal ${display(value)}`}`,
					activate: () => this.#editField(field),
				};
			}),
			{ id: "preview", label: "Refresh resolved preview", activate: () => this.#refreshPreview() },
			{
				id: "save",
				label: "Save model facts",
				activate: () => {
					void this.#save();
				},
			},
		];
		this.#rows = items;
	}

	#editField(field: ModelFactField): void {
		if (!this.#provider || !this.#modelId) {
			this.#saveError = "Choose a provider and model first.";
			return;
		}
		const current = this.#config.overrides[`${this.#provider}/${this.#modelId}`]?.[field];
		const mode =
			current === undefined
				? "automatic"
				: typeof current === "object" && current !== null && "from" in current
					? "borrow"
					: "literal";
		this.#choose(
			FIELD_LABELS[field],
			[
				{ value: "automatic", label: "Automatic, use provider then source chain" },
				{ value: "literal", label: "Set a literal value" },
				{ value: "borrow", label: "Borrow only this field from provider/model" },
			],
			mode,
			value => {
				if (value === "automatic") this.#setField(field, undefined);
				else if (value === "borrow")
					this.#pickProvider(provider =>
						this.#pickModel(provider, "", model => {
							this.#setField(field, { from: `${provider}/${model}` });
						}),
					);
				else
					this.#text(FIELD_LABELS[field], this.#literalText(field, current), LITERAL_HELP[field], text => {
						const parsed: unknown =
							field === "input" || field === "efforts"
								? text
										.split(",")
										.map(item => item.trim())
										.filter(Boolean)
								: JSON.parse(text);
						const key = `${this.#provider}/${this.#modelId}`;
						const candidate: unknown = { [key]: { [field]: parsed } };
						validateModelFactOverrides(candidate);
						this.#setField(field, candidate[key]![field]);
					});
			},
		);
	}

	#literalText(field: ModelFactField, current: unknown): string {
		const literal = current !== undefined && !(typeof current === "object" && current !== null && "from" in current);
		const model = this.#preview?.model;
		const value = literal
			? current
			: model
				? field === "efforts"
					? getSupportedEfforts(model)
					: model[field]
				: undefined;
		if (value === undefined) return "";
		if (field === "input" || field === "efforts") return Array.isArray(value) ? value.join(", ") : "";
		return JSON.stringify(value);
	}

	#setField(field: ModelFactField, value: ModelFactOverride[ModelFactField]): void {
		const key = `${this.#provider}/${this.#modelId}`;
		const next: ModelFactOverride = { ...this.#config.overrides[key] };
		if (value === undefined) delete next[field];
		else Object.assign(next, { [field]: value });
		// Keep an empty override: it also registers a model absent from discovery.
		this.#config.overrides[key] = next;
		this.#targetChanged();
	}

	#refreshPreview(): void {
		const version = ++this.#previewVersion;
		this.#preview = undefined;
		this.#previewError = undefined;
		this.#previewPending = false;
		if (!this.#provider || !this.#modelId) return;
		this.#previewPending = true;
		try {
			const result = this.#options.preview(structuredClone(this.#config), this.#provider, this.#modelId);
			void Promise.resolve(result).then(
				preview => {
					if (this.#disposed || version !== this.#previewVersion) return;
					this.#preview = preview;
					this.#previewPending = false;
					this.#changed();
				},
				error => this.#failPreview(version, error),
			);
		} catch (error) {
			this.#failPreview(version, error);
		}
	}

	#failPreview(version: number, error: unknown): void {
		if (this.#disposed || version !== this.#previewVersion) return;
		this.#previewPending = false;
		this.#previewError = error instanceof Error ? error.message : String(error);
		this.#changed();
	}

	#previewLines(): string[] {
		if (this.#previewPending) return ["Resolving preview..."];
		if (this.#previewError) return [`Preview failed: ${this.#previewError}`];
		if (!this.#preview) return ["Choose a provider and model for the resolved preview."];
		const { model, provenance, issues } = this.#preview;
		return [
			this.#config.enabled ? "Resolved preview" : "Resolved preview · disabled, provider facts remain active",
			...MODEL_FACT_FIELDS.map(
				field =>
					`${FIELD_LABELS[field]}: ${display(field === "efforts" ? getSupportedEfforts(model) : model[field])} ← ${origin(provenance[field])}`,
			),
			...issues.map(issue => `Warning: ${issue}`),
		];
	}

	async #save(): Promise<void> {
		if (this.#saving) return;
		this.#saveError = undefined;
		this.#saving = true;
		try {
			if (this.#provider && this.#modelId) this.#config.overrides[`${this.#provider}/${this.#modelId}`] ??= {};
			validateModelFactOverrides(this.#config.overrides);
			validateModelFactSources(this.#config.sources);
			await this.#options.onSave(structuredClone(this.#config));
			if (!this.#disposed) this.#options.onClose();
		} catch (error) {
			this.#saveError = error instanceof Error ? error.message : String(error);
		} finally {
			this.#saving = false;
			if (!this.#disposed) this.#changed();
		}
	}
}
