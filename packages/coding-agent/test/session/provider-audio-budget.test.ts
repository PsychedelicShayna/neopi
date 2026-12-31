import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, Context, Model, ToolResultMessage, UserContentBlock } from "@oh-my-pi/pi-ai";
import { NON_AUDIO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildShareSnapshot } from "@oh-my-pi/pi-coding-agent/export/share";
import { BlobStore, isBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { stripImagesFromMessageCopy } from "@oh-my-pi/pi-coding-agent/session/messages";
import { clampProviderContextAudio } from "@oh-my-pi/pi-coding-agent/session/provider-audio-budget";
import {
	clampProviderContextImageBytes,
	clampProviderContextImages,
} from "@oh-my-pi/pi-coding-agent/session/provider-image-budget";
import type { FileEntry, SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import {
	SessionProviderBoundary,
	type SessionProviderBoundaryHost,
} from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import { TempDir } from "@oh-my-pi/pi-utils";

const HEARING = codexModel("gpt-6.3-astra", ["text", "image", "audio"]);
const DEAF = codexModel("gpt-6.2-astra", ["text", "image"]);

function codexModel(id: string, input: Model["input"], imageCountBudget?: number): Model {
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
		imageCountBudget,
	});
}

/** A clip whose base64 is well past the 500,000 characters persistence truncates at. */
function longClip(): AudioContent {
	const bytes = new Uint8Array(600_000);
	for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + (i >> 8)) & 0xff;
	return {
		type: "audio",
		data: Buffer.from(bytes).toString("base64"),
		mimeType: "audio/ogg",
		durationSeconds: 100,
		source: "clip.mp4 0.000s to 100.000s",
	};
}

function toolResult(content: UserContentBlock[], toolName = "video_read"): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call_v", toolName, content, isError: false, timestamp: 1 };
}

function entry(message: AgentMessage): SessionMessageEntry {
	return { type: "message", id: "e1", parentId: null, timestamp: new Date(0).toISOString(), message };
}

/** Through the JSONL line, as a session file stores it. */
function saved(original: FileEntry, blobs: BlobStore): { line: string; loaded: FileEntry } {
	const line = JSON.stringify(prepareEntryForPersistence(original, blobs));
	return { line, loaded: JSON.parse(line) };
}

describe("audio persistence", () => {
	it("reloads long recordings byte-identical from every position", async () => {
		using dir = TempDir.createSync("@audio-persistence-");
		const blobs = new BlobStore(dir.path());
		const clip = longClip();
		const audioUrl = `data:audio/ogg;base64,${clip.data}`;
		const originals: FileEntry[] = [
			entry(toolResult([{ type: "text", text: "header" }, clip])),
			entry({ role: "user", content: [clip], timestamp: 1 }),
			entry({
				role: "fileMention",
				files: [{ path: "memo.ogg", content: "", audio: clip }],
				timestamp: 1,
			}),
			{
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				summary: "s",
				firstKeptEntryId: "e1",
				tokensBefore: 1,
				preserveData: {
					openaiRemoteCompaction: {
						replacementHistory: [
							{ type: "message", role: "user", content: [{ type: "input_audio", audio_url: audioUrl }] },
						],
					},
				},
			},
		];
		for (const original of originals) {
			const { line, loaded } = saved(original, blobs);
			expect(line.length).toBeLessThan(2_000);
			expect(line).toContain("blob:sha256:");
			const sync = structuredClone(loaded);
			await resolveBlobRefsInEntries([loaded], blobs);
			resolveBlobRefsInEntriesSync([sync], blobs);
			expect(loaded).toEqual(original);
			expect(sync).toEqual(original);
		}
	});

	it("sends a note, not a storage reference, when the blob is gone", async () => {
		using dir = TempDir.createSync("@audio-persistence-");
		using empty = TempDir.createSync("@audio-persistence-empty-");
		const { loaded } = saved(entry(toolResult([longClip()])), new BlobStore(dir.path()));
		await resolveBlobRefsInEntries([loaded], new BlobStore(empty.path()));
		if (loaded.type !== "message" || loaded.message.role !== "toolResult") throw new Error("expected a tool result");
		const [block] = loaded.message.content;
		expect(block?.type === "audio" && isBlobRef(block.data)).toBe(true);

		const sent = clampProviderContextAudio({ messages: [loaded.message] }, HEARING);
		expect(JSON.stringify(sent)).not.toContain("blob:sha256:");
		expect(JSON.stringify(sent)).toContain("[audio unavailable:");
	});
});

describe("clampProviderContextAudio", () => {
	it("returns the same context when nothing changes", () => {
		const context: Context = { messages: [toolResult([longClip()])] };
		expect(clampProviderContextAudio(context, HEARING)).toBe(context);
		const silent: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
		expect(clampProviderContextAudio(silent, DEAF)).toBe(silent);
	});
});

