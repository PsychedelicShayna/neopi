import { Database, Statement } from "bun:sqlite";
import * as fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { getProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import * as startupCache from "../src/modes/interactive/startup-cache";
import { beginStartupComposer } from "../src/modes/startup-composer";
import { stopPendingStartupComposer, takeStartupComposerLease } from "../src/modes/startup-frame";
import { getCurrentThemeName, initTheme } from "../src/ui/theme/service";
import { StartupCache } from "../src/modes/interactive/startup-cache";
import { predictedStatusLine, type StatusPrediction } from "../src/modes/interactive/status-prediction";
import { effectiveStatusSettings, segmentView } from "../src/ui/status/segments";
import { createModeTerminal } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/ucodingagen28";

const prediction: StatusPrediction = {
	settings: { preset: "custom", leftSegments: ["pi", "model"], rightSegments: ["context_pct"] },
	facts: {
		model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
		thinkingLevel: "high",
		usingSubscription: true,
		autoCompact: true,
		fastTier: "ultrafast",
		context: { tokens: 6_000, window: 200_000, percent: 3 },
	},
};

describe("startup cache status prediction", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;

	afterEach(() => {
		cache?.close();
		dir?.removeSync();
	});

	function open(): StartupCache {
		dir ??= TempDir.createSync("pi-startup-cache-status-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		return cache;
	}

	it("predicts the bar for the project it was written in and for projects that never ran", () => {
		open().writeStatus("/work/alpha", prediction);
		cache?.close();
		const reopened = open();
		expect(reopened.read("/work/alpha").status).toEqual(prediction);
		expect(reopened.read("/work/never-ran").status).toEqual(prediction);
	});

	it("keeps a project-only default out of another folder's first frame", () => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		const local = { ...prediction, facts: { ...prediction.facts, thinkingLevel: "low" } };
		store.writeStatus("/work/beta", local, { local: true });
		expect(store.read("/work/beta").status).toEqual(local);
		expect(store.read("/work/new").status).toEqual(prediction);
	});

	it("keeps a project's own prediction over the newest one from elsewhere", () => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		const beta = { ...prediction, facts: { ...prediction.facts, thinkingLevel: "low" } };
		store.writeStatus("/work/beta", beta);
		expect(store.read("/work/alpha").status?.facts.thinkingLevel).toBe("high");
		expect(store.read("/work/gamma").status?.facts.thinkingLevel).toBe("low");
	});

	it("remembers the screen mode for the next first frame; older entries start inline", () => {
		const store = open();
		const older = {
			quiet: false,
			composerShape: "box",
			resizeScrollback: "rebuild",
			autocompleteMaxVisible: 5,
			vim: false,
			imeSafeCursor: false,
		} as const;
		store.write("/work/alpha", { ...older, screen: "fullscreen" }, {});
		expect(store.read("/work/alpha").preferences?.screen).toBe("fullscreen");
		// An entry written before the setting existed carries no screen field.
		store.write("/work/gamma", older as startupCache.StartupPreferences, {});
		expect(store.read("/work/gamma").preferences?.screen).toBe("inline");
	});

	it("ignores a stored prediction that names segments the bar does not have", () => {
		const store = open();
		store.writeStatus("/work/alpha", {
			...prediction,
			settings: JSON.parse('{"leftSegments":["pi","retired_segment"]}'),
		});
		expect(store.read("/work/alpha").status).toBeUndefined();
	});
});

