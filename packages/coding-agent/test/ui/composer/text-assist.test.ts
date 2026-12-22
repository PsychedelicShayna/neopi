import { afterEach, describe, expect, it, vi } from "bun:test";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { Composer, type ComposerWordCompletion } from "../../../src/ui/composer/composer";
import { MacOSSpellingProvider, type SpellingBackend } from "../../../src/modes/view-model/prompt/macos-spelling";
import { attachSpelling } from "../../../src/ui/composer/spelling";
import { key, sendKey, settle } from "./harness";
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});
function make() {
	return createRoot(close => {
		cleanup.push(close);
		const editor = new Composer();
		paint(editor, 60);
		return editor;
	});
}
function type(editor: Composer, raw: string) {
	sendKey(editor.node, editor.field, key(raw));
}
function paint(editor: Composer, width: number) {
	return plainRows([...paintNode(corpusEnvironment("dark"), editor.node, width).rows]).join("\n");
}
describe("Editor text assistance", () => {
	it("accepts word completion at end of line with a trailing space", () => {
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			wordCompletionFeedback: vi.fn(),
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath");

		expect(paint(editor, 40)).toContain("er");
		type(editor, "\t");

		expect(editor.text()).toBe("The weather ");
		expect(editor.cursor()).toBe(12);
	});
	it("reports Tab acceptance with the state the ghost was shown for", () => {
		const feedback: Array<[string, number, string, boolean]> = [];
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
			wordCompletionFeedback: (lines, line, col, suggestion, accepted) => {
				feedback.push([lines[line] ?? "", col, suggestion, accepted]);
			},
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath");

		type(editor, "\t");

		expect(feedback).toEqual([["The weath", 9, "er", true]]);
	});

	it("reports a ghost as typed past only when a typed character diverges from it", () => {
		const feedback: Array<[string, string, boolean]> = [];
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			getWordCompletion: (lines, line, col) => {
				const typed = (lines[line] ?? "").slice(0, col);
				if (typed.endsWith("weath")) return "er";
				if (typed.endsWith("weathe")) return "r";
				return null;
			},
			wordCompletionFeedback: (lines, line, col, suggestion, accepted) => {
				feedback.push([(lines[line] ?? "").slice(0, col), suggestion, accepted]);
			},
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath");

		type(editor, "e");
		expect(feedback).toEqual([]);
		type(editor, "d");

		expect(editor.text()).toBe("The weathed");
		expect(feedback).toEqual([["The weathe", "r", false]]);
	});

	it("resolves the provisional space from Tab accept against the next keystroke", () => {
		const cases: Array<[keys: string[], text: string]> = [
			[["."], "The weather."],
			[[")"], "The weather)"],
			[["-", "l"], "The weather-l"],
			[[" ", "-"], "The weather -"],
			[["\n", "i"], "The weather\ni"],
			[[" ", "i"], "The weather i"],
			[[" ", " "], "The weather  "],
			[["i"], "The weather i"],
			[['"'], 'The weather "'],
			[["\x1b[D", "\x1b[C", "."], "The weather ."],
		];
		for (const [keys, text] of cases) {
			const assist: ComposerWordCompletion = {
				revision: () => 0,
				wordCompletionFeedback: vi.fn(),
				getWordCompletion: (lines, line, col) =>
					(lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null,
			};
			const editor = make();
			editor.setWordCompletion(assist);
			editor.setText("The weath");

			type(editor, "\t");
			for (const key of keys) type(editor, key);

			expect(editor.text()).toBe(text);
		}
	});

	it("undoes punctuation typed over the provisional space back to the accepted word and space", () => {
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			wordCompletionFeedback: vi.fn(),
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath");

		type(editor, "\t");
		type(editor, ".");
		type(editor, "\x1f"); // Ctrl+_ (undo)

		expect(editor.text()).toBe("The weather ");
	});

	it("accepts word completion with right arrow at end of line without a trailing space", () => {
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			wordCompletionFeedback: vi.fn(),
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath");

		type(editor, "\x1b[C");
		type(editor, "s");

		expect(editor.text()).toBe("The weathers");
	});

	it("keeps right arrow as movement mid-line even when a word completion exists", () => {
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			wordCompletionFeedback: vi.fn(),
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath end");
		type(editor, "\x01"); // Ctrl+A
		for (let i = 0; i < 9; i++) type(editor, "\x1b[C"); // after "weath"

		type(editor, "\x1b[C");

		expect(editor.text()).toBe("The weath end");
		expect(editor.cursor()).toBe(10);
	});

	it("neither accepts nor reports a mid-line word completion, which is never rendered", () => {
		const feedback: string[] = [];
		const assist: ComposerWordCompletion = {
			revision: () => 0,
			getWordCompletion: (lines, line, col) => ((lines[line] ?? "").slice(0, col).endsWith("weath") ? "er" : null),
			wordCompletionFeedback: (_lines, _line, _col, suggestion) => {
				feedback.push(suggestion);
			},
		};
		const editor = make();
		editor.setWordCompletion(assist);
		editor.setText("The weath)");
		type(editor, "\x1b[D");

		type(editor, "\t");
		type(editor, "x");

		expect(editor.text()).toBe("The weathx)");
		expect(feedback).toEqual([]);
	});
});

describe("Editor spelling", () => {
	function spelling(backend: Partial<SpellingBackend> = {}) {
		const editor = make();
		const service = new MacOSSpellingProvider({
			isAvailable: () => true,
			checkSpelling: async text => (text.startsWith("recieved") ? [{ start: 0, length: 8 }] : []),
			autocorrectWord: async (text, start, len) => (text.slice(start, start + len) === "teh" ? "the" : null),
			spellingGuesses: async () => ["received", "relieved"],
			...backend,
		});
		cleanup.push(
			attachSpelling(editor, service, {
				features: () => ({ typoDetection: true, autocorrect: true }),
				isSuggestionsKey: key => key.id === "ctrl+.",
			}),
		);
		paint(editor, 40);
		return editor;
	}
	it("applies autocorrection only after the provider returns a boundary replacement", async () => {
		const editor = spelling();
		editor.setText("I typed teh");
		await settle();
		expect(editor.text()).toBe("I typed teh");
		type(editor, " ");
		await settle();
		expect(editor.text()).toBe("I typed the ");
	});
	for (const stale of [false, true])
		it(
			stale
				? "drops an async autocorrection when the user types before it resolves"
				: "applies an async autocorrection and notifies the host when the document is untouched",
			async () => {
				const correction = Promise.withResolvers<string | null>();
				const editor = spelling({ autocorrectWord: () => correction.promise });
				const applied: string[] = [];
				createRoot(close => {
					cleanup.push(close);
					effect(() => {
						const draft = editor.text();
						if (draft === "I typed the ") applied.push(draft);
					});
				});
				editor.setText("I typed teh");
				type(editor, " ");
				expect(editor.text()).toBe("I typed teh ");
				if (stale) type(editor, "x");
				correction.resolve("the");
				await settle();
				expect(editor.text()).toBe(stale ? "I typed teh x" : "I typed the ");
				expect(applied).toEqual(stale ? [] : ["I typed the "]);
			},
		);
	for (const right of [false, true])
		it(
			right
				? "applies the selected spelling replacement with right arrow at end of line"
				: "opens spelling replacements with Ctrl+. and applies the selected word",
			async () => {
				const editor = spelling();
				editor.setText(right ? "recieved" : "recieved ");
				type(editor, "\x1b[46;5u");
				await settle();
				expect(editor.completing()).toBeTrue();
				expect(paint(editor, 40)).toContain("received");
				type(editor, right ? "\x1b[C" : "\t");
				expect(editor.text()).toBe(right ? "received" : "received ");
				expect(editor.cursor()).toBe(right ? 8 : 9);
			},
		);
	it("opens async spelling replacements", async () => {
		const guesses = Promise.withResolvers<string[]>();
		const editor = spelling({ spellingGuesses: () => guesses.promise });
		editor.setText("recieved ");
		type(editor, "\x1b[46;5u");
		await settle();
		expect(editor.completing()).toBeFalse();
		guesses.resolve(["received", "relieved"]);
		await settle();
		expect(editor.completing()).toBeTrue();
		expect(paint(editor, 40)).toContain("received");
	});
});

describe("Editor prediction", () => {
	it("shows the prediction instead of the placeholder and inserts it on Tab without submitting", () => {
		const editor = make();
		const submitted: string[] = [];
		editor.onSubmit = text => {
			submitted.push(text);
		};
		editor.setPlaceholder("Ask anything");
		editor.setPredictions({ choices: () => ["run the tests"], shown: vi.fn(), accepted: vi.fn() });

		const frame = paint(editor, 60);
		expect(frame).toContain("run the tests");
		expect(frame).not.toContain("Ask anything");

		type(editor, "\t");

		expect(editor.text()).toBe("run the tests");
		expect(editor.cursor()).toBe(13);
		expect(submitted).toEqual([]);
	});

	it("offers the untyped rest while the draft is a prefix and drops it once the draft diverges", () => {
		const editor = make();
		editor.setPredictions({ choices: () => ["run the tests"], shown: vi.fn(), accepted: vi.fn() });
		for (const char of "run") type(editor, char);

		expect(paint(editor, 60)).toContain(" the tests");
		type(editor, "\t");
		expect(editor.text()).toBe("run the tests");

		const diverged = make();
		diverged.setPredictions({ choices: () => ["run the tests"], shown: vi.fn(), accepted: vi.fn() });
		for (const char of "rx") type(diverged, char);

		expect(paint(diverged, 60)).not.toContain("the tests");
		type(diverged, "\t");
		expect(diverged.text()).toBe("rx");
	});

	it("accepts the prediction with Right at line end and keeps Right as cursor motion mid-line", () => {
		const editor = make();
		editor.setPredictions({ choices: () => ["run the tests"], shown: vi.fn(), accepted: vi.fn() });
		for (const char of "run") type(editor, char);

		type(editor, "\x1b[D");
		type(editor, "\x1b[C");
		expect(editor.text()).toBe("run");
		expect(editor.cursor()).toBe(3);

		type(editor, "\x1b[C");
		expect(editor.text()).toBe("run the tests");
		expect(editor.cursor()).toBe(13);
	});

	it("paints the first prediction the draft is a prefix of and reports its index when inserted", () => {
		const editor = make();
		const accepted: number[] = [];
		editor.setPredictions({
			choices: () => ["run the tests", "ship it", "show the diff"],
			shown: vi.fn(),
			accepted: index => accepted.push(index),
		});

		expect(paint(editor, 60)).toContain("run the tests");
		for (const char of "sh") type(editor, char);
		expect(paint(editor, 60)).toContain("ip it");
		type(editor, "\t");

		expect(editor.text()).toBe("ship it");
		expect(accepted).toEqual([1]);
	});

	it("opens every prediction on Tab over an inserted one and swaps the whole line without submitting", () => {
		const editor = make();
		const submitted: string[] = [];
		const accepted: number[] = [];
		editor.onSubmit = text => {
			submitted.push(text);
		};
		editor.setPredictions({
			choices: () => ["run the tests", "ship it", "show the diff"],
			shown: vi.fn(),
			accepted: index => accepted.push(index),
		});

		type(editor, "\t");
		expect(editor.text()).toBe("run the tests");
		expect(paint(editor, 60)).toContain("2 more");

		type(editor, "\t");
		expect(editor.completing()).toBeTrue();
		const list = paint(editor, 60);
		expect(list).toContain("ship it");
		expect(list).toContain("show the diff");
		type(editor, "\x1b[B");
		type(editor, "\r");

		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("ship it");
		expect(editor.cursor()).toBe(7);
		expect(submitted).toEqual([]);
		expect(accepted).toEqual([0, 1]);
	});

	it("opens the list over an inserted prediction that prefixes a longer one instead of extending it", () => {
		const editor = make();
		const accepted: number[] = [];
		editor.setPredictions({
			choices: () => ["run the tests", "run the tests and fix failures", "ship it"],
			shown: vi.fn(),
			accepted: index => accepted.push(index),
		});

		type(editor, "\t");
		expect(editor.text()).toBe("run the tests");
		const frame = paint(editor, 60);
		expect(frame).toContain("2 more");
		expect(frame).not.toContain("fix failures");

		type(editor, "\t");
		expect(editor.completing()).toBeTrue();
		expect(editor.text()).toBe("run the tests");
		type(editor, "\x1b[B");
		type(editor, "\r");

		expect(editor.text()).toBe("run the tests and fix failures");
		expect(accepted).toEqual([0, 1]);
	});

	it("restores the longer ghost after a speech preview changes an accepted prediction", () => {
		const editor = make();
		editor.setPredictions({
			choices: () => ["run the tests", "run the tests and fix failures", "ship it"],
			shown: vi.fn(),
			accepted: vi.fn(),
		});
		type(editor, "\t");
		expect(editor.text()).toBe("run the tests");
		expect(paint(editor, 60)).not.toContain(" and fix failures");

		const changes: string[] = [];
		createRoot(close => {
			cleanup.push(close);
			effect(() => {
				changes.push(editor.text());
			});
		});
		changes.length = 0;
		editor.setVolatileText(" soon");
		editor.setVolatileText("");
		expect(changes).toEqual(["run the tests soon", "run the tests"]);
		expect(editor.text()).toBe("run the tests");
		expect(paint(editor, 60)).toContain(" and fix failures");

		type(editor, "\t");
		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("run the tests and fix failures");
	});

	it("keeps the ghost of a longer prediction over a typed draft that equals a shorter one", () => {
		const editor = make();
		const accepted: number[] = [];
		editor.setPredictions({
			choices: () => ["run the tests", "run the tests and fix failures", "ship it"],
			shown: vi.fn(),
			accepted: index => accepted.push(index),
		});
		for (const char of "run the tests") type(editor, char);

		const frame = paint(editor, 60);
		expect(frame).toContain(" and fix failures");
		expect(frame).not.toContain("more");
		type(editor, "\t");
		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("run the tests and fix failures");
		expect(accepted).toEqual([1]);

		// Deleting back to the shorter prediction is typing again: its ghost returns.
		for (let i = 0; i < " and fix failures".length; i++) type(editor, "\x7f");
		expect(paint(editor, 60)).toContain(" and fix failures");
	});

	it("does not report an accept when the list picks the line already in the buffer", () => {
		const editor = make();
		const accepted: number[] = [];
		editor.setPredictions({
			choices: () => ["run the tests", "ship it"],
			shown: vi.fn(),
			accepted: index => accepted.push(index),
		});
		for (const char of "ship it") type(editor, char);

		type(editor, "\t");
		expect(editor.completing()).toBeTrue();
		type(editor, "\r");

		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("ship it");
		expect(accepted).toEqual([]);
	});

	it("keeps the line when the alternatives list is dismissed or typed over", () => {
		const editor = make();
		const accepted: number[] = [];
		editor.setPredictions({
			choices: () => ["run the tests", "ship it"],
			shown: vi.fn(),
			accepted: index => accepted.push(index),
		});
		editor.setText("ship it");

		type(editor, "\t");
		expect(editor.completing()).toBeTrue();
		type(editor, "\x1b");
		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("ship it");

		type(editor, "\t");
		type(editor, "!");
		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("ship it!");
		expect(accepted).toEqual([]);
	});

	it("offers no list or hint for a lone prediction", () => {
		const editor = make();
		editor.setPredictions({ choices: () => ["run the tests"], shown: vi.fn(), accepted: vi.fn() });
		editor.setText("run the tests");

		expect(paint(editor, 60)).not.toContain("more");
		type(editor, "\t");
		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("run the tests");
	});
});
it("does not accept or report a word hidden by prediction alternatives", () => {
	const editor = make(),
		feedback = vi.fn();
	editor.setWordCompletion({ revision: () => 0, getWordCompletion: () => "er", wordCompletionFeedback: feedback });
	editor.setPredictions({ choices: () => ["The weath", "Alternate"], shown: vi.fn(), accepted: vi.fn() });
	editor.setText("The weath");
	expect(paint(editor, 60)).toContain("1 more");
	type(editor, "\x1b[C");
	expect(editor.text()).toBe("The weath");
	type(editor, "d");
	expect(feedback).not.toHaveBeenCalled();
});
it("does not accept or report a word hidden by an argument hint", () => {
	const editor = make(),
		feedback = vi.fn();
	editor.setAutocomplete({
		getSuggestions: () => null,
		applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		getInlineHint: () => " <arg>",
	});
	editor.setWordCompletion({ revision: () => 0, getWordCompletion: () => "er", wordCompletionFeedback: feedback });
	editor.setText("The weath");
	expect(paint(editor, 60)).toContain("<arg>");
	type(editor, "\x1b[C");
	expect(editor.text()).toBe("The weath");
	type(editor, "d");
	expect(feedback).not.toHaveBeenCalled();
});
