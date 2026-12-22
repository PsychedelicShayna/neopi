/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Move the session to another directory: a path field over filtered directory suggestions. ↑/↓ choose, Tab
 * accepts the highlighted one into the field, Enter confirms it (the typed path when none match), ctrl+g cancels.
 */
import { type JSXNode, signal, onCleanup, untrack } from "@oh-my-pi/pi-tui";
import type {
	MoveDirectoryEntry,
	MoveDirectorySource,
	MoveOverlayResult,
} from "../../../modes/view-model/overlays/move-overlay";
import { ActionButton, applyEdit, type LineValue } from "./common";
import { editLine } from "../settings/line-edit";
import "../../styles/panels/move-overlay";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { actionKbd, actionKeyId, cancelKbd, confirmKbd } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";
import { MenuKeyReader } from "../../keys/menu-navigation";
import { t } from "@oh-my-pi/pi-utils/i18n";

const MAX_RESULTS = 8;

export interface MoveNavigation {
	readonly text: string;
	readonly cursor: number;
	readonly editing: boolean;
	readonly selected: string | null;
	readonly top: number;
}

export interface MoveOverlayProps {
	readonly cwd: string;
	readonly source: MoveDirectorySource;
	readonly initial?: MoveNavigation;
	onLeave?(state: MoveNavigation): void;
	/** The chosen directory; undefined when cancelled. */
	onDone(result: MoveOverlayResult | undefined): void;
}

