import type { TspNode } from "@oh-my-pi/pi-wire";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { getKeybindings, setKeybindings, KeybindingsManager } from "../src/config/keybindings/keybindings";
import { HookInput, type HookInputOptions, type HookInputProps } from "../src/ui/overlays/panels/hook-dialogs";
import { mountLayer } from "./helpers/layer-terminal";
import { nativeShell } from "./helpers/native-shell";
function mount(
	title: string,
	placeholder: string | undefined,
	onSubmit: (value: string) => void,
	onCancel: () => void,
	options?: HookInputOptions,
) {
	return mountLayer(() => HookInput({ title, placeholder, onSubmit, onCancel, options }), { focusKind: "input" });
}
async function native(props: HookInputProps) {
	const ui = await nativeShell();
	ui.shell.overlays.show(() => HookInput(props));
	const type = (text: string) =>
		ui.send({ ev: "edit", sf: ui.sf, id: ui.node("input").id, from: 0, to: 0, len: 0, text, cursor: text.length });
	return { ...ui, edit: type };
}
describe("HookInputComponent timeout", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("resets timeout on user activity and still expires when idle", () => {
		vi.useFakeTimers();

		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onTimeout = vi.fn();

		const component = mount("Prompt", undefined, onSubmit, onCancel, {
			timeout: 1_000,
			onTimeout,
		});

		vi.advanceTimersByTime(900);
		component.handleInput("a");

		vi.advanceTimersByTime(900);
		component.handleInput("\x7f");

		vi.advanceTimersByTime(900);
		expect(onTimeout).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		vi.advanceTimersByTime(200);
		expect(onTimeout).toHaveBeenCalledTimes(1);
		expect(onCancel).toHaveBeenCalledTimes(1);

		component.dispose();
	});

	it("preserves submit behavior", () => {
		vi.useFakeTimers();

		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onTimeout = vi.fn();

		const component = mount("Prompt", undefined, onSubmit, onCancel, {
			timeout: 1_000,
			onTimeout,
		});

		component.handleInput("h");
		component.handleInput("i");
		component.handleInput("\n");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("hi");
		expect(onCancel).not.toHaveBeenCalled();
		expect(onTimeout).not.toHaveBeenCalled();

		component.dispose();
	});

	it("absorbs enhanced-paste payloads via pasteText and resets the timeout", () => {
		// Regression: enhanced-paste (kitty OSC 5522) focus routing only targets
		// components exposing a `pasteText` hook; without one the payload landed
		// in the hidden main prompt behind the dialog (#2127 contract).
		vi.useFakeTimers();

		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const onTimeout = vi.fn();

		const component = mount("Prompt", undefined, onSubmit, onCancel, {
			timeout: 1_000,
			onTimeout,
		});

		vi.advanceTimersByTime(900);
		component.term.paste("sk-line1\nsk-line2");

		vi.advanceTimersByTime(900);
		expect(onTimeout).not.toHaveBeenCalled();
		expect(onCancel).not.toHaveBeenCalled();

		component.handleInput("\n");

		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("sk-line1sk-line2");

		component.dispose();
	});

	it("masks characters as bullets when secret is true", () => {
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = mount("API Key", undefined, onSubmit, onCancel, { secret: true });

		component.handleInput("s");
		component.handleInput("e");
		component.handleInput("c");
		component.handleInput("r");
		component.handleInput("e");
		component.handleInput("t");

		const rendered = component.text(80);
		expect(rendered).toContain("••••••");
		expect(rendered).not.toContain("secret");

		component.handleInput("\n");
		expect(onSubmit).toHaveBeenCalledTimes(1);
		expect(onSubmit).toHaveBeenCalledWith("secret");

		component.dispose();
	});
});

