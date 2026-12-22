// Frameless Bidi transcript assembly and handoff format follow openai/codex
// 1145028, codex-api/src/endpoint/realtime_websocket/methods.rs and
// core/src/context/realtime_delegation.rs (Apache-2.0).
type Speaker = "user" | "assistant";

interface TranscriptTurn {
	sequence: number;
	role: Speaker;
	text: string;
	/** A user turn holding its first-observed position until routing settles its final text. */
	pending?: boolean;
}

const FIELD_BYTES = 4096;

function escapeXml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function boundedXml(text: string): string {
	const bytes = Buffer.from(escapeXml(text));
	if (bytes.length <= FIELD_BYTES) return bytes.toString();
	let end = FIELD_BYTES - Buffer.byteLength("…");
	while ((bytes[end]! & 0xc0) === 0x80) end--;
	return `${bytes.subarray(0, end).toString()}…`;
}

/** Active Frameless Bidi entries in first-observed order, with one open entry per speaker. */
export class LiveHandoffTranscript {
	#sequence = 0;
	#turns: TranscriptTurn[] = [];
	#open = new Map<Speaker, TranscriptTurn>();

	#append(role: Speaker, text: string, pending = false): TranscriptTurn {
		const turn: TranscriptTurn = { sequence: ++this.#sequence, role, text, ...(pending ? { pending } : {}) };
		this.#turns.push(turn);
		return turn;
	}

	/** Observed entries; pending user slots stay hidden until their final routing is known. */
	#visible(): TranscriptTurn[] {
		return this.#turns.filter(turn => !turn.pending);
	}

	delta(role: Speaker, text: string): void {
		if (!text) return;
		const current = this.#open.get(role);
		if (current) {
			// User partials only reserve the slot; the authoritative final replaces them.
			if (role === "assistant") current.text += text;
		} else this.#open.set(role, this.#append(role, role === "assistant" ? text : "", role === "user"));
	}

	/** The routed, final text of the open user turn (corrections and contractions included). */
	userFinal(text: string): void {
		const current = this.#open.get("user");
		if (current) {
			current.text = text;
			delete current.pending;
		} else if (text) this.#append("user", text);
		this.#open.delete("user");
	}

	/** The open user turn stays out of the backend transcript: blocked, retracted, or already handled. */
	userDiscard(): void {
		const current = this.#open.get("user");
		if (current) this.#turns = this.#turns.filter(turn => turn !== current);
		this.#open.delete("user");
	}

	/** The assistant's authoritative turn text; user turns settle through userFinal/userDiscard. */
	assistantDone(text: string): void {
		const current = this.#open.get("assistant");
		if (text) {
			if (!current) this.#append("assistant", text);
			else if (text.startsWith(current.text)) current.text = text;
		}
		this.#open.delete("assistant");
	}

	completed(): readonly TranscriptTurn[] {
		const visible = this.#visible();
		const bytes = visible.reduce((sum, turn) => sum + Buffer.byteLength(turn.role + turn.text) + 3, 0);
		if (bytes <= FIELD_BYTES) return [];
		const firstOpen = Math.min(...[...this.#open.values()].map(turn => turn.sequence));
		return visible.filter(turn => turn.sequence < firstOpen);
	}

	tail(): readonly TranscriptTurn[] {
		return this.#visible();
	}

	formatContext(entries: readonly TranscriptTurn[], tail: boolean): string {
		const delta = this.#format(entries);
		return `<realtime_delegation>\n  <source>${tail ? "transcript_tail_flush" : "transcript_flush"}</source>\n  <transcript_delta>${escapeXml(delta)}</transcript_delta>\n</realtime_delegation>`;
	}

	#format(entries: readonly { role: Speaker; text: string }[]): string {
		return entries.map(({ role, text }) => `${role}: ${text}`).join("\n");
	}

	/**
	 * Handoff content: `input` is the operator's canonical words (claimed or edited turns); the
	 * voice model's own delegation text, when it adds anything, rides separately as a voice note
	 * and is never attributed to the operator.
	 */
	snapshot(input: string, voiceNote = ""): { through: number; content: string } {
		// transcript_delta holds only observed events; `input` alone carries the canonical request.
		const delta = this.#format(this.#visible());
		const trimmed = input.trim();
		const note = voiceNote.trim();
		return {
			through: this.#sequence,
			content: `<realtime_delegation>\n  <input>${escapeXml(input || delta)}</input>\n${delta ? `  <transcript_delta>${escapeXml(delta)}</transcript_delta>\n` : ""}${note && note !== trimmed ? `  <voice_note>${boundedXml(note)}</voice_note>\n` : ""}</realtime_delegation>`,
		};
	}

	/** The operator sent the composer: everything heard so far is handed off or superseded by an edit. */
	retireAll(): void {
		this.accept(this.#sequence);
	}

	flushed(entries: readonly TranscriptTurn[]): void {
		const last = entries.at(-1);
		if (last) this.#dropThrough(last.sequence);
	}

	accept(through: number): void {
		this.#dropThrough(through);
	}

	#dropThrough(through: number): void {
		this.#turns = this.#turns.filter(turn => turn.sequence > through);
		for (const [role, turn] of this.#open) {
			if (turn.sequence <= through) this.#open.delete(role);
		}
	}
}
