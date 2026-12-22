/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { ApprovalDialog } from "../../../../src/ui/overlays/panels/approval-dialog";

it("interrupt denies an armed call without submitting or clearing its composer draft", () => {
	const events: string[] = [];
	let now = 0;
	const draft = {
		hasDraft: signal(true),
		handleInput: () => events.push("input"),
		handlePaste: () => events.push("paste"),
	};
	const term = createTestTerminal(() => ({ layer: <ApprovalDialog
		prompt="Allow tool: write"
		options={{ draft, now: () => now }}
		onApprove={() => events.push("approve")}
		onDeny={() => events.push("deny")}
	/> }));
	try {
		term.focus(term.surface.layer()[0]!);
		term.press("ctrl+enter");
		expect(events).toEqual([]);
		now = 1000;
		term.press("ctrl+c", { kind: "release" });
		expect(events).toEqual([]);
		term.press("ctrl+c");
		expect(events).toEqual(["deny"]);
	} finally {
		term.dispose();
	}
});
