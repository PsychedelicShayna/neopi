import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { t } from "@oh-my-pi/pi-utils/i18n";
import { AuthorOverrideMemory, type AuthorGenerationDeps } from "../src/overlays/author-generation";
import type { PersonaGenerationDeps, PersonaGenerationRequest } from "../src/overlays/persona-config";
import type { TUI } from "../src/index";
import {
	type PersonaConfigDoc,
	type PersonaConfigCallbacks,
	type PersonaConfigDeps,
	type PersonaConfigEntry,
	PersonaConfigOverlayComponent,
	type PersonaConfigVariant,
} from "../src/overlays/persona-config";
import { getThemeByName, setThemeInstance } from "../src/theme";
import { KeybindingsManager } from "../src/app-keybindings";
import { setKeybindings } from "../src/keybindings";
import type { SettingsFileScope } from "../src/overlays/settings-defs";

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const DELETE = "\x1b[3~";
const SPACE = " ";

function entry(name: string, fields: Partial<PersonaConfigEntry> = {}): PersonaConfigEntry {
	return {
		name,
		originalName: name,
		mode: "replace",
		sourceKind: "inline",
		content: `${name} text`,
		path: "",
		literal: "",
		inheritToTasks: false,
		...fields,
	};
}

function makeOverlay(
	doc: PersonaConfigDoc,
	variant: PersonaConfigVariant = "persona",
	deps: Partial<PersonaConfigDeps> = {},
	callbacks: Partial<PersonaConfigCallbacks> = {},
) {
	const lifecycle = { starts: 0, stops: 0 };
	const saved: PersonaConfigDoc[] = [];
	let closed = false;
	const overlay = new PersonaConfigOverlayComponent(
		{
			start() {
				lifecycle.starts++;
			},
			stop() {
				lifecycle.stops++;
			},
			terminal: { rows: 40, columns: 100 },
		} as unknown as TUI,
		{ variant, ...deps },
		doc,
		{
			save: async next => {
				saved.push(structuredClone(next));
				return "saved";
			},
			close: () => {
				closed = true;
			},
			requestRender: () => {},
			...callbacks,
		},
	);
	const press = (...keys: string[]) => {
		for (const key of keys) overlay.handleInput(key);
	};
	const frame = () => overlay.render(100).join("\n");
	return { overlay, saved, press, frame, lifecycle, isClosed: () => closed };
}

beforeAll(async () => {
	const loaded = await getThemeByName("dark");
	if (loaded) setThemeInstance(loaded);
});

beforeEach(() => setKeybindings(KeybindingsManager.inMemory()));
afterEach(() => setKeybindings(KeybindingsManager.inMemory()));

