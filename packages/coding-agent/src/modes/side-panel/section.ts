/** Half-open body rows in a fitted side-panel document. */
export interface PanelSelectionTarget {
	readonly start: number;
	readonly end: number;
	readonly revision: string;
}

export interface PanelPointer {
	readonly leftClick: boolean;
	readonly motion: boolean;
}

export interface PanelContent {
	render(width: number): readonly string[];
	routeMouse?(event: PanelPointer, line: number, col: number): void;
	pointerLeave?(): void;
	dispose?(): void;
}
