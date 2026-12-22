import { describe, expect, it } from "bun:test";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

function sessions(count: number) {
	return Array.from({ length: count }, (_, i) => sessionEntry("id-" + i, "SESSION_" + i, "2024-01-02T00:00:00Z"));
}

describe("session selector scrollbar", () => {
	it("renders the ScrollView thumb when sessions overflow the viewport", () => {
		const picker = mountSessionSelector({ sessions: sessions(50) }, { columns: 80, rows: 30 });
		try {
			const out = picker.screen();
			expect(out).toContain("█");
			expect(out).not.toContain("(1/50)");
		} finally {
			picker.term.dispose();
		}
	});

	it("omits the scrollbar when every session fits", () => {
		const picker = mountSessionSelector({ sessions: sessions(2) }, { columns: 80, rows: 40 });
		try {
			const out = picker.screen();
			expect(out).toContain("SESSION_1");
			expect(out).not.toContain("█");
		} finally {
			picker.term.dispose();
		}
	});
});
