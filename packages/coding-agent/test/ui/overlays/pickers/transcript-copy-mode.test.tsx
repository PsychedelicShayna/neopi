/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { SessionMessageEntryLike } from "../../../../src/session/transcript/transcript-entry";
import { TranscriptCopyMode } from "../../../../src/ui/overlays/pickers/transcript-copy-mode";
import { Transcript, type TranscriptBlock } from "../../../../src/ui/shell/transcript";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

const WIDTH = 60;
const HEIGHT = 12;
let terminal: TestTerminal | undefined;
afterEach(() => { terminal?.dispose(); terminal = undefined; });
function user(text: string, timestamp: number): SessionMessageEntryLike {
	return {
		type: "message",
		id: `u${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: text, timestamp },
	};
}

function reply(text: string, timestamp: number): SessionMessageEntryLike {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	};
	return {
		type: "message",
		id: `r${timestamp}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message,
	};
}

function open(entries: SessionMessageEntryLike[]) {
	const yanks: string[] = [];
	let closed = 0;
	const users = new Set<TranscriptBlock>();
	const term = terminal = createTestTerminal(() => ({ layer: <TranscriptCopyMode
		entries={entries}
		size={() => ({ columns: WIDTH, rows: HEIGHT })}
		replay={() => {
			const transcript = new Transcript();
			for (const { message } of entries) {
				if (message.role !== "user" && message.role !== "assistant") continue;
				const text = typeof message.content === "string" ? message.content : message.content.map(part => part.type === "text" ? part.text : "").join("");
				const block = transcript.append(() => <col>{text.split("\n").map((line, index) => <text key={String(index)} spans={[{ t: line }]} />)}</col>);
				if (message.role === "user") users.add(block);
			}
			return { blocks: () => transcript.blocks(), dispose: () => transcript.clear() };
		}}
		kind={block => users.has(block) ? "user" : "assistant"}
		onYank={text => yanks.push(text)} onClose={() => closed++}
	/> }), { columns: WIDTH, rows: HEIGHT });
	term.focus(term.surface.layer()[0]!);
	term.render();
	return {
		yanks, closed: () => closed, render: () => term.rows(), plain: () => term.screen(),
		send: (...keys: string[]) => {
			for (const key of keys) {
				const id = new Map([["\x16", "ctrl+v"], ["\x1b", "escape"], ["\x03", "ctrl+c"], ["\r", "enter"]]).get(key);
				if (id) term.press(id); else term.type(key);
			}
		},
	};
}

const TRANSCRIPT = [
	user("Show me a snippet", 1),
	reply("Here it is:\n\n```ts\nconst answer = 42;\n```\n\nDone.", 2),
	user("Thanks", 3),
	reply("Anytime.", 4),
];

describe("transcript copy mode view", () => {
	it("opens at the end with a cursor, the mode and the position in the footer", () => {
		const h = open(TRANSCRIPT);
		const rows = h.plain();
		expect(rows.some(row => row.includes("Copy mode"))).toBe(true);
		expect(rows.some(row => row.includes("Anytime."))).toBe(true);
		const footer = rows.at(-2)!;
		expect(footer).toContain("COPY");
		expect(footer).toMatch(/\d+:\d+\/\d+$/);
		// The cursor is drawn inverse on the grapheme it rests on.
		expect(h.render().some(row => row.includes("\x1b[7mA"))).toBe(true);
	});

	it("yanks a code block with yic, stays open, and closes on q", () => {
		const h = open(TRANSCRIPT);
		h.render();
		h.send("[", "c", "y", "i", "c");
		expect(h.yanks).toEqual(["const answer = 42;"]);
		expect(h.closed()).toBe(0);
		expect(h.plain().at(-2)).toContain("Copied 18 characters");
		h.send("q");
		expect(h.closed()).toBe(1);
	});

	it("shows Visual modes in the footer and yanks the selection with decoded terminal keys", () => {
		const h = open(TRANSCRIPT);
		h.render();
		h.send("[", "u", "V");
		expect(h.plain().at(-2)).toContain("V-LINE");
		h.send("y");
		expect(h.yanks).toEqual(["Thanks"]);
		expect(h.plain().at(-2)).toContain("COPY");
		h.send("\x16");
		expect(h.plain().at(-2)).toContain("V-BLOCK");
		h.send("\x1b");
		expect(h.plain().at(-2)).toContain("COPY");
		expect(h.closed()).toBe(0);
	});

	it("highlights matches while the search is typed", () => {
		const h = open(TRANSCRIPT);
		h.render();
		h.send("?", "a", "n");
		expect(h.plain().at(-2)).toContain("?an");
		expect(h.render().join("\n")).toContain("\x1b[7m");
		h.send("\r");
		const footer = h.plain().at(-2)!;
		expect(footer).toMatch(/\[\d+\/\d+\]/);
	});

	it("Ctrl+C closes from a Visual selection", () => {
		const h = open(TRANSCRIPT);
		h.render();
		h.send("v", "\x03");
		expect(h.closed()).toBe(1);
		expect(h.yanks).toEqual([]);
	});
});
