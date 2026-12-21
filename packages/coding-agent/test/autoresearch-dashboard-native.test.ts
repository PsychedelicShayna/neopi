import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { TspText } from "@oh-my-pi/pi-wire";
import type { ExperimentResult, ExperimentState } from "../src/autoresearch/tool-details";
import {
	AutoresearchSheet,
	type AutoresearchSheetProps,
	type AutoresearchDashboardRuntime,
	autoresearchSheet,
} from "../src/ui/apps/autoresearch";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../src/ui/keys/menu-navigation";
import { showSheet } from "../src/ui/overlays/sheet";
import { initTheme } from "../src/ui/theme/service";
import { mountLayer } from "./helpers/layer-terminal";
import { nativeShell, type NativeNode } from "./helpers/native-shell";

beforeAll(() => {
	initTheme();
});
function result(runNumber: number, metric: number, status: ExperimentResult["status"]): ExperimentResult {
	return {
		runNumber,
		commit: `c0ffee${runNumber}`,
		metric,
		metrics: {},
		status,
		description: `run ${runNumber}`,
		timestamp: runNumber,
		segment: 0,
		confidence: null,
		modifiedPaths: [],
		scopeDeviations: [],
		justification: null,
		flagged: false,
		flaggedReason: null,
	};
}

function runtime(results: ExperimentResult[]): AutoresearchDashboardRuntime {
	const state: ExperimentState = {
		results,
		bestMetric: results[0]?.metric ?? null,
		bestDirection: "lower",
		metricName: "p50_ms",
		metricUnit: "ms",
		secondaryMetrics: [],
		name: "Speed up the parser",
		goal: "Cut parse time.",
		currentSegment: 0,
		maxExperiments: null,
		confidence: null,
		scopePaths: [],
		offLimits: [],
		constraints: [],
		notes: "",
		branch: null,
		baselineCommit: null,
		sessionId: null,
	};
	return { autoresearchMode: true, dashboardExpanded: false, state, lastRunSummary: null, runningExperiment: null };
}

function plain(text: TspText | undefined): string {
	return typeof text === "string" ? text : (text ?? []).map(span => span.t).join("");
}

type Ui = Awaited<ReturnType<typeof nativeShell>>;
function openSheet(ui: Ui, rt: AutoresearchDashboardRuntime) {
	const handle = showSheet(
		ui.shell,
		autoresearchSheet(rt, () => 0),
		() => AutoresearchSheet({ runtime: rt, onClose: () => {} }),
	);
	return handle.node.children()[0]!;
}
function find(ui: Ui, role: string, root: NativeNode = ui.node("overlay")): NativeNode | undefined {
	if (root.p.role === role) return root;
	for (const child of ui.children(root)) {
		const found = find(ui, role, child);
		if (found) return found;
	}
	return undefined;
}

describe("autoresearch dashboard sheet", () => {
	it("lists the segment's runs newest first, marks the best and shows no metric for a crash", async () => {
		await using ui = await nativeShell();
		openSheet(
			ui,
			runtime([result(1, 24, "keep"), result(2, 0, "crash"), result(3, 19, "keep"), result(4, 21, "discard")]),
		);
		const table = find(ui, "omp.autoresearch.runs");
		if (table?.k !== "table") throw Error("no runs table");
		const rows = table.p.rows as { cells: Record<string, TspText | { meter: number }> }[];
		const cell = (row: number, col: string): string => {
			const value = rows[row]?.cells[col];
			return value === undefined || (typeof value === "object" && "meter" in value) ? "" : plain(value);
		};
		expect(rows.map((_, index) => cell(index, "run"))).toEqual(["4", "3", "2", "1"]);
		expect(cell(1, "status")).toContain("best");
		expect(cell(2, "metric")).toBe("—");
		expect(cell(3, "change")).toBe("baseline");
	});

	it("says what it waits for while the segment has no runs", async () => {
		await using ui = await nativeShell();
		openSheet(ui, runtime([]));
		expect(find(ui, "omp.autoresearch.runs")).toBeUndefined();
		const title = find(ui, "omp.autoresearch.empty.title");
		expect(title?.k).toBe("text");
		expect(plain(title?.p.spans as TspText)).toBe("No baseline yet");
	});
	it("titles the sheet by the experiment and scrolls its body by keys", async () => {
		await using ui = await nativeShell(undefined, { features: ["aside", "settle", "scroll"] });
		const screen = openSheet(ui, runtime([result(1, 24, "keep"), result(2, 20, "keep")]));
		expect(plain(ui.node("overlay").p.head as TspText)).toBe("Speed up the parser · Autoresearch");
		expect(screen.scroll()).toBeUndefined();
		ui.type("j");
		expect(screen.scroll()).toEqual({ by: "line-down", n: 1 });
		ui.type("G");
		expect(screen.scroll()).toEqual({ by: "end", n: 2 });
		expect(ui.scrolls().map(([, by]) => by)).toEqual(["line-down", "end"]);
	});
	it("uses gg, independent viewer scrolling and safe viewport history", () => {
		const rt = runtime(Array.from({ length: 40 }, (_, i) => result(i + 1, 50 - i, "keep")));
		let nav!: Parameters<NonNullable<AutoresearchSheetProps["onNavigation"]>>[0];
		const sheet = mountLayer(
			() =>
				AutoresearchSheet({
					runtime: rt,
					terminalRows: 20,
					onClose: () => {},
					onNavigation: value => {
						nav = value;
					},
				}),
			{ columns: 100, rows: 20 },
		);
		try {
			const root = sheet.term.surface.layer()[0]!;
			sheet.text();
			sheet.handleInput("G");
			const end = root.scroll();
			expect(end?.by).toBe("end");
			sheet.handleInput("g");
			expect(root.scroll()).toEqual(end);
			sheet.handleInput("g");
			expect(root.scroll()?.by).toBe("start");
			sheet.handleInput("\x04");
			const saved = nav.navigationSnapshot();
			expect(saved.scrollOffset).toBeGreaterThan(0);
			expect(root.scroll()?.by).toBe("start");
			const painted = sheet.text();
			sheet.handleInput("G");
			expect(sheet.text()).not.toBe(painted);
			nav.restoreNavigation(saved);
			expect(sheet.text()).toBe(painted);
			expect(nav.navigationSnapshot()).toEqual(saved);
			sheet.handleInput("\x05");
			expect(root.scroll()?.by).toBe("line-down");
		} finally {
			sheet.dispose();
		}
	});
	it("keeps the terminal rendering", () => {
		const sheet = mountLayer(
			() =>
				AutoresearchSheet({ runtime: runtime([result(1, 24, "keep"), result(2, 20, "keep")]), onClose: () => {} }),
			{ columns: 100 },
		);
		try {
			const lines = sheet.text();
			expect(lines).toContain("autoresearch: Speed up the parser");
			expect(lines).toContain("Best: 20ms (#2)");
		} finally {
			sheet.dispose();
		}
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
