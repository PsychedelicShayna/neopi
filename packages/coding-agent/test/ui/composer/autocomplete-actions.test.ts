import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	findLeadingSlashCommandStart,
} from "../../../src/autocomplete/autocomplete";
import { applyEmojiCompletion, getEmojiSuggestions } from "../../../src/autocomplete/emoji";
import { restoreDetachedDraft } from "../../../src/slash-commands/helpers/draft";
import { Composer } from "../../../src/ui/composer";
import type { RichText } from "@oh-my-pi/pi-wire";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { key as decode, sendKey, settle } from "./harness";

// Composer hands raw whitespace to the host; InputController trims only at command dispatch.
const dispose: (() => void)[] = [];
afterEach(() => {
	for (const close of dispose.splice(0)) close();
});
function make(vim = false) {
	return createRoot(close => {
		dispose.push(close);
		const composer = new Composer({ vim });
		rows(composer);
		return composer;
	});
}
function rows(composer: Composer) {
	return plainRows([...paintNode(corpusEnvironment("dark"), composer.node, 80).rows]);
}
function type(composer: Composer, raw: string) {
	for (const part of raw.startsWith("\x1b") ? [raw] : raw) sendKey(composer.node, composer.field, decode(part));
}
function untilAutocompleteShown(composer: Composer): Promise<void> {
	if (composer.completing()) return Promise.resolve();
	return new Promise(resolve =>
		createRoot(close => {
			dispose.push(close);
			effect(() => {
				if (composer.completing()) {
					close();
					resolve();
				}
			});
		}),
	);
}
describe("Editor async autocomplete scheduling", () => {
	it("falls back to Tab and cursor movement when the @ filter empties the popup", async () => {
		const items = [
			{ label: "alpha.ts", value: "@alpha.ts" },
			{ label: "beta.ts", value: "@beta.ts" },
		];
		const base = new CombinedAutocompleteProvider();
		const forcedItems = [{ label: "zeta.ts", value: "@zeta.ts" }];
		const pending: Array<PromiseWithResolvers<{ items: AutocompleteItem[]; prefix: string } | null>> = [];
		// Prime the zero-candidate state: `@` opens the popup, then the narrowing filter (`z`,
		// see Composer autocomplete refresh) empties the list, hiding the still-open popup.
		const primed = async (): Promise<Composer> => {
			const editor = make();
			editor.setAutocomplete({
				async getSuggestions(lines, cursorLine, _cursorCol, signal) {
					if (lines[cursorLine] === "@") return { items, prefix: "@" };
					// The refresh stays pending until a newer request (Tab's fallback) aborts it.
					const deferred = Promise.withResolvers<{ items: AutocompleteItem[]; prefix: string } | null>();
					signal?.addEventListener("abort", () => deferred.resolve(null));
					pending.push(deferred);
					return deferred.promise;
				},
				// Reached only by Tab's fallback path (Composer explicit Tab).
				async getForceFileSuggestions(lines, cursorLine) {
					if (lines[cursorLine] !== "@z") return null;
					return { items: forcedItems, prefix: "@z" };
				},
				applyCompletion: base.applyCompletion.bind(base),
			});
			type(editor, "@");
			await untilAutocompleteShown(editor);
			type(editor, "z");
			expect(editor.completing()).toBeFalse();
			return editor;
		};
		try {
			// Tab: falls back to the normal completion path instead of being swallowed.
			const tab = await primed();
			const forced = untilAutocompleteShown(tab);
			type(tab, "\t");
			await forced;
			expect(tab.text()).toBe("@z");
			type(tab, "\t");
			expect(tab.text()).toBe("@zeta.ts ");

			// Right arrow at end of line: the key reaches normal cursor movement instead of being
			// trapped; the cursor already sits at the line end, so it stays put.
			const arrow = await primed();
			type(arrow, "\x1b[C");
			expect(arrow.completing()).toBeFalse();
			expect(arrow.text()).toBe("@z");
			expect(arrow.cursor()).toBe(2);
		} finally {
			for (const deferred of pending) deferred.resolve(null);
		}
	});

	it("keeps only the latest request queued while the provider is busy", async () => {
		const requests: Array<{
			text: string;
			signal: AbortSignal | undefined;
			result: PromiseWithResolvers<{ items: AutocompleteItem[]; prefix: string } | null>;
		}> = [];
		const secondStarted = Promise.withResolvers<void>();
		const editor = make();
		editor.setAutocomplete({
			getSuggestions(lines, cursorLine, cursorCol, signal) {
				const result = Promise.withResolvers<{ items: AutocompleteItem[]; prefix: string } | null>();
				requests.push({
					text: (lines[cursorLine] ?? "").slice(0, cursorCol),
					signal,
					result,
				});
				if (requests.length === 2) secondStarted.resolve();
				return result.promise;
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});

		for (const char of "@abcd") {
			type(editor, char);
			await Promise.resolve();
		}

		expect(requests).toHaveLength(1);
		expect(requests[0]?.signal?.aborted).toBeTrue();
		requests[0]?.result.resolve(null);
		await secondStarted.promise;
		expect(requests).toHaveLength(2);
		expect(requests[1]?.text).toBe("@abcd");
		expect(requests[1]?.signal?.aborted).toBeFalse();

		requests[1]?.result.resolve({
			items: [{ label: "abcde.ts", value: "abcde.ts" }],
			prefix: "@abcd",
		});
		await settle();
		expect(editor.completing()).toBeTrue();
	});

	it("narrows a stale @ list to the typed token while the refresh is pending", async () => {
		const editor = make();
		editor.setAutocomplete({
			getSuggestions(lines, cursorLine, cursorCol) {
				const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
				if (text !== "@") return Promise.withResolvers<null>().promise;
				return Promise.resolve({
					items: ["@.cache/", "@other/", "@widget-app/"].map(value => ({ value, label: value.slice(1) })),
					prefix: "@",
				});
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};

		const bareRows = rows(editor).length;
		const shown = untilAutocompleteShown(editor);
		type(editor, "@");
		await shown;
		for (const char of "widget") type(editor, char);

		const narrowed = rows(editor).join("\n");
		expect(narrowed).toContain("widget-app/");
		expect(narrowed).not.toContain(".cache/");
		expect(narrowed).not.toContain("other/");

		// No candidate left: the popup renders no rows (no placeholder) until the refresh lands.
		type(editor, "x");
		expect(rows(editor)).toHaveLength(bareRows);
		type(editor, "\r");
		expect(submitted).toBe("@widgetx");
	});

	it("accepts the selected stale @ completion for a quoted path containing spaces", async () => {
		const base = new CombinedAutocompleteProvider();
		const refresh = Promise.withResolvers<{ items: AutocompleteItem[]; prefix: string } | null>();
		let requests = 0;
		const editor = make();
		editor.setAutocomplete({
			getSuggestions(_lines, _cursorLine, _cursorCol, signal) {
				requests += 1;
				if (requests === 1) {
					return Promise.resolve({
						items: [
							{ label: "obsidian calendar/", value: '@"~/0. before/obsidian calendar/' },
							{ label: "obsidian/", value: '@"~/0. before/obsidian/' },
						],
						prefix: "@",
					});
				}
				signal?.addEventListener("abort", () => refresh.resolve(null));
				return refresh.promise;
			},
			applyCompletion: base.applyCompletion.bind(base),
		});

		const shown = untilAutocompleteShown(editor);
		type(editor, "@");
		await shown;
		type(editor, '"~/0. before/ob');
		type(editor, "\x1b[B");
		type(editor, "\t");

		expect(editor.text()).toBe('@"~/0. before/obsidian/');
		expect(editor.completing()).toBeFalse();
	});

	it("drops a hidden @ popup on Escape so its pending refresh never appears", async () => {
		const editor = make();
		const refresh = Promise.withResolvers<{ items: AutocompleteItem[]; prefix: string } | null>();
		const refreshStarted = Promise.withResolvers<void>();
		editor.setAutocomplete({
			getSuggestions(lines, cursorLine, cursorCol, signal) {
				const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
				if (text === "@")
					return Promise.resolve({ items: [{ value: "@alpha.ts", label: "alpha.ts" }], prefix: "@" });
				refreshStarted.resolve();
				signal?.addEventListener("abort", () => refresh.resolve(null));
				return refresh.promise;
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});

		const shown = untilAutocompleteShown(editor);
		type(editor, "@");
		await shown;
		type(editor, "z");
		await refreshStarted.promise;
		expect(editor.completing()).toBeFalse();

		type(editor, "\x1b");
		expect(await refresh.promise).toBeNull();
		expect(editor.completing()).toBeFalse();
		expect(editor.text()).toBe("@z");
	});

	it("shows interim suggestions a slow provider reports before resolving", async () => {
		const editor = make();
		editor.setAutocomplete({
			getSuggestions(lines, cursorLine, cursorCol, _signal, onPartial) {
				const prefix = (lines[cursorLine] ?? "").slice(0, cursorCol);
				onPartial?.({ items: [{ value: "@widget-app/", label: "widget-app/" }], prefix });
				return Promise.withResolvers<null>().promise;
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});

		editor.setText("@widget");
		const shown = untilAutocompleteShown(editor);
		type(editor, "\t");
		await shown;

		expect(rows(editor).join("\n")).toContain("widget-app/");
	});
});

describe("Editor autocomplete after the cursor leaves the trigger token", () => {
	const emojiProvider: AutocompleteProvider = {
		async getSuggestions(lines, cursorLine, cursorCol) {
			return getEmojiSuggestions((lines[cursorLine] ?? "").slice(0, cursorCol));
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return applyEmojiCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
	};

	async function editorWithEmojiPopup(): Promise<{ editor: Composer; submitted: string[]; label: string }> {
		const editor = make();
		const submitted: string[] = [];
		editor.onSubmit = text => {
			submitted.push(text);
		};
		editor.setAutocomplete(emojiProvider);
		for (const char of "nice :D") type(editor, char);
		await untilAutocompleteShown(editor);
		// A row of the `:D` emoji list; the first row's label is reflowed by the list renderer.
		const label = ":dagger:";
		expect(rows(editor).join("\n")).toContain(label);
		return { editor, submitted, label };
	}

	it.each([
		["Shift+Enter (kitty)", "\x1b[13;2u"],
		["Ctrl+Enter (kitty)", "\x1b[13;5u"],
		["Shift+Enter (legacy)", "\x1b[13;2~"],
		["Alt+Enter", "\x1b\r"],
	])("closes the popup on %s so Enter then submits without a stale list", async (_name, key) => {
		const { editor, submitted, label } = await editorWithEmojiPopup();

		type(editor, key);
		expect(editor.text()).toBe("nice :D\n");
		expect(editor.completing()).toBeFalse();
		expect(rows(editor).join("\n")).not.toContain(label);

		type(editor, "\r");
		expect(submitted).toEqual(["nice :D\n"]);
	});

	it.each([
		["Left", "\x1b[D"],
		["Home", "\x1b[H"],
		["Ctrl+A", "\x01"],
	])("closes the popup when %s moves the cursor off the token", async (_name, key) => {
		const { editor, label } = await editorWithEmojiPopup();

		type(editor, key);
		expect(editor.completing()).toBeFalse();
		expect(rows(editor).join("\n")).not.toContain(label);
		expect(editor.text()).toBe("nice :D");
	});
});

class ModelMentionProvider implements AutocompleteProvider {
	readonly requests: string[] = [];

	constructor(private readonly acceptedPrefixes?: readonly string[]) {}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		this.requests.push(textBeforeCursor);
		const match = /(?:^|\s)(\^[^\s]*)$/.exec(textBeforeCursor);
		const prefix = match?.[1];
		if (prefix === undefined || (this.acceptedPrefixes && !this.acceptedPrefixes.includes(prefix))) return null;
		return { prefix, items: [{ value: "a/x", label: "a/x" }] };
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const line = lines[cursorLine] ?? "";
		const textBeforeCursor = line.slice(0, cursorCol);
		const livePrefix = /(?:^|\s)(\^[^\s]*)$/.exec(textBeforeCursor)?.[1] ?? prefix;
		const replaceStart = cursorCol - livePrefix.length;
		const completed = `^${item.value} `;
		const nextLines = [...lines];
		nextLines[cursorLine] = line.slice(0, replaceStart) + completed + line.slice(cursorCol);
		return { lines: nextLines, cursorLine, cursorCol: replaceStart + completed.length };
	}
}

describe("Editor model mention autocomplete", () => {
	it("triggers at line, space, and tab boundaries but not inside a token", async () => {
		for (const before of ["", "ask ", "ask\t"]) {
			const provider = new ModelMentionProvider();
			const editor = make();
			editor.setAutocomplete(provider);
			if (before) editor.insertText(before);

			type(editor, "^");
			await untilAutocompleteShown(editor);

			expect(provider.requests.at(-1)).toBe(`${before}^`);
		}

		const provider = new ModelMentionProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		for (const char of "a^b") type(editor, char);

		expect(provider.requests).toEqual([]);
		expect(editor.completing()).toBe(false);
	});

	it("starts on a follow-up character and after bulk insertion", async () => {
		const acceptedPrefixes = ["^a"];
		const provider = new ModelMentionProvider(acceptedPrefixes);
		const editor = make();
		editor.setAutocomplete(provider);

		type(editor, "^");
		await settle();
		expect(editor.completing()).toBe(false);

		type(editor, "a");
		await untilAutocompleteShown(editor);
		expect(provider.requests.at(-1)).toBe("^a");

		const insertedProvider = new ModelMentionProvider(acceptedPrefixes);
		const insertedEditor = make();
		insertedEditor.setAutocomplete(insertedProvider);
		insertedEditor.insertText("see ^a");
		await untilAutocompleteShown(insertedEditor);

		expect(insertedProvider.requests.at(-1)).toBe("see ^a");
	});

	it("keeps model completion open while mention characters are typed", async () => {
		const provider = new ModelMentionProvider();
		const editor = make();
		editor.setAutocomplete(provider);

		type(editor, "^");
		await untilAutocompleteShown(editor);

		type(editor, "a/x");
		await settle();

		expect(provider.requests.at(-1)).toBe("^a/x");
		expect(editor.completing()).toBe(true);
	});

	it("reopens when backspace, undo, or forward delete restores a live mention", async () => {
		const acceptedPrefixes = ["^a"];

		const backspaceEditor = make();
		backspaceEditor.setAutocomplete(new ModelMentionProvider(acceptedPrefixes));
		type(backspaceEditor, "^ab");
		await settle();
		type(backspaceEditor, "\x7f");
		await untilAutocompleteShown(backspaceEditor);
		expect(backspaceEditor.text()).toBe("^a");

		const undoEditor = make();
		undoEditor.setText("^a");
		undoEditor.setAutocomplete(new ModelMentionProvider(acceptedPrefixes));
		type(undoEditor, "b");
		await settle();
		type(undoEditor, "\x1b[45;5u"); // Ctrl+-: undo
		await untilAutocompleteShown(undoEditor);
		expect(undoEditor.text()).toBe("^a");

		const deleteEditor = make();
		deleteEditor.setText("^ax");
		deleteEditor.setAutocomplete(new ModelMentionProvider(acceptedPrefixes));
		type(deleteEditor, "\x01"); // Ctrl+A
		type(deleteEditor, "\x06"); // Ctrl+F
		type(deleteEditor, "\x06"); // Ctrl+F
		type(deleteEditor, "\x1b[3~"); // Delete
		await untilAutocompleteShown(deleteEditor);
		expect(deleteEditor.text()).toBe("^a");
	});

	it("reopens on a colon inside a mention so its effort levels can be listed", async () => {
		const provider = new ModelMentionProvider(["^a:"]);
		const editor = make();
		editor.setAutocomplete(provider);
		type(editor, "^a");
		await settle();
		expect(editor.completing()).toBe(false);

		type(editor, ":");
		await untilAutocompleteShown(editor);
		type(editor, "\t");

		expect(editor.text()).toBe("^a/x ");
		expect(editor.completing()).toBe(false);
	});

	it("accepts a stale popup while the live text is still a mention", async () => {
		const editor = make();
		editor.setAutocomplete(new ModelMentionProvider());
		editor.insertText("ask ");

		type(editor, "^");
		await untilAutocompleteShown(editor);
		type(editor, "a");
		type(editor, "\t");

		expect(editor.text()).toBe("ask ^a/x ");
		expect(editor.completing()).toBe(false);
	});
});

describe("Editor slash argument autocomplete", () => {
	it("re-evaluates a closed popup after typing an argument separator", async () => {
		const argumentPrefixes: string[] = [];
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{
						name: "probe",
						getArgumentCompletions(argumentPrefix) {
							argumentPrefixes.push(argumentPrefix);
							return /^\S+\s/.test(argumentPrefix) ? [{ value: "scope", label: "scope" }] : null;
						},
					},
				],
				"/tmp",
			),
		);

		type(editor, "/");
		await untilAutocompleteShown(editor);
		for (const char of "probe a") {
			type(editor, char);
			await settle();
		}
		// Command-name keystrokes refresh synchronously; each argument keystroke queries the provider.
		await settle();
		expect(editor.completing()).toBeFalse();
		expect(argumentPrefixes).toEqual(["", "a"]);

		type(editor, " ");
		await settle();
		expect(argumentPrefixes).toEqual(["", "a", "a "]);
		expect(editor.completing()).toBeTrue();
	});
});

class HashActionProvider implements AutocompleteProvider {
	async getSuggestions(
		lines: string[],
		_cursorLine: number,
		cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const prefix = (lines[0] || "").slice(0, cursorCol);
		if (prefix !== "#") {
			return null;
		}

		return {
			prefix,
			items: [{ value: "action", label: "Do action" }],
		};
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		_item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number; onApplied?: () => void } {
		const line = lines[cursorLine] || "";
		return {
			lines: [line.slice(0, cursorCol - prefix.length) + line.slice(cursorCol)],
			cursorLine,
			cursorCol: cursorCol - prefix.length,
			onApplied: () => {
				this.calls += 1;
			},
		};
	}

	calls = 0;
}

describe("Editor hash autocomplete actions", () => {
	it("auto-triggers # suggestions and runs autocomplete callbacks on selection", async () => {
		const provider = new HashActionProvider();
		const editor = make();
		editor.setAutocomplete(provider);

		type(editor, "#");
		await Bun.sleep(0);
		type(editor, "\r");

		expect(editor.text()).toBe("");
		expect(provider.calls).toBe(1);
	});
});

describe("Editor slash autocomplete acceptance", () => {
	it("replaces characters typed after the rendered prefix before accepting with Tab", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "skills:fix-bug", description: "Fix a bug" }], "/tmp"),
		);

		type(editor, "/");
		await Bun.sleep(0);
		expect(editor.completing()).toBe(true);

		type(editor, "s");
		type(editor, "k");
		type(editor, "i");
		type(editor, "\t");

		expect(editor.text()).toBe("/skills:fix-bug ");
	});

	it("submits the command matching characters typed after the popup opened", async () => {
		// Regression: the popup built for bare `/` stayed stale while its refresh was deferred,
		// so typing `mod` + Enter quickly ran its top row (`/login`) instead of `/model`.
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{ name: "login", description: "Log in" },
					{ name: "model", description: "Switch model" },
				],
				"/tmp",
			),
		);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "/");
		await untilAutocompleteShown(editor);
		for (const char of "mod") type(editor, char);
		type(editor, "\r");

		expect(submitted).toBe("/model ");
	});

	it("closes the popup at once when the typed command matches nothing", async () => {
		const editor = make();
		editor.setAutocomplete(new CombinedAutocompleteProvider([{ name: "login", description: "Log in" }], "/tmp"));
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "/");
		await untilAutocompleteShown(editor);
		for (const char of "xyz") type(editor, char);
		expect(editor.completing()).toBe(false);
		type(editor, "\r");

		expect(submitted).toBe("/xyz");
	});

	describe("a command listed only because its description matches the typed text", () => {
		// `not-a-command` is a subsequence of this description, never of the name `loop` (#16265).
		const commands = [
			{ name: "loop", description: "Toggle loop mode, not a re-run: gate a re-check on command status" },
		];
		const loopEditor = (): { editor: Composer; submitted: () => string } => {
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider(commands, "/tmp"));
			let submitted = "";
			editor.onSubmit = text => {
				submitted = text;
			};
			return { editor, submitted: () => submitted };
		};
		const typed = async (): Promise<{ editor: Composer; submitted: () => string }> => {
			const typing = loopEditor();
			type(typing.editor, "/");
			await untilAutocompleteShown(typing.editor);
			for (const char of "not-a-command") type(typing.editor, char);
			await untilAutocompleteShown(typing.editor);
			expect(rows(typing.editor).join("\n")).toContain("loop");
			return typing;
		};

		it("submits the typed command on Enter instead of running the listed one", async () => {
			const { editor, submitted } = await typed();
			type(editor, "\r");
			expect(submitted()).toBe("/not-a-command");
		});

		it("runs the listed command once the user moves the selection onto it", async () => {
			const { editor, submitted } = await typed();
			type(editor, "\x1b[B");
			type(editor, "\r");
			expect(submitted()).toBe("/loop ");
		});

		it("submits the typed command on an Enter that outruns the popup", () => {
			const { editor, submitted } = loopEditor();
			editor.setText("/not-a-command");
			type(editor, "\r");
			expect(submitted()).toBe("/not-a-command");
		});
	});

	it("applies a matching alias on Enter even when the description ranks higher", () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "x", aliases: ["abcd"], description: "ace" }], "/tmp"),
		);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		editor.setText("/ac");
		type(editor, "\r");

		expect(submitted).toBe("/x ");
	});

	it("applies a matching alias from the slash popup on Enter", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "x", aliases: ["abcd"], description: "ace" }], "/tmp"),
		);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "/ac");
		await untilAutocompleteShown(editor);
		type(editor, "\r");

		expect(submitted).toBe("/x ");
	});

	it("never completes Enter to the bare skill namespace row", () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "skill:humanizer", description: "Humanize" }], "/tmp"),
		);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		editor.setText("/sk");
		type(editor, "\r");

		expect(submitted).toBe("/sk");
	});

	it("refreshes an async popup without waiting on a timer", async () => {
		// Every edit re-queries the provider immediately; no debounce holds the request back.
		const requested: string[] = [];
		const editor = make();
		editor.setAutocomplete({
			async getSuggestions(lines, cursorLine, cursorCol) {
				const text = (lines[cursorLine] ?? "").slice(0, cursorCol);
				requested.push(text);
				return { items: [{ value: `${text}.ts`, label: `${text}.ts` }], prefix: text };
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
		});

		type(editor, "@");
		await untilAutocompleteShown(editor);
		type(editor, "a");
		await settle();

		expect(requested).toEqual(["@", "@a"]);
		expect(rows(editor).join("\n")).toContain("@a.ts");
	});

	it("accepts an absolute path completion with Tab when the line has leading whitespace", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-absolute-tab-"));
		try {
			fs.writeFileSync(path.join(baseDir, "alpha.ts"), "export {};\n");
			const normalizedBaseDir = baseDir.replace(/\\/g, "/");
			const prefix = `${normalizedBaseDir}/al`;
			const completedPath = `${normalizedBaseDir}/alpha.ts`;
			const editor = make();
			editor.setAutocomplete(
				new CombinedAutocompleteProvider([{ name: "model", description: "Switch model" }], baseDir),
			);

			editor.setText(`  ${prefix}`);
			type(editor, "\t");
			await untilAutocompleteShown(editor);
			expect(editor.completing()).toBe(true);

			type(editor, "\t");

			expect(editor.text()).toBe(`  ${completedPath}`);
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("applies an absolute path selection on Enter without submitting", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-absolute-enter-"));
		try {
			fs.writeFileSync(path.join(baseDir, "alpha.ts"), "export {};\n");
			const normalizedBaseDir = baseDir.replace(/\\/g, "/");
			const prefix = `${normalizedBaseDir}/al`;
			const completedPath = `${normalizedBaseDir}/alpha.ts`;
			const editor = make();
			editor.setAutocomplete(
				new CombinedAutocompleteProvider([{ name: "model", description: "Switch model" }], baseDir),
			);
			let submitted = "";
			editor.onSubmit = text => {
				submitted = text;
			};

			editor.setText(prefix);
			type(editor, "\t");
			await untilAutocompleteShown(editor);
			expect(editor.completing()).toBe(true);

			type(editor, "\r");

			expect(editor.text()).toBe(completedPath);
			expect(submitted).toBe("");
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("keeps autocomplete open after accepting an @ directory with Tab", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-at-directory-tab-"));
		try {
			fs.mkdirSync(path.join(baseDir, "packages", "tui"), { recursive: true });
			fs.mkdirSync(path.join(baseDir, "packages", "utils"), { recursive: true });
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider([], baseDir));
			editor.setText("@pack");

			type(editor, "\t");
			await untilAutocompleteShown(editor);

			type(editor, "\t");
			await untilAutocompleteShown(editor);

			expect(editor.text()).toBe("@packages/");
			expect(editor.completing()).toBe(true);
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("keeps autocomplete open after accepting an @ directory with Enter", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-at-directory-enter-"));
		try {
			fs.mkdirSync(path.join(baseDir, "packages", "tui"), { recursive: true });
			fs.mkdirSync(path.join(baseDir, "packages", "utils"), { recursive: true });
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider([], baseDir));
			let submitted = "";
			editor.onSubmit = text => {
				submitted = text;
			};
			editor.setText("@pack");

			type(editor, "\t");
			await untilAutocompleteShown(editor);

			type(editor, "\r");
			await untilAutocompleteShown(editor);

			expect(editor.text()).toBe("@packages/");
			expect(editor.completing()).toBe(true);
			expect(submitted).toBe("");
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("submits a slash-command directory argument with Enter instead of chaining into it", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-slash-directory-enter-"));
		try {
			const normalizedBaseDir = baseDir.replace(/\\/g, "/");
			const target = `${normalizedBaseDir}/sibling`;
			fs.mkdirSync(path.join(target, "child"), { recursive: true });
			const editor = make();
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const getSuggestions = provider.getSuggestions;
			let chainedRequests = 0;
			provider.getSuggestions = (...args) => {
				chainedRequests += 1;
				return getSuggestions.call(provider, ...args);
			};
			editor.setAutocomplete(provider);
			let submitted = "";
			editor.onSubmit = text => {
				submitted = text;
			};

			editor.setText(`/move ${target}`);
			type(editor, "\t");
			await untilAutocompleteShown(editor);
			expect(editor.completing()).toBe(true);

			// Enter with the popup open accepts the selection and returns; it never
			// submits. A chained regular request would reopen it on the directory's
			// children, so let the queued callback run before observing the state.
			type(editor, "\r");
			await Promise.resolve();
			expect(chainedRequests).toBe(0);
			expect(editor.completing()).toBe(false);

			type(editor, "\r");
			expect(submitted).toBe(`/move ${target}/`);
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});

	describe("Enter on a slash-command argument completion", () => {
		const subcommands = [
			{ name: "list" },
			{ name: "login" },
			{ name: "test", usage: "<name>" },
			{ name: "export", usage: "[<path>]" },
		];
		const mcpCommands = [
			{
				name: "mcp",
				description: "Manage MCP servers",
				getArgumentCompletions: (prefix: string) =>
					prefix.includes(" ")
						? null
						: subcommands
								.filter(s => s.name.startsWith(prefix))
								.map(s => ({ value: `${s.name} `, label: s.name, hint: s.usage })),
			},
		];

		it("submits when the typed argument already equals the selection", async () => {
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider(mcpCommands, "/tmp"));
			const submitted: string[] = [];
			editor.onSubmit = text => {
				submitted.push(text);
			};
			editor.setText("/mcp lis");
			type(editor, "t");
			await untilAutocompleteShown(editor);

			type(editor, "\r");
			expect(submitted).toEqual(["/mcp list"]);
			expect(editor.completing()).toBe(false);
		});

		it("accepts a partial argument without submitting", async () => {
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider(mcpCommands, "/tmp"));
			const submitted: string[] = [];
			editor.onSubmit = text => {
				submitted.push(text);
			};
			editor.setText("/mcp l");
			type(editor, "i");
			await untilAutocompleteShown(editor);

			type(editor, "\r");
			expect(submitted).toEqual([]);
			expect(editor.text()).toBe("/mcp list ");
		});

		it("accepts a fully typed subcommand that still requires an argument", async () => {
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider(mcpCommands, "/tmp"));
			const submitted: string[] = [];
			editor.onSubmit = text => {
				submitted.push(text);
			};
			editor.setText("/mcp tes");
			type(editor, "t");
			await untilAutocompleteShown(editor);

			type(editor, "\r");
			expect(submitted).toEqual([]);
			expect(editor.text()).toBe("/mcp test ");
		});

		it("submits a fully typed subcommand whose argument is optional", async () => {
			const editor = make();
			editor.setAutocomplete(new CombinedAutocompleteProvider(mcpCommands, "/tmp"));
			const submitted: string[] = [];
			editor.onSubmit = text => {
				submitted.push(text);
			};
			editor.setText("/mcp expor");
			type(editor, "t");
			await untilAutocompleteShown(editor);

			type(editor, "\r");
			expect(submitted).toEqual(["/mcp export"]);
		});
	});

	it("shows a sole forced file suggestion before applying it", async () => {
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "editor-single-file-tab-"));
		try {
			fs.writeFileSync(path.join(baseDir, "alpha.ts"), "export {};\n");
			const provider = new CombinedAutocompleteProvider([], baseDir);
			const getForceFileSuggestions = provider.getForceFileSuggestions;
			const requestHandled = Promise.withResolvers<void>();
			provider.getForceFileSuggestions = async (lines, cursorLine, cursorCol) => {
				const suggestions = await getForceFileSuggestions.call(provider, lines, cursorLine, cursorCol);
				requestHandled.resolve();
				return suggestions;
			};
			const editor = make();
			editor.setAutocomplete(provider);
			editor.setText("alp");

			type(editor, "\t");
			await requestHandled.promise;
			await Promise.resolve();

			expect(editor.text()).toBe("alp");
			expect(editor.completing()).toBe(true);

			type(editor, "\t");
			expect(editor.text()).toBe("alpha.ts");
		} finally {
			fs.rmSync(baseDir, { recursive: true, force: true });
		}
	});
	it("accepts the selection with right arrow when the cursor is at end of line", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "skills:fix-bug", description: "Fix a bug" }], "/tmp"),
		);

		type(editor, "/");
		await untilAutocompleteShown(editor);
		type(editor, "s");
		type(editor, "k");
		type(editor, "i");
		await untilAutocompleteShown(editor);

		type(editor, "\x1b[C");

		expect(editor.text()).toBe("/skills:fix-bug ");
	});

	it("keeps right arrow as cursor movement mid-line while the popup is open", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "skills:fix-bug", description: "Fix a bug" }], "/tmp"),
		);

		type(editor, "/");
		await untilAutocompleteShown(editor);
		type(editor, "s");
		type(editor, "k");
		type(editor, "i");
		await untilAutocompleteShown(editor);

		type(editor, "\x1b[D"); // Left: cursor now mid-line before "i"
		type(editor, "\x1b[C"); // Right: plain movement back to EOL, no accept

		expect(editor.text()).toBe("/ski");
		expect(editor.cursor()).toBe(4);
	});
});
class SyncSlashProvider implements AutocompleteProvider {
	async getSuggestions(
		_lines: string[],
		_cursorLine: number,
		_cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		return null;
	}

