import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { RunTrace } from "@oh-my-pi/pi-natives";
import { TerminalGraphicsDecoder } from "../src/utils/terminal-graphics";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { createRoot, createSurface, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { paintNode, releasePaintCache } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText, spillUrl } from "@oh-my-pi/pi-utils";
import { defaultShellVizPreferences, readShellPresentation } from "../src/tools/shell-viz";
import { formatBackgroundNotice } from "../src/tools/details/bash";
import { ToolCall, ToolBlock, type ToolCallResult } from "../src/ui/transcript/tool-block";
import { bashPresenter } from "../src/ui/tools/bash";
import { previewWindowRows } from "../src/utils/render-utils";
import "../src/ui/styles/tools";

const uiTheme = loadThemeSync("dark");
interface RenderOptions {
	expanded: boolean;
	isPartial: boolean;
	renderContext?: Record<string, unknown>;
	shellPresentation?: unknown;
	viewportRows?: () => number;
	images?: ReturnType<typeof driverImages>;
}
const disposers: (() => void)[] = [];
afterEach(() => {
	for (const dispose of disposers.splice(0)) dispose();
});
function mount(args: unknown, options: RenderOptions, result?: ToolCallResult) {
	return createRoot(dispose => {
		disposers.push(dispose);
		const call = new ToolCall({
			id: "bash1",
			name: "bash",
			args,
			presenter: bashPresenter,
			shellVisualization: false,
		});
		call.setExpanded(options.expanded);
		call.setRenderContext({ ...options.renderContext, shellPresentation: options.shellPresentation });
		if (result) {
			call.setExecutionStarted();
			call.updateResult(result, options.isPartial);
		} else if (!options.isPartial) call.setArgsComplete();
		const node = ToolBlock({ call });
		if (!isUiNode(node)) throw Error("missing Bash block");
		const env = {
			...corpusEnvironment("dark"),
			...(options.viewportRows && { viewportRows: options.viewportRows }),
			images: options.images,
		};
		return {
			call,
			render: (width: number) => paintNode(env, node, width).rows,
			native: () => JSON.stringify(describeTree(node, env)),
			invalidate: () => releasePaintCache(node),
		};
	});
}
function mountResult(result: ToolCallResult, options: RenderOptions, args: unknown) {
	return mount(args, options, result);
}
describe("Bash tool presentation", () => {
	it("shows rendered env assignments in the command preview", async () => {
		const component = mount(
			{ command: "printf '%s' \"$MERMAID\"", env: { MERMAID: 'line "one"\ntwo' } },
			{ expanded: false, isPartial: false },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain('MERMAID="line \\"one\\"\\ntwo"');
		expect(rendered).toContain("printf '%s' \"$MERMAID\"");
	});

	it("stringifies malformed env values in the command preview", async () => {
		const component = mount(
			{ command: 'echo "$DEBUG"', env: { DEBUG: true } },
			{ expanded: false, isPartial: false },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain('DEBUG="true"');
		expect(rendered).toContain('echo "$DEBUG"');
	});

	it("rebuilds the env prefix over a command highlighted by an earlier rebuild", () => {
		const component = mount({ command: "echo $MODE", env: { MODE: "one" } }, { expanded: false, isPartial: true });
		const text = () => sanitizeText(component.render(120).join("\n"));
		expect(text()).toContain('MODE="one"');
		component.call.updateArgs({ command: "echo $MODE", env: { MODE: "two" } });
		expect(text()).toContain('MODE="two"');
		expect(text()).not.toContain('MODE="one"');
		component.call.updateArgs({ command: "echo $MODE", env: { MODE: "three" } });
		component.call.setExecutionStarted();
		component.call.updateResult({ content: [{ type: "text", text: "two" }] }, false);
		expect(text()).toContain('MODE="three"');
	});
	it("shows partial env assignments while tool args are still streaming", async () => {
		const component = mount(
			{
				command: "printf '%s' \"$MERMAID\"",
				__partialJson: '{"command":"printf \'%s\' "$MERMAID"","env":{"MERMAID":"line 1\\nline 2',
			},
			{ expanded: false, isPartial: true },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain('MERMAID="line 1\\nline 2"');
		expect(rendered).toContain("printf '%s' \"$MERMAID\"");
	});

	it("reads streamed env assignments only from inside the env object", async () => {
		const component = mount(
			{ command: "ls", __partialJson: '{"env":{"A":"1","B":"two"},"command":"ls' },
			{ expanded: false, isPartial: true },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain('A="1" B="two"');
		expect(rendered).not.toContain("command=");
	});

	it("sanitizes command tabs and shortens home cwd in previews", async () => {
		const component = mount(
			{
				command: "printf\t'%s'",
				cwd: path.join(os.homedir(), "projects", "demo"),
			},
			{ expanded: false, isPartial: false },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain("~/projects/demo");
		expect(rendered).not.toContain(os.homedir());
		expect(rendered).not.toContain("\t");
	});

	it("renders the pending call as a bordered block with the command in the body", async () => {
		const component = mount({ command: "sleep 30" }, { expanded: false, isPartial: true });
		const lines = Bun.stripANSI(component.render(60).join("\n")).split("\n");
		// A block frames the command: a header bar, the command row, and a bottom border.
		expect(lines.length).toBeGreaterThanOrEqual(3);
		const header = lines[0]!;
		const body = lines.slice(1, -1).join("\n");
		// Bash commands already carry a `$` prompt in the body, so the frame header
		// stays a plain rule instead of repeating "Bash" in the title bar.
		expect(header).not.toContain("Bash");
		expect(header).not.toContain("sleep 30");
		expect(body).toContain("$ sleep 30");
	});

	it("shows the effective timeout from result details when it differs from call args", async () => {
		const component = mountResult(
			{ content: [{ type: "text", text: "" }], details: { timeoutSeconds: 120 }, isError: false },
			{ expanded: false, isPartial: false, renderContext: { timeout: 1200 } },
			{ command: "python3 scripts/edit-benchmark.py", timeout: 1200 },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain(`${uiTheme.symbols.symbol("status.pending")} 2m`);
		expect(rendered).not.toContain(`${uiTheme.symbols.symbol("status.pending")} 20m`);
	});

	it("renders wall time alongside the timeout label and strips the textual notice", async () => {
		const component = mountResult(
			{
				content: [{ type: "text", text: "hello\n\nWall time: 1.23 seconds" }],
				details: { timeoutSeconds: 5, wallTimeMs: 1230 },
				isError: false,
			},
			{ expanded: false, isPartial: false },
			{ command: "echo hi" },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.time")} 1.2s/5.0s`);
		// Notice text must not appear in the output region — the styled label is the
		// only place wall time is shown so users don't read it twice.
		expect(rendered).not.toContain("Wall time: 1.23 seconds");
	});

	it("strips only the generated subsecond footer from older results with identical stdout", () => {
		const result = {
			content: [{ type: "text", text: "Wall time: 0.02 seconds\n\nWall time: 0.02 seconds" }],
			details: { wallTimeMs: 20 },
		};
		for (const expanded of [false, true]) {
			const options = { expanded, isPartial: false };
			const args = { command: "benchmark" };
			const component = mountResult(result, options, args);
			const rendered = sanitizeText(component.render(120).join("\n"));
			expect(rendered.match(/Wall time: 0\.02 seconds/gu)).toHaveLength(1);
			expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.time")} 20ms`);
			expect(component.native()).toContain('"text":"Wall time: 0.02 seconds"');
		}
	});

	it("shows a supervised service's readiness and output without a command timeout", async () => {
		const component = mountResult(
			{
				content: [{ type: "text", text: "web: ready pid=42 ready\nREADY\nlistening" }],
				details: { service: { name: "web", state: "ready", ready: true, timedOut: false, pid: 42 } },
				isError: false,
			},
			{ expanded: false, isPartial: false },
			{ command: "bun run dev", name: "web", ready: { log: "READY" } },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.server")} web`);
		expect(rendered).toContain(`${uiTheme.symbols.symbol("status.success")} ready`);
		expect(rendered).toContain(`${uiTheme.symbols.symbol("status.success")} ready`);
		expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.pid")}42`);
		expect(rendered).toContain("listening");
		expect(rendered).not.toContain(uiTheme.symbols.symbol("status.pending"));
	});

	it("renders a backgrounded job as a static footer notice, with or without a stated deadline", async () => {
		for (const [label, notice] of [
			// Persisted by older versions, before the notice stated a deadline.
			[
				"no deadline stated",
				"Backgrounded as job bash-42; its output is injected into the conversation as a follow-up the moment it finishes.",
			],
			["deadline", formatBackgroundNotice("bash-42", 300)],
			["deadline disabled", formatBackgroundNotice("bash-42", undefined)],
		] as const) {
			const component = mountResult(
				{
					content: [{ type: "text", text: `started\n\n${notice}` }],
					details: {
						timeoutSeconds: 300,
						async: { state: "running", jobId: "bash-42", type: "bash" },
					},
					isError: false,
				},
				{ expanded: false, isPartial: false },
				{ command: "sleep 30" },
			);
			const rendered = sanitizeText(component.render(120).join("\n"));
			expect(rendered, label).toContain("started");
			expect(rendered, label).toContain(`${uiTheme.symbols.symbol("icon.job")} bash-42`);
			// Shared by every notice form, so a row whose notice is not stripped fails here.
			expect(rendered, label).not.toContain("injected into the conversation");
			expect(rendered, label).not.toContain("Do NOT poll");
			expect(rendered, label).not.toContain("deadline");
		}
	});

	it("folds raw output artifact notices into the status footer", async () => {
		const component = mountResult(
			{
				content: [{ type: "text", text: "filtered\n[raw output: local://13.log]\n\nWall time: 0.08 seconds" }],
				details: { timeoutSeconds: 300, wallTimeMs: 80 },
				isError: false,
			},
			{ expanded: false, isPartial: false },
			{ command: "bun run check:types" },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain("filtered");
		expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.time")} 80ms/5m`);
		// The footer notice leaves the body; its URL shows once, in the status line.
		expect(rendered).not.toContain("[raw output:");
		expect(rendered.split(spillUrl(13))).toHaveLength(2);
	});
	it("renders the exit status in the footer and strips the textual exit notice for failed commands", async () => {
		const component = mountResult(
			{
				content: [{ type: "text", text: "boom\n\nWall time: 0.02 seconds\n\nCommand exited with code 1" }],
				details: { timeoutSeconds: 300, wallTimeMs: 20, exitCode: 1 },
				isError: true,
			},
			{ expanded: false, isPartial: false },
			{ command: "false" },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		// The footer carries the styled stats including the non-zero exit status.
		expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.time")} 20ms/5m`);
		expect(rendered).toContain(`${uiTheme.symbols.symbol("status.error")} 1`);
		// Both the exit-code and wall-time notices are folded into the footer, not
		// echoed verbatim in the output region.
		expect(rendered).not.toContain("Command exited with code 1");
		expect(rendered).not.toContain("Wall time: 0.02 seconds");
		// The command's own output still shows.
		expect(rendered).toContain("boom");
	});

	it("renders a timed-out command with a warning border instead of an error border", async () => {
		const component = mountResult(
			{
				content: [{ type: "text", text: "[Command timed out after 1 seconds]\n" }],
				details: { timeoutSeconds: 1, timedOut: true },
				isError: true,
			},
			{ expanded: false, isPartial: false },
			{ command: "sleep 3", timeout: 1 },
		);
		const rendered = component.render(120).join("\n");
		const warningAnsi = uiTheme.fg("warning", "").replace("\x1b[39m", "");
		const errorAnsi = uiTheme.fg("error", "").replace("\x1b[39m", "");

		expect(rendered).toContain(warningAnsi);
		expect(rendered).not.toContain(errorAnsi);
	});

	it("omits the status footer for a successful command", async () => {
		const component = mountResult(
			{
				content: [{ type: "text", text: "ok\n\nWall time: 0.02 seconds" }],
				details: { timeoutSeconds: 300, wallTimeMs: 20 },
				isError: false,
			},
			{ expanded: false, isPartial: false },
			{ command: "true" },
		);
		const rendered = sanitizeText(component.render(120).join("\n"));
		expect(rendered).toContain(`${uiTheme.symbols.symbol("icon.time")} 20ms/5m`);
		expect(rendered).not.toContain(uiTheme.symbols.symbol("status.error"));
	});

	it("paints one unstyled SIXEL picture outside the one-line text preview", async () => {
		const driver = createTerminalDriver(
			memoryTerminal({ columns: 80, rows: 30, env: { PI_FORCE_IMAGE_PROTOCOL: "sixel" } }).options,
		);
		await driver.start();
		try {
			const decoder = new TerminalGraphicsDecoder();
			const output = decoder.push('line one\n\x1bP1;1q"1;1;3;6#1;2;100;0;0#1!3~\x1b\\\nline two') + decoder.finish();
			const images = await decoder.images();
			expect(images).toHaveLength(1);
			const component = mountResult(
				{ content: [{ type: "text", text: output }, ...images] },
				{
					expanded: false,
					isPartial: false,
					renderContext: { output, expanded: false, previewLines: 1 },
					images: driverImages(driver.images, () => driver.capabilities),
				},
				{ command: "echo sixel" },
			);
			component.render(80);
			await driver.images.whenEncoded();
			const lines = component.render(80);
			const frames = lines.filter(line => line.includes("\x1bP"));
			expect(frames).toHaveLength(1);
			expect(frames[0]).not.toContain("\x1b[38;");
			expect(lines.join("\n")).toContain("line two");
			expect(lines.join("\n")).not.toContain("line one");
		} finally {
			await driver.stop();
		}
	});
	it("keeps a streaming result in the viewport across height changes without committing its tail twice", async () => {
		const memory = memoryTerminal({ columns: 120, rows: 24 });
		const driver = createTerminalDriver(memory.options);
		await driver.start();
		const present = spyOn(driver, "present");
		const call = new ToolCall({
			id: "live",
			name: "bash",
			args: { command: "run" },
			presenter: bashPresenter,
			shellVisualization: false,
		});
		call.setExecutionStarted();
		const result = {
			content: [{ type: "text" as const, text: Array.from({ length: 10 }, (_, i) => "output_" + i).join("\n") }],
		};
		call.updateResult(result, true);
		const surface = createSurface(() => ({ main: ToolBlock({ call }) }));
		const backend = new TermBackend({ surface, driver, theme: () => uiTheme });
		const frame = () => sanitizeText(present.mock.calls.at(-1)![0].viewport.join("\n"));
		try {
			backend.start();
			expect(frame()).toContain("output_4");
			expect(frame()).not.toContain("output_3");
			memory.resize(120, 45);
			backend.renderNow();
			expect(frame()).toContain("output_0");
			memory.resize(120, 24);
			backend.renderNow();
			expect(frame()).not.toContain("output_3");
			expect(frame()).toContain("output_9");
			expect(present.mock.calls.flatMap(([f]) => f.history?.rows ?? []).join("\n")).not.toContain("output_");
		} finally {
			backend.stop();
			surface.dispose();
			present.mockRestore();
			await driver.stop();
		}
	});
	it("recomputes the same collapsed block when only terminal height changes", () => {
		const viewportRows = signal(30);
		const command = Array.from({ length: 15 }, (_, i) => "echo step_" + i).join("\n");
		const block = mount({ command }, { expanded: false, isPartial: true, viewportRows });
		const read = () => sanitizeText(block.render(120).join("\n"));
		expect(read()).not.toContain("echo step_0");
		viewportRows.set(45);
		expect(read()).toContain("echo step_0");
		viewportRows.set(24);
		expect(read()).toContain("echo step_14");
		expect(read()).not.toContain("echo step_8");
	});
	it.each([false, true])("wraps a long argument at its actual nesting depth (multiline: %s)", multiline => {
		const pattern = "onnx|torch|ultralytics|opencv|numpy|espeak|sounddevice|piper|mediapipe|tflite|tf-|tensorflow";
		const command = `pip3 list 2>/dev/null | grep -i -E "${multiline ? "group\n" : ""}${pattern}"; sw_vers`;
		const shellPresentation = readShellPresentation(new RunTrace(command), defaultShellVizPreferences());
		const component = mount({ command }, { expanded: false, isPartial: true, shellPresentation });
		const block = component.render(77);
		expect(block[0]).toBe("");
		expect(block.at(-1)).toBe("");
		const rows = block.slice(1, -1).map(row => Bun.stripANSI(row));
		for (const row of rows) {
			expect(visibleWidth(row)).toBeLessThanOrEqual(77);
			expect(row).toMatch(/^[│╭╰].*[│╮╯]$/);
		}
		const inner = rows.slice(1, -1).map(row => row.slice(1, -1));
		expect(inner.filter(row => row.trim().length === 0)).toEqual([]);
		const indent = (row: string) => row.length - row.trimStart().length;
		const topLevel = indent(inner.find(row => row.includes("sw_vers"))!);
		const body = inner.filter(row => /onnx|tensorflow/.test(row));
		expect(body.join("").replace(/\s/g, "")).toContain(pattern);
		if (multiline) {
			expect(inner.some(row => row.includes("⟦regex ↓⟧"))).toBe(true);
			for (const row of body) expect(indent(row)).toBeGreaterThan(topLevel);
		} else {
			expect(inner.join("").replace(/\s/g, "")).toContain(`grep-i-E‹${pattern}›`);
			for (const row of body) expect(indent(row)).toBe(topLevel);
		}
	});

	it("keeps the interpreted command when a result lands before the run's first trace", () => {
		// An `async` call returns its background-start result before the trace poll ran once.

		const command = 'cd /elsewhere && for v in a b; do echo "$v" || break; done';
		const shellPresentation = readShellPresentation(new RunTrace(command), defaultShellVizPreferences());
		// Rows between the card's top border and the next divider (`Output`, or the bottom border).
		const commandPane = (rows: readonly string[]) => {
			const plain = rows.slice(1, -1).map(row => Bun.stripANSI(row));
			const end = plain.findIndex((row, index) => index > 0 && /^[├╰]/.test(row));
			return plain.slice(1, end);
		};
		const call = mount({ command }, { expanded: false, isPartial: true, shellPresentation });
		const result = mountResult(
			{
				content: [{ type: "text", text: "" }],
				details: { async: { state: "running", jobId: "bg_1", type: "bash" }, cwd: "/elsewhere" },
			},
			{ expanded: false, isPartial: false, shellPresentation },
			{ command },
		);
		const callPane = commandPane(call.render(90));
		expect(commandPane(result.render(90))).toEqual(callPane);
		expect(callPane.join("\n")).not.toContain("echo");
	});

	it("highlights every line of a multi-line bash command in renderResult", async () => {
		const command = 'for f in a b; do\n\techo "$f"\ndone';
		const component = mountResult(
			{ content: [{ type: "text", text: "" }], details: {}, isError: false },
			{ expanded: false, isPartial: false },
			{ command },
		);
		const rendered = component.render(120);
		const sanitized = rendered.map(line => sanitizeText(line));
		// Every command line must appear in the output, untruncated.
		const findLine = (needle: string) => sanitized.findIndex(line => line.includes(needle));
		const forLine = findLine("for f in a b; do");
		const echoLine = findLine('echo "$f"');
		const doneLine = findLine("done");
		expect(forLine).toBeGreaterThanOrEqual(0);
		expect(echoLine).toBeGreaterThanOrEqual(0);
		expect(doneLine).toBeGreaterThanOrEqual(0);
		// Each command line carries its own SGR run so terminals don't drop
		// styling after the first newline (the bug this fix addresses).
		for (const idx of [forLine, echoLine, doneLine]) {
			expect(rendered[idx]).toMatch(/\u001b\[38;(?:2|5);/);
		}
	});

	it("caches the framed lines across repeated render() calls with identical inputs (issue #2081)", async () => {
		// The bash result renderer is called per TUI repaint; with a long
		// transcript and a 50KB-tail output that's the hot path that pinned the
		// main thread in #2081. The eval renderer already caches by (width,
		// previewLines) — this test pins the same contract for bash so future
		// refactors don't silently drop the cache.
		// A non-trivial output so a missed cache hit would do real string work.
		const output = Array.from({ length: 200 }, (_, i) => `line ${i}: payload ${"x".repeat(20)}`).join("\n");
		const component = mountResult(
			{
				content: [{ type: "text", text: output }],
				details: { timeoutSeconds: 5, wallTimeMs: 12 },
				isError: false,
			},
			{ expanded: false, isPartial: false, renderContext: { output, expanded: false, previewLines: 8 } },
			{ command: "printf '%s' big" },
		);

		const first = component.render(120);
		const second = component.render(120);
		// Identical inputs → cache hit returns the very same array reference.
		expect(second).toBe(first);

		// Width change busts the cache; fresh array.
		const wider = component.render(160);
		expect(wider).not.toBe(first);

		// Original width hits the cache slot's current binding — proving the
		// cache key includes width and isn't a stale-single-slot bug.
		const sameAgain = component.render(120);
		expect(sameAgain).toBe(first); // JSX retains distinct cache entries per width.
		expect(sameAgain).not.toBe(wider);

		// Subsequent identical render reuses the freshly-cached 120 slot.
		const sameAgainCached = component.render(120);
		expect(sameAgainCached).toBe(sameAgain);

		// invalidate() clears the cache so the next render produces a brand-new array.
		component.invalidate();
		const postInvalidate = component.render(120);
		expect(postInvalidate).not.toBe(sameAgainCached);
	});

	it("renders the collapsed command as a viewport tail window in every state — no stream→final expansion", async () => {
		// The collapsed command is a tail window sized from the viewport: the end
		// (the live edge while args stream) stays visible behind an "earlier
		// lines" marker. The finalized collapsed block MUST render the identical
		// window — snapping the full command open on completion makes the block
		// jump. Only the expansion action (`expanded`) uncaps.
		const total = previewWindowRows() + 5;
		const command = Array.from({ length: total }, (_, i) => `echo step_${i}`).join("\n");
		const render = (opts: { expanded: boolean; isPartial: boolean }) => {
			const component = mountResult({ content: [{ type: "text", text: "" }], details: {}, isError: false }, opts, {
				command,
			});
			return sanitizeText(component.render(120).join("\n"));
		};

		for (const rendered of [
			render({ expanded: false, isPartial: true }),
			render({ expanded: false, isPartial: false }),
		]) {
			expect(rendered).toContain(`echo step_${total - 1}`);
			expect(rendered).toContain("earlier line");
			expect(rendered).not.toContain("echo step_0");
		}

		const expandedFinal = render({ expanded: true, isPartial: false });
		expect(expandedFinal).toContain("echo step_0");
		expect(expandedFinal).not.toContain("earlier line");
	});

	it("shows a minimizer filter label as one sanitized, width-bounded footer fact", () => {
		const filter = `\x1b[31mlint\x1b[0m\tun\x07safe\nfooter ${"界".repeat(30)}`;
		const label = `lint unsafe footer ${"界".repeat(10)}…`;
		const result = {
			content: [{ type: "text" as const, text: "1 error\n[raw output: local://2.log]" }],
			details: { meta: { minimized: { filter, inputBytes: 1960, outputBytes: 27, artifactId: "2" } } },
		};
		const args = { command: "pnpm lint" };
		const options = { expanded: false, isPartial: false };
		const rendered = mountResult(result, options, args).render(200).join("\n");
		expect(rendered).not.toContain("\x1b[31m");
		expect(rendered).not.toContain("\x07");
		const footer = Bun.stripANSI(rendered)
			.split("\n")
			.find(line => line.includes(uiTheme.symbols.symbol("icon.minimize")));
		expect(footer).toContain(`${uiTheme.symbols.symbol("icon.minimize")} ${label} 1.9KB → 27B`);
		expect(footer).not.toContain("\t");
		const view = mountResult(result, options, args).native();
		expect(view).toContain(`Minimized ${label} 1.9KB → 27B`);
		expect(view).not.toContain("\\u001b[31m");
	});

	it("shows a home path in a minimizer filter label as ~", () => {
		const home = spyOn(os, "homedir").mockReturnValue("/home/alice");
		try {
			const result = {
				content: [{ type: "text" as const, text: "ok\n[raw output: local://3.log]" }],
				details: {
					meta: {
						minimized: { filter: "/home/alice/bin/lint", inputBytes: 1960, outputBytes: 27, artifactId: "3" },
					},
				},
			};
			const options = { expanded: false, isPartial: false };
			const rendered = mountResult(result, options, { command: "lint" }).render(200).join("\n");
			expect(Bun.stripANSI(rendered)).toContain(`${uiTheme.symbols.symbol("icon.minimize")} ~/bin/lint 1.9KB → 27B`);
			expect(rendered).not.toContain("/home/alice");
		} finally {
			home.mockRestore();
		}
	});
});
