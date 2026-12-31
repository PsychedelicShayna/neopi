/**
 * Clock contract of the media extractor: a frame or sound handed to the model
 * must carry the time it really has in the source. Fixtures burn each frame's
 * number into the picture as eight black or white columns, so labels are checked
 * against what the returned JPEG shows and not against the extractor's own math.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import {
	type FrameRequest,
	MediaReadError,
	probeMedia,
	type ReadAudio,
	type ReadFrame,
	readAudio,
	readFrames,
} from "@oh-my-pi/pi-coding-agent/utils/media-read";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { $which } from "@oh-my-pi/pi-utils/which";

const ffmpeg = $which("ffmpeg");
const available = ffmpeg !== null && $which("ffprobe") !== null;
const TIMEOUT = 60_000;
const WIDTH = 256;
const HEIGHT = 128;
const RATE = 24_000;

let dir: TempDir;

async function run(args: string[]): Promise<Buffer> {
	const child = Bun.spawn([ffmpeg!, "-nostdin", "-v", "error", "-y", ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(child.stdout).arrayBuffer(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`fixture ffmpeg failed: ${err}`);
	return Buffer.from(out);
}

async function fixture(name: string, args: string[]): Promise<string> {
	const path = dir.join(name);
	await run([...args, path]);
	return path;
}

/** lavfi source whose frame n shows n in binary, lowest bit in the leftmost column. */
function numbered(seconds: number, fps = 30, extra: string[] = []): string[] {
	const bits = Array.from(
		{ length: 8 },
		(_, bit) =>
			`drawbox=x=${bit * 32}:y=0:w=32:h=${HEIGHT}:color=white:t=fill:enable='mod(floor(n/${1 << bit})\\,2)'`,
	);
	const source = `color=c=black:s=${WIDTH}x${HEIGHT}:r=${fps}:d=${seconds}`;
	return ["-f", "lavfi", "-i", [source, "format=yuv420p", ...bits, ...extra].join(",")];
}

/** Silence with 1 kHz beeps of 100 ms at the given seconds. */
function beeps(seconds: number, at: number[], extra: string[] = []): string[] {
	const on = at.map(time => `between(t\\,${time}\\,${time + 0.1})`).join("+");
	return ["-f", "lavfi", "-i", [`aevalsrc='0.5*sin(2*PI*1000*t)*(${on})':s=48000:d=${seconds}`, ...extra].join(",")];
}

const X264 = ["-c:v", "libx264", "-preset", "veryfast", "-g", "60"];

