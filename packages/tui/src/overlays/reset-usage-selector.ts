import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import type { UsageResetCreditDetail } from "@oh-my-pi/pi-ai";
import { Container, ScrollView, Text, TruncatedText } from "../index";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { theme } from "../theme/theme";
import { OverlayPanel } from "../chrome/overlay-box";
import { type ListSourceState, type ListState, pickerListState, resolveListState } from "../components/list-state";
import { MenuSelection } from "../components/menu-selection";
import { MenuHelp, MenuHints } from "../components/menu-hints";
import {
	applyMenuMotion,
	MenuKeyReader,
	MenuSearchField,
	MenuViewport,
	type MenuViewportPosition,
} from "../components/menu-navigation";
import { formatUsageResetWindow } from "./usage-display";
import { formatKeyHint } from "../app-keybindings";
import { editorKey, editorKeys } from "../chrome/keybinding-hints";
import { compileMenuRegex } from "../menu-search";
import { node, span, text } from "../native/describe";
import type { DescribeContext, NativeNode, NativeUiEvent } from "../native/node";
import { actionHint, hintsRow, overlayCard } from "../native/overlay";
import { CLOSE_ACTION, dockedPicker, PICKER_KEY, pickerAction, pickerEvent, pickerQuery } from "../native/picker";
import type { TspPickerItem, TspPickerProps, TspSpan } from "@oh-my-pi/pi-wire";

const RESET_SELECTOR_MAX_VISIBLE = 10;

const oneLine = (value: string): string => sanitizeText(value.replace(/[\r\n\t]+/g, " "));

const accountKey = (account: ResetUsageAccount): string =>
	`${account.provider}:${account.target.credentialId}:${account.target.creditId ?? ""}`;

function canSpend(account: ResetUsageAccount): boolean {
	return !account.error && account.redeemableCount > 0;
}

function blockedReason(account: ResetUsageAccount): string {
	return oneLine(
		account.error ??
			account.unavailableReason ??
			t(
				account.availableCount > 0
					? "overlays.reset_usage_selector.none_usable"
					: "overlays.reset_usage_selector.none_saved",
			),
	);
}

/** Reset count, usability, expiry and unavailability of an account row, or its error. */
function accountCountLabel(account: ResetUsageAccount): string {
	if (account.error) return blockedReason(account);
	let countLabel = t("overlays.reset_usage_selector.saved_resets", {
		availableCount: `${account.availableCount}`,
		plural: `${account.availableCount === 1 ? "" : "s"}`,
	});
	if (account.redeemableCount !== account.availableCount) {
		countLabel += t("overlays.reset_usage_selector.usable_now", { redeemableCount: `${account.redeemableCount}` });
	}
	if (account.expiresAt) {
		const expiryMs = Date.parse(account.expiresAt);
		if (!Number.isNaN(expiryMs)) {
			countLabel +=
				expiryMs > Date.now()
					? t("overlays.reset_usage_selector.expires_in", { value: `${formatDuration(expiryMs - Date.now())}` })
					: t("overlays.reset_usage_selector.expired");
		}
	}
	if (!canSpend(account)) countLabel += ` · ${blockedReason(account)}`;
	return countLabel;
}

/** The picker row of an account: provider mark, identity, its resets as a fact, unusable ones disabled with the reason. */
function accountPickerItem(account: ResetUsageAccount, id: string): TspPickerItem {
	const redeemable = canSpend(account);
	const detail: TspSpan[] = [span(`${oneLine(account.providerLabel)} · #${account.target.credentialId}`)];
	const reason = redeemable ? undefined : blockedReason(account);
	if (reason) detail.push(span(` · ${reason}`, account.error ? "error" : "warning"));
	let resets: TspSpan;
	if (account.error) resets = span(t("overlays.reset_usage_selector.account_error"), "error");
	else if (!redeemable)
		resets = span(
			t("overlays.reset_usage_selector.saved_count", { availableCount: `${account.availableCount}` }),
			"dim",
		);
	else if (account.redeemableCount === account.availableCount)
		resets = span(
			t("overlays.reset_usage_selector.usable_count", { redeemableCount: `${account.redeemableCount}` }),
			"success",
		);
	else
		resets = span(
			t("overlays.reset_usage_selector.usable_total", {
				redeemableCount: `${account.redeemableCount}`,
				availableCount: `${account.availableCount}`,
			}),
			"success",
		);
	const facts: Record<string, TspSpan[]> = { resets: [resets] };
	const expiryMs = account.expiresAt ? Date.parse(account.expiresAt) : Number.NaN;
	if (!Number.isNaN(expiryMs)) {
		facts.expires = [
			expiryMs > Date.now()
				? span(
						t("overlays.reset_usage_selector.expires_in_2", {
							value: `${formatDuration(expiryMs - Date.now())}`,
						}),
						"dim",
					)
				: span("expired", "warning"),
		];
	}
	return {
		id,
		label: oneLine(account.label),
		detail,
		mark: { text: account.providerLabel, seed: account.provider },
		facts,
		...(reason ? { disabled: reason } : {}),
	};
}

