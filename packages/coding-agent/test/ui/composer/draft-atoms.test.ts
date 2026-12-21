import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { $ } from "bun";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { agentColorHex } from "../../../src/ui/tools/agent-identity";
import { initTheme } from "../../../src/ui/theme/service";
import { printRows } from "../../../src/ui/print-rows";
import { Composer, chipLabel } from "../../../src/ui/composer";
import { skillAtomizer } from "../../../src/ui/composer/skill-chips";
import { modelMentionAtomizer, type ModelMentionSource } from "../../../src/ui/composer/model-mention-chips";
import { agentMentionAtomizer } from "../../../src/ui/composer/agent-mention-chips";
import { key, sendKey, sendPaste } from "./harness";
const previous = currentTheme();
beforeAll(() => initTheme({ capabilities: { truecolor: true, colors: 16777216, dark: true } }));
afterAll(() => setCurrentTheme(previous));
const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
function press(editor: Composer, raw: string) {
	return sendKey(editor.node, editor.field, key(raw));
}
const skillChipLabel = (name: string) => currentTheme().symbols.symbol("icon.extensionSkill") + " " + name;
const modelMentionChipLabel = (name: string) => currentTheme().symbols.symbol("icon.model") + " " + name;
function makeSkillEditor() {
	const editor = new Composer();
	editor.setAtomizer(
		skillAtomizer(
			name => (name === "reviewer" ? "/skills/reviewer/SKILL.md" : undefined),
			() => currentTheme().symbols.symbol("icon.extensionSkill"),
		),
	);
	return editor;
}
function makeModelEditor(
	resolve: ModelMentionSource["resolve"] = selector => {
		if (selector === "a/x" || selector === "b/y") return { name: "X One", selector };
		if (selector === "c/z" || selector === "c/z:auto") return { name: "Zed", selector: "c/z" };
		if (selector === "c/z:hi" || selector === "c/z:high") return { name: "Zed · high", selector: "c/z:high" };
		return undefined;
	},
) {
	const editor = new Composer();
	editor.setAtomizer(
		modelMentionAtomizer({
			resolve,
			selectorOf: agent => (agent === "m1" ? "a/x" : undefined),
			icon: () => currentTheme().symbols.symbol("icon.model"),
		}),
	);
	return editor;
}
async function decorateInFreshProcess(text: string, imageLinks?: readonly string[]) {
	const url = import.meta.resolve("../../../src/ui/composer/composer");
	const paint = import.meta.resolve("@oh-my-pi/pi-tui/term/paint");
	const env = import.meta.resolve("@oh-my-pi/pi-tui/testing/corpus");
	const script = `import {Composer} from ${JSON.stringify(url)};import {paintNode} from ${JSON.stringify(paint)};import {corpusEnvironment} from ${JSON.stringify(env)};const c=new Composer({caret:"terminal"});c.pendingImageLinks.push(...${JSON.stringify(imageLinks ?? [])});c.setText(${JSON.stringify(text)});process.stdout.write(Bun.stripANSI(paintNode(corpusEnvironment('dark'),c.field,80).rows.join('')).trimEnd());`;
	return (await $`${process.execPath} -e ${script}`.quiet()).text();
}
describe("Composer placeholder decoration", () => {
	it("renders paste placeholders before theme initialization", async () => {
		const output = await decorateInFreshProcess("[Paste #1, +30 lines]");
		expect(output).toBe("[Paste #1, +30 lines]");
	});

	it("renders linked image placeholders before theme and settings initialization", async () => {
		const output = await decorateInFreshProcess("[Image #1]", ["/tmp/example.png"]);
		expect(output).toBe("[Image #1]");
	});
});

