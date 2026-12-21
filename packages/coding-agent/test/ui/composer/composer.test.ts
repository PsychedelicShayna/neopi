/**
 * Composer behaviour beyond the corpus: submission (atoms expanded, the
 * submit transform), extension hooks, the shape registry, undo and Vim.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { createRoot, signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { SPACE_HOLD_MECHANICAL_RUN, SPACE_HOLD_STALL_SLACK_MS, SPACE_HOLD_RELEASE_MS, SPACE_REPEAT_MAX_GAP_MS, type SpaceHoldHandler } from "../../../src/config/keybindings/space-hold";
import { Composer, type ComposerOptions, composerShape, registerComposerShape } from "../../../src/ui/composer";
import { agentMentionAtomizer } from "../../../src/ui/composer/agent-mention-chips";
import { fixtureProvider, key, sendKey, sendPaste, settle } from "./harness";

function make(options: ComposerOptions = {}): { composer: Composer; type(...keys: string[]): void } {
	return createRoot(() => {
		const composer = new Composer(options);
		// Paint once so rows-based keys (history, up/down) see a layout.
		paintNode(corpusEnvironment("dark"), composer.node, 80);
		return {
			composer,
			type(...keys: string[]) {
				for (const k of keys) {
					if (k.length > 1 && !k.startsWith("\x1b") && k !== "\r")
						for (const ch of k) sendKey(composer.node, composer.field, key(ch));
					else sendKey(composer.node, composer.field, key(k));
				}
			},
		};
	});
}

describe("Composer space-hold push-to-talk", () => {
	function makeEditor(holdEnabled = true) {
		const { composer, type } = make();
		const events: string[] = [];
		const handler: SpaceHoldHandler = {
			enabled: () => holdEnabled,
			onStart: () => events.push("start"),
			onEnd: () => events.push("end"),
		};
		composer.setSpaceHold(["space"], handler);
		return { composer, type, handler, events };
	}

	/** A gap below SPACE_REPEAT_MAX_GAP_MS — looks like OS key auto-repeat (a held bar). */
	const REPEAT_GAP_MS = 30;
	/** A gap above the threshold — looks like a deliberate keypress. */
	const TAP_GAP_MS = SPACE_REPEAT_MAX_GAP_MS + 80;
	/** Feed `count` spaces `gapMs` apart on the fake clock. The first space of a run has no prior
	 *  space, so its gap is effectively infinite and it always reads as a deliberate tap. */
	function feedSpaces(type: (key: string) => void, count: number, gapMs: number): void {
		for (let i = 0; i < count; i++) {
			vi.advanceTimersByTime(gapMs);
			type(" ");
		}
	}

	/** Feed spaces at explicit per-press gaps (ms) on the fake clock — for simulating an irregular cadence. */
	function feedGaps(type: (key: string) => void, gaps: number[]): void {
		for (const gapMs of gaps) {
			vi.advanceTimersByTime(gapMs);
			type(" ");
		}
	}

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	test("recognizes a held bar from a steady fast cadence and tracks back the burst", () => {
		const { composer, type, events } = makeEditor();
		type("h");
		type("i");
		// Metronomic auto-repeat: the few pre-burst spaces typed are tracked back out when the hold is
		// recognized, leaving only the pre-burst text.
		feedSpaces(type, SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(composer.text()).toBe("hi");
		expect(events).toEqual(["start"]);
		// Continued auto-repeat while the bar is held is swallowed: no spam, no re-trigger.
		feedSpaces(type, 5, REPEAT_GAP_MS);
		expect(composer.text()).toBe("hi");
		expect(events).toEqual(["start"]);
		// An idle gap with no further repeats means the bar was released -> stop + transcribe.
		vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS + 1);
		expect(events).toEqual(["start", "end"]);
	});

	test("does not trigger when the space bar is smashed at an irregular cadence", () => {
		const { composer, type, events } = makeEditor();
		// Fast but jittery, the way a human mashes — not the metronomic delta of OS auto-repeat.
		const gaps = [40, 95, 45, 100, 35, 90, 50, 105];
		feedGaps(type, gaps);
		expect(events).toEqual([]);
		// Nothing is eaten: every smashed space still types a real space.
		expect(composer.text()).toBe(" ".repeat(gaps.length));
	});

	test("does not trigger on steady but slow spacing", () => {
		const { composer, type, events } = makeEditor();
		// Even cadence, but slower than auto-repeat: consistent deltas alone must not start recording.
		feedSpaces(type, 6, TAP_GAP_MS);
		expect(events).toEqual([]);
		expect(composer.text()).toBe(" ".repeat(6));
	});

	test("does not trigger when a non-space breaks the run", () => {
		const { composer, type, events } = makeEditor();
		// Each partial run climbs the mechanical counter one short of the threshold; the non-space
		// resets it so they never combine into a hold.
		feedSpaces(type, 3, REPEAT_GAP_MS);
		type("x");
		feedSpaces(type, 3, REPEAT_GAP_MS);
		// The third press is already a suppressed mechanical repeat, not a deliberate tap.
		expect(composer.text()).toBe("  x  ");
		expect(events).toEqual([]);
	});

	test("leaves the space bar typing normally when the gesture is disabled", () => {
		const { composer, type, events } = makeEditor(false);
		feedSpaces(type, 8, REPEAT_GAP_MS);
		expect(composer.text()).toBe(" ".repeat(8));
		expect(events).toEqual([]);
	});

	function feedKey(type: (raw: string) => void, raw: string, count: number, gap: number) {
		for (let i = 0; i < count; i++) {
			vi.advanceTimersByTime(gap);
			type(raw);
		}
	}
	function feedKeyGaps(type: (raw: string) => void, raw: string, gaps: number[]) {
		for (const gap of gaps) feedKey(type, raw, 1, gap);
	}
	test("keeps recording when starting it stalls the event loop past the release window", () => {
		const { type: press, handler, events } = makeEditor();
		// Opening the microphone blocks the loop synchronously: the clock jumps while the repeats
		// the held bar emits during the block sit unread in stdin.
		const fakeNow = performance.now.bind(performance);
		let stalledMs = 0;
		vi.spyOn(performance, "now").mockImplementation(() => fakeNow() + stalledMs);
		handler.onStart = () => {
			events.push("start");
			stalledMs += SPACE_HOLD_RELEASE_MS + SPACE_HOLD_STALL_SLACK_MS + 300;
		};
		feedSpaces(press, SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(events).toEqual(["start"]);
		// The overdue release timer fires before the queued repeats are read; it must not stop.
		vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS + 1);
		expect(events).toEqual(["start"]);
		// The queued repeats arrive and keep the hold alive; a real idle gap then releases.
		feedSpaces(press, 5, REPEAT_GAP_MS);
		expect(events).toEqual(["start"]);
		vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS + 1);
		expect(events).toEqual(["start", "end"]);
	});
	test("uses a remapped printable key for PTT without intercepting Space", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setSpaceHold(["x"], handler);
		press(" ");
		feedKey(press, "x", SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);

		expect(editor.text()).toBe(" ");
		expect(events).toEqual(["start"]);
	});

	test("types and holds a printable PTT binding instead of submitting when the key is also Submit", () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.submit": ["x"] }));
		try {
			const { composer: editor, type: press, handler, events } = makeEditor();
			const onSubmit = vi.fn();
			editor.setSpaceHold(["x"], handler);
			editor.onSubmit = onSubmit;
			editor.setText("draft");

			press("x");
			expect(editor.text()).toBe("draftx");
			expect(onSubmit).not.toHaveBeenCalled();
			expect(events).toEqual([]);

			feedKey(press, "x", SPACE_HOLD_MECHANICAL_RUN + 1, REPEAT_GAP_MS);
			expect(editor.text()).toBe("draft");
			expect(onSubmit).not.toHaveBeenCalled();
			expect(events).toEqual(["start"]);
		} finally {
			setKeybindings(previous);
		}
	});

	test("keeps a synchronous inline replacement intact through a PTT hold", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setSpaceHold([":"], handler);
		editor.setAutocomplete({
			async getSuggestions() {
				return null;
			},
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
			trySyncInlineReplace(textBeforeCursor) {
				return textBeforeCursor.endsWith(":joy:") ? { replaceLen: 5, insert: "😂" } : null;
			},
		});
		editor.setText(":joy");

		feedKey(press, ":", SPACE_HOLD_MECHANICAL_RUN + 4, REPEAT_GAP_MS);

		expect(editor.text()).toBe("😂");
		expect(events).toEqual(["start"]);
	});

	test("never rolls a held key back into a draft replaced between repeats", () => {
		const { composer, type, events } = makeEditor();
		feedSpaces(type, 2, REPEAT_GAP_MS);
		composer.setText("safe");
		feedSpaces(type, 2, REPEAT_GAP_MS);
		expect(composer.text()).toBe("safe");
		expect(events).toEqual(["start"]);
	});

	test("starts a Space hold after accepting a word completion without deleting its provisional space", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setWordCompletion({
			revision: () => 0,
			wordCompletionFeedback: () => {},
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
		});
		editor.setText("The weath");
		press("\t");
		expect(editor.text()).toBe("The weather ");
		editor.setSpaceHold(["space"], handler);

		feedSpaces(press, SPACE_HOLD_MECHANICAL_RUN + 4, REPEAT_GAP_MS);

		expect(editor.text()).toBe("The weather ");
		expect(events).toEqual(["start"]);
	});

	test("keeps printable and Space input normal when the PTT key list is empty", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setSpaceHold([], handler);
		press("x");
		feedSpaces(press, 6, REPEAT_GAP_MS);

		expect(editor.text()).toBe(`x${" ".repeat(6)}`);
		expect(events).toEqual([]);
	});

	test("does not combine alternative bindings into one hold", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setSpaceHold(["x", "y"], handler);
		feedKey(press, "x", 2, REPEAT_GAP_MS);
		feedKey(press, "y", 2, REPEAT_GAP_MS);

		expect(editor.text()).toBe("xxyy");
		expect(events).toEqual([]);

		feedKey(press, "x", SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(editor.text()).toBe("xxyy");
		expect(events).toEqual(["start"]);
		vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS + 1);
		feedKey(press, "y", SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(editor.text()).toBe("xxyy");
		expect(events).toEqual(["start", "end", "start"]);
	});

	test("keeps slow taps before a later hold instead of rolling them back", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setSpaceHold(["x"], handler);
		feedKey(press, "x", 3, TAP_GAP_MS);
		expect(editor.text()).toBe("xxx");
		expect(events).toEqual([]);

		// The first press of the later hold follows another deliberate tap by a slow gap; only it
		// and the ensuing fast repeat burst belong to the held gesture.
		vi.advanceTimersByTime(TAP_GAP_MS);
		press("x");
		expect(editor.text()).toBe("xxxx");
		expect(events).toEqual([]);

		feedKey(press, "x", SPACE_HOLD_MECHANICAL_RUN + 1, REPEAT_GAP_MS);
		expect(editor.text()).toBe("xxx");
		expect(events).toEqual(["start"]);
	});

	test("resets candidate rollback across jitter before a later hold", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		editor.setSpaceHold(["x"], handler);
		feedKeyGaps(press, "x", [40, 95, 45, 100, 35, 90]);
		expect(editor.text()).toBe("x".repeat(6));
		expect(events).toEqual([]);

		feedKey(press, "x", SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(editor.text()).toBe("x".repeat(6));
		expect(events).toEqual(["start"]);
	});

	for (const enabled of [true, false])
		test("non-printable hold candidates reserve editing and action chords only when enabled: " + enabled, () => {
			for (const [id, raw] of [
				["backspace", "\x7f"],
				["delete", "\x1b[3~"],
				["enter", "\r"],
				["ctrl+a", "\x01"],
				["ctrl+w", "\x17"],
			] as const) {
				const { composer, type, handler } = makeEditor(enabled);
				composer.setSpaceHold([id], handler);
				composer.setText("word");
				if (id === "delete") composer.setCursor(0);
				const submit = vi.fn(),
					reset = vi.fn();
				composer.onSubmit = submit;
				composer.addKeyHandler(event => {
					if (event.id !== "ctrl+w") return false;
					reset();
					return true;
				});
				type(raw);
				expect(submit).toHaveBeenCalledTimes(!enabled && id === "enter" ? 1 : 0);
				expect(reset).toHaveBeenCalledTimes(!enabled && id === "ctrl+w" ? 1 : 0);
				expect(composer.text()).toBe(
					enabled ? "word" : id === "backspace" ? "wor" : id === "delete" ? "ord" : id === "enter" ? "" : "word",
				);
				if (id === "ctrl+a") expect(composer.cursor()).toBe(enabled ? 4 : 0);
			}
		});
	test("keeps the STT toggle binding separate from a remapped hold", () => {
		const { composer: editor, type: press, handler, events } = makeEditor();
		const toggle = vi.fn();
		editor.setSpaceHold(["x"], handler);
		editor.addKeyHandler(event => {
			if (event.id !== "alt+h") return false;
			toggle();
			return true;
		});
		press("\x1bh");
		expect(toggle).toHaveBeenCalledTimes(1);
		expect(events).toEqual([]);

		feedKey(press, "x", SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(events).toEqual(["start"]);
	});

	test("lets a pending character jump target the PTT key instead of typing it", () => {
		const { composer: editor, type: press, events } = makeEditor();
		editor.setText("ab cd");
		press("\x1b[H");
		press("\x1d"); // Ctrl+] — jump forward
		press(" ");

		expect(editor.text()).toBe("ab cd");
		expect(editor.cursor()).toEqual(2);
		expect(events).toEqual([]);
	});

	test("latches a hold with Backspace so releasing Space keeps recording until a Space tap", () => {
		const { composer, type, events, handler } = makeEditor();
		handler.onLatch = () => events.push("latch");
		type("h");
		type("i");
		feedSpaces(type, SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		expect(events).toEqual(["start"]);
		// Backspace during the hold latches it instead of deleting text or stopping.
		type("\x7f");
		expect(events).toEqual(["start", "latch"]);
		expect(composer.text()).toBe("hi");
		// Releasing everything no longer stops the recording.
		vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS * 4);
		expect(events).toEqual(["start", "latch"]);
		// Other keys type normally and leave it running.
		type("x");
		expect(composer.text()).toBe("hix");
		expect(events).toEqual(["start", "latch"]);
		// A fresh Space tap stops it without typing a space.
		type(" ");
		expect(events).toEqual(["start", "latch", "end"]);
		expect(composer.text()).toBe("hix");
	});

	test("swallows auto-repeat that is still arriving right after latching", () => {
		const { composer, type, events } = makeEditor();
		feedSpaces(type, SPACE_HOLD_MECHANICAL_RUN + 2, REPEAT_GAP_MS);
		type("\x7f");
		// Backspace still physically held: its repeats must neither delete nor stop.
		for (let i = 0; i < 5; i++) {
			vi.advanceTimersByTime(REPEAT_GAP_MS);
			type("\x7f");
		}
		expect(events).toEqual(["start"]);
		vi.advanceTimersByTime(SPACE_HOLD_RELEASE_MS + 1);
		// After release, a Backspace tap is the stop gesture.
		type("\x7f");
		expect(events).toEqual(["start", "end"]);
		expect(composer.text()).toBe("");
	});
});