/** One account row with its redeemable rate-limit reset credits. */
export interface ResetUsageAccount {
	label: string;
	provider: string;
	providerLabel: string;
	/** Banked resets, including grants that cannot be spent right now. */
	availableCount: number;
	/** Resets the provider currently permits this account to spend. */
	redeemableCount: number;
	target: {
		credentialId: number;
		provider: string;
		creditId?: string;
		accountId?: string;
		email?: string;
		orgId?: string;
	};
	active: boolean;
	error?: string;
	unavailableReason?: string;
	expiresAt?: string;
	credit?: UsageResetCreditDetail;
}

/**
 * Account picker for `/usage reset`. Lists provider accounts with their saved
 * rate-limit reset counts; selecting one redeems a reset. Because a reset is a
 * scarce, irreversible credit, Enter requires a second press to confirm.
 */
export class ResetUsageSelectorComponent extends OverlayPanel {
	#listContainer: Container;
	#menu: MenuSelection<ResetUsageAccount>;
	#source: ListSourceState | undefined;
	#restoreKey: string | undefined;
	#locale = getLocale();
	readonly #keys = new MenuKeyReader();
	readonly #viewport = new MenuViewport();
	readonly #search = new MenuSearchField();
	readonly #help = new MenuHelp("jk gg/G C-u d e y");
	#onSelectCallback: (account: ResetUsageAccount) => void;
	#onCancelCallback: () => void;
	#nativeItems: readonly NativeNode[] | undefined;
	#nativeRoot: NativeNode | undefined;
	#pickerRoot: NativeNode | undefined;
	#pickerItems: readonly TspPickerItem[] | undefined;

	constructor(
		accounts: ResetUsageAccount[],
		onSelect: (account: ResetUsageAccount) => void,
		onCancel: () => void,
		source?: ListSourceState,
	) {
		super(t("overlays.reset_usage_selector.title"), "omp.overlay.reset-usage");
		this.#onSelectCallback = onSelect;
		this.#onCancelCallback = onCancel;
		this.#source = source;
		const firstRedeemable = accounts.find(canSpend);
		this.#menu = new MenuSelection<ResetUsageAccount>(
			accounts,
			{
				getKey: accountKey,
				getSearchText: account => `${account.label} ${account.providerLabel}`,
				requiresConfirmation: canSpend,
			},
			firstRedeemable ? accountKey(firstRedeemable) : undefined,
		);

		this.#listContainer = new Container();
		this.addChild(this.#listContainer);
		this.#updateList();
	}

