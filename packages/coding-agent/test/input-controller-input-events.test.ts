import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { KeybindingsManager } from "@oh-my-pi/pi-tui/app-keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory, InputEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { CustomEditor } from "@oh-my-pi/pi-tui/prompt/custom-editor";
import { runAsControlActor } from "@oh-my-pi/pi-coding-agent/control/actor";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { getEditorTheme } from "@oh-my-pi/pi-tui/theme/tui-adapters";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession, type PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { BlobPutOptions, BlobPutResult } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-tui/autocomplete";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getLocale, setLocale } from "@oh-my-pi/pi-utils/i18n";

const ENTER = "\r";
const FOLLOW_UP = "\x1b[13;5u";
const originalImage: ImageContent = { type: "image", mimeType: "image/png", data: "b3JpZ2luYWw=" };
const newerImage: ImageContent = { type: "image", mimeType: "image/jpeg", data: "bmV3ZXI=" };
const transformedImage: ImageContent = { type: "image", mimeType: "image/jpeg", data: "cmVwbGFjZW1lbnQ=" };

async function createHarness(factory: ExtensionFactory) {
	const runtime = new ExtensionRuntime();
	const generatedMessages: Array<string | (TextContent | ImageContent)[]> = [];
	runtime.sendUserMessage = async (content?: string | (TextContent | ImageContent)[]) => {
		if (content !== undefined) generatedMessages.push(content);
	};
	const sessionManager = SessionManager.inMemory(process.cwd());
	const blobs = new Map<string, Buffer>();
	vi.spyOn(sessionManager, "putBlob").mockImplementation(
		async (data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> => {
			const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
			const displayPath = `blob:${hash}.${options?.extension ?? "bin"}`;
			blobs.set(displayPath, data);
			return { hash, path: `blob:${hash}`, displayPath, ref: `blob:sha256:${hash}` };
		},
	);
	const extension = await loadExtensionFromFactory(
		factory,
		process.cwd(),
		new EventBus(),
		runtime,
		"native-input-test",
	);
	const runner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, {} as ModelRegistry);
	const editor = new CustomEditor(getEditorTheme());
	const prompt = vi.fn(async (_text: string, options?: PromptOptions) => {
		options?.onPromptDispatched?.();
		return true;
	});
	let submissionGeneration = 0;
	const session = {
		extensionRunner: runner,
		isStreaming: true,
		isCompacting: false,
		queuedMessageCount: 0,
		customCommands: [],
		promptTemplates: [],
		prompt,
		followUp: vi.fn(
			async (_text: string, _images?: ImageContent[], options?: { onPromptDispatched?: () => void }) => {
				options?.onPromptDispatched?.();
			},
		),
		buildUserSkillPrompt: buildSkillPromptMessage,
		promptCustomMessage: vi.fn(async () => true),
		abort: vi.fn(async () => {
			submissionGeneration++;
		}),
		prewarmModelConnection: vi.fn(),
		captureSubmissionGuard: () => {
			const generation = submissionGeneration;
			return () => generation === submissionGeneration;
		},
	};
	const ctx = {
		editor,
		session,
		get viewSession(): InteractiveModeContext["viewSession"] {
			return ctx.session;
		},
		sessionManager,
		eventController: { isAwaitingAsyncWork: () => false },
		settings: Settings.isolated({}),
		keybindings: KeybindingsManager.inMemory(),
		dictationSpaceHold: vi.fn(),
		ui: {
			requestRender: vi.fn(),
			addInputListener: vi.fn(),
			addStartListener: vi.fn(),
			getFocused: () => editor,
			terminal: { write: vi.fn() },
		},
		compactionQueuedMessages: [],
		skillCommands: new Map<string, Skill>(),
		fileSlashCommands: new Set<string>(),
		slashCommandNames: new Set<string>(),
		locallySubmittedUserSignatures: new Set<string>(),
		mcpTestEscapeHandlers: new Set<() => void>(),
		isBashMode: false,
		isPythonMode: false,
		replMode: { active: false },
		cancelAsk: () => false,
		handleBtwCancel: () => false,
		handleCleanseCancel: () => false,
		hasActiveBtw: () => false,
		hasActiveOmfg: () => false,
		hasActiveCleanse: () => false,
		noteLiveComposerActivity: vi.fn(),
		discardLiveSpeech: vi.fn(),
		dismissCommandReport: () => false,
		updateEditorBorderColor: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		syncIdleMaintenanceView: vi.fn(),
		flushPendingBashComponents: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		handleClearCommand: vi.fn(),
		resetDisplayAfterAppearanceRefresh: vi.fn(),
		shutdown: vi.fn(async () => {}),
		clearEditor: () => editor.clearDraft(),
		withLocalSubmission: async <T>(_text: string, submit: () => Promise<T>) => submit(),
		isGuidedGoalInterviewActive: () => false,
	} as unknown as InteractiveModeContext;
	const helpers = new UiHelpers(ctx);
	ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
	ctx.queueCompactionMessage = (text, mode, images, options) =>
		helpers.queueCompactionMessage(text, mode, images, options);
	const controller = new InputController(ctx);
	ctx.handleQueueCommand = (message, detached, typedText) =>
		controller.handleQueueCommand(message, detached, typedText);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const onSubmit = editor.onSubmit;
	let enterCompletion: Promise<void> | undefined;
	editor.onSubmit = text => {
		enterCompletion = Promise.resolve(onSubmit?.(text));
		return enterCompletion;
	};
	const followUp = vi.spyOn(controller, "handleFollowUp");
	function pressSubmit(key: string): Promise<void> {
		enterCompletion = undefined;
		const followUpCount = followUp.mock.calls.length;
		editor.handleInput(key);
		if (key === ENTER && enterCompletion) return enterCompletion;
		if (key === FOLLOW_UP && followUp.mock.calls.length === followUpCount + 1) {
			return followUp.mock.results[followUpCount].value as Promise<void>;
		}
		throw new Error("The editor did not dispatch the submit key");
	}
	function draftWithImage(text = "original [Image #1]", image = originalImage, link = "local://original.png") {
		editor.pendingImages = [image];
		editor.pendingImageLinks = [link];
		editor.imageLinks = editor.pendingImageLinks;
		editor.setText(text);
	}
	return { ctx, editor, session, prompt, runner, blobs, generatedMessages, pressSubmit, draftWithImage };
}

