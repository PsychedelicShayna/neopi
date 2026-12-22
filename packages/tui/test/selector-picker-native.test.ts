import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { beforeAll, describe, expect, it, beforeEach, afterEach } from "bun:test";
import { getLocale, setLocale, t } from "@oh-my-pi/pi-utils/i18n";
import type { TspKind, TspPickerProps } from "@oh-my-pi/pi-wire";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { DescribeContext, NativeNode } from "../src/native/node";
import { HookSelectorComponent } from "../src/overlays/hook-selector";
import { OAuthSelectorComponent, type OAuthSelectorAuthSource } from "../src/overlays/oauth-selector";
import { ThemeSelectorComponent } from "../src/overlays/theme-selector";
import { ThinkingSelectorComponent } from "../src/overlays/thinking-selector";
import { SessionAccountSelectorComponent } from "../src/overlays/session-account-selector";
import { type ResetUsageAccount, ResetUsageSelectorComponent } from "../src/overlays/reset-usage-selector";
import { initTheme } from "../src/theme/theme";

beforeAll(async () => {
	await initTheme();
});

const pickerCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};
const genericCx: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: (kind: TspKind) => kind !== "picker",
	feature: () => true,
};

/** The hoisted picker child of a docked selector's root. */
function sheet(root: NativeNode | null): { props: TspPickerProps } {
	const child = root?.c?.[0] as NativeNode | undefined;
	expect(child?.k).toBe("picker");
	return { props: child!.p as TspPickerProps };
}

const at = (type: "select" | "activate", item: string) => ({ type, key: "^picker", item }) as const;
const act = (id: string) => ({ type: "action", key: "^picker", act: id, mods: [] }) as const;

function expectAccountState(
	selector: OAuthSelectorComponent | ResetUsageSelectorComponent,
	message: string,
	picker: Partial<TspPickerProps>,
) {
	expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain(message);
	expect(JSON.stringify(selector.describe(genericCx))).toContain(message);
	const props = sheet(selector.describe(pickerCx)).props;
	expect(props).toMatchObject(picker);
	expect(props.message ?? props.empty ?? props.subtitle).toEqual(expect.stringContaining(message));
	expect(props.actions?.some(action => action.id === "confirm")).toBe(false);
}

describe("theme selector picker", () => {
	function make() {
		const log: string[] = [];
		const selector = new ThemeSelectorComponent(
			"dark",
			["dark", "light", "nord"],
			name => log.push(`select:${name}`),
			() => log.push("cancel"),
			name => log.push(`preview:${name}`),
		);
		return { selector, log };
	}

	it("describes a picker with swatch marks and the current theme, else the card", () => {
		const { selector } = make();
		const p = sheet(selector.describe(pickerCx)).props;
		expect(p.items?.map(item => item.id)).toEqual(["dark", "light", "nord"]);
		expect(p.items?.[2]?.mark?.seed).toBe("nord");
		expect(p.current).toEqual(["dark"]);
		expect(p.selected).toBe("dark");
		expect(p.actions?.map(a => a.label)).toEqual(["Apply", "Close"]);
		expect(selector.describe(genericCx)?.c?.[0]).not.toMatchObject({ k: "picker" });
	});

	it("row click previews, second click applies, close reverts via cancel", () => {
		const { selector, log } = make();
		selector.handleNativeEvent(at("select", "nord"));
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe("nord");
		selector.handleNativeEvent(at("activate", "nord"));
		selector.handleNativeEvent(act("close"));
		expect(log).toEqual(["preview:nord", "select:nord", "cancel"]);
	});
});

