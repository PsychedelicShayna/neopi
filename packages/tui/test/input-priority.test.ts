import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { type Component, type RenderScheduler, TUI } from "@oh-my-pi/pi-tui";
import { VirtualTerminal } from "./virtual-terminal";
import { BtwHistoryPanel } from "@oh-my-pi/pi-tui/overlays/btw-history-panel";
import type { BtwHistoryRecord } from "@oh-my-pi/pi-tui/overlays/btw-history";
import { Input } from "@oh-my-pi/pi-tui/components/input";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { SPACE_HOLD_MECHANICAL_RUN, SPACE_HOLD_RELEASE_MS } from "@oh-my-pi/pi-tui/space-hold";
import { getEditorTheme, initTheme } from "@oh-my-pi/pi-tui/theme";

class BlockingDoubleInterruptComponent implements Component {
	interruptsHandled = 0;
	exitRequests = 0;
	#firstInterruptAt = 0;
	#blockNextRenderMs = 0;
	secondInterruptSeen = false;
	slowRenderBeforeSecond = false;

	armSlowRender(blockMs: number): void {
		this.#blockNextRenderMs = blockMs;
	}

	handleInput(data: string): void {
		if (data !== "\x03") return;
		this.interruptsHandled++;
		if (this.interruptsHandled === 1) {
			this.#firstInterruptAt = Date.now();
			return;
		}
		this.secondInterruptSeen = true;
		const now = Date.now();
		if (!this.slowRenderBeforeSecond && this.#firstInterruptAt !== 0 && now - this.#firstInterruptAt < 500) {
			this.exitRequests++;
		}
		this.#firstInterruptAt = 0;
	}

	render(_width: number): readonly string[] {
		const blockMs = this.#blockNextRenderMs;
		this.#blockNextRenderMs = 0;
		if (blockMs > 0) {
			if (!this.secondInterruptSeen) this.slowRenderBeforeSecond = true;
			setSystemTime(new Date(Date.now() + blockMs));
		}
		return ["ready"];
	}
}

class NavigationProbe implements Component {
	#selected = 0;

	handleInput(data: string): void {
		if (data === "\x1b[B") this.#selected++;
	}

	render(_width: number): readonly string[] {
		return [`selected:${this.#selected}`];
	}
}

async function drainNextTick(): Promise<void> {
	const nextTick = Promise.withResolvers<void>();
	process.nextTick(nextTick.resolve);
	await nextTick.promise;
}

function fakeTimerScheduler(): RenderScheduler {
	return {
		now: () => Date.now(),
		scheduleImmediate: callback => {
			process.nextTick(callback);
		},
		scheduleRender: (callback, delayMs) => {
			if (delayMs <= 0) {
				let cancelled = false;
				process.nextTick(() => {
					if (!cancelled) callback();
				});
				return {
					cancel: () => {
						cancelled = true;
					},
				};
			}
			const handle = setTimeout(callback, delayMs);
			return {
				cancel: () => clearTimeout(handle),
			};
		},
	};
}

describe("TUI input priority", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("handles a queued second Ctrl+C before a slow repaint can consume the double-interrupt window", async () => {
		vi.useFakeTimers();
		setSystemTime(new Date(1_000));
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TUI(terminal, undefined, { renderScheduler: fakeTimerScheduler() });
		const component = new BlockingDoubleInterruptComponent();
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		await drainNextTick();
		component.armSlowRender(650);
		vi.advanceTimersByTime(40);

		terminal.sendInput("\x03");
		setTimeout(() => terminal.sendInput("\x03"), 10);
		await drainNextTick();
		vi.advanceTimersByTime(0);
		vi.advanceTimersByTime(10);

		tui.stop();

		expect(component.slowRenderBeforeSecond).toBe(false);
		expect(component.interruptsHandled).toBe(2);
		expect(component.exitRequests).toBe(1);
	});

	it("renders ordinary navigation without an interrupt-grace delay", async () => {
		vi.useFakeTimers();
		setSystemTime(new Date(1_000));
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TUI(terminal, undefined, { renderScheduler: fakeTimerScheduler() });
		const component = new NavigationProbe();
		tui.addChild(component);
		tui.setFocus(component);

		try {
			tui.start();
			await drainNextTick();
			vi.advanceTimersByTime(40);

			terminal.sendInput("\x1b[B");
			await drainNextTick();
			await drainNextTick();

			expect(terminal.getViewport().map(row => row.trimEnd())).toContain("selected:1");
		} finally {
			tui.stop();
		}
	});

	it("lets the composer claim Escape's double-press grace only while its host reads Escape", async () => {
		await initTheme();
		const editor = new CustomEditor(getEditorTheme());
		expect(editor.readsDoublePress("\x1b")).toBe(false);
		expect(editor.readsDoublePress("\x03")).toBe(true);
		editor.onEscape = () => {};
		expect(editor.readsDoublePress("\x1b")).toBe(true);
		expect(editor.readsDoublePress("\x1b[B")).toBe(false);
	});

	it("gives a foreground listener first refusal over a preexisting Ctrl+O shortcut", async () => {
		await initTheme();
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TUI(terminal);
		const editor = new CustomEditor(getEditorTheme());
		const received: string[] = [];
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.addInputListener(data => {
			if (data !== "\x0f") return undefined;
			received.push("global");
			return { consume: true };
		});
		const detach = tui.addInputListener(
			data => {
				if (tui.getFocused() !== editor || data !== "\x0f") return undefined;
				received.push("pty");
				return { consume: true };
			},
			{ prepend: true },
		);

		try {
			tui.start();
			await drainNextTick();
			terminal.sendInput("\x0f");
			expect(received).toEqual(["pty"]);
			detach();
			terminal.sendInput("\x0f");
			expect(received).toEqual(["pty", "global"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps printable PTT keys visible to raw input listeners while the hold still records", async () => {
		await initTheme();
		vi.useFakeTimers();
		setSystemTime(new Date(1_000));
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TUI(terminal, undefined, { renderScheduler: fakeTimerScheduler() });
		const editor = new CustomEditor(getEditorTheme());
		const events: string[] = [];
		editor.spaceHold.handler = {
			enabled: () => true,
			onStart: () => events.push("start"),
			onEnd: () => events.push("end"),
		};
		tui.addChild(editor);
		tui.setFocus(editor);
		const observed: string[] = [];
		tui.addInputListener(data => {
			observed.push(data);
			return undefined;
		});

		try {
			tui.start();
			await drainNextTick();
			vi.advanceTimersByTime(40);
			terminal.sendInput("a");
			vi.advanceTimersByTime(200);
			terminal.sendInput(" ");
			vi.advanceTimersByTime(200);
			terminal.sendInput("b");
			expect(observed).toEqual(["a", " ", "b"]);
			expect(editor.getText()).toBe("a b");

			for (let i = 0; i < SPACE_HOLD_MECHANICAL_RUN + 2; i++) {
				vi.advanceTimersByTime(30);
				terminal.sendInput(" ");
			}
			expect(events).toEqual(["start"]);
			expect(editor.getText()).toBe("a b");
		} finally {
			tui.stop();
		}
	});
});
