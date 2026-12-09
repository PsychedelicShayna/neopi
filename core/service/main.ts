/**
 * The daemon service: one Bun process per neocored that owns model access.
 *
 *   bun core/service/main.ts --socket <path> --token-file <path>
 *
 * It reads settings, credentials and the model catalog of the profile named
 * by `PI_CODING_AGENT_DIR`, the way `npi auth-gateway stdio` does, and serves
 * the pi-native route on a Unix socket in the slim encoding. It prints one
 * JSON line when it is listening and exits when stdin closes, so it cannot
 * outlive the daemon that started it.
 */
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { ModelResolver } from "@oh-my-pi/pi-ai/auth-gateway";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { getAgentDir, getProjectDir, VERSION } from "@oh-my-pi/pi-utils";
import { startService } from "./serve";

const { values } = parseArgs({ options: { socket: { type: "string" }, "token-file": { type: "string" } } });
if (!values.socket || !values["token-file"]) throw new Error("usage: main.ts --socket <path> --token-file <path>");

// The service opens a credential store. Until the shared-login gate passes it
// may only ever open one it was pointed at, and never the owner's own profile.
if (!Bun.env.PI_CODING_AGENT_DIR) {
	throw new Error("neocore service: PI_CODING_AGENT_DIR is not set; refusing to fall back to the default profile");
}
const agentDir = path.resolve(getAgentDir());
// The account's home is read from the system, not from HOME: a test sets HOME to a temporary directory.
for (const home of new Set([os.userInfo().homedir, os.homedir()])) {
	const ownProfile = path.join(home, ".omp");
	if (agentDir === ownProfile || agentDir.startsWith(ownProfile + path.sep)) {
		throw new Error(`neocore service: refusing to open the profile under ${ownProfile}`);
	}
}

const cwd = getProjectDir();
const settings = await Settings.init({ cwd });
const storage = await discoverAuthStorage(undefined, { settings });
const registry = new ModelRegistry(storage);
await registry.refresh();

// An engine names a model exactly, as `provider/id[@upstream]`: no bare ids, no roles, no fallback chain.
const resolveModel: ModelResolver = (id, options) => {
	const found = registry
		.getAvailable("chat")
		.find(model => formatModelStringWithRouting(model) === id || `${model.provider}/${model.id}` === id);
	return found && (options?.accepts?.(found) ?? true) ? found : undefined;
};
const service = await startService({
	socket: values.socket,
	token: (await Bun.file(values["token-file"]).text()).trim(),
	version: VERSION,
	storage,
	resolveModel,
	listModels: () => registry.getAvailable("chat"),
});
process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid })}\n`);
for await (const _ of Bun.stdin.stream()) {
	// Nothing is read from the daemon; the open pipe is how its death is noticed.
}
await service.close();
storage.close();
process.exit(0);
