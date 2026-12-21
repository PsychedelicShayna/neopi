import { getMenuSearchVimMode, setMenuSearchVimMode } from "../../../src/ui/keys/menu-navigation";
import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { TSP_KINDS, type TspKind } from "@oh-my-pi/pi-wire";
import { nativeShell, type NativeNode } from "../../helpers/native-shell";
import { ensureTheme } from "../../../src/ui/theme/service";
import type { PsBoard } from "../../../src/cli/ps-model";
import type { ProcSpec, UnitScope, UnitSnapshot } from "../../../src/daemon/daemon-types";
import type { PsTopHost } from "../../../src/modes/view-model/apps/ps-top";
import { PsTop, PsTopModel } from "../../../src/ui/apps/ps-top";
import type { AssetFileContents, ChangedFile, GitTuiModel } from "../../../src/cli/git-tui/model/state";
import { presentGitApp } from "../../../src/cli/git-tui";
import type { GitAppModel } from "../../../src/ui/apps/git";
import { CleanseRun, CleansePanel } from "../../../src/ui/overlays/panels/cleanse-panel";
type Shell = Awaited<ReturnType<typeof nativeShell>>;
function nodes(ui: Shell) {
	const { main, dock, layer } = ui.surface();
	const all = [...main, ...dock, ...layer];
	for (const node of all) all.push(...ui.children(node));
	return all;
}
const settle = async () => {
	await Bun.sleep(0);
	await Bun.sleep(0);
};
async function processes(ui: Shell, host: PsTopHost) {
	const quit = Promise.withResolvers<void>();
	const model = new PsTopModel(host, { all: false, rows: () => 24, onQuit: () => quit.resolve() });
	ui.shell.overlays.show(() => PsTop({ model }), { focus: r => r, onClose: () => model.dispose() });
	await model.refresh();
	const list = () => ui.node("list");
	const pick = (ev: "select" | "activate", item: string) => ui.send({ ev, sf: ui.sf, id: list().id, item });
	return { model, list, pick, quit: quit.promise };
}
const scope: UnitScope = { kind: "project", dir: "/work/app" };

function unit(key: string): UnitSnapshot {
	return {
		id: `u-${key}`,
		kind: "proc",
		scope,
		key,
		label: key,
		generation: "g1",
		state: "running",
		pids: [100],
		createdAt: 0,
		startedAt: Date.now(),
		restartCount: 0,
		outputBytes: 0,
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		command: `run ${key}`,
		cwd: "/work/app",
		supervised: true,
	};
}

function fakeHost(described: string[]): PsTopHost {
	const board: PsBoard = {
		daemon: { pid: 42, build: "test", startedAt: 0 },
		reports: [{ scope, units: ["api", "web"].map(unit) }],
	};
	return {
		collectBoard: async () => board,
		watch: () => () => {},
		act: async current => current,
		describe: async current => {
			described.push(current.key);
			const proc: ProcSpec = { application: "run", args: [current.key], env: {}, cwd: "/work/app", pty: false };
			return { unit: current, proc };
		},
		logs: async () => ({ text: "", terminalOutput: "", state: "running" }),
		close: () => {},
	};
}

