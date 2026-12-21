import { afterAll, describe, expect, it } from "bun:test";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import {
	HistorySearch,
	type HistoryNavigation,
	type HistorySearchProps,
	type HistorySearchEntry,
	type HistorySource,
} from "../../../src/ui/overlays/pickers/history-search";
import { findKind, mountOverlay } from "../../helpers/overlay-terminal";
import { paintedIn } from "../../helpers/layer-terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const NOW_SECONDS = Math.floor(Date.now() / 1000);

function makeEntry(id: number, prompt: string, ageSeconds = 0): HistorySearchEntry {
	return { id, prompt, created_at: NOW_SECONDS - ageSeconds };
}

/** In-memory history that records every search it runs. */
function fakeSource(entries: HistorySearchEntry[]): HistorySource & { searches: string[] } {
	const tokenize = (q: string) =>
		q
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(Boolean);
	const searches: string[] = [];
	return {
		searches,
		getRecent: limit => entries.slice(0, limit),
		delete: id => {
			const index = entries.findIndex(entry => entry.id === id);
			if (index >= 0) entries.splice(index, 1);
		},
		search: (query, limit) => {
			searches.push(query);
			const tokens = tokenize(query);
			return entries.filter(e => tokens.every(t => e.prompt.toLowerCase().includes(t))).slice(0, limit);
		},
	};
}

/** A debounce the test fires by hand. */
function manualSchedule(): { schedule: (run: () => void) => () => void; fire(): void; pending(): boolean } {
	let queued: (() => void) | undefined;
	return {
		schedule: run => {
			queued = run;
			return () => {
				if (queued === run) queued = undefined;
			};
		},
		fire() {
			const run = queued;
			queued = undefined;
			run?.();
		},
		pending: () => queued !== undefined,
	};
}

function mount(
	source: HistorySource,
	options: Partial<Omit<HistorySearchProps, "source">> = {},
): TestTerminal {
	return mountOverlay(
		() =>
			HistorySearch({
				source,
				onSelect: options.onSelect ?? (() => {}),
				onCancel: options.onCancel ?? (() => {}),
				vim: true,
				...options,
			}),
		{ columns: 80, rows: 30 },
	);
}

const screen = (term: TestTerminal): string => {
	term.render();
	return term.screen().join("\n");
};

function sheet(term: TestTerminal) {
	const node = findKind(term.surface.layer()[0]!, "picker");
	if (!node) throw new Error("Missing history picker");
	return node;
}

