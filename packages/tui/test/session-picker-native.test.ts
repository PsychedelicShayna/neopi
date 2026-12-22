import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { getKeybindings, setKeybindings } from "@oh-my-pi/pi-tui";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { OverlayPanel } from "../src/chrome/overlay-box";
import { TextFormField } from "../src/components/form";
import type { DescribeContext, NativeNode } from "../src/native/node";
import { type HistorySearchEntry, HistorySearchComponent } from "../src/overlays/history-search";
import {
	type SessionListingResult,
	type SessionSelectorEntry,
	SessionSelectorComponent,
} from "../src/overlays/session-selector";
import { initTheme } from "../src/theme";

const withPicker: DescribeContext = {
	cols: 120,
	reduceMotion: false,
	dark: true,
	supports: () => true,
	feature: () => true,
};
const withoutPicker: DescribeContext = { ...withPicker, supports: kind => kind !== "picker" };

const previousKeybindings = getKeybindings();

beforeAll(async () => {
	await initTheme(false);
	// The app installs its keymap before any picker opens; `getKeybindings()` alone knows only `tui.*` actions.
	setKeybindings(KeybindingsManager.inMemory());
});

afterAll(() => setKeybindings(previousKeybindings));

const HOUR = 3_600_000;

function session(id: string, title: string, ageMs: number, cwd = "/work/app"): SessionSelectorEntry {
	return {
		path: `${cwd}/.omp/${id}.jsonl`,
		id,
		cwd,
		title,
		modified: new Date(Date.now() - ageMs),
		size: 5_600,
		firstMessage: `${title} prompt`,
		allMessagesText: `${title} prompt ${title} answer`,
		status: "complete",
	};
}

function props(root: NativeNode): TspPickerProps {
	expect(root.k).toBe("picker");
	return root.p as TspPickerProps;
}

function type(component: { handleInput(data: string): void }, text: string): void {
	for (const char of text) component.handleInput(char);
}

/** Resolves on the first render request after which the picker props satisfy `ready`. */
function renderedWhen(selector: SessionSelectorComponent, ready: (p: TspPickerProps) => boolean): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	selector.setOnRequestRender(() => {
		if (ready(props(selector.describe(withPicker)))) resolve();
	});
	return promise;
}