describe("short-list native picker search", () => {
	function make() {
		const log: string[] = [];
		const selector = new ThinkingSelectorComponent(
			"low" as never,
			["low", "high"] as never,
			() => log.push("select"),
			() => log.push("cancel"),
		);
		return { selector, log };
	}

	it("updates native picker actions when the language changes", () => {
		const previous = getLocale();
		try {
			setLocale("en");
			const { selector } = make();
			expect(sheet(selector.describe(pickerCx)).props.actions?.map(a => a.label)).toEqual(["Select", "Close"]);
			setLocale("es");
			expect(sheet(selector.describe(pickerCx)).props.actions?.map(a => a.label)).toEqual(["Seleccionar", "Cerrar"]);
			selector.getSelectList().handleInput("/");
			expect(sheet(selector.describe(pickerCx)).props.actions?.at(-1)?.label).toBe("Volver a la lista");
			selector.getSelectList().handleInput("h");
			selector.getSelectList().handleInput("\r");
			expect(sheet(selector.describe(pickerCx)).props.actions?.at(-1)?.label).toBe("Borrar búsqueda");
		} finally {
			setLocale(previous);
		}
	});

	it.each([false, true])("leaves a short-list filter before native Close cancels (Vim %s)", vim => {
		setMenuSearchVimMode(vim);
		const { selector, log } = make();
		const initial = selector.describe(pickerCx);
		expect(sheet(initial).props.query).toBeNull();
		selector.getSelectList().handleInput("/");
		const focused = selector.describe(pickerCx);
		expect(sheet(focused).props.query).toBe("");
		selector.getSelectList().handleInput("h");
		selector.handleNativeEvent(act("close"));
		expect(sheet(selector.describe(pickerCx)).props.query).toBeNull();
		expect(log).not.toContain("cancel");
		selector.handleNativeEvent(act("close"));
		expect(log).toContain("cancel");
	});

	it.each(["close", "cancel"])("clears retained search after Enter before native %s cancels", action => {
		const { selector, log } = make();
		const list = selector.getSelectList();
		selector.describe(pickerCx);
		list.handleInput("/");
		list.handleInput("h");
		list.handleInput("\r");
		expect(list.filterFocused).toBe(false);
		expect(sheet(selector.describe(pickerCx)).props.query).toBe("h");
		expect(log).toEqual([]);

		selector.handleNativeEvent(act(action));
		expect(list.getFilter()).toBe("");
		expect(sheet(selector.describe(pickerCx)).props.query).toBeNull();
		expect(log).toEqual([]);

		selector.handleNativeEvent(act(action));
		expect(log).toEqual(["cancel"]);
	});
});

describe("thinking selector picker", () => {
	it("meters each level's depth, deeper levels fuller", () => {
		const selector = new ThinkingSelectorComponent(
			"high" as never,
			["low", "high"] as never,
			() => {},
			() => {},
		);
		const p = sheet(selector.describe(pickerCx)).props;
		expect(p.columns?.map(c => c.format)).toEqual(["bar"]);
		const depth = (id: string) => p.items?.find(item => item.id === id)?.facts?.depth as number;
		expect(depth("high")).toBeGreaterThan(depth("low"));
		expect(depth("high")).toBeLessThanOrEqual(1);
		expect(p.current).toEqual(["high"]);
	});

	it("marks auto as current without a depth meter; off meters empty", () => {
		const withAuto = new ThinkingSelectorComponent(
			"auto",
			["off", "auto", "high"] as never,
			() => {},
			() => {},
		);
		const p = sheet(withAuto.describe(pickerCx)).props;
		expect(p.current).toEqual(["auto"]);
		expect(p.selected).toBe("auto");
		expect(p.items?.find(item => item.id === "auto")?.facts).toBeUndefined();
		expect(p.items?.find(item => item.id === "off")?.facts?.depth).toBe(0);
	});
});

describe("session account picker", () => {
	const accounts = [
		{ position: 0, credentialId: 11, email: "a@x.so", label: "a@x.so", orgName: "Acme", active: false },
		{ position: 1, credentialId: 12, email: "b@x.so", label: "b@x.so", active: true },
	];

	it("checks the active account, details the org, and pins on confirm", () => {
		const picked: number[] = [];
		const selector = new SessionAccountSelectorComponent(
			"Anthropic",
			accounts,
			account => picked.push(account.credentialId),
			() => picked.push(-1),
		);
		const p = sheet(selector.describe(pickerCx)).props;
		expect(p.current).toEqual(["12"]);
		expect(p.selected).toBe("12");
		expect(p.items?.find(item => item.id === "11")?.detail).toBe("Acme");
		expect(p.actions?.map(a => a.label)).toEqual(["Pin", "Close"]);
		selector.handleNativeEvent(at("select", "11"));
		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(act("close"));
		expect(picked).toEqual([11, -1]);
		expect(selector.describe(genericCx)?.c?.[0]).not.toMatchObject({ k: "picker" });
	});
});

