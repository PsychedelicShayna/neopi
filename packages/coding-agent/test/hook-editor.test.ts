import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { HookEditorOptions } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/hook-editor";
import { HookEditor, type HookEditorHandle } from "../src/ui/overlays/panels/hook-dialogs";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { InputDecoder } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { firstOfKind } from "./helpers/layer-terminal";

interface Mounted extends LayerTerminal {
	readonly handle: HookEditorHandle;
}

const open: Mounted[] = [];

afterEach(() => {
	for (const editor of open.splice(0)) editor.dispose();
	setKeybindings(KeybindingsManager.inMemory());
	vi.restoreAllMocks();
});

function mountEditor(
	title: string,
	prefill: string | undefined,
	onSubmit: (value: string, images?: readonly ImageContent[]) => void,
	onCancel: (draft: string, images?: readonly ImageContent[]) => void,
	options?: HookEditorOptions,
	vim = false,
	terminalCursor = false,
): Mounted {
	let handle: HookEditorHandle | undefined;
	const term = mountLayer(
		() =>
			HookEditor({
				title,
				prefill,
				options,
				vim: vim ? { startMode: () => "insert" } : undefined,
				terminalCursor: () => terminalCursor,
				onSubmit,
				onCancel,
				ref: h => {
					handle = h;
				},
			}),
		{ focusKind: "editor" },
	);
	if (!handle) throw new Error("Hook editor did not hand out its handle");
	const mounted = { ...term, handle };
	open.push(mounted);
	return mounted;
}

function largePasteText(): string {
	return Array.from({ length: 11 }, (_, index) => `pasted line ${index + 1}`).join("\n");
}

describe("HookEditor text and note ownership", () => {
	for (const promptStyle of [false, true]) {
		it(`types printable shortcut remaps literally in ${promptStyle ? "prompt" : "hook"} mode`, () => {
			setKeybindings(KeybindingsManager.inMemory({
				"app.message.followUp": ["ctrl+q", "h"], "app.interrupt": ["escape", "j"],
				"app.editor.external": ["ctrl+g", "k"], "tui.editor.deleteCharBackward": "l", "tui.input.submit": "/",
			}));
			const onSubmit = vi.fn(), onCancel = vi.fn(), externalEditor = vi.fn(async () => null);
			const editor = mountEditor("Draft", undefined, onSubmit, onCancel, { promptStyle, externalEditor });
			editor.term.type("hjkl /");
			expect(editor.text()).toContain("hjkl /");
			expect(onSubmit).not.toHaveBeenCalled();
			expect(onCancel).not.toHaveBeenCalled();
			expect(externalEditor).not.toHaveBeenCalled();
			editor.press("escape");
			expect(onCancel).toHaveBeenCalledTimes(1);
		});
	}

	it("lets a pending character jump consume its printable target before app shortcuts", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.message.followUp": "h", "tui.editor.jumpForward": "ctrl+]" }));
		const onSubmit = vi.fn();
		const editor = mountEditor("Draft", "abc h def", onSubmit, vi.fn());
		editor.press("ctrl+a", "ctrl+]", "h");
		expect(editor.text()).toContain("abc ▏h def");
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it.each([false, true])("saves note drafts on Escape (Vim: %s)", vim => {
		const save = vi.fn(), cancel = vi.fn();
		const editor = mountEditor("Note", undefined, save, cancel, { promptStyle: true, saveOnEscape: true }, vim);
		editor.term.type("keep this");
		if (vim) {
			editor.press("escape");
			expect(save).not.toHaveBeenCalled();
			editor.press("d", "escape");
			expect(save).not.toHaveBeenCalled();
		}
		editor.press("escape");
		expect(save).toHaveBeenCalledTimes(1);
		expect(save.mock.calls[0]?.[0]).toBe("keep this");
		expect(cancel).not.toHaveBeenCalled();
	});

	it("uses Ctrl+C to cancel a note edit without saving", () => {
		const save = vi.fn(), cancel = vi.fn();
		const editor = mountEditor("Note", "existing", save, cancel, { promptStyle: true, saveOnEscape: true });
		editor.press("ctrl+c");
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(save).not.toHaveBeenCalled();
	});

	it("uses the remapped interrupt to cancel a note and never treats pasted Escape as save", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.interrupt": "alt+x" }));
		const save = vi.fn(), cancel = vi.fn();
		const editor = mountEditor("Note", "original", save, cancel, { promptStyle: true, saveOnEscape: true });
		editor.term.paste("changed\x1b");
		expect(save).not.toHaveBeenCalled();
		editor.press("alt+x");
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(save).not.toHaveBeenCalled();
	});

	it("keeps a required answer open until the text is nonblank", () => {
		const submit = vi.fn();
		const editor = mountEditor("Draft", "  ", submit, vi.fn(), { promptStyle: true, requireText: true });
		editor.press("enter");
		expect(submit).not.toHaveBeenCalled();
		editor.term.type("answer");
		editor.press("enter");
		expect(submit.mock.calls[0]?.[0]).toBe("  answer");
	});
});

