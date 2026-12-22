import { expect, test } from "bun:test";
import { parseStatusPrediction, type StatusPrediction } from "../../../src/modes/interactive/status-prediction";

test("startup accepts configured provider windows and rejects damaged segment ids", () => {
	const facts = { usingSubscription: false, autoCompact: true, context: { tokens: 0, window: 100, percent: null } };
	const settings: StatusPrediction["settings"] = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: ["usage:anthropic:7d:fable"],
	};
	expect(parseStatusPrediction({ facts, settings })).toEqual({ facts, settings });
	for (const id of ["usage::7d", "usage:anthropic:7d:", 3, null]) {
		expect(parseStatusPrediction({ facts, settings: { ...settings, leftSegments: [id] } })).toBeUndefined();
	}
});