describe("side requests", () => {
	const boundary = (active: Model, settings = Settings.isolated()) =>
		new SessionProviderBoundary({
			settings,
			model: () => active,
			obfuscator: () => undefined,
		} as unknown as SessionProviderBoundaryHost);

	it("carry recordings only to a model that hears", () => {
		const clip = longClip();
		const messages: AgentMessage[] = [{ role: "user", content: [clip], timestamp: 1 }, toolResult([clip])];
		expect(JSON.stringify(boundary(HEARING).convertToLlmForSideRequest(messages))).toContain(clip.data);
		for (const sent of [
			boundary(DEAF).convertToLlmForSideRequest(messages),
			boundary(HEARING).convertToLlmForSideRequest(messages, DEAF),
		]) {
			expect(JSON.stringify(sent)).not.toContain(clip.data);
			expect(JSON.stringify(sent)).toContain(NON_AUDIO_PLACEHOLDER);
		}
		const off = boundary(HEARING, Settings.isolated({ "video_read.enabled": false }));
		const silenced = JSON.stringify(off.convertToLlmForSideRequest(messages));
		expect(silenced).not.toContain(clip.data);
		expect(silenced).toContain("audio is turned off in settings");
	});
});

describe("video_read frame eviction", () => {
	function framed(count: number, toolName?: string, size = 4): ToolResultMessage {
		const content: UserContentBlock[] = [{ type: "text", text: "header" }];
		for (let i = 0; i < count; i++) {
			content.push(
				{ type: "text", text: `t=${(i / 2).toFixed(3)}s` },
				{ type: "image", data: "A".repeat(size), mimeType: "image/jpeg" },
			);
		}
		return toolResult(content, toolName);
	}
	const texts = (context: Context): string[] =>
		context.messages.flatMap(message =>
			message.role === "toolResult"
				? message.content.map(block => (block.type === "text" ? block.text : block.type))
				: [],
		);

	it("drops each frame with its label and names the lost times", () => {
		const model = codexModel("gpt-6.3-astra", ["text", "image", "audio"], 2);
		const sent = clampProviderContextImages({ messages: [framed(5)] }, model);
		expect(texts(sent)).toEqual([
			"header",
			"[3 earlier frames omitted: provider image limit; t=0.000 to 1.000 s; call video_read again to see them]",
			"t=1.500s",
			"image",
			"t=2.000s",
			"image",
		]);
	});

	it("does the same for the byte budget", () => {
		const sent = clampProviderContextImageBytes({ messages: [framed(5, undefined, 5_800_000)] }, HEARING);
		expect(texts(sent)).toEqual([
			"header",
			"[1 earlier frame omitted: provider image limit; t=0.000 s; call video_read again to see it]",
			...[1, 2, 3, 4].flatMap(i => [`t=${(i / 2).toFixed(3)}s`, "image"]),
		]);
	});

	it("leaves other tools' text alone", () => {
		const model = codexModel("gpt-6.3-astra", ["text", "image", "audio"], 1);
		const sent = clampProviderContextImages({ messages: [framed(2, "other")] }, model);
		expect(texts(sent)).toEqual([
			"header",
			"t=0.000s",
			"t=0.500s",
			"image",
			"[1 image omitted: provider image limit]",
		]);
	});
});

describe("collab strip helpers", () => {
	it("remove recordings only where asked", () => {
		const clip = longClip();
		const mention: AgentMessage = {
			role: "fileMention",
			files: [{ path: "memo.ogg", content: "", audio: clip }],
			timestamp: 1,
		};
		for (const message of [mention, toolResult([clip])]) {
			expect(stripImagesFromMessageCopy(message)?.removed).toBe(0);
			const stripped = stripImagesFromMessageCopy(message, true);
			expect(stripped?.removed).toBe(1);
			expect(JSON.stringify(stripped?.message)).not.toContain(clip.data);
			expect(JSON.stringify(message)).toContain(clip.data);
		}
	});
});

describe("sharing", () => {
	it("never includes a recording", () => {
		const clip = longClip();
		const sm = SessionManager.inMemory();
		sm.appendMessage({ role: "user", content: [clip], timestamp: 1 });
		sm.appendMessage(toolResult([{ type: "text", text: "header" }, clip]));
		sm.appendMessage({
			role: "fileMention",
			files: [{ path: "memo.ogg", content: "", audio: clip }],
			timestamp: 1,
		});
		const shared = JSON.stringify(buildShareSnapshot(sm));
		expect(shared).not.toContain(clip.data.slice(0, 200));
		// The mention drops its recording without a note: its own text already describes the file.
		expect(shared.split("[audio not included]")).toHaveLength(3);
		expect(shared).toContain("header");
		// The session itself keeps the recording.
		expect(JSON.stringify(sm.getEntries())).toContain(clip.data);
	});
});
