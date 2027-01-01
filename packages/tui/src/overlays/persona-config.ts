/**
 * Fullscreen `/persona` and `/live configure` overlay: a mouse- and
 * keyboard-driven editor for named personas, built on the same frame and
 * primitives as {@link ./chain-config} and {@link ./advisor-config}.
 *
 * The list screen is a two-pane split (persona sidebar on the left, the
 * highlighted persona's definition on the right). Space toggles which persona
 * is active, Delete twice removes one, `s` saves and applies. A detail screen
 * edits one persona's fields. The overlay edits an in-memory
 * {@link PersonaConfigDoc}; disk and session effects flow only through the host
 * `save` callback.
 *
 * Three variants share the overlay: `persona` (session system-prompt personas
 * with a mode, inline or file source, and literal), `live` (instruction sets
 * for the live voice model, including an immutable built-in default) and
 * `personality` (scoped style injections).
 */
import { t } from "@oh-my-pi/pi-utils/i18n";
import {
	AuthorGeneration,
	type AuthorGenerationDeps,
	type AuthorGenerationRequest,
	type AuthorReference,
} from "./author-generation";
import {
	type Component,
	extractPrintableText,
	Input,
	matchesKey,
	replaceTabs,
	routeSgrMouseInput,
	type SelectItem,
	SelectList,
	type SgrMouseEvent,
	type TUI,
	truncateToWidth,
} from "../index";
import { uiProvenanceSuffix } from "../theme/provenance";
import { getSelectListTheme, theme } from "../theme";
import { HookEditorComponent } from "./hook-editor";
import { bottomBorder, divider, dividerSplit, PanelRows, row, topBorder, topBorderSplit } from "../chrome/overlay-box";
import {
	COPY_SCOPE_KEY,
	CopyScopePicker,
	copyScopeHint,
	copyScopeLabel,
	copyScopeProvenance,
	copyScopeTargets,
	scopeCopyName,
} from "../components/copy-to-scope";
import { isLayoutMouseRoutable } from "../components/layout/geometry";
import { SplitPane } from "../components/layout/split-pane";
import { Stack } from "../components/layout/stack";
import { MenuKeyReader, isMenuHistoryParticipant, type MenuNavAction } from "../components/menu-navigation";
import { MenuHelp, menuHintLines } from "../components/menu-hints";
import { adjacentScope, ScopeSection, scopeLabel, type ScopeView } from "../components/scope-section";
import { formatKeyHint } from "../app-keybindings";
import { SETTINGS_FILE_SCOPES, type SettingsFileScope } from "./settings-defs";
import type { SelectListNavigationState } from "../components/select-list";
import { col, node, text } from "../native/describe";
import { provenanceLabel } from "../native/overlay";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";

export type PersonaConfigVariant = "persona" | "live" | "personality";
export type PersonaConfigMode = "replace" | "prepend" | "append" | "literal-substitute";
export const PERSONA_CONFIG_MODES: readonly PersonaConfigMode[] = [
	"replace",
	"prepend",
	"append",
	"literal-substitute",
];

const MODE_DESCRIPTIONS: Record<PersonaConfigMode, string> = {
	get replace() {
		return t("overlaysModel.personaConfig.modeHelp.replace");
	},
	get prepend() {
		return t("overlaysModel.personaConfig.modeHelp.prepend");
	},
	get append() {
		return t("overlaysModel.personaConfig.modeHelp.append");
	},
	get ["literal-substitute"]() {
		return t("overlaysModel.personaConfig.modeHelp.literalSubstitute");
	},
};

export type PersonaSourceField = {
	key: string;
	label: string;
	description?: string;
	enabledBy?: string;
} & (
	| { kind: "boolean"; value: boolean }
	| {
			kind: "choice";
			value: string;
			options: ReadonlyArray<{ value: string; label: string; description?: string }>;
	  }
);

export interface PersonaConfigEntry {
	name: string;
	/** Name the entry has on disk; undefined for entries created in this overlay. */
	originalName?: string;
	/** Copy transactions reserve selected names; explicit new definitions may shadow wider layers. */
	scopedCopy?: true;
	definitionScope?: string;
	/** Immutable bundled entry (the live `default`); may be cloned, never edited. */
	builtin?: boolean;
	/** Personality preset text, retained when a scope overrides the preset. */
	builtinContent?: string;
	/** A bundled entry whose identity is permanent but whose fields can be edited. */
	editableBuiltin?: boolean;
	liveModel?: string;
	liveVoice?: string;
	/** `persona` variant only. */
	mode: PersonaConfigMode;
	/** `persona` variant only; live personas are always inline. */
	sourceKind: "inline" | "file";
	/** Inline persona text, or the live persona's instructions. */
	content: string;
	/** Path relative to the agent directory for file-backed personas. */
	path: string;
	literal: string;
	inheritToTasks: boolean;
	/** `live` variant only: editable context-ingest controls. */
	sources?: PersonaSourceField[];
	/** Lossless normalized settings carrier; the TUI does not inspect it. */
	sourcesRaw?: unknown;
}

export interface PersonaConfigDoc {
	entries: PersonaConfigEntry[];
	/** Name of the active entry; undefined means none (live: the built-in default). */
	active?: string;
	/** The active value previews inheritance; do not write it back when saving definitions. */
	inheritSelection?: true;
	/** Only an explicit selection is persisted when saving definitions. */
	selectionChanged?: true;
	/** Loaded definitions, checked by the host before replacing a scoped roster. */
	definitionSnapshot?: unknown;
	reservedSelections?: readonly string[];
	/** Opaque snapshot of live definitions for stale-draft detection. */
	liveDefinitionSnapshot?: unknown;
	/** Canonical destination loaded by the ordinary Persona editor; kept with draft history. */
	storeDestination?: string | null;
}

export interface PersonaConfigCallbacks {
	apply?: (doc: PersonaConfigDoc) => Promise<string>;
	/** Clear only the scoped selection, leaving unsaved definition edits in the draft. */
	inherit?: () => Promise<{ active?: string; message: string }>;
	preview?: (entry: PersonaConfigEntry) => Promise<string>;
	name?: (initial: string) => Promise<string | undefined>;
	editingScope?: () => SettingsFileScope;
	loadScope?: (scope: SettingsFileScope) => Promise<PersonaConfigDoc>;
	/** Unlike loadScope, staging a copy never changes the editor's write scope. */
	copyScope?: {
		load(scope: SettingsFileScope): Promise<PersonaConfigDoc>;
		/** Signal durability before the host refreshes its definition baseline. */
		save(doc: PersonaConfigDoc, scope: SettingsFileScope, written: () => void): Promise<string>;
		commit(scope: SettingsFileScope): void;
		reservedNames?(): readonly string[];
	};
	readFileSource?: (path: string, scope: SettingsFileScope) => Promise<string>;
	/** Identity of the project and session whose data was loaded. */
	historyTarget?: string;
	/** Ordinary personas in a transcript-less Session exist only in memory. */
	temporarySession?: boolean;
	/** This child closes back to Settings instead of to the composer. */
	returnToSettings?: boolean;
	/**
	 * Persist the doc and apply the active selection. Resolves to a confirmation
	 * shown in the footer; throw to report a failure there instead.
	 */
	save: (doc: PersonaConfigDoc) => Promise<string>;
	close: () => void;
	requestRender: () => void;
}

export interface PersonaGenerationRequest extends AuthorGenerationRequest {
	/** Snapshot of the unsaved draft, so references can include entries not yet on disk. */
	doc: PersonaConfigDoc;
}

/** Live and personality generation adapt selected references; ordinary personas may start from a brief alone. */
export interface PersonaGenerationDeps {
	author: AuthorGenerationDeps;
	references: (doc: PersonaConfigDoc) => Promise<readonly AuthorReference[]>;
	generate: (request: PersonaGenerationRequest) => Promise<string>;
}

export interface PersonaConfigDeps {
	variant: PersonaConfigVariant;
	externalEditor?: (text: string) => Promise<string | null>;
	/** Instructions a new entry starts from (live: the built-in default). */
	newEntryContent?: string;
	/** `live` variant only: client protocol text appended on operator request. */
	protocolLinesText?: string;
	protocolMarker?: string;
	/** `live` variant only: defaults for a newly created entry. */
	newEntrySources?: () => { fields: PersonaSourceField[]; raw: unknown };
	/** Optional authoring; no generation runs until explicitly submitted. */
	generation?: PersonaGenerationDeps;
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?: \((?:migrated|copy)\)(?: [0-9]+)?)*$/;
const PREVIEW_WIDTH = 60;

function previewLineOrNone(text: string | undefined): string {
	if (!text?.trim()) return t("overlaysModel.personaConfig.none");
	const first = replaceTabs(text.trim().split("\n", 1)[0] ?? "");
	return first.length > PREVIEW_WIDTH ? `${first.slice(0, PREVIEW_WIDTH - 1)}…` : first;
}

function wrap(text: string, width: number): string[] {
	if (!text) return [""];
	return Bun.wrapAnsi(replaceTabs(text), Math.max(1, width), { trim: false }).split("\n");
}

type Screen =
	| "list"
	| "detail"
	| "sources"
	| "name"
	| "content"
	| "path"
	| "literal"
	| "liveModel"
	| "liveVoice"
	| "mode";

interface PersonaNavigationContext {
	screen: Screen;
	entryIndex?: number;
	creation?: { content: string; from?: string; sourceIndex?: number };
}

interface PersonaListState {
	navigation: SelectListNavigationState;
	previewScroll: number;
	previewFocused: boolean;
}

interface PersonaNavigationSnapshot {
	context: PersonaNavigationContext;
	/** Editor variant and scope the doc was read from; a snapshot never restores into another. */
	variant: PersonaConfigVariant;
	scope: SettingsFileScope | undefined;
	target?: string;
	/** Pending generated draft, pinned to the editor that produced it until saved or discarded. */
	generatedDraft: number | undefined;
	doc: PersonaConfigDoc;
	dirty: boolean;
	previewScroll: number;
	previewFocused: boolean;
	lists: [string, PersonaListState][];
	content: unknown;
}

