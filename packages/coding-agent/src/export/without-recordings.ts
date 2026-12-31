import { isRecord } from "@oh-my-pi/pi-utils";

const AUDIO_NOT_INCLUDED = "[audio not included]";

function isRecording(value: unknown): boolean {
	return isRecord(value) && value.type === "audio" && typeof value.data === "string";
}

/**
 * `value` with every recording replaced by a note, copied only along changed paths. Exports, shares and collab
 * guests never get them: no viewer plays them, and a voice cannot be redacted like text.
 */
export function withoutRecordings<T>(value: T): T;
export function withoutRecordings(value: unknown): unknown {
	if (Array.isArray(value)) {
		let copy: unknown[] | undefined;
		for (let i = 0; i < value.length; i++) {
			const next = withoutRecordings(value[i]);
			if (next === value[i]) continue;
			copy ??= value.slice();
			copy[i] = next;
		}
		return copy ?? value;
	}
	if (!isRecord(value)) return value;
	if (isRecording(value)) return { type: "text", text: AUDIO_NOT_INCLUDED };
	if (value.type === "input_audio") return { type: "input_text", text: AUDIO_NOT_INCLUDED };
	let copy: Record<string, unknown> | undefined;
	for (const key in value) {
		// A file mention's `audio` field sits beside its text, so it needs no note.
		const next = key === "audio" && isRecording(value[key]) ? undefined : withoutRecordings(value[key]);
		if (next === value[key]) continue;
		copy ??= { ...value };
		if (next === undefined) delete copy[key];
		else copy[key] = next;
	}
	return copy ?? value;
}

function mayHoldRecording(json: string): boolean {
	return json.includes('"type":"audio"') || json.includes('"type":"input_audio"');
}

/** {@link withoutRecordings} for JSON text, parsed only when it may hold a recording. */
export function withoutRecordingsJson(json: string): string {
	if (!mayHoldRecording(json)) return json;
	const value: unknown = JSON.parse(json);
	const clean = withoutRecordings(value);
	return clean === value ? json : JSON.stringify(clean);
}

/**
 * {@link withoutRecordings} for a slice of a session file. The reader picks where a slice starts, so a first line
 * that is only the rest of a longer one is blanked: it may be sound without its label. A last line still being
 * written cannot be checked either; `heldFrom` is where it starts in `text`, for the next read to cover again.
 */
export function withoutRecordingsJsonl(text: string): { text: string; heldFrom?: number } {
	const lines = text.split("\n");
	const last = lines.length - 1;
	let heldFrom: number | undefined;
	const clean = lines.map((line, index) => {
		if (line === "" || (index > 0 && index < last && !mayHoldRecording(line))) return line;
		try {
			const value: unknown = JSON.parse(line);
			const kept = withoutRecordings(value);
			return kept === value ? line : JSON.stringify(kept);
		} catch {
			if (index === last) heldFrom = text.length - line.length;
			return "";
		}
	});
	return { text: clean.join("\n"), heldFrom };
}