describe("session selector picker", () => {
	const today = session("a", "Alpha", 0);
	const todayToo = session("b", "Beta", 1);
	const old = session("c", "Gamma", 40 * 24 * HOUR);
	const others = session("d", "Delta", 3 * 24 * HOUR, "/work/other");

	function make(opts: { deleted?: string[]; resumed?: string[]; standalone?: boolean } = {}) {
		return new SessionSelectorComponent(
			[today, todayToo, old],
			s => opts.resumed?.push(s.id),
			() => {},
			{
				onDelete: async s => {
					opts.deleted?.push(s.id);
					return true;
				},
				loadAllSessions: async () => ({ sessions: [today, todayToo, others, old] }),
				currentSessionPath: todayToo.path,
				standalone: opts.standalone,
			},
		);
	}

	it("describes a grouped cards picker with a preview when the terminal has the kind, else the card", () => {
		const selector = make();
		expect(selector.nativeSheet(withPicker)).toBe(true);
		const root = selector.describe(withPicker);
		const p = props(root);
		expect(p.size).toBe("lg");
		expect(p.layout).toBe("cards");
		expect(p.actions?.find(a => a.id === "scope")?.label).toBe("All projects");
		expect(p.placeholder).toMatch(/^Search sessions in .+…$/);
		expect(p.order).toEqual([
			{ group: "today-0", label: "Today", count: 2 },
			today.path,
			todayToo.path,
			{ group: "earlier-2", label: "Earlier", count: 1 },
			old.path,
		]);
		expect(p.selected).toBe(todayToo.path);
		expect(p.current).toEqual([todayToo.path]);
		const beta = p.items?.find(item => item.id === todayToo.path);
		expect(beta?.badges?.map(b => b.text)).toEqual(["current"]);
		expect(beta?.dot).toBe("success");
		const preview = root.c as NativeNode[];
		expect(preview[0]).toMatchObject({ k: "text", p: { text: "Beta", role: "omp.picker.title" } });
		expect(preview.find(child => child.k === "section")?.p).toEqual({ head: "Conversation" });

		expect(selector.nativeSheet(withoutPicker)).toBe(false);
		expect(selector.describe(withoutPicker).k).toBe("card");
	});

	it("fills the screen surface in the standalone app", () => {
		const selector = make({ standalone: true });
		expect(selector.nativeSheet(withPicker)).toBe(false);
		expect(props(selector.describe(withPicker)).size).toBe("screen");
	});

	it("previews session search live and confirms without resuming a result", () => {
		const resumed: string[] = [];
		const selector = make({ resumed });
		selector.handleInput("/");
		type(selector, "gam");
		const drafting = props(selector.describe(withPicker));
		expect(drafting.query).toBe("gam");
		expect(drafting.order).toEqual([old.path]);
		expect(drafting.hits).toEqual({ [old.path]: [[0, 3]] });
		selector.handleInput("\r");
		const after = props(selector.describe(withPicker));
		expect(after.query).toBe("gam");
		expect(after.order).toEqual([old.path]);
		expect(after.hits).toEqual({ [old.path]: [[0, 3]] });
		expect(after.selected).toBe(old.path);
		expect(resumed).toEqual([]);
	});

	it("runs pointer events down the keys' paths", async () => {
		const resumed: string[] = [];
		const deleted: string[] = [];
		const selector = make({ resumed, deleted });
		expect(props(selector.describe(withPicker)).actions?.find(action => action.id === "delete")?.keys).toEqual([
			"delete",
		]);

		selector.handleNativeEvent({ type: "select", key: "", item: old.path });
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
		selector.handleNativeEvent({ type: "action", key: "", act: "resume", mods: [] });
		expect(resumed).toEqual(["c"]);

		selector.handleNativeEvent({ type: "action", key: "", act: "delete", mods: [] });
		expect(props(selector.describe(withPicker)).confirm?.act).toBe("delete-confirm");
		selector.handleNativeEvent({ type: "action", key: "", act: "cancel", mods: [] });
		expect(props(selector.describe(withPicker)).confirm).toBeNull();

		// Backspace edits the filter only; the picker Delete action still opens confirmation.
		selector.handleInput("\x7f");
		expect(props(selector.describe(withPicker)).confirm).toBeNull();
		selector.handleNativeEvent({ type: "action", key: "", act: "delete", mods: [] });
		expect(props(selector.describe(withPicker)).confirm?.text).toBe("Delete “Gamma”? This removes the session file.");
		const closed = renderedWhen(selector, p => p.confirm === null);
		selector.handleNativeEvent({ type: "action", key: "", act: "delete-confirm", mods: [] });
		await closed;
		expect(deleted).toEqual(["c"]);
		expect(props(selector.describe(withPicker)).order).not.toContain(old.path);

		const loaded = renderedWhen(
			selector,
			p => p.state === "ready" && p.actions?.find(a => a.id === "scope")?.label === "This folder",
		);
		selector.handleNativeEvent({ type: "action", key: "", act: "scope", mods: [] });
		expect(props(selector.describe(withPicker)).state).toBe("loading");
		await loaded;
		const all = props(selector.describe(withPicker));
		expect(all.placeholder).toBe("Search all sessions…");
		expect(all.items?.find(item => item.id === others.path)?.detail).toEqual([
			{ t: "/work/", s: "path dim" },
			{ t: "other", s: "path" },
		]);
	});
});

