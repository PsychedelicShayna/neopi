/**
 * Client for the Video Understanding service that official Codex uses with a ChatGPT login.
 *
 * It takes one upload per file, then returns timestamped frames and sound for any window of it. The interface
 * follows openai/codex rust-v0.180.0: `codex-api/src/files.rs` for the upload and `codex-mcp/src/mcp/mod.rs` for the
 * connector endpoint. OpenAI enables the connector per account and can withdraw it, so callers need a local fallback.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type ApiKey, withAuth } from "@oh-my-pi/pi-ai";
import {
	applyCodexResidencyHeader,
	CODEX_BASE_URL,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
} from "@oh-my-pi/pi-catalog/wire/codex";
import { isRecord, untilAborted, USER_AGENT } from "@oh-my-pi/pi-utils";
import { type AudioPiece, padShortWav } from "./media-read";

const CONNECTOR_ID = "connector_openai_video_tool";
const METADATA_TOOL = "video_understanding.get_metadata";
const VIEW_TOOL = "video_understanding.video_view";
/** Upload limit of codex-rs. */
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const FINALIZE_TIMEOUT_MS = 30_000;
const FINALIZE_DELAY_MS = 250;
const MAX_PAGES = 48;
/** Goes to storage, whose refusals say nothing about access to the service. */
const UPLOAD_STEP = "Uploading the file";

const HOSTED_EXTENSIONS: ReadonlySet<string> = new Set([".mp4", ".m4v", ".webm"]);

/**
 * The hosted route could not serve a read. `unavailable` means this account does not have it at all. `rejected`
 * means the service answered and refused the arguments, which is what an expired upload looks like.
 */
export class HostedVideoError extends Error {
	constructor(
		message: string,
		readonly unavailable = false,
		readonly rejected = false,
	) {
		super(message);
	}
}

class HostedHttpError extends Error {
	constructor(
		readonly step: string,
		readonly status: number,
	) {
		super(`${step} returned HTTP ${status}`);
	}
}

export interface HostedVideo {
	sourceRef: string;
	durationSeconds: number;
	width: number;
	height: number;
	hasAudio: boolean;
}

export interface HostedFrame {
	atSeconds: number;
	data: string;
	mimeType: string;
}

export interface HostedViewRequest {
	start: number;
	end: number;
	modality: "frames" | "audio";
	fps?: number;
	size?: { width: number; height: number };
}

export interface HostedView {
	frames: HostedFrame[];
	audio: AudioPiece[];
}

/** Whether the service accepts this kind of file. */
export function isHostedVideoPath(filePath: string): boolean {
	return HOSTED_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

type JsonRecord = Record<string, unknown>;

function parseRecord(text: string): JsonRecord | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** The JSON-RPC reply in a streamable HTTP body, which is either plain JSON or server-sent events. */
function rpcReply(body: string, contentType: string | null): JsonRecord | undefined {
	if (!contentType?.includes("text/event-stream")) return parseRecord(body);
	const events = body.split("\n").filter(line => line.startsWith("data:"));
	for (const event of events.reverse()) {
		const reply = parseRecord(event.slice("data:".length));
		if (reply && ("result" in reply || "error" in reply)) return reply;
	}
	return undefined;
}

function textBlocks(content: readonly unknown[]): string[] {
	return content.flatMap(block =>
		isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
	);
}

const FRAME_LABEL = /^Frame at (\d+(?:\.\d+)?) seconds/;
const AUDIO_LABEL = /^Audio \[(\d+(?:\.\d+)?)s, (\d+(?:\.\d+)?)s\]/;

/** Pair each media block with the time label in front of it. A block without a readable label is an error. */
export function parseHostedPage(content: readonly unknown[]): HostedView & { nextCursor?: string } {
	const view: HostedView & { nextCursor?: string } = { frames: [], audio: [] };
	const [first] = textBlocks(content);
	const summary = first === undefined ? undefined : parseRecord(first);
	if (!summary) throw new HostedVideoError("The video service sent a page without a summary.");
	if (typeof summary.next_cursor === "string") view.nextCursor = summary.next_cursor;
	let label = "";
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			label = block.text;
			continue;
		}
		if (typeof block.data !== "string" || typeof block.mimeType !== "string") continue;
		const { data, mimeType } = block;
		const frame = FRAME_LABEL.exec(label);
		const audio = AUDIO_LABEL.exec(label);
		if (block.type === "image" && frame) view.frames.push({ atSeconds: Number(frame[1]), data, mimeType });
		else if (block.type === "audio" && audio) {
			view.audio.push({
				startSeconds: Number(audio[1]),
				endSeconds: Number(audio[2]),
				data: mimeType === "audio/wav" ? padShortWav(data) : data,
				mimeType,
			});
		} else throw new HostedVideoError("The video service sent media without a time label.");
		label = "";
	}
	return view;
}

