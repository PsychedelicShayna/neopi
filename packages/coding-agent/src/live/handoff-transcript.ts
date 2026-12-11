// Frameless Bidi transcript assembly and handoff format follow openai/codex
// 1145028, codex-api/src/endpoint/realtime_websocket/methods.rs and
// core/src/context/realtime_delegation.rs (Apache-2.0).
import { logger, prompt, resolvePromptAsset } from "@oh-my-pi/pi-utils";
import { type Node, parseTemplate } from "@oh-my-pi/pi-utils/template";
import delegationEnvelopeTemplate from "./prompts/delegation-envelope.md" with { type: "text" };

type Speaker = "user" | "assistant";

interface TranscriptTurn {
	sequence: number;
	role: Speaker;
	text: string;
	/** A user turn holding its first-observed position until routing settles its final text. */
	pending?: boolean;
}

const FIELD_BYTES = 4096;

export const DELEGATION_ENVELOPE_ASSET_ID = "live/delegation-envelope.md";

/**
 * Values a delegation envelope template can place: `{{input}}`, `{{delta}}`, `{{userdelta}}`,
 * `{{agentdelta}}`. They are escaped for XML element text (`&`, `<`, `>`) as the Codex format
 * does, so they go only in element text, never in an attribute value.
 */
export interface DelegationEnvelopeValues {
	/** The operator's claimed words; the combined delta when no words were claimed. */
	input: string;
	/** Every exchange line since the last handoff, labelled `user:` or `assistant:`. */
	delta: string;
	/** Only the operator's lines of {@link delta}, still labelled. */
	userdelta: string;
	/** Only the voice agent's lines of {@link delta}, still labelled. */
	agentdelta: string;
}

function escapeXml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Details of a `live-delegation` session message. Older sessions may also carry `voice`/`noteId`; nothing reads them. */
export interface LiveDelegationDetails {
	/** The operator's canonical words, restored to the composer if the queued handoff is withdrawn. */
	operator: string;
	/** Queued handoff routing becomes active when this message is consumed, not when it is queued. */
	delegationId?: string;
}

/**
 * Whether recognized speech holds actual words: bracketed non-speech tokens (`[noise]`, `[laugh]`,
 * and a still-open `[la` of a partial) are removed, then a Unicode letter or digit must remain.
 * A bare "No" counts.
 */
export function hasSpeechWords(text: string): boolean {
	const spoken = text.replace(/\[[^\]]*\]/g, " ").replace(/\[[^\]]*$/, " ");
	return /[\p{L}\p{N}]/u.test(spoken);
}

/**
 * The envelope template in effect: the `live.delegationEnvelope` setting when it is not blank,
 * otherwise the `live/delegation-envelope.md` prompt asset (project, then user override, then
 * bundled). An override that cannot be read or parsed falls back to the bundled envelope with a
 * warning: a broken file must not end the call.
 */
export function resolveDelegationEnvelopeTemplate(configured: string | undefined, cwd: string): string {
	if (configured?.trim()) return configured;
	try {
		return resolvePromptAsset(DELEGATION_ENVELOPE_ASSET_ID, delegationEnvelopeTemplate, { cwd }).text;
	} catch (error) {
		logger.warn("Live delegation envelope override unusable; using the bundled envelope", { error: String(error) });
		return delegationEnvelopeTemplate;
	}
}

const ENVELOPE_VARIABLES = new Set(["input", "delta", "userdelta", "agentdelta"]);

/**
 * Why an envelope template cannot carry a handoff. It may output only the four variables and
 * wrap sections in `{{#if variable}}…{{/if}}`; helpers, partials and other blocks are rejected.
 * It must output `{{input}}` outside any section, so every handoff carries the request, and a
 * value may not sit inside a tag (an attribute value), where element-text escaping is not enough.
 * A misspelled variable would otherwise render empty and hand the agent an envelope without the request.
 */
