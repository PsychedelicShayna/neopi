/**
 * The daemon service with a scripted provider, for tests of the model wire.
 *
 *   bun core/service/fixture.ts --socket <path> --token-file <path> [--limits <json>]
 *
 * Prints one JSON line when it is listening and exits when stdin closes.
 */
import { parseArgs } from "node:util";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { FIXTURE_MODELS, FIXTURE_PROVIDER, registerFixtureApi, seen } from "./fixture-provider";
import { startService } from "./serve";
import type { SlimLimits } from "./slim";

const { values } = parseArgs({
	options: { socket: { type: "string" }, "token-file": { type: "string" }, limits: { type: "string" } },
});
if (!values.socket || !values["token-file"]) throw new Error("usage: fixture.ts --socket <path> --token-file <path>");

registerFixtureApi();
const storage = await AuthStorage.create(":memory:");
// Not a credential: the scripted provider reads no key. The route refuses a provider that has none.
storage.keys.setRuntime(FIXTURE_PROVIDER, "fixture-not-a-key");
const service = await startService({
	socket: values.socket,
	token: (await Bun.file(values["token-file"]).text()).trim(),
	version: "fixture",
	storage,
	resolveModel: id => FIXTURE_MODELS.get(id),
	listModels: () => FIXTURE_MODELS.values(),
	limits: values.limits ? (JSON.parse(values.limits) as Partial<SlimLimits>) : undefined,
	health: () => ({
		fixture: {
			requests: seen.requests,
			aborted: seen.aborted,
			floodChars: seen.floodChars,
			lastMessages: seen.lastContext?.messages.length ?? 0,
			lastSystemPrompt: seen.lastContext?.systemPrompt ?? [],
		},
	}),
});
process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid })}\n`);
// The parent holds stdin open; when it goes away, so does this process.
for await (const _ of Bun.stdin.stream()) {
	// Nothing is read from the parent.
}
await service.close();
storage.close();
process.exit(0);
