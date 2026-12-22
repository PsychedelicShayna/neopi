import type { UiNode } from "./node";

export interface SideDock {
	readonly node: UiNode;
	readonly side: "left" | "right";
	readonly width: { readonly min: number; readonly max?: number } & (
		| { readonly fixed: number }
		| { readonly ratio: number }
	);
	readonly splitAt: number;
	readonly chatMinWidth: number;
}

/** Geometry in terminal cells. Both input routing and painting use this same split. */
export function measureSideDock(dock: Omit<SideDock, "node">, columns: number) {
	const { width, side } = dock;
	const available = columns - 3 - dock.chatMinWidth;
	if (columns < dock.splitAt || available < width.min) return undefined;
	const wanted = "fixed" in width ? width.fixed : Math.floor(columns * width.ratio);
	const panelWidth = Math.min(available, width.max ?? available, Math.max(width.min, wanted));
	const chatWidth = columns - 3 - panelWidth;
	const divider = side === "left" ? panelWidth : chatWidth;
	return {
		panelWidth,
		chatWidth,
		divider,
		chatLeft: side === "left" ? divider + 3 : 0,
		panelLeft: side === "left" ? 0 : divider + 3,
	};
}
