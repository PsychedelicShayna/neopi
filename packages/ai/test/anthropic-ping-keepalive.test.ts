import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { streamAnthropic as streamWithWatchdog } from "../src/providers/register-builtins";
import { raceWithSignal } from "../src/utils/abort";
import { streamAnthropic } from "../src/providers/anthropic";
import { waitForDelayOrAbort } from "./helpers";
import {
	type AnthropicEvent,
	anthropicSonnet,
	sayHiContext,
	contentOf,
	messageEnd,
	messageStart,
	toolUseBlock,
} from "./helpers/tai10-anthropic";

/** `waitMs` elapses (fake clock) before the event is yielded; "hang-with-pings" pings forever. */
type ScriptStep = { waitMs: number; event: AnthropicEvent | "hang-with-pings" };

const STALLED = "Anthropic stream stalled while waiting for the next event";
const opening = [
	messageStart("msg_ping_keepalive"),
	...toolUseBlock(0, "toolu_ping_keepalive", "write", '{"path":"notes.md",', { close: false }),
];
const closing: AnthropicEvent[] = [
	{
		type: "content_block_delta",
		index: 0,
		delta: { type: "input_json_delta", partial_json: '"content":"hello world"}' },
	},
	{ type: "content_block_stop", index: 0 },
	...messageEnd("tool_use"),
];
const now = (events: AnthropicEvent[]): ScriptStep[] => events.map(event => ({ waitMs: 0, event }));

async function drainMicrotasks(count = 30): Promise<void> {
	for (let i = 0; i < count; i++) await Promise.resolve();
}

/** Streams `script` under a 1s idle budget, advancing the fake clock `stepMs` at a time until settled. */
async function runScript(script: ScriptStep[], { stepMs, maxSteps }: { stepMs: number; maxSteps: number }) {
	let pings = 0;
	let started = false;
	const controller = new AbortController();
	const create = (_body: unknown, requestOptions?: { signal?: AbortSignal }) => {
		const signal = requestOptions?.signal;
		const data = {
			async *[Symbol.asyncIterator]() {
				started = true;
				for (const step of script) {
					if (step.event === "hang-with-pings") {
						// Wedged upstream: no semantic events, but the edge keeps the SSE alive with pings.
						while (true) {
							await waitForDelayOrAbort(step.waitMs, signal);
							pings++;
							yield { type: "ping" };
						}
					}
					if (step.waitMs > 0) await waitForDelayOrAbort(step.waitMs, signal);
					if (step.event.type === "ping") pings++;
					yield step.event;
				}
			},
		};
		const response = new Response(null, { status: 200 });
		return { withResponse: async () => ({ data, response, request_id: "req_ping_keepalive" }) };
	};
	const providerRetryWait = vi.fn(async () => {});
	let settled = false;
	const resultPromise = streamAnthropic(
		anthropicSonnet,
		{ messages: [{ role: "user", content: "write a file", timestamp: 0 }] },
		{
			client: { messages: { create } } as never,
			signal: controller.signal,
			streamFirstEventTimeoutMs: 1_000,
			streamIdleTimeoutMs: 1_000,
			providerRetryWait,
		},
	)
		.result()
		.finally(() => {
			settled = true;
		});
	try {
		for (let i = 0; i < 1000 && !started; i++) await Promise.resolve();
		expect(started).toBe(true);
		await drainMicrotasks();
		let steps = 0;
		while (steps < maxSteps && !settled) {
			vi.advanceTimersByTime(stepMs);
			await drainMicrotasks();
			steps++;
		}
		expect(settled).toBe(true);
		// Mid-stream idle stalls are terminal for the provider loop (session-level auto-retry owns recovery).
		expect(providerRetryWait).not.toHaveBeenCalled();
		return { result: await resultPromise, steps, pings };
	} finally {
		controller.abort();
		await resultPromise;
	}
}

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("Anthropic caller abort usage", () => {
	it("preserves prompt usage reported before the first content event", async () => {
		const controller = new AbortController();
		const firstFrameRead = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const timestamp = 1_750_000_000_000;
		const now = vi.spyOn(Date, "now").mockReturnValue(timestamp);
		const client = {
			messages: {
				create: () => ({
					async withResponse() {
						return {
							data: {
								async *[Symbol.asyncIterator]() {
									yield messageStart("msg_abort");
									firstFrameRead.resolve();
									await release.promise;
								},
							},
							response: new Response(),
							request_id: "req_abort",
						};
					},
				}),
			},
		};
		const stream = streamWithWatchdog(anthropicSonnet, sayHiContext, { client, signal: controller.signal });
		const deadline = AbortSignal.timeout(2_000);
		try {
			await raceWithSignal(firstFrameRead.promise, deadline);
			now.mockReturnValue(timestamp + 500);
			controller.abort();
			expect((await raceWithSignal(stream[Symbol.asyncIterator]().next(), deadline)).value).toMatchObject({
				type: "error",
				reason: "aborted",
				error: { timestamp, usage: { input: 12, totalTokens: 12 } },
			});
			expect(await stream.result()).toMatchObject({
				stopReason: "aborted",
				timestamp,
				usage: { input: 12, totalTokens: 12 },
			});
		} finally {
			controller.abort();
			release.resolve();
		}
	});

	it("does not bill a Copilot estimate when aborted before headers", async () => {
		const controller = new AbortController();
		const release = Promise.withResolvers<Response>();
		const modelOnCopilot = buildModel({
			...anthropicSonnet,
			provider: "github-copilot",
			baseUrl: "https://api.githubcopilot.com",
			premiumMultiplier: 3,
		});
		const stream = streamWithWatchdog(modelOnCopilot, sayHiContext, {
			apiKey: "ghu_test_token",
			acceptEmptyResponse: true,
			fetch: () => release.promise,
			signal: controller.signal,
		});
		const deadline = AbortSignal.timeout(2_000);
		const iterator = stream[Symbol.asyncIterator]();
		try {
			expect((await raceWithSignal(iterator.next(), deadline)).value?.type).toBe("start");
			controller.abort();
			const result = await raceWithSignal(stream.result(), deadline);
			expect(result.stopReason).toBe("aborted");
			expect(result.usage.totalTokens).toBe(0);
			expect(result.usage.premiumRequests).toBeUndefined();
		} finally {
			controller.abort();
			release.resolve(new Response(null, { status: 499 }));
			await iterator.return?.();
		}
	});
});

