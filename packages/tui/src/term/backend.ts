/**
 * The terminal backend: an in-process TSP renderer.
 *
 * Each frame paints the surface's regions with the kind painters and hands
 * the writer a {@link FramePlan}: settled `main` blocks retire into terminal
 * history exactly once, in order (only when the live tail no longer fits; a
 * streaming block's stable head may go ahead of it), the rest of `main` plus
 * `dock` form the mutable viewport, and `layer` nodes composite over it (or
 * take the alternate screen when fullscreen). A live tail taller than the
 * room is allocated: every unsettled block keeps a row, the newest take the
 * rest, a summary row stands for what does not fit. Replays (a lost display,
 * a block inserted above history, a streaming head whose history rows no
 * longer match) rewrite the ledger under a fresh id; {@link TermBackend.flush}
 * writes everything into history at shutdown. The protocol, its invariants and
 * how they map here: docs/tui-core-renderer.md.
 *
 * Input becomes the same events a Tern terminal sends: keys first offer
 * themselves to `onKey` handlers from the focused node up, then to the
 * focused kind's widget (an editor turns them into `edit` events); clicks
 * resolve through the last frame's hit regions.
 */
import type { FramePlan, InputEvent, MouseEvent, TerminalCapabilities, TerminalDriver } from "../driver/contract";
import { DEFAULT_CELL } from "../driver/images/fit";
import { KITTY_PLACEHOLDER } from "../driver/images/kitty";
import { hasImageEscape } from "../driver/output/ansi";
import { bubbleEvent, bubbleKey, bubblePaste, keypathOf, pathTo } from "../dispatch";
import type { KeyEvent } from "../events";
import type { UiNode } from "../node";
import {
	type Accessor,
	batch,
	computed,
	createRoot,
	effect,
	type Reactive,
	read,
	type Signal,
	signal,
	untrack,
} from "../reactive";
import { isSettled, type Surface } from "../surface";
import { measureSideDock } from "../side-dock";
import type { Theme } from "../theme/contract";
import { padTo, sliceColumns, truncate, visibleWidth } from "../text/width";
import {
	type Block,
	type Cell,
	type Hit,
	type PaintEnvironment,
	type PaintImages,
	paintNode,
	releasePaintCache,
	type PointerHover,
} from "./paint";
import { type WidgetContext, widgetContext, widgetFor } from "./widgets";
import "./painters";

/** Options of a {@link TermBackend}. */
/** Tick of a block drawing smooth motion (a shimmer sweep), ms: 30 Hz. */
const SMOOTH_TICK_MS = 1000 / 30;

export interface TermBackendOptions {
	readonly surface: Surface;
	readonly driver: TerminalDriver;
	readonly theme: Accessor<Theme>;
	/**
	 * Blank rows between two consecutive non-empty `main` blocks (the
	 * transcript's separator; compact runs pack with 0). Default 1.
	 */
	readonly separator?: (above: UiNode, below: UiNode) => number;
	/** Keys nothing on the focus path consumed (global shortcuts). Return true when handled. */
	readonly onKey?: (key: KeyEvent) => boolean;
	/** Sees every decoded input event before routing; true consumes it. */
	readonly intercept?: (event: InputEvent) => boolean;
	/** Whether this key starts a timed gesture in the effective input owner. */
	readonly readsDoublePress?: (key: KeyEvent) => boolean;
	/** Shortest gap between frames, ms (a frame-rate cap; may change at runtime). Default 16. */
	readonly frameInterval?: Reactive<number>;
	/** Force OSC 8 hyperlinks on or off; undefined follows the terminal's capability. */
	readonly hyperlinks?: Accessor<boolean | undefined>;
	/** Allow OSC 66 sized text (Markdown H1) where the terminal draws it. Default: never. */
	readonly textSizing?: Accessor<boolean>;
	/**
	 * The terminal clock painters read (tests script it). Default: the wall
	 * clock, advanced on every animation tick.
	 */
	readonly clock?: Accessor<number>;
	/** Animation tick for terminal-clocked kinds, ms. Default 80. */
	readonly tickInterval?: number;
	/**
	 * Inline images painters draw (the process driver's `TerminalImages`).
	 * Absent: `image` nodes show their text fallback. The frame loop settles
	 * the budget through `driver.images`.
	 */
	readonly images?: PaintImages;
}

/** A history batch offered to the driver until it acknowledges the id. */
interface PendingBatch {
	readonly id: number;
	readonly rows: readonly string[];
	/** Live main nodes the batch writes whole (committed on acknowledgement). */
	readonly nodes: readonly UiNode[];
	/** The batch replaces history: the committed ledger, then whatever retired with it. */
	readonly replay: boolean;
	/** A streaming node's stable head moved into history: its emitted rows after this batch. */
	readonly head?: { readonly node: UiNode; readonly rows: readonly string[]; readonly count: number };
	/** The last non-empty block whose rows this batch writes. */
	readonly last: UiNode | undefined;
	/** Columns the rows were painted at: a batch still unwritten at another width is prepared again. */
	readonly width: number;
}

/**
 * The rows of a live node already in terminal history (a streaming head, a
 * settled block retired row by row): the first `count` of `rows`, painted at
 * `width`. Each frame checks the node still paints exactly those rows first;
 * a node that changed them anyway (a stable head that was not) replays
 * history. At another width the rows cannot match: the prefix is mapped by
 * its words instead ({@link remapEmitted}), and history keeps its old width.
 * The separator above the node went with the first write, even with no row.
 */
interface Emitted {
	readonly rows: readonly string[];
	readonly count: number;
	readonly width: number;
	/** The last block found to start with them. */
	verified: Block | undefined;
	/** At another width (a resize the driver does not replay, or not yet): the rows holding them there. */
	mapped?: { readonly width: number; readonly block: Block; readonly count: number };
}

/**
 * The inline viewport's place on screen at a size, as far as the backend can tell: `below` history
 * rows were written since the screen was last cleared or resized, and once those plus the viewport
 * reached the screen's height the viewport sits at its bottom (`bottom`), holding `rows` rows.
 */
interface Pin {
	readonly width: number;
	readonly split?: boolean;
	readonly height: number;
	readonly below: number;
	readonly bottom: boolean;
	readonly rows: number;
}

interface Placed {
	readonly block: Block;
	/** Viewport row of the block's first row. */
	readonly top: number;
	/** Viewport column of the block's first column. */
	readonly left: number;
}