function decoderFor(editor: Mounted, pasted?: string[]): InputDecoder {
	const decoder = new InputDecoder({
		input(event) {
			if (event.type === "paste") {
				pasted?.push(event.paste.text);
				editor.term.paste(event.paste.text);
			}
			if (event.type === "key") editor.term.press(event.key.id, event.key);
		},
		reply: () => {},
	});
	decoder.kitty = true;
	return decoder;
}

describe("HookEditor input transports and presentation", () => {
	it("submits LF-prefixed modified Enter sequences", () => {
		const submit = vi.fn(), cancel = vi.fn();
		const editor = mountEditor("Prompt", "draft", submit, cancel);
		const decoder = decoderFor(editor);
		decoder.process("\n\x1b[13;5u");
		decoder.flush();
		decoder.clear();
		expect(submit).toHaveBeenCalledTimes(1);
		expect(submit.mock.calls[0]?.[0]).toBe("draft");
		expect(cancel).not.toHaveBeenCalled();
	});

	it("keeps an LF and modified Enter report literal inside an open bracketed paste", () => {
		const submit = vi.fn();
		const editor = mountEditor("Note", undefined, submit, vi.fn(), { promptStyle: true, saveOnEscape: true });
		const pasted: string[] = [];
		const decoder = decoderFor(editor, pasted);
		decoder.process("\x1b[200~");
		decoder.process("\n\x1b[13;5u");
		decoder.process("\x1b[201~");
		decoder.flush();
		decoder.clear();
		expect(submit).not.toHaveBeenCalled();
		editor.press("escape");
		expect(pasted).toEqual(["\n\x1b[13;5u"]);
		// The report is paste data, never a key. The field removes terminal escapes.
		expect(submit.mock.calls[0]?.[0]).toBe("\n");
	});

	it("submits only after a fragmented paste closes with a bundled Enter", () => {
		const submit = vi.fn();
		const editor = mountEditor("Prompt", undefined, submit, vi.fn(), { promptStyle: true });
		const decoder = decoderFor(editor);
		decoder.process("\x1b[200~first\n");
		decoder.process("second\x1b[20");
		expect(submit).not.toHaveBeenCalled();
		decoder.process("1~\r");
		decoder.flush();
		decoder.clear();
		expect(submit).toHaveBeenCalledTimes(1);
		expect(submit.mock.calls[0]?.[0]).toBe("first\nsecond");
	});

	it("absorbs enhanced-paste payloads delivered via pasteText (kitty OSC 5522 routing)", () => {
		const submit = vi.fn();
		const editor = mountEditor("Prompt", undefined, submit, vi.fn(), { promptStyle: true });
		editor.handle.paste(largePasteText());
		expect(editor.text()).toContain("[Paste #1, +11 lines]");
		editor.press("enter");
		expect(submit).toHaveBeenCalledTimes(1);
		expect(submit.mock.calls[0]?.[0]).toBe(largePasteText());
	});

	it("cleans a large decoded paste before collapsing and expanding it", () => {
		const submit = vi.fn();
		const editor = mountEditor("Prompt", undefined, submit, vi.fn(), { promptStyle: true });
		const decoder = decoderFor(editor);
		decoder.process(`\x1b[200~${largePasteText()}\x07\x1b[27;5;106~${"화면".normalize("NFD")}\x1b[201~`);
		decoder.flush();
		decoder.clear();
		expect(editor.text()).toContain("[Paste #1, +12 lines]");
		editor.press("enter");
		expect(submit.mock.calls[0]?.[0]).toBe(`${largePasteText()}\n화면`);
	});

	it("expands large paste markers when submitting on Enter", () => {
		const submit = vi.fn();
		const editor = mountEditor("Prompt", undefined, submit, vi.fn(), { promptStyle: true });
		const decoder = decoderFor(editor);
		decoder.process("\x1b[200~" + largePasteText() + "\x1b[201~");
		decoder.flush();
		decoder.clear();
		expect(editor.text()).toContain("[Paste #1, +11 lines]");
		expect(submit).not.toHaveBeenCalled();
		editor.press("enter");
		expect(submit.mock.calls[0]?.[0]).toBe(largePasteText());
	});

	it("cuts a long question to the terminal title but gives native hosts all of it", () => {
		const question = "Which of these directions should the effort meter take? ".repeat(12) + "FINAL-WORDS";
		const editor = mountEditor("Custom answer", undefined, vi.fn(), vi.fn(), { promptStyle: true, question });
		expect(editor.text()).toContain("Custom answer: Which of these");
		expect(editor.text()).toContain("…");
		expect(editor.text()).not.toContain("FINAL-WORDS");
		const root = editor.term.surface.layer()[0]!;
		expect(firstOfKind(root, "md")?.props()).toMatchObject({ text: question, role: "omp.ask.question" });
	});

	it("runs the native action bar's Submit, Cancel and Open in editor like their keys", async () => {
		const submit = vi.fn(), cancel = vi.fn(), externalEditor = vi.fn(async (text: string) => text + " edited");
		const editor = mountEditor("Prompt", "draft", submit, cancel, { externalEditor });
		const act = (name: string) => bubbleEvent(editor.term.surface.layer(), { type: "action", key: "actions/" + name, act: name, mods: [] });
		act("external");
		await Promise.resolve();
		expect(externalEditor).toHaveBeenCalledWith("draft");
		act("submit");
		expect(submit.mock.calls[0]?.[0]).toBe("draft edited");
		act("cancel");
		expect(cancel).toHaveBeenCalledTimes(1);
	});

	it("renders prompt-style editor with rounded overlay chrome", () => {
		const editor = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true });
		expect(editor.lines().find(line => line.trim())).toMatch(/^╭─ Prompt .*╮$/);
		expect(editor.lines().findLast(line => line.trim())).toMatch(/^╰.*╯$/);
		expect(editor.text()).toContain("> ");
	});

	it("anchors the hardware cursor while entering an Other response", () => {
		const editor = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true }, false, true);
		editor.term.type("abc");
		const cursor = editor.term.cursor();
		expect(cursor?.col).toBe(7);
		expect(editor.lines()[cursor!.row]).toContain("> abc");
	});

	it("keeps the prompt gutter visible after typing in prompt-style mode", () => {
		const editor = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true });
		editor.term.type("hello");
		expect(editor.text()).toContain("> hello");
		expect(editor.lines().some(line => line.includes("hello") && !line.includes(">"))).toBe(false);
	});

	it("aligns wrapped prompt-style continuation rows under the text column", () => {
		const editor = mountEditor("Prompt", "abcdefghijklm", vi.fn(), vi.fn(), { promptStyle: true });
		const lines = editor.lines(12);
		expect(lines.some(line => line.includes("> abcdef"))).toBe(true);
		const continuation = lines.find(line => line.includes("ghijkl"));
		expect(continuation?.indexOf("ghijkl")).toBe(4);
	});

	it("renders the title in the border, detail lines, hint, and prompt gutter", () => {
		const editor = mountEditor("Other (type your own)\nEnter your response:", "不太清楚，", vi.fn(), vi.fn(), { promptStyle: true });
		expect(editor.lines().find(line => line.trim())).toContain("Other (type your own)");
		expect(editor.text()).toContain("Enter your response:");
		expect(editor.text()).toContain("> 不太清楚，");
	});
});

