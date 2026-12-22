import { afterEach, describe, expect, it } from "bun:test";
import { KITTY_PLACEHOLDER } from "@oh-my-pi/pi-tui/kitty-graphics";
import { compositeLineAt } from "@oh-my-pi/pi-tui/render/composite";
import { ImageProtocol, TERMINAL } from "@oh-my-pi/pi-tui/terminal-capabilities";
import { visibleWidth } from "@oh-my-pi/pi-tui/utils";

const terminal = TERMINAL as unknown as { imageProtocol: ImageProtocol | null };
const originalProtocol = TERMINAL.imageProtocol;
const RESET = "\x1b[0m";

/** A Kitty Unicode-placeholder image row of `cells` cells. */
function placeholderRow(cells: number): string {
	return `\x1b[38;5;7m${`${KITTY_PLACEHOLDER}\u0305\u0305`.repeat(cells)}\x1b[39m`;
}

describe("compositeLineAt", () => {
	afterEach(() => {
		terminal.imageProtocol = originalProtocol;
	});

	it("pads an overlay row onto an empty base to the full width, cutting a boundary wide glyph", () => {
		expect(compositeLineAt("", "a中b", 0, 2, 5)).toBe(`${RESET}a ${RESET}   `);
		expect(compositeLineAt("", "abc", 0, 3, 3)).toBe(`${RESET}abc${RESET}`);
	});

	it("cuts an overwide full-width placeholder image row to the terminal width", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const row = placeholderRow(12);
		const fitted = compositeLineAt("", row, 0, 6, 6);
		expect(visibleWidth(fitted)).toBeLessThanOrEqual(6);
		expect(TERMINAL.isImageLine(fitted)).toBe(true);
	});

	it("passes a full-width image row that fits through unchanged", () => {
		terminal.imageProtocol = ImageProtocol.Kitty;
		const row = placeholderRow(3);
		expect(visibleWidth(row)).toBeLessThanOrEqual(6);
		expect(compositeLineAt("base", row, 0, 6, 6)).toBe(row);
	});
});
