/**
 * Large-paste menu: a marker-sized paste into the composer routes through
 * `InputController.handleLargePaste`; once it reaches the configured `paste.largeMenuThreshold`
 * line count the menu offers to attach the text as an `<attachment>` block, save it to a
 * `local://` file, or paste it inline. Below the threshold (or when disabled) the paste is staged
 * as a text-attachment chip.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";
import { createInputHarness } from "./helpers/input-harness";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { key, sendKey } from "./ui/composer/harness";

function createContext(options?: { threshold?: number; choice?: string; artifactsDir?: string }) {
	const composer = new Composer();
	const insertTextAttachment = vi.spyOn(composer, "insertTextAttachment");
	const insertText = vi.spyOn(composer, "insertText");
	const showStatus = vi.fn();
	const showError = vi.fn();
	const showHookSelector = vi.fn(async (_title: string, _options: unknown, _dialog?: unknown) => options?.choice);
	const input = createInputHarness();
	const ctx = {
		composer,
		...input.context,
		keybindings: KeybindingsManager.inMemory(),
		replMode: { active: false },
		sidePanel: { docked: false, fullscreenActive: false },
		settings: Settings.isolated({ "paste.largeMenuThreshold": options?.threshold ?? 100 }),
		sessionManager: {
			getCwd: () => process.cwd(),
			getArtifactsDir: () => options?.artifactsDir ?? null,
			getSessionId: () => "test-session",
		} as unknown as InteractiveModeContext["sessionManager"],
		showHookSelector: showHookSelector as unknown as InteractiveModeContext["showHookSelector"],
		showStatus,
		showError,
	} as unknown as InteractiveModeContext;
	const controller = new InputController(ctx);
	return {
		ctx,
		input,
		composer,
		controller,
		spies: { insertTextAttachment, insertText, showStatus, showError, showHookSelector },
	};
}

/** Install the controller's input hooks with the composer focused. */
function wireInput(ctx: InteractiveModeContext, controller: InputController, composer: Composer): void {
	Object.assign(ctx, {
		shell: { focused: () => composer.field, host: undefined, overlays: { open: () => false } },
		keybindings: KeybindingsManager.inMemory(),
		session: { extensionRunner: undefined, prewarmModelConnection: () => {} },
		dictationSpaceHold: () => undefined,
		noteLiveComposerActivity: vi.fn(),
		syncIdleMaintenanceView: () => {},
		updateEditorBorderColor: () => {},
	});
	controller.setupKeyHandlers();
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("InputController.handleLargePaste gate", () => {
	it("declines and skips the menu below the threshold", () => {
		const { controller, spies } = createContext({ threshold: 100 });
		const menu = vi.spyOn(controller, "presentLargePasteMenu").mockResolvedValue();

		expect(controller.handleLargePaste("x", 50)).toBe(true);
		expect(menu).not.toHaveBeenCalled();
		expect(spies.insertTextAttachment).toHaveBeenCalledWith("x");
	});

	it("declines when disabled (threshold 0), even for a huge paste", () => {
		const { controller, spies } = createContext({ threshold: 0 });
		const menu = vi.spyOn(controller, "presentLargePasteMenu").mockResolvedValue();

		expect(controller.handleLargePaste("x", 5000)).toBe(true);
		expect(menu).not.toHaveBeenCalled();
		expect(spies.insertTextAttachment).toHaveBeenCalledWith("x");
	});

	it("intercepts and presents the menu at the threshold", () => {
		const { controller, spies } = createContext({ threshold: 100 });
		const menu = vi.spyOn(controller, "presentLargePasteMenu").mockResolvedValue();

		expect(controller.handleLargePaste("payload", 100)).toBe(true);
		expect(menu).toHaveBeenCalledWith("payload", 100);
		expect(spies.insertTextAttachment).not.toHaveBeenCalled();
	});

	it("routes a threshold-sized paste into the composer through the menu once its read is in", async () => {
		const { ctx, input, controller, composer, spies } = createContext({ threshold: 100 });
		const menu = vi.spyOn(controller, "presentLargePasteMenu").mockResolvedValue();
		wireInput(ctx, controller, composer);
		const payload = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");

		expect(input.paste(ctx, payload)).toBe("intercepted");
		expect(menu).not.toHaveBeenCalled();
		await Promise.resolve();

		expect(menu).toHaveBeenCalledWith(payload, 100);
		expect(spies.insertTextAttachment).not.toHaveBeenCalled();
		expect(composer.text()).toBe("");
	});

	// The submit key shares the paste's terminal read (automation, batched
	// reads). Opening the menu would leave the composer idle with the Enter
	// consumed by the menu, so the paste is staged synchronously and the queued
	// Enter submits it — under both keyboard encodings of Enter.
	for (const [label, enter] of [
		["legacy \\r", "\r"],
		["kitty CSI-u", "\x1b[13u"],
	] as const) {
		it(`stages and submits a threshold-sized paste when Enter (${label}) shares the burst`, async () => {
			const { ctx, input, controller, composer, spies } = createContext({ threshold: 100 });
			wireInput(ctx, controller, composer);
			const submitted = vi.fn();
			composer.onSubmit = submitted;
			const payload = Array.from({ length: 100 }, (_, i) => String(i)).join("\n");
			for (const event of decodeInput("\x1b[200~" + payload + "\x1b[201~" + enter, { kitty: true })) input.dispatch(ctx, event);
			await Promise.resolve();
			expect(spies.showHookSelector).not.toHaveBeenCalled();
			expect(submitted.mock.calls.map(call => call[0].trimEnd())).toEqual([payload]);
		});
	}

	it("still presents the menu when a non-submit key shares the burst", async () => {
		const { ctx, input, controller, composer, spies } = createContext({ threshold: 12 });
		wireInput(ctx, controller, composer);
		const submitted = vi.fn();
		composer.onSubmit = submitted;
		const payload = Array.from({ length: 15 }, (_, i) => String(i)).join("\n");
		for (const event of decodeInput("\x1b[200~" + payload + "\x1b[201~x")) {
			if (input.dispatch(ctx, event) === "unhandled" && event.type === "key" && event.key.text) composer.insertText(event.key.text);
		}
		await Promise.resolve();
		expect(spies.showHookSelector).toHaveBeenCalledTimes(1);
		expect(submitted).not.toHaveBeenCalled();
		expect(composer.text()).toBe("x");
	});

	it("a remapped submit delivered with a large paste sends the pasted text instead of opening its menu", async () => {
		const previous = getKeybindings();
		const { ctx, input, controller, composer, spies } = createContext({ threshold: 12 });
		wireInput(ctx, controller, composer);
		ctx.keybindings.setUserBindings({ "tui.input.submit": "f4" });
		setKeybindings(ctx.keybindings);
		try {
			const sent: string[] = [];
			composer.onSubmit = text => sent.push(text);
			const text = Array.from({ length: 15 }, (_, i) => `line ${i}`).join("\n");
			input.paste(ctx, text);
			input.press(ctx, "f4", { afterPaste: true });
			await Promise.resolve();
			expect(sent.map(draft => draft.trimEnd())).toEqual([text]);
			expect(spies.showHookSelector).not.toHaveBeenCalled();
		} finally {
			setKeybindings(previous);
		}
	});

	it("leaves a short paste to the composer", () => {
		const { ctx, input, controller, composer, spies } = createContext({ threshold: 100 });
		const menu = vi.spyOn(controller, "presentLargePasteMenu").mockResolvedValue();
		wireInput(ctx, controller, composer);

		expect(input.paste(ctx, "short")).toBe("composer");

		expect(menu).not.toHaveBeenCalled();
		expect(spies.showHookSelector).not.toHaveBeenCalled();
		expect(composer.text()).toBe("short");
	});
});

describe("InputController.presentLargePasteMenu actions", () => {
	it("wraps the paste in attachment XML collapsed to a marker", async () => {
		const { controller, spies } = createContext({ choice: "wrapped" });

		await controller.presentLargePasteMenu("payload", 1);

		expect(spies.insertTextAttachment).toHaveBeenCalledWith("payload", "<attachment>\npayload\n</attachment>");
	});

	it("recalls and submits the wrapped expansion rather than only the chip preview", async () => {
		const { controller, composer } = createContext({ choice: "wrapped" });
		await controller.presentLargePasteMenu("line one\nline two", 2);
		composer.clearDraft();
		composer.addToHistory("intervening prompt");
		sendKey(composer.node, composer.field, key("\x1b[A"));
		sendKey(composer.node, composer.field, key("\x1b[A"));
		const submitted = vi.fn();
		composer.onSubmit = submitted;
		composer.submit();
		expect(submitted.mock.calls[0]?.[0].trim()).toBe("<attachment>\nline one\nline two\n</attachment>");
	});

	it("pastes inline when explicitly selected", async () => {
		const { controller, spies } = createContext({ choice: "inline" });

		await controller.presentLargePasteMenu("payload", 1);

		expect(spies.insertTextAttachment).toHaveBeenCalledWith("payload");
	});

	it("pastes inline when the menu is cancelled, so the content is not lost", async () => {
		const { controller, spies } = createContext({ choice: undefined });

		await controller.presentLargePasteMenu("payload", 1);

		expect(spies.insertTextAttachment).toHaveBeenCalledWith("payload");
	});
});

describe("InputController.presentLargePasteMenu file attachment", () => {
	let dir: string | undefined;

	afterEach(async () => {
		if (dir) await removeWithRetries(dir);
		dir = undefined;
	});

	it("saves the paste to local:// and inserts a clean local://paste reference", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
		const { controller, spies } = createContext({ choice: "file", artifactsDir: dir });

		await controller.presentLargePasteMenu("line one\nline two", 2);

		expect(spies.insertText).toHaveBeenCalledWith("local://paste-1.md ");
		expect(spies.insertTextAttachment).not.toHaveBeenCalled();
		// resolveLocalRoot maps an artifacts dir to "<dir>/local"; the reference resolves there.
		const saved = await Bun.file(path.join(dir, "local", "paste-1.md")).text();
		expect(saved).toBe("line one\nline two");
	});

	it("does not overwrite an existing paste file", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-test-"));
		await Bun.write(path.join(dir, "local", "paste-1.md"), "previous");
		const { controller, spies } = createContext({ choice: "file", artifactsDir: dir });

		await controller.presentLargePasteMenu("fresh", 1);

		expect(spies.insertText).toHaveBeenCalledWith("local://paste-2.md ");
		expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe("previous");
		expect(await Bun.file(path.join(dir, "local", "paste-2.md")).text()).toBe("fresh");
	});

	it("recalls a paste-file reference without deleting or overwriting its content", async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paste-recall-"));
		const { controller, composer } = createContext({ choice: "file", artifactsDir: dir });
		await controller.presentLargePasteMenu("first file\nsecond line", 2);
		composer.clearDraft();
		await controller.presentLargePasteMenu("another paste", 1);
		composer.clearDraft();
		sendKey(composer.node, composer.field, key("\x1b[A"));
		sendKey(composer.node, composer.field, key("\x1b[A"));
		const submitted = vi.fn();
		composer.onSubmit = submitted;
		composer.submit();
		expect(submitted.mock.calls[0]?.[0].trimEnd()).toBe("local://paste-1.md");
		expect(await Bun.file(path.join(dir, "local", "paste-1.md")).text()).toBe("first file\nsecond line");
		expect(await Bun.file(path.join(dir, "local", "paste-2.md")).text()).toBe("another paste");
	});
});
