import { expect, it } from "bun:test";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { PlanReviewModel } from "../../../../src/ui/overlays/panels/plan-review-model";

it("protects a note from stale option clicks, printable bindings and remote picks", () => {
	const decisions: string[] = [];
	const model = new PlanReviewModel(
		"# Plan\n\nReview this text.",
		{
			options: [
				{ id: "execute", label: "Execute" },
				{ id: "keep", label: "Keep" },
			],
			externalEditorKey: "x",
		},
		{
			onPick: id => decisions.push(id),
			onCancel: () => decisions.push("cancel"),
			onAnnotationExternalEditor: () => decisions.push("external"),
		},
		{ theme: currentTheme, size: () => ({ columns: 100, rows: 40 }) },
	);
	const vim = getMenuSearchVimMode();
	try {
		setMenuSearchVimMode(false);
		model.key("j", "j", "j");
		expect(model.selected).toBe(0);
		setMenuSearchVimMode(true);
		model.key("j", "j", "j");
		expect(model.selected).toBe(1);
		const frame = model.frame(100, 40, currentTheme());
		const row = [...frame.optionRows.keys()][0]!;
		expect(frame.optionRows.get(row)).toBe(0);
		model.key("tab", undefined, "\t");
		model.key("a", "a", "a");
		expect(model.annotating).toBe(true);
		expect(model.key("x", "x", "x")).toBe(false);
		expect(model.frame(100, 40, currentTheme()).optionRows.size).toBe(0);
		model.pick("options", "o0", true);
		model.mouse(frame, { action: "press", button: "left", col: 1, row, mods: [] }, row, 1);
		expect(model.selectOption("execute")).toBe(false);
		expect(decisions).toEqual([]);
		model.key("escape", undefined, "\x1b");
		expect(model.selectOption("keep")).toBe(true);
		model.key("enter", undefined, "\r");
		expect(decisions).toEqual(["keep"]);
	} finally {
		setMenuSearchVimMode(vim);
	}
});