export interface HostedVideoClientOptions {
	apiKey: ApiKey;
	/** Model that receives the media; the upload names it, as Codex does. */
	model: string;
	fetch?: typeof fetch;
}

interface Upload {
	opening: Promise<HostedVideo>;
	/** Of the read that started the upload. */
	signal?: AbortSignal;
	video?: HostedVideo;
}

/** One session's access to the service. Uploads each file revision once and reuses the reference. */
export class HostedVideoClient {
	readonly #options: HostedVideoClientOptions;
	readonly #fetch: typeof fetch;
	readonly #videos = new Map<string, Upload>();

	constructor(options: HostedVideoClientOptions) {
		this.#options = options;
		this.#fetch = options.fetch ?? fetch;
	}

	/** Upload `file` unless this revision is already there, and return its facts. */
	async open(file: string, revision: string, signal?: AbortSignal): Promise<HostedVideo> {
		const key = `${revision}:${file}`;
		for (let known = this.#videos.get(key); known; known = this.#videos.get(key)) {
			try {
				return await untilAborted(signal, known.opening);
			} catch (error) {
				// Another read owned this upload. If that read was only cancelled, this one still needs the file.
				if (signal?.aborted || !known.signal?.aborted) throw error;
				if (this.#videos.get(key) === known) this.#videos.delete(key);
			}
		}
		const upload: Upload = { opening: this.#open(file, signal), signal };
		this.#videos.set(key, upload);
		try {
			upload.video = await upload.opening;
			return upload.video;
		} catch (error) {
			if (this.#videos.get(key) === upload) this.#videos.delete(key);
			throw error;
		}
	}

	/** Whether {@link open} would reuse an upload that is already complete. */
	holds(file: string, revision: string): boolean {
		return this.#videos.get(`${revision}:${file}`)?.video !== undefined;
	}

	async #open(file: string, signal?: AbortSignal): Promise<HostedVideo> {
		const { size } = await fs.stat(file);
		if (size > MAX_UPLOAD_BYTES) throw new HostedVideoError("The file is larger than the 512 MiB upload limit.");
		const uploaded = await this.#authorized(headers => this.#upload(file, size, headers, signal), signal);
		const reply = await this.#call(METADATA_TOOL, { path: uploaded }, signal);
		const facts = isRecord(reply.structuredContent)
			? reply.structuredContent
			: parseRecord(textBlocks(reply.content)[0] ?? "");
		if (
			typeof facts?.source_ref !== "string" ||
			typeof facts.duration_seconds !== "number" ||
			typeof facts.width !== "number" ||
			typeof facts.height !== "number"
		) {
			throw new HostedVideoError("The video service did not describe the uploaded file.");
		}
		return {
			sourceRef: facts.source_ref,
			durationSeconds: facts.duration_seconds,
			width: facts.width,
			height: facts.height,
			hasAudio: facts.has_audio === true,
		};
	}

	/** Drop a reference the service no longer accepts, so the next {@link open} uploads again. */
	forget(video: HostedVideo): void {
		for (const [key, known] of this.#videos) if (known.video === video) this.#videos.delete(key);
	}

	/** Every page of one window. */
	async view(video: HostedVideo, request: HostedViewRequest, signal?: AbortSignal): Promise<HostedView> {
		const args: JsonRecord = {
			source_ref: video.sourceRef,
			start: request.start,
			end: request.end,
			modalities: [request.modality],
			...(request.fps === undefined ? {} : { fps: request.fps }),
			...(request.size ? { resolution: request.size } : {}),
		};
		const view: HostedView = { frames: [], audio: [] };
		let cursor: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const reply = await this.#call(VIEW_TOOL, cursor === undefined ? args : { ...args, cursor }, signal);
			const { frames, audio, nextCursor } = parseHostedPage(reply.content);
			view.frames.push(...frames);
			view.audio.push(...audio);
			if (nextCursor === undefined) return view;
			if (nextCursor === cursor) break;
			cursor = nextCursor;
		}
		throw new HostedVideoError("The video service did not finish the window.");
	}

	async #authorized<T>(run: (headers: Headers) => Promise<T>, signal?: AbortSignal): Promise<T> {
		return withAuth(
			this.#options.apiKey,
			key => {
				const accountId = getCodexAccountId(key);
				if (!accountId) throw new HostedVideoError("The hosted video service needs a ChatGPT login.", true);
				const headers = new Headers({
					Authorization: `Bearer ${key}`,
					[OPENAI_HEADERS.ACCOUNT_ID]: accountId,
					[OPENAI_HEADERS.ORIGINATOR]: OPENAI_HEADER_VALUES.ORIGINATOR_CODEX,
					"User-Agent": USER_AGENT,
					"Content-Type": "application/json",
				});
				applyCodexResidencyHeader(headers, key);
				return run(headers);
			},
			// Only an expired login is worth another credential. A refusal is about this service, not the login.
			{ isAuthError: error => error instanceof HostedHttpError && error.status === 401, signal },
		);
	}

	async #send(
		step: string,
		url: string,
		init: RequestInit,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<Response> {
		const timeout = AbortSignal.timeout(timeoutMs);
		const response = await this.#fetch(url, {
			...init,
			// None of these endpoints redirects, and a redirect would carry the account id or the file elsewhere.
			redirect: "error",
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok) {
			await response.body?.cancel();
			throw new HostedHttpError(step, response.status);
		}
		return response;
	}

