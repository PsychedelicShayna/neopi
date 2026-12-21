import { describe, expect, it, vi } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { OutputSink } from "../src/tools/streaming-output";
import { ExecRun, ExecRunBlock } from "../src/ui/transcript/exec-run";
import "../src/ui/styles/transcript/exec-run";
import { replaceSixelSequences } from "../src/utils/sixel-passthrough";

const ESC = "\x1b";
const ST = `${ESC}\\`;
const label = "[image omitted while docked]";
const start = `${ESC}Pq#1;2;100;0;0#1`;
const picture = `${start}~~~${ST}`;
const bash = (recoverSixel = false) => new ExecRun({ kind: "bash", source: "printf picture", recoverSixel });
function view(run: ExecRun) {
	const node = createRoot(() => ExecRunBlock({ run }));
	if (!isUiNode(node)) throw Error("missing run block");
	const env = corpusEnvironment("dark");
	return {
		paint: () => plainRows([...paintNode(env, node, 120).rows]).join("\n"),
		native: () => JSON.stringify(describeTree(node, env)),
	};
}
async function recovered(run: ExecRun, width: number) {
	for (let i = 0; i < 200 && !run.recovered().length; i++) await Bun.sleep(5);
	expect(run.recovered()).toHaveLength(1);
	const image = run.recovered()[0]!;
	expect(image.mimeType).toBe("image/png");
	expect(await new Bun.Image(Buffer.from(image.data, "base64")).metadata()).toMatchObject({ width });
}

