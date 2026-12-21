/**
 * The status line's context usage: it surfaces `session.getContextUsage()`,
 * which anchors on the last assistant's real provider prompt-token count — so
 * the bar matches the provider and the `/context` panel instead of an
 * independent estimate that drifted past 100%.
 *
 * Painting is not an input: the facts re-read usage when the session reports a
 * change (an event, or `refresh()` for changes that emit none), and repeated
 * paints in between reuse the snapshot — the per-paint recompute is what
 * previously froze large sessions.
 */
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { adjustHsv } from "@oh-my-pi/pi-utils";
import type { StatusLineSettings } from "../src/modes/view-model/status-line/types";
import type { StatusFacts } from "../src/ui/status/facts";
import { createStatusLine, shapePlacement } from "../src/ui/status/status-line";
import { composerShape } from "../src/ui/styles/composer/shapes";
import { initTheme } from "../src/ui/theme/service";
import { printRows } from "../src/ui/print-rows";
import { cfgCompactionThresholdPercent } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	cfgStatusLineContextLine,
	cfgStatusLineLeftSegments,
	cfgStatusLinePreset,
	cfgStatusLineRightSegments,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ContextUsage } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	disposeStatusLines,
	flushStatus,
	lineText,
	segmentText,
	statusFacts,
	statusLine,
	statusSession,
} from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	initTheme({ symbolPreset: "unicode" });
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
});

function makeSession(opts: { contextWindow?: number; usage?: ContextUsage | undefined }) {
	const contextWindow = opts.contextWindow ?? 200_000;
	const model = {
		id: "test-model",
		provider: "test",
		contextWindow,
		input: ["text"],
	};
	let usage: ContextUsage | undefined = "usage" in opts ? opts.usage : { tokens: 1234, contextWindow, percent: 0.6 };
	let calls = 0;
	const session = statusSession({
		model,
		state: { messages: [], model },
		getContextUsage: () => {
			calls++;
			return usage;
		},
	});
	return {
		session,
		usageCalls: () => calls,
		setUsage: (next: ContextUsage | undefined) => {
			usage = next;
		},
	};
}

describe("status line context usage", () => {
	it("surfaces the provider-anchored tokens and context window from getContextUsage", () => {
		const { session } = makeSession({
			usage: { tokens: 5000, contextWindow: 272_000, percent: 1.8 },
		});
		const line = statusLine(session);
		expect(line.contextBreakdown()).toEqual({
			usedTokens: 5000,
			contextWindow: 272_000,
		});
		expect(line.facts().context).toMatchObject({
			tokens: 5000,
			window: 272_000,
		});
	});

	it("re-reads usage when the session reports a change, not on every paint", () => {
		const fake = makeSession({
			usage: { tokens: 100, contextWindow: 200_000, percent: 0.05 },
		});
		const line = statusLine(fake.session, {
			preset: "custom",
			leftSegments: ["context_pct"],
			rightSegments: [],
		});
		lineText(line);
		lineText(line);
		expect(fake.usageCalls()).toBe(1);

		fake.setUsage({ tokens: 250, contextWindow: 200_000, percent: 0.125 });
		line.refresh();

		expect(line.facts().context.tokens).toBe(250);
		expect(fake.usageCalls()).toBe(2);
	});

	it("falls back to the model window with 0 tokens when usage is unavailable", () => {
		const { session } = makeSession({
			usage: undefined,
			contextWindow: 128_000,
		});
		expect(statusLine(session).contextBreakdown()).toEqual({
			usedTokens: 0,
			contextWindow: 128_000,
		});
	});

	it("renders the anchored percent against the (sub-)budget window in the context segment", () => {
		// 5000 / 272000 → 1.8%, window formatted as 272K (matches the footer gauge).
		const facts = statusFacts({
			context: { tokens: 5000, window: 272_000, percent: 1.8 },
		});
		expect(segmentText("context_pct", facts)).toContain("1.8%/272K");
	});

	it("renders the percent of a speculative post-compaction estimate", () => {
		const facts = statusFacts({
			context: { tokens: 1234, window: 272_000, percent: 0.45 },
		});
		expect(segmentText("context_pct", facts)).toContain("0.5%/272K");
	});

	it("renders token usage with an unknown marker when the model window is unavailable", () => {
		const facts = statusFacts({
			context: { tokens: 5000, window: 0, percent: null },
		});
		const text = segmentText("context_pct", facts);
		expect(text).toContain("5K/?");
		expect(text).not.toContain("0.0%/0");
	});
});

