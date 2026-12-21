/**
 * Binds a control host to the live TUI (#171). Submissions run through the
 * editor's own onSubmit inside a detached draft, so the human's composer is
 * never touched. Actions go through InputController's by-id dispatch.
 */
import { runWithDetachedDraft } from "@oh-my-pi/pi-tui/draft-scope";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import type { Composer } from "../ui/composer";
import { within, type Shell } from "../ui/shell";
import { KEYBINDINGS, type Keybinding } from "../config/keybindings/app-keybindings";
import type { KeybindingsManager } from "../config/keybindings/keybindings";
import { encodeKeyId } from "./keys";
import type { AgentSession } from "../session/agent-session";
import type { AgentViewSession } from "../session/agent-session-handle";
import { currentControlActor, runAsControlActor, runAsControlCommand } from "./actor";
import { DialogRegistry, dialogRegistry, setDialogRegistry, trackMountedDialog } from "./dialogs";
import type { ControlHost } from "./host";
import type { ControlPresenter, RewindOutcome } from "./presenter";
import type { DialogSummary } from "./types";

export interface TuiControlSurface {
	session: AgentSession;
	composer: Composer;
	shell: Shell;
	keybindings: KeybindingsManager;
	runAction(id: string): boolean;
	rewind(entryId: string, prefillDraft: boolean): Promise<RewindOutcome>;
	notify(text: string): void;
	/** The terminal's own speech-to-text is recording or starting. */
	dictationBusy(): boolean;
	/** The focused subagent and its session; undefined while the root session is shown. */
	viewTarget(): { agentId: string; session: AgentViewSession } | undefined;
}

