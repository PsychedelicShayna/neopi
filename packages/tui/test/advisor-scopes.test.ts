import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { beforeAll, describe, expect, it, beforeEach, afterEach } from "bun:test";
import type { TUI } from "../src/tui";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import type { DescribeContext, NativeNode } from "../src/native/node";
import type {
	AdvisorActivationSetScope,
	AdvisorActivationSetSource,
	AdvisorActivationSetState,
} from "../src/overlays/advisor-activation-sets";
import type {
	AdvisorConfig,
	AdvisorConfigCallbacks,
	AdvisorConfigDeps,
	WatchdogConfigDoc,
} from "../src/overlays/advisor-config";
import { AdvisorScopeOverlayComponent, type AdvisorConfigFile } from "../src/overlays/advisor-scopes";
import { type AuthorGenerationDeps, AuthorOverrideMemory, type AuthorTarget } from "../src/overlays/author-generation";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getThemeByName, setThemeInstance } from "../src/theme";

const deps: AdvisorConfigDeps = {
	getDefaultSystemPrompt: () => "Baseline",
	getAvailableModels: () => [],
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
	defaultToolNames: new Set(["read"]),
	scopedModels: [],
	availableToolNames: ["read"],
};
const authorModel = buildModel({
	id: "role-model",
	name: "Role model",
	provider: "example",
	api: "openai-completions",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: true,
	thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32768,
	maxTokens: 1024,
});
const alternateModel = { ...authorModel, id: "alternate", name: "Alternate model" };
const ONCE = { kind: "once", selector: "example/alternate", effort: Effort.High } as const;
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const author: Omit<AuthorGenerationDeps, "memory"> = {
	browserSource: deps.browserSource,
	models: () => [authorModel, alternateModel],
	preview: target =>
		target.kind === "once"
			? { selector: target.selector, effort: target.effort, model: alternateModel }
			: { selector: "example/role-model", effort: ThinkingLevel.Low, model: authorModel },
};
const cx: DescribeContext = { cols: 200, reduceMotion: false, dark: true, supports: () => true, feature: () => true };
const NEXT_SCOPE = "\x13"; // Legacy Ctrl+S (also how some terminals report the shifted chord).
const PREVIOUS_SCOPE = "\x1b[115;6u"; // Kitty Ctrl+Shift+S.
const undecorated = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");
const strip = (overlay: AdvisorScopeOverlayComponent) => overlay.render(240).map(undecorated).join("\n");
function scopeClick(overlay: AdvisorScopeOverlayComponent, label: string): string {
	const col = undecorated(overlay.render(240)[1]!).indexOf(label);
	expect(col).toBeGreaterThanOrEqual(0);
	return `\x1b[<0;${col + 1};2M`;
}
const settle = () => Bun.sleep(0);
function pickerProps(node: NativeNode): TspPickerProps {
	if (node.k === "picker") return node.p!;
	for (const child of node.c ?? []) {
		if ("k" in child) {
			try {
				return pickerProps(child);
			} catch {}
		}
	}
	throw new Error("No picker");
}