it("submits restored images with their historical prompt", () => {
	const editor = new Composer();
	let submitted: unknown;
	editor.onSubmit = text => {
		submitted = { text, images: [...editor.pendingImages] };
	};
	editor.setDraft("Inspect [Image #1, 1x1]", [image]);
	editor.submit();
	expect(submitted).toEqual({ text: "Inspect [Image #1, 1x1]", images: [image] });
});
it("keeps video previews distinct from image chips", () => {
	const editor = new Composer();
	editor.pendingImages.push(image);
	editor.pendingImageLinks.push("/tmp/launch.mp4");
	editor.setCollapsedText("[Video #1, 960x480]");
	expect(editor.text()).toBe(chipLabel("video", 1));
	expect(editor.chips()).toMatchObject([{ kind: "video", n: 1 }]);
});
const ids = (editor: Composer) => editor.chips().map(chip => chip.kind + "#" + chip.n);
it("matches only complete attachment numbers on display, submission and recall", () => {
	const editor = new Composer();
	editor.setDraft(
		Array.from({ length: 10 }, (_, i) => "[Image #" + (i + 1) + "]").join(" "),
		Array.from({ length: 10 }, (_, i) => ({ ...image, data: btoa(String(i + 1)) })),
	);
	for (let n = 1; n <= 10; n++) editor.insertTextAttachment(`payload(${n})`);
	const draft = chipLabel("paste", 10) + " " + chipLabel("image", 10);
	editor.setText(draft);
	expect(ids(editor)).toEqual(["image#10", "paste#10"]);
	expect(editor.expandedText()).toBe("payload(10) [Image #10]");
	editor.clearDraft();
	press(editor, "\x1b[A");
	expect(editor.text()).toBe(draft);
	expect(ids(editor)).toEqual(["image#10", "paste#10"]);
	let sent: string | undefined;
	editor.onSubmit = text => {
		sent = text;
	};
	editor.submit();
	expect(sent).toBe("payload(10) [Image #10]");
});
it("tracks chips drawn with an overridden glyph", () => {
	const editor = new Composer({ symbol: k => (k === "chip.paste" ? "📎" : "") });
	for (let n = 1; n <= 10; n++) editor.insertTextAttachment(`payload(${n})`);
	editor.setText("see 📎 #10");
	expect(editor.text()).toBe("see 📎 #10");
	expect(ids(editor)).toEqual(["paste#10"]);
	expect(editor.expandedText()).toBe("see payload(10)");
});
it("keeps recorded paste and image chips after a theme change", () => {
	let symbols: Record<string, string> = { "chip.paste": "🧷", "chip.image": "🔶" };
	const editor = new Composer({ symbol: k => symbols[k] ?? "" });
	editor.setDraft("[Image #1]", [image]);
	for (let n = 1; n <= 10; n++) editor.insertTextAttachment(`payload(${n})`);
	const draft = "🔶 #1 🧷 #10";
	editor.setText(draft);
	expect(ids(editor)).toEqual(["image#1", "paste#10"]);
	symbols = {};
	editor.setText(draft + " edited");
	expect(ids(editor)).toEqual(["image#1", "paste#10"]);
	expect(editor.expandedText()).toBe("[Image #1] payload(10) edited");
});
it("never submits a deleted paste when its glyph is reused by an image", () => {
	const editor = new Composer({ symbol: () => "📎" });
	editor.insertTextAttachment("deleted paste");
	editor.setText("");
	editor.insertAtom("📎 #1", "[Image #1]", { kind: "image", image });
	expect(ids(editor)).toEqual(["image#1"]);
	expect(editor.expandedText().trimEnd()).toBe("[Image #1]");
	editor.clearDraft();
	press(editor, "\x1b[A");
	let sent: string | undefined;
	editor.onSubmit = text => {
		sent = text;
	};
	editor.submit();
	expect(sent).toBe("[Image #1] ");
});
it("keeps the first and tenth payloads distinct through deletion, undo, redo and submit", () => {
	const editor = new Composer({ vim: true });
	for (let n = 1; n <= 10; n++) editor.insertTextAttachment(`payload(${n})`);
	const all = Array.from({ length: 10 }, (_, i) => `payload(${i + 1}) `).join("");
	expect(editor.expandedText()).toBe(all);
	editor.undo();
	expect(editor.expandedText()).toBe(all.slice(0, -"payload(10) ".length));
	press(editor, "\x1b");
	press(editor, "\x12");
	expect(editor.expandedText()).toBe(all);
	editor.setVim(false);
	editor.setCursor(chipLabel("paste", 1).length);
	press(editor, "\x7f");
	expect(editor.expandedText()).toBe(all.slice("payload(1)".length));
	editor.undo();
	expect(editor.expandedText()).toBe(all);
	const sent: string[] = [];
	editor.onSubmit = text => {
		sent.push(text);
	};
	editor.submit();
	expect(sent).toEqual([all]);
});
it("never resurrects a deleted paste by typing its old label literally", () => {
	const editor = new Composer();
	editor.insertTextAttachment("private paste");
	press(editor, "\x7f");
	press(editor, "\x7f");
	expect(editor.text()).toBe("");
	expect(editor.chips()).toEqual([]);
	const literal = chipLabel("paste", 1);
	for (const ch of literal) press(editor, ch);
	expect(editor.text()).toBe(literal);
	const sent: string[] = [];
	editor.onSubmit = text => {
		sent.push(text);
	};
	editor.submit();
	expect(sent).toEqual([literal]);
});
for (const deleted of [true, false])
	it(`retains independent payloads across identical labels and undo/redo (deleted: ${deleted})`, () => {
		const editor = new Composer({ symbol: () => "shared", vim: true });
		editor.insertTextAttachment("private paste");
		if (deleted) editor.setText("");
		editor.insertAtom("shared #1", "[Image #1]", { kind: "image", image });
		const expected = (deleted ? "" : "private paste ") + "[Image #1] ";
		const observed = [editor.expandedText()];
		editor.undo();
		observed.push(editor.expandedText());
		if (deleted) {
			editor.undo();
			observed.push(editor.expandedText());
		}
		press(editor, "\x1b");
		if (deleted) press(editor, "\x12");
		press(editor, "\x12");
		observed.push(editor.expandedText());
		const sent: unknown[] = [];
		editor.onSubmit = text => {
			sent.push({ text, images: [...editor.pendingImages] });
		};
		editor.submit();
		expect({ observed, sent }).toEqual({
			observed: [expected, ...(deleted ? ["", "private paste "] : ["private paste "]), expected],
			sent: [{ text: expected, images: [image] }],
		});
	});
