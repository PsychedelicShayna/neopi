/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ExtensionDashboardRuntime } from "../../../../src/extensibility/inventory/extension-dashboard";
import type { Extension } from "../../../../src/extensibility/inventory/types";
import { ExtensionDashboard } from "../../../../src/ui/overlays/panels/extensions-dashboard";
import { ExtensionDashboardModel } from "../../../../src/ui/overlays/panels/extensions-dashboard-model";

const rule: Extension = {
	id: "rule:dirty", kind: "rule", name: "dirty", displayName: "dirty", path: "/tmp/dirty.md",
	source: { provider: "native", providerName: "Native", level: "native" }, state: "active", raw: { content: "rule body" },
};

test("extension filter and inspector cannot toggle a rule; a list toggle blocks history until live refresh settles", async () => {
	const gate = Promise.withResolvers<void>();
	let refreshes = 0;
	let disabled: string[] = [];
	const runtime: ExtensionDashboardRuntime = {
		getDisabledExtensions: () => disabled,
		setDisabledExtensions: ids => { disabled = ids; },
		getProviders: () => [{ id: "native", displayName: "Native", enabled: true, userSourceEnabled: true, foreignUserSource: false }],
		loadExtensions: async ids => [ids.includes(rule.id) ? { ...rule, state: "disabled", disabledReason: "item-disabled" } : rule],
		onRulesChanged: () => { refreshes++; return gate.promise; },
		toggleProvider: () => { throw Error("unexpected provider change"); },
		toggleUserSource: () => { throw Error("unexpected source change"); },
		persistMcpToggle: async () => { throw Error("unexpected MCP change"); },
		applyMcpToggle: async () => { throw Error("unexpected MCP change"); },
		subscribeMcpChanges: () => [],
	};
	const size = () => ({ columns: 100, rows: 28 });
	const model = await ExtensionDashboardModel.create({ runtime, terminal: { size, theme: currentTheme } });
	const term = createTestTerminal(() => ({ layer: <ExtensionDashboard model={model} /> }), size());
	try {
		term.focus(term.surface.layer()[0]!);
		term.type("/dirty");
		term.press("enter");
		expect(model.searchQuery).toBe("dirty");
		term.press("tab");
		expect(model.pane).toBe("inspector");
		term.press("space");
		term.press("tab");
		term.press("space", { kind: "release" });
		expect(disabled).toEqual([]);
		term.press("space");
		expect(disabled).toEqual([rule.id]);
		expect(refreshes).toBe(1);
		expect(model.blocksMenuHistory).toBe(true);
		gate.resolve();
		await Bun.sleep(0);
		expect(model.blocksMenuHistory).toBe(false);
		expect(model.list.selectedExtension()?.state).toBe("disabled");
		term.press("escape");
		expect(model.searchQuery).toBe("");
		term.type("/dir");
		const draft = model.navigationSnapshot();
		term.press("escape");
		model.restoreNavigation(draft);
		expect(model.list.editingSearch).toBe(true);
		expect(model.searchQuery).toBe("dir");
		term.press("escape");
		expect(model.searchQuery).toBe("");
		expect(refreshes).toBe(1);
		term.type("/re:^dirty dirty");
		expect(model.list.selectedExtension()?.id).toBe(rule.id);
		term.type("[");
		expect(model.searchQuery).toBe("re:^dirty dirty");
		expect(model.list.selectedExtension()?.id).toBe(rule.id);
		term.press("escape");
		expect(model.searchQuery).toBe("");
	} finally {
		gate.resolve();
		term.dispose();
		model.dispose();
	}
});