describe("session list states", () => {
	const old = session("a", "Actual session", 0);

	/** In every transport the explanation replaces rows, not the input or a synthetic selection. */
	function expectState<T extends SessionSelectorEntry>(
		selector: SessionSelectorComponent<T>,
		expected: string,
		state: "ready" | "loading" | "error" = "ready",
	) {
		const root = selector.describe(withPicker);
		const p = props(root);
		expect(p.state).toBe(state);
		expect(state === "ready" ? p.empty : p.message).toBe(expected);
		expect(state === "ready" ? p.message : p.empty).toBeUndefined();
		expect(p.order).toEqual([]);
		expect(p.selected).toBeNull();
		expect(root.c ?? []).toHaveLength(0);
		expect(p.confirm).toBeNull();
		expect(p.actions?.map(action => action.id)).not.toContain("delete");
		expect(p.actions?.map(action => action.id)).not.toContain("resume");
		expect(p.actions?.map(action => action.id)).not.toContain("rename");
		expect(p.actions?.map(action => action.id)).not.toContain("pin");
		const fallback = JSON.stringify(selector.describe(withoutPicker));
		expect(fallback).toContain(expected);
		expect(fallback).not.toContain('"k":"list"');
		expect(fallback).not.toContain("delete (list)");
		const ansi = Bun.stripANSI(selector.render(150).join("\n"));
		expect(ansi).toContain(expected);
		expect(ansi).not.toContain("delete (list)");
		return p;
	}

	it("distinguishes genuinely empty folder and all-projects scopes and explains how to save a session", () => {
		const selector = new SessionSelectorComponent(
			[],
			() => {},
			() => {},
			{ allSessions: { sessions: [] } },
		);
		expectState(selector, "No sessions in current folder. Send a message to save a session here.");
		expect(Bun.stripANSI(selector.render(80).join("\n"))).toContain("save a session here.");
		selector.handleInput("\t");
		expectState(selector, "No saved sessions yet. Start NeoPi and send a message to save one.");
	});

	it("does not offer a non-existent scope in a custom single-source picker", () => {
		const selector = new SessionSelectorComponent(
			[],
			() => {},
			() => {},
			{
				title: "Import sessions",
				scopeLabel: false,
				showCwd: true,
			},
		);
		const p = expectState(
			selector,
			"No saved sessions in this source. Save a session in the source app, then reopen this list.",
		);
		expect(p.actions?.map(action => action.id)).not.toContain("scope");
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("all projects");
		expect(JSON.stringify(selector.describe(withoutPicker))).not.toContain('"k":"tabs"');
	});

	it("shows no matches without first-use copy, clears with Esc or the picker action, and does not activate stale rows", () => {
		const selected: SessionSelectorEntry[] = [];
		const removed: SessionSelectorEntry[] = [];
		const selector = new SessionSelectorComponent(
			[old],
			s => selected.push(s),
			() => {},
			{
				onDelete: async s => {
					removed.push(s);
					return true;
				},
				onRename: async () => "renamed",
				onSetPinned: async () => {},
			},
		);
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
		selector.handleInput("/");
		type(selector, "re:^zzzz$");
		selector.handleInput("\r");
		const p = expectState(selector, "No matching sessions. Press Esc to clear the search.");
		expect(p.total).toBe(1);
		expect(p.actions?.find(action => action.id === "clear")?.label).toBe("Clear search");
		selector.handleInput("\r");
		selector.handleInput("\x1b[3~"); // Delete
		selector.handleNativeEvent({ type: "activate", key: "list", item: old.path });
		selector.handleNativeEvent({ type: "activate", key: "", item: old.path });
		selector.handleNativeEvent({ type: "action", key: "", act: "delete", mods: [] });
		selector.handleNativeEvent({ type: "action", key: "", act: "delete-confirm", mods: [] });
		expect(selected).toEqual([]);
		expect(removed).toEqual([]);
		expect(props(selector.describe(withPicker)).confirm).toBeNull();
		selector.handleInput("\x1b");
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
		selector.handleInput("/");
		type(selector, "re:^zzzz$");
		selector.handleNativeEvent({ type: "action", key: "", act: "clear", mods: [] });
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
	});

	it("uses one invalid-regex diagnostic instead of the previous matching rows or their actions", () => {
		const selected: SessionSelectorEntry[] = [];
		const removed: SessionSelectorEntry[] = [];
		const selector = new SessionSelectorComponent(
			[old],
			s => selected.push(s),
			() => {},
			{
				onDelete: async s => {
					removed.push(s);
					return true;
				},
			},
		);
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
		selector.handleInput("/");
		type(selector, "re:[");
		const p = props(selector.describe(withPicker));
		const message = p.message as string;
		expect(message).toMatch(/^Invalid regex: .+/);
		expectState(selector, message, "error");
		expect(p.subtitle).toBeUndefined();
		const ansi = Bun.stripANSI(selector.render(150).join("\n"));
		expect(ansi.match(/Invalid regex:/g)).toHaveLength(1);
		expect(ansi).not.toContain("Actual session");
		selector.handleInput("\r");
		selector.handleNativeEvent({ type: "activate", key: "list", item: old.path });
		selector.handleNativeEvent({ type: "action", key: "", act: "resume", mods: [] });
		selector.handleNativeEvent({ type: "action", key: "", act: "delete", mods: [] });
		expect(selected).toEqual([]);
		expect(removed).toEqual([]);
		expect(props(selector.describe(withPicker)).confirm).toBeNull();
		selector.handleNativeEvent({ type: "action", key: "", act: "clear", mods: [] });
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
	});

	it("shows an unsupported or unknown saved scope without exposing unrelated folder rows", () => {
		const selector = new SessionSelectorComponent(
			[old],
			() => {},
			() => {},
			{ scopeLabel: false },
		);
		selector.restoreNavigation({ scope: "all" });
		expectState(
			selector,
			"Unavailable: This session source does not offer an all-projects scope. Close and reopen to view its sessions.",
		);
		selector.restoreNavigation({ scope: "retired-scope" });
		expectState(selector, "Unavailable: The saved session scope is unknown. Close and reopen the session list.");
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("Actual session");
	});

	it("shows actual lazy load and rejection on the requested scope, never on the folder underneath", async () => {
		const load = Promise.withResolvers<{ sessions: SessionSelectorEntry[] }>();
		const selector = new SessionSelectorComponent(
			[old],
			() => {},
			() => {},
			{ loadAllSessions: () => load.promise },
		);
		selector.describe(withPicker); // Seed a preview before switching scopes.
		selector.handleInput("\t");
		expectState(selector, "Loading all projects…", "loading");
		const reason = "Storage couldn't be read because a parent directory is inaccessible (EACCES).";
		load.reject(new Error(reason));
		await load.promise.catch(() => {});
		expectState(selector, `Error: Could not list sessions across all projects: ${reason}`, "error");
		expect(Bun.stripANSI(selector.render(80).join("\n"))).toContain("(EACCES).");
		selector.handleInput("\t");
		expect(props(selector.describe(withPicker)).selected).toBe(old.path);
		expect(props(selector.describe(withPicker)).message).toBeUndefined();
	});

	it("settles a loading preliminary folder list even when it completes with the same empty array", async () => {
		const sessions: SessionSelectorEntry[] = [];
		const complete = Promise.withResolvers<SessionListingResult>();
		const selector = new SessionSelectorComponent(
			sessions,
			() => {},
			() => {},
			{ completeSessions: complete.promise },
		);
		expectState(selector, "Loading sessions in the current folder…", "loading");
		complete.resolve({ sessions });
		await complete.promise;
		expectState(selector, "No sessions in current folder. Send a message to save a session here.");
	});

	it("keeps preliminary rows usable and reports a partial failure only in its own scope", async () => {
		const complete = Promise.withResolvers<SessionListingResult>();
		const ready = [old];
		const selector = new SessionSelectorComponent(
			ready,
			() => {},
			() => {},
			{
				allSessions: { sessions: ready.slice(), complete: complete.promise },
				onDelete: async () => false,
			},
		);
		complete.reject(new Error("scan failed"));
		await complete.promise.catch(() => {});
		expect(props(selector.describe(withPicker)).subtitle).toBeUndefined();
		expect(Bun.stripANSI(selector.render(120).join("\n"))).not.toContain("scan failed");
		selector.handleInput("\t");
		const p = props(selector.describe(withPicker));
		expect(p.state).toBe("ready");
		expect(p.selected).toBe(old.path);
		expect(p.actions?.find(action => action.id === "delete")).toBeDefined();
		expect(p.subtitle).toContain("scan failed");
		expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain("scan failed");
		expect(JSON.stringify(selector.describe(withoutPicker))).toContain("scan failed");
	});

	it("keeps healthy folder results and reports read failures alongside a filter miss", () => {
		const selector = new SessionSelectorComponent(
			[old],
			() => {},
			() => {},
			{ folderReadError: "unreadable sibling" },
		);
		const warning = "Some sessions could not be read: unreadable sibling";
		expect(props(selector.describe(withPicker))).toMatchObject({ selected: old.path, subtitle: warning });
		selector.handleInput("/");
		selector.handleInput("re:^none$");
		selector.handleInput("\r");
		expect(props(selector.describe(withPicker))).toMatchObject({
			state: "ready",
			empty: expect.stringContaining("No matching sessions"),
			subtitle: warning,
			selected: null,
		});
		expect(JSON.stringify(selector.describe(withoutPicker))).toContain(warning);
		expect(Bun.stripANSI(selector.render(120).join("\n"))).toContain(warning);
	});

	it("withdraws delete consent when the complete scan drops its preliminary target", async () => {
		const complete = Promise.withResolvers<SessionListingResult>();
		const removed: SessionSelectorEntry[] = [];
		const selector = new SessionSelectorComponent(
			[old],
			() => {},
			() => {},
			{
				completeSessions: complete.promise,
				onDelete: async s => {
					removed.push(s);
					return true;
				},
			},
		);
		selector.handleNativeEvent({ type: "action", key: "", act: "delete", mods: [] });
		expect(props(selector.describe(withPicker)).confirm?.act).toBe("delete-confirm");
		complete.resolve({ sessions: [], readError: "transcript inaccessible" });
		await complete.promise;
		expectState(selector, "Error: Could not list sessions in the current folder: transcript inaccessible", "error");
		selector.handleNativeEvent({ type: "action", key: "", act: "delete-confirm", mods: [] });
		expect(removed).toEqual([]);
	});
});

