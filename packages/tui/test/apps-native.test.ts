import { getMenuSearchVimMode, setMenuSearchVimMode } from "@oh-my-pi/pi-tui/components/menu-navigation";
import { describe, expect, it, spyOn, beforeEach, afterEach } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { TUI } from "@oh-my-pi/pi-tui";
import { CleanseBoardModel } from "../src/apps/cleanse-board";
import { GitTuiComponent, showGitOverlay } from "../src/apps/git/git-tui";
import type { AssetFileContents, ChangedFile, GitTuiModel } from "../src/apps/git/state";
import { initTheme } from "../src/theme/theme";
import { TspHarness } from "./native/tsp-harness";
import type { PsBoard } from "../src/apps/ps-data";
import { type PsTopHost, PsTopComponent } from "../src/apps/ps-top";
import type { DescribeContext, NativeChild, NativeNode } from "../src/native/node";
import { TSP_KINDS, type TspKind } from "@oh-my-pi/pi-wire";
import type { ProcSpec, UnitScope, UnitSnapshot } from "../src/tools/daemon";
import { VirtualTerminal } from "./virtual-terminal";

function nodes(children: readonly NativeChild[] | undefined): NativeNode[] {
	const out: NativeNode[] = [];
	for (const child of children ?? []) {
		if ("k" in child) out.push(child, ...nodes(child.c));
	}
	return out;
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
		const tui = new TUI(new VirtualTerminal(80, 24));
		let rendered = Promise.withResolvers<void>();
		spyOn(tui, "requestRender").mockImplementation(() => rendered.resolve());
		const component = new PsTopComponent(tui, { all: false }, fakeHost(described));
		void component.run();
		await rendered.promise;
		try {
			const list = () => nodes([component.describe()]).find(n => n.k === "list");
			const items = nodes(list()?.c).filter(n => n.k === "item");
			expect(items).toHaveLength(2);
			const [api, web] = items;
			expect(list()?.p).toMatchObject({ selected: api.key });

			component.handleNativeEvent({ type: "select", key: "", item: web.key ?? "" });
			expect(list()?.p).toMatchObject({ selected: web.key });

			rendered = Promise.withResolvers<void>();
			component.handleNativeEvent({ type: "activate", key: "", item: web.key ?? "" });
			await rendered.promise;
			expect(described).toEqual(["web"]);
			expect(nodes([component.describe()]).some(n => n.p?.role === "omp.ps.info")).toBe(true);
		} finally {
			component.dispose();
		}
	});

	it.each(["keyboard", "native", "refresh", "new generation"] as const)(
		"invalidates an armed Kill when the %s changes the target",
		async change => {
			const tui = new TUI(new VirtualTerminal(80, 24));
			let rendered = Promise.withResolvers<void>();
			const renderSpy = spyOn(tui, "requestRender").mockImplementation(() => rendered.resolve());
			const api = unit("api");
			const web = unit("web");
			let units = [api, web];
			let refresh!: () => void;
			const killed: UnitSnapshot[] = [];
			const component = new PsTopComponent(
				tui,
				{ all: false },
				{
					...fakeHost([]),
					collectBoard: async () => ({
						daemon: { pid: 42, build: "test", startedAt: 0 },
						reports: [{ scope, units }],
					}),
					watch: onChange => {
						refresh = onChange;
						return () => {};
					},
					act: async (current, verb) => {
						if (verb === "kill") killed.push(current);
						return current;
					},
				},
			);
			const action = (act: string) => {
				component.handleNativeEvent({ type: "action", key: "", act, mods: [] });
			};
			const confirmation = () => nodes([component.describe()]).find(n => n.p?.role === "omp.app.confirm");
			const confirmAction = (panel: NativeNode | undefined): string => {
				const button = nodes(panel?.c).find(n => n.key === "kill-confirm");
				const act = button?.k === "row" || button?.k === "button" ? button.p?.actions?.click : undefined;
				if (typeof act !== "string") throw new Error("no Kill confirmation described");
				return act;
			};
			void component.run();
			await rendered.promise;
			try {
				action("kill");
				expect(JSON.stringify(confirmation())).toContain("api");
				const stale = confirmAction(confirmation());
				let target = web;
				if (change === "keyboard") {
					component.handleInput("\x1b[B");
					expect(confirmation()).toBeUndefined();
					component.handleInput("\x1b[A");
					expect(confirmation()).toBeUndefined(); // Returning to A cannot re-arm its prompt.
					component.handleInput("\x1b[B");
				} else if (change === "native") {
					const item = nodes([component.describe()])
						.filter(n => n.k === "item")
						.at(-1);
					component.handleNativeEvent({ type: "select", key: "", item: item!.key! });
				} else {
					if (change === "new generation") target = { ...api, generation: "g2", pids: [200] };
					units = change === "refresh" ? [web] : [target, web];
					rendered = Promise.withResolvers<void>();
					refresh();
					await rendered.promise;
				}
				action(stale);
				expect(killed).toEqual([]);
				expect(confirmation()).toBeUndefined();

				action("kill");
				expect(JSON.stringify(confirmation())).toContain(target.label);
				const current = confirmAction(confirmation());
				action(stale); // A stale click cannot approve a different prompt either.
				expect(killed).toEqual([]);
				action(current);
				action(current);
				expect(killed).toEqual([target]);
				if (change === "keyboard") {
					component.handleInput("x");
					expect(killed).toEqual([target, target]);
				}
			} finally {
				component.dispose();
				renderSpy.mockRestore();
			}
		},
	);

	it("shares row motions, view-only scroll and slash filtering without stealing literal input", async () => {
		const described: string[] = [];
		const tui = new TUI(new VirtualTerminal(90, 24));
		let rendered = Promise.withResolvers<void>();
		const renderSpy = spyOn(tui, "requestRender").mockImplementation(() => rendered.resolve());
		const component = new PsTopComponent(tui, { all: false }, fakeHost(described));
		const running = component.run();
		await rendered.promise;
		await Promise.resolve();
		try {
			const list = () => nodes([component.describe()]).find(n => n.k === "list");
			const initial = list()?.p;
			component.render(90);
			component.handleInput("\x05");
			component.render(90);
			expect(list()?.p).toEqual(initial);
			component.handleInput("G");
			const last = list()?.p;
			expect(last).not.toEqual(initial);
			component.handleInput("g");
			expect(list()?.p).toEqual(last);
			component.handleInput("g");
			expect(list()?.p).toEqual(initial);
			component.handleInput("/");
			for (const key of "web") component.handleInput(key);
			component.handleInput("\n");
			expect(nodes(list()?.c).filter(n => n.k === "item")).toHaveLength(1);
			rendered = Promise.withResolvers<void>();
			component.handleInput(" ");
			await rendered.promise;
			expect(described).toEqual(["web"]);
			component.handleInput("h"); // Info → process table, rather than a text shortcut.
			expect(list()).toBeDefined();
			component.handleInput("\x1b");
			expect(nodes(list()?.c).filter(n => n.k === "item")).toHaveLength(2);
			component.handleInput("\x1b");
			await running;
		} finally {
			component.dispose();
			renderSpy.mockRestore();
		}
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
		await initTheme();
		const tui = new TUI(new VirtualTerminal(120, 30));
		const component = new GitTuiComponent(tui, {
			model,
			createAvatarSource: () => ({ get: () => null }),
			aiStage: async () => ({ matchedFiles: 0, totalFiles: 0, stagedHunks: 0, totalHunks: 0, wholeFiles: 0 }),
			generateCommitMessage: async () => {
				throw new Error("unused");
			},
		});
		let closed = false;
		const running = component.run().then(() => {
			closed = true;
		});
		try {
			await Bun.sleep(0);
			component.handleInput("/");
			for (const key of "README") component.handleInput(key);
			component.handleInput("\n");
			await Bun.sleep(0);
			expect(component.navigationSnapshot()).toMatchObject({
				sidebar: { search: { value: "README", focused: false } },
			});
			expect(closed).toBe(false);

			component.handleInput("\x1b");
			await Bun.sleep(0);
			expect(component.navigationSnapshot()).toMatchObject({
				sidebar: { search: { value: "", focused: false } },
			});
			expect(closed).toBe(false);

			component.handleInput("\x1b");
			await running;
			expect(closed).toBe(true);
		} finally {
			component.leaveMenu();
			component.dispose();
			await running;
		}
	});

	it("switches the diff layout from the segmented control and opens a clicked file", async () => {
		await initTheme();
		const h = await TspHarness.start(undefined, { cols: 150, rows: 40 });
		const settle = async (): Promise<void> => {
			for (let i = 0; i < 4; i++) {
				await Bun.sleep(0); // zero-delay yield: lets the model's async file load settle, no wall-clock wait
				h.tui.requestRender();
				h.flush(10);
			}
		};
		const closed = showGitOverlay(h.tui, {
			model,
			createAvatarSource: () => ({ get: () => null }),
			aiStage: async () => ({ matchedFiles: 0, totalFiles: 0, stagedHunks: 0, totalHunks: 0, wholeFiles: 0 }),
			generateCommitMessage: async () => {
				throw new Error("unused");
			},
		});
		try {
			await settle();
			const sf = h.terminal.surface ?? "";
			const diff = () => h.find(n => n.k === "diff");
			const path = () => h.find(n => (n.p as { role?: string } | undefined)?.role === "omp.app.git.path");
			expect(diff()?.p).toMatchObject({ mode: "split", path: "src/a.ts" });

			// The Wrap lines tool reaches the drawn diff (off, as in the terminal, until toggled).
			expect(diff()?.p).toMatchObject({ wrap: false });
			const wrap = h.find(n => n.id.endsWith("/wrap"));
			h.event({ ev: "action", sf, id: wrap?.id ?? "", act: "wrap" });
			await settle();
			expect(diff()?.p).toMatchObject({ wrap: true });

			const views = h.find(n => n.k === "tabs" && (n.p as { active?: string }).active === "split");
			h.event({ ev: "select", sf, id: views?.id ?? "", item: "inline" });
			await settle();
			expect(diff()?.p).toMatchObject({ mode: "unified" });
			expect(diff()?.p).toMatchObject({ text: expect.stringContaining("+const a = 2;") });

			const readme = h.find(n => n.k === "item" && JSON.stringify(n.p).includes("README.md"));
			const list = h.find(n => n.k === "list" && (n.c ?? []).some(child => child.id === readme?.id));
			h.event({ ev: "select", sf, id: list?.id ?? "", item: readme?.id.split("/").at(-1) ?? "" });
			await settle();
			expect(JSON.stringify(path()?.p)).toContain("README.md");
			expect(diff()?.p).toMatchObject({ path: "README.md" });
		} finally {
			h.terminal.send("q");
			h.flush();
			await closed;
			h.tui.stop();
		}
	});

	/** Open a 60-line file whose lines 5 and 6 changed, type `keys` into the diff, and return the applied patches. */
	async function patchesAfter(keys: readonly string[]): Promise<string[]> {
		await initTheme();
		const h = await TspHarness.start(undefined, { cols: 150, rows: 24 });
		const original = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
		const changed = original.replace("line 5\nline 6", "changed 5\nchanged 6").replace("line 40\n", "changed 40\n");
		const patches: string[] = [];
		const loaded = Promise.withResolvers<void>();
		const closed = showGitOverlay(h.tui, {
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
			const ready = () => h.find(node => node.k === "diff" && JSON.stringify(node.p).includes("changed 5"));
			for (let i = 0; i < 10 && !ready(); i++) {
				await Promise.resolve();
				h.tui.requestRender();
				h.flush(10);
			}
			expect(ready()).toBeDefined();
			for (const key of keys) {
				h.terminal.send(key);
				h.flush();
			}
			await Promise.resolve();
			return patches;
		} finally {
			h.terminal.send("q");
			h.flush();
			await closed;
			h.tui.stop();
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
		await initTheme();
		// A blob cache marks the terminal as on this machine, able to open media paths.
		await using blobDir = await TempDir.create("@omp-git-media-");
		const h = await TspHarness.start(undefined, { cols: 150, rows: 40, kinds, blobDir: blobDir.path() });
		const changed = file("assets/logo.png", area);
		const closed = showGitOverlay(h.tui, {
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
			const shown = () => h.find(n => role(n) === "omp.app.git.compare" || n.k === "kv");
			for (let i = 0; i < 10 && !shown(); i++) {
				await Promise.resolve();
				h.tui.requestRender();
				h.flush(10);
			}
			return {
				media: h
					.findAll(n => n.k === "media")
					.map(n => {
						const { path, rev, link } = n.p as { path: string; rev?: string; link?: string };
						return { path, rev, link };
					}),
				heads: h.findAll(n => role(n) === "omp.app.git.media-head").map(n => JSON.stringify(n.p)),
				notes: h.findAll(n => role(n) === "omp.app.git.media-none").map(n => JSON.stringify(n.p)),
				kv: h.find(n => n.k === "kv")?.p,
			};
		} finally {
			h.terminal.send("q");
			h.flush();
			await closed;
			h.stop();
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

function context(kinds: readonly TspKind[]): DescribeContext {
	return { cols: 120, reduceMotion: false, dark: true, supports: kind => kinds.includes(kind), feature: () => true };
}

describe("cleanse board native", () => {
	const assignment = { index: 0, groups: [{ file: "a.ts" }], weight: 1 };

	it("keeps the live node until the board changes and meters repair progress", () => {
		const cx = context([]);
		const model = new CleanseBoardModel();
		expect(model.describeLive(cx)).toBeUndefined();
		model.agentStarted("CleanseA", assignment);
		model.agentStarted("CleanseB", { ...assignment, index: 1 });
		const first = model.describeLive(cx);
		expect(model.describeLive(cx)).toBe(first);

		model.agentFinished({ name: "CleanseA", success: true }, assignment);
		const next = model.describeLive(cx);
		expect(next).not.toBe(first);
		const progress = nodes(next ? [next] : []).find(n => n.k === "progress");
		expect(progress?.p).toMatchObject({ value: 0.5 });
		expect(model.lastSettled?.p).toMatchObject({ role: "omp.cleanse.outcome" });
	});

	it("draws running lanes as agent rows under a meter when the terminal has those kinds", () => {
		const model = new CleanseBoardModel();
		model.agentStarted("CleanseA", assignment);
		model.agentStarted("CleanseB", { ...assignment, index: 1, groups: [{ file: "b.ts" }, { file: "c.ts" }] });
		model.agentFinished({ name: "CleanseA", success: true }, assignment);
		const live = model.describeLive(context(["agent", "meter"]));
		const described = nodes(live ? [live] : []);
		expect(described.some(n => n.k === "progress")).toBe(false);
		expect(described.find(n => n.k === "meter")?.p).toMatchObject({ value: 0.5 });
		const lanes = described.filter(n => n.k === "agent");
		expect(lanes.map(n => n.p)).toMatchObject([{ name: "B", status: "running", task: [{ t: "b.ts +1" }] }]);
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
