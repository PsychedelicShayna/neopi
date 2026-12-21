import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { SessionSelectorEntry } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { initTheme } from "../../../src/ui/theme/service";
import { type MountedSessionSelector, mountSessionSelector, sessionEntry } from "../../helpers/session-selector";
import { SESSION_DELETE_REARM_MS } from "../../../src/ui/overlays/pickers/session-selector";

beforeAll(() => {
	initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Resolves once every delete the picker asked for has settled (its reaction runs first). */
async function deletes(onDelete: { mock: { results: { value: unknown }[] } }): Promise<void> {
	await Promise.allSettled(onDelete.mock.results.map(result => result.value));
}

function mount(onDelete: (session: SessionSelectorEntry) => Promise<boolean>): MountedSessionSelector {
	return mountSessionSelector({
		sessions: [
			sessionEntry("session-a", "Alpha", "2024-01-03T00:00:00Z"),
			sessionEntry("session-b", "Beta", "2024-01-02T00:00:00Z"),
		],
		onDelete,
	});
}

describe("session picker delete confirmation", () => {
	it("keeps the session visible and shows the error when delete fails after confirmation", async () => {
		const onDelete = vi.fn(async () => {
			throw new Error("disk failed");
		});
		const picker = mount(onDelete);

		picker.press("delete");
		expect(picker.screen()).toContain("Delete session?");
		expect(picker.screen()).toContain("Alpha");

		picker.press("enter");
		await deletes(onDelete);

		const screen = picker.screen();
		expect(onDelete).toHaveBeenCalledTimes(1);
		expect(screen).toContain("Error: disk failed");
		expect(screen).toContain("Alpha");
		expect(screen).toContain("Beta");
		expect(screen).not.toContain("Delete session?");
	});

	it("keeps the session visible when delete is canceled upstream", async () => {
		const onDelete = vi.fn(async () => false);
		const picker = mount(onDelete);

		picker.press("delete", "enter");
		await deletes(onDelete);

		const screen = picker.screen();
		expect(onDelete).toHaveBeenCalledTimes(1);
		expect(screen).toContain("Alpha");
		expect(screen).toContain("Beta");
		expect(screen).not.toContain("Error:");
	});

	it("removes the session row after a successful delete", async () => {
		const onDelete = vi.fn(async () => true);
		const picker = mount(onDelete);

		picker.press("delete", "enter");
		await deletes(onDelete);

		const screen = picker.screen();
		expect(onDelete).toHaveBeenCalledTimes(1);
		expect(screen).not.toContain("Alpha");
		expect(screen).toContain("Beta");
	});

	it("Backspace on an empty search query never requests a delete, and held Backspace cannot roll into Delete", async () => {
		const onDelete = vi.fn(async () => true);
		const picker = mount(onDelete);

		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		picker.press("backspace");
		expect(picker.screen()).not.toContain("Delete session?");
		now += SESSION_DELETE_REARM_MS - 1;
		picker.press("delete");
		expect(picker.screen()).not.toContain("Delete session?");
		expect(onDelete).not.toHaveBeenCalled();
		now += SESSION_DELETE_REARM_MS;
		picker.press("delete");
		expect(picker.screen()).toContain("Delete session?");
		expect(picker.screen()).toContain("Alpha");
		picker.press("enter");
		await deletes(onDelete);

		expect(onDelete).toHaveBeenCalledTimes(1);
		expect(picker.screen()).not.toContain("Alpha");
		expect(picker.screen()).toContain("Beta");
	});

	it("Backspace with a non-empty search query edits the query, not the session", async () => {
		const onDelete = vi.fn(async () => true);
		const picker = mount(onDelete);

		picker.press("/", ..."alpha");
		expect(picker.screen()).toContain("alpha");

		picker.press("backspace");
		await deletes(onDelete);

		const screen = picker.screen();
		expect(onDelete).not.toHaveBeenCalled();
		expect(screen).not.toContain("Delete session?");
		expect(screen).toContain("alph");
		expect(screen).not.toContain("alpha");
	});
});
