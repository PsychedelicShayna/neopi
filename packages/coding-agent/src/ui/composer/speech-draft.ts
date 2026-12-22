import { sanitizeLoadedText } from "./draft-text";

/** Speech the editor inserted for one utterance, as a draft offset range. */
export interface SpeechSpan {
	id: number;
	start: number;
	end: number;
	text: string;
}

/** The single region where `before` and `after` differ: `[start, oldEnd)` in `before` became
 *  `[start, newEnd)` in `after`. Several edits collapse into one region covering all of them. */
function diffRegion(before: string, after: string): { start: number; oldEnd: number; newEnd: number } {
	const limit = Math.min(before.length, after.length);
	let start = 0;
	while (start < limit && before.charCodeAt(start) === after.charCodeAt(start)) start++;
	let suffix = 0;
	while (
		suffix < limit - start &&
		before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
	) {
		suffix++;
	}
	return { start, oldEnd: before.length - suffix, newEnd: after.length - suffix };
}

/** Where `span` sits after the edit `region`, or undefined when the edit touched it. */
function mapSpan(span: SpeechSpan, region: { start: number; oldEnd: number; newEnd: number }): SpeechSpan | undefined {
	if (span.end <= region.start) return span;
	if (span.start >= region.oldEnd) {
		const shift = region.newEnd - region.oldEnd;
		return { ...span, start: span.start + shift, end: span.end + shift };
	}
	return undefined;
}

interface SpeechEdit {
	from: number;
	to: number;
	text: string;
	cursor: number;
}

/** Tracks exactly which unchanged UTF-16 ranges an accepted voice handoff may consume. */
export class SpeechDraft {
	#utteranceId = 1;
	#nextComposerReceipt = -1;
	#speechSpans: SpeechSpan[] = [];
	#preview: SpeechSpan | undefined;
	#adopted = "";
	#dropped = false;

