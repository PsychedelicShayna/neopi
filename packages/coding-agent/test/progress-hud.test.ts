import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type { DownloadActivity } from "../src/downloads/activity";
import { BackgroundCompactionModel, ProgressHud, ProgressHudModel } from "../src/ui/dock";

function activity(overrides: Partial<DownloadActivity>): DownloadActivity {
	return { id: 1, label: "SmolLM2-135M", state: "running", ...overrides };
}

// The five static rendering cases live alongside the other dock looks. Exercise
// their time boundaries here, including changes that should not request a frame.
describe("download HUD publication", () => {
	let model: ProgressHudModel;
	beforeEach(() => {
		vi.useFakeTimers();
		model = new ProgressHudModel(new BackgroundCompactionModel(), () => false);
	});
	afterEach(() => {
		model.downloads.dispose();
		vi.useRealTimers();
	});

	it("requests no frame for steps of a row still inside its reveal window, then reveals the latest step", () => {
		const hud = model.downloads;
		const term = createTestTerminal(() => ({ main: ProgressHud({ model }) }), { columns: 100, rows: 4 });
		const publications: number[] = [];
		const stop = createRoot(dispose => {
			effect(() => {
				const rows = hud.rows();
				publications.push(rows[0]?.activity.loaded ?? -1);
			});
			return dispose;
		});
		try {
			for (let loaded = 0; loaded < 20; loaded++) {
				hud.update(activity({ label: "Optimizing skills", unit: "steps", loaded, total: 40 }));
			}
			vi.advanceTimersByTime(149);
			expect(publications).toEqual([-1]);
			vi.advanceTimersByTime(1);
			expect(publications).toEqual([-1, 19]);
			term.render();
			expect(term.screen().join("\n").trim()).toMatch(/ 19\/40$/);
			hud.update(activity({ label: "Optimizing skills", unit: "steps", loaded: 20, total: 40 }));
			expect(publications).toEqual([-1, 19, 20]);
		} finally {
			stop();
			term.dispose();
		}
	});

	it("keeps the described rows while only a hidden row changes", () => {
		const hud = model.downloads;
		hud.update(activity({ loaded: 1, total: 100 }));
		vi.advanceTimersByTime(200);
		const shown = hud.rows();
		expect(shown.map(row => row.activity.id)).toEqual([1]);
		hud.update(activity({ id: 2, label: "Optimizing skills", unit: "steps", loaded: 1, total: 40 }));
		hud.update(activity({ id: 2, label: "Optimizing skills", unit: "steps", loaded: 2, total: 40 }));
		expect(hud.rows()).toBe(shown);
		vi.advanceTimersByTime(200);
		expect(hud.rows().map(row => row.activity.loaded)).toEqual([1, 2]);
	});

	it("drops a quick completion without a late flash and retains a failure with its reason", () => {
		const hud = model.downloads;
		hud.update(activity({ loaded: 0, total: 100 }));
		vi.advanceTimersByTime(50);
		hud.update(activity({ state: "done" }));
		vi.advanceTimersByTime(500);
		expect(hud.rows()).toEqual([]);
		hud.update(activity({ id: 2, state: "failed", error: "network down" }));
		vi.advanceTimersByTime(5_000);
		expect(hud.rows().map(row => row.activity.error)).toEqual(["network down"]);
		vi.advanceTimersByTime(5_000);
		expect(hud.rows()).toEqual([]);
	});
});
