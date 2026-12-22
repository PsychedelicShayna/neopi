import { expect, test } from "bun:test";
import { OmfgPanel, OmfgPanelState } from "../../../../src/ui/overlays/panels/omfg-panel";
import { mountLayer } from "../../../helpers/layer-terminal";

test("dismiss never aborts generation and interrupt never dismisses a settled rule", () => {
	const state = new OmfgPanelState();
	const events: string[] = [];
	const layer = mountLayer(
		() =>
			OmfgPanel({
				complaint: "rule",
				state,
				onCancel: () => events.push("interrupt"),
				onDismiss: () => events.push("dismiss"),
			}),
		{ focusKind: "col" },
	);
	try {
		layer.press("escape");
		expect(events).toEqual([]);
		layer.press("ctrl+c");
		expect(events).toEqual(["interrupt"]);
		state.markRejected();
		layer.press("ctrl+c");
		expect(events).toEqual(["interrupt"]);
		layer.press("escape");
		expect(events).toEqual(["interrupt", "dismiss"]);
	} finally {
		layer.dispose();
	}
});
