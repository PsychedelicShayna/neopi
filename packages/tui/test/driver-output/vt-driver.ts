import type { FramePlan, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { Vt, type VtOptions } from "./vt";
export const CAPABILITIES: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: false,
	images: null,
	kittyKeyboard: false,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: null,
	cellAspect: null,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: false,
	glyphs: false,
	multiplexer: null,
	textSizing: false,
	tsp: false,
};

export type Listener = (columns: number, rows: number) => void;

/** A backend driver over the real frame writer and a terminal emulator. */
export class VtDriver implements TerminalDriver {
	readonly vt: Vt;
	capabilities = CAPABILITIES;
	#replay = new Set<() => void>();
	#resize = new Set<Listener>();

	constructor(options: VtOptions = {}) {
		this.vt = new Vt({
			canReplay: () => true,
			...options,
			onInvalidate: request => {
				if (request === "replay") for (const listener of this.#replay) listener();
				for (const listener of this.#resize) listener(this.columns, this.rows);
			},
		});
	}
	get columns(): number {
		return this.vt.term.columns;
	}
	get rows(): number {
		return this.vt.term.rows;
	}
	async start(): Promise<void> {}
	async stop(): Promise<void> {
		this.vt.writer.stop();
	}
	present(frame: FramePlan): number | undefined {
		return this.vt.present(frame);
	}
	writeRaw(): void {}
	onInput(): () => void {
		return () => {};
	}
	onResize(listener: Listener): () => void {
		this.#resize.add(listener);
		return () => this.#resize.delete(listener);
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(listener: () => void): () => void {
		this.#replay.add(listener);
		return () => this.#replay.delete(listener);
	}
	resize(columns: number, rows: number): void {
		this.vt.resize(columns, rows);
		for (const listener of this.#resize) listener(columns, rows);
	}
	replaysOnResize(): boolean {
		return this.vt.writer.replaysOnWidthChange();
	}
	resetDisplay(): void {
		this.vt.writer.resetDisplay();
	}
	setTitle(): void {}
}