describe("post-processing chain lock", () => {
	test("typing, Escape, paste, native edits and sends leave the preview intact until unlock", () => {
		const sent: string[] = [];
		const { composer, type } = make({ onSubmit: text => sent.push(text) });
		composer.setText("draft");
		composer.chainLocked = true;
		expect(composer.field.props()).toMatchObject({ readonly: true, sendable: false });
		type("abc", "\x1b", "\r");
		sendPaste(composer.node, composer.field, "changed");
		const path = pathTo([composer.node], composer.field);
		bubbleEvent(path, { type: "edit", key: "composer", from: 0, to: 5, text: "other", len: 5, cursor: 5 });
		bubbleEvent(path, { type: "send", key: "composer", text: "optimistic" });
		expect(composer.text()).toBe("draft");
		expect(sent).toEqual([]);
		composer.chainLocked = false;
		type("x");
		expect(composer.text()).toBe("draftx");
	});

	test("late dictation, deletion and submit cannot replace the chain's draft", () => {
		const sent: string[] = [];
		const { composer } = make({ onSubmit: text => sent.push(text) });
		composer.setText("draft");
		composer.chainLocked = true;
		composer.setVolatileText(" spoken");
		expect(composer.commitVolatileText(" spoken")).toBeUndefined();
		composer.insertText(" typed");
		composer.deleteBeforeCursor(2);
		composer.submit();
		expect(composer.text()).toBe("draft");
		expect(sent).toEqual([]);
	});
});

