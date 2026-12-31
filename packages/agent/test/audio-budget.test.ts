import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	applyShakeRegion,
	type CompactionPreparation,
	clampMessagesAudio,
	collectShakeRegions,
	compact,
	countResponsesHistoryTokens,
	DEFAULT_COMPACTION_SETTINGS,
	DEFAULT_PRUNE_CONFIG,
	pruneToolOutputs,
	type SessionEntry,
	serializeConversation,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, AudioContent, FetchImpl, Message, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { NON_AUDIO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as snapcompact from "@oh-my-pi/snapcompact";

const HEARING = codexModel("gpt-6.3-astra", ["text", "image", "audio"]);
const DEAF = codexModel("gpt-6.2-astra", ["text", "image"]);
const MARK = "QUJDREVG";

function codexModel(id: string, input: Model["input"]): Model<"openai-codex-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272_000,
		maxTokens: 128_000,
		remoteCompaction: {
			enabled: true,
			api: "openai-codex-responses",
			v2StreamingEnabled: true,
			endpoint: "https://compact.example/v1/responses/compact",
		},
	});
}

function audio(durationSeconds: number | undefined, source: string, data = MARK): AudioContent {
	return { type: "audio", data, mimeType: "audio/wav", durationSeconds, source };
}

function toolResult(id: string, content: ToolResultMessage["content"], toolName = "video_read"): ToolResultMessage {
	return { role: "toolResult", toolCallId: id, toolName, content, isError: false, timestamp: 1 };
}

function call(id: string, args: Record<string, unknown>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "video_read", arguments: args }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: HEARING.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

function wav(seconds: number, dataSize?: number): string {
	const bytes = Buffer.alloc(44 + seconds * 48_000);
	bytes.write("RIFF", 0, "latin1");
	bytes.write("WAVEfmt ", 8, "latin1");
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt32LE(24_000, 24);
	bytes.writeUInt32LE(48_000, 28);
	bytes.write("data", 36, "latin1");
	bytes.writeUInt32LE(dataSize ?? seconds * 48_000, 40);
	return bytes.toString("base64");
}

/** The text of each block where a recording was, `"audio"` where it survived. */
function slots(messages: readonly Message[]): string[] {
	return messages.flatMap(message =>
		message.role === "toolResult"
			? message.content.map(block => (block.type === "text" ? block.text : block.type))
			: [],
	);
}

describe("audio tokens", () => {
	const tokenizer = new Tokenizer(HEARING);
	const count = (block: AudioContent): number => tokenizer.countMessage(toolResult("c", [block]));

	test("cost ten per second, from the declared length or the WAV header", () => {
		expect(count(audio(12, "a"))).toBe(120);
		expect(count(audio(undefined, "a", wav(3)))).toBe(30);
		expect(count(audio(undefined, "a", wav(3, 0xffffffff)))).toBe(30);
	});

	test("cost 12,000 when the length is unknown", () => {
		expect(count(audio(undefined, "a"))).toBe(12_000);
	});

	test("are charged in user messages too", () => {
		expect(tokenizer.countMessage({ role: "user", content: [audio(5, "a")], timestamp: 1 })).toBe(50);
	});

	test("price native input_audio by length, never as text", () => {
		const url = `data:audio/wav;base64,${wav(20)}`;
		const empty = countResponsesHistoryTokens(
			[{ type: "function_call_output", call_id: "c", output: [] }],
			tokenizer,
		);
		const priced = countResponsesHistoryTokens(
			[{ type: "function_call_output", call_id: "c", output: [{ type: "input_audio", audio_url: url }] }],
			tokenizer,
		);
		expect(priced - empty).toBe(200);
	});
});

