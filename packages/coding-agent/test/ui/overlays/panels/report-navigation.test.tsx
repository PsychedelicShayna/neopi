/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../../src/ui/keys/menu-navigation";
import { ReportPanel } from "../../../../src/ui/overlays/panels/report-panel";
import { mountLayer } from "../../../helpers/layer-terminal";

it("clamps End, scrolls back and restores the independent report position after help and remount", () => {
	const vim = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
	const viewport = { offset: 0 };
	let closed = 0;
	const mount = () => mountLayer(() => <ReportPanel title="Report" closeKey="Esc" viewport={viewport}
		body={<text text={Array.from({ length: 40 }, (_, i) => "Entry " + i).join("\n")} />}
		maxRows={() => 15} onClose={() => closed++} />, { focusKind: "col" });
	let panel = mount();
	try {
		panel.text();
		panel.handleInput("j"); panel.text();
		panel.press("ctrl+d"); panel.text();
		expect(viewport.offset).toBe(6);
		panel.handleInput("?"); panel.text(); panel.press("escape");
		expect(closed).toBe(0);
		expect(panel.text()).toContain("Entry 6");
		panel.dispose(); panel = mount();
		expect(panel.text()).toContain("Entry 6");
		panel.handleInput("G"); panel.text();
		expect(viewport.offset).toBe(30);
		panel.handleInput("k"); panel.text();
		expect(viewport.offset).toBe(29);
		panel.handleInput("gg"); panel.text();
		expect(viewport.offset).toBe(0);
		panel.press("escape");
		expect(closed).toBe(1);
	} finally { panel.dispose(); setMenuSearchVimMode(vim); }
});
