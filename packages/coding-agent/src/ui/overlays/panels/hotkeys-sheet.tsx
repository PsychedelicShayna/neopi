/** @jsxImportSource @oh-my-pi/pi-tui */
/** `/hotkeys` under a native terminal: per shortcut group a key/action table (keys as `key` spans), then Close. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { KeybindingsManager } from "../../../config/keybindings/keybindings";
import { actionKey, kbdOf } from "../../keys/hints";
import { provenanceColor, uiProvenanceSuffix } from "@oh-my-pi/pi-tui/theme/provenance";
import { type HotkeyPart, hotkeyGroups, hotkeyMarks, hotkeyNavigation, type HotkeyRow } from "../../keys/hotkeys";
import { getMenuSearchVimMode } from "../../keys/menu-navigation";
import { ActionButton } from "./common";
import { signal } from "@oh-my-pi/pi-tui";
import type { ScrollRequest } from "@oh-my-pi/pi-tui";

/** A shortcut cell as spans: each key alternative a `key` span, typed tokens as code, prose dim. */
function keySpans(parts: readonly HotkeyPart[]): TspSpan[] {
	return parts.flatMap((part): TspSpan[] => {
		if ("text" in part) return [{ t: part.text, s: "dim" }];
		if ("token" in part) return [{ t: part.token, s: "code" }];
		if (part.keys.length === 0) return [{ t: "Disabled", s: "dim" }];
		return part.keys.flatMap((id, index): TspSpan[] =>
			index > 0
				? [
						{ t: " ", s: "dim" },
						{ t: id, s: "key" },
					]
				: [{ t: id, s: "key" }],
		);
	});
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

export interface HotkeysSheetProps {
	/** The effective bindings the reference lists. */
	readonly keybindings: KeybindingsManager;
	onClose(): void;
}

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
			{() =>
				nav.help() ? (
					<text text={nav.lines().join("\n")} wrap="word" />
				) : (
					groups.map((group, index) => (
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
					))
				)
			}
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<text
					text={() =>
						getMenuSearchVimMode() ? "? help   jk gg/G C-u d e y PgUp/PgDn" : "? help   ↑/↓ Home/End PgUp/PgDn"
					}
				/>
				<ActionButton
					id="close"
					label="Close"
					title={`Close  ${actionKey("tui.select.cancel", props.keybindings)}`}
					keys={cancel ? kbdOf(cancel) : []}
				/>
			</row>
		</col>
	);
}