describe("agent mention chips", () => {
	function editor() {
		const prompt = make();
		prompt.composer.setAtomizer(agentMentionAtomizer(name => name === "Scout"));
		return prompt;
	}

	test("only a completed reachable name is atomic and its expansion remains verbatim", () => {
		const { composer, type } = editor();
		type("ask @Scout", "\x7f");
		expect(composer.text()).toBe("ask @Scou");
		type("t @Scout, ");
		expect(composer.expandedText()).toBe("ask @Scout @Scout, ");
		type("\x7f", "\x7f", "\x7f");
		expect(composer.text()).toBe("ask @Scout ");
		type("\x7f", "\x7f");
		expect(composer.text()).toBe("ask ");
	});

	test("a restored trailing mention deletes as one chip", () => {
		const { composer, type } = editor();
		composer.setCollapsedText("ping @Scout");
		type("\x7f");
		expect(composer.text()).toBe("ping ");
	});

	test("a known name inside a path or longer word never becomes an atom", () => {
		const { composer, type } = editor();
		for (const text of ['@Scout @"a @Scout b"', "@Scout @Scout/file", "@Scout @Scoutish", "@Scout @nobody", "/cmd @Scout", "!echo @Scout"]) {
			composer.setCollapsedText(text);
			const cursor = text.lastIndexOf("@") + 3;
			composer.setCursor(cursor);
			type("\x7f");
			expect(composer.text()).toBe(text.slice(0, cursor - 1) + text.slice(cursor));
		}
	});
});

