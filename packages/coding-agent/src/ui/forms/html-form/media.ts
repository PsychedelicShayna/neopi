/**
 * Pictures of a form: an inline `<svg>` is ready at once (its markup, sized
 * from its viewBox) and rasterized in the background for terminals; an
 * `<img>` loads from its source (an http(s) or `data:`
 * URL, a `file:` URL, or a path relative to the working directory).
 */
import * as os from "node:os";
import { parseImageMetadata } from "@oh-my-pi/pi-utils";
import * as path from "node:path";
import { signal } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { HtmlForm } from "../../../tools/html-form/parse";
import {
	DEFAULT_FIGURE_CELL,
	type FigureCell,
	type FigureRaster,
	figurePalette,
	prepareSvg,
	rasterizeFigure,
	trackFigureWork,
} from "../../transcript/figures/svg";

/** What became of one picture. */
export type MediaState =
	| { readonly kind: "loading" }
	| {
			readonly kind: "ready";
			readonly blob: string;
			readonly mime: string;
			/** Terminal picture: absent while drawing an SVG, null without usable dimensions. */
			readonly raster?: FigureRaster | null;
	  }
	| { readonly kind: "failed"; readonly message: string };

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** An inline svg as a standalone document: a namespace, and a size from its viewBox when it has none. */
function standaloneSvg(markup: string): string {
	const open = /<svg\b[^>]*>/i.exec(markup)?.[0];
	if (!open) return markup;
	const added: string[] = [];
	if (!/\bxmlns\s*=/i.test(open)) added.push(`xmlns="${SVG_NAMESPACE}"`);
	const box = /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(open);
	if (box && !/\swidth\s*=/i.test(open) && !/\sheight\s*=/i.test(open))
		added.push(`width="${box[1]}"`, `height="${box[2]}"`);
	return added.length > 0 ? markup.replace(/<svg\b/i, `<svg ${added.join(" ")}`) : markup;
}

const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

async function readSource(src: string, cwd: string): Promise<Uint8Array> {
	if (/^data:/i.test(src)) return decodeDataUri(src);
	if (/^https?:\/\//i.test(src)) {
		const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
		const response = await fetch(src, { signal });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		const declared = Number(response.headers.get("content-length") ?? 0);
		if (declared > MAX_MEDIA_BYTES) throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
		return new Uint8Array(await response.arrayBuffer());
	}
	const handle = Bun.file(mediaPath(src, cwd));
	if (handle.size > MAX_MEDIA_BYTES) throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
	return new Uint8Array(await handle.arrayBuffer());
}

/** The local file `src` names: a `file:` URL, or a path (`~/`-relative, absolute, or relative to `cwd`). */
function mediaPath(src: string, cwd: string): string {
	if (/^file:/i.test(src)) return Bun.fileURLToPath(src);
	if (src === "~" || src.startsWith("~/")) return path.join(os.homedir(), src.slice(1));
	return path.resolve(cwd, src);
}

/** The payload of a `data:` URI; base64 when marked so, else percent-encoded text. */
function decodeDataUri(uri: string): Uint8Array {
	const comma = uri.indexOf(",");
	if (comma === -1) throw new Error("malformed data: URI");
	const header = uri.slice(5, comma);
	const payload = uri.slice(comma + 1);
	if (/;base64$/i.test(header)) return Uint8Array.fromBase64(payload.replace(/\s+/g, ""));
	return new TextEncoder().encode(decodeURIComponent(payload));
}

/** How svg rasters are drawn for the terminal. */
export interface FormMediaOptions {
	/** The terminal cell in device pixels (the default figure cell when unknown). */
	readonly cell?: FigureCell;
	/** Most rows a picture may take. */
	readonly maxRows?: number;
}

/** The pictures of `form` by content key (`c<section>.<block>`), loading in the background. */
export function formMedia(form: HtmlForm, cwd: string, options: FormMediaOptions = {}) {
	const states = signal<ReadonlyMap<string, MediaState>>(new Map());
	const set = (key: string, state: MediaState): void => {
		const next = new Map(states.peek());
		next.set(key, state);
		states.set(next);
	};
	let cell = options.cell ?? DEFAULT_FIGURE_CELL;
	const drawings = new Map<string, string>();
	const drawing = (key: string, markup: string) => {
		drawings.set(key, markup);
		const size = cell;
		const svg = standaloneSvg(markup);
		const ready = {
			kind: "ready",
			blob: registerBlob(new TextEncoder().encode(svg), "image/svg+xml"),
			mime: "image/svg+xml",
		} as const;
		set(key, ready);
		void trackFigureWork(
			rasterizeFigure(prepareSvg(svg, figurePalette(currentTheme())), size, options.maxRows).then(
				raster => {
					if (cell === size) set(key, { ...ready, raster });
				},
				() => {
					if (cell === size) set(key, { ...ready, raster: null });
				},
			),
		);
	};
	const load = async (key: string, src: string) => {
		try {
			const bytes = await readSource(src, cwd);
			if (bytes.byteLength > MAX_MEDIA_BYTES) throw new Error(`larger than ${MAX_MEDIA_BYTES >> 20} MiB`);
			const raster = parseImageMetadata(bytes);
			if (raster) {
				const blob = registerBlob(bytes, raster.mimeType);
				set(key, {
					kind: "ready",
					blob,
					mime: raster.mimeType,
					raster: raster.width && raster.height ? { blob, w: raster.width, h: raster.height } : null,
				});
			} else if (/<svg[\s>]/i.test(new TextDecoder().decode(bytes.subarray(0, 4096)))) {
				drawing(key, new TextDecoder().decode(bytes));
			} else throw new Error("not a PNG, JPEG, GIF, WebP or SVG image");
		} catch (error) {
			set(key, { kind: "failed", message: error instanceof Error ? error.message : String(error) });
		}
	};
	form.sections.forEach((section, s) => {
		section.blocks.forEach((block, b) => {
			const key = `c${s}.${b}`;
			if (block.kind === "svg") drawing(key, block.markup);
			else if (block.kind === "image") {
				set(key, { kind: "loading" });
				void load(key, block.src);
			}
		});
	});
	return Object.assign(states, {
		setCell(next: FigureCell = DEFAULT_FIGURE_CELL) {
			if (next.w === cell.w && next.h === cell.h) return;
			cell = next;
			for (const [key, markup] of drawings) drawing(key, markup);
		},
	});
}