describe("clampMessagesAudio", () => {
	test("returns the same array when every recording fits", () => {
		const messages: Message[] = [toolResult("a", [audio(600, "a")]), toolResult("b", [audio(600, "b")])];
		expect(clampMessagesAudio(messages, HEARING)).toBe(messages);
	});

	test("evicts the oldest down to three quarters and says what was lost", () => {
		const messages = Array.from({ length: 5 }, (_, i) => toolResult(`${i}`, [audio(300, `clip-${i}.mp4`)]));
		// 1,500 s against about 1,310 s: dropping one would fit, the hysteresis drops two.
		expect(slots(clampMessagesAudio(messages, HEARING))).toEqual([
			"[audio omitted: provider audio limit; 300s; source: clip-0.mp4]",
			"[audio omitted: provider audio limit; 300s; source: clip-1.mp4]",
			"audio",
			"audio",
			"audio",
		]);
	});

	test("repeats its verdicts until the next overflow", () => {
		const clips = Array.from({ length: 7 }, (_, i) => toolResult(`${i}`, [audio(300, `clip-${i}`)]));
		const five = slots(clampMessagesAudio(clips.slice(0, 5), HEARING));
		const six = slots(clampMessagesAudio(clips.slice(0, 6), HEARING));
		expect(six.slice(0, 5)).toEqual(five);
		const seven = slots(clampMessagesAudio(clips, HEARING));
		expect(seven.filter(slot => slot === "audio")).toHaveLength(3);
		expect(seven.at(-1)).toBe("audio");
	});

	test("keeps a long read whole when dropping older recordings is enough", () => {
		const pieces = Array.from({ length: 12 }, (_, i) => audio(100, `piece-${i}`));
		const messages = [toolResult("a", [audio(120, "a")]), toolResult("b", pieces)];
		const kept = slots(clampMessagesAudio(messages, HEARING));
		expect(kept[0]).toContain("source: a");
		expect(kept.slice(1)).toEqual(pieces.map(() => "audio"));
	});

	test("keeps the newest recording even when it nearly fills the budget", () => {
		const messages = [toolResult("a", [audio(200, "a")]), toolResult("b", [audio(1200, "b")])];
		expect(slots(clampMessagesAudio(messages, HEARING))[1]).toBe("audio");
	});

	test("turns payloads the provider would reject into notes", () => {
		for (const data of ["", `blob:sha256:${"0".repeat(64)}`, "not base64!", "QUJ"]) {
			const [slot] = slots(clampMessagesAudio([toolResult("a", [audio(3, "a.wav", data)])], HEARING));
			expect(slot).toBe("[audio unavailable: the stored recording is missing or damaged; 3s; source: a.wav]");
		}
		const [long] = slots(clampMessagesAudio([toolResult("a", [audio(3000, "a.wav")])], HEARING));
		expect(long).toBe("[audio omitted: recording is larger than the provider accepts; 3000s; source: a.wav]");
	});

	test("drops every recording when audio is off, whatever the model", () => {
		const messages = [toolResult("a", [audio(3, "a")])];
		for (const model of [HEARING, DEAF]) {
			expect(slots(clampMessagesAudio(messages, model, false))).toEqual([
				"[audio omitted: audio is turned off in settings]",
			]);
		}
	});

	test("leaves no recording for a model without audio, native history included", () => {
		const messages: Message[] = [
			{
				role: "user",
				content: [audio(3, "voice")],
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: "openai-codex",
					items: [
						{
							type: "message",
							role: "user",
							content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${MARK}` }],
						},
					],
				},
				timestamp: 1,
			},
			toolResult("a", [audio(3, "a")]),
		];
		const clamped = JSON.stringify(clampMessagesAudio(messages, DEAF));
		expect(clamped).not.toContain(MARK);
		expect(clamped.split(NON_AUDIO_PLACEHOLDER)).toHaveLength(4);
	});
});

describe("compaction requests", () => {
	/** Bodies of the V2 and V1 requests; both are refused so compaction tries each. */
	async function remoteBodies(model: Model, clips: AudioContent[], history?: AudioContent): Promise<string[]> {
		const bodies: string[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			bodies.push(String(init?.body));
			return new Response(JSON.stringify({ error: { message: "refused" } }), { status: 400 });
		};
		const messages: AgentMessage[] = clips.flatMap((clip, i) => [
			call(`call_${i}`, { path: "a.mp4" }),
			toolResult(`call_${i}`, [{ type: "text", text: `label ${i}` }, clip]),
		]);
		const preparation: CompactionPreparation = {
			firstKeptEntryId: "kept",
			messagesToSummarize: [{ role: "user", content: "watch these", timestamp: 1 }, ...messages],
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "go on", timestamp: 2 }],
			isSplitTurn: false,
			tokensBefore: 1000,
			fileOps: snapcompact.createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteStreamingV2Enabled: true },
			...(history && {
				previousPreserveData: {
					openaiRemoteCompaction: {
						version: "v2",
						provider: "openai-codex",
						replacementHistory: [
							{
								type: "message",
								role: "user",
								content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${history.data}` }],
							},
							{ type: "compaction", encrypted_content: "opaque" },
						],
						usedTokens: 10,
					},
				},
			}),
		};
		await compact(preparation, model, "test-key", undefined, undefined, { fetch: fetchMock }).catch(() => undefined);
		return bodies.filter(body => body.includes("label 0"));
	}

	test("carry recordings in place to a model that hears", async () => {
		const bodies = await remoteBodies(HEARING, [audio(3, "a")]);
		expect(bodies.length).toBeGreaterThanOrEqual(2);
		for (const body of bodies) expect(body).toContain(`"audio_url":"data:audio/wav;base64,${MARK}"`);
	});

	test("carry no audio bytes to a model that does not, earlier history included", async () => {
		const bodies = await remoteBodies(DEAF, [audio(3, "a")], audio(3, "old", "T0xET0xE"));
		expect(bodies.length).toBeGreaterThanOrEqual(2);
		for (const body of bodies) {
			expect(body).not.toContain(MARK);
			expect(body).not.toContain("T0xET0xE");
			expect(body).toContain(NON_AUDIO_PLACEHOLDER);
		}
	});

	test("respect the decoded-audio budget", async () => {
		const clips = Array.from({ length: 5 }, (_, i) => audio(300, `clip-${i}`));
		for (const body of await remoteBodies(HEARING, clips)) {
			expect(body.split(MARK)).toHaveLength(4);
			expect(body).toContain("[audio omitted: provider audio limit; 300s; source: clip-0]");
		}
	});

	test("name a recording in a text summary without its bytes", () => {
		const text = serializeConversation([{ role: "user", content: [audio(3, "memo.wav")], timestamp: 1 }]);
		expect(text).toBe("[User]: [audio recording; 3s; source: memo.wav]");
	});
});

