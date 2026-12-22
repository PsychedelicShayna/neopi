import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedThinkingLevels } from "@oh-my-pi/pi-catalog/model-thinking";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { editorKey, interruptKey } from "../chrome/keybinding-hints";
import { Checklist } from "../components/checklist";
import { type SelectItem, SelectList } from "../components/select-list";
import { matchesAppInterrupt } from "../keybinding-matchers";
import { getKeybindings } from "../keybindings";
import { matchesKey } from "../keys";
import { type SgrMouseEvent, routeSgrMouseInput } from "../mouse";
import { col, span, text } from "../native/describe";
import type { DescribeContext, NativeChild, NativeNode, NativeUiEvent } from "../native/node";
import { actionBar, actionButton } from "../native/overlay";
import { provenanceColor, provenanceGlyph, uiProvenance, uiProvenanceSuffix } from "../theme/provenance";
import { getSelectListTheme, theme } from "../theme/theme";
import { AUTO_THINKING, type ConfiguredThinkingLevel, getConfiguredThinkingLevelMetadata } from "../thinking";
import type { Component, TUI } from "../tui";
import { truncateToWidth } from "../utils";
import { sanitizeDisplaySingleLine } from "./extensions/display-text";
import { HookEditorComponent } from "./hook-editor";
import { buildBrowserItems, ModelBrowser, type ModelBrowserSource } from "./model-browser";

type AuthorOverride = { kind: "once"; selector: string; effort: ConfiguredThinkingLevel };

export type AuthorTarget = { kind: "role" } | AuthorOverride;
export type AuthorGenerationKind = "persona" | "live" | "personality" | "agent" | "advisor";

export interface AuthorRoute {
	selector: string;
	effort: ConfiguredThinkingLevel;
	model?: Model;
}

/** Success-only history for this operator session, never a generation default. */
export class AuthorOverrideMemory {
	readonly #last = new Map<AuthorGenerationKind, AuthorOverride>();

	get(kind: AuthorGenerationKind): AuthorOverride | undefined {
		return this.#last.get(kind);
	}

	remember(kind: AuthorGenerationKind, override: AuthorOverride): void {
		this.#last.set(kind, override);
	}
}

export interface AuthorGenerationDeps {
	browserSource: ModelBrowserSource;
	models: () => Model[];
	preview: (target: AuthorTarget) => AuthorRoute | undefined;
	formatSelector?: (model: Model) => string;
	memory: AuthorOverrideMemory;
	isCurrent?: () => boolean;
}

export interface AuthorGenerationRequest {
	target: AuthorTarget;
	references: readonly string[];
	description: string;
	signal: AbortSignal;
}

export interface AuthorReference {
	id: string;
	label: string;
	description?: string;
}

interface AuthorGenerationOptions<T> {
	kind: AuthorGenerationKind;
	deps: AuthorGenerationDeps;
	destination: string;
	references?: () => Promise<readonly AuthorReference[]>;
	requirement?: "references" | "brief-or-reference" | "brief";
	externalEditor?: (text: string) => Promise<string | null>;
	run: (request: AuthorGenerationRequest) => Promise<T>;
	onResult: (result: T) => void;
	onCancel: () => void;
	requestRender: () => void;
}

const ROLE_TARGET = { kind: "role" } as const;
const PROVENANCE = "author-generation";

type Stage = "home" | "brief" | "references" | "models" | "effort" | "loading" | "running";

/** Owns an author run and its input; the host alone owns the editable result and its Save action. */
export class AuthorGeneration<T> implements Component {
	#active!: SelectList | ModelBrowser | HookEditorComponent;
	#stage: Stage = "home";
	#description = "";
	#references?: Checklist;
	#pending?: AbortController;
	#target: AuthorTarget = ROLE_TARGET;
	#route = "";
	#overrideSelector = "";
	#notice = "";
	#height?: number;
	#headerRows = 0;
	#closed = false;

	constructor(
		private readonly tui: TUI,
		private readonly options: AuthorGenerationOptions<T>,
	) {
		this.#home("brief", false);
	}

	setHeight(height: number): void {
		this.#height = height;
	}