describe("submission", () => {
	test("expands pastes and chips, applies the transform, keeps history", () => {
		const sent: string[] = [];
		const { composer, type } = make({ onSubmit: text => sent.push(text) });
		type("see ");
		sendPaste(composer.node, composer.field, Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n"));
		expect(composer.text()).toBe("see [Paste #1, +12 lines]");
		composer.setSubmitTransform(text => text.toUpperCase());
		type("\r");
		expect(sent).toEqual([`SEE ${Array.from({ length: 12 }, (_, i) => `L${i}`).join("\n")}`]);
		expect(composer.text()).toBe("");
		type("\x1b[A");
		expect(composer.text()).toBe("see [Paste #1, +12 lines]");
	});
	test("a transform returning undefined keeps the draft", () => {
		const { composer, type } = make({ onSubmit: () => {} });
		composer.setSubmitTransform(() => undefined);
		type("draft", "\r");
		expect(composer.text()).toBe("draft");
	});
});

describe("editing chords", () => {
	test("character jumps skip the current character, cross lines, and consume the target rather than typing it", () => {
		const { composer, type } = make({ text: "a b\nab" });
		type("\x01", "\x1b[93;7u", "a"); // Home on the last line; jump backward to the earlier 'a'.
		expect(composer.cursor()).toBe(0);
		type("\x1d", "a");
		expect(composer.cursor()).toBe(4);
		type("\x1d", "z"); // Not found: consume z, stay put.
		expect(composer.text()).toBe("a b\nab");
		expect(composer.cursor()).toBe(4);
		type("\x1d", "\x1d", "x"); // Repeating the chord disarms it.
		expect(composer.text()).toBe("a b\nxab");
	});

	test("rebound jump takes a space as a target, even with space bound to dictation", () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.editor.jumpForward": "f2" }));
		try {
			const { composer, type } = make({ text: "one two" });
			composer.setSpaceHold(["space"], { enabled: () => true, onStart() {}, onEnd() {} });
			type("\x01", "\x1bOQ", " ");
			expect(composer.cursor()).toBe(3);
			expect(composer.text()).toBe("one two");
		} finally {
			setKeybindings(previous);
		}
	});

	test("a dictation in progress keeps the draft through user submits, but its own submit trigger still works", () => {
		const busy = signal(true);
		const sent: string[] = [];
		const { composer, type } = make({ text: "speaking", dictating: busy, onSubmit: text => sent.push(text) });
		type("\r");
		composer.field.handlers.onSend?.("other", { type: "send", key: "input", text: "other" });
		expect(composer.text()).toBe("speaking");
		expect(sent).toEqual([]);
		composer.submit();
		expect(sent).toEqual(["speaking"]);
		busy.set(false);
		type("ready", "\r");
		expect(sent).toEqual(["speaking", "ready"]);
	});

	test("when Enter makes new lines and Shift+Enter sends, backslash + Enter sends without the backslash", () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.newLine": "enter", "tui.input.submit": "shift+enter" }));
		try {
			const sent: string[] = [];
			const { composer, type } = make({ onSubmit: text => sent.push(text) });
			type("one", "\r", "two\\", "\r");
			expect(sent).toEqual(["one\ntwo"]);
			expect(composer.text()).toBe("");
		} finally {
			setKeybindings(previous);
		}
	});
});

