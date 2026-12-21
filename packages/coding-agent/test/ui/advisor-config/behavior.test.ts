import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "bun:test";
import { bubblePaste } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { signal } from "@oh-my-pi/pi-tui";
import { nativeShell } from "../../helpers/native-shell";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import type { EffectiveAdvisorConfig, WatchdogConfigDoc } from "../../../src/advisor/advisor-config-types";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import {
	AdvisorConfigOverlay,
	type AdvisorDraftState,
	type AdvisorNavigation,
} from "../../../src/ui/overlays/advisor-config/advisor-config";
import type { AdvisorConfigCallbacks } from "../../../src/ui/overlays/advisor-config/model";
import { mountNode } from "../../../src/ui/shell";
import { initTheme } from "../../../src/ui/theme/service";
import { sendInput } from "../settings/harness";
const theme = currentTheme();
let vim: boolean;
let bindings: KeybindingsManager;
beforeAll(() => initTheme());
afterAll(() => setCurrentTheme(theme));
beforeEach(() => {
	bindings = getKeybindings();
	vim = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(vim);
	setKeybindings(bindings);
});
const enter = "\r",
	esc = "\x1b",
	del = "\x1b[3~",
	up = "\x1b[A",
	accept = "\x11",
	left = "\x1b[D";
const flush = () => Bun.sleep(0);
function mount(
	doc: WatchdogConfigDoc = { advisors: [{ name: "Reviewer" }] },
	callbacks: Partial<AdvisorConfigCallbacks> = {},
	initial?: AdvisorDraftState,
	effectiveRoster?: () => readonly EffectiveAdvisorConfig[],
) {
	const env = staticEnvironment(currentTheme());
	const saved: WatchdogConfigDoc[] = [];
	const notices: string[] = [];
	const visits: { page: string; previous: AdvisorDraftState }[] = [];
	let closed = 0,
		applied = 0;
	let nav!: AdvisorNavigation;
	const view = mountNode(
		() =>
			AdvisorConfigOverlay({
				scope: "project",
				filePath: "/workspace/WATCHDOG.yaml",
				doc,
				initial,
				bindNavigation: n => {
					nav = n;
				},
				onVisit: (previous, page) => visits.push({ page, previous }),
				deps: {
					effectiveRoster,
					resolveModel: () => undefined,
					getAvailableModels: () => [],
					defaultToolNames: new Set(["read", "grep", "glob"]),
					scopedModels: [],
					mruOrder: [],
					availableToolNames: ["read", "grep", "glob", "write"],
				},
				callbacks: {
					save: async (_, doc) => {
						saved.push(structuredClone(doc));
					},
					apply: async () => {
						applied++;
					},
					close: () => {
						closed++;
					},
					notify: m => notices.push(m),
					warn: m => notices.push(m),
					...callbacks,
				},
			}),
		"advisor config",
	);
	const key = (...keys: string[]) => {
		for (const raw of keys) sendInput(env, { root: view.node, height: 40 }, raw, 180);
	};
	const text = () =>
		paintNode(env, view.node, 180, 40)
			.rows.map(r => Bun.stripANSI(r))
			.join("\n");
	return {
		[Symbol.dispose]: view.dispose,
		key,
		text,
		saved,
		notices,
		visits,
		doc,
		nav,
		get closed() {
			return closed;
		},
		get applied() {
			return applied;
		},
		paste: (text: string) => bubblePaste([view.node], { text }),
		field: (name: string) => key("/", ...name, enter, "l"),
		save: async () => {
			key("G", up, enter);
			await flush();
			expect(applied).toBe(1);
			return saved[0]!.advisors;
		},
	};
}
it("preserves configured mode when accepting current selection and saving", async () => {
	using h = mount({ advisors: [{ name: "Reviewer", reviewMode: "agent-end", reviewInterval: 3 }] });
	h.key(enter);
	h.field("Review mode");
	expect(h.nav.snapshot().screen.k).toBe("review-mode");
	h.key(enter, esc, esc);
	expect(await h.save()).toEqual([{ name: "Reviewer", reviewMode: "agent-end", reviewInterval: 3 }]);
});
it("applies an explicit strict override through the picker and saves it", async () => {
	using h = mount();
	h.key(enter);
	h.field("Sync backlog");
	h.key("G", enter, esc, esc);
	expect(await h.save()).toEqual([{ name: "Reviewer", syncBacklog: "strict" }]);
});
it("clears an explicit override back to inherit", async () => {
	using h = mount({ advisors: [{ name: "Reviewer", syncBacklog: "off" }] });
	h.key(enter);
	h.field("Sync backlog");
	h.key(up, enter, esc, esc);
	expect(await h.save()).toEqual([{ name: "Reviewer" }]);
});
it("keeps a sync backlog edit on the seeded default row instead of discarding the roster", async () => {
	using h = mount({ advisors: [] });
	h.key(enter);
	h.field("Sync backlog");
	h.key("G", enter, esc, esc);
	expect(await h.save()).toEqual([{ id: expect.any(String), name: "default", syncBacklog: "strict" }]);
});
it("still drops the untouched seeded default row on save", async () => {
	using h = mount({ advisors: [] });
	expect(await h.save()).toEqual([]);
});
it("toggles primary reasoning in detail and saves an override on the implicit default", async () => {
	using h = mount({ advisors: [] });
	h.key(enter, "j", "j", enter, enter, enter, esc, "s");
	await flush();
	expect(h.saved[0]?.advisors).toEqual([{ id: expect.any(String), name: "default", includeThinking: false }]);
});
it("toggles the highlighted advisor with Space and saves it with s, all from the list", async () => {
	using h = mount({ advisors: [{ name: "alpha" }, { name: "beta" }] });
	h.key("j", " ", " ", " ", "s");
	await flush();
	expect(h.saved[0]?.advisors).toEqual([{ name: "alpha" }, { name: "beta", enabled: false }]);
});
it("treats Space as Enter on non-advisor rows", async () => {
	using h = mount();
	h.key(" ", "G", up, " ");
	await flush();
	expect(h.saved[0]?.advisors).toEqual([{ name: "Reviewer", enabled: false }]);
	expect(h.applied).toBe(1);
});
it("saves with s without applying, and applies saved changes once with a", async () => {
	using h = mount();
	h.key(" ", "s");
	await flush();
	expect(h.applied).toBe(0);
	expect(h.saved[0]?.advisors[0]?.enabled).toBe(false);
	h.key("a");
	await flush();
	h.key("a");
	await flush();
	expect(h.applied).toBe(1);
	expect(h.saved).toHaveLength(1);
	h.key(" ", "a");
	await flush();
	expect(h.saved[1]?.advisors[0]?.enabled).toBeUndefined();
	expect(h.saved).toHaveLength(2);
	expect(h.applied).toBe(2);
});
it("preserves a real default advisor carrying only maxNotesPerUpdate on save", async () => {
	using h = mount({ advisors: [{ name: "default", maxNotesPerUpdate: 2 }] });
	expect(await h.save()).toEqual([{ name: "default", maxNotesPerUpdate: 2 }]);
});
it("preserves a real default advisor carrying only scope or includeThinking on save", async () => {
	for (const entry of [
		{ name: "default", scope: "subagent" as const },
		{ name: "default", includeThinking: false },
		{ name: "default", scope: "subagent" as const, includeThinking: false },
	]) {
		using h = mount({ advisors: [entry] });
		expect(await h.save()).toEqual([entry]);
	}
});
it("keeps file warnings visible without the obsolete bottom scope button", () => {
	using h = mount({
		advisors: [{ name: "Reviewer" }],
		warnings: ['/workspace/WATCHDOG.yml: advisor "Bad\tName" dropped'],
	});
	expect(h.text()).toContain('advisor "Bad   Name" dropped');
	expect(h.text()).not.toContain("Scope: project");
});
it("renders the opening file's warnings inside the overlay without re-notifying", () => {
	using h = mount({ advisors: [{ name: "Good" }], warnings: ['/repo/WATCHDOG.yml: advisor "Bad" dropped — boom'] });
	expect(h.text()).toContain('advisor "Bad" dropped');
	expect(h.notices).toEqual([]);
});
it("saves shared-only repairs with the original document identity", async () => {
	const doc = { advisors: [], warnings: ["malformed source"] };
	let saved: WatchdogConfigDoc | undefined;
	let owner: WatchdogConfigDoc | undefined;
	using h = mount(doc, {
		save: async (_, d) => {
			owner = d;
			saved = structuredClone(d);
		},
	});
	h.key("j", "j", enter);
	h.paste("Repaired shared instructions");
	h.key(accept, "s");
	await flush();
	expect(owner).toBe(doc);
	expect(saved).toEqual({
		advisors: [],
		warnings: ["malformed source"],
		instructions: "Repaired shared instructions",
	});
	expect(doc.advisors).toHaveLength(1);
});
it("cancels literal search before closing, including short lists", () => {
	using h = mount();
	h.key("i");
	expect(h.nav.snapshot().search.focused).toBe(false);
	h.key("/", ..."hjkl/ g", esc);
	expect(h.nav.snapshot().search).toMatchObject({ value: "hjkl/ g", query: "", focused: true });
	expect(h.doc.advisors[0]?.enabled).toBeUndefined();
	h.key(esc);
	expect(h.nav.snapshot().search).toMatchObject({ value: "", focused: false });
	expect(h.closed).toBe(0);
	h.key(esc);
	expect(h.closed).toBe(1);
});
it("retains the name field and its parent filter without submitting on restore", () => {
	using h = mount();
	h.key(enter);
	h.field("Name");
	h.key(..."hjkl / draft", left);
	const state = h.nav.snapshot();
	expect(state.screen).toMatchObject({ k: "name", line: { text: "Reviewerhjkl / draft" } });
	using r = mount(undefined, {}, state);
	expect(r.nav.snapshot().screen).toEqual(state.screen);
	expect(r.visits).toEqual([]);
	r.key(esc);
	expect(r.nav.snapshot().search).toMatchObject({ query: "Name", focused: false });
	expect(h.visits.map(v => v.page)).toEqual(["detail:0", "name:0"]);
	expect(r.saved).toEqual([]);
	expect(r.applied).toBe(0);
});
it("keeps printable remapped cancel, submit, and edit keys literal in the name field", () => {
	using h = mount();
	h.key(enter, "l");
	setKeybindings(
		KeybindingsManager.inMemory({
			"tui.select.cancel": ["escape", "h"],
			"tui.input.submit": ["enter", "j"],
			"tui.editor.deleteCharBackward": "l",
		}),
	);
	h.key(..."hjkl/ ");
	expect(h.nav.snapshot().screen).toMatchObject({ k: "name", line: { text: "Reviewerhjkl/ " } });
	h.key(esc);
	expect(h.nav.snapshot().screen.k).toBe("detail");
});
it("restores a multiline safe prompt draft without saving or applying it", () => {
	using h = mount({ advisors: [{ name: "Reviewer", systemPrompt: "" }] });
	h.key(enter);
	h.field("System prompt");
	h.paste("hello\nhjkl / world");
	h.key(left);
	const state = h.nav.snapshot();
	expect(state.screen).toMatchObject({ k: "instructions", text: "hello\nhjkl / world" });
	using r = mount(undefined, {}, state);
	expect(r.nav.snapshot().screen).toEqual(state.screen);
	expect(r.nav.blocked()).toBe(false);
	expect(r.saved).toEqual([]);
	expect(r.applied).toBe(0);
});
it("restores pending tool checkboxes and keeps their cursor on the next toggle", () => {
	using h = mount();
	h.key(enter);
	h.field("Tools");
	h.key("j", "j", "j", " ");
	const state = h.nav.snapshot();
	expect(state.screen).toMatchObject({ k: "tools", cursor: 3, selected: ["read", "grep", "glob", "write"] });
	using r = mount(undefined, {}, state);
	r.key(" ");
	expect(r.nav.snapshot().screen).toMatchObject({ k: "tools", cursor: 3, selected: ["read", "grep", "glob"] });
	expect(r.saved).toEqual([]);
});
it("moves the preview independently, preserves root panes as contexts and isolates gg", () => {
	using h = mount({
		advisors: [{ name: "Reviewer", instructions: "long\n".repeat(120) }],
		warnings: Array(40).fill("Warning"),
	});
	h.text();
	h.key("l", "\x05");
	expect(h.nav.snapshot()).toMatchObject({ previewFocused: true, previewScroll: 1, screen: { cursor: 0 } });
	h.key("G");
	expect(h.nav.snapshot().previewScroll).toBeGreaterThan(1);
	h.key("g", "g");
	expect(h.nav.snapshot().previewScroll).toBe(0);
	h.key("h", "j", "g", "l", "h", "g");
	expect(h.nav.snapshot().screen).toMatchObject({ cursor: 1 });
	h.key("g");
	expect(h.nav.snapshot().screen).toMatchObject({ cursor: 0 });
	expect(h.visits).toEqual([]);
});
it("does not delete on Space or l and retains the old advisor context before explicit deletion", () => {
	using h = mount();
	h.key(enter);
	expect(h.text()).not.toContain("Delete this advisor");
	h.key(del, "j", " ", "l");
	expect(h.doc.advisors[0]?.name).toBe("Reviewer");
	h.key(enter);
	const previous = h.visits.at(-1)!.previous;
	expect(previous.doc.advisors).toEqual([{ name: "Reviewer" }]);
	using r = mount(undefined, {}, previous);
	expect(r.nav.snapshot().screen).toMatchObject({ k: "delete-confirm", cursor: 0 });
	expect(r.nav.snapshot().doc.advisors[0]?.name).toBe("Reviewer");
	expect(h.saved).toEqual([]);
});
it("restores immutable draft data into the original opaque document owner before saving", async () => {
	using h = mount();
	h.key(" ");
	const state = h.nav.snapshot();
	h.key(" ");
	expect(state.doc.advisors[0]?.enabled).toBe(false);
	expect(state.docOwner).toBe(h.doc);
	const originalRow = h.doc.advisors[0];
	let saved: WatchdogConfigDoc | undefined;
	using r = mount(
		undefined,
		{
			save: async (_, d) => {
				saved = d;
			},
		},
		state,
	);
	r.key("s");
	await flush();
	expect(saved).toBe(h.doc);
	expect(saved?.advisors[0]).toBe(originalRow);
	expect(saved?.advisors[0]?.enabled).toBe(false);
});
it("blocks menu history while real save and apply operations are pending", async () => {
	const s = Promise.withResolvers<void>(),
		a = Promise.withResolvers<void>();
	using h = mount(undefined, { save: () => s.promise, apply: () => a.promise });
	h.key(" ", "s");
	expect(h.nav.blocked()).toBe(true);
	s.resolve();
	await flush();
	expect(h.nav.blocked()).toBe(false);
	h.key("a");
	expect(h.nav.blocked()).toBe(true);
	a.resolve();
	await flush();
	expect(h.nav.blocked()).toBe(false);
});
it("clones every field into an independent editable entry without saving or applying", () => {
	const doc: WatchdogConfigDoc = {
		instructions: "shared",
		advisors: [
			{
				id: "original-advisor",
				name: "Reviewer",
				model: "provider/model:high",
				tools: ["read", "write"],
				instructions: "specialization",
				systemPrompt: "baseline",
				enabled: false,
				includeThinking: false,
				maxNotesPerUpdate: 7,
				reviewMode: "agent-end",
				reviewInterval: 3,
				syncBacklog: "strict",
			},
		],
	};
	const original = structuredClone(doc.advisors[0]!);
	using h = mount(doc);
	h.key("c");
	expect(doc.advisors).toEqual([original, { ...original, id: expect.any(String), name: "Reviewer (copy)" }]);
	expect(doc.advisors[1]!.id).not.toBe(original.id);
	expect(h.nav.snapshot().screen).toMatchObject({ k: "detail", index: 1 });
	h.key(enter, ..." variant", enter);
	doc.advisors[1]!.tools!.push("grep");
	expect(doc.advisors[0]).toEqual(original);
	expect(doc.advisors[1]!.name).toBe("Reviewer (copy) variant");
	h.key("c");
	expect(doc.advisors[2]!.name).toBe("Reviewer (copy) variant (copy)");
	expect(h.saved).toEqual([]);
	expect(h.applied).toBe(0);
});
it("avoids duplicate copy names and ignores clone/delete keys inside search", () => {
	using h = mount({ advisors: [{ name: "Reviewer" }, { name: "Reviewer (copy)" }] });
	h.key("/", "c", del);
	expect(h.doc.advisors).toHaveLength(2);
	h.key("\x15", esc, esc, "g", "g", "c");
	expect(h.doc.advisors[1]?.name).toBe("Reviewer (copy) 2");
});
it.each(["Reviewer-copy", "REVIEWER / COPY", "Reviewer (copy)"])(
	"skips canonical copy identities already occupied by %s",
	existing => {
		using h = mount({ advisors: [{ name: "Reviewer" }, { name: existing }, { name: "reviewer-copy-2" }] });
		h.key("c");
		expect(h.doc.advisors.map(a => a.name)).toEqual(["Reviewer", "Reviewer (copy) 3", existing, "reviewer-copy-2"]);
	},
);
it("requires Delete and a cancel-first named confirmation, preserving save/apply semantics", () => {
	using h = mount({ advisors: [{ name: "Reviewer" }, { name: "Other" }] });
	h.key(del);
	expect(h.text()).toContain('Delete "Reviewer"?');
	expect(h.text()).toContain("/workspace/WATCHDOG.yaml");
	h.key(enter);
	expect(h.doc.advisors).toHaveLength(2);
	h.key(del, "j", " ");
	const pending = h.nav.snapshot();
	expect(h.doc.advisors).toHaveLength(2);
	h.key(esc, del, enter);
	expect(h.doc.advisors).toHaveLength(2);
	using r = mount(undefined, {}, pending);
	r.key(enter);
	expect(h.doc.advisors).toHaveLength(2);
	r.key(enter, del, "j", enter);
	expect(h.doc.advisors).toEqual([{ name: "Other" }]);
	expect(r.saved).toEqual([]);
	expect(r.applied).toBe(0);
});
it("does not discard unsaved overlay edits", async () => {
	let opened = false;
	using h = mount(undefined, {
		openConfigFile: async () => {
			opened = true;
		},
	});
	h.key(" ", "\x07");
	await flush();
	expect(opened).toBe(false);
	expect(h.notices).toEqual([expect.stringMatching(/save/i)]);
	expect(h.doc.advisors[0]?.enabled).toBe(false);
});
it("leaves Ctrl-G assigned to an existing overlay action", () => {
	let opened = false;
	setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "ctrl+g" }));
	using h = mount(undefined, {
		openConfigFile: async () => {
			opened = true;
		},
	});
	h.key("\x07");
	expect(opened).toBe(false);
	expect(h.closed).toBe(1);
});
it("shows ancestor and user sources in both renderers without copying them into the edited file", async () => {
	const roster = signal<EffectiveAdvisorConfig[]>([
		{ name: "Velvet", sourceFile: "/workspace/WATCHDOG.yml", scope: "project" },
		{ name: "Native", sourceFile: "/workspace/.omp/WATCHDOG.yaml", scope: "project", enabled: false },
		{ name: "User", sourceFile: process.env.HOME + "/.omp/agent/WATCHDOG.yml", scope: "user" },
	]);
	const doc = { advisors: [{ name: "Local" }] };
	let saved: WatchdogConfigDoc | undefined;
	using h = mount(
		doc,
		{
			save: async (_, d) => {
				saved = structuredClone(d);
				roster.set(roster().slice(1));
			},
		},
		undefined,
		roster,
	);
	for (const row of [
		"Velvet · enabled · project · /workspace/WATCHDOG.yml",
		"Native · disabled · project · /workspace/.omp/WATCHDOG.yaml",
		"User · enabled · user · ~/.omp/agent/WATCHDOG.yml",
	])
		expect(h.text()).toContain(row);
	await using ui = await nativeShell();
	ui.shell.overlays.show(() =>
		AdvisorConfigOverlay({
			scope: "project",
			doc,
			deps: {
				effectiveRoster: roster,
				resolveModel: () => undefined,
				getAvailableModels: () => [],
				scopedModels: [],
				mruOrder: [],
				availableToolNames: [],
				defaultToolNames: new Set(),
			},
			callbacks: {
				save: async () => {
					throw Error("unexpected save");
				},
				close() {},
				notify: m => {
					throw Error(m);
				},
			},
		}),
	);
	const sections = ui.node("prefs").p.sections as TspPrefsProps["sections"];
	const rows = sections.find(s => s.id === "effective-roster")!.rows;
	expect(rows.map(r => [r.label, r.hint, r.control])).toEqual([
		["Velvet", "project · /workspace/WATCHDOG.yml", { k: "switch", on: true }],
		["Native", "project · /workspace/.omp/WATCHDOG.yaml", { k: "switch", on: false }],
		["User", "user · ~/.omp/agent/WATCHDOG.yml", { k: "switch", on: true }],
	]);
	expect(rows.every(r => !!r.disabled)).toBe(true);
	h.key(" ", "s");
	await flush();
	expect(saved).toEqual({ advisors: [{ name: "Local" }] });
	expect(h.text()).not.toContain("Velvet");
	expect(h.text()).toContain("Native · disabled");
});
it("restores a menu-hosted draft caret and viewport without submitting", () => {
	using h = mount({ advisors: [{ name: "Reviewer", systemPrompt: "" }] });
	h.key(enter);
	h.field("System prompt");
	h.paste("first\nsecond\nthird\nfourth");
	setMenuSearchVimMode(false);
	using edit = mount(undefined, {}, h.nav.snapshot());
	edit.key(up, "\x01", "\x1b[C", "\x1b[C");
	const saved = edit.nav.snapshot();
	expect(saved.screen).toMatchObject({ k: "instructions", cursor: 15 });
	using r = mount(undefined, {}, saved);
	expect(r.nav.snapshot().screen).toEqual(saved.screen);
	r.key("X");
	expect(r.nav.snapshot().screen).toMatchObject({ text: "first\nsecond\nthXird\nfourth" });
	expect(r.saved).toEqual([]);
	expect(r.applied).toBe(0);
});
it("does not split a grapheme on vertical movement or restoring a stale menu offset", () => {
	using h = mount({ advisors: [{ name: "Reviewer", systemPrompt: "" }] });
	h.key(enter);
	h.field("System prompt");
	h.paste("a👩‍💻z\n1234");
	setMenuSearchVimMode(false);
	using edit = mount(undefined, {}, h.nav.snapshot());
	edit.key(up);
	const state = edit.nav.snapshot();
	expect(state.screen).toMatchObject({ k: "instructions", cursor: 1 });
	if (state.screen.k !== "instructions") throw Error();
	using r = mount(undefined, {}, { ...state, screen: { ...state.screen, cursor: 4 } });
	expect(r.nav.snapshot().screen).toMatchObject({ cursor: 1 });
	r.key("X");
	expect(r.nav.snapshot().screen).toMatchObject({ text: "aX👩‍💻z\n1234" });
	expect(r.saved).toEqual([]);
});
it("restores the visible instruction window while moving back up a long prompt", () => {
	using h = mount({ advisors: [{ name: "Reviewer", systemPrompt: "" }] });
	h.key(enter);
	h.field("System prompt");
	h.paste(Array.from({ length: 60 }, (_, i) => `line-${i}`).join("\n"));
	setMenuSearchVimMode(false);
	using edit = mount(undefined, {}, h.nav.snapshot());
	expect(edit.text()).toContain("line-59▏");
	edit.key(up);
	const before = edit.text();
	expect(before).toContain("line-58▏");
	expect(before).toContain("line-59");
	const state = edit.nav.snapshot();
	expect(state.editorTop).toBeGreaterThan(0);
	using r = mount(undefined, {}, state);
	expect(r.text()).toBe(before);
	expect(r.saved).toEqual([]);
	expect(r.applied).toBe(0);
});