describe("reset usage picker", () => {
	const usable: ResetUsageAccount = {
		label: "a@x.so",
		provider: "anthropic",
		providerLabel: "Claude Max",
		availableCount: 2,
		redeemableCount: 2,
		target: { credentialId: 4, provider: "anthropic", creditId: "c1" },
		active: true,
		credit: { id: "c1", clears: ["anthropic:5h"] } as never,
	};
	const blocked: ResetUsageAccount = {
		label: "b@x.so",
		provider: "openai-codex",
		providerLabel: "ChatGPT Pro",
		availableCount: 1,
		redeemableCount: 0,
		target: { credentialId: 7, provider: "openai-codex" },
		active: false,
		unavailableReason: "limit not reached",
	};

	it("disables unusable accounts with their reason and spends only after the confirm strip", () => {
		const spent: string[] = [];
		const selector = new ResetUsageSelectorComponent(
			[usable, blocked],
			account => spent.push(account.label),
			() => spent.push("cancel"),
		);
		const first = sheet(selector.describe(pickerCx)).props;
		expect(first.current).toEqual(["anthropic:4:c1"]);
		expect(first.items?.find(item => item.id === "openai-codex:7:")?.disabled).toBe("limit not reached");
		expect(first.confirm).toBeNull();

		selector.handleNativeEvent(act("confirm"));
		const pending = sheet(selector.describe(pickerCx)).props;
		expect(pending.confirm?.label).toBe("Spend");
		expect(pending.subtitle).toBe("Covers Claude 5h.");
		expect(spent).toEqual([]);

		selector.handleNativeEvent(act("cancel"));
		expect(sheet(selector.describe(pickerCx)).props.confirm).toBeNull();
		expect(spent).toEqual([]);

		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(act("confirm"));
		expect(spent).toEqual(["a@x.so"]);
		selector.handleNativeEvent(act("close"));
		expect(spent).toEqual(["a@x.so", "cancel"]);
	});

	it("opens while loading and distinguishes a failed fetch from a genuinely empty source", () => {
		const spent: ResetUsageAccount[] = [];
		const selector = new ResetUsageSelectorComponent(
			[],
			account => spent.push(account),
			() => {},
			{
				kind: "loading",
				message: "Checking saved resets",
			},
		);
		expectAccountState(selector, "Checking saved resets", { state: "loading", items: [], selected: null });
		selector.handleNativeEvent(act("confirm"));
		selector.setAccounts([], { kind: "error", reason: "Account service timed out" });
		expectAccountState(selector, "Account service timed out", { state: "error", items: [], selected: null });
		selector.handleNativeEvent(act("confirm"));
		selector.setAccounts([]);
		expectAccountState(selector, "Use /login to connect Claude or ChatGPT", { items: [], selected: null });
		expect(sheet(selector.describe(pickerCx)).props.state).toBeUndefined();
		expect(spent).toEqual([]);
	});

	it("restores the keyed account and filter when accounts arrive after the picker mounts", () => {
		const ready = new ResetUsageSelectorComponent(
			[usable, blocked],
			() => {},
			() => {},
		);
		ready.handleInput("/");
		ready.handleInput("re:^");
		ready.handleInput("\r");
		ready.handleNativeEvent(at("select", "openai-codex:7:"));
		const restored = new ResetUsageSelectorComponent(
			[],
			() => {},
			() => {},
			{ kind: "loading" },
		);
		restored.restoreNavigation(ready.navigationSnapshot());
		restored.setAccounts([usable, blocked]);
		const props = sheet(restored.describe(pickerCx)).props;
		expect(props.query).toBe("re:^");
		expect(props.selected).toBe("openai-codex:7:");
		expect(props.items?.map(item => item.id)).toEqual(["anthropic:4:c1", "openai-codex:7:"]);
	});

	it("offers no reset control for the selected unusable row, but retains that row and its reason", () => {
		const spent: ResetUsageAccount[] = [];
		const selector = new ResetUsageSelectorComponent(
			[usable, blocked],
			account => spent.push(account),
			() => {},
		);
		selector.handleNativeEvent(at("select", "openai-codex:7:"));
		expectAccountState(selector, "limit not reached", { selected: "openai-codex:7:", confirm: null });
		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(at("activate", "openai-codex:7:"));
		selector.handleInput("\r");
		expect(spent).toEqual([]);
	});

	it("distinguishes a cleared filter from no matches and prevents invalid drafts from spending a stale row", () => {
		const spent: ResetUsageAccount[] = [];
		const selector = new ResetUsageSelectorComponent(
			[usable],
			account => spent.push(account),
			() => {},
		);
		selector.handleInput("/");
		selector.handleInput("re:^doesnotexist$");
		selector.handleInput("\r");
		const noMatches = t("tui.components.list.no_matches");
		expectAccountState(selector, noMatches, { empty: noMatches, selected: null, items: [] });
		selector.handleInput("\x1b");
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe("anthropic:4:c1");
		selector.handleInput("/");
		selector.handleInput("re:[");
		expectAccountState(selector, "Invalid regex", { state: "error", selected: null, items: [], confirm: null });
		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(at("activate", "anthropic:4:c1"));
		selector.handleNativeEvent({ type: "activate", key: "list", item: "anthropic:4:c1" });
		selector.handleInput("\r");
		expect(spent).toEqual([]);
		selector.handleNativeEvent(act("clear"));
		expect(sheet(selector.describe(pickerCx)).props.state).toBeUndefined();
	});
});