describe("raw field selection", () => {
	test("Cmd+A replaces the multiline draft even when the composer intercepts a large paste", () => {
		const { composer, type } = make({ text: "one\ntwo" });
		type("\x01"); // Ctrl+A is still line start, not select all.
		expect(composer.cursor()).toBe(4);
		type("\x1b[97;9u");
		const pasted = Array.from({ length: 14 }, (_, i) => `line ${i}`).join("\n");
		sendPaste(composer.node, composer.field, pasted);
		expect(composer.expandedText()).toBe(pasted);
		type("!");
		expect(composer.expandedText()).toBe(`${pasted}!`);
	});
	test("a push-to-talk candidate types over the selection before a hold is recognized", () => {
		const { composer, type } = make({ text: "draft" });
		composer.setSpaceHold(["space"], { enabled: () => true, onStart() {}, onEnd() {} });
		type("\x1b[97;9u", " ", "x");
		expect(composer.text()).toBe(" x");
	});
	test("an outside draft change does not revive a previous selection on undo", () => {
		const { composer, type } = make({ text: "draft" });
		type("\x1b[97;9u");
		composer.setText("changed");
		composer.undo();
		type("!");
		expect(composer.text()).toBe("draft!");
	});
});

describe("extension hooks", () => {
	test("key handlers run before the composer's bindings", () => {
		const { composer, type } = make();
		const remove = composer.addKeyHandler(k => k.id === "x");
		type("axb");
		expect(composer.text()).toBe("ab");
		remove();
		type("x");
		expect(composer.text()).toBe("abx");
	});
	test("decorations style the draft natively and in the terminal", () => {
		const { composer, type } = make();
		composer.addDecorator(text => (text.startsWith("ultra") ? [{ from: 0, to: 5, s: "accent", fx: "shimmer" }] : []));
		type("ultra");
		const editor = composer.field.props() as { decor?: unknown };
		expect(editor.decor).toEqual([{ from: 0, to: 5, s: "accent", fx: "shimmer" }]);
	});
	test("IME composition leaves no right chrome after a hardware caret, only at the end", () => {
		for (const shape of ["box", "field", "rail"]) {
			const { composer } = make({ shape, text: "語a", caret: "terminal" });
			const env = { ...corpusEnvironment("dark"), focus: () => composer.field };
			const paint = () => paintNode(env, composer.node, 20);
			const ordinary = paint();
			composer.setImeSafeCursor(true);
			const safe = paint();
			expect(safe.cursor).toEqual(ordinary.cursor);
			expect(plainRows([...safe.rows])[safe.cursor!.row]).toEndWith("語a");
			expect(safe.rows.length).toBe(ordinary.rows.length + (shape === "box" ? 1 : 0));
			composer.setCursor(0);
			expect(paint().rows).toEqual(ordinary.rows);
		}
	});

	test("shapes: registered ids draw, unknown ids fall back to box", () => {
		registerComposerShape({
			id: "test-bracket",
			sideBorders: false,
			paddingX: 0,
			sideWidth: () => 1,
			row: cx => [`[${cx.text}${cx.pad}]`],
		});
		expect(composerShape("nope").id).toBe("box");
		const { composer, type } = make({ shape: "test-bracket" });
		type("hi");
		expect(plainRows([...paintNode(corpusEnvironment("dark"), composer.node, 10).rows])).toEqual(["[hi▏     ]"]);
	});
});

describe("undo", () => {
	test("Insert recalls history; Normal offers a top-boundary motion to a waiting Ask", () => {
		const { composer, type } = make({ vim: true });
		let offers = 0;
		composer.onUpFromTop = () => { offers++; return true; };
		composer.addToHistory("previous");
		type("\x1b[A");
		expect(composer.text()).toBe("previous");
		expect(offers).toBe(0);
		type("\x1b[B", "draft", "\x1b", "k");
		expect(offers).toBe(1);
		expect(composer.text()).toBe("draft");
	});

	test("final speech is one undo unit, distinct from the preceding typed word", () => {
		const { composer, type } = make();
		type("operator");
		composer.setVolatileText(" vo");
		composer.commitVolatileText(" voice");
		expect(composer.text()).toBe("operator voice");
		type("\x1f");
		expect(composer.text()).toBe("operator");
		type("\x1f");
		expect(composer.text()).toBe("");
	});

	test("undo discards only provisional speech, including a late final, before undoing typing", () => {
		const { composer, type } = make();
		type("operator");
		composer.setVolatileText(" v");
		composer.setVolatileText(" voice");
		type("\x1f");
		expect(composer.cursor()).toBe(8);
		expect(composer.text()).toBe("operator");
		expect(composer.commitVolatileText(" voice")).toBeUndefined();
		expect(composer.text()).toBe("operator");
		type("\x1f");
		expect(composer.text()).toBe("");
	});

	test("Normal undo retracts speech before the preceding Insert session", () => {
		const { composer, type } = make({ vim: true });
		type("operator", "\x1b");
		composer.setVolatileText(" voice");
		type("u");
		expect(composer.text()).toBe("operator");
		composer.commitVolatileText(" voice");
		expect(composer.text()).toBe("operator");
		type("u");
		expect(composer.text()).toBe("");
		type("\x12");
		expect(composer.text()).toBe("operator");
	});

	test("editing inside speech adopts the text; undo and a late final keep the user's draft", () => {
		const { composer, type } = make();
		type("operator");
		composer.setVolatileText(" voice");
		composer.setCursor(11);
		type("X");
		expect(composer.text()).toBe("operator voXice");
		type("\x1f");
		expect(composer.text()).toBe("operator voice");
		composer.commitVolatileText(" voice");
		expect(composer.text()).toBe("operator voice");
	});

	test("the #undo action skips its own trigger and redoes only the underlying paste", () => {
		const { composer, type } = make({ vim: true });
		sendPaste(composer.node, composer.field, "pasted text");
		type("#undo");
		expect(composer.text()).toBe("pasted text#undo");
		composer.undo("#undo");
		expect(composer.text()).toBe("");
		expect(composer.cursor()).toBe(0);
		type("\x1b", "\x12");
		expect(composer.text()).toBe("pasted text");
	});

	test("ctrl+- undoes the intervening space separately from each word", () => {
		const { composer, type } = make();
		type("one two");
		type("\x1f");
		expect(composer.text()).toBe("one ");
		type("\x1f");
		expect(composer.text()).toBe("one");
		type("\x1f");
		expect(composer.text()).toBe("");
	});
});

