import { Database } from "bun:sqlite";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getLogsDir, logger } from "@oh-my-pi/pi-utils";
import { appendRawHttpRequestDumpFor400 } from "../../src/utils/http-inspector";

const pinned = "fixture-private-probe-echo";
const control = "fixture-ordinary-diagnostic-control";
const owner = "fixture-probe-logging-owner";
const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
	usageProviderResolver: () => undefined,
	rankingStrategyResolver: () => undefined,
});
await storage.credentials.set("openai", [
	{ type: "api_key", key: pinned },
	{ type: "api_key", key: control },
]);
const model = buildModel({
	provider: "openai",
	id: "log-probe",
	name: "log-probe",
	api: "openai-completions",
	baseUrl: "https://diagnostics.test/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 4096,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const gateway = startAuthGateway({
	bind: "127.0.0.1:0",
	storage,
	bearerTokens: [owner],
	resolveModel: () => model,
	listModels: () => [model],
	fetch: async (_url, init) => {
		const bearer = new Headers(init?.headers).get("authorization")?.slice("Bearer ".length) ?? "missing";
		const echo = `${bearer} ${Buffer.from(bearer).toString("base64")}`;
		logger.warn("fixture provider error", { echo });
		// Exercise the real rejection-dump sink without Bun's test-runtime skip; the adapter also receives an HTTP 400.
		await appendRawHttpRequestDumpFor400(echo, Object.assign(new Error(echo), { status: 400 }), {
			provider: model.provider,
			api: model.api,
			model: model.id,
			body: { echo },
		});
		return Response.json({ error: { message: echo } }, { status: 400 });
	},
});
try {
	const [privateRow, controlRow] = storage.credentials.list("openai");
	const payload = { messages: [{ role: "user", content: "test diagnostic sink" }] };
	const headers = { authorization: `Bearer ${owner}`, "content-type": "application/json" };
	const endpoint = "/v1/chat/completions";
	const probe = await fetch(`${gateway.url}/admin/api/probe`, {
		method: "POST",
		headers,
		body: JSON.stringify({ model: "openai/log-probe", endpoint, credentialId: privateRow.id, payload }),
	}).then(r => r.json());
	const ordinary = await fetch(`${gateway.url}${endpoint}`, {
		method: "POST",
		headers: { ...headers, "X-Neopi-Credential-Id": String(controlRow.id) },
		body: JSON.stringify({ ...payload, model: "openai/log-probe" }),
	});
	await ordinary.text();
	logger.flush();
	process.stdout.write(JSON.stringify({ probe, logs: getLogsDir(), pinned, control }));
} finally {
	await gateway.close();
	storage.close();
}