describe("hook selector picker", () => {
	it("pointer select moves the selection without confirming; confirm picks it", () => {
		const picked: string[] = [];
		const selector = new HookSelectorComponent(
			"Pick",
			["one", "two"],
			o => picked.push(o),
			() => {},
		);
		selector.handleNativeEvent(at("select", "1"));
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe("1");
		expect(picked).toEqual([]);
		selector.handleNativeEvent(act("confirm"));
		expect(picked).toEqual(["two"]);
	});

	it("inline stays in the dock as a card instead of a hoisted picker sheet", () => {
		const picked: string[] = [];
		const selector = new HookSelectorComponent(
			"Save where?",
			["project", "global"],
			o => picked.push(o),
			() => {},
			{ inline: true },
		);
		const root = selector.describe(pickerCx);
		expect(JSON.stringify(root)).not.toContain('"k":"picker"');
		selector.handleNativeEvent({ type: "activate", key: "list", item: "1" });
		expect(picked).toEqual(["global"]);
	});
});

describe("oauth selector picker", () => {
	const providers = getOAuthProviders();
	const signedIn = providers[0]!.id;
	const auth: OAuthSelectorAuthSource = {
		credentials: { has: (id: string) => id === signedIn },
		keys: { source: (id: string) => (id === signedIn ? { kind: "oauth" } : undefined) } as never,
	};

	it("keeps credential state visible while search previews the matching providers", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			auth,
			() => {},
			() => {},
		);
		const first = sheet(selector.describe(pickerCx)).props;
		expect(first.layout).toBe("cards");
		const row = first.items?.find(item => item.id === signedIn);
		expect(row?.dot).toBe("success");
		expect(first.items?.find(item => item.id !== signedIn)?.dot).toBe("muted");
		expect(first.query).toBe("");
		selector.handleInput("/");
		selector.handleInput(providers[1]!.name.slice(0, 3));
		const live = sheet(selector.describe(pickerCx)).props;
		expect(live.order).toContain(providers[1]!.id);
		expect(live.order?.length).toBeLessThan(providers.length);
		selector.handleInput("\r");
		expect(sheet(selector.describe(pickerCx)).props.order).toEqual(live.order);
		selector.handleInput("\x1b");
		selector.handleInput("/");
		selector.handleInput(providers[1]!.name);
		const preview = sheet(selector.describe(pickerCx)).props;
		expect(preview.order).toContain(providers[1]!.id);
		expect(preview.order?.length).toBeLessThan(providers.length);
		selector.handleInput("\r");
		const typed = sheet(selector.describe(pickerCx)).props;
		expect(typed.order?.length).toBeLessThan(providers.length);
	});

	it("activate signs in with the clicked provider; close cancels", () => {
		const log: string[] = [];
		const selector = new OAuthSelectorComponent(
			"login",
			auth,
			id => log.push(id),
			() => log.push("cancel"),
		);
		const target = providers.find(p => p.available)!.id;
		selector.handleNativeEvent(at("activate", target));
		selector.handleNativeEvent(act("close"));
		expect(log).toEqual([target, "cancel"]);
	});

	it("moves and scrolls independently, restores search, and never activates with Space", () => {
		const picked: string[] = [];
		let closed = false;
		const selector = new OAuthSelectorComponent(
			"login",
			auth,
			id => picked.push(id),
			() => {
				closed = true;
			},
		);
		selector.handleInput("G");
		const last = sheet(selector.describe(pickerCx)).props.selected;
		selector.handleInput("g");
		selector.handleInput("g");
		const first = sheet(selector.describe(pickerCx)).props.selected;
		expect(first).not.toBe(last);
		selector.handleInput("\x05");
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe(first);
		selector.handleInput(" ");
		expect(picked).toEqual([]);
		selector.handleInput("/");
		selector.handleInput("hjkl /");
		selector.handleInput("\x1b");
		selector.handleInput("\x1b");
		expect(closed).toBe(false);
		const snapshot = selector.navigationSnapshot();
		const restored = new OAuthSelectorComponent(
			"login",
			auth,
			() => {},
			() => {},
		);
		restored.restoreNavigation(snapshot);
		expect(restored.navigationSnapshot()).toEqual(snapshot);
		selector.handleInput("\x1b");
		expect(closed).toBe(true);
	});

	it("drops the logout action when an already-selected credential disappears", () => {
		let stored = true;
		const picked: string[] = [];
		const selector = new OAuthSelectorComponent(
			"logout",
			{ ...auth, credentials: { has: id => stored && id === signedIn } },
			id => picked.push(id),
			() => {},
		);
		expect(sheet(selector.describe(pickerCx)).props.actions?.some(action => action.danger)).toBe(true);
		stored = false;
		selector.handleNativeEvent(act("confirm"));
		expectAccountState(selector, "The stored credential is no longer available", { selected: signedIn });
		expect(picked).toEqual([]);
	});

	it("opens on a genuine credential refresh and distinguishes an empty store from a load failure", () => {
		const picked: string[] = [];
		const selector = new OAuthSelectorComponent(
			"logout",
			{ credentials: { has: () => false }, keys: { source: () => undefined } },
			id => picked.push(id),
			() => {},
			{ source: { kind: "loading" } },
		);
		expectAccountState(selector, t("tui.components.list.loading"), { state: "loading", selected: null, items: [] });
		selector.handleNativeEvent(act("confirm"));
		selector.setSourceError("Credential store unavailable");
		expectAccountState(selector, "Credential store unavailable", { state: "error", selected: null, items: [] });
		selector.handleNativeEvent(act("confirm"));
		selector.refreshAuth();
		expectAccountState(selector, "Remove external auth at its source", { selected: null, items: [] });
		expect(sheet(selector.describe(pickerCx)).props.state).toBeUndefined();
		expect(picked).toEqual([]);
	});

	it("explains a disabled login catalogue rather than claiming no providers are registered", () => {
		const selector = new OAuthSelectorComponent(
			"login",
			auth,
			() => {},
			() => {},
			{
				disabledProviders: providers.map(provider => provider.id),
			},
		);
		expectAccountState(selector, "Remove one from disabledProviders", { items: [], selected: null });
	});

	it("suppresses all logout activations when search has no matches or a draft pattern is invalid", () => {
		const picked: string[] = [];
		const selector = new OAuthSelectorComponent(
			"logout",
			auth,
			id => picked.push(id),
			() => {},
		);
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe(signedIn);
		selector.handleInput("/");
		selector.handleInput("re:^doesnotexist$");
		selector.handleInput("\r");
		const noMatches = t("tui.components.list.no_matches");
		expectAccountState(selector, noMatches, { empty: noMatches, selected: null, order: [] });
		selector.handleNativeEvent(act("confirm"));
		selector.handleInput("\x1b");
		expect(sheet(selector.describe(pickerCx)).props.selected).toBe(signedIn);
		selector.handleInput("/");
		selector.handleInput("re:[");
		expectAccountState(selector, "Invalid regex", { state: "error", selected: null, order: [] });
		selector.handleNativeEvent(act("confirm"));
		selector.handleNativeEvent(at("activate", signedIn));
		selector.handleNativeEvent({ type: "activate", key: "list", item: signedIn });
		selector.handleInput("\r");
		expect(picked).toEqual([]);
		selector.handleNativeEvent(act("clear"));
		const ready = sheet(selector.describe(pickerCx)).props;
		expect(ready.state).toBeUndefined();
		expect(ready.actions?.some(action => action.id === "confirm" && action.danger)).toBe(true);
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