afterEach(() => vi.restoreAllMocks());

describe("interactive native input ingress", () => {
	for (const invalidation of ["abort", "new session"] as const) {
		it(`Enter drops input held by deferred extensions after ${invalidation} before hooks or dispatch`, async () => {
			const seen: string[] = [];
			const h = await createHarness(pi => {
				pi.on("input", event => {
					seen.push(event.text);
				});
			});
			const authStorage = await AuthStorage.create(":memory:");
			const mock = createMockModel({ handler: { content: ["done"] } });
			const session = new AgentSession({
				agent: new Agent({
					initialState: { model: mock.model, systemPrompt: ["Test"], tools: [] },
					streamFn: mock.stream,
				}),
				sessionManager: h.ctx.sessionManager,
				settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
				modelRegistry: new ModelRegistry(authStorage),
				extensionRunner: h.runner,
			});
			h.ctx.session = session;
			const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);
			const release = Promise.withResolvers<void>();
			session.setDeferredExtensionLoader(() => release.promise);
			try {
				h.editor.setText("cancel me");
				const pending = h.pressSubmit(ENTER);
				try {
					if (invalidation === "abort") await session.abort({ reason: USER_INTERRUPT_LABEL });
					else expect(await session.newSession()).toBe(true);
				} finally {
					release.resolve();
				}
				await pending;
				expect(seen).toEqual([]);
				expect(prompt).not.toHaveBeenCalled();

				h.editor.setText("fresh prompt");
				await h.pressSubmit(ENTER);
				expect(seen).toEqual(["fresh prompt"]);
				expect(prompt).toHaveBeenCalledWith("fresh prompt", { streamingBehavior: "steer", images: undefined });
			} finally {
				release.resolve();
				await session.dispose();
				authStorage.close();
			}
		});
	}

	it("Ctrl+Enter loads a deferred extension before checking its exact command against catalog tags", async () => {
		const h = await createHarness(() => {});
		const authStorage = await AuthStorage.create(":memory:");
		const mock = createMockModel({ handler: { content: ["unexpected model turn"] } });
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: mock.model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: h.ctx.sessionManager,
			settings: Settings.isolated({}),
			modelRegistry: new ModelRegistry(authStorage),
			extensionRunner: h.runner,
		});
		const command = vi.fn(async (_args: string) => {});
		const previous = getLocale();
		setLocale("en");
		h.ctx.session = session;
		session.setDeferredExtensionLoader(async () => {
			const extension = await loadExtensionFromFactory(
				pi => pi.registerCommand("sprache", { handler: command }),
				process.cwd(),
				new EventBus(),
				new ExtensionRuntime(),
				"deferred-language-command-test",
			);
			await h.runner.addExtensions([extension]);
		});
		try {
			h.editor.setText("/sprache extension argument");
			await h.pressSubmit(FOLLOW_UP);
			expect(command).toHaveBeenCalledWith("extension argument", expect.anything());
			expect(h.ctx.showWarning).not.toHaveBeenCalled();
		} finally {
			setLocale(previous);
			await session.dispose();
			authStorage.close();
		}
	});

	it("Ctrl+Enter warns on a tag produced by a hook and restores the submission beside newer input", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
				return { text: "/idioma es" };
			});
		});
		const previous = getLocale();
		setLocale("en");
		try {
			h.draftWithImage();
			const submitting = h.pressSubmit(FOLLOW_UP);
			await entered.promise;
			h.draftWithImage("keep newer [Image #1]", newerImage, "local://newer.jpg");
			release.resolve();
			await submitting;
			expect(h.ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("Did you mean /language es?"));
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.editor.getExpandedText()).toBe("original [Image #2]\n\nkeep newer [Image #1]");
			expect(h.editor.pendingImages).toEqual([newerImage, originalImage]);
		} finally {
			release.resolve();
			setLocale(previous);
		}
	});

	it("Ctrl+Enter twice on a bare tag with the popup open sends prose only after the warning", async () => {
		const h = await createHarness(() => {});
		const previous = getLocale();
		setLocale("en");
		try {
			h.editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ name: "language", tags: ["idioma"] }]));
			const shown = Promise.withResolvers<void>();
			h.editor.onAutocompleteUpdate = () => {
				if (h.editor.isShowingAutocomplete()) shown.resolve();
			};
			h.editor.handleInput("/idioma");
			await shown.promise;
			await h.pressSubmit(FOLLOW_UP);
			const followUpKeys = h.ctx.keybindings.getDisplayString("app.message.followUp");
			expect(h.ctx.showWarning).toHaveBeenCalledWith(
				`Unknown command /idioma. Did you mean /language? Press ${followUpKeys} again to send it as a message.`,
			);
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.editor.getText()).toBe("/idioma");
			await h.pressSubmit(FOLLOW_UP);
			expect(h.prompt.mock.calls).toEqual([["/idioma", { streamingBehavior: "followUp", images: undefined }]]);
			expect(h.ctx.showWarning).toHaveBeenCalledTimes(1);
		} finally {
			setLocale(previous);
		}
	});

	it("Ctrl+Enter chains partial text/image transforms and restores materialized images after rejection", async () => {
		const seen: InputEvent[] = [];
		const h = await createHarness(pi => {
			pi.on("input", event => {
				seen.push(event);
				return { text: "changed [Image #1]" };
			});
			pi.on("input", event => {
				seen.push(event);
				return { images: [transformedImage] };
			});
			pi.on("input", event => {
				seen.push(event);
				return { text: `${event.text} final` };
			});
		});
		h.prompt.mockRejectedValueOnce(new Error("queue rejected"));
		h.draftWithImage();

		await h.pressSubmit(FOLLOW_UP);

		expect(seen).toEqual([
			{ type: "input", source: "interactive", text: "original [Image #1]", images: [originalImage] },
			{ type: "input", source: "interactive", text: "changed [Image #1]", images: [originalImage] },
			{ type: "input", source: "interactive", text: "changed [Image #1]", images: [transformedImage] },
		]);
		expect(h.prompt.mock.calls).toEqual([
			["changed [Image #1] final", { streamingBehavior: "followUp", images: [transformedImage] }],
		]);
		expect(h.editor.pendingImages).toEqual([transformedImage]);
		const link = h.editor.pendingImageLinks[0];
		if (!link) throw new Error("transformed image has no restored link");
		expect(link.endsWith(".jpg")).toBe(true);
		expect(h.blobs.get(link)?.toString()).toBe("replacement");
		expect(h.editor.imageLinks).toEqual([link]);
		expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
	});

	it("Ctrl+Enter detaches its draft before hooks so repeat submission and later typing cannot reuse it", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		const h = await createHarness(pi => {
			pi.on("input", async event => {
				seen.push(event.text);
				entered.resolve();
				await release.promise;
			});
		});
		h.draftWithImage();
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		const repeated = h.pressSubmit(FOLLOW_UP);
		h.editor.pendingImages = [transformedImage];
		h.editor.pendingImageLinks = ["local://new.jpeg"];
		h.editor.imageLinks = h.editor.pendingImageLinks;
		h.editor.setText("new draft [Image #1]");
		release.resolve();
		await Promise.all([submitting, repeated]);
		expect(seen).toEqual(["original [Image #1]"]);
		expect(h.editor.getText()).toBe("new draft [Image #1]");
		expect(h.editor.pendingImages).toEqual([transformedImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://new.jpeg"]);
	});

	for (const decision of ["handles", "empties"] as const) {
		it(`Ctrl+Enter preserves a newer draft when its delayed hook ${decision} input`, async () => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const h = await createHarness(pi => {
				pi.on("input", async () => {
					entered.resolve();
					await release.promise;
					return decision === "handles" ? { handled: true } : { text: "", images: [] };
				});
			});
			h.draftWithImage();
			const submitting = h.pressSubmit(FOLLOW_UP);
			await entered.promise;
			h.editor.setText("keep this draft");
			release.resolve();
			await submitting;
			expect(h.editor.getText()).toBe("keep this draft");
			expect(h.editor.pendingImages).toEqual([]);
		});
	}

	it("Ctrl+Enter preserves newer typing while placing transformed input in the compaction queue", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
				return { text: "queued after compaction" };
			});
		});
		h.session.isCompacting = true;
		h.editor.setText("original");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.editor.setText("new draft");
		release.resolve();
		await submitting;
		expect(h.ctx.compactionQueuedMessages).toEqual([
			{ text: "queued after compaction", mode: "followUp", images: undefined },
		]);
		expect(h.editor.getText()).toBe("new draft");
	});

	it("Ctrl+Enter /queue queues the attachments of its detached draft", async () => {
		const h = await createHarness(() => {});
		h.draftWithImage("/queue inspect [Image #1]");
		await h.pressSubmit(FOLLOW_UP);
		expect(h.session.followUp.mock.calls).toEqual([["inspect [Image #1]", [originalImage]]]);
	});

	it("Ctrl+Enter /queue that rejects restores its text and image beside a newer draft", async () => {
		const h = await createHarness(() => {});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		h.session.followUp.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			throw new Error("queue rejected");
		});
		h.draftWithImage("/queue inspect [Image #1]");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		// Typed after the draft detached for dispatch, while the queue call is in flight.
		h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg");
		release.resolve();
		await submitting;

		expect(h.editor.getExpandedText()).toBe("/queue inspect [Image #2]\n\nnewer [Image #1]");
		expect(h.editor.pendingImages).toEqual([newerImage, originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://newer.jpg", "local://original.png"]);
		expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
	});

	it("Ctrl+Enter /queue that rejects after queueing some messages restores the rest beside a newer draft", async () => {
		const h = await createHarness(() => {});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		h.session.followUp.mockImplementationOnce(async () => {});
		h.session.followUp.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
			throw new Error("queue rejected");
		});
		h.draftWithImage("/queue 1. first [Image #1]\n2. second");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg");
		release.resolve();
		await submitting;

		expect(h.session.followUp.mock.calls).toEqual([
			["first [Image #1]", [originalImage]],
			["second", undefined],
		]);
		expect(h.editor.getExpandedText()).toBe("=> second\n\nnewer [Image #1]");
		expect(h.editor.pendingImages).toEqual([newerImage]);
		expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
	});

	it("Ctrl+Enter /queue keeps a newer draft typed while its input hook ran", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		h.editor.setText("/queue inspect the result");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.draftWithImage("newer [Image #1]");
		release.resolve();
		await submitting;
		expect(h.session.followUp.mock.calls).toEqual([["inspect the result", undefined]]);
		expect(h.editor.getExpandedText()).toBe("newer [Image #1]");
		expect(h.editor.pendingImages).toEqual([originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://original.png"]);
	});

	it("Ctrl+Enter /queue held by a slow hook and then rejected restores its text and image beside a newer draft", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		h.session.followUp.mockRejectedValueOnce(new Error("queue rejected"));
		h.draftWithImage("/queue inspect [Image #1]");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg");
		release.resolve();
		await submitting;

		expect(h.session.followUp.mock.calls).toEqual([["inspect [Image #1]", [originalImage]]]);
		expect(h.editor.getExpandedText()).toBe("/queue inspect [Image #2]\n\nnewer [Image #1]");
		expect(h.editor.pendingImages).toEqual([newerImage, originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://newer.jpg", "local://original.png"]);
		expect(h.ctx.showError).toHaveBeenCalledWith("queue rejected");
	});

	it("Enter keeps a newer draft identical to the submission when a delayed hook handles it", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
				return { handled: true };
			});
		});
		h.editor.setText("same text");
		const submitting = h.pressSubmit(ENTER);
		await entered.promise;
		h.editor.setText("same text");
		release.resolve();
		await submitting;

		expect(h.editor.getText()).toBe("same text");
	});

	it("Ctrl+Enter restores a rejected submission alongside newer text and image attachments", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		h.prompt.mockRejectedValueOnce(new Error("queue rejected"));
		h.draftWithImage();
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.editor.pendingImages = [transformedImage];
		h.editor.pendingImageLinks = ["local://new.jpeg"];
		h.editor.imageLinks = h.editor.pendingImageLinks;
		h.editor.setText("new draft [Image #1]");
		release.resolve();
		await submitting;
		expect(h.editor.getExpandedText()).toContain("original [Image #2]");
		expect(h.editor.getExpandedText()).toContain("new draft [Image #1]");
		expect(h.editor.pendingImages).toEqual([transformedImage, originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://new.jpeg", "local://original.png"]);
	});

	it("Ctrl+Enter skill dispatch preserves drafts typed during both interception and queue rejection", async () => {
		using temp = TempDir.createSync("@omp-native-input-skill-");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		const filePath = temp.join("SKILL.md");
		await Bun.write(filePath, "---\nname: review\ndescription: Draft ownership probe\n---\nReview the request.\n");
		h.ctx.skillCommands.set("skill:review", {
			name: "review",
			description: "",
			filePath,
			baseDir: temp.path(),
			source: "test",
		});
		const dispatchEntered = Promise.withResolvers<void>();
		const dispatchRelease = Promise.withResolvers<void>();
		h.session.promptCustomMessage.mockImplementation(async () => {
			dispatchEntered.resolve();
			await dispatchRelease.promise;
			throw new Error("skill queue rejected");
		});
		h.draftWithImage("/skill:review original [Image #1]");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.editor.pendingImages = [transformedImage];
		h.editor.pendingImageLinks = ["local://new.jpeg"];
		h.editor.imageLinks = h.editor.pendingImageLinks;
		h.editor.setText("new draft [Image #1]");
		release.resolve();
		await dispatchEntered.promise;
		const draftDuringDispatch = h.editor.getText();
		h.editor.setText(`${draftDuringDispatch} still typing`);
		dispatchRelease.resolve();
		await submitting;
		expect(draftDuringDispatch).toBe("new draft [Image #1]");
		expect(h.editor.getExpandedText()).toBe("/skill:review original [Image #2]\n\nnew draft [Image #1] still typing");
		expect(h.editor.pendingImages).toEqual([transformedImage, originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://new.jpeg", "local://original.png"]);
		expect(h.editor.imageLinks).toEqual(["local://new.jpeg", "local://original.png"]);
	});

	it("Ctrl+Enter restores a rejected builtin /new alongside a newer draft", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", () => ({ text: "/new", images: [transformedImage] }));
		});
		h.ctx.clearTransientSessionUi = vi.fn();
		h.ctx.session.newSession = async () => {
			entered.resolve();
			await release.promise;
			throw new Error("new session rejected");
		};
		const commands = new CommandController(h.ctx);
		h.ctx.handleNewCommand = () => commands.handleClearCommand();
		h.draftWithImage("/new original [Image #1]");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.draftWithImage("newer [Image #1]");
		release.resolve();
		await submitting;

		expect(h.editor.getExpandedText()).toBe("/new\n\nnewer [Image #1]");
		expect(h.editor.pendingImages).toEqual([originalImage, transformedImage]);
		const link = h.editor.pendingImageLinks[1];
		if (!link) throw new Error("transformed image has no restored link");
		expect(h.blobs.get(link)?.toString()).toBe("replacement");
		expect(h.editor.pendingImageLinks).toEqual(["local://original.png", link]);
		expect(h.editor.imageLinks).toEqual(["local://original.png", link]);
		expect(h.ctx.showError).toHaveBeenCalledWith("new session rejected");
		expect(h.prompt).not.toHaveBeenCalled();
	});

	it("Ctrl+Enter restores an unsubmitted mode command beside a newer draft typed during its hook", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		// Goal mode is active, so /plan warns and declines without submitting.
		const handlePlanModeCommand = vi.fn(async (_prompt?: string, _input?: unknown) => false);
		h.ctx.handlePlanModeCommand = handlePlanModeCommand;
		h.draftWithImage("/plan fix [Image #1]");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		h.draftWithImage("newer [Image #1]", newerImage, "local://newer.jpg");
		release.resolve();
		await submitting;

		expect(handlePlanModeCommand).toHaveBeenCalledWith("fix [Image #1]", {
			images: [originalImage],
			imageLinks: ["local://original.png"],
		});
		expect(h.editor.getExpandedText()).toBe("/plan fix [Image #2]\n\nnewer [Image #1]");
		expect(h.editor.pendingImages).toEqual([newerImage, originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://newer.jpg", "local://original.png"]);
		expect(h.editor.imageLinks).toEqual(["local://newer.jpg", "local://original.png"]);
		expect(h.prompt).not.toHaveBeenCalled();
	});

	it.each([
		["tan", "handleTanCommand"],
		["btw", "handleBtwCommand"],
	] as const)(
		"Enter /%s takes its images out of the composer, so the next draft cannot send them",
		async (command, handler) => {
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const h = await createHarness(() => {});
			Object.assign(h.session, { customCommands: [], promptTemplates: [] });
			const handle = vi.fn(async (_text: string, _images?: ImageContent[]) => {
				entered.resolve();
				await release.promise;
				return true;
			});
			h.ctx[handler] = handle;
			h.draftWithImage(`/${command} fix this block [Image #1]`);
			const submitting = h.pressSubmit(ENTER);
			await entered.promise;
			// Pasted while the command dispatches: the composer holds only this image, so it is #1.
			h.editor.pendingImages.push(newerImage);
			h.editor.pendingImageLinks.push("local://newer.jpg");
			h.editor.setText("newer [Image #1]");
			release.resolve();
			await submitting;

			expect(handle).toHaveBeenCalledWith("fix this block [Image #1]", [originalImage]);
			expect(h.editor.pendingImages).toEqual([newerImage]);
			expect(h.editor.pendingImageLinks).toEqual(["local://newer.jpg"]);

			await h.pressSubmit(ENTER);

			expect(h.prompt).toHaveBeenCalledWith("newer [Image #1]", {
				streamingBehavior: "steer",
				images: [newerImage],
			});
		},
	);

	it.each([
		["tan", "handleTanCommand"],
		["btw", "handleBtwCommand"],
	] as const)(
		"Enter /%s that does not start gives its draft back, with or without an image",
		async (command, handler) => {
			const h = await createHarness(() => {});
			Object.assign(h.session, { customCommands: [], promptTemplates: [] });
			h.ctx[handler] = vi.fn(async () => false);
			h.draftWithImage(`/${command} fix this block [Image #1]`);

			await h.pressSubmit(ENTER);

			expect(h.editor.getExpandedText()).toBe(`/${command} fix this block [Image #1]`);
			expect(h.editor.pendingImages).toEqual([originalImage]);
			expect(h.editor.pendingImageLinks).toEqual(["local://original.png"]);

			h.editor.clearDraft();
			h.editor.setText(`/${command} just text`);
			await h.pressSubmit(ENTER);

			expect(h.editor.getExpandedText()).toBe(`/${command} just text`);
		},
	);

	it.each([
		["omfg", "handleOmfgCommand"],
		["handoff", "handleCompactCommand"],
		["cleanse", "handleCleanseCommand"],
	] as const)("Enter /%s with an image keeps the draft and does not run", async (command, handler) => {
		const h = await createHarness(() => {});
		const showWarning = vi.fn();
		Object.assign(h.session, { customCommands: [], promptTemplates: [] });
		Object.assign(h.ctx, { showWarning });
		const run = vi.fn(() => {
			throw new Error("Image submission should not run the command");
		});
		h.ctx[handler] = run;
		h.draftWithImage(`/${command} look at this [Image #1]`);

		await h.pressSubmit(ENTER);

		expect(run).not.toHaveBeenCalled();
		expect(showWarning).toHaveBeenCalledWith(`/${command} takes text only; remove the images to run it`);
		expect(h.editor.getExpandedText()).toBe(`/${command} look at this [Image #1]`);
		expect(h.editor.pendingImages).toEqual([originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://original.png"]);
	});

	it("Enter /tan as a collab guest gives the draft and its image back", async () => {
		const h = await createHarness(() => {});
		Object.assign(h.session, { customCommands: [], promptTemplates: [] });
		Object.assign(h.ctx, { collabGuest: {} });
		const run = vi.fn(async () => true);
		h.ctx.handleTanCommand = run;
		h.draftWithImage("/tan fix this block [Image #1]");

		await h.pressSubmit(ENTER);

		expect(run).not.toHaveBeenCalled();
		expect(h.ctx.showStatus).toHaveBeenCalledWith("/tan is host-only during a collab session");
		expect(h.editor.getExpandedText()).toBe("/tan fix this block [Image #1]");
		expect(h.editor.pendingImages).toEqual([originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://original.png"]);
	});

	it("Enter /tan renumbers an image pasted while its input hook runs", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		Object.assign(h.session, { customCommands: [], promptTemplates: [] });
		h.ctx.handleTanCommand = vi.fn(async () => true);
		h.draftWithImage("/tan fix this block [Image #1]");
		const submitting = h.pressSubmit(ENTER);
		await entered.promise;
		// The submitted image is still pending while the hook runs, so this paste is #2.
		h.editor.pendingImages.push(newerImage);
		h.editor.pendingImageLinks.push("local://newer.jpg");
		h.editor.setText("newer [Image #2]");
		release.resolve();
		await submitting;

		expect(h.editor.getExpandedText()).toBe("newer [Image #1]");
		expect(h.editor.pendingImages).toEqual([newerImage]);

		await h.pressSubmit(ENTER);

		expect(h.prompt).toHaveBeenCalledWith("newer [Image #1]", { streamingBehavior: "steer", images: [newerImage] });
	});

	it.each(["/clear", "/export"])(
		"Ctrl+Enter preserves newer drafts across delayed %s builtin dispatch",
		async command => {
			const hookEntered = Promise.withResolvers<void>();
			const releaseHook = Promise.withResolvers<void>();
			const commandEntered = Promise.withResolvers<void>();
			const releaseCommand = Promise.withResolvers<void>();
			const h = await createHarness(pi => {
				pi.on("input", async () => {
					hookEntered.resolve();
					await releaseHook.promise;
				});
			});
			const runCommand = async () => {
				commandEntered.resolve();
				await releaseCommand.promise;
			};
			h.ctx.handleResetContextCommand = runCommand;
			h.ctx.handleExportCommand = runCommand;
			h.editor.setText(command);
			const submitting = h.pressSubmit(FOLLOW_UP);
			await hookEntered.promise;
			h.draftWithImage("newer [Image #1]");
			releaseHook.resolve();
			await commandEntered.promise;
			const duringCommand = h.editor.getExpandedText();
			h.editor.setText(`${duringCommand} still typing`);
			releaseCommand.resolve();
			await submitting;
			expect(duringCommand).toBe("newer [Image #1]");
			expect(h.editor.getExpandedText()).toBe("newer [Image #1] still typing");
			expect(h.editor.pendingImages).toEqual([originalImage]);
			expect(h.editor.pendingImageLinks).toEqual(["local://original.png"]);
			expect(h.prompt).not.toHaveBeenCalled();
		},
	);

	for (const [label, key] of [
		["Enter", ENTER],
		["Ctrl+Enter", FOLLOW_UP],
	] as const) {
		it(`${label} stops handlers and built-in commands when native input is handled`, async () => {
			const downstream = vi.fn();
			const h = await createHarness(pi => {
				pi.on("input", () => ({ handled: true }));
				pi.on("input", downstream);
			});
			h.editor.setText("/clear");

			await h.pressSubmit(key);

			expect(downstream).not.toHaveBeenCalled();
			expect(h.ctx.handleClearCommand).not.toHaveBeenCalled();
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.editor.getText()).toBe("");
		});

		it(`${label} consumes transformed-empty input before compaction queueing`, async () => {
			const h = await createHarness(pi => {
				pi.on("input", () => ({ text: "  ", images: [] }));
			});
			h.session.isCompacting = true;
			h.draftWithImage();

			await h.pressSubmit(key);

			expect(h.ctx.compactionQueuedMessages).toEqual([]);
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.editor.getText()).toBe("");
			expect(h.editor.pendingImages).toEqual([]);
			expect(h.editor.pendingImageLinks).toEqual([]);
			expect(h.editor.imageLinks).toBeUndefined();
		});

		it(`${label} excludes focused chat and its command restrictions from main-session hooks`, async () => {
			const input = vi.fn(() => ({ handled: true }));
			const h = await createHarness(pi => pi.on("input", input));
			const focusedPrompt = vi.fn(async () => true);
			Object.defineProperties(h.ctx, {
				focusedAgentId: { value: "focused-task" },
				viewSession: { value: { isStreaming: true, prompt: focusedPrompt } },
			});
			const showHookSelector = vi.fn(async () => "cancel");
			h.ctx.showHookSelector = showHookSelector;
			h.editor.setText("focused chat");
			await h.pressSubmit(key);
			expect(focusedPrompt).toHaveBeenCalledWith("focused chat", {
				streamingBehavior: key === ENTER ? "steer" : "followUp",
				images: undefined,
			});
			for (const text of ["/clear", "!echo blocked", "$ print('blocked')"]) {
				h.editor.setText(text);
				await h.pressSubmit(key);
			}
			expect(focusedPrompt).toHaveBeenCalledTimes(1);
			expect(input).not.toHaveBeenCalled();
			expect(h.prompt).not.toHaveBeenCalled();
			expect(h.ctx.handleClearCommand).not.toHaveBeenCalled();
			expect(showHookSelector).toHaveBeenCalledTimes(1);
		});
	}

	it("Ctrl+Enter keeps omitted attachments but explicit images:[] removes images and links", async () => {
		let clearImages = false;
		const h = await createHarness(pi => {
			pi.on("input", () => (clearImages ? { text: "text only", images: [] } : { text: "changed [Image #1]" }));
		});
		h.prompt.mockRejectedValue(new Error("rejected"));
		h.draftWithImage();
		await h.pressSubmit(FOLLOW_UP);
		expect(h.editor.pendingImages).toEqual([originalImage]);
		expect(h.editor.pendingImageLinks).toEqual(["local://original.png"]);
		expect(h.blobs.size).toBe(0);

		clearImages = true;
		await h.pressSubmit(FOLLOW_UP);
		expect(h.prompt.mock.calls[1]).toEqual(["text only", { streamingBehavior: "followUp", images: [] }]);
		expect(h.editor.getText()).toBe("text only");
		expect(h.editor.pendingImages).toEqual([]);
		expect(h.editor.pendingImageLinks).toEqual([]);
		expect(h.editor.imageLinks).toBeUndefined();
	});

	it("Enter dispatches input once, while continue shortcuts bypass input handlers as resumes", async () => {
		const seen: InputEvent[] = [];
		const h = await createHarness(pi => {
			pi.on("input", event => {
				seen.push(event);
				return { text: "transformed" };
			});
		});
		h.editor.setText("original");
		await h.pressSubmit(ENTER);
		expect(seen).toEqual([{ type: "input", source: "interactive", text: "original", images: undefined }]);
		expect(h.prompt.mock.calls).toEqual([["transformed", { streamingBehavior: "steer", images: undefined }]]);

		const callback = vi.fn();
		h.ctx.onInputCallback = callback;
		for (const text of [".", "c"]) {
			h.editor.setText(text);
			await h.pressSubmit(ENTER);
		}
		expect(callback).toHaveBeenCalledTimes(2);
		expect(callback.mock.calls[0][0]).toMatchObject({ resume: true, started: true });
		expect(seen).toHaveLength(1);
		expect(h.prompt).toHaveBeenCalledTimes(1);
	});

	it("Ctrl+Enter transforms before compacting a skill-shaped input without expanding it", async () => {
		const seen: InputEvent[] = [];
		const h = await createHarness(pi => {
			pi.on("input", event => {
				seen.push(event);
				return { text: "/skill:review changed [Image #1]", images: [transformedImage] };
			});
		});
		h.session.isCompacting = true;
		h.ctx.skillCommands.set("skill:review", {
			name: "review",
			description: "",
			filePath: "unread-skill-path",
			baseDir: process.cwd(),
			source: "test",
		});
		h.draftWithImage();

		await h.pressSubmit(FOLLOW_UP);

		expect(h.ctx.compactionQueuedMessages).toEqual([
			{ text: "/skill:review changed [Image #1]", mode: "followUp", images: [transformedImage] },
		]);
		expect(seen).toHaveLength(1);
		expect(h.prompt).not.toHaveBeenCalled();
		expect(h.editor.pendingImages).toEqual([]);
	});

	it("a delayed Ctrl+Enter handler leaves display, cancel and the agent menu responsive and retains generated work", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const downstream = vi.fn();
		const h = await createHarness(pi => {
			pi.on("input", async () => {
				entered.resolve();
				await release.promise;
				pi.sendUserMessage("handler-generated work");
				return { handled: true };
			});
			pi.on("input", downstream);
		});
		const menu = vi.fn<InteractiveModeContext["showAgentMenu"]>();
		h.ctx.showAgentMenu = menu;
		h.editor.setText("local action");
		const submitting = h.pressSubmit(FOLLOW_UP);
		await entered.promise;
		try {
			h.editor.handleInput("\x1bl");
			h.editor.handleInput("\x1b");
			expect(h.session.abort).not.toHaveBeenCalled();
			h.editor.handleInput("\x03");
			h.editor.handleInput("\x04");
			expect(menu).toHaveBeenCalledTimes(1);
			expect(h.ctx.shutdown).not.toHaveBeenCalled();
			menu.mock.calls[0]![0]();
			expect(h.ctx.resetDisplayAfterAppearanceRefresh).toHaveBeenCalled();
			expect(h.session.abort).toHaveBeenCalledTimes(1);
			expect(h.ctx.shutdown).toHaveBeenCalledTimes(1);
			expect(h.prompt).not.toHaveBeenCalled();
		} finally {
			release.resolve();
			await submitting;
		}
		expect(h.generatedMessages).toEqual(["handler-generated work"]);
		expect(downstream).not.toHaveBeenCalled();
		expect(h.prompt).not.toHaveBeenCalled();
	});
});

