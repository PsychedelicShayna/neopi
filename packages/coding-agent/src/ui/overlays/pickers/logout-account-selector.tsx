/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The account picker `/logout` opens once the provider is chosen. Enter uses the primary sign-out action; for
 * providers with separate local sign-out and disconnect actions, only the explicit disconnect revokes access.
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
import type { LogoutAccount, LogoutAccountAction } from "../../../modes/view-model/overlays/logout-account-selector";
import { closeAction, pickerAction, SelectSheet } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";
import { bindingGlyph, selectNavGlyphs } from "../../styles/panels/common";

import type { SheetNavigation as LogoutNavigation } from "./select-sheet";

export interface LogoutAccountSelectorProps {
	readonly provider: string;
	readonly accounts: readonly LogoutAccount[];
	onSelect(account: LogoutAccount, action: LogoutAccountAction): void;
	onOpenConnection(url: string): void;
	onCancel(): void;
	readonly initial?: LogoutNavigation;
	onLeave?(state: LogoutNavigation): void;
}

const LOCAL_LABEL = "Sign out on this device";
const EMPTY = "No stored accounts to log out";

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
	const current = accounts.filter(account => account.active).map(account => String(account.credentialId));
	const selected = signal<string | null>(
		props.initial?.selected ?? current[0] ?? (accounts[0] ? String(accounts[0].credentialId) : null),
	);
	const selectedAccount = (): LogoutAccount | undefined => byId.get(selected() ?? "");
	const actions = (): TspPickerAction[] => {
		const connection = selectedAccount()?.connection;
		const result = [
			pickerAction("confirm", connection ? LOCAL_LABEL : "Sign out", confirmKbd(), { primary: true, danger: true }),
		];
		if (connection) result.push(pickerAction("disconnect", connection.disconnectLabel, "f5", { danger: true }));
		if (connection?.manage) result.push(pickerAction("manage", connection.manage.label, "f6"));
		result.push(closeAction());
		return result;
	};
	const rows = Object.fromEntries(accounts.map(account => [String(account.credentialId), accountRow(account)]));
	return (
		<SelectSheet
			searchable
			navigation={props.initial}
			onLeave={props.onLeave}
			title={`${props.provider} accounts`}
			subtitle={
				accounts.some(account => account.connection)
					? "Sign out here or disconnect on all devices"
					: "Pick the account to sign out"
			}
			icon="key-round"
			noun="accounts"
			layout="cards"
			items={accounts.map(account => ({
				id: String(account.credentialId),
				label: account.label,
				...(account.detail ? { detail: account.detail } : {}),
				...(account.connection ? {} : { badges: [{ text: account.type === "oauth" ? "login" : "api key" }] }),
			}))}
			current={current}
			selected={selected}
			empty={EMPTY}
			actions={actions}
			term={() => {
				const connection = selectedAccount()?.connection;
				const manage = connection?.manage;
				const confirmKey = bindingGlyph("tui.select.confirm", "enter");
				const cancelKey = bindingGlyph("tui.select.cancel", "escape");
				return {
					title: `Select ${props.provider} account to log out`.replace(/\s+/g, " "),
					rows,
					empty: [{ t: EMPTY, s: "muted" }],
					hint: connection
						? `${selectNavGlyphs()} select · ${confirmKey} ${LOCAL_LABEL} · F5 ${connection.disconnectLabel}${manage ? ` · F6 ${manage.label}` : ""} · ${cancelKey} cancel`
						: `${selectNavGlyphs()} select · ${confirmKey} log out account · ${cancelKey} cancel`,
					...(connection ? { hintWrap: true } : {}),
					...(manage ? { notes: [[{ t: manage.url, s: "link" }]] } : {}),
					wrap: true,
				};
			}}
			onPick={id => {
				const account = byId.get(id);
				if (account) props.onSelect(account, account.connection ? "sign-out-local" : "disconnect");
			}}
			onAction={act => {
				const account = selectedAccount();
				if (act === "disconnect" && account?.connection) props.onSelect(account, "disconnect");
				else if (act === "manage" && account?.connection?.manage)
					props.onOpenConnection(account.connection.manage.url);
			}}
			onCancel={props.onCancel}
		/>
	);
}
