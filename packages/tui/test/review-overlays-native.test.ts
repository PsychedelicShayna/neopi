import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { getKeybindings, setKeybindings, type TUI } from "@oh-my-pi/pi-tui";
import type { DescribeContext, NativeChild, NativeNode } from "@oh-my-pi/pi-tui/native/node";
import { AnnotationOverlay } from "@oh-my-pi/pi-tui/overlays/annotation-overlay";
import type { CodeReviewOverlayResult, ReviewDiffFile } from "@oh-my-pi/pi-tui/overlays/annotation-types";
import { PlanReviewOverlay } from "@oh-my-pi/pi-tui/overlays/plan-review-overlay";
import { getThemeByName, setThemeInstance, type Theme } from "@oh-my-pi/pi-tui/theme";

const ENTER = "\r";

let darkTheme: Theme | undefined;
let previousKeybindings: KeybindingsManager;

function isNode(child: NativeChild): child is NativeNode {
	return "k" in child && typeof child.k === "string";
}

/** Depth-first search for the described node with sibling key `key`, returning it with its keypath. */
function findKeyed(root: NativeNode, key: string, path = ""): { node: NativeNode; path: string } | undefined {
	for (const [index, child] of (root.c ?? []).entries()) {
		if (!isNode(child)) continue;
		const childPath = path ? `${path}/${child.key ?? index}` : `${child.key ?? index}`;
		if (child.key === key) return { node: child, path: childPath };
		const found = findKeyed(child, key, childPath);
		if (found) return found;
	}
	return undefined;
}

function list(root: NativeNode, key: string): { path: string; items: NativeNode[]; selected: unknown } {
	const found = findKeyed(root, key);
	if (!found || found.node.k !== "list") throw new Error(`no list ${key}`);
	return {
		path: found.path,
		items: (found.node.c ?? []).filter(isNode),
		selected: found.node.p?.selected,
	};
}

function itemLabel(node: NativeNode): string {
	if (node.k !== "item") return "";
	const label = node.p?.label ?? "";
	return typeof label === "string" ? label : label.map(s => s.t).join("");
}

const PLAN = "# Plan\n\n## Alpha\n\nfirst\n\n## Beta\n\nsecond\n\n## Gamma\n\nthird\n";
const OPTIONS = [
	{ id: "approve", label: "Approve" },
	{ id: "stay", label: "Stay" },
];
/** A Tern without the plan review's `doc` and dock kinds: one `md` per section and the option list. */
const LEGACY: DescribeContext = {
	cols: 100,
	reduceMotion: false,
	dark: true,
	supports: kind => kind !== "doc" && kind !== "buttons" && kind !== "menu",
	feature: () => true,
};

