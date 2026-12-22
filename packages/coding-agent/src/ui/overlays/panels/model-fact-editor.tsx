/** @jsxImportSource @oh-my-pi/pi-tui */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ModelFactEditorComponent } from "../../../modes/components/model-fact-editor";
import { ActionButton, applyEdit } from "./common";

function label(value: string): string {
	return sanitizeText(Bun.stripANSI(value)).replace(/[\r\n\t]+/g, " ");
}

export function ModelFactEditor({ model }: { model: ModelFactEditorComponent }): JSXNode {
	return (
		<col
			onKey={key => model.key(key)}
			onPaste={paste => {
				const field = model.field;
				if (field?.kind !== "text") return false;
				const { text, cursor } = field.line;
				const value = paste.text.replace(/[\r\n]+/g, " ");
				model.edit({ text: text.slice(0, cursor) + value + text.slice(cursor), cursor: cursor + value.length });
				return true;
			}}
			onEvent={event => {
				if (event.type === "action") model.action(event.act);
				else if (event.type === "activate" || event.type === "select")
					model.pick(event.item, event.type === "activate");
				else if (event.type === "edit" && model.field?.kind === "text") {
					const next = applyEdit(model.field.line, event);
					if (next) model.edit(next);
				}
			}}
		>
			{() => {
				model.revision();
				const field = model.field;
				const rows = model.rows;
				return (
					<col>
						<text text={"Model facts · " + label(model.target)} />
						{field && <text text={label(field.label)} />}
						{field?.kind === "text" ? (
							<col>
								<text text={field.description} wrap="word" />
								<input
									key="value"
									text={field.line.text}
									cursor={field.line.cursor}
									prompt="> "
									sendable={false}
								/>
								<ActionButton id="submit-field" label="Apply" keys={["enter"]} />
							</col>
						) : (
							<col>
								{field && <text text={"/ " + field.search.value} />}
								<list key="facts" selected={rows[model.index]?.id ?? null}>
									{rows.map(row => (
										<item key={row.id} label={label(row.label)} />
									))}
								</list>
								{!field && model.preview.map(line => <text text={label(line)} wrap="word" />)}
							</col>
						)}
						{model.error && <text tone="error" text={label(model.error)} />}
						<ActionButton
							id="close"
							label={field ? "Back" : model.blocksMenuHistory ? "Saving... Close" : "Close without saving"}
							keys={["escape"]}
						/>
					</col>
				);
			}}
		</col>
	);
}
