/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/hotkeys` under a native terminal: one `section` per shortcut group, each a
 * two-column table whose key cells carry `key` spans holding the key id
 * (`ctrl+r`; Tern draws them as keycaps), then Close. Esc or Close dismisses
 * it. A terminal drawing rows gets the markdown report instead.
 */
import { type JSXNode, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { provenanceColor, uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { KeybindingsManager } from "../../../config/keybindings/keybindings";
import { actionKey, kbdOf } from "../../keys/hints";
import { type HotkeyPart, hotkeyGroups, hotkeyMarks, hotkeyNavigation, type HotkeyRow } from "../../keys/hotkeys";
import { getMenuSearchVimMode } from "../../keys/menu-navigation";
import { ActionButton } from "./common";

/** A shortcut cell as spans: each key alternative a `key` span, typed tokens as code, prose dim. */
function keySpans(parts: readonly HotkeyPart[]): TspSpan[] {
	const spans: TspSpan[] = [];
	for (const part of parts) {
		if ("text" in part) spans.push({ t: part.text, s: "dim" });
		else if ("token" in part) spans.push({ t: part.token, s: "code" });
		else if (part.keys.length === 0) spans.push({ t: "Disabled", s: "dim" });
		else {
			for (const [index, id] of part.keys.entries()) {
				if (index > 0) spans.push({ t: " ", s: "dim" });
				for (const [step, chord] of id.split(" ").entries()) {
					if (step > 0) spans.push({ t: " ", s: "dim" });
					spans.push({ t: chord, s: "key" });
				}
			}
		}
	}
	return spans;
}

/** An action description as spans: backtick runs are code, the rest plain. */
function actionSpans(row: HotkeyRow): TspSpan[] {
	const spans: TspSpan[] = [];
	for (const piece of row.action.split(/(`[^`]+`)/)) {
		if (piece === "") continue;
		spans.push(piece.startsWith("`") && piece.endsWith("`") ? { t: piece.slice(1, -1), s: "code" } : { t: piece });
	}
	for (const [tier, id] of hotkeyMarks(row.keys)) {
		spans.push({ t: uiProvenanceSuffix("keybindings", id), s: provenanceColor(tier) });
	}
	return spans;
}

/** Props of {@link HotkeysSheet}. */
export interface HotkeysSheetProps {
	/** The effective bindings the reference lists. */
	readonly keybindings: KeybindingsManager;
	onClose(): void;
}

/** The body of the "Keyboard shortcuts" sheet (see the module docs). */
export function HotkeysSheet(props: HotkeysSheetProps): JSXNode {
	const nav = hotkeyNavigation(props.keybindings, props.onClose);
	const request = signal<ScrollRequest | undefined>(undefined);
	const cancel = props.keybindings.keysFor("tui.select.cancel")[0];
	const groups = hotkeyGroups(props.keybindings);
	return (
		<col
			gap="lg"
			scroll={request}
			onKey={key => nav.key(key, by => request.set({ by, n: (request.peek()?.n ?? 0) + 1 }))}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
		>
			{() => nav.help() ? <text text={nav.lines().join("\n")} wrap="word" /> : groups.map((group, index) => (
				<section key={`g${index}`} head={group.title} role="omp.hotkeys.group">
					<table
						role="omp.hotkeys.table"
						cols={[
							{ id: "keys", head: "Key" },
							{ id: "action", head: "Action", grow: 1 },
						]}
						rows={group.rows.map((row, rowIndex) => ({
							id: String(rowIndex),
							cells: { keys: keySpans(row.keys), action: actionSpans(row) },
						}))}
					/>
				</section>
			))}
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<text text={() => getMenuSearchVimMode() ? "? help   jk gg/G C-u d e y PgUp/PgDn" : "? help   ↑/↓ Home/End PgUp/PgDn"} />
				<ActionButton id="close" label="Close" title={`Close  ${actionKey("tui.select.cancel", props.keybindings)}`} keys={cancel ? kbdOf(cancel) : []} />
			</row>
		</col>
	);
}
