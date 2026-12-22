/**
 * Dialogs currently mounted in a session (issue #171).
 *
 * The TUI registers a dialog while it is on screen. `dialog_answer` settles it
 * through the same function a keystroke would, so the human and a control
 * connection race at the settle call: the first one wins, the second sees
 * `dialog_settled`.
 */
import type { DialogFamily, DialogSummary } from "./types";

export interface OpenDialog {
	dialogId: string;
	family: DialogFamily;
	kind: string;
	title: string;
	openedBy: DialogSummary["openedBy"];
	schema?: unknown;
	openedAt: number;
	/** Whether a remote answer or cancellation may settle the currently mounted dialog. */
	canSettle?: () => boolean;
	/** Apply an answer. Return false if this dialog cannot accept that shape. */
	answer: (value: unknown) => boolean;
	cancel: () => void;
}

export class DialogRegistry {
	readonly #open = new Map<string, OpenDialog>();
	#seq = 0;
	#revision = 0;
	readonly #listeners = new Set<() => void>();

	get revision(): number {
		return this.#revision;
	}

	hasFamily(family: DialogFamily): boolean {
		for (const dialog of this.#open.values()) if (dialog.family === family) return true;
		return false;
	}

	list(): DialogSummary[] {
		return [...this.#open.values()].map(dialog => ({
			dialogId: dialog.dialogId,
			family: dialog.family,
			kind: dialog.kind,
			title: dialog.title,
			answerable: dialog.canSettle?.() ?? true,
			openedBy: dialog.openedBy,
			schema: dialog.schema,
			openedAt: dialog.openedAt,
		}));
	}

	open(dialog: Omit<OpenDialog, "dialogId" | "openedAt"> & { dialogId?: string }): OpenDialog {
		const opened: OpenDialog = {
			...dialog,
			dialogId: dialog.dialogId ?? `d${++this.#seq}`,
			openedAt: this.#revision,
		};
		this.#open.set(opened.dialogId, opened);
		this.#revision++;
		this.#emit();
		return opened;
	}

	close(dialogId: string): void {
		if (!this.#open.delete(dialogId)) return;
		this.#revision++;
		this.#emit();
	}

	/** First accepted settlement wins. A rejected answer leaves the dialog open. */
	answer(dialogId: string, value: unknown): { settled: boolean; error?: string } {
		const dialog = this.#open.get(dialogId);
		if (!dialog) return { settled: false, error: "dialog is not open" };
		if (dialog.canSettle?.() === false || (value !== null && (value === undefined || !dialog.answer(value)))) {
			return { settled: false, error: "dialog rejected that answer" };
		}
		if (value === null) dialog.cancel();
		this.close(dialogId);
		return { settled: true };
	}

	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(): void {
		for (const listener of this.#listeners) listener();
	}
}

let current: DialogRegistry | undefined;

/** The registry for the interactive session in this process, if one is attached. */
export function dialogRegistry(): DialogRegistry | undefined {
	return current;
}

export function setDialogRegistry(registry: DialogRegistry | undefined): void {
	current = registry;
}

/** Register a surface that is already on screen. Returns a closer. No-op before the TUI attaches. */
export function trackMountedDialog(input: {
	family: OpenDialog["family"];
	kind: string;
	title: string;
	schema?: unknown;
	canSettle?: OpenDialog["canSettle"];
	answer?: (value: unknown) => boolean;
	cancel?: () => void;
}): () => void {
	const registry = dialogRegistry();
	if (!registry) return () => {};
	const opened = registry.open({
		family: input.family,
		kind: input.kind,
		title: input.title,
		schema: input.schema,
		openedBy: "keyboard",
		canSettle: input.canSettle,
		answer: input.answer ?? (() => false),
		cancel: input.cancel ?? (() => {}),
	});
	return () => registry.close(opened.dialogId);
}