describe("vim", () => {
	const vim = (text: string, keys: string): Composer => {
		const { composer, type } = make({ vim: true, text });
		type("\x1b");
		for (const ch of keys) type(ch);
		return composer;
	};
	test("operators over motions and text objects", () => {
		expect(vim("one two three", "0dw").text()).toBe("two three");
		expect(vim("one two three", "0wciwX\x1b").text()).toBe("one X three");
		expect(vim("call(a, b)", "0f(di(").text()).toBe("call()");
		expect(vim('say "hi there"', '0fhda"').text()).toBe("say");
		expect(vim("a b c d", "0d2w").text()).toBe("c d");
	});
	test("lines: dd, yy/P, J, counts", () => {
		expect(vim("a\nb\nc", "ggdd").text()).toBe("b\nc");
		expect(vim("a\nb", "ggyyP").text()).toBe("a\na\nb");
		expect(vim("a\n  b", "ggJ").text()).toBe("a b");
		expect(vim("a\nb\nc\nd", "gg2dd").text()).toBe("c\nd");
	});
	test("dot repeats the last change, u undoes it", () => {
		expect(vim("aaaa", "0x..").text()).toBe("a");
		const c = vim("abc", "0xu");
		expect(c.text()).toBe("abc");
	});
	test("visual: o swaps ends, d deletes the inclusive selection", () => {
		expect(vim("abcdef", "0lvlld").text()).toBe("aef");
		expect(vim("abcdef", "0llvlohd").text()).toBe("aef");
		const { composer, type } = make({ vim: true, text: "abcd" });
		type("\x1b", "0vl", "\x1b[97;9u", "d");
		expect(composer.text()).toBe("cd");
	});
	test("% jumps to the matching bracket", () => {
		const c = vim("(a [b] c)", "0%");
		expect(c.cursor()).toBe(8);
	});
});

describe("history recall with attachments", () => {
	const IMAGE = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
	const lines = Array.from({ length: 12 }, (_, i) => `l${i}`).join("\n");

	test("native send submits only its own prompt and keeps the displaced image draft for recall", () => {
		const { composer, type } = make();
		const persisted: string[] = [];
		composer.setHistory([], text => persisted.push(text));
		composer.insertAtom("[Image #1]", "[Image #1]", { kind: "image", image: IMAGE, link: "/tmp/shot.png" });
		composer.insertTextAttachment("draft attachment");
		const draft = composer.expandedText();
		composer.onSubmit = text => {
			expect(composer.pendingImages).toEqual([]);
			expect(composer.pendingImageLinks).toEqual([]);
			expect(composer.chips()).toEqual([]);
			composer.addToHistory(text);
		};
		bubbleEvent(pathTo([composer.node], composer.field), { type: "send", key: "composer", text: "independent" });
		expect(persisted).toEqual(["independent"]);
		expect(composer.text()).toBe("");
		type("\x1b[A");
		expect(composer.expandedText()).toBe("independent");
		expect(composer.pendingImages).toEqual([]);
		type("\x1b[A");
		expect(composer.expandedText()).toBe(draft);
		expect(composer.pendingImages).toEqual([IMAGE]);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
	});

	test("a submission the app recorded recalls with its chips, pastes and images", () => {
		const { composer, type } = make();
		const sent: string[] = [];
		composer.onSubmit = text => {
			sent.push(text);
			composer.pendingImages.length = 0;
			composer.pendingImageLinks.length = 0;
			composer.addToHistory(text);
		};
		composer.insertAtom("[Image #1]", "[Image #1]", { kind: "image", image: IMAGE, link: "/tmp/shot.png" });
		composer.insertTextAttachment("attached text");
		sendPaste(composer.node, composer.field, lines);
		type("\r");
		expect(composer.text()).toBe("");
		expect(composer.pendingImages).toHaveLength(0);

		type("\x1b[A");
		expect(composer.text()).toStartWith("[Image #1] ");
		expect(composer.pendingImages).toEqual([IMAGE]);
		expect(composer.pendingImageLinks).toEqual(["/tmp/shot.png"]);
		expect(composer.chips().map(chip => chip.kind)).toEqual(["image", "paste"]);
		type("\r");
		expect(sent[1]).toBe(sent[0]);
		expect(sent[1]).toContain("attached text");
		expect(sent[1]).toContain("l11");
	});

	test("a cleared draft recalls with its attachments; Down returns to the empty draft", () => {
		const { composer, type } = make();
		composer.insertAtom("[Image #1]", "[Image #1]", { kind: "image", image: IMAGE });
		type("look");
		composer.clearDraft();
		expect(composer.pendingImages).toHaveLength(0);
		type("\x1b[A");
		expect(composer.text()).toBe("[Image #1] look");
		expect(composer.pendingImages).toEqual([IMAGE]);
		expect(composer.chips()).toHaveLength(1);
		type("\x1b[B");
		expect(composer.text()).toBe("");
		expect(composer.pendingImages).toHaveLength(0);
	});

	test("a restored draft's images get their chip links back", async () => {
		const { composer } = make();
		const resolved: number[] = [];
		composer.setImageLinkResolver(async images => {
			resolved.push(images.length);
			return images.map((_, i) => `/blobs/${i}.png`);
		});
		composer.setDraft("see [Image #1]", [IMAGE]);
		await Promise.resolve();
		await Promise.resolve();
		expect(resolved).toEqual([1]);
		expect(composer.pendingImageLinks).toEqual(["/blobs/0.png"]);
		const [chip] = composer.chips();
		expect(chip && composer.imageLink(chip)).toBe("/blobs/0.png");
	});
});

