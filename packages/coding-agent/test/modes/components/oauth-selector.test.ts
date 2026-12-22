import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { afterEach, beforeAll, describe, expect, it, beforeEach } from "bun:test";
import { NATIVE_PROXY_PROVIDER_ID } from "@oh-my-pi/pi-ai/auth-gateway/catalog";
import {
	getOAuthProvider,
	getOAuthProviders,
	registerOAuthProvider,
	unregisterOAuthProvider,
} from "@oh-my-pi/pi-ai/oauth";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { registerNativeProxyLogin } from "@oh-my-pi/pi-coding-agent/neopi/neoproxy-connect";
import { OAuthSelectorComponent } from "@oh-my-pi/pi-tui/overlays/oauth-selector";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { provenanceGlyph } from "@oh-my-pi/pi-tui/theme/provenance";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";

beforeAll(async () => {
	await initTheme();
});

const authStorage = {
	credentials: { has: (_providerId: string) => false },
	keys: { source: (_providerId: string) => undefined },
} as unknown as AuthStorage;

describe("OAuthSelectorComponent", () => {
	it("marks the built-in Proxy login without replacing its picker avatar or provider ID", () => {
		const id = NATIVE_PROXY_PROVIDER_ID;
		const original = getOAuthProvider(id);
		const picked: string[] = [];
		const makeSelector = () => {
			const selector = new OAuthSelectorComponent(
				"login",
				authStorage,
				providerId => picked.push(providerId),
				() => {},
			);
			selector.handleInput("/");
			for (const char of "NeoPi Proxy") selector.handleInput(char);
			selector.handleInput("\r");
			return selector;
		};
		const cx = { cols: 80, reduceMotion: false, dark: true, supports: () => true, feature: () => true };
		const moon = provenanceGlyph("nightly");
		const label = [{ t: "NeoPi Proxy" }, { t: ` ${moon}`, s: "provenancePurple" }];
		const pickerRow = (selector: OAuthSelectorComponent) => {
			const picker = selector.describe(cx).c?.[0];
			if (picker && "k" in picker && picker.k === "picker") return picker.p?.items?.find(item => item.id === id);
		};
		try {
			// Opening the picker doesn't invoke the registered login callback.
			registerNativeProxyLogin({} as ModelRegistry);
			const selector = makeSelector();
			const ansi = selector.render(80).join("\n");
			expect(Bun.stripANSI(ansi)).toContain(`NeoPi Proxy ${moon}`);
			expect(ansi).toContain(theme.fg("provenancePurple", moon));
			expect(pickerRow(selector)).toMatchObject({ id, label, mark: { text: "NP", seed: id } });
			const card = selector.describe({ ...cx, supports: kind => kind !== "picker" });
			const list = card.c?.find(child => "k" in child && child.k === "list");
			const item = list?.c?.find(child => "k" in child && child.key === id);
			expect(item).toMatchObject({ k: "item", key: id, p: { label } });
			selector.handleNativeEvent({ type: "activate", key: "^picker", item: id });
			expect(picked).toEqual([id]);

			// An extension taking over even the same ID and name isn't the built-in login.
			registerOAuthProvider({ id, name: "NeoPi Proxy", login: async () => "" });
			const replacement = makeSelector();
			expect(Bun.stripANSI(replacement.render(80).join("\n"))).not.toContain(`NeoPi Proxy ${moon}`);
			expect(pickerRow(replacement)).toMatchObject({ id, label: "NeoPi Proxy", mark: { text: "NP", seed: id } });
		} finally {
			if (original) registerOAuthProvider(original);
			else unregisterOAuthProvider(id);
		}
	});

	it("navigates and filters overflowing provider lists with modal keys", () => {
		const providers = getOAuthProviders();
		expect(providers.length).toBeGreaterThan(10);
		const target =
			providers.find(provider => provider.available && provider.id === "vllm") ??
			providers.find(provider => provider.available) ??
			providers[0];
		expect(target).toBeDefined();
		if (!target) return;

		const selected: string[] = [];
		const component = new OAuthSelectorComponent(
			"login",
			authStorage,
			providerId => selected.push(providerId),
			() => {},
		);

		component.handleInput("j");
		component.handleInput("k");
		component.handleInput("/");
		for (const char of target.id) {
			component.handleInput(char);
		}

		const rendered = component
			.render(80)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(rendered).toContain(target.name);
		expect(rendered).toContain(`Search: ${target.id}`);
		component.handleInput("\n");
		expect(selected).toEqual([]);
		expect(Bun.stripANSI(component.render(80).join("\n"))).toContain(`Search: ${target.id}`);

		component.handleInput("\n");
		expect(selected).toEqual([target.id]);
	});

	it("leaves Vim Insert before discarding the filter, then closes from the list", () => {
		let cancelled = 0;
		const component = new OAuthSelectorComponent(
			"login",
			authStorage,
			() => {},
			() => cancelled++,
		);
		component.handleInput("/");
		component.handleInput("h");
		component.handleInput("j");
		component.handleInput("\x1b");
		expect(cancelled).toBe(0);
		expect(component.navigationSnapshot()).toMatchObject({ search: { value: "hj", focused: true } });
		component.handleInput("\x1b");
		expect(cancelled).toBe(0);
		expect(component.navigationSnapshot()).toMatchObject({ search: { value: "", focused: false } });
		component.handleInput("\x1b");
		expect(cancelled).toBe(1);
	});

	it("does not offer env-only providers as logout targets", () => {
		const selected: string[] = [];
		const component = new OAuthSelectorComponent(
			"logout",
			{
				credentials: { has: (_providerId: string) => false },
				keys: {
					source: (providerId: string) =>
						providerId === "opencode-go" || providerId === "opencode-zen"
							? { kind: "api_key", concrete: true }
							: undefined,
				},
			} as unknown as AuthStorage,
			providerId => selected.push(providerId),
			() => {},
		);

		component.handleInput("/");
		for (const char of "opencode-go") {
			component.handleInput(char);
		}

		const rendered = component
			.render(80)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(rendered).toContain("No stored provider credentials to log out");

		component.handleInput("\n");
		component.handleInput("\n");
		expect(selected).toEqual([]);
	});

	it("offers stored providers as logout targets", () => {
		const selected: string[] = [];
		const component = new OAuthSelectorComponent(
			"logout",
			{
				credentials: { has: (providerId: string) => providerId === "opencode-go" },
				keys: {
					source: (providerId: string) =>
						providerId === "opencode-go" ? { kind: "api_key", concrete: true } : undefined,
				},
			} as unknown as AuthStorage,
			providerId => selected.push(providerId),
			() => {},
		);

		component.handleInput("/");
		for (const char of "opencode-go") {
			component.handleInput(char);
		}

		const rendered = component
			.render(80)
			.map(line => Bun.stripANSI(line))
			.join("\n");
		expect(rendered).toContain("OpenCode Go");
		expect(rendered).toContain("logged in");

		component.handleInput("\n");
		component.handleInput("\n");
		expect(selected).toEqual(["opencode-go"]);
	});

	describe("disabledProviders", () => {
		afterEach(() => {
			resetSettingsForTest();
		});

		it("hides disabled providers from the login list even when searched", async () => {
			const providers = getOAuthProviders();
			const victim =
				providers.find(provider => provider.available && provider.id === "vllm") ??
				providers.find(provider => provider.available) ??
				providers[0];
			expect(victim).toBeDefined();
			if (!victim) return;

			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { disabledProviders: [victim.id] } });

			const component = new OAuthSelectorComponent(
				"login",
				authStorage,
				() => {},
				() => {},
				{ disabledProviders: cfgDisabledProviders.get(settings) },
			);
			component.handleInput("/");
			for (const char of victim.id) {
				component.handleInput(char);
			}
			const rendered = component
				.render(80)
				.map(line => Bun.stripANSI(line))
				.join("\n");
			expect(rendered).not.toContain(victim.name);
		});

		it("hides alias logins whose storeCredentialsAs target is disabled", async () => {
			const alias = getOAuthProviders().find(provider => provider.storeCredentialsAs === "openai-codex");
			expect(alias).toBeDefined();
			if (!alias) return;
			expect(alias.id).not.toBe("openai-codex");

			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { disabledProviders: ["openai-codex"] } });

			const component = new OAuthSelectorComponent(
				"login",
				authStorage,
				() => {},
				() => {},
				{ disabledProviders: cfgDisabledProviders.get(settings) },
			);
			component.handleInput("/");
			for (const char of alias.id) {
				component.handleInput(char);
			}
			const rendered = component
				.render(80)
				.map(line => Bun.stripANSI(line))
				.join("\n");
			expect(rendered).not.toContain(alias.name);
		});

		it("keeps disabled providers as logout targets", async () => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { disabledProviders: ["opencode-go"] } });

			const selected: string[] = [];
			const component = new OAuthSelectorComponent(
				"logout",
				{
					credentials: { has: (providerId: string) => providerId === "opencode-go" },
					keys: {
						source: (providerId: string) =>
							providerId === "opencode-go" ? { kind: "api_key", concrete: true } : undefined,
					},
				} as unknown as AuthStorage,
				providerId => selected.push(providerId),
				() => {},
				{ disabledProviders: cfgDisabledProviders.get(settings) },
			);
			component.handleInput("/");
			for (const char of "opencode-go") {
				component.handleInput(char);
			}
			const rendered = component
				.render(80)
				.map(line => Bun.stripANSI(line))
				.join("\n");
			expect(rendered).toContain("OpenCode Go");
		});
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
