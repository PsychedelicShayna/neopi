/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { BtwHistoryPanel } from "../../../../src/ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../../../src/ui/overlays/panels/btw-history-panel-model";

const records = ["first", "second"].map(id => ({ id, leafId: null, question: id, answer: id === "second" ? "needle" : "haystack",
	status: "complete" as const, createdAt: 1, updatedAt: 1 }));

test("history filters answers, parks a literal follow-up and restores only its original topic", () => {
	const copied: string[] = [];
	const create = () => new BtwHistoryModel({ records, onClose() {}, onCancel() {}, onCopy: record => copied.push(record.id),
		canFollowUp: () => true, onFollowUp: async () => true, terminalRows: () => 28 });
	const model = create();
	const term = createTestTerminal(() => ({ layer: <overlay onKey={key => model.key(key)} onPaste={paste => { model.paste(paste.text); return true; }}><BtwHistoryPanel model={model} /></overlay> }), { columns: 100, rows: 28 });
	try {
		term.focus(term.surface.layer()[0]!);
		term.press("/");
		term.paste("needle");
		term.press("enter");
		expect(model.selected()?.id).toBe("second");
		model.pick("first", true);
		expect(model.composer).toBeUndefined();
		model.action("copy-answer");
		expect(copied).toEqual(["second"]);
		model.action("follow-up");
		model.paste("j/c?");
		const state = model.navigationSnapshot();
		const reopened = create();
		reopened.restoreNavigation(state);
		expect(reopened.composer?.recordId).toBe("second");
		expect(reopened.composer?.draft.text).toBe("j/c?");
		reopened.update(records.slice(0, 1));
		expect(reopened.composer).toBeUndefined();
		expect(reopened.selected()).toBeUndefined();
		reopened.action("copy-answer");
		expect(copied).toEqual(["second"]);
		reopened.dispose();
	} finally {
		term.dispose();
		model.dispose();
	}
});