describe("Enter on a command completion", () => {
	const provider = (items: { value: string; descriptionMatch?: boolean; disabled?: boolean }[]) => ({
		getSuggestions: (lines: string[], _line: number, col: number) => {
			const before = lines[0]!.slice(0, col);
			return before.startsWith("/") ? { items, prefix: before } : null;
		},
		applyCompletion: (lines: string[], _line: number, _col: number, item: { value: string }, prefix: string) => {
			const inserted = item.value.startsWith("/") ? item.value : `/${item.value} `;
			const text = `${lines[0]!.slice(0, lines[0]!.length - prefix.length)}${inserted}`;
			return { lines: [text], cursorLine: 0, cursorCol: text.length };
		},
	});
	const settle = async () => {
		for (let i = 0; i < 4; i++) await Promise.resolve();
	};

	test("explicit navigation can submit an optional argument that Enter would otherwise leave alone", async () => {
		const sent: string[] = [];
		const { type } = make({
			onSubmit: text => sent.push(text),
			autocomplete: {
				getSuggestions: () => ({
					prefix: "",
					items: ["pane", "window"].map(value => ({ value, preserveInputOnSubmit: true, submitsCommand: true })),
				}),
				applyCompletion: (_lines, _line, _col, item) => {
					const text = `/fork ${item.value}`;
					return { lines: [text], cursorLine: 0, cursorCol: text.length };
				},
			},
		});
		type("/fork ");
		await settle();
		type("\x1b[B", "\r");
		expect(sent).toEqual(["/fork window"]);
	});

	test("an attached argument marked ready runs on Enter but Tab only inserts it", async () => {
		for (const accept of ["\t", "\r"]) {
			const sent: string[] = [];
			const { composer, type } = make({
				onSubmit: text => sent.push(text),
				autocomplete: {
					getSuggestions: () => ({ prefix: "r", items: [{ value: "run", submitsCommand: true }] }),
					applyCompletion: () => ({ lines: ["/pick:run"], cursorLine: 0, cursorCol: 9 }),
				},
			});
			type("/pick:r");
			await settle();
			type(accept);
			expect(sent).toEqual(accept === "\r" ? ["/pick:run"] : []);
			expect(composer.text()).toBe(accept === "\r" ? "" : "/pick:run");
		}
	});

	test("disabled rows cannot replace a typed command or take Tab away from an open popup", async () => {
		const { composer, type } = make({ autocomplete: provider([{ value: "blocked", disabled: true }]) });
		let handoffs = 0;
		composer.onUnclaimedTab = () => { handoffs++; return true; };
		type("/b");
		await settle();
		expect(composer.completing()).toBe(true);
		type("\t");
		expect(composer.text()).toBe("/b");
		expect(handoffs).toBe(0);
	});

	test("runs the picked command in one keypress", async () => {
		const sent: string[] = [];
		const { composer, type } = make({
			onSubmit: text => sent.push(text),
			autocomplete: provider([{ value: "settings" }]),
		});
		type("/sett");
		await settle();
		expect(composer.completing()).toBe(true);
		type("\r");
		expect(sent).toEqual(["/settings "]);
		expect(composer.text()).toBe("");
	});

	test("sends the typed text over an untouched description-only hit", async () => {
		const sent: string[] = [];
		const { composer, type } = make({
			onSubmit: text => sent.push(text),
			autocomplete: provider([{ value: "model", descriptionMatch: true }]),
		});
		type("/xyz");
		await settle();
		expect(composer.completing()).toBe(true);
		type("\r");
		expect(sent).toEqual(["/xyz"]);
	});

	test("paged and remapped keys choose a completion without sending the draft", async () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.tab": "f2", "tui.select.pageDown": "f3" }));
		try {
			const sent: string[] = [];
			const { composer, type } = make({
				autocomplete: provider(["one", "two", "three", "four"].map(value => ({ value }))),
				autocompleteMaxVisible: 2,
				onSubmit: text => sent.push(text),
			});
			type("/");
			await settle();
			type("\x1bOR", "\x1bOQ"); // F3, F2.
			expect(composer.text()).toBe("/three ");
			expect(sent).toEqual([]);
		} finally {
			setKeybindings(previous);
		}
	});

	test("Tab never replaces text with a result from before the latest edit", async () => {
		const { promise, resolve } = Promise.withResolvers<null>();
		const source = provider([{ value: "settings" }]);
		const { composer, type } = make({
			autocomplete: {
				...source,
				getSuggestions: (lines, line, col) => (col > 2 ? promise : source.getSuggestions(lines, line, col)),
			},
		});
		type("/s");
		await settle();
		type("x", "\t");
		expect(composer.text()).toBe("/sx");
		resolve(null);
		await settle();
		expect(composer.completing()).toBe(false);
	});
	test("only completes an absolute path", async () => {
		const sent: string[] = [];
		const { composer, type } = make({
			onSubmit: text => sent.push(text),
			autocomplete: provider([{ value: "/usr/" }]),
		});
		type("/us");
		await settle();
		type("\r");
		expect(sent).toEqual([]);
		expect(composer.text()).toBe("/usr/");
	});
});

