import { afterEach, describe, expect, it, vi } from "bun:test";
import { LiveSessionController } from "../src/neolive/controller";
import * as personas from "../src/live/personas";
import * as ingest from "../src/live/ingest-settings";
import { Settings } from "../src/config/settings";
import type { AgentSession } from "../src/session/agent-session";

afterEach(() => vi.restoreAllMocks());

describe("live startup cancellation", () => {
	for (const [window, pausedRead] of [
		["persona instructions", 1],
		["ingest settings", 2],
	] as const) {
		it(`closes a late transport without connecting after stop completes during ${window} loading`, async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			if (pausedRead === 1) {
				vi.spyOn(personas, "resolveLiveInstructions").mockImplementation(async () => {
					entered.resolve();
					await release.promise;
					return personas.defaultLiveInstructions;
				});
			} else {
				vi.spyOn(ingest, "resolveLiveIngestSettings").mockImplementation(async () => {
					entered.resolve();
					await release.promise;
					return ingest.normalizeLiveIngestSettings(undefined);
				});
			}
			const connect = vi.fn(async () => {});
			const close = vi.fn(async () => {});
			const recorder = vi.fn(() => ({ stop() {} }));
			const terminal = vi.fn();
			const controller = new LiveSessionController({
				session: {
					messages: [],
					modelRegistry: { authStorage: {} },
					settings: Settings.isolated(),
					sessionId: "startup-cancellation-test",
					sessionManager: { getCwd: () => process.cwd() },
					subscribe: () => () => {},
				} as unknown as AgentSession,
				callbacks: { onPhase() {}, onLevels() {}, onTranscript() {}, onTerminal: terminal },
				extractAssistantText: () => "",
				createRecorder: recorder,
				createTransport: () => ({
					connect,
					close,
					async send() {},
					async setMuted() {},
					pushAudio: () => true,
				}),
			});
			const starting = controller.start();
			const rejected = starting.catch((error: unknown) => error);
			try {
				await entered.promise;
				await controller.stop();
				expect(terminal).toHaveBeenCalledTimes(1);
				expect(connect).not.toHaveBeenCalled();
				expect(close).not.toHaveBeenCalled();
				release.resolve();
				const error = await rejected;
				expect(error).toBeInstanceOf(Error);
				expect(String(error)).toContain("stopped");
				expect(connect).not.toHaveBeenCalled();
				expect(close).toHaveBeenCalledTimes(1);
				expect(recorder).not.toHaveBeenCalled();
				await controller.stop();
				expect(close).toHaveBeenCalledTimes(1);
				expect(terminal).toHaveBeenCalledTimes(1);
			} finally {
				release.resolve();
				await rejected;
				await controller.stop();
			}
		});
	}
});
