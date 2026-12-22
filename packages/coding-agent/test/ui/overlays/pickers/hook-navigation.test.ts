import { expect, test } from "bun:test";
import { HookSelector } from "../../../../src/ui/overlays/pickers/hook-selector";
import { mountOverlay } from "../../../helpers/overlay-terminal";

test("hook search commits before selection and returns opaque values, not labels", () => {
	const answers: string[] = [];
	const term = mountOverlay(() =>
		HookSelector({
			title: "Choose",
			maxVisible: 3,
			disabledIndices: [1],
			options: ["one", "two", "three", { label: "four", value: "id4" }, "five"],
			onSelect: value => answers.push(value),
			onCancel: () => answers.push("cancel"),
		}),
	);
	try {
		term.type("/four");
		term.press("enter");
		expect(answers).toEqual([]);
		term.press("enter");
		expect(answers).toEqual(["id4"]);
		term.press("escape");
		term.press("down");
		term.press("enter");
		expect(answers).toEqual(["id4", "three"]);
	} finally {
		term.dispose();
	}
});