let generatedDraftSerial = 0;

export class PersonaConfigOverlayComponent implements Component {
	#tui: TUI;
	#deps: PersonaConfigDeps;
	#cb: PersonaConfigCallbacks;
	#doc: PersonaConfigDoc;
	readonly #scopeSection: ScopeSection | undefined;
	#disposed = false;
	#dirty = false;
	#saving = false;
	/** First Esc on a dirty list arms close; the second discards. */
	#closeArmed = false;
	/** Entry row awaiting a second Delete/Backspace before it is removed. */
	#pendingDelete: number | null = null;

	#screen: Screen = "list";
	#entryIndex: number | undefined;
	#active: Component = new SelectList([], 1, getSelectListTheme(), { search: "always" });
	#footerHint = "";
	readonly #help = new MenuHelp();
	/** One-shot message (save result, validation error) shown until the next screen change. */
	#footerNote: { text: string; tone: "success" | "warning" } | undefined;
	#previewScroll = 0;
	#previewFocused = false;
	#previewRowsLast = 1;
	#previewWidthLast = 1;
	#previewLayoutDirty = true;
	#previewMaxScroll = 0;
	readonly #listStates = new Map<string, PersonaListState>();
	#previousNavigationSnapshot: PersonaNavigationSnapshot | undefined;
	readonly #keys = new MenuKeyReader();
	#navigationContext: PersonaNavigationContext = { screen: "list" };
	#creation: PersonaNavigationContext["creation"];
	#restoringNavigation = false;
	#copyNeedsReopen = false;
	#copyPicker?: CopyScopePicker<{ doc: PersonaConfigDoc; index: number; scope: SettingsFileScope }>;
	/** Mounted over the current page; never a history page, so open and cancel record no visit. */
	#author: AuthorGeneration<string> | undefined;
	/** Unsaved generated draft: history cannot leave or rewind it, and Save keeps the scope it was generated for. */
	#generatedDraft: number | undefined;
	onNavigationVisit?: (page: string, previousSnapshot: unknown) => void;