	/** The composer supplies exact ranges for ordinary edits; Vim and undo can replace the whole draft. */
	edit(before: string, after: string, from: number, to: number, cursor: number): void {
		if (!this.#speechSpans.length && !this.#preview) return;
		if (before === after && (!this.#preview || cursor === this.#preview.end)) return;
		const region =
			from === 0 && to === before.length
				? diffRegion(before, after)
				: {
						start: from,
						oldEnd: to,
						newEnd: to + after.length - before.length,
					};
		if (before !== after) this.#speechSpans = this.#speechSpans.flatMap(span => mapSpan(span, region) ?? []);
		const preview = this.#preview;
		if (!preview || (before === after && cursor === preview.end)) return;
		this.#preview = undefined;
		const kept = before === after ? preview : mapSpan(preview, region);
		if (kept) this.#speechSpans.push(kept);
		else if (
			region.start <= preview.start &&
			region.oldEnd >= preview.end &&
			!after.slice(region.start, region.newEnd).includes(preview.text)
		) {
			this.#dropped = true;
			return;
		}
		this.#adopted += preview.text;
	}

	/** The caller applies each change synchronously. Partial text is not an undo step. */
	write(
		raw: string,
		final: boolean,
		draft: string,
		cursor: number,
		apply: (edit: SpeechEdit, undo: boolean) => void,
	): number | undefined {
		const text = sanitizeLoadedText(raw);
		this.edit(draft, draft, cursor, cursor, cursor);
		const id = this.#utteranceId;
		const preview = this.#preview;
		const from = preview?.start ?? cursor;
		const rest = text.startsWith(this.#adopted) ? text.slice(this.#adopted.length) : undefined;
		if (!final && (this.#dropped || rest === undefined)) return;
		this.#preview = undefined;
		if (preview) apply({ from, to: preview.end, text: "", cursor: from }, false);
		if (!this.#dropped && rest) {
			apply({ from, to: from, text: rest, cursor: from + rest.length }, final);
			const span = { id, start: from, end: from + rest.length, text: rest };
			if (final) this.#speechSpans.push(span);
			else this.#preview = span;
		} else if (final && !this.#dropped && rest === undefined && this.#adopted) {
			const span = this.#speechSpans.find(s => s.id === id && s.text === this.#adopted);
			if (span) {
				const at =
					from >= span.end ? from + text.length - span.text.length : Math.min(from, span.start + text.length);
				this.#speechSpans = this.#speechSpans.filter(s => s !== span);
				apply({ from: span.start, to: span.end, text, cursor: at }, true);
				if (text) this.#speechSpans.push({ id, start: span.start, end: span.start + text.length, text });
			}
		}
		if (!final) return;
		this.#finish();
		return this.#speechSpans.some(span => span.id === id) ? id : undefined;
	}

	#finish(): void {
		this.#preview = undefined;
		this.#adopted = "";
		this.#dropped = false;
		this.#utteranceId++;
	}

	/** Whether a partial is showing: text that is not yet part of the draft's history. */
	get previewing(): boolean {
		return this.#preview !== undefined;
	}

	/** Undo a partial without consuming history. Its delayed final belongs to the discarded turn. */
	undoPreview(text: string): { text: string; cursor: number } | undefined {
		const preview = this.#preview;
		if (!preview || text.slice(preview.start, preview.end) !== preview.text) return undefined;
		this.#preview = undefined;
		this.#dropped = true;
		return { text: text.slice(0, preview.start) + text.slice(preview.end), cursor: preview.start };
	}

	clear(draft: string, cursor: number): SpeechSpan | undefined {
		this.edit(draft, draft, cursor, cursor, cursor);
		const preview = this.#preview;
		this.#finish();
		return preview;
	}

	reset(): void {
		if (this.#preview || this.#adopted) this.#dropped = true;
		this.#preview = undefined;
		this.#speechSpans = [];
	}

	snapshot(): SpeechSpan[] | undefined {
		return this.#speechSpans.length ? this.#speechSpans.map(s => ({ ...s })) : undefined;
	}

	restore(spans: readonly SpeechSpan[] | undefined): void {
		this.#speechSpans = spans?.map(s => ({ ...s })) ?? [];
	}

	/** Capture submitted draft ranges, excluding unchanged protected utterances. */
	capture(
		full: string,
		ids: readonly number[],
		preservedTokens: readonly string[] = [],
	): { text: string; receipt: number; excludedIds: number[] } {
		const excluded = this.#removableSpeechSpans(ids, full);
		// Tokens whose payloads are not part of this delivery remain in the draft.
		const omitted: Array<{ start: number; end: number }> = [...excluded];
		for (const token of new Set(preservedTokens)) {
			if (!token) continue;
			let start = full.indexOf(token);
			while (start !== -1) {
				omitted.push({ start, end: start + token.length });
				start = full.indexOf(token, start + token.length);
			}
		}
		omitted.sort((a, b) => a.start - b.start);
		const receipt = this.#nextComposerReceipt--;
		let start = 0;
		let text = "";
		const capture = (end: number): void => {
			if (end <= start) return;
			const part = full.slice(start, end);
			text += part;
			this.#speechSpans.push({ id: receipt, start, end, text: part });
		};
		for (const span of omitted) {
			capture(span.start);
			start = Math.max(start, span.end);
		}
		capture(full.length);
		return { text, receipt, excludedIds: excluded.map(span => span.id) };
	}

	#removableSpeechSpans(ids: readonly number[], full: string): SpeechSpan[] {
		return this.#speechSpans
			.filter(span => ids.includes(span.id) && full.slice(span.start, span.end) === span.text)
			.sort((a, b) => b.start - a.start);
	}

	/** Take utterances `ids` out of the draft. `removed` lists the ranges of `full` to delete, last first. */
	remove(
		full: string,
		cursor: number,
		ids: readonly number[],
	): { removed: readonly { start: number; end: number }[]; cursor: number; count: number } | undefined {
		this.edit(full, full, cursor, cursor, cursor);
		const targets = this.#removableSpeechSpans(ids, full);
		if (!targets.length) return undefined;
		const removed: Array<{ start: number; end: number }> = [];
		for (const span of targets) {
			const { start } = span;
			let { end } = span;
			// A span carries its own separators, so the operator's whitespace around it stays. The
			// one exception: speech at the start of a line followed by the next utterance, whose
			// leading separator would otherwise open the line.
			const lineStart = start === 0 || full[start - 1] === "\n";
			const next = this.#speechSpans.find(other => other.start === end && !targets.includes(other));
			const inPreview = this.#preview && end >= this.#preview.start && end < this.#preview.end;
			if (lineStart && next && !inPreview && /^[ \t]/.test(next.text)) {
				end += 1;
				next.start += 1;
				next.text = next.text.slice(1);
			}
			removed.push({ start, end });
			if (cursor >= end) cursor -= end - start;
			else if (cursor > start) cursor = start;
		}
		// Map the surviving spans by the exact ranges removed; a text diff cannot place spans
		// reliably when the removed speech repeats the text around it.
		this.#speechSpans = this.#speechSpans.flatMap(span => {
			if (targets.includes(span) || span.text.length === 0) return [];
			let shift = 0;
			for (const range of removed) {
				if (range.end <= span.start) shift += range.end - range.start;
				else if (range.start < span.end) return [];
			}
			return [{ ...span, start: span.start - shift, end: span.end - shift }];
		});
		if (this.#preview) {
			const preview = this.#preview;
			let shift = 0;
			for (const range of removed) {
				if (range.end <= preview.start) shift += range.end - range.start;
				else if (range.start < preview.end) this.#preview = undefined;
			}
			if (this.#preview) this.#preview = { ...preview, start: preview.start - shift, end: preview.end - shift };
		}
		return { removed, cursor, count: targets.length };
	}
}