/**
 * The paint seam over a driver's image store: its rows, measured in the
 * terminal's reported cell size (a default until the terminal reports one).
 */
export function driverImages(images: Pick<PaintImages, "rows">, capabilities: () => TerminalCapabilities): PaintImages {
	return {
		rows: (source, request) => images.rows(source, request),
		cell: () => capabilities().cell ?? DEFAULT_CELL,
		supported: () => capabilities().images !== null,
	};
}

const FULLSCREEN_KINDS: ReadonlySet<string> = new Set(["picker", "prefs"]);

function isFullscreen(node: UiNode): boolean {
	if (FULLSCREEN_KINDS.has(node.kind)) return true;
	return node.kind === "overlay" && (node.props() as { size?: string }).size === "full";
}

/**
 * Columns a non-fullscreen overlay takes: its `size` fraction of the screen,
 * or the terminal-only `term.width` (`"full"`, or a cell count) for sheets
 * whose terminal look spans the screen while Tern sizes them itself.
 */
function overlayWidth(node: UiNode, columns: number): number {
	const props = node.props() as { size?: "sm" | "md" | "lg"; term?: { width?: unknown } };
	const fixed = props.term?.width;
	if (fixed === "full") return columns;
	if (typeof fixed === "number") return Math.max(1, Math.min(columns, Math.floor(fixed)));
	const size = props.size ?? "md";
	const fraction = size === "sm" ? 0.5 : size === "lg" ? 0.9 : 0.7;
	return Math.max(1, Math.min(columns, Math.round(columns * fraction)));
}

/**
 * The screen edge a layer node holds to (`top`, `bottom`, else centered): its
 * `anchor`, or the terminal-only `term.anchor` for sheets whose terminal look
 * sits elsewhere than Tern puts them.
 */
function layerAnchor(node: UiNode): string {
	const props = node.props() as { anchor?: unknown; term?: { anchor?: unknown } };
	if (typeof props.term?.anchor === "string") return props.term.anchor;
	return typeof props.anchor === "string" ? props.anchor : "center";
}

/** Overlay `block` onto `rows` at (`top`, `left`), cutting the rows underneath. */
function composite(rows: string[], block: Block, top: number, left: number, width: number, overlayWidth: number): void {
	for (let i = 0; i < block.rows.length; i++) {
		const target = top + i;
		if (target < 0 || target >= rows.length) continue;
		const base = rows[target] ?? "";
		const cell = block.rows[i]!;
		const full = left === 0 && overlayWidth === width;
		if (full && (cell.includes(KITTY_PLACEHOLDER) || hasImageEscape(cell))) {
			// Preserve placement bytes; only stale placeholder grids need clipping after a resize.
			rows[target] = visibleWidth(cell) > width ? sliceColumns(cell, 0, width) : cell;
			continue;
		}
		if (hasImageEscape(base) || (full && base.includes(KITTY_PLACEHOLDER))) {
			if (full) rows[target] = padTo(cell, width);
			continue;
		}
		const span = Math.min(visibleWidth(cell), overlayWidth);
		const end = left + span;
		const before = left ? padTo(base, left) : "";
		const after = end < width && base ? sliceColumns(base, end, width) : "";
		rows[target] = `${before}\x1b[0m${padTo(cell, span)}\x1b[0m${padTo(after, width - end)}`;
	}
}

/** Whether `batch` (never written) still writes the blocks right after the commit frontier `start`, in order. */
function heads(batch: PendingBatch, main: readonly UiNode[], start: number): boolean {
	for (let k = 0; k < batch.nodes.length; k++) if (main[start + k] !== batch.nodes[k]) return false;
	return !batch.head || main[start + batch.nodes.length] === batch.head.node;
}

/** Whether `rows` start with the `count` rows of `emitted` in history. */
function startsWith(rows: readonly string[], emitted: readonly string[], count: number): boolean {
	if (rows !== emitted) {
		for (let i = 0, n = Math.min(count, rows.length); i < n; i++) if (rows[i] !== emitted[i]) return false;
	}
	// The one row a head may take back: the separator after its stable blocks, once its tail draws nothing
	// (a reference definition).
	return rows.length >= count || (rows.length === count - 1 && Bun.stripANSI(emitted[count - 1]!).trim() === "");
}

/** The letters and digits of `row` (borders, bullets, padding and wrapping are not content). */
function content(row: string): string {
	return Bun.stripANSI(row).replace(NOT_CONTENT, "");
}

const NOT_CONTENT = /[^\p{L}\p{N}]+/gu;

/**
 * Rows of `rows` (a block painted at a new width) that hold the `count` rows of `emitted` in history
 * (painted at the width they were written at), compared by their letters and digits, so a word or a
 * URL the old width broke across rows still matches. `exact`: the rows end where history does; else
 * the last row holds content on both sides (a cut inside a paragraph) and stays live, repeating its
 * history part once.
 */
function remapEmitted(
	rows: readonly string[],
	emitted: readonly string[],
	count: number,
): { readonly count: number; readonly exact: boolean } {
	let history = "";
	for (let i = 0; i < count; i++) history += content(emitted[i]!);
	let matched = 0;
	let mapped = 0;
	for (let row = 0; row < rows.length && matched < history.length; row++) {
		const own = content(rows[row]!);
		if (!history.startsWith(own, matched)) break;
		matched += own.length;
		mapped = row + 1;
	}
	// Content-free rows that ended the old prefix (a separator, a border) went with it.
	let trailing = 0;
	while (trailing < count && content(emitted[count - 1 - trailing]!) === "") trailing++;
	while (trailing > 0 && mapped < rows.length && content(rows[mapped]!) === "") {
		mapped++;
		trailing--;
	}
	return { count: mapped, exact: matched === history.length };
}

