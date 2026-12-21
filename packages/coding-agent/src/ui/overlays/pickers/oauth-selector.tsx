/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The provider picker for `/login` and `/logout` (and the setup wizard's
 * "Connect a provider" sheet).
 *
 * Login lists every OAuth provider not disabled; logout lists those with
 * stored credentials. Each row tells whether the provider is signed in and
 * where its credential comes from; the host may validate stored credentials
 * and report each provider's state (`checking`, `valid`, `invalid`).
 * Activating an unavailable provider explains why instead of picking it.
 * Open search explicitly; confirming a filter never starts an account action.
 */
import type { CredentialOrigin, CredentialsApi, KeysApi } from "@oh-my-pi/pi-ai";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthProviderInfo } from "@oh-my-pi/pi-ai/oauth/types";
import {
	type Accessor,
	batch,
	computed,
	onCleanup,
	type JSXNode,
	type KeyEvent,
	read,
	type Reactive,
	signal,
} from "@oh-my-pi/pi-tui";
import type { TspPickerAction, TspPickerItem, TspText, TspTone } from "@oh-my-pi/pi-wire";
import { fuzzyFilter } from "../../../utils/fuzzy";
import "../../styles/pickers/oauth";
import type { OAuthLookTerm, OAuthRowStatus } from "../../styles/pickers/oauth";
import { MenuSearchField } from "../../keys/menu-search-field";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";
import { cancelKbd } from "../../keys/hints";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { compileMenuRegex } from "@oh-my-pi/pi-tui/menu-search";
import { scrollWindow } from "@oh-my-pi/pi-tui/term/painters/picker";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { provenanceColor, provenanceGlyph, uiProvenance } from "@oh-my-pi/pi-tui/theme/provenance";

/** Credential presence and provenance the picker shows. */
export interface OAuthSelectorAuthSource {
	readonly credentials: Pick<CredentialsApi, "has">;
	readonly keys: Pick<KeysApi, "source">;
}

/** A provider's credential check, as the host reports it. */
export type OAuthAuthState = "checking" | "valid" | "invalid";

/**
 * How a host other than `/login` presents the sheet (the setup wizard): its
 * heading, `role` and size, a status line docked above the action bar, and
 * the action Esc runs in place of Close (it cancels like Close).
 */
export interface OAuthSelectorSheet {
	readonly title: string;
	readonly subtitle: TspText;
	readonly role: string;
	readonly size: "md" | "lg";
	readonly status?: TspText;
	readonly leave: { readonly id: string; readonly label: string };
}

export interface OAuthNavigation {
	readonly search: ReturnType<MenuSearchField["navigationSnapshot"]>;
	readonly selected: string | null;
	readonly top?: number;
}

/** The same eligibility drives both validation and presentation, including alias logins. */
export function eligibleOAuthProviders(catalogue: readonly OAuthProviderInfo[], mode: "login" | "logout", auth: OAuthSelectorAuthSource, disabledProviders: readonly string[] = []) {
	if (mode === "logout") return catalogue.filter(provider => auth.credentials.has(provider.id));
	const disabled = new Set(disabledProviders);
	return catalogue.filter(provider => !disabled.has(provider.id) && !(provider.storeCredentialsAs && disabled.has(provider.storeCredentialsAs)));
}

export interface OAuthSelectorProps {
	readonly mode: "login" | "logout";
	readonly auth: OAuthSelectorAuthSource;
	readonly initial?: OAuthNavigation;
	onLeave?(state: OAuthNavigation): void;
	/** The catalogue (default: every registered OAuth provider). */
	readonly providers?: readonly OAuthProviderInfo[];
	/** Login entries to hide (by id or by the provider they store credentials under). */
	readonly disabledProviders?: readonly string[];
	/** Credential checks by provider id. */
	readonly authState?: Accessor<ReadonlyMap<string, OAuthAuthState>>;
	/** Bumped after a sign-in stored a credential: re-read credential state. */
	readonly authRevision?: Accessor<number>;
	readonly sheet?: Reactive<OAuthSelectorSheet | undefined>;
	/** Rows the picker may use on a short screen (the list window shrinks to fit). */
	readonly maxHeight?: Accessor<number | undefined>;
	onSelect(providerId: string): void;
	onCancel(): void;
}

const MAX_VISIBLE = 10;
/** Compact, human-readable tag for each credential-origin leg. */
function originLabel({ kind, envVar }: CredentialOrigin, showEnvVar = true): string {
	if (kind === "runtime") return "--api-key";
	if (kind === "env" && showEnvVar && envVar) {
		return t("overlaysModel.oauthSelector.origin.envVar", { name: envVar });
	}
	return t(`overlaysModel.oauthSelector.origin.${kind}`);
}

