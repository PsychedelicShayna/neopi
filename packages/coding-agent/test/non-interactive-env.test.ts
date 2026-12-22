import type { Subprocess } from "bun";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildNonInteractiveEnv, NON_INTERACTIVE_ENV } from "@oh-my-pi/pi-coding-agent/exec/non-interactive-env";

describe("buildNonInteractiveEnv", () => {
	const utf8 = { LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
	const legacy = { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", PYTHONUTF8: "0" };

	it("pins Windows UTF-8 for a child process without an inherited locale", () => {
		expect(buildNonInteractiveEnv(undefined, { baseEnv: {}, platform: "win32" })).toMatchObject({
			...utf8,
			PYTHONIOENCODING: "utf-8",
			PYTHONUTF8: "1",
		});
	});

	it.each(["linux", "win32"] as const)("pins the agent locale over inherited values on %s", platform => {
		const env = buildNonInteractiveEnv(undefined, { baseEnv: legacy, platform });
		expect(env).toMatchObject(utf8);
		expect(env.PYTHONIOENCODING).toBeUndefined();
		expect(env.PYTHONUTF8).toBeUndefined();
	});

	// macOS ships no `C.UTF-8`: `initdb` refused to start and `perl` warned on every run (#18540).
	it("pins a locale macOS can load, C in every category but a UTF-8 LC_CTYPE", () => {
		const baseEnv = { LANG: "de_DE.UTF-8", LC_ALL: "de_DE.UTF-8", LC_COLLATE: "de_DE.UTF-8", LC_NUMERIC: "de_DE" };
		const env: Record<string, string> = {
			...baseEnv,
			...buildNonInteractiveEnv(undefined, { baseEnv, platform: "darwin" }),
		};
		// POSIX lookup: the first non-empty of LC_ALL, the category, then LANG.
		const effective = (category: string) => [env.LC_ALL, env[category], env.LANG].find(value => value);

		for (const category of ["LC_COLLATE", "LC_MESSAGES", "LC_MONETARY", "LC_NUMERIC", "LC_TIME"]) {
			expect(effective(category)).toBe("C");
		}
		expect(effective("LC_CTYPE")).toBe("en_US.UTF-8");
	});

	it("gives the command's locale and encoding precedence", () => {
		const overrides = { PYTHONUTF8: "0", LC_CTYPE: "en_US.UTF-8" };
		const env = buildNonInteractiveEnv(overrides, { baseEnv: {}, platform: "win32" });
		expect(env).toMatchObject(overrides);
		for (const key of ["PYTHONIOENCODING", "LANG", "LC_ALL"]) expect(env).not.toHaveProperty(key);
	});

	it("preserves an inherited user-shell locale, defaulting only Windows to UTF-8", () => {
		const windows = { baseEnv: {}, platform: "win32", inheritLocale: true } as const;
		expect(buildNonInteractiveEnv(undefined, windows)).toMatchObject(utf8);
		const inherited = buildNonInteractiveEnv(undefined, { ...windows, baseEnv: { LC_CTYPE: "en_US.UTF-8" } });
		const posix = buildNonInteractiveEnv(undefined, { ...windows, platform: "darwin" });
		for (const env of [inherited, posix]) {
			expect(env).not.toHaveProperty("LANG");
			expect(env).not.toHaveProperty("LC_ALL");
		}
	});

	it("does not invent GPG_TTY but honors a command override", () => {
		const options = { baseEnv: {}, platform: "linux" } as const;
		expect(buildNonInteractiveEnv(undefined, options)).not.toHaveProperty("GPG_TTY");
		expect(buildNonInteractiveEnv({ GPG_TTY: "/dev/pts/7" }, options).GPG_TTY).toBe("/dev/pts/7");
	});

	it("uses an executable SSH askpass rejector on POSIX", async () => {
		if (process.platform === "win32") return;
		const proc = Bun.spawn([NON_INTERACTIVE_ENV.SSH_ASKPASS], {
			stdout: "ignore",
			stderr: "ignore",
		});

		expect(await proc.exited).toBe(1);
	});

	it.each([
		["linux", {}, undefined, "true"],
		["win32", {}, undefined, "true"],
		["linux", { PI_BASH_NO_CI: "1" }, undefined, undefined],
		["linux", { CLAUDE_BASH_NO_CI: "1" }, undefined, undefined],
		["win32", { PI_BASH_NO_CI: "1" }, undefined, undefined],
		["linux", { PI_BASH_NO_CI: "1" }, { CI: "0" }, "0"],
	] as const)(
		"sets CI on %s with inherited environment %j and override %j",
		(platform, baseEnv, overrides, expected) => {
			const { CI } = buildNonInteractiveEnv(overrides, { baseEnv, platform });
			if (expected === undefined) expect(CI).toBeUndefined();
			else expect(CI).toBe(expected);
		},
	);
});

it("filters expanded dotenv values while preserving matching and empty launcher values", async () => {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-env-"));
	try {
		await Bun.write(
			path.join(tmp, ".env"),
			[
				"BASE=loaded-by-omp",
				"EMPTY_PARENT_VAR=project-secret",
				"TEST_ENV_FROM_DOTENV=$BASE-suffix",
				"NODE_ENV=development",
				"export EXPORTED_SECRET=exported",
				"COMMENTED_SECRET=secret # trailing comment",
				"",
			].join("\n"),
		);
		await Bun.write(
			path.join(tmp, ".env.local"),
			"CONVEX_DEPLOYMENT=anonymous:root-local\nCONVEX_URL=http://127.0.0.1:3210\n",
		);
		const procmgrPath = path.resolve(import.meta.dir, "../../utils/src/procmgr.ts");
		const expected = {
			TEST_ENV_FROM_DOTENV: null,
			CONVEX_DEPLOYMENT: null,
			CONVEX_URL: null,
			OMP_TEST_INHERITED_MARKER: "keep-me",
			EMPTY_PARENT_VAR: "",
			NODE_ENV: "development",
			EXPORTED_SECRET: null,
			COMMENTED_SECRET: null,
		};
		const script = `
			import { getShellConfig } from ${JSON.stringify(procmgrPath)};
			const { env } = getShellConfig();
			console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(Object.keys(expected))}.map(key => [key, env[key] ?? null]))));
		`;

		const bunArgSets = process.platform === "linux" ? [[], ["--no-env-file"]] : [["--no-env-file"]];
		for (const bunArgs of bunArgSets) {
			const proc = Bun.spawn([process.execPath, ...bunArgs, "--no-install", "--eval", script], {
				cwd: tmp,
				env: {
					HOME: process.env.HOME ?? "",
					EMPTY_PARENT_VAR: "",
					OMP_TEST_INHERITED_MARKER: "keep-me",
					NODE_ENV: "development",
					PATH: process.env.PATH ?? "",
					SHELL: process.env.SHELL ?? "/bin/bash",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(stderr).toBe("");
			expect(exitCode).toBe(0);
			expect(JSON.parse(stdout)).toEqual(expected);
		}
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
});

it("restores launcher editor and credentials for interactive children without unsanitizing tool commands", async () => {
	if (process.platform === "win32") return;
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-host-env-"));
	try {
		await Bun.write(path.join(tmp, ".env"), "HOST_ENV_DOTENV_SECRET=project-only\n");
		const hostModule = path.resolve(import.meta.dir, "../src/exec/host-env.ts");
		const toolModule = path.resolve(import.meta.dir, "../src/exec/non-interactive-env.ts");
		const selected = [
			"EDITOR",
			"VISUAL",
			"SSH_ASKPASS",
			"SUDO_ASKPASS",
			"TERM",
			"CI",
			"GIT_EDITOR",
			"HOST_ENV_DOTENV_SECRET",
			"HOST_ENV_LITERAL",
			"GIT_DIR",
			"GIT_WORK_TREE",
			"GIT_INDEX_FILE",
			"GIT_COMMON_DIR",
			"GIT_OBJECT_DIRECTORY",
			"GIT_ALTERNATE_OBJECT_DIRECTORIES",
			"GPG_TTY",
			"OMPCODE",
			"CLAUDECODE",
			"SHELL",
			"OMP_HOST_ENV_FILE",
			"OMP_HOST_EDITOR",
			"OMP_HOST_VISUAL",
			"OMP_HOST_SSH_ASKPASS",
			"OMP_HOST_SUDO_ASKPASS",
			"OMP_HOST_TERM",
			"HOST_ENV_COMMAND_SECRET",
			"HOST_ENV_RUNTIME_SECRET",
			"OMP_HOST_OVERLAY_KEYS",
			"MallocStackLogging",
			"MallocStackLoggingNoCompact",
		];
		const probe = `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(selected)}.map(key => [key, process.env[key] ?? null]))))`;
		const script = [
			`import { getHostEnvForTools } from ${JSON.stringify(hostModule)};`,
			`import { buildNonInteractiveEnv } from ${JSON.stringify(toolModule)};`,
			`import { getShellConfig } from ${JSON.stringify(path.resolve(import.meta.dir, "../../utils/src/procmgr.ts"))};`,
			'process.env.EDITOR = "true"; process.env.TERM = "dumb";',
			'const overlay = { HOST_ENV_COMMAND_SECRET: "command-secret" };',
			"await getHostEnvForTools();",
			'Bun.env.HOST_ENV_RUNTIME_SECRET = "runtime-secret";',
			"const runtimeHost = await getHostEnvForTools();",
			"const host = await getHostEnvForTools(overlay);",
			"const env = { ...getShellConfig().env, ...buildNonInteractiveEnv(host), ...overlay, HOST_ENV_RUNTIME_SECRET: Bun.env.HOST_ENV_RUNTIME_SECRET };",
			`const run = async restored => {`,
			`	const child = Bun.spawn(["/bin/sh", "-c", restored ? '. "$OMP_HOST_ENV_FILE"; exec "$@"' : 'exec "$@"', "probe", process.execPath, "--no-env-file", "--eval", ${JSON.stringify(probe)}], { env, stdout: "pipe", stderr: "pipe" });`,
			"	const output = await new Response(child.stdout).text();",
			"	if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());",
			"	return JSON.parse(output);",
			"};",
			"const overlayHost = env.OMP_HOST_OVERLAY_KEYS;",
			"env.OMP_HOST_OVERLAY_KEYS = runtimeHost.OMP_HOST_OVERLAY_KEYS;",
			"const runtimeRestored = await run(true);",
			"env.OMP_HOST_OVERLAY_KEYS = overlayHost;",
			"const stat = await Bun.file(host.OMP_HOST_ENV_FILE).stat();",
			"console.log(JSON.stringify({ tool: await run(false), restored: await run(true), runtimeRestored, file: host.OMP_HOST_ENV_FILE, mode: stat.mode & 0o777, editor: host.OMP_HOST_EDITOR, term: host.OMP_HOST_TERM }));",
		].join("\n");
		const literal = "spaces 'quotes' $dollars `backticks`\nand a newline";
		const child = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			cwd: tmp,
			env: {
				HOME: tmp,
				PI_CONFIG_DIR: ".omp",
				XDG_STATE_HOME: "",
				XDG_CACHE_HOME: "",
				XDG_DATA_HOME: "",
				PATH: process.env.PATH ?? "",
				SHELL: "/bin/sh",
				EDITOR: "nvim",
				VISUAL: "",
				SSH_ASKPASS: "/host/askpass",
				TERM: "xterm-256color",
				HOST_ENV_LITERAL: literal,
				GIT_DIR: "/launcher/git",
				GIT_WORK_TREE: "/launcher/tree",
				GIT_INDEX_FILE: "/launcher/index",
				GIT_COMMON_DIR: "/launcher/common",
				GIT_OBJECT_DIRECTORY: "/launcher/objects",
				GIT_ALTERNATE_OBJECT_DIRECTORIES: "/launcher/alternates",
				MallocStackLogging: "off",
				MallocStackLoggingNoCompact: "1",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		const result = JSON.parse(stdout);
		expect(result.tool.EDITOR).toBe("true");
		expect(result.tool.VISUAL).toBe("true");
		expect(result.tool.SSH_ASKPASS).toBe(NON_INTERACTIVE_ENV.SSH_ASKPASS);
		expect(result.tool.TERM).toBe("xterm-256color");
		expect(result.tool.HOST_ENV_RUNTIME_SECRET).toBe("runtime-secret");
		expect(result.runtimeRestored.HOST_ENV_RUNTIME_SECRET).toBeNull();
		expect(result.runtimeRestored.HOST_ENV_COMMAND_SECRET).toBe("command-secret");
		expect(result.restored).toEqual({
			EDITOR: "nvim",
			VISUAL: "",
			SSH_ASKPASS: "/host/askpass",
			SUDO_ASKPASS: null,
			TERM: "xterm-256color",
			CI: null,
			GIT_EDITOR: null,
			HOST_ENV_DOTENV_SECRET: null,
			HOST_ENV_LITERAL: literal,
			GIT_DIR: null,
			GIT_WORK_TREE: null,
			GIT_INDEX_FILE: null,
			GIT_COMMON_DIR: null,
			GIT_OBJECT_DIRECTORY: null,
			GIT_ALTERNATE_OBJECT_DIRECTORIES: null,
			GPG_TTY: null,
			OMPCODE: null,
			CLAUDECODE: null,
			SHELL: "/bin/sh",
			OMP_HOST_ENV_FILE: null,
			OMP_HOST_EDITOR: null,
			OMP_HOST_VISUAL: null,
			OMP_HOST_SSH_ASKPASS: null,
			OMP_HOST_SUDO_ASKPASS: null,
			OMP_HOST_TERM: null,
			HOST_ENV_COMMAND_SECRET: null,
			HOST_ENV_RUNTIME_SECRET: null,
			OMP_HOST_OVERLAY_KEYS: null,
			MallocStackLogging: null,
			MallocStackLoggingNoCompact: null,
		});
		expect(result.editor).toBe("nvim");
		expect(result.term).toBe("xterm-256color");
		expect(result.mode).toBe(0o600);
		expect(await Bun.file(result.file).exists()).toBe(false);
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
});

it("excludes autoloaded project credentials from host restoration when the launch environment is unavailable", async () => {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-host-fallback-"));
	try {
		await Bun.write(
			path.join(tmp, ".env"),
			"HOST_ENV_PROJECT_SECRET=project-only\nBASE=loaded\nHOST_ENV_EXPANDED=$BASE-secret\n",
		);
		const hostModule = path.resolve(import.meta.dir, "../src/exec/host-env.ts");
		const script = [
			'import { spyOn } from "bun:test";',
			'import * as fs from "node:fs";',
			"const originalRead = fs.readFileSync;",
			'spyOn(fs, "readFileSync").mockImplementation((file, ...args) => { if (file === "/proc/self/environ") throw new Error("procfs unavailable"); return originalRead(file, ...args); });',
			`const { runCli } = require(${JSON.stringify(path.resolve(import.meta.dir, "../src/cli.ts"))});`,
			'await runCli(["--profile", "work", "--help"]);',
			`const { getHostEnvForTools } = require(${JSON.stringify(hostModule)});`,
			"const host = await getHostEnvForTools();",
			"const text = await Bun.file(host.OMP_HOST_ENV_FILE).text();",
			`const { getShellConfig } = require(${JSON.stringify(path.resolve(import.meta.dir, "../../utils/src/procmgr.ts"))});`,
			`const restored = Bun.spawn(["/bin/sh", "-c", '. "$OMP_HOST_ENV_FILE"; printf "%s|%s|%s" "\${OMP_PROFILE-unset}" "\${PI_PROFILE-unset}" "\${PI_CODING_AGENT_DIR-unset}"'], {env: {...getShellConfig().env, ...host}, stdout: "pipe", stderr: "inherit"});`,
			"const profiles = await new Response(restored.stdout).text();",
			"if (await restored.exited !== 0) throw new Error('restoration failed');",
			'console.log(JSON.stringify({ secret: text.includes("HOST_ENV_PROJECT_SECRET"), expanded: text.includes("HOST_ENV_EXPANDED"), editor: host.OMP_HOST_EDITOR, profiles }));',
		].join("\n");
		const child = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			cwd: tmp,
			env: {
				HOME: tmp,
				PI_CONFIG_DIR: ".omp",
				XDG_STATE_HOME: "",
				XDG_CACHE_HOME: "",
				XDG_DATA_HOME: "",
				PATH: process.env.PATH ?? "",
				EDITOR: "nvim",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
			secret: false,
			expanded: false,
			editor: "nvim",
			profiles: "unset|unset|unset",
		});
	} finally {
		await fs.rm(tmp, { recursive: true, force: true });
	}
});

it("prunes host credentials abandoned by SIGKILL without deleting live launch snapshots", async () => {
	const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-host-crash-"));
	const children: Subprocess[] = [];
	try {
		const hostModule = path.resolve(import.meta.dir, "../src/exec/host-env.ts");
		const script = [
			`import { getHostEnvForTools } from ${JSON.stringify(hostModule)};`,
			"console.log((await getHostEnvForTools()).OMP_HOST_ENV_FILE);",
			"await Bun.sleep(60000);",
		].join("\n");
		const launch = async () => {
			const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
				cwd: tmp,
				env: {
					HOME: tmp,
					PI_CONFIG_DIR: ".omp",
					XDG_STATE_HOME: "",
					XDG_CACHE_HOME: "",
					XDG_DATA_HOME: "",
					PATH: process.env.PATH ?? "",
					HOST_PRIVATE_CREDENTIAL: "private",
				},
				stdout: "pipe",
				stderr: "inherit",
			});
			children.push(child);
			const reader = child.stdout.getReader();
			const { value } = await reader.read();
			reader.releaseLock();
			return { child, file: new TextDecoder().decode(value).trim() };
		};
		const abandoned = await launch();
		abandoned.child.kill("SIGKILL");
		await abandoned.child.exited;
		expect(await Bun.file(abandoned.file).exists()).toBe(true);
		const live = await launch();
		expect(await Bun.file(abandoned.file).exists()).toBe(false);
		await launch();
		expect(await Bun.file(live.file).text()).toContain("HOST_PRIVATE_CREDENTIAL='private'");
	} finally {
		for (const child of children) child.kill("SIGKILL");
		await Promise.all(children.map(child => child.exited));
		await fs.rm(tmp, { recursive: true, force: true });
	}
});
