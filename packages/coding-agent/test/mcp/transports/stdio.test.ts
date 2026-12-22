// These probes exercise kernel pipe backpressure and process-group teardown.
// Fake timers cannot drive a different process's signal handlers or OS reaping.
import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import { spawnManagedChild } from "../../../src/daemon/children";
import { LocalMcpChildren } from "../../../src/mcp/host/local-children";
import { StdioUpstream } from "../../../src/mcp/host/stdio-upstream";
import { rejectionOf, trackUnhandled } from "../../helpers/rejection";
import { stdioSpec } from "../../mcp-host/upstream-support";

const ECHO = `for await (const line of console) {
	const { id } = JSON.parse(line);
	console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { id, cwd: process.cwd(), value: process.env.MCP_PROBE } }));
}`;

describe("MCP stdio wire", () => {
	it.each(["default", "string"] as const)(
		"delivers the cwd, environment and %s request IDs to the child",
		async format => {
			const spec = stdioSpec("-e", [ECHO], { MCP_PROBE: "local transport" });
			const upstream = new StdioUpstream(format === "default" ? spec : { ...spec, requestIdFormat: format });
			try {
				await upstream.connect(spawnManagedChild);
				const first = await upstream.request<{ id: number | string }>("first");
				const second = await upstream.request<{ id: number | string }>("second");
				expect(first).toMatchObject({ cwd: spec.cwd, value: "local transport" });
				if (format === "string") {
					expect(typeof first.id).toBe("string");
					expect(typeof second.id).toBe("string");
					expect(second.id).not.toBe(first.id);
				} else {
					expect([first.id, second.id]).toEqual([1, 2]);
				}
			} finally {
				await upstream.close();
			}
		},
	);

	it("settles a deadline even when the child never drains its input pipe", async () => {
		const upstream = new StdioUpstream(stdioSpec("-e", ["await Bun.sleep(60_000)"]));
		const tracker = trackUnhandled();
		try {
			await upstream.connect(spawnManagedChild);
			const signal = AbortSignal.timeout(100);
			const started = performance.now();
			const error = await rejectionOf(upstream.request("tools/call", { blob: "x".repeat(1024 * 1024) }, { signal }));
			expect(error).toBe(signal.reason);
			expect(signal.aborted).toBe(true);
			expect(performance.now() - started).toBeLessThan(1600);
			await upstream.close();
			expect(tracker.capture()).toEqual([]);
		} finally {
			tracker.release();
			await upstream.close();
		}
	}, 8000);
});

/** A zombie has already taken the signal; a busy subreaper may not have harvested it yet. */
function running(pid: number): boolean {
	const result = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
	const state = result.stdout.toString().trim();
	return result.exitCode === 0 && state.length > 0 && !state.startsWith("Z");
}

describe.skipIf(process.platform === "win32")("private MCP process groups", () => {
	it.each(["hard exit", "cooperative leader", "stubborn leader"] as const)(
		"reaps a stubborn grandchild on %s without affecting another owner",
		async mode => {
			const children = new LocalMcpChildren();
			const other = new StdioUpstream(stdioSpec("-e", [ECHO]));
			const grandchild = `process.on("SIGTERM", () => {}); console.log("ready"); await Bun.sleep(60_000);`;
			const code = `
				process.on("SIGTERM", () => {});
				const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(grandchild)}], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
				await child.stdout.getReader().read();
				process.stdin.once("data", data => {
					const { id } = JSON.parse(String(data));
					console.log(JSON.stringify({ jsonrpc: "2.0", id, result: child.pid }));
				});
				${mode === "cooperative leader" ? 'process.stdin.once("end", () => process.exit(0));' : ""}
				process.stdin.resume();
				await Bun.sleep(60_000);`;
			const upstream = new StdioUpstream(stdioSpec("-e", [code]));
			let pid: number | undefined;
			try {
				await other.connect(spawnManagedChild);
				await upstream.connect(children.spawn);
				pid = await upstream.request<number>("ready", {}, { signal: AbortSignal.timeout(4000) });
				expect(running(pid)).toBe(true);
				if (mode === "hard exit") children.killRemaining();
				else await upstream.close();
				const exit = await upstream.exited;
				if (mode === "cooperative leader") expect(exit).toMatchObject({ code: 0, stderr: "" });
				else expect(exit).toMatchObject({ signal: os.constants.signals.SIGKILL, stderr: "" });
				const until = performance.now() + 1000;
				while (running(pid) && performance.now() < until) await Bun.sleep(20);
				expect(running(pid)).toBe(false);
				expect(await other.request("still here", {}, { signal: AbortSignal.timeout(2000) })).toMatchObject({
					id: 1,
				});
			} finally {
				children.killRemaining();
				await Promise.all([upstream.close(), other.close()]);
				if (pid && running(pid)) process.kill(pid, "SIGKILL");
			}
		},
		12_000,
	);
});