	/** Finish an account load while retaining the current query. */
	setAccounts(accounts: readonly ResetUsageAccount[], source?: ListSourceState): void {
		const firstRedeemable = accounts.find(canSpend);
		this.#source = source;
		const savedKey = this.#restoreKey ?? this.#menu.selectedKey;
		this.#menu.setItems(accounts, savedKey ?? (firstRedeemable && accountKey(firstRedeemable)));
		if (!source) this.#restoreKey = undefined;
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
		if (savedKey === undefined || savedKey !== this.#menu.selectedKey) this.#viewport.reveal();
		this.#updateList();
	}

	#syncLocale(): void {
		const locale = getLocale();
		if (locale === this.#locale) return;
		this.#locale = locale;
		this.title = t("overlays.reset_usage_selector.title");
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
		this.#updateList();
	}

	#getListState(): ListState | undefined {
		const filterError = compileMenuRegex(this.#search.value)?.error;
		const selected = this.#menu.selectedItem;
		const unavailable = selected && !canSpend(selected);
		return resolveListState({
			sourceCount: this.#menu.items.length,
			visibleCount: this.#menu.visibleItems.length,
			filtered: Boolean(this.#menu.query.trim()),
			filterError,
			source:
				this.#source ??
				(!filterError && unavailable
					? {
							kind: "unavailable",
							reason: t("overlays.reset_usage_selector.unavailable_reason", {
								unavailableReason: blockedReason(selected),
							}),
						}
					: undefined),
			empty: t("overlays.reset_usage_selector.no_accounts"),
		});
	}

	#updateList(): void {
		this.#nativeRoot = undefined;
		this.#pickerRoot = undefined;
		this.#listContainer.clear();

		const state = this.#getListState();
		const items = state?.kind === "error" || state?.kind === "loading" ? [] : this.#menu.visibleItems;
		const total = items.length;
		const { startIndex, endIndex } =
			total > 0
				? this.#viewport.layout(
						items.map(() => 1),
						this.#menu.selectedIndex,
						RESET_SELECTOR_MAX_VISIBLE,
					)
				: { startIndex: 0, endIndex: 0 };

		const rows: string[] = [];
		for (let i = startIndex; i < endIndex; i++) {
			const account = items[i];
			if (!account) continue;
			const isSelected = i === this.#menu.selectedIndex;
			const redeemable = canSpend(account);
			const countLabel = accountCountLabel(account);
			const countText = account.error
				? theme.fg("error", countLabel)
				: redeemable
					? theme.fg("success", countLabel)
					: theme.fg("dim", countLabel);
			const activeTag = account.active ? theme.fg("muted", t("overlays.reset_usage_selector.active_tag")) : "";
			const safeLabel = oneLine(account.label);
			const providerTag = theme.fg(
				"muted",
				`[${oneLine(account.providerLabel)} · #${account.target.credentialId}] `,
			);
			if (isSelected) {
				const name = redeemable ? theme.fg("accent", safeLabel) : theme.fg("dim", safeLabel);
				rows.push(`${theme.fg("accent", `${theme.nav.cursor} `)}${providerTag}${name}${activeTag}  ${countText}`);
			} else {
				const name = redeemable ? safeLabel : theme.fg("dim", safeLabel);
				rows.push(`  ${providerTag}${name}${activeTag}  ${countText}`);
			}
		}

		if (rows.length > 0) {
			const sv = new ScrollView(rows, {
				height: rows.length,
				scrollbar: "auto",
				totalRows: total,
				theme: { track: t => theme.fg("muted", t), thumb: t => theme.fg("accent", t) },
			});
			sv.setScrollOffset(startIndex);
			this.#listContainer.addChild(sv);
		}

		if (state) {
			const tone = state.kind === "error" ? "error" : state.kind === "unavailable" ? "warning" : "muted";
			this.#listContainer.addChild(new TruncatedText(theme.fg(tone, oneLine(state.text)), 0, 0));
		}
		if (this.#search.focused || this.#search.value) {
			this.#listContainer.addChild(
				new TruncatedText(
					this.#search.render(72, { muted: text => theme.fg("muted", text), showRegexError: false }),
					0,
					0,
				),
			);
		}

