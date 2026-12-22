import { createHash } from "node:crypto";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isRecord, stableStringifyJson } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { hasAccountSelectingHeader } from "../auth/account-headers";
import { fingerprintCredential } from "../auth/credential-binding";
import { type ApiKeyResolver, NO_AUTH_SENTINEL, type ResolvedApiKey } from "../auth-retry";
import { servedModelFromAnthropicSignature } from "../providers/anthropic-signature";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	ProviderPayload,
	ReplayTarget,
	SimpleStreamOptions,
} from "../types";
import { isReasoningSourceSignature } from "../utils/reasoning-source";
import type { AuthGatewayRouteOptions } from "./dispatch";

const MAX_REPLAY_ARTIFACTS = 8192;

type Artifact = { kind: "responses" | "anthropic"; value: unknown };

function artifactKey(scope: string, kind: string, value: unknown): string {
	return createHash("sha256")
		.update(scope)
		.update("\0")
		.update(kind)
		.update("\0")
		.update(stableStringifyJson(value))
		.digest("hex");
}

function opaqueArtifact(
	block: AssistantMessage["content"][number],
	kind?: ReplayTarget["kind"] | "google",
): Artifact | undefined {
	if (block.type === "thinking" && block.thinkingSignature) {
		try {
			const value: unknown = JSON.parse(block.thinkingSignature);
			if (isRecord(value) && value.type === "reasoning") {
				// The codec normalizes visible summaries. Hash the id, ciphertext,
				// and all other replay-bearing fields, not the display text.
				const { summary: _displaySummary, ...item } = value;
				return { kind: "responses", value: item };
			}
		} catch {
			// Claude signatures aren't serialized Responses reasoning items.
		}
		// Native Google encodes its own thought signatures, not Anthropic signatures.
		if (kind !== "google" && (kind === "anthropic" || !isReasoningSourceSignature(block.thinkingSignature))) {
			return { kind: "anthropic", value: ["thinking", block.thinking, block.thinkingSignature] };
		}
	}
	if (block.type === "redactedThinking") return { kind: "anthropic", value: ["redacted", block.data] };
	if (block.type === "anthropicServerTool") return { kind: "anthropic", value: ["server_tool", block.block] };
	return undefined;
}

function payloadNeedsProof(payload: ProviderPayload | undefined, assistant: boolean): boolean {
	if (payload?.type === "anthropicCompaction") return true;
	if (payload?.type !== "openaiResponsesHistory") return false;
	if (assistant || !Array.isArray(payload.items)) return true;
	return payload.items.some(
		item =>
			isRecord(item) &&
			(item.type === "reasoning" ||
				item.type === "compaction" ||
				item.type === "compaction_summary" ||
				"encrypted_content" in item),
	);
}

function allowsAnthropicIssuer(target: ReplayTarget, model: Model<Api>, issuer: string): boolean {
	if (target.wireModel === issuer) return true;
	// Only accept published alias → dated snapshot pairs on the first-party
	// route. A pinned snapshot cannot match another snapshot of the same family.
	return (
		model.provider === "anthropic" &&
		isOfficialAnthropicApiUrl(target.endpoint) &&
		!/-\d{8}$/.test(target.wireModel) &&
		/-\d{8}$/.test(issuer) &&
		issuer.slice(0, -9) === target.wireModel &&
		Boolean(getBundledModel("anthropic", target.wireModel) && getBundledModel("anthropic", issuer))
	);
}

function replayScope(
	model: Model<Api>,
	target: ReplayTarget,
	key: ResolvedApiKey,
	options: SimpleStreamOptions,
	boot: AuthGatewayRouteOptions,
): string | undefined {
	if (
		model.resolveHeaders ||
		model.transport ||
		options.onPayload ||
		key.apiKey === NO_AUTH_SENTINEL ||
		hasAccountSelectingHeader(model.headers) ||
		hasAccountSelectingHeader(options.headers)
	)
		return undefined;
	if (!target.endpoint) return undefined;
	const row =
		key.credentialId === undefined
			? undefined
			: boot.storage.credentials.list(model.provider).find(candidate => candidate.id === key.credentialId);
	const account = row
		? fingerprintCredential(row, key.apiKey)
		: key.credentialId === undefined
			? createHash("sha256").update(key.apiKey).digest("hex")
			: undefined;
	if (!account) return undefined;
	return stableStringifyJson([
		boot.client?.name,
		model.provider,
		model.api,
		model.id,
		target,
		account,
		key.oauthIdentity?.inferenceRegion,
		options.userProfileId,
	]);
}

