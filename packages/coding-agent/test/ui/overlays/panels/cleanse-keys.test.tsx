/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { CleanseRun, CleansePanel } from "../../../../src/ui/overlays/panels/cleanse-panel";

test("cleanse interrupts live work and dismisses only after settlement", () => {
	const events: string[] = [];
	const run = new CleanseRun();
	const term = createTestTerminal(() => ({ layer: <CleansePanel run={run}
		onDismiss={() => events.push("dismiss")} onCancel={() => events.push("interrupt")} /> }));
	try {
		term.focus(term.surface.layer()[0]!);
		term.press("escape");
		term.press("ctrl+c", { kind: "release" });
		expect(events).toEqual([]);
		term.press("ctrl+c");
		expect(events).toEqual(["interrupt"]);
		run.finish("cancelled");
		term.press("ctrl+c");
		expect(events).toEqual(["interrupt"]);
		term.press("escape");
		expect(events).toEqual(["interrupt", "dismiss"]);
	} finally {
		term.dispose();
	}
});
