import { describe, expect, it } from "bun:test";
import { nativeWidget, paintedWidget, theme, type WidgetContext } from "./widget-render";

function context(phase: NonNullable<WidgetContext["live"]>["phase"]): WidgetContext {
	return {
		live: { phase, destination: "primary" },
		liveLevels: { mic: 2, output: 4 },
		options: { liveMeter: { template: "{output} | {{in}} {mic}" } },
	} as WidgetContext;
}

describe("live audio meter", () => {
	it("inserts independently colored audio bars into the configured template", () => {
		const ctx = context("listening");
		const ascii = theme.symbols.preset === "ascii";
		const filled = ascii ? "#" : "▮";
		const empty = ascii ? "." : "▯";
		const expected = `${filled.repeat(4)}${empty.repeat(2)} | {in} ${filled.repeat(2)}${empty.repeat(4)}`;
		const native = nativeWidget("live_meter", ctx)?.spans;
		expect(native?.filter(part => part.s?.startsWith("liveMeter")).map(part => part.s)).toEqual([
			"liveMeterOutput",
			"liveMeterMic",
		]);
		expect(native?.map(part => part.t).join("")).toBe(expected);
		expect(Bun.stripANSI(paintedWidget("live_meter", ctx).content)).toBe(expected);
	});

	it("clears the microphone when muted and hides the meter when disconnected", () => {
		const spans = nativeWidget("live_meter", context("muted"))?.spans;
		expect(spans?.some(part => part.s === "liveMeterMic")).toBe(false);
		expect(spans?.some(part => part.s === "liveMeterOutput")).toBe(true);
		expect(nativeWidget("live_meter", context("disconnected"))).toBeNull();
	});
});
