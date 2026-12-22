import { describe, expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

function sessions(count: number) {
	return Array.from({ length: count }, (_, i) => sessionEntry("id-" + i, "SESSION_" + i, "2024-01-02T00:00:00Z"));
}

describe("issue #3283: /resume picker scrolls down after deleting a session", () => {
	async function checkHeader(confirm: boolean) {
		const picker = mountSessionSelector(
			{ sessions: sessions(20), fillHeight: true, onDelete: async () => true },
			{ columns: 80, rows: 24 },
		);
		try {
			const before = picker.screen().split("\n");
			const header = before.findIndex(row => row.includes("Resume Session"));
			expect(header).toBeGreaterThanOrEqual(0);
			const history = picker.term.history().slice();
			picker.press("delete");
			expect(picker.screen()).toContain("Delete session?");
			picker.press(confirm ? "enter" : "escape");
			await Promise.resolve();
			const after = picker.screen();
			expect(after.split("\n").indexOf(before[header]!)).toBe(header);
			expect(after).not.toContain("Delete session?");
			expect(after.includes("SESSION_0")).toBe(!confirm);
			expect(picker.term.history()).toEqual(history);
		} finally {
			picker.term.dispose();
		}
	}

	it("keeps the picker header pinned at the same viewport row before and after a delete", () => checkHeader(true));
	it("keeps the picker header pinned even when the delete dialog is canceled", () => checkHeader(false));

	it("keeps the picker frame bounded on a narrow terminal where the dialog title wraps", () => {
		const longName = "a-very-very-very-very-long-session-title-that-must-wrap-on-a-narrow-terminal";
		const picker = mountSessionSelector(
			{
				sessions: [sessionEntry("long", longName, "2024-01-02T00:00:00Z"), ...sessions(10)],
				fillHeight: true,
				onDelete: async () => true,
			},
			{ columns: 30, rows: 24 },
		);
		const bounded = () => {
			const frame = picker.screen().split("\n");
			expect(frame.length).toBeLessThanOrEqual(24);
			expect(frame[0]).toContain("Resume Session");
			expect(picker.term.history()).toEqual([]);
			return frame.join("\n");
		};
		try {
			expect(bounded()).toContain(longName.slice(0, 12));
			picker.press("delete");
			expect(bounded()).toContain("Delete session?");
			picker.press("escape", "end");
			expect(bounded()).toContain("SESSION_9");
			expect(picker.enter()?.id).toBe("id-9");
		} finally {
			picker.term.dispose();
		}
	});
});