/** Bounded per router. Receipts store only digests, never histories or credentials. */
export class GatewayReplayProvenance {
	readonly #issued = new LRUCache<string, true>({ max: MAX_REPLAY_ARTIFACTS });

	bind(options: SimpleStreamOptions, boot: AuthGatewayRouteOptions, responsesIngress = false) {
		let issuance: { scope: string; model: Model<Api>; target: ReplayTarget } | undefined;
		const wrap =
			(resolve: ApiKeyResolver): ApiKeyResolver =>
			async input => {
				issuance = undefined;
				const key = await resolve(input);
				if (!key || typeof key === "string") return key;
				let unprovenRoute = false;
				return {
					...key,
					prepareReplayContext: (context, model, route) => {
						// An unproven wrapper cannot opt into receipts by invoking a
						// known inner adapter later in the same credential attempt.
						unprovenRoute ||= route === undefined;
						const target = route === "google" ? undefined : route;
						const kind = route === "google" && !unprovenRoute ? route : target?.kind;
						const scope = target && !unprovenRoute ? replayScope(model, target, key, options, boot) : undefined;
						issuance = scope !== undefined && target ? { scope, model, target } : undefined;
						const responses = target?.kind === "responses" && !unprovenRoute;
						const matches = (kind: string, value: unknown): boolean =>
							scope !== undefined && this.#issued.get(artifactKey(scope, kind, value)) === true;
						let messages: Context["messages"] | undefined;
						for (const [index, message] of context.messages.entries()) {
							if (message.role === "assistant") {
								let verified = false;
								let content: AssistantMessage["content"] | undefined;
								for (const [blockIndex, block] of message.content.entries()) {
									const artifact = opaqueArtifact(block, kind);
									if (
										!artifact ||
										(artifact.kind === target?.kind && matches(artifact.kind, artifact.value))
									) {
										verified ||= artifact !== undefined;
										content?.push(block);
										continue;
									}
									content ??= message.content.slice(0, blockIndex);
									// Claude's bound data stays out. A Responses summary is plaintext.
									if (artifact.kind === "responses" && block.type === "thinking" && block.thinking) {
										content.push({ type: "text", text: block.thinking });
									}
								}
								const providerPayload =
									payloadNeedsProof(message.providerPayload, true) &&
									!matches("payload", message.providerPayload)
										? undefined
										: message.providerPayload;
								// Caller-supplied row IDs are never proof. On Responses
								// only verified opaque items remain, so ordinary text and
								// tool history can be adopted without blessing ciphertext.
								const credentialId = verified ? key.credentialId : undefined;
								const adopt = verified || (responsesIngress && responses);
								if (
									content ||
									adopt ||
									message.credentialId !== credentialId ||
									message.providerPayload !== providerPayload
								) {
									(messages ??= context.messages.slice())[index] = {
										...message,
										credentialId,
										providerPayload,
										content: content ?? message.content,
										...(adopt ? { api: model.api, model: model.id, provider: model.provider } : {}),
									};
								}
							} else if (
								(message.role === "user" || message.role === "developer") &&
								payloadNeedsProof(message.providerPayload, false) &&
								!matches("payload", message.providerPayload)
							) {
								(messages ??= context.messages.slice())[index] = { ...message, providerPayload: undefined };
							}
						}
						return messages ? { ...context, messages } : context;
					},
				};
			};
		return {
			wrap,
			record: (message: AssistantMessage): void => {
				if (
					issuance === undefined ||
					(message.stopReason !== "stop" && message.stopReason !== "toolUse" && message.stopReason !== "length")
				)
					return;
				const { scope, model, target } = issuance;
				if (message.provider !== model.provider || message.api !== model.api || message.model !== model.id) return;
				if (target.kind === "anthropic") {
					if (message.upstreamModel && !allowsAnthropicIssuer(target, model, message.upstreamModel)) return;
					for (const block of message.content) {
						if (block.type !== "thinking" || !block.thinkingSignature) continue;
						const issuer = servedModelFromAnthropicSignature(block.thinkingSignature);
						if (issuer && !allowsAnthropicIssuer(target, model, issuer)) return;
					}
				}
				for (const block of message.content) {
					const artifact = opaqueArtifact(block, target.kind);
					if (artifact?.kind === target.kind)
						this.#issued.set(artifactKey(scope, artifact.kind, artifact.value), true);
				}
				if (payloadNeedsProof(message.providerPayload, true))
					this.#issued.set(artifactKey(scope, "payload", message.providerPayload), true);
			},
		};
	}
}
