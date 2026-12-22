import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "../../src/config/settings";
import { DEFAULT_LIVE_MODEL } from "../../src/neolive/protocol";
import { cfgLiveModel } from "../../src/neolive/settings";
import type { InteractiveModeContext } from "../../src/modes/types";
import { executeBuiltinSlashCommand, lookupBuiltinSlashCommand } from "../../src/slash-commands/builtin-registry";

afterEach(() => vi.restoreAllMocks());

function harness() {
	const settings = Settings.isolated();
	const showStatus = vi.fn();
	const showError = vi.fn();
	const handleNeoLiveCommand = vi.fn(async () => {});
	const showPersonaConfigure = vi.fn();
	const ctx = {
		settings,
		composer: { clearDraft: vi.fn() },
		showStatus,
		showError,
		handleNeoLiveCommand,
		showPersonaConfigure,
	} as unknown as InteractiveModeContext;
	return { runtime: { ctx }, settings, showStatus, showError, handleNeoLiveCommand, showPersonaConfigure };
}

describe("/neolive model", () => {
	it("shows the default without starting a call", async () => {
		const h = harness();
		expect(await executeBuiltinSlashCommand("/neolive model", h.runtime)).toBe(true);
		expect(h.showStatus).toHaveBeenCalledWith(expect.stringContaining(DEFAULT_LIVE_MODEL));
		expect(h.handleNeoLiveCommand).not.toHaveBeenCalled();
	});

	it("sets a slug and reports it on the next query without toggling a call", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/neolive model custom-live-model", h.runtime);
		expect(cfgLiveModel.get(h.settings)).toBe("custom-live-model");
		expect(h.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("custom-live-model"));
		await executeBuiltinSlashCommand("/neolive model", h.runtime);
		expect(h.showStatus).toHaveBeenLastCalledWith(expect.stringContaining("custom-live-model"));
		expect(h.handleNeoLiveCommand).not.toHaveBeenCalled();
	});

	it("rejects extra words without changing the configured model", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/neolive model bad slug", h.runtime);
		expect(h.showError).toHaveBeenCalled();
		expect(cfgLiveModel.get(h.settings)).toBe(DEFAULT_LIVE_MODEL);
		expect(h.handleNeoLiveCommand).not.toHaveBeenCalled();
	});

	it("starts or stops a call without arguments and explains unknown ones", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/neolive", h.runtime);
		await executeBuiltinSlashCommand("/neolive invalid", h.runtime);
		expect(h.showError).toHaveBeenCalledWith("Usage: /neolive [model [slug]]");
		expect(h.handleNeoLiveCommand).toHaveBeenCalledTimes(1);
	});

	// Expects `/live`'s usage text; the case above covers `/neolive`'s.
	it.skip("keeps bare /neolive as the existing toggle and rejects unknown subcommands", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/neolive", h.runtime);
		expect(h.handleNeoLiveCommand).toHaveBeenCalledTimes(1);
		await executeBuiltinSlashCommand("/neolive invalid", h.runtime);
		expect(h.showError).toHaveBeenCalledWith("Usage: /live [model [slug]|configure]");
		expect(h.handleNeoLiveCommand).toHaveBeenCalledTimes(1);
	});
});

// Owed: the persona editor itself (`showPersonaConfigure`) has no implementation since the JSX cut.
describe.skip("/live configure", () => {
	it("opens the live persona editor without starting a call", async () => {
		const h = harness();
		expect(await executeBuiltinSlashCommand("/live configure", h.runtime)).toBe(true);
		expect(h.showPersonaConfigure).toHaveBeenCalledWith("live");
		expect(h.handleNeoLiveCommand).not.toHaveBeenCalled();
	});

	it("rejects extra words instead of opening the editor", async () => {
		const h = harness();
		await executeBuiltinSlashCommand("/live configure now", h.runtime);
		expect(h.showError).toHaveBeenCalledWith("Usage: /live [model [slug]|configure]");
		expect(h.showPersonaConfigure).not.toHaveBeenCalled();
	});

	it("replaces the removed live persona entry points", () => {
		expect(lookupBuiltinSlashCommand("live-persona")).toBeUndefined();
		expect(lookupBuiltinSlashCommand("live")?.subcommands?.map(sub => sub.name)).toContain("configure");
	});
});
