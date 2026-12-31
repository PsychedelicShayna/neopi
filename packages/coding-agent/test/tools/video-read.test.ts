import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { UserContentBlock } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	fitFrame,
	largestFrameGap,
	planFrames,
	supportsVideoRead,
	thinFrames,
	VideoReadTool,
} from "@oh-my-pi/pi-coding-agent/tools/video-read";
import * as hosted from "@oh-my-pi/pi-coding-agent/utils/hosted-video";
import * as media from "@oh-my-pi/pi-coding-agent/utils/media-read";
import { TempDir } from "@oh-my-pi/pi-utils/temp";

const ASTRA = getBundledModel("openai-codex", "gpt-6.3-astra");

const INFO: media.MediaInfo = {
	durationSeconds: 40,
	video: { width: 640, height: 360, fps: 25 },
	audio: { startSeconds: 0, durationSeconds: 40 },
	audioTracks: [{ index: 0, default: true }],
	revision: "rev",
};

function piece(startSeconds: number, endSeconds: number): media.AudioPiece {
	return { startSeconds, endSeconds, data: "QUJD", mimeType: "audio/wav" };
}

/** Text, plus `<image>` and `<audio>` where media sits. */
function outline(content: readonly UserContentBlock[]): string[] {
	return content.slice(1).map(block => (block.type === "text" ? block.text : `<${block.type}>`));
}

function headerOf(content: readonly UserContentBlock[]): string {
	const [first] = content;
	return first?.type === "text" ? first.text : "";
}