	async #upload(file: string, size: number, headers: Headers, signal?: AbortSignal): Promise<JsonRecord> {
		const create = await this.#send(
			"Creating the upload",
			`${CODEX_BASE_URL}/files`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({
					// The service needs the extension only; the local file name stays here.
					file_name: `video${path.extname(file).toLowerCase()}`,
					file_size: size,
					use_case: "codex",
					codex_connector_id: CONNECTOR_ID,
					codex_action_name: METADATA_TOOL,
					codex_model: this.#options.model,
				}),
			},
			REQUEST_TIMEOUT_MS,
			signal,
		);
		const created = parseRecord(await create.text());
		if (
			typeof created?.upload_url !== "string" ||
			!created.upload_url.startsWith("https://") ||
			typeof created.file_id !== "string"
		) {
			throw new HostedVideoError("The upload could not be created.");
		}
		// The upload URL carries its own authorization, so the login must not go with it.
		const uploadHeaders = new Headers({ "x-ms-blob-type": "BlockBlob" });
		if (isRecord(created.upload_headers)) {
			for (const [name, value] of Object.entries(created.upload_headers)) uploadHeaders.set(name, String(value));
		}
		await this.#send(
			UPLOAD_STEP,
			created.upload_url,
			{ method: "PUT", headers: uploadHeaders, body: Bun.file(file) },
			UPLOAD_TIMEOUT_MS,
			signal,
		);
		const deadline = Date.now() + FINALIZE_TIMEOUT_MS;
		for (;;) {
			const finalize = await this.#send(
				"Finishing the upload",
				`${CODEX_BASE_URL}/files/${created.file_id}/uploaded`,
				{ method: "POST", headers, body: "{}" },
				REQUEST_TIMEOUT_MS,
				signal,
			);
			const state = parseRecord(await finalize.text());
			if (state?.status === "success" && typeof state.download_url === "string") {
				return { download_url: state.download_url, file_id: created.file_id };
			}
			if (state?.status !== "retry" || Date.now() > deadline) {
				throw new HostedVideoError("The upload was not accepted.");
			}
			await Bun.sleep(FINALIZE_DELAY_MS);
		}
	}

	async #call(
		tool: string,
		args: JsonRecord,
		signal?: AbortSignal,
	): Promise<{ content: unknown[]; structuredContent?: unknown }> {
		const response = await this.#authorized(headers => {
			headers.set("Accept", "application/json, text/event-stream");
			return this.#send(
				"The video service",
				`${CODEX_BASE_URL}/ps/mcp`,
				{
					method: "POST",
					headers,
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: tool, arguments: args },
					}),
				},
				REQUEST_TIMEOUT_MS,
				signal,
			);
		}, signal);
		const reply = rpcReply(await response.text(), response.headers.get("content-type"));
		if (isRecord(reply?.error)) {
			// Metadata comes first, so once it worked, invalid arguments mean the upload is no longer known.
			if (reply.error.code === -32602 && tool === VIEW_TOOL) {
				throw new HostedVideoError("The video service could not read this window.", false, true);
			}
			// Unknown method or tool: the connector is not offered to this account. Other codes are passing faults.
			if (reply.error.code === -32601 || reply.error.code === -32602) {
				throw new HostedVideoError("This account has no hosted video service.", true);
			}
			throw new HostedVideoError("The video service reported an error.");
		}
		const result = reply?.result;
		if (!isRecord(result) || !Array.isArray(result.content)) {
			throw new HostedVideoError("The video service sent an unreadable reply.");
		}
		if (result.isError === true) {
			const refused = new HostedVideoError("The video service could not read this window.", false, true);
			refused.cause = textBlocks(result.content).join(" ").slice(0, 300);
			throw refused;
		}
		return { content: result.content, structuredContent: result.structuredContent };
	}
}

/** Describe why a hosted read failed. */
export function hostedFailure(error: unknown): { reason: string; unavailable: boolean } {
	if (error instanceof HostedVideoError) return { reason: error.message, unavailable: error.unavailable };
	if (error instanceof HostedHttpError) {
		return {
			reason: `${error.message}.`,
			unavailable: error.step !== UPLOAD_STEP && (error.status === 403 || error.status === 404),
		};
	}
	return { reason: "The video service could not be used.", unavailable: false };
}
