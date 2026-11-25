import { afterEach, describe, expect, test } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	createSlimEncoder,
	DEFAULT_SLIM_LIMITS,
	newSlimStats,
	pieces,
	type SlimEncoder,
	type SlimEvent,
	stringChars,
} from "./slim";

afterEach(() => clearCustomApis());

function frames(body: string): string[] {
	return body
		.split("\n\n")
		.filter(part => part.startsWith("data: "))
		.map(part => part.slice("data: ".length));
}

async function ask(encodePiNative?: SlimEncoder): Promise<string> {
	registerMockApi();
	const storage = await AuthStorage.create(":memory:");
	storage.keys.setRuntime("openrouter", "not-a-key");
	const mock = createMockModel({ provider: "openrouter", id: "hook-test" });
	mock.push({ content: ["first ", { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }] });
	const router = createAuthGatewayRouter({ storage, resolveModel: () => mock, encodePiNative });
	try {
		const response = await router.route(
			new Request("http://x/v1/pi/stream", {
				method: "POST",
				body: JSON.stringify({ modelId: "hook-test", context: { messages: [] }, options: {} }),
			}),
			"test",
		);
		expect(response.status).toBe(200);
		return await response.text();
	} finally {
		router.close();
		storage.close();
	}
}

describe("the encodePiNative hook on the pi-native route", () => {
	// The upstream edit must leave nightly's wire alone when no host sets the hook.
	test("absent, the route answers in the verbatim encoding", async () => {
		const events = frames(await ask()).filter(data => data !== "[DONE]");
		const parsed = events.map(data => JSON.parse(data) as AssistantMessageEvent);
		expect(parsed.map(event => event.type)).toEqual([
			"start",
			"text_start",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		// Verbatim means the rolling partial on every event and the message on `done`.
		for (const event of parsed.slice(0, -1)) expect("partial" in event && event.partial.role).toBe("assistant");
		const last = parsed.at(-1);
		expect(last?.type === "done" && last.message.content).toEqual([
			{ type: "text", text: "first " },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } },
		]);
	});

	test("set, the route answers through it and the message survives whole", async () => {
		const stats = newSlimStats();
		const body = await ask(createSlimEncoder(DEFAULT_SLIM_LIMITS, stats));
		const events = frames(body)
			.filter(data => data !== "[DONE]")
			.map(data => JSON.parse(data) as SlimEvent);
		expect(body).not.toContain('"partial"');
		expect(events.find(event => event.type === "toolcall_start")).toEqual({
			type: "toolcall_start",
			contentIndex: 1,
			id: "call_1",
			toolName: "read",
		});
		const message = JSON.parse(
			events.map(event => (event.type === "done_chunk" ? event.data : "")).join(""),
		) as AssistantMessage;
		expect(message.content).toEqual([
			{ type: "text", text: "first " },
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } },
		]);
		expect(events.at(-1)).toEqual({ type: "done", reason: "toolUse" });
		expect(stats).toMatchObject({ streams: 1, open: 0, queuedBytes: 0 });
	});
});

describe("slim encoder", () => {
	test("long text is cut into frames that never split a surrogate pair", () => {
		// The pair sits across the cut at 16384.
		const text = `${"a".repeat(16 * 1024 - 1)}🙂${"b".repeat(40_000)}`;
		const parts = [...pieces(text)];
		expect(parts.length).toBe(4);
		expect(parts.join("")).toBe(text);
		for (const part of parts) {
			expect(part.length).toBeLessThanOrEqual(16 * 1024);
			// A lone surrogate does not survive a UTF-8 round trip.
			expect(new TextDecoder().decode(new TextEncoder().encode(part))).toBe(part);
		}
		expect([...pieces("")]).toEqual([""]);
	});

	test("the size of a reply is counted without serializing it", () => {
		expect(stringChars([{ type: "text", text: "abcd" }, { arguments: { a: ["xy", 3, null] } }])).toBe(4 + 4 + 2);
	});

	test("frames wait for the reader, and a reader that leaves early stops the provider", async () => {
		const events = new AssistantMessageEventStream();
		const stats = newSlimStats();
		let cancelled = 0;
		const body = createSlimEncoder(DEFAULT_SLIM_LIMITS, stats)(
			events,
			"m",
			{},
			{
				onCancel: () => {
					cancelled++;
				},
			},
		);
		const partial = { role: "assistant", content: [], usage: {} } as unknown as AssistantMessage;
		events.push({ type: "start", partial });
		events.push({ type: "text_delta", contentIndex: 0, delta: "held", partial });
		const reader = body.getReader();
		const decoder = new TextDecoder();
		expect(decoder.decode((await reader.read()).value)).toBe(": keepalive\n\n");
		// How many reads the two frames take depends on when the provider's events are picked up.
		const got: string[] = [];
		while (got.length < 2) got.push(...frames(decoder.decode((await reader.read()).value)));
		expect(got).toEqual(['{"type":"start"}', '{"type":"text_delta","contentIndex":0,"delta":"held"}']);
		expect(cancelled).toBe(0);
		await reader.cancel();
		expect(cancelled).toBe(1);
		expect(stats).toMatchObject({ open: 0, queuedBytes: 0 });
	});
});