function fixture(
	userDoc: WatchdogConfigDoc = { advisors: [{ name: "User" }] },
	generateAdvisor?: AdvisorConfigCallbacks["generateAdvisor"],
	options: {
		withoutSession?: boolean;
		activationSets?: AdvisorActivationSetSource;
		beforeLoad?: () => Promise<void>;
		beforeSave?: () => Promise<void>;
	} = {},
) {
	const files: AdvisorConfigFile[] = [
		{ path: "/user/WATCHDOG.yaml", scope: "user", doc: userDoc },
		{ path: "/project/WATCHDOG.yml", scope: "project", doc: { advisors: [{ name: "Root", enabled: false }] } },
		{ path: "/project/nested/WATCHDOG.yml", scope: "project", doc: { advisors: [{ name: "Nested" }] } },
		{ path: "/project/.omp/WATCHDOG.yml", scope: "project-omp", doc: { advisors: [{ name: "Native" }] } },
		...(options.withoutSession
			? []
			: [
					{
						path: "/sessions/one/WATCHDOG.yml",
						scope: "session" as const,
						doc: { advisors: [{ name: "Session" }] },
					},
				]),
	];
	const disk = new Map(files.map(file => [file.path, structuredClone(file.doc)]));
	const writes: string[] = [];
	let applies = 0;
	let closes = 0;
	const prompts: string[] = [];
	const memory = new AuthorOverrideMemory();
	const overlay = new AdvisorScopeOverlayComponent(
		{ terminal: { rows: 40 }, requestRender: () => {} } as unknown as TUI,
		{ ...deps, author: { ...author, memory } },
		files,
		{
			loadFile: async path => {
				await options.beforeLoad?.();
				return structuredClone(disk.get(path)!);
			},
			saveFile: async (path, doc) => {
				await options.beforeSave?.();
				disk.set(path, structuredClone(doc));
				writes.push(path);
			},
			apply: async () => {
				applies++;
			},
			close: () => {
				closes++;
			},
			requestRender: () => {},
			notify: () => {},
			copyPrompt: prompt => {
				prompts.push(prompt);
			},
			generateAdvisor,
			activationSets: options.activationSets,
		},
	);
	const action = (act: string) => overlay.handleNativeEvent({ type: "action", key: "", act, mods: [] });
	const press = (...keys: string[]) => {
		for (const key of keys) overlay.handleInput(key);
	};
	const nativeScope = (value: string) =>
		overlay.handleNativeEvent({ type: "action", key: "", act: "tab", value, mods: [] });
	const select = (item: string) => overlay.handleNativeEvent({ type: "select", key: "", item });
	const activate = (item: string) => overlay.handleNativeEvent({ type: "activate", key: "", item });
	return {
		overlay,
		memory,
		press,
		files,
		disk,
		writes,
		prompts,
		action,
		nativeScope,
		select,
		activate,
		applies: () => applies,
		closes: () => closes,
	};
}

beforeAll(async () => {
	const theme = await getThemeByName("dark");
	if (!theme) throw new Error("Missing theme");
	setThemeInstance(theme);
});

