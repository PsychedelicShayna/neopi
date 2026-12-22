import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { findKind } from "./helpers/overlay-terminal";
import { mountSessionSelector } from "./helpers/session-selector";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import type { SessionSelectorProps } from "../src/ui/overlays/pickers/session-selector";
import type {
	SessionSelectorEntry,
	SessionListing,
	SessionListingResult,
} from "../src/modes/view-model/overlays/session-selector";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
const sessions: SessionSelectorEntry[] = Array.from({ length: 40 }, (_, i) => ({
	path: `/work/session-${i}.jsonl`,
	id: `session-${i}`,
	cwd: "/work",
	title: `Session ${i}`,
	firstMessage: `Prompt ${i}`,
	allMessagesText: `Prompt ${i}`,
	modified: new Date(2024, 0, 1, 0, 0, i),
	size: 100,
}));
let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
afterEach(() => vi.useRealTimers());

function visit(options: Partial<SessionSelectorProps> = {}) {
	let saved: SessionSelectorProps["navigation"];
	let busy = false;
	const resumed = vi.fn();
	const cancelled = vi.fn();
	const mount = () =>
		mountSessionSelector(
			{
				sessions,
				vim: true,
				onSelect: resumed,
				onCancel: cancelled,
				...options,
				navigation: saved,
				onLeave: value => {
					saved = value;
				},
				onWriting: value => {
					busy = value;
				},
			},
			{ rows: 24 },
		);
	let picker = mount();
	const node = () => findKind(picker.term.surface.layer()[0]!, "picker")!;
	const props = () => node().props() as TspPickerProps;
	return {
		resumed,
		cancelled,
		props,
		busy: () => busy,
		press: (...keys: string[]) => picker.press(...keys),
		type: (text: string) => picker.term.type(text),
		action: (act: string) => node().handlers.onAction!(act, { type: "action", key: "picker", act, mods: [] }),
		screen: () => picker.screen(),
		wheel: () =>
			picker.term.mouse({
				row: picker.term.screen().findIndex(row => row.includes("Prompt 0")),
				col: 6,
				button: "wheel-down",
				action: "press",
				mods: [],
			}),
		leave() {
			picker.term.dispose();
			return saved!;
		},
		reopen() {
			picker = mount();
		},
	};
}

