import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { isPidAlive, untilAborted } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../src/async";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/tools";
import { BashTool } from "../src/tools/bash";
import { WriteTool } from "../src/tools/write";

let cwd: string;
let manager: AsyncJobManager;
let tool: BashTool;
let write: WriteTool;

beforeEach(async () => {
	cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-job-lifecycle-"));
	manager = new AsyncJobManager({});
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		// This job is local. Don't spend its TERM deadline starting a daemon to check for service-name collisions.
		settings: Settings.isolated({ "launch.enabled": false }),
	};
	tool = new BashTool(session);
	write = new WriteTool(session);
});

afterEach(async () => {
	await manager.dispose();
	await fs.rm(cwd, { recursive: true, force: true });
});

it.skipIf(process.platform === "win32")(
	"allows a cancelled bash job to run its TERM cleanup",
	async () => {
		await Bun.write(
			path.join(cwd, "cleanup.sh"),
			"trap 'sleep 0.2; printf cleaned >> cleaned; exit 0' TERM\nprintf 'term-ready\\n'\nwhile :; do :; done\n",
		);
		const ready = Promise.withResolvers<void>();
		const result = await tool.execute(
			"term-cleanup",
			// Bare `sh` runs inside the shell VM; this test needs a real process to receive TERM.
			{ command: "/bin/sh ./cleanup.sh", async: true, timeout: 0 },
			undefined,
			update => {
				if (update.content?.some(block => block.type === "text" && block.text.trim() === "term-ready")) {
					ready.resolve();
				}
			},
		);
		await ready.promise;
		const id = result.details?.async?.jobId;
		if (!id) throw new Error("expected background job");
		const pid = manager.getJob(id)?.process?.pids()[0];
		if (!pid) throw new Error("expected an external shell process");

		const deadline = AbortSignal.timeout(3_000);
		const cancelled = await untilAborted(
			deadline,
			write.execute("cancel-cleanup", { path: `proc://${id}/kill`, content: "" }),
		);
		expect(cancelled.details?.proc).toMatchObject({ cancelled: [{ id, status: "cancelled" }] });
		await untilAborted(deadline, manager.waitForAll());
		// Native teardown can finish before the child exits. Read its final output, not a file creation event.
		while (isPidAlive(pid)) await scheduler.wait(10, { signal: deadline });
		expect(await untilAborted(deadline, Bun.file(path.join(cwd, "cleaned")).text())).toBe("cleaned");
	},
	10_000,
);

it.skipIf(process.platform === "win32")("gives a background job the session identity", async () => {
	const sessionFile = path.join(cwd, "sessions", "bg.jsonl");
	const job = new BashTool({
		cwd,
		hasUI: false,
		getSessionFile: () => sessionFile,
		getSessionId: () => "session-bg",
		getSessionSpawns: () => "*",
		asyncJobManager: manager,
		settings: Settings.isolated({}),
	});
	const result = await job.execute("bg-env", {
		command: `printf '%s|%s|%s' "$PI_SESSION_ID" "$PI_SESSION_FILE" "$PI_TOOL_CALL_ID" > env.txt`,
		async: true,
	});
	if (!result.details?.async?.jobId) throw new Error("expected background job");
	await manager.waitForAll();
	const [id, file, callId] = (await Bun.file(path.join(cwd, "env.txt")).text()).split("|");
	expect(id).toBe("session-bg");
	expect(file).toBe(sessionFile);
	expect(callId).toBe("bg-env");
});