const annotated: StatusLineSettings = {
	preset: "custom", leftSegments: ["pi"], rightSegments: ["session_name"],
	separator: "none", sessionAccent: false, contextLine: "annotated",
};
const embedded: StatusLineSettings = {
	...annotated, leftSegments: ["pi", "context_pct"], rightSegments: ["context_total", "session_name"], contextLine: "embedded",
};
function contextFacts(patch: Partial<StatusFacts> = {}): StatusFacts {
	return statusFacts({
		model: { id: "test-model", thinking: false }, sessionName: "test", autoCompact: true,
		context: { tokens: 50_000, window: 100_000, percent: 50 },
		compaction: { speculationPercent: 65, thresholdPercent: 80 }, ...patch,
	});
}

/** Both actual status surfaces for this shape: the attachment and the standalone panel. */
function paintStatus(settings: StatusLineSettings, facts: StatusFacts, width: number, shapeId = "box", completing = false) {
	const shape = composerShape(shapeId);
	const props = { settings: () => settings, facts: () => facts, placement: () => shapePlacement(shape, completing) };
	const top = shape.statusAttachment ? printRows(() => createStatusLine(props).preview(shape.statusAttachment), width) : [];
	const bottom = printRows(() => createStatusLine(props).panel, width);
	return { top, bottom };
}

const border = (settings = annotated, facts = contextFacts(), width = 80) => paintStatus(settings, facts, width).top[0]!;