/** The first index of ascending `values` holding at least `value`. */
function lowerBound(values: readonly number[], value: number): number {
	let lo = 0;
	let hi = values.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (values[mid]! < value) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

/** See the module docs. */
export class TermBackend {
	readonly #surface: Surface;
	readonly #driver: TerminalDriver;
	readonly #options: TermBackendOptions;
	readonly #env: PaintEnvironment;
	readonly #splitEnv: PaintEnvironment;
	#splitPaint = false;
	#reflow = false;
	#held: readonly string[] = [];
	#nextHeld: readonly string[] = [];
	readonly #clock: Signal<number> = signal(Date.now());
	readonly #reduceMotion: Signal<boolean> = signal(false);
	/** The hit under the pointer, from the last mouse report. */
	readonly #hover: Signal<PointerHover | null> = signal<PointerHover | null>(null);
	readonly #hyperlinks: Signal<boolean>;
	readonly #textSizing: Signal<boolean>;
	readonly #viewportRows: Signal<number>;
	/**
	 * A painter read the clock since the last frame. Cleared after each frame, not before: a
	 * cached block repaints the moment what it read changes, which may be between frames (an
	 * intro starting), and the frame after must still keep the clock ticking.
	 */
	#animated = false;
	/** A block drawn this frame asked for smooth motion: the next tick comes at 30 Hz. */
	#smooth = false;
	#tick: Timer | undefined;
	#frame: Timer | undefined;
	#lastFrame = 0;
	#inputDue: number | undefined;
	#adaptiveDue = 0;
	/** Main nodes whose rows are in terminal history: always a prefix of `main` (the commit frontier). */
	#committed = new Set<UiNode>();
	/** The `main` list the frontier was last checked against. */
	#frontierChecked: readonly UiNode[] | undefined;
	#pending: PendingBatch | undefined;
	/** The last non-empty main block with rows in history (what the first live block is separated from). */
	#historyTail: UiNode | undefined;
	/** Rows of live main nodes already moved into history (streaming heads), not repainted in the viewport. */
	readonly #emitted = new Map<UiNode, Emitted>();
	/** The next frame is the shutdown flush (see {@link flush}). */
	#flushing = false;
	/**
	 * Where the inline viewport stands on screen since the last reset (a replay or a resize; a
	 * fullscreen frame leaves the normal screen as it was): see {@link Pin}. `#nextPin` is what the frame being presented makes of it.
	 */
	#pin: Pin | undefined;
	/** Blocks the retirement in the frame being composed moves into history (separators may ask). */
	readonly #retiring = new Set<UiNode>();
	#nextPin: Pin | undefined;
	#nextHistoryId = 1;
	#hits: { readonly hit: Hit; readonly top: number; readonly left: number }[] = [];
	/** Layer stack these hits were painted for; queued reports cannot click through a newly opened modal. */
	#hitLayer: readonly UiNode[] | undefined;
	/** The driver lost history: the next frame replays the committed ledger. */
	#replay = false;
	/** Indices of the unsettled `main` nodes, ascending (recomputed when `main` or a settle mark changes). */
	readonly #unsettled: Accessor<readonly number[]>;
	#unsubscribe: (() => void)[] = [];
	/** Disposes the watcher of the last frame's reactive reads. */
	#disposeWatch: (() => void) | undefined;
	#running = false;

	constructor(options: TermBackendOptions) {
		this.#surface = options.surface;
		this.#driver = options.driver;
		this.#options = options;
		this.#hyperlinks = signal(options.driver.capabilities.hyperlinks);
		const terminalHyperlinks = this.#hyperlinks;
		const hyperlinks: Accessor<boolean> = options.hyperlinks
			? () => options.hyperlinks!() ?? terminalHyperlinks()
			: terminalHyperlinks;
		this.#unsettled = createRoot(() =>
			computed(() => {
				const main = options.surface.main();
				const out: number[] = [];
				for (let i = 0; i < main.length; i++) if (!isSettled(main[i]!)) out.push(i);
				return out;
			}),
		);
		this.#viewportRows = signal(options.driver.rows);
		this.#textSizing = signal(options.driver.capabilities.textSizing);
		const terminalTextSizing = this.#textSizing;
		const allowTextSizing = options.textSizing;
		this.#env = {
			theme: options.theme,
			viewportRows: this.#viewportRows,
			clock: smooth => {
				this.#animated = true;
				if (smooth) this.#smooth = true;
				return (options.clock ?? this.#clock)();
			},
			focus: options.surface.focused,
			reduceMotion: this.#reduceMotion,
			hover: this.#hover,
			hyperlinks,
			...(allowTextSizing ? { textSizing: () => allowTextSizing() && terminalTextSizing() } : {}),
			...(options.images ? { images: options.images } : {}),
		};
		const images = options.images;
		this.#splitEnv = images ? { ...this.#env, images: {
			textOnly: true, rows: (source, request) => images.rows(source, request), cell: () => images.cell(),
		} } : this.#env;
	}

	/** Start rendering and routing input on a started driver (the host owns the driver's lifecycle). */
	start(): void {
		if (this.#running) return;
		this.#running = true;
		this.#viewportRows.set(this.#driver.rows);
		// Restarted (after a suspend): what the terminal holds is unknown, history is written again.
		if (this.#committed.size > 0 || this.#emitted.size > 0) this.#requestReplay();
		this.#unsubscribe.push(
			this.#driver.onInput(event => {
				this.#prioritizeInput(event);
				if (!this.#options.intercept?.(event)) this.#onInput(event);
				else if (event.type === "mouse") this.clearHover();
			}),
			this.#driver.onResize(() => {
				this.#viewportRows.set(this.#driver.rows);
				this.requestRender();
			}),
			this.#driver.onCapabilities(capabilities => {
				this.#hyperlinks.set(capabilities.hyperlinks);
				this.#textSizing.set(capabilities.textSizing);
				this.requestRender();
			}),
			this.#driver.onReplay(() => {
				// A batch still unwritten (a replay included) is prepared again for the new display.
				this.#replay = true;
				this.#reflow = false;
				this.#pending = undefined;
				this.requestRender();
			}),
		);
		this.renderNow();
	}

	/** Stop rendering and routing input; the driver stays as it is. */
	stop(): void {
		if (!this.#running) return;
		this.#running = false;
		clearTimeout(this.#frame);
		clearTimeout(this.#tick);
		this.#frame = undefined;
		this.#inputDue = undefined;
		this.#tick = undefined;
		for (const off of this.#unsubscribe.splice(0)) off();
		this.#disposeWatch?.();
		this.#disposeWatch = undefined;
	}

	/**
	 * Graceful shutdown: one last frame writes the whole transcript into
	 * terminal history (every live `main` block as it is now, settled or not,
	 * after the ledger a pending replay still owes) and keeps the dock as the
	 * viewport. A driver that cannot write inline yet (mid-resize) writes it
	 * when it stops. Call it last, right before {@link stop}.
	 */
	flush(): void {
		if (!this.#running) return;
		// An unwritten batch was never written: the flush batch takes its rows (a replay stays owed).
		this.#pending = undefined;
		this.#flushing = true;
		try {
			this.renderNow();
		} finally {
			this.#flushing = false;
		}
	}

	/** Whether `node` has rows in terminal history (retired whole, or a streaming head), or a batch writing them. */
	retired(node: UiNode): boolean {
		if (this.#committed.has(node) || this.#emitted.has(node) || this.#retiring.has(node)) return true;
		const pending = this.#pending;
		return pending !== undefined && (pending.head?.node === node || pending.nodes.includes(node));
	}

	/** Bring a queued idle paint forward. Hold only the first frame of a timed gesture. */
	#prioritizeInput(event: InputEvent): void {
		const wheel = event.type === "mouse" && event.mouse.button.startsWith("wheel-");
		if (!wheel && event.type !== "paste" && (event.type !== "key" || event.key.kind === "release")) return;
		const grace = event.type === "key" && (this.#options.readsDoublePress?.(event.key) ?? event.key.id === "ctrl+c");
		const due = Math.max(this.#lastFrame + 1000 / 60, grace ? performance.now() + 1000 / 30 : 0);
		if (this.#inputDue === due) return;
		this.#inputDue = due;
		clearTimeout(this.#frame);
		this.#frame = undefined;
		this.requestRender();
	}

	/** Schedule a frame (coalesced, at most one per frame interval). */
	requestRender(): void {
		if (!this.#running || this.#frame || this.#driver.frameDeferred) return;
		const due = this.#inputDue ?? this.#lastFrame + untrack(() => read(this.#options.frameInterval ?? 16));
		const wait = Math.max(0, Math.max(due, this.#adaptiveDue) - performance.now());
		this.#frame = setTimeout(() => {
			this.#frame = undefined;
			this.renderNow();
		}, wait);
	}

	/** Paint and present a frame now. */
	renderNow(): void {
		if (!this.#running) return;
		clearTimeout(this.#frame);
		this.#frame = undefined;
		this.#lastFrame = performance.now();
		let plan = this.#composeWatched();
		// An image budget change after painting means the rows it painted are stale.
		for (let pass = 0; pass < 3 && this.#driver.images?.settle(); pass++) plan = this.#composeWatched();
		const written = this.#driver.present(plan);
		if (this.#driver.frameDeferred) return;
		this.#inputDue = undefined;
		// Leave as much time for input as the last paint cost, capped for a one-off stall.
		this.#adaptiveDue = this.#lastFrame + Math.min(200, 2 * (performance.now() - this.#lastFrame));
		// A frame whose history the driver did not write was not drawn inline either: the screen is as it was.
		if (!plan.fullscreen && (!plan.history || written === plan.history.id)) {
			this.#pin = this.#nextPin;
			this.#held = this.#nextHeld;
			this.#reflow = false;
		}
		const pending = this.#pending;
		if (pending && written === pending.id) {
			for (const node of pending.nodes) {
				this.#committed.add(node);
				this.#emitted.delete(node);
			}
			const head = pending.head;
			if (head) {
				this.#emitted.set(head.node, {
					rows: head.rows,
					count: head.count,
					width: pending.width,
					verified: undefined,
				});
			}
			if (pending.replay || pending.last) this.#historyTail = pending.last;
			this.#pending = undefined;
			this.#frontierChecked = undefined;
			if (pending.replay) this.#replay = false;
			// What became eligible while the batch waited retires in the next frame.
			this.requestRender();
		}
		if (this.#animated) this.#scheduleTick(this.#smooth);
		this.#animated = false;
		this.#smooth = false;
	}

	/**
	 * Compose while recording every reactive read (regions, focus, painted
	 * blocks, options): the first change to any of them schedules the next
	 * frame. Each frame replaces the previous frame's watcher.
	 */
	#composeWatched(): FramePlan {
		this.#disposeWatch?.();
		let plan: FramePlan | undefined;
		createRoot(dispose => {
			this.#disposeWatch = dispose;
			effect(() => {
				if (plan) untrack(() => this.requestRender());
				else plan = this.#compose();
			});
		});
		return plan!;
	}

	#scheduleTick(smooth: boolean): void {
		if (this.#tick || this.#options.clock) return;
		this.#tick = setTimeout(
			() => {
				this.#tick = undefined;
				this.#clock.set(Date.now());
				this.requestRender();
			},
			smooth ? SMOOTH_TICK_MS : (this.#options.tickInterval ?? 80),
		);
	}

	#paint(node: UiNode, width: number, height?: number): Block {
		return paintNode(this.#splitPaint ? this.#splitEnv : this.#env, node, width, height);
	}

	/** History must be written again: the next frame prepares a replay (a batch not yet written is dropped). */
	#requestReplay(): void {
		this.#replay = true;
		this.#pending = undefined;
	}

	/**
	 * Committed blocks are a prefix of `main`. A block inserted above committed ones (or a reorder)
	 * breaks that: those become live again and history is replayed, so each is written once, in order.
	 */
	#checkFrontier(main: readonly UiNode[], start: number): void {
		if (main === this.#frontierChecked) return;
		this.#frontierChecked = main;
		let stray = false;
		for (let i = start; i < main.length; i++) if (this.#committed.delete(main[i]!)) stray = true;
		// History holds them in the order they were committed (the set's order).
		let i = 0;
		for (const node of this.#committed) if (main[i++] !== node) stray = true;
		if (stray) this.#requestReplay();
	}

	/**
	 * A streaming head must still paint the rows it put in history first. Another width (a resize
	 * without replay) or a stable head that changed after all means history does not hold what the
	 * viewport continues: it is replayed.
	 */
	#checkEmitted(main: readonly UiNode[], start: number, width: number, rowWise: boolean): void {
		for (const [node, emitted] of this.#emitted) {
			// Its rows in history follow the committed ones: anything else (removed, or a block inserted
			// above it) puts history out of order.
			if (main[start] !== node) {
				this.#requestReplay();
				return;
			}
			const block = this.#paint(node, width);
			if (block === emitted.verified) continue;
			if (emitted.width !== width) {
				// A resize the driver does not replay (or not yet): history keeps the width it was written at,
				// and the record stays the one of that width (a burst back to it maps nothing).
				if (emitted.mapped?.width === width && emitted.mapped.block === block) continue;
				const mapped = remapEmitted(block.rows, emitted.rows, emitted.count);
				// Whole blocks went to history when the driver keeps it at its width: they map exactly, or the
				// block changed and history no longer holds what the viewport continues.
				if (!mapped.exact && !rowWise) {
					this.#requestReplay();
					return;
				}
				emitted.mapped = { width, block, count: mapped.count };
				continue;
			}
			if (!startsWith(block.rows, emitted.rows, emitted.count)) {
				this.#requestReplay();
				return;
			}
			emitted.verified = block;
		}
	}

	/**
	 * Share `capacity` rows among the live blocks `main[first + i]` (`live <= i < count`) whose rows
	 * overflow it, into `shown`: every active (unsettled) block keeps at least one row, the newest take
	 * the rest, settled blocks only what is left. When active blocks outnumber the rows the newest
	 * `capacity - 1` keep one each under a summary row; returns how many blocks that row stands for.
	 */
	#allocate(
		main: readonly UiNode[],
		first: number,
		live: number,
		count: number,
		capacity: number,
		shownRows: (i: number) => number,
		shown: number[],
	): number {
		const unsettled = this.#unsettled();
		const lo = lowerBound(unsettled, first + live);
		const hi = lowerBound(unsettled, first + count);
		// Active blocks with rows, newest first; one more than fit is enough to know a summary is due.
		const active: number[] = [];
		for (let u = hi - 1; u >= lo && active.length <= capacity; u--) {
			const i = unsettled[u]! - first;
			if (shownRows(i) > 0) active.push(i);
		}
		let summary = 0;
		if (active.length > capacity) {
			// The blocks it stands for: the older active ones that draw something. Only the newest of them
			// are painted to tell (as many as the screen has rows, at least 16); older ones count as drawing.
			const oldest = active[capacity - 2] ?? count;
			active.length = capacity - 1;
			let u = lowerBound(unsettled, first + oldest) - 1;
			for (let painted = 0; u >= lo && painted < Math.max(capacity, 16); u--, painted++) {
				if (shownRows(unsettled[u]! - first) > 0) summary++;
			}
			summary += u - lo + 1;
		}
		let left = capacity - (summary > 0 ? 1 : 0);
		let owed = active.length;
		for (let i = count - 1, k = 0; i >= live && left > 0; i--) {
			const kept = k < active.length && active[k] === i;
			if (kept) {
				k++;
				owed--;
			}
			const room = left - owed;
			if (room <= 0) {
				// Only the rows owed to older active blocks are left: go straight to the next one.
				if (k >= active.length) break;
				i = active[k]! + 1;
				continue;
			}
			if (!kept && !isSettled(main[first + i]!)) continue;
			const rows = shownRows(i);
			if (rows === 0) continue;
			shown[i] = Math.min(rows, room);
			left -= shown[i]!;
		}
		return summary;
	}

	#fieldColumns = 0;
	#chatColumns = 0;

	#compose(): FramePlan {
		const columns = Math.max(1, this.#driver.columns);
		const side = this.#surface.sideDock?.();
		const geometry = side && measureSideDock(side, columns);
		const width = geometry?.chatWidth ?? columns;
		if (columns !== this.#fieldColumns || width !== this.#chatColumns) {
			// Replaying cached pixels alone leaves navigation using the previous wrap
			// width after a terminal or side panel returns to an earlier size.
			const focused = this.#surface.focused();
			if (focused?.kind === "editor") {
				for (const node of pathTo(this.#regions(), focused)) releasePaintCache(node);
			}
			this.#fieldColumns = columns;
			this.#chatColumns = width;
		}
		this.#splitPaint = false;
		const height = Math.max(1, this.#driver.rows);
		const flush = this.#flushing;
		const hits: { hit: Hit; top: number; left: number }[] = [];
		let cursor: Cell | null = null;

		// The shutdown flush writes the transcript inline: transient layers are no part of it.
		const layer = flush ? [] : this.#surface.layer();
		this.#hitLayer = layer;
		/** Draw a layer node over `rows` (centered, or at its `top`/`bottom` anchor). */
		const place = (rows: string[], node: UiNode): void => {
			// Modal sheets own the pointer everywhere, including their margins and non-interactive rows.
			if (node.kind === "overlay" && (node.props() as { modal?: boolean }).modal) hits.length = 0;
			const overlayCols = node.kind === "overlay" ? overlayWidth(node, columns) : columns;
			const block = this.#paint(node, overlayCols);
			const anchor = layerAnchor(node);
			while (rows.length < Math.min(height, block.rows.length)) rows.unshift("");
			const top =
				anchor === "top"
					? 0
					: anchor === "bottom"
						? Math.max(0, rows.length - block.rows.length)
						: Math.max(0, Math.floor((rows.length - block.rows.length) / 2));
			const left = Math.max(0, Math.floor((columns - overlayCols) / 2));
			composite(rows, block, top, left, columns, overlayCols);
			if (block.cursor) cursor = { row: top + block.cursor.row, col: left + block.cursor.col };
			for (const hit of block.hits ?? []) hits.push({ hit, top, left });
		};
		const fullscreenAt = layer.findLastIndex(isFullscreen);
		if (fullscreenAt !== -1) {
			const block = this.#paint(layer[fullscreenAt]!, columns, height);
			const rows = block.rows.slice(0, height);
			while (rows.length < height) rows.push("");
			cursor = block.cursor ?? null;
			for (const hit of block.hits ?? []) hits.push({ hit, top: 0, left: 0 });
			// Sheets opened over a fullscreen layer (a help sheet over an app) draw on top of it.
			for (const node of layer.slice(fullscreenAt + 1)) place(rows, node);
			this.#hits = hits;
			// The normal screen stays as it was under the alternate one: the viewport keeps its place.
			this.#nextPin = this.#pin;
			return { viewport: [], cursor, fullscreen: rows };
		}

		// Shutdown removes transient chrome, not the width at which the ledger was painted.
		const split = flush ? undefined : geometry;
		this.#splitPaint = !!geometry;
		if (!flush && this.#pin && (split || this.#pin.split) && this.#pin.width !== width && !this.#replay && (this.#driver.replaysOnResize?.() ?? true)) {
			this.#reflow = true;
			this.#requestReplay();
		}
		const dock: Placed[] = [];
		let dockRows = 0;
		/** Dock rows drawn over the transcript (a completion popup): they take no room from `main`. */
		let covering = 0;
		for (const node of this.#surface.dock()) {
			const block = this.#paint(node, width);
			dock.push({ block, top: dockRows, left: 0 });
			dockRows += block.rows.length;
			covering += Math.min(block.covering ?? 0, block.rows.length);
		}

		// The committed prefix of main stays in history; the rest is live.
		const main = this.#surface.main();
		let start = 0;
		while (start < main.length && this.#committed.has(main[start]!)) start++;
		this.#checkFrontier(main, start);
		const separator = this.#options.separator ?? (() => 1);
		// Whether a resize replays history at its new width (else blocks leave history whole: see below).
		const rowWise = this.#driver.replaysOnResize?.() ?? true;
		this.#checkEmitted(main, start, width, rowWise);
		// A batch never written is prepared again when it no longer fits: another width, or blocks that
		// moved under it (a replay it was stays owed).
		const offered = this.#pending;
		if (offered && (offered.width !== width || !heads(offered, main, start))) this.#pending = undefined;
		// A lost display gets the committed ledger back under a fresh id, followed by whatever retires
		// in the same frame; streaming heads start over (their stable rows go out again under pressure).
		let ledger: string[] | undefined;
		let ledgerLast: UiNode | undefined;
		if (this.#replay && !this.#pending) {
			this.#emitted.clear();
			this.#committed = new Set(main.slice(0, start));
			ledger = [];
			for (let i = 0; i < start; i++) {
				const node = main[i]!;
				const block = this.#paint(node, width);
				if (block.rows.length === 0) continue;
				if (ledgerLast) for (let n = separator(ledgerLast, node); n > 0; n--) ledger.push("");
				for (const row of block.rows) ledger.push(row);
				ledgerLast = node;
			}
		}
		const pending = this.#pending;
		const pendingHead = pending?.head;
		const capacity = flush ? 0 : Math.max(0, height - dockRows + covering);
		// Live main nodes are `main[first + i]`, `i < count`. A batch still being written to history
		// is not live; the blocks it writes are what the first live block is separated from.
		let first = start;
		let aboveLive = ledger
			? ledgerLast
			: pending
				? (pending.last ?? (pending.replay ? undefined : this.#historyTail))
				: this.#historyTail;
		if (pending) {
			const retiring = new Set(pending.nodes);
			for (; first < main.length && retiring.has(main[first]!); first++) {
				if (this.#paint(main[first]!, width).rows.length > 0) aboveLive = main[first];
			}
		}
		const count = main.length - first;
		// Live blocks are painted (and so watched) only as the frame needs them: from the tail up
		// until the viewport is full, plus what retires. Blocks scrolled out of view above it cannot
		// change this frame (see the retirement note below), so their changes schedule none.
		const blocks: (Block | undefined)[] = [];
		const skips: (number | undefined)[] = [];
		const leads: (number | undefined)[] = [];
		const blockAt = (i: number): Block => (blocks[i] ??= this.#paint(main[first + i]!, width));
		// Rows of a live block already in history (a streaming head), not repainted in the viewport.
		const skipAt = (i: number): number => {
			let skip = skips[i];
			if (skip === undefined) {
				const node = main[first + i]!;
				const emitted = this.#emitted.get(node);
				skip = skips[i] =
					pendingHead?.node === node
						? pendingHead.count
						: !emitted
							? 0
							: emitted.width === width
								? emitted.count
								: (emitted.mapped?.count ?? emitted.count);
			}
			return skip;
		};
		// Blank rows separating a live block from the non-empty block above it (none once its head
		// is in history: that write carried them).
		const leadAt = (i: number): number => {
			let lead = leads[i];
			if (lead === undefined) {
				lead = 0;
				const node = main[first + i]!;
				const written = pendingHead?.node === node || this.#emitted.has(node);
				if (blockAt(i).rows.length > 0 && skipAt(i) === 0 && !written) {
					let above = aboveLive;
					for (let j = i - 1; j >= 0; j--) {
						if (blockAt(j).rows.length > 0) {
							above = main[first + j];
							break;
						}
					}
					if (above) lead = separator(above, main[first + i]!);
				}
				leads[i] = lead;
			}
			return lead;
		};
		/** Rows a live block adds to the viewport: its rows not in history, after its lead. */
		const shownRows = (i: number): number => {
			const shown = Math.max(0, blockAt(i).rows.length - skipAt(i));
			return shown > 0 ? shown + leadAt(i) : 0;
		};
		// `boundary`: the last live block whose rows and those of every block after it overflow the
		// viewport (-1 when the whole live tail fits). Rows from `i` to the end exceed the capacity
		// exactly when `i <= boundary`: retirement asks nothing else of the blocks above it.
		// The shutdown flush retires every live block, settled or not (frozen as it is now).
		let boundary = flush ? count - 1 : -1;
		for (let i = count - 1, rows = 0; !flush && i >= 0; i--) {
			rows += shownRows(i);
			if (rows > capacity) {
				boundary = i;
				break;
			}
		}
		// Retire the settled prefix only while the live tail does not fit.
		let live = 0;
		let history: FramePlan["history"];
		if (pending) {
			history = { id: pending.id, rows: pending.rows, ...(pending.replay ? { kind: "replay" as const } : {}) };
		} else if (boundary >= 0 || ledger) {
			const retired: UiNode[] = [];
			const rows: string[] = ledger ?? [];
			let last = ledgerLast;
			/** Move the rest of block `live` into history: it is committed with the batch. */
			const retireWhole = (): void => {
				const node = main[first + live]!;
				const block = blockAt(live);
				const skip = skipAt(live);
				retired.push(node);
				if (block.rows.length > skip) {
					// The separator may depend on whether the block above retires (it just did, in this batch).
					leads[live] = undefined;
					for (let i = leadAt(live); i > 0; i--) rows.push("");
					for (let i = skip; i < block.rows.length; i++) rows.push(block.rows[i]!);
				}
				if (block.rows.length > 0) last = node;
				this.#retiring.add(node);
				live++;
			};
			// Settled blocks whose every row must leave retire whole; the shutdown flush retires everything.
			while (live < count && (flush || (live < boundary && isSettled(main[first + live]!)))) retireWhole();
			leads[live] = undefined;
			// The block the room ends in gives up only the rows that would scroll away: all of a settled
			// block's rows are final, a streaming one offers its stable head. The rest stays live (a
			// settled block still repaints them: a tool card collapses below the rows already in history).
			// A driver that keeps history at its old width on a resize (`preserve`, in-place) gets whole
			// blocks and whole stable heads instead, which map exactly to the new width.
			let head: PendingBatch["head"];
			if (!flush && live < count && live <= boundary) {
				const node = main[first + live]!;
				const block = blockAt(live);
				const skip = skipAt(live);
				const settled = isSettled(node);
				const stable = settled ? block.rows.length : block.stable;
				if (stable !== undefined && stable > skip) {
					let liveRows = 0;
					for (let i = live; i < count; i++) liveRows += shownRows(i);
					// Only the pressure: the separator written with the first rows relieves it too (it may
					// alone; the block's rows then stay live).
					const lead = leadAt(live);
					const take = rowWise ? Math.min(stable - skip, Math.max(0, liveRows - capacity - lead)) : stable - skip;
					if (settled && skip + take >= block.rows.length) retireWhole();
					else if (take > 0 || lead > 0) {
						for (let i = lead; i > 0; i--) rows.push("");
						const stop = Math.min(skip + take, block.rows.length);
						for (let i = skip; i < stop; i++) rows.push(block.rows[i]!);
						head = { node, rows: block.rows, count: stop };
						skips[live] = stop;
						leads[live] = 0;
						last = node;
					}
				}
			}
			if (rows.length > 0 || ledger) {
				const id = this.#nextHistoryId++;
				const replay = ledger !== undefined;
				this.#pending = { id, rows, nodes: retired, replay, ...(head ? { head } : {}), last, width };
				history = { id, rows, ...(replay ? { kind: "replay" as const } : {}) };
			} else {
				// Nothing to write: the blocks stay live (committed with the next batch that has rows).
				leads[live] = undefined;
			}
			this.#retiring.clear();
		}

		// Rows each live block shows. A live tail that fits shows whole; a taller one is allocated.
		const shown: number[] = [];
		let summary = 0;
		if (capacity > 0 && live < count) {
			let from = count;
			let used = 0;
			while (from > live && used < capacity) used += shownRows(--from);
			if (used <= capacity && from === live) {
				for (let i = live; i < count; i++) shown[i] = shownRows(i);
			} else {
				summary = this.#allocate(main, first, live, count, capacity, shownRows, shown);
			}
		}
		const viewport: string[] = [];
		if (summary > 0) {
			const theme = this.#options.theme();
			viewport.push(truncate(theme.fg("dim", `⋯ ${summary} more running`), width, ""));
		}
		for (let i = live; i < count; i++) {
			const rows = shown[i] ?? 0;
			if (rows <= 0) continue;
			let block = blockAt(i);
			// The first block row shown: past the rows in history, and past what the allocation cuts.
			let from = skipAt(i);
			const content = block.rows.length - from;
			let lead = 0;
			if (rows >= content) lead = rows - content;
			else if (from === 0) {
				// Less room than the block takes: painted at that height (a tool's compact look), else its tail.
				block = this.#paint(main[first + i]!, width, rows);
				from = Math.max(0, block.rows.length - rows);
			} else from = block.rows.length - rows;
			for (; lead > 0; lead--) viewport.push("");
			const top = viewport.length - from;
			for (let row = from; row < block.rows.length; row++) viewport.push(block.rows[row]!);
			if (block.cursor && block.cursor.row >= from && this.#surface.focused())
				cursor = { row: top + block.cursor.row, col: block.cursor.col };
			for (const hit of block.hits ?? []) if (hit.row >= from) hits.push({ hit, top, left: 0 });
		}
		const clipped = Math.max(0, viewport.length - capacity);
		if (clipped > 0) {
			viewport.splice(0, clipped);
			if (cursor) cursor = cursor.row >= clipped ? { row: cursor.row - clipped, col: cursor.col } : null;
			for (const entry of hits) (entry as { top: number }).top -= clipped;
		}
		// Once the viewport reached the bottom of the screen it keeps its height there when its content
		// shrinks: blank rows between the live main rows and the dock (no live rows: retirement and
		// allocation never count them) hold the dock at the bottom.
		/** Screen rows under the viewport and its dock: a sheet anchors to the screen, so it may draw there. */
		let free = 0;
		if (!flush && !split) {
			const pin = this.#pin;
			const fresh = !pin || pin.width !== width || pin.height !== height || history?.kind === "replay";
			const below = fresh ? 0 : pin.below;
			const written = history ? history.rows.length : 0;
			const natural = viewport.length + dockRows;
			// A dock filling an empty session has displaced no transcript. Let it shrink in place.
			const bottom = (main.length > 0 || below + written > 0) && ((!fresh && pin.bottom) || below + written + natural >= height);
			// History written under a viewport at the bottom scrolls it: the rows it covered shrink by as much.
			const hold = !fresh && pin.bottom ? Math.min(height, pin.rows - written) : 0;
			if (bottom && dockRows > 0) while (viewport.length + dockRows < hold) viewport.push("");
			if (!bottom) free = Math.max(0, height - (below + written) - (viewport.length + dockRows));
			this.#nextPin = {
				width,
				height,
				below: below + written,
				bottom,
				rows: viewport.length + dockRows,
			};
		}
		const dockTop = viewport.length;
		for (const placed of dock) {
			viewport.push(...placed.block.rows);
			if (placed.block.cursor)
				cursor = { row: dockTop + placed.top + placed.block.cursor.row, col: placed.block.cursor.col };
			for (const hit of placed.block.hits ?? []) hits.push({ hit, top: dockTop + placed.top, left: 0 });
		}
		// Covering dock rows hide the live rows they draw over (still live: they come back when it closes).
		const hidden = covering > 0 ? Math.min(dockTop, viewport.length - height) : 0;
		if (hidden > 0) {
			viewport.splice(0, hidden);
			if (cursor) cursor = cursor.row >= hidden ? { row: cursor.row - hidden, col: cursor.col } : null;
			for (const entry of hits) (entry as { top: number }).top -= hidden;
		}
		// A full-height column covers the terminal's own scrollback. Keep the suffix
		// that still fits above the live rows until the writer acknowledges its overflow.
		const held = history?.kind === "replay" ? [] : this.#held;
		const room = split ? Math.max(0, height - viewport.length) : 0;
		this.#nextHeld = held;
		if (held.length || (split && history)) {
			const rows = held.length ? [...held, ...(history?.rows ?? [])] : history!.rows;
			const keep = split && (history?.kind === "replay" || this.#pin?.width === width || !this.#pin) ? Math.min(room, rows.length) : 0;
			const release = rows.length - keep;
			this.#nextHeld = rows.slice(release);
			if (history || release) {
				history = { id: history?.id ?? this.#nextHistoryId++, kind: history?.kind ?? "append", rows: rows.slice(0, release) };
			}
		}
		if (split && side) {
			const panel = this.#paint(side.node, split.panelWidth, height);
			const offset = height - viewport.length;
			if (offset < 0) viewport.splice(0, -offset);
			else viewport.unshift(...Array<string>(offset - this.#nextHeld.length).fill(""), ...this.#nextHeld);
			for (const entry of hits) {
				entry.top += offset;
				entry.left += split.chatLeft;
			}
			if (cursor) cursor = cursor.row + offset < 0 ? null : { row: cursor.row + offset, col: cursor.col + split.chatLeft };
			if (panel.cursor) cursor = { row: panel.cursor.row, col: panel.cursor.col + split.panelLeft };
			for (const hit of panel.hits ?? []) hits.push({ hit, top: 0, left: split.panelLeft });
			for (let row = 0; row < height; row++) {
				const chat = padTo(viewport[row]!, width);
				const aside = padTo(panel.rows[row] ?? "", split.panelWidth);
				viewport[row] = side.side === "left" ? aside + "\x1b[0m │ " + chat : chat + "\x1b[0m │ " + aside;
			}
			this.#nextPin = { width, height, below: 0, bottom: true, rows: height, split: true };
		}
		this.#splitPaint = false;

		if (layer.length > 0) for (; free > 0; free--) viewport.push("");
		for (const node of layer) place(viewport, node);
		this.#hits = hits;
		return { ...(history ? { history } : {}), ...(this.#reflow ? { reflow: true } : {}), viewport, cursor };
	}

	#regions(): UiNode[] {
		const side = this.#surface.sideDock?.();
		return [...this.#surface.layer(), ...(side ? [side.node] : []), ...this.#surface.dock(), ...this.#surface.main()];
	}

	#widgetContext(path: readonly UiNode[]): WidgetContext {
		return widgetContext(path, {
			focus: next => this.#surface.focus(next),
			pageRows: Math.max(1, this.#driver.rows - 2),
		});
	}

	/** Route `event` as if the terminal sent it (no interception). */
	dispatch(event: InputEvent): void {
		this.#prioritizeInput(event);
		this.#onInput(event);
	}

	#onInput(event: InputEvent): void {
		batch(() => {
			switch (event.type) {
				case "key":
					this.#onKey(event.key);
					break;
				case "paste": {
					const focused = this.#surface.focused();
					const path = focused ? pathTo(this.#regions(), focused) : [];
					if (bubblePaste(path, event.paste)) break;
					if (focused) widgetFor(focused)?.paste?.(focused, event.paste, this.#widgetContext(path));
					break;
				}
				case "mouse":
					this.#onMouse(event.mouse);
					break;
				default:
					break;
			}
		});
		this.requestRender();
	}

	#onKey(key: KeyEvent): void {
		const focused = this.#surface.focused();
		const path = focused ? pathTo(this.#regions(), focused) : [];
		if (bubbleKey(path, key)) return;
		if (focused && path.length > 0) {
			const widget = widgetFor(focused);
			if (widget?.key?.(focused, key, this.#widgetContext(path))) return;
		}
		this.#options.onKey?.(key);
	}

	#onMouse(mouse: MouseEvent): void {
		if (this.#surface.layer() !== this.#hitLayer) {
			this.clearHover();
			return;
		}
		const viewportRow = this.#driver.viewportRow ? this.#driver.viewportRow(mouse.row) : mouse.row;
		if (viewportRow === null) {
			this.clearHover();
			return;
		}
		this.#trackHover(viewportRow, mouse.col);
		for (let i = this.#hits.length - 1; i >= 0; i--) {
			const { hit, top, left } = this.#hits[i]!;
			const row = viewportRow - top - hit.row;
			const col = mouse.col - left - hit.col;
			if (row < 0 || col < 0 || row >= hit.height || col >= hit.width) continue;
			const path = pathTo(this.#regions(), hit.node);
			if (path.length === 0) continue;
			const widget = widgetFor(hit.node);
			if (widget?.mouse?.(hit.node, mouse, { row, col }, this.#widgetContext(path), hit)) return;
			if (mouse.action === "press" && mouse.button === "left" && hit.act) {
				bubbleEvent(path, { type: "action", key: keypathOf(path), act: hit.act, mods: mouse.mods });
				return;
			}
			if (mouse.action === "press" && mouse.button === "left" && hit.item !== undefined) {
				bubbleEvent(path, { type: "select", key: keypathOf(path), item: hit.item });
				return;
			}
		}
	}

	/** Point the hover state at the topmost hit under the pointer (painters band it via `cx.hovered`). */
	#trackHover(viewportRow: number, column: number): void {
		let next: PointerHover | null = null;
		for (let i = this.#hits.length - 1; i >= 0; i--) {
			const { hit, top, left } = this.#hits[i]!;
			const row = viewportRow - top - hit.row;
			const col = column - left - hit.col;
			if (row < 0 || col < 0 || row >= hit.height || col >= hit.width) continue;
			next = {
				node: hit.node,
				...(hit.item === undefined ? {} : { item: hit.item }),
				...(hit.act === undefined ? {} : { act: hit.act }),
			};
			break;
		}
		const current = this.#hover.peek();
		if (current?.node === next?.node && current?.item === next?.item && current?.act === next?.act) return;
		this.#hover.set(next);
	}

	/** Forget the hit under the pointer (pointer tracking went off: no report would ever clear it). */
	clearHover(): void {
		if (this.#hover.peek() !== null) this.#hover.set(null);
	}

	/** The paint environment (for previews rendering through the same caches). */
	get environment(): PaintEnvironment {
		return this.#env;
	}

	/** Set reduced motion (clocked kinds draw their still frame). */
	setReduceMotion(reduce: boolean): void {
		this.#reduceMotion.set(reduce);
	}
}