/** Visible list rows for a screen of `lines` rows: keep the chrome, never below three rows unless forced. */
function visibleRows(lines: number | undefined): number {
	if (lines === undefined) return MAX_VISIBLE;
	const strict = lines - 3;
	const relaxed = lines - 2;
	return Math.min(MAX_VISIBLE, Math.max(1, strict, Math.min(relaxed, 3)));
}

function initials(name: string): string {
	return name
		.split(/[^\p{L}\p{N}]+/u)
		.filter(word => word.length > 0)
		.slice(0, 2)
		.map(word => word[0]!.toUpperCase())
		.join("");
}

export function OAuthSelector(props: OAuthSelectorProps): JSXNode {
	const login = props.mode === "login";
	const auth = props.auth;
	const revision = (): number => props.authRevision?.() ?? 0;
	const hasAuth = (id: string): boolean => (login ? auth.keys.source(id) !== undefined : auth.credentials.has(id));
	const sourceLabel = (id: string): string | undefined => {
		const origin = auth.keys.source(id);
		if (!origin) return undefined;
		return originLabel(origin);
	};
	const catalogue = props.providers ?? getOAuthProviders();
	const providers = computed(() => {
		revision();
		return eligibleOAuthProviders(catalogue, props.mode, auth, props.disabledProviders);
	});
	const unavailable = (provider: OAuthProviderInfo) => login
		? provider.available ? undefined : t("overlaysModel.oauthSelector.unavailable.status")
		: auth.credentials.has(provider.id) ? undefined : t("overlaysModel.oauthSelector.unavailable.credential");
	const searchText = (provider: OAuthProviderInfo): string => {
		let text = `${provider.name} ${provider.id}`;
		const origin = auth.keys.source(provider.id);
		if (origin) {
			text += ` ${t("overlaysModel.oauthSelector.search.authenticated")} ${originLabel(origin, false)}`;
			if (origin.envVar) text += ` ${origin.envVar}`;
		}
		if (unavailable(provider)) text += " " + t("overlaysModel.oauthSelector.search.unavailable");
		return text;
	};

	const field = new MenuSearchField();
	const keys = new MenuKeyReader();
	field.restoreNavigation(props.initial?.search);
	const search = signal({ text: field.value, cursor: field.cursor, query: field.query, focused: field.focused });
	const editing = () => search().focused;
	const status = signal<string | null>(null);
	const top = signal<number | undefined>(props.initial?.top);
	const rows = computed(() => visibleRows(props.maxHeight?.()));
	const showSearch = (): boolean => editing() || providers().length > rows() || search().text.length > 0;
	const pattern = computed(() => compileMenuRegex(search().text));
	const visible = computed(() => {
		const query = search().query.trim();
		const all = providers();
		const regex = compileMenuRegex(query)?.regex;
		if (regex) return all.filter(provider => regex.test(searchText(provider)));
		return query ? fuzzyFilter([...all], query, searchText) : all;
	});
	const selected = signal<string | null>(visible().find(provider => provider.id === props.initial?.selected)?.id ?? visible()[0]?.id ?? null);
	onCleanup(() => props.onLeave?.({ search: field.navigationSnapshot(), selected: selected.peek(), top: top.peek() }));
	const state = (id: string): OAuthAuthState | undefined => props.authState?.().get(id);
	const message = () => pattern()?.error ?? status() ?? (login && catalogue.length && !providers().length
		? t("overlaysModel.oauthSelector.unavailable.allDisabled") : undefined);
	const publish = () => batch(() => {
		const changed = field.query !== search.peek().query;
		search.set({ text: field.value, cursor: field.cursor, query: field.query, focused: field.focused });
		status.set(null);
		keys.reset();
		if (changed) { top.set(undefined); selected.set(visible()[0]?.id ?? null); }
	});
	const confirm = (): void => {
		if (pattern()?.error) return;
		if (editing()) { field.acceptPreview(); publish(); return; }
		const provider = visible().find(p => p.id === selected());
		if (!provider) return;
		const reason = unavailable(provider);
		if (reason) { status.set(reason); return; }
		status.set(null);
		props.onSelect(provider.id);
	};
	const pick = (id: string, activate: boolean): void => {
		if (!visible().some(provider => provider.id === id) || pattern()?.error) return;
		if (editing()) { if (activate) confirm(); return; }
		batch(() => { selected.set(id); top.set(undefined); status.set(null); });
		if (activate) confirm();
	};
	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return true;
		if (field.handle(key)) { publish(); return true; }
		const action = keys.read(key);
		if (!action || action === "pending") return true;
		const list = visible();
		const index = list.findIndex(provider => provider.id === selected());
		switch (action.kind) {
			case "search": field.focus(); publish(); break;
			case "cancel": props.onCancel(); break;
			case "confirm": if (key.kind !== "repeat") confirm(); break;
			case "scroll": {
				const start = top() ?? scrollWindow(list.length, index, rows()).start;
				top.set(Math.max(0, Math.min(list.length - rows(), start + action.delta)));
				break;
			}
			case "move": case "boundary": case "page": case "halfPage": {
				if (!list.length) break;
				const at = action.kind === "boundary" ? (action.edge === "first" ? 0 : list.length - 1)
					: action.kind === "move" ? (index + action.delta + list.length) % list.length
					: Math.max(0, Math.min(list.length - 1, index + action.delta * (action.kind === "page" ? rows() : Math.max(1, Math.floor(rows() / 2)))));
				pick(list[at]!.id, false);
				break;
			}
		}
		return true;
	};

	const item = (provider: OAuthProviderInfo): TspPickerItem => {
		const origin = auth.keys.source(provider.id);
		const check = state(provider.id);
		const dot: TspTone =
			check === "checking"
				? "pending"
				: check === "invalid"
					? "error"
					: check === "valid" || hasAuth(provider.id)
						? "success"
						: "muted";
		const source = sourceLabel(provider.id);
		const detail = !source
			? "Not configured"
			: origin?.kind === "oauth"
				? `Signed in · ${source}`
				: `API key · ${source}`;
		const originFeature = login && provider.loginFeatureId ? uiProvenance("features", provider.loginFeatureId) : undefined;
		return {
			id: provider.id,
			label: originFeature ? [{ t: provider.name }, { t: ` ${provenanceGlyph(originFeature)}`, s: provenanceColor(originFeature) }] : provider.name,
			detail,
			mark: { text: initials(provider.name), seed: provider.id },
			dot,
			disabled: unavailable(provider),
		};
	};
	const items = computed(() => {
		revision();
		return providers().map(item);
	});
	const actions = (): TspPickerAction[] => {
		const sheet = read(props.sheet);
		return [
			pickerAction(
				"confirm",
				login ? "Sign in" : "Sign out",
				"enter",
				login ? { primary: true } : { primary: true, danger: true },
			),
			sheet ? pickerAction(sheet.leave.id, sheet.leave.label, cancelKbd(), { end: true }) : closeAction(),
		];
	};
	const term = (): OAuthLookTerm => {
		const statuses: Record<string, OAuthRowStatus> = {};
		for (const provider of visible()) {
			const check = state(provider.id);
			const status: OAuthRowStatus =
				check === "checking"
					? "checking"
					: check === "invalid"
						? "invalid"
						: check === "valid" || hasAuth(provider.id)
							? "valid"
							: "none";
			statuses[provider.id] = status;
		}
		const sources: Record<string, string> = {};
		for (const provider of visible()) {
			const source = sourceLabel(provider.id);
			if (source) sources[provider.id] = source;
		}
		const query = search();
		const empty = providers().length === 0 ? t(`overlaysModel.oauthSelector.empty.${props.mode}`) : "No matching providers";
		return {
			look: "omp.oauth",
			editing: editing(),
			title: login ? "Select provider to login" : "Select provider to logout",
			top: top(),
			maxRows: rows(),
			statuses,
			sources,
			unavailable: visible()
				.filter(provider => !!unavailable(provider))
				.map(provider => provider.id),
			searchLine: showSearch() ? (query.text.trim() ? query : null) : undefined,
			empty: visible().length === 0 ? empty : undefined,
			status: message(),
		};
	};
	const sheetProp = <K extends keyof OAuthSelectorSheet>(key: K): OAuthSelectorSheet[K] | undefined =>
		read(props.sheet)?.[key];

	return (
		<col>
			<picker
				key={PICKER_KEY}
				role={() => sheetProp("role")}
				title={() => sheetProp("title") ?? (login ? "Sign in" : "Sign out")}
				subtitle={() => sheetProp("subtitle") ?? (login ? "Pick a provider" : "Remove stored credentials")}
				icon="key-round"
				noun="providers"
				size={() => sheetProp("size") ?? "md"}
				layout="cards"
				preview="none"
				query={() => (showSearch() ? search().text : null)}
				cursor={() => (showSearch() ? search().cursor : undefined)}
				placeholder="Search providers…"
				items={items}
				order={() => (search().text.length > 0 ? visible().map(provider => provider.id) : undefined)}
				selected={selected}
				total={() => providers().length}
				empty={() => t(`overlaysModel.oauthSelector.empty.${props.mode}`)}
				message={message}
				strip={() => {
					const label = sheetProp("status");
					return label ? { label, items: [] } : undefined;
				}}
				actions={actions}
				term={term}
				onKey={onKey}
				onSelect={id => pick(id, false)}
				onActivate={id => pick(id, true)}
				onAction={act => {
					if (act === "confirm" || (editing() && act === "searchConfirm")) confirm();
					else if (act === "clear") { field.restoreNavigation({ value: "", query: "" }); publish(); }
					else if (act === "close" || act === "cancel" || act === sheetProp("leave")?.id) {
						if (field.back()) publish(); else props.onCancel();
					}
				}}
			/>
		</col>
	);
}
