import { expect, it, beforeEach, afterEach } from "bun:test";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import type { WatchdogConfigDoc } from "../../../src/advisor/advisor-config-types";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { AdvisorConfigOverlay, type AdvisorNavigation } from "../../../src/ui/overlays/advisor-config/advisor-config";
import { nativeShell } from "../../helpers/native-shell";
let vim: boolean;
beforeEach(() => {
	vim = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => setMenuSearchVimMode(vim));
async function mount(doc: WatchdogConfigDoc = { advisors: [{ name: "Reviewer" }] }) {
	const ui = await nativeShell();
	const sf = ui.sf;
	const saved: WatchdogConfigDoc[] = [];
	let closed = 0,
		applied = 0;
	let nav!: AdvisorNavigation;
	ui.shell.overlays.show(() =>
		AdvisorConfigOverlay({
			scope: "project",
			doc,
			filePath: "/workspace/WATCHDOG.yaml",
			bindNavigation: n => {
				nav = n;
			},
			deps: {
				resolveModel: () => undefined,
				getAvailableModels: () => [],
				scopedModels: [],
				mruOrder: [],
				defaultToolNames: new Set(["read"]),
				availableToolNames: ["read", "write"],
			},
			callbacks: {
				save: async (_, d) => {
					saved.push(structuredClone(d));
				},
				apply: async () => {
					applied++;
				},
				close: () => {
					closed++;
				},
				notify: m => {
					throw Error(m);
				},
			},
		}),
	);
	const action = (kind: string, act: string, value?: string) =>
		ui.send({ ev: "action", sf, id: ui.node(kind).id, act, value });
	const change = (item: string, value: string | number | null) =>
		ui.send({ ev: "change", sf, id: ui.node("prefs").id, item, value });
	return {
		...ui,
		action,
		change,
		doc,
		nav,
		saved,
		get applied() {
			return applied;
		},
		get closed() {
			return closed;
		},
		key: (...keys: string[]) => {
			for (const k of keys) ui.type(k);
		},
	};
}
it("edits cadence from the native prefs page, saving defaults and inherit as omitted fields", async () => {
	await using h = await mount({ advisors: [{ name: "Reviewer", syncBacklog: "off" }] });
	h.action("prefs", "page", "advisor:0");
	h.change("reviewMode", "agent-end");
	h.change("reviewInterval", 3);
	h.change("reviewInterval", null);
	h.change("syncBacklog", "inherit");
	h.action("prefs", "save");
	await Bun.sleep(0);
	expect(h.saved[0]?.advisors).toEqual([{ name: "Reviewer", reviewMode: "agent-end" }]);
});
it("assigns a hidden identity immediately when adding an advisor", async () => {
	await using h = await mount({ advisors: [{ name: "Reviewer", id: "existing-advisor" }] });
	h.action("prefs", "add");
	const created = h.doc.advisors[1]!;
	expect(created.id).toBeTruthy();
	expect(created.id).not.toBe("existing-advisor");
	expect(JSON.stringify(h.node("prefs").p)).not.toContain(created.id!);
	expect(h.saved).toEqual([]);
	expect(h.applied).toBe(0);
});
it("has no ordinary delete row in ANSI or native prefs", async () => {
	await using h = await mount();
	h.action("prefs", "page", "advisor:0");
	const sections = h.node("prefs").p.sections as TspPrefsProps["sections"];
	expect(sections.flatMap(s => s.rows).some(r => r.id === "delete")).toBe(false);
	h.action("prefs", "delete", "delete");
	h.key("G", " ");
	expect(h.doc.advisors).toEqual([{ name: "Reviewer" }]);
	expect(h.nav.snapshot().screen.k).not.toBe("delete-confirm");
});
it("describes the confirmation as a native picker with Cancel selected", async () => {
	await using h = await mount();
	h.action("prefs", "page", "advisor:0");
	h.key("\x1b[3~");
	expect(h.node("picker").p).toMatchObject({
		title: 'Delete "Reviewer"?',
		subtitle: "/workspace/WATCHDOG.yaml",
		selected: "cancel",
	});
});
it.each(["focused picker", "confirmed picker", "confirmed prefs"])(
	"shows native roster search and clears it before closing through %s",
	async mode => {
		await using h = await mount();
		h.key("/");
		expect(h.node("picker").p.query).toBe("");
		h.key(..."Reviewer");
		expect(h.node("picker").p.query).toBe("Reviewer");
		if (mode !== "focused picker") h.key("\r");
		h.action(mode === "confirmed prefs" ? "prefs" : "picker", "close");
		expect(h.closed).toBe(0);
		expect(h.nav.snapshot().search).toMatchObject({ value: "", focused: false });
		expect(h.node("prefs").c).toEqual([]);
		h.action("prefs", "close");
		expect(h.closed).toBe(1);
	},
);
it("uses the advisor empty copy only until the model search has an invalid regex", async () => {
	await using h = await mount();
	h.action("prefs", "edit", "model");
	expect(h.node("picker").p.empty).toMatch(/no models/i);
	expect(h.node("picker").p.selected).toBeUndefined();
	h.key(..."/re:(");
	const picker = h.node("picker").p;
	expect(picker).toMatchObject({
		state: "error",
		query: "re:(",
		message: expect.stringMatching(/invalid regex/i),
		order: [],
	});
	expect(picker.selected).toBeUndefined();
	expect(picker.empty).toBeUndefined();
	expect((picker.actions as { id: string }[]).map(a => a.id)).toEqual(["close"]);
});
it("clears a confirmed native tools search before applying the selection", async () => {
	await using h = await mount();
	h.action("prefs", "edit", "tools");
	h.key("/", ..."write", "\r");
	expect(h.node("picker").p.query).toBe("write");
	h.action("picker", "apply");
	expect(h.nav.snapshot()).toMatchObject({ screen: { k: "tools" }, search: { value: "", focused: false } });
	h.action("picker", "apply");
	expect(h.nav.snapshot().screen.k).toBe("detail");
	expect(h.saved).toEqual([]);
	expect(h.applied).toBe(0);
});
