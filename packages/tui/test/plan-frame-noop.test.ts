import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	CURSOR_MARKER,
	type TerminalFramePlan,
	type TerminalFrameProvider,
	TUI,
	type TuiPaint,
	type ViewportSize,
} from "@oh-my-pi/pi-tui";
import { withoutTerminalMultiplexer } from "./helpers/terminal-multiplexer";
import { VirtualTerminal } from "./virtual-terminal";

/**
 * Contract: a provider frame identical to the one on screen — same rows, no
 * history batch, cursor already in place — writes nothing and notifies no
 * frame-write or paint observer, while the render's own completion callback
 * still runs. Anything the terminal must change still writes: a moved cursor,
 * a marker restored after the hidden cursor parked, a zero-row history batch
 * that needs acknowledgement. The tracked cursor follows the hidden-cursor
 * park, so stop() hands the shell a prompt below the content.
 */
withoutTerminalMultiplexer();

class Provider implements TerminalFrameProvider {
	plan: TerminalFramePlan;
	readonly acknowledged: number[] = [];

	constructor(plan: TerminalFramePlan) {
		this.plan = plan;
	}

	renderFrame(_viewport: ViewportSize): TerminalFramePlan {
		return this.plan;
	}

	acknowledgeHistory(id: number): void {
		this.acknowledged.push(id);
		if (this.plan.history?.id === id) this.plan = { viewport: this.plan.viewport };
	}
}

/** Offers one zero-row batch (a settled block with nothing left to print) once a flush begins. */
class ZeroRowFlushProvider implements TerminalFrameProvider {
	#flushing = false;
	#pending = true;
	readonly acknowledged: number[] = [];

	renderFrame(): TerminalFramePlan {
		return {
			history: this.#flushing && this.#pending ? { id: 1, rows: [] } : undefined,
			viewport: ["editor", "status"],
		};
	}

	acknowledgeHistory(id: number): void {
		this.acknowledged.push(id);
		this.#pending = false;
	}

	beginHistoryFlush(): void {
		this.#flushing = true;
	}
}

class RecordingTerminal extends VirtualTerminal {
	readonly writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
}

/**
 * Queues ordinary frames until {@link QueueScheduler.flush}, so each
 * `requestRender()` runs the throttled (non-forced) path exactly once.
 */
class QueueScheduler {
	#queue: { run: () => void; live: boolean }[] = [];

	now(): number {
		return 0;
	}

	scheduleImmediate(callback: () => void): void {
		callback();
	}

	scheduleRender(callback: () => void) {
		const entry = { run: callback, live: true };
		this.#queue.push(entry);
		return {
			cancel: () => {
				entry.live = false;
			},
		};
	}

	flush(): void {
		for (let entry = this.#queue.shift(); entry; entry = this.#queue.shift()) {
			if (entry.live) entry.run();
		}
	}
}

/** One ordinary (non-forced) render, run to completion. */
function render(tui: TUI, scheduler: QueueScheduler): void {
	tui.requestRender();
	scheduler.flush();
}

function observe(tui: TUI) {
	const frames: string[] = [];
	const paints: TuiPaint[] = [];
	let completed = 0;
	tui.addFrameWriteListener(frame => frames.push(frame));
	tui.addPaintListener(paint => paints.push(paint));
	tui.onPaint = () => {
		completed++;
	};
	return {
		frames,
		paints,
		get completed(): number {
			return completed;
		},
	};
}

