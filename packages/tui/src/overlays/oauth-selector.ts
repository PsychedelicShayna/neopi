import type { CredentialOrigin, CredentialsApi, KeysApi } from "@oh-my-pi/pi-ai";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthProviderInfo } from "@oh-my-pi/pi-ai/oauth/types";
import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { Container, ScrollView, type SgrMouseEvent, TruncatedText } from "../index";
import { provenanceColor, provenanceGlyph, provenanceSuffix, uiProvenance } from "../theme/provenance";
import { theme } from "../theme/theme";
import { OverlayPanel } from "../chrome/overlay-box";
import { type ListSourceState, type ListState, pickerListState, resolveListState } from "../components/list-state";
import { MenuSelection } from "../components/menu-selection";
import { MenuHelp, MenuHints } from "../components/menu-hints";
import { editorKey, editorKeys } from "../chrome/keybinding-hints";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import { compileMenuRegex } from "../menu-search";
import type { TspPickerAction, TspPickerItem, TspSpan, TspText, TspTone } from "@oh-my-pi/pi-wire";
import { node, span, text } from "../native/describe";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { CLOSE_ACTION, dockedPicker, PICKER_KEY, pickerAction, pickerEvent, pickerQuery } from "../native/picker";
import { overlayCard } from "../native/overlay";
import { isNativeRendering } from "../native/state";

const OAUTH_SELECTOR_MAX_VISIBLE = 10;

/** Credential presence and provenance needed by the provider picker. */
export interface OAuthSelectorAuthSource {
	readonly credentials: Pick<CredentialsApi, "has">;
	readonly keys: Pick<KeysApi, "source">;
}

/**
 * How a host other than `/login` presents the native provider sheet (the
 * setup wizard): its heading, `role` and size, a status line docked above the
 * action bar, and the Esc action that leaves in place of Close (the action's
 * `id` cancels like Esc).
 */
export interface OAuthSelectorSheet {
	readonly title: string;
	readonly subtitle: TspText;
	readonly role: string;
	readonly size: "md" | "lg";
	readonly status?: TspText;
	readonly leave: { readonly id: string; readonly label: string };
}

/**
 * Rendered lines before the provider rows: top border
 * (must mirror the constructor's addChild order).
 */
const LIST_ROW_OFFSET = 1;

/** Compact, human-readable tag for each credential-origin leg. */
function originLabel({ kind, envVar }: CredentialOrigin, showEnvVar = true): string {
	if (kind === "runtime") return "--api-key";
	if (kind === "env" && showEnvVar && envVar) {
		return t("overlaysModel.oauthSelector.origin.envVar", { name: envVar });
	}
	return t(`overlaysModel.oauthSelector.origin.${kind}`);
}

/**
 * Component that renders an OAuth provider selector.
 */