async function grayPixels(frame: ReadFrame): Promise<Buffer> {
	const path = dir.join(`frame-${Bun.randomUUIDv7()}.jpg`);
	await fs.writeFile(path, Buffer.from(frame.data, "base64"));
	const pixels = await run(["-i", path, "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
	expect(pixels.length).toBe(frame.width * frame.height);
	return pixels;
}

async function burnedNumber(frame: ReadFrame): Promise<number> {
	const pixels = await grayPixels(frame);
	const row = Math.floor(frame.height / 2) * frame.width;
	let number = 0;
	for (let bit = 0; bit < 8; bit++) {
		if (pixels[row + Math.floor(((bit + 0.5) * frame.width) / 8)]! > 127) number |= 1 << bit;
	}
	return number;
}

/** Decode every piece on its own, check that it is exactly as long as labelled, and join them. */
async function pcmOf(audio: ReadAudio): Promise<Int16Array> {
	const parts = await Promise.all(
		audio.pieces.map(async (piece, i) => {
			if (i > 0) expect(piece.startSeconds).toBe(audio.pieces[i - 1]!.endSeconds);
			const path = dir.join(`audio-${Bun.randomUUIDv7()}`);
			await fs.writeFile(path, Buffer.from(piece.data, "base64"));
			const raw = await run(["-i", path, "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"]);
			expect(raw.length / 2).toBe(Math.round((piece.endSeconds - piece.startSeconds) * RATE));
			return raw;
		}),
	);
	return new Int16Array(new Uint8Array(Buffer.concat(parts)).buffer);
}

/** Seconds into the clip at which sound first rises above the noise floor. */
function onset(pcm: Int16Array, from = 0): number {
	for (let i = Math.round(from * RATE); i < pcm.length; i++) {
		if (Math.abs(pcm[i]!) > 2000) return i / RATE;
	}
	return Number.NaN;
}

function request(fps: number, extra: Partial<FrameRequest> = {}): FrameRequest {
	return { fps, maxFrames: 96, maxBytes: 50_000_000, ...extra };
}

async function read(path: string, start: number, end: number, frames: FrameRequest): Promise<ReadFrame[]> {
	return (await readFrames(path, await probeMedia(path), start, end, frames)).frames;
}

describe.skipIf(!available)("media-read", () => {
	let clip: string;

	beforeAll(async () => {
		dir = await TempDir.create("@pi-media-read-test-");
		clip = await fixture("clip.mp4", [
			...numbered(8),
			...beeps(8, [1, 5]),
			...X264,
			"-bf",
			"3",
			"-c:a",
			"aac",
			"-shortest",
		]);
	}, TIMEOUT);

	afterAll(async () => {
		await dir.remove();
	});

	describe("frames", () => {
		it(
			"labels every B-frame-coded source frame of a dense read with its own time",
			async () => {
				const frames = await read(clip, 2.5, 3.5, request(30));
				expect(frames).toHaveLength(30);
				for (const [i, frame] of frames.entries()) {
					expect(await burnedNumber(frame)).toBe(75 + i);
					expect(frame.sourceSeconds).toBeCloseTo((75 + i) / 30, 3);
					expect(frame.shownAtSeconds).toBeCloseTo(2.5 + i / 30, 3);
				}
			},
			TIMEOUT,
		);

		it(
			"shows the frame on screen at each instant, for one decode and for separate seeks",
			async () => {
				// 0.21 s steps share one decode, 1.7 s steps seek separately.
				for (const step of [0.21, 1.7]) {
					const frames = await read(clip, 1.01, 7.9, request(1 / step));
					expect(frames).toHaveLength(Math.ceil((7.9 - 1.01) / step));
					for (const [i, frame] of frames.entries()) {
						const instant = 1.01 + i * step;
						const number = Math.floor(instant * 30 + 0.02);
						expect(frame.shownAtSeconds).toBeCloseTo(instant, 3);
						expect(frame.sourceSeconds).toBeCloseTo(number / 30, 3);
						expect(await burnedNumber(frame)).toBe(number);
					}
				}
			},
			TIMEOUT,
		);

		it(
			"returns all frames of a Matroska file, whose timestamps are rounded to milliseconds",
			async () => {
				const mkv = await fixture("clip.mkv", ["-i", clip, "-c", "copy"]);
				const frames = await read(mkv, 1, 2, request(30));
				expect(await Promise.all(frames.map(burnedNumber))).toEqual(Array.from({ length: 30 }, (_, i) => 30 + i));
			},
			TIMEOUT,
		);

		it(
			"holds a variable-rate frame across the start and names both times",
			async () => {
				// Frames 0-4 at 10 fps, frame 5 held from 0.5 s to 6 s, then 10 fps again.
				const path = await fixture("vfr.mp4", [
					...numbered(1, 30, ["settb=1/1000", "setpts='if(lte(N,5),N*100,6000+(N-6)*100)'"]),
					...X264,
					"-bf",
					"3",
					"-fps_mode",
					"passthrough",
					"-enc_time_base",
					"1:1000",
				]);
				for (const fps of [2, 0.7, 20]) {
					const frames = await read(path, 3, 6.05, request(fps));
					expect(frames[0]).toMatchObject({ shownAtSeconds: 3 });
					expect(frames[0]!.sourceSeconds).toBeCloseTo(0.5, 3);
					const numbers = await Promise.all(frames.map(burnedNumber));
					// 1/0.7 s steps end at 5.857 s, before the picture changes.
					expect(numbers).toEqual(fps === 0.7 ? [5] : [5, 6]);
					if (frames[1]) {
						expect(frames[1].sourceSeconds).toBeCloseTo(6, 3);
						expect(frames[1].shownAtSeconds).toBeCloseTo(6, 3);
					}
				}
			},
			TIMEOUT,
		);

		it(
			"reads a picture that stays unchanged for two hours without filling the gap",
			async () => {
				const path = await fixture("still.mp4", [
					...numbered(1, 30, ["settb=1/1000", "setpts='if(lte(N,5),N*100,7200000+(N-6)*100)'"]),
					...X264,
					"-fps_mode",
					"passthrough",
					"-enc_time_base",
					"1:1000",
				]);
				const frames = await read(path, 600, 7000, request(1 / 1600));
				expect(frames).toHaveLength(1);
				expect(frames[0]).toMatchObject({ shownAtSeconds: 600 });
				expect(frames[0]!.sourceSeconds).toBeCloseTo(0.5, 3);
				expect(await burnedNumber(frames[0]!)).toBe(5);
			},
			TIMEOUT,
		);

		it(
			"keeps showing the last frame when the interval runs past the end",
			async () => {
				for (const fps of [30, 4, 0.8]) {
					const frames = await read(clip, 7.5, 12, request(fps));
					expect(await burnedNumber(frames.at(-1)!)).toBe(239);
					expect(frames.at(-1)!.sourceSeconds).toBeCloseTo(239 / 30, 3);
				}
			},
			TIMEOUT,
		);

		it(
			"applies rotation and pixel shape before crop and size",
			async () => {
				const base = await fixture("sar.mp4", [...numbered(1), "-vf", "setsar=2", ...X264]);
				const wide = await probeMedia(base);
				expect(wide.video).toMatchObject({ width: 512, height: 128 });
				// Column 1 (bit 1) spans display x 64-128. Frame 2 lights only that column.
				const [column] = (
					await readFrames(base, wide, 2 / 30, 0.1, request(1, { crop: { x: 64, y: 10, width: 64, height: 50 } }))
				).frames;
				expect(column).toMatchObject({ width: 64, height: 50 });
				expect(Math.min(...(await grayPixels(column!)))).toBeGreaterThan(200);

				const turned = await fixture("rotated.mp4", ["-display_rotation", "90", "-i", clip, "-c", "copy"]);
				const info = await probeMedia(turned);
				expect(info.video).toMatchObject({ width: 128, height: 256 });
				// Turned 90 degrees counterclockwise, the lowest bit is the bottom row of 32 pixels.
				const [low] = (
					await readFrames(
						turned,
						info,
						1 / 30,
						0.05,
						request(1, { crop: { x: 0, y: 224, width: 128, height: 32 } }),
					)
				).frames;
				expect(Math.min(...(await grayPixels(low!)))).toBeGreaterThan(200);
				const [rest] = (
					await readFrames(
						turned,
						info,
						1 / 30,
						0.05,
						request(1, { crop: { x: 0, y: 0, width: 128, height: 220 } }),
					)
				).frames;
				expect(Math.max(...(await grayPixels(rest!)))).toBeLessThan(60);
			},
			TIMEOUT,
		);

		it(
			"fits large pictures into 768 pixels, leaves small ones alone and honours an exact size",
			async () => {
				const large = await fixture("large.mp4", [...numbered(0.5), "-vf", "scale=1920:1080,setsar=1", ...X264]);
				expect((await read(large, 0, 0.1, request(1)))[0]).toMatchObject({ width: 768, height: 432 });
				expect((await read(clip, 0, 0.1, request(1)))[0]).toMatchObject({ width: WIDTH, height: HEIGHT });
				const [exact] = await read(clip, 7 / 30, 0.3, request(1, { size: { width: 1001, height: 333 } }));
				expect(exact).toMatchObject({ width: 1001, height: 333 });
				expect(await burnedNumber(exact!)).toBe(7);
			},
			TIMEOUT,
		);

		it(
			"thins evenly when the byte budget is too small, keeping both ends",
			async () => {
				const info = await probeMedia(clip);
				const full = await readFrames(clip, info, 0, 4, request(5));
				expect(full.droppedForBytes).toBe(0);
				const bytes = full.frames.reduce((sum, frame) => sum + frame.data.length, 0);
				const maxBytes = Math.floor(bytes / 4);
				const thin = await readFrames(clip, info, 0, 4, request(5, { maxBytes }));
				expect(thin.droppedForBytes).toBeGreaterThan(0);
				expect(thin.frames.length + thin.droppedForBytes).toBe(20);
				expect(thin.frames.reduce((sum, frame) => sum + frame.data.length, 0)).toBeLessThanOrEqual(maxBytes);
				expect(thin.frames[0]!.shownAtSeconds).toBe(0);
				expect(thin.frames.at(-1)!.shownAtSeconds).toBeCloseTo(3.8, 3);
				for (const frame of thin.frames) {
					expect(await burnedNumber(frame)).toBe(Math.round(frame.sourceSeconds * 30));
				}
			},
			TIMEOUT,
		);

		it("refuses more frames than allowed instead of returning part of the interval", async () => {
			await expect(read(clip, 0, 8, request(30))).rejects.toThrow(/limit is 96/);
		});
	});

	describe("audio", () => {
		it(
			"places a beep within 10 ms of its source time and of the matching frame",
			async () => {
				const info = await probeMedia(clip);
				const audio = await readAudio(clip, info, 0.4, 6.4);
				expect(audio).toMatchObject({ durationSeconds: 6, silent: false });
				expect(audio.pieces).toMatchObject([{ startSeconds: 0.4, endSeconds: 6.4, mimeType: "audio/wav" }]);
				const pcm = await pcmOf(audio);
				expect(pcm.length).toBe(6 * RATE);
				expect(Math.abs(0.4 + onset(pcm) - 1)).toBeLessThan(0.01);
				expect(Math.abs(0.4 + onset(pcm, 2) - 5)).toBeLessThan(0.01);
				const [frame] = await read(clip, 0.4 + onset(pcm, 2) + 0.01, 5.1, request(1));
				expect(await burnedNumber(frame!)).toBe(150);
			},
			TIMEOUT,
		);

		it(
			"gives the same sound for a narrower read",
			async () => {
				const info = await probeMedia(clip);
				const full = await pcmOf(await readAudio(clip, info, 0, 8));
				const part = await pcmOf(await readAudio(clip, info, 4.7, 5.3));
				expect(part.length).toBe(Math.round(0.6 * RATE));
				let worst = 0;
				const offset = Math.round(4.7 * RATE);
				for (let i = 0; i < part.length; i++) worst = Math.max(worst, Math.abs(part[i]! - full[offset + i]!));
				// Resampler phase differs by under a sample; a shift by more would exceed this.
				expect(worst).toBeLessThan(5000);
				expect(Math.abs(4.7 + onset(part) - onset(full, 2))).toBeLessThan(0.001);
			},
			TIMEOUT,
		);

		it(
			"returns no frame before a late picture instead of failing the read",
			async () => {
				const path = await fixture("late-picture.mp4", [
					...beeps(4, [0.5]),
					"-itsoffset",
					"2",
					...numbered(2),
					...X264,
					"-c:a",
					"aac",
				]);
				expect(await read(path, 0, 1, request(5))).toEqual([]);
				expect((await read(path, 2.5, 3, request(5))).length).toBeGreaterThan(0);
			},
			TIMEOUT,
		);

		it(
			"pads a track that starts late or ends early, and reports it",
			async () => {
				const path = await fixture("late.mp4", [
					...numbered(4),
					"-itsoffset",
					"0.5",
					...beeps(2, [0.5]),
					...X264,
					"-c:a",
					"aac",
				]);
				const info = await probeMedia(path);
				expect(info.audio!.startSeconds).toBeCloseTo(0.5, 1);
				const audio = await readAudio(path, info, 0, 4);
				const pcm = await pcmOf(audio);
				expect(pcm.length).toBe(4 * RATE);
				expect(Math.abs(onset(pcm) - 1)).toBeLessThan(0.01);
				expect(Math.abs(audio.paddedHeadSeconds - 0.5)).toBeLessThan(0.03);
				expect(Math.abs(audio.paddedTailSeconds - 1.5)).toBeLessThan(0.05);
				for (const [start, end] of [
					[0, 0.3],
					[3, 4],
				] as const) {
					const outside = await readAudio(path, info, start, end);
					expect(outside.silent).toBe(true);
					expect(outside.paddedHeadSeconds + outside.paddedTailSeconds).toBeCloseTo(end - start, 2);
				}
			},
			TIMEOUT,
		);

		it(
			"keeps a 50 ms hole in the audio as silence",
			async () => {
				const path = await fixture("gap.mkv", [
					...beeps(2, [1], ["asetnsamples=480", "aselect='not(between(t\\,0.5\\,0.549))'"]),
					"-c:a",
					"pcm_s16le",
				]);
				const info = await probeMedia(path);
				const pcm = await pcmOf(await readAudio(path, info, 0, 2));
				expect(Math.abs(onset(pcm) - 1)).toBeLessThan(0.01);
				expect(pcm.length).toBe(2 * RATE);
			},
			TIMEOUT,
		);

		it(
			"cuts 10-second pieces that abut, with a beep across the cut left in place",
			async () => {
				// Reads start at 1 s, so the beeps at 10.95 s and 130.95 s straddle piece boundaries.
				const path = await fixture("long.m4a", [...beeps(140, [10.95, 130.95]), "-c:a", "aac"]);
				const info = await probeMedia(path);
				expect(info.video).toBeUndefined();
				await expect(readFrames(path, info, 0, 1, request(1))).rejects.toBeInstanceOf(MediaReadError);
				for (const { end, types, tolerance } of [
					{ end: 24.5, types: ["audio/wav"], tolerance: 0.01 },
					{ end: 135.5, types: ["audio/ogg", "audio/mpeg"], tolerance: 0.03 },
				]) {
					const audio = await readAudio(path, info, 1, end);
					expect(audio.durationSeconds).toBe(end - 1);
					expect(audio.pieces).toHaveLength(Math.ceil((end - 1) / 10));
					expect(audio.pieces[1]).toMatchObject({ startSeconds: 11, endSeconds: 21 });
					expect(audio.pieces.at(-1)!.endSeconds).toBe(end);
					for (const piece of audio.pieces) expect(types).toContain(piece.mimeType);
					const pcm = await pcmOf(audio);
					expect(pcm.length).toBe((end - 1) * RATE);
					for (const at of [10.95, 130.95].filter(time => time < end)) {
						expect(Math.abs(1 + onset(pcm, at - 3) - at)).toBeLessThan(tolerance);
						const finish = onset(pcm.slice(0, Math.round((at + 2) * RATE)).reverse());
						expect(Math.abs(1 + at + 2 - finish - (at + 0.1))).toBeLessThan(tolerance);
						// Loud on both sides of the cut.
						const cut = Math.round((at + 0.05 - 1) * RATE);
						expect(Math.max(...pcm.slice(cut - 480, cut))).toBeGreaterThan(8000);
						expect(Math.max(...pcm.slice(cut, cut + 480))).toBeGreaterThan(8000);
					}
				}
			},
			TIMEOUT,
		);

		it(
			"tells a silent track from a missing one and picks the requested track",
			async () => {
				const path = await fixture("tracks.mkv", [
					...beeps(2, [9]),
					...beeps(2, [1]),
					"-map",
					"0",
					"-map",
					"1",
					"-c:a",
					"aac",
					"-metadata:s:a:0",
					"language=eng",
					"-metadata:s:a:1",
					"language=deu",
				]);
				const info = await probeMedia(path, undefined, 1);
				expect(info.audioTracks.map(track => track.language)).toEqual(["eng", "deu"]);
				expect((await readAudio(path, info, 0, 2, { track: 0 })).silent).toBe(true);
				expect((await readAudio(path, info, 0, 2, { track: 1 })).silent).toBe(false);
				await expect(readAudio(path, info, 0, 2, { track: 2 })).rejects.toThrow(/no audio track 2/);

				const mute = await fixture("mute.mp4", [...numbered(1), ...X264]);
				const muteInfo = await probeMedia(mute);
				expect(muteInfo.audio).toBeUndefined();
				await expect(readAudio(mute, muteInfo, 0, 1)).rejects.toThrow(/no audio track/);
			},
			TIMEOUT,
		);
	});

	it(
		"keeps picture and sound together in MPEG-TS with offset, unequal stream starts",
		async () => {
			// Frame k is at 0.5 + k/30 on the fixture's clock and the beeps at 1.5 s and 6.5 s, so frames 30
			// and 180 coincide with them. The container starts at an arbitrary 100 s.
			const path = await fixture("clip.ts", [
				"-itsoffset",
				"0.5",
				...numbered(8),
				...beeps(8.5, [1.5, 6.5]),
				...X264,
				"-bf",
				"2",
				"-c:a",
				"aac",
				"-output_ts_offset",
				"100",
			]);
			const info = await probeMedia(path);
			expect(info.durationSeconds).toBeLessThan(9);
			const pcm = await pcmOf(await readAudio(path, info, 0, 8));
			for (const [from, number] of [
				[0, 30],
				[4, 180],
			] as const) {
				const heard = onset(pcm, from);
				for (const fps of [30, 3]) {
					const frames = await read(path, heard - 0.5, heard + 0.5, request(fps));
					for (const frame of frames) {
						const shown = await burnedNumber(frame);
						expect(Math.abs(frame.sourceSeconds - heard - (shown - number) / 30)).toBeLessThan(0.01);
						expect(frame.shownAtSeconds - frame.sourceSeconds).toBeLessThan(1 / 30 + 0.001);
					}
				}
				const [single] = await read(path, heard + 0.01, heard + 0.02, request(1));
				expect(await burnedNumber(single!)).toBe(number);
				const late = await pcmOf(await readAudio(path, info, heard - 0.2, heard + 0.2));
				expect(Math.abs(onset(late) - 0.2)).toBeLessThan(0.01);
			}
		},
		TIMEOUT,
	);

	it("fails with a message free of paths and decoder output", async () => {
		const junk = dir.join("secret-name.mp4");
		await fs.writeFile(junk, "not a video");
		const error = await probeMedia(junk).catch(reason => reason);
		expect(error).toBeInstanceOf(MediaReadError);
		expect(error.message).not.toContain("secret-name");
		await expect(readFrames(clip, await probeMedia(clip), 3, 2, request(1))).rejects.toBeInstanceOf(MediaReadError);
	});

	it(
		"stops promptly when cancelled and leaves no temporary files",
		async () => {
			const info = await probeMedia(clip);
			const create = vi.spyOn(TempDir, "create");
			try {
				const abort = new AbortController();
				const pending = readFrames(clip, info, 0, 8, request(0.9), abort.signal);
				// Cancel once the decoders have their directory.
				while (create.mock.results.length === 0) await Bun.sleep(1);
				const scratch = (await create.mock.results[0]!.value) as TempDir;
				await Bun.sleep(20);
				abort.abort();
				await expect(pending).rejects.toThrow(/cancelled/);
				await expect(fs.stat(scratch.path())).rejects.toThrow(/ENOENT/);
			} finally {
				create.mockRestore();
			}
		},
		TIMEOUT,
	);
});
