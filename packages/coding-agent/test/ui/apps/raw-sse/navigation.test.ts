import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { RawSseDebugBuffer } from "../../../../src/debug/raw-sse-buffer";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { RawSseMain, RawSseViewerModel } from "../../../../src/ui/apps/raw-sse";

describe("raw SSE menu navigation", () => {
	it("supports viewer motions and restores ANSI viewport without substituting native half pages", () => {
		const buffer = new RawSseDebugBuffer();
		for (let i = 0; i < 40; i++)
			buffer.recordEvent({ event: "delta", data: `event-${i}`, raw: [`data: event-${i}`] });
		const viewer = new RawSseViewerModel({
			buffer,
			terminalRows: 16,
			copyToClipboard() {},
			onExit() {},
		});
		const env = corpusEnvironment("dark");
		const offset = () => viewer.navigationSnapshot().viewport.viewport.scrollOffset;
		const press = (raw: string) => viewer.key(decodeKey(raw, { kitty: false, backspaceIsCtrl: false })!);
		createRoot(dispose => {
			const nodes = resolveChildren(() => RawSseMain({ model: viewer }));
			const stream = () => {
				const node = nodes().find(child => child.kind === "ansi");
				return node && describeTree(node, env);
			};
			try {
				viewer.frame.layout(100);
				const end = offset();
				expect(end).toBeGreaterThan(0);
				press("g");
				expect(offset()).toBe(end);
				press("g");
				viewer.frame.layout(100);
				expect(offset()).toBe(0);
				const nativeBeforeHalf = stream();
				expect(nativeBeforeHalf).toBeDefined();
				press("\x04");
				viewer.frame.layout(100);
				expect(offset()).toBeGreaterThan(1);
				expect(stream()).toEqual(nativeBeforeHalf);
				const saved = viewer.navigationSnapshot();
				press("G");
				viewer.restoreNavigation(saved);
				viewer.frame.layout(100);
				const restored = offset();
				press("\x05");
				expect(offset()).toBe(restored + 1);
				press("k");
				expect(offset()).toBe(restored);
			} finally {
				viewer.dispose();
				dispose();
			}
		});
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
