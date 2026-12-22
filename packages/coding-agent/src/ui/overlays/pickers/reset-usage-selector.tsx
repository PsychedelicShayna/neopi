/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The account picker for `/usage reset`: provider accounts with their saved
 * rate-limit resets. A reset is a scarce, irreversible credit, so spending
 * takes two activations: the first turns the selected row into a confirm
 * strip (what the reset covers reads in the subtitle), the second spends it.
 * Moving to another account, ⎋, or the strip's `cancel` drops the pending
 * confirmation; ⎋ with nothing pending (or `close`) cancels the picker.
 */
import {
	computed,
	type JSXNode,
	type KeyEvent,
	onCleanup,
	read,
	type Reactive,
	type ScrollRequest,
	signal,
} from "@oh-my-pi/pi-tui";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { MenuSearchField } from "../../keys/menu-search-field";
import { MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import { menuHelpLines } from "../../keys/menu-hints";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspPickerAction, TspPickerItem, TspPickerProps, TspSpan } from "@oh-my-pi/pi-wire";
import type { ResetUsageAccount } from "../../../modes/view-model/overlays/reset-usage-selector";
import { formatUsageResetWindow } from "../../../session/usage-display";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { bindingGlyph, selectNavGlyphs } from "../../styles/panels/common";

export interface ResetNavigation {
	readonly selectedKey?: string;
	readonly search: ReturnType<MenuSearchField["navigationSnapshot"]>;
}

export interface ResetUsageSelectorProps {
	readonly accounts: Reactive<readonly ResetUsageAccount[] | Error | undefined>;
	readonly initial?: ResetNavigation;
	onLeave?(state: ResetNavigation): void;
	onSelect(account: ResetUsageAccount): void;
	onCancel(): void;
	/** The clock expiries are measured against (default `Date.now`). */
	now?(): number;
}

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
/** The key hint, in the user's bindings. */
const hintText = (): string =>
	`${selectNavGlyphs()} select · ${bindingGlyph("tui.select.confirm", "enter")} spend a reset · ${bindingGlyph("tui.select.cancel", "escape")} cancel`;

const oneLine = (value: string): string => sanitizeText(value.replace(/[\r\n\t]+/g, " "));

/** The account's picker id: provider, credential and credit. */
export function resetAccountKey(account: ResetUsageAccount): string {
	return `${account.provider}:${account.target.credentialId}:${account.target.creditId ?? ""}`;
}

/** Reset count, usability, expiry and unavailability of an account row, or its error. */
function countLabel(account: ResetUsageAccount, now: number): string {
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
				expiryMs > now
					? t("overlays.reset_usage_selector.expires_in", { value: `${formatDuration(expiryMs - now)}` })
					: t("overlays.reset_usage_selector.expired");
		}
	}
	if (!canSpend(account)) countLabel += ` · ${blockedReason(account)}`;
	return countLabel;
}

/** The picker row of an account: provider mark, identity, its resets as a fact, unusable ones disabled with the reason. */
function pickerItem(account: ResetUsageAccount, now: number): TspPickerItem {
	const redeemable = account.redeemableCount > 0;
	const detail: TspSpan[] = [{ t: `${oneLine(account.providerLabel)} · #${account.target.credentialId}` }];
	const reason = account.error ?? (redeemable ? undefined : (account.unavailableReason ?? "no resets usable now"));
	if (reason) detail.push({ t: ` · ${oneLine(reason)}`, s: account.error ? "error" : "warning" });
	let resets: TspSpan;
	if (account.error) resets = { t: "unavailable", s: "error" };
	else if (!redeemable) resets = { t: `${account.availableCount} saved`, s: "dim" };
	else if (account.redeemableCount === account.availableCount)
		resets = { t: `${account.redeemableCount} usable`, s: "success" };
	else resets = { t: `${account.redeemableCount} of ${account.availableCount} usable`, s: "success" };
	const facts: Record<string, TspSpan[]> = { resets: [resets] };
	const expiry = account.expiresAt ? Date.parse(account.expiresAt) : Number.NaN;
	if (!Number.isNaN(expiry)) {
		facts.expires = [
			expiry > now ? { t: `expires in ${formatDuration(expiry - now)}`, s: "dim" } : { t: "expired", s: "warning" },
		];
	}
	return {
		id: resetAccountKey(account),
		label: oneLine(account.label),
		detail,
		mark: { text: account.providerLabel, seed: account.provider },
		facts,
		...(reason ? { disabled: oneLine(reason) } : {}),
	};
}

