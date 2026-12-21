import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { createStatusLine, shapePlacement } from "../src/ui/status/status-line";
import { composerShape } from "../src/ui/styles/composer/shapes";
import { initTheme } from "../src/ui/theme/service";
import { printRows } from "../src/ui/print-rows";
/**
 * Status-line settings and the live state the bar shows beside them: how a
 * preset and the user's options combine, the facts the app pushes (badges,
 * tree cost, modes, extension statuses), and that git is only probed while
 * git integration is on and a git-backed segment is visible.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGitEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { STATUS_LINE_PRESETS } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/presets";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import { effectiveStatusSettings } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	initTheme({ symbolPreset: "unicode" });
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
	cfgGitEnabled.clearOverride(Settings.instance);
});

function makeLine(settings: Partial<StatusLineSettings>) {
	const model = {
		id: "test-model",
		name: "Test Model",
		provider: "test",
		contextWindow: 100_000,
		input: ["text"],
	};
	return statusLine(
		statusSession({
			model,
			state: { messages: [], model },
			sessionManager: { getSessionName: () => "Cache Session" },
		}),
		settings,
	);
}

describe("effective status-line settings", () => {
	it("preserves preset option siblings while user segment options win", () => {
		const effective = effectiveStatusSettings({
			preset: "default",
			segmentOptions: { path: { maxLength: 7 }, git: { showUntracked: false } },
		});
		expect(effective.segmentOptions.path).toEqual({
			abbreviate: true,
			maxLength: 7,
			stripWorkPrefix: true,
		});
		expect(effective.segmentOptions.git?.showBranch).toBe(true);
		expect(effective.segmentOptions.git?.showStaged).toBe(true);
		expect(effective.segmentOptions.git?.showUnstaged).toBe(true);
		expect(effective.segmentOptions.git?.showUntracked).toBe(false);
	});

	it("uses custom segment arrays only for the custom preset", () => {
		expect(
			effectiveStatusSettings({
				preset: "default",
				leftSegments: ["session_name"],
			}).leftSegments,
		).toEqual(STATUS_LINE_PRESETS.default.leftSegments);
		const custom = effectiveStatusSettings({
			preset: "custom",
			leftSegments: [],
			rightSegments: [],
		});
		expect(custom.leftSegments).toEqual([]);
		expect(custom.rightSegments).toEqual([]);
	});

	it("falls back to the custom preset's segments when the arrays are unconfigured", () => {
		const effective = effectiveStatusSettings({ preset: "custom" });
		expect(effective.leftSegments).toEqual(STATUS_LINE_PRESETS.custom.leftSegments);
		expect(effective.rightSegments).toEqual(STATUS_LINE_PRESETS.custom.rightSegments);

		const text = lineText(makeLine({ preset: "custom", sessionAccent: false }), 120);
		expect(text).toContain("Test Model");
		expect(text).toContain("Cache Session");
	});

	it("does not mutate shared preset segment options", () => {
		const before = structuredClone(STATUS_LINE_PRESETS.default.segmentOptions);
		const line = makeLine({
			preset: "default",
			sessionAccent: false,
			segmentOptions: { path: { maxLength: 3 } },
		});
		lineText(line, 12);
		lineText(line, 200);
		expect(STATUS_LINE_PRESETS.default.segmentOptions).toEqual(before);
	});
});

describe("status-line live state", () => {
	it("reports running-subagent changes by count, ignoring reordered ids", () => {
		const line = makeLine({
			preset: "custom",
			leftSegments: [],
			rightSegments: [],
		});
		expect(line.setRunningSubagents([])).toBe(false);
		expect(line.setRunningSubagents(["sub-1", "sub-2"])).toBe(true);
		expect(line.facts().subagents).toBe(2);
		expect(line.setRunningSubagents(["sub-2", "sub-1"])).toBe(false);
		expect(line.setRunningSubagents(["sub-2"])).toBe(true);
		expect(line.facts().subagents).toBe(1);
	});

	it("adds the subagent tree's cost to the cost segment", () => {
		const line = makeLine({
			preset: "custom",
			leftSegments: ["cost"],
			rightSegments: [],
		});
		expect(lineText(line)).not.toContain("(+0.50)");
		line.setModes({ subagentTreeCost: 0.5 });
		expect(lineText(line)).toContain("(+0.50)");
	});

	it("shows plan mode as soon as it is set", () => {
		const line = makeLine({
			preset: "custom",
			leftSegments: ["mode"],
			rightSegments: [],
		});
		expect(lineText(line)).not.toContain("Plan");
		line.setModes({ plan: { enabled: true, paused: false } });
		expect(lineText(line)).toContain("Plan");
	});

	it("lists extension statuses in key order without their hyperlinks, and drops cleared ones", () => {
		const line = makeLine({
			preset: "custom",
			leftSegments: ["pi", "status", "model"],
			rightSegments: [],
			separator: "powerline-thin",
			showHookStatus: false,
			sessionAccent: false,
			segmentOptions: { model: { showThinkingLevel: false } },
		});
		line.setHookStatus("z-tests", "Tests passing");
		line.setHookStatus("a-indexer", "\x1b]8;;https://example.com\x07Indexer ready\x1b]8;;\x07");

		expect(line.facts().hooks.map(hook => Bun.stripANSI(hook))).toEqual(["Indexer ready", "Tests passing"]);
		const text = lineText(line, 120);
		expect(text).not.toContain("https://example.com");
		expect(text.indexOf("Indexer ready")).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("Indexer ready")).toBeLessThan(text.indexOf("Tests passing"));
		expect(text.indexOf("Tests passing")).toBeLessThan(text.indexOf("Test Model"));

		line.setHookStatus("a-indexer", undefined);
		line.setHookStatus("z-tests", undefined);
		const cleared = lineText(line, 120);
		expect(cleared).not.toContain("Indexer ready");
		expect(cleared).not.toContain("Tests passing");
	});

	it("skips git probes when git integration is disabled", async () => {
		const repoSpy = spyOn(vcs, "repo");
		const displaySpy = spyOn(vcs, "repoForDisplay");
		const watchSpy = spyOn(vcs, "watch");
		try {
			cfgGitEnabled.override(Settings.instance, false);
			lineText(
				makeLine({
					preset: "custom",
					leftSegments: ["git", "pr"],
					rightSegments: [],
				}),
			);
			await flushStatus();
			expect(repoSpy).not.toHaveBeenCalled();
			expect(displaySpy).not.toHaveBeenCalled();
			expect(watchSpy).not.toHaveBeenCalled();
		} finally {
			repoSpy.mockRestore();
			displaySpy.mockRestore();
			watchSpy.mockRestore();
		}
	});

	it("skips git probes when no git-backed segment is visible", async () => {
		const repoSpy = spyOn(vcs, "repo");
		const displaySpy = spyOn(vcs, "repoForDisplay");
		const watchSpy = spyOn(vcs, "watch");
		try {
			lineText(
				makeLine({
					preset: "custom",
					leftSegments: ["pi"],
					rightSegments: ["session_name"],
				}),
			);
			await flushStatus();
			expect(repoSpy).not.toHaveBeenCalled();
			expect(displaySpy).not.toHaveBeenCalled();
			expect(watchSpy).not.toHaveBeenCalled();
		} finally {
			repoSpy.mockRestore();
			displaySpy.mockRestore();
			watchSpy.mockRestore();
		}
	});
});

type Line = ReturnType<typeof statusLine>;
function paint(line: Line, width: number, hooks = false) {
	return printRows(() => {
		const status = createStatusLine({ settings: line.settings, facts: line.facts,
			placement: () => shapePlacement(composerShape("box"), false) });
		return hooks ? status.panel : status.preview("top-border");
	}, width);
}
const top = (line: Line, width = 120) => paint(line, width)[0] ?? "";
const below = (line: Line, width = 80) => paint(line, width, true);

describe("status refresh and extension paint", () => {
	it("reuses one usage snapshot until plan, model or message inputs change", () => {
		let calls = 0;
		const model = { id: "test", name: "Test Model", provider: "test", input: ["text"], contextWindow: 100_000 };
		const messages: unknown[] = [];
		const line = statusLine(statusSession({ model, messages, state: { model, messages },
			getContextUsage: () => { calls++; return undefined; } }),
			{ preset: "custom", leftSegments: ["mode", "model"], rightSegments: [] });
		const first = top(line);
		expect(top(line)).toBe(first);
		expect(calls).toBe(1);
		line.refresh();
		top(line);
		expect(calls).toBe(2);
		line.setModes({ plan: { enabled: true, paused: false } });
		expect(top(line)).toContain("Plan");
		expect(calls).toBe(3);
		model.name = "Renamed Model";
		line.refresh();
		expect(top(line)).toContain("Renamed Model");
		expect(calls).toBe(4);
		messages.push({ role: "user", content: "new tail" });
		line.refresh();
		top(line);
		expect(calls).toBe(5);
	});

	it("applies settings and live hook changes independently", () => {
		const line = makeLine({ preset: "custom", leftSegments: ["pi"], rightSegments: [], showHookStatus: false });
		line.setHookStatus("lint", "lint running");
		expect(below(line)).toEqual([]);
		line.previewSettings({ preset: "custom", leftSegments: ["session_name"], rightSegments: [], separator: "slash",
			showHookStatus: true, sessionAccent: false, segmentOptions: { path: { maxLength: 12 } } });
		const saved = line.settings();
		expect(saved).toMatchObject({ separator: "slash", sessionAccent: false, segmentOptions: { path: { maxLength: 12 } } });
		expect(top(line)).toContain("Cache Session");
		expect(below(line).map(row => Bun.stripANSI(row))).toEqual(["lint running"]);
		line.setModes({ plan: { enabled: true, paused: false } });
		line.setHookStatus("lint", "lint done");
		expect(below(line).map(row => Bun.stripANSI(row))).toEqual(["lint done"]);
		expect(line.settings()).toBe(saved);
	});

	it("keeps badge counts visible without an explicit segment and clears invalid tree costs", () => {
		const line = makeLine({ preset: "custom", leftSegments: ["cost"], rightSegments: [] });
		line.setRunningSubagents(["a", "b"]);
		const two = top(line);
		expect(Bun.stripANSI(two)).toContain(currentTheme().symbols.icon("agents") + " 2");
		expect(two).not.toContain("agents");
		line.setRunningSubagents(["b", "a"]);
		expect(top(line)).toBe(two);
		line.setRunningSubagents(["a"]);
		expect(Bun.stripANSI(top(line))).toContain(currentTheme().symbols.icon("agents") + " 1");
		line.setModes({ subagentTreeCost: 0.5 });
		const paid = top(line);
		expect(paid).toContain("(+0.50)");
		line.setModes({ subagentTreeCost: 0.5 });
		expect(top(line)).toBe(paid);
		for (const cost of [-1, Number.NaN]) {
			line.setModes({ subagentTreeCost: cost });
			expect(top(line)).not.toMatch(/\(\+|NaN/);
		}
	});
	it("keeps an extension's colour in the status segment without disturbing the bar", () => {
		const settings: StatusLineSettings = {
			preset: "custom",
			leftSegments: ["pi", "status", "model"],
			rightSegments: [],
			separator: "powerline-thin",
			showHookStatus: false,
			sessionAccent: false,
			segmentOptions: { model: { showThinkingLevel: false } },
		};
		const plainBar = makeLine(settings);
		plainBar.setHookStatus("build", "building");
		const styledBar = makeLine(settings);
		styledBar.setHookStatus("build", "\x1b[33;41mbuilding\x1b[0m");

		const plain = top(plainBar, 120);
		const styled = top(styledBar, 120);
		expect(plain).toContain(`${currentTheme().fgSgr("accent")}building`);
		expect(styled).toContain("\x1b[33mbuilding\x1b[39m");
		expect(styled).not.toContain("\x1b[41m");
		// A full reset inside the segment would wipe the bar's background for what follows.
		expect(styled.split("\x1b[0m").length).toBe(plain.split("\x1b[0m").length);
		expect(Bun.stripANSI(styled)).toBe(Bun.stripANSI(plain));
		expect(visibleWidth(top(styledBar, 24))).toBeLessThanOrEqual(24);
	});
	it("keeps the focus-proxy faint on everything after a bold status", () => {
		const component = makeLine({
			preset: "custom",
			leftSegments: ["status", "model"],
			rightSegments: [],
			separator: "powerline-thin",
			showHookStatus: false,
			sessionAccent: false,
			segmentOptions: { model: { showThinkingLevel: false } },
		});
		component.setSession(statusSession({ model: { id: "test", name: "Test Model", provider: "test", input: ["text"], contextWindow: 100_000 } }), "worker");
		component.setHookStatus("a", "\x1b[1mbold\x1b[0m");
		component.setHookStatus("b", "plain");

		const content = top(component);
		expect(content).toContain("plain");
		expect(content).toContain("Test Model");
		const faintBefore = (needle: string): boolean => {
			let faint = false;
			for (const [, params] of content.slice(0, content.indexOf(needle)).matchAll(/\x1b\[([0-9;]*)m/g)) {
				const codes = params === "" ? ["0"] : params.split(";");
				for (let i = 0; i < codes.length; i++) {
					const code = codes[i];
					// Skip the arguments of 256-colour and truecolor selectors; their numbers are not SGR codes.
					if (code === "38" || code === "48") i += codes[i + 1] === "5" ? 2 : 4;
					else if (code === "2") faint = true;
					else if (code === "22" || code === "0") faint = false;
				}
			}
			return faint;
		};
		expect(faintBefore("plain")).toBe(true);
		expect(faintBefore("Test Model")).toBe(true);
	});
	it("renders every keyed status on a deterministic line", () => {
		const component = makeLine({ showHookStatus: true });
		component.setHookStatus("project-time", "$0.04 (dev)");
		component.setHookStatus("ponytail", "Ponytail");

		expect(below(component, 8)).toEqual(["Ponytail", "$0.04 (…"]);
	});

	it("keeps SGR styling from extension statuses", () => {
		const component = makeLine({ showHookStatus: true });
		component.setHookStatus("demo", "\x1b[32mgreen\x1b[39m \x1b[31mred\x1b[39m");

		expect(below(component, 80)).toEqual(["\x1b[32mgreen\x1b[39m \x1b[31mred\x1b[39m\x1b[0m"]);
	});

	it("truncates styled statuses without bleeding style", () => {
		const component = makeLine({ showHookStatus: true });
		component.setHookStatus("demo", "\x1b[32mgreen\x1b[39m \x1b[31mred\x1b[39m");

		const line = below(component, 6)[0]!;
		expect(visibleWidth(line)).toBeLessThanOrEqual(6);
		expect(Bun.stripANSI(line)).toBe("green…");
		expect(line.endsWith("\x1b[0m…")).toBe(true);
	});

	it("strips OSC links from styled statuses under the bar", () => {
		const component = makeLine({ showHookStatus: true });
		component.setHookStatus("link", "\x1b[1m\x1b]8;;https://example.com\x07docs\x1b]8;;\x07\x1b[22m");

		expect(below(component, 80)).toEqual(["\x1b[1mdocs\x1b[22m\x1b[0m"]);
	});
});
