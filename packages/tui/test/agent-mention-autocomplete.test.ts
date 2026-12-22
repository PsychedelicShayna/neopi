import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AutocompleteItem } from "@oh-my-pi/pi-tui";
import { KeybindingsManager as AppKeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { Editor } from "@oh-my-pi/pi-tui/components/editor";
import {
	type AgentMentionAnchor,
	type AgentMentionSource,
	agentMentionPrefixAt,
	mentionedAgents,
} from "@oh-my-pi/pi-tui/prompt/agent-mention-syntax";
import { createPromptActionAutocompleteProvider } from "@oh-my-pi/pi-tui/prompt/prompt-action-autocomplete";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { TempDir } from "@oh-my-pi/pi-utils";
import { defaultEditorTheme } from "./test-themes";

interface FakeAgent {
	name: string;
	activity: string;
	disabled?: boolean;
}

/** A source over a mutable roster, snapshotting it per capture like the real one. */
function fakeSource(roster: FakeAgent[]) {
	let snapshot: { anchor?: AgentMentionAnchor; agents: FakeAgent[] } | undefined;
	let captures = 0;
	const take = () => {
		captures++;
		return roster.map(agent => ({ ...agent }));
	};
	const source: AgentMentionSource = {
		capture() {
			snapshot = { agents: take() };
		},
		rows(anchor, query) {
			if (!snapshot || (snapshot.anchor && snapshot.anchor.col !== anchor.col))
				snapshot = { anchor, agents: take() };
			snapshot.anchor ??= anchor;
			const needle = query.toLowerCase();
			const matches = snapshot.agents.filter(
				agent => !needle || `${agent.name} ${agent.activity}`.toLowerCase().includes(needle),
			);
			return (needle ? matches : matches.slice(0, 10)).map((agent): AutocompleteItem => ({
				value: `@${agent.name}`,
				label: `@${agent.name}`,
				description: agent.activity,
				agentMention: true,
				...(agent.disabled && { disabled: true }),
			}));
		},
		knows(name) {
			return snapshot?.agents.some(agent => agent.name === name) ?? false;
		},
		release() {
			snapshot = undefined;
		},
	};
	return { source, captures: () => captures };
}

let tempDir: TempDir;

function makeProvider(source: AgentMentionSource) {
	return createPromptActionAutocompleteProvider({
		commands: [],
		basePath: tempDir.path(),
		agentMentions: source,
		keybindings: AppKeybindingsManager.inMemory(),
		copyCurrentLine: () => {},
		copyPrompt: () => {},
		undo: () => {},
		moveCursorToMessageEnd: () => {},
		moveCursorToMessageStart: () => {},
		moveCursorToLineStart: () => {},
		moveCursorToLineEnd: () => {},
	});
}

function makeEditor(source: AgentMentionSource) {
	const editor = new Editor(defaultEditorTheme);
	editor.setAutocompleteProvider(makeProvider(source));
	return editor;
}

async function untilPopup(editor: Editor): Promise<void> {
	while (!editor.isShowingAutocomplete()) {
		const { promise, resolve } = Promise.withResolvers<void>();
		editor.onAutocompleteUpdate = resolve;
		await promise;
	}
}

/** The popup as drawn, without styling. */
function popupText(editor: Editor): string {
	return Bun.stripANSI(editor.render(80).join("\n"));
}

describe("@ agent mentions in the composer", () => {
	beforeAll(async () => {
		await initTheme();
		tempDir = TempDir.createSync("@pi-agent-mention-");
		fs.writeFileSync(path.join(tempDir.path(), "notes.md"), "x");
	});
	afterAll(() => {
		tempDir.removeSync();
	});

	it("lists agents ahead of files and inserts only @Name", async () => {
		const { source } = fakeSource([{ name: "Scout", activity: "reading" }]);
		const editor = makeEditor(source);
		editor.handleInput("@");
		// Agent rows arrive before the file walk; wait for the file row too.
		while (!popupText(editor).includes("notes.md")) {
			const { promise, resolve } = Promise.withResolvers<void>();
			editor.onAutocompleteUpdate = resolve;
			await promise;
		}
		expect(popupText(editor).indexOf("@Scout")).toBeLessThan(popupText(editor).indexOf("notes.md"));
		editor.handleInput("\t");
		expect(editor.getText()).toBe("@Scout ");
	});

	it("keeps an activity-only match and an 11th agent while typing outruns the file search", async () => {
		const roster: FakeAgent[] = Array.from({ length: 10 }, (_, i) => ({ name: `Agent${i}`, activity: "idle" }));
		roster.push({ name: "Late", activity: "waiting for review" });
		const { source } = fakeSource(roster);
		const editor = makeEditor(source);
		editor.handleInput("@");
		await untilPopup(editor);
		expect(popupText(editor)).not.toContain("@Late");
		for (const ch of "wait") editor.handleInput(ch);
		editor.handleInput("\t");
		expect(editor.getText()).toBe("@Late ");
	});

	it("freezes the rows at the @ and recaptures for an @ retyped in the same place", async () => {
		const roster: FakeAgent[] = [{ name: "Scout", activity: "waiting" }];
		const { source, captures } = fakeSource(roster);
		const editor = makeEditor(source);
		editor.handleInput("@");
		await untilPopup(editor);
		roster[0]!.activity = "editing";
		editor.handleInput("w");
		expect(popupText(editor)).toContain("@Scout");
		const before = captures();

		editor.handleInput("\x1b");
		editor.handleInput("\x7f");
		editor.handleInput("\x7f");
		expect(editor.getText()).toBe("");
		editor.handleInput("@");
		expect(captures()).toBe(before + 1);
		await untilPopup(editor);
		for (const ch of "edit") editor.handleInput(ch);
		expect(popupText(editor)).toContain("@Scout");
	});

	it("never accepts a disabled agent row with Tab or Enter", async () => {
		const { source } = fakeSource([{ name: "Advisor", activity: "read-only", disabled: true }]);
		for (const key of ["\t", "\r"]) {
			const editor = makeEditor(source);
			for (const ch of "@Advis") editor.handleInput(ch);
			await untilPopup(editor);
			editor.handleInput(key);
			expect(editor.getText()).not.toContain("@Advisor ");
		}
	});

	it("quotes a file that shares an agent's name, even one past the ten-row cap", async () => {
		const roster: FakeAgent[] = Array.from({ length: 10 }, (_, i) => ({ name: `Agent${i}`, activity: "idle" }));
		roster.push({ name: "notes.md", activity: "idle" });
		const { source } = fakeSource(roster);
		const provider = makeProvider(source);
		provider.beginAtMention?.(["@"], 0, 1);
		const result = await provider.getSuggestions(["@"], 0, 1);
		const values = result?.items.map(item => item.value) ?? [];
		expect(values).not.toContain("@notes.md");
		expect(values).toContain('@"notes.md"');
	});

	it("offers agents only for an @ that starts a word", () => {
		expect(agentMentionPrefixAt("ask @Sc")).toBe("@Sc");
		expect(agentMentionPrefixAt("@")).toBe("@");
		expect(agentMentionPrefixAt("key=@Sc")).toBeUndefined();
		expect(agentMentionPrefixAt('see @"a b')).toBeUndefined();
	});

	it("reads each distinct mentioned agent once, only from plain prompts", () => {
		const known = (name: string) => name === "Scout" || name === "Worker";
		expect(mentionedAgents("@Scout and @Worker, then @Scout. @nobody @src/a.ts", known)).toEqual(["Scout", "Worker"]);
		expect(mentionedAgents("key=@Scout", known)).toEqual([]);
		expect(mentionedAgents("/irc Scout hi @Worker", known)).toEqual([]);
		expect(mentionedAgents("!echo @Scout", known)).toEqual([]);
	});

	it("never reads a mention inside a quoted file reference", () => {
		const known = (name: string) => name === "Scout" || name === "Worker";
		expect(mentionedAgents('@"Planning @Scout notes.md" @Worker hi', known)).toEqual(["Worker"]);
		expect(mentionedAgents("@'Draft @Worker plan.txt' @Scout hi", known)).toEqual(["Scout"]);
		expect(mentionedAgents('@"Scout"', known)).toEqual([]);
		expect(mentionedAgents('see (@"Planning @Scout notes.md") @Worker', known)).toEqual(["Worker"]);
	});

	it("drops open agent rows synchronously when a quote makes the token file-only", async () => {
		const { source } = fakeSource([{ name: "Scout", activity: "idle" }]);
		const editor = makeEditor(source);
		editor.handleInput("@");
		await untilPopup(editor);
		expect(popupText(editor)).toContain("Scout");
		editor.handleInput('"');
		expect(popupText(editor)).not.toContain("Scout");
	});

	it("offers no agent rows inside an unfinished quoted file reference", async () => {
		const { source } = fakeSource([{ name: "Scout", activity: "idle" }]);
		const provider = makeProvider(source);
		const line = 'read @"Planning @Sc';
		const result = await provider.getSuggestions([line], 0, line.length);
		expect(result?.items.map(item => item.value) ?? []).not.toContain("@Scout");
	});

	it("quotes a file row whose name resolves to an agent after punctuation stripping", async () => {
		fs.writeFileSync(path.join(tempDir.path(), "Scout!"), "x");
		const { source } = fakeSource([{ name: "Scout", activity: "idle" }]);
		const provider = makeProvider(source);
		provider.beginAtMention?.(["@"], 0, 1);
		const result = await provider.getSuggestions(["@Scout!"], 0, 7);
		const values = result?.items.map(item => item.value) ?? [];
		expect(values).toContain('@"Scout!"');
		expect(values).not.toContain("@Scout!");
	});
});
