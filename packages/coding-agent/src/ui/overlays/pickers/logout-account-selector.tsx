/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The account picker `/logout` opens once the provider is chosen.
 *
 * A row click highlights an account; activating it (Enter, a second click,
 * `Sign out`) logs it out.
 */
import { computed, type JSXNode, type KeyEvent, onCleanup, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { fuzzyFilter } from "../../../utils/fuzzy";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { MenuSearchField } from "../../keys/menu-search-field";
import { MenuKeyReader, menuScrollBy } from "../../keys/menu-navigation";
import { menuHelpLines } from "../../keys/menu-hints";
import type { TspPickerAction, TspSpan } from "@oh-my-pi/pi-wire";
import type { LogoutAccount } from "../../../modes/view-model/overlays/logout-account-selector";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";
import { bindingGlyph, selectNavGlyphs } from "../../styles/panels/common";

export interface LogoutAccountSelectorProps {
	readonly provider: string;
	readonly accounts: readonly LogoutAccount[];
	onSelect(account: LogoutAccount): void;
	onCancel(): void;
	readonly initial?: LogoutNavigation;
	onLeave?(state: LogoutNavigation): void;
}

export interface LogoutNavigation {
	readonly selected: string | null;
	readonly search: ReturnType<MenuSearchField["navigationSnapshot"]>;
}

/** The terminal row of an account: label, `(active)`, then its detail. */
function accountRow(account: LogoutAccount): TspSpan[] {
	const spans: TspSpan[] = [{ t: account.label }];
	if (account.active) spans.push({ t: ` (${t("overlaysModel.logoutAccount.active")})`, s: "muted" });
	if (account.detail) spans.push({ t: `  ${account.detail}`, s: "dim" });
	return spans;
}

export function LogoutAccountSelector(props: LogoutAccountSelectorProps): JSXNode {
	const accounts = props.accounts;
	const byId = new Map(accounts.map(account => [String(account.credentialId), account]));
	const active = accounts.find(account => account.active);
	const field = new MenuSearchField();
	if (props.initial) field.restoreNavigation(props.initial.search);
	const keys = new MenuKeyReader();
	const help = signal(false);
	const scroll = signal<ScrollRequest | undefined>(undefined);
	const draft = signal(field.navigationSnapshot());
	const query = signal(field.query);
	const visible = computed(() => {
		const value = query();
		const pattern = compileMenuRegex(value)?.regex;
		const text = (account: LogoutAccount) => `${account.label} ${account.detail} ${account.provider}`;
		const filtered = pattern ? accounts.filter(account => pattern.test(text(account))) : value.trim() ? fuzzyFilter(accounts, value, text) : accounts;
		return filtered.map(account => String(account.credentialId));
	});
	const selected = signal<string | null>(props.initial?.selected ?? (active ? String(active.credentialId) : null));
	const current = () => visible().includes(selected() ?? "") ? selected() : visible()[0] ?? null;
	const error = () => compileMenuRegex(draft().value)?.error;
	const empty = () => error() ?? t(accounts.length ? "overlaysModel.logoutAccount.noMatches" : "overlaysModel.logoutAccount.empty");
	const sync = () => {
		draft.set(field.navigationSnapshot());
		query.set(field.query);
		selected.set(current());
	};
	let settled = false;
	onCleanup(() => {
		settled = true;
		props.onLeave?.({ selected: selected.peek(), search: field.navigationSnapshot() });
	});
	const confirm = (): void => {
		if (settled || help() || field.focused || error()) return;
		const account = byId.get(current() ?? "");
		if (!account) return;
		settled = true;
		props.onSelect(account);
	};
	const pick = (id: string, logout: boolean): void => {
		if (settled || help() || error() || !visible().includes(id)) return;
		field.acceptPreview();
		sync();
		selected.set(id);
		if (logout) confirm();
	};
	const back = () => {
		if (help()) help.set(false);
		else if (field.back()) sync();
		else if (!settled) { settled = true; props.onCancel(); }
	};
	const actions = (): TspPickerAction[] => {
		const id = current();
		const close = closeAction(t(draft().focused || help() ? "overlaysModel.logoutAccount.action.back" : "overlaysModel.logoutAccount.action.close"));
		if (!id || draft().focused || help() || error()) return [close];
		return [pickerAction(`sign-out:${id}`, t("overlaysModel.logoutAccount.action.signOut"), confirmKbd(), { primary: true, danger: true }), close];
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release" || settled) return false;
		if (!help() && field.handle(key)) { keys.reset(); sync(); return true; }
		if (help() || key.text === "?") {
			keys.reset();
			if (key.text === "?" || matchesSelectCancel(key)) help.set(!help());
			return true;
		}
		const action = keys.read(key);
		if (!action || action === "pending") return true;
		const ids = visible();
		if (action.kind === "search") { field.focus(); sync(); }
		else if (action.kind === "cancel") back();
		else if (action.kind === "confirm") confirm();
		else if (action.kind === "scroll") {
			const by = menuScrollBy(action);
			if (by) scroll.set({ by, n: (scroll()?.n ?? 0) + 1 });
		} else if (action.kind === "boundary") selected.set(ids.at(action.edge === "first" ? 0 : -1) ?? null);
		else if (ids.length && (action.kind === "move" || action.kind === "page" || action.kind === "halfPage")) {
			const at = ids.indexOf(current() ?? "");
			const next = action.kind === "move" ? (at + action.delta + ids.length) % ids.length
				: Math.max(0, Math.min(ids.length - 1, at + action.delta * (action.kind === "page" ? 10 : 5)));
			selected.set(ids[next]!);
		}
		return true;
	};
	const hints = () => {
		if (help()) return menuHelpLines("jk gg/G C-u d e y").join(" · ");
		const cancel = bindingGlyph("tui.select.cancel", "escape");
		return current() && !draft().focused ? t("overlaysModel.logoutAccount.footer", { select: selectNavGlyphs(), enter: bindingGlyph("tui.select.confirm", "enter"), cancel })
			: t("overlaysModel.logoutAccount.footerNoTarget", { cancel });
	};
	const items = accounts.map(account => ({
		id: String(account.credentialId),
		label: account.label,
		...(account.detail ? { detail: account.detail } : {}),
		badges: [{ text: t(`overlaysModel.logoutAccount.badge.${account.type}`) }],
	}));
	const rows: Record<string, TspSpan[]> = {};
	for (const account of accounts) rows[String(account.credentialId)] = accountRow(account);
	return (
		<col>
			<picker
				key={PICKER_KEY}
				title={() => t("overlaysModel.logoutAccount.title.picker", { provider: props.provider })}
				subtitle={() => error() ?? (help() ? hints() : t("overlaysModel.logoutAccount.subtitle"))}
				icon="key-round"
				noun={t("overlaysModel.logoutAccount.noun")}
				size="md"
				layout="cards"
				preview="none"
				onKey={onKey}
				query={() => draft().focused || draft().value ? draft().value : null}
				cursor={() => draft().cursor}
				order={visible}
				scroll={scroll}
				items={items}
				current={accounts.filter(account => account.active).map(account => String(account.credentialId))}
				selected={current}
				empty={empty}
				actions={actions}
				term={() => ({
					title: t("overlaysModel.logoutAccount.title.terminal", { provider: props.provider }),
					rows,
					empty: [{ t: empty(), s: "muted" }],
					hint: error() ?? hints(),
					wrap: true,
				})}
				onSelect={id => pick(id, false)}
				onActivate={id => pick(id, true)}
				onAction={act => {
					if (act === `sign-out:${current()}`) confirm();
					else if (act === "close" || act === "cancel") back();
				}}
			/>
		</col>
	);
}
