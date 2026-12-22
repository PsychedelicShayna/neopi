import { afterAll, afterEach, beforeEach, vi, describe, expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { findKind } from "../../helpers/overlay-terminal";
import { SESSION_DELETE_REARM_MS } from "../../../src/ui/overlays/pickers/session-selector";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function titleRow(rendered: string, title: string): string {
	const row = rendered.split("\n").find(line => line.includes(title));
	expect(row).toBeDefined();
	return row!;
}

describe("session selector current session", () => {
	const newer = sessionEntry("newer", "Newer session", "2024-01-03T00:00:00Z");
	const older = sessionEntry("older", "Older session", "2024-01-02T00:00:00Z");

	it("renders no current marker when the live session path is not provided", () => {
		const picker = mountSessionSelector({ sessions: [newer, older] });
		const rendered = picker.screen();
		picker.term.dispose();
		expect(titleRow(rendered, "Newer session")).not.toContain("current");
		expect(titleRow(rendered, "Older session")).not.toContain("current");
	});

	it("keeps ages and meaningful status badges on the title rather than adding metadata rows", () => {
		const picker = mountSessionSelector({
			sessions: [
				{ ...newer, status: "complete" },
				{ ...older, status: "interrupted" },
			],
			now: () => Date.parse("2024-01-04T00:00:00Z"),
			currentSessionPath: older.path,
		});
		try {
			const rendered = picker.screen();
			const first = titleRow(rendered, "Newer session");
			const live = titleRow(rendered, "Older session");
			expect(first).toContain("1d");
			expect(first).not.toMatch(/current|done/);
			expect(live).toMatch(/current.*interrupted.*2d/);
			expect(rendered).toContain(`${first}\n${live}`);
		} finally {
			picker.term.dispose();
		}
	});

	it("focuses the live session even when it is not the most recent row", () => {
		const picker = mountSessionSelector({ sessions: [newer, older], currentSessionPath: older.path });
		expect(titleRow(picker.screen(), "Older session")).toContain("❯ Older session");
		expect(titleRow(picker.screen(), "Newer session")).not.toContain("❯ Newer session");
		expect(picker.enter()?.id).toBe("older");
		picker.term.dispose();
	});

	it("resets focus to the top search match when the live session is excluded", () => {
		const work = sessionEntry("work", "Alpha work", "2024-01-03T00:00:00Z");
		const live = sessionEntry("live", "Beta live", "2024-01-02T00:00:00Z");
		const other = sessionEntry("other", "Alpha other", "2024-01-01T00:00:00Z");
		const picker = mountSessionSelector({ sessions: [work, live, other], currentSessionPath: live.path });
		picker.term.type("/alpha");
		picker.press("enter");
		expect(titleRow(picker.screen(), "Alpha work")).toContain("❯ Alpha work");
		expect(titleRow(picker.screen(), "Alpha other")).not.toContain("❯ Alpha other");
		expect(picker.enter()?.id).toBe("work");
		picker.term.dispose();
	});

	it("keeps the neighboring row focused after deleting with an empty query", async () => {
		const alpha = sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z");
		const bravo = sessionEntry("bravo", "Bravo", "2024-01-02T00:00:00Z");
		const live = sessionEntry("live", "Charlie live", "2024-01-01T00:00:00Z");
		const deleted = Promise.withResolvers<void>();
		const picker = mountSessionSelector({
			sessions: [alpha, bravo, live],
			currentSessionPath: live.path,
			onDelete: async () => {
				deleted.resolve();
				return true;
			},
		});
		picker.press("up", "up", "delete", "enter");
		await deleted.promise;
		await Promise.resolve();
		expect(picker.screen()).not.toContain("Alpha");
		expect(titleRow(picker.screen(), "Bravo")).toContain("❯ Bravo");
		expect(titleRow(picker.screen(), "Charlie live")).not.toContain("❯ Charlie live");
		expect(picker.enter()?.id).toBe("bravo");
		picker.term.dispose();
	});

	it("keeps the neighboring row focused after deleting a filtered result", async () => {
		const alpha = sessionEntry("alpha", "Alpha work", "2024-01-03T00:00:00Z");
		const bravo = sessionEntry("bravo", "Alpha bravo", "2024-01-02T00:00:00Z");
		const charlie = sessionEntry("charlie", "Alpha charlie", "2024-01-01T00:00:00Z");
		const live = sessionEntry("live", "Beta live", "2023-12-31T00:00:00Z");
		const deleted = Promise.withResolvers<void>();
		const picker = mountSessionSelector({
			sessions: [alpha, bravo, charlie, live],
			currentSessionPath: live.path,
			onDelete: async () => {
				deleted.resolve();
				return true;
			},
		});
		picker.term.type("/alpha");
		picker.press("enter", "down", "delete");
		expect(picker.screen()).not.toContain("Delete session?");
		const node = findKind(picker.term.surface.layer()[0]!, "picker")!;
		node.handlers.onAction!("delete", { type: "action", key: "picker", act: "delete", mods: [] });
		expect(picker.screen()).toContain("Delete session?");
		picker.press("enter");
		await deleted.promise;
		await Promise.resolve();
		expect(picker.screen()).not.toContain("Alpha bravo");
		expect(titleRow(picker.screen(), "Alpha charlie")).toContain("❯ Alpha charlie");
		expect(titleRow(picker.screen(), "Alpha work")).not.toContain("❯ Alpha work");
		expect(picker.enter()?.id).toBe("charlie");
		picker.term.dispose();
	});

	it("restores live-session focus when the search query is cleared", () => {
		const picker = mountSessionSelector({ sessions: [newer, older], currentSessionPath: older.path });
		picker.term.type("/x");
		picker.press("backspace", "enter");
		expect(titleRow(picker.screen(), "Older session")).toContain("❯ Older session");
		expect(titleRow(picker.screen(), "Newer session")).not.toContain("❯ Newer session");
		expect(picker.enter()?.id).toBe("older");
		picker.term.dispose();
	});

	it("drops a deleted live session from the all-projects listing", async () => {
		const alpha = sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z");
		const live = sessionEntry("live", "Charlie live", "2024-01-02T00:00:00Z");
		const other = sessionEntry("other", "Other project", "2024-01-01T00:00:00Z", { cwd: "/elsewhere" });
		const deleted = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		let currentPath = live.path;
		const picker = mountSessionSelector({
			sessions: [alpha, live],
			currentSessionPath: () => currentPath,
			loadAllSessions: async () => {
				loaded.resolve();
				return { sessions: [alpha, live, other] };
			},
			onDelete: async () => {
				currentPath = "/work/fresh.jsonl";
				deleted.resolve();
				return true;
			},
		});
		try {
			picker.press("delete", "enter");
			await deleted.promise;
			await Promise.resolve();
			picker.press("tab");
			await loaded.promise;
			await Promise.resolve();
			const rendered = picker.screen();
			expect(rendered).toContain("(all projects)");
			expect(rendered).toContain("Other project");
			expect(rendered).not.toContain("Charlie live");
			expect(titleRow(rendered, "Alpha")).not.toContain("current");
			expect(titleRow(rendered, "Other project")).not.toContain("current");
		} finally {
			picker.term.dispose();
		}
	});

	describe("delete keys", () => {
		beforeEach(() => {
			vi.useFakeTimers();
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		it("never deletes a session with Backspace, even on an empty filter", () => {
			const picker = mountSessionSelector({ sessions: [newer, older], onDelete: async () => true });
			try {
				picker.term.type("/al");
				for (let i = 0; i < 6; i++) {
					vi.advanceTimersByTime(30);
					picker.press("backspace");
				}
				vi.advanceTimersByTime(SESSION_DELETE_REARM_MS * 2);
				picker.press("backspace");
				expect(picker.screen()).not.toContain("Delete session?");
				picker.press("escape", "backspace");
				expect(picker.screen()).not.toContain("Delete session?");
			} finally {
				picker.term.dispose();
			}
		});

		it("does not roll a held Delete that empties the filter into a session delete", () => {
			const picker = mountSessionSelector({ sessions: [newer, older], onDelete: async () => true });
			try {
				picker.term.type("/alp");
				picker.press("home");
				for (let i = 0; i < 8; i++) {
					vi.advanceTimersByTime(30);
					picker.press("delete");
				}
				expect(picker.screen()).not.toContain("Delete session?");
				expect(picker.screen()).toContain("Newer session");
				vi.advanceTimersByTime(SESSION_DELETE_REARM_MS);
				picker.press("delete");
				expect(picker.screen()).not.toContain("Delete session?");
				picker.press("escape", "delete");
				expect(picker.screen()).not.toContain("Delete session?");
				vi.advanceTimersByTime(SESSION_DELETE_REARM_MS);
				picker.term.press("delete", { kind: "repeat" });
				expect(picker.screen()).not.toContain("Delete session?");
				vi.advanceTimersByTime(SESSION_DELETE_REARM_MS);
				picker.press("delete");
				expect(picker.screen()).toContain("Delete session?");
			} finally {
				picker.term.dispose();
			}
		});
	});
});
