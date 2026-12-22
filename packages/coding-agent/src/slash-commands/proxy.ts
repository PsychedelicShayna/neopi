import { sanitizeDisplayLines } from "@oh-my-pi/pi-tui/render/render-utils";
import { APP_NAME, isRecord } from "@oh-my-pi/pi-utils";
import { resolveCliEntryCmd, workerEnvFromParent } from "../subprocess/worker-client";
import { lexShellCommand } from "../tools/shell-tokenize";
import { copyToClipboard } from "../utils/clipboard";

const ACTIONS = { start: true, stop: true, status: true, admin: true, key: true };
const KEY_ACTIONS = { list: true, create: true, set: true, revoke: true };

/** Invoke the same local CLI, without routing credentials or output through the agent. */
export async function runProxySlash(input: string): Promise<string> {
	const args: string[] = [];
	for (const token of lexShellCommand(input)) {
		if (token.kind === "word") args.push(token.value);
		else if (token.raw.trim()) throw new Error("/proxy takes arguments, not shell operators.");
	}
	if (args.length === 0) args.push("status");
	if (args.some(arg => /^--(?:foreground|profile|json)(?:=|$)/.test(arg))) {
		throw new Error(
			`/proxy uses the current profile and runs in the background. Use ${APP_NAME} proxy for CLI options.`,
		);
	}
	if (!Object.hasOwn(ACTIONS, args[0]!) || (args[0] === "key" && !Object.hasOwn(KEY_ACTIONS, args[1] ?? ""))) {
		throw new Error("Usage: /proxy <start|stop|status|admin|key <list|create|set|revoke>>");
	}
	const keyEdit = args[0] === "key" && (args[1] === "create" || args[1] === "set");
	const proc = Bun.spawn([...resolveCliEntryCmd(), "proxy", ...(keyEdit ? ["--json"] : []), ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: workerEnvFromParent(),
	});
	const [stdout, stderr, exit] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
	if (exit !== 0 && (args[0] !== "status" || !stdout.trim())) {
		throw new Error(sanitizeDisplayLines(stderr.trim() || `Proxy command failed (exit ${exit}).`).join("\n"));
	}
	if (!keyEdit) return sanitizeDisplayLines(stdout.trim()).join("\n");
	let result: unknown;
	try {
		result = JSON.parse(stdout);
	} catch {
		throw new Error(`Proxy returned an unreadable key result. Use ${APP_NAME} proxy key list to check the change.`);
	}
	if (isRecord(result) && typeof result.token === "string") {
		await copyToClipboard(result.token);
		return `Sent the new scoped key to your clipboard (not shown again). If clipboard access is blocked, use ${APP_NAME} proxy key set <name> --rotate.`;
	}
	return "Proxy key updated.";
}
