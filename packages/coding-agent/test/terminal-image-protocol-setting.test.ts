import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTerminalImageProtocol } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { isSixelPassthroughEnabled } from "@oh-my-pi/pi-coding-agent/utils/sixel-passthrough";
import { selectedImageProtocol, setTerminalImageProtocolSetting } from "@oh-my-pi/pi-tui/driver/caps/env";
import { kittyPlaceholdersSupported } from "@oh-my-pi/pi-tui/driver/images/kitty";

const ENV_KEYS = [
	"PI_FORCE_IMAGE_PROTOCOL",
	"PI_ALLOW_SIXEL_PASSTHROUGH",
	"TMUX",
	"PI_KITTY_PLACEHOLDERS",
	"PI_NO_KITTY_PLACEHOLDERS",
] as const;
let savedEnv: (string | undefined)[];
let release: (() => void) | undefined;

beforeEach(() => {
	savedEnv = ENV_KEYS.map(key => Bun.env[key]);
});
afterEach(() => {
	release?.();
	release = undefined;
	for (const [index, key] of ENV_KEYS.entries()) {
		const value = savedEnv[index];
		if (value === undefined) delete Bun.env[key];
		else Bun.env[key] = value;
	}
	setTerminalImageProtocolSetting("auto");
});

describe("terminal.imageProtocol live setting", () => {
	it("overrides the environment, treats off as explicit, and restores the environment on auto", () => {
		Bun.env.PI_FORCE_IMAGE_PROTOCOL = "sixel";
		const settings = Settings.isolated({});
		release = bindEffects(settings);
		expect(selectedImageProtocol(Bun.env)).toBe("sixel");
		for (const [setting, protocol] of [
			["kitty", "kitty"],
			["iterm2", "iterm"],
			["off", null],
		] as const) {
			cfgTerminalImageProtocol.set(settings, setting);
			expect(selectedImageProtocol(Bun.env)).toBe(protocol);
			expect(selectedImageProtocol(Bun.env)).not.toBeUndefined();
		}
		cfgTerminalImageProtocol.set(settings, "auto");
		expect(selectedImageProtocol(Bun.env)).toBe("sixel");
		delete Bun.env.PI_FORCE_IMAGE_PROTOCOL;
		cfgTerminalImageProtocol.set(settings, "off");
		cfgTerminalImageProtocol.set(settings, "auto");
		expect(selectedImageProtocol(Bun.env)).toBeUndefined();
	});

	it("recomputes placeholder support and applies the explicit Sixel passthrough gate", () => {
		Bun.env.PI_FORCE_IMAGE_PROTOCOL = "off";
		Bun.env.TMUX = "/tmp/test-image-setting,1,0";
		delete Bun.env.PI_KITTY_PLACEHOLDERS;
		delete Bun.env.PI_NO_KITTY_PLACEHOLDERS;
		const settings = Settings.isolated({});
		release = bindEffects(settings);
		cfgTerminalImageProtocol.set(settings, "kitty");
		expect(kittyPlaceholdersSupported("base", Bun.env, selectedImageProtocol(Bun.env) === "kitty")).toBe(true);
		cfgTerminalImageProtocol.set(settings, "sixel");
		expect(kittyPlaceholdersSupported("base", Bun.env, selectedImageProtocol(Bun.env) === "kitty")).toBe(false);
		Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH = "1";
		expect(isSixelPassthroughEnabled()).toBe(true);
		cfgTerminalImageProtocol.set(settings, "off");
		expect(isSixelPassthroughEnabled()).toBe(false);
		cfgTerminalImageProtocol.set(settings, "sixel");
		delete Bun.env.PI_ALLOW_SIXEL_PASSTHROUGH;
		expect(isSixelPassthroughEnabled()).toBe(false);
	});
});
