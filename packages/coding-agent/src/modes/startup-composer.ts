/**
 * The prepaint frame: the interactive UI started before the command modules
 * load, built from the preferences the last launch cached, so the first frame
 * (welcome card, composer) shows at once and typing lands in the composer.
 * Submitting waits for the interactive mode, which adopts the started frame.
 */
import { untrack } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import type { InputEvent, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { getProjectDir } from "@oh-my-pi/pi-utils/dirs";
import { cleanupForExit, drainStdout, exitProcess, Reason } from "@oh-my-pi/pi-utils/postmortem";
import { initTheme } from "../ui/theme/service";
import { composerBorderColor } from "./interactive/border-color";
import { AppFrame } from "./interactive/frame";
import { type StartupCache, type StartupPreferences, sharedStartupCache } from "./interactive/startup-cache";
import { predictedStatusLine, type StatusPrediction } from "./interactive/status-prediction";
import type { ComposerThemePreferences } from "./view-model/prompt/composer-cache";
import type { OverlayHandle } from "../ui/shell/overlays";
import { firstOfKind } from "./controllers/selector-views";
import { agentMenu } from "./view-model/overlays/agent-menu";

/** The preferences a frame starts with when nothing is cached. */
const STARTUP_DEFAULTS: StartupPreferences = {
	quiet: false,
	composerShape: "band",
	resizeScrollback: "rebuild",
	autocompleteMaxVisible: 5,
	vim: false,
};

/** Inputs available at the CLI prepaint boundary before command modules load. */
export interface PrepaintComposerOptions {
	/** Driver options (test streams). */
	readonly driver?: TerminalDriverOptions;
	/** Host-owned emergency exit before the interactive mode's keys take over. */
	readonly exit?: (code: number) => void;
	readonly version?: string;
	readonly cwd?: string;
	readonly preferences?: Partial<StartupPreferences>;
	readonly theme?: ComposerThemePreferences;
	/** The background to paint for until the terminal reports it; the last report by default. */
	readonly appearance?: "dark" | "light";
	/** The status bar to draw; the cached prediction by default. */
	readonly status?: StatusPrediction;
	readonly cache?: boolean;
}

/** Final settings pushed into the live frame after Settings and the theme resolve. */
export interface PrepaintComposerPreferences extends StartupPreferences {
	readonly theme: ComposerThemePreferences;
}

interface PendingFrame {
	readonly frame: AppFrame;
	/** Settles once the frame drew its first frame. */
	readonly started: Promise<void>;
	readonly cwd: string;
	/** Speculation store to refresh; `undefined` when caching is off or unavailable. */
	readonly cache: StartupCache | undefined;
	readonly releaseKeys: (replay: boolean) => void;
}

let pending: PendingFrame | undefined;

/** Ownership token that transfers one started frame to InteractiveMode. */
export class ComposerLease {
	readonly frame: AppFrame;
	/** Settles once the frame drew its first frame (the interactive mode adopts a started frame). */
	readonly ready: Promise<void>;
	readonly #releaseKeys: (replay: boolean) => void;
	#settled = false;

	constructor(frame: AppFrame, ready: Promise<void>, releaseKeys: (replay: boolean) => void) {
		this.frame = frame;
		this.ready = ready;
		this.#releaseKeys = releaseKeys;
	}

	/**
	 * The interactive mode owns the frame from now on. The emergency keys stay live until its own key
	 * handlers are installed ({@link AppFrame.releaseStartupKeys}): a stalled startup still exits.
	 */
	adopt(): void {
		if (this.#settled) return;
		this.#settled = true;
		this.frame.holdStartupKeys(this.#releaseKeys);
	}

	/** Stop an unadopted frame when startup exits before InteractiveMode. */
	dispose(): void {
		if (this.#settled) return;
		this.#settled = true;
		this.#releaseKeys(false);
		// A pending probe can still attach a host after dispose.
		void this.ready.then(() => this.frame.shell.stop(), () => {});
	}
}

/** The extension loader can still own process.exit. Normal shutdown must also close the startup cache. */
async function exitStartup(code: number): Promise<never> {
	if (code !== 0) return exitProcess(code);
	try {
		await cleanupForExit(Reason.MANUAL);
		await drainStdout();
	} finally {
		exitProcess(code);
	}
}

/** One driver owns terminal probes and typing. A shortcut needs the mode's handlers;
 * never replay the keys behind it into a dialog it opened. */
function startupKeys(frame: AppFrame, exit: (code: number) => void) {
	const { shell, composer } = frame;
	const held: InputEvent[] = [];
	let menu: OverlayHandle | undefined;
	let exiting = false;
	let requested = false;
	const close = (): boolean => {
		if (!menu || menu.closed) return false;
		menu.close();
		menu = undefined;
		return true;
	};
	const quit = (code: number): void => {
		exiting = true;
		void shell.stop().finally(() => exit(code));
	};
	const openMenu = () => {
		if (menu || composer.text() || shell.focused() !== composer.field) return;
		menu = shell.overlays.show(() => agentMenu({
			shutdown: () => quit(0), forceShutdown: () => quit(130), close,
		}), { focus: root => firstOfKind(root, "picker") });
	};
	const remove = shell.interceptInput(event => {
		if (exiting) return true;
		if (event.type !== "key" && event.type !== "paste") return false;
		if (shell.focused() !== composer.field) return false;
		if (event.type === "key") {
			const key = event.key;
			if (key.kind === "release") return false;
			if (key.id === "ctrl+c") {
				requested = false;
				return true;
			}
			if (key.id === "ctrl+d") {
				if (composer.text() !== "") composer.deleteCharForward();
				else if (key.kind === "press") {
					if (shell.host) openMenu();
					else requested = true;
				}
				return true;
			}
			if (!held.length && (key.id === "enter" || key.id === "delete" || key.id === "backspace" ||
				key.id === "left" || key.id === "right" || key.id === "home" || key.id === "end" ||
				(key.text && !/^(?:alt|ctrl|super)\+/.test(key.id)))) return false;
		} else if (!held.length && event.paste.text) return false;
		held.push(event);
		return true;
	});
	const release = (replay: boolean) => {
		requested = false;
		remove();
		close();
		if (!replay || exiting) return;
		for (const event of held) {
			if (shell.focused() !== composer.field) break;
			shell.input(event);
		}
	};
	return { release, ready: () => { if (requested) openMenu(); } };
}

/** Start the frame with the cached preferences. */
export function beginStartupComposer(options: PrepaintComposerOptions = {}): void {
	if (pending) throw new Error("A prepaint composer is already active");
	// The project dir the session will report (macOS `/private/tmp` → `/tmp`): the cache key the
	// live bar writes under, and the path the predicted bar shows.
	const cwd = options.cwd ?? getProjectDir();
	const cache = options.cache === false ? undefined : sharedStartupCache();
	const cached = cache?.read(cwd) ?? {};
	const theme = { ...cached.theme, ...options.theme };
	initTheme({
		symbolPreset: theme.symbolPreset,
		symbolCyclers: theme.symbolCyclers,
		colorBlindMode: theme.colorBlindMode,
		dark: theme.darkTheme,
		light: theme.lightTheme,
		appearance: options.appearance ?? cached.appearance,
	});
	const preferences = { ...STARTUP_DEFAULTS, ...cached.preferences, ...options.preferences };
	const frame = new AppFrame({
		version: options.version ?? "",
		shape: preferences.composerShape,
		quiet: preferences.quiet,
		intro: true,
		vim: preferences.vim,
		autocompleteMaxVisible: preferences.autocompleteMaxVisible,
	});
	// Nothing would submit yet: the interactive mode lifts this once its pipeline exists.
	frame.welcome.branding.set(preferences.startupBranding ?? "new");
	frame.composer.setDisableSubmit(true);
	frame.composer.holdStartupInput();
	// The bar and border a fresh session here will show; the interactive mode swaps in the live ones.
	const status = options.status ?? cached.status;
	if (status) frame.setStatusLine(predictedStatusLine(status, cwd), null);
	frame.composer.setBorderColor(
		composerBorderColor({
			inputMode: undefined,
			vimMode: untrack(() => frame.composer.vimMode()),
			sessionName: undefined,
			thinkingLevel: status?.facts.thinkingLevel ?? "off",
		}),
	);
	const keys = startupKeys(frame, options.exit ?? exitStartup);
	const started = frame.start({
		clearHistory: true,
		resizeScrollback: preferences.resizeScrollback,
		...(options.driver ? { driver: options.driver } : {}),
	});
	pending = { frame, started, cwd, cache, releaseKeys: keys.release };
	void started.then(() => {
		keys.ready();
		if (cache) rememberAppearance(frame, cache, cwd);
	}, () => {
		// The original rejection stays on the lease for its consumer.
		keys.release(false);
		if (pending?.frame === frame) pending = undefined;
		void frame.shell.stop();
	});
}

/** Cache each appearance the terminal reports for the frame's lifetime (its driver's). */
function rememberAppearance(frame: AppFrame, cache: StartupCache, cwd: string): void {
	const driver = frame.shell.host?.driver;
	if (!driver) return;
	const record = (capabilities: TerminalCapabilities): void => {
		// Only a reported background: the driver's own default is no better than the cached guess.
		if (capabilities.background) cache.writeAppearance(cwd, capabilities.dark ? "dark" : "light");
	};
	record(driver.capabilities);
	driver.onCapabilities(record);
}

/** Take the prepaint frame away from the module-level startup owner. */
export function takeStartupComposerLease(): ComposerLease | undefined {
	const current = pending;
	pending = undefined;
	return current ? new ComposerLease(current.frame, current.started, current.releaseKeys) : undefined;
}

/** Stop and forget a prepaint frame that never reached InteractiveMode. */
export function stopPendingStartupComposer(): void {
	takeStartupComposerLease()?.dispose();
}

/** Apply the resolved settings to the pending frame and cache them for the next first frame. */
export function applyStartupComposerPreferences(update: PrepaintComposerPreferences): void {
	const current = pending;
	if (!current) return;
	const { theme, ...preferences } = update;
	const { frame } = current;
	frame.setShape(preferences.composerShape);
	frame.setQuiet(preferences.quiet);
	frame.welcome.branding.set(preferences.startupBranding ?? "new");
	frame.composer.setVim(preferences.vim);
	frame.composer.setAutocompleteMaxVisible(preferences.autocompleteMaxVisible);
	current.cache?.write(current.cwd, preferences, theme);
}
