import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import {
	hostedFailure,
	HostedVideoClient,
	HostedVideoError,
	parseHostedPage,
} from "@oh-my-pi/pi-coding-agent/utils/hosted-video";

const claims = Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" } }),
).toString("base64url");
const LOGIN = `e30.${claims}.sig`;
const UPLOAD_URL = "https://blob.example.test/upload?sig=1";

interface Seen {
	url: string;
	method: string;
	headers: Headers;
	body: string;
}

function rpcResult(result: unknown): Response {
	return Response.json({ jsonrpc: "2.0", id: 1, result });
}

const FACTS = { duration_seconds: 40, width: 640, height: 360, has_audio: true, source_ref: "sediment://file_1" };

function page(summary: Record<string, unknown>, ...blocks: unknown[]): Response {
	return rpcResult({ content: [{ type: "text", text: JSON.stringify(summary) }, ...blocks] });
}

describe("HostedVideoClient", () => {
	let dir: TempDir;
	let file: string;
	let seen: Seen[];
	let storageStatus: number;

	beforeEach(async () => {
		dir = await TempDir.create("@hosted-video-test-");
		file = dir.join("Private name.mp4");
		await Bun.write(file, "video bytes");
		seen = [];
		storageStatus = 201;
	});
	afterEach(() => dir.remove());

	function client(onTool: (name: string, args: Record<string, unknown>) => Response): HostedVideoClient {
		const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const url = String(input);
			const body = init?.body instanceof Blob ? await init.body.text() : String(init?.body ?? "");
			seen.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers), body });
			if (url.endsWith("/files")) return Response.json({ file_id: "file_1", upload_url: UPLOAD_URL });
			if (url === UPLOAD_URL) return new Response(null, { status: storageStatus });
			if (url.endsWith("/uploaded")) {
				return Response.json({ status: "success", download_url: "https://blob.example.test/download" });
			}
			const { params } = JSON.parse(body);
			return onTool(params.name, params.arguments);
		};
		return new HostedVideoClient({
			apiKey: LOGIN,
			model: "gpt-6.3-astra",
			fetch: Object.assign(fakeFetch, { preconnect: fetch.preconnect }),
		});
	}

	it("uploads a revision once, without the file name or the login leaving where they belong", async () => {
		const hosted = client(() => rpcResult({ content: [], structuredContent: FACTS }));
		const video = await hosted.open(file, "rev1");
		expect(video).toEqual({
			sourceRef: "sediment://file_1",
			durationSeconds: 40,
			width: 640,
			height: 360,
			hasAudio: true,
		});
		expect(await hosted.open(file, "rev1")).toBe(video);

		const [create, put] = seen;
		expect(seen.filter(call => call.url === UPLOAD_URL)).toHaveLength(1);
		expect(create!.body).not.toContain("Private name");
		expect(create!.headers.get("chatgpt-account-id")).toBe("acct_test");
		expect(put!.body).toBe("video bytes");
		expect(put!.headers.has("authorization")).toBe(false);

		await hosted.open(file, "rev2");
		expect(seen.filter(call => call.url === UPLOAD_URL)).toHaveLength(2);
	});

	it("shares one upload between parallel reads, and survives the first one being cancelled", async () => {
		const first = new AbortController();
		let block = true;
		const hosted = client(() => {
			if (block) {
				block = false;
				first.abort("changed my mind");
				throw first.signal.reason;
			}
			return rpcResult({ content: [], structuredContent: FACTS });
		});
		const cancelled = hosted.open(file, "rev1", first.signal).catch(error => error);
		const [second, third] = await Promise.all([hosted.open(file, "rev1"), hosted.open(file, "rev1")]);
		expect(await cancelled).toBe("changed my mind");
		expect(second).toBe(third);
		expect(hosted.holds(file, "rev1")).toBe(true);
		expect(seen.filter(call => call.url === UPLOAD_URL)).toHaveLength(2);
	});

	it("follows cursors and keeps every page's media", async () => {
		const cursors: unknown[] = [];
		const hosted = client((name, args) => {
			if (name.endsWith("get_metadata")) return rpcResult({ content: [], structuredContent: FACTS });
			cursors.push(args.cursor);
			const at = args.cursor === undefined ? 0 : 1;
			return page(
				{ next_cursor: at === 0 ? "next" : null },
				{ type: "text", text: `Frame at ${at}.000000000 seconds.` },
				{ type: "image", mimeType: "image/png", data: `frame${at}` },
			);
		});
		const video = await hosted.open(file, "rev1");
		const view = await hosted.view(video, { start: 0, end: 2, modality: "frames", fps: 1 });
		expect(cursors).toEqual([undefined, "next"]);
		expect(view.frames.map(frame => [frame.atSeconds, frame.data])).toEqual([
			[0, "frame0"],
			[1, "frame1"],
		]);
	});

	it("tells a missing service from a failed read", async () => {
		const missing = client(() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "no" } }));
		expect(hostedFailure(await missing.open(file, "r").catch(error => error)).unavailable).toBe(true);
		const refused = client(() => new Response("no", { status: 403 }));
		expect(hostedFailure(await refused.open(file, "r").catch(error => error)).unavailable).toBe(true);
		const failed = client(() => rpcResult({ isError: true, content: [{ type: "text", text: "bad" }] }));
		expect(hostedFailure(await failed.open(file, "r").catch(error => error)).unavailable).toBe(false);
		const busy = client(() => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "no" } }));
		expect(hostedFailure(await busy.open(file, "r").catch(error => error)).unavailable).toBe(false);
	});

	it("keeps the service on when storage or one view refuses", async () => {
		const stale = client(name =>
			name.endsWith("get_metadata")
				? rpcResult({ content: [], structuredContent: FACTS })
				: Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "no" } }),
		);
		const video = await stale.open(file, "r");
		const refused = await stale.view(video, { start: 0, end: 1, modality: "audio" }).catch(error => error);
		expect(refused).toMatchObject({ unavailable: false, rejected: true });

		storageStatus = 403;
		const blocked = client(() => rpcResult({ content: [] }));
		expect(hostedFailure(await blocked.open(file, "r").catch(error => error)).unavailable).toBe(false);
	});

	it("does not call the service without a ChatGPT login", async () => {
		const hosted = new HostedVideoClient({ apiKey: "sk-api-key", model: "gpt-6.3-astra" });
		expect(hostedFailure(await hosted.open(file, "r").catch(error => error)).unavailable).toBe(true);
		expect(path.extname(file)).toBe(".mp4");
	});
});

describe("parseHostedPage", () => {
	it("refuses media it cannot place in time", () => {
		const content = [
			{ type: "text", text: JSON.stringify({ next_cursor: null }) },
			{ type: "text", text: "Somewhere in the video" },
			{ type: "image", mimeType: "image/png", data: "x" },
		];
		expect(() => parseHostedPage(content)).toThrow(HostedVideoError);
	});

	it("lengthens a sound piece the model would refuse", () => {
		const wav = Buffer.alloc(44 + 480);
		wav.write("RIFF", 0, "latin1");
		wav.write("WAVEfmt ", 8, "latin1");
		wav.write("data", 36, "latin1");
		const { audio } = parseHostedPage([
			{ type: "text", text: "{}" },
			{ type: "text", text: "Audio [10.000s, 10.010s]" },
			{ type: "audio", mimeType: "audio/wav", data: wav.toString("base64") },
		]);
		expect(audio[0]).toMatchObject({ startSeconds: 10, endSeconds: 10.01 });
		expect(Buffer.from(audio[0]!.data, "base64").length).toBe(44 + 4800);
	});
});
