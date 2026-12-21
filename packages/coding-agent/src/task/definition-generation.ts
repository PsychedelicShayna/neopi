import { completeSimple, type Message } from "@oh-my-pi/pi-ai";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema";
import type { AgentGenerationSource } from "../modes/view-model/overlays/agent-definition-fields";
import type { AuthorTarget } from "../modes/view-model/overlays/author-generation";
import { isRecord } from "@oh-my-pi/pi-utils";
import { resolveAuthorTarget } from "../config/author-target";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { cfgDefinitionGenerationConversationTtlMs } from "./settings";

export interface DefinitionGenerationRequest<T extends object> {
	definition: Partial<T>;
	target: Extract<keyof T, string> | "all";
	comment?: string;
	baseDefinitions?: readonly T[];
	sources?: readonly AgentGenerationSource[];
	conversationId?: string;
	/** Who writes the patch; absent runs the Agent author role. Named apart from `target`, the artifact field. */
	authorTarget?: AuthorTarget;
	signal?: AbortSignal;
}

export interface DefinitionGenerationResult<T extends object> {
	/** A patch containing only the requested editable fields. */
	fields: Partial<T>;
	/** Absent when conversation retention is disabled. */
	conversationId?: string;
}

export interface DefinitionGeneratorOptions<T extends object> {
	settings: Settings;
	modelRegistry: ModelRegistry;
	cwd: string;
	/** The foreground session's provider, read per run; offline mode restricts authoring to it. */
	sessionProvider?: () => string | undefined;
	schema: () => Record<string, unknown>;
	systemPrompt: () => string | Promise<string>;
	requestPrompt: (request: DefinitionGenerationRequest<T>) => string | Promise<string>;
	validateFields?: (fields: Partial<T>) => void;
}

export interface DefinitionGenerator<T extends object> {
	generate(request: DefinitionGenerationRequest<T>): Promise<DefinitionGenerationResult<T>>;
	dispose(): void;
}

interface Conversation {
	messages: Message[];
	/** Exact routed model and wire effort that produced these turns. */
	route: string;
	updatedAt: number;
	timer: NodeJS.Timeout;
}