describe("ps-top native", () => {
	it("mirrors item select into the selection and opens info on activate", async () => {
		const described: string[] = [];
		await using ui = await nativeShell();
		const { list, pick } = await processes(ui, fakeHost(described));
		const items = ui.children(list()).filter(n => n.k === "item");
		expect(items).toHaveLength(2);
		const [api, web] = items.map(item => item.id);
		expect(list().p.selected).toBe(api);
		pick("select", web!);
		expect(list().p.selected).toBe(web);
		pick("activate", web!);
		await settle();
		expect(described).toEqual(["web"]);
		expect(nodes(ui).some(n => n.p.role === "omp.ps.info")).toBe(true);
	});
	it.each(["keyboard", "native", "refresh", "new generation"] as const)(
		"invalidates an armed Kill when the %s changes the target",
		async change => {
			await using ui = await nativeShell();
			const api = unit("api");
			const web = unit("web");
			let units = [api, web];
			const killed: UnitSnapshot[] = [];
			const { model, list, pick } = await processes(ui, {
				...fakeHost([]),
				collectBoard: async () => ({
					daemon: { pid: 42, build: "test", startedAt: 0 },
					reports: [{ scope, units }],
				}),
				act: async (current, verb) => {
					if (verb === "kill") killed.push(current);
					return current;
				},
			});
			const confirmation = () => nodes(ui).find(n => n.p.role === "omp.app.confirm");
			const confirmAction = () => {
				const button = ui.node("button", "kill-confirm");
				return { id: button.id, act: (button.p.actions as { click: string }).click };
			};
			const action = (value: "kill" | { id: string; act: string }) => {
				if (value === "kill") ui.click("button", "kill");
				else ui.send({ ev: "action", sf: ui.sf, ...value });
			};
			const prompt = () => JSON.stringify(ui.tree(confirmation()!.id));
			action("kill");
			expect(prompt()).toContain("api");
			const stale = confirmAction();
			let target = web;
			if (change === "keyboard") {
				ui.type("\x1b[B");
				expect(confirmation()).toBeUndefined();
				ui.type("\x1b[A");
				expect(confirmation()).toBeUndefined(); // Returning to A cannot re-arm its prompt.
				ui.type("\x1b[B");
			} else if (change === "native") {
				pick("select", ui.children(list()).at(-1)!.id.split("/").at(-1)!);
			} else {
				if (change === "new generation") target = { ...api, generation: "g2", pids: [200] };
				units = change === "refresh" ? [web] : [target, web];
				await model.refresh();
			}
			action(stale);
			expect(killed).toEqual([]);
			expect(confirmation()).toBeUndefined();

			action("kill");
			expect(prompt()).toContain(target.label);
			const current = confirmAction();
			action(stale); // A stale click cannot approve a different prompt either.
			expect(killed).toEqual([]);
			action(current);
			action(current);
			expect(killed).toEqual([target]);
			if (change === "keyboard") {
				ui.type("x");
				expect(killed).toEqual([target, target]);
			}
		},
	);
	it("shares row motions, view-only scroll and slash filtering without stealing literal input", async () => {
		const described: string[] = [];
		await using ui = await nativeShell();
		const { list, quit } = await processes(ui, fakeHost(described));
		const initial = { ...list().p };

		ui.type("\x05");

		expect(list()?.p).toEqual(initial);
		ui.type("G");
		const last = { ...list().p };
		expect(last).not.toEqual(initial);
		ui.type("g");
		expect(list()?.p).toEqual(last);
		ui.type("g");
		expect(list()?.p).toEqual(initial);
		ui.type("/");
		for (const key of "web") ui.type(key);
		ui.type("\n");
		expect(ui.children(list()).filter(n => n.k === "item")).toHaveLength(1);
		ui.type(" ");
		await settle();
		expect(described).toEqual(["web"]);
		ui.type("h"); // Info → process table, rather than a text shortcut.
		expect(list()).toBeDefined();
		ui.type("\x1b");
		expect(ui.children(list()).filter(n => n.k === "item")).toHaveLength(2);
		ui.type("\x1b");
		await quit;
	});
});