	trySyncSlashCompletion(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null {
		this.callCount += 1;
		const slashStart = findLeadingSlashCommandStart(textBeforeCursor);
		if (slashStart === null) return null;
		const commandText = textBeforeCursor.slice(slashStart);
		if (commandText.length <= 1) return null;
		if (commandText.includes(" ")) return null;
		// Only match known slash commands: /mo or /model
		const name = commandText.slice(1);
		if (name === "mo" || name === "model") {
			return {
				prefix: textBeforeCursor,
				items: [{ value: "model", label: "/model" }],
			};
		}
		return null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		_item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number; onApplied?: () => void } {
		const line = lines[cursorLine] || "";
		const slashStart = findLeadingSlashCommandStart(prefix);
		// Anchor the replacement at the slash so leading whitespace survives,
		// matching CombinedAutocompleteProvider's behavior.
		const replaceStart = slashStart === null ? cursorCol - prefix.length : cursorCol - prefix.length + slashStart;
		const beforeSlash = line.slice(0, replaceStart);
		const afterCursor = line.slice(cursorCol);
		const nextLines = [...lines];
		nextLines[cursorLine] = `${beforeSlash}/${_item.value} ${afterCursor}`;
		return {
			lines: nextLines,
			cursorLine,
			cursorCol: beforeSlash.length + _item.value.length + 2,
		};
	}

	callCount = 0;
}

describe("Editor Enter handler sync slash completion", () => {
	it("submits a tag completion on Enter, without letting it steal commands or aliases", async () => {
		for (const popupResolved of [false, true]) {
			for (const [token, expected] of [
				["sprache", "/idioma"],
				["real", "/real"],
				["alternate", "/alternate"],
				["legacy", "/legacy"],
			]) {
				const editor = make();
				editor.setAutocomplete(
					new CombinedAutocompleteProvider([
						{ name: "language", displayName: "idioma", tags: ["sprache", "real", "alternate", "legacy"] },
						{ name: "real", aliases: ["alternate"], hiddenAliases: ["legacy"] },
						{ name: "legacylonger" },
					]),
				);
				let submitted: string | undefined;
				editor.onSubmit = value => {
					submitted = value;
				};
				type(editor, `/${token}`);
				if (popupResolved) await untilAutocompleteShown(editor);
				type(editor, "\r");
				expect(submitted).toBe(token === "legacy" ? expected : `${expected} `);
			}
		}
	});

	it("submits the localized spelling for the exact canonical ID ahead of a longer command", async () => {
		for (const popupResolved of [false, true]) {
			const editor = make();
			editor.setAutocomplete(
				new CombinedAutocompleteProvider([
					{ name: "language-review" },
					{ name: "language", displayName: "idioma", tags: ["language"] },
					{ name: "skill:language" },
				]),
			);
			const submissions: string[] = [];
			editor.onSubmit = value => {
				submissions.push(value);
			};
			type(editor, "/language");
			if (popupResolved) await untilAutocompleteShown(editor);
			type(editor, "\r");
			expect(submissions).toEqual(["/idioma "]);
		}
	});

	it("still completes an ordinary slash prefix on Enter after Esc", async () => {
		const editor = make();
		editor.setAutocomplete(new CombinedAutocompleteProvider([{ name: "settings" }]));
		let submitted: string | undefined;
		editor.onSubmit = value => {
			submitted = value;
		};
		type(editor, "/sett");
		await untilAutocompleteShown(editor);
		type(editor, "\x1b");
		type(editor, "\r");
		expect(submitted).toBe("/settings ");
	});

	it.each([false, true])(
		"does not accept a dismissed tag, including when the raw submission is restored for confirmation (vim=%s)",
		async vim => {
			const editor = make(vim);
			editor.setAutocomplete(new CombinedAutocompleteProvider([{ name: "language", tags: ["idioma"] }]));
			const submissions: string[] = [];
			let submitted: RichText | undefined;
			editor.onSubmit = (value, richText) => {
				submitted = richText;
				submissions.push(value);
			};
			type(editor, "/idioma");
			await untilAutocompleteShown(editor);
			type(editor, "\x1b");
			type(editor, "\r");
			if (!submitted) throw new Error("expected the dismissed tag to submit");
			restoreDetachedDraft(editor, submitted);
			type(editor, "\r");
			expect(submissions).toEqual(["/idioma", "/idioma"]);
		},
	);

	it("refreshes an open slash popup before Tab can accept a retired locale spelling", async () => {
		const editor = make();
		editor.setAutocomplete(new CombinedAutocompleteProvider([{ name: "language", tags: ["idioma"] }]));
		type(editor, "/id");
		await untilAutocompleteShown(editor);
		editor.setAutocomplete(new CombinedAutocompleteProvider([{ name: "language", displayName: "idioma" }]));
		type(editor, "\t");
		expect(editor.text()).toBe("/idioma ");
	});

	it.each(["models", "switch", "MoDeLs", "SwItCh", "launch"])(
		"submits canonical hidden /%s rather than a competing popup row",
		async alias => {
			for (const popupResolved of [false, true]) {
				const editor = make();
				editor.setAutocomplete(
					new CombinedAutocompleteProvider([
						{ name: "model", hiddenAliases: ["switch"], description: "Switch model for this session" },
						{ name: "roles", hiddenAliases: ["models", "launch"], description: "Configure model roles" },
						{ name: "modelpreset", description: "Save and switch model presets" },
						{ name: "launcher", description: "Open the launcher" },
					]),
				);
				let submitted = "";
				editor.onSubmit = text => {
					submitted = text;
				};
				type(editor, `/${alias}`);
				if (popupResolved) await untilAutocompleteShown(editor);
				type(editor, "\r");
				expect(submitted).toBe(alias === "launch" ? "/launch" : `/${alias.toLowerCase()} `);
			}
		},
	);

	it("accepts repeated inline prompt completions without submitting or erasing the draft", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([
				{ name: "prompts:review", description: "Review changes" },
				{ name: "prompts:plan", description: "Plan changes" },
			]),
		);
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};
		type(editor, "Before /prompts:rev");
		await untilAutocompleteShown(editor);
		type(editor, "\t");
		expect(editor.text()).toBe("Before /prompts:review ");
		type(editor, "and /prompts:pla");
		await untilAutocompleteShown(editor);
		type(editor, "\r");
		expect(editor.text()).toBe("Before /prompts:review and /prompts:plan ");
		expect(submitted).toBeUndefined();
	});

	async function createRelocatedModelPopup() {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider([{ name: "model", description: "Switch AI model" }], "/tmp"),
		);
		const submissions: string[] = [];
		editor.onSubmit = text => {
			submissions.push(text);
		};

		type(editor, "/mo");
		await Promise.resolve();
		expect(editor.completing()).toBe(true);

		type(editor, "\x01"); // Ctrl+A: move before the command.
		type(editor, "fix ");
		type(editor, "\x05"); // Ctrl+E: return to the stale command prefix.
		expect(editor.text()).toBe("fix /mo");

		return { editor, submissions };
	}
	const skillCommands = [
		{ name: "skill:security-scan", description: "Security scan" },
		{ name: "model", description: "Switch model" },
	];

	function createSkillEditor(): Composer {
		const editor = make();
		editor.setAutocomplete(new CombinedAutocompleteProvider(skillCommands, "/tmp"));
		return editor;
	}

	async function openMidPromptSkillAutocomplete(editor: Composer, prose: string): Promise<void> {
		type(editor, prose);
		type(editor, "/");
		await settle();

		expect(editor.text()).toBe(`${prose}/`);
		expect(editor.completing()).toBe(true);
	}

	it("expands the /skill: namespace row with Tab and chains into the skill list", async () => {
		const editor = createSkillEditor();

		type(editor, "/");
		await settle();
		expect(editor.completing()).toBe(true);

		// The collapsed namespace row is the top selection on a bare "/".
		type(editor, "\t");
		expect(editor.text()).toBe("/skill:");

		// The chained re-trigger reopens the popup with the individual skills.
		await untilAutocompleteShown(editor);

		type(editor, "\t");
		expect(editor.text()).toBe("/skill:security-scan ");
	});

	it("expands the /skill: namespace row on Enter instead of submitting", async () => {
		const editor = createSkillEditor();
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "/");
		await settle();
		expect(editor.completing()).toBe(true);

		type(editor, "\r");

		expect(submitted).toBeUndefined();
		expect(editor.text()).toBe("/skill:");

		await untilAutocompleteShown(editor);

		type(editor, "\r");
		expect(submitted?.trimEnd()).toBe("/skill:security-scan");
	});

	it("accepts a bare mid-prompt skill slash with Tab without replacing prose", async () => {
		const editor = createSkillEditor();

		await openMidPromptSkillAutocomplete(editor, "run a ");
		type(editor, "\t");

		expect(editor.text()).toBe("run a /skill:security-scan ");
		expect(editor.completing()).toBe(false);
	});

	it("accepts a bare mid-prompt skill slash with Enter without submitting the draft", async () => {
		const editor = createSkillEditor();
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};

		await openMidPromptSkillAutocomplete(editor, "run a ");
		type(editor, "\r");

		expect(submitted).toBeUndefined();
		expect(editor.text()).toBe("run a /skill:security-scan ");
	});

	it("hides mid-prompt skill autocomplete immediately when Backspace removes the slash", async () => {
		const editor = createSkillEditor();

		await openMidPromptSkillAutocomplete(editor, "run a ");
		type(editor, "\x7f");

		expect(editor.text()).toBe("run a ");
		expect(editor.completing()).toBe(false);
	});

	it("hides leading slash autocomplete immediately when Backspace removes the slash", async () => {
		const editor = createSkillEditor();

		type(editor, "/");
		await settle();
		expect(editor.completing()).toBe(true);

		type(editor, "\x7f");

		expect(editor.text()).toBe("");
		expect(editor.completing()).toBe(false);
	});

	it("closes mid-prompt skill autocomplete on its own once the token stops being skill-shaped", async () => {
		const editor = createSkillEditor();

		await openMidPromptSkillAutocomplete(editor, "we should ");
		// "sign" is a fuzzy subsequence of the skill description but neither a
		// name prefix nor a `skill:` query, and no /sign* path exists — the
		// popup must dismiss itself after the pending refresh, without Esc.
		type(editor, "sign");
		await settle();

		expect(editor.text()).toBe("we should /sign");
		expect(editor.completing()).toBe(false);
	});

	it("does not apply a stale mid-prompt skill suggestion when the live token stops matching", async () => {
		const editor = createSkillEditor();

		await openMidPromptSkillAutocomplete(editor, "see ");
		// Before the pending refresh: type a non-skill token before the popup refreshes.
		type(editor, "tmp");
		type(editor, "\t");

		// The stale `skill:security-scan` popup must not rewrite `/tmp` to `/skill:…`.
		expect(editor.text()).toBe("see /tmp");
		expect(editor.completing()).toBe(false);
	});

	it("cancels a stale mid-prompt skill suggestion when the live token only matches the description", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{ name: "skill:hardening", description: "Security scan" },
					{ name: "model", description: "Switch model" },
				],
				"/tmp",
			),
		);

		await openMidPromptSkillAutocomplete(editor, "run a ");
		// Before the pending refresh: type a query that matches only the skill
		// description. The refreshed popup would no longer surface the skill
		// (mid-prompt matching is gated to namespace/name prefixes), so Tab
		// must not rewrite the token to `/skill:…`.
		type(editor, "scan");
		type(editor, "\t");

		expect(editor.text()).toBe("run a /scan");
		expect(editor.completing()).toBe(false);
	});

	it("accepts a stale mid-prompt skill suggestion when the live token is still a name prefix", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{ name: "skill:hardening", description: "Security scan" },
					{ name: "model", description: "Switch model" },
				],
				"/tmp",
			),
		);

		await openMidPromptSkillAutocomplete(editor, "run a ");
		// Before the pending refresh: a bare-name prefix would still surface the
		// skill after refresh, so accepting the stale popup is safe.
		type(editor, "hard");
		type(editor, "\t");

		expect(editor.text()).toBe("run a /skill:hardening ");
		expect(editor.completing()).toBe(false);
	});

	it("opens mid-prompt skill autocomplete and inserts the skill token without wiping the draft on Tab", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{ name: "skill:security-scan", description: "Security scan" },
					{ name: "model", description: "Switch model" },
				],
				"/tmp",
			),
		);

		editor.setText("explain this\n");
		type(editor, "/");
		await settle();

		expect(editor.completing()).toBe(true);

		type(editor, "security");
		type(editor, "\t");

		// Regression for issue #3913: the prior prose ("explain this\n") MUST
		// survive a mid-prompt skill acceptance — only the partial `/sec` slash
		// token at the cursor is replaced with `/skill:security-scan `.
		expect(editor.text()).toBe("explain this\n/skill:security-scan ");
	});

	it("inserts a mid-prompt skill token without submitting on Enter", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{ name: "skill:security-scan", description: "Security scan" },
					{ name: "model", description: "Switch model" },
				],
				"/tmp",
			),
		);
		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};

		editor.setText("fix bug ");
		type(editor, "/");
		await settle();

		expect(editor.completing()).toBe(true);

		type(editor, "security");
		type(editor, "\r");

		expect(editor.text()).toBe("fix bug /skill:security-scan ");
		expect(submitted).toBeUndefined();
	});

	it("does not replace a live skill prefix with a stale different skill on Enter", async () => {
		const editor = make();
		editor.setAutocomplete(
			new CombinedAutocompleteProvider(
				[
					{ name: "skill:alpha", description: "Alpha" },
					{ name: "skill:security-scan", description: "Security scan" },
				],
				"/tmp",
			),
		);
		const submissions: string[] = [];
		editor.onSubmit = text => {
			submissions.push(text);
		};

		editor.setText("fix ");
		type(editor, "/");
		await settle();
		expect(editor.completing()).toBe(true);

		type(editor, "sec");
		type(editor, "\r");

		expect(submissions).toEqual(["fix /sec"]);
		expect(editor.text()).toBe("");
	});

	it("submits the raw draft when Enter sees a relocated non-skill popup", async () => {
		const { editor, submissions } = await createRelocatedModelPopup();

		type(editor, "\r");

		expect(submissions).toEqual(["fix /mo"]);
		expect(editor.text()).toBe("");
	});

	it("leaves the raw draft when Tab sees a relocated non-skill popup", async () => {
		const { editor, submissions } = await createRelocatedModelPopup();

		type(editor, "\t");

		expect(submissions).toEqual([]);
		expect(editor.text()).toBe("fix /mo");
	});

	it("preserves Tab file completion for an absolute path token after prose", async () => {
		let forceFileCalls = 0;
		const editor = make();
		editor.setAutocomplete({
			async getSuggestions() {
				return null;
			},
			applyCompletion(lines, cursorLine, cursorCol) {
				return { lines, cursorLine, cursorCol };
			},
			async getForceFileSuggestions() {
				forceFileCalls += 1;
				return {
					prefix: "/tmp",
					items: [
						{ value: "/tmp/", label: "tmp/" },
						{ value: "/tmpfile", label: "tmpfile" },
					],
				};
			},
			shouldTriggerFileCompletion() {
				return true;
			},
		});

		editor.setText("see /tmp");
		type(editor, "\t");
		await untilAutocompleteShown(editor);

		expect(forceFileCalls).toBe(1);
		expect(editor.completing()).toBe(true);
	});

	it("completes slash command synchronously before async resolves and submits", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "/mo");
		type(editor, "\r");

		expect(submitted).toBe("/model ");
	});

	it("completes slash command after leading blank lines", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		editor.setText("\n/mo");
		type(editor, "\r");

		expect(submitted).toBe("\n/model ");
		expect(provider.callCount).toBe(1);
	});

	it("completes slash command after leading spaces", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "  /mo");
		const beforeEnter = provider.callCount;
		type(editor, "\r");

		// The provider preserves leading whitespace. InputController trims at dispatch.
		expect(submitted).toBe("  /model ");
		expect(beforeEnter).toBeGreaterThan(0);
		expect(provider.callCount).toBe(beforeEnter);
	});

	it("looks up a restored leading-space command once on Enter", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		const submitted: string[] = [];
		editor.onSubmit = text => {
			submitted.push(text);
		};
		editor.setText("  /mo");
		type(editor, "\r");
		expect(submitted).toEqual(["  /model "]);
		expect(provider.callCount).toBe(1);
	});

	it("does not complete slash command after prior prompt text", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		editor.setText("explain this\n/mo");
		type(editor, "\r");

		expect(submitted).toBe("explain this\n/mo");
		expect(provider.callCount).toBe(0);
	});

	it("submits raw text when slash command has no sync match", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "/xyz");
		type(editor, "\r");

		expect(submitted).toBe("/xyz");
	});

	it("does not interfere with non-slash text submission", () => {
		const provider = new SyncSlashProvider();
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "hello");
		type(editor, "\r");

		expect(submitted).toBe("hello");
	});

	it("applies completion from autocomplete list when autocomplete is already showing, then submits", async () => {
		// Create a provider that returns results from getSuggestions too,
		// so after a yield the autocomplete state is set and the autocomplete
		// block in the Enter handler applies the completion before submitting.
		let suggestionsCallCount = 0;
		const provider = new SyncSlashProvider();
		provider.getSuggestions = async (lines, _cursorLine, cursorCol) => {
			suggestionsCallCount++;
			const line = lines[0] || "";
			const textBeforeCursor = line.slice(0, cursorCol);
			if (textBeforeCursor.startsWith("/")) {
				return { prefix: textBeforeCursor, items: [{ value: "model", label: "/model" }] };
			}
			return null;
		};

		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		provider.trySyncSlashCompletion = () => null;
		type(editor, "/mo");
		await Bun.sleep(0); // Let async autocomplete resolve and set state
		type(editor, "\r");

		// When autocomplete shows a slash command, Enter applies the completion
		// (turning /mo into /model via the autocomplete block at line ~1005)
		// then cancels autocomplete and submits the completed text.
		expect(submitted).toBe("/model ");
		expect(suggestionsCallCount).toBeGreaterThan(0);
	});

	it("applies the popup slash completion on Enter when slash is preceded by spaces", async () => {
		const provider = new CombinedAutocompleteProvider([{ name: "model", description: "Switch AI model" }], "/tmp");
		const editor = make();
		editor.setAutocomplete(provider);
		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		type(editor, "  /mo");
		await Bun.sleep(0);
		expect(editor.completing()).toBe(true);

		type(editor, "\r");

		expect(submitted).toBe("  /model ");
	});
});