describe("review overlays under a native surface", () => {
	beforeAll(async () => {
		darkTheme = await getThemeByName("dark");
	});

	beforeEach(() => {
		if (!darkTheme) throw new Error("dark theme unavailable");
		setThemeInstance(darkTheme);
		previousKeybindings = getKeybindings() as KeybindingsManager;
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "escape" }));
	});

	afterEach(() => {
		setKeybindings(previousKeybindings);
	});

	it("plan review: a Contents click retargets the section that `a` annotates", () => {
		const onFeedbackChange = vi.fn();
		const overlay = new PlanReviewOverlay(
			PLAN,
			{ options: OPTIONS },
			{ onPick: vi.fn(), onCancel: vi.fn(), onFeedbackChange },
		);
		const toc = list(overlay.describe(LEGACY), "toc");
		expect(toc.items.map(itemLabel)).toEqual(["Alpha", "Beta", "Gamma"]);
		const beta = toc.items[1]!;

		overlay.handleNativeEvent({ type: "select", key: toc.path, item: beta.key! });
		expect(list(overlay.describe(LEGACY), "toc").selected).toBe(beta.key);

		overlay.handleInput("a");
		overlay.handleInput("tighten this");
		overlay.handleInput(ENTER);
		const feedback = String(onFeedbackChange.mock.lastCall?.[0]);
		expect(feedback).toContain("## Beta");
		expect(feedback).toContain("tighten this");
		// The note shows next to its section and the Contents entry counts it.
		const root = overlay.describe(LEGACY);
		const betaSection = findKeyed(root, "s2");
		expect(betaSection?.node.k).toBe("col");
		expect(JSON.stringify(betaSection?.node)).toContain("tighten this");
		expect(JSON.stringify(list(root, "toc").items[1])).toContain("✎1");
	});

	it("plan review: activating an option picks it; disabled options ignore events", () => {
		const onPick = vi.fn();
		const overlay = new PlanReviewOverlay(
			PLAN,
			{ options: [OPTIONS[0]!, { ...OPTIONS[1]!, disabled: "Not now" }] },
			{ onPick, onCancel: vi.fn() },
		);
		const options = list(overlay.describe(LEGACY), "options");
		overlay.handleNativeEvent({ type: "activate", key: options.path, item: options.items[1]!.key! });
		expect(onPick).not.toHaveBeenCalled();

		overlay.handleNativeEvent({ type: "activate", key: options.path, item: options.items[0]!.key! });
		expect(onPick).toHaveBeenCalledWith("approve");
		// Committed: the options give way to a submitting spinner.
		expect(findKeyed(overlay.describe(LEGACY), "options")?.node.k).toBe("spinner");
	});

	it.each(["draft", "chooser"] as const)("plan review: native options cannot take ownership from a %s", child => {
		const onPick = vi.fn();
		const onSave = vi.fn();
		const onFeedbackChange = vi.fn();
		const overlay = new PlanReviewOverlay(
			PLAN,
			{ options: OPTIONS },
			{ onPick, onCancel: vi.fn(), onSave, onFeedbackChange },
		);
		const options = list(overlay.describe(LEGACY), "options");
		const [approve, stay, save] = options.items;
		overlay.handleInput("\t"); // Contents
		overlay.handleInput("a");
		overlay.handleInput("first note");
		if (child === "chooser") {
			overlay.handleInput(ENTER);
			overlay.handleInput("a");
			overlay.handleInput("second note");
			overlay.handleInput(ENTER);
			overlay.handleInput("e");
		}
		const childKey = child === "draft" ? "feedback" : "chooser";
		const childView = overlay.describe(LEGACY);
		expect(findKeyed(childView, childKey)).toBeDefined();
		overlay.handleNativeEvent({ type: "select", key: options.path, item: stay.key! });
		for (const item of [save, approve, stay]) {
			overlay.handleNativeEvent({ type: "activate", key: options.path, item: item.key! });
		}
		expect(onSave).not.toHaveBeenCalled();
		expect(onPick).not.toHaveBeenCalled();
		expect(findKeyed(childView, "options")).toBeUndefined();
		if (child === "draft") {
			overlay.handleInput(ENTER);
			expect(onFeedbackChange.mock.lastCall?.[0]).toContain("first note");
		} else {
			overlay.handleInput("\x1b");
		}
		expect(list(overlay.describe(LEGACY), "options").selected).toBe(options.selected);
		overlay.handleInput("a");
		expect(findKeyed(overlay.describe(LEGACY), "feedback")).toBeDefined();
		overlay.handleInput("\x1b");
		overlay.handleNativeEvent({ type: "activate", key: options.path, item: approve.key! });
		expect(onPick.mock.calls).toEqual([["approve"]]);
	});

	it("plan review: describe returns the same tree until visible state changes", () => {
		const overlay = new PlanReviewOverlay(PLAN, { options: OPTIONS }, { onPick: vi.fn(), onCancel: vi.fn() });
		const first = overlay.describe(LEGACY);
		expect(overlay.describe(LEGACY)).toBe(first);
		overlay.handleInput("\x1b[B");
		const moved = overlay.describe(LEGACY);
		expect(moved).not.toBe(first);
		expect(list(moved, "options").selected).toBe("o1");
	});

	it("code review: selecting a diff row anchors the next line note to it", () => {
		const hunkHeader = "@@ -1,2 +1,2 @@";
		const file: ReviewDiffFile = {
			path: "src/a.ts",
			occurrence: 1,
			rawDiff: "",
			rows: [
				{ kind: "hunk", raw: hunkHeader, hunkHeader },
				{ kind: "context", raw: " keep", content: "keep", oldLine: 1, newLine: 1, hunkHeader },
				{ kind: "removed", raw: "-gone", content: "gone", oldLine: 2, hunkHeader },
			],
			linesAdded: 0,
			linesRemoved: 1,
			isBinary: false,
		};
		let result: CodeReviewOverlayResult | undefined;
		const overlay = new AnnotationOverlay(
			{ terminal: { rows: 40 }, requestRender() {} } as unknown as TUI,
			darkTheme!,
			getKeybindings() as KeybindingsManager,
			[file],
			"Reviewing",
			{ onComplete: r => (result = r) },
		);
		const lines = list(overlay.describe(), "lines");
		const removed = lines.items.find(node => itemLabel(node).includes("gone"))!;
		overlay.handleNativeEvent({ type: "select", key: lines.path, item: removed.key! });
		expect(list(overlay.describe(), "lines").selected).toBe(removed.key);

		overlay.handleInput("a");
		overlay.handleInput("why remove");
		overlay.handleInput(ENTER);
		expect(overlay.getAnnotations()).toEqual([
			expect.objectContaining({ scope: "line", oldLine: 2, rawLine: "-gone", note: "why remove" }),
		]);

		// Paste is enabled once a note exists; its footer button finishes with the notes.
		overlay.describe();
		overlay.handleNativeEvent({ type: "action", key: "actions/paste", act: "paste", mods: [] });
		expect(result).toEqual({ action: "paste", annotations: overlay.getAnnotations() });
	});

	it("code review: pages native diff selection by logical source rows", () => {
		const hunkHeader = "@@ -1,6 +1,6 @@";
		const sourceRows: ReviewDiffFile["rows"] = Array.from(
			{ length: 6 },
			(_, index): ReviewDiffFile["rows"][number] => {
				const number = index + 1;
				const content = `NATIVE_ROW_${number}`;
				return { kind: "added", raw: `+${content}`, content, newLine: number, hunkHeader };
			},
		);
		const file: ReviewDiffFile = {
			path: "src/native.ts",
			occurrence: 1,
			rawDiff: "",
			rows: [{ kind: "hunk", raw: hunkHeader, hunkHeader }, ...sourceRows],
			linesAdded: sourceRows.length,
			linesRemoved: 0,
			isBinary: false,
		};
		const overlay = new AnnotationOverlay(
			{ terminal: { rows: 12 }, requestRender() {}, nativeRendering: true } as unknown as TUI,
			darkTheme!,
			getKeybindings() as KeybindingsManager,
			[file],
			"Reviewing",
			{ onComplete: () => {} },
		);

		overlay.describe();
		overlay.handleInput("\t");
		overlay.handleInput("\x1b[6~");
		expect(list(overlay.describe(), "lines").selected).toBe("l2");
		overlay.handleInput("\x05");
		let scrolled = overlay.describe();
		expect(list(scrolled, "lines").selected).toBe("l2");
		expect(findKeyed(scrolled, "lines")?.node.scroll).toEqual({ by: "line-down", n: 1 });
		overlay.handleInput("\x19");
		scrolled = overlay.describe();
		expect(list(scrolled, "lines").selected).toBe("l2");
		expect(findKeyed(scrolled, "lines")?.node.scroll).toEqual({ by: "line-up", n: 2 });
		overlay.handleInput("\x04");
		expect(list(overlay.describe(), "lines").selected).toBe("l3");
		overlay.handleInput("\x15");
		expect(list(overlay.describe(), "lines").selected).toBe("l2");
		overlay.handleInput("\x1b[5~");
		expect(list(overlay.describe(), "lines").selected).toBe("l0");
		overlay.handleInput("G");
		expect(list(overlay.describe(), "lines").selected).toBe("l5");
		overlay.handleInput("g");
		expect(list(overlay.describe(), "lines").selected).toBe("l5");
		overlay.handleInput("g");
		expect(list(overlay.describe(), "lines").selected).toBe("l0");
	});
	it("code review: a disabled paste action ignores activation", () => {
		const onComplete = vi.fn();
		const overlay = new AnnotationOverlay(
			{ terminal: { rows: 40 }, requestRender() {} } as unknown as TUI,
			darkTheme!,
			getKeybindings() as KeybindingsManager,
			[],
			"Reviewing",
			{ onComplete },
		);
		overlay.describe();
		overlay.handleNativeEvent({ type: "action", key: "actions/paste", act: "paste", mods: [] });
		expect(onComplete).not.toHaveBeenCalled();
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
