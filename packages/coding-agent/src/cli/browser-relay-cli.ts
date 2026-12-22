/**
 * `omp browser-relay` implementation: install and sync the omp Chrome extension, restart Chrome without the debugging
 * infobar, and run its native host (which serves the browser relay while Chrome runs). Standalone CLI command —
 * console output here is intentional user-facing output.
 */

import { Settings } from "../config/settings";
import {
	browserRunsWith,
	relayBrowserName,
	relayChromiumBrowser,
	startBrowser,
	stopBrowser,
} from "../tools/browser/relay/chromium-profiles";
import { defaultRelayExtensionDir } from "../tools/browser/relay/extension-files";
import { installRelayExtension, registeredRelayExtensionIds, syncRelayInstalls } from "../tools/browser/relay/installs";
import { runNativeHost } from "../tools/browser/relay/native-host";
import { registerRelayNativeHost } from "../tools/browser/relay/native-host-manifest";
import { cfgBrowserRelayBrowser, type RelayBrowserPreference } from "../tools/browser/settings";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { APP_NAME, PRODUCT_NAME } from "@oh-my-pi/pi-utils";

/** Subcommands supported by `omp browser-relay`. */
export const BROWSER_RELAY_ACTIONS = ["install", "sync", "chill", "native-host"] as const;

/** Chrome switch that hides the "started debugging this browser" infobar from `chrome.debugger` extensions. */
const SILENT_DEBUGGER_SWITCH = "--silent-debugger-extension-api";

/** Selected browser-relay subcommand. */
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
		case "chill":
			return runChill();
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

/** Why no browser was selected: none is installed, or not the one `browser.relayBrowser` names. */
function missingBrowserMessage(preference: RelayBrowserPreference): string {
	if (preference === "auto") return "No supported Chromium browser was found.";
	return `${relayBrowserName(preference)} is not installed (browser.relayBrowser is "${preference}").`;
}

/**
 * Restarts the relay browser with {@link SILENT_DEBUGGER_SWITCH}, restoring its tabs. A browser that does not quit
 * gracefully is killed; its tabs are restored all the same.
 */
async function runChill(): Promise<void> {
	const preference = cfgBrowserRelayBrowser.get(await Settings.init());
	const browser = await relayChromiumBrowser(preference);
	if (!browser) {
		console.error(missingBrowserMessage(preference));
		process.exitCode = 1;
		return;
	}
	const restarted = await stopBrowser(browser);
	await startBrowser(browser, [SILENT_DEBUGGER_SWITCH, "--restore-last-session"]);
	const deadline = Date.now() + 10_000;
	while (!browserRunsWith(browser, SILENT_DEBUGGER_SWITCH)) {
		if (Date.now() >= deadline) {
			console.error(
				`${browser.name} launched, but ${SILENT_DEBUGGER_SWITCH} was not detected; check chrome://version.`,
			);
			process.exitCode = 1;
			return;
		}
		await Bun.sleep(250);
	}
	console.log(`${restarted ? "Restarted" : "Started"} ${browser.name} with ${SILENT_DEBUGGER_SWITCH}.`);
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
