/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { SelectSheet } from "../../../../src/ui/overlays/pickers/select-sheet";

test("a stale confirmation cannot pick a removed, substituted or disabled target", () => {
	createRoot(dispose => {
		const picks: string[] = [];
		const items = signal<readonly TspPickerItem[]>([{ id: "a", label: "A" }]);
		const roots = resolveChildren(() => (
			<SelectSheet title="Targets" items={items} onCancel={() => {}} onPick={id => picks.push(id)} />
		));
		try {
			const picker = roots()[0]!.children()[0]!;
			const confirm = () => bubbleEvent([picker], { type: "action", key: "picker", act: "confirm", mods: [] });
			items.set([{ id: "b", label: "B" }, { id: "c", label: "C", disabled: "Unavailable" }]);
			confirm();
			bubbleEvent([picker], { type: "select", key: "picker", item: "c" });
			expect(picker.props()).toMatchObject({ selected: "c", actions: [{ id: "close" }] });
			confirm();
			bubbleEvent([picker], { type: "activate", key: "picker", item: "c" });
			expect(picks).toEqual([]);
			bubbleEvent([picker], { type: "select", key: "picker", item: "b" });
			expect(picker.props()).toMatchObject({ actions: [{ id: "confirm" }, { id: "close" }] });
			confirm();
			expect(picks).toEqual(["b"]);
		} finally {
			dispose();
		}
	});
});