describe("PersonaConfigOverlayComponent", () => {
	it("Space activates the highlighted persona and s saves that selection", async () => {
		const { press, saved } = makeOverlay({ entries: [entry("alpha"), entry("beta")] });
		press(DOWN, SPACE, "s");
		await Bun.sleep(0);
		expect(saved.at(-1)).toMatchObject({ active: "beta", selectionChanged: true });
		press("s");
		await Bun.sleep(0);
		expect(saved.at(-1)?.active).toBe("beta");
		expect(saved.at(-1)?.selectionChanged).toBeUndefined();
		press(SPACE, "s");
		await Bun.sleep(0);
		expect(saved.at(-1)?.active).toBeUndefined();
		expect(saved.at(-1)?.selectionChanged).toBe(true);
	});

	it.each(["persona", "live"] as const)("accepts generated names when saving a %s draft", variant => {
		const { press, saved } = makeOverlay({ entries: [entry("iris (migrated) 2 (copy) 3")] }, variant);
		press(SPACE, "s");
		expect(saved[0]).toMatchObject({ active: "iris (migrated) 2 (copy) 3", selectionChanged: true });
	});

	it("deletes a persona only on the second Delete, and any other key cancels", async () => {
		const { press, saved } = makeOverlay({ entries: [entry("alpha"), entry("beta")], active: "alpha" });
		press(DELETE, DOWN);
		press("s");
		await Bun.sleep(0);
		expect(saved.at(-1)?.entries.map(e => e.name)).toEqual(["alpha", "beta"]);
		press(DELETE, DELETE, "s");
		await Bun.sleep(0);
		expect(saved.at(-1)?.entries.map(e => e.name)).toEqual(["alpha"]);
		expect(saved.at(-1)?.active).toBe("alpha");
		expect(saved.at(-1)?.selectionChanged).toBeUndefined();
	});

	it("refuses to save a literal-substitute persona without a literal", async () => {
		const { press, saved, frame } = makeOverlay({
			entries: [entry("alpha", { mode: "literal-substitute" })],
		});
		press("s");
		await Bun.sleep(0);
		expect(saved).toEqual([]);
		expect(frame()).toContain("needs a literal");
	});

	it("asks before discarding unsaved changes on Esc", () => {
		const { press, isClosed, frame } = makeOverlay({ entries: [entry("alpha")] });
		press(SPACE, ESC);
		expect(isClosed()).toBe(false);
		expect(frame()).toContain("Unsaved changes");
		press(ESC);
		expect(isClosed()).toBe(true);
	});

	it.each(["replace", "prepend", "append", "literal-substitute"] as const)(
		"clones a file-backed %s persona without changing its definition",
		async mode => {
			const original = entry("alpha", {
				mode,
				sourceKind: "file",
				content: "",
				path: "personas/alpha.md",
				literal: "replace this",
				inheritToTasks: true,
			});
			const { press, saved } = makeOverlay({ entries: [original] });
			press(ENTER, DOWN, DOWN, DOWN, DOWN, DOWN);
			if (mode === "literal-substitute") press(DOWN);
			press(DOWN, ENTER, ENTER, "s");
			await Bun.sleep(0);
			expect(saved.at(-1)?.entries[1]).toEqual({
				...original,
				name: "alpha-copy",
				originalName: undefined,
				sources: undefined,
				sourcesRaw: undefined,
			});
		},
	);

	it("locks editing and closing until an asynchronous save completes", async () => {
		const pending = Promise.withResolvers<string>();
		const doc: PersonaConfigDoc = { entries: [entry("alpha")] };
		let saves = 0;
		let closed = false;
		const overlay = new PersonaConfigOverlayComponent({} as TUI, { variant: "persona" }, doc, {
			save: () => {
				saves++;
				return pending.promise;
			},
			close: () => {
				closed = true;
			},
			requestRender: () => {},
		});
		overlay.handleInput(SPACE);
		overlay.handleInput("s");
		for (const key of [SPACE, DELETE, DELETE, ENTER, "s", ESC, ESC]) overlay.handleInput(key);
		expect(doc.entries).toHaveLength(1);
		expect(doc.active).toBe("alpha");
		expect(closed).toBe(false);
		expect(saves).toBe(1);
		pending.resolve("saved");
		await Bun.sleep(0);
		overlay.handleInput(SPACE);
		overlay.handleInput(ESC);
		expect(closed).toBe(false);
		expect(overlay.render(100).join("\n")).toContain("Unsaved changes");
	});

	it.each(["persona", "live"] as const)("renders terminal-safe %s preview fields", variant => {
		const { frame, press } = makeOverlay(
			{
				entries: [entry("alpha", { content: "before\tafter", mode: "literal-substitute", literal: "old\ttext" })],
			},
			variant,
		);
		expect(frame()).not.toContain("\t");
		press(ENTER);
		expect(frame()).not.toContain("\t");
		const file = makeOverlay(
			{
				entries: [entry("alpha", { sourceKind: "file", path: "folder\tname/persona.md" })],
			},
			variant,
		);
		expect(file.frame()).not.toContain("\t");
		file.press(ENTER);
		expect(file.frame()).not.toContain("\t");
	});

	it("keeps the live built-in default immutable but cloneable", async () => {
		const builtin = entry("default", { builtin: true, originalName: undefined, content: "bundled" });
		const { press, saved } = makeOverlay({ entries: [builtin] }, "live");
		press(DELETE, DELETE);
		// Detail rows for the built-in: Active, Instructions, Context sources, Clone to customize, Back.
		press(ENTER, DOWN, DOWN, DOWN, ENTER);
		press(ENTER); // accept the suggested "default-copy" name
		press("s");
		await Bun.sleep(0);
		const names = saved.at(-1)?.entries.map(e => e.name);
		expect(names).toEqual(["default", "default-copy"]);
		expect(saved.at(-1)?.entries[1]?.content).toBe("bundled");
	});

	it("edits the permanent Codex prompt, model, and voice without activating it for /live", async () => {
		const codex = entry("Codex", { builtin: true, editableBuiltin: true, originalName: undefined });
		const { press, saved } = makeOverlay({ entries: [entry("default", { builtin: true }), codex] }, "live");
		press(DOWN, DELETE, DELETE, ENTER, DOWN, ENTER, " Revised.", "\x11", DOWN, ENTER, "new-live-model", ENTER);
		press(DOWN, ENTER, "breeze", ENTER, "s");
		await Promise.resolve();
		expect(saved.at(-1)).toMatchObject({
			entries: [
				{ name: "default" },
				{ name: "Codex", content: "Codex text Revised.", liveModel: "new-live-model", liveVoice: "breeze" },
			],
		});
		expect(saved.at(-1)?.active).toBeUndefined();
	});

	it("appends client protocol lines once on a custom live persona", async () => {
		const protocol = "<client-protocol>\nFollow the labels.\n</client-protocol>\n";
		const first = makeOverlay({ entries: [entry("custom", { content: "Be concise.  \n" })] }, "live", {
			protocolLinesText: protocol,
			protocolMarker: "<client-protocol>",
		});
		first.press(ENTER, DOWN, DOWN, DOWN, DOWN, ENTER);
		expect(first.frame()).toContain("Client protocol lines appended");
		first.press("s");
		await Bun.sleep(0);
		expect(first.saved.at(-1)?.entries[0]?.content).toBe(`Be concise.\n\n${protocol}`);

		const existing = `Be concise.\n\n${protocol}`;
		const second = makeOverlay({ entries: [entry("custom", { content: existing })] }, "live", {
			protocolLinesText: protocol,
			protocolMarker: "<client-protocol>",
		});
		second.press(ENTER, DOWN, DOWN, DOWN, DOWN, ENTER);
		expect(second.frame()).toContain("Already present");
		second.press("s");
		await Bun.sleep(0);
		expect(second.saved.at(-1)?.entries[0]?.content).toBe(existing);
	});

	it("keeps disabled source choices fixed and saves enabled toggles", async () => {
		const sourceEntry = entry("custom", {
			sources: [
				{ key: "subagents", label: "Subagents", kind: "boolean", value: false },
				{
					key: "subagentMaxDepth",
					label: "Subagent max depth",
					kind: "choice",
					value: "1",
					options: [
						{ value: "1", label: "Direct children only" },
						{ value: "2", label: "2" },
					],
					enabledBy: "subagents",
				},
				{
					key: "effortAlerts",
					label: "Effort red alerts (catalog)",
					kind: "boolean",
					value: true,
				},
			],
		});
		const { press, saved, frame } = makeOverlay({ entries: [sourceEntry] }, "live");
		press(ENTER, DOWN, DOWN, DOWN, ENTER, DOWN);
		expect(frame()).toContain("(needs Subagents)");
		press(SPACE, "s");
		await Bun.sleep(0);
		expect(saved.at(-1)?.entries[0]?.sources?.[1]?.value).toBe("1");
		press("h");
		expect(frame()).toContain("Context sources");
	});

	it("creates and clones independent live source data", async () => {
		let factoryCalls = 0;
		const raw = { nested: { value: 1 } };
		const created = makeOverlay({ entries: [] }, "live", {
			newEntryContent: "instructions",
			newEntrySources: () => {
				factoryCalls++;
				return {
					fields: [{ key: "subagents", label: "Subagents", kind: "boolean", value: false }],
					raw,
				};
			},
		});
		created.press(ENTER, ENTER, "s");
		await Bun.sleep(0);
		expect(factoryCalls).toBe(1);
		expect(created.saved).toHaveLength(1);
		expect(created.saved.at(-1)?.entries[0]?.sources).toHaveLength(1);
		expect(created.saved.at(-1)?.entries[0]?.sourcesRaw).not.toBe(raw);

		const builtin = entry("default", {
			builtin: true,
			originalName: undefined,
			content: "bundled",
			sources: [{ key: "subagents", label: "Subagents", kind: "boolean", value: false }],
			sourcesRaw: { nested: { value: 1 } },
		});
		const cloned = makeOverlay({ entries: [builtin] }, "live");
		cloned.press(ENTER, DOWN, DOWN, ENTER, SPACE, "h", DOWN, ENTER, ENTER);
		cloned.press(DOWN, DOWN, DOWN, ENTER, SPACE, "s");
		await Bun.sleep(0);
		const saved = cloned.saved.at(-1);
		expect(saved?.entries[0]?.sources?.[0]?.value).toBe(true);
		expect(saved?.entries[1]?.sources?.[0]?.value).toBe(false);
		expect(saved?.entries[0]?.sources).not.toBe(saved?.entries[1]?.sources);
		expect(saved?.entries[0]?.sourcesRaw).not.toBe(saved?.entries[1]?.sourcesRaw);
	});

	it("keeps search literal, visits nested pages, and restores a safe field draft", () => {
		const { overlay, press, saved } = makeOverlay({ entries: [entry("hjkl"), entry("beta")] });
		const visits: { page: string; previous: unknown }[] = [];
		overlay.onNavigationVisit = (page, previous) => {
			visits.push({ page, previous });
		};
		press("/", "hjkl", ENTER, ENTER);
		expect(visits.at(-1)?.page).toBe("detail:0");
		const detail = overlay.navigationSnapshot();
		press("l", "\x15", "draft hjkl");
		const draft = overlay.navigationSnapshot();
		expect(draft.context.screen).toBe("name");
		const restored = makeOverlay({ entries: [entry("hjkl"), entry("beta")] });
		restored.overlay.restoreNavigation(draft);
		expect(restored.overlay.navigationSnapshot()).toEqual(draft);
		restored.press(ENTER, "s");
		expect(saved).toEqual([]);
		overlay.restoreNavigation(detail);
		expect(overlay.navigationSnapshot()).toEqual(detail);
		const count = visits.length;
		overlay.restoreNavigation(detail);
		expect(visits).toHaveLength(count);
	});

	it("uses h and Esc for parent, closes only at root, and keeps Space off Delete", () => {
		const nested = makeOverlay({ entries: [entry("alpha")] });
		nested.press(ENTER, "G", "k", SPACE);
		expect(nested.overlay.navigationSnapshot().doc.entries).toHaveLength(1);
		nested.press("h");
		expect(nested.overlay.navigationSnapshot().context.screen).toBe("list");
		nested.press(ENTER, ESC);
		expect(nested.isClosed()).toBe(false);
		expect(nested.overlay.navigationSnapshot().context.screen).toBe("list");
		nested.press(ESC);
		expect(nested.isClosed()).toBe(true);
	});
	it("preserves a registered multiline prompt draft without submitting it", () => {
		const original = makeOverlay({ entries: [entry("alpha")] });
		original.press(ENTER, "/", "Content", ENTER, ENTER, " draft hjkl");
		const snapshot = original.overlay.navigationSnapshot();
		expect(snapshot.context.screen).toBe("content");
		const restored = makeOverlay({ entries: [entry("alpha")] });
		restored.overlay.restoreNavigation(snapshot);
		expect(restored.overlay.navigationSnapshot()).toEqual(snapshot);
		expect(restored.saved).toEqual([]);
	});

	it("switches root preview contexts without visits and scrolls only the focused pane", () => {
		const { overlay, press, frame } = makeOverlay({
			entries: [
				entry("alpha", { content: Array.from({ length: 140 }, (_, index) => `Preview line ${index}`).join("\n") }),
				entry("beta"),
			],
		});
		const contentRows = frame().split("\n").length - 5;
		const list = overlay.navigationSnapshot().content;
		const visits: string[] = [];
		overlay.onNavigationVisit = page => visits.push(page);
		press("l", "j", "\x05");
		expect(overlay.navigationSnapshot()).toMatchObject({
			previewFocused: true,
			previewScroll: 2,
			context: { screen: "list" },
		});
		expect(overlay.navigationSnapshot().content).toEqual(list);
		expect(frame()).toContain("Preview");
		press("k", "\x19");
		expect(overlay.navigationSnapshot().previewScroll).toBe(0);
		press("\x04");
		expect(overlay.navigationSnapshot().previewScroll).toBe(Math.max(1, Math.floor(contentRows / 2)));
		press("\x1b[6~");
		expect(overlay.navigationSnapshot().previewScroll).toBe(Math.max(1, Math.floor(contentRows / 2)) + contentRows);
		press("\x1b[5~", "\x15");
		expect(overlay.navigationSnapshot().previewScroll).toBe(0);
		press("G");
		const end = overlay.navigationSnapshot().previewScroll;
		expect(end).toBeGreaterThan(0);
		press("j");
		expect(overlay.navigationSnapshot().previewScroll).toBe(end);
		press("g", "g");
		expect(overlay.navigationSnapshot().previewScroll).toBe(0);
		press("\x1b[F");
		expect(overlay.navigationSnapshot().previewScroll).toBe(end);
		press("\x1b[H");
		expect(overlay.navigationSnapshot().previewScroll).toBe(0);
		for (const [key, focused] of [
			["h", false],
			["\t", true],
			["\x10", false],
			["\x0e", true],
			["\x1b[Z", false],
			["\x1b[C", true],
			["\x1b[D", false],
		] as const) {
			press(key);
			expect(overlay.navigationSnapshot().previewFocused).toBe(focused);
		}
		expect(visits).toEqual([]);
		press("l", ENTER);
		expect(overlay.navigationSnapshot().context.screen).toBe("detail");
		expect(visits).toEqual(["detail:0"]);
	});

	it("retains parent filtering, caret, selection, viewport and preview focus on back and silent restore", () => {
		const { overlay, press, frame } = makeOverlay({
			entries: Array.from({ length: 80 }, (_, index) =>
				entry(`prefix-${index}`, { content: "Long preview\n".repeat(100) }),
			),
		});
		frame();
		press("/", "prefix", "\x1b[D", ENTER, "G");
		frame();
		press("l", "G");
		const parent = overlay.navigationSnapshot();
		press(ENTER, "h");
		expect(overlay.navigationSnapshot().content).toEqual(parent.content);
		expect(overlay.navigationSnapshot()).toMatchObject({ previewFocused: true, previewScroll: parent.previewScroll });
		const restored = makeOverlay(structuredClone(parent.doc));
		restored.overlay.restoreNavigation(parent);
		expect(restored.overlay.navigationSnapshot()).toEqual(parent);
		restored.press("/");
		expect(restored.overlay.navigationSnapshot()).toMatchObject({
			previewFocused: false,
			content: { filterFocused: true },
		});
	});

	it("owns gg once and resets the prefix on pane, field, mouse and restore transitions", () => {
		const { overlay, press, frame } = makeOverlay({
			entries: Array.from({ length: 80 }, (_, index) => entry(`entry-${index}`)),
		});
		frame();
		press("G", "g", "l", "h", "g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "close" });
		press("g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "entry:0" });
		press("G", "g", "/", ESC, ESC, "g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "close" });
		press("g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "entry:0" });
		press("G", "g", "\x1b[<35;90;2M", "g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "close" });
		const snapshot = overlay.navigationSnapshot();
		overlay.restoreNavigation(snapshot);
		press("g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "close" });
		press("g");
		expect(overlay.navigationSnapshot().content).toMatchObject({ selectedValue: "entry:0" });
	});

	it("keeps remapped printable actions literal in direct Inputs and leaves explicit exits intact", () => {
		setKeybindings(
			KeybindingsManager.inMemory({
				"tui.select.cancel": ["escape", "j"],
				"tui.input.submit": ["enter", "k"],
				"tui.editor.deleteCharBackward": ["backspace", "h"],
				"tui.editor.deleteCharForward": ["delete", "/"],
				"tui.select.nextContext": ["tab", "g"],
				"tui.select.prevContext": ["shift+tab", "l"],
			}),
		);
		const { overlay, press, saved } = makeOverlay({ entries: [entry("alpha")] });
		press(ENTER, ENTER, "\x15");
		for (const character of "hjklggG / ") press(character);
		expect(overlay.navigationSnapshot()).toMatchObject({
			context: { screen: "name" },
			content: { value: "hjklggG / " },
		});
		expect(saved).toEqual([]);
		press(ESC, ENTER, "\x15", "hjkl", ENTER);
		expect(overlay.navigationSnapshot()).toMatchObject({
			context: { screen: "detail" },
			doc: { entries: [{ name: "hjkl" }] },
		});
	});

	it("captures the pre-delete detail and never treats Space or l as removal approval", () => {
		const { overlay, press, saved } = makeOverlay({ entries: [entry("alpha"), entry("beta")] });
		const visits: { page: string; previous: unknown }[] = [];
		overlay.onNavigationVisit = (page, previous) => visits.push({ page, previous });
		press(ENTER, "G", "k", SPACE, "l");
		expect(overlay.navigationSnapshot().doc.entries).toHaveLength(2);
		press(ENTER);
		expect(overlay.navigationSnapshot().doc.entries.map(item => item.name)).toEqual(["beta"]);
		const previous = visits.at(-1)?.previous;
		expect(previous).toMatchObject({
			context: { screen: "detail", entryIndex: 0 },
			doc: { entries: [{ name: "alpha" }, { name: "beta" }] },
			content: { selectedValue: "delete" },
		});
		const count = visits.length;
		overlay.restoreNavigation(previous);
		expect(overlay.navigationSnapshot().doc.entries.map(item => item.name)).toEqual(["beta"]);
		expect(visits).toHaveLength(count);
		expect(saved).toEqual([]);
	});

	it("abandons inline removal on the first g instead of letting a later Delete confirm it", () => {
		const { overlay, press } = makeOverlay({ entries: [entry("alpha"), entry("beta")] });
		press(DELETE, "g", DELETE);
		expect(overlay.navigationSnapshot().doc.entries).toHaveLength(2);
		press(DELETE);
		expect(overlay.navigationSnapshot().doc.entries.map(item => item.name)).toEqual(["beta"]);
	});

	for (const scenario of [
		{ rows: 1, lines: 40, overflows: true },
		{ rows: 24, lines: 40, overflows: true },
		{ rows: 14, lines: 4, overflows: false },
	]) {
		it(`keeps the final preview content readable at G/End with ${scenario.rows} terminal rows`, () => {
			const originalRows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
			Object.defineProperty(process.stdout, "rows", { configurable: true, value: scenario.rows });
			try {
				const marker = "PERSONA-LAST-CONTENT";
				const { overlay, press } = makeOverlay({
					entries: [
						entry("reader", {
							content: Array.from({ length: scenario.lines }, (_, index) =>
								index === scenario.lines - 1 ? marker : `Preview line ${index}`,
							).join("\n"),
						}),
					],
				});
				const initial = overlay.render(100);
				expect(initial).toHaveLength(Math.max(14, scenario.rows));
				const contentRows = initial.length - 4 - (scenario.overflows ? 1 : 0);
				const selected = overlay.navigationSnapshot().content;
				const visits: string[] = [];
				overlay.onNavigationVisit = page => visits.push(page);
				press("l", "\x04");
				expect(overlay.navigationSnapshot().previewScroll).toBe(
					scenario.overflows ? Math.max(1, Math.floor(contentRows / 2)) : 0,
				);
				press("G");
				const end = overlay.navigationSnapshot().previewScroll;
				const lastContent = (): string => {
					const frame = overlay.render(100);
					return Bun.stripANSI(frame[frame.length - (scenario.overflows ? 5 : 4)] ?? "");
				};
				expect(lastContent()).toContain(marker);
				if (scenario.overflows) {
					expect(end).toBeGreaterThan(0);
					press("\x19");
					expect(lastContent()).not.toContain(marker);
					press("\x05");
					expect(lastContent()).toContain(marker);
				} else expect(Bun.stripANSI(overlay.render(100).join("\n"))).not.toContain("(end)");
				press("\x1b[5~");
				expect(overlay.navigationSnapshot().previewScroll).toBe(Math.max(0, end - contentRows));
				press("\x1b[6~");
				expect(lastContent()).toContain(marker);
				press("\x1b[H", "\x1b[F");
				expect(lastContent()).toContain(marker);
				expect(overlay.navigationSnapshot().content).toEqual(selected);
				expect(visits).toEqual([]);
			} finally {
				if (originalRows) Object.defineProperty(process.stdout, "rows", originalRows);
				else Reflect.deleteProperty(process.stdout, "rows");
			}
		});
	}
});

describe("persona generation through the author panel", () => {
	const author: AuthorGenerationDeps = {
		browserSource: {
			revision: 0,
			defaultThinkingLevel: "high",
			modelProviderOrder: [],
			knownRoleIds: [],
			mruOrder: [],
			modelPerf: new Map(),
			getModelRole: () => undefined,
			getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
			defaultRoleChain: () => [],
			resolveRoleValue: () => ({ model: undefined, explicitThinkingLevel: false }),
		},
		models: () => [],
		preview: () => ({ selector: "test/author", effort: ThinkingLevel.High }),
		memory: new AuthorOverrideMemory(),
	};
	function generator(generate: PersonaGenerationDeps["generate"]): PersonaGenerationDeps {
		return {
			author,
			references: async () => [
				{ id: "default", label: "Default live template" },
				{ id: "custom", label: "A creative existing prompt" },
			],
			generate,
		};
	}
	type Press = (...keys: string[]) => void;
	/** Brief row → multiline editor → Ctrl+Q keeps the brief and highlights Generate. */
	function writeBrief(press: Press, brief: string) {
		press("\x1b[H", ENTER, brief, "\x11");
	}
	/** References row → load → mark rows (Done is the top row) → back home. */
	async function markReferences(press: Press, rows: readonly number[]) {
		press("\x1b[H", DOWN, ENTER);
		await Bun.sleep(0);
		for (const row of rows) {
			press("\x1b[H");
			for (let i = 0; i <= row; i++) press(DOWN);
			press(SPACE);
		}
		press(ESC);
	}

	it.each([
		["template only", [0], ["default"]],
		["existing only", [1], ["custom"]],
		["combined", [0, 1], ["default", "custom"]],
	] as const)(
		"generates a live persona from %s with the author role and no model picker",
		async (_label, rows, expected) => {
			const requests: PersonaGenerationRequest[] = [];
			const doc = { entries: [entry("default", { builtin: true })] };
			const h = makeOverlay(doc, "live", {
				generation: generator(async request => {
					requests.push(request);
					return "New spoken instructions.";
				}),
				newEntrySources: () => ({
					fields: [{ key: "irc", label: "IRC", kind: "boolean", value: true }],
					raw: { irc: true },
				}),
			});
			h.press(DOWN, DOWN, ENTER);
			expect(h.frame()).toContain(t("overlaysModel.personaConfig.destinationLive", { scope: t("tui.scope.user") }));
			expect(h.frame()).toContain("test/author");
			await markReferences(h.press, rows);
			writeBrief(h.press, "A witty navigator");
			expect(requests).toHaveLength(0);
			h.press(ENTER);
			await Bun.sleep(0);
			expect(requests).toHaveLength(1);
			expect(requests[0]?.target).toEqual({ kind: "role" });
			expect(requests[0]?.references).toEqual([...expected]);
			expect(requests[0]?.description).toBe("A witty navigator");
			expect(doc.entries).toHaveLength(2);
			expect(h.saved).toHaveLength(0);
			expect(h.overlay.navigationSnapshot().context.screen).toBe("detail");
			// Enter immediately edits Name; only an explicit Save writes the draft, and it is never activated.
			h.press(ENTER, "\x15", "navigator", ENTER, DOWN, DOWN, ENTER);
			h.press(" Revised.", "\x11", "s");
			await Bun.sleep(0);
			expect(h.saved[0]?.entries[1]?.name).toBe("navigator");
			expect(h.saved[0]?.entries[1]?.content).toContain("Revised.");
			expect(h.saved[0]?.entries[1]?.sourcesRaw).toEqual({ irc: true });
			expect(h.saved[0]?.active).toBeUndefined();
		},
	);

	it("keeps references required for live generation", async () => {
		const requests: PersonaGenerationRequest[] = [];
		const h = makeOverlay({ entries: [] }, "live", {
			generation: generator(async request => {
				requests.push(request);
				return "unused";
			}),
		});
		h.press(DOWN, ENTER);
		writeBrief(h.press, "Brief only");
		h.press(ENTER);
		await Bun.sleep(0);
		expect(requests).toHaveLength(0);
		expect(h.frame()).toContain(t("overlaysModel.author.referenceRequired"));
	});

	it("adds ordinary persona generation that starts from a brief alone", async () => {
		const requests: PersonaGenerationRequest[] = [];
		const doc = { entries: [entry("reviewer")], active: "reviewer" };
		const h = makeOverlay(doc, "persona", {
			generation: generator(async request => {
				requests.push(request);
				return "Review with care.";
			}),
		});
		h.press(DOWN, DOWN, ENTER);
		expect(h.frame()).toContain(t("overlaysModel.personaConfig.destinationPersona", { scope: t("tui.scope.user") }));
		writeBrief(h.press, "A terse reviewer");
		h.press(ENTER);
		await Bun.sleep(0);
		expect(requests[0]?.references).toEqual([]);
		expect(requests[0]?.description).toBe("A terse reviewer");
		expect(doc.entries[1]?.content).toBe("Review with care.");
		expect(doc.active).toBe("reviewer");
		expect(h.saved).toHaveLength(0);
	});

	it("names the personality editing scope as the destination", () => {
		const h = makeOverlay(
			{ entries: [entry("work")], active: "work" },
			"personality",
			{ generation: generator(async () => "unused") },
			{ editingScope: () => "session" },
		);
		h.press(DOWN, DOWN, ENTER);
		expect(h.frame()).toContain(
			t("overlaysModel.personaConfig.destinationPersonality", {
				scope: t("tui.scope.session"),
			}),
		);
	});

	/** Opens generation on a one-entry personality list, marks the first reference and generates. */
	async function generatePersonality(press: Press) {
		press(DOWN, DOWN, ENTER);
		await markReferences(press, [0]);
		writeBrief(press, "A calm pilot");
		press(ENTER);
		await Bun.sleep(0);
	}

	it("pins a generated draft until Save: history can neither leave nor rewind it, and Save retires it", async () => {
		let cycles = 0;
		const doc = { entries: [entry("work")] };
		const h = makeOverlay(
			doc,
			"personality",
			{ generation: generator(async () => "Generated personality.") },
			{
				editingScope: () => "session",
				loadScope: async () => {
					cycles++;
					return structuredClone(doc);
				},
			},
		);
		const list = h.overlay.navigationSnapshot();
		expect(h.overlay.menuHistoryBlockedReason(undefined)).toBeUndefined();
		await generatePersonality(h.press);
		const draft = h.overlay.navigationSnapshot();
		expect(draft.context.screen).toBe("detail");
		const pending = t("overlaysModel.personaConfig.historyGeneratedDraft");
		expect(h.overlay.menuHistoryBlockedReason(undefined)).toBe(pending);
		expect(h.overlay.menuHistoryBlockedReason(list)).toBe(pending);
		expect(h.overlay.menuHistoryBlockedReason(draft)).toBeUndefined();
		h.overlay.restoreNavigation(list);
		expect(h.overlay.navigationSnapshot().doc.entries.map(item => item.name)).toEqual(["work", "generated-persona"]);
		expect(h.frame()).toContain(pending);
		h.press("\x13");
		await Bun.sleep(0);
		expect(cycles).toBe(0);
		h.press("s");
		await Bun.sleep(0);
		expect(h.saved.at(-1)?.entries.map(item => item.content)).toContain("Generated personality.");
		expect(h.overlay.menuHistoryBlockedReason(undefined)).toBeUndefined();
		expect(h.overlay.menuHistoryBlockedReason(draft)).toBeUndefined();
		h.overlay.restoreNavigation(draft);
		const after = h.overlay.navigationSnapshot();
		expect(after.context.screen).toBe("list");
		expect(after.generatedDraft).toBeUndefined();
		expect(after.dirty).toBe(false);
	});

	it("never resurrects a discarded generated draft in a fresh editor", async () => {
		const make = () =>
			makeOverlay(
				{ entries: [entry("work")] },
				"personality",
				{ generation: generator(async () => "Generated personality.") },
				{ editingScope: () => "project" },
			);
		const first = make();
		await generatePersonality(first.press);
		const discarded = first.overlay.navigationSnapshot();
		first.press(ESC, ESC, ESC);
		expect(first.isClosed()).toBe(true);
		const fresh = make();
		fresh.overlay.restoreNavigation(discarded);
		const state = fresh.overlay.navigationSnapshot();
		expect(state.doc.entries.map(item => item.name)).toEqual(["work"]);
		expect(state.dirty).toBe(false);
		expect(state.context.screen).toBe("list");
	});

	it("rejects restoring a snapshot into another scope or editor variant", () => {
		let scope: SettingsFileScope = "project";
		const scoped = makeOverlay({ entries: [entry("work")] }, "personality", {}, { editingScope: () => scope });
		const projectList = scoped.overlay.navigationSnapshot();
		scope = "session";
		const reason = t("overlaysModel.personaConfig.historyOtherScope", {
			scope: t("tui.scope.project"),
		});
		expect(scoped.overlay.menuHistoryBlockedReason(projectList)).toBe(reason);
		scoped.overlay.restoreNavigation({ ...projectList, doc: { entries: [entry("leaked")] }, dirty: true });
		expect(scoped.overlay.navigationSnapshot().doc.entries.map(item => item.name)).toEqual(["work"]);
		expect(scoped.frame()).toContain(reason);

		const persona = makeOverlay({ entries: [entry("reviewer")] }, "persona");
		const live = makeOverlay(
			{ entries: [entry("default", { builtin: true })] },
			"live",
			{},
			{ editingScope: () => "project" },
		);
		const personaSnapshot = persona.overlay.navigationSnapshot();
		expect(live.overlay.menuHistoryBlockedReason(personaSnapshot)).toBe(
			t("overlaysModel.personaConfig.historyOtherEditor"),
		);
		live.overlay.restoreNavigation(personaSnapshot);
		expect(live.overlay.navigationSnapshot().doc.entries.map(item => item.name)).toEqual(["default"]);
	});

	it("blocks scope cycling and history while mounted, and opening or cancelling records no visit", async () => {
		let cycles = 0;
		const doc = { entries: [entry("default", { builtin: true })] };
		const h = makeOverlay(
			doc,
			"live",
			{ generation: generator(async () => "unused") },
			{
				editingScope: () => "project",
				loadScope: async () => {
					cycles++;
					return structuredClone(doc);
				},
			},
		);
		const visits: string[] = [];
		h.overlay.onNavigationVisit = page => visits.push(page);
		const list = h.overlay.navigationSnapshot();
		h.press(DOWN, DOWN, ENTER);
		expect(visits).toEqual([]);
		expect(h.overlay.blocksMenuHistory).toBe(true);
		h.press("\x13");
		await Bun.sleep(0);
		expect(cycles).toBe(0);
		h.overlay.restoreNavigation(list);
		expect(h.frame()).toContain(t("overlaysModel.personaConfig.destinationLive", { scope: t("tui.scope.project") }));
		h.press(ESC);
		expect(visits).toEqual([]);
		expect(h.overlay.blocksMenuHistory).toBe(false);
		expect(h.frame()).not.toContain(
			t("overlaysModel.personaConfig.destinationLive", { scope: t("tui.scope.project") }),
		);
		h.press("\x13");
		await Bun.sleep(0);
		expect(cycles).toBe(1);
	});

	it("cancels in-flight generation without a late entry and retries after errors", async () => {
		const pending = Promise.withResolvers<string>();
		let request: PersonaGenerationRequest | undefined;
		let attempts = 0;
		const doc = { entries: [] };
		const h = makeOverlay(doc, "persona", {
			generation: generator(async value => {
				request = value;
				attempts++;
				if (attempts === 1) return pending.promise;
				throw new Error("Provider unavailable");
			}),
		});
		h.press(DOWN, ENTER);
		writeBrief(h.press, "Try this");
		h.press(ENTER);
		expect(request?.signal.aborted).toBe(false);
		h.press(ESC);
		expect(request?.signal.aborted).toBe(true);
		// Back in the panel with the brief intact, still locked.
		expect(h.overlay.blocksMenuHistory).toBe(true);
		pending.resolve("late response");
		await Bun.sleep(0);
		expect(doc.entries).toHaveLength(0);
		expect(h.frame()).toContain("Try this");
		h.press(ENTER);
		await Bun.sleep(0);
		expect(h.frame()).toContain("Provider unavailable");
		expect(doc.entries).toHaveLength(0);
	});

	it("aborts a pending run on teardown without callbacks or a late draft", async () => {
		const pending = Promise.withResolvers<string>();
		let request: PersonaGenerationRequest | undefined;
		const doc = { entries: [] };
		const h = makeOverlay(doc, "persona", {
			generation: generator(async value => {
				request = value;
				return pending.promise;
			}),
		});
		h.press(DOWN, ENTER);
		writeBrief(h.press, "Teardown");
		h.press(ENTER);
		h.overlay.leaveMenu();
		expect(request?.signal.aborted).toBe(true);
		expect(h.overlay.blocksMenuHistory).toBe(false);
		pending.resolve("late response");
		await Bun.sleep(0);
		expect(doc.entries).toHaveLength(0);
		expect(h.isClosed()).toBe(false);
	});
});

describe("standalone personality editor", () => {
	it("uses personality chrome, saves separately from apply and cycles scopes", async () => {
		const doc = { entries: [entry("friendly", { builtin: true }), entry("work")], active: "friendly" };
		let applied = "";
		let scope: SettingsFileScope = "project";
		const h = makeOverlay(
			doc,
			"personality",
			{},
			{
				apply: async next => {
					applied = next.active ?? "";
					return "applied";
				},
				editingScope: () => scope,
				loadScope: async next => {
					scope = next;
					return structuredClone(doc);
				},
			},
		);
		expect(h.frame()).toContain("Personalities");
		expect(h.frame()).not.toContain("Appearance");
		h.press(DOWN, "s");
		await Bun.sleep(0);
		expect(applied).toBe("");
		expect(h.saved).toHaveLength(1);
		h.press("a");
		await Bun.sleep(0);
		expect(applied).toBe("work");
		h.press("\x13");
		await Bun.sleep(0);
		expect(h.overlay.navigationSnapshot().scope).toBe("session");
	});
	it("asks only for the clone name and opens the multiline editor with copied content", async () => {
		let requested = "";
		const doc = {
			entries: [entry("friendly", { builtin: true, content: "First line\nSecond line" })],
			active: "friendly",
		};
		const h = makeOverlay(
			doc,
			"personality",
			{},
			{
				name: async initial => {
					requested = initial;
					return "my-voice";
				},
			},
		);
		h.press(ENTER, DOWN, DOWN, ENTER);
		await Bun.sleep(0);
		expect(requested).toBe("friendly-copy");
		expect(doc.entries[1]?.content).toBe("First line\nSecond line");
		expect(h.frame()).toContain("First line");
		expect(h.frame()).toContain("Second line");
	});
});

describe.each(["persona", "personality"] as const)("%s scope strip", variant => {
	it("cycles in Settings order without entering the pane-navigation focus order", async () => {
		let scope: SettingsFileScope = "global";
		const doc = { entries: [entry("work")] };
		let onRender: (() => void) | undefined;
		const h = makeOverlay(
			doc,
			variant,
			{},
			{
				editingScope: () => scope,
				requestRender: () => onRender?.(),
				loadScope: async next => {
					scope = next;
					return { entries: [entry(`only-${next}`)] };
				},
			},
		);
		const scopeLine = h.overlay.render(80)[1]!;
		expect(scopeLine.indexOf(t("tui.scope.user"))).toBeLessThan(scopeLine.indexOf(t("tui.scope.project")));
		expect(scopeLine.indexOf(t("tui.scope.project"))).toBeLessThan(scopeLine.indexOf(t("tui.scope.session")));
		const cx = {
			cols: 80,
			dark: true,
			reduceMotion: true,
			supports: () => true,
			feature: () => false,
		};
		const described = h.overlay.describe(cx);
		expect(described?.c?.[1]).toMatchObject({
			k: "row",
			key: "scope",
			c: [
				{ k: "text" },
				{
					k: "tabs",
					p: {
						active: "global",
						items: [{ id: "global" }, { id: "project" }, { id: "session" }],
					},
				},
			],
		});
		expect(described?.c?.[2]).toMatchObject({ k: "rule" });
		h.press("?");
		expect(h.overlay.describe(cx)).toMatchObject({ k: "card", p: { role: "omp.menu.vim-help" } });
		h.press("\x1b");
		expect(h.overlay.describe(cx)?.c?.[1]).toMatchObject({ key: "scope" });
		h.press("\t");
		expect(h.overlay.navigationSnapshot().previewFocused).toBe(true);
		expect(h.overlay.navigationSnapshot().scope).toBe("global");
		h.press("\x1b[Z", "\x1b[A", "\x1b[C");
		expect(h.overlay.navigationSnapshot().previewFocused).toBe(true);
		expect(h.overlay.navigationSnapshot().scope).toBe("global");
		for (const next of ["project", "session", "global"] as const) {
			const settled = Promise.withResolvers<void>();
			onRender = () => {
				if (!h.overlay.blocksMenuHistory && h.overlay.navigationSnapshot().scope === next) settled.resolve();
			};
			h.press("\x13");
			await settled.promise;
			expect(h.overlay.navigationSnapshot().scope).toBe(next);
			expect(h.frame()).toContain(`only-${next}`);
		}
	});

	it("rejects scope keys while a selected definition is open for editing", () => {
		let loads = 0;
		const doc = { entries: [entry("work")] };
		const h = makeOverlay(
			doc,
			variant,
			{},
			{
				editingScope: () => "project",
				loadScope: async () => {
					loads++;
					return { entries: [] };
				},
			},
		);
		h.press(ENTER, "\x13");
		expect(loads).toBe(0);
		expect(h.overlay.navigationSnapshot().scope).toBe("project");
		expect(h.overlay.navigationSnapshot().context.screen).toBe("detail");
		h.press(ESC, "\x13");
		expect(loads).toBe(1);
	});
});

it("labels a transcript-less Session persona as temporary settings", () => {
	const h = makeOverlay(
		{ entries: [entry("work")] },
		"persona",
		{},
		{
			temporarySession: true,
			editingScope: () => "session",
		},
	);
	expect(Bun.stripANSI(h.frame())).toContain(t("overlaysModel.advisorScopes.volatileSessionSettings"));
});

it("Back cannot restore deleted entries after saving within the same destination", async () => {
	const h = makeOverlay(
		{ entries: [entry("work")] },
		"persona",
		{},
		{
			historyTarget: "same-session",
			editingScope: () => "session",
		},
	);
	const before = h.overlay.navigationSnapshot();
	h.press(DELETE, DELETE, "s");
	await Promise.resolve();
	expect(h.overlay.blocksMenuHistory).toBe(false);
	expect(h.saved[0]?.entries).toEqual([]);
	h.overlay.restoreNavigation(before);
	h.press("s");
	expect(h.saved[1]?.entries).toEqual([]);
});

it("Back preserves ordinary unsaved edits and cannot leave their destination", () => {
	const h = makeOverlay(
		{ entries: [entry("work")] },
		"persona",
		{},
		{
			historyTarget: "same-session",
			editingScope: () => "session",
		},
	);
	const before = h.overlay.navigationSnapshot();
	h.press(SPACE);
	expect(h.overlay.navigationSnapshot().dirty).toBe(true);
	expect(h.overlay.menuHistoryBlockedReason(undefined)).toBe(t("overlaysModel.personaConfig.historyUnsavedChanges"));
	h.overlay.restoreNavigation(before);
	expect(h.overlay.navigationSnapshot()).toMatchObject({ dirty: true, doc: { active: "work" } });
});

it("removing the active scoped persona saves definitions without explicitly turning the persona off", async () => {
	const saved = Promise.withResolvers<PersonaConfigDoc>();
	const h = makeOverlay(
		{ entries: [entry("work")], active: "work" },
		"persona",
		{},
		{
			editingScope: () => "project",
			save: async doc => {
				saved.resolve(structuredClone(doc));
				return "saved";
			},
		},
	);
	h.press(DELETE, DELETE, "s");
	expect(await saved.promise).toMatchObject({ entries: [], inheritSelection: true });
});

describe.each(["persona", "personality", "live"] as const)("%s copy to another scope", variant => {
	it("saves an independent inactive definition before opening its name, and Esc keeps it", async () => {
		let scope: SettingsFileScope = "global";
		const original = entry("work", {
			definitionScope: "global",
			...(variant === "persona" ? { mode: "append" as const, inheritToTasks: true } : { builtin: true }),
			...(variant === "personality" ? { builtinContent: "preset" } : {}),
			...(variant === "live"
				? {
						editableBuiltin: true,
						liveModel: "model",
						liveVoice: "voice",
						sources: [{ key: "context", label: "Context", kind: "boolean" as const, value: true }],
						sourcesRaw: { nested: { value: 1 } },
					}
				: {}),
		});
		const before = structuredClone(original);
		const target: PersonaConfigDoc = { entries: [entry("work (copy)")], active: "work", inheritSelection: true };
		if (variant === "persona") target.reservedSelections = ["work (copy) 3"];
		const writes: PersonaConfigDoc[] = [];
		const gate = Promise.withResolvers<string>();
		const started = Promise.withResolvers<void>();
		const renamed = Promise.withResolvers<void>();
		let saving = false;
		const h = makeOverlay(
			{ entries: [original], active: "work" },
			variant,
			{},
			{
				editingScope: () => scope,
				requestRender: () => {
					if (saving && h.overlay.navigationSnapshot().context.screen === "name") renamed.resolve();
				},
				loadScope: async () => {
					throw new Error("must not switch before save");
				},
				copyScope: {
					load: async () => target,
					reservedNames: () => ["work (copy) 2"],
					save: async (doc, at) => {
						expect(at).toBe("session");
						writes.push(structuredClone(doc));
						started.resolve();
						return gate.promise;
					},
					commit: next => {
						scope = next;
					},
				},
			},
		);
		h.press("y", "p");
		expect(h.overlay.navigationSnapshot().context.screen).toBe("list");
		h.press("c");
		expect(h.overlay.blocksMenuHistory).toBe(true);
		h.overlay.handleNativeEvent({ type: "select", key: "scope/tabs", item: "session" });
		expect(scope).toBe("global");
		if (variant === "live") h.overlay.handleNativeEvent({ type: "activate", key: "list", item: "session" });
		else h.press(DOWN, ENTER);
		await started.promise;
		h.press(ENTER, ESC, "\x13");
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatchObject({ active: "work", inheritSelection: true });
		expect(writes[0]?.selectionChanged).toBeUndefined();
		const copied = writes[0]!.entries[1]!;
		expect(copied.name).toBe(variant === "persona" ? "work (copy) 4" : "work (copy) 3");
		expect(copied.content).toBe(original.content);
		for (const key of ["originalName", "builtin", "builtinContent", "editableBuiltin", "definitionScope"])
			expect(copied).not.toHaveProperty(key);
		if (variant === "persona") expect(copied).toMatchObject({ mode: "append", inheritToTasks: true });
		if (variant === "live") {
			expect(copied).toMatchObject({ liveModel: "model", liveVoice: "voice", sourcesRaw: original.sourcesRaw });
			expect(target.entries[1]?.sources?.[0]).not.toBe(original.sources?.[0]);
			expect(target.entries[1]?.sourcesRaw).not.toBe(original.sourcesRaw);
		}
		expect(scope).toBe("global");
		saving = true;
		gate.resolve("saved");
		await renamed.promise;
		expect(h.overlay.navigationSnapshot()).toMatchObject({
			scope: "session",
			dirty: false,
			context: { screen: "name", entryIndex: 1 },
			content: { value: copied.name },
		});
		h.press("\x15", "work", ENTER);
		expect(h.overlay.navigationSnapshot().context.screen).toBe("name");
		h.press(ESC);
		expect(h.overlay.navigationSnapshot()).toMatchObject({
			dirty: false,
			context: { screen: "detail", entryIndex: 1 },
		});
		expect(target.entries[1]?.name).toBe(copied.name);
		h.press(ENTER, "\x15", "custom", ENTER, "s");
		expect(h.saved[0]?.entries[1]).toMatchObject({ name: "custom", originalName: copied.name });
		expect(h.saved[0]?.active).toBe("work");
		expect(original).toEqual(before);
	});

	it("does not write a temporary session or redirect it to Project", async () => {
		const settled = Promise.withResolvers<void>();
		let loads = 0;
		let copying = false;
		const h = makeOverlay(
			{ entries: [entry("work")] },
			variant,
			{},
			{
				editingScope: () => "global",
				temporarySession: true,
				requestRender: () => {
					if (copying && !h.overlay.blocksMenuHistory) settled.resolve();
				},
				loadScope: async () => ({ entries: [] }),
				copyScope: {
					load: async () => {
						loads++;
						return { entries: [] };
					},
					save: async () => "saved",
					commit: () => {},
				},
			},
		);
		copying = true;
		h.press("c", DOWN, ENTER);
		await settled.promise;
		expect(h.frame()).toContain(t("overlaysModel.personaConfig.copyUnavailable"));
		expect(loads).toBe(0);
		expect(h.overlay.navigationSnapshot().scope).toBe("global");
	});

	it("keeps dirty and Settings-linked drafts pinned", () => {
		for (const pinned of [false, true]) {
			let loads = 0;
			const h = makeOverlay(
				{ entries: [entry("work")] },
				variant,
				{},
				{
					editingScope: () => "global",
					returnToSettings: pinned,
					loadScope: async () => ({ entries: [] }),
					copyScope: {
						load: async () => {
							loads++;
							return { entries: [] };
						},
						save: async () => "saved",
						commit: () => {},
					},
				},
			);
			if (!pinned) h.press(SPACE);
			h.press("c");
			expect(h.overlay.blocksMenuHistory).toBe(false);
			expect(h.overlay.navigationSnapshot()).toMatchObject({ scope: "global", dirty: !pinned });
			expect(loads).toBe(0);
		}
	});
});

it("does not submit a second Live copy when the saved destination cannot be reloaded", async () => {
	const finished = Promise.withResolvers<void>();
	let writes = 0;
	const h = makeOverlay(
		{ entries: [entry("work")] },
		"live",
		{},
		{
			editingScope: () => "global",
			loadScope: async () => ({ entries: [] }),
			requestRender: () => {
				if (writes && !h.overlay.blocksMenuHistory) finished.resolve();
			},
			copyScope: {
				load: async () => {
					if (writes) throw new Error("unavailable");
					return { entries: [] };
				},
				save: async (_doc, _scope, written) => {
					writes++;
					written();
					throw new Error("refresh failed");
				},
				commit: () => {},
			},
		},
	);
	h.press("c", ENTER);
	await finished.promise;
	expect(h.frame()).toContain("Copy saved");
	h.press("c");
	expect(h.overlay.blocksMenuHistory).toBe(false);
	expect(writes).toBe(1);
});

it.each(["success", "read", "write"] as const)("copies an origin file as inline content (%s)", async outcome => {
	let scope: SettingsFileScope = "project";
	const original = entry("work", { content: "", path: "prompt.md", sourceKind: "file" });
	const writes: PersonaConfigDoc[] = [];
	const finished = Promise.withResolvers<void>();
	let copying = false;
	const h = makeOverlay(
		{ entries: [original] },
		"persona",
		{},
		{
			requestRender: () => {
				if (copying && !h.overlay.blocksMenuHistory) finished.resolve();
			},
			editingScope: () => scope,
			loadScope: async () => ({ entries: [] }),
			readFileSource: async (path, from) => {
				expect(path).toBe("prompt.md");
				expect(from).toBe("project");
				if (outcome === "read") throw new Error("unreadable");
				return "Project instructions";
			},
			copyScope: {
				load: async () => ({ entries: [entry("work")] }),
				save: async doc => {
					if (outcome === "write") throw new Error("denied");
					writes.push(doc);
					return "saved";
				},
				commit: next => {
					scope = next;
				},
			},
		},
	);
	h.press("c", ESC);
	expect(h.overlay.blocksMenuHistory).toBe(false);
	copying = true;
	h.press("c", ENTER);
	await finished.promise;
	if (outcome === "success") {
		expect<SettingsFileScope>(scope).toBe("global");
		expect(writes[0]?.entries[1]).toMatchObject({
			name: "work (copy)",
			sourceKind: "inline",
			path: "",
			content: "Project instructions",
		});
	} else {
		expect(scope).toBe("project");
		expect(writes).toEqual([]);
		expect(h.frame()).toContain(outcome === "read" ? "unreadable" : "denied");
	}
	expect(original).toMatchObject({ sourceKind: "file", path: "prompt.md", content: "" });
});

it("opens a highlighted personality directly in the external editor", async () => {
	let text = "";
	const doc = { entries: [entry("custom", { content: "Existing multiline\ncontent" })], active: "custom" };
	const h = makeOverlay(doc, "personality", {
		externalEditor: async value => {
			text = value;
			return "Edited content";
		},
	});
	h.press("\x07");
	await Bun.sleep(0);
	expect(text).toBe("Existing multiline\ncontent");
	expect(h.lifecycle).toEqual({ starts: 1, stops: 1 });
	expect(doc.entries[0]?.content).toBe("Edited content");
	expect(h.frame()).toContain("Edited content");
});

it("keeps inherited personality deletion in its owning scope", async () => {
	const doc = { entries: [entry("inherited", { definitionScope: "global" })] };
	const h = makeOverlay(doc, "personality", {}, { editingScope: () => "project" });
	h.press(DELETE, DELETE);
	expect(doc.entries).toHaveLength(1);
	expect(h.frame()).toContain("Inherited from global");
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
