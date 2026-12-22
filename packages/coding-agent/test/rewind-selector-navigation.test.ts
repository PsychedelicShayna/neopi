import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { SessionMessageEntry } from "../src/session/session-entries";
import type { BranchVariantPath } from "../src/modes/view-model/overlays/rewind-selector";
import { RewindSelector, type RewindSelectorProps } from "../src/ui/overlays/pickers/rewind-selector";
import { mountLayer } from "./helpers/layer-terminal";
function entry(id: string, parentId: string | null, text: string): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-09-28T09:05:00",
		message: { role: "user", content: text, timestamp: 1 } as AgentMessage,
	} as SessionMessageEntry;
}
const users = () => Array.from({ length: 40 }, (_, i) => entry(`u${i}`, i ? `u${i - 1}` : null, `turn-${i}`));
let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
function visit(entries = users(), siblingPaths?: RewindSelectorProps["siblingPaths"]) {
	let navigation: RewindSelectorProps["navigation"];
	const selected = vi.fn();
	const cancelled = vi.fn();
	const mount = () =>
		mountLayer(
			() =>
				RewindSelector({
					entries,
					siblingPaths,
					navigation,
					onLeave: state => {
						navigation = state;
					},
					onSelect: selected,
					onCancel: cancelled,
				}),
			{ columns: 80, rows: 24, fullscreen: true },
		);
	let term = mount();
	return {
		selected,
		cancelled,
		input(...keys: string[]) {
			for (const key of keys) term.handleInput(key);
		},
		paint: () => term.text(80),
		reopen() {
			term.dispose();
			term = mount();
			return navigation!;
		},
		close: () => term.dispose(),
	};
}

describe("rewind shared menu navigation and safe history", () => {
	it("pages before paint, scrolls physically without selection, restores the actual painted window", () => {
		const view = visit();
		try {
			view.input("g", "g");
			expect(view.reopen().selected).toBe("u0");
			view.input("\x04");
			const half = Number(view.reopen().selected!.slice(1));
			expect(half).toBeGreaterThan(0);
			view.input("g", "g", "\x1b[6~");
			expect(Number(view.reopen().selected!.slice(1))).toBeGreaterThanOrEqual(half);
			view.input("G", "\x1b[6~");
			expect(view.reopen().selected).toBe("u39");
			view.input("g", "g");
			view.paint();
			const before = view.reopen().top;
			view.paint();
			view.input("\x05");
			const painted = view.paint();
			expect(view.reopen()).toMatchObject({ selected: "u0", top: before + 1 });
			expect(view.paint()).toBe(painted);
			view.input(" ");
			expect(view.selected).not.toHaveBeenCalled();
		} finally {
			view.close();
		}
	});
	it("leaves Vim Insert before discarding a literal filter, then closes from the list", () => {
		const view = visit();
		try {
			view.input("i");
			expect(view.reopen().editing).toBe(false);
			view.input("/", "jkgG/ ", "\x1b[H");
			expect(view.reopen()).toMatchObject({ filter: { text: "jkgG/ ", cursor: 0 }, editing: true });
			view.input("\x1b");
			expect(view.paint()).toContain("jkgG/ ");
			view.input("\x1b");
			expect(view.reopen().filter).toBeUndefined();
			expect(view.cancelled).not.toHaveBeenCalled();
			view.input("\x1b");
			expect(view.cancelled).toHaveBeenCalledTimes(1);
		} finally {
			view.close();
		}
	});
	it("restores a filtered entry, caret and independent viewport without rewinding", () => {
		const view = visit();
		try {
			view.input("f", "turn", "\x1b[D", "\r", "g", "g", "j");
			view.paint();
			view.input("\x05");
			view.paint();
			const saved = view.reopen();
			view.paint();
			expect(view.reopen()).toEqual(saved);
			expect(saved).toMatchObject({ selected: "u1", filter: { text: "turn", cursor: 3 }, editing: false });
			expect(view.selected).not.toHaveBeenCalled();
		} finally {
			view.close();
		}
	});
	it("restores a stable sibling/root after disposal without scheduling a rewind", () => {
		const entries = [entry("u0", null, "root"), entry("u1", "u0", "fork"), entry("u2", "u1", "later")];
		const siblings = (id: string): BranchVariantPath[] =>
			id === "u1"
				? [{ rootId: "s0", entries: [entry("s0", "u0", "alternate"), entry("s1", "s0", "alternate next")] }]
				: [];
		const view = visit(entries, siblings);
		vi.useFakeTimers();
		try {
			view.paint();
			view.input("h", "l", "j");
			view.paint();
			const saved = view.reopen();
			expect(saved).toMatchObject({ selected: "u1", variant: "s0", sibling: "s1" });
			const painted = view.paint();
			vi.advanceTimersByTime(500);
			expect(view.paint()).toBe(painted);
			expect(view.reopen()).toMatchObject({ selected: "u1", variant: "s0", sibling: "s1" });
			view.input(" ");
			expect(view.selected).not.toHaveBeenCalled();
			view.input("\r");
			expect(view.selected).toHaveBeenCalledWith("s1");
		} finally {
			view.close();
			vi.useRealTimers();
		}
	});
});
