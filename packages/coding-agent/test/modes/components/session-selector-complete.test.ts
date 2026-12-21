import { afterAll, describe, expect, it } from "bun:test";
import { rankSessionSearchMatches, type SessionListingResult } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/**
 * The picker opens on preliminary rows (history.db titles) and swaps in the
 * full scan when it settles; the swap must neither move the cursor onto
 * another session nor undo edits made while the scan ran.
 */
describe("session selector complete listing", () => {
	it("swaps in the complete listing without moving the cursor off the selected session", async () => {
		const complete = Promise.withResolvers<SessionListingResult>();
		const picker = mountSessionSelector({
			sessions: [
				sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z"),
				sessionEntry("beta", "Beta", "2024-01-02T00:00:00Z"),
			],
			completeSessions: complete.promise,
		});
		try {
			picker.press("down");
			// The full scan adds an untitled session above the cursor.
			complete.resolve({ sessions: [
				sessionEntry("fresh", undefined, "2024-01-04T00:00:00Z"),
				sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z"),
				sessionEntry("beta", "Beta", "2024-01-02T00:00:00Z"),
			] });
			// The picker subscribed first, so its swap has run once this await resumes.
			await complete.promise;

			expect(picker.screen()).toContain("first message fresh");
			expect(picker.enter()?.id).toBe("beta");
		} finally {
			picker.term.dispose();
		}
	});

	it("keeps a session deleted before the complete listing landed out of it", async () => {
		const complete = Promise.withResolvers<SessionListingResult>();
		const deleted = Promise.withResolvers<void>();
		const picker = mountSessionSelector({
			sessions: [
				sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z"),
				sessionEntry("beta", "Beta", "2024-01-02T00:00:00Z"),
			],
			completeSessions: complete.promise,
			onDelete: async () => {
				deleted.resolve();
				return true;
			},
		});
		try {
			picker.press("delete");
			expect(picker.screen()).toContain("Delete session?");
			picker.press("enter");
			await deleted.promise;
			await Promise.resolve();

			// Scanned before the delete, so the listing still holds the session.
			complete.resolve({ sessions: [
				sessionEntry("alpha", "Alpha", "2024-01-03T00:00:00Z"),
				sessionEntry("beta", "Beta", "2024-01-02T00:00:00Z"),
			] });
			await complete.promise;

			const rendered = picker.screen();
			expect(rendered).not.toContain("Alpha");
			expect(rendered).toContain("Beta");
		} finally {
			picker.term.dispose();
		}
	});

	it("keeps renamed titles searchable through cached regex rows and a stale complete scan", async () => {
		const alpha = sessionEntry("alpha", "Old title", "2024-01-03T00:00:00Z");
		const scanned = { ...alpha };
		expect(rankSessionSearchMatches([scanned], "/Old title/")).toEqual([scanned]);
		expect(rankSessionSearchMatches([scanned], "Old title")).toEqual([scanned]);
		const complete = Promise.withResolvers<SessionListingResult>();
		const renamed = Promise.withResolvers<string>();
		const picker = mountSessionSelector({
			sessions: [alpha], completeSessions: complete.promise,
			onRename: async (_session, title) => { renamed.resolve(title); return title; },
		});
		try {
			picker.term.type("//Old title/");
			picker.press("enter");
			expect(picker.screen()).toContain("Old title");
			picker.press("f2");
			picker.screen();
			picker.press("ctrl+u");
			picker.term.type("New title");
			picker.press("enter");
			await Promise.resolve();
			expect(picker.screen()).not.toContain("Rename Session");
			expect(await renamed.promise).toBe("New title");
			await Promise.resolve();
			picker.press("/", "ctrl+u", "enter");
			expect(picker.screen()).not.toContain("Old title");
			complete.resolve({ sessions: [scanned] });
			await complete.promise;
			expect(picker.screen()).toContain("New title");
			picker.term.type("//New title/");
			picker.press("enter");
			expect(picker.picked).toEqual([]);
			expect(picker.enter()).toMatchObject({ id: "alpha", title: "New title" });
		} finally { picker.term.dispose(); }
	});
});