/**
 * Stub provider that recognises `/todo <sub>` slash commands and supports fuzzy prefixes
 * used to exercise stale autocomplete acceptance (issue #4295).
 */
class TodoSubcommandProvider implements AutocompleteProvider {
	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const line = lines[cursorLine] || "";
		const before = line.slice(0, cursorCol);
		if (before.startsWith("/todo ") && !before.includes("\n")) {
			const query = before.slice("/todo ".length);
			const all: AutocompleteItem[] = [
				{ value: "start", label: "start" },
				{ value: "done", label: "done" },
			];
			const items = query ? all.filter(i => i.value.startsWith(query)) : all;
			if (items.length === 0) return null;
			return { prefix: before, items };
		}
		return null;
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const line = lines[cursorLine] || "";
		// Anchor replacement at the end of the "/todo " literal, so only the query tail
		// gets rewritten with the selected subcommand value.
		const replaceStart = cursorCol - prefix.length + "/todo ".length;
		const before = line.slice(0, replaceStart);
		const after = line.slice(cursorCol);
		const nextLines = [...lines];
		nextLines[cursorLine] = before + item.value + after;
		return {
			lines: nextLines,
			cursorLine,
			cursorCol: before.length + item.value.length,
		};
	}
}

describe("Editor autocomplete invalidation on destructive edits (issue #4295)", () => {
	async function primeAutocomplete(editor: Composer) {
		type(editor, "/todo s");
		await Bun.sleep(0);
		expect(editor.completing()).toBe(true);
	}

	it("does not insert a stale suggestion when Tab follows Ctrl+W", async () => {
		const editor = make();
		editor.setAutocomplete(new TodoSubcommandProvider());
		await primeAutocomplete(editor);

		type(editor, "\x17"); // Ctrl+W: delete word backward
		expect(editor.text()).toBe("/todo ");

		type(editor, "\t");
		// Tab must NOT insert the stale "start" suggestion; buffer stays as-is.
		expect(editor.text()).toBe("/todo ");
	});

	it("does not insert a stale suggestion when Tab follows Ctrl+U", async () => {
		const editor = make();
		editor.setAutocomplete(new TodoSubcommandProvider());
		await primeAutocomplete(editor);

		type(editor, "\x15"); // Ctrl+U: delete to start of line
		expect(editor.text()).toBe("");

		type(editor, "\t");
		expect(editor.text()).toBe("");
	});

	it("does not insert a stale suggestion when Tab follows Alt+Backspace", async () => {
		const editor = make();
		editor.setAutocomplete(new TodoSubcommandProvider());
		await primeAutocomplete(editor);

		type(editor, "\x1b\x7f"); // Alt+Backspace: delete word backward
		expect(editor.text()).toBe("/todo ");

		type(editor, "\t");
		expect(editor.text()).toBe("/todo ");
	});

	it("does not insert a stale suggestion when Tab follows Alt+D", async () => {
		const editor = make();
		editor.setAutocomplete(new TodoSubcommandProvider());

		// Prime with `/todo start` and move cursor between "/todo " and "start"
		editor.setText("/todo start");
		type(editor, "\x01"); // Ctrl+A: cursor to line start
		for (const _ of "/todo ") type(editor, "\x06"); // Ctrl+F: forward one char
		type(editor, "s"); // trigger autocomplete for "/todo s"
		await Bun.sleep(0);
		expect(editor.completing()).toBe(true);

		type(editor, "\x1bd"); // Alt+D: delete word forward (consumes remaining "tart")
		// Only the forward "tart" is consumed; cursor sits after "/todo s" and the popup is now stale
		// because further reduction of the buffer (e.g. following Ctrl+W) should still invalidate.
		type(editor, "\x17"); // Ctrl+W: back through the "s" and "/todo "
		type(editor, "\t");
		expect(editor.text()).not.toContain("start");
	});

	it("does not insert a stale suggestion after Ctrl+Y yank replaces the prefix", async () => {
		const editor = make();
		editor.setAutocomplete(new TodoSubcommandProvider());

		// Seed the kill ring with "hello " via type-then-Ctrl+U
		editor.setText("hello ");
		type(editor, "\x15"); // Ctrl+U kills into ring
		expect(editor.text()).toBe("");

		await primeAutocomplete(editor);

		// Yank inserts "hello " and should invalidate the prefix (`/todo s` no longer at cursor).
		type(editor, "\x19"); // Ctrl+Y
		expect(editor.text()).toBe("/todo shello ");

		type(editor, "\t");
		// Tab must not paste the stale "start" over the yanked text.
		expect(editor.text()).toBe("/todo shello ");
	});

	it("falls through to submission when Enter presses on a stale file-path popup", async () => {
		let forceFileCalls = 0;
		const editor = make();
		editor.setAutocomplete({
			async getSuggestions() {
				return null;
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				const line = lines[cursorLine] || "";
				const nextLines = [...lines];
				nextLines[cursorLine] = line.slice(0, cursorCol - prefix.length) + item.value + line.slice(cursorCol);
				return { lines: nextLines, cursorLine, cursorCol: cursorCol - prefix.length + item.value.length };
			},
			async getForceFileSuggestions() {
				forceFileCalls += 1;
				return {
					prefix: "tmp",
					items: [
						{ value: "tmpA", label: "tmpA" },
						{ value: "tmpB", label: "tmpB" },
					],
				};
			},
			shouldTriggerFileCompletion() {
				return true;
			},
		});

		let submitted = "";
		editor.onSubmit = text => {
			submitted = text;
		};

		editor.setText("hello tmp");
		type(editor, "\t"); // Force file completion (opens popup with "tmp" prefix)
		for (let i = 0; i < 10; i += 1) {
			await Promise.resolve();
		}
		expect(editor.completing()).toBe(true);
		expect(forceFileCalls).toBe(1);

		// Destructive edit removes the "tmp" prefix; popup is now stale.
		type(editor, "\x17"); // Ctrl+W: removes "tmp"
		expect(editor.text()).toBe("hello ");

		// Enter must fall through to submit, not paste the stale file suggestion.
		type(editor, "\r");
		expect(submitted).toBe("hello ");
	});
});
it("does not let an uncooperative fuzzy search block forced Tab, a new provider or sync commands", async () => {
	const editor = make();
	const blocked = Promise.withResolvers<{ items: AutocompleteItem[]; prefix: string }>();
	const base = new CombinedAutocompleteProvider([{ name: "settings" }]);
	editor.setAutocomplete({
		getSuggestions: () => blocked.promise,
		getForceFileSuggestions: async () => ({ items: [{ value: "@file", label: "file" }], prefix: "@f" }),
		applyCompletion: base.applyCompletion.bind(base),
		trySyncSlashCompletion: base.trySyncSlashCompletion.bind(base),
	});
	type(editor, "@");
	await settle();
	type(editor, "f");
	await settle();
	type(editor, "\t");
	await settle();
	expect(rows(editor).join("\n")).toContain("file");
	editor.setText("");
	type(editor, "/sett");
	expect(rows(editor).join("\n")).toContain("settings");
	editor.setText("@n");
	editor.setAutocomplete({
		getSuggestions: async () => ({ items: [{ value: "@new", label: "new-result" }], prefix: "@n" }),
		applyCompletion: base.applyCompletion.bind(base),
	});
	await settle();
	expect(rows(editor).join("\n")).toContain("new-result");
	blocked.resolve({ items: [{ label: "retired-result", value: "@old" }], prefix: "@" });
	await settle();
	expect(rows(editor).join("\n")).toContain("new-result");
	expect(rows(editor).join("\n")).not.toContain("retired-result");
});
