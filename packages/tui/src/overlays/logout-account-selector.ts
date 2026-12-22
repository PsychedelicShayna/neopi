import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import { Container, ScrollView, TruncatedText } from "../index";
import { compileMenuRegex } from "../menu-search";
import { theme } from "../theme/theme";
import { OverlayPanel } from "../chrome/overlay-box";
import { MenuSelection } from "../components/menu-selection";
import { MenuHelp, MenuHints } from "../components/menu-hints";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import { formatKeyHint } from "../app-keybindings";
import { editorKey, editorKeys } from "../chrome/keybinding-hints";
import { node, span } from "../native/describe";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { CLOSE_ACTION, dockedPicker, PICKER_KEY, pickerAction, pickerEvent } from "../native/picker";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { actionHint, hintsRow, overlayCard } from "../native/overlay";

const LOGOUT_SELECTOR_MAX_VISIBLE = 10;
const SIGN_OUT_ACTION_PREFIX = "sign-out:";

export interface LogoutAccount {
	credentialId: number;
	provider: string;
	label: string;
	detail: string;
	type: "api_key" | "oauth";
	active: boolean;
}

/** Account picker for `/logout` after the provider has been selected. */
export class LogoutAccountSelectorComponent extends OverlayPanel {
	#listContainer: Container;
	#menu: MenuSelection<LogoutAccount>;
	readonly #keys = new MenuKeyReader();
	readonly #viewport = new MenuViewport();
	readonly #search = new MenuSearchField();
	readonly #help = new MenuHelp("jk gg/G C-u d e y");
	#onSelectCallback: ((account: LogoutAccount) => void) | undefined;
	#onCancelCallback: () => void;
	#nativeItems: readonly NativeNode[] | undefined;
	#nativeRoot: NativeNode | undefined;
	#pickerRoot: NativeNode | undefined;
	#pickerItems: readonly TspPickerItem[] | undefined;
	readonly #providerName: string;
	readonly #accounts: readonly LogoutAccount[];
	#locale = getLocale();

	constructor(
		providerName: string,
		accounts: LogoutAccount[],
		onSelect: (account: LogoutAccount) => void,
		onCancel: () => void,
	) {
		super(t("overlaysModel.logoutAccount.title.terminal", { provider: providerName }), "omp.overlay.logout");
		this.#onSelectCallback = onSelect;
		this.#onCancelCallback = onCancel;
		this.#providerName = providerName;
		this.#accounts = accounts;
		const active = accounts.find(account => account.active);
		this.#menu = new MenuSelection<LogoutAccount>(
			accounts,
			{
				getKey: account => String(account.credentialId),
				getSearchText: account => `${account.label} ${account.detail} ${account.provider}`,
			},
			active ? String(active.credentialId) : undefined,
		);

		this.#listContainer = new Container();
		this.addChild(this.#listContainer);
		this.#updateList();
	}

	#syncLocale(): void {
		const locale = getLocale();
		if (this.#locale === locale) return;
		this.#locale = locale;
		this.title = t("overlaysModel.logoutAccount.title.terminal", { provider: this.#providerName });
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
		this.#updateList();
	}

	#emptyMessage(): string {
		return t(
			this.#accounts.length === 0 ? "overlaysModel.logoutAccount.empty" : "overlaysModel.logoutAccount.noMatches",
		);
	}

	#updateList(): void {
		this.#nativeRoot = undefined;
		this.#pickerRoot = undefined;
		this.#listContainer.clear();

		const items = this.#menu.visibleItems;
		const total = items.length;
		const maxVisible = LOGOUT_SELECTOR_MAX_VISIBLE;
		const { startIndex, endIndex } = this.#viewport.layout(
			items.map(() => 1),
			this.#menu.selectedIndex,
			maxVisible,
		);

		const rows: string[] = [];
		for (let i = startIndex; i < endIndex; i++) {
			const account = items[i];
			if (!account) continue;
			const activeTag = account.active ? theme.fg("muted", ` (${t("overlaysModel.logoutAccount.active")})`) : "";
			const detail = account.detail ? theme.fg("dim", `  ${account.detail}`) : "";
			if (i === this.#menu.selectedIndex) {
				rows.push(`${theme.fg("accent", `${theme.nav.cursor} ${account.label}`)}${activeTag}${detail}`);
			} else {
				rows.push(`  ${account.label}${activeTag}${detail}`);
			}
		}

		if (rows.length > 0) {
			const sv = new ScrollView(rows, {
				height: rows.length,
				scrollbar: "auto",
				totalRows: total,
				theme: { track: text => theme.fg("muted", text), thumb: text => theme.fg("accent", text) },
			});
			sv.setScrollOffset(startIndex);
			this.#listContainer.addChild(sv);
		}

		if (total === 0) {
			this.#listContainer.addChild(new TruncatedText(theme.fg("muted", this.#emptyMessage()), 0, 0));
		}
		if (this.#search.focused || this.#menu.query) {
			this.#listContainer.addChild(
				new TruncatedText(this.#search.render(72, { muted: text => theme.fg("muted", text) }), 0, 0),
			);
		}

