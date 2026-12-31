/**
 * Clock-true frame and audio extraction behind the `video_read` tool.
 *
 * One clock covers everything here: source time 0 is the container start, as
 * ffmpeg input seeking sees it. Every pass keeps the file's own timestamps
 * (`-copyts`) and subtracts the container start in its first filter, so times do
 * not depend on the seek point. ffmpeg's `-start_at_zero` looks equivalent, but
 * for MPEG-TS it counts from the first *mapped* stream and so puts picture and
 * sound on different clocks. Frame times come from a `showinfo` before any retiming.
 *
 * Messages of {@link MediaReadError} reach the model, so they carry neither
 * local paths nor decoder output.
 */
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { requireMediaBinary, VideoError } from "./video";

/** A failed media operation. The message is safe to show to the model. */
export class MediaReadError extends Error {}

export interface MediaAudioTrack {
	/** Position among the audio streams, counted from 0. This is the `track` that reads accept. */
	index: number;
	language?: string;
	title?: string;
	default: boolean;
}

export interface MediaInfo {
	durationSeconds: number;
	/** Display size, after rotation and sample aspect ratio. `fps` is the average rate. */
	video?: { width: number; height: number; fps?: number; codec?: string };
	/** The probed audio track; `startSeconds` is in source time. */
	audio?: {
		startSeconds: number;
		durationSeconds?: number;
		sampleRate?: number;
		channels?: number;
		codec?: string;
	};
	audioTracks: MediaAudioTrack[];
	/** Short hash of file size and modification time. */
	revision: string;
}

export interface FrameRequest {
	fps: number;
	/** Region in display pixels, applied before `size`. */
	crop?: { x: number; y: number; width: number; height: number };
	/** Exact output size. Without it, frames fit 768x768 and are never enlarged. */
	size?: { width: number; height: number };
	maxFrames: number;
	/** Limit on the summed base64 length. */
	maxBytes: number;
}

export interface ReadFrame {
	/** When the frame is on screen: the grid instant it answers. */
	shownAtSeconds: number;
	/** When the frame first appeared: its own timestamp in the source. */
	sourceSeconds: number;
	data: string;
	mimeType: "image/jpeg";
	width: number;
	height: number;
}

export interface AudioPiece {
	/** Source time of the first sample. */
	startSeconds: number;
	/** Source time where the next piece starts. */
	endSeconds: number;
	data: string;
	mimeType: string;
}

export interface ReadAudio {
	/** Standalone clips of 10 seconds that abut exactly; the last may be shorter. */
	pieces: AudioPiece[];
	durationSeconds: number;
	paddedHeadSeconds: number;
	paddedTailSeconds: number;
	/** The whole interval is digital silence. */
	silent: boolean;
}

const MICROS = 1_000_000;
const MIN_TIMEOUT_MS = 20_000;
const MAX_PARALLEL = 4;
/** Above this spacing, one seek per instant is cheaper than decoding the whole interval. */
const SPARSE_STEP_SECONDS = 1;
/**
 * A frame counts as on screen this long before its timestamp. Matroska rounds
 * timestamps to milliseconds, so frame 2 of a 30 fps file says 0.067 while the
 * grid asks for 0.06667.
 */
const ON_SCREEN_TOLERANCE_US = 600;
/** Bounds the work spent on a grid before duplicates collapse. */
const MAX_GRID_FACTOR = 8;
const DEFAULT_FRAME_SIDE = 768;
const MAX_FRAME_SIDE = 2048;
const JPEG_QUALITY = 3;
const JPEG_QUALITY_REDUCED = 8;
/**
 * How far before the wanted instant to seek, in order. MPEG-TS and unindexed
 * files can land after the keyframe that the instant depends on.
 */
const SEEK_LOOKBACK_SECONDS = [0, 8, 20, 60, Number.POSITIVE_INFINITY] as const;

const AUDIO_RATE = 24_000;
/** Lets AAC, MP3 and Opus decoders converge before the first kept sample. */
const AUDIO_PREROLL_SECONDS = 1;
const MAX_AUDIO_SECONDS = 20 * 60;
const PIECE_SAMPLES = 10 * AUDIO_RATE;
/** A shorter rest joins the piece before it. */
const MIN_LAST_PIECE_SAMPLES = AUDIO_RATE;
/** Codex refuses a whole request over a clip below about 50 ms, so shorter ones get silence appended. */
const MIN_CLIP_SAMPLES = AUDIO_RATE / 10;
const MAX_WAV_SECONDS = 120;
/** Pieces encoded by one ffmpeg process. */
const ENCODE_BATCH = 20;
const MAX_AUDIO_BASE64_BYTES = 50 * 1024 * 1024;
/**
 * Tried in order for long clips. AAC is absent on purpose: ffmpeg 9.1 never
 * returns from encoding 96k AAC at 24 kHz.
 */
