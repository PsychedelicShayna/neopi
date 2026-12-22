import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { DownloadActivity } from "@oh-my-pi/pi-coding-agent/downloads/activity";
import { DownloadActivityHud } from "@oh-my-pi/pi-coding-agent/modes/progress-hud";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

beforeAll(async () => {
	await initTheme(false);
});

const plain = (lines: readonly string[]): string => lines.map(line => Bun.stripANSI(line).trim()).join("\n");

function activity(overrides: Partial<DownloadActivity>): DownloadActivity {
	return { id: 1, label: "SmolLM2-135M", state: "running", ...overrides };
}

describe("download HUD", () => {
	let clock = 1_000_000;
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function hudAt(start: number): DownloadActivityHud {
		clock = start;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		return new DownloadActivityHud(() => {});
	}

	it("never shows a download that finishes inside the reveal window", () => {
		const hud = hudAt(1_000_000);
		hud.update(activity({ loaded: 0, total: 100 }));
		clock += 50;
		hud.update(activity({ state: "done" }));
		clock += 500;

		expect(hud.render(100)).toEqual([]);
		hud.dispose();
	});

	it("shows byte progress for a download that outlasts the reveal window", () => {
		const hud = hudAt(1_000_000);
		hud.update(activity({ loaded: 0, total: 271_165_812, detail: "model.safetensors" }));
		expect(hud.render(100)).toEqual([]);

		clock += 200;
		hud.update(activity({ loaded: 135_582_906, total: 271_165_812, detail: "model.safetensors" }));
		const row = plain(hud.render(100));

		expect(row).toContain("SmolLM2-135M · model.safetensors");
		expect(row).toMatch(/129\.\d+MB \/ 258\.\d+MB$/);
		hud.dispose();
	});

	it("keeps a failure visible with its reason", () => {
		const hud = hudAt(1_000_000);
		hud.update(activity({ label: "Chromium", total: 150_000_000, loaded: 1 }));
		clock += 200;
		hud.update(activity({ label: "Chromium", state: "failed", error: "GET https://storage.googleapis.com: 403" }));
		clock += 5_000;

		expect(plain(hud.render(120))).toContain("Chromium failed: GET https://storage.googleapis.com: 403");
		hud.dispose();
	});

	it("shows step progress as counts, not byte sizes", () => {
		const hud = hudAt(1_000_000);
		hud.update(activity({ label: "Optimizing skills", unit: "steps", loaded: 0, total: 12 }));
		clock += 200;
		hud.update(activity({ label: "Optimizing skills", unit: "steps", loaded: 3, total: 12 }));
		const row = plain(hud.render(100));

		expect(row).toContain("Optimizing skills");
		expect(row).toMatch(/ 3\/12$/);
		hud.dispose();
	});

	it("shows a lone step under its label without calling it a download", () => {
		const hud = hudAt(1_000_000);
		hud.update(activity({ label: "Optimizing MCP: github", unit: "steps" }));
		clock += 200;
		const row = plain(hud.render(100));

		expect(row).toContain("Optimizing MCP: github");
		expect(row).not.toContain("downloading");
		hud.dispose();
	});

	it("requests no frame for steps of a row still inside its reveal window, then reveals the latest step", () => {
		vi.useFakeTimers();
		try {
			clock = 1_000_000;
			vi.spyOn(Date, "now").mockImplementation(() => clock);
			let frames = 0;
			const hud = new DownloadActivityHud(() => {
				frames++;
			});
			for (let loaded = 0; loaded < 20; loaded++) {
				hud.update(activity({ label: "Optimizing skills", unit: "steps", loaded, total: 40 }));
			}
			expect(frames).toBe(0);

			clock += 150;
			vi.advanceTimersByTime(150);
			expect(frames).toBe(1);
			expect(plain(hud.render(100))).toMatch(/ 19\/40$/);

			hud.update(activity({ label: "Optimizing skills", unit: "steps", loaded: 20, total: 40 }));
			expect(frames).toBe(2);
			hud.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the described rows while only a hidden row changes", () => {
		const hud = hudAt(1_000_000);
		hud.update(activity({ id: 1, label: "SmolLM2-135M", loaded: 1, total: 100 }));
		clock += 200;
		const shown = hud.describe();
		hud.update(activity({ id: 2, label: "Optimizing skills", unit: "steps", loaded: 1, total: 40 }));
		hud.update(activity({ id: 2, label: "Optimizing skills", unit: "steps", loaded: 2, total: 40 }));
		expect(hud.describe()).toBe(shown);

		clock += 200;
		expect(hud.describe()).not.toBe(shown);
		hud.dispose();
	});
});
