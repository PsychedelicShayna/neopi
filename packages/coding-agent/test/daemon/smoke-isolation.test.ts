// Integration test: drives a real daemon in the private runtime dir that
// `isolateDaemonForSmokeTest` creates, as `npi --smoke-test` does.
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { Process } from "@oh-my-pi/pi-natives";
import { daemonClient, isolateDaemonForSmokeTest } from "../../src/daemon/client";
import { DAEMON_DIR_ENV } from "../../src/daemon/protocol";
import { isAlive } from "../fixtures/daemon-harness";

/** Stable references, so a failed test never kills a recycled pid. */
const strays: Process[] = [];

afterEach(() => {
	for (const daemon of strays.splice(0)) daemon.killTree();
});

describe("isolateDaemonForSmokeTest cleanup", () => {
	it("returns only after the smoke daemon process exited and its runtime dir is gone", async () => {
		const cleanup = await isolateDaemonForSmokeTest();
		const root = process.env[DAEMON_DIR_ENV];
		expect(root).toBeDefined();
		const client = await daemonClient();
		const pid = client.welcome.daemon.pid;
		const daemon = Process.fromPid(pid);
		expect(daemon).not.toBeNull();
		strays.push(daemon as Process);

		await cleanup();

		// A live daemon still holds files in the dir, which Windows refuses to remove.
		expect(isAlive(pid)).toBe(false);
		strays.length = 0;
		await expect(fs.stat(root as string)).rejects.toThrow("ENOENT");
	}, 60_000);
});
