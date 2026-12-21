import { expect, test, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { observedRoute } from "../src/session/observed-model-failures";
import { ModelBrowser } from "../src/ui/overlays/pickers/model-browser";
import { ModelBrowserState } from "../src/ui/overlays/pickers/model-browser-state";
import { mountLayer } from "./helpers/layer-terminal";
import { sessionModelAvailability } from "../src/config/model-availability";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import { cfgRetryEnabled, cfgRetryFallbackChains } from "../src/session/settings";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function completion(model: string, delta: object, finishReason: string): Response {
	const chunk = (d: object, finish_reason: string | null) =>
		JSON.stringify({
			id: "local",
			object: "chat.completion.chunk",
			created: 1,
			model,
			choices: [{ index: 0, delta: d, finish_reason }],
		});
	return new Response(`data: ${chunk(delta, null)}\n\ndata: ${chunk({}, finishReason)}\n\ndata: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

test("shows a terminal provider failure in Recent and search, then clears it on the same route's tool-only reply", async () => {
	const root = TempDir.createSync("@pi-observed-failure-");
	const auth = createInMemoryAuthStorage();
	const settings = Settings.isolated({ "retry.enabled": false, "compaction.enabled": false });
	const registry = new ModelRegistry(auth, root.join("models.yml"), { settings });
	const fixtureKey = "fixture-opaque-credential-not-a-real-key";
	let activeKey = fixtureKey;
	const id = "local-observed-request";
	const fallbackId = "local-observed-fallback";
	const provider = "fixture-observed";
	const postedModels: string[] = [];
	const headerKey = "fixture-wire-only-secret";
	let headerAttempted = false;
	let emptyResponse = false;
	let failing = true;
	let rejection = "Rejected";
	let successRequests = 0;
	let rejectBeforeDispatch = true;
	const followup = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 404 });
			const body = (await request.json()) as { model: string };
			postedModels.push(body.model);
			if (body.model === fallbackId || request.headers.get("authorization") === "Bearer fixture-other-account") {
				return completion(body.model, { role: "assistant", content: "Recovered elsewhere" }, "stop");
			}
			if (request.headers.get("authorization") === `Bearer ${headerKey}`) {
				headerAttempted = true;
				return Response.json({ error: { message: `Unknown error: ${headerKey}` } }, { status: 422 });
			}
			if (emptyResponse) return completion(body.model, { role: "assistant" }, "stop");
			if (failing) return Response.json({ error: { message: `${rejection} ${fixtureKey}` } }, { status: 422 });
			if (++successRequests === 1) {
				return completion(
					id,
					{
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "call_read",
								type: "function",
								function: { name: "read", arguments: '{"path":"missing-fixture.txt"}' },
							},
						],
					},
					"tool_calls",
				);
			}
			followup.resolve();
			await release.promise;
			return completion(id, { role: "assistant", content: "Recovered" }, "stop");
		},
	});
	const model = buildModel({
		api: "openai-completions",
		provider,
		id,
		name: id,
		baseUrl: new URL("/v1", server.url).href,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 32_000,
		maxTokens: 1_024,
	});
	const fallback = { ...model, id: fallbackId, name: fallbackId };
	const find = registry.find.bind(registry);
	const finding = vi
		.spyOn(registry, "find")
		.mockImplementation((name, selector) =>
			name === provider && selector === fallbackId ? fallback : find(name, selector),
		);
	auth.keys.setRuntime(provider, fixtureKey);
	try {
		const { session } = await createAgentSession({
			cwd: root.path(),
			agentDir: root.path(),
			modelRegistry: registry,
			model,
			settings,
			getApiKey: () => activeKey,
			sessionManager: SessionManager.inMemory(root.path()),
			assertDispatchModel: () => {
				if (rejectBeforeDispatch) throw new Error("Fixture rejected before dispatch");
			},
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			cacheWarming: "off",
			toolNames: ["read"],
		});
		try {
			await session.prompt("Reject locally");
			await session.waitForIdle();
			expect(postedModels).toEqual([]);
			expect(registry.observedModelFailures.bindingFor(session.sessionId, model.provider)).toBeUndefined();
			rejectBeforeDispatch = false;
			await session.prompt("Read the fixture");
			await session.waitForIdle();
			const credential = registry.observedModelFailures.bindingFor(session.sessionId, model.provider);
			expect(credential).toBeDefined();
			const identity = { ...observedRoute(model), credential: credential! };
			const reason = registry.observedModelFailures.reasonFor(identity);
			expect(reason).toContain("[redacted]");
			expect(reason).not.toContain(fixtureKey);
			function render(browser: ModelBrowserState): string {
				const term = mountLayer(() => ModelBrowser({ browser }), { columns: 160, rows: 24 });
				try {
					return term.text(160);
				} finally {
					term.dispose();
				}
			}
			const source = createModelBrowserSource(
				settings,
				undefined,
				undefined,
				registry,
				sessionModelAvailability(session),
			);
			const browser = new ModelBrowserState(source);
			const selector = `${model.provider}/${model.id}`;
			browser.setMruOrder([selector]);
			browser.setItems([{ provider: model.provider, id, model, selector }]);
			expect(render(browser)).toContain("[redacted]");
			browser.setQuery(id);
			expect(render(browser)).toContain("[redacted]");
			expect(browser.selected()?.selector).toBe(selector);
			cfgRetryEnabled.override(settings, true);
			cfgRetryFallbackChains.override(settings, { [selector]: [`${provider}/${fallbackId}`] });
			postedModels.length = 0;
			rejection = "Primary failed again";
			await session.prompt("Try the fallback model");
			await session.waitForIdle();
			expect(postedModels).toEqual([id, fallbackId]);
			cfgRetryEnabled.override(settings, false);
			const fallbackReason = registry.observedModelFailures.reasonFor(identity);
			expect(fallbackReason).toContain(rejection);
			expect(render(browser)).toContain(rejection);
			await session.setModelTemporary({ ...model, headers: { Authorization: `Bearer ${headerKey}` } });
			await session.prompt("Try a custom authorization header");
			await session.waitForIdle();
			expect(headerAttempted).toBe(true);
			expect(registry.observedModelFailures.reasonFor(identity)).toBe(fallbackReason);
			// Provider-specific credential headers (Google's `x-goog-api-key`) override the wire key too.
			rejection = "Goog header rejected";
			await session.setModelTemporary({ ...model, headers: { "X-Goog-Api-Key": headerKey } });
			await session.prompt("Try a provider-specific key header");
			await session.waitForIdle();
			expect(registry.observedModelFailures.reasonFor(identity)).toBe(fallbackReason);
			rejection = "Primary failed again";
			await session.setModelTemporary(model);
			activeKey = "fixture-other-account";
			auth.keys.setRuntime(provider, activeKey);
			expect(render(browser)).not.toContain(rejection);
			const reopened = new ModelBrowserState(source);
			reopened.setItems([{ provider, id, model, selector }]);
			expect(render(reopened)).not.toContain(rejection);
			await session.prompt("Try the other account");
			await session.waitForIdle();
			expect(registry.observedModelFailures.reasonFor(identity)).toBe(fallbackReason);
			expect(render(browser)).not.toContain("[redacted]");
			activeKey = fixtureKey;
			auth.keys.setRuntime(provider, fixtureKey);
			emptyResponse = true;
			await session.prompt("Try a model with no deliverable output");
			await session.waitForIdle();
			expect(registry.observedModelFailures.reasonFor(identity)).toBe("No usable response");
			emptyResponse = false;
			failing = false;
			const prompting = session.prompt("Try again");
			try {
				await Promise.race([
					followup.promise,
					prompting.then(() => {
						throw new Error("No post-tool request");
					}),
				]);
				expect(registry.observedModelFailures.reasonFor(identity)).toBeUndefined();
				expect(render(browser)).not.toContain("[redacted]");
			} finally {
				release.resolve();
				await prompting;
			}
		} finally {
			await session.dispose();
		}
	} finally {
		finding.mockRestore();
		auth.close();
		root.removeSync();
	}
}, 15_000);
