import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthProviderInfo } from "@oh-my-pi/pi-ai/oauth/types";
import * as authRules from "@oh-my-pi/pi-catalog/compat/auth";
import { OAuthSelector, type OAuthSelectorAuthSource } from "../../../src/ui/overlays/pickers/oauth-selector";
import { findKind, mountOverlay } from "../../helpers/overlay-terminal";

import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { afterEach, beforeEach } from "bun:test";
import { NATIVE_PROXY_PROVIDER_ID } from "@oh-my-pi/pi-ai/auth-gateway/catalog";
import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { provenanceGlyph } from "@oh-my-pi/pi-tui/theme/provenance";
import { registerNativeProxyLogin } from "@oh-my-pi/pi-coding-agent/neopi/neoproxy-connect";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { registerOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const authStorage = {
	credentials: { has: (_providerId: string) => false },
	keys: { source: (_providerId: string) => undefined },
} as unknown as OAuthSelectorAuthSource;

/**
 * Type `query` into the selector, then press Enter when `confirm`; answers the screen before the
 * Enter and the providers picked.
 */
function search(
	mode: "login" | "logout",
	auth: OAuthSelectorAuthSource,
	query: string,
	options: { confirm?: boolean; disabledProviders?: readonly string[] } = {},
): { rendered: string; selected: string[] } {
	const selected: string[] = [];
	const term = mountOverlay(
		() =>
			OAuthSelector({
				mode,
				auth,
				...(options.disabledProviders ? { disabledProviders: options.disabledProviders } : {}),
				onSelect: providerId => selected.push(providerId),
				onCancel: () => {},
			}),
		{ columns: 80 },
	);
	try {
		term.type("jk/" + query);
		term.press("enter");
		expect(selected).toEqual([]);
		term.render();
		const rendered = term.screen().join("\n");
		if (options.confirm) term.press("enter");
		return { rendered, selected };
	} finally {
		term.dispose();
	}
}

/** Auth with a stored OpenCode Go key. */
const storedOpencodeGo = {
	credentials: { has: (providerId: string) => providerId === "opencode-go" },
	keys: {
		source: (providerId: string) => (providerId === "opencode-go" ? { kind: "api_key", concrete: true } : undefined),
	},
} as unknown as OAuthSelectorAuthSource;

describe("OAuth selector", () => {
	let previousVim: boolean;
	beforeEach(() => {
		previousVim = getMenuSearchVimMode();
		setMenuSearchVimMode(true);
	});
	afterEach(() => setMenuSearchVimMode(previousVim));
	it("marks the built-in Proxy login without replacing its picker avatar or provider ID", () => {
		const id = NATIVE_PROXY_PROVIDER_ID;
		const original = getOAuthProvider(id);
		const picked: string[] = [];
		const makeSelector = () =>
			mountOverlay(
				() =>
					OAuthSelector({
						mode: "login",
						auth: authStorage,
						onSelect: value => picked.push(value),
						onCancel: () => {},
					}),
				{ columns: 80 },
			);
		const moon = provenanceGlyph("nightly");
		const label = [{ t: "NeoPi Proxy" }, { t: " " + moon, s: "provenancePurple" }];
		const mark = { text: "NP", seed: id };
		try {
			registerNativeProxyLogin({} as ModelRegistry);
			const term = makeSelector();
			try {
				term.type("/NeoPi Proxy");
				term.press("enter");
				term.render();
				expect(picked).toEqual([]);
				expect(term.screen().join("\n")).toContain("NeoPi Proxy " + moon);
				expect(term.rows().join("\n")).toContain(currentTheme().style("provenancePurple", " " + moon));
				const node = findKind(term.surface.layer()[0]!, "picker")!;
				expect((node.props() as TspPickerProps).items?.find(item => item.id === id)).toMatchObject({
					id,
					label,
					mark,
				});
				node.handlers.onActivate!(id, { type: "activate", key: "picker", item: id });
				expect(picked).toEqual([id]);
			} finally {
				term.dispose();
			}
			registerOAuthProvider({ id, name: "NeoPi Proxy", login: async () => "" });
			const replacement = makeSelector();
			try {
				replacement.type("/NeoPi Proxy");
				replacement.press("enter");
				replacement.render();
				expect(replacement.screen().join("\n")).not.toContain("NeoPi Proxy " + moon);
				const node = findKind(replacement.surface.layer()[0]!, "picker")!;
				expect((node.props() as TspPickerProps).items?.find(item => item.id === id)).toMatchObject({
					id,
					label: "NeoPi Proxy",
					mark,
				});
			} finally {
				replacement.dispose();
			}
		} finally {
			if (original) registerOAuthProvider(original);
			else unregisterOAuthProvider(id);
		}
	});

	it("leaves Vim Insert before discarding the filter, then closes from the list", () => {
		let cancelled = 0;
		const term = mountOverlay(() =>
			OAuthSelector({
				mode: "login",
				auth: authStorage,
				onSelect: () => {
					throw new Error("unexpected sign-in");
				},
				onCancel: () => cancelled++,
			}),
		);
		try {
			const node = findKind(term.surface.layer()[0]!, "picker")!;
			term.type("/hj");
			term.press("escape");
			expect(cancelled).toBe(0);
			expect(node.props()).toMatchObject({ query: "hj", term: { editing: true } });
			term.press("escape");
			expect(cancelled).toBe(0);
			expect(node.props()).toMatchObject({ query: "", term: { editing: false } });
			term.press("escape");
			expect(cancelled).toBe(1);
		} finally {
			term.dispose();
		}
	});

	it("navigates and filters overflowing provider lists with modal keys", () => {
		const providers = getOAuthProviders();
		expect(providers.length).toBeGreaterThan(10);
		const target = providers.find(provider => provider.available && provider.id === "vllm")!;

		const { rendered, selected } = search("login", authStorage, target.id, { confirm: true });
		expect(rendered).toContain(target.name);
		expect(rendered).toContain(`Search: ${target.id}`);
		expect(selected).toEqual([target.id]);
	});

	it.each([false, true])("groups sign-in methods and labels the linked account (linked=%s)", linked => {
		const subscription = "example-subscription";
		const connectedName = "Example subscription";
		const signInName = "Sign in to Example";
		const keyId = "example-key";
		const keyName = "Example API key";
		const group = { title: "Example", label: "Example (subscription or API key)" };
		const providers: OAuthProviderInfo[] = [
			{ id: keyId, name: keyName, available: true, loginGroup: { ...group, order: 2 } },
			{ id: subscription, name: signInName, available: true, loginGroup: { ...group, order: 1 } },
			...Array.from({ length: 10 }, (_, i) => ({ id: `vendor-${i}`, name: `Vendor ${i}`, available: true })),
		];
		const auth: OAuthSelectorAuthSource = {
			credentials: { has: id => linked && id === subscription },
			keys: {
				source: id => (linked && id === subscription ? { kind: "oauth", concrete: true } : undefined),
			},
		};
		const connected = spyOn(authRules, "providerDisplayName").mockImplementation(id =>
			id === subscription ? connectedName : id,
		);
		const selected: string[] = [];
		let cancelled = false;
		const term = mountOverlay(
			() =>
				OAuthSelector({
					mode: "login",
					auth,
					providers,
					onSelect: id => selected.push(id),
					onCancel: () => {
						cancelled = true;
					},
				}),
			{ columns: 80 },
		);
		try {
			term.type(subscription);
			const root = term.screen().join("\n");
			expect(root).toContain(group.label);
			// The group row reports its linked member.
			expect(root.includes("logged in")).toBe(linked);
			term.press("enter");
			const menu = term.screen().join("\n");
			const label = linked ? connectedName : signInName;
			expect(menu.indexOf(label)).toBeGreaterThanOrEqual(0);
			expect(menu.indexOf(keyName)).toBeGreaterThan(menu.indexOf(label));
			expect(menu.includes("logged in")).toBe(linked);
			expect(selected).toEqual([]);
			term.press("escape");
			expect(cancelled).toBe(false);
			expect(term.screen().join("\n")).toContain(`Search: ${subscription}`);
			term.press("enter");
			term.press("enter");
			term.press("down");
			term.press("enter");
			expect(selected).toEqual([subscription, keyId]);
		} finally {
			term.dispose();
			connected.mockRestore();
		}
	});

	it("does not offer env-only providers as logout targets", () => {
		const auth = {
			credentials: { has: (_providerId: string) => false },
			keys: {
				source: (providerId: string) =>
					providerId === "opencode-go" || providerId === "opencode-zen"
						? { kind: "api_key", concrete: true }
						: undefined,
			},
		} as unknown as OAuthSelectorAuthSource;
		const { rendered, selected } = search("logout", auth, "opencode-go", { confirm: true });
		expect(rendered).toContain("No stored provider credentials to log out");
		expect(selected).toEqual([]);
	});

	it("offers stored providers as logout targets", () => {
		const { rendered, selected } = search("logout", storedOpencodeGo, "opencode-go", { confirm: true });
		expect(rendered).toContain("OpenCode Go");
		expect(rendered).toContain("logged in");
		expect(selected).toEqual(["opencode-go"]);
	});

	it.each([
		// A disabled provider stays hidden from login even when searched.
		["login", "vllm", "vllm", false],
		// So does an alias login whose storeCredentialsAs target is disabled.
		[
			"login",
			"openai-codex",
			getOAuthProviders().find(p => p.storeCredentialsAs === "openai-codex" && p.id !== "openai-codex")!.id,
			false,
		],
		// A disabled provider with stored credentials can still be logged out of.
		["logout", "opencode-go", "opencode-go", true],
	] as const)("with %s disabled, %s lists %s: %p", (mode, disabled, query, listed) => {
		const name = getOAuthProviders().find(provider => provider.id === query)!.name;
		const auth = mode === "logout" ? storedOpencodeGo : authStorage;
		expect(search(mode, auth, query, { disabledProviders: [disabled] }).rendered.includes(name)).toBe(listed);
	});
});