describe("session selector Vim navigation and safe history", () => {
	it("uses normal boundaries and half pages with a separately clipped visual viewport", () => {
		const view = visit();
		try {
			view.screen();
			view.type("G");
			expect(view.props().selected).toBe(sessions[39]!.path);
			view.type("gg");
			view.screen();
			view.press("ctrl+e");
			const clipped = view.screen();
			expect(clipped).not.toContain("❯ Session 0");
			expect(clipped).toContain("Prompt 0");
			expect(view.props().selected).toBe(sessions[0]!.path);
			expect(view.leave().top).toBe(1);
			view.reopen();
			expect(view.screen()).toBe(clipped);
			view.wheel();
			expect(view.props().selected).toBe(sessions[1]!.path);
			view.type("gg");
			view.press("ctrl+d");
			expect(view.props().selected).toBe(sessions[2]!.path);
		} finally {
			view.leave();
		}
	});
	it("moves half a page down in the standalone session picker on Ctrl+D", () => {
		const view = visit({ standalone: true });
		try {
			expect(view.props().selected).toBe(sessions[0]!.path);
			view.press("ctrl+d");
			expect(view.props().selected).toBe(sessions[2]!.path);
		} finally {
			view.leave();
		}
	});
	it("keeps focused keys literal and closes the native filter before the picker", () => {
		const view = visit();
		try {
			view.type("/jkgG/ ");
			view.press("home");
			expect(view.props()).toMatchObject({ query: "jkgG/ ", cursor: 0 });
			view.action("close");
			expect(view.props().query).toBe("");
			expect(view.cancelled).not.toHaveBeenCalled();
			view.action("close");
			expect(view.cancelled).toHaveBeenCalledTimes(1);
		} finally {
			view.leave();
		}
	});
	it("restores query caret, scope, result order, selection and viewport without resuming", async () => {
		const view = visit({ sessions: sessions.slice(0, 5), loadAllSessions: async () => ({ sessions }) });
		try {
			view.press("ctrl+n");
			await Promise.resolve();
			view.type("/Session");
			view.press("left", "enter", "j");
			view.screen();
			view.press("ctrl+e");
			const frame = view.screen();
			const { order, selected } = view.props();
			expect(view.leave()).toMatchObject({ scope: "all", search: { text: "Session", cursor: 6 }, editing: false });
			view.reopen();
			await Promise.resolve();
			expect(view.screen()).toBe(frame);
			expect(view.props()).toMatchObject({ order, selected, cursor: 6 });
			expect(view.resumed).not.toHaveBeenCalled();
			view.press("ctrl+p");
			expect(view.screen()).not.toContain("/work");
			expect(view.props().total).toBe(5);
		} finally {
			view.leave();
		}
	});
	it("discards pending confirmation on leave, never confirms with Space and blocks only the write", async () => {
		const pending = Promise.withResolvers<boolean>();
		const onDelete = vi.fn(() => pending.promise);
		const view = visit({ onDelete });
		try {
			view.action("delete");
			expect(view.busy()).toBe(false);
			view.type(" ");
			expect(onDelete).not.toHaveBeenCalled();
			const stale = view.props().confirm!.act;
			view.leave();
			view.reopen();
			expect(view.props().confirm).toBeNull();
			view.action("delete");
			view.action("cancel");
			view.action("delete");
			view.action(stale);
			expect(onDelete).not.toHaveBeenCalled();
			view.action(view.props().confirm!.act);
			expect(view.busy()).toBe(true);
			view.press("enter");
			expect(view.resumed).not.toHaveBeenCalled();
			pending.resolve(false);
			await pending.promise;
			expect(view.busy()).toBe(false);
		} finally {
			view.leave();
		}
	});
	it("allows history during a read-only scope load and ignores its late completion", async () => {
		const loaded = Promise.withResolvers<SessionListing>();
		const view = visit({ sessions: sessions.slice(0, 2), loadAllSessions: () => loaded.promise });
		view.press("tab");
		expect(view.busy()).toBe(false);
		expect(view.leave().scope).toBe("folder");
		view.reopen();
		try {
			loaded.resolve({ sessions });
			await loaded.promise;
			expect(view.props().total).toBe(2);
			expect(view.screen()).toContain("current folder");
		} finally {
			view.leave();
		}
	});
	it("loads completed rows on fresh history visits without publishing into a disposed view", async () => {
		const complete = Promise.withResolvers<SessionListingResult>();
		let listing: SessionListing = { sessions: sessions.slice(0, 2), complete: complete.promise };
		const view = visit({ sessions: sessions.slice(0, 2), loadAllSessions: async () => listing });
		view.press("ctrl+n");
		await Promise.resolve();
		expect(view.props().total).toBe(2);
		view.leave();
		listing = { sessions };
		complete.resolve(listing);
		await complete.promise;
		for (let i = 0; i < 2; i++) {
			view.reopen();
			await Promise.resolve();
			try {
				view.type("G");
				expect(view.props().selected).toBe(sessions[39]!.path);
				expect(view.screen()).toContain("Session 39");
			} finally {
				view.leave();
			}
		}
	});
	it("retains deep-history membership and selection when a restored full listing finishes fuzzy scanning", async () => {
		vi.useFakeTimers();
		const rows: SessionSelectorEntry[] = Array.from({ length: 122 }, (_, i) => ({
			cwd: "/work",
			modified: new Date(2024, 0, 1, 0, 0, i),
			size: 100,
			path: `/work/noise-${i}.jsonl`,
			id: `noise-${i}`,
			title: "zzzz",
			firstMessage: "zzzz",
			allMessagesText: "zzzz",
		}));
		const history = rows[0]!;
		history.title = "Buried prompt";
		const fuzzy = rows.at(-1)!;
		fuzzy.title = "a b c";
		const complete = Promise.withResolvers<SessionListingResult>();
		let listing: SessionListing = { sessions: rows.slice(0, 2), complete: complete.promise };
		const view = visit({
			sessions: rows.slice(0, 2),
			loadAllSessions: async () => listing,
			historyMatcher: () => new Map([[history.id, "abc"]]),
		});
		view.press("ctrl+n");
		await Promise.resolve();
		view.type("/abc");
		view.press("enter");
		vi.runAllTimers();
		expect(view.props().order).toEqual([history.path]);
		view.leave();
		listing = { sessions: rows };
		complete.resolve(listing);
		await complete.promise;
		view.reopen();
		await Promise.resolve();
		try {
			expect(view.props().order).toEqual([history.path]);
			vi.runAllTimers();
			expect(view.props().order).toEqual([history.path, fuzzy.path]);
			expect(view.props().selected).toBe(history.path);
			expect(view.screen()).toContain("Buried prompt");
			view.type("G");
			expect(view.props().selected).toBe(fuzzy.path);
			expect(view.screen()).toContain("a b c");
		} finally {
			view.leave();
		}
	});
	it("cancels delayed history matching when left", () => {
		vi.useFakeTimers();
		const historyMatcher = vi.fn(() => new Map<string, string>());
		const view = visit({ historyMatcher });
		view.type("/query");
		view.leave();
		vi.runAllTimers();
		expect(historyMatcher).not.toHaveBeenCalled();
		expect(view.resumed).not.toHaveBeenCalled();
	});
	it("refuses a replacement journal at the selected path after a complete scan", async () => {
		const complete = Promise.withResolvers<SessionListingResult>();
		const view = visit({ completeSessions: complete.promise });
		try {
			view.press("down");
			complete.resolve({ sessions: [{ ...sessions[1]!, id: "replacement" }] });
			await complete.promise;
			view.press("enter");
			expect(view.resumed).not.toHaveBeenCalled();
			expect(view.props().selected).toBeNull();
		} finally {
			view.leave();
		}
	});
});