describe("advisor file scopes", () => {
	it("cycles both directions from roster focus, with arrows as a legacy fallback", () => {
		const { overlay } = fixture();
		const scope = () => pickerProps(overlay.describe(cx)).tab;
		expect(scope()).toBe("global");
		expect(undecorated(overlay.render(240)[1]!)).not.toContain("›");
		for (const target of ["project", "session", "global"]) {
			overlay.handleInput(NEXT_SCOPE);
			expect(scope()).toBe(target);
		}
		for (const target of ["session", "project", "global"]) {
			overlay.handleInput(PREVIOUS_SCOPE);
			expect(scope()).toBe(target);
		}
		setMenuSearchVimMode(false);
		overlay.handleInput("\t");
		overlay.handleInput("\x1b[C"); // Tab and Right navigate panes, not scope.
		expect(scope()).toBe("global");
		overlay.handleInput("\x1b[D");
		overlay.handleInput("\x1b[A");
		overlay.handleInput("\x1b[D");
		expect(scope()).toBe("session");
		overlay.handleInput("\x1b[C");
		expect(scope()).toBe("global");
		setMenuSearchVimMode(true);
		overlay.handleInput("l");
		expect(scope()).toBe("project");
		overlay.handleInput("h");
		expect(scope()).toBe("global");
	});

	it("selects the same scopes by ANSI click, native tab, and native footer intents", () => {
		const f = fixture();
		const scope = () => pickerProps(f.overlay.describe(cx)).tab;
		f.overlay.handleInput(scopeClick(f.overlay, "Session"));
		expect(scope()).toBe("session");
		f.nativeScope("project");
		expect(scope()).toBe("project");
		f.overlay.handleNativeEvent({ type: "select", key: "scope/tabs", item: "global" });
		expect(scope()).toBe("global");
		f.action("scope-previous");
		expect(scope()).toBe("session");
		f.action("scope-next");
		expect(scope()).toBe("global");
		f.nativeScope("project-omp");
		expect(scope()).toBe("global");
		expect(f.writes).toEqual([]);
		expect(f.applies()).toBe(0);
	});

	it("labels exact Project paths and opens the same files without applying or moving anything", async () => {
		const f = fixture();
		f.overlay.handleInput(NEXT_SCOPE);
		const projectFiles = [f.files[1], f.files[2], f.files[3]];
		const items = pickerProps(f.overlay.describe(cx)).items!;
		expect(items.filter(item => item.detail).map(item => [item.label, item.id])).toEqual(
			projectFiles.map((file, i) => [i === 2 ? "● Project .omp" : "● Project root", file.path]),
		);
		expect(strip(f.overlay)).toContain("○ disabled Root");
		for (const [file, name] of [
			[f.files[1], "Root"],
			[f.files[3], "Native"],
		] as const) {
			f.activate(file.path);
			await settle();
			const editor = strip(f.overlay);
			expect(editor).toContain(file.path);
			expect(editor).toContain(name);
			f.overlay.handleInput("\x1b");
		}
		expect(f.writes).toEqual([]);
		expect(f.applies()).toBe(0);
	});

	it("keeps Session visible without artifacts and does not offer file writes there", async () => {
		const f = fixture(undefined, undefined, { withoutSession: true });
		const available = pickerProps(f.overlay.describe(cx)).tabs;
		expect(available?.map(tab => tab.label)).toEqual(["User", "Project", "Session"]);
		f.overlay.handleInput(PREVIOUS_SCOPE);
		const session = pickerProps(f.overlay.describe(cx));
		expect(session.tab).toBe("session");
		expect(session.items).toContainEqual(
			expect.objectContaining({ label: expect.stringContaining("No saved session"), disabled: true }),
		);
		expect(session.items?.map(item => item.id)).not.toContain("disable");
		expect(session.actions?.map(action => action.id)).not.toContain("toggle");
		f.action("toggle");
		await settle();
		expect(f.writes).toEqual([]);
	});

	it("keeps the active scope visible on a narrow terminal", () => {
		const { overlay } = fixture();
		overlay.handleInput(PREVIOUS_SCOPE);
		const row = undecorated(overlay.render(20)[1]!);
		expect(row).toContain("[ Session ]");
	});

	it("locks both key chords and pointer/native scope intents while filtering or in help", () => {
		const f = fixture();
		const click = scopeClick(f.overlay, "Project");
		const tryScopeChanges = () => {
			f.overlay.handleInput(NEXT_SCOPE);
			f.overlay.handleInput(PREVIOUS_SCOPE);
			f.overlay.handleInput(click);
			f.nativeScope("project");
			f.action("scope-previous");
		};
		f.overlay.handleInput("/");
		f.overlay.handleInput("U");
		tryScopeChanges();
		expect(pickerProps(f.overlay.describe(cx))).toMatchObject({ tab: "global", query: "U" });
		f.overlay.handleInput("\r");
		f.overlay.handleInput("?");
		tryScopeChanges();
		f.overlay.handleInput("?");
		expect(pickerProps(f.overlay.describe(cx))).toMatchObject({ tab: "global", query: "U" });
	});

	it("keeps scope pinned while loading or editing an exact file", async () => {
		const gate = Promise.withResolvers<void>();
		const f = fixture(undefined, undefined, { beforeLoad: () => gate.promise });
		const click = scopeClick(f.overlay, "Project");
		const tryScopeChanges = () => {
			f.overlay.handleInput(NEXT_SCOPE);
			f.overlay.handleInput(PREVIOUS_SCOPE);
			f.nativeScope("project");
			f.action("scope-next");
		};
		f.overlay.handleInput("\r"); // Immediate roster activation; no focus step.
		tryScopeChanges();
		f.overlay.handleInput(click);
		const loading = pickerProps(f.overlay.describe(cx));
		expect(loading.tab).toBe("global");
		expect(loading.actions?.map(action => action.id)).not.toContain("scope-next");
		gate.resolve();
		await settle();
		expect(strip(f.overlay)).toContain(f.files[0].path);
		tryScopeChanges();
		f.overlay.handleInput("\x1b");
		expect(pickerProps(f.overlay.describe(cx)).tab).toBe("global");
		f.overlay.handleInput(NEXT_SCOPE);
		expect(pickerProps(f.overlay.describe(cx)).tab).toBe("project");
	});

	it.each(["save", "copy"] as const)(
		"keeps scope locked when Escape or native Close interrupts a pending %s",
		async operation => {
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const f = fixture(undefined, undefined, {
				beforeSave: () => {
					started.resolve();
					return gate.promise;
				},
			});
			const { overlay } = f;
			overlay.handleInput("\r");
			await settle();
			if (operation === "save") {
				overlay.handleInput(" ");
				overlay.handleInput("s");
			} else {
				overlay.handleNativeEvent({ type: "action", key: "", act: "edit", value: "copy", mods: [] });
				await settle();
				overlay.handleInput("\r");
			}
			await started.promise;
			try {
				overlay.handleInput("\x1b");
				f.action("close");
				overlay.handleInput(NEXT_SCOPE);
				f.nativeScope("session");
				expect(strip(overlay)).not.toContain("Scope:");
				expect(f.writes).toEqual([]);
				expect(f.closes()).toBe(0);
			} finally {
				gate.resolve();
			}
			await settle();
			expect(f.writes).toEqual([f.files[operation === "save" ? 0 : 1]!.path]);
			if (operation === "copy") {
				expect(f.overlay.scope).toBe("project");
				overlay.handleInput("\x1b");
				overlay.handleInput("\x1b");
			}
			overlay.handleInput("\x1b");
			expect(pickerProps(overlay.describe(cx)).tab).toBe(operation === "copy" ? "project" : "global");
			overlay.handleInput(NEXT_SCOPE);
			expect(pickerProps(overlay.describe(cx)).tab).toBe(operation === "copy" ? "session" : "project");
		},
	);

	it("pins Project role sets to .omp and retains volatile Session role settings", async () => {
		const loads: AdvisorActivationSetScope[] = [];
		const saves: AdvisorActivationSetScope[] = [];
		const state: AdvisorActivationSetState = {
			ids: null,
			entries: [],
			globalEnabled: true,
			inherited: false,
			source: "per-advisor flags",
		};
		const f = fixture(undefined, undefined, {
			withoutSession: true,
			activationSets: {
				getRoles: () => [{ id: "default", label: "Default" }],
				getActiveRole: () => "default",
				getActiveScope: () => "project-omp",
				getOverrideNote: () => undefined,
				load: async (_role, scope) => {
					loads.push(scope);
					return state;
				},
				save: async (_role, scope) => {
					saves.push(scope);
					return [];
				},
			},
		});
		f.nativeScope("project");
		expect(strip(f.overlay)).toContain("Role activation sets · .omp/config.yml");
		f.activate("role:default");
		await settle();
		expect(loads).toEqual(["project-omp"]);
		f.overlay.handleInput(NEXT_SCOPE);
		f.nativeScope("session");
		f.overlay.handleInput("c");
		f.overlay.handleInput("s");
		await settle();
		expect(saves).toEqual(["project-omp"]);
		f.overlay.handleInput("\x1b");
		expect(pickerProps(f.overlay.describe(cx)).tab).toBe("project");
		f.overlay.handleInput(NEXT_SCOPE);
		expect(strip(f.overlay)).toContain("temporary session settings");
		f.activate("role:default");
		await settle();
		expect(loads.at(-1)).toBe("session");
		expect(f.writes).toEqual([]);
	});

	it("previews the hovered file without entering its editor", () => {
		const { overlay } = fixture();
		overlay.handleInput(NEXT_SCOPE);
		const rendered = overlay.render(240);
		const line = rendered.findIndex(value => value.includes("/project/.omp/WATCHDOG.yml"));
		expect(line).toBeGreaterThan(0);
		overlay.handleInput(`\x1b[<35;5;${line + 1}M`);
		expect(strip(overlay)).toContain("● enabled Native");
	});

	it("persists a file toggle without changing entries, applies on request, and restores on toggle", async () => {
		const f = fixture();
		f.overlay.handleInput(" ");
		await settle();
		expect(f.disk.get(f.files[0].path)).toEqual({ enabled: false, advisors: [{ name: "User" }] });
		expect(f.applies()).toBe(0);
		f.overlay.handleInput("a");
		await settle();
		expect(f.applies()).toBe(1);
		f.overlay.handleInput(" ");
		await settle();
		expect(f.disk.get(f.files[0].path)?.enabled).toBeUndefined();
		expect(f.writes).toEqual([f.files[0].path, f.files[0].path]);
	});

	it("opens a disabled nested file and clones there without a user/project switch", async () => {
		const f = fixture();
		f.overlay.handleInput(NEXT_SCOPE);
		f.select(f.files[2].path);
		f.action("toggle");
		await settle();
		f.action("confirm");
		await settle();
		expect(strip(f.overlay)).toContain("/project/nested/WATCHDOG.yml");
		expect(strip(f.overlay)).not.toContain("Scope: project");
		f.overlay.handleNativeEvent({ type: "action", key: "", act: "edit", value: "duplicate", mods: [] });
		f.overlay.handleInput("\x1b");
		f.overlay.handleInput("s");
		await settle();
		expect(f.disk.get(f.files[2].path)?.advisors.map(advisor => advisor.name)).toEqual(["Nested", "Nested (copy)"]);
		expect(f.disk.get(f.files[2].path)?.enabled).toBe(false);
		expect(f.disk.get(f.files[0].path)?.advisors).toEqual([{ name: "User" }]);
	});

	it("bulk actions affect only the selected scope's entry flags, including disabled files", async () => {
		const f = fixture({ enabled: true, advisors: [{ name: "User" }] });
		const root = f.disk.get(f.files[1].path)!;
		root.enabled = false;
		root.advisors.push({ name: "Root enabled", enabled: true });
		f.disk.get(f.files[2].path)!.enabled = true;
		const untouched = [0, 4].map(index => structuredClone(f.disk.get(f.files[index].path)));
		f.overlay.handleInput(NEXT_SCOPE);
		f.activate("invert");
		await settle();
		expect(f.disk.get(f.files[1].path)).toEqual({
			enabled: false,
			advisors: [
				{ name: "Root", enabled: undefined },
				{ name: "Root enabled", enabled: false },
			],
		});
		expect(f.disk.get(f.files[2].path)).toEqual({
			enabled: true,
			advisors: [{ name: "Nested", enabled: false }],
		});
		expect(f.disk.get(f.files[3].path)).toEqual({ advisors: [{ name: "Native", enabled: false }] });
		f.activate("disable");
		await settle();
		expect(
			[1, 2, 3].flatMap(index => f.disk.get(f.files[index].path)!.advisors).map(advisor => advisor.enabled),
		).toEqual([false, false, false, false]);
		f.action("toggle"); // The action row is not a whole-file toggle target.
		await settle();
		f.activate("enable");
		await settle();
		expect(
			[1, 2, 3].flatMap(index => f.disk.get(f.files[index].path)!.advisors).map(advisor => advisor.enabled),
		).toEqual([undefined, undefined, undefined, undefined]);
		expect(f.disk.get(f.files[1].path)?.enabled).toBe(false);
		expect(f.disk.get(f.files[2].path)?.enabled).toBe(true);
		expect([0, 4].map(index => f.disk.get(f.files[index].path))).toEqual(untouched);
		expect(f.writes).toEqual([1, 2, 3, 1, 1, 2, 3].map(index => f.files[index].path));
		expect(f.applies()).toBe(0);
		// Moving to a different scope changes the bulk target, not the previous selection.
		f.nativeScope("session");
		f.activate("disable");
		await settle();
		expect(f.disk.get(f.files[4].path)?.advisors).toEqual([{ name: "Session", enabled: false }]);
		expect(f.writes.at(-1)).toBe(f.files[4].path);
		expect(f.disk.get(f.files[1].path)?.advisors[0].enabled).toBeUndefined();
	});

	it("keeps filter text literal, Esc returns to navigation, and menu history restores the exact file editor", async () => {
		const f = fixture();
		f.overlay.handleInput("/");
		f.overlay.handleInput("j");
		f.overlay.handleInput(" ");
		expect(pickerProps(f.overlay.describe(cx)).query).toBe("j ");
		f.overlay.handleInput("\x1b");
		expect(f.closes()).toBe(0);
		expect(pickerProps(f.overlay.describe(cx)).query).toBe("j ");
		f.overlay.handleInput("\x1b"); // Normal -> navigation, cancelling the draft.
		expect(pickerProps(f.overlay.describe(cx)).query).toBe("");
		f.overlay.handleInput(NEXT_SCOPE);
		f.select(f.files[1].path);
		f.action("confirm");
		await settle();
		const snapshot = f.overlay.navigationSnapshot();
		f.overlay.handleInput("\x1b");
		expect(strip(f.overlay)).toContain("Advisor configuration · files");
		f.overlay.restoreNavigation(snapshot);
		expect(strip(f.overlay)).toContain("/project/WATCHDOG.yml");
		expect(strip(f.overlay)).toContain("Root");
	});

	it("bulk actions preserve implicit defaults and whole-file gates without explicit entries", async () => {
		const f = fixture({ enabled: true, advisors: [] });
		for (const action of ["invert", "disable", "enable"]) {
			f.activate(action);
			await settle();
			expect(f.disk.get(f.files[0].path)).toEqual({ enabled: true, advisors: [] });
		}
		expect(f.writes).toEqual([]);
	});

	it("scrolls long file previews without moving the file selection and restores the reading position", () => {
		const { overlay } = fixture({ advisors: Array.from({ length: 100 }, (_, i) => ({ name: `Reader-${i}` })) });
		expect(strip(overlay)).not.toContain("Reader-99");
		overlay.handleInput("l");
		overlay.handleInput("G");
		expect(strip(overlay)).toContain("Reader-99");
		const snapshot = overlay.navigationSnapshot();
		overlay.handleInput("g");
		overlay.handleInput("g");
		overlay.restoreNavigation(snapshot);
		expect(strip(overlay)).toContain("Reader-99");
		overlay.handleInput("h");
		overlay.handleInput(NEXT_SCOPE);
		expect(strip(overlay)).toContain("○ disabled Root");
	});

	it("parks a synthetic default in an empty target even when rename is cancelled", async () => {
		const f = fixture({ advisors: [] });
		for (const file of f.files) f.disk.set(file.path, { advisors: [] });
		f.action("confirm");
		await settle();
		f.press("c");
		await settle();
		f.press("\r");
		await settle();
		f.press("\x1b");
		expect(f.disk.get(f.files[1].path)?.advisors).toMatchObject([
			{ name: "default (copy)", enabled: false, parkedCopy: true },
		]);
		expect(f.disk.get(f.files[0].path)?.advisors).toEqual([]);
	});

	it("keeps the saved target preview after discarding a copy rename", async () => {
		const f = fixture();
		f.action("confirm");
		await settle();
		f.press("c");
		await settle();
		f.press("\r");
		await settle();
		f.press("\x15", "Unsaved", "\r", "\x1b", "\x1b");
		await settle();
		expect(f.files[1].doc).toEqual(f.disk.get(f.files[1].path)!);
		expect(strip(f.overlay)).toContain("User (copy)");
		expect(strip(f.overlay)).not.toContain("Unsaved");
	});

	it("excludes all Project files when copying from a nested Project roster", async () => {
		const f = fixture();
		f.overlay.handleInput(NEXT_SCOPE);
		f.select(f.files[2].path);
		f.action("confirm");
		await settle();
		f.overlay.handleInput("c");
		await settle();
		f.overlay.handleInput(DOWN);
		f.overlay.handleInput("\r");
		await settle();
		expect(f.writes).toEqual([f.files[4].path]);
		expect(f.overlay.scope).toBe("session");
	});

	it("copies an advisor into another scope with a new identity and copies its prompt", async () => {
		const original = { advisors: [{ id: "original", name: "User", instructions: "Review changes" }] };
		const f = fixture(original);
		f.action("confirm");
		await settle();
		expect(undecorated(f.overlay.render(80).at(-2)!)).toContain("c Copy to another scope");
		f.overlay.handleNativeEvent({ type: "action", key: "", act: "edit", value: "copyPrompt", mods: [] });
		await settle();
		expect(f.prompts).toEqual(["Baseline\n\nReview changes"]);
		f.overlay.handleInput("c");
		await settle();
		f.overlay.handleInput(NEXT_SCOPE);
		f.overlay.handleInput(PREVIOUS_SCOPE);
		f.nativeScope("session");
		f.overlay.handleInput("\x1b[B");
		f.overlay.handleInput("\x1b[B");
		f.overlay.handleInput("\r");
		await settle();
		const copied = f.disk.get(f.files[3].path)?.advisors.find(advisor => advisor.name === "User (copy)");
		expect(copied?.instructions).toBe("Review changes");
		expect(copied?.enabled).toBe(false);
		expect(copied?.parkedCopy).toBe(true);
		expect(f.overlay.scope).toBe("project");
		expect(strip(f.overlay)).toContain("User (copy)");
		expect(copied?.id).toBeDefined();
		expect(copied?.id).not.toBe("original");
		expect(f.disk.get(f.files[0].path)).toEqual(original);
		expect(f.writes).toEqual([f.files[3].path]);
		expect(f.applies()).toBe(0);
		f.overlay.handleInput("\x1b");
		f.overlay.handleInput("\x1b");
		f.overlay.handleInput("\x1b");
		expect(pickerProps(f.overlay.describe(cx)).tab).toBe("project");
		f.overlay.handleInput("\x1b");
		expect(f.closes()).toBe(1);
	});

	it("keeps a generated advisor editable and only persists it on save", async () => {
		let target: AuthorTarget | undefined;
		const f = fixture(undefined, async (_bases, _comment, _signal, authorTarget) => {
			target = authorTarget;
			return { name: "User", instructions: "A combined review", tools: ["read"] };
		});
		f.action("confirm");
		await settle();
		f.overlay.handleNativeEvent({ type: "action", key: "", act: "generate", mods: [] });
		await settle();
		f.press("\r", "Keep it concise", "\x11", UP, "\r");
		await settle();
		f.press(DOWN, " ", "\x1b", DOWN, "\r");
		await settle();
		expect(target).toEqual({ kind: "role" });
		expect(strip(f.overlay)).toContain("User 2");
		expect(f.writes).toEqual([]);
		f.overlay.handleInput("\x1b");
		f.overlay.handleInput("s");
		await settle();
		expect(f.disk.get(f.files[0].path)?.advisors).toEqual([
			{ name: "User" },
			{ id: expect.any(String), name: "User 2", instructions: "A combined review", tools: ["read"] },
		]);
		expect(f.applies()).toBe(0);
		expect(f.writes).toEqual([f.files[0].path]);

		f.overlay.handleInput("a");
		await settle();
		expect(f.applies()).toBe(1);
		expect(f.writes).toEqual([f.files[0].path]);

		f.overlay.handleInput("a");
		await settle();
		expect(f.applies()).toBe(1);
		expect(f.writes).toEqual([f.files[0].path]);
	});

	it("sends a one-run route as the fourth callback argument, and Ctrl+C cancels back into the panel", async () => {
		const result = Promise.withResolvers<AdvisorConfig>();
		let received:
			| { bases: readonly AdvisorConfig[]; comment: string; signal: AbortSignal; target: AuthorTarget }
			| undefined;
		const f = fixture(undefined, async (bases, comment, signal, target) => {
			received = { bases, comment, signal, target };
			return result.promise;
		});
		f.memory.remember("advisor", ONCE);
		f.action("confirm");
		await settle();
		f.overlay.handleNativeEvent({ type: "action", key: "", act: "generate", mods: [] });
		await settle();
		expect(strip(f.overlay)).not.toContain("Choose a model");
		f.press("\r", "Combine their strengths", "\x11", DOWN, "\r", "\r", "\r");
		expect(strip(f.overlay)).toContain("example/alternate");
		f.press(UP, "\r");
		await settle();
		f.press(DOWN, " ", "\x1b", DOWN, "\r");
		await settle();
		expect(received?.bases.map(base => base.name)).toEqual(["User"]);
		expect(received?.comment).toBe("Combine their strengths");
		expect(received?.target).toEqual(ONCE);
		f.action("save");
		expect(f.writes).toEqual([]);
		f.press("\x03");
		expect(received?.signal.aborted).toBe(true);
		result.resolve({ name: "Late result" });
		await settle();
		expect(strip(f.overlay)).not.toContain("Late result");
		expect(f.writes).toEqual([]);
		f.press("\x1b", "\x1b", "\x1b");
		expect(f.closes()).toBe(1);
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