describe("session selector rename", () => {
	interface RenameCall {
		id: string;
		title: string;
	}

	function makeRename(renamed?: { calls: RenameCall[]; result?: string | null }) {
		// Fresh entries per test: rename mutates the shared entry in place.
		const entries = [session("a", "Alpha", 0), session("b", "Beta", 1), session("c", "Gamma", 40 * 24 * HOUR)];
		const selector = new SessionSelectorComponent(
			entries,
			() => {},
			() => {},
			{
				...(renamed
					? {
							onRename: async (s, title) => {
								renamed.calls.push({ id: s.id, title });
								return renamed.result === undefined ? title : renamed.result;
							},
						}
					: {}),
				currentSessionPath: entries[1]!.path,
			},
		);
		return { selector, beta: entries[1]! };
	}

	/** The open rename dialog and its field, via the ANSI card (the native picker props have no text-input affordance). */
	function renameDialogOf(selector: SessionSelectorComponent) {
		const card = selector.describe(withoutPicker);
		const dialog = (card.c ?? []).find(
			(child): child is OverlayPanel => child instanceof OverlayPanel && child.title === "Rename Session",
		);
		if (!dialog) return undefined;
		const field = dialog.children.find((child): child is TextFormField => child instanceof TextFormField);
		if (!field) return undefined;
		return { dialog, field };
	}

	it("shows the rename action only when onRename is set", () => {
		const withHook = makeRename({ calls: [] });
		expect(props(withHook.selector.describe(withPicker)).actions?.find(a => a.id === "rename")?.label).toBe("Rename");
		const withoutHook = makeRename();
		expect(props(withoutHook.selector.describe(withPicker)).actions?.some(a => a.id === "rename")).toBe(false);
	});

	it("opens the rename dialog prefilled with the current title on F2", () => {
		const { selector, beta } = makeRename({ calls: [] });
		selector.handleInput("\x1bOQ");
		const opened = renameDialogOf(selector);
		expect(opened).toBeDefined();
		expect(opened!.field.getValue()).toBe(beta.title ?? "");
	});
	it("opens the rename dialog on a Kitty F2 press instead of forwarding it to search", () => {
		const { selector, beta } = makeRename({ calls: [] });
		selector.handleInput("\x1b[Q");
		const opened = renameDialogOf(selector);
		expect(opened?.field.getValue()).toBe(beta.title);
	});

	it("commits on Enter via onRename and updates the row in place", async () => {
		const renamed = { calls: [] as RenameCall[] };
		const { selector, beta } = makeRename(renamed);
		selector.handleInput("\x1bOQ");
		type(selector, " Prime");
		const updated = renderedWhen(selector, p => p.items?.find(item => item.id === beta.path)?.label === "Beta Prime");
		selector.handleInput("\r");
		await updated;
		expect(renamed.calls).toEqual([{ id: "b", title: "Beta Prime" }]);
		const after = props(selector.describe(withPicker));
		expect(after.selected).toBe(beta.path);
		expect(renameDialogOf(selector)).toBeUndefined();
	});

	it("cancels on Esc without changes", () => {
		const renamed = { calls: [] as RenameCall[] };
		const { selector, beta } = makeRename(renamed);
		selector.handleInput("\x1bOQ");
		expect(renameDialogOf(selector)).toBeDefined();
		type(selector, " Prime");
		selector.handleInput("\x1b");
		expect(renameDialogOf(selector)).toBeUndefined();
		const after = props(selector.describe(withPicker));
		expect(after.items?.find(item => item.id === beta.path)?.label).toBe("Beta");
		expect(after.selected).toBe(beta.path);
	});

	it("renders the rename editor instead of the picker while it is open", () => {
		const { selector } = makeRename({ calls: [] });
		// The picker kind has no text-input affordance: while renaming, the
		// component must describe the card path so the field is visible.
		expect(selector.describe(withPicker).k).toBe("picker");
		selector.handleInput("\x1bOQ");
		expect(selector.describe(withPicker).k).toBe("card");
		expect(selector.nativeSheet(withPicker)).toBe(false);
		expect(renameDialogOf(selector)).toBeDefined();
	});

	it("searches the new title after a rename", async () => {
		const renamed = { calls: [] as RenameCall[] };
		const { selector, beta } = makeRename(renamed);
		// Search first, so the entry caches its haystack with the old title.
		selector.handleInput("Beta");
		expect(props(selector.describe(withPicker)).items?.some(item => item.id === beta.path)).toBe(true);
		selector.handleInput("\x1bOQ");
		type(selector, " Prime");
		const updated = renderedWhen(selector, p => p.items?.find(item => item.id === beta.path)?.label === "Beta Prime");
		selector.handleInput("\r");
		await updated;
		// The cached search text must follow the rename: the new title matches,
		// the old one no longer does.
		selector.handleInput("Prime");
		const found = props(selector.describe(withPicker)).items?.find(item => item.id === beta.path);
		expect(found?.label).toBe("Beta Prime");
		selector.handleInput("Beta");
		const stale = props(selector.describe(withPicker)).items?.find(item => item.id === beta.path);
		expect(stale?.label).toBe("Beta Prime");
	});
});

