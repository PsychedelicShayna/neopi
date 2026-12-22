import { describe, expect, it } from "bun:test";
import { losslessView } from "../../src/spotlight/shape/compact";

const NOTE =
	"[the command's own output stops mid-value here (cut by the command, not by this display); the incomplete rest follows exactly as printed:]";

describe("salvaging pretty JSON the command cut mid-value", () => {
	it("closes after the last nested value that parses, keeping quoted brackets out of the closers", () => {
		const items = Array.from({ length: 16 }, (_, index) => `    ${index},`);
		const rest = ['  "b": {', '    "c": oops,', '    "d": 1', "  },", '  "e": "cut'];
		const output = [
			"{",
			'  "a": [',
			'    "br[ace \\" {",',
			'    "trailing backslash \\\\",',
			...items,
			"    99",
			"  ],",
			...rest,
		].join("\n");

		const lines = losslessView(output).split("\n");
		const note = lines.indexOf(NOTE);

		// The later closer's prefix holds `oops`, so the cut falls back to the array's closer, and the
		// unparsed remainder stays exactly as printed.
		expect(note).toBeGreaterThan(0);
		expect(lines.slice(note + 1)).toEqual(rest);
	});
});