export function MoveOverlay(props: MoveOverlayProps): JSXNode {
	const line = signal<LineValue>({ text: props.initial?.text ?? "", cursor: props.initial?.cursor ?? 0 });
	const editing = signal(props.initial?.editing ?? true);
	const search = (query: string): MoveDirectoryEntry[] => props.source.search(query, props.cwd, MAX_RESULTS + 5);
	const results = signal<readonly MoveDirectoryEntry[]>(search(line.peek().text));
	const selected = signal<string | null>(
		untrack(results).find(entry => entry.value === props.initial?.selected)?.value ??
			untrack(results)[0]?.value ??
			null,
	);
	const top = signal(Math.min(props.initial?.top ?? 0, Math.max(0, untrack(results).length - MAX_RESULTS)));
	const keys = new MenuKeyReader();
	onCleanup(() => props.onLeave?.({ ...line.peek(), editing: editing(), selected: selected(), top: top() }));
	const setText = (value: string, at: number) => {
		line.set({ text: value, cursor: at });
		const found = search(value);
		results.set(found);
		selected.set(found[0]?.value ?? null);
		top.set(0);
	};
	/** Apply an edited line: a text change re-searches, a cursor move only moves. */
	const edit = (next: LineValue | undefined): boolean => {
		if (!next) return false;
		if (next.text !== untrack(line).text) setText(next.text, next.cursor);
		else line.set(next);
		return true;
	};
	const move = (delta: number) => {
		const list = untrack(results);
		const at = list.findIndex(entry => entry.value === untrack(selected));
		if (at < 0) return;
		const index = Math.max(0, Math.min(list.length - 1, at + delta));
		selected.set(list[index]!.value);
		top.set(Math.max(index - MAX_RESULTS + 1, Math.min(top.peek(), index)));
	};
	const selectResult = (value: string): boolean => {
		const index = untrack(results).findIndex(entry => entry.value === value);
		if (index < untrack(top) || index >= untrack(top) + MAX_RESULTS) return false;
		keys.reset();
		editing.set(false);
		selected.set(value);
		return true;
	};
	const accept = () => {
		const value = untrack(selected);
		if (value !== null) {
			keys.reset();
			editing.set(true);
			setText(value, value.length);
		}
	};
	const confirm = () => {
		const directory = untrack(selected) ?? untrack(line).text.trim();
		props.onDone(directory ? { directory } : undefined);
	};
	const editingKeys: Record<string, () => void> = {
		up: () => move(-1),
		down: () => move(1),
		tab: accept,
		enter: confirm,
	};
	return (
		<card
			role="omp.dialog.move"
			head={t("overlays.move_overlay.move_title")}
			onKey={key => {
				if (key.kind === "release") return true;
				if (key.id === "ctrl+c" || key.id === "ctrl+g") {
					props.onDone(undefined);
					return true;
				}
				if (!untrack(editing)) {
					if (key.id === "tab") {
						accept();
						return true;
					}
					const action = keys.read(key);
					if (!action || action === "pending") return true;
					switch (action.kind) {
						case "cancel":
							props.onDone(undefined);
							break;
						case "context":
						case "search":
							editing.set(true);
							break;
						case "confirm":
							if (key.id !== "space") confirm();
							break;
						case "boundary":
							move((action.edge === "first" ? -1 : 1) * untrack(results).length);
							break;
						case "scroll":
							top.set(Math.max(0, Math.min(untrack(results).length - MAX_RESULTS, untrack(top) + action.delta)));
							break;
						case "move":
							move(action.delta);
							break;
						case "page":
							move(action.delta * MAX_RESULTS);
							break;
						case "halfPage":
							move(action.delta * Math.floor(MAX_RESULTS / 2));
							break;
					}
					return true;
				}
				if (matchesSelectCancel(key)) {
					editing.set(false);
					return true;
				}
				const run = editingKeys[selectKeyId(key)];
				if (run) {
					run();
					return true;
				}
				return edit(editLine(untrack(line), key));
			}}
			onPaste={paste => {
				const { text: value, cursor: at } = untrack(line);
				const clean = paste.text.replace(/[\r\n]+/g, "");
				setText(`${value.slice(0, at)}${clean}${value.slice(at)}`, at + clean.length);
				return true;
			}}
			onAction={act => {
				if (act === "accept") accept();
				else if (act === "confirm") confirm();
				else if (act === "back") {
					keys.reset();
					editing.set(false);
				} else if (act === "cancel" || act === "close") props.onDone(undefined);
			}}
		>
			<col role="omp.form.field" gap="sm">
				<input
					prompt={t("overlays.move_overlay.path_prompt")}
					sendable={false}
					text={() => line().text}
					cursor={() => line().cursor}
					onEdit={change => {
						edit(applyEdit(untrack(line), change));
					}}
				/>
				<text hidden text="" />
			</col>
			<list
				key="results"
				selected={selected}
				onSelect={selectResult}
				onActivate={item => {
					if (selectResult(item)) confirm();
				}}
				empty={() => (line().text === "" ? undefined : [{ s: "dim", t: "No matching directories" }])}
			>
				{() =>
					results()
						.slice(top(), top() + MAX_RESULTS)
						.map(entry => <item key={entry.value} label={entry.label} detail={[{ s: "path", t: entry.value }]} />)
				}
			</list>
			<row align="center" gap="md" wrap>
				<text
					key="focus"
					spans={() => [
						{
							s: "dim",
							t: editing() ? "Type to filter" : keyTitle(actionKeyId("tui.select.search", "/")) + " edit path",
						},
					]}
				/>
				<row key="hints" role="omp.overlay.hints" gap="md" wrap>
					<row align="center" gap="xs">
						<kbd keys={actionKbd("tui.select.up", "up")} />
						<kbd keys={actionKbd("tui.select.down", "down")} />
						<text spans={[{ s: "muted", t: "navigate" }]} />
					</row>
				</row>
			</row>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<ActionButton id="accept" label="Accept" title="Accept  ⇥" keys={["tab"]} />
				<spacer grow={1} />
				<ActionButton
					id="cancel"
					label="Cancel"
					title={`Cancel  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					keys={cancelKbd()}
				/>
				<ActionButton
					id="confirm"
					label="Confirm"
					title={`Confirm  ${keyTitle(actionKeyId("tui.select.confirm", "enter"))}`}
					tone="accent"
					keys={confirmKbd()}
				/>
			</row>
		</card>
	);
}