describe("anthropic ping keepalive idle cap", () => {
	it("times out a stalled tool-call stream instead of letting pings extend it forever (#4900)", async () => {
		const { result, steps, pings } = await runScript([...now(opening), { waitMs: 500, event: "hang-with-pings" }], {
			stepMs: 500,
			maxSteps: 40,
		});
		// Cap (3x idle = 3_000ms) + idle budget (1_000ms) = fires at 3_500-4_000 fake ms.
		expect(steps).toBeLessThanOrEqual(9);
		// Keepalives within the window were honored before the watchdog fired.
		expect(pings).toBeGreaterThanOrEqual(5);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(STALLED);
	});

	it("times out a stream of empty deltas instead of letting them renew the ping keepalive", async () => {
		const emptyDelta = {
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: "" },
		};
		const { result } = await runScript(
			[
				...now(opening.slice(0, 2)),
				...Array.from({ length: 24 }, () => [
					{ waitMs: 250, event: emptyDelta },
					{ waitMs: 250, event: { type: "ping" } },
				]).flat(),
				{ waitMs: 500, event: "hang-with-pings" },
			],
			{ stepMs: 500, maxSteps: 9 },
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(STALLED);
	});

	it("keeps a slow-but-alive stream open across ping-bridged gaps within the cap", async () => {
		// A 1_800ms silent gap (> 1_000ms idle budget) bridged by two pings, then progress resumes.
		const { result, pings } = await runScript(
			[
				...now(opening),
				{ waitMs: 600, event: { type: "ping" } },
				{ waitMs: 600, event: { type: "ping" } },
				{ waitMs: 600, event: closing[0]! },
				...now(closing.slice(1)),
			],
			{ stepMs: 200, maxSteps: 30 },
		);
		expect(pings).toBe(2);
		expect(result.errorMessage).toBeUndefined();
		expect(result.stopReason).toBe("toolUse");
		expect(contentOf(result)).toEqual([
			{
				type: "toolCall",
				id: "toolu_ping_keepalive",
				name: "write",
				arguments: { path: "notes.md", content: "hello world" },
			},
		]);
	});
});
