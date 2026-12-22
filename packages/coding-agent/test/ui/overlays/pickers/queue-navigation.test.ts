import { expect, it } from "bun:test";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { QueueModeSelector, type QueueMode } from "../../../../src/ui/overlays/pickers/queue-mode-selector";
import { ShowImagesSelector } from "../../../../src/ui/overlays/pickers/show-images-selector";
import type { SheetNavigation } from "../../../../src/ui/overlays/pickers/select-sheet";
import { findKind, mountOverlay } from "../../../helpers/overlay-terminal";

it("restores queue selection without applying it and confirms a slash filter separately", () => {
	const previous = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
	const picks: QueueMode[] = [];
	let saved: SheetNavigation | undefined;
	const mount = () =>
		mountOverlay(() =>
			QueueModeSelector({
				current: "all",
				navigation: saved,
				onLeave: state => {
					saved = state;
				},
				onSelect: mode => picks.push(mode),
				onCancel() {},
			}),
		);
	let term = mount();
	const props = () => findKind(term.surface.layer()[0]!, "picker")!.props() as TspPickerProps;
	try {
		term.type("gg");
		expect(props().selected).toBe("one-at-a-time");
		term.dispose();
		term = mount();
		expect(props().selected).toBe("one-at-a-time");
		term.type("i");
		expect(props().query).toBeNull();
		term.type("/all");
		expect(props().query).toBe("all");
		term.press("enter");
		expect(picks).toEqual([]);
		term.press("enter");
		expect(picks).toEqual(["all"]);
	} finally {
		term.dispose();
		setMenuSearchVimMode(previous);
	}
});

it("restores the image choice without toggling it and applies only after leaving search", () => {
	let navigation: SheetNavigation | undefined;
	const picks: boolean[] = [];
	const mount = () =>
		mountOverlay(() =>
			ShowImagesSelector({
				current: true,
				navigation,
				onLeave: state => {
					navigation = state;
				},
				onSelect: value => picks.push(value),
				onCancel() {},
			}),
		);
	let term = mount();
	try {
		term.press("down");
		term.dispose();
		term = mount();
		expect((findKind(term.surface.layer()[0]!, "picker")!.props() as TspPickerProps).selected).toBe("no");
		term.type("/No");
		term.press("enter");
		expect(picks).toEqual([]);
		term.press("enter");
		expect(picks).toEqual([false]);
	} finally {
		term.dispose();
	}
});
