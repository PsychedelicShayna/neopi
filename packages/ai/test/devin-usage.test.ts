import { describe, expect, it, vi } from "bun:test";
import { streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import { streamDevin as streamWithWatchdog } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { raceWithSignal } from "@oh-my-pi/pi-ai/utils/abort";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
	ModelUsageStatsSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

function frameConnectMessage(payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, 0);
	view.setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

const devinModel: Model<"devin-agent"> = buildModel({
	id: "devin-test",
	name: "Devin Test",
	api: "devin-agent",
	provider: "devin",
	baseUrl: "https://server.codeium.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1,
	maxTokens: 1,
});

const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

describe("streamDevin usage", () => {
	it("includes cached tokens in totalTokens", async () => {
		const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
		const response = create(GetChatMessageResponseSchema, {
			messageId: "msg-1",
			stopReason: StopReason.STOP_PATTERN,
			usage: create(ModelUsageStatsSchema, {
				inputTokens: 11n,
				outputTokens: 7n,
				cacheReadTokens: 100n,
				cacheWriteTokens: 13n,
			}),
		});
		const responseFrame = frameConnectMessage(toBinary(GetChatMessageResponseSchema, response));
		const fetchImpl = (async (input: string | URL | Request) => {
			if (String(input).includes("GetUserJwt")) return new Response(authPayload);
			return new Response(responseFrame);
		}) as typeof fetch;

		const result = await streamDevin(devinModel, context, { apiKey: "token", fetch: fetchImpl }).result();

		expect(result.usage).toMatchObject({
			input: 11,
			output: 7,
			cacheRead: 100,
			cacheWrite: 13,
			totalTokens: 131,
		});
	});

	it("prices reported usage on caller abort without waiting for EOF", async () => {
		const controller = new AbortController();
		const waitingForEof = Promise.withResolvers<void>();
		const deadline = AbortSignal.timeout(2_000);
		const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
		const usage = create(ModelUsageStatsSchema, { inputTokens: 1000n, outputTokens: 500n });
		const frame = frameConnectMessage(
			toBinary(GetChatMessageResponseSchema, create(GetChatMessageResponseSchema, { usage })),
		);
		const timestamp = 1_750_000_000_000;
		const now = vi.spyOn(Date, "now").mockReturnValue(timestamp);
		let release: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>(
			{
				pull(stream) {
					if (!release) {
						release = stream;
						now.mockReturnValue(timestamp + 1000);
						stream.enqueue(frame);
					} else {
						waitingForEof.resolve();
					}
				},
			},
			{ highWaterMark: 0 },
		);
		const result = streamWithWatchdog(
			{
				...devinModel,
				cost: {
					input: 2,
					output: 8,
					cacheRead: 0,
					cacheWrite: 0,
					timeBased: {
						offPeakMultiplier: 1,
						peakWindows: [],
						effectiveRates: [
							{ effectiveFrom: timestamp + 1000, input: 20, output: 80, cacheRead: 0, cacheWrite: 0 },
						],
					},
				},
			},
			context,
			{
				apiKey: "token",
				fetch: async input =>
					String(input).includes("GetUserJwt") ? new Response(authPayload) : new Response(body),
				signal: controller.signal,
			},
		).result();
		try {
			await raceWithSignal(waitingForEof.promise, deadline);
			controller.abort();
			const reply = await raceWithSignal(result, deadline);
			expect(reply).toMatchObject({
				stopReason: "aborted",
				timestamp,
				usage: { input: 1000, output: 500, totalTokens: 1500, cost: { input: 0.002, output: 0.004, total: 0.006 } },
			});
		} finally {
			controller.abort();
			now.mockRestore();
			release?.close();
		}
	});
});
