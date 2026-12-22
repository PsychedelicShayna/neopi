import { afterAll, describe, expect, it } from "bun:test";
import type { SessionSelectorEntry } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { SgrState } from "@oh-my-pi/pi-tui/text/ansi";
import { type MountedSessionSelector, mountSessionSelector, sessionEntry } from "../../helpers/session-selector";
import { until } from "../../helpers/fake-clock";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function makeTitledSessions(count: number): SessionSelectorEntry[] {
	return Array.from({ length: count }, (_, i) =>
		sessionEntry(`id-${i}`, `TITLE_${i}`, new Date(Date.UTC(2024, 0, 1) - i * 60_000).toISOString(), {
			path: `/work/TITLE_${i}.jsonl`,
		}),
	);
}

function makeSelector(rows: number, currentSessionPath?: string): MountedSessionSelector {
	const sessions = makeTitledSessions(50);
	return mountSessionSelector(
		{ sessions, ...(currentSessionPath ? { currentSessionPath } : {}) },
		{ columns: 80, rows },
	);
}

/** Titles of the session rows on screen. */
function visibleTitles(picker: MountedSessionSelector): string[] {
	return [...picker.screen().matchAll(/TITLE_\d+/g)].map(match => match[0]);
}

describe("session selector viewport", () => {
	it("never renders more lines than the terminal has rows", () => {
		for (const rows of [20, 24, 30, 44, 60]) {
			const picker = makeSelector(rows);
			try {
				const lines = picker.screen().split("\n");
				expect(lines.length).toBeLessThanOrEqual(rows);
				expect(lines.some(row => row.includes("Resume Session"))).toBe(true);
				expect(lines.some(row => row.includes(currentTheme().symbols.box.bottomRight))).toBe(true);
				expect(picker.term.history()).toEqual([]);
			} finally {
				picker.term.dispose();
			}
		}
	});

	it("defaults to a viewport-safe window when no row getter is provided", () => {
		const picker = mountSessionSelector(
			{ sessions: makeTitledSessions(50), terminalRows: undefined },
			{ columns: 80, rows: 60 },
		);
		try {
			const lines = picker.screen().split("\n");
			const first = lines.findIndex(row => row.includes("Resume Session"));
			const last = lines.findLastIndex(row => row.includes(currentTheme().symbols.box.bottomRight));
			expect(first).toBeGreaterThanOrEqual(0);
			expect(last).toBeGreaterThan(first);
			expect(last - first + 1).toBeLessThanOrEqual(24);
			expect(visibleTitles(picker).length).toBeGreaterThanOrEqual(2);
		} finally {
			picker.term.dispose();
		}
	});

	it("shows at least two entries and grows the window with the viewport", () => {
		const smallPicker = makeSelector(24);
		const small = visibleTitles(smallPicker).length;
		smallPicker.term.dispose();
		const largePicker = makeSelector(44);
		const large = visibleTitles(largePicker).length;
		largePicker.term.dispose();
		expect(small).toBeGreaterThanOrEqual(2);
		expect(large).toBeGreaterThan(small);
	});

	it("highlights the matched words in titles and in the later message that explains a result", async () => {
		const title = sessionEntry("title", "Recover missing signal", "2024-01-03");
		const later = sessionEntry("later", "Investigate errors", "2024-01-02", {
			firstMessage: "An unrelated opening",
			allMessagesText: "An unrelated opening\nCheck the signal from the receiver",
		});
		const picker = mountSessionSelector({ sessions: [title, later] });
		try {
			picker.term.type("signal");
			await until(() => picker.screen().includes("receiver"), "the matching passage");
			for (const before of ["missing", "Check"]) {
				const line = picker.term.rows().find(row => row.includes(before));
				expect(line).toBeDefined();
				const matched = line!.indexOf("signal");
				expect(matched).toBeGreaterThan(line!.indexOf(before));
				const restStyle = new SgrState().feed(line!.slice(0, line!.indexOf(before))).open();
				const hitStyle = new SgrState().feed(line!.slice(0, matched)).open();
				expect(hitStyle).not.toBe(restStyle);
			}
			expect(picker.screen()).not.toContain("An unrelated opening");
		} finally {
			picker.term.dispose();
		}
	});

	it("jumps to the first and last result on Home and End, a typed query included", () => {
		const picker = makeSelector(24);
		try {
			picker.press("end");
			expect(picker.enter()?.id).toBe("id-49");
			picker.press("home");
			expect(picker.enter()?.id).toBe("id-0");
			picker.press(..."TITLE_4");
			picker.press("end");
			expect(picker.enter()?.id).toBe("id-49");
			picker.press("home");
			expect(picker.enter()?.id).toBe("id-4");
		} finally {
			picker.term.dispose();
		}
	});

	it("opens with a pre-selected current session in the window, with its neighbours", () => {
		const picker = makeSelector(24, "/work/TITLE_10.jsonl");
		try {
			const visible = visibleTitles(picker);
			expect(visible).toContain("TITLE_10");
			expect(visible).toContain("TITLE_9");
			expect(visible).toContain("TITLE_11");
		} finally {
			picker.term.dispose();
		}
	});
});