describe("status line context and placement", () => {
	it("splits the gap gauge into used (accent) and unused (border) portions", () => {
		const row = border({ ...annotated, contextLine: "percentage" });
		expect(row).toContain("\x1b[49m");
		expect(row).toContain(currentTheme().fgSgr("borderAccent"));
		expect(row).toContain(currentTheme().fgSgr("border"));
	});

	it("contextLine off renders a solid accent gauge without the unused split", () => {
		const row = border({ ...annotated, contextLine: "off" });
		expect(row).toContain(currentTheme().fgSgr("borderAccent"));
		expect(row).not.toContain(currentTheme().fgSgr("border") + "─");
	});

	it("keeps embedded context on the gauge while the session is unnamed", () => {
		const row = border({ ...embedded, rightSegments: ["session_name"] }, contextFacts({
			sessionName: undefined, context: { tokens: 80_000, window: 1_000_000, percent: 8 },
		}), 120);
		expect(visibleWidth(row)).toBe(120);
		const text = Bun.stripANSI(row);
		expect(text).not.toContain("8.0%/1M");
		expect(text).toContain("8%");
		expect(text).toContain("1M");
	});

	it("reserves embedded context labels when a long session title consumes the status line", () => {
		const row = border({ ...embedded, leftSegments: ["pi", "model", "path", "context_pct"], rightSegments: ["session_name"], separator: "powerline-thin" }, contextFacts({
			sessionName: "28大学生AI赋能司法行政创新挑战 law agent", context: { tokens: 50_000, window: 200_000, percent: 25 },
		}), 48);
		expect(visibleWidth(row)).toBe(48);
		expect(Bun.stripANSI(row)).toContain("25%");
		expect(Bun.stripANSI(row)).toContain("200K");
	});

	it("preserves a status segment when embedded context labels cannot fit", () => {
		const row = border({ ...embedded, rightSegments: [], separator: "powerline-thin" }, contextFacts(), 8);
		expect(visibleWidth(row)).toBe(8);
		expect(Bun.stripANSI(row)).toContain(currentTheme().symbols.icon("omp"));
	});

	it("embedded overflow (>100%) breaks the raw percent past the window label in error color", () => {
		const row = border(embedded, contextFacts({ context: { tokens: 240_000, window: 200_000, percent: 120 } }), 120);
		expect(visibleWidth(row)).toBe(120);
		const text = Bun.stripANSI(row);
		expect(text.indexOf("200K")).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("120%")).toBeGreaterThan(text.indexOf("200K"));
		expect(text).not.toContain("100%");
		expect(row).toContain(currentTheme().fgSgr("error") + "120%");
	});

	it.each(["box", "band", "claude", "rule", "pi", "borderless", "rail", "field"])(
		"fills the available width with one context_bar in either group of %s", shape => {
			for (const group of ["left", "right"]) {
				const { top, bottom } = paintStatus({ ...annotated,
					leftSegments: group === "left" ? ["model", "context_bar"] : ["model"],
					rightSegments: group === "right" ? ["context_bar"] : [],
				}, contextFacts(), 80, shape);
				const lines = [...top, ...bottom].map(row => Bun.stripANSI(row));
				const gauge = lines.find(row => row.includes("┃"));
				expect(gauge).toBeDefined();
				expect(visibleWidth(gauge!)).toBe(80);
				expect(lines.join("").split("┃").length - 1).toBe(1);
				expect(lines.join("").split("╎").length - 1).toBe(1);
			}
		},
	);

	it("keeps a context_bar between its neighbors and hides it below eight cells", () => {
		for (const side of ["leftSegments", "rightSegments"]) {
			const { bottom } = paintStatus({ ...annotated, leftSegments: [], rightSegments: [],
				[side]: ["model", "context_bar", "context_pct"] }, contextFacts(), 100, "pi");
			const line = Bun.stripANSI(bottom.at(-1)!);
			expect(visibleWidth(line)).toBe(100);
			expect(line).toContain("test-model");
			expect(line).toContain("%");
			expect(line.indexOf("test-model")).toBeLessThan(line.indexOf("╎"));
			expect(line.indexOf("┃")).toBeLessThan(line.indexOf("%"));
		}
		const settings: StatusLineSettings = { ...annotated, leftSegments: ["context_bar"], rightSegments: [] };
		expect(paintStatus(settings, contextFacts(), 9, "pi").bottom).toEqual([]);
		expect(visibleWidth(paintStatus(settings, contextFacts(), 10, "pi").bottom[0]!)).toBe(10);
	});

	it("uses semantic Nerd Font markers for async speculation and compaction boundaries", () => {
		initTheme({ symbolPreset: "nerd" });
		try {
			const theme = currentTheme();
			const row = border();
			const nerd = Bun.stripANSI(row);
			expect(nerd.indexOf("󰕝")).toBeGreaterThanOrEqual(0);
			expect(nerd.indexOf("󰁨")).toBeGreaterThan(nerd.indexOf("󰕝"));
			expect(nerd).not.toContain("╎");
			expect(nerd).not.toContain("┃");
			const dimmed = fgSgr(adjustHsv(theme.hex("borderAccent"), { s: 0.7, v: 0.75 }), theme.depth);
			expect(row).toContain(dimmed + "󰁨");
			expect(row).not.toContain(theme.fgSgr("warning") + "󰁨");
		} finally {
			initTheme({ symbolPreset: "unicode" });
		}
		const unicode = Bun.stripANSI(border());
		expect(unicode).toContain("╎");
		expect(unicode).toContain("┃");
		expect(unicode).not.toContain("󰕝");
		expect(unicode).not.toContain("󰁨");
	});

	it("standalone mode renders a plain bottom bar without powerline chrome", () => {
		const facts = contextFacts();
		expect(paintStatus(annotated, facts, 80, "box").bottom).toEqual([]);
		const lines = paintStatus(annotated, facts, 80, "pi").bottom;
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("\x1b[48;");
		expect(lines[0]).toContain("\x1b[49m");
		expect(paintStatus(annotated, facts, 80, "field").bottom).toEqual(["", lines[0]!]);
	});

	it("standalone bar yields to the autocomplete menu via the probe", () => {
		expect(paintStatus(annotated, contextFacts(), 80, "field", true).bottom).toEqual([]);
		expect(paintStatus(annotated, contextFacts(), 80, "field").bottom).toHaveLength(2);
	});

	it("claude layout splits groups: left-only bottom bar, right group as top-rule chip", () => {
		const { top, bottom } = paintStatus(annotated, contextFacts(), 80, "claude");
		expect(bottom).toHaveLength(1);
		expect(bottom[0]).not.toContain("test");
		expect(top[0]).toContain("test");
	});
});