/** Attach the presenter and registry. The pane registers its own approval at presentation time. */
export function attachTuiPresenter(host: ControlHost, surface: TuiControlSurface): () => void {
	const registry = new DialogRegistry();
	setDialogRegistry(registry);
	registry.onChange(() => host.bumpDialogs());
	const { shell, composer, keybindings } = surface;
	const inject = (bytes: string, ownsFocus?: () => boolean): boolean => {
		let sent = false;
		for (const event of decodeInput(bytes)) {
			if (host.blocksInjectedInput() || (ownsFocus && !ownsFocus())) return false;
			if (event.type !== "key" && event.type !== "paste" && event.type !== "mouse") continue;
			shell.input(event);
			sent = true;
		}
		return sent;
	};
	shell.onHumanInput = () => host.bumpHuman();
	shell.onNativePaint = () => host.bumpPaint();
	const offFrame = shell.host?.onFrame(() => host.bumpPaint());
	const dispose = createRoot(stop => {
		const text = composer.text;
		effect(() => {
			text();
			host.bumpDraft();
		});
		effect(() => {
			shell.focused();
			host.bumpFocus();
		});
		return stop;
	});
	shell.overlays.onShown = handle => {
		if (registry.hasFamily("approval")) return;
		const ownsFocus = () => {
			const focused = shell.focused();
			return (
				!handle.closed &&
				shell.overlays.top() === handle &&
				focused !== null &&
				(focused === handle.node || within(focused, handle.node)) &&
				!registry.hasFamily("approval")
			);
		};
		const props = handle.node.props();
		const kind = "role" in props && typeof props.role === "string" ? props.role : handle.node.kind;
		return trackMountedDialog({
			family: "app",
			kind,
			title: kind,
			canSettle: ownsFocus,
			answer: value => answerMountedOverlay(bytes => inject(bytes, ownsFocus), value),
			cancel: () => handle.close(),
		});
	};
	const presenter: ControlPresenter = {
		async submit(text, images, commandActor) {
			const outer = currentControlActor();
			const actor = outer ?? {
				connectionId: "control",
				label: "control",
				humanAtAdmission: host.revisions.human,
				humanNow: () => host.revisions.human,
			};
			return runAsControlActor(actor, async () => {
				const submitted = withImageMarkers(text, images?.length ?? 0);
				await runWithDetachedDraft(async () => {
					if (!composer.onSubmit) throw new Error("The composer is not ready for submission");
					composer.setDraft(submitted, images);
					const submit = composer.onSubmit;
					await runAsControlCommand(commandActor, async () => submit(submitted, composer.richText()));
				});
				return { delivery: "started" };
			});
		},
		async action(actionId) {
			if (actionId === "app.suspend") return { handled: false, exempt: "exempt_job_control" };
			if (actionId === "app.editor.external") return { handled: false, exempt: "exempt_external_program" };
			if (host.blocksInjectedInput()) return { handled: false };
			if (surface.runAction(actionId)) return { handled: true };
			const keys = host.presenter?.keybindings?.get(actionId) ?? [];
			for (const key of keys) {
				const bytes = encodeKeyId(String(key));
				if (!bytes || !inject(bytes)) continue;
				return { handled: true, text: String(key) };
			}
			return { handled: false };
		},
		inject,
		async esc() {
			return { handled: inject("\x1b") };
		},
		screen() {
			return { lines: shell.documentRows(), overlays: shell.overlays.nodes().length };
		},
		keybindings: {
			get: id => (Object.hasOwn(KEYBINDINGS, id) ? keybindings.keysFor(id as Keybinding) : []),
			all: () => Object.fromEntries(Object.keys(KEYBINDINGS).map(id => [id, keybindings.keysFor(id as Keybinding)])),
			set: (id, keys) => keybindings.setPersisted(id, keys),
			reload: () => keybindings.reload(),
		},
		dialogs(): DialogSummary[] {
			return registry.list();
		},
		dictationBusy: () => surface.dictationBusy(),
		async answerDialog(dialogId, answer) {
			return registry.answer(dialogId, answer);
		},
		draft() {
			return { text: composer.expandedText(), images: [...composer.pendingImages] };
		},
		setDraft(text, images) {
			composer.setDraft(text, images);
		},
		insertDraft(text) {
			composer.insertText(text);
		},
		rewind: (entryId, prefillDraft) => surface.rewind(entryId, prefillDraft),
		draftRevision: () => host.revisions.draft,
		focusRevision: () => host.revisions.focus,
		dialogRevision: () => host.revisions.dialogs,
		notify: text => surface.notify(text),
		viewTarget: () => surface.viewTarget(),
	};
	host.presenter = presenter;
	host.markReady();
	return () => {
		offFrame?.();
		dispose();
		shell.onHumanInput = shell.onNativePaint = shell.overlays.onShown = undefined;
		if (dialogRegistry() === registry) setDialogRegistry(undefined);
		if (host.presenter === presenter) host.presenter = undefined;
	};
}

/**
 * The submit path drops images whose `[Image #N]` marker is absent from the
 * text, so a control input carrying images names each one it did not reference.
 */
export function withImageMarkers(text: string, imageCount: number): string {
	const missing: string[] = [];
	for (let n = 1; n <= imageCount; n++) {
		if (!text.includes(`[Image #${n}`)) missing.push(`[Image #${n}]`);
	}
	if (missing.length === 0) return text;
	return text ? `${text} ${missing.join(" ")}` : missing.join(" ");
}

/** Drive a mounted overlay from a dialog answer: an index confirms that row, a string is typed. */
function answerMountedOverlay(inject: (bytes: string) => boolean, value: unknown): boolean {
	if (value === "cancel") return inject("\x1b");
	const index =
		typeof value === "number"
			? value
			: typeof value === "object" && value !== null && "index" in value
				? Number((value as { index: unknown }).index)
				: undefined;
	if (index !== undefined && Number.isSafeInteger(index) && index >= 0 && index < 10_000) {
		for (let i = 0; i < index; i++) if (!inject("\x1b[B")) return false;
		return inject("\r");
	}
	if (typeof value === "string") return inject(value.endsWith("\r") ? value : value + "\r");
	return false;
}
