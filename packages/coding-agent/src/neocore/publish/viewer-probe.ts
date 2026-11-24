// Subprocess fixture: never constructs or initializes an AgentSession.
import { Database } from "bun:sqlite";
import { createConnection } from "node:net";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "../../config/model-registry";
import { AuthStorage, SqliteAuthCredentialStore } from "../../session/auth-storage";
import { cfgCompactionEnabled } from "../../session/context-settings";
import { attachViewer } from "./viewer-link";

const [socketPath, scratch] = Bun.argv.slice(2);
if (!socketPath || !scratch) throw new Error("Expected socket and isolated registry directory");
const socket = createConnection(socketPath);
const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
try {
	const registry = new ModelRegistry(auth, path.join(scratch, "models.yml"), {
		cacheDbPath: path.join(scratch, "models.db"),
	});
	const attachment = attachViewer(socket, registry);
	const mirror = await attachment.opened;
	mirror.subscribe(() => {});
	await attachment.viewReady;
	process.stdout.write(
		JSON.stringify({
			pid: process.pid,
			roles: mirror.messages.map(message => message.role),
			entryCount: mirror.sessionManager.getEntries().length,
			modelId: mirror.model?.id,
			registryIsLocal: mirror.modelRegistry === registry,
			compaction: cfgCompactionEnabled.get(mirror.settings),
		}),
	);
} finally {
	socket.destroy();
	auth.close();
	closeModelCache();
}
