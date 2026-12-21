import { describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { chipLabel } from "../src/ui/composer/attachments";
import { draftComposer } from "./helpers/input-harness";

function createContext(options?: {
	hasInterruptibleInput?: boolean;
	pendingImages?: ImageContent[];
	pendingImageLinks?: (string | undefined)[];
}) {
	const abort = vi.fn(async () => {});
	const prompt = vi.fn(async () => {});
	const updatePendingMessagesDisplay = vi.fn();
	const showError = vi.fn();
	const ctx = {
		composer: draftComposer(options?.pendingImages, options?.pendingImageLinks),
		session: {
			isStreaming: true,
			isCompacting: false,
			isBashRunning: false,
			isEvalRunning: false,
			hasInterruptibleInput: options?.hasInterruptibleInput ?? true,
			captureSubmissionGuard: () => () => true,
			extensionRunner: undefined,
			abort,
			prompt,
		},
		get viewSession() {
			return (this as typeof ctx).session;
		},
		compactionQueuedMessages: [],
		locallySubmittedUserSignatures: new Set<string>(),
		isBashMode: false,
		isPythonMode: false,
		loopModeEnabled: false,
		updatePendingMessagesDisplay,
		routeLiveSubmit: vi.fn(() => "primary"),
		discardLiveSpeech: vi.fn(),
		shareLiveSubmit: vi.fn(),
		noteLiveComposerActivity: vi.fn(),
		showError,
		hasActiveBtw: () => false,
		withLocalSubmission: async (_text: string, fn: () => Promise<unknown>) => fn(),
		hasActiveOmfg: () => false,
	} as unknown as InteractiveModeContext;
	return { ctx, abort, prompt, updatePendingMessagesDisplay, showError };
}

describe("empty submit with queued messages", () => {
	it("sends only the tenth image and renumbers its surviving chip after recall", async () => {
		const images = Array.from({ length: 10 }, (_, i): ImageContent => ({
			type: "image",
			mimeType: "image/png",
			data: btoa(String(i + 1)),
		}));
		const { ctx, prompt } = createContext();
		new InputController(ctx).setupEditorSubmitHandler();
		const composer = ctx.composer;
		composer.setDraft(images.map((_, i) => `[Image #${i + 1}]`).join(" "), images);
		composer.setText(chipLabel("image", 10));
		composer.clearDraft();
		composer.field.handlers.onKey!({ id: "up", kind: "press", raw: "\x1b[A" });
		expect(composer.expandedText()).toBe("[Image #10]");
		await composer.onSubmit?.(composer.expandedText());
		expect(prompt).toHaveBeenCalledWith("[Image #1]", { streamingBehavior: "steer", images: [images[9]] });
	});

	it("queues an image-only steer while streaming", async () => {
		// An image-only draft is a bare marker: the composer always stages the
		// chip token, which expands to `[Image #1]` at submit time.
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		const { ctx, abort, prompt, updatePendingMessagesDisplay } = createContext({
			hasInterruptibleInput: false,
			pendingImages: [image],
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await ctx.composer.onSubmit?.("[Image #1]");

		expect(abort).not.toHaveBeenCalled();
		expect(prompt).toHaveBeenCalledWith("[Image #1]", { streamingBehavior: "steer", images: [image] });
		expect(ctx.composer.pendingImages).toEqual([]);
		expect(ctx.composer.pendingImageLinks).toEqual([]);
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
	});

	it("restores an image-only steer when streaming dispatch rejects", async () => {
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		const { ctx, abort, prompt, showError, updatePendingMessagesDisplay } = createContext({
			hasInterruptibleInput: false,
			pendingImages: [image],
			pendingImageLinks: ["local://draft.png"],
		});
		prompt.mockImplementationOnce(async () => {
			throw new Error("queue rejected");
		});
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await ctx.composer.onSubmit?.("[Image #1]");

		expect(abort).not.toHaveBeenCalled();
		expect(showError).toHaveBeenCalledWith("queue rejected");
		expect(ctx.composer.expandedText()).toBe("[Image #1]");
		expect(ctx.composer.pendingImages).toEqual([image]);
		expect(ctx.composer.pendingImageLinks).toEqual(["local://draft.png"]);
		expect(ctx.composer.chips().map(chip => ctx.composer.imageLink(chip))).toEqual(["local://draft.png"]);
		expect(updatePendingMessagesDisplay).toHaveBeenCalledTimes(1);
	});

	it("queues an image-only steer instead of aborting when messages are already queued", async () => {
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		const { ctx, abort, prompt } = createContext({ hasInterruptibleInput: true, pendingImages: [image] });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await ctx.composer.onSubmit?.("[Image #1]");

		expect(abort).not.toHaveBeenCalled();
		expect(prompt).toHaveBeenCalledWith("[Image #1]", { streamingBehavior: "steer", images: [image] });
	});

	it("drops a pending image whose marker was deleted and aborts as an empty submit", async () => {
		// Deleting the chip token removes the attachment: an empty submit with a
		// token-less pending image behaves like a plain empty submit (abort path).
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		const { ctx, abort, prompt } = createContext({ hasInterruptibleInput: true, pendingImages: [image] });
		const controller = new InputController(ctx);
		controller.setupEditorSubmitHandler();

		await ctx.composer.onSubmit?.("");

		expect(prompt).not.toHaveBeenCalled();
		expect(abort).toHaveBeenCalled();
		expect(ctx.composer.pendingImages).toEqual([]);
	});
});
