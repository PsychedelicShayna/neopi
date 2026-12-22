import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSessionEntry, parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-streaming-");

/** Larger than one parser read chunk, so the line crosses chunk boundaries. */
const HUGE = 5 * 1024 * 1024 + 17;

function assistant(id: string, text = "ok"): string {
	return `${JSON.stringify({
		type: "message",
		id,
		timestamp: "2026-09-07T12:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			stopReason: "stop",
			timestamp: 0,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	})}\n`;
}

function custom(bytes: number): string {
	const line = JSON.stringify({ type: "custom", padding: "" });
	return `${JSON.stringify({ type: "custom", padding: "é".repeat(Math.max(0, (bytes - line.length - 1) >> 1)) })}\n`;
}

const tier = (value: string): string => `${JSON.stringify({ type: "service_tier_change", serviceTier: value })}\n`;

/** The fixed-width first line `updateSessionTitle` rewrites in place. */
function titleSlot(title: string): string {
	const line = JSON.stringify({ type: "title", v: 1, title, updatedAt: "2026-09-07T12:00:00.000Z", pad: "" });
	return `${JSON.stringify({ type: "title", v: 1, title, updatedAt: "2026-09-07T12:00:00.000Z", pad: " ".repeat(255 - line.length) })}\n`;
}

async function session(content: string): Promise<string> {
	const file = path.join(getSessionsDir(), "--tmp--streaming", "session.jsonl");
	await Bun.write(file, content);
	return file;
}

async function overwriteInPlace(file: string, offset: number, text: string): Promise<void> {
	const handle = await fs.open(file, "r+");
	try {
		await handle.write(Buffer.from(text), 0, Buffer.byteLength(text), offset);
	} finally {
		await handle.close();
	}
	const later = new Date(Date.now() + 60_000);
	await fs.utimes(file, later, later);
}