describe("HookEditor default (hook) mode", () => {
	it("inserts a newline on Enter instead of submitting immediately", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, onCancel);

		editor.handleInput("a");
		editor.handleInput("b");
		editor.handleInput("\r");

		expect(onSubmit).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		editor.handleInput("c");
		editor.handleInput("d");
		editor.handleInput("\x1b[13;5u");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("ab\ncd");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits Ctrl+Enter variants with NumLock or keypad Enter metadata", () => {
		for (const variant of ["\x1b[13;133u", "\x1b[57414;5u", "\x1b[57414;133u"]) {
			const onSubmit = vi.fn();
			const onCancel = vi.fn();
			const editor = mountEditor("Prompt", "draft", onSubmit, onCancel);

			editor.handleInput(variant);

			expect(onSubmit).toHaveBeenCalledTimes(1);
			expect(onSubmit.mock.calls[0]?.[0]).toBe("draft");
			expect(onCancel).not.toHaveBeenCalled();
		}
	});

	it("keeps Ctrl+Q working after Enter inserts a newline (Windows Terminal)", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, onCancel);

		editor.handleInput("a");
		editor.handleInput("b");
		// Windows Terminal sends bare `\r` for both Enter and Ctrl+Enter; the
		// hook editor must treat `\r` as a newline and reserve Ctrl+Q for submit.
		editor.handleInput("\r");
		editor.handleInput("c");
		editor.handleInput("d");
		expect(onSubmit).not.toHaveBeenCalled();

		editor.handleInput("\x11");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("ab\ncd");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits a large paste whole on Ctrl+Enter", () => {
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, vi.fn());
		const pasted = largePasteText();

		editor.term.paste(pasted);
		expect(editor.text()).toContain("[Paste #1, +11 lines]");
		editor.handleInput("\x1b[13;5u");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe(pasted);
	});

	it("treats Enter after a paste as a newline in hook mode", () => {
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, vi.fn());

		editor.term.paste("first\nsecond");
		editor.handleInput("\r");
		expect(onSubmit).not.toHaveBeenCalled();
		editor.handleInput("last");
		editor.handleInput("\x11");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("first\nsecond\nlast");
	});

	it("cancels on Escape", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", "draft", onSubmit, onCancel);

		editor.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});
});