describe("history search", () => {
	it("keeps regex whitespace and refuses an invalid draft without selecting a stale prompt", () => {
		const source = fakeSource([makeEntry(1, "alpha beta")]);
		const picked: string[] = [];
		const term = mount(source, { onSelect: text => picked.push(text) });
		try {
			term.type("re:alpha ");
			expect(source.searches.at(-1)).toBe("re:alpha ");
			term.type("[");
			term.press("enter");
			expect(sheet(term).props()).toMatchObject({ selected: null, term: { editing: true } });
			expect(picked).toEqual([]);
		} finally { term.dispose(); }
	});

	it("keeps Delete a text edit in the query field and deletes the selected entry from list navigation", () => {
		const source = fakeSource([makeEntry(1, "alpha one"), makeEntry(2, "alpha two")]);
		const term = mount(source);
		try {
			term.type("alpha");
			term.press("left");
			term.press("delete");
			expect(source.getRecent(10).map(entry => entry.prompt)).toEqual(["alpha one", "alpha two"]);
			term.type("a");
			term.press("delete");
			expect(source.getRecent(10).map(entry => entry.prompt)).toEqual(["alpha one", "alpha two"]);
			term.press("enter");
			term.press("down");
			term.press("delete");
			expect(source.getRecent(10).map(entry => entry.prompt)).toEqual(["alpha one"]);
			expect(screen(term)).not.toContain("alpha two");
		} finally {
			term.dispose();
		}
	});

	it("distinguishes an empty history from an unmatched query", () => {
		const empty = mount(fakeSource([]));
		expect(screen(empty)).toContain("No history yet");
		empty.dispose();

		const unmatched = mount(fakeSource([makeEntry(1, "deploy the release")]));
		unmatched.type("zzzz");
		expect(screen(unmatched)).toContain("No matching history");
		unmatched.dispose();
	});
	it("paints the selected row with the selectedBg highlight bar and a relative timestamp", () => {
		const term = mount(fakeSource([makeEntry(1, "deploy the release"), makeEntry(2, "older prompt", 7200)]));
		try {
			expect(screen(term)).toContain("now");
			const row = term.rows().find(row => row.includes("deploy the release"));
			expect(row).toContain(currentTheme().style("selectedBg", "x").split("x")[0]!);
		} finally { term.dispose(); }
	});

	it("highlights the matched query tokens within results", () => {
		const term = mount(fakeSource([makeEntry(1, "deploy the needle rollback"), makeEntry(2, "routine status update")]));
		try {
			term.type("needle");
			expect(screen(term)).toContain("deploy the needle rollback");
			expect(screen(term)).not.toContain("routine status update");
			const row = term.rows().find(row => row.includes("rollback"))!;
			expect(paintedIn(row, currentTheme().fgSgr("accent"), "needle")).toBe(true);
		} finally { term.dispose(); }
	});

	it("opens query-first, preserves literal navigation text, then leaves the field before closing", () => {
		let cancelled = 0;
		const term = mount(fakeSource([]), { onCancel: () => cancelled++ });
		try {
			term.type("jkgG/ ");
			term.press("enter");
			expect(sheet(term).props()).toMatchObject({ query: "jkgG/ ", cursor: 6, term: { editing: false } });
			expect(cancelled).toBe(0);
			term.press("escape");
			expect(sheet(term).props()).toMatchObject({ query: "", term: { editing: false } });
			expect(cancelled).toBe(0);
			term.press("escape");
			expect(cancelled).toBe(1);
		} finally { term.dispose(); }
	});

	it("uses boundaries, half pages, and independent visual scrolling in list focus", () => {
		const selected: string[] = [];
		const term = mount(fakeSource(Array.from({ length: 40 }, (_, i) => makeEntry(i, `prompt ${i}`))), { onSelect: text => selected.push(text) });
		try {
			term.press("enter");
			term.type("G");
			expect(screen(term)).toContain("prompt 39");
			term.type("gg");
			const before = sheet(term).props().selected;
			term.press("ctrl+e");
			expect(screen(term)).not.toContain("prompt 0");
			expect(sheet(term).props()).toMatchObject({ selected: before, term: { top: 1 } });
			term.press("ctrl+d");
			term.press("enter");
			expect(selected).toEqual(["prompt 5"]);
		} finally { term.dispose(); }
	});

	it("restores query caret, focus, stable result and scrolled view without inserting", () => {
		const source = fakeSource(Array.from({ length: 40 }, (_, i) => makeEntry(i, `prompt ${i}`)));
		const selected: string[] = [];
		const onSelect = (text: string) => selected.push(text);
		let saved: HistoryNavigation | undefined;
		const term = mount(source, { onSelect, onLeave: value => { saved = value; } });
		term.type("prompt");
		term.press("left");
		term.press("enter");
		term.type("j");
		term.press("ctrl+e");
		const id = sheet(term).props().selected;
		term.dispose();
		expect(saved).toMatchObject({ field: { text: "prompt", cursor: 5 }, editing: false, selected: id, top: 1 });
		const reopened = mount(source, { initial: saved, onSelect });
		try {
			expect(sheet(reopened).props()).toMatchObject({ query: "prompt", cursor: 5, selected: id, term: { editing: false, top: 1 } });
			expect(screen(reopened)).not.toContain("prompt 0");
			expect(selected).toEqual([]);
		} finally { reopened.dispose(); }
	});

	it("ignores a list pick of a row from the previous query while the search is pending", () => {
		const debounce = manualSchedule();
		const selected: string[] = [];
		const term = mount(fakeSource([makeEntry(1, "routine status update"), makeEntry(2, "needle in a haystack")]), {
			schedule: debounce.schedule, onSelect: text => selected.push(text),
		});
		try {
			const node = sheet(term);
			const item = String(node.props().selected);
			term.type("needle");
			expect(screen(term)).toContain("routine status update");
			node.handlers.onActivate!(item, { type: "activate", key: "picker", item });
			expect(selected).toEqual([]);
			expect(screen(term)).not.toContain("routine status update");
		} finally { term.dispose(); }
	});

	it("cancels a pending query when leaving instead of publishing a stale repaint", () => {
		const debounce = manualSchedule();
		const source = fakeSource([makeEntry(1, "needle")]);
		const term = mount(source, { schedule: debounce.schedule });
		term.type("needle");
		expect(debounce.pending()).toBe(true);
		term.dispose();
		expect(debounce.pending()).toBe(false);
		debounce.fire();
		expect(source.searches).toEqual([]);
	});

});

describe("history search debounce", () => {
	it("searches once after the quiet period", () => {
		const source = fakeSource([makeEntry(1, "deploy the needle rollback"), makeEntry(2, "routine status update")]);
		const debounce = manualSchedule();
		const term = mount(source, { schedule: debounce.schedule });
		try {
			const recent = source.searches.length;
			term.type("needle");
			expect(source.searches.slice(recent)).toEqual([]);
			expect(screen(term)).toContain("routine status update");

			debounce.fire();
			expect(source.searches.slice(recent)).toEqual(["needle"]);
			expect(screen(term)).not.toContain("routine status update");
		} finally {
			term.dispose();
		}
	});

	it("skips the search when only the cursor moves", () => {
		const source = fakeSource([makeEntry(1, "deploy the needle rollback")]);
		const debounce = manualSchedule();
		const term = mount(source, { schedule: debounce.schedule });
		try {
			term.type("needle");
			debounce.fire();
			const searched = source.searches.length;
			term.press("left");
			term.press("right");
			term.type(" ");
			debounce.fire();
			expect(source.searches.length).toBe(searched);
		} finally {
			term.dispose();
		}
	});

	it("uses fresh results when Enter arrives before the debounce fires", () => {
		const source = fakeSource([makeEntry(1, "routine status update"), makeEntry(2, "needle in a haystack")]);
		const debounce = manualSchedule();
		const selected: string[] = [];
		const term = mount(source, { schedule: debounce.schedule, onSelect: prompt => selected.push(prompt) });
		try {
			term.type("needle");
			term.press("enter");
			expect(selected).toEqual([]);
			term.press("enter");
			expect(selected).toEqual(["needle in a haystack"]);
			// The pending search was dropped with the pick.
			expect(debounce.pending()).toBe(false);
		} finally {
			term.dispose();
		}
	});

	it("shows recent history immediately when the query is cleared", () => {
		const source = fakeSource([makeEntry(1, "routine status update"), makeEntry(2, "needle in a haystack")]);
		const debounce = manualSchedule();
		const term = mount(source, { schedule: debounce.schedule });
		try {
			term.type("h");
			debounce.fire();
			expect(screen(term)).not.toContain("routine status update");
			term.press("backspace");
			expect(screen(term)).toContain("routine status update");
		} finally {
			term.dispose();
		}
	});
});
