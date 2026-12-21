/** @jsxImportSource @oh-my-pi/pi-tui */
/** The account picker `/session pin` opens for the current model provider. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { SessionPinAccount } from "../../../modes/view-model/overlays/session-account-selector";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { SelectSheet, type SheetNavigation } from "./select-sheet";

export interface SessionAccountSelectorProps {
	readonly navigation?: SheetNavigation;
	onLeave?(state: SheetNavigation): void;
	readonly provider: string;
	readonly accounts: readonly SessionPinAccount[];
	onSelect(account: SessionPinAccount): void;
	onCancel(): void;
}

/** What tells two accounts of one provider apart besides their label: the organization, project or host. */
function accountDetail(account: SessionPinAccount): string {
	const parts = [account.orgName ?? account.orgId, account.projectId, account.enterpriseUrl].filter(
		(part): part is string => typeof part === "string" && part.trim().length > 0 && !account.label.includes(part),
	);
	return parts.join(" · ");
}

export function SessionAccountSelector(props: SessionAccountSelectorProps): JSXNode {
	const byId = new Map(props.accounts.map(account => [String(account.credentialId), account]));
	const active = props.accounts.find(account => account.active);
	return (
		<SelectSheet
			searchable navigation={props.navigation} onLeave={props.onLeave}
			title={t("overlaysModel.sessionAccount.title.picker", { provider: props.provider })}
			subtitle={t("overlaysModel.sessionAccount.subtitle")}
			icon="key-round"
			noun={t("overlaysModel.sessionAccount.noun")}
			items={props.accounts.map(account => ({
				id: String(account.credentialId),
				label: account.label,
				detail: accountDetail(account),
				mark: { text: account.email ?? account.label, seed: account.label },
			}))}
			initial={active ? String(active.credentialId) : undefined}
			current={active ? [String(active.credentialId)] : []}
			confirmLabel={t("overlaysModel.sessionAccount.action.pin")}
			// Natively the active account carries the current check; the terminal list says it in words.
			term={{
				title: t("overlaysModel.sessionAccount.title.terminal", { provider: props.provider.replace(/\s+/g, " ") }),
				hint: null,
				labels: Object.fromEntries(
					props.accounts.map(account => [
						String(account.credentialId),
						{ label: account.label, detail: account.active ? t("overlaysModel.sessionAccount.active") : undefined },
					]),
				),
			}}
			onPick={id => {
				const account = byId.get(id);
				if (account) props.onSelect(account);
			}}
			onCancel={props.onCancel}
		/>
	);
}