export function envelopeTemplateProblems(template: string): string[] {
	const problems = new Set<string>();
	let outputsInput = false;
	// Markup position after the text so far: inside a tag, and inside a quoted attribute value.
	let state = { inTag: false, quote: "" };
	const scan = (text: string): void => {
		for (const char of text) {
			if (!state.inTag) state = { inTag: char === "<", quote: "" };
			else if (state.quote) state = { inTag: true, quote: char === state.quote ? "" : state.quote };
			else if (char === '"' || char === "'") state = { inTag: true, quote: char };
			else if (char === ">") state = { inTag: false, quote: "" };
		}
	};
	const walk = (nodes: Node[], conditional: boolean): void => {
		for (const node of nodes) {
			if (node.kind === "text") {
				scan(node.value);
				continue;
			}
			const { name, args, hash } = node.expression;
			const plain = args.length === 0 && Object.keys(hash).length === 0;
			if (node.kind === "partial") problems.add(`partial ${name}`);
			else if (node.kind === "block") {
				const condition = args[0];
				if (
					name !== "if" ||
					node.inverted ||
					args.length !== 1 ||
					Object.keys(hash).length > 0 ||
					condition?.kind !== "path" ||
					!ENVELOPE_VARIABLES.has(condition.value)
				) {
					problems.add(`block {{#${name}}}`);
					continue;
				}
				// Both branches start where the block does and must leave markup in the same place.
				const entry = state;
				walk(node.body, true);
				const afterBody = state;
				state = entry;
				walk(node.inverse, true);
				if (state.inTag !== afterBody.inTag || state.quote !== afterBody.quote)
					problems.add(`{{#${name}}} branches leave a tag open differently`);
				state = afterBody;
			} else if (!plain) problems.add(`helper ${name}`);
			else if (!ENVELOPE_VARIABLES.has(name)) problems.add(`unknown variable ${name}`);
			else if (state.inTag) problems.add(`{{${name}}} inside a tag`);
			else if (name === "input" && !conditional) outputsInput = true;
		}
	};
	walk(parseTemplate(template), false);
	if (!outputsInput) problems.add("no {{input}} outside a section");
	return [...problems];
}

let warnedTemplateFailure = false;

/**
 * Render the handoff with the template verbatim: no prompt formatting runs afterwards, so
 * whitespace, Markdown and blank lines stay as written (only trailing whitespace is trimmed).
 * Values arrive already escaped. A template that fails to render or names an unknown variable,
 * including a prompt override, falls back to the bundled envelope, so a handoff is never lost to a typo.
 */
export function renderDelegationEnvelope(template: string, values: DelegationEnvelopeValues): string {
	try {
		const problems = envelopeTemplateProblems(template);
		if (problems.length) throw new Error(`invalid envelope template: ${problems.join(", ")}`);
		return prompt
			.compile(template)({ ...values })
			.trimEnd();
	} catch (error) {
		if (!warnedTemplateFailure) {
			logger.warn("Live delegation envelope template failed; using the bundled envelope", { error: String(error) });
			warnedTemplateFailure = true;
		}
		return prompt
			.compile(delegationEnvelopeTemplate)({ ...values })
			.trimEnd();
	}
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

	/**
	 * The assistant's authoritative turn text, corrections and contractions included. An empty
	 * final keeps the streamed deltas: the wire cannot tell "no final transcript" from a retraction.
	 * User turns settle through userFinal/userDiscard.
	 */
	assistantDone(text: string): void {
		const current = this.#open.get("assistant");
		if (text) {
			if (!current) this.#append("assistant", text);
			else current.text = text;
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
	 * Envelope values for a handoff. `input` is the operator's canonical words (claimed or edited
	 * turns); the deltas hold only observed exchange lines, filtered by speaker before joining.
	 */
	snapshot(input: string): { through: number; values: DelegationEnvelopeValues } {
		const visible = this.#visible();
		const delta = this.#format(visible);
		return {
			through: this.#sequence,
			values: {
				input: escapeXml(input || delta),
				delta: escapeXml(delta),
				userdelta: escapeXml(this.#format(visible.filter(turn => turn.role === "user"))),
				agentdelta: escapeXml(this.#format(visible.filter(turn => turn.role === "assistant"))),
			},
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
