import { expect, it } from "bun:test";
import { adjacentScope, ScopeSection, type ScopeView } from "../src/components/scope-section";
import { dockedPicker, PICKER_KEY } from "../src/native/picker";
import type { SettingsFileScope } from "../src/overlays/settings-defs";

it("routes docked picker tabs and footer actions using their hoisted native keypath", () => {
	let scope: SettingsFileScope = "global";
	let locked = false;
	const view: ScopeView = {
		get scope() {
			return scope;
		},
		get isLocked() {
			return locked;
		},
		lockReason: undefined,
		requestScope(next) {
			if (!locked) scope = next;
		},
		cycleScope(delta) {
			this.requestScope(adjacentScope(scope, delta));
		},
	};
	const section = new ScopeSection(view);
	const described = dockedPicker({ ...section.pickerTabs(), actions: section.pickerActions() }).c?.[0];
	if (!described || !("k" in described) || described.k !== "picker") throw new Error("Expected a docked picker");
	const project = described.p?.tabs?.find(tab => tab.label === "Project");
	const previous = described.p?.actions?.find(action => action.label === "Previous scope");
	if (!project || !previous) throw new Error("Expected the Project tab and Previous scope action");
	const key = `^${described.key}`;
	const projectClick = { type: "action", key, act: "tab", value: project.id, mods: [] } as const;
	const previousClick = { type: "action", key, act: previous.id, mods: [] } as const;

	expect(section.handleNativeEvent(projectClick, "elsewhere")).toBe(false);
	expect(section.handleNativeEvent(projectClick, PICKER_KEY)).toBe(true);
	expect(section.pickerTabs().tab).toBe("project");
	expect(section.handleNativeEvent(previousClick, PICKER_KEY)).toBe(true);
	expect(section.pickerTabs().tab).toBe("global");
	locked = true;
	expect(section.handleNativeEvent(projectClick, PICKER_KEY)).toBe(true);
	expect(section.handleNativeEvent(previousClick, PICKER_KEY)).toBe(true);
	expect(section.pickerTabs().tab).toBe("global");
});