/** Tool-free authoring: the only model tool submits data to the calling editor. */
export function createDefinitionGenerator<T extends object>(
	options: DefinitionGeneratorOptions<T>,
): DefinitionGenerator<T> {
	const conversations = new Map<string, Conversation>();
	let disposed = false;
	const forget = (id: string): void => {
		const conversation = conversations.get(id);
		if (conversation) clearTimeout(conversation.timer);
		conversations.delete(id);
	};
	const scheduleExpiry = (id: string, delay: number): NodeJS.Timeout => {
		const timer = setTimeout(() => forget(id), delay);
		timer.unref();
		return timer;
	};
	const stopListening = cfgDefinitionGenerationConversationTtlMs.listen(options.settings, ttl => {
		for (const [id, conversation] of conversations) {
			const remaining = ttl - (Date.now() - conversation.updatedAt);
			if (ttl === 0 || remaining <= 0) forget(id);
			else {
				clearTimeout(conversation.timer);
				conversation.timer = scheduleExpiry(id, remaining);
			}
		}
	});
	return {
		async generate(request) {
			if (disposed) throw new Error("Definition generator has been disposed.");
			request.signal?.throwIfAborted();
			const ttl = cfgDefinitionGenerationConversationTtlMs.get(options.settings);
			for (const [id, conversation] of conversations) {
				if (ttl === 0 || Date.now() - conversation.updatedAt >= ttl) forget(id);
			}
			const retained = request.conversationId ? conversations.get(request.conversationId) : undefined;
			const schema = options.schema();
			if (!isRecord(schema.properties)) throw new Error("Definition schema must declare editable properties.");
			const properties = schema.properties;
			const keys = request.target === "all" ? Object.keys(properties) : [request.target];
			if (keys.some(key => !Object.hasOwn(properties, key)))
				throw new Error(`Unknown definition field: ${request.target}`);
			// Starting from references fills gaps instead of overwriting the operator's choices.
			const preservePreset =
				request.target === "all" &&
				((request.baseDefinitions?.length ?? 0) > 0 || (request.sources?.length ?? 0) > 0);
			const preset = Object.fromEntries(
				Object.entries(request.definition).filter(
					([key, value]) =>
						Object.hasOwn(properties, key) && value !== undefined && value !== null && value !== "",
				),
			);
			const generatedKeys = preservePreset ? keys.filter(key => !Object.hasOwn(preset, key)) : keys;
			const required =
				request.target === "all"
					? Array.isArray(schema.required)
						? schema.required.filter(key => generatedKeys.includes(key))
						: []
					: generatedKeys;
			const responseSchema = {
				...schema,
				properties: Object.fromEntries(generatedKeys.map(key => [key, properties[key]])),
				required,
				additionalProperties: false,
			};
			const prompt = await options.requestPrompt(request);
			const systemPrompt = await options.systemPrompt();
			await options.modelRegistry.refresh(cfgOffline.get(options.settings) ? "offline" : undefined);
			const author = await resolveAuthorTarget(
				{
					settings: options.settings,
					modelRegistry: options.modelRegistry,
					structured: true,
					sessionProvider: options.sessionProvider?.(),
				},
				request.authorTarget,
				// Share the brief or just the target field with the effort classifier, never the draft or references.
				request.comment?.trim() || request.target,
				request.signal,
			);
			const model = author.model;
			const route = `${formatModelStringWithRouting(model)}|${author.effort}`;
			// Provider reasoning and tool envelopes never replay across routes; the draft itself stays with the caller.
			const previous = retained?.route === route ? retained : undefined;
			const conversationId = previous ? request.conversationId! : crypto.randomUUID();
			const messages: Message[] = [
				...(previous?.messages ?? []),
				{ role: "user", content: prompt, timestamp: Date.now() },
			];
			request.signal?.throwIfAborted();
			const response = await completeSimple(
				model,
				{
					systemPrompt: [systemPrompt],
					messages,
					tools: [
						{
							name: "submit_definition",
							description: "Return the requested definition fields to the editor.",
							parameters: responseSchema,
							strict: false,
						},
					],
				},
				{
					apiKey: options.modelRegistry.resolver(model, conversationId),
					sessionId: conversationId,
					signal: request.signal,
					reasoning: author.reasoning,
					disableReasoning: author.disableReasoning,
					// Forcing a tool drops or lowers the selected reasoning on several wires (Anthropic, Bedrock,
					// some OpenAI-compatible hosts), so a reasoning run leaves the choice open; the prompt and the
					// single-call check below still require exactly one submission.
					toolChoice:
						model.reasoning && !author.disableReasoning ? undefined : { type: "tool", name: "submit_definition" },
					maxTokens: Math.min(16_384, model.maxTokens ?? 16_384),
					cacheRetention: "long",
				},
			);
			request.signal?.throwIfAborted();
			if (disposed) throw new Error("Definition generator has been disposed.");
			if (response.stopReason === "error" || response.stopReason === "aborted")
				throw new Error(response.errorMessage ?? "Definition generation failed.");
			if (response.stopReason === "length") throw new Error("Definition generation exceeded the output limit.");
			const calls = response.content.filter(block => block.type === "toolCall");
			if (calls.length !== 1 || calls[0].name !== "submit_definition")
				throw new Error("Generator did not return structured definition fields.");
			const call = calls[0];
			// Never apply incidental fields returned by a model outside the requested target.
			const fields = Object.fromEntries(
				generatedKeys.filter(key => Object.hasOwn(call.arguments, key)).map(key => [key, call.arguments[key]]),
			);
			const validation = validateJsonSchemaValue(responseSchema, fields);
			if (!validation.success)
				throw new Error(
					`Invalid generated definition: ${validation.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
				);
			const result = (preservePreset ? { ...fields, ...preset } : fields) as Partial<T>;
			options.validateFields?.(result);
			const currentTtl = cfgDefinitionGenerationConversationTtlMs.get(options.settings);
			if (currentTtl > 0) {
				forget(conversationId);
				// A different route's history is replaced only once its successor has a valid result.
				if (retained && !previous) forget(request.conversationId!);
				const timer = scheduleExpiry(conversationId, currentTtl);
				conversations.set(conversationId, {
					messages: [
						...messages,
						structuredClone(response),
						{
							role: "toolResult",
							toolCallId: call.id,
							toolName: call.name,
							content: [{ type: "text", text: JSON.stringify(result) }],
							isError: false,
							timestamp: Date.now(),
						},
					],
					route,
					updatedAt: Date.now(),
					timer,
				});
				return { fields: result, conversationId };
			}
			for (const id of conversations.keys()) forget(id);
			return { fields: result };
		},
		dispose() {
			disposed = true;
			stopListening();
			for (const id of conversations.keys()) forget(id);
		},
	};
}