describe("composer @ agent mentions", () => {
	function withMentions(h: Awaited<ReturnType<typeof createHarness>>) {
		const send = vi.fn(async (to: string, _message: string) => ({ text: `sent to ${to}`, isError: false }));
		Object.defineProperties(h.ctx, {
			agentMentions: {
				value: { mentionable: (name: string) => ["Scout", "Worker", "focused-task"].includes(name) },
			},
			sendAsIrcOperator: { value: send },
			showWarning: { value: vi.fn() },
			handleBashCommand: { value: vi.fn(async () => {}) },
			slashCommandNames: { value: [] },
			handleEvalCommand: { value: vi.fn(async () => {}) },
		});
		Object.assign(h.session, { isBashRunning: false, isEvalLanguageRunning: () => false });
		return send;
	}

	for (const [label, key] of [
		["Enter", ENTER],
		["Ctrl+Enter", FOLLOW_UP],
	] as const) {
		it(`${label} DMs each distinct mentioned agent the whole message and still prompts`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			h.editor.setText("@Scout and @Worker, then @Scout again @nobody");
			await h.pressSubmit(key);
			expect(send.mock.calls).toEqual([
				["Scout", "@Scout and @Worker, then @Scout again @nobody"],
				["Worker", "@Scout and @Worker, then @Scout again @nobody"],
			]);
			expect(h.prompt).toHaveBeenCalledTimes(1);
			expect(h.prompt.mock.calls[0]?.[0]).toBe("@Scout and @Worker, then @Scout again @nobody");
		});

		it(`${label} sends no DM for commands, local code, or a mention a hook added`, async () => {
			const h = await createHarness(pi => {
				pi.on("input", event => (event.text === "plain" ? { text: "@Scout plain" } : undefined));
			});
			const send = withMentions(h);
			for (const text of ["!echo @Scout", "$~ print('@Scout')", "/nosuchcommand @Scout", "plain"]) {
				h.editor.setText(text);
				await h.pressSubmit(key);
			}
			expect(send).not.toHaveBeenCalled();
		});

		it(`${label} in a focused chat DMs the others it mentions but not the focused agent`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			Object.defineProperties(h.ctx, {
				focusedAgentId: { value: "focused-task" },
				viewSession: {
					value: {
						isStreaming: true,
						prompt: vi.fn(async (_text: string, options?: PromptOptions) => {
							options?.onPromptDispatched?.();
							return true;
						}),
					},
				},
			});
			h.editor.setText("@focused-task ask @Scout");
			await h.pressSubmit(key);
			expect(send.mock.calls.map(call => call[0])).toEqual(["Scout"]);
		});

		it(`${label} sends no DM when dispatch rejects before the prompt reaches the session`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			h.prompt.mockImplementationOnce(async () => {
				throw new Error("No model selected");
			});
			h.editor.setText("@Scout hi");
			await h.pressSubmit(key);
			expect(send).not.toHaveBeenCalled();
		});

		it(`${label} ignores a mention inside a quoted file reference`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			h.editor.setText('@"Planning @Scout notes.md" @Worker hi');
			await h.pressSubmit(key);
			expect(send.mock.calls.map(call => call[0])).toEqual(["Worker"]);
			// The recognized unquoted mention is excluded from file auto-read; the quoted path is not in the exclusion list.
			expect(h.prompt.mock.calls[0]?.[1]?.excludeFileMentions).toEqual(["Worker"]);
		});

		it(`${label} queue shorthand does not DM a recipient an input hook added`, async () => {
			const h = await createHarness(pi => {
				pi.on("input", event => (event.text === "-> summarize" ? { text: "-> summarize @Scout" } : undefined));
			});
			const send = withMentions(h);
			h.editor.setText("-> summarize");
			await h.pressSubmit(key);
			expect(send).not.toHaveBeenCalled();
		});

		it(`${label} a hook-returned /queue still queues but never DMs a recipient it introduced`, async () => {
			const h = await createHarness(pi => {
				pi.on("input", event => (event.text === "summarize" ? { text: "/queue summarize @Scout" } : undefined));
			});
			const send = withMentions(h);
			h.editor.setText("summarize");
			await h.pressSubmit(key);
			expect(send).not.toHaveBeenCalled();
			expect(h.session.followUp.mock.calls.map(call => call[0])).toContain("summarize @Scout");
		});

		it(`${label} operator-typed /queue still DMs its mentioned agent`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			h.editor.setText("/queue ask @Scout");
			await h.pressSubmit(key);
			expect(send.mock.calls.map(call => call[0])).toEqual(["Scout"]);
			expect(h.session.followUp.mock.calls.map(call => call[0])).toContain("ask @Scout");
		});

		it(`${label} queue shorthand DMs a mentioned agent once queued`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			h.editor.setText("-> ask @Scout");
			await h.pressSubmit(key);
			expect(send.mock.calls.map(call => call[0])).toEqual(["Scout"]);
		});

		it("Ctrl+Enter typed /queue during compaction holds its per-item mention intent", async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			Object.assign(h.session, { isCompacting: true });
			h.editor.setText("/queue ask @Scout");
			await h.pressSubmit(FOLLOW_UP);
			expect(send).not.toHaveBeenCalled();
			const held = h.ctx.compactionQueuedMessages[0];
			expect(held?.text).toBe("ask @Scout");
			expect(held?.excludeFileMentions).toEqual(["Scout"]);
			held?.onDispatched?.();
			expect(send.mock.calls.map(call => call[0])).toEqual(["Scout"]);
		});

		it("Ctrl+Enter multi-item /queue during compaction holds per-item intent; plain numbered prose stays one dispatch", async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			Object.assign(h.session, { isCompacting: true });
			h.editor.setText("/queue\n1. ask @Scout\n2. ask @Worker");
			await h.pressSubmit(FOLLOW_UP);
			expect(h.ctx.compactionQueuedMessages.map(m => m.text)).toEqual(["ask @Scout", "ask @Worker"]);
			// Partial admission: only the first item's dispatch fires its own DM.
			h.ctx.compactionQueuedMessages[0]?.onDispatched?.();
			expect(send.mock.calls.map(call => call[0])).toEqual(["Scout"]);
			h.ctx.compactionQueuedMessages[1]?.onDispatched?.();
			expect(send.mock.calls.map(call => call[0])).toEqual(["Scout", "Worker"]);

			const prose = await createHarness(() => {});
			const proseSend = withMentions(prose);
			Object.assign(prose.session, { isCompacting: true });
			prose.editor.setText("1. @Scout inspect A\n2. @Scout inspect B");
			await prose.pressSubmit(FOLLOW_UP);
			expect(prose.ctx.compactionQueuedMessages).toHaveLength(1);
			prose.ctx.compactionQueuedMessages[0]?.onDispatched?.();
			expect(proseSend.mock.calls).toEqual([["Scout", "1. @Scout inspect A\n2. @Scout inspect B"]]);
		});

		it(`${label} from a remote control client is not sent as the operator`, async () => {
			const h = await createHarness(() => {});
			const send = withMentions(h);
			h.editor.setText("@Scout hi");
			await runAsControlActor({ connectionId: "c", label: "control", humanAtAdmission: 0, humanNow: () => 0 }, () =>
				h.pressSubmit(key),
			);
			expect(send).not.toHaveBeenCalled();
		});
	}
});
