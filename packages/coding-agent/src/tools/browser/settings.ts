/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { APP_NAME, PRODUCT_NAME } from "@oh-my-pi/pi-utils";
import { register } from "../../config/registry";

/** Unset or 0 leaves screenshots at upstream's model-aware size; a positive integer caps them. */
function validateScreenshotDimension(value: unknown, setting: string): void {
	if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)) {
		throw new Error(`${setting} must be a non-negative integer (0 or unset = no cap)`);
	}
}

export const cfgBrowserEnabled = register({
	id: "browser.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Browser",
		description: "Enable the browser eval prelude for scripted browser automation",
	},
});

export const cfgBrowserCdpUrl = register({
	id: "browser.cdpUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser CDP URL",
		description:
			'Default HTTP CDP endpoint, including for subagents. An explicit browser wins. The relay can override this on the main session’s default open; app: "auto" skips the relay.',
	},
});

export const cfgBrowserRelay = register({
	id: "browser.relay",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay",
		description: `Drive Chrome tabs, including signed-in ones. Run ${APP_NAME} browser-relay install, then load the extension in Chrome. PI_BROWSER_RELAY=0 or 1 overrides this setting. Subagents need app: "relay" unless PI_BROWSER_RELAY=only.`,
	},
});

export const cfgBrowserRelayUrl = register({
	id: "browser.relayUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay URL",
		description: "Override local relay discovery, for example to reach a relay forwarded from another machine.",
	},
});

export const cfgBrowserHeadless = register({
	id: "browser.headless",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Headless Browser",
		description:
			"Open managed tabs without a window by default. Reused Chromium tabs keep their mode unless the call sets headed. Relay and attached tabs are unaffected.",
	},
});

export const cfgBrowserCmux = register({
	id: "browser.cmux",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "cmux Browser",
		description:
			"Use cmux WKWebView surfaces for browser automation when a cmux socket is available (not for subagents). Set PI_BROWSER_CMUX=0 or PI_BROWSER_CMUX=1 to override.",
	},
});

export const cfgBrowserTern = register({
	id: "browser.tern",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Tern Browser",
		description: `Open tabs beside your ${PRODUCT_NAME} pane in Tern. Only automatic selection has a fallback, not an explicit Tern choice or block. Subagents must opt in.`,
	},
});

export const cfgBrowserWebKit = register({
	id: "browser.webkit",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "WebKit Browser",
		description:
			"Prefer WebKit for managed opens. NeoPi can install or update its managed engine. Automatic opens can fall back to Chromium if WebKit cannot host the tab.",
	},
});

export const cfgBrowserWebKitPath = register({
	id: "browser.webkitPath",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser WebKit Path",
		description: `Choose an installed WebKit executable or ABKit folder for ${PRODUCT_NAME}. Blank uses the managed path; PI_BROWSER_WEBKIT_PATH takes precedence.`,
	},
});

export const cfgBrowserFreezeOnTurnEnd = register({
	id: "browser.freezeOnTurnEnd",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Freeze Browser Tabs On Turn End",
		description: `After a turn, pause idle Chromium tabs managed by ${PRODUCT_NAME}, including visible ones. They resume on use. Relay and persist:true tabs are excluded.`,
	},
});

export const cfgBrowserIdleCloseSec = register({
	id: "browser.idleCloseSec",
	type: "number",
	default: 1800,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Idle Close Timeout",
		description: `After these seconds, close idle ${PRODUCT_NAME} tabs in Chromium, WebKit and Tern. Skip persist:true and leave adopted blocks open. Never only disables idle cleanup.`,
		options: [
			{ value: "0", label: "Never" },
			{ value: "900", label: "15 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
		],
	},
});

export const cfgBrowserScreenshotMaxWidth = register({
	id: "browser.screenshotMaxWidth",
	type: "number",
	default: undefined,
	validate: value => validateScreenshotDimension(value, "browser.screenshotMaxWidth"),
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Screenshot Width",
		description:
			"Cap screenshot width in pixels for the model. 0 uses default sizing. Full-size saves stay intact. Diffs use this in Chromium and cmux, not Tern or WebKit.",
	},
});

export const cfgBrowserScreenshotMaxHeight = register({
	id: "browser.screenshotMaxHeight",
	type: "number",
	default: undefined,
	validate: value => validateScreenshotDimension(value, "browser.screenshotMaxHeight"),
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Screenshot Height",
		description:
			"Cap screenshot height in pixels for the model. 0 uses default sizing. Full-size saves stay intact. Diffs use this in Chromium and cmux, not Tern or WebKit.",
	},
});

export const cfgBrowserScreenshotDir = register({
	id: "browser.screenshotDir",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Screenshot Directory",
		description:
			"Directory to save screenshots. If unset, screenshots go to a temp file. Supports ~. Examples: ~/Downloads, ~/Desktop, /sdcard/Download (Android)",
	},
});