export class OAuthSelectorComponent extends OverlayPanel {
	#listContainer: Container;
	/** Provider rows viewport of the last {@link #updateList}; spinner ticks repaint only its rows. */
	#listView: ScrollView | undefined;
	#menu: MenuSelection<OAuthProviderInfo>;
	/** The provider search field; its value drives `#menu`'s query. */
	readonly #search = new MenuSearchField();
	readonly #help = new MenuHelp("jk gg/G C-u d e y");
	#hoveredIndex: number | null = null;
	/** First provider index of the visible ScrollView window (last #updateList). */
	#scrollStart = 0;
	#visibleCount = 0;
	/** Visible list window, shrunk by {@link setMaxHeight} on short screens. */
	#maxVisible = OAUTH_SELECTOR_MAX_VISIBLE;
	readonly #navigationKeys = new MenuKeyReader();
	readonly #viewport = new MenuViewport();
	#mode: "login" | "logout";
	#authStorage: OAuthSelectorAuthSource;
	#onSelectCallback: (providerId: string) => void;
	#onCancelCallback: () => void;
	#cancelLabel: string | undefined;
	#source: ListSourceState | undefined;
	#restoreKey: string | undefined;
	#allProvidersDisabled = false;
	#locale = getLocale();
	#validateAuthCallback?: (providerId: string) => Promise<boolean>;
	#requestRenderCallback?: () => void;
	#authState: Map<string, "checking" | "valid" | "invalid"> = new Map();
	#spinnerFrame: number = 0;
	#spinnerInterval?: NodeJS.Timeout;
	#validationGeneration: number = 0;
	#nativeItems: readonly NativeNode[] | undefined;
	/** The `visibleItems` array {@link #nativeItems} was built from. */
	#nativeItemsSource: readonly OAuthProviderInfo[] | undefined;
	#nativeRoot: NativeNode | undefined;
	/** Picker rows for the whole catalogue; dropped when an auth state changes. */
	#pickerItems: readonly TspPickerItem[] | undefined;
	#pickerRoot: NativeNode | undefined;
	#sheet: OAuthSelectorSheet | undefined;
	constructor(
		mode: "login" | "logout",
		authStorage: OAuthSelectorAuthSource,
		onSelect: (providerId: string) => void,
		onCancel: () => void,
		options?: {
			disabledProviders?: readonly string[];
			validateAuth?: (providerId: string) => Promise<boolean>;
			requestRender?: () => void;
			cancelLabel?: string;
			sheet?: OAuthSelectorSheet;
			source?: ListSourceState;
		},
	) {
		super(t(`overlaysModel.oauthSelector.title.terminal.${mode}`), "omp.overlay.oauth");
		this.#mode = mode;
		this.#authStorage = authStorage;
		this.#onSelectCallback = onSelect;
		this.#onCancelCallback = onCancel;
		this.#cancelLabel = options?.cancelLabel;
		this.#validateAuthCallback = options?.validateAuth;
		this.#requestRenderCallback = options?.requestRender;
		this.#sheet = options?.sheet;
		this.#source = options?.source;
		this.#menu = new MenuSelection<OAuthProviderInfo>([], {
			getKey: provider => provider.id,
			getSearchText: provider => this.#getProviderSearchText(provider),
		});
		if (!this.#source) this.#loadProviders(options?.disabledProviders);
		// Create list container
		this.#listContainer = new Container();
		this.addChild(this.#listContainer);
		// Initial render
		this.#updateList();
		this.#startValidation();
	}

	stopValidation(): void {
		this.#validationGeneration += 1;
		this.#stopSpinner();
	}

	/** Replace the native sheet's presentation (a new outcome line, a relabelled leave action). */
	setSheet(sheet: OAuthSelectorSheet): void {
		this.#sheet = sheet;
		this.#pickerRoot = undefined;
	}

	/** Re-read credential state after refresh or sign-in, keeping the query and selection. */
	refreshAuth(): void {
		this.#source = undefined;
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
		if (this.#mode === "logout") this.#loadProviders();
		else this.#menu.setItems(this.#menu.items);
		this.#restoreKey = undefined;
		this.#updateList();
		if (this.#mode === "logout") this.#startValidation();
	}

	setSourceError(reason: string): void {
		this.#source = { kind: "error", reason };
		this.#updateList();
	}

	/**
	 * Fit the selector into `lines` rendered rows by shrinking the visible list
	 * window (the window is centered on the selection, so the selected row is
	 * always visible at any height). Prefers keeping the full chrome — borders,
	 * spacers, title, search status — but sacrifices the trailing spacer/border
	 * (clipped by the host) before dropping below three visible rows.
	 */
	setMaxHeight(lines: number): void {
		// Above the rows: LIST_ROW_OFFSET; below: search status + border.
		const strict = lines - LIST_ROW_OFFSET - 2;
		// Keeps only the rows + search status inside `lines`.
		const relaxed = lines - LIST_ROW_OFFSET - 1;
		const rows = Math.min(OAUTH_SELECTOR_MAX_VISIBLE, Math.max(1, strict, Math.min(relaxed, 3)));
		if (rows === this.#maxVisible) return;
		this.#maxVisible = rows;
		this.#updateList();
	}

	#unavailableReason(provider: OAuthProviderInfo): string | undefined {
		if (this.#mode === "logout") {
			return this.#hasSelectableAuth(provider.id)
				? undefined
				: t("overlaysModel.oauthSelector.unavailable.credential");
		}
		return provider.available ? undefined : t("overlaysModel.oauthSelector.unavailable.status");
	}
	#hasSelectableAuth(providerId: string): boolean {
		return this.#mode === "logout"
			? this.#authStorage.credentials.has(providerId)
			: this.#authStorage.keys.source(providerId) !== undefined;
	}

	#loadProviders(disabledProviders: readonly string[] = []): void {
		const providers = getOAuthProviders();
		if (this.#mode === "logout") {
			// Logout stays unfiltered by `disabledProviders`: a now-disabled
			// provider may still hold stored credentials worth removing.
			this.#menu.setItems(
				providers.filter(provider => this.#hasSelectableAuth(provider.id)),
				this.#restoreKey ?? this.#menu.selectedKey,
			);
		} else {
			const disabled = new Set(disabledProviders);
			// Hide a login entry when either its own id or the provider id it
			// stores credentials under is disabled, so alias logins (e.g.
			// `openai-codex-device` ⇒ `openai-codex`) disappear alongside the
			// model provider they authenticate.
			const enabled = providers.filter(
				provider =>
					!disabled.has(provider.id) &&
					!(provider.storeCredentialsAs && disabled.has(provider.storeCredentialsAs)),
			);
			this.#allProvidersDisabled = providers.length > 0 && enabled.length === 0;
			this.#menu.setItems(enabled);
		}
	}

	#startValidation(): void {
		if (!this.#validateAuthCallback) return;
		const generation = this.#validationGeneration + 1;
		this.#validationGeneration = generation;

		let pending = 0;
		for (const provider of this.#menu.items) {
			if (!this.#hasSelectableAuth(provider.id)) {
				this.#authState.delete(provider.id);
				continue;
			}
			this.#authState.set(provider.id, "checking");
			this.#nativeItems = undefined;
			this.#pickerItems = undefined;
			pending += 1;
			void this.#validateProvider(provider.id, generation);
		}

		if (pending > 0) {
			this.#startSpinner();
			this.#updateList();
			this.#requestRenderCallback?.();
		}
	}

	async #validateProvider(providerId: string, generation: number): Promise<void> {
		if (!this.#validateAuthCallback) return;
		let isValid = false;
		try {
			isValid = await this.#validateAuthCallback(providerId);
		} catch {
			isValid = false;
		}

		if (generation !== this.#validationGeneration) return;
		this.#authState.set(providerId, isValid ? "valid" : "invalid");
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
		if (![...this.#authState.values()].includes("checking")) {
			this.#stopSpinner();
		}
		this.#updateList();
		this.#requestRenderCallback?.();
	}

	#startSpinner(): void {
		// Natively the "checking" status pulses on the terminal's clock.
		if (this.#spinnerInterval || isNativeRendering()) return;
		this.#spinnerInterval = setInterval(() => {
			const frameCount = theme.spinnerFrames.length;
			if (frameCount > 0) {
				this.#spinnerFrame = (this.#spinnerFrame + 1) % frameCount;
			}
			// Only the provider rows carry the spinner glyph; the window is unchanged.
			if (this.#listView) {
				const start = this.#scrollStart;
				this.#listView.setLines(this.#providerRows(start, start + this.#visibleCount));
			} else {
				this.#updateList();
			}
			this.#requestRenderCallback?.();
		}, 80);
	}

	#stopSpinner(): void {
		if (this.#spinnerInterval) {
			clearInterval(this.#spinnerInterval);
			this.#spinnerInterval = undefined;
		}
	}

	/**
	 * Muted provenance suffix (" (env: COPILOT_GITHUB_TOKEN)", " (login)", …) so
	 * the list distinguishes a real login from an env var aliasing the provider.
	 */
	#getSourceLabel(providerId: string): string {
		const origin = this.#authStorage.keys.source(providerId);
		if (!origin) return "";
		return theme.fg("muted", ` (${originLabel(origin)})`);
	}

	#getStatusIndicator(providerId: string): string {
		const state = this.#authState.get(providerId);
		const source = this.#getSourceLabel(providerId);
		if (state === "checking") {
			const frameCount = theme.spinnerFrames.length;
			const spinner = frameCount > 0 ? theme.spinnerFrames[this.#spinnerFrame % frameCount] : theme.status.pending;
			return theme.fg("warning", ` ${spinner} ${t("overlaysModel.oauthSelector.state.checking")}`) + source;
		}
		if (state === "invalid") {
			return theme.fg("error", ` ${theme.status.error} ${t("overlaysModel.oauthSelector.state.invalid")}`) + source;
		}
		if (state === "valid") {
			return (
				theme.fg("success", ` ${theme.status.enabled} ${t("overlaysModel.oauthSelector.state.valid")}`) + source
			);
		}
		return this.#hasSelectableAuth(providerId)
			? theme.fg("success", ` ${theme.status.enabled} ${t("overlaysModel.oauthSelector.state.valid")}`) + source
			: "";
	}

	#getProviderSearchText(provider: OAuthProviderInfo): string {
		let text = `${provider.name} ${provider.id}`;
		const origin = this.#authStorage.keys.source(provider.id);
		if (origin) {
			text += ` ${t("overlaysModel.oauthSelector.search.authenticated")} ${originLabel(origin, false)}`;
			if (origin.envVar) text += ` ${origin.envVar}`;
		}
		if (!provider.available) {
			text += ` ${t("overlaysModel.oauthSelector.search.unavailable")}`;
		}
		return text;
	}

	/** Applies the confirmed search query to the filter; clears any stale status. */
	#syncSearchQuery(): void {
		this.#menu.setQuery(this.#search.query, false);
		this.#viewport.reveal();
		this.#updateList();
	}

	#syncLocale(): void {
		const locale = getLocale();
		if (this.#locale === locale) return;
		this.#locale = locale;
		this.title = t(`overlaysModel.oauthSelector.title.terminal.${this.#mode}`);
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
		this.#menu.setItems(this.#menu.items);
		this.#updateList();
	}

	#getListState(): ListState | undefined {
		const filterError = compileMenuRegex(this.#search.value)?.error;
		const selected = this.#menu.selectedItem;
		const unavailable = this.#allProvidersDisabled
			? t("overlaysModel.oauthSelector.unavailable.allDisabled")
			: selected && this.#unavailableReason(selected);
		return resolveListState({
			sourceCount: this.#menu.items.length,
			visibleCount: this.#menu.visibleItems.length,
			filtered: Boolean(this.#menu.query.trim()),
			filterError,
			source:
				this.#source ?? (!filterError && unavailable ? { kind: "unavailable", reason: unavailable } : undefined),
			empty: t(`overlaysModel.oauthSelector.empty.${this.#mode}`),
		});
	}

	#updateList(): void {
		this.#nativeRoot = undefined;
		this.#pickerRoot = undefined;
		this.#listContainer.clear();
		this.#listView = undefined;

		const state = this.#getListState();
		const items = state?.kind === "error" || state?.kind === "loading" ? [] : this.#menu.visibleItems;
		const total = items.length;
		const maxVisible = this.#maxVisible;
		const { startIndex, endIndex } =
			total > 0
				? this.#viewport.layout(
						items.map(() => 1),
						this.#menu.selectedIndex,
						maxVisible,
					)
				: { startIndex: 0, endIndex: 0 };
		this.#scrollStart = startIndex;
		this.#visibleCount = endIndex - startIndex;

		const rows = this.#providerRows(startIndex, endIndex);
		if (rows.length > 0) {
			const sv = new ScrollView(rows, {
				height: rows.length,
				scrollbar: "auto",
				totalRows: total,
				theme: { track: t => theme.fg("muted", t), thumb: t => theme.fg("accent", t) },
			});
			sv.setScrollOffset(startIndex);
			this.#listView = sv;
			this.#listContainer.addChild(sv);
		}

		this.#listContainer.addChild(
			!this.#search.focused && !this.#search.value
				? new MenuHints(
						() =>
							t(state ? "overlaysModel.oauthSelector.footer.inactive" : "overlaysModel.oauthSelector.footer", {
								select: editorKeys("tui.select.up", "tui.select.down"),
								cancel: editorKey("tui.select.cancel"),
								cancelLabel: this.#cancelLabel ?? t("overlaysModel.oauthSelector.hint.close"),
							}),
						text => theme.fg("muted", text),
						"jk gg/G C-u d e y",
					)
				: new TruncatedText(
						this.#search.render(72, { muted: text => theme.fg("muted", text), showRegexError: false }),
						0,
						0,
					),
		);

		if (state) {
			const tone = state.kind === "error" ? "error" : state.kind === "unavailable" ? "warning" : "muted";
			this.#listContainer.addChild(new TruncatedText(theme.fg(tone, state.text), 0, 0));
		}
	}

	/** Styled rows for visible providers `[startIndex, endIndex)`: cursor, name, auth status and provenance. */
	#providerRows(startIndex: number, endIndex: number): string[] {
		const items = this.#menu.visibleItems;
		const rows: string[] = [];
		for (let i = startIndex; i < endIndex; i++) {
			const provider = items[i];
			if (!provider) continue;
			const isSelected = i === this.#menu.selectedIndex;
			const isAvailable = this.#unavailableReason(provider) === undefined;
			const statusIndicator = this.#getStatusIndicator(provider.id);
			const suffix = provenanceSuffix(this.#providerProvenance(provider));

			let line = "";
			if (isSelected) {
				const prefix = theme.fg("accent", `${theme.nav.cursor} `);
				const text = isAvailable ? theme.fg("accent", provider.name) : theme.fg("dim", provider.name);
				line = prefix + text + suffix + statusIndicator;
			} else {
				const text = isAvailable ? `  ${provider.name}` : theme.fg("dim", `  ${provider.name}`);
				line = text + suffix + statusIndicator;
			}
			if (!isSelected && i === this.#hoveredIndex) {
				line = theme.bg("selectedBg", line);
			}
			rows.push(line);
		}
		return rows;
	}
	navigationSnapshot(): unknown {
		return {
			selectedKey: this.#restoreKey ?? this.#menu.selectedKey,
			search: this.#search.navigationSnapshot(),
			viewportTop: this.#viewport.top,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as { selectedKey?: string; search?: unknown; viewportTop?: MenuViewportPosition | number };
		this.#navigationKeys.reset();
		this.#search.restoreNavigation(state.search);
		this.#menu.setQuery(this.#search.query, false);
		if (this.#source?.kind === "loading") this.#restoreKey = state.selectedKey;
		else if (typeof state.selectedKey === "string") this.#menu.setSelectedKey(state.selectedKey);
		this.#viewport.setTop(state.viewportTop);
		this.#updateList();
	}

	leaveMenu(): void {
		this.#search.focused = false;
		this.stopValidation();
	}

	override render(width: number): readonly string[] {
		this.#syncLocale();
		return this.#help.render(super.render(width), width);
	}

	handleInput(data: string): void {
		const before = this.#search.query;
		const field = this.#search.handleInput(data);
		if (field !== "pass") {
			if (this.#search.query !== before) this.#syncSearchQuery();
			else this.#updateList();
			return;
		}
		if (this.#help.handleInput(data)) {
			this.#requestRenderCallback?.();
			return;
		}
		const action = this.#navigationKeys.read(data);
		if (action === undefined || action === "pending") return;
		if (applyMenuMotion(action, this.#menu, this.#viewport, { wrap: true }).handled) {
			this.#updateList();
			return;
		}
		switch (action.kind) {
			case "search":
				this.#search.focused = true;
				this.#navigationKeys.reset();
				this.#updateList();
				break;
			case "cancel":
				this.stopValidation();
				this.#onCancelCallback();
				break;
			case "confirm":
				this.#confirmSelection();
				break;
		}
	}

	/** Confirm the selected provider (Enter or mouse click). */
	#confirmSelection(): void {
		const state = this.#getListState();
		if (state) {
			if (this.#mode === "logout" && state.kind === "unavailable" && !this.#source) {
				// Stored auth may have disappeared since the picker sent its action bar.
				this.#nativeItems = undefined;
				this.#pickerItems = undefined;
				this.#updateList();
			}
			return;
		}
		const selectedProvider = this.#menu.selectedItem;
		if (!selectedProvider) return;
		this.stopValidation();
		this.#onSelectCallback(selectedProvider.id);
	}

	/** Credential status of a provider row: `value` (state) and `detail` (origin) spans. */
	#describeStatus(providerId: string): { value?: readonly TspSpan[]; detail?: readonly TspSpan[] } {
		const origin = this.#authStorage.keys.source(providerId);
		const detail = origin ? [span(originLabel(origin), "muted")] : undefined;
		const state = this.#authState.get(providerId);
		if (state === "checking") {
			return { value: [span(t("overlaysModel.oauthSelector.state.checking"), "warning", { fx: "pulse" })], detail };
		}
		if (state === "invalid")
			return { value: [span(t("overlaysModel.oauthSelector.state.invalid"), "error")], detail };
		if (state === "valid" || this.#hasSelectableAuth(providerId)) {
			return { value: [span(t("overlaysModel.oauthSelector.state.valid"), "success")], detail };
		}
		return { detail };
	}

	#providerProvenance(provider: OAuthProviderInfo) {
		return this.#mode === "login" && provider.loginFeatureId
			? uiProvenance("features", provider.loginFeatureId)
			: undefined;
	}

	#nativeProviderLabel(provider: OAuthProviderInfo): TspText {
		const provenance = this.#providerProvenance(provider);
		return provenance
			? [span(provider.name), span(` ${provenanceGlyph(provenance)}`, provenanceColor(provenance))]
			: provider.name;
	}

	/** One provider card: initials mark, origin detail, auth-state dot, disabled reason. */
	#pickerItem(provider: OAuthProviderInfo): TspPickerItem {
		const origin = this.#authStorage.keys.source(provider.id);
		const state = this.#authState.get(provider.id);
		const dot: TspTone =
			state === "checking"
				? "pending"
				: state === "invalid"
					? "error"
					: state === "valid" || this.#hasSelectableAuth(provider.id)
						? "success"
						: "muted";
		const detail = origin
			? t(`overlaysModel.oauthSelector.credential.${origin.kind === "oauth" ? "signedIn" : "apiKey"}`, {
					source: originLabel(origin),
				})
			: t("overlaysModel.oauthSelector.credential.unconfigured");
		const initials = provider.name
			.split(/[^\p{L}\p{N}]+/u)
			.filter(word => word.length > 0)
			.slice(0, 2)
			.map(word => word[0]!.toUpperCase())
			.join("");
		const disabled = this.#unavailableReason(provider);
		return {
			id: provider.id,
			label: this.#nativeProviderLabel(provider),
			detail,
			mark: { text: initials, seed: provider.id },
			dot,
			...(disabled ? { disabled } : {}),
		};
	}

	#describePicker(): NativeNode {
		if (this.#pickerRoot) return this.#pickerRoot;
		const all = this.#menu.items;
		this.#pickerItems ??= all.map(provider => this.#pickerItem(provider));
		const query = this.#menu.query;
		const login = this.#mode === "login";
		const search = pickerQuery(this.#search.input);
		const state = this.#getListState();
		const hideRows = state?.kind === "error" || state?.kind === "loading";
		const hasRows = !hideRows && this.#menu.visibleItems.length > 0;
		const unavailable = state?.kind === "unavailable" && hasRows ? state.text : undefined;
		const sheet = this.#sheet;
		const leave: TspPickerAction = sheet
			? pickerAction(sheet.leave.id, sheet.leave.label, "escape", { end: true })
			: CLOSE_ACTION;
		this.#pickerRoot = dockedPicker({
			...(sheet ? { role: sheet.role } : {}),
			title: sheet?.title ?? t(`overlaysModel.oauthSelector.action.${this.#mode}`),
			subtitle: unavailable ?? sheet?.subtitle ?? t(`overlaysModel.oauthSelector.subtitle.${this.#mode}`),
			icon: "key-round",
			noun: t("overlaysModel.oauthSelector.noun"),
			size: sheet?.size ?? "md",
			layout: "cards",
			preview: "none",
			...search,
			placeholder: t("overlaysModel.oauthSelector.search.picker"),
			items: this.#pickerItems,
			...(hideRows ? { order: [] } : query ? { order: this.#menu.visibleItems.map(provider => provider.id) } : {}),
			selected: hasRows ? (this.#menu.selectedKey ?? null) : null,
			total: all.length,
			...pickerListState(unavailable ? undefined : state),
			...(sheet?.status ? { strip: { label: sheet.status, items: [] } } : {}),
			actions: [
				...(!state && this.#menu.selectedItem
					? [
							pickerAction(
								"confirm",
								t(`overlaysModel.oauthSelector.action.${this.#mode}`),
								"enter",
								login ? { primary: true } : { primary: true, danger: true },
							),
						]
					: []),
				{
					...leave,
					label: this.#search.focused
						? t("overlaysModel.oauthSelector.action.back")
						: sheet
							? sheet.leave.label
							: this.#cancelLabel === undefined || this.#cancelLabel === "close"
								? this.#search.value
									? t("tui.picker.clear_search")
									: t("overlaysModel.oauthSelector.action.close")
								: this.#cancelLabel,
				},
			],
		});
		return this.#pickerRoot;
	}

	override describe(cx: DescribeContext): NativeNode {
		this.#syncLocale();
		if (this.#help.open) return this.#help.describe();
		if (cx.supports("picker")) return this.#describePicker();
		if (this.#nativeRoot) return this.#nativeRoot;
		const items = this.#menu.visibleItems;
		if (!this.#nativeItems || this.#nativeItemsSource !== items) {
			this.#nativeItemsSource = items;
			this.#nativeItems = items.map(provider =>
				node(
					"item",
					{
						label: this.#nativeProviderLabel(provider),
						tone: this.#unavailableReason(provider) ? "muted" : undefined,
						...this.#describeStatus(provider.id),
					},
					undefined,
					provider.id,
				),
			);
		}
		const state = this.#getListState();
		const hideRows = state?.kind === "error" || state?.kind === "loading";
		const visibleItems = hideRows ? [] : this.#nativeItems;
		const tone = state?.kind === "error" ? "error" : state?.kind === "unavailable" ? "warning" : "muted";
		const children: NativeNode[] = [
			node(
				"input",
				{
					text: this.#search.value,
					cursor: this.#search.cursor,
					placeholder: t("overlaysModel.oauthSelector.search.card"),
				},
				undefined,
				"search",
			),
			node(
				"list",
				{
					selected: visibleItems.length ? (this.#menu.selectedKey ?? null) : null,
					...(state && visibleItems.length === 0 ? { empty: [span(state.text, tone)] } : {}),
					max: { lines: OAUTH_SELECTOR_MAX_VISIBLE },
				},
				visibleItems,
				"list",
			),
		];
		if (state && visibleItems.length > 0) children.push(text([span(state.text, tone)]));
		this.#nativeRoot = overlayCard(this.nativeRole, this.title, children);
		return this.#nativeRoot;
	}

	/** A click (or double-click) on a provider selects and confirms it, like the SGR click in {@link routeMouse}. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#help.open) {
			if (event.type === "action") this.#help.handleInput("\x1b");
			this.#requestRenderCallback?.();
			return;
		}
		const ev = pickerEvent(event, PICKER_KEY);
		if (ev?.kind === "action") {
			if (ev.act === "confirm") this.#confirmSelection();
			else if (ev.act === "clear") {
				this.#search.setValue("");
				this.#syncSearchQuery();
			} else if (ev.act === "close" || ev.act === "cancel" || ev.act === this.#sheet?.leave.id) {
				this.handleInput(this.#search.focused ? "\x03" : "\x1b");
			}
			return;
		}
		if (this.#source || compileMenuRegex(this.#search.value)?.error) return;
		if (ev?.kind === "select") {
			const index = this.#menu.visibleItems.findIndex(provider => provider.id === ev.item);
			if (index < 0 || index === this.#menu.selectedIndex) return;
			this.#menu.setSelectedIndex(index);
			this.#viewport.reveal();
			this.#updateList();
			return;
		}
		if ((event.type !== "select" && event.type !== "activate") || (event.key !== "list" && ev?.kind !== "activate"))
			return;
		const index = this.#menu.visibleItems.findIndex(provider => provider.id === event.item);
		if (index < 0) return;
		if (index !== this.#menu.selectedIndex) {
			this.#menu.setSelectedIndex(index);
			this.#viewport.reveal();
			this.#updateList();
		}
		this.#confirmSelection();
	}

	/** Move the selection one step for a wheel notch (clamped, no wrap). */
	handleWheel(delta: -1 | 1): void {
		if (this.#source || compileMenuRegex(this.#search.value)?.error || this.#menu.visibleItems.length === 0) return;
		if (!this.#menu.move(delta, false)) return;
		this.#viewport.reveal();
		this.#updateList();
	}

	/**
	 * Route an SGR mouse report at component-local coordinates. Provider rows
	 * start LIST_ROW_OFFSET lines into the render; the ScrollView window shows
	 * #visibleCount rows from #scrollStart. Wheel moves the selection, motion
	 * drives the hover band, and a left click selects and confirms like Enter.
	 */
	routeMouse(event: SgrMouseEvent, line: number, _col: number): void {
		if (event.wheel !== null) {
			this.handleWheel(event.wheel);
			return;
		}
		const localRow = line - LIST_ROW_OFFSET;
		const index = localRow >= 0 && localRow < this.#visibleCount ? this.#scrollStart + localRow : undefined;
		const target = index !== undefined && index < this.#menu.visibleItems.length ? index : null;
		if (event.motion) {
			if (target !== this.#hoveredIndex) {
				this.#hoveredIndex = target;
				this.#updateList();
			}
			return;
		}
		if (!event.leftClick || target === null) return;
		if (target !== this.#menu.selectedIndex) {
			this.#menu.setSelectedIndex(target);
			this.#viewport.reveal();
			this.#updateList();
		}
		this.#confirmSelection();
	}
}