		this.#listContainer.addChild(
			new MenuHints(
				() => {
					const cancel = editorKey("tui.select.cancel");
					return this.#menu.selectedItem
						? t("overlaysModel.logoutAccount.footer", {
								select: editorKeys("tui.select.up", "tui.select.down"),
								enter: formatKeyHint("enter"),
								cancel,
							})
						: t("overlaysModel.logoutAccount.footerNoTarget", { cancel });
				},
				text => theme.fg("muted", text),
				"jk gg/G C-u d e y",
			),
		);
	}

	navigationSnapshot(): unknown {
		return {
			selectedKey: this.#menu.selectedKey,
			search: this.#search.navigationSnapshot(),
			viewportTop: this.#viewport.top,
		};
	}

	restoreNavigation(snapshot: unknown): void {
		if (typeof snapshot !== "object" || snapshot === null) return;
		const state = snapshot as { selectedKey?: string; search?: unknown; viewportTop?: MenuViewportPosition | number };
		this.#search.restoreNavigation(state.search);
		this.#menu.setQuery(this.#search.query);
		if (state.selectedKey !== undefined) this.#menu.setSelectedKey(state.selectedKey);
		this.#viewport.setTop(state.viewportTop);
		this.#nativeItems = undefined;
		this.#updateList();
	}

	override render(width: number): readonly string[] {
		this.#syncLocale();
		return this.#help.render(super.render(width), width);
	}

	handleInput(data: string): void {
		const before = this.#search.query;
		const field = this.#search.handleInput(data);
		if (field !== "pass") {
			if (this.#search.query !== before) {
				this.#menu.setQuery(this.#search.query);
				this.#viewport.reveal();
				this.#nativeItems = undefined;
			}
			this.#updateList();
			return;
		}
		if (this.#help.handleInput(data)) return;
		const action = this.#keys.read(data);
		if (action === undefined || action === "pending") return;
		if (applyMenuMotion(action, this.#menu, this.#viewport, { wrap: true }).handled) this.#updateList();
		else if (action.kind === "search") {
			this.#search.focused = true;
			this.#updateList();
		} else if (action.kind === "cancel") this.#onCancelCallback();
		else if (action.kind === "confirm") this.#confirmSelection();
	}

	#confirmSelection(): void {
		const account = this.#menu.selectedItem;
		const confirm = this.#onSelectCallback;
		if (!account || !confirm) return;
		this.#onSelectCallback = undefined;
		confirm(account);
	}

	override describe(cx: DescribeContext): NativeNode {
		this.#syncLocale();
		if (this.#help.open) return this.#help.describe();
		const selected = this.#menu.selectedKey;
		if (cx.supports("picker")) {
			this.#pickerRoot ??= dockedPicker({
				title: t("overlaysModel.logoutAccount.title.picker", { provider: this.#providerName }),
				subtitle: compileMenuRegex(this.#search.value)?.error ?? t("overlaysModel.logoutAccount.subtitle"),
				icon: "key-round",
				noun: t("overlaysModel.logoutAccount.noun"),
				size: "md",
				layout: "cards",
				preview: "none",
				query: this.#menu.query,
				order: this.#menu.visibleItems.map(account => String(account.credentialId)),
				items: (this.#pickerItems ??= this.#accounts.map(account => ({
					id: String(account.credentialId),
					label: account.label,
					...(account.detail ? { detail: account.detail } : {}),
					badges: [{ text: t(`overlaysModel.logoutAccount.badge.${account.type}`) }],
				}))),
				current: this.#accounts.filter(account => account.active).map(account => String(account.credentialId)),
				selected: selected ?? null,
				empty: this.#emptyMessage(),
				actions: [
					...(selected === undefined
						? []
						: [
								pickerAction(
									`${SIGN_OUT_ACTION_PREFIX}${selected}`,
									t("overlaysModel.logoutAccount.action.signOut"),
									"enter",
									{ primary: true, danger: true },
								),
							]),
					{
						...CLOSE_ACTION,
						label: t(`overlaysModel.logoutAccount.action.${this.#search.focused ? "back" : "close"}`),
					},
				],
			});
			return this.#pickerRoot;
		}
		if (this.#nativeRoot) return this.#nativeRoot;
		this.#nativeItems ??= this.#menu.visibleItems.map(account =>
			node(
				"item",
				{
					label: account.label,
					detail: account.detail || undefined,
					value: account.active ? [span(t("overlaysModel.logoutAccount.active"), "muted")] : undefined,
				},
				undefined,
				String(account.credentialId),
			),
		);
		this.#nativeRoot = overlayCard(this.nativeRole, this.title, [
			node(
				"list",
				{
					selected: selected ?? null,
					empty: compileMenuRegex(this.#search.value)?.error ?? this.#emptyMessage(),
					max: { lines: LOGOUT_SELECTOR_MAX_VISIBLE },
				},
				this.#nativeItems,
				"list",
			),
			hintsRow([
				selected === undefined
					? undefined
					: actionHint(["tui.select.up", "tui.select.down"], t("overlaysModel.logoutAccount.hint.select")),
				selected === undefined
					? undefined
					: { keys: ["enter"], label: t("overlaysModel.logoutAccount.hint.signOut") },
				actionHint("tui.select.cancel", t("overlaysModel.logoutAccount.hint.cancel")),
			]),
		]);
		return this.#nativeRoot;
	}

	/** Selecting an account highlights it; only activation or confirmation signs it out. */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#help.open) {
			if (event.type === "action") this.#help.handleInput("\x1b");
			return;
		}
		const ev = pickerEvent(event, PICKER_KEY);
		if (ev?.kind === "action") {
			const selected = this.#menu.selectedKey;
			if (selected !== undefined && ev.act === `${SIGN_OUT_ACTION_PREFIX}${selected}`) this.#confirmSelection();
			else if (ev.act === "close" || ev.act === "cancel") this.handleInput(this.#search.focused ? "\x03" : "\x1b");
			return;
		}
		if (event.type !== "select" && event.type !== "activate") return;
		if (event.key !== "list" && !ev) return;
		this.#menu.setSelectedKey(event.item);
		if (this.#menu.selectedKey !== event.item) return;
		this.#viewport.reveal();
		this.#updateList();
		if (event.type === "activate") this.#confirmSelection();
	}
}
