import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isRecord, readJsonl } from "@oh-my-pi/pi-utils";
import { type Attempt, model, serve } from "./provider";
import { type Scenario, scenarios } from "./scenarios";

export interface Capture {
	scenario: string;
	journal: Record<string, unknown>[];
	requests: Attempt[];
	events: Record<string, unknown>[];
	fileAfter: string;
}
export interface Run {
	root: string;
	sessionFile: string;
	capture: Capture;
}
const cli = path.resolve(import.meta.dir, "../../packages/coding-agent/src/cli.ts");

/** No credential values are read, printed, or forwarded. A nonempty store (including disabled rows) is fatal. */
export async function assertEmptyCredentialStore(root: string) {
	for await (const legacy of new Bun.Glob("**/auth.json").scan({ cwd: root, dot: true }))
		throw new Error(`unexpected auth file in fixture: ${legacy}`);
	for await (const name of new Bun.Glob("**/agent.db").scan({ cwd: root, dot: true })) {
		using db = new Database(path.join(root, name), { readonly: true });
		if (
			db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_credentials'").get() &&
			db.query("SELECT 1 FROM auth_credentials LIMIT 1").get()
		)
			throw new Error("nonempty credential store in fixture; refusing to prompt");
	}
}

/** Drive only public RPC and the loopback HTTP server; do not reuse the test RPC client which inherits Bun.env. */
export async function runReference(scenario: Scenario): Promise<Run> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "neocore-reference-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	const fixture = serve(scenario);
	try {
		await Promise.all([fs.mkdir(agentDir), fs.mkdir(cwd), fs.mkdir(path.join(root, "tmp"))]);
		await Promise.all([
			Bun.write(path.join(cwd, "specimen.txt"), "alpha\n"),
			Bun.write(path.join(agentDir, "models.yml"), fixture.modelsYaml),
			Bun.write(path.join(agentDir, "config.yml"), "display:\n  shellVisualization: false\n"),
		]);
		const tools = scenario.results.length ? ["--tools", "read,edit,bash"] : ["--no-tools"];
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				cli,
				"--mode",
				"rpc",
				"--model",
				`fixture/${model}`,
				...tools,
				"--auto-approve",
				"--no-title",
				"--no-rules",
				"--no-skills",
				"--no-extensions",
				"--no-mcp",
				"--no-context-files",
				"--no-control-socket",
			],
			{
				cwd,
				env: {
					HOME: root,
					PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
					LANG: "C.UTF-8",
					TZ: "UTC",
					SHELL: "/bin/bash",
					TERM: "dumb",
					NO_COLOR: "1",
					TMPDIR: path.join(root, "tmp"),
					XDG_CACHE_HOME: path.join(root, "cache"),
					XDG_RUNTIME_DIR: path.join(root, "tmp"),
					XDG_STATE_HOME: path.join(root, "state"),
					XDG_CONFIG_HOME: path.join(root, "config"),
					XDG_DATA_HOME: path.join(root, "data"),
					PI_CODING_AGENT_DIR: agentDir,
					PI_EDIT_VARIANT: "replace",
					PI_NO_TITLE: "1",
					HTTP_PROXY: "http://127.0.0.1:1",
					HTTPS_PROXY: "http://127.0.0.1:1",
					NO_PROXY: "127.0.0.1,localhost",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const stderr = new Response(child.stderr).text();
		const watchdog = setTimeout(() => child.kill("SIGKILL"), 40_000);
		const events: Record<string, unknown>[] = [];
		let sessionFile: string | undefined;
		try {
			const send = (frame: object) => {
				child.stdin.write(`${JSON.stringify(frame)}\n`);
				child.stdin.flush();
			};
			send({ type: "set_event_filter", events: null, messageUpdates: "delta", id: "projection" });
			let prompted = false;
			let first: string | undefined;
			let second: string | undefined;
			for await (const row of readJsonl<unknown>(child.stdout)) {
				if (!isRecord(row)) throw new Error("non-object RPC frame");
				if (row.type === "response") {
					if (row.success !== true) throw new Error(`RPC command failed: ${JSON.stringify(row)}`);
					if (row.id === "projection") {
						if (!isRecord(row.data) || row.data.messageUpdates !== "delta")
							throw new Error("delta projection unavailable");
						await assertEmptyCredentialStore(root);
						if (scenario.name === "parallel-shared") {
							send({ type: "set_host_uri_schemes", id: "mount", schemes: [{ scheme: "fixture" }] });
							continue;
						}
					}
					if (row.id === "projection" || row.id === "mount") {
						prompted = true;
						send({ type: "prompt", id: "work", message: `Run the ${scenario.name} fixture.` });
					} else if (row.id === "state") {
						if (!isRecord(row.data) || typeof row.data.sessionFile !== "string")
							throw new Error("missing journal in get_state");
						sessionFile = row.data.sessionFile;
						child.stdin.end();
					}
				} else if (prompted) {
					events.push(row);
					if (
						row.type === "tool_stream_update" &&
						row.toolName === "edit" &&
						isRecord(row.update) &&
						row.update.streaming === true
					)
						fixture.releaseEditPreview();
					if (row.type === "host_uri_request") {
						if (scenario.name !== "parallel-shared" || row.operation !== "read" || typeof row.id !== "string")
							throw new Error("unexpected host URI request");
						if (row.url === "fixture://first" && first === undefined) first = row.id;
						else if (row.url === "fixture://second" && second === undefined) second = row.id;
						else throw new Error("unexpected host URI path");
						// Neither read is released until both are in flight: a serialized engine deadlocks here.
						if (first && second) send({ type: "host_uri_result", id: first, content: "alpha" });
					}
					if (
						row.type === "message_end" &&
						isRecord(row.message) &&
						row.message.toolCallId === "call_first" &&
						second
					) {
						send({ type: "host_uri_result", id: second, content: "gamma" });
					}
					if (row.type === "prompt_result" && row.id === "work") {
						if (row.status === "error" || row.status === "aborted" || !row.agentInvoked)
							throw new Error(`model did not finish: ${JSON.stringify(row)} ${fixture.issues.join(", ")}`);
						send({ type: "get_state", id: "state" });
					}
				}
			}
			const exit = await child.exited;
			if (exit !== 0 || !sessionFile)
				throw new Error(
					`reference exited ${exit}, no complete turn (${events.at(-1)?.type}); ${(await stderr).slice(-4000)}`,
				);
		} finally {
			clearTimeout(watchdog);
			child.kill();
			await child.exited;
		}
		if (!sessionFile.startsWith(`${root}/`)) throw new Error("journal escaped temporary profile");
		if (fixture.issues.length) throw new Error(fixture.issues.join("; "));
		const journal: unknown[] = Bun.JSONL.parse(await Bun.file(sessionFile).text());
		if (!journal.every(isRecord)) throw new Error("invalid journal entry");
		return {
			root,
			sessionFile,
			capture: {
				scenario: scenario.name,
				journal,
				events,
				requests: fixture.attempts,
				fileAfter: await Bun.file(path.join(cwd, "specimen.txt")).text(),
			},
		};
	} finally {
		fixture.releaseEditPreview();
		fixture.server.stop(true);
		await fs.rm(root, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const [name, output] = process.argv.slice(2);
	const scenario = scenarios.find(item => item.name === name);
	if (!scenario || !output) throw new Error("usage: reference.ts <scenario> <raw-capture.json>");
	await Bun.write(output, JSON.stringify(await runReference(scenario), null, 2));
}
