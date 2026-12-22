import { describe, expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";

it.each([
	["openai", "https://my-proxy.example.com/v1", false],
	["github-copilot", "https://proxy.example.com/v1", false],
	["azure-openai", "https://my-resource.openai.azure.com/openai", true],
	["azure-openai", "https://models.inference.ai.azure.com/v1/chat/completions", true],
	["custom", "https://api.openai.com/v1/chat/completions", true],
	["custom", "http://localhost:8080/v1", false],
	["custom", "https://API.OPENAI.COM/v1", true],
	["custom", "https://azure.com/openai/deployments/my-model", true],
	["github-copilot", "https://api.enterprise.githubcopilot.com", true],
	["github-copilot", "https://copilot-api.mycompany.com", true],
] as const)("supportsDeveloperRole for %s at %s is %p", (provider, baseUrl, expected) => {
	const { compat } = resolveModelPolicy({
		id: "test-model",
		name: "Test Model",
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	});
	expect(compat.supportsDeveloperRole).toBe(expected);
});

describe("operator developer-message wire roles", () => {
	const spec = {
		id: "notice-role-test",
		name: "Notice role test",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: false,
		input: ["text" as const],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	};
	const notice = "<system-notice>\nOperator notice\nsecond line\n</system-notice>";
	for (const supportsDeveloperRole of [true, false]) {
		for (const blockContent of [true, false]) {
			for (const role of ["user", "developer"] as const) {
				const context: Context = {
					messages: [
						{
							role,
							content: blockContent ? [{ type: "text", text: notice }] : notice,
							attribution: "user",
							timestamp: 1,
						},
					],
				};
				const expectedRole = role === "developer" && supportsDeveloperRole ? "developer" : "user";
				it(`serializes ${blockContent ? "block" : "string"} Chat ${role} input with developer support ${supportsDeveloperRole}`, () => {
					const model = buildModel({
						...spec,
						api: "openai-completions",
						compat: { supportsDeveloperRole },
					});
					expect(convertMessages(model, context, model.compat)).toEqual([
						{
							role: expectedRole,
							content: blockContent ? [{ type: "text", text: notice }] : notice,
						},
					]);
				});
				it(`serializes ${blockContent ? "block" : "string"} Responses ${role} input with developer support ${supportsDeveloperRole}`, () => {
					const model = buildModel({
						...spec,
						api: "openai-responses",
						compat: { supportsDeveloperRole },
					});
					expect(
						buildResponsesInput({
							model,
							context,
							strictResponsesPairing: true,
							supportsImageDetailOriginal: false,
						}),
					).toEqual([
						{
							role: expectedRole,
							content: [{ type: "input_text", text: notice }],
						},
					]);
				});
			}
		}
	}
	for (const role of ["user", "developer"] as const) {
		for (const supportsDeveloperRole of [true, false]) {
			it(`keeps ${role} image content user-role with developer support ${supportsDeveloperRole}`, () => {
				const image: ImageContent = { type: "image", data: "dGVzdA==", mimeType: "image/png", detail: "low" };
				const context: Context = {
					messages: [{ role, content: [{ type: "text", text: notice }, image], timestamp: 1 }],
				};
				const chat = buildModel({
					...spec,
					api: "openai-completions",
					input: ["text", "image"],
					compat: { supportsDeveloperRole },
				});
				expect(convertMessages(chat, context, chat.compat)).toEqual([
					{
						role: "user",
						content: [
							{ type: "text", text: notice },
							{
								type: "image_url",
								image_url: { url: "data:image/png;base64,dGVzdA==", detail: "low" },
							},
						],
					},
				]);
				const responses = buildModel({
					...spec,
					api: "openai-responses",
					input: ["text", "image"],
					compat: { supportsDeveloperRole },
				});
				expect(
					buildResponsesInput({
						model: responses,
						context,
						strictResponsesPairing: true,
						supportsImageDetailOriginal: false,
					}),
				).toEqual([
					{
						role: "user",
						content: [
							{ type: "input_text", text: notice },
							{
								type: "input_image",
								image_url: "data:image/png;base64,dGVzdA==",
								detail: "low",
							},
						],
					},
				]);
			});
		}
	}
	it("omits synthetic user fallback only when serializing Codex retention candidates", async () => {
		const model = buildModel({
			...spec,
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: "https://chatgpt.example/backend-api",
		});
		const context: Context = { messages: [{ role: "developer", content: notice, timestamp: 1 }] };
		const normal = await buildTransformedCodexRequestBody(model, context, undefined);
		expect(normal.input?.map(item => item.role)).toEqual(["developer", "user"]);
		const retained = await buildTransformedCodexRequestBody(model, context, undefined, undefined, undefined, false);
		expect(retained.input).toEqual([{ role: "developer", content: [{ type: "input_text", text: notice }] }]);
	});
});