describe("git native", () => {
	const file = (path: string, area: ChangedFile["area"]): ChangedFile => ({ path, kind: "modified", area });
	const model: GitTuiModel = {
		cwd: "/repo",
		branch: "main",
		clean: false,
		unstaged: [file("src/a.ts", "unstaged"), file("README.md", "unstaged")],
		staged: [],
		headCommit: null,
		refresh: async () => false,
		loadChangeStats: async () => false,
		loadHeadFiles: async () => false,
		streamContents: async changed => ({
			kind: "text",
			oldText: `// ${changed.path}\nconst a = 1;\n`,
			newText: `// ${changed.path}\nconst a = 2;\n`,
			streamResult: undefined as never, // the synchronous differ runs without a streamed result
		}),
		stage: async () => {},
		unstage: async () => {},
		discard: async () => {},
		commit: async () => {},
		applyPatch: async () => {},
	};

	it("retains an accepted file search until Escape clears it before closing", async () => {
		await using ui = await nativeShell();
		let component!: GitAppModel;
		const running = presentGitApp(
			ui.shell,
			{
				model,
				createAvatarSource: () => ({ get: () => null }),
				aiStage: async () => ({ matchedFiles: 0, totalFiles: 0, stagedHunks: 0, totalHunks: 0, wholeFiles: 0 }),
				generateCommitMessage: async () => {
					throw new Error("unused");
				},
			},
			app => {
				component = app;
			},
		);
		let closed = false;
		void running.then(() => {
			closed = true;
		});
		try {
			await Bun.sleep(0);
			ui.type("/");
			for (const key of "README") ui.type(key);
			ui.type("\n");
			await Bun.sleep(0);
			expect(component.navigationSnapshot()).toMatchObject({
				sidebar: { search: { value: "README", focused: false } },
			});
			expect(closed).toBe(false);

			ui.type("\x1b");
			await Bun.sleep(0);
			expect(component.navigationSnapshot()).toMatchObject({
				sidebar: { search: { value: "", focused: false } },
			});
			expect(closed).toBe(false);

			ui.type("\x1b");
			await running;
			expect(closed).toBe(true);
		} finally {
			component.quit();
			await running;
		}
	});

	it("switches the diff layout from the segmented control and opens a clicked file", async () => {
		await using ui = await nativeShell(undefined, { cols: 150 });
		const closed = presentGitApp(ui.shell, {
			model,
			createAvatarSource: () => ({ get: () => null }),
			aiStage: async () => ({ matchedFiles: 0, totalFiles: 0, stagedHunks: 0, totalHunks: 0, wholeFiles: 0 }),
			generateCommitMessage: async () => {
				throw new Error("unused");
			},
		});
		try {
			await settle();
			const sf = ui.sf;
			const diff = () => ui.node("diff");
			const path = () => nodes(ui).find(n => n.p.role === "omp.app.git.path");
			expect(diff()?.p).toMatchObject({ mode: "split", path: "src/a.ts" });

			// The Wrap lines tool reaches the drawn diff (off, as in the terminal, until toggled).
			expect(diff()?.p).toMatchObject({ wrap: false });
			ui.click("button", "wrap");
			await settle();
			expect(diff()?.p).toMatchObject({ wrap: true });

			const views = nodes(ui).find(n => n.k === "tabs" && (n.p as { active?: string }).active === "split");
			ui.send({ ev: "select", sf, id: views?.id ?? "", item: "inline" });
			await settle();
			expect(diff()?.p).toMatchObject({ mode: "unified" });
			expect(diff()?.p).toMatchObject({ text: expect.stringContaining("+const a = 2;") });

			const readme = nodes(ui).find(n => n.k === "item" && JSON.stringify(n.p).includes("README.md"));
			const list = nodes(ui).find(n => n.k === "list" && (n.c ?? []).some(child => child === readme?.id));
			ui.send({ ev: "select", sf, id: list?.id ?? "", item: readme?.id.split("/").at(-1) ?? "" });
			await settle();
			expect(JSON.stringify(path()?.p)).toContain("README.md");
			expect(diff()?.p).toMatchObject({ path: "README.md" });
		} finally {
			ui.type("q");
			await closed;
		}
	});
	/** Open a 60-line file whose lines 5 and 6 changed, type `keys` into the diff, and return the applied patches. */
	async function patchesAfter(keys: readonly string[]): Promise<string[]> {
		await using ui = await nativeShell();
		const original = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
		const changed = original.replace("line 5\nline 6", "changed 5\nchanged 6").replace("line 40\n", "changed 40\n");
		const patches: string[] = [];
		const loaded = Promise.withResolvers<void>();
		const closed = presentGitApp(ui.shell, {
			model: {
				...model,
				unstaged: [file("lines.txt", "unstaged")],
				streamContents: async () => {
					loaded.resolve();
					return {
						kind: "text",
						oldText: original,
						newText: changed,
						streamResult: undefined as never,
					};
				},
				applyPatch: async patch => {
					patches.push(patch);
				},
			},
			createAvatarSource: () => ({ get: () => null }),
			aiStage: async () => ({ matchedFiles: 0, totalFiles: 0, stagedHunks: 0, totalHunks: 0, wholeFiles: 0 }),
			generateCommitMessage: async () => {
				throw new Error("unused");
			},
		});
		try {
			await loaded.promise;
			await settle();
			expect(JSON.stringify(ui.node("diff").p)).toContain("changed 5");
			for (const key of keys) ui.type(key);
			await settle();
			return patches;
		} finally {
			ui.type("q");
			await closed;
		}
	}
	it("stages the focused diff row on Space without staging its adjacent change", async () => {
		// `gg` is the shared first-row motion; a lone `g` is only its prefix.
		const patches = await patchesAfter(["\t", "g", "g", "j", "j", "j", "j", " "]);
		expect(patches).toHaveLength(1);
		expect(patches[0]).toContain("+changed 5");
		expect(patches[0]).not.toContain("+changed 6");
	});

	it("stages the focused hunk on Space in hunk view", async () => {
		const patches = await patchesAfter(["\t", "4", " "]);
		expect(patches).toHaveLength(1);
		expect(patches[0]).toContain("+changed 5");
		expect(patches[0]).toContain("+changed 6");
	});

	it("stages the cursor's later hunk rather than the previously selected hunk", async () => {
		const patches = await patchesAfter(["\t", "4", "G", "k", " "]);
		expect(patches).toHaveLength(1);
		expect(patches[0]).toContain("+changed 40");
		expect(patches[0]).not.toContain("+changed 5");
		expect(patches[0]).not.toContain("+changed 6");
	});

	/** A 1×1 PNG side of an image change. */
	const pngSide: AssetFileContents["old"] = {
		kind: "image",
		image: {
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
			mimeType: "image/png",
			sourceMimeType: "image/png",
			widthPx: 1,
			heightPx: 1,
			byteLength: 68,
			key: "logo",
		},
	};

	/** Open the overlay on one changed image in `area` under a local terminal advertising `kinds`, and return its asset nodes. */
	async function describeImageChange(
		area: ChangedFile["area"],
		contents: AssetFileContents,
		kinds: readonly TspKind[] = TSP_KINDS,
	) {
		await using ui = await nativeShell(undefined, { kinds });
		const changed = file("assets/logo.png", area);
		const closed = presentGitApp(ui.shell, {
			model: {
				...model,
				unstaged: area === "unstaged" ? [changed] : [],
				staged: area === "staged" ? [changed] : [],
				streamContents: async () => contents,
			},
			createAvatarSource: () => ({ get: () => null }),
			aiStage: async () => ({ matchedFiles: 0, totalFiles: 0, stagedHunks: 0, totalHunks: 0, wholeFiles: 0 }),
			generateCommitMessage: async () => {
				throw new Error("unused");
			},
		});
		try {
			const role = (n: { p?: unknown }) => (n.p as { role?: string } | undefined)?.role;
			await settle();
			const all = nodes(ui);
			return {
				media: all
					.filter(n => n.k === "media")
					.map(n => {
						const { path, rev, link } = n.p as { path: string; rev?: string; link?: string };
						return { path, rev, link };
					}),
				heads: all.filter(n => role(n) === "omp.app.git.media-head").map(n => JSON.stringify(n.p)),
				notes: all.filter(n => role(n) === "omp.app.git.media-none").map(n => JSON.stringify(n.p)),
				kv: nodes(ui).find(n => n.k === "kv")?.p,
			};
		} finally {
			ui.type("q");
			await closed;
		}
	}
	it("compares an unstaged image change as index and worktree media nodes when the terminal has media", async () => {
		const shown = await describeImageChange("unstaged", {
			kind: "asset",
			old: pngSide,
			new: pngSide,
			oldRef: { path: "/repo/assets/logo.png", rev: ":0" },
			newRef: { path: "/repo/assets/logo.png" },
		});
		expect(shown.media).toEqual([
			{ path: "/repo/assets/logo.png", rev: ":0", link: "git-compare" },
			{ path: "/repo/assets/logo.png", rev: undefined, link: "git-compare" },
		]);
		expect(shown.heads).toHaveLength(2);
		expect(shown.heads[0]).toContain("Before · PNG");
		expect(shown.heads[1]).toContain("After · PNG");
		expect(shown.kv).toBeUndefined();
	});

	it("compares a staged image change as HEAD and index media nodes when the terminal has media", async () => {
		const shown = await describeImageChange("staged", {
			kind: "asset",
			old: pngSide,
			new: pngSide,
			oldRef: { path: "/repo/assets/old-logo.png", rev: "HEAD" },
			newRef: { path: "/repo/assets/logo.png", rev: ":0" },
		});
		expect(shown.media).toEqual([
			{ path: "/repo/assets/old-logo.png", rev: "HEAD", link: "git-compare" },
			{ path: "/repo/assets/logo.png", rev: ":0", link: "git-compare" },
		]);
		expect(shown.notes).toEqual([]);
	});

	it("shows an added image's missing side as a note beside its media node", async () => {
		const shown = await describeImageChange("staged", {
			kind: "asset",
			old: { kind: "empty" },
			new: pngSide,
			newRef: { path: "/repo/assets/logo.png", rev: ":0" },
		});
		expect(shown.media).toEqual([{ path: "/repo/assets/logo.png", rev: ":0", link: "git-compare" }]);
		expect(shown.notes).toHaveLength(1);
		expect(shown.notes[0]).toContain("Did not exist");
	});

	it("falls back to the before/after facts when the terminal lacks media", async () => {
		const shown = await describeImageChange(
			"staged",
			{
				kind: "asset",
				old: pngSide,
				new: pngSide,
				oldRef: { path: "/repo/assets/logo.png", rev: "HEAD" },
				newRef: { path: "/repo/assets/logo.png", rev: ":0" },
			},
			TSP_KINDS.filter(kind => kind !== "media"),
		);
		expect(shown.media).toEqual([]);
		expect(JSON.stringify(shown.kv)).toContain("image 1×1");
	});
});

