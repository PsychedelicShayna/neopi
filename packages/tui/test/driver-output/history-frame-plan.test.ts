import { describe, expect, it } from "bun:test";
import { Vt } from "./vt";

describe("terminal frame plans", () => {
	for (const sync of [true, false])
		describe(sync ? "synchronized" : "unsynchronized", () => {
			it.each([1, 2, 6])("diffs surviving rows after a %i-row history append beside a sidebar", count => {
				const vt = new Vt({ columns: 80, rows: 24, sync });
				const frame = (offset: number) =>
					Array.from(
						{ length: 24 },
						(_, row) =>
							`${row === 23 ? "editor" : `chat ${row + offset}`} | ${row === 0 ? "panel title" : "panel body"}`,
					);
				const before = frame(0),
					after = frame(count);
				vt.present({ viewport: before, cursor: null });
				vt.writes.length = 0;
				const history = Array.from({ length: count }, (_, row) => `committed ${row}`);
				expect(vt.present({ history: { id: 1, rows: history }, viewport: after, cursor: null })).toBe(1);
				const output = vt.writes.join("");
				expect(output).not.toMatch(/\x1b\[(?:2J|3J|J)/);
				const changed = after.filter((line, i) => line !== before[i + count]);
				expect(changed.length).toBeLessThan(24);
				expect(output.match(/committed \d+|(?:editor|chat \d+) \| panel (?:title|body)/g)?.length).toBe(
					count + changed.length - (sync ? 0 : 1),
				);
				for (const [i, line] of after.entries()) if (line === before[i + count]) expect(output).not.toContain(line);
				expect(vt.screen()).toEqual(after);
				expect(vt.scrollback()).toEqual(history);
			});
		});
	it("captures painted history and mutable rows in the physical viewport at open time", () => {
		const vt = new Vt({ rows: 5 });
		vt.present({
			history: { id: 1, rows: ["older", "question", "answer"] },
			viewport: ["draft", "status"],
			cursor: null,
		});
		expect(vt.writer.visibleRows()).toEqual(vt.screen());
		vt.present({
			history: { id: 2, rows: ["follow-up", "response"] },
			viewport: ["updated draft", "updated status"],
			cursor: null,
		});
		const visible = vt.writer.visibleRows();
		expect(visible).toEqual(vt.screen());
		expect(visible).toContain("answer");
		expect(visible).not.toContain("older");
	});
	it("keeps an exact-width live row out of scrollback when ConPTY materializes pending wrap", () => {
		const vt = new Vt({ columns: 20, rows: 4, hostOwnsGrid: () => true });
		for (let i = 1; i <= 8; i++) {
			vt.present({
				history: { id: 1, rows: ["history one", "history two"] },
				viewport: ["editor", `status ${i}`.padEnd(20, ".")],
				cursor: { row: 0, col: 6 },
			});
			const bytes = vt.writes.at(-1)!;
			const at = bytes.indexOf(`status ${i}`.padEnd(20, "."));
			expect(at).toBeGreaterThan(-1);
			expect(bytes.slice(0, at).lastIndexOf("\x1b[?7l")).toBeGreaterThan(bytes.slice(0, at).lastIndexOf("\x1b[?7h"));
			expect(bytes.slice(at)).toContain("\x1b[?7h");
		}
		expect(vt.scrollback()).toEqual([]);
		expect(vt.screen()).toEqual(["history one", "history two", "editor", "status 8............"]);
		expect(vt.term.cursor).toMatchObject({ x: 6, y: 2 });
	});
	it("places the cursor from a moved marker row and hides it once the marker is gone", () => {
		const vt = new Vt({ rows: 4 });
		vt.present({ viewport: ["alpha", "edit", "status"], cursor: { row: 1, col: 2 } });
		vt.present({ viewport: ["edit", "status", "alpha"], cursor: { row: 0, col: 2 } });
		expect(vt.term.cursor).toMatchObject({ x: 2, y: 0, visible: true });
		vt.present({ viewport: ["status", "alpha", "edit"], cursor: null });
		expect(vt.term.cursor.visible).toBeFalse();
		expect(vt.screen()).toEqual(["status", "alpha", "edit", ""]);
	});
	it("keeps live viewport rows out of tmux-style preserved-clear scrollback on a scrolling append", () => {
		const vt = new Vt({ rows: 4, multiplexer: () => true });
		vt.present({ viewport: ["live-1", "live-2", "live-3", "editor"], cursor: null });
		vt.writes.length = 0;
		const viewport = ["live-2", "live-3", "live-4", "editor"];
		expect(vt.present({ history: { id: 1, rows: ["hist-1", "hist-2"] }, viewport, cursor: null })).toBe(1);
		expect(vt.writes.join("")).not.toMatch(/\x1b\[(?:2J|3J|J)/);
		expect(vt.scrollback()).toEqual(["hist-1", "hist-2"]);
		expect(vt.screen()).toEqual(viewport);
	});
	it("bottom-splits a complete replay and serializes it in one terminal write", () => {
		const vt = new Vt({ rows: 4 });
		const viewport = ["live", "editor"];
		vt.present({ viewport, cursor: null });
		vt.writes.length = 0;
		const rows = ["history one", "history two", "history three", "history four"];
		expect(vt.present({ history: { id: 1, rows, kind: "replay" }, viewport, cursor: null })).toBe(1);
		expect(vt.writes).toHaveLength(1);
		expect(vt.transcript()).toEqual([...rows, ...viewport]);
		vt.present({ viewport, cursor: null });
		expect(vt.transcript()).toEqual([...rows, ...viewport]);
	});
	for (const rows of [["history one", "history two"], ["history one"]])
		it(`maps live row hits after replaying ${rows.length} history rows`, () => {
			const vt = new Vt({ rows: 4 });
			const viewport = ["live", "editor"];
			vt.present({ history: { id: 1, rows, kind: "replay" }, viewport, cursor: null });
			expect(vt.screen()).toEqual([...rows, ...viewport, ...Array(2 - rows.length).fill("")]);
			expect(vt.writer.viewportRow(rows.length - 1)).toBeNull();
			expect(vt.writer.viewportRow(rows.length)).toBe(0);
			expect(vt.writer.viewportRow(rows.length + 1)).toBe(1);
		});
	it("fuses fullscreen overlay exit into a session replacement paint", () => {
		const vt = new Vt({ columns: 171, rows: 39 });
		vt.present({ viewport: ["old session"], cursor: null });
		vt.present({ fullscreen: ["session selector"], viewport: [], cursor: null });
		vt.writes.length = 0;
		vt.writer.resetDisplay();
		vt.present({ viewport: ["resumed transcript", "resumed prompt"], cursor: null });
		const exits = vt.writes.filter(write => write.includes("\x1b[?1049l"));
		expect(exits).toHaveLength(1);
		expect(exits[0]).toContain("\x1b[3J");
		expect(exits[0]).toContain("resumed transcript");
		expect(vt.transcript()).toEqual(["resumed transcript", "resumed prompt"]);
	});
	for (const mode of ["rebuild", "append"] as const)
		it(`refreshes history in ${mode} mode after a burst that returns to its starting width`, async () => {
			const vt = new Vt({ columns: 20, rows: 5, canReplay: () => true, resizeScrollback: mode });
			const rows = ["older", "question", "answer"],
				viewport = ["draft", "status"];
			vt.present({ history: { id: 1, rows }, viewport, cursor: null });
			for (const columns of [30, 20]) {
				vt.resize(columns, 5);
				vt.present({ viewport, cursor: null });
				expect(vt.invalidations).not.toContain("replay");
			}
			await vt.settle();
			expect(vt.invalidations.filter(v => v === "replay")).toHaveLength(1);
			expect(vt.present({ history: { id: 2, rows, kind: "replay" }, viewport, cursor: null })).toBe(2);
			expect(vt.screen()).toEqual([...rows, ...viewport]);
			expect(vt.writer.visibleRows()).toEqual(vt.screen());
			expect(vt.scrollback()).toEqual(mode === "append" ? rows : []);
		});
	it("keeps provider history through an empty append replay and drops it on a destructive reset", async () => {
		const vt = new Vt({ rows: 3, resizeScrollback: "append", canReplay: () => true });
		const viewport = ["editor"];
		vt.present({ history: { id: 1, rows: ["history"] }, viewport, cursor: null });
		vt.resize(30, 3);
		vt.present({ viewport, cursor: null });
		await vt.settle();
		vt.present({ history: { id: 2, kind: "replay", rows: [] }, viewport, cursor: null });
		expect(vt.transcript()).toEqual(["history", "editor"]);
		vt.writer.resetDisplay();
		vt.present({ viewport, cursor: null });
		expect(vt.transcript()).toEqual(["editor"]);
		expect(vt.writer.visibleRows()).toEqual(viewport);
	});
	it("rebuilds on a multiplexer height shrink to repair clipped and pushed live rows", async () => {
		const vt = new Vt({ rows: 6, resizeScrollback: "rebuild", multiplexer: () => true, canReplay: () => true });
		const viewport = ["editor@20"],
			rows = ["history-one@20", "history-two@20"];
		vt.present({ history: { id: 1, rows }, viewport, cursor: null });
		vt.resize(20, 2);
		vt.present({ viewport, cursor: null });
		await vt.settle();
		expect(vt.invalidations.filter(v => v === "replay")).toHaveLength(1);
		vt.present({ history: { id: 2, kind: "replay", rows }, viewport, cursor: null });
		expect(vt.transcript()).toEqual([...rows, ...viewport]);
	});
});
it("re-anchors retained history after a height grow behind a fullscreen overlay", async () => {
	let probes = 0;
	const vt: Vt = new Vt({
		rows: 4,
		resizeScrollback: "append",
		canReplay: () => true,
		queryCursor: async () => {
			probes++;
			return { row: vt.term.cursor.y, col: vt.term.cursor.x };
		},
	});
	const rows = Array.from({ length: 20 }, (_, i) => `history-${i}@20`);
	const viewport = ["editor@20"];
	vt.present({ history: { id: 1, rows }, viewport, cursor: null });
	const modal = { fullscreen: ["overlay"], viewport: [], cursor: null };
	vt.present(modal);
	vt.resize(20, 12);
	vt.present(modal);
	await vt.settle();
	vt.present({ viewport, cursor: null });
	await vt.writer.whenAnchored();
	vt.present({ viewport, cursor: null });
	expect(probes).toBeGreaterThan(0);
	expect(vt.invalidations).not.toContain("replay");
	expect(vt.transcript().filter(Boolean)).toEqual([...rows, ...viewport]);
});
it("keeps live viewport rows out of scrollback during a height shrink", async () => {
	const vt = new Vt({ rows: 6, resizeScrollback: "rebuild", canReplay: () => true });
	const rows = ["real-todo-block", "real-read-block", "real-bash-block"];
	const viewport = ["dot-live-one", "dot-live-two", "editor"];
	vt.present({ history: { id: 1, rows }, viewport, cursor: null });
	expect(vt.screen()).toEqual([...rows, ...viewport]);
	vt.resize(20, 2);
	const short = ["dot-live-two", "editor"];
	vt.present({ viewport: short, cursor: null });
	await vt.settle();
	const replay = vt.invalidations.filter(v => v === "replay");
	vt.present({ history: replay.length ? { id: 2, rows, kind: "replay" } : undefined, viewport: short, cursor: null });
	expect(vt.scrollback()).toEqual(rows);
	expect(replay).toHaveLength(1);
});
for (const mode of ["append", "rebuild"] as const)
	it(`retains exactly one current-width ledger on height-only grow (${mode})`, async () => {
		const vt = new Vt({ rows: 2, resizeScrollback: mode, canReplay: () => true });
		const rows = ["history-one@20", "history-two@20"],
			viewport = ["editor@20"];
		vt.present({ history: { id: 1, rows }, viewport, cursor: null });
		const mark = vt.writes.length;
		vt.resize(20, 6);
		vt.present({ viewport, cursor: null });
		await vt.settle();
		vt.present({ viewport, cursor: null });
		expect(vt.invalidations).not.toContain("replay");
		expect(vt.since(mark)).not.toContain("\x1b[3J");
		expect(vt.transcript().filter(Boolean)).toEqual([...rows, ...viewport]);
	});
for (const mode of ["append", "rebuild"] as const)
	it(`commits one current-width history refresh for a resize burst (${mode})`, async () => {
		const vt = new Vt({ rows: 2, resizeScrollback: mode, canReplay: () => true });
		const rows = ["history-one@20", "history-two@20"];
		vt.present({ history: { id: 1, rows }, viewport: ["editor@20"], cursor: null });
		for (const width of [30, 32, 34]) {
			vt.resize(width, 2);
			vt.present({ viewport: [`editor@${width}`], cursor: null });
			expect(vt.invalidations).not.toContain("replay");
			expect(vt.screen()).toContain(`editor@${width}`);
		}
		await vt.settle();
		expect(vt.invalidations.filter(v => v === "replay")).toHaveLength(1);
		const next = ["history-one@34", "history-two@34"];
		expect(
			vt.present({ history: { id: 2, kind: "replay", rows: next }, viewport: ["editor@34"], cursor: null }),
		).toBe(2);
		expect(vt.transcript().filter(Boolean)).toEqual([...(mode === "append" ? rows : []), ...next, "editor@34"]);
		expect(vt.screen()).toEqual(["history-two@34", "editor@34"]);
	});
it("rebuild keeps shell history when a direct shrink fits the whole live viewport", async () => {
	const vt = new Vt({
		rows: 8,
		shell: ["shell one", "shell two"],
		resizeScrollback: "rebuild",
		canReplay: () => true,
	});
	const viewport = ["live", "editor"],
		rows = ["older", "newer"];
	vt.present({ history: { id: 1, rows }, viewport, cursor: null });
	const mark = vt.writes.length;
	vt.resize(20, 4);
	vt.present({ viewport, cursor: null });
	await vt.settle();
	vt.present({ viewport, cursor: null });
	expect(vt.since(mark)).not.toContain("\x1b[3J");
	expect(vt.invalidations).not.toContain("replay");
	expect(vt.transcript()).toEqual(["shell one", "shell two", ...rows, ...viewport]);
});
for (const confirmed of [true, false])
	it(`exports only known visible history after a direct height shrink (anchor confirmed: ${confirmed})`, async () => {
		const vt = new Vt({
			rows: 8,
			shell: ["private shell"],
			resizeScrollback: "rebuild",
			canReplay: () => true,
			...(confirmed ? {} : { queryCursor: async () => null }),
		});
		const viewport = ["draft", "status"];
		vt.present({ history: { id: 1, rows: ["older", "question", "answer"] }, viewport, cursor: null });
		vt.resize(20, 4);
		vt.present({ viewport, cursor: null });
		expect(vt.writer.visibleRows()).toEqual([]);
		await vt.settle();
		vt.present({ viewport, cursor: null });
		if (confirmed) expect(vt.screen()).toEqual(["question", "answer", ...viewport]);
		expect(vt.writer.visibleRows()).toEqual(confirmed ? vt.screen() : viewport);
	});