describe("elided video_read results", () => {
	function session(): { entries: SessionEntry[]; result: ToolResultMessage } {
		const result = toolResult("call_v", [
			{ type: "text", text: "clip.mp4, 2.000s to 9.000s" },
			audio(7, "clip.mp4"),
			{ type: "text", text: "t=2.000s" },
			{ type: "image", data: "aW1n", mimeType: "image/jpeg" },
		]);
		const messages: AgentMessage[] = [
			call("call_v", { path: "clip.mp4", start_seconds: 2, end_seconds: 9 }),
			result,
			{ role: "user", content: "filler ".repeat(60_000), timestamp: 2 },
		];
		const entries = messages.map((message, i): SessionEntry => ({
			type: "message",
			id: `e${i}`,
			parentId: i === 0 ? null : `e${i - 1}`,
			timestamp: new Date(0).toISOString(),
			message,
		}));
		return { entries, result };
	}
	const NOTE = "[video_read result elided: clip.mp4, 2s to 9s; call video_read again to see and hear it]";

	test("shake replaces text, frames and audio together", () => {
		const { entries, result } = session();
		const tokenizer = new Tokenizer(HEARING);
		const whole = tokenizer.countMessage(result);
		const [region] = collectShakeRegions(entries, tokenizer, AGGRESSIVE_SHAKE_CONFIG);
		if (!region) throw new Error("expected a region");
		expect(region.tokens).toBe(whole);
		applyShakeRegion(region, "[shaken]", 2);
		expect(result.content).toEqual([{ type: "text", text: `${NOTE}\n[shaken]` }]);
	});

	test("pruning names the interval", () => {
		const { entries, result } = session();
		// Age pruning counts tool results only, so nothing is protected here.
		const pruned = pruneToolOutputs(entries, new Tokenizer(HEARING), {
			...DEFAULT_PRUNE_CONFIG,
			protectTokens: 0,
			minimumSavings: 0,
		});
		expect(pruned.prunedCount).toBe(1);
		expect(result.content).toEqual([{ type: "text", text: NOTE }]);
	});
});