/** The terminal row of an account: `[Provider · #id] label (active)  counts`. */
function terminalRow(account: ResetUsageAccount, now: number): TspSpan[] {
	const redeemable = account.redeemableCount > 0;
	const spans: TspSpan[] = [
		{ t: `[${oneLine(account.providerLabel)} · #${account.target.credentialId}] `, s: "muted" },
		// Unusable accounts stay dim even when selected; the selection colors the rest.
		redeemable ? { t: oneLine(account.label) } : { t: oneLine(account.label), s: "dim" },
	];
	if (account.active) spans.push({ t: " (active)", s: "muted" });
	spans.push({ t: "  ", s: "text" });
	spans.push({ t: countLabel(account, now), s: account.error ? "error" : redeemable ? "success" : "dim" });
	return spans;
}

/** What a reset of `account` spends and covers, without key instructions. */
function confirmationNotes(account: ResetUsageAccount): { subject: string; notes: string[] } {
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

export function ResetUsageSelector(props: ResetUsageSelectorProps): JSXNode {
	const now = props.now?.() ?? Date.now();
	const field = new MenuSearchField();
	field.restoreNavigation(props.initial?.search);
	const draft = signal(field.navigationSnapshot());
	const keys = new MenuKeyReader();
	const help = signal(false);
	const scroll = signal<ScrollRequest | undefined>(undefined);
	const source = () => read(props.accounts);
	const accounts = computed(() => {
		const value = source();
		return !value || value instanceof Error ? [] : value;
	});
	const visible = computed(() => {
		draft();
		const query = field.query.trim();
		if (!query) return accounts();
		const regex = compileMenuRegex(query)?.regex;
		const text = (a: ResetUsageAccount) =>
			[a.label, a.provider, a.providerLabel, a.target.credentialId, a.credit?.title].join(" ");
		return regex ? accounts().filter(a => regex.test(text(a))) : fuzzyFilter([...accounts()], query, text);
	});
	const wanted = signal(props.initial?.selectedKey);
	const current = computed(() => {
		const id = wanted();
		return id === undefined
			? (visible().find(canSpend) ?? visible()[0])
			: visible().find(a => resetAccountKey(a) === id);
	});
	const selected = () => {
		const account = current();
		return account ? resetAccountKey(account) : null;
	};
	const pending = signal<ResetUsageAccount | undefined>(undefined);
	const armed = () => (pending() === current() ? pending() : undefined);
	let settled = false;
	onCleanup(() => {
		settled = true;
		props.onLeave?.({ selectedKey: selected() ?? wanted.peek(), search: field.navigationSnapshot() });
	});
	const error = () => compileMenuRegex(draft().value)?.error;
	const status = () => {
		const value = source();
		if (!value) return t("overlaysModel.controller.account.checking_resets");
		if (value instanceof Error) return oneLine(value.message);
		if (error()) return error();
		const account = current();
		if (account && !canSpend(account))
			return t("overlays.reset_usage_selector.unavailable_reason", { unavailableReason: blockedReason(account) });
		return undefined;
	};
	const sync = () => {
		keys.reset();
		pending.set(undefined);
		draft.set(field.navigationSnapshot());
		wanted.set(undefined);
	};
	const back = () => {
		if (settled) return;
		if (help()) help.set(false);
		else if (armed()) pending.set(undefined);
		else if (field.back()) sync();
		else {
			settled = true;
			props.onCancel();
		}
	};
	const activate = () => {
		const account = current();
		if (settled || field.focused || help() || error() || !account || !canSpend(account)) return;
		if (armed() !== account) {
			pending.set(account);
			return;
		}
		settled = true;
		props.onSelect(account);
	};
	const pick = (id: string, spend: boolean) => {
		if (settled || help() || field.focused || error() || !visible().some(a => resetAccountKey(a) === id)) return;
		if (id !== selected()) {
			pending.set(undefined);
			wanted.set(id);
		}
		if (spend) activate();
	};
	const actions = (): TspPickerAction[] => {
		const account = current();
		if (!account || !canSpend(account) || draft().focused || help() || error()) return [closeAction()];
		return [
			pickerAction(
				"review:" + resetAccountKey(account),
				t("overlays.reset_usage_selector.spend_reset_button"),
				confirmKbd(),
				{ primary: true, danger: true },
			),
			closeAction(),
		];
	};
	const onKey = (key: KeyEvent): boolean => {
		if (settled || key.kind === "release") return true;
		if (!help() && field.handle(key)) {
			sync();
			return true;
		}
		if (help() || key.text === "?") {
			keys.reset();
			pending.set(undefined);
			if (key.text === "?" || matchesSelectCancel(key)) help.set(!help());
			return true;
		}
		const action = keys.read(key);
		if (!action || action === "pending") return true;
		if (action.kind === "cancel") back();
		else if (action.kind === "search") {
			field.focus();
			sync();
		} else if (action.kind === "confirm") {
			if (key.kind !== "repeat") activate();
		} else if (action.kind === "scroll") {
			const by = menuScrollBy(action);
			if (by) scroll.set({ by, n: (scroll.peek()?.n ?? 0) + 1 });
		} else if (
			action.kind === "boundary" ||
			action.kind === "move" ||
			action.kind === "page" ||
			action.kind === "halfPage"
		) {
			pending.set(undefined);
			const list = visible();
			if (!list.length) return true;
			const at = list.findIndex(a => a === current());
			const next =
				action.kind === "boundary"
					? action.edge === "first"
						? 0
						: list.length - 1
					: action.kind === "move"
						? (at + action.delta + list.length) % list.length
						: Math.max(0, Math.min(list.length - 1, at + action.delta * (action.kind === "page" ? 10 : 5)));
			wanted.set(resetAccountKey(list[next]!));
		}
		return true;
	};
	const helpText = () => menuHelpLines("jk gg/G C-u d e y").join(" · ");
	const rows = computed(() =>
		Object.fromEntries(accounts().map(account => [resetAccountKey(account), terminalRow(account, now)])),
	);
	const items = computed(() => visible().map(account => pickerItem(account, now)));

	const confirm = (): TspPickerProps["confirm"] => {
		const account = armed();
		if (!account) return null;
		const { subject } = confirmationNotes(account);
		return {
			text: t("overlays.reset_usage_selector.confirm_question", {
				subject: oneLine(subject),
				oneLine: oneLine(account.label),
			}),
			act: "spend:" + resetAccountKey(account),
			label: t("overlays.reset_usage_selector.spend"),
		};
	};
	const subtitle = (): TspPickerProps["subtitle"] => {
		if (help()) return helpText();
		const message = status();
		if (message) return [{ t: oneLine(message), s: "warning" }];
		const account = armed();
		const notes = account ? confirmationNotes(account).notes : [];
		return notes.length > 0 ? oneLine(notes.join(" ")) : t("overlays.reset_usage_selector.subtitle");
	};
	const term = () => {
		const account = armed();
		let hint: string | TspSpan[] = help() ? helpText() : hintText();
		if (account) {
			const { subject, notes } = confirmationNotes(account);
			const message = [
				t("overlays.reset_usage_selector.confirm_spend", {
					value: bindingGlyph("tui.select.confirm", "enter"),
					subject,
					label: account.label,
					providerLabel: account.providerLabel,
				}),
				...notes,
				t("overlays.reset_usage_selector.cancel_hint", { editorKey: bindingGlyph("tui.select.cancel", "escape") }),
			].join(" ");
			hint = [{ t: oneLine(message), s: "warning" }];
		}
		const message = status();
		return {
			title: t("overlays.reset_usage_selector.title"),
			rows: rows(),
			empty: [{ t: message ?? t("overlays.reset_usage_selector.no_accounts"), s: "muted" }],
			hint,
			hintWrap: true,
			notes: message ? ["", [{ t: oneLine(message), s: "warning" }]] : undefined,
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={t("overlays.reset_usage_selector.resets_title")}
				subtitle={subtitle}
				icon="refresh"
				noun="accounts"
				size="md"
				layout="cards"
				preview="none"
				query={() => (draft().focused || draft().value ? draft().value : null)}
				cursor={() => draft().cursor}
				scroll={scroll}
				state={() => (!source() ? "loading" : source() instanceof Error ? "error" : undefined)}
				columns={[
					{ id: "expires", priority: 1 },
					{ id: "resets", priority: 2 },
				]}
				items={items}
				current={() =>
					accounts()
						.filter(account => account.active)
						.map(resetAccountKey)
				}
				selected={selected}
				empty={() => status() ?? t("overlays.reset_usage_selector.no_accounts")}
				actions={actions}
				confirm={confirm}
				term={term}
				onKey={onKey}
				onSelect={key => pick(key, false)}
				onActivate={key => pick(key, true)}
				onAction={act => {
					const id = selected();
					if (id && (armed() ? act === "spend:" + id : act === "review:" + id)) activate();
					else if (act === "close" || act === "cancel") back();
				}}
			/>
		</col>
	);
}