describe("streamed session parsing", () => {
	it("parses lines that cross read chunks, CRLF endings and a complete unterminated final entry", async () => {
		const content = `${custom(HUGE)}${assistant("a", "ü".repeat(HUGE >> 1)).replace(/\n$/, "\r\n")}${assistant("b").trimEnd()}`;
		const file = await session(content);

		const result = await parseSessionFile(file);

		expect(result.stats.map(row => row.entryId)).toEqual(["a", "b"]);
		expect(result.newOffset).toBe(Buffer.byteLength(content));
	});

	it("retries an incomplete final line after a multi-chunk tail", async () => {
		const reply = assistant("b");
		const split = reply.length >> 1;
		const head = `${custom(HUGE)}${assistant("a")}`;
		const file = await session(head + reply.slice(0, split));

		const first = await parseSessionFile(file);
		expect(first.stats.map(row => row.entryId)).toEqual(["a"]);
		expect(first.newOffset).toBe(Buffer.byteLength(head));

		await fs.appendFile(file, reply.slice(split));
		const second = await parseSessionFile(file, first.newOffset, first.parserState);
		expect(second.reset).toBe(false);
		expect(second.stats.map(row => row.entryId)).toEqual(["b"]);
		expect(second.newOffset).toBe(Buffer.byteLength(head + reply));
	});

	it("keeps the previous checkpoint bytes across a short append and excludes the unfinished line", async () => {
		const head = assistant("a");
		const file = await session(head);
		const first = await parseSessionFile(file);
		const change = tier("priority");
		const reply = assistant("b");
		await fs.appendFile(file, change + reply.slice(0, 20));
		const partial = await parseSessionFile(file, first.newOffset, first.parserState);
		expect(partial.reset).toBe(false);
		expect(partial.newOffset).toBe(Buffer.byteLength(head + change));

		await fs.appendFile(file, reply.slice(20));
		const resumed = await parseSessionFile(file, partial.newOffset, partial.parserState);
		expect(resumed.reset).toBe(false);
		expect(resumed.stats.map(row => row.entryId)).toEqual(["b"]);
	});

	it("rebuilds the service tier and cursor from a multi-chunk prefix for offset-only callers", async () => {
		const prefix = `${tier("priority")}${custom(HUGE)}`;
		const file = await session(prefix + assistant("a"));
		const full = await parseSessionFile(file);

		const tail = await parseSessionFile(file, Buffer.byteLength(prefix));

		expect(tail.stats).toEqual(full.stats);
		expect(tail.newOffset).toBe(full.newOffset);
		expect(tail.parserState?.checkpoint).toBe(full.parserState?.checkpoint);
		expect(tail.parserState?.pendingReplies).toEqual(full.parserState?.pendingReplies);
		expect(tail.parserState?.serviceTier).toEqual(full.parserState?.serviceTier);
		expect(tail.parserState?.serviceTier).not.toBeNull();
	});

	it("skips the remainder of a line when an offset-only caller starts inside it", async () => {
		const prefix = tier("priority");
		const file = await session(prefix + custom(HUGE) + assistant("a"));
		const full = await parseSessionFile(file);

		const tail = await parseSessionFile(file, Buffer.byteLength(prefix) + 1024);

		expect(tail.stats).toEqual(full.stats);
		expect(tail.newOffset).toBe(full.newOffset);
		expect(tail.parserState?.checkpoint).toBe(full.parserState?.checkpoint);
	});

	it("rebuilds after an in-place title slot rewrite that keeps the size", async () => {
		const file = await session(titleSlot("first") + assistant("a") + custom(1024));
		const first = await parseSessionFile(file);

		await overwriteInPlace(file, 0, titleSlot("second"));
		const second = await parseSessionFile(file, first.newOffset, first.parserState);

		expect(second.reset).toBe(true);
		expect(second.stats.map(row => row.entryId)).toEqual(["a"]);
		expect(second.parserState?.spotlight?.title).toBe("second");
	});

	it("rebuilds after a same-size rewrite before an unchanged tail checkpoint", async () => {
		const content = titleSlot("first") + assistant("aaa") + custom(1024);
		const file = await session(content);
		const first = await parseSessionFile(file);

		await overwriteInPlace(file, content.indexOf('"aaa"'), '"bbb"');
		const second = await parseSessionFile(file, first.newOffset, first.parserState);

		expect(second.parserState?.checkpoint).toBe(first.parserState?.checkpoint);
		expect(second.reset).toBe(true);
		expect(second.stats.map(row => row.entryId)).toEqual(["bbb"]);
	});

	it("skips lines that parse as JSON primitives, including a cut-off number at an offset-only caller's EOF", async () => {
		const reply = assistant("b").replace(/\n$/, "");
		const cut = reply.indexOf("gpt-5.4") + "gpt-5.4".length;
		const head = `${assistant("a")}42\ntrue\n"text"\nnull\n`;
		const partial = `${head}${reply.slice(0, cut)}`;
		expect(partial.at(-1)).toMatch(/\d/);
		const file = await session(partial);

		const full = await parseSessionFile(file);
		expect(full.stats.map(row => row.entryId)).toEqual(["a"]);
		expect(full.newOffset).toBe(Buffer.byteLength(head));

		const size = Buffer.byteLength(partial);
		const lastByte = await parseSessionFile(file, size - 1);
		expect(lastByte.stats).toEqual([]);
		expect(lastByte.newOffset).toBe(size - 1);

		await fs.appendFile(file, `${reply.slice(cut)}\n`);
		const resumed = await parseSessionFile(file, full.newOffset, full.parserState);
		expect(resumed.reset).toBe(false);
		expect(resumed.stats.map(row => row.entryId)).toEqual(["b"]);
	});

	it("parses an unterminated final line larger than a read chunk", async () => {
		const last = assistant("big", "x".repeat(HUGE)).trimEnd();
		const content = `${assistant("a")}${last}`;
		const file = await session(content);

		const result = await parseSessionFile(file);

		expect(result.stats.map(row => row.entryId)).toEqual(["a", "big"]);
		expect(result.newOffset).toBe(Buffer.byteLength(content));
	});
});

describe("session entry lookup", () => {
	it("finds IDs spelled with JSON escapes and serializes the searched ID", async () => {
		const file = await session(
			[
				'{"type":"custom","id":"a\\u0062"}',
				'{"type":"custom","id":"x\\/y"}',
				`${JSON.stringify({ type: "custom", id: 'q"uote' })}`,
				'{"type":"custom","id":"plain","note":"ab x/y"}',
				"",
			].join("\n"),
		);

		expect(await getSessionEntry(file, "ab")).toMatchObject({ id: "ab" });
		expect(await getSessionEntry(file, "x/y")).toMatchObject({ id: "x/y" });
		expect(await getSessionEntry(file, 'q"uote')).toMatchObject({ id: 'q"uote' });
		expect(await getSessionEntry(file, "plain")).toMatchObject({ note: "ab x/y" });
		expect(await getSessionEntry(file, "missing")).toBeNull();
	});
});
