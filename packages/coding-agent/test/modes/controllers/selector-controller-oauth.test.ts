import { beforeAll, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { isSettingsInitialized, resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { initTheme } from "../../../src/ui/theme/service";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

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
			const ctx = createInteractiveModeContext({
				session: {
					modelRegistry: {
						authStorage,
						getApiKeyForProvider: (providerId, sessionId) => authStorage.keys.get(providerId, sessionId),
					},
				},
			});
			const term = attachTerminal(ctx, { columns: 120, rows: 30 });
			try {
				await new SelectorController(ctx).showOAuthSelector("logout");
				term.render();
				const rendered = term.screen().join("\n");
				expect(rendered).toContain(
					t("overlaysModel.controller.account.credentials_load_failed", { error: error.message }),
				);
				expect(rendered).not.toContain(t("overlaysModel.oauthSelector.empty.logout"));
			} finally {
				term.dispose();
			}
		} finally {
			listCredentials.mockRestore();
			authStorage.close();
		}
	} finally {
		if (initializeSettings) resetSettingsForTest();
	}
});