	#availableHeight(): number {
		return this.#height ?? Math.max(1, (this.tui.terminal?.rows ?? 30) - 8);
	}

	#show(stage: Stage, active: SelectList | ModelBrowser | HookEditorComponent, render: boolean): void {
		if (this.#active instanceof HookEditorComponent) this.#active.dispose();
		this.#stage = stage;
		this.#active = active;
		if (render) this.options.requestRender();
	}

	#list(
		items: readonly SelectItem[],
		select: (value: string) => void,
		back: () => void,
		search: boolean = false,
	): SelectList {
		const list = new SelectList(
			items,
			items.length || 1,
			getSelectListTheme(),
			search ? { search: "always" } : undefined,
		);
		list.onSelect = item => {
			if (this.#isLive() && this.#active === list) select(item.value);
		};
		list.onCancel = () => {
			if (this.#isLive() && this.#active === list) back();
		};
		return list;
	}

	#isLive(): boolean {
		return !this.#closed && (this.options.deps.isCurrent?.() ?? true);
	}

	#summarize(target: AuthorTarget, route = this.options.deps.preview(target)): string {
		const source = t(target.kind === "role" ? "overlaysModel.author.role" : "overlaysModel.author.once");
		return route
			? `${source} · ${route.selector} · ${getConfiguredThinkingLevelMetadata(route.effort).label}`
			: `${source} · ${t("overlaysModel.author.unavailable")}`;
	}

	#home(cursor: string, render = true): void {
		this.#route = this.#summarize(this.#target);
		const items: SelectItem[] = [
			{
				value: "brief",
				label: t("overlaysModel.author.brief"),
				description: this.#description.trim() || t("overlaysModel.author.noBrief"),
			},
		];
		if (this.options.references) {
			items.push({
				value: "references",
				label: t("overlaysModel.author.references"),
				description: t("overlaysModel.author.referenceCount", { count: this.#references?.selected?.length ?? 0 }),
			});
		}
		items.push({
			value: "generate",
			label: t(
				this.#target.kind === "role" ? "overlaysModel.author.generateRole" : "overlaysModel.author.generateOnce",
			),
		});
		items.push({ value: "override", label: t("overlaysModel.author.override") });
		if (this.#target.kind === "once") items.push({ value: "use-role", label: t("overlaysModel.author.useRole") });
		const list = this.#list(
			items,
			value => {
				this.#notice = "";
				if (value === "brief") this.#editBrief();
				else if (value === "references") void this.#loadReferences();
				else if (value === "generate") this.start();
				else if (value === "override") this.#showModels();
				else if (value === "use-role") {
					this.#target = ROLE_TARGET;
					this.#home("override");
				}
			},
			() => this.#back(),
		);
		list.setSelectedValue(cursor);
		this.#show("home", list, render);
	}

	#editBrief(): void {
		const editor = new HookEditorComponent(
			this.tui,
			t("overlaysModel.author.brief"),
			this.#description,
			value => {
				if (!this.#isLive()) return;
				this.#description = value;
				this.#home("generate");
			},
			value => {
				if (!this.#isLive()) return;
				this.#description = value;
				this.#home("brief");
			},
			{
				externalEditor: this.options.externalEditor,
				escapeBack: true,
				maxHeight: Math.max(1, this.#availableHeight() - 12),
			},
		);
		editor.focused = true;
		this.#show("brief", editor, true);
	}

	async #loadReferences(): Promise<void> {
		if (this.#references) return this.#showReferences(this.#references);
		const abort = new AbortController();
		this.#pending = abort;
		this.#showWait("loading");
		try {
			const references = await this.options.references?.();
			if (!this.#finishPending(abort)) return;
			this.#references = new Checklist({
				entries: (references ?? []).map(({ id, label, description }) => ({ value: id, label, description })),
				selected: [],
			});
			this.#showReferences(this.#references);
		} catch (error) {
			if (!this.#finishPending(abort)) return;
			this.#fail(error, "references");
		}
	}

	#showReferences(checklist: Checklist): void {
		const done = { value: "references-done", label: t("overlaysModel.author.referencesDone") };
		const list = this.#list(
			[done, ...checklist.items()],
			value => {
				if (value === done.value) this.#home("references");
				else {
					checklist.toggle(value);
					list.setItems([done, ...checklist.items()]);
					list.setSelectedValue(value);
					this.options.requestRender();
				}
			},
			() => this.#back(),
			true,
		);
		this.#show("references", list, true);
	}

	#showModels(): void {
		const { deps, kind } = this.options;
		const role = deps.preview(ROLE_TARGET);
		const remembered = this.#target.kind === "once" ? this.#target : deps.memory.get(kind);
		const rememberedRoute = remembered && deps.preview(remembered);
		const seed = rememberedRoute ?? role;
		if (remembered && !rememberedRoute) this.#notice = t("overlaysModel.author.rememberedUnavailable");
		const items = buildBrowserItems(deps.models());
		if (deps.formatSelector) for (const item of items) item.selector = deps.formatSelector(item.model);
		for (const route of [role, rememberedRoute]) {
			if (route?.model && !items.some(item => item.selector === route.selector)) {
				items.unshift({
					provider: route.model.provider,
					id: route.model.id,
					model: route.model,
					selector: route.selector,
				});
			}
		}
		const browser = new ModelBrowser(deps.browserSource);
		browser.setItems(items);
		if (seed) browser.selectSelector(seed.selector);
		browser.onActivate = item => {
			if (!this.#isLive() || this.#active !== browser) return;
			this.#notice = "";
			this.#showEfforts(item.model, item.selector, item.selector === seed?.selector ? seed.effort : undefined);
		};
		browser.onCancel = () => {
			if (this.#active === browser) this.#back();
		};
		this.#show("models", browser, true);
	}

	#showEfforts(model: Model, selector: string, seeded?: ConfiguredThinkingLevel): void {
		this.#overrideSelector = selector;
		const supported = getSupportedThinkingLevels(model);
		const levels = [
			ThinkingLevel.Inherit,
			...(supported.some(level => level !== ThinkingLevel.Off) ? [AUTO_THINKING] : []),
			...supported,
		] as const;
		const list = this.#list(
			levels.map(level => ({
				value: `effort:${level}`,
				label: getConfiguredThinkingLevelMetadata(level).label,
				description: level === ThinkingLevel.Inherit ? t("overlaysModel.author.inherit") : undefined,
			})),
			value => {
				const effort = levels.find(level => `effort:${level}` === value);
				if (!effort) return;
				const target = { kind: "once", selector, effort } as const;
				if (!this.options.deps.preview(target)) {
					this.#notice = t("overlaysModel.author.overrideUnavailable");
					this.options.requestRender();
					return;
				}
				this.#target = target;
				this.#home("generate");
			},
			() => this.#back(),
		);
		if (seeded !== undefined) list.setSelectedValue(`effort:${seeded}`);
		this.#show("effort", list, true);
	}

	#back(): void {
		if (this.#closed) return;
		if (this.#stage === "home" || !this.#isLive()) {
			this.dispose();
			this.options.onCancel();
			return;
		}
		this.#notice = "";
		switch (this.#stage) {
			case "effort":
				this.#showModels();
				break;
			case "models":
				this.#home("override");
				break;
			case "loading":
			case "running": {
				const cursor = this.#stage === "loading" ? "references" : "generate";
				this.#pending?.abort();
				this.#pending = undefined;
				this.#home(cursor);
				break;
			}
			case "references":
				this.#home("references");
				break;
			case "brief":
				this.#home("brief");
				break;
		}
	}

	#showWait(stage: "loading" | "running"): void {
		this.#show(
			stage,
			this.#list(
				[{ value: "cancel-run", label: t("tui.components.loader.cancel") }],
				() => this.#back(),
				() => this.#back(),
			),
			true,
		);
	}

	#fail(error: unknown, cursor: string): void {
		this.#notice = sanitizeDisplaySingleLine(error instanceof Error ? error.message : String(error));
		this.#home(cursor);
	}

	#finishPending(abort: AbortController): boolean {
		if (this.#pending !== abort || abort.signal.aborted) return false;
		this.#pending = undefined;
		return this.#isLive();
	}

	/** Quick regeneration and the Generate row dispatch through the same contract. */
	start(): void {
		if (!this.#isLive() || this.#pending) return;
		const references = [...(this.#references?.selected ?? [])];
		const description = this.#description;
		const requirement = this.options.requirement;
		if (
			(requirement === "references" && !references.length) ||
			(requirement === "brief" && !description.trim()) ||
			(requirement === "brief-or-reference" && !description.trim() && !references.length)
		) {
			const key =
				requirement === "references"
					? "referenceRequired"
					: requirement === "brief"
						? "briefRequired"
						: "inputRequired";
			this.#notice = t(`overlaysModel.author.${key}`);
			this.options.requestRender();
			return;
		}
		const target = this.#target;
		const route = this.options.deps.preview(target);
		if (!route) {
			this.#notice = t(
				target.kind === "once"
					? "overlaysModel.author.overrideUnavailable"
					: "overlaysModel.author.roleUnavailable",
			);
			this.#home("override");
			return;
		}
		this.#route = this.#summarize(target, route);
		this.#target = ROLE_TARGET;
		this.#notice = "";
		const abort = new AbortController();
		this.#pending = abort;
		this.#showWait("running");
		void this.#run({ target, description, references, signal: abort.signal }, abort);
	}

	async #run(request: AuthorGenerationRequest, abort: AbortController): Promise<void> {
		let result: T;
		try {
			result = await this.options.run(request);
		} catch (error) {
			if (this.#finishPending(abort)) this.#fail(error, "generate");
			return;
		}
		if (!this.#finishPending(abort)) return;
		try {
			this.options.onResult(result);
		} catch (error) {
			if (this.#isLive()) this.#fail(error, "generate");
			return;
		}
		if (request.target.kind === "once") this.options.deps.memory.remember(this.options.kind, request.target);
		this.dispose();
	}

	#header(): string[] {
		const header = [
			t("overlaysModel.author.title"),
			t("overlaysModel.author.destination", { destination: sanitizeDisplaySingleLine(this.options.destination) }),
			this.#route,
		];
		switch (this.#stage) {
			case "models":
				header.push(t("overlaysModel.author.pickModel"));
				break;
			case "effort":
				header.push(t("overlaysModel.author.pickEffort", { model: this.#overrideSelector }));
				break;
			case "references":
				header.push(t("overlaysModel.author.referenceKeys", { toggle: editorKey("tui.select.toggle") }));
				break;
			case "loading":
				header.push(t("overlaysModel.author.loading"));
				break;
			case "running":
				header.push(t("overlaysModel.author.running"));
				break;
		}
		if (this.#notice) header.push(this.#notice);
		return header;
	}

	render(width: number): readonly string[] {
		const header = this.#header();
		this.#headerRows = header.length + 1;
		const provenance = uiProvenanceSuffix("features", PROVENANCE, true);
		const active = this.#active;
		if (active instanceof SelectList || active instanceof ModelBrowser) {
			active.setMaxVisible(
				Math.max(1, this.#availableHeight() - this.#headerRows - (active instanceof ModelBrowser ? 6 : 2)),
			);
		}
		return [
			...header.map((line, index) =>
				truncateToWidth(theme.fg(index === 0 ? "accent" : "dim", line) + (index === 0 ? provenance : ""), width),
			),
			"",
			...active.render(width),
			...(this.#stage === "brief" ? [] : [truncateToWidth(theme.fg("dim", this.#hint()), width)]),
		];
	}

	#hint(): string {
		const cancel = this.#pending ? interruptKey() : editorKey("tui.select.cancel");
		return t(this.#pending ? "overlaysModel.author.cancelHint" : "overlaysModel.author.backHint", { key: cancel });
	}

	describe(_cx?: DescribeContext): NativeNode {
		const [title, ...header] = this.#header();
		const provenance = uiProvenance("features", PROVENANCE);
		const children: NativeChild[] = [
			text([
				span(title, "accent"),
				...(provenance ? [span(` ${provenanceGlyph(provenance)}`, provenanceColor(provenance))] : []),
			]),
			...header.map(line => text([span(sanitizeDisplaySingleLine(line), "muted")])),
			this.#active,
		];
		if (this.#stage !== "brief")
			children.push(
				actionBar([
					actionButton(
						t(this.#pending ? "tui.components.loader.cancel" : "overlays.hook_editor.hook_editor_back"),
						"author-back",
					),
				]),
			);
		return col(children, { gap: "sm" });
	}

	handleInput(data: string): void {
		if (!this.#isLive()) {
			if (matchesKey(data, "escape")) this.#back();
			return;
		}
		const active = this.#active;
		if (data.startsWith("\x1b[<")) {
			routeSgrMouseInput(data, event => {
				this.routeMouse(event, event.row, event.col);
				return true;
			});
			return;
		}
		if (this.#pending && (matchesAppInterrupt(data) || matchesKey(data, "escape"))) return this.#back();
		if (
			this.#stage === "references" &&
			active instanceof SelectList &&
			!active.filterFocused &&
			getKeybindings().matches(data, "tui.select.toggle")
		) {
			const item = active.getSelectedItem();
			if (item?.value.startsWith("item:")) active.onSelect?.(item);
			return;
		}
		active.handleInput(data);
		this.options.requestRender();
	}

	handleNativeEvent(event: NativeUiEvent): void {
		if (event.type === "action" && event.act === "author-back" && this.#stage !== "brief") this.#back();
		else if (this.#isLive()) this.#active.handleNativeEvent(event);
		this.options.requestRender();
	}

	routeMouse(event: SgrMouseEvent, line: number, col: number): void {
		if (!this.#isLive() || line < this.#headerRows) return;
		const active = this.#active;
		if (active instanceof SelectList) active.routeMouse(event, line - this.#headerRows, col);
		else if (active instanceof ModelBrowser) active.routeMouse(event, line - this.#headerRows);
		this.options.requestRender();
	}

	handleWheel(delta: -1 | 1): void {
		if (this.#isLive() && this.#active instanceof SelectList) this.#active.handleWheel(delta);
	}

	pasteText(text: string): void {
		if (this.#isLive() && this.#active instanceof HookEditorComponent) this.#active.pasteText(text);
	}

	invalidate(): void {
		this.#active.invalidate();
	}

	dispose(): void {
		this.#closed = true;
		this.#pending?.abort();
		this.#pending = undefined;
		if (this.#active instanceof HookEditorComponent) this.#active.dispose();
	}
}