describe("HookEditor prompt-style mode", () => {
	it("ignores a late external result after the prompt draft changes", async () => {
		const result = Promise.withResolvers<string>();
		const submit = vi.fn();
		const externalEditor = vi.fn(() => result.promise);
		const editor = mountEditor("Prompt", "draft", submit, vi.fn(), { promptStyle: true, externalEditor });
		editor.handleInput("\x07");
		editor.handleInput("\x07");
		expect(externalEditor).toHaveBeenCalledTimes(1);
		editor.handle.setText("new draft");
		result.resolve("late");
		await result.promise;
		editor.handleInput("\r");
		expect(submit.mock.calls[0]?.[0]).toBe("new draft");
	});

	it("opens the external editor on Ctrl+G and submits its text", async () => {
		const externalEditor = vi.fn(async (text: string) => `${text} edited`);
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", "draft", onSubmit, vi.fn(), {
			promptStyle: true,
			externalEditor,
		});

		editor.handleInput("\x07");
		// The edited text lands in the continuation after the editor's promise.
		await externalEditor.mock.results[0]?.value;
		await Promise.resolve();
		expect(externalEditor).toHaveBeenCalledWith("draft");
		editor.handleInput("\r");

		expect(onSubmit.mock.calls[0]?.[0]).toBe("draft edited");
	});

	it("submits the complete pasted answer once when paste and Enter arrive together", () => {
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, vi.fn(), {
			promptStyle: true,
		});
		const pasted = largePasteText();

		const decoder = decoderFor(editor);
		decoder.process("\x1b[200~" + pasted + "\x1b[201~\r");
		decoder.flush();
		decoder.clear();

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe(pasted);
	});

	it("keeps empty and image-path pastes as text in a prompt that did not opt into images", () => {
		const onPasteImage = vi.fn(async () => true);
		const onPasteImagePath = vi.fn();
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, vi.fn(), {
			promptStyle: true,
			onPasteImage,
			onPasteImagePath,
		});

		editor.term.paste("");
		editor.term.paste("/tmp/shot.png");
		editor.handleInput("\r");

		expect(onPasteImage).not.toHaveBeenCalled();
		expect(onPasteImagePath).not.toHaveBeenCalled();
		expect(onSubmit.mock.calls[0]?.[0]).toBe("/tmp/shot.png");
	});

	it("refuses image attachments unless the prompt opted in and is still open", () => {
		const image: ImageContent = { type: "image", data: "image", mimeType: "image/png" };
		const plain = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true });
		const closed = mountEditor("Prompt", undefined, vi.fn(), vi.fn(), { promptStyle: true, acceptImages: true });
		closed.dispose();

		expect(plain.handle.attachImage(image)).toBeUndefined();
		expect(closed.handle.attachImage(image)).toBeUndefined();
	});

	it("numbers images in text order on submit when they attached out of order", () => {
		// Concurrent path loads: the second-pasted file finished first and took #1.
		const later: ImageContent = { type: "image", data: "later", mimeType: "image/png" };
		const earlier: ImageContent = { type: "image", data: "earlier", mimeType: "image/png" };
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", "[Image #2] then [Image #1]", onSubmit, vi.fn(), {
			promptStyle: true,
			acceptImages: true,
			images: [later, earlier],
		});

		editor.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledWith("[Image #1] then [Image #2]", [earlier, later]);
	});

	it("drops images whose markers were deleted and renumbers the rest on submit", () => {
		const first: ImageContent = { type: "image", data: "first", mimeType: "image/png" };
		const second: ImageContent = { type: "image", data: "second", mimeType: "image/jpeg" };
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", "[Image #2]", onSubmit, vi.fn(), {
			promptStyle: true,
			acceptImages: true,
			images: [first, second],
		});

		editor.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledWith("[Image #1]", [second]);
	});

	it("hands an empty paste to the host's clipboard image read and submits the marker it lands", () => {
		// Windows Terminal owns Ctrl+V and pastes an image-only clipboard as an empty paste.
		const image: ImageContent = { type: "image", data: "image", mimeType: "image/png" };
		const onSubmit = vi.fn();
		// The host attaches through the editor's handle, as InputController does for a prompt paste target.
		const onPasteImage = vi.fn(async () => {
			const marker = editor.handle.attachImage(image);
			if (marker) editor.handle.paste(marker);
			return true;
		});
		const editor = mountEditor("Prompt", "see ", onSubmit, vi.fn(), {
			promptStyle: true,
			acceptImages: true,
			onPasteImage,
		});

		editor.term.paste("");
		expect(onPasteImage).toHaveBeenCalledTimes(1);
		editor.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledWith("see [Image #1]", [image]);
	});

	it("hands each pasted image path to the host when the prompt opted into images", () => {
		const onPasteImagePath = vi.fn();
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, vi.fn(), {
			promptStyle: true,
			acceptImages: true,
			onPasteImagePath,
		});

		editor.term.paste("/tmp/a.png /tmp/b.png");
		editor.handleInput("\r");

		expect(onPasteImagePath.mock.calls.map(call => call[0])).toEqual(["/tmp/a.png", "/tmp/b.png"]);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("");
	});

	it("labels attached images with their size and deletes the marker as a unit", () => {
		const image: ImageContent = { type: "image", data: "image", mimeType: "image/png" };
		const onSubmit = vi.fn();
		const editor = mountEditor("Prompt", "see ", onSubmit, vi.fn(), {
			promptStyle: true,
			acceptImages: true,
		});
		const marker = editor.handle.attachImage(image, { width: 640, height: 240 });
		expect(marker).toBe("[Image #1, 640x240]");
		editor.handle.paste(marker ?? "");

		// One backspace removes the whole marker, so its image is dropped on submit.
		editor.handleInput("\x7f");
		editor.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledWith("see ", []);
	});

	it("submits on alternate Enter encodings recognized by the key matcher", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		editor.handleInput("a");
		editor.handleInput("\x1bOM");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("a");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits when a terminal reports plain Enter as LF", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		editor.handleInput("a");
		editor.handleInput("\n");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("a");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("inserts newline on Shift+Enter instead of submitting", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		editor.handleInput("a");
		editor.handleInput("\x1b[13;2u");

		expect(onSubmit).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		editor.handleInput("b");
		editor.handleInput("\r");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("a\nb");
	});

	it("submits on the Ctrl+Enter chord in prompt-style mode (#3353)", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", undefined, onSubmit, onCancel, {
			promptStyle: true,
		});

		editor.handleInput("x");
		editor.handleInput("y");
		editor.handleInput("\x1b[13;5u");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("xy");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("submits on Ctrl+Q in prompt-style mode (Windows Terminal fallback, #3353)", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", "draft", onSubmit, onCancel, {
			promptStyle: true,
		});

		// Windows Terminal swallows Ctrl+Enter, so app.message.followUp also binds
		// Ctrl+Q (#1903). The ask tool's prompt-style editor missed this chord
		// before #3353 — users hit Ctrl+Enter expecting submit, got nothing.
		editor.handleInput("\x11");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit.mock.calls[0]?.[0]).toBe("draft");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("hands the draft and its images to onCancel on Escape (#18211)", () => {
		const image: ImageContent = {
			type: "image",
			data: "image",
			mimeType: "image/png",
		};
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", "see [Image #1]", onSubmit, onCancel, {
			promptStyle: true,
			acceptImages: true,
			images: [image],
		});

		editor.handleInput(" ");
		editor.handleInput("x");
		editor.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledWith("see [Image #1] x", [image]);
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("cancels on Escape", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const editor = mountEditor("Prompt", "draft", onSubmit, onCancel, {
			promptStyle: true,
		});

		editor.handleInput("\x1b");

		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSubmit).not.toHaveBeenCalled();
	});

	it("cancels on app.interrupt in prompt-style mode even when remapped", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.interrupt": "alt+x" }));
		try {
			const onSubmit = vi.fn();
			const onCancel = vi.fn();
			const editor = mountEditor("Prompt", "draft", onSubmit, onCancel, {
				promptStyle: true,
			});

			editor.handleInput("\x1bx");

			expect(onCancel).toHaveBeenCalledTimes(1);
			expect(onSubmit).not.toHaveBeenCalled();
		} finally {
			setKeybindings(KeybindingsManager.inMemory());
		}
	});
});