describe("Bash SIXEL output", () => {
	it("paints both recovered pictures around intervening text and docks them in place", async () => {
		const driver = createTerminalDriver(
			memoryTerminal({ columns: 120, rows: 40, env: { PI_FORCE_IMAGE_PROTOCOL: "sixel" } }).options,
		);
		await driver.start();
		try {
			expect(driver.capabilities.images).toBe("sixel");
			const run = bash(true);
			run.setComplete(0, false, {
				output: ["\x1b[31mbefore\x1b[0m" + picture + "after", "between", picture].join("\n"),
			});
			for (let i = 0; i < 200 && run.recovered().length !== 2; i++) await Bun.sleep(5);
			expect(run.recovered()).toHaveLength(2);
			const node = createRoot(() => ExecRunBlock({ run }));
			if (!isUiNode(node)) throw Error("missing run block");
			const images = driverImages(driver.images, () => driver.capabilities);
			const paint = (textOnly = false) =>
				paintNode(staticEnvironment(loadThemeSync("dark"), { images: { ...images, textOnly } }), node, 120).rows;
			paint();
			await driver.images.whenEncoded();
			const rows = paint();
			const graphics = rows.flatMap((row, i) => (row.includes("\x1bP") ? [i] : []));
			expect(graphics).toHaveLength(2);
			const middle = rows.findIndex(row => row.includes("between"));
			expect(graphics[0]!).toBeLessThan(middle);
			expect(graphics[1]!).toBeGreaterThan(middle);
			const docked = plainRows([...paint(true)])
				.map(row => row.trim())
				.filter(row => row.includes("image") || row.includes("between"));
			expect(docked).toEqual([`before${label}after`, "between", label]);
		} finally {
			await driver.stop();
		}
	});
	it("recovers graphics without sending raw terminal controls to the native surface", async () => {
		const run = bash(true);
		run.appendOutput(picture);
		run.setComplete(0, false);
		await recovered(run, 3);
		expect(run.lines()).toEqual(["[SIXEL image]"]);
		const wire = view(run).native();
		expect(wire).toContain("[SIXEL image]");
		expect(wire).not.toContain("#1;2;100");
	});
	it("does not truncate long SIXEL payload lines", async () => {
		const run = bash(true);
		run.appendOutput(start + "~".repeat(5000) + ST);
		run.setComplete(0, false);
		await recovered(run, 5000);
		expect(run.lines().join("")).not.toContain("visible columns omitted");
	});
	it.each([0, 120])("keeps wide continuation rows split across chunks after %i preceding rows", async rows => {
		const run = bash(true);
		run.appendOutput(start + "\n" + "#1~~~~-\n".repeat(rows));
		run.appendOutput("#1" + "~".repeat(5000) + "-\n#0????" + ST + "after");
		run.setComplete(0, false);
		expect(run.lines()).toEqual(["[SIXEL image]after"]);
		await recovered(run, 5000);
	});
	it("still truncates long non-SIXEL lines", () => {
		const run = bash(true);
		run.appendOutput("x".repeat(5000));
		run.setComplete(0, false);
		expect(run.lines()[0]).toContain("1000 visible columns omitted");
		expect(run.lines()[0]).not.toContain("\x1bPq");
	});
	it.each([ST, "\x9c", "\x07"])("retains following text after a split SIXEL terminator %j", end => {
		const run = bash();
		for (const c of `before${start}~~~${end}after\nnext line`) run.appendOutput(c);
		run.setComplete(0, false);
		expect(run.lines()).toEqual([`before${label}after`, "next line"]);
		expect(run.recovered()).toEqual([]);
	});
	it("terminates discarded SIXEL with BEL without treating BEL as Kitty ST", () => {
		for (const [intro, expected] of [
			["\x1bPq", `${label}after`],
			["\x1b_G", ""],
		] as const) {
			const run = bash();
			run.appendOutput(intro);
			for (let i = 0; i < 8200; i++) run.appendOutput("~");
			run.appendOutput("\x07after" + (intro === "\x1b_G" ? ST : "") + "tail");
			expect(run.lines()).toEqual([expected + "tail"]);
		}
	});
	it("keeps the omitted-image label of a payload taller than the collapsed preview", () => {
		const run = bash();
		run.appendOutput([start, ...Array(38).fill("#1~~~~-"), "#0????" + ST].join("\n"));
		run.setComplete(0, false);
		const text = view(run).paint();
		expect(text).toContain(label);
		expect(text).not.toContain("~~~~");
	});
	it("replaces only the SIXEL bytes, labelling every span", () => {
		const lines = [`before${picture}after`, picture, picture, start, "#1~~~~-", "#0????" + ST + "tail"];
		expect(replaceSixelSequences(lines, label)).toEqual([`before${label}after`, label, label, label, "", "tail"]);
		const run = bash();
		run.setComplete(0, false, { output: lines.join("\n") });
		expect(run.lines()).toEqual([`before${label}after`, label, label, `${label}tail`]);
	});
	it("labels a continued payload whose first retained row is blank", () => {
		expect(replaceSixelSequences(["", "#1~~~~-", "#0????" + ST, "after"], label, true)).toEqual([
			label,
			"",
			"",
			"after",
		]);
		expect(replaceSixelSequences(["", ""], label, true)).toEqual([label, ""]);
	});
	it("keeps text and each docked label separate across consecutive pictures", () => {
		const payload = [start, "#1~~~~-", "#1@@@@-", "#0????" + ST];
		const lines = [...payload, "between", ...payload];
		expect(replaceSixelSequences(lines, label)).toEqual([label, "", "", "", "between", label, "", "", ""]);
		const run = bash();
		run.appendOutput(lines.join("\n"));
		run.setComplete(0, false);
		expect(run.lines()).toEqual([label, "between", label]);
		const output = view(run).paint();
		expect(output.split(label)).toHaveLength(3);
		expect(output).not.toContain("\x1bP");
		expect(output).not.toContain("~~~~");
	});
});
describe("Bash execution streaming and fold", () => {
	it("caps stored lines during streaming", () => {
		const run = bash();
		run.appendOutput(Array.from({ length: 500 }, (_, i) => `line${i}`).join("\n"));
		expect(run.lines()).toEqual(Array.from({ length: 100 }, (_, i) => `line${400 + i}`));
	});
	it("throttles rapid chunks at the output sink without losing the tail", async () => {
		vi.useFakeTimers();
		try {
			const run = bash();
			const sink = new OutputSink({ onChunk: chunk => run.appendOutput(chunk), chunkThrottleMs: 50 });
			for (let i = 0; i < 100; i++) sink.push(`chunk${i}\n`);
			expect(run.lines()).toContain("chunk0");
			expect(run.lines()).not.toContain("chunk99");
			vi.advanceTimersByTime(50);
			expect(run.lines()).toContain("chunk99");
			sink.push("after_gate\n");
			await sink.dump();
			expect(run.lines()).toContain("after_gate");
		} finally {
			vi.useRealTimers();
		}
	});
	it("setComplete replaces streaming output with final output", () => {
		const run = bash();
		run.appendOutput("streaming_line\n");
		run.setComplete(0, false, { output: "final_line_1\nfinal_line_2" });
		expect(run.lines()).toEqual(["final_line_1", "final_line_2"]);
	});
	it("advertises hidden lines, drops the footer on expand and restores it on collapse", () => {
		const run = bash();
		run.setComplete(0, false, { output: Array.from({ length: 27 }, (_, i) => `entry${i}`).join("\n") });
		const { paint } = view(run);
		const collapsed = paint();
		expect(collapsed).toContain("7 more lines");
		expect(collapsed).not.toContain("entry0");
		run.setExpanded(true);
		const expanded = paint();
		expect(expanded).not.toContain("more lines");
		expect(expanded).toContain("entry0");
		expect(expanded).toContain("entry26");
		run.setExpanded(false);
		expect(paint()).toBe(collapsed);
	});
});
