/** Native messaging host and explicit unpacked extension setup for NeoPi. */
import { APP_NAME, PRODUCT_NAME } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { defaultRelayExtensionDir } from "../tools/browser/relay/extension-files";
import { installRelayExtension, registeredRelayExtensionIds, syncRelayInstalls } from "../tools/browser/relay/installs";
import { runNativeHost } from "../tools/browser/relay/native-host";
import { registerRelayNativeHost } from "../tools/browser/relay/native-host-manifest";

export const BROWSER_RELAY_ACTIONS = ["install", "sync", "native-host"] as const;
export type BrowserRelayAction = (typeof BROWSER_RELAY_ACTIONS)[number];

export interface BrowserRelayCommandArgs {
	action: BrowserRelayAction;
	dir?: string;
}

export async function runBrowserRelayCommand(args: BrowserRelayCommandArgs): Promise<void> {
	switch (args.action) {
		case "install":
			return runInstall(args.dir);
		case "sync":
			return runSync();
		case "native-host":
			return runNativeHost();
	}
}

async function runSync(): Promise<void> {
	const results = await syncRelayInstalls();
	if (results.length === 0) {
		console.log(t("cli.commands.browser-relay.noInstalls", { app: APP_NAME }));
		return;
	}
	let failed = false;
	for (const result of results) {
		if (result.status === "failed") {
			failed = true;
			console.error(`${result.dir}: failed (${result.error})`);
		} else {
			console.log(`${result.dir}: ${result.status}`);
		}
	}
	if (failed) process.exitCode = 1;
}

async function runInstall(dirOverride?: string): Promise<void> {
	console.log(t("cli.commands.browser-relay.permissions"));
	const dir = await installRelayExtension(dirOverride ?? defaultRelayExtensionDir());
	await registerRelayNativeHost(await registeredRelayExtensionIds());
	console.log(t("cli.commands.browser-relay.installed", { product: PRODUCT_NAME, path: dir }));
	console.log(t("cli.commands.browser-relay.chromeSetup"));
	console.log(t("cli.commands.browser-relay.developerMode"));
	console.log(t("cli.commands.browser-relay.loadUnpacked", { path: dir }));
	console.log(t("cli.commands.browser-relay.enableMode", { app: APP_NAME }));
	console.log(t("cli.commands.browser-relay.connectionBadge"));
}
