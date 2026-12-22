/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { BtwPanel, BtwPanelState } from "../../../../src/ui/overlays/panels/btw-panel";

test("Escape dismisses a streaming side answer; only an interrupt press cancels it", () => {
	const events: string[] = [];
	const state = new BtwPanelState();
	const term = createTestTerminal(() => ({ layer: <BtwPanel question="Side question" state={state}
		canFollowUp={() => false} onClose={() => events.push("close")} onCancel={() => events.push("cancel")} /> }));
	try {
		term.focus(term.surface.layer()[0]!);
		term.press("escape");
		term.press("ctrl+c", { kind: "release" });
		expect(events).toEqual(["close"]);
		term.press("ctrl+c");
		state.markComplete();
		term.press("ctrl+c");
		expect(events).toEqual(["close", "cancel"]);
	} finally {
		term.dispose();
	}
});