describe("a paste ending in an @ token", () => {
	const autocomplete = fixtureProvider({ commands: [], files: [{ value: "docs/alice-notes.md" }] });

	test("Enter sends the pasted text instead of completing a file", async () => {
		const sent: string[] = [];
		const { composer, type } = make({ onSubmit: text => sent.push(text), autocomplete });
		sendPaste(composer.node, composer.field, "please reply to @alice");
		await settle();
		expect(composer.completing()).toBe(false);
		type("\r");
		expect(sent).toEqual(["please reply to @alice"]);
	});

	test("closes a popup the typed token opened; typing after the paste completes again", async () => {
		const { composer, type } = make({ autocomplete });
		type("@ali");
		await settle();
		expect(composer.completing()).toBe(true);
		sendPaste(composer.node, composer.field, "ce");
		await settle();
		expect(composer.completing()).toBe(false);
		type("-");
		await settle();
		expect(composer.completing()).toBe(true);
	});
});

describe("the completion popup's items", () => {
	const settle = async () => {
		for (let i = 0; i < 4; i++) await Promise.resolve();
	};
	const items = [
		{
			value: "/tmp/work/notes.md",
			label: "notes.md",
			description: "work/notes.md",
			nativeDetail: "/tmp/work",
			iconName: "file",
		},
		{
			value: "/tmp/work/notes.model",
			label: "notes.model",
			description: "Model: demo/demo",
			nativeDetail: "Switch model",
			state: "demo/demo",
		},
	];
	const autocomplete = {
		getSuggestions: (lines: string[], _line: number, col: number) => ({ items, prefix: lines[0]!.slice(0, col) }),
		applyCompletion: (lines: string[], line: number, col: number) => ({ lines, cursorLine: line, cursorCol: col }),
	};
	/** The popup's item nodes, in order. */
	const popupItems = (composer: Composer) => {
		const list = composer.node
			.children()
			.find(node => node.kind === "overlay")
			?.children()[0]
			?.children()[0];
		return list?.children().map(node => node.props()) ?? [];
	};

	test("mark the typed last path segment and carry the provider's native detail and state", async () => {
		const { composer, type } = make({ autocomplete });
		type("/tmp/work/Notes.m");
		await settle();
		expect(popupItems(composer)).toMatchObject([
			{
				icon: "file",
				label: [{ s: "mark", t: "notes.m" }, { t: "d" }],
				detail: [{ s: "muted", t: "/tmp/work" }],
			},
			{
				label: [{ s: "mark", t: "notes.m" }, { t: "odel" }],
				detail: [{ s: "muted", t: "Switch model" }],
				value: [{ s: "muted", t: "demo/demo" }],
			},
		]);
		type("d");
		await settle();
		// A label typed whole is one marked span, with no empty rest.
		expect(popupItems(composer)[0]).toMatchObject({ label: [{ s: "mark", t: "notes.md" }] });
	});

	test("keep the provider's description in terminal rows", async () => {
		const { composer, type } = make({ autocomplete });
		type("/tmp/work/n");
		await settle();
		const rows = plainRows([...paintNode(corpusEnvironment("dark"), composer.node, 80).rows]).join("\n");
		expect(rows).toContain("Model: demo/demo");
		expect(rows).toContain("work/notes.md");
		expect(rows).not.toContain("Switch model");
	});
});

describe("a composer talking to a /btw note", () => {
	test("says so in its role and leads the line with a chip that goes back to the chat", () => {
		const { composer } = make();
		composer.setState({ btw: true });
		expect(composer.node.props()).toMatchObject({ role: "omp.editor.btw" });
		const line = composer.node.children().find(node => node.key() === "line");
		const [chip, field] = line ? line.children() : [];
		expect(chip?.props()).toMatchObject({
			role: "omp.composer.mode",
			title: "Asking the side question · back to the chat  esc",
			actions: { click: "btw.dismiss" },
		});
		expect(chip?.children()[0]?.props()).toMatchObject({ spans: [{ s: "accent", t: "btw" }] });
		expect(field?.kind).toBe("editor");
		composer.setState({});
		expect(composer.node.props()).toMatchObject({ role: "omp.editor" });
		expect(line?.children()).toHaveLength(1);
	});
});

describe("a `?` draft", () => {
	test("is a btw question: the composer's role says so, the chip stands in for the sigil, the text stays prose", () => {
		const { composer } = make({ text: "? what is this" });
		composer.setState({ shell: { kind: "btw", excluded: false } });
		expect(composer.node.props()).toMatchObject({ role: "omp.editor.btw-ask" });
		const line = composer.node.children().find(node => node.key() === "line");
		const [chip, field] = line ? line.children() : [];
		expect(chip?.props()).toMatchObject({ role: "omp.composer.mode", title: "Asks a /btw side question" });
		expect(chip?.children()[0]?.props()).toMatchObject({ spans: [{ s: "btwMode", t: "btw" }] });
		expect(field?.props()).toMatchObject({ decor: [{ from: 0, to: 2, s: "hide" }] });
		expect(field?.props()).not.toHaveProperty("lang", expect.anything());
	});
});