describe("history search picker", () => {
	const now = Math.floor(Date.now() / 1000);
	const entries: HistorySearchEntry[] = [
		{ id: 1, prompt: "deploy the release\nwith notes", created_at: now - 60, cwd: "/work/app" },
		{ id: 2, prompt: "routine status", created_at: now - 7200 },
	];
	const source = {
		getRecent: (limit: number) => entries.slice(0, limit),
		search: (query: string) => entries.filter(e => e.prompt.includes(query)),
		delete: (id: number) => {
			const index = entries.findIndex(entry => entry.id === id);
			if (index >= 0) entries.splice(index, 1);
		},
	};

	it("hoists a keyed md picker from the dock and inserts on activate", () => {
		const inserted: string[] = [];
		const search = new HistorySearchComponent(
			source,
			prompt => inserted.push(prompt),
			() => {},
		);
		type(search, "deploy");
		expect(props((search.describe(withPicker).c as NativeNode[])[0]!).items).toHaveLength(1);
		expect(inserted).toEqual([]);
		search.handleInput("\r");
		const root = search.describe(withPicker);
		expect(root.k).toBe("col");
		const sheet = (root.c as NativeNode[])[0]!;
		expect(sheet.key).toBe("picker");
		const p = props(sheet);
		expect(p.size).toBe("md");
		expect(p.items).toHaveLength(1);
		expect(p.items?.[0]).toMatchObject({ label: "deploy the release", hits: [[0, 6]], detail: "/work/app" });

		search.handleNativeEvent({ type: "activate", key: "^picker", item: p.items![0]!.id });
		expect(inserted).toEqual(["deploy the release\nwith notes"]);
		expect(search.describe(withoutPicker).k).toBe("card");
	});

	it("routes the native close action through query focus before closing the history picker", () => {
		let cancelled = 0;
		const search = new HistorySearchComponent(
			source,
			() => {},
			() => cancelled++,
		);
		type(search, "deploy");
		const sheet = () => (search.describe(withPicker).c as NativeNode[])[0]!;
		expect(props(sheet()).actions?.find(action => action.id === "close")?.label).toBe("Back to list");
		search.handleNativeEvent({ type: "action", key: "^picker", act: "close", mods: [] });
		expect(cancelled).toBe(0);
		expect(search.navigationSnapshot()).toMatchObject({ search: { value: "", query: "", focused: false } });
		expect(props(sheet()).actions?.find(action => action.id === "close")?.label).toBe("Close");
		search.handleNativeEvent({ type: "action", key: "^picker", act: "close", mods: [] });
		expect(cancelled).toBe(1);
		search.dispose();
	});
});
