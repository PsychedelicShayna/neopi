import * as fs from "node:fs/promises";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { MIN_AUDIO_SECONDS } from "@oh-my-pi/pi-agent-core/audio-tokens";
import type { Api, Model, UserContentBlock } from "@oh-my-pi/pi-ai";
import { sendsToolAudioOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { isOfficialCodexApiUrl } from "@oh-my-pi/pi-catalog/wire/codex";
import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";
import { hasFsCode, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import { InternalUrlRouter } from "../internal-urls";
import videoReadDescription from "../prompts/tools/video-read.md" with { type: "text" };
import {
	hostedFailure,
	type HostedVideo,
	HostedVideoClient,
	HostedVideoError,
	isHostedVideoPath,
} from "../utils/hosted-video";
import {
	type AudioPiece,
	hasMediaTools,
	type MediaInfo,
	MediaReadError,
	mediaRevision,
	probeMedia,
	type ReadAudio,
	readAudio,
	type ReadFrame,
	readFrames,
} from "../utils/media-read";
import type { ToolSession } from ".";
import { approvalTargetKey } from "./approval-targets";
import { formatPathRelativeToCwd, resolveReadPathAsync } from "./path-utils";
import { cfgVideoReadSource } from "./settings";

/** Frames sampled when the call does not choose a rate. */
export const VIDEO_READ_AUTO_FRAMES = 24;
/** Frames one call can return at an explicit rate. */
export const VIDEO_READ_MAX_FRAMES = 96;
const AUTO_MAX_FPS = 2;
/** Base64 bytes of frames per call: a third of Codex's 24 MB inline image budget, so follow-ups keep earlier frames. */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
/** OpenAI's documented limit for one recording. */
export const VIDEO_READ_MAX_AUDIO_SECONDS = 20 * 60;
/** Longest sound taken from the hosted service, which sends uncompressed audio, while ffmpeg can compress it here. */
const HOSTED_AUDIO_SECONDS = 120;
/** How long to read locally after the service said this account does not have it. */
const HOSTED_RETRY_MS = 10 * 60_000;
/** The same without ffmpeg: about 19 MB of base64. */
const HOSTED_ONLY_AUDIO_SECONDS = 300;
const MAX_FRAME_SIDE = 2048;
const DEFAULT_FRAME_SIDE = 768;
const HOSTED_MAX_FPS = 60;
/** Base64 length above which a lossless hosted frame is re-encoded. */
const MAX_PNG_BYTES = 160 * 1024;
const FRAME_JPEG_QUALITY = 90;

// Fractions, because the first call comes before the model knows the picture size: guessed pixels hid part of it.
const cropSchema = type({
	x: type("0<=number<1").describe("left edge, 0 to 1"),
	y: type("0<=number<1").describe("top edge, 0 to 1"),
	width: type("0<number<=1").describe("width, 0 to 1"),
	height: type("0<number<=1").describe("height, 0 to 1"),
});

const sizeSchema = type({
	width: type("number>0").describe("maximum width, up to 2048"),
	height: type("number>0").describe("maximum height, up to 2048"),
});

const videoReadSchema = type({
	path: type("string").describe("local video or audio file"),
	"start_seconds?": type("number>=0").describe("interval start in source seconds; default 0"),
	"end_seconds?": type("number>0").describe("interval end in source seconds, exclusive; default end of file"),
	"modalities?": type("('frames'|'audio')[]").describe("what to return; default both"),
	"frames?": type({
		"fps?": type("number>0").describe("frames per second; default spreads up to 24 frames over the interval"),
		"crop?": cropSchema.describe("region to enlarge, as fractions of the picture; 0, 0, 1, 1 is all of it"),
		"size?": sizeSchema.describe("bounding box for each frame; default 768x768"),
	}).describe("frame sampling"),
	"audio_track?": type("number.integer>=0").describe("audio track index when the file has several"),
});

type VideoReadParams = typeof videoReadSchema.infer;

function wantedModalities(params: VideoReadParams): Set<"frames" | "audio"> {
	return new Set(params.modalities?.length ? params.modalities : ["frames", "audio"]);
}

/** Structured facts about one read. Carries no media bytes; those live once in the result content. */
export interface VideoReadToolDetails {
	path: string;
	startSeconds: number;
	endSeconds: number;
	durationSeconds: number;
	frameCount: number;
	audioSeconds: number;
	/** Who took the frames and sound from the file. */
	source: "hosted" | "local";
	/** Why the hosted service was not used although the setting allows it. */
	fallback?: string;
}

/** Whether `model` receives both frames and native audio from a tool result. */
export function supportsVideoRead(model: Model | null | undefined): boolean {
	return !!model && model.input.includes("image") && sendsToolAudioOnWire(model);
}

function seconds(value: number): string {
	return `${value.toFixed(3)}s`;
}

/** Longest stretch of `[start, end)` with no returned frame. */
export function largestFrameGap(
	frames: readonly Pick<ReadFrame, "shownAtSeconds">[],
	start: number,
	end: number,
): { from: number; to: number } | undefined {
	let largest: { from: number; to: number } | undefined;
	let from = start;
	for (const to of [...frames.map(frame => frame.shownAtSeconds), end]) {
		if (to > from && (!largest || to - from > largest.to - largest.from)) largest = { from, to };
		from = to;
	}
	return largest;
}

interface FramePlan {
	fps: number;
	note?: string;
}

/** Resolve the sampling rate so the interval fits the frame cap. */
export function planFrames(length: number, requestedFps: number | undefined): FramePlan {
	if (requestedFps === undefined) return { fps: Math.min(AUTO_MAX_FPS, VIDEO_READ_AUTO_FRAMES / length) };
	if (Math.ceil(length * requestedFps - 1e-6) <= VIDEO_READ_MAX_FRAMES) return { fps: requestedFps };
	const fps = VIDEO_READ_MAX_FRAMES / length;
	return {
		fps,
		note: `${requestedFps} fps over this interval exceeds ${VIDEO_READ_MAX_FRAMES} frames per call, so it was sampled at ${fps.toFixed(3)} fps. Read at most ${(VIDEO_READ_MAX_FRAMES / requestedFps).toFixed(3)}s at a time for the full rate.`,
	};
}

/** One frame ready to show, whichever route produced it. */
interface ShownFrame {
	shownAtSeconds: number;
	label: string;
	data: string;
	mimeType: string;
}

/** What one read produced, whichever route produced it. */
interface MediaRead {
	source: "hosted" | "local";
	durationSeconds: number;
	start: number;
	end: number;
	picture?: { width: number; height: number };
	hasAudio: boolean;
	plan: FramePlan;
	frames: ShownFrame[];
	droppedFrames: number;
	audio: AudioPiece[];
	/** The sound was decoded here and is silent, rather than missing. */
	silent: boolean;
	audioEnd: number;
	audioNotes: string[];
	sourceNotes: string[];
}

interface ReadPlan {
	start: number;
	end: number;
	wantsFrames: boolean;
	wantsAudio: boolean;
	frames: FramePlan;
}

function localFrame(frame: ReadFrame): ShownFrame {
	const shown = `t=${seconds(frame.shownAtSeconds)}`;
	return {
		shownAtSeconds: frame.shownAtSeconds,
		label:
			Math.abs(frame.shownAtSeconds - frame.sourceSeconds) < 0.001
				? shown
				: `${shown} (source frame from ${seconds(frame.sourceSeconds)}, still on screen)`,
		data: frame.data,
		mimeType: frame.mimeType,
	};
}

/** Size that fits `picture` inside `box` without enlarging it. */
export function fitFrame(
	picture: { width: number; height: number },
	box: { width: number; height: number },
): { width: number; height: number } {
	const scale = Math.min(1, box.width / picture.width, box.height / picture.height);
	return {
		width: Math.max(16, Math.round(picture.width * scale)),
		height: Math.max(16, Math.round(picture.height * scale)),
	};
}

/** Thin `frames` evenly until they fit the byte limit, so no part of the interval loses all of its frames. */
export function thinFrames<T extends { data: string }>(frames: T[], maxBytes: number): T[] {
	let kept = frames;
	for (let count = frames.length - 1; count > 0; count--) {
		if (kept.reduce((sum, frame) => sum + frame.data.length, 0) <= maxBytes) return kept;
		kept = Array.from({ length: count }, (_, index) =>
			count === 1 ? frames[0]! : frames[Math.round((index * (frames.length - 1)) / (count - 1))]!,
		);
	}
	return kept;
}

function paddingNotes(audio: ReadAudio): string[] {
	const notes: string[] = [];
	if (audio.paddedHeadSeconds > 0.001) {
		notes.push(`the first ${seconds(audio.paddedHeadSeconds)} is padding before the audio track starts`);
	}
	if (audio.paddedTailSeconds > 0.001) {
		notes.push(`the last ${seconds(audio.paddedTailSeconds)} is padding after the audio track ends`);
	}
	return notes;
}

function describeTracks(info: MediaInfo, selected: number | undefined): string[] {
	if (info.audioTracks.length < 2) return [];
	const tracks = info.audioTracks.map(track =>
		[`${track.index}`, track.language, track.title, track.default ? "default" : undefined].filter(Boolean).join(" "),
	);
	return [
		`Audio tracks: ${tracks.join("; ")}. ${selected === undefined ? "The default one was used" : `Track ${selected} was used`}; choose with audio_track.`,
	];
}

type Crop = NonNullable<NonNullable<VideoReadParams["frames"]>["crop"]>;

/** The cropped region in pixels, or `undefined` when it is the whole picture. */
export function cropPixels(crop: Crop, picture: { width: number; height: number }): Crop | undefined {
	const x = Math.floor(crop.x * picture.width);
	const y = Math.floor(crop.y * picture.height);
	const right = Math.min(picture.width, Math.ceil((crop.x + crop.width) * picture.width));
	const bottom = Math.min(picture.height, Math.ceil((crop.y + crop.height) * picture.height));
	if (x === 0 && y === 0 && right === picture.width && bottom === picture.height) return undefined;
	return { x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) };
}

function planRead(params: VideoReadParams, media: { duration: number; video: boolean; audio: boolean }): ReadPlan {
	const start = params.start_seconds ?? 0;
	const end = Math.min(params.end_seconds ?? media.duration, media.duration);
	if (start >= media.duration) {
		throw new ToolError(`start_seconds ${start} is past the end of this ${seconds(media.duration)} recording.`);
	}
	if (end <= start) throw new ToolError("end_seconds must be greater than start_seconds.");
	const wants = wantedModalities(params);
	if (!wants.has("audio") && !media.video) {
		throw new ToolError("This file has no video track. Ask for audio instead.");
	}
	if (!wants.has("frames") && !media.audio) {
		throw new ToolError("This file has no audio track. Ask for frames instead.");
	}
	return {
		start,
		end,
		wantsFrames: wants.has("frames") && media.video,
		wantsAudio: wants.has("audio") && media.audio,
		frames: planFrames(end - start, params.frames?.fps),
	};
}

/** Shows a model timestamped frames and the original sound of one interval of a local recording. */
export class VideoReadTool implements AgentTool<typeof videoReadSchema, VideoReadToolDetails> {
	readonly name = "video_read";
	readonly approval = "read" as const;
	readonly label = "Video Read";
	readonly summary = "Watch and listen to an interval of a local recording";
	readonly parameters = videoReadSchema;
	readonly loadMode = "essential";
	#hosted: { model: string; client: HostedVideoClient } | undefined;
	/** Set once the service says this account has no access, so later reads go straight to ffmpeg. */
	#hostedUnavailable: { reason: string; until: number } | undefined;

	constructor(private readonly session: ToolSession) {}

	readonly approvalCacheTargets = (args: unknown): readonly string[] | undefined => {
		const target = args && typeof args === "object" && "path" in args ? String(args.path ?? "") : "";
		const key = target ? approvalTargetKey(this.session.cwd, target) : undefined;
		return key === undefined ? undefined : [key];
	};

	get description(): string {
		return renderPromptAsset(
			"tools/video-read.md",
			videoReadDescription,
			{
				autoFrames: VIDEO_READ_AUTO_FRAMES,
				maxFrames: VIDEO_READ_MAX_FRAMES,
				maxAudioMinutes: VIDEO_READ_MAX_AUDIO_SECONDS / 60,
			},
			{ cwd: this.session.cwd },
		);
	}

	async execute(
		_toolCallId: string,
		params: VideoReadParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<VideoReadToolDetails>> {
		if (InternalUrlRouter.instance().canHandle(params.path) || /^[a-z][a-z0-9+.-]*:\/\//i.test(params.path)) {
			throw new ToolError("video_read opens local files only. Save the recording to disk first.");
		}
		const size = params.frames?.size;
		if (size && (size.width > MAX_FRAME_SIDE || size.height > MAX_FRAME_SIDE)) {
			throw new ToolError(`frames.size can be at most ${MAX_FRAME_SIDE}x${MAX_FRAME_SIDE}.`);
		}
		const file = await resolveReadPathAsync(params.path, this.session.cwd);
		try {
			const stat = await fs.stat(file);
			if (!stat.isFile()) throw new ToolError(`Not a file: ${params.path}`);
			const revision = mediaRevision(stat);
			const { request, info } = await this.#resolve(file, params, signal);
			const hosted = await this.#readHosted(file, revision, request, info, signal);
			const read = hosted.read ?? (await this.#readLocal(file, request, info, hosted.fallback, signal));
			return this.#present(file, revision, request, read, hosted.fallback);
		} catch (error) {
			if (error instanceof MediaReadError) throw new ToolError(error.message);
			if (isEnoent(error)) throw new ToolError(`File not found: ${params.path}`);
			if (hasFsCode(error, "EACCES")) throw new ToolError(`Permission denied: ${params.path}`);
			throw error;
		}
	}

	/**
	 * Probe the file when ffmpeg is here, and drop arguments that ask for what happens anyway. Strict tool schemas
	 * make models fill every field, so a crop of the whole picture or track 0 of a single track means "not set".
	 */
	async #resolve(
		file: string,
		params: VideoReadParams,
		signal: AbortSignal | undefined,
	): Promise<{ request: VideoReadParams; info?: MediaInfo }> {
		if (!hasMediaTools()) return { request: params };
		let info: MediaInfo;
		try {
			info = await probeMedia(file, signal);
		} catch (error) {
			// The hosted service may still open it; otherwise the local read reports this again.
			if (error instanceof MediaReadError && !signal?.aborted) return { request: params };
			throw error;
		}
		const crop = params.frames?.crop;
		const wholePicture = crop !== undefined && info.video !== undefined && !cropPixels(crop, info.video);
		const onlyTrack = params.audio_track === 0 && info.audioTracks.length < 2;
		return {
			info,
			request: {
				...params,
				...(onlyTrack ? { audio_track: undefined } : {}),
				...(wholePicture ? { frames: { ...params.frames, crop: undefined } } : {}),
			},
		};
	}

	/** The hosted client, or why this read cannot use one. */
	#hostedClient(file: string, params: VideoReadParams): HostedVideoClient | string | undefined {
		if (cfgVideoReadSource.get(this.session.settings) !== "auto") return undefined;
		if (this.#hostedUnavailable && Date.now() < this.#hostedUnavailable.until) return this.#hostedUnavailable.reason;
		const model: Model<Api> | undefined = this.session.getActiveModel?.();
		const registry = this.session.modelRegistry;
		if (!model || !registry || model.provider !== "openai-codex" || !isOfficialCodexApiUrl(model.baseUrl)) {
			return "The hosted video service needs a direct ChatGPT login.";
		}
		if (!isHostedVideoPath(file)) return "The hosted video service takes MP4 and WebM files only.";
		if (hasMediaTools() && (params.frames?.crop || params.audio_track !== undefined)) {
			return "The hosted video service cannot crop or choose an audio track.";
		}
		if (this.#hosted?.model !== model.id) {
			const apiKey = registry.resolver(model, this.session.getSessionId?.() ?? undefined);
			this.#hosted = { model: model.id, client: new HostedVideoClient({ apiKey, model: model.id }) };
		}
		return this.#hosted.client;
	}

	async #readHosted(
		file: string,
		revision: string,
		params: VideoReadParams,
		info: MediaInfo | undefined,
		signal: AbortSignal | undefined,
	): Promise<{ read?: MediaRead; fallback?: string }> {
		const client = this.#hostedClient(file, params);
		if (client === undefined || typeof client === "string") return { fallback: client };
		try {
			const reused = client.holds(file, revision);
			const video = await client.open(file, revision, signal);
			try {
				return { read: await this.#viewHosted(client, file, video, params, info, signal) };
			} catch (error) {
				if (signal?.aborted || !reused || !(error instanceof HostedVideoError && error.rejected)) throw error;
				// An earlier upload may have expired or belong to another account: upload once more.
				client.forget(video);
				const fresh = await client.open(file, revision, signal);
				return { read: await this.#viewHosted(client, file, fresh, params, info, signal) };
			}
		} catch (error) {
			// A bad interval or a local decoding error would fail the same way again.
			if (signal?.aborted || error instanceof ToolError || error instanceof MediaReadError) throw error;
			const failure = hostedFailure(error);
			if (failure.unavailable) {
				this.#hostedUnavailable = { reason: failure.reason, until: Date.now() + HOSTED_RETRY_MS };
			}
			logger.debug("hosted video read failed; reading locally", {
				reason: failure.reason,
				error: String(error),
				cause: error instanceof Error ? error.cause : undefined,
			});
			return { fallback: failure.reason };
		}
	}

	async #viewHosted(
		client: HostedVideoClient,
		file: string,
		video: HostedVideo,
		params: VideoReadParams,
		info: MediaInfo | undefined,
		signal: AbortSignal | undefined,
	): Promise<MediaRead> {
		const { start, end, wantsFrames, wantsAudio, frames } = planRead(params, {
			duration: video.durationSeconds,
			video: true,
			audio: video.hasAudio,
		});
		const plan = { ...frames, fps: Math.min(frames.fps, HOSTED_MAX_FPS) };
		const box = params.frames?.size ?? { width: DEFAULT_FRAME_SIDE, height: DEFAULT_FRAME_SIDE };
		const compress = end - start > HOSTED_AUDIO_SECONDS && info?.audio ? info : undefined;
		const crop = params.frames?.crop;
		const audioEnd = Math.min(end, start + (compress ? VIDEO_READ_MAX_AUDIO_SECONDS : HOSTED_ONLY_AUDIO_SECONDS));
		const [picture, sound] = await Promise.all([
			wantsFrames
				? client.view(video, { start, end, modality: "frames", fps: plan.fps, size: fitFrame(video, box) }, signal)
				: undefined,
			!wantsAudio
				? undefined
				: compress
					? readAudio(file, compress, start, audioEnd, { signal })
					: client.view(video, { start, end: audioEnd, modality: "audio" }, signal),
		]);
		// The service skips intervals of a few hundredths of a second, which ffmpeg can still play.
		if (sound && "audio" in sound && sound.audio.length === 0 && hasMediaTools()) {
			throw new HostedVideoError("The video service returned no sound for this interval.");
		}
		const encoded = await Promise.all(
			(picture?.frames ?? []).map(async (frame): Promise<ShownFrame> => {
				const shown = { shownAtSeconds: frame.atSeconds, label: `t=${seconds(frame.atSeconds)}` };
				if (frame.data.length <= MAX_PNG_BYTES) return { ...shown, data: frame.data, mimeType: frame.mimeType };
				const jpeg = await new Bun.Image(Buffer.from(frame.data, "base64"))
					.jpeg({ quality: FRAME_JPEG_QUALITY })
					.bytes();
				return { ...shown, data: jpeg.toBase64(), mimeType: "image/jpeg" };
			}),
		);
		const kept = thinFrames(encoded, MAX_FRAME_BYTES);
		return {
			source: "hosted",
			durationSeconds: video.durationSeconds,
			start,
			end,
			picture: video,
			hasAudio: video.hasAudio,
			plan,
			frames: kept,
			droppedFrames: encoded.length - kept.length,
			audio: sound ? ("pieces" in sound ? (sound.silent ? [] : sound.pieces) : sound.audio) : [],
			silent: sound !== undefined && "pieces" in sound && sound.silent,
			audioEnd,
			audioNotes: sound && "pieces" in sound ? paddingNotes(sound) : [],
			sourceNotes: [
				...(crop && cropPixels(crop, video) ? ["The crop was not applied, because that needs ffmpeg."] : []),
				...(params.audio_track ? ["The audio track was not chosen, because that needs ffmpeg."] : []),
			],
		};
	}

	async #readLocal(
		file: string,
		params: VideoReadParams,
		probed: MediaInfo | undefined,
		fallback: string | undefined,
		signal: AbortSignal | undefined,
	): Promise<MediaRead> {
		if (!hasMediaTools()) {
			throw new ToolError(`${fallback ? `${fallback} ` : ""}Reading on this machine needs ffmpeg and ffprobe.`);
		}
		const info =
			probed && params.audio_track === undefined ? probed : await probeMedia(file, signal, params.audio_track);
		const { start, end, wantsFrames, wantsAudio, frames } = planRead(params, {
			duration: info.durationSeconds,
			video: info.video !== undefined,
			audio: info.audio !== undefined,
		});
		const audioEnd = Math.min(end, start + VIDEO_READ_MAX_AUDIO_SECONDS);
		const box = params.frames?.size;
		const crop = params.frames?.crop && info.video ? cropPixels(params.frames.crop, info.video) : undefined;
		const request = {
			fps: frames.fps,
			crop,
			size: box && info.video ? fitFrame(crop ?? info.video, box) : undefined,
			// Rounding can select a frame more than planned, and readFrames refuses a read above its limit.
			maxFrames: VIDEO_READ_MAX_FRAMES + 4,
			maxBytes: MAX_FRAME_BYTES,
		};
		const [picture, sound] = await Promise.all([
			wantsFrames ? readFrames(file, info, start, end, request, signal) : undefined,
			wantsAudio ? readAudio(file, info, start, audioEnd, { track: params.audio_track, signal }) : undefined,
		]);
		return {
			source: "local",
			durationSeconds: info.durationSeconds,
			start,
			end,
			picture: info.video,
			hasAudio: info.audio !== undefined,
			plan: frames,
			frames: (picture?.frames ?? []).map(localFrame),
			droppedFrames: picture?.droppedForBytes ?? 0,
			audio: sound && !sound.silent ? sound.pieces : [],
			silent: sound?.silent === true,
			audioEnd,
			audioNotes: sound ? paddingNotes(sound) : [],
			sourceNotes: [
				...(crop && wantsFrames
					? [`Frames show only the region ${crop.width}x${crop.height} at ${crop.x},${crop.y}.`]
					: []),
				...describeTracks(info, params.audio_track),
			],
		};
	}

	#present(
		file: string,
		revision: string,
		params: VideoReadParams,
		read: MediaRead,
		fallback: string | undefined,
	): AgentToolResult<VideoReadToolDetails> {
		const { start, end, frames, audio, audioEnd } = read;
		const wants = wantedModalities(params);
		const displayPath = formatPathRelativeToCwd(file, this.session.cwd);
		const header = [
			`${displayPath} (revision ${revision}), ${seconds(start)} to ${seconds(end)} of ${seconds(read.durationSeconds)}. All times are source times.`,
		];
		if (read.picture) header.push(`Picture: ${read.picture.width}x${read.picture.height}.`);
		header.push(...read.sourceNotes);

		if (!wants.has("frames")) header.push("Frames: not requested.");
		else if (!read.picture) header.push("Frames: none, this file has no video track.");
		else if (frames.length === 0) header.push("Frames: none in this interval. The picture may start later.");
		else {
			const gap = largestFrameGap(frames, start, end);
			header.push(
				`Frames: ${frames.length}, sampled at ${Number(read.plan.fps.toFixed(3))} fps.` +
					(gap ? ` Longest stretch without a new frame: ${seconds(gap.from)} to ${seconds(gap.to)}.` : ""),
			);
			if (read.plan.note) header.push(read.plan.note);
			if (read.droppedFrames > 0) {
				header.push(
					`${read.droppedFrames} frames were left out, spread evenly, to fit the size limit. Read a shorter interval or a smaller size to see them.`,
				);
			}
		}

		if (!wants.has("audio")) header.push("Audio: not requested.");
		else if (!read.hasAudio) header.push("Audio: none, this file has no audio track.");
		else if (audio.length === 0) {
			const interval = `${seconds(start)} to ${seconds(audioEnd)}`;
			header.push(
				read.silent
					? `Audio: ${interval} is silent, so no sound is attached.`
					: `Audio: the video service returned no sound for ${interval}. That does not mean it is silent.`,
			);
		} else {
			header.push(["Audio: " + `${seconds(start)} to ${seconds(audioEnd)}`, ...read.audioNotes].join("; ") + ".");
		}
		if (wants.has("audio") && read.hasAudio && audioEnd < end) {
			header.push(
				`Audio after ${seconds(audioEnd)} was not returned, because one call carries at most ${(audioEnd - start) / 60} minutes. Call again with start_seconds ${audioEnd}.`,
			);
		}

		const content: UserContentBlock[] = [{ type: "text", text: header.join("\n") }];
		const showFrames = (from: number, to: number): void => {
			for (const frame of frames) {
				if (frame.shownAtSeconds < from || frame.shownAtSeconds >= to) continue;
				content.push(
					{ type: "text", text: frame.label },
					{ type: "image", data: frame.data, mimeType: frame.mimeType },
				);
			}
		};
		let shownUntil = Number.NEGATIVE_INFINITY;
		for (const piece of audio) {
			showFrames(shownUntil, piece.endSeconds);
			shownUntil = piece.endSeconds;
			const interval = `${seconds(piece.startSeconds)} to ${seconds(piece.endSeconds)}`;
			content.push(
				{ type: "text", text: `Sound ${interval}` },
				{
					type: "audio",
					data: piece.data,
					mimeType: piece.mimeType,
					durationSeconds: Math.max(MIN_AUDIO_SECONDS, piece.endSeconds - piece.startSeconds),
					source: `${displayPath} ${interval}`,
				},
			);
		}
		showFrames(shownUntil, Number.POSITIVE_INFINITY);

		return {
			content,
			details: {
				path: file,
				startSeconds: start,
				endSeconds: end,
				durationSeconds: read.durationSeconds,
				frameCount: frames.length,
				audioSeconds: audio.length > 0 ? audioEnd - start : 0,
				source: read.source,
				fallback,
			},
		};
	}
}