describe("HookInputComponent literal text", () => {
	it("keeps printable interrupt, cancel and submit bindings literal, including Kitty text", () => {
		const previous = getKeybindings();
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.interrupt": "j",
				"tui.select.cancel": "k",
				"tui.input.submit": "s",
			}),
		);
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = mount("Prompt", undefined, onSubmit, onCancel);
		try {
			const value = "j/k h l gg G /code s";
			for (const char of value) component.handleInput(char);
			component.handleInput("\x1b[106u");
			expect(onSubmit).not.toHaveBeenCalled();
			expect(onCancel).not.toHaveBeenCalled();
			component.handleInput("\r");
			expect(onSubmit).toHaveBeenCalledTimes(1);
			expect(onSubmit).toHaveBeenCalledWith(`${value}j`);
			component.handleInput("\x1b");
			expect(onCancel).toHaveBeenCalledTimes(1);
		} finally {
			component.dispose();
			setKeybindings(previous);
		}
	});

	it("keeps explicit LF submission when the submit binding is printable", () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.input.submit": "s" }));
		const onSubmit = vi.fn();
		const component = mount("Prompt", undefined, onSubmit, vi.fn());
		try {
			component.handleInput("s");
			expect(onSubmit).not.toHaveBeenCalled();
			component.handleInput("\n");
			expect(onSubmit).toHaveBeenCalledTimes(1);
			expect(onSubmit).toHaveBeenCalledWith("s");
		} finally {
			component.dispose();
			setKeybindings(previous);
		}
	});

	it("preserves ordinary typed-word undo instead of creating a paste per character", () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.editor.undo": "ctrl+z" }));
		const onSubmit = vi.fn();
		const component = mount("Prompt", undefined, onSubmit, vi.fn());
		try {
			for (const char of "draft") component.handleInput(char);
			component.handleInput("\x1a");
			component.handleInput("\r");
			expect(onSubmit).toHaveBeenCalledTimes(1);
			expect(onSubmit).toHaveBeenCalledWith("");
		} finally {
			component.dispose();
			setKeybindings(previous);
		}
	});

	it("retains nonprintable submit, field-cancel and application-interrupt bindings", () => {
		const previous = getKeybindings();
		setKeybindings(
			KeybindingsManager.inMemory({
				"app.interrupt": "alt+x",
				"tui.select.cancel": "alt+q",
				"tui.input.submit": "alt+s",
			}),
		);
		const onSubmit = vi.fn();
		const onCancel = vi.fn();
		const component = mount("Prompt", undefined, onSubmit, onCancel);
		try {
			component.handleInput("code");
			component.handleInput("\x1bs");
			expect(onSubmit).toHaveBeenCalledTimes(1);
			expect(onSubmit).toHaveBeenCalledWith("code");
			component.handleInput("\x1bq");
			component.handleInput("\x1bx");
			expect(onCancel).toHaveBeenCalledTimes(2);
		} finally {
			component.dispose();
			setKeybindings(previous);
		}
	});

	it("resets the timeout while typing a remapped printable interrupt", () => {
		const previous = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "app.interrupt": "j" }));
		vi.useFakeTimers();
		const onCancel = vi.fn();
		const onTimeout = vi.fn();
		const component = mount("Prompt", undefined, vi.fn(), onCancel, {
			timeout: 1_000,
			onTimeout,
		});
		try {
			vi.advanceTimersByTime(900);
			component.handleInput("j");
			vi.advanceTimersByTime(900);
			expect(onTimeout).not.toHaveBeenCalled();
			expect(onCancel).not.toHaveBeenCalled();
			vi.advanceTimersByTime(200);
			expect(onTimeout).toHaveBeenCalledTimes(1);
			expect(onCancel).toHaveBeenCalledTimes(1);
		} finally {
			component.dispose();
			vi.useRealTimers();
			setKeybindings(previous);
		}
	});
});
describe("HookInputComponent native sheet", () => {
	it("shows the Submit and Cancel bindings in the native tooltips and dispatches both buttons", async () => {
		const onSubmit = vi.fn(),
			onCancel = vi.fn();
		await using ui = await native({ title: "Search pull requests", onSubmit, onCancel });
		expect(["cancel", "submit"].map(id => [id, ui.node("button", id).p.title])).toEqual([
			["cancel", "Cancel  Ctrl+C"],
			["submit", "Submit  ⏎"],
		]);
		const texts = (node: TspNode): string[] => [
			...(node.k === "text" ? (node.p?.spans?.map(span => span.t) ?? []) : []),
			...(node.c ?? []).flatMap(texts),
		];
		expect(texts(ui.tree(ui.node("col", "head").parent!)).some(text => text.includes("submit"))).toBeFalse();
		const term = mount("Search pull requests", undefined, onSubmit, onCancel);
		try {
			expect(term.text(80)).toContain("submit");
		} finally {
			term.dispose();
		}
		ui.edit("42");
		ui.click("button", "submit");
		expect(onSubmit).toHaveBeenCalledWith("42");
		ui.click("button", "cancel");
		expect(onCancel).toHaveBeenCalledTimes(1);
	});
	it("splits the title into head and detail and draws the placeholder natively", async () => {
		await using ui = await native({
			title: "Search pull requests\nTitle, author or #123",
			placeholder: "e.g. #482",
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
		});
		expect(ui.node("text", "title").p.spans).toEqual([{ t: "Search pull requests" }]);
		expect(ui.node("text", "detail").p.spans).toEqual([{ t: "Title, author or #123" }]);
		expect(ui.node("input").p.placeholder).toBe("e.g. #482");
	});
	it("a refused submit keeps the value and tints the field with the reason under it", async () => {
		await using ui = await native({
			title: "PR number",
			onSubmit: value => {
				throw Error(`"${value}" isn't a number`);
			},
			onCancel: vi.fn(),
		});
		ui.edit("x");
		ui.click("button", "submit");
		expect(ui.node("col", "field").p.tone).toBe("error");
		expect(ui.node("text", "error").p.spans).toEqual([{ s: "error", t: `"x" isn't a number` }]);
		expect(ui.node("input").p.text).toBe("x");
	});
	it("restarts the native countdown when an edit arrives in the same second", async () => {
		await using ui = await native({
			title: "Prompt",
			options: { timeout: 30000 },
			onSubmit: vi.fn(),
			onCancel: vi.fn(),
		});
		const id = ui.node("elapsed").id;
		ui.edit("a");
		expect(ui.node("elapsed").id).not.toBe(id);
		expect(ui.node("elapsed").p.age).toBe(-30000);
	});
});
it("edits inside a secret by displayed grapheme and submits the unmasked value", () => {
	const save = vi.fn();
	const field = mount("Key", undefined, save, vi.fn(), { secret: true });
	try {
		field.handleInput("ab");
		field.press("left");
		field.term.paste("👩‍🎤");
		expect(field.text()).not.toContain("👩");
		field.handleInput("Z");
		field.press("enter");
		expect(save).toHaveBeenCalledWith("a👩‍🎤Zb");
	} finally {
		field.dispose();
	}
});
it("does not expose a rejected secret in the native validation message", async () => {
	const onSubmit = vi.fn((text: string) => {
		throw Error("refused " + text);
	});
	await using ui = await native({ title: "Key", options: { secret: true }, onSubmit, onCancel: vi.fn() });
	ui.edit("ab👩‍🎤");
	expect(ui.node("input").p).toMatchObject({ text: "•••", cursor: 3 });
	ui.click("button", "submit");
	expect(onSubmit).toHaveBeenCalledWith("ab👩‍🎤");
	expect(JSON.stringify(ui.tree(ui.node("col", "field").id))).not.toContain("ab👩‍🎤");
	expect(ui.node("col", "field").p.tone).toBe("error");
});
it("undo groups a secret word across multi-unit graphemes", () => {
	const save = vi.fn();
	const field = mount("Key", undefined, save, vi.fn(), { secret: true });
	try {
		field.term.type("🪐abc");
		field.press("ctrl+_", "enter");
		expect(save).toHaveBeenCalledWith("");
	} finally {
		field.dispose();
	}
});
it("uses an exact subsecond idle deadline and cancels the timer on disposal", () => {
	vi.useFakeTimers();
	const cancel = vi.fn(),
		timeout = vi.fn();
	const field = mount("Field", undefined, vi.fn(), cancel, { timeout: 450, onTimeout: timeout });
	try {
		vi.advanceTimersByTime(400);
		field.handleInput("x");
		vi.advanceTimersByTime(449);
		expect(timeout).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(timeout).toHaveBeenCalledTimes(1);
		expect(cancel).toHaveBeenCalledTimes(1);
		const closed = mount("Next", undefined, vi.fn(), cancel, { timeout: 450, onTimeout: timeout });
		closed.dispose();
		vi.advanceTimersByTime(2000);
		expect(cancel).toHaveBeenCalledTimes(1);
	} finally {
		field.dispose();
		vi.useRealTimers();
	}
});