const COMPRESSED_AUDIO = [
	{ extension: "ogg", mimeType: "audio/ogg", args: ["-c:a", "libopus", "-b:a", "48k"] },
	{ extension: "mp3", mimeType: "audio/mpeg", args: ["-c:a", "libmp3lame", "-b:a", "64k"] },
] as const;

interface ProbeStream {
	codec_type?: string;
	codec_name?: string;
	width?: number;
	height?: number;
	sample_aspect_ratio?: string;
	avg_frame_rate?: string;
	r_frame_rate?: string;
	start_time?: string;
	duration?: string;
	sample_rate?: string;
	channels?: number;
	disposition?: { default?: number; attached_pic?: number };
	tags?: Record<string, string>;
	side_data_list?: { rotation?: number | string }[];
}

interface ProbeOutput {
	streams?: ProbeStream[];
	format?: { start_time?: string; duration?: string };
}

interface ProcessResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

/** Whether ffmpeg and ffprobe are both installed. */
export function hasMediaTools(): boolean {
	try {
		requireMediaBinary("ffmpeg");
		requireMediaBinary("ffprobe");
		return true;
	} catch (error) {
		if (error instanceof VideoError) return false;
		throw error;
	}
}

/** Short hash that changes when the file is replaced or edited. */
export function mediaRevision(stat: { size: number; mtimeMs: number }): string {
	return Bun.hash(`${stat.size}:${stat.mtimeMs}`).toString(16).padStart(16, "0").slice(0, 10);
}

function mediaBinary(name: "ffmpeg" | "ffprobe"): string {
	try {
		return requireMediaBinary(name);
	} catch (error) {
		if (error instanceof VideoError) {
			throw new MediaReadError(`Reading media needs ${name}, which is not installed on this machine.`);
		}
		throw error;
	}
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new MediaReadError("The media read was cancelled.");
}

