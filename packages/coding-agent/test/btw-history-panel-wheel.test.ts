import { beforeAll, describe, expect, it, vi } from "bun:test";
import { jsx, type KeyEvent } from "@oh-my-pi/pi-tui";
import type { BtwHistoryRecord } from "../src/session/btw-history-model";
import { BtwHistoryPanel } from "../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../src/ui/overlays/panels/btw-history-panel-model";
import { initTheme } from "../src/ui/theme/service";
import "../src/ui/styles/panels/btw-history-panel";
import { mountLayer, type LayerTerminal } from "./helpers/layer-terminal";
beforeAll(() => {
	initTheme();
});
const HEIGHT = 24;
const WIDE = 120;
const NARROW = 80;
const ANSWER_ROWS = 40;

function makeRecord(id: string, topic: string): BtwHistoryRecord {
	return {
		id,
		leafId: `leaf-${id}`,
		question: topic,
		// List items keep one answer row per rendered line, so a scroll step is measurable.
		answer: Array.from({ length: ANSWER_ROWS }, (_, row) => `- row ${row} of ${topic}`).join("\n"),
		status: "complete",
		createdAt: 1,
		updatedAt: 2,
	};
}

function openPanel(columns: number, records: readonly BtwHistoryRecord[]) {
	const onFollowUp = vi.fn(async (_record: BtwHistoryRecord, _question: string) => true);
	const model = new BtwHistoryModel({
		records,
		onClose: vi.fn(),
		onCopy: vi.fn(),
		onCancel: vi.fn(),
		canFollowUp: () => true,
		onFollowUp,
		terminalRows: () => HEIGHT,
	});
	const terminal = mountLayer(
		() =>
			jsx("overlay", {
				size: "full",
				role: "omp.app.screen",
				onKey: (key: KeyEvent) => model.key(key),
				children: BtwHistoryPanel({ model }),
			}),
		{ columns, rows: HEIGHT, focusKind: "overlay" },
	);
	terminal.render();
	return {
		terminal,
		onFollowUp,
		dispose() {
			terminal.dispose();
			model.dispose();
		},
	};
}
/** The last answer row the reader shows, or -1 when it shows none. */
function lastShownRow(lines: readonly string[], topic: string): number {
	const pattern = new RegExp(`row (\\d+) of ${topic}`);
	let last = -1;
	for (const line of lines) {
		const match = pattern.exec(line);
		if (match) last = Number(match[1]);
	}
	return last;
}

/** One wheel notch: SGR button 64 scrolls up, 65 down; the report carries 1-based col/row. */
function wheel(terminal: LayerTerminal, direction: -1 | 1, col: number, row: number): void {
	terminal.handleInput(`\x1b[<${direction === 1 ? 65 : 64};${col};${row}M`);
}

describe("BtwHistoryPanel mouse wheel", () => {
	it("scrolls the answer under the pointer and back", () => {
		const { terminal, dispose } = openPanel(WIDE, [makeRecord("topic", "alpha")]);
		try {
			const before = lastShownRow(terminal.lines(), "alpha");
			expect(before).toBeGreaterThanOrEqual(0);

			// Body of a 120-column frame starts below the border and the pane labels.
			wheel(terminal, 1, WIDE - 4, 8);
			terminal.render();
			expect(lastShownRow(terminal.lines(), "alpha")).toBe(before + 3);

			wheel(terminal, -1, WIDE - 4, 8);
			terminal.render();
			expect(lastShownRow(terminal.lines(), "alpha")).toBe(before);
		} finally {
			dispose();
		}
	});

	it("moves the selection when the pointer is over the history list", () => {
		const { terminal, dispose } = openPanel(WIDE, [makeRecord("first", "alpha"), makeRecord("second", "beta")]);
		try {
			expect(terminal.lines().some(line => line.includes("row 0 of alpha"))).toBe(true);

			// Left pane: a notch selects the next topic and the reader follows it.
			wheel(terminal, 1, 4, 8);
			terminal.render();
			const lines = terminal.lines();
			expect(lines.some(line => line.includes("row 0 of beta"))).toBe(true);
			expect(lines.some(line => line.includes("row 0 of alpha"))).toBe(false);
		} finally {
			dispose();
		}
	});

	it("scrolls the single visible pane of a narrow frame", () => {
		const { terminal, dispose } = openPanel(NARROW, [makeRecord("topic", "alpha")]);
		try {
			const before = lastShownRow(terminal.lines(), "alpha");
			expect(before).toBeGreaterThanOrEqual(0);

			wheel(terminal, 1, NARROW / 2, 8);
			terminal.render();
			expect(lastShownRow(terminal.lines(), "alpha")).toBe(before + 3);
		} finally {
			dispose();
		}
	});

	it("keeps the topic shown by the reader as the compose target", () => {
		const { terminal, dispose, onFollowUp } = openPanel(WIDE, [
			makeRecord("first", "alpha"),
			makeRecord("second", "beta"),
		]);
		try {
			// Enter opens a follow-up for the selected topic (alpha).
			terminal.handleInput("\r");
			terminal.render();

			// A notch over the list must not move the reader to beta: Enter would
			// then submit the draft to alpha while the reader shows beta.
			wheel(terminal, 1, 4, 8);
			terminal.render();
			expect(terminal.lines().some(line => line.includes("of beta"))).toBe(false);

			for (const key of ["w", "h", "y", "\r"]) {
				terminal.handleInput(key);
				terminal.render();
			}
			expect(onFollowUp.mock.calls[0]?.[0]?.id).toBe("first");
			expect(onFollowUp.mock.calls[0]?.[1]).toBe("why");
		} finally {
			dispose();
		}
	});

	it("keeps the filter and footer outside the body while accepting its last visible row", () => {
		const { terminal, dispose } = openPanel(WIDE, [makeRecord("topic", "alpha")]);
		try {
			const before = terminal.lines();
			const firstBodyRow = before.findIndex(line => line.includes("alpha"));
			expect(firstBodyRow).toBeGreaterThan(0);
			wheel(terminal, 1, WIDE - 4, firstBodyRow);
			terminal.render();
			expect(terminal.lines()).toEqual(before);

			const lastBodyRow = before.findLastIndex(line => /row \d+ of alpha/.test(line));
			wheel(terminal, 1, WIDE - 4, lastBodyRow + 1);
			terminal.render();
			expect(lastShownRow(terminal.lines(), "alpha")).toBe(lastShownRow(before, "alpha") + 3);

			const scrolled = terminal.lines();
			// Action row and bottom border sit below the body; the top border above it.
			wheel(terminal, 1, WIDE - 4, HEIGHT - 1);
			wheel(terminal, 1, WIDE - 4, HEIGHT);
			wheel(terminal, 1, WIDE - 4, 1);
			terminal.render();
			expect(terminal.lines()).toEqual(scrolled);
		} finally {
			dispose();
		}
	});
});
