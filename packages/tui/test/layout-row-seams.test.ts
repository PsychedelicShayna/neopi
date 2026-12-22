import { describe, expect, it } from "bun:test";
import { Row } from "@oh-my-pi/pi-tui/components/layout/row";
import {
	resetHangulCompatibilityJamoWidthForTests,
	setHangulCompatibilityJamoWidth,
	visibleWidth,
} from "@oh-my-pi/pi-tui/utils";

describe("Row width budget", () => {
	it("keeps a suffix that would merge into the last slot's glyph apart from it", () => {
		// "❤" + VS16 is one wide emoji, so a row joined without the pad would be
		// a different glyph than the fitted slot drew.
		const row = new Row({ children: [{ content: () => ["❤"], width: 1 }], suffix: "\uFE0F" });
		expect(row.render(2)).toEqual(["❤ \uFE0F"]);
	});

	it("fits the joined row when graphemes merge across slot seams", () => {
		for (const [left, right] of [
			["❤", "\uFE0F tail"],
			["👍", "\u{1F3FD} tail"],
			["👨\u200d", "👩 tail"],
			["1", "\u20E3 tail"],
		]) {
			const row = new Row({
				children: [
					{ content: () => [left!], width: visibleWidth(left!) },
					{ content: () => [right!], grow: 1 },
				],
			});
			for (const line of row.render(8)) expect(visibleWidth(line)).toBe(8);
		}
	});

	it("clips horizontal padding that exceeds its slot", () => {
		// Both insets outgrow the one-cell slot, so the child itself gets no width.
		const row = new Row({ children: [{ content: () => ["x"], padding: { left: 1, right: 1 } }], height: 1 });
		expect(row.render(1).map(visibleWidth)).toEqual([1]);
	});

	it("renders a changed pane exactly as a fresh row while reusing unchanged lines", () => {
		const side = () => ["static ❤", "side ✓"];
		const rowOf = (left: () => readonly string[]) =>
			new Row({
				children: [
					{ content: left, grow: 2, align: "end" },
					{ content: side, grow: 1 },
				],
				gap: " │ ",
				height: 4,
			});
		const frames = [["one"], ["one", "two"], ["one", "two changed"], ["uno", "two changed", "three"]];
		let left: readonly string[] = [];
		const live = rowOf(() => left);
		for (const frame of frames) {
			left = frame;
			expect(live.render(24)).toEqual(rowOf(() => frame).render(24));
		}
	});

	it("re-measures reused lines when the width configuration changes", () => {
		try {
			setHangulCompatibilityJamoWidth(1);
			// A fresh child array each render bypasses the whole-row memo, so only
			// per-line reuse could hand back the narrow-jamo layout.
			const row = new Row({ children: [{ content: () => ["ㄱ"], grow: 1 }] });
			expect(row.render(2)).toEqual(["ㄱ "]);
			setHangulCompatibilityJamoWidth(2);
			expect(row.render(2)).toEqual(new Row({ children: [{ content: () => ["ㄱ"], grow: 1 }] }).render(2));
			expect(row.render(2).map(visibleWidth)).toEqual([2]);
		} finally {
			resetHangulCompatibilityJamoWidthForTests();
		}
	});
});
