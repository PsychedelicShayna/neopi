import { afterEach, beforeEach, expect, test } from "bun:test";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import type { SheetNavigation } from "../../../../src/ui/overlays/pickers/select-sheet";
import { ThemeSelector } from "../../../../src/ui/overlays/pickers/theme-selector";
import { findKind, mountOverlay } from "../../../helpers/overlay-terminal";

test("history restores the theme cursor without applying its preview", () => {
	const previews: string[] = [];
	const applied: string[] = [];
	let navigation: SheetNavigation | undefined;
	const mount = () =>
		mountOverlay(() =>
			ThemeSelector({
				current: "dark",
				themes: ["dark", "light"],
				navigation,
				onPreview: id => previews.push(id),
				onSelect: id => applied.push(id),
				onCancel() {},
				onLeave: state => {
					navigation = state;
				},
			}),
		);
	let term = mount();
	const selected = () => (findKind(term.surface.layer()[0]!, "picker")!.props() as TspPickerProps).selected;
	expect(selected()).toBe("dark");
	term.type("j");
	expect(previews).toEqual(["light"]);
	term.dispose();
	expect(previews).toEqual(["light", "dark"]);
	term = mount();
	try {
		expect(selected()).toBe("light");
		expect(previews).toEqual(["light", "dark"]);
		expect(applied).toEqual([]);
		term.type("k");
		expect(selected()).toBe("dark");
		expect(previews).toEqual(["light", "dark", "dark"]);
		term.type("j");
		term.press("enter");
	} finally {
		term.dispose();
	}
	expect(applied).toEqual(["light"]);
	expect(previews.at(-1)).toBe("light");
});

test("localizes theme picker copy while applying the original theme id", () => {
	const previous = getLocale();
	try {
		setLocale("es");
		const applied: string[] = [];
		const term = mountOverlay(() =>
			ThemeSelector({
				current: "dark",
				themes: ["dark", "light"],
				onSelect: id => applied.push(id),
				onPreview() {},
				onCancel() {},
			}),
		);
		try {
			const output = term.screen().join("\n");
			expect(output).toContain("Tema");
			expect(output).toContain("(actual)");
			term.press("enter");
			expect(applied).toEqual(["dark"]);
		} finally {
			term.dispose();
		}
	} finally {
		setLocale(previous);
	}
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
