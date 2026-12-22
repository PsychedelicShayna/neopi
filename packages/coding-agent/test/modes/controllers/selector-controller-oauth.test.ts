import { beforeAll, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { isSettingsInitialized, resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

beforeAll(async () => {
	await initTheme();
});

it("shows a credential-store read failure in the logout provider chooser instead of an empty list", async () => {
	const initializeSettings = !isSettingsInitialized();
	if (initializeSettings) await Settings.init({ inMemory: true });
	try {
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const authStorage = new AuthStorage(store);
		const error = new Error("credential store is unreadable");
		const listCredentials = vi.spyOn(store, "listAuthCredentials").mockImplementation(() => {
			throw error;
		});
		try {
			const settled = Promise.withResolvers<string>();
			const loading = t("tui.components.list.loading");
			const ctx = createInteractiveModeContext({
				session: {
					modelRegistry: {
						authStorage,
						getApiKeyForProvider: (providerId, sessionId) => authStorage.keys.get(providerId, sessionId),
					},
				},
				ui: {
					getFocused: () => null,
					requestRender: () => {
						const rendered = Bun.stripANSI(ctx.editorContainer.render(120).join("\n"));
						if (!rendered.includes(loading)) settled.resolve(rendered);
					},
				},
			});
			await new SelectorController(ctx).showOAuthSelector("logout");
			const rendered = await settled.promise;
			expect(rendered).toContain(
				t("overlaysModel.controller.account.credentials_load_failed", { error: error.message }),
			);
			expect(rendered).not.toContain(t("overlaysModel.oauthSelector.empty.logout"));
		} finally {
			listCredentials.mockRestore();
			authStorage.close();
		}
	} finally {
		if (initializeSettings) resetSettingsForTest();
	}
});
