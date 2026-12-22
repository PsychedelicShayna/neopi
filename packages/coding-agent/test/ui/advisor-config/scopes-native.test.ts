import { expect, test } from "bun:test";
import { nativeShell } from "../../helpers/native-shell";
import { fullscreenMenuView } from "../../../src/modes/controllers/selector-views";
import { AuthorOverrideMemory } from "../../../src/modes/view-model/overlays/author-generation";
import { AdvisorScopes } from "../../../src/ui/overlays/advisor-config/scopes";
import type { AdvisorConfigFile } from "../../../src/modes/view-model/overlays/advisor-scopes";

test("Tern pins a nested project draft, saves only to that file, then applies once on request", async () => {
	await using ui = await nativeShell();
	const files: AdvisorConfigFile[] = (["user", "project", "project-omp"] as const).map(scope => ({
		scope,
		path: "/" + scope + "/WATCHDOG.yml",
		doc: { advisors: [{ name: scope }] },
	}));
	const disk = new Map(files.map(file => [file.path, structuredClone(file.doc)]));
	let applies = 0;
	const writes: string[] = [];
	const errors: string[] = [];
	const sf = ui.sf;
	ui.shell.overlays.show(() =>
		fullscreenMenuView(
			"advisor-config",
			AdvisorScopes({
				files,
				focus() {},
				deps: {
					resolveModel: () => undefined,
					getAvailableModels: () => [],
					scopedModels: [],
					defaultToolNames: new Set(),
					availableToolNames: [],
					mruOrder: [],
				},
				callbacks: {
					assertTarget() {},
					loadFile: async path => structuredClone(disk.get(path)!),
					saveFile: async (path, doc) => {
						writes.push(path);
						disk.set(path, structuredClone(doc));
					},
					apply: async () => {
						applies++;
					},
					notify: message => errors.push(message),
					close: () => ui.shell.overlays.closeAll(),
					author: { models: () => [], preview: () => undefined, memory: new AuthorOverrideMemory() },
					generateAdvisor: async () => {
						throw new Error("Unexpected generation");
					},
				},
			}),
		),
	);
	const action = (kind: string, act: string, value?: string) =>
		ui.send({ ev: "action", sf, id: ui.node(kind).id, act, value });
	expect(ui.node("picker").p.tab).toBe("global");
	action("picker", "tab", "session");
	expect(ui.node("picker").p.items).toContainEqual(expect.objectContaining({ id: "unavailable", disabled: true }));
	action("picker", "tab", "project");
	const path = files[2]!.path;
	ui.send({ ev: "activate", sf, id: ui.node("picker").id, item: path });
	action("picker", "tab", "global");
	await Bun.sleep(0);
	action("prefs", "page", "advisor:0");
	ui.send({ ev: "change", sf, id: ui.node("prefs").id, item: "name", value: "Nested draft" });
	expect(disk.get(path)!.advisors[0]!.name).toBe("project-omp");
	action("prefs", "saveOnly");
	await Bun.sleep(0);
	expect(writes).toEqual([path]);
	expect(disk.get(path)!.advisors[0]!.name).toBe("Nested draft");
	expect(applies).toBe(0);
	action("prefs", "apply");
	await Bun.sleep(0);
	expect(applies).toBe(1);
	expect(errors).toEqual([]);
	action("prefs", "close");
	expect(ui.node("picker").p.tab).toBe("project");
});

test("scope history restores the selected file's draft owner and blocks navigation through Save & apply", async () => {
	await using ui = await nativeShell();
	const path = "/workspace/.omp/WATCHDOG.toml";
	const draft = { advisors: [{ name: "Reader" }] };
	const row = draft.advisors[0];
	const gate = Promise.withResolvers<void>();
	const apply = Promise.withResolvers<void>();
	let blocked!: () => boolean;
	let saved: unknown;
	let state: import("../../../src/ui/overlays/advisor-config/scopes").AdvisorScopeState | undefined;
	const open = () =>
		ui.shell.overlays.show(() =>
			fullscreenMenuView(
				"advisor-config",
				AdvisorScopes({
					files: [{ scope: "project-omp", path, doc: structuredClone(draft) }],
					initial: state,
					onLeave: s => {
						state = s;
					},
					bindBlocked: b => {
						blocked = b;
					},
					focus() {},
					deps: {
						resolveModel: () => undefined,
						getAvailableModels: () => [],
						scopedModels: [],
						defaultToolNames: new Set(),
						availableToolNames: [],
						mruOrder: [],
					},
					callbacks: {
						assertTarget() {},
						loadFile: async () => draft,
						saveFile: async (file, doc) => {
							expect(file).toBe(path);
							saved = doc;
							await gate.promise;
						},
						apply: () => apply.promise,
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
	const first = open();
	const sf = ui.sf;
	ui.send({ ev: "action", sf, id: ui.node("picker").id, act: "tab", value: "project" });
	ui.send({ ev: "activate", sf, id: ui.node("picker").id, item: path });
	await Bun.sleep(0);
	ui.send({ ev: "change", sf, id: ui.node("prefs").id, item: "name", value: "Edited" });
	first.close();
	expect(state?.editor?.path).toBe(path);
	draft.advisors[0]!.name = "Later";
	open();
	expect(JSON.stringify(ui.node("prefs").p)).toContain("Edited");
	ui.send({ ev: "action", sf, id: ui.node("prefs").id, act: "save" });
	expect(blocked()).toBe(true);
	expect(saved).toBe(draft);
	expect(draft.advisors[0]).toBe(row);
	expect(row?.name).toBe("Edited");
	gate.resolve();
	await Bun.sleep(0);
	expect(blocked()).toBe(true);
	apply.resolve();
	await Bun.sleep(0);
	expect(blocked()).toBe(false);
});
