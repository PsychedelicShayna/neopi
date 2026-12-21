/**
 * `time_spent` status segment: how long the agent has actively worked this
 * session (not wall-clock). The status line accumulates only across
 * markActivityStart/markActivityEnd windows; an open window counts up live,
 * and `resetActiveTime` zeroes the meter for `/clear` and fresh sessions.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeStatusLines, segmentText, statusFacts, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("time_spent segment", () => {
	it("renders active processing time and ignores wall-clock", () => {
		const text = segmentText("time_spent", statusFacts({ activeMs: 10_000, now: 999_999_999 }));
		expect(text).toContain("10");
		expect(text).toContain("s");
	});

	it("hides under one second of activity so the segment does not flash 0s at session start", () => {
		expect(segmentText("time_spent", statusFacts({ activeMs: 0 }))).toBeNull();
		expect(segmentText("time_spent", statusFacts({ activeMs: 999 }))).toBeNull();
		expect(segmentText("time_spent", statusFacts({ activeMs: 1000 }))).not.toBeNull();
	});

	it("scales beyond seconds: formatDuration produces minute/hour suffixes", () => {
		expect(segmentText("time_spent", statusFacts({ activeMs: 5 * 60_000 }))).toContain("5m");
		expect(segmentText("time_spent", statusFacts({ activeMs: 2 * 3_600_000 }))).toContain("2h");
	});
});

describe("status line active-time accounting", () => {
	/** A status line showing `time_spent` on a clock the test moves. */
	function timedLine(start: number) {
		vi.useFakeTimers({ now: start });
		const line = statusLine(statusSession(), {
			preset: "custom",
			leftSegments: ["time_spent"],
			rightSegments: [],
		});
		return {
			line,
			activeMs: () => line.facts().activeMs,
			advance: (ms: number) => vi.advanceTimersByTime(ms),
		};
	}

	it("accumulates only across markActivityStart/markActivityEnd windows, not idle time", () => {
		const { line, activeMs, advance } = timedLine(1_000_000_000);

		// Idle: nothing accrues even as wall-clock advances.
		advance(10_000);
		expect(activeMs()).toBe(0);

		// First turn: 3s.
		advance(10_000);
		line.markActivityStart();
		advance(3_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(3_000);

		// Long idle gap (5 minutes) — total stays at 3s.
		advance(300_000);
		expect(activeMs()).toBe(3_000);

		// Second turn: 2s. Total = 5s.
		line.markActivityStart();
		advance(2_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(5_000);
	});

	it("ticks live during an open window so the segment animates while the agent runs", () => {
		const { line, activeMs, advance } = timedLine(2_000_000_000);

		line.markActivityStart();
		advance(1_000);
		expect(activeMs()).toBe(1_000);
		advance(3_000);
		expect(activeMs()).toBe(4_000);
		expect(line.facts().turnStartedAt).toBe(2_000_000_000);
	});

	it("is idempotent: reentrant markActivityStart and unmatched markActivityEnd never double-count", () => {
		const { line, activeMs, advance } = timedLine(3_000_000_000);

		// Unmatched end while idle is a no-op.
		line.markActivityEnd();
		expect(activeMs()).toBe(0);

		line.markActivityStart();
		// A second start while already running must not reset the anchor.
		advance(5_000);
		line.markActivityStart();
		advance(2_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(7_000);

		// Closing again is a no-op.
		advance(92_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(7_000);
	});

	it("resetActiveTime resets the active accumulator for /clear and fresh-session flows", () => {
		const { line, activeMs, advance } = timedLine(4_000_000_000);

		line.markActivityStart();
		advance(10_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(10_000);

		line.resetActiveTime();
		expect(activeMs()).toBe(0);

		// Starting after reset begins from zero, not the prior total.
		advance(2_000);
		line.markActivityStart();
		advance(1_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(1_000);
	});

	it("resetActiveTime also drops an in-flight window so /clear during a turn starts fresh", () => {
		const { line, activeMs, advance } = timedLine(5_000_000_000);

		line.markActivityStart();
		advance(4_000);
		expect(activeMs()).toBe(4_000);

		line.resetActiveTime();
		expect(activeMs()).toBe(0);

		// A stale markActivityEnd after the reset must not re-credit the dropped window.
		advance(5_000);
		line.markActivityEnd();
		expect(activeMs()).toBe(0);
	});

	it("tracks meters per session: subagent agent_start opened while focused never ticks into the main meter on detach", () => {
		// Regression for the PR review: SessionFocusController synthesizes
		// `agent_start` on mid-turn attach but unfocusing immediately
		// unsubscribes without a matching synthetic `agent_end`. With a
		// single shared meter the main status line kept ticking through
		// idle time after the subagent later finished. Per-session WeakMap
		// keeps the leak inside the subagent's meter.
		const main = statusSession({ isStreaming: false });
		const sub = statusSession({ isStreaming: true });
		const c = statusLine(main);
		let now = 6_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		// 1s of main activity, closed cleanly.
		c.markActivityStart();
		now += 1_000;
		c.markActivityEnd();
		expect(c.activeMs()).toBe(1_000);

		// Focus into a streaming subagent: synthesized agent_start opens
		// the subagent's meter only.
		c.setSession(sub, "Subagent");
		c.markActivityStart();
		now += 3_000;
		expect(c.activeMs()).toBe(3_000);

		// Detach back to main while subagent is still running — the
		// subagent meter stays open but the main meter is untouched.
		c.setSession(main);
		expect(c.activeMs()).toBe(1_000);
		// Wall-clock keeps advancing; main meter must not tick.
		now += 60_000;
		expect(c.activeMs()).toBe(1_000);
	});

	it("drops a stale subagent window on re-focus when the agent finished while we were detached", () => {
		// SessionFocusController only synthesizes agent_start when the
		// session is currently streaming. Re-focusing a now-idle session
		// whose previous meter is still open would otherwise tick over
		// the entire detached gap; the setSession close-stale path drops
		// it instead.
		const main = statusSession({ isStreaming: false });
		const sub = statusSession({ isStreaming: true });
		const c = statusLine(main);
		let now = 7_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		c.setSession(sub, "Subagent");
		c.markActivityStart();
		now += 2_000;
		// Detach mid-turn — subagent meter left open.
		c.setSession(main);

		// Long detached gap. The subagent finishes in reality during this
		// gap, but we never see its agent_end because we're unsubscribed.
		now += 600_000;

		// Re-focus the (now idle) subagent. The stale window is dropped
		// rather than crediting the detached gap.
		(sub as unknown as { isStreaming: boolean }).isStreaming = false;
		c.setSession(sub, "Subagent");
		expect(c.activeMs()).toBe(0);
	});

	it("resets the meter when AgentSession.switchSession swaps the loaded session file under the same ref", () => {
		// Regression for the PR review: /resume, /move, ACP fork/load,
		// RPC switch_session, and extension switchSession all mutate
		// `sessionManager`'s loaded file in place under the same
		// AgentSession ref, so a WeakMap keyed only on the session ref
		// would carry the previous conversation's meter into the
		// resumed one.
		const session = statusSession({ sessionFile: "/tmp/conv-a.jsonl" });
		const c = statusLine(session);
		let now = 8_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		c.markActivityStart();
		now += 30_000;
		c.markActivityEnd();
		expect(c.activeMs()).toBe(30_000);

		// Simulate `session.switchSession("/tmp/conv-b.jsonl")` mutating
		// the file in place. The next meter read sees a real-to-real
		// transition and starts fresh.
		(session as unknown as { sessionFile: string }).sessionFile = "/tmp/conv-b.jsonl";
		expect(c.activeMs()).toBe(0);

		// Activity in the resumed conversation accrues from zero, not
		// from the previous conversation's 30s.
		c.markActivityStart();
		now += 2_000;
		c.markActivityEnd();
		expect(c.activeMs()).toBe(2_000);
	});

	it("does not reset the meter on a first-save transition (sessionFile undefined → real)", () => {
		// A brand-new session starts without a loaded file path; the
		// first autosave sets one. That transition is the same
		// conversation, so accumulated active time MUST survive.
		const session = statusSession({ sessionFile: undefined });
		const c = statusLine(session);
		let now = 9_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		c.markActivityStart();
		now += 5_000;
		c.markActivityEnd();
		expect(c.activeMs()).toBe(5_000);

		// First save assigns a session file path. Same conversation —
		// the meter must NOT reset.
		(session as unknown as { sessionFile: string }).sessionFile = "/tmp/new-session.jsonl";
		expect(c.activeMs()).toBe(5_000);
	});
});