		const pending = items.find(item => this.#menu.isPending(item));
		this.#listContainer.addChild(
			pending
				? new Text(theme.fg("warning", oneLine(this.#confirmationMessage(pending))), 0, 0)
				: new MenuHints(
						() =>
							t(
								state
									? "overlays.reset_usage_selector.selection_hint_inactive"
									: "overlays.reset_usage_selector.selection_hint",
								{
									editorKeys: editorKeys("tui.select.up", "tui.select.down"),
									value: formatKeyHint("enter"),
									editorKey: editorKey("tui.select.cancel"),
								},
							),
						text => theme.fg("muted", text),
						"jk gg/G C-u d e y",
					),
		);
	}

	/** What a reset of `account` spends and covers, without key instructions. */
	#confirmationNotes(account: ResetUsageAccount): { subject: string; notes: string[] } {
		const subject = account.credit?.title
			? `“${account.credit.title}”`
			: t("overlays.reset_usage_selector.one_saved_reset");
		const notes: string[] = [];
		if (account.credit?.program === "juniper_tide") {
			notes.push(t("overlays.reset_usage_selector.claude_limit_note"));
		} else if (account.credit?.clears?.length) {
			notes.push(
				t("overlays.reset_usage_selector.covers", {
					join: `${account.credit.clears.map(formatUsageResetWindow).join(", ")}`,
				}),
			);
		}
		if (account.credit?.requiresLimit === false) {
			notes.push(t("overlays.reset_usage_selector.early_use"));
		}
		return { subject, notes };
	}

	#confirmationMessage(account: ResetUsageAccount): string {
		const { subject, notes } = this.#confirmationNotes(account);
		return [
			t("overlays.reset_usage_selector.confirm_spend", {
				value: `${formatKeyHint("enter")}`,
				subject: `${subject}`,
				label: `${account.label}`,
				providerLabel: `${account.providerLabel}`,
			}),
			...notes,
			t("overlays.reset_usage_selector.cancel_hint", { editorKey: `${editorKey("tui.select.cancel")}` }),
		].join(" ");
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
		this.#search.restoreNavigation(state.search);
		this.#menu.cancelConfirmation();
		this.#menu.setQuery(this.#search.query);
		if (this.#source?.kind === "loading") this.#restoreKey = state.selectedKey;
		else if (typeof state.selectedKey === "string") this.#menu.setSelectedKey(state.selectedKey);
		this.#viewport.setTop(state.viewportTop);
		this.#nativeItems = undefined;
		this.#pickerItems = undefined;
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
				this.#pickerItems = undefined;
			}
			this.#updateList();
			return;
		}
		if (this.#help.handleInput(data)) return;
		const action = this.#keys.read(data);
		if (action === undefined || action === "pending") return;
		const motion = applyMenuMotion(action, this.#menu, this.#viewport, { wrap: true });
		if (motion.handled) {
			if (motion.selectionChanged) this.#menu.cancelConfirmation();
			this.#updateList();
		} else if (action.kind === "search") {
			this.#search.focused = true;
			this.#menu.cancelConfirmation();
			this.#updateList();
		} else if (action.kind === "cancel") {
			if (this.#menu.cancelConfirmation()) {
				this.#updateList();
			} else this.#onCancelCallback();
		} else if (action.kind === "confirm") this.#activateSelection();
	}

	#activateSelection(): void {
		if (this.#getListState()) return;
		const result = this.#menu.requestActivation();
		if (result.kind === "pending") {
			this.#updateList();
			return;
		}
		if (result.kind === "confirmed") {
			this.#onSelectCallback(result.item);
		}
	}

	override describe(cx: DescribeContext): NativeNode {
		this.#syncLocale();
		if (this.#help.open) return this.#help.describe();
		if (cx.supports("picker")) return this.#describePicker();
		if (this.#nativeRoot) return this.#nativeRoot;
		this.#nativeItems ??= this.#menu.visibleItems.map(account => {
			const redeemable = canSpend(account);
			const detail = [span(`${oneLine(account.providerLabel)} · #${account.target.credentialId}`, "muted")];
			if (account.active) detail.push(span(t("overlays.reset_usage_selector.active_tag"), "muted"));
			return node(
				"item",
				{
					label: redeemable ? oneLine(account.label) : [span(oneLine(account.label), "dim")],
					detail,
					value: [span(accountCountLabel(account), account.error ? "error" : redeemable ? "success" : "dim")],
				},
				undefined,
				this.#menu.adapter.getKey(account),
			);
		});
		const state = this.#getListState();
		const items = state?.kind === "error" || state?.kind === "loading" ? [] : this.#nativeItems;
		const pending =
			!state && this.#menu.selectedItem && this.#menu.isPending(this.#menu.selectedItem)
				? this.#menu.selectedItem
				: undefined;
		const tone = state?.kind === "error" ? "error" : state?.kind === "unavailable" ? "warning" : "muted";
		const children: NativeNode[] = [
			node(
				"list",
				{
					selected: items.length ? (this.#menu.selectedKey ?? null) : null,
					...(state && items.length === 0 ? { empty: [span(oneLine(state.text), tone)] } : {}),
					max: { lines: RESET_SELECTOR_MAX_VISIBLE },
				},
				items,
				"list",
			),
			pending
				? text([span(oneLine(this.#confirmationMessage(pending)), "warning")])
				: hintsRow([
						actionHint(["tui.select.up", "tui.select.down"], t("tui.ask.hint.select")),
						state ? undefined : { keys: ["enter"], label: t("overlays.reset_usage_selector.spend_reset") },
						actionHint("tui.select.cancel", t("tui.ask.hint.cancel")),
					]),
		];
		if (state && items.length > 0) children.push(text([span(oneLine(state.text), tone)]));
		if (this.#search.focused || this.#search.value) {
			children.push(node("input", { text: this.#search.value, cursor: this.#search.cursor }, undefined, "search"));
		}
		this.#nativeRoot = overlayCard(this.nativeRole, this.title, children);
		return this.#nativeRoot;
	}

	/**
	 * The docked md picker: accounts as provider-marked cards with their resets
	 * as facts, the active account checked, unusable ones disabled with the
	 * reason; the first `Spend reset` turns the selected row into a confirm strip.
	 */
	#describePicker(): NativeNode {
		if (this.#pickerRoot) return this.#pickerRoot;
		const state = this.#getListState();
		const accounts = state?.kind === "error" || state?.kind === "loading" ? [] : this.#menu.visibleItems;
		const items =
			accounts.length === 0
				? []
				: (this.#pickerItems ??= accounts.map(account => accountPickerItem(account, accountKey(account))));
		const pending =
			!state && this.#menu.selectedItem && this.#menu.isPending(this.#menu.selectedItem)
				? this.#menu.selectedItem
				: undefined;
		const unavailable = state?.kind === "unavailable" && items.length > 0 ? state.text : undefined;
		// The strip asks the question over the row; what the reset covers reads in the subtitle meanwhile.
		let confirm: TspPickerProps["confirm"] = null;
		let subtitle: TspPickerProps["subtitle"] = unavailable ?? t("overlays.reset_usage_selector.subtitle");
		if (pending) {
			const { subject, notes } = this.#confirmationNotes(pending);
			confirm = {
				text: t("overlays.reset_usage_selector.confirm_question", {
					subject: `${subject}`,
					oneLine: `${oneLine(pending.label)}`,
				}),
				act: "confirm",
				label: t("overlays.reset_usage_selector.spend"),
			};
			if (notes.length > 0) subtitle = oneLine(notes.join(" "));
		}
		this.#pickerRoot = dockedPicker({
			title: t("overlays.reset_usage_selector.resets_title"),
			subtitle,
			icon: "refresh",
			noun: "accounts",
			size: "md",
			layout: "cards",
			preview: "none",
			...pickerQuery(this.#search.input),
			placeholder: t("overlays.reset_usage_selector.search"),
			columns: [
				{ id: "expires", priority: 1 },
				{ id: "resets", priority: 2 },
			],
			items,
			current: accounts.filter(account => account.active).map(accountKey),
			selected: accounts.length ? (this.#menu.selectedKey ?? null) : null,
			...pickerListState(unavailable ? undefined : state),
			actions: [
				...(!state && this.#menu.selectedItem
					? [
							pickerAction("confirm", t("overlays.reset_usage_selector.spend_reset_button"), "enter", {
								primary: true,
							}),
						]
					: []),
				{
					...CLOSE_ACTION,
					label: this.#search.focused
						? t("tui.picker.back_to_list")
						: this.#search.value
							? t("tui.picker.clear_search")
							: t("tui.picker.close"),
				},
			],
			confirm,
		});
		return this.#pickerRoot;
	}

	/** Point the menu at `key`; moving to another account drops a pending confirmation. */
	#selectKey(key: string): boolean {
		if (this.#menu.selectedKey === key) return true;
		this.#menu.cancelConfirmation();
		this.#menu.setSelectedKey(key);
		this.#viewport.reveal();
		if (this.#menu.selectedKey !== key) return false;
		this.#updateList();
		return true;
	}

	/**
	 * Picker: a row click selects, a double-click or `Spend reset` presses
	 * Enter (so spending still takes a second activation, on the confirm
	 * strip), the strip's `Keep` drops the confirmation and `Close` cancels.
	 * Card list: a click (or double-click) on an account highlights it and
	 * presses Enter.
	 */
	handleNativeEvent(event: NativeUiEvent): void {
		if (this.#help.open) {
			if (event.type === "action") this.#help.handleInput("\x1b");
			return;
		}
		const ev = pickerEvent(event, PICKER_KEY);
		if (ev?.kind === "action") {
			if (ev.act === "confirm") this.#activateSelection();
			else if (ev.act === "clear") {
				this.#search.setValue("");
				this.#menu.setQuery("");
				this.#viewport.reveal();
				this.#nativeItems = undefined;
				this.#pickerItems = undefined;
				this.#updateList();
			} else if (ev.act === "cancel" && this.#menu.cancelConfirmation()) {
				this.#updateList();
			} else if (ev.act === "close" || ev.act === "cancel") this.handleInput(this.#search.focused ? "\x03" : "\x1b");
			return;
		}
		if (this.#source || compileMenuRegex(this.#search.value)?.error) return;
		if (ev) {
			if (this.#selectKey(ev.item) && ev.kind === "activate") this.#activateSelection();
			return;
		}
		if ((event.type !== "select" && event.type !== "activate") || event.key !== "list") return;
		if (this.#selectKey(event.item)) this.#activateSelection();
	}
}
