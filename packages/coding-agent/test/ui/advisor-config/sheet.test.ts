import { expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { TSP_KINDS } from "@oh-my-pi/pi-wire";
import { nativeShell } from "../../helpers/native-shell";
import { fullscreenMenuView } from "../../../src/modes/controllers/selector-views";
import { AuthorOverrideMemory } from "../../../src/modes/view-model/overlays/author-generation";
import { AdvisorScopes } from "../../../src/ui/overlays/advisor-config/scopes";
import type { EffectiveAdvisorConfig } from "../../../src/advisor/advisor-config-types";
async function open(aside: boolean, prefs: boolean) {
	const ui = await nativeShell(undefined, {
		features: aside ? ["aside", "settle"] : ["settle"],
		kinds: TSP_KINDS.filter(k => prefs || k !== "prefs"),
	});
	const path = "/workspace/user/WATCHDOG.toml";
	let name = "Before";
	const calls: string[] = [];
	const roster = signal<EffectiveAdvisorConfig[]>([]);
	const read = () => ({ advisors: [{ name }] });
	ui.shell.overlays.show(() =>
		fullscreenMenuView(
			"advisor-config",
			AdvisorScopes({
				aside: () => ui.shell.host?.feature("aside") ?? false,
				files: [{ scope: "user", path, doc: read() }],
				focus() {
					ui.shell.focus(ui.shell.overlays.top()!.node.children()[0]!);
				},
				deps: {
					effectiveRoster: roster,
					resolveModel: () => undefined,
					getAvailableModels: () => [],
					scopedModels: [],
					defaultToolNames: new Set(),
					availableToolNames: [],
					mruOrder: [],
				},
				callbacks: {
					assertTarget() {},
					loadFile: async file => {
						calls.push("load:" + file);
						return read();
					},
					openFile: async file => {
						calls.push("open:" + file);
						name = "After";
					},
					refreshRoster: async () => {
						calls.push("roster");
						roster.set([{ name: "Effective after", scope: "project", sourceFile: "/workspace/WATCHDOG.yml" }]);
					},
					saveFile: async () => {
						throw Error("unexpected save");
					},
					apply: async () => {
						throw Error("unexpected apply");
					},
					notify: m => {
						throw Error(m);
					},
					close: () => ui.shell.overlays.closeAll(),
					author: { models: () => [], preview: () => undefined, memory: new AuthorOverrideMemory() },
					generateAdvisor: async () => {
						throw Error("unexpected generation");
					},
				},
			}),
		),
	);
	ui.send({ ev: "activate", sf: ui.sf, id: ui.node("picker").id, item: path });
	await Bun.sleep(0);
	return { ...ui, calls, path };
}
it("docks as a side sheet like /settings only where the terminal draws prefs with aside", async () => {
	for (const [aside, prefs] of [
		[true, true],
		[false, true],
		[true, false],
	] as const) {
		await using ui = await open(aside, prefs);
		if (aside && prefs) {
			expect(ui.surface().mode).toBe("inline");
			expect(ui.surface().layer.map(n => n.k)).toContain("prefs");
		} else expect(ui.surface().mode).toBe("screen");
	}
});
it("reloads the selected scope and effective roster after external editing", async () => {
	await using ui = await open(true, true);
	expect(JSON.stringify(ui.node("prefs").p)).toContain("Before");
	ui.calls.length = 0;
	ui.type("\x07");
	await Bun.sleep(0);
	expect(ui.calls[0]).toBe("open:" + ui.path);
	expect(ui.calls).toContain("load:" + ui.path);
	expect(ui.calls).toContain("roster");
	const after = JSON.stringify(ui.node("prefs").p);
	expect(after).toContain("After");
	expect(after).toContain("Effective after");
	expect(after).not.toContain("Before");
});
