import { afterEach, describe, expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { generateTaskLabel } from "@oh-my-pi/pi-coding-agent/task/label";
import { labelEchoesHandle } from "@oh-my-pi/pi-coding-agent/task/task-details";

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const settings = Settings.isolated({ modelRoles: { tiny: `${model.provider}/${model.id}` } });
function createRegistry(models: ai.Model<ai.Api>[]) {
	return {
		getAvailable: (kind = "chat") => (kind === "all" ? models : []),
		getApiKey: async () => "test-key",
		resolver: vi.fn(() => async () => "test-key"),
	} as never;
}
const registry = createRegistry([model]);
const titleReply = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }] }) as never;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("task label generation", () => {
	it("keeps task labels on tiny when session titles have a different assignment", async () => {
		const tiny = getBundledModel("anthropic", "claude-haiku-4-5")!;
		const title = model;
		const settings = Settings.isolated({
			modelRoles: { tiny: `${tiny.provider}/${tiny.id}`, title: `${title.provider}/${title.id}` },
		});
		const registry = createRegistry([tiny, title]);
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "<title>Inspect auth</title>" }],
		} as never);
		expect(await generateTaskLabel("Inspect the auth handler", registry, settings)).toBe("Inspect auth");
		expect(complete.mock.calls[0]?.[0].id).toBe(tiny.id);
	});
	it("settles when its executor cancellation signal aborts an in-flight title request", async () => {
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<ai.AssistantMessage>();
		let requestSignal: AbortSignal | undefined;
		vi.spyOn(ai, "completeSimple").mockImplementation((_model, _context, options) => {
			requestSignal = options?.signal;
			requestSignal?.addEventListener("abort", () => response.resolve(titleReply("")), { once: true });
			started.resolve();
			return response.promise;
		});

		const label = generateTaskLabel("Investigate shutdown", registry, settings, undefined, controller.signal);
		await started.promise;
		controller.abort();

		expect(requestSignal).toBe(controller.signal);
		expect(await label).toBeNull();
	});

	it.each([
		["<title>AuthLoader</title>", null],
		["<title>Sleep then reply done</title>", "Sleep then reply done"],
	])("rejects a generated label that only echoes the spawn handle (%s)", async (reply, expected) => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(titleReply(reply));
		expect(await generateTaskLabel("Sleep forty seconds then reply done", registry, settings, "AuthLoader")).toBe(
			expected,
		);
	});

	it("treats a case-insensitive Name-N collision as an echoed handle", () => {
		expect(labelEchoesHandle("AuthLoader-3", "authloader")).toBe(true);
		expect(labelEchoesHandle("AuthLoader-3", "AuthLoader")).toBe(true);
		expect(labelEchoesHandle("AuthLoader", "authloader")).toBe(true);
		expect(labelEchoesHandle("AuthLoader-3", "Migrate users")).toBe(false);
	});
});