describe("skill chips", () => {
	it("snaps a typed `/skill:<name>` into a chip once whitespace terminates it, keeping the cursor", () => {
		const editor = makeSkillEditor();
		for (const ch of "use /skill:reviewer") press(editor, ch);
		// Still typing: no snap while the name could grow.
		expect(editor.text()).toBe("use /skill:reviewer");
		press(editor, " ");
		const chip = skillChipLabel("reviewer");
		expect(editor.text()).toBe(`use ${chip} `);
		expect(editor.cursor()).toBe(`use ${chip} `.length);
		for (const ch of "now") press(editor, ch);
		expect(editor.text()).toBe(`use ${chip} now`);
	});

	it("leaves an unknown skill literal", () => {
		const editor = makeSkillEditor();
		for (const ch of "use /skill:nope ") press(editor, ch);
		expect(editor.text()).toBe("use /skill:nope ");
	});

	it("deletes the chip as one unit and expands it back to the token on submit", () => {
		const editor = makeSkillEditor();
		for (const ch of "/skill:reviewer then") press(editor, ch);
		const chip = skillChipLabel("reviewer");
		expect(editor.text()).toBe(`${chip} then`);

		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};
		press(editor, "\r");
		expect(submitted).toBe("/skill:reviewer then");

		for (const ch of "a /skill:reviewer ") press(editor, ch);
		expect(editor.text()).toBe(`a ${chip} `);
		press(editor, "\x7f"); // trailing space
		press(editor, "\x7f"); // whole chip
		expect(editor.text()).toBe("a ");
	});

	it("re-collapses a restored draft so the chip survives a failed submit", () => {
		const editor = makeSkillEditor();
		editor.setCollapsedText("fix it /skill:reviewer please");
		expect(editor.text()).toBe(`fix it ${skillChipLabel("reviewer")} please`);
		expect(editor.expandedText()).toBe("fix it /skill:reviewer please");
	});
});