describe("interactive mode status prediction", () => {
	const h = useModeHarness("pi-status-prediction-", 24, {
		"statusLine.segmentOptions": { model: { showProvider: true } },
	});
	afterEach(() => vi.restoreAllMocks());

	/** Run init()'s deferred startup pass, which writes the prediction, against a temporary cache. */
	async function predictOnStartup(): Promise<StartupCache> {
		const cache = StartupCache.open(h.dir.join("composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		// The pass ends with the model-connection prewarm.
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		try {
			await h.mode.init();
			await startupRan.promise;
		} finally {
			h.mode.stop();
		}
		return cache;
	}

	it("caches the configured default model, not the model this session switched to", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const predicted = cache.read(getProjectDir()).status!;
		// The other project's first frame shares a global default.
		const elsewhere = cache.read(h.dir.join("never-ran")).status;
		cache.close();
		// The live session runs claude-sonnet-4-5 (a `--model` launch, a temporary switch, a focused agent).
		expect(predicted.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toEqual(predicted);
		const bar = predictedStatusLine(predicted, h.dir.path());
		const label = segmentView("model", bar.facts(), effectiveStatusSettings(bar.settings()))
			?.spans.map(part => part.t)
			.join("");
		expect(label).toContain("Anthropic/");
	});

	it("keeps a project-scoped default out of other folders' first frame", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setProjectModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const own = cache.read(getProjectDir()).status;
		const elsewhere = cache.read(h.dir.join("never-ran")).status;
		cache.close();
		expect(own?.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toBeUndefined();
	});
});

describe("startup frame appearance", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;

	afterEach(async () => {
		stopPendingStartupComposer();
		vi.restoreAllMocks();
		cache?.close();
		dir?.removeSync();
		initTheme();
	});

	/** Start a startup frame on a fresh memory terminal against the temporary cache. */
	async function startFrame(cwd: string) {
		const term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: term.memory.options, version: "test", cwd, exit: () => {} });
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no startup frame");
		await lease.ready;
		return { term, lease };
	}

	it("paints the next launch for the background the terminal reported", async () => {
		dir = TempDir.createSync("pi-startup-appearance-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		const cwd = dir.path();

		const first = await startFrame(cwd);
		expect(getCurrentThemeName()).toBe("dark");
		first.term.feed("\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
		await first.term.settle();
		expect(cache.read(cwd).appearance).toBe("light");
		await first.lease.frame.shell.stop();
		first.term.dispose();

		const second = await startFrame(cwd);
		expect(getCurrentThemeName()).toBe("light");
		await second.lease.frame.shell.stop();
		second.term.dispose();
	});
});

describe("composer startup cache", () => {
	function statusFor(thinkingLevel: string): StatusPrediction {
		return {
			settings: {
				leftSegments: ["model", "usage:anthropic:5h", "usage:anthropic:7d:fable", "context_bar", "cache"],
				contextLine: "embedded",
			},
			facts: {
				...prediction.facts,
				thinkingLevel,
				autoThinking: false,
				compaction: { thresholdPercent: 80, speculationPercent: null },
			},
		};
	}
	let temp: TempDir;
	let root: string;
	let dbPath: string;

	beforeEach(() => {
		temp = TempDir.createSync("@pi-composer-cache-");
		root = temp.path();
		dbPath = path.join(root, "cache", "composer.db");
	});

	afterEach(() => {
		temp.removeSync();
	});

	it("round-trips per-project speculation and serves settings-derived rows to projects without their own", () => {
		const project = path.join(root, "project");
		const other = path.join(root, "other");
		const preferences = {
			quiet: false,
			imeSafeCursor: false,
			screen: "inline" as const,
			resizeScrollback: "preserve" as const,
			vim: true,
			startupBranding: "classic" as const,
			composerShape: "rail",
			autocompleteMaxVisible: 7,
		};
		const theme = { symbolPreset: "ascii" as const, colorBlindMode: true, darkTheme: "dark", lightTheme: "light" };
		const status = statusFor("high");
		const writer = StartupCache.open(dbPath);
		writer.write(project, preferences, theme);
		writer.writeStatus(project, status);
		writer.close();

		// A separate connection sees everything: the next launch reads what this one wrote.
		const reader = StartupCache.open(dbPath);
		expect(reader.read(project)).toEqual({ preferences, theme, status });
		// Theme and status follow the user.
		expect(reader.read(other)).toEqual({ preferences, theme, status });
		reader.close();
	});

	it("skips write transactions for identical payloads", () => {
		const project = path.join(root, "project");
		const cache = StartupCache.open(dbPath);
		const observer = new Database(dbPath, { readonly: true });
		// data_version moves only when another connection commits a change.
		const dataVersion = () => observer.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
		const statementRuns = vi.spyOn(Statement.prototype, "run");
		const transactions = vi.spyOn(Database.prototype, "transaction");
		try {
			cache.writeStatus(project, statusFor("high"));
			const written = dataVersion();
			statementRuns.mockClear();
			transactions.mockClear();

			// Same connection: nothing reaches SQLite.
			cache.writeStatus(project, statusFor("high"));
			// Next launch: values learned by read() are not written back either.
			const next = StartupCache.open(dbPath);
			next.read(project);
			next.writeStatus(project, statusFor("high"));
			expect(statementRuns).not.toHaveBeenCalled();
			expect(transactions).not.toHaveBeenCalled();

			// Without a prior read, the upsert guard still leaves identical rows untouched.
			const blind = StartupCache.open(dbPath);
			blind.writeStatus(project, statusFor("high"));
			expect(dataVersion()).toBe(written);

			next.writeStatus(project, statusFor("low"));
			expect(dataVersion()).not.toBe(written);
			expect(cache.read(path.join(root, "fresh")).status?.facts.thinkingLevel).toBe("low");
			next.close();
			blind.close();
		} finally {
			statementRuns.mockRestore();
			transactions.mockRestore();
			observer.close();
			cache.close();
		}
	});

	it("drops a store written in an older payload format", async () => {
		const project = path.join(root, "project");
		await fs.mkdir(path.dirname(dbPath), { recursive: true });
		const legacy = new Database(dbPath);
		legacy.run(
			"CREATE TABLE entries (project TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (project, kind)) WITHOUT ROWID",
		);
		legacy.run("INSERT INTO entries VALUES (?, ?, ?)", [project, "status", JSON.stringify(statusFor("high"))]);
		legacy.close();

		const cache = StartupCache.open(dbPath);
		expect(cache.read(project).status).toBeUndefined();
		cache.close();
	});

	it("loads XDG_CACHE_HOME from the home .env before the first cache access", async () => {
		if (process.platform === "win32") return;

		const home = path.join(root, "home");
		const xdgCache = path.join(root, "xdg-cache");
		const project = path.join(root, "project");
		await Promise.all([
			fs.mkdir(home, { recursive: true }),
			fs.mkdir(path.join(xdgCache, "omp"), { recursive: true }),
		]);
		await Bun.write(path.join(home, ".env"), `XDG_CACHE_HOME=${xdgCache}\n`);

		const composerCacheModule = Bun.resolveSync("../src/modes/interactive/startup-cache", import.meta.dir);
		const script = [
			'import * as path from "node:path";',
			`import { StartupCache } from ${JSON.stringify(composerCacheModule)};`,
			"const cache = StartupCache.open();",
			`cache.write(${JSON.stringify(project)}, {}, {});`,
			"cache.close();",
			`const expected = path.join(${JSON.stringify(xdgCache)}, "omp", "cache", "composer.db");`,
			"process.stdout.write(String(await Bun.file(expected).exists()));",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
			cwd: root,
			env: {
				...process.env,
				HOME: home,
				XDG_CACHE_HOME: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);

		expect(exitCode, stderr).toBe(0);
		expect(stdout).toBe("true");
	});
});
