/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { AskDialog, AskDialogModel } from "../../../../src/ui/overlays/panels/ask-dialog";

test("multi-question Ask reviews selected answers and independent notes before sending once", async () => {
	const events: string[] = [];
	const model = new AskDialogModel(
		[
			{ id: "one", question: "First?", options: [{ label: "Yes" }, { label: "No" }] },
			{ id: "two", question: "Second?", multi: true, options: [{ label: "Red" }, { label: "Blue" }] },
		],
		{
			onSubmit: result =>
				events.push(
					result.kind === "submit"
						? JSON.stringify(result.results.map(item => [item.selectedOptions, item.notes]))
						: result.kind,
				),
			onCancel: () => events.push("cancel"),
			onPrompt: async () => "not selected",
		},
		{ releaseKeys: () => events.push("composer") },
	);
	const term = createTestTerminal(() => ({ layer: <AskDialog model={model} /> }), { columns: 100, rows: 32 });
	try {
		term.focus(term.surface.layer()[0]!);
		term.press("down");
		term.press("n");
		await Promise.resolve();
		term.press("up");
		term.press("enter");
		term.press("space");
		term.press("down");
		term.press("enter");
		expect(events).toEqual([]);
		expect(model.reviewing).toBe(true);
		expect(model.reviewLines().join("\n")).toContain("No: not selected");
		term.press("escape");
		expect(events).toEqual(["composer"]);
		term.press("enter", { kind: "release" });
		expect(events).toEqual(["composer"]);
		term.press("enter");
		model.action("cancel", "actions/cancel");
		expect(events).toEqual([
			"composer",
			JSON.stringify([
				[["Yes"], [{ option: "No", note: "not selected" }]],
				[["Red"], null],
			]),
		]);
	} finally {
		term.dispose();
	}
});