for (const sync of [true, false]) {
	describe(`unchanged provider frames (synchronized output ${sync ? "on" : "off"})`, () => {
		let previous: string | undefined;
		beforeEach(() => {
			previous = Bun.env.PI_TUI_SYNC_OUTPUT;
			Bun.env.PI_TUI_SYNC_OUTPUT = sync ? "1" : "0";
		});
		afterEach(() => {
			if (previous === undefined) delete Bun.env.PI_TUI_SYNC_OUTPUT;
			else Bun.env.PI_TUI_SYNC_OUTPUT = previous;
		});

		it("writes and notifies nothing for an identical frame but completes the render", () => {
			const terminal = new RecordingTerminal(20, 6);
			const provider = new Provider({ viewport: ["alpha", `ed${CURSOR_MARKER}it`, "status"] });
			const scheduler = new QueueScheduler();
			const tui = new TUI(terminal, true, { renderScheduler: scheduler });
			try {
				expect(tui.synchronizedOutput).toBe(sync);
				tui.setFrameProvider(provider);
				const seen = observe(tui);
				terminal.writes.length = 0;

				provider.plan = { viewport: ["alpha", `ed${CURSOR_MARKER}it`, "status"] };
				render(tui, scheduler);

				expect(terminal.writes).toEqual([]);
				expect(seen.frames).toEqual([]);
				expect(seen.paints).toEqual([]);
				expect(seen.completed).toBe(1);
				expect(tui.getDebugPaint()?.cursor).toEqual({ x: 2, y: 1, visible: true });
				expect(terminal.getCursor()).toEqual({ row: 1, col: 2 });
			} finally {
				tui.stop();
			}
		});

		it("writes a frame when only the cursor moves", () => {
			const terminal = new RecordingTerminal(20, 6);
			const provider = new Provider({ viewport: ["alpha", `ed${CURSOR_MARKER}it`, "status"] });
			const scheduler = new QueueScheduler();
			const tui = new TUI(terminal, true, { renderScheduler: scheduler });
			try {
				tui.setFrameProvider(provider);
				const seen = observe(tui);
				terminal.writes.length = 0;

				provider.plan = { viewport: ["alpha", `edi${CURSOR_MARKER}t`, "status"] };
				render(tui, scheduler);

				expect(terminal.writes.join("")).toContain("\x1b[2;4H\x1b[?25h");
				expect(seen.frames).toHaveLength(1);
				expect(seen.paints).toHaveLength(1);
				expect(terminal.getCursor()).toEqual({ row: 1, col: 3 });
			} finally {
				tui.stop();
			}
		});

		it("moves the hidden cursor back to a restored marker after parking it", () => {
			const terminal = new RecordingTerminal(20, 6);
			const provider = new Provider({ viewport: ["one", `tw${CURSOR_MARKER}o`, "three"] });
			const scheduler = new QueueScheduler();
			const tui = new TUI(terminal, false, { renderScheduler: scheduler });
			try {
				tui.setFrameProvider(provider);
				expect(terminal.getCursor()).toEqual({ row: 1, col: 2 });

				// Same text without the marker: the hidden cursor parks on the viewport top.
				provider.plan = { viewport: ["one", "two", "three"] };
				render(tui, scheduler);
				expect(terminal.getCursor()).toEqual({ row: 0, col: 0 });

				terminal.writes.length = 0;
				provider.plan = { viewport: ["one", `tw${CURSOR_MARKER}o`, "three"] };
				render(tui, scheduler);
				expect(terminal.writes.join("")).toContain("\x1b[2;3H\x1b[?25l");
				expect(terminal.getCursor()).toEqual({ row: 1, col: 2 });
			} finally {
				tui.stop();
			}
			expect(terminal.getCursor()).toEqual({ row: 3, col: 0 });
			expect(terminal.getViewport().map(row => row.trimEnd())).toEqual(["one", "two", "three", "", "", ""]);
		});

		it("hands the shell a prompt below the content while the hidden cursor is parked", () => {
			const terminal = new RecordingTerminal(20, 6);
			const provider = new Provider({ viewport: ["one", `tw${CURSOR_MARKER}o`, "three"] });
			const scheduler = new QueueScheduler();
			const tui = new TUI(terminal, false, { renderScheduler: scheduler });
			tui.setFrameProvider(provider);
			provider.plan = { viewport: ["one", "two", "three"] };
			render(tui, scheduler);
			tui.stop();

			expect(terminal.getCursor()).toEqual({ row: 3, col: 0 });
			expect(terminal.getViewport().map(row => row.trimEnd())).toEqual(["one", "two", "three", "", "", ""]);
		});

		it("acknowledges a zero-row history batch beside an unchanged viewport", () => {
			const terminal = new RecordingTerminal(20, 6);
			const provider = new Provider({ viewport: ["editor", "status"] });
			const scheduler = new QueueScheduler();
			const tui = new TUI(terminal, true, { renderScheduler: scheduler });
			try {
				tui.setFrameProvider(provider);
				provider.plan = { history: { id: 1, rows: [] }, viewport: ["editor", "status"] };
				render(tui, scheduler);
				expect(provider.acknowledged).toEqual([1]);
			} finally {
				tui.stop();
			}
		});

		it("flushes a zero-row history batch at stop without stalling retirement", () => {
			const terminal = new RecordingTerminal(20, 6);
			const provider = new ZeroRowFlushProvider();
			const scheduler = new QueueScheduler();
			const tui = new TUI(terminal, true, { renderScheduler: scheduler });
			tui.setFrameProvider(provider);
			expect(() => tui.stop()).not.toThrow();
			expect(provider.acknowledged).toEqual([1]);
		});
	});
}
