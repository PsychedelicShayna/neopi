import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type } from "@oh-my-pi/omptype";
import { createInMemoryAuthStorage } from "../../../test/helpers/agent-session-setup";
import { ModelRegistry } from "../../config/model-registry";
import { Settings } from "../../config/settings";
import { AgentRegistry } from "../../registry/agent-registry";
import { EngineHost } from "./engine-host";

export const KEY = "hosted-fixture-only";
export const MODEL = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, baseUrl: "http://127.0.0.1:1" };

if (import.meta.main) {
	const [socket, root] = process.argv.slice(2);
	if (!socket || !root) throw new Error("Expected test socket path and temporary root");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", KEY);
	const modelRegistry = new ModelRegistry(authStorage);
	const agentRegistry = new AgentRegistry();
	const host = new EngineHost(socket, {
		identity: { hostId: "kill-fixture", buildVersion: "fixture", formatVersion: 1, schemaHash: "fixture" },
		settings: Settings.isolated({ "async.enabled": false, "advisor.enabled": false, "compaction.enabled": false }),
		accountFor: () => "fixture-account",
		fetch: async () =>
			anthropic("", [
				{ id: "not-allowed", name: "probe" },
				{ id: "allowed-call", name: "probe" },
			]),
		sessionOptions: ({ cwd }) => ({
			agentDir: process.env.PI_CODING_AGENT_DIR!,
			agentRegistry,
			authStorage,
			modelRegistry,
			model: MODEL,
			disableExtensionDiscovery: true,
			enableLsp: false,
			enableMCP: false,
			toolNames: ["probe"],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			extensions: [
				pi =>
					pi.registerTool({
						name: "probe",
						label: "Probe",
						description: "Fixture that remains running until its host is killed",
						parameters: type({}),
						loadMode: "essential",
						async execute(id) {
							await Bun.write(path.join(root, `entered-${id}`), "entered");
							return Promise.withResolvers<never>().promise;
						},
					}),
			],
		}),
	});
	await host.start();
}

export function anthropic(
	text: string,
	calls: ReadonlyArray<{ id: string; name: string; args?: Record<string, unknown> }> = [],
): Response {
	const events: Array<Record<string, unknown>> = [
		{
			type: "message_start",
			message: {
				id: crypto.randomUUID(),
				type: "message",
				role: "assistant",
				content: [],
				usage: { input_tokens: 1, output_tokens: 0 },
			},
		},
	];
	if (calls.length) {
		for (const [index, { id, name, args }] of calls.entries()) {
			events.push(
				{ type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
				{
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: JSON.stringify(args ?? {}) },
				},
				{ type: "content_block_stop", index },
			);
		}
	} else {
		events.push(
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
		);
	}
	events.push(
		{
			type: "message_delta",
			delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null },
			usage: { output_tokens: 8 },
		},
		{ type: "message_stop" },
	);
	return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
