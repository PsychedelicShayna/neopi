import { describe, expect, it } from "bun:test";
import { type PyRunner, pythonPath, type RunnerFrame, spawnRunner, stdoutOf } from "../../helpers/codingagen-18";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";

// The Windows native-import regression below needs a real native extension to trigger the
// loader-lock deadlock (#7985, numpy#24290); probe once so it skips on machines without numpy.
const numpyAvailable = (() => {
	try {
		return (
			Bun.spawnSync([pythonPath, "-c", "import numpy"], { stdio: ["ignore", "ignore", "ignore"] }).exitCode === 0
		);
	} catch {
		return false;
	}
})();
const posix = process.platform !== "win32";

/** Done frames of `ids`, in the order the runner settles them. */
async function doneOrder(runner: PyRunner, ids: string[]): Promise<RunnerFrame[]> {
	const dones = new Map<string, RunnerFrame>();
	while (dones.size < ids.length) {
		const frame = await runner.nextFrame();
		if (frame.type === "done" && frame.id && ids.includes(frame.id) && !dones.has(frame.id))
			dones.set(frame.id, frame);
	}
	return [...dones.values()];
}

// Auto-backgrounded cells, user Python shortcuts, and kernel-defined tool calls from subagents can all
// be in flight on one kernel at once. On POSIX the runner keeps dispatching siblings while a cell is
// parked on a top-level await; Windows (_serve_windows) settles them serially so no thread sits in a
// blocking stdin read while a cell runs (the numpy#24290 deadlock).
describe("Python runner request dispatch", () => {
	it("interleaves a fast request past a slow one on POSIX, and settles them serially on Windows", async () => {
		await using runner = spawnRunner();
		runner.send({ id: "slow", code: "import asyncio\nawait asyncio.sleep(0.5)\nprint('slow-done')" });
		runner.send({ id: "fast", code: "print('fast-done')" });
		const dones = await doneOrder(runner, ["slow", "fast"]);
		expect(dones.map(frame => frame.id)).toEqual(posix ? ["fast", "slow"] : ["slow", "fast"]);
		expect(dones.every(frame => frame.status === "ok")).toBe(true);
	}, 15_000);

	it("drops a stray await on a sync prelude helper only while its name binds the helper", async () => {
		await using runner = spawnRunner();
		const status = async (id: string, code: string) => (await runner.cell(id, code)).at(-1)?.status;
		expect(
			await status("setup", "def sh(command):\n    return command.upper()\n__omp_register_sync_helpers(sh)"),
		).toBe("ok");
		// JS-style `await sh(...)` used to raise "'str' object can't be awaited".
		expect(await status("awaited", 'assert await sh("ok") == "OK"')).toBe("ok");
		// Rebinding in the same cell keeps the `await`: the run-time binding is async, and stays so in later cells.
		expect(
			await status("same-cell", 'async def sh(command):\n    return command\nassert await sh("ok") == "ok"'),
		).toBe("ok");
		expect(await status("later-cell", 'assert await sh("ok") == "ok"')).toBe("ok");
	});

	it.skipIf(posix || !numpyAvailable)(
		"completes a native-extension import instead of deadlocking",
		async () => {
			// Regression for #7985: a pure-`print` cell settles under the broken reader too, so this imports a
			// native extension. A hung subprocess cannot be driven by fake timers; the real deadline turns the
			// deadlock into a failure.
			await using runner = spawnRunner();
			runner.send({ id: "np", code: "import numpy as np\nprint(np.__version__)" });
			const [done] = await Promise.race([
				doneOrder(runner, ["np"]),
				Bun.sleep(25_000).then(() => {
					throw new Error("native import hung: runner blocked on a concurrent stdin read");
				}),
			]);
			expect(done.type).toBe("done");
		},
		30_000,
	);

	it.skipIf(!posix)("interrupts a cell whose interrupt request arrives before its task starts", async () => {
		await using runner = spawnRunner();
		const setupCode = [
			"import threading",
			"from types import SimpleNamespace",
			"seed = 41",
			"gate = threading.Event()",
			"__omp_tools__ = {'release': SimpleNamespace(fn=lambda: gate.set())}",
		].join("\n");
		expect((await runner.cell("setup", setupCode)).at(-1)?.status).toBe("ok");

		runner.send({ id: "hold", code: "print('holding', flush=True)\ngate.wait()" });
		while (true) {
			const frame = await runner.nextFrame();
			if (frame.type === "stdout" && frame.id === "hold" && frame.data?.includes("holding")) break;
		}
		// A late interrupt for an already-settled cell must be ignored, not stick in `_STATE.interrupt_ids`.
		runner.send({ id: "setup", type: "interrupt" });
		// While `hold` occupies the main thread, `aborted` and `setup-err` stay queued without a running task
		// when the reader thread processes their interrupts and then `release`.
		runner.send({ id: "aborted", code: "seed = 0" });
		runner.send({ id: "aborted", type: "interrupt" });
		// A NUL byte makes `os.chdir` raise ValueError: a setup error (a missing cwd only warns).
		runner.send({ id: "setup-err", code: "seed = 0", cwd: "/tmp/omp\u0000setup-err" });
		runner.send({ id: "setup-err", type: "interrupt" });
		runner.send({ id: "release", type: "tool", op: "call", name: "release", args: {} });

		const ids = ["hold", "aborted", "setup-err", "release"];
		const errors: RunnerFrame[] = [];
		const dones = new Map<string, RunnerFrame>();
		while (dones.size < ids.length) {
			const frame = await runner.nextFrame();
			if (frame.type === "error" && frame.id === "aborted") errors.push(frame);
			if (frame.type === "done" && frame.id && ids.includes(frame.id)) dones.set(frame.id, frame);
		}
		expect(dones.get("hold")).toMatchObject({ status: "ok", cancelled: false });
		expect(errors).toEqual([
			expect.objectContaining({
				type: "error",
				id: "aborted",
				ename: "KeyboardInterrupt",
				evalue: "Execution interrupted",
			}),
		]);
		expect(dones.get("aborted")).toMatchObject({ status: "error", cancelled: true });
		expect(dones.get("setup-err")).toMatchObject({ status: "error", cancelled: false });

		// Neither id may linger in `_STATE.interrupt_ids`: reusing them runs normally.
		expect((await runner.cell("setup", "seed += 1")).at(-1)).toMatchObject({ status: "ok", cancelled: false });
		expect((await runner.cell("setup-err", "seed += 2")).at(-1)).toMatchObject({ status: "ok", cancelled: false });
		expect((await runner.cell("verify", "assert seed == 44")).at(-1)?.status).toBe("ok");
	});

	it("runs a cell whose session cwd no longer exists, with a warning", async () => {
		await using runner = spawnRunner();
		const frames = await runner.cell("gone", "print('ran')", { cwd: "/nonexistent/omp-missing-cwd" });
		expect(frames.find(frame => frame.type === "stderr")?.data).toContain(
			"session cwd /nonexistent/omp-missing-cwd is unavailable",
		);
		expect(stdoutOf(frames)).toContain("ran");
		expect(frames.at(-1)).toMatchObject({ type: "done", status: "ok" });
	});

	it("preserves source code in linecache for inspect.getsource across consecutive cells", async () => {
		await using runner = spawnRunner();
		const def = await runner.cell("def-cell", "def sample_worker(val):\n    # Return scaled\n    return val * 42\n");
		expect(def.at(-1)?.status).toBe("ok");
		const frames = await runner.cell(
			"inspect-cell",
			"import inspect\nsource = inspect.getsource(sample_worker)\nprint('INSPECT_OUTPUT:', repr(source))",
		);
		expect(frames.at(-1)?.status).toBe("ok");
		const stdout = stdoutOf(frames);
		for (const part of ["INSPECT_OUTPUT:", "def sample_worker(val):", "return val * 42"])
			expect(stdout).toContain(part);
	});

	// merge-quarantine: Python shadow snapshot and planning frames are absent from the merged runner.
	it.skip("reuses a shadow snapshot only for later prefixes of the same stream", async () => {
		// Background work can rebind retained names without bumping the revision,
		// so a new stream must never inherit an earlier stream's snapshot.
		const runner = spawnRunner();
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-shadow-stream-"));
		const flag = path.join(dir, "flip");
		type ShadowFrame = RunnerFrame & { revision?: number; digest?: string; values?: Record<string, unknown> };
		const plan = async (id: string, extra: Record<string, unknown>): Promise<ShadowFrame> => {
			runner.send({ id, type: "shadow_plan", code: "pass", ...extra });
			return await runner.nextFrame();
		};
		try {
			runner.send({
				id: "setup",
				code: [
					"import os, threading, time",
					'shadow_target = "a.txt"',
					"def _flip():",
					`    while not os.path.exists(${JSON.stringify(flag)}):`,
					"        time.sleep(0.005)",
					'    globals()["shadow_target"] = "b.txt"',
					"threading.Thread(target=_flip, daemon=True).start()",
				].join("\n"),
			});
			const [setup] = await doneOrder(runner, ["setup"]);
			expect(setup.status).toBe("ok");

			const first = await plan("s1-first", { stream_key: "s1" });
			expect(first).toMatchObject({ type: "shadow_plan", eligible: true, values: { shadow_target: "a.txt" } });

			// Await the background rebinding through uncached snapshots; no cell runs.
			await Bun.write(flag, "");
			const deadline = performance.now() + 10_000;
			let observed: unknown;
			while (observed !== "b.txt" && performance.now() < deadline) {
				runner.send({ id: "poll", type: "shadow_snapshot" });
				const snapshot: ShadowFrame = await runner.nextFrame();
				observed = snapshot.values?.shadow_target;
			}
			expect(observed).toBe("b.txt");

			// A later prefix of the same stream keeps the first snapshot and omits values the caller holds.
			const later = await plan("s1-later", { stream_key: "s1", include_values: false });
			expect(later).toMatchObject({ eligible: true, revision: first.revision, digest: first.digest });
			expect(later.values).toEqual({});

			// A new stream takes a fresh snapshot.
			const fresh = await plan("s2-first", { stream_key: "s2" });
			expect(fresh.values?.shadow_target).toBe("b.txt");
			expect(fresh.digest).not.toBe(first.digest);

			// A cell run between prefixes invalidates the stream's snapshot.
			runner.send({ id: "rebind", code: 'shadow_target = "c.txt"' });
			await doneOrder(runner, ["rebind"]);
			const afterRun = await plan("s2-later", { stream_key: "s2" });
			expect(afterRun.values?.shadow_target).toBe("c.txt");
			expect(afterRun.revision).toBeGreaterThan(fresh.revision ?? Number.POSITIVE_INFINITY);
			expect(afterRun.digest).not.toBe(fresh.digest);
		} finally {
			await runner[Symbol.asyncDispose]();
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