describe("model mention chips", () => {
	it("collapses a completed selector, expands it exactly, and deletes the chip atomically", () => {
		const editor = makeModelEditor();
		for (const ch of "use ^a/x") press(editor, ch);
		expect(editor.text()).toBe("use ^a/x");

		press(editor, " ");
		const chip = modelMentionChipLabel("X One");
		expect(editor.text()).toBe(`use ${chip} `);
		expect(editor.expandedText()).toBe("use ^a/x ");

		press(editor, "\x7f");
		press(editor, "\x7f");
		expect(editor.text()).toBe("use ");
	});

	it("keeps a comma in a submitted mention and outside restored chips", () => {
		const editor = makeModelEditor();
		for (const ch of "use ^a/x,") press(editor, ch);
		expect(editor.text()).toBe("use ^a/x,");
		expect(editor.expandedText()).toBe("use ^a/x,");

		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};
		press(editor, "\r");
		expect(submitted).toBe("use ^a/x,");

		editor.setCollapsedText("use ^c/z, then ^a/x.");
		expect(editor.text()).toBe(`use ${modelMentionChipLabel("Zed")}, then ${modelMentionChipLabel("X One")}.`);
		expect(editor.expandedText()).toBe("use ^c/z, then ^a/x.");
	});

	it("waits for whitespace before collapsing a model id containing a comma", () => {
		const editor = makeModelEditor(selector =>
			selector === "a/x,foo"
				? { name: "Comma Model", selector }
				: selector === "a/x"
					? { name: "X One", selector }
					: undefined,
		);
		for (const ch of "use ^a/x,foo ") press(editor, ch);
		expect(editor.text()).toBe(`use ${modelMentionChipLabel("Comma Model")} `);
		expect(editor.expandedText()).toBe("use ^a/x,foo ");
	});

	it("leaves unknown selectors literal", () => {
		const editor = makeModelEditor();
		for (const ch of "use ^nope/z ") press(editor, ch);
		expect(editor.text()).toBe("use ^nope/z ");
		expect(editor.expandedText()).toBe("use ^nope/z ");
	});

	it("restores known persisted tags and leaves dropped pseudonyms literal", () => {
		const editor = makeModelEditor();
		const dropped = '<model agent="m2" name="Gone"/>';
		editor.setCollapsedText(`<model agent="m1" name="X One"/> ask ${dropped}`);

		const chip = modelMentionChipLabel("X One");
		expect(editor.text()).toBe(`${chip} ask ${dropped}`);
		expect(editor.expandedText()).toBe(`^a/x ask ${dropped}`);
	});

	it("keeps a colliding display name literal so it cannot expand to the wrong selector", () => {
		const editor = makeModelEditor();
		for (const ch of "^a/x then ^b/y ") press(editor, ch);

		const chip = modelMentionChipLabel("X One");
		expect(editor.text()).toBe(`${chip} then ^b/y `);
		expect(editor.expandedText()).toBe("^a/x then ^b/y ");

		let submitted: string | undefined;
		editor.onSubmit = text => {
			submitted = text;
		};
		press(editor, "\r");
		expect(submitted).toBe("^a/x then ^b/y ");
	});

	it("keeps a colliding exact selector with trailing punctuation literal", () => {
		const editor = makeModelEditor(selector =>
			selector === "a/x" || selector === "a/x," ? { name: "X One", selector } : undefined,
		);
		for (const ch of "^a/x then ^a/x, ") press(editor, ch);
		expect(editor.text()).toBe(`${modelMentionChipLabel("X One")} then ^a/x, `);
		expect(editor.expandedText()).toBe("^a/x then ^a/x, ");
	});

	it("keeps local execution literal while allowing mentions in slash prompts and shell interpolation text", () => {
		for (const local of ["!echo ^a/x ", "  !echo ^a/x ", "$ ^a/x ", "$$ ^a/x "]) {
			const editor = makeModelEditor();
			for (const ch of local) press(editor, ch);
			expect(editor.text()).toBe(local);
			expect(editor.expandedText()).toBe(local);
		}

		const chip = modelMentionChipLabel("X One");
		for (const [input, collapsed] of [
			["/plan ask ^a/x ", `/plan ask ${chip} `],
			[`\${HOME} ask ^a/x `, `\${HOME} ask ${chip} `],
		]) {
			const editor = makeModelEditor();
			for (const ch of input) press(editor, ch);
			expect(editor.text()).toBe(collapsed);
			expect(editor.expandedText()).toBe(input);
		}
	});

	it("collapses completed selectors after bracketed paste", () => {
		const editor = makeModelEditor();
		sendPaste(editor.node, editor.field, "paste ^c/z ");

		const chip = modelMentionChipLabel("Zed");
		expect(editor.text()).toBe(`paste ${chip} `);
		expect(editor.expandedText()).toBe("paste ^c/z ");
	});

	it("shows the full effort name on the chip and expands to the canonical selector", () => {
		const editor = makeModelEditor();
		for (const ch of "ask ^c/z:hi ") press(editor, ch);

		expect(editor.text()).toBe(`ask ${modelMentionChipLabel("Zed · high")} `);
		expect(editor.expandedText()).toBe("ask ^c/z:high ");
	});

	it("collapses equivalent spellings of one mention into the same chip", () => {
		const editor = makeModelEditor();
		for (const ch of "^c/z then ^c/z:auto ") press(editor, ch);

		const chip = modelMentionChipLabel("Zed");
		expect(editor.text()).toBe(`${chip} then ${chip} `);
		expect(editor.expandedText()).toBe("^c/z then ^c/z ");
	});

	it("restores atomic deletion and canonical expansion from mention history", () => {
		const editor = makeModelEditor();
		for (const ch of "use ^a/x ") press(editor, ch);
		const chip = modelMentionChipLabel("X One");
		editor.clearDraft();
		press(editor, "\x1b[A");
		expect(editor.text()).toBe(`use ${chip} `);
		expect(editor.expandedText()).toBe("use ^a/x ");
		press(editor, "\x05");
		press(editor, "\x7f");
		press(editor, "\x7f");
		expect(editor.text()).toBe("use ");
	});
});

function makeAgentEditor() {
	const editor = new Composer();
	editor.setAtomizer(agentMentionAtomizer(name => name === "Scout"));
	return editor;
}
it("draws only reachable agent names in their identity colour", () => {
	const editor = makeAgentEditor();
	for (const ch of "@Scout @nobody @src/a.ts ") press(editor, ch);
	const rows = printRows(() => editor.node, 80).join("\n");
	const theme = currentTheme();
	expect(rows).toContain("\x1b[1m" + fgSgr(agentColorHex(theme, "Scout"), theme.depth) + "@Scout");
	expect(rows).not.toMatch(/\x1b\[1m(?:\x1b\[[0-9;]+m)*@(?:nobody|src)/);
	expect(editor.expandedText()).toBe("@Scout @nobody @src/a.ts ");
});
it("backspace in a quoted file reference deletes one character, not the whole reference", () => {
	const editor = makeAgentEditor();
	for (const ch of '@Scout @"notes.md"') press(editor, ch);
	press(editor, "\x7f");
	expect(editor.text()).toBe('@Scout @"notes.md');
	press(editor, "\x7f");
	expect(editor.text()).toBe('@Scout @"notes.m');
});