describe("cleanse board native", () => {
	const assignment = { index: 0, groups: [{ file: "a.ts" }], weight: 1 };

	it("keeps the live node until the board changes and meters repair progress", async () => {
		await using ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(k => k !== "agent" && k !== "meter") });
		const run = new CleanseRun();
		ui.shell.overlays.show(() => CleansePanel({ run }));
		const live = () => nodes(ui).find(n => n.p.role === "omp.cleanse.live");
		expect(live()).toBeUndefined();
		run.agentStarted("CleanseA", assignment);
		run.agentStarted("CleanseB", { ...assignment, index: 1 });
		const first = live()!;
		expect(live()).toBe(first);
		expect(JSON.stringify(ui.tree(first.id))).toContain("a.ts");
		expect(ui.node("progress").p.value).toBe(0);
		run.agentFinished({ name: "CleanseA", success: true }, assignment);
		expect(ui.node("progress").p.value).toBe(0.5);
		expect(nodes(ui).some(n => n.p.role === "omp.cleanse.outcome")).toBe(true);
	});
	it("draws running lanes as agent rows under a meter when the terminal has those kinds", async () => {
		await using ui = await nativeShell();
		const model = new CleanseRun();
		ui.shell.overlays.show(() => CleansePanel({ run: model }));
		model.agentStarted("CleanseA", assignment);
		model.agentStarted("CleanseB", { ...assignment, index: 1, groups: [{ file: "b.ts" }, { file: "c.ts" }] });
		model.agentFinished({ name: "CleanseA", success: true }, assignment);
		const described = nodes(ui);
		expect(described.some(n => n.k === "progress")).toBe(false);
		expect(described.find(n => n.k === "meter")?.p).toMatchObject({ value: 0.5 });
		const lanes = described.filter(n => n.k === "agent");
		expect(lanes.map(n => n.p)).toMatchObject([{ name: "B", status: "running", task: [{ t: "b.ts +1" }] }]);
	});
});

let previousVimMode: boolean;
beforeEach(() => {
	ensureTheme();
	previousVimMode = getMenuSearchVimMode();
	setMenuSearchVimMode(true);
});
afterEach(() => {
	setMenuSearchVimMode(previousVimMode);
});