describe("video_read", () => {
	let dir: TempDir;

	beforeEach(async () => {
		dir = await TempDir.create("@video-read-test-");
		await Bun.write(dir.join("clip.mp4"), "video");
		vi.spyOn(media, "hasMediaTools").mockReturnValue(true);
		vi.spyOn(media, "probeMedia").mockResolvedValue(INFO);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await dir.remove();
	});

	function tool(settings: Record<string, unknown> = {}): VideoReadTool {
		const session: Partial<ToolSession> = {
			cwd: dir.path(),
			settings: Settings.isolated(settings),
			getActiveModel: () => ASTRA,
			modelRegistry: { resolver: () => async () => "login" } as unknown as ToolSession["modelRegistry"],
		};
		return new VideoReadTool(session as ToolSession);
	}

	function mockHosted(): { views: hosted.HostedViewRequest[] } {
		const views: hosted.HostedViewRequest[] = [];
		vi.spyOn(hosted.HostedVideoClient.prototype, "open").mockResolvedValue({
			sourceRef: "sediment://file_1",
			durationSeconds: 40,
			width: 640,
			height: 360,
			hasAudio: true,
		});
		vi.spyOn(hosted.HostedVideoClient.prototype, "view").mockImplementation(async (_video, request) => {
			views.push(request);
			return request.modality === "frames"
				? {
						frames: [2, 9.5, 12].map(atSeconds => ({ atSeconds, data: "QUJD", mimeType: "image/png" })),
						audio: [],
					}
				: { frames: [], audio: [piece(0, 10), piece(10, 14)] };
		});
		return { views };
	}

	it("puts frames and sound pieces in time order with one label each", async () => {
		mockHosted();
		const result = await tool().execute("call", { path: "clip.mp4", end_seconds: 14 });
		expect(result.details).toMatchObject({ source: "hosted", frameCount: 3, audioSeconds: 14 });
		expect(outline(result.content)).toEqual([
			"t=2.000s",
			"<image>",
			"t=9.500s",
			"<image>",
			"Sound 0.000s to 10.000s",
			"<audio>",
			"t=12.000s",
			"<image>",
			"Sound 10.000s to 14.000s",
			"<audio>",
		]);
	});

	it("treats a whole-picture crop and the only track as not set", async () => {
		const { views } = mockHosted();
		const result = await tool().execute("call", {
			path: "clip.mp4",
			frames: { crop: { x: 0, y: 0, width: 1, height: 1 } },
			audio_track: 0,
		});
		expect(result.details?.source).toBe("hosted");
		expect(views).toHaveLength(2);
	});

	it("reads locally for a crop, when uploads are off, and when the service fails", async () => {
		const { views } = mockHosted();
		const readFrames = vi.spyOn(media, "readFrames").mockResolvedValue({ frames: [], droppedForBytes: 0 });
		vi.spyOn(media, "readAudio").mockResolvedValue({
			pieces: [piece(0, 10)],
			durationSeconds: 10,
			paddedHeadSeconds: 0,
			paddedTailSeconds: 0,
			silent: false,
		});
		const crop = { x: 0.25, y: 0.5, width: 0.5, height: 0.25 };
		const cropped = await tool().execute("call", { path: "clip.mp4", frames: { crop } });
		expect(cropped.details?.source).toBe("local");
		expect(readFrames.mock.calls[0]?.[4].crop).toEqual({ x: 160, y: 180, width: 320, height: 90 });
		expect(headerOf(cropped.content)).toContain("Frames show only the region 320x90 at 160,180.");
		const off = await tool({ "video_read.source": "local" }).execute("call", { path: "clip.mp4" });
		expect(off.details).toMatchObject({ source: "local", fallback: undefined });
		expect(hosted.HostedVideoClient.prototype.open).not.toHaveBeenCalled();
		expect(views).toEqual([]);

		vi.spyOn(hosted.HostedVideoClient.prototype, "open").mockRejectedValue(
			new hosted.HostedVideoError("This account has no hosted video service.", true),
		);
		const reader = tool();
		const first = await reader.execute("call", { path: "clip.mp4" });
		expect(first.details).toMatchObject({ source: "local", fallback: "This account has no hosted video service." });
		await reader.execute("call", { path: "clip.mp4" });
		// Access does not appear mid-session, so the second read does not ask again.
		expect(hosted.HostedVideoClient.prototype.open).toHaveBeenCalledTimes(1);
	});

	it("uploads again only when the service refuses an earlier upload", async () => {
		mockHosted();
		const view = vi.spyOn(hosted.HostedVideoClient.prototype, "view");
		vi.spyOn(media, "readFrames").mockResolvedValue({ frames: [], droppedForBytes: 0 });
		vi.spyOn(media, "readAudio").mockResolvedValue({
			pieces: [piece(0, 10)],
			durationSeconds: 10,
			paddedHeadSeconds: 0,
			paddedTailSeconds: 0,
			silent: false,
		});
		const open = vi.spyOn(hosted.HostedVideoClient.prototype, "open");
		const holds = vi.spyOn(hosted.HostedVideoClient.prototype, "holds").mockReturnValue(true);
		const refused = new hosted.HostedVideoError("refused", false, true);

		view.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused);
		expect((await tool().execute("call", { path: "clip.mp4" })).details?.source).toBe("hosted");
		expect(open).toHaveBeenCalledTimes(2);

		open.mockClear();
		view.mockRejectedValue(new Error("HTTP 429"));
		expect((await tool().execute("call", { path: "clip.mp4" })).details?.source).toBe("local");
		expect(open).toHaveBeenCalledTimes(1);

		open.mockClear();
		holds.mockReturnValue(false);
		view.mockRejectedValue(refused);
		const fresh = await tool().execute("call", { path: "clip.mp4" });
		expect(fresh.details?.source).toBe("local");
		expect(headerOf(fresh.content)).toContain("Frames: none in this interval.");
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("does not call missing sound silence", async () => {
		mockHosted();
		vi.spyOn(hosted.HostedVideoClient.prototype, "view").mockResolvedValue({ frames: [], audio: [] });
		const readAudio = vi.spyOn(media, "readAudio").mockResolvedValue({
			pieces: [piece(1, 1.02)],
			durationSeconds: 0.02,
			paddedHeadSeconds: 0,
			paddedTailSeconds: 0,
			silent: false,
		});
		const args = { path: "clip.mp4", modalities: ["audio" as const], start_seconds: 1, end_seconds: 1.02 };
		expect((await tool().execute("call", args)).details?.source).toBe("local");
		expect(readAudio).toHaveBeenCalledTimes(1);

		vi.spyOn(media, "hasMediaTools").mockReturnValue(false);
		expect(headerOf((await tool().execute("call", args)).content)).toContain("returned no sound");
	});

	it("says what a long read left out and how to continue", async () => {
		vi.spyOn(media, "probeMedia").mockResolvedValue({ ...INFO, durationSeconds: 3600 });
		vi.spyOn(media, "readFrames").mockResolvedValue({
			frames: [
				{ data: "QUJD", mimeType: "image/jpeg", shownAtSeconds: 0, sourceSeconds: 0, width: 640, height: 360 },
			],
			droppedForBytes: 0,
		});
		vi.spyOn(media, "readAudio").mockResolvedValue({
			pieces: [piece(0, 1200)],
			durationSeconds: 1200,
			paddedHeadSeconds: 0,
			paddedTailSeconds: 0,
			silent: false,
		});
		const result = await tool({ "video_read.source": "local" }).execute("call", { path: "clip.mp4" });
		expect(headerOf(result.content)).toContain("Audio after 1200.000s was not returned");
		expect(headerOf(result.content)).toContain("start_seconds 1200");
		expect(headerOf(result.content)).toContain("Longest stretch without a new frame: 0.000s to 3600.000s");
	});

	it("rejects links and intervals outside the recording", async () => {
		await expect(tool().execute("call", { path: "https://example.test/a.mp4" })).rejects.toThrow("local files only");
		await expect(
			tool({ "video_read.source": "local" }).execute("call", { path: "clip.mp4", start_seconds: 41 }),
		).rejects.toThrow("past the end");
	});
});

describe("video_read planning", () => {
	it("is offered only where tool audio reaches the model", () => {
		expect(supportsVideoRead(ASTRA)).toBe(true);
		expect(supportsVideoRead({ ...ASTRA, input: ["text", "image"] })).toBe(false);
		expect(supportsVideoRead(undefined)).toBe(false);
	});

	it("spreads automatic frames and caps explicit rates", () => {
		expect(planFrames(4, undefined).fps).toBe(2);
		expect(planFrames(240, undefined).fps).toBe(0.1);
		expect(planFrames(3.84, 25)).toEqual({ fps: 25 });
		const capped = planFrames(96, 25);
		expect(capped.fps).toBe(1);
		expect(capped.note).toContain("3.840s at a time");
	});

	it("finds the longest unseen stretch, including both ends", () => {
		expect(largestFrameGap([{ shownAtSeconds: 1 }, { shownAtSeconds: 2 }], 0, 9)).toEqual({ from: 2, to: 9 });
		expect(largestFrameGap([], 3, 5)).toEqual({ from: 3, to: 5 });
	});

	it("fits frames without enlarging or stretching them", () => {
		expect(fitFrame({ width: 1920, height: 1080 }, { width: 768, height: 768 })).toEqual({ width: 768, height: 432 });
		expect(fitFrame({ width: 320, height: 180 }, { width: 768, height: 768 })).toEqual({ width: 320, height: 180 });
	});

	it("thins evenly, keeping both ends", () => {
		const frames = Array.from({ length: 5 }, (_, index) => ({ index, data: "xxxx" }));
		expect(thinFrames(frames, 12).map(frame => frame.index)).toEqual([0, 2, 4]);
		expect(thinFrames(frames, 100)).toBe(frames);
	});
});