async function runMediaProcess(
	name: "ffmpeg" | "ffprobe",
	args: string[],
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<ProcessResult> {
	const binary = mediaBinary(name);
	throwIfCancelled(signal);
	const child = Bun.spawn([binary, "-hide_banner", ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	let timedOut = false;
	const kill = () => child.kill("SIGKILL");
	const timer = setTimeout(() => {
		timedOut = true;
		kill();
	}, timeoutMs);
	signal?.addEventListener("abort", kill, { once: true });
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		throwIfCancelled(signal);
		if (timedOut) throw new MediaReadError("The decoder took too long. Try a shorter interval.");
		return { stdout, stderr, exitCode };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", kill);
		kill();
	}
}

/**
 * Keeps ffmpeg from repeating or dropping pictures to even out their spacing.
 * `-fps_mode` arrived in 5.1 and ffmpeg 9 removed its predecessor `-vsync`.
 */
async function passthroughArgs(signal: AbortSignal | undefined): Promise<string[]> {
	const binary = mediaBinary("ffmpeg");
	if (passthrough?.binary !== binary) {
		const { stdout } = await runMediaProcess("ffmpeg", ["-version"], MIN_TIMEOUT_MS, signal);
		const release = /^ffmpeg version n?(\d+)\.(\d+)/.exec(stdout);
		const old = release !== null && Number(release[1]) + Number(release[2]) / 10 < 5.1;
		passthrough = { binary, args: old ? ["-vsync", "0"] : ["-fps_mode", "passthrough"] };
	}
	return passthrough.args;
}

let passthrough: { binary: string; args: string[] } | undefined;

/** Decode timeout for work that touches `seconds` of media. */
function timeoutFor(seconds: number): number {
	return MIN_TIMEOUT_MS + Math.ceil(Math.max(0, seconds) * 1000);
}

/** The `file:` prefix and whitelist stop a crafted name or playlist from opening anything else. */
function inputArgs(path: string): string[] {
	return ["-protocol_whitelist", "file", "-i", `file:${path}`];
}

function finiteNumber(value: string | number | undefined): number | undefined {
	if (value === undefined) return undefined;
	const parsed = typeof value === "number" ? value : Number.parseFloat(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function positiveRatio(value: string | undefined): number | undefined {
	const [numerator, denominator = "1"] = (value ?? "").split(/[:/]/);
	const ratio = Number.parseFloat(numerator!) / Number.parseFloat(denominator);
	return Number.isFinite(ratio) && ratio > 0 ? ratio : undefined;
}

/** Matroska stores a stream's end only in a `DURATION` tag (`00:00:05.021000000`). */
function taggedEndSeconds(stream: ProbeStream): number | undefined {
	const match = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(stream.tags?.DURATION ?? "");
	return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : undefined;
}

function displaySize(stream: ProbeStream): { width: number; height: number } | undefined {
	if (!stream.width || !stream.height) return undefined;
	const width = Math.max(1, Math.round(stream.width * (positiveRatio(stream.sample_aspect_ratio) ?? 1)));
	const side = stream.side_data_list?.find(entry => entry.rotation !== undefined)?.rotation;
	const rotation = finiteNumber(side) ?? finiteNumber(stream.tags?.rotate) ?? 0;
	const sideways = Math.abs(Math.round(rotation / 90)) % 2 === 1;
	return sideways ? { width: stream.height, height: width } : { width, height: stream.height };
}

/** The file's own timestamp at source time 0. */
async function containerStart(path: string, signal: AbortSignal | undefined): Promise<number> {
	const { stdout } = await runMediaProcess(
		"ffprobe",
		["-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0", ...inputArgs(path)],
		MIN_TIMEOUT_MS,
		signal,
	);
	return finiteNumber(stdout.trim()) ?? 0;
}

/** Live recordings (browser WebM) carry no duration, so find the last packet's end. */
async function scanDuration(path: string, origin: number, signal: AbortSignal | undefined): Promise<number> {
	const { stdout } = await runMediaProcess(
		"ffprobe",
		["-v", "error", "-show_entries", "packet=pts_time,duration_time", "-of", "csv=p=0", ...inputArgs(path)],
		6 * MIN_TIMEOUT_MS,
		signal,
	);
	let end = 0;
	for (const line of stdout.split("\n")) {
		const [pts, duration] = line.split(",");
		const at = finiteNumber(pts);
		if (at !== undefined) end = Math.max(end, at + (finiteNumber(duration) ?? 0) - origin);
	}
	return end;
}

/**
 * Inspect a local audio or video file. `audioTrack` picks the track that
 * `audio` describes; without it that is the default track.
 */
export async function probeMedia(path: string, signal?: AbortSignal, audioTrack?: number): Promise<MediaInfo> {
	throwIfCancelled(signal);
	const stat = await fs.stat(path).catch(() => undefined);
	if (!stat?.isFile()) throw new MediaReadError("The media file does not exist or cannot be opened.");
	const { stdout, exitCode } = await runMediaProcess(
		"ffprobe",
		["-v", "error", "-show_format", "-show_streams", "-of", "json", ...inputArgs(path)],
		MIN_TIMEOUT_MS,
		signal,
	);
	let probe: ProbeOutput = {};
	try {
		if (exitCode === 0) probe = JSON.parse(stdout);
	} catch {}
	const streams = probe.streams ?? [];
	const video = streams.find(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
	const audioStreams = streams.filter(stream => stream.codec_type === "audio");
	if (!video && audioStreams.length === 0) {
		throw new MediaReadError("This file has no readable video or audio stream.");
	}

	const origin = finiteNumber(probe.format?.start_time) ?? 0;
	let durationSeconds = finiteNumber(probe.format?.duration) ?? 0;
	if (durationSeconds <= 0) durationSeconds = await scanDuration(path, origin, signal);
	if (durationSeconds <= 0) throw new MediaReadError("The duration of this file could not be determined.");

	const audioTracks = audioStreams.map((stream, index): MediaAudioTrack => {
		const track: MediaAudioTrack = { index, default: stream.disposition?.default === 1 };
		if (stream.tags?.language && stream.tags.language !== "und") track.language = stream.tags.language;
		if (stream.tags?.title) track.title = stream.tags.title;
		return track;
	});
	const info: MediaInfo = {
		durationSeconds,
		audioTracks,
		revision: mediaRevision(stat),
	};

	const size = video && displaySize(video);
	if (video && size) {
		info.video = {
			...size,
			fps: positiveRatio(video.avg_frame_rate) ?? positiveRatio(video.r_frame_rate),
			codec: video.codec_name,
		};
	}
	if (audioStreams.length > 0) {
		const stream = audioStreams[resolveAudioTrack(audioTracks, audioTrack)]!;
		const absoluteStart = finiteNumber(stream.start_time) ?? origin;
		const taggedEnd = taggedEndSeconds(stream);
		info.audio = {
			startSeconds: absoluteStart - origin,
			durationSeconds:
				finiteNumber(stream.duration) ??
				(taggedEnd === undefined ? undefined : Math.max(0, taggedEnd - absoluteStart)),
			sampleRate: finiteNumber(stream.sample_rate),
			channels: stream.channels,
			codec: stream.codec_name,
		};
	}
	return info;
}

function resolveAudioTrack(tracks: readonly MediaAudioTrack[], requested: number | undefined): number {
	if (tracks.length === 0) throw new MediaReadError("This file has no audio track.");
	if (requested === undefined) return tracks.find(track => track.default)?.index ?? 0;
	if (!tracks.some(track => track.index === requested)) {
		throw new MediaReadError(
			`This file has no audio track ${requested}. Available tracks: ${tracks.map(track => track.index).join(", ")}.`,
		);
	}
	return requested;
}

function checkInterval(start: number, end: number): void {
	if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
		throw new MediaReadError("Choose an interval with a start of 0 or later and an end after the start.");
	}
}

function isPositiveInteger(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}

/** Filters that turn a decoded, rotated frame into the requested picture. */
function pictureFilters(
	video: { width: number; height: number },
	request: FrameRequest,
): { filters: string[]; width: number; height: number } {
	const { crop, size } = request;
	// Square pixels first: crop is given in display coordinates.
	const filters = [`scale=${video.width}:${video.height}:flags=bicubic`, "setsar=1"];
	let { width, height } = video;
	if (crop) {
		if (
			!Number.isInteger(crop.x) ||
			!Number.isInteger(crop.y) ||
			crop.x < 0 ||
			crop.y < 0 ||
			!isPositiveInteger(crop.width) ||
			!isPositiveInteger(crop.height) ||
			crop.x + crop.width > video.width ||
			crop.y + crop.height > video.height
		) {
			throw new MediaReadError(`Choose a crop in whole pixels inside the ${video.width}x${video.height} picture.`);
		}
		({ width, height } = crop);
		filters.push(`crop=${width}:${height}:${crop.x}:${crop.y}:exact=1`);
	}
	let target: { width: number; height: number };
	if (size) {
		if (
			!isPositiveInteger(size.width) ||
			!isPositiveInteger(size.height) ||
			Math.max(size.width, size.height) > MAX_FRAME_SIDE
		) {
			throw new MediaReadError(`Choose a frame size between 1 and ${MAX_FRAME_SIDE} pixels per side.`);
		}
		target = { width: size.width, height: size.height };
	} else {
		const scale = Math.min(1, DEFAULT_FRAME_SIDE / Math.max(width, height));
		target = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
	}
	if (target.width !== width || target.height !== height) {
		filters.push(`scale=${target.width}:${target.height}:flags=lanczos`, "setsar=1");
	}
	return { filters, ...target };
}

interface DecodedFrame {
	/** Source time in microseconds. */
	pts: number;
	key: boolean;
}

const SHOWINFO_FRAME_RE = /\bn: *\d+ pts: *(-?\d+) .*?\biskey: *(\d)/g;

function parseShowinfo(stderr: string): DecodedFrame[] {
	const frames: DecodedFrame[] = [];
	for (const match of stderr.matchAll(SHOWINFO_FRAME_RE)) {
		frames.push({ pts: Number(match[1]), key: match[2] === "1" });
	}
	return frames;
}

/** Newest frame that has started by `at` (microseconds). */
function newestBy(frames: readonly DecodedFrame[], at: number): number | undefined {
	let newest: number | undefined;
	for (const { pts } of frames) {
		if (pts <= at && (newest === undefined || pts > newest)) newest = pts;
	}
	return newest;
}

/** Microseconds as a seconds literal. The half unit survives ffmpeg truncating a parsed double. */
function secondsLiteral(micros: number): string {
	return ((micros + 0.5) / MICROS).toFixed(7);
}

function shortSeconds(value: number): number {
	return Math.round(value * MICROS) / MICROS;
}

interface StillFrame {
	pts: number;
	file: string;
}

/** Runs the ffmpeg passes of one {@link readFrames} call. */
class FrameDecoder {
	#path: string;
	/** Container start in microseconds. */
	#origin: number;
	#dir: TempDir;
	#picture: string[];
	#signal: AbortSignal;
	#passes = 0;

	constructor(path: string, origin: number, dir: TempDir, picture: string[], signal: AbortSignal) {
		this.#path = path;
		this.#origin = origin;
		this.#dir = dir;
		this.#picture = picture;
		this.#signal = signal;
	}

	/**
	 * Decode from a keyframe at or before `at`. `retime` filters choose which of
	 * the decoded frames become pictures, numbered from 1.
	 */
	async #decode(
		at: number,
		spanSeconds: number,
		before: string[],
		retime: string[],
		limit: number,
	): Promise<{ decoded: DecodedFrame[]; files: string[] }> {
		const wanted = Math.floor(at / MICROS);
		const passthrough = await passthroughArgs(this.#signal);
		for (const lookback of SEEK_LOOKBACK_SECONDS) {
			const seek = lookback === 0 ? Math.max(0, at / MICROS) : Math.max(0, wanted - lookback);
			const pass = this.#passes++;
			const { stderr, exitCode } = await runMediaProcess(
				"ffmpeg",
				[
					"-nostdin",
					"-nostats",
					"-loglevel",
					"info",
					"-copyts",
					...(seek > 0 ? ["-noaccurate_seek", "-ss", seek.toFixed(6)] : []),
					...inputArgs(this.#path),
					"-map",
					"0:V:0",
					"-an",
					"-sn",
					"-dn",
					"-vf",
					[
						"settb=1/1000000",
						`setpts=PTS-(${this.#origin})`,
						...before,
						"showinfo=checksum=0",
						...retime,
						// `-frames:v` alone lets the fps filter go on filling a long hold with repeats.
						`trim=end_frame=${limit}`,
						...this.#picture,
						"settb=1/25",
						"setpts=N",
					].join(","),
					...passthrough,
					// Left alone, the encoder clock follows the grid rate and numbered pictures collide on it.
					"-enc_time_base",
					"1:25",
					"-frames:v",
					String(limit),
					"-q:v",
					String(JPEG_QUALITY),
					this.#dir.join(`p${pass}-%06d.jpg`),
				],
				timeoutFor(at / MICROS - seek + spanSeconds),
				this.#signal,
			);
			const decoded = parseShowinfo(stderr);
			const last = seek === 0;
			const startsClean = decoded.some(frame => frame.key && frame.pts <= at);
			// Streams that refresh gradually never flag a keyframe; a minute of lead-in has to do.
			const startsLate = !startsClean && !(lookback >= 60 && newestBy(decoded, at) !== undefined);
			// Also covers a seek past the last packet: nothing decodes, although a frame is still held on screen.
			if (startsLate && !last) continue;
			const files: string[] = [];
			const prefix = `p${pass}-`;
			for (const name of await fs.readdir(this.#dir.path())) {
				if (name.startsWith(prefix)) files.push(name);
			}
			// ffmpeg also fails when no picture was selected. Callers handle that; a partial run must not pass.
			if (exitCode !== 0 && (files.length > 0 || decoded.length === 0)) break;
			return { decoded, files: files.sort().map(name => this.#dir.join(name)) };
		}
		throw unreadableFrames();
	}

	/** The frame with exactly this timestamp. */
	async #exact(pts: number): Promise<StillFrame> {
		const { files } = await this.#decode(pts, 0, [], [`select='gte(pts,${pts})'`], 1);
		if (!files[0]) throw unreadableFrames();
		return { pts, file: files[0] };
	}

	/** The frame on screen at one instant. */
	async instant(at: number): Promise<StillFrame | undefined> {
		// Any rate gives the same first picture; a high one lets ffmpeg emit it without decoding on.
		return (await this.grid(at, 1000, 1))[0];
	}

	/** The frame on screen at each of `count` instants, `fps` apart, from one decode. Repeats are collapsed. */
	async grid(first: number, fps: number, count: number): Promise<(StillFrame | undefined)[]> {
		const at = first + ON_SCREEN_TOLERANCE_US;
		// `round=up` makes instant n show the newest frame with pts <= at + n/fps. Exact
		// rational math here has to agree with ffmpeg's, or labels would shift by a frame.
		const rate = Math.round(fps * MICROS);
		const { decoded, files } = await this.#decode(
			at,
			count / fps,
			[],
			[`fps=fps=${rate}/${MICROS}:round=up:start_time=${secondsLiteral(at)}`],
			count,
		);
		const order = decoded.map(frame => frame.pts).sort((a, b) => a - b);
		const shown: (StillFrame | undefined)[] = [];
		let next = 0;
		for (let n = 0; n < count; n++) {
			while (
				next < order.length &&
				BigInt(order[next]! - at) * BigInt(rate) <= BigInt(n) * BigInt(MICROS) * BigInt(MICROS)
			) {
				next++;
			}
			if (next === 0) {
				shown.push(undefined);
				continue;
			}
			const pts = order[next - 1]!;
			const previous = shown.at(-1);
			if (previous?.pts === pts) shown.push(previous);
			else if (files[n]) shown.push({ pts, file: files[n]! });
			// The fps filter stops at the end of the stream, while the last picture stays on screen.
			else shown.push(await this.#exact(pts));
		}
		return shown;
	}

	/** Every source frame that starts in the open interval (after, before), both in microseconds. */
	async every(after: number, before: number, limit: number): Promise<StillFrame[]> {
		const { decoded, files } = await this.#decode(
			after,
			(before - after) / MICROS,
			[`trim=end_pts=${before}`],
			[`select='gt(pts,${after})'`],
			limit,
		);
		const inside = decoded.filter(frame => frame.pts > after && frame.pts < before);
		if (files.length < Math.min(inside.length, limit)) throw unreadableFrames();
		return files.slice(0, inside.length).map((file, i) => ({ pts: inside[i]!.pts, file }));
	}
}

/** Map with at most {@link MAX_PARALLEL} running. A failure cancels the rest and waits for them to stop. */
async function mapParallel<T, R>(items: readonly T[], cancel: () => void, run: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];
	let next = 0;
	const worker = async () => {
		try {
			while (next < items.length) {
				const index = next++;
				results[index] = await run(items[index]!);
			}
		} catch (error) {
			next = items.length;
			cancel();
			throw error;
		}
	};
	let failure: { error: unknown } | undefined;
	const workers = Array.from({ length: Math.min(MAX_PARALLEL, items.length) }, () =>
		worker().catch(error => {
			failure ??= { error };
		}),
	);
	await Promise.all(workers);
	if (failure) throw failure.error;
	return results;
}

interface PlannedFrame extends StillFrame {
	shownAt: number;
}

/**
 * Read the frames on screen at `start + k / fps` for every such instant in
 * [start, end). An instant shows the newest source frame that has started, so
 * the first frame may have begun before `start`; repeats collapse to the first
 * instant. At or above the source rate, every source frame is returned, and one
 * that falls between two instants is labelled with its own time.
 */
export async function readFrames(
	path: string,
	info: MediaInfo,
	start: number,
	end: number,
	request: FrameRequest,
	signal?: AbortSignal,
): Promise<{ frames: ReadFrame[]; droppedForBytes: number }> {
	checkInterval(start, end);
	throwIfCancelled(signal);
	if (!info.video) throw new MediaReadError("This file has no video stream.");
	const { fps, maxFrames, maxBytes } = request;
	// The upper bound keeps the rate a 32-bit fraction for ffmpeg.
	if (!Number.isFinite(fps) || fps <= 0 || fps > 1000) {
		throw new MediaReadError("Choose a frame rate above 0 and up to 1000.");
	}
	const picture = pictureFilters(info.video, request);
	const count = Math.max(1, Math.ceil((end - start) * fps - 1e-6));
	const instants = (k: number) => start + k / fps;
	const everyFrame = info.video.fps !== undefined && fps >= info.video.fps * 0.999;
	const expected = everyFrame ? (end - start) * info.video.fps! : count;
	if (expected > maxFrames * MAX_GRID_FACTOR) throw tooManyFrames(Math.ceil(expected), maxFrames);

	const origin = Math.round((await containerStart(path, signal)) * MICROS);
	const abort = new AbortController();
	const cancel = () => abort.abort();
	signal?.addEventListener("abort", cancel, { once: true });
	const dir = await TempDir.create("@pi-media-frames-");
	try {
		const decoder = new FrameDecoder(path, origin, dir, picture.filters, abort.signal);
		const startMicros = Math.round(start * MICROS);
		let planned: PlannedFrame[];
		if (everyFrame) {
			const passes = [
				async () => [await decoder.instant(startMicros)].filter(frame => frame !== undefined),
				() =>
					decoder.every(
						startMicros + ON_SCREEN_TOLERANCE_US,
						Math.round(end * MICROS),
						maxFrames * MAX_GRID_FACTOR + 1,
					),
			];
			const stills = (await mapParallel(passes, cancel, pass => pass())).flat();
			planned = labelEveryFrame(stills, start, fps, count, maxFrames);
		} else {
			const shown =
				1 / fps > SPARSE_STEP_SECONDS
					? await mapParallel(
							Array.from({ length: count }, (_, k) => k),
							cancel,
							k => decoder.instant(Math.round(instants(k) * MICROS)),
						)
					: await decoder.grid(startMicros, fps, count);
			planned = [];
			for (const [k, frame] of shown.entries()) {
				if (frame && frame.pts !== planned.at(-1)?.pts) planned.push({ ...frame, shownAt: instants(k) });
			}
		}
		if (planned.length === 0) {
			throw new MediaReadError("No frame is on screen in this interval. The video may start later.");
		}
		if (planned.length > maxFrames) throw tooManyFrames(planned.length, maxFrames);
		return await loadFrames(planned, picture, maxBytes, dir, abort.signal);
	} catch (error) {
		// An outside cancel surfaces as whichever pass noticed first; keep the message uniform.
		throwIfCancelled(signal);
		throw error;
	} finally {
		signal?.removeEventListener("abort", cancel);
		await dir.remove().catch(() => {});
	}
}

function unreadableFrames(): MediaReadError {
	return new MediaReadError("The decoder could not read frames from this interval.");
}

function tooManyFrames(count: number, limit: number): MediaReadError {
	return new MediaReadError(
		`This read selects about ${count} frames and the limit is ${limit}. Lower fps or shorten the interval.`,
	);
}

/** Label a complete run of source frames with the first grid instant each one is visible at. */
function labelEveryFrame(
	stills: readonly StillFrame[],
	start: number,
	fps: number,
	count: number,
	maxFrames: number,
): PlannedFrame[] {
	const labelled = stills.map((frame, i) => {
		const visible = (frame.pts - ON_SCREEN_TOLERANCE_US) / MICROS - start;
		const k = Math.max(0, Math.ceil(visible * fps - 1e-9));
		const next = stills[i + 1];
		const instant = start + k / fps;
		const onGrid = k < count && (!next || next.pts - ON_SCREEN_TOLERANCE_US > instant * MICROS);
		return { ...frame, onGrid, shownAt: onGrid ? instant : Math.max(start, frame.pts / MICROS) };
	});
	// Bursts in a variable-rate file can exceed the average rate; then the grid decides.
	return labelled.length > maxFrames ? labelled.filter(frame => frame.onGrid) : labelled;
}

async function loadFrames(
	planned: readonly PlannedFrame[],
	picture: { width: number; height: number },
	maxBytes: number,
	dir: TempDir,
	signal: AbortSignal,
): Promise<{ frames: ReadFrame[]; droppedForBytes: number }> {
	const load = async (files: string[]) =>
		await Promise.all(files.map(async file => (await fs.readFile(file)).toString("base64")));
	const total = (data: readonly string[]) => data.reduce((sum, item) => sum + item.length, 0);

	let data = await load(planned.map(frame => frame.file));
	let kept = planned.map((_, i) => i);
	if (total(data) > maxBytes) {
		const reduced = await mapParallel(
			planned.map((frame, i) => ({ from: frame.file, to: dir.join(`reduced-${i}.jpg`) })),
			() => {},
			async ({ from, to }) => {
				const { exitCode } = await runMediaProcess(
					"ffmpeg",
					["-nostdin", "-v", "error", "-i", from, "-frames:v", "1", "-q:v", String(JPEG_QUALITY_REDUCED), to],
					MIN_TIMEOUT_MS,
					signal,
				);
				if (exitCode !== 0) throw new MediaReadError("The decoder could not shrink these frames.");
				return to;
			},
		);
		data = await load(reduced);
		for (let keep = planned.length - 1; keep > 0 && total(kept.map(i => data[i]!)) > maxBytes; keep--) {
			kept = Array.from({ length: keep }, (_, i) =>
				keep === 1 ? 0 : Math.round((i * (planned.length - 1)) / (keep - 1)),
			);
		}
		if (total(kept.map(i => data[i]!)) > maxBytes) {
			throw new MediaReadError("A single frame is larger than the space left for this read. Choose a smaller size.");
		}
	}
	const frames = kept.map((i): ReadFrame => ({
		shownAtSeconds: shortSeconds(planned[i]!.shownAt),
		sourceSeconds: shortSeconds(planned[i]!.pts / MICROS),
		data: data[i]!,
		mimeType: "image/jpeg",
		width: picture.width,
		height: picture.height,
	}));
	return { frames, droppedForBytes: planned.length - frames.length };
}

function wavFromPcm(pcm: Buffer): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "latin1");
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVEfmt ", 8, "latin1");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(AUDIO_RATE, 24);
	header.writeUInt32LE(AUDIO_RATE * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "latin1");
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

function padShortPcm(pcm: Buffer): Buffer {
	const missing = MIN_CLIP_SAMPLES * 2 - pcm.length;
	return missing > 0 ? Buffer.concat([pcm, Buffer.alloc(missing)]) : pcm;
}

/** A PCM16 WAV clip from elsewhere, lengthened with silence when it is too short to send. */
export function padShortWav(base64: string): string {
	const wav = Buffer.from(base64, "base64");
	const data = wav.indexOf("data", 12, "latin1") + 8;
	if (data < 44 || wav.length - data >= MIN_CLIP_SAMPLES * 2) return base64;
	return wavFromPcm(padShortPcm(wav.subarray(data))).toString("base64");
}

/** Digital silence, allowing the one-step noise a lossy codec leaves in it. */
function isSilent(pcm: Buffer): boolean {
	for (let i = 0; i + 1 < pcm.length; i += 2) {
		if (Math.abs(pcm.readInt16LE(i)) > 1) return false;
	}
	return true;
}

/**
 * Encode each PCM piece as its own file, or return undefined when ffmpeg lacks
 * every compressed encoder. Cutting one Opus stream into segments would be
 * cheaper, but each cut loses the encoder's delay and leaves a piece short.
 */
async function compressPieces(
	pieces: readonly Buffer[],
	dir: TempDir,
	signal: AbortSignal | undefined,
): Promise<{ data: string[]; mimeType: string } | undefined> {
	const raw = pieces.map((_, i) => dir.join(`piece-${i}.pcm`));
	await Promise.all(raw.map((file, i) => fs.writeFile(file, pieces[i]!)));
	const batches: number[][] = [];
	for (let i = 0; i < pieces.length; i += ENCODE_BATCH) {
		batches.push(Array.from({ length: Math.min(ENCODE_BATCH, pieces.length - i) }, (_, k) => i + k));
	}
	for (const { extension, mimeType, args } of COMPRESSED_AUDIO) {
		const target = (piece: number) => dir.join(`piece-${piece}.${extension}`);
		const encode = async (batch: number[]) => {
			const { exitCode } = await runMediaProcess(
				"ffmpeg",
				[
					"-nostdin",
					"-v",
					"error",
					...batch.flatMap(piece => ["-f", "s16le", "-ar", String(AUDIO_RATE), "-ac", "1", "-i", raw[piece]!]),
					...batch.flatMap((piece, input) => ["-map", `${input}:a`, ...args, target(piece)]),
				],
				timeoutFor((batch.length * PIECE_SAMPLES) / AUDIO_RATE / 4),
				signal,
			);
			return exitCode === 0;
		};
		// The first batch also answers whether this encoder exists.
		if (!(await encode(batches[0]!))) continue;
		const rest = await mapParallel(batches.slice(1), () => {}, encode);
		if (rest.includes(false)) continue;
		const data = await Promise.all(pieces.map(async (_, i) => (await fs.readFile(target(i))).toString("base64")));
		return { data, mimeType };
	}
	return undefined;
}

/**
 * Read [start, end) as mono 24 kHz audio whose first sample is `start` and
 * whose length is the interval's, cut into 10-second pieces. Time without sound (a late track, a gap, the
 * end of a short track) is silence, so offsets are source offsets. Pass
 * the `track` given to {@link probeMedia}, so that `info.audio` describes it.
 */
export async function readAudio(
	path: string,
	info: MediaInfo,
	start: number,
	end: number,
	options: { track?: number; signal?: AbortSignal } = {},
): Promise<ReadAudio> {
	const { signal } = options;
	checkInterval(start, end);
	throwIfCancelled(signal);
	const track = resolveAudioTrack(info.audioTracks, options.track);
	const seconds = end - start;
	if (seconds > MAX_AUDIO_SECONDS + 1e-6) {
		throw new MediaReadError(`One read returns at most ${MAX_AUDIO_SECONDS / 60} minutes of audio.`);
	}
	const samples = Math.max(1, Math.round(seconds * AUDIO_RATE));
	const rawStart = (start + (await containerStart(path, signal))).toFixed(6);
	const dir = await TempDir.create("@pi-media-audio-");
	try {
		const raw = dir.join("clip.pcm");
		const seek = Math.max(0, start - AUDIO_PREROLL_SECONDS);
		const { exitCode } = await runMediaProcess(
			"ffmpeg",
			[
				"-nostdin",
				"-v",
				"error",
				"-copyts",
				...(seek > 0 ? ["-noaccurate_seek", "-ss", seek.toFixed(6)] : []),
				...inputArgs(path),
				"-map",
				`0:a:${track}`,
				"-vn",
				"-sn",
				"-dn",
				"-af",
				[
					`atrim=start=${rawStart}`,
					`asetpts=PTS-(${rawStart})/TB`,
					// Fills gaps instead of closing them up, which would move later sound earlier.
					`aresample=${AUDIO_RATE}:async=1:min_hard_comp=0.01:first_pts=0`,
					"aformat=sample_fmts=s16:channel_layouts=mono",
					`atrim=end_sample=${samples}`,
				].join(","),
				"-c:a",
				"pcm_s16le",
				"-f",
				"s16le",
				raw,
			],
			timeoutFor(seconds),
			signal,
		);
		const decoded = await fs.readFile(raw).catch(() => Buffer.alloc(0));
		// A seek past the last packet fails or writes nothing; that part of the track is just silent.
		const trackEnd = info.audio && info.audio.startSeconds + (info.audio.durationSeconds ?? info.durationSeconds);
		if (exitCode !== 0 && decoded.length === 0 && (trackEnd === undefined || start < trackEnd - 0.1)) {
			throw new MediaReadError("The decoder could not read audio from this interval.");
		}
		const pcm = Buffer.alloc(samples * 2);
		decoded.copy(pcm, 0, 0, Math.min(decoded.length, pcm.length));
		const decodedSamples = Math.min(samples, Math.floor(decoded.length / 2));
		const head = decodedSamples === 0 ? 0 : (info.audio?.startSeconds ?? 0) - start;
		const chunks: Buffer[] = [];
		const ends: number[] = [];
		for (let from = 0; from < samples; from = ends.at(-1)!) {
			const rest = samples - from;
			const length = rest < PIECE_SAMPLES + MIN_LAST_PIECE_SAMPLES ? rest : PIECE_SAMPLES;
			ends.push(from + length);
			chunks.push(padShortPcm(pcm.subarray(from * 2, (from + length) * 2)));
		}
		let encoded = seconds > MAX_WAV_SECONDS ? await compressPieces(chunks, dir, signal) : undefined;
		if (!encoded) {
			if ((pcm.length * 4) / 3 > MAX_AUDIO_BASE64_BYTES) {
				throw new MediaReadError(
					"This machine's ffmpeg has no Opus or MP3 encoder, so the audio is too large. Choose a shorter interval.",
				);
			}
			encoded = { data: chunks.map(chunk => wavFromPcm(chunk).toString("base64")), mimeType: "audio/wav" };
		}
		const { data, mimeType } = encoded;
		const boundary = (piece: number) => shortSeconds(start + (piece === 0 ? 0 : ends[piece - 1]!) / AUDIO_RATE);
		return {
			pieces: data.map((item, i) => ({
				startSeconds: boundary(i),
				endSeconds: boundary(i + 1),
				data: item,
				mimeType,
			})),
			durationSeconds: samples / AUDIO_RATE,
			paddedHeadSeconds: shortSeconds(Math.min(seconds, Math.max(0, head))),
			paddedTailSeconds: shortSeconds((samples - decodedSamples) / AUDIO_RATE),
			silent: isSilent(pcm),
		};
	} finally {
		await dir.remove().catch(() => {});
	}
}
