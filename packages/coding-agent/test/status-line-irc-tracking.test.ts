import { afterAll, afterEach, beforeAll, expect, test, spyOn } from "bun:test";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { statusLineHost } from "../src/modes/status-line-host";
import type { StatusLineSettings } from "../src/modes/view-model/status-line/types";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";

const hidden: StatusLineSettings = { preset: "custom", leftSegments: [], rightSegments: ["time"], separator: "none" };
const shown: StatusLineSettings = { ...hidden, rightSegments: ["irc_unread"] };

afterEach(disposeStatusLines);
beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterAll(resetSettingsForTest);

test("hidden counters are not read; preview can start them and cancellation stops them", () => {
	const settings = spyOn(statusLineHost, "getSettings").mockReturnValue(hidden);
	try {
		const line = statusLine(statusSession());
		const tracking: boolean[] = [];
		let reads = 0;
		line.setIrcUnreadSource({
			track: enabled => tracking.push(enabled),
			read: () => {
				reads++;
				return { count: 300, fresh: true };
			},
		});
		expect(line.ircUnreadChanged()).toBe(false);
		expect(reads).toBe(0);
		expect(tracking).toEqual([]);
		line.previewSettings(shown);
		expect(lineText(line)).toContain("300");
		line.previewSettings({ rightSegments: ["irc_unread_hex"] });
		expect(tracking).toEqual([true]);
		line.previewSettings(undefined);
		expect(tracking).toEqual([true, false]);
		expect(lineText(line)).not.toContain("300");
	} finally {
		settings.mockRestore();
	}
});

test("hiding an applied counter preserves unread state until a successful save", () => {
	const settings = spyOn(statusLineHost, "getSettings").mockReturnValue(shown);
	try {
		const line = statusLine(statusSession());
		const tracking: boolean[] = [];
		line.setIrcUnreadSource({ track: enabled => tracking.push(enabled), read: () => ({ count: 300, fresh: true }) });
		expect(tracking).toEqual([true]);
		line.previewSettings(hidden);
		expect(lineText(line)).not.toContain("300");
		line.previewSettings(undefined);
		expect(lineText(line)).toContain("300");
		const rollback = line.holdIrcUnreadTracking();
		settings.mockReturnValue(hidden);
		line.reloadSettings();
		expect(tracking).toEqual([true]);
		settings.mockReturnValue(shown);
		line.reloadSettings();
		rollback();
		expect(lineText(line)).toContain("300");
		const commit = line.holdIrcUnreadTracking();
		settings.mockReturnValue(hidden);
		line.reloadSettings();
		expect(tracking).toEqual([true]);
		commit();
		expect(tracking).toEqual([true, false]);
	} finally {
		settings.mockRestore();
	}
});