	#bodyRowsLast = 3;
	#renderActivePane = (width: number, height: number | undefined): readonly string[] => {
		const rows = Math.max(0, Math.floor(height ?? this.#bodyRowsLast));
		if (this.#author) this.#author.setHeight(rows);
		else if (this.#copyPicker) this.#copyPicker.setMaxVisible(Math.max(1, rows - 1));
		else if (this.#active instanceof SelectList) this.#active.setMaxVisible(Math.max(1, rows - 1));
		const lines = [...(this.#author ?? this.#copyPicker ?? this.#active).render(width)];
		while (lines.length < rows) lines.push("");
		return lines.slice(0, rows);
	};
	#renderPreviewPane = (width: number, height: number | undefined): readonly string[] => {
		const rows = Math.max(0, Math.floor(height ?? this.#bodyRowsLast));
		const lines = [...this.#previewWindow(width, rows)];
		while (lines.length < rows) lines.push("");
		return lines.slice(0, rows);
	};
	readonly #split = new SplitPane({
		left: this.#renderActivePane,
		right: this.#renderPreviewPane,
		leftSize: { ratio: 0.34, min: 22, max: 42 },
		prefix: () => `${theme.fg("border", theme.boxRound.vertical)} `,
		divider: () => ` ${theme.fg("border", theme.boxRound.vertical)} `,
		suffix: () => ` ${theme.fg("border", theme.boxRound.vertical)}`,
	});
	readonly #frameTop = new PanelRows();
	readonly #frameScope = new PanelRows();
	readonly #frameDivider = new PanelRows();
	readonly #frameFooter = new PanelRows();
	readonly #frameBottom = new PanelRows();
	readonly #frame = new Stack({
		children: [
			{ content: this.#frameTop, height: 1 },
			{ content: this.#frameScope },
			{ content: this.#split, grow: 1 },
			{ content: this.#frameDivider, height: 1 },
			{ content: this.#frameFooter },
			{ content: this.#frameBottom, height: 1 },
		],
	});

	constructor(tui: TUI, deps: PersonaConfigDeps, doc: PersonaConfigDoc, callbacks: PersonaConfigCallbacks) {
		this.#tui = tui;
		this.#deps = deps;
		this.#cb = callbacks;
		this.#doc = doc;
		const editingScope = callbacks.editingScope;
		if (editingScope) {
			const host = this;
			const view: ScopeView = {
				get scope() {
					return editingScope();
				},
				get isLocked() {
					return host.#scopeLocked();
				},
				get lockReason() {
					return this.isLocked && callbacks.loadScope
						? t("overlaysModel.personaConfig.saveBeforeScope")
						: undefined;
				},
				requestScope: scope => this.#requestScope(scope),
				cycleScope(delta) {
					this.requestScope(adjacentScope(this.scope, delta));
				},
			};
			this.#scopeSection = new ScopeSection(view);
		}
		this.#showList();
	}

	#getNoun(plural = false): string {
		return this.#deps.variant === "personality"
			? plural
				? t("overlaysModel.personaConfig.noun.personalities")
				: t("overlaysModel.personaConfig.noun.personality")
			: this.#deps.variant === "live"
				? plural
					? t("overlaysModel.personaConfig.noun.livePersonas")
					: t("overlaysModel.personaConfig.noun.livePersona")
				: plural
					? t("overlaysModel.personaConfig.noun.personas")
					: t("overlaysModel.personaConfig.noun.persona");
	}

	// ───────────────────────────── render ─────────────────────────────

	render(width: number): readonly string[] {
		const height = Math.max(14, process.stdout.rows || 40);
		const active = this.#active;
		const textFocused =
			active instanceof Input ||
			active instanceof HookEditorComponent ||
			("filterFocused" in active && active.filterFocused === true);
		const copyHint =
			this.#copySource() && !this.#scopeLocked() ? ` · ${COPY_SCOPE_KEY} ${copyScopeLabel("ansi")}` : "";
		const scopeHint =
			this.#scopeSection && !this.#scopeSection.view.isLocked
				? ` · ${formatKeyHint("ctrl+s")}/${formatKeyHint("ctrl+shift+s")} ${t("tui.scope.label")}`
				: "";
		// The mounted author panel carries its own key hints; the list's hints would advertise blocked keys.
		const footerLines = menuHintLines(
			this.#footerNote?.text ??
				(this.#copyPicker
					? `${copyScopeLabel("ansi")} · ${copyScopeHint()}`
					: this.#author
						? ""
						: `${this.#footerHint}${copyHint}${scopeHint}${textFocused ? "" : t("overlaysModel.personaConfig.helpSuffix")}`),
			Math.max(1, width - 4),
			textFocused || this.#author || this.#copyPicker ? "" : undefined,
		);
		if (this.#temporaryPersonaScope() && !this.#author) footerLines.unshift(this.#destination());
		const scopeRows = this.#scopeSection ? 2 : 0;
		const bodyRows = Math.max(3, height - 3 - scopeRows - footerLines.length);
		this.#bodyRowsLast = bodyRows;
		const heading =
			this.#deps.variant === "personality"
				? t("overlaysModel.personaConfig.personalityHeading")
				: this.#deps.variant === "live"
					? t("overlaysModel.personaConfig.liveHeading")
					: t("overlaysModel.personaConfig.personasHeading");
		const title =
			t("overlaysModel.personaConfig.title", {
				heading,
				active: this.#activeLabel(),
				unsaved: this.#dirty ? t("overlaysModel.personaConfig.unsavedSuffix") : "",
				preview:
					this.#screen === "list" && this.#previewFocused ? t("overlaysModel.personaConfig.previewSuffix") : "",
			}) + (this.#deps.variant === "personality" ? uiProvenanceSuffix("features", "personality-editor", true) : "");
		const split = this.#screen === "list" && !this.#author && !this.#copyPicker;
		this.#split.setNarrowPane(split ? undefined : "left");
		this.#split.setSplitAt(split ? 0 : Number.MAX_SAFE_INTEGER);
		this.#split.setHeight(bodyRows);
		const geometry = this.#split.measure(width);
		const isSplit = geometry.mode === "split";
		const leftWidth = geometry.left?.width ?? 0;
		this.#frameTop.setLines([
			isSplit && !this.#scopeSection ? topBorderSplit(width, title, leftWidth) : topBorder(width, title),
		]);
		this.#frameScope.setLines(
			this.#scopeSection
				? [
						row(this.#scopeSection.render(Math.max(1, width - 4), false), width),
						isSplit ? dividerSplit(width, leftWidth) : divider(width),
					]
				: [],
		);
		this.#frameDivider.setLines([isSplit ? dividerSplit(width, leftWidth) : divider(width)]);
		this.#frameFooter.setLines(footerLines.map(line => row(theme.fg(this.#footerNote?.tone ?? "dim", line), width)));
		this.#frameBottom.setLines([bottomBorder(width)]);
		this.#frame.setHeight(bodyRows + 3 + scopeRows + footerLines.length);
		return this.#help.render(this.#frame.render(width), width);
	}

	#activeLabel(): string {
		if (this.#doc.active) return this.#doc.active;
		return this.#deps.variant === "live"
			? t("overlaysModel.personaConfig.default")
			: t("overlaysModel.personaConfig.off");
	}

	// ───────────────────────────── input ─────────────────────────────

	#scopeLocked(): boolean {
		return (
			!this.#cb.loadScope ||
			this.#disposed ||
			this.#screen !== "list" ||
			this.#saving ||
			this.#dirty ||
			this.#copyPicker !== undefined ||
			this.#author !== undefined ||
			this.#help.open ||
			this.#pendingDelete !== null ||
			(this.#active instanceof SelectList && this.#active.filterFocused)
		);
	}

	#requestScope(scope: SettingsFileScope): void {
		if (!this.#cb.loadScope || !this.#scopeSection || scope === this.#scopeSection.view.scope) return;
		if (this.#scopeLocked()) {
			const reason = this.#scopeSection.view.lockReason;
			if (reason) this.#flash(reason);
			return;
		}
		this.#saving = true;
		this.#keys.reset();
		void this.#cb
			.loadScope(scope)
			.then(doc => {
				if (this.#disposed) return;
				this.#doc = doc;
				this.#listStates.clear();
				this.#previewFocused = false;
				this.#showList();
			})
			.catch(error => {
				if (!this.#disposed) this.#flash(String(error));
			})
			.finally(() => {
				this.#saving = false;
				if (!this.#disposed) this.#cb.requestRender();
			});
	}

	handleInput(data: string): void {
		if (this.#author) {
			// Frame-relative pointer routing; everything else, including scope and history keys, belongs to the panel.
			if (data.startsWith("\x1b[<")) routeSgrMouseInput(data, event => this.#routeMouseEvent(event));
			else this.#author.handleInput(data);
			return;
		}
		if (this.#disposed || this.#saving || this.#copyPicker?.saving) return;
		if (this.#copyPicker && !data.startsWith("\x1b[<")) {
			this.#copyPicker.handleInput(data);
			return;
		}
		if (data.startsWith("\x1b[<")) {
			this.#keys.reset();
			routeSgrMouseInput(data, event => this.#routeMouseEvent(event));
			return;
		}
		let active = this.#active;
		if (
			active instanceof Input ||
			active instanceof HookEditorComponent ||
			("filterFocused" in active && active.filterFocused === true)
		) {
			this.#keys.reset();
			const printable = active instanceof Input ? extractPrintableText(data) : undefined;
			if (active instanceof Input && printable !== undefined) active.insertText(printable);
			else active.handleInput?.(data);
			return;
		}
		if (this.#help.handleInput(data)) {
			this.#cb.requestRender();
			return;
		}
		if (this.#scopeSection?.handleInput(data)) return;
		let cancelledDelete = false;
		if (
			this.#screen === "list" &&
			this.#pendingDelete !== null &&
			!matchesKey(data, "delete") &&
			!matchesKey(data, "backspace")
		) {
			const selected = active instanceof SelectList ? active.getSelectedItem()?.value : undefined;
			this.#pendingDelete = null;
			this.#showList(selected);
			active = this.#active;
			cancelledDelete = true;
		}
		if (matchesKey(data, COPY_SCOPE_KEY) && !cancelledDelete) {
			const source = this.#copySource();
			if (source) {
				if (this.#scopeLocked()) this.#flash(t("overlaysModel.personaConfig.saveBeforeScope"));
				else this.#showCopyPicker(source);
				return;
			}
		}
		if (this.#deps.variant === "personality" && this.#screen === "list" && active instanceof SelectList) {
			const match = /^entry:(\d+)$/.exec(active.getSelectedItem()?.value ?? "");
			const index = match ? Number(match[1]) : undefined;
			const entry = index === undefined ? undefined : this.#doc.entries[index];
			if (entry && matchesKey(data, "ctrl+g") && this.#deps.externalEditor) {
				this.#saving = true;
				this.#tui.stop();
				void this.#deps
					.externalEditor(entry.content)
					.then(text => {
						if (text === null || text === entry.content) return;
						entry.content = text;
						if (entry.builtinContent !== undefined) entry.builtin = false;
						this.#dirty = true;
						this.#showList(`entry:${index}`);
					})
					.catch(error => this.#flash(String(error)))
					.finally(() => {
						this.#saving = false;
						this.#tui.start();
						this.#cb.requestRender();
					});
				return;
			}
			if (matchesKey(data, "s")) {
				this.#save();
				return;
			}
			if (matchesKey(data, "a") && this.#cb.apply) {
				if (entry) {
					this.#doc.active = entry.name;
					delete this.#doc.inheritSelection;
				}
				this.#saving = true;
				void this.#cb.apply(this.#doc).then(
					message => {
						this.#saving = false;
						this.#dirty = false;
						this.#generatedDraft = undefined;
						this.#showList(active instanceof SelectList ? active.getSelectedItem()?.value : undefined);
						this.#flash(message, "success");
					},
					error => {
						this.#saving = false;
						this.#flash(String(error));
					},
				);
				return;
			}
			if (entry && matchesKey(data, "e")) {
				this.#showContentEditor(index!);
				return;
			}
			if (entry && matchesKey(data, "v") && this.#cb.preview) {
				this.#saving = true;
				void this.#cb
					.preview(entry)
					.then(text =>
						this.#setScreen(
							"content",
							new HookEditorComponent(
								this.#tui,
								t("overlaysModel.personaConfig.fullPromptPreview"),
								text,
								() => this.#showList(),
								() => this.#showList(),
							),
							"",
						),
					)
					.catch(error => this.#flash(String(error)))
					.finally(() => {
						this.#saving = false;
						this.#cb.requestRender();
					});
				return;
			}
		}
		const action = this.#keys.read(data);
		if (this.#screen === "list" && (action === undefined || action === "pending" || action.kind !== "cancel")) {
			this.#closeArmed = false;
		}
		if (action === "pending") return;
		if (cancelledDelete && action?.kind === "cancel") return;
		if (action?.kind === "horizontal") {
			if (this.#screen === "list") this.#previewFocused = action.delta > 0;
			else if (active instanceof SelectList) {
				if (action.delta < 0) active.onCancel?.();
				else if (this.#screen === "detail") {
					const item = active.getSelectedItem();
					if (
						item &&
						["name", "mode", "path", "literal", "liveModel", "liveVoice", "content", "view", "sources"].includes(
							item.value,
						)
					) {
						active.onSelect?.(item);
					}
				}
			}
			this.#cb.requestRender();
			return;
		}
		if (this.#screen === "list") {
			if (action?.kind === "context") {
				this.#previewFocused = !this.#previewFocused;
				this.#cb.requestRender();
				return;
			}
			if (action?.kind === "search") this.#previewFocused = false;
			if (this.#previewFocused && action && this.#applyPreviewMotion(action)) return;
		}
		if (action?.kind === "toggle" && active instanceof SelectList) {
			const item = active.getSelectedItem();
			if (item?.value === "delete") return;
			if (this.#screen === "list") {
				const match = /^entry:(\d+)$/.exec(item?.value ?? "");
				const entry = match ? this.#doc.entries[Number(match[1])] : undefined;
				if (entry) {
					this.#toggleActive(entry);
					this.#showList(item?.value);
					return;
				}
			}
		}
		if (action && active instanceof SelectList) active.handleNavigation(action);
		else active.handleInput?.(data);
	}

	#applyPreviewMotion(action: MenuNavAction): boolean {
		if (
			action.kind !== "move" &&
			action.kind !== "scroll" &&
			action.kind !== "halfPage" &&
			action.kind !== "page" &&
			action.kind !== "boundary"
		)
			return false;
		if (this.#previewLayoutDirty) {
			const total = this.#previewContent(this.#previewWidthLast).length;
			const rows = this.#bodyRowsLast;
			const contentRows = rows > 1 && total > rows ? rows - 1 : rows;
			this.#previewRowsLast = Math.max(1, contentRows);
			this.#previewMaxScroll = Math.max(0, total - contentRows);
			this.#previewLayoutDirty = false;
		}
		let next = this.#previewScroll;
		switch (action.kind) {
			case "move":
			case "scroll":
				next += action.delta;
				break;
			case "halfPage":
				next += action.delta * Math.max(1, Math.floor(this.#previewRowsLast / 2));
				break;
			case "page":
				next += action.delta * this.#previewRowsLast;
				break;
			case "boundary":
				next = action.edge === "first" ? 0 : this.#previewMaxScroll;
				break;
		}
		this.#previewScroll = Math.max(0, Math.min(this.#previewMaxScroll, next));
		this.#cb.requestRender();
		return true;
	}

	pasteText(text: string): void {
		if (this.#author) return this.#author.pasteText(text);
		if (this.#saving) return;
		if (this.#active instanceof HookEditorComponent) this.#active.pasteText(text);
	}

	#routeMouseEvent(event: SgrMouseEvent): boolean {
		const hit = this.#frame.locate(event.row, event.col);
		if (hit?.content === this.#frameScope) {
			if (hit.line === 0 && event.leftClick && !this.#scopeSection?.view.isLocked)
				this.#scopeSection?.handleClick(hit.col);
			return true;
		}
		if (hit?.content === this.#split) {
			const pane = this.#split.locate(hit.line, hit.col);
			if (this.#author) {
				if (pane?.pane === "left") this.#author.routeMouse(event, pane.line, pane.col);
				return true;
			}
			if (this.#copyPicker) {
				if (pane?.pane === "left") this.#copyPicker.routeMouse(event, pane.line, pane.col);
				return true;
			}
			if (pane?.pane === "right") {
				if (event.leftClick || event.wheel !== null) this.#previewFocused = true;
				if (event.wheel !== null) this.#applyPreviewMotion({ kind: "scroll", delta: event.wheel });
				else if (event.leftClick) this.#cb.requestRender();
				return true;
			}
			if (pane?.pane === "left" && isLayoutMouseRoutable(this.#active)) {
				if (event.leftClick || event.wheel !== null) this.#previewFocused = false;
				this.#active.routeMouse(event, pane.line, pane.col);
				return true;
			}
			return true;
		}
		return false;
	}

	// ───────────────────────────── preview ───────────────────────────

	#previewWindow(bodyWidth: number, rows: number): string[] {
		const lines = this.#previewContent(bodyWidth);
		// Overflow status owns a row; never overwrite a content line at the end.
		const contentRows = rows > 1 && lines.length > rows ? rows - 1 : rows;
		this.#previewWidthLast = bodyWidth;
		this.#previewLayoutDirty = false;
		this.#previewRowsLast = Math.max(1, contentRows);
		const maxScroll = Math.max(0, lines.length - contentRows);
		this.#previewMaxScroll = maxScroll;
		const start = Math.min(this.#previewScroll, maxScroll);
		this.#previewScroll = start;
		const window = lines.slice(start, start + contentRows);
		if (contentRows < rows) {
			window.push(
				start + contentRows < lines.length
					? theme.fg("dim", t("overlaysModel.personaConfig.more", { count: lines.length - contentRows - start }))
					: theme.fg("dim", t("overlaysModel.personaConfig.end")),
			);
		}
		return window;
	}

	#previewContent(bodyWidth: number): string[] {
		const list = this.#active;
		const value = list instanceof SelectList ? (list.getSelectedItem()?.value ?? "") : "";
		const match = /^entry:(\d+)$/.exec(value);
		const entry = match
			? this.#doc.entries[Number(match[1])]
			: this.#entryIndex === undefined
				? undefined
				: this.#doc.entries[this.#entryIndex];
		if (entry && this.#screen === "sources") {
			const field = entry.sources?.find(item => item.key === value);
			return wrap(field?.description ?? "", bodyWidth).map(line =>
				truncateToWidth(theme.fg("muted", line), bodyWidth),
			);
		}
		if (entry && this.#screen === "detail" && value === "sources") {
			return wrap(t("overlaysModel.personaConfig.sourcesPreview"), bodyWidth).map(line =>
				truncateToWidth(theme.fg("muted", line), bodyWidth),
			);
		}
		if (entry && this.#screen === "detail" && value === "append-protocol") {
			return (this.#deps.protocolLinesText ?? "")
				.split("\n")
				.slice(0, 12)
				.map(line => truncateToWidth(theme.fg("muted", replaceTabs(line)), bodyWidth));
		}
		if (entry) return this.#entryPreview(entry, bodyWidth);
		const help =
			value === "add"
				? t("overlaysModel.personaConfig.addPreview", { noun: this.#getNoun() })
				: value === "save"
					? t("overlaysModel.personaConfig.savePreview", { noun: this.#getNoun(true) })
					: value === "inherit"
						? t("overlaysModel.personaConfig.inheritPreview")
						: value === "close"
							? t("overlaysModel.personaConfig.closePreview")
							: "";
		return wrap(help, bodyWidth).map(line => truncateToWidth(theme.fg("muted", line), bodyWidth));
	}

	#entryPreview(entry: PersonaConfigEntry, bodyWidth: number): string[] {
		const active = this.#isActive(entry);
		const lines = [theme.bold(`${active ? "● " : ""}${entry.name}`), ""];
		if (this.#deps.variant === "persona") {
			lines.push(theme.fg("dim", t("overlaysModel.personaConfig.modeValue", { mode: entry.mode })));
			lines.push(
				theme.fg(
					"dim",
					t("overlaysModel.personaConfig.sourceValue", {
						source:
							entry.sourceKind === "file"
								? t("overlaysModel.personaConfig.fileValue", { path: entry.path })
								: t("overlaysModel.personaConfig.inline"),
					}),
				),
			);
			if (entry.mode === "literal-substitute")
				lines.push(
					theme.fg(
						"dim",
						t("overlaysModel.personaConfig.literalValue", {
							value: entry.literal || t("overlaysModel.personaConfig.none"),
						}),
					),
				);
			lines.push(
				theme.fg(
					"dim",
					t("overlaysModel.personaConfig.inheritValue", {
						state: entry.inheritToTasks
							? t("overlaysModel.personaConfig.yes")
							: t("overlaysModel.personaConfig.no"),
					}),
				),
				"",
			);
		} else if (entry.editableBuiltin) {
			lines.push(theme.fg("dim", t("overlaysModel.personaConfig.editableDefault")), "");
		} else if (entry.builtin) {
			lines.push(
				theme.fg(
					"dim",
					this.#deps.variant === "personality"
						? t("overlaysModel.personaConfig.builtInPresetHint")
						: t("overlaysModel.personaConfig.builtInDefaultHint"),
				),
				"",
			);
		}
		if (this.#deps.variant === "live" || entry.sourceKind === "inline") {
			lines.push(
				...(entry.content.trim()
					? wrap(entry.content, bodyWidth)
					: [theme.fg("muted", t("overlaysModel.personaConfig.empty"))]),
			);
		}
		return lines.map(line => truncateToWidth(replaceTabs(line), bodyWidth));
	}

	// ───────────────────────────── helpers ───────────────────────────

	#setScreen(screen: Screen, active: Component, footerHint: string): void {
		const context: PersonaNavigationContext = { screen, entryIndex: this.#entryIndex, creation: this.#creation };
		const changed =
			screen !== this.#navigationContext.screen || context.entryIndex !== this.#navigationContext.entryIndex;
		if (!this.#restoringNavigation && this.#active instanceof SelectList) {
			this.#listStates.set(this.#pageKey(this.#navigationContext), {
				navigation: this.#active.navigationSnapshot(),
				previewScroll: this.#previewScroll,
				previewFocused: this.#previewFocused,
			});
		}
		const previous =
			changed && !this.#restoringNavigation
				? (this.#previousNavigationSnapshot ?? this.navigationSnapshot())
				: undefined;
		this.#previousNavigationSnapshot = undefined;
		const saved = this.#listStates.get(this.#pageKey(context));
		if (saved && active instanceof SelectList) {
			active.restoreNavigation(
				changed ? saved.navigation : { ...saved.navigation, selectedValue: active.getSelectedItem()?.value },
			);
		}
		this.#screen = screen;
		this.#active = active;
		const navigationHint =
			screen === "list"
				? t("overlaysModel.personaConfig.tabPanes")
				: screen === "detail"
					? t("overlaysModel.personaConfig.parentOpen")
					: t("overlaysModel.personaConfig.parent");
		this.#footerHint =
			active instanceof SelectList
				? t("overlaysModel.personaConfig.navigationHint", { navigation: navigationHint, footer: footerHint })
				: footerHint;
		this.#footerNote = undefined;
		this.#previewScroll = saved?.previewScroll ?? 0;
		this.#previewFocused = screen === "list" && saved?.previewFocused === true;
		this.#previewLayoutDirty = true;
		this.#keys.reset();
		if (changed) {
			this.#pendingDelete = null;
			this.#closeArmed = false;
		}
		this.#navigationContext = context;
		if (previous !== undefined)
			this.onNavigationVisit?.(screen === "list" ? "" : `${screen}:${context.entryIndex ?? "new"}`, previous);
		this.#cb.requestRender();
	}

	#pageKey(context: PersonaNavigationContext): string {
		return `${context.screen}:${context.entryIndex ?? "new"}`;
	}

	/**
	 * The fullscreen overlay hides the host's status toasts, so messages land in
	 * the footer until the next screen change.
	 */
	#flash(text: string, tone: "success" | "warning" = "warning"): void {
		this.#footerNote = { text: replaceTabs(text), tone };
		this.#cb.requestRender();
	}

	#isActive(entry: PersonaConfigEntry): boolean {
		if (this.#deps.variant === "persona" && this.#doc.inheritSelection) return false;
		if (this.#doc.active === undefined)
			return this.#deps.variant === "live" && entry.builtin === true && !entry.editableBuiltin;
		return this.#doc.active === entry.name;
	}

	/** Space on an entry: make it active, or deactivate it when it already is. */
	#toggleActive(entry: PersonaConfigEntry): void {
		const wasActive = this.#isActive(entry);
		delete this.#doc.inheritSelection;
		this.#doc.active =
			this.#deps.variant === "personality"
				? entry.name
				: wasActive || (entry.builtin && !entry.editableBuiltin)
					? undefined
					: entry.name;
		if (this.#deps.variant !== "personality") this.#doc.selectionChanged = true;
		this.#dirty = true;
	}

	#entrySummary(entry: PersonaConfigEntry): string {
		if (entry.editableBuiltin) return t("overlaysModel.personaConfig.defaultTranscript");
		if (entry.builtin && this.#deps.variant !== "personality") return t("overlaysModel.personaConfig.builtInDefault");
		if (this.#deps.variant === "personality")
			return entry.builtin
				? t("overlaysModel.personaConfig.builtInPreset")
				: t("overlaysModel.personaConfig.scopeLength", {
						scope: entry.definitionScope ?? t("overlaysModel.personaConfig.new"),
						count: entry.content.length,
					});
		if (this.#deps.variant !== "persona")
			return t("overlaysModel.personaConfig.length", { count: entry.content.length });
		return `${entry.mode} · ${entry.sourceKind === "file" ? replaceTabs(entry.path) || t("overlaysModel.personaConfig.noPath") : t("overlaysModel.personaConfig.inline")}`;
	}

	#sourcesSummary(entry: PersonaConfigEntry): string {
		const labels: string[] = [];
		let advisor = false;
		for (const field of entry.sources ?? []) {
			if (field.kind !== "boolean" || !field.value) continue;
			if (field.key.startsWith("advisorNotes.")) advisor = true;
			else labels.push(field.label);
		}
		if (advisor) labels.push(t("overlaysModel.personaConfig.advisorNotes"));
		return labels.join(", ") || t("overlaysModel.personaConfig.noSources");
	}

	#validationError(): string | null {
		const seen = new Set<string>();
		for (const entry of this.#doc.entries) {
			if (
				!(this.#deps.variant === "personality"
					? entry.name.trim() === entry.name && !!entry.name && !/[\x00-\x1f\x7f]/.test(entry.name)
					: NAME_PATTERN.test(entry.name))
			)
				return t("overlaysModel.personaConfig.nameCharacters", { name: entry.name });
			if (seen.has(entry.name))
				return t("overlaysModel.personaConfig.duplicateEntries", { noun: this.#getNoun(true), name: entry.name });
			seen.add(entry.name);
			if (entry.builtin && !entry.editableBuiltin) continue;
			if (this.#deps.variant === "live" || entry.sourceKind === "inline") {
				if (!entry.content.trim()) return t("overlaysModel.personaConfig.emptyContent", { name: entry.name });
			} else if (!entry.path.trim()) {
				return t("overlaysModel.personaConfig.missingPath", { name: entry.name });
			}
			if (this.#deps.variant === "persona" && entry.mode === "literal-substitute" && !entry.literal)
				return t("overlaysModel.personaConfig.missingLiteral", { name: entry.name });
		}
		return null;
	}

	/** Validate, persist, and rebind the current page by name if a concurrent edit moved its row. */
	#save(): void {
		const problem = this.#validationError();
		if (problem) {
			this.#flash(t("overlaysModel.personaConfig.notSaved", { error: problem }));
			return;
		}
		const selected = this.#active instanceof SelectList ? this.#active.getSelectedItem()?.value : undefined;
		const match = /^entry:(\d+)$/.exec(selected ?? "");
		const index = match ? Number(match[1]) : this.#entryIndex;
		const name = index === undefined ? undefined : this.#doc.entries[index]?.name;
		this.#saving = true;
		this.#flash(t("overlaysModel.personaConfig.saving"), "success");
		void this.#cb.save(this.#doc).then(
			message => {
				this.#saving = false;
				for (const entry of this.#doc.entries) if (!entry.builtin) entry.originalName = entry.name;
				delete this.#doc.selectionChanged;
				this.#dirty = false;
				this.#generatedDraft = undefined;
				let current = index;
				if (index !== undefined && this.#doc.entries[index]?.name !== name) {
					current = this.#doc.entries.findIndex(entry => entry.name === name);
					// Rebinding is not a history visit to the old index in the new document.
					this.#listStates.clear();
					this.#restoringNavigation = true;
				}
				try {
					if (current === undefined) this.#showList(selected);
					else if (current < 0) this.#showList();
					else if (this.#screen === "detail") this.#showDetail(current, selected);
					else if (this.#screen === "sources") this.#showSources(current, selected);
					else this.#showList(`entry:${current}`);
				} finally {
					this.#restoringNavigation = false;
				}
				this.#flash(message, "success");
			},
			err => {
				this.#saving = false;
				this.#flash(
					t("overlaysModel.personaConfig.notSaved", { error: err instanceof Error ? err.message : String(err) }),
				);
			},
		);
	}

	// ───────────────────────────── list ──────────────────────────────

	#showList(selectedValue?: string): void {
		this.#entryIndex = undefined;
		this.#creation = undefined;
		const items: SelectItem[] = this.#doc.entries.map((entry, index) => ({
			value: `entry:${index}`,
			label:
				this.#pendingDelete === index
					? t("overlaysModel.personaConfig.confirmDelete", { name: entry.name })
					: `${this.#isActive(entry) ? "●" : "○"} ${entry.name}`,
			description: this.#pendingDelete === index ? undefined : this.#entrySummary(entry),
		}));
		items.push({ value: "add", label: t("overlaysModel.personaConfig.newEntry", { noun: this.#getNoun() }) });
		if (this.#deps.generation)
			items.push({
				value: "generate",
				label: t("overlaysModel.personaConfig.generateEntry", { noun: this.#getNoun() }),
			});
		items.push({
			value: "save",
			label: this.#cb.apply ? t("overlaysModel.personaConfig.save") : t("overlaysModel.personaConfig.saveApply"),
		});
		if (this.#cb.inherit)
			items.push({
				value: "inherit",
				label: t("overlaysModel.personaConfig.inherit") + uiProvenanceSuffix("features", "persona-inherit", true),
			});
		items.push({ value: "close", label: t("overlaysModel.personaConfig.close") });

		const list = new SelectList(items, Math.max(1, items.length), getSelectListTheme(), { search: "always" });
		if (selectedValue)
			list.setSelectedIndex(
				Math.max(
					0,
					items.findIndex(item => item.value === selectedValue),
				),
			);
		const handleInput = list.handleInput.bind(list);
		list.handleInput = data => {
			if (list.filterFocused) {
				handleInput(data);
				return;
			}
			const selected = list.getSelectedItem()?.value ?? "";
			const match = /^entry:(\d+)$/.exec(selected);
			if (match && (matchesKey(data, "delete") || matchesKey(data, "backspace"))) {
				this.#onDelete(Number(match[1]));
				return;
			}
			if (matchesKey(data, "s")) {
				this.#save();
				return;
			}
			handleInput(data);
		};
		list.onSelectionChange = () => {
			this.#previewScroll = 0;
			this.#previewLayoutDirty = true;
			this.#cb.requestRender();
		};
		list.onSelect = item => this.#onListSelect(item.value);
		list.onCancel = () => this.#requestClose();
		const cancel = t(
			this.#cb.returnToSettings
				? "overlaysModel.personaConfig.backToSettings"
				: "overlaysModel.personaConfig.closeHint",
		);
		this.#setScreen(
			"list",
			list,
			this.#pendingDelete !== null
				? t("overlaysModel.personaConfig.confirmDeleteHint")
				: this.#deps.variant === "personality"
					? t("overlaysModel.personaConfig.personalityListHint", { cancel })
					: t("overlaysModel.personaConfig.listHint", { cancel }),
		);
	}

	#requestClose(): void {
		if (this.#dirty && !this.#closeArmed) {
			this.#closeArmed = true;
			this.#flash(t("overlaysModel.personaConfig.unsavedChanges"));
			return;
		}
		this.#cb.close();
	}

	#onDelete(index: number): void {
		const entry = this.#doc.entries[index];
		if (!entry) return;
		if (entry.builtin) {
			this.#flash(t("overlaysModel.personaConfig.builtinDeleteError"));
			return;
		}
		if (
			this.#deps.variant === "personality" &&
			entry.definitionScope &&
			entry.definitionScope !== this.#cb.editingScope?.()
		) {
			this.#flash(t("overlaysModel.personaConfig.deleteFromScope", { scope: entry.definitionScope }));
			return;
		}
		if (this.#pendingDelete === index) {
			this.#removeEntry(index, entry);
			this.#pendingDelete = null;
			this.#dirty = true;
			this.#showList();
			return;
		}
		this.#pendingDelete = index;
		this.#showList(`entry:${index}`);
	}

	#copySource(): PersonaConfigEntry | undefined {
		if (
			this.#copyNeedsReopen ||
			!this.#cb.copyScope ||
			!this.#cb.loadScope ||
			this.#cb.returnToSettings ||
			!this.#scopeSection ||
			this.#screen !== "list" ||
			!(this.#active instanceof SelectList)
		)
			return undefined;
		const match = /^entry:(\d+)$/.exec(this.#active.getSelectedItem()?.value ?? "");
		return match ? this.#doc.entries[Number(match[1])] : undefined;
	}

	#showCopyPicker(source: PersonaConfigEntry): void {
		const host = this.#cb.copyScope;
		const from = this.#cb.editingScope?.();
		if (!host || !from) return;
		this.#footerNote = undefined;
		this.#keys.reset();
		let written = false;
		let reloaded = false;
		this.#copyPicker = new CopyScopePicker({
			targets: copyScopeTargets(from),
			save: async target => {
				const scope = SETTINGS_FILE_SCOPES.find(id => id === target && id !== from);
				if (!scope) throw new Error(t("overlaysModel.personaConfig.saveBeforeScope"));
				if (scope === "session" && this.#cb.temporarySession) {
					throw new Error(t("overlaysModel.personaConfig.copyUnavailable"));
				}
				const copy = structuredClone(source);
				delete copy.originalName;
				copy.scopedCopy = true;
				delete copy.definitionScope;
				delete copy.builtin;
				delete copy.builtinContent;
				delete copy.editableBuiltin;
				if (copy.sourceKind === "file") {
					// A relative file belongs to its origin; never reinterpret it at the destination.
					copy.content = (await this.#cb.readFileSource?.(copy.path, from)) ?? "";
					copy.sourceKind = "inline";
					copy.path = "";
				}
				if (!copy.content.trim())
					throw new Error(t("overlaysModel.personaConfig.emptyContent", { name: source.name }));
				let doc = await host.load(scope);
				if (this.#doc.storeDestination && this.#doc.storeDestination === doc.storeDestination) {
					throw new Error(t("overlaysModel.personaConfig.definitionsChanged"));
				}
				if (this.#disposed || this.#cb.editingScope?.() !== from)
					throw new Error(t("overlaysModel.personaConfig.definitionsChanged"));
				const occupied = doc.entries.map(entry => entry.name);
				if (doc.active) occupied.push(doc.active);
				occupied.push(...(doc.reservedSelections ?? []));
				occupied.push(...(host.reservedNames?.() ?? []));
				copy.name = scopeCopyName(source.name, occupied);
				const index = doc.entries.push(copy) - 1;
				let refreshError: unknown;
				try {
					await host.save(doc, scope, () => {
						written = true;
					});
				} catch (error) {
					if (!written) throw error;
					doc = await host.load(scope);
					refreshError = error;
					reloaded = true;
				}
				written = true;
				const savedIndex =
					doc.entries[index]?.name === copy.name
						? index
						: doc.entries.findIndex(entry => entry.name === copy.name);
				if (savedIndex < 0) throw refreshError ?? new Error(t("overlaysModel.personaConfig.definitionsChanged"));
				if (savedIndex !== index) reloaded = true;
				doc.entries[savedIndex]!.originalName = copy.name;
				return { doc, index: savedIndex, scope };
			},
			rename: ({ doc, index, scope }) => {
				if (this.#disposed) return;
				host.commit(scope);
				this.#copyPicker = undefined;
				this.#doc = doc;
				this.#listStates.clear();
				// Retire the source filter and history before recording the target name field.
				this.#restoringNavigation = true;
				try {
					this.#showList(`entry:${index}`);
				} finally {
					this.#restoringNavigation = false;
				}
				this.#entryIndex = index;
				this.#showNameEditor(index);
				if (reloaded) this.#flash(t("overlaysModel.personaConfig.copyReloaded"), "success");
			},
			cancel: () => {
				this.#copyPicker = undefined;
				this.#cb.requestRender();
			},
			error: error => {
				this.#copyPicker = undefined;
				this.#copyNeedsReopen = written;
				if (!this.#disposed)
					this.#flash(
						written
							? t("overlaysModel.personaConfig.copyRefreshFailed", { error: String(error) })
							: t("overlaysModel.personaConfig.notSaved", { error: String(error) }),
					);
			},
			requestRender: () => {
				if (!this.#disposed) this.#cb.requestRender();
			},
		});
		this.#cb.requestRender();
	}

	#removeEntry(index: number, entry: PersonaConfigEntry): void {
		if (entry.builtinContent !== undefined) {
			entry.content = entry.builtinContent;
			entry.builtin = true;
			delete entry.definitionScope;
			delete entry.originalName;
		} else {
			this.#doc.entries.splice(index, 1);
			if (this.#isActive(entry)) {
				this.#doc.active = undefined;
				if (this.#deps.variant === "persona" && this.#scopeSection) this.#doc.inheritSelection = true;
				delete this.#doc.selectionChanged;
			}
		}
	}

	#onListSelect(value: string): void {
		if (value === "generate") {
			this.#openAuthor();
			return;
		}
		if (value === "add") {
			this.#showNewEntryEditor();
			return;
		}
		if (value === "save") {
			this.#save();
			return;
		}
		if (value === "inherit" && this.#cb.inherit) {
			this.#saving = true;
			void this.#cb.inherit().then(
				({ active, message }) => {
					this.#saving = false;
					this.#doc.active =
						this.#deps.variant === "live" || this.#doc.entries.some(entry => entry.name === active)
							? active
							: undefined;
					delete this.#doc.selectionChanged;
					this.#doc.inheritSelection = true;
					this.#showList(value);
					this.#flash(message, "success");
				},
				error => {
					this.#saving = false;
					this.#flash(String(error));
				},
			);
			return;
		}
		if (value === "close") {
			this.#requestClose();
			return;
		}
		const match = /^entry:(\d+)$/.exec(value);
		if (match) this.#showDetail(Number(match[1]));
	}

	#uniqueName(base: string): string {
		const taken = new Set(this.#doc.entries.map(entry => entry.name));
		if (!taken.has(base)) return base;
		for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
	}

	#showNewEntryEditor(content = this.#deps.newEntryContent ?? "", from?: string, sourceIndex?: number): void {
		const baseName =
			from === undefined
				? `${this.#deps.variant === "personality" ? "personality" : "persona"}-${this.#doc.entries.length + 1}`
				: `${from}-copy`;
		if (this.#cb.name) {
			this.#saving = true;
			void this.#cb
				.name(this.#uniqueName(baseName))
				.then(name => {
					if (!name) return;
					if (!NAME_PATTERN.test(name) || this.#doc.entries.some(entry => entry.name === name)) {
						this.#flash(t("overlaysModel.personaConfig.invalidName"));
						return;
					}
					this.#doc.entries.push({
						name,
						mode: "replace",
						sourceKind: "inline",
						content,
						path: "",
						literal: "",
						inheritToTasks: false,
					});
					this.#dirty = true;
					this.#showContentEditor(this.#doc.entries.length - 1);
				})
				.catch(error => this.#flash(String(error)))
				.finally(() => {
					this.#saving = false;
					this.#cb.requestRender();
				});
			return;
		}
		this.#entryIndex = undefined;
		this.#creation = { content, from, sourceIndex };
		const sourceEntry = sourceIndex === undefined ? undefined : this.#doc.entries[sourceIndex];
		const fresh = sourceEntry ? undefined : this.#deps.newEntrySources?.();
		const input = new Input();
		input.setValue(this.#uniqueName(baseName));
		input.onSubmit = value => {
			const name = value.trim();
			if (!name) {
				this.#showList("add");
				return;
			}
			if (!NAME_PATTERN.test(name) || this.#doc.entries.some(entry => entry.name === name)) {
				this.#flash(t("overlaysModel.personaConfig.invalidNamedEntry", { name }));
				return;
			}
			this.#doc.entries.push({
				name,
				mode: sourceEntry?.mode ?? "replace",
				sourceKind: sourceEntry?.sourceKind ?? "inline",
				content,
				path: sourceEntry?.path ?? "",
				literal: sourceEntry?.literal ?? "",
				inheritToTasks: sourceEntry?.inheritToTasks ?? false,
				liveModel: sourceEntry?.liveModel,
				liveVoice: sourceEntry?.liveVoice,
				sources: sourceEntry ? structuredClone(sourceEntry.sources) : fresh?.fields,
				sourcesRaw: structuredClone(sourceEntry ? sourceEntry.sourcesRaw : fresh?.raw),
			});
			this.#dirty = true;
			this.#showDetail(this.#doc.entries.length - 1);
		};
		input.onEscape = () => this.#showList("add");
		this.#setScreen("name", input, t("overlaysModel.personaConfig.newEntryHint", { noun: this.#getNoun() }));
	}

	#temporaryPersonaScope(): boolean {
		return (
			this.#deps.variant !== "personality" &&
			this.#cb.temporarySession === true &&
			this.#cb.editingScope?.() === "session"
		);
	}

	/** Where Save will write the generated draft; the destination is fixed while the panel is mounted. */
	#destination(): string {
		if (this.#temporaryPersonaScope()) return t("overlaysModel.advisorScopes.volatileSessionSettings");
		if (this.#deps.variant === "persona") {
			return t("overlaysModel.personaConfig.destinationPersona", {
				scope: scopeLabel(this.#cb.editingScope?.() ?? "global"),
			});
		}
		if (this.#deps.variant === "live")
			return t("overlaysModel.personaConfig.destinationLive", {
				scope: scopeLabel(this.#cb.editingScope?.() ?? "global"),
			});
		return t("overlaysModel.personaConfig.destinationPersonality", {
			scope: scopeLabel(this.#cb.editingScope?.() ?? "project"),
		});
	}

	#openAuthor(): void {
		const deps = this.#deps.generation;
		if (!deps || this.#author) return;
		this.#keys.reset();
		this.#footerNote = undefined;
		this.#author = new AuthorGeneration<string>(this.#tui, {
			kind: this.#deps.variant,
			deps: deps.author,
			destination: this.#destination(),
			references: () => deps.references(structuredClone(this.#doc)),
			// Live and personality adapt selected examples; an ordinary persona may start from a brief alone.
			requirement: this.#deps.variant === "persona" ? "brief-or-reference" : "references",
			externalEditor: this.#deps.externalEditor,
			run: async request => {
				const content = await deps.generate({ ...request, doc: structuredClone(this.#doc) });
				if (!content.trim()) throw new Error(t("overlaysModel.personaConfig.emptyGenerator"));
				return content;
			},
			onResult: content => {
				this.#author = undefined;
				this.#generatedDraft = ++generatedDraftSerial;
				const fresh = this.#deps.newEntrySources?.();
				this.#doc.entries.push({
					name: this.#uniqueName("generated-persona"),
					mode: "replace",
					sourceKind: "inline",
					content,
					path: "",
					literal: "",
					inheritToTasks: false,
					sources: fresh?.fields,
					sourcesRaw: fresh?.raw,
				});
				this.#dirty = true;
				this.#showDetail(this.#doc.entries.length - 1, "name");
			},
			onCancel: () => {
				this.#author = undefined;
				this.#keys.reset();
				this.#cb.requestRender();
			},
			requestRender: () => this.#cb.requestRender(),
		});
		this.#cb.requestRender();
	}

	// ───────────────────────────── detail ────────────────────────────

	#showDetail(index: number, selectedField?: string): void {
		const entry = this.#doc.entries[index];
		if (!entry) {
			this.#showList();
			return;
		}
		this.#entryIndex = index;
		this.#creation = undefined;
		const items: SelectItem[] = [];
		if (entry.editableBuiltin) {
			items.push(
				{
					value: "active",
					label: t("overlaysModel.personaConfig.regularLive"),
					description: this.#isActive(entry)
						? t("overlaysModel.personaConfig.enabled")
						: t("overlaysModel.personaConfig.disabled"),
				},
				{
					value: "content",
					label: t("overlaysModel.personaConfig.systemPrompt"),
					description: previewLineOrNone(entry.content),
				},
				{
					value: "liveModel",
					label: t("overlaysModel.personaConfig.requestedModel"),
					description: entry.liveModel || t("overlaysModel.personaConfig.codexDefault"),
				},
				{
					value: "liveVoice",
					label: t("overlaysModel.personaConfig.voice"),
					description: entry.liveVoice || t("overlaysModel.personaConfig.codexDefault"),
				},
				{
					value: "sources",
					label: t("overlaysModel.personaConfig.contextSources"),
					description: this.#sourcesSummary(entry),
				},
				{ value: "back", label: t("overlaysModel.personaConfig.back") },
			);
		} else if (entry.builtin) {
			items.push(
				{
					value: "active",
					label: t("overlaysModel.personaConfig.active"),
					description: this.#isActive(entry)
						? t("overlaysModel.personaConfig.enabled")
						: t("overlaysModel.personaConfig.disabled"),
				},
				{
					value: entry.builtinContent === undefined ? "view" : "content",
					label:
						entry.builtinContent === undefined
							? t("overlaysModel.personaConfig.instructions")
							: t("overlaysModel.personaConfig.overrideBuiltin"),
					description:
						entry.builtinContent === undefined ? t("overlaysModel.personaConfig.readOnlyHint") : undefined,
				},
			);
			if (this.#deps.variant === "live") {
				items.push({
					value: "sources",
					label: t("overlaysModel.personaConfig.contextSources"),
					description: this.#sourcesSummary(entry),
				});
			}
			items.push(
				{ value: "clone", label: t("overlaysModel.personaConfig.cloneCustomize") },
				{ value: "back", label: t("overlaysModel.personaConfig.back") },
			);
		} else {
			items.push(
				...(entry.builtinContent === undefined
					? [{ value: "name", label: t("overlaysModel.personaConfig.name"), description: entry.name }]
					: []),
				{
					value: "active",
					label: t("overlaysModel.personaConfig.active"),
					description: this.#isActive(entry)
						? t("overlaysModel.personaConfig.enabled")
						: t("overlaysModel.personaConfig.disabled"),
				},
			);
			if (this.#deps.variant === "persona") {
				items.push(
					{ value: "mode", label: t("overlaysModel.personaConfig.mode"), description: entry.mode },
					{
						value: "source",
						label: t("overlaysModel.personaConfig.source"),
						description: this.#temporaryPersonaScope()
							? t("overlaysModel.personaConfig.temporaryInlineOnly")
							: entry.sourceKind,
					},
				);
				if (entry.sourceKind === "file") {
					items.push({
						value: "path",
						label: t("overlaysModel.personaConfig.filePath"),
						description: replaceTabs(entry.path) || t("overlaysModel.personaConfig.none"),
					});
				} else {
					items.push({
						value: "content",
						label: t("overlaysModel.personaConfig.content"),
						description: previewLineOrNone(entry.content),
					});
				}
				if (entry.mode === "literal-substitute") {
					items.push({
						value: "literal",
						label: t("overlaysModel.personaConfig.literal"),
						description: replaceTabs(entry.literal) || t("overlaysModel.personaConfig.none"),
					});
				}
				items.push({
					value: "inherit",
					label: t("overlaysModel.personaConfig.inheritToTasks"),
					description: entry.inheritToTasks
						? t("overlaysModel.personaConfig.enabled")
						: t("overlaysModel.personaConfig.disabled"),
				});
			} else if (this.#deps.variant === "personality") {
				items.push({
					value: "content",
					label: t("overlaysModel.personaConfig.instructions"),
					description: previewLineOrNone(entry.content),
				});
			} else {
				items.push(
					{
						value: "content",
						label: t("overlaysModel.personaConfig.instructions"),
						description: previewLineOrNone(entry.content),
					},
					{
						value: "sources",
						label: t("overlaysModel.personaConfig.contextSources"),
						description: this.#sourcesSummary(entry),
					},
					{
						value: "append-protocol",
						label: t("overlaysModel.personaConfig.appendProtocol"),
						description: entry.content.includes(this.#deps.protocolMarker ?? "<client-protocol>")
							? t("overlaysModel.personaConfig.alreadyPresentLower")
							: t("overlaysModel.personaConfig.appendProtocolDescription"),
					},
				);
			}
			items.push(
				{ value: "clone", label: t("overlaysModel.personaConfig.clone") },
				{ value: "delete", label: t("overlaysModel.personaConfig.deleteEntry", { noun: this.#getNoun() }) },
				{ value: "back", label: t("overlaysModel.personaConfig.back") },
			);
		}
		const list = new SelectList(items, Math.max(1, items.length), getSelectListTheme(), { search: "always" });
		if (selectedField)
			list.setSelectedIndex(
				Math.max(
					0,
					items.findIndex(item => item.value === selectedField),
				),
			);
		const handleInput = list.handleInput.bind(list);
		list.handleInput = data => {
			if (list.filterFocused) {
				handleInput(data);
				return;
			}
			if (matchesKey(data, "s")) {
				this.#save();
				return;
			}
			handleInput(data);
		};
		list.onSelect = item => this.#onDetailSelect(index, item.value);
		list.onCancel = () => this.#showList(`entry:${index}`);
		this.#setScreen("detail", list, t("overlaysModel.personaConfig.editHint", { name: entry.name }));
	}

	#onDetailSelect(index: number, field: string): void {
		const entry = this.#doc.entries[index];
		if (!entry) {
			this.#showList();
			return;
		}
		switch (field) {
			case "name":
				this.#showNameEditor(index);
				return;
			case "active":
				this.#toggleActive(entry);
				this.#showDetail(index, field);
				return;
			case "mode":
				this.#showModePicker(index);
				return;
			case "source":
				if (entry.sourceKind === "inline" && this.#temporaryPersonaScope()) {
					this.#flash(t("overlaysModel.personaConfig.temporaryInlineOnly"));
					return;
				}
				entry.sourceKind = entry.sourceKind === "inline" ? "file" : "inline";
				this.#dirty = true;
				this.#showDetail(index, field);
				return;
			case "inherit":
				entry.inheritToTasks = !entry.inheritToTasks;
				this.#dirty = true;
				this.#showDetail(index, field);
				return;
			case "content":
				this.#showContentEditor(index);
				return;
			case "view":
				this.#showContentEditor(index, true);
				return;
			case "sources":
				this.#showSources(index);
				return;
			case "append-protocol": {
				const marker = this.#deps.protocolMarker ?? "<client-protocol>";
				const protocol = this.#deps.protocolLinesText;
				let note: { text: string; tone?: "success" | "warning" };
				if (!protocol) {
					note = { text: t("overlaysModel.personaConfig.protocolUnavailable") };
				} else if (entry.content.includes(marker)) {
					note = { text: t("overlaysModel.personaConfig.alreadyPresent") };
				} else {
					entry.content = `${entry.content.trimEnd()}\n\n${protocol.trim()}\n`;
					this.#dirty = true;
					note = { text: t("overlaysModel.personaConfig.protocolAppended"), tone: "success" };
				}
				this.#showDetail(index, field);
				this.#flash(note.text, note.tone);
				return;
			}
			case "path":
				this.#showFieldEditor(index, "path", this.#pathHint());
				return;
			case "liveModel":
			case "liveVoice":
				this.#showFieldEditor(index, field, t("overlaysModel.personaConfig.codexDefaultHint"));
				return;
			case "literal":
				this.#showFieldEditor(index, "literal", t("overlaysModel.personaConfig.literalHint"));
				return;
			case "clone":
				this.#showNewEntryEditor(entry.content, entry.name, index);
				return;
			case "delete":
				this.#previousNavigationSnapshot = this.navigationSnapshot();
				this.#pendingDelete = null;
				this.#removeEntry(index, entry);
				this.#dirty = true;
				this.#showList();
				return;
			default:
				this.#showList(`entry:${index}`);
		}
	}

	#showSources(index: number, selectedKey?: string): void {
		const entry = this.#doc.entries[index];
		if (!entry) return this.#showList();
		const fields = entry.sources ?? [];
		const isEnabled = (field: PersonaSourceField): boolean => {
			if (!field.enabledBy) return true;
			const controller = fields.find(candidate => candidate.key === field.enabledBy);
			return controller?.kind === "boolean" && controller.value;
		};
		const choiceOptions = (field: Extract<PersonaSourceField, { kind: "choice" }>) => {
			if (field.options.some(option => option.value === field.value)) return field.options;
			return [
				{ value: field.value, label: t("overlaysModel.personaConfig.custom", { value: field.value }) },
				...field.options,
			];
		};
		const items: SelectItem[] = fields.map(field => {
			const enabled = isEnabled(field);
			const controller = field.enabledBy ? fields.find(candidate => candidate.key === field.enabledBy) : undefined;
			const dependency = controller
				? t("overlaysModel.personaConfig.requires", { label: controller.label })
				: undefined;
			const selectedLabel =
				field.kind === "choice"
					? (choiceOptions(field).find(option => option.value === field.value)?.label ?? field.value)
					: undefined;
			const label =
				field.kind === "boolean" ? `${field.value ? "●" : "○"} ${field.label}` : `${field.label}: ${selectedLabel}`;
			return {
				value: field.key,
				label: enabled ? label : theme.fg("dim", label),
				description: enabled ? undefined : dependency,
			};
		});
		items.push({ value: "back", label: t("overlaysModel.personaConfig.back") });
		const list = new SelectList(items, Math.max(1, items.length), getSelectListTheme(), { search: "always" });
		if (selectedKey) {
			list.setSelectedIndex(
				Math.max(
					0,
					items.findIndex(item => item.value === selectedKey),
				),
			);
		}
		const select = (key: string) => {
			if (key === "back") {
				this.#showDetail(index, "sources");
				return;
			}
			const field = fields.find(candidate => candidate.key === key);
			if (!field || !isEnabled(field)) return;
			if (field.kind === "boolean") {
				field.value = !field.value;
			} else {
				const options = choiceOptions(field);
				const current = options.findIndex(option => option.value === field.value);
				field.value = options[(current + 1) % options.length]?.value ?? field.value;
			}
			this.#dirty = true;
			this.#showSources(index, key);
		};
		const handleInput = list.handleInput.bind(list);
		list.handleInput = data => {
			if (list.filterFocused) {
				handleInput(data);
				return;
			}
			if (matchesKey(data, "s")) {
				this.#save();
				return;
			}
			handleInput(data);
		};
		list.onSelect = item => select(item.value);
		list.onCancel = () => this.#showDetail(index, "sources");
		this.#entryIndex = index;
		this.#setScreen("sources", list, t("overlaysModel.personaConfig.sourcesHint"));
	}

	#showNameEditor(index: number): void {
		const entry = this.#doc.entries[index];
		if (!entry) return this.#showList();
		const input = new Input();
		input.setValue(entry.name);
		input.onSubmit = value => {
			const name = value.trim();
			if (name && name !== entry.name) {
				if (
					(entry.originalName || entry.scopedCopy) &&
					(this.#doc.active === name ||
						this.#doc.reservedSelections?.includes(name) ||
						this.#cb.copyScope?.reservedNames?.().includes(name))
				) {
					this.#flash(t("overlaysModel.personaConfig.selectionConflict"));
					return;
				}
				if (
					(this.#deps.variant === "personality" ? /[\x00-\x1f\x7f]/.test(name) : !NAME_PATTERN.test(name)) ||
					this.#doc.entries.some(other => other.name === name)
				) {
					this.#flash(t("overlaysModel.personaConfig.invalidNamedEntry", { name }));
					return;
				}
				if (this.#isActive(entry) && !this.#doc.inheritSelection) {
					this.#doc.active = name;
					if (this.#deps.variant === "live") this.#doc.selectionChanged = true;
				}
				entry.name = name;
				this.#dirty = true;
			}
			this.#showDetail(index, "name");
		};
		input.onEscape = () => this.#showDetail(index, "name");
		this.#setScreen("name", input, t("overlaysModel.personaConfig.nameHint"));
	}

	#pathHint(): string {
		const scope = this.#cb.editingScope?.();
		return t(
			scope === "project"
				? "overlaysModel.personaConfig.projectPathHint"
				: scope === "session"
					? "overlaysModel.personaConfig.sessionPathHint"
					: "overlaysModel.personaConfig.pathHint",
		);
	}

	#showFieldEditor(index: number, field: "path" | "literal" | "liveModel" | "liveVoice", hint: string): void {
		const entry = this.#doc.entries[index];
		if (!entry) return this.#showList();
		const input = new Input();
		input.setValue(entry[field] ?? "");
		input.onSubmit = value => {
			entry[field] = field === "literal" ? value : value.trim();
			this.#dirty = true;
			this.#showDetail(index, field);
		};
		input.onEscape = () => this.#showDetail(index, field);
		this.#setScreen(field, input, t("overlaysModel.personaConfig.saveFieldHint", { hint }));
	}

	#showModePicker(index: number): void {
		const entry = this.#doc.entries[index];
		if (!entry) return this.#showList();
		const items: SelectItem[] = PERSONA_CONFIG_MODES.map(mode => ({
			value: mode,
			label: mode,
			description: MODE_DESCRIPTIONS[mode],
		}));
		const list = new SelectList(items, items.length, getSelectListTheme(), { search: "always" });
		list.setSelectedIndex(Math.max(0, PERSONA_CONFIG_MODES.indexOf(entry.mode)));
		list.onSelect = item => {
			entry.mode = item.value as PersonaConfigMode;
			this.#dirty = true;
			this.#showDetail(index, "mode");
		};
		list.onCancel = () => this.#showDetail(index, "mode");
		this.#setScreen("mode", list, t("overlaysModel.personaConfig.modeHint"));
	}

	#showContentEditor(index: number, readOnly = false): void {
		const entry = this.#doc.entries[index];
		if (!entry) return this.#showList();
		const label =
			this.#deps.variant === "live"
				? t("overlaysModel.personaConfig.instructions")
				: t("overlaysModel.personaConfig.content");
		const field = readOnly ? "view" : "content";
		const editor = new HookEditorComponent(
			this.#tui,
			readOnly
				? t("overlaysModel.personaConfig.readOnlyHeading", { label, name: entry.name })
				: `${label} — ${entry.name}`,
			entry.content,
			value => {
				if (!readOnly && value !== entry.content) {
					entry.content = value;
					if (entry.builtinContent !== undefined) entry.builtin = false;
					this.#dirty = true;
				}
				this.#showDetail(index, field);
			},
			() => this.#showDetail(index, field),
			{ externalEditor: this.#deps.externalEditor, menuHistory: true },
		);
		this.#setScreen("content", editor, "");
	}

	get blocksMenuHistory(): boolean {
		return (
			this.#saving ||
			this.#copyPicker !== undefined ||
			this.#author !== undefined ||
			(isMenuHistoryParticipant(this.#active) && this.#active.blocksMenuHistory === true)
		);
	}

	/**
	 * A pending generated draft may move only between pages showing that same draft; never leave or rewind it.
	 * History can cross saved or discarded drafts without restoring their data.
	 */
	menuHistoryBlockedReason(snapshot: unknown): string | undefined {
		if (this.#copyPicker) return t("overlaysModel.personaConfig.saveBeforeScope");
		const state =
			typeof snapshot === "object" && snapshot !== null ? (snapshot as PersonaNavigationSnapshot) : undefined;
		if (this.#dirty && this.#generatedDraft === undefined && (!state || state.target !== this.#cb.historyTarget))
			return t("overlaysModel.personaConfig.historyUnsavedChanges");
		if (state && state.variant !== this.#deps.variant) return t("overlaysModel.personaConfig.historyOtherEditor");
		// A clean menu can cross a retired target or generated draft using its own roster.
		if (!this.#dirty && state && (state.target !== this.#cb.historyTarget || state.generatedDraft !== undefined))
			return undefined;
		const otherScope = state && this.#otherScopeReason(state);
		if (otherScope) return otherScope;
		if (this.#generatedDraft === undefined) return undefined;
		if (
			state?.generatedDraft === this.#generatedDraft &&
			state.dirty === this.#dirty &&
			Bun.deepEquals(state.doc, this.#doc)
		)
			return undefined;
		return t("overlaysModel.personaConfig.historyGeneratedDraft");
	}

	onMenuHistoryBlocked(reason: string): void {
		this.#flash(reason);
	}

	#isRetiredSnapshot(state: PersonaNavigationSnapshot): boolean {
		return (
			state.target !== this.#cb.historyTarget ||
			(state.generatedDraft !== undefined && state.generatedDraft !== this.#generatedDraft) ||
			(state.dirty && !this.#dirty) ||
			!Bun.deepEquals(state.doc, this.#doc)
		);
	}

	#otherScopeReason(state: PersonaNavigationSnapshot): string | undefined {
		if (state.scope === this.#cb.editingScope?.()) return undefined;
		return state.scope === undefined
			? t("overlaysModel.personaConfig.historyOtherEditor")
			: t("overlaysModel.personaConfig.historyOtherScope", { scope: scopeLabel(state.scope) });
	}

	navigationSnapshot(): PersonaNavigationSnapshot {
		return {
			context: structuredClone(this.#navigationContext),
			variant: this.#deps.variant,
			scope: this.#cb.editingScope?.(),
			target: this.#cb.historyTarget,
			generatedDraft: this.#generatedDraft,
			doc: structuredClone(this.#doc),
			dirty: this.#dirty,
			previewScroll: this.#previewScroll,
			previewFocused: this.#previewFocused,
			lists: structuredClone([...this.#listStates]),
			content:
				this.#active instanceof Input
					? { value: this.#active.getValue(), cursor: this.#active.getCursor() }
					: isMenuHistoryParticipant(this.#active)
						? this.#active.navigationSnapshot()
						: undefined,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (this.#author) return;
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as PersonaNavigationSnapshot;
		if (!state.context || !state.doc || !Array.isArray(state.doc.entries)) return;
		// Same guard as the history preflight: no cross-scope restore, no retired or rewound generated draft.
		const blocked = this.menuHistoryBlockedReason(state);
		if (blocked) {
			this.#flash(blocked);
			return;
		}
		this.#restoringNavigation = true;
		this.#keys.reset();
		try {
			this.#pendingDelete = null;
			this.#closeArmed = false;
			if (this.#isRetiredSnapshot(state)) {
				// Move through the retired history entry using the current document, never its old fields or indexes.
				this.#showList();
				return;
			}
			this.#listStates.clear();
			for (const [key, value] of state.lists ?? []) this.#listStates.set(key, structuredClone(value));
			this.#entryIndex = state.context.entryIndex;
			this.#creation = state.context.creation;
			const index = state.context.entryIndex;
			switch (state.context.screen) {
				case "detail":
					if (index !== undefined) this.#showDetail(index);
					else this.#showList();
					break;
				case "sources":
					if (index !== undefined) this.#showSources(index);
					else this.#showList();
					break;
				case "name":
					if (index !== undefined) this.#showNameEditor(index);
					else
						this.#showNewEntryEditor(
							state.context.creation?.content,
							state.context.creation?.from,
							state.context.creation?.sourceIndex,
						);
					break;
				case "mode":
					if (index !== undefined) this.#showModePicker(index);
					else this.#showList();
					break;
				case "liveModel":
				case "liveVoice":
				case "path":
				case "literal":
					if (index !== undefined)
						this.#showFieldEditor(
							index,
							state.context.screen,
							state.context.screen === "path"
								? this.#pathHint()
								: state.context.screen === "literal"
									? t("overlaysModel.personaConfig.literalHint")
									: t("overlaysModel.personaConfig.codexDefaultHint"),
						);
					else this.#showList();
					break;
				case "content":
					if (index !== undefined)
						this.#showContentEditor(
							index,
							this.#doc.entries[index]?.builtin &&
								!this.#doc.entries[index]?.editableBuiltin &&
								this.#doc.entries[index]?.builtinContent === undefined,
						);
					else this.#showList();
					break;
				default:
					this.#showList();
			}
			if (this.#active instanceof Input && typeof state.content === "object" && state.content !== null) {
				const field = state.content as { value?: string; cursor?: number };
				if (typeof field.value === "string") this.#active.setValue(field.value);
				if (typeof field.cursor === "number") this.#active.setCursor(field.cursor);
			} else if (isMenuHistoryParticipant(this.#active)) this.#active.restoreNavigation(state.content);
			this.#previewScroll = state.previewScroll;
			this.#previewFocused = state.context.screen === "list" && state.previewFocused === true;
		} finally {
			this.#restoringNavigation = false;
		}
	}

	describe(cx: DescribeContext): NativeNode | null {
		if (this.#copyPicker)
			return col([text(provenanceLabel(copyScopeLabel(), copyScopeProvenance())), this.#copyPicker.describe(cx)]);
		if (this.#author) return this.#author.describe();
		if (this.#help.open) return this.#help.describe();
		if (!this.#scopeSection) return null;
		const frame = this.render(cx.cols);
		return col([
			node("rows", { cols: cx.cols, lines: frame.slice(0, 1) }),
			this.#scopeSection.describe(),
			node("rule"),
			node("rows", { cols: cx.cols, lines: frame.slice(3) }),
		]);
	}

	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#disposed || this.#saving || this.#copyPicker?.saving) return;
		if (this.#copyPicker) {
			if (event.key === "list") this.#copyPicker.handleNativeEvent(event);
			return;
		}
		if (!this.#author && this.#scopeSection?.handleNativeEvent(event)) return;
		this.#author?.handleNativeEvent(event);
	}

	/** Teardown never fires panel callbacks: an aborted run cannot land a late draft. */
	#disposeAuthor(): void {
		this.#author?.dispose();
		this.#author = undefined;
	}

	leaveMenu(): void {
		this.#disposeAuthor();
		this.#keys.reset();
		this.#pendingDelete = null;
		this.#closeArmed = false;
	}

	dispose(): void {
		this.#disposed = true;
		this.#disposeAuthor();
	}
}