describe("viewed session context changes", () => {
	function observed(messages: unknown[]) {
		let notify: Parameters<ReturnType<typeof statusSession>["subscribe"]>[0] | undefined;
		const model = { id: "test-model", provider: "test", contextWindow: 200_000, input: ["text"] };
		const state = { messages, model };
		let calls = 0;
		const session = statusSession({
			model, state, messages,
			subscribe(listener: NonNullable<typeof notify>) {
				notify = listener;
				return () => { notify = undefined; };
			},
			getContextUsage: () => ({ tokens: JSON.stringify(state.messages).length, contextWindow: model.contextWindow, percent: ++calls }),
		});
		const line = statusLine(session);
		return { line, state, calls: () => calls, async emit(type: "message_end" | "model_changed" | "message_update") {
			notify?.({ type } as Parameters<NonNullable<typeof notify>>[0]);
			if (type === "message_update") vi.advanceTimersByTime(100);
			await flushStatus();
		} };
	}

	it("updates appended messages, rebuilt branches and model windows without re-querying on repaint", async () => {
		const view = observed([{ role: "user", content: "hi" }]);
		const first = view.line.facts().context.tokens;
		lineText(view.line);
		lineText(view.line);
		expect(view.calls()).toBe(1);
		view.state.messages.push({ role: "assistant", content: "reply" });
		await view.emit("message_end");
		const appended = view.line.facts().context.tokens;
		expect(appended).toBeGreaterThan(first);
		view.state.messages = [{ role: "user", content: "new branch" }, { role: "assistant", content: "other answer" }];
		view.line.refresh();
		expect(view.line.facts().context.tokens).toBeGreaterThan(appended);
		view.state.model.contextWindow = 400_000;
		await view.emit("model_changed");
		expect(view.line.facts().context.window).toBe(400_000);
		expect(view.calls()).toBe(4);
	});

	it("updates a growing text tail, streamed tool arguments and nested fields in place", async () => {
		vi.useFakeTimers();
		try {
			const text = { type: "text", text: "partial" };
			const args = { content: "", payload: { text: "x" } };
			const view = observed([{ role: "assistant", content: [text, { type: "toolCall", name: "write", arguments: args }] }]);
			for (const grow of [() => { text.text += " response"; }, () => { args.content = "body"; },
				() => { args.content += " and more"; }, () => { args.payload.text = "x".repeat(40); }]) {
				const before = view.line.facts().context.tokens;
				grow();
				await view.emit("message_update");
				expect(view.line.facts().context.tokens).toBeGreaterThan(before);
			}
			expect(view.calls()).toBe(5);
		} finally {
			vi.useRealTimers();
		}
	});

	it("drops the pending estimate after abort without a message change", () => {
		const fake = makeSession({ usage: { tokens: 190_000, contextWindow: 272_000, percent: 69.9 } });
		const line = statusLine(fake.session);
		expect(line.facts().context.tokens).toBe(190_000);
		fake.setUsage({ tokens: 117_000, contextWindow: 272_000, percent: 43 });
		line.refresh();
		expect(line.facts().context.tokens).toBe(117_000);
		expect(fake.usageCalls()).toBe(2);
	});

	it("uses the viewed session's tokenizer and settings after a host refresh", () => {
		const policy = Settings.isolated();
		const agent = { tokenizer: { count: () => 70 } };
		const session = statusSession({ settings: policy, agent, getContextUsage: () => ({
			tokens: agent.tokenizer.count(), contextWindow: 100_000, percent: 0.07,
		}) });
		const line = statusLine(session);
		expect(line.facts().context.tokens).toBe(70);
		agent.tokenizer = { count: () => 90 };
		line.refresh();
		expect(line.facts().context.tokens).toBe(90);
		cfgCompactionThresholdPercent.set(policy, 40);
		line.refresh();
		expect(line.facts().compaction?.thresholdPercent).toBe(40);
	});

	function policyLine(policy: Settings, input = ["text"]) {
		const model = { id: "test-model", provider: "test", contextWindow: 100_000, input };
		return statusLine(statusSession({ settings: policy, model, state: { messages: [], model },
			getContextUsage: () => ({ tokens: 10_000, contextWindow: 100_000, percent: 10 }),
		}), annotated);
	}

	it("hides only the speculation tick for instant vision snapcompact or disabled async compaction", () => {
		for (const line of [policyLine(Settings.isolated({ "compaction.methodOrder": ["snapcompact", "soft"] }), ["text", "image"]),
			policyLine(Settings.isolated({ "compaction.asyncEnabled": false }))]) {
			const text = Bun.stripANSI(border(annotated, line.facts()));
			expect(text).toContain("┃");
			expect(text).not.toContain("╎");
		}
	});

	it("moves the compaction marker when the viewed session's threshold changes after a render", () => {
		const policy = Settings.isolated();
		cfgCompactionThresholdPercent.set(policy, 80);
		const line = policyLine(policy);
		const marker = () => Bun.stripANSI(border(annotated, line.facts())).indexOf("┃");
		const before = marker();
		expect(before).toBeGreaterThanOrEqual(0);
		cfgCompactionThresholdPercent.set(policy, 40);
		const after = marker();
		expect(after).toBeGreaterThanOrEqual(0);
		expect(after).toBeLessThan(before);
	});

	it("loads embedded mode on first paint and absorbs both configured context labels", () => {
		const settings = Settings.instance;
		cfgStatusLinePreset.override(settings, "custom");
		cfgStatusLineLeftSegments.override(settings, ["pi", "context_pct"]);
		cfgStatusLineRightSegments.override(settings, ["context_total", "session_name"]);
		cfgStatusLineContextLine.override(settings, "embedded");
		try {
			const line = statusLine(makeSession({ usage: { tokens: 80_000, contextWindow: 1_000_000, percent: 8 } }).session);
			const text = Bun.stripANSI(border(line.settings(), line.facts(), 120));
			expect(visibleWidth(text)).toBe(120);
			expect(text).not.toContain("8.0%/1M");
			expect(text.indexOf("8%")).toBeGreaterThanOrEqual(0);
			expect(text.indexOf("╎")).toBeGreaterThan(text.indexOf("8%"));
			expect(text.indexOf("┃")).toBeGreaterThan(text.indexOf("╎"));
			expect(text.indexOf("1M")).toBeGreaterThan(text.indexOf("┃"));
			expect(text.lastIndexOf("1M")).toBe(text.indexOf("1M"));
		} finally {
			cfgStatusLineContextLine.clearOverride(settings);
			cfgStatusLineRightSegments.clearOverride(settings);
			cfgStatusLineLeftSegments.clearOverride(settings);
			cfgStatusLinePreset.clearOverride(settings);
		}
	});
});
